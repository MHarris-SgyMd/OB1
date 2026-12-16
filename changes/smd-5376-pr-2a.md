---
type: added
bump: minor
tickets: [SMD-5376]
migrations: []
---

## Changelog

The agent runner's install now holds a run-time package, `xstate` 5.33.5, pinned in `scripts/package.json`. `setup.ts checkout` installs it from the commit's frozen lockfile before the install moves, with no script run, and writes a record of what it put; each run is refused unless the install's packages are that record's. No file imports the package yet.

**Upgrading:** A machine with the runner's launchd job: once the main checkout is pulled, run `bun scripts/agent-runner/setup.ts checkout` from it. It needs the npm registry this once, to fetch `xstate`; no probe sweep is needed. Run from the older install instead, the move is made without the package: each run is then refused, saying so, step 0 still runs, and `setup.ts checkout` run once more installs it. No image carries the agent runner and no release attaches it, so this is a change outside the version contract. The runner's README has the steps, under "The install's run-time packages" (SMD-5376).

## Record

The agent runner's install holds its first run-time package — xstate pinned exactly, installed from the frozen lockfile at `setup.ts checkout`, held by a record of its own that each run checks, and importable only where the checker's list says (SMD-5376)

PR 2a of SMD-5376. PR 1 (OB1 PR 1130) made every start refuse a package Bun can't find. PR 2b is the same refusal for `setup.ts` and `suites.ts --probe`.

**For whoever merges.** Nothing imports the package yet: this PR is how one gets into the install and how a run knows it is the one that was put. What it changes for the machine is `setup.ts checkout`, which now runs `bun install` once when a pin moves, and a refusal each run makes when the packages don't hold. No probed file changed, so no sweep.

**What changed.**
- **The pin.** `scripts/package.json` gains `dependencies: { "xstate": "5.33.5" }` and `scripts/bun.lock` its line. MIT, no dependency of its own, no install script, 132 files.
- **`install-packages.ts`** (new). `pinsOf` reads the pins and refuses anything but an exact version. `stagePackages` writes the commit's package.json and bun.lock into `install-packages.making` in the state directory and runs the install there; then the lockfile must be unchanged, each pin there at its version, and nothing beside the pinned packages in `node_modules`. `putPackages` moves the staged `node_modules` into the install and writes `install-packages.json`: the pins and, for each package, its version, a digest of its files (each path with its bytes; a link refused) and their count. `packagesProblem` is the run's check and `packagesReport` its one line.
- **The real install** (`bunPackagesInstall`): the runner's Bun, `install --frozen-lockfile --production --ignore-scripts --backend=copyfile --no-progress`, an environment built from nothing, a home and a cache under the state directory.
- **`install.ts` `makeInstall`.** Before the checkout it asks the commit's tree for `scripts/package.json`, reads it and the lockfile from git, and stages; a failure there leaves the install where it was and removes what was staged. After the install is at the commit it puts them. A move that changes no pin, the packages as put, stages nothing.
- **`setup.ts`.** `checkout` says `Packages: … installed from the commit's lockfile.` or `…, as they were put (no pin moved).`, then a `packages:` line read from the files; a put that fails fails the command. `verify` prints the same `packages:` line and counts it.
- **`live-run.ts`.** `runTaken` refuses "the install's packages don't hold: …" after the Anthropic key's check and before the developer directory's, so the self-check reaches it on Linux. `--plan` prints a `packages:` line under the stamp's.
- **Check 66** in `scripts/check-consistency.ts`. Each code file git tracks or would track under `scripts/` is read by Bun's own parser; a package it imports must be one `RUNNER_PACKAGES` lists with that file (`xstate: []` today). The manifest's `dependencies` are the list's packages, each exact, each named in the lockfile from the default registry with no dependency of its own; and git ignores `scripts/node_modules`.
- **`install-packages-check.ts`** (new), a CI step and a `ci-parity.sh` line: the real install against a registry of the check's own on 127.0.0.1.

**Why.** SMD-5373's state machine is the runner's first package at run time. The runner is unattended and holds keys, so what it loads must be what a commit of main names, fetched once, by the maintainer's command, and seen to be unchanged at each run.

**The maintainer's choices, 2026-12-16.** Asked where the hold on the packages lives: "A record of its own (Recommended)", not the probe stamp, so a pin moves with no sweep. Asked how to cut PR 2: "Two PRs: 2a then 2b (Recommended)".

**Held.**
- `setup.ts --self-check`, 239 rows (168 before): the pins (twenty forms that are no exact version, each refused), the digest, the stage on a stand-in installer (a failure, one that throws, another version, a changed lockfile, nothing put, a link, a package more, a `.bin`), the put, twelve ways the packages stop holding, the install made and moved on git fixtures (a failed install, no installer, a range, no lockfile, an unreadable tree and a failed checkout each leave it as it was), and `checkout` whole.
- `install-packages-check.ts --self-check`, 20 rows, on macOS and in `oven/bun:1.4.3` with no network: the staged files are the tarball's, byte for byte; the registry is asked for that one tarball alone; a tarball with one bit changed is refused by Bun's integrity check; a second stage asks nothing; the package loads in a child started with the runner's three flags, the registry asked nothing. Four controls show the check can see what it denies: without `--production` the development tool is fetched; without `--ignore-scripts` the package.json's `preinstall` and `postinstall` run; a variable of Bun's in the caller's environment makes an install put nothing; a `.bunfig.toml` in the caller's home changes the layout. The real installs run while this process holds both, and neither reaches them.
- `live-run.ts --self-check`, 258 rows (256 before): the run's refusal and the plan's line.
- Check 66's sixteen probes of its own reading, and thirteen spoiled trees, each refused with a line that names the check: the pinned package imported from a probed file, another package imported, a `require` and an `import()`, an entry left behind, a range, a dependency unlisted, the listed one unpinned, the lockfile's line with another address, a dependency or another version, and `node_modules` no longer ignored. A listed file that imports its package passes.
- Sixty-one mutants in a private clone: fifty-nine fail a check, and two pass as built to (the allowed import, and an import only a type uses, which is none at run time). `--frozen-lockfile` and `--backend=copyfile` are held on macOS by the row of the six arguments alone: the first's work would need a package.json and lockfile that disagree, which makes Bun ask the real registry, and the second's shows on Linux only, where the row of link counts failed on `clonefile`.

**Measured after.** The real pin in a scratch state directory, with the real registry: `xstate` 5.33.5, 132 files, staged in 0.24 seconds cold and 0.02 warm, `node_modules` holding it alone; put in a scratch install, a child started with the three flags loaded it and ran a two-state machine to its final state. The 23 agent runner self-checks, the scripts' typecheck, the consistency checker, the unused-code check and the release dry run pass.

**Found while building.**
- A registry in the check's own process never answered the real install: a synchronous spawn holds the event loop. The registry is a child process. (caught: run-it)
- Without `--ignore-scripts` the install ran the package.json's own `preinstall` and `postinstall`, as the one who ran `setup.ts checkout`. The flag was there by copy from `packages.ts`; the control now shows what it is for. (caught: run-it)
- `--backend=clonefile`, also copied, gave hard links into the cache in the Linux container. `copyfile` gives each file one name on both. (caught: run-it)
- The digest joined `<digest>  <path>` lines, so one file named with a line break and another's digest spelled two files. It is JSON of the pairs now. (caught: cold-read)
- `name in pins` is true of `constructor` on any object, so a directory of that name in `node_modules` was no stray. Own names only. (caught: cold-read)
- A lockfile's second field is the tarball's address and is fetched from as written. Check 66 holds it empty, the default registry. (caught: run-it)
- A package.json and lockfile that disagree made the frozen install ask the real registry before failing: one request went out from a scratch probe, for a made-up name, answered 404. The check runs no such case, and its names say nothing of this repository. (caught: run-it)

**What this does not hold.**
- No file imports `xstate` yet, so nothing here shows the runner's own code running on it; a scratch install loaded it under the three flags and ran a two-state machine.
- A run checks the packages once its own code has loaded. A file that imports a package at its top fails at load when the package is gone, before any refusal is worded: the stage that first imports one (SMD-5374) must keep `setup.ts verify` loadable without it.
- `setup.ts schedule` does not ask whether the packages hold. A run does, each time.
- Between a run's check and its import a writer in the install could change a file. The install is the maintainer's alone; no session can write there.
- The lockfile is trusted as a commit of main is. Check 66 holds its line for a pin to the default registry; nothing compares the checksum there with the registry's.
- Check 66 reads no name computed at run time, none given to `Bun.resolveSync` or a `createRequire`, and no file outside `scripts/` that a script imports.
- A package that brings others, or a command, is refused at the install. Taking one means widening the rule and the record on purpose.
- `packages.ts`, the clone's install before the worker, still uses `--backend=clonefile`, which Linux's Bun answers with hard links; the runner's runs are macOS's.
- A branch that moves a pin changes no check file, so the gate's note at the top of a runner's draft PR names nothing: the two changed lines are the reviewer's to read.
- `setup.ts verify`'s `packages:` line is three lines in the command's own block, which no row runs; the function it prints is rowed.

**Not taken.**
- The packages in the probe stamp: the maintainer's choice above.
- A vendored copy of the package in the repository: 2.6 MB in 132 files that no reviewer reads, where a pin and a checksum say the same in two lines.
- An install at each tick: the network at every quarter hour, for files that change when a pin does.

**Follow-ups.** PR 2b: `setup.ts` and `suites.ts --probe` refuse a start without the three flags. SMD-5374 adds the first import and its entry in `RUNNER_PACKAGES`.
