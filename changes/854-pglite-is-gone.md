# 854. PGlite is gone — test-schema and test-replay run on a throwaway PostgreSQL 16 alone, in the Schema migrations and Retrieval replay gate jobs and ci-parity's schema lane, and `@electric-sql/pglite` leaves db/, PR 2 (SMD-5549)

PR 2 of SMD-5549.

**What changed.**
- **The maintainer's call, 2026-12-21: drop PGlite entirely**, with no local mode kept (the ticket's step 5).
- **db/suite-database.ts** opens a brain on the server at DATABASE_URL alone. `OB1_SCHEMA_ENGINE` is gone; a run without a DATABASE_URL is refused with the `with-postgres.sh` command for its suite. `Brain`, `Results` and `Transaction` are the module's own types, PGlite's shapes, so no section changed. A run's counted variant drops PR 1's `, postgres`, so the Test-counts page goes on with the rows PGlite's runs had.
- **db/package.json**: `@electric-sql/pglite` leaves the dependencies and the lockfile; `bun run test` and `test:replay` run under `with-postgres.sh`.
- **CI.** Schema migrations (db-schema) starts the two pg16 servers and runs both widths as its legs, where PGlite's ran. The Retrieval replay gate (replay-gate) starts one and runs the replay on it. The db-schema-pg job PR 1 added is gone, with its entries in the aggregate, publish-test-counts, `AGGREGATE_GATED`, `MAP_ALWAYS_RUN` and changes.sh's CHARGES.
- **db/ci-parity.sh**: the PGlite schema lane and the database-free lane's replay row are gone; the schema lane is PR 1's pg lane, test-replay then both widths on a Postgres of its own (`--schema`). test-parity-lanes follows.
- **The agent runner's brief** puts `db/test-schema.ts` and `db/test-replay.ts` among the suites a worker's sandbox can't run (no network, no container), where it had counted test-schema as running in-process; brief-check holds it. docs/agent-runner.md says the same.
- **Docs and comments that said how the suites run**: db/README's run lines and sections, MAINTAINING's schema-job note and 768 repro, the evals README's gate, test-schema.ts's, test-replay.ts's and test-live.ts's headers (test-live's three reasons hold, now for test-schema applying files itself and binding through node-postgres), the db-live job's comment, the Dockerfile's, config.mjs's, graph-centrality.ts's, plan-config.mjs's, test-support.ts's and test-server.ts's comments.

**Why.** PR 1 ran both suites on PostgreSQL 16 beside PGlite and every row agreed but one PGlite could not meet. Two engines would mean two sets of differences to keep in step, and one PGlite run of the suite peaked at about 7.2 GB on Linux against about 0.5 GB for a pg16 leg.

**Held.**
- `git grep -l '@electric-sql/pglite'` outside the lockfile and the records finds nothing; the lockfile holds no PGlite, and a fresh `bun install --frozen-lockfile` in db/ installs no `@electric-sql` package (review pass 1, on Linux).
- **Both jobs rehearsed on Linux** (review pass 1: `oven/bun:1.4.3-slim`, a pod capped at 4 CPUs, two pg16 servers): db-schema's legs step as written passed 4,286 of 4,286 at each width in 201 s, its self-checks after it; replay-gate's steps in order passed (test-replay 2 of 2); the counts' variants are `width 1024`, `width 768` and none for test-replay, as before PR 1.
- **Every documented command, run as written** on the Mac: README's, MAINTAINING's 768 repro, the suites' headers, the evals README's gate, `bun run test` and `test:replay`, and the schema lane alone.
- ci-parity's schema lane, alone on its Postgres: test-replay 2 of 2, test-schema 4,286 of 4,286 at the default width and at 768.
- A run with no DATABASE_URL is refused, exit 2, naming `db/with-postgres.sh bun db/test-schema.ts`.
- check 35 holds ci-parity's rows to the two jobs' steps; test-parity-lanes (49 of 49) the schema lane as a script lane; brief-check (100 of 100) the brief's lists; the changes self-check the CHARGES without db-schema-pg.

**Measured after.**
- **Time, on the Mac:** the schema lane's widths took 151 s and 145 s one after the other, as PR 1's pg lane did. On CI the pg16 legs took 253 s side by side in PR 1's first run and 154 to 229 s in main's runs since, where db-schema's PGlite legs took 247 to 401 s.
- **The checks:** the db, scripts, evals and server-portable typechecks, check-consistency, check-copies (1,485 lines), check-unused, actionlint, test-connect, test-cli and test-engines pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Nine places still said to run a schema part bare (`bun test-schema/part-N.ts`): MAINTAINING's repro, test-schema.ts's header, each part's header, FORK.md's sync steps; a run so refuses, naming the right command | cold-read, run-it | Each says `with-postgres.sh` |
| 1 | In replay-gate, a server that never came up would have skipped the eleven no-database steps after the replay | cold-read | The wait and the replay are the job's last checks |
| 1 | db-schema's comment said a failed wait makes each leg fail again, copied from the job PR 1 had; that step has no `if:`; the CI time it quoted was PR 1's first run | cold-read | The sentence gone; main's range |
| 1 | Present-tense "under PGlite" in db/README (two), config.d.mts, test-live (three) and test-upgrade; the Dockerfile's list of db/'s dependencies left out postgres-array | cold-read | Each mended, comments only (the files transpile the same) |
| 2 | Pass 1's move of replay-gate's wait and replay left the counts' comment above the wait; and a failing no-database step now skipped the replay, the reverse of what pass 1 mended | cold-read | The comment back on its step; the wait and the replay run whenever the install did, so neither side hides the other |
| 2 | "Eight places" was nine; the CI times quoted were one run's; four more comments (test-upgrade, test-live ×2, README) still placed the suites on PGlite or offline; three nits | cold-read | Counted and ranged from main's runs; each mended, comments only |

**Not taken.**
- **The comments of frozen migrations and records of PGlite measurements**, which stay true as history; the sections' comments on PGlite's faults (its clock, the WASM crash) go with those sections in PR 3.
