---
type: changed
bump: patch
tickets: [SMD-4313]
migrations: []
---

## Changelog

The re-embed pass's status half and its operator verbs move from inside `db/reembed.ts`'s run to `db/reembed-status.ts` (SMD-4313's reembed.ts piece). The new module holds them as top-level functions: the pool's rules, the counts and lists the run shares with `--status`, and `--retire`, `--accept-failed`, `--status` and `--dry-run` themselves. Each function that read the run's state now takes the run's context. The server image and the import runner's image copy the new file. Nothing a run prints or does changes.

## Record

reembed.ts's status half and operator verbs move to a module of their own — `--retire`, `--accept-failed`, `--status` and `--dry-run` no longer live inside the run's 1,900-line closure (SMD-4313)

This is SMD-4313's reembed.ts piece, the third of the ticket's four files. The first two were migrate.ts (OB1 PR 1105) and extract-entities.ts (OB1 PR 1112).

**What changed.**

- **`db/reembed-status.ts`** is new. It holds:
  - `poolRules`, the pool's predicates, moved from reembed.ts's top level (`reembedBacklog` and the run still call it);
  - `stoppedBefore`, the line a stopped verb says, also moved from the top level (run()'s start still reads it);
  - the predicates `withCaveat`, `staleUnderThisJob` and `caveatsAtTarget`, and `requeue`;
  - `counts`, `unlabelledPooled` and `judgedAsPreflight`, and the printers `printCounts`, `printCorpusByModel`, `printPreflightNote`, `printFallbacks`, `printDuplicateGroups` and `failuresAndHint`;
  - `retire` (`--retire`), `acceptFailed` (`--accept-failed`) and `printStatus` (`--status` and `--dry-run`), each once the body of the `if` block that held its verb.

  Each moved function that read `reembedWith`'s names was a closure over them. It now takes the run's `StatusContext` instead. The context holds the connection, the job, the writer's out and err, the embedding configuration, the key's target, whether the key is a backfill, whether the schema labels rows, whether preflight sees the key, the pool's rules, and what ob1_config records. It also holds the start's own verdicts: a model change, whether the run records the model, and the refusal of a `--job` naming another model or width.

  Each verb also takes what it was asked and what the start read for it. `--retire` takes its key and the column's width, and `--accept-failed` its ids, `--all` and the schema's refusal; both take `--dry-run` and the run's check of the caller's signal. `printStatus` takes the options its lines name. `retryFailed` is an argument of `unlabelledPooled` and `printStatus`, read at each call; the context holds no copy of it. The run settles it again at its first pool.

  In the moved code, the only lines changed are the signatures and exports, the destructuring of the context and the options, and the calls between the moved functions, which pass the context on. `caveatsAtTarget`, a one-line arrow, now reads `doneButNotAtTarget` from the context's rules and has a docblock. `judgedAsPreflight` and its own docblock sit above `printPreflightNote`'s docblock. In reembed.ts, that docblock stood above both functions. An editor now shows each exported function its own. The module's header says that "the header" and the section names cited in its comments are reembed.ts's.
- **The run calls the same functions where it called them before**, passing the context. The calls are:
  - at each pool's requeues (the data rule's at every pool; the start-over's and the `--retry-*` flags' at the first pool only);
  - at the start's counts, "before" line, corpus and unlabelled rows, and the end's counts;
  - in the summary, or where the run finds nothing to do.

  `reembedWith` builds the context once it has read the key's target and the record. It then hands the three verbs to the module, in the order they had. The file's header names the module.
- **test-engines** holds the module to its census in 13 rows, as it holds extract-status.ts. One existing row is edited. The row "every refuse() call in reembed.ts is returned" read only reembed.ts's text, but the verbs' 16 `refuse()` calls now live in the module, so it found none. It now reads both files, and its rule is unchanged. brain-checks.yml's comment on the step names the module.
- **The images.** server-portable/Dockerfile and deploy/orchestration/runner.Dockerfile copy `db/reembed-status.ts` beside reembed.ts, and `.dockerignore` lets it into the build context. test-coordinator holds the first copy list to the passes' import graph, and check 63 holds the second to the runner's.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments the PR wrote or edited, and this record; no code changed.
- **Four comments elsewhere** named reembed.ts as the home of moved code. They now name the module:
  - db/pass-keys.mjs's and db/pass-keys.d.mts's, on the SET list that returns a claim row to its pool (`requeue`);
  - db/extract-status.ts's, on `returnRows` (`requeue`'s `behind`);
  - db/test-schema.ts's, on migration 028's caveat rule (`withCaveat` and `counts`).

  Migration 028's own comment says the same and is left as shipped.

**Why.** `reembedWith` was one closure of 1,897 lines. The operator's verbs and the run's loop shared its scope, so a reader could not tell which part of its state a verb read. reembed.ts is down from 2,802 lines to 2,237, and `reembedWith` to 1,401.

**Held.**

- **The bodies moved as written.** The 597 moved lines were compared line by line with main's, with indentation ignored. They differ only where What changed says. As a control, the comparison flags the module with one word changed.
- **Every verb prints and does the same.** Main's engine and this branch's each ran 30 steps. Each side used its own copy of one seeded database, and both copies were cloned from one template, so the thought ids match. Under the model's key, the seed held a row of each kind: succeeded, succeeded with the head-window caveat, accepted, failed with a vector, failed without one, failed and written since, a lapsed lease, pending, and the data rule's. It also held unpooled and unlabelled thoughts, a duplicate pair, and an abandoned switch's key. The steps:
  - `--status` and `--dry-run`, plain, with `--retry-failed`, with `--retry-fallbacks`, with other workers, batch, lease and heartbeat, and under the abandoned key and a key preflight cannot see;
  - `--retire` as a dry run, of the current key, of a key with no rows and of another tool's, and for real;
  - `--accept-failed` with no ids, a value that is not an id, ids beside `--all`, a succeeded row, a row with no vector and one written since, one row and `--all` as dry runs, and one row for real, each write followed by `--status`;
  - under a model change, `--status`, `--dry-run`, a `--switch-model` dry run, `--accept-failed` and a follower's dry run;
  - with no model recorded, `--status` and a dry run.

  For every step, the two engines' exit code, stdout and stderr are the same byte for byte.
- **The guards have teeth.** Dropping the file from the runner image's copy fails check 63. Dropping it from the server image's copy, or from `.dockerignore`, fails test-coordinator. A `console.log` or a `process.exit` in the module fails test-engines' census. A `beforeExit` listener at the module's top level, spelt so the census's patterns miss it, fails the module's own import row. A `refuse()` in `retire` left unreturned fails the edited row.
- **The images run.** The files were laid out as each image's COPY lines have them. In the server image's layout, reembed.ts, sleep.ts and coordinator.ts bundle. In the runner's, its four entries bundle, and `runner.ts --self-check` passes; it reads reembed.ts's source for the phrases it sorts refusals by. In both, reembed.ts loads, then refuses because it has no URL. Without `reembed-status.ts`, each bundle fails with "Could not resolve" and each run with "Cannot find module".
- **The typechecks pass** for db and server-portable, and so does `bun scripts/check-consistency.ts`.
- **The suites that run the pass succeed,** and no assertion is edited but the row above. That edit departs from the ticket's Verify, which asks for none; the row read a file that no longer holds the code it checks. Each count below is a number of assertions:
  - test-cli: 601;
  - test-engines: 861, the 848 it had plus the 13 rows above;
  - test-coordinator: 71;
  - test-upgrade: 976;
  - the three test-live shards whose sections run the pass (by its CLI, in-process or under the sleep scheduler): long 396, rest 1,241 and sleep 216.

  test-live's extract, claims and sweep shards, whose sections do not run the pass, are left to the pull request's CI, which runs every suite. `db/ci-parity.sh`, which the ticket's Verify names, is not run. It is CI's local equivalent, and check 35 holds it to run what brain-checks.yml runs. So the pull request's CI stands in for it.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the module's comments sent a reader to "the header" and its sections, which are reembed.ts's, and db/extract-status.ts called `behind` reembed.ts's word, where `requeue` now lives in the module | cold-read | the module's header says whose header it means, and the comment names the module |
| 1 | the record said the pull request's CI runs `db/ci-parity.sh`, which no workflow runs, and did not mark the edited row as a departure from the Verify | cold-read | it says check 35 makes CI stand in for ci-parity, and names the departure |
| 1 | `printPreflightNote`'s docblock stood above `judgedAsPreflight`'s, so the exported function showed none | cold-read | `judgedAsPreflight` sits above that docblock |
| 2 | the record and the module's header said the run's four requeues are the first pool's, where the data rule's runs at every pool; the record, the module's header and the engine's `ctx` docblock left out the start's corpus and unlabelled rows and the nothing-to-do exit's calls; test-schema.ts still named reembed.ts as `withCaveat`'s home; and the context's docblock said `refusalJob` is for another model, where another width is refused too | cold-read | each names the calls where they are, the comment names the module, and the docblock says model or width |

**Not taken.**

- **The ticket's context.** SMD-4313 sketches the context as `{ sql, JOB, out, err, cfg }`, plus the identity fields the verbs read. No moved function reads an identity: this pass has no worker key. The verbs do read the key's target, the record and the start's verdicts, so the context holds those.
- **The caller's signal.** `--retire` and `--accept-failed` stop before their write when the caller's signal was aborted. They call the run's `stoppedEarly`, which they take as an argument; the module holds no copy of its rule.
- **The rest of SMD-4313.** Its consolidate.ts piece is a pull request of its own, and the ticket stays open for it.
