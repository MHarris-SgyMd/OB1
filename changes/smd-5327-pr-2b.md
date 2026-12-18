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
  - `appClient` `fetchCommit` runs that fetch with a token of its own and then checks that FETCH_HEAD is that very commit. It shares its steps with `fetchMain` (`fetchHead`), whose answers are unchanged.
  - `pushRoundCommand` pushes `<commit>:refs/heads/<branch>` with `--force-with-lease=refs/heads/<branch>:<expect>`, never `--force` or a `+` refspec.
  - `appClient` `pushRound` refuses a branch outside the runner's shape and a commit that doesn't descend from `expect`. The descent is checked in the bare repository before any token is minted. The client then pushes and reads the result through `pushOutcome`, where a stale lease is final. Its push steps are shared with `pushBranch` (`pushWith`), whose answers are unchanged.
  - `appClient` `branchHead` reads where the branch is on GitHub, or null (the private `branchAt`). The client's type adds `RoundGitHub`.
- **`clone.ts`:**
  - `prepareRoundClone` clones `main` as `prepareClone` does (`CLONE_MAIN`), then fetches the PR's branch into `refs/remotes/origin/<branch>`. It leaves the clone detached at `main`, so the install reads `main`'s tree alone.
  - `takeRoundBase` then runs `switch -C <branch> <base>`, sets the bot's identity with signing off, and reads HEAD back. A base the clone doesn't hold is refused. `prepareClone`'s identity steps are now `asBot`, with the same words.
- **`brief.ts`:**
  - `feedbackProblem` refuses an item whose text or file holds a character that doesn't show, as `ticketProblem` refuses a ticket.
  - `feedbackSection` labels each item R1, R2 and so on, with its kind and a line comment's file and line. It fences each item's text and marks it as data.
  - `BriefInput.round` and `buildRoundBrief` add the round to the first run's brief: the round section, the feedback, the round's record rule (edit the record the branch holds, read against `main`), and a report line for each item. With no round, `buildBrief` gives the same bytes as before.
  - `buildRoundReviewBrief` asks for `<code> R<n>: addressed` or `<code> R<n>: open — why` for each item, and `<code> new: …` for each new problem.
- **`run.ts`:**
  - `parseSecondReview` takes the label (`F` by default, or `R`). Only one label's answers are read, so an F answer is not read as R, nor R as F.
  - `roundResumeFindings` makes, from the round review, the findings that resume the worker once: each item answered open or left unanswered, then each new problem, one line each.
- **`precheck.ts`:**
  - `preRoundPushCheck` is step 8 for a round. It reads the board and the rework board, and the ticket's text, as `prePublishCheck` does (`ticketText`, `readableWork` and `answerOf`, now shared).
  - `roundTicketReasons` holds the ticket to In Progress, unassigned, undelegated and unblocked (`reworkBoardReasons`). It needs agent-rework by its proof (`labelProof`), the label pair the round was taken with (`RoundLabels`), and the brief's text.
  - `roundWorkReasons` needs the PR open at the round's start head and the branch at that head. It reads "nobody's work" counting none of the round's own (`withoutRoundWork`).
  - The round's own work is exact (`RoundWork`): the published PR predates the round, so the first run's "opened since the run began" would miss it.
- **`gate.ts`:** `GateInput.ciBase` (`againstMain`) reads the CI-check set from `main`'s tree. It names the line's files, and reads the change record, on the branch's net change against `main`. Without it, the gate makes no new read.
- **`docs/agent-runner.md`:** "Built so far", cut 5b and the passages for the base, Prepare, the brief, the review, the gate, step 8 and the push name what PR 2b built.

**Why.** The round's later PRs wire these parts into `run()` (2c) and `live-run --rework` (2d). Built and checked apart first, each can be held to the design's rule on real git and stubbed services before a round can spend a run.

**Held.** New cases, all passing, counted by running each suite before and after: 25 in `github-check.ts` (320 to 345), 28 in `brief-check.ts` (93 to 121), 5 in `run-check.ts` (745 to 750), 16 in `precheck-check.ts` (61 to 77) and 6 in `gate-check.ts` (202 to 208).

- **`github-check.ts`:** these run against local bare remotes. A real fetch by id checks FETCH_HEAD, and a name or a short id is refused before a token. A FETCH_HEAD naming another commit is refused. A leased push fast-forwards. A branch moved on, reset backwards or deleted since is refused, and so is a head off the start head, before a token. The argv holds no `--force` and no `+` refspec. `branchHead` reads a commit or null.
- **`brief-check.ts`:** these cover the round's clone on real repositories. `buildBrief` with no round hashes as `main`'s did, with and without pacing. The feedback is labelled, placed and fenced, a fake instruction stays fenced, and the round's brief and review say what the design asks.
- **`run-check.ts`:** these cover R answers, the labels kept apart, and the findings that resume the worker.
- **`precheck-check.ts`:** these cover own work, and each other claim, branch, PR or worktree. They cover a moved head and a changed label pair, and the whole check on stubbed Linear, git, brain and GitHub.
- **`gate-check.ts`:** a round leaving the first run's record passes with `ciBase` and fails without it. A round deleting the record fails. The line and the set read against `main`, and a `main` the gate can't read fails its reads.

Each new mechanism has a mutant, made on the real file and restored byte for byte. Each mutant fails its suite.

**Not taken.** No call site: `run()`'s steps 4 to 7 call these in PR 2c, and `live-run --rework` with one real round is PR 2d. `fetchCommit` writes no ref, so its caller holds the head under a ref the sweep keeps (`BARE_REFS_KEPT`) before a sweep runs. `preRoundPushCheck` doesn't check the published run's claim is live: the renewal before the push reads it, as for a first run. A worktree on the run's branch is a reason at any commit, as the rework rule reads it. None of the six probe-stamped files is edited.
