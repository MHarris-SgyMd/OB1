# 677. Check 60 reads the files git would track, and what it leaves is decided item by item — three items closed, three eval headers mended, the rest accepted in its comment (SMD-4887)

**What changed.**

- **One function reads a tree for check 60,** `bunContainersRead`: the files git tracks or would track (`git ls-files --cached --others --exclude-standard`), where they were the tracked ones, each taken for a compose file or a Dockerfile by its name and read if it is a regular file.
- **A name that is both** (`compose.Dockerfile.yaml`) is a Dockerfile's where the file begins as one, and a compose file's otherwise. It was a Dockerfile's always, so a compose file so named began as none and was read as nothing.
- **A probe reads a scratch repository through that function.** In it are tracked files, untracked ones, ignored ones (one of them force-added), overlays, a compose file and a Dockerfile that each bear both names, a compose file that does not parse, a name with a quote in it, a tracked file deleted, a link to a directory and a link to a file. Of those read, all but three fail, so the probe sees each file judged and not listed alone.
- **The scratch repository gets no `GIT_*` variable from the checker's process,** and has a configuration, an ignore file and a template directory of its own. A `GIT_DIR`, a `GIT_INDEX_FILE` and a `GIT_QUARANTINE_PATH` are planted in the process's own environment while the probe runs, each pointing inside the scratch directory.
- **A last line that begins `FROM` and ends in a backslash fails, whatever stands under it.** It is told what to do if it is a `FROM` (write it on one line with its image) and if it is a line of another instruction (word it otherwise). It was told to put the line under it, which parts a continued `FROM` from its image; and with the line there already, it passed.
- **A file that begins with `ARG`, names `oven/bun` and has no line read as a `FROM`** is told so, and to write each `FROM` on one line. It was told to put the line under its last `FROM`, "none".
- **Three eval scripts' headers** (`evals/build-longdoc-corpus.ts`, `eval-reference-windows.ts`, `eval-transitive-freshness.ts`) show their `run` of the stock image with `-e BUN_OPTIONS=--no-install`.
- **Check 60's comment** lists what the check leaves, with what was decided for each item.

**Why.** SMD-4872's four review passes left thirteen things check 60 does not hold or holds by less than it looks, and five remedies weighed and not taken. The ticket asked for a decision on each. The rule for the decisions is the one the check was built to: it is held to a mistake, not to a file written against it.

| Item | Decided |
| --- | --- |
| It reads tracked files alone | closed: it reads the files git would track |
| No guard names an overlay, so a reading of `compose.yaml` alone passes | closed: the scratch repository's probe |
| The message for a file with no `FROM` line | closed: it says no line is read as one |
| Three eval headers show a `run` of the stock image from `/repo`, with no flag | mended in the three, and accepted as unheld: a `run` written in a script stays unread |
| A line that begins `FROM` in a heredoc's body or a continued instruction, the line under it | accepted; where that line ends in a backslash the file now fails, as the continued instruction SMD-4872 built does |
| A first `FROM` or `ARG` parted from its words by a continued line | accepted |
| The variable's name split across a continued line, or made from an `ARG` | accepted |
| A command that clears its own environment (`env -i bun`) | accepted |
| A tagged `environment` spelled another way (four spellings) | accepted |
| A template that begins with neither `ARG` nor `FROM` | accepted |
| A Dockerfile under another name, one inline, a compose `include`, an image by a variable with no default | accepted |
| The CI step that holds Bun's reading runs on the server's image alone | accepted |
| A file that is no Dockerfile, named as one and beginning `from …` or `arg …`, fails | accepted: the message says to rename it |

**Held.**

- **Which files are read, and that each is judged:** the scratch repository's probe. It fails when the listing loses `--others`, `--exclude-standard`, `--cached` or `-z`, when the list is not sorted, when `compose.yaml` alone is a compose file, when a name that is both is always the one or always the other, when any path that exists is read or a link is not followed, and when a Dockerfile's problem, a compose file's, or a file that does not parse is dropped.
- **That three of git's variables do not reach the scratch repository, in any environment:** the planted three. The probe fails when the filter lets every variable through, when it keeps out only those `git rev-parse --local-env-vars` names, when `GIT_INDEX_FILE` alone gets through, and when a scratch command or the scratch listing is not given the filtered environment. With the planted ones left in the process's environment, the checker stops at the tree's own listing.
- **The rule for a backslash, and the messages:** five probes. Two are on the first message: how it begins, and where it says to write the `FROM`. Three are on the second: a continued `FROM` in two spellings, and SMD-4872's built file with the line under the backslash, which holds that such a file fails and holds the message's two remedies whole.
- **Not held:**
  - the one line that reports the tree's problems: without it the checker passes, as it did without the old loop's, since no file of a clean tree fails;
  - the first message's last words, "rename it";
  - an ignore file other than a `.gitignore` at the root, and that a compose file's every problem is kept;
  - how a name that is both is read, past the probe's two files: a first key `from:`, a mark of byte order before a Dockerfile, an empty file;
  - any variable of git's but the planted three, where the caller has not set it; and that the caller's own three are put back, past the planted `GIT_DIR` being gone;
  - the repository's own ignore file, in a plain environment; its own configuration and template directory, in any environment made here (below);
  - that the probe's own failure is reported, and that its directory is removed;
  - the three headers.

**Measured after.** On the maintainer's Mac (git 2.54.0, Bun 1.4.3, podman), in private clones of this tree, at review pass 2 unless said.

- **The earlier review's built files** (run again at review pass 3). All 141 that SMD-4872's reviewers built or rendered (115 Dockerfiles, 26 compose files), read by main's checker and by this one: 139 get the same verdict, 138 of them in the same words. Two that main passed now fail, both for a last `FROM` that ends in a backslash: a `FROM x \` in a continued `RUN` with the line under it, whose image that review found with no setting, and a `FROM` continued onto a comment, which does not build. The one in new words is a continued `FROM` whose image holds the setting; it fails under both. Of these 141, no file whose image holds the setting changed verdict.
- **Files that hold the setting and now fail, a reviewer's, outside the 141.** Each has a line that begins `FROM` and ends in a backslash that the builders' parsers do not take for a continuation, right above the file's one `ENV` line: a backslash and a no-break space, two backslashes (one parser of two), and `FROM C:\dir\` under another escape character. One more is by name: a Dockerfile with the setting whose first `FROM` is `FROM\`, named `compose.Dockerfile.yaml`, fails as YAML. Main passes each. They were read from the parsers' source, not built.
- **A file git would track is read** (at the build). An untracked `Dockerfile` on `oven/bun` with no line, and an untracked `compose.extra.yaml` with a stock-image service and no entry: main's checker passed (exit 0), this one failed and named both. The same Dockerfile under an ignored directory was read by neither.
- **A name that is both,** three tracked files:

| File | main | review pass 1 | now |
| --- | --- | --- | --- |
| a Dockerfile with the setting, `compose.Dockerfile.yaml` | passes | fails, as YAML, twice | passes |
| the same without it | fails, rightly worded | fails, "does not parse to one mapping" | fails, as on main |
| a compose file with a stock service and no entry, `compose.dockerfile.yaml` | passes | fails, naming the service | fails, naming the service |

- **A continued `FROM`, built** in three spellings with the line under the image: `FROM\`, `FROM \` and `FROM --platform=… \`. Podman built each, and each image held `BUN_OPTIONS=--no-install`. Check 60 fails all three under main, review pass 1 and this; each is now told to write the `FROM` on one line. The probe's fourth spelling, the backslash hard against the image, was not built. The word `FROM` alone on its line, and `FROM \` with the line as its next, do not build.
- **A line that is no `FROM`, under the second message** (review pass 3): a correct Dockerfile with an SQL `FROM thoughts \` in a continued `RUN`, the same in a heredoc, and a Python script named as a Dockerfile whose `from … import` is continued. Each fails under main, pass 2 and this. Main told each to word the line otherwise and to rename the file; pass 2's message told them neither; this tells them both. Pass 3 changed no verdict: over 119 Dockerfile texts (the 115 built, these three, and the built `FROM x \` file once more under the tree's own pin), pass 2's reader and this one agree on each, seven in other words.
- **The shape that still passes, built:** under an `escape` directive that makes the backtick the escape character, a line `FROM x` in a `RUN` continued by backticks, the line under it. Its image had no `BUN_OPTIONS`, and check 60 passed it.
- **Twelve environments,** the checker as it is: plain; a hook's `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`; `GIT_DIR` and `GIT_INDEX_FILE` alone; an ignore file naming `new/`, `kept/` and `*.Dockerfile` reached through `XDG_CONFIG_HOME`, through `GIT_CONFIG_GLOBAL`, through `GIT_CONFIG_COUNT`, and through a `HOME` whose `.gitconfig` also sets a hooks path and a template; a `GIT_TEMPLATE_DIR` that ignores `new/`, one that sets `core.excludesFile`, and one with a `post-index-change` hook; `GIT_QUARANTINE_PATH`; and a `git` on the path that is a shim finding the real one through `HOME`. It passed in each, the clone's index was byte for byte as before, no hook ran, and no scratch directory was left. Pass 1's checker failed under the shim; the build's failed under the two ignoring templates and under the quarantine, and ran the template's hook.
- **Mutants: 33.** 25 fail the checker in a plain environment. Of the eight that pass there:
  - two change nothing there: `kept/` not added, where the force-added file still holds `--cached`; and nothing planted, whose part the last run under a real `GIT_DIR`, below, shows;
  - the mutant with no ignore file of its own fails under the `XDG_CONFIG_HOME` one;
  - the mutant with no configuration of its own passes under that `HOME`, and the caller's hook runs;
  - the mutants with no template directory of its own, and with the system's configuration read, pass in every environment made here (a reviewer ran both under all twelve); a reviewer's git with an ignoring default template failed the first;
  - two are the unheld lines above (the tree's report; "rename it").
- **Six more at review pass 3,** on the backslash's branch, each failing: the branch only where the line is not under it, as on main; gone; for a space and a backslash alone; and three of the message's words.
- **Under a real `GIT_DIR` and `GIT_INDEX_FILE`,** the mutants that hand git's variables to the scratch commands (the filter open; the commands not given the filtered environment, alone and with the listing) each fail, and the clone's index is unchanged: the planted variables stand in the caller's place. With nothing planted as well, the same commands wrote the scratch files into the clone's index.
- **On Linux,** in `oven/bun:1.4.3` with Debian's git 2.47.3 added, on a repository made of this tree in the container: check 60 said nothing, plain and under `GIT_DIR` and `GIT_INDEX_FILE`; the index was unchanged and no scratch directory was left in `/tmp`; the listing without `--others` failed the probe. The checker's one violation there was check 20's, for a `jq` the scratch image lacks.
- **The three eval scripts load the same with the variable** (at the build). Each was started as its header starts it, less the brain: in `oven/bun:1.4.3-alpine` with no network and no `DATABASE_URL`, from a clone with no install in it. With the variable and without, each stopped at its own "DATABASE_URL required" (exit 2) in a second or less. `bun build` under the variable bundled 1, 10 and 26 modules: none imports a package. So the variable changes nothing they do today, and a package one of them comes to import fails by name there, not fetched.
- **What the probe costs:** 36 to 50 ms over twelve runs; a reviewer on a loaded machine saw up to 60. It runs git four times.
- **What reading untracked files costs:** a half-written compose file fails the checker before it is added. An untracked, empty `compose.draft.yaml` is told it "does not parse to one mapping".
- **The checker passes on the tree, and `scripts/` type-checks.**

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `GIT_TEMPLATE_DIR` and `GIT_QUARANTINE_PATH` reached the scratch repository: a template's ignore file failed a correct tree, a template's hook ran, a quarantine stopped `git init` | run-it | no `GIT_*` variable reaches it, and it has a template directory of its own |
| 1 | the probe held the listing function and not the tree's use of it, nor `-z`, nor the regular-file test | mutant | one function reads the tree and the scratch repository, whose files are judged; a quoted name, a deleted file and two links are among them |
| 1 | the new message said a file "builds no image", untrue of one whose `FROM` is continued onto the next line | cold-read, run-it | it says no line is read as a `FROM`, and to write each on one line; the file was built |
| 1 | a compose file whose name holds "dockerfile" was read by nothing, and the build's probe held it so | run-it | a compose file's name is taken first (pass 2: by how the file begins) |
| 1 | with the files judged, git's variables let through under a real `GIT_DIR` passed, and wrote the caller's index | mutant | the probe plants its own and looks for the repository's index |
| 1 | a failed `git` in the probe was reported without git's reason, and `mkdtemp` stood outside the `try` | run-it | git's first line is shown; inside |
| 1 | the record said "six checks" for six listings, "two name rules" for a trim and a name rule, "fails before its `git add`" for "is read", and named one set of variables for two runs; the comment said no probe held which names are read, where a Dockerfile's were held | cold-read | each said as counted |
| 2 | the planted variables held the filter and not that the commands are given what it leaves: scratch commands run without it passed, and under a hook's variables wrote the caller's index | mutant | planted in the process's own environment while the probe runs |
| 2 | a Dockerfile that holds the setting, named as a compose file too, failed as YAML where main passed it | run-it | a name that is both is judged by how the file begins |
| 2 | a `FROM \`, continued with a space before the backslash, was still told to put the line between the `FROM` and its image | cold-read | a branch and a message of its own; three spellings built |
| 2 | the filter's breadth was unheld: one that keeps out only git's local variables, pass 1's first finding undone, passed | cold-read | a `GIT_QUARANTINE_PATH` is planted too |
| 2 | a `git` shim that finds the real one through `HOME` failed the probe | run-it | `HOME` and `XDG_CONFIG_HOME` stay the caller's; the repository gets a configuration and an ignore file of its own by git's variables |
| 2 | no scratch file failed to parse, so the line that reports one was unheld | mutant | `new/compose.broken.yaml` |
| 2 | the record credited the template directory's hold to a run that failed for another reason, and gave a timing series kept in no log; the index check's message blamed a planted variable where none had reached git | cold-read | said as measured; timed again and kept; reworded |
| 3 | the backslash's message was untrue of a `FROM`-like line in a continued `RUN` or a heredoc's body, which reaches it too, and had dropped main's two remedies | cold-read, run-it | it says both readings and both remedies |
| 3 | the branch's verdict, failing with the line under the backslash, had no probe: main's pass put back passed the checker | mutant | a probe on SMD-4872's built file, and one with the backslash against the image |
| 3 | the rule was stated as before pass 2 in the header and the comment; "no variable gets through" was held for three; the caller's values put back was said held; nine items "stand as they stood" where one fails in part | cold-read | each said as it is |
| tidy | a pointer to "the next bullet" that pass 3's new bullet had broken; 119 texts counted where three were named; two pointers to the comment's "Not read" for what its rule says; a heredoc's body left out of what now fails; the Changelog without the backslash's rule; the scratch probe's failure message naming less than the probe holds | cold-read | each said as it is |

**Tidied while the files were open.** Fourteen items after the three passes, none in a line of code. In check 60's comments, six: a list item wrapped again, a sentence that still gave pass 2's message, and four comments that could be read two ways. In this record, eight sentences. Then the corrections of the table's `tidy` row, which change two strings of the checker that no probe reads. After both, on the files as committed: the 33 mutants and their seven other runs (a pair, and six under an environment), the twelve environments and pass 3's six mutants each gave the verdict they gave before, compared by name, and the 141 built files read as above.

**Not taken.**

- **The line under every `FROM`, not the last alone.** A line that begins `FROM` in a body would then add a demand where it now moves the one. That closes one written-to-fool shape of three, and neither a continued `FROM` nor a made name, for one more line in each of seven install stages. The one mistake it would catch is a build that names an earlier stage as its target; no tracked compose file's build names a target.
- **A wider pattern for a tagged environment.** It closes the spellings it lists and no others. A plainer rule, no `!reset` in a file with a stock-image service, would refuse `evals/orchestration/compose.n8n-sealed.yaml`, which resets another service's ports and networks.
- **A known-file guard that names a tracked overlay.** The one tracked overlay with a stock-image service is an eval's. The scratch repository holds the name's reading with no tracked file as its anchor, and holds the listing with it.
- **A rule for a `run` of the stock image in a script, a workflow or a doc.** It would read shell out of comments and prose. The three headers were the ones that ran from a directory with no `bunfig.toml`; the two in `evals/README.md` and the one in `eval-stated-status.ts` run from `evals/`, which has one.
- **A CI step on each image for Bun's reading of the variable.** Every image is on the one version of Bun, which check 33 holds; what can differ between them is the line, and check 60 holds the line.
- **A narrower rule for a file that is no Dockerfile.** SMD-4872's review refuted a trim and a name rule added by reasoning. The file fails, and is told to rename itself.
- **Reading a continued `FROM`,** or another escape character. The first fails and is told how to write it; the second is one more shape written to be read otherwise.
- **An attributes file of the repository's own, and more planted variables.** A reviewer's caller whose `git/attributes` sets a working-tree encoding on every file failed the probe's `git add`, loudly. A mutant that leaks, under a caller's `GIT_COMMON_DIR`, wrote that repository's configuration before it failed; git gives a hook no such variable. Each would be one more key for one more contrived caller.
- **Git's `fatal:` line in the probe's failure, where its first line is a hint.**
- **A probe for each line listed as not held.** Each would hold a line nobody changes by mistake; a wrong ignore flag reads more files, which fails loudly.

**What this does not hold.**

- **Everything the comment lists as not read.** Nine of the thirteen items are accepted. One of them now fails in part: a `FROM`-like line that ends in a backslash, in a continued instruction or in a heredoc's body.
- **An untracked file the caller's own git ignores.** The tree is listed by the caller's git, so a new file its ignore file names is read on another machine and not on that one, until it is added.
- **A git older than 2.32.** `GIT_CONFIG_GLOBAL` is read from 2.32 on and `GIT_CONFIG_COUNT` from 2.31. Under a reviewer's stand-in for an older git, a caller's `~/.gitconfig` hooks ran in the scratch repository. CI's runner is Ubuntu 24.04 and the workflow does not pin git.
- **A `git` on the path that sets git's variables itself.** A reviewer's wrapper that exports `GIT_DIR` before it runs git reached the clone's index from the probe; nothing the probe sets can stop that.
- **A temporary directory on ExFAT or FAT32, or inside the tree.** On the first a reviewer saw macOS's `._` files listed and the probe fail; in the second, a run held mid-probe had its scratch files read by another.
- **The scratch directory after a kill, or under a umask that takes the owner's read bit.** A killed checker leaves it; under such a umask a reviewer saw check 18's own scratch directory stop the checker first.
- **The six other listings of the files git would track.** None has a probe; this one's function is check 60's own.
