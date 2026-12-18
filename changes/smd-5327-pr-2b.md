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
  - `takeRoundBase` then runs `switch -C <branch> <base>`, sets the bot's identity with signing off, and reads HEAD back. A base the clone doesn't hold is refused. `prepareClone`'s identity steps are now `asBot`, with the same words.
- **`brief.ts`:**
  - `feedbackProblem` refuses an item whose text or file holds a character that doesn't show, as `ticketProblem` refuses a ticket.
  - `feedbackSection` labels each item R1, R2 and so on, with its kind and a line comment's file and line. It fences each item's text and marks it as data.
  - `BriefInput.round` and `buildRoundBrief` add the round to the first run's brief: the round section, the feedback, the round's record rule (edit the record the branch holds, read against `main`), and a report line for each item. Its sandbox line names `main`'s locked packages, which a round's install reads. With no round, `buildBrief` gives the same bytes as before.
  - `buildRoundReviewBrief` asks for `<code> R<n>: addressed` or `<code> R<n>: open — why` for each item, and `<code> new: …` for each new problem.
- **`run.ts`:**
  - `parseSecondReview` takes the label (`F` by default, or `R`). Only one label's answers are read, so an F answer is not read as R, nor R as F. With `R`, an answer past the last item is kept apart in `stray`, never a new problem, so the round's record and comment can show it. With `F` it is still a new problem and `stray` is empty.
  - `roundResumeFindings` makes, from the round review, the findings that resume the worker once: each item answered open or left unanswered, then each new problem, one line each.
- **`precheck.ts`:**
  - `preRoundPushCheck` is step 8 for a round. It reads the board and the rework board, and the ticket's text, as `prePublishCheck` does (`ticketText`, `readableWork` and `answerOf`, now shared).
  - `roundTicketReasons` holds the ticket to In Progress, unassigned, undelegated and unblocked (`reworkBoardReasons`). It needs agent-rework by its proof (`labelProof`), the label pair the round was taken with in `rework.ts`'s order (`pairOrderReasons`), neither label added again since (`RoundLabels`, from `roundLabelsOf`), and the brief's text.
  - `roundWorkReasons` gives a PR from the branch, opened since the round began, that merged or closed as a reason, as `workReasonsFor` does (`endedSince`, now shared). It needs the PR open at the round's start head and the branch at that head. It reads "nobody's work" counting none of the round's own (`withoutRoundWork`).
  - The round's own work is exact (`RoundWork`): the published PR predates the round, so the first run's "opened since the run began" would miss it.
  - `agent-rework` added again mid-round, with no other act, answers `again` (`RoundPrecheckAnswer`), never `acted`: the caller ends the round short and keeps the label (the maintainer's call, option a). Beside another act it is still `acted`.
  - `RoundLabels` also keeps when each add's history entry was last written, since Linear can write a re-add into that entry. One written again since the round was taken reads as added again.
  - A branch of the run's name off the start head is said to be on GitHub or in the main checkout, never "someone pushed to it": the facts can't tell the two apart.
- **`rework.ts`:** `pairOrderReasons`, the pair label's order against agent-rework, is taken out of `reworkLabelReasons` with the same words, and `lastAddOf` is exported, for step 8.
- **`gate.ts`:** `GateInput.ciBase` (`againstMain`) reads the CI-check set from `main`'s tree. It names the line's files, and reads the change record, on the branch's net change against `main`. A `ciBase` that isn't a full commit id, or isn't in the branch's history, fails the gate's reads with no diff. Without it, the gate makes no new read.
- **`docs/agent-runner.md`:** "Built so far", cut 5b and the passages for the base, Prepare, the brief, the review, the gate, step 8 and the push name what PR 2b built. "Before the push" and a new "Decided by the maintainer, 2026-12-18" record the re-add's call, and step 8's passage tells PR 2c to keep the round's label times from the row it was taken on.

**Why.** The round's later PRs wire these parts into `run()` (2c) and `live-run --rework` (2d). Built and checked apart first, each can be held to the design's rule on real git and stubbed services before a round can spend a run.

**Held.** New cases, all passing, counted by running each suite on a copy of `origin/main` and on the branch: 26 in `github-check.ts` (320 to 346), 31 in `brief-check.ts` (100 to 131), 7 in `run-check.ts` (745 to 752), 28 in `precheck-check.ts` (61 to 89) and 9 in `gate-check.ts` (202 to 211). Review pass 1 added 1, 2, 1, 7 and 3 of them, and review pass 2 added 0, 1, 1, 5 and 0. `rework-check.ts` holds at 106.

- **`github-check.ts`:** these run against local bare remotes. A real fetch by id checks FETCH_HEAD, and a name or a short id is refused before a token. A FETCH_HEAD naming another commit is refused. A leased push fast-forwards. A branch moved on, reset backwards or deleted since is refused, and so is a head off the start head, before a token. The argv holds no `--force` and no `+` refspec. `branchHead` reads a commit or null.
- **`brief-check.ts`:** these cover the round's clone on real repositories. `buildBrief` with no round hashes as `main`'s did, with and without pacing. The feedback is labelled, placed and fenced, a fake instruction stays fenced, and the round's brief and review say what the design asks, its sandbox line naming `main`'s packages.
- **`run-check.ts`:** these cover R answers, the labels kept apart, an R answer past the last item kept in `stray` and out of the findings that resume the worker, and those findings.
- **`precheck-check.ts`:** these cover own work, and each other claim, branch, PR or worktree. They cover a moved head, a changed label pair, a label added again mid-round or its add's entry written again, the pair's order, a local branch of the run's name, and a PR opened since the round that ended. End to end on stubbed Linear, git, brain and GitHub, they cover a ticket assigned or relabelled (acted, with no git, claim or GitHub read), one closed, and a re-add (`again`, also beside a read limit; `acted` beside another act).
- **`gate-check.ts`:** a round leaving the first run's record passes with `ciBase` and fails without it. A round deleting the record fails. The line and the set read against `main`. A `main` the gate can't read, a name in place of an id, one off the branch's history, and a diff against `main` that fails each fail its reads.

Each new mechanism has a mutant, made on the real file and restored byte for byte. Each mutant fails its suite.

**Review passes.** Two so far, by cold reads with probes.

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

**Not taken.** No call site: `run()`'s steps 4 to 7 call these in PR 2c, and `live-run --rework` with one real round is PR 2d. `fetchCommit` writes no ref, so its caller holds the head under a ref the sweep keeps (`BARE_REFS_KEPT`) before a sweep runs. `preRoundPushCheck` doesn't check the published run's claim is live: the renewal before the push reads it, as for a first run. A worktree on the run's branch is a reason at any commit, as the rework rule reads it. The branch reason can't say whether GitHub's branch or a local one moved: select.ts's `Branch` holds a name and a commit alone, and select.ts is probe-stamped. None of the six probe-stamped files is edited.
