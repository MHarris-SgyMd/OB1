# 664. canary.sh stops printing compose's words about an env file — a broken line could print stable's password (SMD-3033)

**What changed.** `deploy/canary.sh` read an env file through compose in three places that passed compose's error text on:

- **`read_project`,** which reads stable's project from stable's env file. When every compose failed, it printed the last line of compose's stderr, kept meanwhile in a temporary file, `ob1-canary-project.XXXXXX`, which `read_project` removed but the EXIT trap did not, so an interrupt there could leave it. Compose's stderr now goes to `/dev/null`, there is no temporary file, and the refusal ends "name it with --stable-project, or run `<runtime> compose --env-file <file> -f <checkout>/deploy/compose.yaml config --quiet` to see compose's reason".
- **`up`'s read of the canary's configuration** (`canary_compose config --format json`, for the provider and probe checks). On a failure it printed the first 400 bytes of compose's stderr, from a temporary file, `ob1-canary-config.XXXXXX`, which the trap did remove. That stderr goes to `/dev/null` too, the file and its `CONFIG_ERR` are gone, and the refusal names the same command for the file `canary_compose` reads (the canary's own env file once `up` has made it, stable's before) under the canary's project.
- **`down`,** whose `canary_compose down`, and with `--volumes` its `up -d --wait postgres`, ran with compose's stderr on the terminal and nothing reading the file first: a broken line in the canary's env file, or in stable's when there is none, printed its value there. `down` now first renders the canary's `compose.yaml` through `canary_compose`, as its own calls do, compose's stderr dropped, and refuses a file that fails, naming the command, before any other call. Rendering catches what parsing alone would not, since compose quotes these too: a value the file parses but `compose.yaml` cannot use (`'services[postgres].shm_size' invalid size: '<value>'`, an `OB1_STOP_GRACE` as `invalid duration`, a port), and a password another setting takes as `$POSTGRES_PASSWORD`. `compose.yaml`'s required (`:?`) settings, which `down` only warns of, get a placeholder in the shell where the file sets none, so a file without `POSTGRES_PASSWORD` or `MCP_ACCESS_KEYS` goes down as it does on main. A setting the file sets gets none, since the shell's would win over the file's.

  **A deliberate change:** main's `down` could go down where compose cannot render the file. Compose then falls back, without a word, to the project the file names, `-p` notwithstanding, and acts on it; every canary file `up` writes names its own `COMPOSE_PROJECT_NAME`, so main went down on such a file. This branch refuses it instead, naming the command that shows why, since the fallback acted on any project the file named: on main, a file naming another project, with a required setting missing, took that project down. `down` now also sets `COMPOSE_PROJECT_NAME` to the canary's project in its own shell, which wins over the file's, so the fallback, where still reached, lands on the canary.

`config_quiet` prints the command for all three, the runtime and paths quoted with `%q`; `compose_env` names the file `canary_compose` reads. Two suites follow:

- **`deploy/test-forwarding-sh.ts`** finds the configuration read's Python program by the text around it, now the new text.
- **`deploy/test-canary-upgrade.ts`**'s row for a `canary.sh names` that fails expected the stub compose's words to be passed on. It now holds the reverse: `canary.sh`'s own refusal, naming the `config --quiet` command, and none of compose's words.

`deploy/README.md` says what a failed read prints and what `down` renders first, and lists the new CI refusals.

**Why.** Compose's error text can quote a value of the file it reads. SMD-2875's review pass 4 measured it: an unterminated quote prints `unterminated quoted value "<the value…`, and `${X:?msg}` prints the message. `canary.sh`'s relay predates SMD-2875, which took the same relay out of `tier.sh`, and `instance.ts` never prints compose's words either (SMD-2873). The canary's configuration read takes the canary's own env file, which holds its database password and keys, or stable's before the first `up`.

**Held.**

- **The ticket's Verify,** run on this Mac with `canary.sh names` (it changes nothing) and a throwaway env file whose `POSTGRES_PASSWORD` line has an unterminated quote:
  - main's copy exits 2 and prints `failed to read …: line 2: unterminated quoted value "<the value>`, the value whole;
  - this branch's exits 2, prints the `config --quiet` command, and the value appears nowhere on stdout or stderr;
  - the named command, run, shows compose's reason in the operator's own terminal;
  - no `ob1-canary-*` file is left in `TMPDIR`: none is made.
- **CI:** "The canary's refusals" gains the same case for `names`, and two for `down`: a canary env file with an unterminated quote, and one with a `POSTGRES_SHM_SIZE` the rendering quotes (beside the required settings, so main's compose reaches it and prints the value). Each is refused, its command named, and the value is in neither stream. Rehearsed on this Mac from `deploy/` with `--runtime podman`, the rows pass on this branch's `canary.sh`, and fail on main's and on a mutant that keeps the new message but lets compose's stderr through. Pass 2's guard, a parse on a stub, fails the `shm_size` row. The `down` case was rehearsed under a made-up stable project, so that a `down` let through had nothing to act on: main's copy prints the value in compose's `unterminated quoted value` line, this branch's refuses first and prints none of it.
- **`down` on throwaway canary env files,** main's `canary.sh` against this branch's:
  - review pass 3's 47 (each parse fault compose reports, values `compose.yaml` cannot use, settings taken from the password, an invalid `COMPOSE_PROJECT_NAME`, files without the required settings), under the made-up project: main's printed the throwaway value in 16, this branch's in none;
  - review pass 4's, the same 47 with the canary's `COMPOSE_PROJECT_NAME` on top, as real canary files carry it, and 20 probes of its own: this branch's printed no value, went down on every file compose can render, and refused the others, which main took down through compose's fallback (above);
  - a file naming another project, `ob1-review4-other`, with no `MCP_ACCESS_KEYS`: main's `down` acted on that project, this branch's on the canary's;
  - a file shaped as CI's own stable-port file goes down.
- **The configuration read,** its own lines from `canary.sh` run with a stub `canary_compose` that fails and writes a throwaway value to stderr: the value appears nowhere, and the command names the canary's env file when there is one and stable's when not.
- **Checks:**
  - `bash -n` and `shellcheck -x -S warning deploy/canary.sh` pass;
  - `deploy/test-forwarding-sh.ts` passes 65 rows, `deploy/test-canary-upgrade.ts` 1,374 and `deploy/test-tier-sh.ts` 44;
  - `bun scripts/check-consistency.ts` passes;
  - actionlint 1.7.7, with shellcheck 0.10.0 on the run bodies, passes.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `down` ran compose on the env file with nothing reading it first, so a broken line printed its value: a third relay the first build missed | walkthrough | `down` reads the file quietly first and refuses, naming the command; a CI case (`da47ee0e7`) |
| 2 | The `down` guard read the file through `compose.yaml`, whose required settings `down` itself only warns of, so it refused a `down` main ran: a file without `POSTGRES_PASSWORD` or `MCP_ACCESS_KEYS` | run-it | the guard parses the file on a stub (`da47ee0e7`) |
| 3 | A stub parse let through values `compose.yaml`'s rendering quotes (a shm_size, a stop grace, a port, a setting taken from the password), and, run without `-p`, refused a file whose `COMPOSE_PROJECT_NAME` compose rejects but `down` never reads | run-it | the guard renders `compose.yaml` through `canary_compose`, placeholders for the unset required settings; a CI row (`da47ee0e7`) |
| 4 | Compose falls back to the project the env file names when a render fails, so main went down on real canary files (which name their project) that this branch refuses, and `down` could act on another project the file named; and the `shm_size` row's file lacked the required settings, so main never reached the shm_size | run-it | `down` sets `COMPOSE_PROJECT_NAME` to the canary's in its shell; the refusal kept and said as a deliberate change; the row's file sets the required settings (`da47ee0e7`) |

**Not taken.**

- **Python's traceback on an empty configuration.** When compose fails the read, the Python program after it is handed nothing and prints a `JSONDecodeError` traceback before the refusal, as it did on main. It holds no value of the file.
- **The runtime the command names.** `read_project` tries the runtime's compose, then docker's and podman's, but the command names `--runtime`'s, as `tier.sh`'s does. Where that compose is missing and another failed on the file, the command shows the missing compose, not the file's error.
- **What `canary_compose` sets in the shell.** The printed command lacks those settings, the forwarder key's placeholder among them, so on a file with no `OB1_FORWARDER_KEY` it can show that key's `:?` message before the file's own error. So with `down`'s placeholders for `POSTGRES_PASSWORD` and `MCP_ACCESS_KEYS`, on a file that sets neither.
- **The shared read with `tier.sh`** is SMD-4335, which this ticket's change was to come before.
