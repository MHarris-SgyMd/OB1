# 870. db/config.mjs's role grants move to db/grants.mjs — granting a new table no longer edits the file that defines the embedding contract (SMD-4745)

PR 4 of SMD-4745.

**What changed.**

- **`db/grants.mjs`** is new. It has a header of its own and holds 17 exports moved from config.mjs. Their text moved as it was, except for one phrase (see Comments, messages and docs, below). The exports are:
  - `ROLE_GRANTS`, listed by the role that needs each group;
  - `GRANT_LOCK`, the advisory lock that every `--grant` and `login-role.ts` take;
  - `ROLE_GRANT_GROUPS` and `RETIRED_GRANT_GROUPS`;
  - `CAPTURE_WRITES` and `EXTRACTION_TRIGGER_WRITES`, the capture path's privilege pairs, which preflight reads;
  - the list's readers: `grantObjectOf`, `grantedObjects`, `grantRows`, and the lists of tables, views, sequences and functions;
  - the SQL that `--grant` issues and verifies: `grantPresenceSql`, `grantStatements`, `mergedGrants` and `grantVerifySql`.

  **`db/grants.d.mts`** is new too. It takes the exports' declarations from config.d.mts unchanged, with the `RoleGrant`, `RoleGrantGroup` and `GrantObject` types.
- **What stays in config.mjs.** The grant code sat in three blocks. Two things sat between them, and both stay because neither is a grant: the migration lock (`MIGRATE_LOCK`, `MIGRATE_LOCK_HOLDER_SQL`, `MIGRATION_EXIT`) and the query log's settings (`QUERY_LOG` and its two readers).
- **config.mjs imports nothing back.** No code left in config.mjs reads a grant name. `grantStatements` needs `quoteIdent`, so grants.mjs imports it from plan-config.mjs. config.mjs no longer does, so it now imports six names from plan-config.mjs, not seven.
- **The images.** Each image that runs code importing grants.mjs now copies it. grants.mjs imports plan-config.mjs, which each image already copies beside config.mjs.
  - The server image (server-portable/Dockerfile) copies grants.mjs with the `.d.mts`. Preflight imports it, and so does the coordinator's board-sync (`sync-linear.ts` imports `priority-writers.ts`).
  - The orchestration runner image (deploy/orchestration/runner.Dockerfile) copies grants.mjs with the `.d.mts`, for `priority-writers.ts`.
  - The migrator image (db/Dockerfile) copies the `.mjs` alone, for `migrate.ts` and `login-role.ts`.

  release.yml adds both new files to the paths that start the release rehearsal on a pull request. The comments that say what the images copy now name grants.mjs, in db/Dockerfile, server-portable/Dockerfile, .dockerignore and brain-checks.yml. db/Dockerfile's comment also says grants.mjs imports plan-config.mjs.
- **The importers** now import the moved names from grants.mjs directly; config.mjs does not re-export them. That is 22 imports in 18 files, modules and suites. They include preflight's two imports and eight dynamic imports in the suites. Two readers that an import search misses now read grants.mjs too:
  - check-consistency's grants check imported config.mjs as a namespace (`cfg.grantedObjects`, `cfg.grantRows`). It now imports grants.mjs.
  - brain-checks.yml's role step runs a `bun -e` string in the migrator's image. The string imported the grant SQL from `./config.mjs`; it now imports `./grants.mjs`.
- **Comments, messages and docs** that named config.mjs as the grants' home now name grants.mjs, or `ROLE_GRANTS`:
  - in the checker: four messages, the grants check's docblock, and three mentions of "a config row" or "the config", which now say `ROLE_GRANTS`;
  - two more messages: sql-rules.mjs's Supabase rule, and an assertion's message in test-schema part 2;
  - comments in thirteen other source files;
  - plan-config.mjs's header, which now says config.mjs imports six names from it and grants.mjs one;
  - grantPresenceSql's docblock, the one phrase that changed in the move: "Names are config's own literals" now says `ROLE_GRANTS'`;
  - lines in db/README.md, server-portable/README.md, CONTRIBUTING.md, docs/priority.md, docs/vendored-disposition.md, plugins/agent-memory/README.md and schemas/_template/README.md.

  The SQL files of five recipes and six schemas tell a reader which group grants their tables. They now name grants.mjs too. They are applied by hand and nothing hashes them. The migrations are hashed, so their comments stay (see Not taken, below).
- **One note brought up to date while there.** brain-checks.yml has a note on what the scripts import. It listed config.mjs, plan-config.mjs, sql-rules.mjs, version.mjs and tools.ts. It now names grants.mjs too, and the five it left out before this PR:
  - `db/linear-api.ts`;
  - `db/sensitivity.ts`;
  - `deploy/edge/edge.ts`;
  - `deploy/instance.ts`, which edge.ts imports;
  - the session-capture hook's module, which two agent-runner scripts import.

  The note's point still holds: none of them needs a package installed.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments and this record, and no code changed. Beyond rewording:
  - grants.mjs's header names the two callers that take `GRANT_LOCK`, and db/Dockerfile's comment no longer says config.mjs imports the grants.
  - Four comments came across in the move already wrong, and are fixed. Two said `--grant` issues every group but the opt-in ones; a plain `--grant` issues every group. Two examples gave `capture` INSERT alone on `thought_audit`, which it has held with SELECT since 055.

**Why.** config.mjs holds the embedding contract. Before this PR, every migration that added a table also edited the file that defines `EMBEDDING_DIM`, to grant the table. This PR moves the last of the jobs the ticket names out of config.mjs. config.mjs falls from 2,170 lines to 1,420, and no brain, migration or check behaves differently.

**Held.**

- **The moved text matches.** A line-by-line comparison against main shows that the text config.mjs and config.d.mts lost is the text the two new files hold below their headers, in the same order. Counting docblock openers, config.mjs lost 746 non-blank lines and config.d.mts 50, and the one difference is the phrase named above.
- **Every export is declared.** Each of db's six `.mjs` modules exports exactly the values its `.d.mts` declares: config 77, grants 17, pass-keys 29, plan-config 46, sql-rules 6, version 10.
- **Every static import resolves.** A `bun build` of every changed module finds every imported name; the build does not run the modules. As a control, an import of a name grants.mjs lacks fails with "No matching export".
- **Each image loads the code that imports the grants.** For each of the three images, its db/ files were laid out as its Dockerfile copies them. In that layout:
  - the server's grants.mjs loads;
  - the runner's `priority-writers.ts` loads;
  - the migrator's `migrate.ts` and `login-role.ts` bundle.

  Without grants.mjs, each stops with "Cannot find module './grants.mjs'", and migrate.ts's bundle stops with "Could not resolve". config.mjs loads in each image either way. With grants.mjs taken out of the runner image's COPY, the checker's check 63 fails and names `priority-writers.ts`'s import.
- **The typechecks and the checker pass:** the typechecks for db, scripts, server-portable, mcp-server and evals, and `bun scripts/check-consistency.ts`.
- **The suites that import the moved code pass** on the branch with main merged in (`3484bc48b`), counted in assertions:
  - test-schema: 4,371 at the default width and 4,371 at 768;
  - test-upgrade: 1,018;
  - test-preflight: 1,263 against a database, its database rows among them;
  - test-store-sql: 397;
  - test-e2e-sql: 799;
  - test-server: 2,442;
  - test-coordinator: 71. With grants.mjs taken out of the server image's COPY, it fails and names `db/grants.mjs` as missing.

  test-live was not run here. Its one change is the import line. That import resolves under the `bun build` above, its typecheck passes, and CI runs it.

**Not taken.**

- **The ticket's "under about 1,100 lines".** config.mjs holds 1,420 lines. What the ticket's plan leaves there comes to more than 1,100 lines: the embedding and model contract, extraction's windows, the passes' restart words, the plugin logins, the migration-name rule, the migration lock and the query log. Meeting the number means moving more than the ticket names. As PR 3's record says, that is the maintainer's decision.
- **The migrations' comments.** Migrations name config.mjs's `ROLE_GRANTS` as the home of their grants. A migration is hashed, so its text stays as written.
- **The history.** These say where the grants were when they were written, and stay as written: FORK.md's change list, CHANGELOG.md, docs/vendored-disposition.md's retired rows, and deploy/compose.yaml's account of review pass 5.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | two lines still named config.mjs for the grant groups, a comment in consolidate-decide.ts and an assertion's message in test-schema part 2; the sweep had read only lines near the word "grant" | cold-read | both name grants.mjs, and a wider sweep (any group or privilege word within four lines) finds no more |
| 1 | the server image's note over its db/ COPY did not name the grants, and grants.mjs's header and this record gave preflight as the server image's one reason, where board-sync's `priority-writers.ts` imports it too | cold-read | both say so |
| 1 | compose.yaml's account of review pass 5 was changed to name grants.mjs, which did not exist then, and agent-memory's README said grants.mjs "no longer" grants tables it never held | cold-read | compose.yaml's line is back as written; the README says `ROLE_GRANTS` |
| 1 | a moved docblock still said its names were "config's own literals", db/Dockerfile said only config.mjs and login-role.ts import plan-config.mjs, the checker's probes still spoke of "a config row", two rewrapped comments left short lines, and this record miscounted the comments, the messages and the scripts' imports | cold-read | each is corrected |
| 2 | plan-config.mjs's header, with the grants.mjs clause put in, read as if grants.mjs imported nothing; grants.d.mts said grants.mjs moved unchanged; four rewrapped comments left a short or an overlong line | cold-read | the header names plan-config.mjs, grants.d.mts does not say unchanged, and each comment is rewrapped |
| 3 | this record gave the moved text as 736 and 48 lines, the move check's count with the bare docblock openers left out, which matches neither file's length nor config.mjs's fall | run-it | it gives 746 and 50 non-blank lines, openers among them |
