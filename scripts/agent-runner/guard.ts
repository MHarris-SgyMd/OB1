#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * guard.ts — the runner sessions' PreToolUse hook (SMD-4088; docs/agent-runner.md, "How the profile is enforced",
 * layer 3). Claude Code runs it before every tool call of a runner session, with the call on stdin. It answers "deny"
 * (exit 2, its reason on stderr) or nothing (exit 0, no output), never "allow", so the permission rules still apply
 * after it. It lets through only what it recognises:
 *
 *   - the worker's tools Read, Edit, Write and Bash, and the review's Read, Grep and Glob (TOOLS; the worker has no
 *     Grep or Glob since SMD-5114);
 *   - each tool's inputs as Claude Code 2.1.319 names them, and no other (INPUTS);
 *   - paths inside the session's root (the worker's clone, the review's checkout) or its temp directory, as written
 *     and after resolving every symlink, with nothing outside the two looked up (resolved, SMD-5021), and no Edit or
 *     Write into a refused path (refusedPart);
 *   - for Read, Edit and Write, no path through a symlink inside the root, any part from the root down, wherever it
 *     leads: a link swapped after the check could redirect the call (linkProblem; SMD-5019);
 *   - in Bash, one plain command of a listed shape (shapeVerdict): `cd` into the root or temp directory, a local git
 *     subcommand (GIT_LOCAL; `git bundle create` writing into the temp directory alone), `bun` running a file of the
 *     root, `bun test`, `bun run <script>`, or `bunx tsc`. No shell syntax at all (words), and no
 *     `dangerouslyDisableSandbox`, `allowed_domains` or `run_in_background`.
 *
 * Anything else is refused: an input it can't parse, a tool or an input it doesn't know, an error of its own. Each
 * decision is appended to the run's guard log by tool-call id, in the run's record, where the agent can't write; the
 * runner ends the session at the first tool result whose call the log doesn't show. The session's settings register
 * it with `onFailure: "block"` and a timeout, so a guard that can't start, crashes or hangs blocks the call too. It
 * runs from the runner's install after a `cd` there, with the start flags, so no .env or bunfig.toml loads with it:
 *
 *   cd <install> && exec <bun> --no-env-file --config=/dev/null --no-install <install>/guard.ts --role worker|review \
 *     --root <real path> --tmp <real path> --log <path>        # as profile.ts writes it into each session's settings
 */

import { closeSync, constants, lstatSync, openSync, readlinkSync, realpathSync, statSync, writeSync } from "node:fs";
import { HIDDEN_TEXT } from "./select.ts";

export type Role = "worker" | "review";
/** Where a session may reach: its root and its temp directory, both real paths, and the log the guard appends to. */
export type GuardConfig = { role: Role; root: string; tmp: string; log: string };
/** One decision: the call's id and tool when the call carried them, whether it is denied, and why. */
export type Decision = { id: string | null; tool: string | null; deny: boolean; why: string };
/**
 * The file-system calls the guard makes, so the self-check can stand in for them. `readlink` is optional: `linkWalk`
 * fails closed at a link with no `readlink`.
 */
export type Fs = { realpath: (p: string) => string; lstat: (p: string) => unknown; isDir: (p: string) => boolean; readlink?: (p: string) => string };

export const REAL_FS: Fs = {
  realpath: (p) => realpathSync.native(p),
  lstat: (p) => lstatSync(p),
  readlink: (p) => readlinkSync(p, "utf8"),
  isDir: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
};

/**
 * The flags the runner's commands are started with. Seven refuse a start without them: the dry run, the tick, the live
 * run, the report, the probes, the checks' probe and the guard. Each refusal is made in the command's entry function,
 * after Bun has resolved the file's static imports, so the third flag is what stops a fetch and the refusal only makes
 * a start without it fail aloud. `setup.ts` and `suites.ts --probe` don't check (SMD-5376's second PR). The first two
 * keep Bun from reading a .env and a bunfig.toml where it starts, either of which can load code. The third keeps it
 * from fetching a package it can't find: with no `node_modules` above the importing file Bun asks the registry at
 * import time, and runs what it is served (SMD-5376; measured on Bun 1.4.3, where the first two alone left the
 * registry asked).
 */
export const START_FLAGS = ["--no-env-file", "--config=/dev/null", "--no-install"];
/** What Bun does without them, for a refusal's words. */
export const START_WHY = "Bun otherwise reads a .env and a bunfig.toml where it starts, which can load code, and fetches from the registry a package it can't find";
/**
 * Why a start with `execArgv` is refused for its flags, or null when it has them all: the flags to start Bun with, the
 * ones this start lacked, and what Bun does without them. The one check and the one wording for every command that
 * refuses (SMD-5376). A flag more than these is not refused, though a later `--config=<file>`, or an
 * `--env-file=<file>` before or after, undoes one of the first two (measured; SMD-5382).
 */
export function startFlagsProblem(execArgv: readonly string[]): string | null {
  const lacking = START_FLAGS.filter((f) => !execArgv.includes(f));
  return lacking.length === 0 ? null : `start Bun with ${START_FLAGS.join(" ")} (this start had no ${lacking.join(" ")}): ${START_WHY}`;
}

/**
 * Each role's tools. The worker has no Grep or Glob (SMD-5114): the guard checks a path once, and a Grep given a name
 * the worker swaps between a real file and a link out of its clone was passed while the name was real, then read the
 * canary's file through the link (measured on 2.1.329; changes/smd-5019.md). The worker searches with `git grep` and
 * `git ls-files` in Bash, in the sandbox, where the canary and the maintainer's home can't be read: no more reach than a
 * `bun` script has. The review keeps them: its checkout is one no worker process can write.
 */
export const TOOLS: Record<Role, readonly string[]> = {
  worker: ["Read", "Edit", "Write", "Bash"],
  review: ["Read", "Grep", "Glob"],
};

/**
 * Each tool's inputs as Claude Code 2.1.319 names them (its tool schemas, as a probe session sent them). Any other is
 * refused, so an input a later version adds, which might change what a call does, is refused until the profile is
 * probed on that version.
 */
export const INPUTS: Record<string, readonly string[]> = {
  Read: ["file_path", "offset", "limit", "pages", "allow_large"],
  Grep: ["pattern", "path", "glob", "output_mode", "-B", "-A", "-C", "context", "-n", "-i", "-o", "type", "head_limit", "offset", "multiline"],
  Glob: ["pattern", "path"],
  Edit: ["file_path", "old_string", "new_string", "replace_all"],
  Write: ["file_path", "content"],
  Bash: ["command", "timeout", "description", "run_in_background", "dangerouslyDisableSandbox", "allowed_domains"],
};

/** git's subcommands that act on the clone alone. Nothing that reaches a remote, changes git's config, or adds a worktree or submodule. */
export const GIT_LOCAL = new Set([
  "add", "apply", "blame", "branch", "bundle", "cat-file", "checkout", "cherry-pick", "clean", "commit", "describe", "diff", "diff-tree", "grep",
  "log", "ls-files", "merge-base", "mv", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "stash",
  "status", "switch",
]);

/** A file `bun` may run: a script of the root, by its extension. */
const SCRIPT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
/** A package script's name, for `bun run <name>`: no path, no option. */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

/** A code point by its number, `<U+XXXX>`: how the runner writes one that doesn't show (SMD-4325: one writing of it). */
export const codePointName = (ch: string): string => `<U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`;

/** Untrusted text for a terminal: each code point that doesn't show, or changes how text shows, as <U+XXXX>. */
export function printable(s: string): string {
  let out = "";
  for (const ch of s) out += HIDDEN_TEXT.test(ch) ? codePointName(ch) : ch;
  return out;
}

/** Untrusted text on one line for a reason or a log: each hidden code point as <U+XXXX>, whitespace closed, cut at `max` code points, so it can't wrap into a line of its own. */
export function shownText(value: unknown, max = 200): string {
  const s = typeof value === "string" ? value : String(value);
  const cps = [...printable(s.replace(/\s+/g, " ").trim())];
  return cps.length > max ? `${cps.slice(0, max - 1).join("")}…` : cps.join("");
}

/** A plain object: not null, not an array. The runner's one rule for it (SMD-4325: it was written out in four files, once without the array's refusal). */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errnoOf = (e: unknown): string | undefined => (isObject(e) && typeof e.code === "string" ? e.code : undefined);

/** A path as written: absolute, with at least one part, no empty, `.` or `..` part, and no character that doesn't show. */
export function plainPath(p: unknown): string | null {
  if (typeof p !== "string" || !p.startsWith("/") || HIDDEN_TEXT.test(p)) return null;
  const parts = p.slice(1).split("/");
  return parts.some((s) => s === "" || s === "." || s === "..") ? null : p;
}

/**
 * macOS's automounter mount points, as `/etc/auto_master` names them and where the Data volume holds them, and `/.vol`
 * (SMD-5021). Looking up a name under a mount point makes automountd act: under `/net` (the `-hosts` map) it resolves
 * the name as a host, so a path such as `/net/<data>.example/x` would carry `<data>` out by DNS. This list is the
 * reason a deny gives, no more: the guard's protection doesn't rest on it. `resolved` looks up nothing outside the
 * session's root and temp directory, so a path under a mount point, as written or through a link, is refused before
 * any lookup whether this list names it or not. Review passes 1 to 3 found four ways past a list of names (U+017F
 * folded to `s`, a firmlink's `..`, `/.vol`'s numbers, `/.nofollow`), so the guard no longer relies on one. And the
 * guard can't close the leak alone, for two reasons. Claude Code checks a file tool's path before any hook runs. And
 * any sandboxed command the guard allows, such as a `bun` script that stats `/net/<data>.example`, makes automountd
 * act, which runs outside the sandbox, so the sandbox's network deny doesn't apply to it. So the fix is the runner's
 * host: it maps no `/net` (`setup.ts verify` checks the live mounts and the map file).
 */
export const AUTOMOUNT_ROOTS = ["/net", "/home", "/Network", "/.vol", "/System/Volumes/Data/net", "/System/Volumes/Data/home", "/System/Volumes/Data/Network", "/System/Volumes/Data/.vol"] as const;

/** Whether a plain path is an automount point (or `/.vol`) or under one, compared without case: a deny's reason alone. */
export function underAutomount(p: string): boolean {
  const lower = p.toLowerCase();
  return AUTOMOUNT_ROOTS.some((r) => {
    const root = r.toLowerCase();
    return lower === root || lower.startsWith(`${root}/`);
  });
}

/** Where a session may reach: its root and its temp directory, both real paths (`parseGuardArgs` holds them to it). */
export type Reach = { root: string; tmp: string };

/**
 * Printable ASCII alone. APFS compares names folding case and Unicode forms, so a name past ASCII can match another,
 * and the runner's paths are plain ASCII (`profile.ts`'s PLAIN_PATH). The walk refuses one, as written, in a link's
 * target, or as `realpath` answers.
 */
const PLAIN_ASCII = /^[\x20-\x7e]*$/;

/** The most links `linkWalk` follows in one path, as darwin's MAXSYMLINKS; past it the path is unresolved. */
export const MAX_LINKS = 32;

/** Whether an `lstat` result is a symlink, read without trusting its shape (a stand-in may give a bare object). */
function isLink(st: unknown): boolean {
  if (!isObject(st) || typeof st.isSymbolicLink !== "function") return false;
  return (st as { isSymbolicLink: () => unknown }).isSymbolicLink() === true;
}

/** Which of the reach's two directories a path is, or is under, by its parts in the case the config gives; or null. */
function baseOf(p: string, reach: Reach): string | null {
  for (const b of [reach.root, reach.tmp]) if (p === b || p.startsWith(`${b}/`)) return b;
  return null;
}

/**
 * What `linkWalk` found: "clear" to go on to `realpath`; "outside" for a path, as written or through a link, that leaves
 * the session's root and temp directory; "automount" for a link whose target is under an automount point (a reason
 * alone: it is outside too); "unplain" for a character past printable ASCII; "unresolved" for anything it can't look
 * up or read.
 */
export type Walk = "clear" | "outside" | "automount" | "unplain" | "unresolved";

/**
 * The existing part of a plain path, walked part by part with `lstat` from the root or the temp directory it is under,
 * each link's target followed in its place (SMD-5021). Nothing outside the session's reach is ever looked up: a path
 * under neither directory, as written, is "outside" at once; an absolute target that isn't the root, the temp directory
 * or under one, and a `..` that would climb above the directory the walk is in, are "outside" before anything more is
 * asked. So `realpath` never follows a link such as `<root>/l -> /net/<data>.example`, and no name the guard can't list
 * (`/.nofollow/`, `/.vol/`, a firmlink's `..`) reaches the file system through it. A relative target goes on from the
 * link's real parent. A `..` is taken by name: below the walk's directory every part is a real directory it looked up,
 * not a link, and macOS's firmlinks, whose `..` differs, sit at the volume's top, above any session's directory. A path
 * or a target past printable ASCII is "unplain". "clear" once a part doesn't exist (no part below it does) or the path
 * ends. "unresolved" for a part that can't be looked up, a link that can't be read, more than `MAX_LINKS` links, and a
 * stand-in with no `readlink` at a link. A directory swapped for a link between two of the walk's steps, or between the
 * walk and `realpath`, sends the next lookup through it: SMD-5019's race, which the guard can't close; the host's map
 * (`setup.ts verify`) is the fix there.
 */
export function linkWalk(p: string, reach: Reach, fs: Fs = REAL_FS): Walk {
  if (!PLAIN_ASCII.test(p)) return "unplain";
  let base = baseOf(p, reach);
  if (base === null) return "outside";
  let at = base;
  const todo = p.slice(base.length).split("/");
  let links = 0;
  while (todo.length > 0) {
    const part = todo.shift() as string;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at === base) return "outside";
      at = at.slice(0, at.lastIndexOf("/")) || "/";
      continue;
    }
    const next = at === "/" ? `/${part}` : `${at}/${part}`;
    let st: unknown;
    try {
      st = fs.lstat(next);
    } catch (e) {
      return errnoOf(e) === "ENOENT" ? "clear" : "unresolved";
    }
    if (!isLink(st)) {
      at = next;
      continue;
    }
    if (++links > MAX_LINKS || fs.readlink === undefined) return "unresolved";
    let target: unknown;
    try {
      target = fs.readlink(next);
    } catch {
      return "unresolved";
    }
    if (typeof target !== "string" || target === "") return "unresolved";
    if (!PLAIN_ASCII.test(target)) return "unplain";
    if (target.startsWith("/")) {
      const b = baseOf(target, reach);
      if (b === null) return underAutomount(target) ? "automount" : "outside";
      base = b;
      at = b;
      todo.unshift(...target.slice(b.length).split("/"));
    } else {
      todo.unshift(...target.split("/"));
    }
  }
  return "clear";
}

/**
 * Where a plain path really is, and what `linkWalk` found on the way: the deepest part of it that exists, through every
 * symlink, then the rest as written (a part that doesn't exist holds no link). `real` is null for a path that isn't
 * plain, for any walk but "clear", for a `realpath` answer past printable ASCII or outside the reach, for a part that
 * exists but can't be followed (a dangling link, or one the guard can't read), and for a path none of which exists
 * below the root or the temp directory. Once `linkWalk` finds the path clear, `realpath` gives the answer, which also
 * takes each name's case from the disk; it is only called on the path and its parents down to the directory it is
 * under, which the walk found inside the reach with no link out. One walk gives both, so a caller's reason and its
 * answer can't disagree. A directory swapped for a link between the walk's steps, or between the walk and `realpath`,
 * is SMD-5019's race (`linkWalk`), which the guard can't close; the host's map (`setup.ts verify`) is the fix there.
 */
export function resolved(p: string, reach: Reach, fs: Fs = REAL_FS): { real: string | null; walk: Walk } {
  if (plainPath(p) === null) return { real: null, walk: "unresolved" };
  const walk = linkWalk(p, reach, fs);
  if (walk !== "clear") return { real: null, walk };
  const base = baseOf(p, reach) as string;
  let head = p;
  let rest = "";
  for (;;) {
    try {
      const real = fs.realpath(head);
      const full = rest === "" ? real : `${real === "/" ? "" : real}/${rest}`;
      if (!PLAIN_ASCII.test(full)) return { real: null, walk: "unplain" };
      if (baseOf(full, reach) === null) return { real: null, walk: "outside" };
      return { real: full, walk };
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") return { real: null, walk };
      try {
        fs.lstat(head);
        return { real: null, walk }; // something is there that realpath can't follow: a dangling link
      } catch (e2) {
        if (errnoOf(e2) !== "ENOENT") return { real: null, walk };
      }
    }
    const cut = head.lastIndexOf("/");
    if (head === base || cut <= 0) return { real: null, walk };
    rest = rest === "" ? head.slice(cut + 1) : `${head.slice(cut + 1)}/${rest}`;
    head = head.slice(0, cut);
  }
}

/** Where a plain path really is (`resolved`), or null. */
export function realOf(p: string, reach: Reach, fs: Fs = REAL_FS): string | null {
  return resolved(p, reach, fs).real;
}

/** Whether a real path is `base` or inside it. */
export const within = (real: string, base: string): boolean => real === base || real.startsWith(`${base}/`);

/** A path an input gives, absolute or relative to the session's working directory, as a plain path; null if it isn't one. */
export function joined(arg: unknown, cwd: string): string | null {
  if (typeof arg !== "string" || arg === "") return null;
  return plainPath(arg.startsWith("/") ? arg : `${cwd}/${arg}`);
}

/**
 * The refused path a root-relative path falls in, or null: docs/agent-runner.md layer 3's list, which SMD-4086's
 * criteria rule out too. Compared without case, since macOS's file system ignores it: `.git`, `.claude` and any `auth`
 * directory at any depth; `.github/`, `deploy/`, `scripts/agent-runner/` and `db/migrations/` at the top; the key
 * code of server-portable (`keygen.ts`, `pass-key.ts`, `oauth-*.ts`, `core/caller.ts`); and any `auth.ts`,
 * `.mcp.json`, CLAUDE.md, AGENTS.md, `bunfig.toml`, `package.json` or lockfile.
 *
 * Any path outside plain ASCII is refused whole (SMD-5020). APFS's name comparison folds more than ASCII case: it
 * reads the long s (U+017F) as `s` and the Kelvin sign (U+212A) as `k`, so a Write of `AGENT<U+017F>.md` lands on `AGENTS.md`
 * when that name doesn't exist yet. Lower-casing can't see the long s: JavaScript's `toLowerCase` leaves it as it is,
 * though it does map the Kelvin sign to `k`. A fold table would have to match APFS's. The gate refuses such a path in a commit for the
 * same reason (`gate.ts` `pathProblem`), and this repository holds none, so refusing every one costs nothing.
 */
export function refusedPart(rel: string): string | null {
  if (/[^\x20-\x7e]/.test(rel)) return "a name outside plain ASCII, which APFS may read as a refused one";
  const parts = rel.toLowerCase().split("/");
  const name = parts[parts.length - 1];
  const dir = parts.find((p) => p === ".git" || p === ".claude" || p === "auth");
  if (dir) return dir === "auth" ? "an auth directory" : `${dir}/`;
  if (parts[0] === ".github" || parts[0] === "deploy") return `${parts[0]}/`;
  if (parts[0] === "scripts" && parts[1] === "agent-runner") return "scripts/agent-runner/";
  if (parts[0] === "db" && parts[1] === "migrations") return "db/migrations/";
  if (parts[0] === "server-portable") {
    const sub = parts.slice(1).join("/");
    if (sub === "keygen.ts" || sub === "pass-key.ts" || sub === "core/caller.ts" || (parts.length === 2 && /^oauth-.*\.ts$/.test(name))) return `server-portable/${sub}`;
  }
  if (/^(claude|agents)(\.local)?\.md$/.test(name)) return name;
  if (["auth.ts", ".mcp.json", "bunfig.toml", "package.json", "bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"].includes(name)) return name;
  return null;
}

/** Characters a word may hold outside quotes: none the shell expands or treats as syntax in sh, bash or zsh. */
const PLAIN = /^[A-Za-z0-9_./:=@%+,-]$/;

/**
 * A command's words when it has no shell syntax at all: words separated by spaces, each made of plain characters,
 * text in single quotes, or text in double quotes holding nothing the shell expands there. Anything else refuses the
 * command whole: a newline or tab (hidden characters), `;`, `&`, `|`, a redirection, `$`, a backtick, a glob, `~`, a
 * backslash, `#`, braces or parentheses outside quotes, and a word starting `=` outside quotes (zsh expands it).
 */
export function words(command: string): string[] | { refused: string } {
  if (HIDDEN_TEXT.test(command)) return { refused: "the command holds a newline, tab or other character that doesn't show" };
  const out: string[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === " ") {
      i++;
      continue;
    }
    let word = "";
    while (i < command.length && command[i] !== " ") {
      const c = command[i];
      if (c === "'") {
        const end = command.indexOf("'", i + 1);
        if (end < 0) return { refused: "an unclosed single quote" };
        word += command.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        const end = command.indexOf('"', i + 1);
        if (end < 0) return { refused: "an unclosed double quote" };
        const inner = command.slice(i + 1, end);
        if (/[$`\\!]/.test(inner)) return { refused: "a $, backtick, backslash or ! inside double quotes, which the shell expands" };
        word += inner;
        i = end + 1;
      } else if (PLAIN.test(c)) {
        // An unquoted `=` with nothing non-empty before it in the word is zsh's EQUALS expansion (`=cmd` → the command's
        // path), even after an empty quote (`""=foo`): refuse it. A `=` later in the word (`--x=y`) or inside quotes is fine.
        if (c === "=" && word === "") return { refused: "a word beginning with = outside quotes, which zsh expands to a command's path" };
        word += c;
        i++;
      } else {
        return { refused: `shell syntax (${shownText(c)}): the guard takes one plain command` };
      }
    }
    out.push(word);
  }
  return out.length === 0 ? { refused: "an empty command" } : out;
}

/**
 * For the Read, Edit and Write tools: the reason a path fails for passing through a link inside the root, or null
 * (SMD-5019). Each part of the path as written, from the root down, is read with lstat; one that is a symlink fails
 * the call, whether it leads out of the root or stays inside, and so does an lstat error but "not there", which ends
 * the walk (no part below a missing one exists). The guard checks a path before the tool opens it, outside the
 * sandbox, so a link the worker swaps between the two could redirect the call after the check; a link refused outright
 * can't. It looks up nothing outside the root. A path not plain, the root itself, and a path not written under the
 * root are left to pathProblem, whose confined walk (`resolved`, SMD-5021) refuses a path that isn't under the root or
 * the temp directory as written (another case, a link outside leading in) before any lookup, and follows the temp
 * directory's links itself. What this can't close is a name swapped between a link and something that isn't
 * one: a real directory or file, or nothing (a part not there ends the walk), since the guard sees whichever is there
 * when it looks. It walks the root, not the temp directory: a link swapped there is held by Claude Code's own re-check
 * at open alone. Grep and Glob aren't walked: the worker doesn't have them (SMD-5114), and the review's checkout is
 * one no worker process can write.
 */
export function linkProblem(given: unknown, root: string, fs: Fs): string | null {
  const plain = typeof given === "string" ? plainPath(given) : null;
  if (plain === null || !plain.startsWith(`${root}/`)) return null;
  let at = root;
  for (const part of plain.slice(root.length + 1).split("/")) {
    at = `${at}/${part}`;
    let st: unknown;
    try {
      st = fs.lstat(at);
    } catch (e) {
      if (errnoOf(e) === "ENOENT") return null;
      return `a path the guard can't check for links (${shownText(given as string)}: ${shownText(errnoOf(e) ?? "an error")} at ${shownText(at.slice(root.length + 1))})`;
    }
    if (!isObject(st) || typeof st.isSymbolicLink !== "function") return `a path the guard can't check for links (${shownText(given as string)})`;
    if (st.isSymbolicLink()) return `a path through a link inside the clone (${shownText(at.slice(root.length + 1))}), which a swap could redirect after the check`;
  }
  return null;
}

/** Where a session may reach at all: its root or its temp directory. */
const reachable = (real: string, cfg: GuardConfig): boolean => within(real, cfg.root) || within(real, cfg.tmp);

/**
 * A path an input names, checked for reading (`read`) or writing (`write`). A read may be inside the root or the temp
 * directory. A write (Edit, Write) may be inside the root alone, outside every refused path, both as written and where
 * it really is (a link can lead into a refused path, and a refused name can be a link out of one). The Edit and Write
 * tools never write the temp directory: the shell writes its scratch and the bundle there, and the temp directory is
 * also Claude Code's own staging (`claude-<uid>/`), which the tools, running outside the sandbox, must not reach. The
 * reason it fails, or null.
 */
export function pathProblem(given: unknown, cwd: string, mode: "read" | "write", cfg: GuardConfig, fs: Fs, relativeOk: boolean): string | null {
  if (typeof given !== "string") return "a path that isn't a string";
  if (!relativeOk && !given.startsWith("/")) return `a relative path (${shownText(given)}); this tool takes absolute paths`;
  const plain = joined(given, cwd);
  if (plain === null) return `a path that isn't plain (${shownText(given)}): no empty, . or .. part, and no character that doesn't show`;
  if (underAutomount(plain)) return `a path under an automount point or /.vol (${shownText(given)}), which the guard refuses before looking it up: looking one up can reach the network`;
  // A write's refused name as written is judged by name alone, before the walk, so its reason is the refused name's
  // (SMD-5020's look-alikes among them) rather than the walk's ASCII rule, which would deny it too.
  const asWritten = mode === "write" && within(plain, cfg.root) && plain !== cfg.root ? refusedPart(plain.slice(cfg.root.length + 1)) : null;
  if (asWritten) return `a write into a refused path (${asWritten}), which the runner's sessions never change`;
  const { real, walk } = resolved(plain, cfg, fs);
  if (walk === "automount") return `a path through a link to an automount point or /.vol (${shownText(given)}), which the guard refuses before looking it up: looking one up can reach the network`;
  if (walk === "outside") return `a path outside the session's root and temp directory, as written or through a link (${shownText(given)}), which the guard refuses before looking it up`;
  if (walk === "unplain") return `a path past printable ASCII, as written, in a link it passes or where it really is (${shownText(given)}): APFS can fold such a name to another`;
  if (real === null) return `a path that can't be resolved (${shownText(given)}): a dangling link, or one the guard can't follow`;
  if (!reachable(real, cfg)) return `a path outside the session's root and temp directory (${shownText(given)}${real === plain ? "" : `, really ${shownText(real)}`})`;
  if (mode === "write") {
    if (!within(real, cfg.root)) return `a write to the temp directory (${shownText(given)}), which only the shell writes (its scratch, the bundle, and Claude Code's staging); the Edit and Write tools write the clone`;
    const really = real !== cfg.root ? refusedPart(real.slice(cfg.root.length + 1)) : null;
    if (really) return `a write into a refused path (${really}), which the runner's sessions never change`;
    if (real === cfg.root) return "a write to the root directory itself";
  }
  return null;
}

/** A glob an input gives (Glob's pattern, Grep's glob): relative, with no `..` part, no `~` and nothing hidden. */
export function globProblem(glob: unknown): string | null {
  if (glob === undefined) return null;
  if (typeof glob !== "string" || glob === "") return "a glob that isn't a non-empty string";
  if (glob.startsWith("/") || glob.startsWith("~") || HIDDEN_TEXT.test(glob)) return `a glob that is absolute, starts with ~, or hides a character (${shownText(glob)})`;
  if (glob.split(/[/\\]/).some((s) => s === "..")) return `a glob with a .. part (${shownText(glob)})`;
  return null;
}

/**
 * Whether a Bash command's words are one of the listed shapes. `cd` into the root or temp directory; a local git
 * subcommand, given first (so no `-c`, `-C` or `--git-dir` comes before it), with `git bundle create` writing into the
 * temp directory alone; `bun` running a script of the root (after any of the start flags), `bun test`,
 * `bun run <script or file>`; `bunx tsc` or `bun x tsc`.
 */
export function shapeVerdict(argv: string[], cwd: string, cfg: GuardConfig, fs: Fs): { deny: boolean; why: string } {
  const no = (why: string) => ({ deny: true, why });
  const pass = (why: string) => ({ deny: false, why });
  const [cmd, ...args] = argv;
  if (cmd === "cd") {
    if (args.length !== 1) return no("cd takes exactly one directory");
    const problem = pathProblem(args[0], cwd, "read", cfg, fs, true);
    if (problem) return no(`cd to ${problem}`);
    const real = realOf(joined(args[0], cwd) as string, cfg, fs) as string;
    return fs.isDir(real) ? pass("cd within the session's reach") : no("cd to something that isn't a directory");
  }
  if (cmd === "git") {
    const sub = args[0];
    if (sub === undefined || !GIT_LOCAL.has(sub)) return no(`git ${shownText(sub ?? "")}: only git's local subcommands, given first (${[...GIT_LOCAL].join(", ")})`);
    if (sub === "bundle") {
      if (args[1] !== "create" || args.length < 4) return no("git bundle: only `git bundle create <file in the temp directory> <revs>`");
      const file = args[2];
      const plain = joined(file, cwd);
      const real = plain === null ? null : realOf(plain, cfg, fs);
      if (real === null || !within(real, cfg.tmp) || real === cfg.tmp) return no(`git bundle create writes only into the session's temp directory (not ${shownText(file)})`);
      return pass("git bundle create into the temp directory");
    }
    return pass(`git ${sub}`);
  }
  if (cmd === "bunx" || (cmd === "bun" && args[0] === "x")) {
    const rest = cmd === "bunx" ? args : args.slice(1);
    return rest[0] === "tsc" ? pass("a typecheck (tsc)") : no(`${cmd === "bunx" ? "bunx" : "bun x"} runs tsc alone`);
  }
  if (cmd === "bun") {
    let rest = args;
    while (rest.length > 0 && START_FLAGS.includes(rest[0])) rest = rest.slice(1);
    const first = rest[0];
    if (first === undefined) return no("bun with nothing to run");
    if (first === "test") return pass("bun test");
    if (first === "run") {
      const target = rest[1];
      if (target === undefined) return no("bun run with nothing to run");
      if (SCRIPT_NAME.test(target) && !SCRIPT.test(target)) return pass(`bun run ${target}`);
      return scriptVerdict(target, cwd, cfg, fs, "bun run");
    }
    if (first.startsWith("-")) return no(`bun ${shownText(first)}: no option but the start flags comes before the file it runs`);
    return scriptVerdict(first, cwd, cfg, fs, "bun");
  }
  return no(`${shownText(cmd)}: the only commands are cd, git's local subcommands, bun and bunx tsc`);
}

function scriptVerdict(file: string, cwd: string, cfg: GuardConfig, fs: Fs, how: string): { deny: boolean; why: string } {
  if (!SCRIPT.test(file)) return { deny: true, why: `${how} ${shownText(file)}: it runs a script (${SCRIPT.source}) of the root, a suite, typecheck or self-check` };
  const plain = joined(file, cwd);
  const real = plain === null ? null : realOf(plain, cfg, fs);
  if (real === null || !within(real, cfg.root)) return { deny: true, why: `${how} runs only a script inside the root (not ${shownText(file)})` };
  return { deny: false, why: `${how} a script of the root` };
}

/** The decision on one call, as Claude Code passes it on stdin. Never throws for any input; an error of its own is a deny by its caller. */
export function decide(raw: unknown, cfg: GuardConfig, fs: Fs = REAL_FS): Decision {
  if (!isObject(raw)) return { id: null, tool: null, deny: true, why: "the call isn't a JSON object" };
  const id = typeof raw.tool_use_id === "string" && raw.tool_use_id !== "" && !HIDDEN_TEXT.test(raw.tool_use_id) ? raw.tool_use_id : null;
  const tool = typeof raw.tool_name === "string" ? raw.tool_name : null;
  const no = (why: string): Decision => ({ id, tool, deny: true, why });
  const pass = (why: string): Decision => ({ id, tool, deny: false, why });
  if (raw.hook_event_name !== "PreToolUse") return no(`an event the guard doesn't take (${shownText(raw.hook_event_name)})`);
  if (id === null) return no("the call has no plain tool_use_id, so its decision can't be logged by it");
  if (tool === null || !Object.hasOwn(INPUTS, tool) || !TOOLS[cfg.role].includes(tool)) return no(`${shownText(tool ?? "a nameless tool")} isn't one of the ${cfg.role}'s tools (${TOOLS[cfg.role].join(", ")})`);
  const input = raw.tool_input;
  if (!isObject(input)) return no("its input isn't an object");
  const unknown = Object.keys(input).filter((k) => !INPUTS[tool].includes(k));
  if (unknown.length > 0) return no(`an input the guard doesn't know for ${tool}: ${unknown.map((k) => shownText(k, 40)).join(", ")}`);
  const cwdPlain = plainPath(raw.cwd);
  const cwd = cwdPlain === null ? null : realOf(cwdPlain, cfg, fs);
  if (cwd === null || !reachable(cwd, cfg)) return no("the session's working directory isn't inside its root or temp directory");
  switch (tool) {
    case "Read": {
      const problem = linkProblem(input.file_path, cfg.root, fs) ?? pathProblem(input.file_path, cwd, "read", cfg, fs, false);
      return problem ? no(`Read of ${problem}`) : pass("Read within the session's reach");
    }
    case "Edit":
    case "Write": {
      const problem = linkProblem(input.file_path, cfg.root, fs) ?? pathProblem(input.file_path, cwd, "write", cfg, fs, false);
      return problem ? no(`${tool} of ${problem}`) : pass(`${tool} within the session's reach`);
    }
    case "Grep":
    case "Glob": {
      if (input.path !== undefined) {
        const problem = pathProblem(input.path, cwd, "read", cfg, fs, true);
        if (problem) return no(`${tool} in ${problem}`);
      }
      const problem = globProblem(tool === "Glob" ? input.pattern : input.glob);
      if (problem) return no(`${tool} with ${problem}`);
      return pass(`${tool} within the session's reach`);
    }
    case "Bash": {
      if (input.dangerouslyDisableSandbox !== undefined && input.dangerouslyDisableSandbox !== false) return no("dangerouslyDisableSandbox: every command runs in the sandbox");
      if (input.allowed_domains !== undefined && !(Array.isArray(input.allowed_domains) && input.allowed_domains.length === 0)) return no("allowed_domains: no command reaches the network");
      if (input.run_in_background !== undefined && input.run_in_background !== false) return no("run_in_background: each command runs in the foreground, where the session's limits reach it");
      if (typeof input.command !== "string") return no("a command that isn't a string");
      const argv = words(input.command);
      if (!Array.isArray(argv)) return no(argv.refused);
      const v = shapeVerdict(argv, cwd, cfg, fs);
      return v.deny ? no(v.why) : pass(v.why);
    }
  }
  return no(`${tool} has no rule`);
}

/** The guard's options, each required: the role, the root and temp directory as real paths, and the log's path. */
export function parseGuardArgs(argv: string[], fs: Fs = REAL_FS): GuardConfig | { error: string } {
  const known = ["--role", "--root", "--tmp", "--log"];
  const got: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!known.includes(name) || Object.hasOwn(got, name)) return { error: `an unknown or repeated option (${shownText(name)})` };
    if (value === undefined) return { error: `${name} needs a value` };
    got[name] = value;
  }
  const missing = known.filter((k) => !Object.hasOwn(got, k));
  if (missing.length > 0) return { error: `missing ${missing.join(", ")}` };
  const role = got["--role"];
  if (role !== "worker" && role !== "review") return { error: `--role is worker or review, not ${shownText(role)}` };
  for (const name of ["--root", "--tmp"]) {
    const p = got[name];
    let real: string | null = null;
    try {
      real = plainPath(p) === null ? null : fs.realpath(p);
    } catch {
      real = null;
    }
    if (real !== p || !fs.isDir(p)) return { error: `${name} must be a directory's real path (${shownText(p)})` };
  }
  if (within(got["--root"], got["--tmp"]) || within(got["--tmp"], got["--root"])) return { error: "the root and the temp directory must not hold one another" };
  const log = got["--log"];
  const cut = log.lastIndexOf("/");
  if (plainPath(log) === null || cut <= 0 || !fs.isDir(log.slice(0, cut))) return { error: `--log must be a plain path in a directory that exists (${shownText(log)})` };
  const cfg: GuardConfig = { role, root: got["--root"], tmp: got["--tmp"], log };
  // The log is the runner's own path, outside the reach: its directory's real path, the name as given (appendLog never
  // follows a link at the name).
  let logDir: string | null = null;
  try {
    logDir = fs.realpath(log.slice(0, cut));
  } catch {
    logDir = null;
  }
  if (logDir === null || reachable(`${logDir}/${log.slice(cut + 1)}`, cfg)) return { error: "the log must sit outside the session's reach, where the agent can't write it" };
  return cfg;
}

/** One line of the guard's log: when, the call's id and tool, the decision, and why. */
export function logLine(at: string, d: Decision): string {
  return `${JSON.stringify({ at, id: d.id, tool: d.tool, decision: d.deny ? "deny" : "pass", why: d.why })}\n`;
}

/** Appends to a log or record file: never through a link, created owner-only. The guard's log and session.ts's stream and stderr records share it (SMD-4743). */
export function appendLog(path: string, line: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
}

export type GuardIo = { argv: string[]; execArgv: string[]; stdin: () => Promise<string>; err: (s: string) => void; now: () => string; fs?: Fs; append?: (path: string, line: string) => void };

/** The hook: 0 with no output lets the call go on to the permission rules; 2, its reason on stderr, denies it. */
export async function main(io: GuardIo): Promise<number> {
  const fs = io.fs ?? REAL_FS;
  const append = io.append ?? appendLog;
  const deny = (why: string): number => {
    io.err(`The agent runner's guard refused this call: ${why}`);
    return 2;
  };
  try {
    const flags = startFlagsProblem(io.execArgv);
    if (flags) return deny(`the guard's own start is wrong: ${flags}`);
    const cfg = parseGuardArgs(io.argv, fs);
    if ("error" in cfg) return deny(`its own options are wrong: ${cfg.error}`);
    let raw: unknown;
    try {
      raw = JSON.parse(await io.stdin());
    } catch {
      raw = undefined;
    }
    let d: Decision;
    try {
      d = raw === undefined ? { id: null, tool: null, deny: true, why: "the call isn't JSON" } : decide(raw, cfg, fs);
    } catch (e) {
      d = { id: null, tool: null, deny: true, why: `the guard's own error (${shownText((e as Error)?.message ?? e)})` };
    }
    try {
      append(cfg.log, logLine(io.now(), d));
    } catch (e) {
      return deny(`it couldn't log its decision (${shownText((e as Error)?.message ?? e)})`);
    }
    return d.deny ? deny(d.why) : 0;
  } catch (e) {
    return deny(`the guard's own error (${shownText((e as Error)?.message ?? e)})`);
  }
}

if (import.meta.main) {
  process.exit(
    await main({
      argv: process.argv.slice(2),
      execArgv: process.execArgv,
      stdin: () => Bun.stdin.text(),
      err: (s) => console.error(s),
      now: () => new Date().toISOString(),
    }),
  );
}
