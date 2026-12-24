# 556. test-live's rest shard cut in two, and a stopped ci-parity row says how far it got — the rest 562 → 308 s (SMD-4366)

**What changed.**
- **A sixth shard, `claims`.** `db/test-live.ts`'s `SHARDS` lists it with [10], extraction through the claims, which was the rest's, and [38b], which was long's. Brain Checks' db-live matrix has its cell, `db/ci-parity.sh` its lane (`OB1_LIVE_SHARD=claims run db test-live.ts`), and `db/README.md` its line. No section is edited; each runs once, as before.
- **[26] to sleep, at the merge.** SMD-3318 PR 2b had moved [26], lint-sweep's ~72 s with its Tier 3 cases, from the rest to sweep, the rest having no room. With the rest cut, sweep would have been the longest cell, ~435 s of sections on main's runs to 45c6f4d1, so [26] runs in sleep: sleep ~364 s, sweep ~363, the rest ~303.
- **A stopped row says how far it got.** ci-parity's `reached` adds to the verdict of a suite its limit stopped: the last section header it printed, and the assertions it had passed and failed by its rows. A `(doc)` row is not counted, as `createAssert` counts it apart, and every other row is, so two that failed under one label are two. A suite that printed no ✓ row says what failed alone, never "0 passed": test-cli, test-connect, test-slot-relay and others print nothing for an assertion that held. A suite with no header says its counts alone, one with no row its section alone, and one with neither adds nothing.

  ```
  ✗ OB1_LIVE_SHARD=rest db/test-live.ts   exit 124, stopped at its 45 s limit in [16], 453 passed and 0 failed by then · 45 s
  ```
- **The limit stays 600 s.** Its comment says why it is not raised: a shard that nears it is cut or its sections moved.

**Why.** ci-parity stops a row at 600 s and fails the run (SMD-3647). The rest shard ran 515–578 s there on the maintainer's Mac and was stopped in seven runs of twenty, with nothing failed; a stopped row said only that it stopped.
- **On CI the rest was the longest cell too.** Over main's 15 runs to 42ab662a, each cell's live step:

  | Cell | Median | Max |
  |---|---|---|
  | rest | 571 s | 604 s |
  | long | 460 s | 474 s |
  | sweep, since [38p] joined it | 378–382 s | |
  | extract | 340 s | 341 s |
  | sleep | 319 s | 322 s |
- **Two sections were four fifths of it.** By the medians of main's runs 44529853317, 44538524681 and 44557642841, of the rest's 545 s of sections [10] was 238 s and [16] 200 s; the other 67 were 108 s together.
- **Both are mostly real clocks.** Waits of 2 s or more before a row are 211 s of [10] and 161 s of [16], the outage, pause and poll cases. Across the three runners [10] moved 0.4 s and [16] 2.5 s. On the Mac the rest's process and its children used 31 s of CPU in 562 s.
- **The Mac matches CI, section for section:** [10] 238 s and [16] 202 s in a run alone, the shard 562 s. So ten lanes' load, not a slower machine, took it to the limit.

**Held.**
- **Check 35** holds the new row and the new cell to each other: `claims` out of ci-parity's rows fails it, and out of the workflow's matrix fails it (mutants, both run). With `claims` out of both and still in `SHARDS` the checker passes: SMD-4439.
- **No row lost in the move.** The rest's 1,430 assertions are 1,238 now and [10]'s 192; long's 386 are 337 and [38b]'s 49; claims has those 241 and its own [end].
- **`reached`,** sixteen fixtures under macOS's bash 3.2, kept outside the tree as ci-parity has no suite: a stopped suite, one not stopped, failed and `(doc)` rows, a label failed three times, no header, no row, no ✓ row, a bare header, a long name, a raw array that is no header. And the run above, the rest's lane under `OB1_PARITY_ROW_LIMIT=45`.
- **shellcheck** v0.10.0 and stable, each after a positive control: ci-parity.sh's findings are main's six, none added.

**Measured after.** On the maintainer's Mac, each shard alone on a Postgres of its own, two or three side by side:

| Shard | Before | After |
|---|---|---|
| rest | 562 s, 1,430 assertions | 307 and 308 s, 1,238 |
| long | 455 s, 386 | 359 s, 337 |
| claims | | 350 s, 242 |

Ten full `ci-parity` runs back to back at 9ea7a86f, other sessions' suites beside them (1 to 22 of their test Postgres containers up as a run began, the load average 3 to 13): every row of every run passed, none was stopped, and a run took 465–498 s, 469 at the median.

| Shard | Its row, over the ten |
|---|---|
| rest | 301–338 s |
| sleep | 301–315 s |
| long | 358–372 s |
| extract | 327–345 s |
| sweep | 375–387 s |
| claims | 347–362 s |

The longest live row, 387 s, is under two thirds of the limit, where the rest was 86–96% of it. The database-free lane sets a run's length now (SMD-4440). On CI, by the section medians above, the rest ~308 s of sections, claims ~338 and long ~347, against sweep's ~365; a live step is 10–27 s more for the module's load.

On Linux, where no CI cell had run [10] and then [38b] in one process: the claims shard in the bun 1.4.3 image, three pinned CPUs a lane beside a `yes` load and a fresh pgvector each run, passed 242 of 242 in eight runs of eight, 347–363 s.

After main's merge at 45c6f4d1, with [26] in sleep, a full run at a load of 4 to 8 passed every row in 465 s: rest 294 s, sleep 369, long 357, extract 326, sweep 375, claims 350. In the Linux image the merged claims shard passed 242 of 242 in eight runs of eight; the merged sleep shard passed every row in four of four but [37b]'s coordinator row, which asserts "not root" and fails there before the merge too, that harness running as root.

Flakes, each a timing row no line of this change edits:
- The rest's first run alone, with five shard runs going at once: [5e]'s JIT bound, SMD-2246's row. It passed alone straight after.
- Two full runs in a row on the merged tree, at a load of 7 to 18. The first failed [38b]'s three rows in claims, SMD-3792's signature. The second failed [38]'s "a period's end reads consolidation's pool whole" in sleep (SMD-4456) and [10]'s "its own row says it waits mid-pass" in claims (SMD-4457). None came back in the run after or in the Linux runs.
- [38b] failed in that 1 of 17 full runs here. It runs after [10] now, where [9] to [38r] ran before it in long; how often it failed there was never counted, so whether the move changed its rate is not known.

**Tidied while the files were open.** `reached` read the row shape twice, once a mark; one helper, `marked`, reads it. Its comment says why before how. test-live's header, rewrapped where the sixth shard's name ran it long.

**Not taken.**
- **Raising the limit.** It would have passed the rest at 578 s and hidden the next growth, and CI's run would still have waited on a 594 s job.
- **Moving the rest's small sections out.** The 67 are 108 s together; with all of them gone [10] and [16] alone are 438 s, still the longest cell, and a section no shard lists would no longer land in the shortest.
- **[16] in the new cell beside [10].** 438 s, longer than any cell left. The rest keeps [16], and at ~308 s the most room for the sections that land there unlisted.
- **Cutting the timers in [10] and [16].** They are most of the 438 s, and SMD-3734 did the like for long and the rest. A change to what the rows wait for, not to where they run.

**Follow-ups.**
- SMD-4439: nothing holds `SHARDS` to the db-live matrix.
- SMD-4440: ci-parity's database-free lane, 476 s of rows in the run above, sets a run's length now that the rest does not.
