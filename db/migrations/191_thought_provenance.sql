-- =============================================================================
-- Migration 191: the derivation read — each source's acquisition and upstream
--                entries, read beside its support and its impact (SMD-3895 PR 3)
-- =============================================================================
--
-- WHY
--   188 records how a thought's content was obtained, and 190 where it came
--   from. A summary's support record (173) names its sources, and the impact
--   walk (177) the thoughts resting on one; neither says how those thoughts
--   were obtained. Two notes copied from one report then read as two
--   sources. The maintainer decided (2026-12-23) that a derivation carries
--   its sources' provenance by being read, never copied into a summary.
--
-- WHAT (the maintainer's decisions, 2026-12-23 and 2026-12-30)
--   1. thought_provenance(p_ids): one object per standing thought among the
--      ids, keyed by id, holding:
--      * acquisition: the one on the thought's newest audit event that
--        declared one (188), with when it was declared and
--        text_changed_since, true when its text now differs from the text the
--        declaration was made on (by fingerprint, 003's idea of the same
--        text: an edit of white space or letter case alone is none, and a text
--        put back as it was reads unchanged), so the word may describe an
--        earlier text (2026-12-30); null
--        where no event declared one;
--      * upstreams: its open upstream entries and those closed unavailable,
--        in the order written, marked (190's ob1_upstream_json), the first
--        20, and more_upstreams counting the rest.
--      The server calls it in the same statement as support_of (its
--      entries' sources) and thought_impact (its page's thought rows), so
--      each answer and its provenance read one snapshot, and neither body is
--      carried. A role that cannot read thought_upstreams, or either of
--      thought_sources and thought_forgotten that every entry's mark reads, gets upstreams
--      null for each thought and upstreams_read false, and one that cannot
--      read thought_audit acquisition null and acquisition_read false, not a
--      refusal: the reads it sits beside answered without it before 191. At
--      most the first 1000 standing thoughts asked are read, more_thoughts
--      counting the rest: a thought known by derived_from alone names any
--      number (review pass 2: past 1000 the read raised, failing
--      thought_support where it answered before 191).
--   2. ob1_thought_acquisition(p_ids): the acquisition part, read from
--      thought_audit. The server's role reads the audit log through the
--      capture group.
--   3. ob1_upstream_forgotten_ref(p_ref): whether an import ref
--      (`<system>:<identity>`) names a source a forget recorded (139's ledger
--      keeps its system and identity_sha256) that no thought_sources row
--      holds again. db/backup.ts leaves such rows out of its export
--      (2026-12-30): a forgotten source's identity survives in plain text on
--      other thoughts' import entries (SMD-5766), and the backup does not
--      carry it further. The ref is split at its first colon (053 holds a
--      system to `[a-z][a-z0-9_-]*`), and the ledger read through a new
--      expression index on its identity hash, so the filter costs an index
--      probe a row (review pass 1: a scan of the ledger a row was 51 s at
--      20k import rows and 2k ledger rows).
--   4. EVERY FUNCTION RUNS AS ITS CALLER (the maintainer, 2026-12-31, review
--      pass 1). Run as their owner and callable by PUBLIC, the helpers let
--      any role test a guessed `<system>:<identity>` against the ledger,
--      which 139 hashes for exactly that reason. A role reads what it can
--      read: the backup's role SELECT on thought_forgotten and
--      thought_sources too.
--
-- NOT HERE
--   Removing those rows from the brain itself, and forget_thought naming
--   the thoughts copied from a forgotten one (SMD-5766). A restore: the
--   backup writes JSON files, and loading them back is not one (its header).
--
-- SAFETY
--   Three new functions, SECURITY INVOKER with PUBLIC's EXECUTE, as every
--   core read; one new index, on thought_forgotten's identity hash. No row
--   or grant changes. MINOR under MAINTAINING.md's versioning: a read's
--   answer gains a field. Re-applied: each function replaced as it was, the
--   index kept. test-schema [173].
--
-- Prerequisites
--   050 (thought_audit.seq), 053 (thought_sources), 139 (thought_forgotten),
--   188 (thought_audit.acquisition) and 190 (thought_upstreams,
--   ob1_upstream_json). Refused by name without them.
-- =============================================================================

DO $qc$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'seq' AND NOT attisdropped) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 191 needs 050 (thought_audit.seq); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_sources') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 191 needs 053 (thought_sources); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_forgotten') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 191 needs 139 (thought_forgotten); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thought_audit') AND attname = 'acquisition' AND NOT attisdropped) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 191 needs 188 (thought_audit.acquisition); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_upstreams') IS NULL OR to_regprocedure('ob1_upstream_json(thought_upstreams)') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 191 needs 190 (thought_upstreams, ob1_upstream_json); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- ob1_thought_acquisition — the newest declared acquisition, as its caller
-- ---------------------------------------------------------------------------
-- ob1:provenance-acquisition (WHAT 1, the maintainer, 2026-12-30) — the
-- newest event of the thought's current life that declared an acquisition, by
-- seq: none before its latest capture or delete, since an id can be captured
-- again after a delete (055's second incarnation, which db/ingest-records.ts
-- makes; review pass 5); a redacted event (139's forget) left out. text_changed_since: the text the
-- declaration was made on, which the first later update event naming content
-- (055's diff rule) holds as its `before`, at another fingerprint than the
-- text now (003's content_fingerprint_of, what update_thought calls the same
-- text). Two fingerprints a thought, however many edits follow: an edit of
-- white space or letter case alone still writes a content diff, and reading
-- each one's texts cost seconds a read at 60 such edits a source (review pass
-- 4). The text now is the row's, fingerprinted here, since a raw write may
-- leave the stored key stale (055); the two texts are compared first, so an
-- unchanged one is not fingerprinted at all. Only standing thoughts: a deleted one's
-- events outlive it (008), and a reader of its support already sees it gone.
CREATE OR REPLACE FUNCTION ob1_thought_acquisition(p_ids uuid[])
RETURNS TABLE (thought_id uuid, acquisition text, declared_at timestamptz, text_changed_since boolean)
LANGUAGE sql
STABLE
AS $$
  SELECT d.thought_id, d.acquisition, d.created_at,
         ch.text_then IS NOT NULL AND ch.text_then IS DISTINCT FROM t.content
           AND content_fingerprint_of(ch.text_then) IS DISTINCT FROM content_fingerprint_of(t.content)
    FROM (SELECT DISTINCT ON (a.thought_id) a.thought_id, a.acquisition, a.created_at, a.seq
            FROM thought_audit a
           WHERE a.thought_id = ANY (p_ids)
             AND a.acquisition IS NOT NULL
             AND a.redacted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM thought_audit k
                              WHERE k.thought_id = a.thought_id AND k.seq > a.seq AND k.action IN ('capture', 'delete'))
           ORDER BY a.thought_id, a.seq DESC) d
    JOIN thoughts t ON t.id = d.thought_id
    LEFT JOIN LATERAL (SELECT c.diff->'content'->>'before' AS text_then
                         FROM thought_audit c
                        WHERE c.thought_id = d.thought_id AND c.seq > d.seq
                          AND c.action = 'update' AND c.diff ? 'content'
                        ORDER BY c.seq
                        LIMIT 1) ch ON true
$$;

-- ---------------------------------------------------------------------------
-- ob1_upstream_forgotten_ref — an import ref naming a forgotten source
-- ---------------------------------------------------------------------------
-- ob1:upstreams-forgotten-ref (WHAT 3, the maintainer, 2026-12-30) — 139
-- writes a forget's source as {system, identity_sha256}; the ref is
-- `<system>:<identity>`, split at its first colon (a system holds none, 053),
-- the rest hashed as 139 hashes it. A source a thought_sources row holds
-- again is the brain's once more ("until a row stands there again", 139), and
-- not left out. NULL, or a ref with no colon after a first character: false.
-- An identity in other letter case is another identity, as 053 keys it.
CREATE INDEX IF NOT EXISTS thought_forgotten_source_hash_idx
  ON thought_forgotten ((evidence->'source'->>'identity_sha256'));

CREATE OR REPLACE FUNCTION ob1_upstream_forgotten_ref(p_ref text)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    strpos(p_ref, ':') > 1
    AND EXISTS (SELECT 1 FROM thought_forgotten f
                 WHERE f.evidence->'source'->>'identity_sha256' = encode(sha256(convert_to(substr(p_ref, strpos(p_ref, ':') + 1), 'UTF8')), 'hex')
                   AND f.evidence->'source'->>'system' = left(p_ref, strpos(p_ref, ':') - 1))
    AND NOT EXISTS (SELECT 1 FROM thought_sources s
                     WHERE s.system = left(p_ref, strpos(p_ref, ':') - 1) AND s.identity = substr(p_ref, strpos(p_ref, ':') + 1)),
    false)
$$;

COMMENT ON INDEX thought_forgotten_source_hash_idx IS
  'The forget ledger by its source''s identity hash (139''s evidence->source->identity_sha256), so ob1_upstream_forgotten_ref, which db/backup.ts calls for every import entry it exports, probes it rather than scanning the ledger (SMD-3895 PR 3). Migration 191.';

COMMENT ON FUNCTION ob1_thought_acquisition(uuid[]) IS
  'Each standing thought''s acquisition among p_ids (SMD-3895 PR 3): the one on its newest audit event (by seq) that declared one since its latest capture or delete (an id captured again after a delete starts a new life, 055), redacted events left out, with that event''s created_at (declared_at) and text_changed_since (the text now at another fingerprint, content_fingerprint_of''s, than the text the declaration was made on, the first later content edit''s before: an edit of white space or letter case alone is none, and a text put back reads unchanged; the word may describe an earlier text; the maintainer, 2026-12-30). No row for a thought that declared none or is not standing. SECURITY INVOKER: the caller reads thought_audit (the capture group''s grant); thought_provenance asks first. STABLE. Migration 191.';

COMMENT ON FUNCTION ob1_upstream_forgotten_ref(text) IS
  'Whether an import ref (<system>:<identity>, split at its first colon) names a source a forget recorded (139''s thought_forgotten.evidence->source: its system, and identity_sha256 the hash of the rest of the ref) that no thought_sources row holds again (SMD-3895 PR 3). db/backup.ts leaves such import entries out of its export (the maintainer, 2026-12-30; SMD-5766 removes them from the brain). False for NULL or a ref naming no forgotten source; an identity in other case is another. SECURITY INVOKER (the maintainer, 2026-12-31: as its owner, any role could test a guessed identity against the ledger): the caller reads thought_forgotten and thought_sources. STABLE. Migration 191.';

-- ---------------------------------------------------------------------------
-- thought_provenance — each thought's acquisition and upstream entries
-- ---------------------------------------------------------------------------
-- STABLE is load-bearing (review pass 4): a STABLE function's queries read the
-- calling statement's snapshot, so this and the support_of or thought_impact
-- it sits beside agree, and v_all and v_ids count one set of thoughts. VOLATILE
-- would take a snapshot a query, and a write between them could make
-- more_thoughts negative.
CREATE OR REPLACE FUNCTION thought_provenance(p_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_ids  uuid[];
  -- Every table an entry's read names (ob1_upstream_json's marks read thought_sources and thought_forgotten), each
  -- checked at the statement's start whatever branch runs (review pass 2).
  v_read boolean := has_table_privilege('thought_upstreams', 'SELECT') AND has_table_privilege('thought_sources', 'SELECT') AND has_table_privilege('thought_forgotten', 'SELECT');
  v_acq_read boolean := has_table_privilege('thought_audit', 'SELECT');
  v_ups  jsonb := '{}'::jsonb;
  v_acq  jsonb := '{}'::jsonb;
  v_all  int;
BEGIN
  -- ob1:provenance-bounded — the first 1000 standing thoughts in the order
  -- asked (a support record's entries', an impact page's), each once; the
  -- rest counted, not read. A support record names at most 200 sources (173)
  -- and an impact page 500 rows (177), but a derived_from any number.
  SELECT COALESCE(array_agg(x.id ORDER BY x.ord), '{}'::uuid[]) INTO v_ids
    FROM (SELECT t.id, min(u.ord) AS ord
            FROM unnest(COALESCE(p_ids, '{}'::uuid[])) WITH ORDINALITY u(id, ord)
            JOIN thoughts t ON t.id = u.id
           GROUP BY t.id
           ORDER BY min(u.ord)
           LIMIT 1000) x;
  SELECT count(DISTINCT t.id)::int INTO v_all FROM thoughts t WHERE t.id = ANY (COALESCE(p_ids, '{}'::uuid[]));
  -- ob1:provenance-upstreams-unread — a role without SELECT on
  -- thought_upstreams reads no entries, and one without SELECT on
  -- thought_audit no acquisition: the statement naming the table is not run
  -- for it, so the reads beside this one still answer.
  IF v_acq_read THEN
    SELECT COALESCE(jsonb_object_agg(a.thought_id::text, jsonb_build_object('word', a.acquisition, 'declared_at', a.declared_at, 'text_changed_since', a.text_changed_since)), '{}'::jsonb)
      INTO v_acq FROM ob1_thought_acquisition(v_ids) a;
  END IF;
  IF v_read THEN
    SELECT COALESCE(jsonb_object_agg(g.thought_id::text, jsonb_build_object('upstreams', g.entries, 'more', g.more)), '{}'::jsonb) INTO v_ups
      FROM (SELECT x.thought_id,
                   jsonb_agg(ob1_upstream_json(x.u) ORDER BY x.seq) FILTER (WHERE x.n <= 20) AS entries,
                   GREATEST(count(*) - 20, 0)::int AS more
              FROM (SELECT u.thought_id, u.seq, u, row_number() OVER (PARTITION BY u.thought_id ORDER BY u.seq) AS n
                      FROM thought_upstreams u
                     WHERE u.thought_id = ANY (v_ids) AND (u.closed_at IS NULL OR u.close_reason = 'unavailable')) x
             GROUP BY x.thought_id) g;
  END IF;
  RETURN jsonb_build_object(
    'upstreams_read', v_read,
    'acquisition_read', v_acq_read,
    'more_thoughts', v_all - cardinality(v_ids),
    'thoughts', COALESCE((
      SELECT jsonb_object_agg(i.id::text, jsonb_build_object(
               'acquisition', v_acq->(i.id::text),
               'upstreams', CASE WHEN v_read THEN COALESCE(v_ups->i.id::text->'upstreams', '[]'::jsonb) END,
               'more_upstreams', CASE WHEN v_read THEN COALESCE((v_ups->i.id::text->>'more')::int, 0) END))
        FROM unnest(v_ids) i(id)), '{}'::jsonb));
END;
$$;

COMMENT ON FUNCTION thought_provenance(uuid[]) IS
  'How each standing thought among p_ids was obtained and where its content came from (SMD-3895 PR 3): {upstreams_read (the caller can read thought_upstreams, and thought_sources and thought_forgotten, which the marks read), acquisition_read (the caller can read thought_audit), more_thoughts (standing thoughts past the first 1000 asked, in the order asked, not read), thoughts: {<id>: {acquisition ({word, declared_at, text_changed_since}, ob1_thought_acquisition''s; null where no event declared one, or acquisition_read is false), upstreams (its open entries and those closed unavailable, in the order written, the first 20, each ob1_upstream_json with its mark; null when upstreams_read is false), more_upstreams (how many past the 20; null likewise)}}}. An id that is no standing thought has no key; neither has one past the first 1000. The server reads it in the statement that reads support_of (its entries'' sources) or thought_impact (its page''s thought rows), one snapshot for both. SECURITY INVOKER; STABLE. Migration 191.';
