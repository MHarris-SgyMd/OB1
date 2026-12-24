# 596. The agent runner's bare repository and its clones hold `main` alone — a session could read, and commit, the maintainer's unpushed work (SMD-4574)

**What changed.**

- **`live-run.ts` `ensureBareRepo`** makes a new bare repository with `git init --bare --initial-branch=main`, not `clone --bare` of the main checkout, and marks it with an `ob1-runner-made` file. The fetch each run already took the checkout's `origin/main` alone.
- **`sweepBareRepo`**, new, runs at each run after the config check and before the fetch.
  - **What it keeps.** It deletes every ref but `refs/heads/main` and `refs/heads/agent/…` (`BARE_REFS_KEPT`). A symbolic ref is deleted itself, not the ref it names.
  - **An old repository.** One without `ob1-runner-made` was made by `clone --bare` before SMD-4574, and it keeps no ref at all. Its `main` was the checkout's local main, which may carry unpushed commits, and an `agent/` branch there may be the checkout's. The fetch makes `main` again from `origin/main`. A run's bundle is kept beside its record. Its `remote.origin` is removed, and the file is written once the sweep passes.
  - **The cleanup.** It writes `ob1-sweep-pending` first, then deletes the refs. It points HEAD at main and expires every reflog. It removes any `.keep` file, since gc never repacks a kept pack, and the commit-graph and multi-pack-index caches (the index's bitmap, reverse index and incremental chain with it), which otherwise name pruned objects. It prunes with a date one second before the sweep's start second, since git prunes an object whose mtime is not past the date, so an object written in the start's own second is kept.
  - **The check.** It reads the refs again, and runs `fsck --unreachable` for any object no ref reaches. Only then does it remove the marker.
  - **When it runs.** A run that fails or stops partway leaves the marker, and the next sweep finishes it. With no stray, no marker, and the file there, it only reads.
  - **Reporting.** `--execute` and `setup.ts checkout` say how many refs a sweep deleted. `setup.ts` says it even when it then refuses the install. A fetch that fails after a sweep says what the sweep deleted. A marker that can't be written is a problem, not a throw.
- **`lockBareRepo`**, new: an exclusive `flock` on `repo.git.lock` beside the bare repository, through Bun's FFI, since Node has no binding. The kernel drops it when its process ends, however it ends, so no lock outlives its holder and none is taken over by a pid's word. The file holds the holder's pid for the refusal's words alone. A second taker is refused at once.
  - `--execute` holds it for its whole run, `--plan` while it reads and fetches; both release it when live-run.ts's `main()` returns.
  - `setup.ts checkout` holds it for its sweep and install.
  - So a sweep's `.keep` removal and prune never meet an import, a fetch, a clone or another sweep in flight.
- **`--plan` never makes or sweeps the bare repository.** Its one write there is the fetch of `main`. With no bare repository yet, or a sweep due, it says so and stops; for a sweep, it names what the sweep would delete.
- **`clone.ts` `CLONE_MAIN`**, new: `clone --no-local --single-branch --branch main --no-tags`. The worker's clone (`prepareClone`) and the review's checkout (`run.ts` `prepareReviewCheckout`) both use it. A local clone copies or hard-links the bare repository's whole object store, `--single-branch` or not, so `--no-local` is what keeps every other object out: through the transport, git sends only what `main` reaches. It also gives the clone an object store of its own, which `--no-hardlinks` gave before.
- **`github.ts` `REPO_CONFIG_ALLOWED`** no longer allows `remote.origin.fetch`, which no bare clone writes. `remote.origin.url` stays allowed, for an old repository until its first sweep.
- **Docs:**
  - `docs/agent-runner.md`: step 4, prerequisite 7 and cut 3b-2's line.
  - `scripts/agent-runner/README.md`: the `--plan` line, cut 3's line and the config allowlist's line.
  - github.ts's allowlist comment.

**Why.** The bare repository was a `clone --bare` of the main checkout, so it held every local branch there, and the per-run clone inherited them as `origin/*`. In SMD-4087 cut 3b-1's review pass 5, `git -C <worker clone> show origin/private-wip:wip.md` printed an unpushed draft. Once cut 3b-2 publishes, such content would reach this repo: at the branch head the review would see it as ordinary added text, and in an intermediate commit the gate would not see it at all (SMD-4573). The runner's live bare repository held 105 refs, one of them an `agent/` branch, and 142,826 objects in 329 MB of packs.

**Held.** `live-run.ts --self-check` (48 assertions).

- **On real git, an old-style bare repository.** It is a days-old `clone --bare` of a checkout left on an unpushed, packed branch. Its `main` is an unpushed commit ahead of `origin/main`. It holds an `agent/` branch, tags, a `.keep` on the pack, and a multi-pack-index with its bitmap.
  - `--plan` says it needs a sweep and changes nothing.
  - The sweep leaves `main` alone, made again at `origin/main`: the unpushed blob gone, HEAD at main, the remote, the `.keep` and the marker gone, the file written.
  - A second run sweeps nothing.
- **On real git, a repository the runner made.** A new one holds `main` alone, with HEAD at main. Given a run's branch, a symbolic ref naming it, a stray, a days-old draft only a reflog names, and a commit with no ref yet written after the sweep's start, the sweep:
  - keeps the branch and the commit;
  - deletes the stray;
  - prunes the draft;
  - refuses the run, leaving the marker.

  Once the commit's ref lands, the next run finishes the sweep.
- **The clones.** The worker's clone and the review's checkout, made from the old repository before its sweep, hold `main`'s refs alone and not the unpushed blob.
- **On a stubbed git.**
  - A new repository is made by `init`, never a clone.
  - Nothing is deleted or pruned when only kept refs are there.
  - A stray the sweep can't remove refuses the run before the fetch.
  - A sweep whose prune fails leaves the marker, and the next run finishes it with no stray left.
  - An unreachable object after the prune refuses the run.
  - With the sweep off, a due sweep is a refusal and nothing is written.
- **The prune's edge.** An object written in the sweep's start second (the start given) is kept.
- **The lock.** A second taker in the same process is refused, naming the pid. A release (twice is safe) frees it. Another process's lock is refused, naming its pid, and is free once that process is killed. On Linux too: the lock cases ran in CI's Bun image, `oven/bun:1.4.3`.
- **37 mutants of the change, 36 killed.** The survivor keeps the multi-pack-index whole. It is equivalent: gc drops an index naming packs it removes. Removing the index alone, without its bitmap and reverse index, is killed.
  - `CLONE_MAIN`: every flag dropped, and the review checkout's old clone.
  - A new repository: the old `clone --bare`, git's default HEAD, and the file not written.
  - The sweep: no sweep, each step dropped, `--prune=now` in place of the start (it drops the in-flight commit), the date at the start second itself, and the marker never written, never removed or not honoured.
  - An old repository keeping its kept refs or its remote, and the file not written after its sweep.
  - `.keep` files or the caches left, no object check, no ref re-read, `--plan` sweeping or making a bare repository, and a failed fetch hiding the sweep.
  - The kept-ref pattern widened.
  - The lock: a held lock not refused, and a release that never unlocks.

  Not covered: `main`'s and `setup.ts checkout`'s own taking of the lock, since no self-check runs those paths whole with a second process.

**Measured after.** On a copy of the runner's live bare repository, an old-style one:
- The first sweep deleted all 105 refs and made `main` again from `origin/main`, in 5.5 s with the fetch and fsck.
- Objects fell from 142,826 to 76,767, and packs from 329 MB to 153 MB in one.
- The next run swept nothing, in 0.1 s.
- A worker clone through `CLONE_MAIN` took 3.7–7.5 s.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The cleanup ran only in a run that deleted a ref, so a run stopped after the deletes left the objects for good | cold read | the `ob1-sweep-pending` marker |
| 1 | `gc --prune=now` could drop objects another git process was writing in the bare repository | cold read | prune to the sweep's start, then `fsck --unreachable`; the `--prune=now` mutant drops the in-flight commit |
| 1 | An old repository kept an `agent/` branch that may be the checkout's own | cold read | an old repository keeps `main` alone (pass 2: no ref) |
| 1 | A `.keep` pack survives gc, and nothing checked the objects were gone | cold read | `.keep` files removed, and `fsck --unreachable` |
| 1 | An old repository kept a `remote.origin` naming the checkout | cold read | removed at its sweep |
| 2 | The sweep's `.keep` removal and prune could meet an import or a clone in flight in another runner process | cold read | `lockBareRepo`, held by `--execute` and `setup.ts checkout` |
| 2 | An old repository's kept `main` may carry the checkout's unpushed commits, and the fetch then refuses at every run | cold read | an old repository keeps no ref, and `main` is made again from `origin/main` |
| 2 | A planted `remote.origin.url` turned the mode to "old repository" and deleted every run branch | cold read | the mode is the `ob1-runner-made` file |
| 2 | `--plan` deleted refs and pruned | cold read | `--plan` never sweeps; it names what a sweep would delete |
| 2 | With every ref deleted, the commit-graph named the pruned commits and fsck failed | run-it | the caches removed before the prune |
| 3 | `--plan`'s unlocked fetch could meet a sweep's `.keep` removal and prune, losing the pack it was writing | cold read | `--plan` takes the lock |
| 3 | Two takers of a stale pid-file lock could both hold it, and a reused pid blocked every runner | cold read | a kernel `flock`, dropped when its process ends |
| 3 | The prune date was the start second itself, and git prunes an object whose mtime equals it | cold read | a second before the start; the self-check stamps an object in the start second |
| 3 | `--execute` released the lock only at the process's exit | cold read | released when `main()` returns |
| 3 | `--plan` made a bare repository, and a marker write could throw | cold read | `--plan` makes none; the writes return problems |
| 3 | A fetch that failed after a sweep hid what the sweep had deleted | cold read | the problem says it |
| 4 | `--execute` swept before its own checks and said so only once they passed | cold read | the sweep is said as soon as it is done |
| 4 | Any `flock` failure read as a lock held by another runner | cold read | the refusal leaves room for a filesystem without flock |
| 4 | The multi-pack-index's bitmap, reverse index and chain outlived it | cold read | every `multi-pack-index*` file removed; the fixture writes one |

**Tidied while the files were open.** After the fourth pass, docblocks, comments and five row labels were brought up to what the code and rows do, and the fixture's repeated steps shared, with every mutant verdict the same.

**Not taken.** Disabling `git maintenance` in the bare repository (review pass 4): the runner never registers it for a schedule, and one registered by hand can only make a sweep refuse until the next. The README says the schedule is outside the lock. Taking `remote.origin.url` out of the push's allowlist once a repository is swept (review pass 3): `remote.origin`'s every other key is refused, and a push to an explicit URL reads no `remote.origin.url`, while the config check before an old repository's first sweep needs it. Removing the clone's `origin` remote: a session's profile can't read the bare repository (the sandbox's `denyRead` of the home directory, and `blockReadsOutsideWorkingDirectories` for the tools), and agents read `origin/main` for their diffs. Folding in SMD-4513: a new install's plain clone copies the bare repository's object store, which after the sweep holds `main` and the runner's own branches alone. But an install made from an old repository before this change still holds every branch it had, until SMD-4513 remakes it. The same profile keeps a session out of the install. That ticket stays open for it.
