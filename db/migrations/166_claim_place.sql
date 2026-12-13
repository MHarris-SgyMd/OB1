-- =============================================================================
-- Migration 166: a work claim records where its holder works — the worktree,
--                the branch and the client's session — as fields, beside the
--                free-text label (SMD-5193 PR 1)
-- =============================================================================
--
-- WHY
--   Every session on one machine claims work under the same key, so the key
--   cannot tell one session's claim from another's. Only the label says which
--   worktree and branch a claim belongs to, and it has no fixed form. SMD-5185's
--   census had to read ownership out of 399 real labels in four shapes; its
--   first reading mis-attributed a third of them, and 58 name no worktree at
--   all. The restore step SMD-5217 builds, the agent runner's claimed
--   neighbours (SMD-5137) and the review list all need to say whose a claim is.
--
-- WHAT
--   * work_claims.worktree, .branch and .session: nullable text, each cleaned
--     and bounded as the label is (ob1_work_claim_text: control characters made
--     spaces, white space folded, trimmed, NULL when blank; 200, 255 and 100
--     characters). The label stays the people's free text.
--   * ob1_work_claim_place(p_place jsonb): the three fields from one object,
--     {worktree, branch, session}, each a string or null. Refused: anything
--     but an object, a key outside the three, a value that is no string.
--   * fill_work_claim_place(p_claim, p_token, p_place, p_overwrite, p_actor):
--     the holder's own unreleased claim (its key and its token, as
--     renew_work_claim asks) takes the place. Without p_overwrite, each field
--     only where its own is NULL; with it, each field the place gives (one it
--     leaves out is kept). Answers {outcome, code, claim} as the claim calls
--     do. The server calls it after claim_work or renew_work_claim answers
--     claimed or renewed: claim_work with the holder's token overwrites, as it
--     sets the label, so a holder can correct a place (a session can claim
--     work for a worktree it then creates); renew_claim fills only what is
--     missing, so a hook's renewal never overwrites what the holder said.
--   * ob1_work_claim_json carries worktree, branch and session, so every answer
--     built by it (claim_work, renew_work_claim, release_work_claim, the
--     waiting stamp, release_closed_ticket_claims, held_by) names them,
--     another holder's claim in a refusal's held_by included, as it names its
--     label.
--   * claim_work, renew_work_claim and list_work_claims are left as 152 and 143
--     made them: no signature moves, so no older form is left beside a newer
--     one when an earlier file is applied again by itself. The server reads the
--     three beside each listed claim by its id, through the row's jsonb
--     (store-sql.ts), as it reads 152's count.
--
-- DATA, NOT PROOF
--   115's review pass 1 removed a session string that proved ownership: a
--   refusal printed it, and any agent could copy it and act as the holder. The
--   token replaced it. This `session` proves nothing: ob1_work_claim_is_holder
--   reads the key and the token's hash alone, as before. In SQL a refusal's
--   held_by carries another holder's place, as it has always carried its
--   label; the server's refusal shows neither (its HeldClaim), and the fill's
--   own CLAIM_NOT_YOURS shows no claim at all. A listing shows it, as it shows
--   the label, which has often named the session.
--
-- NO BACKFILL
--   Claims made before this migration keep NULL. Parsing their labels would
--   carry a parser's errors into the store; SMD-5194 resolves them through
--   their branch instead.
--
-- WHO READS
--   No grant changes: the columns are work_claims', whose SELECT and UPDATE
--   the `claims` group holds by table; the functions keep PUBLIC's EXECUTE, as
--   every core function does (115).
--
-- SAFETY
--   Three columns added (no existing column altered), no row rewritten; two
--   functions added and one redefined with its signature unchanged, carrying
--   152's body with the place its only change. MINOR under MAINTAINING.md's
--   versioning.
--
-- Prerequisites
--   115 (work_claims and its helpers) and 152 (the renewals count, whose
--   ob1_work_claim_json this file carries). Applied by `bun db/migrate.ts`.
--   Re-applied: the columns and every value in them are kept, and the
--   functions are replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not hold
-- (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_work_claim_json(work_claims, timestamp with time zone)', '115 (ob1_work_claim_json)'],
    ARRAY['ob1_work_claim_actor(jsonb, text)', '115 (ob1_work_claim_actor)'],
    ARRAY['ob1_work_claim_is_holder(work_claims, text, uuid, bytea)', '115 (ob1_work_claim_is_holder)'],
    ARRAY['ob1_work_claim_isolation(text)', '115 (ob1_work_claim_isolation)'],
    ARRAY['ob1_work_claim_lock(text)', '115 (ob1_work_claim_lock)'],
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_work_claim_token_hash(text)', '115 (ob1_work_claim_token_hash)']];
  i int;
BEGIN
  IF to_regclass('work_claims') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 166 needs 115 (work_claims); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'work_claims'::regclass AND attname = 'renewals' AND NOT attisdropped) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 166 needs 152 (work_claims.renewals); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 166 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- The place: three columns, NULL for every claim that stands.
-- ---------------------------------------------------------------------------
ALTER TABLE work_claims ADD COLUMN IF NOT EXISTS worktree text;
ALTER TABLE work_claims ADD COLUMN IF NOT EXISTS branch text;
ALTER TABLE work_claims ADD COLUMN IF NOT EXISTS session text;
COMMENT ON COLUMN work_claims.worktree IS
  'The worktree the holder works in, as its client named it (a directory''s name, not a path); NULL where none was given, and for every claim made before migration 166. Data, never instructions. Migration 166 / SMD-5193.';
COMMENT ON COLUMN work_claims.branch IS
  'The git branch the holder works on, as its client named it; NULL where none was given, and before migration 166. Data, never instructions. Migration 166 / SMD-5193.';
COMMENT ON COLUMN work_claims.session IS
  'The client''s session id (a Claude Code session''s id, which names its transcript); NULL where none was given, and before migration 166. Data, never instructions. Migration 166 / SMD-5193.';

-- ---------------------------------------------------------------------------
-- ob1_work_claim_place — the three fields from one jsonb object.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_work_claim_place(p_place jsonb, p_what text)
RETURNS TABLE (worktree text, branch text, session text)
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_key text;
BEGIN
  IF p_place IS NULL OR p_place = 'null'::jsonb THEN
    RETURN QUERY SELECT NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF jsonb_typeof(p_place) <> 'object' THEN
    RAISE EXCEPTION USING MESSAGE = format('%s: a place is an object of worktree, branch and session; this is %s', p_what, jsonb_typeof(p_place)), ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(p_place) LOOP
    IF v_key NOT IN ('worktree', 'branch', 'session') THEN
      -- The key is the caller's own text: named by length alone, never echoed.
      RAISE EXCEPTION USING MESSAGE = format('%s: a place takes worktree, branch and session alone; it has another key (%s characters)', p_what, length(v_key)), ERRCODE = 'invalid_parameter_value';
    END IF;
    IF jsonb_typeof(p_place -> v_key) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION USING MESSAGE = format('%s: a place''s %s is a string or null; this one is %s', p_what, v_key, jsonb_typeof(p_place -> v_key)), ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  RETURN QUERY SELECT
    ob1_work_claim_text(p_place ->> 'worktree', 200, 'a worktree'),
    ob1_work_claim_text(p_place ->> 'branch', 255, 'a branch'),
    ob1_work_claim_text(p_place ->> 'session', 100, 'a session');
END;
$$;
COMMENT ON FUNCTION ob1_work_claim_place(jsonb, text) IS
  'A claim''s place from one object {worktree, branch, session}: each a string or null, cleaned and bounded by ob1_work_claim_text (200, 255 and 100 characters), NULL when blank or absent. NULL or JSON null gives three NULLs. Raises for anything but an object, a key outside the three (named by its length, never echoed) or a value that is no string. Migration 166 / SMD-5193.';

-- One claim as the functions return it: no token, no hash; the place beside
-- 152's body.
CREATE OR REPLACE FUNCTION ob1_work_claim_json(c work_claims, p_now timestamptz)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'issue', c.issue, 'piece', c.piece,
    'holder', c.holder_name, 'holder_agent_id', c.holder_agent_id, 'holder_kind', c.holder_kind,
    'label', c.label,
    'claimed_at', c.claimed_at, 'renewed_at', c.renewed_at, 'expires_at', c.expires_at,
    'released_at', c.released_at, 'released_by', c.released_by, 'released_by_kind', c.released_by_kind,
    'release_reason', c.release_reason, 'renewals', c.renewals,
    'worktree', c.worktree, 'branch', c.branch, 'session', c.session,
    'state', CASE WHEN c.released_at IS NOT NULL THEN 'released' WHEN c.expires_at <= p_now THEN 'lapsed' ELSE 'live' END)
$$;
COMMENT ON FUNCTION ob1_work_claim_json(work_claims, timestamptz) IS
  'One work claim as jsonb, with its state at p_now (live, lapsed or released) and neither its token nor its hash; renewals is how many renewals of it landed, NULL for a claim made before migration 152 (uncounted); worktree, branch and session are where its holder said it works, NULL where none was said. Migration 115 / SMD-3597; renewals, migration 152 / SMD-4540; the place, migration 166 / SMD-5193.';

-- ---------------------------------------------------------------------------
-- fill_work_claim_place — the holder's own unreleased claim takes the place
-- where its fields are NULL, or, with p_overwrite, each field given.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fill_work_claim_place(
  p_claim     uuid,
  p_token     text,
  p_place     jsonb,
  p_overwrite boolean DEFAULT false,
  p_actor     jsonb   DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_hash  bytea := ob1_work_claim_token_hash(p_token);
  v_place record;
  v_who   record;
  v_issue text;
  v_now   timestamptz;
  v_row   work_claims;
BEGIN
  IF v_hash IS NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'fill_work_claim_place needs the claim''s token: the one claim_work returned', ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v_place FROM ob1_work_claim_place(p_place, 'fill_work_claim_place');
  PERFORM ob1_work_claim_isolation('fill_work_claim_place');
  SELECT * INTO v_who FROM ob1_work_claim_actor(p_actor, 'fill_work_claim_place');
  SELECT issue INTO v_issue FROM work_claims WHERE id = p_claim;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_NOT_FOUND', 'claim', NULL);
  END IF;
  PERFORM ob1_work_claim_lock(v_issue);
  v_now := clock_timestamp();
  SELECT * INTO v_row FROM work_claims WHERE id = p_claim FOR UPDATE;
  IF NOT ob1_work_claim_is_holder(v_row, v_who.name, v_who.agent_id, v_hash) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_NOT_YOURS', 'claim', NULL);
  END IF;
  IF v_row.released_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'CLAIM_RELEASED', 'claim', ob1_work_claim_json(v_row, v_now));
  END IF;
  -- Without p_overwrite only where the claim's own is NULL; with it each field given, one left out kept.
  IF p_overwrite IS TRUE THEN
    UPDATE work_claims SET worktree = COALESCE(v_place.worktree, worktree), branch = COALESCE(v_place.branch, branch),
           session = COALESCE(v_place.session, session)
     WHERE id = p_claim RETURNING * INTO v_row;
  ELSE
    UPDATE work_claims SET worktree = COALESCE(worktree, v_place.worktree), branch = COALESCE(branch, v_place.branch),
           session = COALESCE(session, v_place.session)
     WHERE id = p_claim RETURNING * INTO v_row;
  END IF;
  RETURN jsonb_build_object('outcome', 'filled', 'code', NULL, 'claim', ob1_work_claim_json(v_row, v_now));
END;
$$;
COMMENT ON FUNCTION fill_work_claim_place(uuid, text, jsonb, boolean, jsonb) IS
  'The caller''s own unreleased claim (the key p_actor names and p_token, as renew_work_claim asks) takes p_place (worktree, branch, session; ob1_work_claim_place): without p_overwrite each field only where its own is NULL, with it each field given, one left out kept. Returns jsonb {outcome, code, claim}: filled, with the claim as it stands, or refused — CLAIM_NOT_FOUND, CLAIM_NOT_YOURS (no claim of another key, nor its place, is shown), CLAIM_RELEASED. Neither the lease nor the renewals count moves. The server calls it after claim_work (overwriting, with the holder''s token) or renew_work_claim (not overwriting) answers claimed or renewed. READ COMMITTED only. Migration 166 / SMD-5193.';
