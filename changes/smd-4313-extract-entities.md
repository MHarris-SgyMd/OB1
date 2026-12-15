---
type: changed
bump: patch
tickets: [SMD-4313]
migrations: []
---

## Changelog

The extraction pass's status half moves from inside `db/extract-entities.ts`'s run to `db/extract-status.ts` (SMD-4313's extract-entities.ts piece). The new module holds, as top-level functions, `--status` and `--dry-run`, the counts and lists the run shares with them, and the predicates and the return of the rows a run sends back to the pool. Each function that read the run's state now takes the run's context. The server image copies the new file. Nothing a run prints or does changes.

## Record

extract-entities.ts's status half moves to a module of its own — `--status`, `--dry-run` and the counts the run shares with them no longer live inside the run's 1,700-line closure (SMD-4313)

This is SMD-4313's extract-entities.ts piece, the second of the ticket's four files. The first was migrate.ts (OB1 PR 1105).

**What changed.**

- **`db/extract-status.ts`** is new. It holds the code that sat under `extractWith`'s "Where the pass stands" banner, and the body of `--status` and `--dry-run`:
  - the partial-row predicates (`partialRow`, `leftOutRow`, `prefixOnlyRow`) and `counts`, with its `Counts` type;
  - the rows a run or a `--switch-key` returns to the pool (`readSince`, `unvouched`, `UNVOUCHED_WORDS`), `countRows` and `returnRows`;
  - the printers `printCounts`, `printGraph`, `printPartials` and `printKept`, and `partialKinds`, which words the two kinds of partial row for the printers, the run's `--retry-partial` line and a dry run's "would" line;
  - `printStatus`, which is `--status` and `--dry-run`. It prints the counts, what a run would return, the lease holders, the graph, the partial rows, the failed rows, the windows kept and a dry run's "would" line.

  Each moved function that read `extractWith`'s names was a closure over them. It now takes the run's `StatusContext`: the connection, the job, the writer's out and err, the configuration and the windowing. `extractWith` builds the context once its job and windowing are settled. `partialKinds` and `UNVOUCHED_WORDS` read none of those names; they move as they were, now exported. `printStatus` also takes the recorded key and the options its lines name. In the moved code, only these lines changed: the signatures and exports, the destructuring of the context and the options, and the calls between the moved functions, which pass the context on.
- **The run calls the same functions where it called them before**, passing the context. The calls are in the `--switch-key` transaction's return, the `--retry-partial` and `--retry-left-out` statement, the first pass's return of rows another key read since, each pass's counts and the summary. In extract-entities.ts, the header comment names the module, and two comments that pointed "above" at a moved function now name it. Three comments elsewhere named extract-entities.ts as `returnRows`' or `counts`' home, and now name the module too: db/pass-keys.mjs's and db/pass-keys.d.mts's on the SET list that returns a claim row to its pool, and server-portable/store-sql.ts's on the pool's counts.
- **test-engines holds the module to its census**, as it holds migrate.ts's two modules. The whole file holds none of the shapes the census forbids, among them an exit, a process listener, an argv read and a console call, and no consoleWriter. Its import prints nothing, opens no connection and installs no listener, each read in a child process that had not loaded it. That is 13 rows. brain-checks.yml's comment on the step names the module among the libraries the census holds.
- **The server image** (server-portable/Dockerfile) copies `db/extract-status.ts` beside extract-entities.ts, and `.dockerignore` lets it into the build context. test-coordinator holds that copy list to the passes' import graph.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments the PR wrote or edited, and this record; no code changed.

**Why.** `extractWith` was one closure of 1,696 lines. The operator's reads and the run's loop shared its scope, so a reader could not tell which part of the closure's state a status line read. extract-entities.ts is down from 2,276 lines to 2,063, and `extractWith` is down to 1,476.

**Held.**

- **The bodies moved as written.** The 225 moved lines were compared line by line with main's, with indentation ignored. They differ only where What changed says. The comparison flags a control: the module with one word changed.
- **`--status` and `--dry-run` print the same.** One database was seeded with a row of each kind: finished, over a prefix, with windows left out, over the bound, failed, a lapsed lease, pending, unpooled, windows kept, and a row another key read since. On it, main's engine and this branch's each ran 12 steps:
  - `--status`, and `--status` beside `--dry-run`;
  - `--dry-run` plain, with `--retry-failed`, `--retry-partial`, `--retry-left-out --limit 2`, and with other workers, lease and limit;
  - under another key, `--status` and a `--switch-key` dry run;
  - `--status --subjects`, which both engines refuse before connecting, so it reaches no moved code (the other 11 steps do);
  - with no key recorded, `--status` and a dry run.

  For every step, the two engines' exit code, stdout and stderr are the same byte for byte.
- **The guards have teeth.** Dropping the file from the Dockerfile's copy, or from `.dockerignore`, fails test-coordinator. A `console.log` or a `process.exit` in the module fails test-engines' census. A `beforeExit` listener at the module's top level, spelt so the census's patterns miss it, fails the module's own import row.
- **The image runs.** The files were laid out as server-portable/Dockerfile copies them. In that layout, extract-entities.ts, sleep.ts and coordinator.ts bundle, and extract-entities.ts loads, then refuses because it has no URL. Without `extract-status.ts`, the bundle fails with "Could not resolve" and the run fails with "Cannot find module".
- **The typechecks pass** for db and server-portable, and so does `bun scripts/check-consistency.ts`.
- **The suites that run the pass succeed,** with no assertion edited. The counts below are assertions:
  - test-cli: 596;
  - test-engines: 848, which is the 835 it had and the 13 rows above;
  - test-coordinator: 71;
  - test-upgrade: 976;
  - the five test-live shards whose sections run the pass (by its CLI, in-process or under the sleep scheduler): extract 462, claims 254, sleep 216, long 396 and sweep 244.

  Two runs are left to the pull request's CI, which runs every suite: test-live's rest shard, whose sections do not run the pass, and `db/ci-parity.sh`, which the ticket's Verify names.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the module's header said the run calls it at its first pass and in its summary, where it also calls it at its start and at every pass | cold-read | the header names each place |
| 1 | the record said every moved name takes the context, and placed the engine's new comment in `extractWith`'s header, where it is the file's | cold-read | the record says which take it, and where the comment is |
| 1 | the record did not say which of the ticket's Verify and Work items it leaves to CI or does not need | cold-read | named in Held and Not taken, and the image's layout rehearsed |
| 2 | three comments outside the two files still named extract-entities.ts as `returnRows`' and `counts`' home, and the record said release.yml's paths name none of the db/ files the server image copies, where they name ten of its 34 | cold-read | the comments name extract-status.ts, and the record names the 24 the paths miss |
| 3 | the engine's `ctx` docblock left out two of the run's uses of the context (the `--retry-*` statement's predicate and a pass's "before" line), and the engine's header and the changelog counted the return of rows among what `--status` shares with the run, where only its predicates are shared | cold-read | the docblock names each use, and the header and changelog name the return apart |

**Not taken.**

- **The ticket's context.** SMD-4313 sketches the context as `{ sql, JOB, out, err, cfg }`, plus the identity fields the verbs read. No moved function reads the worker's identity, and `printKept` reads the windowing. So the context holds the windowing and no identity.
- **The runner image.** The ticket's step 5 adds each new module to the orchestration runner's copy list if a script that the runner image builds imports it. The runner image builds ingest-records.ts, reembed.ts, weekly-digest.ts and its own runner. None of them imports extract-entities.ts, so the copy list is unchanged.
- **release.yml's paths.** The server image copies 34 db/ files. release.yml's pull-request paths name ten of them: the config, pass-key, plan and version modules with their declarations, cli.ts and connect.ts. They name none of the other 24: the coordinator, the passes and the modules they import (extract-entities.ts among them), and sensitivity.ts. So an edit to `extract-status.ts` alone starts no release rehearsal, and the same was already true of an edit to extract-entities.ts. The gap is older than this pull request, which leaves it as it was.
- **The rest of SMD-4313.** Its consolidate.ts and reembed.ts pieces are pull requests of their own, and the ticket stays open for them.
