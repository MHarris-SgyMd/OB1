---
type: security
bump: minor
tickets: [SMD-5376]
migrations: []
---

## Changelog

The agent runner's `setup.ts`, for every command but its self-check, and `suites.ts --probe` must now be started with the runner's three flags, `--no-env-file --config=/dev/null --no-install`, and refuse a start without them, having run no command. Both are started by hand, from wherever the operator stands: without the flags Bun reads a `.env` and a `bunfig.toml` there, which can load code, and fetches from the registry a package it can't find. `setup.ts` places the runner's keys and moves its install.

**Upgrading:** Every `setup.ts` command is now `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts <command>`; the README shows each so. A start without the flags exits 2, names them and prints the usage, so a note or a script of your own that calls `setup.ts verify`, `checkout`, `schedule` or `install` needs them added. The two earlier notes of SMD-5376 give `bun scripts/agent-runner/setup.ts schedule` and `bun scripts/agent-runner/setup.ts checkout` without them: from a checkout that holds this change, run those as `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts schedule` (with `--publish` if the job publishes) and `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts checkout`. `setup.ts --self-check` is as it was. This change adds no probe sweep to the install's move, and the launchd job, which starts the tick, is untouched. No image carries the agent runner and no release attaches it, so this is a removal outside the version contract, as PR 1's was (SMD-5376).

## Record

`setup.ts` and `suites.ts --probe` refuse a start without the runner's three flags — the last two of the runner's commands to, and every start of a refusing command that the runner's files write carries them (SMD-5376)

PR 2b of SMD-5376, its last. PR 1 (OB1 PR 1130) made seven commands refuse; PR 2a (OB1 PR 1150) put the first run-time package in the install.

**For whoever merges.** The type and the bump are PR 1's, which the maintainer chose there for the same kind of change: a start the README gave until now is refused. That it holds here too is the author's reading, to confirm. What changes for the operator: twelve README commands, three lines of the two earlier notes (above), and any note of their own. Nothing changes for the launchd job.

**What changed.**
- **`setup.ts`.** `startRefusal(cmd, execArgv)`: null for `--self-check`, else the one check's answer (`startFlagsProblem`, guard.ts). The command's block asks it before it acts on any command, and says the usage after the refusal, so the operator sees where the flags go. The usage is a function (`usage()`), each command with the three flags. The file gains the first line the other eight have.
- **`suites.ts`.** Its command is a function, `main(argv, execArgv, run, err)`, which asks the flags first, whatever the arguments, and then reads them.
- **`tick.ts`.** Its own refusal ended on `setup.ts verify` by the install's path with no flag: the line now carries them.
- **`start-flags-check.ts`.** Two readings. `writtenStarts`: every start of one of the nine refusing files that a file of the runner's, or its design page, writes carries the three, or is one the file takes with none (`REFUSING`: a `--self-check`, and a `--help` where the file has one). `builtStarts`: no template in code gives `bun` and then one of the nine without the flags first. Until now the check read a two-flag form alone.
- **The README and the design page.** Twelve `setup.ts` commands carry the flags; one sentence says the nine that refuse, and that a command named in a sentence without `bun` is a name.

**Why.** PR 1 left these two out by name. `setup.ts` is the command with the most reach on the machine: it writes the keys' files, moves the install, and loads the launchd job. With PR 2a it also runs `bun install`, and names itself with the flags in the mend a run's refusal gives and in `verify`'s `packages:` line. A README that gave it bare beside those taught two ways to start one file.

**Held.**
- `setup.ts --self-check`, 350 rows (340 before): `startRefusal` over the eight commands, no command and an unknown one, with each flag gone, with three flags that are not the three, and with none; the usage word for word; and the command's own block started for real in children, on a home of the check's own: `dirs` with no flag, with one flag, with each flag gone, and with `--self-check` after it exits 2 on the check's words and the usage and makes nothing; with the three the same `dirs` makes the directory.
- `run-check.ts --self-check`, 752 rows (745 before): `main` on a stand-in probe, and `suites.ts` started for real with an argument that is no `--probe`, so that no probe starts whatever the command does.
- `start-flags-check.ts --self-check`, 29 rows (24 before): the reading on 20 made-up lines; each of the nine read by its name; the nine held to the directory's own started files, each with its first line; and, from one reading of 67 files, no refused start among 58 and 15 whole `setup.ts` starts in the README, where the row asks for 13 or more.
- `tick-check.ts --self-check`, 123 rows: the tick's line with the flags.
- 50 mutants in a private clone, the author's: 49 fail a check, and one passes as built to (the tick's line bare, paired with the reading of built starts removed: the tick's own row is what fails it). `setup.ts`'s and `start-flags-check.ts`'s self-checks pass in a Linux container too.

**Review passes.** Pass 1 had two readers, each in a clone of its own: the operator following every documented command, with an audit of each sentence, and an adversary on the refusal and the reading, with 86 mutants of its own.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The tick's own refusal printed `bun <install>/…/setup.ts verify` with no flag, a line this change refuses; the new reading did not see it, the path being built in code | walkthrough, run-it | The line carries the flags; `builtStarts` reads a template that names one of the nine right after `bun` |
| 1 | The reading saw a start with no flag at all and the older one a start with the first two: a start with one flag, with two others, through `bun run`, by a quoted path or after two blanks was read by neither. It let `--help` be for files that have none; three of the nine names, each with a hyphen, were read under no row; and with the README spoiled and the real files unread every row passed | run-it, mutant | Turned round: every start of the nine carries the three, or is one the file takes with none, by the file. One reading gives the refused starts and the count of whole ones, so "none found" has a floor |
| 1 | No row started `setup.ts` with no flag at all, the form the README gave, nor with `--self-check` after a command; `startRefusal` was tried on two-flag arrays alone; the usage was compared with itself | mutant | Three more children; rows for three flags that are not the three; the usage written out |
| 1 | `suites.ts --probe` as a command was held by no row, only its function: an entry line that passed other flags, or none, passed. A real start could not be tried safely, the arguments being read first | mutant | The flags are asked first, as `setup.ts` asks; a row starts the file with an argument that is no `--probe` |
| 1 | A refusal named the flags and not where they go: given after the file, it named the three the operator had just typed | walkthrough | The usage follows the refusal, in `setup.ts` and in `suites.ts` |
| 1 | The two earlier notes of this ticket give three `setup.ts` lines with no flag, and ship in the same release | walkthrough, run-it | Said in this note's Upgrading, with the lines to run |
| 1 | "having done nothing": a refused start had read the `.env` and run a `bunfig.toml`'s preload before the refusal, and left Bun's cache under its home, which the row did not see | run-it | "having run no command", with what that is; the children keep Bun's cache out, and the row asks that the home is empty |
| 1 | Seven sentences wider than the code: "every command below is shown with the three", "every command the README gives", "names itself, with the flags, in every refusal a run prints", the design page's list of seven | cold-read | Reworded |

**What this does not hold.**
- No row starts any command but `dirs` for real: under a mutant that drops the refusal a child of `verify`, `checkout`, `schedule` or `install` would act on the machine. The block asks once, before any command.
- The refusal is no boundary. Bun has read the `.env` and the `bunfig.toml` before any code of the runner's runs; the flags are what keep them out, and the refusal makes a start without them fail aloud.
- `setup.ts` reads its environment unchecked: a `BUN_OPTIONS` that preloads a file reaches a start that has the three flags. The dry run, the live run and the report refuse such an environment (`riskyEnv`); `setup.ts` does not, and did not before. Not this change's: for a ticket.
- The check takes each flag's presence for its effect, as for the other seven: SMD-5382.
- guard.ts's docblock still says seven commands refuse. guard.ts is a probed file: a word changed there costs a probe sweep, and SMD-5382 will open it.
- A command named in a sentence without `bun` before it (`setup.ts checkout`) is a name and is not read: 45 in the README, by the reader's count. A start with no path (`cd` there first), or split over two lines, is not read either; none is written today.
- `REFUSING`'s list of what each file takes with no flag is written by hand; a row holds that each word is one the file writes.

**Not taken.**
- The whole of `setup.ts`'s command block as a function with its reads and writes injected: the block's commands each call a function the self-check already drives, and the refusal is the one line before them.
- A `--help` for `setup.ts`: a start with no command gives the usage, once it has the flags, and a refused start gives it too.
- The line the operator typed, printed back with the flags put in: a key typed as an argument by mistake would be echoed, and the shell's redirect is no part of what the command sees.
- Each of the README's 45 named commands written out whole: one sentence says how a name is typed.

**Follow-ups.** SMD-5382: a later flag that undoes one of the first two. SMD-5374: the state machine, loaded through `loadPackaged`. Unfiled: `setup.ts` refusing a risky environment as the dry run does.
