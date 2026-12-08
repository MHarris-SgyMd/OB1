---
type: added
bump: minor
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner's schedule can be installed: `setup.ts schedule` writes and loads the launch agent `local.ob1.agent-runner`, which starts the tick every 15 minutes on the install, with the Claude Code the probe stamp names (`--publish` when asked); `setup.ts unschedule` removes it, and `setup.ts verify` reads it back. The runner's README says how each identity, the pin, the install, Bun and the log rotate under it (SMD-4087).

## Record

The schedule's launchd job, installed and removed through setup.ts, and the rotation notes under it (SMD-4087)

Cut 3c-3 of SMD-4087, over cut 3c-2b's tick. Cut 3c is done with it; cut 4, the pilot, is next.

**What changed in cut 3c-3.**
- **`schedule.ts`:** the job's plist (`jobPlist`), its command line (`jobArgv`), and readers for it (`readJob`) and for the arguments `launchctl print` shows (`printedArgs`).
  - Bun, by the path `setup.ts` runs on, with `--no-env-file --config=/dev/null`, on the install's `tick.ts` (by its real path), with the probe stamp's Claude Code (`--claude`, `--sha256`, `--version`), and `--publish` when asked.
  - The state directory as its working directory, launchd's PATH, a tick at :00, :15, :30 and :45 (`StartCalendarInterval`, the maintainer's 15 minutes of 2026-12-07; a quarter hour missed in sleep runs on waking), neither run at load nor kept alive, both streams to `~/Library/Logs/ob1-agent-runner.log`.
- **`schedule`:** checks what a tick would refuse at its start before writing anything: the state directory the runner's alone, the probe stamp covering the install and its Claude Code (install.ts `stampReport`), the install's tick, `startProblem` (live-run.ts `loadRunner`'s own checks, with `--publish` as the job passes it, and the Anthropic key a run needs, said as a run's), Bun, and the plist and the log regular files of the user's that can be changed (the log of one name) or not there, in directories that can be written. A refusal there changes nothing, and says so. Then, under a setup lock (`schedule.lock`) and the tick lock: the old job booted out and seen gone, and its plist deleted; the log made 0600 (checked again once opened); the plist written whole (0644 whatever the umask, by rename from a dot-named temp file, never through a link); the new job bootstrapped, tried three times unless launchd answers it is still loading it; and launchd's own answer deciding. Every failure after the bootout says how far it got.
- **`unschedule`:** under the setup lock (when the state directory is there) and the tick lock, or with `--now` past a tick running or either lock that can't be taken: the job booted out and seen gone, and its plist deleted, the log kept; refused before the bootout when the plist couldn't be deleted (its directory, or the plist flagged immutable). A plist with no job shown gets a second look. A tick of the job's holding the tick lock is cut off (the runner keeps no SIGTERM handler, SMD-4929), and step 0 settles its run later; the words say so, and say a tick by hand runs on.
- **`jobReport`:** `setup.ts verify`'s line for the job: none (optional); good only when the plist is exactly what `schedule` would write now, a tick would start (`startProblem`, with the plist's `--publish`), its Bun is the probes', the install's tick is there and launchd has it loaded with the plist's arguments (or shows none, said so); a failure otherwise, a job loaded with no plist and a `print` that gives no answer included. It never throws.
- **`setup.ts`:** the `schedule [--publish]` and `unschedule [--now]` commands, over `/bin/launchctl`, and `verify`'s line.
- **The README:** "The schedule (`local.ob1.agent-runner`)", with rotating under it: the brain key behind the kill switch until the runner holds no live claims, the pin and Bun through the probes and `schedule` again, the install in place, and the log through a newsyslog rule.

**Why.** Cut 3c-2b built the tick; nothing started it. The design runs it as a launch agent on this Mac (decision 1), from an install only the maintainer updates, reading no ambient config.

**Held, for cut 3c-3.**
- `schedule-check.ts`, 144 (new; 140 off macOS, where `plutil` and `chflags` aren't), over a stand-in launchctl as strict as launchd (a bootstrap of a loaded job refused, a bootout of none refused, a bootout finished late): the command line and plist (escaped and read back, `plutil` reading its arguments and quarter hours on macOS); `schedule` writing and loading, replacing a loaded job, the plist 0644 under umask 077, a refused or slow bootout changing nothing, a refused bootstrap tried again, launchd showing other arguments, a bootstrap exiting non-zero yet loading the job, a bootstrap seen late, a print that fails (no answer) before or after the bootstrap, the old job booted out then a refusal, a throw or a throw while waiting said, a bootout exiting non-zero yet unloading, the log swapped for a pipe or a second name after its check, a bootstrap answering it is still loading; 31 refusals before anything is written, a tick running among them, and the setup lock held or `--publish` refused over a loaded job; a home reached through a link; `--publish` on and off; `unschedule` with a job, with none, with one loaded and no plist, held back by a tick or a broken lock, with `--now` past a tick the job runs (said cut off) or one run by hand (said to run on), the job's tick not yet past the lock, a print that fails or throws, a LaunchAgents directory it can't delete from (before the bootout, or made so during it), a plist it can't (flagged immutable), a setup lock held or broken, a plist whose job shows at a second look, a slow bootout, a late or refused bootout and a link where the plist goes; `verify`'s line for each state, nine hand edits of the plist, unreadable files, a print that fails or gives no answer, a throw, a key removed since and a publishing job's App gone among them.
- `setup.ts --self-check` and every other agent-runner suite pass unchanged.
- 109 deliberate breakages (mutants) of `schedule.ts`: all killed, 22 only once review passes 1 to 4 added their cases.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `unschedule --now` said the cut-off tick would end its sessions and record its step, but the runner keeps no SIGTERM handler: the tick dies at once, its sessions run on to their own caps, and with the job unloaded no tick runs step 0 | cold-read | the words say what happens and prefer the kill switch; the handler is a follow-up |
| 1 | `schedule` wrote the plist before the bootout, so a refused bootout left launchd running the old job (a publishing one, say) while `verify`, reading the file, said good | cold-read, run-it | the old job booted out and seen gone before anything is written; `verify` compares the arguments launchd shows |
| 1 | `schedule` installed jobs every tick refuses at its start: a runner directory others can read, no `restUrl`, no brain or Linear key, an unreadable read token with `--publish`, and no Anthropic key for every run | cold-read, run-it | `loadRunner`'s own checks, as the job runs it, and the Anthropic key |
| 1 | `verify` passed a plist edited by hand (`--help` added, `KeepAlive`, another working directory, an environment variable, another `--version`), a Bun gone or not the probes', and an install with no tick | cold-read, run-it | the plist must be exactly what `schedule` would write; Bun there and the probes'; the tick there |
| 1 | A `StartInterval` firing missed while the Mac sleeps is lost (launchd.plist(5)), not run on waking as the README said | cold-read | `StartCalendarInterval` at the quarter hours, run once on waking |
| 1 | A bootout launchd finishes after it answers read as a failure, keeping the plist (and in `schedule`, a bootstrap over the old job) | cold-read, run-it | `launchctl print` polled for five seconds before either is judged |
| 1 | A job loaded with no plist read as no job; a tick lock that can't be taken blocked `unschedule --now` | run-it | a failure; `--now` unloads regardless |
| 1 | An install reached through a linked directory was refused, though the stamp and the tick use real paths | cold-read, run-it | the install by its real path |
| 1 | The plist's mode followed the umask; a LaunchAgents directory that can't be written threw a stack trace after the log was made; the log could be another name of a file | cold-read, run-it | `fchmod`; the directories checked first and a throw said; the log of one name |
| 1 | A temp file a crash left beside the plist could be read as a second job; a job turned off in launchd failed with no hint | cold-read | a dot-named temp file; the message names `launchctl enable` and Login Items |
| 1 | Nine checks had no case that failed without them | run-it | a case each |
| 2 | After its bootstrap, `schedule` worded its failure by what it guessed, not what launchd had: other arguments loaded was said as "no job of it is loaded", with advice to turn a disabled job on, and a bootstrap that exited non-zero but loaded the job failed while `verify` said good | cold-read, run-it | launchd's answer decides: the plist's arguments loaded is done whatever the exit; other arguments, or none, is said as such |
| 2 | Any non-zero `launchctl print` (a timeout) read as "not loaded", so `schedule` skipped the bootout and wrote the plist under a running job | cold-read, run-it | only exit 113 is "not loaded"; any other is no answer, and nothing is booted out or written |
| 2 | The log, checked before the bootout, was opened after it trusting that check: a pipe put there meanwhile hung `schedule` holding the tick lock, the old job gone; a second name was taken and made 0600 | run-it | opened without waiting and checked again on the file opened |
| 2 | `unschedule --now` said it cut off whatever tick held the lock, though a tick started by hand holds it too and runs on | cold-read | cut off only a tick launchd shows the job running (its pid) |
| 2 | A bootout launchd answered but hadn't finished was said as "the old job runs on", though it may yet unload; "five seconds" was five looks, four seconds | cold-read | said as maybe unloading, `verify` named; six looks a second apart |
| 2 | `verify` threw on a plist or Bun it couldn't read; directories and pipes where files go, and the old job booted out then a failure, had no case | cold-read, run-it | a failure said; a case each |
| 3 | A bootout that answered non-zero (or timed out, which the launchctl wrapper read as exit 1) was said as "the old job runs on", though launchd may still act on it; a bootout not finished in five seconds pointed to `verify`, which reads a job launchd is still unloading as good | run-it | no "runs on": a job still loaded after five seconds, or not told, is said as maybe unloading, with `schedule` again in a moment; the wrapper says a timeout as no answer (-1) |
| 3 | After the bootout, a failure left the old plist on disk, so the old job (a publishing one, say) came back at the next login while the words said it was booted out; a throw was worded as "booted out, none loaded" whatever phase it came in | cold-read, run-it | the old plist deleted once the old job is seen gone; every failure worded by how far it got |
| 3 | `unschedule` booted the job out, then threw on a plist it couldn't delete; it and `verify` let a launchctl throw escape | cold-read, run-it | the directory checked before the bootout; a failed delete said; both catch |
| 3 | `verify` said good for a publishing job whose App key was removed since, though every tick is refused at its start | cold-read | `startProblem` run by `verify` too, with the plist's `--publish` |
| 3 | `unschedule --now` racing `schedule` left a job loaded after saying it was removed, and a refusal named `schedule` holding the tick lock "a tick" | cold-read | a setup lock both take, `--now` included |
| 3 | A refused `--publish` said every tick would be refused, though the job loaded without it runs on; a bootstrap answered 37 (still loading) got the turn-it-on advice, and was retried | cold-read, run-it | said as a publishing tick's refusal, nothing changed; 37 said as still loading, not retried |
| 3 | "cut off" said for a job's tick that hadn't yet taken the lock (held by `unschedule` itself); launchd showing no arguments was said as "loaded as written" | cold-read, run-it | said only past the lock; said as no arguments shown |
| 4 | A plist or log flagged immutable passed every check, so `schedule` booted out the old job and then couldn't delete its plist (back at the next login), and `unschedule` unloaded the job and left the plist | cold-read, run-it | a file that can't be changed refused before anything is booted out |
| 4 | A setup lock that couldn't be taken (a directory there, a state directory that can't be written) blocked `unschedule --now`, as pass 1 had fixed for the tick lock; a held one was said with no room for a filesystem that refuses flock | cold-read, run-it | `--now` goes on past one that isn't held; the wording hedged as the tick lock's |
| 4 | "cut off" was said for the job's tick whoever held the tick lock (a tick by hand, or a lock that can't be read) | run-it | said only when the lock's file names the job's pid |
| 4 | A bootstrap that answered 0 but showed late got the turn-it-on advice, and an `unschedule` straight after deleted the plist of a job launchd then loaded | run-it | said as maybe still loading (exit 0 or 37); the advice only after exit 5; `unschedule` looks again at a plist with no job shown |
| 4 | A missing Anthropic key was said as every tick refused, though ticks still run step 0 and only runs are refused | cold-read | said as every run's |
| 4 | A call that gave no answer was said as "answered exit -1"; the other-arguments failure left out the old job's deletion; a failure after the old plist went didn't say nothing starts at login; a phase was set after the act, so a throw from it said the act undone | cold-read, run-it | said as no answer; the note added; said; each phase set before its act |

**Not taken.**
- The runner keeps no SIGTERM handler, so the design's "A signal" (end the session's group, record the step) isn't built: a tick cut off by `unschedule --now` or a logout leaves its run to the next step 0 (review pass 1; SMD-4929).
- `schedule` checks the environment launchd gives the job as HOME and PATH alone: a variable set for every agent with `launchctl setenv` that the tick refuses would refuse every tick, and the log says which (review pass 1).
- `verify` reads the arguments launchd shows from `launchctl print`'s own layout, which Apple doesn't promise; an answer without them is judged by loaded alone (review pass 1).
- A tick launchd runs on waking may find the network not yet back and count an outage, so three can come within minutes of awake time across sleeps; the kill switch it turns on is the safe direction (review pass 2; SMD-4931).
- A Homebrew Bun is written into the job by its versioned path, which `brew upgrade bun` deletes; the README says so, and `verify` fails until `schedule` runs again (review pass 2).
- What `launchctl print gui/<uid>/…` answers with no GUI session (over SSH) is unread: an exit other than 113 is no answer, and `schedule` and `verify` say so (review pass 3).
- `verify` reads launchd at one moment, so a bootout launchd hasn't finished still shows the job loaded; `schedule`'s words send the person to `schedule` again, not to `verify` (review pass 3).

**Follow-ups.** SMD-4929, the tick's SIGTERM handler; SMD-4931, outages counted on waking. Cut 4, the pilot.
