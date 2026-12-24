# 762. db/config.mjs's planner settings, search path and core-function signatures move to db/plan-config.mjs — a change to a signature or a seeded bound no longer edits the file that defines the embedding contract (SMD-4745)

PR 3 of SMD-4745.

**What changed.**

- **`db/plan-config.mjs`** is new and imports nothing. Under a header of its own it holds 46 exports from config.mjs, moved as they were:
  - the bounds migration 014 seeds for the HNSW walk, and the reads of them (`HNSW_SEEDS`, `HNSW_BOUNDS`, `BOUNDS_IN_FORCE_SQL`);
  - the search path a session runs on (`quoteIdent`, `searchPathSchemas`, `setPathWithoutTemp`, `pinPublicFirst`, `alignVectorSearchPath`);
  - memory sizing (the HNSW indexes and filter bitmaps against the memory they need) and 039's remedies (`residentIndexes`, `memorySizing`, `memoryRows`, `bytesText`, `apply039`, `plan039`, `walkRemedy`);
  - `match_thoughts`' ceiling and 037's routing gate;
  - the core functions' signatures, the SQL readers that find which migration last defines a function or a column comment (`sqlMasked`, `ownedFunctionsIn`, `ownedColumnCommentsIn`), and the recognisers of a shipped body;
  - the database-level settings, which reach every role (`SHARED_SETTING_SOURCES`, `DB_LEVEL_SETTINGS_SQL`, `parseSetConfig`).

  **`db/plan-config.d.mts`** takes their declarations from config.d.mts unchanged, with the `Ledger039` and `IndexPair` types.
- **Three choices at the edges of the ticket's line range.**
  - `REAPPLY_COMMAND` moved too. `apply039` prints it, and nothing else in config.mjs reads it. Left behind, plan-config.mjs and config.mjs would each import the other.
  - The four helpers just after the range moved too, as search-path and settings code: `SHARED_SETTING_SOURCES`, `DB_LEVEL_SETTINGS_SQL`, `parseSetConfig` and `alignVectorSearchPath`.
  - `LOCAL_PROVIDER_SERVICES` and `isLocalHostname`, just before the range, stay in config.mjs with the provider contract.
- **config.mjs imports seven names back.** `migrationValues` gives the migrations the two seeded HNSW bounds, `MATCH_COUNT_CEILING`, the routing gate's two settings and `SHARED_SETTING_SOURCES`; `grantStatements` quotes with `quoteIdent`. So everything that loads config.mjs now loads plan-config.mjs, and every image that copies config.mjs copies plan-config.mjs beside it:
  - the server image (server-portable/Dockerfile) and the orchestration runner's (deploy/orchestration/runner.Dockerfile), each with the `.d.mts`, as they copy config.d.mts;
  - the migrator's image (db/Dockerfile), the `.mjs` alone, as it copies config.mjs alone. migrate.ts and login-role.ts import from plan-config.mjs as well.

  release.yml lists both new files among the paths that start the release rehearsal on a pull request. The comments on what the images copy, in the Dockerfiles, .dockerignore and brain-checks.yml, name the new file.
- **The importers** import the moved names from plan-config.mjs directly, with no re-export from config.mjs: 23 imports in 18 files (modules, suites, a bench and an eval), among them six dynamic imports in preflight.ts, one in test-server.ts, and search-path.ts's re-export of `searchPathSchemas`. Two of preflight's dynamic imports took names that now live in both files, and each is now two imports.
- **Comments and messages** that named config.mjs as the home of a moved name now name plan-config.mjs: 19 lines in nine source files, three of them an assertion's, a section heading's and a check's message, and one line each in db/README.md and server-portable/README.md. Among them are sql-rules.mjs's header and its `stripSqlComments` docblock, which said config.mjs keeps `sqlMasked` and `ownedFunctionsIn`.
- **Tidied while the files were open.** After the review pass, two readers tidied the comments and this record, and no code changed:
  - preflight.ts's "Defaults come from db/config.mjs" sat over both halves of the dynamic import the build split; the second half, which takes 039's remedies and the re-run from plan-config.mjs, has a comment of its own.
  - plan-config.mjs's header names the database's row of settings beside the settings that reach every role.
  - Comments this PR's renames pushed past their file's width are rewrapped, in preflight.ts, tier.ts, migrate.ts, test-schema.ts and the server's and migrator's Dockerfiles.

**Why.** config.mjs keeps the embedding contract. Before this PR, a change to a core function's signature, a seeded bound or the search-path rules edited the file that defines `EMBEDDING_DIM`. This PR moves the third of config.mjs's other jobs out. config.mjs falls from 2,953 lines to 2,124, and nothing a brain, a migration or a check does changes.

**Held.**

- **The move keeps its words.** Counted word by word against main, the text config.mjs and config.d.mts lost is the text the two new files hold below their headers.
- **Every export is declared.** Each of db's five `.mjs` modules exports exactly the values its `.d.mts` declares: config 94, pass-keys 29, plan-config 46, sql-rules 6, version 10.
- **Every static import resolves.** A `bun build` of every changed module, which does not run them, finds every imported name. A control importing a name plan-config.mjs lacks fails with "No matching export".
- **Each image loads its copy of config.mjs.** For each of the three images, its db/ files were laid out as the Dockerfile copies them, and config.mjs loads there. Without plan-config.mjs it stops with "Cannot find module './plan-config.mjs'". migrate.ts bundles from its image's files, and fails on `./plan-config.mjs` without it. The checker's check 63 named the runner image's missing COPY before it was added.
- The typechecks for db, scripts, server-portable, mcp-server and evals pass, and so does `bun scripts/check-consistency.ts`.
- **The suites that import the moved code pass,** counted in assertions:
  - test-schema: 4,134 at the default width and 4,134 at 768;
  - test-upgrade: 976;
  - test-preflight: 1,227 against a database, its database rows among them;
  - test-store-sql: 390;
  - test-search-path: 35;
  - test-server: 2,194;
  - test-coordinator: 71. With plan-config.mjs taken out of the server image's COPY, it fails, naming `db/plan-config.mjs` as missing.

**Not taken.**

- **The grants** wait for OB1 PR 1070, as PR 1's record says.
- **The ticket's "under about 1,100 lines".** With the grants moved too, config.mjs would hold about 1,350 lines. What the ticket's plan leaves there (the embedding and model contract, extraction's windows, the passes' restart words, the plugin logins, the migration-name rule) is more than 1,100 lines. Meeting the number means moving more than the ticket names, which is the maintainer's to decide.
- **The migrations' comments.** Migrations 014, 021, 029, 032 and 037 name config.mjs as the home of a moved constant: `SHARED_SETTING_SOURCES`, `UPDATE_THOUGHT_SIGNATURE` and the routing gate's two. A migration is hashed, so its text stays as written.
