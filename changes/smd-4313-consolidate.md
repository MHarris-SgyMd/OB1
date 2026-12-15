---
type: changed
bump: patch
tickets: [SMD-4313]
migrations: []
---

## Changelog

The consolidation pass's review and status half moves from inside `db/consolidate.ts`'s run to `db/consolidate-review.ts` (SMD-4313's consolidate.ts piece). The new module holds `--list`, `--parts`, `--accept`, `--reject`, `--stale`, `--status` and `--dry-run`, and the counts, queue and re-pooling the run shares with them, as top-level functions. Each function that read the run's state now takes the run's context. The server image copies the new file, and nothing a run prints or does changes.

## Record

consolidate.ts's review and status half moves to a module of its own — the operator's verbs no longer live inside the run's 2,900-line closure (SMD-4313)

This is SMD-4313's consolidate.ts piece, the last of the ticket's four files. The first three were migrate.ts (OB1 PR 1105), extract-entities.ts (OB1 PR 1112) and reembed.ts (OB1 PR 1119).

**What changed.**

- **`db/consolidate-review.ts`** is new. It holds:
  - the selections a listing pages by (`partsSelection`, `partsFlags`, `cliSelection`, `selectionFlags`, `capNote`, `pendingByPassLine`), moved from consolidate.ts's top level; consolidate.ts imports the first four back for `reviewProblem`, and re-exports `capNote` and `pendingByPassLine`, which test-live imports from it;
  - the review's reads and lines: `readStaleStandings`, `lineageClause` and `staleClause`, the listing's row printers, `reviewerText`, `printList`, `printParts`, `printStale`, `has084` and `printRelations`;
  - the pass's standing: `counts`, `printCounts`, `printQueue`, the stale proposals' and the settled parts' re-pooling (`staleRepoolSql`, `staleToRepool`, `repoolStale`, `partsStore`, `partsToRepool`, `repoolForParts`), `NO_102`, `relationsOff`, and 079's `ticketCallsSaved`, `linkedTickets` and `printTicketCalls`;
  - `review`, the body of the `if (REVIEW_ONLY)` block (a decision, then the listings and `--stale`), and `printStatus`, the body of the `--status` and `--dry-run` block.
- **The context.** Each moved function that read `consolidateWith`'s names was a closure over them. It now takes the run's `ReviewContext`: the connection, the pass key, the writer's out and err, the embedding configuration, the decide tier, the listing's `--key` and `--after` cursors, the pass's `--k`, `--min-sim` and `--min-confidence`, and `consolidateWith`'s own `leavesParts`. `leavesParts` stays the run's closure because it keeps the run's memo of the parts store, which each poll resets.
- **What a function reads as it stands.** The run changes three things as it polls: whether this role may store relations, whether migration 102 is applied, and that memo. `printQueue` and `printStatus` take the first two as arguments, read at each call, never copies in the context. `review` takes what it was asked, the pass as the decision's actor and its name (resolved at the start), and the run's check of the caller's signal.
- **The run calls the same functions where it called them before**, passing the context: at each pass, the counts and the stale proposals' and parts' re-pooling; at its start, at each poll and when a relation's write is refused, `relationsOff`; for a thought in hand, 079's test and saving; and in its summary, the counts and the queue. `consolidateWith` builds the context once the pass key, the decide tier and the listing's options are read, and dispatches the review and the status where their blocks stood. In the moved code, the only lines changed are the signatures and exports, the destructuring of the context and the arguments, and the calls between the moved functions, which pass them on.
- **test-engines** holds the module to its census, as it holds the other status modules: 13 rows. brain-checks.yml's comment on the step names the module.
- **One test-schema row is edited.** "the TypeScript readers spell 066's predicate as the body does" counts the predicate in consolidate.ts, where `--status` spelled it. That count is now in the module, so the row reads `consolidate-review.ts`; its rule, one spelling each, is unchanged.
- **The server image** (server-portable/Dockerfile) copies `db/consolidate-review.ts` beside consolidate.ts, and `.dockerignore` lets it into the build context. test-coordinator holds that copy list to the passes' import graph.
- The file's header names the module, and one comment that named `readStaleStandings` names its file.

**Why.** `consolidateWith` was one closure of 2,905 lines, with the operator's verbs and the run's loop in one scope, so a reader could not tell which part of the closure's state a verb read. consolidate.ts is down from 3,643 lines to 2,962, and `consolidateWith` to 2,264.

**Held.**

- **The bodies moved as written.** The 697 moved lines were compared line by line with main's, with indentation ignored. They differ only where What changed says. As a control, the comparison flags the module with one word changed.
- **Every verb prints and does the same.** Main's engine and this branch's each ran 32 steps. Each side used its own copy of one seeded database, and both copies were cloned from one template, so the ids match. The seed held thoughts with entities and vectors, claims under the pass key (judged, failed, a lapsed lease, pending, and thoughts not yet pooled), proposals pending, undirected, stale, rejected and on a lineage pair, judged relations under two keys (a distinct among them), and a settled part. The steps:
  - `--status`, and `--dry-run` plain, with `--retry-failed --limit 2`, and with other workers, lease, heartbeat, `--k` and `--min-sim`;
  - `--list` pending, all, stale, lineage, rejected and relations, and under `--key`;
  - `--parts`, `--parts all` and under `--key`, and `--stale` twice;
  - `--accept` of a proposal that is none, an undirected, a lineage, a stale and a rejected one (each refused), one for real and again, and with `--force` (with `--direction`, and beside `--stale`);
  - `--reject`, and beside `--list all`;
  - `--status` and a dry run after the decisions.

  For every step, the two engines' exit code, stdout and stderr are the same byte for byte.
- **The guards have teeth.** Dropping the file from the server image's copy, or from `.dockerignore`, fails test-coordinator. A `console.log` or a `process.exit` in the module fails test-engines' census, and a `beforeExit` listener at the module's top level, spelt so the census's patterns miss it, fails the module's own import row. A second spelling of 066's predicate in the module fails the edited test-schema row.
- **The image runs.** The files were laid out as server-portable/Dockerfile copies them. In that layout, consolidate.ts, sleep.ts and coordinator.ts bundle, and consolidate.ts loads, then refuses because it has no URL. Without `consolidate-review.ts`, the bundle fails with "Could not resolve" and the run with "Cannot find module".
- **The typechecks pass** for db and server-portable, and so does `bun scripts/check-consistency.ts`. Neither file has an unused local or import (`tsc --noUnusedLocals`).
- **The suites that run the pass succeed,** and no assertion is edited but the test-schema row above. Each count below is a number of assertions:
  - test-cli: 606;
  - test-engines: 874, the 861 it had plus the 13 rows above;
  - test-coordinator: 71;
  - test-schema: 4,152, the edited row among them;
  - test-upgrade: 976;
  - the three test-live shards whose sections run the pass (by its CLI, in-process or under the sleep scheduler): rest 1,241, sleep 216 and extract 462.

  Left to the pull request's CI, which runs every suite: test-live's long, claims and sweep shards, whose sections do not run the pass, and test-schema at its second width. `db/ci-parity.sh`, which the ticket's Verify names, is not run: it is CI's local equivalent, which check 35 holds to run what brain-checks.yml runs, so the pull request's CI stands in for it.

**Not taken.**

- **The ticket's context.** SMD-4313 sketches the context as `{ sql, JOB, out, err, cfg }`, plus the identity fields the verbs read. The review reads the identity the start resolved (the actor and its name), which it takes as arguments; the context holds what is fixed once the run has started.
- **The relations flags and the parts memo stay the run's**, as the ticket's step 3 says: `RELATIONS_OFF`, `HAS_102` and the lines they say, `storesNow`, and `leavesParts` with its memo. The start's reads of 079 and 102 stay too, beside them.
- **SMD-4446's drafts.** OB1 PRs 1071, 1072 and 1107 edit consolidate.ts too. The maintainer chose on 2026-12-15 to take this piece now and reconcile the two when the drafts merge.
