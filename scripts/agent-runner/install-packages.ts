/**
 * install-packages.ts — the run-time packages the runner's install holds (SMD-5376 PR 2a).
 *
 * The runner ran on Node's and Bun's own modules and this repository's files alone, and its install was a bare
 * checkout. `scripts/package.json` now pins run-time packages in its `dependencies`, each at one exact version (one
 * today, xstate, for SMD-5373's machine), and `setup.ts checkout` puts them in the install:
 *
 *   - pinsOf reads those pins from a package.json's text, and refuses anything but an exact version;
 *   - stagePackages installs them, away from the install, from the target commit's own package.json and bun.lock:
 *     `bun install --frozen-lockfile --production --ignore-scripts`, on a home and a cache of the runner's own, so the
 *     lockfile's integrity is Bun's to check, no development tool comes with them and no script runs. It then reads
 *     each installed package's version against its pin, takes a digest of its files, and refuses anything the install
 *     put beside the pinned packages (a package one of them brought, a `.bin`), which no digest would cover;
 *   - putPackages, once the install is at that commit, puts the staged `node_modules` in its place and writes the
 *     record of what was put, PACKAGES_RECORD, beside the probe stamp;
 *   - packagesProblem is the check a run makes, and `setup.ts verify` shows: the install's pins are the record's, and
 *     each package in the install is at its pin and has the files the record's digest was taken of, with nothing
 *     beside them in its node_modules.
 *
 * The packages are staged before the install moves, so a failed install (no network, a lockfile that disagrees) moves
 * nothing. A move that changes no pin stages nothing and needs no network. The record is no part of the probe stamp
 * (the maintainer's choice, 2026-12-16): the stamp says which sandbox profile the probes ran on, and a package is none
 * of it, so a move of a pin needs `setup.ts checkout` and no sweep.
 *
 * Nothing here imports a package: it reads their files. Nothing here is hashed into the probe stamp, and nothing
 * hashed imports it.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isObject, shownText } from "./guard.ts";
import { sha256Hex } from "./profile.ts";
import { writeJsonWhole } from "./record.ts";

/** Where package.json and bun.lock are in a checkout, and where the install's node_modules is made. */
export const PACKAGES_DIR = "scripts";
/** The record of what was put in the install, in the state directory beside the probe stamp. */
export const PACKAGES_RECORD = "install-packages.json";
/** Where the packages are staged, in the state directory: removed before a stage and after a put. */
export const PACKAGES_MAKING = "install-packages.making";
/** The home and the package cache the install's `bun install` runs on, in the state directory: the runner's own. */
export const PACKAGES_HOME = "install-packages.home";
export const PACKAGES_CACHE = "install-packages.cache";
/**
 * `bun install`'s arguments: the lockfile as committed, run-time packages alone, no script (a package's, or the
 * package.json's own `preinstall` and `postinstall`, which Bun otherwise runs), and each file a copy of its own, not a
 * link into the cache: `copyfile`, since Linux's Bun answers packages.ts's `clonefile` with hard links (measured on
 * 1.4.3). install-packages-check.ts measures each on a real install.
 */
export const PACKAGES_INSTALL_ARGS = ["install", "--frozen-lockfile", "--production", "--ignore-scripts", "--backend=copyfile", "--no-progress"] as const;
/** How long one install may take, in milliseconds. */
export const PACKAGES_INSTALL_MS = 120_000;
/** The most files a package may hold and the most bytes, read for its digest: xstate 5.33.5 has 132 files in 2.6 MB. */
export const PACKAGE_MAX_FILES = 5_000;
export const PACKAGE_MAX_BYTES = 64 * 1024 * 1024;

/** A package's name as npm writes one, scoped or not, and an exact version: no range, tag, alias, path or URL. */
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The pins: each run-time package's name and its one version. */
export type Pins = Record<string, string>;

/**
 * The run-time packages a package.json pins: its `dependencies`. None is an empty set, as on a commit from before
 * this change. A version that is not exact is refused: a range would let the lockfile, not this file, say what runs.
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
  return { ok: true, pins };
}

const samePins = (a: Pins, b: Pins): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * A digest of a package's directory: every file's path from the directory with its bytes' digest, in path order. A link, or
 * anything but a file or a directory, is refused, so the digest is of what an import would read and of nothing
 * outside it. Bounded by PACKAGE_MAX_FILES and PACKAGE_MAX_BYTES.
 */
export function treeDigest(dir: string): { ok: true; digest: string; files: number } | { ok: false; problem: string } {
  const paths: string[] = [];
  const walk = (at: string, rel: string): string | null => {
    let names: string[];
    try {
      names = readdirSync(at).sort();
    } catch (e) {
      return `${shownText(at)} can't be listed: ${shownText((e as Error).message, 200)}`;
    }
    for (const name of names) {
      const path = join(at, name);
      const st = lstatSync(path);
      const r = rel === "" ? name : `${rel}/${name}`;
      if (st.isDirectory()) {
        const problem = walk(path, r);
        if (problem) return problem;
      } else if (st.isFile()) {
        paths.push(r);
        if (paths.length > PACKAGE_MAX_FILES) return `${shownText(dir)} holds more than ${PACKAGE_MAX_FILES} files`;
      } else return `${shownText(path)} is neither a file nor a directory (a link, say)`;
    }
    return null;
  };
  let top;
  try {
    top = lstatSync(dir);
  } catch {
    return { ok: false, problem: `${shownText(dir)} is not there` };
  }
  if (!top.isDirectory()) return { ok: false, problem: `${shownText(dir)} is not a directory` };
  const problem = walk(dir, "");
  if (problem) return { ok: false, problem };
  // Each path with its bytes' digest, as JSON: a name with a line break in it can't be read as two files.
  const entries: [string, string][] = [];
  let bytes = 0;
  for (const rel of paths) {
    const data = readFileSync(join(dir, rel));
    bytes += data.length;
    if (bytes > PACKAGE_MAX_BYTES) return { ok: false, problem: `${shownText(dir)} holds more than ${PACKAGE_MAX_BYTES} bytes` };
    entries.push([rel, sha256Hex(data)]);
  }
  return { ok: true, digest: sha256Hex(JSON.stringify(entries)), files: paths.length };
}

/**
 * What `nodeModules` holds that no pin accounts for: a package the pinned ones brought, a `.bin` of commands, anything
 * else. The record's digests are of the pinned packages, so what is beside them would be covered by nothing: a stage
 * that finds any is refused, and so is an install found with one. A scope's directory is read one level down.
 */
function strays(nodeModules: string, pins: Pins): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(nodeModules).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (Object.hasOwn(pins, name)) continue;
    let inScope: string[] | null = null;
    if (name.startsWith("@")) {
      try {
        inScope = lstatSync(join(nodeModules, name)).isDirectory() ? readdirSync(join(nodeModules, name)).sort() : null;
      } catch {
        inScope = null;
      }
    }
    if (inScope === null || inScope.length === 0) out.push(name);
    else out.push(...inScope.map((n) => `${name}/${n}`).filter((n) => !Object.hasOwn(pins, n)));
  }
  return out;
}
const strayWords = (stray: string[]): string => `${stray.slice(0, 5).map((n) => shownText(n, 80)).join(", ")}${stray.length > 5 ? ` and ${stray.length - 5} more` : ""}`;

/** What the record holds: when it was written, the pins it was written for, and each package as put. */
export type PackagesRecord = { at: string; pins: Pins; packages: Record<string, { version: string; digest: string; files: number }> };

/** The record in `state`, or null when there is none or it is not one. */
export function readPackagesRecord(state: string): PackagesRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(join(state, PACKAGES_RECORD), "utf8"));
  } catch {
    return null;
  }
  if (!isObject(v) || typeof v.at !== "string" || !isObject(v.pins) || !isObject(v.packages)) return null;
  const pins: Pins = {};
  for (const [name, version] of Object.entries(v.pins)) {
    if (typeof version !== "string") return null;
    pins[name] = version;
  }
  const packages: PackagesRecord["packages"] = {};
  for (const [name, p] of Object.entries(v.packages)) {
    if (!isObject(p) || typeof p.version !== "string" || typeof p.digest !== "string" || typeof p.files !== "number") return null;
    packages[name] = { version: p.version, digest: p.digest, files: p.files };
  }
  return { at: v.at, pins, packages };
}

/** A package as it is in `nodeModules`: the version its own package.json names and its files' digest, or why not. */
function packageAt(nodeModules: string, name: string): { ok: true; version: string; digest: string; files: number } | { ok: false; problem: string } {
  const dir = join(nodeModules, name);
  let version: unknown;
  try {
    const own: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    version = isObject(own) ? own.version : undefined;
  } catch {
    return { ok: false, problem: `${name} is not in ${shownText(nodeModules)}, or its package.json can't be read` };
  }
  if (typeof version !== "string") return { ok: false, problem: `${name}'s package.json in ${shownText(nodeModules)} names no version` };
  const tree = treeDigest(dir);
  if (!tree.ok) return { ok: false, problem: tree.problem };
  return { ok: true, version, digest: tree.digest, files: tree.files };
}

/**
 * Why the install's packages don't hold, or null when they do: the check a run makes before the probe stamp's, and
 * `setup.ts verify` shows. An install that pins nothing holds: there is nothing to import. Otherwise the record's pins
 * are the install's own package.json's, and each pinned package is in the install at its pin with the files the
 * record's digest was taken of. Every problem ends on what mends it: `setup.ts checkout`.
 */
export function packagesProblem(state: string, install: string): string | null {
  const again = "run setup.ts checkout again, which installs them";
  let manifest: string;
  try {
    manifest = readFileSync(join(install, PACKAGES_DIR, "package.json"), "utf8");
  } catch {
    return null;
  }
  const want = pinsOf(manifest);
  if (!want.ok) return `the install's ${PACKAGES_DIR}/${want.problem}`;
  const names = Object.keys(want.pins).sort();
  if (names.length === 0) return null;
  const record = readPackagesRecord(state);
  if (record === null) return `the install pins ${names.join(", ")} and there is no record of its packages at ${shownText(join(state, PACKAGES_RECORD))}: ${again}`;
  if (!samePins(record.pins, want.pins)) return `the install pins ${names.map((n) => `${n} ${want.pins[n]}`).join(", ")} and its packages were put for ${Object.keys(record.pins).sort().map((n) => `${n} ${record.pins[n]}`).join(", ") || "none"}: ${again}`;
  for (const name of names) {
    const at = packageAt(join(install, PACKAGES_DIR, "node_modules"), name);
    if (!at.ok) return `${at.problem}: ${again}`;
    const put = record.packages[name];
    if (at.version !== want.pins[name]) return `the install holds ${name} ${shownText(at.version, 40)}, not the ${want.pins[name]} it pins: ${again}`;
    if (put === undefined || put.version !== at.version || put.digest !== at.digest) return `the install's ${name} ${at.version} is not as it was put (its files changed, or the record is of another): ${again}`;
  }
  const stray = strays(join(install, PACKAGES_DIR, "node_modules"), want.pins);
  if (stray.length) return `the install's node_modules holds ${strayWords(stray)}, which it does not pin and no record covers: ${again}`;
  return null;
}

/** packagesProblem as one line for `setup.ts verify` and `checkout`: what the install holds, or why it doesn't. */
export function packagesReport(state: string, install: string): { ok: boolean; text: string } {
  const problem = packagesProblem(state, install);
  if (problem !== null) return { ok: false, text: problem };
  let pins: Pins = {};
  try {
    const want = pinsOf(readFileSync(join(install, PACKAGES_DIR, "package.json"), "utf8"));
    if (want.ok) pins = want.pins;
  } catch {
    // No package.json in the install: it pins nothing.
  }
  const names = Object.keys(pins).sort();
  return { ok: true, text: names.length === 0 ? "the install pins no run-time package" : `${names.map((n) => `${n} ${pins[n]}`).join(", ")} in the install, at ${names.length === 1 ? "its pin" : "their pins"} and as put` };
}

/** Runs the install in `dir`, which holds a package.json and a bun.lock: Bun's own check of the lockfile decides. */
export type PackagesInstall = (dir: string) => { ok: true } | { ok: false; problem: string };

/**
 * The environment the install runs in, built from nothing: Bun's own directory first on the path, and a home and a
 * package cache under the state directory. So no variable of the caller's reaches it (one of Bun's own, measured,
 * makes an install put nothing and exit 0), and no `.bunfig.toml` or `.npmrc` of the maintainer's home (one line
 * there, measured, changes how node_modules is laid out).
 */
export function packagesInstallEnv(bun: string, state: string): Record<string, string> {
  return { PATH: `${dirname(bun)}:/usr/bin:/bin`, HOME: join(state, PACKAGES_HOME), BUN_INSTALL_CACHE_DIR: join(state, PACKAGES_CACHE), NO_COLOR: "1" };
}

/** The real install: this Bun, PACKAGES_INSTALL_ARGS, in packagesInstallEnv's environment, its home and cache made first. */
export function bunPackagesInstall(bun: string, state: string): PackagesInstall {
  return (dir) => {
    mkdirSync(join(state, PACKAGES_HOME), { recursive: true, mode: 0o700 });
    mkdirSync(join(state, PACKAGES_CACHE), { recursive: true, mode: 0o700 });
    const r = Bun.spawnSync([bun, ...PACKAGES_INSTALL_ARGS], { cwd: dir, env: packagesInstallEnv(bun, state), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: PACKAGES_INSTALL_MS });
    if (r.exitCode === 0) return { ok: true };
    const said = `${r.stdout.toString()}\n${r.stderr.toString()}`.trim();
    return { ok: false, problem: `bun ${PACKAGES_INSTALL_ARGS.join(" ")} ${r.exitCode === null ? `was stopped (${r.signalCode ?? "its time ran out"})` : `exited ${r.exitCode}`}: ${shownText(said.slice(-600), 600)}` };
  };
}

/** Packages staged and read: where their node_modules is, and the record a put would write. */
export type Staged = { nodeModules: string; record: PackagesRecord };

/**
 * Installs `pins` away from the install, in PACKAGES_MAKING under `state`, from the package.json and bun.lock given
 * (a commit's own), and reads what came: each pin there at its version, with its digest. Whatever a stage stopped
 * partway left is removed first. On any failure the directory is removed and nothing else was touched.
 */
export function stagePackages(state: string, manifest: string, lock: string, pins: Pins, install: PackagesInstall, now: Date): { ok: true; staged: Staged } | { ok: false; problem: string } {
  const making = join(state, PACKAGES_MAKING);
  const fail = (problem: string): { ok: false; problem: string } => {
    rmSync(making, { recursive: true, force: true });
    return { ok: false, problem };
  };
  try {
    rmSync(making, { recursive: true, force: true });
    mkdirSync(making, { recursive: true, mode: 0o700 });
    writeFileSync(join(making, "package.json"), manifest, { mode: 0o600 });
    writeFileSync(join(making, "bun.lock"), lock, { mode: 0o600 });
  } catch (e) {
    return fail(`${shownText(making)} couldn't be made: ${shownText((e as Error).message, 200)}`);
  }
  let ran: ReturnType<PackagesInstall>;
  try {
    ran = install(making);
  } catch (e) {
    // A Bun that can't be started, say: answered as a failed install, so the staging directory goes with it.
    ran = { ok: false, problem: `the install couldn't be run: ${shownText((e as Error)?.message ?? String(e), 200)}` };
  }
  if (!ran.ok) return fail(`the install's packages couldn't be installed: ${ran.problem}`);
  // The lockfile is what was committed: an install that wrote another did not install what the commit names.
  let lockAfter: string;
  try {
    lockAfter = readFileSync(join(making, "bun.lock"), "utf8");
  } catch {
    return fail("the install left no bun.lock");
  }
  if (lockAfter !== lock) return fail("the install changed bun.lock, so it did not install what the commit's lockfile names");
  const nodeModules = join(making, "node_modules");
  const packages: PackagesRecord["packages"] = {};
  for (const name of Object.keys(pins).sort()) {
    const at = packageAt(nodeModules, name);
    if (!at.ok) return fail(`after the install, ${at.problem}`);
    if (at.version !== pins[name]) return fail(`the install put ${name} ${shownText(at.version, 40)}, not the ${pins[name]} package.json pins`);
    packages[name] = { version: at.version, digest: at.digest, files: at.files };
  }
  const stray = strays(nodeModules, pins);
  if (stray.length) return fail(`the install put ${strayWords(stray)} beside what package.json pins. A package that brings others, or commands of its own, is not taken: nothing would hold them`);
  return { ok: true, staged: { nodeModules, record: { at: now.toISOString(), pins, packages } } };
}

/**
 * Puts staged packages in the install, which is at their commit by now: the install's node_modules, if any, is moved
 * aside, the staged one moved in, the record written whole, and what was moved aside and the staging directory
 * removed. A failure says how far it got; until a later `setup.ts checkout` mends it, packagesProblem refuses each run.
 */
export function putPackages(state: string, install: string, staged: Staged): string | null {
  const into = join(install, PACKAGES_DIR, "node_modules");
  const aside = join(state, `${PACKAGES_MAKING}.old`);
  try {
    rmSync(aside, { recursive: true, force: true });
    if (existsSync(into)) renameSync(into, aside);
    renameSync(staged.nodeModules, into);
  } catch (e) {
    return `the install's packages are staged at ${shownText(staged.nodeModules)} and couldn't be moved to ${shownText(into)}: ${shownText((e as Error).message, 200)}`;
  }
  try {
    writeJsonWhole(state, join(state, PACKAGES_RECORD), staged.record);
  } catch (e) {
    return `the install's packages are in place, and their record couldn't be written at ${shownText(join(state, PACKAGES_RECORD))}: ${shownText((e as Error).message, 200)}`;
  }
  rmSync(aside, { recursive: true, force: true });
  rmSync(join(state, PACKAGES_MAKING), { recursive: true, force: true });
  return null;
}

/** Removes what a stage left, when the move it was for is not made. */
export function dropStaged(state: string): void {
  rmSync(join(state, PACKAGES_MAKING), { recursive: true, force: true });
}

/** Whether the install's packages already hold for `pins`: the record is for them and the install's files are as put. */
export function packagesHeld(state: string, install: string, pins: Pins): boolean {
  const record = readPackagesRecord(state);
  if (record === null || !samePins(record.pins, pins)) return false;
  for (const name of Object.keys(pins)) {
    const at = packageAt(join(install, PACKAGES_DIR, "node_modules"), name);
    const put = record.packages[name];
    if (!at.ok || put === undefined || at.version !== pins[name] || put.version !== at.version || put.digest !== at.digest) return false;
  }
  return strays(join(install, PACKAGES_DIR, "node_modules"), pins).length === 0;
}
