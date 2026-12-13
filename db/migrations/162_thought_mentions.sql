-- =============================================================================
-- Migration 162: a thought's entity mentions take a role, and a caller who
--                states them through record_thought_mentions goes on the
--                thought's log as a mentions event (SMD-3339)
-- =============================================================================
--
-- WHY
--   The core records a thought's entity mentions through
--   record_thought_entities (016), and only db/ reaches it: the extraction
--   worker under `extract:<model>@p<n>` and the structured adapters under
--   `source:<system>`. The vendored writers the maintainer moved onto the
--   REST core on 2026-10-26 (SMD-2140's atomizer entity-resolver, SMD-2141's
--   authorship-edges) state mentions of their own: the people a Gmail message
--   is from, to and copied to, and the brain's owner as a thought's author.
--   Upstream's schema kept those as `mention_role` on its own
--   thought_entities; 016's table has no role, and the core has no write a
--   REST caller can reach. SMD-3339 adds that write. This file is its schema;
--   the operation over REST and MCP is the ticket's second pull request.
--
-- WHAT (the maintainer's choices, 2026-12-11)
--   1. A ROLE ON A MENTION. thought_entities gains `mention_role`, NULL for a
--      plain mention (every row standing, and every extraction's: the
--      worker states none), else one of author, recipient, cc, participant.
--      The key stays (thought, entity): one role per entity per thought. The
--      writer refuses no role by key: any pass may state one.
--      record_thought_entities, 141's body carried, reads an entity's
--      `role`, refuses one outside the four before anything is written, keeps
--      the higher confidence and then the first role in that order for an
--      entity named twice, and lets a structured pass that states another
--      role for its own standing row rewrite it, as it does for another
--      confidence. The same set twice still writes nothing.
--   2. A REST CALLER'S PASS IS `source:api:<source>`. A structured pass (053)
--      keeps its rows as a set, an extraction never replaces them, and an
--      identical repeat writes nothing — what a caller re-running a repair
--      script needs. The `api:` prefix keeps a caller's source apart from
--      every ingest system (053's system names hold no colon), so no caller
--      can replace the board sync's mentions on a ticket. Unlike a source
--      system's labels, a caller's names go through 056's gate as an
--      extraction's do, so they resolve to the entities the worker's would;
--      apply_entity_type_gate, 141's body carried, re-gates them as it does
--      an extraction's (a caller's mention no longer shields an entity).
--      merge_entities and the gate's merge, 141's bodies carried, keep 053's
--      rule across a merge: where the loser's row on a thought is a
--      structured pass's and the survivor's an extraction's, the structured
--      row moves and the extraction's goes (before 162 they dropped the
--      loser's row whatever its key). A row a merge drops takes with it any
--      lineage row whose key then holds nothing on that thought, under any
--      key, where the role may (review pass 7). A merge or a re-gate that
--      moves or drops a caller's mention appends no event: the event records
--      what the caller stated, by the entity id it resolved to then.
--   3. THE CALLER ON THE THOUGHT'S LOG. record_thought_mentions(thought,
--      source, mentions, actor) takes the supersession advisory lock, then
--      locks the thought's row as the write functions do, records the set
--      under `source:api:<source>`, and when the set moved appends one
--      thought_audit event, action `mentions`, under the caller's actor: the
--      entities added, removed, and re-stated with another role or
--      confidence. An identical repeat appends nothing, unless a merge of
--      one of its entities commits during the call: the event then shows the
--      merged entity removed and the survivor added (review pass 3; a merge
--      takes no thought lock, so the row lock does not hold it off) — or
--      unless another source that held an entity this source names
--      (held_elsewhere) has withdrawn it since: the repeat then records it,
--      one row standing per (thought, entity) (review pass 7).
--      THE LOCK ORDER (review pass 3). The writer holds the thought's row
--      while record_thought_entities locks entities. forget_thought locks
--      the entities a forgotten thought mentions (rebuild_derived) before it
--      locks the thoughts that cite or succeed it, so a statement on such a
--      thought naming one of those entities deadlocked against it (40P01,
--      reproduced). forget_thought, delete_thought and an acceptance take
--      the supersession advisory lock first; so does this writer, before
--      the row, so none of them runs beside it. Statements of mentions are
--      serialised with one another and with those writers for the length of
--      a call. Every lock wait in the call (the supersession lock's, the
--      thought's row's, the entities') is a second at most, the caller's
--      lock_timeout where shorter, and one that runs out rolls the call back
--      whole, its locks with it, and answers BUSY (review pass 5: held, the
--      supersession lock stalled every delete, forget and acceptance on the
--      brain behind a statement waiting on a row another transaction held;
--      review pass 6: every wait, not the row's alone, and the whole call
--      rolled back). A caller naming an entity the extraction found takes
--      over its row, and the event's added entry says so (took_over: an
--      audit fact, which the re-queue does not read). A withdrawal sends the
--      thought's succeeded claim under the recorded extraction key back to
--      the pool, as the extraction may have named the entity and its row is
--      gone with the caller's: taken over, or dropped because a structured
--      row held the entity when it ran (review pass 7: tying the re-queue to
--      a takeover lost the second kind, and nothing kept tells them apart).
--      So a withdrawal costs one re-extraction of the thought.
--      A caller states no aliases, and a `source:api:` pass adds none to an
--      entity, its spelling included (review passes 5 and 6): they would
--      fold into the shared entity, recorded in no event, and outlive a
--      forget. The maintainer chose the log over the lineage row alone,
--      amending the event-log decision (docs/event-log-as-truth.md,
--      "Comprehended, off the row"): the log stays the log of the thought,
--      and this one off-the-row write is named on it because a caller stated
--      it, as a capture is stated.
--   4. THE LOG LEARNS THE FOURTH ACTION. The action CHECK (008's) admits
--      `mentions`. Nothing on the row moves for one, so:
--      * ob1_thought_events_in_order, 095's body carried, leaves them out: the
--        fold has nothing to project from one, and 060's projector, which
--        raises on an action it does not know, is unchanged.
--      * ob1_audit_redacted_diff, 139's body carried, turns each entity name
--        a mentions event holds into the marker when its thought is
--        forgotten, and nulls its entity id: an entity another thought still
--        mentions outlives the forget, and its id would name it again. The
--        type, role and confidence stay.
--      * thought_changes, 052's body carried, accepts `mentions` in
--        p_actions; its head is the thought's current text and its changed
--        keys say which of added, changed and removed the event holds.
--      Readers of "the newest event of any kind" count one, as claim-validity
--      row 7 reads a version (thought_validity's seq), the sleep passes'
--      newest live write and the priority review's activity: a caller stated
--      something about the thought. So a machine backfill of mentions counts
--      as activity on every thought it states them on (the priority review's
--      staleness, 142), as any write does.
--
-- WHO READS
--   No grant changes. The column is on a table the extraction group holds;
--   record_thought_mentions is SECURITY INVOKER with PUBLIC's EXECUTE, as
--   every core function, and its caller needs the capture group (the row
--   lock on thoughts, the append's INSERT on thought_audit, derivations,
--   the registry it reads) and the extraction group (the entity tables); a
--   role with less is refused 42501 at the first table it lacks (review
--   pass 3). The withdrawal's re-queue runs only where the role may update
--   thought_work_claims and read ob1_config, and is skipped elsewhere. A
--   plain `migrate.ts --grant` issues both groups; the stack's REST core
--   connects as the owner.
--
-- SAFETY
--   One column added (NULL, no rewrite), one CHECK replaced on thought_audit
--   (validated over the rows standing, which hold the three old actions: one
--   scan under the ACCESS EXCLUSIVE lock the DROP takes, held to the
--   migration's commit — NOT VALID and a VALIDATE in the same transaction
--   would scan under the same lock), six functions redefined with their
--   signatures unchanged and one added; no row written or rewritten. A
--   server from before this file never calls record_thought_mentions, and
--   reads thought_changes as before until a mentions event exists; a reader
--   that knows three actions meets the fourth only once a caller has stated
--   mentions through this file's writer. MINOR under MAINTAINING.md's
--   versioning. test-schema [147].
--
-- Prerequisites
--   006 (ob1_config), 008 (thought_audit), 015 (thought_work_claims), 016
--   (thought_entities, ob1_entities,
--   ob1_entity_edges, normalize_entity_name, content_fingerprint_of), 052
--   (thought_changes), 055 (ob1_append_thought_event), 056
--   (entity_type_gate), 060 (ob1_thought_events_in_order, whose 095 body is
--   carried), 061 (ob1_actor_agent_id, ob1_record_derivation, derivations,
--   the 7-argument record_thought_entities), 139 (ob1_audit_redacted_diff)
--   and 141 (ob1_entity_has_open_priority, ob1_priority_merge_entity, and
--   the bodies of record_thought_entities, merge_entities and
--   apply_entity_type_gate carried here), each refused by name without it.
--   Applied by `bun db/migrate.ts`. Re-applied: the column is kept, the
--   CHECK dropped and added again the same (one scan), and every function
--   replaced as it was.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['normalize_entity_name(text)', '016 (normalize_entity_name)'],
    ARRAY['content_fingerprint_of(text)', '016 (content_fingerprint_of)'],
    ARRAY['thought_changes(timestamp with time zone, uuid, text, text, text[], integer)', '052 (thought_changes)'],
    ARRAY['ob1_append_thought_event(uuid, text, text, jsonb, jsonb)', '055 (ob1_append_thought_event)'],
    ARRAY['entity_type_gate(text, text)', '056 (entity_type_gate)'],
    ARRAY['ob1_thought_events_in_order(uuid[])', '060 (ob1_thought_events_in_order)'],
    ARRAY['ob1_actor_agent_id()', '061 (ob1_actor_agent_id)'],
    ARRAY['ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)', '061 (ob1_record_derivation)'],
    ARRAY['ob1_audit_redacted_diff(jsonb, text)', '139 (ob1_audit_redacted_diff)'],
    ARRAY['ob1_entity_has_open_priority(uuid)', '141 (ob1_entity_has_open_priority)'],
    ARRAY['ob1_priority_merge_entity(uuid, uuid)', '141 (ob1_priority_merge_entity)'],
    ARRAY['record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)', '061 (record_thought_entities, 7 arguments)']];
  v_tables text[][] := ARRAY[
    ARRAY['ob1_entities', '016 (ob1_entities)'],
    ARRAY['thought_entities', '016 (thought_entities)'],
    ARRAY['ob1_entity_edges', '016 (ob1_entity_edges)'],
    ARRAY['thought_audit', '008 (thought_audit)'],
    ARRAY['derivations', '061 (derivations)'],
    -- The withdrawal's re-queue reads both (the boyscout read: has_table_privilege
    -- raises on a table that does not exist).
    ARRAY['ob1_config', '006 (ob1_config)'],
    ARRAY['thought_work_claims', '015 (thought_work_claims)']];
  i int;
BEGIN
  FOR i IN 1 .. array_length(v_tables, 1) LOOP
    IF to_regclass(v_tables[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 162 needs %s; this schema lacks it', v_tables[i][2]),
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 162 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. thought_entities.mention_role
-- ---------------------------------------------------------------------------
ALTER TABLE thought_entities ADD COLUMN IF NOT EXISTS mention_role text;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'thought_entities'::regclass AND conname = 'thought_entities_mention_role_check') THEN
    ALTER TABLE thought_entities ADD CONSTRAINT thought_entities_mention_role_check
      CHECK (mention_role IS NULL OR mention_role IN ('author', 'recipient', 'cc', 'participant'));
  END IF;
END
$role$;
COMMENT ON COLUMN thought_entities.mention_role IS
  'What the entity is to the thought, when the pass that wrote the mention said: author, recipient, cc or participant; NULL for a plain mention (the extraction worker states none). One role per (thought, entity). Written through record_thought_entities from an entity''s `role`. Migration 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 2. thought_audit's actions: capture, update, delete, and mentions
-- ---------------------------------------------------------------------------
-- 008's CHECK was written inline, so Postgres named it; it is found by what it
-- reads rather than by that name, and replaced by one named here. Whatever
-- the old one was called, a re-apply finds this one and replaces it alike.
DO $act$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT c.conname FROM pg_constraint c
     WHERE c.conrelid = 'thought_audit'::regclass AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ~ '\maction\M' AND pg_get_constraintdef(c.oid) ~ '''capture'''
  LOOP
    EXECUTE format('ALTER TABLE thought_audit DROP CONSTRAINT %I', v_name);
  END LOOP;
  ALTER TABLE thought_audit ADD CONSTRAINT thought_audit_action_check
    CHECK (action IN ('capture', 'update', 'delete', 'mentions'));
END
$act$;
COMMENT ON COLUMN thought_audit.action IS
  'What the event did to the thought: capture, update or delete (008) — the three a fold projects onto the row — or mentions (162 / SMD-3339): a caller stated the thought''s entity mentions through record_thought_mentions, the row unmoved; its diff {key, added, removed, changed} names the entities by id, type, name, role and confidence.';

-- ---------------------------------------------------------------------------
-- 3. record_thought_entities — 141's body, carried, with the role, a REST
--    caller's names gated and no alias added (each change marked 162 below)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_thought_entities(
  p_thought_id          uuid,
  p_extraction_key      text,
  p_entities            jsonb,
  p_relations           jsonb DEFAULT '[]'::jsonb,
  p_content_fingerprint text  DEFAULT NULL,
  p_agent_id            uuid  DEFAULT NULL,
  -- 061: the pass's recipe — model, prompt version and hash, the windows —
  -- recorded beside the input's fingerprint in `derivations` (SMD-1731).
  -- NULL: the key alone, said to be undeclared.
  p_recipe              jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_current_fp text;
  v_exists     boolean;
  v_new        int := 0;
  v_mentions   int := 0;
  v_edges      int := 0;
  v_dropped    int := 0;
  v_ambiguous  int := 0;
  v_pruned     int := 0;
  v_entities   int := 0;
  v_refused    int := 0;
  v_retyped    int := 0;
  -- ob1:structured-wins (053): a `source:<system>` key is a structured pass.
  v_structured boolean := p_extraction_key LIKE 'source:%';
  -- 162 (SMD-3339): a REST caller's pass, `source:api:<source>`, keeps its
  -- rows as a set as every structured pass does, but its names go through
  -- 056's gate as an extraction's do: the caller is no source system stating
  -- its own labels, and its rows resolve to the entities the worker's would.
  v_gated      boolean := p_extraction_key NOT LIKE 'source:%' OR p_extraction_key LIKE 'source:api:%';
  -- 162: the mention roles, in the order one wins for an entity named twice.
  v_roles      text[]  := ARRAY['author', 'recipient', 'cc', 'participant'];
  v_bad_role   text;
  -- 162, review pass 6: a REST caller's pass adds no alias to a shared entity,
  -- its spelling included: no event records an alias, and a forget would
  -- leave it.
  v_api        boolean := p_extraction_key LIKE 'source:api:%';
  -- 061: whether rows stand under this key after the write, and whether
  -- this call wrote or removed any — the lineage row's two gates.
  v_standing   boolean;
  v_touched    int := 0;
  v_recipe     jsonb;
  v_recorded   jsonb;
BEGIN
  IF p_extraction_key IS NULL OR p_extraction_key = '' THEN
    RAISE EXCEPTION 'record_thought_entities: p_extraction_key must name the pass, e.g. extract:<model>@p1 or source:<system>';
  END IF;
  IF p_entities IS NULL OR jsonb_typeof(p_entities) <> 'array' THEN
    RAISE EXCEPTION 'record_thought_entities: p_entities must be a JSON array, got %', COALESCE(jsonb_typeof(p_entities), 'NULL');
  END IF;
  IF p_relations IS NOT NULL AND jsonb_typeof(p_relations) <> 'array' THEN
    RAISE EXCEPTION 'record_thought_entities: p_relations must be a JSON array, got %', jsonb_typeof(p_relations);
  END IF;
  IF p_recipe IS NOT NULL AND (jsonb_typeof(p_recipe) <> 'object' OR COALESCE(jsonb_typeof(p_recipe->'deterministic'), '') <> 'boolean') THEN
    RAISE EXCEPTION 'record_thought_entities: p_recipe must be a JSON object carrying a boolean "deterministic", got %', p_recipe;
  END IF;
  -- 162: an entity's `role`, when given, is one of the mention roles (a JSON
  -- null or no key is a plain mention). Refused whole, before anything is
  -- read or written: a role misspelt is the caller's mistake, not a mention.
  SELECT x->>'role' INTO v_bad_role
    FROM jsonb_array_elements(p_entities) x
   WHERE jsonb_typeof(x) = 'object' AND x ? 'role' AND jsonb_typeof(x->'role') <> 'null'
     AND (jsonb_typeof(x->'role') <> 'string' OR NOT (lower(btrim(x->>'role')) = ANY (v_roles)))
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'record_thought_entities: an entity''s role is one of author, recipient, cc, participant, or null; got %', v_bad_role;
  END IF;

  SELECT true, COALESCE(t.content_fingerprint, content_fingerprint_of(t.content))
    INTO v_exists, v_current_fp FROM thoughts t WHERE t.id = p_thought_id;
  IF v_exists IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  END IF;
  IF p_content_fingerprint IS NOT NULL AND v_current_fp IS DISTINCT FROM p_content_fingerprint THEN
    RETURN jsonb_build_object('ok', false, 'stale', true, 'error', 'STALE_CONTENT');
  END IF;

  CREATE TEMP TABLE IF NOT EXISTS _rte_mentions (
    name text, ntype text, nname text, confidence numeric(3,2), aliases text[], role text
  ) ON COMMIT DROP;
  DELETE FROM _rte_mentions WHERE true;
  -- ob1:name-gate (056): what the gate refuses and retypes, over the entities
  -- the insert below would otherwise have written — the same four
  -- conditions, one per answered (type, name): `hono/mcp` answered as a
  -- person and as a place is two retypes onto one tool. An
  -- extraction only: a structured pass states its names on the source's
  -- authority (a Linear label `2024` is a label) and is not gated. 162: a
  -- REST caller's pass is gated as an extraction is (v_gated).
  IF v_gated THEN
    SELECT count(DISTINCT (g.xtype, g.nname)) FILTER (WHERE g.ntype IS NULL),
           count(DISTINCT (g.xtype, g.nname)) FILTER (WHERE g.ntype <> g.xtype)
      INTO v_refused, v_retyped
      FROM (SELECT lower(btrim(x->>'type')) AS xtype, normalize_entity_name(x->>'name') AS nname,
                   entity_type_gate(x->>'name', lower(btrim(x->>'type'))) AS ntype
              FROM jsonb_array_elements(p_entities) x
             WHERE jsonb_typeof(x) = 'object'
               AND normalize_entity_name(x->>'name') IS NOT NULL
               AND length(btrim(x->>'name')) BETWEEN 1 AND 200
               AND lower(btrim(x->>'type')) IN ('person', 'organization', 'project', 'tool', 'topic', 'place')) g;
  END IF;
  INSERT INTO _rte_mentions (name, ntype, nname, confidence, aliases, role)
  SELECT DISTINCT ON (e.ntype, e.nname) e.name, e.ntype, e.nname, e.confidence, e.aliases, e.role
    FROM (
      SELECT btrim(x->>'name')                                            AS name,
             lower(btrim(x->>'type'))                                     AS xtype,
             CASE WHEN NOT v_gated THEN lower(btrim(x->>'type'))
                  ELSE entity_type_gate(x->>'name', lower(btrim(x->>'type'))) END AS ntype,
             normalize_entity_name(x->>'name')                            AS nname,
             LEAST(GREATEST(COALESCE((x->>'confidence')::numeric, 0.5), 0), 1)::numeric(3,2) AS confidence,
             COALESCE(ARRAY(SELECT DISTINCT btrim(a) FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(x->'aliases') = 'array' THEN x->'aliases' ELSE '[]'::jsonb END) a
               WHERE btrim(a) <> '' AND btrim(a) <> btrim(x->>'name') ORDER BY 1), '{}'::text[]) AS aliases,
             CASE WHEN jsonb_typeof(x->'role') = 'string' THEN lower(btrim(x->>'role')) END AS role
        FROM jsonb_array_elements(p_entities) x
       WHERE jsonb_typeof(x) = 'object'
    ) e
   WHERE e.nname IS NOT NULL
     AND length(e.name) BETWEEN 1 AND 200
     AND e.xtype IN ('person', 'organization', 'project', 'tool', 'topic', 'place')
     AND e.ntype IS NOT NULL
   ORDER BY e.ntype, e.nname, e.confidence DESC, array_position(v_roles, e.role) NULLS LAST;

  UPDATE _rte_mentions i
     SET nname   = en.normalized_name,
         aliases = CASE WHEN v_api THEN '{}'::text[] ELSE ARRAY(SELECT DISTINCT a FROM unnest(i.aliases || ARRAY[i.name]) a WHERE a <> en.name ORDER BY a) END,
         name    = en.name
    FROM ob1_entities en
   WHERE en.entity_type = i.ntype AND en.merged_from @> ARRAY[i.nname];
  DELETE FROM _rte_mentions a USING _rte_mentions b
   WHERE a.ntype = b.ntype AND a.nname = b.nname
     AND (a.confidence < b.confidence
          OR (a.confidence = b.confidence
              AND (COALESCE(array_position(v_roles, a.role), 5) > COALESCE(array_position(v_roles, b.role), 5)
                   OR (COALESCE(array_position(v_roles, a.role), 5) = COALESCE(array_position(v_roles, b.role), 5) AND a.ctid > b.ctid))));

  -- A structured pass re-stating what it stated before is not a new sighting:
  -- last_seen_at moves for an extraction (016's rule) and, for a structured
  -- pass, only where a mention is actually written below — so a sync pass
  -- over an unchanged ticket leaves the project entity's last_seen_at where
  -- it was and 029's stale_entities can still see it (053's third review
  -- pass, independent read).
  -- …and a structured pass that brings no new alias writes no entity row at
  -- all: without the WHERE, a no-op pass left a dead tuple per entity every
  -- five minutes on every stale ticket (053's fourth review pass). An extraction
  -- still moves last_seen_at, so it always writes.
  WITH up AS (
    INSERT INTO ob1_entities (entity_type, name, normalized_name, aliases)
    SELECT i.ntype, i.name, i.nname, i.aliases FROM _rte_mentions i
    ON CONFLICT (entity_type, normalized_name) DO UPDATE
      SET last_seen_at = CASE WHEN v_structured THEN ob1_entities.last_seen_at ELSE now() END,
          aliases = (SELECT ARRAY(SELECT DISTINCT a FROM unnest(
                       ob1_entities.aliases
                       || EXCLUDED.aliases
                       || CASE WHEN EXCLUDED.name <> ob1_entities.name THEN ARRAY[EXCLUDED.name] ELSE '{}'::text[] END
                     ) a WHERE a <> ob1_entities.name ORDER BY a))
      WHERE NOT v_structured
         OR (NOT v_api AND EXISTS (SELECT 1 FROM unnest(EXCLUDED.aliases || CASE WHEN EXCLUDED.name <> ob1_entities.name THEN ARRAY[EXCLUDED.name] ELSE '{}'::text[] END) a
                     WHERE a <> ob1_entities.name AND NOT (a = ANY(ob1_entities.aliases))))
    RETURNING (xmax = 0) AS created
  )
  SELECT count(*) FILTER (WHERE created) INTO v_new FROM up;
  SELECT count(*) INTO v_entities FROM _rte_mentions;

  -- The entities this call names, resolved.
  CREATE TEMP TABLE IF NOT EXISTS _rte_ids (id uuid) ON COMMIT DROP;
  DELETE FROM _rte_ids WHERE true;
  INSERT INTO _rte_ids
  SELECT en.id FROM _rte_mentions i JOIN ob1_entities en ON en.entity_type = i.ntype AND en.normalized_name = i.nname;

  -- Replace the calling pass's class of rows, remembering which entities
  -- they pointed at (the only candidates for pruning). An extraction replaces
  -- every extracted row, as 016 did. A structured pass is a SET: its own rows
  -- for entities it no longer names go, its own rows for entities it still
  -- names STAND (no delete-and-reinsert — the same set twice writes no row,
  -- as record_source_links's does), and what it newly names is inserted.
  -- Its edges are still replaced whole: no adapter states an entity relation
  -- yet, so the set rule for edges waits for the first that does.
  CREATE TEMP TABLE IF NOT EXISTS _rte_touched (id uuid) ON COMMIT DROP;
  DELETE FROM _rte_touched WHERE true;
  WITH d AS (
    DELETE FROM ob1_entity_edges
     WHERE thought_id = p_thought_id
       AND CASE WHEN v_structured THEN extraction_key = p_extraction_key ELSE extraction_key NOT LIKE 'source:%' END
    RETURNING from_entity_id, to_entity_id)
  INSERT INTO _rte_touched SELECT from_entity_id FROM d UNION SELECT to_entity_id FROM d;
  WITH d AS (
    DELETE FROM thought_entities
     WHERE thought_id = p_thought_id
       AND CASE WHEN v_structured
                THEN extraction_key = p_extraction_key AND entity_id NOT IN (SELECT id FROM _rte_ids)
                ELSE extraction_key NOT LIKE 'source:%' END
    RETURNING entity_id)
  INSERT INTO _rte_touched SELECT entity_id FROM d;

  -- On the same (thought, entity) the structured row stands: an extracted
  -- insert onto it does nothing, a structured insert onto an extracted row
  -- takes it over, and a structured insert onto its own standing row is no
  -- write at all — unless it states another role or confidence for it
  -- (162), which is a new statement of the mention: the row takes the role,
  -- the confidence and the clock. Another source's standing row is left as
  -- it is.
  CREATE TEMP TABLE IF NOT EXISTS _rte_new (id uuid) ON COMMIT DROP;
  DELETE FROM _rte_new WHERE true;
  WITH w AS (
    INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key, canonical_agent_id, mention_role)
    SELECT p_thought_id, en.id, i.confidence, p_extraction_key, p_agent_id, i.role
      FROM _rte_mentions i
      JOIN ob1_entities en ON en.entity_type = i.ntype AND en.normalized_name = i.nname
    ON CONFLICT (thought_id, entity_id) DO UPDATE
      SET confidence = EXCLUDED.confidence, extraction_key = EXCLUDED.extraction_key,
          canonical_agent_id = EXCLUDED.canonical_agent_id, extracted_at = now(),
          mention_role = EXCLUDED.mention_role
      WHERE thought_entities.extraction_key NOT LIKE 'source:%'
         OR (thought_entities.extraction_key = EXCLUDED.extraction_key
             AND (thought_entities.mention_role IS DISTINCT FROM EXCLUDED.mention_role
                  OR thought_entities.confidence IS DISTINCT FROM EXCLUDED.confidence))
    RETURNING entity_id)
  INSERT INTO _rte_new SELECT entity_id FROM w;
  SELECT count(*) INTO v_mentions FROM _rte_new;
  -- A mention a structured pass did write is a sighting.
  IF v_structured THEN
    UPDATE ob1_entities SET last_seen_at = now() WHERE id IN (SELECT id FROM _rte_new);
  END IF;

  WITH rel AS (
    SELECT r.relation, r.confidence, f.id AS from_id, t.id AS to_id,
           (f.id IS NOT NULL AND t.id IS NOT NULL AND f.id <> t.id) AS resolvable,
           ((SELECT count(*) FROM _rte_mentions i WHERE i.nname = r.nfrom) > 1
             OR (SELECT count(*) FROM _rte_mentions i WHERE i.nname = r.nto) > 1) AS ambiguous
      FROM (
        SELECT lower(btrim(x->>'relation')) AS relation,
               LEAST(GREATEST(COALESCE((x->>'confidence')::numeric, 0.5), 0), 1)::numeric(3,2) AS confidence,
               normalize_entity_name(x->>'from') AS nfrom,
               normalize_entity_name(x->>'to')   AS nto
          FROM jsonb_array_elements(COALESCE(p_relations, '[]'::jsonb)) x
         WHERE jsonb_typeof(x) = 'object'
      ) r
      LEFT JOIN LATERAL (
        SELECT en.id FROM _rte_mentions i JOIN ob1_entities en ON en.entity_type = i.ntype AND en.normalized_name = i.nname
         WHERE i.nname = r.nfrom
         ORDER BY i.confidence DESC, array_position(ARRAY['person','organization','project','tool','topic','place'], i.ntype) LIMIT 1) f ON true
      LEFT JOIN LATERAL (
        SELECT en.id FROM _rte_mentions i JOIN ob1_entities en ON en.entity_type = i.ntype AND en.normalized_name = i.nname
         WHERE i.nname = r.nto
         ORDER BY i.confidence DESC, array_position(ARRAY['person','organization','project','tool','topic','place'], i.ntype) LIMIT 1) t ON true
     WHERE r.relation IN ('works_on', 'uses', 'member_of', 'located_in', 'depends_on', 'related_to', 'co_occurs_with')
  ),
  ins AS (
    INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key, canonical_agent_id)
    SELECT DISTINCT ON (fid, tid, relation) p_thought_id, fid, tid, relation, confidence, p_extraction_key, p_agent_id
      FROM (
        SELECT relation, confidence,
               CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN LEAST(from_id, to_id) ELSE from_id END AS fid,
               CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN GREATEST(from_id, to_id) ELSE to_id END AS tid
          FROM rel WHERE resolvable
      ) o
     ORDER BY fid, tid, relation, confidence DESC
    ON CONFLICT (thought_id, from_entity_id, to_entity_id, relation) DO UPDATE
      SET confidence = EXCLUDED.confidence, extraction_key = EXCLUDED.extraction_key,
          canonical_agent_id = EXCLUDED.canonical_agent_id, extracted_at = now()
      WHERE ob1_entity_edges.extraction_key NOT LIKE 'source:%'
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM ins),
         (SELECT count(*) FROM rel WHERE NOT resolvable),
         (SELECT count(*) FROM rel WHERE resolvable AND ambiguous)
    INTO v_edges, v_dropped, v_ambiguous;

  PERFORM 1 FROM ob1_entities en WHERE en.id IN (SELECT id FROM _rte_touched) FOR UPDATE;
  WITH gone AS (
    DELETE FROM ob1_entities en
     WHERE en.id IN (SELECT id FROM _rte_touched)
       AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.entity_id = en.id)
       AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges g WHERE g.from_entity_id = en.id OR g.to_entity_id = en.id)
       -- 141: an entity with an open priority statement is no orphan.
       AND NOT ob1_entity_has_open_priority(en.id)
    RETURNING 1
  )
  SELECT count(*) INTO v_pruned FROM gone;

  -- ob1:derivation-recorded-with-its-artifact — a CONTRACT SENTINEL, not prose
  -- (the 014 convention); preflight's `lineage` reads it. 061: the pass's
  -- lineage row commits with its rows (SMD-1731) and carries the INPUT'S
  -- FINGERPRINT the stale check above compared and 016 never stored (the
  -- ADR's half a key, closed). A structured pass that wrote and removed
  -- nothing (the same set twice) leaves its row where it was, as it leaves
  -- last_seen_at (053's fourth review pass) — unless its RECIPE moved,
  -- which SMD-1732's rebuild reads (cold read, first review pass); an
  -- extraction always writes and always records. Then the thought's
  -- lineage rows are aligned to what STANDS, not to this pass's key: a row
  -- under a key with no mention and no edge left goes — the extracted class
  -- this extraction replaced above, this pass's own on an empty set (the
  -- take at 053 pruning an old holder, an extraction the gate refused
  -- whole: no artifact, no row), and what a pass racing this one under
  -- another key left standing: its DELETE above does not see rows the
  -- other committed after its snapshot, so they stand (016's race), and a
  -- delete by KEY took their lineage row with them — a start refused for
  -- a race the schema allows (cold read, third review pass).
  SELECT count(*) INTO v_touched FROM _rte_touched;
  v_recipe := COALESCE(p_recipe, jsonb_build_object('deterministic', v_structured, 'key', p_extraction_key, 'declared', false));
  SELECT d.recipe INTO v_recorded FROM derivations d
   WHERE d.artifact_kind = 'entities' AND d.artifact_id = p_thought_id AND d.produced_by = p_extraction_key;
  v_standing := EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = p_thought_id AND m.extraction_key = p_extraction_key)
             OR EXISTS (SELECT 1 FROM ob1_entity_edges g WHERE g.thought_id = p_thought_id AND g.extraction_key = p_extraction_key);
  IF v_standing AND (NOT v_structured OR v_mentions > 0 OR v_edges > 0 OR v_touched > 0 OR v_recorded IS DISTINCT FROM v_recipe) THEN
    PERFORM ob1_record_derivation('entities', p_thought_id, ARRAY[p_thought_id],
                                  ARRAY[COALESCE(p_content_fingerprint, v_current_fp)], p_extraction_key,
                                  v_recipe, p_agent_id);
  END IF;
  DELETE FROM derivations d
   WHERE d.artifact_kind = 'entities' AND d.artifact_id = p_thought_id
     AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = p_thought_id AND m.extraction_key = d.produced_by)
     AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges g WHERE g.thought_id = p_thought_id AND g.extraction_key = d.produced_by);

  RETURN jsonb_build_object(
    'ok', true, 'stale', false,
    'entities', v_entities, 'new_entities', v_new, 'mentions', v_mentions,
    'edges', v_edges, 'dropped_relations', v_dropped, 'ambiguous_relations', v_ambiguous,
    'pruned_entities', v_pruned, 'refused_entities', v_refused, 'retyped_entities', v_retyped);
END;
$$;

COMMENT ON FUNCTION record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb) IS
  'Writes one thought''s entities and relations atomically (016), with 053''s resolution rule and 056''s name gate. An extraction''s entities are written under entity_type_gate()''s type: a number or a type-vocabulary word is refused (not written, and a relation naming it dropped and counted), an identifier-shaped person or place retyped to project or tool; a structured pass is not gated. An extraction_key `source:<system>` is a structured pass (the source''s own project, labels, members — no model call) that keeps its own rows as a set — the same set twice writes nothing, and moves no last_seen_at; an `extract:*` pass replaces only extracted rows; and where both name one (thought, entity) or (thought, from, to, relation) the structured row stands — an extracted insert onto it does nothing, a structured insert onto an extracted row takes it over. Entities upserted by (type, normalised name); a relation naming an unlisted entity is dropped and counted; entities left unreferenced are pruned. p_content_fingerprint NULL skips the stale check. Since 061 the pass''s lineage row is written with its rows in `derivations` (artifact_kind entities, the thought''s id, produced_by the key): the input''s fingerprint as checked, p_recipe (the model, prompt version and hash, the windows — or the key alone, marked undeclared, when NULL), replaced under the pass''s own rule; no rows standing under the key, no lineage row. Returns {ok, stale, entities, new_entities, mentions, edges, dropped_relations, ambiguous_relations, pruned_entities, refused_entities, retyped_entities}. Migrations 016, 053, 056, 061 / SMD-947, SMD-1867, SMD-1935, SMD-1731. Since 141 an entity with an open priority statement, or one an open statement takes its due time from, is not pruned (ob1_entity_has_open_priority). Migration 141 / SMD-4241. Since 162 an entity may carry a `role` (author, recipient, cc, participant; absent or null a plain mention; any other value refused before anything is written), stored as thought_entities.mention_role: one role per (thought, entity), an entity named twice keeping the higher confidence and then the role first in that list; a structured pass that states another role or confidence for its own standing row rewrites the row (and that counts as a mention written), the same set twice still writing nothing. A `source:api:<source>` key — a REST caller''s, through record_thought_mentions — is a structured pass whose names go through the gate as an extraction''s do, and which adds no alias to an entity (its spelling included). Migration 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 4. record_thought_mentions — a caller's mentions, and the event naming them
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_thought_mentions(
  p_thought  uuid,
  p_source   text,
  p_mentions jsonb,
  p_actor    jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_key     text;
  v_meta    jsonb;
  v_before  jsonb;
  v_after   jsonb;
  v_res     jsonb;
  v_added   jsonb;
  v_removed jsonb;
  v_changed jsonb;
  v_diff    jsonb;
  v_ev      uuid;
  v_bad     record;
  v_lock_was text;
  v_requeued int := 0;
  v_extracted jsonb;
  v_out     jsonb;
BEGIN
  -- 005's guard, for the actor as the write functions read it.
  IF p_actor IS NOT NULL AND jsonb_typeof(p_actor) <> 'object' THEN
    RAISE EXCEPTION
      'record_thought_mentions: p_actor must be a JSON object, got %. A client that binds a JS string to a jsonb parameter double-encodes it — pass an object, or cast explicitly.',
      jsonb_typeof(p_actor);
  END IF;
  IF p_source IS NULL OR p_source !~ '^[a-z][a-z0-9_-]{0,62}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_SOURCE',
      'message', 'source is one lower-case word of at most 63 characters: a letter, then letters, digits, _ or -');
  END IF;
  IF p_mentions IS NULL OR jsonb_typeof(p_mentions) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_MENTIONS', 'message', 'mentions is a JSON array');
  END IF;
  IF jsonb_array_length(p_mentions) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_MENTIONS',
      'message', format('at most 200 mentions in one call, got %s', jsonb_array_length(p_mentions)));
  END IF;
  -- Each mention whole, the first fault named with its place: a caller's set
  -- is its statement, and none of it is written when part is malformed. A
  -- test that casts or walks a value sits behind a CASE on its type: CASE
  -- evaluates in order, where AND and OR promise no order, and a string
  -- confidence cast to numeric would raise rather than be refused.
  SELECT b.i, b.why INTO v_bad
    FROM (SELECT x.o - 1 AS i, CASE
           WHEN jsonb_typeof(x.e) <> 'object' THEN 'is not an object'
           -- No aliases (review pass 5): record_thought_entities folds them
           -- into the shared entity, where no event records them and a
           -- forget of this thought would leave them.
           WHEN EXISTS (SELECT 1 FROM jsonb_object_keys(x.e) k WHERE k NOT IN ('name', 'type', 'confidence', 'role'))
             THEN 'has a key other than name, type, confidence and role'
           WHEN jsonb_typeof(x.e->'name') IS DISTINCT FROM 'string' OR length(btrim(x.e->>'name')) NOT BETWEEN 1 AND 200
             THEN 'needs a name of 1 to 200 characters'
           WHEN normalize_entity_name(x.e->>'name') IS NULL THEN 'has a name that normalises to nothing'
           WHEN jsonb_typeof(x.e->'type') IS DISTINCT FROM 'string'
             OR lower(btrim(x.e->>'type')) NOT IN ('person', 'organization', 'project', 'tool', 'topic', 'place')
             THEN 'needs a type: person, organization, project, tool, topic or place'
           WHEN CASE COALESCE(jsonb_typeof(x.e->'confidence'), 'null')
                  WHEN 'null' THEN false
                  WHEN 'number' THEN (x.e->>'confidence')::numeric NOT BETWEEN 0 AND 1
                  ELSE true END
             THEN 'has a confidence that is not a number from 0 to 1'
           WHEN CASE COALESCE(jsonb_typeof(x.e->'role'), 'null')
                  WHEN 'null' THEN false
                  WHEN 'string' THEN lower(btrim(x.e->>'role')) NOT IN ('author', 'recipient', 'cc', 'participant')
                  ELSE true END
             THEN 'has a role other than author, recipient, cc and participant'
         END AS why
          FROM jsonb_array_elements(p_mentions) WITH ORDINALITY AS x(e, o)) b
   WHERE b.why IS NOT NULL
   ORDER BY b.i
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_MENTIONS', 'index', v_bad.i,
      'message', format('mention %s %s', v_bad.i, v_bad.why));
  END IF;

  v_key := 'source:api:' || p_source;
  v_lock_was := current_setting('lock_timeout');
  -- The write in one block, every lock wait in it bounded (review passes 5
  -- and 6): this call holds the supersession lock while it waits for the
  -- thought's row and for entity rows, and every delete, forget and
  -- acceptance on the brain waits behind it meanwhile. A second at most per
  -- wait (the caller's own lock_timeout where shorter); a wait that runs out
  -- rolls the block back whole, the supersession lock, the caller's actor
  -- setting and any row written with it, and answers BUSY.
  BEGIN
    PERFORM set_config('lock_timeout',
      CASE WHEN v_lock_was <> '0' AND v_lock_was::interval < interval '1 second' THEN v_lock_was ELSE '1s' END, true);
    -- Transaction-local, as the write functions set it (008): the append reads
    -- the caller from here, and record_thought_entities' agent id with it.
    IF p_actor IS NOT NULL THEN
      PERFORM set_config('ob1.actor', p_actor::text, true);
    END IF;
    -- The supersession lock first, as forget_thought, delete_thought and an
    -- acceptance take it (review pass 3): this writer holds the row below while
    -- record_thought_entities locks entities, and a forget locks the entities
    -- of the thought it forgets before the thoughts citing or succeeding it —
    -- a statement on one of those, naming one of those entities, deadlocked
    -- against it. Held, none of them runs beside this call.
    PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));
    -- The row locked as update_thought locks it (092's ob1_note_recapture
    -- does the same): an edit's event and this one are serialised, so an edit
    -- in flight never finds a later event on its thought when it projects
    -- (060's latest-event rule, OB002). A merge takes no thought lock: one
    -- committing during the call moves an entity between the two reads below.
    SELECT metadata INTO v_meta FROM thoughts WHERE id = p_thought FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      v_out := jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'id', p_thought, 'message', format('no thought %s', p_thought));
    ELSE
      v_before := (SELECT COALESCE(jsonb_agg(jsonb_build_object('entity_id', m.entity_id, 'type', en.entity_type, 'name', en.name, 'role', m.mention_role, 'confidence', m.confidence)
                                             ORDER BY en.entity_type, en.normalized_name), '[]'::jsonb)
                     FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id
                    WHERE m.thought_id = p_thought AND m.extraction_key = v_key);
      -- The rows a pass that is no source's holds on the thought, by entity:
      -- one the caller names below it takes over (053's rule), and the
      -- event's added entry says so, took_over (review pass 6). An audit
      -- fact only: since review pass 7 the re-queue below reads none of it.
      v_extracted := (SELECT COALESCE(jsonb_object_agg(m.entity_id::text, m.extraction_key), '{}'::jsonb)
                        FROM thought_entities m
                       WHERE m.thought_id = p_thought AND m.extraction_key NOT LIKE 'source:%');
      v_res := record_thought_entities(p_thought, v_key, p_mentions, '[]'::jsonb, NULL, ob1_actor_agent_id(),
                                       jsonb_build_object('deterministic', true, 'system', 'api:' || p_source, 'key', v_key));
      IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN
        v_out := v_res;
      ELSE
        v_after := (SELECT COALESCE(jsonb_agg(jsonb_build_object('entity_id', m.entity_id, 'type', en.entity_type, 'name', en.name, 'role', m.mention_role, 'confidence', m.confidence)
                                              ORDER BY en.entity_type, en.normalized_name), '[]'::jsonb)
                      FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id
                     WHERE m.thought_id = p_thought AND m.extraction_key = v_key);

        SELECT COALESCE(jsonb_agg(a.e || CASE WHEN v_extracted ? (a.e->>'entity_id')
                                              THEN jsonb_build_object('took_over', v_extracted->(a.e->>'entity_id')) ELSE '{}'::jsonb END
                                  ORDER BY a.o), '[]'::jsonb) INTO v_added
          FROM jsonb_array_elements(v_after) WITH ORDINALITY AS a(e, o)
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_before) b(e) WHERE b.e->'entity_id' = a.e->'entity_id');
        SELECT COALESCE(jsonb_agg(b.e ORDER BY b.o), '[]'::jsonb) INTO v_removed
          FROM jsonb_array_elements(v_before) WITH ORDINALITY AS b(e, o)
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_after) a(e) WHERE a.e->'entity_id' = b.e->'entity_id');
        -- A change: the same entity under this key, re-stated with another
        -- role or confidence (record_thought_entities rewrites its own row
        -- for either).
        SELECT COALESCE(jsonb_agg((a.e - 'role' - 'confidence')
                                  || jsonb_build_object('role', jsonb_build_object('before', b.e->'role', 'after', a.e->'role'),
                                                        'confidence', jsonb_build_object('before', b.e->'confidence', 'after', a.e->'confidence')) ORDER BY a.o), '[]'::jsonb)
          INTO v_changed
          FROM jsonb_array_elements(v_after) WITH ORDINALITY AS a(e, o)
          JOIN jsonb_array_elements(v_before) b(e) ON b.e->'entity_id' = a.e->'entity_id'
         WHERE b.e->'role' IS DISTINCT FROM a.e->'role' OR b.e->'confidence' IS DISTINCT FROM a.e->'confidence';

        -- Any withdrawal sends the thought's extraction back to the pool
        -- (review passes 5 to 7): the extraction may have named the entity,
        -- and its row is gone with the caller's — taken over by this source,
        -- or dropped under 053's rule because some source's structured row
        -- held the entity when the extraction ran. What the brain keeps
        -- cannot tell a mention only the caller held from one the extraction
        -- named too (a dropped statement is kept nowhere), so a withdrawal
        -- costs one re-extraction of the thought. The recorded key's row
        -- only (ob1_config.entity_extraction_key, as 016's trigger and
        -- rebuild_derived re-queue), and only a succeeded one: a claimed row
        -- is a worker's live lease, and a failed one is the operator's to
        -- return (015, --retry-failed). Only where the caller may update the
        -- claims and read ob1_config; else none goes back.
        IF v_removed <> '[]'::jsonb
           AND has_table_privilege('thought_work_claims', 'UPDATE') AND has_table_privilege('ob1_config', 'SELECT') THEN
          WITH back AS (
            UPDATE thought_work_claims c
               SET status = 'pending', ttl_expires_at = NULL, attempt_count = 0,
                   last_error = NULL, finished_at = NULL, enqueued_at = now(), worker_id = NULL
             WHERE c.thought_id = p_thought AND c.status = 'succeeded'
               AND c.work_type = (SELECT NULLIF(value, '') FROM ob1_config WHERE key = 'entity_extraction_key')
            RETURNING 1)
          SELECT count(*) INTO v_requeued FROM back;
        END IF;

        -- The event, when the set moved: the caller's statement on the
        -- thought's log (the maintainer, 2026-12-11), its lists only where
        -- they hold one.
        IF v_added <> '[]'::jsonb OR v_removed <> '[]'::jsonb OR v_changed <> '[]'::jsonb THEN
          v_diff := jsonb_build_object('key', v_key)
                 || CASE WHEN v_added   <> '[]'::jsonb THEN jsonb_build_object('added', v_added)     ELSE '{}'::jsonb END
                 || CASE WHEN v_removed <> '[]'::jsonb THEN jsonb_build_object('removed', v_removed) ELSE '{}'::jsonb END
                 || CASE WHEN v_changed <> '[]'::jsonb THEN jsonb_build_object('changed', v_changed) ELSE '{}'::jsonb END;
          v_ev := ob1_append_thought_event(p_thought, 'mentions', v_meta->>'source', v_diff, NULL);
        END IF;

        v_out := jsonb_build_object(
          'ok', true, 'id', p_thought, 'source', p_source, 'key', v_key,
          'added', jsonb_array_length(v_added), 'removed', jsonb_array_length(v_removed), 'changed', jsonb_array_length(v_changed),
          'mentions', jsonb_array_length(v_after),
          -- Named, resolved, and not standing under this key: another
          -- source's row holds the (thought, entity) and stands (053's rule).
          'held_elsewhere', GREATEST(COALESCE((v_res->>'entities')::int, 0) - jsonb_array_length(v_after), 0),
          'took_over', (SELECT count(*)::int FROM jsonb_array_elements(v_added) a(e) WHERE a.e ? 'took_over'),
          'new_entities', COALESCE((v_res->>'new_entities')::int, 0),
          'refused', COALESCE((v_res->>'refused_entities')::int, 0),
          'retyped', COALESCE((v_res->>'retyped_entities')::int, 0),
          'pruned_entities', COALESCE((v_res->>'pruned_entities')::int, 0),
          'requeued', v_requeued,
          'event', v_ev);
      END IF;
    END IF;
  EXCEPTION WHEN lock_not_available THEN
    -- The block rolled back: no row, no event, no lock and no setting of its.
    RETURN jsonb_build_object('ok', false, 'error', 'BUSY', 'id', p_thought,
      'message', 'another write holds this thought or an entity it names; nothing was written, try again');
  END;
  PERFORM set_config('lock_timeout', v_lock_was, true);
  RETURN v_out;
END;
$$;

COMMENT ON FUNCTION record_thought_mentions(uuid, text, jsonb, jsonb) IS
  'A caller''s statement of one thought''s entity mentions from one source (SMD-3339): p_mentions the whole set, each {name, type, confidence?, role?} as record_thought_entities reads it (no aliases, which would fold into the shared entity, recorded in no event), at most 200; recorded under the key source:api:<p_source> (a structured pass: a set, kept from extraction, the same set twice writing nothing, unless another source holding one of its entities has withdrawn it since, when the repeat records it; its names gated as an extraction''s), so naming fewer removes the rest under that source and an empty set clears them. The supersession advisory lock is taken first (as forget_thought, delete_thought and an acceptance take it: a forget locks entities before the thoughts it touches, so a statement holding a thought''s row while it waits for an entity deadlocked against it), then the thought''s row FOR NO KEY UPDATE, as update_thought locks it; every lock wait in the call is a second at most (the caller''s lock_timeout where shorter), and one that runs out rolls the call back whole, its locks with it, and answers BUSY; statements of mentions are serialised with one another and with those writers. When the set moved, one thought_audit event, action mentions, is appended under p_actor (008''s envelope): diff {key, added, removed, changed}, each entry {entity_id, type, name, role, confidence} (a change''s role and confidence each {before, after}: another role or confidence for an entity already stated is a change; an added entry that took over a pass''s row also took_over, that pass''s key), a list present only when it holds one. Answers {ok: true, id, source, key, added, removed, changed (counts), mentions (standing under the key), held_elsewhere (named, but another source''s row on the entity stands), new_entities, refused, retyped (the gate), pruned_entities, took_over (added entries that took over a pass''s row), requeued (1 when the call withdrew a mention and the thought''s succeeded claim under the recorded extraction key went back to the pool, where the caller may: the extraction may have named the entity, and its row is gone with the caller''s; else 0), event (the audit id, or null when nothing moved)}; {ok: false, error: BAD_SOURCE | BAD_MENTIONS (with index) | NOT_FOUND (with id) | BUSY (with id), message}. A merge of one of its entities committing during the call shows in the event as that entity removed and its survivor added. SECURITY INVOKER: the caller needs the capture group and the extraction group (a plain migrate.ts --grant issues both). Migration 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 5. ob1_thought_events_in_order — 095's body, the mentions events left out
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_thought_events_in_order(p_thoughts uuid[] DEFAULT NULL)
RETURNS SETOF thought_audit
LANGUAGE sql
STABLE
AS $$
  SELECT a.*
    FROM (SELECT * FROM thought_audit WHERE p_thoughts IS NOT NULL AND thought_id = ANY(p_thoughts) AND action <> 'mentions'
          UNION ALL
          SELECT * FROM thought_audit WHERE p_thoughts IS NULL AND action <> 'mentions') a,
         (SELECT COALESCE((SELECT c.value::timestamptz FROM ob1_config c WHERE c.key = 'audit_seq_exact_since'), 'infinity'::timestamptz) AS b) k
   ORDER BY (a.created_at >= k.b), CASE WHEN a.created_at >= k.b THEN NULL ELSE a.created_at END, a.seq
$$;

COMMENT ON FUNCTION ob1_thought_events_in_order(uuid[]) IS
  'The log in the order a fold replays it (SMD-1997, step 2): every thought_audit row — or the rows of the thoughts named — but a mentions event (162: it records who stated a thought''s entity mentions and moves nothing on the row, so a fold has nothing to project from it), with the rows before ob1_config.audit_seq_exact_since first, by (created_at, seq), then the rows since, by seq alone (055''s rule: seq is exact insertion order since 050 and heap order before; created_at is the transaction''s clock and inverts a row''s history). The one copy of the rule; ob1_project_thought_event with p_replay walks it, and ticket_status_inputs reads a ticket''s statuses through it. A list is read by thought_audit_thought_id_idx, whatever the plan (095). Migration 060 / SMD-2116; index-friendly, 095 / SMD-2540; the mentions events left out, 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 6. ob1_audit_redacted_diff — 139's body, with a mentions arm
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_audit_redacted_diff(p_diff jsonb, p_action text)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  -- Every text the diff rule (055) records becomes the marker, every metadata
  -- object {"forgotten": true}: the types kept, so a reader of the log meets
  -- the shape it knows. Ids, fingerprints, the vector's presence and times
  -- stay. A capture gains the marker as its content whatever it held, so the
  -- payload amendment, which never changes a content once set, can never fill
  -- it again.
  WITH d AS (SELECT CASE WHEN jsonb_typeof(p_diff) = 'object' THEN p_diff ELSE '{}'::jsonb END AS d),
       m AS (SELECT '"[forgotten]"'::jsonb AS t, '{"forgotten": true}'::jsonb AS o)
  SELECT CASE p_action
    WHEN 'capture' THEN
      d.d || jsonb_build_object('content', m.t)
          || CASE WHEN d.d ? 'metadata' AND d.d->'metadata' <> 'null'::jsonb THEN jsonb_build_object('metadata', m.o) ELSE '{}'::jsonb END
    WHEN 'update' THEN
      d.d
      || CASE WHEN jsonb_typeof(d.d->'content') = 'object' THEN jsonb_build_object('content',
           (d.d->'content')
           || CASE WHEN (d.d->'content') ? 'before' AND d.d->'content'->'before' <> 'null'::jsonb THEN jsonb_build_object('before', m.t) ELSE '{}'::jsonb END
           || CASE WHEN (d.d->'content') ? 'after'  AND d.d->'content'->'after'  <> 'null'::jsonb THEN jsonb_build_object('after',  m.t) ELSE '{}'::jsonb END)
         WHEN d.d ? 'content' THEN jsonb_build_object('content', m.t) ELSE '{}'::jsonb END
      || CASE WHEN jsonb_typeof(d.d->'metadata') = 'object' AND ((d.d->'metadata') ? 'before' OR (d.d->'metadata') ? 'after') THEN jsonb_build_object('metadata',
           (d.d->'metadata')
           || CASE WHEN (d.d->'metadata') ? 'before' AND d.d->'metadata'->'before' <> 'null'::jsonb THEN jsonb_build_object('before', m.o) ELSE '{}'::jsonb END
           || CASE WHEN (d.d->'metadata') ? 'after'  AND d.d->'metadata'->'after'  <> 'null'::jsonb THEN jsonb_build_object('after',  m.o) ELSE '{}'::jsonb END)
         WHEN d.d ? 'metadata' AND d.d->'metadata' <> 'null'::jsonb THEN jsonb_build_object('metadata', m.o) ELSE '{}'::jsonb END
    -- 162: a mentions event's entity names, each the marker, and its entity
    -- ids null: an entity another thought still mentions outlives the forget,
    -- and its id would name it again. The types, roles and confidences stay.
    WHEN 'mentions' THEN
      d.d || COALESCE((SELECT jsonb_object_agg(k.k, (
                 SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(x.e) = 'object' AND x.e ? 'name' AND x.e->'name' <> 'null'::jsonb
                                                THEN x.e || jsonb_build_object('name', m.t, 'entity_id', NULL) ELSE x.e END ORDER BY x.o), '[]'::jsonb)
                   FROM jsonb_array_elements(d.d->k.k) WITH ORDINALITY AS x(e, o)))
               FROM unnest(ARRAY['added', 'removed', 'changed']) AS k(k)
              WHERE jsonb_typeof(d.d->k.k) = 'array'), '{}'::jsonb)
    ELSE
      d.d
      || CASE WHEN d.d ? 'previous_content'  AND d.d->'previous_content'  <> 'null'::jsonb THEN jsonb_build_object('previous_content',  m.t) ELSE '{}'::jsonb END
      || CASE WHEN d.d ? 'previous_metadata' AND d.d->'previous_metadata' <> 'null'::jsonb THEN jsonb_build_object('previous_metadata', m.o) ELSE '{}'::jsonb END
  END
  FROM d, m
$$;
COMMENT ON FUNCTION ob1_audit_redacted_diff(jsonb, text) IS
  'What forget_thought''s redaction leaves of a thought_audit diff (migration 139 / SMD-1723): a capture''s content the marker ''[forgotten]'' (always, so the payload amendment can never fill it) and its metadata {"forgotten": true}; an update''s content and metadata before and after, each that held a value, the same; a tombstone''s previous_content and previous_metadata the same. Ids (derived_from, supersedes), fingerprints, the vector''s presence and times are kept. Since 162 a mentions event''s entity names (in added, removed and changed) the marker too and their entity ids null — an entity another thought still mentions outlives the forget, and its id would name it — the types, roles and confidences kept (migration 162 / SMD-3339). The redact amendment of thought_audit_refuse_mutation holds an UPDATE to exactly this.';

-- ---------------------------------------------------------------------------
-- 7. thought_changes — 052's body, mentions among its actions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_changes(
  p_since     timestamptz DEFAULT NULL,
  p_after     uuid        DEFAULT NULL,
  p_agent     text        DEFAULT NULL,
  p_not_agent text        DEFAULT NULL,
  p_actions   text[]      DEFAULT NULL,
  p_limit     int         DEFAULT 50
)
RETURNS TABLE (
  id                uuid,
  created_at        timestamptz,
  action            text,
  thought_id        uuid,
  actor_name        text,
  actor_kind        text,
  origin            text,
  source            text,
  present           boolean,
  head              text,
  changed           text[],
  metadata_keys     text[],
  supersedes_before uuid,
  supersedes_after  uuid,
  derivation        boolean
)
LANGUAGE plpgsql
STABLE
ROWS 50
AS $$
DECLARE
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 201);
  v_ts    timestamptz;
  v_id    uuid;
  v_bad   text;
  v_ids   uuid[];
BEGIN
  -- Every column reference below is qualified: the RETURNS TABLE names are
  -- variables in this scope, and a bare `id` or `created_at` is ambiguous.
  IF p_since IS NOT NULL AND p_after IS NOT NULL THEN
    RAISE EXCEPTION 'thought_changes: pass a time (p_since) or a cursor (p_after), not both'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_actions IS NOT NULL THEN
    SELECT u.x INTO v_bad FROM unnest(p_actions) AS u(x)
     WHERE u.x IS NULL OR u.x NOT IN ('capture', 'update', 'delete', 'mentions') LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'thought_changes: unknown action %; the actions are capture, update, delete and mentions', COALESCE(v_bad, 'NULL')
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  IF p_after IS NOT NULL THEN
    SELECT a.created_at, a.id INTO v_ts, v_id FROM thought_audit a WHERE a.id = p_after;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'thought_changes: no audit row %; a cursor is the id the previous page ended with', p_after
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;

  -- The page: ids only, by the bound and the three filters — one statement per
  -- kind of bound (none, a cursor, a time), so the bound is a plain index
  -- condition on 008's created_at btree under ANY plan. One statement with
  -- `(p_since IS NULL OR …) AND (v_ts IS NULL OR …)` keeps the condition only
  -- while the plan cache picks custom plans (it did, over seven calls at 2k
  -- and 100k audit rows — the generic estimate priced far above); under a
  -- generic plan (plan_cache_mode = force_generic_plan, or a data shape that
  -- prices one below the custom plans) it walks the index from the oldest row
  -- and filters: measured 98 ms against 0.03 ms for these shapes at 100k
  -- rows (second review pass; measured in the third). The three filters are
  -- spelled three times; the projection below is the one copy that matters.
  IF p_since IS NULL AND p_after IS NULL THEN
    SELECT array_agg(p.aid) INTO v_ids FROM (
      SELECT a.id AS aid FROM thought_audit a
       WHERE (p_agent IS NULL OR a.actor_name = p_agent)
         AND (p_not_agent IS NULL OR a.actor_name IS DISTINCT FROM p_not_agent)
         AND (p_actions IS NULL OR a.action = ANY (p_actions))
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT v_limit) p;
  ELSIF p_after IS NOT NULL THEN
    SELECT array_agg(p.aid) INTO v_ids FROM (
      SELECT a.id AS aid FROM thought_audit a
       WHERE (p_agent IS NULL OR a.actor_name = p_agent)
         AND (p_not_agent IS NULL OR a.actor_name IS DISTINCT FROM p_not_agent)
         AND (p_actions IS NULL OR a.action = ANY (p_actions))
         AND (a.created_at, a.id) > (v_ts, v_id)
       ORDER BY a.created_at, a.id
       LIMIT v_limit) p;
  ELSE
    SELECT array_agg(p.aid) INTO v_ids FROM (
      SELECT a.id AS aid FROM thought_audit a
       WHERE (p_agent IS NULL OR a.actor_name = p_agent)
         AND (p_not_agent IS NULL OR a.actor_name IS DISTINCT FROM p_not_agent)
         AND (p_actions IS NULL OR a.action = ANY (p_actions))
         AND a.created_at >= p_since
       ORDER BY a.created_at, a.id
       LIMIT v_limit) p;
  END IF;

  RETURN QUERY
    SELECT a.id, a.created_at, a.action, a.thought_id, a.actor_name, a.actor_kind, a.origin, a.source,
           t.id IS NOT NULL,
           left(CASE a.action
                  WHEN 'capture' THEN t.content
                  -- 162: the thought whose mentions were stated, as it reads now.
                  WHEN 'mentions' THEN t.content
                  WHEN 'update'  THEN a.diff->'content'->>'after'
                  ELSE                a.diff->>'previous_content'
                END, 240),
           CASE WHEN a.action = 'update' AND jsonb_typeof(a.diff) = 'object'
                THEN (SELECT array_agg(k.k ORDER BY k.k) FROM jsonb_object_keys(a.diff) AS k(k))
                -- 162: which of a mentions event's lists it holds — added, changed, removed.
                WHEN a.action = 'mentions' AND jsonb_typeof(a.diff) = 'object'
                THEN (SELECT array_agg(k.k ORDER BY k.k) FROM jsonb_object_keys(a.diff) AS k(k)
                       WHERE k.k IN ('added', 'removed', 'changed')) END,
           CASE WHEN a.action = 'update'
                 AND jsonb_typeof(a.diff->'metadata'->'before') = 'object'
                 AND jsonb_typeof(a.diff->'metadata'->'after')  = 'object'
                THEN (SELECT array_agg(ks.k ORDER BY ks.k)
                        FROM (SELECT jsonb_object_keys(a.diff->'metadata'->'before') AS k
                              UNION
                              SELECT jsonb_object_keys(a.diff->'metadata'->'after')) ks
                       WHERE (a.diff->'metadata'->'before'->ks.k) IS DISTINCT FROM (a.diff->'metadata'->'after'->ks.k)) END,
           CASE WHEN s.sb ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.sb::uuid END,
           CASE WHEN s.sa ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s.sa::uuid END,
           COALESCE(a.action <> 'delete' AND a.diff ? 'derived_from', false)
      FROM unnest(v_ids) AS u(aid)
      JOIN thought_audit a ON a.id = u.aid
      LEFT JOIN thoughts t ON t.id = a.thought_id
      CROSS JOIN LATERAL (SELECT
          CASE a.action WHEN 'update' THEN a.diff->'supersedes'->>'before' WHEN 'delete' THEN a.diff->>'previous_supersedes' END AS sb,
          CASE a.action WHEN 'capture' THEN a.diff->>'supersedes'          WHEN 'update' THEN a.diff->'supersedes'->>'after'  END AS sa) s
     ORDER BY a.created_at, a.id;
END;
$$;

COMMENT ON FUNCTION thought_changes(timestamptz, uuid, text, text, text[], int) IS
  'One page of thought_audit, oldest first, from a time (p_since, at or after) or a cursor (p_after, the audit id a page ended with; strictly after in (created_at, id)) — neither is the newest p_limit rows; both is refused. p_agent keeps one key''s rows, p_not_agent drops one key''s (rows with no actor stay), p_actions a subset of capture/update/delete/mentions (162). Each row carries a bounded head (240 chars: a capture''s current text, an update''s new text, a delete''s previous), an update''s changed keys and moved metadata keys, the supersedes pointer before and after, whether derived_from moved, and whether the thought still exists. p_limit clamped to 1..201. Since 162 a mentions event (who stated the thought''s entity mentions, through record_thought_mentions) is a fourth action: its head the thought''s current text, its changed keys which of added, changed and removed it holds. Migration 052 / SMD-1296; 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 8. merge_entities — 141's body, the structured row standing across a merge
--    and a lineage row its dropped rows leave empty removed
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION merge_entities(p_survivor uuid, p_loser uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_s ob1_entities%ROWTYPE;
  v_l ob1_entities%ROWTYPE;
  v_mentions int;
  v_edges int;
  v_restated uuid[];
  v_repointed uuid[];
  -- 162: the thoughts and keys of the mention rows the merge drops (an
  -- extraction's a structured row displaced, then the loser's left behind),
  -- for their lineage rows.
  v_gone_t uuid[];
  v_gone_k text[];
BEGIN
  -- Both rows locked first, in id order (136's review pass 4): a prune of the
  -- loser running beside the merge waits for it, rather than closing the
  -- loser's statements in its trigger while the merge holds them and
  -- deadlocking on the loser's row.
  PERFORM 1 FROM ob1_entities WHERE id IN (p_survivor, p_loser) ORDER BY id FOR UPDATE;
  SELECT * INTO v_s FROM ob1_entities WHERE id = p_survivor;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'SURVIVOR_NOT_FOUND'); END IF;
  SELECT * INTO v_l FROM ob1_entities WHERE id = p_loser;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'LOSER_NOT_FOUND'); END IF;
  IF p_survivor = p_loser THEN RETURN jsonb_build_object('ok', false, 'error', 'SAME_ENTITY'); END IF;
  IF v_s.entity_type <> v_l.entity_type THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TYPE_MISMATCH', 'survivor_type', v_s.entity_type, 'loser_type', v_l.entity_type);
  END IF;

  -- 162 (SMD-3339): 053's rule across a merge. Where the loser's row on a
  -- thought is a structured pass's and the survivor's an extraction's, the
  -- structured row stands: the extraction's row goes, so the loser's moves
  -- onto the survivor below with its key and role (a caller's statement kept
  -- whole). A lineage row whose key then holds nothing on that thought goes
  -- too, as record_thought_entities aligns it.
  WITH gone AS (
    DELETE FROM thought_entities s
     WHERE s.entity_id = p_survivor AND s.extraction_key NOT LIKE 'source:%'
       AND EXISTS (SELECT 1 FROM thought_entities m
                    WHERE m.entity_id = p_loser AND m.thought_id = s.thought_id AND m.extraction_key LIKE 'source:%')
    RETURNING s.thought_id, s.extraction_key)
  SELECT COALESCE(array_agg(g.thought_id), '{}'), COALESCE(array_agg(g.extraction_key), '{}') INTO v_gone_t, v_gone_k FROM gone g;
  -- Only when a row was displaced, and by a role that may: a merge by a role
  -- with no DELETE on derivations runs as before 162, its lineage row left
  -- for rebuild_derived to find (the statement would be refused at its plan,
  -- displaced row or none).
  IF cardinality(v_gone_t) > 0 AND has_table_privilege('derivations', 'DELETE') THEN
    DELETE FROM derivations d
     USING unnest(v_gone_t, v_gone_k) AS g(thought_id, k)
     WHERE d.artifact_kind = 'entities' AND d.artifact_id = g.thought_id AND d.produced_by = g.k
       AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = g.thought_id AND m.extraction_key = g.k)
       AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges e WHERE e.thought_id = g.thought_id AND e.extraction_key = g.k);
  END IF;
  -- Mentions: move those the survivor lacks, drop the rest with the loser.
  UPDATE thought_entities m SET entity_id = p_survivor
   WHERE m.entity_id = p_loser
     AND NOT EXISTS (SELECT 1 FROM thought_entities s WHERE s.thought_id = m.thought_id AND s.entity_id = p_survivor);
  GET DIAGNOSTICS v_mentions = ROW_COUNT;

  -- Edges: re-point either end, keep symmetric ordering, drop what would
  -- duplicate or self-join.
  WITH moved AS (
    SELECT g.thought_id, g.relation, g.confidence, g.extraction_key, g.canonical_agent_id, g.extracted_at,
           CASE WHEN g.from_entity_id = p_loser THEN p_survivor ELSE g.from_entity_id END AS f,
           CASE WHEN g.to_entity_id   = p_loser THEN p_survivor ELSE g.to_entity_id   END AS t
      FROM ob1_entity_edges g
     WHERE g.from_entity_id = p_loser OR g.to_entity_id = p_loser
  ),
  ordered AS (
    SELECT thought_id, relation, confidence, extraction_key, canonical_agent_id, extracted_at,
           CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN LEAST(f, t) ELSE f END AS f,
           CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN GREATEST(f, t) ELSE t END AS t
      FROM moved WHERE f <> t
  ),
  ins AS (
    INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key, canonical_agent_id, extracted_at)
    SELECT DISTINCT ON (thought_id, f, t, relation) thought_id, f, t, relation, confidence, extraction_key, canonical_agent_id, extracted_at
      FROM ordered ORDER BY thought_id, f, t, relation, confidence DESC
    ON CONFLICT (thought_id, from_entity_id, to_entity_id, relation) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_edges FROM ins;
  DELETE FROM ob1_entity_edges WHERE from_entity_id = p_loser OR to_entity_id = p_loser;
  -- The mentions the survivor already had, which did not move. Explicit, since
  -- the entity key restricts rather than cascades.
  -- 162 (SMD-3339, review pass 7): the loser's rows that did not move go,
  -- and with them any lineage row whose key then holds nothing on that
  -- thought, under any key, as record_thought_entities aligns it (before
  -- review pass 7 only a displaced extraction's went, and preflight's
  -- lineage check read the rest as orphans). The lineage rows only where
  -- the role may delete from derivations.
  WITH gone AS (DELETE FROM thought_entities WHERE entity_id = p_loser RETURNING thought_id, extraction_key)
  SELECT COALESCE(array_agg(g.thought_id), '{}'), COALESCE(array_agg(g.extraction_key), '{}') INTO v_gone_t, v_gone_k FROM gone g;
  IF cardinality(v_gone_t) > 0 AND has_table_privilege('derivations', 'DELETE') THEN
    DELETE FROM derivations d
     USING unnest(v_gone_t, v_gone_k) AS g(thought_id, k)
     WHERE d.artifact_kind = 'entities' AND d.artifact_id = g.thought_id AND d.produced_by = g.k
       AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = g.thought_id AND m.extraction_key = g.k)
       AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges e WHERE e.thought_id = g.thought_id AND e.extraction_key = g.k);
  END IF;

  UPDATE ob1_entities
     SET aliases = (SELECT ARRAY(SELECT DISTINCT a FROM unnest(aliases || v_l.aliases || ARRAY[v_l.name]) a WHERE a <> name ORDER BY a)),
         -- The decision, remembered: future extractions naming the loser land here.
         merged_from = (SELECT ARRAY(SELECT DISTINCT m FROM unnest(merged_from || v_l.merged_from || ARRAY[v_l.normalized_name]) m ORDER BY m)),
         first_seen_at = LEAST(first_seen_at, v_l.first_seen_at),
         last_seen_at  = GREATEST(last_seen_at, v_l.last_seen_at)
   WHERE id = p_survivor;

  -- The loser's priority statements restated on the survivor (136), and the
  -- due references naming the loser restated to name it (141): a merge says
  -- the two were one.
  SELECT h.restated, h.repointed INTO v_restated, v_repointed FROM ob1_priority_merge_entity(p_survivor, p_loser) h;

  DELETE FROM ob1_entities WHERE id = p_loser;

  RETURN jsonb_build_object('ok', true, 'survivor', p_survivor, 'merged', v_l.name, 'mentions_moved', v_mentions, 'edges_moved', v_edges,
                            'priorities_moved', (SELECT count(*)::int FROM priority_assertions WHERE id = ANY(v_restated) AND closed_at IS NULL),
                            'priority_refs_moved', (SELECT count(*)::int FROM priority_assertions WHERE id = ANY(v_repointed) AND closed_at IS NULL));
END;
$$;

COMMENT ON FUNCTION merge_entities(uuid, uuid) IS
  'Merge one entity into another of the same type: mentions and edges move to the survivor (duplicates and self-joins dropped), the loser''s name and aliases become aliases, its normalised name joins merged_from so later extractions resolve to the survivor, and the loser is deleted. Since 136 the loser''s open priority statements are restated on the survivor by the same maker, matched as 116''s is_maker matches one (the loser''s closed as replaced by the restatement; where the maker''s latest word on the survivor is later, a statement replaces the loser''s and a clear clears it), counted as priorities_moved; a restatement is the survivor''s newest within its tier. Since 141 each open statement whose due reference names the loser is restated to name the survivor, counted as priority_refs_moved (ob1_priority_merge_entity does both). A role that could not restate, or a transaction above READ COMMITTED, moves none, and the loser''s close as deleted. Both rows are locked first, in id order. The one resolution step that is a human''s to take. Migration 016; priorities, migration 136 / SMD-3711; due references, migration 141 / SMD-4241. Since 162, where the loser''s row on a thought is a structured pass''s (a `source:` key, a REST caller''s included) and the survivor''s an extraction''s, the structured row stands: the extraction''s row is dropped and the loser''s moves, with its key and mention role,; and a key whose rows on a thought the merge empties, the displaced extraction''s or the loser''s left behind, loses its lineage row there (review pass 7). Migration 162 / SMD-3339.';

-- ---------------------------------------------------------------------------
-- 9. apply_entity_type_gate — 141's body, a caller's mention shielding no
--    entity, and its merge keeping the structured row and removing a
--    lineage row its dropped rows leave empty
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION apply_entity_type_gate()
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_refused  int := 0;
  v_mentions int := 0;
  v_edges    int := 0;
  v_moved    int := 0;
  v_merged   int := 0;
  v_restated uuid[] := '{}';
  v_repointed uuid[] := '{}';
  v_m        uuid[];
  v_r        uuid[];
  v_target   uuid;
  r          record;
  -- 162: the thoughts and keys of the mention rows a merge drops (an
  -- extraction's a structured row displaced, then the retyped entity's left
  -- behind), for their lineage rows.
  v_gone_t   uuid[];
  v_gone_k   text[];
BEGIN
  -- A writer's INSERT waits for this, and this for a writer that has
  -- written. It does not reach a call already running 053's body when the
  -- file commits: that call writes by 053's rule, so run this again once the
  -- workers that were running have finished (it is idempotent).
  LOCK TABLE ob1_entities IN SHARE ROW EXCLUSIVE MODE;

  -- Each entity's verdict, once: NULL refused, a type retyped. Two kinds of
  -- entity are left as they stand: one a structured pass names — the
  -- source's, not the model's guess (a Linear label `2024`) — and one a human
  -- curated, a name merged into it with merge_entities(): retyped, the
  -- names merged into it would come back as entities of the old type, split
  -- from it (third review pass). Judged on the entity's name, its first-seen
  -- spelling, as the writer judges each answer's.
  CREATE TEMP TABLE IF NOT EXISTS _aetg (id uuid, to_type text) ON COMMIT DROP;
  DELETE FROM _aetg WHERE true;
  WITH v AS MATERIALIZED (
    SELECT e.id, e.entity_type, entity_type_gate(e.name, e.entity_type) AS to_type
      FROM ob1_entities e
     WHERE cardinality(e.merged_from) = 0
       -- 162: a REST caller's names were gated as an extraction's, so a
       -- caller's mention (`source:api:`) shields no entity from a re-gate.
       AND NOT EXISTS (SELECT 1 FROM thought_entities s WHERE s.entity_id = e.id AND s.extraction_key LIKE 'source:%'
                                                         AND s.extraction_key NOT LIKE 'source:api:%'))
  INSERT INTO _aetg (id, to_type)
  SELECT v.id, v.to_type FROM v WHERE v.to_type IS DISTINCT FROM v.entity_type;

  -- Refused: the edges on either end, the mentions, the row.
  WITH gone AS (
    DELETE FROM ob1_entity_edges g
     WHERE g.from_entity_id IN (SELECT id FROM _aetg WHERE to_type IS NULL)
        OR g.to_entity_id IN (SELECT id FROM _aetg WHERE to_type IS NULL)
    RETURNING 1)
  SELECT count(*) INTO v_edges FROM gone;
  WITH gone AS (
    DELETE FROM thought_entities m WHERE m.entity_id IN (SELECT id FROM _aetg WHERE to_type IS NULL)
    RETURNING 1)
  SELECT count(*) INTO v_mentions FROM gone;
  WITH gone AS (
    DELETE FROM ob1_entities e WHERE e.id IN (SELECT id FROM _aetg WHERE to_type IS NULL)
    RETURNING 1)
  SELECT count(*) INTO v_refused FROM gone;

  -- Retyped, oldest first: merged into the entity of the new type the writer
  -- would resolve its name to — the one a human merged the name into, else
  -- the one of that name — and moved when there is none. Two rows bound for
  -- one target meet here too: the first moves, the second merges into it.
  -- A retyped row has no merged_from (a curated one is left above), so none
  -- crosses into the new type. Two index probes, not one OR: 016's GIN index
  -- serves `@>` and the unique key serves the name, where `= ANY(...) OR`
  -- scanned every entity of the type once per retyped row (third review
  -- pass: ~2 ms a row at 80,000 entities).
  FOR r IN
    SELECT e.id, e.name, e.normalized_name, e.aliases, e.first_seen_at, e.last_seen_at, a.to_type
      FROM _aetg a JOIN ob1_entities e ON e.id = a.id
     WHERE a.to_type IS NOT NULL
     ORDER BY e.first_seen_at, e.id
  LOOP
    SELECT en.id INTO v_target FROM ob1_entities en
     WHERE en.entity_type = r.to_type AND en.merged_from @> ARRAY[r.normalized_name]
     ORDER BY en.first_seen_at, en.id
     LIMIT 1;
    IF v_target IS NULL THEN
      SELECT en.id INTO v_target FROM ob1_entities en
       WHERE en.entity_type = r.to_type AND en.normalized_name = r.normalized_name;
    END IF;
    IF v_target IS NULL THEN
      UPDATE ob1_entities SET entity_type = r.to_type WHERE id = r.id;
      v_moved := v_moved + 1;
      CONTINUE;
    END IF;

    -- merge_entities' steps (016), which refuses a merge across types: the
    -- mentions the target lacks move and the rest go with the row; edges are
    -- re-pointed, a symmetric relation re-ordered as the writer orders it,
    -- a duplicate or a self-edge dropped.
    -- 162 (SMD-3339): 053's rule across a merge. Where the loser's row on a
    -- thought is a structured pass's and the survivor's an extraction's, the
    -- structured row stands: the extraction's row goes, so the loser's moves
    -- onto the survivor below with its key and role (a caller's statement kept
    -- whole). A lineage row whose key then holds nothing on that thought goes
    -- too, as record_thought_entities aligns it.
    WITH gone AS (
      DELETE FROM thought_entities s
       WHERE s.entity_id = v_target AND s.extraction_key NOT LIKE 'source:%'
         AND EXISTS (SELECT 1 FROM thought_entities m
                      WHERE m.entity_id = r.id AND m.thought_id = s.thought_id AND m.extraction_key LIKE 'source:%')
      RETURNING s.thought_id, s.extraction_key)
    SELECT COALESCE(array_agg(g.thought_id), '{}'), COALESCE(array_agg(g.extraction_key), '{}') INTO v_gone_t, v_gone_k FROM gone g;
    -- Only when a row was displaced, and by a role that may: a merge by a role
    -- with no DELETE on derivations runs as before 162, its lineage row left
    -- for rebuild_derived to find (the statement would be refused at its plan,
    -- displaced row or none).
    IF cardinality(v_gone_t) > 0 AND has_table_privilege('derivations', 'DELETE') THEN
      DELETE FROM derivations d
       USING unnest(v_gone_t, v_gone_k) AS g(thought_id, k)
       WHERE d.artifact_kind = 'entities' AND d.artifact_id = g.thought_id AND d.produced_by = g.k
         AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = g.thought_id AND m.extraction_key = g.k)
         AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges e WHERE e.thought_id = g.thought_id AND e.extraction_key = g.k);
    END IF;
    UPDATE thought_entities m SET entity_id = v_target
     WHERE m.entity_id = r.id
       AND NOT EXISTS (SELECT 1 FROM thought_entities s WHERE s.thought_id = m.thought_id AND s.entity_id = v_target);
    -- 162 (SMD-3339, review pass 7): the loser's rows that did not move go,
    -- and with them any lineage row whose key then holds nothing on that
    -- thought, under any key, as record_thought_entities aligns it (before
    -- review pass 7 only a displaced extraction's went, and preflight's
    -- lineage check read the rest as orphans). The lineage rows only where
    -- the role may delete from derivations.
    WITH gone AS (DELETE FROM thought_entities WHERE entity_id = r.id RETURNING thought_id, extraction_key)
    SELECT COALESCE(array_agg(g.thought_id), '{}'), COALESCE(array_agg(g.extraction_key), '{}') INTO v_gone_t, v_gone_k FROM gone g;
    IF cardinality(v_gone_t) > 0 AND has_table_privilege('derivations', 'DELETE') THEN
      DELETE FROM derivations d
       USING unnest(v_gone_t, v_gone_k) AS g(thought_id, k)
       WHERE d.artifact_kind = 'entities' AND d.artifact_id = g.thought_id AND d.produced_by = g.k
         AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.thought_id = g.thought_id AND m.extraction_key = g.k)
         AND NOT EXISTS (SELECT 1 FROM ob1_entity_edges e WHERE e.thought_id = g.thought_id AND e.extraction_key = g.k);
    END IF;
    WITH moved AS (
      SELECT g.thought_id, g.relation, g.confidence, g.extraction_key, g.canonical_agent_id, g.extracted_at,
             CASE WHEN g.from_entity_id = r.id THEN v_target ELSE g.from_entity_id END AS f,
             CASE WHEN g.to_entity_id   = r.id THEN v_target ELSE g.to_entity_id   END AS t
        FROM ob1_entity_edges g
       WHERE g.from_entity_id = r.id OR g.to_entity_id = r.id
    ),
    ordered AS (
      SELECT thought_id, relation, confidence, extraction_key, canonical_agent_id, extracted_at,
             CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN LEAST(f, t) ELSE f END AS f,
             CASE WHEN relation IN ('related_to', 'co_occurs_with') THEN GREATEST(f, t) ELSE t END AS t
        FROM moved WHERE f <> t
    )
    INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key, canonical_agent_id, extracted_at)
    SELECT DISTINCT ON (thought_id, f, t, relation) thought_id, f, t, relation, confidence, extraction_key, canonical_agent_id, extracted_at
      FROM ordered ORDER BY thought_id, f, t, relation, confidence DESC
    ON CONFLICT (thought_id, from_entity_id, to_entity_id, relation) DO NOTHING;
    DELETE FROM ob1_entity_edges WHERE from_entity_id = r.id OR to_entity_id = r.id;

    UPDATE ob1_entities en
       SET aliases       = ARRAY(SELECT DISTINCT a FROM unnest(en.aliases || r.aliases || ARRAY[r.name]) a WHERE a <> en.name ORDER BY a),
           first_seen_at = LEAST(en.first_seen_at, r.first_seen_at),
           last_seen_at  = GREATEST(en.last_seen_at, r.last_seen_at)
     WHERE en.id = v_target;
    -- 141: its priority statements restated on the target, and the due
    -- references naming it restated to name the target, as merge_entities
    -- does (one helper). Without this the delete closed them as deleted.
    SELECT h.restated, h.repointed INTO v_m, v_r FROM ob1_priority_merge_entity(v_target, r.id) h;
    v_restated := v_restated || v_m;
    v_repointed := v_repointed || v_r;
    DELETE FROM ob1_entities WHERE id = r.id;
    v_merged := v_merged + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'refused_entities', v_refused, 'dropped_mentions', v_mentions, 'dropped_edges', v_edges,
                            'moved_entities', v_moved, 'merged_entities', v_merged,
                            -- What still stands: a later merge into one target can replace an
                            -- earlier one's restatement (141's review pass 2).
                            'priorities_moved', (SELECT count(*)::int FROM priority_assertions WHERE id = ANY(v_restated) AND closed_at IS NULL),
                            'priority_refs_moved', (SELECT count(*)::int FROM priority_assertions WHERE id = ANY(v_repointed) AND closed_at IS NULL));
END;
$$;

COMMENT ON FUNCTION apply_entity_type_gate() IS
  'Applies entity_type_gate() to the entities already written (056), each judged on its name; an entity a structured pass names or a human curated (a non-empty merged_from) is left as it stands. A refused entity''s edges, mentions and row are deleted; a retyped one merges into the entity of its new type the writer would resolve its name to (the one a human merged the name into, else the one of that name) by merge_entities'' steps — the mentions it lacks moved, edges re-pointed, aliases and seen-at folded — or moves when there is none. Idempotent. Returns {ok, refused_entities, dropped_mentions, dropped_edges, moved_entities, merged_entities, priorities_moved, priority_refs_moved}; the first run''s is kept in ob1_config under entity_name_gate_056. SMD-1935. Since 141 a merge moves the retyped entity''s priority statements, and the due references naming it, as merge_entities does (ob1_priority_merge_entity), counted as priorities_moved and priority_refs_moved; a refused entity''s close as deleted (136). Migration 141 / SMD-4241. Since 162 a REST caller''s mention (`source:api:`) shields no entity from the gate, its names having been gated as an extraction''s; and a retyped entity''s merge keeps the structured row where the target''s on a thought is an extraction''s, as merge_entities does, and a key whose rows on a thought its merge empties loses its lineage row there (review pass 7). Migration 162 / SMD-3339.';
