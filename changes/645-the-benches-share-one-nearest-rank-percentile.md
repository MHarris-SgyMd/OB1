# 645. The benches share one nearest-rank percentile, in whole percents, and one copy of each statistics helper — importing the wrong `percentile` no longer clamps silently (SMD-4748)

**What changed.**

- **`db/bench-common.ts`** is new. It holds:
  - `nearestRank(sorted, pct)`, the nearest-rank percentile, for a whole percent from 2 to 100, so the rank is counted in integers, `ceil(pct × n / 100)`. Anything else is refused with a `RangeError`: every fraction, and 1, which bench-load's unit read as p100 (`test-schema.ts` asked `percentile(hundred, 1)` for the maximum) and a percent reads as the 1st percentile. An empty list gives NaN as before.
  - `median`, the upper middle of an even count as every copy took it. It no longer sorts in place, and it refuses an empty list.
  - `fmtMs`, two decimals while a timing reads under 10 ms and one from there up, deciding on the rounded figure and taking a negative one by its size. So 9.996 ms prints "10.0 ms" and -12.34 ms prints "-12.3 ms", where every copy printed "10.00 ms" and "-12.34 ms".
  - `change`, the before-and-after ratio with its ±5% dead band.
  - `describePlan`, the scan node that did a plan's work.
  - `indexScans(sql, index)`, the index's `idx_scan` after flushing the statistics, with the comment that says why both calls are needed.
- **The copies it replaces are gone:**
  - `percentile` from `bench-load.ts`, which took a fraction, and from `bench-live.ts`, which took a percent. Their callers in `bench-load.ts`, `bench-live.ts`, `bench-brains.ts` and `test-schema.ts` call `nearestRank` with a percent.
  - `median`, from bench-hybrid, bench-plan, bench-hnsw and bench-stats, and written inline, sort and middle, in bench-keyword, bench-trgm and three places in bench-querylog.
  - The milliseconds formatter, from bench-keyword, bench-trgm, bench-querylog, bench-hybrid, bench-plan and bench-stats.
  - `change`, from bench-trgm and bench-querylog; `describePlan`, from bench-keyword and bench-trgm; `indexScans`, from bench-keyword and bench-hybrid.
- **One random generator.** bench-keyword and bench-trgm each carried the same linear congruential generator, and bench-brains a copy of `seededRandom`'s mulberry32. All three now call `seededRandom` from `db/test-support.ts`, whose docblock now names them.
- **`test-schema.ts` [73]** keeps its three percentile rows, now in percent, and gains seven: `nearestRank` refuses a fraction, 1, 0, past 100, a part percent and NaN; p2 and p7 of 1 to 100, p100 of 1 to 7 and p50 of 1 to 14 (p2 the lowest percent taken, the others ranks one of two float formulas puts one off); the median's middle, upper middle, numeric order, untouched list and refusal; the formatter's two rules, its 9.996 ms, its one decimal rounded once and its negative figures; `change`'s ratios, dead band just inside and at its exact 5% edges, and n/a; `describePlan` through nested nodes, and by its top node with no scan; and `describePlan` stopping at each of the three scans, so a Bitmap Heap Scan is not named by the Bitmap Index Scan under it, and passing over a child with no node type.

**Why.** The two `percentile` functions had one name, one signature and different units. No caller used the wrong one, but nothing stopped the next import from doing so: p as a fraction read as a percent picks the 1st percentile, the minimum for 101 values or fewer, and the other way round the maximum. The formatter had drifted too, into two rounding rules. The other helpers' copies were alike, but each was one more place to change, and bench-brains reimplemented `seededRandom` by hand.

**What a user sees.** Only someone running the benches sees a difference:
- bench-keyword, bench-trgm and bench-querylog print a timing that reads 10 ms or more with one decimal, "16.4 ms" where they printed "16 ms". bench-hybrid prints an overhead that reads -10 ms or below with one decimal, "+-12.3 ms" where it printed "+-12.34 ms". bench-hybrid, bench-plan and bench-stats print a timing from 9.9951 to 9.9999 ms as "10.0 ms", where they printed "10.00 ms".
- bench-keyword and bench-trgm generate their filler text with `seededRandom`, not their own generator, so a run's corpus is not the one an earlier run made. The planted markers, and so every probe's row count, are as before. A table or index size can move a little: at 10,000 rows bench-trgm's trigram index was 3.0 MB where main's run gave 2.9 MB. The figures `db/README.md` records were measured on the old filler.
- A bench whose median has no samples now stops with "median of no samples", where it printed `undefined` or NaN, or failed on `toFixed`.

**Held.**

- **The ticket's Verify:**
  - `bun bench-live.ts --self-check` and `bun bench-brains.ts --self-check` pass, and print byte for byte what main's print. bench-brains' 2,000 notes for four arms, which `seededRandom` now draws, hash the same as main's.
  - test-schema's bench-load rows pass, and so does `test-bench-reuse.ts`, which runs bench-hnsw.
  - bench-hnsw's section F, the only bench path that prints a p50 and a p99, was run on both trees at 1,000 rows on one and two connections (`OB1_BENCH_LOAD=1,2`). Its tables have the same rows: recall 10.0 of 10, no answer changed, and p50 at or under p99 on every row. The call counts differ with the timings. Two runs never time the same, so "the same p50 and p99" rests on the differential below.
  - bench-keyword, bench-trgm, bench-querylog and bench-stats were run at 1,000 and 10,000 rows on this branch and on main, and bench-hybrid at its default of 10,000, each tree in a throwaway Postgres. With timings masked, their outputs differ only in timings, sizes and the padding a one-decimal timing moves. Row counts, plans and controls are the same. bench-hybrid's lines also differ in the within-or-over verdicts its timings decide, and in how many of 40 thoughts are blocked (15 on main, 25 here). It picks those 40 by their random ids, so that count changes from run to run. bench-plan refuses on both trees before it times anything (below).
  - No `db/bench-*.ts` outside `bench-common.ts` defines `percentile` or `median`.
- **Differential.** Each helper against the copies it replaces:
  - `nearestRank` against main's two `percentile` copies: 1,000,000 cases over random sorted lists of up to 3,000 values, at 50, 90, 95, 99 and 100, the percentiles the benches ask for. None differs. Every n up to a million was also checked at those percentiles: the two old formulas and the integer one agree at each. At a random whole percent from 2 to 100, the old percent copy was a rank off in 287 of 199,936 lists (p7 of 100 values gives the 8th, as `0.07 * 100` is 7.000000000000001).
  - The new median and ratio were compared with the copies they replace over 200,000 random inputs each, and none differs.
  - The formatter was compared with the one-decimal copies (bench-hybrid, bench-plan, bench-stats) the same way, and none differs; against the other three it differs at every value from 9.9951 ms up, as "What a user sees" says. It differs from the one-decimal copies on purpose in two places, which random inputs miss: over every 0.0001 ms from 0 to 200 ms, at the 49 values from 9.9951 to 9.9999 ms, which it prints "10.0 ms"; and from -200 to 0 ms, at every value from -200 to -9.9951 ms, which it prints with one decimal.
- **Mutants:** all 40 are killed.
  - 35 are in `bench-common.ts`:
    - `nearestRank`, 10: its range guard dropped, or letting through a fraction, 1, a part percent, a percent past 100, or NaN with part percents; the float rank put back in either of two forms, `(pct / 100) × n` and `pct × (n / 100)`; the rank one high; no NaN for an empty list.
    - `median`, 4: an empty list not refused; its list sorted in place; sorted as strings; the lower middle.
    - `fmtMs`, 5: no decimal from 10 ms up (the other old rule); 10 ms read as under; the choice made on the raw figure, as the copies made it; the one decimal rounded from the two-decimal figure; a negative figure not taken by its size.
    - `change`, 11: its dead band narrowed, above to 1.04 or 1.045 and below to 0.97 or 0.96, and its lower edge put at 1/1.05; exactly 5% read as no change, either way; and each of its four n/a tests dropped.
    - `describePlan`, 5: no descent; no fallback to the top node; no stop at a scan; Index Scan left out of the scans; a child with no node type ending the descent.
  - 5 are in the callers: bench-load's p50 asked at 99, and its p99 at 50; bench-live's printed p95 at 90; bench-brains' table p50 at 90; and bench-brains' notes drawn from another seed.
  - Section [73]'s rows, run alone, judge the 37 in `bench-common.ts` and bench-load. The two self-checks judge the other three.
- **Typecheck and scanners:** `bunx tsc --noEmit` in `db/`; `test-cli.ts` (572 rows) and `test-connect.ts` (1,026 rows), which scan every `db/` file.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
|---|---|---|---|
| 1 | `describePlan`'s stop at a scan node had no row: a Bitmap Heap Scan over a Bitmap Index Scan would have printed as the index scan, and three mutants survived | mutant | `3ad2f2f30` |
| 1 | `change`'s exact 5% edges had no row: `>=` as `>` survived on either side | mutant | `3ad2f2f30` |
| 2 | The ticket's p50 and p99 Verify item stood as held, but no run printed a p50 or a p99; bench-hnsw's section F was then run on both trees | cold-read | `3ad2f2f30` |
| 2 | `fmtMs` printed 9.996 ms as "10.00 ms", against its own rule; it now decides on the rounded figure | cold-read | `3ad2f2f30` |
| 3 | A second float rank, `pct × (n / 100)`, survived every row; p100 of 1 to 7 gave `undefined` | mutant | `3ad2f2f30` |
| 3 | A part percent such as 64.4 put the rank one off, against the claim that the rank is counted in integers; part percents are refused | run-it | `3ad2f2f30` |
| 3 | 1 was accepted, though bench-load's unit read it as p100 and a percent reads it as p1; it is refused | cold-read | `3ad2f2f30` |
| 3 | A median sorting as strings survived: every row's values had one digit | mutant | `3ad2f2f30` |
| 3 | A dead band narrowed by half a point, or with its lower edge at 1/1.05, survived | mutant | `3ad2f2f30` |
| 3 | A negative figure kept two decimals at any size, "-12.34 ms" beside "12.3 ms"; it is now taken by its size | run-it | `3ad2f2f30` |
| 4 | No row held that the one decimal is rounded from the figure itself: rounding twice gives "10.3 ms" for 10.249 | mutant | `3ad2f2f30` |

**Not taken.**

- **bench-plan fails on main, as it does here,** and this change leaves it as it is. It refuses with "the deployed candidate CTEs differ from 014's": its after arm applies every migration from 019 on, and six later ones redefine the CTEs it compares. SMD-4884 is its ticket.
- **bench-hybrid prints "+-" before an overhead below zero,** "(+-12.3 ms)", as main printed "(+-12.34 ms)". Its percentage lines add the "+" only to a figure that isn't negative, and its millisecond lines don't; that is the caller's text, not the formatter's.
- **`describePlan` follows only the first child that has a node type,** as both copies did: a join whose first input is a sequential scan is named "Seq Scan" whatever its other input does. The benches explain single-table `ILIKE` queries alone, so no printed plan is wrong today.
- **`indexScans` has no row of its own.** It needs a server's statistics, and the benches that call it exercise it.
- **`db/test-live.ts` keeps its own median and p99** in its claim-latency row. It is a suite, not a bench, so it is outside the ticket's `db/bench-*.ts`. Its p99, `sorted[floor(n × 0.99)]`, is one rank above nearest rank only when n × 0.99 is a whole number. Its 626 calls are not such a count, and the row only prints the p99.
- **`seededRandom` stays in `db/test-support.ts`.** SMD-4316 moves it out with the other plan-probe helpers. `bench-brains.ts` now imports that module, beside the db-free `bench-live.ts`, and its self-check still needs no database.
