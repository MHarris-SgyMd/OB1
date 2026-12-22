-- =============================================================================
-- Migration 179: coordinator runs — a row per run of a plugin operation, hook
--                or task as an n8n workflow, and the run's input apart from it
--                (SMD-5500)
-- =============================================================================
--
-- WHY
--   SMD-3477 runs a plugin's operations, webhooks and tasks as n8n workflows
--   the per-brain coordinator starts (docs/brain-coordinator.md, SMD-3215).
--   The REST core opens each run and is its one writer: who called, what for,
--   within which bound, by when, and how it ended. Nothing records a run
--   today. The run's input goes by reference (row 15, decided 2026-12-18):
--   the REST core keeps it, and the workflow's first node fetches it with a
--   one-time handle. It is kept in a table of its own (chosen 2026-12-21), so
--   a run's row holds no brain content. This file makes both tables, and the
--   rules a database can hold of what a run must hold (row 16, decided
--   2026-12-21). The code that opens, resolves and closes a run is SMD-5501's.
--
-- WHAT
--   1. A RUN is one row of coordinator_runs:
--      * id_sha256: sha256 of the run's id, 128 random bits (16 bytes). The id
--        is a bearer secret while the run is open, so its row keeps only the
--        digest (accepted 2026-10-28);
--      * the caller's principal: the key's name, its scope, the sha256 (hex)
--        of its key, its agent id, and the key that carried the call when it
--        was forwarded (`act`). A webhook's and a task's caller is a service
--        principal the core fixes, `hook:<plugin>` or `task:<plugin>`, with no
--        key: such a name, and only such a name, holds no key's digest;
--      * the declaration: its kind (operation, hook or task), its plugin and
--        its name; the bound (the scope the run may act with); the class
--        (`live` or `background`: a hook's or a task's run is background); the
--        deadline;
--      * the parent, for a child run (a chained run);
--      * the state: `open`, or how it closed: `succeeded`, `refused` (the
--        workflow's own refusal), `failed`, `unavailable` (nothing ran) or
--        `outcome_unknown`;
--      * the timings: opened_at; fetched_at, the first time a handle of the
--        run was spent, so whether anything ran is known after the input row
--        is gone (row 16's first invariant); ended_at, when the coordinator
--        reported n8n's end; closed_at;
--      * on failure, a code (a refusal's code, or the failure's) and the
--        failing node's name where n8n's answer gives one (measured
--        2026-12-18: n8n's own answer for a failed run named none). Never a
--        body: each is held to a code's or a name's shape.
--      No column holds brain content, and none is free JSON.
--
--   2. A RUN'S INPUT is one row of coordinator_run_inputs, while its run is
--      open:
--      * the run's digest, and its id in the clear (row 16: a fetch after an
--        `api` restart must still answer it with the run id), held to be the
--        id the digest was taken from;
--      * the input, as the REST core checked it against the declaration;
--      * the run's current handle, as a digest, when it was made, when it was
--        spent, and how many the run has had. A retry is a new execution with
--        a new handle, which replaces the last one: a replaced handle's digest
--        is not kept, so a fetch with it finds nothing.
--
--   3. WHAT THE CONSTRAINTS AND TRIGGERS HOLD, for the owner too, short of
--      DDL that drops or disables a trigger (sentinel ob1:run-closes-once, a
--      CONTRACT SENTINEL, not prose: the 014 convention):
--      * a run is opened open, with nothing of its end, before its deadline
--        and not in the future;
--      * a hook's or a task's run is a root whose caller is its own plugin's
--        service principal, and a run whose caller holds no key is background
--        ("A webhook", "A plugin task");
--      * a run closes once, under READ COMMITTED. After its close, a row
--        changes only to record the coordinator's report of n8n's end, moving
--        forward, or the failing node's name, once; no other change;
--      * an open run past its deadline (by the clock, not the transaction's
--        start) can only be closed: a handle spent or replaced after it is
--        refused, and so is any other change;
--      * what made the run (its id, caller, declaration, bound, class,
--        deadline, parent, opening time) never changes; its fetch time is set
--        once, to the time a handle of its input row was spent; its end's
--        report only moves forward, before the close and after it (a retry's
--        execution ends after the first's); no close, end, handle or spend is
--        recorded in the future, nor a close before the fetch, nor a handle
--        made before the run opened; the opening and the deadline are finite;
--      * a keyed caller's run is bound within the key's scope, and a hook's
--        run is bound capture; a run that closes `unavailable` (nothing ran)
--        had no handle spent (row 16's first invariant);
--      * a refused close carries a code, and a code goes only on a close
--        that did not succeed; the failing node's name only on a failed or
--        unknown outcome, trimmed; a forwarder's agent id only with its name;
--      * a child run's parent is a run already opened (not one a later row of
--        the same statement makes), open and within its deadline, and itself
--        a root (the depth is two); the child is an operation of another
--        plugin, carries its parent's caller and class, its deadline is within
--        the parent's and its bound no wider ("Chained runs", accepted
--        2026-10-28);
--      * only a closed run's row is deleted (retention): every run closes
--        (row 16's fourth invariant), and TRUNCATE is refused on both tables;
--      * closing a run deletes its input row, in the same statement
--        (sentinel ob1:run-input-goes-with-close): the row goes when the run
--        closes, whatever closed it (row 16's fourth invariant);
--      * an input row is written only for a run already opened, open and within
--        its deadline, and changes only to spend its handle or replace it; its
--        run, id and input (compared as text) never change. It is deleted only
--        once its run has closed. Spending a handle stamps the run's
--        fetched_at the first time;
--      * a write to an input row takes a share lock on its run's row, so a
--        close and an input's write are ordered: one never lands beside the
--        other unseen. That holds under READ COMMITTED, so both are refused
--        under REPEATABLE READ and SERIALIZABLE (115's rule): a close there
--        would not see an input committed after its snapshot (review pass 1);
--      * the order the REST core takes locks in is its own (SMD-5501): a close
--        locks the run's row and then deletes its input's, and a spend locks
--        the input's row and then the run's, so a close and a spend at once
--        can deadlock, one of them refused and nothing broken; a close that
--        first locks the input's row (SELECT … FOR UPDATE) avoids it. It also
--        stamps every time with clock_timestamp(), not now(), as the two
--        defaults here do: a transaction's now() can precede a run opened or a
--        handle made since, which the checks refuse, and a sweep refused for
--        one run closes none. The coordinator's report of an end that comes
--        after the deadline and before the close goes in the close (alone,
--        an open run past its deadline refuses it), or after it.
--
--   4. RETENTION. prune_coordinator_runs(p_days, default 7) deletes the
--      closed runs closed more than p_days ago, a root with its children once
--      every child is closed and as old: the REST core runs it, from a setting
--      that names the days (SMD-5501).
--
-- PRIVILEGES
--   The `runs` group (db/grants.mjs ROLE_GRANTS): SELECT, INSERT, UPDATE and
--   DELETE on both tables, the REST core's alone. No other group grants
--   either table, and PUBLIC holds nothing on them, so no other role reads a
--   run's input. A plain `migrate.ts --grant` leaves it out
--   (NAMED_ONLY_GRANT_GROUPS): only a `--groups` that names it issues it, for
--   the REST core's role. Nothing is carried to a role granted before this
--   file: no server calls these tables yet, and SMD-5501's preflight row will
--   name the group. The functions are SECURITY INVOKER with PUBLIC's EXECUTE,
--   as every core function: what gates them is the table grants. The owner,
--   and the stack's REST core, which connects as the owner today, hold every
--   privilege already; the triggers hold their rules for them too, short of
--   DDL: an owner can drop or disable a trigger, which only a REST core
--   connecting as a role of the `runs` group, not the owner, rules out.
--
-- SAFETY
--   Two new tables, their indexes, six triggers and five functions (four the
--   triggers' and the retention); nothing existing is changed. MINOR under
--   MAINTAINING.md's versioning. A run's row holds no brain content; its
--   input's row holds the input until the run closes, in the brain's own
--   store, as every thought is. test-schema [162], test-upgrade [20dh].
--
-- Prerequisites
--   None beyond the Postgres 15+ db/README.md targets (sha256() since 11,
--   CREATE OR REPLACE TRIGGER since 14). Applied by `bun db/migrate.ts`.
--   Re-applied: the tables and their rows are kept, and the functions,
--   triggers and comments are replaced as they were.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- The tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS coordinator_runs (
  id_sha256           bytea       PRIMARY KEY,
  seq                 bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  parent_sha256       bytea       REFERENCES coordinator_runs (id_sha256),
  caller_name         text        NOT NULL,
  caller_scope        text        NOT NULL,
  caller_key_sha256   text,
  caller_agent_id     uuid,
  caller_act_name     text,
  caller_act_agent_id uuid,
  plugin              text        NOT NULL,
  declaration_kind    text        NOT NULL,
  declaration         text        NOT NULL,
  bound               text        NOT NULL,
  class               text        NOT NULL,
  deadline            timestamptz NOT NULL,
  state               text        NOT NULL DEFAULT 'open',
  opened_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  fetched_at          timestamptz,
  ended_at            timestamptz,
  closed_at           timestamptz,
  failure_code        text,
  failure_node        text,
  CONSTRAINT coordinator_runs_id       CHECK (octet_length(id_sha256) = 32 AND (parent_sha256 IS NULL OR octet_length(parent_sha256) = 32)),
  CONSTRAINT coordinator_runs_not_own_parent CHECK (parent_sha256 IS DISTINCT FROM id_sha256),
  CONSTRAINT coordinator_runs_caller   CHECK (caller_name <> '' AND length(caller_name) <= 200 AND caller_name !~ '[[:cntrl:]]'
                                              AND caller_scope IN ('read', 'capture', 'write')
                                              AND (caller_key_sha256 IS NULL OR caller_key_sha256 ~ '^[0-9a-f]{64}$')
                                              AND ((caller_key_sha256 IS NULL) = (caller_name ~ '^(hook|task):[a-z0-9]+(-[a-z0-9]+)*$'))),
  CONSTRAINT coordinator_runs_act      CHECK ((caller_act_name IS NULL OR (caller_act_name <> '' AND length(caller_act_name) <= 200 AND caller_act_name !~ '[[:cntrl:]]'))
                                              AND (caller_act_agent_id IS NULL OR caller_act_name IS NOT NULL)),
  CONSTRAINT coordinator_runs_declaration CHECK (plugin ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(plugin) <= 32
                                              AND declaration_kind IN ('operation', 'hook', 'task')
                                              AND declaration ~ '^[a-z0-9]+([_-][a-z0-9]+)*$' AND length(declaration) <= 200
                                              -- A hook's or a task's run is a root, its caller the service principal of its own plugin.
                                              AND (declaration_kind = 'operation' OR (parent_sha256 IS NULL AND caller_name = declaration_kind || ':' || plugin))),
  CONSTRAINT coordinator_runs_bound    CHECK (bound IN ('read', 'capture', 'write')
                                              -- A keyed caller's run is bound within the key's scope: write covers read and capture.
                                              AND (caller_key_sha256 IS NULL OR bound = caller_scope OR caller_scope = 'write')
                                              -- A hook's run is bound capture ("A webhook").
                                              AND (declaration_kind <> 'hook' OR bound = 'capture')),
  -- Its second term follows from the declaration's and the caller's checks with the third (a hook's or a task's caller
  -- is keyless), and stays to say it.
  CONSTRAINT coordinator_runs_class    CHECK (class IN ('live', 'background') AND (declaration_kind = 'operation' OR class = 'background')
                                              -- Every run a webhook or a task starts, and every run it calls, is background.
                                              AND (caller_key_sha256 IS NOT NULL OR class = 'background')),
  CONSTRAINT coordinator_runs_times    CHECK (isfinite(opened_at) AND isfinite(deadline) AND deadline > opened_at
                                              AND (fetched_at IS NULL OR fetched_at >= opened_at)
                                              AND (ended_at IS NULL OR ended_at >= opened_at)
                                              AND (closed_at IS NULL OR closed_at >= opened_at)
                                              AND (closed_at IS NULL OR fetched_at IS NULL OR closed_at >= fetched_at)),
  CONSTRAINT coordinator_runs_state    CHECK (state IN ('open', 'succeeded', 'refused', 'failed', 'unavailable', 'outcome_unknown')
                                              AND ((state = 'open') = (closed_at IS NULL))
                                              -- `unavailable` says nothing ran, which a spent handle denies (row 16's first invariant).
                                              AND (state <> 'unavailable' OR fetched_at IS NULL)),
  CONSTRAINT coordinator_runs_failure  CHECK ((failure_code IS NULL OR (failure_code ~ '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$' AND length(failure_code) <= 64
                                                                       AND state IN ('refused', 'failed', 'unavailable', 'outcome_unknown')))
                                              AND (state <> 'refused' OR failure_code IS NOT NULL)
                                              AND (failure_node IS NULL OR (failure_node <> '' AND length(failure_node) <= 128 AND failure_node !~ '[[:cntrl:]]'
                                                                       AND failure_node = btrim(failure_node) AND state IN ('failed', 'outcome_unknown'))))
);
COMMENT ON TABLE coordinator_runs IS
  'One row per run of a plugin operation, hook or task as an n8n workflow (SMD-3477): the run id''s sha256, the caller''s principal, the declaration, the bound, the class, the deadline, the parent of a child run, the state, the timings and, on failure, a code and the failing node''s name. No brain content: the input is in coordinator_run_inputs while the run is open. The REST core is the one writer: it opens and closes each run and deletes closed rows past retention (prune_coordinator_runs). A run closes once; an open run past its deadline can only be closed; only a closed run is deleted. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.id_sha256 IS
  'sha256 of the run''s id, 128 random bits (16 bytes). The id is a bearer secret while the run is open, so the row keeps only its digest; the input''s row keeps the id itself until the run closes. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.caller_name IS
  'The caller''s key name, as the REST core authenticated it, or a service principal the core fixes for a webhook''s or a task''s run (hook:<plugin>, task:<plugin>), which alone holds no key digest. A child run carries its parent''s caller. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.caller_key_sha256 IS
  'sha256 (hex) of the caller''s key, as MCP_ACCESS_KEYS holds it and ob1_agent_keys.key_hash names it: what a revocation is checked by at each use. NULL for a service principal alone. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.bound IS
  'The scope the run may act with: the caller''s intersected with the declaration''s (docs/brain-coordinator.md, "Identity"), so a keyed caller''s run is bound within its key''s scope. A hook''s run is bound capture, and reaches its own plugin''s data operations whatever their scope by its declaration''s kind, not by this column ("A webhook"); a check holds a hook''s run to capture. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.fetched_at IS
  'When a handle of the run was first spent, by the fetch of its input; NULL while none was. Set once, to the time a handle of the run''s input row was spent (any other value is refused; the input row''s trigger sets it): what says whether anything ran after the input''s row is gone, and why an unavailable close is refused once it is set. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.ended_at IS
  'When the coordinator last reported n8n''s end of an execution of the run. It only moves forward, before the close and after it (a retry''s execution ends after the first''s, and a report may come after the close). Never in the future. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.failure_code IS
  'On a refusal, its code; on a failure, the failure''s code. A code''s shape alone (upper-case words joined by underscores), never a body. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_runs.failure_node IS
  'The failing node''s name where n8n''s answer gives one (its own answer for a failed run gave none, measured 2026-12-18). A name, at most 128 characters, never a body. Migration 179 / SMD-5500.';

CREATE INDEX IF NOT EXISTS coordinator_runs_open_deadline ON coordinator_runs (deadline) WHERE state = 'open';
COMMENT ON INDEX coordinator_runs_open_deadline IS
  'The open runs by deadline: the runs past their deadline that the REST core must close. Migration 179 / SMD-5500.';
CREATE INDEX IF NOT EXISTS coordinator_runs_closed ON coordinator_runs (closed_at) WHERE state <> 'open';
COMMENT ON INDEX coordinator_runs_closed IS
  'The closed runs by when they closed: retention''s read (prune_coordinator_runs). Migration 179 / SMD-5500.';
CREATE INDEX IF NOT EXISTS coordinator_runs_parent ON coordinator_runs (parent_sha256) WHERE parent_sha256 IS NOT NULL;
COMMENT ON INDEX coordinator_runs_parent IS
  'A run''s children: the chain a status read shows, and retention''s check that a root''s children are all gone with it. Migration 179 / SMD-5500.';

CREATE TABLE IF NOT EXISTS coordinator_run_inputs (
  run_sha256      bytea       PRIMARY KEY REFERENCES coordinator_runs (id_sha256) ON DELETE CASCADE,
  run_id          bytea       NOT NULL,
  input           jsonb       NOT NULL,
  handle_sha256   bytea       NOT NULL,
  handle_made_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  handle_spent_at timestamptz,
  handles_made    integer     NOT NULL DEFAULT 1,
  CONSTRAINT coordinator_run_inputs_id     CHECK (octet_length(run_id) = 16 AND sha256(run_id) = run_sha256),
  CONSTRAINT coordinator_run_inputs_handle CHECK (octet_length(handle_sha256) = 32 AND handles_made >= 1
                                                  AND (handle_spent_at IS NULL OR handle_spent_at >= handle_made_at))
);
COMMENT ON TABLE coordinator_run_inputs IS
  'An open run''s input, kept by the REST core and fetched once per handle by the workflow''s first node (docs/brain-coordinator.md, row 15): the run''s digest and its id in the clear (row 16), the input, and the current handle''s digest, when it was made and spent, and how many the run has had. Written only for an open run within its deadline; changes only to spend or replace the handle; deleted when the run closes, by the close itself. Apart from coordinator_runs so a run''s row holds no content. No group but the REST core''s grants it. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_run_inputs.run_id IS
  'The run''s id, 16 bytes, in the clear until the run closes (decided 2026-12-21, row 16): a fetch after an api restart answers it. Held to be the id coordinator_runs.id_sha256 was taken from. Migration 179 / SMD-5500.';
COMMENT ON COLUMN coordinator_run_inputs.handle_sha256 IS
  'sha256 of the run''s current handle, 128 random bits, live until handle_spent_at is set. A new handle replaces it (a retry''s execution); a replaced handle''s digest is not kept, so a fetch with it finds nothing. Migration 179 / SMD-5500.';

CREATE UNIQUE INDEX IF NOT EXISTS coordinator_run_inputs_by_handle ON coordinator_run_inputs (handle_sha256);
COMMENT ON INDEX coordinator_run_inputs_by_handle IS
  'A fetch finds its run by its handle''s digest alone; one row per handle. Migration 179 / SMD-5500.';

REVOKE ALL ON coordinator_runs, coordinator_run_inputs FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- A run: opened open, closed once, past its deadline only closed
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_coordinator_runs_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  -- What may change while a run is open, and once it closed. Every other
  -- column is held as it was, compared as jsonb so a column a later migration
  -- adds is held without editing a list here (116's review pass 5).
  v_open_moves   text[] := ARRAY['state', 'closed_at', 'fetched_at', 'ended_at', 'failure_code', 'failure_node'];
  v_closed_moves text[] := ARRAY['ended_at', 'failure_node'];
  p coordinator_runs;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: a truncation is refused (every run closes, and only a closed run''s row is deleted: prune_coordinator_runs)',
      ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'open' THEN
      RAISE EXCEPTION USING
        MESSAGE = 'coordinator_runs: an open run''s row is not deleted; close it first',
        ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' OR NEW.closed_at IS NOT NULL OR NEW.fetched_at IS NOT NULL OR NEW.ended_at IS NOT NULL
       OR NEW.failure_code IS NOT NULL OR NEW.failure_node IS NOT NULL THEN
      RAISE EXCEPTION USING
        MESSAGE = 'coordinator_runs: a run is opened open, with nothing of its end',
        ERRCODE = 'check_violation';
    END IF;
    IF NEW.opened_at > clock_timestamp() OR NEW.deadline <= clock_timestamp() THEN
      RAISE EXCEPTION USING
        MESSAGE = 'coordinator_runs: a run is opened before its deadline, and not in the future',
        ERRCODE = 'check_violation';
    END IF;
    IF NEW.parent_sha256 IS NOT NULL THEN
      -- The parent's row, locked so it cannot close while its child opens. Not
      -- found is refused here, not left to the foreign key: that is checked at
      -- the statement's end, when a parent a later row of the same INSERT
      -- makes would stand, its rules never read (review pass 1).
      SELECT * INTO p FROM coordinator_runs WHERE id_sha256 = NEW.parent_sha256 FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run''s parent is a run already opened',
          ERRCODE = 'foreign_key_violation';
      END IF;
      IF p.state <> 'open' OR clock_timestamp() > p.deadline THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run''s parent is open and within its deadline',
          ERRCODE = 'check_violation';
      END IF;
      IF p.parent_sha256 IS NOT NULL THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run cannot open another (the depth is two)',
          ERRCODE = 'check_violation';
      END IF;
      IF NEW.declaration_kind <> 'operation' OR NEW.plugin = p.plugin THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run is an operation of another plugin than its parent''s',
          ERRCODE = 'check_violation';
      END IF;
      IF (NEW.caller_name, NEW.caller_scope, NEW.caller_key_sha256, NEW.caller_agent_id, NEW.caller_act_name, NEW.caller_act_agent_id, NEW.class)
         IS DISTINCT FROM (p.caller_name, p.caller_scope, p.caller_key_sha256, p.caller_agent_id, p.caller_act_name, p.caller_act_agent_id, p.class)
         OR NEW.deadline > p.deadline THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run carries its parent''s caller and class, and its deadline is within the parent''s',
          ERRCODE = 'check_violation';
      END IF;
      -- Its bound is the parent's intersected with its operation's: the same,
      -- or narrower than a write bound (write covers read and capture; read
      -- and capture cover nothing but themselves, server-portable/auth.ts).
      IF NEW.bound <> p.bound AND p.bound <> 'write' THEN
        RAISE EXCEPTION USING
          MESSAGE = 'coordinator_runs: a child run''s bound is no wider than its parent''s',
          ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE.
  -- A close, and an input's write, are ordered by the run's row lock, which
  -- holds only under READ COMMITTED: a close under REPEATABLE READ or
  -- SERIALIZABLE reads its transaction's snapshot, misses an input committed
  -- since, and leaves it (review pass 1; 115's rule).
  IF OLD.state = 'open' AND NEW.state <> 'open'
     AND current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      MESSAGE = format('coordinator_runs: a run is closed under READ COMMITTED; this transaction is %s', upper(current_setting('transaction_isolation'))),
      HINT = 'Under REPEATABLE READ or SERIALIZABLE the close would not see an input written since its snapshot. BEGIN ISOLATION LEVEL READ COMMITTED; then close it.',
      ERRCODE = 'feature_not_supported';
  END IF;
  -- A run whose handle was spent did something, so it closes outcome_unknown
  -- or by its answer, not unavailable (row 16's first invariant): said here,
  -- before the state's check, for the close that waited on a spend's lock.
  IF OLD.state = 'open' AND NEW.state = 'unavailable' AND NEW.fetched_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: a run whose handle was spent closes outcome_unknown or by its answer, not unavailable (something ran)',
      ERRCODE = 'check_violation';
  END IF;
  -- No close or end is in the future.
  IF NEW.closed_at > clock_timestamp() OR NEW.ended_at > clock_timestamp() THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: a close or an end is not recorded in the future',
      ERRCODE = 'check_violation';
  END IF;
  -- ob1:run-closes-once
  IF OLD.state <> 'open' THEN
    IF to_jsonb(NEW) - v_closed_moves = to_jsonb(OLD) - v_closed_moves
       AND (OLD.ended_at IS NULL OR NEW.ended_at >= OLD.ended_at)
       AND (OLD.failure_node IS NULL OR NEW.failure_node IS NOT DISTINCT FROM OLD.failure_node) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: a run closes once; after its close only the end''s report, moving forward, and the failing node''s name, once, are recorded',
      ERRCODE = 'restrict_violation';
  END IF;
  -- fetched_at is set once, to the time a handle of the run's input row was
  -- spent (ob1_coordinator_run_fetched sets it so): a time no spent handle
  -- holds is refused, however the write is made (a trigger depth was no
  -- proof: a temporary table's trigger reaches any depth, review pass 2).
  -- The end's report only moves forward, a retry's execution ending after
  -- the first's.
  IF to_jsonb(NEW) - v_open_moves <> to_jsonb(OLD) - v_open_moves
     OR (NEW.fetched_at IS DISTINCT FROM OLD.fetched_at
         AND (OLD.fetched_at IS NOT NULL
              OR NOT EXISTS (SELECT 1 FROM coordinator_run_inputs i WHERE i.run_sha256 = NEW.id_sha256 AND i.handle_spent_at = NEW.fetched_at)))
     OR (OLD.ended_at IS NOT NULL AND (NEW.ended_at IS NULL OR NEW.ended_at < OLD.ended_at)) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: what made a run never changes, its fetch time is set once, to a spent handle''s, and its end only moves forward',
      ERRCODE = 'restrict_violation';
  END IF;
  IF clock_timestamp() > OLD.deadline AND NEW.state = 'open' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_runs: an open run past its deadline can only be closed',
      ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION ob1_coordinator_runs_guard() IS
  'coordinator_runs'' rules, for the owner too (short of DDL that drops or disables a trigger): a run is opened open, before its deadline and not in the future; a child run''s parent is a run already opened, an open root within its deadline, of another plugin, with the same caller and class, a deadline no earlier and a bound no narrower; what made a run never changes; its fetch time is set once, to a spent handle''s time; its end''s report only moves forward; past its deadline an open run can only be closed; a run is closed under READ COMMITTED, once, after which only the end''s report and the failing node''s name (once) are recorded; no close or end is in the future; only a closed run is deleted; a truncation is refused. Sentinel ob1:run-closes-once. Migration 179 / SMD-5500.';

-- Closing a run deletes its input's row, in the statement that closes it.
CREATE OR REPLACE FUNCTION ob1_coordinator_run_closed()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- ob1:run-input-goes-with-close
  DELETE FROM coordinator_run_inputs WHERE run_sha256 = NEW.id_sha256;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION ob1_coordinator_run_closed() IS
  'Deletes a run''s input row as the run closes, in the same statement: the row goes when the run closes, whatever closed it (docs/brain-coordinator.md, row 16). Sentinel ob1:run-input-goes-with-close. Migration 179 / SMD-5500.';

CREATE OR REPLACE TRIGGER coordinator_runs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON coordinator_runs
  FOR EACH ROW EXECUTE FUNCTION ob1_coordinator_runs_guard();
CREATE OR REPLACE TRIGGER coordinator_runs_no_truncate
  BEFORE TRUNCATE ON coordinator_runs
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_coordinator_runs_guard();
CREATE OR REPLACE TRIGGER coordinator_runs_input_goes
  AFTER UPDATE OF state ON coordinator_runs
  FOR EACH ROW WHEN (OLD.state = 'open' AND NEW.state <> 'open')
  EXECUTE FUNCTION ob1_coordinator_run_closed();

-- ---------------------------------------------------------------------------
-- A run's input: written for an open run, its handle spent or replaced
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ob1_coordinator_run_inputs_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_state    text;
  v_deadline timestamptz;
  v_opened   timestamptz;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_run_inputs: a truncation is refused (an input''s row goes when its run closes)',
      ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- Its run closed, or its run's row already gone (retention's cascade).
    SELECT state INTO v_state FROM coordinator_runs WHERE id_sha256 = OLD.run_sha256;
    IF FOUND AND v_state = 'open' THEN
      RAISE EXCEPTION USING
        MESSAGE = 'coordinator_run_inputs: an open run''s input is not deleted; it goes when the run closes',
        ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- INSERT or UPDATE: the run's row locked, so a close waits for this write
  -- (and this write, for a close, then reads the run closed). That order
  -- holds under READ COMMITTED alone, as the close's (review pass 1).
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      MESSAGE = format('coordinator_run_inputs: a run''s input is written under READ COMMITTED; this transaction is %s', upper(current_setting('transaction_isolation'))),
      HINT = 'Under REPEATABLE READ or SERIALIZABLE a close could miss it. BEGIN ISOLATION LEVEL READ COMMITTED; then write it.',
      ERRCODE = 'feature_not_supported';
  END IF;
  SELECT state, deadline, opened_at INTO v_state, v_deadline, v_opened FROM coordinator_runs WHERE id_sha256 = NEW.run_sha256 FOR SHARE;
  IF NOT FOUND THEN
    -- Refused here, not left to the foreign key, which is checked at the
    -- statement's end, when a run the same statement makes would stand.
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_run_inputs: an input is written for a run already opened',
      ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_state <> 'open' OR clock_timestamp() > v_deadline THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_run_inputs: an input is written only for an open run within its deadline',
      ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.handle_spent_at IS NOT NULL OR NEW.handles_made <> 1 OR NEW.handle_made_at > clock_timestamp() OR NEW.handle_made_at < v_opened THEN
      RAISE EXCEPTION USING
        MESSAGE = 'coordinator_run_inputs: a run''s input is written with its first handle, live, made after the run opened and no later than now',
        ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- The input compared as text: jsonb's equality takes 1 and 1.00 as one value.
  IF (NEW.run_sha256, NEW.run_id, NEW.input::text) IS DISTINCT FROM (OLD.run_sha256, OLD.run_id, OLD.input::text) THEN
    RAISE EXCEPTION USING
      MESSAGE = 'coordinator_run_inputs: a run''s input and id never change',
      ERRCODE = 'restrict_violation';
  END IF;
  -- Spend the handle: its spent time set, nothing else.
  IF OLD.handle_spent_at IS NULL AND NEW.handle_spent_at IS NOT NULL AND NEW.handle_spent_at <= clock_timestamp()
     AND (NEW.handle_sha256, NEW.handle_made_at, NEW.handles_made) IS NOT DISTINCT FROM (OLD.handle_sha256, OLD.handle_made_at, OLD.handles_made) THEN
    RETURN NEW;
  END IF;
  -- Replace it: a new digest, made no earlier, live, counted.
  IF NEW.handle_sha256 <> OLD.handle_sha256 AND NEW.handle_spent_at IS NULL
     AND NEW.handle_made_at >= OLD.handle_made_at AND NEW.handle_made_at <= clock_timestamp() AND NEW.handles_made = OLD.handles_made + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    MESSAGE = 'coordinator_run_inputs: a run''s input changes only to spend its handle, once, or to replace it with a new one, neither in the future',
    ERRCODE = 'restrict_violation';
END;
$$;
COMMENT ON FUNCTION ob1_coordinator_run_inputs_guard() IS
  'coordinator_run_inputs'' rules, for the owner too (short of DDL that drops or disables a trigger): written under READ COMMITTED, only for a run already opened, open and within its deadline, with its first handle live, under a share lock on the run''s row; its run, id and input (as text) never change; it changes only to spend its handle once or replace it with a new live one, neither in the future, a handle made no earlier than its run opened; deleted only once its run has closed; a truncation refused. Migration 179 / SMD-5500.';

-- A spent handle stamps its run's first fetch.
CREATE OR REPLACE FUNCTION ob1_coordinator_run_fetched()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE coordinator_runs SET fetched_at = NEW.handle_spent_at
   WHERE id_sha256 = NEW.run_sha256 AND fetched_at IS NULL;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION ob1_coordinator_run_fetched() IS
  'Stamps coordinator_runs.fetched_at the first time a handle of the run is spent, so whether anything ran is known after the input''s row is gone (docs/brain-coordinator.md, "What a run must hold"). Migration 179 / SMD-5500.';

CREATE OR REPLACE TRIGGER coordinator_run_inputs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON coordinator_run_inputs
  FOR EACH ROW EXECUTE FUNCTION ob1_coordinator_run_inputs_guard();
CREATE OR REPLACE TRIGGER coordinator_run_inputs_no_truncate
  BEFORE TRUNCATE ON coordinator_run_inputs
  FOR EACH STATEMENT EXECUTE FUNCTION ob1_coordinator_run_inputs_guard();
CREATE OR REPLACE TRIGGER coordinator_run_inputs_fetched
  AFTER UPDATE OF handle_spent_at ON coordinator_run_inputs
  FOR EACH ROW WHEN (OLD.handle_spent_at IS NULL AND NEW.handle_spent_at IS NOT NULL)
  EXECUTE FUNCTION ob1_coordinator_run_fetched();

-- ---------------------------------------------------------------------------
-- Retention
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION prune_coordinator_runs(p_days integer DEFAULT 7)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_cut timestamptz;
  v_n   integer;
BEGIN
  IF p_days IS NULL OR p_days < 1 THEN
    RAISE EXCEPTION USING
      MESSAGE = format('prune_coordinator_runs: p_days is a whole number of days, at least 1, not %s', coalesce(p_days::text, 'NULL')),
      ERRCODE = 'invalid_parameter_value';
  END IF;
  v_cut := now() - make_interval(days => p_days);
  -- A closed run closed before the cut, unless a child of it is open or
  -- closed since: a root goes with its children, in one statement, so the
  -- parent's foreign key is met at its end.
  DELETE FROM coordinator_runs r
   WHERE r.state <> 'open' AND r.closed_at < v_cut
     AND NOT EXISTS (SELECT 1 FROM coordinator_runs c
                      WHERE c.parent_sha256 = r.id_sha256 AND (c.state = 'open' OR c.closed_at >= v_cut));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION prune_coordinator_runs(integer) IS
  'Retention: deletes the runs closed more than p_days ago (default 7; at least 1), a root once every child of it is closed and as old, and answers how many. Open runs are never deleted. Run by the REST core, from a setting that names the days (SMD-5501). Migration 179 / SMD-5500.';
