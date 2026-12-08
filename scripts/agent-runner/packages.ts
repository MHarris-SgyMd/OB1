/**
 * packages.ts — the clone's packages (SMD-4973; docs/agent-runner.md, "A run, step by step" step 4). Before the worker
 * session starts, while the clone is still the base commit, the runner installs the base's locked packages in each
 * directory CI installs. The worker's sandbox has no network, so without them it could run no typecheck and no suite.
 *
 *   - installDirs reads those directories from the base's own `.github/workflows/brain-checks.yml`, parsed as YAML:
 *     each step whose `run` is exactly `bun install --frozen-lockfile`, by its own `working-directory` (or the job's or
 *     the workflow's `defaults.run` one). A step that runs Bun's install in any other form (`bun i`, `bun ci`, an option
 *     before the subcommand, a block of commands) is refused, so a step CI adds in one is never left out without a word.
 *   - preparePackages checks each directory (inside the clone, no link on the way, a package.json and a bun.lock) and
 *     installs them one by one, within the prepare phase's deadline. The first that fails ends it.
 *   - bunInstaller is the real install: the runner's own Bun with INSTALL_ARGS, in an environment the runner builds,
 *     with a home and a package cache of the runner's own.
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
import { psDescendants } from "./session.ts";
import { oneLine } from "./text.ts";

/** The base's workflow that names the directories to install, read from the clone. */
export const WORKFLOW = ".github/workflows/brain-checks.yml";
/** The most of the workflow file the runner reads: 466 KB at this branch's base, so about eight times its size. */
export const WORKFLOW_CAP = 4_000_000;
/** `bun` and the arguments of each install: CI's own `--frozen-lockfile`, with lifecycle scripts off and the clonefile backend named, so no file in the clone is a link into the cache. */
export const INSTALL_ARGS = ["install", "--frozen-lockfile", "--ignore-scripts", "--backend=clonefile", "--no-progress"] as const;
/** The cache the runner's installs share, under its state directory: never the maintainer's own (~/.bun/install/cache). */
export const CACHE_DIR = "bun-cache";
/** The home the runner's installs run with, under its state directory and empty, so no global `.bunfig.toml` or `.npmrc` of the maintainer's reaches them. */
export const HOME_DIR = "bun-home";
/** The run a step must have to be read as an install: CI's own, exactly. */
export const INSTALL_COMMAND = "bun install --frozen-lockfile";

/** One install's ending: its exit code (null when it was killed or never started), whether the deadline stopped it, and the tail of what it printed. */
export type InstallOutcome = { code: number | null; timedOut: boolean; output: string };
/** Runs one install in `dir` (an absolute path), stopping it after `timeoutMs`. A test stands in for it. */
export type InstallRun = (dir: string, timeoutMs: number) => Promise<InstallOutcome>;

/**
 * How the packages' install went: the directories installed, in order. On a failure, the directory it failed in or
 * whose turn the time ran out at (null when it failed before any install: the workflow unread, or a directory
 * refused), and the problem in the runner's words, with the tail of Bun's own after it.
 */
export type PackagesResult = { ok: true; installed: string[] } | { ok: false; installed: string[]; failed: string | null; problem: string };

/** A directory CI installs, as the workflow names it: a relative path of plain segments, none of them `.` or `..`. */
const DIR = /^[A-Za-z0-9_.@+-]+(\/[A-Za-z0-9_.@+-]+)*$/;
/**
 * Bun's install, in any form a `run` could hold: `bun`, any options, then `install`, `i`, `ci` or `add` as the
 * subcommand. Read over the whole run, so a block of commands that holds one is caught too.
 */
const ANY_INSTALL = /(?:^|[\s;&|(`])bun(?:\s+-{1,2}[\w-]+(?:[= ](?!install\b|i\b|ci\b|add\b)\S+)?)*\s+(?:install|i|ci|add)(?=\s|$|[;&|)])/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A `defaults.run.working-directory`, when there is one. */
const defaultDir = (holder: unknown): unknown => (isRecord(holder) && isRecord(holder.defaults) && isRecord(holder.defaults.run) ? holder.defaults.run["working-directory"] : undefined);

/**
 * The directories the workflow installs, each once, in the order it first names them: every step whose `run` is
 * exactly INSTALL_COMMAND, by its own `working-directory`, else its job's or the workflow's `defaults.run` one. A
 * step's `run` that holds Bun's install in any other form is refused, as is a step that installs with no working
 * directory, a directory that isn't a plain relative path (an expression included), text that isn't YAML, or a
 * workflow that installs nothing.
 */
export function installDirs(workflow: string): { ok: true; dirs: string[] } | { ok: false; problem: string } {
  let doc: unknown;
  try { doc = Bun.YAML.parse(workflow); } catch (e) { return { ok: false, problem: `the workflow isn't YAML the runner can read: ${oneLine(String((e as Error)?.message ?? e), 120)}` }; }
  if (!isRecord(doc) || !isRecord(doc.jobs)) return { ok: false, problem: "the workflow has no jobs" };
  const dirs: string[] = [];
  for (const [jobName, job] of Object.entries(doc.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const [i, step] of job.steps.entries()) {
      if (!isRecord(step) || typeof step.run !== "string") continue;
      const where = `job ${oneLine(jobName, 60)}, step ${i + 1}`;
      const run = step.run.trim();
      if (run !== INSTALL_COMMAND) {
        if (ANY_INSTALL.test(step.run)) return { ok: false, problem: `${where} runs Bun's install in a form the runner doesn't read: ${oneLine(step.run, 120)}` };
        continue;
      }
      // A shell of the step's own could run the command anywhere (`bash -c 'cd x; {0}'`): only the default is read.
      if (step.shell !== undefined && step.shell !== "bash") return { ok: false, problem: `${where} runs bun install under a shell of its own (${oneLine(String(step.shell), 60)}), which the runner doesn't read` };
      const named = step["working-directory"] ?? defaultDir(job) ?? defaultDir(doc);
      if (named === undefined || named === null) return { ok: false, problem: `${where} runs bun install with no working directory` };
      const dir = String(named);
      if (!DIR.test(dir) || dir.split("/").some((s) => s === "." || s === "..")) return { ok: false, problem: `${where} installs in ${oneLine(dir, 80)}, which isn't a plain relative path` };
      if (!dirs.includes(dir)) dirs.push(dir);
    }
  }
  return dirs.length > 0 ? { ok: true, dirs } : { ok: false, problem: `the workflow installs nothing (no step runs ${INSTALL_COMMAND})` };
}

/** The reason a relative path in the clone isn't reached through real directories alone, or null: each segment but the last a directory, none a link. */
function walkProblem(clone: string, path: string, what: string): string | null {
  let at = clone;
  const segs = path.split("/");
  for (const [i, seg] of segs.entries()) {
    at = join(at, seg);
    let st;
    try { st = lstatSync(at); } catch { return `${what} isn't in the clone`; }
    if (st.isSymbolicLink()) return `${what} is reached through a link`;
    if (i < segs.length - 1 && !st.isDirectory()) return `${what} isn't under directories`;
  }
  return null;
}

/** The reason `dir` can't be installed in the clone, or null: every segment a real directory (no link on the way), holding a regular package.json and bun.lock. */
export function dirProblem(clone: string, dir: string): string | null {
  const walked = walkProblem(clone, dir, dir);
  if (walked) return walked;
  if (!lstatSync(join(clone, dir)).isDirectory()) return `${dir} isn't a directory`;
  for (const f of ["package.json", "bun.lock"]) {
    let st;
    try { st = lstatSync(join(clone, dir, f)); } catch { return `${dir} has no ${f}`; }
    if (!st.isFile()) return `${dir}/${f} isn't a regular file`;
  }
  return null;
}

/** Reads the clone's workflow: a regular file reached through no link, within WORKFLOW_CAP. */
function readWorkflow(clone: string): { ok: true; text: string } | { ok: false; problem: string } {
  const path = join(clone, WORKFLOW);
  if (!lstatSync(path, { throwIfNoEntry: false })) return { ok: false, problem: `the base has no ${WORKFLOW}` };
  const walked = walkProblem(clone, WORKFLOW, `the base's ${WORKFLOW}`);
  if (walked) return { ok: false, problem: walked };
  const st = lstatSync(path);
  if (!st.isFile()) return { ok: false, problem: `${WORKFLOW} isn't a regular file` };
  if (st.size > WORKFLOW_CAP) return { ok: false, problem: `${WORKFLOW} is over ${WORKFLOW_CAP} bytes` };
  try { return { ok: true, text: readFileSync(path, "utf8") }; } catch (e) { return { ok: false, problem: `${WORKFLOW} couldn't be read: ${oneLine(String((e as Error)?.message ?? e), 120)}` }; }
}

/** An install's output with terminal escapes and other control characters taken out, for a record note. */
const plainText = (s: string): string => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
/** The last few lines of an install's output, on one line, for the record. */
const tailOf = (output: string): string => oneLine(plainText(output).split("\n").filter((l) => l.trim() !== "").slice(-3).join(" "), 300);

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
/** How long the output is read on once the install has exited: a process it left can't hold the run past this. */
export const PIPE_GRACE_MS = 1000;

/** Reads a stream into a shared tail of at most OUTPUT_KEEP characters, until it ends or `stop` resolves. */
async function readTail(stream: ReadableStream<Uint8Array>, tail: { text: string }, stop: Promise<void>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const stopped = stop.then(() => ({ done: true as const, value: undefined }));
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stopped]);
      if (done) break;
      tail.text = (tail.text + decoder.decode(value, { stream: true })).slice(-OUTPUT_KEEP);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * The real install: `bun` (the runner's own binary) with INSTALL_ARGS in `dir`, its environment the runner's making
 * (Bun's directory and the system's on the PATH, an empty home and the cache under the runner's state directory), stdin
 * closed. It stays in the runner's process group, so whatever ends the runner (a signal to its group, launchd's
 * bootout) ends the install with it. At its time limit it and every process under it are killed (SIGKILL), and it is
 * said to have timed out only if it hadn't exited by then. Its output is kept as a tail of OUTPUT_KEEP characters and
 * read for at most PIPE_GRACE_MS after it exits, so a process it left holding the output can't keep the run waiting.
 */
export function bunInstaller(bun: string, home: string, cacheDir: string, descendants: (pid: number) => number[] = psDescendants): InstallRun {
  return async (dir, timeoutMs) => {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = { PATH: `${dirname(bun)}:/usr/bin:/bin`, HOME: home, BUN_INSTALL_CACHE_DIR: cacheDir, NO_COLOR: "1" };
    const child = Bun.spawn([bun, ...INSTALL_ARGS], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      let tree: number[] = [];
      try { tree = descendants(child.pid); } catch { /* the child is still killed */ }
      for (const pid of [child.pid, ...tree]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }, Math.max(1, Math.floor(timeoutMs)));
    const tail = { text: "" };
    let release: () => void = () => {};
    const stop = new Promise<void>((resolve) => { release = resolve; });
    const reading = Promise.all([readTail(child.stdout, tail, stop), readTail(child.stderr, tail, stop)]);
    try {
      const code = await child.exited;
      clearTimeout(timer);
      const grace = setTimeout(release, PIPE_GRACE_MS);
      await reading;
      clearTimeout(grace);
      return { code: child.signalCode ? null : code, timedOut, output: tail.text };
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}
