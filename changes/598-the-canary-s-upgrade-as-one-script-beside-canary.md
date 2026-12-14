# 598. The canary's upgrade as one script beside `canary.sh` — the guards, the tree, the dump and the checks that hand-written scripts carried, held to `canary.sh` and to git by a suite (SMD-4605)

**What changed.**

- **`deploy/canary-upgrade.sh [options] TARGET`.** Steps 1 to 3 fetch main's remote, and otherwise make and change nothing; a refusal there says "nothing was changed" and exits 2:
  1. It finds the canary as `canary.sh names` gives it for the env file, reads its api's commit stamp, fetches main's remote and resolves the target (a sha, a name git resolves, or `main`). Where the api, the MCP server, the coordinator and the GUI all run the target from a clean tree there is nothing to upgrade: step 7's checks are made, and that is all. An api at the target beside a service that is not, or that is stopped, is an upgrade that did not finish, and is gone on with.
  2. It refuses a target that does not contain the commit the api's stamp names, or any other service's (one whose stamp names no commit is not held), one `origin/main` does not contain (`--main`), and, with `--from` (the canary's commit, a tag on it, or its whole stamp), a canary that runs something else. A canary whose api already runs a clean build of the target is not held to `--from`.
  3. It says what the target brings (the first-parent commits, the migrations added, how much `deploy/` changed) and reads what the upgrade needs: a tree already there must be this repository's worktree at the target, without changes, readable by others in all git does not ignore; the canary's Postgres must answer, and its ledger must not be past the target's last migration, as an upgrade to a newer commit that failed after its migration leaves it. `--plan` ends there, at the first refusal or with none.
  4. It makes the tree, a detached worktree `canary-<first 7>` beside the tree the canary runs from (`--trees`), under umask 022.
  5. It dumps the canary's database, 0600 (`--backups`; a directory it makes for the dump is 0700), and reads the canary's stamp again: one another session moved meanwhile is left alone.
  6. It runs the tree's `canary.sh up --no-refresh` with the env file and the runtime, under umask 022, without the shell's `OB1_GIT_SHA`.
  7. It checks that the api, the MCP server, the coordinator and the GUI (where there is one) are each in the running state, which a container between two restarts is not, each built from the target's clean tree; that the ledger's highest migration is the target's last; that there are no fewer thoughts; and that the coordinator has stamped its row (`heartbeat:coordinator`) as this container, saying, where it holds a relay to the host's slot broker, that the broker answers. The row is one not ended and under three minutes old, read up to thirty times two seconds apart, and once where the canary was already there or the `up` failed.
- **Where it stops, it says what it left.** From step 4 until the `up`, a stop says "This run changed nothing of the canary's", names a tree this run made and a dump it wrote, and exits 1; a failed or empty dump is removed. A `canary.sh up` that fails is said with its status, the tree and the dump, step 7's checks still run, and the exit is 1 whatever `canary.sh`'s was (130 aside). A Ctrl-C, a TERM or a HUP is said, before and during the `up` with the tree and the dump this run left, and exits 130, once the command in hand has ended: before the `up` a dump half written is removed, a second signal or none; during it `canary.sh` answers, and no check follows; during the checks the message says whether the `up` had ended well. A signal sent to the script alone during an `up` that then ends well is said as that, with the checks owed.
- **`--redo`** runs the tree's `canary.sh up` again though every service already runs the target: for an `up` that failed at its end, once its cause is mended. The messages that point at it name the commit to give, what it needs (the api's container, Postgres up), and the tree's own `canary.sh up --no-refresh` where those are missing.
- **A stamp is read as what `git describe` gives:** a sha, a tag, or tag-N-gSHA by its sha, each compared as a commit. A branch's name or `HEAD` is no stamp. Seven digits and a bare tag are taken for the target's commit.
- **`--sql FILE`** runs a census before and after, with `--sql-var` as psql variables, in a read-only session (`default_transaction_read_only`), which FILE itself could turn off.
- **The canary is `canary.sh`'s.** Its project comes from `canary.sh names`; `--runtime`, `--stable-project` and `--canary-env-file` are handed to it. Its containers are found by the two labels `canary.sh` filters on, a stopped one too, never a one-off `compose run`. Of a container's environment the script prints the commit stamp alone.
- **git is asked of this repository and the tree,** whatever `GIT_DIR` or `GIT_WORK_TREE` the caller's shell holds; no `head` ends a pipe under `pipefail`.
- **`deploy/test-canary-upgrade.ts`**, in CI's repo-consistency job and `db/ci-parity.sh`. `scripts/check-consistency.ts` check 13 now reads the script too: it must take the canary's project from `canary.sh names`, and may not name `compose.yaml`'s.
- **`deploy/README.md`** has the steps under "A canary beside the stack"; `MAINTAINING.md` names the script with the maintainer tooling and beside the soak.

**Why.** The script and its suite are maintainer tooling, outside the version contract: no release attaches them or builds them into an image. `canary.sh up` brings a canary level with the checkout it is run from (SMD-3155). Moving it to a newer commit of main had no script in the repo and no written steps. On the maintainer's Mac each upgrade was a script written for its two commits: 21 `~/.cache/canary-<sha>/` directories by 2026-11-28, folded that day into one local script, which this is a port of. What those had learned lived only there: stop when another session has moved the canary; refuse a rollback; make the new tree under umask 022; dump the database first; check every service after, not the api alone.

**Held.**

- **The suite, 1,374 assertions in two parts**, its rows run several at once, each run of the script in a sandbox of its own whose path holds a space.
  - **With a stub runtime and a stub git** that answer only a call of the exact shape they know (the runtime's `compose` arm aside), for the repository or the tree it must be asked of: the refusals of steps 1 to 3 with no tree, no dump and no directory for one; the stops after them with exactly what was left; the tree 0755 and 0644 and `canary.sh` run under 022 under a caller's 077; the dump 0600 and a directory made for it 0700 under a caller's 022; the order of the fetch, the target, main's check, the database reads, the tree, the dump and the `up`; a `canary.sh up` that refuses, fails midway and fails at its end, with a re-run after the midway failure (`--from` kept, `--redo` added) and after the failure at its end (the same command, and with `--redo`); a ledger past the target and a service at a newer commit, refused, and the guards of steps 2 and 3 under `--redo`; a signal during the fetch, while git makes the tree, during the dump (once and twice), during the `up` (to the group, and to the script alone) and during the checks after a good `up`, a failed one and none; each check after; the coordinator's row read thirty times two seconds apart; the census. Part 1 needs no `.git` in the checkout.
  - **With the git on PATH**, on a scratch repository made there with merges, tags, a renamed migration, a side branch and a hook: a stamp of seven digits and a stamp that is a bare tag taken for the target's commit, and a branch's name refused as a stamp; a migration renamed between the two commits listed under its new name; a rollback, a side branch and an unknown commit refused; a tree removed by hand, which git refuses to make again, and one a hook fails after it is made; a tree at another commit, with an untracked file the repository's settings hide, with a directory others cannot enter; a private directory git ignores, which is let be, and one of 3,000 files within 20 s (part 1 counts the one question of git); a tree reached by a link; a plain directory inside the checkout, and another clone, where the tree would be; a remote that cannot be fetched.
  - **`canary.sh`'s own.** The real `canary.sh names` runs in every run past the argument checks but one, which puts a `names` that prints no canary in its place. In part 1's first row the arguments the script hands the target tree's `canary.sh` are given to the real one, which takes each; one it does not know is refused by name.
- **Mutants: 299 of the script, all killed on the two files as pass 4 committed them** (`59fe122dc`; kept with their checksums). 37 make each of its refusals and stops go on instead, one at a time; 93, 65 and 64 are those of pass 1's, pass 2's and pass 3's sets that still apply to the script as it is; 40 were written for pass 4, among them earlier ones written again for its new text and those a reviewer's own surviving mutants asked for. Pass 3's runs, before these, left seven survivors over three runs: conditions the script did not need, a helper around `umask` that hid a redundant setting, and a suite row whose sentence matched two refusals; all went. After the tidy read's fix and its tidy-ups, the 23 beside what those touched were run again on the committed files and killed: one was added for the fix, and one it made pointless left the set. The half the fix adds has no mutant a row kills, since no row can land a signal in those few lines. The mutants run at review, not in CI.
- **On Linux:** the suite three times in `oven/bun:1.4.3` with git added, 1,361 passed each time: as root there, the two rows that need a directory the caller cannot enter are left out.
- **On CI's runner** the first run failed one row and passed the rest, those two among them. With its stub gone, "podman alone on PATH" found the docker the runner keeps in `/usr/bin`, which neither the Mac nor the Linux image has. That row's PATH now holds no docker and no podman of the system's; the failure was reproduced, and the fix held, in the Linux image with a `docker` put in `/usr/bin`.
- **Against the dogfood brains, reads only:** `--plan main` on the canary under podman, at pass 4's commit (14 commits and migration 155 between `9ba37663` and `7cebf0f8`, its counts read, no tree made), and again by the script as committed, the canary by then upgraded to main's head by another session: step 7's checks of a canary already there, on the real runtime (four services running at `1e8d3d16`, the ledger at its last migration, the row stamped and its broker answering), and the script's question of the coordinator's row, copied into a probe, on the canary's and stable's Postgres (`up` for each container's own host name, nothing for another's). Past the plan, the script has run against a stub runtime alone, and on no CI runner yet.

**Review passes.**

| Pass | Finding | Caught by | Fix |
|---|---|---|---|
| 1 | "Already there" was the api's stamp alone: a re-run after a failed `up`, the coordinator still stopped, said nothing to upgrade | cold read | 529de1a8f |
| 1 | The check after matched nine digits of the target in the stamp: a seven-digit stamp or a bare tag failed a good upgrade | run-it | 529de1a8f |
| 1 | A failed `canary.sh up` ended the script with its status and no word of its own; its exit 2 read as nothing changed | cold read | 529de1a8f |
| 1 | Four refusals said "nothing was changed" after the tree was made | run-it | 529de1a8f |
| 1 | `--plan` passed where a tree already there or an unreadable database would refuse the upgrade | run-it | 529de1a8f |
| 1 | The stamp was read once: a canary another session moved during the tree and the dump was upgraded over | cold read | 529de1a8f |
| 1 | `--from` matched any part of the stamp, and refused the canary's own full sha as moved | run-it | 529de1a8f |
| 1 | The broker was asked of a coordinator that holds no relay, and a good upgrade exited 1 a minute later | cold read | 529de1a8f |
| 1 | A failed fetch, a tree git would not make and an unreadable ledger ended it with the command's status and no message | run-it | 529de1a8f |
| 1 | A failed dump stayed under a good one's name, and its directory was made 0755 | run-it | 529de1a8f |
| 1 | A migration renamed between the two commits was not listed | run-it | 529de1a8f |
| 1 | A one-off container could be read for a service, and a stopped canary read as none | cold read | 529de1a8f |
| 1 | The tree's readability was a look at two paths; the census ran in a session that could write | cold read | 529de1a8f |
| 1 | The shell's `OB1_GIT_SHA` reached `canary.sh`; with no `HOME` the script died on an unbound variable | run-it | 529de1a8f |
| 1 | The suite's git answered any `diff`, `status` or `HEAD` and knew nine-digit shas alone: 41 of the 57 mutants a reviewer ran survived | mutant | 529de1a8f |
| 1 | "Each guard has a mutant" held for 7 of 19 refusals: a sweep of every refusal and stop found three with no row | cold read | 7b59e97f3 |
| 2 | The same command again did not finish an upgrade: `--from` refused it, or it said nothing to upgrade after an `up` that failed at its end | run-it | 277192c76 |
| 2 | A plain directory inside the repository's own checkout, or another clone, passed for the target's tree; so did a tree whose state git could not read | run-it | 277192c76 |
| 2 | A Ctrl-C during `canary.sh up` did not end the script: it made the checks and waited a minute | run-it | 277192c76 |
| 2 | The broker's question was guessed from the coordinator's settings, and still asked where no relay is held; a coordinator in restart backoff read as running | cold read | 277192c76 |
| 2 | A stamp that is a branch's name or `HEAD` was read as that ref | run-it | 277192c76 |
| 2 | `--backups` naming a directory that cannot be entered sent the dump to `/` | run-it | 277192c76 |
| 2 | A tree git made and then failed on was not named as left; the shell's `GIT_DIR` turned git to another repository | run-it | 277192c76 |
| 2 | The readability check counted what git ignores, and advised `chmod -R` | cold read | 277192c76 |
| 2 | A canary stood up with `--stable-project` or `--canary-env-file` could not be upgraded | cold read | 277192c76 |
| 2 | "The canary is as it was" was printed of a canary that had moved | cold read | 277192c76 |
| 2 | The GUI runs the same image as the api and was in neither the "already there" check nor step 7's | cold read | 277192c76 |
| 2 | 20 of the 30 mutants a reviewer ran survived: no row ran a command again after a failure, sent a Ctrl-C, or held a path with a space | mutant | 277192c76 |
| 2 | Two suite rows were not awaited, so a late failure passed the suite; it failed under a caller's umask of 077 and on a path holding `-dirty` or `origin` | mutant, run-it | 277192c76 |
| 3 | The rollback guard was the api's commit alone: after an upgrade to a newer commit failed between its migration and the api, an older target's tree ran on the newer schema | run-it | d2e0332b4 |
| 3 | A Ctrl-C during the checks said the canary was upgraded after an `up` that had failed, and of a canary already there | cold read | d2e0332b4 |
| 3 | `--from` was waived for a build of the target from a tree with changes | cold read | d2e0332b4 |
| 3 | A coordinator whose container gave no host name passed step 7 in silence | cold read | d2e0332b4 |
| 3 | A second signal while the first was answered left the half-written dump and said nothing | run-it | d2e0332b4 |
| 3 | A signal while git made the tree left a tree and named none | run-it | d2e0332b4 |
| 3 | A TERM or HUP to the process group ended the script before `canary.sh` had ended | run-it | d2e0332b4 |
| 3 | The readability walk asked git once for each path (113 s for 8,000 ignored files), skipped a tree reached by a link, and passed a tree where git could not answer | run-it | d2e0332b4 |
| 3 | The messages pointing at `--redo` named no commit and not the Postgres it needs; one line spoke of the ledger before it was read | cold read | d2e0332b4 |
| 3 | The real-git row for a renamed migration passed with renames followed | cold read | d2e0332b4 |
| 3 | Part 1 of the suite failed 118 assertions in a checkout without `.git` | run-it | d2e0332b4 |
| 3 | 13 of the 15 mutants a reviewer ran survived: no row sent a TERM, a HUP, or a signal outside the dump and the `up` | mutant | d2e0332b4 |
| 4 | A signal sent to the script alone during an `up` that then ended well was reported as an interrupted `up`, with advice to run it again | run-it | 59fe122dc |
| 4 | The running state was read from a flag a container between two restarts also carries: a GUI in a restart loop passed | cold read | 59fe122dc |
| 4 | A re-run after an `up` that failed at its health wait was not called an upgrade that did not finish | run-it | 59fe122dc |
| 4 | The coordinator's row was taken up to five minutes old, past the brain's own three for a stale one | cold read | 59fe122dc |
| 4 | The messages pointing at `--redo` named a tree where none had been named, one of its two needs, and a way out without its arguments | cold read | 59fe122dc |
| 4 | 10 of the 15 mutants a reviewer ran survived: no row held the guards of steps 2 and 3 under `--redo`, the checks under `--plan`, or a signal in steps 1 to 3 | mutant | 59fe122dc |
| 4 | Five interrupted runs were not held to `sound`; a real-git assertion named a rename its row cannot show | cold read | 59fe122dc |
| tidy | After a failed `up`, a signal in the few lines before the checks was answered as an `up` that ended well | cold read | 9488dc39a |
| CI | The suite's row for podman alone on PATH found the runner's own docker in `/usr/bin` once its stub was gone | automated | e79f6ec54 |

**Not taken.**

- **A real upgrade with this script.** The canary's lifecycle is the maintainer's to run; the ticket stays open on it.
- **Removing the tree the canary ran from before.** That needs its own in-use check.
- **A dump taken after the canary's writers stop.** `canary.sh up` stops them inside its own run; the script's header says what the dump therefore lacks.
- **Health beyond the running state for the api, the MCP server and the GUI.** `canary.sh`'s own smoke speaks for the first two where its `up` exits 0; the coordinator's is its row. A GUI that restarts in a loop is caught where the one read finds it between two restarts, and not otherwise.
- **A held pass read from the coordinator's row.** The row names a pass the coordinator holds, and step 7 does not read it: after an `up` that failed for one, the same command without `--redo` finds nothing to upgrade and every check holds.
- **A target held to main's first-parent line.** A commit main contains is taken, a merged branch's own among them.
- **`--` and `--option=value`.** `canary.sh` takes neither.
- **Earlier commits' bodies,** left as they are. `529de1a8f` tags six findings of a reading `walkthrough` (`cold-read` by `MAINTAINING.md`, as the table has them) and says 41 of 60 mutants where the logs show 41 of 57. `7b59e97f3`'s "all 28 are killed" has no kept log. `d2e0332b4` says a signal is answered "in every step" where its rows covered steps 4 to 7 (pass 4 added the fetch's), counts 118 "rows" that are assertions, and its paragraph on the texts carries no tag.
- **A lock against two upgrades at once.** `canary.sh up` holds none; `deploy/README.md` says so.
- **A coordinator's row an earlier process left unended.** After a coordinator was killed, not stopped, step 7 fails until that row is stale; the message says so, and the same command again passes. A coordinator that restarts in a loop and stamps at each start passes.
- **The walk's prune of `.git`** has no suite row: a worktree's `.git` is one file, made readable with the tree.
- **Inputs a checkout of this repository does not hold:** a file name with a newline in the tree, submodules, a branch named like a sha.
- **The fresh-network fault** an upgrade can meet on podman machine is SMD-2929's.

**Tidied while the files were open.** 46 items of three tidy readers and mine, in one commit after the fix above: comments that had drifted from their code or gave a wrong reason, lines past the wrap, an initialiser moved to its use, a parameter no caller passed, a row under the wrong banner, and sentences here and in `deploy/README.md` said twice or loosely. No behaviour changed.
