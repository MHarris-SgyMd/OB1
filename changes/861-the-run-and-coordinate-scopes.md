# 861. The `run` and `coordinate` scopes — two keys no caller holds, refused everywhere until runs are built (SMD-5499)

The first child of SMD-3477 to land, its work item 2's scopes half. The dispatch key and the trigger key are not brain keys; they go with the dispatch (SMD-5504).

**What changed.**
- **The scopes.** `server-portable/auth.ts` names six scopes:
  - `CLIENT_SCOPES` (read, write, capture) are the scopes a caller may hold.
  - `SERVICE_SCOPES` (forward, run, coordinate) are the scopes the stack's own services hold.
  - `isClientScope` tells the two apart. Every place that asked `scope !== "forward"`, or `CLIENT_SCOPES.includes(scope)`, now asks it: the registry's `recordedScope`, the REST core's caller digests, preflight's client count and the worker bootstrap's key match.
  - `ClientScope` is the type of an operation's scope (`PluginScope`), of a tool's group (`ToolScope`) and of a token's key scope (`keyScopeOf`), so a service's scope can't be named there.
- **Refused everywhere.** The core servers admit `CLIENT_SCOPES` and the forwarder slot admits `forward` alone, so both new keys are refused like an unknown key:
  - at the core routes and the plugin routes (401);
  - in the forwarder slot (401, credential forwarder), including `POST /v1/callers/standing`;
  - on the health surface, which answers liveness.

  `UNLOCKS` gives each no tool. A plugin manifest that names either as an operation's scope is refused.
- **The registry.** `recordedScope` sends a run or coordinate key's scope as none, as it does for a forwarder, so 049's CHECK, which names read, write and capture, is not touched. test-agents holds the resolver to that, and runs `resolve_agent` with no scope against the real schema for all three service scopes: each gets an agent id, and a revocation reaches it.
  - **Not yet in use.** The registry is asked about a key only after a server admits it, and nothing admits a run key or a coordinate key yet. So neither is registered until the run path (SMD-5501) first resolves one, and until then `revoke` finds no row for its digest. Taking a key's line out of `MCP_ACCESS_KEYS` is the way to retire one meanwhile.
- **Not listed yet.** A release before this one fails its preflight on a `run` or `coordinate` line, and the `api` image runs its preflight before the REST core starts. So `SETUP.md`, `.env.example` and keygen's notes say to list neither key until runs are built, and to take the lines out before rolling back.
- **`keygen.ts`** mints each kind of key and says what it is for. n8n will hold one run key per plugin (decided 2026-12-21 under SMD-5535), so its example names a plugin. Its usage line and the parse error list the scopes from `SCOPES`, so they can't drift from it.
- **Provisioning** refuses a template credential that holds a run key or a coordinate key, by name, as it refuses a forwarder's. A plugin's workflow will hold the run key under rules of its own (SMD-5502).
- **Preflight** counts neither key as a client. A key list made only of services' keys fails, and the row names the three scopes.
- **The documentation.** `SETUP.md`, `deploy/.env.example` and `server-portable/README.md` name the two keys, who will hold each, and that a stack needs neither until runs are built. The key-line form in `primitives/`, `db/README.md`'s note on 049 and the worker's identity remedy name them too. `auth.ts`'s two vendored copies are synced.

**Bump.** The bump is minor: `keygen.ts`, a command the shipped image runs, gains two named values, and `MCP_ACCESS_KEYS` accepts two scopes it refused before. No route, tool or migration changes.

**Review passes.** Three. Pass 1: a cold reader, an adversary trying to get either key accepted anywhere, and a mutation tester over the whole diff (31 mutants); the adversary found no way in. Pass 2: an operator and upgrader walking the documented commands against this release and the one before, and a claims auditor. Pass 3: a regression diff of the code before and after the change, which found every key that existed before answered as it was, and a second mutation tester over the whole diff. Then a tidy by two readers, code comments and prose (20 items, no code changed but four test messages narrowed to what their conditions check); two of those rows were then made to check what they had claimed.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A preflight case with one capture key beside the services' keys could not fail | cold-read | two write keys beside them, expecting "every client key can write" |
| 1 | A tool's group (`ToolScope`) could name a service's scope | run-it | `ToolScope` is `ClientScope` |
| 1 | No test held the callers/standing digests, the worker bootstrap or keygen to the new scopes | mutant | a run and a coordinate digest in callers/standing, both keys refused as a worker's, keygen run for each scope in test-auth |
| 2 | A release before this one fails its preflight on a run or coordinate line, so its `api` does not start: listing either key, then rolling back, would take the brain down | walkthrough, run-it | keygen's notes and the key docs say to list neither yet and to take the lines out before a rollback; test-auth holds keygen's note |
| 2 | keygen's test ruled out only the write note, so a run note printing coordinate's words passed | cold-read, mutant | each scope's note and no other's |
| 3 | The scanner exemption pass 1 added let a raw key after `dry:run:` or `task:run:` go unflagged too | run-it | taken out again; test-live holds `k:run:`, `k:coordinate:` and `dry:run:` flagged, and the session hook's suite `run-example:run:`, `coordinator:coordinate:` and `dry:run:` |
| 3 | Preflight's remedy for a broken key line offered `run` and `coordinate`, and keygen printed "Add this line" above "Do not list it yet" | run-it | the remedy names a caller's scopes; a service key's line is "once runs are built"; a test for each |
| 3 | Nothing that runs without Postgres held `recordedScope` or `ToolScope` | mutant | test-auth asserts `recordedScope` for every scope, and fails to compile if a run scope could name a tool's group |
| tidy | Preflight's remedy row passed the old remedy that offered `forward`, and keygen's rows never read the older-release reason | mutant | the remedy row refuses any scope after the callers' three; keygen's rows read the reason |

**Not taken.** The secret scanner reads `name:scope:<digest>` as a key list's entry for the four old scopes only. Review pass 1 added the two new ones; pass 3 took them out again. "run" is a common word, so `dry:run:` or `task:run:` in front of a real raw key would have gone unflagged too. No run or coordinate line is listed until runs are built, and a flagged one is the safe side. test-live and the session hook's suite hold the scanner to flagging all three.

## Verify

| Check | Result |
|---|---|
| `bun test-auth.ts` (server-portable) | 289/289 |
| `../db/with-postgres.sh bun test-agents.ts` | 125/125 |
| `bun test-rest.ts` | 993/993 |
| `bun test-plugins.ts` | 313/313 |
| `bun test-preflight.ts` | 301/301 (6 skipped) |
| `bun provision.ts --self-check` (deploy/orchestration) | OK |
| `bun test-auth.ts` (integrations: the copies match byte for byte) | PASS |
| `bun test-worker-bootstrap.ts` (db) | 191/191 |
| `bun test-session-capture.mjs` (recipes/session-capture-hook) | 1408/1408 |
| test-live's sensitivity table (its seven new rows) | not run here (Postgres); the scanner probed directly: the four old scopes' key-list lines standard, `k:run:`, `k:coordinate:` and `dry:run:` restricted |
| typecheck: server-portable, rest-client, mcp-server, db, evals, jev, deploy/auth | pass |
| check-consistency, check-unused, check-copies | PASS |
| Mutant: `recordedScope` records a run key's scope | test-agents fails 1, test-auth 1 |
| Mutant: `run` is a caller's scope | test-auth fails 3, test-rest 4, test-plugins 1, test-preflight 2 (recounted at review pass 2) |
| Mutants of review pass 1 (31, the whole diff) | 24 killed at the pass, 6 survived, 1 needs Postgres (the `recordedScope` row above); 5 of the 6 survivors killed by the pass's new tests, the sixth (preflight's remedy) at pass 3 |
| Mutants of review pass 3 (31, the whole diff) | 27 killed at the pass, 4 survived; all 4 killed by the pass's new tests (`ToolScope` by tsc) |
