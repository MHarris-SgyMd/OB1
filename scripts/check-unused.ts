#!/usr/bin/env bun
/**
 * check-unused.ts — no unused code in the tracked TypeScript and JavaScript (SMD-5379).
 *
 * Strict mode leaves tsc's noUnusedLocals off, and nothing else read for it:
 * 56 unused imports, locals, parameters and caught errors had collected when
 * this check began. It runs oxlint, pinned in scripts/package.json, with
 * scripts/oxlintrc.json: every rule off but no-unused-vars. That rule's
 * options let a leading `_` mark a variable, a parameter or a caught error as
 * meant, and let a rest sibling drop a key (`({ d, ...pub }) => pub`, which
 * deploy/auth/server.ts uses to keep a private key out of what it publishes).
 *
 * It reads every file git tracks with a TS or JS extension, the vendored
 * recipes and integrations too, with oxlint's ignore files off, so a tracked
 * file is never skipped. It does not read a `.svelte` component: oxlint 1.98.0
 * reads no component's script for this rule (svelte-check reads their types).
 *
 * Before the tree, a probe: two files written to a temporary directory, with
 * one of each finding the rule must make (an unused import, local, trailing
 * parameter and caught error, and an unused local in a `.mjs` file) and one of
 * each form it must pass. The run must name each finding at its line and
 * nothing more, so a config that loses the rule, an option that widens, or an
 * output that stops naming lines fails here rather than passing the tree.
 *
 * Run: bun scripts/check-unused.ts   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 no finding; 1 findings, each as `path:line:col: message`; 2 the
 * tool, its pin or its probe did not hold, which is never the tree's fault.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CONFIG = join(HERE, "oxlintrc.json");
const OXLINT_DIR = join(HERE, "node_modules", "oxlint");
/** oxlint's launcher, run under bun: its `#!/usr/bin/env node` asks for node, which nothing else here needs. */
const OXLINT = join(OXLINT_DIR, "bin", "oxlint");
/** The tracked files read: every TS and JS extension git holds. */
const LINTED = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];

function stop(why: string): never {
  console.error(`check-unused: ${why}`);
  process.exit(2);
}

/** oxlint over `files`, from `cwd`, in its unix format (`path:line:col: message [rule]`), with its ignore files off. */
function lint(cwd: string, files: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [OXLINT, "-c", CONFIG, "--no-ignore", "--format=unix", ...files], { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.error) stop(`oxlint did not run: ${r.error.message}`);
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** The findings in oxlint's unix output, one a line. */
const findingsIn = (out: string) => out.split("\n").filter((l) => /^\S.*:\d+:\d+: /.test(l));

// The pin: the oxlint installed is the one scripts/package.json names, so a
// stale scripts/node_modules cannot pass a tree the pinned version refuses.
const pinned = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).devDependencies?.oxlint;
if (typeof pinned !== "string") stop("scripts/package.json pins no oxlint in its devDependencies");
if (!existsSync(OXLINT)) stop("no oxlint in scripts/node_modules: run `bun install --frozen-lockfile` in scripts/ first");
const installed = JSON.parse(readFileSync(join(OXLINT_DIR, "package.json"), "utf8")).version;
if (installed !== pinned) stop(`scripts/node_modules holds oxlint ${installed}, and scripts/package.json pins ${pinned}: run \`bun install --frozen-lockfile\` in scripts/`);

// The probe. Each line of WANT is a finding the rule must make, by file, line
// and name; every other line of the two files must pass.
const PROBE_TS = [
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
].join("\n");
const PROBE_MJS = [`export const used = 1;`, `const unusedHere = 2;`].join("\n");
const WANT = ["probe.ts:1:'dirname'", "probe.ts:2:'b'", "probe.ts:3:'dead'", "probe.ts:4:'e'", "probe.mjs:2:'unusedHere'"];
const probeDir = mkdtempSync(join(tmpdir(), "check-unused-"));
try {
  writeFileSync(join(probeDir, "probe.ts"), `${PROBE_TS}\n`);
  writeFileSync(join(probeDir, "probe.mjs"), `${PROBE_MJS}\n`);
  const { out } = lint(probeDir, ["probe.ts", "probe.mjs"]);
  const got = findingsIn(out).map((l) => {
    const m = /^(\S+?):(\d+):\d+: [^']*('[^']+')/.exec(l);
    return m ? `${m[1]}:${m[2]}:${m[3]}` : l;
  });
  if (JSON.stringify([...got].sort()) !== JSON.stringify([...WANT].sort())) {
    stop(`its probe did not read as it must: wanted ${WANT.join(", ")}; oxlint ${installed} with scripts/oxlintrc.json gave ${got.join(", ") || "none"}\n${out}`);
  }
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}

// The tree.
const ls = spawnSync("git", ["ls-files", "-z", "--", ...LINTED], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
if (ls.status !== 0) stop(`git ls-files failed: ${ls.stderr}`);
const files = ls.stdout.split("\0").filter((f) => f && existsSync(join(ROOT, f)));
const svelte = spawnSync("git", ["ls-files", "--", "*.svelte"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean).length;
const { status, out } = lint(ROOT, files);
const found = findingsIn(out);
if (found.length) {
  console.log(found.join("\n"));
  console.log(`\ncheck-unused: ${found.length} unused name(s) in ${files.length} files. Remove each, or mark it as meant with a leading \`_\` (a parameter a caller passes, a caught error); a call whose effect matters keeps the call and drops the name.`);
  process.exit(1);
}
if (status !== 0) stop(`oxlint exited ${status} with no finding:\n${out}`);
console.log(`check-unused: PASS — oxlint ${installed}'s no-unused-vars over ${files.length} tracked TS and JS files, no finding (its probe read first; ${svelte} .svelte components not read).`);
