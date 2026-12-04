---
type: added
bump: minor
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner can keep a publish that a retry may mend owed, its claim held, and step 0's reconcile retries it from the run's record, up to five tries that reach their push, before it hands the ticket back. Offline until the reconcile is wired into the live run: until then such a publish is handed back as before (SMD-4087).

## Record

An owed publish is retried — the runner keeps what a publish needs in the run's record, and step 0 retries it, up to five tries that reach their push (SMD-4087)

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
- **Step 0 retries it (`reconcile.ts`, given `publish`: the live run's own wiring).** A run that stopped during its publish, with its PR not on GitHub, is retried from its record, the try counted before it is made, with a stop saying its push may have run (a try that stops before its push, a read unavailable, is uncounted after, the live run's own too, and such stops are bounded at 48 hours of stops seen, a gap between two counting at most 6 hours, `PUBLISH_STALL_HOURS` and `PUBLISH_STALL_GAP_HOURS`, then handed back as at the cap in the tick that reaches it, never without a try):
  - **published:** its record names its PR, owing what the publish owed and the move to In Progress if the claim's may not have landed; the next tick reads it as a published run's. A PR found from its branch, or recorded by publish.ts before a stop (the live try's too), ends the owed publish, owing the same move once (`publishMoved`);
  - **owed again:** it stays owed, its claim renewed if the try didn't renew it. After the fifth try that reaches its push (`PUBLISH_TRIES`), the next tick reads GitHub for a PR first, then hands it back as a stopped publish, its comment saying the runner's tries didn't get it done;
  - **the ticket closed:** the claim released, the ticket left as it is;
  - **someone's act:** handed over;
  - **any other final stop:** handed back.

  A claim recorded lost is handed over without a try, or, lost to the ticket's closing (`claimLost.closed`), released with the ticket left. A token gone hands it over, nothing released, saying so. A record whose body or commit is gone is handed back. These settles and the cap's read the ticket first: closed, gone or moved, it is settled as closed and left; unreadable, it waits a tick, its claim renewed unless recorded lost or its token gone. A lookup of its branch's PRs that failed, a token that can't be read or holds another claim's, or the brain not ready, retries nothing that tick, and counts no try: a PR the lookup couldn't see may be there.
- **Words.** `stopWords` says a stop a retry may mend as one the runner's tries didn't get done once step 0's tries ran out, and as one that couldn't be done now otherwise.

**Why.** Until now any publish short of a PR, owed or final, was handed back as a work failure. One GitHub outage at the push took the ticket from the runner for good, and a person had to delete the pushed branch before it could run again. A retry needs what the first try had in memory, so the record keeps it. The cap stops a push GitHub answers 403 (an archived repo, a suspended App) from being retried forever: it leaves no ref line, so the client reads it as one to retry.

**Held, for cut 3b-3c.**
- `reconcile-check.ts --self-check`, 363 (260): a retry that publishes, with what the first try had (its piece and lease among it) and what it then owes; one owed again, counted, renewed once, and the cap a tick later; a ticket closed (each settled type), gone, moved or unreadable before a settle with no try; an outage of the check's reads over more ticks than the cap, and its 48-hour bound across ticks with a moving clock (every 4 hours, every 20, a weekend between), an unreadable or future start, a stop ahead of the clock, a closed, gone, moved or unreadable ticket at the bound, a record past its bound tried again first; a ticket closed, someone's act and a final stop; a claim recorded lost (to the ticket's closing too), a body or commit gone, a token gone, unread or another claim's, the brain down, the PR lookup failed, a record from before its inputs were kept, no publish wiring, and the App's PR found first, its owed publish dropped.
- `live-check.ts --self-check`, 150 (138): an owed publish left owed once step 0 runs, and handed back before; its record keeping what a retry needs and its body beside it; its words before step 0 runs; a final stop, a body that can't be kept and a record that can't be written then, each handed back.
- `live-run.ts --self-check`, 128 (127): `exitOf`.
- 131 deliberate breakages (mutants) of this cut's mechanisms, every pass's specs rerun together: all killed. Eleven survived the build's first run, ten of them gaps in the new tests, pinned; one was the exit code on the `--execute` path no suite drives, now `exitOf`, pinned.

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
| 2 | An adopted or recorded PR didn't owe the move to In Progress the claim's may have missed, so a merged ticket could be selected again (both lanes) | run-it lane, cold read | owed, as a published retry's is |
| 2 | Settles that make no check (the cap, a body or token gone, a claim lost to a take-over) relabelled and told a ticket closed since | run-it lane | the ticket read first; closed or gone, released and left |
| 2 | A token gone at the cap or with the body gone was dropped silently; elsewhere its comment said the claim was released by another holder (both lanes) | cold read, run-it lane | checked first; its own words, `claimEnd` lost |
| 2 | Before step 0 runs, a retryable stop's comment said the runner's tries ran out after one (both lanes) | cold read, run-it lane | `stopWords(res, triesRanOut)` |
| 2 | A closed ticket's release named the wrong cause; the live run's own try dying mid-publish was said as not pushed; the counting's stop said the push may have run after one landed | cold read, run-it lane | reworded; said as maybe; said as the PR unconfirmed |
| 3 | An outage of the check's reads (Linear, or the brain's claim list) used up the tries with no push, then handed back | run-it lane | a try that stops before its push is uncounted |
| 3 | While the ticket couldn't be read before a settle, its claim wasn't renewed, and lapsed (both lanes) | cold read, run-it lane | renewed meanwhile |
| 3 | A claim recorded lost with its token gone, or found ended at its release, was told as released by the runner | cold read | the token checked first; the comment reads how the claim ended |
| 3 | A PR the live try's publish.ts recorded before the live run settled never owed the move to In Progress | cold read | owed at the tick's start, once (`publishMoved`) |
| 3 | A ticket moved to another team was said as closed or deleted; a closed check's note named an unconfirmed ticket | cold read, run-it lane | reworded |
| 4 | Pass 3's uncounted tries had no bound: a check failing for a lasting reason held the ticket and its claim for good, nothing said (both lanes) | cold read, run-it lane | 48 hours of them hand it back as at the cap |
| 4 | The live run's own try was counted though it stopped before its push, so the cap came after four pushes | run-it lane, cold read | uncounted, its stall's start kept |
| 4 | A claim the brain no longer had was told as released by the runner; the token-gone words overstated how the claim ends (both lanes) | cold read, run-it lane | `gone` words; the qualifier |
| 4 | No test pinned a try stopped at its draft PR as counted, or the move said once on adopt and on a published retry | cold read | pinned |
| 5 | Pass 4's stall bound counted time since the first stop, so one outage before a weekend handed the ticket back untried on Monday, its words saying the tries ran out (both lanes) | cold read, run-it lane | the span of the stops seen, first to last (`publishStalledLast`) |
| 5 | A start ahead of the clock or unreadable stretched the bound or settled at once; a counted try the runner stopped during could settle by the stall | run-it lane, cold read | started again; only a stop before the push stalls |
| 5 | Nothing pinned the stall's start kept across ticks (the test clock was fixed), the live renewal stop uncounted, or the stall on a closed ticket | cold read | a moving-clock test; pinned |
| 6 | A gap with no tick between two stops still counted whole: one stop before a weekend and one after handed the ticket back on the next tick, untried (both lanes) | cold read, run-it lane | a gap counts at most 6 hours (`PUBLISH_STALL_GAP_HOURS`); a stop reaching the bound settles in its own tick |
| 6 | A counted try the runner stopped during kept the stall's start; a last stop ahead of the clock stalled at once; the tick-start check kept stale stall fields | cold read, run-it lane | started again; no stall; cleared |
| 6 | "The fifth try in all" outlived the uncounted tries | cold read | "that reaches its push" |
| 7 | A run past its bound whose settle hadn't landed (its ticket unreadable then, or the runner stopped) was handed back at its next tick without a try, after Linear came back | run-it lane | the stall is checked only after a failed try |
| 7 | Nothing pinned the renewal while the ticket can't be read at the bound, the stall's restart after a try stopped at its draft PR, or a gone or moved ticket at the bound; two comments had drifted | cold read, run-it lane | pinned; reworded |

**Tidied while the files were open.** Two tidy readers' 55 items and two of mine: docblocks, comments and test titles brought to the code, locals named for what they hold, no behaviour changed (all 131 mutants give the same verdicts after).

**Not taken.**
- The cap counts tries that reach their push, not time. How long a ticket waits on five is the schedule's pace (cut 3c). The 48 hours bounding tries that stop before it, and the 6 hours a gap between them counts, are my call: at ticks further apart than 6 hours, the bound takes more failed tries to reach.
- A retry's renewal answered unattributed with an operator to act hands the run back at once, where CLAUDE.md step 4 would hold the claim and tell the user (publish.ts `renewVerdict`, cut 3b-2; review pass 4): SMD-4848.
- A check before a publish that reads but can't confirm the ticket stays a final stop, handed back, as before. Only one that threw is owed.
- A retry doesn't list the ticket's claims past its lease's end (CLAUDE.md step 4) before or after its renewal, so a reviving answer lost before a retry hides a claim made meanwhile, and a revival whose list can't be read is handed back to Backlog rather than checked (review pass 1). The published-run read's listing would serve: SMD-4842.
- A ticket that closed after an earlier try pushed has its claim released with no comment, its `agent/` branch left on GitHub: the closed ticket won't run again (review pass 1). So is one reopened after its claim was recorded lost to its closing (review pass 2).
- With step 0 running, a record write that fails just as live.ts keeps a publish owed hands the run back, a PR the try opened with its answer lost left open: the comment says to look for it (review pass 2).
- A merged PR's settle drops an owed move to In Progress that never landed, leaving `agent-ready` on a ticket in Backlog; and live.ts's token deletes after a release can throw on an error other than a missing file (cuts 3b-3b and 3b-3a; review pass 2): SMD-4843, SMD-4846.
- A hand-back's owed relabel and comment, retried after the ticket closed, still land (cut 3b-3a's guarded write checks the label, not the state); a hand-back comment lands on a ticket moved to another team (`comment()` doesn't compare identifiers); and a token that reappears after its claim was said lost is deleted (review pass 3): SMD-4844, SMD-4845, SMD-4847.
- The settles that make no try don't renew first: past a long Linear outage, a lapsed claim's settle can hand back while another piece's claim is live. That is the lapse listing above, SMD-4842 (review pass 3).
- A token deleted during a try leaves the settle after it to find the token gone at its release, so the hand-back is dropped and the ticket left In Progress, untold; a final push refusal's settle does the same. Only a person's delete mid-tick reaches it (review pass 7).
- A record from before this cut (no `publishInput`) whose publish is owed is held, not retried, until a person settles it: only the dogfood brains could hold one (review pass 3).
- Faults before the retry's own stall bound stay unbounded and unsaid: GitHub's PR lookup failing for good (the App refused), its claim renewed meanwhile; a token that can't be read, its claim left to lapse; Linear down for good, which can't be told on Linear (review pass 5).

**Follow-ups.** Filed: SMD-4842 to SMD-4848, each named above. Cut 3b-3d wires the reconcile into `live-run.ts` as step 0, handing it the publish's wiring (`publish`) beside the reads and `deleteBranch`.
