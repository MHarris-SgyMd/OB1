# 610. The agent runner's bare-repository markers are written never through a symbolic link — `writeMark` wrote through one (SMD-4743)

**What changed.**

- **`live-run.ts` `writeMark`** writes through `session.ts`'s `writeNoFollow` (`O_NOFOLLOW`, created `0600`) in place of `writeFileSync`, inside its try as before, so a write through a link at `RUNNER_MADE` or `SWEEP_PENDING` is a problem the run reports (`ELOOP`), not a throw. It truncates and keeps an existing file's mode, as `writeFileSync` did.
- **`session.ts`** drops its private `appendNoFollow` and appends its stream and stderr records with `guard.ts`'s `appendLog`, whose body was the same seven lines. `appendLog`'s docblock and the README's helper list name both users.
- **Hashed into the probe stamp:** `guard.ts` and `session.ts` changed (`profile.ts`'s `PROFILE_FILES`), so the stamp is void once the install moves to this commit: run the sweep again from the install.

**Why.** `writeMark` followed a link where `session.ts`'s record writes refuse one. The markers live in the runner's own `repo.git`, which nothing untrusted writes (bundles come in through git), so this is consistency, not an exploitable hole.

**Held.** `live-run.ts --self-check`: a link planted at a fresh bare repository's `RUNNER_MADE` makes `ensureBareRepo` report an `ELOOP` problem naming it, and a link at `SWEEP_PENDING` stops `sweepBareRepo` before any ref is deleted; each link's target stays unwritten (mutant: `writeMark` back on `writeFileSync` — both cases fail, and only they). The agent-runner self-checks `dry-run.ts`, `probes.ts`, `setup.ts` and `live-run.ts` pass. The probe sweep, run from this branch on the pinned Claude Code 2.1.329 into a scratch state directory: all 35 probes pass and a stamp is written there (the brief probe, outside the stamp, needs a model and was not run). The install's own stamp is untouched until the install moves to this commit.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | The link case held only the target unwritten, for `RUNNER_MADE` alone: the problem's text was met by any failed write, and the sweep's marker had no case | cold read | `d220463ae` |

**Not taken.** Four more runner writes follow a link: `install.ts`'s `TIDY_PENDING` marker, the session config directory's `CLAUDE.md`, `bot.gitconfig` and the probe stamp. The marker reads (`existsSync`) follow one too. The ticket's Work named `writeMark` alone, and the maintainer kept it there (2026-12-01): SMD-4773 takes the rest. `bundle.ts`'s and `setup.ts`'s writes differ on purpose (a streamed, fstat-checked source with an `O_EXCL` destination; an lstat-checked temp-then-rename secret). `claims.ts`'s token write is SMD-4294's. SMD-4741 moves `writeMark` into a `bare-repo.ts`; whichever lands second carries this change.
