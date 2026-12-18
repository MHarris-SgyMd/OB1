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
  - `BriefInput.round` and `buildRoundBrief` add the round to the first run's brief: the round section, the feedback, the round's record rule (edit the record the branch holds, read against `main`), and a report line for each item. With no round, `buildBrief` gives the same bytes as before.
  - `buildRoundReviewBrief` asks for `<code> R<n>: addressed` or `<code> R<n>: open — why` for each item, and `<code> new: …` for each new problem.
- **`run.ts`:**
  - `parseSecondReview` takes the label (`F` by default, or `R`). Only one label's answers are read, so an F answer is not read as R, nor R as F. With `R`, an answer past the last item is dropped; with `F` it is still a new problem.
  - `roundResumeFindings` makes, from the round review, the findings that resume the worker once: each item answered open or left unanswered, then each new problem, one line each.
- **`precheck.ts`:**
  - `preRoundPushCheck` is step 8 for a round. It reads the board and the rework board, and the ticket's text, as `prePublishCheck` does (`ticketText`, `readableWork` and `answerOf`, now shared).
  - `roundTicketReasons` holds the ticket to In Progress, unassigned, undelegated and unblocked (`reworkBoardReasons`). It needs agent-rework by its proof (`labelProof`), the label pair the round was taken with in `rework.ts`'s order (`pairOrderReasons`), neither label added again since (`RoundLabels`, from `roundLabelsOf`), and the brief's text.
  - `roundWorkReasons` gives a PR from the branch, opened since the round began, that merged or closed as a reason, as `workReasonsFor` does (`endedSince`, now shared). It needs the PR open at the round's start head and the branch at that head. It reads "nobody's work" counting none of the round's own (`withoutRoundWork`).
  - The round's own work is exact (`RoundWork`): the published PR predates the round, so the first run's "opened since the run began" would miss it.
- **`rework.ts`:** `pairOrderReasons`, the pair label's order against agent-rework, is taken out of `reworkLabelReasons` with the same words, and `lastAddOf` is exported, for step 8.
- **`gate.ts`:** `GateInput.ciBase` (`againstMain`) reads the CI-check set from `main`'s tree. It names the line's files, and reads the change record, on the branch's net change against `main`. A `ciBase` that isn't a full commit id, or isn't in the branch's history, fails the gate's reads with no diff. Without it, the gate makes no new read.
- **`docs/agent-runner.md`:** "Built so far", cut 5b and the passages for the base, Prepare, the brief, the review, the gate, step 8 and the push name what PR 2b built.

**Why.** The round's later PRs wire these parts into `run()` (2c) and `live-run --rework` (2d). Built and checked apart first, each can be held to the design's rule on real git and stubbed services before a round can spend a run.

**Held.** New cases, all passing, counted by running each suite before and after: 26 in `github-check.ts` (320 to 346), 30 in `brief-check.ts` (93 to 123), 6 in `run-check.ts` (745 to 751), 23 in `precheck-check.ts` (61 to 84) and 9 in `gate-check.ts` (202 to 211). Review pass 1 added 1, 2, 1, 7 and 3 of them. `rework-check.ts` holds at 106.

- **`github-check.ts`:** these run against local bare remotes. A real fetch by id checks FETCH_HEAD, and a name or a short id is refused before a token. A FETCH_HEAD naming another commit is refused. A leased push fast-forwards. A branch moved on, reset backwards or deleted since is refused, and so is a head off the start head, before a token. The argv holds no `--force` and no `+` refspec. `branchHead` reads a commit or null.
- **`brief-check.ts`:** these cover the round's clone on real repositories. `buildBrief` with no round hashes as `main`'s did, with and without pacing. The feedback is labelled, placed and fenced, a fake instruction stays fenced, and the round's brief and review say what the design asks.
- **`run-check.ts`:** these cover R answers, the labels kept apart, an R answer past the last item dropped, and the findings that resume the worker.
- **`precheck-check.ts`:** these cover own work, and each other claim, branch, PR or worktree. They cover a moved head, a changed label pair, a label added again mid-round, the pair's order, and a PR opened since the round that ended. End to end on stubbed Linear, git, brain and GitHub, they cover a ticket assigned or relabelled (acted) and one closed.
- **`gate-check.ts`:** a round leaving the first run's record passes with `ciBase` and fails without it. A round deleting the record fails. The line and the set read against `main`. A `main` the gate can't read, a name in place of an id, one off the branch's history, and a diff against `main` that fails each fail its reads.

Each new mechanism has a mutant, made on the real file and restored byte for byte. Each mutant fails its suite.

**Review passes.** One so far, by cold reads with probes.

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

**Not taken.** No call site: `run()`'s steps 4 to 7 call these in PR 2c, and `live-run --rework` with one real round is PR 2d. `fetchCommit` writes no ref, so its caller holds the head under a ref the sweep keeps (`BARE_REFS_KEPT`) before a sweep runs. `preRoundPushCheck` doesn't check the published run's claim is live: the renewal before the push reads it, as for a first run. A worktree on the run's branch is a reason at any commit, as the rework rule reads it. None of the six probe-stamped files is edited.
