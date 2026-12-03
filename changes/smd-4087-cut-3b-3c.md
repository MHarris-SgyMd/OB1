---
type: added
bump: minor
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner can keep a publish that a retry may mend owed, its claim held, and step 0's reconcile retries it from the run's record, up to five tries in all, before it hands the ticket back. Offline until the reconcile is wired into the live run: until then such a publish is handed back as before (SMD-4087).

## Record

An owed publish is retried — the runner keeps what a publish needs in the run's record, and step 0 retries it, up to five tries in all (SMD-4087)

Cut 3b-3c of SMD-4087. Cut 3b-3a built step 0's reconcile of dead runs and owed steps, and cut 3b-3b its reconcile of published runs; this cut retries an owed publish. All of it is offline until cut 3b-3d.

**What changed in cut 3b-3c.**
- **What a publish needs is kept (`record.ts`, `live.ts`).**
  - Before the first try, in the same write as its step `publish`, the record keeps `publishInput`: the brief's title and description, where the move to In Progress left the ticket, the claim's piece and its day's lease.
  - It counts the try (`publishTries`).
  - The PR body, built once, is kept beside the record (`pr-body.md`, `prBodyFile`): it fences model text, which the record never holds.
  - `live.ts` splits its publish into `preparePublish` and `publishWith`, and step 0's retry calls `publishWith` too.
- **An owed publish stays owed (`live.ts`), once step 0 runs** (`LiveDeps.stepZero`, which cut 3b-3d sets; until then it is handed back as before). A publish whose result owes a `publish` is then not handed back: a renewal that didn't land, a push or draft PR that failed in a way a retry may mend, or a check that threw.
  - Its claim stays held at the day's lease and its ticket In Progress.
  - Its record stays open, with where it stopped (`stop`, `pushed`).
  - The live result's stage is `owed`, and `live-run.ts` exits 0 on it (`exitOf`).
  - A record that can't be written then is handed back, as before. So is a PR body that can't be kept, as the runner's own error.
- **Step 0 retries it (`reconcile.ts`, given `publish`: the live run's own wiring).** A run that stopped during its publish, with its PR not on GitHub, is retried from its record, the try counted before it is made, with a stop saying its push may have run:
  - **published:** its record names its PR, owing what the publish owed and the move to In Progress if the claim's may not have landed; the next tick reads it as a published run's. A PR found from its branch, or recorded by publish.ts before a stop, ends the owed publish too;
  - **owed again:** it stays owed, its claim renewed if the try didn't renew it. After the fifth try in all (`PUBLISH_TRIES`), the next tick reads GitHub for a PR first, then hands it back as a stopped publish, its comment saying the runner's tries didn't get it done;
  - **the ticket closed:** the claim released, the ticket left as it is;
  - **someone's act:** handed over;
  - **any other final stop:** handed back.

  A claim recorded lost is handed over without a try, or, lost to the ticket's closing (`claimLost.closed`), released with the ticket left. A token gone hands it over, nothing released. A record whose body or commit is gone is handed back. A lookup of its branch's PRs that failed, a token that can't be read or holds another claim's, or the brain not ready, retries nothing that tick, and counts no try: a PR the lookup couldn't see may be there.
- **Words.** `stopWords` says a stop a retry may mend as one the runner's tries didn't get done, since only then, or with its record unwritable, does it reach a hand-back.

**Why.** Until now any publish short of a PR, owed or final, was handed back as a work failure. One GitHub outage at the push took the ticket from the runner for good, and a person had to delete the pushed branch before it could run again. A retry needs what the first try had in memory, so the record keeps it. The cap stops a push GitHub answers 403 (an archived repo, a suspended App) from being retried forever: it leaves no ref line, so the client reads it as one to retry.

**Held, for cut 3b-3c.**
- `reconcile-check.ts --self-check`, 303 (260): a retry that publishes, with what the first try had (its piece and lease among it) and what it then owes; one owed again, counted, renewed, and the cap a tick later; a ticket closed, someone's act and a final stop; a claim recorded lost (to the ticket's closing too), a body or commit gone, a token gone, unread or another claim's, the brain down, the PR lookup failed, a record from before its inputs were kept, no publish wiring, and the App's PR found first, its owed publish dropped.
- `live-check.ts --self-check`, 146 (138): an owed publish left owed once step 0 runs, and handed back before; its record keeping what a retry needs and its body beside it; a final stop, a body that can't be kept and a record that can't be written then, each handed back.
- `live-run.ts --self-check`, 128 (127): `exitOf`.
- 65 deliberate breakages (mutants) of this cut's mechanisms, every pass's specs rerun together: all killed. Eleven survived the build's first run, ten of them gaps in the new tests, pinned; one was the exit code on the `--execute` path no suite drives, now `exitOf`, pinned.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A PR found from the run's branch left its owed publish beside it, so the record never finished (both lanes) | cold read, run-it lane | adopt drops it; a recorded PR drops it at the tick's start |
| 1 | The capped try was settled in its own tick, so a PR it opened, its answer lost, was handed back while open (both lanes) | run-it lane, cold read | kept owed; the next tick reads GitHub first |
| 1 | A claim lost to the ticket's closing was handed over on the closed ticket (both lanes) | cold read, run-it lane | `claimLost.closed`; released, the ticket left |
| 1 | The owed path was live with nothing to retry it until cut 3b-3d | cold read | `LiveDeps.stepZero`; handed back until set |
| 1 | A retry that published dropped what the publish owed, and the move to In Progress | cold read, run-it lane | owed |
| 1 | A try that stopped the runner left a stop saying nothing was pushed | cold read | the count writes a stop saying the push may have run |
| 1 | A token gone left the run owed for good; a try whose check threw renewed nothing | cold read, run-it lane | handed over; renewed |
| 1 | A body that couldn't be kept was handed back as a pass not asked to publish; the owed detail said the ticket came back to a person | cold read, run-it lane | the runner's own error; reworded |

**Not taken.**
- The cap counts tries, not time. How long a ticket waits on five tries is the schedule's pace (cut 3c).
- A check before a publish that reads but can't confirm the ticket stays a final stop, handed back, as before. Only one that threw is owed.
- A retry doesn't list the ticket's claims past its lease's end (CLAUDE.md step 4) before or after its renewal, so a reviving answer lost before a retry hides a claim made meanwhile, and a revival whose list can't be read is handed back to Backlog rather than checked (review pass 1). The published-run read's listing would serve; named as a follow-up.
- A ticket that closed after an earlier try pushed has its claim released with no comment, its `agent/` branch left on GitHub: the closed ticket won't run again (review pass 1).

**Follow-ups.** Cut 3b-3d wires the reconcile into `live-run.ts` as step 0, handing it the publish's wiring (`publish`) beside the reads and `deleteBranch`.
