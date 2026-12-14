# 666. test-thoughts' [16] holds eight more of the re-probe loop's behaviours, an outage's line and the probe's fallback, each failed by its mutant (SMD-4867)

**What changed.** SMD-4715 PR 3's review pass 3 wrote 23 mutants of `provider-health.ts`; 15 passed every row on main and on that branch alike. This adds a row for each of the eight behaviours the ticket names, one for an outage's line, and one for the probe's fallback, in [16] beside the rows on the same thing: ten assertions. They fail on the ticket's eleven mutants, on its fallback-reason, and on six more that review passes 1 and 2 found. Only `test-thoughts.ts` changes. The rows, by the names used below:
- **The line row** (the tracker): a timeout's line says the provider `does not answer` (as a refusal's), and a 503's that it `fails its calls` (review pass 1).
- **The endpoint row:** the endpoint is asked for each round. A loop whose endpoint moves from a closed port to a live one, once the first probe finds it down, is found answering. The core rebuilds the endpoint from its environment on each call (`ctx.embedConfig()`).
- **The knob-off row,** an assertion added to it, which now passes a call: `byCall` is false, and the probe at start, an outage, spends no call.
- **The late-outage row,** a probe's late outage through the loop: the listener holds the probe's connection open; a call answers; the listener then ends the connection. The probe's outcome is waited for (the tracker is wrapped to see it), must come after the answer, and must leave the state answering. The ticket proposed a silent probe that times out; ending the connection tests the same rule (a probe's outage begun before an answer is passed over, by the probe's start time) without waiting out a bound. The probe's bound, 5 s (2 s before review pass 1), is there only so that it cannot time out before the listener ends it, however long a poll stalls; the row waits 3 s for the outcome.
- **The own-outage row:** the probe's own outage is the probe's to end. With no call given, GET /models answers 503 until a 503 is noted, then holds its answer until a timeout at the row's 0.5 s bound is noted, then answers 200. Each state after an outage, kept as it is noted, must read `clears: "probe"`, a 503 and a timeout among them, and the GET that answers must end it, `by: "probe"`. The timeout came in review pass 1: a loop that filed only a probe's timeout as a call's passed the 503 alone. The server answers by what has been noted since review pass 2: counting GETs, a 503 or a 200 slower than the bound failed the row on correct code, where now it is one more timeout.
- **The status rows:** a 408 and a bare 500 on GET /models are outages, and every probe asks with GET. Two more paths on the existing busy server, which now keeps each request's method.
- **The fallback row** (review pass 1): a listener answers a status line that does not parse and keeps the connection open, so only the parser fails the fetch. Bun's fetch throws an error `providerDown` does not classify (`Malformed_HTTP_Response` on Bun 1.4.3, on macOS and Linux alike), and the probe must return `provider_unreachable` in the fallback's words, naming the error's code: `the call failed (<code>)`, the code the same request throws when fetched directly (review pass 2: any word passed). The record said before review pass 2 that the connection ended would read as a reset; review pass 2's reviewers saw the parser's error each of 68 times with the status line written first.
- **The race row:** a GET's answer is read against the state now. The loop's first GET is held until a call's 503 is noted, then released; the next round's GET, waited for, says the first round is done, and the 503 must stand. The probe's bound is 5 s, so a stalled poll cannot let the held GET time out first (production's 2.5 s before review pass 1).
- **The exit row:** the timers are unref'd. A child `bun -e` starts a loop against a closed port at a 50 ms pace and never stops it. It waits for two probes' outcomes, so a timer armed after one that fired is pending too (review pass 1: only the first was checked), prints the state, and must exit by itself within 5 s, with `unreachable` printed and exit code 0. The ticket proposed 2 s. A loop whose timer holds the process never exits, so any bound catches it, and 5 s leaves a slow CPU's start room. A passing run waits only for the exit.

The new rows wait on an event (a socket, a request count, an outcome noted, the child's exit), not a fixed sleep. The exception is the knob-off row's assertion, which joins that row's wait of three intervals. The loop rows run at [16]'s test interval, 250 ms, and the exit row's child at 50 ms.

**Held.**
- **Each mutant fails its row.** Each was applied to a scratch copy of the tree and the whole suite run there (a harness kept outside the repo), at review pass 2's head:

  | Mutant | Rows failed | The row |
  |---|---|---|
  | the probe's outage noted without `by: "probe"` | 1 | the own-outage row |
  | the probe's start taken after its GET | 1 | the late-outage row |
  | the pass-over for a call's outage alone | 1 | the late-outage row |
  | the GET's answer read against the state before it | 1 | the race row |
  | a 408 not an outage | 1 | the status rows |
  | `> 500` for `>= 500` | 1 | the status rows |
  | HEAD for GET | 1 | the status rows |
  | the endpoint read once, at start | 1 | the endpoint row |
  | `byCall` with the knob off | 1 | the knob-off row |
  | the timer not unref'd | 1 | the exit row |
  | a timeout not among the silent reasons | 1 | the line row |
  | a probe's timeout alone filed as a call's (review pass 1) | 1 | the own-outage row |
  | only the first timer unref'd (review pass 1) | 1 | the exit row |
  | the fallback dropped, an unclassified failure read as an answer (review pass 1) | 1 | the fallback row |
  | a 503 among the silent reasons (review pass 1) | 1 | the line row |
  | the fallback's reason `provider_error` (the ticket's, no cheap check) | 1 | the fallback row |
  | the fallback's words from the error's name, not its code (review pass 2) | 1 | the fallback row |
  | the fallback's words a constant (review pass 2) | 1 | the fallback row |
  | the ticket's three left to Not held | 0 | |
  | none (the copy unmutated) | 0 | |

  The reviewers wrote more, each run against the whole suite:
  - review pass 1's run-it reviewer, 28 at the first commit: 25 failed rows, 10 of them a new row, and 3 passed. Two of the three have rows now, and the third is under Not held;
  - review pass 1's cold reader ran the hunt's eleven again with texts of its own, and two more that passed (rows now);
  - review pass 2's run-it reviewer, 21 at review pass 1's head: 18 failed rows, 6 of them only a row this branch adds, and 3 passed. One is equivalent in the loop (a probe's outage judged by the call's clock: probes never overlap), one has a row now, and one is under Not held;
  - review pass 2's cold reader, 20: 17 failed their row, 3 passed. One is equivalent, one has a row now, and one is under Not held.

- **Section times,** by `scripts/suite-sections.ts` on the maintainer's Mac, main c3bf94a5 and the branch taking turns:

  | | Main, 6 runs | Review pass 2's head, 3 runs | Review pass 1's head, 3 runs | The first commit, 2 runs |
  |---|---|---|---|---|
  | [16] | 11.1 s | 12.8 s | 12.8 s | 12.0 s |
  | Load at the start | 6.6–8.4 | 8.1–8.8 | 6.4–7.9 | 17.6–21.8 |

  On the Mac [16] grows by 1.7 s, under the ticket's 2 s, at every load seen: review pass 2's run-it reviewer took turns 8 times at loads of 11–60, beside up to 36 busy loops, and found +1.7 s on average (+1.4 to +1.9 per pair). Review pass 1 added 0.8 s, most of it the own-outage row's timeout: its 0.5 s bound and an interval after it. Every run passed all its rows: main's 1077, the branch's 1087 (1086 at the first commit). Main also took 11.1 s and 11.2 s at a load of 33–35.
- **On Linux it grows by more on a starved CPU.** Review pass 2's run-it reviewer, at review pass 1's head, in `oven/bun:1.4.3-slim`: +1.6 to +2.2 s at half a CPU, +1.6 to +1.9 s at a whole one, +2.3 s at a quarter with 2 busy loops (2 branch runs, 5 of main's) and +2.6 s with 4 (2 runs, 3 of main's). Most of the extra is the child's start: 0.7–1.1 s at a quarter of a CPU with 4 busy loops, about 72 ms on the Mac. The 5 s bound is still about 4.5 times what it needs.
- **Under load and on Linux** (`oven/bun:1.4.3-slim`, CI's Bun, under podman), no new or changed row failed in any run:
  - at review pass 2's head: 6 runs of mine, 3 at half a CPU, 2 at a quarter and 1 at a whole one, each passing all 1087 rows;
  - at review pass 1's head: 6 runs of mine, 3 at half a CPU, 2 at a quarter and 1 at a whole one, each passing all 1087 rows. Review pass 2's run-it reviewer ran 14 on Linux, at a quarter, half and a whole CPU with 0, 2 or 4 busy loops, and 9 on the Mac, beside up to 36 busy loops. Every Mac run passed. On Linux 3 runs failed 4 rows, all at a quarter of a CPU with busy loops, each an older row that failed on main under the same conditions (11 Linux runs of main): the bracket reading's 200 ms (3 times) and a fold's linear time (once);
  - at the first commit: 5 runs of mine, 3 at half a CPU and 2 at a whole one, each passing all 1086; and review pass 1's run-it reviewer's 21, each passing all 1086. That reviewer ran 13 on Linux, at a quarter, half and a whole CPU, 3 of them side by side. The other 8 were on the Mac, 7 of them beside 12 or 18 busy loops (load to 30).
- **Checks:** server-portable's typecheck and `check-consistency`.

**Not held.**
- Three of the hunt's surviving mutants keep no row, as the ticket says: `r.body?.cancel()` dropped has no cheap check, the first `if (stopped)` in `tick` dropped is equivalent, and a call's start time taken at its GET's differs only by the GET's duration. The ticket's fourth, the fallback's reason, has a row since review pass 1.
- A timer unref'd only when `intervalMs` is given (review pass 1, run-it) passes: the exit row's child runs at a test pace. Production's path has no such branch, and a child at production's whole second would cost a second a run.
- The probe's 408 and 429 are not each run through the loop: the 503 and the timeout are, and the tracker files every probe outage alike.
- Two more contrived mutants pass (review pass 2): an endpoint read for two rounds and then kept (the endpoint row moves it once, before the second), and a timer unref'd only while the state is not answering (the exit row's loop never answers).

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | A loop that filed only a probe's timeout as a call's passed: the own-outage row ran a 503 alone | mutant | the row runs a 503, a timeout, then an answer |
| 1 | A probe failure `providerDown` does not classify, read as an answer (`?? {…}` dropped), passed; the record said the fallback had no cheap check | run-it | the fallback row |
| 1 | A 503's line saying "does not answer" passed: the line row read only a timeout's | mutant | the line row reads a 503's too |
| 1 | The exit row's child exited at the first outcome, so a loop that unref'd only its first timer passed | cold read | the child waits for two outcomes |
| 1 | The race row's probe ran on production's 2.5 s bound, and the late-outage row's probe on 2 s: a poll stalled that long would fail them on correct code | cold read | both 5 s |
| 1 | The record said every row waits on an event (the knob-off assertion joins a fixed wait) and the loop rows run at 250 ms (the child's at 50 ms), and gave the branch's load as 16–22 (17.6–21.8); the first commit's "one for each mutant" was nine rows for eleven | cold read | corrected; the commit is left as it is, its tag `walkthrough` where this is `cold-read` |
| 2 | The own-outage row's 0.5 s bound held every GET in it, not only the one meant to time out: a 503 or a 200 slower than that failed the row on correct code | cold read | the server answers by what has been noted, so a slow GET is one more timeout |
| 2 | The fallback row took any word as the error's name: the words from its name, not its code, or a constant, passed | mutant | the words must name the code the same fetch throws |
| 2 | The fallback row's comment and the record said the connection ended would read as a reset; with the status line written first it reads as the parser's error | run-it | corrected |
| 2 | The late-outage row's 5 s was called a backstop, where the row waits 3 s for the outcome and the bound only keeps the probe from timing out before the listener ends it | cold read | corrected |
| 2 | The record's counts: the mutants it held were the ticket's eleven, its fallback-reason and four more (it said eleven and four), and the caught-by column did not match review pass 1's commit | cold read | corrected |
| 2 | [16] grows by 2.3–2.6 s on Linux at a quarter of a CPU, where the record gave only the Mac's 1.7 s | run-it | the record gives both |
