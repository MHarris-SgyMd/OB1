# 756. db/config.mjs's pass keys and the SQL their readers share move to db/pass-keys.mjs — a pass's key no longer shares a file with the embedding contract (SMD-4745)

PR 2 of SMD-4745.

**What changed.**

- **`db/pass-keys.mjs`** is new and imports nothing. Under a header of its own it holds 29 exports from config.mjs, moved as they were:
  - the pass keys. Re-embed's and re-tag's are built and read back here: `reembedKey`, `parseReembedKey`, `poolModelFor` and the two regular expressions SQL reads a re-embed key by; `retagKey`, `parseRetagKey` and `retagHoldWays`. For consolidation and the subject pool, only the prefix is here, and for consolidation decide mode's ending too: their keys are built beside their passes;
  - the SQL and the arithmetic their readers share: the re-tag backlog, the corpus by model and its reduction, the accepted-failure caveat and the reads of it, the subject sweep's hang mark, the requeue's SET list, and the evidence rows migration 030 is given;
  - the two count helpers, `formatPassCounts` and `passUnfinished`, which sat just above the grammar. The ticket's line range began below them. They moved too, because the two files that read them, reembed.ts and preflight.ts, read the grammar as well.

  In the moved text, one sentence changed: `DECIDE_KEY_TAIL_SQL`'s docblock named "restartCommand above", and now names config.mjs's restartCommand. **`db/pass-keys.d.mts`** takes the 30 declarations (29 values and the `PassCounts` type) from config.d.mts unchanged.
- **Two docblocks rejoin their code.** The evidence rows' and the requeue's docblocks sat above `REAPPLY_COMMAND`'s, about 170 lines above the constants they describe. They now sit above `CLAIM_EVIDENCE_ROWS_SQL` and `REQUEUE_SET_SQL` in the new file.
- **config.mjs imports four names back.** `migrationValues` gives migration 030 `REEMBED_KEY_MODEL_SQL_RE` and `CLAIM_EVIDENCE_ROWS_SQL`. `restartCommand` reads `poolModelFor` and `DECIDE_KEY_TAIL_SQL`. So everything that loads config.mjs now loads pass-keys.mjs, and every image that copies config.mjs copies pass-keys.mjs beside it:
  - the server image (server-portable/Dockerfile), with the `.d.mts`, as it copies config.d.mts;
  - the orchestration runner's image (deploy/orchestration/runner.Dockerfile), the same way;
  - the migrator's image (db/Dockerfile), the `.mjs` alone, as it copies config.mjs alone; migrate.ts imports `ACCEPTED_CLAIM_SQL` from pass-keys.mjs as well.

  release.yml lists both new files among the paths that start the release rehearsal on a pull request. .dockerignore's db/ comment names pass-keys.mjs, and now also lists the `.mjs` files the migrator's image copies.
- **The importers** import the moved names from pass-keys.mjs directly, with no re-export from config.mjs: 17 modules and suites in db/ and server-portable/, 18 static imports, and preflight.ts's four dynamic ones. Comments that named config.mjs as the home of a moved name now name pass-keys.mjs: 31 lines across db/README.md and nine source files, rebuild.ts among them, which imports from neither file. brain-checks.yml's comment on the files the coordinator image holds for test-coordinator now names pass-keys.mjs too.
- **Tidied while the files were open.** These were left over from PR 1's tidy readers and recorded on the ticket:
  - Two one-line docblocks sat stacked on longer ones, above `DEFAULT_METADATA_MODEL` and the known model widths. Each now opens the docblock below it.
  - `stripSqlComments`' docblock said two readers share it. It now names its three readers in sql-rules.mjs, and the files that call it directly: test-schema, check-consistency and test-server.

  After the third review pass, two readers tidied the comments and this record, and no code changed:
  - `resolveExtractWindow`'s docblock sat stacked on `EXTRACT_MIN_WINDOW_TOKENS`'s one-liner, about 140 lines above the function. It now sits on the function. `resolveEmbeddingDimensions` had two docblocks stacked, its flag's and its own; they are one.
  - `REQUEUE_SET_SQL`'s docblock and declaration named reembed.ts's `requeue()` alone. They now name extract-entities.ts's `returnRows()` too.
  - Comments this PR's renames pushed past their file's width are rewrapped, in pass-keys.mjs, reembed.ts and server-portable/Dockerfile.

**Why.** config.mjs keeps the embedding contract. Before this PR, a change to a pass's key grammar still edited the file that defines `EMBEDDING_DIM`. This PR moves the second of config.mjs's other jobs out. config.mjs falls from 3,351 lines to 2,953, and nothing a brain, a migration or a pass does changes.

**Held.**

- **The move keeps its words, but for the edits named here.** Counted word by word against main, the text config.mjs and config.d.mts lost is the text the two new files hold below their headers, apart from the `DECIDE_KEY_TAIL_SQL` sentence named above and `REQUEUE_SET_SQL`'s docblock and declaration, which now name a second reader. The rewraps change no word.
- **Every export is declared.** Each of db's four `.mjs` modules exports exactly the values its `.d.mts` declares: config 140, pass-keys 29, sql-rules 6, version 10.
- **Every static import resolves.** A `bun build` of every changed module, which does not run them, finds every imported name. A control importing a name pass-keys.mjs lacks fails with "No matching export".
- **Each image loads its copy of config.mjs.** For each of the three images, its db/ files were laid out as the Dockerfile copies them, and config.mjs loads there. Without pass-keys.mjs it stops with "Cannot find module './pass-keys.mjs'". migrate.ts bundles from its image's files, and fails on `./pass-keys.mjs` without it. The checker's check 63 named the runner image's missing COPY before it was added. With pass-keys.mjs taken out of the server image's COPY, test-coordinator fails, naming `db/pass-keys.mjs` as missing.
- The typechecks for db, scripts, server-portable, mcp-server and evals pass, and so does `bun scripts/check-consistency.ts`.
- **The suites that import the moved code pass,** counted in assertions:
  - test-schema: 4,134 at the default width and 4,134 at 768;
  - test-upgrade: 976;
  - test-preflight: 1,227 against a database, its database rows among them;
  - test-store-sql: 390;
  - test-server: 2,194, on the head merged with main `02e9b0d96`, whose rows it gained (2,168 before);
  - test-coordinator: 71.

**Not taken.**

- **The grants** wait for OB1 PR 1070, as PR 1's record says.
- **The planner settings** (`db/plan-config.mjs`) follow in their own PR, with `sqlMasked`, `ownedFunctionsIn` and `ownedColumnCommentsIn`.
- **The migrations' comments.** Migrations 021, 028 and 030 name config.mjs as the home of the key grammar, the caveat and the evidence rows. A migration is hashed, so its text stays as written.
