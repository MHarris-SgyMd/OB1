---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner has a rework round's parts, offline: the fetch of a PR's head by its commit, a leased push, the round's clone, the brief with the maintainer's feedback, the review that answers each item, the check before the push, and the gate's reads against `main`. Nothing calls them yet, so no round runs (SMD-5327).

## Record

A rework round's parts, built offline — the round's fetch, push, clone, brief, review, step 8 and gate, with no call in a live run (SMD-5327)

PR 2b of SMD-5327, the second of four that build the round by hand (the maintainer's split, 2026-12-17). The design is `docs/agent-runner.md`, "Responding to review", and the maintainer's calls of 2026-12-17.

**What changed.**
- **`github.ts`:**
  - `fetchCommitCommand` fetches one commit by its full id into the bare repository's FETCH_HEAD, as `fetchMainCommand` fetches `main`: the token in git's environment, hooks off, no tags, no submodules, no maintenance and no ref written. An id that isn't a full commit id is refused before any argv is made.
  - `appClient` `fetchCommit` runs that fetch with a token of its own and then checks that FETCH_HEAD is that very commit. It shares its steps with `fetchMain` (`fetchHead`), whose answers are unchanged. It proves the commit is in the bare repository, not that GitHub holds it, so its caller takes the head from GitHub.
  - `pushRoundCommand` pushes `<commit>:refs/heads/<branch>` with `--force-with-lease=refs/heads/<branch>:<expect>`, never `--force` or a `+` refspec.
  - `appClient` `pushRound` refuses a branch outside the runner's shape and a commit that doesn't descend from `expect`. The descent is checked in the bare repository before any token is minted. The client then pushes and reads the result through `pushOutcome`, where a stale lease is final. Its push steps are shared with `pushBranch` (`pushWith`).
  - `pushOutcome` reads git's forced update (`+`) as final, marked `overwritten`, for `pushBranch` too, where it was a failure to retry. Its other answers are unchanged.
  - `appClient` `branchHead` reads where the branch is on GitHub, or null (the private `branchAt`). The client's type adds `RoundGitHub`.
- **`clone.ts`:**
  - `prepareRoundClone` clones `main` as `prepareClone` does (`CLONE_MAIN`), then fetches the PR's branch into `refs/remotes/origin/<branch>`. It leaves the clone detached at `main`, so the install reads `main`'s tree alone. It and `takeRoundBase` refuse a branch outside `PUSH_BRANCH` before any git runs, so no refspec is a glob.
  - `takeRoundBase` then runs `switch -C <branch> <base>`, sets the bot's identity with signing off, and reads HEAD back. A base the clone doesn't hold is refused, and so is a tracked file left changed after the switch (`status --porcelain --untracked-files=no`), which `switch` carries across. The install's untracked files are not read. `prepareClone`'s identity steps are now `asBot`, with the same words.
- **`brief.ts`:**
  - `feedbackProblem` refuses an item whose text or file holds a character that doesn't show, as `ticketProblem` refuses a ticket.
  - Both read through `text.ts` `hiddenIn`, moved there from `brief.ts`.
  - `feedbackSection` labels each item R1, R2 and so on, with its kind and a line comment's file and line. It fences each item's text and marks it as data.
  - `BriefInput.round` and `buildRoundBrief` add the round to the first run's brief: the round section, the feedback, the round's record rule (edit the record the branch holds, read against `main`), and a report line for each item. Its sandbox line names `main`'s locked packages, which a round's install reads. With no round, `buildBrief` gives the same bytes as before.
  - `buildRoundReviewBrief` asks for `<code> R<n>: addressed` or `<code> R<n>: open — why` for each item, and `<code> new: …` for each new problem.
- **`text.ts`:** `hiddenIn` takes every RGI emoji sequence out of the text first (`\p{RGI_Emoji}`, the `v` flag), then refuses any code point of `HIDDEN_TEXT` left but a tab, a newline or a carriage return. So `⚠️`, `©️`, `👨‍💻`, `👩🏽‍💻`, `🏳️‍🌈`, the keycaps and a tag flag pass, while a joiner no emoji follows, or between two emoji that make no sequence, is refused. A ticket's text takes the same emoji, and so does a rework ticket's title (`rework.ts` `reworkBoardReasons`), which also refuses a tab or line break as `select.ts` does. `select.ts`'s board check still refuses emoji in a first run's title.
- **`run.ts`:**
  - `parseSecondReview` takes the label (`F` by default, or `R`). Only one label's answers are read, so an F answer is not read as R, nor R as F. With `R`, an answer past the last item is kept apart in `stray`, never a new problem, so the round's record and comment can show it. With `F` it is still a new problem and `stray` is empty.
  - `roundResumeFindings` makes, from the round review, the findings that resume the worker once: each item answered open or left unanswered, then each new problem, one line each.
- **`precheck.ts`:**
  - `preRoundPushCheck` is step 8 for a round. It reads the board and the rework board, and the ticket's text, as `prePublishCheck` does (`ticketText`, `readableWork` and `answerOf`, now shared).
  - `roundTicketReasons` holds the ticket to In Progress, unassigned, undelegated and unblocked (`reworkBoardReasons`). It needs agent-rework by its proof (`labelProof`), the label pair the round was taken with in `rework.ts`'s order (`pairOrderReasons`), neither label added again since (`RoundLabels`, from `roundLabelsOf`), and the brief's text.
  - `roundWorkReasons` gives a PR from the branch, opened since the round began, that merged or closed as a reason, as `workReasonsFor` does (`endedSince`, now shared). It needs the PR open at the round's start head and the branch at that head. It reads "nobody's work" counting none of the round's own (`withoutRoundWork`).
  - The round's own work is exact (`RoundWork`): the published PR predates the round, so the first run's "opened since the run began" would miss it.
  - `agent-rework` added again mid-round, with no other act, answers `again` (`RoundPrecheckAnswer`), never `acted`: the caller ends the round short and keeps the label (the maintainer's call, option a). The PR, the work and the reviews are read for it too, so beside another act on the ticket or its work it is still `acted`.
  - `RoundPrecheckDeps.changesRequested` reads the PR's reviews as step 0 does (`github.ts` `prReads`): a reviewer still requesting changes is a hand-over, and a failed read throws. A PR merged or closed has its answer with no reviews read.
  - `RoundLabels` also keeps the latest write of each label's add entries (`rework.ts` `lastAddWrittenOf`), since Linear can write a re-add into an add's entry. One written again since the round was taken reads as added again.
  - A branch of the run's name off the start head is said to be on GitHub or in the main checkout, never "someone pushed to it": the facts can't tell the two apart.
- **`rework.ts`:**
  - `pairOrderReasons`, the pair label's order against agent-rework, is taken out of `reworkLabelReasons` with the same words, and `lastAddOf` is exported, for step 8.
  - `lastAddWrittenOf`, moved here from `precheck.ts`, is the latest write over every add entry of the label that `labelProof` reads.
  - The feedback's window still ends at the add's own time. The maintainer's feedback made or edited after it and up to that latest write is in a change Linear folded into the add, and holds the ticket (`feedbackFor`'s `foldedTo`; the maintainer's call at review pass 4), if the window would count it: made after the window's start, with a body. Its reason names the add's time and that write's, and says to take the label off and add it again a few minutes after the last change, so Linear writes a new entry: a re-add folded into the same entry keeps the hold.
  - `PublishedRun.lastN` (`rework-reads.ts`) is the highest round number any entry holds, counted or not.
- **`record.ts`:** `ReworkRound.again` marks a round that step 8 ended `again`. PRs 2c and 2d write it. `readRounds` leaves such a round out of `counted`, so it doesn't count toward the cap, unless it wrote a head. It still counts against the day's runs and spend (`gates.ts` `dayUse`, unchanged). `readRounds` `lastN` is the highest entry's number: PR 2c numbers the next round past it, never by the count.
- **`gate.ts`:** `GateInput.ciBase` (`againstMain`) reads the CI-check set from `main`'s tree. It names the line's files, and reads the change record, on the branch's net change against `main`. A `ciBase` that isn't a full commit id, isn't in the branch's history, or isn't in the bare repository's `refs/heads/main` (so not the round's own merge, nor any commit of the branch), fails the gate's reads with no diff. The gate also lists every merge in `ciBase..branch` itself (`newerMainIn`): each must have two parents, the second in `ciBase`'s history. So an older `main` beneath a merge of a newer one fails the reads, as do a merge with `main` first and one of three parents. That listing is bounded as `size.ts` bounds the commits' (at most `COMMITS_CAP` merges, `LISTING_CAP` bytes), and a cut one fails the reads. Without `ciBase`, the gate makes no new read. Step 7's own merge above the round's base is not yet admitted: PR 2c decides how.
- **`scripts/copied-code.json`:** 1,556 copied lines recorded, now 1,550: the title line of `reworkBoardReasons` no longer copies `select.ts`'s board check. Review pass 5's edit of that line changes its hash in the record, not the count.
- **`docs/agent-runner.md`:** "Built so far", cut 5b and the passages for the base, Prepare, the brief, the review, the gate, step 8 and the push name what PR 2b built. "Before the push" and a new "Decided by the maintainer, 2026-12-18" record the re-add's call, and step 8's passage tells PR 2c to keep the round's label times from the row it was taken on. The 2026-12-18 section also records items 2 and 3 (an `again` round off the cap; feedback in the span Linear folded into the add holds the ticket, pass 4's call replacing pass 3's), and "What a round leaves" now covers the `again` end and the next round's number. Review pass 5's changes are in the brief's, the gate's and the feedback's passages and in item 3.

**Why.** The round's later PRs wire these parts into `run()` (2c) and `live-run --rework` (2d). Built and checked apart first, each can be held to the design's rule on real git and stubbed services before a round can spend a run.

**Held.** New cases, all passing, counted by running each suite on a copy of the branch's base (`main` 2dd5111c3, the merge base since main was merged in) and on the branch: 26 in `github-check.ts` (320 to 346), 41 in `brief-check.ts` (100 to 141), 7 in `run-check.ts` (753 to 760), 40 in `precheck-check.ts` (61 to 101), 25 in `gate-check.ts` (202 to 227), 13 in `rework-check.ts` (106 to 119) and 4 in `round-check.ts` (69 to 73). Review pass 1 added 1, 2, 1, 7, 3, 0 and 0 of them, review pass 2 added 0, 1, 1, 5, 0, 0 and 0, review pass 3 added 0, 5, 0, 8, 6, 2 and 3, review pass 4 added 0, 2, 0, 3, 2, 7 and 1, and review pass 5 added 0, 3, 0, 1, 8, 4 and 0, net.

- **`github-check.ts`:** these run against local bare remotes. A real fetch by id checks FETCH_HEAD, and a name or a short id is refused before a token. A FETCH_HEAD naming another commit is refused. A leased push fast-forwards. A branch moved on, reset backwards or deleted since is refused, and so is a head off the start head, before a token. The argv holds no `--force` and no `+` refspec. `branchHead` reads a commit or null.
- **`brief-check.ts`:** these cover the round's clone on real repositories. `buildBrief` with no round hashes as `main`'s did, with and without pacing. The feedback is labelled, placed and fenced, a fake instruction stays fenced, and the round's brief and review say what the design asks, its sandbox line naming `main`'s packages. Every RGI emoji listed passes, keycaps and a tag flag among them, and U+FE0F or U+200D anywhere else is refused: a selector after a digit with no U+20E3, a joiner no emoji follows, and the reviewer's 16 joiners between green circles. A tracked file changed before the round's switch is refused, while the install's untracked files are not read.
- **`run-check.ts`:** these cover R answers, the labels kept apart, an R answer past the last item kept in `stray` and out of the findings that resume the worker, and those findings.
- **`precheck-check.ts`:** these cover own work, and each other claim, branch, PR or worktree. They cover a moved head, a changed label pair, a label added again mid-round or an add's entry written again (an older add's too), the pair's order, a local branch of the run's name, and a PR opened since the round that ended. End to end on stubbed Linear, git, brain and GitHub, they cover a ticket assigned or relabelled (acted, with no git, claim or GitHub read), one closed, and a re-add (`again` once the work is read, also beside a read limit on the text or on the claims; `acted` beside another act, another branch, a moved PR head, a merged PR or a review requesting changes). A reviewer requesting changes is `acted`, and a failed reviews read throws, unless the PR merged, which answers with no reviews read. A title with emoji passes step 8; one with a dangling joiner or a newline is `acted`.
- **`gate-check.ts`:** a round leaving the first run's record passes with `ciBase` and fails without it. A round deleting the record fails. The line and the set read against `main`. A `main` the gate can't read, a name in place of an id, one off the branch's history, and a diff against `main` that fails each fail its reads. On real merges: the newest `main` passes; an older one beneath a merge of a newer one fails, as in the reviewer's probe (two merges, only the second's `main` passing), in a round with no merge of its own, and beneath `main`'s own merge of a PR. A merge of three parents and one with `main` first fail too. The round's own merge as `main`, and the reviewer's probe over it (the record edited), fail; so do a failed read of `main`, a merge-base exiting 128, a failed, unparsable, cut or over-long listing (injected git).
- **`rework-check.ts`:** a comment or an edit made between the add and its entry's last write holds the ticket, also where an older add's entry was written last; one after that write is the next round's or voids the label. One exactly at the write holds it; one made before the window and edited there, or an empty approving review there, doesn't. A title with an emoji or a keycap is taken; a misplaced selector or joiner, a tab or a line break holds it.
- **`round-check.ts`:** a round ended `again` leaves the cap open and moves neither the head nor the window, and one that wrote a head is counted. `lastN` is the highest entry's number, counted or not.

Each new mechanism has a mutant, made on the real file and restored byte for byte. Each mutant fails its suite.

**Review passes.** Five so far, by cold reads with probes.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | No case failed with step 8's early `acted` answer or its closed-ticket answer removed | cold-read, mutant | end-to-end cases: assigned, relabelled, closed |
| 1 | Step 8 compared only the current label set, not `rework.ts`'s order or the labels' last adds | cold-read, run-it | `RoundLabels` carries both last adds; `pairOrderReasons` shared with `rework.ts` |
| 1 | `fetchCommit` exits 0 for a commit the bare repository holds, GitHub never asked | cold-read, run-it | docblocks and the page: the caller takes the head from GitHub |
| 1 | `againstMain` diffed against any `ciBase`, an id or not, in the branch's history or not | cold-read | id check and `merge-base --is-ancestor`, else an unread entry |
| 1 | An R answer past the last item became a new problem that resumed the worker | cold-read | dropped with `R`; `F` unchanged |
| 1 | `roundResumeFindings` read a review with no report as every item unanswered | cold-read | doc comment: the caller checks the answer code first |
| 1 | Step 8 dropped the first run's "a PR opened since, merged or closed" | cold-read | `RoundWork.since`, `endedSince` shared |
| 1 | `RoundWork` didn't say own work counts only at the start head | cold-read | doc comment: step 8 never runs after the push |
| 1 | A forced update (`+`) with exit 0 was a failure to retry | cold-read, run-it | final, marked `overwritten` |
| 1 | A `*` in the round's branch would make the clone's refspec a glob | cold-read | `PUSH_BRANCH` checked in both clone steps |
| 1 | The round clone's fixture had no tag, so its "no tag" assertion couldn't fail | cold-read, run-it, mutant | a tag on the branch's commit in the fixture |
| 1 | No case had `main`'s tree read but the diff against it failing | cold-read, mutant | an injected git case |
| 1 | The page's and this record's PR 2b wording lagged these | cold-read | "Built" wording, What changed, Held |
| 2 | `agent-rework` added again mid-round was `acted`, a full hand-over, where the maintainer wants a fresh round | cold-read | `again` (`RoundPrecheckAnswer`), the label kept; the maintainer's call, option a |
| 2 | Held's `brief-check.ts` endpoints were stale (93 to 123) | cold-read, run-it | every suite recounted on an `origin/main` copy and the branch |
| 2 | A round's brief said the base commit's packages were installed, where the install reads `main` | cold-read | the sandbox line names `main`'s in a round; no round, the same bytes |
| 2 | With `R`, an answer past the last item vanished, so the round's record and comment couldn't show it | cold-read | kept in `stray`; `F` unchanged |
| 2 | The relabelled end-to-end case didn't assert that no PR, claim or GitHub read was made | cold-read | asserted for both worlds, and no git call, which the harness now records |
| 2 | A re-add Linear wrote into the add's own entry kept its `createdAt`, so step 8 missed it | cold-read | `RoundLabels` keeps each add's entry's last write; a moved one reads as added again |
| 2 | A local branch of the run's name in the main checkout read as "someone pushed to it since" | cold-read | the reason names both places, since the facts can't tell them apart |
| 3 | A re-add answered `again` before the work was read, so another person's act there was never handed over | cold-read, run-it | the PR, work and reviews read first; `again` only when nothing else is found |
| 3 | Step 8 never read the PR's reviews, so a reviewer requesting changes wasn't handed over | cold-read, run-it | `changesRequested`, step 0's read; a failed read throws |
| 3 | A round that ended `again` counted toward the cap of 2 | cold-read | `ReworkRound.again`, left out of `readRounds`' `counted`; the maintainer's call (a) |
| 3 | The rule's feedback window ended at the add's creation, where step 8 reads a re-add by its entry's last write | cold-read | `lastAddWrittenOf` in `rework.ts` for the window and the edits; the maintainer's call (a) |
| 3 | An older `main` still in the branch's history passed `ciBase`, reading `main`'s own changes as the branch's | cold-read, run-it | `ciMerge`: `ciBase` is its merge's second parent, or in the start head's history |
| 3 | Ordinary emoji in feedback (`⚠️`, `👨‍💻`) were refused as hidden text | cold-read, run-it | U+FE0F and U+200D allowed within an emoji alone |
| 3 | A tracked change made between prepare and the switch was carried onto the round's base | cold-read, run-it | `status --porcelain --untracked-files=no` must be empty |
| 3 | The page still said an answer past the last item is dropped, and didn't cover the `again` end | cold-read | "The review" says `stray`; "What a round leaves" covers `again` |
| 4 | Pass 3's window, to the add entry's last write, vouched for feedback written before an unrelated change Linear folded into that entry | cold-read, run-it | the window ends at the add; feedback made or edited up to that write holds the ticket; the maintainer's call, replacing pass 3's |
| 4 | `lastAddWrittenOf` read only entries at the last add's time, so an older add's entry written later was missed | cold-read, run-it | the latest write over every add entry the proof reads |
| 4 | `ciMerge` was the caller's word, so a wrong one let an older `main` through | cold-read, run-it | the gate lists every merge above `ciBase`: two parents, the second in `ciBase` |
| 4 | Keycap emoji (`1️⃣`) were refused as hidden text | cold-read, run-it | U+FE0F passes after a digit, `#` or `*` with U+20E3 next |
| 4 | A rework ticket's title was refused for an emoji the brief takes, and the brief's docs said titles share its rule | cold-read, run-it | `rework.ts` reads titles by `text.ts` `hiddenIn`; docs say `select.ts` still refuses a first run's |
| 4 | No case had a re-add beside a read limit on the work alone, nor an octopus or `main` as a first parent | cold-read, mutant | a cut claims list (`again`); both merges refused |
| 4 | Step 8 read a merged or closed PR's reviews, so a failing read delayed that answer | cold-read | the reviews read only while the PR is open |
| 4 | The next round's number, taken from the count, would reuse an `again` round's | cold-read | `readRounds` `lastN`, on `PublishedRun`, for PR 2c |
| 5 | A `ciBase` that is no `main` (the round's own merge) passed, dropping a first-run check from the PR body's line | cold-read, run-it | `ciBase` must be in the bare repository's `refs/heads/main` |
| 5 | U+200D after any emoji passed with no emoji next, a bit per emoji no reader sees | cold-read, run-it | RGI emoji sequences taken out first; every other hidden code point refused |
| 5 | The fold hold's reason gave no way out, and a re-add folded into the same entry keeps it | cold-read | the reason names both times and asks for a re-add minutes after the last change |
| 5 | A rework title with a tab or line break passed, which `main` refused | cold-read, run-it | `/[\t\n\r]/` refused in `reworkBoardReasons`, as in `select.ts` |
| 5 | The fold hold took an old comment edited in the span, and an empty-bodied review | cold-read, run-it | bounded below by `since`; empty bodies skipped, as the window does |
| 5 | Mutants survived: merge-base 128, a failed or unparsable listing, the fold's inclusive end, step 8's emoji title | cold-read, mutant | injected-git gate cases, an item at the write, an end-to-end emoji title |
| 5 | `newerMainIn`'s listing had no output bound | cold-read | `--max-count` and `maxBytes` at `size.ts`'s bounds; a cut listing is unread |
| 5 | `brief.ts`'s header said `ticketProblem` refuses per `HIDDEN_TEXT` | cold-read | the header names `hiddenIn` and its exemptions |

**Not taken.** No call site: `run()`'s steps 4 to 7 call these in PR 2c, and `live-run --rework` with one real round is PR 2d. `fetchCommit` writes no ref, so its caller holds the head under a ref the sweep keeps (`BARE_REFS_KEPT`) before a sweep runs. `preRoundPushCheck` doesn't check the published run's claim is live: the renewal before the push reads it, as for a first run. A worktree on the run's branch is a reason at any commit, as the rework rule reads it. The branch reason can't say whether GitHub's branch or a local one moved: select.ts's `Branch` holds a name and a commit alone, and select.ts is probe-stamped. An older `main` with only direct commits, no merge, between it and the branch's base passes the gate's merge check. Step 7's merge above the round's base is still refused by "no merge commit": PR 2c decides how the gate admits it. Feedback in the folded span holds the ticket even where Linear's later write was the maintainer's own re-add; a re-add Linear folds into the same entry keeps the hold, so the maintainer takes the label off and adds it again a few minutes after the last change, for a new entry. A round marked `again` that wrote a head counts toward the cap all the same, so its push is read. None of the six probe-stamped files is edited.
