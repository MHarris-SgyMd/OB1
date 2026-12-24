# 654. The auth POC image's resolve step reads a module whose name begins with a dash as a file — bare, the bundler took the name for a flag, and by the name left the module out with its imports unresolved or failed the build without naming one (SMD-4873)

**What changed.** The resolve step of `evals/auth/Dockerfile` is `bun build ./*.ts`, where it was `bun build *.ts`. The comment above it says why the `./` is there.

**Why.** The step is SMD-4628's: it bundles the `.ts` modules the COPY brought and throws the bundle away, so that an import the image cannot resolve fails the build by name. The shell expands `*.ts` to bare names, and the bundler reads a name that begins with a dash as a flag. Measured on main's Dockerfile under podman, from a scratch copy of the tree, with one module more named in the COPY and given its `!` line in `.dockerignore`:

- **`--minify.ts`, importing a file that is not there:** the image builds, 666 modules bundled as with no such module. `bun ./--minify.ts` from it ends `Cannot find module './gone.ts'`.
- **`-x.ts`, with a sound body:** the build fails, `error: Invalid Argument '-x'`, and names no module.

In a container of the base image, over a folder of one sound module and one dash-named one, eleven names were tried (`-x.ts`, `-h.ts`, `-e.ts`, `--minify.ts`, `--watch.ts`, `--external=a.ts`, `--outdir=o.ts`, `--define=a:1.ts`, `--no-bundle.ts`, `--splitting.ts`, `--production.ts`). With the bare form and a missing import, eight exit 0 with one module bundled, and three fail on the name without a word of the import. With a sound body the same eight are left out and the same three fail. A twelfth name does worse: a sound module named `--external=*.ts` takes effect on the others, and the bare build passes with another module's import of a file that is not there.

The ticket's other gaps are not taken, with the maintainer, 2026-12-07 (below).

**Held.** Nothing. No module of the POC has such a name, so a build with the `./` taken out again passes as it did.

**Measured after.** The same builds on this Dockerfile, and the same eleven names with `./*.ts`:

| The module added | main's `*.ts` | `./*.ts` |
| --- | --- | --- |
| none | builds, 666 modules | builds, 666 modules |
| `worker.ts`, importing a file that is not there (the control) | fails, `Could not resolve: "./gone.ts"` | the same |
| `--minify.ts`, importing a file that is not there | builds | fails, `Could not resolve: "./gone.ts"` |
| `-x.ts`, importing a file that is not there | fails, `Invalid Argument '-x'` | fails, `Could not resolve: "./gone.ts"` |
| `--minify.ts`, sound | builds, 666 modules: left out | builds, 667 modules |
| `-x.ts`, sound | fails, `Invalid Argument '-x'` | builds, 667 modules |

- **The eleven names:** with a missing import each fails and names the file; with a sound body each builds, two modules bundled.
- **The image as it is** holds the same six files in its folder from both Dockerfiles. A reviewer compared the two images whole, 3,178 file hashes and 3,893 paths, and found no difference; the same on BuildKit (v0.33.1), where the reviewer ran eight of the table's twelve builds and each came out by the same words.
- **A sound dash-named module does not start as `bun <name>`,** which is how the compose files spell a command: the runtime reads the bare name as a flag too. Of five such names in a container of the base image, `-x.ts` and `-h.ts` end `Invalid Argument`, and `--minify.ts`, `--watch.ts` and `--define=a:1.ts` print Bun's help and exit 0, the module not run. Each runs as `bun ./<name>`, and `-x.ts` as `bun -- -x.ts` too. So the table's last row is no plain gain: main's build failed for a sound `-x.ts`, and this one builds an image whose container, started bare, dies at its start. The Dockerfile's comment says to start one with `./`.
- **Other names,** a reviewer's 54 in both forms, among them spaces, quotes, a `$` and twenty more that read as flags: none is handled by the bare form and mishandled by `./`. Two fail in both: a name with a backslash, and one that begins with a dot, which no `*` takes.
- **The eval,** from this tree on the maintainer's Mac: each candidate up, verified twice and down, every step exit 0, 38 of 38 checks for oidc-provider and 32 of 32 for better-auth each time.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | a sound dash-named module does not start as `bun <name>`: bare, as the compose files spell a command, the runtime reads the name as a flag, so for `-x.ts` the build no longer fails and the container dies | run-it | the comment says to start one with `./`; the record says the row is no plain gain |
| 1 | the comment set "left out" against "a sound one fails the build": which of the two happens goes by the name, not the body | run-it | the comment says so |
| 1 | a module whose name begins with a dot is taken by neither form, and the comment's list of what the step does not take left it out | run-it | the comment and the record name it |
| 2 | the comment's "either … or" missed a third outcome of the bare form: a module named `--external=*.ts` takes effect on the others, and the build passed with another module's import of a file that is not there | run-it | the comment names the three |

**Tidied while the files were open.** Two sentences: one of the Dockerfile's comment and one of this record.

**Not taken.** With the maintainer, 2026-12-07. The image's five modules are `.ts` files in one folder, and its packages are pinned. A container that dies at its start is still seen by the eval where the eval looks: its `--up` waits on the proxy, the authorization server and the stand-in MCP server. The CIMD host and the bait are not waited on, and a dead one fails `--verify`, whose D5 asks for five containers running. A new entry point's container is asked by nothing (read, not run).

- **A walk of the import graph by the runtime's resolver,** for the 103 files of packages the bundler skips (SMD-4628's record).
- **An entry point of another extension, in a subfolder, or with a name that begins with a dot.** `./*.ts` takes none of them.
- **A check that holds the COPY to the compose files' commands.**
- **Anything that fails when the step is taken out,** here or in the import runner's Dockerfile. That one names its four entry points, each with its folder and so none beginning with a dash, and is unchanged.

Left at pass 3 by the author, and kept so by the maintainer, 2026-12-07: **a step that refuses a module whose name begins with a dash,** which the automated review put forward, so that for a sound `-x.ts` the build fails as on main, and not a container started bare. It is shell in the Dockerfile for a name no module has, and the comment says how to start one.
