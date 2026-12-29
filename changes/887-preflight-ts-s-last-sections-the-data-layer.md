# 887. preflight.ts's last sections (the data layer, the --deep probes, the tier, the report) move to preflight/ modules, and preflight.ts is the entry alone; the report is unchanged (SMD-4720)

PR 3 of SMD-4720.

**What changed.**

- **Four modules** under `server-portable/preflight/`, each holding main's lines, moved with the few changes listed below:

  | Module | Its rows | Lines |
  | --- | --- | --- |
  | `data-layer.ts` | data layer, schema (the count's failure explained by its SQLSTATE and a catalog probe) | 228 |
  | `deep.ts` | embedding provider, metadata model, judge model, extraction escalation model, telemetry | 216 |
  | `tier.ts` | decide tier's lone-URL warning; jev tier, egress and decision; decide tier, egress and decision | 175 |
  | `report.ts` | none: it prints the rows and returns the exit code | 30 |

  - `data-layer.ts`'s `check(ctx, conn, configFailed)` returns the store it built, or null. When it returns the store, preflight.ts runs the direct-connection block on a connection of its own, then closes the store, as before.
  - `deep.ts`'s `check(ctx)` under `--deep` starts telemetry, probes the embedding endpoint and each distinct chat model, then adds the telemetry row. Its probe count lives inside `check`, so two calls in one process count apart.
  - `tier.ts`'s `check(ctx, results)` is handed the report's rows so far beside the context: `tierRows` reads its own tier row before it makes a decision.
  - `report.ts`'s `report(results, asJson, log)` prints through `log` (console.log unless a suite passes its own) and returns 0 or 1 as the exit code, which preflight.ts exits with.
- **preflight.ts** goes from 731 lines to 151. It keeps the arguments, the context, the re-embed and re-tag settings the schema areas are handed, the modules' calls in order, and the direct-connection block's `try` and `catch` around preflight/schema/'s `run`.
- **What else changed in the moved text.**
  - The four dynamic import paths, one folder deeper.
  - `tierRows` takes the context and the rows; its two calls pass them.
  - The report's five `console.log` calls are `log`.
  - When a configuration row failed, the data layer's check now returns null, where main had an `else`.
- **A new in-process section, test-preflight [1l].** It runs the report over rows it builds (text and `--json`, exit 0 and 1, `ok` true and false, a warning and a failure each counted in the singular and the plural), and `deep.ts` and `tier.ts` with nothing to dial.
- **Leftovers from PR 2's passes**, as the ticket's comment of 2026-12-21 lists them:
  - `ledger.ts` imports version.mjs's four names statically, beside `migrationSha`, which it already imported statically. The dynamic import gained nothing: index.ts imports ledger.ts statically, so version.mjs loads at start either way.
  - `index.ts`'s comment on `DIRECT_CHECKS` no longer speaks of "the SQL path". Its guide to adding a check now says that a check catches its own errors (SMD-2062), where a remedy sentence lives, which test holds the remedies that name the file last defining a function, and what the capture area's ledger values mean.
  - test-schema part 3's label for 066's predicate no longer names the file that holds it.
  - Comments in `db/version.d.mts`, `db/pass-keys.mjs`, `db/config.mjs` (two), `db/reembed.ts`, `db/sleep.ts`, `db/README.md` (three) and test-schema part 1 [31] named preflight.ts for code its modules now hold. Each now names the module.
- **Comments the move made wrong, now fixed.** The comments in `capture.ts` and `ledger.ts` now name `data-layer.ts` for the schema row. `context.ts`'s header says what `data-layer.ts` returns and what `tier.ts` is handed.
- **Check 47's `NAMED_NOT_READ`** names `data-layer.ts` for db/README.md and `tier.ts` for jev/h2o/README.md, in place of preflight.ts.

**Why.** preflight.ts still ran its last 600 lines as top-level statements over its own globals, so none of them could be called in-process. Every module of preflight now takes the context, and preflight.ts calls them in order.

**Held.**

- **The report.** main's preflight.ts and this branch's ran one after the other in the same environment, and each configuration's output was compared byte for byte, with probe times and clock ages masked. The compare had 85 configurations from PRs 1 and 2. This PR adds 56 for its own rows: 141 in all, with the database refused.
  - Every `--deep` answer: a 401 with and without a credential, a 500, a redirect, a width other than the schema's in each of its three messages, a reply that is not JSON, one that is not an object, a refused connection, and a hosted endpoint with no key. Where the two differ, each was tried with a chat endpoint shared with the embedding provider and with one of its own.
  - The judge and escalation models' own rows.
  - The telemetry row with a collector up, down and malformed.
  - The tier answering, held to another model, held to decide mode's decider, refusing, answering as something else, behind TLS, unresolved, behind a proxy, declared local, and refused by the egress gate, with its `/decide` passing and failing.
  - Decide mode's own tier, and its URL with no decider.

  The two outputs were equal for all 141, and again for 25 each on an empty, a migrated and a seeded database. With the database refused, every configuration fails: by the schema row (108 of the 135 under `--json`) or by a configuration row before it (27). So the text report that passes with warnings shows only on the migrated and seeded databases (`warn-only-text`: "preflight OK (4 warnings)" and "(5 warnings)"), and in [1l].
- **The move.** Compared with main, with indentation ignored, 45 of main's 697 non-blank lines do not reappear unchanged. In the build it was 34; the tidy moved two comments from the top of deep.ts and tier.ts into their `check` and rewrapped them, words kept, which accounts for the other 11:
  - 13 lines of imports, one with its comment;
  - 2 of the settings' destructure and its docblock;
  - the store's type, now `Built`;
  - the 4 dynamic import paths;
  - 4 section banners;
  - `tierRows`' signature and its 2 calls;
  - the report's 5 `console.log` lines and its `process.exit`;
  - the `else` that became a `return`;
  - the 11 lines of the two comments the tidy moved and rewrapped.
- **[1l] has teeth.** Lifted out and run alone, it fails under each of eight mutants:
  - a fix printed under an ok row;
  - an exit of 0 whatever failed;
  - `--json`'s `ok` true whatever failed;
  - one warning called "warnings", and two called "warning";
  - one failure called "problems";
  - the row without `--deep` warning instead of skipping;
  - decide mode's lone URL left unsaid.
- **The image.** With the files laid out as server-portable/Dockerfile copies them, preflight.ts bundles, `deep.ts`'s dynamic imports included. The folder's COPY, which PR 1 added, already copies the new modules. With the folder left out, the bundle fails on `./preflight/report.ts`.
- **Checks.** These pass: the typechecks in server-portable, db and scripts; `bun scripts/check-consistency.ts`; check-unused; and check-copies (1,453 lines in 118 copies, unchanged).
- **Suites**, with these assertion counts, on the branch with main 89589dfac merged in: test-preflight 1,275 (1,267 on main and [1l]'s 8), test-schema 4,464 at both widths, test-upgrade 1,024, test-server 2,459, test-coordinator 71 (it bundles preflight.ts's imports and holds that the image copies every db/ file among them), test-search-path 35, and test-live's long shard ([9] and [29] run preflight) 396.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | index.ts's new guide said every remedy that names a migration file is held by test-schema part 1 [31], which holds only a remedy naming a function's last definer, and gave `ledgerRemedy` a file where it takes a three-digit prefix, leaving out the later files and the unread ledger's clause | cold-read | the guide says what [31] holds and what `ledgerRemedy` takes and gives |
| 1 | [1l] passed with `--json`'s `ok` true whatever failed, and with one failure called "problems" (the second a gap on main too) | mutant | [1l] holds both, and fails under each of seven mutants |
| 1 | the record counted the text report passing with warnings among the configurations with the database refused, where every one fails | run-it | it says where that report shows: on the migrated and seeded databases, and in [1l] |
| 1 | test-schema part 1 [31]'s comment and db/README.md still named preflight.ts for code its modules hold; deep.ts said one probe per endpoint and a telemetry row only when telemetry started; test-preflight's header left [1l] out; context.ts's said a later row reads the store and left data-layer.ts's arguments out | cold-read | each names the module, or says what holds |
| 2 | [1l] held one warning's singular and not two warnings' plural, which the record said it held, and no other suite asserts "preflight OK (N warnings)" | mutant | [1l] holds two warnings' plural, and fails under each of eight mutants |
| 2 | the record said every configuration with the database refused fails the schema row, where 27 of the 135 under `--json` fail a configuration row first and skip it; data-layer.ts's header said the direct-connection block runs over the store it returns, where it opens a connection of its own; the record gave deep.ts 215 lines for 216 | run-it | each says what holds |
| 2 | db/README.md still named preflight.ts for two of plan.ts's checks, the chunk context's count and the trigram index's setting (stale since PR 2) | walkthrough | each names plan.ts |

**Not taken.**

- **The direct-connection block's `try` in a module.** It stays in preflight.ts beside `run`. Each area's header names preflight.ts's catch, and test-preflight [4] finds the `try` there. Moving it would rewrite those for no gain in what can be called in-process: `run` already is.
- **The re-embed and re-tag settings.** They stay in preflight.ts, which hands them to the areas as PR 2 left it. They are the areas' inputs, not a check.
- **The remedy table.** Optional PR 4.
