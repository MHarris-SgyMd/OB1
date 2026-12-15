#!/usr/bin/env bun
/**
 * check-unused.ts — no unused code in the tracked TypeScript and JavaScript (SMD-5379).
 *
 * Strict mode leaves tsc's noUnusedLocals off, and nothing else read for it:
 * 56 unused imports, locals, parameters and caught errors had collected when
 * this check began. It runs oxlint, pinned in scripts/package.json, with the
 * config below and no other: every category off, `no-unused-vars` on, and
 * `unicorn/no-abusive-eslint-disable`, which refuses a disable comment that
 * names no rule. The first rule's options let a leading `_` mark a variable, a
 * parameter or a caught error as meant, and let a rest sibling drop a key
 * (`({ d, ...pub }) => pub`, which deploy/auth/server.ts uses to keep a private
 * key out of what it publishes). A disable comment that names `no-unused-vars`
 * is refused here too, by its line, so no comment can hide an unused name.
 *
 * It reads every file git tracks with a TS or JS extension, the vendored
 * recipes and integrations too, with oxlint's ignore files off, and holds
 * oxlint to reading every file it is given: oxlint drops a name it takes for
 * minified (`x.min.js`) without a word, so a count short of the list fails,
 * naming each file dropped. A file oxlint cannot read or parse is a finding.
 * It does not read a `.svelte` component: oxlint 1.98.0 reads no component's
 * script for this rule (svelte-check reads their types).
 *
 * Before the tree, a probe: files written to a temporary directory, with one
 * of each finding the check must make and one of each form it must pass. The
 * run must report each finding at its line and nothing more, so an upgrade
 * that reads otherwise, or an output that stops naming lines, fails here
 * rather than passing the tree.
 *
 * Run: bun scripts/check-unused.ts   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 no finding; 1 findings, each as `path:line:col: message`; 2 the
 * tool, its pin or its probe did not hold, which is never the tree's fault.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const OXLINT_DIR = join(HERE, "node_modules", "oxlint");
/** oxlint's launcher, run under bun: its `#!/usr/bin/env node` asks for node, which nothing else here needs. */
const OXLINT = join(OXLINT_DIR, "bin", "oxlint");
/** The tracked files read: every TS and JS extension git holds. */
const LINTED = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
const UNUSED = "eslint(no-unused-vars)";
const ABUSIVE = "unicorn(no-abusive-eslint-disable)";
/** The whole config, here and nowhere else, so no file beside it can widen what the tree is read with. */
const CONFIG = {
  plugins: ["unicorn"],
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
    "unicorn/no-abusive-eslint-disable": "error",
  },
};
/** A disable comment that names this rule (any plugin's spelling of it). */
const NAMES_THE_RULE = /(?:eslint|oxlint)-disable(?:-next-line|-line)?\b[^\n]*\bno-unused-vars\b/;

class Stop extends Error {}
function stop(why: string): never {
  throw new Stop(why);
}

type Diagnostic = { filename?: string | null; code?: string | null; message: string; labels?: { span: { line: number; column: number } }[] };
type Report = { diagnostics: Diagnostic[]; number_of_files: number; number_of_rules: number };

/** oxlint over `files`, from `cwd`, with `config`, its ignore files off, in its JSON report. */
function lint(cwd: string, config: string, files: string[]): Report {
  const r = spawnSync(process.execPath, [OXLINT, "-c", config, "--no-ignore", "--format=json", "--", ...files], { cwd, encoding: "utf8", maxBuffer: 256 << 20 });
  if (r.error) stop(`oxlint did not run: ${r.error.message}`);
  try {
    return JSON.parse(r.stdout) as Report;
  } catch {
    // Given only files it drops, oxlint says so in words, not in a report.
    if (/^No files found to lint\b/m.test(r.stdout)) return { diagnostics: [], number_of_files: 0, number_of_rules: 0 };
    stop(`oxlint exited ${r.status} without a JSON report:\n${r.stdout}${r.stderr}`);
  }
}

/** One finding as `path:line:col: message`; a file oxlint could not open has no path of its own, its message names it. */
function said(d: Diagnostic): string {
  const at = d.labels?.[0]?.span;
  const what = d.code === UNUSED ? d.message : d.code === ABUSIVE ? `${d.message} Name the rule it disables.` : `oxlint could not read or parse this: ${d.message}`;
  const opened = /^Failed to open file (.+?) with error/.exec(d.message)?.[1];
  return `${d.filename ?? (opened ? relative(ROOT, opened) : "?")}:${at?.line ?? 0}:${at?.column ?? 0}: ${what}`;
}

/** Each disable comment in `files` (under `cwd`) that names this rule, as `path:line:col: …`. */
function namedDisables(cwd: string, files: string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    readFileSync(join(cwd, f), "utf8").split("\n").forEach((l, i) => {
      const m = NAMES_THE_RULE.exec(l);
      if (m) out.push(`${f}:${i + 1}:${m.index + 1}: a disable comment names no-unused-vars; remove the name, or mark it as meant with a leading \`_\``);
    });
  }
  return out;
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
  const rules = Object.keys(CONFIG.rules).length;

  // The probe. Each WANT is a finding by file, line and rule (and the name, for
  // an unused one); every other line must pass. The disable comments are built
  // from parts so this file's own text holds none.
  const disable = "eslint-" + "disable";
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
    "probe.mjs": [`export const used = 1;`, `const unusedHere = 2;`],
    "probe-off.ts": [`export const used = 1;`, `// ${disable}-next-line`, `const hiddenOne = 2;`],
    "probe-named.ts": [`export const used = 1;`, `// ${disable}-next-line no-unused-vars`, `const hiddenTwo = 2;`, `// ${disable}-next-line no-control-regex`, `export const r = /\\x00/;`],
    "probe.min.js": [`export const used = 1;`],
  };
  for (const [name, lines] of Object.entries(probes)) writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
  const WANT = [
    `probe.ts:1:${UNUSED}:'dirname'`, `probe.ts:2:${UNUSED}:'b'`, `probe.ts:3:${UNUSED}:'dead'`, `probe.ts:4:${UNUSED}:'e'`,
    `probe.ts:11:${UNUSED}:'Unread'`, `probe.ts:12:${UNUSED}:'second'`, `probe.mjs:2:${UNUSED}:'unusedHere'`, `probe-off.ts:2:${ABUSIVE}:`,
  ];
  const probeFiles = Object.keys(probes);
  const probe = lint(dir, config, probeFiles);
  const got = probe.diagnostics.map((d) => `${d.filename}:${d.labels?.[0]?.span.line}:${d.code}:${d.code === UNUSED ? (/'[^']+'/.exec(d.message)?.[0] ?? "") : ""}`);
  const gotNamed = namedDisables(dir, probeFiles).map((l) => l.split(":").slice(0, 2).join(":"));
  if (JSON.stringify([...got].sort()) !== JSON.stringify([...WANT].sort()) || JSON.stringify(gotNamed) !== JSON.stringify(["probe-named.ts:2"])
    || probe.number_of_rules !== rules || probe.number_of_files !== probeFiles.length - 1) {
    stop(`its probe did not read as it must, with oxlint ${installed}:\n  wanted ${WANT.join(", ")}; got ${got.join(", ") || "none"}\n  wanted the named disable at probe-named.ts:2; got ${gotNamed.join(", ") || "none"}\n  wanted ${rules} rules over ${probeFiles.length - 1} files (probe.min.js dropped); got ${probe.number_of_rules} over ${probe.number_of_files}`);
  }

  // The tree.
  const ls = spawnSync("git", ["ls-files", "-z", "--", ...LINTED], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
  if (ls.status !== 0) stop(`git ls-files failed: ${ls.stderr}`);
  const files = ls.stdout.split("\0").filter((f) => f && existsSync(join(ROOT, f)));
  const svelte = spawnSync("git", ["ls-files", "--", "*.svelte"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean).length;
  const tree = lint(ROOT, config, files);
  if (tree.number_of_rules !== rules) stop(`oxlint ran ${tree.number_of_rules} rules over the tree, not the ${rules} the config names`);
  const found = [...tree.diagnostics.map(said), ...namedDisables(ROOT, files)];
  if (tree.number_of_files !== files.length) {
    // Which: each file alone, the slow path, only when a file was dropped.
    const dropped = files.filter((f) => lint(ROOT, config, [f]).number_of_files === 0);
    found.push(...dropped.map((f) => `${f}:0:0: oxlint does not read this file (a name it takes for minified, or one it cannot open), so nothing in it is checked; rename it, or take it out of the tree`));
    if (!dropped.length) stop(`oxlint read ${tree.number_of_files} of the ${files.length} files it was given, and each file alone is read`);
  }
  if (found.length) {
    return { lines: [...found, "", `check-unused: ${found.length} finding(s) in ${files.length} tracked TS and JS files. Remove each unused name, or mark it as meant with a leading \`_\` (a parameter a caller passes, a caught error); a call whose effect matters keeps the call and drops the name.`], code: 1 };
  }
  return { lines: [`check-unused: PASS — oxlint ${installed}'s no-unused-vars over ${files.length} tracked TS and JS files, no finding (its probe read first; ${svelte} .svelte components not read).`], code: 0 };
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
