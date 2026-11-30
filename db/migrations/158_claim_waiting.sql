-- =============================================================================
-- Migration 158: a work claim says whose move it is — in work, waiting on the
--                maintainer, or parked by the maintainer — as stamps kept in a
--                log of their own (SMD-4596 PR 1)
-- =============================================================================
--
-- WHY
--   A claim (115) says who holds a piece of work and until when. It does not
--   say whose move it is. A claim with an open pull request may be in work,
--   waiting on the maintainer, or set aside by the maintainer, and the length
--   of its lease is the only hint. The maintainer's review and merge time is
--   the scarce resource (docs/priority.md, D9), and nothing orders the work
--   that waits on it: on 2026-11-30 ten pull requests were open under live
--   claims. SMD-4596 builds a review list over that work; this file is its
--   store. The operations over REST and MCP, the list, and the clients that
--   stamp follow in the ticket's later pull requests.
--
-- WHAT
--   1. work_claim_waits, one row a stamp, never changed once written.
--      * THE STATE: `work` (its holder is working on it) and `maintainer` (it
--        waits on the maintainer) are the holder's to stamp, with its key and
--        the claim's token, as a renewal needs. `parked` (the maintainer set it
--        aside) and `lifted` (the maintainer ended that) are the operator's,
--        named by its agent id as 115's forced release is, and need no token.
--      * A PARK STANDS OVER THE HOLDER'S STAMPS until the operator lifts it. A
--        session's hook stamps at each turn; were the newest stamp of any kind
--        the state, the next turn would undo a park. So a claim's state is
--        `parked` while its newest operator stamp is one, and otherwise its
--        newest holder stamp's. The holder's stamps under a park are kept, and
--        show again once it is lifted.
--      * BEHIND: a claim waiting on the maintainer may name the work it waits
--        behind — a piece of its own ticket (pull request 896 behind 895), or
--        another ticket, whole or a piece. It is the holder's word, and names
--        work, not a claim: nothing checks that a claim on it exists. A claim
--        cannot wait behind itself, and a whole ticket and its pieces are one
--        work (115), so a claim and what it waits behind on one ticket are two
--        different pieces.
--      * THE NOTE: free text for people, at most 500, cleaned as a label is
--        (ob1_work_claim_text): what is asked of the maintainer, or why it is
--        parked. Shown as data, trusted for nothing.
--      * WHO AND WHEN: stamped_by, its agent id and kind from the call's actor
--        envelope (ob1_work_claim_actor, the key and never the client's word),
--        and stamped_at.
--      * A STAMP THAT CHANGES NOTHING IS NOT WRITTEN. The same state, behind
--        and note as the caller's kind of stamp already says answers
--        `unchanged`, so a client may stamp at every turn and the log holds the
--        changes alone. A lift with no park standing is unchanged too.
--   2. A STAMP IS NOT A RENEWAL. It moves no lease and counts in no renewals
--      (152): a claim does not live longer for saying it waits.
--   3. set_work_claim_waiting(p_claim, p_state, p_token, p_behind_issue,
--      p_behind_piece, p_note, p_actor): the one writer. Returns jsonb
--      {outcome, code, message, claim, waiting, held_by, token}, 115's shape
--      with `waiting` added: `stamped`, `unchanged`, or `refused` —
--      CLAIM_NOT_FOUND, CLAIM_RELEASED (an ended claim takes no stamp),
--      CLAIM_NOT_YOURS (a holder's state from any caller but the holder, key
--      and token), NOT_OPERATOR (an operator's state from a key the registry
--      does not classify operator by its agent id). A refusal is an answer, not
--      an error, as 115's are. A malformed argument raises 22023: a state
--      outside the four, a behind on any state but `maintainer`, a piece blank
--      once cleaned, a malformed token; and, once the caller is known to be
--      the claim's holder, a behind that is the claim's own work. That one is
--      read against the claim, so it comes after the refusals: any other
--      caller is answered CLAIM_NOT_YOURS or CLAIM_RELEASED, not raised at.
--      A lapsed claim not yet released takes a stamp: the stamp revives
--      nothing, and its holder may renew after.
--   4. ob1_work_claim_waiting(c, p_now): a claim's state as every reader is to
--      show it, jsonb {state, source, since, by, by_kind, note, behind, under}.
--      `source` says where the state came from, so no read shows a guess as a
--      stamp:
--      * `stamp`: a stamp says it. `since` is that stamp's time.
--      * `lease`: the claim is live under a lease of a week, which a session
--        sets when its pull request opens (CLAUDE.md, "Claim your work", step
--        5), and it has no holder stamp, or only a `work` stamp more than a
--        day old. Read as `maintainer`. `since` is NULL: each renewal sets the
--        week again, so the claim does not say when the wait began.
--        Why a stale `work` yields: a session that opened its pull request
--        and did not say so would otherwise read "in work" for good, and stay
--        off the review list. Why a day (24 hours, in every time zone): a
--        session at work stamps at each turn, and no turn runs that long. Why
--        the stamp's age and never the lease's: the hook renews a week's lease
--        hourly and the agent at each commit, so "a lease set after the stamp"
--        is true of every claim in work (review pass 2). A `work` stamp the
--        lease is read over is written again, never `unchanged`. A
--        `maintainer` stamp is never read over.
--      * `unknown`: neither. `state` is NULL.
--      `under` is the holder's newest stamp beneath a standing park, or the
--      `work` stamp beneath a lease reading; NULL otherwise.
--   5. A PARK IS ITS CLAIM'S. A claim released and its work claimed again, or
--      a lapsed claim taken over, is a new claim with no stamp: the park does
--      not follow the work, and the operator parks the new claim if it is
--      still to wait.
--   6. 115's functions are left as they stand: ob1_work_claim_json carries no
--      state, so a claim, a renewal and a release read no new table and answer
--      as before. A reader asks ob1_work_claim_waiting beside the claim.
--
-- WHO READS
--   The `claims` group (db/config.mjs) gains SELECT and INSERT on
--   work_claim_waits, and this file grants them to each role that holds the
--   group's grants on work_claims already (140's carry), so a server's first
--   stamp after the upgrade needs no `migrate.ts --grant`. No UPDATE and no
--   DELETE: a stamp is history. Soft: a role holding the group's older grants
--   alone (granted after this file ran, by a tool from before it) still
--   claims, renews and releases, and is refused a stamp and a read of the
--   state by a permission error (42501) naming work_claim_waits, until
--   `migrate.ts --grant` runs; the preflight row that says so comes with the
--   operations, the server's first caller. A role holding the group can
--   insert a row directly; the trigger holds what a row may be — its claim
--   standing and unreleased, an operator's state named by an operator key's
--   agent id — and set_work_claim_waiting who may stamp a holder's state.
--
-- SAFETY
--   One new table with its key, a foreign key and an index, two triggers and
--   four functions. Nothing existing is changed or redefined, and no row is
--   written: a brain's claims read `lease` or `unknown` until a client stamps.
--   A stamp goes when its claim's row does (ON DELETE CASCADE): no role is
--   granted DELETE on work_claims, so that is the owner's maintenance alone,
--   and the trigger refuses any other delete. The guard also refuses a stamp
--   of an ended claim, so the table's history cannot be copied in row by row
--   (a data-only restore, a table copy) with the trigger on, as 140's
--   settings cannot; a whole dump restores, since it makes triggers after it
--   loads rows. MINOR under MAINTAINING.md's versioning. test-schema [143],
--   test-upgrade [20cu].
--
-- Prerequisites
--   046 (ob1_registry_kind) and 115 (work_claims and its helpers). Applied by
--   `bun db/migrate.ts`. Re-applied: the table, its index and its rows are
--   kept, and the functions and triggers are replaced as they were.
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
    ARRAY['ob1_work_claim_token_hash(text)', '115 (ob1_work_claim_token_hash)']];
  i int;
BEGIN
  IF to_regclass('work_claims') IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'migration 158 needs 115 (work_claims); this schema lacks it',
      HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
      ERRCODE = 'invalid_schema_definition';
  END IF;
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 158 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older (adopted with --baseline?). Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- work_claim_waits — the stamps
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_claim_waits (
  id                  bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  claim_id            uuid        NOT NULL REFERENCES work_claims (id) ON DELETE CASCADE,
  state               text        NOT NULL,
  behind_issue        text,
  behind_piece        text,
  note                text,
  stamped_at          timestamptz NOT NULL,
  stamped_by          text        NOT NULL,
  stamped_by_agent_id uuid,
  stamped_by_kind     text,
  CONSTRAINT work_claim_waits_state        CHECK (state IN ('work', 'maintainer', 'parked', 'lifted')),
  CONSTRAINT work_claim_waits_behind_issue CHECK (behind_issue IS NULL OR behind_issue ~ '^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$'),
  CONSTRAINT work_claim_waits_behind_piece CHECK (behind_piece IS NULL OR (behind_issue IS NOT NULL AND behind_piece <> '' AND length(behind_piece) <= 100 AND behind_piece = btrim(behind_piece) AND behind_piece !~ '[[:cntrl:]]')),
  CONSTRAINT work_claim_waits_behind_state CHECK (behind_issue IS NULL OR state = 'maintainer'),
  CONSTRAINT work_claim_waits_note         CHECK (note IS NULL OR (note <> '' AND length(note) <= 500 AND note !~ '[[:cntrl:]]')),
  CONSTRAINT work_claim_waits_by           CHECK (stamped_by <> '' AND length(stamped_by) <= 200),
  -- `ingested` too: a key reclassified after it claimed still renews its claim (115), so it stamps it.
  CONSTRAINT work_claim_waits_by_kind      CHECK (stamped_by_kind IS NULL OR stamped_by_kind IN ('operator', 'agent', 'ingested')),
  -- Beneath the guard, which reads the registry: with the trigger off, an operator's state still names an agent id.
  CONSTRAINT work_claim_waits_operator     CHECK (state NOT IN ('parked', 'lifted') OR stamped_by_agent_id IS NOT NULL)
);

COMMENT ON TABLE work_claim_waits IS
  'Whose move a work claim is, as stamps: work and maintainer (waiting on the maintainer) are the holder''s, parked and lifted the operator''s. One row a stamp, never changed; a claim''s state is parked while its newest operator stamp is one, otherwise its newest holder stamp''s (ob1_work_claim_waiting reads it, with where it came from). A stamp is not a renewal. Written through set_work_claim_waiting. Migration 158 / SMD-4596.';
COMMENT ON COLUMN work_claim_waits.state IS
  'work (the holder is working on it) or maintainer (it waits on the maintainer), stamped by the claim''s holder with its token; parked (the maintainer set it aside) or lifted (the maintainer ended that), stamped by an operator key. Migration 158 / SMD-4596.';
COMMENT ON COLUMN work_claim_waits.behind_issue IS
  'The ticket of the work this claim waits behind, with behind_piece its piece (NULL: the whole ticket). The holder''s word, on a maintainer stamp alone; it names work, and nothing checks that a claim on it exists. Migration 158 / SMD-4596.';
COMMENT ON COLUMN work_claim_waits.note IS
  'Free text the stamper gives for people: what is asked of the maintainer, or why the claim is parked. Control characters made spaces. Shown as data, trusted for nothing, never put in a message. Migration 158 / SMD-4596.';
COMMENT ON COLUMN work_claim_waits.stamped_by IS
  'The name the stamping call''s actor envelope (ob1.actor) carried: the key''s name. Stamped by set_work_claim_waiting, never from an argument. Migration 158 / SMD-4596.';

-- The newest stamp of a claim, of either kind: the id orders them.
CREATE INDEX IF NOT EXISTS work_claim_waits_newest ON work_claim_waits (claim_id, id DESC);
COMMENT ON INDEX work_claim_waits_newest IS
  'A claim''s stamps newest first: ob1_work_claim_waiting reads the newest holder stamp and the newest operator stamp. Migration 158 / SMD-4596.';

-- A stamp is checked when written and is history after.
CREATE OR REPLACE FUNCTION ob1_work_claim_waits_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A stamp is of a claim that has not ended: an ended claim's stamps say
    -- how it stood, and nothing adds to them.
    IF NOT EXISTS (SELECT 1 FROM work_claims c WHERE c.id = NEW.claim_id AND c.released_at IS NULL) THEN
      RAISE EXCEPTION USING
        MESSAGE = format('work_claim_waits: claim %s has ended, or there is none; only a claim not yet released takes a stamp', NEW.claim_id),
        ERRCODE = 'restrict_violation';
    END IF;
    -- An operator's state names an operator key by its agent id, as
    -- set_work_claim_waiting admits one: a role writing the table directly
    -- cannot park a claim under any other (140's guard).
    IF NEW.state IN ('parked', 'lifted') AND ob1_registry_kind(NEW.stamped_by_agent_id, NULL) IS DISTINCT FROM 'operator' THEN
      RAISE EXCEPTION USING
        MESSAGE = format('work_claim_waits: a %s stamp is an operator''s, and stamped_by_agent_id %s is no key the registry classifies operator', NEW.state, COALESCE(NEW.stamped_by_agent_id::text, '(none)')),
        ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    -- With its claim's row, and no other way: the cascade from work_claims,
    -- which no role is granted (the owner's maintenance).
    IF NOT EXISTS (SELECT 1 FROM work_claims c WHERE c.id = OLD.claim_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = format('work_claim_waits is history: %s refused (a new stamp says a claim''s state now: set_work_claim_waiting)', TG_OP),
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_work_claim_waits_guard() IS
  'Refuses a work_claim_waits row whose claim has ended or is not there (23001), an operator''s state (parked, lifted) whose stamped_by_agent_id the registry does not classify operator (42501), every UPDATE and TRUNCATE, and a DELETE while the stamp''s claim stands (23001): a stamp goes only with its claim''s row. Migration 158 / SMD-4596.';

CREATE OR REPLACE TRIGGER work_claim_waits_history
  BEFORE INSERT OR UPDATE OR DELETE ON work_claim_waits
  FOR EACH ROW EXECUTE FUNCTION ob1_work_claim_waits_guard();
CREATE OR REPLACE TRIGGER work_claim_waits_no_truncate
  BEFORE TRUNCATE ON work_claim_waits
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_work_claim_waits_guard();

-- The claims group's grant, carried to the roles that hold it already (140's
-- carry): a role holding SELECT on work_claims gets SELECT here, and one
-- holding INSERT there gets INSERT, as db/config.mjs's group lists them; the
-- owner holds every privilege already. A re-apply grants what is held already,
-- which changes nothing.
DO $grant$
DECLARE
  v_item record;
BEGIN
  FOR v_item IN
    SELECT DISTINCT a.grantee, a.privilege_type
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'work_claims'::regclass AND a.grantee <> c.relowner AND a.privilege_type IN ('SELECT', 'INSERT')
  LOOP
    EXECUTE format('GRANT %s ON work_claim_waits TO %s', v_item.privilege_type,
                   CASE WHEN v_item.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v_item.grantee)) END);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- ob1_work_claim_lease_waits — whether a claim's lease says it waits
-- ---------------------------------------------------------------------------
-- The one place the lease reading is spelled: the claim is live at p_now, its
-- lease is a week, and p_stamped_at, its newest work stamp's time, is more
-- than a day before p_now (NULL: the claim has no holder stamp). The day is
-- 24 hours: `interval '1 day'` is taken off in the session's time zone, 23 or
-- 25 hours across a daylight-saving change, so two sessions read one stamp
-- two ways (review pass 3). STABLE, as a time less an interval is.
CREATE OR REPLACE FUNCTION ob1_work_claim_lease_waits(c work_claims, p_stamped_at timestamptz, p_now timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(c.released_at IS NULL AND c.expires_at > p_now
                  AND c.expires_at - COALESCE(c.renewed_at, c.claimed_at) >= interval '604800 seconds'
                  AND (p_stamped_at IS NULL OR p_stamped_at < p_now - interval '24 hours'), false)
$$;
COMMENT ON FUNCTION ob1_work_claim_lease_waits(work_claims, timestamptz, timestamptz) IS
  'True when a claim''s lease says it waits on the maintainer: live at p_now, under a lease of a week (a session sets one when its pull request opens), with p_stamped_at more than 24 hours before p_now (NULL: no holder stamp). False otherwise, never NULL. ob1_work_claim_waiting reads it for a claim with no holder stamp and for one whose newest is work; set_work_claim_waiting, to write a work stamp again where the lease is read over the last. Migration 158 / SMD-4596.';

-- ---------------------------------------------------------------------------
-- ob1_work_claim_waiting — a claim's state, and where it came from
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_work_claim_waiting(c work_claims, p_now timestamptz)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  WITH h AS (
    SELECT w.* FROM work_claim_waits w
     WHERE w.claim_id = c.id AND w.state IN ('work', 'maintainer')
     ORDER BY w.id DESC LIMIT 1
  ), o AS (
    SELECT w.* FROM work_claim_waits w
     WHERE w.claim_id = c.id AND w.state IN ('parked', 'lifted')
     ORDER BY w.id DESC LIMIT 1
  ), held AS (
    -- The holder's newest stamp as an object, NULL for none.
    SELECT (SELECT jsonb_build_object(
              'state', h.state, 'since', h.stamped_at, 'by', h.stamped_by, 'by_kind', h.stamped_by_kind, 'note', h.note,
              'behind', CASE WHEN h.behind_issue IS NULL THEN NULL
                             ELSE jsonb_build_object('issue', h.behind_issue, 'piece', h.behind_piece) END)
              FROM h) AS j
  )
  SELECT CASE
    WHEN (SELECT o.state FROM o) = 'parked' THEN
      (SELECT jsonb_build_object('state', 'parked', 'source', 'stamp', 'since', o.stamped_at, 'by', o.stamped_by,
                                 'by_kind', o.stamped_by_kind, 'note', o.note, 'behind', NULL, 'under', held.j)
         FROM o, held)
    -- A work stamp more than a day old under a week's lease: the session
    -- opened its pull request and did not say so. The lease is read over the
    -- stamp, which is kept beneath. A maintainer stamp is never read over.
    WHEN (SELECT h.state FROM h) = 'work' AND ob1_work_claim_lease_waits(c, (SELECT h.stamped_at FROM h), p_now) THEN
      (SELECT jsonb_build_object('state', 'maintainer', 'source', 'lease', 'since', NULL, 'by', NULL, 'by_kind', NULL,
                                 'note', NULL, 'behind', NULL, 'under', held.j) FROM held)
    WHEN (SELECT held.j FROM held) IS NOT NULL THEN
      (SELECT jsonb_build_object('source', 'stamp', 'under', NULL) || held.j FROM held)
    -- No stamp. A live claim under a week's lease is read as waiting on the
    -- maintainer, and says the lease is why; since when, the claim does not say.
    WHEN ob1_work_claim_lease_waits(c, NULL, p_now) THEN
      jsonb_build_object('state', 'maintainer', 'source', 'lease', 'since', NULL, 'by', NULL, 'by_kind', NULL,
                         'note', NULL, 'behind', NULL, 'under', NULL)
    ELSE
      jsonb_build_object('state', NULL, 'source', 'unknown', 'since', NULL, 'by', NULL, 'by_kind', NULL,
                         'note', NULL, 'behind', NULL, 'under', NULL)
  END
$$;
COMMENT ON FUNCTION ob1_work_claim_waiting(work_claims, timestamptz) IS
  'Whose move a work claim is, as jsonb {state, source, since, by, by_kind, note, behind, under}. source stamp: a stamp says it — parked while the newest operator stamp is one (under: the holder''s newest stamp beneath it), otherwise the holder''s newest stamp (work or maintainer, with behind {issue, piece} when it waits behind other work). source lease: the claim is live at p_now under a lease of a week, and has no holder stamp or only a work stamp more than a day old (under: that stamp); read as maintainer with since NULL (ob1_work_claim_lease_waits). source unknown: neither, state NULL. Migration 158 / SMD-4596.';

-- ---------------------------------------------------------------------------
-- set_work_claim_waiting — the one writer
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
      RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_OPERATOR',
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
                  AND v_last.behind_piece IS NOT DISTINCT FROM v_bpiece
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
  'Stamps whose move a claim is. work and maintainer are the holder''s (the key p_actor names, and p_token); maintainer may name the work it waits behind (p_behind_issue, p_behind_piece; a piece alone is of the claim''s own ticket). parked and lifted are an operator key''s, named by its agent id, with no token. Returns jsonb {outcome, code, message, claim, waiting, held_by, token}: stamped, unchanged (the caller''s kind of stamp says it already, or a lift with no park standing: nothing written), or refused — CLAIM_NOT_FOUND, CLAIM_RELEASED, CLAIM_NOT_YOURS, NOT_OPERATOR. Not a renewal: no lease moves and no renewal is counted. READ COMMITTED only. Migration 158 / SMD-4596.';
