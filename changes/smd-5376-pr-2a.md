---
type: added
bump: minor
tickets: [SMD-5376]
migrations: []
---

## Changelog

The agent runner's install now holds a run-time package, `xstate` 5.33.5, pinned in `scripts/package.json`. `setup.ts checkout` installs it from the commit's frozen lockfile before the install moves, with no script run, and writes a record of what it put; each run from the install is refused unless the install's packages are that record's. No file imports the package yet.

**Upgrading:** A machine with the runner's launchd job: once the main checkout is pulled, run `bun scripts/agent-runner/setup.ts checkout` from it. It needs the npm registry, to fetch `xstate`, now and at each later move across a change to a pin or to `scripts/bun.lock`, back or forward; no probe sweep is needed. Run from the older install, or from a checkout not yet pulled, the move is made without the package and with no word of it: each run is then refused, naming the command to run (the install's own `setup.ts checkout --commit` with the install's commit), and step 0 still runs. No image carries the agent runner and no release attaches it, so this is a change outside the version contract. The runner's README has the steps, under "The install's run-time packages" (SMD-5376).

## Record

The agent runner's install holds its first run-time package — xstate pinned exactly, installed from the frozen lockfile at `setup.ts checkout`, held by a record of its own that each run checks, and importable only where the checker's list says (SMD-5376)

PR 2a of SMD-5376. PR 1 (OB1 PR 1130) made every start refuse a package Bun can't find. PR 2b is the same refusal for `setup.ts` and `suites.ts --probe`.

**For whoever merges.** Nothing imports the package yet: this PR is how one gets into the install and how a run knows it is the one that was put. What it changes for the machine is `setup.ts checkout`, which now runs `bun install` when a pin or the lockfile moves, and a refusal each run makes when the packages don't hold. No probed file changed, so no sweep.

**What changed.**
- **The pin.** `scripts/package.json` gains `dependencies: { "xstate": "5.33.5" }` and `scripts/bun.lock` its line. MIT, no dependency of its own, no install script, 132 files.
- **`install-packages.ts`** (new). `pinsOf` reads the pins: each exact, and no key beside six in a file that pins. `stagePackages` makes `install-packages.making` in the state directory new (a working directory, a home, a cache), runs the install there, and then asks: the lockfile unchanged, each pin there under its own name at its version, nothing beside them. `putPackages` moves the staged `node_modules` into the install and writes `install-packages.json`: the pins, the lockfile's digest and, for each package, its version, files' digest and count. `packagesProblem` is the run's reading of the packages, `packagesReport` its line.
- **The real install** (`bunPackagesInstall`): the Bun that runs `setup.ts`, `install --frozen-lockfile --production --ignore-scripts --backend=copyfile --no-progress`, an environment built from nothing, killed at two minutes.
- **`install.ts`.** `makeInstall` reads the commit's package.json and lockfile from git and stages before the checkout; a failure leaves the install where it was. It puts after. A move that changes neither a pin nor the lockfile stages nothing; one to a commit that pins nothing removes the install's `node_modules` and the record. `scriptsProblem` asks git that nothing under the install's `scripts/` is other than committed, the put `node_modules` aside; `runPackagesProblem` and `packagesLine` make both readings, of the install alone.
- **`setup.ts`, `live-run.ts`.** `checkout` says what it did with the packages, then a `packages:` line; `verify` and `--plan` print the line. `runTaken` refuses "the install's packages don't hold: …" before the developer directory's check, so the self-check reaches it on Linux.
- **Check 66** in `scripts/check-consistency.ts`: which file under `scripts/` may import a package (`RUNNER_PACKAGES`, `xstate: []` today), read with Bun's own parser; the rules are in its comment.
- **`install-packages-check.ts`** (new), a CI step and a `ci-parity.sh` line: each file of the runner that can be started loads from a copy with no `node_modules`; then the real install against a registry of the check's own on 127.0.0.1.

**Why.** SMD-5373's state machine is the runner's first package at run time. The runner is unattended and holds keys, so what it loads must be what a commit of main names, fetched by the maintainer's command, and seen to be unchanged at each run.

**The maintainer's choices, 2026-12-16.** Asked where the hold on the packages lives: "A record of its own (Recommended)", not the probe stamp, so a pin moves with no sweep. Asked how to cut PR 2: "Two PRs: 2a then 2b (Recommended)".

**Held.**
- `setup.ts --self-check`, 307 rows (168 before): the pins, the digest, the stage on a stand-in installer, the put, each way the packages stop holding, the install made and moved on git fixtures, and `checkout` whole.
- `install-packages-check.ts --self-check`, 27 rows, on macOS and in `oven/bun:1.4.3` with no network (thirty runs on each, none failed). Six controls show the check can see what it denies: without `--production` the tool is fetched; without `--ignore-scripts` the package.json's scripts run; a variable in the caller's environment stops an install; a `.bunfig.toml` in the caller's home changes the layout; a tampered tarball is refused cold; and it is refused again on a state directory that fetched the true one a moment before.
- `live-run.ts --self-check`, 260 rows (256 before).
- Check 66's probes of its own reading (21 texts for the parser, 6 for the string rule, 13 lockfiles) and thirty-three spoiled trees, each refused by a line that names the check.
- 169 mutants in a private clone: 161 fail a check; eight pass as built to (a listed file no one imports, one loaded by an `import()` inside a function, by check 66 and by the load row each, a JSON file imported from outside `scripts/`, three that pair a spoiled tree with its rule removed, and one, the listing's test for a plain file, that only a link under `scripts/` would show). `--frozen-lockfile` and `--backend=copyfile` are held on macOS by the row of the six arguments alone: the first's work needs a package.json and lockfile that disagree, which makes Bun ask the real registry, and the second's shows on Linux only.

**Measured after.** The real pin in a scratch state directory, with the real registry: `xstate` 5.33.5, 132 files, staged in a quarter of a second each of two times, the state directory left with the install and the record alone; a child started with the three flags loaded it and ran a two-state machine. `packagesProblem` on it, twenty calls: 3.3 ms at the median. The 23 agent runner self-checks, the scripts' typecheck, the consistency checker, the unused-code check and the release dry run pass.

**Review passes.** Pass 1 had three readers, each in a clone of its own: an adversary's cold read, a run-it reader with mutants of its own, and a walk in three seats (the operator, the CI runner, the next stage's developer with a prototype). Pass 2 had three again: a cold read of the seams between pass 1's rules and of every claim, a run-it reader with 54 mutants of its own, and a walk as the operator and as the next stage's developer following the README alone.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The install's cache outlived a stage, and Bun copies a cached package with no check against the lockfile: a file changed in the cache, or a later lockfile's other checksum, was staged and recorded as put. The remedy every refusal names reinstalled from that cache | run-it | Each stage has a cache and a home of its own, made new and removed with it; a row serves a tampered tarball to a second stage and it is refused |
| 1 | A file that imports the package at its top loads it before the run's check: a changed package's code ran before the refusal, and with the package gone the tick, `setup.ts verify` and `checkout` died at load, the remedy with them | walkthrough | Check 66: a listed file is in `scripts/agent-runner/` and is loaded by an `import()` alone; the README and the header say why |
| 1 | A move to a commit with the same pin and another lockfile line installed nothing and held | run-it | The record keeps the lockfile's digest; a move and a run each compare it |
| 1 | Check 66 tested the lockfile's text for one line: with that line in a comment it passed, and Bun installed from the entry in force; a second entry passed too (which Bun itself refuses, pass 2 measured) | run-it | The lockfile is parsed: four keys, each pin once in one form, the workspace's dependencies the pins |
| 1 | `overrides`, a same-named `optionalDependencies`, and `patchedDependencies` (a patch file read from outside the staging directory) each put other code under the pin's name; nothing read a package's own name | run-it | A package.json that pins has six keys and no other; a package names itself as its pin; no pin is a devDependency too |
| 1 | Check 66 did not see `import.meta.require`, a relative path into `node_modules`, or a script with no ending that Bun starts; its comment claimed `import.meta.resolve` | run-it | A path through `node_modules` is its package; no unlisted file writes a pin's name as a string; such scripts are listed; the comment says what the parser lists |
| 1 | The packages held with the install's package.json gone, unreadable or pinless, its `node_modules` still importable | run-it | An install that pins nothing holds none; an unreadable package.json is a problem; a move to a commit that pins nothing removes them |
| 1 | A `node_modules` or a tsconfig path nearer the runner's files turned the name elsewhere, every check passing | cold-read, run-it | A run refuses either in the runner's directory; check 66 holds the scripts' tsconfig to no `paths`. Bun's resolver is not asked: within a process it answered from what it first saw (the list of names gave way to git's reading in pass 2) |
| 1 | The refusal said "run setup.ts checkout again" and not from where; an older checkout's did nothing, with no word. The README said the command stays at the install's commit, and it moves to main's | walkthrough | The refusal names the install's own `setup.ts` by its path, with the three flags, and says the move and `--commit` |
| 1 | `verify` and `--plan` from the main checkout read that checkout's `node_modules` as the install's: a false line whose remedy changes nothing there | walkthrough | From a checkout that is not the install the line says so and names the install's `verify`; a run from one is the stamp's to refuse, as before this change |
| 1 | A cleanup threw: a package with a read-only directory left every later `checkout` throwing at the same place, and a file that can't be read threw from the run's check | run-it | Removals answer a problem, and open a closed directory and try once more; the digest answers a problem |
| 1 | A `package.json` with `workspaces` above the state directory took the install over: Bun ignored the lockfile and asked the registry to resolve | run-it | Refused before anything is made |
| 1 | The time limit sent a stop a process may ignore, and said nothing | run-it | Killed, and said; a row with a stand-in that ignores the stop |
| 1 | What a put stopped partway left stayed until the next pin moved; a link at `node_modules` or a scope held; an empty directory was no part of the digest, nor directories of its bound | run-it | Removed by any make that succeeds; a link is refused; directories are in both |
| 1 | Five rows failed when the temp path held "AND" or "LEFT"; 26 of the reader's surviving mutants had no row | run-it, mutant | A mark no path holds; the rows |
| 1 | The files the scripts reach outside `scripts/` (23 by my count, 16 of them from the runner's own files) would resolve a package from directories nothing installs into | cold-read | Check 66 reads that reach: none imports a package |
| 1 | "(no pin moved)" was said of a move from no pin; the design page said every start refuses; two messages ended on an empty reason | walkthrough, cold-read | Reworded |
| 2 | Check 66 held the form of a listed file's import and not its order: an `await import()` at a module's top passed, the changed package ran before the refusal again, and the tick and `setup.ts` died at load with it gone. A name without its ending, with `.js` or with a query passed too | walkthrough, cold-read, run-it | `install-packages-check.ts` copies the runner's files to a directory with no `node_modules` and each that can be started must load; check 66 compares names without their endings, and from outside `scripts/`; the words say inside the function, never at the top |
| 2 | A `package.json` beside the runner's files that names itself the pin turned the import: a fourth name after pass 1's three | run-it | The list is gone. A run asks git that nothing under the install's `scripts/` is other than committed, the put `node_modules` and Finder's files aside; check 66 holds one `package.json` under `scripts/` |
| 2 | The command a refusal named was itself refused, with no path and no remedy, when the cause was a change git sees: an edited `bun.lock` or `package.json`, `node_modules` a link | run-it, cold-read | git's reading comes first and names each path and how it is put back; a make refused for such a change names them too |
| 2 | The command as printed moved the install to main's head, which can refuse every run until the probes pass; the form that stays needed a commit id nothing printed | walkthrough | Printed with `--commit` and the install's commit, read from its HEAD; the move is said after it |
| 2 | A line-ending rule on `scripts/bun.lock` made a correct install never hold, and the remedy loop | run-it, cold-read | The put compares the file git wrote out with the commit's text and refuses, saying why; check 66 refuses a git attribute on the two files |
| 2 | An `install-packages.making.old` that can't be removed was found after the install had moved; a removal stopped at its first failure | run-it | The stage removes both before anything moves; each is tried |
| 2 | A `node_modules` that can't be listed read as empty; a FIFO where a file is read made the run's check wait; a `.DS_Store` refused every run until a reinstall | cold-read, run-it | Said as a stray; what is there is asked before it is read; Finder's file is no part of a digest and no stray |
| 2 | For an `import type` from the package, check 66's two messages sent a developer in a circle; a script importing a JSON file from outside `scripts/` failed it; a link to a directory under `scripts/` ended it with a stack; a `.sh` that Bun starts was not read; a second lockfile entry spaced otherwise passed | walkthrough, cold-read, run-it | The message says how types are taken; the reach follows code alone; the listing keeps plain files and reads any name Bun starts; entries are counted by pattern |
| 2 | The real-install check left a directory in the system temp directory at each run and failed on a temp path with a space; the rows' mark could be in a path | run-it | The children's temp directory is the check's own, the scripts' paths are quoted, and the mark is a NUL |
| 2 | Words: "this once" for the registry; a first make "left as it was"; a record alone said as packages removed; from another checkout a path and no command; "or from the install" at the first upgrade | walkthrough, cold-read | Reworded; a refused install says why it was needed |
| 2 | Two rows passed on macOS and failed in a Linux container, as CI would have shown: one of pass 1's ran past a step that is macOS's and throws elsewhere, one stood in for a macOS-only case with words its own test refused | run-it | Both pass there, with git and as a user who is not root, which the Mac's runs had not tried |
| 2 | 23 of the reader's surviving mutants had no row: a link followed in a removal, a workspace found by the real path, the install read through a link, a record lacking a name, git's silence, an install's three endings | mutant | The rows |

**Found while building.**
- A registry in the check's own process never answered the real install: a synchronous spawn holds the event loop. The registry is a child process. (caught: run-it)
- Without `--ignore-scripts` the install ran the package.json's own `preinstall` and `postinstall`. The control shows what the flag is for. (caught: run-it)
- `--backend=clonefile` gave hard links into the cache in the Linux container; `copyfile` gives each file one name on both. (caught: run-it)
- A package.json and lockfile that disagree made the frozen install ask the real registry before failing: one request went out from a scratch probe, for a made-up name, answered 404. The check runs no such case, and its names say nothing of this repository. (caught: run-it)

**What this does not hold.**
- No file imports `xstate` yet. A scratch install loaded it under the three flags, and each walk's prototype loaded a machine by an `import()` after the check.
- The order inside a run: that the `import()` comes after `runPackagesProblem` is the importing code's to hold, with a row of its own. What is held here is that nothing loads a package before a run begins.
- Between a run's check and its `import()` nothing reads the files again, and a writer in the install could change one. The install is the maintainer's alone; no session can write there.
- A run started from a checkout that is not the install, under a stamp made there, loads that checkout's own `node_modules`. Nothing checks it, and the `packages:` line there says so. This is as it was: the author's choice in pass 1, to leave hand runs alone, for the maintainer to confirm.
- The lockfile is trusted as a commit of main is. Nothing compares its checksum with the registry's.
- A change to the install's tracked files outside `scripts/` is seen at the next `checkout`, not by a run.
- Check 66 reads no name computed at run time. `setup.ts schedule` does not ask whether the packages hold. `setup.ts verify`'s line is in the command's own block, which no row runs.
- `packages.ts`, the clone's install before the worker, keeps a cache across runs and `--backend=clonefile`: the same two findings may hold there, and it is not this PR's.
- A branch that moves a pin changes no check file, so the gate's note on a runner's draft PR names nothing.

**Not taken.**
- The packages in the probe stamp: the maintainer's choice above.
- A vendored copy of the package: 2.6 MB in 132 files that no reviewer reads.
- An install at each tick: the network every quarter hour.
- Asking Bun's resolver where a name leads: stale within a process, measured.
- A list of the files that may `import()` a listed file: the load row holds the harm whatever the form.
- A mark in the rows other than text (an object for each answer): a NUL can be in no path.
- A helper that checks and then imports: the next stage's, with its first import.

**Follow-ups.** PR 2b: `setup.ts` and `suites.ts --probe` refuse a start without the three flags. SMD-5374 adds the first import, by an `import()` after the check, and its entry in `RUNNER_PACKAGES`.
