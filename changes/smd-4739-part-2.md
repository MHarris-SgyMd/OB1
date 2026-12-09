---
type: removed
bump: minor
tickets: [SMD-4739]
migrations: []
---

## Changelog

The server reads its connection string from `DATABASE_URL` alone. A `postgres://` `SUPABASE_URL` was read in its place while `DATABASE_URL` was unset, so a box that also ran a vendored server on the SQL shim could set one name for both; the shim is gone, and the alias with it (SMD-4739). **Upgrading:** a server started with `SUPABASE_URL` and no `DATABASE_URL` now refuses at its store's build, as preflight says: set `DATABASE_URL` to the same `postgres://` URL. The compose stack sets `DATABASE_URL` for every server, so a stack brain is not affected.

## Record

The SUPABASE_URL alias goes with the SQL shim: the server's connection string is DATABASE_URL alone (SMD-4739)

Part 2 of SMD-4739. Part 1 (OB1 PR 980) rewrote root.ts's header and dropped `initEnv`'s dead parameter. The maintainer decided on 2026-12-07 that this part waits for SMD-3216 to delete `compat/supabase-sql`, which it did (OB1 PRs 1000 and 1001).

**What changed** (part 2).
- **`server-portable/store.ts`.** `StoreEnv` loses `SUPABASE_URL`. `databaseUrl` returns `DATABASE_URL`, or null, where it returned the URL and the variable that supplied it, `SUPABASE_URL` after `DATABASE_URL`. `missingDatabaseUrl` drops its note that an `https://` `SUPABASE_URL` is no connection string. `isPostgresUrl`, which only the alias read, goes.
- **`server-portable/root.ts`.** `Env` loses `SUPABASE_URL`; `DATABASE_URL` is required.
- **`server-portable/preflight.ts`.** The `DATABASE_URL` row no longer says "(from SUPABASE_URL …)", and the commands its fix lines give name `$DATABASE_URL`, where they named the variable that supplied the string. Its warning for a `SUPABASE_URL` set beside `DATABASE_URL` now warns of one set at all: it is read by nothing, so an upgrade that set it alone is told what changed (review pass 1).
- **Tests.**
  - `test-server.ts` [14]: the alias rows (an `https://` `SUPABASE_URL` named as no connection string, a `postgres://` one read after `DATABASE_URL`, `isPostgresUrl`) give way to two: `databaseUrl` is `DATABASE_URL` or null, and a `postgres://` `SUPABASE_URL` alone is refused for want of `DATABASE_URL`. The PostgREST refusal runs with and without `DATABASE_URL`, where it ran with two `SUPABASE_URL`s.
  - `test-preflight.ts` [1]: a `postgres://` `SUPABASE_URL` alone fails the `DATABASE_URL` row, the database never dialled and nothing of the URL printed, where it was read as the connection string, and it is said to be read by nothing, alone or beside `DATABASE_URL`; the `https://` row goes. The PostgREST row runs with and without `DATABASE_URL`, its "no password printed" held by a password in `DATABASE_URL`.
  - The `delete process.env.SUPABASE_URL` that twelve server-portable suites ran first, so a developer's shell couldn't feed the alias, go, and `SUPABASE_URL` leaves the key lists `db/test-live.ts`, `db/test-search-path.ts`, `test-egress.ts`, `evals/_write-path-arm.ts` and `evals/eval-priority.ts` clear for their children or themselves. `test-e2e-sql.ts` no longer asserts it unset. `test-store-sql.ts`'s PostgREST refusal sets no `SUPABASE_URL`.
- **Docs:** `server-portable/README.md` (the store's requirement, the alias paragraph now history, test-e2e-sql's environment) and the Dockerfile's comment. Review pass 1 found two of SMD-3216's left: `CONTRIBUTING.md`'s sample run command set a `postgres://` `SUPABASE_URL` for a recipe server, now `BRAIN_URL` and `BRAIN_KEY`, and `primitives/troubleshooting/README.md` named the recipe's database and role by it.

**The ticket's Verify grep** (`git grep -n SUPABASE_URL server-portable`) finds history (a `store.ts` docblock and the README's paragraph), preflight's warning that a set `SUPABASE_URL` is read by nothing, and the test rows that hold the alias gone.

**Not here.** `SUPABASE_SERVICE_ROLE_KEY`'s "set but unused" warning in preflight stays: it is the retired PostgREST store's (SMD-3152), not the alias.
