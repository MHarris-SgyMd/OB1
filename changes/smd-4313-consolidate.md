---
type: changed
bump: patch
tickets: [SMD-4313]
migrations: []
---

## Changelog

The consolidation pass's review and status half moves from inside `db/consolidate.ts`'s run to `db/consolidate-review.ts` (SMD-4313's consolidate.ts piece). As top-level functions, the new module holds `--list`, `--parts`, `--accept`, `--reject`, `--stale`, `--status` and `--dry-run`, and the counts, queue and re-pooling that the run shares with them. Each function that read the run's state now takes the run's context. The server image copies the new file. Nothing a run prints or does changes.

## Record

consolidate.ts's review and status half moves to a module of its own — the operator's verbs no longer live inside the run's 2,900-line closure (SMD-4313)

This is SMD-4313's consolidate.ts piece, the last of the ticket's four files. The first three were migrate.ts (OB1 PR 1105), extract-entities.ts (OB1 PR 1112) and reembed.ts (OB1 PR 1119).

**What changed.**

- **`db/consolidate-review.ts`** is new. It holds:
  - the helpers moved from consolidate.ts's top level: the selections a listing pages by (`partsSelection`, `partsFlags`, `cliSelection` and `selectionFlags`), a capped page's note (`capNote`) and `--status`'s pending-by-pass line (`pendingByPassLine`). consolidate.ts imports the four selection helpers back for `reviewProblem`. It re-exports `capNote` and `pendingByPassLine`, which test-live imports from it;
  - the review's reads and lines: `readStaleStandings`, `lineageClause` and `staleClause`, the listing's row printers, `reviewerText`, `printList`, `printParts`, `printStale`, `has084` and `printRelations`;
  - the pass's standing: `counts`, `printCounts`, `printQueue`, the re-pooling of stale proposals and settled parts (`staleRepoolSql`, `staleToRepool`, `repoolStale`, `partsStore`, `partsToRepool`, `repoolForParts`), `NO_102`, `relationsOff`, and 079's `ticketCallsSaved`, `linkedTickets` and `printTicketCalls`;
  - `review`, the body of the `if (REVIEW_ONLY)` block (a decision, then the listings and `--stale`), and `printStatus`, the body of the `--status` and `--dry-run` block.
- **The context.** Each moved function that read `consolidateWith`'s variables was a closure over them. It now takes the run's `ReviewContext`: the connection, the pass key, the writer's out and err, the embedding configuration, the decide tier, the listing's `--key` and `--after` cursors, the pass's `--k`, `--min-sim` and `--min-confidence`, and `consolidateWith`'s own `leavesParts`. `leavesParts` stays the run's closure because it keeps the run's memo of the parts store, which each poll resets.
- **What a function reads as it stands.** The run changes three things as it polls: whether this role may store relations, whether migration 102 is applied, and the parts memo. `printStatus` takes the first two as arguments, and `printQueue` takes the second; it asks after 084 itself. Each is read at each call and never copied into the context. `review` takes what it was asked, the pass as the decision's actor and the actor's name (resolved at the start), and the run's check of the caller's signal.
- **The run calls the same functions where it called them before**, passing the context. At each pass, it calls the counts, the "before" line and the re-pooling of stale proposals and parts. At its start, at each poll and when a relation's write is refused, it calls `relationsOff` (and `has084` for the start's door). It calls `partsStore` whenever it asks whether it reads the parts, and 079's test and saving for a thought in hand. At each pass's end, it calls the counts again; in its summary, the "after" line and the queue. `consolidateWith` builds the context once the pass key, the decide tier and the listing's options are read. It dispatches the review and the status where their blocks stood. In the moved code, only these lines changed: the signatures and exports, the destructuring of the context and the arguments, the calls between the moved functions (which pass the context and arguments on), and two pointers in `printQueue`: "the header", which now names consolidate.ts's "Stale proposals" section, and "the stale read above", which now names the run's, in consolidate.ts.
- **test-engines** holds the module to its census with 13 rows, as it holds the other status modules. brain-checks.yml's comment on that step names the module.
- **One test-schema row is edited.** "the TypeScript readers spell 066's predicate as the body does" counts the predicate in consolidate.ts, where `--status` spelled it. That spelling is now in the module, so the row reads `consolidate-review.ts`. Its rule, one spelling each, is unchanged.
- **The server image** (server-portable/Dockerfile) copies `db/consolidate-review.ts` beside consolidate.ts, and `.dockerignore` lets it into the build context. test-coordinator holds that copy list to the passes' import graph.
- **Tidied while the files were open.** After the review passes, two readers tidied the comments the PR wrote or edited, and this record; no code changed.
- consolidate.ts's header names the module, and one comment there that named `readStaleStandings` now names its file. Comments in other files that named consolidate.ts as the home of moved code now name the module: two in server-portable/store.ts on `day` (one of them history, which now says where `day` has lived since), one in db/test-live.ts on `day`, one in db/threads.ts on `relationsOff`'s words, and one in db/graph-centrality.ts on `printStale`'s cells.

**Why.** `consolidateWith` was one closure of 2,905 lines. The operator's verbs and the run's loop shared its scope, so a reader could not tell which part of the closure's state a verb read. consolidate.ts is down from 3,643 lines to 2,966, and `consolidateWith` is down to 2,266: 639 lines fewer. The module has 861 lines: besides the moved code, it holds the six helpers from consolidate.ts's top level, and the new types and docblocks.

**Held.**

- **The bodies moved as written.** The moved ranges hold 697 lines on main, counted range by range without the blank lines between ranges. They were compared line by line with main's, ignoring indentation, and differ only where What changed says. As a control, the comparison flags the module when one word in it is changed. The "Judged relations" banner is dropped, since its code is now the module's. The "Where the pass stands" banner stays over the code that stays in consolidate.ts.
- **No moved function closes over the run's state.** Three closures hand the run's state in, and each reads it live. `leavesParts`, in the context, reads the parts memo. `review`'s `passActor` reads the reviewer the start resolved, and its `stoppedEarly` reads the caller's signal. The moved functions call these closures, as migrate-plugins.ts's functions call `takeLock` and `begin`, and close over none of the run's state themselves.
- **Every verb prints and does the same.** Main's engine and this branch's each ran 36 steps. Each side ran on its own copy of one seeded database. Both copies were cloned from one template, so the ids match. The seed held thoughts with entities and vectors. Under the pass key, it had claims (judged, failed, pending, and one whose lease lapsed) and thoughts not yet pooled. Its proposals were pending, undirected, stale (one whose thought a run pools again), rejected, or on a lineage pair. Its judged relations stood under two keys (a distinct among them), and it had a settled part. It also had two thoughts from 2020, so `--stale` has an entity to list. The steps, grouped by kind:
  - `--status`, and `--dry-run` three ways: plain, with `--retry-failed --limit 2`, and with other workers, lease, heartbeat, `--k` and `--min-sim` (4 steps);
  - in decide mode (a decider and its tier configured), `--status`, a `--dry-run --retry-failed`, and `--list pending` (3);
  - `--list` pending, all, stale, lineage, rejected and relations; `--list pending` under the pass's key, and `--list relations` and `--list all` under the other key (9);
  - `--parts`, `--parts all`, `--parts all` under the pass's key, and `--stale 30` and `--stale 1` (5);
  - `--accept` of an id that names no proposal, of an undirected one without `--direction` and of a lineage one (each refused), of the undirected one with `--direction older`, the stale one and the rejected one (each accepted), and, after one of the pending pair's texts moved, of that pair (refused as edited since judged), with `--force` (accepted) and with `--force` again (already accepted) (9);
  - `--list accepted`, `--reject` with `--note`, `--reject` beside `--list all`, and `--accept --force` of the lineage one beside `--stale 30` (4);
  - `--status`, and a `--dry-run --retry-failed`, after the decisions (2).

  For every step, the two engines' exit code, stdout and stderr are the same byte for byte. No step reaches a proposal with a WRITER flag, a resolved worker key, or a brain short of 094 or 114. test-live's rest shard, which passed, holds the WRITER flag's refusals.
- **The guards have teeth.** Dropping the module from the server image's copy list, or from `.dockerignore`, fails test-coordinator. A `console.log` or a `process.exit` in the module fails test-engines' census. A `beforeExit` listener at the module's top level, spelt so the census's patterns miss it, fails the module's own import row. A second spelling of 066's predicate in the module fails the edited test-schema row.
- **The image runs.** The files were laid out as server-portable/Dockerfile copies them. In that layout, consolidate.ts, sleep.ts and coordinator.ts bundle. consolidate.ts loads, then refuses because it has no URL. Without `consolidate-review.ts`, the bundle fails with "Could not resolve" and the run with "Cannot find module".
- **The typechecks pass** for db and server-portable, and so does `bun scripts/check-consistency.ts`. Neither consolidate.ts nor the module has an unused local or import (`tsc --noUnusedLocals`).
- **The suites that run the pass succeed,** and no assertion is edited except the test-schema row above. Each count below is a number of assertions:
  - test-cli: 606;
  - test-engines: 874, the 861 it had plus the 13 rows above;
  - test-coordinator: 71;
  - test-schema: 4,152, the edited row among them;
  - test-upgrade: 976;
  - the three test-live shards whose sections run the pass (by its CLI, in-process or under the sleep scheduler): rest 1,241, sleep 216 and extract 462.

  The pull request's CI runs every suite, including those not run here: test-live's long, claims and sweep shards, whose sections do not run the pass, and test-schema at its second width. The ticket's Verify names `db/ci-parity.sh`, which was not run. It is CI's local equivalent: check 35 holds it to run what brain-checks.yml runs. So the pull request's CI stands in for it.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `printQueue`'s "see the header" now pointed at the module's header, where the stale rows' placing is consolidate.ts's "Stale proposals"; and comments in server-portable/store.ts, db/test-live.ts and db/threads.ts still named consolidate.ts as the home of `day` and `relationsOff`'s words | cold-read | the comment names consolidate.ts's section, and the three name the module |
| 1 | the record said `printQueue` takes whether relations are stored, and did not say how the moved functions square with the Verify's "closes over no engine state" or set the shrink beside the module's size | cold-read | it names `printQueue`'s one argument, the three closures handed in, and the sizes side by side |
| 1 | `review`'s docblock said "in that order" before naming another, the context's said the tier is null in judge mode alone, and the census comment and brain-checks.yml called this module a status half | cold-read | each says what the code does |
| 2 | the record gave the module's size from before pass 1's comment lines, said the moved code changed nothing but signatures and calls where pass 1 had rewritten one comment, and said the dropped "Judged relations" banner moved; the lists of the run's calls into the module left out `partsStore`, `has084` and the "after" line, the module's header two of the arguments, and db/graph-centrality.ts and store.ts's history still named consolidate.ts as code's home | cold-read | the sizes recounted, each sentence says what the code does, and both comments name the module |
| 3 | the record said the comparison's accepts of a stale and a rejected proposal were refused, where both were accepted, named a `--direction` step that met an accept already made, and listed fewer steps than it counted; the module's header and the record also had the summary read the counts, where each pass's end does | cold-read | the comparison runs a real undirected accept, an edited-since refusal, decide mode and the rest, 36 steps, and the record lists them grouped by kind, each with what it did |
| 4 | the pass-3 row said the record lists the steps as the script runs them, where it groups them by kind; `--stale` listed no entity in the comparison, nor did a dry run pool a stale proposal again; a moved comment pointed at "the stale read above", which is the run's, in consolidate.ts; and the module's header called `--status`'s pending-by-pass line a selection | cold-read | the row says grouped by kind, the seed gives `--stale` a row and a dry run one stale proposal to pool, the comment names consolidate.ts, and the header names the line |

**Not taken.**

- **The ticket's context.** SMD-4313 sketches the context as `{ sql, JOB, out, err, cfg }`, plus the identity fields the verbs read. The review takes the identity the start resolved (the actor and its name) as arguments instead. The context holds what is fixed once the run has started.
- **The relations flags and the parts memo stay the run's**, as the ticket's step 3 says: `RELATIONS_OFF`, `HAS_102` and the lines they say, `storesNow`, and `leavesParts` with its memo. The start's reads of 079 and 102 stay beside them too.
- **The module's exports.** As the other status modules do, it exports every moved name, even those that only the module itself calls.
- **The CLI's `review` local.** The CLI block's `const review = reviewProblem(…)` shadows the imported `review`; the block never calls the verb, so the name is left as main wrote it.
- **SMD-4446's drafts.** OB1 PRs 1071, 1072 and 1107 edit consolidate.ts too. The maintainer chose on 2026-12-15 to take this piece now and reconcile the two when the drafts merge.
