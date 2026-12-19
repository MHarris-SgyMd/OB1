/**
 * claude-cli.mjs — the one Claude CLI spawn the recipes share (SMD-1317).
 *
 * atomize-text.mjs beside it is its caller, for recipes/atomizer and
 * recipes/gmail-smart-pull alike. scripts/check-consistency.ts check 59 fails
 * a second spawn of the CLI under recipes/ in the shapes a copy of this one
 * would carry, so a fix here stays one edit.
 *
 * `claude -p` is an agent, and the text it is handed is untrusted (mail,
 * exported memories). So every run goes through runShutIn (SMD-5449): no
 * shell, the prompt on stdin; SHUT_IN_ARGS on the command line (no tools, MCP
 * servers, settings files or transcript, reads kept to the folder); the
 * environment buildCleanEnv makes (none of the recipe's keys, no session
 * variable, no auto-memory, background traffic or file mentions); a new empty
 * folder, removed after; at the timeout a kill, then SIGKILL KILL_GRACE_MS
 * later; and, while a CLI runs, the recipe's exit, SIGINT or SIGTERM kills it
 * and removes its folder.
 *
 * Exports: spawnClaudeCli (a call, `-p` and an optional `--model` only);
 * checkClaudeCliReady and checkClaudeCliSignedIn (a recipe's startup checks,
 * through atomize-text.mjs); inClaudeCodeSession; the rest for the tests.
 *
 * Errors carry `safeToLog: true` when the caller may log the message whole:
 * it holds no untrusted text, or the operator asked for the text with
 * ATOMIZE_DEBUG=1. Without it a caller that slices errors cuts the message.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

/**
 * The flags every spawn adds after the caller's: no built-in tool
 * (`--tools ""`), no MCP server (`--strict-mcp-config` with no
 * `--mcp-config`), no user, project or local settings file, so none of their
 * hooks, permission rules or CLAUDE.md (`--setting-sources ""`), no
 * transcript of the prompt under ~/.claude/projects
 * (`--no-session-persistence`), and file reads kept to the working folder
 * (`--restricted`). Measured on Claude Code 2.1.349 against a stand-in
 * Messages API: with them the request offers no tool, a planted hook and MCP
 * server never start, and a planted CLAUDE.md never reaches the model; with
 * `-p` alone it offers twelve tools, Bash, Read, Write, Edit and Agent among
 * them. `--restricted` is the documented guard against file mentions; see
 * CHILD_ENV_FIXED.
 */
export const SHUT_IN_ARGS = Object.freeze([
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--no-session-persistence",
  "--restricted",
]);

/**
 * The variables the child is given (by exact name; on Windows, which reads
 * names in any case, by their upper case): what the CLI needs to run, the
 * POSIX locale categories, the proxies in either spelling with the CA files,
 * and what it needs to find its own sign-in (`claude auth login`'s, or the
 * token `claude setup-token` makes) — never a recipe's keys. ANTHROPIC_API_KEY is
 * not among them: it is the `anthropic` provider's key, and with it set the
 * CLI would bill it instead of its own sign-in. CLAUDE_CLI_ENV names more.
 */
export const CHILD_ENV_KEYS = new Set([
  // to run
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "TZ", "TMPDIR",
  "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // to run on Windows (Claude Code there looks for Git Bash at start)
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMDATA", "CLAUDE_CODE_GIT_BASH_PATH",
  // to reach the network
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // the CLI's own sign-in
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN",
]);

/**
 * Set on every child, over anything else: no auto-memory (without it each
 * spawn left an empty memory folder under the config's projects/, named for
 * its temporary folder), none of the CLI's own background traffic, and no
 * file mentions (an `@path` in the text is read and sent to the model, with no
 * tool). Measured on 2.1.349 against a stand-in model: with the first, a spawn
 * leaves nothing under projects/; with the second, a logging proxy saw no
 * connection, without it four to api.anthropic.com; with the third, no
 * mentioned file's content reached the request, in any form tried. The
 * switches are not in the CLI's help; `--restricted` is the documented guard
 * for mentions.
 */
export const CHILD_ENV_FIXED = Object.freeze({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
});

/** A name CLAUDE_CLI_ENV may hold. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The variables by which the CLI detects a Claude Code session, which would
 * make it refuse to run. None is in CHILD_ENV_KEYS, and buildCleanEnv drops
 * each even when CLAUDE_CLI_ENV names it. The union of the two lists the
 * recipes once kept apart.
 */
export const STRIP_KEYS = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES",
  "CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_SESSION_ID",
]);

/**
 * The child's environment: the CHILD_ENV_KEYS this process has, plus the
 * names CLAUDE_CLI_ENV lists, comma- or space-separated
 * (`CLAUDE_CLI_ENV=ANTHROPIC_API_KEY` for a CLI signed in by that key, or a
 * cloud provider's variables), then CHILD_ENV_FIXED over them. A session
 * variable in STRIP_KEYS is never passed, whatever CLAUDE_CLI_ENV says. An
 * entry in it that is not a variable name is refused, so a typo is not passed
 * over in silence; the refusal says where it is and how long, never what it
 * holds, since an entry written as a value may be a key. Names compare
 * exactly, and on Windows in any case, as Windows reads them.
 */
export function buildCleanEnv(env = process.env, platform = process.platform) {
  const fold = platform === "win32" ? (k) => k.toUpperCase() : (k) => k;
  const named = String(env.CLAUDE_CLI_ENV ?? "").split(/[\s,]+/).filter(Boolean);
  const bad = named.flatMap((n, i) => (ENV_NAME.test(n) ? [] : [`entry ${i + 1} (${n.length} characters)`]));
  if (bad.length > 0) {
    const e = new Error(`CLAUDE_CLI_ENV's ${bad.join(", ")} ${bad.length === 1 ? "is not a variable name" : "are not variable names"}: list names, comma- or space-separated, not values (an entry is not shown, in case it is one)`);
    e.safeToLog = true;
    throw e;
  }
  const extra = new Set(named.map(fold));
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const name = fold(key);
    if (STRIP_KEYS.has(name) || Object.hasOwn(CHILD_ENV_FIXED, name)) continue;
    if (CHILD_ENV_KEYS.has(name) || extra.has(name)) childEnv[key] = value;
  }
  return { ...childEnv, ...CHILD_ENV_FIXED };
}

/**
 * Whether this process runs inside a Claude Code session, where a nested
 * `claude` fails its detection and OAuth; atomize-text.mjs refuses the
 * claude-cli provider there.
 */
export function inClaudeCodeSession() {
  return !!(
    process.env.CLAUDE_CODE_SESSION_ID ||
    process.env.CLAUDECODE ||
    process.env.CLAUDE_CODE_ENTRYPOINT
  );
}

/**
 * One shape for every way the spawn can fail, with the hint that fits.
 * `safeToLog` tells a slicing caller the message holds no memory text.
 */
export function describeSpawnError(err) {
  const configured = Boolean(process.env.CLAUDE_CLI_PATH);
  const notFound = configured
    ? "CLAUDE_CLI_PATH names a file that does not exist — check the path; it must be a bare executable path (no ~, no $VAR, no flags), since this spawn uses no shell"
    : "`claude` was not found on PATH — install the Claude CLI, or set CLAUDE_CLI_PATH to its executable";
  const notRunnable = "CLAUDE_CLI_PATH is not an executable file (a directory, or a file without the exec bit)";
  const notDir = "a component of CLAUDE_CLI_PATH is not a directory (a trailing slash on the executable, or a file where a directory should be)";
  const win = "on Windows the npm install's claude.cmd shim cannot be run without a shell; use Anthropic's native Windows installer, which provides claude.exe, and point CLAUDE_CLI_PATH at it — or use an HTTP provider";
  // Branch on the code first: EINVAL is Node refusing a .cmd/.bat by name (the
  // file exists), ENOTDIR is a bad path component, EACCES a non-executable —
  // each gets its own remedy, and ENOENT on Windows also names the shim.
  const hint =
    err.code === "EINVAL" && process.platform === "win32" ? ` — ${win}` :
    err.code === "ENOENT" ? ` — ${notFound}${process.platform === "win32" ? `; ${win}` : ""}` :
    err.code === "ENOTDIR" ? ` — ${notDir}` :
    err.code === "EACCES" || err.code === "EPERM" ? ` — ${notRunnable}` :
    "";
  const e = new Error(`Claude CLI spawn error: ${err.message}${hint}`);
  // Spawn failures carry paths and errno text, never model output or memory
  // text, so a caller that slices other errors may log these whole.
  e.safeToLog = true;
  return e;
}

/**
 * A model id `--model` may take: a name or alias, never a flag. No caller
 * passes --model yet (SMD-5442 adds one); `/`, `:`, `@` and brackets admit a
 * gateway's or Bedrock's ids and a context-size suffix.
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/;

/**
 * Refuse caller arguments other than exactly one `-p` (or `--print`) and an
 * optional `--model <id>`, all strings. Any other flag could hand the child
 * back what SHUT_IN_ARGS takes away:
 * `--tools Bash` adds to a variadic list, and `--mcp-config`, `--settings`,
 * `--allowed-tools`, `--add-dir` and `--plugin-dir` each add their own. A flag
 * left wanting a value would take the next one, a shut-in flag, as it.
 */
function checkArgs(args) {
  const refuse = (what) => {
    const e = new Error(`spawnClaudeCli takes -p and --model <id> only, not ${what}: another flag could undo the shut-in (SMD-5449)`);
    e.safeToLog = true;
    throw e;
  };
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) refuse("anything but an array of strings");
  let prints = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-p" || a === "--print") {
      prints++;
      continue;
    }
    if (a === "--model" && MODEL_ID.test(args[i + 1] ?? "")) {
      i++;
      continue;
    }
    // Only a flag-shaped argument is quoted: one that is not may be the
    // prompt, passed in argv as the CLI's callers once did.
    const shown = /^--?[A-Za-z][\w-]*$/.test(a) ? a : `an argument of ${a.length} characters`;
    refuse(a !== "--model" ? shown : args[i + 1] === undefined ? "--model without an id" : `a --model id of ${args[i + 1].length} characters that is not a model name`);
  }
  if (prints !== 1) refuse(prints === 0 ? "a list without -p" : "-p given more than once");
}

/** A terminal colour sequence, which commander may put around its line. */
const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * The shut-in flag a CLI that exited refusing it named, or null: its stderr,
 * colour taken out, is commander's line about it, then at most its
 * "(Did you mean …?)" line, and nothing else, and it wrote nothing to stdout.
 * A line of the prompt echoed into stderr is not that.
 */
function tooOldFlag(stdout, stderr) {
  if (stdout.trim() !== "") return null;
  const lines = stderr.replace(ANSI_COLOUR, "").trim().split(/\r?\n/);
  if (lines.length > 2 || (lines.length === 2 && !/^\(Did you mean .*\?\)$/.test(lines[1].trim()))) return null;
  const flag = /^error: unknown option '([^']+)'$/.exec(lines[0])?.[1];
  return flag && SHUT_IN_ARGS.includes(flag) ? flag : null;
}

/** How long a CLI that ignores the kill at the timeout gets before SIGKILL. */
export const KILL_GRACE_MS = 5_000;

/** The longest timeout a timer takes; above it Node and Bun fire at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Each live CLI, with the function that removes its folder. While any runs,
 * this process listens for the signals that would end it without its 'exit'
 * event; if it ends while one runs — an exit, or a Ctrl-C or SIGTERM — each is
 * killed outright and each folder removed.
 */
const live = new Map();

/** How many CLIs are running: their children, and their folders not yet removed. */
export function liveSpawns() {
  return live.size;
}

/**
 * The signals that end a recipe without its 'exit' event, and so end its live
 * CLIs too. Not SIGHUP: a recipe started under nohup ignores it, and a
 * listener would undo that; a terminal's hangup reaches the
 * CLI itself, in the same session. A recipe that inherited an ignored SIGINT
 * or SIGTERM (a background job of a script) is ended by it at any time once a
 * spawn has run, the startup check's included: removing the listener puts
 * back the default, not the ignore, and neither Bun nor Node says whether a
 * signal was ignored.
 */
const END_SIGNALS = ["SIGINT", "SIGTERM"];
let exitHooked = false;

/**
 * A process ended by a signal runs no 'exit' listener, so the signal ends the
 * live CLIs, then is raised again with this listener gone, for the process to
 * end as it would have; a recipe's own listener, if it has one, decides
 * instead.
 */
function onEndSignal(signal) {
  endLive();
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function listen() {
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", endLive);
  }
  for (const s of END_SIGNALS) process.on(s, onEndSignal);
}

function unlisten() {
  for (const s of END_SIGNALS) process.off(s, onEndSignal);
}

/** Kill each live child outright, remove each folder, and stop listening for signals. */
function endLive() {
  for (const [child, removeCwd] of live) {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    removeCwd();
  }
  if (live.size > 0) unlisten();
  live.clear();
}

/** A new empty working folder for a spawn, or a safe error naming TMPDIR. */
function makeWorkFolder() {
  try {
    return mkdtempSync(join(tmpdir(), "claude-cli-"));
  } catch (err) {
    const e = new Error(`Claude CLI: could not make its working folder under ${tmpdir()} (${err.code ?? "error"}) — check TMPDIR`);
    e.safeToLog = true;
    throw e;
  }
}

/**
 * Throw what every spawn of this run would: a CLAUDE_CLI_ENV that is not a
 * list of names, or a temporary directory that cannot take a working folder.
 * atomize-text.mjs's assertProviderReady calls it, which a recipe calls once
 * at startup: one that keeps a text whole when its call fails would otherwise
 * do that for every text of the run.
 */
export function checkClaudeCliReady() {
  buildCleanEnv();
  rmSync(makeWorkFolder(), { recursive: true, force: true });
}

/**
 * The executable to spawn: CLAUDE_CLI_PATH, or `claude` on PATH. A path with a
 * separator in it is resolved here, from the recipe's working folder, since
 * the CLI runs in a temporary one.
 */
function claudeExecutable() {
  const path = process.env.CLAUDE_CLI_PATH;
  return path && /[\\/]/.test(path) ? resolvePath(path) : path || "claude";
}

/**
 * Run the CLI with this argv, shut in: the environment buildCleanEnv() makes
 * and a new empty working folder. The folder is removed when the child closes
 * or fails to start. At the timeout the child is killed, and killed outright
 * KILL_GRACE_MS later if it still runs, and the promise rejects; its folder
 * goes when it closes, or when this process ends. Resolves with the exit code
 * (null when a signal ended it), the signal, and both streams.
 */
function runShutIn(argv, timeoutMs, stdinData) {
  return new Promise((resolve, reject) => {
    let env;
    let cwd;
    try {
      env = buildCleanEnv();
      // An empty folder of its own, so the agent's working folder holds nothing
      // (the recipe's holds .env.local). `--setting-sources ""` leaves out the
      // settings files and CLAUDE.md of the folders above it, measured with
      // ones planted there; `--restricted` keeps a file read inside it.
      cwd = makeWorkFolder();
    } catch (err) {
      reject(err);
      return;
    }
    let removed = false;
    const removeCwd = () => {
      if (removed) return;
      removed = true;
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        // Windows will not remove a folder a process still runs in; it stays
        // in the temporary directory.
      }
    };
    // No shell (SMD-1251): argv is an array and the prompt travels on stdin,
    // so nothing here is interpreted. A shell would read metacharacters in
    // CLAUDE_CLI_PATH. The cost: it must be a bare executable path (no ~, no
    // $VAR, no flags), and on Windows the native claude.exe — the bare name is
    // not found through an npm .cmd shim (ENOENT) and a .cmd/.bat the path
    // names is refused (EINVAL, thrown synchronously by spawn()).
    let child;
    try {
      child = spawn(claudeExecutable(), argv, {
        stdio: [stdinData ? "pipe" : "ignore", "pipe", "pipe"],
        env,
        cwd,
      });
    } catch (err) {
      removeCwd();
      reject(describeSpawnError(err));
      return;
    }
    if (live.size === 0) listen();
    live.set(child, removeCwd);

    let stdout = "";
    let stderr = "";
    let killed = false;
    let hardKill = null;

    // Decoded as UTF-8 across chunks: a character split between two would
    // otherwise become U+FFFD in the atoms.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });

    if (stdinData && child.stdin) {
      // A spawn that fails (ENOENT) leaves stdin with no handle, and a CLI that
      // exits before draining a long prompt closes it (EPIPE); either way the
      // write emits 'error' on stdin, which with no listener is an uncaught
      // exception. The child's own 'error'/'close' below report the cause.
      child.stdin.on("error", () => {});
      child.stdin.write(stdinData);
      child.stdin.end();
    }

    const timer = setTimeout(() => {
      killed = true;
      child.kill();
      hardKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, KILL_GRACE_MS);
      const e = new Error(`Claude CLI timed out after ${timeoutMs / 1000}s`);
      e.code = "CLAUDE_CLI_TIMEOUT";
      reject(e);
    }, timeoutMs);

    const done = () => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      if (live.delete(child) && live.size === 0) unlisten();
      removeCwd();
    };

    child.on("error", (err) => {
      done();
      reject(describeSpawnError(err));
    });

    child.on("close", (code, signal) => {
      done();
      if (!killed) resolve({ code, signal, stdout, stderr });
    });
  });
}

/** A safe error for a caller's call that is not (args, timeoutMs, stdin). */
function checkCall(timeoutMs, stdinData) {
  if (!(typeof timeoutMs === "number" && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS) || (stdinData !== null && typeof stdinData !== "string")) {
    const e = new Error(`spawnClaudeCli(args, timeoutMs, stdin) takes a timeout in milliseconds, up to ${MAX_TIMEOUT_MS}, and the prompt as a string or null; it takes no environment since SMD-5449`);
    e.safeToLog = true;
    throw e;
  }
}

/**
 * Spawn the Claude CLI as `claude -p`, shut in: the caller's arguments (`-p`,
 * `--model <id>`) then SHUT_IN_ARGS, run by runShutIn. It takes no
 * environment: a caller of the form it had before SMD-5449, (args, env,
 * timeoutMs, stdin), is refused.
 *
 * @param {string[]} args - the CLI's arguments, without the executable
 * @param {number} timeoutMs - timeout in ms (default 180s)
 * @param {string} [stdinData] - optional data to pipe to stdin
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export async function spawnClaudeCli(args, timeoutMs = 180_000, stdinData = null) {
  checkCall(timeoutMs, stdinData);
  checkArgs(args);
  const { code, signal, stdout, stderr } = await runShutIn([...args, ...SHUT_IN_ARGS], timeoutMs, stdinData);
  if (code === 0) return { stdout, stderr };
  if (code === null) {
    // Ended by a signal, not by its own exit: the recipe's end, or another
    // process's kill. Nothing of the CLI's output is in the message.
    const e = new Error(`Claude CLI was stopped by ${signal ?? "a signal"} before it answered`);
    e.safeToLog = true;
    throw e;
  }
  // Don't leak stdout/stderr into the error message by default — the Claude
  // CLI often echoes the input prompt, which here is arbitrary memory or email
  // text. Set ATOMIZE_DEBUG=1 to include the raw snippets when actively
  // debugging.
  const debug = process.env.ATOMIZE_DEBUG === "1";
  const detail = debug
    ? `\nStderr: ${stderr.substring(0, 500)}\nStdout: ${stdout.substring(0, 200)}`
    : ` (stderr ${stderr.length}B, stdout ${stdout.length}B — set ATOMIZE_DEBUG=1 to see)`;
  // A too-old CLI's message is built from our own flag and the exit code, so
  // it is safe to log; the snippets follow it only when asked for.
  const old = tooOldFlag(stdout, stderr);
  const e = old
    ? new Error(`Claude CLI exited with code ${code}: it does not know ${old}, one of the flags that shut it in (${SHUT_IN_ARGS.filter((a) => a.startsWith("--")).join(" ")}) — update it (\`claude update\`); measured on 2.1.349${debug ? detail : ""}`)
    : new Error(`Claude CLI exited with code ${code}.${detail}`);
  // The operator asked for the snippets; a caller that slices errors to keep
  // email text out of its log must not cut them off again.
  e.safeToLog = Boolean(old) || debug;
  throw e;
}

/**
 * `claude auth status` as the calls see it: the settings files left out and
 * reads restricted, given before the subcommand, which refuses them after it.
 * Measured on 2.1.349: plain, a settings file's apiKeyHelper counts as a
 * sign-in (exit 0) the calls never see; with these, it does not (exit 1),
 * while a key in the environment still does (exit 0).
 */
export const AUTH_STATUS_ARGS = Object.freeze(["--setting-sources", "", "--restricted", "auth", "status"]);

/** How long the sign-in check waits for `claude auth status`. */
export const SIGN_IN_TIMEOUT_MS = 10_000;

/**
 * Throw unless the CLI, shut in as spawnClaudeCli runs it, is signed in:
 * AUTH_STATUS_ARGS in the same environment and an empty folder, which exits 1
 * when it finds no sign-in (measured on 2.1.349) and makes no model call. A
 * CLI that signed in through ANTHROPIC_API_KEY, a settings file or a
 * gateway's variables is not, unless CLAUDE_CLI_ENV names the variables;
 * without this a recipe would fail every call. A CLI too old for one of
 * AUTH_STATUS_ARGS is told to update, as a call would be.
 */
export async function checkClaudeCliSignedIn(timeoutMs = SIGN_IN_TIMEOUT_MS) {
  let code;
  let stdout;
  let stderr;
  try {
    ({ code, stdout, stderr } = await runShutIn([...AUTH_STATUS_ARGS], timeoutMs, null));
  } catch (err) {
    if (err.code !== "CLAUDE_CLI_TIMEOUT") throw err;
    const e = new Error(`the claude-cli sign-in check: \`claude auth status\` did not answer in ${timeoutMs / 1000}s — run it yourself to see why`);
    e.safeToLog = true;
    throw e;
  }
  if (code === 0) return;
  const old = code === null ? null : tooOldFlag(stdout, stderr);
  if (old) {
    const e = new Error(`the claude CLI does not know ${old}, which the sign-in check passes to \`claude auth status\` as the calls get it — update it (\`claude update\`); measured on 2.1.349`);
    e.safeToLog = true;
    throw e;
  }
  const e = new Error(
    `the claude CLI is not signed in on its own (\`claude auth status\` exited ${code ?? "on a signal"} with the environment and settings it runs with): ` +
    "it gets none of your settings files or keys (SMD-5449). Sign it in with `claude auth login`, or name the variables it signs in with in CLAUDE_CLI_ENV",
  );
  e.safeToLog = true;
  throw e;
}
