# 671. The deploy scripts' runtime pick and project read live in one deploy/lib.sh — canary.sh, tier.sh and canary-upgrade.sh carry no copies of their own (SMD-4335)

**What changed.** `canary.sh` and `tier.sh` each carried a copy of the same preamble. It now lives in **`deploy/lib.sh`**, five functions that read the script's `RUNTIME` and `HERE` and set `RUNTIME` alone:

- **`pick_runtime`:** docker where it is on PATH, else podman, for an empty `--runtime`; neither on PATH, or a `--runtime` that is not, is said and exits 2. The seven lines were the same in both scripts.
- **`read_project FILE`:** compose's rendering of a stub carrying compose.yaml's `name:`, over the runtime's compose and then either other one, compose's stderr dropped; it prints the project, or returns 1. This was `canary.sh`'s `read_project` and the loop inside `tier.sh`'s `project_of`, the same pipeline since SMD-3033 dropped `canary.sh`'s relay.
- **`project_where FILE`:** where that project came from, for a refusal that names it. It reads the shell's `COMPOSE_PROJECT_NAME`, as `read_project`'s compose does, so a script calls both before it unsets that, as `canary.sh` does.
- **`is_project_name NAME`:** the compose project-name test, `^[a-z0-9][a-z0-9_-]*$`, as a predicate.
- **`config_quiet FILE [PROJECT]`:** the `compose … config --quiet` command a refusal names. It came with SMD-3033, after the ticket was written; `tier.sh` printed the same command with its own `printf`.

**`deploy/canary-upgrade.sh`** carried a third copy of the runtime pick, the same seven lines. It came with SMD-4605, after the ticket was written, which names two scripts; on the maintainer's word it sources `lib.sh` too and calls `pick_runtime`. It reads no project of its own, as before: it takes the canary's from `canary.sh names`.

Each script keeps its own refusals and exit codes: `canary.sh`'s "could not read stable's project …" and "stable's project (…) takes a compose project name"; `tier.sh`'s `project_of`, now a call to `read_project` and its own sentence naming the flag, and its `valid_project`. `canary.sh`'s Python `project_of` and `names()`, in `deploy/canary-env.py` since SMD-4332, are left alone, as the ticket says: they answer other questions.

**Sourced as `forwarding.sh` is.** Each of the three scripts tests that `lib.sh` is beside it and that this bash parses it (`bash -n`) before the `.`, and otherwise refuses with exit 2 ("deploy/lib.sh is not beside canary.sh (in …), or this bash cannot parse it"). In `canary.sh` the test is what makes a refusal at all: under bash 3.2 a failed `.` ends it through its EXIT trap with status 0 (SMD-2929). `tier.sh` and `canary-upgrade.sh` have no EXIT trap at that point, and make the same test so that they say what is missing, where a failed `.` says only the shell's words. `canary.sh` makes its test beside `forwarding.sh`'s, before it reads its arguments, as it does for `forwarding.sh` on main. `tier.sh` and `canary-upgrade.sh` make theirs once their arguments are read, just before `pick_runtime`, so that where `lib.sh` is not beside them (run through a symbolic link from another directory, say), their `--help`, and the usage errors that came before the runtime pick on main, still answer as on main. A usage error that came after the runtime pick on main, such as `tier.sh`'s `--from-project` with `--from-network`, now comes after the test for `lib.sh` too.

**What a user sees.** Nothing, but two wording changes in `tier.sh`:

- where the shell sets `COMPOSE_PROJECT_NAME`, a refusal naming where the project came from says "COMPOSE_PROJECT_NAME in the shell, which wins over <file>", as `canary.sh`'s does, where it said "COMPOSE_PROJECT_NAME in the shell";
- the `config --quiet` command its project-read refusal names is `config_quiet`'s: the runtime quoted with `%q`, which changes nothing for `docker` or `podman`, and the checkout's compose.yaml as `$HERE/compose.yaml`, `tier.sh`'s own directory, where it was `$REPO/deploy/compose.yaml`. The two differ only where the script's directory, as `cd … && pwd` gives it, is not named `deploy`, such as a `deploy/` that is a symbolic link to a directory of another name, entered by its real path: there main named a path that is not there, and this branch names the file.

The three scripts and `lib.sh` are maintainer tooling, outside the version contract (MAINTAINING.md, "Versioning"), which now names `lib.sh` and `forwarding.sh` among the scripts under `deploy/`. Nothing is removed, so the change is a patch.

**Checks.** `scripts/check-consistency.ts`'s check 13 read `canary.sh` and `tier.sh` each for SMD-2873's stub on exactly one code line. It now reads `lib.sh` for that line, with `compose.yaml's open-brain"` its one allowed text, and reads `lib.sh`'s functions from its own definitions: the five the scripts call must be among them. It holds of `canary.sh` and `tier.sh` that each carries no stub of its own and calls `$(read_project "…")` on a code line; and of each of `canary.sh`, `tier.sh` and `canary-upgrade.sh` that it:

- sources `lib.sh` on exactly one code line (`.` or `source`, `"$HERE/lib.sh"` or `"${HERE}/lib.sh"`);
- calls `pick_runtime` as a statement of its own, and sets `RUNTIME` to no runtime of its own: `docker` or `podman`, on any code line, quoted or not;
- defines none of `lib.sh`'s functions, which would stand in for the shared ones after the `.`: `f()`, `f ()` or `function f` after a line's start, `;`, `&`, `|`, `{`, `(`, a `case` arm's `)`, or `then`, `do` or `else` as words of their own. Quoted text is taken out first, so a message naming one defines nothing and a `#` in one hides nothing. `! f()` and `time f()` are not read: no script writes one.

Any of `lib.sh`, `canary.sh` and `tier.sh` that is not there fails the check, where a missing `canary.sh` or `tier.sh` threw before. Check 46 (no pipe into `grep -q` under pipefail) read only a script that sets pipefail itself; it now also reads what such a script sources from beside itself (`. "$HERE/x.sh"`, or `source`, or `${HERE}`), so `lib.sh` and `forwarding.sh`, which run under their caller's pipefail, and fails if it does not reach those two. The suites that copy a script into a scratch tree copy `lib.sh` beside it: `deploy/test-tier-sh.ts`'s checkout, `deploy/test-forwarding-sh.ts`'s trees, and `deploy/test-canary-upgrade.ts`'s clone.

**Held.**

- **The ticket's Verify:**
  - `deploy/test-tier-sh.ts` passes 56 rows, 12 of them new: an env file no compose reads, refused naming the flag (`--project`, and `--from-project` for `--from-env-file`'s) and the command, with compose's words, which quote a throwaway value, dropped; a project that is no compose project's, from the file and from the shell, each with its where-from phrase; a `--runtime` not on PATH, neither runtime on PATH, and, with no `--runtime`, docker where both are on PATH and podman where it alone is; and `tier.sh` with no `lib.sh` beside it, or one with a merge's conflict marks, refused before any runtime call, its `--help` answering in each.
  - CI's canary steps: the rows of "The canary's refusals" that read or refuse pass with their texts unchanged, rehearsed on this Mac with `--runtime podman` (the `down` rows under a made-up stable project, with a stub `claude`).
  - `shellcheck -x -S warning` on `canary.sh`, `tier.sh`, `canary-upgrade.sh` and `lib.sh`, and `shellcheck -x` at every level on `lib.sh`, pass.
  - `scripts/check-consistency.ts` passes, and `scripts/`'s `tsc --noEmit`.
- **The other two suites:** `deploy/test-forwarding-sh.ts` gains two rows, `canary.sh` in a tree with no `lib.sh` and in one whose `lib.sh` holds a merge's conflict marks, each refused with exit 2, saying so (67 rows). `deploy/test-canary-upgrade.ts` gains four: `canary-upgrade.sh` alone in a `deploy/` of its own, and beside such a `lib.sh`, each refused with exit 2, saying so, and in each its `--help` and a usage error answering as they do with `lib.sh` (1,378 rows).
- **Main against this branch:** 18 calls of `canary.sh` and `tier.sh` that read or refuse, main's at `fde488096` and this branch's on the same throwaway files, outputs compared byte for byte:
  - 10 of `canary.sh`: `names` on a file naming no project, on one naming its own, on that one with `--stable-project`, and on it with the shell's `COMPOSE_PROJECT_NAME`; `names` on an env file no compose reads; a bad `--stable-project` and a canary's; `down` on two files compose cannot render; a `--runtime` not on PATH;
  - 8 of `tier.sh`: an unreadable `--env-file`, and `--from-env-file`; a bad `--project`; a `--runtime` not on PATH; both sides on one network; and the shell's project three ways.

  17 are the same; the 18th differs by the where-from wording above. And 8 calls of `canary-upgrade.sh` that refuse before anything is asked (no target, two, an unknown option, a `--runtime` not on PATH, `--help`, `--plan` with `--redo`, and `--help` and two targets through a symbolic link from another directory): all 8 the same.
- **Mutants:** 20 of the scripts, each killed by a suite:
  - in `lib.sh`, by `test-tier-sh.ts`: compose's stderr kept (killed by `test-canary-upgrade.ts` too); any name taken; the name test unanchored; either where-from phrase changed; the `--runtime` check dropped; neither runtime taken as docker; the `config --quiet` command without `-f` or without `--env-file`; an empty read taken as a project; podman picked before docker; podman never picked;
  - in `tier.sh`, by `test-tier-sh.ts`: the test for `lib.sh` dropped, or its `bash -n` dropped; the flag the refusal names fixed at `--project`; a podman-first pick of its own before `pick_runtime`;
  - in `canary.sh`, by `test-forwarding-sh.ts`: the test for `lib.sh` dropped, or its `bash -n` dropped. Without its `bash -n`, `canary.sh` under bash 3.2 ends with status 0 beside a `lib.sh` with conflict marks;
  - in `canary-upgrade.sh`, by `test-canary-upgrade.ts`: the test for `lib.sh` dropped, or its `bash -n` dropped.

  And 22 of the deploy files against `check-consistency.ts`, each failing it with its own sentence: the inline runtime pick back in each of the three scripts; a podman-first pick of its own, over three lines and quoted, in `tier.sh` and in `canary-upgrade.sh`; a `config_quiet()` after a quoted `"step #2"` in `tier.sh`; a `read_project()` in a subshell of `canary.sh`; a `pick_runtime()` in a `case` arm of `canary-upgrade.sh`, and a `read_project()` in one of `canary.sh`; `canary-upgrade.sh`'s own `pick_runtime` defined after the `.`, and its `.` commented out with a `pick_runtime` of its own; `lib.sh`'s `read_project` renamed; a `| grep -q` in `forwarding.sh`; `tier.sh` reading the project with `sed`, not `read_project`; `canary.sh` defining its own `read_project` after the `.`; `function config_quiet {` in `tier.sh`; an `is_project_name()` after a `then`; the `.` of `lib.sh` quoted away; `lib.sh` deleted; a `| grep -q` in `lib.sh`; `lib.sh`'s stub without `--env-file`; a stub back in `canary.sh`. Four controls pass it: a `function config_quiet-loud` in `tier.sh`, which is no `config_quiet`; `lib.sh`'s `config_quiet` written `function config_quiet {`; a message in `tier.sh` that says "to do pick_runtime() first"; and `canary-upgrade.sh` sourcing `lib.sh` as `source "${HERE}/lib.sh"`.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | No row held `canary.sh`'s `bash -n` of `lib.sh`: without it, a `lib.sh` with conflict marks ends any verb with status 0 under bash 3.2 | mutant | a `brokenlib` tree in `test-forwarding-sh.ts` (`5a616cc5c`) |
| 1 | Check 13 held only that the scripts source `lib.sh` and carry no stub, so a script reading its project another way, or defining its own `read_project`, passed | mutant | the check holds the `read_project` call and refuses a definition of `lib.sh`'s functions (`5a616cc5c`) |
| 1 | Check 46 never read `lib.sh`, which runs under its callers' pipefail | cold-read | check 46 reads what a pipefail script sources (`5a616cc5c`) |
| 2 | Check 13 never held that `lib.sh` defines `read_project`: renamed there, every project read failed and the check passed | mutant | `lib.sh`'s functions are read from its definitions, and the five called must be there (`5a616cc5c`) |
| 2 | Check 13's test for a definition took `function config_quiet-loud` for `config_quiet`'s, as `\b` ends a word at a `-` | mutant | the name must end at a space, `(`, `{` or the line's end (`5a616cc5c`) |
| 2 | Check 46 followed only `. "$HERE/x.sh"` alone on its line, so a file sourced with `source`, `${HERE}` or a comment after it would go unread | cold-read | all three are followed (`5a616cc5c`) |
| 3 | Check 13 never held that a script's runtime pick is `lib.sh`'s: the seven inline lines back in any of the three scripts passed | mutant | the check holds the `pick_runtime` call and refuses an inline pick (`5a616cc5c`) |
| 3 | Check 13's test for a definition missed one in a `case` arm (`*) pick_runtime() { … } ;;`) | mutant | a `case` arm's `)` starts a definition (`5a616cc5c`) |
| 3 | Check 13's test for a definition took a message naming one (`"to do pick_runtime() first"`) for a definition | mutant | quoted text taken out first (`5a616cc5c`) |
| 3 | `tier.sh`'s and `canary-upgrade.sh`'s test for `lib.sh` came before their argument parsing, so their `--help` and usage errors, run through a symbolic link, said the checkout was not whole | run-it | the test comes just before `pick_runtime` (`5a616cc5c`) |
| 3 | Check 13 took only `. "$HERE/lib.sh"` for the source line, where check 46 follows `source` and `${HERE}` too | cold-read | `source` and `${HERE}` taken (`5a616cc5c`) |
| 4 | `tier.sh`'s default runtime had no row, and check 13 took only main's one-line pick for a pick of its own: a podman-first pick before `pick_runtime` passed both | mutant | rows hold docker over podman and podman alone; the check refuses `RUNTIME` set to either (`5a616cc5c`) |
| 4 | Check 13's comment strip ran before quoted text was taken out, so a `#` in a string hid a definition after it | mutant | quoted text out before the comment strip (`5a616cc5c`) |
| 4 | Check 13's test for a definition missed one in a subshell | mutant | a `(` starts a definition (`5a616cc5c`) |
| 4 | Check 13 read `then`, `do` or `else` glued to a name as a keyword | mutant | the three read as words of their own (`5a616cc5c`) |

**Not taken.**

- **`tier.sh`'s `resolve_env` refusal** prints its own `config --quiet` command, with `$REPO/deploy/compose.yaml` and the compose that failed, unquoted. It is the environment read, not the project read the ticket shares.
- **A text check reads no flow.** Check 13 holds that `canary.sh` and `tier.sh` each call `read_project`, not that the call's answer is the one used: a script that called it and then overwrote the name another way would pass.
- **A shell `COMPOSE_PROJECT_NAME` that is no compose project's** is refused by compose itself before either script's name test, so with a real compose the "takes a compose project name" refusal is reached only from `--stable-project`, `--project` or `--from-project`. The suite reaches it through its stub.
