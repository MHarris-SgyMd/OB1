-- =============================================================================
-- Migration 180: forget_thought and support records — forget's answer lists
--                the thoughts a support record rests on it by, and the
--                support reading reads a source the forget stripped from
--                derived_from back from the ledger (SMD-5472)
-- =============================================================================
--
-- WHY
--   forget_thought (139, 144) predates support records (173) and misses them
--   in two ways:
--   1. Its review list, irreproducible[], is built from derived_from alone.
--      A thought that rests on the forgotten one through a support record is
--      listed nowhere. Its entry keeps the forgotten id and reads forgotten,
--      its set falls, and nobody is told to look at it.
--   2. It strips the forgotten id from every other thought's derived_from (a
--      forget removes what names the thought). Through 173's compatibility
--      reading of derived_from, a forgotten source therefore vanishes, while
--      a deleted one, left in derived_from, reads gone: [A, B] with A
--      forgotten lists B alone, and [X] with X forgotten reads origin none,
--      as if nothing had been recorded.
--
-- WHAT (the maintainer's decisions, 2026-12-21)
--   1. A support entry naming a forgotten thought is kept, as today: an id,
--      not the text (the audit log keeps ids too). It reads forgotten and its
--      set falls.
--   2. forget_thought's answer gains support_dependents[]: the thoughts whose
--      active support record names it, by id, for a person to review, beside
--      irreproducible[], which keeps its meaning (the thoughts whose
--      derived_from it stripped). 144's wrapper is carried whole with a read
--      of the audit log's sequence before the body and two steps after it
--      (the window, decision 5, and the list), under the body's
--      transaction; its search_path is pinned again, as 144 pins it, since
--      a replace resets every SET clause; the grants stay with the
--      function. The ledger row is unchanged: the records themselves keep
--      the id.
--   3. 139's strip stays. The forget ledger already keeps each forget's
--      irreproducible[] (bio-profile reads it back the same way, SMD-3896).
--      support_of, thought_support_entries and support_dependents read it:
--      for a thought with no active support record, each source a forget
--      stripped from its derived_from is listed after derived_from's own
--      entries, by id, relation derived_from, in no set, and reads forgotten,
--      as a deleted source reads gone. [A, B] with A forgotten then lists A
--      forgotten and B standing, state unknown, as with A deleted (A gone);
--      [X] reads origin derived_from, X forgotten, not none. A source
--      derived_from names again was written there after the strip, so the
--      ledger gives no pair for it (a raw write of the id in another case is
--      read twice, once as derived_from's cast reads it). A source standing
--      again under its id (reinstated) is read as it stands. A later write is
--      honoured (the maintainer, 2026-12-21, review pass 1): once the
--      thought's derived_from has been written after the forget stripped it
--      (an update event in the audit log naming derived_from, inserted after
--      the forget's window, by seq: a transaction's created_at is its start,
--      so two that overlap invert it, review pass 2; another forget's own
--      work is no write), the stripped source is no longer listed:
--      update_thought's provenance, and bio-profile rewriting a profile's
--      sources, say what the thought rests on now. A write that changes
--      nothing leaves no audit event, and is not one: clearing a
--      derived_from the forget already emptied says nothing the reading can
--      see.
--   4. One function reads the ledger and the audit log for all three:
--      ob1_forget_stripped(thought, source), the (child, source) pairs that
--      stand stripped. It runs as its owner, its search_path pinned as 144
--      pins forget_thought's, so the reads need no privilege on either table
--      beyond what they held before; EXECUTE stays PUBLIC's (it gives ids
--      alone, as support_of does). It asks each pair of
--      ob1_forget_pair_stands, so each pair's audit probes go by
--      thought_audit's thought_id index (review pass 3).
--   5. Each forget records its window (review pass 4): the wrapper reads the
--      audit log's sequence before and after the body and writes both, with
--      the ledger row the body wrote, to thought_forget_windows. Every event
--      the body inserted lies in the window (its strip, and a page it
--      re-rendered without a section), so none is taken for a later write,
--      and none needs telling apart: a later write is one after the window,
--      an event in another forget's window and transaction that forget's own
--      (review pass 5), as is the strip of a forget with no window (review
--      pass 6). Inferring the strip from the events had a corner each review
--      pass found. A forget with no window (one from before 180, or one made
--      after it by 144's wrapper re-applied by hand or by the body called
--      directly) is read by inference (the strip its last removal of the
--      source before its first delete of it that follows a removal).
--   6. Two indexes on the ledger: its irreproducible[], for support_of's
--      lookup one thought at a time, and its forgotten_at, for the
--      exemptions of another forget's strip (review pass 3).
--
-- NOT HERE
--   * The view computes every pair on each read, its filter applied after:
--     0.8 to 2 s on 638,000 audit rows and 6,000 pairs (review pass 4). No
--     server call reads it; support_of and support_dependents ask one thought
--     and stay in milliseconds.
--   * A forgotten source's own text, which an irreproducible or dependent
--     thought may have absorbed: a person reviews those (139's limit).
--   * The server's forget reply showing support_dependents: this PR, in
--     server-portable (not a migration).
--
-- SAFETY
--   One table, two indexes and two functions added; three functions and one
--   view replaced with their signatures and columns; no row written or
--   rewritten. MINOR under MAINTAINING.md's versioning. test-schema [163],
--   test-live [6m].
--
-- Prerequisites
--   008 (thought_audit), 050 (its seq), 042 (thought_facet_active), 139
--   (thought_forgotten), 144 (ob1_forget_thought_body and its wrapper) and
--   173 (support_of, support_dependents, the view, the support entries'
--   index). Each is refused by name when missing. Applied by
--   `bun db/migrate.ts`. Re-applied: the table and the indexes kept, the
--   functions and the view replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (0, '008 (thought_audit)', to_regclass('thought_audit') IS NULL),
      (0, '050 (thought_audit.seq)', NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'seq' AND NOT attisdropped)),
      (1, '042 (thought_facet_active)', to_regproc('thought_facet_active') IS NULL),
      (2, '139 (thought_forgotten)', to_regclass('thought_forgotten') IS NULL),
      (3, '144 (ob1_forget_thought_body)', to_regprocedure('ob1_forget_thought_body(uuid, jsonb, boolean)') IS NULL),
      (4, '173 (support_of)', to_regprocedure('support_of(uuid)') IS NULL),
      (5, '173 (support_dependents)', to_regprocedure('support_dependents(uuid, integer)') IS NULL),
      (6, '173 (thought_facets_support_sources_idx)', to_regclass('thought_facets_support_sources_idx') IS NULL)
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 180 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- A forget's window reads the audit sequence's last_value: every value handed
-- out one at a time (050's identity, CACHE 1), or a session's cached values
-- would fall outside the windows they belong in (review pass 5). Its own
-- refusal, after the one above, so a schema without thought_audit.seq is told
-- 050 by name, and with the remedy that mends a cache, which no re-apply does
-- (review pass 6).
DO $cache$
DECLARE
  v_seq   text := pg_get_serial_sequence('thought_audit', 'seq');
  v_cache bigint;
BEGIN
  SELECT q.cache_size INTO v_cache FROM pg_sequences q
   WHERE v_seq IS NOT NULL AND format('%I.%I', q.schemaname, q.sequencename)::regclass = v_seq::regclass;
  IF v_cache IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 180 needs thought_audit.seq''s sequence to hand out one value at a time (CACHE 1); '
                || COALESCE(v_seq || ' caches ' || v_cache, 'thought_audit.seq has no sequence of its own'),
      HINT = 'As the schema''s owner: ALTER SEQUENCE ' || COALESCE(v_seq, '<thought_audit.seq''s sequence>') || ' CACHE 1; then run bun migrate.ts again. A forget''s window reads the sequence''s last_value.',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$cache$;

-- ---------------------------------------------------------------------------
-- 1. The ledger's indexes and each forget's window
-- ---------------------------------------------------------------------------
-- support_of asks, for one thought, which forgets listed it irreproducible.
CREATE INDEX IF NOT EXISTS thought_forgotten_irreproducible_idx
  ON thought_forgotten USING gin ((evidence->'irreproducible'));
-- The exemptions ask which ledger rows were written at an event's created_at
-- (review pass 3: with no index, a scan of the ledger each probe).
CREATE INDEX IF NOT EXISTS thought_forgotten_at_idx ON thought_forgotten (forgotten_at);
COMMENT ON INDEX thought_forgotten_at_idx IS
  'The ledger rows written at a time: ob1_forget_pair_stands asks whether an audit event at that time is another forget''s strip. Migration 180 / SMD-5472.';
-- Each forget's window in the audit log (review pass 4): the sequence's last
-- value before and after forget_thought's body ran, written by the wrapper
-- below, one row a ledger row. Every event the forget's body writes falls in
-- it, the strip and anything else (a page re-rendered without a section), so
-- the reading need not guess which event was the strip: a later write is one
-- inserted after the window, and an event in another forget's window and
-- transaction is that forget's own work. A ledger row with none (one written
-- before 180, or after it by 144's wrapper re-applied by hand) is read by
-- ob1_forget_pair_stands' inference.
CREATE TABLE IF NOT EXISTS thought_forget_windows (
  ledger_id uuid   PRIMARY KEY,
  seq_lo    bigint NOT NULL,
  seq_hi    bigint NOT NULL,
  CONSTRAINT thought_forget_windows_ordered CHECK (seq_lo <= seq_hi)
);
COMMENT ON TABLE thought_forget_windows IS
  'One row a forget since 180 (SMD-5472): the thought_forgotten row it wrote (ledger_id) and the audit log''s sequence before and after forget_thought''s body ran (seq_lo, seq_hi), so every event the forget wrote lies in (seq_lo, seq_hi]. Written by forget_thought''s wrapper as its owner; read by ob1_forget_pair_stands. No foreign key: the ledger is append-only. Migration 180 / SMD-5472.';

COMMENT ON INDEX thought_forgotten_irreproducible_idx IS
  'Which forgets listed a thought irreproducible (their derived_from stripped of the forgotten id): support_of reads the stripped sources back through it. Migration 180 / SMD-5472.';

-- ---------------------------------------------------------------------------
-- 2. forget_thought lists the thoughts a support record rests on it by
-- ---------------------------------------------------------------------------
-- 144's wrapper, carried whole, with a read of the audit log's sequence
-- before the body and two steps after it: the forget's window and the list. A
-- replace resets every SET clause, so the search_path is pinned again as 144
-- pins it; the grants stay with the function.

CREATE OR REPLACE FUNCTION forget_thought(p_id uuid, p_actor jsonb DEFAULT NULL, p_detach boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  -- ob1:forget-definer — the marker 144's re-apply tells this wrapper by.
  -- Every ob1.* setting a trigger or function reads at run time but
  -- ob1.actor: emptied for the call, so none a caller set is carried in as
  -- the owner, and given back after it.
  c_emptied CONSTANT text[] := ARRAY['ob1.projecting_replay', 'ob1.projecting', 'ob1.projecting_thought', 'ob1.event',
    'ob1.audit_amend', 'ob1.actor_amend', 'ob1.forgetting', 'ob1.reinstate_forgotten', 'ob1.lapse_clearing',
    'ob1.cited_delete', 'ob1.citations_detached', 'ob1.citations_inactive', 'ob1.thread_mark'];
  v_saved text[] := '{}';
  v_answer jsonb;
  i int;
  v_seq    text := pg_get_serial_sequence('thought_audit', 'seq');
  v_lo     bigint;
  v_hi     bigint;
BEGIN
  -- The audit log's sequence before the body (180): every event the body
  -- inserts gets a greater seq, whatever other sessions do meanwhile.
  EXECUTE format('SELECT last_value FROM %s', v_seq) INTO v_lo;
  FOR i IN 1 .. cardinality(c_emptied) LOOP
    v_saved := v_saved || COALESCE(current_setting(c_emptied[i], true), '');
    PERFORM set_config(c_emptied[i], '', true);
  END LOOP;
  v_answer := ob1_forget_thought_body(p_id, p_actor, p_detach);
  -- ob1:forget-records-its-window (180, SMD-5472, review pass 4) — the
  -- window the body wrote in, for the ledger row it wrote: this
  -- transaction's row for the thought with no window yet (a thought
  -- forgotten twice in one transaction has two, and the first call's has
  -- its window already).
  IF v_answer->>'ok' = 'true' THEN
    EXECUTE format('SELECT last_value FROM %s', v_seq) INTO v_hi;
    INSERT INTO thought_forget_windows (ledger_id, seq_lo, seq_hi)
      SELECT g.id, v_lo, v_hi
        FROM thought_forgotten g
       WHERE g.thought_id = p_id AND g.forgotten_at = now()
         AND NOT EXISTS (SELECT 1 FROM thought_forget_windows w WHERE w.ledger_id = g.id)
       ORDER BY g.id
       LIMIT 1;
  END IF;
  -- ob1:forget-lists-support-dependents (180, SMD-5472) — the thoughts whose
  -- active support record names it, for a person to review. Their entries
  -- are kept (the maintainer, 2026-12-21): an id, not its text, as the audit
  -- log keeps ids; each reads forgotten and its set falls. Read after the
  -- body, in its transaction: the forget deletes no support record.
  IF v_answer->>'ok' = 'true' THEN
    v_answer := v_answer || jsonb_build_object('support_dependents', COALESCE((
      SELECT jsonb_agg(DISTINCT f.thought_id ORDER BY f.thought_id)
        FROM thought_facets f
       WHERE f.kind = 'support'
         AND f.payload->'entries' @> jsonb_build_array(jsonb_build_object('source_id', p_id::text))
         AND f.thought_id <> p_id
         AND thought_facet_active(f)), '[]'::jsonb));
  END IF;
  -- A raise undoes the emptying with the rest; an answer gives them back.
  FOR i IN 1 .. cardinality(c_emptied) LOOP
    PERFORM set_config(c_emptied[i], v_saved[i], true);
  END LOOP;
  RETURN v_answer;
END;
$$;

DO $path$
DECLARE
  v_path text;
BEGIN
  SELECT string_agg(quote_ident(s), ', ' ORDER BY o) INTO v_path
    FROM unnest(current_schemas(false)) WITH ORDINALITY u(s, o);
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'migration 180: the search_path names no schema, so forget_thought''s could not be pinned';
  END IF;
  EXECUTE format('ALTER FUNCTION forget_thought(uuid, jsonb, boolean) SET search_path = %s, pg_temp', v_path);
END
$path$;

COMMENT ON FUNCTION forget_thought(uuid, jsonb, boolean) IS
  'Forget a thought: remove it and everything in the database holding its text, in one transaction, and return the evidence (migration 139 / SMD-1723). Runs as its owner (migration 144): SECURITY DEFINER, its search_path pinned with pg_temp last, every runtime ob1.* setting but ob1.actor emptied for the call and given back, EXECUTE the server grant group''s (carried from the grants 139''s function held) and not PUBLIC''s; the body is ob1_forget_thought_body. Takes the supersession lock, then the capture''s fingerprint lock for every text it has had (ob1_forget_fingerprints, in order), then the priority lock (116) of every item whose statements it deletes, in key order, then the row, then tries (never waits for) the lock of any text an edit gave it meanwhile; a write racing the forget on another store may land beside it, and a second call sweeps what it left (FORGOTTEN when nothing; ob1_forget_leftovers lists them). An id the log never held: {ok:false, error:NOT_FOUND, id}. A refusal of rebuild_derived''s (REPLAYING) undoes it and is the answer, with the report. Cited by an active citation: {ok:false, error:CITED, id, cited_by, citations}, as delete_thought, unless p_detach, which deletes the citing rows with the rest (detaching by delete_thought first loses the record it was ingested as). A thought deleted before is forgotten from what remains (gone true): its snapshot vectors and every store below. Else: rebuild_derived(id, ''forget'', true, its fingerprints) (windows, entity links, orphaned entities, snapshot vectors); relation facets targeting it, expired or superseded citations of it and citations detached from it deleted; its id stripped from other thoughts'' derived_from (those listed irreproducible); page sections whose evidence names it deleted through delete_page_section, each page re-rendered, and every page whose own log names it listed in pages (its log and its revisions may keep an earlier render); the query log''s result_ids (with their scores) and result_items cleared of it, its action rows deleted; the row deleted through delete_thought; then the priority statements on it, on open items read from it, or taking a due time from either, deleted and re-projected; 142''s priority findings on it or on those items deleted; those items, their events and close proposals (and proposals whose evidence it is) deleted; every bare orphan entity (no mention, edge, priority statement or merge record; in id order, skipping one a writer holds) deleted; its deliverable''s events deleted; every event of it in thought_audit redacted (the redact amendment); a thought_forgotten row written. Forgotten already with nothing left, and no fingerprint the ledger lacks: FORGOTTEN with forgotten_at (and the bare orphans pruned on the way). Returns {ok:true, id, forgotten_at, gone, orphan_entities, removed{relations, inactive_citations, detached_citations, derived_refs, page_sections, query_log_rows, priority_statements, priority_findings, item_reasons, item_proposals, item_events, items, deliverable_events, audit_events}, rebuild, irreproducible[] (thoughts derived from it, its id stripped from their derived_from, for a person to review; the ledger keeps the list, and the support reading reads the stripped id back from it, 180), support_dependents[] (thoughts whose active support record names it, their entries kept and read forgotten, for a person to review; 180, SMD-5472), pages[] (pages to review), twins[] (standing thoughts holding the same text), source ({system, identity_sha256}: the record it was ingested as, which every sync and ingest then leaves out until a row stands there again; null when none, as for a thought deleted before), item_ids[] and proposal_ids[] (the items it took and the close proposals citing it, which a later call reaches again), outside[] (copies beyond the brain)}.';

-- ---------------------------------------------------------------------------
-- 3. ob1_forget_stripped — which sources a forget stripped, and stand stripped
-- ---------------------------------------------------------------------------
-- The pairs (child, source): a forget of source listed child in its
-- irreproducible[] (it stripped source from child's derived_from), and no
-- write has set child's derived_from since (the maintainer, 2026-12-21:
-- honour a later write). "Since" is the audit log's order of insertion
-- (seq, 050), not created_at, which is each transaction's start and inverts
-- two that overlap (review pass 2): a later write is an update event of
-- child's naming derived_from inserted after the forget's window (review
-- pass 4), another forget's own work on child (inside its window and in its
-- transaction, review pass 5, or the strip of one with no window, review
-- pass 6) excepted, so forgetting B after A leaves A stripped, not written.
-- A forget with no window (one from before 180, or one made after it by
-- 144's wrapper re-applied by hand) is read by inference
-- (ob1_forget_pair_stands says how). A derived_from that names a stripped
-- source again was written after the strip, so the pair is gone and no
-- reader need ask whether derived_from names it.

-- One pair's question, asked once a pair so each probe goes by thought_audit's
-- thought_id index (review pass 3): does (child, source), stripped by the
-- forget whose ledger row is p_ledger, at p_at, stand?
--   * A forget since 180 recorded its window (thought_forget_windows): a later
--     write is child's update event naming derived_from inserted after the
--     window's end, and not inside the window of another forget whose ledger
--     row lists child, in its transaction (that forget's own work), nor the
--     strip of one whose ledger row has no window (read as below). Every
--     event the forget's body wrote is inside its window, so none is taken
--     for a later write (a page re-rendered without a section, review
--     pass 4).
--   * A ledger row with no window (a forget from before 180, or one made after
--     it by 144's wrapper re-applied by hand or by the body called directly)
--     is read by inference:
--     the strip is child's update event at p_at removing source from
--     derived_from, the last inserted before the first delete event of
--     source at p_at that follows a removal (139 strips before it deletes);
--     a later write is an event naming derived_from with a greater seq,
--     another forget's strip excepted (an event at the forgotten_at of a
--     ledger row listing child removing that row's source); with no strip to
--     find, one created after p_at.
-- Runs as its caller, which is ob1_forget_stripped's owner; EXECUTE is
-- PUBLIC's, as every core function's: called directly, it reads the ledger,
-- the windows and the audit log with the caller's own privileges.
CREATE OR REPLACE FUNCTION ob1_forget_pair_stands(p_child uuid, p_source uuid, p_at timestamptz, p_ledger uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_hi     bigint;
  v_first  bigint;
  v_delete bigint;
  v_strip  bigint;
BEGIN
  SELECT w.seq_hi INTO v_hi FROM thought_forget_windows w WHERE w.ledger_id = p_ledger;
  IF FOUND THEN
    RETURN NOT EXISTS (
      SELECT 1 FROM thought_audit a
       WHERE a.thought_id = p_child AND a.action = 'update' AND a.diff ? 'derived_from' AND a.seq > v_hi
         -- another forget's own work on this child: inside its window and in
         -- its transaction (at its forgotten_at), since a window also spans the
         -- wait for that forget's locks, when another session may write the
         -- child for real (review pass 5)
         AND NOT EXISTS (SELECT 1 FROM thought_forgotten s JOIN thought_forget_windows sw ON sw.ledger_id = s.id
                          WHERE s.evidence->'irreproducible' ? p_child::text AND a.seq > sw.seq_lo AND a.seq <= sw.seq_hi
                            AND a.created_at = s.forgotten_at)
         -- or the strip of a forget that recorded no window: one from before
         -- 180, or one made after it by 144's wrapper re-applied by hand or by
         -- the body called directly (review pass 6), read as the inference
         -- reads it, in its transaction, removing that ledger row's source
         AND NOT EXISTS (SELECT 1 FROM thought_forgotten s
                          WHERE s.forgotten_at = a.created_at AND s.evidence->'irreproducible' ? p_child::text
                            AND NOT EXISTS (SELECT 1 FROM thought_forget_windows sw WHERE sw.ledger_id = s.id)
                            AND a.diff->'derived_from'->'before' @> jsonb_build_array(s.thought_id::text)
                            AND NOT COALESCE(a.diff->'derived_from'->'after' @> jsonb_build_array(s.thought_id::text), false)));
  END IF;
  -- A ledger row with no window (one from before 180, or made after it by
  -- 144's wrapper re-applied by hand or by the body called directly): the
  -- inference.
  SELECT min(a.seq) INTO v_first
    FROM thought_audit a
   WHERE a.thought_id = p_child AND a.action = 'update' AND a.created_at = p_at
     AND a.diff->'derived_from'->'before' @> jsonb_build_array(p_source::text)
     AND NOT COALESCE(a.diff->'derived_from'->'after' @> jsonb_build_array(p_source::text), false);
  SELECT min(a.seq) INTO v_delete
    FROM thought_audit a
   WHERE a.thought_id = p_source AND a.action = 'delete' AND a.created_at = p_at AND a.seq > v_first;
  SELECT max(a.seq) INTO v_strip
    FROM thought_audit a
   WHERE a.thought_id = p_child AND a.action = 'update' AND a.created_at = p_at
     AND (v_delete IS NULL OR a.seq < v_delete)
     AND a.diff->'derived_from'->'before' @> jsonb_build_array(p_source::text)
     AND NOT COALESCE(a.diff->'derived_from'->'after' @> jsonb_build_array(p_source::text), false);
  RETURN NOT EXISTS (
    SELECT 1 FROM thought_audit a
     WHERE a.thought_id = p_child AND a.action = 'update' AND a.diff ? 'derived_from'
       AND CASE WHEN v_strip IS NOT NULL THEN a.seq > v_strip ELSE a.created_at > p_at END
       AND NOT EXISTS (SELECT 1 FROM thought_forgotten s
                        WHERE s.forgotten_at = a.created_at AND s.evidence->'irreproducible' ? p_child::text
                          AND a.diff->'derived_from'->'before' @> jsonb_build_array(s.thought_id::text)
                          AND NOT COALESCE(a.diff->'derived_from'->'after' @> jsonb_build_array(s.thought_id::text), false)));
END;
$$;

DO $path$
DECLARE
  v_path text;
BEGIN
  SELECT string_agg(quote_ident(s), ', ' ORDER BY o) INTO v_path
    FROM unnest(current_schemas(false)) WITH ORDINALITY u(s, o);
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'migration 180: the search_path names no schema, so ob1_forget_pair_stands''s could not be pinned';
  END IF;
  EXECUTE format('ALTER FUNCTION ob1_forget_pair_stands(uuid, uuid, timestamptz, uuid) SET search_path = %s, pg_temp', v_path);
END
$path$;

COMMENT ON FUNCTION ob1_forget_pair_stands(uuid, uuid, timestamptz, uuid) IS
  'Whether the pair (p_child, p_source) stripped by the forget whose ledger row is p_ledger, at p_at, stands stripped (SMD-5472). With that forget''s window (thought_forget_windows, since 180): no update event of p_child''s naming derived_from inserted after the window, other forgets'' own work on p_child (inside their windows and in their transactions, or the strip of one with no window) excepted. Without one (a forget from before 180, or one 144''s wrapper made where it was re-applied by hand), by inference: the strip is p_child''s update event at p_at removing p_source, the last before the first delete event of p_source there that follows a removal, and a later write an event with a greater seq (or, with no strip found, one created after p_at), another forget''s strip excepted. One pair a call, so its probes go by thought_audit''s thought_id index. Called by ob1_forget_stripped as its owner; run as its caller, EXECUTE PUBLIC''s; search_path pinned with pg_temp last. STABLE. Migration 180 / SMD-5472.';

-- Runs as its owner, search_path pinned as 144 pins forget_thought's, so the
-- three support reads need no privilege on the ledger or the audit log
-- beyond what they held before 180: it gives ids alone, which support_of
-- gives anyone it answers. EXECUTE stays PUBLIC's, as every reader's is.
-- p_thought: one child's sources (the ledger's index); p_source: one
-- source's children (the ledger's thought_id index); neither: every pair
-- (the view); p_thought wins when both are given. Each pair is asked of
-- ob1_forget_pair_stands, so its audit probes go by thought_audit's
-- thought_id index. A ledger element that is not an id is left out, its cast
-- guarded; a pair is given once, standing if any of its ledger rows stands.
CREATE OR REPLACE FUNCTION ob1_forget_stripped(p_thought uuid DEFAULT NULL, p_source uuid DEFAULT NULL)
RETURNS TABLE (child uuid, source uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
AS $$
#variable_conflict use_column
BEGIN
  -- One statement a mode, each planned for its own rows: p_thought wins when
  -- both are given.
  IF p_thought IS NOT NULL THEN
    RETURN QUERY
      SELECT DISTINCT p_thought, g.thought_id
        FROM thought_forgotten g
       WHERE g.evidence->'irreproducible' ? p_thought::text
         AND g.thought_id <> p_thought
         AND ob1_forget_pair_stands(p_thought, g.thought_id, g.forgotten_at, g.id);
  ELSIF p_source IS NOT NULL THEN
    RETURN QUERY
      SELECT DISTINCT l.child, p_source
        FROM (SELECT CASE WHEN c.v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN c.v::uuid END AS child, g.forgotten_at, g.id AS ledger
                FROM thought_forgotten g
                CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(g.evidence->'irreproducible') = 'array' THEN g.evidence->'irreproducible' ELSE '[]'::jsonb END) c(v)
               WHERE g.thought_id = p_source) l
       WHERE l.child IS NOT NULL AND l.child <> p_source
         AND ob1_forget_pair_stands(l.child, p_source, l.forgotten_at, l.ledger);
  ELSE
    RETURN QUERY
      SELECT DISTINCT l.child, l.source
        FROM (SELECT CASE WHEN c.v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN c.v::uuid END AS child, g.thought_id AS source, g.forgotten_at, g.id AS ledger
                FROM thought_forgotten g
                CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(g.evidence->'irreproducible') = 'array' THEN g.evidence->'irreproducible' ELSE '[]'::jsonb END) c(v)) l
       WHERE l.child IS NOT NULL AND l.child <> l.source
         AND ob1_forget_pair_stands(l.child, l.source, l.forgotten_at, l.ledger);
  END IF;
END;
$$;

DO $path$
DECLARE
  v_path text;
BEGIN
  SELECT string_agg(quote_ident(s), ', ' ORDER BY o) INTO v_path
    FROM unnest(current_schemas(false)) WITH ORDINALITY u(s, o);
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'migration 180: the search_path names no schema, so ob1_forget_stripped''s could not be pinned';
  END IF;
  EXECUTE format('ALTER FUNCTION ob1_forget_stripped(uuid, uuid) SET search_path = %s, pg_temp', v_path);
END
$path$;

COMMENT ON FUNCTION ob1_forget_stripped(uuid, uuid) IS
  'The (child, source) pairs a forget stripped and that stand stripped (SMD-5472): a forget of source listed child in its irreproducible[] (139 stripped source from child''s derived_from), and that pair stands (ob1_forget_pair_stands: no update event of child''s naming derived_from inserted after that forget''s window, by thought_audit''s seq, another forget''s own work excepted, or, for a forget with no window (one from before 180, or one 144''s wrapper made where it was re-applied by hand), after its inferred strip; a later write is honoured, review passes 1 to 6). p_thought: that child''s sources; p_source: that source''s children; neither: every pair; p_thought wins when both are given. Each pair once; a ledger element that is no id left out. SECURITY DEFINER, its search_path pinned with pg_temp last, so support_of, thought_support_entries and support_dependents read the ledger and the audit log through it with no privilege of their own on either; EXECUTE PUBLIC''s: it gives ids alone. STABLE. Migration 180 / SMD-5472.';

-- ---------------------------------------------------------------------------
-- 4. The support reading reads a forgotten source back from the ledger
-- ---------------------------------------------------------------------------
-- 173's bodies, carried whole, each with the ledger's branch.

CREATE OR REPLACE FUNCTION support_of(p_thought_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_fp      text;
  v_derived jsonb;
  v_ledger  jsonb;
  v_supersedes uuid;
  v_chain   uuid[];
  f         thought_facets%ROWTYPE;
  v_origin  text;
  v_entries jsonb;
  v_read    jsonb;
  v_sets    jsonb;
  v_state   text;
BEGIN
  SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)), t.derived_from, t.supersedes INTO v_fp, v_derived, v_supersedes
    FROM thoughts t WHERE t.id = p_thought_id;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM thought_forgotten x WHERE x.thought_id = p_thought_id) THEN
      RETURN jsonb_build_object('forgotten', true);
    END IF;
    RETURN NULL;
  END IF;
  SELECT x.* INTO f FROM thought_facets x
   WHERE x.thought_id = p_thought_id AND x.kind = 'support' AND thought_facet_active(x)
   ORDER BY x.created_at DESC, x.id DESC LIMIT 1;
  IF f.id IS NOT NULL THEN
    v_origin := 'support';
    v_entries := f.payload->'entries';
  ELSE
    -- The compatibility reading of derived_from (thought_support_entries'):
    -- listed, not judged (the maintainer, 2026-12-18). Every element read as
    -- relation derived_from, no version read, no set (derived_from declares
    -- none), each id once; the state below is unknown. An element naming the
    -- thought itself is left out: 032's update_thought admits one, and read
    -- here it would stand the thought on itself (review pass 1). So is one
    -- that is not a thought id, which a raw write can store: the cast sits
    -- under a CASE on the pattern, so it never meets one whatever order the
    -- planner evaluates in. Origin is decided after both are left out and
    -- the ledger's sources are added: nothing left reads none (review pass
    -- 2).
    SELECT jsonb_agg(jsonb_build_object('source_id', d.id::text, 'source_fingerprint', NULL, 'relation', 'derived_from', 'set', NULL) ORDER BY d.ord)
      INTO v_entries
      FROM (SELECT x.u AS id, min(x.ord) AS ord
              FROM (SELECT CASE WHEN jsonb_typeof(y.value) = 'string'
                                 AND (y.value #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                THEN (y.value #>> '{}')::uuid END AS u,
                           y.ordinality AS ord
                      FROM jsonb_array_elements(COALESCE(v_derived, '[]'::jsonb)) WITH ORDINALITY y) x
             WHERE x.u IS NOT NULL AND x.u <> p_thought_id
             GROUP BY x.u) d;
    -- ob1:support-reads-forgotten-sources (180, SMD-5472) — a source
    -- forget_thought (139) stripped from this thought's derived_from, and no
    -- write of its derived_from since, is read back through
    -- ob1_forget_stripped: an entry of its own after derived_from's, by id,
    -- so it reads forgotten and does not vanish (as a deleted source, left in
    -- derived_from, reads gone). One derived_from names again was written
    -- since, so the function gives none such.
    SELECT jsonb_agg(jsonb_build_object('source_id', l.id::text, 'source_fingerprint', NULL, 'relation', 'derived_from', 'set', NULL) ORDER BY l.id)
      INTO v_ledger
      FROM (SELECT DISTINCT x.source AS id FROM ob1_forget_stripped(p_thought_id, NULL) x) l;
    IF v_ledger IS NOT NULL THEN v_entries := COALESCE(v_entries, '[]'::jsonb) || v_ledger; END IF;
    v_origin := CASE WHEN v_entries IS NULL THEN 'none' ELSE 'derived_from' END;
  END IF;

  -- This thought's own supersedes chain: the thought it supersedes, that
  -- one's, and so on, walked once here, not once an entry. UNION, and at
  -- most 100 steps: 032 and 033 refuse a loop, which a raw write can still
  -- make, and the bound stops that walk as it stops a chain longer than 100,
  -- a source past the hundredth step read superseded, as with no chain
  -- (review pass 4).
  WITH RECURSIVE c(id, depth) AS (
    SELECT v_supersedes, 1 WHERE v_supersedes IS NOT NULL
    UNION
    SELECT t.supersedes, c.depth + 1
      FROM c JOIN thoughts t ON t.id = c.id
     WHERE t.supersedes IS NOT NULL AND c.depth < 100
  )
  SELECT COALESCE(array_agg(DISTINCT c.id), '{}'::uuid[]) INTO v_chain FROM c;

  -- ob1:support-one-level-deep — each source's own row, the supersession
  -- projection and the forgotten ledger; never the source's own support
  -- record, so a cycle (A on B, B on A) reads once each way and stops. A
  -- source on this thought's own supersedes chain (a merge: v2 supersedes v1
  -- and rests on it; v3 supersedes v2 and rests on v1) is superseded_here,
  -- and counts: its content lives on in this thought, so it does not fall
  -- (review passes 3 and 4). One another thought supersedes falls.
  WITH e AS (
    SELECT x.ordinality AS ord, x.value->>'source_id' AS source_id, x.value->>'relation' AS relation,
           CASE WHEN jsonb_typeof(x.value->'set') = 'number' THEN (x.value->>'set')::int END AS set_no,
           x.value->>'source_fingerprint' AS fp
      FROM jsonb_array_elements(COALESCE(v_entries, '[]'::jsonb)) WITH ORDINALITY x
  ), s AS (
    SELECT e.*,
           CASE WHEN t.id IS NULL THEN CASE WHEN EXISTS (SELECT 1 FROM thought_forgotten g WHERE g.thought_id = e.source_id::uuid) THEN 'forgotten' ELSE 'gone' END
                WHEN t.id = ANY (v_chain) THEN 'superseded_here'
                WHEN EXISTS (SELECT 1 FROM ob1_superseded_by sb WHERE sb.old_id = t.id) THEN 'superseded'
                WHEN e.fp IS NOT NULL AND e.fp IS DISTINCT FROM COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) THEN 'moved'
                ELSE 'standing' END AS source_state
      FROM e LEFT JOIN thoughts t ON t.id = e.source_id::uuid
  )
  SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('source_id', s.source_id, 'relation', s.relation, 'set', s.set_no, 'source_state', s.source_state) ORDER BY s.ord) FROM s), '[]'::jsonb),
         COALESCE((SELECT jsonb_agg(jsonb_build_object('set', g.set_no, 'standing', g.standing, 'entries', g.n) ORDER BY g.set_no)
                     FROM (SELECT s.set_no, bool_and(s.source_state IN ('standing', 'moved', 'superseded_here')) AS standing, count(*)::int AS n
                             FROM s WHERE s.set_no IS NOT NULL GROUP BY s.set_no) g), '[]'::jsonb)
    INTO v_read, v_sets;

  -- ob1:support-any-set-suffices — one whole set standing supports the
  -- thought; every set fallen leaves it unsupported, never first-hand. Only
  -- a support record is judged: a derived_from reading is unknown.
  v_state := CASE WHEN v_origin = 'derived_from' THEN 'unknown'
                  WHEN jsonb_array_length(v_sets) = 0 THEN 'none'
                  WHEN jsonb_path_exists(v_sets, '$[*] ? (@.standing == true)') THEN 'supported'
                  ELSE 'unsupported' END;
  RETURN jsonb_build_object(
    'thought_id', p_thought_id,
    'origin', v_origin,
    'state', v_state,
    'coverage', CASE WHEN v_origin = 'support' THEN f.payload->>'coverage' ELSE 'unknown' END,
    'thought_moved', CASE WHEN v_origin = 'support' THEN (f.payload->>'fingerprint') IS DISTINCT FROM v_fp END,
    'entries', v_read,
    'sets', v_sets,
    'facet_id', f.id,
    'writer', f.payload->'writer',
    'recipe', f.payload->'recipe',
    'written_at', f.created_at);
END;
$$;

COMMENT ON FUNCTION support_of(uuid) IS
  'A thought''s support as it stands (SMD-3896), one level deep: {thought_id, origin (support: its active support record; derived_from: no record, and a derived_from listed as derived_from entries in no set, each id once, an element naming the thought itself or not a thought id left out, and after them, by id, each source a forget stripped from it (139) whose derived_from no write has set since, read back through ob1_forget_stripped (180, SMD-5472), so a forgotten source reads forgotten as a deleted one reads gone; none: neither, or a derived_from with no element left), state (for a support record, supported: a set stands; unsupported: sets exist and none stands; none: a record with no set. unknown: origin derived_from, listed, not judged, as the maintainer decided 2026-12-18 — derived_from declares no sets. none: origin none. Never first-hand), coverage (the record''s; unknown for derived_from and none), thought_moved (the thought''s fingerprint now differs from the record''s; null without a record), entries [{source_id, relation, set, source_state}], sets [{set, standing, entries}] in set order, facet_id, writer, recipe, written_at (null without a record)}. source_state: standing; moved (its fingerprint now differs from the one recorded; it still counts; a derived_from entry has none to differ); superseded_here (a thought on the thought''s own supersedes chain: the one it supersedes, that one''s, and so on, walked at most 100 steps; its content lives on in the thought; it still counts); superseded (068''s ob1_superseded_by names a successor), forgotten (139''s ledger) or gone (no row), which fall. A set stands while each of its entries stands, moved or is superseded_here; a contradicting entry is in no set. Reads the sources'' rows and pointers, never their support records, so a cycle cannot loop. NULL for an id that is not a thought, {forgotten: true} for one forgotten. STABLE. Migrations 173 / SMD-3896 and 180 / SMD-5472.';

CREATE OR REPLACE VIEW thought_support_entries AS
SELECT f.thought_id,
       'support'::text                                                   AS origin,
       f.id                                                              AS facet_id,
       (e.value->>'source_id')::uuid                                     AS source_id,
       e.value->>'source_fingerprint'                                    AS source_fingerprint,
       e.value->>'relation'                                              AS relation,
       CASE WHEN jsonb_typeof(e.value->'set') = 'number' THEN (e.value->>'set')::int END AS set_no,
       f.payload->>'coverage'                                            AS coverage
  FROM thought_facets f
  CROSS JOIN LATERAL jsonb_array_elements(f.payload->'entries') e
 WHERE f.kind = 'support' AND thought_facet_active(f)
UNION ALL
SELECT t.id                    AS thought_id,
       'derived_from'::text    AS origin,
       NULL::uuid              AS facet_id,
       d.source_id,
       NULL::text              AS source_fingerprint,
       'derived_from'::text    AS relation,
       -- No set: derived_from declares none, so it is listed, not judged (the
       -- maintainer, 2026-12-18; support_of reads it state unknown).
       NULL::int               AS set_no,
       'unknown'::text         AS coverage
  FROM thoughts t
  -- Each id once; an element that is not a thought id left out, the cast under
  -- a CASE on the pattern so no evaluation order makes the view throw on one
  -- (review pass 2).
  CROSS JOIN LATERAL (SELECT DISTINCT y.u AS source_id
                        FROM (SELECT CASE WHEN jsonb_typeof(x.value) = 'string'
                                           AND (x.value #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                          THEN (x.value #>> '{}')::uuid END AS u
                                FROM jsonb_array_elements(t.derived_from) x) y
                       WHERE y.u IS NOT NULL) d
 WHERE jsonb_typeof(t.derived_from) = 'array'
   -- An element naming the thought itself is no support of it (support_of's
   -- rule); 139's strip of a forgotten id leaves nothing here to fall.
   AND d.source_id <> t.id
   -- ob1:support-record-replaces-derived-from — a thought with an active
   -- support record reads through it alone.
   AND NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = t.id AND s.kind = 'support' AND thought_facet_active(s))
UNION ALL
-- ob1:support-reads-forgotten-sources (180, SMD-5472) — each source a forget
-- stripped from a thought's derived_from, with no write of that derived_from
-- since, read back through ob1_forget_stripped (one pair each; none that
-- derived_from names again, which was written since), not for a thought with
-- an active support record.
SELECT l.child, 'derived_from'::text, NULL::uuid, l.source, NULL::text, 'derived_from'::text, NULL::int, 'unknown'::text
  FROM ob1_forget_stripped(NULL, NULL) l
  JOIN thoughts t ON t.id = l.child
 WHERE NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = t.id AND s.kind = 'support' AND thought_facet_active(s));

COMMENT ON VIEW thought_support_entries IS
  'Every thought''s support entries, one row each (SMD-3896): an active support record''s (origin support, facet_id, source_fingerprint, relation, set_no — null for contradicts — and the record''s coverage), and, for a thought with a non-empty derived_from and no active support record, each derived_from element listed, not judged (origin derived_from, facet_id and source_fingerprint null, relation derived_from, set_no null — derived_from declares no set, as the maintainer decided 2026-12-18 — coverage unknown), each id once, but an element naming the thought itself or not a thought id (a raw write can store one; the cast is guarded, so it never makes the view throw); and, for a thought with no active support record, each source a forget stripped from its derived_from (139), with no write of it since, read back through ob1_forget_stripped, in the same shape, once, its derived_from empty or not (180, SMD-5472). derived_from keeps its meaning and no stored row changes. Migrations 173 / SMD-3896 and 180 / SMD-5472.';

CREATE OR REPLACE FUNCTION support_dependents(p_source uuid, p_limit int DEFAULT 500)
RETURNS TABLE (thought_id uuid, origin text, relation text, set_no int, facet_id uuid)
LANGUAGE sql
STABLE
AS $$
  SELECT d.thought_id, d.origin, d.relation, d.set_no, d.facet_id
    FROM (
      SELECT f.thought_id, 'support'::text AS origin, e.value->>'relation' AS relation,
             CASE WHEN jsonb_typeof(e.value->'set') = 'number' THEN (e.value->>'set')::int END AS set_no,
             f.id AS facet_id
        FROM thought_facets f
        CROSS JOIN LATERAL jsonb_array_elements(f.payload->'entries') e
       WHERE f.kind = 'support'
         AND f.payload->'entries' @> jsonb_build_array(jsonb_build_object('source_id', p_source::text))
         AND e.value->>'source_id' = p_source::text
         AND thought_facet_active(f)
      UNION ALL
      SELECT t.id, 'derived_from'::text, 'derived_from'::text, NULL::int, NULL::uuid
        FROM thoughts t
       WHERE t.derived_from @> jsonb_build_array(p_source::text)
         AND t.id <> p_source
         AND NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = t.id AND s.kind = 'support' AND thought_facet_active(s))
      UNION ALL
      -- ob1:support-reads-forgotten-sources (180, SMD-5472): a forgotten
      -- source's thoughts, whose derived_from its forget stripped and no
      -- write has set since, read back through ob1_forget_stripped (one
      -- derived_from names again was written since, so the branch above
      -- lists it and the function does not).
      SELECT t.id, 'derived_from'::text, 'derived_from'::text, NULL::int, NULL::uuid
        FROM ob1_forget_stripped(NULL, p_source) l
        JOIN thoughts t ON t.id = l.child
       WHERE NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = t.id AND s.kind = 'support' AND thought_facet_active(s))
    ) d
   ORDER BY d.thought_id, d.set_no NULLS LAST
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000)
$$;

COMMENT ON FUNCTION support_dependents(uuid, integer) IS
  'What rests on a thought (SMD-3896): each active support record naming p_source, one row per entry (origin support, its relation, set_no — null for contradicts — and the facet), through thought_facets_support_sources_idx; and each thought but p_source itself whose derived_from names it and that has no active support record (origin derived_from, relation derived_from, set_no null: derived_from declares no set, listed, not judged, as the maintainer decided 2026-12-18), through 025''s idx_thoughts_derived_from, by the id as stored: every public writer stores it lower-case (032''s validate_derived_from), and an upper-case id a raw write stored is read by the view and support_of, which cast it, but not found here; and, for a forgotten p_source, each thought its forget stripped from derived_from, with no write of it since and no active support record, read back through ob1_forget_stripped (180, SMD-5472). Ordered by thought_id, then set_no (nulls last); p_limit clamped to 1..2000 (default 500). One level; find_derivatives (025) and derivation_descendants (063) are unchanged. STABLE. Migrations 173 / SMD-3896 and 180 / SMD-5472.';
