# 876. db/config.mjs's extraction settings, pass remedies and plugin logins move to three modules of their own — config.mjs holds the embedding and model contract, under 1,100 lines (SMD-4745)

PR 5 of SMD-4745.

**What changed.**

- **Three new modules take 26 of config.mjs's exports.** Each comes with a `.d.mts`. The code moved as it was, except for five phrases (under Comments and docs, below).
  - **`db/extract-config.mjs`** (18 exports, plus the `ExtractWindowFrom` type) imports nothing. It holds `KNOWN_CHAT_MODEL_WINDOW`; what an extraction call costs and may answer; the window that fits a served context, and the context a window needs; the three switches measurement decided; the window bounds and their resolvers; and the malformed-answer alarm.
  - **`db/pass-remedies.mjs`** (2 exports) holds the pass remedies, `restartCommand` and `startRefusalRemedy`. It also holds `coordinatorUp`, a private helper that `restartCommand` uses to build the coordinator's recreate. It imports `DECIDE_KEY_TAIL_SQL` and `poolModelFor` from pass-keys.mjs.
  - **`db/plugin-logins.mjs`** (6 exports) holds `PLUGIN_NAME_RE` through `pluginForeignOwned`. It imports `createHmac` from node:crypto.
- **config.mjs imports nothing back.** It no longer needs `createHmac`, `DECIDE_KEY_TAIL_SQL` or `poolModelFor`. It now imports two names from pass-keys.mjs instead of four, and pass-keys.mjs's header says so.
- **`KNOWN_CHAT_MODEL_WINDOW` moved with extraction.** It is the served context of the chat models extraction runs on, not part of the embedding contract. Outside the tests, its one reader is `resolveExtractWindow`; test-thoughts adds entries to it and takes them out.
- **The images.** Each image copies the new modules its code imports:
  - the server's (server-portable/Dockerfile) copies all three, with their `.d.mts`, for preflight, the capture path, the coordinator's passes and the plugin store;
  - the orchestration runner's (deploy/orchestration/runner.Dockerfile) copies extract-config.mjs and plugin-logins.mjs, with their `.d.mts`, for `embed.ts`, `entities.ts`, `store.ts` and `store-sql.ts`;
  - the migrator's (db/Dockerfile) copies plugin-logins.mjs, for `migrate-plugins.ts`.

  release.yml adds the six new files to the paths that start the release rehearsal on a pull request. In the Dockerfiles and .dockerignore, the comments on what each image copies name the new modules. Each module's header names the images that copy it.
- **The importers import from the new modules directly.** config.mjs re-exports nothing. That is 20 imports in 18 files, four of them dynamic. Eight imports took both moved names and names that stay; each is now two imports.
- **Two readers that an import search misses.** deploy/canary.sh and brain-checks.yml's `derived()` import `pluginLoginPassword` from a path held in an environment variable. Both now import plugin-logins.mjs, and the variable is `OB1_PLUGIN_LOGINS`, not `OB1_CONFIG`.
- **The checker.** Check 54 makes an exception for the one line that says "Open Brain" (the Linear initiative's default name, in `startRefusalRemedy`). The exception follows the line to pass-remedies.mjs.
- **Two messages name the new module.** They are the extraction worker's malformed-answer alarm and the extraction window's description (in preflight's row and the worker's dry run). Both named `db/config.mjs` for the constant they cite. Both now name `db/extract-config.mjs`, and so do the three assertions that quote them, in test-live [10] and test-preflight.
- **Comments and docs.** Where they named config.mjs as the home of a moved name, they now name its new module. Comments the longer name pushed past their width were rewrapped; so were three of the four README lines it pushed past 80 columns, the fourth, db/README.md's on the answer budget, left where the line after it already ran long on main. This touched comments in 17 source files, and lines in db/README.md, evals/README.md, plugins/example/README.md and deploy/.env.example. Two more edits sit beside them:
  - **The five phrases that changed in the move.** Four moved comments used a name that stays in config.mjs bare, as if it were their own file's: `KNOWN_MODEL_WINDOW` twice and `resolveChunkTokens` twice in extract-config.mjs, and `trimmedEnv` in plugin-logins.mjs. These five phrases now say `config.mjs's`.
  - **config.d.mts's header.** It said shell tooling reads config.mjs. Its only shell readers were the two that now import plugin-logins.mjs, so the header no longer says so.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments and this record; no code changed. Beyond rewording and rewrapping, one comment the move had made wrong is fixed: migrate-plugins.ts's header said it imports only modules migrate.ts imports, so the migrator's image needs no other file for it. It imports plugin-logins.mjs too, which the image copies for it alone. The new modules' headers name what each holds and who prints the remedies, and the server image's Dockerfile lists its seven db/ modules one by one.

**Why.** config.mjs is to hold the embedding and model contract. After PR 4 it still held 1,420 lines. On 2026-12-21 the maintainer chose one more PR to bring it under about 1,100. It now holds 1,027.

**Held.**

- **The move keeps its words.** A word-by-word comparison against main finds that what config.mjs and config.d.mts lost is what the three new modules and their `.d.mts` files hold below their headers and imports, in main's order within each file. The only differences are the five phrases above and config.d.mts's own edited header. config.mjs lost 4,118 words of code and comments; config.d.mts lost 813 words of declarations, besides its header's. A reflowed comment compares the same; an edited phrase shows.
- **No module uses a name it does not import.** With comments stripped, none of config.mjs, the three new modules, pass-keys.mjs, plan-config.mjs and grants.mjs uses another's name without importing it. A planted use is caught.
- **Every export is declared.** Each of db's nine `.mjs` modules exports exactly what its `.d.mts` declares: config 51, extract-config 18, grants 17, pass-keys 29, pass-remedies 2, plan-config 46, plugin-logins 6, sql-rules 6, version 10.
- **Every static import resolves.** A `bun build` of every changed module finds every imported name. A control that imports a name plugin-logins.mjs lacks fails with "No matching export". A scan of every import form finds no import of a moved name from config.mjs.
- **Each image.** Each image's db/ files were laid out as its Dockerfile copies them. In that layout, config.mjs and each module its code imports load, and migrate.ts bundles. Taking any module out of an image's COPY fails that image's guard:
  - for the server's three modules, test-coordinator;
  - for the runner's two, the checker's check 63;
  - for the migrator's one, only this PR's rehearsal, whose bundle fails with "Could not resolve".

  Nothing in the checkout holds db/Dockerfile's COPY to what migrate.ts imports. So a module missing there would show only when a stack job runs the migrator.
- **The same password.** `derived()`'s command, run against plugin-logins.mjs, prints the password that main's config.mjs derives from the same secret.
- **The typechecks and the checkers pass:** the typechecks of db, scripts, server-portable, mcp-server and evals; `bun scripts/check-consistency.ts`; and check-copies, unchanged at 1,453 lines in 118 copies.
- **The suites that import the moved code or quote its messages pass** on the branch with main merged in (`9ed90dedb`). The counts are assertions:
  - test-schema: 4,413 at the default width and 4,413 at 768;
  - test-upgrade: 1,018;
  - test-preflight: 1,266 against a database, the extraction window's message among them;
  - test-live's claims shard: 254, section [10]'s two edited assertions among them;
  - test-store-sql 397, test-e2e-sql 801, test-server 2,457 and test-coordinator 71;
  - test-thoughts 1,110 and test-local-provider 322, which import the extraction settings;
  - test-plugins 313, test-plugins-sql 146 and test-plugin-ports 1,459, which import the plugin logins;
  - test-worker-bootstrap: 191.

**Not taken.**

- **The pass remedies did not go to extract-config.mjs.** The ticket's plan put them there, as words the extraction code prints. It does not print them: preflight's workers and sleep rows and the sleep scheduler do. So they have a module of their own.
- **The smaller families stay in config.mjs:** the env reader and the pipeline tiers; `versionAtLeast` and the local-host check; the migration-name rule and the lock timeout; the migration lock; and the query log. config.mjs is under 1,100 lines without moving them.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | config.d.mts's header said shell tooling reads config.mjs, whose only shell readers this PR moves to plugin-logins.mjs; two moved comments named config.mjs's symbols as if their own file's; the record counted eight modules where it lists nine; and three rewraps left a long or a short line | cold-read | the header names the two importers alone, the comments say `config.mjs's`, the record says nine, and the lines are rewrapped |
| 2 | the record named a guard for the migrator's image the checkout does not have (its bundle was this PR's rehearsal alone), its Changelog said nothing changes where two printed messages do, three more moved comments named a name config.mjs keeps bare, and a rewrap left a long line in db/Dockerfile | cold-read | the record says the migrator's image has no guard and which messages change, the comments say `config.mjs's`, and the line is rewrapped |
| 3 | the record called `coordinatorUp` the helper both remedies share (only `restartCommand` calls it), counted five comments where four hold the five phrases, set one module's lost words beside the others' held ones, said the table's one reader in code where a test reads it too, and kept a bullet on migrations' comments when no migration names a moved name; 15 comment lines the renames pushed past 80 columns, .dockerignore's "but" read two ways, and plugin-logins.mjs's header left out the manifest check | cold-read | each is corrected, the comment lines rewrapped |
