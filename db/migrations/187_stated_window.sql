-- =============================================================================
-- Migration 187: a stated valid window — capture_thought and update_thought say
--                when a thought began and stopped holding; the window closes at
--                the stated end or the earliest superseder's start, whichever
--                comes first (SMD-2011, PR 3)
-- =============================================================================
--
-- WHY
--   179 gave a thought a valid window and closes it where a supersession names
--   the thought. Nothing lets a writer say when a fact began or ended: 046's
--   event takes valid_from and valid_until, and they reach the audit row alone.
--   So "Acme was our vendor until June" reads as holding still, and a fact
--   learned late reads as beginning when it was captured.
--
-- WHAT (the maintainer's decisions, 2026-12-28)
--   1. thoughts.stated_until, the end a writer stated, kept apart from
--      valid_until, the end the window has. The window closes at whichever
--      comes first: the stated end or the earliest superseder's start.
--      Clearing the pointer reopens it to the stated end, not to open.
--   2. The write sets valid_until at once (ob1_window_close, the one rule, over
--      the pointers standing), so a stated end shows without the pass. The pass
--      (179's ob1_close_windows, unchanged) reads the same rule through
--      ob1_window_close_of.
--   3. A stated start after the window's close moves the end with it: a window
--      of no length, which 179's check refused. The reply says so
--      (window.end_moved) and names what closed it (closed_by, null where the
--      stated end did).
--   4. A stated end that has passed moves no state of thought_validity and
--      leaves no thought out of the eligible read: valid time is what the
--      window field, valid_now and valid_at read.
--
-- WHO WRITES WHAT
--   update_thought: p_event's valid_from and valid_until. An absent key leaves
--   the row's, a JSON null clears it, a value states it (032's three states).
--   An end written to valid_until by hand, with no stated end and no pointer,
--   stays through an edit that does not name the end (179 left it so), unless
--   that edit states a start past it: the window then opens.
--   An end stated before the start the row already states is refused,
--   WINDOW_ORDER, nothing written: only a start moves an end.
--   upsert_thought (the 2- and 3-argument forms; the 4-argument one delegates):
--   a fresh text's row takes the event's window. A re-capture does not, as it
--   takes no provenance (035): the row keeps its own, the event records the
--   declaration, and the answer's window.written is false. A JSON null in a
--   capture's event states nothing, as since 046.
--   A raw write of stated_until queues the thought, and the pass applies it.
--
-- WHAT THE READS SAY
--   ob1_windows_of and thought_validity (183's, carried whole):
--   * closed_by is null where the stated end came first, where every thought
--     naming this one is undated, which closes nothing (179's min), or where the
--     stated end still stands past an earlier superseder's start: the pass has
--     not run since the pointer was set.
--   * from is null where no start is stated and the window ended before the
--     capture: the thought held before the brain learned it, and created_at,
--     Work 6's default, would be a start after the end. An undated start reads
--     as begun (PR 2b's rule), so valid_at before the end finds the thought.
--   * thought_validity's window gains from_stated (whether from is a stated
--     start or the capture's time) and until_stated (whether the stated end is
--     what closed it). The server's page labels read the same two off the row.
--
-- SAFETY
--   One nullable column, two functions added, nine replaced at their
--   signatures, one trigger re-made with a column more. No row is written, no
--   grant moves. No writer stated a window before this, so no row's window
--   changes at apply. A brain rolled back to an older server keeps what was
--   stated. MINOR under MAINTAINING.md's versioning. This file is the last
--   definer of upsert_thought(text, jsonb) and (text, jsonb, vector),
--   update_thought, ob1_project_thought_event, thoughts_write_audit,
--   thoughts_queue_window, ob1_window_close_of, ob1_windows_of and
--   thought_validity: 060, 080, 148, 165, 179 or 183 applied by hand over it
--   puts back a body that drops a stated window.
--
-- Prerequisites
--   080, 148, 179, 183 and 184. Applied by `bun db/migrate.ts`. Re-applied, the
--   same bodies.
-- =============================================================================

DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (1, '148 (update_thought)', to_regprocedure('update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)') IS NULL),
      (2, '179 (ob1_close_windows)', to_regprocedure('ob1_close_windows(integer)') IS NULL),
      (3, '179 (thoughts.valid_until)', NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('thoughts') AND attname = 'valid_until' AND NOT attisdropped)),
      (4, '183 (ob1_windows_of)', to_regprocedure('ob1_windows_of(uuid[])') IS NULL),
      (5, '184 (ob1_write_event_grounded)', to_regprocedure('ob1_write_event_grounded(jsonb, boolean)') IS NULL),
      (6, '073 (ob1_declared_trust)', to_regprocedure('ob1_declared_trust(jsonb, jsonb, jsonb)') IS NULL),
      (7, '164 (settled_parts_on)', to_regprocedure('settled_parts_on(uuid[], int)') IS NULL)
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 187 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. The stated end on the row.
-- ---------------------------------------------------------------------------
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS stated_until timestamptz;

COMMENT ON COLUMN thoughts.stated_until IS
  'The end of the valid window a writer stated: NULL is none stated. valid_until is where the window closes, the earlier of this and the earliest superseder''s start (ob1_window_close). Written only from the log (an event''s diff). Migration 187 / SMD-2011.';
COMMENT ON COLUMN thoughts.valid_from IS
  'When the thought began to hold, as its writer stated it: NULL is none stated, read as created_at (SMD-2011, Work 6), or as unknown where the window ended before the capture. Written only from the log (an event''s diff). Migration 179; stated since 187 / SMD-2011.';
COMMENT ON COLUMN thoughts.valid_until IS
  'When the thought stopped holding: NULL is open. The earlier of the stated end (stated_until) and the earliest start among the thoughts whose supersedes names it (ob1_window_close). A write that states a window sets it at once; a pointer''s move is applied by ob1_close_windows, an update event of its own, so it lags its pointer until the pass runs. Migration 179; 187 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 2. The rule: where a window closes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_window_close(p_id uuid, p_from timestamptz, p_created timestamptz, p_stated timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  -- ob1:window-closes-at-the-earlier — a CONTRACT SENTINEL, not prose (the 014
  -- convention); test-schema [169] reads it.
  -- The stated end, never before a stated start; the earliest superseder's
  -- start (025's partial index on supersedes; an undated one closes nothing),
  -- never before the thought's own start, stated or captured (179's clamp).
  -- LEAST passes over a NULL: with neither, the window is open. A stated end is
  -- held to a stated start alone: one before the capture is a fact that ended
  -- before the brain learned it, whose start is unknown, so the capture's time
  -- holds no superseder back either (review pass 1: a superseder in February
  -- lost to an end stated in May, on a thought captured in December).
  SELECT LEAST(
           CASE WHEN p_stated IS NOT NULL THEN GREATEST(p_stated, p_from) END,
           CASE WHEN m.close IS NOT NULL THEN GREATEST(m.close, COALESCE(p_from, CASE WHEN p_stated < p_created THEN NULL ELSE p_created END)) END)
    FROM (SELECT min(COALESCE(s.valid_from, s.created_at)) AS close FROM thoughts s WHERE s.supersedes = p_id) m
$$;

COMMENT ON FUNCTION ob1_window_close(uuid, timestamptz, timestamptz, timestamptz) IS
  'Where the valid window of thought p_id closes, given its stated start, its created_at and its stated end (SMD-2011): the earlier of the stated end (never before the stated start) and the earliest start (valid_from, else created_at) among the thoughts whose supersedes names it (never before the thought''s own start, its created_at where none is stated and the stated end is not before it); NULL (open) with neither. ob1_window_close_of reads it for a row as it stands, update_thought for the row a stated window would leave. STABLE. Migration 187 / SMD-2011.';

CREATE OR REPLACE FUNCTION ob1_window_close_of(p_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  SELECT ob1_window_close(a.id, a.valid_from, a.created_at, a.stated_until) FROM thoughts a WHERE a.id = p_id
$$;

COMMENT ON FUNCTION ob1_window_close_of(uuid) IS
  'Where a thought''s valid window closes as its row stands (SMD-2011): ob1_window_close over its valid_from, created_at and stated_until; NULL (open) when nothing closes it or the thought is not there. The pass, ob1_close_windows, writes it as valid_until. Migration 179; 187 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 3. A capture's window: the diff's keys, from the event it declares.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_capture_window(p_event jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  -- A fresh row is named by no pointer, so its window ends at the stated end
  -- (validate_write_event has held the two in order).
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'valid_from', p_event->'valid_from', 'valid_until', p_event->'valid_until', 'stated_until', p_event->'valid_until'))
$$;

COMMENT ON FUNCTION ob1_capture_window(jsonb) IS
  'The window keys a capture''s diff takes from its write event (validate_write_event''s normalised object): valid_from, and valid_until and stated_until at the stated end; {} where it states none. upsert_thought''s two inserting forms add it. IMMUTABLE. Migration 187 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 4. The queue's trigger (179's, carried whole): a stated end queues its own row.
-- ---------------------------------------------------------------------------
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
    -- 187: a raw row stating an end and not closed there: the pass applies it.
    IF NEW.stated_until IS NOT NULL AND NEW.valid_until IS DISTINCT FROM NEW.stated_until THEN
      v_ids := v_ids || NEW.id;
    END IF;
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
    -- 187: a stated end, or a start beside one, moved: a write that states a
    -- window has set valid_until itself and the pass finds it so; a raw one has
    -- not.
    ELSIF NEW.stated_until IS DISTINCT FROM OLD.stated_until OR (v_start AND NEW.stated_until IS NOT NULL) THEN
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
  'AFTER INSERT, UPDATE OF supersedes, valid_from, stated_until, created_at, or DELETE on thoughts (thoughts_window_queue), as the writer: queues in ob1_window_queue the thought a pointer names when the pointer is set, moved (both ends), cleared or its row deleted, the named thought when the naming row''s start (valid_from, created_at) moves, and the row itself when its own start moves and a pointer names it, or its stated end moves or stands beside a moved start, or it is inserted with a stated end its valid_until is not at (187); a write that queues nothing returns before the INSERT, so only a write that moves a window needs INSERT on the queue. Every writer reaches it — the write functions through the projector, the lapse, raw writes, 025''s ON DELETE SET NULL, a fold. ob1_close_windows drains it. Migration 179; 187 / SMD-2011.';

DROP TRIGGER IF EXISTS thoughts_window_queue ON thoughts;
CREATE TRIGGER thoughts_window_queue
  AFTER INSERT OR UPDATE OF supersedes, valid_from, stated_until, created_at OR DELETE ON thoughts
  FOR EACH ROW EXECUTE FUNCTION thoughts_queue_window();

-- ---------------------------------------------------------------------------
-- 5. The projector (179's, carried whole): the stated end from the diff.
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
    INSERT INTO thoughts (id, content, content_fingerprint, metadata, embedding, embedding_model, derived_from, supersedes, created_at, updated_at, valid_from, valid_until, stated_until)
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
      (e.diff->>'valid_from')::timestamptz, (e.diff->>'valid_until')::timestamptz,
      -- 187: and the end it stated.
      (e.diff->>'stated_until')::timestamptz);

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
      -- ob1:stated-end-projected — a CONTRACT SENTINEL, not prose (the 014
      -- convention); test-schema [169] reads it.
      stated_until        = CASE WHEN e.diff ? 'stated_until' THEN (e.diff->'stated_until'->>'after')::timestamptz ELSE t.stated_until END,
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
  'The projector (SMD-1997, step 2): applies one thought_audit event to the thoughts row — capture -> INSERT (the row''s created_at from the event when it carries one, else the event''s own), update -> UPDATE by the event''s afters (refused, SQLSTATE OB003, when no row stands: the event is out of order or the row went around the log), delete -> DELETE (a row already gone is nothing to refuse) — and returns the thought id. Live, the audit trigger holds the event to be the thought''s latest by seq (SQLSTATE OB002): a re-projection of an earlier event would roll the row back with no event. A replay (p_replay) is the table owner''s alone (insufficient_privilege otherwise), exempt from the live rules. A fold replays in the log''s order — seq since ob1_config.audit_seq_exact_since, (created_at, seq) before it (055''s rule; created_at is the transaction''s clock and inverts a row''s history). Faithful, not corrective: a key the event does not move stays, a vector the event does not flip stays unless (on a replay) ob1_embedding_snapshot holds one for the new text; live, the caller''s vector and label are written. Refuses a capture event without content (SQLSTATE OB003). Announces itself in ob1.projecting (the event id), ob1.projecting_thought and ob1.projecting_replay so the audit trigger checks instead of appending and 001''s stamp yields; runs 050''s stamp under ob1.actor_amend = ''backfill''; clears ob1.event; on a replay runs the citation guard in detach mode. Clears the three and restores ob1.actor_amend and ob1.cited_delete before returning. Called by upsert_thought, update_thought and delete_thought (live) and by the fold (SMD-2117, p_replay). Since 179 it writes valid_from and valid_until from the diff, a capture''s value or an update''s after, and the window pass''s own event (background ''windows'', the window alone) leaves updated_at as it was (SMD-2011); ob1_close_windows calls it too. Since 187 it writes stated_until, the end a writer stated, the same way. Migration 060 / SMD-2116; 179, 187 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 6. The audit trigger (179's, carried whole): the stated end in the diff it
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
    -- ob1:stated-end-in-the-diff — a CONTRACT SENTINEL, not prose (the 014
    -- convention); test-schema [169] reads it.
    IF NEW.stated_until IS NOT NULL THEN
      v_diff := v_diff || jsonb_build_object('stated_until', NEW.stated_until);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
      v_diff := v_diff || jsonb_build_object('valid_from', jsonb_build_object('before', OLD.valid_from, 'after', NEW.valid_from));
    END IF;
    IF NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
      v_diff := v_diff || jsonb_build_object('valid_until', jsonb_build_object('before', OLD.valid_until, 'after', NEW.valid_until));
    END IF;
    IF NEW.stated_until IS DISTINCT FROM OLD.stated_until THEN
      v_diff := v_diff || jsonb_build_object('stated_until', jsonb_build_object('before', OLD.stated_until, 'after', NEW.stated_until));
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
         OR (e.diff->>'valid_until')::timestamptz IS DISTINCT FROM NEW.valid_until
         OR (e.diff->>'stated_until')::timestamptz IS DISTINCT FROM NEW.stated_until THEN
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
         OR (e.diff ? 'valid_until' AND (e.diff->'valid_until'->>'after')::timestamptz IS DISTINCT FROM NEW.valid_until)
         OR (e.diff ? 'stated_until' AND (e.diff->'stated_until'->>'after')::timestamptz IS DISTINCT FROM NEW.stated_until) THEN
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
  'AFTER INSERT OR UPDATE OR DELETE on thoughts (thoughts_audit, 008). Since 060 two arms: under ob1.projecting = <event id> it is the CHECK — recomputes the diff from the row through ob1_thought_diff and raises SQLSTATE OB002 unless the row is the event''s AFTER image and moved only columns the event names (the vector''s presence held on a live write, not a replay; a row other than the event''s accepted as a bump or as a tombstone''s nulled successor pointer, which it appends live and skips on a replay); under ob1.projecting = ''vector'' it holds that only the vector moved. Without a setting — a raw write — it appends as 046/055 did: derives the event from OLD and NEW, holds 008''s no-op guard, reads and clears the ob1.event handoff once, and appends through ob1_append_thought_event. Since 179 the diff it derives carries the valid window (a capture''s valid_from / valid_until when set, an update''s {before, after} when moved), and the check holds a projection to it (SMD-2011); since 187 stated_until too. Migration 008 / 025 / 046 / 055 / 060 (SMD-2116) / 179, 187 (SMD-2011).';

-- ---------------------------------------------------------------------------
-- 7. upsert_thought's two inserting forms (080's, carried whole): a fresh row
--    takes the window its event states.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION upsert_thought(p_content text, p_payload jsonb DEFAULT '{}')
RETURNS jsonb AS $$
DECLARE
  v_fingerprint text;
  v_id          uuid;
  v_existed     boolean := false;
  v_event       jsonb;
  v_decl        jsonb;  -- 073: v_event with the payload's trust folded in
  v_old_meta    jsonb;
  v_new_meta    jsonb;
  v_diff        jsonb;
  v_ev          uuid;
  v_keep        boolean;  -- 080: p_payload.recapture = 'keep'
BEGIN
  -- 005's guard, carried forward verbatim.
  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload);
  END IF;

  -- 060: 005's guard for the payload's metadata too — an array, a string or
  -- a number there made the row's metadata that shape, after which every
  -- later event had no source and no mark (run-it, second review pass;
  -- 046's COALESCE accepted it). A JSON null stays, as 046 and the
  -- projector keep it.
  IF p_payload ? 'metadata' AND jsonb_typeof(p_payload->'metadata') NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.metadata must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload->'metadata');
  END IF;

  -- 080: what a re-capture may write — 'merge', the default, or 'keep' —
  -- refused here by the key's name, before the write is known to be one.
  -- A JSON null is no word, as the lineage envelope's is.
  IF p_payload ? 'recapture' AND jsonb_typeof(p_payload->'recapture') <> 'null'
     AND (jsonb_typeof(p_payload->'recapture') <> 'string' OR p_payload->>'recapture' NOT IN ('keep', 'merge')) THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.recapture must be "keep" or "merge", got %.', p_payload->'recapture';
  END IF;
  v_keep := COALESCE(p_payload->>'recapture' = 'keep', false);

  -- 008's actor, as the 3-argument form has read it since then (033): the
  -- append attributes the capture through the two-step fallback instead of
  -- recording NULL. Transaction-local.
  IF p_payload ? 'actor' THEN
    PERFORM set_config('ob1.actor', p_payload->>'actor', true);
  END IF;

  -- 046: the write event's shape, refused here as a bad payload is. 060: the
  -- event rides the append, and the setting a raw write later in this
  -- transaction would read is cleared here, as 046 cleared it before its
  -- write.
  v_event := validate_write_event(p_payload->'event');
  PERFORM set_config('ob1.event', '', true);
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` and `edit signature` read it.
  -- 073: a payload's metadata.trust is a declaration — folded into the event
  -- once the row is read (v_decl, below: on a re-capture an echo of the
  -- row's own trust is none), so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).

  v_fingerprint := content_fingerprint_of(p_content);

  -- ob1:capture-takes-fingerprint-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 033: the lock 018
  -- takes for an edit that would take this key, spelled the same, taken
  -- before the row read so a concurrent writer of this text has committed
  -- before the read runs (READ COMMITTED).
  PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));

  -- 060: the row read the 3-argument form has had since 035, under the same
  -- advisory lock — 046's form was a pure INSERT ... ON CONFLICT with no row
  -- lock. A named delta, unobservable to a caller: the advisory lock already
  -- serialises every writer of this text.
  SELECT id, metadata INTO v_id, v_old_meta
    FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;

  -- ob1:capture-sets-write-event — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` reads it. 046: the declared
  -- event reaches the audit row — since 060 by the append itself, not by a
  -- setting the trigger reads.
  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 060: the event
  -- is appended first and the row projected from it.
  v_existed := FOUND;
  IF NOT v_existed THEN
    BEGIN
      v_id       := gen_random_uuid();
      v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', NULL);
      v_new_meta := ob1_actor_stamp(COALESCE(p_payload->'metadata', '{}'::jsonb), v_decl->>'trust');
      v_diff     := ob1_thought_diff('capture', NULL, p_content, NULL, v_new_meta, false, false,
                                     NULL, NULL, NULL, NULL, NULL, v_fingerprint);
      -- ob1:capture-states-its-window — a CONTRACT SENTINEL, not prose (the 014
      -- convention); test-schema [169] reads it. 187 (SMD-2011): the window
      -- the event states is the row's.
      v_diff     := v_diff || COALESCE(ob1_capture_window(v_event), '{}'::jsonb);
      v_ev       := ob1_append_thought_event(v_id, 'capture', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NULL THEN
        RAISE EXCEPTION 'upsert_thought: the append recorded no capture event for %', v_id;
      END IF;
      PERFORM ob1_project_thought_event(v_ev);
    EXCEPTION WHEN unique_violation THEN
      -- A writer that takes no fingerprint lock — a raw import, a backfill,
      -- a community schema — committed this text between the row read and
      -- the projection. 046's INSERT ... ON CONFLICT merged into it; the
      -- projector's INSERT meets the unique index. The event rolls back with
      -- this block; the row that landed is read under the lock still held
      -- and merged as a re-capture (run-it, first review pass). A raw row
      -- written on THIS connection inside the append — a trigger on the log
      -- — rolls back with the block, so nothing is found and the violation
      -- is re-raised as itself (run-it, second review pass).
      SELECT id, metadata INTO v_id, v_old_meta
        FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE;
      END IF;
      v_existed := true;
      v_ev := NULL;
    END;
  END IF;
  IF v_existed AND v_keep THEN
    -- ob1:recapture-keep-leaves-the-row — a CONTRACT SENTINEL, not prose (the
    -- 014 convention); preflight's `atomic capture` reads it. 080: under
    -- 'keep' (the server's word for a key that cannot read) the existing row
    -- is left as it is — no merge, no event, no updated_at; this form takes
    -- no vector, so nothing at all (SMD-2539).
    NULL;
  ELSIF v_existed THEN
    -- A re-capture: the metadata merged as 046's ON CONFLICT merged it, the
    -- stamp kept (050: the mark follows the content, and the content is the
    -- same), 046's no-op gate — an update event only when the merge changed
    -- something or the envelope declared stance, cites or a window; a write
    -- that changes nothing writes nothing and moves no updated_at (060's
    -- named delta).
    v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', v_old_meta);
    v_new_meta := ob1_actor_stamp_kept(v_old_meta || COALESCE(p_payload->'metadata', '{}'::jsonb), v_old_meta);
    v_diff     := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_new_meta, false, false,
                                   NULL, NULL, NULL, NULL, v_fingerprint, v_fingerprint);
    IF v_diff <> '{}'::jsonb OR COALESCE(v_decl ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind'], false) THEN
      v_ev := ob1_append_thought_event(v_id, 'update', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NOT NULL THEN  -- 046's late gate may drop an unchanged write carrying only a trust or an actor_kind
        PERFORM ob1_project_thought_event(v_ev);
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint)
         -- 187 (SMD-2011): whether the window the event stated is the row's. A
         -- re-capture's is not, as its provenance is not (035). And the ends as
         -- the database read them: a region's clock is an instant only here.
         || CASE WHEN COALESCE(v_event ?| ARRAY['valid_from', 'valid_until'], false)
                 THEN jsonb_build_object('window', jsonb_build_object('written', NOT v_existed, 'from', v_event->'valid_from', 'until', v_event->'valid_until')) ELSE '{}'::jsonb END;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION upsert_thought(text, jsonb) IS
  'Capture without a vector: content + metadata, merged into the row holding the same normalised text. Reads p_payload.actor (008, here since 033) for the audit row. Takes the fingerprint advisory lock before the row read (033), the one update_thought takes, so a capture and an edit of one text are serialised (READ COMMITTED), and since 060 locks the row it lands on FOR NO KEY UPDATE as the 3-argument form does. Refuses a non-object payload (005). Reads no provenance from the envelope. Reads p_payload.event (046) — {stance, cites, valid_from, valid_until, trust, actor_kind} — validated by validate_write_event and carried by the append. Since 060 the event is appended first (ob1_append_thought_event) and the row projected from it (ob1_project_thought_event); a re-capture that changes nothing writes nothing and moves no updated_at. Called by PostgREST clients by name and the two-step capture fallback; the servers capture through the 3- and 4-argument forms. Since 073 a payload''s metadata.trust is a declaration folded into the event (ob1_declared_trust) and a new text''s metadata carries the trust the append records (ob1_actor_stamp(jsonb, text)); a re-capture keeps the row''s. Since 080 p_payload.recapture = ''keep'' leaves an existing row as it is — no merge, no event, no updated_at; absent or ''merge'' is the merge above, any other value is refused (SMD-2539). Since 187 (SMD-2011) a fresh text''s row takes the window its event states (valid_from; stated_until and valid_until at the stated end), a re-capture''s row keeps its own (update_thought states one there), and an event stating one is answered window: {written, from, until}, the ends as read. Migration 003 / 005 / 033 / 035 / 046 / 060 (SMD-2116) / 073 (SMD-1724) / 080 (SMD-2539) / 187 (SMD-2011).';

CREATE OR REPLACE FUNCTION upsert_thought(
  p_content   text,
  p_payload   jsonb,
  p_embedding vector({{EMBEDDING_DIM}})
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_fingerprint    text;
  v_id             uuid;
  -- 022: whether a row was there to lock, and the model its vector — and so
  -- its windows — was labelled with before this write (NULL: unknown). 035:
  -- read for every capture, so `existed` in the return is always right.
  v_existed        boolean := false;
  v_old_label      text;
  -- 060: the rest of the row the after-image is computed from.
  v_old_meta       jsonb;
  v_old_has_vec    boolean;
  v_old_sup        uuid;
  v_old_derived    jsonb;
  -- 035: the row's pointer after the write — the fresh row's, or the one the
  -- existing row keeps — returned so a caller told `existed` can say what
  -- stands instead of guessing.
  v_supersedes_now uuid;
  -- 025: the provenance the envelope carries, if any — written on a fresh
  -- row only (035).
  v_derived        jsonb;
  v_supersedes     text  := p_payload->>'supersedes';
  v_event          jsonb;  -- 046
  v_decl           jsonb;  -- 073: v_event with the payload's trust folded in
  v_new_meta       jsonb;
  v_diff           jsonb;
  v_ev             uuid;
  v_label          text := p_payload->>'embedding_model';  -- 021
  -- 061: the lineage envelope — {"metadata": recipe, "chunks": recipe} —
  -- what the caller's producers declare about the tags (and, for the
  -- 4-argument form, the windows) this write carries. Absent: no row.
  v_lineage        jsonb := p_payload->'lineage';
  -- 080: p_payload.recapture = 'keep' — an existing row is left as it is,
  -- save a vector it lacks (SMD-2539).
  v_keep           boolean;
BEGIN
  /**
   * Migration 005's guard, carried forward verbatim.
   *
   * This is the trap in redefining a function from a later migration: CREATE OR
   * REPLACE takes the whole body, so every change made to it in between is
   * silently reverted. Anything that redefines upsert_thought again must carry
   * this, the actor, the event and the locks forward too.
   */
  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload);
  END IF;

  -- 025: derived_from is validated HERE — the write is the choke point, or an
  -- untrusted-input hole (SMD-1253). 033: through 032's validate_derived_from,
  -- the one copy of the rule. 035: validated before the write is known to be
  -- a dedup, so a bad reference is refused whether or not the text is new.
  v_derived := validate_derived_from(p_payload->'derived_from');

  -- 025: supersedes existence is the self-FK's job; check only its SHAPE here,
  -- so a bad string fails with a message about supersedes rather than a raw
  -- uuid cast error, and the FK reports a missing target.
  IF v_supersedes IS NOT NULL
     AND v_supersedes !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION
      'upsert_thought: supersedes must be a thought UUID string, got %.', v_supersedes;
  END IF;

  -- 060: 005's guard for the payload's metadata too (the 2-argument form
  -- says why); a JSON null stays.
  IF p_payload ? 'metadata' AND jsonb_typeof(p_payload->'metadata') NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.metadata must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_payload->'metadata');
  END IF;

  -- 061: 005's guard for the lineage envelope; a JSON null is no envelope.
  IF v_lineage IS NOT NULL AND jsonb_typeof(v_lineage) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'upsert_thought: p_payload.lineage must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(v_lineage);
  END IF;
  -- …and each recipe it names is an object carrying a boolean deterministic,
  -- refused HERE by the key's name — not three frames down in the writer
  -- (run-it, first review pass: a scalar was ignored and an object without
  -- the key failed the capture naming ob1_record_derivation).
  IF v_lineage ? 'metadata' AND (jsonb_typeof(v_lineage->'metadata') <> 'object' OR COALESCE(jsonb_typeof(v_lineage->'metadata'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.lineage.metadata must be a JSON object carrying a boolean "deterministic", got %.', v_lineage->'metadata';
  END IF;
  IF v_lineage ? 'chunks' AND (jsonb_typeof(v_lineage->'chunks') <> 'object' OR COALESCE(jsonb_typeof(v_lineage->'chunks'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.lineage.chunks must be a JSON object carrying a boolean "deterministic", got %.', v_lineage->'chunks';
  END IF;

  -- 080: what a re-capture may write — 'merge', the default, or 'keep' —
  -- refused here by the key's name, before the write is known to be one.
  -- A JSON null is no word, as the lineage envelope's is.
  IF p_payload ? 'recapture' AND jsonb_typeof(p_payload->'recapture') <> 'null'
     AND (jsonb_typeof(p_payload->'recapture') <> 'string' OR p_payload->>'recapture' NOT IN ('keep', 'merge')) THEN
    RAISE EXCEPTION 'upsert_thought: p_payload.recapture must be "keep" or "merge", got %.', p_payload->'recapture';
  END IF;
  v_keep := COALESCE(p_payload->>'recapture' = 'keep', false);

  -- Transaction-local, so it cannot outlive this call on a pooled connection.
  IF p_payload ? 'actor' THEN
    PERFORM set_config('ob1.actor', p_payload->>'actor', true);
  END IF;

  -- 046: the write event's shape, refused here as a bad derived_from is. 060:
  -- the event rides the append; the setting a raw write later in this
  -- transaction would read is cleared here, as 046 cleared it before its write.
  v_event := validate_write_event(p_payload->'event');
  PERFORM set_config('ob1.event', '', true);
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` and `edit signature` read it.
  -- 073: a payload's metadata.trust is a declaration — folded into the event
  -- once the row is read (v_decl, below: on a re-capture an echo of the
  -- row's own trust is none), so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).

  v_fingerprint := content_fingerprint_of(p_content);

  -- 035: no supersession lock here. 033 took it first when the envelope named
  -- supersedes, to order the ON CONFLICT fill of a NULL pointer against
  -- update_thought's cycle walk; the fill is gone, and the pointer a fresh
  -- row writes is one no concurrent walk can reach.

  -- ob1:capture-takes-fingerprint-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 033: the lock 018
  -- takes for an edit that would take this key, spelled the same. Taken
  -- BEFORE the row read, so a concurrent writer of this text — an edit
  -- taking the key, a first capture racing this one, an edit moving another
  -- row onto it — has committed before the read runs and the read finds its
  -- row (READ COMMITTED: a fresh snapshot per statement).
  PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));

  -- 022/035: the row this capture lands on, if any, locked — so the write
  -- below lands on THIS row, not on one a concurrent writer commits meanwhile
  -- — and its label before the write, which says whether its windows still
  -- hold. FOR NO KEY UPDATE: ordered against update_thought's row lock, not
  -- against the FOR KEY SHARE every foreign key onto this row holds. 060: the
  -- rest of the row too, for the after-image.
  SELECT id, embedding_model, metadata, embedding IS NOT NULL, supersedes, derived_from
    INTO v_id, v_old_label, v_old_meta, v_old_has_vec, v_old_sup, v_old_derived
    FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
  v_existed := FOUND;

  -- ob1:capture-sets-write-event — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` check reads it. 046: the
  -- declared event reaches the audit row — since 060 by the append itself.
  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `atomic capture` reads it. 060: the event
  -- is appended first and the row projected from it, the caller's vector
  -- and label (021) riding the projection.
  IF NOT v_existed THEN
    BEGIN
      v_id       := gen_random_uuid();
      -- 050: a new text — the writer from the envelope. 025: derived_from and
      -- supersedes written on a fresh row, validated above.
      v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', NULL);
      v_new_meta := ob1_actor_stamp(COALESCE(p_payload->'metadata', '{}'::jsonb), v_decl->>'trust');
      v_diff     := ob1_thought_diff('capture', NULL, p_content, NULL, v_new_meta, false, p_embedding IS NOT NULL,
                                     NULL, v_supersedes::uuid, NULL, v_derived, NULL, v_fingerprint);
      -- ob1:capture-states-its-window — a CONTRACT SENTINEL, not prose (the 014
      -- convention); test-schema [169] reads it. 187 (SMD-2011): the window
      -- the event states is the row's.
      v_diff     := v_diff || COALESCE(ob1_capture_window(v_event), '{}'::jsonb);
      v_ev       := ob1_append_thought_event(v_id, 'capture', v_new_meta->>'source', v_diff, v_decl);
      IF v_ev IS NULL THEN
        RAISE EXCEPTION 'upsert_thought: the append recorded no capture event for %', v_id;
      END IF;
      PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
      v_supersedes_now := v_supersedes::uuid;
    EXCEPTION WHEN unique_violation THEN
      -- A writer that takes no fingerprint lock — a raw import, a backfill,
      -- a community schema — committed this text between the row read and
      -- the projection. 046's INSERT ... ON CONFLICT merged into it; the
      -- projector's INSERT meets the unique index. The event rolls back with
      -- this block; the row that landed is read under the lock still held
      -- and merged as a re-capture below (run-it, first review pass).
      SELECT id, embedding_model, metadata, embedding IS NOT NULL, supersedes, derived_from
        INTO v_id, v_old_label, v_old_meta, v_old_has_vec, v_old_sup, v_old_derived
        FROM thoughts WHERE content_fingerprint = v_fingerprint FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE;
      END IF;
      v_existed := true;
      v_ev := NULL;
      -- 080: and the capture diff the rolled-back block computed — a local
      -- survives the rollback, and under 'keep' nothing below recomputes it,
      -- so the lineage gate read its `metadata` key and recorded the capture
      -- key's tag recipe on the row that landed (SMD-2539 review pass 1).
      v_diff := NULL;
    END;
  END IF;
  IF v_existed AND v_keep THEN
    -- ob1:recapture-keep-leaves-the-row — a CONTRACT SENTINEL, not prose (the
    -- 014 convention); preflight's `atomic capture` reads it. 080: under
    -- 'keep' (the server's word for a key that cannot read) the existing row
    -- is left as it is — no merge, no event, no updated_at, no vector
    -- refresh, no window DELETE — save a vector onto a row that has none: an
    -- update event carrying the vector's presence alone, the row's metadata
    -- on both sides and nothing declared, projected with the caller's vector
    -- and label (SMD-2539). The provenance is 035's: not written.
    IF p_embedding IS NOT NULL AND NOT v_old_has_vec THEN
      v_diff := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_old_meta,
                                 false, true,
                                 v_old_sup, v_old_sup, v_old_derived, v_old_derived, v_fingerprint, v_fingerprint);
      v_ev   := ob1_append_thought_event(v_id, 'update', v_old_meta->>'source', v_diff, NULL);
      IF v_ev IS NOT NULL THEN
        PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
      END IF;
    END IF;
    v_supersedes_now := v_old_sup;
  ELSIF v_existed THEN
    -- ob1:re-capture-writes-no-provenance — a CONTRACT SENTINEL, not prose
    -- (the 014 convention); preflight's `atomic capture` reads it. 035: the
    -- envelope's derived_from and supersedes are NOT written on an existing
    -- row — the diff below carries the old values on both sides, so the
    -- event names no move and the projector leaves them. Setting, changing
    -- or clearing provenance on an existing thought is update_thought's,
    -- through its p_provenance envelope (032).
    -- 050: the same text — the mark as it was. 046's gate: an update event
    -- only when the merge changed something, the vector's presence flipped
    -- or the envelope declared stance, cites or a window.
    v_decl     := ob1_declared_trust(v_event, p_payload->'metadata', v_old_meta);
    v_new_meta := ob1_actor_stamp_kept(v_old_meta || COALESCE(p_payload->'metadata', '{}'::jsonb), v_old_meta);
    v_diff     := ob1_thought_diff('update', p_content, p_content, v_old_meta, v_new_meta,
                                   v_old_has_vec, v_old_has_vec OR p_embedding IS NOT NULL,
                                   v_old_sup, v_old_sup, v_old_derived, v_old_derived, v_fingerprint, v_fingerprint);
    IF v_diff <> '{}'::jsonb OR COALESCE(v_decl ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind'], false) THEN
      v_ev := ob1_append_thought_event(v_id, 'update', v_new_meta->>'source', v_diff, v_decl);
    END IF;
    IF v_ev IS NOT NULL THEN
      -- The vector rides the projection: kept when none arrives (021), the
      -- caller's when one does.
      PERFORM ob1_project_thought_event(v_ev, p_embedding, v_label);
    ELSIF p_embedding IS NOT NULL THEN
      -- No event to project, a vector to place: a projection refresh — no
      -- event, no updated_at (060's named delta).
      PERFORM ob1_refresh_thought_vector(v_id, p_embedding, v_label);
    END IF;
    v_supersedes_now := v_old_sup;
  END IF;

  -- ob1:vector-replaces-chunks — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `atomic capture` check reads it. 022: the windows
  -- stay while the label vouches for them — the row's vector was labelled
  -- with a model and the vector arriving is labelled with the same one — and
  -- go in every other case: a label unknown on either side, or another model.
  -- No vector arriving keeps vector, label and windows alike; a fresh insert
  -- runs no DELETE (v_existed). The 4-argument form delegates here and then
  -- writes the caller's windows; update_thought does the same for an edit.
  -- 080: under 'keep' only a vector attached to a row that had none comes
  -- here; a row's own vector stays, and so do its windows.
  IF p_embedding IS NOT NULL AND v_existed
     AND (v_old_label = v_label) IS NOT TRUE
     AND NOT (v_keep AND v_old_has_vec) THEN
    DELETE FROM thought_chunks WHERE thought_id = v_id;
    -- 061: the windows' lineage goes with the windows — no artifact, no row.
    DELETE FROM derivations WHERE artifact_kind = 'chunks' AND artifact_id = v_id;
  END IF;

  -- ob1:derivation-recorded-with-its-artifact — a CONTRACT SENTINEL, not prose
  -- (the 014 convention); preflight's `atomic capture` reads it. 061: the
  -- tags' lineage row commits with the tags (SMD-1731) — on a fresh row, or
  -- on a re-capture whose event moved the metadata; a re-capture that wrote
  -- nothing, or refreshed the vector alone, records nothing and moves no
  -- produced_at. The vector's own row is thoughts_record_vector_lineage's.
  IF v_lineage ? 'metadata' AND jsonb_typeof(v_lineage->'metadata') = 'object'
     AND (NOT v_existed OR v_diff ? 'metadata') THEN
    PERFORM ob1_record_derivation('metadata', v_id, ARRAY[v_id], ARRAY[v_fingerprint], 'metadata',
                                  v_lineage->'metadata', ob1_actor_agent_id());
  END IF;

  -- 035: `existed` — the text was already captured; metadata merged, vector
  -- and windows by 021/022, provenance in the envelope not written — and
  -- `supersedes`, the row's pointer as it stands after this write. 080:
  -- under 'keep' the same keys, the row left as it was.
  RETURN jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint, 'existed', v_existed, 'supersedes', v_supersedes_now)
         -- 187 (SMD-2011): whether the window the event stated is the row's. A
         -- re-capture's is not, as its provenance is not (035). And the ends as
         -- the database read them: a region's clock is an instant only here.
         || CASE WHEN COALESCE(v_event ?| ARRAY['valid_from', 'valid_until'], false)
                 THEN jsonb_build_object('window', jsonb_build_object('written', NOT v_existed, 'from', v_event->'valid_from', 'until', v_event->'valid_until')) ELSE '{}'::jsonb END;
END;
$$;

COMMENT ON FUNCTION upsert_thought(text, jsonb, vector) IS
  'Atomic capture: content + metadata + embedding in one call. Reads p_payload.actor (008), p_payload.embedding_model (021), p_payload.derived_from / p_payload.supersedes (025), p_payload.event (046: {stance, cites, valid_from, valid_until, trust, actor_kind}, validated by validate_write_event and carried by the append) and p_payload.lineage (061: {metadata: recipe} — the tags'' derivation, recorded in `derivations` with the write; absent, no row) from the envelope. derived_from is validated by validate_derived_from — an array of existing thought UUIDs, or the write is refused (SMD-1253); supersedes'' existence is the self-FK''s, checked where the column is written — a first capture (035). Takes the fingerprint advisory lock before the row read (033), the one update_thought takes, so a capture and an edit of one text are serialised (READ COMMITTED); no supersession lock (035). Since 060 the event is appended first (ob1_append_thought_event) and the row projected from it (ob1_project_thought_event) with the caller''s vector: a fresh text is a capture event; a re-capture is an update event only when the metadata merge, the vector''s presence or a declared event gives it one, a vector onto a row that has one is a refresh with no event and no updated_at, and a re-capture that changes nothing writes nothing. On a re-capture the label follows the vector, the chunk rows stay only while the label vouches for them (022) — and their lineage row with them (061) — and the envelope''s provenance is NOT written (035) — setting, changing or clearing it is update_thought''s p_provenance (032). Returns {id, fingerprint, existed, supersedes}. Since 073 a payload''s metadata.trust is a declaration folded into the event (ob1_declared_trust) and a new text''s metadata carries the trust the append records (ob1_actor_stamp(jsonb, text)); a re-capture keeps the row''s. Since 080 p_payload.recapture = ''keep'' (the server''s, for a key that cannot read; absent or ''merge'' is the merge above, any other value is refused) leaves an existing row as it is — no metadata merge, no event, no updated_at, no vector refresh, no window DELETE, no lineage row — save a vector onto a row without one, attached as an update event carrying its presence alone; a fresh text is captured as before (SMD-2539). Since 187 (SMD-2011) a fresh text''s row takes the window its event states (valid_from; stated_until and valid_until at the stated end), a re-capture''s row keeps its own (update_thought states one there), and an event stating one is answered window: {written, from, until}, the ends as read. Migration 004 / 021 / 022 / 025 / 033 / 035 / 046 / 060 / 061 (SMD-1731) / 073 (SMD-1724) / 080 (SMD-2539) / 187 (SMD-2011).';

-- ---------------------------------------------------------------------------
-- 8. update_thought (148's, carried whole): a stated window, and its answer.
--    The signature is 148's, so the grants stand as they were.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_thought(
  p_id                 uuid,
  p_content            text        DEFAULT NULL,
  p_metadata_patch     jsonb       DEFAULT NULL,
  p_embedding          vector({{EMBEDDING_DIM}}) DEFAULT NULL,
  p_chunks             jsonb       DEFAULT NULL,
  p_if_unchanged_since timestamptz DEFAULT NULL,
  p_actor              jsonb       DEFAULT NULL,
  -- 021: the model that produced p_embedding, as OB1_EMBEDDING_MODEL names it.
  p_embedding_model    text        DEFAULT NULL,
  -- 032: the provenance envelope — {"supersedes": uuid|null, "derived_from":
  -- [uuid…]|null}. An absent key leaves the column, a JSON null clears it, a
  -- value sets it.
  p_provenance         jsonb       DEFAULT NULL,
  -- 046: the write event — {"stance": stated|retrieved|inferred, "cites":
  -- [uuid…], "valid_from", "valid_until", "trust", "actor_kind"} — validated by
  -- validate_write_event and carried by the append; trust and actor_kind are
  -- claims the append checks against the key, never copies.
  p_event              jsonb       DEFAULT NULL,
  -- 061: the lineage envelope — {"chunks": recipe, "metadata": recipe} — what
  -- the caller's producers declare about the windows and the tags this edit
  -- carries (SMD-1731). Absent: the windows' row from the label alone, no
  -- row for the tags.
  p_lineage            jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_existing     thoughts%ROWTYPE;
  v_fingerprint  text;
  v_unchanged    boolean;
  -- The row holding v_fingerprint in the unique index, if any, and whether its
  -- text still hashes to it (a raw update around this function can leave a
  -- stale key): the twin, or the stale holder, reported as such below.
  v_other        uuid;
  v_other_same   boolean;
  v_updated      timestamptz;
  -- 032: whether the envelope names each key, and the value to write when it
  -- does (NULL clears). Two flags rather than two nullable values, because
  -- "clear" and "leave alone" are both NULL.
  v_set_supersedes boolean := COALESCE(p_provenance ? 'supersedes', false);
  v_set_derived    boolean := COALESCE(p_provenance ? 'derived_from', false);
  v_supersedes     uuid;
  v_derived        jsonb;
  v_walk           uuid;
  v_steps          int := 0;
  v_event          jsonb;  -- 046
  -- 187 (SMD-2011): whether the event names each end of the window — a JSON
  -- null clears, as an envelope's key does (032) — and the window it leaves.
  v_set_from       boolean := COALESCE(jsonb_typeof(p_event) = 'object' AND p_event ? 'valid_from', false);
  v_set_until      boolean := COALESCE(jsonb_typeof(p_event) = 'object' AND p_event ? 'valid_until', false);
  v_new_from       timestamptz;
  v_new_stated     timestamptz;
  v_new_until      timestamptz;
  v_end            timestamptz;  -- where it would end but for the start
  v_dropped        timestamptz;  -- an end no write stated, that a start past it opened
  -- 060: the after-image, as 046's UPDATE would have left the row.
  v_new_content    text;
  v_new_fp         text;
  v_new_meta       jsonb;
  v_new_sup        uuid;
  v_new_derived    jsonb;
  v_new_has_vec    boolean;
  v_same_text      boolean;
  v_diff           jsonb;
  v_ev             uuid;
  -- 060: a window's vector, assigned through the column's type — the text of
  -- the JSON fed to the type's input function — rather than cast to `vector`
  -- by name, which a session with pgvector off its search_path cannot
  -- resolve inside a body (cold read, second review pass; 046's cast).
  elem             jsonb;
  v_chunk_i        integer := 0;
  v_chunk_vec      thought_chunks.embedding%TYPE;
BEGIN
  -- 032: the envelope's shape, before any lock is taken — 005's guard, for
  -- this parameter: a client that binds a JS string to a jsonb parameter
  -- double-encodes it. Then each key's value: supersedes a UUID string or
  -- null (shape here, existence under the row lock below), derived_from
  -- through the one rule.
  IF p_provenance IS NOT NULL AND jsonb_typeof(p_provenance) <> 'object' THEN
    RAISE EXCEPTION
      'update_thought: p_provenance must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_provenance);
  END IF;
  -- 060: the same guard for the patch — `{} || 'null'` and `{} || '[…]'`
  -- make an ARRAY of the row's metadata, after which every later event has
  -- no source and no mark (run-it, first review pass; 046 accepted it).
  IF p_metadata_patch IS NOT NULL AND jsonb_typeof(p_metadata_patch) <> 'object' THEN
    RAISE EXCEPTION
      'update_thought: p_metadata_patch must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_metadata_patch);
  END IF;
  -- 061: the same guard for the lineage envelope, and for each recipe it
  -- names — an object carrying a boolean deterministic, refused by the
  -- key's name (run-it, first review pass).
  -- A JSON null is no envelope, as p_payload.lineage's is (run-it, second
  -- review pass: the two forms disagreed).
  IF p_lineage IS NOT NULL AND jsonb_typeof(p_lineage) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION
      'update_thought: p_lineage must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_lineage);
  END IF;
  IF p_lineage ? 'metadata' AND (jsonb_typeof(p_lineage->'metadata') <> 'object' OR COALESCE(jsonb_typeof(p_lineage->'metadata'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'update_thought: p_lineage.metadata must be a JSON object carrying a boolean "deterministic", got %.', p_lineage->'metadata';
  END IF;
  IF p_lineage ? 'chunks' AND (jsonb_typeof(p_lineage->'chunks') <> 'object' OR COALESCE(jsonb_typeof(p_lineage->'chunks'->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'update_thought: p_lineage.chunks must be a JSON object carrying a boolean "deterministic", got %.', p_lineage->'chunks';
  END IF;
  IF v_set_supersedes AND jsonb_typeof(p_provenance->'supersedes') <> 'null' THEN
    IF jsonb_typeof(p_provenance->'supersedes') <> 'string'
       OR (p_provenance->>'supersedes') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION
        'update_thought: supersedes must be a thought UUID string or null, got %.', p_provenance->'supersedes';
    END IF;
    v_supersedes := (p_provenance->>'supersedes')::uuid;
  END IF;
  IF v_set_derived THEN
    v_derived := validate_derived_from(p_provenance->'derived_from');
  END IF;

  -- 008: transaction-local, so it cannot outlive this call on a pooled
  -- connection; set before the write so the append reads it.
  IF p_actor IS NOT NULL THEN
    PERFORM set_config('ob1.actor', p_actor::text, true);
  END IF;
  -- 046: the event's shape, refused here before any lock. 060: the event
  -- rides the append, which runs after every refusal this function can
  -- return (NOT_FOUND, STALE_READ, DUPLICATE_CONTENT, SUPERSEDES_NOT_FOUND,
  -- WOULD_CYCLE) — so a refused call leaves no event, in the log or on the
  -- transaction; the setting a raw write later would read is cleared here.
  -- The ACTOR set above stays, as 008 scoped it.
  v_event := validate_write_event(p_event);
  PERFORM set_config('ob1.event', '', true);

  -- ob1:supersession-review (032/036): a supersedes write is serialised with
  -- every other on 029's lock, taken BEFORE the row lock — see "Lock order"
  -- in 033's header — so the walk below reads committed pointers.
  -- Re-entrant: review_supersession_proposal holds it already when it calls
  -- here.
  -- ob1:pointer-write-takes-review-lock — a CONTRACT SENTINEL, not prose (the
  -- 014 convention). 099 (SMD-3045): whenever the envelope names supersedes,
  -- a clear included, so an unlink waits for an accept as a re-point does —
  -- the accept's lapse reads the tree above the accepted row and then clears
  -- what it found, and an unlink between the two moved a link out from under
  -- it. Whatever the row's pointer: it is read under the row lock, after
  -- this one.
  IF v_set_supersedes THEN
    PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));
  END IF;

  -- 033: the fingerprint lock BEFORE the row, whenever content arrives — the
  -- order every capture takes, so no writer holds a row while waiting on a
  -- fingerprint lock another writer holds while waiting on a row. 003's
  -- rule, through 016's function: a fingerprint computed differently here
  -- would silently stop matching the ones capture writes.
  IF p_content IS NOT NULL THEN
    v_fingerprint := content_fingerprint_of(p_content);
    PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));
  END IF;

  -- The row lock: what "unchanged" is decided against below is the row as it
  -- is NOW, and stays so until this transaction ends. FOR NO KEY UPDATE, not
  -- 018's FOR UPDATE (032): the supersedes write takes FOR KEY SHARE on the
  -- target row, which FOR UPDATE on that row — another edit of it, waiting
  -- on a fingerprint lock this one holds — would deadlock with. Two edits of
  -- one row still serialise, and delete_thought still waits.
  SELECT * INTO v_existing FROM thoughts WHERE id = p_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  END IF;

  -- 009: a stale read is told apart from a missing row before the write, so
  -- the caller gets the reason rather than a bare "0 rows". Truncated on both
  -- sides to milliseconds — JavaScript's Date carries no more, and a caller
  -- passing back exactly what it read must pass this. 060: this is THE
  -- guard. 046's second copy in the UPDATE's own WHERE is gone with the
  -- UPDATE: under READ COMMITTED with the row locked FOR NO KEY UPDATE
  -- above, the row this read saw is the row the projector writes.
  IF p_if_unchanged_since IS NOT NULL
     AND date_trunc('milliseconds', COALESCE(v_existing.updated_at, v_existing.created_at))
         > date_trunc('milliseconds', p_if_unchanged_since) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'STALE_READ',
      'current_updated_at', COALESCE(v_existing.updated_at, v_existing.created_at));
  END IF;

  -- 032: the target exists, and pointing at it closes no loop. The first read
  -- answers both: NOT FOUND is the ghost; its pointer starts the walk. 029's
  -- walk, moved here so a hand edit and an acceptance are refused alike;
  -- bounded, so a chain longer than the bound is refused rather than walked
  -- for ever. A thought cannot supersede itself.
  IF v_supersedes IS NOT NULL THEN
    IF v_supersedes = p_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes);
    END IF;
    SELECT supersedes INTO v_walk FROM thoughts WHERE id = v_supersedes;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'SUPERSEDES_NOT_FOUND', 'supersedes', v_supersedes);
    END IF;
    WHILE v_walk IS NOT NULL LOOP
      IF v_walk = p_id THEN
        RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes);
      END IF;
      v_steps := v_steps + 1;
      IF v_steps > 1000 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'WOULD_CYCLE', 'supersedes', v_supersedes, 'detail', 'chain longer than 1000');
      END IF;
      SELECT supersedes INTO v_walk FROM thoughts WHERE id = v_walk;
    END LOOP;
  END IF;

  -- ob1:edit-states-the-window — a CONTRACT SENTINEL, not prose (the 014
  -- convention); test-schema [169] reads it.
  -- 187 (SMD-2011): the window this edit leaves, by the one rule
  -- (ob1_window_close) over the pointers standing. It reads the thoughts
  -- naming this one and locks none of them (179's header says why): a pointer
  -- not yet committed queues this thought itself, and the pass applies it. An
  -- edit that names neither end leaves the window, a close the pass has not
  -- made yet included.
  v_new_from   := CASE WHEN v_set_from  THEN (v_event->>'valid_from')::timestamptz  ELSE v_existing.valid_from END;
  v_new_stated := CASE WHEN v_set_until THEN (v_event->>'valid_until')::timestamptz ELSE v_existing.stated_until END;
  v_new_until  := v_existing.valid_until;
  IF v_set_from OR v_set_until THEN
    -- An end stated alone before the start the row states: refused, since only
    -- a start moves an end (the maintainer's decision 2).
    IF v_set_until AND NOT v_set_from AND v_new_stated < v_new_from THEN
      RETURN jsonb_build_object('ok', false, 'error', 'WINDOW_ORDER', 'valid_from', v_new_from, 'valid_until', v_new_stated);
    END IF;
    v_new_until := ob1_window_close(p_id, v_new_from, v_existing.created_at, v_new_stated);
    -- Where the window would end but for its start, by the pointers standing
    -- and not by valid_until, which lags them: a start stated past it is what
    -- moved the end (review pass 1).
    v_end := ob1_window_close(p_id, NULL, NULL, v_new_stated);
    -- Nothing closes it by the rule and it stands closed: an end written to the
    -- column by hand, or a pointer cleared since the last pass. An edit that
    -- does not name the end leaves it (the pass reopens the second, which is
    -- queued), unless the start stated is past it: then it opens. Moving it
    -- would keep an end nobody wrote, the one written lost, whatever start is
    -- stated next (review passes 1 and 2).
    IF v_new_until IS NULL AND NOT v_set_until AND v_existing.valid_until >= COALESCE(v_new_from, v_existing.valid_until) THEN
      v_new_until := v_existing.valid_until;
    ELSIF v_new_until IS NULL AND NOT v_set_until THEN
      v_dropped   := v_existing.valid_until;  -- said in the answer (review pass 3)
    END IF;
  END IF;

  IF p_content IS NOT NULL THEN
    IF v_existing.content_fingerprint = v_fingerprint THEN
      -- The row already owns this key, and it is locked: the unique index
      -- says no other row can hold it, so there is nothing to look up. The
      -- common case — every fingerprinted row a re-embed pass visits, every
      -- same-text re-save through the tool.
      v_unchanged := true;
    ELSE
      v_unchanged := v_fingerprint = content_fingerprint_of(v_existing.content);

      -- ob1:unchanged-edit-not-duplicate — a CONTRACT SENTINEL, not prose (the
      -- 014 convention). The one definition of "another row holding this key":
      -- the refusal below and the duplicate_of report both read it. Under the
      -- fingerprint lock taken above, so it sees the other writer's committed
      -- row rather than racing it to the unique index — see "The rule", 2, in
      -- 018's header. The holder's text is hashed again, because a stale key
      -- — a raw update of content around this function — is not the same
      -- text, and must not be reported as a twin.
      SELECT id, content_fingerprint_of(content) = v_fingerprint
        INTO v_other, v_other_same
      FROM thoughts
      WHERE content_fingerprint = v_fingerprint AND id <> p_id
      LIMIT 1;

      IF v_other IS NOT NULL THEN
        -- Editing a thought INTO a key another row holds. The partial unique
        -- index would reject this anyway, but as a constraint violation that
        -- surfaces at the tool boundary as an opaque 23505. An edit whose text
        -- normalises to what the row already holds creates no duplicate that
        -- was not already there, so it is not refused; what was found is
        -- reported instead — the twin, or the row whose stale key blocks the
        -- fingerprint this row should have had.
        IF NOT v_unchanged THEN
          RETURN jsonb_build_object('ok', false, 'error', 'DUPLICATE_CONTENT');
        END IF;
      END IF;
    END IF;
  END IF;

  -- ob1:capture-appends-then-projects — a CONTRACT SENTINEL, not prose (the
  -- 014 convention); preflight's `edit signature` reads it. 060: the
  -- after-image, as 046's UPDATE would have left the row, computed here;
  -- the diff from it; the event appended; the row projected from the event.
  v_new_content := COALESCE(p_content, v_existing.content);
  -- v_other is set only when content arrived: another row holds this key, so
  -- this row must not claim it — NULL, whatever a raw update around this
  -- function may have left here (018).
  v_new_fp      := CASE WHEN p_content IS NULL   THEN v_existing.content_fingerprint
                        WHEN v_other IS NOT NULL THEN NULL
                        ELSE v_fingerprint END;
  -- 050: the actor follows the content — the same text (the same bytes, or
  -- 003's normalised fingerprint) keeps the mark, a new text takes the
  -- envelope's; the two arms 055 lifted out of ob1_stamp_actor.
  v_same_text   := p_content IS NULL OR p_content IS NOT DISTINCT FROM v_existing.content
                   OR content_fingerprint_of(v_existing.content) IS NOT DISTINCT FROM v_fingerprint;
  -- ob1:write-stamps-trust — a CONTRACT SENTINEL, not prose (the 014
  -- convention); preflight's `edit signature` reads it. 073: the patch's
  -- metadata.trust is a declaration — folded into the event, against the
  -- row's own when the text stays (an echo of a read is none) and as given
  -- on a new text, so the stamp and the append weigh one word
  -- (ob1_declared_trust), and a new text is stamped with its trust
  -- (ob1_actor_stamp(jsonb, text)).
  v_event       := ob1_declared_trust(v_event, p_metadata_patch, CASE WHEN v_same_text THEN v_existing.metadata END);
  v_new_meta    := CASE WHEN p_metadata_patch IS NOT NULL THEN v_existing.metadata || p_metadata_patch ELSE v_existing.metadata END;
  v_new_meta    := CASE WHEN v_same_text THEN ob1_actor_stamp_kept(v_new_meta, v_existing.metadata) ELSE ob1_actor_stamp(v_new_meta, v_event->>'trust') END;
  -- 032: each provenance column moves only when the envelope names its key
  -- — to the value given, NULL included.
  v_new_sup     := CASE WHEN v_set_supersedes THEN v_supersedes ELSE v_existing.supersedes END;
  v_new_derived := CASE WHEN v_set_derived THEN v_derived ELSE v_existing.derived_from END;
  -- Only when content arrived does the vector move (021): a metadata-only
  -- edit must not blank the vector and quietly remove the row from every
  -- semantic search.
  v_new_has_vec := CASE WHEN p_content IS NOT NULL THEN p_embedding IS NOT NULL ELSE v_existing.embedding IS NOT NULL END;
  v_diff := ob1_thought_diff('update',
    v_existing.content, v_new_content,
    v_existing.metadata, v_new_meta,
    v_existing.embedding IS NOT NULL, v_new_has_vec,
    v_existing.supersedes, v_new_sup,
    v_existing.derived_from, v_new_derived,
    v_existing.content_fingerprint, v_new_fp);
  -- 187: the window's moves, as 179's trigger derives them from the row.
  IF v_new_from IS DISTINCT FROM v_existing.valid_from THEN
    v_diff := v_diff || jsonb_build_object('valid_from', jsonb_build_object('before', v_existing.valid_from, 'after', v_new_from));
  END IF;
  IF v_new_until IS DISTINCT FROM v_existing.valid_until THEN
    v_diff := v_diff || jsonb_build_object('valid_until', jsonb_build_object('before', v_existing.valid_until, 'after', v_new_until));
  END IF;
  IF v_new_stated IS DISTINCT FROM v_existing.stated_until THEN
    v_diff := v_diff || jsonb_build_object('stated_until', jsonb_build_object('before', v_existing.stated_until, 'after', v_new_stated));
  END IF;

  -- 046's gate, as the trigger applied it: an edit that changes nothing and
  -- declares nothing is not an event.
  IF v_diff <> '{}'::jsonb OR COALESCE(v_event ?| ARRAY['stance', 'cites', 'valid_from', 'valid_until', 'trust', 'actor_kind'], false) THEN
    v_ev := ob1_append_thought_event(p_id, 'update', v_new_meta->>'source', v_diff, v_event);
  END IF;
  IF v_ev IS NOT NULL THEN
    -- The label follows the vector (021): the caller's with a vector, NULL
    -- with content and no vector, untouched without content — the projector
    -- writes it so from the event and these two.
    PERFORM ob1_project_thought_event(v_ev, CASE WHEN p_content IS NOT NULL THEN p_embedding END, p_embedding_model);
    SELECT updated_at INTO v_updated FROM thoughts WHERE id = p_id;
  ELSIF p_content IS NOT NULL AND p_embedding IS NOT NULL THEN
    -- The same text with a new vector (the re-embed's shape): a projection
    -- refresh — no event, no updated_at (060's named delta).
    PERFORM ob1_refresh_thought_vector(p_id, p_embedding, p_embedding_model);
    v_updated := COALESCE(v_existing.updated_at, v_existing.created_at);
  ELSE
    -- Nothing changed: no event, no write, no updated_at (060's named delta;
    -- 046 bumped the stamp and recorded no audit row).
    v_updated := COALESCE(v_existing.updated_at, v_existing.created_at);
  END IF;

  -- Chunks describe the content, so they follow it: replaced wholesale, as
  -- migration 007's capture path does, carrying 013's context.
  IF p_content IS NOT NULL THEN
    DELETE FROM thought_chunks WHERE thought_id = p_id;
    -- 061: the set is replaced wholesale, so its lineage row goes with it.
    DELETE FROM derivations WHERE artifact_kind = 'chunks' AND artifact_id = p_id;
    IF p_chunks IS NOT NULL AND jsonb_array_length(p_chunks) > 0 THEN
      FOR elem IN SELECT x.e FROM jsonb_array_elements(p_chunks) AS x(e) LOOP
        v_chunk_vec := elem->>'embedding';
        INSERT INTO thought_chunks (thought_id, chunk_index, content, embedding, context)
        VALUES (p_id, v_chunk_i, elem->>'content', v_chunk_vec, elem->>'context');
        v_chunk_i := v_chunk_i + 1;
      END LOOP;
    END IF;
    -- ob1:derivation-recorded-with-its-artifact — a CONTRACT SENTINEL, not prose
    -- (the 014 convention); preflight's `edit signature` reads it. 061: the
    -- windows' lineage row commits with the windows (SMD-1731) — the caller's
    -- recipe from p_lineage.chunks, the label alone when none is declared;
    -- no windows, no row. The row's key as this edit leaves it (018's NULL
    -- under a twin hashed again, so the row always names a fingerprint).
    IF v_chunk_i > 0 THEN
      PERFORM ob1_record_derivation('chunks', p_id, ARRAY[p_id], ARRAY[COALESCE(v_new_fp, v_fingerprint)], 'edit',
        COALESCE(CASE WHEN jsonb_typeof(p_lineage->'chunks') = 'object' THEN p_lineage->'chunks' END,
                 jsonb_build_object('deterministic', true, 'declared', false)
                   || jsonb_strip_nulls(jsonb_build_object('model', p_embedding_model)))
          || jsonb_build_object('count', v_chunk_i),
        ob1_actor_agent_id());
    END IF;
  END IF;
  -- 061: the tags' lineage row, when the caller's extractor wrote the patch
  -- and the event moved the metadata — or the TEXT moved under the
  -- extractor's recipe: the tags were computed again from the new text and
  -- came out the same, so the caller sent no patch, and the row moves to
  -- the text they were computed from (a false stale otherwise; cold read,
  -- third review pass). A patch no extractor produced records nothing
  -- (SMD-1731).
  -- ob1:tags-row-settled-by-its-recipe — a CONTRACT SENTINEL, not prose (the
  -- 014 convention). 148 (SMD-2298): and when the extractor ran on standing
  -- text and came out the same, the row is recorded unless it already says
  -- so — the row this call would leave is not the row standing: none (tags
  -- from before 061, or a writer's own), one rebuild_derived marked stale,
  -- or one at another fingerprint or under another recipe. That is a
  -- re-tag's settling: the mark clears and the row names the text and the
  -- recipe the tags came from, with no event, since nothing of the thought
  -- moved. A re-send of the recipe the row already names, on its text,
  -- still records nothing (no churn), and a row whose metadata is SQL NULL,
  -- which takes no patch, settles nothing (review pass 1).
  IF p_lineage ? 'metadata' AND jsonb_typeof(p_lineage->'metadata') = 'object'
     AND (v_diff ? 'metadata' OR NOT v_same_text
          OR v_new_meta IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derivations d
                          WHERE d.artifact_kind = 'metadata' AND d.artifact_id = p_id AND d.produced_by = 'metadata'
                            AND d.stale_since IS NULL
                            AND d.input_fingerprints = ARRAY[COALESCE(v_new_fp, v_fingerprint, content_fingerprint_of(v_new_content))]
                            AND d.recipe = p_lineage->'metadata')) THEN
    PERFORM ob1_record_derivation('metadata', p_id, ARRAY[p_id],
                                  ARRAY[COALESCE(v_new_fp, v_fingerprint, content_fingerprint_of(v_new_content))], 'metadata',
                                  p_lineage->'metadata', ob1_actor_agent_id());
  END IF;

  -- 088 (SMD-2744): what the write did to the stamp keys and to the
  -- patch, from inside the write — the stamp the row now carries (the
  -- after-image, which the projector wrote and the audit trigger checked),
  -- whether the patch moved anything the server does not set, and whether
  -- the text counts as the same (003's fingerprint). The server's reply
  -- diffs the patch against the stamp, with no read after the write.
  RETURN jsonb_build_object('ok', true, 'id', p_id, 'updated_at', v_updated,
                            'stamp', COALESCE((SELECT jsonb_object_agg(k.key, k.value)
                                                 FROM jsonb_each(CASE WHEN jsonb_typeof(v_new_meta) = 'object' THEN v_new_meta ELSE '{}'::jsonb END) k
                                                WHERE k.key IN ('actor_kind', 'actor_name', 'trust')), '{}'::jsonb),
                            'same_text', v_same_text)
         || CASE WHEN p_metadata_patch IS NULL THEN '{}'::jsonb
                 -- A row whose metadata is SQL NULL (a raw writer's) takes no
                 -- patch — NULL || patch is NULL, as since 009 — and says so,
                 -- rather than merged or held (review pass 5).
                 -- On a change of text the stamp is written over it all the same,
                 -- and a word of trust the patch declared is taken (review pass 6).
                 WHEN v_existing.metadata IS NULL THEN jsonb_build_object(
                   'metadata_merged', COALESCE(NOT v_same_text AND jsonb_typeof(p_metadata_patch->'trust') = 'string'
                                               AND (v_new_meta->>'trust') IS NOT DISTINCT FROM (p_metadata_patch->>'trust'), false),
                   'patch_dropped', EXISTS (SELECT 1 FROM jsonb_object_keys(p_metadata_patch) k WHERE k NOT IN ('actor_kind', 'actor_name', 'trust')))
                 ELSE jsonb_build_object('metadata_merged', COALESCE(
                        -- ob1:patch-merged-beside-the-stamp — a CONTRACT SENTINEL,
                        -- not prose (the 014 convention). Moved: a key the server
                        -- does not set changed, or a change of text took the
                        -- patch's trust as its declaration. The stamp moving on
                        -- its own (a new text's writer) is not the patch's.
                        (CASE WHEN jsonb_typeof(v_existing.metadata) = 'object' THEN v_existing.metadata - 'actor_kind' - 'actor_name' - 'trust' ELSE v_existing.metadata END)
                          IS DISTINCT FROM
                        (CASE WHEN jsonb_typeof(v_new_meta) = 'object' THEN v_new_meta - 'actor_kind' - 'actor_name' - 'trust' ELSE v_new_meta END)
                        -- A trust is taken only as a word: a null or a non-string
                        -- declares nothing (ob1_declared_trust), and matching the
                        -- no-trust stamp of a key with no kind is no taking (review
                        -- pass 5).
                        -- COALESCE: a patch naming no trust makes jsonb_typeof NULL,
                        -- and NULL = 'string' is NULL — the verdict null, which the
                        -- server read as merged (review pass 6).
                        OR (NOT v_same_text AND COALESCE(jsonb_typeof(p_metadata_patch->'trust') = 'string', false)
                            AND (v_new_meta->>'trust') IS NOT DISTINCT FROM (p_metadata_patch->>'trust')), false))
            END
         || CASE WHEN v_other IS NULL   THEN '{}'::jsonb
                 WHEN v_other_same       THEN jsonb_build_object('duplicate_of', v_other)
                 ELSE jsonb_build_object('fingerprint_held_by', v_other) END
         -- 187 (SMD-2011): the window as this edit left it, when it named an
         -- end: as ob1_windows_of reads it, the stated end beside it, and
         -- whether a start stated after the close moved the end with it, and an
         -- end no write stated that such a start opened.
         || CASE WHEN v_set_from OR v_set_until THEN jsonb_build_object('window',
                   (SELECT jsonb_build_object('from', w.valid_from, 'from_stated', v_new_from IS NOT NULL, 'until', w.valid_until,
                                              'stated_until', v_new_stated, 'closed_by', w.closed_by,
                                              'end_moved', COALESCE(v_set_from AND v_new_from > v_end, false),
                                              'end_dropped', v_dropped)
                      FROM ob1_windows_of(ARRAY[p_id]) w)) ELSE '{}'::jsonb END;
END;
$$;

COMMENT ON FUNCTION update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb) IS
  'Edit a thought by id. Recomputes content_fingerprint and replaces chunks — with their context — when content changes; an edit whose text normalises to what the row holds is never DUPLICATE_CONTENT, and reports duplicate_of when another row holds that text (a pair from before migration 003), or fingerprint_held_by when a row holds the key under other text, leaving this row''s fingerprint NULL. Every edit with content takes the fingerprint advisory lock (READ COMMITTED) — the one every capture through upsert_thought takes since 033 — and then locks the row FOR NO KEY UPDATE (032); both locks are held until the caller''s transaction ends, refusals included. Checks if_unchanged_since against the locked row before the write — since 060 the one check, the row it read being the row it writes. Since 060 the edit is an event first: the after-image is computed in the body (050''s stamp arms, 046''s diff rule), appended (ob1_append_thought_event) and projected (ob1_project_thought_event); a same-text edit carrying a vector is a refresh with no event and no updated_at (ob1_refresh_thought_vector); an edit that changes nothing writes nothing. p_embedding_model (021) is written beside the vector — the label follows the vector: untouched without content, NULL with content and no vector. p_provenance (032) is the envelope {"supersedes": uuid|null, "derived_from": [uuid…]|null}: an absent key leaves the column, a JSON null clears it, a value sets it — derived_from validated by validate_derived_from, supersedes an existing thought that closes no loop, the write serialised with review_supersession_proposal''s. p_event (046) is the write event {"stance", "cites", "valid_from", "valid_until", "trust", "actor_kind"}: validated by validate_write_event (a bad shape is refused) and carried by the append, which stamps stance, cites and the window on the row and checks trust and actor_kind against the key rather than copying them. p_lineage (061) is the lineage envelope {"chunks": recipe, "metadata": recipe}: with content, the windows written are recorded in `derivations` (artifact_kind chunks) under the caller''s recipe, or the label alone when none is declared — no windows, no row; the tags are recorded (artifact_kind metadata) when the envelope names their recipe and the event moved the metadata. Returns {ok:true, id, updated_at, stamp, same_text, metadata_merged} — updated_at the row''s stamp after the call, unmoved by a refresh or a no-op; since 088 (SMD-2744) stamp the row''s actor_kind, actor_name and trust after the call, same_text whether the text counts as the one it held (003''s fingerprint), and, when a patch was given, metadata_merged whether it moved anything the server does not set or had its trust (a word) taken by a change of text — never null; on a row whose metadata is SQL NULL, which merges no patch, patch_dropped when the patch named a key the server does not set — or {ok:false, error} for NOT_FOUND | STALE_READ | DUPLICATE_CONTENT | SUPERSEDES_NOT_FOUND | WOULD_CYCLE. Since 073 the patch''s metadata.trust is a declaration folded into the event (ob1_declared_trust), a new text takes the trust the append records (ob1_actor_stamp(jsonb, text)) and an unchanged one keeps the row''s. Since 099 (SMD-3045) every call whose envelope names supersedes — a JSON null, which clears it, included — takes the supersession advisory lock (ob1:supersession-review, held to the end of the transaction) before the fingerprint lock and the row, so an unlink waits for an accept as a re-point does. Since 148 (SMD-2298) the tags are recorded too when the envelope names their recipe and the row it would leave is not the row standing (none, marked stale, or at another fingerprint or recipe), so a re-tag that came out the same settles the row, with no event (not on a row whose metadata is SQL NULL, which takes no patch). Since 187 (SMD-2011) p_event''s valid_from and valid_until are the row''s window as well as the event''s: an absent key leaves, a JSON null clears, a value states (valid_from; stated_until, with valid_until set at once by ob1_window_close); an end stated before the start the row states is WINDOW_ORDER, nothing written; an edit naming either is answered window: {from, from_stated, until, stated_until, closed_by, end_moved, end_dropped}. Migration 009 / 013 / 018 / 021 / 032 / 033 / 046 / 060 / 061 (SMD-1731) / 073 (SMD-1724) / 088 (SMD-2744) / 099 (SMD-3045) / 148 (SMD-2298) / 187 (SMD-2011).';

-- ---------------------------------------------------------------------------
-- 9. A thought's window, and the thought that closed it (183's, carried whole).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_windows_of(p_ids uuid[])
RETURNS TABLE (thought_id uuid, valid_from timestamptz, valid_until timestamptz, closed_by uuid)
LANGUAGE sql
STABLE
AS $$
  -- ob1:window-closed-by-the-earliest — a CONTRACT SENTINEL, not prose (the
  -- 014 convention), read by db/test-schema.ts: closed_by is the superseder
  -- whose start ob1_window_close_of takes the close from, the earliest, not
  -- 068's newest. 025's partial index on supersedes serves the inner read.
  SELECT t.id,
         -- 187: no start stated and an end before the capture: begun, when is unknown.
         CASE WHEN t.valid_from IS NULL AND t.valid_until < t.created_at THEN NULL
              ELSE COALESCE(t.valid_from, t.created_at) END,
         t.valid_until,
         CASE WHEN t.valid_until IS NULL THEN NULL
              ELSE (SELECT s.id FROM thoughts s
                     WHERE s.supersedes = t.id AND COALESCE(s.valid_from, s.created_at) IS NOT NULL
                       -- 187: nor where the stated end is what closed it: the
                       -- earlier as the window holds each (ob1_window_close),
                       -- and, both held to one start, the earlier as stated.
                       AND NOT (t.stated_until IS NOT NULL
                                AND (GREATEST(t.stated_until, t.valid_from), t.stated_until)
                                    < (GREATEST(COALESCE(s.valid_from, s.created_at), COALESCE(t.valid_from, CASE WHEN t.stated_until < t.created_at THEN NULL ELSE t.created_at END)), COALESCE(s.valid_from, s.created_at)))
                       -- Nor yet where the end standing is the stated one and
                       -- this thought began before it: the pass has not run
                       -- since the pointer was set (review pass 1).
                       AND NOT (t.stated_until IS NOT NULL AND t.valid_until = GREATEST(t.stated_until, t.valid_from)
                                AND GREATEST(COALESCE(s.valid_from, s.created_at), COALESCE(t.valid_from, CASE WHEN t.stated_until < t.created_at THEN NULL ELSE t.created_at END)) < t.valid_until)
                     ORDER BY COALESCE(s.valid_from, s.created_at), s.id
                     LIMIT 1) END
    FROM thoughts t
   WHERE t.id = ANY (p_ids)
$$;

COMMENT ON FUNCTION ob1_windows_of(uuid[]) IS
  'Each thought asked for that stands, with its valid window (SMD-2011): valid_from, else created_at (Work 6''s default, stated where the window is read); valid_until, NULL while open; closed_by, the earliest-starting thought (valid_from, else created_at; ties by id) whose supersedes names it, the one ob1_window_close_of takes the close from (not 068''s newest), NULL while the window is open. A thought not found has no row. Where the pass closed it, until is never before from: where a thought naming it began earlier, the window closes where it opened. The window lags its pointer until sleep''s window pass runs (179), and closed_by is read from the pointers standing at the call, so until then it can be null on a closed window or name a thought other than the one until came from. The rule the server''s labels read; thought_validity writes the same rule out. STABLE, SECURITY INVOKER. Since 187 valid_from is null where no start is stated and the window ended before the capture, and closed_by is null where the end a writer stated came before the earliest superseder''s start, or no superseder is dated. Migration 183; 187 / SMD-2011.';

-- ---------------------------------------------------------------------------
-- 10. thought_validity (183's, carried whole): the window by the same rule.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_validity(p_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  c_cap constant int := 100;
  -- What the caller's role may read. A record kind it may not is named in
  -- `unread` and moves the axes that rest on it to unknown (rows 1 and 2).
  -- Each read below sits behind its own plpgsql IF or ELSIF, so a table the
  -- role may not SELECT is never planned. A guard inside one statement (a
  -- CASE, an AND) is not enough: its table is still privilege-checked under a
  -- generic plan, as a SQL function's CASE branch is.
  r_pointer   boolean := has_table_privilege('ob1_superseded_by', 'SELECT');
  r_proposal  boolean := has_table_privilege('supersession_proposals', 'SELECT');
  r_verify    boolean := has_table_privilege('deliverable_events', 'SELECT');
  r_facet     boolean := has_table_privilege('thought_facets', 'SELECT');
  -- Lineage: the rows, and the tables 067's orphan test reads for the artifacts they name.
  r_lineage   boolean := has_table_privilege('derivations', 'SELECT') AND has_table_privilege('thought_chunks', 'SELECT')
                     AND has_table_privilege('thought_entities', 'SELECT') AND has_table_privilege('ob1_entity_edges', 'SELECT');
  r_audit     boolean := has_table_privilege('thought_audit', 'SELECT');
  r_forgotten boolean := has_table_privilege('thought_forgotten', 'SELECT');
  -- A settled part's own row (151). A part's lineage row is read by the part's
  -- status (154), behind an IF of its own, as the rule above asks.
  r_part      boolean := has_table_privilege('settled_parts', 'SELECT');
  v_ids       uuid[];
  v_id        uuid;
  -- Each thought's answer, gathered as an array and made JSON once at the end
  -- (SMD-4446 PR 3c-3, review pass 1): appended to a jsonb array, the whole
  -- answer was copied at every thought.
  v_out       jsonb[] := '{}';
  v_unread    text[];
  v_t         record;
  v_fp        text;
  v_fp_text   text;
  v_seq       bigint;
  v_ckpt_unknown boolean;
  v_has_check boolean;
  v_gone      jsonb;
  v_earlier   text[];
  -- validity
  v_level     int;          -- 5 superseded, 4 contested, 3 unresolved, 2 supported, 1 unchallenged
  v_state     text;
  v_vrecs     jsonb;
  v_new       uuid;
  v_writer    jsonb;
  v_by_review uuid;
  v_p         record;
  v_edited    boolean;
  v_v         record;
  v_reads     text;
  v_c         record;
  v_src_state text;
  v_ceiling   int;
  -- review
  v_rstate    text;
  v_rrecs     jsonb;
  v_pending   boolean;
  v_decided   boolean;
  v_captured  boolean;
  v_checked   boolean;
  -- freshness
  v_frecs     jsonb;
  v_fstate    text;
  v_d         record;
  v_row_state text;
  v_standing  text;
  v_rank      int;
  v_worst     int;
  v_kinds     jsonb;
  v_part_status text;
  v_part_unread boolean;
  -- partly settled (165): how many parts of a thought the read lists, and
  -- the accepted parts standing on each thought asked for, by the thought's
  -- id (null until read, and where no thought asked for holds one).
  c_parts     constant int := 3;
  v_settled   jsonb;
  -- Where 164's read of them was tried and could not be made: its SQLSTATE
  -- and what Postgres said, for the answer's envelope (review pass 4). The
  -- mark is read where the role may read the parts and that read answered:
  -- r_part AND v_mark_why IS NULL (review pass 5: a flag of its own said
  -- the same, and the handler set both).
  v_mark_why  text;
  v_mark_said text;
  -- The valid window (183): a found thought's, as ob1_windows_of reads it.
  v_window    jsonb;
BEGIN
  IF p_ids IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NO_IDS', 'cap', c_cap);
  END IF;
  -- The cap bounds the work: a list over ten times the cap is refused before it
  -- is de-duplicated.
  IF cardinality(p_ids) > 10 * c_cap THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TOO_MANY', 'cap', c_cap, 'given', cardinality(p_ids));
  END IF;
  -- The thoughts themselves are the one table the read cannot do without.
  IF NOT has_table_privilege('thoughts', 'SELECT') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_READABLE', 'cap', c_cap, 'unread', jsonb_build_array('thought'));
  END IF;
  -- Distinct, in the order first given.
  SELECT COALESCE(array_agg(x.id ORDER BY x.first), '{}') INTO v_ids
    FROM (SELECT u.id, min(u.ord) AS first FROM unnest(p_ids) WITH ORDINALITY AS u(id, ord)
           WHERE u.id IS NOT NULL GROUP BY u.id) x;
  IF cardinality(v_ids) > c_cap THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TOO_MANY', 'cap', c_cap, 'given', cardinality(v_ids));
  END IF;

  v_unread := array_remove(ARRAY[
    CASE WHEN NOT r_pointer   THEN 'pointer'      END,
    CASE WHEN NOT r_proposal  THEN 'proposal'     END,
    CASE WHEN NOT r_verify    THEN 'verification' END,
    CASE WHEN NOT r_facet     THEN 'facet'        END,
    CASE WHEN NOT r_lineage   THEN 'lineage'      END,
    CASE WHEN NOT r_audit     THEN 'audit'        END,
    CASE WHEN NOT r_forgotten THEN 'forgotten'    END,
    CASE WHEN NOT r_part      THEN 'part'         END], NULL);

  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT t.id, t.content, t.content_fingerprint INTO v_t FROM thoughts t WHERE t.id = v_id;
    IF NOT FOUND THEN
      -- Not a thought: forgotten true (139's ledger holds it), false, or null
      -- when the ledger could not be read. Every answer carries unread.
      -- The ledger read sits behind its own IF: a guard inside one expression
      -- (a CASE, an AND) still has its table privilege-checked under a
      -- generic plan.
      IF r_forgotten THEN
        SELECT jsonb_build_object('id', v_id, 'found', false, 'forgotten', count(*) > 0, 'forgotten_at', max(f.forgotten_at), 'unread', to_jsonb(v_unread))
          INTO v_gone FROM thought_forgotten f WHERE f.thought_id = v_id;
      ELSE
        v_gone := jsonb_build_object('id', v_id, 'found', false, 'forgotten', NULL, 'forgotten_at', NULL, 'unread', to_jsonb(v_unread));
      END IF;
      v_out := array_append(v_out, v_gone);
      CONTINUE;
    END IF;

    -- ---------------------------------------------------------------- version
    -- The fingerprint now as rebuild_derived and the lineage writers read it
    -- (061, 067): the stored key, else the text's. The text's own (016) is
    -- also kept, for a checkpoint written from it.
    v_fp := COALESCE(v_t.content_fingerprint, content_fingerprint_of(v_t.content));
    v_fp_text := content_fingerprint_of(v_t.content);
    v_seq := NULL;
    IF r_audit THEN
      SELECT max(a.seq) INTO v_seq FROM thought_audit a WHERE a.thought_id = v_id;
    END IF;
    -- The earlier keys place a verification's checkpoint, so they are read
    -- only for a thought that has one. A stored key that is not the text's
    -- own is earlier whatever the log says: a raw update of the text leaves
    -- the stored key stale (018).
    v_earlier := CASE WHEN v_fp IS DISTINCT FROM v_fp_text THEN ARRAY[v_fp] ELSE '{}' END;
    v_has_check := false;
    IF r_verify THEN
      v_has_check := EXISTS (SELECT 1 FROM deliverable_events e WHERE e.thought_id = v_id AND e.event = 'verification');
    END IF;
    IF r_audit AND v_has_check THEN
      -- Every earlier key the log holds for it, unredacted: a capture's
      -- content, an update's content before and after, and an update's stored
      -- key before and after (055).
      SELECT v_earlier || COALESCE(array_agg(DISTINCT x.fp), '{}') INTO v_earlier
        FROM thought_audit a
        CROSS JOIN LATERAL (VALUES
            (CASE WHEN a.action = 'capture' THEN content_fingerprint_of(a.diff->>'content') END),
            (CASE WHEN a.action = 'update' AND jsonb_typeof(a.diff->'content') = 'object' THEN content_fingerprint_of(a.diff->'content'->>'before') END),
            (CASE WHEN a.action = 'update' AND jsonb_typeof(a.diff->'content') = 'object' THEN content_fingerprint_of(a.diff->'content'->>'after') END),
            (CASE WHEN a.action = 'update' AND jsonb_typeof(a.diff->'content_fingerprint') = 'object' THEN a.diff->'content_fingerprint'->>'before' END),
            (CASE WHEN a.action = 'update' AND jsonb_typeof(a.diff->'content_fingerprint') = 'object' THEN a.diff->'content_fingerprint'->>'after' END)) AS x(fp)
       WHERE a.thought_id = v_id AND a.redacted_at IS NULL AND jsonb_typeof(a.diff) = 'object' AND x.fp IS NOT NULL;
    END IF;
    -- Only the text's own key is current for a checkpoint.
    v_earlier := array_remove(v_earlier, v_fp_text);

    -- --------------------------------------------------------------- validity
    v_level := 1;
    v_vrecs := '[]'::jsonb;

    -- Superseded: 068's projection, the newest superseder; the key that wrote
    -- its pointer from the superseder's log, and the accepted proposal that
    -- wrote it, if one did.
    IF r_pointer THEN
      SELECT s.new_id INTO v_new FROM ob1_superseded_by s WHERE s.old_id = v_id;
      IF FOUND THEN
        v_level := 5;
        v_writer := NULL;
        IF r_audit THEN
          SELECT jsonb_build_object('name', a.actor_name, 'kind', a.actor_kind, 'agent_id', a.canonical_agent_id, 'seq', a.seq)
            INTO v_writer
            FROM thought_audit a
           WHERE a.thought_id = v_new
             AND ((a.action = 'capture' AND a.diff->>'supersedes' = v_id::text)
               OR (a.action = 'update' AND jsonb_typeof(a.diff->'supersedes') = 'object' AND a.diff->'supersedes'->>'after' = v_id::text))
           ORDER BY a.seq DESC LIMIT 1;
        END IF;
        v_by_review := NULL;
        IF r_proposal THEN
          SELECT p.id INTO v_by_review FROM supersession_proposals p
           WHERE p.status = 'accepted' AND p.pointer_written AND p.superseding_id = v_new
             AND v_id IN (p.older_id, p.newer_id)
           ORDER BY p.reviewed_at DESC NULLS LAST LIMIT 1;
        END IF;
        v_vrecs := v_vrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'pointer', 'superseded_by', v_new, 'written_by', v_writer, 'proposal', v_by_review));
      END IF;
    END IF;

    -- Contested or unresolved: a pending or stale proposal naming it as the
    -- side that falls; edited when a side's fingerprint is not the one judged
    -- (an unknown fingerprint counts as unchanged, as 036's EDITED_SINCE).
    IF r_proposal THEN
      FOR v_p IN
        SELECT p.id, p.status, p.verdict, p.confidence, p.judge_key,
               p.older_fingerprint IS NOT NULL AND p.older_fingerprint IS DISTINCT FROM content_fingerprint_of(o.content) AS older_edited,
               p.newer_fingerprint IS NOT NULL AND p.newer_fingerprint IS DISTINCT FROM content_fingerprint_of(n.content) AS newer_edited
          FROM supersession_proposals p
          JOIN thoughts o ON o.id = p.older_id
          JOIN thoughts n ON n.id = p.newer_id
         WHERE p.status IN ('pending', 'stale')
           AND ((p.older_id = v_id AND p.verdict IN ('newer_supersedes_older', 'conflict_undirected'))
             OR (p.newer_id = v_id AND p.verdict IN ('older_supersedes_newer', 'conflict_undirected')))
         ORDER BY p.judged_at, p.id
      LOOP
        v_edited := COALESCE(v_p.older_edited, false) OR COALESCE(v_p.newer_edited, false);
        v_level := GREATEST(v_level, CASE WHEN v_p.status = 'pending' AND NOT v_edited THEN 4 ELSE 3 END);
        v_vrecs := v_vrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'proposal', 'id', v_p.id, 'status', v_p.status, 'verdict', v_p.verdict, 'falls', 'this',
          'edited', jsonb_build_object('older', COALESCE(v_p.older_edited, false), 'newer', COALESCE(v_p.newer_edited, false)),
          'reads', CASE WHEN v_p.status = 'pending' AND NOT v_edited THEN 'contested' ELSE 'unresolved' END,
          'judge', jsonb_build_object('key', v_p.judge_key, 'confidence', v_p.confidence, 'calibrated', false)));
      END LOOP;
    END IF;

    -- A deliverable whose newest verification is corrected: contested at a
    -- checkpoint that reads current or unmatched, unresolved at one that reads
    -- earlier (the checkpoint rule). Without the log, a checkpoint that is neither
    -- the text's key nor a stale stored key reads unknown: earlier and unmatched cannot be told apart,
    -- so the corrected verification sets unresolved at least and the state
    -- unknown, since contested could stand above it (row 2).
    v_ckpt_unknown := false;
    IF r_verify THEN
      SELECT e.seq, e.status, e.checkpoint, e.actor_name, e.actor_kind, e.at INTO v_v
        FROM deliverable_events e WHERE e.thought_id = v_id AND e.event = 'verification'
       ORDER BY e.seq DESC LIMIT 1;
      IF FOUND AND v_v.status = 'corrected' THEN
        v_reads := CASE WHEN lower(v_v.checkpoint) = v_fp_text THEN 'current'
                        WHEN lower(v_v.checkpoint) = ANY(v_earlier) THEN 'earlier'
                        WHEN NOT r_audit THEN 'unknown'
                        ELSE 'unmatched' END;
        v_ckpt_unknown := v_reads = 'unknown';
        v_level := GREATEST(v_level, CASE WHEN v_reads IN ('earlier', 'unknown') THEN 3 ELSE 4 END);
        v_vrecs := v_vrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'verification', 'seq', v_v.seq, 'status', v_v.status, 'checkpoint', v_v.checkpoint, 'checkpoint_reads', v_reads,
          'by', jsonb_build_object('name', v_v.actor_name, 'kind', v_v.actor_kind), 'at', v_v.at,
          'reads', CASE v_reads WHEN 'earlier' THEN 'unresolved' WHEN 'unknown' THEN 'unknown' ELSE 'contested' END));
      END IF;
    END IF;

    -- Supported: an active citation whose source stands and, one level deep
    -- (its own pointer and proposals, never its citations), is neither
    -- superseded, contested nor unresolved. A source state not readable is
    -- unknown, and supports nothing.
    IF r_facet THEN
      FOR v_c IN
        SELECT f.id, (f.payload->>'source_id')::uuid AS source
          FROM thought_facets f
         WHERE f.thought_id = v_id AND f.kind = 'citation' AND thought_facet_active(f)
           AND f.payload->>'source_id' IS NOT NULL
         ORDER BY f.created_at, f.id
      LOOP
        IF NOT EXISTS (SELECT 1 FROM thoughts s WHERE s.id = v_c.source) THEN
          v_src_state := 'gone';
        ELSIF NOT r_pointer OR NOT r_proposal THEN
          v_src_state := 'unknown';
        ELSIF EXISTS (SELECT 1 FROM ob1_superseded_by s WHERE s.old_id = v_c.source) THEN
          v_src_state := 'superseded';
        ELSIF EXISTS (SELECT 1 FROM supersession_proposals p
                        WHERE p.status IN ('pending', 'stale')
                          AND ((p.older_id = v_c.source AND p.verdict IN ('newer_supersedes_older', 'conflict_undirected'))
                            OR (p.newer_id = v_c.source AND p.verdict IN ('older_supersedes_newer', 'conflict_undirected')))) THEN
          v_src_state := 'challenged';
        ELSE
          v_src_state := 'standing';
        END IF;
        IF v_src_state = 'standing' THEN
          v_level := GREATEST(v_level, 2);
        END IF;
        v_vrecs := v_vrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'citation', 'id', v_c.id, 'source', v_c.source, 'source_reads', v_src_state, 'supports', v_src_state = 'standing'));
      END LOOP;
    END IF;

    -- Unknown: a kind left unread that could have set a state above the one
    -- found (row 2). The pointer could set any; a proposal or a verification
    -- contested; a citation supported.
    v_ceiling := GREATEST(
      CASE WHEN NOT r_pointer  THEN 5 ELSE 0 END,
      CASE WHEN NOT r_proposal THEN 4 ELSE 0 END,
      CASE WHEN NOT r_verify   THEN 4 ELSE 0 END,
      CASE WHEN NOT r_facet    THEN 2 ELSE 0 END,
      CASE WHEN v_ckpt_unknown THEN 4 ELSE 0 END);
    v_state := CASE WHEN v_ceiling > v_level THEN 'unknown'
                    ELSE (ARRAY['unchallenged', 'supported', 'unresolved', 'contested', 'superseded'])[v_level] END;

    -- ----------------------------------------------------------------- review
    v_rrecs := '[]'::jsonb;
    IF NOT r_proposal OR NOT r_verify THEN
      v_rstate := 'unknown';
    ELSE
      v_pending := false;
      FOR v_p IN
        SELECT p.id, p.status, p.reviewed_at, p.reviewed_by, p.reviewed_by_kind,
               COALESCE(p.review_note LIKE 'settled by the pass:%', false) AS by_pass
          FROM supersession_proposals p WHERE v_id IN (p.older_id, p.newer_id)
         ORDER BY p.reviewed_at DESC NULLS FIRST, p.judged_at DESC, p.id
      LOOP
        IF v_p.status IN ('pending', 'stale') THEN v_pending := true; END IF;
        v_rrecs := v_rrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'proposal', 'id', v_p.id, 'status', v_p.status, 'at', v_p.reviewed_at,
          'by', CASE WHEN v_p.reviewed_at IS NULL THEN NULL
                     ELSE jsonb_build_object('name', v_p.reviewed_by, 'kind', v_p.reviewed_by_kind, 'pass', v_p.by_pass) END));
      END LOOP;
      v_decided := EXISTS (SELECT 1 FROM supersession_proposals p
                            WHERE v_id IN (p.older_id, p.newer_id) AND p.status IN ('accepted', 'rejected'));
      v_captured := EXISTS (SELECT 1 FROM deliverable_events e WHERE e.thought_id = v_id AND e.event = 'captured');
      -- Every verification, newest first (row 5: every check is listed).
      v_checked := false;
      FOR v_v IN
        SELECT e.seq, e.status, e.checkpoint, e.actor_name, e.actor_kind, e.at
          FROM deliverable_events e WHERE e.thought_id = v_id AND e.event = 'verification'
         ORDER BY e.seq DESC
      LOOP
        v_checked := true;
        v_rrecs := v_rrecs || jsonb_build_array(jsonb_build_object(
          'kind', 'verification', 'seq', v_v.seq, 'status', v_v.status, 'checkpoint', v_v.checkpoint,
          'checkpoint_reads', CASE WHEN lower(v_v.checkpoint) = v_fp_text THEN 'current'
                                   WHEN lower(v_v.checkpoint) = ANY(v_earlier) THEN 'earlier'
                                   WHEN NOT r_audit THEN 'unknown' ELSE 'unmatched' END,
          'by', jsonb_build_object('name', v_v.actor_name, 'kind', v_v.actor_kind), 'at', v_v.at));
      END LOOP;
      v_rstate := CASE WHEN v_pending THEN 'pending'
                       WHEN v_decided THEN 'decided'
                       WHEN v_checked THEN 'checked'
                       WHEN v_captured THEN 'unchecked'
                       ELSE 'none' END;
    END IF;

    -- -------------------------------------------------------------- freshness
    v_frecs := '[]'::jsonb;
    IF NOT r_lineage OR NOT r_proposal OR NOT r_facet THEN
      v_fstate := 'unknown';
    ELSE
      v_worst := 0;   -- 0 none, 1 current, 2 legacy, 3 requested, 4 stale
      v_part_unread := false;
      FOR v_d IN
        SELECT d.id, d.artifact_kind, d.artifact_id, d.produced_by, d.stale_since, d.stale_reason,
               COALESCE(d.recipe->>'legacy' = 'true', false) AS legacy,
               (SELECT COALESCE(array_agg(u.id ORDER BY u.ord), '{}')
                  FROM unnest(d.input_ids, d.input_fingerprints) WITH ORDINALITY AS u(id, fp, ord)
                  LEFT JOIN thoughts x ON x.id = u.id
                 WHERE x.id IS NULL OR u.fp IS DISTINCT FROM COALESCE(x.content_fingerprint, content_fingerprint_of(x.content))) AS moved,
               (SELECT p.status FROM supersession_proposals p WHERE d.artifact_kind = 'proposal' AND p.id = d.artifact_id) AS proposal_status,
               (SELECT COALESCE(p.review_note LIKE 'settled by the pass:%', false) FROM supersession_proposals p
                 WHERE d.artifact_kind = 'proposal' AND p.id = d.artifact_id) AS by_pass,
               (SELECT jsonb_build_object('key', f.payload->>'judge_key', 'confidence', (f.payload->>'confidence')::numeric, 'calibrated', false)
                  FROM thought_facets f WHERE d.artifact_kind = 'relation' AND f.id = d.artifact_id AND f.payload ? 'confidence') AS judge
          FROM derivations d
         WHERE d.input_ids @> ARRAY[v_id]
         ORDER BY d.artifact_kind, d.produced_by, d.artifact_id
      LOOP
        -- Whether the artifact still stands. History — a closed relation or
        -- subject facet, a key's decision on a proposal — is not read (no
        -- re-run rewrites it; a rejection the pass itself settled is standing,
        -- since 067 reopens it when a text moves). An orphan by 067's test (its artifact gone: a deleted proposal,
        -- no windows, no mentions or edges under the key, no embedding, no
        -- tags) is listed as orphaned and not read. A section's row is dropped
        -- with its section, so it stands while it is here.
        -- ob1:a-part-row-reads-its-part — a CONTRACT SENTINEL (the 014
        -- convention), read by db/test-schema.ts. A settled part's row (151)
        -- reads its part's status: pending or stale it stands; a reviewer's
        -- decision is history, which no re-run rewrites (nothing reopens one:
        -- a part the pass settles is removed with its lineage row,
        -- settle_stale_part, where a proposal is rejected); with no part
        -- it is orphaned, as 151's rebuild_derived reads it. The part is read
        -- behind its own IF: a role that may not read settled_parts leaves
        -- the row unread, and the axis unknown below.
        IF v_d.artifact_kind = 'part' THEN
          IF NOT r_part THEN
            v_part_unread := true;
            CONTINUE;
          END IF;
          SELECT s.status INTO v_part_status FROM settled_parts s WHERE s.id = v_d.artifact_id;
        END IF;
        v_standing := CASE v_d.artifact_kind
          WHEN 'relation' THEN CASE WHEN EXISTS (SELECT 1 FROM thought_facets f WHERE f.id = v_d.artifact_id AND f.valid_until IS NULL) THEN 'standing' ELSE 'history' END
          WHEN 'subject'  THEN CASE WHEN EXISTS (SELECT 1 FROM thought_facets f WHERE f.id = v_d.artifact_id AND f.valid_until IS NULL) THEN 'standing' ELSE 'history' END
          WHEN 'proposal' THEN CASE WHEN v_d.proposal_status IS NULL THEN 'orphaned'
                                    WHEN v_d.proposal_status IN ('pending', 'stale') THEN 'standing'
                                    WHEN v_d.proposal_status = 'rejected' AND v_d.by_pass THEN 'standing' ELSE 'history' END
          WHEN 'part'     THEN CASE WHEN v_part_status IS NULL THEN 'orphaned'
                                    WHEN v_part_status IN ('pending', 'stale') THEN 'standing' ELSE 'history' END
          WHEN 'chunks'   THEN CASE WHEN EXISTS (SELECT 1 FROM thought_chunks c WHERE c.thought_id = v_d.artifact_id) THEN 'standing' ELSE 'orphaned' END
          WHEN 'entities' THEN CASE WHEN EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = v_d.artifact_id AND m.extraction_key = v_d.produced_by)
                                      OR EXISTS (SELECT 1 FROM ob1_entity_edges g WHERE g.thought_id = v_d.artifact_id AND g.extraction_key = v_d.produced_by)
                                    THEN 'standing' ELSE 'orphaned' END
          WHEN 'vector'   THEN CASE WHEN EXISTS (SELECT 1 FROM thoughts t WHERE t.id = v_d.artifact_id AND t.embedding IS NOT NULL) THEN 'standing' ELSE 'orphaned' END
          WHEN 'metadata' THEN CASE WHEN EXISTS (SELECT 1 FROM thoughts t WHERE t.id = v_d.artifact_id AND (t.metadata ? 'type' OR t.metadata ? 'topics')) THEN 'standing' ELSE 'orphaned' END
          ELSE 'standing' END;
        CONTINUE WHEN v_standing = 'history';
        IF v_standing = 'orphaned' THEN
          v_frecs := v_frecs || jsonb_build_array(jsonb_build_object(
            'kind', v_d.artifact_kind, 'artifact', v_d.artifact_id, 'produced_by', v_d.produced_by, 'state', 'orphaned'));
          CONTINUE;
        END IF;
        -- A structured source pass's extraction (entities produced by
        -- source:<system>) reads its source's own record, not the text: 067's
        -- entities arm keeps it on a moved text, and so does this read.
        v_row_state := CASE
          WHEN v_d.stale_since IS NOT NULL OR (v_d.artifact_kind = 'proposal' AND v_d.proposal_status = 'stale')
               OR (v_d.artifact_kind = 'part' AND v_part_status = 'stale') THEN 'requested'
          WHEN cardinality(v_d.moved) > 0 AND NOT (v_d.artifact_kind = 'entities' AND v_d.produced_by LIKE 'source:%') THEN 'stale'
          WHEN v_d.legacy THEN 'legacy'
          ELSE 'current' END;
        v_rank := CASE v_row_state WHEN 'stale' THEN 4 WHEN 'requested' THEN 3 WHEN 'legacy' THEN 2 ELSE 1 END;
        v_worst := GREATEST(v_worst, v_rank);
        -- The tags and a generated section have no pool: stale or requested
        -- (063 and 067 leave them unqueued), only an operator's rebuild clears
        -- them. (A vector or windows row on a brain with no embedding settings
        -- is unqueued too; this read does not name that case.) A relation
        -- carries its judge's number, uncalibrated (row 9).
        v_frecs := v_frecs || jsonb_build_array(jsonb_build_object(
          'kind', v_d.artifact_kind, 'artifact', v_d.artifact_id, 'produced_by', v_d.produced_by, 'state', v_row_state,
          'moved', to_jsonb(v_d.moved), 'requested_for', CASE WHEN v_d.stale_since IS NOT NULL THEN v_d.stale_reason END,
          'no_pool', v_row_state IN ('stale', 'requested') AND v_d.artifact_kind IN ('metadata', 'section'))
          || CASE WHEN v_d.judge IS NOT NULL THEN jsonb_build_object('judge', v_d.judge) ELSE '{}'::jsonb END);
      END LOOP;
      v_fstate := (ARRAY['none', 'current', 'legacy', 'requested', 'stale'])[v_worst + 1];
      -- A part's row left unread may stand at a moved text: the axis is not known.
      IF v_part_unread THEN
        v_fstate := 'unknown';
      END IF;
    END IF;
    -- A kind's state is its worst row read (orphans aside), with its
    -- producers, what moved under its stale rows, and no_pool when any row
    -- has it (the record's shape).
    SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', k.kind, 'state', k.state, 'produced_by', k.produced_by,
             'moved', COALESCE((SELECT to_jsonb(array_agg(DISTINCT m)) FROM jsonb_array_elements(v_frecs) r2, jsonb_array_elements_text(r2->'moved') m
                                 WHERE r2->>'kind' = k.kind AND r2->>'state' = 'stale'), '[]'::jsonb),
             'no_pool', k.no_pool) ORDER BY k.kind), '[]'::jsonb) INTO v_kinds
      FROM (SELECT r->>'kind' AS kind,
                   (ARRAY['current', 'legacy', 'requested', 'stale'])[max(CASE r->>'state' WHEN 'stale' THEN 4 WHEN 'requested' THEN 3 WHEN 'legacy' THEN 2 ELSE 1 END)] AS state,
                   to_jsonb(array_agg(DISTINCT r->>'produced_by')) AS produced_by,
                   bool_or(COALESCE((r->>'no_pool')::boolean, false)) AS no_pool
              FROM jsonb_array_elements(v_frecs) r WHERE r->>'state' <> 'orphaned' GROUP BY r->>'kind') k;

    -- ob1:validity-carries-the-window — a CONTRACT SENTINEL, not prose (the
    -- 014 convention), read by db/test-schema.ts and by preflight's
    -- validity row, which takes it for "this body carries the window"
    -- (SMD-2011, migration 183). The thought's valid window, beside its
    -- validity state as the partly settled mark is, and moving none: no
    -- state, found level or record reads it. ob1_windows_of's rule, the
    -- one the server's labels read, written out here so the read needs no
    -- function beside thoughts (review pass 1): from (valid_from, else
    -- created_at), until (NULL while open) and closed_by (the
    -- earliest-starting thought whose pointer names it, ties by id).
    -- test-schema holds the two to one answer. It lags the pointer until
    -- sleep's window pass runs (179). Null where the row went between the
    -- two reads.
    -- 187: from, closed_by and from_stated by the rule as it now stands, and
    -- which end closed it as ob1_windows_of tells them apart.
    SELECT jsonb_build_object(
             'from', CASE WHEN t.valid_from IS NULL AND t.valid_until < t.created_at THEN NULL ELSE COALESCE(t.valid_from, t.created_at) END,
             'from_stated', t.valid_from IS NOT NULL,
             'until', t.valid_until,
             'until_stated', t.stated_until IS NOT NULL AND c.id IS NULL AND COALESCE(t.valid_until = GREATEST(t.stated_until, t.valid_from), false),
             'closed_by', c.id)
      INTO v_window
      FROM thoughts t
      LEFT JOIN LATERAL (
        SELECT s.id FROM thoughts s
         WHERE t.valid_until IS NOT NULL AND s.supersedes = t.id AND COALESCE(s.valid_from, s.created_at) IS NOT NULL
           AND NOT (t.stated_until IS NOT NULL
                    AND (GREATEST(t.stated_until, t.valid_from), t.stated_until)
                        < (GREATEST(COALESCE(s.valid_from, s.created_at), COALESCE(t.valid_from, CASE WHEN t.stated_until < t.created_at THEN NULL ELSE t.created_at END)), COALESCE(s.valid_from, s.created_at)))
           AND NOT (t.stated_until IS NOT NULL AND t.valid_until = GREATEST(t.stated_until, t.valid_from)
                    AND GREATEST(COALESCE(s.valid_from, s.created_at), COALESCE(t.valid_from, CASE WHEN t.stated_until < t.created_at THEN NULL ELSE t.created_at END)) < t.valid_until)
         ORDER BY COALESCE(s.valid_from, s.created_at), s.id LIMIT 1) c ON true
     WHERE t.id = v_id;

    v_out := array_append(v_out, jsonb_build_object(
      'id', v_id, 'found', true,
      'version', jsonb_build_object('fingerprint', v_fp, 'seq', v_seq),
      'validity', jsonb_build_object('state', v_state, 'found', (ARRAY['unchallenged', 'supported', 'unresolved', 'contested', 'superseded'])[v_level], 'records', v_vrecs, 'window', v_window),
      'review', jsonb_build_object('state', v_rstate, 'records', v_rrecs),
      'freshness', jsonb_build_object('state', v_fstate, 'kinds', v_kinds, 'records', v_frecs),
      'unread', to_jsonb(v_unread)));
  END LOOP;

  -- ob1:partly-settled-sits-beside-the-state — a CONTRACT SENTINEL, not prose
  -- (the 014 convention), read by db/test-schema.ts and by preflight's
  -- validity row, which takes it for "this body carries the mark". The
  -- accepted settled parts standing on each thought asked for: a statement
  -- of its text that the other thought of a pair shows no longer holds, or
  -- is done, while the thought stands (docs/claim-validity.md;
  -- docs/subject-anchored-claims.md, row 8). One read for the call, 164's:
  -- the read fetch and the search and list pages make, so the mark here and
  -- the parts there cannot disagree. It is set beside each validity state
  -- below and moves nothing: no state, no found level and no record of any
  -- axis reads it. Behind its own IF, as every read here is: a role that may
  -- not read settled_parts is never planned against it, gets null for the
  -- mark, and has `part` in unread.
  IF r_part AND EXISTS (SELECT 1 FROM unnest(v_out) AS g(o) WHERE g.o -> 'found' = 'true'::jsonb) THEN
    -- A block of its own (review pass 2): 164's read, or 163's helper under
    -- it, can be away or closed to the caller on a brain changed by hand, and
    -- since PR 3c-1's fourth pass it gives up on a lock after 200 ms (55P03:
    -- review pass 4). The mark is then not read, null with `part` still read,
    -- the envelope says which of the three it was, and the rest of the answer
    -- stands, as fetch and the pages answer `settled: null` there. Before,
    -- every validity call raised, where 154's body answered.
    -- After the loop (review pass 5), where it was the call's first read:
    -- under a lock held on thoughts or on settled_parts it gave up after its
    -- 200 ms, the loop then waited for the same lock with no bound, and the
    -- call answered without its mark for a lock that was gone. Here it asks
    -- for locks the call holds already, wherever the loop read the table.
    -- And only where the call found a thought (review pass 6): one whose ids
    -- are no thought has nothing to mark, and 154's body read no part for
    -- it. Made for such a call, the read waited its 200 ms on a lock held on
    -- settled_parts, and the envelope named a state beside no thought.
    BEGIN
      SELECT jsonb_object_agg(x.holder_id::text, jsonb_build_object('total', x.total, 'parts', x.parts)) INTO v_settled
        FROM (SELECT s.holder_id, max(s.total) AS total,
                     jsonb_agg(jsonb_build_object('part', s.id, 'group', s.word_group, 'word', s.word, 'other', s.other_id, 'other_is', s.other_is,
                                                  'accepted_at', s.accepted_at, 'edited', s.holder_edited, 'shown_by_in_text', s.shown_by_in_text)
                               ORDER BY s.place, s.id) AS parts
                FROM settled_parts_on(v_ids, c_parts) s
               GROUP BY s.holder_id) x;
    EXCEPTION WHEN undefined_function OR insufficient_privilege OR lock_not_available THEN
      v_mark_why  := SQLSTATE;
      v_mark_said := SQLERRM;
    END;
  END IF;

  -- Each found thought's validity takes the mark, beside the state and never
  -- in place of it: the parts standing on the thought, none as an empty list
  -- (the one place none is given its shape), and null where the role may not
  -- read them or 164's read could not be run. The envelope says why the mark
  -- was not read, where its read was tried and could not be made. Absent
  -- otherwise: an answer whose mark was read, or was not asked for, is as it
  -- was.
  RETURN jsonb_build_object('ok', true, 'cap', c_cap, 'thoughts',
           COALESCE((SELECT jsonb_agg(CASE WHEN e.o -> 'found' = 'true'::jsonb
                                           THEN jsonb_set(e.o, '{validity,settled}',
                                                          CASE WHEN r_part AND v_mark_why IS NULL
                                                               THEN COALESCE(v_settled -> (e.o ->> 'id'), jsonb_build_object('total', 0, 'parts', '[]'::jsonb))
                                                               ELSE 'null'::jsonb END)
                                           ELSE e.o END ORDER BY e.n)
                       FROM unnest(v_out) WITH ORDINALITY AS e(o, n)), '[]'::jsonb))
         || CASE WHEN v_mark_why IS NULL THEN '{}'::jsonb
                 ELSE jsonb_build_object('settled_unread', jsonb_build_object('state', v_mark_why, 'message', v_mark_said)) END;
END;
$$;

COMMENT ON FUNCTION thought_validity(uuid[]) IS
  'A thought''s state on three axes, read from the records that already exist (docs/claim-validity.md, rows 1 to 7 and 9 to 11; migration 149 / SMD-3887). Up to 100 distinct ids (a repeat answered once; over the cap refused whole, TOO_MANY; NULL NO_IDS), answered in the order first given (a list over ten times the cap refused before de-duplication; a role that cannot read thoughts NOT_READABLE): {ok, cap, thoughts:[{id, found:false, forgotten (true, false, or null when the ledger could not be read), forgotten_at, unread} | {id, found:true, version:{fingerprint (the stored key, else the text''s, as 061 and 067 read it), seq}, validity:{state, found, records, settled, window}, review:{state, records}, freshness:{state, kinds, records}, unread}]}. Validity: superseded (068''s ob1_superseded_by), contested (a pending proposal on it as the falling side, both texts as judged; a corrected verification whose checkpoint reads current or unmatched), unresolved (a pending proposal on it as the falling side with a text moved since judged, or a stale one; a corrected verification at an earlier checkpoint, a stale stored key among them; a checkpoint is current only at the text''s own key), supported (an active citation whose source stands and, one level deep, is not superseded or challenged), else unchallenged; unknown when a record kind the role could not read could have set a state above the one found, or a corrected checkpoint could not be placed without the log. Review: pending, decided, checked, unchecked, none; unknown when proposals or verifications were not read. Freshness: over the lineage rows naming it whose artifact still stands, the worst of stale, requested, legacy, current, or none; an orphaned row (067''s test) listed as orphaned and not read; a pass-settled rejection read, a key''s decision not; a source: pass''s extraction kept on a moved text, as 067''s entities arm keeps it; a kind''s moved from its stale rows; a relation''s judge number carried; no_pool on a stale or requested kind no pool re-runs; unknown when lineage, proposals or facets were not read. Judges'' numbers carry calibrated:false. STABLE, SECURITY INVOKER: it reads what the caller may, and names in unread what it may not. Labels only; ranks nothing. Migration 149 / SMD-3887. Since migration 154 (SMD-4446) a settled part''s lineage row (151) is read by its part''s status: pending or stale it stands, stale it reads requested, a reviewer''s decision is history and not read, and with no part it is listed as orphaned; a role that may not read settled_parts has part in unread, and freshness unknown for a thought such a row names. Since migration 165 (SMD-4446) validity carries settled beside its state: {total, parts:[{part, group, word, other, other_is, accepted_at, edited, shown_by_in_text}]}, the accepted settled parts standing on the thought as settled_parts_on (164) reads them, at most 3 in the order its text says them with total counting them all (fetch shows more of a thought''s, each with its words); {total:0, parts:[]} with none, and null where the role may not read settled_parts (part in unread) or where that read could not be run (part read; the envelope''s settled_unread then gives the SQLSTATE and the message: a function away, EXECUTE refused, or a lock not granted in that read''s 200 ms). It is a mark beside the state and moves none: the state is as it reads, a superseded thought with a part superseded. Since migration 183 (SMD-2011) validity carries window beside its state: {from (valid_from, else created_at), until (null while open), closed_by (the earliest-starting thought whose supersedes names it; null while open)}, as ob1_windows_of reads it; null where the row went during the call. It moves no state, and lags its pointer until sleep''s window pass runs (179). The body writes the rule out and calls no function for it. Since migration 187 (SMD-2011) window carries from_stated (whether from is a stated start rather than the capture''s time) and until_stated (whether the window closed at the end a writer stated), from is null where no start is stated and the window ended before the capture, and closed_by is null where the end a writer stated came first; a stated end that has passed moves no state.';
