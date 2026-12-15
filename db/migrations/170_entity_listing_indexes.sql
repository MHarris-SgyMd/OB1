-- =============================================================================
-- Migration 170: the entity listing's two indexes — the entities of a type
--                newest last_seen_at first, and the mentions a source stated
--                by key, role and entity (SMD-2993 PR 2)
-- =============================================================================
--
-- WHY
--   SMD-2993 PR 2 lists the brain's entities (list_entities) and counts them
--   (entity_counts). Two of its reads had no index to read:
--   * A page of the newest entities, of a type or of all six, sorted every
--     entity of the type by last_seen_at: 120-190 ms a page at a million
--     thoughts (4.95 million entities), where the read is a page.
--   * The counts under a source's key — the mentions a caller of
--     record_thought_mentions stated, by role and by entity (SMD-2140's
--     audit: a source's authors, recipients and copies, and the top authors) —
--     read every mention of the brain to keep the key's: 270-310 ms at a
--     million thoughts (15.7 million mentions, 400,000 of them a source's).
--   Measured on a scratch brain of stable's shape at a million thoughts, with
--   and without each index (2026-12-14, SMD-2993's comment of that day).
--
-- WHAT
--   * ob1_entities_type_seen_idx: a btree on ob1_entities (entity_type,
--     last_seen_at DESC, id DESC) — the listing's order within a type, its
--     ties by id, so a page of a type is read from its place in the index and
--     stops at the page, and a page of every type merges the six. Under 1 ms
--     a page at a million thoughts. 241 MB there; about 3 MB on stable.
--   * thought_entities_source_key_idx: a btree on thought_entities
--     (extraction_key, mention_role, entity_id), PARTIAL on extraction_key
--     LIKE 'source:%' — a structured pass's rows alone (an importer's
--     `source:<system>` and a REST caller's `source:api:<source>`), which are
--     few beside the extraction's: 6 MB at a million thoughts. A count under
--     one source's key, by role or by entity, reads that key's entries and no
--     heap: 6-16 ms there. A reader names the predicate in its own text
--     beside the key (store-sql.ts), so the plan a prepared statement reuses
--     for any key still proves it.
--   An extraction's key (`extract:<model>@p<prompt>`) is no source's and has
--   no index here: a count under it reads every mention, as before, and the
--   listing says what that costs.
--
--   Built inside the migrator's transaction, so writes to each table wait for
--   its build (SHARE): 4.0 s for the entities' and 1.3 s for the mentions'
--   at a million thoughts, measured (the file whole, 4.2 s; again, 4 ms). A brain
--   past that can build either by hand first, CONCURRENTLY under its name and
--   in its shape, and the file then keeps it. Anything else under a name in
--   its table's schema is refused, naming it and the statement that clears it,
--   rather than recorded as applied: IF NOT EXISTS alone would accept an
--   INVALID index (an interrupted CONCURRENTLY build, which the planner
--   ignores) or one of another shape, and the reads would go on scanning with
--   nothing saying so (migration 100's rule).
--
--   No column, function or grant moves: the readers' SELECT on each table is
--   its index's. Needs 016 (the tables) and 162 (mention_role). Re-applied,
--   each index is found in its shape and kept: a no-op.
-- =============================================================================

DO $entity_listing$
DECLARE
  r       record;
  v_oid   oid;
  v_kind  "char";
  v_def   text;
  v_valid boolean;
  v_on    oid;
  v_ns    oid;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('ob1_entities_type_seen_idx', 'ob1_entities',
     'a btree on ob1_entities (entity_type, last_seen_at DESC, id DESC)',
     '^CREATE INDEX ob1_entities_type_seen_idx ON .+ USING btree \(entity_type, last_seen_at DESC, id DESC\)$',
     'CREATE INDEX ob1_entities_type_seen_idx ON ob1_entities (entity_type, last_seen_at DESC, id DESC)',
     'The entities of a type, newest last_seen_at first, ties by id: list_entities'' page of a type, and of every type merged from the six. Migration 170 / SMD-2993.'),
    ('thought_entities_source_key_idx', 'thought_entities',
     'a btree on thought_entities (extraction_key, mention_role, entity_id) WHERE extraction_key LIKE ''source:%''',
     '^CREATE INDEX thought_entities_source_key_idx ON .+ USING btree \(extraction_key, mention_role, entity_id\) WHERE \(extraction_key ~~ ''source:%''::text\)$',
     'CREATE INDEX thought_entities_source_key_idx ON thought_entities (extraction_key, mention_role, entity_id) WHERE extraction_key LIKE ''source:%''',
     'A structured pass''s mentions (a source: key) by key, role and entity: list_entities'' and entity_counts'' counts under one source''s key, read from the index alone. A reader states the predicate beside its key. Migration 170 / SMD-2993.')
  ) AS x(name, tab, shape, pattern, build, note) LOOP
    v_ns := (SELECT relnamespace FROM pg_class WHERE oid = r.tab::regclass);
    -- By name in the table's own schema, never the search path's first match;
    -- kept only on the table by its oid, the rest by its text (100's rule).
    SELECT c.oid, c.relkind, pg_get_indexdef(c.oid), i.indisvalid, i.indrelid INTO v_oid, v_kind, v_def, v_valid, v_on
      FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.relname = r.name AND c.relnamespace = v_ns;
    IF v_oid IS NULL THEN
      EXECUTE r.build;
      v_oid := (SELECT oid FROM pg_class WHERE relname = r.name AND relnamespace = v_ns);
    ELSIF v_kind <> 'i' OR v_on <> r.tab::regclass OR v_def !~ r.pattern THEN
      RAISE EXCEPTION 'migration 170: % exists but is not %: %. Drop it (an index: DROP INDEX CONCURRENTLY, which leaves writes to % running) and re-run: the file builds it.',
        r.name, r.shape, COALESCE(v_def, 'a relation of kind ' || v_kind::text), r.tab
        USING ERRCODE = 'object_not_in_prerequisite_state';
    ELSIF NOT v_valid THEN
      RAISE EXCEPTION 'migration 170: % exists but is INVALID — a CONCURRENTLY build or drop that did not finish, or a build still running (pg_stat_progress_create_index lists a running one); the planner reads nothing from it. Once no build is running, finish it with REINDEX INDEX CONCURRENTLY %, or DROP INDEX CONCURRENTLY %, and re-run.',
        r.name, r.name, r.name
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    EXECUTE format('COMMENT ON INDEX %s IS %L', v_oid::regclass, r.note);
  END LOOP;
END
$entity_listing$;
