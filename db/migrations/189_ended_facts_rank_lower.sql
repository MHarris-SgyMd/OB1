-- =============================================================================
-- Migration 189: prefer_current also ranks below a fact that has ended, and
--                one that hasn't started yet (SMD-5728 PR 2)
-- =============================================================================
--
-- WHY
--   Since 187 a writer states when what a thought says began and when it
--   stopped being true, and an end needs no thought superseding it. The
--   ranking knew nothing of either: plan_context, whose knowledge comes
--   "current work ranked first", gave a fact that ended months before as its
--   first hit (SMD-2011 PR 3's review), and one that starts in 2032 as its
--   first (SMD-5728 PR 1's walkthrough).
--
-- WHAT (the maintainer's decisions, 2026-12-29)
--   search_thoughts_current(…, min_trust) — 077's body carried whole; a row
--   whose valid_until is now or earlier, or whose stated start (valid_from,
--   NULL until a writer states one) is still to come, is demoted as a
--   superseded one is: the same weight, search_demote_weight(), once whatever
--   the reasons, and the same re-sort. plan_context calls it for its
--   knowledge, and search_thoughts under its opt-in prefer_current, so the
--   two rank alike. `demoted` gains two reasons, `expired` and `not started
--   yet`, the start said first, as the reads' marks say them
--   (server-portable/window-words.ts); neither beside `superseded`, which has
--   said it. window_demoted counts them.
--
--   And a fact is demoted as superseded only once a thought that supersedes
--   it has started. "Ben leads the rota", superseded by "Dee leads it from
--   2126", holds until then: ranked down beside the successor, which has not
--   started, neither was on a full page (review pass 1). Until 187 no
--   superseder could start later than its capture, so no older row changes.
--
--   An end still to come moves nothing. The clock is now(), the transaction's:
--   nothing is stored, so a fact moves on the first search after its time
--   comes, and no row is written. A window sleep's pass closed (179) and a
--   cleared pointer has left closed ranks as it is labelled, expired, until
--   the pass reopens it.
--
-- NOT HERE
--   The default search, which labels an ended fact and moves nothing, and
--   `eligible`, which a passed end leaves as it was (SMD-2011, decided). The
--   ChatGPT-shape `search` sends no prefer_current.
--
-- SAFETY
--   One function replaced, its signature, columns, settings and privileges
--   unchanged (CREATE OR REPLACE, the same RETURNS TABLE); the 7-argument form
--   still calls it with NULL. It reads the window's rows by id and, for one
--   that is superseded, its superseders by 025's index; none is written. A --reapply puts 075's and 077's bodies back on the
--   way and this file replaces them again. MINOR under the version rules.
--   test-schema [171], test-upgrade [20dj], test-live [27].
--
-- Prerequisites
--   068 (node_state), 077 (ticket_references_settled and the body carried) and
--   179 (thoughts.valid_from and valid_until). Refused by name without them.
-- =============================================================================

-- A plpgsql body binds its calls when it runs, so without this a hand apply
-- ahead of one of them would succeed and every prefer_current search, and
-- every plan_context, fail at its first call.
DO $g$
DECLARE
  v_missing text := concat_ws(', ',
    CASE WHEN to_regprocedure('node_state(uuid[])') IS NULL THEN '068 (node_state)' END,
    CASE WHEN to_regprocedure('ticket_references_settled(text, jsonb)') IS NULL
           OR to_regprocedure('search_thoughts_current(vector, text, float, int, jsonb, float, float, text)') IS NULL
         THEN '077 (ticket_references_settled, search_thoughts_current)' END,
    CASE WHEN (SELECT count(*) FROM pg_attribute
                WHERE attrelid = to_regclass('public.thoughts') AND attname IN ('valid_from', 'valid_until') AND NOT attisdropped) < 2
         THEN '179 (thoughts.valid_from, thoughts.valid_until)' END);
BEGIN
  IF v_missing <> '' THEN
    RAISE EXCEPTION USING
      MESSAGE = format('migration 189 needs %s; this schema lacks it', v_missing),
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$g$;

CREATE OR REPLACE FUNCTION search_thoughts_current(
  query_embedding  vector({{EMBEDDING_DIM}}),
  query_text       text,
  match_threshold  float,
  match_count      int,
  filter           jsonb,
  recency_weight   float,
  half_life_days   float,
  min_trust        text
)
RETURNS TABLE (
  id               uuid,
  content          text,
  metadata         jsonb,
  created_at       timestamptz,
  similarity       float,
  matched_needles  text[],
  needles          text[],
  needle_counts    int[],
  common_needles   text[],
  literal_only     boolean,
  score            float,     -- fused × the weight: the rank's own score
  fused            float,     -- the hybrid's score, before the weight
  demoted          text[],    -- the status_type, 'superseded', 'expired' or 'not started yet', and/or 'references settled work (…)' that weighted it; NULL when not
  window_rows      int,       -- every row: the window's size
  window_known     int,       -- every row: how many in the window carry a lifecycle
  window_demoted   int,       -- every row: how many in the window were demoted
  window_synced_at text,      -- every row: the latest source watermark in the window
  window_exact     boolean    -- every row: the top N is the whole admitted list, weighted
)
LANGUAGE plpgsql
STABLE
SET jit = off
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH n AS (SELECT least(greatest(coalesce(match_count, 10), 1), 100) AS v_count),
  win AS (
    SELECT h.*, least(100, 4 * n.v_count) AS w
      FROM n, search_thoughts_hybrid(query_embedding, query_text, match_threshold, least(100, 4 * n.v_count),
                                     filter, recency_weight, half_life_days, min_trust)
           WITH ORDINALITY AS h(hid, hcontent, hmetadata, hcreated_at, hsim, hmatched, hneedles, hcounts, hcommon, hliteral, hfused, ord)),
  st AS (
    SELECT win.*, s.status_type, s.synced_at, s.open,
           coalesce(s.open = false, false) AS settled,
           -- 189: superseded once a thought that supersedes it has started. While each one's stated start is still to
           -- come this fact is the one that holds, and ranking both down would leave neither on the page. A thought
           -- with no start stated began at its capture. Read only for a row that has a superseder, by 025's index.
           CASE WHEN s.superseded_by IS NULL THEN false
                ELSE NOT coalesce((SELECT bool_and(coalesce(x.valid_from > now(), false)) FROM thoughts x WHERE x.supersedes = win.hid), false) END AS superseded,
           -- 077: a row with no lifecycle of its own, by the tickets it names.
           CASE WHEN s.open IS NULL THEN ticket_references_settled(win.hcontent, win.hmetadata) END AS refs,
           -- 189: what its valid window says now, by window-words.ts's rule: a stated start still to come first, else
           -- an end that has come. valid_from is set only where a writer stated it (187).
           -- ob1:window-ranks-below-current — a CONTRACT SENTINEL (the 014 convention), read by db/test-schema.ts.
           coalesce(v.valid_from > now(), false) AS unstarted,
           coalesce(v.valid_until <= now(), false) AS ended
      FROM win LEFT JOIN node_state(NULL) s ON s.thought_id = win.hid
           -- A lookup by id for each of the window's 100 rows at most: OFFSET 0 keeps the planner, which guesses the
           -- hybrid's rows, from reading the whole table to join them.
           LEFT JOIN LATERAL (SELECT t.valid_from, t.valid_until FROM thoughts t WHERE t.id = win.hid OFFSET 0) v ON true),
  dm AS (
    SELECT st.*, (st.settled OR st.superseded OR st.unstarted OR st.ended OR st.refs IS NOT NULL) AS dem FROM st),
  agg AS (
    SELECT count(*)::int AS rows_,
           count(*) FILTER (WHERE open IS NOT NULL)::int AS known,
           count(*) FILTER (WHERE dem)::int AS dem,
           max(synced_at) FILTER (WHERE open IS NOT NULL) AS synced,
           max(w) AS w
      FROM dm)
  SELECT dm.hid, dm.hcontent, dm.hmetadata, dm.hcreated_at, dm.hsim, dm.hmatched, dm.hneedles, dm.hcounts, dm.hcommon, dm.hliteral,
         (dm.hfused * CASE WHEN dm.dem THEN search_demote_weight() ELSE 1 END)::float,
         dm.hfused::float,
         nullif(array_remove(ARRAY[CASE WHEN dm.settled THEN dm.status_type END,
                                   CASE WHEN dm.superseded THEN 'superseded' END,
                                   -- 189: beside `superseded` the window says nothing more.
                                   CASE WHEN dm.superseded THEN NULL WHEN dm.unstarted THEN 'not started yet' WHEN dm.ended THEN 'expired' END,
                                   CASE WHEN dm.refs IS NOT NULL THEN 'references settled work (' || array_to_string(dm.refs, ', ') || ')' END], NULL), '{}'),
         a.rows_, a.known, a.dem, a.synced,
         (a.rows_ < a.w OR a.rows_ - a.dem >= (SELECT v_count FROM n))
    FROM dm CROSS JOIN agg a
   ORDER BY 11 DESC, dm.dem, dm.ord
   LIMIT (SELECT v_count FROM n);
END
$$;

COMMENT ON FUNCTION search_thoughts_current(vector, text, float, int, jsonb, float, float, text) IS
  'search_thoughts_hybrid with settled and superseded thoughts, facts that ended or haven''t started yet, and thoughts whose tickets are all finished, ranked below current ones, for search_thoughts'' opt-in prefer_current and plan_context''s knowledge: over the hybrid''s top min(100, 4N), a thought node_state (058) says is settled (its ticket completed or canceled — a note filed under a Done ticket included) or superseded by one that has started (189: a stated start still to come does not count), one whose valid_until has come or whose stated start (valid_from) is still to come (189), or one with no lifecycle of its own that ticket_references_settled (077) says references settled work, weighs search_demote_weight() (0.25) of its fused score, once; the window is re-sorted (ties to the current row, then the hybrid''s order) and cut to N. In practice every current match in the window ranks first; an exact-literal hit on a demoted thought is demoted too, keeping a quarter of its literal bonus (1/61 per literal it holds), so on a query of literals only, or holding several literals, it can still outrank current rows. Blocked or unknown status does not demote a thought (superseded still does), nor does an end still to come. Returns the hybrid''s columns, then fused, demoted (why: the status type, superseded, expired or not started yet, references settled work with the deciding keys), and on every row the window''s size, lifecycle coverage, demoted count, latest source watermark and whether the top N is exact. min_trust (075) is passed to the hybrid; every argument required. Migration 059 / SMD-2255 (SMD-2074); plpgsql since 068; min_trust 075 / SMD-1724; references 077 / SMD-2271; the valid window 189 / SMD-5728.';
