# 678. The agent runner installs the base's packages before its worker starts, so the worker can run its checks (SMD-4973)

**What changed** (`scripts/agent-runner/`).
- **The install** (`packages.ts`, new; `run.ts` step 4).
  - **Which directories:** after the clone, while it is still the base, the runner reads the base's own `.github/workflows/brain-checks.yml` as YAML: each step whose `run` is `bun install --frozen-lockfile`, by its own `working-directory`, else its job's or the workflow's `defaults.run` one. A step whose `run` holds Bun's install in another form is refused, read word by word (a word naming Bun whose subcommand is `install`, `i`, `ci`, `add`, `update`, `remove`, `rm` or `link`), so a step CI adds in one is not left out without a word; it errs loud, and the self-check reads this repository's workflow. A shell other than bash, the step's own or a default, is refused too. Each directory, and the workflow, must be in the clone with no link on the way; each directory holds a `package.json` and a `bun.lock`, and no `node_modules` the install would write through.
  - **How:** the runner installs each directory, outside the sandbox and with the network, with its own Bun (`--frozen-lockfile --ignore-scripts --backend=clonefile`). Its environment is its own, with an empty home (`bun-home`) and a package cache (`bun-cache`) under the state directory, so nothing of the maintainer's reaches it. The install stays in the runner's process group, so whatever ends the runner ends it. At the prepare phase's limit (`prepareMs`, 5 minutes with the clone) it is killed with the processes under it then, and its output is read for at most a second after it exits.
  - **Failure:** the first failure is an environment failure before any session. The record keeps what was installed and where it failed (`packages`), with Bun's last lines in its note.
  - **The resume installs nothing,** so a worker's edit to a lockfile reaches no install.
- **The session** (`profile.ts`, `session.ts`; these void the probe stamp).
  - `BUN_OPTIONS=--no-install` turns Bun's auto-install off for every Bun the session runs.
  - A `node` link to Bun sits on the PATH after Bun's own directory, in a runner directory beside the session's record (`nodeDir`). The sandbox reads it and nothing in a session writes it. The launcher makes it and refuses a session if it holds anything else.
- **The brief** (`brief.ts`) says:
  - which directories were installed, and that nothing more can be;
  - that a directory is entered by its absolute path;
  - what runs in the sandbox, `db/test-schema.ts` included (PGlite runs Postgres in-process), and what CI must run instead: a database server, a container, or a stub server on 127.0.0.1.
- **What a person reads.**
  - The PR body (`publish.ts`) names the directories installed and lists the checks the worker ran (`run.ts` `checksRan`): each `bun` or `bunx` command from its calls, the directory its `cd` calls left it in, and whether its result was an error. The commands are fenced and scanned: the latest 50, with the count of any earlier ones; a resume's only when its commit is the one published. A worker that ran none is said so.
  - The hand-back comment (`live.ts`) names the directories installed, or the one where the install stopped.
- **Probes.**
  - `bun-no-install` joins the sweep: a missing package fails by name, and the sandboxed process has `BUN_OPTIONS` set.
  - `checks-probe.ts`, new and outside the stamp, runs a scripted worker session (no model) in a real clone of `origin/main` whose packages were installed as a run installs them.
- **Docs:** `docs/agent-runner.md` (layer 1, the sandbox's reads, the probes, the tick's outages, step 4, the failures, the limits, the brief, the PR body, cut 2b-2a's note) and the runner's README.
- **A failure that recurs at every run counts toward the kill switch** (`live.ts` `installFailed`, `tick.ts`; the maintainer's word, 2026-12-09). A run that ended because the install of the base's packages failed is an environment failure, as the ticket asks, so the ticket keeps its label; the tick counts it as an outage, so three in a row (a lockfile out of step on `main`, a workflow form the runner refuses) turn the kill switch on, its reason naming each ticket and where the install stopped, rather than claiming, commenting on and releasing the ticket at every tick. Any other tick breaks the row.

**Why.** The ticket found what the first scheduled run's own record said (SMD-2893, run `2026-12-08T15-00-14-917Z`): "The worker's sandbox had no installed packages, no network to install them and no local port binding, so neither `tsc` nor `test-preflight.ts` nor `test-thoughts.ts` ran in it". So SMD-4091's bar for an agent's PR, that the agent runs the checks of what it touched, could not be met. Building the install found two more things in the way. Measured on Claude Code 2.1.329, in a session under the worker's profile:
- **`bunx tsc` exits 127 (`env: node: No such file or directory`).** The session has no Node. Bun runs a `#!/usr/bin/env node` script through a shim it makes in `/private/tmp/bun-node-<rev>` whatever `TMPDIR` says, and the sandbox denies `/private/tmp`. Neither `bunx --bun` nor `BUN_OPTIONS=--bun` helped; only a `node` on the PATH did. A directory the session can write was no place for it: on the session's PATH, it would let the session plant a command that Claude Code itself runs outside the sandbox.
- **A relative `cd scripts` is refused** by Claude Code's permission rules, while `cd` to an absolute path in the clone is not.

**Held.**
- **`run-check.ts`:**
  - the install runs before any session, with the clone at the base, given what is left of the prepare phase;
  - its record, the brief's directories and the PR body's are the same;
  - the resume installs nothing;
  - a failed install, a stopped one, one with no time left, one that throws, and a base with no workflow or no lockfile are each an environment failure with no session;
  - the workflow reader reads this repository's file to directories that each hold a `package.json` and a `bun.lock`, takes a step's own directory or its defaults' and never a nested key's, and refuses each other form;
  - `bunInstaller` runs a stand-in Bun with the install's arguments, environment and home, in the runner's group. At the limit it ends the install and the child it left. An install that exits while a child holds its output is taken at its exit, and a long output is kept as its tail. With the real Bun, offline, it installs a lockfile in step and fails one out of step, in Bun's words;
  - `checksRan` reads the checks and their directories from the calls (a quoted path, a `cd` out of the clone, one it can't resolve), the resume's marked, and the latest 50 kept with a count of the rest.
- **`tick-check.ts`:** three failed installs in a row turn the kill switch on, naming the ticket and where it stopped, and no ticket is taken after; a run that installed breaks the row.
- **`publish-check.ts`** (the PR body's lines: hidden code points named, a token masked, flagged commands withheld), **`live-check.ts`** (the hand-back's lines; the live result names a failed install, and only that) and **`brief-check.ts`**.
- **`probes-check.ts`:** the golden environment and settings; `ensureNodeDir` and the paths that keep the node directory apart; the launcher making the link, and refusing a node directory with a planted command before anything is written; the `bun-no-install` probe's own verdict.
- **Mutants:** 62 that each drop or loosen one mechanism, run on a copy of the tree, each fail their self-check.

**Measured after.** Claude Code 2.1.329 and Bun 1.4.3 on the maintainer's Mac, `origin/main` at c869431a:
- **The install:** the ten directories in 15 to 17 s with a cold cache, and under a second with a warm one. Files are copies (a link count of 1), so a sandboxed write into `node_modules` changes the clone alone.
- **The scripts don't matter:** with lifecycle scripts on, `node_modules` of each directory held the same files. They would have run the dashboard's `prepare` (`svelte-kit sync`, which its `check` runs) and onnxruntime-node's postinstall, which Bun blocks as untrusted.
- **The checks probe passed:**
  - `bunx tsc --noEmit` in `scripts`, `server-portable/test-jobs.ts` and `brief-check.ts --self-check` passed in the sandbox;
  - an import of a missing package failed by name;
  - `db/test-schema.ts` applied every migration and passed in the sandbox (a scripted session, pass 3).
- **The sweep:** all 36 probes passed on the new profile, `bun-no-install` among them (a stamp written into a scratch state directory, not the runner's).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The workflow was read line by line: `bun ci`, `bun i` and `bun --cwd x install` were passed over without a word, and a `working-directory` under `env:` was taken as the step's own | cold-read, run-it | Parsed as YAML; each step's own key or its defaults; any other install form refused |
| 1 | Run detached, the install outlived a runner that died, with no limit, while step 0 deleted its clone; a child holding the output kept the run waiting past the limit | run-it | In the runner's group; the install and what it started killed at the limit; the output read a second past its exit |
| 1 | An install that exited by itself after a long output read as timed out, its output held whole | run-it | Timed out only when the limit killed it; the output kept as a tail |
| 1 | The maintainer's `~/.bunfig.toml` reached the install | run-it | An empty home under the state directory |
| 1 | The checks list kept the first 50, so a first run that looped pushed out the resume's, with no word | cold-read, run-it | The latest 50, the count of the rest said |
| 1 | A quoted `cd`, `cd ~`, `cd -` or a `cd` out of the clone gave a check the wrong directory | cold-read, run-it | Quotes read; unknown and outside the clone said as such |
| 1 | A `.github` that is a link was followed to the workflow; a node directory others can write was taken; terminal escapes reached the record's note | run-it | Refused; refused; taken out |
| 2 | The install-form pattern backtracked: at 40 options before a `bun i` it ran out and missed the install; it also missed `$BUN install` and `~/.bun/bin/bun install` | cold-read, run-it | A word scan of each line: a word naming Bun whose subcommand installs |
| 2 | A default shell (`defaults.run.shell`) other than bash was taken; a working directory that is a list or a number was coerced (`1.10` read as `1.1`) | cold-read, run-it | Refused |
| 2 | A `node_modules` link committed in an install directory took the unsandboxed install's writes outside the clone; `.git` and `node_modules` were accepted as directories | run-it | Refused |
| 2 | A resume not taken still listed its checks, which could push out those of the commit published | cold-read | Listed only when its commit is the one published |
| 3 | The brief told the worker not to run `db/test-schema.ts`, which runs Postgres in-process (PGlite) and passed in the sandbox | cold-read | Counted among what runs there |
| 3 | Pass 2's scan was quadratic (`bun --cwd bun --cwd …`: 6.7 s at 400 KB); a `#` inside quotes hid the rest of the line; `bun update`, `remove`, `link`, four value options and `$BUN_BIN` were missed | run-it | Each Bun word looks at most 32 words on; quotes kept in mind; those read |
| 3 | A `.github` that is a file made the workflow's read throw, so the run ended as a work failure with its clone left | cold-read, run-it | Said as a reason: an environment failure |

**Tidied while the files were open.** Docblocks the review passes left stale or unwrapped (the install's kill, the PR body's facts, the session's environment, the tick's outages), a dead alias and a redundant check, two misplaced docblocks and two section titles in the suite, and the record's own repeats.

**Not taken.**
- **Processes the install leaves behind.** At the limit, the install and the processes under it are killed; one started after that read, or one that set up a session of its own, can outlive it, and nothing is killed when the install exits by itself. With lifecycle scripts off, Bun starts none that outlives it (pass 2).
- **Installs the scan can't see:** an action a step `uses`, or a reusable workflow a job calls, is not read; the repository has neither today (pass 3).
- **`node --version` under the node link** prints Bun's usage and fails; `node -e` and a script run. No check measured needs it (pass 2).
- **Loopback in the sandbox.** A suite that starts a stub server on 127.0.0.1 can't run there whatever is installed: `server-portable/test-thoughts.ts`, the ticket's own example of a database-free suite, fails at its first `Bun.serve` (`EADDRINUSE`, the sandbox's refusal). The maintainer asked for loopback open (2026-12-09), but Claude Code 2.1.329's one switch for it (`sandbox.network.allowLocalBinding`) writes `allow network-outbound (remote ip "localhost:*")` and binds on every interface. Measured: a sandboxed command then reached a listener outside the sandbox on 127.0.0.1, over HTTP and TCP, and served on `0.0.0.0`. On the maintainer's Mac that is the stable and canary brains, Ollama (no key; it fetches models from the internet), Podman's API and the desktop apps' local ports. There is no switch for the session's own ports alone, so the brief tells the worker to leave such suites to CI. The maintainer chose (2026-12-09) to keep loopback closed and have the runner run them itself after the worker, in a container with no network: SMD-4998.
- **Selecting directories by what the ticket touches:** every directory CI installs is installed, under 20 s cold.

**Follow-ups.**
- SMD-4998: the runner runs the suites that start a stub server on 127.0.0.1 itself, after the worker, in a container with no network, and reports them in the PR body.
- The probe stamp is void until the maintainer moves the install (`setup.ts checkout`) and runs the sweep again, since `profile.ts`, `session.ts` and `probes.ts` changed.
