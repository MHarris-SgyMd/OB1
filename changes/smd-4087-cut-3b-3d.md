---
type: added
bump: minor
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner's `live-run.ts --execute` reconciles the runner's own open runs first (step 0): under the bare repository's lock, once the brain answers as stable's, before its run's own checks and its claim. A run that publishes now leaves a publish a retry may mend owed for step 0 to retry, and `--plan` lists the open run records step 0 would reconcile (SMD-4087).

## Record

Step 0 runs: `live-run.ts --execute` reconciles the runner's open runs before its own, and the live run leaves an owed publish to it (SMD-4087)

Cut 3b-3d of SMD-4087. Cuts 3b-3a to 3b-3c built step 0's reconcile (dead runs and owed steps, published runs, an owed publish retried) offline; this cut runs it.

**What changed in cut 3b-3d.**
- **Step 0 in `--execute` (`live-run.ts`).**
  - The order: under the bare repository's lock, after the pinned Claude Code resolves and `GET /v1/brain` answers as stable's, `reconcile.ts` `reconcile` runs. Only then come the run's own checks (the Anthropic key, the probe stamp) and its claim.
  - A brain that doesn't answer so starts neither step 0 nor a run (exit 1).
  - Each run step 0 settled or left owed is said, one line each (`reconcileLines`), or that none was open.
- **What step 0 is handed (`stepZeroDeps`).**
  - Always: the run records, the claim tokens, the pinned Claude Code's path, the run's brain and Linear readers, the board's two labels, and the process table (`Io.processes`, the real one unless the self-check gives its own).
  - With `--publish`, also:
    - GitHub's reads of a published run (github.ts `prReads`, with the read token or none, never the App's);
    - the App's branch deletion (`appClient`, from the bare repository);
    - the publish's own wiring, for an owed publish's retry.
  - Without `--publish`, a run that published, or stopped during its publish, is held, its claim renewed.
- **The live run is told step 0 runs** (`LiveDeps.stepZero`). A publish a retry may mend is left owed, its claim held, rather than handed back.
- **The hook's secret scanner and the publish's wiring** are built before step 0, which reads them, not after the stamp.
- **`--plan` lists the open run records** step 0 would reconcile, each by run, ticket and kind, read and not written (`openRunLines`).

**Why.** Cuts 3b-3a to 3b-3c are offline until something calls the reconcile: a dead run's claim, an owed release, a published run's PR and an owed publish wait for a person. The design puts step 0 before every run, under the lock (docs, "Changed by the reviews, 2026-11-06", item 13), so a tick can't hand back a run that is still live, and the runner settles its own earlier runs before it claims new work.

**Held, for cut 3b-3d.**
- `live-run.ts --self-check`, 141 (128):
  - a brain not stable's starts neither step 0 nor a run;
  - a stable one runs step 0, which settles a leftover record and says so, under the lock, before the Anthropic key's refusal;
  - a second run finds nothing open, and says so;
  - what step 0 is handed, with a publish and without, its reads over the given fetch and read token, and its deletion the App's;
  - the live run told step 0 runs (`liveDepsFor`); the plan's step 0 line;
  - `--plan`'s view: open records by kind, a finished one left out, an unreadable one said, nothing written.
- `live-check.ts` and `reconcile-check.ts` pass unchanged.
- 17 deliberate breakages (mutants) of this cut's wiring: all killed. None swaps the injected process table for the real one, which no test reads.

**Not taken.**
- A ticket `--execute` refuses on its own checks before the lock (not on the board, not labelled, a brief that doesn't read, a publish's reads before the claim) skips step 0 that tick. The schedule's tick (cut 3c) takes the lock, checks the brain and reconciles before its gates and its selection.
- The lock is the bare repository's `flock` (`lockBareRepo`), which every `--execute` and `--plan` already holds. The design's PID lock file and `caffeinate -i` are the schedule's (cut 3c).

**Follow-ups.** Cut 3c, the launchd schedule: the tick's gates, its selection and its kill switch, around step 0 and the run.
