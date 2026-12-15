---
type: changed
bump: patch
tickets: [SMD-4313]
migrations: []
---

## Changelog

The extraction pass's status half moves from inside `db/extract-entities.ts`'s run to `db/extract-status.ts` (SMD-4313's extract-entities.ts step). It holds `--status` and `--dry-run`, and the counts, lists and pool returns the run shares with them. Each is now a top-level function over the run's context. The server image copies the new file, and nothing a run prints or does changes.

## Record

extract-entities.ts's status half moves to a module of its own — `--status`, `--dry-run` and the counts the run shares with them no longer live inside the run's 1,700-line closure (SMD-4313)

SMD-4313's extract-entities.ts piece, the second of its four files after migrate.ts (OB1 PR 1105).

**What changed.**

- **`db/extract-status.ts`** is new. It holds the code that sat under `extractWith`'s "Where the pass stands" banner, and the body of `--status` and `--dry-run`:
  - the partial-row predicates (`partialRow`, `leftOutRow`, `prefixOnlyRow`) and `counts`, with its `Counts` type;
  - the rows a run or a `--switch-key` returns to the pool (`readSince`, `unvouched`, `UNVOUCHED_WORDS`), `countRows` and `returnRows`;
  - the printers: `partialKinds`, `printCounts`, `printGraph`, `printPartials` and `printKept`;
  - `printStatus`, which is `--status` and `--dry-run`: the counts, what a run would return, the lease holders, the graph, the partial rows, the failed rows, the windows kept and a dry run's "would" line.

  Each was a closure over `extractWith`'s names. Each now takes the run's `StatusContext` (the connection, the job, the writer's out and err, the configuration and the windowing), which `extractWith` builds once its job and windowing are settled. `printStatus` also takes the recorded key and the options its lines name. In the moved code, the only lines changed are the signatures and exports, the destructuring of the context and the options, and the calls between the moved functions, which pass the context on.
- **The run calls the same functions where it called them before**, passing the context: the `--switch-key` transaction's return, the `--retry-partial` and `--retry-left-out` statement, the first pass's return of rows another key read since, the pass's counts and the summary. `extractWith`'s header comment names the module, and two comments that pointed "above" at a moved function now name it.
- **test-engines holds the module to its census**, as it holds migrate.ts's two modules: no exit, process listener, argv read or console call and no consoleWriter in the whole file, and an import that prints nothing, opens no connection and installs no listener, counted in a child process of its own. That is 13 rows. brain-checks.yml's comment on the step names it among the libraries the census holds.
- **The server image** (server-portable/Dockerfile) copies `db/extract-status.ts` beside extract-entities.ts, and `.dockerignore` lets it into the build context. test-coordinator holds that copy list to the passes' import graph.

**Why.** `extractWith` was one closure of 1,696 lines, with the operator's reads and the run's loop in one scope, so a reader could not tell which of the closure's state a status line read. extract-entities.ts is down from 2,276 lines to 2,060, and `extractWith` to 1,474.

**Held.**

- **The bodies moved as written.** Compared line by line with main's, indentation ignored, the 225 moved lines differ only where What changed says. A control, the module with one word changed, is flagged.
- **`--status` and `--dry-run` print the same.** On one database seeded with a row of each kind (finished, over a prefix, with windows left out, over the bound, failed, a lapsed lease, pending, unpooled, windows kept, and a row another key read since), main's engine and this branch's each ran 12 steps:
  - `--status`, and `--status` beside `--dry-run`;
  - `--dry-run` plain, with `--retry-failed`, `--retry-partial`, `--retry-left-out --limit 2`, and with other workers, lease and limit;
  - under another key, `--status` and a `--switch-key` dry run;
  - `--status --subjects`, which both refuse;
  - with no key recorded, `--status` and a dry run.

  Every step's exit code, stdout and stderr are the same byte for byte.
- **The guards have teeth.** Dropping the file from the Dockerfile's copy, or from `.dockerignore`, fails test-coordinator. A `console.log` or a `process.exit` in the module fails test-engines' census, and a `beforeExit` listener at its top level, spelt so the census's patterns miss it, fails the module's own import row.
- The typechecks for db and server-portable pass, and so does `bun scripts/check-consistency.ts`.
- **The suites that run the pass pass,** with no assertion edited, counted in assertions:
  - test-cli: 596;
  - test-engines: 848, the 835 it had and the 13 rows above;
  - test-coordinator: 71;
  - test-upgrade: 976;
  - test-live's five shards whose sections run the pass, by its CLI, in-process or under the sleep scheduler: extract 462, claims 254, sleep 216, long 396 and sweep 244.

**Not taken.**

- **The ticket's context.** SMD-4313 sketches the context as `{ sql, JOB, out, err, cfg }` plus the identity fields the verbs read. No moved function reads the worker's identity, and `printKept` reads the windowing, so the context holds the windowing and no identity.
- **The rest of SMD-4313.** Its consolidate.ts and reembed.ts pieces are pull requests of their own, and the ticket stays open for them.
