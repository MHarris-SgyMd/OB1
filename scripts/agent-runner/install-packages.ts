/**
 * install-packages.ts — the run-time packages the runner's install holds (SMD-5376 PR 2a).
 *
 * The runner ran on Node's and Bun's own modules and this repository's files alone, and its install was a bare
 * checkout. `scripts/package.json` pins run-time packages in its `dependencies`, each at one exact version (one
 * today, xstate, for SMD-5373's machine), and `setup.ts checkout` puts them in the install:
 *
 *   - pinsOf reads those pins from a package.json's text. It refuses anything but an exact version and, where the
 *     file pins a package, any key beside MANIFEST_KEYS: an `overrides`, a `patchedDependencies` or a same-named
 *     `optionalDependencies` entry puts other code under a pin's name (measured).
 *   - stagePackages installs them, away from the install, from the target commit's own package.json and bun.lock:
 *     `bun install --frozen-lockfile --production --ignore-scripts`, in a staging directory that holds the install's
 *     working directory, its home and its package cache, each made new. So Bun checks every tarball against the
 *     lockfile's checksum (a cache that outlives a stage answers the next one with no such check, measured), no
 *     development tool comes with them and no script runs. It then reads each installed package's name and version
 *     against its pin, refuses anything the install put beside the pinned packages (a package one of them brought, a
 *     `.bin`), and takes one digest of the node_modules it made, whole;
 *   - putPackages, once the install is at that commit, puts the staged `node_modules` in its place and writes the
 *     record of what was put, PACKAGES_RECORD, beside the probe stamp: the pins, the lockfile's digest, and the
 *     node_modules' digest;
 *   - packagesProblem is the reading a run makes, and `setup.ts verify` shows: the install's pins and lockfile are
 *     the record's, and its node_modules has the record's digest, so nothing in it changed, came or went. An install
 *     that pins nothing holds when its node_modules is empty or absent. Beside it, install.ts scriptsProblem asks git
 *     that nothing else under the install's scripts/ is other than committed: that is what would turn a package's
 *     name elsewhere.
 *
 * The packages are staged before the install moves, so a failed install (no network, a lockfile that disagrees) moves
 * nothing. A move that changes neither a pin nor the lockfile, the packages there as they were put, stages nothing
 * and needs no network. The record is no part of the probe stamp (the maintainer's choice, 2026-12-16): the stamp
 * says which sandbox profile the probes ran on, and a package is none of it, so a move of a pin needs
 * `setup.ts checkout` and no sweep.
 *
 * What the check is not. It reads files, and a file that imports a package has loaded it by the time anything is
 * read unless the check is asked first. So a file that imports one is loaded through install.ts loadPackaged alone,
 * which asks this check and then loads it; the consistency checker's check 66 fails any other import of such a file
 * that Bun's parser lists, and its path written as a string, in a file its list does not name; and
 * install-packages-check.ts shows that each file of the runner that can be started loads with no package beside it.
 * And the check is the install's: a run started from another checkout, under a stamp made there, loads that
 * checkout's own node_modules, which no record covers (install.ts runPackagesProblem).
 *
 * Nothing here imports a package: it reads their files. Nothing here is hashed into the probe stamp, and nothing
 * hashed imports it.
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { START_FLAGS, isObject, shownText } from "./guard.ts";
import { sha256Hex } from "./profile.ts";
import { writeJsonWhole } from "./record.ts";

/** Where package.json and bun.lock are in a checkout, and where the install's node_modules is put. */
export const PACKAGES_DIR = "scripts";
/** Where the files that may import a package are, and where install.ts loadPackaged loads one from. */
export const PACKAGES_RUNNER_DIR = "scripts/agent-runner";
/** The record of what was put in the install, in the state directory beside the probe stamp. */
export const PACKAGES_RECORD = "install-packages.json";
/**
 * Where the packages are staged, in the state directory: made new at each stage, and removed when a stage fails,
 * after a put, and by a make that succeeds with nothing to stage. A make that stages and does not put (the lockfile
 * git wrote out is not the commit's) leaves it, named, for the next stage to remove. It holds STAGE_WORK (the
 * package.json, the bun.lock and the node_modules Bun makes), STAGE_HOME and STAGE_CACHE (the home and the package
 * cache that one install runs on).
 */
export const PACKAGES_MAKING = "install-packages.making";
export const STAGE_WORK = "work";
export const STAGE_HOME = "home";
export const STAGE_CACHE = "cache";
/**
 * `bun install`'s arguments: the lockfile as committed, run-time packages alone, no script (a package's, or the
 * package.json's own `preinstall` and `postinstall`, which Bun otherwise runs), and each file a copy of its own, not a
 * link into the cache: `copyfile`, since Linux's Bun answers packages.ts's `clonefile` with hard links (measured on
 * 1.4.3). install-packages-check.ts measures `--production`, `--ignore-scripts` and, on Linux, the backend on a real
 * install; `--frozen-lockfile` it holds by its row of these six alone (its work shows only on a package.json and
 * lockfile that disagree, which makes Bun ask the real registry).
 */
export const PACKAGES_INSTALL_ARGS = ["install", "--frozen-lockfile", "--production", "--ignore-scripts", "--backend=copyfile", "--no-progress"] as const;
/** How long one install may take, in milliseconds. */
export const PACKAGES_INSTALL_MS = 120_000;
/**
 * The most files and directories the install's node_modules may hold, together, and the most bytes, read for its
 * digest: xstate 5.33.5 has 132 files of 2.3 MB.
 */
export const PACKAGE_MAX_FILES = 5_000;
export const PACKAGE_MAX_BYTES = 64 * 1024 * 1024;
/** The keys a package.json that pins a package may have. Any other can change what an install puts, or run at one. */
export const MANIFEST_KEYS: readonly string[] = ["name", "private", "type", "comment", "dependencies", "devDependencies"];
/**
 * What a bound's refusal says beside the bound: it is of every pin's files together, and a pin that needs more is
 * taken by raising it.
 */
const BOUND_WORDS = " (PACKAGE_MAX_FILES and PACKAGE_MAX_BYTES in install-packages.ts bound what each run reads, of all the pinned packages together: a pin that needs more is taken by raising them on purpose)";
/** What Finder leaves in a folder it has shown. No import reads it, so it is no part of a digest and no stray. */
const FINDER_FILE = ".DS_Store";

/** A package's name as npm writes one, scoped or not, and an exact version: no range, tag, alias, path or URL. */
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The pins: each run-time package's name and its one version. */
export type Pins = Record<string, string>;

/**
 * The run-time packages a package.json pins: its `dependencies`. None is an empty set, as on a commit from before
 * this change. A version that is not exact is refused: a range would let the lockfile, not this file, say what runs.
 * So is, in a file that pins a package, any key beside MANIFEST_KEYS.
 */
export function pinsOf(packageJson: string): { ok: true; pins: Pins } | { ok: false; problem: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    return { ok: false, problem: "package.json is not JSON" };
  }
  if (!isObject(parsed)) return { ok: false, problem: "package.json is not an object" };
  const deps = parsed.dependencies;
  if (deps === undefined) return { ok: true, pins: {} };
  if (!isObject(deps)) return { ok: false, problem: "package.json's dependencies is not an object" };
  const pins: Pins = {};
  for (const [name, version] of Object.entries(deps)) {
    if (!NAME.test(name)) return { ok: false, problem: `package.json pins a package under a name that is no package name: ${shownText(name, 80)}` };
    if (typeof version !== "string" || !EXACT.test(version)) return { ok: false, problem: `package.json gives ${name} as ${shownText(version, 80)}, not one exact version` };
    pins[name] = version;
  }
  const other = Object.keys(parsed).filter((k) => !MANIFEST_KEYS.includes(k)).sort();
  if (Object.keys(pins).length > 0 && other.length > 0) return { ok: false, problem: `package.json pins a package and has ${other.slice(0, 5).map((k) => shownText(k, 40)).join(", ")} beside ${MANIFEST_KEYS.join(", ")}: such a key can change what an install puts under a pin's name, or run at one` };
  return { ok: true, pins };
}

const samePins = (a: Pins, b: Pins): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const pinWords = (pins: Pins): string => Object.keys(pins).sort().map((n) => `${n} ${pins[n]}`).join(", ") || "none";
const errorWords = (e: unknown): string => shownText((e as Error)?.message ?? String(e), 200);
/** A path, shown whole: one cut short could not be found, and the command a refusal gives could not be run. */
const shownPath = (path: string): string => shownText(path, 4096);

/** `path` with its links resolved, or as given when it can't be. */
function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The text of a plain file, or why not: `gone` when nothing is there, else the reason. What is there is asked first: a
 * read of a FIFO waits for a writer, and the run's check would wait with it, the bare repository's lock held.
 */
function plainText(path: string): { ok: true; text: string } | { ok: false; gone: boolean; why: string } {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return { ok: false, gone: false, why: "it is no plain file" };
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (e) {
    return { ok: false, gone: (e as NodeJS.ErrnoException)?.code === "ENOENT", why: errorWords(e) };
  }
}

/** Whether something is at `path`, a link that leads nowhere among them. */
function there(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes `path`, whatever it is: null, or why it couldn't be. A tree with a directory its owner can't write (a
 * package unpacked so) is given its owner's bits and tried once more; a link in it is removed as a link, what it
 * leads to neither opened nor touched. Never a throw: a cleanup that threw left every later `setup.ts checkout`
 * throwing at the same place (review pass 1).
 */
function removeAll(path: string): string | null {
  const open = (at: string): void => {
    const st = lstatSync(at);
    if (!st.isDirectory()) return;
    chmodSync(at, 0o700);
    for (const name of readdirSync(at)) open(join(at, name));
  };
  try {
    rmSync(path, { recursive: true, force: true });
    return null;
  } catch {
    try {
      open(path);
      rmSync(path, { recursive: true, force: true });
      return null;
    } catch (e) {
      return `${shownPath(path)} couldn't be removed (${errorWords(e)}): look at it, and remove it`;
    }
  }
}

/**
 * A digest of a directory (the install's node_modules, whole): every file's path from the directory with its bytes'
 * digest, and every directory's path, in path order whatever order the disk lists them in. A link, or anything but a
 * file or a directory, is refused, so the digest is of what an import would read and of nothing outside it. A file's
 * mode is no part of it, nor is a plain `.DS_Store`, which Finder leaves in a folder it has shown and no import
 * reads. Bounded by PACKAGE_MAX_FILES, files and directories together, and PACKAGE_MAX_BYTES (a self-check gives its
 * own), the bytes counted by their sizes before any is read. A file or a directory that can't be read is a problem,
 * not a throw.
 */
export function treeDigest(dir: string, maxFiles = PACKAGE_MAX_FILES, maxBytes = PACKAGE_MAX_BYTES): { ok: true; digest: string; files: number } | { ok: false; problem: string } {
  const paths: string[] = [];
  const dirs: string[] = [];
  let bytes = 0;
  const walk = (at: string, rel: string): string | null => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const st = lstatSync(path);
      const r = rel === "" ? name : `${rel}/${name}`;
      if (name === FINDER_FILE && st.isFile()) continue;
      if (st.isDirectory()) {
        dirs.push(`${r}/`);
        if (paths.length + dirs.length > maxFiles) return `${shownPath(dir)} holds more than ${maxFiles} files and directories${BOUND_WORDS}`;
        const problem = walk(path, r);
        if (problem) return problem;
      } else if (st.isFile()) {
        paths.push(r);
        bytes += st.size;
        if (paths.length + dirs.length > maxFiles) return `${shownPath(dir)} holds more than ${maxFiles} files and directories${BOUND_WORDS}`;
        if (bytes > maxBytes) return `${shownPath(dir)} holds more than ${maxBytes} bytes${BOUND_WORDS}`;
      } else return `${shownPath(path)} is neither a file nor a directory (a link, say)`;
    }
    return null;
  };
  try {
    let top;
    try {
      top = lstatSync(dir);
    } catch {
      return { ok: false, problem: `${shownPath(dir)} is not there` };
    }
    if (!top.isDirectory()) return { ok: false, problem: `${shownPath(dir)} is not a directory` };
    const problem = walk(dir, "");
    if (problem) return { ok: false, problem };
    // Each path with its bytes' digest, and each directory's path with none, as JSON: a name with a line break in it
    // can't be read as two files, and an empty directory more is a change.
    const entries: [string, string][] = [...paths.map((rel): [string, string] => [rel, sha256Hex(readFileSync(join(dir, rel)))]), ...dirs.map((rel): [string, string] => [rel, ""])].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return { ok: true, digest: sha256Hex(JSON.stringify(entries)), files: paths.length };
  } catch (e) {
    return { ok: false, problem: `${shownPath(dir)} can't be read whole: ${errorWords(e)}` };
  }
}

/**
 * What `nodeModules` holds that no pin accounts for: a package the pinned ones brought, a `.bin` of commands, anything
 * else. A stage that finds any is refused: what is installed is what package.json names, and a package with
 * dependencies or commands of its own is taken on purpose or not at all. A scope's directory is read one level down.
 * With no pins, everything there is one, a plain `.DS_Store` aside, which is how an install that pins nothing is read.
 */
function strays(nodeModules: string, pins: Pins): string[] {
  const out: string[] = [];
  const plainFinderFile = (dir: string, name: string): boolean => {
    try {
      return name === FINDER_FILE && lstatSync(join(dir, name)).isFile();
    } catch {
      return false;
    }
  };
  let names: string[];
  try {
    names = readdirSync(nodeModules).sort();
  } catch (e) {
    // Nothing there is nothing beside the pins. A directory that is there and can't be listed may hold anything
    // (an import needs no listing to find a package in it): said as one stray, so no caller reads it as empty.
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? out : [`what can't be listed (${errorWords(e)})`];
  }
  for (const name of names) {
    if (Object.hasOwn(pins, name) || plainFinderFile(nodeModules, name)) continue;
    let inScope: string[] | null = null;
    if (name.startsWith("@")) {
      try {
        inScope = lstatSync(join(nodeModules, name)).isDirectory() ? readdirSync(join(nodeModules, name)).sort() : null;
      } catch {
        inScope = null;
      }
    }
    // A scope's directory with nothing in it holds nothing to import: no stray, as an empty directory is none to git.
    if (inScope === null) out.push(name);
    else out.push(...inScope.filter((n) => !plainFinderFile(join(nodeModules, name), n)).map((n) => `${name}/${n}`).filter((n) => !Object.hasOwn(pins, n)));
  }
  return out;
}
const strayWords = (stray: string[]): string => `${stray.slice(0, 5).map((n) => shownText(n, 80)).join(", ")}${stray.length > 5 ? ` and ${stray.length - 5} more` : ""}`;

/**
 * What the record holds: when it was written, the pins and the lockfile (its digest) it was written for, and the
 * digest of the install's node_modules as put, whole, with its count of files. One digest of the whole directory and
 * not one for each package: a file changed, a package more, a `.bin`, a link at any depth and a directory that can't
 * be listed are each a different digest or none, with no rule of their own (review pass 3: the rules for each drew a
 * finding in both passes before).
 */
export type PackagesRecord = { at: string; pins: Pins; lock: string; digest: string; files: number };

/** The record in `state`, or null when there is none or it is not one. */
export function readPackagesRecord(state: string): PackagesRecord | null {
  const read = plainText(join(state, PACKAGES_RECORD));
  if (!read.ok) return null;
  let v: unknown;
  try {
    v = JSON.parse(read.text);
  } catch {
    return null;
  }
  if (!isObject(v) || typeof v.at !== "string" || typeof v.lock !== "string" || typeof v.digest !== "string" || typeof v.files !== "number" || !isObject(v.pins)) return null;
  const pins: Pins = {};
  for (const [name, version] of Object.entries(v.pins)) {
    if (typeof version !== "string") return null;
    pins[name] = version;
  }
  return { at: v.at, pins, lock: v.lock, digest: v.digest, files: v.files };
}

/**
 * Why a staged package is not its pin, or null: its own package.json names it by the name it is under (an alias puts
 * another package there) at the pinned version. Asked once, of what an install just put; a run reads the digest.
 */
function notThePin(nodeModules: string, name: string, version: string): string | null {
  const read = plainText(join(nodeModules, name, "package.json"));
  let own: unknown;
  try {
    if (!read.ok) throw new Error(read.why);
    own = JSON.parse(read.text);
  } catch {
    return `${name} is not in ${shownPath(nodeModules)}, or its package.json can't be read`;
  }
  if (!isObject(own) || own.name !== name) return `the package at ${name} in ${shownPath(nodeModules)} names itself ${shownText(isObject(own) ? own.name : own, 80)}: another package under the pin's name`;
  if (own.version !== version) return `the install put ${name} ${shownText(own.version, 40)}, not the ${version} package.json pins`;
  return null;
}

/**
 * What mends packages that don't hold: the install's own `setup.ts checkout`, named by its path, since an install
 * that pins a package is at code that installs them, and given the commit the install is on, read from its HEAD, so
 * the command leaves the install there. Without `--commit` it would also move the install to the main checkout's
 * origin/main, and a move that changes a probed file refuses every run until the probes pass again.
 */
function mend(install: string): string {
  const head = plainText(join(install, ".git", "HEAD"));
  const commit = head.ok && /^[0-9a-f]{40}$/.test(head.text.trim()) ? head.text.trim() : "<the install's commit: git rev-parse HEAD there>";
  return `run \`bun ${START_FLAGS.join(" ")} ${shownPath(join(install, PACKAGES_RUNNER_DIR, "setup.ts"))} checkout --commit ${commit}\`, which puts the install's pinned packages afresh, in the place of what is there, and leaves the install at its commit (it needs the registry; without \`--commit\` it also moves the install to the main checkout's origin/main, and a move that changes a probed file refuses every run until the probes pass again)`;
}

/**
 * Why the packages in `nodeModules` are not the ones put for `pins` from the lockfile whose digest is `lock`, or null
 * when they are: the record is for both, and the directory's digest is the record's. The one question a move asks
 * before it stages (of a commit's pins and lockfile) and a run asks before it starts (of the install's own).
 */
function notAsPut(state: string, nodeModules: string, pins: Pins, lock: string): string | null {
  const record = readPackagesRecord(state);
  if (record === null) return `the install pins ${Object.keys(pins).sort().join(", ")} and there is no record of its packages at ${shownPath(join(state, PACKAGES_RECORD))}`;
  if (!samePins(record.pins, pins)) return `the install pins ${pinWords(pins)} and its packages were put for ${pinWords(record.pins)}`;
  if (record.lock !== lock) return `the install's ${PACKAGES_DIR}/bun.lock is not the lockfile its packages were put from`;
  const tree = treeDigest(nodeModules);
  if (!tree.ok) return `the install's packages can't be read as they were put: ${tree.problem}`;
  if (tree.digest !== record.digest) return `the install's ${PACKAGES_DIR}/node_modules is not as it was put (${tree.files} file(s) now, ${record.files} when put): a file changed, added or gone, or the record is of another`;
  return null;
}

/** What the install's own package.json pins, or why that can't be known: no package.json there pins nothing. */
function installPins(install: string): { ok: true; pins: Pins } | { ok: false; problem: string } {
  const manifestPath = join(install, PACKAGES_DIR, "package.json");
  const manifest = plainText(manifestPath);
  if (!manifest.ok && !manifest.gone) return { ok: false, problem: `the install's ${PACKAGES_DIR}/package.json can't be read (${manifest.why}), so what it pins can't be known: look at ${shownPath(manifestPath)}` };
  const want = manifest.ok ? pinsOf(manifest.text) : { ok: true as const, pins: {} as Pins };
  // A file git has changed is git's to name, asked before this is. So this one is the commit's own, and no
  // `setup.ts checkout` puts an install at a commit with such a file: the command that mends the others would refuse.
  return want.ok ? want : { ok: false, problem: `the install's ${PACKAGES_DIR}/${want.problem}: \`setup.ts checkout\` takes no commit with such a file, so move the install to one it takes (\`setup.ts checkout\`, from the main checkout)` };
}

/**
 * Why the install's packages don't hold, or null when they do: the reading of them a run makes, and `setup.ts verify`
 * shows.
 *   - An install with no package.json there, or one that pins nothing, holds when its node_modules is absent or
 *     empty: a package left there could still be imported, and nothing would cover it.
 *   - Otherwise the record's pins are the install's own package.json's, the record's lockfile is the install's own
 *     bun.lock, and its node_modules is as it was put, by its digest.
 * It reads the packages and the record. What else in the install could turn a package's name (a nearer node_modules,
 * a package.json or a tsconfig beside the runner's files, an edit to a tracked file) is git's to say, asked before
 * this is (install.ts scriptsProblem). A problem here that a `setup.ts checkout` at the install's commit mends ends
 * on that command; the others say what to do instead: a package.json or a bun.lock that can't be read (look at it),
 * a package.json no checkout takes (move the install), and packages left under an install that pins nothing,
 * whose own code may be from before this change and remove nothing (remove the directory).
 */
export function packagesProblem(state: string, install: string): string | null {
  const nodeModules = join(install, PACKAGES_DIR, "node_modules");
  const want = installPins(install);
  if (!want.ok) return want.problem;
  if (Object.keys(want.pins).length === 0) {
    const left = strays(nodeModules, {});
    return left.length ? `the install pins no run-time package and its ${PACKAGES_DIR}/node_modules holds ${strayWords(left)}, which a file could still import: remove ${shownPath(nodeModules)}` : null;
  }
  const lock = plainText(join(install, PACKAGES_DIR, "bun.lock"));
  if (!lock.ok) return `the install's ${PACKAGES_DIR}/bun.lock can't be read (${lock.why}): look at it; \`git -C ${shownPath(install)} checkout -- ${PACKAGES_DIR}/bun.lock\` puts the commit's back`;
  const problem = notAsPut(state, nodeModules, want.pins, sha256Hex(lock.text));
  return problem === null ? null : `${problem}: ${mend(install)}`;
}

/** packagesProblem as one line for `setup.ts verify` and `checkout`: what the install holds, or why it doesn't. */
export function packagesReport(state: string, install: string): { ok: boolean; text: string } {
  const problem = packagesProblem(state, install);
  if (problem !== null) return { ok: false, text: problem };
  const want = installPins(install);
  const pins = want.ok ? want.pins : {};
  const names = Object.keys(pins).sort();
  return { ok: true, text: names.length === 0 ? "the install pins no run-time package, and holds none" : `${pinWords(pins)} in the install, at ${names.length === 1 ? "its pin" : "their pins"} and as put` };
}

/**
 * Runs the install in `dir`, which holds a package.json and a bun.lock: Bun's own check of the lockfile decides. Beside
 * `dir`, in the staging directory, are the home and the cache made for this one install (STAGE_HOME, STAGE_CACHE).
 */
export type PackagesInstall = (dir: string) => { ok: true } | { ok: false; problem: string };

/**
 * The environment the install runs in, built from nothing: Bun's own directory first on the path, and the home and
 * the package cache beside `dir`, made new for this install. So no variable of the caller's reaches it (one of Bun's
 * own, measured, makes an install put nothing and exit 0), no `.bunfig.toml` or `.npmrc` of the maintainer's home
 * (one line there, measured, changes how node_modules is laid out), and no package cached before: Bun copies a
 * cached package without reading the lockfile's checksum (measured).
 */
export function packagesInstallEnv(bun: string, dir: string): Record<string, string> {
  return { PATH: `${dirname(bun)}:/usr/bin:/bin`, HOME: join(dirname(dir), STAGE_HOME), BUN_INSTALL_CACHE_DIR: join(dirname(dir), STAGE_CACHE), NO_COLOR: "1" };
}

/**
 * The real install: this Bun, PACKAGES_INSTALL_ARGS, in packagesInstallEnv's environment. At its time limit
 * (PACKAGES_INSTALL_MS, or a self-check's own) it is killed, by the signal no process ignores: `setup.ts checkout`
 * holds the bare repository's lock while it runs, and an install that ended otherwise than by its own exit 0 is a
 * failed one.
 */
export function bunPackagesInstall(bun: string, limitMs = PACKAGES_INSTALL_MS): PackagesInstall {
  return (dir) => {
    const r = Bun.spawnSync([bun, ...PACKAGES_INSTALL_ARGS], { cwd: dir, env: packagesInstallEnv(bun, dir), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: limitMs, killSignal: "SIGKILL" });
    if (r.exitCode === 0 && !r.exitedDueToTimeout) return { ok: true };
    const said = `${r.stdout.toString()}\n${r.stderr.toString()}`.trim();
    const how = r.exitedDueToTimeout ? `was killed at its limit of ${limitMs / 1000} seconds` : r.exitCode === null ? `was stopped by ${r.signalCode ?? "a signal"}` : `exited ${r.exitCode}`;
    return { ok: false, problem: `bun ${PACKAGES_INSTALL_ARGS.join(" ")} ${how}: ${said === "" ? "it said nothing" : shownText(said.slice(-600), 600)}` };
  };
}

/**
 * A package.json above `dir`, or in it, that names `workspaces` or can't be read as one that doesn't: Bun, run below
 * it, installs for that workspace instead, ignores the lockfile it was given and asks the registry to resolve names
 * (measured). One without the key is ignored by Bun.
 */
function workspaceAbove(dir: string): string | null {
  for (const start of new Set([dir, realOf(dir)])) {
    for (let at = start; ; at = dirname(at)) {
      const path = join(at, "package.json");
      if (there(path)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(path, "utf8"));
        } catch {
          return path;
        }
        if (!isObject(parsed) || Object.hasOwn(parsed, "workspaces")) return path;
      }
      if (dirname(at) === at) break;
    }
  }
  return null;
}

/** Packages staged and read: where their node_modules is, and the record a put would write. */
export type Staged = { nodeModules: string; record: PackagesRecord };

/**
 * Installs `pins` away from the install, in PACKAGES_MAKING under `state`, from the package.json and bun.lock given
 * (a commit's own), and reads what came: each pin there under its name at its version, nothing beside them, and
 * one digest of the whole. The staging directory is made new, with a home and a cache of its own, so nothing an
 * earlier stage fetched or left answers this one. On any failure it is removed. Refused before anything is made when
 * a package.json above the state directory would take the install over (workspaceAbove).
 */
export function stagePackages(state: string, manifest: string, lock: string, pins: Pins, install: PackagesInstall, now: Date): { ok: true; staged: Staged } | { ok: false; problem: string } {
  const making = join(state, PACKAGES_MAKING);
  const work = join(making, STAGE_WORK);
  const fail = (problem: string): { ok: false; problem: string } => {
    const left = removeAll(making);
    return { ok: false, problem: left === null ? problem : `${problem}; and ${left}` };
  };
  const above = workspaceAbove(state);
  if (above !== null) return { ok: false, problem: `${shownPath(above)} is a package.json that names workspaces (or can't be read), above where the install's packages are staged: Bun would install for it and not from the commit's lockfile. Move it, or the runner's state directory` };
  // Both the staging directory and what a put set aside: a put would trip on the second after the install had moved.
  const earlier = dropStaged(state);
  if (earlier !== null) return { ok: false, problem: `what an earlier stage or put left is in the way: ${earlier}` };
  try {
    for (const dir of [work, join(making, STAGE_HOME), join(making, STAGE_CACHE)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(work, "package.json"), manifest, { mode: 0o600 });
    writeFileSync(join(work, "bun.lock"), lock, { mode: 0o600 });
  } catch (e) {
    return fail(`${shownPath(making)} couldn't be made: ${errorWords(e)}`);
  }
  let ran: ReturnType<PackagesInstall>;
  try {
    ran = install(work);
  } catch (e) {
    // A Bun that can't be started, say: answered as a failed install, so the staging directory goes with it.
    ran = { ok: false, problem: `the install couldn't be run: ${errorWords(e)}` };
  }
  if (!ran.ok) return fail(`the install's packages couldn't be installed: ${ran.problem}`);
  // The lockfile is what was committed: an install that wrote another did not install what the commit names.
  let lockAfter: string;
  try {
    lockAfter = readFileSync(join(work, "bun.lock"), "utf8");
  } catch {
    return fail("the install left no bun.lock");
  }
  if (lockAfter !== lock) return fail("the install changed bun.lock, so it did not install what the commit's lockfile names");
  const nodeModules = join(work, "node_modules");
  for (const name of Object.keys(pins).sort()) {
    const wrong = notThePin(nodeModules, name, pins[name] as string);
    if (wrong !== null) return fail(wrong.startsWith("the ") ? wrong : `after the install, ${wrong}`);
  }
  const stray = strays(nodeModules, pins);
  if (stray.length) return fail(`the install put ${strayWords(stray)} beside what package.json pins. A package that brings others, or commands of its own, is not taken: what is installed is what package.json names`);
  const tree = treeDigest(nodeModules);
  if (!tree.ok) return fail(`what the install put can't be read: ${tree.problem}`);
  return { ok: true, staged: { nodeModules, record: { at: now.toISOString(), pins, lock: sha256Hex(lock), digest: tree.digest, files: tree.files } } };
}

/**
 * Removes what a stage, or a put stopped partway, left in `state`: the staging directory and the node_modules set
 * aside. Null, or why one couldn't be.
 */
export function dropStaged(state: string): string | null {
  // Each is tried, whatever the other answers.
  const left = [removeAll(join(state, PACKAGES_MAKING)), removeAll(join(state, `${PACKAGES_MAKING}.old`))].filter((p): p is string => p !== null);
  return left.length ? left.join("; and ") : null;
}

/**
 * Puts staged packages in the install, which is at their commit by now: the install's node_modules, if any, is moved
 * aside, the staged one moved in, the record written whole, and what was moved aside and the staging directory
 * removed. Whatever was in the install's node_modules goes: it is the runner's alone. A failure says how far it got;
 * until a later `setup.ts checkout` mends it, packagesProblem refuses each run.
 */
export function putPackages(state: string, install: string, staged: Staged): string | null {
  const into = join(install, PACKAGES_DIR, "node_modules");
  const aside = join(state, `${PACKAGES_MAKING}.old`);
  const inTheWay = removeAll(aside);
  if (inTheWay !== null) return `the install's packages are staged at ${shownPath(staged.nodeModules)} and were not moved in: ${inTheWay}`;
  let setAside = false;
  try {
    if (there(into)) {
      renameSync(into, aside);
      setAside = true;
    }
    renameSync(staged.nodeModules, into);
  } catch (e) {
    return `the install's packages are staged at ${shownPath(staged.nodeModules)} and couldn't be moved to ${shownPath(into)}: ${errorWords(e)}${setAside ? `. The install's older node_modules is set aside at ${shownPath(aside)}, so the install holds none now` : ""}`;
  }
  try {
    writeJsonWhole(state, join(state, PACKAGES_RECORD), staged.record);
  } catch (e) {
    return `the install's packages are in place, and their record couldn't be written at ${shownPath(join(state, PACKAGES_RECORD))}: ${errorWords(e)}`;
  }
  const left = dropStaged(state);
  return left === null ? null : `the install's packages are in place and recorded, and what the put left behind was not all removed: ${left}`;
}

/**
 * For an install now at a commit that pins nothing: removes its node_modules and the record, so nothing a file could
 * import is left with nothing to cover it. Says whether the install held any, or why it couldn't be removed.
 */
export function clearPackages(state: string, install: string): { removed: boolean; problem: string | null } {
  const into = join(install, PACKAGES_DIR, "node_modules");
  const record = join(state, PACKAGES_RECORD);
  // Said as removed when the install held packages: a record left by an install long gone is no news.
  const removed = there(into);
  // Each is tried, whatever the others answer.
  const left = [removeAll(into), removeAll(record), dropStaged(state)].filter((p): p is string => p !== null);
  return { removed, problem: left.length === 0 ? null : `the install pins no run-time package, and what it held was not all removed: ${left.join("; and ")}` };
}

/**
 * Whether the install's packages already hold for `pins` and `lock`, a commit's own: the record is for both, and the
 * install's node_modules is as put (notAsPut, the question a run asks of the install's own). A move asks this before
 * it stages.
 */
export function packagesHeld(state: string, install: string, pins: Pins, lock: string): boolean {
  return notAsPut(state, join(install, PACKAGES_DIR, "node_modules"), pins, sha256Hex(lock)) === null;
}
