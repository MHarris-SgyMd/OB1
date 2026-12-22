# 856. preflight.ts's configuration checks move to server-portable/preflight/, one module per section, over one context; the report is unchanged (SMD-4720)

PR 1 of SMD-4720.

**What changed.**

- **`server-portable/preflight/context.ts`** is new. It holds the report's row types, `newReport()` (the rows and the one `add` that appends to them), and `resolveSettings(env)`. `resolveSettings` trims the environment as the server does, then resolves once what every check reads: the store, embed.ts's resolved configuration, the two endpoints and whether each is local, and the vector mender's and the re-probe's settings. `isLocalEndpoint` moved here too, since the settings read it. A check is handed one `Context`: the settings, `add`, and whether the run is `--deep`. A module reads only its context and its own imports, but for local-endpoint.ts, which also reads the proxy variables from `process.env` and whether it runs in a container.
- **The embedding model and width** are read from embed.ts's resolved configuration (`embeddingModel`, `embeddingDim`), as the ticket asks. preflight used to read them a second time, with the same two expressions over the same db/config.mjs defaults, so the values do not change.
- **The two endpoints** come from that configuration too, where preflight used to resolve them a second time. The values do not change, but a shared endpoint is now one object across the context: `resolvedEmbed.chat === chatEndpoint` now holds, as `chatEndpoint === embEndpoint` already did.
- **Ten check modules**, each exporting `check(ctx)`. Each holds the lines main's preflight.ts had under its section's banner, moved as they were and indented into the function:
  - `configuration.ts`: the store selection;
  - `provider.ts`: the model provider rows and each endpoint's credential;
  - `local-endpoint.ts`: the local endpoint's probe, with its helpers;
  - `egress.ts`: the egress policy and each endpoint's egress row, with `egressRow`;
  - `knobs.ts`: the stop grace, the vector mender, the provider re-probe and the background slots;
  - `access-keys.ts`, `plugins.ts` and `origin.ts`: the access keys, the plugins and the public origin;
  - `database-url.ts`: the connection string and the retired store's leftovers;
  - `version-module.ts`: the generated version module against the tree.

  `access-keys.ts` returns the parsed keys, and `database-url.ts` the connection string, because later rows read both.
- **preflight.ts** builds the context, then runs the modules in the report's order. It keeps everything from the "Connectivity and schema" banner on, with the constants the schema block reads, and goes from 7,545 lines to 6,670. The typed-decision tier's rows read four of the probe's helpers, its two timeout constants and `egressRow`, which preflight.ts now imports from the modules. `egressRow` takes the context as its first argument.
- **What else changed in the moved text:** `export` on those seven names and on `isLocalEndpoint`; the `egressRow` signature; the dynamic imports' paths, one folder deeper; and the settings, which context.ts now resolves. context.ts imports db/config.mjs statically, as preflight.ts already did, so no module loads earlier or later than before. Seven comments that pointed at text now in another file say where it is, and the comment on preflight's old copies of the defaults is reworded for its new place.
- **`server-portable/Dockerfile`** copies the new folder, beside `core` and `rest`. The entrypoint runs preflight before the server, so without the folder the container would not start.
- **test-preflight [1k]** is new: it runs `knobs.ts` in-process over contexts it builds from six environments, with no subprocess and no database. It also holds that the context trims the environment and that a shared endpoint is one object in it.
- **Check 47's `NAMED_NOT_READ`** lists the modules whose messages now name SETUP.md, evals/README.md and jev/h2o/README.md.
- **Two comments in main's other files** named preflight.ts for what moved: db/config.mjs's on `LOCAL_PROVIDER_SERVICES` and provider-health.ts's on `ProbeKind` now name preflight and preflight/local-endpoint.ts.

**Why.** preflight.ts was one 7,545-line script whose checks were module-level statements over module globals. No check could be called alone, and nearly every migration PR edits the file. This PR moves out the first part, the configuration checks, and introduces the context that the next PRs will hand to the schema block and the probes. The ticket plans three more: the schema block, then the `--deep` probes and the report, then, if wanted, the remedy constants as one table.

**Held.**

- **The report.** main's preflight.ts and this branch's ran one after the other on the same environment, every case but one with `--json`. Probe times ("in N ms") and clock ages ("N s ago", and in minutes, hours or days) were masked on both sides. The two outputs were equal in every run:
  - 85 configurations with the database refused, covering each module's branches;
  - 19 of them on an empty database;
  - the same 19 on a migrated database;
  - the same 19 on a seeded one (thoughts, entities, proposals, settled parts).

  The compare does catch a change: with one word of a knobs row changed, it reports the difference.
- **The move.** Against main, with indentation ignored, 60 removed lines do not reappear unchanged in preflight.ts or the modules. Each is one of the changes named above: 11 imports, the two row types and `add`, 19 lines of the old settings (the defaults' destructure, the two expressions, the endpoints' second read, and their comments), 7 exports (`egressRow`'s is counted with its calls), 6 import paths, `egressRow` and its 4 calls, the two intervals with a comment (`MEND` and `REPROBE`, now the context's `mend` and `reprobe`), and 6 lines of comments.
- **[1k] has teeth.** Lifted from the suite and run alone, it fails under each of five mutants of knobs.ts: `process.env` read in place of the context's `env`, the chat share judged by the embeddings endpoint's declaration, the stop grace row dropped, the mender and the re-probe swapped, and the slots row said only when set. It also fails under two mutants of context.ts: the environment left untrimmed, and the endpoints resolved a second time. It does not cover the rest of knobs.ts's wording; the suite's subprocess cases hold that.
- **Not in a container.** The compares ran on this Mac, against a refused port or a scratch Postgres, not in the server image. Two paths are taken only in the image: the container branch of the local endpoint's probe, and the absent version module row, since the image has no db/migrations/. Both are moved text, unchanged, and CI's stack job runs the image's preflight and needs `preflight OK`.
- **The image.** With the files laid out as server-portable/Dockerfile copies them, preflight.ts bundles with every import resolved. Without the new COPY line, the bundle fails on each of the eleven `./preflight/` imports.
- **Checks.** server-portable's typecheck covers the eleven modules and passes. So do `bun scripts/check-consistency.ts`, check-unused and check-copies (1,485 copied lines, unchanged).
- **The suites that run preflight** pass, with these assertion counts: test-preflight 1,252 on the branch's last commit, and on the build before the review passes' fixes test-server 2,395, test-plugins 308, test-plugins-sql 146, test-local-provider 322, test-search-path 35, and test-live's long shard ([9] and [29] run preflight) 396.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the ticket asks for the model and width to be read from embed.ts's resolved configuration; the two expressions moved into context.ts as they were | cold-read | context.ts reads `embeddingModel` and `embeddingDim` |
| 1 | [1k] used one endpoint for chat and embeddings, so a slots row that judged the chat share by the embeddings endpoint passed it | mutant | two cases, each endpoint local alone |
| 1 | the defaults' comment said "these four were hardcoded here" in a file that never held them; knobs.ts's header said every knob is read only when set, where the slots row always is; context.ts said a module reads only the context, where the local probe reads the proxy variables | cold-read | each says what holds |
| 1 | the record counted four environments for [1k], five changed comments, and seven exports, and did not say the compares ran outside a container | cold-read | it gives the counts and says what a container adds |
| 2 | the context resolved the two endpoints a second time beside embed.ts's resolved configuration, so a shared endpoint was two objects and `resolvedEmbed.chat === chatEndpoint` read false | run-it | the endpoints come from the resolved configuration; [1k] holds the identity |
| 2 | `resolveSettings` took the environment as trimmed but did not trim it, so a suite's context could read a padded value the server would not | cold-read | it trims; [1k] holds a blank value read as unset |
| 2 | the record said the image bundle fails on one import (it fails on all eleven), that `conn` waits for the configuration to pass (database-url.ts returns it), and called two constants helpers; a comment called the context's reads one resolution; test-preflight's header said every case is a subprocess | cold-read | each says what holds |
| 3 | [1k]'s label said a padded value reads trimmed, where the grace's and the slots' parsers trim on their own and only the blank value held the context's trim | run-it | a padded mender value, which its row echoes trimmed, and a blank re-probe value read as unset |
| 3 | context.ts said the endpoints were "resolved here a second time" before SMD-1902, of a file that did not exist then, and its docblock on the resolved configuration named only the chat models; a comment in preflight.ts did not parse; Not taken left out the version module, which moved too and imports dynamically | cold-read | each says what holds |

## Not taken

- **The context's shape.** The ticket names `{env, add, sql, conn, resolvedEmbed, deep}`. This PR's context carries the settings the configuration checks read, plus `add` and `deep`. `conn` is what database-url.ts returns, and `sql` exists only once the configuration has passed, so both join the context in the schema block's PR.
- **The access keys, the plugins, the public origin, the connection string and the version module in this PR.** The ticket's PR 1 names configuration, provider, egress and knobs. The other configuration checks run before the schema block too and belong to no later PR, so they move here.
- **Static imports in the moved rows.** The provider rows still import config.mjs and entities.ts dynamically, as they did, and so does the version module's row with db/version.mjs. Changing them is not part of a move.
