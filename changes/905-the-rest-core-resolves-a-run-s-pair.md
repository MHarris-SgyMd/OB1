# 905. The REST core resolves a run's pair to its bounded caller — PR 1 of SMD-5501's two (SMD-5501)

PR 1 of SMD-5501. The run path (SMD-3477; `docs/brain-coordinator.md`) has n8n call the brain with its plugin's standing `run` key and a run's id. Migration 180 (SMD-5500) built the tables, and nothing used them. This PR opens a run, serves its input, and resolves the pair. PR 2 closes runs, makes a retry's handle and sweeps the runs nothing closes.

**Decided by the maintainer on 2026-12-24,** each from named options (SMD-5501's comment of that day):

1. **Which plugin a `run` key serves is registry metadata**: its agent's `ob1_agents.metadata.plugin`. Declined: a name rule, `run-<plugin>` (the author's recommendation), and a fourth field on the key line. Provisioning writes it for a real brain (SMD-5675).
2. **A run nothing else closes is closed by a sweep in the REST core at its deadline.** That is PR 2's.
3. **Nothing accepted commits after the close**: each call holds the run's row `FOR SHARE` until its writes commit. Declined: a check at the call's start alone.
4. **Two executions never both act**: `x-brain-run` carries the run's id and the execution its fetch answered, and a stale execution is refused. Declined: no fence, and leaving it to SMD-5504.

Taken by the author, not objected to: `actor_context.run` holds the run id's sha256, not the id, which is a bearer secret while the run is open. The record had proposed this.

**What changed.**

- **`server-portable/core/runs.ts`** (new).
  - `openRun` mints the run's id and first handle (128 random bits each). It bounds the run with `boundOf`, the bound a handler's `ctx.call` is held to, over the declaration as the enabled plugin declares it. It refuses a declaration no enabled plugin has, and a key that does not cover it.
  - `runRefusalOf` says why a pair may not act now.
  - `runBound` is the run's bound for a call: its row's scope, narrowed by its declaration now.
  - `runPrincipal` is the pair's principal: the run's caller as the subject, its scope that bound's, `act` the `run` key, and `run` the run's digest.
- **The store** (`store.ts`, `store-sql.ts`):
  - `openRun` writes the run's row and its input in one transaction.
  - `fetchRunInput` spends the handle in the transaction that reads it, deciding every refusal first.
  - `runStanding` reads a run, its caller's revocation and the key's plugin fresh.
  - `withRunHeld` makes a call with the row held, on a pool of its own as large as the store's, so held calls and the writes they make never wait on each other in a cycle. It turns a role's `idle_in_transaction_session_timeout` off for the hold.
- **`rest/app.ts`.**
  - Run calls come in on the run listener alone (SMD-5670's door; the main listener refuses them, `RUN_LISTENER_ONLY`). There `caller()` sends a request carrying `x-brain-run` to `runCaller`, on the core operations' routes alone. Every other route that reads a caller refuses it (`CALL_NOT_DECLARED`) and reads nothing. The run door serves a run's id only under `/v1/`, the standing route aside, so the routes that read no caller (a keyed `/health`, `/openapi.json`, a webhook, the standing route) are refused there (`RUN_CALLS_ONLY`), as SMD-5670 said of the run listener. A `run` key with no run id is no run call: the run listener refuses it (`RUN_CALLS_ONLY`), and the main listener reads it as no caller (401), as SMD-5670 has it.
  - `runCaller` reads the `run` key's own standing first, then the run. It also asks whether the key list still stands by the caller: a keyed caller's key must still be listed at a scope that covers the run's bound.
  - A run's call must be one its declaration lists (`CALL_NOT_DECLARED`) within the bound's scope (`FORBIDDEN`). It carries its plugin, as `ctx.call` does. It is made with the row held and the run read again under the hold.
  - A run is answered as its caller's own key would be, never whole as the forwarder is.
  - `POST /v1/run-input` is the fetch: the handle in the body alone, answered with the input and `run`, the pair's value (`<id>.<execution>`).
  - The OpenAPI document lists the route and the `run` scheme.
- **The audit:** `Principal.run` and `Actor.run`, written by `actorOf` into `actor_context.run`. No column changes.
- **Refusals, each its own code:**
  - `RUN_ID_ALONE` (401): a run's id with no `run` key beside it. The `run` key alone is no run call: SMD-5670's `RUN_CALLS_ONLY`, or 401 on the main listener;
  - `NO_SUCH_RUN`: an unknown or closed run, or a value of another shape;
  - `RUN_HOLD_LOST` (500, no retry): the hold ended under a call already begun. The operation's own fault there is answered as it is for a key, and a hold not taken is 503 `STORE_UNAVAILABLE`, retryable;
  - `RUN_PAST_DEADLINE`, `RUN_SUPERSEDED`, `RUN_CALLER_REVOKED` (401);
  - `RUN_KEY_NO_PLUGIN`, `RUN_WRONG_PLUGIN`, `RUN_DECLARATION_GONE` (403);
  - the fetch's own: `NO_SUCH_HANDLE` (404) and `HANDLE_SPENT` (409).
- **Docs:** `docs/brain-coordinator.md` ("An interactive tool call", "Credentials", "Identity", "Data", "What a run must hold", "Failure and limits", "Order", "Not decided here"), `db/README.md` and `db/grants.mjs`'s note on the `runs` group, `server-portable/README.md`'s pool caveat, `rest-client/README.md` on `run_input`, `core/bound.ts`'s header, and `auth.ts`'s note on the `run` scope, synced to the vendored copies.

**Narrower than the record, by design.**
- A run reaches the core operations its declaration lists. Another plugin's operations wait on SMD-5498 PR 2, and data operations on the record's step 3.
- Nothing opens a run outside the suites until SMD-5503 (operations) and SMD-5504 (tasks).
- The `runs` grant's preflight row is PR 2's. A REST core whose role lacks the group answers a run's fetch and calls `STORE_UNAVAILABLE`, and nothing else changes for it.

**What a hold cannot stop.** A held call's writes go through the REST core's pool, not the hold's connection. If the hold's session ends while the call runs, the call goes on, and its write may commit after a close. Such a call is answered `RUN_HOLD_LOST`, which offers no retry. The deadline is checked as a call begins, and a detached job's own rows (`scan_thoughts`) are written after the hold.

**Not done here** (PR 2):
- closing a run, and the coordinator's report of an end;
- a retry's handle;
- the sweep, and `OB1_RUN_RETENTION_DAYS`.

Left to PR 2 by review pass 1:
- A new handle writes the input's row alone. So an execution's calls already begun go on after it, and only later ones are refused.
- A close takes the input's row, then the run's, and waits there for held calls. A close or a sweep on the store's pool needs a lock timeout or a pool of its own, or waiting closes can fill the pool the held calls write through.
- A close that waits stamps `closed_at` as it starts.

Left to the next builders by review pass 3:
- **The sweep and a held call.** The deadline is checked as a call begins, and the hold has no bound. A sweep that meets a call still held past the deadline either waits, so the run closes late, or ends the hold, which lets the call commit after the close. PR 2 decides which, and says so.
- **The coordinator is on `data` and `egress`, not `runs`.** It calls the main listener, which refuses any request carrying `x-brain-run`. So its report of an end and its ask for a retry's handle carry the run in the body, as its digest where the id is not needed.
- **No request line names a run.** A run's call logs its caller's name, like the caller's own call. Tying a run's refusals to its row is PR 2's or SMD-5504's to add.
- **SMD-5503** holds a manifest's deadline to `RUN_DEADLINE_MAX_S` as it loads. It also answers an `openRun` throw by its cause: a refused caller or deadline is the caller's bug, and a store fault is `UNAVAILABLE`.

**Tests.** test-plugins-sql [7b] runs every Verify line of SMD-5501 this PR carries against Postgres:
- the bound of a write key's run of a read operation;
- each refusal, the fetch's among them;
- a revoked `run` key at a call and at a fetch;
- a revocation mid-run, and a caller's key not listed, or listed below the run's bound;
- five fetches at once with one handle;
- a call that meets its run's close at the hold, refused and writing nothing;
- a hold ended under a slow call, answered `RUN_HOLD_LOST`;
- a capture through a run answered as a capture key's, and one under its hook's source;
- the deadline;
- a newer handle superseding an execution;
- a closed run;
- the hold keeping a close waiting while another call goes on;
- the audit row of a capture through a hook's run;
- every input, a string, an array and an object, coming back as it went in.

test-rest [18], over a stub core, covers what no shipped manifest can reach:
- a listed call past the run's bound;
- a declaration narrowed or widened since the run opened;
- the run read again under the hold;
- a caller unlisted or narrowed;
- a hold lost under a begun call.

[7b] makes its run calls through a run-listener server, as api.ts serves it. It also checks that the main listener refuses a pair and a fetch. SMD-5670's test-rest [17] now expects the answers its placeholders left to this ticket: the fetch reads its body, and whoami refuses a run's id (`CALL_NOT_DECLARED`), as CI's run-listener smoke now does too. Its stop test holds a fetch whose body trickles in, in place of a search that a run's id no longer lets through. The REST client is regenerated, with `run_input` among the REST core's own operations.

**Tidied while the files were open.** After three review passes, a tidy read of the PR's sources, tests and prose: comments and messages said plainer and true to the code, one home for an error message, and a helper where a test set both reads seven times. Nothing a client reads or a test compares changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A run was answered whole, as the forwarder is: a capture-bound run was told the tags, the egress gate's reasons and refusals whole | cold-read, run-it | `forwarded()`: `act` without `run` |
| 1 | A hold's session ending under a call answered 503 retryable while the call went on and committed after the close | cold-read, run-it | the call waited out and answered `RUN_HOLD_LOST`, no retry; the idle timeout off for the hold; the limit stated |
| 1 | A run's call dropped its plugin, so a workflow was refused a source its handler may use | cold-read | the plugin passed as `ctx.call` passes it |
| 1 | A caller's key taken out of the key list, or narrowed, kept acting through its runs | cold-read, run-it | the key list read at each call and fetch |
| 1 | `openRun` trusted the declaration it was handed | run-it | it reads the enabled plugin's |
| 1 | The principal's scope was the row's bound, not the bound narrowed by the declaration now | automated | `runPrincipal` takes the call's bound |
| 1 | The re-check under the hold, a revoked `run` key, concurrent fetches and the principal's scope were untested | run-it, mutant | the [7b] and test-rest [18] cases above |
| 1 | Prose claimed a new handle ends an execution's calls already begun, and that held calls never wait on each other | cold-read | said as built |
| 1 | A revoked `run` key with a malformed `x-brain-run` was told NO_SUCH_RUN; the fetch read a forwarder slot as nothing | cold-read, run-it | the key's standing first; the slot refused |
| merge | Main's SMD-5670 put run calls on a run listener of their own, and a `run` key alone on the main listener is no caller there; `RUN_KEY_ALONE` could no longer be reached | automated | a run key read beside a run's id alone; `RUN_KEY_ALONE` dropped; the suites made their run calls through the run door |
| 2 | An operation's own fault inside the hold was answered RUN_HOLD_LOST, no retry, where a key's call is told its route's fault | cold-read, run-it | the fault kept apart from the hold's and answered as for a key |
| 2 | A hold that could not be taken was answered as an operation's fault, though nothing ran | cold-read, run-it | 503 STORE_UNAVAILABLE, retryable |
| 2 | The run listener served a run's id at routes that read no caller: a webhook, a keyed /health, /openapi.json, the standing route | cold-read, run-it | the run door serves a run's id under `/v1/` alone, the standing route aside |
| 2 | The OpenAPI document named no run call on the core routes | cold-read | each core route's 401, 403, 500 and 503 name the pair's codes, and an `x-brain-run` scheme |
| 2 | Two [7b] cases waited fixed times, so a slow run could pass them without exercising the hold | cold-read | each waits on what pg_stat_activity shows |
| 2 | Six paths no suite held: the idle timeout, the hold's own pool, the old single key, the fetch's forwarder refusal and body limit, a revoked run key beside a malformed id | run-it, mutant | a case each in [7b] and test-rest [18] |
| 3 | The hold locked the run's row and read the input's in one statement, which reads the input row's count of handles from before its lock wait: a call waiting while PR 2 made a handle would pass as the old execution | walkthrough | the lock and the read as two statements; a case holds it |
| 3 | An input holding a NUL or a lone surrogate, which a handler takes, made `openRun` throw: jsonb refuses them in a value | walkthrough | the input kept as its JSON text, in a jsonb string; [7b]'s round trip holds both |
| 3 | `openRun` would open a root run for a run's own pair | walkthrough | refused: a child run is SMD-5506's |
| 3 | The record never said who closes a run nothing else closes, nor what a run key's metadata must be and when; three sentences were stale | walkthrough | `docs/brain-coordinator.md` says each, and "Left to the next builders" names what they meet |
| 3 | Nothing said a REST core makes at most `OB1_PG_POOL` run calls at once, each holding a connection through its model calls, nor that the hold doubles its connection budget | run-it | the record's "Identity" and the README's pool caveat say both |
| 3 | No suite held the hold's pool to its size, nor a run's call's request line to its caller's name | run-it, mutant | a case each in [7b] and test-rest [18] |
| 3 | A `run` key revoked while in use acts until the registry's cache lets go of it, as every key does | run-it | said in the record, beside the caller's revocation, which is read fresh |
