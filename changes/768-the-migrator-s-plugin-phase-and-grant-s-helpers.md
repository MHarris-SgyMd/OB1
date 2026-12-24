# 768. The migrator's plugin phase and --grant's helpers move to modules of their own — the plugin contract no longer lives inside the core migrator's 1,500-line closure (SMD-4747 / 4313)

SMD-4747, with step 4 of SMD-4313 (migrate.ts's piece) folded in, as SMD-4747's notes allow.

**What changed.**

- **`db/migrate-plugins.ts`** is new. It holds the plugin phase, moved from inside `migrateWith`:
  - `loadPluginMigrations` reads the plugins OB1_PLUGINS names, and their files;
  - `pluginsNeedLogin` asks whether a run would log in as a plugin's login role;
  - `migratePlugins` applies each plugin's files on that plugin's own login, recording them in plugin_migrations;
  - `retireSharedLogin` retires the shared login that a brain migrated before SMD-2756 still holds;
  - the `PluginMigrations` type, and `PLUGINS_DIR`, which resolves to `../plugins` from the module as it did from migrate.ts, in a checkout and in the image.

  Each function was a closure over `migrateWith`'s names; it now takes what it reads of the run as arguments:
  - the two that run before the core's files are applied, and before the run takes its lock: `loadPluginMigrations`, called once the core's files are read, takes its options, the substitution values and the writer's err, and `pluginsNeedLogin`, called after the core's refusals, takes the connection;
  - the two that run after the core's files take the run's context (`RunContext`: the connection, the writer, `--dry-run`, the lock, `takeLock` and `begin`), which `migrateWith` builds once its lock and transactions are defined; `migratePlugins` takes the plugins and options too.

  `takeLock` and `begin` stay `migrateWith`'s closures, which the context hands over. In the moved code, the only lines changed are the signatures and exports, the destructuring of the context, `migratePlugins` working out the plugin names it prints, and `loadPluginMigrations` calling `substituteMigration` with the values where it called `migrateWith`'s `substitute`. `migratePlugins`' docblock, now an exported function's, also names the exit 2 it returns when the lock is refused.
- **`db/migrate-grant.ts`** is new and imports nothing. It holds `--grant`'s helpers, which were already top-level in migrate.ts: `--exact`'s `exactRevokes`, `heldBeyond`, `exactRoleRefusal`, `exactTransaction` and the `GrantRefusal` error, and the hint every `--grant` prints where its role may not grant an object. The `--grant` mode itself stays in `migrateWith`.
- **`confineStatStatements`**, which runs migration 096 again where PUBLIC can read pg_stat_statements, is now a top-level function of migrate.ts over the same context, lifted with the plugin functions by SMD-4313's step 4; the `Migration` type is at the top level too.
- **test-engines holds the two modules to its census.** The census read migrate.ts's text alone, so the moved code had left it. It now reads both modules whole, as it reads claim-loop.ts, for no exit, process listener, argv read or console call and no consoleWriter, and holds each module's import to printing nothing, opening no connection and installing no listener. Each import is checked in a child process of its own: by then the suite has imported migrate.ts, and with it both modules, so an import in the suite's own process would run neither module again. That is 26 rows. brain-checks.yml's comment on the step names the libraries the census holds, the two modules among them.
- **The order is kept.** `migrateWith` calls the moved functions where it called them before, in the same order, under the same lock.
- **The migrator's image** (db/Dockerfile) copies both new files beside migrate.ts. `.dockerignore` lets them into the build context, and its comments and db/Dockerfile's on what the image copies name them. release.yml lists them among the paths that start the release rehearsal on a pull request, and the checker's check 31 comment names `migrate-plugins.ts` as where a plugin's SQL is run under its role. deploy/README.md said migrate.ts imports only built-ins, which was already untrue of db/'s own modules before this PR; the sentence now includes them.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments the PR wrote or edited, and this record; no code changed.

**Why.** `migrateWith` was one closure of 1,501 lines, with the plugin phase, a curated contract of its own, nested inside it. A change to the plugin migrator edited the core migrator's closure, and a reader could not tell which of the closure's state a plugin step read. migrate.ts is down from 1,970 lines to 1,483, and `migrateWith` to 1,032.

**Held.**

- **The bodies moved as written.** Compared line by line with main's, indentation ignored, each moved block differs only where What changed says. The blocks come to 578 lines on main, each counted from its docblock to its last line, without the blank lines between them. A control, main's copy with one word changed, is flagged.
- **The census has teeth on the modules.** A `process.exit` added to `migratePlugins` fails test-engines, and so does a `console.log` added to `exactTransaction`; before review pass 1, the exit passed. A process listener added to either module's top level, spelt so the census's patterns miss it, fails that module's own import row; before review pass 2, only migrate.ts's row failed.
- **The migrator prints the same.** Main's migrator and this branch's each ran the same 20 steps, each on a fresh database of its own:
  - `--dry-run` and plain runs with and without the example plugin;
  - the shared login's retirement;
  - 096 run again after PUBLIC is given the view;
  - a drifted plugin file, a name that is no plugin and a name given twice;
  - `--grant` plain, `--exact` and its dry run, and the refusals of a member of another role, an owner and a missing role.

  Every step's exit code, stdout and stderr are the same byte for byte, except the line that prints the plugins' directory, which names each tree's own path.
- **The image runs.** With db/'s files laid out as db/Dockerfile copies them, migrate.ts bundles and runs, and finds the plugins at `../plugins`. Without `migrate-plugins.ts` the bundle fails with "Could not resolve" and the run with "Cannot find module".
- The typechecks for db, scripts and server-portable pass, and so does `bun scripts/check-consistency.ts`.
- **The suites that run the migrator pass,** with no assertion edited, counted in assertions:
  - test-cli: 591;
  - test-engines: 835, the 809 it had and the 26 rows above;
  - test-plugins: 308;
  - test-upgrade: 976;
  - test-plugins-sql: 146, the plugin ledger, each plugin's login role and the shared login's retirement among them;
  - test-plugin-ports: 1,424;
  - test-preflight: 1,227 against a database, `--grant` among its rows;
  - test-live's rest shard: 1,235.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | test-engines' census read migrate.ts alone, so an exit or a console call in the moved code passed | cold-read | the two modules held to the census, 26 rows |
| 2 | the two modules' "installs no process listener" rows imported a module the suite had already loaded, so they could not fail | mutant | each import counted in a child process of its own |

**Not taken.**

- **`confineStatStatements` stays in migrate.ts.** SMD-4747 lists it among the five functions to move into the plugin module. But it re-runs the core's migration 096 on every clean run, whether or not a plugin is named: it is the core's repair, so it is lifted to the top level of migrate.ts instead.
- **The tickets' signatures.** SMD-4313 has each lifted function take `(sql, opts, out, err, lock)`, and SMD-4747 a context of `{sql, lock, writer, dryRun, values}`. But the steps after the core's files take the lock, re-read under it and open transactions with the run's settings, and `takeLock` records a refusal that `migrateWith` reads after the 096 repair. So the context hands over `migrateWith`'s closures `takeLock` and `begin` rather than the bare lock; the moved functions call them, and close over none of the run's state themselves. The two steps before the core's files run before the context exists, so they take their few arguments bare. `RunContext` is declared in migrate-plugins.ts, and migrate.ts imports it for the 096 repair too: were it declared in migrate.ts, migrate-plugins.ts would import its own entry script, the shape SMD-4741 removes from the agent runner.
- **test-schema and the runner image.** SMD-4747 names test-schema's plugin sections, but test-schema never runs migrate.ts, so this PR changes nothing it reads. Both tickets name the orchestration runner's image if a script it builds imports the new modules: none does (it builds ingest-records.ts, reembed.ts, weekly-digest.ts and its runner), so its copy list is unchanged.
- **The rest of SMD-4313.** Its consolidate.ts, extract-entities.ts and reembed.ts pieces are pull requests of their own, and the ticket stays open for them.
