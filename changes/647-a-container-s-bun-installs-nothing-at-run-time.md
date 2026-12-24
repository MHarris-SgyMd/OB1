# 647. A container's Bun installs nothing at run time — a module that imports a package its image lacks fails by name, where Bun fetched it from npm as the container started (SMD-4872)

**What changed.**

- **Seven Dockerfiles** have `ENV BUN_OPTIONS=--no-install` as the first line under their last `FROM`: `server-portable/Dockerfile`, `db/Dockerfile`, `db/tier.Dockerfile`, `deploy/orchestration/runner.Dockerfile`, `deploy/auth/Dockerfile`, `jev/Dockerfile` and `evals/auth/Dockerfile`. They are every tracked Dockerfile built on `oven/bun`.
- **Four compose services that run the stock `oven/bun` image** have `BUN_OPTIONS: --no-install` in their `environment`: `forwarder` and `breakglass` (`deploy/compose.yaml`), `slots` (`deploy/federated/compose.yaml`) and `n8n-front` (`evals/orchestration/compose.n8n-sealed.yaml`).
- **The import runner's emitters** get it from `EMITTER_ENV` in `deploy/orchestration/runner.ts`. An emitter runs in an environment the runner makes for it, so the image's `ENV` does not reach it.
- **Check 60** of `scripts/check-consistency.ts` holds the first two, and a step of `brain-checks.yml` holds that Bun reads the variable so, on the server image.
- **The orchestration eval** (`evals/orchestration/n8n.ts`) lists the name among those the runner's image sets; its row on the runner's environment would have failed on the new name.
- **One side effect:** `bunx` and `bun x` in a container of these images stop ("Stopping because --no-install was passed") unless the binary is installed. Nothing tracked runs either in a container.

**Why.** Bun fetches from npm a package an import does not resolve. The ticket asked how a container's Bun is told not to, and named two ways: `--no-install` on each command, or a `bunfig.toml` in each working directory. This takes a third, the `BUN_OPTIONS` variable, which Bun reads as arguments ahead of its own. Each was measured in `oven/bun:1.4.3-alpine`, with a module that imports a package nothing holds:

| Setting | With the network | With none |
| -- | -- | -- |
| nothing | fetched, and ran | waited about 30 s, then failed naming the package |
| `--no-install` on the command | failed at once, naming the package | the same |
| `BUN_OPTIONS=--no-install` | failed at once, naming the package | the same |
| a `bunfig.toml` in the working directory, `auto = "disable"` | failed at once | not run |
| the same file beside the module, in a parent directory, or as `$HOME/.bunfig.toml` or `$XDG_CONFIG_HOME/.bunfig.toml` | fetched, and ran | not run |

- **The flag reaches one command.** It does not reach an `--entrypoint bun` run of an image (the release notes' keygen lines, ten lines of main's `brain-checks.yml`), an exec (26 lines there), a healthcheck's `bun -e` (six in the tree) or a child process.
- **A `bunfig.toml` reaches one working directory.** The server image runs commands from two, and an exec or a run may start from any other.
- **The variable reaches every Bun process that gets the container's environment.** Under it `bun -e`, a dynamic `import()`, a `require` and a child started by `process.execPath` each failed by name, where each fetched without it; a `Worker`'s import failed by name either way. `bun build`, `bun install`, `bun run` of a script and the flag given a second time on the command worked as before.
- **A child given an environment without it still fetched.** One program in the images starts children so: the import runner, whose emitters now get the variable. The coordinator's passes get its environment less its own five settings and those other passes own, so the variable reaches them beside the flag already on their command.

Where Bun fetches was measured too, in eight cases: only when no `node_modules` directory is above the importing module. A directory above the working directory does not count. So the exposure is narrower than the ticket said, and its list was wrong in one place and vague in another:

- **The authorization server's image was not exposed.** Every module in it has `/app/node_modules` above it, and a missing package failed by name already. It gets the line all the same, so check 60 has no exception to carry.
- **With no network Bun did not hang.** On the Alpine images it waited about 30 s and then failed naming the package (30 or 31 s in every run of main's server image and of the stock image); on jev's Debian image it failed at once. The ticket's "killed after 8 s" was a limit the measurement set.

**Held.**

- **Check 60,** in one written form for each kind of file, with no Dockerfile parsed. A tracked Dockerfile (a file named as one that begins with `ARG` or `FROM`) that names `oven/bun` on a line that is no comment has `ENV BUN_OPTIONS=--no-install`, as written, as the first line, neither blank nor a comment, under the last line that begins `FROM`, and names the variable on no other such line. That `FROM` line is Docker's last unless a heredoc's body or a continued instruction holds one like it, and the failure says which line was taken. A Dockerfile's lines are trimmed as the builder trims them. Each service of a tracked compose file whose image names `oven/bun` has `BUN_OPTIONS: --no-install` in its environment; every line of a compose file that names the variable and is no comment is that entry, as written, so no service replaces what its image sets; and a file with such a service has no line `environment: !…`, the YAML tag compose obeys. Its probes hold each of these.
- **Check 28** holds the forwarder and the break-glass listener whole, the new entry with them.
- **The runner's self-check** holds the emitter's environment: its `envcheck` emitter exits unless `BUN_OPTIONS` is `--no-install`. The runner's image runs that self-check at build.
- **CI, on the server image, with no network:** "The server image's Bun fetches no package at run time" stands up a registry of its own in the container, runs a child Bun on a module in `/tmp` that imports `left-pad`, pointed at that registry, and takes the child's failure by name and a registry that was asked nothing. A control comes first: the same child with the variable emptied must make the registry see `/left-pad`, or the step fails as unable to see a fetch, which a proxy variable in the container makes it. Main's image asked the registry for `/left-pad`, and so did this one with the variable set to another flag.

**Measured after.** All on the maintainer's Mac, podman 6.1.4, images built from this tree and from main's (c40a3718).

- **Each image, probed.** A module importing `left-pad` was mounted at 21 directories the eight images keep code in (the seven built, and the stock image as the forwarder's user), and run as the image's own user, with the network and without: 42 rows a tree. The stock image's two rows got the variable from the probe's own `-e`; the scratch stack's forwarder is where compose's entry is seen to arrive.

| | Fetched and ran | Failed naming the package | Killed at the 10 s limit | Other |
| -- | -- | -- | -- | -- |
| main | 14 | 13 | 13 | 2 |
| this change | 0 | 42 | 0 | 0 |

- **On main,** six of the seven built images fetched somewhere: the server's from `dashboard/`, `db/`, a plugin's folder and `/app`; the migrator's and the import runner's from every directory probed (two and five); jev's from `server-portable/`; the POC's from `deploy/auth/`; the tier image's from `/repo/db` where no `bunfig.toml` was. The two "other" rows are the stock image as uid 65534, which stopped on `bun is unable to write files: EACCES` and named nothing.
- **The CI step, as the workflow has it,** passed on the rebuilt server image and failed on main's, where the registry was asked for `/left-pad`. A reviewer ran it 411 times on the rebuilt image, under CPU and memory limits and beside busy containers, and none failed.
- **The trim, against the builders.** Two reviewers built 82 Dockerfiles with odd characters at the ends of their lines, on podman's builder and on BuildKit. The two builders read all 82 alike. Check 60 passed three whose image had no setting, each a first `FROM` or `ARG` parted from its words by a continued line, and failed none whose image held it.
- **The builds.** All seven built. The runner's ran its self-check and `--check-emitters` under the setting, and the POC's its resolve step.
- **The POC's eval,** each candidate up, verified twice and down: 36 of 36 checks for oidc-provider and 32 of 32 for better-auth, each time. Process 1 of each of the ten containers held `BUN_OPTIONS=--no-install`.
- **A scratch stack** (`ob1-4872`, built from this tree, its own brain) came up healthy. Its five Bun containers (api, mcp, app, coordinator, forwarder) each held the setting, and the probe module failed by name in each. Through the published port an MCP `initialize`, `brain_info` and `capture_thought` each answered 200; the migrator had applied 161 migrations.
- **No sign that a running container relied on a fetch.** The API containers of the maintainer's stable and canary stacks, which run without the flag, held no Bun install cache when read; neither had fetched since it was made, on 11-28 and on 12-04.
- **Mutants,** in a private clone: 70 failed the checker in check 60's own words, 22 that undo or bend a part of the change (a Dockerfile's line gone, changed, moved below another instruction, put in a heredoc's body or behind a continued `RUN`, or named a second time; a service's entry gone or tagged; an overlay handing the API an empty value) and 48 that weaken the check's reading. A label added to the coordinator, the control, passed. One reading passes unheld: `compose.yaml` taken alone, and no overlay. Two of an earlier run were set aside as no test of check 60: a second document that left the federated file's aliases unresolved, which stops the checker in check 40, and the entry given to the API in an overlay, which check 28's overlay rule refuses. The runner's emitter environment without the variable failed its self-check.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | check 60 parsed Dockerfiles and a value's words, and passed files whose image had no setting: the `ENV` line in a heredoc's body, one a continued `RUN` swallows past a blank line, a `FROM 0`, a quoted word Bun glues to the flag, `--title --no-install` | run-it | the check holds one written form, the line first under the last `FROM`, and parses no Dockerfile |
| 1 | it passed compose files whose stock-image service got none: an `environment` tagged `!reset`, two documents in a file, the image through a variable's default | run-it | the first two are refused and the third is read as the stock image, each with a probe; the variable is read only as the one entry, as written |
| 1 | a Dockerfile under another name (`Dockerfile.dev`, `Containerfile`) was not read | run-it | read |
| 1 | the CI step passed on an image without the setting wherever the registry did not serve the package: no network, a dead resolver, a refused or 404 registry | run-it | the step runs with no network against a registry of its own, and takes that it was asked nothing |
| 1 | `evals/orchestration/n8n.ts` allows the runner's image a fixed list of names, and the new one was not in it: the eval's row on the runner's environment would fail | cold-read | the name is in `IMAGE_ENV` |
| 1 | the record counted sixteen exec lines that run Bun in `brain-checks.yml`; there are 26 | cold-read | recounted |
| 1 | the record said the coordinator starts its passes with no environment of its own; `childEnv` hands them all but its own five settings and those other passes own | cold-read | said as it is |
| 1 | five sentences said more than was measured: a `Worker` fails by name either way, no job starts jev's image, the Changelog's "fetched" held for 14 of 21 rows, the runner's image "installs no package", "every directory" | cold-read | each said as measured |
| 1 | the scratch stack's and the running containers' readings were kept in no file | cold-read | both run again, their output kept |
| 2 | the CI step passed on main's image wherever no request could reach its registry: a proxy variable, a `bunfig.toml` in the working directory, a `node_modules` above `/tmp` | run-it | a control runs first: the variable emptied must make the registry see the request |
| 2 | check 60 still passes a file written to be read otherwise than it looks: a line that begins `FROM` in a heredoc's body with the line under it, the variable's name split across a continued line or made from an `ARG`, a tagged environment spelled another way; twelve such Dockerfiles were built, and Bun in each asked its registry for the package | run-it | not closed, since none is a mistake's shape: the check's comment and this record name them, and the failure says which `FROM` line was taken |
| 2 | any tracked file with "dockerfile" in its name was read as one, so a script named `lint-dockerfiles.ts` that quotes an image failed | run-it | a name is read when the word is one of its dot-parted words |
| 2 | a U+FEFF after the line passed, and Docker keeps it in the value | run-it | lines lose space, tab and CR at their ends, and nothing else |
| 2 | the comment and the record said nothing stands between the `FROM` and the line, and that a tagged environment is refused; a probe's comment named a case no probe had | cold-read | said as it is; the probe added |
| 2 | four failure messages ended on a reason that did not follow, and none said where a second flag goes | cold-read | each message carries its own reason, and two say where the flag goes |
| 2 | the record in eight places (the Changelog's condition, the coordinator's five settings, "ten lines" at main, the broker's command among the flags kept, the timings, where the stock rows got the variable), and two rows of the kept mutant output with no word about them | cold-read | each said; the mutants run again from the kept script |
| 3 | pass 2's trim of space, tab and CR alone no longer saw a last `FROM` behind a form feed or a no-break space, which the builder trims, and failed a Dockerfile that begins with a BOM | run-it | a Dockerfile's lines are trimmed as the builder was measured to trim them, a compose file's as YAML does; that review's 27 Dockerfiles and 19 compose files each read as its rule read them |
| 3 | pass 2's name rule skipped `Dockerfile-dev` and still read `scripts/dockerfile.ts` | run-it | a name that holds the word is read when the file begins with `ARG` or `FROM` |
| 3 | no probe held pass 2's trim, the line number a message gives, or a comment that names the variable in a compose file | mutant | a probe for each |
| 3 | the record said two messages say where a second flag goes, and one did; a message showed a U+FEFF as nothing | cold-read | the compose message says it too; a character outside printable ASCII is shown by its number |
| 3 | the CI step read the first line alone of what the child said, where it had read all of it | run-it | it reads all of it |
| 4 | no probe held the finest of pass 3's rules: a form feed or a U+0085 before `FROM`, a blank first line, `FROM` and a tab, a lower-case `arg`, a compose line's own trim, the shown form of a line | mutant | each folded into a probe that was there, the shown form written out |
| 4 | the pattern that trimmed a Dockerfile's lines stopped in silence at the engine's limit on a long run of blanks inside a line, and took a quarter of a second for such a line | run-it | a loop |
| 4 | a file that is no Dockerfile, named as one and beginning `from …` (a Python script, a note), fails with no way out said; a template, and a first `FROM` or `ARG` continued from a line of its own, are not read | run-it | the message says to rename it; the two are named as not read |
| tidy | the record said every line of a compose file that names the variable is the entry, where the check leaves a comment unread; a row of pass 3 joined a finding a run caught to ones a reading caught; a row of pass 4 left `ARG` out | cold-read | each said as the code and the commits have it |

**Tidied while the files were open.** Nine items of comment and wording after the four passes, none in a line of code: a doc comment that review pass 4 had left on the wrong function, two comment lines past their wrap, three phrases that could be read two ways, and three sentences of this record.

**Not taken.**

- **The flag on each command, or a `bunfig.toml` in each image.** For the reasons above.
- **A check that reads Dockerfiles as Docker does.** The first form tried, and review pass 1 built Dockerfiles it passed whose images had no setting. The written form costs a file its freedom to put the line elsewhere, or to add a flag beside it without a change to the check.
- **Taking `--no-install` off the three compose entrypoints, the federated broker's command and the coordinator's passes.** It is harmless twice (measured), CI asserts the MCP server's entrypoint, and the flag on a pass's command holds if its environment ever stops carrying the variable.
- **The line under every `FROM`, or a wider pattern for a tagged environment.** Each closes some of the shapes a file can be written in to fool the check and not the rest (a `FROM` continued onto a second line, a name made from an `ARG`). The check is held to mistakes, not to a file written against it.
- **Reading files git does not track yet.** Check 60 reads tracked files, as check 57 beside it does; CI sees a new Dockerfile once it is committed.
- **A run-time step in CI for each image.** One holds that Bun reads the variable; check 60 holds that each image sets it.
- **A resolve step at build for the server's, the migrator's, the authorization server's and jev's images,** which the ticket noted they lack. A missing package in a module loaded at start now stops the container there, by name. The stack jobs see that for the first three; no job starts jev's.
- **The flag in three eval scripts' header comments,** which show a `run` of the stock image from `/repo`, where no `bunfig.toml` is.

**What this does not hold.**

- **A process given an environment of its own making.** A program that starts Bun with one must pass the flag or the variable itself; nothing checks that beyond the runner's self-check.
- **A value given at run:** `-e BUN_OPTIONS=…` on a `run`, an `env_file`, a compose `extends`, and an overlay that resets the environment of a service another file defines.
- **An image that gets Bun with no line naming `oven/bun`,** a Dockerfile under a name that holds neither `Dockerfile` nor `Containerfile`, one that begins with neither `ARG` nor `FROM` (a template), one inline in a compose file, a build whose target is a stage other than the last, a compose `include`, and an image a compose file names by a variable with no default that names `oven/bun`.
- **A file written to be read otherwise than it looks,** and a command that clears its own environment (`env -i bun`). Check 60's comment lists the shapes review built.
- **A `run` of the stock image written in a script, a workflow or a doc.**
- **A script run on the host.** Check 44 holds the directories CI runs from; the root, `deploy/` and `deploy/orchestration/` still auto-install there.
- **That Bun goes on reading the variable so in any image but the server's.** The CI step is that one image's.
