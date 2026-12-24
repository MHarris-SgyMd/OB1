-- =============================================================================
-- Migration 157: the agenda names a blocked item at or above its first row's
--                level, with the startable tickets behind it (SMD-4594)
-- =============================================================================
--
-- WHY
--   A blocks link takes the blocked item off the default agenda: it is one of
--   `left_out.blocked`, a count. So a blocked High or Critical, the reason a
--   blocker leads the list since 156, is itself nowhere on it, and a reader
--   who wants it done has to list every blocked item and walk the links back
--   by hand. docs/priority.md, "What the prototype broke": "The agenda has to
--   name it."
--
-- WHAT
--   * ob1_blocked_roots(keys): for each ticket asked, the open blockers
--     behind it that no open item blocks, each with the fewest links between
--     them. Read back along ob1_item_blockers, with no depth and no cap: the
--     ticket to start is the one at the end of the chain, however long. And,
--     as rows marked `dead`, the ticket's own blockers that no order of work
--     finishes: one on a blocks ring, or behind one.
--   * The ten-argument agenda answers `blocked_above`, null with
--     p_include_blocked (the blocked items are rows then): {floor, total,
--     items}. `floor` is the counted level of the first listed row (its
--     stated, item's or inherited level, or the unknown weight), null when no
--     row is listed. `total` counts the blocked items, of those
--     `left_out.blocked` counts, whose counted level is at or above it: all of
--     them when no row is listed. `items` names the first 10, the higher
--     level first, then the sooner due time, the higher score, kind and key:
--     each with its row's fields, `counted` (the level compared, which
--     `level` shows only when stated), its `blockers`, and `startable`, the first
--     5 listed rows among its roots by place ({key, rank, hops}), with
--     `startable_total`, `roots`, the count of all its roots, and
--     `no_way_out`, its own blockers that no order of work finishes.
--   * No order and no score moves, and no row of `items` changes.
--
-- DECIDED IN THIS BUILD (the ticket left each to it)
--   * The level compared is the one the score counted, so an inherited level
--     and the unknown weight count here, where 156's gated key reads stated
--     levels alone: this asks where the item would stand were it startable.
--   * The first listed row is the first under the order asked, so under
--     `due` the floor is the level of the row due soonest.
--   * With no row listed there is no floor, and the blocked items are named
--     from the highest level down: a board where nothing is startable says
--     what is held.
--   * A startable ticket is a row of this agenda, at any place, past the
--     limit included. A root that is no row (claimed, started, waiting, out
--     of the scope, another system's, or a ticket the brain does not hold) is
--     counted in `roots` and not named.
--   * The limits are fixed: 10 items, 5 startable tickets each.
--   * An item on a blocks ring with no way out has no root: it is named with
--     none. And a root on one chain does not free an item another of whose
--     blockers is on a ring: `no_way_out` names each such blocker of its own.
--
-- WHO READS
--   As 156: the server, through the agenda tool (MCP) and GET /v1/agenda.
--   A caller asking with p_include_blocked reads null.
--
-- SAFETY
--   One function added and one replaced, its signature, return type,
--   volatility and ACL as 156 left them (CREATE OR REPLACE keeps the grants).
--   No row is touched. A server before this one reads the same answer shape
--   and ignores the new field. MINOR under the version rules.
--
-- Prerequisites
--   123 (ob1_item_blockers) and 156 (ob1_gated_keys, and the agenda whose
--   body this replaces), and through 156 what it needs. Applied by
--   `bun db/migrate.ts`; re-applied alone, both functions are replaced again.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not
-- hold (052's shape).
DO $qc$
BEGIN
  IF to_regprocedure('agenda(jsonb, jsonb, integer, boolean, boolean, boolean, jsonb, timestamp with time zone, boolean, text)') IS NULL
     OR to_regprocedure('ob1_gated_keys(text[], integer, boolean)') IS NULL OR to_regprocedure('ob1_item_blockers(text, text)') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 157 needs 123 and 156 (ob1_item_blockers, ob1_gated_keys, the ten-argument agenda); this schema lacks one',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- ob1_blocked_roots — the open blockers behind each ticket that nothing blocks
-- ---------------------------------------------------------------------------
-- One frontier for all the tickets together, a link back each pass. A
-- blocker's own blockers are read once a call however many tickets reach it,
-- and a (ticket, blocker) pair is walked once, at its fewest links, so a ring
-- ends. Only a ticket key is read on: another system's blocker ends there, as
-- a root that is no agenda row.
--
-- Its second kind of row, `dead`: a blocker of the ticket itself that no order
-- of work finishes, being on a blocks ring or behind one. The same links,
-- read once: an item can be finished when nothing blocks it or everything
-- blocking it can be, and what the passes never reach cannot.
CREATE OR REPLACE FUNCTION ob1_blocked_roots(p_keys text[])
RETURNS TABLE (key text, root text, hops int, dead boolean)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  c_key CONSTANT text := '^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$';
  f_o   text[];
  f_n   text[];
  s_o   text[];
  s_n   text[];
  v_bl  jsonb := '{}';
  r_o   text[] := '{}';
  r_n   text[] := '{}';
  r_h   int[]  := '{}';
  v_o   text[];
  v_n   text[];
  d     int := 0;
  v_rev  jsonb;
  v_done jsonb;
  v_new  text[];
BEGIN
  SELECT array_agg(x.k), array_agg(x.k) INTO f_o, f_n FROM (SELECT DISTINCT k FROM unnest(p_keys) k WHERE k IS NOT NULL) x;
  s_o := f_o; s_n := f_n;
  WHILE f_o IS NOT NULL LOOP
    -- Each frontier item's open blockers, read once a call: kept for the tickets that reach it in a later pass.
    SELECT v_bl || COALESCE(jsonb_object_agg(x.n, to_jsonb(CASE WHEN x.n ~ c_key THEN ob1_item_blockers('ticket', x.n) ELSE '{}'::text[] END)), '{}') INTO v_bl
      FROM (SELECT DISTINCT n FROM unnest(f_n) n WHERE NOT v_bl ? n) x;
    -- A frontier item nothing blocks is a root of the ticket that reached it, d links back. Never the ticket itself.
    SELECT array_agg(f.o), array_agg(f.n) INTO v_o, v_n
      FROM unnest(f_o, f_n) AS f(o, n)
     WHERE f.o <> f.n AND jsonb_array_length(v_bl->f.n) = 0;
    IF v_o IS NOT NULL THEN
      r_o := r_o || v_o; r_n := r_n || v_n; r_h := r_h || array_fill(d, ARRAY[cardinality(v_o)]);
    END IF;
    -- The pairs a link further back, less those already walked.
    SELECT array_agg(y.o), array_agg(y.n) INTO v_o, v_n
      FROM (SELECT DISTINCT f.o, b.n
              FROM unnest(f_o, f_n) AS f(o, n)
              CROSS JOIN LATERAL jsonb_array_elements_text(v_bl->f.n) AS b(n)
             WHERE NOT EXISTS (SELECT 1 FROM unnest(s_o, s_n) AS q(o, n) WHERE q.o = f.o AND q.n = b.n)) y;
    f_o := v_o; f_n := v_n;
    s_o := s_o || f_o; s_n := s_n || f_n;
    d := d + 1;
  END LOOP;
  RETURN QUERY SELECT r.o, r.n, r.h, false FROM unnest(r_o, r_n, r_h) AS r(o, n, h);
  -- What can be finished at all: an item nothing blocks, then, pass by pass, an item whose every blocker can be. What
  -- is left blocks itself around a ring, or waits on something that does. A root on another chain says nothing of
  -- it, so each ticket's own blockers that are left are answered too (review pass 2).
  -- Each pass reads only the items blocked by one the pass before finished, through the links turned round, and
  -- asks by key: a pass over every item, each asked of an array, took 5.4 s on a chain of 1,000 (review pass 3).
  SELECT COALESCE(jsonb_object_agg(x.b, x.nodes), '{}') INTO v_rev
    FROM (SELECT b.n AS b, jsonb_agg(e.k) AS nodes FROM jsonb_each(v_bl) AS e(k, v) CROSS JOIN LATERAL jsonb_array_elements_text(e.v) AS b(n) GROUP BY b.n) x;
  SELECT array_agg(e.k), COALESCE(jsonb_object_agg(e.k, true), '{}') INTO v_new, v_done FROM jsonb_each(v_bl) AS e(k, v) WHERE jsonb_array_length(e.v) = 0;
  WHILE v_new IS NOT NULL LOOP
    -- Each item once before its blockers are asked (OFFSET 0 keeps the test above the DISTINCT): a hub behind 1,000
    -- items finished in one pass was asked 1,000 times of its 1,000 blockers.
    SELECT array_agg(y.n) INTO v_new
      FROM (SELECT DISTINCT c.n
              FROM unnest(v_new) AS w(k)
              CROSS JOIN LATERAL jsonb_array_elements_text(v_rev->w.k) AS c(n)
            OFFSET 0) y
     WHERE NOT v_done ? y.n
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_bl->y.n) AS b(n) WHERE NOT v_done ? b.n);
    IF v_new IS NOT NULL THEN
      v_done := v_done || (SELECT jsonb_object_agg(k, true) FROM unnest(v_new) k);
    END IF;
  END LOOP;
  RETURN QUERY
    SELECT o.k, b.n, 1, true
      FROM (SELECT DISTINCT k FROM unnest(p_keys) k WHERE k IS NOT NULL) o
      CROSS JOIN LATERAL jsonb_array_elements_text(v_bl->o.k) AS b(n)
     WHERE NOT v_done ? b.n;
END;
$$;
COMMENT ON FUNCTION ob1_blocked_roots(text[]) IS
  'The roots behind each ticket in p_keys: every open item reached back along its blockers (ob1_item_blockers, a link at a time) that no open item blocks, with the fewest links between them (hops, 1 for a blocker of the ticket itself). No depth and no cap; a (ticket, blocker) pair is walked once, so a ring ends, and a ticket on a ring with no way out has no row. Only a ticket key is read on: another system''s blocker (system:key) is a root. One such row a (key, root), dead false; none for a ticket nothing blocks. And a row with dead true for each open blocker of the ticket itself (root, hops 1) that no order of work finishes: one on a blocks ring, or blocked by one that is, found by passes that finish what nothing blocks and then what only finished items block. The agenda''s blocked_above reads it. Migration 157 / SMD-4594.';

-- ---------------------------------------------------------------------------
-- agenda — 156's, and a blocked item at or above its first row's level named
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
             CASE WHEN sc.c->>'kind' = 'ticket' THEN v_gates->(sc.c->>'key') END AS gate,
             -- The level the score counted (157): the stated one, an open item's, an inherited one, or the unknown weight.
             (SELECT (t->>'value')::numeric FROM jsonb_array_elements(sc.s->'terms') t
               WHERE t->>'term' IN ('level', 'from_items', 'inherited', 'unknown') LIMIT 1) AS lvl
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
    ), first AS (
      -- 157: the level the first listed row counted. No row when none is listed.
      SELECT r.lvl FROM ranked r WHERE r.rank = 1
    ), above AS (
      -- The blocked items left out (left_out.blocked's own test) whose counted level is at or above the first
      -- listed row's; all of them when no row is listed. The higher level first, then the sooner due time, the score.
      SELECT j.*, row_number() OVER (ORDER BY j.lvl DESC NULLS LAST, (j.s->>'due_at')::timestamptz ASC NULLS LAST,
                                              (j.s->>'effective')::numeric DESC, j.c->>'kind', j.c->>'key') AS place
        FROM judged j
       WHERE NOT p_include_blocked AND cardinality(j.blockers) > 0 AND NOT j.waiting
         AND NOT EXISTS (SELECT 1 FROM first f WHERE f.lvl > j.lvl)
    ), roots AS MATERIALIZED (
      -- The open blockers behind each named one that nothing blocks; one that is a row here can be started.
      SELECT b.key, b.root, b.hops, b.dead, r.rank
        FROM ob1_blocked_roots(ARRAY(SELECT a.c->>'key' FROM above a WHERE a.place <= 10 AND a.c->>'kind' = 'ticket')) b
        LEFT JOIN ranked r ON NOT b.dead AND r.c->>'kind' = 'ticket' AND r.c->>'key' = b.root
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
      'blocked_above', CASE WHEN p_include_blocked THEN NULL ELSE jsonb_build_object(
        'floor', (SELECT f.lvl FROM first f),
        'total', (SELECT count(*) FROM above),
        'items', COALESCE((SELECT jsonb_agg(
                   a.c || jsonb_build_object(
                     'effective', (a.s->>'effective')::numeric,
                     'level', a.s->'level',
                     'inherited_from', a.s->'inherited_from',
                     -- The level compared with the floor: `level` is the stated one alone, null for an inherited
                     -- or unknown one, which would leave such an item named with no level to show for it (review pass 1).
                     'counted', a.lvl,
                     'due_at', a.s->'due_at',
                     'overdue', (a.s->>'overdue')::boolean,
                     'claimed', a.live,
                     'blockers', to_jsonb(a.blockers),
                     'startable', COALESCE((SELECT jsonb_agg(jsonb_build_object('key', x.root, 'rank', x.rank, 'hops', x.hops) ORDER BY x.rank)
                                              FROM (SELECT ro.root, ro.rank, ro.hops FROM roots ro
                                                     WHERE ro.key = a.c->>'key' AND ro.rank IS NOT NULL ORDER BY ro.rank LIMIT 5) x), '[]'),
                     'startable_total', (SELECT count(*) FROM roots ro WHERE ro.key = a.c->>'key' AND ro.rank IS NOT NULL),
                     'roots', (SELECT count(*) FROM roots ro WHERE ro.key = a.c->>'key' AND NOT ro.dead),
                     -- Its own blockers that no order of work finishes: on a ring, or behind one (review pass 2).
                     'no_way_out', COALESCE((SELECT jsonb_agg(ro.root ORDER BY ro.root) FROM roots ro WHERE ro.key = a.c->>'key' AND ro.dead), '[]'))
                   ORDER BY a.place) FROM above a WHERE a.place <= 10), '[]')) END,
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
  'What matters now: every ticket whose head has a known, unsettled status type (its status and status_type on its row) and every open item with status open (proposed too with p_include_proposed), in p_scope (source: linear, items or a plugin''s name; project and label, Linear''s on a ticket; keys, 1 to 500 ticket keys: those tickets alone, no open item, refused beside any other scope or a holder), and with p_holder (a key''s {name, agent_id}) only the tickets it holds a live claim on; scored by effective_priority (122) and sorted by p_order: priority by the level plus the urgency (effective less its unblocks term), then the sooner due time, then what it gates (ob1_gated_keys: the higher counted level, then the sooner due time, of one open item behind it), then effective (the unblocks step), then the more open items it unblocks (122''s count, to its cap), then kind and key; due by the due time, the dated items first, soonest first (so the longest overdue leads), the undated after (a stated None, level 0, counted undated), each tie by the same chain. The order is applied before p_limit, and no score moves: a row''s gates names the item read ({key, level, due_at, hops}, null for none), its score_rank the place effective, the sooner due time and the count alone gave it (137''s order), and its moved_by what put it above any row of the whole list whose score_rank is better: gates, where the chain without the gated key has that row first too, and due, where its own due time, read before the unblocks step, did; both, either or neither ([]). Left out unless asked, and counted: a ticket blocked by an open item (p_include_blocked lists its blockers), a ticket under a live claim (p_include_claimed names the holder), a started ticket no live claim covers (p_include_started lists it; a started ticket under a live claim is a claimed one, listed by p_include_claimed or p_holder), and always an item whose not_before is ahead. A lapsed claim hides nothing, and a listed row names it. Returns {items (the first p_limit, 1 to 100; each with rank, score_rank, moved_by and gates), total, unknown (of total, no counted or inherited level), left_out {blocked, claimed, started, waiting}, blocked_above (null with p_include_blocked; else {floor: the counted level of the first listed row, its stated, item''s or inherited level or the unknown weight, null when no row is listed; total: the blocked items left_out counts whose counted level is at or above floor, all of them with no floor; items: the first 10 of those, the higher level first, then the sooner due time, the higher effective, kind and key, each with its row''s kind, key, source, title, project, status and status_type, effective, level, inherited_from, counted (the level compared with floor: the stated one, else the inherited one or the unknown weight), due_at, overdue, claimed (its live claims, null for none), blockers, startable (the first 5 by rank of its roots that are rows of this agenda, past p_limit too: {key, rank, hops}), startable_total, roots, the count of every open blocker behind it that nothing blocks, and no_way_out, its own blockers that no order of work finishes, each on a blocks ring or behind one (ob1_blocked_roots)}), board_sync {at, outcome} or null, claims_read (false when this role may not read work_claims: no claim filtered or named, and holder mine refused), claims_live (the live claims this brain records on any ticket, null when claims_read is false: 0 means nothing could be left out for a claim, as on a brain whose board is claimed through another), keyed (null without keys; else {others: each named ticket that is no candidate, its head settled or its status type unknown, with key, title, status, status_type and settled; waiting: each named ticket a not_before ahead keeps out, with key, title, status, status_type and not_before; missing: each named key no thought records whose prefix some ticket carries}), order, now}. Raises 22023 on a bad limit, scope, holder, clock, weight or order, or a NULL include flag; 42501 for holder mine on a role that may not read work_claims. The nine-argument agenda calls this with priority; this one takes no defaults. Migrations 123 (SMD-3669), 124 (SMD-4162), 126 (SMD-2684), 129 (SMD-4192), 137 (SMD-4264), 156 and 157 (SMD-4594).';
