/**
 * install-packages-check.ts — the install of the runner's run-time packages, measured on a real Bun (SMD-5376 PR 2a;
 * install-packages.ts).
 *
 * setup.ts's self-check holds the staging, the put and the run's check on a stand-in for `bun install`. What only a
 * real install shows is here: `bunPackagesInstall`, the one real spawn, run against a registry of this check's own on
 * 127.0.0.1 that serves one made-up package and one made-up development tool, and writes down what it is asked.
 *   - The lockfile is Bun's own: a plain install against that registry writes it, and it names each tarball by its
 *     address there. Were it not to, the frozen install would ask the real registry, so the check stops instead.
 *   - Staged by the real install, the package is there at its pin, its files the tarball's own, each a file of its
 *     own and no link into the cache; the development tool is not fetched; and neither `preinstall` nor `postinstall`
 *     of the package.json ran. Each of the three has its control: the same install without `--production` fetches the
 *     tool, without `--ignore-scripts` runs both scripts.
 *   - The install runs in an environment built from nothing. This process's own holds, while the real installs run,
 *     a variable of Bun's that makes an install put nothing, and its HOME a `.bunfig.toml` that lays node_modules out
 *     another way: neither reaches them, and a control shows each does what is said when it does.
 *   - A tarball with one bit changed is refused by Bun's check of the lockfile's integrity, and nothing is staged.
 *   - So is one served to a second stage on a state directory that fetched the true tarball a moment before: each
 *     stage's cache is its own, since Bun copies a cached package with no check against the lockfile.
 *   - An install that outlasts its time limit and ignores a polite stop is killed.
 *   - Put in an install, the package loads in a child started with the runner's flags, from a file where the runner's
 *     are, and the registry is asked nothing: `--no-install` keeps Bun from fetching, not from reading node_modules.
 *
 * Before that, with no registry: every file of the runner that can be started (it names import.meta.main), copied
 * with what the runner's files reach into a directory that has no node_modules, loads in a child started with the
 * runner's flags. A file that imports a package at a module's top
 * level, by a plain import, by one written without its ending, or by an `await import()` there, loads the package
 * with it: before a run's check of the install's packages, and not at all when the package is gone, which stops the
 * tick and `setup.ts` at load. Then the same files again with a stand-in for each pinned package beside them, which
 * leaves a mark when loaded: none may, so a load guarded by a `try` or a catch is seen too (review passes 2 and 3).
 *
 * The registry is a child process: the real install is a synchronous spawn, and a registry in this process could not
 * answer it. A check of its own because it needs a loopback socket, which a worker's sandbox denies; CI runs it.
 * Nothing here reaches the real registry, and the names it serves say nothing of this repository.
 *
 *   bun scripts/agent-runner/install-packages-check.ts --self-check
 */

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { START_FLAGS } from "./guard.ts";
import { PACKAGES_DIR, PACKAGES_INSTALL_ARGS, PACKAGES_MAKING, PACKAGES_RECORD, PACKAGES_RUNNER_DIR, STAGE_CACHE, STAGE_HOME, STAGE_WORK, bunPackagesInstall, packagesInstallEnv, packagesProblem, pinsOf, putPackages, stagePackages, treeDigest } from "./install-packages.ts";

/** The package and the development tool the registry serves: made-up names that no registry has a reason to hold. */
const PACKAGE = "a-package-the-check-serves";
const TOOL = "a-tool-the-check-serves";
const VERSION = "1.0.0";
/** How long a child may take before it is killed. */
const CHILD_MS = 120_000;
/** A variable of Bun's that makes an install put nothing and exit 0 (measured on 1.4.3): the caller's, which must not reach the runner's install. */
const SKIP = "BUN_CONFIG_SKIP_INSTALL_PACKAGES";

/**
 * The registry, run as a child: it answers each path `routes.json` in its directory names with the file named there,
 * anything else with a 404, and appends each path asked to `asked.log`. It prints its port once it listens.
 */
const REGISTRY = `
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
  const path = new URL(r.url).pathname;
  appendFileSync(join(dir, "asked.log"), path + "\\n");
  let routes = {};
  try { routes = JSON.parse(readFileSync(join(dir, "routes.json"), "utf8")); } catch {}
  const file = routes[path];
  return typeof file === "string" ? new Response(readFileSync(join(dir, file))) : new Response("{}", { status: 404 });
} });
console.log(server.port);
`;

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const done = (): number => {
    console.log(`${passed} passed, ${failed} failed`);
    console.log(failed ? `${failed} failed` : "all passed");
    return failed ? 1 : 0;
  };

  console.log("The install's run-time packages, installed by a real Bun from a frozen lockfile");
  ok(JSON.stringify(PACKAGES_INSTALL_ARGS) === JSON.stringify(["install", "--frozen-lockfile", "--production", "--ignore-scripts", "--backend=copyfile", "--no-progress"]), "the install's arguments are the six measured below");
  let root: string;
  try {
    root = realpathSync(mkdtempSync(join(tmpdir(), "install-packages-check-")));
  } catch (e) {
    ok(false, `a temp directory for the measure: none could be made (${String((e as Error)?.message ?? e).slice(0, 120)})`);
    return done();
  }
  let registry: ReturnType<typeof Bun.spawn> | null = null;
  try {
    // Every file of the runner loads with no package beside it. The copy is of this checkout's files as they are, by
    // their own imports: the runner's files, and each file one of them reaches by a relative import, however far.
    const repo = resolve(import.meta.dir, "../..");
    const tree = join(root, "tree");
    const runnerFiles = readdirSync(import.meta.dir).filter((n) => n.endsWith(".ts")).sort().map((n) => join(import.meta.dir, n));
    const copied = new Set<string>();
    const queue = [...runnerFiles];
    for (let at = 0; at < queue.length; at++) {
      const file = queue[at] as string;
      if (copied.has(file)) continue;
      copied.add(file);
      const to = join(tree, relative(repo, file));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(file, to);
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)) continue;
      const code = readFileSync(file, "utf8").replace(/^#![^\n]*/, "");
      const transpiler = new Bun.Transpiler({ loader: /\.[cm]?js$/.test(file) ? "js" : "ts" });
      for (const i of [...transpiler.scanImports(code), ...transpiler.scan(code).imports]) {
        if (!i.path.startsWith(".")) continue;
        const target = resolve(dirname(file), i.path.replace(/[?#].*$/, ""));
        // As written, or with the ending Bun would put on.
        const found = [target, `${target}.ts`, target.replace(/\.js$/, ".ts")].find((t) => t.startsWith(`${repo}/`) && existsSync(t) && lstatSync(t).isFile());
        if (found !== undefined && !copied.has(found)) queue.push(found);
      }
    }
    // The control: a file that imports a package no one has, at its top.
    const controlFile = join(tree, "scripts", "agent-runner", "zz-the-check-s-controlFile.ts");
    writeFileSync(controlFile, `import ${JSON.stringify(PACKAGE)};\n`);
    const loader = join(root, "load-each.ts");
    writeFileSync(loader, [
      "const failed: string[] = [];",
      "for (const file of JSON.parse(process.argv[2] as string) as string[]) {",
      "  try {",
      "    await import(file);",
      "  } catch (e) {",
      "    failed.push(file + ': ' + String((e as Error)?.message ?? e).split('\\n')[0]);",
      "  }",
      "}",
      "// A promise a module made at its top and did not wait for: given a moment to fail.",
      "await new Promise((r) => setTimeout(r, 200));",
      "console.log(JSON.stringify(failed));",
    ].join("\n") + "\n");
    // The files that can be started: each names import.meta.main. A file that imports a package is none of them: it is
    // loaded by an import() inside a function of one that is.
    const startable = runnerFiles.filter((f) => readFileSync(f, "utf8").includes("import.meta.main"));
    const inTree = [...startable.map((f) => join(tree, relative(repo, f))), controlFile];
    const loadedAll = Bun.spawnSync([process.execPath, ...START_FLAGS, loader, JSON.stringify(inTree)], { cwd: tree, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(root, "home-loads"), TMPDIR: root, NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHILD_MS, killSignal: "SIGKILL" });
    let notLoaded: string[] | null = null;
    try {
      notLoaded = JSON.parse(loadedAll.stdout.toString().trim().split("\n").at(-1) ?? "") as string[];
    } catch {
      notLoaded = null;
    }
    const others = (notLoaded ?? []).filter((l) => !l.startsWith(`${controlFile}: `));
    ok(notLoaded !== null && notLoaded.length === others.length + 1 && (notLoaded.find((l) => l.startsWith(`${controlFile}: `)) ?? "").includes("Cannot find package"), `the control: in the copy, a file that imports at its top a package no one has fails to load, so this check can see one that does (${notLoaded === null ? `the child said ${JSON.stringify(loadedAll.stderr.toString().slice(-200))}` : `${notLoaded.length} of ${inTree.length} failed`})`);
    ok(loadedAll.exitCode === 0 && others.length === 0 && startable.length >= 25 && ["tick.ts", "setup.ts", "live-run.ts", "report.ts", "probes.ts", "guard.ts"].every((n) => startable.includes(join(import.meta.dir, n))) && !existsSync(join(tree, "scripts", "node_modules")), `with no node_modules beside them, each of the ${startable.length} files of the runner that can be started loads in a child started with the runner's flags (${copied.size} files copied, with what they reach): none loads a package at a module's top level, in any form, so a run's check comes before any package's code, and the tick and setup.ts still start when one is gone${others.length ? ` (NOT LOADED: ${others.slice(0, 3).join(" | ").slice(0, 400)})` : ""}${loadedAll.exitCode === 0 ? "" : ` (exit ${loadedAll.exitCode}: ${loadedAll.stderr.toString().slice(-300)})`}`);

    // The same files again, a stand-in for each pinned package now beside them, which leaves a mark when it is loaded.
    // A file may guard its load (a try about an import() at its top, a promise with a catch of its own): with no
    // package there it then loads, and the rows above pass, while in the install, where the package is, its code
    // would run before a run's check (review pass 3, a mutant). So nothing may load a pinned package at all here.
    const marks = join(root, "loaded-marks");
    mkdirSync(marks);
    const pinned = ((r) => (r.ok ? Object.keys(r.pins) : []))(pinsOf(readFileSync(join(repo, PACKAGES_DIR, "package.json"), "utf8")));
    for (const name of [...pinned, PACKAGE]) {
      const at = join(tree, PACKAGES_DIR, "node_modules", name);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "package.json"), JSON.stringify({ name, version: "0.0.0", exports: { ".": "./index.cjs", "./*": "./index.cjs" } }));
      writeFileSync(join(at, "index.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(join(marks, name.replace("/", "+")))}, "x");\nmodule.exports = new Proxy({}, { get: () => () => ({}) });\n`);
    }
    const loadedAgain = Bun.spawnSync([process.execPath, ...START_FLAGS, loader, JSON.stringify(inTree)], { cwd: tree, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(root, "home-loads"), TMPDIR: root, NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHILD_MS, killSignal: "SIGKILL" });
    const marked = readdirSync(marks).sort();
    ok(loadedAgain.exitCode === 0 && pinned.length > 0 && JSON.stringify(marked) === JSON.stringify([PACKAGE]), `with a stand-in for each pinned package (${pinned.join(", ")}) beside the copies, loading each file that can be started loads none of them, guarded or not: the control's alone leaves its mark (marks: ${marked.join(", ") || "none"}; exit ${loadedAgain.exitCode})`);

    // The two tarballs: each a `package` directory, as npm packs one.
    const served = join(root, "registry");
    mkdirSync(served);
    const pack = (name: string): { tgz: Buffer; source: string } => {
      const source = join(root, "source", name, "package");
      mkdirSync(join(source, "dist"), { recursive: true });
      writeFileSync(join(source, "package.json"), JSON.stringify({ name, version: VERSION, type: "module", main: "dist/index.js" }));
      writeFileSync(join(source, "dist", "index.js"), `export const version = ${JSON.stringify(VERSION)};\n`);
      const tar = Bun.spawnSync(["tar", "-czf", join(served, `${name}.tgz`), "-C", dirname(source), "package"], { env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" }, stderr: "pipe" });
      if (tar.exitCode !== 0) throw new Error(`tar exited ${tar.exitCode}: ${tar.stderr.toString().slice(0, 200)}`);
      return { tgz: readFileSync(join(served, `${name}.tgz`)), source };
    };
    const packed = new Map([PACKAGE, TOOL].map((name) => [name, pack(name)]));
    const packedOf = (name: string): { tgz: Buffer; source: string } => {
      const p = packed.get(name);
      if (p === undefined) throw new Error(`${name} was not packed`);
      return p;
    };

    writeFileSync(join(served, "registry.ts"), REGISTRY);
    writeFileSync(join(served, "asked.log"), "");
    let port = 0;
    try {
      registry = Bun.spawn([process.execPath, ...START_FLAGS, join(served, "registry.ts"), served], { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      // Its one line, read to the line's end: a read may bring a part of it.
      const reader = (registry.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      const until = Date.now() + 30_000;
      let line = "";
      while (!line.includes("\n") && Date.now() < until) {
        const part = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, until - Date.now())))]);
        if (part === null || part.done) break;
        line += decoder.decode(part.value, { stream: true });
      }
      reader.releaseLock();
      port = line.includes("\n") && /^\d+$/.test(line.trim()) ? Number(line.trim()) : 0;
    } catch {
      port = 0;
    }
    ok(port > 0, `a loopback socket for the stand-in registry${port > 0 ? "" : ": none could be made. This check can't run where loopback is denied, as in a worker's sandbox: CI runs it"}`);
    if (!(port > 0)) return done();
    const base = `http://127.0.0.1:${port}`;
    const tarball = (name: string): string => `/${name}/-/${name}-${VERSION}.tgz`;
    for (const name of [PACKAGE, TOOL]) {
      const tgz = packedOf(name).tgz;
      writeFileSync(join(served, `${name}.json`), JSON.stringify({ name, "dist-tags": { latest: VERSION }, versions: { [VERSION]: { name, version: VERSION, dist: { tarball: `${base}${tarball(name)}`, integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}`, shasum: createHash("sha1").update(tgz).digest("hex") } } } }));
    }
    const route = (tampered: boolean): void => {
      // The tampered tarball: the package's own, its last bit changed.
      const tgz = packedOf(PACKAGE).tgz;
      writeFileSync(join(served, "tampered.tgz"), Buffer.concat([tgz.subarray(0, tgz.length - 1), Buffer.from([(tgz.at(-1) ?? 0) ^ 1])]));
      writeFileSync(join(served, "routes.json"), JSON.stringify({ [`/${PACKAGE}`]: `${PACKAGE}.json`, [`/${TOOL}`]: `${TOOL}.json`, [tarball(PACKAGE)]: tampered ? "tampered.tgz" : `${PACKAGE}.tgz`, [tarball(TOOL)]: `${TOOL}.tgz` }));
    };
    route(false);
    /** What the registry was asked since the last call. */
    const asked = (): string[] => {
      const lines = readFileSync(join(served, "asked.log"), "utf8").split("\n").filter((l) => l !== "");
      writeFileSync(join(served, "asked.log"), "");
      return lines;
    };
    /** A Bun child with an environment of this check's own, on a home and a cache it names. */
    const bun = (name: string, args: readonly string[], cwd: string, registryNamed: boolean, more: Record<string, string> = {}): { code: number | null; said: string } => {
      // A temp directory of the check's own: an install that runs scripts leaves a directory in the one it is given.
      mkdirSync(join(root, "tmp"), { recursive: true });
      const r = Bun.spawnSync([process.execPath, ...args], { cwd, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(root, `home-${name}`), BUN_INSTALL_CACHE_DIR: join(root, `cache-${name}`), TMPDIR: join(root, "tmp"), BUN_TMPDIR: join(root, "tmp"), NO_COLOR: "1", ...(registryNamed ? { BUN_CONFIG_REGISTRY: `${base}/` } : {}), ...more }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHILD_MS });
      return { code: r.exitCode, said: `${r.stdout.toString()}\n${r.stderr.toString()}`.trim() };
    };

    // The package.json a commit would hold, with a script of each kind Bun runs at an install, and its lockfile,
    // written by Bun: a plain install against the registry.
    const ran = { pre: join(root, "PREINSTALL-RAN"), post: join(root, "POSTINSTALL-RAN") };
    const manifest = JSON.stringify({ name: "t", scripts: { preinstall: `touch "${ran.pre}"`, postinstall: `touch "${ran.post}"` }, dependencies: { [PACKAGE]: VERSION }, devDependencies: { [TOOL]: VERSION } });
    const pins = { [PACKAGE]: VERSION };
    // The same without its scripts, as an install's own package.json may be: the runner refuses one with a key beside
    // its six before any install runs, and the flag measured below is the second hold.
    const plainManifest = JSON.stringify({ name: "t", dependencies: { [PACKAGE]: VERSION }, devDependencies: { [TOOL]: VERSION } });
    const refusedScripts = pinsOf(manifest);
    ok(!refusedScripts.ok && refusedScripts.problem.includes("has scripts beside") && pinsOf(plainManifest).ok, "a package.json that pins a package and has scripts is refused by the runner's reading before any install; the one measured here has them, to show what the install's own flag stops");
    const author = join(root, "author");
    mkdirSync(author);
    writeFileSync(join(author, "package.json"), manifest);
    const wrote = bun("author", ["install", "--ignore-scripts", "--no-progress"], author, true);
    let lock = "";
    try {
      lock = readFileSync(join(author, "bun.lock"), "utf8");
    } catch {
      // Said by the row below.
    }
    asked();
    const named = lock.includes(`${base}${tarball(PACKAGE)}`) && lock.includes(`${base}${tarball(TOOL)}`);
    ok(wrote.code === 0 && named, `the lockfile Bun writes against the registry names each tarball by its address there, so a frozen install asks no other registry${named ? "" : ` (exit ${wrote.code}: ${wrote.said.slice(-200)}). The measure below is not tried: without the address, the install would ask the real registry`}`);
    if (!(wrote.code === 0 && named)) return done();
    const at = new Date("2026-12-16T00:00:00.000Z");

    // The real install, as `setup.ts checkout` runs it: from a caller whose environment holds a variable of Bun's
    // that stops an install, and whose home holds a .bunfig.toml that lays node_modules out another way. Neither may
    // reach it; the controls below show each does what is said when it does.
    const callerHome = join(root, "home-control-home");
    mkdirSync(callerHome);
    writeFileSync(join(callerHome, ".bunfig.toml"), '[install]\nlinker = "isolated"\n');
    const callers = { HOME: process.env.HOME, [SKIP]: process.env[SKIP] };
    process.env.HOME = callerHome;
    process.env[SKIP] = "1";
    const state = join(root, "state");
    mkdirSync(state);
    const staged = stagePackages(state, manifest, lock, pins, bunPackagesInstall(process.execPath), at);
    const stagedAsked = asked();
    ok(JSON.stringify(packagesInstallEnv("/a/bin/bun", "/s/staging/work")) === JSON.stringify({ PATH: "/a/bin:/usr/bin:/bin", HOME: `/s/staging/${STAGE_HOME}`, BUN_INSTALL_CACHE_DIR: `/s/staging/${STAGE_CACHE}`, NO_COLOR: "1" }), "the install's environment is four names, built from nothing: its path, the home and the cache beside its working directory in the staging directory, and no colour");
    ok(staged.ok, `the real install stages the package, from a caller whose environment and home would each spoil an install they reached${staged.ok ? "" : `: ${staged.problem.slice(0, 400)}`}`);
    if (!staged.ok) return done();
    // What node_modules should hold: the package's own directory, its files the tarball's, and nothing else.
    cpSync(packedOf(PACKAGE).source, join(root, "expected", PACKAGE), { recursive: true });
    const expected = treeDigest(join(root, "expected"));
    ok(expected.ok && staged.staged.record.digest === expected.digest && staged.staged.record.files === 2, "at its pin, its files the tarball's own, byte for byte, and nothing else in the node_modules staged: its digest, whole, is the digest of the tarball's files under the package's name");
    ok(JSON.stringify(stagedAsked) === JSON.stringify([tarball(PACKAGE)]), `the registry was asked for that one tarball and nothing else: not for the development tool, and not to resolve a name (asked ${JSON.stringify(stagedAsked)})`);
    ok(!existsSync(ran.pre) && !existsSync(ran.post), "neither the package.json's preinstall nor its postinstall ran");
    ok(staged.staged.nodeModules === join(state, PACKAGES_MAKING, STAGE_WORK, "node_modules") && readdirSync(join(state, PACKAGES_MAKING, STAGE_CACHE)).length > 0 && existsSync(join(state, PACKAGES_MAKING, STAGE_HOME)), "the install ran on the cache and the home of its own staging directory, and its cache holds what it fetched");
    const links = ["package.json", "dist/index.js"].map((f) => lstatSync(join(staged.staged.nodeModules, PACKAGE, f)).nlink);
    ok(links.every((n) => n === 1), `each file staged is a file of its own, with one name: no link into the cache, which a write to either would change in both (link counts ${links.join(", ")})`);

    // The controls: the same install without one flag does what that flag is there to stop.
    const control = (name: string, without: string, more: Record<string, string> = {}): { code: number | null; asked: string[]; modules: string[]; hidden: string[] } => {
      const dir = join(root, `control-${name}`);
      mkdirSync(dir);
      writeFileSync(join(dir, "package.json"), manifest);
      writeFileSync(join(dir, "bun.lock"), lock);
      const r = bun(`control-${name}`, PACKAGES_INSTALL_ARGS.filter((a) => a !== without), dir, false, more);
      const names = existsSync(join(dir, "node_modules")) ? readdirSync(join(dir, "node_modules")).sort() : [];
      return { code: r.code, asked: asked(), modules: names.filter((n) => !n.startsWith(".")), hidden: names.filter((n) => n.startsWith(".")) };
    };
    const skipped = control("variable", "", { [SKIP]: "1" });
    ok(skipped.code === 0 && skipped.modules.length === 0 && skipped.asked.length === 0, `the control: with ${SKIP} in its environment the same install puts nothing, asks nothing and exits 0, so this check can see a caller's variable reach an install (exit ${skipped.code}, node_modules ${JSON.stringify(skipped.modules)})`);
    const laidOut = control("home", "");
    ok(laidOut.code === 0 && laidOut.hidden.includes(".bun"), `the control: on a home whose .bunfig.toml asks for another layout the same install makes a .bun directory in node_modules, so this check can see a caller's home reach an install (node_modules ${JSON.stringify([...laidOut.hidden, ...laidOut.modules])})`);
    const withTools = control("production", "--production");
    ok(withTools.code === 0 && withTools.asked.includes(tarball(TOOL)) && withTools.modules.includes(TOOL), `the control: without --production the same install fetches the development tool, so this check can see one fetched (asked ${JSON.stringify(withTools.asked)})`);
    ok(!existsSync(ran.pre) && !existsSync(ran.post), "and still runs no script");
    const withScripts = control("scripts", "--ignore-scripts");
    ok(withScripts.code === 0 && existsSync(ran.pre) && existsSync(ran.post), "the control: without --ignore-scripts the same install runs the package.json's preinstall and postinstall, as the one who ran it, so this check can see a script run");

    // Bun's check of the lockfile's integrity: on a state directory of its own, so nothing is cached.
    route(true);
    const state2 = join(root, "state-tampered");
    mkdirSync(state2);
    const tampered = stagePackages(state2, manifest, lock, pins, bunPackagesInstall(process.execPath), at);
    const tamperedAsked = asked();
    ok(!tampered.ok && tampered.problem.includes("exited 1: ") && tampered.problem.includes("Integrity check failed") && tamperedAsked.includes(tarball(PACKAGE)) && !existsSync(join(state2, PACKAGES_MAKING)), `a tarball with one bit changed is refused by Bun's check against the lockfile, in Bun's words, and nothing is left staged${tampered.ok ? " (IT WAS STAGED)" : ` (${tampered.problem.slice(0, 160)})`}`);
    // The first state directory again, where the true tarball was fetched and staged a moment ago, the registry now
    // serving the tampered one. A cache that outlived the first stage would answer this one, and Bun copies a cached
    // package with no check against the lockfile (review pass 1, measured): the stage's cache is its own, so the
    // registry is asked again and the tarball refused.
    const second = stagePackages(state, manifest, lock, pins, bunPackagesInstall(process.execPath), at);
    const secondAsked = asked();
    ok(!second.ok && second.problem.includes("Integrity check failed") && secondAsked.includes(tarball(PACKAGE)), `a second stage on a state directory that staged the package before asks the registry again, and the tampered tarball is refused there too: nothing an earlier stage fetched answers a later one (asked ${JSON.stringify(secondAsked)}${second.ok ? "; IT WAS STAGED" : ""})`);
    route(false);
    const again = stagePackages(state, manifest, lock, pins, bunPackagesInstall(process.execPath), at);
    const againAsked = asked();
    // The caller's environment is put back: every real install is above.
    for (const [name, value] of Object.entries(callers)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    ok(again.ok && JSON.stringify(againAsked) === JSON.stringify([tarball(PACKAGE)]) && again.staged.record.digest === staged.staged.record.digest, `and with the true tarball served again, a third stage fetches it and stages the same files (asked ${JSON.stringify(againAsked)})`);
    if (!again.ok) return done();

    // The time limit: a stand-in for Bun that ignores the signal a polite stop sends is killed at the limit all the
    // same, and the install is a failed one.
    const slow = join(root, "slow");
    mkdirSync(join(slow, "bin"), { recursive: true });
    mkdirSync(join(slow, "staging", "work"), { recursive: true });
    writeFileSync(join(slow, "bin", "bun"), "#!/bin/sh\ntrap '' TERM\nexec sleep 60\n");
    chmodSync(join(slow, "bin", "bun"), 0o755);
    const t0 = performance.now();
    const limited = bunPackagesInstall(join(slow, "bin", "bun"), 700)(join(slow, "staging", "work"));
    const took = Math.round(performance.now() - t0);
    const standIn = (name: string, script: string): string => {
      mkdirSync(join(slow, name), { recursive: true });
      writeFileSync(join(slow, name, "bun"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(slow, name, "bun"), 0o755);
      const r = bunPackagesInstall(join(slow, name, "bun"))(join(slow, "staging", "work"));
      return r.ok ? "TAKEN AS DONE" : r.problem;
    };
    const endings = [standIn("signalled", "kill -KILL $$"), standIn("silent", "exit 3"), standIn("wordy", `i=0; while [ $i -lt 100 ]; do echo "a line of an install's words, number $i"; i=$((i+1)); done; echo "the last words" >&2; exit 3`)];
    ok(endings[0].includes("was stopped by SIGKILL: it said nothing") && endings[1].endsWith("exited 3: it said nothing") && endings[2].includes("exited 3: ") && endings[2].endsWith("the last words") && !endings[2].includes(" number 0") && endings[2].length < 900, `an install a signal ends, one that exits otherwise than 0 with no word, and one with many words are each a failed install, said by its ending and the last of its words (${endings.map((e) => e.slice(0, 60)).join(" | ")})`);
    ok(!limited.ok && limited.problem.includes("was killed at its limit of 0.7 seconds") && took < 10_000, `an install that outlasts its limit and ignores a polite stop is killed at the limit, and said as one that was (${took} ms${limited.ok ? "" : `: ${limited.problem.slice(0, 140)}`})`);

    // Put in an install, and loaded by a child started as the runner starts: from a file where the runner's are.
    const install = join(state, "install");
    mkdirSync(join(install, PACKAGES_RUNNER_DIR), { recursive: true });
    writeFileSync(join(install, PACKAGES_DIR, "package.json"), plainManifest);
    writeFileSync(join(install, PACKAGES_DIR, "bun.lock"), lock);
    const put = putPackages(state, install, again.staged);
    const held = packagesProblem(state, install);
    ok(put === null && held === null, `put in an install, the packages hold, as a run reads them${put === null && held === null ? "" : ` (${put ?? held})`}`);
    ok(readdirSync(state).sort().join(" ") === `install ${PACKAGES_RECORD}`, `and the put leaves the install and the record alone in the state directory: no cache and no home outlives it (${readdirSync(state).sort().join(" ")})`);
    const probe = join(install, PACKAGES_RUNNER_DIR, "probe.ts");
    writeFileSync(probe, `import { version } from ${JSON.stringify(PACKAGE)};\nconsole.log(\`loaded \${version}\`);\n`);
    const loaded = bun("load", [...START_FLAGS, probe], join(install, PACKAGES_RUNNER_DIR), true);
    const loadAsked = asked();
    ok(loaded.code === 0 && loaded.said === `loaded ${VERSION}` && loadAsked.length === 0, `a child started with the runner's flags loads it from the install's node_modules, and the registry is asked nothing (exit ${loaded.code}, ${JSON.stringify(loaded.said.slice(0, 120))}, asked ${JSON.stringify(loadAsked)})`);
    // And with the package gone, the same child fails and still asks nothing: nothing is fetched in its place.
    rmSync(join(install, PACKAGES_DIR, "node_modules"), { recursive: true });
    const gone = bun("gone", [...START_FLAGS, probe], join(install, PACKAGES_RUNNER_DIR), true);
    const goneAsked = asked();
    ok(gone.code === 1 && gone.said.includes("Cannot find package") && goneAsked.length === 0 && (packagesProblem(state, install) ?? "").includes("node_modules is not there"), `with the package gone from the install, the child fails naming it, the registry is asked nothing, and a run is refused before it (exit ${gone.code}, asked ${JSON.stringify(goneAsked)})`);
  } catch (e) {
    ok(false, `the measure threw: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  } finally {
    registry?.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
  return done();
}

if (import.meta.main) {
  if (!process.argv.includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/install-packages-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
