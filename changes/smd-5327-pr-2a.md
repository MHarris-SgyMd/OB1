---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner's step 0 can now settle a rework round. It settles a round that died, releasing no claim and retrying no publish. It settles a push not known to have landed by reading the PR. It says CI on the head the runner last pushed, which may be a round's. The report's "CI passed first time" stays on the first run's commit. No round runs yet (SMD-5327).

## Record

The agent runner's rework round records, and step 0's reads of them — a round that dies holds the claim, and CI is said on the head a round pushed (SMD-5327)

PR 2a of SMD-5327, the first of four that build the round by hand (the maintainer's split, 2026-12-17). The design is `docs/agent-runner.md`, "Responding to review".

**What changed.**
- **`record.ts`:**
  - `RunRecord.round` (`RoundOf`) is on a round's own record. It holds the round's number, the published run whose PR it works, that PR and that claim, the head it started from, and the `main` it read and the merge it made. A round's record keeps its own `pr` and `claimId` null: step 0 and the rework rule read a round first, but `heldAfterStepZero` and `recordOfClaim`, which find a record by its claim, would take a round naming the claim for its holder.
  - `isRound` is the one test of a round's record (`round` an object), so a `round` of null, as unset fields are written, is no round.
  - `firstCi` keeps the first run's CI word when a round's CI is said over `ci`.
  - `readRounds` and `lastPushedHead` are the one reading of a published run's rounds. A round counts once its session started or once it wrote a head to push, since only a worker's commits make such a head. `roundPushOf` reads a round's push. These moved out of `rework-reads.ts` `publishedRun`, which now calls them, so the rework rule, step 0 and the report can't read the head the runner last pushed apart.
- **`reconcile.ts`:**
  - `classify` reads a round's record first, whatever else it holds: as `round` with no outcome, or settled with steps still owed; as finished once settled with nothing owed, whatever claim it names, so no release of the published run's claim is ever owed for it.
  - Once the round's leftover processes are ended, step 0 deletes its clone and settles it (`settleRound`). It is a work failure if its worker session began (its session's entry written, as the day counts it), else an environment failure. It owes nothing, and nothing is released. Step 0 also ends the round's entry in the published run's record: its session counts once it began, and a head written with no outcome of its push becomes a `maybe`. A round settled with steps still owed keeps them, and step 0 retries none of them for a round until SMD-5328, never as a first run's. A published record that can't be read or written for a reason a later tick may mend (permissions, a full disk, I/O) leaves the round unsettled for that tick. One that isn't there, or isn't a record, settles it, said. The owed-publish mending at the top of step 0's loop skips a round's record.
  - The published run's record is found only by a name that is one directory under `runs/`, never a link, and only when its ticket is the round's. A look at that directory that fails for a reason a later tick may mend leaves the round for that tick (`dirKind`). Otherwise nothing is written there, and the round's note says so. A round's record is never taken for its claim's holder by step 0's token delete or orphan sweep.
  - A published run's read of its PR settles a round's unsettled push (`settleRoundPush`), whether the PR is open, merged or closed, before the PR's end is settled. It landed when the round's head is the PR's head, or is among the PR's commits. It didn't land when it is neither. It is left a `maybe` while the commits can't be read, or while their list is cut short (as many as GitHub lists). While a read again after a failed one may settle it, any end of the published run (merged, closed, handed over or taken) waits a tick in `settleAs`, the one place an end is written, and nothing is written meanwhile. The wait ends a day after the round ended, or, for an entry not yet ended, a day after its read time plus a run's longest. Past that, or when the list is cut short, which a read again would read the same, the end is settled and the push left unknown. A hand-over or a ticket gone, held so, still renews the claim, a day's token raised to a week. The renewal's answer is read, and a claim lost is recorded, as on the normal path while an end waits. Its new end is written only within the lease as last known. An entry not yet ended whose head isn't among an open PR's commits isn't taken as no push while its wait lasts. A time a record holds ahead of the clock is out of the wait.
  - CI is read on `lastPushedHead`, and said once for each head, no longer once for the run. CI waits while a round's push is unsettled. One CI comment and one relabel are owed at a time, and a pass on a later head drops a relabel owed for an earlier head's CI failure (such a label step carries `about: "ci"`).
  - `PublishedGitHub` gains `commits`. The live wiring already passed it (`prReads`).
- **`report.ts`:**
  - What was made on the PR after the runner's own commit is judged from `lastPushedHead`. While a round's push is unsettled, those changes are unread, and the report says why.
  - CI's first go, the pilot's "CI passed first time", stays on the first run's commit, as does the record's word standing in for it: a round's CI is step 0's to say, never a first time (the maintainer's call, review pass 2). `docs/agent-runner.md` "The pilot" says so.
  - A round's own record is labelled `round N on #M` in the PR column, and a ticket's latest run is its latest that is no round's.
  - A PR merged after a round is judged from the runner's last push: a round is the runner's own work, so "merged unchanged" still means the maintainer changed nothing by hand. This is for the maintainer to overrule.
- **`gates.ts` `dayUse`:** a round's record counts against the day only once its worker session started.
- **`claims.ts` `stampWaiting`** takes a state, `maintainer` by default. A round will stamp `work` as it takes the PR back, sending no note unless one is given. A `maintainer` stamp's note is still required by its type.
- **`round.ts` `checkRunnerMerge`:** the commit must be a commit's own id. An annotated tag pointing at the very merge is refused, since `cat-file commit` follows a tag (PR 1's boyscout note).
- **Wording:** "no tick takes a rework ticket until SMD-5327" now says SMD-5328, which wires the tick, in `rework.ts`, `rework-reads.ts`, `dry-run.ts` and `tick-check.ts`. The dry run's case text no longer says "until SMD-5327".
- **`docs/agent-runner.md`:**
  - "Responding to review" says what PR 2a built.
  - "The base" says a round builds only on the head the runner last pushed. It first said "whoever pushed it", which the rule never allowed.
  - "The bounds and the gate", "The review" and "The push" record the maintainer's calls of 2026-12-17: the change record is read against `main`; open items and new problems resume the worker; the push uses a lease after a descent check.
  - "Cuts" item 5b names the four PRs.
  - A new section, "Decided by the maintainer, 2026-12-17", lists the calls.

**Why.** PR 1's reviews left three things to the round's PR. A push not known to have landed holds its ticket until GitHub is read. Step 0 read CI only on the first run's head. A dead round needed a record step 0 would not mistake for a published run, which it would hand back with a release. The round's later PRs (2b to 2d) write these records. This PR makes every reader take them correctly first.

**Held.** New cases, all passing:
- `reconcile-check.ts`, 72:
  - a round's record is classified `round`, whatever the token and even with a PR in it; once settled with nothing owed it is finished, also when it names a claim whose token is there; a round's record naming the claim with its end keeps the published run's token; a `round` of null is no round; the existing agreement case of `isPublished` with `classify` now covers round shapes too;
  - a dead round settles a work failure owing nothing. No release is sent, the token is kept, no publish is looked for, and nothing is written to Linear. Its entry ends with its session counted, and its push is settled as landed in the same tick. The tick's log names both. A second tick writes nothing again;
  - its clone is deleted;
  - a round dead before its session is an environment failure, its entry uncounted with no push, and so is one at step `work` whose session's entry was never written;
  - a settled round that still owes steps keeps them, writes nothing to Linear, and the log says they wait for SMD-5328;
  - a round whose processes can't be ended is left;
  - a round naming its published run by a path or a link, its own record, or a record of another ticket, writes nothing there; a look at the published directory that fails for a reason that may mend is told apart from nothing there and from no directory; a published record it can't write leaves the round for the next tick, which settles it once writable; no such record settles it; a round's record with a PR and a publish owed isn't mended as a published run's; a torn published record settles the round, said; of two entries of its number, only its own run's is ended;
  - an unsettled push lands at the PR's head without reading the commits. It lands among the commits, and doesn't land when the head is neither. It is left while the commits fail or are cut short. A round killed mid-push is settled the same way, a merged or closed PR settles it too, and an unread PR settles nothing. A merged PR whose commits can't be read waits a tick, settling, releasing and saying nothing, and the next tick settles the push and then the end. A closed one whose list is cut short settles its end, the push left unknown. With the commits unread, changes asked for, the ticket assigned, the claim ended, the brain having no such claim, and a PR found merged on the read again each wait a tick, releasing, writing and deleting nothing, and the next tick settles the push and then the hand-over. A round ended over a day ago holds the end no longer. An entry not yet ended, its head written and its session not said started, has its push read, its wait bounded from its read time. An entry not yet ended whose head isn't among the commits stays unsettled while its wait lasts on an open PR, and didn't land past it or on a merged one. An entry or round dated ahead of the clock is out of the wait. A held hand-over renews the claim for a week, its token raised, and a held gone ticket renews too. A held renewal that revives the claim with another made meanwhile records the loss and writes no lease's end, and the next tick settles it taken. A held renewal within the lease writes its new end, and one past it doesn't. A held retry is said, and a claim taken on the normal path while an end waits is recorded;
  - CI is read and said on a round's landed head, once, with a failure labelling the ticket. CI waits while a push is unsettled. A round whose push didn't land leaves CI on the first run's head; the first run's CI word is kept apart;
  - with an earlier head's CI comment and relabel still owed, CI passing on the round's head leaves one comment and drops the relabel; CI failing leaves one of each; a relabel owed for another reason stays, and stands for a failure's too, with no second owed; the relabel step 0 owes for a CI failure carries `about: "ci"`.
- `report-check.ts`, 10: CI's first go asked for on the first run's commit whether a round's push landed, didn't or is unsettled (three); "merged unchanged" judged after the round's push; changes unread with the reason; a cancelled first go on the first run's commit, a round pushed since, cut short; step 0's word of CI standing in on the first run's commit and not on a round's head, and the first run's word kept apart standing after a round's is said; a round's own report labelled; a ticket's latest run that is no round's.
- `gates-check.ts`, 1: a started round counts, with its spend, running or finished, and an unstarted one doesn't.
- `round-check.ts`, 2: an annotated tag of the merge is refused; a round whose head was written though its session wasn't said started is counted, its head the one last pushed.
- `claims-check.ts`, 1: a stamp in work sends the state and the token, and no note.

Fifty-seven mutants stand, each killed by a failing case, and the files restored after. Seventeen were made at the build:
- the round classification;
- the push settle call;
- CI said once per run;
- CI on the first run's head;
- the dead round's `maybe`;
- the dead round's session count;
- `isPublished` without the round test;
- the day's round skip;
- the merge's commit-id check;
- the report's CI head (retired at review pass 2, when CI's first go went back to the first run's commit);
- the report's changes head;
- the stamp's state;
- the settle's commit list;
- the published run's name check;
- the published run's ticket check;
- the report's round label;
- the counted rounds.

Ten were made at review pass 1: the push settled after the PR's end, the dead round's start read by its step, the CI relabel kept on a pass, a CI comment owed for each head, the dead round's clone kept, a round that owes steps read as a first run's, the per-ticket row read from the last report, the report's recorded CI and its moved head each read on the first run's head (both retired at review pass 2, as above), and a CI relabel owed for each failure.

Seven were made at review pass 2: a closed PR's end settled over a failed read of its commits (retired at review pass 3, when the wait moved into `settleAs`), a settled round falling through to a first run's kinds; CI's first go, its recorded word and its moved head each read on the last push; the CI relabel left untagged; and a round's own record taken as its published run's.

Eight were made at review pass 3: an end settled over an unread push, the wait unbounded, the first run's CI word not kept, the first run's CI word not read, a round settled over a failed write, `isRound` by `undefined`, the owed-publish mending on a round, and a taken end's wait ignored.

Eight were made at review pass 4: a written head left uncounted, no bound from the read time, a torn published record retried, a held gone ticket and a held hand-over each not renewed, finished rounds dropped from the day, a dead round's entry matched by number alone, and a second relabel owed on a failure.

Three were made at review pass 5: a held renewal's loss unread, a held renewal writing the lease's end (retired at review pass 6, when it may within the lease), and an entry not yet ended settled as no push.

Eight were made at review pass 6: a time ahead of the clock waited on, a closed PR waited on, a held renewal never writing the end and writing it past the bound, a held retry unsaid, a claim taken on the normal path unrecorded, a round's token deleted, and a link followed.

One was made after the tidy read: a look that may mend taken for no directory.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A round's push not known to have landed was settled only on an open PR: one merged or closed first left it unknown for good, and the report with no CI and its changes unread | cold-read | The push is settled first, whatever the PR's state, before its end is settled |
| 1 | A dead round's start was read by its step, which run.ts sets before the brief, where the day reads the session's entry: a round killed between counted toward the cap and not the day | cold-read | Both read the worker session's entry |
| 1 | A relabel owed for an earlier head's CI failure stayed owed after CI passed on a round's head | cold-read | The CI relabel carries `about: "ci"`, and a pass on a later head drops it |
| 1 | The report's recorded CI and its moved head, read on the last pushed head, had no case that failed on the first run's | cold-read | Cases for a cancelled first go on the round's head, and for the record's word of CI there |
| 1 | One CI comment and one relabel owed at a time, and a dead round's clone deleted, had no case | cold-read | Cases for both |
| 1 | A round settled with steps still owed would be read as a first run's, its steps retried as a hand-back | cold-read | Classified a round, its steps kept until SMD-5328 retries them |
| 1 | A ticket's latest run in the report would be a round's row, hiding how its PR fared | cold-read | The latest that is no round's |
| 1 | The docs said the rework rule reads the head through `lastPushedHead`, which it reads through `readRounds` | cold-read | Worded as the one reading both share |
| 2 | A merged or closed PR whose commits couldn't be read that tick had its end settled, and was read no more: the round's push stayed unknown for good | cold-read | The end waits a tick while a read again may settle the push; a list cut short settles the end, the push left unknown |
| 2 | The pilot's "CI passed first time" read a round's head, so a first run's red CI fixed by a round counted as a first-time pass | cold-read | CI's first go, and the record's word for it, stay on the first run's commit (the maintainer's call); "The pilot" says so |
| 2 | A settled round owing nothing but naming a claim with its token there classified stranded, owing a release of the published run's claim | cold-read | A settled round owing nothing is finished, whatever it names |
| 2 | Nothing held that step 0 tags the relabel it owes for a CI failure, or that a round naming its own record as the published run's writes nothing there | cold-read | A case for each |
| 2 | The docs named the merged `main` as `RoundOf`'s one field where it has two, and still said a round's owed steps are retried as a first run's | cold-read | Both worded as the code is |
| 2 | A round's owed steps, once written, would hold its ticket against a fresh run until SMD-5328 retries them | cold-read | Said in the docs and on SMD-5328; nothing writes such steps before it |
| 3 | A round's CI said over `ci` lost step 0's word on the first run's commit, so the pilot's first go read a cancelled run as cut short, or unread | cold-read | The first run's word kept apart (`firstCi`), and the report's first go reads it |
| 3 | The wait on an unread push covered only a merged or closed PR found first: a hand-over, a claim taken, or a PR found merged on the read again settled the end, the push unknown for good | cold-read | The wait moved into `settleAs`, where every end is written |
| 3 | The wait had no bound, so a read failing for good never settled the end or renewed the claim | cold-read | It ends a day after the round ended; then the end is settled, the push left unknown |
| 3 | A published record a dead round couldn't write was never written again, its entry uncounted toward the cap | cold-read | The round is left for the next tick; only a record that isn't there settles it |
| 3 | `r.round !== undefined` read a `round` of null, as the record's unset fields are written, as a round | cold-read | One `isRound` test, of an object, in every reader |
| 3 | The owed-publish mending ran on a round's record carrying a PR | cold-read | It skips a round's record |
| 3 | "The base" still told a person to merge `main` for a round to go on, and "a person's push" stood in two places the head rule rules out; "A round that died" took a push as landed at the PR's head alone | cold-read | Worded as the head rule and `settleRoundPush` are |
| 3 | `stampWaiting`'s optional note dropped the type's hold on a `maintainer` stamp's | cold-read | A union: `maintainer` with its note, `work` with or without |
| 4 | A published run read before its dead round settled (leftovers not ended, a torn record) lost the push: an entry with no end got no wait, and one not said started wasn't counted at all | cold-read | A written head counts as a round that ran; an entry with no end is bounded from its read time and a run's longest |
| 4 | A published record that could never be read (torn) left its dead round unsettled every tick | cold-read | Only a failure a later tick may not meet leaves the round; a torn record settles it, said |
| 4 | A hold on a hand-over or a gone ticket skipped the renewal, so a day's token could lapse | cold-read | Those holds renew, the token raised to a week |
| 4 | No case failed on a day's count dropping finished rounds, a dead round's entry matched by number alone, or a second relabel owed beside another reason's | cold-read | A case for each |
| 4 | `RoundOf`'s reason for an empty `pr` and `claimId` named readers that now test for a round first | cold-read | It names the readers that find a record by its claim |
| 4 | README, `publishedRun`'s doc and `PrReads`' doc still said CI is said once and that step 0 never reads commits; the dry run named SMD-5327 for the tick | cold-read | Worded as the code is, SMD-5328 for the tick |
| 5 | The renewal during a hold ignored its answer and wrote the lease's end, so a revival naming a claim made meanwhile was lost and the next tick skipped its lapse check | cold-read | Its answer read as `keepHeld` reads one, a loss recorded; no lease's end written then |
| 5 | An entry not yet ended, its head not among the commits, was settled as no push, though its round's leftovers might still push | cold-read | Left unsettled while its wait lasts |
| 5 | `sessionStarted`'s doc said only such a round counts, and the errors a later tick may mend lacked EROFS, ESTALE and ETIMEDOUT | cold-read | Both worded as the code is |
| 6 | A round entry dated ahead of the clock held a published run's end until the clock caught up | cold-read, run-it | A time the record holds ahead of the clock is out of the wait |
| 6 | A merged or closed PR waited on an unended entry whose head wasn't among its fixed commits | cold-read | That wait is for an open PR alone |
| 6 | A held renewal never wrote the lease's end, so a stale bound could later read as a lapse and settle the run taken | cold-read | Its new end is written within the lease as last known, never past it |
| 6 | The token delete and the orphan sweep took a round's record naming the claim for its holder | cold-read, run-it | Both skip a round's record |
| 6 | A published name that was a link out of the runs was written through | cold-read, run-it | It must be a directory, as `listRuns` reads one |
| 6 | A held renewal's retry went unsaid, and a claim taken on the normal path while an end waited went unrecorded | cold-read | Said, and recorded as `keepHeld` records one |

**Found by the tidy read.** A look at the published run's directory that failed for a reason a later tick may mend (EACCES, I/O) read as "no directory" and settled the dead round, losing its entry: the look now answers such a failure apart, and the round waits (`dirKind`). It is its own commit, with a case for the look and one mutant, made after the tidy.

**Tidied while the files were open.** After six passes, two readers tidied the comments and prose the passes left: stale sentences that named rules a later pass replaced, review passes attributed to the wrong series, run-ons split, a rule said twice made once, lines rewrapped. None changed behaviour: every `.ts` file is the same with its comments dropped, every suite's rows are the same, and every mutant is still killed.

**Not taken.** For the round's later PRs: a round's fate in the report (2c); `heldAfterStepZero` letting `live-run --rework` past the published run's own token (2d); the entry's `sessionStarted` written as the worker session starts (2c); and a round's record never given a PR (2b, 2c). A round whose leftover processes can't be ended in the tick its published run's PR is found merged or closed, its entry not yet counted, still leaves that push unknown: the published run's end is settled before the round's entry is. No round runs yet, so nothing writes `round` or `rounds`. The round's parts are PR 2b, the round in `run()` is PR 2c, and its entry and the ticket's Verify are PR 2d. A dead round's own outcome stays a failure even when its push landed, since what a round that pushed owes (its comment, its label write and its stamp) is SMD-5328's. The tick is unchanged. None of the six probe-stamped files is edited, so the installed runner needs no re-sweep.
