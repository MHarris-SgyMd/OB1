# 705. ci-parity takes each lane's verdict from the status the lane recorded, not from bash's wait (SMD-5095)

**What changed.**
- **`lane DIR NAME CMD...`** starts each lane in the background, as `start_lanes` did by hand. Its output goes to `NAME.out`, as before. As the lane ends, its exit status goes to `NAME.status` beside it. Every lane starts through it: the six test-live shards, the pair lane, the preflight-rest lane, test-schema and each database-free worker, and the pair lane's own first shard.
- **The verdict.** `wait_lane` and `pair_rows` still wait on each lane, but only to reap it. `lane_status` reads the lane's verdict from `NAME.status`. bash's complaint at a status it lost is no longer printed, since it would read as a failure where there was none.
- **No status.** A lane that recorded none (killed, or ended by an `exit` such as a `set -u` abort) fails the run. A line after its rows says so: "no exit status from this lane: it (pid P) ended without recording one, killed or exited before it could, so the run fails on it". The line is not a ✗ row, since its rows may all have passed.
- **Signals.** A lane takes a TERM one way for a script and another for a shell function.
  - A lane whose command is a script (`with-postgres.sh`) runs that command as a child of the lane's subshell. The subshell holds a TERM until the command ends, so `stop_lanes`, which waits on the lane's pid, still waits out `with-postgres.sh`'s container removal.
  - A TERM that comes before the command starts stops the lane there, with no status. Held, it would be lost, and the command would then run a whole lane unreported.
  - A lane whose command is a shell function (test-schema, a database-free worker) runs it in the subshell itself, with no trap, so a TERM ends it at once, as before. A trap there would have a database-free worker claim its next row after a Ctrl-C.
  - The lane tells the two apart with the builtin `declare -F`, not with `$(type -t …)`: a substitution is a child process a stop could TERM, which would leave its answer empty and give a function lane the trap.
- **The stop.** `stop_lanes` lists each lane's children, stops them, TERMs the lane, then lists its children again. A child that wasn't there before is a command the lane started meanwhile, which got no TERM, and is stopped whole. A child listed before has had its TERM and is not walked again: a `with-postgres.sh` in its cleanup must not have its `podman rm` signalled (SMD-4774).
- **Docs.** ci-parity's comments on the lanes' files and on `free_rows`' verdict, and the lanes' directory line it prints as they start. db/README.md's suite list.

**Why.** On 2026-12-10 a run on SMD-4712's branch failed with no failing row. `wait_lane`'s `wait "$1" || FAILED=1` hit `wait: pid 78103 is not a child of this shell` for the preflight-rest lane, whose row had passed (740 of 740). The ticket ruled out pid reuse inside the run. The reason bash lost the status is still not found:
- bash 3.2's `jobs.c` keeps a finished job's status until one of three things. A bare `wait` clears the list (`bgp_clear`), and the main shell has none. A new child of that shell given the same pid drops it, which the ticket ruled out. More than CHILD_MAX statuses (10,666 on the Mac) prune the oldest.
- Two probes kept a finished job's status through 11,000 foreground commands and through 2,000 background jobs, waited or not. The ticket's own probe had already passed 12,000 command substitutions.
- The verdict no longer rests on that status, whatever the cause.

**Held.** `db/test-parity-lanes.ts`, a new suite with no database, runs in CI's replay-gate job and as a ci-parity row. It reads `lane`, `lane_status`, `wait_lane`, `start_lanes`, `pair_rows`, `stop_tree`, `drop_lanes` and `stop_lanes` from the script by name, and runs them beside stand-ins in `/bin/bash`: bash 3.2 on the Mac, as ci-parity runs there, and bash 5 on CI. The cases:
- **[1]** a lane recording 0 passes and any other status fails, from a function or a command, with its rows printed and no line saying it recorded none;
- **[2]** a status bash's wait lost: a lane started by a subshell that has since ended is no child of the waiting shell. bash's own wait says so (the positive control, the sighting's shape), and `wait_lane` passes or fails on the recorded status with no complaint printed;
- **[3]** a lane killed before it recorded one fails, its line after its rows and not a ✗ row;
- **[4]** a TERM to a command's lane: the lane's process lives while the command, holding its TERM as `with-postgres.sh` does, goes on, then records its status;
- **[5]** a TERM to a function's lane ends it at once, with no status;
- **[6]** `pair_rows`: the first shard's recorded 0, its 6 and its kill (no status) give the pair lane's verdict;
- **[7]** `start_lanes`: every lane records its own status;
- **[8]** `stop_lanes`: a command a lane starts after its children were listed, and before its own TERM, gets a TERM of its own, and the stop ends with the lane;
- **[9]** `stop_lanes`: a child listed before the lane's TERM is not walked again, so the rm its cleanup runs gets no TERM.
- **Holding the moment.** [8] and [9] shadow `pgrep` with a bash function. On the lane's listings it does what `pgrep` does and holds the moment the case needs: [8] lets the lane start its command only after its first listing, and [9] returns its second listing only once the cleanup's rm runs. No sleep could time either.
- **Mutants.** Eighteen, each run against the suite. Sixteen are killed:
  - in `wait_lane`: its verdict taken from bash's wait, no status read, or bash's complaint shown;
  - in `lane`: no TERM trap, a TERM trap for functions too, no status written, or 0 always written;
  - in `stop_lanes`: no second listing, or one that walks every child again;
  - in `lane_status`: no line for a missing status, a missing status passing, or the line printed before the lane's rows;
  - in `start_lanes`: the schema lane or the rest lane in its old form;
  - in `pair_rows`: the first shard in its old form, or its verdict from bash's wait.
- **Held by review alone.** Two mutants survive, both in the lane's check for a TERM before its command starts: the check removed, and the trap holding a TERM with no flag.
  - No test can time a TERM between the trap and the command's start.
  - A probe that stopped a lane as `stop_lanes` does, 0 to 8 ms after its start, 1,000 times on the code before the check, never saw a command run on. A control that skipped the command's TERM saw it 10 times in 10.
- **Looped.** 30 runs on macOS, none failing.
- **Real runs.** Two full ci-parity runs, each followed by a run stopped with a TERM once its lanes were going.
  - Before the review passes, the full run passed every suite in 514 s, at a load of 4.6.
  - After pass 2, the full run failed one row, at a load of 34: test-live sweep's "a pause before a try's limit", its left wait's start 6.5 s old against its 5 s bound (SMD-4508). The shard run alone straight after, at a load of 36, failed the same row, on code this change doesn't reach: `live_rows` starts no lane. The run reported the failure the new way, the lane's recorded status failing it, with its row marked.
  - Each stopped run exited 143, and none of the 9 Postgres containers it had going was left running.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A TERM after the lane's trap was set and before its command started was held, then lost, so the command ran a whole lane unreported | cold-read | the trap sets a flag; the lane stops before its command when it is set |
| 1 | Case [2] polled for the status file to exist, and could read it empty, before the lane's printf wrote it | cold-read | polls for a non-empty file |
| 1 | `free_rows`' header still said `main()` reads a worker's verdict from wait | cold-read | says the lane records it |
| 1 | The no-status line said "killed or cut short" for a function lane that ended by an `exit` | cold-read | "killed or exited before it could" |
| 1 | Case [4]'s stand-in looped with no bound, so a suite killed mid-case left it running for ever | cold-read | bounded at 120 s, as the suite's other loops are |
| 2 | A command a lane started between `stop_tree`'s listing of its children and the lane's TERM got no TERM, and ran its whole lane on | cold-read | `stop_lanes` lists the lane's children again after its TERM and stops a new one whole |
| 2 | `lane`'s `$(type -t …)` was a child a stop could TERM, its answer then empty, so a function lane got the TERM trap and a database-free worker could claim rows after a Ctrl-C | walkthrough | the builtin `declare -F` |
| 2 | "Not taken" said a second listing would TERM `with-postgres.sh`'s `podman rm`, which is true only of one that walks every child again | cold-read | the second listing walks only a new child; case [9] holds it |
| 2 | Case [4]'s stand-in exited 0, which a trap overwriting `$?` would also leave | cold-read | exits 7 |
| 2 | `free_rows`' re-wrapped header left "it writes" alone on a line | cold-read | re-wrapped |

**Tidied while the files were open.** Comments that still named the passes' first shapes (`stop_tree`'s listing, which `stop_lanes` now makes itself) or read unclearly, and two long bullets here as sub-bullets. No code changed: the script's lines that are no comment are the same, and the suite transpiles the same.

**Not taken.**
- **One instant left.** A lane that has passed its check for a TERM, and starts its command only after `stop_lanes`' second listing, leaves that command with no TERM, and it runs its lane on. The second listing starts a process, which takes milliseconds; the check and the command's start are microseconds apart. Closing it needs the command started in the background and waited on, which is the wait this change stops trusting.
- **A function lane's late row.** A database-free worker or test-schema lane that starts a row between `stop_lanes`' first listing and its TERM dies at the TERM, so that row has left it and the second listing does not find it. The row runs on unreported, as it did before this change.
- **A row's own wait.** `limit` waits on each row the same way, inside a command substitution. A status lost there would fail that row with `exit 127`, a failure that names its row, not a run failing on no row. The ticket covers the lanes.
- **Polling a lane with no status.** A lane bash lost while it still ran would read as having recorded none. Polling its pid could wait on a pid reused since. bash has only lost a finished lane's status.
