# 641. test-thoughts' [16] on the re-probe loop's clocks at a test's length — a 250 ms interval and its own probe bounds, not whole seconds and 2.5 s (SMD-4715)

PR 3 of SMD-4715. PR 1 did test-broker's [13] and [15], PR 2 test-slot-relay's [12]; this one test-thoughts' [16]; test-mcp's [8h] and test-server's [13d] follow.

**What changed.**
- **Where the time went.** Each block of [16] was timed on main 01ad437a: 27.1 s in all (27.0 s by `suite-sections`), 26.4 s of it in seven blocks waiting on the re-probe loop's clocks — its interval, whole seconds and 1 s at the least, and the probe's 2.5 s bound (`PROVIDER_PROBE_TIMEOUT_MS`):
  - the loop's pace: a closing listener for 2.5 s, a silent one for 2.2 s, and a stop with a probe in flight, stopped at 0.3 s and waited 3 s, past its 2.5 s bound: 8.0 s;
  - the loop probing, idle while answering, and stopped: 5.5 s;
  - an outage only a call can see, probed by a call: 4.3 s;
  - one silent probe, at its bound: 2.5 s;
  - a call's 503 standing through the probes that answer: 2.3 s;
  - GET /models refused, no call spent: 2.0 s;
  - the knob off, and a hosted endpoint: 1.8 s.
- **`provider-health.ts` takes test-only clocks.** `probeProvider(at, timeoutMs)` bounds its GET by `timeoutMs`, `PROVIDER_PROBE_TIMEOUT_MS` unless given, and its timeout's words name the bound it ran on. `startProviderReprobe` takes `intervalMs`, which paces the timer in place of `intervalS` whole seconds, and `probeTimeoutMs`, passed to each probe. `intervalS` still says whether the loop runs (0 is off, whatever `intervalMs` says) and is what `reprobeS` reports. No caller but the suite passes them. Each, when given, must be a whole number of milliseconds from 1 to 2^31 - 1, or the call throws (`probeProvider`'s promise rejects; review passes 3 and 4). A 0, or a timer past what Bun holds, would re-probe every millisecond, and a bad bound would read as an outage.
- **The rows, at a test's length.** The loop's rows pace at `INTERVAL_MS`, 250 ms:
  - **A count that must be reached is waited for** (`until`), not read after a fixed sleep: two probes answered through a call's 503, two calls spent on an outage only a call sees, two probes of a closing listener.
  - **A count that must not be passed is read against the time elapsed:** timers never fire early, so n intervals since the loop started allow n + 1 probes. Main allowed 2–4 probes in 2.5 s, and 2–3 in 2.3 s.
  - **A loop too slow fails:** the closing listener's first two probes within 3 intervals of each other (4 before review pass 3, which a loop four times slow failed only by the probe's own millisecond), and the provider seen to come up within 6 (main: 2.5 s at 1 s).
  - **"None in a while"** checks wait three intervals: none while answering, none after stop(), none with the knob off, no call spent once answering.
  - **The knob off** passes `intervalMs` too, so a loop that did not read the 0 would probe every interval.
  - **The silent provider:** its probe bounded at 6 intervals. The row waits for its socket to open, then watches 3 intervals, well inside the bound (review pass 5): one probe open, none beside it (main: a 2.5 s bound, a 2.2 s window).
  - **The stop with a probe in flight:** the probe bounded at 4 intervals, stopped once its socket is open, then waited 7 intervals: past its bound and 3 intervals more. At 2 intervals, before review pass 5, a connect stalled 0.4 s let the bound beat the stop; main left 2.2 s. Both silent probes must then have closed, each within its own bound and some late (review passes 2 to 5): open under 2.2 s for the 1.5 s bound and under 2 s for the 1 s one, waited for until both close. A life runs from the listener's open, after the probe's clock started, so it reads short by the connect (up to 103 ms seen). One left at production's 2.5 s fails unless its connect takes over 0.3 s (the first) or 0.5 s (the second).
  - **One silent probe:** bounded at 0.5 s, its words `no HTTP answer in 0.5 s`, between 480 ms and 2.4 s, below production's 2.5 s that a bound left unread would take.
  - **A call's GET count** may be one over its calls: a next round's GET can land before its call. Each call must come after its own round's GET (review pass 2), so a loop that skipped the call every other round fails, as main's strict count failed it.
- **Production's own clocks keep rows** (review pass 1): every row above passes its own.
  - One runs the loop with no test setting against a closing listener: a probe at start (within 0.5 s), the next 990–1450 ms after it, each asking for a 2.5 s bound. It costs about 1 s. Its cap of 1450 ms (1800 before review pass 3) fails a pace 1.5 times slow whatever the load, since that pace's gap is never under 1500 ms. Main's fixed windows failed such a pace; the test-paced rows do not.
  - One reads the bound a probe given none asks for, without waiting it out: `AbortSignal.timeout` is watched, and the 2.5 s signal it hands back ends at once. It must ask for 2500 ms and say `no HTTP answer in 2.5 s`.
  - A row checks that `PROVIDER_PROBE_TIMEOUT_MS` is 2500.
- **A row that could not fail, now can** (review pass 1, as on main): "stop() with a call-shaped probe in flight" pointed at a refused port, so its GET failed and no call was made. Its GET /models now answers, and it waits for the call before the stop.
- **Not changed.**
  - The hosted endpoint's 300 ms: no loop runs.
  - A capture's 503 after 400 ms: not the loop's clocks.
  - The suite's other sections, [14] 5.6 s among them: not among the ticket's six.

**Held.**
- **Section times,** by `scripts/suite-sections.ts`:

  | | Main 01ad437a, 1 run | Branch at review pass 5, 3 runs | Beside 16 more busy loops, 3 runs |
  |---|---|---|---|
  | [16] | 27.0 s | 11.1 s | 11.1–11.3 s |
  | Load at the start | 7 | 12–16 | 30–47 |

  Every run passed all 1077 rows: main's 1072, the 2.5 s constant's, the default bound's, production's pace, the silent probes' lives, and the test clocks checked. The machine was busy with other work throughout. Review pass 5's wider stop row costs about 0.5 s. The earlier heads' Mac runs:
  - review pass 4's: 10.6–11.0 s in 6 runs, at loads of 30–47;
  - review pass 3's: 10.6–10.7 s in 6 runs at 13–21, and in 6 more before its last change at 18–37;
  - review pass 2's: 10.5–10.7 s in 6 runs;
  - review pass 1's: 10.6 s in 7 runs;
  - the first commit: 9.4–9.7 s in 9 runs, at 7–35.
- **On Linux,** in `oven/bun:1.4.3-slim` (CI's Bun) under podman, 37 runs across the heads. No [16] row failed. The narrowest margins seen in them: production's first probe at 64 ms of its 500, the next 1094 ms after it (990–1450), the first two test probes 400 ms apart (750), the provider seen to come up in 406 ms (1500), the silent probes open 1593 ms (2200; 2400 before review pass 4) and, at review pass 5's 1 s bound, 1004 ms (2000). Fifteen runs failed a timing row at a quarter or half a CPU (one of them two), in [9], [14] or [15]. Review pass 1's run-it reviewer saw [9]'s, [15]'s and one of [14]'s rows fail on main under the same conditions; [14]'s other, its loop's ticks in a second, was seen failing on the branch alone, twice. This PR touches none of them (SMD-4869). The runs by head:
  - review pass 5's: 3, at a quarter of a CPU with 4 busy loops;
  - review pass 4's: 9, 6 of them after its record commit, at a quarter or half a CPU with 2 or 4 busy loops;
  - review pass 3's: 11, 2 at a whole CPU, 3 at half a CPU with 4 busy loops and 6 at a quarter with 2 (8 of them before production's cap moved from 1300 to 1450 ms);
  - review pass 2's: 5;
  - review pass 1's: 9.
- **In review pass 1,** at the first commit: 30 runs, 9 on the Mac (6 beside 16 or 36 busy loops, load to 63) and 21 on Linux down to a quarter of a CPU. No [16] row failed; the Linux failures at a quarter of a CPU were [9] and [15], as on main. Driven with no test setting, `probeProvider` and the loop matched main within 1–2 ms: a 2.5 s bound said `in 2.5 s`, probes 1001–1002 ms apart at `intervalS` 1, one probe with the knob off.
- **Beside main, in review pass 2,** at review pass 1's head: 22 pairs of runs, the trees taking turns under the same conditions, 18 on Linux at 1, 0.5 and 0.25 of a CPU with 0, 2 or 4 busy loops, and 4 on the Mac beside 16 or 18 busy loops. The branch passed 18, main 19, every failure at a quarter of a CPU: [9]'s bracket timing three times on each tree, [15]'s fold once on the branch, and on main once its own [16] row, a call counted after a fixed 2.3 s sleep. No branch run failed a [16] row. Its [16] took 10.4–13.9 s; main's 27.1–29.7 s.
- **Beside main, in review pass 4,** at review pass 3's head: 22 more pairs, 18 on Linux (each of 1, 0.5 and 0.25 of a CPU with 0, 2 and 4 busy loops, twice) and 4 on the Mac beside 16 or 24 busy loops (load to 47). The branch passed 20, main 19. Every failure was at half a CPU or less with 4 busy loops, outside [16]: [9] twice on the branch; [9], [14] and [15] twice each on main. Its narrowest [16] margins: production's next probe 1085 ms (1450), the first two test probes 299 ms apart (750), the provider seen to come up in 399 ms (1500), the silent probes open 1565 and 604 ms (2400 and 2000).
- **Mutants,** each applied to a scratch copy of the tree and the suite run on it (a harness kept outside the repo), 24 in all at review pass 5's head, with the same counts at review pass 4's, 17 of them applying to main's tree too. Rows failed, branch against main:

  | Mutant | Branch | Main |
  |---|---|---|
  | the knob's 0 not read | 1 | 1 |
  | probed while answering | 1 | 1 |
  | a probe in flight written after stop() | 1 | 1 |
  | stop() not marking the loop stopped | 4 | 1 |
  | timers multiplying | 6 | 5 |
  | a hot loop | 4 | 3 |
  | GET /models ending a call's 503 | 5 | 4 |
  | no call-shaped probe | 5 | 4 |
  | a call's answer written after stop() | 1 | **0** |
  | the call made every other round alone | 1 | 1 |
  | the pace 1.5 times slow | 1 | 2 |
  | production's pace 1.5 times slow | 1 | 2 |
  | production's pace 10 times fast | 1 | 3 |
  | production's pace 3 times slow | 1 | 7 |
  | the pace 2 times slow | 1 | 4 |
  | the pace 4 times slow | 2 | 10 |
  | the first probe an interval late | 1 | 1 |
  | the default bound 500 ms | 2 | — |
  | the default bound 7 s | 2 | — |
  | `probeProvider`'s bound not read | 2 | — |
  | the loop not reading `intervalMs` | 1 | — |
  | the loop not passing `probeTimeoutMs` on | 1 | — |
  | a test clock not checked | 1 | — |
  | a test clock's upper limit dropped | 1 | — |

  Of the 24, 19 change what production does and 5 are test-only paths; every one fails rows. Review pass 3's mutant hunt found paces 1.5 and 1.7 times slow passing review pass 2's head. Review pass 2's cold reader found the call made every other round passing review pass 1's head, where the loop not passing `probeTimeoutMs` on also lived. At the first commit, before review pass 1, production's pace and default bound ran in no row: the 10-times-fast and 3-times-slow paces, both default bounds and the first probe late passed the branch, as the 2-times-slow pace did. Main's runs of the paces and the late first probe failed rows; the default bounds have no text to change on main.
- **Checks:** `server-portable`'s typecheck, `check-consistency` and commitlint.

**Not held.**
- **The watched `AbortSignal.timeout`** counts every caller while it is in place: nothing else in the suite asks for one meanwhile, but a row that did would make the two rows fail falsely. The default-bound row cuts short only the 2.5 s it asks after (review pass 5); another caller keeps its own bound.
- **A loop less than three times slower than its interval** passes the test-paced rows. Production's row bounds its own pace at 1.45 s.
- **Seen, not this PR** (review pass 3's mutant hunt; main misses each too): no row shows a probe's own outage staying the probe's to end, a probe's late outage passed over in the loop, a call's 503 landing while a GET is in flight standing, a 408 or a bare 500 on GET /models read as an outage, or the probe's method; nor an endpoint that changes between probes, `byCall` with the knob off, or the timers unref'd. Each has a cheap row (about 1.7 s in all): SMD-4867.
- **The ticket's Verify** ("six sections well under half"; three green runs inside a full ci-parity) waits for PRs 4 and 5.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | Every loop row passed `intervalMs` and every silent probe its own bound, so production's whole-second pace and default 2.5 s bound ran in no row: a pace ten times fast, or a default of 500 ms, passed | cold read, run-it, mutant | a row on production's own clocks; the default bound read through `AbortSignal.timeout` |
| 1 | The counts that must be reached waited 20 intervals, and the provider's coming up 10, so a loop several times slow passed, as did a first probe an interval late | run-it, mutant | the first two probes within 4 intervals of each other, the coming up within 6; the production row's first probe within 0.5 s |
| 1 | "stop() with a call-shaped probe in flight" pointed at a refused port and made no call, so it could not fail (as on main) | run-it, mutant | GET /models answers, and the row waits for the call |
| 1 | One silent probe's limit allowed 1.5 s late where main allowed 3.5 s | cold read | 1.9 s late allowed, still below production's 2.5 s |
| 1 | The record called the silent provider's 6-interval bound production's ratio, counted nine mutants as changing production where eight did, gave main's [16] as 27.1 s beside 27.0, and drew its mutant rows from a run whose unmutated copy stopped at [17] for want of `recipes/` | cold read | corrected; all 19 mutants rerun with `recipes/` copied |
| 2 | The call-shaped row waited up to 20 intervals for two calls and allowed a GET over them, so a loop making its call every other round passed, which main's strict count failed | cold read, mutant | each call must come after its own round's GET |
| 2 | The loop not passing `probeTimeoutMs` on lived, though the stop row could see its probe still open | cold read, mutant | both silent probes must have ended at their own bounds |
| 2 | The production and default-bound rows put `AbortSignal.timeout` back in a `finally` whose `try` began after the swap | cold read | the swap inside the `try`; the watcher's every-caller count said in Not held |
| 2 | The record said main's stop row waited 3 s past its bound (it stopped at 0.3 s, so 0.8 s past), gave the calm runs' load as 1–9 (1–3), and said main's runs of the default-bound mutants failed rows (they have no text there); the pass-1 commit gave 6 Mac runs, not 7 | cold read | corrected |
| 3 | A loop up to about 1.8 times slow passed the branch, which main's fixed windows failed at 1.5 and 1.7 times: the test-paced rows wait for their counts, and production's row allowed 1.8 s | mutant | production's row 990–1450 ms: 1300 first, raised after a Linux run at a quarter of a CPU came 1094 ms; a pace 1.5 times slow still fails 1450 every time |
| 3 | The stop row's "each silent probe ended" saw only the second probe, with about 0.2 s to spare against its mutant; the first's 2.5 s fell inside the window | cold read | each socket's life against its own bound, waited for once both close |
| 3 | The pace row's "within 4 intervals" failed a loop four times slow by the probe's own millisecond | cold read | within 3 |
| 3 | `intervalMs` 0 re-probed every millisecond, and a bound of NaN or below 0 read as an outage | cold read | each test clock must be a positive number of milliseconds, or the call throws; a row checks it |
| 3 | Three comments stated ratios or times the code does not have; the record called the narrowest margins the widest, missed a 50 ms first probe, gave a load of 12 as 12–13, and named a harness outside the repo | cold read | corrected |
| 4 | The stop row's comment said a probe left at 2.5 s fails whatever the load, where a life read from the listener's open is short by the connect (73 ms seen), leaving the first probe's limit 0.1 s of teeth | cold read | its limit 2.2 s; the comment and the record say what a life measures |
| 4 | `testClock` let an interval of 2^31 ms or more through, which Bun runs after 1 ms: the hot loop it was there to refuse | cold read | whole milliseconds from 1 to 2^31 - 1; the row checks 2^31 |
| 4 | The record said a loop four times slow passed the old pace bound (it failed it, by a millisecond), still described pass 2's stop check, named a mutant "stop() doing nothing" that keeps its `clearTimeout`, and gave two passes' mutant evidence as runs of mine | cold read | corrected |
| 5 | The stop row's probe in flight was bounded at 2 intervals, so a connect stalled about 0.4 s let the bound beat the stop and fail the row falsely, where main left 2.2 s | cold read | 4 intervals and a wait of 7 |
| 5 | The silent provider's window started before its socket was seen open | cold read | the window starts once the socket is open |
| 5 | The default-bound row's watched `AbortSignal.timeout` cut every caller to 1 ms, not just the probe | cold read | only the 2.5 s asked after is cut short |
| 5 | `testClock`'s comment gave a timer's limit as the probe bound's reason; the record and a comment said 73 ms where a connect of 103 ms had been seen | cold read | corrected |

**Verify.**
- [ ] The six sections drop from 201 s to well under half: test-broker's two from 70.3 s to 47.5–47.6 s (PR 1), test-slot-relay's [12] from 62.2 s to 41.8–42.1 s (PR 2), test-thoughts' [16] from 27.0 s to 11.1–11.3 s here; two to come.
- [x] Each row changed still fails on its mutant (above).
- [ ] The suites pass three runs in a row inside a full ci-parity run: after the last PR.
