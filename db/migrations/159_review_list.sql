-- =============================================================================
-- Migration 159: the review list — of the work already claimed, what the
--                maintainer should review or merge next (SMD-4596 PR 3)
-- =============================================================================
--
-- WHY
--   The maintainer's review and merge time is the scarce resource
--   (docs/priority.md, D9), and nothing orders the work that waits on it. The
--   agenda orders what to start: it leaves a claimed ticket out. 158 stores
--   whose move a claim is. This file reads the claims that wait on the
--   maintainer and puts them in the order to take them.
--
-- WHAT
--   review_list(p_limit, p_rise_hours, p_weights, p_now), one STABLE read
--   answering jsonb. Its rows are the live claims (unreleased, the lease not
--   run out at p_now), each with its state from ob1_work_claim_waiting:
--   * RANKED: waiting on the maintainer, by a stamp or read from the lease.
--   * UNKNOWN: no stamp and no week's lease says whose move it is. Listed
--     after the ranked rows, unranked, the oldest claim first.
--   * LEFT OUT, AND COUNTED: in work, and parked.
--   A claim is a row for as long as it is live. The brain holds no pull
--   request's state: a claim stamped waiting whose pull request has merged,
--   and which its holder did not release, is listed until its lease runs out.
--
--   THE ORDER of the ranked rows (the maintainer, 2026-11-30 and 2026-12-01):
--   1. The level of the claim's ticket as the agenda counts it, higher first:
--      the stated level, an inherited one, or the unknown weight, read through
--      effective_priority under the call's weights or the brain's defaults. A
--      ticket the brain does not hold counts the unknown weight.
--   2. A row past the rise age first. A row whose wait is known (a stamp's
--      `since`) and is at least p_rise_hours rises to the top of its level.
--      0 rises every stamped row; NULL rises none. A row read from its lease
--      never rises: the lease does not say when the wait began.
--   3. SMD-4589's key: the higher level, then the sooner due time, of one
--      item among (a) what the claim's ticket gates, read through
--      ob1_gated_keys as the agenda reads it, and (b) the tickets of the
--      ranked rows that wait behind this one, at any depth, by their counted
--      level and due time. The row names the item (`gates`).
--   4. The size: a large change later, a small one sooner. Nothing states a
--      size yet (SMD-4600 will), so every row's `size` is NULL and the term
--      orders nothing.
--   5. A stamped row before one read from its lease. Among stamped rows the
--      longer wait first; among rows read from the lease the older claim.
--   6. Ticket key, piece key, claim id: the order is total.
--
--   WAITS BEHIND. A maintainer stamp may name the work its claim waits behind
--   (158). Its FRONT is the ranked row whose claim is on exactly that work:
--   the ticket, and the piece compared case-folded as piece_key is ('' for a
--   whole ticket). A row with a front is placed after it, whatever its own
--   keys: a chain is sorted by its front-most row's keys, then by depth in
--   the chain, then by each row's own keys.
--   * So a chain stands at its front's level. A High piece that waits behind
--     a Low one is listed after it, among the Low rows and below every Medium
--     row; the front names it as its key (`gates`, from `queued`) and moves
--     up within its own level for it. A blocker does not take the level of
--     what it gates (docs/priority.md, D7: the lift is SMD-4601's, off by
--     default), and a front is a blocker.
--   * A chain is followed 10 links. A row further back is ranked on its own
--     and says so (`behind.deep`).
--   * Rows on a ring are ranked on their own, each saying so (`behind.ring`).
--     A row behind a ring row follows it as it would any front. A ring longer
--     than 10 links is not told from a long chain: its rows say `deep`.
--   * A row whose `behind` names work with no ranked row (unclaimed, in work,
--     parked, of unknown state, merged) is ranked on its own, and its
--     `behind.front` is NULL: its front is not on the list.
--   * `queued` counts the ranked rows placed behind a row, at any depth.
--
--   THE ANSWER: {items, total, ranked, unknown, left_out {in_work, parked},
--   rise_hours, weights, now}. `items` is the first p_limit: the ranked rows
--   in order, then the unknown rows. Each item: rank (NULL for an unknown
--   row), id, issue, piece, holder, holder_kind, label, claimed_at,
--   expires_at, waiting (158's reader's jsonb, whole), level and level_term
--   (the term that gave it, whole, as effective_priority answers it: level,
--   inherited or unknown), effective, gates ({key, piece, level, due, from};
--   `from` is `gated` for what the ticket gates and `queued` for a piece
--   queued behind, whose `piece` it carries), waited_s (a stamped row's whole
--   seconds from `since` to p_now; NULL for a row read from its lease),
--   risen, behind ({issue, piece, front, ring, deep}; NULL when the stamp
--   names nothing), queued, size.
--
-- DECIDED IN THIS BUILD (the ticket left each to it)
--   * The key's second half reads every ranked row placed behind this one,
--     not the next alone, and a piece of the row's own ticket counts: the
--     front of a stack stands ahead of a lone row of the same level.
--   * Where the two halves tie on level and due time, what the ticket gates
--     is named.
--   * An unknown row carries its ticket's level too, for the reader. It has
--     no rank, no key and no wait.
--   * A state this file does not know, should a later reader answer one, is
--     listed as unknown, never left out uncounted.
--   * `front` names the ranked row on the work a row waits behind, on a ring
--     and past the depth too. `ring` and `deep` say when the placement does
--     not follow it.
--
-- WHO READS
--   The server, through the review_list tool (MCP) and GET /v1/review-list.
--   The function reads work_claims and work_claim_waits (the `claims` group,
--   db/config.mjs) and what effective_priority and ob1_gated_keys read, as
--   the agenda does. The agenda is soft about claims (`claims_read`). Here
--   the claims are the subject: a role that may not read one of the two
--   tables is refused (42501) by the table's name and the fix, never
--   answered an empty list; and one refused inside the score, for want of
--   the priority or the items group, is told those groups, the database's
--   own message kept.
--
-- SAFETY
--   One function added. No table, no row, no grant; nothing existing is
--   changed or redefined, and the agenda is not touched: its answer is the
--   same text before and after (test-upgrade [20cv]). The read takes no lock
--   beyond a SELECT's. MINOR under MAINTAINING.md's versioning. test-schema
--   [144], test-upgrade [20cv].
--
-- Prerequisites
--   115 (work_claims), 122 (effective_priority), 128 (ob1_priority_defaults),
--   156 (ob1_gated_keys) and 158 (work_claim_waits, ob1_work_claim_waiting).
--   Applied by `bun db/migrate.ts`. Re-applied: the function is replaced as
--   it was.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['effective_priority(jsonb, jsonb, timestamp with time zone)', '122 (effective_priority)'],
    ARRAY['ob1_priority_defaults()', '128 (ob1_priority_defaults)'],
    ARRAY['ob1_gated_keys(text[], integer, boolean)', '156 (ob1_gated_keys)'],
    ARRAY['ob1_work_claim_waiting(work_claims, timestamp with time zone)', '158 (ob1_work_claim_waiting)']];
  v_rel text[][] := ARRAY[
    ARRAY['work_claims', '115 (work_claims)'],
    ARRAY['work_claim_waits', '158 (work_claim_waits)']];
  i int;
BEGIN
  -- The tables first: a function's signature names work_claims, and to_regprocedure raises on a type that is not there.
  FOR i IN 1 .. array_length(v_rel, 1) LOOP
    IF to_regclass(v_rel[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 159 needs %s; this schema lacks it', v_rel[i][2]),
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 159 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- review_list — the work that waits on the maintainer, in the order to take it
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION review_list(
  p_limit      int         DEFAULT 20,
  p_rise_hours numeric     DEFAULT 24,
  p_weights    jsonb       DEFAULT NULL,
  p_now        timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  -- How far a chain of "waits behind" is followed, and a ring looked for.
  c_depth CONSTANT int := 10;
  v_lack   text;
  v_w      jsonb;
  v_live   jsonb;
  v_keys   text[];
  v_n      int;
  v_off    int := 0;
  v_rows   jsonb;
  v_scored jsonb := '[]';
  v_gates  jsonb := '{}';
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION USING MESSAGE = format('a review list shows 1 to 100 items; %s is not', COALESCE(p_limit::text, 'NULL')), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_rise_hours IS NOT NULL AND (p_rise_hours = 'NaN'::numeric OR p_rise_hours < 0 OR p_rise_hours > 8760) THEN
    RAISE EXCEPTION USING MESSAGE = format('a review list''s rise age is 0 to 8760 hours, or NULL for no rise; %s is not', left(p_rise_hours::text, 40)), ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_now IS NULL OR NOT isfinite(p_now) THEN
    RAISE EXCEPTION USING MESSAGE = 'review_list''s clock is a moment', ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The claims are the subject: a role that may not read them is told which table, not answered an empty list.
  -- In the order written here, not the collation's: two brains would name the pair two ways.
  SELECT string_agg(x.t, ' and ' ORDER BY x.o) INTO v_lack
    FROM unnest(ARRAY['work_claims', 'work_claim_waits']) WITH ORDINALITY AS x(t, o)
   WHERE NOT has_table_privilege(x.t, 'SELECT');
  IF v_lack IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = format('review_list reads %s, which this role may not: it needs the claims group (migrate.ts --grant gives it)', v_lack),
      HINT = 'Grant the claims group to the role: cd db && bun migrate.ts --url <url> --grant <role>',
      ERRCODE = 'insufficient_privilege';
  END IF;
  -- The score reads what the agenda's reads (122's weights and open items, 156's links). A role the claims group
  -- alone was given is refused there by a table's name and no more: said here with the groups that mend it, the
  -- database's own words kept (review pass 1).
  BEGIN
    -- The weights checked whatever the claims hold: 122 refuses a bad one, and a brain with no claim would never call it.
    IF p_weights IS NOT NULL THEN
      PERFORM count(*) FROM effective_priority('[]'::jsonb, p_weights, p_now);
    END IF;
    v_w := ob1_priority_defaults() || COALESCE(p_weights, '{}');

    -- The live claims, each with its state, read once.
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', c.id, 'issue', c.issue, 'piece', c.piece, 'piece_key', c.piece_key, 'holder', c.holder_name, 'holder_kind', c.holder_kind,
             'label', c.label, 'claimed_at', c.claimed_at, 'expires_at', c.expires_at, 'waiting', ob1_work_claim_waiting(c, p_now))), '[]')
      INTO v_live
      FROM work_claims c
     WHERE c.released_at IS NULL AND c.expires_at > p_now;

    -- The tickets of the rows listed (in work and parked are counted alone), scored by 122, a thousand at a time (its bound).
    SELECT array_agg(DISTINCT x->>'issue') INTO v_keys
      FROM jsonb_array_elements(v_live) x
     WHERE COALESCE(x->'waiting'->>'state', '') NOT IN ('work', 'parked');
    v_n := COALESCE(cardinality(v_keys), 0);
    WHILE v_off < v_n LOOP
      SELECT COALESCE(jsonb_agg(to_jsonb(e)), '[]') INTO v_rows
        FROM effective_priority(
               (SELECT jsonb_agg(jsonb_build_object('kind', 'ticket', 'key', k)) FROM unnest(v_keys[v_off + 1 : v_off + 1000]) k),
               p_weights, p_now) e;
      v_scored := v_scored || v_rows;
      v_off := v_off + 1000;
    END LOOP;

    -- What each ranked row's ticket gates, read exactly as the agenda reads it (156): to the walk's depth, under the weights this read scores with.
    SELECT COALESCE(jsonb_object_agg(g.key, jsonb_build_object('key', g.gate_key, 'level', g.gate_level, 'due', g.gate_due)), '{}')
      INTO v_gates
      FROM ob1_gated_keys(ARRAY(SELECT DISTINCT x->>'issue' FROM jsonb_array_elements(v_live) x WHERE x->'waiting'->>'state' = 'maintainer'),
                          (v_w->>'depth')::numeric::int, (v_w->>'count_inferred')::boolean) g;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION USING
      MESSAGE = format('review_list scores each claim''s ticket as the agenda does, which this role may not (%s): it needs the priority and items groups beside claims (migrate.ts --grant gives them)', SQLERRM),
      HINT = 'Grant the groups to the role: cd db && bun migrate.ts --url <url> --grant <role>',
      ERRCODE = 'insufficient_privilege';
  END;

  RETURN (
    WITH RECURSIVE live AS MATERIALIZED (
      SELECT x AS j, x->'waiting' AS w, (x->>'id')::uuid AS id, x->>'issue' AS issue, x->>'piece_key' AS pk,
             (x->>'claimed_at')::timestamptz AS claimed_at,
             CASE x->'waiting'->>'state' WHEN 'maintainer' THEN 'ranked' WHEN 'work' THEN 'work' WHEN 'parked' THEN 'parked' ELSE 'unknown' END AS cls
        FROM jsonb_array_elements(v_live) x
    ), scored AS MATERIALIZED (
      -- The level the score counted (157's reading): the stated one, an inherited one, or the unknown weight; and which.
      SELECT s->>'item_key' AS issue, (s->>'effective')::numeric AS effective, (s->>'due_at')::timestamptz AS due, t.term, t.lvl
        FROM jsonb_array_elements(v_scored) s
        LEFT JOIN LATERAL (SELECT t AS term, (t->>'value')::numeric AS lvl FROM jsonb_array_elements(s->'terms') t
                            WHERE t->>'term' IN ('level', 'from_items', 'inherited', 'unknown') LIMIT 1) t ON true
       WHERE s->>'item_kind' = 'ticket'
    ), listed AS MATERIALIZED (
      SELECT l.*, COALESCE(s.lvl, (v_w->>'unknown')::numeric) AS lvl,
             COALESCE(s.term, jsonb_build_object('term', 'unknown', 'value', (v_w->>'unknown')::numeric)) AS term, s.effective, s.due,
             (l.cls = 'ranked' AND l.w->>'source' = 'stamp') AS stamped,
             CASE WHEN l.cls = 'ranked' AND l.w->>'source' = 'stamp' THEN (l.w->>'since')::timestamptz END AS since,
             -- The size (D14): small, large, or NULL for a typical change. Nothing states one yet. SMD-4600 supplies the
             -- value here; the order term below and the answer's field read it already.
             NULL::text AS size
        FROM live l
        LEFT JOIN scored s ON s.issue = l.issue
       WHERE l.cls IN ('ranked', 'unknown')
    ), r AS MATERIALIZED (
      -- The ranked rows. Risen: the wait is known and at least the rise age. Hours, an absolute length in any time zone.
      SELECT l.*, COALESCE(l.stamped AND l.since <= p_now - p_rise_hours * interval '1 hour', false) AS risen
        FROM listed l
       WHERE l.cls = 'ranked'
    ), e AS MATERIALIZED (
      -- Each row's front: the ranked row whose claim is on exactly the work it waits behind. At most one: 115 keeps
      -- one unreleased claim a (ticket, piece_key).
      SELECT r.id, f.id AS front
        FROM r
        LEFT JOIN r f ON jsonb_typeof(r.w->'behind') = 'object' AND f.issue = r.w->'behind'->>'issue'
                     AND f.pk = COALESCE(lower(r.w->'behind'->>'piece'), '') AND f.id <> r.id
    ), walk(origin, cur, d) AS (
      -- From each row along the fronts, c_depth links at most: a row that meets itself is on a ring.
      SELECT e.id, e.front, 1 FROM e WHERE e.front IS NOT NULL
      UNION ALL
      SELECT k.origin, e.front, k.d + 1
        FROM walk k JOIN e ON e.id = k.cur
       WHERE k.d < c_depth AND k.cur <> k.origin AND e.front IS NOT NULL
    ), ringed AS MATERIALIZED (
      SELECT DISTINCT k.origin AS id FROM walk k WHERE k.cur = k.origin
    ), chain(id, head, depth) AS (
      -- Placed from the front-most rows back: one with no front on the list, and each row on a ring, heads a chain.
      SELECT e.id, e.id, 0 FROM e WHERE e.front IS NULL OR e.id IN (SELECT g.id FROM ringed g)
      UNION ALL
      SELECT e.id, c.head, c.depth + 1
        FROM chain c JOIN e ON e.front = c.id
       WHERE c.depth < c_depth AND e.id NOT IN (SELECT g.id FROM ringed g)
    ), p AS MATERIALIZED (
      -- A row no chain reached is past the depth: ranked on its own, saying so.
      SELECT r.*, e.front, (g.id IS NOT NULL) AS ring, (c.id IS NULL) AS deep,
             COALESCE(c.head, r.id) AS head, COALESCE(c.depth, 0) AS depth,
             CASE WHEN c.depth > 0 THEN e.front END AS follows
        FROM r
        JOIN e ON e.id = r.id
        LEFT JOIN ringed g ON g.id = r.id
        LEFT JOIN chain c ON c.id = r.id
    ), behind(id, a) AS (
      -- Every row placed behind a row `a`, at any depth: the placed links are a forest, c_depth deep at most.
      SELECT p.id, p.follows FROM p WHERE p.follows IS NOT NULL
      UNION ALL
      SELECT b.id, p.follows FROM behind b JOIN p ON p.id = b.a WHERE p.follows IS NOT NULL
    ), cand AS (
      -- The key's two halves: what the row's ticket gates, and the tickets of the rows queued behind it.
      SELECT p.id, 'gated' AS src, v_gates->p.issue->>'key' AS key, NULL::text AS piece, NULL::text AS pk,
             (v_gates->p.issue->>'level')::numeric AS level, (v_gates->p.issue->>'due')::timestamptz AS due
        FROM p
       WHERE v_gates ? p.issue
      UNION ALL
      SELECT b.a, 'queued', q.issue, q.j->>'piece', q.pk, q.lvl, q.due
        FROM behind b JOIN p q ON q.id = b.id
    ), best AS MATERIALIZED (
      -- One item a row: the higher level, then the sooner due time; what the ticket gates named where the halves tie.
      SELECT DISTINCT ON (c.id) c.*
        FROM cand c
       ORDER BY c.id, c.level DESC, c.due ASC NULLS LAST, c.src, c.key, c.pk
    ), own AS MATERIALIZED (
      -- A row's place by its own keys, the order's six terms.
      SELECT p.*, b.src AS k_src, b.key AS k_key, b.piece AS k_piece, b.level AS k_level, b.due AS k_due,
             (SELECT count(*) FROM behind q WHERE q.a = p.id) AS queued,
             row_number() OVER (ORDER BY p.lvl DESC,
                                         p.risen DESC,
                                         b.level DESC NULLS LAST, b.due ASC NULLS LAST,
                                         CASE p.size WHEN 'small' THEN 0 WHEN 'large' THEN 2 ELSE 1 END,
                                         p.stamped DESC, p.since ASC NULLS LAST, CASE WHEN NOT p.stamped THEN p.claimed_at END ASC NULLS LAST,
                                         p.issue, p.pk, p.id) AS place
        FROM p
        LEFT JOIN best b ON b.id = p.id
    ), ranked AS MATERIALIZED (
      -- A chain by its front-most row's keys, then by depth, then by each row's own.
      SELECT o.*, row_number() OVER (ORDER BY h.place, o.depth, o.place) AS rank
        FROM own o JOIN own h ON h.id = o.head
    ), unranked AS MATERIALIZED (
      SELECT l.*, row_number() OVER (ORDER BY l.claimed_at, l.issue, l.pk, l.id) AS n
        FROM listed l
       WHERE l.cls = 'unknown'
    ), listing AS (
      SELECT k.rank AS pos,
             jsonb_build_object(
               'rank', k.rank, 'id', k.j->'id', 'issue', k.j->'issue', 'piece', k.j->'piece', 'holder', k.j->'holder', 'holder_kind', k.j->'holder_kind',
               'label', k.j->'label', 'claimed_at', k.j->'claimed_at', 'expires_at', k.j->'expires_at', 'waiting', k.w,
               'level', k.lvl, 'level_term', k.term, 'effective', k.effective,
               'gates', CASE WHEN k.k_src IS NULL THEN NULL
                             ELSE jsonb_build_object('key', k.k_key, 'piece', k.k_piece, 'level', k.k_level, 'due', k.k_due, 'from', k.k_src) END,
               'waited_s', CASE WHEN k.stamped THEN GREATEST(floor(extract(epoch FROM p_now - k.since)), 0)::bigint END,
               'risen', k.risen,
               'behind', CASE WHEN jsonb_typeof(k.w->'behind') = 'object'
                              THEN jsonb_build_object('issue', k.w->'behind'->'issue', 'piece', k.w->'behind'->'piece', 'front', k.front, 'ring', k.ring, 'deep', k.deep) END,
               'queued', k.queued, 'size', k.size) AS item
        FROM ranked k
      UNION ALL
      SELECT (SELECT count(*) FROM ranked) + u.n,
             jsonb_build_object(
               'rank', NULL, 'id', u.j->'id', 'issue', u.j->'issue', 'piece', u.j->'piece', 'holder', u.j->'holder', 'holder_kind', u.j->'holder_kind',
               'label', u.j->'label', 'claimed_at', u.j->'claimed_at', 'expires_at', u.j->'expires_at', 'waiting', u.w,
               'level', u.lvl, 'level_term', u.term, 'effective', u.effective,
               'gates', NULL, 'waited_s', NULL, 'risen', false, 'behind', NULL, 'queued', 0, 'size', u.size)
        FROM unranked u
    )
    SELECT jsonb_build_object(
      'items', COALESCE((SELECT jsonb_agg(x.item ORDER BY x.pos) FROM listing x WHERE x.pos <= p_limit), '[]'),
      'total', (SELECT count(*) FROM listed),
      'ranked', (SELECT count(*) FROM ranked),
      'unknown', (SELECT count(*) FROM unranked),
      'left_out', jsonb_build_object(
        'in_work', (SELECT count(*) FROM live l WHERE l.cls = 'work'),
        'parked', (SELECT count(*) FROM live l WHERE l.cls = 'parked')),
      'rise_hours', p_rise_hours,
      'weights', p_weights,
      'now', p_now)
  );
END;
$$;
COMMENT ON FUNCTION review_list(int, numeric, jsonb, timestamptz) IS
  'The review list: of the work already claimed, what the maintainer should review or merge next. Its rows are the live claims at p_now, each with its state (ob1_work_claim_waiting): ranked when waiting on the maintainer, by a stamp or read from the lease; unknown when nothing says whose move it is, listed after the ranked rows, unranked, the oldest claim first; in work and parked left out and counted. The ranked order: the level of the claim''s ticket as the agenda counts it (effective_priority''s stated, inherited or unknown term, under p_weights or the brain''s defaults), higher first; a row past the rise age first (a stamped wait of at least p_rise_hours, 0 to 8760, default 24; NULL for no rise; a row read from its lease never rises); SMD-4589''s key, the higher level then the sooner due time of one item among what the ticket gates (ob1_gated_keys) and the tickets of the ranked rows queued behind it; the size, a large change later (NULL for every row until SMD-4600 states one); a stamped row before one read from its lease, the longer wait first among stamped rows and the older claim first among the others; ticket key, piece key, claim id. A row whose stamp names the work it waits behind is placed after its front, the ranked row whose claim is on exactly that work: a chain is sorted by its front-most row''s keys, then depth, then each row''s own. A chain is followed 10 links; a row further back (behind.deep) and a row on a ring (behind.ring) are ranked on their own, and a front that is no ranked row leaves behind.front NULL. Returns {items (the first p_limit, 1 to 100, default 20), total, ranked, unknown, left_out {in_work, parked}, rise_hours, weights, now}; each item {rank (NULL for an unknown row), id, issue, piece, holder, holder_kind, label, claimed_at, expires_at, waiting, level, level_term (the term that gave the level, as effective_priority answers it), effective, gates {key, piece, level, due, from: gated or queued}, waited_s (a stamped row''s seconds from since to p_now, else NULL), risen, behind {issue, piece, front, ring, deep}, queued, size}. Raises 22023 on a bad limit, rise age, clock or weight; 42501, naming the table, for a role that may not read work_claims or work_claim_waits, and naming the priority and items groups for one refused inside the score. Redefines nothing. Migration 159 / SMD-4596.';
