---
type: changed
bump: patch
tickets: [SMD-4739]
migrations: []
---

## Changelog

`server-portable/root.ts` no longer describes the retired Workers target: its environment's docblock says the server runs on Bun alone and `env()` returns `process.env` as `initEnv` read it at its first success, and `initEnv` loses the `bindings` parameter no caller passed. Nothing the server does changes. test-server now holds `initEnv`'s refusal of a bad `OB1_TIER` by running it, where a row read root.ts's text and passed with the refusal deleted (SMD-4739).

## Record

root.ts reads its environment as the Bun-only server it is — the Workers docblock and `initEnv`'s dead `bindings` parameter go (SMD-4739)

Part 1 of SMD-4739. Part 2, the `SUPABASE_URL` alias, waits for SMD-3216 to delete compat/supabase-sql.

**What changed.**

- **The `Env` type's docblock** in `server-portable/root.ts` said the environment was "runtime-portable": Workers handed secrets in on each request, so a shim seeded by the first middleware let one file run on "all four" runtimes. SMD-3152 retired the Workers target. The docblock now says what `env()` returns: `process.env` as `initEnv` read and trimmed it the first time it succeeded, at start-up through `serveHere` or at a request's seeding. It also says that some of the knobs it lists are read from `process.env` where they are used, too or instead: `api.ts`'s start-up reads (`OB1_STOP_GRACE` and `DATABASE_URL` among them), `OB1_PG_POOL` as `store-sql.ts` opens its pool, and `OB1_OTEL_TRUST_TRACEPARENT` per request. `OB1_PG_POOL`'s own comment now says so, as `OB1_STOP_GRACE`'s and `OB1_OTEL_TRUST_TRACEPARENT`'s already did. The seam stays because the REST core seeds through it on every request and the suites stub it.
- **`initEnv(bindings?)` is `initEnv()`.** No caller passed `bindings`: `api.ts` and `serveHere` call `initEnv()`, and so does test-server; the other suites reach it through `api.ts`'s seeding, or stub it. A search of the tree finds no call with an argument.
- **`initEnv` reads `process.env`,** where it read `globalThis.process?.env ?? {}`, the guard for a runtime with no `process`. `trimmedEnv` copies what it is given, so `process.env` itself is left as it was, as before. A comment says so.
- **Kept, as the ticket says:** the `OB1_TIER` refusal, before the environment is kept, and the REST core's per-request `deps.init()` seam. The refusal's comment named a direct `bun index.ts`; index.ts is gone (SMD-2287), so it names `bun api.ts`, and the comments on `OB1_VECTOR_MEND_INTERVAL` and `OB1_PROVIDER_REPROBE_INTERVAL` no longer name index.ts as a reader beside api.ts.
- **`server-portable/README.md`** said the shim was "seeded by the first middleware", for Workers' bindings. It now says the target is retired, that `env()` returns `process.env` as `initEnv` read it at its first success, and that a few knobs are still read where they are used.
- **test-server holds `initEnv` by what it does.** Its row in [2] read root.ts's text: `tierProblem(candidate.OB1_TIER)` present, and `throw new Error(tierIssue)` placed before `ENV = candidate`. With the throw deleted, `indexOf` gave -1, which counts as before, and the row passed. That row goes. [16a] gains two rows, each on a fresh process root, as [15] makes one:
  - `OB1_TIER=Stable` makes `initEnv` throw `tierProblem`'s words on its first call and its second, and `env()` stays unread;
  - a padded tier, and a probe variable named outside the `OB1_` prefix and padded with spaces, a tab and a carriage return, are read trimmed; every key of `process.env` is as it was; and a later change to `process.env` is not seen. Each call is caught, and `env()` is read only once a seed succeeded, so a tier read untrimmed fails this row rather than ending the suite.

**Why.** The docblock described a runtime the brain no longer runs on, and the parameter was the last code for it. A reader of `initEnv` looked for a caller passing bindings, and there was none.

**What a user sees.** Nothing. The server reads the same environment, trimmed and checked the same way.

**Held.**

- **The ticket's Verify for part 1:**
  - `git grep -n 'bindings' server-portable/root.ts` finds nothing.
  - test-server passes, 1,903 rows: one row gone, two added. The new row "a bad OB1_TIER makes initEnv throw tierProblem's words on every call, and leaves env() unread" holds that a bad `OB1_TIER` is still refused.
  - test-rest passes, 847 rows.
- **Mutants:** all 9 of `initEnv`'s are killed by test-server, each by one failed row with the suite run to its end:
  - the environment not trimmed; only the `OB1_` knobs trimmed; spaces alone trimmed; the tier validated untrimmed;
  - a bad `OB1_TIER` not refused; the tier refused after `ENV` is assigned, so only on the first call; the environment read again on every call;
  - the trimmed tier written back to `process.env`, when one was set; the padded keys deleted from `process.env`.

  Five of them were run against main's rows, and all five survive: the environment not trimmed, only the `OB1_` knobs trimmed, spaces alone trimmed, a bad `OB1_TIER` not refused, and the environment read again on every call.
- **Typecheck:** `bunx tsc --noEmit` in `server-portable/`.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
|---|---|---|---|
| 1 | The trimming row called `initEnv` and read `env()` bare, so a tier read untrimmed threw out of [16a] and ended the suite, about 920 rows unrun, rather than failing the row | mutant | `a592afd4d` |
| 2 | The trimming row's probe was an `OB1_` variable, so a trim of the `OB1_` knobs alone, leaving `MCP_ACCESS_KEYS` and the provider keys padded, passed it | mutant | `a592afd4d` |
| 3 | The trimming row held `process.env` unchanged for the probe alone, and its padding was spaces: a write-back of the tier, a deleted key, or a trim of spaces alone passed it | mutant | `a592afd4d` |

**Not taken.**

- **Part 2** waits for SMD-3216 to delete compat/supabase-sql: the `SUPABASE_URL` alias in `store.ts`'s `StoreEnv`, `databaseUrl` and `missingDatabaseUrl`, in root.ts's `Env`, and in preflight's rows, with their tests. It ships as this ticket's second pull request.
- **Other comments still name Workers.** Two suites give "Workers bindings" as why the server reads its environment once: `test-embedding-dimensions.ts` and `test-local-provider.ts`; the behaviour they describe, a snapshot at the first request, still holds. (test-server's "request bindings are absent here" now says initEnv reads `process.env`.) `shutdown.ts`, `sse.ts` and `auth.ts` list Workers among the runtimes they run on, and `mcp-edge.ts` and `oauth-edge.ts` still work around it; `auth.ts` has two vendored copies that must stay byte-identical with it. `shutdown.ts` also still names the retired `index.ts` as an entry, and `api.ts`'s comment on its mender still says the MCP server starts one too. All are outside the ticket's root.ts.
- **`OB1_OTEL_TRUST_TRACEPARENT` is read untrimmed.** `telemetry.ts` compares `process.env.OB1_OTEL_TRUST_TRACEPARENT === "1"` per request, so `" 1"` leaves trust off while `env()` would hold `"1"`. It was so before this change.
- **The `OB1_STORE` selector and `POSTGREST_RETIRED`** stay, as SMD-3152 kept them: `OB1_STORE=postgrest` is still refused by name.
