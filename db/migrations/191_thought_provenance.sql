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
--        text_changed_since, true when a later event changed the text, so
--        the word may describe an earlier text (2026-12-30); null where no
--        event declared one;
--      * upstreams: its open upstream entries and those closed unavailable,
--        in the order written, marked (190's ob1_upstream_json), the first
--        20, and more_upstreams counting the rest.
--      The server calls it in the same statement as support_of (its
--      entries' sources) and thought_impact (its page's thought rows), so
--      each answer and its provenance read one snapshot, and neither body is
--      carried. A role that cannot read thought_upstreams gets upstreams null
--      for each thought and upstreams_read false, not a refusal: the reads
--      it sits beside answered without it before 191.
--   2. ob1_thought_acquisition(p_ids): the acquisition part, read from
--      thought_audit as the function's owner. The support group, which reads
--      support_of, holds nothing on the audit log; this gives the word, the
--      time and the flag alone.
--   3. ob1_upstream_forgotten_ref(p_ref): whether an import ref
--      (`<system>:<identity>`) names a source a forget recorded (139's ledger
--      keeps its system and identity_sha256) that no thought_sources row
--      holds again. db/backup.ts leaves such rows out of its export
--      (2026-12-30): a forgotten source's identity survives in plain text on
--      other thoughts' import entries (SMD-5766), and the backup does not
--      carry it further. Read as the owner, so a role with SELECT on the
--      exported tables alone can run the backup.
--
-- NOT HERE
--   Removing those rows from the brain itself, and forget_thought naming
--   the thoughts copied from a forgotten one (SMD-5766). A restore: the
--   backup writes JSON files, and loading them back is not one (its header).
--
-- SAFETY
--   Three new functions; no table, row or grant changes. ob1_thought_acquisition
--   and ob1_upstream_forgotten_ref are SECURITY DEFINER, their search_path
--   pinned with pg_temp last, and give words, times and booleans alone, so
--   PUBLIC keeps EXECUTE, as 181's ob1_forget_stripped does.
--   thought_provenance is SECURITY INVOKER, as every core read. MINOR under
--   MAINTAINING.md's versioning: a read's answer gains a field. Re-applied:
--   each function replaced as it was. test-schema [173].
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
-- ob1_thought_acquisition — the newest declared acquisition, as the owner
-- ---------------------------------------------------------------------------
-- ob1:provenance-acquisition (WHAT 1, the maintainer, 2026-12-30) — the
-- newest event of the thought's that declared an acquisition, by seq; a
-- redacted event (139's forget) left out. text_changed_since: an update event
-- after it whose diff names content (055's diff rule). Only standing
-- thoughts: a deleted one's events outlive it (008), and a reader of its
-- support already sees it gone.
CREATE OR REPLACE FUNCTION ob1_thought_acquisition(p_ids uuid[])
RETURNS TABLE (thought_id uuid, acquisition text, declared_at timestamptz, text_changed_since boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT d.thought_id, d.acquisition, d.created_at,
         EXISTS (SELECT 1 FROM thought_audit c
                  WHERE c.thought_id = d.thought_id AND c.seq > d.seq
                    AND c.action = 'update' AND c.diff ? 'content')
    FROM (SELECT DISTINCT ON (a.thought_id) a.thought_id, a.acquisition, a.created_at, a.seq
            FROM thought_audit a
           WHERE a.thought_id = ANY (p_ids)
             AND a.acquisition IS NOT NULL
             AND a.redacted_at IS NULL
             AND EXISTS (SELECT 1 FROM thoughts t WHERE t.id = a.thought_id)
           ORDER BY a.thought_id, a.seq DESC) d
$$;

-- ---------------------------------------------------------------------------
-- ob1_upstream_forgotten_ref — an import ref naming a forgotten source
-- ---------------------------------------------------------------------------
-- ob1:upstreams-forgotten-ref (WHAT 3, the maintainer, 2026-12-30) — 139
-- writes a forget's source as {system, identity_sha256}; the ref is
-- `<system>:<identity>`, so the system is matched as the ref's prefix up to
-- its colon and the rest hashed as 139 hashes it. A source a thought_sources
-- row holds again is the brain's once more ("until a row stands there
-- again", 139), and not left out. NULL or a ref with no colon: false.
CREATE OR REPLACE FUNCTION ob1_upstream_forgotten_ref(p_ref text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT COALESCE(
    EXISTS (SELECT 1 FROM thought_forgotten f
             WHERE jsonb_typeof(f.evidence->'source') = 'object'
               AND left(p_ref, length(f.evidence->'source'->>'system') + 1) = (f.evidence->'source'->>'system') || ':'
               AND f.evidence->'source'->>'identity_sha256'
                   = encode(sha256(convert_to(substr(p_ref, length(f.evidence->'source'->>'system') + 2), 'UTF8')), 'hex'))
    AND NOT EXISTS (SELECT 1 FROM thought_sources s WHERE s.system || ':' || s.identity = p_ref),
    false)
$$;

DO $path$
DECLARE
  v_path text;
BEGIN
  SELECT string_agg(quote_ident(s), ', ' ORDER BY o) INTO v_path
    FROM unnest(current_schemas(false)) WITH ORDINALITY u(s, o);
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'migration 191: the search_path names no schema, so its definer functions could not be pinned';
  END IF;
  EXECUTE format('ALTER FUNCTION ob1_thought_acquisition(uuid[]) SET search_path = %s, pg_temp', v_path);
  EXECUTE format('ALTER FUNCTION ob1_upstream_forgotten_ref(text) SET search_path = %s, pg_temp', v_path);
END
$path$;

COMMENT ON FUNCTION ob1_thought_acquisition(uuid[]) IS
  'Each standing thought''s acquisition among p_ids (SMD-3895 PR 3): the one on its newest audit event (by seq) that declared one, redacted events left out, with that event''s created_at (declared_at) and text_changed_since (an update event after it whose diff names content: the word may describe an earlier text; the maintainer, 2026-12-30). No row for a thought that declared none or is not standing. SECURITY DEFINER, its search_path pinned with pg_temp last, so thought_provenance reads the audit log through it with no privilege of its own there; EXECUTE PUBLIC''s: it gives words, times and booleans alone. STABLE. Migration 191.';

COMMENT ON FUNCTION ob1_upstream_forgotten_ref(text) IS
  'Whether an import ref (<system>:<identity>) names a source a forget recorded (139''s thought_forgotten.evidence->source: its system, and identity_sha256 the hash of the rest of the ref) that no thought_sources row holds again (SMD-3895 PR 3). db/backup.ts leaves such import entries out of its export (the maintainer, 2026-12-30; SMD-5766 removes them from the brain). False for NULL or a ref naming no forgotten source. SECURITY DEFINER, its search_path pinned with pg_temp last, so a role with SELECT on the exported tables alone can run the backup; EXECUTE PUBLIC''s: it gives a boolean alone. STABLE. Migration 191.';

-- ---------------------------------------------------------------------------
-- thought_provenance — each thought's acquisition and upstream entries
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_provenance(p_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_ids  uuid[];
  v_read boolean := has_table_privilege('thought_upstreams', 'SELECT');
  v_ups  jsonb := '{}'::jsonb;
BEGIN
  SELECT COALESCE(array_agg(DISTINCT t.id), '{}'::uuid[]) INTO v_ids
    FROM thoughts t WHERE t.id = ANY (COALESCE(p_ids, '{}'::uuid[]));
  -- ob1:provenance-bounded — a support record names at most 200 sources
  -- (173) and an impact page at most 500 rows (177): more than 1000 ids is
  -- no caller of this brain's.
  IF cardinality(v_ids) > 1000 THEN
    RAISE EXCEPTION 'thought_provenance reads at most 1000 thoughts; % were asked', cardinality(v_ids) USING ERRCODE = '22023';
  END IF;
  -- ob1:provenance-upstreams-unread — a role without SELECT on
  -- thought_upstreams reads no entries, and the statement naming the table is
  -- not run for it, so the reads beside this one still answer.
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
    'thoughts', COALESCE((
      SELECT jsonb_object_agg(i.id::text, jsonb_build_object(
               'acquisition', CASE WHEN a.thought_id IS NULL THEN NULL
                                   ELSE jsonb_build_object('word', a.acquisition, 'declared_at', a.declared_at, 'text_changed_since', a.text_changed_since) END,
               'upstreams', CASE WHEN v_read THEN COALESCE(v_ups->i.id::text->'upstreams', '[]'::jsonb) END,
               'more_upstreams', CASE WHEN v_read THEN COALESCE((v_ups->i.id::text->>'more')::int, 0) END))
        FROM unnest(v_ids) i(id)
        LEFT JOIN ob1_thought_acquisition(v_ids) a ON a.thought_id = i.id), '{}'::jsonb));
END;
$$;

COMMENT ON FUNCTION thought_provenance(uuid[]) IS
  'How each standing thought among p_ids was obtained and where its content came from (SMD-3895 PR 3): {upstreams_read (the caller can read thought_upstreams), thoughts: {<id>: {acquisition ({word, declared_at, text_changed_since}, ob1_thought_acquisition''s; null where no event declared one), upstreams (its open entries and those closed unavailable, in the order written, the first 20, each ob1_upstream_json with its mark; null when upstreams_read is false), more_upstreams (how many past the 20; null likewise)}}}. An id that is no standing thought has no key. More than 1000 standing thoughts asked raises 22023. The server reads it in the statement that reads support_of (its entries'' sources) or thought_impact (its page''s thought rows), one snapshot for both. SECURITY INVOKER; STABLE. Migration 191.';
