# 877. Coordinator runs: the table every run's row lives in, and its input beside it (SMD-5500)

The first build step of SMD-3477's runs (`docs/brain-coordinator.md`, "Order", step 2). SMD-5501 opens, resolves and closes runs in the REST core and adds preflight's row for the group.

**Why.** The run path needs a row per run that the REST core alone writes, and nothing recorded a run. A run's input goes by reference (row 15, decided 2026-12-18), into a table of its own (chosen 2026-12-21) so a run's row holds no content. The seven invariants of "What a run must hold" (row 16, decided 2026-12-21) name what the build must guarantee; this file holds the ones a database can.

**What it adds (migration 180).**
- **`coordinator_runs`:**
  - the run id's sha256 (the id is 16 random bytes, a bearer secret while the run is open);
  - the caller's name, scope, key digest, agent id and forwarder. `hook:<plugin>` and `task:<plugin>` are service principals, and only they have no key digest;
  - the declaration's kind, plugin and name, the bound, the class (a hook's or task's run is `background`), the deadline and the parent;
  - the state: `open`, then `succeeded`, `refused`, `failed`, `unavailable` or `outcome_unknown`;
  - `opened_at`, `fetched_at` (the first handle spent), `ended_at` (the coordinator's last report of n8n's end) and `closed_at`;
  - on failure, a code and the failing node's name, each held to its shape. Never a body.
- **`coordinator_run_inputs`:** the run's digest; its id in the clear (row 16, invariant 5), held to be the id the digest was taken from; the input; and the current handle's digest, when it was made and spent, and how many the run has had.
- **The constraints and triggers (sentinels `ob1:run-closes-once` and `ob1:run-input-goes-with-close`), for the owner too, short of DDL that drops or disables a trigger:**
  - a run opens open, before its deadline and not in the future;
  - a hook's or task's run is a root whose caller is its own plugin's service principal, and a keyless caller's run is background;
  - a child's parent is a run already opened, an open root within its deadline. The child is of another plugin, has the same caller and class, its deadline is no later than the parent's and its bound no wider;
  - what made a run never changes;
  - its `fetched_at` is set once, to the time a handle of its input row was spent, however the write is made, and its end's report only moves forward, before the close and after it;
  - a keyed caller's run is bound within its key's scope, a hook's run is bound capture, and a run whose handle was spent cannot close `unavailable`;
  - no close, end, handle or spend is in the future, nor a close before the fetch, nor a handle made before the run opened; the opening and the deadline are finite;
  - an open run past its deadline, by the clock, can only be closed;
  - a run closes once, under READ COMMITTED, and after that only the end's report, moving forward, and the node's name, once, are recorded;
  - closing a run deletes its input row in the same statement;
  - an input row is written only for a run already opened, open and within its deadline, under READ COMMITTED and a share lock on the run's row, and changes only to spend or replace its handle, its input compared as text. A spend stamps `fetched_at` the first time;
  - only a closed run is deleted;
  - TRUNCATE is refused on both tables.
- **Retention.** `prune_coordinator_runs(days)`, 7 days by default: a root goes once every child of it is closed and as old.
- **Grants.** The `runs` group: the four DML verbs on both tables. No other group lists them, and PUBLIC holds nothing on them. A plain `migrate.ts --grant` leaves it out (`NAMED_ONLY_GRANT_GROUPS`, new): only `--groups` naming `runs` issues it. Nothing is carried to a role granted before 180.

**Left to SMD-5501.**
- How a run that nothing else closes gets closed.
- Fencing an earlier execution (proposed: an execution id). `handles_made` already numbers a run's handles, so it can number executions without a new column.
- The handle's wiring. A replaced handle's digest is not kept, so a fetch with it finds nothing.
- The order of locks: a close locks the run's row then the input's, a spend the reverse, so the two at once can deadlock (one refused, nothing broken) unless the close locks the input's row first.
- Opening a run and writing its input in one transaction, so no open run lacks an input row.
- Stamping every time with `clock_timestamp()`, not `now()`, as the two defaults do: a transaction's `now()` can precede a run opened or a handle made since, and a sweep refused for one run closes none.
- Granting the REST core's role `runs` by `--groups`: the remedies that tell the server's role to take a plain `--grant` (`server-portable/preflight.ts`, `server-portable/agents.ts`, `deploy/README.md`, `docs/open-brain-assistant-gpt-context.md`, `db/tier.ts`) leave it out now, which matters once the REST core calls these tables and connects as a role other than the owner. The stack's `api` connects as the owner today.
- Replacing a spent handle only for an idempotent declaration: no column says which declarations are, so the REST core's retry carries the check.
- Writing a late end's report with `greatest(ended_at, …)`, since it only moves forward; a report past the deadline on an open run lands with the close itself.
- Writing a hook's principal with a NULL key digest (`hookPrincipal` gives `""`), and capping a workflow's refusal code at 64 characters, as the table does (the manifest's `REFUSAL_CODE` caps none).
- Saying in the record whether a child run repeats its parent's forwarder (`caller_act_*`), as the table holds it now, or the audit's `act` names the `run` key alone.

**Tests.** test-schema [163], test-upgrade [20dh].

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A plain `migrate.ts --grant`, which the repo tells operators to give every role, issued the new `runs` group too, so a capture role could read every run's input and run id | cold-read | `NAMED_ONLY_GRANT_GROUPS` (`runs`): a plain grant leaves it out, `--groups` must name it; test-upgrade [20dh] runs both |
| 1 | A close at REPEATABLE READ whose snapshot predated an input's commit left that input on the closed run: the share lock orders the two under READ COMMITTED alone | run-it | the close and an input's write refused above READ COMMITTED (115's rule); a [163] row |
| 1 | A multi-row `INSERT` naming a child before its parent, or a CTE writing an input before the run it opens, skipped every rule on the parent or run: the guard left a missing row to the foreign key, which Postgres checks at the statement's end | run-it | both guards refuse a missing parent or run themselves; a [163] row |
| 1 | Every time was the writer's: a run could open past its deadline, `fetched_at` could be written directly, and a handle spent in 2099 | run-it | no time in the future, a run opened before its deadline, `fetched_at` the input trigger's alone; a [163] row |
| 1 | The input's guard compared jsonb by value, so `1` rewritten as `1.00` passed as no change | run-it | compared as text; a [163] row |
| 1 | The record's rules on callers were not held: a task opened by a user's key, a hook by another plugin's principal, a keyless live run, a child wider than its parent's bound | cold-read | two constraints and a guard line; a [163] row |
| 1 | `ended_at` was set once while the run was open, so a retry's end could not be recorded | cold-read | it moves forward while open, set once after the close; a [163] row |
| 1 | The unique index and a CHECK constraint shared the name `coordinator_run_inputs_handle`; the record still said every handle's digest is kept; a hook name past 64 characters could not open a run, though manifests do not cap one | cold-read | index renamed `_by_handle`; the record's "Data" says what is kept; the cap is 200 |
| 2 | `fetched_at` could be forged: pass 1 let a write through one trigger level down, and a temporary table's trigger reaches any depth, so an unfetched run could read as fetched | cold-read | `fetched_at` must equal a spent handle's time on the input row; a [163] row does it through a temporary table's trigger |
| 2 | A run whose handle was spent could close `unavailable`, the answer that says nothing ran and tells the caller to retry | walkthrough | a check on the state |
| 2 | A keyed caller's run could be bound wider than its key (a read key's run bound write), so the child-bound rule held nothing in a keyed chain | cold-read | a check on the bound |
| 2 | After the close, the end's report could only fill a NULL, so a retry's later end had no home | walkthrough | it moves forward after the close too |
| 2 | Infinite times and out-of-order ones were taken: an infinite deadline, a close before the fetch, a handle made before its run opened (whose spend then failed); a [163] row added a key where it meant to change 1 to 1.00 | cold-read | `isfinite`, two order checks; the row dropped (the 1.00 row holds it) |
| 3 | A plain `--grant` was still said to issue every group in three README sentences, the grants module's header and two test labels; the record still called the handle's digest proposed; the grant's output did not say `runs` was left out | cold-read | each reworded; the output names what a plain grant does not issue |
| 3 | The two time defaults were the transaction's `now()`, so a run opened at the clock and its input left to the default, in one transaction, was refused; the `runs`-role row stamped with `now()` and failed once they were | cold-read | both defaults `clock_timestamp()`; the row stamps by the clock, as the header tells the REST core to |
| 3 | An `unavailable` close after a spend failed on a raw check, the error the REST core meets when its close waited on the spend; a hook's run could be bound wider than capture; the header left out the failure rules | cold-read | a named refusal; a check on a hook's bound; the header lists them |
| 3 | A child closed after its parent, and retention's late child, were never asserted; a delete row matched nothing and proved nothing; the past-deadline row had 400 ms for two round trips | cold-read | both asserted; the row dropped; 1.5 s |
| 3 | Pass 1's future-time check masked spend-once: the row spending a handle again wrote a future time, so with spend-once removed it still passed; the original nineteen mutants, rerun on the file as it stands, found it | mutant | the row spends again at the clock |
| tidy | Text three passes left behind: the guard's COMMENT ON said the end's report is recorded once after the close, which it moves forward; [163]'s header and two of its messages said so too, one comment stated the child's deadline rule backwards and one message named a check the guard now answers before; two sentences outside the slices still said a plain grant issues every group; the header's prerequisite named Postgres 11 for a file whose triggers need 14 | cold-read | 29 items from two readers by slice and 2 of mine, each shown to change no code: the SQL's comment-stripped text differs in the one COMMENT ON string, the suites' transpiled text in their messages alone |
