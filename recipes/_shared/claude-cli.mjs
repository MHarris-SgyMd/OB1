/**
 * claude-cli.mjs — the one Claude CLI spawn the recipes share (SMD-1317).
 *
 * atomize-text.mjs beside it is its caller, for recipes/atomizer and
 * recipes/gmail-smart-pull alike. scripts/check-consistency.ts check 59 fails
 * a second spawn of the CLI under recipes/ in the shapes a copy of this one
 * would carry, so a fix here stays one edit.
 *
 * We run the `claude` CLI as an argv array with NO shell (SMD-1251), pipe the
 * prompt via stdin so it never touches a command line, and strip the
 * environment variables that Claude CLI uses to detect a nested session —
 * otherwise it refuses to run.
 *
 * `claude -p` is an agent, and the text it is handed is untrusted (mail,
 * exported memories). So every spawn runs it shut in (SMD-5449): no tools, no
 * MCP server, none of the user's settings files (their hooks, permissions and
 * CLAUDE.md), no transcript saved, in a new empty folder removed after, and
 * with an environment of its own that holds none of the recipe's keys.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The flags every spawn adds after the caller's, which leave the model no way
 * to act: no built-in tool (`--tools ""`), no MCP server (`--strict-mcp-config`
 * with no `--mcp-config`), no user, project or local settings file, so none of
 * their hooks, permission rules or CLAUDE.md (`--setting-sources ""`), and no
 * transcript of the prompt under ~/.claude/projects (`--no-session-persistence`).
 * Measured on Claude Code 2.1.349 against a stand-in Messages API: with them
 * the request offers no tool, a planted hook and MCP server never start, and
 * a planted CLAUDE.md never reaches the model; with `-p` alone it offers Bash,
 * Read, Write, Edit and Agent.
 */
export const SHUT_IN_ARGS = Object.freeze([
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--no-session-persistence",
]);

/**
 * The variables the child is given (compared in upper case, as Windows names
 * them): what the CLI needs to run, to reach the network through a proxy, and
 * to find its own sign-in (`claude auth login`'s, or the token
 * `claude setup-token` makes) — never a recipe's keys. ANTHROPIC_API_KEY is
 * not among them: it is the `anthropic` provider's key, and with it set the
 * CLI would bill it instead of its own sign-in. CLAUDE_CLI_ENV names more.
 */
export const CHILD_ENV_KEYS = new Set([
  // to run
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "TZ", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // to run on Windows
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  // to reach the network
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // the CLI's own sign-in
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** A name CLAUDE_CLI_ENV may hold. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment variable keys that must be stripped from child processes
 * to prevent Claude CLI from detecting it's inside a Claude Code session.
 * The union of the two lists the recipes kept apart before SMD-1317.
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
 * The child's environment: the CHILD_ENV_KEYS this process has (and any `LC_`
 * locale variable), plus the names CLAUDE_CLI_ENV lists, comma- or
 * space-separated (`CLAUDE_CLI_ENV=ANTHROPIC_API_KEY` for a CLI signed in by
 * that key, or a cloud provider's variables). A session variable in
 * STRIP_KEYS is never passed, whatever CLAUDE_CLI_ENV says. A name in it that
 * is not a variable name is refused, so a typo is not passed over in silence.
 */
export function buildCleanEnv(env = process.env) {
  const named = String(env.CLAUDE_CLI_ENV ?? "").split(/[\s,]+/).filter(Boolean);
  const bad = named.filter((n) => !ENV_NAME.test(n));
  if (bad.length > 0) {
    const e = new Error(`CLAUDE_CLI_ENV names ${bad.map((n) => JSON.stringify(n)).join(", ")}, not a variable name: list names, comma- or space-separated`);
    e.safeToLog = true;
    throw e;
  }
  const extra = new Set(named.map((n) => n.toUpperCase()));
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const up = key.toUpperCase();
    if (CHILD_ENV_KEYS.has(up) || up.startsWith("LC_") || extra.has(up)) childEnv[key] = value;
  }
  for (const key of Object.keys(childEnv)) {
    if (STRIP_KEYS.has(key.toUpperCase())) delete childEnv[key];
  }
  return childEnv;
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
 * The error for a CLI that exited refusing one of SHUT_IN_ARGS, or null. Its
 * stderr then holds only commander's line about our own flag, so the message
 * is safe to log.
 */
function tooOldError(code, stderr) {
  const flag = /^error: unknown option '([^']+)'/m.exec(stderr)?.[1];
  if (!flag || !SHUT_IN_ARGS.includes(flag)) return null;
  const e = new Error(
    `Claude CLI exited with code ${code}: it does not know ${flag}, one of the flags that run it with no tools (${SHUT_IN_ARGS.filter((a) => a.startsWith("--")).join(" ")}) — update it (\`claude update\`); measured on 2.1.349`,
  );
  e.safeToLog = true;
  return e;
}

/**
 * Spawn the Claude CLI — CLAUDE_CLI_PATH, or `claude` on PATH — as a child
 * process, shut in: the caller's arguments then SHUT_IN_ARGS, the environment
 * buildCleanEnv() makes, and a new empty working folder, removed once the
 * child has closed (or failed to start, or been killed at the timeout).
 *
 * @param {string[]} args - the CLI's arguments, without the executable
 * @param {number} timeoutMs - timeout in ms (default 180s)
 * @param {string} [stdinData] - optional data to pipe to stdin
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function spawnClaudeCli(args, timeoutMs = 180_000, stdinData = null) {
  return new Promise((resolve, reject) => {
    let env;
    try {
      env = buildCleanEnv();
    } catch (err) {
      reject(err);
      return;
    }
    // An empty folder of its own: nothing in it to read, and no project
    // settings or CLAUDE.md above it in a temporary directory.
    const cwd = mkdtempSync(join(tmpdir(), "claude-cli-"));
    let removed = false;
    const removeCwd = () => {
      if (removed) return;
      removed = true;
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        // Windows will not remove a folder a process still runs in; the OS's
        // temporary-file cleanup takes it.
      }
    };
    // No shell (SMD-1251): args is an argv array and the prompt travels on
    // stdin, so nothing here is interpreted. A shell would read metacharacters
    // in CLAUDE_CLI_PATH. The cost: it must be a bare executable path (no ~,
    // no $VAR, no flags), and on Windows the native claude.exe — the bare
    // name is not found through an npm .cmd shim (ENOENT) and a .cmd/.bat the
    // path names is refused (EINVAL, thrown synchronously by spawn()).
    let child;
    try {
      child = spawn(process.env.CLAUDE_CLI_PATH || "claude", [...args, ...SHUT_IN_ARGS], {
        stdio: [stdinData ? "pipe" : "ignore", "pipe", "pipe"],
        env,
        cwd,
      });
    } catch (err) {
      removeCwd();
      reject(describeSpawnError(err));
      return;
    }

    let stdout = "";
    let stderr = "";
    let killed = false;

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
      reject(new Error(`Claude CLI timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      removeCwd();
      reject(describeSpawnError(err));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      removeCwd();
      if (killed) return;
      const old = code !== 0 ? tooOldError(code, stderr) : null;
      if (old) {
        reject(old);
      } else if (code !== 0) {
        // Don't leak stdout/stderr into the error message by default — the
        // Claude CLI often echoes the input prompt, which here is arbitrary
        // memory or email text. Set ATOMIZE_DEBUG=1 to include the raw
        // snippets when actively debugging.
        const debug = process.env.ATOMIZE_DEBUG === "1";
        const detail = debug
          ? `\nStderr: ${stderr.substring(0, 500)}\nStdout: ${stdout.substring(0, 200)}`
          : ` (stderr ${stderr.length}B, stdout ${stdout.length}B — set ATOMIZE_DEBUG=1 to see)`;
        const e = new Error(`Claude CLI exited with code ${code}.${detail}`);
        // The operator asked for the snippets; a caller that slices errors to
        // keep email text out of its log must not cut them off again.
        e.safeToLog = debug;
        reject(e);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}
