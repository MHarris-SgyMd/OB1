---
type: security
bump: minor
tickets: [SMD-5376]
migrations: []
---

## Changelog

The agent runner's `setup.ts`, for every command but its self-check, and `suites.ts --probe` must now be started with the runner's three flags, `--no-env-file --config=/dev/null --no-install`, and refuse a start without them, having done nothing. Both are started by hand, from wherever the operator stands: without the flags Bun reads a `.env` and a `bunfig.toml` there, which can load code, and fetches from the registry a package it can't find. `setup.ts` places the runner's keys and moves its install.

**Upgrading:** Every `setup.ts` command is now `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/setup.ts <command>`; the README shows each so. A start without the flags exits 2 and names them, so a note or a script of your own that calls `setup.ts verify`, `checkout`, `schedule` or `install` needs them added. `setup.ts --self-check` is as it was. No probed file changed, so the install's move to this change needs no probe sweep, and the launchd job, which starts the tick, is untouched. No image carries the agent runner and no release attaches it, so this is a removal outside the version contract, as PR 1's was (SMD-5376).

## Record

`setup.ts` and `suites.ts --probe` refuse a start without the runner's three flags — the last two of the runner's commands to, and every command the README gives carries them (SMD-5376)

PR 2b of SMD-5376, its last. PR 1 (OB1 PR 1130) made seven commands refuse; PR 2a (OB1 PR 1150) put the first run-time package in the install.

**For whoever merges.** The type and the bump are PR 1's, which the maintainer chose there for the same kind of change: a start the README gave until now is refused. That it holds here too is the author's reading, to confirm. What changes for the operator is twelve README commands and any note of their own. Nothing changes for the launchd job.

**What changed.**
- **`setup.ts`.** `startRefusal(cmd, execArgv)`: null for `--self-check`, else the one check's answer (`startFlagsProblem`, guard.ts). The command's block asks it before it looks at the command, so a refused start has made no directory and read no key, an unknown command's among them. The usage is a function (`usage()`), each command with the three flags. The file gains the hashbang the other eight have.
- **`suites.ts`.** Its command is a function, `main(argv, execArgv, run, err)`: `--probe` is refused before the probe starts podman or a server on the host's loopback.
- **`start-flags-check.ts`.** A new reading, `bareStarts`: no file of the runner's, nor its design page, writes a command that refuses with no flag at all (`bun`, then the file's path, then anything but `--self-check` or `--help`). `REFUSING` names the nine files. Until now the check read a two-flag form alone, and `setup.ts`'s twelve README lines had none.
- **The README.** Twelve `setup.ts` commands carry the flags, and the sentence that said `setup.ts` is shown without them says the nine that refuse.

**Why.** PR 1 left these two out by name. `setup.ts` is the command with the most reach on the machine: it writes the keys' files, moves the install, and loads the launchd job. With PR 2a it also runs `bun install` and names itself, with the flags, in every refusal a run prints. A README that gave it bare beside those refusals taught two ways to start one file.

**Held.**
- `setup.ts --self-check`, 348 rows (340 before): `startRefusal` over the eight commands, no command and an unknown one, with each flag gone in turn; the usage; and the command's own block started for real in children, on a home of the check's own: `dirs` with each flag gone exits 2 on the check's words and makes nothing, an unknown command is told the flags first, and with the three the same `dirs` makes the directory.
- `run-check.ts --self-check`, 750 rows (745 before): `--probe` with each flag gone exits 2 and the probe, a stand-in, is not run; with the three it runs once and its exit is the command's.
- `start-flags-check.ts --self-check`, 27 rows (24 before): the reading on a made-up text, the nine files each naming the one check, and none of 67 files writing a bare start.
- The self-check still starts bare, as CI starts it: run so here, 348 rows.
- 23 mutants in a private clone: 22 fail a check, and one passes as built to (a README command written bare, paired with its reading removed). `setup.ts`'s and `start-flags-check.ts`'s self-checks pass in a Linux container too.

**What this does not hold.**
- No row starts a real `verify`, `checkout`, `schedule` or `install` without a flag: under a mutant that drops the refusal such a child would act on the machine. The block asks once, before any command, and the two commands the children start (`dirs` and one the file doesn't have) show that.
- The check takes each flag's presence for its effect, as for the other seven: SMD-5382.
- guard.ts's docblock still says seven commands refuse. guard.ts is a probed file: a word changed there costs a probe sweep, and SMD-5382 will open it.
- A command named in a sentence without `bun` before it (`setup.ts checkout`) is a name, not a line to paste, and is not read.

**Not taken.**
- The whole of `setup.ts`'s command block as a function with its reads and writes injected: the block's commands each call a function the self-check already drives, and the refusal is the one line before them.
- A `--help` for `setup.ts`: a start with no command gives the usage, once it has the flags.

**Follow-ups.** SMD-5382: a later flag that undoes one of the first two. SMD-5374: the state machine, loaded through `loadPackaged`.
