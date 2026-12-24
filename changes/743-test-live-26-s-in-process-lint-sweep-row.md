# 743. test-live [26]'s in-process lint-sweep row is thirteen rows, one for each case, so a failure names the check that failed (SMD-4509)

**What changed.** In `db/test-live.ts` [26], the row "…in process (review pass 8: …): the read stops at its cap, 7 of 7, …" held 58 checks in one assertion over every in-process case, and its message printed about a dozen values. It is now thirteen rows. Each holds one case's checks and prints that case's values:
- the read's cap (7 of 7), and its report saying so;
- a sample read that fails on the server, Tier 3 alone failing: whether tiers 1 and 2 are in the report and findings not, the report's Tier 3 lines, and the run's `[tier 3]` lines;
- a batch's second read failing before its call: the stop line and the report's Tier 3 lines;
- a 503 once: the calls (2), whether the thought deleted during the 503 was in the first call and in the retry, and the run's `[tier 3]` lines;
- a 503 every time: the calls (2) and the stop line;
- a failure off the allowlist: the stop line, and whether the error's own words were printed;
- the wait for a model slot: whether it waited, the calls, whether the deleted thought was sent, and every call's purpose;
- a capped read that still sends: the report's Tier 3 lines, each up to 300 characters, without those starting `- batch` (the findings and the table of refs, which no check reads);
- a window of exactly the cap and one row under it: the window and both runs' lines;
- the cap's peek: the span and both runs' lines (two lines are now kept for this, `peekLine` and `evenLine`);
- the patterns' whole-text read: the statement counts;
- the answer reader: each shape's reading, a cut document's and `a } in it`'s, and each withheld or printed answer;
- the preview cleaning and the private hosts: the cleaned strings' code points, since a variation selector left in prints as nothing.

The ten rows of in-process runs also print any run that failed whole (`lint-sweep FAILED`, no report), named by its run. Every line the runs print is kept for this (`said`), since each run's own lines are cleared by the next. Each run is marked there with its report's name as it is called (`lintRun` wraps lint-sweep's `run`), so a run that fails before printing a line of its own is still named. The window's four reads, which all wrote `t3w.md`, each have a report of their own (`t3w-whole.md`, `t3w-at.md`, `t3w-under.md`, `t3w-span.md`); no check reads them.

The checks are the ones the row held: the old and new conditions, split on `&&`, are the same 58 terms (a script compared them; dropping one term from the new rows made it report that term). The cases run in the order they did; only the assertions moved.

**Why.** The row failed in ci-parity's sleep shard on 2026-11-20 twice (once with no other load), on 11-29, 12-04, 12-08 and 12-11 (SMD-4625, SMD-4850 and SMD-4976 were closed as duplicates). Each time, every value its message printed was the value expected, so the check that failed was one it did not print, and the cause was never known. SMD-4509's Work asks for the failing check to be named, then held under load.

**Held.**
- **Typecheck:** `tsc --noEmit` in `db/` passes.
- **Mutants** of `db/lint-sweep.ts`, each run against [26] (the sleep shard cut to [5d], [10g] and [26], in an untracked copy), the file restored to its sha256 after. Each failed only the rows of the case it breaks, and the message said what broke; the first four before review pass 1's change and after each of passes 1 to 4 and the tidy, each pass's control from its own pass on:
  - no retry of a transient failure: the 503-once row (1 call, exit 1, its `[tier 3]` line ending "then stopped") and the 503-every-time row (1 call); 70 of 72;
  - the retry sending the first read's batch, not reading it again: the 503-once row alone ("the deleted thought in the first true, in the retry true"); 71 of 72;
  - the cap's peek dropped: the peek row alone (the cap at a full fetch's end read as not cut); 71 of 72;
  - 172.32.0.1 taken as private: the hosts row alone (`11111111101000`); 71 of 72;
  - review pass 2's control, the 503-every-time run failing whole after its start line: that row alone, its message naming `t3dn.md: lint-sweep FAILED — zq3 forced whole failure`; 71 of 72;
  - review pass 3's control, that run failing whole before its start line (at its first statement): that row alone, its message naming `t3dn.md: lint-sweep FAILED — zq3 forced early failure`, where before the pass it would have named the run before; 71 of 72.
- **No row failed in 56 loaded runs**, so the failing check is still not known:
  - [26] alone, ten runs beside 16 CPU-busy loops, at loads of 24–68: every row passed each time, 72 of 72;
  - [26] alone, twenty runs beside 4 loops while ci-parity ran, at loads of 16–47: 72 of 72 each time;
  - six full ci-parity runs, at loads of 14–37 at their starts and ends: the sleep shard passed each time, 216 of 216, in 437–528 s;
  - twenty more full ci-parity runs of the split as first pushed (943169cc6, before review passes 1–5 and the tidy changed what the messages print, the runs' marks and the window's report names; those were checked by the mutants and a quiet run of [26]), each beside 4 loops, at loads of 7–19: the sleep shard passed each time, 216 of 216, in 429–451 s.
- **Ruled out:**
  - the slot broker: ci-parity turns background slots off (`OB1_BACKGROUND_SLOTS=off`), as the runs here did;
  - a clock difference between the Mac and the podman VM: Tier 3's window and its newest-first order read only the database's clock, and [26] dates its rows with the database's `now()`.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The report's Tier 3 lines were cut at 120 characters in the messages: the capped row's `**15**` printed as `**1` | cold-read | cut at 300, the lines starting `- batch` left out |
| 1 | The failed read's run lines were printed as their last 300 characters: a report path in between left out the start of the `[tier 3] failed` line the row tests | cold-read | the run's own `[tier 3]` lines printed whole |
| 1 | Five terms printed nothing: Tier 1 in the report, Tier 2 in it, no findings in it, a cut document read as none, and `a } in it` | cold-read | each printed |
| 1 | The slot row's call count was taken when the row asserted, not at its run | cold-read | the slot run's calls kept as `slotCalls` |
| 2 | The hosts row printed the cleaned strings through `JSON.stringify`, which leaves a variation selector in, where it prints as nothing: a selector not taken off read as the `"ab"` expected | cold-read | the code points printed |
| 2 | A run that failed whole (`lint-sweep FAILED`, no report: on a lost connection, say) said why only in its own lines, which no row printed: its row read `exit 1; no stop` | cold-read | every run's lines kept; the ten rows of runs print each such failure by its report |
| 3 | A run that failed before printing its start line (its first statement, on a lost connection) was named after the run before it, whose start line was the last one printed: all ten rows would blame the wrong run | cold-read | each run marked with its report's name as it is called, and named by that mark |
| 3 | The window's four reads all wrote `t3w.md`, so a failure named `t3w.md` could not say which of them failed | cold-read | a report of its own for each |
| 4 | The 503-once and slot rows' messages read their runs' prompts when the row asserted: a run that made fewer calls than expected printed a later run's prompt as its own ("in the retry false" for a retry never made) | cold-read | each run's prompts kept at the run (`flakySent`, `slotSent`); a missing one printed as "no retry" or "no call" |

**Tidied while the files were open.** Two comments in [26] (what `said` is for, and what the old row's message printed), the writer's two identical bodies made one, `retryDropped` and `slotDropped` reading the prompts their runs kept, the reader row's text naming the key split by a character the report drops, and two lines of this record. No check changed: the 58 terms are the same, and the code with comments dropped differs only in those lines.

**Not done.** The fix. SMD-4509 stays open until a sighting names the failing row and its values; that row is then held by its event, in a later pull request of this ticket.
