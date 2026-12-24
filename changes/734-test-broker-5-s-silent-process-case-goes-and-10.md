# 734. test-broker [5]'s silent-process case goes, and [10] holds the two parts of it no other case held: about 8 s off the suite (SMD-5163)

In this record a **case** is one `withBroker` block and a **row** is one assertion in it.

**What changed.** In `deploy/federated/test-broker.ts`:
- **[5]'s silent-process case:** a child brain, spawned, takes a grant and is SIGSTOPped, and the case waits for the broker to end its socket at the registry's idle_s (8 s) and hand the grant to another brain. The case goes, with its two rows: "the child brain was granted its slot" and "a silent socket's grant comes back after idle_s".
- **The import** of `spawn` from `node:child_process`, which only that case used.
- **[10]'s second case** already holds a socket that sends nothing for 12 s, against an idle_s of 8, but answers pings, and keeps its grant. Beside it there is now a raw socket that answers no pings, with an ask queued. Counted from its ask, it must still be open at 4 s, half its idle_s, and by 12 s, or within 4 s more on a loaded host, it must be ended and its ask withdrawn ("…answering no pings, is ended on the registry's idle_s of 8, not before 4 s and by 16 s, its ask withdrawn"). The wait is the case's own, so on a pass this adds no time.
- **The comments:** [5]'s header says it holds a closing socket and that the silent cases are [10]'s and [13]'s; [10]'s header names the silent socket too; the `IDLE_MS` comment says [10]'s second case waits on the registry's own idle_s.

**Why.** To the broker, a SIGSTOPped process is the same as [13]'s raw socket that stops answering: a peer that sends nothing, ended by the same liveness check and the same close handler. ci-parity's second pass (SMD-5073) ran eleven mutants of `broker.ts` against test-broker. Two failed the silent-process case's last row, and each also failed rows elsewhere:
- **F8, a silent socket never ended:** also [13]'s "and is ended at idle_s, its ask withdrawn".
- **F10, a closing socket's grants neither kept nor given back where keeping is off:** also the close rows in [5] and [8], [10]'s "a brain not reading its frames is closed and its slot handed on", and [13]'s "its grant given back for another brain".

Only this case ended a silent socket on the registry's own idle_s; every other case that ends one passes a test's `idleMs` or `probeMs`. The registry's idle_s reaches the broker by two paths: the liveness check's clock (`idleMs`) and Bun's own `idleTimeout`. SMD-5073's F11 broke only the first, reading idle_s as 32 s, and the case passed under it, as Bun's timeout ended the child at 8 s. With both broken, main's suite failed this case's last row and no other. That row also held a lower bound, `took >= 4000`: a liveness clock reading idle_s as a quarter (F250, `reg.idleS * 250`) ends the socket at 2 s, and on main that row alone failed, the grant back in 2.5 s. Hence the new row in [10], with both bounds.

**Held.** Checked on the maintainer's Mac on main at 669cc96a3, in scratch copies of the tree. main's suite ran beside the branch's first cut (before [10]'s new row); the other runs went three at a time, but for one run of F11 with Bun's `idleTimeout` off, which went alone:
- **Unmutated:** main's suite passed in 79.9 s beside the first cut, and in 80.1 to 80.9 s in nine runs three at a time (review pass 3's). The branch's passed in 71.7 s, three at a time, with one row fewer: [5]'s two gone, [10]'s one added.
- **Each mutant, made one at a time in `broker.ts`:**
  - **F8:** still fails [13]'s "and is ended at idle_s, its ask withdrawn", and [10]'s new row. Bun's idle timeout does not end the socket either: its clock is reset at each send (the comment over `heard` in `broker.ts` says so), and the broker pings each second a socket quiet past a third of idle_s. Under F11 those pings start only at a third of 32 s, after Bun's 8 s has ended the socket, which is why F11 alone passes.
  - **F1, a closing socket's asks not withdrawn:** still fails five rows, in [5], [8], [13] and [15]. It also fails [10]'s new row, and [10]'s "and its done still lands": the silent socket's ask, never withdrawn, is never granted either (no grant goes to a socket silent half its idle_s), so it stays waiting and the pool never goes.
  - **F10:** still fails six rows, in [5], [8], [10] and [13].
  - **F250, the liveness clock reading idle_s as a quarter:** fails [10]'s new row alone, which reads the socket ended at 4 s (`early: true`). The branch passed under it before the row's lower bound.
  - **F11 alone:** passes, as on main.
  - **F11 with Bun's `idleTimeout` off:** fails [10]'s new row alone. The first cut passed under it.

The new row's failure detail names what failed: under F250 the socket was ended by 4 s (`early: true`), under F8 it is still open (`closed: false`), under F1 it is closed with its ask still waiting.

Run three at a time once (its log not kept), F11 with Bun's `idleTimeout` off also failed two of [13]'s keeping rows, which this change does not touch: "the brain's held on its next socket takes them back, counted once, not twice" and "taken back, they outlive the keeping". Run alone, it failed the new row only. Those two rows fail together on main too whenever the brain's `held` reaches the broker after the case's 400 ms keeping, and the case leaves it a margin of about 200 ms: with the `held` sent at 450 ms, unmutated main fails them, and the row before them ("a closed socket's grants stay counted"). Twelve later runs three at a time, nine of main and three of the branch under this mutant, did not repeat it. The six of them that timed it sent each `held` 201 to 202 ms after the close.

**Tidied while the files were open.** After the three passes, a tidy read: two comments of the suite rewrapped within its 120 columns, one naming what the 4 s is; in this record, which case "the case" is, a new row in [10] rather than a new case, a verb for the run that went alone, and the keeping's margin said as a margin.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | The case held one thing no other case did: a silent socket ended on the registry's idle_s. F11 missed it only because Bun's idle timeout, set from the same idle_s, ended the child; F11 with that timeout off failed its row alone on main and nothing on the branch | mutant | a raw silent socket in [10]'s 12 s case, which that double mutant fails alone; the record says why |
| 1 | [5]'s new header gave [10] a silent socket it did not test: its cases are a socket not reading and a quiet one answering pings | cold-read | [10]'s new row makes it true; [10]'s header names it |
| 1 | The record's F10 bullet, copied from the second pass, left out [10]'s row that F10 fails | cold-read | the row named |
| 1 | "…the suite's job is not its longest, but ci-parity's database-free lane is" read as the lane being the longest | cold-read | the Changelog says neither run ends sooner |
| 1 | The Mac times were taken with suites running side by side, unsaid | cold-read | said in Held |
| 1 | The record said [10]'s new row changed no row F8, F1 and F10 fail, from runs made before it; rerun, F8 and F1 each fail it too, and F1 [10]'s "and its done still lands" | run-it | Held gives the rerun's rows |
| 2 | The record said that under F1 the silent socket's ask takes the slot; no grant goes to a socket silent half its idle_s, so the ask stays waiting and the pool stays | cold-read, run-it | Held says why the row fails |
| 2 | The new row's failure detail was the pool alone: F8 (never closed) and F1 (closed, ask kept) printed the same, and a lost ask looked like a pass | run-it | the detail names `queued`, `closed` and the pool |
| 2 | The new row read the pool at the 12 s instant, about 3 s after the end it waits for; a host stalled that long would fail it | run-it | waits up to 4 s more for the end, no time on a pass; still fails an end at 32 s |
| 2 | The `IDLE_MS` comment said the cases that wait on the liveness clock use the test's, not the registry's 8 s | cold-read | it names [10]'s second case |
| 2 | Not taken said `expectS` only sets when a suite may start; it also orders the suites, longest first | cold-read | said |
| 2 | Held's "two or three copies at once" could not be checked from the logs | cold-read | which ran beside which |
| 3 | Held said the runs after the first went three at a time; the double mutant's last run went alone, its three-at-a-time run's log was overwritten, and "the first cut" was never defined | cold-read | Held says which ran beside which, that the log was not kept, and what the first cut is |
| 3 | Whether [13]'s two keeping rows failed for the mutant or for load was unknown | run-it | twelve runs three at a time and a forced late `held`: main's own 200 ms margin against a 400 ms keeping; said in Held |
| 3 | The Changelog said the 9 s was spent on what other cases hold, then that the case held one thing alone; the 9 s was the wait for that thing | cold-read | the wait named as the registry's idle_s |
| 3 | "row" named both a `withBroker` block and one assertion, and the registry's idle_s was also "the registry's clock" | cold-read | "case" and "row" defined and kept apart; "idle_s" throughout |
| 3 | "answers pings for 12 s past an idle_s of 8" read as 20 s, and "after the 12 s" as "not before 12 s" | cold-read | reworded |
| 3 | F8's explanation was hedged, though `broker.ts` records that Bun resets a socket's idle clock at each send | cold-read | stated, with where it is recorded |
| 3 | Not taken called a figure too high safe; it also raises the suite's floor, so test-broker may be left unstarted late in a lane where it would fit | cold-read | said |
| tidy | The removed row also held that a silent socket is not ended before half the registry's idle_s (`took >= 4000`); F250 failed it alone on main and nothing on the branch | cold-read, mutant | [10]'s new row checks the socket still open 4 s after its ask; F250 fails it alone |
| tidy | Held compared main's 79.9 s, run two at a time, with the branch's time run three at a time, unsaid | cold-read | main's nine runs three at a time (80.1 to 80.9 s) beside it, and the load of each |
| tidy | "By 16 s" counted from the end of a wait of up to 2 s for the ask, so up to 18 s after the socket's last frame | cold-read | the 4 s, 12 s and 16 s counted from the ask |

**Not taken.** `scripts/agent-runner/suites.ts` still expects test-broker to take 81 s. That figure is a measured worst case with three lanes going. It sets the order the suites start in, longest first, and a suite's floor, the time it needs left to be started at all. A figure too high errs one way only: test-broker starts ahead of test-mcp (80 s) rather than after it, and may be left unstarted in a lane's last 86 s where its own time would fit; it is never stopped part way. It is left for the next measurement.
