-- =============================================================================
-- Migration 156: the agenda weighs what an item gates, ahead of counting it
--                (SMD-4594)
-- =============================================================================
--
-- WHY
--   122's unblocks term counts the open items an item blocks and never reads
--   what they are, and 137 broke a tie on the score by that count. On
--   2026-11-27 both dogfood boards listed a High blocking three Medium spikes
--   (3.2) ahead of two Highs that each block the agent runner (3.1): three
--   against two. The maintainer decided the rule (docs/priority.md, "Weighing
--   what an item gates", D2, D5, D6): among items of one level plus urgency,
--   a blocker is ordered by the highest level, then the soonest due time,
--   among the open items it blocks, ahead of the count of them, and a row the
--   key moves names the item it read.
--
-- WHAT
--   * ob1_gated_keys(keys, depth, inferred): for each ticket asked, the one
--     open item behind it, along active Linear blocks / blocked_by links
--     (ob1_item_unblocks's reading of a hop) to `depth` hops, that states the
--     highest counted level, and among those the soonest due time; with how
--     many hops away it is. Exact: every item behind a blocker is read, not
--     the first 50 as the count reads them. Level and date come from the same
--     item (taken from two, the order was not best on 184 of 3,000 small
--     graphs).
--   * The ten-argument agenda's order, under both orders, after the leading
--     due keys of `due`: the level plus the urgency (the score less its
--     unblocks term); the sooner own due time; the gated level, higher first;
--     the gated due time, sooner first; the score (among items of one level
--     plus urgency, the unblocks step alone); the count (137); kind and key.
--   * Each row gains `gates` ({key, level, due_at, hops}, null for none) and
--     `score_rank`, the place 137's order gave it: effective, the sooner due
--     time, the count, kind, key. The list no longer follows its `effective`
--     column (D6's accepted cost). `moved_by` says what put a row above any
--     row whose score's place is better, compared row against row over the
--     whole list: `gates`, where the chain without the gated key has that row
--     first too; `due`, where the own due time, read before the step, did.
--   * Every score stays as it was. effective_priority, its weights, search's
--     blend and the weekly digest are untouched and keep counting.
--
-- DECIDED IN THIS BUILD (the ticket left each to it)
--   * The item's own due time is compared before the key, as D5 words it (a
--     blocker's own due time outranks what it gates); the maintainer kept it
--     there on 2026-11-29, over the key before it. So inside one urgency
--     window a sooner own due time now also outranks the unblocks step, where
--     137 compared the step first: the one place the order moves with no
--     gated level in play.
--   * `due` takes the same chain after its leading due keys.
--   * The walk passes through a level-0 item, as the count's walk does: only
--     a settled item stops it. A stated None passes nothing itself.
--   * Passing nothing: a blocked item with no counted level (a tier-4 level
--     counts only under count_inferred, as in the score), at level 0, or
--     settled; and a ticket the brain does not hold, which is open with no
--     level and is walked through. A level a blocked item only inherits, from
--     its parent or the ticket it serves, is not a counted one and passes
--     nothing either.
--   * A ticket on a blocks ring never reads itself.
--
-- HOW IT IS READ
--   By passes, not by walking each candidate. One frontier a hop from all the
--   candidates together gathers the links out of every item within depth - 1
--   hops, each probed by index from the item (a LATERAL the planner cannot
--   reorder: two other spellings read the whole link table once a generic plan
--   was cached, 215 ms against 4 ms for 1,000 unlinked candidates). Each
--   blocked end's level and due time are read once. Then `depth` passes over
--   those links carry, for each item, the best two distinct items behind it:
--   two, so that a candidate on a ring can leave itself out and still read
--   the best of the rest. Walking each candidate apart read every (candidate,
--   item) pair: 3 million for 1,000 candidates behind a hub of 3,000.
--
-- WHO READS
--   As 137: the server, through the agenda tool (MCP), GET /v1/agenda and
--   plan_context's board section.
--
-- SAFETY
--   One function added and one replaced, its signature, return type,
--   volatility and ACL as 137 left them (CREATE OR REPLACE keeps the grants).
--   No row is touched. A server before this one reads the same answer shape
--   and ignores the three new fields. MINOR under the version rules.
--
-- Prerequisites
--   034 (query_log), 068 (ob1_ticket_head), 071 (ob1_system_gates), 115
--   (work_claims), 122 (effective_priority, ob1_priority_counted), 123
--   (result_items, ob1_item_blockers), 125 (ob1_priority_due), 128
--   (ob1_priority_defaults) and 137 (the ten-argument agenda), whose body this
--   replaces. Applied by `bun db/migrate.ts`; re-applied alone, both functions
--   are replaced again.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not
-- hold (052's shape).
DO $qc$
BEGIN
  IF to_regprocedure('agenda(jsonb, jsonb, integer, boolean, boolean, boolean, jsonb, timestamp with time zone, boolean, text)') IS NULL
     OR to_regprocedure('ob1_item_blockers(text, text)') IS NULL OR to_regprocedure('effective_priority(jsonb, jsonb, timestamp with time zone)') IS NULL
     OR to_regprocedure('ob1_priority_counted(text, text, boolean)') IS NULL OR to_regprocedure('ob1_priority_due(priority_assertions, text, text, boolean)') IS NULL
     OR to_regprocedure('ob1_priority_defaults()') IS NULL OR to_regprocedure('ob1_system_gates(text)') IS NULL
     OR to_regclass('ob1_ticket_head') IS NULL OR to_regclass('work_claims') IS NULL OR to_regclass('query_log') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('query_log') AND attname = 'result_items' AND NOT attisdropped) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 156 needs 034, 068, 071, 115, 122, 123, 125, 128 and 137 (query_log and its result_items, ob1_ticket_head, ob1_system_gates, work_claims, effective_priority, ob1_priority_counted, ob1_item_blockers, ob1_priority_due, ob1_priority_defaults, the ten-argument agenda); this schema lacks one',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- ob1_gated_keys — the one open item behind each ticket that the agenda reads
-- ---------------------------------------------------------------------------
-- Linear tickets alone: the agenda's other candidates, open items, hold no
-- links, and a link stays inside its system (a blocks facet's system is its
-- holder's, a blocked_by facet's its holder's source row's).
--
-- The order among items behind a blocker: the higher counted level, the
-- sooner due time (none last), the fewer hops, the key. Every node keeps its
-- best two distinct items, which is exact for "the best other than one": the
-- best two of a union are among the best two of each part, and an item's
-- fewest hops through the child that gives them keep its place there.
CREATE OR REPLACE FUNCTION ob1_gated_keys(p_keys text[], p_depth int, p_inferred boolean)
RETURNS TABLE (key text, gate_key text, gate_level smallint, gate_due timestamptz, gate_hops int)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  v_front text[];
  v_seen  text[];
  v_nb    text[];
  v_nd    text[];
  v_from  text[];
  v_to    text[];
  n_key   text[];
  n_level int[];
  n_due   timestamptz[];
  s_node  text[];
  s_src   text[];
  s_level int[];
  s_due   timestamptz[];
  s_hops  int[];
BEGIN
  IF p_keys IS NULL OR p_depth IS NULL OR p_depth < 1 OR NOT ob1_system_gates('linear') THEN
    RETURN;
  END IF;
  SELECT array_agg(DISTINCT k) INTO v_front FROM unnest(p_keys) k WHERE k IS NOT NULL;
  IF v_front IS NULL THEN
    RETURN;
  END IF;
  v_seen := v_front;
  -- The links out of every item within p_depth - 1 hops of a candidate, each to an end that is not settled.
  FOR d IN 1 .. p_depth LOOP
    SELECT array_agg(x.blocker), array_agg(x.blocked) INTO v_nb, v_nd
      FROM (SELECT DISTINCT w.key AS blocker, b.blocked
              FROM unnest(v_front) AS w(key)
              CROSS JOIN LATERAL (
                -- A blocks link w's own linear row holds: its target is blocked.
                SELECT f.payload->>'target' AS blocked
                  FROM thought_sources h
                  JOIN thought_facets f ON f.thought_id = h.thought_id AND f.kind = 'link' AND f.valid_until IS NULL
                                       AND f.payload->>'system' = h.system AND f.payload->>'relation' = 'blocks'
                 WHERE h.system = 'linear' AND h.identity = w.key
                UNION
                -- A blocked_by link naming w: its holder is blocked.
                SELECT s.identity
                  FROM thought_facets f
                  JOIN thought_sources s ON s.thought_id = f.thought_id AND s.system = f.payload->>'system'
                 WHERE f.kind = 'link' AND f.valid_until IS NULL AND f.payload->>'relation' = 'blocked_by'
                   AND f.payload->>'system' = 'linear' AND f.payload->>'target' = w.key) b
              LEFT JOIN ob1_ticket_head th ON th.issue_key = md5(b.blocked)::uuid AND th.issue = b.blocked
             WHERE b.blocked <> w.key AND NOT COALESCE(th.status_type = ANY(node_settled_types()), false)) x;
    EXIT WHEN v_nb IS NULL;
    v_from := v_from || v_nb;
    v_to := v_to || v_nd;
    SELECT array_agg(y.k) INTO v_front
      FROM (SELECT k FROM unnest(v_nd) k EXCEPT SELECT k FROM unnest(v_seen) k) y;
    EXIT WHEN v_front IS NULL;
    v_seen := v_seen || v_front;
  END LOOP;
  IF v_from IS NULL THEN
    RETURN;
  END IF;
  -- Each blocked end that passes something: a counted level above 0, with its due time (122's reading of both).
  SELECT array_agg(k.key), array_agg(w.level::int), array_agg(d.due_at) INTO n_key, n_level, n_due
    FROM (SELECT DISTINCT t AS key FROM unnest(v_to) t) k
    CROSS JOIN LATERAL ob1_priority_counted('ticket', k.key, COALESCE(p_inferred, false)) w
    CROSS JOIN LATERAL ob1_priority_due(w, 'ticket', k.key, COALESCE(p_inferred, false)) d
   WHERE w.level > 0;
  IF n_key IS NULL THEN
    RETURN;
  END IF;
  -- One pass a hop: an item's best two are the best two among what each item it blocks is, and holds from the pass before.
  FOR d IN 1 .. p_depth LOOP
    SELECT array_agg(z.node), array_agg(z.src), array_agg(z.level), array_agg(z.due), array_agg(z.hops)
      INTO s_node, s_src, s_level, s_due, s_hops
      FROM (SELECT y.*, row_number() OVER (PARTITION BY y.node ORDER BY y.level DESC, y.due ASC NULLS LAST, y.hops, y.src) AS rn
              FROM (SELECT e.blocker AS node, x.src, x.level, x.due, min(x.hops) AS hops
                      FROM unnest(v_from, v_to) AS e(blocker, blocked)
                      JOIN (SELECT n.key AS node, n.key AS src, n.level, n.due, 1 AS hops
                              FROM unnest(n_key, n_level, n_due) AS n(key, level, due)
                            UNION ALL
                            SELECT s.node, s.src, s.level, s.due, s.hops + 1
                              FROM unnest(s_node, s_src, s_level, s_due, s_hops) AS s(node, src, level, due, hops)) x
                        ON x.node = e.blocked
                     GROUP BY e.blocker, x.src, x.level, x.due) y) z
     WHERE z.rn <= 2;
  END LOOP;
  RETURN QUERY
    SELECT DISTINCT ON (s.node) s.node, s.src, s.level::smallint, s.due, s.hops
      FROM unnest(s_node, s_src, s_level, s_due, s_hops) AS s(node, src, level, due, hops)
     WHERE s.node = ANY(p_keys) AND s.src <> s.node
     ORDER BY s.node, s.level DESC, s.due ASC NULLS LAST, s.hops, s.src;
END;
$$;
COMMENT ON FUNCTION ob1_gated_keys(text[], int, boolean) IS
  'What each ticket in p_keys gates: of the open items behind it, along active Linear blocks / blocked_by links in a gating system (ob1_item_unblocks''s reading of a hop) to p_depth hops and never through a settled item, the one stating the highest counted level (116''s rule; tier 4 only with p_inferred), then the soonest due time (ob1_priority_due), then the fewest hops, then its key: gate_key, gate_level, gate_due (null for none) and gate_hops. Exact, with no cap. One row a ticket that gates such an item, none for any other: an item with no counted level, at level 0 or settled passes nothing, a level-0 or unheld item is walked through, an inherited level is not counted, and a ticket never reads itself around a ring. Read by passes over the links within reach of all the tickets together, not by walking each. The agenda''s gated key. Migration 156 / SMD-4594.';

-- ---------------------------------------------------------------------------
-- agenda — 137's, the gated key ahead of the unblocks step, and named on the row
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION agenda(
  p_scope            jsonb,
  p_holder           jsonb,
  p_limit            int,
  p_include_blocked  boolean,
  p_include_claimed  boolean,
  p_include_proposed boolean,
  p_weights          jsonb,
  p_now              timestamptz,
  p_include_started  boolean,
  p_order            text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  c_key CONSTANT text := '^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$';
  v_bad      text;
  v_source   text;
  v_project  text;
  v_label    text;
  v_mine     boolean := p_holder IS NOT NULL;
  v_name     text;
  v_agent    uuid;
  v_cands    jsonb;
  v_n        int;
  v_scored   jsonb := '[]';
  v_off      int := 0;
  v_rows     jsonb;
  v_board    jsonb;
  v_claims_ok boolean := has_table_privilege('work_claims', 'SELECT');
  v_claims   jsonb := '{}';
  v_mine_issues text[] := '{}';
  v_beat_at  timestamptz;
  v_beat     text;
  v_claims_live int;
  v_keys     text[];
  v_keyed    jsonb;
  v_w        jsonb;
  v_gates    jsonb := '{}';
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION USING MESSAGE = format('an agenda shows 1 to 100 items; %s is not', COALESCE(p_limit::text, 'NULL')), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_include_blocked IS NULL OR p_include_claimed IS NULL OR p_include_proposed IS NULL OR p_include_started IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'agenda''s include flags are true or false, never NULL', ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The order (129, SMD-4192): priority, 126's, or due, the dated items first.
  IF p_order IS NULL OR p_order NOT IN ('priority', 'due') THEN
    RAISE EXCEPTION USING MESSAGE = format('an agenda''s order is priority or due; %s is not', COALESCE(quote_literal(left(p_order, 40)), 'NULL')), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_scope IS NOT NULL AND jsonb_typeof(p_scope) <> 'object' THEN
    RAISE EXCEPTION USING MESSAGE = 'an agenda''s scope is a JSON object of source, project, label and keys', ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT string_agg(k, ', ' ORDER BY k) INTO v_bad FROM jsonb_object_keys(COALESCE(p_scope, '{}')) k WHERE k NOT IN ('source', 'project', 'label', 'keys');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING MESSAGE = format('not an agenda scope: %s (the scopes are keys, label, project and source)', left(v_bad, 200)), ERRCODE = 'invalid_parameter_value';
  END IF;
  -- White space alone: JS trim()'s white space, named code point by code point and not [:space:], whose set is the
  -- collation's (review pass 10: ASCII alone under one, U+0085 among it under PGlite's, which trim() keeps), so
  -- the check refuses exactly what the schema refuses, under any collation.
  SELECT string_agg(k, ', ' ORDER BY k) INTO v_bad FROM jsonb_each(COALESCE(p_scope, '{}')) e(k, v)
   WHERE k <> 'keys' AND (jsonb_typeof(v) <> 'string' OR (v #>> '{}') !~ '[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' OR length(v #>> '{}') > 200);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING MESSAGE = format('an agenda scope is a non-empty string of at most 200 characters: %s', v_bad), ERRCODE = 'invalid_parameter_value';
  END IF;
  v_source := p_scope->>'source'; v_project := p_scope->>'project'; v_label := p_scope->>'label';
  -- keys (126, SMD-2684): the tickets named, 1 to 500 keys in their upper-case form, a duplicate counted once. Tickets
  -- alone: no open item is named by a key a caller holds. It stands alone (review pass 2): beside a source, project,
  -- label or holder, a named open ticket outside that scope would be in no list at all.
  IF p_scope ? 'keys' THEN
    IF jsonb_typeof(p_scope->'keys') <> 'array' OR jsonb_array_length(p_scope->'keys') NOT BETWEEN 1 AND 500
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_scope->'keys') k WHERE jsonb_typeof(k) <> 'string' OR (k #>> '{}') !~ c_key) THEN
      RAISE EXCEPTION USING MESSAGE = 'an agenda''s keys scope is 1 to 500 ticket keys, such as SMD-1234', ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_source IS NOT NULL OR v_project IS NOT NULL OR v_label IS NOT NULL OR v_mine THEN
      RAISE EXCEPTION USING MESSAGE = 'an agenda''s keys scope stands alone: no source, project, label or holder beside it', ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT array_agg(DISTINCT k ORDER BY k) INTO v_keys FROM jsonb_array_elements_text(p_scope->'keys') k;
  END IF;
  IF p_now IS NULL OR NOT isfinite(p_now) THEN
    RAISE EXCEPTION USING MESSAGE = 'agenda''s clock is a moment', ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_mine THEN
    IF jsonb_typeof(p_holder) <> 'object' OR COALESCE(btrim(p_holder->>'name'), '') = '' THEN
      RAISE EXCEPTION USING MESSAGE = 'agenda: a holder is the calling key''s {name, agent_id}', ERRCODE = 'invalid_parameter_value';
    END IF;
    v_name := p_holder->>'name';
    v_agent := CASE WHEN p_holder->>'agent_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (p_holder->>'agent_id')::uuid END;
    IF NOT v_claims_ok THEN
      RAISE EXCEPTION USING MESSAGE = 'agenda: holder mine reads work_claims, which this role may not (the claims group)', ERRCODE = 'insufficient_privilege';
    END IF;
    -- 115's holder rule: a claim made under an agent id is that id's, one made by name alone that name's. With no
    -- agent id to hand (the registry away), the key's name finds both: key names are unique.
    SELECT COALESCE(array_agg(DISTINCT w.issue), '{}') INTO v_mine_issues
      FROM work_claims w
     WHERE w.released_at IS NULL AND w.expires_at > p_now
       AND CASE WHEN v_agent IS NOT NULL THEN w.holder_agent_id = v_agent OR (w.holder_agent_id IS NULL AND w.holder_name = v_name)
                ELSE w.holder_name = v_name END;
  END IF;

  -- The weights checked whatever the scope holds: 122 refuses a bad one, and a
  -- scope matching nothing would otherwise never call it (review pass 7).
  IF p_weights IS NOT NULL THEN
    PERFORM count(*) FROM effective_priority('[]'::jsonb, p_weights, p_now);
  END IF;

  -- The candidates, in the scope.
  SELECT COALESCE(jsonb_agg(c ORDER BY c->>'kind', c->>'key'), '[]') INTO v_cands
    FROM (
      SELECT jsonb_build_object('kind', 'ticket', 'key', h.issue, 'source', 'linear',
                                'title', left(split_part(t.content, E'\n', 1), 200),
                                'project', t.metadata->>'project', 'status', h.status, 'status_type', h.status_type) AS c
        FROM ob1_ticket_head h
        JOIN thoughts t ON t.id = h.head_id
       WHERE h.status_type = ANY(node_lifecycle_types()) AND NOT h.status_type = ANY(node_settled_types())
         AND h.issue ~ c_key
         AND (v_source IS NULL OR v_source = 'linear')
         AND (v_project IS NULL OR t.metadata->>'project' = v_project)
         AND (v_label IS NULL OR (jsonb_typeof(t.metadata->'labels') = 'array' AND t.metadata->'labels' ? v_label))
         AND (NOT v_mine OR h.issue = ANY(v_mine_issues))
         AND (v_keys IS NULL OR h.issue = ANY(v_keys))
      UNION ALL
      SELECT jsonb_build_object('kind', 'item', 'key', i.item_id::text, 'source', COALESCE(i.plugin, 'items'),
                                'title', left(i.text, 200), 'status', i.status, 'owner', i.owner)
        FROM open_items i
       WHERE (i.status = 'open' OR (p_include_proposed AND i.status = 'proposed'))
         AND v_project IS NULL AND v_label IS NULL AND NOT v_mine AND v_keys IS NULL
         AND (v_source IS NULL OR (v_source = 'items' AND i.plugin IS NULL) OR (v_source NOT IN ('linear', 'items') AND i.plugin = v_source))
    ) x;
  v_n := jsonb_array_length(v_cands);

  -- Scored by 122, a thousand at a time (its bound).
  WHILE v_off < v_n LOOP
    SELECT COALESCE(jsonb_agg(to_jsonb(e)), '[]') INTO v_rows
      FROM effective_priority(
             (SELECT jsonb_agg(jsonb_build_object('kind', c->>'kind', 'key', c->>'key'))
                FROM jsonb_array_elements(v_cands) WITH ORDINALITY AS a(c, n) WHERE a.n > v_off AND a.n <= v_off + 1000),
             p_weights, p_now) e;
    v_scored := v_scored || v_rows;
    v_off := v_off + 1000;
  END LOOP;

  -- What each candidate ticket gates (SMD-4594): the open item behind it with the highest counted level, then the
  -- soonest due time, read to the walk's depth under the weights this read scores with. An open item holds no links.
  v_w := ob1_priority_defaults() || COALESCE(p_weights, '{}');
  SELECT COALESCE(jsonb_object_agg(g.key, jsonb_build_object('key', g.gate_key, 'level', g.gate_level, 'due_at', g.gate_due, 'hops', g.gate_hops)), '{}')
    INTO v_gates
    FROM ob1_gated_keys(ARRAY(SELECT c->>'key' FROM jsonb_array_elements(v_cands) c WHERE c->>'kind' = 'ticket'),
                        (v_w->>'depth')::numeric::int, (v_w->>'count_inferred')::boolean) g;

  -- Board-sync's last heartbeat (db/pass-stamp.ts writes its value as JSON); a
  -- value jsonb cannot take (no JSON, a \u0000, a number past numeric: any
  -- data exception) names no outcome, and never fails the read.
  SELECT o.updated_at, o.value INTO v_beat_at, v_beat FROM ob1_config o WHERE o.key = 'heartbeat:board-sync';
  IF v_beat_at IS NOT NULL THEN
    BEGIN
      v_board := jsonb_build_object('at', v_beat_at, 'outcome', (v_beat::jsonb)->'outcome');
    EXCEPTION WHEN data_exception THEN
      v_board := jsonb_build_object('at', v_beat_at, 'outcome', NULL);
    END;
  END IF;

  -- The claims on the candidate tickets, read only when this role may (the
  -- claims group is soft: without it every read's claim label says the claims
  -- could not be read, and so does this one, `claims_read` false).
  IF v_claims_ok THEN
    SELECT COALESCE(jsonb_object_agg(x.issue, jsonb_build_object('live', x.live, 'lapsed', x.lapsed)), '{}') INTO v_claims
      FROM (SELECT w.issue,
                   jsonb_agg(jsonb_build_object('holder', w.holder_name, 'piece', w.piece, 'label', w.label, 'expires_at', w.expires_at)
                             ORDER BY w.claimed_at) FILTER (WHERE w.expires_at > p_now) AS live,
                   jsonb_agg(jsonb_build_object('holder', w.holder_name, 'piece', w.piece, 'expired_at', w.expires_at)
                             ORDER BY w.claimed_at) FILTER (WHERE w.expires_at <= p_now) AS lapsed
              FROM work_claims w
             WHERE w.released_at IS NULL
               AND w.issue IN (SELECT c->>'key' FROM jsonb_array_elements(v_cands) c WHERE c->>'kind' = 'ticket')
             GROUP BY w.issue) x;
    SELECT count(*) INTO v_claims_live FROM work_claims w WHERE w.released_at IS NULL AND w.expires_at > p_now;
  END IF;

  -- The keys named that are no candidate (126): a ticket whose head is settled, or carries a status type this brain
  -- does not know, with its status; and a key no thought records. A planner's "this was done already" and "the
  -- brain has no such ticket" (SMD-2684). The candidate rule's own test, negated, so the two partition the keys
  -- that have a head.
  IF v_keys IS NOT NULL THEN
    SELECT jsonb_build_object(
             'others', COALESCE((SELECT jsonb_agg(jsonb_build_object('key', h.issue, 'title', left(split_part(t.content, E'\n', 1), 200),
                                                                     'status', h.status, 'status_type', h.status_type,
                                                                     'settled', COALESCE(h.status_type = ANY(node_settled_types()), false))
                                                  ORDER BY h.issue)
                                   FROM ob1_ticket_head h JOIN thoughts t ON t.id = h.head_id
                                  WHERE h.issue = ANY(v_keys)
                                    AND NOT COALESCE(h.status_type = ANY(node_lifecycle_types()) AND NOT h.status_type = ANY(node_settled_types()), false)), '[]'),
             -- A key whose prefix no ticket here carries (UTF-8, SHA-256) is no ticket at all: not missing (review pass 2).
             'missing', COALESCE((SELECT jsonb_agg(k ORDER BY k) FROM unnest(v_keys) k
                                   WHERE NOT EXISTS (SELECT 1 FROM ob1_ticket_head h WHERE h.issue = k)
                                     AND EXISTS (SELECT 1 FROM ob1_ticket_head h WHERE h.issue LIKE split_part(k, '-', 1) || '-%')), '[]'))
      INTO v_keyed;
  END IF;

  RETURN (
    WITH scored AS (
      SELECT c, s
        FROM jsonb_array_elements(v_cands) c
        JOIN jsonb_array_elements(v_scored) s ON s->>'item_kind' = c->>'kind' AND s->>'item_key' = c->>'key'
    ), judged AS (
      -- An absent ticket, or an empty half, reads as SQL NULL: an empty half's
      -- jsonb_agg was NULL, which jsonb_build_object stored as JSON null.
      SELECT sc.c, sc.s, COALESCE((sc.s->>'waiting')::boolean, false) AS waiting,
             CASE WHEN sc.c->>'kind' = 'ticket' THEN NULLIF(v_claims->(sc.c->>'key')->'live', 'null'::jsonb) END AS live,
             CASE WHEN sc.c->>'kind' = 'ticket' THEN NULLIF(v_claims->(sc.c->>'key')->'lapsed', 'null'::jsonb) END AS lapsed,
             CASE WHEN sc.c->>'kind' = 'ticket' THEN ob1_item_blockers('ticket', sc.c->>'key') ELSE '{}'::text[] END AS blockers,
             CASE WHEN sc.c->>'kind' = 'ticket' THEN v_gates->(sc.c->>'key') END AS gate
        FROM scored sc
    ), kept AS (
      SELECT j.*
        FROM judged j
       WHERE NOT j.waiting
         AND (p_include_blocked OR cardinality(j.blockers) = 0)
         AND (p_include_claimed OR v_mine OR j.live IS NULL)
         AND (p_include_started OR j.live IS NOT NULL OR (j.c->>'status_type') IS DISTINCT FROM 'started')
    ), placed AS (
      -- The level plus the urgency: the score less its unblocks term (numeric, so exact). D5's "one score".
      SELECT k.*, (k.s->>'effective')::numeric
                  - COALESCE((SELECT sum((t->>'value')::numeric) FROM jsonb_array_elements(k.s->'terms') t WHERE t->>'term' = 'unblocks'), 0) AS base
        FROM kept k
    ), ranked AS (
      -- due (129): the dated items first, soonest due first, so the longest overdue leads; then the undated. A stated
      -- None (level 0) counts as undated: 122 gives it no urgency and never calls it overdue, so its date leads
      -- nothing (review pass 3, the maintainer's amendment of 2026-11-10). Under priority both leading keys are NULL
      -- alike. Then, under either order (SMD-4594, docs/priority.md D2, D5, D6): the level plus the urgency; the
      -- sooner own due time; the gated key, the higher level and then the sooner due time of the one open item read
      -- behind it; the unblocks step (the whole score, which among items of one level plus urgency differs by the
      -- step alone); the more open items it unblocks (137, 122's count to its cap); kind and key. No score moves.
      -- score_rank is the place 137's order gave: effective, the sooner due time, the count, kind, key.
      -- ungated_rank is the place this chain gives with the gated key left out. It is not answered: moved_by, below,
      -- reads it to say what put a row above one whose score's place is better (review passes 1 and 2).
      SELECT p.*, row_number() OVER (ORDER BY CASE WHEN p_order = 'due' THEN (p.s->>'due_at') IS NULL OR COALESCE((p.s->>'level')::numeric = 0, false) END,
                                              CASE WHEN p_order = 'due' AND NOT COALESCE((p.s->>'level')::numeric = 0, false) THEN (p.s->>'due_at')::timestamptz END,
                                              p.base DESC, (p.s->>'due_at')::timestamptz ASC NULLS LAST,
                                              (p.gate->>'level')::int DESC NULLS LAST, (p.gate->>'due_at')::timestamptz ASC NULLS LAST,
                                              (p.s->>'effective')::numeric DESC,
                                              COALESCE((p.s->>'unblocks')::int, 0) DESC,
                                              p.c->>'kind', p.c->>'key') AS rank,
                  row_number() OVER (ORDER BY CASE WHEN p_order = 'due' THEN (p.s->>'due_at') IS NULL OR COALESCE((p.s->>'level')::numeric = 0, false) END,
                                              CASE WHEN p_order = 'due' AND NOT COALESCE((p.s->>'level')::numeric = 0, false) THEN (p.s->>'due_at')::timestamptz END,
                                              (p.s->>'effective')::numeric DESC, (p.s->>'due_at')::timestamptz ASC NULLS LAST,
                                              COALESCE((p.s->>'unblocks')::int, 0) DESC,
                                              p.c->>'kind', p.c->>'key') AS score_rank,
                  row_number() OVER (ORDER BY CASE WHEN p_order = 'due' THEN (p.s->>'due_at') IS NULL OR COALESCE((p.s->>'level')::numeric = 0, false) END,
                                              CASE WHEN p_order = 'due' AND NOT COALESCE((p.s->>'level')::numeric = 0, false) THEN (p.s->>'due_at')::timestamptz END,
                                              p.base DESC, (p.s->>'due_at')::timestamptz ASC NULLS LAST,
                                              (p.s->>'effective')::numeric DESC,
                                              COALESCE((p.s->>'unblocks')::int, 0) DESC,
                                              p.c->>'kind', p.c->>'key') AS ungated_rank
        FROM placed p
    )
    SELECT jsonb_build_object(
      'items', COALESCE((SELECT jsonb_agg(
                 r.c || jsonb_build_object(
                   'rank', r.rank,
                   'effective', (r.s->>'effective')::numeric,
                   'level', r.s->'level',
                   'inherited_from', r.s->'inherited_from',
                   'due_at', r.s->'due_at',
                   'due_from', r.s->'due_from',
                   'urgency', (r.s->>'urgency')::numeric,
                   'overdue', (r.s->>'overdue')::boolean,
                   'unblocks', (r.s->>'unblocks')::int,
                   'gates', r.gate,
                   'score_rank', r.score_rank,
                   -- What put it above a row whose score's place is better, row against row: its gate, where the chain
                   -- without the gated key has that row first too; else its own due time, read before the step. A
                   -- place number alone misses a row that passes one row and is passed by another (review pass 2).
                   -- In the gates arm the score's place always holds: the own due time is compared before the gated
                   -- key, so the key reorders only rows tied on level, urgency and due time, which the chain without
                   -- it orders as the score does. It is kept so the two arms read alike (review pass 3).
                   'moved_by', (SELECT COALESCE(jsonb_agg(m.why ORDER BY m.why), '[]')
                                  FROM (SELECT 'gates' AS why WHERE EXISTS (SELECT 1 FROM ranked o WHERE o.rank > r.rank AND o.score_rank < r.score_rank AND o.ungated_rank < r.ungated_rank)
                                        UNION ALL
                                        SELECT 'due' WHERE EXISTS (SELECT 1 FROM ranked o WHERE o.rank > r.rank AND o.score_rank < r.score_rank AND o.ungated_rank > r.ungated_rank)) m),
                   'terms', r.s->'terms',
                   'winner', r.s->'winner',
                   'claimed', r.live,
                   'lapsed_claim', r.lapsed,
                   'blockers', to_jsonb(r.blockers))
                 ORDER BY r.rank) FROM ranked r WHERE r.rank <= p_limit), '[]'),
      'total', (SELECT count(*) FROM ranked),
      'unknown', (SELECT count(*) FROM ranked r WHERE r.s->'level' = 'null'::jsonb AND r.s->'inherited_from' = 'null'::jsonb),
      'left_out', jsonb_build_object(
        'blocked', (SELECT count(*) FROM judged j WHERE NOT p_include_blocked AND cardinality(j.blockers) > 0
                                                    AND NOT j.waiting),
        'claimed', (SELECT count(*) FROM judged j WHERE NOT (p_include_claimed OR v_mine) AND j.live IS NOT NULL
                                                    AND NOT j.waiting
                                                    AND (p_include_blocked OR cardinality(j.blockers) = 0)),
        'started', (SELECT count(*) FROM judged j WHERE NOT p_include_started AND (j.c->>'status_type') = 'started'
                                                    AND NOT j.waiting
                                                    AND (p_include_blocked OR cardinality(j.blockers) = 0)
                                                    AND j.live IS NULL),
        'waiting', (SELECT count(*) FROM judged j WHERE j.waiting)),
      'board_sync', v_board,
      'claims_read', v_claims_ok,
      'claims_live', v_claims_live,
      -- The named tickets a not_before ahead keeps out (always left out, as 123 leaves them): listed beside, so a named
      -- ticket is in items, others, waiting or missing, never in none (review pass 1).
      'keyed', CASE WHEN v_keyed IS NULL THEN NULL ELSE v_keyed || jsonb_build_object('waiting', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object('key', j.c->>'key', 'title', j.c->>'title', 'status', j.c->'status', 'status_type', j.c->'status_type',
                                                     'not_before', j.s->'not_before') ORDER BY j.c->>'key')
                   FROM judged j WHERE j.waiting), '[]')) END,
      'order', p_order,
      'now', p_now)
  );
END;
$$;
COMMENT ON FUNCTION agenda(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) IS
  'What matters now: every ticket whose head has a known, unsettled status type (its status and status_type on its row) and every open item with status open (proposed too with p_include_proposed), in p_scope (source: linear, items or a plugin''s name; project and label, Linear''s on a ticket; keys, 1 to 500 ticket keys: those tickets alone, no open item, refused beside any other scope or a holder), and with p_holder (a key''s {name, agent_id}) only the tickets it holds a live claim on; scored by effective_priority (122) and sorted by p_order: priority by the level plus the urgency (effective less its unblocks term), then the sooner due time, then what it gates (ob1_gated_keys: the higher counted level, then the sooner due time, of one open item behind it), then effective (the unblocks step), then the more open items it unblocks (122''s count, to its cap), then kind and key; due by the due time, the dated items first, soonest first (so the longest overdue leads), the undated after (a stated None, level 0, counted undated), each tie by the same chain. The order is applied before p_limit, and no score moves: a row''s gates names the item read ({key, level, due_at, hops}, null for none), its score_rank the place effective, the sooner due time and the count alone gave it (137''s order), and its moved_by what put it above any row of the whole list whose score_rank is better: gates, where the chain without the gated key has that row first too, and due, where its own due time, read before the unblocks step, did; both, either or neither ([]). Left out unless asked, and counted: a ticket blocked by an open item (p_include_blocked lists its blockers), a ticket under a live claim (p_include_claimed names the holder), a started ticket no live claim covers (p_include_started lists it; a started ticket under a live claim is a claimed one, listed by p_include_claimed or p_holder), and always an item whose not_before is ahead. A lapsed claim hides nothing, and a listed row names it. Returns {items (the first p_limit, 1 to 100; each with rank, score_rank, moved_by and gates), total, unknown (of total, no counted or inherited level), left_out {blocked, claimed, started, waiting}, board_sync {at, outcome} or null, claims_read (false when this role may not read work_claims: no claim filtered or named, and holder mine refused), claims_live (the live claims this brain records on any ticket, null when claims_read is false: 0 means nothing could be left out for a claim, as on a brain whose board is claimed through another), keyed (null without keys; else {others: each named ticket that is no candidate, its head settled or its status type unknown, with key, title, status, status_type and settled; waiting: each named ticket a not_before ahead keeps out, with key, title, status, status_type and not_before; missing: each named key no thought records whose prefix some ticket carries}), order, now}. Raises 22023 on a bad limit, scope, holder, clock, weight or order, or a NULL include flag; 42501 for holder mine on a role that may not read work_claims. The nine-argument agenda calls this with priority; this one takes no defaults. Migrations 123 (SMD-3669), 124 (SMD-4162), 126 (SMD-2684), 129 (SMD-4192), 137 (SMD-4264) and 156 (SMD-4594).';
