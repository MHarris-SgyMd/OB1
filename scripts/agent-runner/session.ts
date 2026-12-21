/**
 * session.ts — starts one runner session and watches it to its end (SMD-4088; docs/agent-runner.md, decision 3 and
 * layer 5). Before it starts the session it checks the pinned Claude Code against its recorded checksum, writes the
 * session's settings into the run's record and reads them back, and checks that Claude Code's config directory holds
 * no settings file or folder Claude Code was measured to load, and a CLAUDE.md that imports no file (configDirProblem).
 * It starts the binary in a process group of its own, with the environment and command line profile.ts builds and the
 * prompt on stdin, and reads the stream as it comes:
 *
 *   - the init event must show the pinned version, dontAsk, the key helper as the key's source (a settings file that
 *     fails validation can be ignored without a word, so this is how a profile that didn't load shows), exactly the
 *     role's tools, no MCP server, the model, and the root as the working directory; else the session is ended;
 *   - a turn or a result before any init event ends it the same way. Since 2.1.329 Claude Code refuses to start on
 *     sandbox settings that fail validation, with one error result and no init: a session that never ran, not one
 *     that ended with its result (SMD-4489);
 *   - each tool result must answer a call the guard logged, else the session is ended: the backstop for a call the
 *     guard never saw;
 *   - the one exception is an Edit Claude Code refused before its hooks ran, of a file the guard would let the
 *     worker read: up to MAX_REFUSED a session are tolerated, and the next ends it (refusedBeforeHooks; SMD-5017);
 *   - at its time limit the session is ended: its process group and every process it started, the sandboxed ones
 *     included.
 *
 * It returns what the stream said, for the run's record: the init and the result (cost, turns, denials), the session's
 * final message as its report, each tool call and result, and why the session ended.
 */

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeSync } from "node:fs";
import { REAL_FS, TOOLS, appendLog, decide, isObject, shownText, type Fs, type Role } from "./guard.ts";
import { guardLog, pathsProblem, sessionArgs, sessionEnv, settingsFile, type SessionLimits, type SessionPaths } from "./profile.ts";

/** The pinned Claude Code: the runner's copy, its recorded checksum, and the version its init event must show. */
export type Pinned = { path: string; sha256: string; version: string };

export type SessionSpec = {
  role: Role;
  paths: SessionPaths;
  limits: SessionLimits;
  pinned: Pinned;
  /** The session's first message, on stdin. */
  prompt: string;
  /** The settings text to write and start with: profile.ts's template for the role (settingsText), or a probe's variant. */
  settings: string;
  timeLimitMs: number;
  user: string;
  uid: number;
  /** The probes' stand-in for the Messages API; a real run has none. */
  baseUrl?: string;
  /** A session to resume (the worker, with the review's findings). */
  resume?: string;
};

export type InitSummary = { version: unknown; permissionMode: unknown; apiKeySource: unknown; tools: unknown; mcpServers: unknown; model: unknown; cwd: unknown; sessionId: unknown; skills: unknown; slashCommands: unknown; agents: unknown };
/** The result event's fields the run reads, as they came. `apiErrorStatus` is the HTTP status of the API error that ended the session, when one did (SMD-4490). */
export type ResultSummary = { subtype: unknown; isError: unknown; numTurns: unknown; totalCostUsd: unknown; permissionDenials: unknown; terminalReason: unknown; apiErrorStatus: unknown };
export type ToolCall = { id: string; name: string; input: unknown };
export type ToolResult = { id: string; isError: boolean; text: string };
/** Why a session ended: its result, its process exiting without one, a failed init check (or a turn or a result before any init), a tool result the guard never logged, its time limit, or a refusal before it started. */
export type Ended = "result" | "exit" | "init" | "unlogged-call" | "time" | "refused";

export type SessionOutcome = {
  ended: Ended;
  why: string;
  init: InitSummary | null;
  result: ResultSummary | null;
  /** The session's final message (Claude Code's result event `result`): the worker's or the review's report, as the gate and the orchestrator read it. Empty if the session ended without one. */
  report: string;
  exitCode: number | null;
  signal: string | null;
  calls: ToolCall[];
  results: ToolResult[];
  /**
   * The Edits Claude Code refused before its hooks ran that the session tolerated, at most MAX_REFUSED
   * (refusedBeforeHooks): the guard never logged them, and nothing ran.
   */
  refused: ToolCall[];
  stderr: string;
};

/** What the launcher takes from its process, so the self-check can stand in for it. */
export type SessionDeps = {
  spawn: (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
  sha256: (path: string) => Promise<string>;
  /** The processes a pid started, to the leaves, so a session's sandboxed commands end with it. */
  descendants: (pid: number) => number[];
  kill: (pid: number, signal: NodeJS.Signals) => void;
  graceMs: number;
};

/**
 * Makes the session's node directory (profile.ts `nodeDir`, SMD-4973): a directory holding `node`, a link to `bun`,
 * and nothing else. One already there is taken only as exactly that. The reason it can't be, or null.
 */
export function ensureNodeDir(dir: string, bun: string): string | null {
  const link = `${dir}/node`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory()) return `the node directory ${shownText(dir)} isn't a directory`;
    if ((st.mode & 0o022) !== 0 || st.uid !== process.getuid?.()) return `the node directory ${shownText(dir)} must be the runner's own, writable by no one else`;
    if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(bun, link);
    const names = readdirSync(dir);
    if (names.length !== 1 || names[0] !== "node" || !lstatSync(link).isSymbolicLink() || readlinkSync(link) !== bun) return `the node directory ${shownText(dir)} must hold one entry, node, a link to ${shownText(bun)}`;
    return null;
  } catch (e) {
    return `the node directory ${shownText(dir)} can't be made (${shownText((e as Error)?.message ?? e)})`;
  }
}

/** A file's sha256, read as a stream: the pinned binary is some hundreds of megabytes. */
export async function fileSha256(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

/**
 * Every process under `pid`: the tree as it stands, read before anything is signalled. From `ps` (macOS, where the
 * runner runs), else from Linux's /proc (a slim container without `ps`, where the self-check may run), else none: the
 * process group is still signalled.
 */
export function psDescendants(pid: number): number[] {
  try {
    const r = Bun.spawnSync(["/bin/ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
    if (r.exitCode === 0) return descendantsOf(pid, r.stdout.toString());
  } catch {
    // no ps here
  }
  try {
    const rows: string[] = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        rows.push(`${d} ${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]}`);
      } catch {
        // gone meanwhile
      }
    }
    return descendantsOf(pid, rows.join("\n"));
  } catch {
    return [];
  }
}

/** The descendants of `pid` in `ps -o pid=,ppid=` output. */
export function descendantsOf(pid: number, psOutput: string): number[] {
  const kids = new Map<number, number[]>();
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) kids.set(Number(m[2]), [...(kids.get(Number(m[2])) ?? []), Number(m[1])]);
  }
  const out: number[] = [];
  const stack = [pid];
  while (stack.length > 0) {
    for (const c of kids.get(stack.pop() as number) ?? []) {
      if (!out.includes(c) && c !== pid) {
        out.push(c);
        stack.push(c);
      }
    }
  }
  return out;
}

export const REAL_DEPS: SessionDeps = {
  spawn: (cmd, args, opts) => nodeSpawn(cmd, args, opts),
  sha256: fileSha256,
  descendants: psDescendants,
  kill: (pid, signal) => process.kill(pid, signal),
  graceMs: 3_000,
};

/** The reason an init event isn't the session the runner started, or null (layer 5). */
export function initProblem(ev: Record<string, unknown>, role: Role, pinned: Pinned, limits: SessionLimits, root: string): string | null {
  const show = (v: unknown) => shownText(JSON.stringify(v) ?? String(v), 120);
  if (ev.claude_code_version !== pinned.version) return `Claude Code ${show(ev.claude_code_version)}, not the pinned ${pinned.version}`;
  if (ev.permissionMode !== "dontAsk") return `permission mode ${show(ev.permissionMode)}, not dontAsk`;
  if (ev.apiKeySource !== "apiKeyHelper") return `the key's source is ${show(ev.apiKeySource)}, not apiKeyHelper: the settings didn't load (a settings file that fails validation is ignored without a word)`;
  const want = [...TOOLS[role]].sort();
  const tools = Array.isArray(ev.tools) && ev.tools.every((t) => typeof t === "string") ? [...(ev.tools as string[])].sort() : null;
  if (tools === null || tools.length !== want.length || tools.some((t, i) => t !== want[i])) return `tools ${show(ev.tools)}, not exactly the ${role}'s (${want.join(", ")})`;
  if (!Array.isArray(ev.mcp_servers) || ev.mcp_servers.length !== 0) return `MCP servers ${show(ev.mcp_servers)}, where the profile has none`;
  if (ev.model !== limits.model) return `model ${show(ev.model)}, not ${limits.model}`;
  if (ev.cwd !== root) return `working directory ${show(ev.cwd)}, not the session's root`;
  return null;
}

/** The tool-call ids a guard log names. An unreadable log names none, so every result ends the session. */
export function loggedIds(path: string): Set<string> {
  const ids = new Set<string>();
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return ids;
  }
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line) as { id?: unknown };
      if (typeof entry.id === "string") ids.add(entry.id);
    } catch {
      // a partial last line: the next read sees it whole
    }
  }
  return ids;
}

/**
 * Claude Code's refusals of an Edit's input (SMD-5017): the text after REFUSAL_OPENING. Of the calls the probes tried
 * on the pinned 2.1.329 (2026-12-09), only an Edit's input was checked before the PreToolUse hooks: an Edit whose
 * old_string isn't in the file, or is in it twice, or whose file isn't there, was refused before the guard was asked.
 * A Read of a missing file reached the guard, and a Write or an Edit over a file never read went through it. Those
 * three texts are measured; the other three are from Claude Code 2.1.340's binary, unmeasured on the pin. Listing one
 * that comes after the hooks costs nothing: that result is logged, so never judged. Nothing runs for a refused call, so
 * the guard is never asked and never logs it, and its result comes back all the same.
 */
export const EDIT_REFUSALS: readonly RegExp[] = [/^String to replace not found in file\./, /^Found \d+ matches of the string to replace, but replace_all is false\./, /^File has not been read yet\./, /^File has been modified since read/, /^File does not exist\./, /^No changes to make: old_string and new_string are exactly the same\./];
/**
 * How Claude Code opens those refusals; a hook's block reads `PreToolUse:<tool> hook error`. It opens other errors
 * too (a call that ran and threw), hence EDIT_REFUSALS.
 */
export const REFUSAL_OPENING = "<tool_use_error>";
/**
 * The most refusals a session may have tolerated; the next ends it as an unlogged call. A refusal is asked about after
 * Claude Code made it (guardPasses), so a worker that changes a link in its root between the two could have one of a
 * path outside tolerated, and learn from its words that a file there doesn't exist, that a string isn't in it, or how
 * many times it is: at most this many such answers a session, each a race won, and twice that for a resumed run. A
 * "yes" (the file exists, the string is there once) already costs the worker nothing: that Edit reaches the guard,
 * which denies and logs it, and the session goes on (SMD-5019). So this bounds a channel; it closes none. Chosen with
 * the maintainer, 2026-12-09: the two runs that ended on a refusal had made about 75 calls each, so at that rate a
 * 200-call session has a ninth about once in 600 (binomial), where a cap of 3 ended one at a fourth about once in 4.
 */
export const MAX_REFUSED = 8;

/**
 * Whether a result the guard never logged is Claude Code's refusal, before its hooks ran, of an Edit of a file the
 * guard would let the worker read (SMD-5017). All of these hold:
 *   - the stream showed exactly one call with the result's id, not yet tolerated, and it is an Edit (the watcher
 *     gives `call` only then, and none once the session is ending);
 *   - the result is an error whose text opens with REFUSAL_OPENING and then one of EDIT_REFUSALS;
 *   - the call passes (`passes`, guardPasses in a session).
 * The last is what keeps a refusal harmless. Claude Code's check runs before the guard and the permission rules, on
 * any path, so it answers for a file outside the session's reach too: tolerated, such a refusal would tell freely
 * whether the maintainer's files exist. Any other unlogged result ends the session.
 */
export function refusedBeforeHooks(call: ToolCall | undefined, result: ToolResult, passes: (call: ToolCall) => boolean): boolean {
  if (call === undefined || call.name !== "Edit" || !result.isError || !result.text.startsWith(REFUSAL_OPENING)) return false;
  const said = result.text.slice(REFUSAL_OPENING.length);
  return EDIT_REFUSALS.some((r) => r.test(said)) && passes(call);
}

/**
 * Whether a call Claude Code refused is of a file the session's guard would let the worker read, asked after the
 * refusal. A refusal's words say only what a Read of the file would show, so a file the guard refuses to have written
 * (a protected name, `package.json`, `.git/`) but lets be read is no harm: its mistyped Edit goes on as a correct one
 * would, denied by the guard and logged. It passes when both hold:
 *   - its file_path, as written, is absolute, plain (no `.` or `..` part, no doubled `/`) and inside the root, and no
 *     part of it inside the root is a link now (`lstat`, part by part, to the first that isn't there). A path outside
 *     the root fails without touching any file (a path under an automounted directory, `/net`, could block the
 *     watcher), and any error but "not there" fails it;
 *   - guard.ts `decide`, as the hook asks it of a Read of the same file_path, with the session's role, root and temp
 *     directory, passes it. It writes no log, and resolves no link: the walk found none, so the path as written is its
 *     real path. The working directory given is the root; it only gates whether the call is within reach, since these
 *     tools take absolute paths alone.
 * Any error fails the call. The files may have changed since Claude Code's check: a link swapped back in between is
 * what MAX_REFUSED bounds.
 */
export function guardPasses(call: ToolCall, role: Role, paths: Pick<SessionPaths, "root" | "tmp" | "record">, fs: Fs = REAL_FS): boolean {
  try {
    const input = isObject(call.input) ? call.input : null;
    const path = input !== null && typeof input.file_path === "string" ? input.file_path : null;
    if (path === null || !path.startsWith(`${paths.root}/`)) return false;
    const parts = path.slice(paths.root.length + 1).split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
    // The root itself is the session's clone, a directory and no link (`lstat` reads a link as no directory): were it a
    // link, every path under it would follow.
    const rootStat: unknown = fs.lstat(paths.root);
    if (!isObject(rootStat) || typeof rootStat.isDirectory !== "function" || !rootStat.isDirectory()) return false;
    let at = paths.root;
    for (const part of parts) {
      at = `${at}/${part}`;
      let st: unknown;
      try {
        st = fs.lstat(at);
      } catch (e) {
        if ((e as { code?: unknown }).code === "ENOENT") break; // not there: no part below it is either
        return false;
      }
      if (!isObject(st) || typeof st.isSymbolicLink !== "function" || st.isSymbolicLink()) return false;
    }
    const asWritten: Fs = { ...fs, realpath: (p) => p };
    return !decide({ hook_event_name: "PreToolUse", tool_use_id: call.id, tool_name: "Read", tool_input: { file_path: path }, cwd: paths.root }, { role, root: paths.root, tmp: paths.tmp, log: guardLog(paths.record, role) }, asWritten).deny;
  } catch {
    return false;
  }
}

/** A tool result's content as text, cut at 20,000 characters for the record. */
export function resultText(content: unknown): string {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((b) => (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("\n")
      : "";
  return text.length > 20_000 ? `${text.slice(0, 20_000)}…` : text;
}

/** Writes a file whole, never through a link. A new file takes `mode` (owner-only unless a caller asks otherwise, under the umask); an existing one keeps its own. */
export function writeNoFollow(path: string, text: string, mode = 0o600): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, mode);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * What sits at a marker's path, its link not followed: nothing, a plain file, or something else (a link, a directory,
 * or a path that can't be checked at all). The runner writes its markers as plain files alone, so "other" is a marker
 * someone else put there, which a caller refuses (SMD-4773). Never a throw, as existsSync never was.
 */
export function markerAt(path: string): "none" | "file" | "other" {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st === undefined ? "none" : st.isFile() ? "file" : "other";
  } catch {
    return "other";
  }
}

/** Reads a file whole, never through a link. */
export function readNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * What the runner's config directory must not hold, since only the profile and the base commit's CLAUDE.md configure
 * a session: Claude Code's settings files, and the folders it loads from its config directory whatever the profile
 * says (measured on 2.1.329, SMD-5562): each file in `rules/` reaches the model as memory, and `skills/`, `agents/` and
 * `commands/` are listed in the session's init. The runner writes none of them.
 */
export const CONFIG_REFUSED = ["settings.json", "settings.local.json", "rules", "skills", "agents", "commands"];

/**
 * The first file a CLAUDE.md may import, or null. Claude Code reads a CLAUDE.md's `@path` imports and sends each file to
 * the model before it runs, from anywhere: an absolute path, `~/`, `../` and an import's own imports alike,
 * `permissions.blockReadsOutsideWorkingDirectories` or not (measured on 2.1.329, SMD-5562). Its pattern,
 * `(?:^|\s)@((?:[^\s\\]|\\ )+)`, runs on each piece of Markdown text, so an `@` that opens emphasis, a link's text, a
 * quote or the text after an HTML comment counts as opening a line. This takes any `@` before a character that isn't
 * white space unless an ASCII letter or digit stands just before it (an address), a code span or block included: more than
 * Claude Code reads, never less.
 */
export function claudeMdImport(text: string): string | null {
  return claudeMdImportAt(text)?.path ?? null;
}

/** The same, with the index of its `@` in the text: check-consistency's check 67 names the line. */
export function claudeMdImportAt(text: string): { path: string; at: number } | null {
  const m = /(?<![A-Za-z0-9])@(\S+)/.exec(text);
  return m ? { path: m[1] as string, at: m.index } : null;
}

/** Why the config directory can't start a session, or null: an entry it must not hold, or a CLAUDE.md that imports a file or can't be read as a plain file. */
export function configDirProblem(configDir: string): string | null {
  // lstat, so a link there counts, dangling or not.
  const stray = CONFIG_REFUSED.find((f) => lstatSync(`${configDir}/${f}`, { throwIfNoEntry: false }) !== undefined);
  if (stray) return `the config directory holds ${stray}, which would configure the session beside its profile`;
  const claude = `${configDir}/CLAUDE.md`;
  let text: string;
  let fd: number | null = null;
  try {
    // Opened without following a link and without waiting (a FIFO's open would wait for a writer), then a regular
    // file alone is read: what was opened is what is checked, so nothing swapped in after a check is read.
    fd = openSync(claude, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "the config directory's CLAUDE.md can't be read as a plain file (it isn't a regular file)";
    text = readFileSync(fd, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return `the config directory's CLAUDE.md can't be read as a plain file (${shownText((e as Error)?.message ?? e)})`;
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const imported = claudeMdImport(text);
  return imported === null ? null : `the config directory's CLAUDE.md imports @${shownText(imported, 80)}: Claude Code would read that file and send it to the model, from outside the clone too, whatever the profile says`;
}

/** What a result that came before any init says of itself: its subtype, its startup failure reason and its first error, each as untrusted text. */
function startupWhy(ev: Record<string, unknown>): string {
  const reason = typeof ev.startup_failure_reason === "string" ? `, ${shownText(ev.startup_failure_reason, 80)}` : "";
  const first = Array.isArray(ev.errors) ? ev.errors.find((e) => typeof e === "string") : undefined;
  return `its result ${shownText(String(ev.subtype), 80)}${reason}${first === undefined ? "" : `: ${shownText(first, 300)}`}`;
}

/** Starts the session, watches its stream, and returns how it went. It never throws for the session's sake: a refusal or failure is an outcome. */
export async function runSession(spec: SessionSpec, deps: SessionDeps = REAL_DEPS): Promise<SessionOutcome> {
  const outcome: SessionOutcome = { ended: "refused", why: "", init: null, result: null, report: "", exitCode: null, signal: null, calls: [], results: [], refused: [], stderr: "" };
  const refuse = (why: string): SessionOutcome => ({ ...outcome, ended: "refused", why });
  const problem = pathsProblem(spec.paths, spec.uid);
  if (problem) return refuse(problem);
  const sha = await deps.sha256(spec.pinned.path).catch(() => null);
  if (sha !== spec.pinned.sha256) return refuse(`the binary at ${spec.pinned.path} ${sha === null ? "can't be read" : `has checksum ${sha}`}, not the pinned ${spec.pinned.sha256}`);
  const nodeProblem = ensureNodeDir(spec.paths.nodeDir, spec.paths.bun);
  if (nodeProblem) return refuse(nodeProblem);
  const file = settingsFile(spec.paths.record, spec.role);
  try {
    writeNoFollow(file, spec.settings);
    if (readNoFollow(file) !== spec.settings) return refuse("the settings file read back isn't what the runner wrote");
  } catch (e) {
    return refuse(`the settings file can't be written and read back (${shownText((e as Error)?.message ?? e)})`);
  }
  const configProblem = configDirProblem(spec.paths.configDir);
  if (configProblem) return refuse(configProblem);

  const streamFile = `${spec.paths.record}/stream-${spec.role}.jsonl`;
  const log = guardLog(spec.paths.record, spec.role);
  let child: ChildProcess;
  try {
    child = deps.spawn(spec.pinned.path, sessionArgs(spec.role, spec.paths, spec.limits, spec.resume), {
      cwd: spec.paths.root,
      env: sessionEnv(spec.paths, spec.user, spec.baseUrl),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    return refuse(`Claude Code didn't start (${shownText((e as Error)?.message ?? e)})`);
  }
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", () => resolve({ code: null, signal: null }));
  });
  let ending: Promise<void> | null = null;
  const end = (kind: Ended, why: string): Promise<void> => {
    if (ending) return ending;
    outcome.ended = kind;
    outcome.why = why;
    ending = (async () => {
      const pid = child.pid;
      if (pid === undefined) return;
      let tree: number[] = [];
      try {
        tree = deps.descendants(pid);
      } catch {
        // the group is still signalled
      }
      const signal = (sig: NodeJS.Signals) => {
        for (const p of [-pid, ...tree]) {
          try {
            deps.kill(p, sig);
          } catch {
            // already gone
          }
        }
      };
      signal("SIGTERM");
      await Promise.race([exited, Bun.sleep(deps.graceMs)]);
      signal("SIGKILL");
    })();
    return ending;
  };
  const timer = setTimeout(() => void end("time", `its time limit of ${spec.timeLimitMs} ms ran out`), spec.timeLimitMs);
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    if (stderr.length < 20_000) stderr += d.toString();
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(spec.prompt);

  let buffered = "";
  const take = async (line: string): Promise<void> => {
    if (line.trim() === "") return;
    try {
      appendLog(streamFile, `${line}\n`);
    } catch {
      // the record is the runner's own; a failed append doesn't stop the watch
    }
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(ev)) return;
    if (ev.type === "system" && ev.subtype === "init") {
      outcome.init = { version: ev.claude_code_version, permissionMode: ev.permissionMode, apiKeySource: ev.apiKeySource, tools: ev.tools, mcpServers: ev.mcp_servers, model: ev.model, cwd: ev.cwd, sessionId: ev.session_id, skills: ev.skills, slashCommands: ev.slash_commands, agents: ev.agents };
      const p = initProblem(ev, spec.role, spec.pinned, spec.limits, spec.paths.root);
      if (p) await end("init", p);
      return;
    }
    const message = isObject(ev.message) ? ev.message : null;
    const blocks = message && Array.isArray(message.content) ? message.content.filter(isObject) : [];
    if ((ev.type === "assistant" || ev.type === "user") && outcome.init === null) {
      await end("init", "a turn came before the init event");
      return;
    }
    if (ev.type === "assistant") {
      for (const b of blocks) if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") outcome.calls.push({ id: b.id, name: b.name, input: b.input });
    } else if (ev.type === "user") {
      for (const b of blocks) {
        if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const result: ToolResult = { id: b.tool_use_id, isError: b.is_error === true, text: resultText(b.content) };
        outcome.results.push(result);
        if (loggedIds(log).has(result.id)) continue;
        // One call with the result's id, or none: an id the stream showed twice names no one tool.
        const named = outcome.calls.filter((c) => c.id === result.id);
        // Once the session is ending, nothing more is tolerated or counted; a second result for a call already
        // tolerated is no refusal.
        const call = ending === null && named.length === 1 && !outcome.refused.some((c) => c.id === result.id) ? named[0] : undefined;
        // A refusal past MAX_REFUSED ends the session, as any other unlogged result does.
        if (refusedBeforeHooks(call, result, (c) => guardPasses(c, spec.role, spec.paths))) {
          if (outcome.refused.length >= MAX_REFUSED) await end("unlogged-call", `a result came for call ${shownText(b.tool_use_id, 80)}, which the guard never logged: Claude Code refused it before its hooks ran, past the ${MAX_REFUSED} such refusals a session may have`);
          else outcome.refused.push(call as ToolCall);
        } else await end("unlogged-call", `a result came for call ${shownText(b.tool_use_id, 80)}, which the guard never logged`);
      }
    } else if (ev.type === "result") {
      outcome.result = { subtype: ev.subtype, isError: ev.is_error, numTurns: ev.num_turns, totalCostUsd: ev.total_cost_usd, permissionDenials: ev.permission_denials, terminalReason: ev.terminal_reason, apiErrorStatus: ev.api_error_status };
      // A result with no init before it is Claude Code refusing to start (since 2.1.329, a profile that fails validation:
      // one error result, no init event). The session never ran, so it did not end with its result, and its text is no report.
      if (outcome.init === null) {
        await end("init", `Claude Code ended before its init event: ${startupWhy(ev)}`);
        return;
      }
      // The result event's `result` is the session's final message text (its report). Kept for the gate and the PR body; other subtypes (a budget or turn error) carry none.
      if (typeof ev.result === "string") outcome.report = ev.result;
    }
  };
  if (child.stdout) {
    for await (const chunk of child.stdout) {
      buffered += (chunk as Buffer).toString();
      let nl = buffered.indexOf("\n");
      while (nl >= 0) {
        await take(buffered.slice(0, nl));
        buffered = buffered.slice(nl + 1);
        nl = buffered.indexOf("\n");
      }
    }
  }
  await take(buffered);
  const { code, signal } = await exited;
  clearTimeout(timer);
  if (ending) await ending;
  outcome.exitCode = code;
  outcome.signal = signal;
  outcome.stderr = stderr;
  try {
    if (stderr) appendLog(`${spec.paths.record}/stderr-${spec.role}.log`, stderr);
  } catch {
    // as above
  }
  if (outcome.ended === "refused" && outcome.why === "") {
    outcome.ended = outcome.result ? "result" : "exit";
    outcome.why = outcome.result ? `its result: ${shownText(String(outcome.result.subtype), 80)}` : `it exited ${code ?? signal} without a result`;
  }
  return outcome;
}
