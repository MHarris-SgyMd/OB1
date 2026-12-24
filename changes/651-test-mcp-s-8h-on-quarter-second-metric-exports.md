# 651. test-mcp's [8h] on quarter-second metric exports and a grace of 2 s — not exports at the server's floor of a second and a grace of 3 or 4 (SMD-4715)

PR 4 of SMD-4715. PR 1 did test-broker's [13] and [15], PR 2 test-slot-relay's [12], PR 3 test-thoughts' [16]; this one test-mcp's [8h]; test-server's [13d] follows.

**What changed.**
- **Where the time went.** Each block of [8h] was timed on main 7754734b: 26.6 s in all (26.5 s by `suite-sections`, at a load of 22; the blocks below are rounded), nearly all of it waiting on two clocks. One is the metric reader's interval, a second at the least, which three rows wait out to read an export. The other is the stop's: `OB1_STOP_GRACE`, in whole seconds, bounds the drain (the grace less 2 s, half a second at the least), and a silent collector's flush runs out what the grace leaves.
  - the pass row, the listen pass in the entry, its outage, answer and hang each a fixed sleep of a few exports (2.3 s, 1.3 s, 1.9 s): 8.6 s;
  - the half-sent request (a request half sent at the signal), a silent collector's flush of 1.8 s; the listen made whole during a drain; today's entry and such a request: 3.7 s;
  - the 24-stream cut, at a grace of 4 so that a drain of 2 s holds an export: 3.5 s;
  - today's entry and its cut, a drain of 1 s and a silent flush of 1 s: 2.7 s;
  - the silent cut (a holding entry cut, its collector silent): 2.5 s;
  - the cold signal (a signal before the first request), a silent flush of 2 s: 2.3 s;
  - the stream and call row, waiting a second for an export to read the stream: 1.9 s;
  - a stream's three ends: 0.9 s; one stream and nothing else: 0.4 s.
- **The metric floor, named and lowered for the suite.** `otel-setup.ts`'s `metricTimes` held `OTEL_METRIC_EXPORT_INTERVAL` to at least `1000`; that floor is now `MIN_METRIC_EXPORT_INTERVAL_MS`, the same value, its note the same words. The suite's preload, `mcp-server/test-listen-on.ts`, already loads `listen-streams.ts` with its one word changed and `listen-pass.ts` with its minute and deadline shortened. Given `OB1_TEST_METRIC_FLOOR_MS`, it now loads `otel-setup.ts` with that floor in its place, and throws, as the preload runs, if the line is not there (review pass 1): a throw at the module's load came inside the telemetry's start, which says it as `telemetry: not started` and serves on. The server reads no such variable.
- **The rows that wait on an export** run a holding entry's metrics every 250 ms (`exportsOften`):
  - **The pass row:** each phase waits for the export that shows it (`passReads`), up to 5 s, and the row requires that each was seen. Main slept 2.3 s, 1.3 s and 1.9 s.
    - The registry is away until it has been asked three times and an export reads the outage. Each pass asks once here, and a pass is made only once the one before it has ended, so two passes have failed by then.
    - It is back until an export reads 0.
    - The route is left hanging until it has been asked three times and an export reads that outage: two passes have then run out their 300 ms deadline.
    - Each outage is waited out past its first failed pass. Ended at the first reading above 0, as the branch first had it, an outage could last a single failed pass, and a pass that said every failure, not the first alone, passed the row in 1 run of 3 (review pass 1). Review pass 1 waited for readings of 0.4 s and 0.8 s, which count passes only while the entry's timer runs on time; the registry's asks count them whatever it does (review pass 2).
    - The other waits (400 ms, 350 ms twice, 700 ms) are the pass's own 150 ms interval, and stay.
  - **The 24-stream cut** runs at the suite's grace of 3, not 4: a drain of 1 s. The count must read 24 in every export between the signal and 0.9 s on (1.8 s on main), and some exports must arrive there.
  - **The stream and call row** waits, to a bound of 5 s, for an export that reads the stream; at 250 ms it comes within a quarter second. The pace is the cadence row's to hold.
  - **The cadence row** (review pass 3): the entry must export at about the interval it is given, the median gap between its exports' arrivals, the flush's left out, over half an interval and under 1.8 intervals of 250 ms (1.5 until review pass 4, which left a starved run's 294 ms 81 ms of room). The rows that wait for an export do so to a bound of seconds, so a reader that made its exports at twice its interval or more passed every row, where main's fixed sleeps failed it.
- **The rows that run a stop's bounds out** run at a grace of 2 (`shortGrace`): a drain of half a second, and a silent collector's flush of 0.8 s after a finished drain with a stream held (1.8 s at 3), 1 s with none (2 s), half a second after a cut (1 s). Each row's work is scaled to keep its place against those bounds:
  - **today's entry cut:** its work, timed to end 300 ms past the drain as main's was, left an answer kept by connections left open 200 ms to show before the exit, where main's left 700. As in the silent cut below, the work now comes back once the suite has seen both connections dropped, which must be at least 150 ms before the exit (review pass 2), and within 1.5 s of the signal, the drain's half second and a second more (review pass 3: the gate alone held the cut to no bound, so a drain of the whole 2 s grace passed the row, where main's timed work failed it; a bound of a second, tried first, saw a drop at 905 ms at a quarter of a CPU);
  - **the silent cut:** its work comes back once the suite has seen both requests' connections dropped at the cut, not after a sleep of its own (review pass 1).
    - A timed work, 1 s, at first had the 500 ms between the cut and the exit to land in, where main's had a second. At a quarter of a CPU with two busy loops it landed outside that twice in two runs, and 950 ms would only have moved the risk from one side to the other.
    - The drop must come at least 150 ms before the exit, of the half second the flush takes, so connections kept open to the exit fail the row (250 ms in review pass 1, which left the suite's own lag in seeing the drop half the room; review pass 2). The core must have been asked for both works. Review pass 1's checks that each work ended after the drop and before the exit are gone: the gate makes them true of itself (review pass 2).
    - The stop must take over 980 ms (1.5 s on main), and the streams must close within 900 ms of the signal (1.4 s).
    - The flush's bound after the cut, as the stop says it, must be at most 550 ms (review pass 3): the grace less its 1 s margin, less the stop's own time since its signal, the 500 ms drain among it, so about 500 ms and never more on a slow machine. Read nowhere before, a flush given the close's whole second after a cut, or one not less the stop's own time, passed every row, on main too.
  - **the cold signal:** its requests sent 300 ms in, inside a flush of 1 s;
  - **the half-sent request:** the flush's bound is said as more than 650 ms and at most 800 (1.7 s to 1.8 s on main), and the stop and the stream's end come past 700 ms (1.5 s). The 150 ms below the bound is the stop's own time before the flush. Main allows 100; of the branch's 100 before review pass 2, the stop took 54 ms once in 22 runs, and more than 100 once in 6 starved ones (review passes 1 and 2), where main's runs took 2 ms or less. At this grace the close's bound, 750 ms, falls inside the 650–800 ms too, so a flush held to the close's bound is the silent cut's to fail; the row's comment and message say so (review pass 2).
- **Not changed.**
  - The listen made whole during a drain, at a grace of 3: its 600 ms call must end inside a drain of a second, and the row holds that the drain ended with it. At a drain of half a second there is no room for both.
  - The stream's three ends, and the stream alone: no clock waited out.
  - test-mcp's other sections, [9c] (11.2 s) among them: not among the ticket's six.

**Held.**
- **Section times,** by `scripts/suite-sections.ts`:

  | | Main 7754734b, 2 runs | Branch at review pass 3, 3 runs | At review pass 2, 3 runs | At review pass 1, 3 runs | Before review pass 1, 4 runs | The same, beside 16 busy loops, 3 runs |
  |---|---|---|---|---|---|---|
  | [8h] | 25.0–26.5 s | 13.7–13.8 s | 13.8–13.9 s | 14.5–14.6 s | 13.4–15.0 s | 14.1–14.2 s |
  | Load at the start | 18–22 | 2–3 | 2 | 2–3 | 3–17 | 9–16 |

  Every run passed all its rows: 369 until review pass 3, which added one (370). Review pass 1's longer outages in the pass row cost about 1 s, and review pass 2's count of the registry's asks gave back about 0.7 s of it. Main's two runs, and the branch's first run, were made beside another session's ci-parity.
  - Review pass 1's run-it reviewer, on macOS at loads of 9 to 63 with up to 24 busy loops: [8h] 13.5–16.9 s in 18 runs of the branch before the pass, 25.3–27.8 s in 17 of main, every run passing.
  - Review pass 2's run-it reviewer, at review pass 1's head: 12 pairs on macOS (half beside 16 busy loops, loads 5 to 58) and 10 on Linux (one CPU, and half a CPU with one or two busy loops). Every one of the 44 runs passed: [8h] 14.4–15.7 s on the branch's macOS runs and 25.3–26.7 s on main's.
- **Mutants** (`run4.py`, on a scratch copy of the tree; each a whole test-mcp run). Each of the 20 that change the server and that the rows are meant to catch fails rows on the branch; on main, all but two (below):

  | Mutant | Rows it fails on the branch | On main |
  |---|---|---|
  | the flush keeps nothing back for the held streams | the half-sent request's flush bound | the same |
  | the flush's bound is the close's | the silent cut's stop length | that, and the half-sent request's flush bound |
  | the flush's bound is its budget | the half-sent request's flush bound; the silent cut's flush bound | the first |
  | the held streams closed before the flush | the half-sent request's 2 rows | the same |
  | a holding cut leaves its connections open | the silent cut; the 24-stream cut's dropped answers | the same |
  | a plain cut leaves its connections open | [8f]'s cut; today's entry cut | the same |
  | the drain's end not told | 9 rows | the same 9 |
  | the drain's bound the whole grace | today's entry cut; the silent cut; the half-sent request's flush bound | the first two |
  | the drain's bound its shortest | the 24-stream cut's count through the drain | the same |
  | the count 0 from the signal | the 24-stream cut's count through the drain; the listen made whole during a drain | the same |
  | the count kept through the stop | the stream and call row's count | the same |
  | the pass's reading kept through the stop | the pass row | the same |
  | the pass's reading always 0 | the pass row, and 3 of the pass's own sections' | the same |
  | the pass's reading not reset | the pass row, and 7 of the pass's own sections' | the same |
  | the pass's request with no deadline | the pass row, and 2 of the pass's own sections' | the same |
  | a line for every failed pass, not the first alone (review pass 1) | the pass row, and 5 of the pass's own sections', in 3 runs of 3 | the same, 1 run |
  | the metric reader at twice its interval (review pass 3) | the cadence row, 2 runs of 2 | the pass row, 2 runs of 2 |
  | the metric reader at four times its interval (review pass 3) | the cadence row | the pass row and the 24-stream cut's count through the drain |
  | the flush after a cut given the close's whole second (review pass 3) | the silent cut's flush bound | none: at a grace of 3 both are a second |
  | the flush's bound not less the stop's own time (review pass 3) | the silent cut's flush bound | none |

  - **One row fewer for the flush's bound the close's.** At a grace of 2 the flush's bound with a stream held is 800 ms less the stop's own time, and the close's 750 ms less it, so the half-sent request's bound (650–800 ms) no longer tells them apart. At 3 they were 1.8 s and 1 s. The silent cut's stop length still fails that mutant.
  - **The test-only mutants:** the preload not lowering the floor fails 5 rows, the cadence row among them: the entry's interval of 250 ms is then under the floor, refused, and 60 s used, so no export comes before the flush. The floor's line written another way (`1000` for `1_000`) stops the three entries that lower the floor before they serve, and fails 11 rows; it edits otel-setup.ts, but only its text, so it is counted as test-only. Neither applies to main.
  - Review pass 3's four rows were run on its head, the branch's (`out-pr4-5`, `out-pr4-6`) and main's (`out-pr4-main-3`); the twice-slow reader again at review pass 4's bound (`out-pr4-7`), and every mutant once more after the boyscout pass (`out-pr4-8`), which this table holds: the same rows as before it, the three whose rows grew with review pass 3's checks checked on its head (`out-pr4-8h`). Before them, the table is review pass 2's head's: the 7 mutants on the stop's bounds and connections were run on it (`out-pr4-3m`, and `out-pr4-4m` for the two that review pass 3's bound concerns), and the other 11, whose rows those changes do not touch, on review pass 2's tree before its last two margins (`out-pr4-3`, and `out-pr4-3w` for the every-failure mutant's two more runs). Review pass 1's run and the first run gave the same rows for the mutants then in them.

**Not held.**
- **Review pass 3's mutant hunt** (25 mutants, the branch and main): beyond the four it added to the table above, mutants that this PR's changed checks miss on both arms, each failed by another check that runs in CI too: in test-server.ts, in the pass's own sections, or elsewhere in test-mcp:
  - three held bounds kept back from the flush, not two: at a grace of 2 the flush lands on the close's 750 ms, inside the half-sent request's 650–800 ms (main's 1.7–1.8 s fails it); test-server's flush-bound rows fail it;
  - the held bounds kept back with no stream held (the cold signal's flush 0.8 s, not 1 s), and `stop(true)` awaited at a cut: test-server's rows;
  - the connections closed 250 ms after the cut, not at it: the gated rows allow it, needing the drop only 150 ms before the exit; [8f]'s cut and the 24-stream cut's warnings fail it;
  - an outage said at its second failed pass, a deadline floored at a second, a request asked again within its pass: the pass's own sections.
- **The export timeout is the interval, 250 ms,** where an entry's metrics go every 250 ms (the reader's timeout is held to its interval). An export the collector takes longer than that to answer is given up while its request runs, and the next can overtake it. The rows that read the flush's reading as the last to arrive would then fail falsely. And the reader skips its next tick while an export runs, which shows as a gap of 500 ms in the cadence row's arrivals; a median of them past 450 ms fails it. Neither was seen in the review passes' runs.
- **A reader slower than its interval by less than 1.8 times** passes the cadence row (review pass 4 ran one at 1.4 times: every row passed). The row is there for a reader that ignores the interval it is given, which reads at twice it or more.
- **A starved machine** (a Linux container at a quarter of a CPU, with two or three busy loops: the suite then gets under a tenth of a CPU) fails rows of [8h] on both arms, the same rows as a rule: the cold signal's, the histogram of time held, the pass's order, and with three loops entries that do not come up in time. One failed on the branch alone, once in two runs: today's entry cut found one request in flight at the signal, not two, its second call not yet arrived; its 200 ms lead is main's. After review pass 1's fixes, in 6 more runs of each (4 at a quarter of a CPU and 2 at half, two busy loops in each):
  - 16 assertions failed on the branch and 15 on main;
  - the silent cut failed in none of the branch's runs and 2 of main's;
  - the listen made whole during a drain, a row this PR leaves as it was, failed in 4 of the branch's and 5 of main's;
  - the half-sent request's flush bound failed once on the branch: the stop's own time ate its 100 ms, the same 100 ms main's 1.7–1.8 s leaves.
  - At review pass 3's checks, in 6 more branch runs alike: only the listen made whole during a drain (3) and the pass's order (1) failed, both rows main fails there too. The cadence row's median gap read 246–294 ms against its 375 then (450 since review pass 4), the silent cut's flush bound 250–495 ms against 550, and today's entry cut's drop came as late as 905 ms, which a bound of a second, tried first, would have passed by 95 ms; it is 1.5 s.
- **The ticket's Verify** ("six sections well under half"; three green runs inside a full ci-parity) waits for PR 5. The six sections are now about 131 s of the 201.7 s; "well under half" cannot be reached with PR 5's 17.4 s.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | The pass row's outage and hang ended at the first export reading above 0, so each could last one failed pass, and a pass that said every failure, not the first alone, passed the row in 1 run of 3 (main's fixed 2.3 s and 1.9 s failed it) | cold read, mutant | the outage waited out to a reading of 0.4 s and the hang to 0.8 s; the mutant added |
| 1 | The silent cut's timed work had the 500 ms between the cut and the exit to land in, where main's had a second; at a quarter of a CPU with two busy loops it landed outside twice in two runs | run-it | the work comes back once both connections are seen dropped, the drop at least 250 ms before the exit; the stop over 980 ms, not 900 |
| 1 | The floor's line not found threw inside the telemetry's start, which serves on with the telemetry off | cold read | the preload looks for the line as it runs, which stops the entry; a mutant checks it |
| 1 | `check-consistency.ts`'s note on the preload did not name the floor; the record gave one 350 ms wait of two, and 26.6 s without saying its blocks were rounded | cold read | corrected |
| 2 | The pass row's readings of 0.4 s and 0.8 s count failed passes only while the entry's 150 ms timer runs on time | cold read | the registry's asks counted: three in each outage, two passes failed |
| 2 | Today's entry cut, its work timed to end 300 ms past the drain, left an answer kept by open connections 200 ms to show before the exit, where main's left 700 | cold read | its work gated on the connections' drop, as the silent cut's |
| 2 | The silent cut held each work's end after the drop and before the exit, which its gate makes true of itself | cold read | those two checks gone; the core asked for both works checked instead |
| 2 | The drop's 250 ms before the exit left the suite's own lag in seeing it 250 ms; the stop's own time took 54 ms of the 100 below the half-sent request's flush bound once in 22 runs, main's 2 ms or less | run-it | the drop at least 150 ms before the exit; the flush bound's floor 650 ms, not 700 |
| 2 | At a grace of 2 the half-sent request's bound holds the close's 750 ms too, which its message did not say; the record gave loads at the end of a run as at its start (3–20, 9–18), and said the changed floor's line stops every holding entry with a collector (it stops the three that lower the floor) | cold read | the comment and message say so; corrected |
| 3 | Today's entry cut, gated on the drop, held the cut to no bound: a drain of the whole grace, 2 s, passed it, where main's timed work failed it | cold read | the drop within 1.5 s of the signal; the mutant fails the row again |
| 3 | The pass row's waits, bounded in seconds, passed an entry whose reader exported at twice or four times its interval, which main's fixed sleeps failed | mutant | the cadence row: the median gap between the entry's exports within half an interval of 250 ms |
| 3 | No row read the flush's bound after a cut: given the close's whole second, or not less the stop's own time, it passed both arms | mutant | the silent cut's said flush bound at most 550 ms |
| 3 | Review pass 2's commit gave the half-sent request's 746 ms as 54 ms above its floor (46 above it, 54 below the bound); the record named a run from before pass 2's last margins as the mutant table's; a comment ran past its wrap | cold read | the record names each run; the comment rewrapped; the commit is left as it is |
| 4 | The cadence row's 375 ms left a starved run's correct 294 ms 81 ms, the reader's skipped ticks adding to every gap; the record said it holds the interval where it holds it to under 1.5 times; two comments gave the flush's bound after a cut as 500 ms less the stop's time, where the 500 ms drain is part of that time | cold read | 1.8 intervals (450 ms; the twice-slow reader reads 501); the record and comments corrected, a 1.4-times reader named in Not held |
