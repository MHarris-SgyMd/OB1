-- =============================================================================
-- Migration 177: what correcting a thought touches — one bounded walk down
--                every recorded dependency of a thought, and its report,
--                ordered action-first and paged by a cursor:
--                thought_impact_walk and thought_impact (SMD-3897 PR 1)
-- =============================================================================
--
-- WHY
--   What rests on a thought is recorded five ways, and each has its own read,
--   one level deep or none. support_dependents (173) reads the support records
--   and derived_from children that name a thought; find_derivatives (025) reads
--   derived_from children; derivation_descendants (063) walks the lineage rows
--   and lists derived_from children without following them. Nothing reads the
--   citations (042) or the open items raised from a thought (117,
--   open_items.origin_thought_id) as dependents. Nothing walks a thought's
--   dependents' dependents, and nothing puts an open item ahead of a chunk set.
--   So "what does correcting this touch?" has no answer short of reading every
--   table by hand.
--
-- WHAT (the maintainer's decisions, 2026-12-21)
--   1. thought_impact_walk(p_thought, p_fingerprint, p_max_depth, p_work_cap):
--      one walk, level by level, with a walk-global seen set (026's shape:
--      each thought expanded once, so a cycle, which 173 allows, ends at the
--      seen set). The sentinel ob1:impact-walk-bounded marks it, as 026's and
--      063's mark theirs. Each level, from the frontier (the thoughts found at
--      the level before; the root first):
--        * thought: a thought resting on a frontier thought, found once, at
--          its first level, through a "rests on" edge, which the walk follows:
--            support      an active support record's entry naming it (173),
--                         its relation and set; exact, at the source
--                         fingerprint the entry recorded;
--            citation     an active citation naming it (042), its stance;
--                         loose (a citation records no version);
--            derived_from its derived_from naming it, on a thought with no
--                         active support record (173's rule: a record
--                         replaces derived_from); loose;
--            <lineage>    a lineage row (061) whose artifact is another
--                         thought, by the row's kind; exact, at the input's
--                         fingerprint. No producer writes one today (a page
--                         section's artifact is a page row); a producer that
--                         does is followed.
--          A thought found at p_max_depth is listed and not expanded.
--        * item: each open item raised from a frontier thought (117), any
--          status, the status said; loose. Listed for every thought the walk
--          lists, the deepest included, so the depth bound cuts thoughts
--          alone.
--        * relation: at the first level only, each active judged relation
--          (084) and thread edge (120) with the root on either side, its word
--          related, evolves or duplicate (a distinct verdict, 102, is a pair
--          judged unrelated, and is left out), and whether the other thought
--          is the newer or the older; loose. Context, not dependency: never
--          followed (the maintainer, 2026-12-21). A relation's lineage row is
--          never listed as an artifact, at any level: the root's are its
--          relations, and a deeper thought's relations are not listed.
--        * artifact: each lineage row a frontier thought fed whose artifact is
--          not another thought — the thought's own vector, chunks, entities,
--          metadata, subject; a proposal; a page section; a settled part —
--          once per row, on the lowest frontier input it can be listed on (a
--          thought's own artifact on that thought); exact, at that input's
--          fingerprint; legacy (061's backfill) said.
--      An exact entry's version: replaced, when it rests on the root at
--      p_fingerprint (the version a correction replaces); current, when its
--      fingerprint is the thought's now; earlier otherwise. A loose entry has
--      none.
--      Bounds: p_max_depth clamped 1..10 (default 5); p_work_cap, the rows
--      emitted, clamped 1..10000 (default 10000). Within a level the rows go
--      out thoughts first, then items, relations and artifacts, each in a
--      fixed order, so a cap cuts the same way twice. The walk ends with one
--      row of class `walk`: via its cut (none; depth, a thought at the depth
--      bound has a dependent not yet seen, found by probing one level more,
--      where no thought is listed but the deepest thoughts' items and
--      artifacts are; work, the work bound reached, rows may follow — it
--      outranks depth, since a walk with more room would say the rest), depth
--      the deepest level a thought was listed at, visited the thoughts walked
--      to the end of a level, the root included (under a work cut, not the
--      thoughts of the level cut short), and relation the record kinds the
--      role cannot read, comma-joined.
--   2. thought_impact(p_thought, p_fingerprint, p_max_depth, p_work_cap,
--      p_after, p_limit) → jsonb: the report. It walks, orders every row
--      action-first (items, open and proposed before done and dropped; then
--      thoughts; then relations; then artifacts; each by depth, then by id),
--      and returns one page of p_limit (1..500, default 100) after the
--      cursor p_after, with the cursor that continues it (`next`), or null on
--      the last page. A cursor is an entry's sort key; the next page walks
--      again and continues after it, so no entry repeats while the rows stand
--      still. A row written between pages may land on a page already read
--      (missed) or, once it moves in the order, on one still to come again:
--      an item's status is in its key, so an item set done between pages is
--      listed open on one page and done on a later one, and one reopened may
--      be missed (review pass 2).
--      Beside the page: the root's fingerprint now, the version asked about,
--      the bounds as clamped, complete (no cut and nothing unread), cut,
--      the depth reached, the thoughts visited, the rows in all, counts by
--      class (items, the live items, thoughts, relations, artifacts, legacy
--      rows; rows, not distinct ids: a thought reached by two edges at its
--      level counts twice) and unread. {forgotten: true} for a forgotten
--      thought; NULL for an id that is no thought; {ok: false, error:
--      BAD_CURSOR} for a cursor
--      not shaped as an entry's key. A key from another walk (another thought,
--      other bounds) is shaped as one and is paged after: binding a cursor to
--      its walk is its caller's (SMD-3897 PR 2).
--   3. Coverage. A read the role cannot make is left out and named in unread:
--      support, citation and relation when it cannot read thought_facets
--      (derived_from is then listed with no record's say), lineage when it
--      cannot read derivations, item when it cannot read open_items. The
--      capture group reads all but open_items; the items or priority group
--      reads those (db/config.mjs). No grant changes. A note that only
--      mentions a thought records no dependency and is not reported.
--
-- WHO CALLS
--   Nothing yet: SMD-3897 PR 2 serves thought_impact over MCP and REST, with
--   its preflight row. A cascade (SMD-3901) can take the walk as its plan.
--   support_dependents, find_derivatives and derivation_descendants are
--   unchanged.
--
-- COST
--   Each level is a probe per record kind. The support, citation,
--   derived_from, lineage-thought and artifact probes run once per frontier
--   thought through a LATERAL subquery fenced by OFFSET 0, each by an index:
--   173's GIN on support entries, 042's citation source index, 025's GIN on
--   derived_from, 061's GIN on lineage inputs. Given the whole frontier, a
--   plan made for its values read every support record and citation in the
--   brain instead (a fan of 100 on 104,000 thoughts: 2 s a walk for a
--   session's first five calls, review pass 3). The items probe reads 117's
--   origin index for the frontier at once; the relation probe reads the
--   root's facets, the newer side by 084's relation target index. A thought is expanded once, and a thought already
--   seen is left out by a hashed NOT IN. The work bound caps the rows a walk
--   emits, and so the thoughts it expands: each probe's rows go into a
--   MATERIALIZED CTE, which is sorted and keeps, in the level's order, one
--   row more than the bound leaves room for (past the depth bound a thought
--   probe keeps one row; the items and artifacts probes keep their room),
--   each row's object built after that cut. The fence matters: an ORDER BY
--   and LIMIT over the probe itself had the planner walk a btree in id order
--   (56 s for a fan of 1000, review pass 2). A probe still reads every
--   dependent of its frontier: a thought that 50,000 support records,
--   citations or lineage rows name costs a few tenths of a second at any
--   bound. Every page walks again, so a page costs a walk. Both functions run
--   with jit off, as 017's and 040's do: the per-thought probes' estimates
--   (a thousand rows where one is found) carried every statement past
--   jit_above_cost, about 100 ms of compiling each (review pass 3).
--
-- SAFETY
--   Two new functions, STABLE, SECURITY INVOKER, PUBLIC's EXECUTE as every
--   core function. No table, column, index, trigger or grant; no row written.
--   MINOR under MAINTAINING.md's versioning. test-schema [161].
--
-- Prerequisites
--   016 (content_fingerprint_of), 025 (idx_thoughts_derived_from), 042
--   (thought_facets, thought_facet_active), 061 (derivations), 084 (the
--   relation target index), 117 (open_items), 139 (thought_forgotten) and 173
--   (the support entries' index). Each is refused by name when missing.
--   Applied by `bun db/migrate.ts`. Re-applied: the functions replaced as
--   they were.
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
      (5, '061 (derivations)', to_regclass('derivations') IS NULL),
      (6, '084 (thought_facets_relation_target_idx)', to_regclass('thought_facets_relation_target_idx') IS NULL),
      (7, '117 (open_items)', to_regclass('open_items') IS NULL),
      (8, '139 (thought_forgotten)', to_regclass('thought_forgotten') IS NULL),
      (9, '173 (thought_facets_support_sources_idx)', to_regclass('thought_facets_support_sources_idx') IS NULL)
    ) AS p(ord, name, missing)
   WHERE p.missing;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 177 needs ' || v_missing || '; this schema lacks it',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. thought_impact_walk — the walk
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_impact_walk(
  p_thought     uuid,
  p_fingerprint text DEFAULT NULL,
  p_max_depth   int  DEFAULT 5,
  p_work_cap    int  DEFAULT 10000
)
RETURNS TABLE (
  dependent_class text,
  depth           int,
  dependent_id    uuid,
  rests_on        uuid,
  via             text,
  relation        text,
  set_no          int,
  exact           boolean,
  fingerprint     text,
  version         text,
  record_id       uuid,
  legacy          boolean,
  produced_by     text,
  visited         int
)
LANGUAGE plpgsql
STABLE
-- JIT off (017's and 040's practice): a plan made for the frontier's values
-- estimates each per-thought probe at a thousand rows where one is found, so
-- every statement passed jit_above_cost and was compiled, about 100 ms each
-- against a few of work (review pass 3: a fan of 1000, 1.3 s a walk).
SET jit = off
AS $$
#variable_conflict use_column
DECLARE
  v_max_depth int := GREATEST(1, LEAST(COALESCE(p_max_depth, 5), 10));
  v_cap       int := GREATEST(1, LEAST(COALESCE(p_work_cap, 10000), 10000));
  -- What the role can read: a read it cannot make is left out and named, never raised.
  v_facets    boolean := has_table_privilege('thought_facets', 'SELECT');
  v_lineage   boolean := has_table_privilege('derivations', 'SELECT');
  v_items     boolean := has_table_privilege('open_items', 'SELECT');
  v_unread    text[]  := '{}';
  v_seen      uuid[];   -- every thought found so far; WALK-GLOBAL (026)
  v_rows_seen uuid[] := '{}';  -- every lineage row listed as an artifact
  v_frontier  uuid[];   -- the thoughts whose dependents this level finds
  v_next      uuid[];
  v_edges     jsonb;    -- this level's thought rows
  v_level     jsonb;    -- this level's rows, every class
  v_depth     int := 0;
  v_reached   int := 0;
  v_visited   int := 1;
  v_emitted   int := 0;
  v_room      int;      -- the rows the work bound leaves
  v_take      int;      -- what a thought probe takes this level
  v_rows      int;
  v_cut       text := 'none';
  -- ob1:impact-walk-bounded — a CONTRACT SENTINEL (the 014 convention), read
  -- by db/test-schema.ts: this walk expands each thought once through a
  -- walk-global seen set and stops at its clamps, 026's bound. A redefinition
  -- keeps the property and this string, or the test fails.
BEGIN
  IF p_thought IS NULL OR NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = p_thought) THEN RETURN; END IF;
  IF NOT v_facets THEN v_unread := v_unread || ARRAY['support', 'citation', 'relation']; END IF;
  IF NOT v_lineage THEN v_unread := v_unread || ARRAY['lineage']; END IF;
  IF NOT v_items THEN v_unread := v_unread || ARRAY['item']; END IF;
  v_seen     := ARRAY[p_thought];
  v_frontier := ARRAY[p_thought];

  WHILE cardinality(v_frontier) > 0 LOOP
    v_depth := v_depth + 1;
    -- Each thought probe, and the artifact probe, runs once per frontier
    -- thought, through a LATERAL subquery fenced by OFFSET 0, so each is one
    -- index probe (the items probe reads the origin index for the frontier at
    -- once, and the relation probe the root's facets): given the
    -- whole frontier, a plan made for its values read every support record
    -- and citation in the brain and tested each against each frontier thought
    -- (a fan of 100 on 104,000 thoughts: 2 s a walk for a session's first five
    -- calls, review pass 3). The rows found go into a MATERIALIZED CTE, which
    -- is sorted in the level's order and keeps one row more than the work
    -- bound leaves room for, enough to emit the room and to see that more
    -- follow; an ORDER BY and LIMIT over the probe itself had the planner walk
    -- a btree in id order (56 s for a fan of 1000, review pass 2). Each row's
    -- object is built after the cut. Past the depth bound a thought probe
    -- keeps one row: it only says whether the walk was cut there. Text keys
    -- sort byte by byte (COLLATE "C") here and where the level goes out, so
    -- both orders are one on every server.
    v_room := v_cap - v_emitted;
    v_take := CASE WHEN v_depth > v_max_depth THEN 1 ELSE v_room + 1 END;

    -- Thoughts resting on the frontier, by each "rests on" edge. Each kind is
    -- its own statement, run only when the role reads its table: a privilege
    -- is checked for every table a statement names, its WHERE false or not.
    -- A thought already seen is left out by NOT IN over the seen set, which
    -- Postgres hashes; `= ANY` scans the array for every row (review pass 1:
    -- 85% of a dense level's time). The frontier is in the seen set, so no
    -- thought rests on itself here.
    v_edges := '[]';
    IF v_facets THEN
      v_edges := v_edges || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT s.thought_id AS k1, w.node AS k2, s.id AS k3, x.n AS k4, x.value->>'relation' AS rel, x.value->>'source_fingerprint' AS fp
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT f.id, f.thought_id, f.payload
                FROM thought_facets f
               WHERE f.kind = 'support'
                 AND f.payload->'entries' @> jsonb_build_array(jsonb_build_object('source_id', w.node::text))
                 AND thought_facet_active(f)
              OFFSET 0) s
            CROSS JOIN LATERAL (SELECT e.value, CASE WHEN jsonb_typeof(e.value->'set') = 'number' THEN (e.value->>'set')::int END AS n
                                  FROM jsonb_array_elements(s.payload->'entries') e) x
           WHERE x.value->>'source_id' = w.node::text
             AND s.thought_id NOT IN (SELECT unnest(v_seen)))
        SELECT jsonb_agg(jsonb_build_object('c', 'thought', 'id', q.k1, 'par', q.k2, 'via', 'support', 'rel', q.rel, 'set', q.k4,
                                            'exact', true, 'fp', q.fp, 'rec', q.k3) ORDER BY q.k1, q.k2, q.k3, q.k4 NULLS FIRST)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2, c.k3, c.k4 NULLS FIRST LIMIT v_take) q), '[]');
      v_edges := v_edges || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT f.thought_id AS k1, w.node AS k2, f.id AS k3, f.stance AS rel
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT t.id, t.thought_id, t.payload->>'stance' AS stance
                FROM thought_facets t
               WHERE t.kind = 'citation' AND t.payload->>'source_id' = w.node::text
                 AND thought_facet_active(t)
              OFFSET 0) f
           WHERE f.thought_id NOT IN (SELECT unnest(v_seen)))
        SELECT jsonb_agg(jsonb_build_object('c', 'thought', 'id', q.k1, 'par', q.k2, 'via', 'citation', 'rel', q.rel,
                                            'exact', false, 'rec', q.k3) ORDER BY q.k1, q.k2, q.k3)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2, c.k3 LIMIT v_take) q), '[]');
      -- ob1:support-record-replaces-derived-from (173): a thought with an
      -- active support record rests on what its record names, alone. The
      -- record is looked up per thought (inside the fence), not anti-joined
      -- against every active record.
      v_edges := v_edges || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT t.id AS k1, w.node AS k2
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT d.id
                FROM thoughts d
               WHERE d.derived_from @> jsonb_build_array(w.node::text)
                 AND NOT EXISTS (SELECT 1 FROM thought_facets s WHERE s.thought_id = d.id AND s.kind = 'support' AND thought_facet_active(s))
              OFFSET 0) t
           WHERE t.id NOT IN (SELECT unnest(v_seen)))
        SELECT jsonb_agg(jsonb_build_object('c', 'thought', 'id', q.k1, 'par', q.k2, 'via', 'derived_from', 'exact', false) ORDER BY q.k1, q.k2)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2 LIMIT v_take) q), '[]');
    ELSE
      -- No record can be read, so derived_from is listed as it stands; unread
      -- names support.
      v_edges := v_edges || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT t.id AS k1, w.node AS k2
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT d.id FROM thoughts d WHERE d.derived_from @> jsonb_build_array(w.node::text)
              OFFSET 0) t
           WHERE t.id NOT IN (SELECT unnest(v_seen)))
        SELECT jsonb_agg(jsonb_build_object('c', 'thought', 'id', q.k1, 'par', q.k2, 'via', 'derived_from', 'exact', false) ORDER BY q.k1, q.k2)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2 LIMIT v_take) q), '[]');
    END IF;
    IF v_lineage THEN
      v_edges := v_edges || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT d.artifact_id AS k1, w.node AS k2, d.artifact_kind AS k3, d.id AS k4,
                 d.input_fingerprints[array_position(d.input_ids, w.node)] AS fp, COALESCE(d.recipe->>'legacy' = 'true', false) AS legacy, d.produced_by AS pass
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT r.* FROM derivations r WHERE r.input_ids @> ARRAY[w.node]
              OFFSET 0) d
            JOIN thoughts a ON a.id = d.artifact_id
           WHERE d.artifact_id NOT IN (SELECT unnest(v_seen)))
        SELECT jsonb_agg(jsonb_build_object('c', 'thought', 'id', q.k1, 'par', q.k2, 'via', q.k3, 'exact', true, 'fp', q.fp,
                                            'rec', q.k4, 'legacy', q.legacy, 'pass', q.pass) ORDER BY q.k1, q.k2, q.k3 COLLATE "C", q.k4)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2, c.k3 COLLATE "C", c.k4 LIMIT v_take) q), '[]');
    END IF;
    IF v_depth > v_max_depth THEN
      IF jsonb_array_length(v_edges) > 0 THEN v_cut := 'depth'; END IF;
      v_edges := '[]';
    END IF;
    v_level := v_edges;

    -- Open items raised from the frontier: any status, said. Listed for the
    -- thoughts past the depth bound too.
    IF v_items THEN
      v_level := v_level || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT i.item_id AS k1, i.origin_thought_id AS k2, i.status AS rel
            FROM open_items i
           WHERE i.origin_thought_id = ANY(v_frontier))
        SELECT jsonb_agg(jsonb_build_object('c', 'item', 'id', q.k1, 'par', q.k2, 'via', 'origin', 'rel', q.rel,
                                            'exact', false, 'rec', q.k1) ORDER BY q.k1, q.k2)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2 LIMIT v_room + 1) q), '[]');
    END IF;

    -- The root's judged relations and thread edges, either side: context, at
    -- the first level, never followed. related, evolves and duplicate alone:
    -- distinct (102) is a pair judged unrelated (review pass 1). A target is
    -- cast under its pattern, so a raw write's bad one is left out rather
    -- than raised.
    IF v_depth = 1 AND v_facets THEN
      v_level := v_level || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT f.thought_id AS k1, f.payload->>'relation' AS k2, f.id AS k3, 'newer'::text AS rel
            FROM thought_facets f
           WHERE f.kind = 'relation' AND f.payload->>'target' = p_thought::text AND thought_facet_active(f)
             AND f.payload->>'relation' IN ('related', 'evolves', 'duplicate')
             AND f.thought_id <> p_thought
          UNION ALL
          SELECT (f.payload->>'target')::uuid, f.payload->>'relation', f.id, 'older'
            FROM thought_facets f
           WHERE f.kind = 'relation' AND f.thought_id = p_thought AND thought_facet_active(f)
             AND f.payload->>'relation' IN ('related', 'evolves', 'duplicate')
             AND CASE WHEN (f.payload->>'target') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      THEN (f.payload->>'target')::uuid <> p_thought ELSE false END)
        SELECT jsonb_agg(jsonb_build_object('c', 'relation', 'id', q.k1, 'par', p_thought, 'via', q.k2, 'rel', q.rel,
                                            'exact', false, 'rec', q.k3) ORDER BY q.k1, q.k2 COLLATE "C", q.k3)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2 COLLATE "C", c.k3 LIMIT v_room + 1) q), '[]');
    END IF;

    -- The frontier's mechanical artifacts: each lineage row once, on the
    -- lowest frontier input it can be listed on (a thought's own artifact on
    -- the thought); a relation's row is the relation's (listed at the first
    -- level alone), and a row whose artifact is another thought is a thought
    -- row. That one is told by a LEFT JOIN on the thought's key: a NOT EXISTS
    -- under the OR became a hashed scan of every thought (review pass 3).
    IF v_lineage THEN
      v_level := v_level || COALESCE((
        WITH c AS MATERIALIZED (
          SELECT DISTINCT ON (d.id)
                 d.artifact_id AS k1, w.node AS k2, d.artifact_kind AS k3, d.id AS k4,
                 d.input_fingerprints[array_position(d.input_ids, w.node)] AS fp, COALESCE(d.recipe->>'legacy' = 'true', false) AS legacy, d.produced_by AS pass
            FROM unnest(v_frontier) AS w(node)
            CROSS JOIN LATERAL (
              SELECT r.* FROM derivations r WHERE r.input_ids @> ARRAY[w.node]
              OFFSET 0) d
            LEFT JOIN thoughts x ON x.id = d.artifact_id AND d.artifact_id <> w.node
           WHERE d.artifact_kind <> 'relation'
             AND x.id IS NULL
             AND d.id NOT IN (SELECT unnest(v_rows_seen))
           ORDER BY d.id, w.node)
        SELECT jsonb_agg(jsonb_build_object('c', 'artifact', 'id', q.k1, 'par', q.k2, 'via', q.k3, 'exact', true, 'fp', q.fp,
                                            'rec', q.k4, 'legacy', q.legacy, 'pass', q.pass) ORDER BY q.k1, q.k2, q.k3 COLLATE "C", q.k4)
          FROM (SELECT * FROM c ORDER BY c.k1, c.k2, c.k3 COLLATE "C", c.k4 LIMIT v_room + 1) q), '[]');
    END IF;

    -- Emit the level, as far as the work bound allows: thoughts, items,
    -- relations, artifacts, each by its dependent, what it rests on, the
    -- edge, the record and the set, so a cut is the same twice. An exact
    -- row's version is read against what it rests on as that stands now.
    RETURN QUERY
      SELECT r.c, v_depth, r.id, r.par, r.via, r.rel, r.set, r.exact, r.fp,
             CASE WHEN r.fp IS NULL THEN NULL
                  WHEN r.par = p_thought AND p_fingerprint IS NOT NULL AND r.fp = p_fingerprint THEN 'replaced'
                  WHEN r.fp = (SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) FROM thoughts t WHERE t.id = r.par) THEN 'current'
                  ELSE 'earlier' END,
             r.rec, r.legacy, r.pass, NULL::int
        FROM jsonb_to_recordset(v_level) AS r(c text, id uuid, par uuid, via text, rel text, set int, exact boolean, fp text, rec uuid, legacy boolean, pass text)
       ORDER BY array_position(ARRAY['thought', 'item', 'relation', 'artifact'], r.c), r.id, r.par, r.via COLLATE "C", r.rec NULLS FIRST, r.set NULLS FIRST
       LIMIT v_room;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_emitted := v_emitted + v_rows;
    -- A cut by the work bound outranks one by the depth bound: the walk did
    -- not reach the end of its last level, and a walk with more room would
    -- say the rest.
    IF jsonb_array_length(v_level) > v_room THEN
      v_cut := 'work';
      -- Thoughts go out first, so one went out at this depth if there was room.
      IF v_room > 0 AND jsonb_array_length(v_edges) > 0 THEN v_reached := v_depth; END IF;
      EXIT;
    END IF;

    -- The next frontier: the thoughts this level found, each once. A level
    -- that went out whole took no probe's last row, so none was cut short.
    SELECT array_agg(DISTINCT (e->>'id')::uuid) INTO v_next FROM jsonb_array_elements(v_edges) e;
    v_frontier := COALESCE(v_next, '{}');
    IF cardinality(v_frontier) > 0 THEN v_reached := v_depth; END IF;
    v_seen     := v_seen || v_frontier;
    v_visited  := v_visited + cardinality(v_frontier);
    v_rows_seen := v_rows_seen || COALESCE((SELECT array_agg((e->>'rec')::uuid) FROM jsonb_array_elements(v_level) e WHERE e->>'c' = 'artifact'), '{}');
  END LOOP;

  RETURN QUERY SELECT 'walk'::text, v_reached, NULL::uuid, NULL::uuid, v_cut, array_to_string(v_unread, ','), NULL::int,
                      NULL::boolean, NULL::text, NULL::text, NULL::uuid, NULL::boolean, NULL::text, v_visited;
END;
$$;

COMMENT ON FUNCTION thought_impact_walk(uuid, text, int, int) IS
  'What rests on a thought, walked down (SMD-3897): level by level from p_thought with a walk-global seen set (026''s shape: each thought expanded once, so a cycle ends there), one row per dependency found. dependent_class thought: a thought resting on one the walk holds, found once at its first level, through an active support record''s entry (via support, its relation and set_no; exact, at the source fingerprint recorded), an active citation (via citation, its stance; loose), derived_from on a thought with no active support record (via derived_from; loose) or a lineage row whose artifact is another thought (via its kind; exact) — the edges the walk follows; one found at p_max_depth is listed and not expanded. item: an open item raised from a thought the walk holds (via origin, relation its status; loose), for every thought listed. relation: at depth 1 only, each active judged relation or thread edge with p_thought on either side, its word related, evolves or duplicate (a distinct verdict is left out) (via its word, relation newer or older: the other thought''s side; loose; never followed). artifact: each lineage row a thought the walk holds fed, but a relation''s and one whose artifact is another thought, once, on the lowest frontier input it can be listed on (via its kind, produced_by, legacy; exact). version, for an exact row: replaced (it rests on p_thought at p_fingerprint), current (at the fingerprint that thought has now) or earlier. p_max_depth clamped 1..10 (default 5), p_work_cap (rows) 1..10000 (default 10000); rows go out level by level, each level thoughts, items, relations, artifacts, in a fixed order. Last, one row of class walk: via the cut (none; depth: a thought at the depth bound has a dependent not yet seen; work: the work bound reached, which outranks depth), depth the deepest level a thought was listed at, visited the thoughts walked to the end of a level with the root, relation the kinds the role cannot read, comma-joined (support, citation and relation without thought_facets — derived_from then listed as it stands —, lineage without derivations, item without open_items). Nothing for an id that is no thought. Sentinel ob1:impact-walk-bounded. STABLE. Migration 177 / SMD-3897.';

-- ---------------------------------------------------------------------------
-- 2. thought_impact — the report, ordered and paged
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION thought_impact(
  p_thought     uuid,
  p_fingerprint text DEFAULT NULL,
  p_max_depth   int  DEFAULT 5,
  p_work_cap    int  DEFAULT 10000,
  p_after       text DEFAULT NULL,
  p_limit       int  DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET jit = off
AS $$
DECLARE
  v_limit int := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
  v_fp    text;
  v_out   jsonb;
BEGIN
  IF p_thought IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) INTO v_fp FROM thoughts t WHERE t.id = p_thought;
  IF NOT FOUND THEN
    -- Two statements: a privilege is checked for every table a statement
    -- names, so one IF holding both would raise for a role without the
    -- ledger (review pass 1).
    IF has_table_privilege('thought_forgotten', 'SELECT') THEN
      IF EXISTS (SELECT 1 FROM thought_forgotten f WHERE f.thought_id = p_thought) THEN
        RETURN jsonb_build_object('forgotten', true);
      END IF;
    END IF;
    RETURN NULL;
  END IF;
  -- A cursor is an entry's sort key, as built below; checked once the thought
  -- is known, so an id that is no thought answers NULL whatever the cursor.
  IF p_after IS NOT NULL AND p_after !~ '^[1-4]\.[01]\.[0-9]{2}\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[a-z_]+\.([0-9a-f-]{36}|-)\.[0-9]{3}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_CURSOR');
  END IF;

  WITH w AS MATERIALIZED (
         SELECT * FROM thought_impact_walk(p_thought, p_fingerprint, p_max_depth, p_work_cap)
       ),
       -- Action-first: items (open and proposed before done and dropped),
       -- thoughts, relations, artifacts; then depth, dependent, what it rests
       -- on, edge, record, set. The key is that order as one string, compared
       -- byte by byte (COLLATE "C"): every field but the edge is fixed-width,
       -- and '.' sorts below every character an edge's name holds.
       e AS (
         SELECT w.*,
                format('%s.%s.%s.%s.%s.%s.%s.%s',
                       array_position(ARRAY['item', 'thought', 'relation', 'artifact'], w.dependent_class),
                       CASE WHEN w.dependent_class = 'item' AND w.relation IN ('done', 'dropped') THEN 1 ELSE 0 END,
                       lpad(w.depth::text, 2, '0'), w.dependent_id, w.rests_on, w.via,
                       COALESCE(w.record_id::text, '-'), lpad(COALESCE(w.set_no, 0)::text, 3, '0')) COLLATE "C" AS k
           FROM w
          WHERE w.dependent_class <> 'walk'
       ),
       page AS (
         SELECT e.* FROM e
          WHERE p_after IS NULL OR e.k > (p_after COLLATE "C")
          ORDER BY e.k
          LIMIT v_limit + 1
       ),
       shown AS (SELECT page.*, row_number() OVER (ORDER BY page.k) AS n FROM page)
  SELECT jsonb_build_object(
           'thought_id', p_thought,
           'fingerprint', v_fp,
           'replaced', p_fingerprint,
           'max_depth', GREATEST(1, LEAST(COALESCE(p_max_depth, 5), 10)),
           'work_cap', GREATEST(1, LEAST(COALESCE(p_work_cap, 10000), 10000)),
           'complete', m.via = 'none' AND m.relation = '',
           'cut', m.via,
           'reached_depth', m.depth,
           'visited', m.visited,
           'rows', (SELECT count(*) FROM e),
           'counts', jsonb_build_object(
             'items',      (SELECT count(*) FROM e WHERE e.dependent_class = 'item'),
             'live_items', (SELECT count(*) FROM e WHERE e.dependent_class = 'item' AND e.relation IN ('open', 'proposed')),
             'thoughts',   (SELECT count(*) FROM e WHERE e.dependent_class = 'thought'),
             'relations',  (SELECT count(*) FROM e WHERE e.dependent_class = 'relation'),
             'artifacts',  (SELECT count(*) FROM e WHERE e.dependent_class = 'artifact'),
             'legacy',     (SELECT count(*) FROM e WHERE e.legacy)),
           'unread', CASE WHEN m.relation = '' THEN '[]'::jsonb ELSE to_jsonb(string_to_array(m.relation, ',')) END,
           'entries', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                      'class', s.dependent_class, 'depth', s.depth, 'id', s.dependent_id, 'rests_on', s.rests_on,
                      'via', s.via, 'relation', s.relation, 'set', s.set_no, 'exact', s.exact,
                      'fingerprint', s.fingerprint, 'version', s.version, 'record_id', s.record_id,
                      'legacy', s.legacy, 'produced_by', s.produced_by, 'key', s.k) ORDER BY s.k)
               FROM shown s WHERE s.n <= v_limit), '[]'::jsonb),
           'next', (SELECT s.k FROM shown s WHERE s.n = v_limit AND EXISTS (SELECT 1 FROM shown x WHERE x.n > v_limit)))
    INTO v_out
    FROM w m
   WHERE m.dependent_class = 'walk';
  RETURN v_out;
END;
$$;

COMMENT ON FUNCTION thought_impact(uuid, text, int, int, text, int) IS
  'What correcting a thought touches (SMD-3897): thought_impact_walk''s rows, ordered action-first — items (open and proposed before done and dropped), then thoughts, relations and artifacts, each by depth, then dependent, what it rests on, edge, record and set — and one page of p_limit (1..500, default 100) after the cursor p_after: {thought_id, fingerprint (now), replaced (p_fingerprint), max_depth, work_cap (as clamped), complete (no cut and nothing unread), cut (none | depth | work), reached_depth, visited, rows, counts {items, live_items, thoughts, relations, artifacts, legacy}, unread [kinds], entries [{class, depth, id, rests_on, via, relation, set, exact, fingerprint, version, record_id, legacy, produced_by, key}], next (the key to pass as p_after for the next page; null on the last)}. Each page walks again and continues after the key, so no entry repeats while the rows stand still; a row written between pages may be missed, or, once it moves in the order (an item''s status), listed again. Recorded dependencies only: a mention is none. {forgotten: true} for a forgotten thought, NULL for an id that is no thought, {ok: false, error: BAD_CURSOR} for a p_after not shaped as an entry''s key (a key from another walk is paged after: binding a cursor to its walk is the caller''s). STABLE. Migration 177 / SMD-3897.';
