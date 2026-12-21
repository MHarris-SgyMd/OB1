# 789. The agent runner's run record says which Claude Code ran each session, and which install and pinned version the run ran on (SMD-5250)

**What changed.**

- **The record** (`record.ts`). Two optional fields, so a record written before still reads:
  - each session's entry (`SessionCost`) gains `claudeCode`, the version and the model its start event named, each shown as text and capped at 80 characters (`CLAUDE_CODE_CAP`); null for a session that never started;
  - the run gains `runner`: the install's commit, read when the run starts (null when it can't be read), and the pinned Claude Code version the run was started with.
- **The run** (`run.ts`). `recordSession` writes `claudeCode` from the start event `session.ts` already reads (`claudeCodeOf`: a value that isn't a string is written as JSON). `run` hands `RunInput`'s new `runner` to `startRecord`.
- **The live run** (`live-run.ts`). `installCommit` reads the commit the install is checked out at, and `runnerFor` builds what the record keeps from it and the pinned version, with the line said when the commit can't be read. `--execute` hands that to the run through `runInputFor`, which requires it; an install whose commit can't be read runs all the same, said in the run's output. `--plan` gains a `runner:` line from the same, naming both, or why the commit is unread, or that no `--version` was given.
- **The dry run** (`dry-run.ts`). After what a run would take, it says what the run would run on, from the probe stamp, since a run is refused unless the stamp covers both: the commit of the install the stamp names, which a run starts from, and the version it names. A part it can't read is said with why, and so is a dry run started from a checkout that is not the stamp's install. `--json` carries the same as `runsOn`. It reads the stamp as it reads the config, and `probes.ts` only for the stamp's file name, imported in `main` alone so the tick, which imports `dryRun`, loads none of it.
- **The docs.** `docs/agent-runner.md` ("Secrets and records") and the runner's README ("The dry run", and its list of what the dry run reads) say what the record and the dry run now hold.

**Why.** The runner pins one Claude Code version, and each session's start event names its version and model. `session.ts` reads both, checks them against the pin and the model, and the record kept neither. The install moves with each runner change merged, and its commit wasn't kept either. So when the pin moves, nothing can say how runs on the new version fare against the old, or put a change in how runs fare down to Claude Code rather than the runner's code; SMD-4091's report would have no version to group by.

**Held.**

- `run-check.ts`: each stub session's start event names a version and model of its own, and the record keeps each session's own, a resumed worker's and the review's second read's among them; null for a session with no start event; the install's commit and the pinned version when given (a commit of null kept as null), and no `runner` when given none. `claudeCodeOf`: null for no start event, strings as they are, other values as JSON, capped and printable. A record written before reads, and the day's spend and the run's report give the same answer for it with the fields and without.
- `live-run-check.ts`: `installCommit` reads a real checkout's commit, asks git that one thing, and names the directory when there is no checkout and what git answered when it isn't a commit id. `runnerFor` gives the commit and the pinned version it is given, and with the commit unread, null and the line `--execute` prints. `runInputFor` carries `runner` through. `--plan` says the install's commit with and without `--version`, and why when the commit is unread.
- `dry-run.ts`'s self-check: with no stamp, nothing is stamped and git is asked nothing; with one, the stamp's install's commit, read once with the safe git arguments in that install, and its version; from another checkout, the install's commit and a note that this checkout is not it; a note for each part unread (a commit git can't give, no install, no version or an empty one, a stamp that isn't JSON); `--json` carries it.
- Twenty-four mutants of `run.ts`, `record.ts`, `live-run.ts` and `dry-run.ts`, each run against its self-check or the type checker, are all caught. No self-check reaches a real run (each `runTaken` row stops at the probe stamp), so `--execute`'s call is held two ways: `runInputFor` requires `runner`, so a call without it doesn't compile, and `runnerFor`, which builds it, has rows of its own. What `--execute` passes `runnerFor` is held by reading, and by the first live run's record after the install moves.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The dry run named the commit of the checkout it was started from as the install's, though only `main` reads it, and every dry run is started by hand, often from the main checkout, while a scheduled run starts from the stamp's install, at another commit. | cold-read | The dry run reads the install the stamp names and its commit there, and notes when its own checkout is not that install. |
| 1 | `--execute`'s building of `runner` sat inline in `runTaken`, which no self-check reaches, so a wrong value there (the checksum for the version, a null commit) passed every check; the type checker held only that it was there. | cold-read | `runnerFor` builds it, for `--execute` and `--plan` alike, and has rows of its own. |

**Not taken.** The commit of a hand-run's working tree doesn't say whether it has changes of its own; the schedule's runs start from the install, which `setup.ts checkout` keeps clean. `session.ts` is unchanged: it is a probed file, so a move of the install to this change needs no probe sweep.
