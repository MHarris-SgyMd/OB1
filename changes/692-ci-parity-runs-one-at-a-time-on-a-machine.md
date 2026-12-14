# 692. ci-parity runs one at a time on a machine — a lock per user, a waiter naming its holder, and the load on the summary (SMD-4712)

**What changed.**
- **The lock.** `db/parity-lock.sh`, sourced by `ci-parity.sh`. `parity_locked CMD` takes the lock and runs CMD.
  - It is the kernel's `flock(2)` on `~/.cache/ob1-ci-parity/lock`, one per user (another account or `HOME` has its own) and outside every worktree. macOS has no `flock(1)`, so perl takes it on bash's fd 9.
  - The lock holds while the shell that took it lives. The kernel releases it when that shell ends, however it ends.
  - CMD runs as the holder's child with fd 9 closed, so a process a suite leaves running can't keep the lock. It starts through perl, which restores SIGINT and SIGQUIT: a script's background child ignores them and couldn't trap them back.
  - The holder waits on CMD. A HUP, INT, QUIT or TERM sent to the holder is passed on as one TERM, the one signal both `main` and `with-postgres.sh` stop cleanly on. It goes to the run's main process once that has named itself in a `main` file beside the holder file (with its start time, so a pid reused since is not signalled), else to CMD. With no `DATABASE_URL` given, CMD is `with-postgres.sh`, which holds a TERM until its command ends, so it must reach `main` beneath it. Nothing else gets it: CMD's other children are the lanes, and a signal of their own would orphan their rows. The holder exits with the signal's status once CMD has ended, so the lock goes back after CMD's own cleanup.
- **Who holds it.** Once the lock is taken, a `holder` file beside it names the run: a token, its pid, its worktree and when it took the lock, then CMD's pid and start time once it runs. The file is removed before the lock is given back. A holder file that can't be written refuses the run (exit 2) and gives the lock back, since CMD would otherwise find no token and wait on its own caller.
  - A run that waits prints the holder, then a line every `OB1_PARITY_LOCK_EVERY` seconds (60), and again whenever another run takes the lock first. A holder stopped by a Ctrl-Z holds the lock until resumed, and the line says so.
  - A run that takes the lock and finds a holder file left behind says it took the lock over from a run that ended without giving it back, and names that run.
  - A holder killed with `kill -9` leaves CMD running, and its run with it. So while that CMD lives (its pid with the start time recorded, not a pid reused since, and not a zombie), the run that took the lock waits for it, holding the lock meanwhile. The waiting line names the run's main pid, which a `kill` stops the run by: `with-postgres.sh`, the run pid, holds a TERM.
- **Only a run of its own takes it.** With no `DATABASE_URL`, the run takes the lock and then runs `with-postgres.sh` as a child rather than by `exec`. So the shell that holds the lock lives as long as the run, and no Postgres starts while it waits.
  - That inner run gets the holder's token in `OB1_PARITY_LOCK_HELD`, finds it in the holder file (`parity_lock_held`), and doesn't wait on its own caller.
  - A run given a `DATABASE_URL` by its caller takes the lock itself and runs the script again as CMD, which finds the lock held for it the same way. Unlocked, it runs `main` at once.
  - The script passes itself to `with-postgres.sh` by its path from the root, which that runs from, so a run started in `db/` (`./ci-parity.sh`) no longer fails at once.
  - The lanes (`--live`, `--pair`, `--preflight-rest`) never take it, run by hand included, as the docs say.
- **Waiting is not run time.** `main` always runs in a process started once the lock is taken, so a run's total and its lanes' start leave the wait out.
- **`OB1_PARITY_LOCK=off`** runs at once, as before: CMD takes the shell's place by `exec`, as `with-postgres.sh` did. The summary says the run was unlocked. Any value other than `on` or `off` is refused (exit 2), and so is an interval of 0.
- **The load.** The run prints the 1, 5 and 15-minute load averages at its start, read in the C locale. The summary prints them again for the start and for the end.
- **An error is not a holder.** Only `EWOULDBLOCK` reads as the lock held; any other `flock` failure (a file system without it) refuses the run. Each refusal names `OB1_PARITY_LOCK_DIR`, which keeps the lock in another directory, beside `OB1_PARITY_LOCK=off`.
- **Docs.** ci-parity's header, MAINTAINING.md's "Checking CI" and db/README.md's suite list.

**Why.** One run's lanes alone held a load of about 14 on the maintainer's 18-core Mac. SMD-4635's runs from 2026-11-29 to 12-01 that recorded their load ran at about 8, 25, 30, 44, 49 and 54. Every run at 25 or more failed at least one row, and every failed row passed when rerun alone. About thirty open flake tickets name a ci-parity row that "failed once under load". The script held its own lanes' load down, but nothing held one run apart from another.

**Held.** `db/test-parity-lock.ts`, a new suite with no database, runs in CI's replay-gate job and as a ci-parity row. Each case runs bash with `parity-lock.sh` sourced, against a lock directory of the suite's own. Each run starts in a process group of its own, so a Ctrl-C is a SIGINT to the group, as a terminal sends it. The cases:
- **[1]** a second run waits, names the first by pid and worktree, says so again on its interval, and runs once the first ends, with its own status;
- **[2]** a holder killed with `kill -9`: its CMD still runs, and the next run waits for it, naming its pid, then says it took the lock over; a run waiting meanwhile says a takeover waits, not that the killed holder holds the lock. With CMD killed too, the next run takes it over at once;
- **[3]** a Ctrl-C while waiting leaves the holder as it was and no lock behind. A Ctrl-C while running exits 130 and gives the lock back, and reaches a row the command has in hand beneath a stand-in for `with-postgres.sh`. A TERM to the holder alone reaches CMD, then exits 143; a HUP, INT, QUIT or TERM to the holder alone reaches the run's main process, as a TERM, beneath a stand-in for `with-postgres.sh` that holds INT and TERM and dies of a HUP or QUIT, and a waiter meanwhile names that main's pid. A TERM to the holder before `main` names itself stops `main` as it does;
- **[4]** a process the command leaves running doesn't hold the lock;
- **[5]** `OB1_PARITY_LOCK=off` runs while the lock is held, and bad settings are refused;
- **[6]** only the holder's token says the lock is held;
- **[7]** `ci-parity.sh` itself waits before its Postgres, with or without a `DATABASE_URL`, and a lane doesn't wait;
- **[8]** a holder file that can't be written refuses the run and gives the lock back;
- **[9]** a holder file naming a zombie as its run holds no run back;
- **[10]** a waiter says a holder stopped by a Ctrl-Z is stopped.
- **Looped.** 30 runs on macOS after each review pass, none failing. (Pass 4's zombie-maker failed one run in 30 itself, the shell reaping its child before the exec; its child now outlives the exec.)
- **Mutants.** Thirty-one, each run against the suite and killed: fd 9 left open for CMD; the release keeping the holder file, or the `main` file; no INT trap; no holder file written; `parity_lock_held` ignoring the token; `off` not honoured; no interval line; no take-over line; no wait at all; no wait for a killed holder's CMD; CMD's pid not recorded; no signal passed on, none to `main`, or a HUP to `main` in place of a TERM; `off` running CMD as a child; a waiter naming a killed holder; the `signalled` file not written, not read or not removed; main's pid not named; a zombie taken for a run; a stopped holder not said; the start time not stripped of its padding; a wait a signal cut short not waited again; the holder file's write unchecked; the signal's exit dropped; SIGINT not restored for CMD; `ci-parity.sh`'s `DATABASE_URL` path run unlocked; a lane taking the lock; and the old `exec` of `with-postgres.sh` in place of the locked run.
- **CI's path charges.** replay-gate now runs `ci-parity.sh` through the suite, so `.github/ci/changes.sh` charges it for `db/ci-parity.sh`. It is charged with `:list` for the checker and `test-counts-page.ts`, which only `ci-parity.sh`'s own rows read.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Check 53 failed: the two new files name `ci-parity.sh` and were not in its readers' map | cold-read, automated | listed in `JOB_MAP_READERS` |
| 1 | A `kill -9` of the holder freed the lock while its run went on, so the next run overlapped it | cold-read | CMD's pid and start in the holder file; the next run waits while it lives |
| 1 | A TERM to a run given a `DATABASE_URL` no longer stopped it until it ended | cold-read | CMD a tracked child; TERM and HUP passed on to it |
| 1 | An unwritten holder file left CMD waiting on its own caller for ever | cold-read | the write checked; the run refused, the lock given back |
| 1 | Any `flock` error read as the lock held, so a run waited for ever | cold-read | only `EWOULDBLOCK` is held |
| 1 | A decimal-comma locale read the load 100 times too high | cold-read | `LC_ALL=C uptime` |
| 2 | A TERM to a run started with no `DATABASE_URL` reached only `with-postgres.sh`, which held it | cold-read | `main` names itself; the holder passes signals to it too |
| 2 | A reused pid kept the holder's wait loop spinning (`kill -0` after the reap) | cold-read | wait again only when a trap cut the wait short |
| 2 | An INT or QUIT to the holder alone was not passed on | cold-read | every signal passed on |
| 2 | Case [1] read the holder file before the run's pid was written | cold-read | waits for the whole file |
| 2 | A suite stopped mid-case left loops running in groups of their own | cold-read | loops with a deadline; signal handlers clean up |
| 2 | A signal between the last check and the run's pid was not passed on | cold-read | passed on once the pid is known |
| 2 | A start time left empty took a reused pid for a live run | cold-read | no start time, no live run |
| 2 | `cd db && ./ci-parity.sh` failed at once (pre-existing) | cold-read | the script's path from the root |
| 3 | A HUP or QUIT to the holder killed `with-postgres.sh`, which gave the lock back while the lanes ran on; `main` met a HUP with no stop of its lanes | cold-read | every signal passed on as one TERM, to `main` or else CMD |
| 3 | `OB1_PARITY_LOCK=off` ran CMD as a child, so a `kill` of the script orphaned the run | cold-read | `exec`, as before |
| 3 | A run waiting during a takeover named the killed holder as holding the lock | cold-read | says a takeover waits on that holder's run |
| 4 | A TERM to the holder before `main` named itself reached only `with-postgres.sh`, which held it | cold-read | a `signalled` file the holder writes first; `main` stops on it as it names itself |
| 4 | A waiter named only `with-postgres.sh`'s pid, which a `kill` cannot stop | cold-read | names the run's main pid too |
| 4 | A zombie run held a takeover for ever | cold-read | a `Z` state is no run |
| 4 | The docs dropped the `pgrep` check, which a run from a tree older than the lock still needs | cold-read | kept for such runs |
| 5 | A holder stopped by a Ctrl-Z held every waiter with no word why | cold-read | the waiting line says it is stopped |

**Not taken.**
- **A `mkdir` lock checked with `kill -0`,** as the ticket's notes suggested. It needs a pid reused after a reboot handled. Two waiters that both find one holder dead can also each reclaim its lock, so both run. The kernel's lock has neither problem.
- **Lanes inheriting the lock.** A run's processes could hold it as long as any of them lives, but then a process a suite leaves behind would hold every later run off. The shell that took the lock holds it alone.
- **Two instants held by review alone.** A holder killed with `kill -9` between CMD's start and the write of its pid leaves a holder file naming no run, so the next run takes over at once. Closing that would need CMD to wait for its pid's write. And `ci-parity.sh`'s own `parity_lock_note_main` call is not run by the suite, which can't reach `main` without a Postgres; the stand-in holds the function.
- **Holding off other load.** Model servers, canary and stable sleep, and scratch stacks still share the machine. The summary's load line shows that load rather than preventing it.

**Follow-ups.** SMD-5095: one run on review pass 3's commit failed on no row, its wait on the preflight-rest lane saying `pid … is not a child of this shell` though the lane's row had passed; it did not recur. The ticket's last Verify, after the merge: count the rows that fail and then pass alone over ten runs from parallel sessions, then recount which of the related flake tickets still recur.
