-- =============================================================================
-- Migration 175: a pending supersession proposal is set stale on request, so
--                the next consolidation pass judges its pair again —
--                rejudge_supersession_proposal (SMD-4446 PR 4)
-- =============================================================================
--
-- WHY
--   A pair that holds a proposal is not judged again while that proposal is
--   pending, accepted or rejected: consolidation_candidates leaves it out
--   (029), and record_supersession_proposal writes nothing on it. A stale
--   proposal does not hold its pair (063): the next pass judges the pair
--   again, whatever key wrote the row, and replaces the row or settles it
--   (067). Until this file one thing made a pending row stale: rebuild_derived,
--   when a text of the pair has moved, or under its force for every derived
--   row of a thought at once.
--
--   So a pass that judges otherwise than the one that wrote a pending
--   proposal never reaches that proposal's pair. Decide version 6 records the
--   settled part of a pair (151, SMD-4446), where version 5 proposed that a
--   whole thought is outdated. The maintainer marked 32 of version 5's pending
--   proposals on the canary right about a part and wrong about the whole
--   thought (2026-11-19), and they were left pending for this: a reviewer's
--   reject would keep each pair from being judged again for good, and nothing
--   offered the pair to the pass that names parts.
--
-- WHAT
--   * rejudge_supersession_proposal(p_id) → jsonb. Under the supersession
--     advisory lock and the row's own, it answers, as values:
--       {ok: false, error: NOT_FOUND, id}: no such proposal (or a thought of
--         its pair is gone and took it);
--       {ok: false, error: NOT_PENDING, id, status}: accepted or rejected. A
--         decision stands, a person's and the pass's own alike (a text move
--         under the pass's reopens that one: 067);
--       {ok: true, action: stands, id, was: stale, newer_id}: already stale.
--         The request stands, and nothing is written;
--       {ok: true, action: judged, id, was, newer_id}: the row is pending
--         under the locks and is not the judgement the request found: its
--         judged_at has moved. The pass judged its pair again while the
--         request waited, which is what was asked. Nothing is written;
--         `was` is the status found first;
--       {ok: true, action: requested, id, was: pending, newer_id}: the row
--         is set stale. Its verdict, reason, confidence, judge key and both
--         fingerprints stay as judged, until the pass replaces or settles it.
--     Nothing else is written. No thought's work is queued: since 067 every
--     run of the pass pools the newer thought of each stale row under its own
--     key first, and a claim queued under the row's key, as a rebuild queues
--     one, would wait under a key no pass may hold any more. The sleep
--     scheduler counts such a thought among the pass's work (db/sleep.ts), so
--     a period begins for it on a brain with nothing else to do: at the
--     scheduler's next whole read of its work (its --rescan, an hour by
--     default, or sooner once a vector arrives), since the request shows in
--     no claim, and claims are all an idle poll reads. The lineage row
--     is left alone, as a rebuild leaves it (063): the row's status is its
--     mark. Who asked is not recorded: the request decides nothing, and the
--     judgement that follows is recorded under the pass that makes it.
--   * supersession_proposals.status: its comment gains one sentence, in
--     place, saying that a pending row may be set stale on request.
--
--   What the pass then does with the pair is unchanged and its own
--   (db/consolidate.ts): the newer thought's pairs are judged again; a
--   conflict found again at the floor replaces the row in place, pending
--   under the pass's key (063); anything else settles it, rejected with the
--   pass's note, which a later text move reopens (067); and a decide-mode
--   pass of version 6 records the pair's settled parts before either (151).
--
-- WHO CALLS
--   db/consolidate.ts --rejudge <proposal id>, the operator's. It reads the
--   candidate rule's terms for the pair first and refuses a pair the rule no
--   longer admits (the pass would settle such a row unjudged): the function
--   asks nothing of the pair, so that check is a caller's to make. No grant
--   changes: the function runs as its caller and updates one row of
--   supersession_proposals, which the worker and the server groups hold
--   UPDATE on since 029.
--
-- SAFETY
--   One new function and one comment amended in place. No table, column,
--   trigger or index; nothing runs at apply time but the DDL, and no row is
--   written. MINOR under MAINTAINING.md's versioning.
--   test-schema [159], test-upgrade [20df].
--
-- Prerequisites
--   029 (supersession_proposals) and 063 (the stale status). Applied by
--   `bun db/migrate.ts`. Re-applied, the function is replaced as it was and
--   the comment is left as the first apply made it.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
BEGIN
  -- The status CHECK as 063 left it. The table by to_regclass and not by a
  -- cast: a table that is not there has no such CHECK, where a cast of its
  -- name would raise in Postgres's own words, not this file's.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = to_regclass('supersession_proposals')
                    AND conname = 'supersession_proposals_status_check'
                    AND pg_get_constraintdef(oid) LIKE '%''stale''%') THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 175 needs 029 (supersession_proposals) and 063 (the stale proposal status); this schema lacks them',
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. rejudge_supersession_proposal — a pending row is set stale on request
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rejudge_supersession_proposal(
  p_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  r         supersession_proposals%ROWTYPE;
  v_seen    text;
  v_seen_at timestamptz;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'rejudge_supersession_proposal: the proposal''s id is required',
      ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The locks in review_supersession_proposal's order (036): the supersession
  -- advisory lock first, then the row. A reviewer's decision, a rebuild and
  -- the pass's settle take the advisory lock before they move a proposal.
  -- The pass's replacement of a stale row takes the row alone (063's
  -- record_supersession_proposal), so the row's own lock is what holds this
  -- call until a replacement has committed: read without it, a row being
  -- replaced reads stale, and the answer would be that the request stands
  -- for a proposal that is pending a moment later.
  --
  -- The judgement as the request finds it, its status and its time, read
  -- before either lock, to tell a row judged again while this call waited
  -- (below).
  SELECT status, judged_at INTO v_seen, v_seen_at FROM supersession_proposals WHERE id = p_id;
  PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));

  SELECT * INTO r FROM supersession_proposals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'id', p_id);
  END IF;
  IF r.status = 'stale' THEN
    RETURN jsonb_build_object('ok', true, 'action', 'stands', 'id', p_id, 'was', r.status, 'newer_id', r.newer_id);
  END IF;
  -- ob1:a-rejudge-asks-and-decides-nothing — a CONTRACT SENTINEL (the 014
  -- convention), read by db/test-schema.ts. Only a pending row is set stale.
  -- An accepted row carries a pointer on a thought and a rejected one holds
  -- its pair on purpose: each is undone by a decision, which records who
  -- made it, and never by a request. The pass's own rejection is left too:
  -- a text move under it reopens it (067).
  IF r.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_PENDING', 'id', p_id, 'status', r.status);
  END IF;

  -- ob1:a-rejudge-is-of-the-row-as-asked — a CONTRACT SENTINEL (the 014
  -- convention), read by db/test-schema.ts. A row that was stale when the
  -- request was made and is pending under the locks was replaced by the
  -- pass while this call waited on the row: its pair has just been judged
  -- again, which is what a request asks. Set stale now, that judgement
  -- would be thrown away unread and the pair judged a third time (review
  -- pass 4 of SMD-4446 PR 4: it was). So too a row found pending that a
  -- rebuild set stale and the pass replaced while this call waited on
  -- the advisory lock, which a replacement does not take: pending both
  -- times, and another judgement (review pass 5). Told by the row's
  -- judged_at, which every judgement moves and nothing else does: the
  -- status found first says nothing more (asked beside the time, it
  -- changed no answer).
  IF v_seen_at IS DISTINCT FROM r.judged_at THEN
    RETURN jsonb_build_object('ok', true, 'action', 'judged', 'id', p_id, 'was', v_seen, 'newer_id', r.newer_id);
  END IF;

  -- The status alone: the verdict, the reason, the judge key and both
  -- fingerprints stay as judged until the pass replaces or settles the row,
  -- and reviewed_at is NULL already (063's unreviewed CHECK reads pending
  -- and stale alike). No path writes a note on a pending row; one put there
  -- by hand is left too, where a rebuild clears it.
  UPDATE supersession_proposals SET status = 'stale' WHERE id = p_id;
  RETURN jsonb_build_object('ok', true, 'action', 'requested', 'id', p_id, 'was', r.status, 'newer_id', r.newer_id);
END;
$$;

COMMENT ON FUNCTION rejudge_supersession_proposal(uuid) IS
  'Asks for a pending supersession proposal''s pair to be judged again (175, SMD-4446): sets the row stale, so the next consolidation pass, whatever key wrote the row, judges the pair at the texts as they stand and replaces the row (a conflict found again at the floor: 063) or settles it (rejected with the pass''s note: 067); a decide-mode pass of version 6 records the pair''s settled parts first (151). For a pending proposal a pass that judges otherwise should see: a pair that holds a proposal that is not stale is never a candidate. Two answers write nothing and are values, each {ok: false, error, id}: NOT_FOUND (no such proposal, or a thought of its pair is gone and took it); NOT_PENDING, with status (accepted or rejected: a decision stands, and is undone by a decision). Otherwise {ok: true, action, id, was, newer_id}: action requested (was pending, now stale), stands (already stale: nothing written) or judged (pending under the locks and not the judgement the request found, by its judged_at: the pass judged the pair again while the call waited, and nothing is written); newer_id is the thought the pass pools for it. Only the status moves: the verdict, reason, judge key and fingerprints stay as judged, the lineage row is left alone, and no work is queued (the pass pools a stale row''s newer thought itself). Who asked is not recorded. Raises (invalid_parameter_value) on a NULL id. Takes the supersession advisory lock, then the row, as review_supersession_proposal does; the lock is held to the end of the caller''s transaction, so call it as a statement of its own, as db/consolidate.ts does (its read of the pair''s candidacy comes first: reads that write nothing and take no lock; the function itself asks nothing of the pair). Above READ COMMITTED a row moved since the transaction''s snapshot raises a serialization failure at the row''s lock. Writes no thought. Migration 175 / SMD-4446.';

-- ---------------------------------------------------------------------------
-- 2. The status column's comment, which names one way to stale
-- ---------------------------------------------------------------------------
-- 067's comment says a row is stale where rebuild_derived found a text moved.
-- It gains one sentence, in place, unless it names this function already: a
-- re-apply changes nothing, and a comment a later file has rewritten without
-- the name gains the sentence at a re-apply. (067 applied by hand over this
-- file writes its own comment back.)
DO $$
DECLARE
  v_status text := col_description('supersession_proposals'::regclass,
                     (SELECT attnum::int FROM pg_attribute WHERE attrelid = 'supersession_proposals'::regclass AND attname = 'status'));
BEGIN
  IF v_status IS NOT NULL AND position('rejudge_supersession_proposal' IN v_status) = 0 THEN
    EXECUTE format('COMMENT ON COLUMN supersession_proposals.status IS %L', v_status
      || ' A pending row is also set stale on request, whether or not its texts have moved, for the next pass to judge its pair again (rejudge_supersession_proposal, migration 175).');
  END IF;
END $$;
