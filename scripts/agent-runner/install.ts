/**
 * install.ts — the two things a probe stamp names and nothing made (SMD-4491): the runner's own copy of the pinned
 * Claude Code, and the runner's own checkout. A run starts only under a stamp that matches both, and both were lost
 * once without a word: the binary lived in Claude Code's versions directory, which its updater prunes, and the
 * checkout was a worktree removed when its branch merged.
 *
 *   - copyClaude puts a Claude Code binary at <state>/claude/<version>, owner-only, and answers its checksum;
 *   - makeInstall makes <state>/install, holding main of the runner's bare repository alone, at one commit of it, or
 *     moves it to a newer commit, and names each probed file the move changed; with the commit's run-time packages
 *     installed first and put in it after (install-packages.ts, SMD-5376);
 *   - stampReport says, before a run is tried, whether the stamp's binary and install are still there and still as
 *     probed, and whether the host is, and names what isn't. It is not every check a run makes: the flags a run is
 *     given and the stamp's own list of probes are stampProblem's alone (probes.ts).
 *
 * Nothing here is hashed into the probe stamp (profile.ts's PROFILE_FILES), and nothing hashed imports it.
 */

import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { GitRun } from "./gate.ts";
import { START_FLAGS, isObject, shownText, startFlagsProblem } from "./guard.ts";
import { PACKAGES_DIR, PACKAGES_RUNNER_DIR, clearPackages, dropStaged, packagesHeld, packagesProblem, packagesReport, pinsOf, putPackages, stagePackages, type PackagesInstall, type Pins, type Staged } from "./install-packages.ts";
import { PROFILE_FILES, sha256Hex } from "./profile.ts";
import { markerAt, writeNoFollow } from "./session.ts";
import { STAMP_FILE, developerGit, hostStamp, type Host } from "./probes.ts";
import { pruneUnreached, unreachedObjects } from "./prune.ts";

/** Where the runner keeps its copies of Claude Code, under its state directory: one file per version. */
export const CLAUDE_DIR = "claude";
/** The runner's own checkout, under its state directory (docs/agent-runner.md, "Secrets and records"). */
export const INSTALL_DIR = "install";

const VERSION = /^\d+\.\d+\.\d+$/;

/** The version a Claude Code binary names itself, from its `--version` line (`2.1.329 (Claude Code)`), or null. */
export function claudeVersion(output: string): string | null {
  const first = output.trim().split(/\s+/)[0] ?? "";
  return VERSION.test(first) ? first : null;
}

export type ClaudeCopy = { path: string; sha256: string; version: string; copied: boolean };

/**
 * Copies a Claude Code binary to `<state>/claude/<version>`: the directory 0700, the file 0500, never through a link.
 * A copy already there with the same bytes is left as it is (`copied: false`); one with other bytes is refused, since
 * a stamp may name it. Throws with the reason for anything refused.
 */
export function copyClaude(state: string, source: string, version: string): ClaudeCopy {
  if (!VERSION.test(version)) throw new Error(`${shownText(version, 40)} is not a version (x.y.z)`);
  let isFile = false;
  try {
    isFile = statSync(source).isFile();
  } catch {
    // reported below
  }
  if (!isFile) throw new Error(`${shownText(source)} is not a file`);
  const sha256 = sha256Hex(readFileSync(source));
  const dir = join(state, CLAUDE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a symlink`);
  chmodSync(dir, 0o700);
  const path = join(dir, version);
  let there: ReturnType<typeof lstatSync> | null = null;
  try {
    there = lstatSync(path);
  } catch {
    // not there yet
  }
  if (there) {
    if (!there.isFile()) throw new Error(`${path} is there and is not a plain file`);
    if (sha256Hex(readFileSync(path)) !== sha256) throw new Error(`${path} holds other bytes than ${shownText(source)}: a stamp may name it, so it is left alone (remove it yourself to replace it)`);
    chmodSync(path, 0o500);
    return { path, sha256, version, copied: false };
  }
  // COPYFILE_EXCL: never over a file or a link that appeared since the look above.
  copyFileSync(source, path, constants.COPYFILE_EXCL);
  chmodSync(path, 0o500);
  if (sha256Hex(readFileSync(path)) !== sha256) throw new Error(`${path} does not read back as ${shownText(source)}`);
  return { path, sha256, version, copied: true };
}

/**
 * What a make did about the commit's run-time packages: its pins; whether they were installed now, were held as they
 * were (neither a pin nor the lockfile moved, the files as put), were staged and not put (the lockfile git wrote out
 * is not the commit's), or the commit pins none, with what an earlier commit's left in the install then removed or
 * nothing there; and why a put or a removal failed, the move made.
 */
export type InstallPackages = { pins: Pins; put: "installed" | "staged, not put" | "as they were" | "none" | "removed"; problem: string | null };

export type InstallResult =
  | { ok: true; path: string; commit: string; from: string | null; changed: string[]; changedProblem: string | null; tidyRan: boolean; tidied: number; tidyProblem: string | null; packages: InstallPackages }
  | { ok: false; problem: string };

/**
 * Where a first make builds the install, under the state directory, before it is renamed to INSTALL_DIR once it is at its
 * commit: so `install` is there whole or not at all, and a make stopped partway (a signal, a crash) leaves this, which the
 * next make removes, not an `install` every later make would refuse.
 */
export const INSTALL_MAKING = `${INSTALL_DIR}.making`;

/** The one ref the install holds: the source's main, where the fetch puts it. */
export const INSTALL_REF = "refs/remotes/origin/main";
/** The fetch that brings it, the same at a make and a move, and the one `remote.origin` names: main alone, no tags. */
const MAIN_FETCH = `+refs/heads/main:${INSTALL_REF}`;
/** The file in the install's `.git` that says a tidy began and has not finished: the next make or move finishes it (tidyInstall). */
export const TIDY_PENDING = "ob1-tidy-pending";

/**
 * Makes the runner's checkout, `<state>/install`, at `commit`, or moves the one there to it, on a detached HEAD: no
 * branch to drift, and nothing shared with a worktree a task works in. It is made empty (`git init`) and given the
 * runner's bare repository (`source`) as its `origin`, and at a make and a move alike it fetches the source's main alone,
 * through git's transport, so only the objects main reaches come in. A clone would copy the source's whole object
 * store, every branch's objects with it, `--single-branch` or not (SMD-4513). `commit` must be a commit of that main. A
 * checkout with changes of its own is refused, not overwritten.
 * A first make builds it at INSTALL_MAKING and renames it into place once it is at `commit`.
 * Then tidyInstall takes out anything else an install made before SMD-4513 holds; `tidied` counts the refs it deleted,
 * and `tidyRan` says whether one ran (one left pending, finished, among them). A tidy that fails leaves the move made,
 * and says why in `tidyProblem`; the next make or move finishes it.
 * `changed` names each probed file that differs between the commit it was on and the one it is on now: any there
 * means the probe sweep must run again from it; `changedProblem` says, the move made, when that couldn't be read.
 * `from` is null for a checkout just made. An install that is not its own repository's top, with its git directory at
 * its own `.git`, is refused before anything is written: git looks upward, so one whose `.git` is gone or broken would
 * be read as the repository it sits in; and one whose `.git` is a file (a linked worktree, a `--separate-git-dir`
 * clone) shares refs or objects kept elsewhere, which the tidy would delete and prune.
 * The commit's run-time packages (its `scripts/package.json`'s `dependencies`; install-packages.ts) are installed
 * before the checkout, away from the install, from the commit's own package.json and bun.lock, by `packages.install`:
 * one that fails leaves the install where it was (on a first make, makes none). They are put in the install once it
 * is at the commit, the lockfile there the commit's own text. A move that changes neither a pin nor the lockfile, the
 * packages there as they were put, installs nothing and asks the network nothing; one that needs an install is
 * refused when no `packages` is given. At a commit that pins nothing, the install's node_modules and the record of it
 * are removed.
 */
export function makeInstall(git: GitRun, state: string, source: string, commit: string, packages?: { install: PackagesInstall; now: Date }): InstallResult {
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, problem: `${shownText(commit, 60)} is not a full commit id` };
  const path = join(state, INSTALL_DIR);
  const fail = (what: string, stderr: string): InstallResult => ({ ok: false, problem: `${what}: ${shownText(stderr, 300)}` });
  let from: string | null = null;
  let work = path;
  if (existsSync(path)) {
    // A home directory under git, say, or the bare repository a linked worktree shares: the move, the tidy's ref
    // deletions and its prune would land there.
    const where = git(["-C", path, "rev-parse", "--show-toplevel", "--absolute-git-dir"]);
    const [top = "", gitDir = ""] = where.stdout.trim().split("\n");
    if (where.code !== 0 || realOf(top) !== realOf(path) || realOf(gitDir) !== realOf(join(path, ".git"))) return fail(`${path} is there and is not a repository of its own, its git directory its own .git${where.code === 0 ? ` (git finds ${shownText(top)}, its git directory ${shownText(gitDir)})` : ""}: look at it, remove it, and run \`setup.ts checkout\` again`, where.stderr);
    const head = git(["-C", path, "rev-parse", "HEAD"]);
    // Not removed here: it may be anything. A clone stopped partway before SMD-4513 left one with no commit.
    if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) return fail(`${path} is there and is not a checkout at a commit (a make stopped partway before SMD-4513 leaves one so): look at it, remove it, and run \`setup.ts checkout\` again`, head.stderr);
    from = head.stdout.trim();
    const status = git(["-C", path, "status", "--porcelain", "-z", "--untracked-files=normal"]);
    if (status.code !== 0) return fail(`${path}'s status couldn't be read`, status.stderr);
    // Named, with how each is put back: this is also what answers the command a refused run was told to run.
    const own = statusEntries(status.stdout);
    if (own.length > 0) return { ok: false, problem: `${path} has changes of its own (${changesWords(own)}): it is left as it is. ${PUT_BACK(path)}` };
    // And under scripts/ the ignored too, as a run reads it: what refuses a run refuses a move, by the same reading.
    const scripts = scriptsProblem(git, path);
    if (scripts !== null) return { ok: false, problem: `${scripts}: it is left as it is` };
  } else {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    work = join(state, INSTALL_MAKING);
    // A make stopped partway may have left this: the bare repository's lock, held by the caller, means no make is
    // running it now.
    const left = removed(work);
    if (left) return { ok: false, problem: `${work}, left by a make stopped partway, couldn't be removed: ${left}` };
    const made = git(["init", "--quiet", work]);
    if (made.code !== 0) return fail(`making ${work} failed${removed(work) ? " (and it couldn't be removed)" : ""}`, made.stderr);
  }
  // An install being made and not put at its commit is removed, so the next try is a first make again. One that was
  // there before stays as it was.
  let staged: Staged | null = null;
  const undo = (r: InstallResult): InstallResult => {
    // Packages staged for a move that was then not made are no one's: the next make stages its own.
    if (staged !== null) dropStaged(state);
    const left = from === null ? removed(work) : null;
    return left && !r.ok ? { ok: false, problem: `${r.problem}; and ${work} couldn't be removed: ${left}` } : r;
  };
  if (from === null) {
    const remote = git(["-C", work, "remote", "add", "-t", "main", "--no-tags", "origin", source]);
    if (remote.code !== 0) return undo(fail(`naming ${source} as ${work}'s origin failed`, remote.stderr));
  }
  const fetched = git(["-C", work, "fetch", "--quiet", "--no-tags", source, MAIN_FETCH]);
  if (fetched.code !== 0) return undo(fail(`fetching ${source} into ${work} failed`, fetched.stderr));
  // Only a commit of main: an install made before SMD-4513 holds every branch of the bare repository until its tidy,
  // the branches agent sessions wrote among them. The install is the code that holds a session, so it is never put at
  // one of those.
  const onMain = git(["-C", work, "merge-base", "--is-ancestor", commit, INSTALL_REF]);
  if (onMain.code !== 0) return undo({ ok: false, problem: `${commit} is not a commit of main in ${source}: the install is put only at one` });
  // What a refusal leaves: nothing made, on a first make; else the install where it was.
  const asItWas = (): string => (from === null ? "no install was made" : "the install is left as it was");
  // The commit's run-time packages, staged before anything moves (install-packages.ts). A commit with no package.json
  // there, or one that pins nothing, has none: a commit from before SMD-5376.
  let pins: Pins = {};
  let lockText = "";
  // Whether the commit has the file is asked first, so a read of it that fails is a failure and not a commit that pins nothing.
  const listed = git(["-C", work, "ls-tree", "--name-only", commit, "--", `${PACKAGES_DIR}/package.json`]);
  if (listed.code !== 0) return undo(fail(`${commit}'s tree couldn't be read for ${PACKAGES_DIR}/package.json: ${asItWas()}`, listed.stderr));
  if (listed.stdout.trim() !== "") {
    const manifest = git(["-C", work, "show", `${commit}:${PACKAGES_DIR}/package.json`], { maxBytes: 1_000_000 });
    if (manifest.code !== 0 || manifest.overflow) return undo(fail(`${commit}'s ${PACKAGES_DIR}/package.json couldn't be read: ${asItWas()}`, manifest.overflow ? "it is over a megabyte" : manifest.stderr || "git said nothing"));
    const want = pinsOf(manifest.stdout);
    if (!want.ok) return undo({ ok: false, problem: `${commit}'s ${PACKAGES_DIR}/${want.problem}: ${asItWas()}` });
    pins = want.pins;
    const names = Object.keys(pins).sort();
    if (names.length > 0) {
      // The lockfile is read at every make that pins a package: packages put from another lockfile are not held,
      // whatever the pins say.
      const lock = git(["-C", work, "show", `${commit}:${PACKAGES_DIR}/bun.lock`], { maxBytes: 4_000_000 });
      if (lock.code !== 0 || lock.overflow) return undo(fail(`${commit} pins ${names.join(", ")} and its ${PACKAGES_DIR}/bun.lock couldn't be read: ${asItWas()}`, lock.overflow ? "it is over four megabytes" : lock.stderr || "git said nothing"));
      lockText = lock.stdout;
      if (!(from !== null && packagesHeld(state, path, pins, lock.stdout))) {
        if (packages === undefined) return undo({ ok: false, problem: `${commit} pins ${names.join(", ")}, and this make was given no way to install them: ${asItWas()}` });
        const made = stagePackages(state, manifest.stdout, lock.stdout, pins, packages.install, packages.now);
        // Why an install was needed, and what it needs: an operator offline is refused a move back, too.
        if (!made.ok) return undo({ ok: false, problem: `${made.problem}. The packages had to be installed for this make (${from === null ? "it is the first" : "the install's are not held as put for this commit's pins and lockfile"}), which needs the registry: ${asItWas()}` });
        staged = made.staged;
      }
    }
  }
  const out = git(["-C", work, "checkout", "--quiet", "--detach", commit]);
  if (out.code !== 0) return undo(fail(`${work} couldn't be put at ${commit}`, out.stderr));
  const now = git(["-C", work, "rev-parse", "HEAD"]);
  if (now.code !== 0 || now.stdout.trim() !== commit) return undo(fail(`${work} is not at ${commit} after the checkout`, now.stderr));
  if (work !== path) {
    try {
      renameSync(work, path);
    } catch (e) {
      return undo({ ok: false, problem: `moving ${work} to ${path} failed: ${(e as Error).message}` });
    }
  }
  // The install is at the commit: its packages go in now. A put that fails leaves the move made, and is said; a run is
  // refused for it (packagesProblem) until a later make puts them. At a commit that pins nothing, what an earlier
  // commit's left there goes, so nothing stays that a file could import with no record to cover it.
  let put: InstallPackages;
  if (Object.keys(pins).length === 0) {
    const cleared = clearPackages(state, path);
    put = { pins, put: cleared.removed ? "removed" : "none", problem: cleared.problem };
  } else if (staged === null) {
    // Held as they were: what a make stopped partway left staged is no one's.
    put = { pins, put: "as they were", problem: dropStaged(state) };
  } else {
    // The lockfile as git wrote it out is the one staged from: a line-ending rule would make it another, and a run
    // could not tell that from an edit (it reads the file). The repository has no such rule (check 66); the
    // maintainer's own attributes file (`~/.config/git/attributes`) could hold one, and this is what says so.
    let written: string | null;
    try {
      written = readFileSync(join(path, PACKAGES_DIR, "bun.lock"), "utf8");
    } catch {
      written = null;
    }
    put = written === lockText ? { pins, put: "installed", problem: putPackages(state, path, staged) } : { pins, put: "staged, not put", problem: `the install's ${PACKAGES_DIR}/bun.lock, as git wrote it out, is not the commit's own text (a line-ending rule, in the repository's attributes or your own, say): the packages are staged at ${shownText(staged.nodeModules, 4096)} and were not put, since no run could tell that file from an edited one. Take the rule off that file (one in the commit's own .gitattributes is the commit's: move the install to a commit without it), remove ${shownText(join(path, PACKAGES_DIR, "bun.lock"), 4096)}, put it back with \`git -C ${shownText(path, 4096)} checkout -- ${PACKAGES_DIR}/bun.lock\` (git holds the file as it is for unchanged, and writes it out again only once it is gone), and run this again` };
  }
  let changed: string[] = [];
  let changedProblem: string | null = null;
  if (from !== null && from !== commit) {
    // The move is made by now: a diff that fails is said beside it, and the tidy still runs.
    const diff = git(["-C", path, "diff", "--name-only", from, commit, "--", ...PROFILE_FILES]);
    if (diff.code !== 0) changedProblem = `${path} is at ${commit}, but the probed files' changes since ${from} couldn't be read: ${shownText(diff.stderr, 300)}`;
    else changed = diff.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  }
  // After the checkout, so a commit the install was on and leaves is pruned with the rest when nothing else reaches it.
  const tidied = tidyInstall(git, path, source);
  // A marker that is no plain file stays one, so the next move refuses again: its problem says what to do instead (SMD-4773).
  const tidyProblem = tidied.problem === null ? null : `${path} is at ${commit}, but ${tidied.problem}${tidied.stuck ? "" : ". The next `setup.ts checkout` finishes it"}`;
  return { ok: true, path, commit, from, changed, changedProblem, tidyRan: tidied.ran, tidied: tidied.deleted, tidyProblem, packages: put };
}

/**
 * Whether `here`, the checkout a command runs from, is the runner's install in `state`. The record of the packages is
 * of that install alone: `setup.ts checkout` writes it, and puts packages nowhere else.
 */
function isTheInstall(state: string, here: string): boolean {
  return realOf(here) === realOf(join(state, INSTALL_DIR));
}

/**
 * The entries of a `git status --porcelain -z`: each its two letters and its path, the path as it is. A rename's or a
 * copy's entry is followed by the path it came from, which is put in the entry.
 */
function statusEntries(stdout: string): { code: string; path: string; from?: string }[] {
  const fields = stdout.split("\0");
  const entries: { code: string; path: string; from?: string }[] = [];
  for (let k = 0; k < fields.length; k++) {
    const field = fields[k] as string;
    if (field === "") continue;
    const code = field.slice(0, 2);
    entries.push(/[RC]/.test(code) ? { code, path: field.slice(3), from: fields[++k] ?? "" } : { code, path: field.slice(3) });
  }
  return entries;
}
/** A path as a refusal shows it: as it is, or, where showing it would change it (a space at its end, a line break), as a string in quotes. */
const pathWords = (path: string): string => (shownText(path, 4096) === path ? path : JSON.stringify(path));
/** The first five entries of git's status, and how many more: what a refusal names. */
function changesWords(entries: { code: string; path: string; from?: string }[]): string {
  return `${entries.length} path(s): ${entries.slice(0, 5).map((e) => `${e.code.trim()} ${pathWords(e.path)}${e.from === undefined ? "" : ` (from ${pathWords(e.from)})`}`).join("; ")}${entries.length > 5 ? `; and ${entries.length - 5} more` : ""}`;
}
/** How a change in the install is put back: from its commit, the index and the file both, so a change that was staged goes too. */
const PUT_BACK = (install: string): string => `Put a changed file back with \`git -C ${shownText(install, 4096)} restore --source=HEAD --staged --worktree -- <its path>\` (a renamed one by both its paths), and remove what was added (an entry that begins ?? or !!)`;

/**
 * What under the install's scripts/ is other than its commit has it, or null: asked of git, the ignored shown too.
 * One thing is expected there beside the commit's files, the node_modules that was put (its content is
 * packagesProblem's to read), and Finder's files are let be. Anything else can turn a package's name away from
 * what was put, or is a change to the runner's own code: a node_modules nearer the importing file wins; Bun reads a
 * tsconfig's or a jsconfig's `paths`, and a package.json's own name and `exports`, from the importing file's
 * directory upward; an edited bun.lock or package.json is not the one the packages were put from. Review pass 1
 * listed three such names and pass 2 found a fourth, so this lists what may be there instead. An empty directory is
 * not seen by git, and turns nothing, unless an ignore rule names it: an empty node_modules is listed, and refused
 * like a full one. Bun's own resolver is not asked: within one process it answers from what it
 * first saw (measured), so a check after a put would read the state before it.
 *
 * The answer is git's, of the install's own `.git`: an index entry marked skip-worktree or assume-unchanged, or a
 * clean filter in its config, changes it (a work tree named there does not: git is told this one, and, the
 * repository being named, does not ask whose it is). That needs a writer in the install's `.git`, who could
 * as well edit the runner's code; this is for what an accident leaves. The maintainer's own ignore file
 * (`~/.config/git/ignore`) is read, since the runner's git runs on the real home: a path it ignores is listed as
 * ignored, and refused all the same.
 */
export function scriptsProblem(git: GitRun, install: string): string | null {
  // Named, not found: with the install's .git gone, git would answer for a repository above it. And listed one
  // way whatever the install's own config says: untracked files shown, each ignored path by itself (a directory
  // left holding Finder's file alone would otherwise be one entry, and no one's to let be), submodules read, and each
  // entry ended by a NUL with its path as it is (`-z`): git otherwise writes a name with a space or a letter outside
  // ASCII in quotes, or not, as the install's config says.
  const status = git(["--no-optional-locks", `--git-dir=${join(install, ".git")}`, `--work-tree=${install}`, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none", "--", PACKAGES_DIR]);
  if (status.code !== 0) return `whether the install has changes of its own under ${PACKAGES_DIR}/ couldn't be read (${shownText(status.stderr.trim() || "git said nothing", 200)}): look at ${shownText(install, 4096)}`;
  const other = statusEntries(status.stdout).filter((e) => !(e.code === "!!" && (e.path === `${PACKAGES_DIR}/node_modules/` || e.path.endsWith("/.DS_Store"))));
  if (other.length === 0) return null;
  return `the install has changes of its own under ${PACKAGES_DIR}/ (${changesWords(other)}), where one can turn a package's name away from what was put, or is a change to the runner's own code. ${PUT_BACK(install)}`;
}

/**
 * The run's check of the install's run-time packages, from the checkout the run starts from: that the install's
 * scripts/ is as committed (scriptsProblem), then that its packages are the record's (install-packages.ts
 * packagesProblem). From any checkout but the install it is null: no record covers that checkout's node_modules, no
 * `setup.ts checkout` could mend it, and whether a run may start from there at all is the probe stamp's to say (it
 * names the checkout it was made from).
 */
export function runPackagesProblem(git: GitRun, state: string, here: string): string | null {
  return isTheInstall(state, here) ? (scriptsProblem(git, here) ?? packagesProblem(state, here)) : null;
}

/** A name loadPackaged takes: one `.ts` file of the runner's own directory, with no path. */
const PACKAGED_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ts$/;

/**
 * Loads `file`, a file of the runner's that imports a run-time package: the one way such a file is loaded. The
 * run's check is asked first, of `here` (runPackagesProblem), and the file is loaded from `here`'s own runner
 * directory only when that holds. So a changed package's code never runs before the refusal, wherever in a tick the
 * caller stands (step 0 runs before a run's own check, and on a tick that takes nothing), and no file that launchd or
 * an operator starts needs a package in order to load. The consistency checker's check 66 holds the other half: a
 * file RUNNER_PACKAGES lists is imported, in any form Bun's parser lists, by no file but another it lists, has its
 * path written as a string in none, and is no command.
 *
 * A file that can't be loaded is answered as a problem. So is a start without the runner's three flags: without the
 * third Bun would ask the registry for a package it can't find, and a real one would be fetched and run with no
 * word; the other two keep a `.env` and a `bunfig.toml` from the start.
 *
 * `state` is the runner's own state directory and `here` the checkout the caller's file is in, by its whole path.
 * The check is of `state`'s install: where `here` is not that install nothing is checked, as runPackagesProblem
 * says, and the file loads `here`'s own node_modules. That is so of a self-check's made-up state directory too,
 * even when the self-check is started from the install. Each call makes the whole reading (git's, and the digest);
 * the module, once loaded, is the process's, and a later call checks again and gives the same one.
 */
export async function loadPackaged<T>(git: GitRun, state: string, here: string, file: string): Promise<{ ok: true; module: T } | { ok: false; problem: string }> {
  if (!PACKAGED_FILE.test(file)) return { ok: false, problem: `${shownText(JSON.stringify(file), 100)} is no file of the runner's own directory (a name ending .ts, with no path)` };
  // A path that is not whole would be read by Bun as a package's name.
  if (!isAbsolute(here)) return { ok: false, problem: `${shownText(JSON.stringify(here), 200)} is not a checkout's whole path, so no file is loaded from it` };
  const unflagged = startFlagsProblem(process.execArgv);
  if (unflagged !== null) return { ok: false, problem: `${file} is not loaded: ${unflagged}` };
  const problem = runPackagesProblem(git, state, here);
  if (problem !== null) return { ok: false, problem };
  try {
    return { ok: true, module: (await import(join(here, PACKAGES_RUNNER_DIR, file))) as T };
  } catch (e) {
    return { ok: false, problem: `${file} couldn't be loaded: ${shownText(String((e as Error)?.message ?? e).split("\n")[0], 300)}` };
  }
}

/** Set, to the pid of the start that made it, for the one start a self-check makes of itself with the runner's flags (`startedAgainWithFlags`), so that start never makes another. */
export const CHECK_RESTARTED = "AGENT_RUNNER_CHECK_RESTARTED";

/**
 * For a self-check that needs a file loadPackaged loads: CI, and anyone, starts a self-check with no flag, and
 * loadPackaged loads nothing in such a process. Called first in the self-check: in a process started with the
 * runner's three flags it gives null, and the self-check goes on. In one started without them it starts the same
 * file again with the three and the same arguments (any other flag of Bun's the first start had is not carried),
 * its output going where the first start's goes, waits, and gives that start's exit code for the self-check to
 * return, having run nothing itself. A start that a signal ended gives 1, and the signal is said.
 *
 * Once only: the start it makes carries a mark, the pid of the start that made it, and a start without the flags
 * whose own parent the mark names is refused, 2, and starts nothing more. The mark names a process because a
 * variable in a process's environment reaches everything started under it: deleting it from `process.env` does not
 * take it from what Bun starts with no `env` of its own (measured on Bun 1.4.3, review pass 1). A mark that only
 * said "started again" would so refuse a self-check that a row of the restarted check starts with no flag. One that
 * names another process than a start's parent refuses nothing. This function's rows are in start-flags-check.ts, on a
 * script of their own: a check that makes this start can't hold it, since its own exit comes through it.
 */
export function startedAgainWithFlags(): number | null {
  const unflagged = startFlagsProblem(process.execArgv);
  if (unflagged === null) return null;
  if (process.env[CHECK_RESTARTED] === String(process.ppid)) {
    console.error(`this self-check is started without the runner's flags, and ${CHECK_RESTARTED} is set to its parent's pid, which marks the one start a self-check makes of itself: it starts no other. ${unflagged}`);
    return 2;
  }
  const child = Bun.spawnSync([process.execPath, ...START_FLAGS, ...process.argv.slice(1)], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, [CHECK_RESTARTED]: String(process.pid) } });
  if (child.exitCode === null) console.error(`the start this self-check made of itself with the runner's flags gave no exit: it was ended by ${child.signalCode ?? "a signal"}`);
  return child.exitCode ?? 1;
}

/**
 * For a self-check: `file` loaded as the runner loads it (loadPackaged), from the checkout this file is in. The state
 * directory is made up for the call and removed after it, so no install is checked and git is never asked.
 */
export async function loadPackagedForCheck<T>(file: string): Promise<{ ok: true; module: T } | { ok: false; problem: string }> {
  const state = mkdtempSync(join(tmpdir(), "obr-check-load-"));
  try {
    const git: GitRun = () => {
      throw new Error("git was asked, though the made-up state directory holds no install");
    };
    return await loadPackaged<T>(git, state, realpathSync(join(import.meta.dir, "..", "..")), file);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

/**
 * runPackagesProblem's reading as one line, for `setup.ts verify`, `checkout` and `live-run.ts --plan`. From a
 * checkout that is not the install it says so, names the command that reads the packages (or, where no install is
 * made yet, says that), and says what a run from there would load. It is no failure of its own there: nothing is
 * known to be wrong, and nothing is checked.
 */
export function packagesLine(git: GitRun, state: string, here: string): { ok: boolean; text: string } {
  if (isTheInstall(state, here)) {
    const changed = scriptsProblem(git, here);
    return changed === null ? packagesReport(state, here) : { ok: false, text: changed };
  }
  const install = join(state, INSTALL_DIR);
  const read = existsSync(join(install, ".git")) ? `Run \`bun ${START_FLAGS.join(" ")} ${shownText(join(install, "scripts/agent-runner/setup.ts"), 4096)} verify\` to read them (an install that prints no \`packages:\` line there is from before this check: move it first)` : `There is no install at ${shownText(install, 4096)} yet: \`setup.ts checkout\` makes one`;
  return { ok: true, text: `not read here: this checkout (${shownText(here, 4096)}) is not the runner's install, and the record is of the install's packages alone. ${read}. A run started from this checkout, where a probe stamp allows one, loads this checkout's own node_modules, which nothing checks` };
}

/** `path` with its links resolved (macOS's `/var` is `/private/var`), or as given when it can't be. */
function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Removes `path`, whatever it holds: null, or why it couldn't be (a file the runner's user can't remove), as a problem rather than a throw. */
function removed(path: string): string | null {
  try {
    rmSync(path, { recursive: true, force: true });
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** The one symbolic ref a clone writes: `for-each-ref` skips it, with a warning, once the ref it names is gone. */
const ORIGIN_HEAD = "refs/remotes/origin/HEAD";

/**
 * Brings an install to what makeInstall makes (SMD-4513): `INSTALL_REF` its one ref, and `remote.origin` the source,
 * fetching main alone with no tags. One made before SMD-4513 was a plain clone of the bare repository, made from the
 * maintainer's main checkout: it holds that checkout's every branch as `origin/*`, its tags, and a local `main` that may
 * carry unpushed commits, with their objects. With nothing to delete, its remote as made, and no tidy pending, it reads
 * and does nothing else: it then trusts the object store, which only a tidy by hand (refs deleted, no prune) would
 * leave holding what no ref reaches. Otherwise it writes TIDY_PENDING first, deletes every other ref (a symbolic one
 * itself, not the ref it names), sets the remote, and prunes what no ref reaches (prune.ts pruneUnreached). Then it
 * checks: no other ref, and no object left that no ref reaches, before it removes TIDY_PENDING; a tidy that fails or is
 * stopped partway leaves it, and the next make or move finishes it. The caller holds the bare repository's lock
 * (live-run.ts lockBareRepo), which a run holds too, so nothing else writes there meanwhile. Returns whether it ran,
 * how many refs it deleted, and a problem or null. A TIDY_PENDING that is no plain file is refused before anything is
 * written, its problem marked `stuck`: the next move refuses it again (SMD-4773).
 */
function tidyInstall(git: GitRun, path: string, source: string): { ran: boolean; deleted: number; problem: string | null; stuck?: true } {
  const started = Date.now();
  let ran = false;
  let deleted = 0;
  const no = (problem: string): { ran: boolean; deleted: number; problem: string } => ({ ran, deleted, problem });
  const others = (): string[] | string => {
    const refs = git(["-C", path, "for-each-ref", "--format=%(refname)"]);
    if (refs.code !== 0) return `listing its refs failed: ${shownText(refs.stderr, 300)}`;
    const listed = refs.stdout.split("\n").filter((r) => r !== "" && r !== INSTALL_REF);
    // `symbolic-ref -q` answers for the ref itself, even when the ref it names is gone.
    const head = git(["-C", path, "symbolic-ref", "-q", ORIGIN_HEAD]);
    return head.code === 0 && !listed.includes(ORIGIN_HEAD) ? [ORIGIN_HEAD, ...listed] : listed;
  };
  const found = others();
  if (typeof found === "string") return no(found);
  const read = (key: string): string => git(["-C", path, "config", "--get-all", key]).stdout.trim();
  const remoteAsMade = read("remote.origin.url") === source && read("remote.origin.fetch") === MAIN_FETCH && read("remote.origin.tagOpt") === "--no-tags";
  const pending = join(path, ".git", TIDY_PENDING);
  // Read with its link not followed, and written never through one: the tidy writes its marker as a plain file alone (SMD-4773).
  const pendingAt = markerAt(pending);
  if (pendingAt === "other") return { ran, deleted, stuck: true, problem: `${pending} is not a plain file: the tidy writes its marker as a plain file alone, so it was tampered with. Remove it, then run \`setup.ts checkout\` again` };
  if (found.length === 0 && remoteAsMade && pendingAt === "none") return { ran, deleted, problem: null };
  ran = true;
  try {
    writeNoFollow(pending, `a tidy began at ${new Date(started).toISOString()}; the next make or move finishes it\n`);
  } catch (e) {
    return no(`writing ${pending} failed: ${(e as Error).message}`);
  }
  for (const ref of found) {
    const d = git(["-C", path, "update-ref", "--no-deref", "-d", ref]);
    if (d.code !== 0) return no(`deleting ${ref} failed: ${shownText(d.stderr, 300)}`);
    deleted++;
  }
  // --replace-all: a key given more than one value (a hand-run `git config --add`) is set to the one, where a plain set is refused.
  const settings: [string, string][] = [["remote.origin.url", source], ["remote.origin.fetch", MAIN_FETCH], ["remote.origin.tagOpt", "--no-tags"]];
  for (const [key, value] of settings) {
    const r = git(["-C", path, "config", "--replace-all", key, value]);
    if (r.code !== 0) return no(`setting its ${key} failed: ${shownText(r.stderr, 300)}`);
  }
  const pruned = pruneUnreached(git, path, join(path, ".git", "objects"), started, "the install");
  if (pruned) return no(pruned);
  const left = others();
  if (typeof left === "string") return no(left);
  if (left.length) return no(`it still holds ${left.slice(0, 5).join(", ")} after its tidy`);
  const loose = unreachedObjects(git, path, "the install");
  if (typeof loose === "string") return no(loose);
  if (loose.length) return no(`it still holds ${loose.length} object(s) no ref reaches after its tidy (${loose.slice(0, 3).join("; ")})`);
  const unmarked = removed(pending);
  if (unmarked) return no(`removing ${pending} failed: ${unmarked}`);
  return { ran, deleted, problem: null };
}

export type StampLine = { ok: boolean; text: string };

/** The host as it is now, for stampReport, or null where there is no developer git to read (off macOS, where no stamp is made). */
export async function hostNow(): Promise<Host | null> {
  let git: string | null = null;
  try {
    git = developerGit();
  } catch {
    // no xcode-select
  }
  return git === null ? null : hostStamp(process.execPath, git);
}

const fileSha = (path: string): string | null => {
  try {
    return statSync(path).isFile() ? sha256Hex(readFileSync(path)) : null;
  } catch {
    return null;
  }
};

/**
 * What the probe stamp in `state` says of its binary and its install, as they are now: one line each, `ok: false` for
 * anything a run would be refused for. `here` is the checkout a run would start from (the one this script is in).
 * `host` is the host as it is now, or null to leave Bun, git and the macOS build unread (off macOS). It reads, and
 * changes nothing; stampProblem in probes.ts stays the check a run makes.
 */
export function stampReport(state: string, here: string, host: Host | null): { ok: boolean; lines: StampLine[] } {
  const stampPath = join(state, STAMP_FILE);
  let stamp: unknown;
  try {
    stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  } catch {
    stamp = null;
  }
  if (!isObject(stamp)) return { ok: false, lines: [{ ok: false, text: `no probe stamp at ${stampPath}: run the probes from the install, on the runner's copy of Claude Code` }] };
  const lines: StampLine[] = [];
  const say = (ok: boolean, text: string): void => {
    lines.push({ ok, text });
  };

  const claude = isObject(stamp.claude) ? stamp.claude : {};
  const claudePath = typeof claude.path === "string" ? claude.path : null;
  const version = typeof claude.version === "string" ? shownText(claude.version, 40) : "?";
  if (claudePath === null) say(false, "the stamp names no Claude Code: run the probes again");
  else {
    const sha = fileSha(claudePath);
    if (sha === null) say(false, `the stamp's Claude Code ${version} is gone: ${shownText(claudePath)} (copy it again with setup.ts claude, then run the probes)`);
    else if (sha !== claude.sha256) say(false, `${shownText(claudePath)} is not the Claude Code ${version} the probes ran on: its bytes changed`);
    else {
      const own = claudePath.startsWith(`${join(state, CLAUDE_DIR)}/`);
      say(true, `Claude Code ${version} at ${shownText(claudePath)}, as probed${own ? "" : " — outside the runner's directory, where an updater can remove it (setup.ts claude makes the runner's copy)"}`);
    }
  }

  const install = typeof stamp.install === "string" ? stamp.install : null;
  const profile = isObject(stamp.profile) ? stamp.profile : {};
  if (install === null) say(false, "the stamp names no install: run the probes again");
  else if (!existsSync(install)) say(false, `the stamp's install is gone: ${shownText(install)} (make it with setup.ts checkout, then run the probes from it)`);
  else {
    const differ = PROFILE_FILES.filter((f) => fileSha(join(install, f)) !== profile[f]);
    if (differ.length) say(false, `${differ.length} of the install's probed files differ from the stamp (${differ.join(", ")}): run the probes again from ${shownText(install)}`);
    else say(true, `the install ${shownText(install)}, its ${PROFILE_FILES.length} probed files as probed`);
    if (install !== here) say(false, `this checkout (${shownText(here)}) is not the stamp's install: a run starts from ${shownText(install)}`);
  }

  if (host !== null) {
    const was = isObject(stamp.host) ? stamp.host : {};
    const moved = [["Bun", "bunSha"], ["git", "gitSha"], ["the macOS build", "osBuild"]].filter(([, k]) => was[k] !== host[k as keyof Host]).map(([name]) => name);
    if (moved.length) say(false, `${moved.join(", ")} changed since the probes ran: run them again`);
    else say(true, "Bun, git and the macOS build, as probed");
  }
  return { ok: lines.every((l) => l.ok), lines };
}
