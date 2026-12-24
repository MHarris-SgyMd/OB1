# 630. test-slot-relay's [12] on the api socket's clocks at a test's length — its grace, its dials and its silence bound, not the production 2, 3 and 10 s (SMD-4715)

PR 2 of SMD-4715. PR 1 did test-broker's [13] and [15]; this one test-slot-relay's [12]; test-thoughts' [16], test-mcp's [8h] and test-server's [13d] follow.

**What changed.**
- **Where the time went.** Each top-level block of [12] was timed on main 8940d2a9 at a load of 8. Its 62.2 s were mostly the api's own clocks, which `server-portable/slots.ts` holds as constants the api child could not be told otherwise:
  - a socket silent 10 s dropped by the api, beside a half-open one dropped by the listener at its 10 s bound, then 4 s more: about 14 s;
  - an api away 4 s, for its dials to reach their 1 s most, and three waits on the broker's 1 s lease: 10.0 s;
  - the 2 s grace after a loss and the listener's 5 s keeping: 8.4 s;
  - a broker restarted every 1.5 s for a full 7.5 s beside a listener whose idle bound is 4 s: 7.5 s;
  - the grace at a start and after a loss, 2 s: 3.2 s;
  - a dial not open within 3 s: 3.0 s.
- **The api's relay client takes `relayTimes`,** a test's, through `installBackgroundSlots`: `graceMs`, `graceRetryMs`, `reconnectMs` (`first`, `max`), `dialMs` and `silenceMs`, each the RELAY_* constant unless given. No caller but the suite's api child passes it. The lines the api says of a dial's bound and a silence name the value it runs on (`did not open the socket within 1 s`, `silent for 3 s`), the constant's in production; a refused dial's line still says the dials come every second. A key given as undefined leaves its constant.
- **The suite's api child** reads `TEST_RELAY_TIMES` (JSON) for it, and `startApi` takes the times a row asks for.
- **The rows, at a test's length.**
  - The silent and half-open sockets: the api's silence bound and the half-open listener's idle bound 3 s each, not 10; the check 1.5 s past the silent one's drop (one ping's spacing and 0.5 s), not 4 s. The half-open socket is seen taken before the two apis start, not after: their starts took up to 2.6 s of its 3 s bound on a starved CPU. The two apis start at once, so the idle one's ping clock runs beside the silent one's. The row now has teeth main's lacked. Bun closes a silent socket on its own at 8 s with an idle bound of 2 or 3 s, and at 12 s with 10. So with the listener's own liveness gone, main's check, at 14–17 s, passed; this one, at about 5 s, fails.
  - The grace and the keeping: 1.5 s and 4.5 s, not 2 and 5. The check within the grace has 1 s of slack and the keeping runs 3 s past the grace, as on main; a reconnect after a cut has 1.4 s within the grace, where main's had 1.9. `away` is taken before the cut, so the rows' lower bounds (0.75 of the grace, 0.9 of the keeping, as before) hold whatever the load.
  - The api away: 2.8 s, its grace 1 s and its dials 100 ms doubling to 400, not 4 s, 2 s and 250 ms to 1 s. The row allows 900 ms, and a capped dial is 0.4 s off at most. Uncapped, the dials come at about 1.6–1.7, 2.4–2.5 and 4.0–4.1 s (the first dial past the grace comes up to 100 ms early): the one before the return 0.3–0.4 s before it, the one after 1.2–1.3 s after it, past the bound. Those margins matter to the mutant alone: a test process later than the api by about 0.3 s lets the mutant pass.
  - The grace at a start and late in one after a loss: a grace of 1.5 s, its dials 50 ms apart, back at 1.3 s: 200 ms before its end, as before.
  - The dial's bound: 1 s, not 3.
  - The dead api socket the relay keeps telling things: the broker restarts every second, not every 1.5 s, until the socket is dropped (7.5 s at most), not for a full 7.5 s; the listener's bound 2 s, not 4. A listener on Bun's idle clock alone, reset by each `back`, still never drops it.
  - An api with another key: its start's grace 1 s.
- **Not changed.**
  - Three waits on the broker's lease (`lease_s` 1, whole seconds, no test setting), its sweep at the broker's 1 s tick: 1–2 s each.
  - The held `synced`'s bound (2 s): at 1 s, its check's margins, about 700 and 500 ms, would halve.
  - A script with the key exiting on its own: a 3 s wait for one that does not.
  - The keepings already at a test's length (1 and 1.5 s).
  - The api refused past the listener's most sockets: it waits out the production start grace, 2 s, before its call takes its own share.
  - The suite's other sections, [6] 14 s among them: not among the ticket's six.

**Held.**
- **Section times,** by `scripts/suite-sections.ts`:

  | | Main 8940d2a9, 1 run | Branch at review pass 2, 3 runs | Beside 16 busy loops, 3 runs |
  |---|---|---|---|
  | [12] | 62.2 s | 41.8–41.9 s | 42.0–42.1 s |
  | Load at the start | 8 | 5–9 | 20–42 |

  Every branch run passed all 191 rows. The branch's earlier heads, six runs each, three beside 16 busy loops: at its first commit (the grace 1 s, the keeping 2.5 s) 39.6–39.8 s at loads of 10–47; at review pass 1 (the grace 1.5 s, the keeping 3 s) 39.9–40.2 s at 14–30. Main's [12] took 61.9 s at a load of 9–26 on 2026-12-01, and 61.6 s at 11 in review pass 1: it is bound by its timers.
- **Under load and on Linux,** in review pass 1, at the first commit: 8 runs on the Mac, 5 of them beside 16 busy loops (loads to 42), and 12 in `oven/bun:1.4.3-slim` (CI's Bun) under podman, down to a quarter of a CPU. All passed every [12] row but one: on Linux at half a CPU with 8 busy loops, the half-open row once, its two apis' starts having taken up to 2.6 s of its 3 s (fixed, above). At review pass 1's head: 4 runs at half a CPU with 4 busy loops passed every row. (With 8 busy shell loops at half a CPU, section [5]'s 1100 calls overran their 60 s, a row this PR does not touch.)
- **Production neutrality,** in review pass 1: the api's client with no `relayTimes`, against stubs, in both trees: the same grace dials 100 ms apart for 2 s, then 251, 502 and 1000 ms apart; a dial dropped at 3002 ms, said `within 3 s`; a silent socket lost at 10004 ms, said `silent for 10 s`.
- **Beside main, in review pass 2,** at review pass 1's head: 19 pairs of runs, the trees taking turns under the same conditions — 15 on Linux at 1, 0.5 and 0.25 of a CPU with 0 to 4 busy loops, 4 on the Mac beside 16 busy loops. The branch passed all 19; main 18, its one failure section [5]'s 1100 calls overrunning at half a CPU with 4 busy loops. No [12] row failed on either tree.
- **Mutants,** each applied to a scratch copy of the tree and the suite run on it. Every one failed rows:
  - no grace at all: eight rows;
  - the grace's window gone, its timer kept: two rows;
  - the dials doubling past their most: one row, the cap row; at review pass 1's head they came back 1317 ms after the return, against its 900 (1119–1203 ms at the first commit, 0.2–0.3 s past it);
  - a dial that never opens never dropped: one row;
  - a silent socket never dropped by the api: one row;
  - the grace's quick dials made the backoff's: one row;
  - the listener's own liveness gone, Bun's idle clock alone: three rows;
  - the listener keeping nothing of a lost socket: ten rows.
  - Review pass 1's own 14 mutants agreed, among them `relayTimes` ignored, the listener deaf to pings, the api not pinging, the listener ignoring `keepMs` or `idleS`, and no grace at a start. A `graceMs` ignored alone passes every row, the rows only slower.
- `server-portable`'s and `db`'s typechecks.

**Not held.**
- Three rows keep less slack than main's, none failing in any run above:
  - the idle api, its pings now 1 s apart, is dropped if its pongs go unanswered 3 s: a stall of about 2 s, where main's took about 6.7;
  - a call made before the first socket waits out a start grace of 1.5 s, its coordinator back at 0.5 s: about 0.95 s of slack, where main's had 1.2;
  - a reconnect after a cut: 1.4 s within the grace, where main's had 1.9.
- The cap row's margins against its mutant (above) are about 0.3 s each way.
- The ticket's full ci-parity runs wait for its last PR.

**Tidied while the files were open.** In the code: `socketRelayClient`'s comment says which RELAY_* names below are `times`'s and which stay constants; `relayClient`'s says what the times are merged over; `startApi`'s names its `times`; each row's note of the values it replaced says they are production's (or, for the dead-socket row, the row's own before); the cap row's comment gives its dials' times as ranges, the first past the grace up to 100 ms early; a guard the loop's own condition made always true goes; and the silence row reads its log line by `SILENT_MS`, not a literal 3. In this record: the less-slack rows a list, the cap row's sentence in time order, the mutant's measured gaps beside its own line, and the review table's cap fix in ranges.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | The half-open row saw its socket taken after two apis' starts, which on Linux at half a CPU took up to 2.6 s of the listener's 3 s bound: it failed once in four runs there, where main's bound was 10 s | run-it | seen taken before the apis start |
| 1 | Uncapped, the api's next dial came 1.1 s after its return at 3 s, 0.2 s past the row's 900 ms, a margin a late `sleep` could close | cold read, mutant | back at 2.8 s: the uncapped dial after it 1.2–1.3 s off, the one before 0.3–0.4 s before |
| 1 | A grace of 1 s left the check within it 0.5 s of slack and a reconnect after a cut 0.9 s, half of main's | cold read | the grace 1.5 s, the keeping 3 s |
| 1 | A `relayTimes` key given as undefined replaced its constant with undefined, and nothing said a value must be a positive number or `reconnectMs` whole | cold read, run-it | undefined keys leave their constant; the type says so |
| 1 | The record put the uncapped dials 1.6 s apart as the margin, where the gap the row measures was 1.1 s; and it did not say the half-open row now fails with the listener's liveness gone, where main's passed | cold read | corrected; said |
| 2 | The keeping of 3 s ran 1.5 s past the grace of 1.5 s, where main's ran 3 s: a child late by about 1.5 s would grant the pass's call before the check that it still waits | cold read | the keeping 4.5 s |
| 2 | The idle api started after the silent one, so its pings' clock, and with it the row's teeth against a listener deaf to pings, hung on how far apart two starts came | cold read | the two apis start at once |
| 2 | Three rows keep less slack than main's (the idle api's stall, the start grace, a reconnect after a cut), and the cap row's teeth are about 0.3 s each way | cold read | said in Not held, with 19 pairs of runs beside main's, no [12] row failing on either tree |
| 2 | The record said the api's lines name the value it runs on, where a refused dial's still says every second; gave the held `synced`'s margins as 350 and 700 ms, not about 700 and 500; called the grace row's 1.4 s main's; and gave the cap row's uncapped dials as exact times, where they come up to 100 ms early | cold read | corrected |

**Verify.**
- [ ] The six sections drop from 201 s to well under half: test-broker's two from 70.3 s to 47.5–47.6 s (PR 1), test-slot-relay's [12] from 62.2 s to 41.8–42.1 s here; three to come.
- [x] Each row changed still fails on its mutant (above).
- [ ] The suites pass three runs in a row inside a full ci-parity run: after the last PR.
