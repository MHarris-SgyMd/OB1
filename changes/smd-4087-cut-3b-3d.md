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
  - Each run step 0 settled or left owed is said, one line each (`reconcileLines`), shown printable, or that none was open.
  - After step 0, a ticket an earlier run still holds is refused: one whose claim token the runner still keeps (a release that didn't land, a published run's open PR, a record step 0 can't read), until step 0 settles that claim at a tick that can or a person releases it; and one step 0 reported an earlier run of is read again (the board read is from before step 0, which may have handed it back) and refused unless still open, labelled `agent-ready` and not for a person. An owed comment or branch deletion alone holds nothing once a person has put the ticket back.
- **What step 0 is handed (`stepZeroDeps`).**
  - Always: the run records, the claim tokens, every pinned Claude Code's path (this run's and each copy under the state directory, `stepZeroClaudes`), the run's brain and Linear readers, the board's two labels, and the process table (`Io.processes`, the real one unless the self-check gives its own).
  - With `--publish`, also:
    - GitHub's reads of a published run (github.ts `prReads`, with the read token or none, never the App's);
    - the App's branch deletion (`appClient`, from the bare repository);
    - the publish's own wiring, for an owed publish's retry.
  - Without `--publish`, a run that published, or stopped during its publish, is held, its claim renewed and nothing written to its ticket (`reconcile.ts`: it was left unrenewed, and a published run's owed Linear steps were retried with its PR unread).
- **The live run is told step 0 runs** (`LiveDeps.stepZero`). A publish a retry may mend is left owed, its claim held, rather than handed back.
- **The hook's secret scanner and the publish's wiring** are built before step 0, which reads them, not after the stamp.
- **`--plan` lists the open run records** step 0 would reconcile, each by run, ticket and kind, what can't be read first, and the claim tokens no record names, read and not written (`openRunLines`).

**Why.** Cuts 3b-3a to 3b-3c are offline until something calls the reconcile: a dead run's claim, an owed release, a published run's PR and an owed publish wait for a person. The design puts step 0 before every run, under the lock (docs, "Changed by the reviews, 2026-11-06", item 13), so a tick can't hand back a run that is still live, and the runner settles its own earlier runs before it claims new work.

**Held, for cut 3b-3d.**
- `live-run.ts --self-check`, 159 (128):
  - a brain not stable's starts neither step 0 nor a run;
  - a stable one runs step 0, which settles a leftover record and says so, under the lock, before the Anthropic key's refusal;
  - a second run finds nothing open, and says so;
  - what step 0 is handed, with a publish and without, its reads over the given fetch and read token, and its deletion the App's;
  - the live run told step 0 runs (`liveDepsFor`); the plan's step 0 line;
  - an earlier run of the same ticket: read again and going on while still labelled, refused when handed back, closed or labelled for a person, exit 1 when it can't be read; a claim the runner still keeps on it refused, its record readable or not; an owed comment alone holding nothing; a finished one not read again; a session under an earlier pin found and ended; step 0's lines printable; the process table it is given read, under the lock; GitHub read in step 0 with `--publish` only;
  - `--plan`'s view: open records by kind, a finished one left out, an unreadable one (by step 0's own test of its shape) said first, a token file that can't be read said, an orphan token listed and marked held while step 0 holds it, nothing written.
- `reconcile-check.ts`, 366 (363): a published or publishing run without GitHub held, its claim renewed (a published one's at a week), nothing written, lost to a closing said as closed while its PR was open; three older cases given GitHub. `live-check.ts` passes unchanged.
- 40 deliberate breakages (mutants) of this cut's wiring: all killed. None swaps the injected process table for the real one, which no test reads.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Step 0 could hand back an earlier run of the very ticket `--execute` then claimed and ran on its stale board read (both lanes) | cold read, run-it lane | the ticket refused after step 0 when step 0 found an earlier run of it open |
| 1 | Without `--publish`, published and publishing runs weren't held as the docs said: no renewal, and a published run's owed Linear steps retried with its PR unread (both lanes) | cold read, run-it lane | held, its claim renewed, nothing written |
| 1 | Step 0 found only sessions of this run's `--claude`, so a run that died under an earlier pin was handed back with its sessions running (both lanes) | cold read, run-it lane | every pinned copy (`stepZeroClaudes`) |
| 1 | Step 0's lines printed run names, tickets and Linear state names raw; `--plan` left out orphan tokens and listed unreadable records last; the header and `main`'s doc said nothing of step 0 | run-it lane, cold read | printable; listed; said |
| 1 | Nothing showed the injected process table was the one used, or that the lock was held during step 0 | cold read | a watching table that tries the lock |
| 2 | Pass 1's refusal held a ticket for as long as any record of it was open, an owed comment or branch deletion included, for good where nothing settles it; and missed one whose record can't be read, its token still held (both lanes) | cold read, run-it lane | refused on a claim token still kept, or on the ticket read again |
| 2 | `--plan` listed an orphan token as one step 0 releases while a record can't be read or there is no runs directory, took a record of a shape step 0 refuses as open, and left out unreadable token files (both lanes) | cold read, run-it lane | step 0's own rules |
| 2 | A published run held without GitHub kept a day's lease and publishing-time words; two comments and the README's "at every `--execute`" overstated (both lanes) | cold read, run-it lane | a week; worded by its PR; reworded |

**Not taken.**
- A ticket `--execute` refuses on its own checks before the lock (not on the board, not labelled, a brief that doesn't read, a publish's reads before the claim) skips step 0 that tick. The schedule's tick (cut 3c) takes the lock, checks the brain and reconciles before its gates and its selection.
- The lock is the bare repository's `flock` (`lockBareRepo`), which every `--execute` and `--plan` already holds. The design's PID lock file and `caffeinate -i` are the schedule's (cut 3c).
- An orphan token is left while the state directory has no `runs/` (cut 3b-3a's rule: a missing runs directory may be a wrong state directory), so a first run that stopped between its claim and its record keeps its claim until the lease ends (review pass 1).
- No case reaches `liveRun` through `main`, since the run's own checks past the Anthropic key are macOS's: `liveDepsFor` is pinned alone, not its call (review pass 1).
- A claim whose release needs an operator, or whose token can't be read, holds its ticket until a person mends it: the claim is still the runner's (CLAUDE.md step 4). Cut 3b-3a's release reads the token before the brain, so one that can't be read is mended by its file, not an operator's release (review pass 2).
- A run that died under a pin outside the state directory (a stamp may name one) isn't found by its path; the pinned copies are under it (review pass 2).
- With `--publish`, a closed PR's branch still on GitHub refuses its ticket before the lock, so only another ticket's tick (or cut 3c's) runs the step 0 that deletes it (review pass 2).

**Follow-ups.** Cut 3c, the launchd schedule: the tick's gates, its selection and its kill switch, around step 0 and the run.
