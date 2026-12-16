-- =============================================================================
-- Migration 172: priority override findings — an agent's statement that loses
--                to the source's opens one at once from set_priority, and
--                sleep's scan finds and keeps it (SMD-5390 PR 1)
-- =============================================================================
--
-- WHY
--   An agent-kind key's set_priority lands at tier 3 (agent) and loses to
--   board-sync's mirror of Linear at tier 2 (source): decision 4's tiers, and
--   right, as an agent alone should not outrank the board. But nothing told an
--   operator that an agent disagreed with the source, so the decision was never
--   made and the agenda kept ranking by Linear's copied label. On 2026-12-15
--   stable's claude-code key stated SMD-2301 at 2 while board-sync's copy said
--   3; the winner stayed the source's. 142's disagree finding is the operator's
--   level against the source's; 142's stale finding leaves the source's own
--   statements out (decision 9). Neither covers an agent outvoted by the source.
--
-- WHAT (the maintainer's choices, 2026-12-15)
--   * A FIFTH KIND, override: on an unsettled item (its pool, keyed by
--     ob1_priority_subject as 142's kinds are), the winner by the read's rule
--     (ob1_priority_winner) is a source's statement (tier 2, maker_source), and
--     one or more agent-tier makers' newest statements in the pool (each maker's
--     newest is its stance, ob1_priority_counted's rule) state another level, by
--     any amount. Not an inferred statement (tier 4: decision 5 counts none until
--     SMD-3670's bar clears), and never where an operator has stated: the
--     operator's is then the winner, not the source's. Its evidence is
--     {agents: [{id, level, maker, asserted_at}], source: {id, level, maker,
--     asserted_at}}, its statements the differing agents' (oldest first) and the
--     source's. A decision holds it back while the source's level and each
--     differing agent's level are those decided on (review passes 1 and 2).
--   * ob1_priority_override_found(kind, key): the condition, for one normalised
--     item: zero rows, or one with the statements and the evidence. The one
--     copy of the rule: the scan and the writers both read it.
--   * ob1_priority_finding_put(...): 142's write loop for one finding, as a
--     function — refresh the pending one when its statements, evidence or
--     window moved; hold it back when a decision on the same statements does
--     (within its window, or for a settled finding at all; an override, when
--     the decision was on the source's level and every differing agent's
--     level, so a level re-stated with a new reason or due time raises
--     nothing, the maintainer's choice in review passes 1 and 2); else, for an
--     override, reopen the item's newest moot override from within the window
--     (review pass 3: one row and one id while an agent's level flaps across
--     the source's, its found_at kept); else write it, ON CONFLICT on 142's
--     one-pending index. Answers {id, status, step}: step found, reopened,
--     refreshed, unchanged or suppressed. With nowait, a pending finding
--     another transaction holds (a decision in flight) is left to it: NULL.
--   * ob1_priority_override_step(kind, key, now): the writers' step for the
--     item they just wrote. Skipped (NULL) where the caller's role lacks
--     SELECT, INSERT or UPDATE on priority_findings, or where the scan holds
--     its lock; else, on an unsettled item where the condition holds, the
--     finding put (the pending one's window, else 60 days, the scan's
--     default), and otherwise a pending override on the item made moot
--     ({id, status: moot, step: moot}).
--   * ob1_priority_review (142's, carried) finds override beside the other
--     four for each unsettled item it reads (its items already include every
--     pool holding an open statement by the brain's own keys, an agent's among
--     them), and writes each finding through ob1_priority_finding_put. Its
--     answer is as before.
--   * assert_priority and clear_priority (138's, carried) run the step after a
--     statement asserted or re-stated unchanged, and after a clear that closed
--     something; every answer gains `override_finding`: the step's answer,
--     shown to a write key alone as the winner is (NULL to a capture key, for a
--     refusal, a clear that closed nothing, or a step skipped).
--   * review_priority_finding (142's, carried) clears moot_at as it decides:
--     accepting an override with a level runs the writer, whose step finds the
--     operator now the winner and moots the very finding being decided, in the
--     same transaction. Its rules are unchanged: an override needs no case of
--     its own (the operator gives the level, or clears; reject suppresses).
--   * priority_findings.kind's CHECK admits override (found by what it reads,
--     dropped and added again under the name priority_findings_kind_check), and
--     the table's comment names it.
--
--   LOCKS. The scan holds 142's advisory lock on 'ob1:priority-review'
--   exclusively for its transaction. The step takes it shared with
--   pg_try_advisory_xact_lock_shared and never waits: while a scan holds it,
--   the step is skipped, and the scan's next run (at most six hours, sleep's
--   cadence) finds what it would have written. A writer holding it shared
--   keeps it to its commit, so a scan that starts meanwhile waits for every
--   such writer before it reads anything: a pending finding a writer wrote
--   is committed and seen before the scan computes what holds, and the scan
--   never moots one it did not read. The step's own rows are written under the
--   pool's lock (ob1_priority_lock) its writer holds, so two writers on one
--   item never race either; a pending finding a decision holds (FOR UPDATE)
--   is skipped, not waited on, as that decision's writer waits on the pool's
--   lock this one holds.
--
--   NOT CHANGED. No priority moves: a finding is a proposal (decision 6). No
--   trigger from "the session picked another ticket": that would need intent
--   read from a summary's text; sessions state agent priorities instead. The
--   agenda and plan_context showing a pending override are PR 2. A disagree
--   finding following an accept (the operator's new level and Linear's two or
--   more apart) is decision 9 working, not suppressed. A step skipped for a
--   role without the findings' grants opens nothing until the scan runs.
--   136's delete trigger and 141's entity merge close or move agent
--   statements without the step, so a pending override they end or move
--   waits for the next scan (at most six hours; review pass 3).
--
-- SAFETY
--   One CHECK replaced by a wider one (no row fails it, none is touched),
--   three new functions, four replaced with their signatures and return types.
--   The writers read more (the item's settled state and pool, one findings
--   row) and write a finding where one arises. No grant changes: the priority
--   group holds the findings table since 142.
--   MINOR under FORK.md's version rules. test-schema [156], test-upgrade
--   [20dd].
--
-- Prerequisites
--   What the carried bodies call: 046 (ob1_registry_kind), 115
--   (ob1_work_claim_text), 116 (priority_assertions and the writers'
--   helpers), 117 (ob1_item_lock, ob1_envelope_plugin,
--   ob1_priority_owns_item), 122 (ob1_priority_subject, ob1_priority_open,
--   ob1_item_settled, effective_priority), 125 (ob1_priority_due), 133
--   (ob1_priority_lock, ob1_priority_lock_key, ob1_priority_winner,
--   ob1_priority_project), 138 (ob1_priority_closed_json) and 142
--   (priority_findings, ob1_priority_activity).
--   Applied by `bun db/migrate.ts`. Re-applied: the CHECK is found and
--   replaced alike, the functions are replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not
-- hold (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_priority_item(text, text)', '116 (ob1_priority_item)'],
    ARRAY['ob1_priority_item_exists(text, text)', '116 (ob1_priority_item_exists)'],
    ARRAY['ob1_priority_isolation(text)', '116 (ob1_priority_isolation)'],
    ARRAY['ob1_priority_tier(boolean, boolean, text)', '116 (ob1_priority_tier)'],
    ARRAY['ob1_priority_json(priority_assertions)', '116 (ob1_priority_json)'],
    ARRAY['ob1_priority_is_maker(priority_assertions, text, uuid)', '116 (ob1_priority_is_maker)'],
    ARRAY['ob1_priority_actor(jsonb, text)', '116 (ob1_priority_actor)'],
    ARRAY['ob1_registry_kind(uuid, text)', '046 (ob1_registry_kind)'],
    ARRAY['ob1_item_lock(uuid)', '117 (ob1_item_lock)'],
    ARRAY['ob1_envelope_plugin(text)', '117 (ob1_envelope_plugin)'],
    ARRAY['ob1_priority_owns_item(text, text, uuid, text)', '117 (ob1_priority_owns_item)'],
    ARRAY['ob1_priority_subject(text, text)', '122 (ob1_priority_subject)'],
    ARRAY['ob1_item_settled(text, text)', '122 (ob1_item_settled)'],
    ARRAY['ob1_priority_open(text, text)', '122 (ob1_priority_open)'],
    ARRAY['effective_priority(jsonb, jsonb, timestamp with time zone)', '122 (effective_priority)'],
    ARRAY['ob1_priority_due(priority_assertions, text, text, boolean)', '125 (ob1_priority_due)'],
    ARRAY['ob1_priority_lock_key(text, text)', '133 (ob1_priority_lock_key)'],
    ARRAY['ob1_priority_lock(text, text)', '133 (ob1_priority_lock)'],
    ARRAY['ob1_priority_winner(text, text)', '133 (ob1_priority_winner)'],
    ARRAY['ob1_priority_project(text, text)', '133 (ob1_priority_project)'],
    ARRAY['ob1_priority_closed_json(uuid[])', '138 (ob1_priority_closed_json)'],
    ARRAY['ob1_priority_activity(text, text)', '142 (ob1_priority_activity)'],
    ARRAY['ob1_priority_review(integer, timestamp with time zone)', '142 (ob1_priority_review)'],
    ARRAY['review_priority_finding(uuid, text, integer, timestamp with time zone, boolean, text, jsonb)', '142 (review_priority_finding)']];
  i int;
BEGIN
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 172 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  IF to_regclass('priority_findings') IS NULL OR to_regclass('priority_assertions') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 172 needs 116 and 142 (priority_assertions, priority_findings); this schema lacks one',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. priority_findings.kind admits override
-- ---------------------------------------------------------------------------
-- 142's CHECK was written inline, so Postgres named it; it is found by what it
-- reads rather than by that name, and replaced by one named here. A re-apply
-- finds this one and replaces it alike. No row is touched: every kind it held
-- is still admitted.
DO $kind$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT c.conname FROM pg_constraint c
     WHERE c.conrelid = 'priority_findings'::regclass AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ~ '\mkind\M' AND pg_get_constraintdef(c.oid) ~ '''stale'''
  LOOP
    EXECUTE format('ALTER TABLE priority_findings DROP CONSTRAINT %I', v_name);
  END LOOP;
  ALTER TABLE priority_findings ADD CONSTRAINT priority_findings_kind_check
    CHECK (kind IN ('stale', 'overdue', 'disagree', 'settled', 'override'));
END
$kind$;
COMMENT ON TABLE priority_findings IS
  'A review the brain proposes of a priority statement (docs/priority.md decision 6): stale (a statement by the brain''s own keys older than its window, not in force, on an item with no activity within it), overdue (an unsettled item past its due time), disagree (the operator''s counted statement and the source''s two or more levels apart), settled (a statement by the brain''s own keys left on a settled item), override (on an unsettled item the source''s statement wins and an agent''s newest states another level, by any amount; migration 172). Written by ob1_priority_review(), and an override by the priority writers too (ob1_priority_override_step), decided by an operator key through review_priority_finding(); a finding changes no priority. At most one pending per kind and item (keyed by its pool, ob1_priority_subject). Migration 142 / SMD-3671; override, migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 2. ob1_priority_override_found — the condition, for one item
-- ---------------------------------------------------------------------------
-- The winner by the read's rule (133's ob1_priority_winner: each maker's
-- newest across the pool, the lowest tier, the newest within it) a source's;
-- the agent-tier makers' newest statements at another level. An operator's
-- statement makes the winner tier 1, so none arises; an inferred one is tier 4
-- and never counted here. Zero rows when the condition does not hold.
CREATE OR REPLACE FUNCTION ob1_priority_override_found(p_kind text, p_key text)
RETURNS TABLE (ids uuid[], evidence jsonb)
LANGUAGE sql
STABLE
AS $$
  WITH w AS (SELECT x.* FROM ob1_priority_winner(p_kind, p_key) x WHERE x.tier = 2 AND x.maker_source),
       a AS (SELECT o.* FROM (SELECT DISTINCT ON (p.maker_key) p.* FROM ob1_priority_open(p_kind, p_key) p ORDER BY p.maker_key, p.seq DESC) o, w
              WHERE o.tier = 3 AND o.level <> w.level)
  SELECT array_agg(a.id ORDER BY a.seq) || w.id,
         jsonb_build_object(
           'agents', jsonb_agg(jsonb_build_object('id', a.id, 'level', a.level, 'maker', a.maker_name, 'asserted_at', a.asserted_at) ORDER BY a.seq),
           'source', jsonb_build_object('id', w.id, 'level', w.level, 'maker', w.maker_name, 'asserted_at', w.asserted_at))
    FROM a, w
   GROUP BY w.id, w.level, w.maker_name, w.asserted_at
$$;
COMMENT ON FUNCTION ob1_priority_override_found(text, text) IS
  'The override finding''s condition for one normalised item (ob1_priority_subject): the pool''s winner (ob1_priority_winner) is a source''s statement (tier 2, maker_source) and one or more agent-tier (3) makers'' newest statements in the pool state another level, by any amount. One row {ids, evidence} — ids the differing agents'' statements (oldest first) then the source''s, evidence {agents: [{id, level, maker, asserted_at}], source: {id, level, maker, asserted_at}} — or none. An inferred statement (tier 4) is never counted; an operator''s makes the winner tier 1, so none arises. Settled items are the caller''s to leave out. The one copy of the rule: ob1_priority_review and ob1_priority_override_step read it. Migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 3. ob1_priority_finding_put — one finding written, refreshed or held back
-- ---------------------------------------------------------------------------
-- 142's write loop for one finding, so the scan and the writers' step share
-- it. The scan reads a pending finding unlocked and its refresh waits on the
-- row, both as 142's did; the step (nowait) leaves one another transaction
-- holds to it — a decision in flight, whose writer may be waiting on the
-- pool's lock the step's caller holds.
CREATE OR REPLACE FUNCTION ob1_priority_finding_put(
  p_kind        text,
  p_item_kind   text,
  p_item_key    text,
  p_ids         uuid[],
  p_evidence    jsonb,
  p_window_days int,
  p_now         timestamptz,
  p_nowait      boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_f  priority_findings;
  v_id uuid;
BEGIN
  IF COALESCE(p_nowait, false) THEN
    SELECT p.* INTO v_f FROM priority_findings p
     WHERE p.status = 'pending' AND p.kind = p_kind AND p.item_kind = p_item_kind AND p.item_key = p_item_key
       FOR UPDATE SKIP LOCKED;
    IF v_f.id IS NULL AND EXISTS (SELECT 1 FROM priority_findings p
                                   WHERE p.status = 'pending' AND p.kind = p_kind AND p.item_kind = p_item_kind AND p.item_key = p_item_key) THEN
      RETURN NULL;
    END IF;
  ELSE
    -- The scan reads the pending one unlocked, as 142's did: a decision in
    -- flight on a finding whose statements have not moved is not waited on.
    SELECT p.* INTO v_f FROM priority_findings p
     WHERE p.status = 'pending' AND p.kind = p_kind AND p.item_kind = p_item_kind AND p.item_key = p_item_key;
  END IF;
  -- Rewritten only when its statements, evidence or window moved (142's review
  -- pass 2: every scan rewrote every pending row), and only while still
  -- pending: a decision that landed since stands (counted refreshed, as 142
  -- counted a pending one it found).
  IF v_f.id IS NOT NULL THEN
    IF (v_f.assertion_ids, v_f.evidence, v_f.window_days) IS DISTINCT FROM (p_ids, p_evidence, p_window_days) THEN
      UPDATE priority_findings p SET assertion_ids = p_ids, evidence = p_evidence, window_days = p_window_days, refreshed_at = p_now
       WHERE p.id = v_f.id AND p.status = 'pending';
      RETURN jsonb_build_object('id', v_f.id, 'status', 'pending', 'step', 'refreshed');
    END IF;
    RETURN jsonb_build_object('id', v_f.id, 'status', 'pending', 'step', 'unchanged');
  END IF;
  -- Decided, and its statements those decided on (the decision's own
  -- statement among them): not raised again within the window, or for a
  -- settled finding at all (142's review pass 1). A statement new since (a
  -- moved deadline, the source's new level) raises it at once (142's review
  -- pass 6). An override is held back by its levels instead (the maintainer,
  -- SMD-5390 review pass 1): while the source states the level decided on and
  -- every differing agent states a level it stated then, a level said again
  -- (a new reason, a new due time board-sync copies from Linear, a new
  -- statement id) raises nothing; an agent's new level, an agent not in the
  -- decision, or the source's new level raises it (review pass 2: the
  -- source's statement id was compared, so its due time moving raised it).
  SELECT p.* INTO v_f FROM priority_findings p
   WHERE p.kind = p_kind AND p.item_kind = p_item_kind AND p.item_key = p_item_key
     AND p.suppressed_until IS NOT NULL
     AND CASE WHEN p_kind = 'override'
              THEN (p_evidence->'source'->'level') = (p.evidence->'source'->'level')
                   AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_evidence->'agents', '[]'::jsonb)) n
                                    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p.evidence->'agents', '[]'::jsonb)) o
                                                       WHERE o->>'maker' = n->>'maker' AND o->'level' = n->'level'))
              ELSE p_ids <@ p.assertion_ids END
     AND (p.suppressed_until > p_now OR p.kind = 'settled')
   ORDER BY p.decided_at DESC, p.id
   LIMIT 1;
  IF v_f.id IS NOT NULL THEN
    RETURN jsonb_build_object('id', v_f.id, 'status', v_f.status, 'step', 'suppressed');
  END IF;
  -- An override whose condition holds again reopens the item's newest moot
  -- override from within the window (the maintainer, review pass 3): one row
  -- and one id while an agent's level crosses the source's and back, its
  -- found_at kept (when it was first found), its statements, evidence, window
  -- and refreshed_at the new ones. A decided finding is never reopened (its
  -- hold is above); a moot one past the window is the scan's to prune, and a
  -- new row is written. One another transaction holds (a decision's FOR UPDATE
  -- before its NOT_PENDING refusal) is skipped and a new row written.
  IF p_kind = 'override' THEN
    UPDATE priority_findings p
       SET status = 'pending', moot_at = NULL, assertion_ids = p_ids, evidence = p_evidence, window_days = p_window_days, refreshed_at = p_now
     WHERE p.id = (SELECT q.id FROM priority_findings q
                    WHERE q.status = 'moot' AND q.kind = p_kind AND q.item_kind = p_item_kind AND q.item_key = p_item_key
                      AND q.moot_at >= p_now - make_interval(days => p_window_days)
                    ORDER BY q.moot_at DESC, q.id
                    LIMIT 1
                      FOR UPDATE SKIP LOCKED)
       AND p.status = 'moot'
    RETURNING p.id INTO v_id;
    IF v_id IS NOT NULL THEN
      RETURN jsonb_build_object('id', v_id, 'status', 'pending', 'step', 'reopened');
    END IF;
  END IF;
  -- 142's one-pending index decides a race: a pending row another transaction
  -- wrote first stands, and is answered as it is.
  INSERT INTO priority_findings (kind, item_kind, item_key, assertion_ids, evidence, window_days, found_at, refreshed_at)
  VALUES (p_kind, p_item_kind, p_item_key, p_ids, p_evidence, p_window_days, p_now, p_now)
  ON CONFLICT (kind, item_kind, item_key) WHERE status = 'pending' DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT p.id INTO v_id FROM priority_findings p
     WHERE p.status = 'pending' AND p.kind = p_kind AND p.item_kind = p_item_kind AND p.item_key = p_item_key;
    RETURN CASE WHEN v_id IS NOT NULL THEN jsonb_build_object('id', v_id, 'status', 'pending', 'step', 'unchanged') END;
  END IF;
  RETURN jsonb_build_object('id', v_id, 'status', 'pending', 'step', 'found');
END;
$$;
COMMENT ON FUNCTION ob1_priority_finding_put(text, text, text, uuid[], jsonb, integer, timestamp with time zone, boolean) IS
  'One priority finding of a kind on a normalised item, written as 142''s scan writes it: the pending one refreshed when its statements, evidence or window moved (step refreshed, else unchanged); none raised while a decision on the same statements holds it back (an override: the source at the level decided on, every differing agent at a level it stated then), within its window or for a settled finding at all (step suppressed, naming that decided finding and its status); else, for an override, the item''s newest moot override from within the window reopened (step reopened: pending again, its found_at kept, its statements, evidence, window and refreshed_at the new ones; a decided finding never), else a new pending one (step found; ON CONFLICT on the one-pending index, a row written first answered unchanged). Answers {id, status, step}. With p_nowait, a pending finding another transaction holds is left to it: NULL. Called by ob1_priority_review and ob1_priority_override_step, so the two write alike. Migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 4. ob1_priority_override_step — the writers' step for one item
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_priority_override_step(p_kind text, p_key text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  s     record;
  v_ids uuid[];
  v_ev  jsonb;
  v_id  uuid;
BEGIN
  -- A role that may call the writers but holds no write on the findings keeps
  -- its writes working: the step is skipped, and the scan finds the finding.
  -- Asked one privilege at a time (has_table_privilege with a list is true
  -- when any one is held).
  IF NOT (has_table_privilege('priority_findings', 'SELECT') AND has_table_privilege('priority_findings', 'INSERT')
          AND has_table_privilege('priority_findings', 'UPDATE')) THEN
    RETURN NULL;
  END IF;
  -- Never waits on a running scan, which holds this key exclusively: skipped,
  -- and its next run finds what this would have written. Held shared to the
  -- caller's commit, so a scan starting meanwhile waits for this write before
  -- it reads.
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended('ob1:priority-review', 0)) THEN
    RETURN NULL;
  END IF;
  s := ob1_priority_subject(p_kind, p_key);
  IF NOT ob1_item_settled(s.kind, s.key) THEN
    SELECT o.ids, o.evidence INTO v_ids, v_ev FROM ob1_priority_override_found(s.kind, s.key) o;
  END IF;
  IF v_ids IS NOT NULL THEN
    -- The pending finding's own window, else the scan's default (60 days): a
    -- scan run with another window wrote its own, which the step keeps rather
    -- than refreshing it back and forth.
    RETURN ob1_priority_finding_put('override', s.kind, s.key, v_ids, v_ev,
      COALESCE((SELECT q.window_days FROM priority_findings q
                 WHERE q.status = 'pending' AND q.kind = 'override' AND q.item_kind = s.kind AND q.item_key = s.key), 60),
      p_now, true);
  END IF;
  -- The condition does not hold (or the item settled): a pending override on
  -- the item goes moot, unless a decision in flight holds it.
  UPDATE priority_findings p SET status = 'moot', moot_at = p_now
   WHERE p.id = (SELECT q.id FROM priority_findings q
                  WHERE q.status = 'pending' AND q.kind = 'override' AND q.item_kind = s.kind AND q.item_key = s.key
                    FOR UPDATE SKIP LOCKED)
  RETURNING p.id INTO v_id;
  RETURN CASE WHEN v_id IS NOT NULL THEN jsonb_build_object('id', v_id, 'status', 'moot', 'step', 'moot') END;
END;
$$;
COMMENT ON FUNCTION ob1_priority_override_step(text, text, timestamp with time zone) IS
  'The priority writers'' override step for the item they just wrote (assert_priority after a statement asserted or unchanged, clear_priority after a clear that closed something): on its normalised item (ob1_priority_subject), unsettled, where ob1_priority_override_found holds, the override finding put through ob1_priority_finding_put (the pending one''s window, else 60 days; nowait); otherwise a pending override there made moot. Answers {id, status, step} (step found, reopened, refreshed, unchanged, suppressed or moot) or NULL: nothing to say, or skipped — the caller''s role lacking SELECT, INSERT or UPDATE on priority_findings, the scan holding its advisory lock (taken shared with a try, never waited on, and held to the commit), or a decision in flight holding the pending finding. Migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 5. ob1_priority_review — 142's scan, finding override too
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_priority_review(p_window_days int DEFAULT 60, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_cut     timestamptz;
  v_found   int := 0;
  v_fresh   int := 0;
  v_moot    int := 0;
  v_skipped int := 0;
  c         record;
  v_batch   jsonb;
  v_act     timestamptz;
  v_stale   uuid[];
  v_put     jsonb;
BEGIN
  IF p_window_days IS NULL OR p_window_days < 1 OR p_window_days > 3660 THEN
    RAISE EXCEPTION USING MESSAGE = format('ob1_priority_review: the window must be 1 to 3660 days, not %s', p_window_days), ERRCODE = '22023';
  END IF;
  IF p_now IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'ob1_priority_review: now must be a time', ERRCODE = '22023';
  END IF;
  -- One scan at a time: two would race on the pending rows. Exclusive: the
  -- writers' override step takes it shared, with a try, so a scan waits for
  -- every writer holding it to commit before it reads, and a writer meeting a
  -- scan skips its step (172).
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:priority-review', 0));
  v_cut := p_now - make_interval(days => p_window_days);

  CREATE TEMP TABLE IF NOT EXISTS _opr_found (kind text, item_kind text, item_key text, ids uuid[], evidence jsonb) ON COMMIT DROP;
  DELETE FROM _opr_found WHERE true;

  -- The items to read: each pool holding an open statement by the brain's
  -- own keys, or one with a due time or a due reference (overdue's). An
  -- agent's statement is the brain's own keys' (not a source's), so every
  -- pool an override can arise on is read.
  CREATE TEMP TABLE IF NOT EXISTS _opr_items (kind text, key text) ON COMMIT DROP;
  DELETE FROM _opr_items WHERE true;
  INSERT INTO _opr_items
  SELECT DISTINCT s.kind, s.key
    FROM priority_assertions a,
         LATERAL ob1_priority_subject(a.item_kind, a.item_key) s
   WHERE a.closed_at IS NULL
     AND (NOT a.maker_source OR a.due_at IS NOT NULL OR a.due_ref_key IS NOT NULL OR a.tier = 1)
  -- An open item past its own due time (117's), stated on or not.
  UNION
  SELECT 'item', i.item_id::text FROM open_items i
   WHERE i.status = 'open' AND i.due_at IS NOT NULL AND i.due_at < p_now;

  -- Each pool read once (review pass 1): each maker's newest open statement
  -- alone, its stance, as ob1_priority_counted reads it.
  CREATE TEMP TABLE IF NOT EXISTS _opr_pool (LIKE priority_assertions) ON COMMIT DROP;
  FOR c IN SELECT i.kind, i.key, ob1_item_settled(i.kind, i.key) AS settled FROM _opr_items i ORDER BY i.kind, i.key LOOP
    DELETE FROM _opr_pool WHERE true;
    INSERT INTO _opr_pool
    SELECT DISTINCT ON (p.maker_key) p.* FROM ob1_priority_open(c.kind, c.key) p ORDER BY p.maker_key, p.seq DESC;
    -- settled: the brain's own keys' statements left on a settled item.
    IF c.settled THEN
      INSERT INTO _opr_found
      SELECT 'settled', c.kind, c.key, array_agg(a.id ORDER BY a.seq),
             jsonb_build_object('statements', jsonb_agg(jsonb_build_object('id', a.id, 'level', a.level, 'maker', a.maker_name, 'asserted_at', a.asserted_at) ORDER BY a.seq))
        FROM _opr_pool a
       WHERE NOT a.maker_source AND a.level >= 1
      HAVING count(*) > 0;
      CONTINUE;
    END IF;
    -- stale: the brain's own keys' statements from before the window, on an
    -- item with no activity within it (its activity read once, and only for
    -- an item with such a statement).
    -- The candidates, once (review pass 4: the rule was written twice). A
    -- statement whose due time or start is still ahead is in force, not
    -- stale (review pass 2).
    v_stale := ARRAY(SELECT a.id FROM _opr_pool a
                      WHERE NOT a.maker_source AND a.level >= 1 AND a.asserted_at < v_cut
                        AND (a.not_before IS NULL OR a.not_before <= p_now)
                        -- Its due time as the read resolves it, a due reference's included:
                        -- ahead, it is in force (review passes 2, 5 and 6; a reference
                        -- resolving to no due time is no deadline).
                        AND COALESCE((ob1_priority_due((SELECT p FROM priority_assertions p WHERE p.id = a.id), c.kind, c.key, true)).due_at, '-infinity') <= p_now
                      ORDER BY a.seq);
    IF cardinality(v_stale) > 0 THEN
      v_act := ob1_priority_activity(c.kind, c.key);
      IF COALESCE(v_act, '-infinity') < v_cut THEN
        INSERT INTO _opr_found
        SELECT 'stale', c.kind, c.key, v_stale,
               jsonb_build_object('last_activity', v_act, 'window_days', p_window_days,
                 'statements', jsonb_agg(jsonb_build_object('id', a.id, 'level', a.level, 'maker', a.maker_name, 'asserted_at', a.asserted_at) ORDER BY a.seq))
          FROM _opr_pool a WHERE a.id = ANY(v_stale);
      END IF;
    END IF;
    -- disagree: an operator's statement and a source's two or more levels apart.
    -- The operator's stance is tier 1's newest, as the read counts it, not an
    -- older operator key's (review pass 6); the source's its newest.
    INSERT INTO _opr_found
    SELECT 'disagree', c.kind, c.key, ARRAY[o.id, s.id],
           jsonb_build_object('operator', jsonb_build_object('id', o.id, 'level', o.level, 'maker', o.maker_name),
                              'source',   jsonb_build_object('id', s.id, 'level', s.level, 'maker', s.maker_name))
      FROM (SELECT * FROM _opr_pool WHERE tier = 1 ORDER BY seq DESC LIMIT 1) o,
           (SELECT * FROM _opr_pool WHERE tier = 2 AND maker_source ORDER BY seq DESC LIMIT 1) s
     WHERE abs(o.level - s.level) >= 2;
    -- override: the source's statement the winner, an agent's at another level
    -- (172), by the one copy of the rule the writers' step reads.
    INSERT INTO _opr_found
    SELECT 'override', c.kind, c.key, o.ids, o.evidence FROM ob1_priority_override_found(c.kind, c.key) o;
  END LOOP;

  -- overdue: an unsettled item effective_priority reads as past its due time,
  -- read 1000 items a call (its limit).
  FOR v_batch IN
    SELECT jsonb_agg(jsonb_build_object('kind', b.kind, 'key', b.key) ORDER BY b.kind, b.key)
      FROM (SELECT i.kind, i.key, (row_number() OVER (ORDER BY i.kind, i.key) - 1) / 1000 AS n FROM _opr_items i) b
     GROUP BY b.n
  LOOP
    INSERT INTO _opr_found
    SELECT 'overdue', e.item_kind, e.item_key,
           CASE WHEN e.winner ? 'id' THEN ARRAY[(e.winner->>'id')::uuid] ELSE '{}'::uuid[] END,
           jsonb_build_object('due_at', e.due_at, 'due_from', e.due_from, 'level', e.level)
      FROM effective_priority(v_batch, NULL, p_now) e
     WHERE e.overdue AND NOT e.settled
       -- A due time a thought takes from its open items is the item's own
       -- finding (review pass 3: one due time raised two).
       AND e.due_from IS DISTINCT FROM 'from_items';
  END LOOP;
  -- One taken through a due reference is the referenced item's, where that
  -- item has an overdue finding of its own; where it has none (settled, or
  -- at level 0), the referring item's stands (review passes 4 and 5).
  DELETE FROM _opr_found f
   WHERE f.kind = 'overdue' AND f.evidence->>'due_from' = 'due_ref'
     AND EXISTS (SELECT 1 FROM priority_assertions a, LATERAL ob1_priority_subject(a.due_ref_kind, a.due_ref_key) r, _opr_found g
                  WHERE a.id = ANY(f.ids) AND a.due_ref_key IS NOT NULL
                    AND g.kind = 'overdue' AND g.item_kind = r.kind AND g.item_key = r.key);

  -- Moot findings past the window go: a condition that flaps would add a row
  -- each cycle (the maintainer, review pass 6). Decided ones stay, the record
  -- of who decided what.
  DELETE FROM priority_findings p WHERE p.status = 'moot' AND p.moot_at < v_cut;

  -- Pending findings whose condition no longer holds: moot.
  UPDATE priority_findings p SET status = 'moot', moot_at = p_now
   WHERE p.status = 'pending'
     AND NOT EXISTS (SELECT 1 FROM _opr_found f WHERE f.kind = p.kind AND f.item_kind = p.item_kind AND f.item_key = p.item_key);
  GET DIAGNOSTICS v_moot = ROW_COUNT;

  -- Each written as the writers' step writes one (172's ob1_priority_finding_put:
  -- refreshed when moved, held back by a decision on the same statements,
  -- reopened (an override) or found), counted as 142 counted it: a reopened
  -- one is found, a pending one standing refreshed.
  FOR c IN SELECT * FROM _opr_found ORDER BY kind, item_kind, item_key LOOP
    v_put := ob1_priority_finding_put(c.kind, c.item_kind, c.item_key, c.ids, c.evidence, p_window_days, p_now);
    IF v_put->>'step' IN ('found', 'reopened') THEN
      v_found := v_found + 1;
    ELSIF v_put->>'step' = 'suppressed' THEN
      v_skipped := v_skipped + 1;
    ELSE
      v_fresh := v_fresh + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'found', v_found, 'refreshed', v_fresh, 'moot', v_moot, 'suppressed', v_skipped,
    'pending', (SELECT count(*)::int FROM priority_findings WHERE status = 'pending'), 'window_days', p_window_days, 'at', p_now);
END;
$$;
COMMENT ON FUNCTION ob1_priority_review(int, timestamptz) IS
  'The priority review''s scan (SMD-3671): under one advisory lock, reads every pool holding an open statement by the brain''s own keys, an operator''s, or one with a due time, and finds stale, overdue, disagree, settled and override conditions (priority_findings'' comment says each; override by ob1_priority_override_found, migration 172); writes a pending finding for each newly found, refreshes a pending one whose statements, evidence or window moved, reopens an override made moot within the window, marks moot a pending one whose condition no longer holds, prunes moot ones past the window, and raises none a decision holds back (while its statements are those decided on, an override''s levels: within the window, or for a settled finding at all). Each maker''s newest open statement in a pool is its stance. Each finding is written through ob1_priority_finding_put, as the writers'' override step writes one; the advisory lock is held exclusively, the step taking it shared with a try (migration 172). Returns {ok, found, refreshed, moot, suppressed, pending, window_days, at}. Idempotent; changes no priority. Run by sleep, or by hand. Migration 142 / SMD-3671; override, migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 6. review_priority_finding — 142's, clearing moot_at as it decides
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION review_priority_finding(
  p_id       uuid,
  p_decision text,
  p_level    int         DEFAULT NULL,
  p_due_at   timestamptz DEFAULT NULL,
  p_clear    boolean     DEFAULT false,
  p_note     text        DEFAULT NULL,
  p_actor    jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_who  record;
  v_kind text;
  v_f    priority_findings;
  v_out  jsonb;
  v_now  timestamptz;
  v_prev priority_assertions;
BEGIN
  SELECT * INTO v_who FROM ob1_priority_actor(p_actor, 'review_priority_finding');
  -- The operator's kind by its agent id alone, as 132's set_priority_weights.
  v_kind := CASE WHEN v_who.env_agent_id IS NULL THEN NULL ELSE ob1_registry_kind(v_who.env_agent_id, NULL) END;
  IF v_who.env_agent_id IS NULL OR v_kind IS DISTINCT FROM 'operator' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_OPERATOR', 'key', v_who.name, 'kind', v_kind,
      'message', format('only an operator key, named by its agent id, may decide a priority finding; %s is %s', v_who.name,
                        CASE WHEN v_who.env_agent_id IS NULL THEN 'named by its name alone' ELSE COALESCE(v_kind, 'unclassified') END));
  END IF;
  -- A decision is a write on any item: write scope alone (review passes 3
  -- and 5: a read-scoped key rejected, and a capture key, which the writers
  -- hold to its own items, could reject any finding).
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_WRITE_SCOPE', 'message', format('%s states no write scope; a decision is a write on any item', v_who.name));
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('accept', 'reject') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_DECISION', 'message', format('the decision is accept or reject, not %s', COALESCE(p_decision, 'none')));
  END IF;
  IF p_note IS NOT NULL AND length(p_note) > 2000 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_NOTE', 'message', 'a note is at most 2000 characters');
  END IF;
  IF p_decision = 'accept' AND (p_level IS NULL) = NOT COALESCE(p_clear, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ACCEPT_NEEDS_OUTCOME',
      'message', 'accepting says what to do: a level to state (the same one re-confirms it), or clear, not both');
  END IF;
  IF (p_decision = 'reject' AND (p_level IS NOT NULL OR p_due_at IS NOT NULL OR COALESCE(p_clear, false)))
     OR (p_due_at IS NOT NULL AND p_level IS NULL) OR p_level NOT BETWEEN 0 AND 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_OUTCOME',
      'message', 'a level (0 none to 5 critical), a due time and clear go with accepting, and a due time with a level');
  END IF;

  SELECT * INTO v_f FROM priority_findings WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'message', format('no priority finding %s', p_id));
  END IF;
  -- A settled item ranks for nothing: its finding is accepted by clearing or
  -- stating none, not by a level that would be the next settled finding
  -- (review pass 5).
  IF v_f.kind = 'settled' AND p_decision = 'accept' AND COALESCE(p_level, 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_OUTCOME', 'message', 'a settled item''s finding is accepted by clearing, or by stating 0 (none)');
  END IF;
  IF v_f.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_PENDING', 'status', v_f.status,
      'message', format('finding %s is %s, not pending', p_id, v_f.status));
  END IF;

  IF p_decision = 'accept' THEN
    -- The operator's own statement, through the writers: they lock, check and
    -- refuse as for any call, and the history shows the operator's key.
    IF COALESCE(p_clear, false) THEN
      v_out := clear_priority(v_f.item_kind, v_f.item_key, p_actor);
      IF v_out->>'outcome' = 'nothing_to_clear' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'NOTHING_TO_CLEAR', 'answer', v_out,
          'message', 'the operator holds no statement here to clear; state a level instead (0 for none) to outrank another maker''s');
      END IF;
    ELSE
      -- The operator's own open statement on the item, if any, keeps its
      -- terms: re-confirming a level keeps its due time (unless one is
      -- given), its start, its due reference and, with no note, its reason
      -- (review pass 2: they were dropped).
      -- Read from the pool (review pass 3: a finding is keyed by its pool, and
      -- the operator's statement may stand on a ticket's own row), and kept
      -- only when re-confirming its level: a new level is a new statement,
      -- its due time the one given (review pass 3).
      SELECT a.* INTO v_prev FROM ob1_priority_open(v_f.item_kind, v_f.item_key) a
       WHERE ob1_priority_is_maker(a, v_who.name, v_who.env_agent_id)
       ORDER BY a.seq DESC LIMIT 1;
      IF v_prev.level IS DISTINCT FROM p_level THEN
        v_prev := NULL;
      END IF;
      -- An overdue finding's deadline is what was reviewed: its due reference
      -- is not carried either (review pass 6: a passed reference kept it
      -- overdue).
      IF v_f.kind = 'overdue' THEN
        v_prev.due_ref_kind := NULL;
        v_prev.due_ref_key := NULL;
      END IF;
      -- A due time given replaces the kept due reference, and a kept start
      -- after it (review pass 4: assert_priority refused the pair, raising).
      IF p_due_at IS NOT NULL THEN
        v_prev.due_ref_kind := NULL;
        v_prev.due_ref_key := NULL;
        IF v_prev.not_before > p_due_at THEN
          v_prev.not_before := NULL;
        END IF;
      END IF;
      -- The reason within assert_priority's 1000 characters (115's
      -- ob1_work_claim_text): the note is kept whole on the finding (review
      -- pass 1: a longer one raised).
      -- A passed due time is not carried (review pass 5: re-confirming an
      -- overdue item kept it overdue, the writer answering unchanged).
      v_out := assert_priority(v_f.item_kind, v_f.item_key, p_level,
                               COALESCE(p_due_at, CASE WHEN v_prev.due_at > clock_timestamp() THEN v_prev.due_at END), v_prev.not_before,
                               v_prev.due_ref_kind, v_prev.due_ref_key,
                               CASE WHEN p_note IS NULL AND v_prev.reason IS NOT NULL THEN v_prev.reason
                                    ELSE left(format('review of a %s finding%s', v_f.kind, COALESCE(': ' || p_note, '')), 1000) END,
                               false, p_actor);
    END IF;
    -- A writer's refusal (a read-only key, an item gone, an item not the
    -- key's) answers as a value, not a raise: nothing was written, so nothing
    -- is decided (review pass 1: the finding read accepted).
    IF v_out->>'outcome' = 'refused' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'WRITER_REFUSED', 'answer', v_out,
        'message', format('the writer refused the outcome (%s); the finding stays pending', COALESCE(v_out->>'code', v_out->>'error', 'refused')));
    END IF;
    -- The writer's override step (172) may name this very finding moot (the
    -- operator's level now the winner): the decision stands, so the answer
    -- recorded and returned does not say the finding went moot.
    IF v_out->'override_finding'->>'id' = p_id::text THEN
      v_out := jsonb_set(v_out, '{override_finding}', 'null'::jsonb);
    END IF;
  END IF;

  v_now := clock_timestamp();
  UPDATE priority_findings
     SET status = CASE p_decision WHEN 'accept' THEN 'accepted' ELSE 'rejected' END,
         decided_at = v_now, decided_by = v_who.name, decided_by_agent_id = v_who.env_agent_id,
         decision_note = p_note, outcome = v_out,
         -- An accept's writer runs the override step (172), which may have made
         -- this very finding moot in this transaction (an operator's level now
         -- the winner): the decision stands, not the moot.
         moot_at = NULL,
         -- The statement the decision wrote, so a re-scan finding it holds the
         -- suppression (a level kept that still disagrees), and a later one
         -- does not (review pass 6). Not an overdue finding's: the deadline it
         -- wrote, once passed, is a new one to raise.
         assertion_ids = assertion_ids || CASE WHEN v_out->'assertion'->>'id' IS NOT NULL AND v_f.kind <> 'overdue'
                                               AND v_out->>'outcome' = 'asserted' THEN ARRAY[(v_out->'assertion'->>'id')::uuid] ELSE '{}'::uuid[] END,
         suppressed_until = v_now + make_interval(days => v_f.window_days)
   WHERE id = p_id
   RETURNING * INTO v_f;
  RETURN jsonb_build_object('ok', true, 'id', v_f.id, 'kind', v_f.kind, 'item', jsonb_build_object('kind', v_f.item_kind, 'key', v_f.item_key),
    'status', v_f.status, 'answer', v_out, 'suppressed_until', v_f.suppressed_until);
END;
$$;
COMMENT ON FUNCTION review_priority_finding(uuid, text, int, timestamptz, boolean, text, jsonb) IS
  'An operator key''s decision on a pending priority finding (SMD-3671): only a key the registry classifies operator, named by its agent id in p_actor (NOT_OPERATOR otherwise), with write scope. accept says the outcome: p_level 0 to 5 (with p_due_at, optionally) stated on the item through assert_priority — the same level re-confirms it, keeping the operator''s own statement''s start, due reference and, with no note, reason, and its due time while ahead; an overdue finding''s deadline is not carried — or p_clear, closing the operator''s own statement there through clear_priority (NOTHING_TO_CLEAR when it holds none: state 0 to outrank another maker''s); reject changes nothing. A settled finding takes clear or 0. Both record who decided, the note and the writer''s answer, and hold the same kind and item back while its statements are those decided on (the decision''s own among them, an overdue finding''s excepted), for the finding''s window. Refused: NOT_WRITE_SCOPE, BAD_DECISION, BAD_NOTE, ACCEPT_NEEDS_OUTCOME, BAD_OUTCOME (a level outside 0 to 5 included), NOT_FOUND, NOT_PENDING, and WRITER_REFUSED when the writer refused the outcome (its answer carried); a writer''s raise decides nothing either. An override finding takes no case of its own; the moot the writer''s override step may have set on the finding being decided is cleared, and the answer recorded does not name it moot (migration 172). Migration 142 / SMD-3671; migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 7. assert_priority — 138's, with the override step
-- ---------------------------------------------------------------------------
-- 138's, but after a statement asserted or re-stated unchanged it runs the
-- override step for the item, and every answer carries the step's answer.
CREATE OR REPLACE FUNCTION assert_priority(
  p_kind         text,
  p_key          text,
  p_level        int,
  p_due_at       timestamptz DEFAULT NULL,
  p_not_before   timestamptz DEFAULT NULL,
  p_due_ref_kind text        DEFAULT NULL,
  p_due_ref_key  text        DEFAULT NULL,
  p_reason       text        DEFAULT NULL,
  p_inferred     boolean     DEFAULT false,
  p_actor        jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_item     record := ob1_priority_item(p_kind, p_key);
  v_named    jsonb;
  v_closed   uuid[] := '{}';
  v_ref_kind text;
  v_ref_key  text;
  v_said     jsonb;
  v_reason   text   := ob1_work_claim_text(p_reason, 1000, 'a reason');
  v_who      record;
  v_now      timestamptz;
  v_id       uuid   := gen_random_uuid();
  v_mine     boolean;
  v_plugin   text;
  v_tier     smallint;
  v_own      uuid[];
  v_old      priority_assertions;
  v_row      priority_assertions;
  v_win      priority_assertions;
  v_over     jsonb;
BEGIN
  v_named := jsonb_build_object('kind', v_item.kind, 'key', v_item.key);
  IF p_level IS NULL OR p_level < 0 OR p_level > 5 THEN
    RAISE EXCEPTION USING
      MESSAGE = format('a priority level is 0 (none) to 5 (critical); %s is not', COALESCE(p_level::text, 'NULL')),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_due_at IS NOT NULL AND p_not_before IS NOT NULL AND p_not_before > p_due_at THEN
    RAISE EXCEPTION USING MESSAGE = 'not_before is after due_at: the item could not start before it is due', ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (p_due_ref_kind IS NULL) <> (p_due_ref_key IS NULL) THEN
    RAISE EXCEPTION USING MESSAGE = 'a due reference takes both a kind and a key, or neither', ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_due_ref_kind IS NOT NULL THEN
    SELECT r.kind, r.key INTO v_ref_kind, v_ref_key FROM ob1_priority_item(p_due_ref_kind, p_due_ref_key) r;
    IF v_ref_kind = v_item.kind AND v_ref_key = v_item.key THEN
      RAISE EXCEPTION USING MESSAGE = 'an item''s due reference may not name itself', ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  PERFORM ob1_priority_isolation('assert_priority');
  SELECT * INTO v_who FROM ob1_priority_actor(p_actor, 'assert_priority');
  v_tier := ob1_priority_tier(p_inferred, v_who.source, v_who.trust);

  -- Fail closed: the envelope states a scope that may write, write or capture
  -- (116's review pass 1).
  IF v_who.scope IS DISTINCT FROM 'write' AND v_who.scope IS DISTINCT FROM 'capture' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('%s states no write or capture scope, so it may not state a priority', v_who.name),
      'assertion', NULL, 'replaced', NULL, 'winner', NULL, 'item', v_named, 'closed', '[]'::jsonb,
      'override_finding', NULL);
  END IF;

  -- The pool's lock (a ticket's row locks as its ticket), before any read.
  PERFORM ob1_priority_lock(v_item.kind, v_item.key);
  -- A capture-only key states a priority only on a thought its agent captured
  -- and nobody has taken (082), or an open item it opened and nobody else has
  -- changed or its plugin's row stands for (117), and takes its due time only
  -- from another such item. Asked once, under the item's lock, a share lock on
  -- the thoughts' rows and the open items' own advisory locks (a take in flight
  -- is waited for: an item writer takes its item's lock first; a row lock
  -- would need UPDATE on open_items, which the priority group does not grant —
  -- 117's review pass 1), and before any existence answer, refused alike for an
  -- item that is not there (116's review passes 1, 2 and 5). A ticket or an
  -- entity is refused first: its key is no thought's or open item's id.
  IF v_who.scope = 'capture' THEN
    IF v_item.kind NOT IN ('thought', 'item') OR (v_ref_kind IS NOT NULL AND v_ref_kind NOT IN ('thought', 'item')) THEN
      v_mine := false;
    ELSE
      -- The items' locks first, in id order, then the thoughts' share lock: the
      -- order the item writers take them in (an item's lock, then its evidence
      -- thought's), so no two calls wait on each other (117's review pass 2).
      PERFORM ob1_item_lock(k)
         FROM unnest(ARRAY[CASE WHEN v_item.kind = 'item' THEN v_item.key::uuid END, CASE WHEN v_ref_kind = 'item' THEN v_ref_key::uuid END]) AS k
        WHERE k IS NOT NULL
        ORDER BY k;
      PERFORM 1 FROM thoughts t
       WHERE t.id IN (CASE WHEN v_item.kind = 'thought' THEN v_item.key::uuid END, CASE WHEN v_ref_kind = 'thought' THEN v_ref_key::uuid END)
       FOR SHARE;
      v_plugin := ob1_envelope_plugin('assert_priority');
      v_mine := ob1_priority_owns_item(v_item.kind, v_item.key, v_who.env_agent_id, v_plugin)
                AND (v_ref_kind IS NULL OR ob1_priority_owns_item(v_ref_kind, v_ref_key, v_who.env_agent_id, v_plugin));
    END IF;
    IF NOT v_mine THEN
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'ITEM_NOT_YOURS',
        'message', format('%s is a capture-only key: it may state a priority only on a thought it captured or an open item it opened (or its plugin''s row stands for), and take a due time only from another', v_who.name),
        'assertion', NULL, 'replaced', NULL, 'winner', NULL, 'item', v_named, 'closed', '[]'::jsonb,
        'override_finding', NULL);
    END IF;
  END IF;
  v_now := clock_timestamp();

  IF NOT ob1_priority_item_exists(v_item.kind, v_item.key) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'ITEM_NOT_FOUND',
      'message', format('no %s %s in this brain', CASE WHEN v_item.kind = 'item' THEN 'open item' ELSE v_item.kind END, v_item.key),
      'assertion', NULL, 'replaced', NULL, 'winner', NULL, 'item', v_named, 'closed', '[]'::jsonb,
      'override_finding', NULL);
  END IF;
  IF v_ref_kind IS NOT NULL AND NOT ob1_priority_item_exists(v_ref_kind, v_ref_key) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'ITEM_NOT_FOUND',
      'message', format('the due reference names no %s %s in this brain', CASE WHEN v_ref_kind = 'item' THEN 'open item' ELSE v_ref_kind END, v_ref_key),
      'assertion', NULL, 'replaced', NULL, 'winner', NULL, 'item', v_named, 'closed', '[]'::jsonb,
      'override_finding', NULL);
  END IF;
  -- Nor its own pool: a ticket and its own rows are one item, and the read
  -- would follow the reference back to this statement (review pass 2). Asked
  -- here, past the capture rule, as membership is the brain's to say.
  IF v_ref_kind IS NOT NULL AND ob1_priority_lock_key(v_ref_kind, v_ref_key) = ob1_priority_lock_key(v_item.kind, v_item.key) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'an item''s due reference may not name itself: a ticket and its own rows are one item',
      ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The maker's open statements across the pool: one, but two where one was
  -- made by name before the key had an id and one after, or where a thought
  -- became the ticket's row after both were made (every one closes below).
  -- The newest is v_old.
  v_own := ARRAY(SELECT o.id FROM ob1_priority_open(v_item.kind, v_item.key) o
                  WHERE ob1_priority_is_maker(o, v_who.name, v_who.agent_id));
  -- Every one still open, locked, newest first (review passes 1-3): 136's
  -- delete trigger takes no priority lock, so it may have closed one of
  -- v_own since it was read, or close one before this call's UPDATE. A row
  -- lock waited on rechecks closed_at and drops what the delete closed; once
  -- held, nothing else closes them. So the `unchanged` test reads what is
  -- open, `closed` is exactly these, and `replaced` (the newest) is among
  -- them. 133 locked the newest it had read alone. Locked in the items'
  -- order, as 136's trigger closes a delete's (review pass 4): a set and a
  -- delete of one key's statements on two rows of one ticket, in one
  -- transaction, could otherwise each hold one the other waits on. A
  -- transaction deleting those rows in the other order can still meet a set
  -- that way, and Postgres then ends one of them (a deadlock, 40P01): a
  -- ticket with two rows deleted together is rare, and 136 left a delete
  -- unlocked by the priority lock on purpose.
  SELECT COALESCE(array_agg(l.id ORDER BY l.seq DESC), '{}') INTO v_closed
    FROM (SELECT a.id, a.seq FROM priority_assertions a
           WHERE a.id = ANY(v_own) AND a.closed_at IS NULL
           ORDER BY a.item_kind, a.item_key, a.id
             FOR UPDATE) l;
  SELECT * INTO v_old FROM priority_assertions a WHERE a.id = v_closed[1];

  -- The same statement again, on the item named, is no change (116's review
  -- passes 1 and 4); the same words on another item of the pool move it.
  IF cardinality(v_closed) = 1 AND v_old.item_kind = v_item.kind AND v_old.item_key = v_item.key
     AND (v_old.level, v_old.due_at, v_old.not_before, v_old.due_ref_kind, v_old.due_ref_key, v_old.reason, v_old.inferred, v_old.tier,
          v_old.maker_name, v_old.maker_agent_id, v_old.maker_kind, v_old.maker_trust, v_old.maker_scope, v_old.maker_source)
         IS NOT DISTINCT FROM (p_level::smallint, p_due_at, p_not_before, v_ref_kind, v_ref_key, v_reason, COALESCE(p_inferred, false), v_tier,
                               v_who.name, v_who.agent_id, v_who.kind, v_who.trust, v_who.scope, v_who.source) THEN
    -- Nothing written, but the step runs (172): a statement made before 172,
    -- or one a skipped step left, is found now, and a pending finding is named.
    v_over := ob1_priority_override_step(v_item.kind, v_item.key, v_now);
    v_win := ob1_priority_winner(v_item.kind, v_item.key);
    RETURN jsonb_build_object('outcome', 'unchanged', 'code', NULL, 'message', NULL,
      'assertion', ob1_priority_json(v_old), 'replaced', NULL,
      'winner', CASE WHEN v_win.id IS NOT NULL AND v_who.scope = 'write' THEN ob1_priority_json(v_win) END,
      'item', v_named, 'closed', '[]'::jsonb,
      'override_finding', CASE WHEN v_who.scope = 'write' THEN v_over END);
  END IF;

  -- The ones locked above close, all of them: none can have closed since.
  UPDATE priority_assertions a SET closed_at = v_now, close_reason = 'replaced', closed_by = v_id
   WHERE a.id = ANY(v_closed);
  INSERT INTO priority_assertions (id, item_kind, item_key, level, due_at, not_before, due_ref_kind, due_ref_key, reason, inferred,
                                   maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
  VALUES (v_id, v_item.kind, v_item.key, p_level, p_due_at, p_not_before, v_ref_kind, v_ref_key, v_reason, COALESCE(p_inferred, false),
          v_who.name, v_who.agent_id, v_who.kind, v_who.trust, v_who.scope, v_who.source, v_tier, v_now)
  RETURNING * INTO v_row;

  -- Every item whose statement this call closed, and the item named, made
  -- current (one a delete closed meanwhile is its trigger's to project).
  PERFORM ob1_priority_project(t.item_kind, t.item_key)
     FROM (SELECT a.item_kind, a.item_key FROM priority_assertions a WHERE a.id = ANY(v_closed)
           UNION SELECT v_item.kind, v_item.key) t
    ORDER BY t.item_kind, t.item_key;
  -- The override step for the item (172): opens, reopens, refreshes or moots
  -- its finding at once, under the pool's lock this call holds. Shown, as the
  -- winner is, to a write key alone: it names another key's disagreement.
  v_over := ob1_priority_override_step(v_item.kind, v_item.key, v_now);
  v_win := ob1_priority_winner(v_item.kind, v_item.key);
  -- Rendered once: `replaced` is its first (review pass 3: read again, it was
  -- a second source for one fact).
  v_said := ob1_priority_closed_json(v_closed);
  RETURN jsonb_build_object('outcome', 'asserted', 'code', NULL, 'message', NULL,
    'assertion', ob1_priority_json(v_row),
    'replaced', v_said->0,
    'winner', CASE WHEN v_win.id IS NOT NULL AND v_who.scope = 'write' THEN ob1_priority_json(v_win) END,
    'item', v_named, 'closed', v_said,
    'override_finding', CASE WHEN v_who.scope = 'write' THEN v_over END);
END;
$$;
COMMENT ON FUNCTION assert_priority(text, text, int, timestamptz, timestamptz, text, text, text, boolean, jsonb) IS
  'States that an item (p_kind thought, ticket, entity or item; p_key) matters at p_level (0 none to 5 critical), optionally due at p_due_at, not startable before p_not_before (never after p_due_at), or taking the due time of another item (p_due_ref_kind, p_due_ref_key), with p_reason; p_inferred lowers the maker''s tier to 4. The maker is the key p_actor names, its kind, trust, scope and source declaration the registry''s at the write, never an argument''s; its tier follows decision 4. The maker''s open assertions on the item''s pool — a ticket and its own rows are one item (122) — close as replaced; the same statement again on the same item is unchanged, nothing written. Returns jsonb {outcome: asserted | unchanged | refused, code, message, assertion, replaced, winner, item, closed, override_finding}: refused READ_ONLY_KEY (an envelope stating no write or capture scope), ITEM_NOT_YOURS (a capture-only key on anything but a thought its agent captured and nobody took or an open item it opened and nobody else changed, or a due reference to one — asked before existence, and answered alike for an item that is not there), or ITEM_NOT_FOUND (the item, or the due reference). `item` is the item named, as ob1_priority_item keys it; `closed` is every statement it closed, newest first ([] when it closed none), and `replaced` the newest of them; the winner, the pool''s (ob1_priority_winner), is shown to a write key alone. With both p_due_at and a due reference, p_due_at is the item''s due time (decision 5). Raises for no maker, a malformed argument, or a transaction above READ COMMITTED. Migration 116 / SMD-3663; open items, migration 117 / SMD-3665; across a ticket''s pool, migration 133 / SMD-4127; the item named and every statement closed, migration 138 / SMD-4238. After a statement asserted or unchanged it runs ob1_priority_override_step for the item: an agent''s statement losing to a source''s opens an override finding at once, one no longer holding goes moot; `override_finding` is the step''s answer {id, status, step}, shown to a write key alone, NULL otherwise (a refusal included). Migration 172 / SMD-5390.';

-- ---------------------------------------------------------------------------
-- 8. clear_priority — 138's, with the override step
-- ---------------------------------------------------------------------------
-- 138's, but after a clear that closed something it runs the override step
-- for the item, and every answer carries the step's answer.
CREATE OR REPLACE FUNCTION clear_priority(
  p_kind  text,
  p_key   text,
  p_actor jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_item   record := ob1_priority_item(p_kind, p_key);
  v_named  jsonb;
  v_closed uuid[] := '{}';
  v_who  record;
  v_now  timestamptz;
  v_own  uuid[];
  v_said jsonb;
  v_win  priority_assertions;
  v_over jsonb;
BEGIN
  v_named := jsonb_build_object('kind', v_item.kind, 'key', v_item.key);
  PERFORM ob1_priority_isolation('clear_priority');
  SELECT * INTO v_who FROM ob1_priority_actor(p_actor, 'clear_priority');
  IF v_who.scope IS DISTINCT FROM 'write' AND v_who.scope IS DISTINCT FROM 'capture' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('%s states no write or capture scope, so it may not clear a priority', v_who.name), 'assertion', NULL, 'winner', NULL,
      'item', v_named, 'closed', '[]'::jsonb, 'override_finding', NULL);
  END IF;
  PERFORM ob1_priority_lock(v_item.kind, v_item.key);
  v_now := clock_timestamp();
  -- Only the caller's own: a maker clears what it stated, and nothing another
  -- key did — every open one across the pool, by id or by its name from
  -- before it had one.
  v_own := ARRAY(SELECT o.id FROM ob1_priority_open(v_item.kind, v_item.key) o
                  WHERE ob1_priority_is_maker(o, v_who.name, v_who.agent_id));
  -- Every one this call closes, kept for the answer (one that a delete closed
  -- meanwhile is not among them, nor projected here: its trigger's to).
  WITH c AS (
    UPDATE priority_assertions a SET closed_at = v_now, close_reason = 'cleared'
     WHERE a.id = ANY(v_own) AND a.closed_at IS NULL
    RETURNING a.id)
  SELECT COALESCE(array_agg(c.id), '{}') INTO v_closed FROM c;
  IF cardinality(v_closed) > 0 THEN
    PERFORM ob1_priority_project(t.item_kind, t.item_key)
       FROM (SELECT DISTINCT a.item_kind, a.item_key FROM priority_assertions a WHERE a.id = ANY(v_closed)) t
      ORDER BY t.item_kind, t.item_key;
    -- The override step for the item (172): a cleared agent statement moots
    -- its finding at once; an operator's cleared one may leave the source the
    -- winner over an agent, which opens one. A clear that closed nothing
    -- changed nothing to step for.
    v_over := ob1_priority_override_step(v_item.kind, v_item.key, v_now);
  END IF;
  -- Rendered once: `assertion` is its first (review pass 3).
  v_said := ob1_priority_closed_json(v_closed);
  v_win := ob1_priority_winner(v_item.kind, v_item.key);
  -- A capture key is shown no winner: its reply would otherwise read another
  -- key's statement — its reason, its maker — on any item, and say the item
  -- exists, which assert_priority's refusal keeps from it (116's review pass 2).
  RETURN jsonb_build_object('outcome', CASE WHEN cardinality(v_closed) = 0 THEN 'nothing_to_clear' ELSE 'cleared' END,
    'code', NULL, 'message', NULL,
    'assertion', v_said->0,
    'winner', CASE WHEN v_win.id IS NOT NULL AND v_who.scope = 'write' THEN ob1_priority_json(v_win) END,
    'item', v_named, 'closed', v_said,
    'override_finding', CASE WHEN v_who.scope = 'write' THEN v_over END);
END;
$$;
COMMENT ON FUNCTION clear_priority(text, text, jsonb) IS
  'Closes the caller''s own open assertions on an item''s pool — a ticket and its own rows are one item (122) — as cleared, with none after; another key''s are untouched. Returns jsonb {outcome: cleared | nothing_to_clear | refused, code, message, assertion, winner, item, closed, override_finding}: refused READ_ONLY_KEY (an envelope stating no write or capture scope). `item` is the item named, as ob1_priority_item keys it; `closed` is every statement it closed, newest first ([] when it closed none), and `assertion` the newest of them; the winner, the pool''s, is shown to a write key alone, never to a capture key. The item need not exist (a statement on a thought since removed can still be cleared). Raises for no maker, a malformed item, or a transaction above READ COMMITTED. Migration 116 / SMD-3663; across a ticket''s pool, migration 133 / SMD-4127; the item named and every statement closed, migration 138 / SMD-4238. After a clear that closed something it runs ob1_priority_override_step for the item; `override_finding` is the step''s answer, shown to a write key alone, NULL otherwise. Migration 172 / SMD-5390.';
