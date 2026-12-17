---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner's step 0 can now settle a rework round. It settles a round that died without releasing the claim or retrying a publish. It settles a push not known to have landed by reading the PR. It reads CI on the head the runner last pushed, which may be a round's. No round runs yet (SMD-5327).

## Record

The agent runner's rework round records, and step 0's reads of them (SMD-5327)

PR 2a of SMD-5327, the first of four that build the round by hand (the maintainer's split, 2026-12-17). The design is `docs/agent-runner.md`, "Responding to review".

**What changed.**
- **`record.ts`:**
  - `RunRecord.round` (`RoundOf`) is on a round's own record. It holds the round's number, the published run whose PR it works, that PR and that claim, the head it started from, and the `main` it read and the merge it made. A round's record keeps its own `pr` and `claimId` null. A record holding either would read as another published run: step 0 would settle it, or, if it died with the claim's token beside it, hand it back with a release.
  - `readRounds` and `lastPushedHead` are the one reading of a published run's rounds. `roundPushOf` reads a round's push. These moved out of `rework-reads.ts` `publishedRun`, which now calls them, so the rework rule, step 0 and the report can't read the head the runner last pushed apart.
- **`reconcile.ts`:**
  - `classify` reads a round's record with no outcome as `round`, first, whatever else it holds.
  - Once the round's leftover processes are ended, step 0 deletes its clone and settles it (`settleRound`). It is a work failure if its worker session began (its session's entry written, as the day counts it), else an environment failure. It owes nothing, and nothing is released. Step 0 also ends the round's entry in the published run's record: its session counts once it began, and a head written with no outcome of its push becomes a `maybe`. A round settled with steps still owed keeps them, and step 0 retries none of them for a round until SMD-5328, never as a first run's.
  - The published run's record is found only by a name that is one directory under `runs/`, and only when its ticket is the round's. Otherwise nothing is written there, and the round's note says so.
  - A published run's read of its PR settles a round's unsettled push (`settleRoundPush`), whether the PR is open, merged or closed, before the PR's end is settled. It landed when the round's head is the PR's head, or is among the PR's commits. It didn't land when neither. It is left a `maybe` while the commits can't be read, or when GitHub lists as many as it lists.
  - CI is read on `lastPushedHead`, and said once for each head, no longer once for the run. CI waits while a round's push is unsettled. One CI comment and one relabel are owed at a time, and a pass on a later head drops a relabel owed for an earlier head's CI failure (such a label step carries `about: "ci"`).
  - `PublishedGitHub` gains `commits`. The live wiring already passed it (`prReads`).
- **`report.ts`:**
  - CI's first go, and what was made on the PR after the runner's own commit, are read on `lastPushedHead`. While a round's push is unsettled, neither is asked, and the report says why.
  - A round's own record is labelled `round N on #M` in the PR column, and a ticket's latest run is its latest that is no round's.
  - A PR merged after a round is judged from the runner's last push: a round is the runner's own work, so "merged unchanged" still means the maintainer changed nothing by hand. This is for the maintainer to overrule.
- **`gates.ts` `dayUse`:** a round's record counts against the day only once its worker session started.
- **`claims.ts` `stampWaiting`** takes a state, `maintainer` by default. A round will stamp `work` as it takes the PR back, sending no note unless one is given.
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
- `reconcile-check.ts`, 31:
  - a round's record is classified `round`, whatever the token and even with a PR in it; the existing agreement case of `isPublished` with `classify` now covers round shapes too;
  - a dead round settles a work failure owing nothing. No release is sent, the token is kept, no publish is looked for, and nothing is written to Linear. Its entry ends with its session counted, and its push is settled as landed in the same tick. The tick's log names both. A second tick writes nothing again;
  - its clone is deleted;
  - a round dead before its session is an environment failure, its entry uncounted with no push, and so is one at step `work` whose session's entry was never written;
  - a settled round that still owes steps keeps them, writes nothing to Linear, and the log says they wait for SMD-5328;
  - a round whose processes can't be ended is left;
  - a round naming its published run by a path, or a record of another ticket, writes nothing there;
  - an unsettled push lands at the PR's head without reading the commits. It lands among the commits, and doesn't land when the head is neither. It is left while the commits fail or are cut short, a round killed mid-push is settled the same way, a merged or closed PR settles it too, and an unread PR settles nothing;
  - CI is read and said on a round's landed head, once, with a failure labelling the ticket. CI waits while a push is unsettled. A round whose push didn't land leaves CI on the first run's head;
  - with an earlier head's CI comment and relabel still owed, CI passing on the round's head leaves one comment and drops the relabel; CI failing leaves one of each; a relabel owed for another reason stays.
- `report-check.ts`, 9: CI asked for on the round's head, the head before it, and not at all while unsettled; "merged unchanged" judged after the round's push; changes unread with the reason; a cancelled first go on the round's head judged failed, not cut short; step 0's word of CI on that head standing in; a round's own report labelled; a ticket's latest run that is no round's.
- `gates-check.ts`, 1: a started round counts, with its spend, and an unstarted one doesn't.
- `round-check.ts`, 1: an annotated tag of the merge is refused.
- `claims-check.ts`, 1: a stamp in work sends the state and the token, and no note.

Twenty-seven mutants were each killed, and the files restored after, seventeen at the build:
- the round classification;
- the push settle call;
- CI said once per run;
- CI on the first run's head;
- the dead round's `maybe`;
- the dead round's session count;
- `isPublished` without the round test;
- the day's round skip;
- the merge's commit-id check;
- the report's CI head;
- the report's changes head;
- the stamp's state;
- the settle's commit list;
- the published run's name check;
- the published run's ticket check;
- the report's round label;
- the counted rounds.

and ten at review pass 1: the push settled after the PR's end, the dead round's start read by its step, the CI relabel kept on a pass, a CI comment owed for each head, the dead round's clone kept, a round that owes steps read as a first run's, the per-ticket row read from the last report, the report's recorded CI and its moved head each read on the first run's head, and a CI relabel owed for each failure.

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

**Not taken.** No round runs yet, so nothing writes `round` or `rounds`. The round's parts are PR 2b, the round in `run()` is PR 2c, and its entry and the ticket's Verify are PR 2d. A dead round's own outcome stays a failure even when its push landed, since what a round that pushed owes (its comment, its label write and its stamp) is SMD-5328's. The tick is unchanged. None of the six probe-stamped files is edited, so the installed runner needs no re-sweep.
