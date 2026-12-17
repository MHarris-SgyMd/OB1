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
  - Once the round's leftover processes are ended, step 0 deletes its clone and settles it (`settleRound`). It is a work failure if its worker session began, else an environment failure. It owes nothing, and nothing is released. Step 0 also ends the round's entry in the published run's record: its session counts once it began, and a head written with no outcome of its push becomes a `maybe`.
  - The published run's record is found only by a name that is one directory under `runs/`, and only when its ticket is the round's. Otherwise nothing is written there, and the round's note says so.
  - A published run's read of its open PR settles a round's unsettled push (`settleRoundPush`). It landed when the round's head is the PR's head, or is among the PR's commits. It didn't land when neither. It is left a `maybe` while the commits can't be read, or when GitHub lists as many as it lists.
  - CI is read on `lastPushedHead`, and said once for each head, no longer once for the run. CI waits while a round's push is unsettled. One CI comment and one relabel are owed at a time.
  - `PublishedGitHub` gains `commits`. The live wiring already passed it (`prReads`).
- **`report.ts`:**
  - CI's first go, and what was made on the PR after the runner's own commit, are read on `lastPushedHead`. While a round's push is unsettled, neither is asked, and the report says why.
  - A round's own record is labelled `round N on #M` in the PR column.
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
- `reconcile-check.ts`, 24:
  - a round's record is classified `round`, whatever the token and even with a PR in it, and `isPublished` agrees with `classify` over round shapes;
  - a dead round settles a work failure owing nothing. No release is sent, the token is kept, no publish is looked for, and nothing is written to Linear. Its entry ends with its session counted, and its push is settled as landed in the same tick. The tick's log names both. A second tick writes nothing again;
  - a round dead before its session is an environment failure, its entry uncounted with no push;
  - a round whose processes can't be ended is left;
  - a round naming its published run by a path, or a record of another ticket, writes nothing there;
  - an unsettled push lands at the PR's head without reading the commits. It lands among the commits, and doesn't land when the head is neither. It is left while the commits fail or are cut short, a round killed mid-push is settled the same way, and an unread PR settles nothing;
  - CI is read and said on a round's landed head, once, with a failure labelling the ticket. CI waits while a push is unsettled. A round whose push didn't land leaves CI on the first run's head.
- `report-check.ts`, 6: CI asked for on the round's head, the head before it, and not at all while unsettled; "merged unchanged" judged after the round's push; changes unread with the reason; a round's own report labelled.
- `gates-check.ts`, 1: a started round counts, with its spend, and an unstarted one doesn't.
- `round-check.ts`, 1: an annotated tag of the merge is refused.
- `claims-check.ts`, 1: a stamp in work sends the state and the token, and no note.

Seventeen mutants were each killed, and the files restored after:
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

**Not taken.** No round runs yet, so nothing writes `round` or `rounds`. The round's parts are PR 2b, the round in `run()` is PR 2c, and its entry and the ticket's Verify are PR 2d. A dead round's own outcome stays a failure even when its push landed, since what a round that pushed owes (its comment, its label write and its stamp) is SMD-5328's. The tick is unchanged. None of the six probe-stamped files is edited, so the installed runner needs no re-sweep.
