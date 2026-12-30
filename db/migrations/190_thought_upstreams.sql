-- =============================================================================
-- Migration 190: a thought's upstream entries — where its content came from,
--                each with a status the database sets (SMD-3895 PR 2)
-- =============================================================================
--
-- WHY
--   188 records how a thought's content was obtained (observed, reported,
--   copied, inferred). It does not say from what. Two notes copied from one
--   report still read as two sources, and SMD-3904 (grouping evidence by
--   common root) needs the report named. A caller's word that it read a
--   source is not the brain's: the brain read a source itself only where it
--   imported it (053's thought_sources).
--
-- WHAT (the maintainer's decisions, 2026-12-23, 2026-12-29 and 2026-12-30)
--   1. thought_upstreams, an append-only table of a thought's upstream
--      entries. Each entry holds:
--      * the thought (deleted with it: a forget erases its entries too);
--      * a kind: url, document, dataset, instrument, import (the brain's own
--        import, its ref `<system>:<identity>` and its version the canonical's
--        hash) or thought (another thought of this brain, by id);
--      * a ref, and an optional version and observed_at;
--      * THE STATUS, set by the database, never by the caller:
--          verified  the brain's own import entry, written by the import path
--                    alone (record_import_upstream, the backfill) from the
--                    thought's own thought_sources row: the brain read it;
--          unknown   a key's entry written with no key named (a raw write);
--          asserted  any other key's entry: a key's word, an import entry
--                    naming the thought's own source row too (2026-12-30,
--                    review pass 2).
--        A status the caller sent that differs is kept beside it
--        (asked_status), as 073 keeps a raised trust under claimed;
--      * the writer, stamped from the key (ob1.actor through 117's
--        ob1_actor_maker): its name, agent id, registry kind and scope;
--      * recorded_at, and the window's close: closed_at, close_reason
--        (`replaced`, `withdrawn` or `unavailable`) and who closed it.
--      A row changes only to close its window, once. One open key's entry
--      per thought, writer, kind, ref and version; one open verified import
--      per thought and source.
--   2. EACH KEY OWNS ITS SET (176's rule). record_thought_upstreams(thought,
--      entries) replaces the entries of the key that writes, read by its
--      agent id, or by its name where none was recorded (ob1_upstream_mine:
--      a key whose agent id resolves later keeps one set, and a new key
--      given an old key's name takes none of the entries the old key's agent id
--      wrote): an entry the key
--      sends again the same in every field is kept, one it no longer sends is
--      closed `replaced`, a new one added. One of its entries closed
--      `unavailable` (by it or an operator) stays in its set: sent again
--      (kind, ref and version), it is kept as it is, still unavailable, and
--      cannot be reopened (2026-12-30). Another key's entries are never
--      touched. An empty list closes the key's open ones.
--      withdraw_thought_upstream closes one entry by id, `withdrawn`, or
--      `unavailable` (the source cannot be reached): an operator key any
--      entry, any other key its own and never the brain's own.
--   3. THE BRAIN'S OWN (2026-12-30, review passes 1 and 2): a verified import
--      entry is the brain's reading, not a key's word (ob1_upstream_brains),
--      one per source, in no key's set. record_import_upstream(thought), which
--      the board sync and the importers call after the source row
--      (ingest-structure.ts), closes `replaced` every open verified import on
--      the thought that is not its source row now, and on any other thought
--      that no longer holds that source (a take), whoever wrote it; and writes
--      one unless one of that source and hash stands open on the thought or an
--      operator closed one there. Only an operator closes one otherwise, and
--      it stays closed for that source at that hash on that thought: the
--      import path re-creates none an operator withdrew or marked unavailable,
--      while one it replaced itself is written again when the source comes
--      back to that hash (a revert, a take back; review pass 3). A new hash is
--      a new entry, and so is a take of the source to another thought
--      (2026-12-30, review pass 4).
--   4. MARKS, read, never stored: an entry naming a thought that is not there
--      reads `gone`, or `forgotten` (139's ledger); a verified import that is
--      no longer its thought's source row (the canonical changed, the
--      identity taken by another thought, or the row gone) reads `moved`; an
--      entry closed `unavailable` reads `unavailable` and stays among the
--      thought's upstreams.
--   5. THE BACKFILL: a verified import entry for every thought_sources row
--      with none of its source and hash open, or closed by an operator, on
--      its thought (as the import path writes), its writer named
--      `migration 190` (no agent, no kind). The import path replaces it when
--      the source next moves.
--   6. THE FUNCTIONS (SECURITY INVOKER, PUBLIC's EXECUTE, as every core
--      function):
--      * record_thought_upstreams(p_thought_id, p_entries): jsonb. p_entries
--        is a JSON array of at most 20 {kind, ref, version?, observed_at? (a
--        day, or a time with its zone), status?}. {ok: true, thought_id,
--        unchanged, added, closed, kept, entries (this writer's open and
--        unavailable entries, marked)}, or {ok:
--        false, error, thought_id, ...}: THOUGHT_NOT_FOUND or FORGOTTEN (with
--        forgotten_at), asked first, then BAD_ENTRIES with a reason,
--        UPSTREAM_NOT_FOUND (a thought entry to add naming no thought, each
--        with forgotten; one the key holds already is kept, its thought gone
--        or not). The writer is read from ob1.actor, as record_support
--        reads it, so a caller sets it for the transaction first.
--      * record_import_upstream(p_thought_id): jsonb, as above but refused
--        THOUGHT_NOT_FOUND or FORGOTTEN alone, its entries the thought's
--        verified imports open or marked unavailable; the writer ob1.actor's.
--      * withdraw_thought_upstream(p_id, p_reason, p_actor): jsonb {outcome:
--        withdrawn | nothing_to_withdraw | refused, code, entry}. Refused
--        NOT_FOUND or NOT_YOURS; a reason other than withdrawn or unavailable
--        raises 22023, an envelope naming nobody 42501 (117's maker).
--      * thought_upstreams(p_thought_id): jsonb {thought_id, found,
--        forgotten_at, entries (the open ones and those closed unavailable,
--        in the order written), history (the newest 100 closed otherwise),
--        more}. STABLE.
--
-- NOT HERE
--   The derivation read (thought_support and thought_impact giving each
--   source's upstreams) and the backup (SMD-3895 PR 3). Entries are not on
--   the audit event, as support records are not.
--
-- PRIVILEGES
--   The `support` group (db/grants.mjs ROLE_GRANTS) gains SELECT, INSERT and
--   UPDATE on thought_upstreams (written, and closed) and SELECT on
--   thought_sources (the `moved` mark every read reads); the `structure` group, whose roles
--   record imports, SELECT, INSERT and UPDATE on thought_upstreams. Carried
--   here to every role holding SELECT on thought_support_entries (support)
--   or INSERT on thought_sources (structure). A delete of a thought removes
--   its entries through the foreign key, which runs as the table's owner:
--   no DELETE is granted, and the guard refuses any other delete. As 173's
--   and 176's records are, the rules hold for callers of the functions: a
--   role holding INSERT on the table can write a row directly, any status and
--   writer among it.
--
-- SAFETY
--   One new table, its indexes and two refusing triggers; nine new
--   functions: the guard; four helpers (ob1_upstream_json,
--   ob1_upstream_status, ob1_upstream_mine, ob1_upstream_brains); three
--   writers (record_thought_upstreams, record_import_upstream,
--   withdraw_thought_upstream); and the read (thought_upstreams). Rows
--   written: the backfill's (WHAT 5), in the new table alone. No other
--   table changes. MINOR under MAINTAINING.md's versioning. Re-applied: the
--   table and its rows kept, the grants carried again, the functions and
--   triggers replaced as they were, the backfill writing only for a source
--   row the import path left without one.
--   test-schema [172].
--
-- Prerequisites
--   008 (ob1_current_actor), 053 (thought_sources), 117 (ob1_actor_maker),
--   139 (thought_forgotten) and 173 (thought_support_entries, the support
--   group's view the grants are carried by). Refused by name without them.
-- =============================================================================

DO $qc$
BEGIN
  IF to_regprocedure('ob1_current_actor()') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 190 needs 008 (ob1_current_actor); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_sources') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 190 needs 053 (thought_sources); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regprocedure('ob1_actor_maker(jsonb, text)') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 190 needs 117 (ob1_actor_maker); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_forgotten') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 190 needs 139 (thought_forgotten); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF to_regclass('thought_support_entries') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 190 needs 173 (thought_support_entries); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS thought_upstreams (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  thought_id         uuid        NOT NULL REFERENCES thoughts(id) ON DELETE CASCADE,
  kind               text        NOT NULL,
  ref                text        NOT NULL,
  version            text,
  observed_at        timestamptz,
  status             text        NOT NULL,
  asked_status       text,
  writer_name        text,
  writer_agent_id    uuid,
  writer_kind        text,
  writer_scope       text,
  recorded_at        timestamptz NOT NULL DEFAULT now(),
  closed_at          timestamptz,
  close_reason       text,
  closed_by_name     text,
  closed_by_agent_id uuid,
  CONSTRAINT thought_upstreams_kind    CHECK (kind IN ('url', 'document', 'dataset', 'instrument', 'import', 'thought')),
  CONSTRAINT thought_upstreams_ref     CHECK (ref <> '' AND length(ref) <= 2000),
  CONSTRAINT thought_upstreams_version CHECK (version IS NULL OR (version <> '' AND length(version) <= 200)),
  CONSTRAINT thought_upstreams_status  CHECK (status IN ('verified', 'asserted', 'unknown')
                                              AND (asked_status IS NULL OR (asked_status IN ('verified', 'asserted', 'unknown') AND asked_status <> status))),
  CONSTRAINT thought_upstreams_writer  CHECK ((writer_name IS NULL OR (writer_name <> '' AND length(writer_name) <= 200))
                                              AND (writer_name IS NOT NULL OR (writer_agent_id IS NULL AND writer_kind IS NULL AND writer_scope IS NULL))),
  CONSTRAINT thought_upstreams_closed  CHECK ((closed_at IS NULL) = (close_reason IS NULL)
                                              AND (close_reason IS NULL OR close_reason IN ('replaced', 'withdrawn', 'unavailable'))
                                              AND (closed_by_name IS NULL OR closed_at IS NOT NULL)
                                              AND (closed_by_agent_id IS NULL OR closed_by_name IS NOT NULL))
);
COMMENT ON TABLE thought_upstreams IS
  'A thought''s upstream entries (SMD-3895): where its content came from — a kind (url, document, dataset, instrument, import, thought), a ref, an optional version and observed_at — with a status the database sets (verified: the brain''s own import, written by the import path alone from the thought''s thought_sources row; asserted: a key''s word; unknown: written with no key named), the status a caller asked for where it differs, the writer stamped from the key, and a window closed once (replaced by the same writer''s later set or by the import path, withdrawn, or unavailable). Append-only; deleted with its thought. Written through record_thought_upstreams, record_import_upstream and withdraw_thought_upstream; read through thought_upstreams. Migration 190.';
COMMENT ON COLUMN thought_upstreams.status IS
  'Set by the database, never by the caller: verified for the brain''s own import, which only the import path writes (record_import_upstream, and the backfill), from the thought''s own thought_sources row (<system>:<identity> at the canonical''s sha256); asserted for a key''s entry, an import entry naming that row too; unknown where the write named no key. asked_status keeps a caller''s other word, as 073 files a raised trust under claimed. Migration 190.';
COMMENT ON COLUMN thought_upstreams.writer_name IS
  'The writing key''s name, from the call''s actor envelope (117''s ob1_actor_maker), never an argument; NULL for a write naming no key. `migration 190` for the backfill''s entries. A key''s entries on a thought are its set: record_thought_upstreams replaces that set alone. Migration 190.';

-- ob1:upstreams-one-open — a key's entries: one open per thought, writer,
-- kind, ref and version; the brain's own (verified imports): one open per
-- thought and source (two indexes since review pass 2: a single one over both
-- refused writes the rules allow). The ref and version hashed, as a ref may
-- be longer than a btree entry holds.
CREATE UNIQUE INDEX IF NOT EXISTS thought_upstreams_one_open_key
  ON thought_upstreams (thought_id, (COALESCE(writer_agent_id::text, 'name:' || writer_name, '')), kind, md5(ref), md5(COALESCE(version, '')))
  WHERE closed_at IS NULL AND NOT (kind = 'import' AND status = 'verified');
COMMENT ON INDEX thought_upstreams_one_open_key IS
  'One open key''s entry per thought, writer (its agent id, else its name), kind, ref and version: what record_thought_upstreams''s set keeps, held for a write made without its lock. The brain''s own are thought_upstreams_one_open_source''s. Migration 190.';
CREATE UNIQUE INDEX IF NOT EXISTS thought_upstreams_one_open_source
  ON thought_upstreams (thought_id, md5(ref), md5(COALESCE(version, '')))
  WHERE closed_at IS NULL AND kind = 'import' AND status = 'verified';
COMMENT ON INDEX thought_upstreams_one_open_source IS
  'One open verified import per thought and source (its ref and hash), whoever wrote it: the brain''s own, which record_import_upstream keeps. Migration 190.';
CREATE INDEX IF NOT EXISTS thought_upstreams_thought_seq ON thought_upstreams (thought_id, seq);
COMMENT ON INDEX thought_upstreams_thought_seq IS
  'A thought''s entries in the order written: thought_upstreams''s read and the writer''s set. Migration 190.';

CREATE OR REPLACE FUNCTION ob1_upstreams_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  -- Every column but these is held as it was, compared as jsonb, so a column a
  -- later migration adds is held without editing a list here (176's guard).
  v_close text[] := ARRAY['closed_at', 'close_reason', 'closed_by_name', 'closed_by_agent_id'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND to_jsonb(NEW) - v_close = to_jsonb(OLD) - v_close THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      MESSAGE = 'thought_upstreams is append-only: a row changes only to close its window, once',
      ERRCODE = 'restrict_violation';
  END IF;
  -- ob1:upstreams-go-with-their-thought — the foreign key's cascade: the
  -- thought is already gone, so its entries go with it.
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = OLD.thought_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = format('thought_upstreams is append-only: %s refused (an entry stays until its thought is deleted; withdraw it instead)', TG_OP),
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_upstreams_guard() IS
  'Refuses, on thought_upstreams, an UPDATE other than an open row closing its window once, a DELETE but the cascade of its thought''s delete (the thought already gone), and TRUNCATE — for the owner too. Migration 190.';

CREATE OR REPLACE TRIGGER thought_upstreams_append_only
  BEFORE UPDATE OR DELETE ON thought_upstreams
  FOR EACH ROW EXECUTE FUNCTION ob1_upstreams_guard();
CREATE OR REPLACE TRIGGER thought_upstreams_no_truncate
  BEFORE TRUNCATE ON thought_upstreams
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_upstreams_guard();

-- The support group's grants, carried to the roles holding SELECT on its view,
-- and the structure group's to the roles holding INSERT on thought_sources
-- (PUBLIC and the owner passed over).
DO $grant$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'thought_support_entries'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'SELECT'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON thought_upstreams TO %s', v_role);
    EXECUTE format('GRANT SELECT ON thought_sources TO %s', v_role);
  END LOOP;
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'thought_sources'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'INSERT'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON thought_upstreams TO %s', v_role);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- One entry as a reader sees it: its columns, the writer and closer as
-- objects, and its mark (read now, never stored).
CREATE OR REPLACE FUNCTION ob1_upstream_json(u thought_upstreams)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'id', u.id,
    'kind', u.kind,
    'ref', u.ref,
    'version', u.version,
    'observed_at', u.observed_at,
    'status', u.status,
    'asked_status', u.asked_status,
    'writer', CASE WHEN u.writer_name IS NULL THEN NULL
                   ELSE jsonb_build_object('name', u.writer_name, 'agent_id', u.writer_agent_id, 'kind', u.writer_kind, 'scope', u.writer_scope) END,
    'recorded_at', u.recorded_at,
    'closed_at', u.closed_at,
    'close_reason', u.close_reason,
    'closed_by', CASE WHEN u.closed_by_name IS NULL THEN NULL
                      ELSE jsonb_build_object('name', u.closed_by_name, 'agent_id', u.closed_by_agent_id) END,
    -- ob1:upstreams-marks
    -- Nested CASEs, which run in order, so a ref is cast only once it is an id
    -- (a raw write's ref is whatever its writer said).
    'mark', CASE
      WHEN u.close_reason = 'unavailable' THEN 'unavailable'
      WHEN u.kind = 'thought' THEN CASE
        WHEN u.ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN 'gone'
        WHEN EXISTS (SELECT 1 FROM thoughts t WHERE t.id = u.ref::uuid) THEN NULL
        WHEN EXISTS (SELECT 1 FROM thought_forgotten f WHERE f.thought_id = u.ref::uuid) THEN 'forgotten'
        ELSE 'gone' END
      WHEN u.kind = 'import' AND u.status = 'verified' THEN CASE
        WHEN EXISTS (SELECT 1 FROM thought_sources s
                      WHERE s.thought_id = u.thought_id AND s.system || ':' || s.identity = u.ref AND s.canonical_hash = u.version) THEN NULL
        ELSE 'moved' END
      END)
$$;
COMMENT ON FUNCTION ob1_upstream_json(thought_upstreams) IS
  'One upstream entry as a reader sees it: id, kind, ref, version, observed_at, status, asked_status, writer {name, agent_id, kind, scope} (null where no key was named), recorded_at, closed_at, close_reason, closed_by {name, agent_id}, and mark, read now: unavailable (closed so), gone or forgotten (a thought entry whose thought is not there; forgotten by 139''s ledger), moved (a verified import whose thought_sources row no longer matches), else null. Migration 190.';

-- The status a key's entry takes (review pass 2, the maintainer's decision):
-- unknown for a write naming no key, else asserted. verified is the import
-- path's alone (record_import_upstream and the backfill): a key naming even
-- the thought's own source row asserts it.
CREATE OR REPLACE FUNCTION ob1_upstream_status(p_named boolean)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  -- ob1:upstreams-verified-is-read — never verified here.
  SELECT CASE WHEN p_named THEN 'asserted' ELSE 'unknown' END
$$;
COMMENT ON FUNCTION ob1_upstream_status(boolean) IS
  'The status record_thought_upstreams stores for a key''s entry, never the caller''s: unknown where the write named no key (p_named false), asserted otherwise. verified is written by the import path alone (record_import_upstream, and the backfill), from the thought''s own thought_sources row (the maintainer, 2026-12-30). Migration 190.';

-- ---------------------------------------------------------------------------
-- Whose an entry is, and the brain's own
-- ---------------------------------------------------------------------------

-- A writer's entries: those its agent id wrote, and those written under its
-- name with no agent id recorded, so a key whose agent id resolves after it
-- first wrote keeps one set (review pass 1), and a new key given an old key's
-- name takes none of the old key's (review pass 2). No name: the entries
-- written with none.
CREATE OR REPLACE FUNCTION ob1_upstream_mine(u thought_upstreams, p_name text, p_agent uuid)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_name IS NULL THEN u.writer_name IS NULL
              ELSE (p_agent IS NOT NULL AND u.writer_agent_id = p_agent) OR (u.writer_agent_id IS NULL AND u.writer_name = p_name) END
$$;
COMMENT ON FUNCTION ob1_upstream_mine(thought_upstreams, text, uuid) IS
  'Whether an upstream entry is the writer''s: one its agent id wrote, or one written under its name with no agent id recorded; with no name, an entry written with none. A key whose agent id resolves after it first wrote keeps one set; a new key given an old key''s name takes none of those the old key''s agent id wrote. Migration 190.';

-- A verified import entry is the brain's own reading, not a key's word (the
-- maintainer, 2026-12-30, review passes 1 and 2): written by the import path
-- alone, one per source, closed by it or an operator, and in no key's set.
CREATE OR REPLACE FUNCTION ob1_upstream_brains(u thought_upstreams)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT u.kind = 'import' AND u.status = 'verified'
$$;
COMMENT ON FUNCTION ob1_upstream_brains(thought_upstreams) IS
  'Whether an upstream entry is the brain''s own: a verified import, which only the import path (record_import_upstream) and the backfill write, one per source, closed by the import path or an operator key, and in no key''s set. Migration 190.';

-- ---------------------------------------------------------------------------
-- record_thought_upstreams — a key's set of entries on a thought
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_thought_upstreams(p_thought_id uuid, p_entries jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_el      jsonb;
  v_ord     int := 0;
  v_kind    text;
  v_ref     text;
  v_version text;
  v_obs     timestamptz;
  v_obs_txt text;
  v_asked   text;
  v_status  text;
  v_clean   jsonb := '[]'::jsonb;
  v_when    timestamptz;
  v_list    jsonb;
  v_name    text;
  v_agent   uuid;
  v_wkind   text;
  v_scope   text;
  v_added   int := 0;
  v_closed  int := 0;
  v_kept    int := 0;
  v_hit     uuid;
  v_keep    uuid[] := '{}';
  v_insert  jsonb := '[]'::jsonb;
BEGIN
  -- The thought first, unlocked: an id that is no thought answers so whatever
  -- its entries say (review pass 1). The lock below asks again.
  IF NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = p_thought_id) THEN
    SELECT max(f.forgotten_at) INTO v_when FROM thought_forgotten f WHERE f.thought_id = p_thought_id;
    IF v_when IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'FORGOTTEN', 'thought_id', p_thought_id, 'forgotten_at', v_when);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'THOUGHT_NOT_FOUND', 'thought_id', p_thought_id);
  END IF;
  -- The shape, before any lock: an array of at most 20 objects, each a kind
  -- of the six, a ref, and where given a version, an observed_at and a status;
  -- no upstream named twice at one version.
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id, 'reason', 'entries must be a JSON array');
  END IF;
  IF jsonb_array_length(p_entries) > 20 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                              'reason', format('at most 20 entries; these are %s', jsonb_array_length(p_entries)));
  END IF;
  FOR v_el IN SELECT e FROM jsonb_array_elements(p_entries) AS e LOOP
    v_ord := v_ord + 1;
    IF jsonb_typeof(v_el) <> 'object' OR jsonb_typeof(v_el->'kind') IS DISTINCT FROM 'string' OR jsonb_typeof(v_el->'ref') IS DISTINCT FROM 'string' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s: each entry is an object with a string kind and a string ref', v_ord));
    END IF;
    v_kind := lower(btrim(v_el->>'kind'));
    IF v_kind NOT IN ('url', 'document', 'dataset', 'instrument', 'import', 'thought') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s: kind is one of url, document, dataset, instrument, import or thought, not %L', v_ord, left(v_el->>'kind', 40)));
    END IF;
    v_ref := btrim(v_el->>'ref');
    IF v_ref = '' OR length(v_ref) > 2000 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s: a ref is 1 to 2000 characters', v_ord));
    END IF;
    -- An import's identity is the source system's, as 053 keeps it; any
    -- other ref is one line of text: no control character and no line or
    -- paragraph separator.
    IF v_kind <> 'import' AND v_ref ~ '[[:cntrl:]\u2028\u2029]' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s: a ref is one line, with no control characters', v_ord));
    END IF;
    IF v_kind = 'thought' THEN
      IF v_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                  'reason', format('entry %s: a thought entry''s ref is a thought id', v_ord));
      END IF;
      v_ref := lower(v_ref);
      IF v_ref::uuid = p_thought_id THEN
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                  'reason', format('entry %s: a thought is not its own upstream', v_ord));
      END IF;
    ELSIF v_kind = 'import' AND v_ref !~ '^[a-z][a-z0-9_-]*:.' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s: an import entry''s ref is <system>:<identity>, as thought_sources names it', v_ord));
    END IF;
    v_version := NULL;
    IF v_el ? 'version' AND jsonb_typeof(v_el->'version') <> 'null' THEN
      IF jsonb_typeof(v_el->'version') <> 'string' OR btrim(v_el->>'version') = '' OR length(btrim(v_el->>'version')) > 200
         OR btrim(v_el->>'version') ~ '[[:cntrl:]\u2028\u2029]' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                  'reason', format('entry %s: a version is a string of 1 to 200 characters on one line', v_ord));
      END IF;
      v_version := btrim(v_el->>'version');
    END IF;
    -- observed_at: a day (its UTC midnight) or a time with its zone, as ISO
    -- 8601 writes them; nothing the session's time zone decides, and no word
    -- the cast takes (`now`, `allballs`, `BC`). A value the cast still refuses
    -- is the same refusal, never a raise (review pass 1).
    v_obs := NULL;
    IF v_el ? 'observed_at' AND jsonb_typeof(v_el->'observed_at') <> 'null' THEN
      v_obs_txt := CASE WHEN jsonb_typeof(v_el->'observed_at') = 'string' THEN btrim(v_el->>'observed_at') END;
      BEGIN
        IF v_obs_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
          v_obs := (v_obs_txt || 'T00:00:00Z')::timestamptz;
        ELSIF v_obs_txt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN
          v_obs := v_obs_txt::timestamptz;
        ELSE
          RAISE invalid_datetime_format;
        END IF;
      EXCEPTION WHEN data_exception THEN
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                  'reason', format('entry %s: observed_at is a day (YYYY-MM-DD) or a time with its zone, as ISO 8601 writes them', v_ord));
      END;
    END IF;
    v_asked := NULL;
    IF v_el ? 'status' AND jsonb_typeof(v_el->'status') <> 'null' THEN
      v_asked := v_el->>'status';
      IF jsonb_typeof(v_el->'status') <> 'string' OR v_asked NOT IN ('verified', 'asserted', 'unknown') THEN
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                  'reason', format('entry %s: a status asked for is verified, asserted or unknown (the database sets it)', v_ord));
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_clean) c
                WHERE c->>'kind' = v_kind AND c->>'ref' = v_ref AND c->>'version' IS NOT DISTINCT FROM v_version) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'BAD_ENTRIES', 'thought_id', p_thought_id,
                                'reason', format('entry %s names a %s upstream already named, at the same version', v_ord, v_kind));
    END IF;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object('kind', v_kind, 'ref', v_ref, 'version', v_version,
                                                               'observed_at', v_obs, 'asked', v_asked));
  END LOOP;

  -- The writer, from the key: ob1.actor as 117's maker reads it, never an
  -- argument. No envelope naming a key: none, and its entries are unknown.
  v_name := NULLIF(btrim(COALESCE(ob1_current_actor()->>'name', '')), '');
  IF v_name IS NOT NULL THEN
    SELECT m.name, m.agent_id, m.kind, m.scope INTO v_name, v_agent, v_wkind, v_scope
      FROM ob1_actor_maker(NULL, 'record_thought_upstreams') m;
  END IF;

  -- One writer of a thought's entries at a time, then the thought: a delete in
  -- flight is waited out and answers THOUGHT_NOT_FOUND here.
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:thought-upstreams:' || p_thought_id::text, 0));
  PERFORM 1 FROM thoughts t WHERE t.id = p_thought_id FOR KEY SHARE;
  IF NOT FOUND THEN
    SELECT max(f.forgotten_at) INTO v_when FROM thought_forgotten f WHERE f.thought_id = p_thought_id;
    IF v_when IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'FORGOTTEN', 'thought_id', p_thought_id, 'forgotten_at', v_when);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'THOUGHT_NOT_FOUND', 'thought_id', p_thought_id);
  END IF;
  -- ob1:upstreams-keys-set — each entry sent is matched once against the
  -- writer's own (the brain's verified imports are in no key's set):
  --   * its open entry the same in every field: kept;
  --   * its entry closed `unavailable` of that kind, ref and version: kept as
  --     it is, still unavailable (the maintainer, 2026-12-30);
  --   * else added.
  -- Then its open entries not kept are closed `replaced`.
  FOR v_el IN SELECT e FROM jsonb_array_elements(v_clean) AS e LOOP
    v_status := ob1_upstream_status(v_name IS NOT NULL);
    v_asked := CASE WHEN v_el->>'asked' IS DISTINCT FROM v_status THEN v_el->>'asked' END;
    v_hit := NULL;
    SELECT u.id INTO v_hit FROM thought_upstreams u
     WHERE u.thought_id = p_thought_id AND u.closed_at IS NULL AND ob1_upstream_mine(u, v_name, v_agent) AND NOT ob1_upstream_brains(u)
       AND u.kind = v_el->>'kind' AND u.ref = v_el->>'ref' AND u.version IS NOT DISTINCT FROM v_el->>'version'
       AND u.status = v_status AND u.asked_status IS NOT DISTINCT FROM v_asked
       AND u.observed_at IS NOT DISTINCT FROM (v_el->>'observed_at')::timestamptz
     ORDER BY u.seq LIMIT 1;
    IF v_hit IS NULL THEN
      SELECT u.id INTO v_hit FROM thought_upstreams u
       WHERE u.thought_id = p_thought_id AND u.close_reason = 'unavailable' AND ob1_upstream_mine(u, v_name, v_agent) AND NOT ob1_upstream_brains(u)
         AND u.kind = v_el->>'kind' AND u.ref = v_el->>'ref' AND u.version IS NOT DISTINCT FROM v_el->>'version'
       ORDER BY u.seq DESC LIMIT 1;
    END IF;
    IF v_hit IS NOT NULL THEN
      v_keep := v_keep || v_hit;
      v_kept := v_kept + 1;
    ELSE
      v_insert := v_insert || jsonb_build_array(v_el || jsonb_build_object('status', v_status, 'asked', v_asked));
    END IF;
  END LOOP;
  -- A thought entry to add names a thought that stands, locked KEY SHARE as
  -- support's sources are, so it stands through the write; one kept is the
  -- key's already, its thought gone or not, and is never refused (review
  -- pass 2: a resend of the same set was refused UPSTREAM_NOT_FOUND).
  PERFORM 1 FROM thoughts t
   WHERE t.id IN (SELECT (c->>'ref')::uuid FROM jsonb_array_elements(v_insert) c WHERE c->>'kind' = 'thought')
   ORDER BY t.id FOR KEY SHARE;
  SELECT jsonb_agg(jsonb_build_object('ref', c->>'ref',
                                      'forgotten', EXISTS (SELECT 1 FROM thought_forgotten f WHERE f.thought_id = (c->>'ref')::uuid)))
    INTO v_list
    FROM jsonb_array_elements(v_insert) c
   WHERE c->>'kind' = 'thought' AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = (c->>'ref')::uuid);
  IF v_list IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UPSTREAM_NOT_FOUND', 'thought_id', p_thought_id, 'upstreams', v_list);
  END IF;
  UPDATE thought_upstreams u
     SET closed_at = now(), close_reason = 'replaced', closed_by_name = v_name, closed_by_agent_id = v_agent
   WHERE u.thought_id = p_thought_id AND u.closed_at IS NULL
     AND ob1_upstream_mine(u, v_name, v_agent) AND NOT ob1_upstream_brains(u)
     AND u.id <> ALL (v_keep);
  GET DIAGNOSTICS v_closed = ROW_COUNT;
  FOR v_el IN SELECT e FROM jsonb_array_elements(v_insert) AS e LOOP
    INSERT INTO thought_upstreams (thought_id, kind, ref, version, observed_at, status, asked_status,
                                   writer_name, writer_agent_id, writer_kind, writer_scope)
    VALUES (p_thought_id, v_el->>'kind', v_el->>'ref', v_el->>'version', (v_el->>'observed_at')::timestamptz, v_el->>'status', v_el->>'asked',
            v_name, v_agent, v_wkind, v_scope);
    v_added := v_added + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true, 'thought_id', p_thought_id, 'unchanged', v_added = 0 AND v_closed = 0,
    'added', v_added, 'closed', v_closed, 'kept', v_kept,
    -- The writer's entries as they stand: its open ones and those marked
    -- unavailable.
    'entries', COALESCE((SELECT jsonb_agg(ob1_upstream_json(u) ORDER BY u.seq) FROM thought_upstreams u
                          WHERE u.thought_id = p_thought_id AND ob1_upstream_mine(u, v_name, v_agent) AND NOT ob1_upstream_brains(u)
                            AND (u.closed_at IS NULL OR u.close_reason = 'unavailable')), '[]'::jsonb));
END;
$$;
COMMENT ON FUNCTION record_thought_upstreams(uuid, jsonb) IS
  'Writes the calling key''s set of upstream entries on a thought (SMD-3895 PR 2): p_entries, a JSON array of at most 20 {kind, ref, version?, observed_at? (a day, or a time with its zone), status?}. The writer is stamped from ob1.actor (117''s ob1_actor_maker), never an argument; with no key named, none. Its set is its entries by agent id, or by name where none was recorded (ob1_upstream_mine), the brain''s verified imports aside (ob1_upstream_brains). Each entry is asserted, or unknown with no key named (ob1_upstream_status): an import entry too, verified being the import path''s alone; a caller''s differing word is kept as asked_status. An entry the key holds open, the same in every field, is kept; one it closed unavailable, of the same kind, ref and version, is kept as it is; any other is added; the key''s open entries not kept are closed `replaced`; another key''s are never touched; an empty array closes the key''s open ones. Takes an advisory lock per thought, then KEY SHARE on the thought and on each thought an entry to add names, in id order. {ok: true, thought_id, unchanged, added, closed, kept, entries (the key''s open and unavailable entries, ob1_upstream_json)}; refusals as values {ok: false, error, thought_id, ...}: THOUGHT_NOT_FOUND and FORGOTTEN (forgotten_at), asked first, then BAD_ENTRIES (reason), UPSTREAM_NOT_FOUND (upstreams: each ref of an entry to add whose thought is not there, with forgotten). Migration 190.';

-- ---------------------------------------------------------------------------
-- record_import_upstream — the brain's own import entry, one per source
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_import_upstream(p_thought_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_when   timestamptz;
  v_ref    text;
  v_hash   text;
  v_name   text;
  v_agent  uuid;
  v_wkind  text;
  v_scope  text;
  v_closed int := 0;
  v_away   int := 0;
  v_added  int := 0;
BEGIN
  v_name := NULLIF(btrim(COALESCE(ob1_current_actor()->>'name', '')), '');
  IF v_name IS NOT NULL THEN
    SELECT m.name, m.agent_id, m.kind, m.scope INTO v_name, v_agent, v_wkind, v_scope
      FROM ob1_actor_maker(NULL, 'record_import_upstream') m;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:thought-upstreams:' || p_thought_id::text, 0));
  PERFORM 1 FROM thoughts t WHERE t.id = p_thought_id FOR KEY SHARE;
  IF NOT FOUND THEN
    SELECT max(f.forgotten_at) INTO v_when FROM thought_forgotten f WHERE f.thought_id = p_thought_id;
    IF v_when IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'FORGOTTEN', 'thought_id', p_thought_id, 'forgotten_at', v_when);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'THOUGHT_NOT_FOUND', 'thought_id', p_thought_id);
  END IF;
  SELECT s.system || ':' || s.identity, s.canonical_hash INTO v_ref, v_hash FROM thought_sources s WHERE s.thought_id = p_thought_id;
  -- ob1:upstreams-one-per-source — every open verified import entry on the
  -- thought that is not its source row now is closed `replaced`, whoever
  -- wrote it (the maintainer, 2026-12-30): the backfill's, another importer's.
  UPDATE thought_upstreams u
     SET closed_at = now(), close_reason = 'replaced', closed_by_name = v_name, closed_by_agent_id = v_agent
   WHERE u.thought_id = p_thought_id AND u.closed_at IS NULL AND ob1_upstream_brains(u)
     AND (v_ref IS NULL OR u.ref <> v_ref OR u.version IS DISTINCT FROM v_hash);
  GET DIAGNOSTICS v_closed = ROW_COUNT;
  IF v_ref IS NOT NULL THEN
    -- …and on any other thought that no longer holds this source (a take moved
    -- the identity here, review pass 2): one per source, across thoughts.
    UPDATE thought_upstreams u
       SET closed_at = now(), close_reason = 'replaced', closed_by_name = v_name, closed_by_agent_id = v_agent
     WHERE u.thought_id <> p_thought_id AND u.closed_at IS NULL AND ob1_upstream_brains(u) AND u.ref = v_ref
       AND NOT EXISTS (SELECT 1 FROM thought_sources s WHERE s.thought_id = u.thought_id AND s.system || ':' || s.identity = u.ref);
    GET DIAGNOSTICS v_away = ROW_COUNT;
    -- Written unless one of this source and hash stands open on this thought,
    -- or an operator closed one here (withdrawn, or marked unavailable): that
    -- stays so (the maintainer, 2026-12-30), as the backfill's re-apply leaves
    -- it. One this path replaced is no bar: a source back at an earlier hash
    -- (a revert, a take back) is written again (review pass 3).
    IF NOT EXISTS (SELECT 1 FROM thought_upstreams u
                    WHERE u.thought_id = p_thought_id AND ob1_upstream_brains(u) AND u.ref = v_ref AND u.version = v_hash
                      AND (u.closed_at IS NULL OR u.close_reason IN ('withdrawn', 'unavailable'))) THEN
      INSERT INTO thought_upstreams (thought_id, kind, ref, version, status, writer_name, writer_agent_id, writer_kind, writer_scope)
      VALUES (p_thought_id, 'import', v_ref, v_hash, 'verified', v_name, v_agent, v_wkind, v_scope);
      v_added := 1;
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'ok', true, 'thought_id', p_thought_id, 'unchanged', v_added = 0 AND v_closed = 0 AND v_away = 0,
    'added', v_added, 'closed', v_closed + v_away,
    -- kept: the open entry of this source and hash that stood before this call.
    'kept', CASE WHEN v_added = 0 AND EXISTS (SELECT 1 FROM thought_upstreams u
                                               WHERE u.thought_id = p_thought_id AND ob1_upstream_brains(u) AND u.closed_at IS NULL
                                                 AND u.ref = v_ref AND u.version = v_hash) THEN 1 ELSE 0 END,
    'entries', COALESCE((SELECT jsonb_agg(ob1_upstream_json(u) ORDER BY u.seq) FROM thought_upstreams u
                          WHERE u.thought_id = p_thought_id AND ob1_upstream_brains(u)
                            AND (u.closed_at IS NULL OR u.close_reason = 'unavailable')), '[]'::jsonb));
END;
$$;
COMMENT ON FUNCTION record_import_upstream(uuid) IS
  'The brain''s own import entry on a thought (SMD-3895 PR 2; the maintainer, 2026-12-29 and 2026-12-30), the one writer of verified but the backfill: from its thought_sources row, ref <system>:<identity> and version the canonical''s sha256, the writer ob1.actor''s. Closes `replaced` every open verified import on the thought that is not that row now, and on every other thought that no longer holds that source (a take), whoever wrote it; writes one unless one of that source and hash stands open on the thought or an operator closed one there (withdrawn, or marked unavailable), which stays so for that source at that hash on that thought: a new hash is a new entry, and so is a take of the source to another thought (the maintainer, 2026-12-30); one this path replaced is no bar, so a source back at an earlier hash (a revert, a take back) is written again. A thought with no source row has its own verified imports closed and none written (another thought''s of the same source close at that source''s next import on the thought holding it: the import path is always called where a source row was just recorded). The board sync and the importers call it after the source row (db/ingest-structure.ts). Answers in record_thought_upstreams'' shape, its refusals THOUGHT_NOT_FOUND and FORGOTTEN alone: kept is 1 where an open entry of that source and hash stood already, entries the thought''s verified imports open or unavailable. Migration 190.';

-- ---------------------------------------------------------------------------
-- withdraw_thought_upstream — one entry closed, withdrawn or unavailable
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION withdraw_thought_upstream(p_id uuid, p_reason text, p_actor jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_reason text := COALESCE(NULLIF(btrim(p_reason), ''), 'withdrawn');
  v_maker  record;
  v_row    thought_upstreams%ROWTYPE;
BEGIN
  IF v_reason NOT IN ('withdrawn', 'unavailable') THEN
    RAISE EXCEPTION USING MESSAGE = format('withdraw_thought_upstream: the reason is withdrawn or unavailable, not %L', left(p_reason, 40)),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_maker FROM ob1_actor_maker(p_actor, 'withdraw_thought_upstream');
  SELECT u.* INTO v_row FROM thought_upstreams u WHERE u.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_FOUND', 'entry', NULL);
  END IF;
  -- An operator key closes any entry; any other key its own (ob1_upstream_mine,
  -- as its set is read), never the brain's own verified imports (the
  -- maintainer, 2026-12-30).
  IF v_maker.kind IS DISTINCT FROM 'operator' AND (ob1_upstream_brains(v_row) OR NOT ob1_upstream_mine(v_row, v_maker.name, v_maker.agent_id)) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_YOURS', 'entry', ob1_upstream_json(v_row));
  END IF;
  IF v_row.closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'nothing_to_withdraw', 'code', NULL, 'entry', ob1_upstream_json(v_row));
  END IF;
  UPDATE thought_upstreams u
     SET closed_at = now(), close_reason = v_reason, closed_by_name = v_maker.name, closed_by_agent_id = v_maker.agent_id
   WHERE u.id = p_id
  RETURNING u.* INTO v_row;
  RETURN jsonb_build_object('outcome', 'withdrawn', 'code', NULL, 'entry', ob1_upstream_json(v_row));
END;
$$;
COMMENT ON FUNCTION withdraw_thought_upstream(uuid, text, jsonb) IS
  'Closes one upstream entry (SMD-3895 PR 2): p_reason withdrawn (the default) or unavailable (the source cannot be reached; the entry stays among the thought''s upstreams, marked), any other raising 22023. p_actor is the caller''s envelope (117''s ob1_actor_maker: one naming nobody raises 42501). An operator key closes any entry, any other key its own but never the brain''s own verified imports (refused NOT_YOURS). {outcome: withdrawn | nothing_to_withdraw (closed already) | refused, code (NOT_FOUND, NOT_YOURS), entry (ob1_upstream_json)}. Migration 190.';

-- ---------------------------------------------------------------------------
-- thought_upstreams — a thought's entries, read
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_upstreams(p_thought_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'thought_id', p_thought_id,
    'found', EXISTS (SELECT 1 FROM thoughts t WHERE t.id = p_thought_id),
    'forgotten_at', (SELECT max(f.forgotten_at) FROM thought_forgotten f WHERE f.thought_id = p_thought_id),
    'entries', COALESCE((SELECT jsonb_agg(ob1_upstream_json(u) ORDER BY u.seq) FROM thought_upstreams u
                          WHERE u.thought_id = p_thought_id AND (u.closed_at IS NULL OR u.close_reason = 'unavailable')), '[]'::jsonb),
    'history', COALESCE((SELECT jsonb_agg(ob1_upstream_json(h) ORDER BY h.seq DESC)
                           FROM (SELECT u.* FROM thought_upstreams u
                                  WHERE u.thought_id = p_thought_id AND u.close_reason IN ('replaced', 'withdrawn')
                                  ORDER BY u.seq DESC LIMIT 100) h), '[]'::jsonb),
    'more', GREATEST((SELECT count(*) FROM thought_upstreams u
                       WHERE u.thought_id = p_thought_id AND u.close_reason IN ('replaced', 'withdrawn')) - 100, 0))
$$;
COMMENT ON FUNCTION thought_upstreams(uuid) IS
  'A thought''s upstream entries (SMD-3895 PR 2): {thought_id, found (the thought stands), forgotten_at (139''s ledger, else null), entries (the open ones and those closed unavailable, in the order written, each ob1_upstream_json with its mark), history (the newest 100 closed replaced or withdrawn, newest first), more (how many older are left out)}. A deleted thought''s entries went with it. Migration 190.';

-- ---------------------------------------------------------------------------
-- The backfill: a verified import entry for each source row without one
-- ---------------------------------------------------------------------------
-- ob1:upstreams-backfill — WHAT 5 above (the maintainer, 2026-12-29), stamped
-- as the migration's: a name and no agent, kind or scope.
INSERT INTO thought_upstreams (thought_id, kind, ref, version, status, writer_name)
SELECT s.thought_id, 'import', s.system || ':' || s.identity, s.canonical_hash, 'verified', 'migration 190'
  FROM thought_sources s
 -- A verified entry of that source and hash standing open, or one an
 -- operator closed: a re-apply re-creates none an operator withdrew or marked
 -- unavailable (review pass 1), and writes one the import path replaced, its
 -- source back at that hash (review pass 3), as record_import_upstream does.
 WHERE NOT EXISTS (SELECT 1 FROM thought_upstreams u
                    WHERE u.thought_id = s.thought_id AND u.kind = 'import' AND u.status = 'verified'
                      AND u.ref = s.system || ':' || s.identity AND u.version = s.canonical_hash
                      AND (u.closed_at IS NULL OR u.close_reason IN ('withdrawn', 'unavailable')))
 ORDER BY s.thought_id;
