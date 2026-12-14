# 600. The agent runner's install holds `main` alone — it was a plain clone of the bare repository, with every branch, tag and object there (SMD-4513)

**What changed.**

- **`install.ts` `makeInstall`** makes the install with `git init`, names the bare repository as its `origin` fetching `main` alone with no tags (`remote add -t main --no-tags`), and fetches `main` into `refs/remotes/origin/main`. That is the same fetch a move makes. Through git's transport, only the objects `main` reaches come in. A first make builds it at `install.making` beside the install, and renames it into place once it is at its commit, so a make stopped partway leaves no `install` for every later make to refuse; the next make removes what it left. The old `clone --no-hardlinks` copied the bare repository's whole object store, as any local clone does, `--single-branch` or not (SMD-4574). The ancestor check stays: only a commit of main is taken.
- **`tidyInstall`**, new, runs after each make or move, once the install is at its commit.
  - **What it keeps.** It deletes every ref but `refs/remotes/origin/main`: an old install's `origin/*` branches, `agent/` among them, its tags, `origin/HEAD` (itself, not the ref it names), and its local `main`, which was the maintainer's local main when it was made and may carry unpushed commits. It sets `remote.origin` to fetch `main` alone with no tags.
  - **The prune.** It writes `ob1-tidy-pending` in the install's `.git` first. It prunes as the bare repository's sweep does (below), then reads the refs again and checks no object is left that no ref reaches, before it removes the marker. A move that stops partway leaves the marker, and the next one finishes the tidy.
  - **When it runs.** With no other ref, the remote as made and no marker, it only reads. So a new install, and every move after the first, runs no gc.
  - **The remote's keys** are each set with `--replace-all`, so a key given a second value by hand is set to the one.
  - **`origin/HEAD`** is looked for by `symbolic-ref` as well, since `for-each-ref` skips a symbolic ref whose target is gone.
  - **Reporting.** `setup.ts checkout` says when a tidy ran and how many refs it deleted, a tidy left pending and finished included. A tidy that fails leaves the move made: `checkout` fails, and still says the move, the probed files it changed, the refs deleted, why the tidy stopped, and the stamp. The next `checkout` finishes it.
- **An install that is not its own repository's top, its git directory its own `.git`,** is refused before anything is written. git looks upward, so an install whose `.git` is gone or broken would be read as the repository it sits in, and the move and the tidy's ref deletions and prune would land there. One whose `.git` is a file (a linked worktree, a `--separate-git-dir` clone) keeps its refs or objects elsewhere.
- **A move whose diff of the probed files fails** stands, the failure said beside it (`changedProblem`), and the tidy still runs; `checkout` says the move, the failure and the stamp, and fails.
- **An install with no commit** (a clone stopped partway before this change leaves one) is still refused, and left alone, since it may be anything; the refusal now says to remove it. A file a make can't remove is a problem, not a throw.
- **`live-run.ts` `LOCAL_GIT`** adds `-c maintenance.auto=false` beside `gc.auto=0`, so no fetch of the runner's starts git's auto maintenance, which could race the tidy's prune.
- **`prune.ts`**, new: the sweep's prune, shared by the sweep and the tidy. `pruneUnreached` expires every reflog, removes `.keep` files and the commit-graph and multi-pack-index caches, and runs gc with the prune date a second before the start (`pruneDate`, moved from `live-run.ts`). `unreachedObjects` is the `fsck --unreachable` check. `sweepBareRepo` runs them in the same order as before, and says the same things.
- **Docs:**
  - `scripts/agent-runner/README.md`: `setup.ts checkout`'s line, and the sweep's line about an old install.
  - `docs/agent-runner.md`: the install's entry under "Secrets and records".

**Why.** The install was a plain clone of the runner's bare repository, which was itself a `clone --bare` of the maintainer's main checkout until SMD-4574. On disk it held 107 refs: 94 under `refs/remotes/origin/` (one an `agent/` branch), 12 tags, and a local `main`. Its `.git` was 169 MB. No session reads it, since the sandbox denies reads of the home directory. But the install is the code that holds a session, and it kept the maintainer's branches and their objects, growing with each run's branch. SMD-4574's sweep cleaned the bare repository and left this one open.

**Held.** `setup.ts --self-check` (144 assertions, 24 of them this change's), and a row in `github-check.ts --self-check`: the runner's git reads `gc.auto` 0 and `maintenance.auto` false over a repository's own.

- **A new install.** Its one ref is `refs/remotes/origin/main`. The source's tag isn't there, and neither is the commit the source holds on another branch. Its `origin` fetches `main` alone with no tags, and no gc runs.
- **An install made the old way** (a plain clone, days old) moves, and is left as a new one is. Its local `main`'s unpushed commit, which HEAD's reflog names, and the other branch's commit are gone, and its `origin` fetches `main` alone. The next move tidies nothing.
- **A make stopped partway** leaves `install.making` and no install. The next make removes it, builds beside the install (no `install` while it fetches), and renames it into place.
- **A tidy that stops at its prune** leaves the move made, says how many refs it deleted and why it stopped, and leaves its marker. The next move finishes it by the marker alone, with no other ref left. Through `checkout`, the command fails and still says the move, the probed file it changed, the refs deleted, the failure and the stamp.
- **An object no ref reaches after the prune,** or a ref there after it, refuses the tidy and keeps the marker.
- **An install whose one ref is main but whose `origin` fetches every branch** has its `origin` set back, and remote keys given a second value by hand are each set to the one. An `origin/HEAD` naming a ref that is gone is deleted.
- **An install with no commit** is refused, saying to remove it, and left as it is. **A leftover that can't be removed** is a problem, not a throw.
- **A tidy left pending and finished** is said by `checkout`, with no ref to delete.
- **An install whose own `.git` is gone, inside another repository** that ignores it, is refused, and the outer repository's refs and files are as they were. So is **one that is a linked worktree of the source** (its `.git` a file, its refs the source's), the source keeping its other branch, and **one whose `.git` sets `core.worktree` elsewhere**, that directory's files untouched.
- **A move whose diff fails** stands, and `checkout` says the move, the failure and the stamp, and fails.
- **The row for a leftover that can't be removed** asks only that nothing threw when run as root, which can remove it.
- **`checkout`** says how many other refs it deleted.
- **39 mutants of the change, every one killed** (38 by `setup.ts`'s self-check, `LOCAL_GIT`'s by `github-check.ts`'s).
  - The old plain clone, with the tidy and without.
  - A local `--single-branch` clone.
  - No tidy.
  - The fetch following tags, and `origin` fetching every branch.
  - The tidy keeping every `origin/` ref, deleting a symbolic ref through, skipping the remote check, or leaving the remote as it was.
  - The marker never written, never removed or not honoured.
  - No prune, no object check, no ref re-read.
  - No ancestor check.
  - A tidy failure dropped, a deleted ref not counted, a remote key set without `--replace-all`.
  - A new install's undo dropped; no build beside the install, no rename into place, a stopped make's leftover kept.
  - `checkout`'s line dropped, the tidy's failure not said, or the command passing with it; a finished pending tidy not said, `tidyRan` never set, the refs deleted before a stop not said.
  - A dangling `origin/HEAD` not looked for; a removal that fails throwing; the no-commit refusal not saying what to do; `LOCAL_GIT` without `maintenance.auto=false`.
  - No check that the install is its repository's top, or that its git directory is its own `.git`; a failed diff failing the make, not said, or the command passing with it.
- **Held by no row:** the tidy running after a failed diff (the row's install has nothing left to tidy, so a make that skipped it would pass), and `checkout`'s words for a tidy that fails with no ref deleted.
- **SMD-4574's prune mutants, retargeted to `prune.ts`,** give the same verdicts against `live-run.ts --self-check` (50 assertions on this head, with main's): 12 killed, and the one equivalent survivor, the multi-pack-index kept whole. Against the install's self-check, the reflog expiry is killed too. The `.keep`, cache and prune-date mutants survive there: its fixtures have none of those, and `live-run.ts`'s cover them.

**Measured after.** On copies of the runner's live bare repository and install (APFS clones; nothing live written):
- The bare repository's sweep deleted 105 refs.
- The old install's move to main (caac804d) deleted 106 refs in 5.3 s, leaving `refs/remotes/origin/main` alone, `origin` fetching `main` with no tags, a clean status, and a clean fsck. Its `.git` went from 169 MB in three packs to 151 MB in one.
- The next move tidied nothing, in 0.2 s.
- A new install from the swept bare repository was made in 4.2 s, with one ref and a 153 MB `.git`.
- Rerun after review pass 1, on main at 7cebf0f8: the same 106 refs deleted in 8.6 s, no tidy problem, fsck clean; a new install built beside and renamed into place, with one ref. Again after pass 2, on 1e8d3d16: the same, in 7.4 s. And after pass 3, on 502270bd: the same, in 7.2 s.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A first make stopped partway (a signal mid-fetch) left an `install` with no commit, which every later make refused | cold read | fb84e43a |
| 1 | A tidy that failed after a move dropped the move's report: the probed files it changed, the refs deleted, and the stamp | cold read | fb84e43a |
| 1 | A remote key with two values could never be set again, so every move failed | cold read | fb84e43a |
| 2 | A fetch could start git's auto maintenance, which the tidy's own gc and fsck would then meet | cold read | 0e6f6024 |
| 2 | A tidy left pending and finished said nothing, after the last run said it failed | cold read | 0e6f6024 |
| 2 | A removal that failed (a leftover the runner's user can't remove) threw past the command | cold read | 0e6f6024 |
| 2 | An `origin/HEAD` naming a ref that is gone was never deleted: `for-each-ref` skips it | cold read | 0e6f6024 |
| 2 | An install with no commit, left by a clone stopped before this change, was refused with no word of what to do | cold read | 0e6f6024 |
| 3 | An install whose `.git` is gone or broken is read as the repository it sits in, whose refs the tidy would delete and prune | cold read | 5686cf86 |
| 3 | A move whose diff of the probed files failed reported only the failure, and skipped the tidy | cold read | 5686cf86 |
| 4 | An install whose `.git` is a file (a linked worktree) passed the top-level check, its refs kept elsewhere | cold read | e2844237 |
| 4 | With that check, the top-level one answered only for `core.worktree` set elsewhere, which no row had | mutant | e2844237 |

**Tidied while the files were open.** After the fourth pass, docblocks, comments and one row label were brought up to the code, the rows' fixture steps shared, and the record's mutant count corrected, with every mutant verdict the same.

**Not taken.**
- **Leaving an old install as it is.** The ticket left this open. Left as it is, its refs and objects would stay until it was remade; instead the next move tidies it.
- **Removing and re-cloning it.** That would lose any ignored file in the install, and a remake that failed partway would leave no install.
- **Removing its leftover `branch.main` config section.** With no `main` branch, it configures nothing.
- **A `contrib/` branch name** (review passes 1 to 4): the maintainer's branches here take their own prefix.
