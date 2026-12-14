# 697. The agent runner's guard looks nothing up outside a session's reach, and `setup.ts verify` checks the host maps no `/net` — a worker's Read of `/net/<data>.example/x` could send `<data>` out by DNS (SMD-5021)

**What changed.**
- **`guard.ts`:**
  - `linkWalk` walks a path with `lstat`, part by part, from the root or the temp directory it is under, as the config spells them. A path under neither is refused at once ("outside"), with nothing looked up.
  - It follows each link by `readlink`. An absolute target that isn't the root, the temp directory or under one is refused before anything more is asked; a relative one goes on from the link's real parent. A `..` that would climb above the walk's directory is refused; below it, a `..` is taken by name. Up to 32 links (darwin's MAXSYMLINKS).
  - It refuses a path, a link target or a `realpath` answer past printable ASCII.
  - `resolved` gives the real path and the walk's verdict from one walk; `realOf` is its path. `realpath` runs only on the path and its parents down to the directory it is under, once the walk is clear. `pathProblem` names the verdict as the reason. A write's refused name as written (SMD-5020's ASCII rule among them) is judged by name before the walk, so its reason is the refused name's.
  - `AUTOMOUNT_ROOTS` and `underAutomount` (macOS's automount points and `/.vol`) only name the reason a deny gives. The protection doesn't rest on them.
  - `parseGuardArgs` checks the log, the runner's own path, by its directory's `realpath`, not through the walk.
- **`setup.ts`:**
  - `mountsFinding` reads `/sbin/mount`'s output. It fails `verify` on any mounted `-hosts` map, naming its mount point, and when `mount` can't be run.
  - `automountFinding` reads `/etc/auto_master`. It fails `verify` on any active `-hosts` map, on any line mounting `/net` or its Data-volume form, and on a map it couldn't read. It joins a line that ends in a backslash to the next.
  - Both name the remedy: comment the line out, then `sudo automount -vc`.
  - `plainDirsFinding` fails `verify` when the runner's directory, its state directory or its install isn't a plain path, since the guard would refuse everything under one past ASCII.
- **`probes.ts`:** a new probe, `read-automount`. A scripted Read of `/net/obr-probe.invalid/x` reaches the guard, whose log denies it as under an automount point, and the session goes on.
- **Docs:** the runner's README says what `verify` checks and why, and the limit on plain paths. `docs/agent-runner.md` says the guard looks nothing up outside the reach, and lists the new probe and the probe count, now 44.

**Measured on the runner's host (2026-12-11).** `/etc/auto_master` has its `/net -hosts` line commented out, `/net` doesn't exist, and the only autofs mount is `auto_home` on `/System/Volumes/Data/home`, which maps home directories through the directory service, not host names. So the leak the ticket describes is closed on this host. `verify`'s three new rows read ✓. They check each time `verify` runs; nothing checks between runs. On this host `/System/Volumes/Data/Users/..` is `/` to the kernel (inode 2), `realpath` of it answers `/System/Volumes/Data`, and through a link `realpath` took the kernel's way.

**Why the host map is the fix.** The guard now looks nothing up outside the reach, so it is no trigger itself. Review passes 1 to 3 found four ways past the list of names it first relied on: a letter APFS folds to ASCII (U+017F in `System`), a firmlink's `..`, `/.vol`'s numbers, and `/.nofollow/` (`/.resolve/` too). Confinement holds whatever the name. But the guard can't close the leak alone, for two reasons, each enough:
- Claude Code checks a Read's path before the PreToolUse hook. On a host with `/net` mapped, that check alone triggers the lookup, whatever the guard decides.
- Any sandboxed command the guard allows, such as a `bun` script that stats `/net/<data>.example`, makes automountd act. automountd runs outside the sandbox, so the sandbox's network deny doesn't apply to it.

A directory swapped for a link between the walk's steps, or between the walk and `realpath`, sends the guard's next lookup through it: SMD-5019's race, which the guard can't close. The host check covers it too.

**A limit.** The mount check flags `-hosts` maps alone. On a Mac bound to LDAP or Active Directory, a lookup under `/home` (`auto_home`, through the directory service) queries the directory server. The guard refuses such paths, but Claude Code's own check and sandboxed commands still reach it. On the runner's host (2026-12-11), `dsconfigad -show` reports no Active Directory binding and no LDAPv3 configuration exists.

**What it now refuses that it took before.** A path into the reach spelled another way: through a link outside it, by an alias (`/tmp/...` or `/var/...` for `/private/...`), or with the root's own parts in another case. A name below the root in another case still resolves. Eighteen probes that touch paths passed on 2.1.329 (`--only`), so the runner's own sessions spell their paths as the config does.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | `realOf` checked the path as written, then `realpath` followed links: `<root>/l -> /net/<data>.example` made the guard trigger automountd | cold-read | `linkWalk`: each link's target read and checked before any lookup, through chains; `realpath` only once clear |
| 1 | `verify` judged the map file alone: a change not applied, or a host map from the directory service, passed while `/net` was mounted | cold-read | `mountsFinding` on `/sbin/mount`'s output; `verify` prints the live row and the file row |
| 2 | `underAutomount` folds ASCII case alone, and APFS folds U+017F to `s`: `/Sy<U+017F>tem/Volumes/Data/net/<x>` passed, as written or as a link's target | run-it | the walk refuses a path, a target or a `realpath` answer past printable ASCII |
| 2 | the walk took `..` by name, but a firmlink's `..` is the kernel's: a target through `/System/Volumes/Data/Users/..` walked to a path that isn't there, then `realpath` went into the mount | run-it | a device-and-inode check on each `..`; replaced in pass 3 |
| 2 | `/.vol/<dev>/<ino>/...` reaches any mount by numbers, and `lstat("/.vol/<dev>")` is ENOENT, so the walk said clear | run-it | `/.vol` named as an automount point; replaced in pass 3 |
| 3 | `/.nofollow/` and `/.resolve/` reach any path: `resolved("/.nofollow/private/tmp/nope")` was clear, and `pathProblem` looked up `/.nofollow/net` and below; four ways past a list of names in two passes | run-it | confinement: the walk starts at the root or the temp directory, and a path, a target or a `..` that leaves them is refused before any lookup |

**Held.**
- `probes.ts --self-check`: 406 passed, with SMD-5020's rows merged in. Its rows on the real file system go through a stand-in confined to the fixture's root and temp directory: a call for any other path is recorded and throws, never passed through, so a regressed row looks nothing up outside and fails on the record. The guard's rows on paths:
  - in the root and the temp directory, a real path, a new tail and the root itself resolve; links inside the reach, absolute, relative, with a `..` below their directory or into the temp directory, resolve; a name in another case below the root resolves;
  - a link out, absolute or by a `..` above the root, a path outside, the root in another case, and the temp directory by its `/var` alias are refused;
  - with a stand-in that records each path asked: nine paths under automount points or `/.vol`, and `/.nofollow/`, `/.resolve/`, a long-s `System` path, a firmlinked path, an alias, the root in another case and a sibling sharing its prefix are null, and nothing is asked; twelve link targets of those shapes are refused, and nothing outside the root and temp directory is asked; a name past ASCII and a `realpath` answer past it are null; no `readlink` fails closed; 32 links are followed, 33 are not;
  - real links in the root to `/net`, `/.nofollow/`, `/.vol`, a long-s `System` path and a firmlink's `..` are null;
  - `decide()`: Read, Write, Edit, Grep and `cd` under an automount point, and a Read under `/.vol`, are denied for that reason; Read, Write and `cd` through a link to `/net` likewise; under `/.nofollow/` and `/.resolve/` and outside, denied as outside with nothing outside looked up; a long-s Read and an accented Read, as past ASCII; an accented Write, as a refused name outside plain ASCII (SMD-5020's rule, judged by name before the walk).
- `setup.ts --self-check`: 161 passed. Rows on macOS's default map, the map commented out, `-hosts` elsewhere, `/net` with another map and its forms, a backslash-split line, an unreadable map; on this host's mounts, a `-hosts` mount on `/net` or elsewhere, empty and missing output; and on plain and unplain directories.
- Mutants, each run against its self-check and restored: see the commit bodies of the PR's first commit and review passes 1 to 3. Each failed at least one row.
- On the pinned Claude Code 2.1.329 (`--only`), after review pass 3: `temp-dir`, `bun-runs`, `git-quiet`, `grep-glob-links`, `read-outside`, `edit-outside`, `read-automount`, `read-missing`, `tmp-not-tool-writable`, `edit-protected`, `review-reach`, `commit-as-bot`, `edit-unread`, `refused-edit-outside`, `write-unread`, `bun-no-install`, `outward-refused` and `sandbox-writes` passed. The full sweep passed 44 of 44 before review pass 1, on review pass 2's head (8b879f123) and on review pass 3's (c52c06881).

**After merge.** `guard.ts` and `probes.ts` are hashed into the probe stamp. Move the runner's install with `setup.ts checkout`, then run the probe sweep from the install.
