# 608. ci-parity's database-free rows shared between two workers — that lane ends inside the longest test-live shard, a run ~725 → ~513 s (SMD-4440)

**What changed.**
- **Workers, not a split.** The database-free lane ran its 94 rows one after another, and its rows summed to 718–726 s in this ticket's two runs with one worker, against 502–534 s for the longest test-live shard. So it set the run's length. SMD-3715 had fixed this once with a split: it took test-schema out, and the rest grew back past every shard (476 s when this ticket was filed, 763 s by 2026-12-01). A fixed split drifts as rows grow.
  - Now `FREE_WORKERS` background subshells each walk `free_rows`' whole list.
  - Each row runs in the first worker to reach it. `claimed` makes the row's directory under the lanes' `free-claims/`, and only one `mkdir` succeeds.
  - A worker that is free sooner takes the next row, so the lane stays balanced as row times change. In the runs below the workers ended within 2 s of each other, bar one run at 3 s.
- **Slowest first.** The rows are ordered by their median times in nine runs before this change: test-broker (103 s), test-slot-relay (91), test-session-capture (80), test-server (60) and down. The long rows start at once, and the short ones fill the workers' ends. The comment says a new slow row goes near the top.
- **Every row run once.** Each worker writes how many rows it reached by their claims and how many it took. `free_count` holds those to `FREE_ROWS`, the number of row lines in `free_rows`, counted as check 35 reads a row: any indent, assignments before the verb (each value bare or quoted whole), then `run`, `nodb` or `typecheck`. That number is read at the start, beside `LIVE_SHARDS`, so an edit of the file during a run cannot fail it. It fails the run, under a heading of its own after the workers' blocks, when:
  - a worker left no count (cut short, its claims' directory gone, or its file not written);
  - a worker reached other than the list's rows: fewer when a row ran without its claim (every worker then runs it), more when a row went uncounted;
  - with every worker's own count holding, the rows taken sum to other than the list (a claim let two workers run one row, or none).
- **Two workers.** `OB1_PARITY_FREE_WORKERS` sets 1 (the lane as before) to 9; anything else is refused at the start. The default of two is measured (below). A third ended each worker at about 260 s, but slowed the pair lane past the longest shard in all three runs, so the run ended no sooner. Each worker more is more load on every lane's timing rows.
- **The typechecks** are rows like any other, so the workers share them too.
- **The workers' own variables.** `CLAIMS`, `WALKED` and `RAN` are unset at the start, as `OB1_LIVE_SHARD` already was. An exported `CLAIMS` would have sent the database lane's first row into `claimed`, where the unset `WALKED` ends bash 3.2's script with exit 0 and nothing reported, the lanes already started running on unseen.
- **After a HUP to the script alone,** the exit renames the claims' directory away before it removes the lanes' directory. A worker that then finds no directory to claim in stops at once, writing nothing, so the database-free workers start no row after the one in hand, where the other lanes run on unreported. An `rm -rf` alone could empty the directory while a worker claimed in it again, and that worker ran on. A worker that claimed an instant before the rename can still write its row's `.now` file under the rm, so a failed rm is tried once more a second on, as drop_lanes' comment says.
- **A worker that took no row** says so under its heading, by its own count: "no row: the other workers took them all". A worker cut short has no count, and `free_count` says so instead.
- **Docs.** ci-parity's header, its lane comments and the pair lane's note, which now says that lane is the nearest to setting a run's length (SMD-4717). MAINTAINING.md's "Checking CI" names the workers and the setting.

**Held.**
- **Full runs,** on the maintainer's Mac (18 cores), on 2026-12-01, every row passing in all ten. Each started only once no other session's ci-parity was running. A sampler recorded the load every 30 s, and any other session's run that started meanwhile (\*).

  | Workers | Runs | Run | Longest worker | Longest test-live shard | Pair lane |
  |---|---|---|---|---|---|
  | 1 (as before) | 2 | 721, 728 s | 718, 726 s | 502, 534 s | 440, 526 s |
  | 2 (the default) | 5 | 513, 533\*, 506, 526, 506\* s | 367, 374, 350, 378, 372 s | 507, 519, 501, 512, 501 s | 477, 471, 418, 481, 476 s |
  | 3 | 3 | 583, 664, 526 s | 260, 293, 249 s | 524, 529, 506 s | 569, 650, 513 s |

  - With two workers the sweep shard set the run's length in all five runs: median 513 s, against 721–728 s with one.
  - The 1-minute load's median was 10–15 in each run, from other work on the Mac.
  - In the two starred runs, another session's ci-parity ran beside about half of run 7 and most of run 10.
- **A harness** (`~/.cache/smd4440/harness.py`) runs the script's own lane code against fake rows. It keeps `free_rows`' head and tail, gives it twelve bun scripts that sleep 0.1–3 s and a typecheck through a stub `bunx`, stubs `with-postgres.sh`, and runs `main()`.
  - Three workers ran the 16 s of rows in 6.3 s, one worker in 16.6 s; each row ran once.
  - A planted failing row failed the run, named in its worker's block, with its excerpt and output file.
  - A Ctrl-C 2.5 s and 4 s in exited 130 in 2.7 and 4.2 s, with no process of the run left 3 s on. The script on main did the same at 2.5 and 8 s.
- **Twelve mutants,** each run through the harness. A mutant counts as killed only when the run itself exits non-zero.
  - Nine single mutants were killed:
    - a claim never refused (39 rows run of 13);
    - a taken row not counted;
    - no claim at all;
    - no count written;
    - only the first worker started;
    - a worker's verdict dropped;
    - suite with no claim;
    - typecheck with no claim;
    - the rows counted in the wrong function.
  - Three pairs test guards that matter only beside another fault:
    - Dropping `free_count`, or its sum's comparison, beside "a claim never refused" let that fault through (exit 0, rows run three times), where alone it fails the run. So those guards are what catch it.
    - Dropping the reached-rows comparison beside "suite with no claim" was still killed, by the sum (1 row taken of 13).
- **Found by the mutants:** the first count compared the rows taken only with the rows reached. A row that skipped its claim ran in every worker while the count read 0 of 0. The count of `free_rows`' own lines closes that.
- **Check 35** passes. It reads `nodb` and `typecheck` lines anywhere in the file, so it needed no change.
- **shellcheck** (koalaman/shellcheck:stable) gives one info-level note more than main's six: the workers' `set -- $FREE_PIDS`, copied from the `LIVE_PIDS` loop's own (SC2086). The tidy quoted both loops' pid patterns, so the SC2295 main gave on its `LIVE_PIDS` loop is gone.

**Not held.**
- **The added load.** The rows summed to 699–754 s with two workers and 746–874 s with three, against 718–726 s with one: rows side by side run slower. SMD-4712 serialises whole runs across sessions, and SMD-4715 shortens the fixed sleeps that make up much of this lane.
- **The pair lane** is now the nearest to setting a run's length (SMD-4717). A full run at review pass 2's head (11614a4bd), with the third pass's reviewers' harness runs beside it (load median 16.5, max 39), passed every row in 731 s: both workers ended at 384–386 s, and the pair lane, 715 s, set the run's length.
- **A full run during review pass 2** (at 66fdc3035) failed two rows. Another session's ci-parity and both reviewers' harness runs were beside it (load median 17.6, max 30).
  - test-live's rest shard was stopped at its 600 s limit in [48], with 1,379 assertions passed and none failed.
  - github-check's self-check failed its `include.path` case. That case points at a fixed `/tmp/x`, and the Mac's `/tmp/x` is a stray file git can't parse. The row fails alone, as it would on main (SMD-4750).
  - Neither failure is a clash between free rows.

**Tidied while the files were open.** The script's new comments made plain where they named "this ticket", "the shared lane" or a garbled race; its new redirects written as the rest of the file writes them; both pid loops' patterns quoted (SC2295). The record's numbers re-read against the logs, its stale review-table fix text and its "fewer rows" brought to the code.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | An exported `CLAIMS` sent the database lane's first row into `claimed`, where bash 3.2 ended the script on the unset `WALKED` with exit 0 and nothing reported: a false green. An exported `WALKED` or `RAN` put a prefix on every free row's name | run-it | `CLAIMS`, `WALKED` and `RAN` unset at the start; both cases run normally after |
| 1 | `free_count` counted the rows from the file at the run's end, so an edit or checkout during a run failed a healthy one ("reached 13 of its 14 rows", shown by renaming a copy over the running script) | cold read | `FREE_ROWS` read at the start; the same swap passes |
| 1 | A worker's missing count file printed bash's "No such file" on stderr beside the run's own ✗ lines: `<` was opened before `2>` | run-it | `2> /dev/null` first |
| 1 | After a HUP to the script alone, main()'s comment said every lane runs on; the database-free workers start no further row once the exit removes their claims' directory | cold read, run-it | the comment says so |
| 1 | "Past that shard in two runs of three" with three workers: it was all three (569/524, 650/529, 513/506 s) | cold read | corrected here and in the pair lane's comment |
| 1 | The header named two lanes without the setting that makes them 1 to 9 | cold read | it names the setting |
| 2 | `FREE_ROWS` counted only rows written `  nodb` or `  typecheck`, where check 35 reads any indent and assignments before the verb: such a row, valid to check 35, failed every run ("reached 6 of its 4 rows") | cold read, run-it | counted as check 35's `PARITY_VERB_LINE` reads a row; both shapes pass |
| 2 | After a HUP to the script alone, the exit's `rm -rf` could empty the claims' directory while a worker claimed in it again: with nine workers and 400 instant rows, five runs of six started 216–260 rows after the HUP and ran 4–10 rows twice (the sixth, 4 rows after it) | run-it | the claims' directory renamed away first: no row after the HUP and none twice, in six runs of six |
| 2 | Once a worker's own count failed, the total line still printed a false sum ("ran 0 rows between them"), and a count file that couldn't be written read as "ended without its count" | run-it | the total only when every worker's count held; "left no count of its rows: cut short, … or its file not written" |
| 2 | `free_count`'s ✗ lines printed straight under the last worker's rows, as if they were its own | run-it | under a heading of their own |
| 2 | A worker that took no row printed a bare heading | run-it | it says the other workers took them all |
| 2 | The record put the runs' median load at 9.9–15 (it was 10.05–14.86), and called the pass-1 false green "nothing run" though the lanes had started | cold read | 10–15; "nothing reported" |
| 2 | ROW_LIMIT's comment gave the sweep shard at ~380 s, "over half as long again" under the limit; it took 501–534 s | cold read | the comment gives the range and SMD-4472 |
| 3 | `FREE_ROWS` still left out a row whose assignment value is quoted with a space (`X="a b" nodb …`), which check 35 reads: a false "reached 6 of the lane's 4 rows" | cold read, run-it | quoted values counted as `PARITY_VERB_LINE` reads them; such rows pass |
| 3 | After a HUP to the script alone, with the claims' directory renamed away, every worker ran to the end of its list and wrote its `.now` and count files under the exit's `rm -rf`: "Directory not empty", and the lanes' directory left in TMPDIR in two runs of three (nine workers, 150 instant rows) | run-it | a worker that finds no claims' directory stops at once; one file was still left by a worker mid-claim, so a failed rm is tried again a second on: nothing left, no complaint, in five runs of five |
| 3 | The "took them all" note tested for an empty output file, not for no row taken: a worker killed in its first row, or a lanes' directory removed mid-run, printed it beside free_count's "left no count" | run-it | the note reads the worker's own count; neither case prints it, nine workers with one row still print it eight times |
| 3 | ROW_LIMIT's comment credited the sweep shard with 501–556 s; 556 s was the rest shard's, in the review-pass-2 head's run | walkthrough | "the longest test-live shard, 501–556 s" |

**Verify.**
- [x] Five ci-parity runs on the maintainer's Mac: the database-free lane's rows, each worker's, sum to no more than the longest test-live shard's row. Two workers took 350–378 s against 501–519 s.
- [x] Every row still runs: check 35 passes, and `free_count` fails a run in which a row did not run exactly once.
