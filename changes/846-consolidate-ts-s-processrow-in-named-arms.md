# 846. consolidate.ts's processRow, in named arms — each write a judged pair makes can be read and changed apart (SMD-4731)

**What changed.** Each arm moves out of `processRow` into a function of its own, beside `settleStale` inside `consolidateWith`. Its lines are kept as they were, but for the indent, the few lines that now take what the arm needs or return what it did, and the comments that now say where moved code went (Held lists which). The four functions that handle one judged pair take one small context object, `JudgedPair`. It holds the thought in hand and the pair's older side, each as read for the judge; the pair's candidate row (its similarity and shared entities); the judgement and its score; and the pair's stale proposal. Two of the four, the parts' writes and the removal, also add to what the attempt keeps across its pairs. They take that state by name, as `AttemptState`, so its sets are not passed by position beside others of the same type, and both declare their return types. `settleLeftStale` runs after the pair loop. It takes the thought's stale rows, the pairs the loop reached, the pairs whose waiting part was kept, and the pairs left to decide mode.

- **`writeParts`** writes the settled parts the writer named (decide version 6). It returns what each write came to (for the dump), which text a write found moved, whether a thought was gone, the store's refusals, and the rows the writes made or met.
- **`removeAfterJudgement`** removes the pair's waiting parts that the judgement did not record again. It keeps a part where the answer was not read, or not read whole; where the answer names the part's statement in an item that makes no row; where the answer quotes a statement of the part's thought that was not read back; and where the store refuses the removal. It returns whether nothing more of the judgement is recorded, which text a removal found moved, and how many more of the pair's waiting parts are left with the part whose removal found it.
- **`writeProposal`** records the pair's proposal, or replaces its stale proposal in place. Where the verdict proposes nothing or is under the floor, it settles the stale proposal instead.
- **`recordRelation`** writes the pair's relation (084 and 102), and counts each relation the brain could not store.
- **`settleLeftStale`** settles the stale proposals no candidate reached. It runs after the pair loop, where that code ran before.

`processRow` still sets the order the arms run in, and keeps the comments that say why: the parts are written before the proposal; the removal runs only where nothing yet keeps the judgement from being recorded; and nothing is written of a judgement of a text that is no longer there. The comments that described each arm now head its function.

**Why.** `processRow` was 924 lines, from the read of the thought's stale rows to its outcome, with every verdict arm written inline. A change to one arm meant reading the whole function. SMD-4313 had already moved consolidation's review commands out, into db/consolidate-review.ts.

**Held.**

- **The moved lines are main's.** The diff of consolidate.ts removes 360 lines. All but 44 of them are among the lines it adds, setting aside white space and a comment's `//` or ` * `. The 44 are:
  - five of main's branch lines (the lines that choose a path), now the call sites' `judgedAway` tests, `writeProposal`'s floor test and `recordRelation`'s `RELATIONS_OFF` test;
  - two comments the call sites now say in other words;
  - three declarations: `waiting`, now `removeAfterJudgement`'s parameter; `recorded`, now `writeProposal`'s own, typed `Recorded`; `relation`, now `processRow`'s `const`, set from `recordRelation`;
  - `relation = r.action`, which is now `recordRelation`'s return;
  - 33 lines of nine comments, rewrapped. Each pointed at code that is now elsewhere ("above", "below", "the last loop", or `processRow`), and now names where that code is. Two of them list the ways a pair's call fails, and now also name the tier's refusal, which main's words left out.

  In the other direction, 163 of the 479 lines the diff adds are not among those it removes. They are the functions' signatures, types (`JudgedPair`, `AttemptState`, `PartWrites`, `Recorded`), docblocks and returns; the call sites and the `attempt` object; main's tests reshaped for a function of their own (`writeProposal`'s floor test as an `if`, `recordRelation`'s `RELATIONS_OFF` test as an early return with its count, and `writeProposal`'s `let recorded` typed `Recorded`); `removeAfterJudgement`'s own `judgedAway`, `textMoved` and `alsoLeft`; and the comments' new words. None is a new step of the pass.
- **Main's code and this branch's write the same rows and print the same words.** A seeded brain, cloned twice, ran the same 24 phases on each clone: main's consolidate.ts on one, this branch's on the other. Each side had its own stub judge, writer and decide tier. The phases are:
  - a judge-mode pass and two decide-mode passes, each with --dump, then a retry of each mode;
  - --status in each mode, --list (pending, all, stale, rejected, lineage, relations, and by key) and --parts (pending, all, stale);
  - two --accept and two --reject, then --list (accepted, all) and --status again.

  The seed reaches every arm: proposals recorded, under the floor, without a direction and replaced in place; malformed answers; relations of each word, distinct among them; stale proposals settled by their pair's judgement, settled as no longer a candidate, and left waiting on a vector; parts recorded; a waiting part kept for an unread answer, one kept for an item that makes no row, one removed before the first pair, and one removed after its pair's judgement; pairs left to decide mode.

  Both sides wrote the same 85 files. The compare reads 83 of them, all but the stub's ports and log, and the 83 are equal on both sides:

  - 72 phase files: each phase's output, error and exit code;
  - 6 snapshots of the proposals, relations, parts, claims, lineage and thoughts, one after each of the 5 passes and one after the review commands;
  - 4 dumps (the judge-mode retry's pairs both draw malformed answers, which reach no dump, on either side);
  - a log of the compare's own SQL, empty on both sides.

  Ports, timings and the ids of rows each side made are masked.
- **The compare sees a broken arm.** Seven mutants of the new code change the compare's output: the judgement's held-back state dropped, a relation written for a judgement held back, the stale proposal not passed to the arms, the attempt's unsettled list not passed, the removal's held-back state or the proposal's outcome not returned, and the relation's action not returned.
- **test-live's rows see the rest.** Of the 16 mutants in all, the nine whose effect the compare cannot see were each run through test-live's rest shard, which holds consolidation's section [16]. Eight of them fail named rows of [16] (the number after each is the rows it failed):
  - three mutants where a removal finds a text moved, dropping the put-back's words, the parts left with it, or the move itself (6, 1 and 10);
  - a part's write that found a text moved, not returned (20);
  - a proposal written for a judgement that is held back (13);
  - the attempt's waiting parts not marked dealt by the removal (2);
  - the rows a write recorded again not passed to `writeParts` (1);
  - a brain that stores no relations counting none as not stored: 084 missing, or the grant on its table revoked (3).

  These rows reach paths the seed does not drive to the end: a text that moves while a pair is judged (only a stub that edits a thought during its call reaches it); a thought put back, or failed past the bound, where `dealt` and the rows recorded again are read; a held-back judgement that would propose; and a brain without 084. The ninth mutant, G7, is under Not taken.
- **test-live passes in all six shards, and test-engines passes, with no assertion edited.** Each shard ran here on a throwaway Postgres (db/with-postgres.sh), with model-call slots off, twice: on the build, and again on the code as it stands, with the same counts. After each review pass that edited code (pass 2: `notRead` passed in; pass 3: the attempt's state and the removal's inputs passed by name), the compare and the rest shard ran again, with the same results. The mutants whose text the edit moved ran again too, and failed as before. The counts, in assertions:
  - claims: 254;
  - rest: 1,277, consolidation's [16] among them;
  - long: 396;
  - extract: 462;
  - sleep: 216, the scheduler's [38] and [38c] consolidation among them;
  - sweep: 244.
- **The checks pass:** the typechecks for db, server-portable and scripts, `bun scripts/check-consistency.ts`, `bun scripts/check-unused.ts` and `bun scripts/check-copies.ts`. So do the other suites: test-engines (979), test-cli (616), test-connect (1,096), test-worker-bootstrap (189) and test-coordinator (71). Each ran on this branch with main merged in. No row was added or edited, so each count is main's.

**Measured after.** `processRow` is 604 lines, down from 924. The arms are 95 (`writeParts`), 77 (`removeAfterJudgement`), 37 (`writeProposal`), 85 (`recordRelation`) and 21 (`settleLeftStale`). consolidate.ts grows from 2,836 lines to 2,955, by the new signatures, types, returns and docblocks. jscpd's copies are unchanged: check-copies passes against scripts/copied-code.json as main has it (1,485 code lines inside copies at the merge of main), and this change moves none.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the compare read only the files main's side wrote, so a file only the branch's side wrote, such as a dump where main wrote none, would not be seen | cold-read | the compare reads both sides' sets of files first: 85 on each, the same |
| 1 | four comments that moved into the arms said "above" or "below" of code that stayed in `processRow`, which now sits after them; `recordRelation`'s docblock left out a brain that stores no relations, and said null where it returns "none" | cold-read | each names `processRow`, and the docblock gives every return |
| 1 | the record said the arms' lines were unchanged but for their indent, listed the lines not carried over in groups that did not hold them all, named two of the cases where a waiting part is kept, said the seed did not reach three paths it reaches, and read "main's counts" as if the suites ran on main | cold-read | it says which lines changed, lists every case, says the compare cannot see those mutants, and that each suite ran on the branch |
| 2 | `removeAfterJudgement` read the writer's and the link step's answers again from the judgement, a second copy of `processRow`'s reading that a later change to one would not reach | cold-read | `processRow` passes `notRead`, worked out where it was on main |
| 2 | a comment in `processRow` called the leftover rule "below", where it is now `settleLeftStale`, above it; and two more moved comments still said "below" or put the subject wrong | cold-read | each names the function it means |
| 2 | the record gave the file's length from before pass 1's edits, said every arm takes the context object where `settleLeftStale` does not, missed the lines the move adds and misplaced the declarations it drops, described one mutant by one of its two cases, and claimed no row holds a hard stop during the stale settle on two shards' runs | run-it, cold-read | the lengths are counted again, both directions of the move check are given, and G7 ran through all six shards |
| 2 | the mutants' compare tally counted only files that differ, not a file one side alone wrote | cold-read | it counts both; recounted, the same seven mutants change the compare (G8's 22 files are 23) |
| 3 | the attempt's sets went to the arms by place beside others of the same type, so two passed in each other's place would typecheck, and the compare cannot see `dealt` or `recordedAgain` (their mutants passed it); two arms' returns were inferred, not declared | cold-read | `AttemptState` and the removal's inputs go by name, and both returns are declared types |
| 3 | `writeProposal`'s and `recordRelation`'s docblocks did not say they run only for a judgement not held back, which their mutants show matters; the two loops that mark a pair's parts where a text moved, one in `processRow` and one in the removal, named neither the other | cold-read | each says so |
| 3 | the record put Measured after before Held, against changes/README.md's order; counted six comments where there are seven; left `writeProposal`'s floor test out of the branch lines; did not name the compare's 83rd file | cold-read | the order is the README's, and each count and list is whole |
| 4 | three comments in `processRow` pointed at code that moved: the stale settle as "the last loop", the pairs reached as listing the ways a call fails without the tier's refusal that `settleLeftStale`'s list now names, and the decide-mode note's "stale settle (processRow)"; `Recorded`'s and `writeProposal`'s docblocks said null and "at the floor" where they meant otherwise; no docblock named the run-wide state an arm writes (`partEnds`, `totals`, the relation's switch) | cold-read | each names the function it means and says what the code does |
| 4 | the record said the candidate row is sent to the judge, that passing by name makes a swap impossible, and that the pair loop builds the sets `settleLeftStale` takes; it missed the reshaped tests among the added lines; its shard counts were the build's alone; its mutants' recount lacked G10 | cold-read | each is true as written, the recount is whole, and the six shards and every suite ran again on the code as it stands |

**Not taken.**

- **No row holds a hard stop during the stale settle.** If the hard stop comes while `settleLeftStale` settles, the function returns the outcome `abandoned`, and `processRow` returns that. A mutant that drops the return (G7) passes all six of test-live's shards, though the thought then ends failed or succeeded instead. On main the same path is the stale loop's own `return { outcome: "abandoned" }`, and a `break` in its place is the same mutant. So the gap was there before this change: no row has a hard stop land between a thought's last pair and the end of its stale settle. Such a row would have to time a stop to land within a few statements.
- **Five functions, where the ticket names four arms.** The settled-part write is two: the parts' writes (`writeParts`), and the removal of the parts that waited (`removeAfterJudgement`). The removal runs after the writes, and only where nothing they found keeps the judgement from being recorded, so the two are separate steps.
- **The judgement's counts and the dump stay in `processRow`.** They read every arm's outcome, and neither is a write the pass makes.
- **The two loops that mark a pair's parts where a text moved stay two.** One in `processRow` follows a part's write; one in `removeAfterJudgement` follows a removal. They differ: only the removal's skips the parts it has dealt with and counts those left with it. A shared helper would rewrite lines that this change only moves, for no change in what they do. Instead, each loop's comment names the other.
- **`processRow`'s reading of the verdict stays outside `JudgedPair`.** `verdict`, `proposing`, `gated` and `cappedBy` are `writeProposal`'s alone, and `notRead` is `removeAfterJudgement`'s; put in `JudgedPair`, they would go to every arm, where only one reads each. Each function's docblock says what they mean.
- **What a pair's judgement ends in stays in `processRow` too:** the marking of the pair's waiting parts where a write found a text moved, the line for the parts the store refused, and the put-back or failed claim where a text moved. Each feeds or decides the attempt's outcome, which only `processRow` returns, and none is one of the ticket's four arms.
- **The arms stay inside `consolidateWith`.** They read its closure: the pass key, the store, the totals and the parts' ends. In a module of their own they would take all of these as arguments, where the ticket asks for named functions over a small context object.
