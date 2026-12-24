# 661. test-server's [13d] on a 2 s health deadline for its busy child, waiting for its tool calls' ends — not the server's 2.5 s deadline and fixed sleeps of 1.5 s and 0.9 s (SMD-4715)

PR 5 of SMD-4715, its last. PR 1 did test-broker's [13] and [15], PR 2 test-slot-relay's [12], PR 3 test-thoughts' [16], PR 4 test-mcp's [8h]; this one test-server's [13d].

**What changed.**
- **Where the time went.** Each block of [13d] was timed on main f73ae475: 17.2 s in all (by `suite-sections`, at a load of 20).
  - Eight child servers, seven started together and the eighth once the REST core it calls has said its port, stopped by real signals: 8.5 s, 0.4 s of it their start.
    - The busy child: a keyed /health in flight at its SIGTERM, against a database that never replies, answered at the server's health deadline, 2.5 s (`HEALTH_DEADLINE_MS`), then its pool's close bound of a second: 3.5 s.
    - The second-signal cut, the grace cut (at a grace of 3), a mirror whose client left, and the tool call past its client, in the calling child: 3.6 s. The tool call's answer waited 1.5 s from its embedding's arrival (`SLOW_CALL_MS`) as well as 0.5 s past the signal.
    - The idle child, its pool's close bound of a second: 1.0 s.
  - The in-process rows against the stop itself (`drainOnSignal` with its bounds given): 7.5 s, their bounds already a test's length (100–600 ms) against the stop's own margins.
  - The count row, the server's own count of a tool call past its client: 1.2 s, a sleep of 0.9 s past a 0.7 s embedding.
- **A test preload, `server-portable/test-short-deadline.ts`,** loads `deadlines.ts` with the value in `HEALTH_DEADLINE_MS = 2_500` replaced by `OB1_TEST_HEALTH_DEADLINE_MS`, for the busy child, the one child the suite starts with it. It throws, and the child does not start, if the line is not there or the value is not a whole number of milliseconds. As with PR 4's `mcp-server/test-listen-on.ts`, its `test-` name keeps it out of the image, and `check-consistency.ts` names it among the suites not run. The server reads no such variable.
- **The busy child** runs its health deadline at 2 s (`BUSY_DEADLINE_MS`). Like the calling child (below), it is started with OB1_STOP_GRACE set empty, read as the default, so a grace in the suite's own environment does not fail its row (review pass 3). The row's bounds move with the deadline: the answer at it, and now also before the server's own 2.5 s, which a preload not applied fails; the exit within the deadline and 2.5 s more.
  - **Why 2 s, not a second** (review passes 1 and 2). The signal lands at 0.3 s, so the answer comes 1.7 s past it. A stop that waits on nothing closes the pool at its signal, a second's close on this silent database, and exits before that answer, which is cut. A drain held to a second whatever its bound cuts it too, with 0.7 s to spare for a signal handled late. At a second, this PR's first version, both passed the row: the answer came inside the pool's close, and before a second's cut. At 1.5 s, review pass 1's, the second was caught by 0.2 s, and a signal handled 0.2 s late let it pass.
  - **Its exit must come at least 650 ms after the answer.** A stop that drains closes the pool only after the answer, so it exits about a second later. Were the answer to land inside the close of a stop that waits on nothing, the exit would follow it by the close's second less the time from the signal to the answer: 0.3 s at a deadline of a second. 650 ms lies between the two, with the suite's own lag in seeing either end on each side; 900 ms, the first version's bound, left a correct stop 100 ms (review pass 1).
- **The tool call past its client** answers 0.5 s past the signal, no longer also 1.5 s past its embedding's arrival. The signal comes after the arrival, and the answer is held until after the signal either way, so the stop is still seen to wait for it.
  - **Its stop must say it waits up to 8 s,** the default grace's drain (review pass 1). The calling child's work now outlasts its signal by half a second, so an MCP entry that drained a fixed second whatever OB1_STOP_GRACE said passed every row until this check, where main's 1.5 s call failed it. The REST core's malformed-grace row reads its 8 s the same way. The calling child is started with OB1_STOP_GRACE set empty, read as the default, so a grace in the suite's own environment does not fail the row (review pass 2).
  - **Its exit must come within 750 ms of the call's answer** (review pass 2), where a correct stop took 4–89 ms in the review passes' runs, down to a quarter of a CPU. With the exit bounded only below, a count kept a second past its handler's end held the stop that much longer and passed.
- **The count row** waits, to a bound of 3 s, for the count to fall as the handler ends, where it slept 0.9 s; the count must have fallen within 1.3 s of the call's start (review pass 2). It falls at about 0.7–0.8 s (707–813 ms in review pass 3's runs), and main's sleeps already required it by about 1.2 s.
- **Not changed.**
  - The sleeps of 200–300 ms before a child's signal, which let a request reach it first (no event says it has), and the 200 ms between the second-signal cut's two signals.
  - The idle child's and the busy child's pool close bound of a second, and the grace of 3 the grace cut reads (a drain of a second): the server's own bounds, which those rows hold.
  - The in-process rows: their bounds are already a test's length.

**Held.**
- **Section times,** by `scripts/suite-sections.ts`:

  | | Main f73ae475, 1 run | Branch at review pass 2 (a 2 s deadline), 3 runs | At review pass 1 (1.5 s), 3 runs | Before review pass 1 (1 s), 3 runs |
  |---|---|---|---|---|
  | [13d] | 17.2 s | 15.2 s | 14.7 s | 14.3–14.5 s |
  | Load at the start | 20 | 3.7–4.5 | 2.5–3.7 | 14–19 |

  Every run passed all 1903 rows. On the 12-01 baseline the ticket measured, [13d] was 17.4 s.
  - Review pass 1's run-it reviewer, at the first version: 16 runs of each arm on macOS (half beside 16 busy loops) and in Linux at one and half a CPU. [13d] took 14.2–15.1 s on the branch's macOS runs and 17.1–17.5 s on main's. The branch failed one row in 16 runs, an in-process row this PR leaves as it was; main failed ten in 16, nine in one run where five of its children did not start in time (the busy child's answer and the tool call among the nine).
  - Review pass 3's run-it reviewer, at review pass 2's head: 15 runs a side, on macOS and in Linux at half and a quarter of a CPU. Every run passed on macOS and at half a CPU; at a quarter, the branch passed 2 of 3 and main none. The new bounds' closest values were the busy child's answer at 2095 ms (of 2400), the tool call's exit 89 ms past its answer (of 750) and the count's fall at 813 ms (of 1300).
- **Mutants** (`run5.py`, on a scratch copy of the whole tree, each a whole test-server run):

  | Mutant | Rows it fails on the branch | On main |
  |---|---|---|
  | the drain waits for nothing in flight | 14: the busy child's answer and exit, the two cuts', the tool call's, and the stop's own | 13: the same but the busy child's exit |
  | the drain waits for the requests, not the tool calls | 2: the tool call past its client, and the stop's own | the same |
  | the drain runs to its bound whatever ends | 21 | the same |
  | SIGINT not handled | the SIGINT row (the suite then stops) | the same |
  | a second signal said and not acted on | 11 | the same |
  | a cut exits 0 | 15 | the same |
  | the drain's bound the whole grace | 6, the tool call's 8 s among them | 5 |
  | the call count never rises | 7, the count row among them | the same |
  | the MCP entry drains a fixed second whatever its grace (review pass 1) | the tool call's 8 s | the tool call's, cut at a second |
  | the drain's timer capped at a second, its line saying the bound (review pass 1) | 3: the busy child's answer, exit and line | 4: those and the tool call's |
  | the MCP entry's count lets a call go a second after its handler ends (review pass 2) | 2: the tool call's exit past its answer, and the count row | 1: the count row |
  | the pool's close timed from the signal, its line unchanged (review pass 2) | the busy child's exit | none |
  | the keyed /health's race a literal 2.5 s, not HEALTH_DEADLINE_MS (review pass 2) | the busy child's answer | none |
  | a drain capped at 1.8 s, its line saying the bound (review pass 2) | none (Not held) | 3: the busy child's |
  | the tool calls waited on for a second at most (review pass 2) | none (Not held) | the tool call's |
  | a drain that ends more than 1.5 s past its signal exits 1 (review pass 3) | 2: the busy child's exit and line | the same |
  | the health read's spec in `core/reads.ts` given the tool's deadline, not its own | none (Not held) | none |

  - **The test-only mutant,** the preload loading `deadlines.ts` unchanged, fails the busy child's answer: it comes at 2.5 s, past the server's own deadline less 100 ms. It does not apply to main.
  - The branch's column was run at review pass 2's head (`out-pr5-6`), and review pass 3's mutant at its own head (`out-pr5-7`); main's column in `out-pr5-main-1` to `-4`.

**Not held.**
- **The health read's spec in `core/reads.ts` given the tool's deadline** (15 s) passes every row on both arms. A keyed /health's answer is raced against `HEALTH_DEADLINE_MS` in `rest/app.ts` itself, which that mutant leaves alone, so the busy child's answer still comes at its deadline. The preload's one constant is the one both read.
- **A drain capped anywhere from about 1.75 s past its signal up to its bound,** its line still saying the bound, passes every row here: no child's work runs longer past its signal, the busy child's answer the longest. Main's rows failed such a cap up to 2.2 s. The bound itself, 8 s, is read from the stop's line, not timed.
- **The MCP entry's own drain** is held half a second past its signal, until its tool call's answer, where main's call held it about 1.4 s. An MCP entry that waits on its tool calls for any time between those passes here (review pass 2 ran one at a second, which main fails).
- **Review pass 2's mutant hunt** (28 mutants, both arms) found:
  - two the branch passes and main fails, the two above: a drain capped at 1.3–2 s, and the tool calls waited on for a second;
  - two more that review passes 2 and 3 made the branch fail: a count let go late, and a drain that ends more than 1.5 s past its signal exiting 1, which now fails, the busy child's answer coming 1.7 s past its signal at the 2 s deadline;
  - three that both arms pass: a drain capped at 3 s, the tool calls waited on for 2 s, a real server that stops accepting 300 ms after its signal.
- **The preload slows the busy child's start,** by about a third in a container at a quarter of a CPU (2.97 s against 2.20 s), and 0.14 s against 0.10 s on the Mac, in every pair measured (review pass 3). A child that does not say its port within 20 s fails the row that brings the eight up, and with it the rest of [13d]. At a quarter of a CPU that row failed once in three runs on the branch, the busy child alone not up, and twice in three on main, with five and eight children not up: the flake is main's, and the preload adds to the busy child's share of it.
- **The sleeps before a child's signal** (200–300 ms, four of them) are margins for a request to reach the child, which no event says; on a slow runner the row they serve can find its request not yet in flight. Main has them too.
- **The ticket's Verify,** restated 2026-12-07 (each section's fixed timer waits replaced by test-length clocks or waits for the event; each row failing on its mutant; three green runs inside a full ci-parity), is now this PR's to close: the three runs wait for its merge.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | No child's work outlasted 0.7 s past its signal, so an MCP entry that drained a fixed second whatever its grace, and a drain timer capped at a second, passed every row, where main's 2.2 s answer and 1.5 s call failed them | cold read, mutant | the tool call's stop must say 8 s; the busy child's deadline 1.5 s, its answer 1.2 s past the signal |
| 1 | The busy child's exit's 900 ms past the answer left a correct stop 100 ms, where the mutant it is for sits at 0.3 s | cold read, run-it | 650 ms |
| 1 | The signal had 0.7 s, not 2.2 s, to reach the busy child before its answer | cold read, run-it | 1.2 s, with a 1.5 s deadline (1.7 s since review pass 2) |
| 1 | The record said "the same rows" where one mutant's differed, a 6 ms near-miss a failure, eight children started together where seven were, and every pre-signal sleep a wait for a request where one is between two signals | cold read | corrected |
| 2 | At a 1.5 s deadline the busy child's answer came 0.2 s past a second's cap, so a signal handled 0.2 s late let a capped drain pass every row (run with the signal at 520 ms) | cold read | the deadline 2 s, 0.7 s to spare |
| 2 | The tool call's 8 s check failed falsely with OB1_STOP_GRACE in the suite's own environment, which the calling child inherited | cold read | the child started with it set empty, read as the default |
| 2 | Not held said a drain "cut short by more than 1.2 s" passes, where what passes is one capped from about the busy child's answer's time past its signal up to its bound; the run-it line said none of main's failures was a changed row; four pre-signal sleeps were counted five; review pass 1's commit counted 11 mutants failing of 11 where 10 of 11 do, the health spec's passing | cold read | corrected; the commit is left as it is |
| 2 | An MCP entry whose count let a call go a second after its handler ended passed: the count was waited on to 3 s, and the tool call's exit bounded only below; main's 0.9 s sleep failed it | mutant | the count must fall within 1.3 s of the call's start, and the exit come within 750 ms of the answer |
| 2 | A drain capped at 1.3–2 s, a tool call wait capped at a second: main fails both, the branch passes both | mutant | the cap's floor moved to about 1.75 s by the 2 s deadline; the rest named in Not held |
| 3 | The busy child took OB1_STOP_GRACE from the suite's own environment, as the calling child did before review pass 2 | cold read | its grace pinned as the calling child's is |
| 3 | The record put the drain cap's floor at 1.8 s (a cap of 1.7 s fails the branch, 1.75 s passes), left review pass 2's two bounds out of its What changed, counted "as many" of the hunt's both-arm misses where it listed three, and never named a mutant the hunt found (a late drain exiting 1), which the 2 s deadline catches; review pass 2's commit counted 18 mutants for 17 | cold read | corrected, the mutant run (2 rows, as main) |
| 3 | The preload slows the busy child's start by about a third, so at a quarter of a CPU it alone missed the 20 s start once in three runs, where main's children missed it twice | run-it | named in Not held: the flake is main's, its cause in Bun's plugin load not found |
