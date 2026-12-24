-- =============================================================================
-- Migration 179: a thought's valid window on its row — valid_from and
--                valid_until on thoughts, projected from the log; a
--                supersession closes the older thought's window and a cleared
--                pointer reopens it, by a queue and a pass (SMD-2011, PR 1)
-- =============================================================================
--
-- WHY
--   A `supersedes` pointer (025) says that one thought replaced another, and
--   the reads label the older one. Nothing says when it stopped holding, so
--   nothing can say what the brain held true at a time. 046 gave the write
--   event a valid window (thought_audit.valid_from / valid_until); no writer
--   fills it (0 of 17,259 events on the stable brain, docs/claim-validity.md)
--   and the row has no window at all. SMD-2011 decided (2026-10-14) that the
--   window lives in columns on thoughts, a projection of the log, and
--   (2026-12-21) that a supersession closes the older thought's window, a
--   cleared pointer reopens it, and the pointers already set are closed too.
--
-- WHAT
--   1. thoughts.valid_from and thoughts.valid_until, timestamptz, NULL by
--      default, held by a check that the window does not end before it
--      begins. NULL valid_from is unknown, read as created_at (SMD-2011's
--      Work 6, which the reads of PR 2 state); NULL valid_until is open.
--   2. The log carries the window as it carries a pointer: an update event
--      that moves either column records it in its diff as {before, after}, a
--      capture that sets one records its value. thoughts_write_audit (060's,
--      carried whole) adds the two to the diff it derives, so a raw write of
--      either is an event, and its check holds a projected row to the
--      event's window. ob1_project_thought_event (060's, carried whole)
--      writes them from the diff, so a fold rebuilds them. 046's
--      thought_audit.valid_from / valid_until stay what a writer DECLARED
--      about its own text (PR 3 routes a declaration into the diff); the diff
--      is what the row became.
--   3. ob1_window_queue: the thoughts whose window may have moved. Row
--      trigger thoughts_window_queue (AFTER INSERT, UPDATE OF supersedes,
--      valid_from, created_at, or DELETE on thoughts) queues the thought a
--      pointer names when the pointer is set, moved, cleared or its row
--      deleted, or that row's start moved, and a pointed-at thought whose own
--      start moved. Every writer reaches it: the three write functions
--      through the projector, the lapse, a raw write, 025's ON DELETE SET
--      NULL, a fold. A plain INSERT with no unique key: a writer never waits
--      on the queue.
--   4. ob1_window_close_of(id): where the window should close — the earliest
--      start (valid_from, else created_at) among the thoughts whose pointer
--      names it, never before the thought's own start; NULL (open) when no
--      pointer names it.
--   5. ob1_close_windows(limit): the pass. Takes up to `limit` queued rows
--      (FOR UPDATE SKIP LOCKED, deleted as taken, with every other row naming
--      a thought taken), and for each thought locks its row FOR NO KEY
--      UPDATE SKIP LOCKED — a row another transaction holds is queued again
--      at its first queued_at, never waited on — and, when
--      ob1_window_close_of differs from its valid_until, appends an update
--      event whose diff is {valid_until: {before, after}} under the caller's
--      ob1.actor and projects it. Returns what it did. sleep.ts runs it.
--      Its event (marked background 'windows', the window alone) leaves the
--      row's updated_at where it was: a close is not an edit, and a client's
--      if_unchanged_since must not read stale for it (the projector's rule;
--      a raw or stated window write moves it, as any edit does). It does
--      move the thought's newest audit seq, the version SMD-3900's
--      revalidate compares: a thought superseded since answers unmoved until
--      the pass closes its window, then moved (decided 2026-12-21).
--   6. The grants carried to the roles that hold them: the queue's INSERT to
--      every role inserting into thoughts (the trigger runs as the writer,
--      and only a write that moves a window reaches its INSERT), the pass's
--      SELECT, INSERT, UPDATE and DELETE to every role deleting work claims.
--   7. Every thought a pointer names is queued here: the backfill is the
--      pass's first run (decided 2026-12-21).
--
-- Why a pass and not the writers (decided 2026-12-21, SMD-2011's comment)
--   Closing the window inside a pointer write locks the older thought.
--   104's lock order (SMD-3046) has a taker lock its row and then, in its
--   lapse, the rows above it; deleting B (B supersedes A) would lock B and
--   then wait on A while another key's edit of A holds A and waits on B — a
--   cycle main cannot reach today. The pass holds no thought it waits on:
--   rows are taken with SKIP LOCKED, and it waits only for 068's node-state
--   buckets, as every projection does. docs/event-log-as-truth.md: a
--   contradiction is answered "by a supersession event that closes a window,
--   not by the projector". The window lags its pointer until the pass runs.
--
-- Not here
--   The reads (PR 2: the default label, valid_now, valid_at, thought_validity
--   reading the window); the stated window as a tool argument and how it
--   combines with a close (PR 3: until then the pass owns valid_until, and a
--   raw write's stated end is replaced when the thought is queued). The
--   LongMemEval measurement is SMD-5612's.
--
-- MINOR under the version rules: two nullable columns, a table, a trigger,
-- two new functions and two carried whole, every existing read unchanged.
-- test-schema [162].
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. The window on the row.
-- ---------------------------------------------------------------------------
ALTER TABLE thoughts
  ADD COLUMN IF NOT EXISTS valid_from  timestamptz,
  ADD COLUMN IF NOT EXISTS valid_until timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'thoughts'::regclass AND conname = 'thoughts_valid_window_check') THEN
    ALTER TABLE thoughts ADD CONSTRAINT thoughts_valid_window_check
      CHECK (valid_from IS NULL OR valid_until IS NULL OR valid_from <= valid_until);
  END IF;
END;
$$;

COMMENT ON COLUMN thoughts.valid_from IS
  'When the thought began to hold, as far as the brain knows: NULL is unknown, read as created_at (SMD-2011, Work 6). Written only from the log (an event''s diff); no writer sets it before SMD-2011''s PR 3. Migration 179 / SMD-2011.';
COMMENT ON COLUMN thoughts.valid_until IS
  'When the thought stopped holding: NULL is open. Set by ob1_close_windows when a supersedes pointer names the thought — the earliest start among the thoughts naming it (ob1_window_close_of) — and cleared when none does; an update event of its own, projected. Lags its pointer until the pass runs. Migration 179 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 2. The queue: thoughts whose window may have moved.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ob1_window_queue (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thought_id uuid        NOT NULL,
  queued_at  timestamptz NOT NULL DEFAULT now()
);

-- The pass deletes every row naming a thought it takes (review pass 3).
CREATE INDEX IF NOT EXISTS ob1_window_queue_thought ON ob1_window_queue (thought_id);

COMMENT ON TABLE ob1_window_queue IS
  'The thoughts whose valid window may have moved (SMD-2011): a row per pointer set, moved, cleared or deleted onto the thought, or a move of a pointed-at thought''s start, written by the trigger thoughts_window_queue as the writer. No unique key, so a writer never waits on another''s row; repeats are one thought to the pass. ob1_close_windows takes rows FOR UPDATE SKIP LOCKED and deletes them as taken, queueing a thought again when its row is held. thought_id is not a foreign key: a thought deleted since is counted gone. Migration 179 / SMD-2011.';

CREATE OR REPLACE FUNCTION thoughts_queue_window()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_ids   uuid[] := '{}';
  v_start boolean;
BEGIN
  -- ob1:window-queued-on-pointer — a CONTRACT SENTINEL, not prose (the 014
  -- convention); test-schema [162] reads it. The thought a pointer names,
  -- whenever the pointer is set, moved, cleared or its row deleted: the
  -- window to close or reopen is that thought's.
  IF TG_OP = 'INSERT' THEN
    v_ids := ARRAY[NEW.supersedes];
  ELSIF TG_OP = 'DELETE' THEN
    v_ids := ARRAY[OLD.supersedes];
  ELSE
    v_start := NEW.valid_from IS DISTINCT FROM OLD.valid_from OR NEW.created_at IS DISTINCT FROM OLD.created_at;
    IF NEW.supersedes IS DISTINCT FROM OLD.supersedes THEN
      v_ids := ARRAY[OLD.supersedes, NEW.supersedes];
    ELSIF v_start THEN
      -- The close is the earliest start among the thoughts naming it: this
      -- one's start moved.
      v_ids := ARRAY[NEW.supersedes];
    END IF;
    -- And this thought's own: a close is never before its own start.
    IF v_start AND EXISTS (SELECT 1 FROM thoughts t WHERE t.supersedes = NEW.id) THEN
      v_ids := v_ids || NEW.id;
    END IF;
  END IF;
  -- Nothing to queue — a capture or edit naming no pointer, a delete of a row
  -- holding none — returns before the INSERT: Postgres checks a statement's
  -- privilege when it starts, whatever rows it writes, so only a write that
  -- moves a window needs INSERT on the queue (review pass 1).
  IF NOT EXISTS (SELECT 1 FROM unnest(v_ids) AS x WHERE x IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  INSERT INTO ob1_window_queue (thought_id)
  SELECT DISTINCT x FROM unnest(v_ids) AS x WHERE x IS NOT NULL;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION thoughts_queue_window() IS
  'AFTER INSERT, UPDATE OF supersedes, valid_from, created_at, or DELETE on thoughts (thoughts_window_queue), as the writer: queues in ob1_window_queue the thought a pointer names when the pointer is set, moved (both ends), cleared or its row deleted, the named thought when the naming row''s start (valid_from, created_at) moves, and the row itself when its own start moves and a pointer names it; a write that queues nothing returns before the INSERT, so only a write that moves a window needs INSERT on the queue. Every writer reaches it — the write functions through the projector, the lapse, raw writes, 025''s ON DELETE SET NULL, a fold. ob1_close_windows drains it. Migration 179 / SMD-2011.';

DROP TRIGGER IF EXISTS thoughts_window_queue ON thoughts;
CREATE TRIGGER thoughts_window_queue
  AFTER INSERT OR UPDATE OF supersedes, valid_from, created_at OR DELETE ON thoughts
  FOR EACH ROW EXECUTE FUNCTION thoughts_queue_window();

-- ---------------------------------------------------------------------------
-- 3. The rule: where a thought's window closes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_window_close_of(p_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  -- The earliest start among the thoughts whose pointer names it (025's
  -- partial index on supersedes), each start its valid_from or, unknown,
  -- its created_at; never before the thought's own start, so a pointer onto
  -- a newer thought closes it where it opened rather than before. NULL when
  -- no pointer names it, or no such thought.
  SELECT CASE WHEN m.close IS NULL THEN NULL
              ELSE greatest(m.close, COALESCE(a.valid_from, a.created_at)) END
    FROM thoughts a,
         LATERAL (SELECT min(COALESCE(s.valid_from, s.created_at)) AS close
                    FROM thoughts s WHERE s.supersedes = a.id) m
   WHERE a.id = p_id
$$;

COMMENT ON FUNCTION ob1_window_close_of(uuid) IS
  'Where a thought''s valid window closes (SMD-2011): the earliest start — valid_from, else created_at (Work 6) — among the thoughts whose supersedes names it, never before the thought''s own start; NULL (open) when none does or the thought is not there. The pass, ob1_close_windows, writes it as valid_until. Migration 179 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 4. The pass.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_close_windows(p_limit integer DEFAULT 500)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_rows     integer;
  v_ids      uuid[];
  v_id       uuid;
  v_cur      timestamptz;
  v_new      timestamptz;
  v_source   text;
  v_ev       uuid;
  v_first    jsonb;   -- each id's earliest queued_at among the rows taken and their repeats
  v_actor    text := current_setting('ob1.actor', true);
  n_closed   integer := 0;
  n_reopened integer := 0;
  n_moved    integer := 0;
  n_same     integer := 0;
  n_gone     integer := 0;
  n_held     integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = format('ob1_close_windows: the limit is a number of queued rows from 1 to 10000, got %s', COALESCE(p_limit::text, 'NULL'));
  END IF;
  -- The rows, taken and deleted at once: two passes never take one row, and
  -- a row a writer queues meanwhile (not yet committed) is the next pass's.
  WITH taken AS (
    DELETE FROM ob1_window_queue q
     WHERE q.id IN (SELECT w.id FROM ob1_window_queue w ORDER BY w.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    RETURNING q.thought_id, q.queued_at
  )
  SELECT count(*), array_agg(DISTINCT thought_id),
         (SELECT jsonb_object_agg(f.thought_id, f.first) FROM (SELECT thought_id, min(queued_at) AS first FROM taken GROUP BY thought_id) f)
    INTO v_rows, v_ids, v_first FROM taken;
  -- Every other row naming a thought taken, deleted with it: the pass reads
  -- each thought whole, so its repeats behind the limit are the same work. A
  -- delete cascade queues the thought it removed once per pointer onto it,
  -- and without this the rows after them waited through every repeat (review
  -- pass 3: 100,000 repeats, a window behind them closed 201 calls later).
  -- SKIP LOCKED again: a row another pass holds stays its.
  WITH dup AS (
    DELETE FROM ob1_window_queue q
     WHERE q.id IN (SELECT w.id FROM ob1_window_queue w WHERE w.thought_id = ANY (v_ids) FOR UPDATE SKIP LOCKED)
    RETURNING q.thought_id, q.queued_at
  )
  SELECT v_rows + count(*),
         COALESCE(v_first, '{}'::jsonb)
           || COALESCE((SELECT jsonb_object_agg(d.thought_id, d.first)
                          FROM (SELECT thought_id, min(queued_at) AS first FROM dup GROUP BY thought_id) d
                         WHERE NOT COALESCE(v_first, '{}'::jsonb) ? d.thought_id::text
                            OR d.first < (v_first->>d.thought_id::text)::timestamptz), '{}'::jsonb)
    INTO v_rows, v_first FROM dup;
  -- ob1:window-pass-marks-its-events — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); test-schema [162] reads it. The pass's events are its
  -- own: background 'windows' over whatever actor the caller set, so a pass
  -- run by hand neither moves updated_at nor wakes sleep (review pass 3).
  -- Restored before the return.
  PERFORM set_config('ob1.actor',
    (COALESCE(CASE WHEN v_actor ~ '^\s*\{' THEN v_actor::jsonb END, '{}'::jsonb) || '{"background": "windows"}'::jsonb)::text, true);

  FOREACH v_id IN ARRAY COALESCE(v_ids, '{}'::uuid[]) LOOP
    -- ob1:window-pass-waits-on-no-row — a CONTRACT SENTINEL, not prose (the
    -- 014 convention); test-schema [162] reads it. A row another transaction
    -- holds is queued again, never waited on: the pass holds 068's buckets
    -- from the thoughts it has projected, and a wait on a row while holding
    -- one is the deadlock 104 names.
    SELECT t.valid_until, t.metadata->>'source' INTO v_cur, v_source
      FROM thoughts t WHERE t.id = v_id
       FOR NO KEY UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM thoughts t WHERE t.id = v_id) THEN
        -- Queued again at the time it was first queued, so preflight's age
        -- reads a row held for ever as old (review pass 3).
        INSERT INTO ob1_window_queue (thought_id, queued_at)
        VALUES (v_id, COALESCE((v_first->>v_id::text)::timestamptz, now()));
        n_held := n_held + 1;
      ELSE
        n_gone := n_gone + 1;
      END IF;
      CONTINUE;
    END IF;
    -- Read once the row is held: a pointer committed before this statement
    -- is in it, and one committed after queued its thought again.
    v_new := ob1_window_close_of(v_id);
    IF v_new IS NOT DISTINCT FROM v_cur THEN
      n_same := n_same + 1;
      CONTINUE;
    END IF;
    -- An event of its own, under the caller's ob1.actor with the pass's
    -- background mark, projected at once: 060's check holds the row to it.
    v_ev := ob1_append_thought_event(v_id, 'update', v_source,
              jsonb_build_object('valid_until', jsonb_build_object('before', v_cur, 'after', v_new)), NULL);
    PERFORM ob1_project_thought_event(v_ev);
    IF v_cur IS NULL THEN
      n_closed := n_closed + 1;
    ELSIF v_new IS NULL THEN
      n_reopened := n_reopened + 1;
    ELSE
      n_moved := n_moved + 1;
    END IF;
  END LOOP;
  PERFORM set_config('ob1.actor', COALESCE(v_actor, ''), true);

  RETURN jsonb_build_object(
    'taken',     COALESCE(v_rows, 0),
    'thoughts',  COALESCE(cardinality(v_ids), 0),
    'closed',    n_closed,
    'reopened',  n_reopened,
    'moved',     n_moved,
    'unchanged', n_same,
    'gone',      n_gone,
    'held',      n_held,
    'queued',    (SELECT count(*) FROM ob1_window_queue));
END;
$$;

COMMENT ON FUNCTION ob1_close_windows(integer) IS
  'The window pass (SMD-2011): takes up to p_limit rows of ob1_window_queue (1 to 10000, default 500; FOR UPDATE SKIP LOCKED, deleted as taken, with every other row naming a thought taken), its events marked background ''windows'' over the caller''s ob1.actor (restored after), and for each thought named locks its row FOR NO KEY UPDATE SKIP LOCKED — one another transaction holds is queued again at its first queued_at (held), one gone is counted (gone) — and, when ob1_window_close_of differs from its valid_until, appends an update event with diff {valid_until: {before, after}} and projects it. Returns {taken, thoughts, closed, reopened, moved, unchanged, gone, held, queued}: queued is what the queue holds after. Waits on no thought''s row. db/sleep.ts runs it with its writes marked background. Migration 179 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 5. The projector (060's, carried whole): the window from the diff.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_project_thought_event(
  p_event           uuid,
  p_embedding       vector({{EMBEDDING_DIM}}) DEFAULT NULL,
  p_embedding_model text    DEFAULT NULL,
  p_replay          boolean DEFAULT false
)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  e            thought_audit%ROWTYPE;
  v_content    text;
  v_fp         text;
  -- By the column's type, not by name: a DECLAREd type is resolved when the
  -- body compiles in the caller's session, under the caller's search_path,
  -- and a brain with pgvector off its path (db/test-search-path.ts) has no
  -- `vector` by name — a 2-argument text capture would have failed on it
  -- (cold read, first review pass). Parameters resolve once, at CREATE.
  v_vec        thoughts.embedding%TYPE;
  v_model      text;
  v_target     text;
  v_found      boolean := false;
  v_prev_amend text := current_setting('ob1.actor_amend', true);
  v_prev_cited text := current_setting('ob1.cited_delete', true);
BEGIN
  SELECT * INTO e FROM thought_audit WHERE id = p_event;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ob1_project_thought_event: no event % in thought_audit', p_event;
  END IF;
  -- A replay is the OWNER's. p_replay is a plain argument on a function
  -- PUBLIC executes (SECURITY INVOKER writers must), and a replay is exempt
  -- from the check's live rules — the latest-event rule, the vector's
  -- presence — so a role that is not the table's owner passing `true` could
  -- roll a row back to an earlier event with no event (run-it, second
  -- review pass: pass 1's rule sat on the live arm alone). The fold runs as
  -- the owner; the trigger honours ob1.projecting_replay on the same terms.
  IF p_replay AND NOT pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = 'thoughts'::regclass), 'USAGE') THEN
    RAISE EXCEPTION USING
      ERRCODE = 'insufficient_privilege',
      MESSAGE = 'ob1_project_thought_event: a replay is the owner''s — this role may project live events only',
      DETAIL  = current_user::text;
  END IF;
  -- The model a replay reads the snapshot under: 006's configured one. Read
  -- on a replay alone — the live path needs no privilege on ob1_config (the
  -- capture role has none; the fold runs as the owner).
  IF p_replay THEN
    SELECT value INTO v_target FROM ob1_config WHERE key = 'embedding_model';
  END IF;

  -- The row's triggers see the event id (the audit trigger checks instead of
  -- writing; 001's stamp yields for this row) and 050's pass-through (the
  -- metadata is already stamped in the event).
  PERFORM set_config('ob1.projecting', p_event::text, true);
  PERFORM set_config('ob1.projecting_thought', e.thought_id::text, true);
  PERFORM set_config('ob1.projecting_replay', CASE WHEN p_replay THEN 'on' ELSE '' END, true);
  PERFORM set_config('ob1.actor_amend', 'backfill', true);
  -- 046's anti-inheritance rule, kept: the setting a raw write would read is
  -- cleared before any row moves, so a cascaded row cannot inherit a stance,
  -- cites or a window declared for another write.
  PERFORM set_config('ob1.event', '', true);

  IF e.action = 'capture' THEN
    IF NOT COALESCE(e.diff ? 'content', false) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'OB003',
        MESSAGE = 'ob1_project_thought_event: the capture event carries no content (008''s shape) — the log is not the payload store for this thought, and the row cannot be projected from it',
        DETAIL  = e.thought_id::text,
        HINT    = 'SELECT backfill_thought_payloads(NULL) fills the capture rows 055 can derive; the fold reports the rest.';
    END IF;
    v_content := e.diff->>'content';
    v_fp      := content_fingerprint_of(v_content);
    -- 018's rule on a replay (the decision's fill for a raw insert's key):
    -- NULL when another live row already holds this text's key — 003's
    -- partial unique index admits one holder, and a fold that meets a raw
    -- twin (the dogfood brain has four) must land it as the twin it was,
    -- not abort on the index (cold read, second review pass). Live, the
    -- writer's read under the fingerprint lock found no holder, and a raw
    -- writer's race is the merge arm's (upsert_thought).
    IF p_replay AND EXISTS (SELECT 1 FROM thoughts t WHERE t.content_fingerprint = v_fp AND t.id <> e.thought_id) THEN
      v_fp := NULL;
    END IF;
    IF p_replay THEN
      SELECT s.embedding, s.embedding_model INTO v_vec, v_model
        FROM ob1_embedding_snapshot s
       WHERE s.content_fingerprint = v_fp AND s.embedding_model = v_target;
    ELSE
      v_vec   := p_embedding;
      v_model := CASE WHEN p_embedding IS NULL THEN NULL ELSE p_embedding_model END;
    END IF;
    -- Live, a capture whose row stands is a re-projection: the INSERT would
    -- meet the primary key before the trigger could say so (run-it, third
    -- review pass) — refused here by name instead. A replay after a delete
    -- brings the row back, for the tombstone that follows in the log's order
    -- to take again.
    IF NOT p_replay AND EXISTS (SELECT 1 FROM thoughts t WHERE t.id = e.thought_id) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'OB002',
        MESSAGE = 'ob1_project_thought_event: a live projection of a capture whose row stands — an earlier event re-projected',
        DETAIL  = e.thought_id::text;
    END IF;
    -- metadata as the event holds it: a payload's `"metadata": null` is
    -- jsonb null on the row (046's COALESCE does not replace it, 050's guard
    -- leaves it) and stays so here — a NULLIF would turn it into SQL NULL,
    -- and the check, applying the same NULLIF, would not see the difference.
    -- An update's after keeps the NULLIF: a raw `SET metadata = NULL` is SQL
    -- NULL, and JSON encodes both the same.
    INSERT INTO thoughts (id, content, content_fingerprint, metadata, embedding, embedding_model, derived_from, supersedes, created_at, updated_at, valid_from, valid_until)
    VALUES (
      e.thought_id, v_content, v_fp,
      e.diff->'metadata',
      v_vec, v_model,
      NULLIF(e.diff->'derived_from', 'null'::jsonb),
      (e.diff->>'supersedes')::uuid,
      -- The row's own created_at when the event carries one (a backdating
      -- writer), else the write's clock; updated_at is the write's clock as
      -- 001's default makes it.
      COALESCE((e.diff->>'created_at')::timestamptz, e.created_at), e.created_at,
      -- 179 (SMD-2011): the window a capture set, NULL (unknown, open) otherwise.
      (e.diff->>'valid_from')::timestamptz, (e.diff->>'valid_until')::timestamptz);

  ELSIF e.action = 'update' THEN
    IF e.diff ? 'content' THEN
      v_content := e.diff->'content'->>'after';
      IF p_replay THEN
        -- The vector by the new text's key, if a live write ever snapshotted one.
        SELECT s.embedding, s.embedding_model INTO v_vec, v_model
          FROM ob1_embedding_snapshot s
         WHERE s.content_fingerprint = content_fingerprint_of(v_content) AND s.embedding_model = v_target;
        v_found := FOUND;
      ELSE
        -- The live edit's vector, or none: update_thought writes p_embedding beside a new text (018/021).
        v_vec   := p_embedding;
        v_model := CASE WHEN p_embedding IS NULL THEN NULL ELSE p_embedding_model END;
      END IF;
    END IF;
    -- Faithful, not corrective: a key the event does not move stays as it
    -- was (a raw content UPDATE around the functions leaves 018's stale key
    -- live, and the replay leaves it too); a vector the event does not flip
    -- stays unless the snapshot holds one for the new text.
    UPDATE thoughts t SET
      content             = CASE WHEN e.diff ? 'content' THEN v_content ELSE t.content END,
      content_fingerprint = CASE WHEN e.diff ? 'content_fingerprint' THEN e.diff->'content_fingerprint'->>'after'
                                 ELSE t.content_fingerprint END,
      metadata            = CASE WHEN e.diff ? 'metadata' THEN NULLIF(e.diff->'metadata'->'after', 'null'::jsonb) ELSE t.metadata END,
      supersedes          = CASE WHEN e.diff ? 'supersedes' THEN (e.diff->'supersedes'->>'after')::uuid ELSE t.supersedes END,
      derived_from        = CASE WHEN e.diff ? 'derived_from' THEN NULLIF(e.diff->'derived_from'->'after', 'null'::jsonb) ELSE t.derived_from END,
      -- ob1:valid-window-projected — a CONTRACT SENTINEL, not prose (the 014
      -- convention); preflight's `window pass` row and test-schema [162] read
      -- it. 179 (SMD-2011): the window, as a pointer is — a key the event moves.
      valid_from          = CASE WHEN e.diff ? 'valid_from' THEN (e.diff->'valid_from'->>'after')::timestamptz ELSE t.valid_from END,
      valid_until         = CASE WHEN e.diff ? 'valid_until' THEN (e.diff->'valid_until'->>'after')::timestamptz ELSE t.valid_until END,
      embedding           = CASE WHEN e.diff ? 'content' AND NOT p_replay THEN v_vec
                                 WHEN e.diff ? 'content' AND (e.diff->>'embedding_present') = 'false' THEN NULL
                                 WHEN e.diff ? 'content' AND v_found THEN v_vec
                                 WHEN e.diff ? 'content' THEN t.embedding
                                 WHEN p_embedding IS NOT NULL THEN p_embedding
                                 WHEN (e.diff->>'embedding_present') = 'false' THEN NULL
                                 ELSE t.embedding END,
      embedding_model     = CASE WHEN e.diff ? 'content' AND NOT p_replay THEN v_model
                                 WHEN e.diff ? 'content' AND (e.diff->>'embedding_present') = 'false' THEN NULL
                                 WHEN e.diff ? 'content' AND v_found THEN v_model
                                 WHEN e.diff ? 'content' THEN t.embedding_model
                                 WHEN p_embedding IS NOT NULL THEN p_embedding_model
                                 WHEN (e.diff->>'embedding_present') = 'false' THEN NULL
                                 ELSE t.embedding_model END,
      -- ob1:window-close-keeps-updated-at — a CONTRACT SENTINEL, not prose (the
      -- 014 convention); test-schema [162] reads it. 179 (SMD-2011): the window
      -- pass's own event — marked background 'windows', moving the window
      -- alone — leaves updated_at where it was. A close is the pass's, not an
      -- edit: moving the stamp would make a client's if_unchanged_since read
      -- stale (review pass 1). Keyed on the pass's mark and not on the diff's
      -- shape: a raw write of the window moves updated_at live (001's stamp),
      -- and a writer stating a window (SMD-2011 PR 3) edits the thought, so
      -- both move it here too, and a fold matches the live row (review pass 2).
      updated_at          = CASE WHEN e.actor_context->>'background' = 'windows'
                                  AND e.diff <> '{}'::jsonb
                                  AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(e.diff) k WHERE k NOT IN ('valid_from', 'valid_until'))
                                 THEN t.updated_at ELSE e.created_at END
    WHERE t.id = e.thought_id;
    -- No row: nothing was projected and the check never ran. A fold that
    -- meets an update before its capture, or after a raw delete, must hear
    -- so rather than report the event applied (cold read, first review pass).
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = 'OB003',
        MESSAGE = 'ob1_project_thought_event: the update event names a thought with no row — projected out of order, or the row removed around the log',
        DETAIL  = e.thought_id::text;
    END IF;

  ELSIF e.action = 'delete' THEN
    -- On a replay a tombstone never refuses: the delete happened, and 042's
    -- guard (which reads ob1.cited_delete, default refuse) would otherwise
    -- abort the whole fold on a thought that was cited when it went. The
    -- facets it detaches are a projection rebuilt apart.
    IF p_replay THEN
      PERFORM set_config('ob1.cited_delete', 'detach', true);
    END IF;
    -- A tombstone for a row already gone deletes nothing and is not refused:
    -- the state it asserts holds.
    DELETE FROM thoughts WHERE id = e.thought_id;
  ELSE
    RAISE EXCEPTION 'ob1_project_thought_event: unknown action %', e.action;
  END IF;

  -- Cleared and restored before the return: a raw write later in this
  -- transaction meets the appending arm and 050's stamp, not the check and
  -- the pass-through; a raw DELETE meets the guard's mode as the caller had
  -- it (as delete_thought restores its own). A RAISE above leaves them set
  -- — the transaction, or the caller's sub-block, rolls the settings back
  -- with the rows (set_config with is_local is transactional).
  PERFORM set_config('ob1.projecting', '', true);
  PERFORM set_config('ob1.projecting_thought', '', true);
  PERFORM set_config('ob1.projecting_replay', '', true);
  PERFORM set_config('ob1.actor_amend', COALESCE(v_prev_amend, ''), true);
  PERFORM set_config('ob1.cited_delete', COALESCE(v_prev_cited, ''), true);
  RETURN e.thought_id;
END;
$$;

COMMENT ON FUNCTION ob1_project_thought_event(uuid, vector, text, boolean) IS
  'The projector (SMD-1997, step 2): applies one thought_audit event to the thoughts row — capture -> INSERT (the row''s created_at from the event when it carries one, else the event''s own), update -> UPDATE by the event''s afters (refused, SQLSTATE OB003, when no row stands: the event is out of order or the row went around the log), delete -> DELETE (a row already gone is nothing to refuse) — and returns the thought id. Live, the audit trigger holds the event to be the thought''s latest by seq (SQLSTATE OB002): a re-projection of an earlier event would roll the row back with no event. A replay (p_replay) is the table owner''s alone (insufficient_privilege otherwise), exempt from the live rules. A fold replays in the log''s order — seq since ob1_config.audit_seq_exact_since, (created_at, seq) before it (055''s rule; created_at is the transaction''s clock and inverts a row''s history). Faithful, not corrective: a key the event does not move stays, a vector the event does not flip stays unless (on a replay) ob1_embedding_snapshot holds one for the new text; live, the caller''s vector and label are written. Refuses a capture event without content (SQLSTATE OB003). Announces itself in ob1.projecting (the event id), ob1.projecting_thought and ob1.projecting_replay so the audit trigger checks instead of appending and 001''s stamp yields; runs 050''s stamp under ob1.actor_amend = ''backfill''; clears ob1.event; on a replay runs the citation guard in detach mode. Clears the three and restores ob1.actor_amend and ob1.cited_delete before returning. Called by upsert_thought, update_thought and delete_thought (live) and by the fold (SMD-2117, p_replay). Since 179 it writes valid_from and valid_until from the diff, a capture''s value or an update''s after, and the window pass''s own event (background ''windows'', the window alone) leaves updated_at as it was (SMD-2011); ob1_close_windows calls it too. Migration 060 / SMD-2116; 179 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 6. The audit trigger (060's, carried whole): the window in the diff it
--    derives, and in the check.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thoughts_write_audit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_proj   text := COALESCE(current_setting('ob1.projecting', true), '');
  v_replay boolean := false;
  v_raw    text;
  event    jsonb;
  v_action text;
  v_id     uuid;
  v_source text;
  v_diff   jsonb;
  e        thought_audit%ROWTYPE;
BEGIN
  v_action := CASE TG_OP WHEN 'INSERT' THEN 'capture' WHEN 'UPDATE' THEN 'update' ELSE 'delete' END;
  v_id     := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  v_source := CASE WHEN TG_OP = 'DELETE' THEN OLD.metadata->>'source' ELSE NEW.metadata->>'source' END;

  /**
   * ob1:capture-event-carries-content — the rule is ob1_thought_diff's (046's
   * diff with the three additions of 055: a capture's content and, when the
   * writer set one, its created_at; an update's key move). The row's
   * created_at is carried only when it differs from the transaction's now()
   * — a defaulted column equals it and says nothing a replay could not
   * supply from the event's own clock; a writer's own value (a backdating
   * ingester's) is what a replay could not know otherwise. Computed first,
   * on every path: the check below compares it to the event, the raw path
   * appends it.
   */
  v_diff := ob1_thought_diff(
    v_action,
    OLD.content, NEW.content,
    OLD.metadata, NEW.metadata,
    OLD.embedding IS NOT NULL, NEW.embedding IS NOT NULL,
    OLD.supersedes, NEW.supersedes,
    OLD.derived_from, NEW.derived_from,
    OLD.content_fingerprint, NEW.content_fingerprint,
    CASE WHEN TG_OP = 'INSERT' AND NEW.created_at IS DISTINCT FROM now() THEN NEW.created_at END);
  -- ob1:valid-window-in-the-diff — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `window pass` row and test-schema [162] read it.
  -- 179 (SMD-2011): the valid window joins the diff as a pointer does — a
  -- capture's value when set, an update's {before, after} when it moved —
  -- so a raw write of it is an event, and the check below holds a
  -- projection to it. Here and not in ob1_thought_diff: the write
  -- functions never move it, and its fourteen-argument signature stays.
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('valid_from', NEW.valid_from);
    END IF;
    IF NEW.valid_until IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('valid_until', NEW.valid_until);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
      v_diff := v_diff || jsonb_build_object('valid_from', jsonb_build_object('before', OLD.valid_from, 'after', NEW.valid_from));
    END IF;
    IF NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
      v_diff := v_diff || jsonb_build_object('valid_until', jsonb_build_object('before', OLD.valid_until, 'after', NEW.valid_until));
    END IF;
  END IF;

  IF v_proj = 'vector' THEN
    -- ob1:projection-checked-against-its-event — a CONTRACT SENTINEL, not
    -- prose (the 014 convention); preflight's `audit events` and test-schema
    -- read it. A refresh moves the vector and its label and nothing else:
    -- the label is not in the diff, and the vector's PRESENCE must not move
    -- either — a vector arriving on a row without one, or a NULL replacing
    -- one, is an event (046 records the presence), not a refresh, so the
    -- diff must be empty (cold read, first review pass: the prototype
    -- stripped embedding_present before comparing, and a refresh could blank
    -- a vector with no trace in the log).
    IF TG_OP <> 'UPDATE' OR v_diff <> '{}'::jsonb THEN
      RAISE EXCEPTION USING
        ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: a vector refresh changed more than the vector, or moved its presence — that is an event, not a refresh',
        DETAIL  = v_diff::text;
    END IF;
    RETURN NULL;
  ELSIF v_proj <> '' THEN
    IF v_proj !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: ob1.projecting is neither ''vector'' nor an event id', DETAIL = v_proj;
    END IF;
    SELECT * INTO e FROM thought_audit WHERE id = v_proj::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: ob1.projecting names an event that is not in the log', DETAIL = v_proj;
    END IF;
    -- A replay's exemptions — the presence rule, the latest-event rule, the
    -- cascaded pointer not re-appended — are the owner's: a hand-set
    -- ob1.projecting_replay by any other role reads as a live write (run-it,
    -- second review pass). Computed here and not in DECLARE: an uncorrelated
    -- (SELECT … FROM pg_class) is an InitPlan Postgres evaluates before the
    -- AND, on every raw write too (maintainer read, third review pass).
    IF COALESCE(current_setting('ob1.projecting_replay', true), '') = 'on' THEN
      v_replay := pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE');
    END IF;
    IF e.thought_id <> v_id THEN
      -- ANOTHER row moved under this event's projection: a consequence the
      -- schema itself draws, judged on the WHOLE diff (a cascade that also
      -- moved a vector is not a bump). A tombstone's ON DELETE SET NULL
      -- (025) writes every successor's pointer; 042's citation guard bumps a
      -- citing thought's updated_at on a detach.
      IF v_diff = '{}'::jsonb THEN
        RETURN NULL;  -- a bump (updated_at is not in the diff): nothing to record
      END IF;
      IF e.action = 'delete' AND TG_OP = 'UPDATE'
         AND v_diff = jsonb_build_object('supersedes', jsonb_build_object('before', e.thought_id, 'after', NULL)) THEN
        -- The FK's consequence. Live: audited as its own update, as 046 does
        -- (the successor's row says when its pointer went). Replay: the log
        -- already holds that event and will replay it — appending again
        -- would double the log.
        IF NOT v_replay THEN
          PERFORM ob1_append_thought_event(v_id, 'update', NEW.metadata->>'source', v_diff, NULL);
        END IF;
        RETURN NULL;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: a row other than the event''s moved under its projection',
        DETAIL  = jsonb_build_object('event', jsonb_build_object('thought_id', e.thought_id, 'action', e.action),
                                     'row', jsonb_build_object('thought_id', v_id, 'action', v_action, 'diff', v_diff))::text;
    END IF;

    -- The event must be the thought's LATEST, live: a row that is an earlier
    -- event's image is a rollback the log does not record — whether the
    -- projector was handed the event or ob1.projecting was set by hand for a
    -- raw write (run-it, second review pass: pass 1 held it in the projector
    -- alone, and a raw UPDATE under a hand-set setting walked round it). A
    -- later event inside this write's own window is a trigger on the LOG
    -- writing the row during a function-borne write — refused too, by name:
    -- the row would end where the log does not say (a stated constraint of
    -- the contract; the row triggers the contract admits are on thoughts).
    -- One index probe on thought_audit(thought_id) a projected write. A
    -- replay walks the log in order and is exempt.
    IF NOT v_replay AND EXISTS (SELECT 1 FROM thought_audit a WHERE a.thought_id = v_id AND a.seq > e.seq) THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the event projected is not the thought''s latest — an earlier event re-projected, or a trigger on the log wrote the row during this write',
        DETAIL  = jsonb_build_object('thought_id', v_id, 'event', e.id, 'seq', e.seq)::text;
    END IF;
    -- The vector's PRESENCE: live, the projector writes what the event says
    -- (a flip named, or none), so a vector dropped or conjured under an event
    -- that names no flip is a divergence. On a replay the snapshot may miss,
    -- so presence is not held there.
    IF NOT v_replay
       AND (e.diff->'embedding_present') IS DISTINCT FROM (v_diff->'embedding_present') THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the projection moved the vector''s presence in a way its event does not name',
        DETAIL  = jsonb_build_object('event', e.diff->'embedding_present', 'row', v_diff->'embedding_present')::text;
    END IF;
    v_diff := v_diff - 'embedding_present';  -- the vector itself is a projection (SMD-1998), not the event's claim
    IF e.action <> v_action THEN
      RAISE EXCEPTION USING ERRCODE = 'OB002',
        MESSAGE = 'thoughts_write_audit: the projected row''s action is not the event''s',
        DETAIL  = jsonb_build_object('event', e.action, 'row', v_action)::text;
    END IF;
    -- The event's AFTER image against the row, and nothing moved that the
    -- event does not name. Afters rather than before/after pairs: on a replay
    -- a cascade may have applied part of a later event already (the successor
    -- whose pointer a tombstone nulled), so its before differs and its diff
    -- is a subset — the state the event asserts is what must hold.
    IF TG_OP = 'INSERT' THEN
      -- The key is not in a capture event (003's rule lives in the functions
      -- and the projector derives it from the content): derived here the same
      -- way, so a row that claims another key under a capture's projection is
      -- refused (cold read, first review pass).
      -- A NULL key is 018's state (another row holds the text's key) and
      -- claims nothing; any other key must be the content's.
      IF (e.diff->>'content') IS DISTINCT FROM NEW.content
         OR (NEW.content_fingerprint IS NOT NULL AND content_fingerprint_of(e.diff->>'content') IS DISTINCT FROM NEW.content_fingerprint)
         OR (e.diff->'metadata') IS DISTINCT FROM NEW.metadata
         OR (e.diff ? 'created_at' AND (e.diff->>'created_at')::timestamptz IS DISTINCT FROM NEW.created_at)
         OR NULLIF(e.diff->'derived_from', 'null'::jsonb) IS DISTINCT FROM NEW.derived_from
         OR (e.diff->>'supersedes')::uuid IS DISTINCT FROM NEW.supersedes
         -- 179: the window the capture set, or none.
         OR (e.diff->>'valid_from')::timestamptz IS DISTINCT FROM NEW.valid_from
         OR (e.diff->>'valid_until')::timestamptz IS DISTINCT FROM NEW.valid_until THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projected row diverges from its capture event',
          DETAIL  = jsonb_build_object('event', e.diff - 'content', 'row', v_diff - 'content')::text;
      END IF;
    ELSIF TG_OP = 'DELETE' THEN
      -- The row projected away must be the one the tombstone describes (008
      -- keeps it in full): live, delete_thought read it one statement
      -- earlier; on a replay this is the difference between "the log said
      -- what was there" and "it was checked" (cold read, first review pass:
      -- the prototype checked captures and updates alone).
      -- Each key compared when the tombstone carries it — 008's shape has
      -- the content and the metadata alone, 025's the provenance too, and an
      -- absent key asserts nothing (run-it, second review pass). jsonb null
      -- and SQL NULL read as one on both sides: a raw row's NULL metadata is
      -- a JSON null in its tombstone (jsonb_build_object), and the row itself
      -- may hold either.
      IF (e.diff ? 'previous_content' AND (e.diff->>'previous_content') IS DISTINCT FROM OLD.content)
         OR (e.diff ? 'previous_metadata' AND NULLIF(e.diff->'previous_metadata', 'null'::jsonb) IS DISTINCT FROM NULLIF(OLD.metadata, 'null'::jsonb))
         OR (e.diff ? 'previous_derived_from' AND NULLIF(e.diff->'previous_derived_from', 'null'::jsonb) IS DISTINCT FROM NULLIF(OLD.derived_from, 'null'::jsonb))
         OR (e.diff ? 'previous_supersedes' AND (e.diff->>'previous_supersedes')::uuid IS DISTINCT FROM OLD.supersedes) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the row projected away diverges from its tombstone',
          DETAIL  = jsonb_build_object('event', e.diff - 'previous_content', 'row', v_diff - 'previous_content')::text;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NOT (SELECT COALESCE(bool_and(k IN (SELECT jsonb_object_keys(e.diff))), true) FROM jsonb_object_keys(v_diff) k) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projection moved a column its event does not name',
          DETAIL  = jsonb_build_object('event', e.diff - 'embedding_present', 'row', v_diff)::text;
      END IF;
      IF (e.diff ? 'content' AND (e.diff->'content'->>'after') IS DISTINCT FROM NEW.content)
         OR (e.diff ? 'metadata' AND NULLIF(e.diff->'metadata'->'after', 'null'::jsonb) IS DISTINCT FROM NEW.metadata)
         OR (e.diff ? 'supersedes' AND (e.diff->'supersedes'->>'after')::uuid IS DISTINCT FROM NEW.supersedes)
         OR (e.diff ? 'derived_from' AND NULLIF(e.diff->'derived_from'->'after', 'null'::jsonb) IS DISTINCT FROM NEW.derived_from)
         OR (e.diff ? 'content_fingerprint' AND (e.diff->'content_fingerprint'->>'after') IS DISTINCT FROM NEW.content_fingerprint)
         -- 179: the window's afters.
         OR (e.diff ? 'valid_from' AND (e.diff->'valid_from'->>'after')::timestamptz IS DISTINCT FROM NEW.valid_from)
         OR (e.diff ? 'valid_until' AND (e.diff->'valid_until'->>'after')::timestamptz IS DISTINCT FROM NEW.valid_until) THEN
        RAISE EXCEPTION USING ERRCODE = 'OB002',
          MESSAGE = 'thoughts_write_audit: the projected row diverges from its update event',
          DETAIL  = jsonb_build_object('event', e.diff - 'embedding_present', 'row', v_diff)::text;
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  /**
   * A raw write — 046's path as 055 left it. The event is read ONCE and the
   * setting cleared, so a raw write later in the same transaction cannot
   * inherit a stance, cites or window declared for another row. A tombstone
   * declares nothing: on DELETE the event is not read at all
   * (thoughts_delete_clears_event, 046's BEFORE DELETE statement trigger,
   * clears it before any row work). A value that does not begin as an
   * object is a hand-set thing that is no event; one that begins as an
   * object but is malformed fails the write loudly (046).
   */
  v_raw := current_setting('ob1.event', true);
  IF v_raw IS NOT NULL AND v_raw <> '' THEN
    PERFORM set_config('ob1.event', '', true);
    IF TG_OP <> 'DELETE' AND v_raw ~ '^\s*\{' THEN
      event := v_raw::jsonb;
    END IF;
  END IF;

  /**
   * An update that changed nothing is not an event (008). 046: an unchanged
   * write that DECLARED an event is an event — a restatement with a stance,
   * cites or a window is recorded with an empty diff; one carrying only a
   * trust or an actor_kind goes on to the key's word in the append, where
   * the late gate decides. (`?|` on a NULL event is NULL; NOT NULL is NULL;
   * the IF takes the row — so the NULL case is spelled: no event, no row.)
   */
  IF TG_OP = 'UPDATE' AND v_diff = '{}'::jsonb
     AND NOT COALESCE(event ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind'], false) THEN
    RETURN NULL;
  END IF;

  -- ob1:audit-event-from-the-key holds here through ob1_append_thought_event,
  -- which carries the sentinel and the rule: who from the key and the
  -- registry, the ceiling, the door, the claim filed, 046's late gate.
  PERFORM ob1_append_thought_event(v_id, v_action, v_source, v_diff, event);
  RETURN NULL;  -- AFTER trigger; the return value is ignored.
END;
$$;

COMMENT ON FUNCTION thoughts_write_audit() IS
  'AFTER INSERT OR UPDATE OR DELETE on thoughts (thoughts_audit, 008). Since 060 two arms: under ob1.projecting = <event id> it is the CHECK — recomputes the diff from the row through ob1_thought_diff and raises SQLSTATE OB002 unless the row is the event''s AFTER image and moved only columns the event names (the vector''s presence held on a live write, not a replay; a row other than the event''s accepted as a bump or as a tombstone''s nulled successor pointer, which it appends live and skips on a replay); under ob1.projecting = ''vector'' it holds that only the vector moved. Without a setting — a raw write — it appends as 046/055 did: derives the event from OLD and NEW, holds 008''s no-op guard, reads and clears the ob1.event handoff once, and appends through ob1_append_thought_event. Since 179 the diff it derives carries the valid window (a capture''s valid_from / valid_until when set, an update''s {before, after} when moved), and the check holds a projection to it (SMD-2011). Migration 008 / 025 / 046 / 055 / 060 (SMD-2116) / 179 (SMD-2011).';

-- ---------------------------------------------------------------------------
-- 7. The grants, carried (as 140, 153, 174 and 176 carry theirs): the queue's
--    INSERT to every role that inserts into thoughts (the capture group's
--    mark), since the trigger runs as the writer; and the pass's SELECT,
--    INSERT, UPDATE and DELETE (UPDATE for its FOR UPDATE SKIP LOCKED) to
--    every role that deletes work claims (the worker group's). A role granted
--    before 179 keeps every write it had.
-- ---------------------------------------------------------------------------
DO $grant$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'thoughts'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'INSERT'
  LOOP
    EXECUTE format('GRANT INSERT ON ob1_window_queue TO %s', v_role);
  END LOOP;
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'thought_work_claims'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'DELETE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ob1_window_queue TO %s', v_role);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- 8. The backfill is the pass's first run: every thought a pointer names,
--    queued. The pass closes each window as an event of its own, marked
--    background 'windows'; the migration writes no event.
-- ---------------------------------------------------------------------------
INSERT INTO ob1_window_queue (thought_id)
SELECT DISTINCT t.supersedes FROM thoughts t
 WHERE t.supersedes IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM ob1_window_queue q WHERE q.thought_id = t.supersedes);
