# 611. The agent runner's last link-following writes and its marker reads refuse a symbolic link (SMD-4773)

**What changed.**

- **`session.ts`:** `writeNoFollow` takes an optional `mode` for a new file (default `0600`; an existing file keeps its own, as before), and `markerAt` says what sits at a marker's path with its link not followed: nothing, a plain file, or something else (a path it cannot check among them: it never throws, as `existsSync` never did).
- **The writes** go through `writeNoFollow`, each with the mode it had:
  - `install.ts`'s `TIDY_PENDING` (`0600`), inside its try as before;
  - `live-run.ts`'s config `CLAUDE.md` (`0666`, `writeFileSync`'s default, under the umask), `ensureConfigDir` now exported for its case;
  - `bot.gitconfig` (`0644`), now `writeBotConfig`, a problem the run refuses with rather than a throw;
  - the probe stamp (`0600`), now `probes.ts`'s `writeStamp`.
- **The marker reads** (`sweepBareRepo`'s `RUNNER_MADE` and `SWEEP_PENDING`, the install's tidy's `TIDY_PENDING`) use `markerAt`. Anything but a plain file is refused, naming the marker, before a ref is deleted (and in the sweep, before one is listed). Before, `existsSync` followed a link: one at `RUNNER_MADE` to any file that exists read as the marker, and a dangling one at a pending marker read as absent.
- **Hashed into the probe stamp:** `session.ts` and `probes.ts` changed (`profile.ts`'s `PROFILE_FILES`), so the stamp is void once the install moves to this commit: run the sweep again from the install.

**Why.** SMD-4743's review found these writes still followed a link, and the reads with them. All sit in the runner's own state or install, which nothing untrusted writes, so this is consistency, not an exploitable hole. The runner writes its markers as plain files alone, so a marker that is anything else was put there by someone else: refused, as `ensureBareRepo` refuses a config key the runner never writes.

**Held.**

- **Self-checks.** `live-run.ts`: a link at `bot.gitconfig` is an `ELOOP` problem and its target stays unwritten, and the file is written `0644`; a dangling link at the config `CLAUDE.md` throws `ELOOP` and its target stays unwritten, and a written one holds the base commit's text at `0666` under the umask; a link at `RUNNER_MADE` to a file that exists is refused, and a link at `SWEEP_PENDING` is refused before a ref is listed (SMD-4743's case, updated: it was refused at the write). `probes.ts`: `writeStamp` refuses a link, and writes `0600` JSON. `setup.ts`: a link at the install's `TIDY_PENDING` refuses the move's tidy, saying to remove it (the next move would refuse again, so it does not say the next one finishes it), and its target stays unwritten. The mode cases compare under the process's umask, and `live-run.ts --self-check` passes under `umask 077`.
- **Mutants.** Each write back on `writeFileSync` (config `CLAUDE.md`, `bot.gitconfig`, `writeMark`, the stamp) and each read back on `existsSync` (`RUNNER_MADE`, `SWEEP_PENDING`, `TIDY_PENDING`) fails its case. One survives by design: `TIDY_PENDING`'s write back on `writeFileSync`, since the read refuses the link before the write is reached; `writeNoFollow` there only covers a link put down between the read and the write. `SWEEP_PENDING`'s write is `writeMark`, whose mutant SMD-4743's first-run `ensureBareRepo` case catches (the new `RUNNER_MADE` read case refuses before `writeMark` is reached). The config `CLAUDE.md` at `0600`, and a tidy refusal that says the next checkout finishes it, each fail their case too.
- **Runs.** Every agent-runner self-check (`dry-run.ts`, `probes.ts`, `setup.ts`, `live-run.ts`) passes. The probe sweep, run from this branch on the pinned Claude Code 2.1.329 into a scratch state directory: all 35 probes pass, and its stamp is written through `writeStamp`, `0600` (the brief probe, outside the stamp, needs a model and was not run). The install's own stamp is untouched until the install moves to this commit.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | The `bot.gitconfig` mode case compared to `0644` outright, and failed under a restrictive umask | run-it | `cabcd64f2` |
| 1 | A marker that is no plain file was refused with the tidy's usual "the next `setup.ts checkout` finishes it", which it would not | cold read | `cabcd64f2` |
| 1 | `markerAt` could throw (`ENOTDIR`, `EACCES`, a looping parent) where `existsSync` never did; it answers "other" instead | run-it | `cabcd64f2` |
| 1 | The config `CLAUDE.md`'s mode had no case: a `0600` mutant lived | mutant | `cabcd64f2` |

**Not taken.** The config `CLAUDE.md`'s read (`existsSync`) still follows a link to a file that exists, and the session loads it as its user memory: the config directory is made by the run, and the write side is what the ticket named. `live-run.ts`'s commit-message file and `probes.ts`'s per-probe fixtures write into fresh temporary directories the run or probe made.
