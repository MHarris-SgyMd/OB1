/**
 * packages.ts — the clone's packages (SMD-4973; docs/agent-runner.md, "A run, step by step" step 4). Before the worker
 * session starts, while the clone is still the base commit, the runner installs the base's locked packages in each
 * directory CI installs. The worker's sandbox has no network, so without them it could run no typecheck and no suite.
 *
 *   - installDirs reads those directories from the base's own `.github/workflows/brain-checks.yml`: each step whose
 *     `run` is `bun install --frozen-lockfile`, by its `working-directory`. Any other line that runs `bun install` is
 *     refused, so a step CI adds in another form is never left out without a word.
 *   - preparePackages checks each directory (inside the clone, no link on the way, a package.json and a bun.lock) and
 *     installs them one by one, within the prepare phase's deadline. The first that fails ends it.
 *   - bunInstaller is the real install: the runner's own Bun with INSTALL_ARGS, in an environment the runner builds,
 *     with a package cache of the runner's own.
 *
 * The install runs as the runner, outside the sandbox, with the network, on the base's lockfiles alone: the resume
 * installs nothing, so a worker's edit to a lockfile reaches no install. Lifecycle scripts are off, so the install only
 * writes files: no package's script and no script of the base's package.json runs outside the sandbox. Measured on
 * main at 8fe55dc9 (Bun 1.4.3), the scripts change no `node_modules` of the ten directories. They would have run only
 * the dashboard's `prepare` (`svelte-kit sync`, which its `check` runs itself) and onnxruntime-node's postinstall
 * (evals, jev), which Bun blocks anyway as untrusted. The clonefile backend gives each file its own copy-on-write copy
 * (a link count of 1 measured). So a sandboxed command that writes into `node_modules` changes the clone alone, never
 * the cache.
 *
 * Pure over an injected install (InstallRun) and the clock, so it runs on fixtures; bunInstaller is the one real spawn.
 */

import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { oneLine } from "./text.ts";

/** The base's workflow that names the directories to install, read from the clone. */
export const WORKFLOW = ".github/workflows/brain-checks.yml";
/** The most of the workflow file the runner reads: it is under 200 KB on main. */
export const WORKFLOW_CAP = 1_000_000;
/** `bun` and the arguments of each install: CI's own `--frozen-lockfile`, with lifecycle scripts off and the clonefile backend named, so no file in the clone is a link into the cache. */
export const INSTALL_ARGS = ["install", "--frozen-lockfile", "--ignore-scripts", "--backend=clonefile", "--no-progress"] as const;
/** The cache the runner's installs share, under its state directory: never the maintainer's own (~/.bun/install/cache). */
export const CACHE_DIR = "bun-cache";

/** One install's ending: its exit code (null when it was killed or never started), whether the deadline stopped it, and the tail of what it printed. */
export type InstallOutcome = { code: number | null; timedOut: boolean; output: string };
/** Runs one install in `dir` (an absolute path), stopping it after `timeoutMs`. A test stands in for it. */
export type InstallRun = (dir: string, timeoutMs: number) => Promise<InstallOutcome>;

/**
 * How the packages' install went: the directories installed, in order. On a failure, the directory it failed in (null
 * when it failed before any install: the workflow unread, or a directory refused), and the problem in the runner's
 * words, with the tail of Bun's own after it.
 */
export type PackagesResult = { ok: true; installed: string[] } | { ok: false; installed: string[]; failed: string | null; problem: string };

/** A directory CI installs, as the workflow names it: a relative path of plain segments, none of them `.` or `..`. */
const DIR = /^[A-Za-z0-9_.@+-]+(\/[A-Za-z0-9_.@+-]+)*$/;
const INSTALL_RUN = /^\s*(?:-\s+)?run:\s*bun install --frozen-lockfile\s*$/;
const WORKING_DIR = /^\s*(?:-\s+)?working-directory:\s*(\S+)\s*$/;
const STEP_START = /^(\s*)-\s/;
/** A step's or a job's `name:`, which is prose: it may mention bun install without running it. */
const NAME_LINE = /^\s*(?:-\s+)?name:\s/;
const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

/**
 * The directories the workflow installs, each once, in the order it first names them: every step whose `run` is
 * exactly `bun install --frozen-lockfile`, by its `working-directory`. A line that runs `bun install` in any other form
 * (another flag, a block of commands, a step without a working directory) is refused, as is a directory that isn't a
 * plain relative path, or a workflow that installs nothing. A comment line is not read.
 */
export function installDirs(workflow: string): { ok: true; dirs: string[] } | { ok: false; problem: string } {
  const lines = workflow.split(/\r?\n/);
  const dirs: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("#") || NAME_LINE.test(line) || !/\bbun\s+install\b/.test(line)) continue;
    if (!INSTALL_RUN.test(line)) return { ok: false, problem: `line ${i + 1} of the workflow runs bun install in a form the runner doesn't read: ${oneLine(line, 120)}` };
    // The step holding the line: the nearest list item above it, at an indent no deeper than its own (the line itself
    // when it opens the step), to the next item at that indent or anything less indented.
    let start = i;
    while (start >= 0 && !(STEP_START.test(lines[start]) && indentOf(lines[start]) <= indentOf(line))) start--;
    if (start < 0) return { ok: false, problem: `line ${i + 1} of the workflow runs bun install outside any step` };
    const stepIndent = indentOf(lines[start]);
    let end = start + 1;
    while (end < lines.length) {
      const l = lines[end];
      if (l.trim() !== "" && !l.trimStart().startsWith("#") && (indentOf(l) < stepIndent || (indentOf(l) === stepIndent && STEP_START.test(l)))) break;
      end++;
    }
    const named = lines.slice(start, end).map((l) => WORKING_DIR.exec(l)?.[1]).filter((d): d is string => d !== undefined);
    if (named.length !== 1) return { ok: false, problem: `the step at line ${start + 1} of the workflow runs bun install with ${named.length === 0 ? "no working directory" : "more than one working directory"}` };
    const dir = named[0].replace(/^(['"])(.*)\1$/, "$2");
    if (!DIR.test(dir) || dir.split("/").some((s) => s === "." || s === "..")) return { ok: false, problem: `the step at line ${start + 1} of the workflow installs in ${oneLine(dir, 80)}, which isn't a plain relative path` };
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.length > 0 ? { ok: true, dirs } : { ok: false, problem: "the workflow installs nothing (no step runs bun install --frozen-lockfile)" };
}

/** The reason `dir` can't be installed in the clone, or null: every segment a real directory (no link on the way), holding a regular package.json and bun.lock. */
export function dirProblem(clone: string, dir: string): string | null {
  let at = clone;
  for (const seg of dir.split("/")) {
    at = join(at, seg);
    let st;
    try { st = lstatSync(at); } catch { return `${dir} isn't in the clone`; }
    if (st.isSymbolicLink()) return `${dir} reaches its directory through a link`;
    if (!st.isDirectory()) return `${dir} isn't a directory`;
  }
  for (const f of ["package.json", "bun.lock"]) {
    let st;
    try { st = lstatSync(join(at, f)); } catch { return `${dir} has no ${f}`; }
    if (!st.isFile()) return `${dir}/${f} isn't a regular file`;
  }
  return null;
}

/** Reads the clone's workflow: a regular file, no link, within WORKFLOW_CAP. */
function readWorkflow(clone: string): { ok: true; text: string } | { ok: false; problem: string } {
  const path = join(clone, WORKFLOW);
  let st;
  try { st = lstatSync(path); } catch { return { ok: false, problem: `the base has no ${WORKFLOW}` }; }
  if (!st.isFile()) return { ok: false, problem: `${WORKFLOW} isn't a regular file` };
  if (st.size > WORKFLOW_CAP) return { ok: false, problem: `${WORKFLOW} is over ${WORKFLOW_CAP} bytes` };
  try { return { ok: true, text: readFileSync(path, "utf8") }; } catch (e) { return { ok: false, problem: `${WORKFLOW} couldn't be read: ${oneLine(String((e as Error)?.message ?? e), 120)}` }; }
}

/** The last few lines of an install's output, on one line, for the record. */
const tailOf = (output: string): string => oneLine(output.split("\n").filter((l) => l.trim() !== "").slice(-3).join(" "), 300);

/**
 * Installs the base's packages in the clone: the directories its workflow names (installDirs), each checked
 * (dirProblem) before any is installed, then installed in turn while the deadline (ms since the epoch, by `now`)
 * allows. The first failure ends it: a directory refused, an install that exits non-zero or doesn't start, or the
 * deadline reached before or during one.
 */
export async function preparePackages(clone: string, deadline: number, now: () => Date, install: InstallRun): Promise<PackagesResult> {
  const wf = readWorkflow(clone);
  if (!wf.ok) return { ok: false, installed: [], failed: null, problem: `the runner couldn't read which directories CI installs: ${wf.problem}` };
  const named = installDirs(wf.text);
  if (!named.ok) return { ok: false, installed: [], failed: null, problem: `the runner couldn't read which directories CI installs: ${named.problem}` };
  for (const dir of named.dirs) {
    const p = dirProblem(clone, dir);
    if (p) return { ok: false, installed: [], failed: null, problem: `the base's workflow installs ${dir}, and ${p}` };
  }
  const installed: string[] = [];
  for (const dir of named.dirs) {
    const left = deadline - now().getTime();
    if (left <= 0) return { ok: false, installed, failed: dir, problem: `the prepare phase's time ran out before the install in ${dir}` };
    let out: InstallOutcome;
    try { out = await install(join(clone, dir), left); } catch (e) { out = { code: null, timedOut: false, output: String((e as Error)?.message ?? e) }; }
    if (out.timedOut) return { ok: false, installed, failed: dir, problem: `the install in ${dir} was stopped at the prepare phase's time limit` };
    if (out.code !== 0) return { ok: false, installed, failed: dir, problem: `the install in ${dir} ${out.code === null ? "didn't run to an exit" : `exited ${out.code}`}: ${tailOf(out.output) || "it printed nothing"}` };
    installed.push(dir);
  }
  return { ok: true, installed };
}

/** The most of an install's output kept for its ending. */
const OUTPUT_KEEP = 4000;

/**
 * The real install: `bun` (the runner's own binary) with INSTALL_ARGS in `dir`, its environment the runner's making
 * (Bun's directory and the system's on the PATH, the home, and the cache under the runner's state directory), stdin
 * closed. It runs in a process group of its own, which the time limit ends whole (SIGKILL): a process it started
 * can't keep the output open, and the run waiting, past the limit.
 */
export function bunInstaller(bun: string, home: string, cacheDir: string): InstallRun {
  return async (dir, timeoutMs) => {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const env = { PATH: `${dirname(bun)}:/usr/bin:/bin`, HOME: home, BUN_INSTALL_CACHE_DIR: cacheDir, NO_COLOR: "1" };
    const child = Bun.spawn([bun, ...INSTALL_ARGS], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }, Math.max(1, Math.floor(timeoutMs)));
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      const output = `${stdout}${stderr}`;
      return { code: child.signalCode ? null : code, timedOut, output: output.slice(-OUTPUT_KEEP) };
    } finally {
      clearTimeout(timer);
    }
  };
}
