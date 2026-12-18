-- =============================================================================
-- Migration 173: support records for derived thoughts — a `support` facet
--                that names the thoughts one rests on, each at the version
--                read, how each bears on it and which sets of them suffice;
--                its writer, its standing read, a compatibility view over
--                derived_from and an indexed reverse lookup (SMD-3896 PR 1)
-- =============================================================================
--
-- WHY
--   What a thought rests on is recorded three ways, and none says how a source
--   supports it. derived_from (025) is a flat list of ids: no relation, no
--   version, every source equal. A citation (042) is one statement and one
--   source, and nothing writes one. A lineage row (061) is for a mechanical
--   artifact, every input required. So a summary of two independent reports
--   cannot say that either one suffices, and losing one source reads as
--   losing the conclusion. Nor is coverage stated: a thought with no
--   derived_from may be first-hand, or may have sources no one recorded.
--   Stable, read-only, 2026-12-17: 412 of 5,660 thoughts carry derived_from,
--   naming 1,349 source ids, at most 42 on one thought; none names a deleted
--   thought or itself; no citation facet exists.
--
-- WHAT (the maintainer's decisions, 2026-12-17 and 2026-12-18; docs/support-records.md)
--   1. A sixth facet kind, `support`, on thought_facets: one ACTIVE row per
--      thought holds the whole record. thought_facets_validate is 169's body
--      verbatim with the kind admitted and a branch for it (ob1:support-facet):
--      payload {entries: [{source_id, source_fingerprint, relation, set}]
--      (1 to 200), coverage, fingerprint, writer, recipe?}. relation is
--      supports | assumes | summarises | contradicts | derived_from; set is a
--      whole number 1..200, null for contradicts alone (a contradicting source
--      belongs to no sufficient set); a source at most once in a set; coverage
--      complete | unknown; fingerprint the supported thought's version the
--      record was written against; writer an object; recipe {model,
--      prompt_version} where a model wrote it. A source that is the thought
--      itself is refused by name (a self-reference). Source ids stored
--      lower-case, sets as whole numbers. Written standing, never edited: the
--      UPDATEs admitted are the close (valid_until), the replacement named on
--      the closed row (superseded_by, the support record standing on the same
--      thought) and the foreign key clearing that pointer when the record it
--      names is deleted.
--      Sources are not looked up by the validator: a row whose source is
--      deleted later is valid and reads as gone.
--   2. Two indexes. thought_facets_support_active_uniq: UNIQUE (thought_id)
--      for a standing support facet (no valid_until, no superseded_by) — one
--      record per thought. thought_facets_support_sources_idx: GIN
--      (payload->'entries' jsonb_path_ops) on support facets — the reverse
--      lookup's containment probe.
--   3. record_support(thought, record) — the writer. Refusals are values:
--      BAD_RECORD (a reason: the shape this writer reads, or the validator's
--      message, its check_violation caught), SELF_REFERENCE (by name, with the
--      id), THOUGHT_NOT_FOUND, FORGOTTEN (139's ledger), THOUGHT_MOVED (the
--      record's fingerprint, when given, is not the thought's now),
--      SOURCE_NOT_FOUND (every missing source, each with forgotten from the
--      ledger), SOURCE_MOVED (every source whose source_fingerprint, when
--      given, is not its fingerprint now), CONCURRENT_RECORD (a standing
--      record appeared beside this write's, LOCKS below: the unique index's
--      unique_violation, caught, answered as a value, not retried). An
--      omitted (or empty) fingerprint is stamped from the thought now, an
--      omitted (or empty) source_fingerprint from its source now. The writer
--      is stamped from the key (ob1.actor through 117's ob1_actor_maker:
--      name, agent id, kind, trust, scope; {} where no envelope names one),
--      never from the caller's payload. record_support is the one writer that
--      stamps it: the validator checks only that the writer is an object, so
--      a row a raw INSERT wrote carries whatever its writer said, as a
--      relation's judge_key does. The writer is as trustworthy as INSERT on
--      thought_facets. (Not stamped in the validator: a restore would
--      overwrite every writer with the restorer's.) A record equal to the
--      standing one (entries, coverage, fingerprint, recipe) writes nothing:
--      {ok, id, thought_id, unchanged: true, state, fallen,
--      thought_moved}; a source named twice in a set is BAD_RECORD before that
--      comparison, whether or not a record stands. Otherwise the old row is
--      closed (valid_until = now()), the new one inserted, and the old row's
--      superseded_by set to it, in that order, so the unique index holds at
--      every statement: {ok, id, replaced, thought_id, entries, sets, state,
--      fallen, thought_moved}, entries and sets counted from the row as stored
--      (a set sent 1.0 is set 1).
--      A source already superseded is accepted (the maintainer, 2026-12-17):
--      the record says what its writer used, and refusing it would block
--      recording that. The reply says so. Every success, the unchanged one
--      too, carries state, the record's as support_of reads it at once
--      (supported, unsupported or none), fallen, each source in a set that
--      falls at once ({source_id, source_state, superseded_by}: the successor
--      068's projection names, for a superseded source; a contradicting
--      source makes no set stand or fall, so it is never listed; a forgotten
--      or gone source never reaches it, since the write's KEY SHARE locks
--      keep every source standing through the write and a missing one is
--      SOURCE_NOT_FOUND, so it holds superseded sources alone), and
--      thought_moved, read through support_of, the one definition. The
--      thought is locked KEY SHARE, which a content edit does not wait on, so
--      an edit that commits while the write runs leaves the record naming the
--      version read first; thought_moved, read after, says so.
--   4. support_of(thought) — the standing read, one level deep: origin
--      (support, derived_from, none), coverage, thought_moved, each entry's
--      source_state (standing; moved, which still counts; superseded_here,
--      a thought on this thought's own supersedes chain (the one it
--      supersedes, that one's, and so on), which counts too, its content
--      living on in this thought; superseded by another, forgotten and gone,
--      which fall), each set's standing, and the state. The chain is walked
--      once a call, UNION and at most 100 steps deep: past the hundredth the
--      walk stops, and a source further back reads superseded, falling as it
--      would with no chain. A support record is judged:
--      supported (a set stands), unsupported (sets exist and none stands,
--      never first-hand), none (a record with no set). Nothing recorded reads
--      none. A thought known only through derived_from is listed, not judged
--      (the maintainer, 2026-12-18): state unknown, its entries each with its
--      source_state, sets []. derived_from declares no sets; read as one set
--      with every source required, 81 of stable's 412 such thoughts would
--      read unsupported on day one, most of them session notes whose
--      derived_from means consulted. A thought that is not a row reads NULL,
--      a forgotten one {forgotten: true}.
--   5. thought_support_entries — the compatibility view: every active support
--      record's entries, and for every thought with a derived_from and no
--      active record one row per id (each once), relation derived_from,
--      set_no null (no set declared), coverage unknown. No stored row
--      changes. An element naming the thought itself is left out here, in
--      support_of and in support_dependents: 032's update_thought admits one,
--      and read as support it would stand the thought on itself. So is an
--      element that is not a thought id, which a raw write can store (025's
--      CHECK holds the array, not its elements): each cast to uuid sits under
--      a CASE on the id's pattern, so no evaluation order the planner picks
--      makes a read throw. support_of decides origin after both are left
--      out: a derived_from with no element left reads origin none, as the
--      view holds no row for it.
--   6. support_dependents(source, limit) — what rests on a thought: active
--      support records naming it (the GIN index), and derived_from children
--      (025's idx_thoughts_derived_from) with no active record, set_no null.
--      025's find_derivatives and 063's derivation_descendants are untouched.
--      The derived_from side finds an id as stored lower-case, as every public
--      writer stores it (032's validate_derived_from, 025's rule); an upper-case
--      id a raw write stored is read by the view and support_of, which cast
--      it, but not found here.
--
-- LOCKS
--   record_support takes 042's order: the supersession advisory lock first,
--   then KEY SHARE on the thought and on its sources in id order (so a
--   concurrent delete of either is waited out, and answers as a value), then
--   the thought's standing support row FOR UPDATE, then its writes. The
--   advisory lock is one key for every writer, so two record_support calls on
--   one thought queue, and the second reads the first's record under READ
--   COMMITTED. A raw INSERT skips the lock; the unique index refuses its
--   second standing row, and record_support answers that as
--   CONCURRENT_RECORD rather than retrying. CONCURRENT_RECORD means a
--   standing record appeared beside this write's. At READ COMMITTED only a
--   raw writer's can. Above it the snapshot predates the lock wait: under
--   REPEATABLE READ the second of two record_support calls on a thought's
--   first record reads no standing row and answers CONCURRENT_RECORD, and on
--   a replacement raises serialization_failure (40001) from the FOR UPDATE
--   outside the block; under SERIALIZABLE it raises 40001 both ways.
--   Preflight fails a server whose default is REPEATABLE READ and warns at
--   SERIALIZABLE (its transaction isolation row, since 068).
--   Advisory lock and row locks are taken outside the block that catches the
--   validator: a caught exception's rollback would release them.
--
-- CYCLES
--   Allowed (the maintainer, 2026-12-17): A may rest on B and B on A. Every
--   reader is one level deep: support_of reads the sources' own rows and the
--   supersession projection, never the sources' support records, so it
--   cannot loop. SMD-2315 decides derived_from's cycles; this file does not.
--
-- NOT HERE
--   * The write argument on capture and update_thought, over MCP and REST,
--     and preflight's row for these functions: PR 2.
--   * The writers (summaries, consolidation proposals, page sections): PR 3.
--   * Validity's supported state read from these records: SMD-5471.
--   * Foreign sources (SMD-3272 is not built): every source is a local id.
--   * Trust through the records (SMD-1734) and SMD-3897's impact walk.
--   * forget_thought and support (SMD-5472). 139 leaves a support entry
--     naming a forgotten source (the entry is an id, not the text), read
--     forgotten, its set fallen; and forget's irreproducible[] does not list
--     the thoughts whose support records name it. But 139 strips a forgotten
--     id from other thoughts' derived_from, so through the compatibility
--     reading a forgotten source vanishes instead of being listed forgotten:
--     derived_from [A, B] with A forgotten lists B alone, and [X] with X
--     forgotten reads origin none. forget's irreproducible[] lists those
--     thoughts.
--
-- PRIVILEGES
--   The new `support` group (db/config.mjs ROLE_GRANTS): SELECT, INSERT and
--   UPDATE on thought_facets (the record written and replaced); SELECT on
--   ob1_superseded_by and thought_forgotten (the read's states) and on the
--   view; SELECT on subject_repo_settings, which 153 carries to every role
--   reading thought_facets. The functions are SECURITY INVOKER with PUBLIC's
--   EXECUTE, as every core function. Soft: the server first calls them in
--   PR 2, whose preflight row checks the group.
--
-- SAFETY
--   No table and no column added; no row written or rewritten (derived_from
--   reads through the view as it stands). One function replaced with its
--   signature (the validator, one kind more), three new functions, one view,
--   two partial indexes on thought_facets, and the comments on the table and
--   its payload and kind columns. MINOR under MAINTAINING.md's versioning.
--   test-schema [157].
--
-- Prerequisites
--   016 (content_fingerprint_of), 025 (derived_from and its GIN index), 042
--   (thought_facets, thought_facet_active), 068 (ob1_superseded_by), 117
--   (ob1_actor_maker), 139 (thought_forgotten), and 169's validator, which
--   this file carries, on 134's body, with what that body calls: 053
--   (thought_sources), 111 (subject_key_valid), 116 (ob1_priority_isolation)
--   and 134 (ob1_deliverable_payload, ob1_deliverable_lock). Each is refused
--   by name when missing. Applied by `bun db/migrate.ts`. Re-applied: the
--   indexes kept, the functions and the view replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(p.name, ', ' ORDER BY p.ord) INTO v_missing FROM (VALUES
      (1, '016 (content_fingerprint_of)', to_regprocedure('content_fingerprint_of(text)') IS NULL),
      (2, '025 (idx_thoughts_derived_from)', to_regclass('idx_thoughts_derived_from') IS NULL),
      (3, '042 (thought_facets)', to_regclass('thought_facets') IS NULL),
      (4, '042 (thought_facet_active)', to_regproc('thought_facet_active') IS NULL),
      (5, '068 (ob1_superseded_by)', to_regclass('ob1_superseded_by') IS NULL),
      (6, '117 (ob1_actor_maker)', to_regprocedure('ob1_actor_maker(jsonb, text)') IS NULL),
      (7, '139 (thought_forgotten)', to_regclass('thought_forgotten') IS NULL),
      -- What the carried validator calls (169's body): 053's table, 111's key rule, 116's isolation check and 134's
      -- deliverable projection and lock.
      (8, '053 (thought_sources)', to_regclass('thought_sources') IS NULL),
      (9, '111 (subject_key_valid)', to_regprocedure('subject_key_valid(text)') IS NULL),
      (10, '116 (ob1_priority_isolation)', to_regprocedure('ob1_priority_isolation(text)') IS NULL),
      (11, '134 (ob1_deliverable_payload)', to_regprocedure('ob1_deliverable_payload(uuid)') IS NULL),
      (12, '134 (ob1_deliverable_lock)', to_regprocedure('ob1_deliverable_lock(uuid)') IS NULL)
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 173 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. thought_facets_validate — 169's body, admitting support
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_facets_validate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source   text;
  v_deleted  text;
  v_text     text;
  v_stance   text;
  v_relation text;
  v_system   text;
  v_target   text;
  v_conf     jsonb;
  v_key      text;
  v_by       text;
  v_want     jsonb;
  v_entries  jsonb;
  v_e        jsonb;
  v_i        bigint;
  v_set      jsonb;
  v_seen     text[];
BEGIN
  IF jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('thought_facets.payload must be a JSON object, got %s', COALESCE(jsonb_typeof(NEW.payload), 'null'));
  END IF;
  -- 084: a facet keeps its kind. An UPDATE turning a link into a citation
  -- was admitted by the citation branch, so a role holding the capture
  -- group's UPDATE could forge a citation of any thought and have its delete
  -- refused (CITED); the same for a link or a relation made from another
  -- kind. No writer changes a kind (SMD-1873 PR 2 review pass 2).
  IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a facet keeps its kind: a %s is not turned into a %s; write a new facet', OLD.kind, NEW.kind);
  END IF;
  IF NEW.kind IS DISTINCT FROM 'citation' AND NEW.kind IS DISTINCT FROM 'link' AND NEW.kind IS DISTINCT FROM 'relation'
     AND NEW.kind IS DISTINCT FROM 'subject' AND NEW.kind IS DISTINCT FROM 'deliverable' AND NEW.kind IS DISTINCT FROM 'support' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('thought_facets.kind %L is not a registered facet kind', NEW.kind),
      HINT = 'The registered kinds are: citation (migration 042), link (migration 053), relation (migration 084), subject (migration 111), deliverable (migration 134), support (migration 173). A new kind is registered by a migration that extends thought_facets_validate.';
  END IF;

  IF NEW.kind = 'support' THEN
    -- ob1:support-facet (173)
    -- A thought's support record (SMD-3896): the thoughts it rests on, how each
    -- bears on it, and which sets of them suffice. One stands per thought
    -- (thought_facets_support_active_uniq), and it is never edited: a new
    -- record replaces it through record_support, which closes the old row,
    -- writes the new one and names it on the old. So the UPDATEs admitted are
    -- those steps' and the foreign key's: the close (valid_until set, not in
    -- the future, on a standing row), the replacement named (superseded_by set,
    -- on a row already closed, to the support record standing on the same
    -- thought: record_support closes, inserts, then names), and superseded_by
    -- cleared when the row it names is deleted (its ON DELETE SET NULL). Every
    -- other column, the payload above all, stays as written. The sources are
    -- not looked up here: record_support refuses a missing one as a value, and
    -- a source deleted later leaves the row valid, read as gone (support_of).
    -- The writer is checked only for being an object: record_support stamps it
    -- from the key, and a raw INSERT carries whatever its writer said, as a
    -- relation's judge_key does — as trustworthy as INSERT on thought_facets.
    -- It is not stamped here: a restore would overwrite every writer with the
    -- restorer's.
    IF TG_OP = 'UPDATE' THEN
      IF NEW.id = OLD.id AND NEW.thought_id = OLD.thought_id AND NEW.payload = OLD.payload AND NEW.created_at = OLD.created_at THEN
        IF OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.valid_until <= now()
           AND NEW.superseded_by IS NOT DISTINCT FROM OLD.superseded_by THEN
          RETURN NEW;
        END IF;
        IF NEW.valid_until IS NOT DISTINCT FROM OLD.valid_until AND OLD.valid_until IS NOT NULL
           AND OLD.superseded_by IS NULL AND NEW.superseded_by IS NOT NULL
           AND EXISTS (SELECT 1 FROM thought_facets x WHERE x.id = NEW.superseded_by AND x.kind = 'support' AND x.thought_id = NEW.thought_id
                                                        AND x.valid_until IS NULL AND x.superseded_by IS NULL) THEN
          RETURN NEW;
        END IF;
        IF NEW.valid_until IS NOT DISTINCT FROM OLD.valid_until AND OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS NULL
           AND NOT EXISTS (SELECT 1 FROM thought_facets x WHERE x.id = OLD.superseded_by) THEN
          RETURN NEW;
        END IF;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a support record is never edited: the updates it takes are its close (valid_until set, not in the future, on a standing record), the record that replaces it named once it is closed (superseded_by, the support record standing on the same thought) and the foreign key clearing that pointer when the record it names is deleted, every other column as it was',
        HINT = 'record_support replaces a thought''s support record: it closes the old row, writes a new one and names it on the old.';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a support record is written standing: valid_until and superseded_by are set only when a later record replaces it';
    END IF;
    SELECT string_agg(k, ', ' ORDER BY k) INTO v_key
      FROM jsonb_object_keys(NEW.payload) k WHERE k NOT IN ('entries', 'coverage', 'fingerprint', 'writer', 'recipe');
    IF v_key IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a support record holds entries, coverage, fingerprint, writer and recipe alone, got %s', left(v_key, 120));
    END IF;
    v_entries := NEW.payload->'entries';
    IF jsonb_typeof(v_entries) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a support record''s entries are an array of 1 to 200 sources, got %s', COALESCE(jsonb_typeof(v_entries), 'none'));
    END IF;
    IF jsonb_array_length(v_entries) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a support record''s entries are an array of 1 to 200 sources, got %s', jsonb_array_length(v_entries));
    END IF;
    v_seen := '{}';
    FOR v_e, v_i IN SELECT x.value, x.ordinality FROM jsonb_array_elements(v_entries) WITH ORDINALITY x LOOP
      IF jsonb_typeof(v_e) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s must be an object with exactly source_id, source_fingerprint, relation and set, got a %s', v_i, jsonb_typeof(v_e));
      END IF;
      IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_e) k) IS DISTINCT FROM ARRAY['relation', 'set', 'source_fingerprint', 'source_id'] THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s must be an object with exactly source_id, source_fingerprint, relation and set, got %s', v_i,
                           left((SELECT string_agg(k, ', ' ORDER BY k) FROM jsonb_object_keys(v_e) k), 120));
      END IF;
      v_source := v_e->>'source_id';
      IF jsonb_typeof(v_e->'source_id') IS DISTINCT FROM 'string'
         OR v_source !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s names its source by a thought id, got %L', v_i, left(v_e->>'source_id', 60));
      END IF;
      IF v_source::uuid = NEW.thought_id THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record does not name its own thought as a source: entry %s is a self-reference (%s)', v_i, NEW.thought_id);
      END IF;
      IF jsonb_typeof(v_e->'source_fingerprint') IS DISTINCT FROM 'string' OR btrim(v_e->>'source_fingerprint') = '' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s names the source''s version it read: source_fingerprint, a non-empty string', v_i);
      END IF;
      v_relation := v_e->>'relation';
      IF jsonb_typeof(v_e->'relation') IS DISTINCT FROM 'string'
         OR v_relation NOT IN ('supports', 'assumes', 'summarises', 'contradicts', 'derived_from') THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s has relation supports, assumes, summarises, contradicts or derived_from, got %L', v_i, left(v_e->>'relation', 40));
      END IF;
      v_set := v_e->'set';
      IF v_relation = 'contradicts' THEN
        IF jsonb_typeof(v_set) IS DISTINCT FROM 'null' THEN
          RAISE EXCEPTION USING ERRCODE = 'check_violation',
            MESSAGE = format('a contradicting source belongs to no set: entry %s''s set must be null, got %s', v_i, left(v_set::text, 40));
        END IF;
      ELSIF jsonb_typeof(v_set) IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s belongs to a set: a whole number from 1 to 200 (null for contradicts alone), got %s', v_i, left(COALESCE(v_set::text, 'none'), 40));
      ELSIF (v_set)::numeric <> trunc((v_set)::numeric) OR (v_set)::numeric NOT BETWEEN 1 AND 200 THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a support record''s entry %s belongs to a set: a whole number from 1 to 200 (null for contradicts alone), got %s', v_i, left(v_set::text, 40));
      END IF;
      v_key := lower(v_source) || '/' || CASE WHEN jsonb_typeof(v_set) = 'number' THEN ((v_set)::numeric)::int::text ELSE 'none' END;
      IF v_key = ANY (v_seen) THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a source is named once in a set: entry %s names %s again in %s', v_i, lower(v_source),
                           CASE WHEN jsonb_typeof(v_set) = 'number' THEN 'set ' || ((v_set)::numeric)::int::text ELSE 'no set' END);
      END IF;
      v_seen := v_seen || v_key;
    END LOOP;
    IF jsonb_typeof(NEW.payload->'coverage') IS DISTINCT FROM 'string' OR NEW.payload->>'coverage' NOT IN ('complete', 'unknown') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a support record''s coverage is complete (these are all its sources) or unknown, got %L', left(NEW.payload->>'coverage', 40));
    END IF;
    IF jsonb_typeof(NEW.payload->'fingerprint') IS DISTINCT FROM 'string' OR btrim(NEW.payload->>'fingerprint') = '' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a support record names the version of its thought it was written against: fingerprint, a non-empty string';
    END IF;
    IF jsonb_typeof(NEW.payload->'writer') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a support record names its writer: writer, an object (record_support stamps it from the key)';
    END IF;
    IF NEW.payload ? 'recipe' THEN
      -- Nested: jsonb_object_keys raises on a scalar, so the keys are read only of an object.
      IF jsonb_typeof(NEW.payload->'recipe') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a support record''s recipe, where a model wrote it, is exactly {model, prompt_version}, both non-empty strings';
      END IF;
      IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.payload->'recipe') k) IS DISTINCT FROM ARRAY['model', 'prompt_version']
         OR jsonb_typeof(NEW.payload #> '{recipe,model}') IS DISTINCT FROM 'string' OR btrim(NEW.payload #>> '{recipe,model}') = ''
         OR jsonb_typeof(NEW.payload #> '{recipe,prompt_version}') IS DISTINCT FROM 'string' OR btrim(NEW.payload #>> '{recipe,prompt_version}') = '' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a support record''s recipe, where a model wrote it, is exactly {model, prompt_version}, both non-empty strings';
      END IF;
    END IF;
    -- Stored canonical: each source id lower-case, so a containment probe
    -- (support_dependents, the GIN index) finds every spelling, and each set a
    -- whole number as JSON (1.0 is stored 1).
    NEW.payload := jsonb_set(NEW.payload, '{entries}', (
      SELECT jsonb_agg(x.value || jsonb_build_object('source_id', lower(x.value->>'source_id'),
                                                     'set', CASE WHEN jsonb_typeof(x.value->'set') = 'number' THEN to_jsonb(((x.value->'set')::numeric)::int) ELSE 'null'::jsonb END)
                       ORDER BY x.ordinality)
        FROM jsonb_array_elements(v_entries) WITH ORDINALITY x));
    RETURN NEW;
  END IF;

  IF NEW.kind = 'deliverable' THEN
    -- ob1:deliverable-facet-is-the-projection (134)
    -- A deliverable (SMD-1715) is its events: the facet is admitted only as
    -- their projection of the newest one, so a status moves by an event
    -- (verify_deliverable), whose trigger checks the move, and never by an
    -- UPDATE of the facet, forbidden or allowed. Under the deliverable's lock,
    -- so the newest event read is the one a writer in flight leaves, and READ
    -- COMMITTED alone, so that read is not an older snapshot's (review pass 1).
    PERFORM ob1_priority_isolation('a deliverable facet');
    PERFORM ob1_deliverable_lock(NEW.thought_id);
    IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.thought_id IS DISTINCT FROM OLD.thought_id
                             OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a deliverable facet stays on its thought: its id, thought and created_at are as written';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a deliverable facet stands while its thought does: valid_until and superseded_by stay unset';
    END IF;
    v_want := ob1_deliverable_payload(NEW.thought_id);
    IF v_want IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('thought %s has no deliverable events: a deliverable is recorded by record_deliverable, and its facet is their projection', NEW.thought_id);
    END IF;
    IF NEW.payload IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a deliverable facet is the projection of its events: thought %s stands %s as of event %s, and this row says %s. A status moves by a new event (verify_deliverable), whose trigger allows only unverified -> verified, unverified -> corrected, verified -> corrected and corrected -> verified',
                         NEW.thought_id, v_want->>'status', v_want->>'seq', COALESCE(left(NEW.payload->>'status', 40), 'no status')),
        HINT = 'ob1_rebuild_deliverable_projection() makes every deliverable facet current from its events.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.kind = 'subject' THEN
    -- ob1:subject-facet (111)
    -- A thought's own subject (SMD-3306), written once and only ever closed,
    -- as a relation is: the one UPDATE is the close — record_thought_subject
    -- setting valid_until with every other column as it was. A rewrite would
    -- leave its lineage naming what it no longer says.
    IF TG_OP = 'UPDATE' THEN
      IF NEW.id = OLD.id AND NEW.thought_id = OLD.thought_id AND NEW.payload = OLD.payload
         AND NEW.superseded_by IS NOT DISTINCT FROM OLD.superseded_by AND NEW.created_at = OLD.created_at
         AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.valid_until <= now() THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject is written once and only closed: the one update it takes sets valid_until, not in the future, on a standing subject, every other column as it was',
        HINT = 'record_thought_subject replaces a subject (the old one closed, a new one written); write a new row rather than edit one.';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject is written standing: valid_until and superseded_by are set only by its close';
    END IF;
    v_key := NEW.payload->>'key';
    v_by  := NEW.payload->>'by';
    IF jsonb_typeof(NEW.payload->'key') IS DISTINCT FROM 'string' OR NOT subject_key_valid(v_key) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a subject''s key is ticket:<ID>, pr:<number>, version:<v1.2.3> or phrase:<lower-case words>, got %L', left(v_key, 80));
    END IF;
    IF v_by IS NULL OR v_by NOT IN ('metadata', 'first_line', 'model') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a subject says how it was found: by is metadata, first_line or model, got %L', v_by);
    END IF;
    IF jsonb_typeof(NEW.payload->'judge_key') IS DISTINCT FROM 'string' OR btrim(NEW.payload->>'judge_key') = '' OR length(NEW.payload->>'judge_key') > 200 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a subject names the pass that found it: judge_key, a non-empty string of at most 200 characters';
    END IF;
    -- Origin is the validator's word, not the writer's: a pass derived it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', 'derived');
    RETURN NEW;
  END IF;

  IF NEW.kind = 'relation' THEN
    -- ob1:relation-facet (084; distinct since 102)
    -- A relation is written once and only ever closed. The one UPDATE is the
    -- close — record_thought_relation, or the target's delete, setting
    -- valid_until with every other column as it was — and it is not re-judged:
    -- the target may be gone by then. Any other UPDATE of a relation, or one
    -- turning another kind into a relation, is refused: a rewrite would leave
    -- its lineage naming what it no longer says, and a re-open could stand an
    -- edge on a deleted thought (SMD-1873 PR 2 review pass 1).
    IF TG_OP = 'UPDATE' THEN
      -- The close sets valid_until to a time not in the future: a future one
      -- would leave the row off the one-standing index while
      -- thought_facet_active still counted it active (review pass 2).
      IF NEW.id = OLD.id AND NEW.thought_id = OLD.thought_id AND NEW.payload = OLD.payload
         AND NEW.superseded_by IS NOT DISTINCT FROM OLD.superseded_by AND NEW.created_at = OLD.created_at
         AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL AND NEW.valid_until <= now() THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation is written once and only closed: the one update it takes sets valid_until, not in the future, on a standing relation, every other column as it was',
        HINT = 'record_thought_relation replaces a relation (the old one closed, a new one written); write a new row rather than edit one.';
    END IF;
    IF NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation is written standing: valid_until and superseded_by are set only by its close';
    END IF;
    v_relation := NEW.payload->>'relation';
    v_target   := NEW.payload->>'target';
    v_conf     := NEW.payload->'confidence';
    IF v_relation IS NULL OR v_relation NOT IN ('related', 'evolves', 'duplicate', 'distinct') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s relation must be related, evolves, duplicate or distinct, got %L', v_relation);
    END IF;
    IF jsonb_typeof(NEW.payload->'target') IS DISTINCT FROM 'string'
       OR v_target !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s target must be a thought id, got %L', left(v_target, 60));
    END IF;
    IF v_target::uuid = NEW.thought_id THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a thought is not related to itself';
    END IF;
    IF jsonb_typeof(NEW.payload->'judge_key') IS DISTINCT FROM 'string' OR btrim(NEW.payload->>'judge_key') = '' OR length(NEW.payload->>'judge_key') > 200 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a relation names the pass that judged it: judge_key, a non-empty string of at most 200 characters';
    END IF;
    -- ob1:thread-edge (120)
    -- A relation naming a subject key is a thread's edge (SMD-3306 PR 7a-1), written by
    -- thread_relink: the next thought on the key's thread goes on from the one before it, so
    -- evolves, under the threads' judge key, thread:<version>, with no confidence — its order is
    -- the subjects' order, not a judgement. Any other relation is the judge's: no key, and no
    -- thread's judge key. The validator, not the writer, says which (its origin below).
    IF NEW.payload ? 'key' THEN
      v_key := NEW.payload->>'key';
      IF jsonb_typeof(NEW.payload->'key') IS DISTINCT FROM 'string' OR NOT subject_key_valid(v_key) THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge names its thread by a subject key, ticket:<ID>, pr:<number>, version:<v1.2.3> or phrase:<lower-case words>, got %L', left(v_key, 80));
      END IF;
      IF v_relation IS DISTINCT FROM 'evolves' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge is evolves, the next thought on the thread going on from the one before it, got %L', v_relation);
      END IF;
      IF NEW.payload->>'judge_key' NOT LIKE 'thread:%' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = format('a thread''s edge names the threads'' version as its judge key, thread:<version>, got %L', left(NEW.payload->>'judge_key', 80));
      END IF;
      IF v_conf IS NOT NULL AND jsonb_typeof(v_conf) <> 'null' THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a thread''s edge carries no confidence: its order is the subjects'' order, not a judgement';
      END IF;
    ELSIF NEW.payload->>'judge_key' LIKE 'thread:%' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a judge key thread:<version> is a thread''s edge''s, which names the subject key of its thread';
    END IF;
    IF v_conf IS NOT NULL AND jsonb_typeof(v_conf) <> 'null'
       AND (jsonb_typeof(v_conf) <> 'number' OR (v_conf)::numeric < 0 OR (v_conf)::numeric > 1) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s confidence is a number from 0 to 1, got %s', left(v_conf::text, 40));
    END IF;
    IF v_target IS DISTINCT FROM (v_target::uuid)::text THEN
      NEW.payload := NEW.payload || jsonb_build_object('target', v_target::uuid);
      v_target := (v_target::uuid)::text;
    END IF;
    -- The target must exist when the edge is written; locked FOR KEY SHARE so
    -- a delete of it waits, and then closes the edge (084's trigger on thoughts).
    PERFORM 1 FROM thoughts WHERE id = v_target::uuid FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a relation''s target %s is not a thought', v_target);
    END IF;
    -- Origin is the validator's word, not the writer's: a pass judged it, or, since 120, a
    -- thread's order made it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', CASE WHEN NEW.payload ? 'key' THEN 'thread' ELSE 'judged' END);
    RETURN NEW;
  END IF;

  IF NEW.kind = 'link' THEN
    -- ob1:link-facet (053)
    -- A close — record_source_links setting valid_until with the payload as
    -- it was — is not a new link and is not re-judged: an identity re-pointed
    -- onto the target since (record_thought_source on the same thought) would
    -- otherwise make the row impossible to close, and every later structure
    -- write on the thought would fail (fourth review pass).
    -- Exactly a close and nothing else: the same link row, on the same
    -- thought, going from open to closed — a raw UPDATE that moves the row to
    -- another thought, re-opens it or turns a citation into a link is judged
    -- like any write (fifth review pass, independent read).
    IF TG_OP = 'UPDATE' AND OLD.kind = 'link' AND NEW.thought_id = OLD.thought_id
       AND NEW.payload = OLD.payload AND OLD.valid_until IS NULL AND NEW.valid_until IS NOT NULL THEN
      RETURN NEW;
    END IF;
    v_relation := NEW.payload->>'relation';
    v_system   := NEW.payload->>'system';
    v_target   := NEW.payload->>'target';
    IF v_relation IS NULL OR v_relation NOT IN ('references', 'child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a link''s relation must be references, child_of, parent_of, blocks, blocked_by, relates_to or duplicate_of, got %L', v_relation);
    END IF;
    IF v_system IS NULL OR v_system !~ '^[a-z][a-z0-9_-]*$' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a link names its source system as one lower-case word, got %L', v_system);
    END IF;
    IF jsonb_typeof(NEW.payload->'target') IS DISTINCT FROM 'string' OR btrim(v_target) = '' OR length(v_target) > 512 THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a link names its target by identity within the system: a non-empty string of at most 512 characters';
    END IF;
    IF EXISTS (SELECT 1 FROM thought_sources s WHERE s.thought_id = NEW.thought_id AND s.system = v_system AND s.identity = v_target) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a thought does not link to itself (%s %s)', v_system, v_target);
    END IF;
    -- Origin is the validator's word, not the writer's: the source said it.
    NEW.payload := NEW.payload || jsonb_build_object('origin', 'structured');
    RETURN NEW;
  END IF;

  v_text    := NEW.payload->>'text';
  v_stance  := NEW.payload->>'stance';
  v_source  := NEW.payload->>'source_id';
  v_deleted := NEW.payload->>'source_deleted_id';

  IF jsonb_typeof(NEW.payload->'text') IS DISTINCT FROM 'string' OR btrim(v_text) = '' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a citation needs a non-empty text: the statement that rests on the source';
  END IF;
  IF v_stance IS NULL OR v_stance NOT IN ('stated', 'retrieved', 'inferred') THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a citation''s stance must be stated, retrieved or inferred, got %L', v_stance);
  END IF;

  IF v_source IS NULL THEN
    IF v_deleted IS NULL
       OR v_deleted !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NEW.payload->>'source_deleted_at' IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'a citation names its source: payload.source_id must be a thought id (null only with source_deleted_id and source_deleted_at — the shape the guard writes when a source is deleted, or a detached row restored whole)';
    END IF;
    BEGIN
      PERFORM (NEW.payload->>'source_deleted_at')::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a detached citation''s source_deleted_at must be a timestamp, got %L', left(NEW.payload->>'source_deleted_at', 40));
    END;
    IF v_deleted IS DISTINCT FROM (v_deleted::uuid)::text THEN
      NEW.payload := NEW.payload || jsonb_build_object('source_deleted_id', v_deleted::uuid);
      v_deleted := (v_deleted::uuid)::text;
    END IF;
    IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM thoughts WHERE id = v_deleted::uuid) THEN
      NEW.payload := (NEW.payload - 'source_deleted_id' - 'source_deleted_at') || jsonb_build_object('source_id', v_deleted::uuid);
      v_source := v_deleted;
    ELSE
      IF TG_OP = 'INSERT' OR OLD.payload->>'source_id' IS NOT NULL THEN
        IF TG_OP = 'UPDATE' AND v_deleted::uuid IS DISTINCT FROM (OLD.payload->>'source_id')::uuid THEN
          RAISE EXCEPTION USING ERRCODE = 'check_violation',
            MESSAGE = format('a citation is detached only from the source it had (%s), not %s', OLD.payload->>'source_id', v_deleted);
        END IF;
        IF EXISTS (SELECT 1 FROM thoughts WHERE id = v_deleted::uuid) THEN
          RAISE EXCEPTION USING ERRCODE = 'check_violation',
            MESSAGE = format('a citation is detached only when its source is gone; thought %s still exists', v_deleted);
        END IF;
      ELSIF v_deleted::uuid IS DISTINCT FROM (OLD.payload->>'source_deleted_id')::uuid THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
          MESSAGE = 'a detached citation keeps the source it lost';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF v_source !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = format('a citation''s source_id must be a thought id, got %L', left(v_source, 60));
  END IF;
  IF v_source::uuid = NEW.thought_id THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a thought cannot cite itself as a source';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.payload->>'source_id' IS NULL AND OLD.payload ? 'source_deleted_id' THEN
    IF v_source::uuid IS DISTINCT FROM (OLD.payload->>'source_deleted_id')::uuid THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a detached citation is not re-pointed at a new source (it rested on %s, deleted %s); record a new citation — it may only be re-attached to %s once that thought exists again', OLD.payload->>'source_deleted_id', OLD.payload->>'source_deleted_at', OLD.payload->>'source_deleted_id');
    END IF;
    NEW.payload := NEW.payload - 'source_deleted_id' - 'source_deleted_at';
  END IF;
  IF v_source IS DISTINCT FROM (v_source::uuid)::text THEN
    NEW.payload := NEW.payload || jsonb_build_object('source_id', v_source::uuid);
    v_source := (v_source::uuid)::text;
  END IF;
  IF NEW.payload ? 'source_deleted_id' OR NEW.payload ? 'source_deleted_at' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'a citation with a source carries no source_deleted_id or source_deleted_at — those are the detached shape''s, written when the source is deleted';
  END IF;
  IF TG_OP = 'INSERT' OR v_source IS DISTINCT FROM (OLD.payload->>'source_id') THEN
    PERFORM 1 FROM thoughts WHERE id = v_source::uuid FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = format('a citation''s source_id %s is not a thought', v_source);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION thought_facets_validate() IS
  'BEFORE INSERT OR UPDATE on thought_facets: refuses an unregistered kind. For a citation (042): a missing text, a stance outside stated | retrieved | inferred, a source_id that is not an existing thought or is the citing thought itself — all as check_violation — stores source_id lower-case, locks the source row FOR KEY SHARE; source_id may be null only in the detached shape, which keeps what it lost and is not re-pointed. For a link (053): relation one of references | child_of | parent_of (since 169) | blocks | blocked_by | relates_to | duplicate_of, system one lower-case word, target a non-empty identity within it, never the thought''s own (thought_sources); writes origin = structured. For a relation (084): written standing (no valid_until, no superseded_by), relation one of related | evolves | duplicate | distinct (distinct since 102), target an existing thought (locked FOR KEY SHARE) that is not the thought itself, stored lower-case, judge_key a non-empty string of at most 200 characters, confidence a number in 0..1 or absent; writes origin = judged; afterwards only its close (valid_until set, not in the future, every other column as it was) is admitted — no rewrite, re-open or move. For a subject (111): written standing, key a subject key (subject_key_valid), by one of metadata | first_line | model, judge_key a non-empty string of at most 200 characters; writes origin = derived; afterwards only its close, as a relation''s. For a relation since 120: one naming a subject key is a thread''s edge — relation evolves, the key a subject key (subject_key_valid), judge_key thread:<version>, no confidence — and writes origin = thread; any other must name no thread''s judge key, and writes origin = judged. Since 084 no facet changes its kind on UPDATE. A pure close of a link passes unjudged. For a deliverable (134): standing, on the thought it was written on, its payload exactly the projection of the thought''s deliverable_events (ob1_deliverable_payload), read under the deliverable''s lock and READ COMMITTED alone; a thought with no events has none, and an UPDATE of its status, forbidden or allowed, is refused unless an event moved it first. For a support record (173, SMD-3896): written standing; entries 1 to 200, each exactly source_id (a thought id, not the thought itself: a self-reference is refused by name; stored lower-case), source_fingerprint (a non-empty string), relation (supports | assumes | summarises | contradicts | derived_from) and set (a whole number 1 to 200, stored as one; null for contradicts alone), a source at most once in a set; coverage complete | unknown; fingerprint a non-empty string; writer an object (record_support stamps it from the key; a raw insert carries whatever its writer said, so it is as trustworthy as INSERT on thought_facets); recipe absent or exactly {model, prompt_version}, both non-empty strings; no other key. Its sources are not looked up: record_support refuses a missing one, and a row whose source goes later stays valid. Afterwards only its close (valid_until set, not in the future, on a standing record), the record that replaces it named once it is closed (superseded_by, the support record standing on the same thought) and the foreign key clearing that pointer when the record it names is deleted, every other column as it was. Migrations 042, 053, 084, 102, 111, 120, 134, 169, 173.';

-- ---------------------------------------------------------------------------
-- 2. One standing record per thought, and the reverse lookup's index
-- ---------------------------------------------------------------------------
-- Standing as the validator writes one: no valid_until, no superseded_by.
-- record_support closes the old row (valid_until) before it inserts the new,
-- so this holds at every statement of a replacement.
CREATE UNIQUE INDEX IF NOT EXISTS thought_facets_support_active_uniq
  ON thought_facets (thought_id)
  WHERE kind = 'support' AND superseded_by IS NULL AND valid_until IS NULL;
COMMENT ON INDEX thought_facets_support_active_uniq IS
  'One standing support record per thought (kind support, no valid_until, no superseded_by): record_support closes the old row before it writes the new. Migration 173 / SMD-3896.';

-- support_dependents' probe: payload->'entries' @> '[{"source_id": "<id>"}]'.
-- jsonb_path_ops holds only containment, which is the one question asked.
CREATE INDEX IF NOT EXISTS thought_facets_support_sources_idx
  ON thought_facets USING gin ((payload->'entries') jsonb_path_ops)
  WHERE kind = 'support';
COMMENT ON INDEX thought_facets_support_sources_idx IS
  'The reverse lookup over support records: which records name a source, by containment on payload->''entries'' (support_dependents). Migration 173 / SMD-3896.';

-- ---------------------------------------------------------------------------
-- 3. record_support — the writer
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_support(p_thought_id uuid, p_record jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_entries jsonb;
  v_ids     uuid[];
  v_fp      text;
  v_given   text;
  v_when    timestamptz;
  v_list    jsonb;
  v_writer  jsonb := '{}'::jsonb;
  v_name    text;
  v_payload jsonb;
  v_old     thought_facets%ROWTYPE;
  v_new     uuid;
  v_stored  jsonb;
  v_sets    int;
  v_reason  text;
  v_reply   jsonb;
  v_of      jsonb;
  v_fallen  jsonb;
BEGIN
  -- The shape this function reads before it locks anything: an object whose
  -- entries are 1 to 200 objects, each naming its source by a thought id, its
  -- source_fingerprint a string where given, and whose fingerprint is a
  -- string where given. The rest of the shape is the validator's, its
  -- refusal caught below into the same value.
  IF p_record IS NULL OR jsonb_typeof(p_record) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id, 'reason', 'the record must be a JSON object');
  END IF;
  v_entries := p_record->'entries';
  IF jsonb_typeof(v_entries) IS DISTINCT FROM 'array' OR jsonb_array_length(v_entries) NOT BETWEEN 1 AND 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id, 'reason', 'entries must be an array of 1 to 200 sources');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_entries) e
              WHERE jsonb_typeof(e) <> 'object'
                 OR jsonb_typeof(e->'source_id') IS DISTINCT FROM 'string'
                 OR (e->>'source_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 OR (e ? 'source_fingerprint' AND jsonb_typeof(e->'source_fingerprint') NOT IN ('string', 'null'))) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id,
                              'reason', 'each entry is an object naming its source by a thought id (source_id), its source_fingerprint a string where given');
  END IF;
  IF p_record ? 'fingerprint' AND jsonb_typeof(p_record->'fingerprint') NOT IN ('string', 'null') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id, 'reason', 'fingerprint must be a string where given');
  END IF;
  -- ob1:support-refuses-self-reference — by name, before any lock.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_entries) e WHERE (e->>'source_id')::uuid = p_thought_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SELF_REFERENCE', 'id', p_thought_id);
  END IF;
  -- A source named twice in a set, refused here as the validator refuses it:
  -- the unchanged comparison below reads each new entry in the old record, so
  -- [A/1, A/1] against a standing [A/1, B/2] would otherwise answer unchanged
  -- (review pass 1). Only an entry whose relation and set the validator
  -- accepts is compared: a contradicting entry with no set, or another of the
  -- five relations with a whole set from 1 to 200. Every other entry is left
  -- to the validator, so its reason reaches the caller: [A supports 1,
  -- A contradicts 1] is a contradicting source in a set, [A bogus 1,
  -- A bogus 1] a relation that is none of them, and [A supports, A supports]
  -- an entry with no set, never a source named twice. Three passes patched
  -- one case each (review passes 2 and 3, the boyscout's read); the rule is
  -- the validator's own now, read once (a CASE, so no cast runs on a set
  -- that is not a number).
  WITH k AS (
    SELECT x.ordinality AS ord, lower(x.value->>'source_id') AS src,
           CASE WHEN jsonb_typeof(x.value->'set') = 'number' THEN trim_scale((x.value->>'set')::numeric)::text END AS set_no
      FROM jsonb_array_elements(v_entries) WITH ORDINALITY x
     WHERE CASE WHEN (x.value->>'relation') = 'contradicts'
                  THEN jsonb_typeof(x.value->'set') IS NULL OR jsonb_typeof(x.value->'set') = 'null'
                WHEN (x.value->>'relation') IN ('supports', 'assumes', 'summarises', 'derived_from') AND jsonb_typeof(x.value->'set') = 'number'
                  THEN (x.value->>'set')::numeric = trunc((x.value->>'set')::numeric) AND (x.value->>'set')::numeric BETWEEN 1 AND 200
                ELSE false END)
  SELECT format('a source is named once in a set: entry %s names %s again in %s', k.ord, k.src, COALESCE('set ' || k.set_no, 'no set'))
    INTO v_reason
    FROM k
   WHERE EXISTS (SELECT 1 FROM k j WHERE j.ord < k.ord AND j.src = k.src AND j.set_no IS NOT DISTINCT FROM k.set_no)
   ORDER BY k.ord LIMIT 1;
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id, 'reason', v_reason);
  END IF;

  -- 042's order: the supersession advisory lock first, then the rows.
  PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));
  SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) INTO v_fp
    FROM thoughts t WHERE t.id = p_thought_id FOR KEY SHARE;
  IF NOT FOUND THEN
    SELECT max(f.forgotten_at) INTO v_when FROM thought_forgotten f WHERE f.thought_id = p_thought_id;
    IF v_when IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'FORGOTTEN', 'id', p_thought_id, 'forgotten_at', v_when);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'THOUGHT_NOT_FOUND', 'id', p_thought_id);
  END IF;
  v_given := NULLIF(p_record->>'fingerprint', '');
  IF v_given IS NOT NULL AND v_given IS DISTINCT FROM v_fp THEN
    RETURN jsonb_build_object('ok', false, 'error', 'THOUGHT_MOVED', 'id', p_thought_id, 'fingerprint', v_given, 'now', v_fp);
  END IF;

  -- The sources, KEY SHARE in id order: a delete in flight is waited out and
  -- answers SOURCE_NOT_FOUND here, never a fault later.
  v_ids := ARRAY(SELECT DISTINCT lower(e->>'source_id')::uuid FROM jsonb_array_elements(v_entries) e ORDER BY 1);
  PERFORM 1 FROM thoughts t WHERE t.id = ANY (v_ids) ORDER BY t.id FOR KEY SHARE;
  SELECT jsonb_agg(jsonb_build_object('source_id', s.id, 'forgotten', EXISTS (SELECT 1 FROM thought_forgotten f WHERE f.thought_id = s.id)) ORDER BY s.id)
    INTO v_list
    FROM unnest(v_ids) s(id)
   WHERE NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = s.id);
  IF v_list IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SOURCE_NOT_FOUND', 'id', p_thought_id, 'sources', v_list);
  END IF;
  SELECT jsonb_agg(DISTINCT jsonb_build_object('source_id', t.id, 'fingerprint', e->>'source_fingerprint',
                                               'now', COALESCE(t.content_fingerprint, content_fingerprint_of(t.content))))
    INTO v_list
    FROM jsonb_array_elements(v_entries) e
    JOIN thoughts t ON t.id = lower(e->>'source_id')::uuid
   WHERE NULLIF(e->>'source_fingerprint', '') IS NOT NULL
     AND e->>'source_fingerprint' IS DISTINCT FROM COALESCE(t.content_fingerprint, content_fingerprint_of(t.content));
  IF v_list IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SOURCE_MOVED', 'id', p_thought_id, 'sources', v_list);
  END IF;

  -- The writer, from the key: ob1.actor as 117's maker reads it, never the
  -- payload's. No envelope that names a key: an empty writer. This function
  -- is the one writer that stamps it; the validator checks only that it is an
  -- object, so a raw INSERT's writer is whatever that writer said — as
  -- trustworthy as INSERT on thought_facets.
  v_name := NULLIF(btrim(COALESCE(ob1_current_actor()->>'name', '')), '');
  IF v_name IS NOT NULL THEN
    SELECT jsonb_strip_nulls(jsonb_build_object('name', m.name, 'agent_id', m.agent_id, 'kind', m.kind, 'trust', m.trust, 'scope', m.scope))
      INTO v_writer FROM ob1_actor_maker(NULL, 'record_support') m;
  END IF;

  -- The record as stored: each source id lower-case, an omitted (null or
  -- empty) source_fingerprint stamped from the source now, a contradicting
  -- entry's missing set written null; the thought's fingerprint now; the
  -- writer stamped; a null recipe dropped. Any other key the caller sent is
  -- kept, for the validator to refuse.
  v_payload := (p_record - 'writer')
    || jsonb_build_object(
         'entries', (SELECT jsonb_agg(
                              (e.value
                               || jsonb_build_object('source_id', lower(e.value->>'source_id'),
                                                     'source_fingerprint', COALESCE(NULLIF(e.value->>'source_fingerprint', ''),
                                                                                    COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)))))
                              || CASE WHEN e.value->>'relation' = 'contradicts' AND NOT e.value ? 'set' THEN jsonb_build_object('set', NULL) ELSE '{}'::jsonb END
                              ORDER BY e.ordinality)
                       FROM jsonb_array_elements(v_entries) WITH ORDINALITY e
                       JOIN thoughts t ON t.id = lower(e.value->>'source_id')::uuid),
         'fingerprint', v_fp,
         'writer', v_writer);
  IF jsonb_typeof(p_record->'recipe') = 'null' THEN
    v_payload := v_payload - 'recipe';
  END IF;

  -- The record that stands, locked: the one this write replaces, or answers
  -- unchanged against.
  SELECT f.* INTO v_old FROM thought_facets f
   WHERE f.thought_id = p_thought_id AND f.kind = 'support' AND f.superseded_by IS NULL AND f.valid_until IS NULL
     FOR UPDATE;
  IF v_old.id IS NOT NULL
     AND v_old.payload->'coverage' IS NOT DISTINCT FROM v_payload->'coverage'
     AND v_old.payload->'fingerprint' IS NOT DISTINCT FROM v_payload->'fingerprint'
     AND v_old.payload->'recipe' IS NOT DISTINCT FROM v_payload->'recipe'
     AND jsonb_array_length(v_old.payload->'entries') = jsonb_array_length(v_payload->'entries')
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_payload->'entries') n
                      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_old.payload->'entries') o WHERE o = n))
     AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_payload) k)
         = (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_old.payload) k) THEN
    v_reply := jsonb_build_object('ok', true, 'id', v_old.id, 'thought_id', p_thought_id, 'unchanged', true);
  ELSE
    -- Close, write, name: the old row leaves the unique index before the new
    -- one enters it, and is pointed at the new one once that row exists (the
    -- foreign key). A refusal of the validator's is a value; so is a second
    -- standing row beside this one (the unique index; LOCKS in the header).
    BEGIN
      IF v_old.id IS NOT NULL THEN
        UPDATE thought_facets SET valid_until = now() WHERE id = v_old.id;
      END IF;
      INSERT INTO thought_facets (thought_id, kind, payload)
      VALUES (p_thought_id, 'support', v_payload)
      RETURNING id, payload INTO v_new, v_stored;
      IF v_old.id IS NOT NULL THEN
        UPDATE thought_facets SET superseded_by = v_new WHERE id = v_old.id;
      END IF;
    EXCEPTION
      WHEN check_violation THEN
        GET STACKED DIAGNOSTICS v_reason = MESSAGE_TEXT;
        RETURN jsonb_build_object('ok', false, 'error', 'BAD_RECORD', 'id', p_thought_id, 'reason', v_reason);
      WHEN unique_violation THEN
        RETURN jsonb_build_object('ok', false, 'error', 'CONCURRENT_RECORD', 'id', p_thought_id);
    END;
    -- Counted from the row as stored, the validator's canonical form: a set
    -- sent 1.0 is set 1 there, as support_of reads it (review pass 3).
    SELECT count(DISTINCT e->>'set') INTO v_sets FROM jsonb_array_elements(v_stored->'entries') e WHERE jsonb_typeof(e->'set') = 'number';
    v_reply := jsonb_build_object('ok', true, 'id', v_new, 'replaced', v_old.id, 'thought_id', p_thought_id,
                                  'entries', jsonb_array_length(v_stored->'entries'), 'sets', v_sets);
  END IF;

  -- ob1:support-write-says-what-fell — a source already superseded is
  -- accepted (the maintainer, 2026-12-17): the record says what its writer
  -- used. The reply says what support_of, the one definition, reads at once:
  -- the record's state, each source in a set that falls, once, with the
  -- successor 068's projection names for a superseded one (a contradicting
  -- source is in no set, so it makes none fall, and is not listed: review
  -- pass 3), and whether the thought moved: an edit committed while this
  -- write ran is not waited out (KEY SHARE), so the record may name the
  -- version read first (review pass 3). The unchanged reply too, so a caller
  -- sending the record again is told again.
  v_of := support_of(p_thought_id);
  SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('source_id', x.source_id, 'source_state', x.source_state, 'superseded_by', sb.new_id))
                            ORDER BY x.ord), '[]'::jsonb)
    INTO v_fallen
    FROM (SELECT DISTINCT ON (y.value->>'source_id') y.value->>'source_id' AS source_id, y.value->>'source_state' AS source_state, y.ordinality AS ord
            FROM jsonb_array_elements(v_of->'entries') WITH ORDINALITY y
           WHERE y.value->>'source_state' IN ('superseded', 'forgotten', 'gone')
             AND y.value->>'relation' IS DISTINCT FROM 'contradicts'
           ORDER BY y.value->>'source_id', y.ordinality) x
    LEFT JOIN ob1_superseded_by sb ON x.source_state = 'superseded' AND sb.old_id = x.source_id::uuid;
  RETURN v_reply || jsonb_build_object('state', v_of->>'state', 'fallen', v_fallen, 'thought_moved', v_of->'thought_moved');
END;
$$;

COMMENT ON FUNCTION record_support(uuid, jsonb) IS
  'Writes a thought''s support record (a support facet, SMD-3896): p_record {entries: [{source_id, source_fingerprint?, relation, set}], coverage, fingerprint?, recipe?}. An omitted fingerprint is stamped from the thought now, an omitted source_fingerprint from its source now; the writer is stamped from ob1.actor (117''s ob1_actor_maker), never from the payload; this is the one writer that stamps it (a raw insert''s writer is what that writer said, as trustworthy as INSERT on thought_facets). Refusals as values {ok: false, error, id, ...}: BAD_RECORD with a reason (a shape this function or thought_facets_validate refuses; a source named twice in a set is refused before the unchanged comparison, but an entry whose set is neither a number nor null, a contradicting entry with a numbered set, and an entry whose relation is none of the five are left to the validator, whose reason is returned), SELF_REFERENCE, THOUGHT_NOT_FOUND, FORGOTTEN (with forgotten_at), THOUGHT_MOVED (fingerprint and now), SOURCE_NOT_FOUND (sources, each with forgotten), SOURCE_MOVED (sources, each with the fingerprint given and now), CONCURRENT_RECORD (a standing record appeared beside this write''s, the unique index''s refusal, not retried: a raw writer''s at READ COMMITTED; above it another record_support''s on a thought''s first record under REPEATABLE READ, while a replacement there, and either under SERIALIZABLE, raises serialization_failure). An empty fingerprint or source_fingerprint is read as omitted. A record equal to the standing one writes nothing: {ok, id, thought_id, unchanged: true, state, fallen, thought_moved}. Otherwise the standing row is closed (valid_until), the new row written and named on it (superseded_by): {ok, id, replaced, thought_id, entries, sets, state, fallen, thought_moved}, entries and sets counted from the row as stored (a set sent 1.0 is set 1). A source already superseded is accepted, the record saying what its writer used (the maintainer, 2026-12-17), and every success, unchanged too, says what support_of reads at once: state (supported | unsupported | none), fallen [{source_id, source_state, superseded_by?}], each source in a set that falls, once, with the successor 068''s ob1_superseded_by names for a superseded one (a contradicting source, in no set, is never listed; one on this thought''s own supersedes chain does not fall; a forgotten or gone one never reaches it, since the KEY SHARE locks keep every source standing through the write and a missing one is SOURCE_NOT_FOUND, so it holds superseded sources alone), and thought_moved (the thought is locked KEY SHARE, which a content edit does not wait on, so an edit committed while the write ran leaves the record naming the version read first, and this says so). Takes the supersession advisory lock, then KEY SHARE on the thought and its sources in id order, then the standing row FOR UPDATE (042''s order). Migration 173 / SMD-3896.';

-- ---------------------------------------------------------------------------
-- 4. support_of — the standing read, one level deep
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION support_of(p_thought_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_fp      text;
  v_derived jsonb;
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
    -- planner evaluates in. Origin is decided after both are left out:
    -- nothing left reads none (review pass 2). A forgotten source is not
    -- here to fall: 139 strips its id from derived_from, so it vanishes from
    -- this reading (SMD-5472).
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
  'A thought''s support as it stands (SMD-3896), one level deep: {thought_id, origin (support: its active support record; derived_from: no record, and a derived_from listed as derived_from entries in no set, each id once, an element naming the thought itself or not a thought id left out, and a forgotten source absent rather than listed forgotten, since 139 strips its id from derived_from; none: neither, or a derived_from with no element left), state (for a support record, supported: a set stands; unsupported: sets exist and none stands; none: a record with no set. unknown: origin derived_from, listed, not judged, as the maintainer decided 2026-12-18 — derived_from declares no sets. none: origin none. Never first-hand), coverage (the record''s; unknown for derived_from and none), thought_moved (the thought''s fingerprint now differs from the record''s; null without a record), entries [{source_id, relation, set, source_state}], sets [{set, standing, entries}] in set order, facet_id, writer, recipe, written_at (null without a record)}. source_state: standing; moved (its fingerprint now differs from the one recorded; it still counts; a derived_from entry has none to differ); superseded_here (a thought on the thought''s own supersedes chain: the one it supersedes, that one''s, and so on, walked at most 100 steps; its content lives on in the thought; it still counts); superseded (068''s ob1_superseded_by names a successor), forgotten (139''s ledger) or gone (no row), which fall. A set stands while each of its entries stands, moved or is superseded_here; a contradicting entry is in no set. Reads the sources'' rows and pointers, never their support records, so a cycle cannot loop. NULL for an id that is not a thought, {forgotten: true} for one forgotten. STABLE. Migration 173 / SMD-3896.';

-- ---------------------------------------------------------------------------
-- 5. thought_support_entries — the compatibility view
-- ---------------------------------------------------------------------------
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
   AND NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = t.id AND s.kind = 'support' AND thought_facet_active(s));

COMMENT ON VIEW thought_support_entries IS
  'Every thought''s support entries, one row each (SMD-3896): an active support record''s (origin support, facet_id, source_fingerprint, relation, set_no — null for contradicts — and the record''s coverage), and, for a thought with a non-empty derived_from and no active support record, each derived_from element listed, not judged (origin derived_from, facet_id and source_fingerprint null, relation derived_from, set_no null — derived_from declares no set, as the maintainer decided 2026-12-18 — coverage unknown), each id once, but an element naming the thought itself or not a thought id (a raw write can store one; the cast is guarded, so it never makes the view throw); a forgotten source is absent here rather than listed forgotten, since 139 strips its id from derived_from. derived_from keeps its meaning and no stored row changes. Migration 173 / SMD-3896.';

-- ---------------------------------------------------------------------------
-- 6. support_dependents — what rests on a thought
-- ---------------------------------------------------------------------------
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
    ) d
   ORDER BY d.thought_id, d.set_no NULLS LAST
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000)
$$;

COMMENT ON FUNCTION support_dependents(uuid, integer) IS
  'What rests on a thought (SMD-3896): each active support record naming p_source, one row per entry (origin support, its relation, set_no — null for contradicts — and the facet), through thought_facets_support_sources_idx; and each thought but p_source itself whose derived_from names it and that has no active support record (origin derived_from, relation derived_from, set_no null: derived_from declares no set, listed, not judged, as the maintainer decided 2026-12-18), through 025''s idx_thoughts_derived_from, by the id as stored: every public writer stores it lower-case (032''s validate_derived_from), and an upper-case id a raw write stored is read by the view and support_of, which cast it, but not found here. Ordered by thought_id, then set_no (nulls last); p_limit clamped to 1..2000 (default 500). One level; find_derivatives (025) and derivation_descendants (063) are unchanged. STABLE. Migration 173 / SMD-3896.';

-- ---------------------------------------------------------------------------
-- 7. The catalog's copy of the vocabulary
-- ---------------------------------------------------------------------------
COMMENT ON COLUMN thought_facets.payload IS
  'Shaped by kind. citation: text (non-empty), stance (stated | retrieved | inferred), source_id (an existing thought, not thought_id itself, stored lower-case); after the source is deleted, source_id null with source_deleted_id and source_deleted_at set by the guard — a shape a restore may insert whole, and that is never re-pointed at a new source. link (053): relation, system, target (an identity in the system), origin structured. relation (084): relation (related | evolves | duplicate | distinct — distinct since 102), target (the older thought''s id), judge_key, confidence, origin judged; inserted standing only, so a restore re-inserts a closed relation as standing or not at all. subject (111): key (ticket:<ID> | pr:<number> | version:<v> | phrase:<words>), by (metadata | first_line | model), judge_key, origin derived; inserted standing only, as a relation. Since 120 a relation may be a thread''s edge (SMD-3306): payload {relation evolves, target (the thought before it on the thread), judge_key thread:<version>, key (the thread''s subject key), origin thread}, written by thread_relink. deliverable (134): spec_ref, checkpoint, status (unverified | verified | corrected), captured_by, captured_at, verification (null | {method, outcome, by, at}), seq — the projection of the thought''s deliverable_events, one per thought (SMD-1715). support (173): entries [{source_id, source_fingerprint, relation, set}], coverage, fingerprint, writer, recipe — the thought''s support record, one standing per thought, replaced and never edited (SMD-3896).';
COMMENT ON TABLE thought_facets IS
  'Typed rows on a thought, six kinds registered: citation (042), payload {text, stance, source_id} — a statement in thought_id that rests on thought source_id; link (053), payload {relation, system, target, origin} — a source system''s structured link from the thought to another identity in it; relation (084), payload {relation, target, judge_key, confidence, origin} — the consolidation judge''s related, evolves or duplicate verdict on the thought (the newer) and the target thought (the older), or since 102 its distinct (the pair it called unrelated: two near neighbours about different subjects, kept apart), written once — by record_thought_relation, the consolidation pass''s door, though origin `judged` marks the kind and any role holding INSERT on the table (the structure group) can write one — and only ever closed; subject (111), payload {key, by, judge_key, origin} — the thought''s own subject, since 130 a set: one standing per thought and key (the index''s rule), at most three and one rule''s (record_thought_subjects''s), written by record_thought_subjects (record_thought_subject a set of one) and only ever closed. Since 120 a relation is also a work thread''s edge — origin thread, the key of the thread it links — kept by thread_relink as the subjects land and leave (SMD-3306), so a thought with a set stands in each key''s thread; deliverable (134), payload {spec_ref, checkpoint, status, captured_by, captured_at, verification, seq} — the thought as a deliverable meant to meet a spec (SMD-1715), the projection of its deliverable_events, one per thought, deleted only with it; support (173), payload {entries, coverage, fingerprint, writer, recipe} — the thoughts it rests on, each at the version read, how each bears on it and which sets of them suffice (SMD-3896), one standing per thought, written by record_support and replaced, never edited. Validated by kind in thought_facets_validate (check_violation for an unregistered kind or a malformed payload). Active while valid_until is NULL or future and no facet that still exists supersedes it (thought_facet_active); only active citations make thoughts_guard_citation_sources refuse a delete of their source. Migrations 042, 053, 084, 102, 111, 120, 130, 134, 173 / SMD-1712, SMD-1867, SMD-1873, SMD-3117, SMD-3306, SMD-1715, SMD-3896.';
COMMENT ON COLUMN thought_facets.kind IS
  'The registered kind: citation (042), link (053), relation (084), subject (111), deliverable (134) or support (173). A later migration registers another by extending thought_facets_validate, not by a registry table.';
