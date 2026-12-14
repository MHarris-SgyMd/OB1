# 625. test-broker's [13] and [15] on the broker's timers at a test's length — idle_s, the probe and the list's timeout, not the registry's 8 s and the 2 s constants (SMD-4715)

PR 1 of SMD-4715. The ticket's six sections of ci-parity's database-free lane each wait mostly on real clocks; it lands as one pull request a suite: test-broker's [13] and [15] here, then test-slot-relay's [12], test-thoughts' [16], test-mcp's [8h] and test-server's [13d].

**What changed.**
- **Where the time went.** Each top-level block of [13] and [15] was timed on main at a load of 5–10. In [13], eight blocks took 35 of its 38.5 s:
  - two waited on a silent socket at the registry's idle_s, 8 s at least (9.0 and 4.7 s);
  - four waited on PROBE_MS, 2 s, and the broker's 1 s tick (3.0–6.1 s each);
  - one waited on a 2 s keeping (3.0 s);
  - one waited on the twins' lapse (3.1 s).
  In [15], one block waited on idle_s (4.2 s) and one on the list's 2 s timeout (2.4 s). The rest of [15] is about a hundred blocks of 0.3–1 s each, connects, list reads and 40 ms quiets.
- **The broker takes three test-only settings,** as it takes `keepMs` and `twinLapseMs`:
  - `idleMs`: its liveness clock in milliseconds, past the registry's whole seconds (8 at least). The hello still says the registry's idle_s, and Bun's own idle timeout keeps it.
  - `probeMs`: PROBE_MS's stand-in.
  - `psTimeoutMs`: the list read's timeout, PS_TIMEOUT_MS's stand-in. `readList` takes it as an argument, PS_TIMEOUT_MS by default, and the line it says names it.
  - The liveness tick looks each second, or each quarter of idle_s or half the probe's time where those are shorter. PROBE_MS's half is the second itself and idle_s is 8 s at least, so production's tick is unchanged.
- **The rows, at the test's length.**
  - The silent-socket rows run on an idle_s of 4 s (`IDLE_MS`). Each sleeps half of it plus 50 ms, counted from a moment after the broker last heard the socket, where main slept 4.5 s ([15]'s 4.2 s). Each now also checks the silent socket is still open when it looks: ended early, its ask withdrawn, the row would have passed without testing the skip.
  - The row that waits for the silent socket's end now also checks it is still open at 0.8 of its idle_s from the moment before its last frame was sent, and waits up to twice idle_s for the end. The broker hears that frame after the moment, and a timer never fires early, so the still-open check holds under any load; before, a socket ended at half its idle_s passed every row (main's too).
  - The four probe rows run on a 500 ms probe (`PROBE`). The row whose new sockets must not start a pending probe again opens one every 300 ms, under the probe's time, as 1.5 s was under 2 s. The row of the older socket ended at the new one's open now also checks it took the probe's time at least: before, a probe ended at the next tick passed every row (main's too).
  - The row where a later close keeps a grant again runs on a keeping of 1 s, not 2 s. The second close begins 500 ms after the first began, not 1 s after the second socket took the grant back. The row then sees no go for 800 ms from the second close's start, and the go 1 s after that start at least, against main's 1.5 s and 1.8 s timed from the close's end. Each time is taken before its close begins, so the lower bound holds under any load. The second socket has 1 s to connect and take the grant back with `held` before the first close's timer, against 2 s on main.
  - The list that never answers is given up at 300 ms, and the row now also reads the line that says so.
  - A client's `close()` resolves at once on a socket the broker already ended. It waited forever for a close event it had already had, so a real client ended by a late pong, likelier on the shorter clocks, would have hung the suite rather than failed a row.
- **Not changed.**
  - The twins row (3.1 s): a shorter lapse needs a faster tick, and so a ping answered within a second by a real client under load.
  - [15]'s 105 quiets of 40 ms, about 4 s: each is the margin for a frame that must not come. A ping answered on the socket would show the broker had read that socket's frames, but not that a grant set off by another socket's frame, or by a list's read, had not come. Each would need reading on its own.
  - [5] and [10] wait on idle_s too (9.0 and 12.1 s). They are not among the ticket's six sections.

**Held.**
- **Section times,** by `scripts/suite-sections.ts`, before on main at 8f2bbeab and after on the branch:

  | | Main, 1 run | Branch at review pass 2, 3 runs |
  |---|---|---|
  | [13] | 38.5 s | 19.5 s |
  | [15] | 31.8 s | 28.0–28.1 s |
  | Both | 70.3 s | 47.5–47.6 s |

  Main's run began at a 1-minute load of 10; the branch's at 11–15. The sections are bound by timers, not work: main's also ran 38.5 and 31.9 s on 2026-12-01 at a load of 9–26, and 38.6 and 32.0 s at 48 in review pass 1. The branch's earlier heads: at its first commit (an idle_s of 3 s, the keeping 800 ms), four runs at loads of 13–106 took 17.5–18.0 and 27.5–28.0 s; at review pass 1 (an idle_s of 4 s, the keeping still 800 ms), three runs at loads of 8–25 took 19.1–19.2 and 28.0–28.1 s, and on Linux (below) 19.8 and 29.5 s, against main's 38.7 and 32.1 s there. Every branch run passed every row: 387 rows, and 388 since review pass 1.
- **Under load,** in review pass 1: 20 runs of the branch at its first commit passed (two with timing lines added): 12 of them three at once at loads of 2–17, and 8 beside 16 busy loops at loads of 47–79, with two of main's runs beside them.
- **On Linux,** in review pass 2, at review pass 1's head: 17 runs of the suite in `oven/bun:1.4.3-slim` (CI's Bun) under podman passed every row: 11 unlimited, 3 at one CPU, 2 at one CPU with a busy loop beside, and 1 at half a CPU with three busy loops, which took 115 s against 80–86 s. There a client's `close()` after the server's end also never resolved, the broker's terminate closed a raw socket within 1 ms, and a 300 ms list timeout gave up at 300.3–304 ms over 60 reads, never sooner.
- **Under load,** at review pass 2's head: three runs beside 16 busy loops, at loads of 17 rising to 43, passed every row; [13] took 19.5–19.6 s and [15] 28.2–28.3 s.
- **Mutants,** each applied to a scratch copy of the tree and the suite run on it. Eight of nine failed their rows:
  - the first close's timer freeing a grant a later close kept: two rows;
  - a silent socket's ask granted as any other: two rows, in [13] and [15];
  - no end at idle_s: two rows;
  - a silent socket ended at half its idle_s: one row;
  - no probe end: five rows;
  - a probe ended at the next tick, its time not waited: one row;
  - a later open starting a pending probe again: one row;
  - no timeout on the list's read: one row.
  - **One lives:** the tick without the probe's half. A probe then ends at the next second's tick, within the rows' bounds; only the section's time shows it.
  - Review pass 1's own mutants agreed: `opts.idleMs`, `opts.probeMs` or the read's timeout ignored, and each check the commit added inverted, each failed a row.
- The broker's `--self-check`; `db`'s typecheck, which takes in broker.ts.

**Not held.**
- No row checks that a real client the broker probes, in the row whose opens come every 300 ms, stays open: one whose pong is late (500–750 ms here, 2–3 s before) is ended, and since review pass 1 its `close()` resolves rather than hangs. Such a check would fail on a stalled test process, not a broken broker; the twins row fails a broker that ends sockets that answer.
- A full ci-parity run with this change, and the ticket's three in a row, wait for the ticket's other PRs (test-slot-relay, test-thoughts, test-mcp and test-server's sections). This PR runs ci-parity once before its push.

**Tidied while the files were open.** In the code: `startBroker`'s comment says what each new option is; two rows' comments say what they check now (the probe's time at least; the old keeping's second close 1 s after the second socket's go); a failing row's message prints PROBE's value, not its name; the keep-again row's second close time is `closing2`, beside `closing1`; and `withResidency`'s `idle` option, left with no caller, goes. In this record: the Held runs in the order they were made, the keep-again row's long sentence split, and the review table's slack on main corrected from 3 s to about 1.5 s (review pass 1's commit says 3 s).

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | A client's `close()` on a socket the broker had already ended waited forever, so a real client ended by a late pong would hang the suite, not fail a row: likelier at 3 s and 500 ms than at 8 s and 2 s | cold read, run-it | `close()` resolves at once on a closed socket |
| 1 | The wait for the silent socket's end had about 0.8 s of slack (about 1.5 s on main), and the still-open checks 1.15–1.45 s | cold read | idle_s 4 s here, not 3; the end waited for up to twice idle_s |
| 1 | A silent socket ended at half its idle_s, or a probe ended at the next tick, passed every row, on main too | mutant | checks that the socket lasts to 0.8 of idle_s and the probe its time |
| 1 | No comment said that the list row's line is said only because its 300 ms timeout puts it at least `offSayMs` past the last line | cold read | said in a comment |
| 1 | The record said "about 17 s" where it measured 17.5–18.0, "scaled by the same 0.4" where two bounds were not, and "not 4.5 s" for [15]'s 4.2 s; a row's message said "within ~PROBE" for a 2 s bound | cold read | corrected |
| 2 | The keep-again row's lower bound had about 100 ms of slack, taken after the client saw its close while the broker's timer started at its own; and the second socket had 800 ms, not 2 s, to take the grant back before the first close's timer | cold read, run-it | each time taken before its close begins; the keeping 1 s, the second close 500 ms after the first's start |
| 2 | The still-open check at 0.8 of idle_s was timed from after the poll that saw the ask, so a stall there could make it fail on a correct broker | cold read | timed from the moment before the frame was sent |
| 2 | A real client ended by a late pong in the opens-fast row now passes unseen, where before review pass 1 it would have hung the suite | cold read | not checked: such a check fails on a stalled test, not a broken broker (Not held) |
| 2 | The probe row's comment said "within PROBE" of a check that is at least PROBE; the record put the second close 400 ms after the first, where it came 400 ms after the second socket's go | cold read | corrected |

**Verify.**
- [ ] The six sections drop from 201 s to well under half: test-broker's two from 70.3 s to 47.5–47.6 s here; the other four are the later PRs'.
- [x] Each row changed still fails on its mutant (above), but for the tick's, whose rows don't time it.
- [ ] The suites pass three runs in a row inside a full ci-parity run: after the last PR.
