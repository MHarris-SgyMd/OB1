# 577. bench-brains.ts's summary sees a restart the tallies hide, board-sync's calls, and the extraction rows that failed or were never pooled, before the two remaining two-brain arms are run (SMD-4382)

**What changed.** `db/bench-brains.ts` and its section of `db/README.md`. No brain's code.

- **A restart.** A sample already kept the coordinator's children and the time of its stamp; a child marked `running` for `for_s` seconds began that long before the stamp (`beginsOf`). A pair of stamps in which a tally falls is a restart, as before. A beginning that lies between a fall's stamps is that fall's restart and counts once. A beginning with no fall is a restart at the pair of stamps it lies between: the one the tallies cannot show (`restartsOf`). Restarts are read over every stamp of the arm, then each window counts its own pairs.
- **The pair across the split** is a row of its own, `between`: it was in neither window, so its calls and a restart in it were nowhere in the table.
- **Board-sync.** Rows under each brain's, from board-sync's own stamps and its own mark, where it stamped tallies. They name no brain and say `its board-sync`. This is the ticket's "decide which": rows of their own, not a sum, because the two processes stamp at other times. Board-sync stamps at least as each pass starts and ends, a pass every five minutes unless set.
- **Marks that were not `running`.** A line under a brain's rows says in how many of the samples that kept a dated mark the coordinator's mark for a pass said another state; or that no sample kept one.
- **The extraction line.** `sample` keeps every pool's pending, claimed, failed and unpooled counts, whether the key is the brain's own (`poolsOf`), and the thoughts the brain holds. The line reads the brain's own key alone (`extractionLine`): rows pending or claimed, thoughts with no row under the key, rows failed, each first to last. It ends `ran dry`, `never dry at the end` (with the time the pool was first seen empty, where a sample saw it so) or `nothing to do throughout`; or it ends by saying that more rows had failed under the key than it held failed at the arm's first sample, or that the last sample had no row under the key. An older key's rows are said apart, and a key that changed in the arm is said. A brain with no row under its key is said to be unread, with the thoughts it holds.
- **The live files.** A live row ends with its file's place among the `--live` flags. Each file has a line: its name, when its calls began, and how many began in a sampled arm's window after the split.
- **Smaller.** A sample keeps the start of its run of `sample`, and two runs of one arm name in one file are a table each. Samples are read in the order of their times. `--ollama` is read as a url: `/api/ps` goes after its path and a query stays behind it; what is no http or https url is refused before a round. `--brains` may not name a brain `(ollama)`. An answer whose result is no object, or whose reading threw, is called "an answer of a shape the harness does not read" (`readOf`). Ollama's answer with no list of models is a failed read, not a server with none loaded. A sample whose pools are not pools is refused by its line.

**Why.** Each gap was recorded as not taken in SMD-3379 PR 3b-3b's record. A restart whose first stamp passes the old one's on every tally undercounts a window in silence. Board-sync's calls hold the same slots and were in no figure. "Ran dry" could not tell extracted from failed, and an older key's rows made "never dry" permanent. A sample taken without the new fields cannot be read again with them, so this lands before arms B and A.

**Held.** `bun db/bench-brains.ts --self-check`, which CI runs: 193 rows, 122 before, its floor at 180.

- A fixture with a restart the tallies cannot show counts one restart and 30 calls (16 by the tallies alone); the same samples without the stamp's time read as before. One with that restart in the pair across the split says it on the row between.
- A fixture with a board-sync heartbeat prints its 1,000 and 1,500 calls apart from the sleep's 9 and 20; one whose board-sync began again reads that from board-sync's own mark.
- A fixture whose pool emptied while 12 rows failed says so and does not print "ran dry"; so do rows that failed after it emptied, between two samples, or under a key that had no row at the arm's first sample.
- 211 mutants of the new decisions, run in a copy of `db/` outside the worktree: 209 killed. The two left print the same on anything `sample` writes: `stampsOf`'s sort, now that samples are read in time order, and a second turn of `beginsOf`'s last loop, which the rule before it takes first. The readers' own mutants on inputs `sample` does not write (an infinite count, a heartbeat with no time) are not in the set.

**Measured after.**

- **The evidence of 2026-11-16** (kept on the maintainer's machine). All 30 of the brains' before and after rows are byte for byte as the harness before this change printed them: arm C3's canary reads 94 calls, 1,473 s over 679 s, 2.17 in flight, extraction 51 calls and 1,322 s (1.95). What differs:
  - added: 4 rows `between`, 8 board-sync lines (all of 0 calls or fewer than two stamps: board-sync called no model in those arms), 13 lines saying no sample kept a dated mark (those samples kept no stamp time, 0 of 884, so their restarts are read by the tallies, as before), and 6 lines for the live files;
  - changed in form: each table's heading, the legend, and the live table's heading and rows, which gain the file's place.
  - The live files' lines show what nothing did before: arm C3's two files began 1 of their 60 calls inside its window after the split, arm B-spoiled's 18, and the first arm's none.
- **Two real restarts,** on a scratch brain of the measurement's own (sleep its one pass, this Mac's Ollama, torn down after):
  - Its coordinator restarted between a load of 3 notes and one of 8. Seven marks of the new sleep put its beginning within 12 ms of each other. The summary: one restart, 31 calls. Counted by hand from the stamps: 9 by the old process after its first stamp, 22 by the new. Split at 3 minutes, the rows read 12, 6 and 13: the 6 calls and 113 of the 247 call seconds are in the pair across the split, which no row showed before pass 3.
  - Its sleep killed and run again by the coordinator a minute later: one restart, the new process's 3 calls. A mark written 5.5 s into that run read `for_s` 5, which puts the beginning 0.48 s late: the rounding the rule allows for.
  - The new sleep's first tallies were stamped 0.89 s and 1.3 s after the beginning read.
- **What the first of the two real restarts found.** The first rule gave each stamp to the run that began a second or more before it. The restarted sleep's first stamp, 0.88 s after its first mark, went to the old run, and one restart was counted twice: 34 calls for 31.
- **A reader's simulator** (40,000 seeded arms: restarts at once, after a minute, of the whole coordinator, in crash loops, across failed samples, marks written up to 9 s late).
  - Against the truth it keeps, the first commit's reading differed in 1,040 of 66,349 window rows, and in 332 of 66,162 where no tallies are stamped in a process's first 0.65 s.
  - With pass 1's rule, and the simulator's one line that reads a window changed to read it as the summary does: 511 and 275, each by 6 calls at most. Passes 2 and 3 leave both counts, having changed only how marks later than the simulator's are read.
  - By a second reader's classifier, 497 and 258 of those are cases the README stated after pass 1. The other 14 and 17 are two it had not: a beginning read late with no fall beside it (11 and 11), and a beginning taken for another run's fall (3 and 6). Both are under "Not taken" now.
- **An enumeration** by a second reader: 217,222,284 small worlds on a grid set to straddle each allowance, every stamp-to-stamp window of each, run on pass 1's code and again on pass 2's and pass 3's.
  - In no run does a newer process's beginning land among an older process's stamps, which is what would count an old process's whole tally as an increase. On pass 1's code the reader's own trace of the rule agrees with the harness in every world. On the later code the trace is still of pass 1's rule, so the count of none there is that trace's, not one made from the harness's own reading.
  - A restart counted in error counts a stamp of the running process no older than 0.9 s where every mark landed within 5 ms, 1.5 s with a mark up to 3 s late, 10.5 s at 12 s late and 16 s at 20 s late, on all three runs. A restart missed loses the old process's last sampled tallies, a stamp up to 61 s old on that grid.
  - Passes 2 and 3 read the same as pass 1 wherever every mark was written within twelve seconds; where one was twenty seconds late, 357,362 fewer pairs are counted as a restart in error and 219,294 fewer restarts are missed.
  - Five properties of the two functions held on every case tried. A sixth, that a beginning listed twice changes nothing, does not hold of `restartsOf`; `beginsOf` returns none twice.
- **A rule measured and not kept** in pass 3: every pair of beginnings within fifteen seconds read as one run, which makes "runs are more than fifteen seconds apart" exact. The simulator read 513 and 278 rows wrongly for 511 and 275, with 37 of the 39 readings it changed farther from the truth and none nearer; the enumeration counted 55,621 fewer restarts in error and 136,969 more missed.
- **Read-only on the live brains:** a two-minute run of `sample` on the canary and stable, six rounds: pools, both marks and board-sync's tallies read. A one-minute run at pass 3: each brain's thoughts read as a number (4,146 and 4,455). The model server sampled alone through a url with a query answered 3 of 3 rounds.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| build | A stamp within a second of a run's beginning was given to the old run, so one restart counted twice | run-it | `4938dff88` |
| build | Five mutants of four decisions survived: a key the brain says nothing of, an older key's last count, a first sample with no pool, the count of an arm's runs | mutant | `4938dff88` |
| 1 | A window read alone lost the fall before its first stamp, and counted a restart no pair of its stamps spans | cold read | `361f8d815` |
| 1 | A mark written more than a second late put its fall out of reach, and the restart counted twice | run-it | `361f8d815` |
| 1 | A fall given to one beginning alone miscounted two runs between its stamps (found rerunning the simulator on the first fix) | run-it | `361f8d815` |
| 1 | A mark landing more than fifteen seconds late read as a run of its own, where the run had been seen running since | cold read | `361f8d815` |
| 1 | A run no sample saw running has no mark; the summary says where a mark was not `running` | run-it | `361f8d815` |
| 1 | Rows that failed after the pool emptied, or between samples, still read "ran dry"; a changed key read as rows failed | cold read | `361f8d815` |
| 1 | A result that is no object read as an empty answer; one sample with no pools switched the whole arm's reading | cold read | `361f8d815` |
| 1 | "Not yet pooled" does not count notes loaded on a brain whose extraction never ran: a capture is pooled as it lands once the key is recorded. The thoughts the brain holds are kept and said instead | cold read | `361f8d815` |
| 1 | Sentences the code contradicts: board-sync "stamps every five minutes", "a sleep stamps its first tallies within a second", and "a small tally fell" at the real restarts, where every pass's calls fell | cold read | `361f8d815` |
| 1 | 55 of a reader's 159 mutants survived the self-check, 39 of them changing some output | mutant | `361f8d815` |
| 2 | A mark more than fifteen seconds late on a young run made a run of its own for good: the truer marks after it were passed over as an older run's | cold read | `1f4059368` |
| 2 | Rows that failed before the first sample with a row still read "ran dry"; so did a pool no sample saw with work | cold read | `1f4059368` |
| 2 | The marks line counted marks no stamp time dates, and its silence read as "every mark was running" on a brain with none | cold read | `1f4059368` |
| 2 | The record said every row the simulator still misreads is one of four stated cases: 31 are two cases it had not stated | cold read | `1f4059368` |
| 2 | 18 of the enumerating reader's 208 mutants survived on input the pipeline can write, and the cold reader's on a fall in one tally alone and on `stampsOf` unsorted | mutant | `1f4059368` |
| 3 | Nothing said whether a `--live` file's calls fell in a window: on the evidence of 2026-11-16 one arm's two files began 59 of 60 calls after its last sample | walkthrough | `1f09668cc` |
| 3 | A restart in the pair of stamps across the split was nowhere in the table, nor were that pair's calls | walkthrough | `1f09668cc` |
| 3 | Pass 2's count of rows failed took "no row under the key at the first sample" for "none failed under the key it ended on": rows failed under a key the arm came back to read as failed in it, and rows that failed under a new key before its first sample did not | cold read | `1f09668cc` |
| 3 | An arm that ended on a key with no row read "ran dry"; a pool that emptied and then held a probe's row read "never dry at the end" with no time; samples out of time order were read in the file's | cold read | `1f09668cc` |
| 3 | A late mark's run, moved back by truer marks less than fifteen seconds earlier, stood as one beginning read twice | cold read | `1f09668cc` |
| 3 | The record's and the README's sentences on the size of a miscount, on when a late mark's run is dropped, and on what the mutant sets held said more than the code or the kept files show | cold read | `1f09668cc` |
| 3 | 10 of the readers' mutants on pass 2's lines survived on input the pipeline can write: the drop's bounds, the marks line's two stamps | mutant | `1f09668cc` |

**Tidied while the files were open.** A tidy read by two readers after the three passes, and nothing but tidying: comments that told a fix's history cut to what the code needs, five locals renamed, self-check rows moved beside the rows on their subject, sentences split and referents said in the README's section and in this record. Every summary of the kept files prints byte for byte as before it, the self-check prints the same 193 rows (12 at another place), and each of the 211 mutants ends as it did.

**Not taken.**

- **A run no sample saw running** has no mark: one that lived wholly between two samples is read by its tallies. The summary says where a mark was not `running`; it cannot say what was missed. Where some samples kept no dated mark and the rest said `running`, it says nothing.
- **A stamp half a second or less after a beginning** is taken for the old process's last, unless the tallies fall into it. Where it was the new one's first, the next pair reads as a restart, and that stamp's tallies less the old process's last are counted beyond the truth.
- **A beginning read late with no fall beside it,** after its own process's first stamp, counts a restart a pair late, or one that never was, or none where no stamp follows the time read.
- **A beginning taken for another run's fall:** one read early, at or before the old process's last stamp where that stamp ends a fall, or one read up to ten seconds after a fall's later stamp. Its own restart, one the tallies hide, is not counted. A beginning read late beside a fall another beginning lies in counts as a restart of its own instead.
- **A run whose first mark reads within fifteen seconds of the run before** is read as that run.
- **A mark more than fifteen seconds late** on a run last seen running more than fifteen seconds before the time it reads is a run of its own until a mark near enough the truth is sampled.
- **A brain with no coordinator** is read by its tallies alone.
- **A restart the tallies cannot show was not produced on a real brain.** At both real restarts every pass's calls fell (15 to 3, and 22 to 3). The fixtures, the simulator and the enumeration hold the case.
- **From the walkthrough, left:** the count of restarts is not said as "at least"; one `--split` is applied to every arm of a file; older samples, which name no run, read two runs of one arm name as one; `1 time(s)` and the like; a refusal names a brain as typed; `cli.ts` checks a flag's value after the brains file.
- **`bench-live.ts`'s own reading still throws on an answer with a null result or a content that is no list.** This harness catches the throw; that one's callers are outside this ticket.
- **The api's vector mender and detached jobs** stamp no tallies, so there is nothing to read.
- **Wiring no self-check row reaches.** A reader's five mutants there survived: `main`'s refusal of an `--ollama` that is no url (run by hand: exit 2, nothing written), the run's start `sample` stamps, the file names `summary` passes, `sample`'s failed read of a model list, and `tool`'s use of `readOf`.
