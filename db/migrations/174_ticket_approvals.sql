-- =============================================================================
-- Migration 174: ticket approvals — a decider's approval of a ticket for the
--                agent runner, bound to the ticket's text as board-sync copied
--                it and to the key that gave it (SMD-5000)
-- =============================================================================
--
-- WHY
--   The agent runner takes a ticket only if it carries `agent-ready`, and it
--   reads Linear's issue history to learn who added the label and whether the
--   text changed since (scripts/agent-runner/select.ts, labelReasons). That
--   record says nothing about why, can't be given by anyone but a person, and
--   is Linear's attribution: a personal API key adds the label as its user,
--   so anything holding the maintainer's key passes as the maintainer.
--   Linear also logs nothing in an issue's first minutes, so a label added at
--   creation can't be read at all. SMD-5000 makes an approval a record in the
--   brain: the ticket, a hash of its title and one of its description as
--   approved, the key that approved, the policy it was approved under and the
--   reasons. The runner (SMD-5000's PR 2) takes a ticket only with a live
--   approval whose hashes match the ticket's text now; the label becomes a
--   mirror for a person reading the board.
--
-- WHAT
--   1. AN APPROVAL is one row of ticket_approvals:
--      * the ticket, normalised as a work claim's is (115's
--        ob1_work_claim_issue: upper-cased, SMD-3379's shape);
--      * title_sha256 and description_sha256: sha256, hex, of the title and of
--        the description as UTF-8, read from board-sync's copy of the ticket
--        (thought_sources, system `linear`, identity the ticket key, the issue
--        as Linear's API gave it, byte for byte: db/ingest-linear.ts). A
--        description Linear holds as null hashes as the empty string. Two
--        hashes, not one, so a reader can say which of the two changed;
--      * text_copied_at and linear_updated_at: when board-sync wrote that copy
--        and the issue's own updatedAt in it, so a reader sees how old the
--        text approved was;
--      * policy: the policy the approval was given under, free text at most
--        100 characters (SMD-5002 names policies; none is checked here), and
--        reasons, at most 1000 characters. Both cleaned as 115 cleans a label,
--        and shown as data, trusted for nothing;
--      * THE DECIDER, stamped from the call's actor envelope (ob1.actor, set
--        from p_actor, 029's shape) and never from an argument: the key's
--        name, 061's agent id, the registry's kind (046's ob1_registry_kind),
--        and whether a standing declaration named it a decider when it
--        approved;
--      * approved_at, and the window's close: closed_at, close_reason
--        (`replaced` by the same decider's later approval, or `withdrawn`),
--        closed_by (the approval that replaced it) and the name and agent id
--        of the key that withdrew it.
--      Append-only: a row changes only to close its window, once. One open
--      approval per ticket and decider.
--
--   2. WHO MAY APPROVE. A key whose agent id the envelope or the registry
--      gives, whose envelope states the `write` scope, that is a decider: of
--      operator kind in the registry by its agent id alone, or named a decider
--      by a standing declaration (approval_deciders). A key with no agent id
--      is refused (APPROVAL_UNATTRIBUTED): an approval names an agent, never a
--      name a later key could take. An envelope stating no scope or another
--      (a read key's, which the server's envelopes state none for, or a
--      capture-only key's) is refused (READ_ONLY_KEY): fail closed, as 116's
--      review pass 1 made its writers, so the server's operations state
--      `write` (SMD-5000 PR 1b). The others are refused (NOT_A_DECIDER), and so
--      is a decider whose agent holds no key not revoked (NO_ACTIVE_KEY), whose
--      approval the live rule would read as not live from the start. A
--      withdrawal holds to the same scope.
--
--   3. THE DECIDERS, approval_deciders: the keys the operator named deciders
--      beyond the operator's own — declare_approval_decider(label, declared),
--      116's declare_priority_source over again. One row per declaration,
--      never rewritten but to close it, by the key's agent id alone. The
--      claims group grants SELECT alone on it, so the server's operations
--      offer no way to declare one: it is the operator's, by psql, beside
--      set_agent_kind. (That is the server's surface, not a wall: a role
--      holding the server group can classify a key, and so make it an
--      operator.) Which agent may approve what, under which rule, is
--      SMD-5002's. A withdrawn declaration suspends the key's approvals (not
--      live, not_a_decider) and a later declaration of the same agent revives
--      every one still open: withdraw_ticket_approval is what closes an
--      approval for good. A declaration names the agent its label names when
--      it runs: a key renamed since is declared, or withdrawn, by its new
--      label (by the old one, a withdrawal finds nothing and a declaration
--      makes and names another agent).
--
--   4. WHAT TEXT. The text approved is the brain's copy, not the caller's: a
--      ticket board-sync has not copied is refused (NO_BOARD_COPY), as is a
--      copy that is not the issue's JSON with a string title. The caller may
--      pin the text it read (p_title_sha256, p_description_sha256, either or
--      both, any case): a pin the copy does not match is refused
--      (TEXT_DIFFERS, naming which), so a decider who read the ticket in
--      Linear approves only that text. A copy older than an edit in Linear is
--      the edit's to void: the runner hashes Linear's text at each tick.
--
--   5. LIVE. ticket_approvals reads each approval with `live`: open, its
--      decider a decider NOW (operator kind, or a standing declaration), and
--      its agent holding at least one key not revoked (ob1_agent_keys,
--      revoked_at null). Not live says why (`not_live`). The decider is the
--      agent, not the credential, as 116's maker is: a rotated key's approvals
--      stand under the agent's new key; the agent's last key revoked
--      suspends them all, as a withdrawn declaration does: a key not revoked
--      again, by revoked_at cleared or a new key 010's resolve_agent files
--      under the same name and agent, brings every one back. A row records the
--      agent, not the key that approved, so a leaked key's approvals cannot be
--      told from the agent's others: after a leak, withdraw the agent's
--      approvals (withdraw_ticket_approval). Revoked means revoked_at, the
--      database's veto (010, server-portable/agents.ts): a key taken out of
--      MCP_ACCESS_KEYS alone stops authenticating and leaves its row
--      unrevoked, so its agent's approvals stay live until they are withdrawn
--      or the key is revoked in the database. A key of any scope counts. A
--      live approval is not yet one the runner takes: its hashes must match
--      the ticket's text, which the runner reads from Linear. `matches_copy`
--      says whether they match the brain's copy now.
--
--   6. THE FUNCTIONS (SECURITY INVOKER, PUBLIC's EXECUTE as every core
--      function; declare_approval_decider too, as 116's declare_priority_source:
--      what keeps it the operator's is the table grant, since a declaration
--      writes approval_deciders, on which the claims group holds SELECT
--      alone):
--      * approve_ticket(p_issue, p_policy, p_reasons, p_title_sha256,
--        p_description_sha256, p_actor): jsonb {outcome: approved | unchanged
--        | refused, code, message, approval, replaced, copy}. The same
--        decider approving the same text under the same policy and reasons
--        again is `unchanged` and writes nothing; anything else closes its
--        open approval as `replaced` and writes a new one. NOT_A_DECIDER
--        carries the key's kind and agent_id, NO_BOARD_COPY the copy's
--        problem_code as `problem` (so a caller tells "not copied yet" from a
--        malformed copy without reading the message), and TEXT_DIFFERS
--        `differs` and the copy.
--      * withdraw_ticket_approval(p_issue, p_actor): jsonb
--        {outcome: withdrawn | nothing_to_withdraw | refused, code, message,
--        withdrawn}. An operator closes every open approval on the ticket; any
--        other key its own. Refused: a key with no agent id, an envelope not
--        stating `write`.
--      * ticket_approvals(p_issue, p_before_seq): with a ticket, jsonb {issue,
--        copy, approvals, history_truncated, closed_more}: its open approvals
--        and its newest 100 closed ones, in the order written, each with live,
--        not_live and matches_copy; `closed_more` counts the older closed ones
--        left out (a decider's re-approvals grow a ticket's history without
--        bound, and one read of all of it would pass jsonb's size limit),
--        `history_truncated` says there are any (every open one is there).
--        With p_issue NULL, {issue and copy null, approvals, truncated,
--        next_before_seq}: the open approvals on every ticket, the newest
--        first, a page of 1000; an approval stays open until replaced or
--        withdrawn, a Done ticket's too, so the open ones only grow, and a
--        reader that must see them all (the runner finding approved tickets to
--        mirror its label onto) pages on with p_before_seq set to
--        next_before_seq. Each row carries its seq. A copy that cannot be read
--        is {problem, problem_code} (no_copy, media_type, not_json, shape).
--        STABLE.
--      * declare_approval_decider(p_label, p_declared): the operator's. jsonb
--        {ok, label, agent_id, declared, was_declared}, or {ok: false, error:
--        BAD_LABEL}.
--      The refusals are outcomes; a malformed argument (22023), an envelope
--      naming nobody (42501) and a transaction above READ COMMITTED (0A000)
--      raise.
--
--   7. CONCURRENCY. approve_ticket and withdraw_ticket_approval raise above
--      READ COMMITTED, then take a transaction advisory lock on their ticket
--      (hashtextextended('ob1:approval:' || ticket, 0)) before they read, so
--      one decider never holds two open approvals of one ticket (the partial
--      unique index holds that for a write made without the lock).
--      declare_approval_decider locks the agent it names, or the label when
--      the registry has none ('ob1:approval-decider:'), as 116's
--      declare_priority_source does.
--
--   ob1:approval-decider-from-the-envelope and ob1:approval-one-open — CONTRACT
--   SENTINELS, not prose (the 014 convention).
--
-- PRIVILEGES
--   The `claims` group (db/config.mjs ROLE_GRANTS), the runner's coordination
--   group beside work_claims: SELECT, INSERT and UPDATE on ticket_approvals
--   (UPDATE to close a window, the trigger refusing any other change), and
--   SELECT alone on approval_deciders. The copy is read from thought_sources
--   and a key's revocation from ob1_agent_keys (the server group's SELECT),
--   the decider's kind from ob1_agents (the capture group's). The group's
--   grants on the two tables are carried to every role holding INSERT on
--   work_claims already, the claims group's mark (140's and 158's carry;
--   PUBLIC passed over), so a brain granted before 174 needs no --grant
--   again. Soft: a role without the group is refused the approval calls,
--   naming the table, and nothing else. The rules hold for callers of the
--   functions, as 116's do: a role holding the claims group can write
--   ticket_approvals directly (an INSERT the trigger does not see), stamping
--   any decider, and a role that may set ob1.actor can name any key to the
--   functions. The server's role is trusted to stamp the decider from the key
--   it authenticated. The server first calls them in SMD-5000's PR 1b, whose
--   preflight checks the group (115's and 116's order).
--
-- SAFETY
--   Two new tables, their indexes, two refusing triggers on each; eleven
--   functions (four calls, the triggers' function and six helpers); nothing
--   existing is changed. MINOR under MAINTAINING.md's versioning. A reason or
--   a policy is text on a ticket, never on a thought: forget_thought does not
--   reach it. test-schema [158], test-upgrade [20de].
--
-- Prerequisites
--   008 (ob1_current_actor), 010 (ob1_agents, ob1_agent_keys), 046
--   (ob1_registry_kind), 053 (thought_sources), 061 (ob1_actor_agent_id), 115
--   (work_claims, ob1_work_claim_text, ob1_work_claim_issue). Applied by
--   `bun db/migrate.ts`. Re-applied: the tables and their rows are kept, the
--   claims group's grants are carried again (one revoked since included), and
--   the functions and the four triggers are replaced as they were.
-- =============================================================================

-- Refused up front, by name, on a schema the ledger records but does not
-- hold (052's shape).
DO $qc$
DECLARE
  v_need text[][] := ARRAY[
    ARRAY['ob1_current_actor()', '008 (ob1_current_actor)'],
    ARRAY['ob1_registry_kind(uuid, text)', '046 (ob1_registry_kind)'],
    ARRAY['ob1_actor_agent_id()', '061 (ob1_actor_agent_id)'],
    ARRAY['ob1_work_claim_text(text, integer, text)', '115 (ob1_work_claim_text)'],
    ARRAY['ob1_work_claim_issue(text)', '115 (ob1_work_claim_issue)']];
  i int;
BEGIN
  FOR i IN 1 .. array_length(v_need, 1) LOOP
    IF to_regprocedure(v_need[i][1]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 174 needs %s; this schema lacks it', v_need[i][2]),
        -- ASCII only: Bun's client hands a HINT holding a non-ASCII character back mis-decoded (030's fourth review pass).
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
  FOR i IN 1 .. 2 LOOP
    IF to_regclass((ARRAY['thought_sources', 'ob1_agent_keys'])[i]) IS NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = format('migration 174 needs %s; this schema lacks it', (ARRAY['053 (thought_sources)', '010 (ob1_agent_keys)'])[i]),
        HINT = 'The ledger records the migrations but the schema is older. Re-apply every migration in one transaction: cd db && bun migrate.ts --url <url> --reapply',
        ERRCODE = 'invalid_schema_definition';
    END IF;
  END LOOP;
END
$qc$;

-- ---------------------------------------------------------------------------
-- The tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ticket_approvals (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                   bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  issue                 text        NOT NULL,
  title_sha256          text        NOT NULL,
  description_sha256    text        NOT NULL,
  text_copied_at        timestamptz NOT NULL,
  linear_updated_at     text,
  policy                text,
  reasons               text,
  decider_name          text        NOT NULL,
  decider_agent_id      uuid        NOT NULL,
  decider_kind          text,
  decider_declared      boolean     NOT NULL,
  approved_at           timestamptz NOT NULL,
  closed_at             timestamptz,
  close_reason          text,
  closed_by             uuid,
  withdrawn_by_name     text,
  withdrawn_by_agent_id uuid,
  CONSTRAINT ticket_approvals_issue    CHECK (issue ~ '^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$'),
  CONSTRAINT ticket_approvals_hashes   CHECK (title_sha256 ~ '^[0-9a-f]{64}$' AND description_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ticket_approvals_updated  CHECK (linear_updated_at IS NULL OR (linear_updated_at <> '' AND length(linear_updated_at) <= 40)),
  CONSTRAINT ticket_approvals_policy   CHECK (policy IS NULL OR (policy <> '' AND length(policy) <= 100 AND policy !~ '[[:cntrl:]]')),
  CONSTRAINT ticket_approvals_reasons  CHECK (reasons IS NULL OR (reasons <> '' AND length(reasons) <= 1000 AND reasons !~ '[[:cntrl:]]')),
  CONSTRAINT ticket_approvals_decider  CHECK (decider_name <> '' AND length(decider_name) <= 200),
  CONSTRAINT ticket_approvals_kind     CHECK (decider_kind IS NULL OR decider_kind IN ('operator', 'agent', 'ingested')),
  CONSTRAINT ticket_approvals_closed   CHECK ((closed_at IS NULL) = (close_reason IS NULL)
                                              AND (close_reason IS NULL OR close_reason IN ('replaced', 'withdrawn'))
                                              AND (closed_by IS NULL OR close_reason = 'replaced')
                                              AND ((withdrawn_by_name IS NULL AND withdrawn_by_agent_id IS NULL) OR close_reason = 'withdrawn')
                                              AND (close_reason IS DISTINCT FROM 'withdrawn' OR withdrawn_by_name IS NOT NULL))
);
COMMENT ON TABLE ticket_approvals IS
  'A decider''s approval of a ticket for the agent runner: the ticket, sha256 of its title and of its description as board-sync copied them (thought_sources), when that copy was written, the policy and reasons given, and the decider stamped from the key that approved (name, agent id, registry kind, whether a standing declaration named it a decider). Append-only: a row changes only to close its window, replaced by the same decider''s later approval or withdrawn. Written through approve_ticket and withdraw_ticket_approval; read through ticket_approvals. Migration 174 / SMD-5000.';
COMMENT ON COLUMN ticket_approvals.title_sha256 IS
  'sha256, lower-case hex, of the ticket''s title as UTF-8, as board-sync copied it from Linear''s API. The runner hashes the title it reads from Linear alike and takes the ticket only when the two match. Migration 174 / SMD-5000.';
COMMENT ON COLUMN ticket_approvals.description_sha256 IS
  'sha256, lower-case hex, of the ticket''s description as UTF-8, as board-sync copied it from Linear''s API; a null description hashes as the empty string. Migration 174 / SMD-5000.';
COMMENT ON COLUMN ticket_approvals.decider_agent_id IS
  'The approving key''s agent id: the envelope''s (061), else the registry''s for its name. Never an argument. An approval is live only while this agent is a decider and holds a key not revoked. Migration 174 / SMD-5000.';
COMMENT ON COLUMN ticket_approvals.reasons IS
  'The decider''s reasons, free text, control characters made spaces, at most 1000 characters. Shown as data, trusted for nothing. Migration 174 / SMD-5000.';

-- ob1:approval-one-open
CREATE UNIQUE INDEX IF NOT EXISTS ticket_approvals_one_open ON ticket_approvals (issue, decider_agent_id) WHERE closed_at IS NULL;
COMMENT ON INDEX ticket_approvals_one_open IS
  'One open approval per ticket and decider: what approve_ticket''s replace keeps, held for a write made without its lock. Migration 174 / SMD-5000.';
CREATE INDEX IF NOT EXISTS ticket_approvals_issue_seq ON ticket_approvals (issue, seq);
COMMENT ON INDEX ticket_approvals_issue_seq IS
  'A ticket''s approvals in the order written: ticket_approvals'' history of one ticket. Migration 174 / SMD-5000.';
CREATE INDEX IF NOT EXISTS ticket_approvals_open_seq ON ticket_approvals (seq) WHERE closed_at IS NULL;
COMMENT ON INDEX ticket_approvals_open_seq IS
  'The open approvals, the newest first: ticket_approvals'' listing across tickets. Migration 174 / SMD-5000.';

CREATE TABLE IF NOT EXISTS approval_deciders (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  label            text        NOT NULL,
  decider_agent_id uuid        NOT NULL,
  declared_at      timestamptz NOT NULL,
  withdrawn_at     timestamptz,
  CONSTRAINT approval_deciders_label  CHECK (label <> '' AND length(label) <= 200 AND label = btrim(label)),
  CONSTRAINT approval_deciders_window CHECK (withdrawn_at IS NULL OR withdrawn_at >= declared_at)
);
COMMENT ON TABLE approval_deciders IS
  'The keys the operator named approval deciders beyond its own operator keys (SMD-5000): one row per declaration, closed by its withdrawal and never otherwise rewritten, so the history says when each key could approve. A declaration names the key''s agent id (the registry''s row for the label, made by the declaration when there is none), and that id alone is what a decider is matched by. Written only through declare_approval_decider, which server roles cannot (they hold SELECT alone). A withdrawal suspends the key''s open approvals (not live) and a later declaration revives them; they stay in the history. Migration 174 / SMD-5000.';
CREATE UNIQUE INDEX IF NOT EXISTS approval_deciders_one_standing ON approval_deciders (decider_agent_id) WHERE withdrawn_at IS NULL;
COMMENT ON INDEX approval_deciders_one_standing IS
  'One standing declaration per key, by its agent id. Migration 174 / SMD-5000.';

-- ---------------------------------------------------------------------------
-- Append-only, but for closing a window
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_approvals_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  -- The columns that close a row's window, per table: every other column is
  -- held as it was, compared as jsonb so a column a later migration adds is
  -- held without editing a list here (116's review pass 5).
  v_close text[] := CASE TG_TABLE_NAME
    WHEN 'ticket_approvals' THEN ARRAY['closed_at', 'close_reason', 'closed_by', 'withdrawn_by_name', 'withdrawn_by_agent_id']
    ELSE ARRAY['withdrawn_at'] END;
  v_open_col text := CASE TG_TABLE_NAME WHEN 'ticket_approvals' THEN 'closed_at' ELSE 'withdrawn_at' END;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(OLD)->>v_open_col IS NULL AND to_jsonb(NEW)->>v_open_col IS NOT NULL
       AND to_jsonb(NEW) - v_close = to_jsonb(OLD) - v_close THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      MESSAGE = format('%s is append-only: a row changes only to close its window, once', TG_TABLE_NAME),
      ERRCODE = 'restrict_violation';
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = format('%s is append-only: %s refused (a row stays in the history; withdraw it instead)', TG_TABLE_NAME, TG_OP),
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_approvals_guard() IS
  'Refuses, on ticket_approvals and approval_deciders, an UPDATE other than an open row closing its window once, every DELETE and TRUNCATE — for the owner too. Migration 174 / SMD-5000.';

CREATE OR REPLACE TRIGGER ticket_approvals_append_only
  BEFORE UPDATE OR DELETE ON ticket_approvals
  FOR EACH ROW EXECUTE FUNCTION ob1_approvals_guard();
CREATE OR REPLACE TRIGGER ticket_approvals_no_truncate
  BEFORE TRUNCATE ON ticket_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_approvals_guard();
CREATE OR REPLACE TRIGGER approval_deciders_append_only
  BEFORE UPDATE OR DELETE ON approval_deciders
  FOR EACH ROW EXECUTE FUNCTION ob1_approvals_guard();
CREATE OR REPLACE TRIGGER approval_deciders_no_truncate
  BEFORE TRUNCATE ON approval_deciders
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_approvals_guard();

-- The claims group's grants on the two tables, carried to the roles that hold
-- the group already (140's and 158's carry): a role holding INSERT on
-- work_claims, which the claims group alone grants (board-sync's closedclaims
-- holds SELECT and UPDATE there, and gets nothing here), gets SELECT, INSERT
-- and UPDATE on ticket_approvals and SELECT on approval_deciders, as
-- db/config.mjs's group lists them; the owner holds every privilege already,
-- and PUBLIC is passed over (a PUBLIC grant on work_claims is a misconfiguration
-- this file does not copy onto the approvals). A re-apply grants the group's
-- privileges again to every such role, one revoked from it since included, as
-- 140's and 158's carries do.
DO $grant$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT DISTINCT quote_ident(pg_get_userbyid(a.grantee))
      FROM pg_class c, aclexplode(c.relacl) AS a
     WHERE c.oid = 'work_claims'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0 AND a.privilege_type = 'INSERT'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ticket_approvals TO %s', v_role);
    EXECUTE format('GRANT SELECT ON approval_deciders TO %s', v_role);
  END LOOP;
END
$grant$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- The caller's envelope, set from p_actor when given (029's shape), and the
-- key it names: its name, its agent id (the envelope's, else the registry's
-- for the name), the registry's kind by that id alone (never the envelope's
-- word for one, nor another row's for the name: the live rule reads it so),
-- its scope, and whether it is a decider now. Raises when it names nobody.
-- ob1:approval-decider-from-the-envelope
CREATE OR REPLACE FUNCTION ob1_approval_actor(p_actor jsonb, p_what text,
  OUT name text, OUT agent_id uuid, OUT kind text, OUT scope text, OUT declared boolean)
LANGUAGE plpgsql
AS $$
DECLARE
  v_env jsonb;
BEGIN
  IF p_actor IS NOT NULL THEN
    -- An object or nothing: a JSON string would replace the transaction's
    -- actor with one naming nobody (116's review pass 4).
    IF jsonb_typeof(p_actor) <> 'object' THEN
      RAISE EXCEPTION USING MESSAGE = format('%s: p_actor must be a JSON object, not a %s', p_what, jsonb_typeof(p_actor)), ERRCODE = 'invalid_parameter_value';
    END IF;
    PERFORM set_config('ob1.actor', p_actor::text, true);
  END IF;
  v_env := ob1_current_actor();
  name := NULLIF(btrim(COALESCE(v_env->>'name', '')), '');
  IF name IS NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = format('%s needs a decider: no actor envelope names one', p_what),
      HINT = 'Call it through the server, which passes the key as p_actor, or pass p_actor => ''{"name": "<key name>", "scope": "write"}''.',
      ERRCODE = 'insufficient_privilege';
  END IF;
  IF length(name) > 200 THEN
    RAISE EXCEPTION USING MESSAGE = format('%s: a key name is at most 200 characters; this one has %s', p_what, length(name)), ERRCODE = 'invalid_parameter_value';
  END IF;
  agent_id := COALESCE(ob1_actor_agent_id(), (SELECT a.canonical_agent_id FROM ob1_agents a WHERE a.label = name));
  kind := CASE WHEN agent_id IS NOT NULL THEN ob1_registry_kind(agent_id, NULL) END;
  scope := left(NULLIF(btrim(COALESCE(v_env->>'scope', '')), ''), 40);
  declared := agent_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM approval_deciders d WHERE d.withdrawn_at IS NULL AND d.decider_agent_id = agent_id);
END;
$$;
COMMENT ON FUNCTION ob1_approval_actor(jsonb, text) IS
  'Sets ob1.actor from p_actor when given, then returns the key the envelope names: name, agent id (061''s from the envelope, else the registry''s for the name), 046''s registry kind by that id alone (null with no id), the envelope''s scope, and whether a standing declaration names its agent a decider. Raises naming p_what when the envelope names nobody or a name past 200 characters. Migration 174 / SMD-5000.';

-- Why an agent could not approve now, or NULL when it could: of operator kind
-- in the registry, or named by a standing declaration; and holding a key not
-- revoked.
CREATE OR REPLACE FUNCTION ob1_approval_not_live(p_agent uuid)
RETURNS text[]
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(ARRAY_REMOVE(ARRAY[
    CASE WHEN ob1_registry_kind(p_agent, NULL) IS DISTINCT FROM 'operator'
              AND NOT EXISTS (SELECT 1 FROM approval_deciders d WHERE d.withdrawn_at IS NULL AND d.decider_agent_id = p_agent)
         THEN 'not_a_decider' END,
    CASE WHEN NOT EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = p_agent AND k.revoked_at IS NULL)
         THEN 'no_active_key' END], NULL), '{}')
$$;
COMMENT ON FUNCTION ob1_approval_not_live(uuid) IS
  'Why the agent''s approvals are not live now, or NULL when they are: not_a_decider (neither of operator kind in the registry nor named by a standing declaration), no_active_key (it holds no key whose revoked_at is null). Migration 174 / SMD-5000.';

-- The brain's copy of a ticket's text: board-sync's canonical of the issue.
-- present false with a problem and its problem_code when there is none, or it
-- can't be read as the issue's JSON with a string title.
CREATE OR REPLACE FUNCTION ob1_approval_copy(p_issue text,
  OUT present boolean, OUT problem text, OUT problem_code text, OUT title_sha256 text, OUT description_sha256 text,
  OUT copied_at timestamptz, OUT linear_updated_at text)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_src  thought_sources;
  v_json jsonb;
BEGIN
  -- Not `found`: PL/pgSQL's FOUND is that name, and a SELECT INTO sets it.
  present := false;
  SELECT * INTO v_src FROM thought_sources s WHERE s.system = 'linear' AND s.identity = p_issue;
  IF v_src.thought_id IS NULL THEN
    problem := 'board-sync holds no copy of this ticket';
    problem_code := 'no_copy';
    RETURN;
  END IF;
  IF v_src.media_type IS DISTINCT FROM 'application/vnd.linear.issue+json' THEN
    problem := format('board-sync''s copy of this ticket is %s, not the issue''s JSON', left(v_src.media_type, 80));
    problem_code := 'media_type';
    RETURN;
  END IF;
  BEGIN
    v_json := v_src.canonical::jsonb;
  EXCEPTION WHEN others THEN
    problem := 'board-sync''s copy of this ticket is not JSON';
    problem_code := 'not_json';
    RETURN;
  END;
  IF jsonb_typeof(v_json) IS DISTINCT FROM 'object' OR jsonb_typeof(v_json->'title') IS DISTINCT FROM 'string'
     OR (v_json ? 'description' AND jsonb_typeof(v_json->'description') NOT IN ('string', 'null')) THEN
    problem := 'board-sync''s copy of this ticket holds no string title, or a description that is neither text nor null';
    problem_code := 'shape';
    RETURN;
  END IF;
  present := true;
  title_sha256 := encode(sha256(convert_to(v_json->>'title', 'UTF8')), 'hex');
  description_sha256 := encode(sha256(convert_to(COALESCE(v_json->>'description', ''), 'UTF8')), 'hex');
  copied_at := v_src.ingested_at;
  linear_updated_at := CASE WHEN jsonb_typeof(v_json->'updatedAt') = 'string' AND length(v_json->>'updatedAt') BETWEEN 1 AND 40 THEN v_json->>'updatedAt' END;
END;
$$;
COMMENT ON FUNCTION ob1_approval_copy(text) IS
  'The brain''s copy of a ticket''s text, board-sync''s canonical of the issue (thought_sources, system linear, identity the ticket key): sha256 hex of its title and of its description (null as the empty string), when the copy was written and the issue''s updatedAt in it; present false with a problem and its problem_code when there is no copy (no_copy: board-sync has not copied the ticket, or it is outside the boards board-sync reads), or the copy is another media type (media_type), not JSON (not_json) or not the issue''s JSON with a string title (shape). Migration 174 / SMD-5000.';

CREATE OR REPLACE FUNCTION ob1_approval_json(a ticket_approvals)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'id', a.id, 'seq', a.seq, 'issue', a.issue, 'title_sha256', a.title_sha256, 'description_sha256', a.description_sha256,
    'text_copied_at', a.text_copied_at, 'linear_updated_at', a.linear_updated_at, 'policy', a.policy, 'reasons', a.reasons,
    'decider', jsonb_build_object('name', a.decider_name, 'agent_id', a.decider_agent_id, 'kind', a.decider_kind, 'declared', a.decider_declared),
    'approved_at', a.approved_at, 'closed_at', a.closed_at, 'close_reason', a.close_reason, 'closed_by', a.closed_by,
    'withdrawn_by', CASE WHEN a.withdrawn_by_name IS NOT NULL THEN jsonb_build_object('name', a.withdrawn_by_name, 'agent_id', a.withdrawn_by_agent_id) END)
$$;
COMMENT ON FUNCTION ob1_approval_json(ticket_approvals) IS
  'One approval as jsonb: id, seq (the order written, the listing''s cursor), issue, title_sha256, description_sha256, text_copied_at, linear_updated_at, policy, reasons, decider {name, agent_id, kind, declared}, approved_at, closed_at, close_reason, closed_by, withdrawn_by {name, agent_id}. Migration 174 / SMD-5000.';

-- READ COMMITTED alone, checked before a writer reads anything (068's rule),
-- then the ticket's advisory lock.
CREATE OR REPLACE FUNCTION ob1_approval_begin(p_issue text, p_what text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      MESSAGE = format('%s must run under READ COMMITTED; this transaction is %s', p_what, upper(current_setting('transaction_isolation'))),
      HINT = 'Under REPEATABLE READ or SERIALIZABLE its read of the approvals would predate its lock. BEGIN ISOLATION LEVEL READ COMMITTED; then call it.',
      ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:approval:' || p_issue, 0));
END;
$$;
COMMENT ON FUNCTION ob1_approval_begin(text, text) IS
  'Raises, naming p_what, in a transaction above READ COMMITTED, then takes the transaction advisory lock on one ticket''s approvals: an approval write''s reads must postdate its lock. Migration 174 / SMD-5000.';

-- ---------------------------------------------------------------------------
-- The calls
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION approve_ticket(
  p_issue              text,
  p_policy             text DEFAULT NULL,
  p_reasons            text DEFAULT NULL,
  p_title_sha256       text DEFAULT NULL,
  p_description_sha256 text DEFAULT NULL,
  p_actor              jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_issue   text := ob1_work_claim_issue(p_issue);
  v_policy  text := ob1_work_claim_text(p_policy, 100, 'a policy');
  v_reasons text := ob1_work_claim_text(p_reasons, 1000, 'reasons');
  v_pin_t   text := lower(NULLIF(btrim(COALESCE(p_title_sha256, '')), ''));
  v_pin_d   text := lower(NULLIF(btrim(COALESCE(p_description_sha256, '')), ''));
  v_who     record;
  v_copy    record;
  v_open    ticket_approvals;
  v_new     ticket_approvals;
  v_differ  text[];
  v_copy_j  jsonb;
  v_new_id  uuid;
BEGIN
  IF v_pin_t !~ '^[0-9a-f]{64}$' OR v_pin_d !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING MESSAGE = 'approve_ticket: a pinned hash is sha256 as 64 hexadecimal digits', ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM ob1_approval_begin(v_issue, 'approve_ticket');
  SELECT * INTO v_who FROM ob1_approval_actor(p_actor, 'approve_ticket');
  IF v_who.agent_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'APPROVAL_UNATTRIBUTED',
      'message', format('the key %s has no agent id in the registry: an approval names an agent, never a name', v_who.name));
  END IF;
  -- Fail closed: the envelope states the write scope (116's review pass 1: the
  -- server's envelopes state none for a read key).
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('the key %s states no write scope (a read or capture-only key), so it may not approve', v_who.name));
  END IF;
  IF v_who.kind IS DISTINCT FROM 'operator' AND NOT v_who.declared THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NOT_A_DECIDER', 'kind', v_who.kind, 'agent_id', v_who.agent_id,
      'message', format('the key %s (agent %s, of kind %s) is not a decider: an operator key approves, or a key the operator named a decider (declare_approval_decider)', v_who.name, v_who.agent_id, COALESCE(v_who.kind, 'none')));
  END IF;
  -- The live rule's other half, at the write: an agent holding no key not
  -- revoked would write an approval not live from its first read.
  IF NOT EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = v_who.agent_id AND k.revoked_at IS NULL) THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_ACTIVE_KEY',
      'message', format('the key %s''s agent holds no key that is not revoked, so its approval would not be live', v_who.name));
  END IF;
  SELECT * INTO v_copy FROM ob1_approval_copy(v_issue);
  IF NOT v_copy.present THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'NO_BOARD_COPY', 'problem', v_copy.problem_code, 'message', format('%s: %s', v_issue, v_copy.problem));
  END IF;
  v_copy_j := jsonb_build_object('title_sha256', v_copy.title_sha256, 'description_sha256', v_copy.description_sha256,
    'copied_at', v_copy.copied_at, 'linear_updated_at', v_copy.linear_updated_at);
  v_differ := ARRAY_REMOVE(ARRAY[
    CASE WHEN v_pin_t IS NOT NULL AND v_pin_t <> v_copy.title_sha256 THEN 'title' END,
    CASE WHEN v_pin_d IS NOT NULL AND v_pin_d <> v_copy.description_sha256 THEN 'description' END], NULL);
  IF cardinality(v_differ) > 0 THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'TEXT_DIFFERS', 'differs', to_jsonb(v_differ), 'copy', v_copy_j,
      'message', format('%s: the %s you pinned %s not the text board-sync copied at %s', v_issue, array_to_string(v_differ, ' and the '), CASE WHEN cardinality(v_differ) > 1 THEN 'are' ELSE 'is' END, v_copy.copied_at));
  END IF;
  SELECT * INTO v_open FROM ticket_approvals a
   WHERE a.issue = v_issue AND a.decider_agent_id = v_who.agent_id AND a.closed_at IS NULL
   FOR UPDATE;
  IF v_open.id IS NOT NULL
     AND v_open.title_sha256 = v_copy.title_sha256 AND v_open.description_sha256 = v_copy.description_sha256
     AND v_open.policy IS NOT DISTINCT FROM v_policy AND v_open.reasons IS NOT DISTINCT FROM v_reasons
     AND v_open.decider_name = v_who.name AND v_open.decider_kind IS NOT DISTINCT FROM v_who.kind
     AND v_open.decider_declared = v_who.declared THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'approval', ob1_approval_json(v_open), 'replaced', NULL, 'copy', v_copy_j);
  END IF;
  -- Closed first, naming the row that replaces it (its id made here, as the
  -- guard admits one closing write): the partial unique index admits one open
  -- row per decider.
  v_new_id := gen_random_uuid();
  IF v_open.id IS NOT NULL THEN
    UPDATE ticket_approvals SET closed_at = clock_timestamp(), close_reason = 'replaced', closed_by = v_new_id WHERE id = v_open.id;
  END IF;
  INSERT INTO ticket_approvals (id, issue, title_sha256, description_sha256, text_copied_at, linear_updated_at, policy, reasons,
                                decider_name, decider_agent_id, decider_kind, decider_declared, approved_at)
  VALUES (v_new_id, v_issue, v_copy.title_sha256, v_copy.description_sha256, v_copy.copied_at, v_copy.linear_updated_at, v_policy, v_reasons,
          v_who.name, v_who.agent_id, v_who.kind, v_who.declared, clock_timestamp())
  RETURNING * INTO v_new;
  RETURN jsonb_build_object('outcome', 'approved', 'approval', ob1_approval_json(v_new),
    'replaced', CASE WHEN v_open.id IS NOT NULL THEN v_open.id END, 'copy', v_copy_j);
END;
$$;
COMMENT ON FUNCTION approve_ticket(text, text, text, text, text, jsonb) IS
  'A decider approves a ticket for the agent runner: the ticket''s title and description as board-sync copied them, hashed, with the policy and reasons given, stamped with the key from the envelope. Returns {outcome: approved | unchanged | refused, code, message, approval, replaced, copy}. Refused: a key with no agent id (APPROVAL_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY), one neither of operator kind nor a declared decider (NOT_A_DECIDER, with kind and agent_id), one whose agent holds no key not revoked (NO_ACTIVE_KEY), a ticket with no readable copy (NO_BOARD_COPY, with problem: the copy''s problem_code), a pinned hash the copy does not match (TEXT_DIFFERS, with differs). The same approval again is unchanged and writes nothing; another closes the decider''s open one as replaced. Raises on a malformed argument (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 174 / SMD-5000.';

CREATE OR REPLACE FUNCTION withdraw_ticket_approval(p_issue text, p_actor jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_issue text := ob1_work_claim_issue(p_issue);
  v_who   record;
  v_all   boolean;
  v_rows  jsonb;
BEGIN
  PERFORM ob1_approval_begin(v_issue, 'withdraw_ticket_approval');
  SELECT * INTO v_who FROM ob1_approval_actor(p_actor, 'withdraw_ticket_approval');
  IF v_who.agent_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'APPROVAL_UNATTRIBUTED',
      'message', format('the key %s has no agent id in the registry: a withdrawal names an agent, never a name', v_who.name));
  END IF;
  IF v_who.scope IS DISTINCT FROM 'write' THEN
    RETURN jsonb_build_object('outcome', 'refused', 'code', 'READ_ONLY_KEY',
      'message', format('the key %s states no write scope (a read or capture-only key), so it may not withdraw an approval', v_who.name));
  END IF;
  -- An operator withdraws every open approval on the ticket; any other key its
  -- own, decider still or not.
  v_all := v_who.kind = 'operator';
  WITH closed AS (
    UPDATE ticket_approvals a
       SET closed_at = clock_timestamp(), close_reason = 'withdrawn', withdrawn_by_name = v_who.name, withdrawn_by_agent_id = v_who.agent_id
     WHERE a.issue = v_issue AND a.closed_at IS NULL AND (v_all OR a.decider_agent_id = v_who.agent_id)
    RETURNING a.*)
  SELECT COALESCE(jsonb_agg(ob1_approval_json(c) ORDER BY c.seq), '[]'::jsonb) INTO v_rows FROM closed c;
  RETURN jsonb_build_object('outcome', CASE WHEN jsonb_array_length(v_rows) > 0 THEN 'withdrawn' ELSE 'nothing_to_withdraw' END,
    'withdrawn', v_rows,
    'message', CASE WHEN jsonb_array_length(v_rows) = 0 THEN
      format('%s holds no open approval %s', v_issue, CASE WHEN v_all THEN 'by anyone' ELSE format('by the key %s', v_who.name) END) END);
END;
$$;
COMMENT ON FUNCTION withdraw_ticket_approval(text, jsonb) IS
  'Withdraws approvals of a ticket: an operator key every open one, any other key its own. Each closes as withdrawn, naming the key that withdrew it, and stays in the history. Returns {outcome: withdrawn | nothing_to_withdraw | refused, code, message, withdrawn: [approvals]}. Refused: a key with no agent id (APPROVAL_UNATTRIBUTED), an envelope not stating the write scope (READ_ONLY_KEY). Raises on a malformed argument (22023), an envelope naming nobody (42501), above READ COMMITTED (0A000). Migration 174 / SMD-5000.';

-- One approval as the read shows it: the row, whether it is live and why not,
-- and whether its hashes match the brain's copy now.
CREATE OR REPLACE FUNCTION ob1_approval_read(a ticket_approvals, p_title text, p_description text)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT ob1_approval_json(a) || jsonb_build_object(
    'live', n.why IS NULL,
    'not_live', to_jsonb(n.why),
    'matches_copy', CASE WHEN p_title IS NULL THEN NULL ELSE a.title_sha256 = p_title AND a.description_sha256 = p_description END)
    FROM (SELECT CASE WHEN a.closed_at IS NOT NULL THEN ARRAY[a.close_reason] ELSE ob1_approval_not_live(a.decider_agent_id) END AS why) n
$$;
COMMENT ON FUNCTION ob1_approval_read(ticket_approvals, text, text) IS
  'One approval as ticket_approvals shows it: ob1_approval_json''s fields, live (open, its agent a decider now and holding a key not revoked), not_live (replaced or withdrawn when closed, else ob1_approval_not_live''s reasons; null when live), and matches_copy (both hashes equal the copy''s given; null with no copy). Migration 174 / SMD-5000.';

CREATE OR REPLACE FUNCTION ticket_approvals(p_issue text DEFAULT NULL, p_before_seq bigint DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_issue text;
  v_copy  record;
  v_rows  jsonb;
  v_more  boolean;
  v_closed bigint;
  v_last  bigint;
BEGIN
  IF p_issue IS NULL THEN
    -- Every ticket's open approvals, the newest first, each against its own
    -- ticket's copy, a page of 1000 at a time: an approval stays open until
    -- it is replaced or withdrawn, so the open ones only grow, and a reader
    -- that must find every approved ticket (the runner mirroring its label)
    -- pages on with next_before_seq (review pass 5).
    SELECT COALESCE(jsonb_agg(r.j ORDER BY r.seq DESC), '[]'::jsonb), bool_or(r.n > 1000), min(r.seq)
      INTO v_rows, v_more, v_last
      FROM (SELECT a.seq, count(*) OVER () AS n, ob1_approval_read(a, c.title_sha256, c.description_sha256) AS j
              FROM (SELECT * FROM ticket_approvals x WHERE x.closed_at IS NULL AND (p_before_seq IS NULL OR x.seq < p_before_seq)
                     ORDER BY x.seq DESC LIMIT 1001) a
              CROSS JOIN LATERAL ob1_approval_copy(a.issue) c
             ORDER BY a.seq DESC LIMIT 1000) r;
    RETURN jsonb_build_object('issue', NULL, 'copy', NULL, 'approvals', v_rows, 'truncated', COALESCE(v_more, false),
      'next_before_seq', CASE WHEN COALESCE(v_more, false) THEN v_last END);
  END IF;
  IF p_before_seq IS NOT NULL THEN
    RAISE EXCEPTION USING MESSAGE = 'ticket_approvals: p_before_seq pages the listing across tickets; a ticket''s own read takes none', ERRCODE = 'invalid_parameter_value';
  END IF;
  v_issue := ob1_work_claim_issue(p_issue);
  SELECT * INTO v_copy FROM ob1_approval_copy(v_issue);
  -- The open approvals, at most one a decider, and the newest 100 closed: a
  -- decider's re-approvals grow the history without bound, and all of it in
  -- one jsonb would pass the type's size limit and fail every read of the
  -- ticket (review pass 4).
  SELECT COALESCE(jsonb_agg(ob1_approval_read(a, v_copy.title_sha256, v_copy.description_sha256) ORDER BY a.seq), '[]'::jsonb)
    INTO v_rows
    FROM (SELECT * FROM ticket_approvals o WHERE o.issue = v_issue AND o.closed_at IS NULL
          UNION ALL
          (SELECT * FROM ticket_approvals c WHERE c.issue = v_issue AND c.closed_at IS NOT NULL ORDER BY c.seq DESC LIMIT 100)) a;
  v_closed := GREATEST((SELECT count(*) FROM ticket_approvals c WHERE c.issue = v_issue AND c.closed_at IS NOT NULL) - 100, 0);
  RETURN jsonb_build_object('issue', v_issue,
    'copy', CASE WHEN v_copy.present THEN jsonb_build_object('title_sha256', v_copy.title_sha256, 'description_sha256', v_copy.description_sha256,
                                                          'copied_at', v_copy.copied_at, 'linear_updated_at', v_copy.linear_updated_at)
                 ELSE jsonb_build_object('problem', v_copy.problem, 'problem_code', v_copy.problem_code) END,
    'approvals', v_rows, 'history_truncated', v_closed > 0, 'closed_more', v_closed);
END;
$$;
COMMENT ON FUNCTION ticket_approvals(text, bigint) IS
  'A ticket''s open approvals and its newest 100 closed ones, in the order written, each read with live, not_live and matches_copy, closed_more counting the older closed ones left out and history_truncated saying there are any, and the brain''s copy of its text ({title_sha256, description_sha256, copied_at, linear_updated_at}, or {problem, problem_code}); with p_issue NULL, the open approvals on every ticket, the newest first, a page of at most 1000, truncated saying more are open and next_before_seq the p_before_seq that reads the next page (a ticket''s own read refuses p_before_seq, 22023). Takes no actor: a role holding the claims group, and the server and capture groups'' SELECTs on thought_sources, ob1_agent_keys and ob1_agents, reads every approval, reasons included. Raises on a malformed ticket key (22023). Migration 174 / SMD-5000.';

CREATE OR REPLACE FUNCTION declare_approval_decider(p_label text, p_declared boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_label    text := btrim(COALESCE(p_label, ''));
  v_agent    uuid;
  v_standing approval_deciders;
  v_now      timestamptz := clock_timestamp();
  v_declared boolean     := COALESCE(p_declared, true);
BEGIN
  IF v_label = '' OR length(v_label) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'BAD_LABEL');
  END IF;
  -- The key the label names now, by its registry row, made here when the
  -- registry has none (116's declare_priority_source).
  IF v_declared THEN
    INSERT INTO ob1_agents (label) VALUES (v_label) ON CONFLICT (label) DO NOTHING;
  END IF;
  v_agent := (SELECT a.canonical_agent_id FROM ob1_agents a WHERE a.label = v_label);
  PERFORM pg_advisory_xact_lock(hashtextextended('ob1:approval-decider:' || COALESCE(v_agent::text, v_label), 0));
  SELECT * INTO v_standing FROM approval_deciders d
   WHERE d.withdrawn_at IS NULL AND d.decider_agent_id = v_agent
   FOR UPDATE;
  IF v_declared THEN
    IF v_standing.id IS NULL THEN
      INSERT INTO approval_deciders (label, decider_agent_id, declared_at) VALUES (v_label, v_agent, v_now);
    END IF;
  ELSIF v_standing.id IS NOT NULL THEN
    UPDATE approval_deciders SET withdrawn_at = v_now WHERE id = v_standing.id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'label', v_label, 'agent_id', v_agent, 'declared', v_declared,
    'was_declared', v_standing.id IS NOT NULL);
END;
$$;
COMMENT ON FUNCTION declare_approval_decider(text, boolean) IS
  'The operator names the key called label an approval decider (p_declared true, the default) — a new row naming the key''s agent id, the registry''s row for the label, made by the declaration when there is none — or withdraws the standing declaration of the key the label names now (false), which keeps its row with when and suspends the key''s open approvals (not live) until a later declaration revives them; withdraw_ticket_approval closes one for good. Returns {ok, label, agent_id, declared, was_declared}, or {ok: false, error: BAD_LABEL}. The claims group grants SELECT alone on approval_deciders, so the server''s operations cannot call it: it is the operator''s, by psql, as set_agent_kind. Migration 174 / SMD-5000.';
