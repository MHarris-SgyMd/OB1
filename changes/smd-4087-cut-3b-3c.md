---
type: added
bump: minor
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner keeps a publish that a retry may mend owed, its claim held. Step 0's reconcile retries it from the run's record, up to five tries in all, before it hands the ticket back. Offline until the reconcile is wired into the live run (SMD-4087).

## Record

An owed publish is retried — the runner keeps what a publish needs in the run's record, and step 0 retries it, up to five tries in all (SMD-4087)

Cut 3b-3c of SMD-4087. Cut 3b-3a built step 0's reconcile of dead runs and owed steps, and cut 3b-3b its reconcile of published runs; this cut retries an owed publish. All of it is offline until cut 3b-3d.

**What changed in cut 3b-3c.**
- **What a publish needs is kept (`record.ts`, `live.ts`).**
  - Before the first try, in the same write as its step `publish`, the record keeps `publishInput`: the brief's title and description, where the move to In Progress left the ticket, the claim's piece and its day's lease.
  - It counts the try (`publishTries`).
  - The PR body, built once, is kept beside the record (`pr-body.md`, `prBodyFile`): it fences model text, which the record never holds.
  - `live.ts` splits its publish into `preparePublish` and `publishWith`, and step 0's retry calls `publishWith` too.
- **An owed publish stays owed (`live.ts`).** A publish whose result owes a `publish` is no longer handed back: a renewal that didn't land, a push or draft PR that failed in a way a retry may mend, or a check that threw.
  - Its claim stays held at the day's lease and its ticket In Progress.
  - Its record stays open, with where it stopped (`stop`, `pushed`).
  - The live result's stage is `owed`, and `live-run.ts` exits 0 on it (`exitOf`).
  - A record that can't be written then is handed back, as before.
- **Step 0 retries it (`reconcile.ts`, given `publish`: the live run's own wiring).** A run that stopped during its publish, with its PR not on GitHub, is retried from its record, the try counted before it is made:
  - **published:** its record names its PR, and the next tick reads it as a published run's;
  - **owed again:** it stays owed until the fifth try in all (`PUBLISH_TRIES`), then is handed back as a stopped publish, its comment saying the runner's tries didn't get it done;
  - **the ticket closed:** the claim released, the ticket left as it is;
  - **someone's act:** handed over;
  - **any other final stop:** handed back.

  A claim recorded lost is handed over without a try. A record whose body or commit is gone is handed back. A lookup of its branch's PRs that failed, a token that can't be read or holds another claim's, or the brain not ready, retries nothing that tick, and counts no try: a PR the lookup couldn't see may be there.
- **Words.** `stopWords` says a stop a retry may mend as one the runner's tries didn't get done, since only then, or with its record unwritable, does it reach a hand-back.

**Why.** Until now any publish short of a PR, owed or final, was handed back as a work failure. One GitHub outage at the push took the ticket from the runner for good, and a person had to delete the pushed branch before it could run again. A retry needs what the first try had in memory, so the record keeps it. The cap stops a push GitHub answers 403 (an archived repo, a suspended App) from being retried forever: it leaves no ref line, so the client reads it as one to retry.

**Held, for cut 3b-3c.**
- `reconcile-check.ts --self-check`, 288 (260): a retry that publishes, with what the first try had (its piece and lease among it); one owed again, counted, and the cap; a ticket closed, someone's act and a final stop; a claim recorded lost, a body or commit gone, a token unread or another claim's, the brain down, the PR lookup failed, a record from before its inputs were kept, no publish wiring, and the App's PR found first.
- `live-check.ts --self-check`, 144 (138): an owed publish left owed, its claim held, its record keeping what a retry needs and its body beside it; a final stop, a body that can't be kept and a record that can't be written then, each handed back.
- `live-run.ts --self-check`, 128 (127): `exitOf`.
- 49 deliberate breakages (mutants) of this cut's mechanisms: all killed. Eleven survived the first run, ten of them gaps in the new tests, pinned; one was the exit code on the `--execute` path no suite drives, now `exitOf`, pinned.

**Not taken.**
- The cap counts tries, not time. How long a ticket waits on five tries is the schedule's pace (cut 3c).
- A check before a publish that reads but can't confirm the ticket stays a final stop, handed back, as before. Only one that threw is owed.

**Follow-ups.** Cut 3b-3d wires the reconcile into `live-run.ts` as step 0, handing it the publish's wiring (`publish`) beside the reads and `deleteBranch`.
