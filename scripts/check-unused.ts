#!/usr/bin/env bun
/**
 * check-unused.ts — no unused code in the tracked TypeScript and JavaScript (SMD-5379).
 *
 * Strict mode leaves tsc's noUnusedLocals off, and nothing else read for it:
 * 56 unused imports, locals, parameters and caught errors had collected when
 * this check began. It runs oxlint, pinned in scripts/package.json, with the
 * config below and no other: every category off, `no-unused-vars` on. Its
 * options let a leading `_` mark a variable, a parameter or a caught error as
 * meant, pass a parameter before one that is used (`args: after-used`), and let
 * a rest sibling drop a key (`({ d, ...pub }) => pub`, which
 * deploy/auth/server.ts uses to keep a private key out of what it publishes).
 *
 * No comment can hide an unused name: oxlint reads a copy of each file, made
 * in a temporary directory, in which every `eslint-disable` and
 * `oxlint-disable` reads `-defused` (as long, so every line and column stays).
 * A disable comment of any form, over any number of lines, then disables
 * nothing, and its words in a string change nothing either.
 *
 * It reads every file git tracks with a TS or JS extension, the vendored
 * recipes and integrations too, with oxlint's ignore files off, and holds
 * oxlint to reading every file it is given: oxlint drops a name it takes for
 * minified (`x.min.js`) without a word, so a count short of the list fails,
 * naming each file dropped. A file oxlint cannot open or parse is a finding,
 * and so is a tracked path with such a name that is not a file. oxlint reads a
 * declaration file (`.d.ts`, `.d.mts`) but checks nothing in it, and reads no
 * `.svelte` component's script for this rule (svelte-check reads their types).
 *
 * Before the tree, a probe: files written to a temporary directory, with an
 * unused name in each extension, names hidden by disable comments, and one of
 * each form the options pass. Run the same way as the tree, it must report
 * each finding at its line and nothing more, so an upgrade that reads
 * otherwise, or a step that stops working, fails here rather than passing the
 * tree.
 *
 * Run: bun scripts/check-unused.ts   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 no finding; 1 findings, each as `path:line:col: message`; 2 the
 * tool, its pin or its probe did not hold, which is never the tree's fault.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const OXLINT_DIR = join(HERE, "node_modules", "oxlint");
/** oxlint's launcher, run under bun: its `#!/usr/bin/env node` asks for node, which nothing else here needs. */
const OXLINT = join(OXLINT_DIR, "bin", "oxlint");
/** The tracked files read: every TS and JS extension. */
const LINTED = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const UNUSED = "eslint(no-unused-vars)";
/** The whole config, here and nowhere else, so no file beside it can widen what the tree is read with. */
const CONFIG = {
  plugins: [],
  categories: { correctness: "off", suspicious: "off", pedantic: "off", perf: "off", style: "off", restriction: "off", nursery: "off" },
  rules: {
    "no-unused-vars": ["error", {
      vars: "all",
      args: "after-used",
      caughtErrors: "all",
      ignoreRestSiblings: true,
      varsIgnorePattern: "^_",
      argsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    }],
  },
};
/** A disable directive's word, and what the copy reads instead: as long, so no line or column moves. */
const DIRECTIVE = /\b(eslint|oxlint)-disable/g;
const DEFUSED = "$1-defused";

class Stop extends Error {}
function stop(why: string): never {
  throw new Stop(why);
}

type Diagnostic = { filename?: string | null; code?: string | null; message: string; labels?: { span: { line: number; column: number } }[] };
type Report = { diagnostics: Diagnostic[]; number_of_files: number; number_of_rules: number };

/**
 * Copies of `files` (paths under `from`) under `to`, each disable directive
 * defused. Read and written as latin1, so every byte, a file's invalid UTF-8
 * included, is copied as it is. A path missing from the working tree is left
 * out (git still tracks it; CI's checkout has it); one that is not a file is
 * returned to be named.
 */
function defusedCopies(from: string, to: string, files: string[]): { copied: string[]; notFiles: string[] } {
  const copied: string[] = [];
  const notFiles: string[] = [];
  for (const f of files) {
    const src = join(from, f);
    if (!existsSync(src)) continue;
    if (!statSync(src).isFile()) {
      notFiles.push(f);
      continue;
    }
    mkdirSync(dirname(join(to, f)), { recursive: true });
    writeFileSync(join(to, f), readFileSync(src, "latin1").replace(DIRECTIVE, DEFUSED), "latin1");
    copied.push(f);
  }
  return { copied, notFiles };
}

/**
 * oxlint over `files`, from `cwd`, with `config`, its ignore files off. Its
 * JSON report goes to a file, not a pipe: under bun oxlint cannot make the
 * pipe blocking, and a report of some hundreds of KB came back cut short.
 */
function lint(cwd: string, config: string, files: string[], reportAt: string): Report {
  const fd = openSync(reportAt, "w");
  let r;
  try {
    r = spawnSync(process.execPath, [OXLINT, "-c", config, "--no-ignore", "--format=json", "--", ...files], { cwd, stdio: ["ignore", fd, "pipe"], encoding: "utf8", maxBuffer: 64 << 20 });
  } finally {
    closeSync(fd);
  }
  if (r.error) stop(`oxlint did not run: ${r.error.message}`);
  const out = readFileSync(reportAt, "utf8");
  try {
    return JSON.parse(out) as Report;
  } catch {
    // Given only files it drops, oxlint says so in words, not in a report.
    if (/^No files found to lint\b/m.test(out)) return { diagnostics: [], number_of_files: 0, number_of_rules: 0 };
    stop(`oxlint exited ${r.status} without a JSON report:\n${out.slice(0, 4000)}${r.stderr ?? ""}`);
  }
}

/** The files of `files` oxlint drops: halves until each short count is pinned to its files. */
function droppedOf(cwd: string, config: string, files: string[], reportAt: string): string[] {
  if (!files.length) return [];
  if (lint(cwd, config, files, reportAt).number_of_files === files.length) return [];
  if (files.length === 1) return files;
  const half = Math.ceil(files.length / 2);
  return [...droppedOf(cwd, config, files.slice(0, half), reportAt), ...droppedOf(cwd, config, files.slice(half), reportAt)];
}

/** One finding as `path:line:col: message`; a file oxlint could not open has no path of its own, its message names it. */
function said(d: Diagnostic, cwd: string): string {
  const at = d.labels?.[0]?.span;
  const what = d.code === UNUSED ? d.message : `oxlint could not read or parse this: ${d.message}`;
  const opened = /^Failed to open file (.+?) with error/.exec(d.message)?.[1];
  // The message's path is the real one (macOS's /var is /private/var): compare it with the real copy's.
  return `${d.filename ?? (opened ? relative(realpathSync(cwd), opened) : "?")}:${at?.line ?? 0}:${at?.column ?? 0}: ${what}`;
}

/** The whole check: what to print, and the exit code. */
function check(dir: string): { lines: string[]; code: number } {
  // The pin: the oxlint installed is the one scripts/package.json names, so a
  // stale scripts/node_modules cannot pass a tree the pinned version refuses.
  const pinned = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).devDependencies?.oxlint;
  if (typeof pinned !== "string") stop("scripts/package.json pins no oxlint in its devDependencies");
  if (!/^\d+\.\d+\.\d+$/.test(pinned)) stop(`scripts/package.json pins oxlint as ${pinned}: pin one exact version`);
  if (!existsSync(OXLINT)) stop("no oxlint in scripts/node_modules: run `bun install --frozen-lockfile` in scripts/ first");
  const installed = JSON.parse(readFileSync(join(OXLINT_DIR, "package.json"), "utf8")).version;
  if (installed !== pinned) stop(`scripts/node_modules holds oxlint ${installed}, and scripts/package.json pins ${pinned}: run \`bun install --frozen-lockfile\` in scripts/`);
  const config = join(dir, "oxlintrc.json");
  writeFileSync(config, JSON.stringify(CONFIG));
  const reportAt = join(dir, "report.json");
  const rules = Object.keys(CONFIG.rules).length;

  // The probe, read as the tree is: written, copied with its directives
  // defused, linted. Each WANT is an unused name by file and line; every other
  // line must pass, and probe.min.js must be dropped. The directives are built
  // from parts, which this file's own copy does not need, but a reader might.
  const off = "eslint-" + "disable";
  const oxOff = "oxlint-" + "disable";
  const one = (used: string, name: string) => [used, `const ${name} = 2;`];
  const probes: Record<string, string[]> = {
    "probe.ts": [
      `import { join, dirname } from "node:path";`,
      `export function f(a: number, b: number): number {`,
      `  const dead = 1;`,
      `  try { join("x"); } catch (e) { return a; }`,
      `  try { join("y"); } catch (_e) { return a; }`,
      `  return a;`,
      `}`,
      `export const g = (x: number, _y: number) => x;`,
      `export const h = ({ d, ...pub }: { d: string; e: string }) => pub;`,
      `const _kept = 1;`,
      `class Unread {}`,
      `const [first, second] = [1, 2];`,
      `export { first };`,
    ],
    "probe.tsx": one(`export const used = <b>1</b>;`, "unusedTsx"),
    "probe.mts": one(`export const used = 1;`, "unusedMts"),
    "probe.cts": one(`export const used = 1;`, "unusedCts"),
    "probe.js": one(`export const used = 1;`, "unusedJs"),
    "probe.jsx": one(`export const used = <b>1</b>;`, "unusedJsx"),
    "probe.mjs": one(`export const used = 1;`, "unusedMjs"),
    "probe.cjs": one(`module.exports = {};`, "unusedCjs"),
    "probe-off.ts": [`/* ${off} */`, `export const used = 1;`, `const hiddenOne = 2;`],
    "probe-named.ts": [
      `export const used = 1;`,
      `// ${off}-next-line no-unused-vars`,
      `const hiddenTwo = 2;`,
      `/* ${off}-next-line`,
      `   no-unused-vars */`,
      `const hiddenThree = 2;`,
      `/* ${off} unicorn/no-abusive-eslint-disable */`,
      `/* ${off} */`,
      `const hiddenFour = 2;`,
      `// ${oxOff}-next-line eslint/no-unused-vars`,
      `const hiddenFive = 2;`,
    ],
    "probe-words.ts": [`export const said = "${off}-next-line no-unused-vars";`],
    "probe.min.js": [`const droppedUnread = 2;`],
  };
  const WANT = [
    "probe.ts:1:'dirname'", "probe.ts:2:'b'", "probe.ts:3:'dead'", "probe.ts:4:'e'", "probe.ts:11:'Unread'", "probe.ts:12:'second'",
    ...["tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map((x) => `probe.${x}:2:'unused${x[0].toUpperCase()}${x.slice(1)}'`),
    "probe-off.ts:3:'hiddenOne'", "probe-named.ts:3:'hiddenTwo'", "probe-named.ts:6:'hiddenThree'", "probe-named.ts:9:'hiddenFour'", "probe-named.ts:11:'hiddenFive'",
  ];
  const probeFrom = join(dir, "probe-src");
  const probeTo = join(dir, "probe");
  mkdirSync(probeFrom);
  for (const [name, lines] of Object.entries(probes)) writeFileSync(join(probeFrom, name), `${lines.join("\n")}\n`);
  const probeFiles = defusedCopies(probeFrom, probeTo, Object.keys(probes)).copied;
  const probe = lint(probeTo, config, probeFiles, reportAt);
  const got = probe.diagnostics.map((d) => `${d.filename}:${d.labels?.[0]?.span.line}:${d.code === UNUSED ? (/'[^']+'/.exec(d.message)?.[0] ?? "") : d.code}`);
  const dropped = droppedOf(probeTo, config, probeFiles, reportAt);
  if (JSON.stringify([...got].sort()) !== JSON.stringify([...WANT].sort()) || probe.number_of_rules !== rules
    || probe.number_of_files !== probeFiles.length - 1 || JSON.stringify(dropped) !== JSON.stringify(["probe.min.js"])) {
    stop(`its probe did not read as it must, with oxlint ${installed}:\n  wanted ${WANT.join(", ")}\n  got    ${got.join(", ") || "none"}\n  wanted ${rules} rule(s) over ${probeFiles.length - 1} files, probe.min.js dropped; got ${probe.number_of_rules} over ${probe.number_of_files}, dropped ${dropped.join(", ") || "none"}`);
  }

  // The tree.
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
  if (ls.status !== 0) stop(`git ls-files failed: ${ls.stderr}`);
  const tracked = ls.stdout.split("\0").filter(Boolean);
  const svelte = tracked.filter((f) => f.endsWith(".svelte")).length;
  const declarations = tracked.filter((f) => /\.d\.[cm]?ts$/.test(f)).length;
  const treeTo = join(dir, "tree");
  const { copied: files, notFiles } = defusedCopies(ROOT, treeTo, tracked.filter((f) => LINTED.test(f)));
  if (!files.length) stop("git tracks no TS or JS file here: is this the repository?");
  const tree = lint(treeTo, config, files, reportAt);
  if (tree.number_of_files && tree.number_of_rules !== rules) stop(`oxlint ran ${tree.number_of_rules} rules over the tree, not the ${rules} the config names`);
  const found = tree.diagnostics.map((d) => said(d, treeTo));
  found.push(...notFiles.map((f) => `${f}:0:0: a tracked path with a TS or JS name that is not a file, so nothing in it is checked`));
  if (tree.number_of_files !== files.length) {
    const lost = droppedOf(treeTo, config, files, reportAt);
    if (!lost.length) stop(`oxlint read ${tree.number_of_files} of the ${files.length} files it was given, and halving the list reads them all`);
    found.push(...lost.map((f) => `${f}:0:0: oxlint does not read this file (a name it takes for minified, such as x.min.js), so nothing in it is checked; rename it, or take it out of the tree`));
  }
  if (found.length) {
    return { lines: [...found, "", `check-unused: ${found.length} finding(s) in ${files.length} tracked TS and JS files. Remove each unused name, or mark it as meant with a leading \`_\` (a parameter a caller passes, a caught error); a call whose effect matters keeps the call and drops the name. A disable comment does not hide one.`], code: 1 };
  }
  return { lines: [`check-unused: PASS — oxlint ${installed}'s no-unused-vars over ${files.length} tracked TS and JS files, no finding (its probe read first; ${declarations} declaration files read but not checked, ${svelte} .svelte components not read).`], code: 0 };
}

let dir: string | undefined;
let result: { lines: string[]; code: number };
try {
  dir = mkdtempSync(join(tmpdir(), "check-unused-"));
  result = check(dir);
} catch (e) {
  result = { lines: [`check-unused: ${e instanceof Stop ? e.message : `threw: ${(e as Error)?.stack ?? e}`}`], code: 2 };
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true });
}
(result.code === 2 ? console.error : console.log)(result.lines.join("\n"));
process.exit(result.code);
