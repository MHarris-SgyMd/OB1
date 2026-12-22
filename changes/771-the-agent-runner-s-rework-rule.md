# 771. The agent runner's rework rule — which labelled published ticket a round would take, and what feedback it would be handed, on fixtures (SMD-5325)

PR 1 of SMD-5325. The design is SMD-5324's record and `docs/agent-runner.md`, "Responding to review".

**What changed.**
- **`scripts/agent-runner/rework.ts`**, pure:
  - `labelProof`: select.ts `labelReasons`'s rule for any label. The maintainer added the label, directly, and no title or description edit followed.
  - `reworkLabelReasons`: `agent-rework` proved, and `agent-ready` as the publish left it, added before `agent-rework`. The other accepted state is the pair step 0's CI-failure relabel leaves (`board.ts` `handBack`), with `agent-handed-back` added before `agent-rework`.
  - `reworkBoardReasons`: In Progress, unassigned, undelegated and unblocked, with nothing hidden in the title.
  - `feedbackFor`: the maintainer's comments, review bodies and line comments, from after the last round read its feedback (the PR's opening before any round; review pass 5 moved it from the runner's last push) to the label's last add.
    - An edit after the label's last add voids it.
    - A review still requesting changes, by anyone but the App, holds the ticket.
    - The items are bounded: 50 items, 10,000 characters each, 60,000 together.
  - `reworkReasons` and `selectRework`. The run is one published run with its claim's token kept, under the round cap. Its PR is open, the App's, from the run's branch, and at the commit the runner last pushed. The run's claim is live, and no relabel is owed. select.ts's work and neighbour checks run on facts without the run's own branch, PR and claim. Verdicts count the feedback and never quote it.
- **Config:** `maintainerGithubLogin` (`dry-run.ts`, `GITHUB_LOGIN`; optional, so the config on the dogfood Mac still loads), and `limits.reworkRounds` (`gates.ts`, a whole number from 0, warned of at 20).
- **`facts.ts`:** `REWORK_LABEL`.

**Why.** SMD-5324's design. This is the rule on its own, so that the reads (PR 2) are built against a tested rule. The rule lives apart from select.ts so that the probe stamp holds (the maintainer's choice, 2026-12-14).

**Held.** `scripts/agent-runner/rework-check.ts`, a new CI step, 103 cases:
- each of the ticket's Verify items but one, the dry run's order against `agent-ready` (PR 2's);
- the CI-failure pair;
- the feedback window's two ends;
- a pending review, an empty review body, and a changes-requested review later approved;
- that `labelProof` gives `labelReasons`'s words.

Forty-one mutants were each killed: ten at the build, then five, seven, six, four and nine at review passes 1 to 5. The ten: the maintainer filter, the edit void, the own-claim exclusion, the changes-requested hold, the cap, the App-author check, the window's lower bound, the CI pair, the token check, and the label proof. `gates-check.ts` gains the limit's cases, and `dry-run.ts --self-check` the login's.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A line comment drafted in a review not yet submitted has no time, and held the ticket as a time the read can't place | cold-read | Unsubmitted items are left out before any time is read |
| 1 | An edit to a comment outside the label's window voided the label | cold-read | The edit check reads the window's feedback alone |
| 1 | A ticket already held (the cap, no token, rework off, no login) still read GitHub | cold-read | Those return before the feedback read |
| 1 | A ticket without `agent-rework` was told to add again a label it never had | cold-read | `labelProof` proves only a label the ticket carries |
| 1 | With no published run, or two, the CI pair was told to relabel | cold-read | The run count speaks alone |
| 1 | A config setting only `reworkRounds` said "set in config.json" over the default's words | cold-read | `limitsText` says rework rounds that differ from the default |
| 2 | The run's branch was left out of the work checks by name, so a local copy at another commit (a person's unpushed work) held nothing | cold-read | The branch is the run's own only at the PR's head (`headSha`) |
| 2 | A worktree on the run's branch always held the ticket, so a checkout to read the PR blocked rework | cold-read | A worktree there at the PR's head is the run's own |
| 2 | A review time that can't be read left a reviewer's latest review to list order | cold-read | Any such time holds the ticket |
| 2 | The run's own claim was left out unread, so a lapsed, released or missing claim passed | cold-read | Its state is read: live, or the ticket is held |
| 2 | A relabel for a person still owed (step 0 retrying a CI failure's) left the ticket eligible under `agent-ready` | cold-read | `relabelOwed` holds it |
| 3 | The App's comments counted as the maintainer's under a login configured as the App's by mistake | cold-read | `feedbackFor` drops the App's logins; the config refuses the slug as the maintainer's |
| 3 | Two related tickets with the runner's published PRs blocked each other's rework through their live claims | cold-read | The runner's own live claim on a published neighbour holds nothing (`runnerHolder`; the maintainer's call) |
| 4 | The run's branch at the PR's head passed as its own whatever pushed that head, so a round could build over a person's push | cold-read | `pushedHead`: a PR's head that isn't the runner's last push holds it |
| 4 | A review the maintainer dismissed still counted as feedback | cold-read | Dismissed reviews are left out |
| 5 | A dismissed review's line comments still counted: a line comment carried no review state | cold-read | A line comment carries its review's state |
| 5 | A worktree at the PR's head counted as the run's own with a person's uncommitted edits in it | cold-read | Only a clean one (`worktreeClean`) |
| 5 | An `agent-rework` from before a hand-over came back to life once `agent-ready` was put back | cold-read | It must be added after `agent-ready`'s last add |
| 5 | Feedback written while a round worked fell before the next round's window | cold-read | The window starts when the last round read its feedback (`lastReadAt`) |
| 5 | The neighbour exemption cleared a runner claim whose PR had merged or closed, step 0 not yet settling it | cold-read | The neighbour's PR must be open (`prOpen`) |

**Tidied while the files were open.** Comments the five passes left stale, doubled or past the files' width; two placeholder branches in `reworkLabelReasons` made positive conditions; a fixture both check sections built inline; the record's and the doc's words for the rule as it now stands.

**Not taken.**
- **Hidden characters in feedback** don't hold a ticket. An emoji's joiner is a format character, so the title's rule would refuse ordinary text. The round's brief fences the feedback (SMD-5327).
- **`limitsText` saying `reworkRounds` always.** It says the rounds only where they differ from the default, so the words every other reader and check holds stay as they were.
