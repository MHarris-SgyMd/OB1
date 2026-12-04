-- =============================================================================
-- Migration 161: a stamp's writer folds the case of the piece a claim waits
--                behind, and its NOT_OPERATOR answer carries the key's kind
--                (SMD-4716)
-- =============================================================================
--
-- WHY
--   set_work_claim_waiting (158) is the one writer of a work claim's stamps.
--   Two points in it were loose.
--   * It writes no stamp that says what the last one said. For the piece a
--     claim waits behind, it compared the two spellings exactly, while the
--     check beside it, that a claim does not wait behind its own piece, folds
--     case, as a claim's own piece is compared everywhere (115's piece_key).
--     So the same `maintainer` stamp sent with the piece as `pr 1` and then as
--     `PR 1` wrote a second row, and the claim's wait read as begun again.
--   * Its NOT_OPERATOR answer said the caller's kind in its message alone.
--     140's and 145's NOT_OPERATOR answers carry `kind` as a field, and the
--     server read this one off the end of the message, a sentence that begins
--     with a key's name.
--
-- WHAT
--   set_work_claim_waiting redefined, its signature unchanged, carrying 158's
--   body with two changes, each marked SMD-4716 below.
--   1. The `unchanged` check compares the piece waited behind case-folded:
--      lower(...) IS NOT DISTINCT FROM lower(...). The stored behind_piece is
--      not folded: a row keeps the spelling of the stamp that was written, so
--      the first spelling stands until a stamp that says something new.
--   2. The NOT_OPERATOR answer gains `kind`: what the registry classifies the
--      key by its agent id (`agent`, `ingested`), NULL where the call names no
--      agent id or the registry holds no kind for it. It is 140's expression,
--      and a name lends no kind (SMD-2608's rule). The message is as 158 worded
--      it. No other answer has the field.
--   The function's comment says both. Every other answer and raise is 158's.
--
-- 158'S HEADER, CORRECTED
--   158's header says twice that a session's hook stamps "at each turn" (under
--   "A PARK STANDS OVER THE HOLDER'S STAMPS", and where it says why a stale
--   `work` stamp yields after a day). That is not what the hook does, by the
--   maintainer's decision of 2026-12-01: from 1.13.0 on, the session hook
--   stamps `work` at each prompt, never at a turn's end, and only in a
--   worktree that holds one live claim. 158's rules stand as written: a park
--   still stands over the holder's stamps, and a `work` stamp is still read
--   over after 24 hours under a week's lease.
--
-- WHO READS
--   No grant changes: no table, column or function is added.
--
-- SAFETY
--   One function redefined with its signature unchanged; no table touched and
--   no row written or rewritten. The stamps standing are kept as they are, two
--   rows that differ only in the case of a piece included. A server from
--   before this file reads the kind off the message, which is unchanged, so it
--   answers as before; a server from this file on reads the field, and on a
--   brain whose writer is still 158's it reads 158's message. MINOR under
--   MAINTAINING.md's versioning: an answer gains a field. test-schema [146],
--   test-upgrade [20cx].
--
-- Prerequisites
--   046 (ob1_registry_kind), 115 (work_claims and its helpers) and 158
--   (work_claim_waits, its reader and the writer carried here). Applied by
--   `bun db/migrate.ts`. Re-applied: the function is replaced as it was.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_registry_kind(uuid, text)', '046 (ob1_registry_kind)'],
    ARRAY['ob1_work_claim_json(work_claims, timestamp with time zone)', '115 (ob1_work_claim_json)'],
    ARRAY['ob1_work_claim_actor(jsonb, text)', '115 (ob1_work_claim_actor)'],
    ARRAY['ob1_work_claim_is_holder(work_claims, text, uuid, bytea)', '115 (ob1_work_claim_is_holder)'],
    ARRAY['ob1_work_claim_isolation(text)', '115 (ob1_work_claim_isolation)'],
    ARRAY['ob1_work_claim_issue(text)', '115 (ob1_work_claim_issue)'],
    ARRAY['ob1_work_claim_lock(text)', '115 (ob1_work_claim_lock)'],
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_work_claim_token_hash(text)', '115 (ob1_work_claim_token_hash)'],
    ARRAY['ob1_work_claim_waiting(work_claims, timestamp with time zone)', '158 (ob1_work_claim_waiting)'],
    ARRAY['ob1_work_claim_lease_waits(work_claims, timestamp with time zone, timestamp with time zone)', '158 (ob1_work_claim_lease_waits)'],
    ARRAY['set_work_claim_waiting(uuid, text, text, text, text, text, jsonb)', '158 (set_work_claim_waiting)']];
  v_tables text[][] := ARRAY[
    ARRAY['work_claims', '115 (work_claims)'],
    ARRAY['work_claim_waits', '158 (work_claim_waits)']];
  i int;
BEGIN
  FOR i IN 1 .. array_length(v_tables, 1) LOOP
    IF to_regclass(v_tables[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 161 needs %s; this schema lacks it', v_tables[i][2]),
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 161 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- set_work_claim_waiting — 158's body unchanged but for the two lines marked
-- SMD-4716 below: the case fold in the `unchanged` check, and NOT_OPERATOR's
-- kind. Every other check, answer and raise stands as 158 left it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_work_claim_waiting(
  p_claim        uuid,
  p_state        text,
  p_token        text  DEFAULT NULL,
  p_behind_issue text  DEFAULT NULL,
  p_behind_piece text  DEFAULT NULL,
  p_note         text  DEFAULT NULL,
  p_actor        jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_state  text  := lower(btrim(COALESCE(p_state, '')));
  v_hash   bytea := ob1_work_claim_token_hash(p_token);
  v_note   text  := ob1_work_claim_text(p_note, 500, 'a note');
  v_bpiece text  := ob1_work_claim_text(p_behind_piece, 100, 'a piece');
  v_bissue text  := CASE WHEN p_behind_issue IS NOT NULL THEN ob1_work_claim_issue(p_behind_issue) END;
  v_ops    boolean;
  v_who    record;
  v_issue  text;
  v_now    timestamptz;
  v_row    work_claims;
  v_last   work_claim_waits;
BEGIN
  IF v_state NOT IN ('work', 'maintainer', 'parked', 'lifted') THEN
    RAISE EXCEPTION USING
      MESSAGE = format('not a state: %L (work or maintainer, the holder''s; parked or lifted, the operator''s)', left(COALESCE(p_state, ''), 80)),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  v_ops := v_state IN ('parked', 'lifted');
  IF p_behind_piece IS NOT NULL AND v_bpiece IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'a piece to wait behind was given but is blank once cleaned; pass NULL for a whole ticket', ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (v_bissue IS NOT NULL OR v_bpiece IS NOT NULL) AND v_state <> 'maintainer' THEN
    RAISE EXCEPTION USING
      MESSAGE = format('only a claim waiting on the maintainer waits behind other work; the state given is %s', v_state),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM ob1_work_claim_isolation('set_work_claim_waiting');
  SELECT * INTO v_who FROM ob1_work_claim_actor(p_actor, 'set_work_claim_waiting');
  SELECT issue INTO v_issue FROM work_claims WHERE id = p_claim;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_NOT_FOUND', 'message', format('no claim %s', COALESCE(p_claim::text, '(none given)')),
                              'claim', NULL, 'waiting', NULL, 'held_by', '[]'::jsonb, 'token', NULL);
  END IF;
  PERFORM ob1_work_claim_lock(v_issue);
  v_now := clock_timestamp();
  SELECT * INTO v_row FROM work_claims WHERE id = p_claim;

  IF v_row.released_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_RELEASED',
      'message', format('claim %s ended at %s; an ended claim takes no stamp', p_claim,
                        to_char(v_row.released_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI"Z"')),
      'claim', ob1_work_claim_json(v_row, v_now), 'waiting', ob1_work_claim_waiting(v_row, v_now), 'held_by', '[]'::jsonb, 'token', NULL);
  END IF;
  IF v_ops THEN
    -- The operator's kind by its agent id alone: a name is anyone's to write
    -- in an envelope, so it lends no kind (SMD-2608's rule, 115's forced
    -- release).
    IF v_who.agent_id IS NULL OR ob1_registry_kind(v_who.agent_id, NULL) IS DISTINCT FROM 'operator' THEN
      -- `kind` (SMD-4716), as 140's and 145's NOT_OPERATOR carry it: what the registry classifies the key by its
      -- agent id, NULL where it has none or is unclassified. The message is 158's.
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_OPERATOR',
        'kind', CASE WHEN v_who.agent_id IS NULL THEN NULL ELSE ob1_registry_kind(v_who.agent_id, NULL) END,
        'message', format('only an operator key, named by its agent id, parks a claim or lifts a park; %s is %s', v_who.name,
                          CASE WHEN v_who.agent_id IS NULL THEN 'named by its name alone' ELSE COALESCE(ob1_registry_kind(v_who.agent_id, NULL), 'unclassified') END),
        'claim', ob1_work_claim_json(v_row, v_now), 'waiting', ob1_work_claim_waiting(v_row, v_now), 'held_by', '[]'::jsonb, 'token', NULL);
    END IF;
  ELSIF NOT ob1_work_claim_is_holder(v_row, v_who.name, v_who.agent_id, v_hash) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_NOT_YOURS',
      'message', format('claim %s is held by %s, not by this key with this token; only its holder says it is in work or waiting', p_claim, v_row.holder_name),
      'claim', ob1_work_claim_json(v_row, v_now), 'waiting', ob1_work_claim_waiting(v_row, v_now), 'held_by', '[]'::jsonb, 'token', NULL);
  END IF;

  -- What the claim waits behind is read against the claim only now, for its
  -- holder: a caller the refusals above turn away is answered, never raised
  -- at, and learns nothing of the claim from a raise (review pass 1).
  -- A piece alone is a piece of the claim's own ticket.
  IF v_bpiece IS NOT NULL AND v_bissue IS NULL THEN
    v_bissue := v_row.issue;
  END IF;
  -- On one ticket, a whole-ticket claim and any piece are one work (115): the
  -- claim and what it waits behind are two different pieces, or it waits
  -- behind itself.
  IF v_bissue = v_row.issue AND (v_bpiece IS NULL OR v_row.piece_key = '' OR lower(v_bpiece) = v_row.piece_key) THEN
    RAISE EXCEPTION USING
      MESSAGE = format('a claim cannot wait behind its own work: on %s, name another piece than its own (a whole ticket and its pieces are one work)', v_row.issue),
      ERRCODE = 'invalid_parameter_value';
  END IF;

  -- What the caller's kind of stamp says already. A stamp that would say the
  -- same again is not written; neither is a lift with no park standing. A
  -- work stamp the lease is read over says something new: it is written.
  SELECT * INTO v_last FROM work_claim_waits w
   WHERE w.claim_id = p_claim AND (w.state IN ('parked', 'lifted')) = v_ops
   ORDER BY w.id DESC LIMIT 1;
  IF (v_last.id IS NULL AND v_state = 'lifted')
     OR (v_last.state = v_state
         AND NOT (v_state = 'work' AND ob1_work_claim_lease_waits(v_row, v_last.stamped_at, v_now))
         AND (v_state = 'lifted'
              OR (v_last.behind_issue IS NOT DISTINCT FROM v_bissue
                  -- Case-folded (SMD-4716), as a claim's own piece is compared above: `pr 1` and `PR 1` are one piece.
                  -- The row keeps the spelling of the stamp that was written.
                  AND lower(v_last.behind_piece) IS NOT DISTINCT FROM lower(v_bpiece)
                  AND v_last.note IS NOT DISTINCT FROM v_note))) THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'code', NULL, 'message', NULL,
      'claim', ob1_work_claim_json(v_row, v_now), 'waiting', ob1_work_claim_waiting(v_row, v_now), 'held_by', '[]'::jsonb, 'token', NULL);
  END IF;

  INSERT INTO work_claim_waits (claim_id, state, behind_issue, behind_piece, note, stamped_at, stamped_by, stamped_by_agent_id, stamped_by_kind)
  VALUES (p_claim, v_state, v_bissue, v_bpiece, v_note, v_now, v_who.name, v_who.agent_id, v_who.kind);
  RETURN jsonb_build_object('outcome', 'stamped', 'code', NULL, 'message', NULL,
    'claim', ob1_work_claim_json(v_row, v_now), 'waiting', ob1_work_claim_waiting(v_row, v_now), 'held_by', '[]'::jsonb, 'token', NULL);
END;
$$;
COMMENT ON FUNCTION set_work_claim_waiting(uuid, text, text, text, text, text, jsonb) IS
  'Stamps whose move a claim is. work and maintainer are the holder''s (the key p_actor names, and p_token); maintainer may name the work it waits behind (p_behind_issue, p_behind_piece; a piece alone is of the claim''s own ticket). parked and lifted are an operator key''s, named by its agent id, with no token. Returns jsonb {outcome, code, message, claim, waiting, held_by, token}: stamped, unchanged (the caller''s kind of stamp says it already, or a lift with no park standing: nothing written), or refused — CLAIM_NOT_FOUND, CLAIM_RELEASED, CLAIM_NOT_YOURS, NOT_OPERATOR (with kind: what the registry classifies the key by its agent id, NULL where it has none or is unclassified). The piece waited behind is compared case-folded, so the same stamp in another case is unchanged; the row keeps the spelling written. Not a renewal: no lease moves and no renewal is counted. READ COMMITTED only. Migration 158 / SMD-4596; the kind and the case fold, migration 161 / SMD-4716.';
