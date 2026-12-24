# 751. db/config.mjs's SQL comment strip and statement rules move to db/sql-rules.mjs — the Supabase and destructive-statement rules no longer share a file with the embedding contract (SMD-4745)

PR 1 of SMD-4745.

**What changed.**

- **`db/sql-rules.mjs`** is new and imports nothing. Under a header of its own it holds the last 478 lines of config.mjs, moved as they were: `stripSqlComments`, `supersededStatements`, `SUPABASE_SQL_RULES` with `supabaseIsmsIn`, `DESTRUCTIVE_SQL_RULES` with `destructiveSqlIn`, and their private helpers. One sentence of `stripSqlComments`'s docblock now says that `ownedFunctionsIn` lives in config.mjs. **`db/sql-rules.d.mts`** takes their seven declarations (six functions and constants, and the `SupersededStatement` type) from config.d.mts unchanged, with their doc comments.
- **The importers** now import these names from sql-rules.mjs directly, with no re-export from config.mjs: migrate.ts, test-schema.ts, test-upgrade.ts, check-consistency.ts and test-server.ts. Comments that named config.mjs as the home of these functions now name sql-rules.mjs. So does migrate.ts's message for a statement left by `--reapply`.
- **`db/Dockerfile`** copies sql-rules.mjs beside migrate.ts. **release.yml** lists sql-rules.mjs among the paths whose change starts the release rehearsal on a pull request. The list names the two Dockerfiles and the files they copy. No image copies the new `.d.mts`, so it is not listed.
- **Check 47's `NAMED_NOT_READ`** lists sql-rules.mjs, not config.mjs, as naming CLAUDE.md. The destructive rules' messages name it, and they moved with the rules.
- **The Workers leftovers.** config.mjs's `RAW_ENV` fell back to `{}` where there was no `process`, for the Cloudflare Workers build retired in SMD-3152. It is gone, and `ENV` reads `process.env`. `ENV` gets a docblock of its own that says who reads it and when: the constants once, at import, and `migrationValues` at each call. Two stray docblocks go back to what they describe. "Width of the `thoughts.embedding` column" sat above `RAW_ENV`'s docblock and is back above `EMBEDDING_DIM`. The reason an empty variable means unset (SMD-1843) sat above `trimmedEnv`'s docblock and is now part of `envValue`'s.
- **What a declaration file is held by.** config.d.mts's header said CI's typecheck checks it against config.mjs. It does not: the typecheck reads the declarations alone. The new file's header, and config.d.mts's, now say what follows when a declared name is missing from the module: a static import of it fails when the importing module loads, a dynamic one only when the value is used, and its declared type is never checked against the code. The new header also says why sql-rules.mjs is plain JavaScript: it moved out of config.mjs unchanged.
- **Tidied while the files were open.** After the third pass, two readers tidied the comments and this record, and no code changed. envValue's docblock now says `ENV` reads `process.env` through it, where it said the import-time environment. sql-rules.mjs's header names `sqlMasked` as the SQL reader config.mjs keeps. The comments this PR touched in config.mjs, both `.d.mts` headers, db/Dockerfile and check-consistency.ts's checks 12 and 21 are rewrapped without their stub lines.

**Why.** config.mjs held the embedding contract beside unrelated jobs. A change to a SQL lint rule edited the file that defines `EMBEDDING_DIM`, and every importer of config.mjs loaded the rules. This PR moves the first of those jobs out. config.mjs falls from 3,834 lines to 3,351, and nothing a brain, a migration or the checker does changes. Check 7's SQL readers stay in config.mjs for now, as Not taken says.

**Held.**

- The moved text was compared with main's and is equal, apart from the new header and the docblock sentence named above. The declarations moved from config.d.mts unchanged.
- A static import of a moved name fails at load if the name is not in sql-rules.mjs. With `stripSqlComments`'s export renamed, `import { stripSqlComments } from "./sql-rules.mjs"` stops with "Export named 'stripSqlComments' not found", while db's typecheck still passes. test-server imports the function dynamically, so there the rename would fail only at the call.
- The typechecks for db, scripts, server-portable, mcp-server and evals pass, and so does `bun scripts/check-consistency.ts`.
- Bundling migrate.ts from the migrate image's files, laid out as db/Dockerfile copies them, resolves every import. Without sql-rules.mjs the bundle fails on `./sql-rules.mjs`.
- The suites that import the moved code pass, counted in assertions:
  - test-schema: 4,132 at the default width and 4,132 at 768. The 768 run reads `OB1_EMBEDDING_DIM` through `ENV`, now over `process.env`, and its index rows show `halfvec(768)`. With `ENV` put back over `{}`, `EMBEDDING_DIM` under `OB1_EMBEDDING_DIM=' 768 '` reads 1024, where this PR's build reads 768.
  - test-upgrade: 976.
  - test-server: 2,168.

**Not taken.**

- **The grants (`ROLE_GRANTS` and the grant SQL)** were to move in this PR, by the ticket's plan. They move in a later PR instead, after OB1 PR 1070 merges. That PR edits a comment inside `ROLE_GRANTS`, and moving the block now would leave it a conflict to settle by hand. The pass-key grammar and the planner settings follow as the ticket plans.
- **`sqlMasked`, `ownedFunctionsIn` and `ownedColumnCommentsIn`** also read SQL, but sit with the function signatures the ticket gives to `db/plan-config.mjs`. They stay in config.mjs until that PR.
- **SMD-4310's shared SQL tokenizer** belongs in sql-rules.mjs, now that the file exists. This PR does not add it.
- **version.d.mts** makes the same claim about CI's typecheck. This PR does not touch that file, so it keeps its words.
