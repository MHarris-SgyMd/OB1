# 763. The agent runner's design takes a review of its own draft PR — a labelled ticket gets a rework round on the PR's branch, where it could only be merged as is, fixed by hand, or run again from main (SMD-5324)

**What changed.** `docs/agent-runner.md` gains "Responding to review", and a closing "Decided by the maintainer, 2026-12-14" for the four choices the maintainer made:
- **The trigger** is a Linear label, `agent-rework`, held to `agent-ready`'s rule. It vouches for the maintainer's feedback on the PR (comments, review bodies, line comments under the maintainer's GitHub login) made after the runner's last push and before the label's add. A comment edited since voids it.
- **A round** renews the published run's claim, never claims; fetches the PR's head; merges `main` into it as a merge commit the runner makes (`git merge-tree`, `git commit-tree`, as `rebase.ts` does), which the gate checks by making its tree again; installs packages on `main`'s tree alone; briefs the feedback as data; has the review answer each item as the second read answers a finding; counts the published run's claim, PR and branch as its own before the push; writes its head to its record; and pushes a fast-forward to the same branch.
- **What it leaves:** one PR comment a round, built as the PR body is; the label off; the claim stamped waiting on the maintainer. A round that ends short releases and moves nothing.
- **Order and limits:** rework goes ahead of `agent-ready` tickets; two rounds a PR (`limits.reworkRounds`); a round counts, against the cap and the day's caps, once its worker session starts.
- "What it is" and "Choosing a ticket" point to the section, and "Cuts" gains item 5, the three builds.

**Why.** A draft PR the runner opened had no way back to it. Selection skips a ticket an open PR names, step 0 only renews the claim and says CI, and a new run starts from `main` with the ticket's text alone. OB1 PR 1084 had four small review findings posted to it, and the only ways on were to fix it by hand under the runner's claim, merge it as it was, or close it and pay for a run that redoes the work.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Step 8's check before the push counted only a fresh run's claim, branch and PR as its own, so it would hand every round over | cold-read | A round's own work at step 8; another's act there ends the round short |
| 1 | The prepare install, outside the sandbox with the network on, would read the round's base, where a first run's `.npmrc` or `bunfig.toml` could name another registry | cold-read | The install and the CI-check set read `main`'s tree |
| 1 | Merging `main` was said to keep GitHub from refusing the push; that rested on a new branch, and a round updates one | cold-read | Marked not established; SMD-5327 tests it; the refusal ends the round short |
| 1 | Step 0's `agent-handed-back` for a CI failure made a PR whose CI failed ineligible for rework | cold-read | That label alone doesn't block; a round that pushes takes it off |
| 1 | A round that died after its push read as ended short, and CI on its head went unsaid | cold-read | The head written ahead (`pushed`); step 0 reads it; CI said per head |
| 1 | The edit check needs GraphQL, which needs a token the runner may lack | cold-read | Rework needs `github.token`, skipped with a reason without it |
| 1 | The gate's read of the branch against `main` would fail a round over a person's own push to a refused path | cold-read | The merge is proved by making its tree again; commits below the base aren't read again |
| 1 | A round ending before any session used a round and a day's run | cold-read | Counts only once its worker session starts |
| 2 | Step 0's CI-failure relabel takes `agent-ready` off, which pass 1's eligibility required, so its CI exception could never apply | cold-read | The CI relabel's pair accepted; a round that pushes undoes it |
| 2 | Step 7's rebase (`rebase.ts`) would replay a round's commits onto a moved `main`, which no fast-forward push takes | cold-read | A round never replays; it merges the newer `main` again and gates that merge |
| 2 | Step 7's suite install, networked, still read the round's base | cold-read | It installs at `main`; only `node_modules` moves into the gated checkout |
| 2 | A round step 8 stopped on another's act left it to step 0, which notices none of those acts on a published run | cold-read | Step 8 hands over as at a first run |
| 2 | The round count lived only in records pruned after 90 days | cold-read | The published run's record keeps the count and each round's head |

**Not taken.**
- **A GitHub review as the trigger.** Agent sessions post under the maintainer's login through `gh`, as the review on OB1 PR 1084 was posted, so a review is no proof the maintainer asked.
- **Staying on the PR's base**, leaving `main` for the maintainer to merge in. The maintainer chose the merge: the PR must hold `main`'s head before it merges anyway. Whether GitHub takes the App's push of such a merge when `main` changed a workflow file is not established (SMD-5306 read a new branch, not an update), so SMD-5327 tests it first, and until then that refusal ends the round short.
- **A rebase onto `main`**, as SMD-5306 does before a first publish: on a published branch it needs a forced push, which decision 13 rules out, and it moves the commits the maintainer reviewed.
- **A review that requests changes as feedback.** It still hands the PR over (step 0), so the maintainer can take the work; feedback for the runner goes as comments.

**Follow-ups.** SMD-5325 (selection and the feedback read), SMD-5327 (the round), SMD-5328 (the reply and its bookkeeping): "Cuts", item 5.
