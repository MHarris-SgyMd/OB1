---
type: changed
bump: minor
tickets: [SMD-5376]
migrations: []
---

## Changelog

The agent runner's `setup.ts`, for every command but its self-check, and `suites.ts --probe` must now be started with the runner's three flags, `--no-env-file --config=/dev/null --no-install`, and refuse a start without them, having run no command. Both are started by hand, from wherever the operator stands: without the flags Bun reads a `.env` and a `bunfig.toml` there, which can load code, and fetches from the registry a package it can't find. `setup.ts` places the runner's keys and moves its install.

**Upgrading:** Every `setup.ts` command is now `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts <command>`; the README shows each so. A start without the flags exits 2, names them and prints the usage, so a note or a script of your own that calls `setup.ts verify`, `checkout`, `schedule` or `install` needs them added. The other two notes of SMD-5376 in this release, one under Added and one under Security, give `bun scripts/agent-runner/setup.ts schedule` and `bun scripts/agent-runner/setup.ts checkout` without them: run those as `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts schedule` (with `--publish` if the job publishes) and `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts checkout`, `schedule` first where a machine needs both, as the Security note says. `setup.ts --self-check` is as it was. This change adds no probe sweep to the install's move, and the launchd job, which starts the tick, is untouched. No image carries the agent runner and no release attaches it, so this is a removal outside the version contract, as PR 1's was (SMD-5376).

## Record

`setup.ts` and `suites.ts --probe` refuse a start without the runner's three flags — the last two of the runner's commands to, and every start of a refusing command that the check reads in the runner's files carries them or is one the command takes with none (SMD-5376)

PR 2b of SMD-5376, its last. PR 1 (OB1 PR 1130) made seven commands refuse; PR 2a (OB1 PR 1150) put the first run-time package in the install.

**For whoever merges.** The type and the bump are the maintainer's choice (2026-12-18): `changed`, since the two commands were not unsafe before and are stricter now, and `minor`, as PR 1's was, since a start the README gave until now is refused. What changes for the operator: twelve README commands, three lines of the two earlier notes (above), and any note of their own. Nothing changes for the launchd job.

**What changed.**
- **`setup.ts`.** `startRefusal(cmd, execArgv)`: null for `--self-check`, else the one check's answer (`startFlagsProblem`, guard.ts). The command's block asks it before it acts on any command, and says the usage after the refusal, so the operator sees where the flags go. The usage is a function (`usage()`), each command with the three flags, and the self-check's line saying it alone needs none. The file gains the first line the other eight have.
- **`suites.ts`.** Its command is a function, `main(argv, execArgv, run, err)`, which asks the flags first, whatever the arguments, and then reads them.
- **`tick.ts`.** Its own refusal ended on `setup.ts verify` by the install's path with no flag: the line now carries them.
- **`start-flags-check.ts`.** Two readings. `writtenStarts`: every start of one of the nine refusing files that it finds in a file of the runner's, or its design page, carries the three, or is one the file takes with none (`REFUSING`: a `--self-check` or a `--help`, where the file has one and the word comes first), and the README has no fewer whole `setup.ts` starts than were counted (`README_SETUP_STARTS`). `builtStarts`: no template in code names one of the nine in the `${…}` right after `bun`. Until now the check read a two-flag form alone.
- **The README and the design page.** Twelve `setup.ts` commands carry the flags; one sentence says the nine that refuse, and that a command named in a sentence without `bun` is a name. Where the README gives the order to rotate under the schedule, one more sentence gives a named command whole (review pass 2).

**Why.** PR 1 left these two out by name. `setup.ts` is the command with the most reach on the machine: it writes the keys' files, moves the install, and loads the launchd job. With PR 2a it also runs `bun install`, and names itself with the flags in the mend a run's refusal gives and in `verify`'s `packages:` line. A README that gave it bare beside those taught two ways to start one file.

**Held.**
- `setup.ts --self-check`, 350 rows (340 before): `startRefusal` with each flag gone, over the eight commands, no command and an unknown one, and on `dirs` with three flags that are not the three and with none; the usage word for word; and the command's own block started for real in children, on a home of the check's own: `dirs` with no flag, with one flag, with each flag gone, and with `--self-check` after it exits 2 on the check's words and the usage and makes nothing; with the three the same `dirs` makes the directory.
- `run-check.ts --self-check`, 753 rows (745 before): `main` on a stand-in probe; `suites.ts` started for real with no flag, and with each one gone, and an argument that is no `--probe`; and its last line read as text.
- `start-flags-check.ts --self-check`, 29 rows (24 before): the reading on 34 made-up lines, with the count of refused starts each gives; each of the nine read by its name; the nine held to the directory's own started files, each with its first line and no word but a `--self-check` or a `--help` taken bare; and, from one reading of 67 files, no refused start among 59 and 16 whole `setup.ts` starts in the README, where the row asks for 16 or more.
- `tick-check.ts --self-check`, 123 rows: the tick's line with the flags.
- 71 mutants in a private clone, the author's: 69 fail the check each is aimed at. Two pass it as built to, each showing what else holds the thing: the tick's line bare with the reading of built starts taken out (`tick-check.ts`'s own row fails it), and a README command rewritten in a form that is not read with the floor put back to 13 (the floor at 16 fails it). `setup.ts`'s and `start-flags-check.ts`'s self-checks pass in a Linux container too.

**Review passes.** Pass 1 had two readers, each in a clone of its own: the operator following every documented command, with an audit of each sentence, and an adversary on the refusal and the reading, with 86 mutants of its own. Pass 2 had two more: a reader of the release's three notes of this ticket, who rehearsed the upgrade on installs made by each earlier commit's code and audited each sentence and count, and an adversary on pass 1's own changes, old reading against new, with 73 mutants of its own.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The tick's own refusal printed `bun <install>/…/setup.ts verify` with no flag, a line this change refuses; the new reading did not see it, the path being built in code | walkthrough, run-it | The line carries the flags; `builtStarts` reads a template that names one of the nine right after `bun` |
| 1 | The reading saw a start with no flag at all and the older one a start with the first two: a start with one flag, with two others, through `bun run`, by a quoted path or after two blanks was read by neither. It let `--help` be for files that have none; three of the nine names, each with a hyphen, were read under no row; and with the README spoiled and the real files unread every row passed | run-it, mutant | Turned round: every start of the nine carries the three, or is one the file takes with none, by the file. One reading gives the refused starts and the count of whole ones, so "none found" has a floor |
| 1 | No row started `setup.ts` with no flag at all, the form the README gave, nor with `--self-check` after a command; `startRefusal` was tried on two-flag arrays alone; the usage was compared with itself | mutant | Four more children; rows for three flags that are not the three; the usage written out |
| 1 | `suites.ts --probe` as a command was held by no row, only its function: an entry line that passed other flags, or none, passed. A real start could not be tried safely, the arguments being read first | mutant | The flags are asked first, as `setup.ts` asks; a row starts the file with an argument that is no `--probe` |
| 1 | A refusal named the flags and not where they go: given after the file, it named the three the operator had just typed | walkthrough | The usage follows the refusal, in `setup.ts` and in `suites.ts` |
| 1 | The two earlier notes of this ticket give three `setup.ts` lines with no flag, and ship in the same release | walkthrough, run-it | Said in this note's Upgrading, with the lines to run |
| 1 | "having done nothing": a refused start had read the `.env` and run a `bunfig.toml`'s preload before the refusal, and left Bun's cache under its home, which the row did not see | run-it | "having run no command", with what that is; the children keep Bun's cache out, and the row asks that the home is empty |
| 1 | Seven sentences wider than the code: "every command below is shown with the three", "every command the README gives", "names itself, with the flags, in every refusal a run prints", the design page's list of seven | cold-read | Reworded |
| 2 | A whole or an excused start hid a bare start after it on its line: the reading took the 60 characters after a start, the next start among them | mutant | What follows is looked at and not taken; two lines of the table |
| 2 | The row that held `REFUSING` asked only that the file writes the word, as every option is written: `suites.ts` listed with `--probe`, the README giving that command bare, passed | mutant | Each listed word is a `--self-check` or a `--help` (`BARE_WORDS`) |
| 2 | The README's floor had slack, 13 asked and 15 there: one command rewritten bare in a form not read (a `./` in the path, a quoted `"$PWD"` before it) passed | mutant | The floor is the count (`README_SETUP_STARTS`); the path is read with a `//`, a `./` or a quoted word before it |
| 2 | Pass 1's turn-round refused starts that work, a period, bracket or comma after `--self-check`, and no longer read a start at a sentence's end, the period after the file | run-it | The word after the file ends at punctuation; a period after the file ends a sentence, and `<file>.bak` is another file |
| 2 | Half of `builtStarts`' condition held nothing, and it reads one shape; `refusedStarts` was held by no row, the real row using a copy of it; nine pieces of the reading's pattern were held by no line | mutant | The clause gone and the shape said; the table asks the function's own count and the real row calls it; fourteen more lines |
| 2 | A row started `suites.ts` for real with the three flags and an argument that is no `--probe`: one line of `main` stood between that child and podman, and three sentences said no probe could start. No row held the arguments' half of the file's own line | cold-read, mutant | That start is gone; the line is read as text; said below |
| 2 | The release prints this ticket's three notes under three headings; "the two earlier notes" named no place and no order, and "from a checkout that holds this change" was a condition to guess at | walkthrough, run-it | Upgrading names the headings and says `schedule` first |
| 2 | Where the README gives the order to rotate under the schedule it names its commands, and calls a printed name "the command" | walkthrough | One sentence there gives a named command whole |
| 2 | The usage's last line is a bare start, under a refusal that asks for the three | cold-read | The line says the self-check alone needs no flag |
| 2 | Eleven sentences wider than the code or miscounted: a mutant said to pass that its own parenthesis says fails, three children for four, "`setup.ts`'s path and `verify`" for lines of eight commands, 45 names for 46, "none is written today", the tick left out of those that refuse a risky environment | cold-read, run-it | Reworded and recounted; a stray line of a docblock removed |

**What this does not hold.**
- No row starts any command but `dirs` for real: under a mutant that drops the refusal a child of `verify`, `checkout`, `schedule` or `install` would act on the machine. The block asks once, before any command.
- No row starts `suites.ts` for real with the three flags: one line of `main` would stand between that child and podman. With the three, `main` is held on a stand-in probe, and its own line by the starts with a flag gone.
- The refusal is no boundary. Bun has read the `.env` and the `bunfig.toml` before any code of the runner's runs; the flags are what keep them out, and the refusal makes a start without them fail aloud.
- `setup.ts` reads its environment unchecked: a `BUN_OPTIONS` that preloads a file reaches a start that has the three flags. The dry run, the live run, the tick and the report refuse such an environment (`riskyEnv`); `setup.ts` does not, and did not before. Not this change's, by the maintainer's choice (2026-12-18): SMD-5508.
- The check takes each flag's presence for its effect, as for the other seven: SMD-5382.
- guard.ts's docblock still says seven commands refuse, and that `setup.ts` and `suites.ts --probe` don't check. guard.ts is a probed file: a word changed there costs a probe sweep, and SMD-5382 will open it.
- A command named in a sentence without `bun` before it (`setup.ts checkout`) is a name and is not read: 46 in the README (62 places give `setup.ts` and one of its eight commands, 16 of them whole starts). The reading is of the forms these files are written in and is no parser of a shell line. Not read either: a start with no path (`cd` there first; limits.ts and probes.ts tell of three so, in comments), one with a line break or an option's value as a word of its own between `bun` and the file, one that is not the word `bun` (`bunx`, a variable), a path with a blank in it, and a file named in another case or without its `.ts`. What follows a `--self-check` or a `--help` is not read.
- `builtStarts` reads one shape, a file named in the first `${…}` after `bun`. The flags given short, the file by a constant or a concatenation pass it: what a built start prints is held by a row of its own file's check, the tick's by `tick-check.ts`.
- `REFUSING`'s list of what each file takes with no flag is written by hand. A row holds that each word is a `--self-check` or a `--help` and one the file writes; that the file takes it bare is held for `setup.ts`'s `--help` alone, which it refuses. The floor under the README's starts is a number to raise with a line added.

**Not taken.**
- The whole of `setup.ts`'s command block as a function with its reads and writes injected: the block's commands each call a function the self-check already drives, and the refusal is the one line before them.
- A `--help` for `setup.ts`: a start with no command gives the usage, once it has the flags, and a refused start gives it too.
- The line the operator typed, printed back with the flags put in: a key typed as an argument by mistake would be echoed, and the shell's redirect is no part of what the command sees.
- Each of the README's 46 named commands written out whole: one sentence says how a name is typed, and one more where the order matters.
- A sentence in the refusal for flags typed after the file: the usage under it shows where they go.
- Each file that lists `--help` started bare with it, five children: the list can name the two words alone, the three files that take neither write neither, and `setup.ts`'s `--help` is a line of the table.

**Follow-ups.** SMD-5382: a later flag that undoes one of the first two. SMD-5374: the state machine, loaded through `loadPackaged`. SMD-5508: `setup.ts` refusing a risky environment as the dry run does, and the same question for the probes and `suites.ts --probe`.
