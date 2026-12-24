# 708. with-postgres.sh tries a failed container removal again, three tries at most, so a stop landing in it leaves no container (SMD-4774)

**What changed.**
- **`discard`** in `db/with-postgres.sh` removes the container by ID (or by name when no ID reached the shell). A removal that fails is now tried again, up to three tries in all. If the runtime still has the container after the third (`container inspect`), the script says so on stderr, with the `rm -fv` that removes it.
- **Whatever the status says.** A try is retried on any failure, not on a status read one way:
  - a client killed mid-removal exits 128 plus the signal on podman's remote client (the Mac's) and on docker;
  - podman's local runtime (Linux) catches INT and TERM once its handler is in place and exits 1 (libpod's shutdown handler). It holds a signal off only while it creates a container, not while it removes one: `setupContainer` alone takes `shutdown.Inhibit`;
  - podman's `rm` without `-f` gives 1 for a container not there, too (podman-rm(1)).

  Review passes 1 and 2 had the retry ask the runtime between tries whether the container was still there. That question was one more client a signal could end, and on podman's local runtime its answer then read as "gone" (review pass 3).
- **What a retry costs.** podman's `rm -f` of a container not there succeeds at once. A runtime that fails it costs two more quick tries.
- **Docs.**
  - Comments in `db/ci-parity.sh`'s `stop_lanes` say why a child listed before the lane's TERM gets no second one, and that each `with-postgres.sh` tries again a removal the stop's TERM cut short.
  - `with-postgres.sh`'s cleanup comment now says docker's client dies of a Ctrl-C either way, and that the `stop` under OB1_PG_KEEP is not tried again.
  - The CI step that runs the suite says it holds SMD-4774 too, with perl.
  - db/README.md's line for the suite.

**Why.** On a Ctrl-C, `stop_lanes` TERMs every process under each lane, depth first. A lane whose rows had just ended was in `with-postgres.sh`'s cleanup, running `podman rm -fv` on its container. The cleanup ignores INT and TERM, and its client inherits the ignore. But podman's client is a Go program, and Go keeps an inherited ignore only for SIGHUP and SIGINT, so the client died of the TERM. The removal was cut short, `with-postgres.sh` exited at once, and the container ran on with nothing in the run's output saying so.
- **Probed.**
  - `podman events` started with TERM ignored died of a TERM (143); started with INT ignored, it lived through an INT.
  - In review, docker 29.8's client died of either, with both ignored.
  - podman's local runtime, inside the podman machine, exited 143 at a TERM 10 or 20 ms into a client's start, and 1 at 40 or 60 ms.
- **Measured.** A TERM 0.1 to 1 s into `podman rm -fv` on a running pgvector container left it running in 6 of 12 tries. A second `rm -fv` by the same ID removed it every time, 6 of 6.
- **Two senders at most.** `stop_tree` TERMs each process once. `stop_lanes`' second listing walks only a lane's new children, and a retry's `rm` is the lane's grandchild, so `stop_lanes` sends no second TERM. A Ctrl-C's INT reaches the run's group once, and ends a try under docker's client and podman's local runtime: docker's dies of it, and podman's local runtime catches it and exits. So at most two tries are ended, and each try is a new process: the third outlives both. A second Ctrl-C is a third sender, and the report covers it.

**Held.** `db/test-parity-lanes.ts` gains four cases. They run the real `with-postgres.sh` beside a stand-in for podman, first on PATH.
- **The stand-in.** It answers `create`, `start` and `exec` at once, and `container inspect` while the container is neither removed nor marked gone. It counts each `rm` try.
- **TERM's default.** The stand-in first starts again through perl, which restores TERM's default, as Go does. A bash keeps the cleanup's ignore: the first draft's stand-in never died of a TERM at all.
- **[10]** `stop_lanes` during a lane's container removal, its first `rm` held until a signal ends it. The stop ends that `rm`, `with-postgres.sh` removes the container on a second try, and the lane records its command's status, 0.
- **[11]** `stop_lanes` mid-row: the row ends at its TERM, `with-postgres.sh` exits 143 through its cleanup, and its one `rm` removes the container.
- **[12]** The retry's bound and its report:
  - an `rm` a TERM ends every time is tried three times; the script names the container left and the command that removes it, and exits as its command did;
  - an `rm` that exits 1 with the container still there, as podman's local runtime does after a TERM, is tried again and removes it;
  - two tries each ended by a TERM, as a Ctrl-C's INT and `stop_lanes`' TERM can end them: the third removes the container;
  - an `rm` that fails because the container is already gone is tried three times, and nothing is reported.
- **[13]** `stop_lanes` during the removal of a `with-postgres.sh` whose Postgres never became ready, so its command never ran. There the TERM trap in force when cleanup begins is the one that exits 143, so cleanup's own ignore is what lets the retry run.
- **Held by no case.** That the report goes to stderr: the suite reads a run's two streams together, so a report on stdout would pass it too. Found by the tidy read, and left.
- **Mutants.** Nine against the final code, each run against the suite, all killed:
  - one try only, two tries, and a retry with no bound;
  - a retry on an exit status above 128 alone (the first draft's rule);
  - no report, and a report without asking whether the container is still there;
  - cleanup without its TERM ignore, killed by [13] (review pass 1 found the first draft's claim that this mutant was equivalent wrong);
  - cleanup with TERM's default;
  - `stop_lanes`' second listing walking every child again.

  Passes 1 and 2 ran nine and ten against their own rules, all killed.
- **Looped.** 30 runs on macOS after each pass, none failing.
- **The Verify, on the real podman.** A harness ran `ci-parity.sh`'s `main()` in a fake tree, every row a stand-in. One lane ran under the real `with-postgres.sh`, its rows ending in 2 s; every other row went on. As soon as a `podman rm` ran under that lane's `with-postgres.sh`, the harness sent INT to the run's group, as a Ctrl-C does. Each round ran ten stops for each of the eight lanes: the six test-live shards, the pair lane and preflight-rest.
  - **With the first draft's rule** (a retry on a status above 128, the same on the Mac's podman). All 80 runs exited 130, and none left a container or a process. The stop's TERM reached a running `rm`, and a second try was seen, in 11 of the 80: 5 on live-long, 2 on live-sleep, one each on live-claims, live-sweep, pair and preflight-rest, none on live-rest or live-extract. All eight lanes remove their containers through the one `discard`.
  - **The control, main's `with-postgres.sh`,** ten runs each on the pair and preflight-rest lanes: 2 of 20 left the lane's container running.
  - **After review pass 1, at a lower load.** All 80 exited 130 and left nothing, but a removal took about 0.1 to 0.2 s, and the stop reached a running `rm` in only one run. The control left 0 of 20.
- **The fix alone, on the real podman.** So that a TERM reaches a running `rm`, a probe ran the real `with-postgres.sh` with a command that ends at once. When its cleanup's `podman rm` appeared, the probe TERMed that `rm` 0.05, 0.2 or 0.4 s later and then the script, as `stop_tree` does, five times at each delay.
  - Main's `with-postgres.sh` left the container in 3 of 15 runs, all at 0.05 s; the `rm` was still running at the TERM in 5.
  - This branch's left none in 15 after review pass 1 (the `rm` still running at the TERM in 8), and none in 15 after review pass 2 (in 9). The final code, after review pass 3, left none in 15, with the `rm` still running at the TERM in all 15.
- **A real run's Ctrl-C mid-row,** with the first draft's rule. A real run had INT sent to its group 30 s after its lanes started, every lane mid-row with its 9 Postgres containers up, at a load of 14. It exited 130 9 s later, and left none of the 9 containers and no process of the run.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The surviving mutant called equivalent (cleanup without its TERM ignore) is not: before the command runs, the TERM trap exits 143, which ends the script before the retry. No case covered a stop in that cleanup | cold-read | case [13]: a stop in the removal of a `with-postgres.sh` whose Postgres never became ready |
| 1 | The retry keyed on an exit status above 128, but podman's local runtime exits 1 after a TERM, as for a container already gone, so a removal cut short there was not tried again | cold-read | the retry asks the runtime whether the container is still there; case [12] holds an `rm` that exits 1 with it there |
| 1 | The record's Verify said every stop landed in the removal, but a TERM ended an `rm` in only 11 of 80 runs, in six of the eight lanes | cold-read | the record gives the spread, lane by lane |
| 1 | The stand-in's comment gave podman's status for a container already gone as 125; it is 1 | cold-read | the stand-in exits 1, and its comment says so |
| 1 | docker's client keeps neither inherited ignore, so cleanup's comment that ignoring INT keeps a second Ctrl-C from killing the client holds for podman alone | cold-read | the comments say docker's dies of either, and the retry covers it |
| 1 | `stop_lanes`' comment justified one TERM per child by the retry's bound, which a second TERM would not exhaust; and a line broke after one word | cold-read | one more TERM would only cut the retried removal short again; re-wrapped |
| 1 | "Not taken" said a stand-in script does not share a process name on every platform, and that sparing podman by name would spare a suite's own `podman run`; the first is true of macOS (a script runs as `/bin/bash` there), the second only of a rule sparing every podman | walkthrough | both said as they are |
| 2 | A question a signal ended (an `inspect` killed, as stop_lanes' TERM can kill one after a Ctrl-C's INT ended docker's `rm`) counted as the container gone, so the removal was not tried again; the record and comment said a retry and its question get no TERM | cold-read | a question ended by a signal counts as the container still there; [12] holds it; the claims say which sender |
| 2 | Cleanup's comment read as if the retry covered the `stop` under OB1_PG_KEEP, which docker's client also dies of mid-checkpoint | cold-read | the comment says the `stop` is not tried again |
| 2 | The CI step running the suite still described it as SMD-5095's alone, run with bash | cold-read | it names SMD-4774 and perl |
| 2 | The claim that podman's local runtime can leave a container mid-removal rested on its exit code alone | cold-read | libpod's source: only `setupContainer` holds a signal off |
| 3 | On podman's local runtime a question a TERM ended exits 1, not above 128, so it still read as "gone" and the removal was not tried again; podman's local runtime has two senders too, INT and TERM | cold-read | the retry asks nothing between tries: any failed try is tried again, three at most |
| 3 | A container still there after the last try was left with nothing said, the ticket's complaint | cold-read | the script names it on stderr with the `rm -fv` that removes it; [12] holds both ways |
| 3 | Pass 1's fix row and the stand-in's comment gave podman's status for a container not there as 1; podman's `rm -f` of one exits 0, and `container inspect` 125 | cold-read | the stand-in's `gone` mode is a runtime that reports one as a failure, as it says |
| 3 | The comment said podman's local runtime catches INT and TERM; it does once its handler is in place, about 20 to 40 ms in, and a TERM before that exits 143 | cold-read | the record says when |
| 3 | Three tries of `rm -f`, each up to podman's 10 s stop timeout, can outlast `stop_lanes`' 30 s deadline | cold-read | "Not taken" says what happens then |
| tidy | `discard`'s comment gave podman's local runtime only a 1 after a signal, and said "a runtime may" give 1 for a container not there, naming none; a TERM in its first tens of milliseconds exits 143, and podman's `rm` without `-f` gives 1 | cold-read | both said as they are |
| tidy | The record said podman's local runtime dies of a Ctrl-C's INT, which it catches | cold-read | it catches it and exits |
| tidy | The stand-in's `twice` mode named docker alone as having both senders | cold-read | it names podman's local runtime too |
| tidy | Nothing holds that the report goes to stderr: the suite reads both streams together | cold-read | named under "Held by no case", and left |

**Tidied while the files were open.** Comments and wording only:
- a fragment, a missing noun, a misplaced "again" in three places, and a mixed tense;
- two lines past their file's wrap, and a dangling clause in the CI step's comment;
- the stand-in's `container inspect` sentence made whole.

No code changed: the scripts' lines that are no comment, and the suite as Bun transpiles it, are the same.

**Not taken.**
- **Sparing the runtime's client.** `stop_tree` could pass over a `with-postgres.sh`'s podman child, but it would have to tell that child by its process name. On macOS a script runs under its interpreter's name (`/bin/bash`), so no stand-in could hold the case, and a runtime installed under another name would be missed. The retry needs no name, and holds against any one TERM, not just `stop_lanes`'.
- **TERM to `with-postgres.sh` alone,** the ticket's first suggestion: the script does not forward a TERM to its command, which it runs in the foreground so the command sees the terminal's Ctrl-C itself. Forwarding would mean running the command in the background, where a non-interactive shell ignores its INT.
- **A process group of its own for `podman rm`,** the ticket's other suggestion: `stop_tree` finds processes by their parent, not their group, so it would still TERM the client.
- **Naming a container left behind in a stopped ci-parity run.** The report goes to the lane's output, and `stop_lanes` removes the lanes' directory, so a stopped run does not show it. It shows when `with-postgres.sh` runs by hand, or under a run's lanes read before the stop. With three tries outlasting two senders, it takes a third signal, or a runtime failing three times.
- **Past the deadline.** Three tries of `rm -f` on a running container can each take up to podman's 10 s stop timeout, past `stop_lanes`' 30 s deadline. The run then says the lane is still ending and exits. The orphaned `with-postgres.sh` finishes the removal on its own.
- **A hangup during the removal.** A HUP to the run's group kills `with-postgres.sh` outright, as `db/parity-lock.sh`'s header says, and could cut a removal short. The ticket is the Ctrl-C.
