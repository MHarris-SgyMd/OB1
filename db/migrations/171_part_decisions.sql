-- =============================================================================
-- Migration 171: what a settled part's decision proves and records —
--                review_settled_part asks an actor, reads the decision its
--                caller read and not its status alone, and an accept records
--                whether it was forced and each text's fingerprint when it
--                was made (SMD-4446 PR 3b-1)
-- =============================================================================
--
-- WHY
--   151 made the reviewer's decision on a settled part, review_settled_part,
--   and left three questions for the cut that first lets a reviewer reach
--   it. The maintainer answered them on 2026-12-13, before any part was
--   decided on a brain:
--   1. "Should a decision require an actor?" Yes, in SQL too. 151's decision
--      asked none: made with no envelope it was made, and named no reviewer.
--   2. "What should a decision prove it read?" More than the status. 151's
--      p_was is the status alone: a rejection read, then an accept and a
--      second rejection by others, and the first reader's accept still
--      landed (10 of 10, 151's review pass 4), since the row was rejected
--      again when it arrived.
--   3. "What should it record?" Whether an accept was forced, and each
--      text's fingerprint when it was made. 151's forced accept is recorded
--      as any accept is: the row says neither that it was forced nor at
--      which texts.
--   (A fourth, whether the key that recorded a part may decide it, was
--   answered "any write key may, as a proposal's": nothing here bars one.)
--   Changing what a decision records is cheap before the first is made and
--   costly after, so this file comes before any surface that decides a part.
--
-- WHAT
--   1. Three columns on settled_parts, written by an accept and cleared by a
--      reject: accepted_forced (the accept waived a moved text),
--      accepted_older_fingerprint and accepted_newer_fingerprint (016's
--      fingerprint of each thought's text as the accept read it). They are
--      set together or not at all, and only on an accepted row
--      (settled_parts_accept_record). A row accepted before this file keeps
--      them NULL: what that accept read was not recorded, and is not made up.
--      A status moved off `accepted` by hand clears them too
--      (settled_parts_clear_accept_record): 151 lets a role holding UPDATE
--      move a part's status, its stamp clearing the reviewer's columns, and
--      the CHECK alone would refuse that move (review pass 1: it did).
--   2. review_settled_part takes one more argument, p_was_at, and so is a
--      new form: the six-argument form is dropped and its grants carried
--      (166's helpers). Against 151's body:
--      - An actor is required. A decision whose p_actor is not an object
--        that names its reviewer (a `name` that is a JSON string and shows
--        something, or a well-formed `agent_id`) is refused, ACTOR_REQUIRED,
--        before anything is read or locked. A name of white space, control,
--        format or private-use characters alone names nobody, as the listing
--        reads one, and neither does a `name` that is no string (review pass
--        1: a tab, a zero-width space and `{}` each passed, and were
--        stamped). The class is written out, since a Postgres pattern has no
--        Unicode categories: it holds each such character assigned in
--        Unicode 15, and of the code points not assigned U+2065 alone,
--        inside a run of format characters; the listing reads every one of
--        those as nothing (review pass 2: the private-use characters and
--        the format characters outside the zero-width runs were not in it,
--        and U+1680 only where the database's ctype calls it a space; review
--        pass 3: this said it holds no unassigned code point). A name that
--        names nobody
--        beside a good agent_id is not handed to the stamp, which would
--        write a `name` of {} as the text {} (review pass 2: it was).
--        The session's or the transaction's earlier envelope does not stand
--        in for it: a second decision in one transaction names its own
--        reviewer.
--      - p_was is the decision the caller read. With `accepted` or
--        `rejected` it must come with p_was_at, the row's reviewed_at as the
--        caller read it; with `pending` or `stale` it takes none, since such
--        a row has no decision. The row is compared on both, to the
--        millisecond (a client's Date holds no more): a
--        decision made in between is a STALE_READ whatever status it left,
--        and the refusal gives the row's status and reviewed_at.
--      - So that the time tells two decisions apart, a decision's
--        reviewed_at is now() cut to the millisecond, or one millisecond
--        after the row's last where that is not later: two decisions made
--        through this function on one row, one after the other, never share
--        a reviewed_at, in one transaction or two. A time written by hand is
--        the hand's to keep apart, and so is one cleared by hand: a status
--        taken back to pending leaves no last time to step past, and a
--        decision in the same millisecond has the cleared one's time (review
--        pass 2). One that is not finite is stepped over, the next decision
--        taking the clock's (review pass 1: after `infinity` every decision
--        was at `infinity`).
--      - An accept records the three columns of item 1. accepted_forced is
--        true only where p_force waived a refusal: an accept given p_force
--        of texts that have not moved is not a forced one.
--      - The reply gains `was_at` and `reviewed_at`, and an accept's gains
--        `forced`.
--      Everything else is 151's: the locks and their order, READ COMMITTED
--      alone, NOT_FOUND, ALREADY_ACCEPTED and ALREADY_REJECTED, EDITED_SINCE
--      unless forced, a reversal allowed, and no thought written.
--   A caller that gives no p_was decides the row as it stands, as before:
--   the proof is asked of a surface, which has a read to prove, and is the
--   surface's to require.
--
-- WHO READS
--   Nothing in the product calls review_settled_part yet: PR 3b-2 gives it
--   to REST and MCP, and PR 3b-3 to the CLI. The suites that seed an
--   accepted part by hand now give it an actor. The listing (163) and the
--   reads on a thought (164, 165) are not touched: the listing already
--   gives a part's status and reviewed_at, which is what a caller passes
--   back, and none of them shows the three new columns. (Showing them needs
--   the listing's row widened, and a function whose result type changes is
--   dropped and made again with its argument list unmoved, which 166's
--   capture reads as the new form already standing: that is a file of its
--   own to get right.)
--
-- SAFETY
--   Three nullable columns and one CHECK added to settled_parts; one function
--   dropped and made again under one more argument, its grants carried. No
--   row is rewritten. A caller of the six-argument form by position still
--   resolves (the new argument is last and has a default). Two of its calls
--   are answered otherwise: one that gave no actor is refused where it was
--   let through, and one that gave a p_was of accepted or rejected raises
--   for want of p_was_at. One trigger and its function added to
--   settled_parts. MINOR under MAINTAINING.md's
--   versioning: a new argument and new columns. test-schema [155],
--   test-upgrade [20dc].
--   Re-applying 151 alone, by hand or in a suite, puts the six-argument form
--   back beside this one, and a call that gives six arguments or fewer is
--   then ambiguous: apply this file after it, as a full `--reapply` does.
--
-- Prerequisites
--   016 (content_fingerprint_of), 151 (settled_parts and the decision this
--   file changes) and 166 (the two helpers that carry a function's grants
--   across a change of its arguments). Applied by `bun db/migrate.ts`.
--   Re-applied, the columns are kept, the CHECK and the trigger are made
--   again as they were (the CHECK's scan of the table under its lock with
--   them), and the functions replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY ord) INTO v_missing FROM (
    SELECT p.name, p.ord FROM (VALUES
        (1, 'content_fingerprint_of(text)', to_regprocedure('content_fingerprint_of(text)') IS NULL),
        -- 166's two helpers, by name alone: check 64 reads either name before a
        -- parenthesis as a call of it, in a string too.
        (2, 'ob1_capture_function_acl', to_regproc('ob1_capture_function_acl') IS NULL),
        (3, 'ob1_replay_function_acl', to_regproc('ob1_replay_function_acl') IS NULL),
        (4, 'settled_parts', to_regclass('settled_parts') IS NULL)
      ) AS p(ord, name, missing)
     WHERE p.missing
    UNION ALL
    SELECT c.tbl || '.' || c.col, 10 + c.ord
      FROM (VALUES
        (1, 'settled_parts', 'status'), (2, 'settled_parts', 'reviewed_at'), (3, 'settled_parts', 'review_note'),
        (4, 'settled_parts', 'older_fingerprint'), (5, 'settled_parts', 'newer_fingerprint'), (6, 'thoughts', 'content')
      ) AS c(ord, tbl, col)
     WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns i
                        WHERE i.table_schema = current_schema() AND i.table_name = c.tbl AND i.column_name = c.col)
  ) m;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 171 needs 016, 151 and 166; this schema lacks ' || v_missing,
      -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
END
$qc$;

-- ---------------------------------------------------------------------------
-- 1. What an accept records
-- ---------------------------------------------------------------------------
ALTER TABLE settled_parts
  ADD COLUMN IF NOT EXISTS accepted_forced            boolean,
  ADD COLUMN IF NOT EXISTS accepted_older_fingerprint text,
  ADD COLUMN IF NOT EXISTS accepted_newer_fingerprint text;

-- The three together or none, and only on an accepted row. An accepted row
-- may hold none: one accepted under 151, whose accept recorded nothing.
ALTER TABLE settled_parts DROP CONSTRAINT IF EXISTS settled_parts_accept_record;
ALTER TABLE settled_parts ADD CONSTRAINT settled_parts_accept_record CHECK (
      (accepted_forced IS NULL) = (accepted_older_fingerprint IS NULL)
  AND (accepted_forced IS NULL) = (accepted_newer_fingerprint IS NULL)
  AND (accepted_forced IS NULL OR status = 'accepted')
  AND (accepted_forced IS NULL OR (accepted_older_fingerprint <> '' AND accepted_newer_fingerprint <> '')));

COMMENT ON COLUMN settled_parts.accepted_forced IS
  'Whether the accept that stands waived a moved text (p_force, with either text edited since the part was judged): written by review_settled_part''s accept with the two fingerprints beside it, cleared by its reject and by any move of the status off accepted (settled_parts_clear_accept_record). NULL on a row that is not accepted, and on one accepted before migration 171, whose accept recorded nothing. Migration 171 / SMD-4446.';
COMMENT ON COLUMN settled_parts.accepted_older_fingerprint IS
  '016''s fingerprint of the older thought''s text as the accept that stands read it: the row''s older_fingerprint where the text had not moved since the part was judged, another where the accept was forced over an edit of it. Set and cleared with accepted_forced. Migration 171 / SMD-4446.';
COMMENT ON COLUMN settled_parts.accepted_newer_fingerprint IS
  '016''s fingerprint of the newer thought''s text as the accept that stands read it. Set and cleared with accepted_forced. Migration 171 / SMD-4446.';

-- A status moved off `accepted` takes the accept's record with it. The
-- function's reject clears the three itself; this is for a move by hand,
-- which 151 allows a role holding UPDATE (its stamp clears the reviewer's
-- columns when reviewed_at is set NULL). Without it the CHECK above refuses
-- `UPDATE settled_parts SET status = 'pending', reviewed_at = NULL` on a row
-- this file's accept wrote. It fires on a statement that names status, so a
-- write of the three columns alone still meets the CHECK.
CREATE OR REPLACE FUNCTION ob1_clear_part_accept_record()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'accepted' THEN
    NEW.accepted_forced := NULL;
    NEW.accepted_older_fingerprint := NULL;
    NEW.accepted_newer_fingerprint := NULL;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION ob1_clear_part_accept_record() IS
  'BEFORE UPDATE OF status on settled_parts (settled_parts_clear_accept_record, 171): a row whose status is no longer accepted holds none of what an accept recorded (accepted_forced and the two accepted fingerprints), whoever moved it. review_settled_part''s reject clears them itself; this holds a status moved by hand, which 151 allows, inside settled_parts_accept_record. Migration 171 / SMD-4446.';

DROP TRIGGER IF EXISTS settled_parts_clear_accept_record ON settled_parts;
CREATE TRIGGER settled_parts_clear_accept_record
  BEFORE UPDATE OF status ON settled_parts
  FOR EACH ROW EXECUTE FUNCTION ob1_clear_part_accept_record();

-- ---------------------------------------------------------------------------
-- 2. review_settled_part — the reviewer's decision, under one more argument
-- ---------------------------------------------------------------------------
-- The grants of the form that stands, read before it is dropped (166).
SELECT set_config('ob1.acl_review_settled_part', ob1_capture_function_acl(171, 'review_settled_part',
         ARRAY['uuid, text, text, jsonb, boolean, text, timestamp with time zone',
               'uuid, text, text, jsonb, boolean, text']), false);

DROP FUNCTION IF EXISTS review_settled_part(uuid, text, text, jsonb, boolean, text);

CREATE OR REPLACE FUNCTION review_settled_part(
  p_id                 uuid,
  p_decision           text,
  p_note               text        DEFAULT NULL,
  p_actor              jsonb       DEFAULT NULL,
  p_force              boolean     DEFAULT false,
  -- The decision the caller read: the row's status and, for a decided row,
  -- its reviewed_at. Given, a decision on a row that is no longer as read is
  -- refused.
  p_was                text        DEFAULT NULL,
  p_was_at             timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  r            settled_parts%ROWTYPE;
  v_old_edited boolean;
  v_new_edited boolean;
  v_old_fp     text;
  v_new_fp     text;
  v_forced     boolean;
  v_at         timestamptz;
  v_named      boolean;
BEGIN
  -- The decision is not echoed: see record_settled_part.
  IF p_decision IS NULL OR p_decision NOT IN ('accept', 'reject') THEN
    RAISE EXCEPTION USING
      MESSAGE = 'review_settled_part: p_decision must be accept or reject',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_was IS NOT NULL AND p_was NOT IN ('pending', 'accepted', 'rejected', 'stale') THEN
    RAISE EXCEPTION USING
      MESSAGE = 'review_settled_part: p_was must be a status a part can have: pending, accepted, rejected or stale',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- p_was_at is the time of the decision p_was names. A decided status comes
  -- with it, and a pending or stale row has no decision to have read. The
  -- time is not echoed, as the status is not.
  IF p_was_at IS NOT NULL AND (p_was IS NULL OR p_was IN ('pending', 'stale')) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'review_settled_part: p_was_at goes with a p_was of accepted or rejected: it is the reviewed_at of the decision the caller read',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_was IN ('accepted', 'rejected') AND p_was_at IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'review_settled_part: a p_was of accepted or rejected needs p_was_at, the reviewed_at of the decision the caller read',
      ERRCODE = 'invalid_parameter_value';
  END IF;
  -- READ COMMITTED alone, checked before anything is read (068's rule). An
  -- accept reads the two texts after it has the lock; above READ COMMITTED
  -- it would read them as the transaction first saw them, and accept a part
  -- whose text an edit moved while it waited.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      MESSAGE = format('review_settled_part must run under READ COMMITTED; this transaction is %s', upper(current_setting('transaction_isolation'))),
      HINT = 'Under REPEATABLE READ or SERIALIZABLE its read of the two texts would predate its lock. BEGIN ISOLATION LEVEL READ COMMITTED; then call it.',
      ERRCODE = 'feature_not_supported';
  END IF;
  -- ob1:a-decision-names-its-reviewer — a CONTRACT SENTINEL (the 014
  -- convention), read by db/test-schema.ts. The envelope must be one the
  -- stamp (114's trigger function) names a reviewer from, and a reader
  -- then sees: an object with a name that is a string and shows something,
  -- or a well-formed agent_id. White space, controls, format and
  -- private-use characters show nothing (the server's listing reads such a
  -- name as no reviewer); a name that is no JSON string would be stamped as
  -- its JSON text. The class is written out: each such character assigned in
  -- Unicode 15, U+1680 by name since a pattern's white space follows the
  -- database's ctype, and of the code points not assigned U+2065 alone. Refused before
  -- any row is read or locked. The envelope a session or an earlier
  -- statement of this transaction set does not stand in for it.
  v_named := COALESCE(p_actor IS NOT NULL AND jsonb_typeof(p_actor) = 'object'
       AND jsonb_typeof(p_actor->'name') IS NOT DISTINCT FROM 'string'
       AND regexp_replace(p_actor->>'name', '[\s\u0001-\u001F\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uE000-\uF8FF\uFEFF\uFFF9-\uFFFB\U000110BD\U000110CD\U00013430-\U0001343F\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0001\U000E0020-\U000E007F\U000F0000-\U000FFFFD\U00100000-\U0010FFFD]', '', 'g') <> '', false);
  IF p_actor IS NULL OR jsonb_typeof(p_actor) <> 'object'
     OR (NOT v_named
         AND COALESCE(p_actor->>'agent_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ACTOR_REQUIRED', 'id', p_id);
  END IF;
  -- The envelope the stamp reads. A name that names nobody, here beside a
  -- good agent_id, is left out of it: the stamp writes a name as its text.
  PERFORM set_config('ob1.actor', (CASE WHEN v_named THEN p_actor ELSE p_actor - 'name' END)::text, true);

  -- The locks in review_supersession_proposal's order (036): the
  -- supersession advisory lock first, then the row. rebuild_derived takes the
  -- same lock before it moves a part, delete_thought before the cascade
  -- that takes one, and record_settled_part before it reads the two texts.
  -- This function takes no thought's row, where 036's review locks the one
  -- it writes: a part's decision writes none. It reads the two texts
  -- unlocked, after its own locks, as 036's review reads the thought it
  -- does not write.
  PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));

  SELECT * INTO r FROM settled_parts WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'id', p_id);
  END IF;

  -- ob1:a-decision-is-on-the-row-as-read — a CONTRACT SENTINEL (the 014
  -- convention), read by db/test-schema.ts. The id names one judgement: a
  -- row a later judgement replaced is gone, that judgement another row
  -- (record_settled_part), so the words here are the words the caller
  -- read, or the id found nothing above. What
  -- can have changed under a reader is the decision: a second reviewer may
  -- have decided, a rebuild may have set the row stale. A caller that gives
  -- the decision it read, its status and for a decided row its reviewed_at,
  -- is refused when the row's is another, and told the row's. Under 151 the
  -- status was all it compared: a rejection read, then an accept and a
  -- second rejection by others, and the first caller's accept landed on the
  -- second (10 of 10: 151's review pass 4). Two decisions made one after
  -- the other never share a reviewed_at (v_at, below), so the time tells
  -- them apart. It is
  -- compared to the millisecond, which is what a client holds that read
  -- the time into a Date; a row decided under 151 keeps its microseconds.
  IF p_was IS NOT NULL AND (r.status <> p_was
       OR date_trunc('milliseconds', r.reviewed_at) IS DISTINCT FROM date_trunc('milliseconds', p_was_at)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'STALE_READ', 'id', p_id, 'status', r.status, 'reviewed_at', r.reviewed_at);
  END IF;

  -- A decision's time: now() to the millisecond, or one millisecond after the
  -- row's last decision where that is not later. now() is the transaction's
  -- start, so two decisions in one transaction, or in two that began in one
  -- millisecond, would otherwise share it, and p_was_at could not tell the
  -- second from the first.
  v_at := date_trunc('milliseconds', now());
  -- A last time that is not finite (`infinity`, written by hand) has no
  -- millisecond after it: the decision takes the clock's.
  IF r.reviewed_at IS NOT NULL AND isfinite(r.reviewed_at) AND v_at <= r.reviewed_at THEN
    v_at := date_trunc('milliseconds', r.reviewed_at) + interval '1 millisecond';
  END IF;

  -- A decision that repeats the row's status decides nothing, and is said so
  -- rather than restamped with a second reviewer and time. The other way
  -- round is a reversal, which a reviewer may make: the row keeps the last
  -- decision alone, and `was` says the status it replaced.
  IF p_decision = 'reject' THEN
    IF r.status = 'rejected' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'ALREADY_REJECTED', 'id', p_id);
    END IF;
    -- The row keeps the last decision alone: a reject of an accepted row
    -- clears what that accept recorded.
    UPDATE settled_parts
       SET status = 'rejected', reviewed_at = v_at, review_note = p_note,
           accepted_forced = NULL, accepted_older_fingerprint = NULL, accepted_newer_fingerprint = NULL
     WHERE id = p_id;
    RETURN jsonb_build_object('ok', true, 'id', p_id, 'status', 'rejected', 'was', r.status, 'was_at', r.reviewed_at, 'reviewed_at', v_at);
  END IF;

  -- accept
  IF r.status = 'accepted' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ALREADY_ACCEPTED', 'id', p_id);
  END IF;
  -- The part quotes the texts as judged. Either edited since is refused
  -- unless the reviewer, shown both texts, says p_force (036's rule).
  SELECT content_fingerprint_of(content), r.older_fingerprint IS DISTINCT FROM content_fingerprint_of(content)
    INTO v_old_fp, v_old_edited FROM thoughts WHERE id = r.older_id;
  SELECT content_fingerprint_of(content), r.newer_fingerprint IS DISTINCT FROM content_fingerprint_of(content)
    INTO v_new_fp, v_new_edited FROM thoughts WHERE id = r.newer_id;
  IF NOT COALESCE(p_force, false) AND (COALESCE(v_old_edited, false) OR COALESCE(v_new_edited, false)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'EDITED_SINCE', 'id', p_id,
                              'older_edited', COALESCE(v_old_edited, false), 'newer_edited', COALESCE(v_new_edited, false));
  END IF;
  -- ob1:a-part-never-writes-supersedes — a CONTRACT SENTINEL (the 014
  -- convention), read by db/test-schema.ts: the acceptance is this one
  -- UPDATE of the part's own row. No thought is written, so no pointer is
  -- set and nothing is demoted (docs/subject-anchored-claims.md, row 8).
  -- What the accept read goes on the row with it (171): each text's
  -- fingerprint now, and whether p_force waived a refusal. An accept given
  -- p_force of texts that have not moved waived nothing, and is not forced.
  v_forced := COALESCE(p_force, false) AND (COALESCE(v_old_edited, false) OR COALESCE(v_new_edited, false));
  UPDATE settled_parts
     SET status = 'accepted', reviewed_at = v_at, review_note = p_note,
         accepted_forced = v_forced, accepted_older_fingerprint = v_old_fp, accepted_newer_fingerprint = v_new_fp
   WHERE id = p_id;
  RETURN jsonb_build_object('ok', true, 'id', p_id, 'status', 'accepted', 'was', r.status, 'was_at', r.reviewed_at, 'reviewed_at', v_at, 'forced', v_forced);
END;
$$;

SELECT ob1_replay_function_acl('review_settled_part(uuid, text, text, jsonb, boolean, text, timestamp with time zone)'::regprocedure,
         current_setting('ob1.acl_review_settled_part', true));

COMMENT ON FUNCTION review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz) IS
  'The reviewer''s decision on one settled part (151, as 171 leaves it; SMD-4446): accept or reject, with a note. Refuses, as values, each {ok: false, error, id}: ACTOR_REQUIRED, before anything is read, when p_actor is not an object that names a reviewer a reader will see (a name that is a JSON string and shows something, not white space, control, format or private-use characters alone; or a well-formed agent_id; a name that names nobody beside an agent_id is not stamped), whatever envelope the session or the transaction already holds; NOT_FOUND, which is also the answer for the id of a part a later judgement has replaced (a row is one judgement: record_settled_part deletes an undecided row that is no longer a judgement of the texts as they stand, and records another); STALE_READ, with the row''s status and reviewed_at, when p_was is given and the row is no longer the decision the caller read: another status, or for a decided row another reviewed_at, compared to the millisecond (a second reviewer decided, or a rebuild set it stale, since the caller read it; a decision made in between is seen whatever status it left); ALREADY_ACCEPTED and ALREADY_REJECTED, for a decision that repeats the row''s status; EDITED_SINCE, with older_edited and newer_edited, for an accept when either text has moved since it was judged, unless p_force. A reject reads no text. A reviewer may reverse a decision, and may decide a stale row as one may a stale proposal: reject it, or accept it, which a moved text refuses unless p_force. The row keeps the last decision alone, its note or none with it. An accept records what it read: accepted_forced, true only where p_force waived a moved text, and each text''s fingerprint as it stood (accepted_older_fingerprint, accepted_newer_fingerprint); a reject clears the three. A decision''s reviewed_at is now() to the millisecond, or one millisecond after the row''s last where that is not later (a last time that is not finite is stepped over), so two decisions made through this function on one row, one after the other, never share one (a time cleared by hand is no last time). p_was with accepted or rejected needs p_was_at, the reviewed_at the caller read; with pending or stale it takes none. A decision that gives no p_was is made on the row as it stands. An acceptance updates the part''s own row and writes no thought: no supersedes pointer is set and nothing is demoted. p_actor is set on ob1.actor, from which settled_parts_stamp_reviewer stamps who decided. Raises (invalid_parameter_value) on a decision that is neither, a p_was that is no status, a p_was_at with no decided p_was or a decided p_was with no p_was_at, without echoing any of them, and (feature_not_supported) above READ COMMITTED, where an accept that waited would read the texts as they were. Takes the supersession advisory lock, then the row, as review_supersession_proposal does. Returns {ok, id, status, was, was_at, reviewed_at}, an accept with forced. Migration 171 / SMD-4446.';
