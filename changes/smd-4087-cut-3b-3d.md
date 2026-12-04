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
  - After step 0, a ticket an earlier run still holds is refused: while the runner keeps a claim token on it (a release that didn't land, a published run's open PR, a record step 0 can't read), or any claim token file can't be read (one copied under another name among them) or the claims directory itself; while a record of it keeps its claim's token file or still owes a release, a move, a relabel or a publish (a hand-back's write that didn't land would otherwise move the new run's ticket at the next tick); the tick step 0 reports an earlier run of it published, publishing or released (its token gone with no end recorded; a merged PR's work is not run again that tick); and otherwise, when step 0 reported an earlier run of it, unless, read again (the board read is from before step 0), it is still open, labelled `agent-ready`, not for a person, and assigned and delegated to no one. An owed comment or branch deletion alone holds nothing once a person has put the ticket back.
- **What step 0 is handed (`stepZeroDeps`).**
  - Always: the run records, the claim tokens, every pinned Claude Code's path (this run's and each copy under the state directory, `stepZeroClaudes`), the run's brain and Linear readers, the board's two labels, and the process table (`Io.processes`, the real one unless the self-check gives its own).
  - With `--publish`, also:
    - GitHub's reads of a published run (github.ts `prReads`, with the read token or none, never the App's);
    - the App's branch deletion (`appClient`, from the bare repository);
    - the publish's own wiring, for an owed publish's retry.
  - Without `--publish`, a run that published, or stopped during its publish, is held, its claim renewed and nothing written to its ticket (`reconcile.ts`: it was left unrenewed, and a published run's owed Linear steps were retried with its PR unread).
- **The live run is told step 0 runs** (`LiveDeps.stepZero`). A publish a retry may mend is left owed, its claim held, rather than handed back.
- **The hook's secret scanner and the publish's wiring** are built before step 0, which is handed them, not after the stamp.
- **`--plan` lists the open run records** step 0 would reconcile, each by run, ticket and kind, what can't be read first, and the claim tokens no record names, read and not written (`openRunLines`).

**Why.** Cuts 3b-3a to 3b-3c are offline until something calls the reconcile: a dead run's claim, an owed release, a published run's PR and an owed publish wait for a person. The design puts step 0 before every run, under the lock (docs, "Changed by the reviews, 2026-11-06", item 13), so a tick can't hand back a run that is still live, and the runner settles its own earlier runs before it claims new work.

**Held, for cut 3b-3d.**
- `live-run.ts --self-check`, 177 (128):
  - a brain not stable's starts neither step 0 nor a run;
  - a stable one runs step 0, which settles a leftover record and says so, under the lock, before the Anthropic key's refusal;
  - a second run finds nothing open, and says so;
  - what step 0 is handed, with a publish and without, its reads over the given fetch and read token, and its deletion the App's;
  - the live run told step 0 runs (`liveDepsFor`); the plan's step 0 line;
  - why a ticket is held after step 0 (`heldAfterStepZero`): a published, publishing or released report held that tick, a died one left to the read again, an owed step outside the four holding nothing, a token copied under another name and a claims directory that can't be read said;
  - an earlier run of the same ticket: read again and going on while still labelled, refused when handed back, closed or labelled for a person, exit 1 when it can't be read; a claim the runner still keeps on it refused, its record readable or not; an earlier run still owing its hand-back's move and relabel, or keeping its token file, refused; a token file that can't be read refusing every run; one whose claim someone else ended left that tick; assigned or delegated since, refused; another ticket's held run holding nothing; an owed comment alone holding nothing; a finished one not read again; a session under an earlier pin found and ended; step 0's lines printable; the process table it is given read, under the lock; GitHub read in step 0 with `--publish` only;
  - `--plan`'s view: open records by kind, a finished one left out, an unreadable one (by step 0's own test of its shape) said first, a token file that can't be read said, an orphan token listed and marked held while step 0 holds it (a token file that can't be read beside it holding nothing, and said to refuse every run), a finished record's leftover token listed, nothing written.
- `reconcile-check.ts`, 367 (363): a published or publishing run without GitHub held, its claim renewed (a published one's at a week, one with no PR left at a day), nothing written, lost to a closing said as closed while its PR was open; three older cases given GitHub. `live-check.ts` passes unchanged.
- 57 deliberate breakages (mutants) of this cut's wiring: all killed. None swaps the injected process table for the real one, which no test reads.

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
| 3 | Pass 2's rule let a run start while an earlier run still owed its hand-back's move and relabel, which the next tick's step 0 would then make on the new run's ticket (both lanes) | cold read, run-it lane | a record of the ticket still owing a release, move, relabel or publish refuses it |
| 3 | A merged PR step 0 settled let the same tick run the merged work again; a token file that can't be read, or a record keeping one naming another ticket, held nothing; the re-read ignored an assignee or delegate | run-it lane, cold read | left that tick; refused; checked |
| 3 | `--plan` marked an orphan held when only a token file couldn't be read; three comments and the README's wording lagged the rule; the week's raise had no case for a run with no PR | cold read, run-it lane | records only; reworded; pinned |
| 4 | Pass 3's hold on a ticket step 0 just settled as published or publishing had no case that failed without it, nor the delegate check | cold read | the rules held by the runner (`heldAfterStepZero`) tested alone |
| 4 | A token copied under another file name was counted as a claim no delete removes, and a claims directory that can't be read held nothing; the holding steps were a denylist (`capture` would hold for good) | run-it lane, cold read | said unreadable (`claims.ts` `listTokens`); an allowlist of four |
| 4 | The refusals named no claims directory and called a token gone with no end someone else's; `--plan` didn't say a bad token file refuses every run, nor list a finished record's leftover token | run-it lane, cold read | named; reworded; listed |

**Tidied while the files were open.** Two tidy readers' 71 items and two of mine: docblocks and comments brought to the rule as it stands (a stale copy of it in `main` merged into `heldAfterStepZero`'s doc), test titles and comments brought to their cases, a two-line drive helper for the step 0 cases, locals named for what they hold; one always-true clause made to check its case. No behaviour changed (all 57 mutants give the same verdicts after).

**Not taken.**
- A ticket `--execute` refuses on its own checks before the lock (not on the board, not labelled, a brief that doesn't read, a publish's reads before the claim) skips step 0 that tick. The schedule's tick (cut 3c) takes the lock, checks the brain and reconciles before its gates and its selection.
- The lock is the bare repository's `flock` (`lockBareRepo`), which every `--execute` and `--plan` already holds. The design's PID lock file and `caffeinate -i` are the schedule's (cut 3c).
- An orphan token is left while the state directory has no `runs/` (cut 3b-3a's rule: a missing runs directory may be a wrong state directory), so a first run that stopped between its claim and its record keeps its claim until the lease ends (review pass 1).
- No case reaches `liveRun` through `main`, since the run's own checks past the Anthropic key are macOS's: `liveDepsFor` is pinned alone, not its call (review pass 1).
- A claim whose release needs an operator holds its ticket until a person mends it, and a token file that can't be read holds every run until it is mended or removed: the claim is still the runner's (CLAUDE.md step 4), and cut 3b-3a's release reads the token before the brain (review passes 2, 3).
- A merged PR's ticket left open and labelled is held only the tick step 0 settles it; at the next, the merged work can be run again: SMD-4843's class (review pass 3).
- A dead run whose claim an operator released (step 0 finds it ended, and drops the hand-back) is no `released` record, so its ticket, still In Progress and labelled, goes on that tick: the brain's `WORK_CLAIMED` stops a take-over, and the read again a close (review pass 4).
- A hand-back Linear refuses for good holds its ticket while it is owed, and is dropped only by a tick of another ticket once the ticket is off In Progress and unlabelled; and cut 3b-3a's hand-back relabels a ticket a person moved off In Progress if its move and relabel were owed together (SMD-4844's class; review pass 4).
- A record that stopped during its publish from before cut 3b-3c (no `publishInput`) holds its ticket until a person settles the record: only the dogfood brains could hold one (review pass 4).
- A run held without GitHub keeps no lease end of its own (`leaseEnd`), so the first tick that reads GitHub lists the ticket's claims as one past its lease would: conservative, kept (review pass 3).
- A run that died under a pin outside the state directory (a stamp may name one) isn't found by its path; the pinned copies are under it (review pass 2).
- With `--publish`, a closed PR's branch still on GitHub refuses its ticket before the lock, so only another ticket's tick (or cut 3c's) runs the step 0 that deletes it (review pass 2).

**Follow-ups.** Cut 3c, the launchd schedule: the tick's gates, its selection and its kill switch, around step 0 and the run.
