# 612. ci-parity's pair lane run as CI runs it — test-upgrade beside preflight's first shard, the rest shard on a Postgres of its own; neither lane sets a run's length (SMD-4717)

**What changed.**
- **The pair lane** ran test-upgrade, then test-preflight's first shard, then its rest shard, one after another on one Postgres. They took 418–650 s in SMD-4440's runs, against 501–534 s for the longest test-live shard, so this lane sometimes set the run's length: in all three runs with three database-free workers. CI runs test-upgrade beside the first shard on pair-postgres, each in a database of its own, and the rest shard in a job of its own, preflight-rest (SMD-3691).
- **Now two lanes, as CI's.**
  - `--pair LANES`: `pair_rows` makes `ob1preflight` beside the Postgres's own database, as CI's step makes it (`bun --eval` with `Bun.SQL`, the URL read from the environment). It runs the first shard there in the background (`pair_first`, its files `pair-first.now` and `pair-first.out`) while test-upgrade runs on the database `with-postgres.sh` made. It prints test-upgrade's row, then the first shard's, and fails if either fails. A failed `CREATE DATABASE` is a ✗ row of its own, saying neither row ran, with its excerpt and its output kept as a failing row's are.
  - `--preflight-rest NOWFILE`: `rest_rows` runs the rest shard alone on a Postgres of its own.
  - Either lane runs alone by hand, as when a row of its fails: `db/with-postgres.sh db/ci-parity.sh --pair` (the side row's files then in a directory of its own, removed after) or `--preflight-rest`. The pair lane's heading names `ob1preflight`.
  - The first shard's `DATABASE_URL` is in its own `BASE_ENV`, so its row's name names only its shard, as before.
- **One cluster for the two, not two.** On CI the two suites share pair-postgres: a role and its settings, `pg_locks` and `pg_stat_activity` are the cluster's, and both suites scope them to `current_database()` or name them for the suite. Running them side by side on one cluster here keeps that sharing under test. A Postgres for each row would not.
- **A lane still going** names each row it has in hand: `wait_lane` takes the lane's side rows (`pair-first`) as a fourth argument, and starts a side row's line "beside it:". test-upgrade's `.now` file says its row done once it is, so a first shard running on is not shown as test-upgrade's; such a lane says "its own rows done", not "every row done". The `CREATE DATABASE` is the row in hand while it runs, and its ✗ row gives its seconds.
- **Each lane holds its own rows.** `ran_row` fails a lane whose row just run is not the one it names, as `live_rows` holds its shard's: check 35 reads lines, and a row bash never reaches (dead code, after a return) would pass it and run nothing. `pair_first` fails before its row if its `DATABASE_URL` does not name `ob1preflight`: two suites on one database would otherwise show only as a flake.
- **Docs.** ci-parity's header, the lanes' comment, main()'s lane list, start_lanes' line and the workers' comment. MAINTAINING.md's "Checking CI" says the lanes run as CI's jobs do.

**Held.**
- **Full runs,** on the maintainer's Mac (18 cores), on 2026-12-01, every row passing in all ten. Branch runs (b) at 9fdb5cb21 (run 10 at review pass 1's head, its guards added), alternating with control runs (c) of main's script at fcbe4bcd, from a scratch worktree. Each run started only once no other session's ci-parity was running. A sampler recorded the load every 30 s, and any other session's run that started meanwhile (\*). It lists every ci-parity process whose working directory is not a tree's root, so a run's own subshells show too; the stars and the sample counts below take only other worktrees' processes, and count neither runs.sh's start line nor its exit line (`~/.cache/smd4717/samples.py`).

  | Run | Tree | Run length | test-upgrade beside first shard | Rest shard | Old pair lane | Longest test-live shard | Load median |
  |---|---|---|---|---|---|---|---|
  | 1 | b | 551 s | 234 s (first 160) | 173 s | | 498 s | 9.4 |
  | 2\* | c | 557 s | | | 549 s | 503 s | 13.3 |
  | 3\* | b | 505 s | 184 s (first 157) | 137 s | | 499 s | 7.3 |
  | 4 | c | 504 s | | | 381 s | 498 s | 6.8 |
  | 5 | b | 509 s | 183 s (first 156) | 139 s | | 499 s | 6.8 |
  | 6 | b | 519 s | 175 s (first 110) | 135 s | | 499 s | 6.0 |
  | 7 | b | 532 s | 194 s (first 159) | 144 s | | 520 s | 7.2 |
  | 8\* | b | 573 s | 298 s (first 211) | 221 s | | 530 s | 12.9 |
  | 9 | c | 509 s | | | 410 s | 499 s | 8.0 |
  | 10 | b (1d03b031f) | 512 s | 241 s (first 190) | 166 s | | 502 s | 12.6 |

  - In every branch run, both lanes ended at least 230 s inside the longest test-live shard (the sweep shard), which set the run's length.
  - Runs 1, 5, 6, 7 and 10, with no other session's run beside them, had a median run length of 519 s (runs 1, 3, 5, 6 and 7 too). That is inside the 513–533 s this ticket's Verify quotes, and 6 s above SMD-4440's five-run median of 513 s.
  - In run 2 another session's ci-parity ran beside nearly all of it (18 samples of 19), and the old pair lane, at 549 s, set that run's length. In run 8 another session's run ran beside 4 samples of 19, and both new lanes still ended 230 s or more inside the sweep shard. In run 3 one ran beside 2 samples of 17.
- **A harness** (`~/.cache/smd4717/h/run.sh`) runs the script's `--pair` and `--preflight-rest` under the real `with-postgres.sh`, with fake suites that read `current_database()`.
  - test-upgrade read `ob1test` and the first shard `ob1preflight`, starting within 4 ms of each other.
  - A failing test-upgrade, first shard or rest shard each failed its lane, with its row, excerpt and output file; the other row of the pair still ran and printed.
  - `--preflight-rest` with no `DATABASE_URL` is refused with exit 2, as `--pair` with no lanes' directory was before review pass 2. A `CREATE DATABASE` against a closed port printed its ✗ row and the error.
  - `stop_lanes`' TERM down the pair lane's tree 12 s in ended the lane in 1 s, with both rows stopped and its container gone.
- **Review pass 1's harness** (`~/.cache/smd4717/p1/`, the run-it reviewer's `run.py`) builds a fake tree, runs `main()` with fake rows and the pair and preflight-rest lanes under the real `with-postgres.sh`, signals it, and lists what is left. `checks.sh` there runs that pass's checks, `checks2.sh` review pass 2's.
  - Either side of the pair failing, at once or after the other, or past a 6 s row limit, failed the lane; a `CREATE DATABASE` on a port that never answers was stopped at the row limit.
  - A Ctrl-C to the group with both pair rows in hand exited 130 in 9.6–16.6 s, with every process and container gone; a TERM to the script alone, 5.3 s; a HUP to it alone exited 129 and left the lanes to end and remove their containers, as documented.
  - Mutants killed: test-upgrade's, the first shard's or the rest shard's row made dead code; the first shard's database line dropped; the rest lane dropped from `start_lanes`; the pair's `&` dropped. The guards for the first four came in review pass 1.
- **A real pair lane** at a 25 s row limit stopped both rows at 26 s, each with the section it was in: the two ran side by side.
- **Check 35** passes: the rows' lines are unchanged, and it does not compare database URLs.
- **shellcheck** (koalaman/shellcheck:stable) gives the same notes as main's script.

**Not held.**
- **A shorter quiet run.** In the two control runs with no other session's run beside them, the old pair lane also ended inside the sweep shard (381 and 410 s), and those runs took 504 and 509 s. So this change shortens no run on a quiet Mac. It keeps the pair lane from setting the run's length under load, as it did in run 2.
- **Some mutants live, held by review alone.** Nothing in the repo runs the lanes, so a mutant that dropped `pair_rows`' `|| FAILED=1` would print the first shard's ✗ row and still say every suite passed; one that dropped `REST_PID` from `stop_lanes` would leave the rest lane running after a Ctrl-C until its row ended; one that dropped the `cat` would print no first-shard row. Each is correct in the code.
- **A slower Ctrl-C.** With two containers to remove for these rows where there was one, a Ctrl-C took 6–17 s to the prompt against main's 1.3–6.4 s in the reviewers' harness runs, under heavy podman load, inside `stop_lanes`' 30 s deadline but for one run, where its warning printed.
- **A container left by a Ctrl-C in its removal.** A Ctrl-C landing while a lane's `with-postgres.sh` removes its container stops the `podman rm` and leaves that Postgres running, with nothing said. Main's script does the same (reproduced on it); this change adds one lane that usually ends mid-run, so one more such window. SMD-4774.
- **The added load.** For about 200 s three rows run side by side where one did, beside a Postgres more. Ten runs can't tell a cost of a few seconds from run-to-run spread: the sweep shard took 498–520 s in the five clean branch runs and 498–499 s in the two clean control runs. SMD-4712 serialises whole runs across sessions.

**Tidied while the files were open.** The script's new comments rewrapped to its 80 columns, `pair_rows`' and `wait_lane`'s docs made plain, `ran_row` moved after its last caller, the live lanes' note naming the preflight-rest lane, main()'s "rest shard's [2]" named test-live's, and the lanes' line naming test-preflight's rest shard; this record's terms made one, a stale Held line on `--pair` brought to review pass 2, and its run count (ten).

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | While the first shard ran on after test-upgrade ended, a lane still going showed test-upgrade as the row in hand (`pair.now` was rewritten only after the wait), and the two "no row begun yet" lines read the same | cold read, run-it | test-upgrade's `.now` says its row done once it is; a side row's line says it is beside the first |
| 1 | Dropping `pair_first`'s `DATABASE_URL` line ran both suites on `ob1test` and nothing failed: the checker and every harness run passed, bar a strict fake | run-it | `pair_first` fails before its row unless its URL names `ob1preflight` |
| 1 | A pair or rest row bash never reaches (dead code) passed check 35 and ran nothing, as before this change | cold read | `ran_row` after each row, as `live_rows` holds its shard's; all three dead-row mutants fail |
| 1 | A failed `CREATE DATABASE` printed its whole output at another indent, an empty line when it had none, and kept no output file | cold read, run-it | `excerpt` and `keep_output`, as a failing row |
| 1 | The pair lane's comment and this record gave SMD-4440's ranges as 440–650 and 502–534 s (418–650 and 501–534), and the comment said that lane set a run's length where it did only in some runs | cold read | corrected, naming the runs |
| 1 | The record said the two fakes started within 1 ms (the surviving files show 4 ms), gave the lower median of the load as its median in four runs, and did not say the sampler lists a run's own subshells | cold read | 4 ms; true medians; the sampler's reading said |
| 1 | MAINTAINING.md's changed line was 113 characters wide | cold read | reflowed |
| 2 | Pass 1's reflow of MAINTAINING.md joined two lines into one of 123 characters | cold read | reflowed again; no added line over 80 |
| 2 | The Verify box was ticked against the quoted 513–533 s, where SMD-4440's five-run median is 513 s and run 3 had another run beside it | cold read | a fifth clean run (10); the median's Verify left open, with both figures |
| 2 | While test-upgrade's row was done and the first shard ran on, the lane said "every row done" | cold read, walkthrough | "its own rows done" |
| 2 | While the `CREATE DATABASE` ran or hung, up to the row limit, the lane said "no row begun yet" twice, and its ✗ row gave no seconds | walkthrough | it is the row in hand; its row gives its seconds |
| 2 | Nothing told an operator how to run a failing pair row's lane alone, or that the first shard ran on `ob1preflight`; `--pair` with no directory, which main took, was refused | walkthrough | the pair lane's comment says how; its heading names `ob1preflight`; `--pair` alone runs it in a directory of its own |
| 2 | A Ctrl-C during a lane's container removal leaves the container running, unsaid: main's too, and this change adds one window | walkthrough | SMD-4774 |
| 2 | The header's "on another … on a third" Postgres, the changelog's "ended at" for rows' times, and the sample counts and load medians counting runs.sh's start line | cold read, walkthrough | reworded; recounted without it |

**Verify.**
- [x] Five full ci-parity runs with no other session's run beside them (1, 5, 6, 7 and 10): the pair and preflight-rest lanes' rows each ended inside the longest test-live shard's (175–241 s and 135–173 s, against 498–520 s).
- [ ] Their median, 519 s, no longer than SMD-4440's: inside the 513–533 s this ticket quotes, 6 s above SMD-4440's five-run median of 513 s. The sweep shard set every one of these runs' length, and main's script took 504 and 509 s in its two clean runs here. The maintainer's call.
- [x] Check 35 passes.
