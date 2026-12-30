#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * dry-run.ts — the agent runner's selection, as a dry run (SMD-4087 cut 1): which labelled ticket a run would take
 * now, and why it skips each other one. It reads the board from Linear, branches and worktrees from git, open pull
 * requests from GitHub, and claims from the stable brain's REST core; and, to say what a run would run on (SMD-5250),
 * the probe stamp and the commit of the install it names. It claims nothing and writes nothing. The rule
 * is select.ts's; the readers are facts.ts's; the README beside this file has the config and the criteria. After the
 * selection it reads for rework too (SMD-5325, rework-reads.ts): the agent-rework board, the runner's run records and
 * claims' token files, and each reached PR's feedback through GitHub's GraphQL API, and shows those verdicts first.
 * And it reads whose words each ticket holds (SMD-5001 PR 3, text-provenance.ts): its text's class from the stable
 * brain, and a check on GitHub of each source a trusted class rests on; the selection reads none of it.
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/dry-run.ts   # the config in ~/.config/open-brain/agent-runner/
 *     … --config <path> reads another config, and … --json prints the verdicts as JSON
 *   bun scripts/agent-runner/dry-run.ts --self-check                       # every rule and reader on fixtures, offline
 *
 * Bun otherwise reads a .env and a bunfig.toml from the working directory: a .env can set a proxy, TLS or logging
 * setting that reaches every request, and a bunfig.toml can preload code before this file runs. Two of the start
 * flags keep both out and the third keeps Bun from fetching a package (guard.ts `START_FLAGS`); the dry run refuses to
 * start without the three, or with any setting in its environment that could reroute
 * a request, change what TLS trusts, log headers or load code (RISKY_ENV). Until the stable brain answers claims over
 * its REST core (v2.0.0, with its proxy's /api route), every ticket's claims can't be read: the dry run says so and
 * takes nothing. It reads the runner's own keys alone, at fixed paths in ~/.config/open-brain/agent-runner/ (0700):
 * linear.key always, brain.key and github.token when they are there. Each must be a regular file its owner alone can
 * read, of a key's shape; every key is read before any request, and none is ever printed. Exit 0 once it has
 * printed its verdicts, 1 when a read fails, 2 for a refused option, start, environment, runner directory, config,
 * key or access list.
 */

import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linearClient, type Gql } from "../../db/linear-api.ts";
import {
  APPROVED_QUERY,
  BOARD_QUERY,
  GIT_SAFE,
  INITIATIVE_QUERY,
  LABELLED_QUERY,
  LABELS_QUERY,
  REWORK_LABEL_QUERY,
  SAFE_REQUEST,
  READY_LABEL,
  TIME_LIMITS,
  gitEnv,
  parseLocalBranches,
  parseLsRemote,
  parseWorktrees,
  readBoard,
  readLabelled,
  readBranchPrs,
  readBranches,
  readClaims,
  readNeighbours,
  readOpenPrs,
  readReworkBoard,
  boardSyncStale,
  toTicket,
  sha256Text,
  type Board,
  type Config,
  type Fetch,
  type Runner,
} from "./facts.ts";
import { START_FLAGS, isObject, printable, shownText, startFlagsProblem } from "./guard.ts";
import { parseHours, parseLimits } from "./gates.ts";
import { readWorkFacts } from "./precheck.ts";
import { feedbackFor } from "./rework.ts";
import { DEFAULT_STATE, readRecord, recordFile, runDir, startRecord, updateRecord, type RunRecord } from "./record.ts";
import { claimsDir, writeToken } from "./claims.ts";
import { FEEDBACK_QUERY, GRAPHQL_URL, mapFeedback, publishedRun, readFeedback, readPublished, readRework, readReworkTake, reworkRulesOf, runnerHolderOf, type ReworkRead } from "./rework-reads.ts";
import { narrowNeighbours, ownClaims, type IsOwn } from "./near.ts";
import { briefNeighbours } from "./brief.ts";
import { ownClaimsFrom } from "./near-records.ts";
import { MIRROR_TICKETS, mirrorPlan } from "./mirror.ts";
import { APPROVAL_PAGES, approvalOf, attemptEnd, lastRuns, readApprovalFacts, readApprovals, readTicketApprovals } from "./approvals.ts";
import { checkSources, newBudget, PROVENANCE_TICKETS, provenanceLines, readTextProvenance, SOURCE_CHECKS, type ProvenanceRead, type SourceCheck } from "./text-provenance.ts";
import {
  HIDDEN_TEXT,
  boardReasons,
  branchOfLabel,
  byPriorityThenAge,
  APPROVAL_CLOCK_MARGIN_MS,
  APPROVE_AGAIN,
  RUN_RECORDS_LIMIT,
  firstVerdict,
  approvalVerdict,
  handedBackReasons,
  mentionsTicket,
  select,
  workReasons,
  type BranchPrs,
  type Claim,
  type ClaimsRead,
  type Facts,
  type Neighbour,
  type NeighboursRead,
  type Rules,
  type Ticket,
  type TicketApproval,
  type ApprovalFacts,
  type Verdict,
} from "./select.ts";

const KNOWN: Record<string, "value" | "flag"> = { "--config": "value", "--json": "flag", "--self-check": "flag", "--help": "flag" };
type Opts = { error?: string; [name: string]: string | true | undefined };

/** `--name value` or `--name=value`; a flag takes none; anything unknown is refused. */
export function parseArgs(argv: string[]): Opts {
  const out: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const eq = tok.indexOf("=");
    const name = eq > 0 ? tok.slice(0, eq) : tok;
    const kind = Object.hasOwn(KNOWN, name) ? KNOWN[name] : undefined;
    if (!kind) return { error: `unknown option ${tok}; known: ${Object.keys(KNOWN).join(" ")}` };
    if (kind === "flag") {
      if (eq > 0) return { error: `${name} takes no value` };
      out[name] = true;
      continue;
    }
    const value = eq > 0 ? tok.slice(eq + 1) : argv[++i];
    if (value === undefined || value.startsWith("--")) return { error: `${name} needs a value` };
    out[name] = value;
  }
  return out;
}

/** The runner's directory and its keys: fixed paths, so no config can point a key read elsewhere. */
export const RUNNER_DIR = join(homedir(), ".config", "open-brain", "agent-runner");
export const KEY_FILES = { linear: "linear.key", brain: "brain.key", github: "github.token" } as const;
/** Each key's shape: a value that isn't one is never sent. Linear's personal or OAuth key; keygen.ts's 64 hex; a GitHub token. */
export const KEY_SHAPES = {
  linear: /^lin_(api|oauth)_[A-Za-z0-9_]{16,}$/,
  brain: /^[0-9a-f]{64}$/,
  github: /^(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})$/,
} as const;
// The runner's start flags and their one check: guard.ts's, under the names this module's callers know.
export { START_FLAGS, startFlagsProblem };
const START = `bun ${START_FLAGS.join(" ")} scripts/agent-runner/dry-run.ts`;

/**
 * The environment's families that can reroute a request, change what TLS trusts, log a request's headers (the keys
 * among them) or load code into the process: Bun's, Node's and OpenSSL's settings, the dynamic loader's, and every
 * proxy. A family, not a list, so a setting no one listed is caught too.
 */
export const RISKY_ENV = /^(BUN_|NODE_|SSL_|DYLD_|LD_)|_PROXY$/i;
/** The few of those the dry run starts with all the same: where Bun is installed, where no proxy is used, and Bun's transpiler cache turned off. */
const ENV_ALLOWED: Record<string, (value: string) => boolean> = {
  BUN_INSTALL: () => true,
  NO_PROXY: () => true,
  no_proxy: () => true,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: (value) => value === "0",
};

/** The risky settings present in `env`, by name; an empty one sets nothing. */
export function riskyEnv(env: Record<string, string | undefined>): string[] {
  return Object.keys(env)
    .filter((k) => RISKY_ENV.test(k) && env[k] !== undefined && env[k] !== "" && !(Object.hasOwn(ENV_ALLOWED, k) && ENV_ALLOWED[k](env[k] as string)))
    .sort();
}

/** The config's text keys: a value the file must give (required), or its default. `limits` and `hours`, objects, are read apart (`parseLimits`, `parseHours`). */
const CONFIG_KEYS: Record<Exclude<keyof Config, "limits" | "hours">, { required: true } | { default: string | null }> = {
  team: { default: "SMD" },
  initiative: { required: true },
  maintainerLinearId: { required: true },
  repo: { default: "MHarris-SgyMd/OB1" },
  githubAppId: { default: null },
  githubAppInstallationId: { default: null },
  githubAppSlug: { default: null },
  githubAppBotUserId: { default: null },
  mainCheckout: { required: true },
  restUrl: { default: null },
  maintainerGithubLogin: { default: null },
};
/**
 * A GitHub login, as github.ts `LOGIN` reads one (less its `[bot]`): a letter or digit, then letters, digits and
 * hyphens, at most 39 in all. Older accounts hold a trailing or doubled hyphen, so those pass (review pass 2). A
 * placeholder left in the config (`<the maintainer's GitHub login>`) is refused, not read as a login no comment can match.
 */
export const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** A Linear user id: a UUID. A placeholder left in the config is refused, not read as a user no add can match. */
const LINEAR_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A REST URL the brain key may go to: http or https, no credentials, query or fragment, and plain http on loopback alone. */
export function checkRestUrl(value: string): { url: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return { error: "restUrl is not a URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "restUrl must be http or https" };
  if (u.username || u.password) return { error: "restUrl must carry no credentials: the key goes in a header" };
  if (u.search || u.hash) return { error: "restUrl must carry no query or fragment: the key goes in a header, never the URL" };
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname)) return { error: "restUrl over plain http must be a loopback address" };
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

/** Every key the config may hold: the text keys, `limits` and `hours`. */
const KNOWN_CONFIG_KEYS = [...Object.keys(CONFIG_KEYS), "limits", "hours"];

/**
 * The config file's JSON: every key a string (or null where it may be), the required ones given, no unknown key,
 * maintainerLinearId a UUID, each repo owner/name, and restUrl one checkRestUrl takes; `~/` expanded. `limits`, when
 * given, is gates.ts `parseLimits`'s, and `hours` its `parseHours`'s; the result always holds both whole.
 */
export function parseConfig(text: string, home: string): Config | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the text it choked on, which could be a key: say only that it isn't JSON.
    return { error: "the config is not JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "the config must be a JSON object" };
  const given = raw as Record<string, unknown>;
  const unknown = Object.keys(given).filter((k) => !KNOWN_CONFIG_KEYS.includes(k));
  if (unknown.length) return { error: `the config has ${unknown.length} key(s) the runner doesn't know (it knows ${KNOWN_CONFIG_KEYS.join(", ")})` };
  // Read first, so a bad limit or hour is said whatever else the file holds; read from the object's own key alone.
  const limits = parseLimits(Object.hasOwn(given, "limits") ? given.limits : undefined);
  if ("error" in limits) return limits;
  const hours = parseHours(Object.hasOwn(given, "hours") ? given.hours : undefined);
  if ("error" in hours) return hours;
  const out: Record<string, string | null> = {};
  for (const [key, rule] of Object.entries(CONFIG_KEYS)) {
    const v = given[key];
    if (v === undefined) {
      if ("required" in rule) return { error: `the config must give ${key}` };
      out[key] = rule.default;
      continue;
    }
    if (v === null && "default" in rule && rule.default === null) {
      out[key] = null;
      continue;
    }
    if (typeof v !== "string" || !v.trim()) return { error: `${key} must be a non-empty string` };
    out[key] = v;
  }
  if (!LINEAR_USER_ID.test(String(out.maintainerLinearId))) return { error: "maintainerLinearId must be a Linear user id, a UUID: the README beside this script says how to find yours" };
  if (typeof out.mainCheckout === "string" && out.mainCheckout.startsWith("~/")) out.mainCheckout = join(home, out.mainCheckout.slice(2));
  if (typeof out.repo === "string") {
    const parts = out.repo.split("/");
    if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || p === "." || p === "..")) return { error: "repo must be owner/name" };
  }
  const app = [out.githubAppId, out.githubAppInstallationId, out.githubAppSlug];
  if (app.some((v) => v !== null) && app.some((v) => v === null)) return { error: "githubAppId, githubAppInstallationId and githubAppSlug come together: give all three, or none" };
  // The bot user's id comes only with the App. It may be missing (a config from before cut 3b-2a): the sessions then
  // commit as the placeholder, and check-github-app says it is missing.
  if (out.githubAppBotUserId !== null && out.githubAppSlug === null) return { error: "githubAppBotUserId names the App's bot user: give it with the App's three keys, or not at all" };
  for (const key of ["githubAppId", "githubAppInstallationId", "githubAppBotUserId"] as const) {
    if (typeof out[key] === "string" && !/^[1-9][0-9]{0,15}$/.test(out[key] as string)) return { error: `${key} must be the number GitHub shows, in a string` };
  }
  if (typeof out.githubAppSlug === "string" && !/^[a-z0-9](?:[a-z0-9-]{0,32}[a-z0-9])?$/.test(out.githubAppSlug)) return { error: "githubAppSlug must be the App's slug, as its URL shows it (lower case, digits and hyphens)" };
  if (typeof out.maintainerGithubLogin === "string" && !GITHUB_LOGIN.test(out.maintainerGithubLogin)) return { error: "maintainerGithubLogin must be the maintainer's GitHub login, as their profile's URL shows it" };
  // The App's own login (its slug, as GraphQL names it) would make the runner's comments the maintainer's (review pass 3).
  if (typeof out.maintainerGithubLogin === "string" && typeof out.githubAppSlug === "string" && out.maintainerGithubLogin.toLowerCase() === out.githubAppSlug.toLowerCase()) return { error: "maintainerGithubLogin is the App's own login (githubAppSlug): it must be the maintainer's" };
  if (typeof out.restUrl === "string") {
    const checked = checkRestUrl(out.restUrl);
    if ("error" in checked) return checked;
    out.restUrl = checked.url;
  }
  return { ...(out as unknown as Omit<Config, "limits" | "hours">), limits: limits.limits, hours: hours.hours };
}

/** Why `dir` can't hold the runner's keys, or null when it can: a real directory of this user's, with no group or other bits. */
export function privateDirProblem(dir: string): string | null {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return `there is no runner directory at ${dir} (SMD-4089 makes it)`;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return `${dir} must be a directory, not a link`;
  if (st.uid !== process.getuid?.()) return `${dir} must be yours`;
  if ((st.mode & 0o077) !== 0) return `${dir} must be its owner's alone: chmod 700 it`;
  return null;
}

/** How the runner's files are opened: read-only, never through a link, and never waiting on a pipe. */
export const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * A file's text, opened by OPEN_FLAGS, and read only when it is a regular file of this user's, no larger than 64 KiB.
 * `secret` (a key): also one link, and no group or other bits at all; otherwise (the config) no group or other write
 * bit. Null when there is no file.
 */
export function readOwnedFile(path: string, secret: boolean): string | null {
  // A file renamed over while it was open (setup.ts installs a key by rename) shows no links: read the new one instead.
  for (let tries = 0; tries < 3; tries++) {
    const got = readOwnedOnce(path, secret);
    if (got !== REPLACED) return got;
  }
  throw new Error(`${path} was replaced three times while being read`);
}

/** What readOwnedOnce answers for a file renamed over while it was open (no links left). */
const REPLACED = Symbol("replaced");

function readOwnedOnce(path: string, secret: boolean): string | null | typeof REPLACED {
  let fd: number;
  try {
    fd = openSync(path, OPEN_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error(`${path} is a link: the runner reads only a regular file`);
    throw new Error(`${path} can't be opened (${code})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    if (st.uid !== process.getuid?.()) throw new Error(`${path} must be yours`);
    if (st.nlink === 0) return REPLACED;
    if (secret && st.nlink !== 1) throw new Error(`${path} has other links to it`);
    if (secret && (st.mode & 0o077) !== 0) throw new Error(`${path} can be read by others (mode ${(st.mode & 0o777).toString(8)}): chmod 600 it`);
    if (!secret && (st.mode & 0o022) !== 0) throw new Error(`${path} can be written by others (mode ${(st.mode & 0o777).toString(8)}): chmod go-w it`);
    if (st.size > 65_536) throw new Error(`${path} is too large to be what it should be`);
    const buf = Buffer.alloc(st.size);
    readSync(fd, buf, 0, st.size, 0);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** One of the runner's keys from its fixed file, or null when there is none; a value not of the key's shape is refused, never shown. */
export function readKey(dir: string, which: keyof typeof KEY_FILES): string | null {
  const path = join(dir, KEY_FILES[which]);
  const text = readOwnedFile(path, true);
  const value = text?.trim() ?? "";
  if (!value) return null;
  if (!KEY_SHAPES[which].test(value)) throw new Error(`${path} doesn't hold a ${which} key of the right shape (its value is not shown)`);
  return value;
}

/** Whether `ls -lde` output lists an access control entry (macOS): a line starting with a number and a colon. Modes alone miss one. */
export function hasAclEntry(lsOutput: string): boolean {
  return /^\s*\d+: /m.test(lsOutput);
}

// Untrusted text for a terminal, and on one line: guard.ts's (SMD-4325), under the names this module's callers know.
export { printable };
/** Untrusted text on one line, cut at `max` code points: guard.ts's shownText. */
export const shown = (s: string, max: number): string => shownText(s, max);

/** A function that writes "<a key>" for each of `secrets` wherever it appears in a text. */
export function masker(secrets: (string | null)[]): (text: string) => string {
  const present = secrets.filter((k): k is string => !!k);
  return (text) => present.reduce((out, k) => out.split(k).join("<a key>"), text);
}

const BACKSLASH = String.fromCharCode(92);

/** JSON whose strings carry no hidden code point raw: JSON.stringify escapes C0 controls, and this escapes the rest, astral ones as surrogate pairs. */
export function safeJson(value: unknown): string {
  let out = "";
  for (const ch of JSON.stringify(value, null, 2)) {
    if (HIDDEN_TEXT.test(ch) && (ch.codePointAt(0) ?? 0) > 0x1f) {
      for (let i = 0; i < ch.length; i++) out += `${BACKSLASH}u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return out;
}

/**
 * A command's `outDone` for a real stream: the stream ended, and its end waited for. A process that calls
 * `process.exit` right after `stream.write` loses what a pipe hasn't taken yet, with exit 0: on Bun 1.4.3, macOS
 * and Linux alike, 400,000 bytes written into a shell's pipe arrived as 64 to 128 KiB on stdout (up to 192 KiB on
 * stderr), the number the pipe's and the reader's, not Bun's (`| wc -c` 131,072, `| cat` 81,920, a reader that
 * sleeps first 65,536; SMD-5579). Ending the stream is what waits, for every write before it; the callback of an
 * empty write made after the output came back with it cut (SMD-5374 PR 2, review pass 1; SMD-5579 review pass 3).
 * `console.log` and `console.error` lost nothing in the same measurements, which no documentation of Bun's
 * promises: the commands that print through them have no wait. A reader that leaves early (`| head -1`) doesn't
 * hold the end: the command still exits, with 0 (measured on the Mac and on Linux). Used by live-run.ts (--states
 * and --plan) and report.ts.
 */
export const streamEnded = (stream: { end: (done: () => void) => unknown }): (() => Promise<void>) => () => new Promise<void>((done) => { stream.end(() => done()); });

/** What the dry run reads through: Linear, a command runner, fetch, and the keys it already read. */
export type Deps = {
  gql: Gql;
  run: Runner;
  fetch: Fetch;
  keys: { brain: string | null; github: string | null };
  /**
   * Where the runner keeps its run records and its claims' tokens, for the rework reads (SMD-5325): the dry run's main
   * gives it; the tick doesn't, so it reads nothing of rework (no tick takes a rework ticket until SMD-5328 wires the
   * round in).
   */
  rework?: { state: string; runnerDir: string };
  /**
   * Where the runner keeps its run records and its claims' tokens, to tell its own claims next door, which hold nothing
   * (SMD-5415, near.ts): the tick (tick.ts `selectionDeps`) and the dry run's main give it. Null, no claim next door is
   * the runner's; a claim reached through a settled ticket holds nothing all the same. Required, so a call that leaves
   * it out doesn't compile (review pass 1); null compiles too, so tick-check holds the tick's value by driving a whole
   * tick (review pass 4).
   */
  own: { state: string; runnerDir: string } | null;
  /**
   * Whether to list the Backlog tickets labelled `agent-ready` that no approval counts for (SMD-5000 PR 2a): the dry run's
   * main asks, for a person, and so does the tick, whose mirror takes the label off them (PR 2b, mirror.ts).
   */
  listLabelled?: boolean;
  /**
   * Whether to read whose words each ticket holds (SMD-5001 PR 3, text-provenance.ts): its text's class from the
   * brain, and a check of each GitHub source the class rests on unchecked. The dry run's main asks, for a person; the
   * tick doesn't, since the checks spend GitHub's limit and the runner counts an operator's approval alone until
   * SMD-5002, whose approvals read no provenance.
   */
  provenance?: boolean;
};
/**
 * The dry run's answer: every verdict, why claims or approvals couldn't be read (when they couldn't), the ticket a run
 * would take, the board its verdicts were read from and the approvals they were held to (the tick takes its tickets
 * from them, cut 3c-2b; SMD-5000 PR 2a). `labelled`, when asked for, is the tickets labelled `agent-ready` that no
 * approval counts for. `rework`, when it was read, is the rework rule's verdicts (SMD-5325) apart from those: nothing
 * else in the answer reads them. `provenance`, when asked for, is each ticket's text class and its GitHub sources'
 * checks (SMD-5001 PR 3), and `provenanceNote` why the reads stopped or how many tickets went unread; the selection
 * reads neither until SMD-5002.
 */
export type DryRun = { tickets: number; claimsNote: string | null; approvalsNote: string | null; taken: string | null; verdicts: Verdict[]; board: Board; approvals: ApprovalFacts; labelled?: string[]; labelledNote?: string; rework?: ReworkRead; provenance?: Record<string, { read: ProvenanceRead; checks: SourceCheck[] }>; provenanceNote?: string };

/**
 * Gathers the facts and applies the rule. Reads only: every request is a GET or a GraphQL query, and none follows a
 * redirect. The approvals come first (SMD-5000 PR 2a), and the board is the tickets they name; with none readable, no
 * ticket is read. Claims and pull requests are read only for the tickets that pass the hand-back, approval and board
 * checks, and a branch's PRs and the claimed neighbours (SMD-5137) only once claims can be read, since a run takes
 * nothing before then and each lookup spends GitHub's limit.
 */
export async function dryRun(cfg: Config, deps: Deps): Promise<DryRun> {
  const approvals = await readApprovalFacts(deps.fetch, cfg, deps.keys.brain, deps.own?.state ?? null);
  const approvalsNote = "unreadable" in approvals.read ? approvals.read.unreadable : null;
  const board = await readBoard(deps.gql, cfg, "unreadable" in approvals.read ? [] : approvals.read.tickets);
  const rules: Rules = { handedBackLabelId: board.handedBackLabelId };
  const candidates = board.tickets.filter((t) => firstVerdict(t, rules, approvals).reasons.length === 0).map((t) => t.identifier);
  const { facts: work, claimsNote } = await readWorkFacts(cfg, { run: deps.run, fetch: deps.fetch, brainKey: deps.keys.brain, githubToken: deps.keys.github }, candidates);
  // Only a ticket its own work leaves clear can be taken, so only those are asked (review pass 1). Claims that can't be
  // read hold every ticket, so then none is asked, and readNeighbours sends nothing for none.
  const clear = candidates.filter((id) => workReasons(id, work).length === 0);
  const near = await readNeighbours(deps.fetch, cfg, deps.keys.brain, clear);
  // Two kinds of live claim next door hold nothing (SMD-5415, near.ts): one reached through a settled ticket, and the
  // runner's own on a published run. The rule (select.ts) sees the read narrowed.
  const isOwn = deps.own ? await ownClaimsFrom(deps.own, [...near.values()], (keys) => readClaims(deps.fetch, cfg, deps.keys.brain, keys)) : () => false;
  const facts: Facts = { ...work, neighbours: (id) => narrowNeighbours(near.get(id) ?? { notRun: "the neighbours were not read" }, isOwn) };
  const verdicts = select(board.tickets, facts, rules, approvals);
  // The live claims next door that hold nothing, as notes in the brief's words, so the dry run's text and the tick's
  // log (for its candidates) show them, not the worker's brief alone (SMD-5415 review pass 2): five at most, the rest
  // counted. They come from the read before its narrowing, which takes them out.
  for (const v of verdicts) {
    const read = near.get(v.identifier);
    const passed = read ? (briefNeighbours(read, isOwn).passed ?? []) : [];
    if (passed.length === 0) continue;
    v.notes = [...(v.notes ?? []), ...passed.slice(0, 5).map((p) => `a live claim next door holds nothing (SMD-5415): ${p}`), ...(passed.length > 5 ? [`and ${passed.length - 5} more live claims next door that hold nothing`] : [])];
  }
  const out: DryRun = { tickets: board.tickets.length, claimsNote, approvalsNote, taken: verdicts.find((v) => v.take)?.identifier ?? null, verdicts, board, approvals };
  // With approvals unread, which labelled tickets no approval counts for is unknown, and the list would ask for an
  // approval the brain may not take (review pass 2): none is read.
  if (deps.listLabelled && approvalsNote === null) {
    const approved = new Set(verdicts.filter((v) => v.approval).map((v) => v.identifier));
    // A read for the mirror and a person, never the selection's: one that fails is a note, the verdicts stand, and the
    // mirror then takes no label off (SMD-5000 PR 2b review pass 1: it failed the tick's whole selection).
    try {
      out.labelled = (await readLabelled(deps.gql, cfg, board.initiativeId)).filter((id) => !approved.has(id));
    } catch (e) {
      out.labelledNote = `the labelled tickets couldn't be read: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    }
  }
  // Whose words each ticket holds (SMD-5001 PR 3), when asked: read after the selection and apart from it, which
  // reads none of it until SMD-5002. A read that fails is said under its ticket; GitHub's checks share one budget.
  if (deps.provenance && approvalsNote === null) {
    out.provenance = {};
    const budget = newBudget(deps.keys.github);
    // The ticket a run would take first, then the rest in the verdicts' order (review pass 1: past the cap the one taken
    // went unread).
    for (const v of [...verdicts].sort((a, b) => Number(b.take) - Number(a.take)).slice(0, PROVENANCE_TICKETS)) {
      // The text the approval binds, by its hashes, when the ticket passed on one; else board-sync's copy (review pass 1).
      const read = await readTextProvenance(deps.fetch, cfg, deps.keys.brain, v.identifier, v.approval ? { titleSha256: v.approval.titleSha256, descriptionSha256: v.approval.descriptionSha256 } : null);
      // A trusted text's sources alone are checked: no check makes an outside text trusted (review pass 1).
      out.provenance[v.identifier] = { read, checks: !("unreadable" in read) && read.class === "trusted" ? await checkSources(deps.fetch, cfg, deps.keys.github, read.unchecked, budget) : [] };
      // No REST URL, key or route for the brain, or a request that failed: no later read does better, so they stop (a hung
      // brain costs one time limit).
      if ("unreadable" in read && read.final) {
        out.provenanceNote = `whose words a ticket holds stopped after ${v.identifier}, as ${read.unreadable}`;
        break;
      }
    }
    if (out.provenanceNote === undefined && verdicts.length > PROVENANCE_TICKETS) out.provenanceNote = `whose words a ticket holds was read for the first ${PROVENANCE_TICKETS} tickets alone, of ${verdicts.length}`;
  }
  if (!deps.rework) return out;
  // After the selection, on its own reads, and apart from its answer. A rework read that fails says so in one note:
  // the selection's verdicts above still print (SMD-5325).
  try {
    out.rework = await readRework(cfg, { ...deps, ...deps.rework }, { readyLabelId: board.readyLabelId, handedBackLabelId: board.handedBackLabelId, initiativeId: board.initiativeId, work, candidates, claimsNote });
  } catch (e) {
    out.rework = { tickets: 0, note: `the rework reads failed: ${String((e as Error)?.message ?? e)}`, taken: null, verdicts: [] };
  }
  return out;
}

/** The rework section (SMD-5325), ahead of the approved tickets' verdicts: each rework ticket's verdict, its PR and its feedback counted, never quoted. */
function reworkLines(w: ReworkRead, readyTaken: string | null): string[] {
  const lines = ["Rework (SMD-5325): the runner's published draft PRs labelled agent-rework. Rounds are not built yet (SMD-5327), and no tick takes one until SMD-5328: this says what a round would take."];
  if (w.note) lines.push(`  ${shown(w.note, 300)}.`);
  else lines.push(`  ${w.tickets} ticket(s) labelled agent-rework in an open state.`);
  for (const v of w.verdicts) {
    lines.push(`  ${shown(v.identifier, 20).padEnd(10)} ${v.take ? "take" : "skip"}  ${shown(v.title, 120)}`);
    if (v.pr !== null) lines.push(`      PR ${v.pr}${v.feedback ? `; the feedback a round would be handed, counted: ${v.feedback.comments} comment(s), ${v.feedback.reviews} review(s), ${v.feedback.lines} line comment(s)` : ""}`);
    for (const why of v.reasons) lines.push(`      - ${shown(why, 300)}`);
    for (const note of v.notes) lines.push(`      note: ${shown(note, 300)}`);
  }
  if (w.taken) lines.push(`A rework round would take ${shown(w.taken, 20)}, ahead of ${readyTaken ? `${shown(readyTaken, 20)}, the approved ticket a run would take below` : "any approved ticket"}.`);
  else if (!w.note) lines.push(`A rework round would take nothing${w.tickets ? ": every rework ticket has a reason above" : ""}.`);
  return lines;
}

/**
 * What a run would run on, as its record keeps it (SMD-5250, record.ts `runner`), from the probe stamp at `stampPath`,
 * since a run is refused unless the stamp covers both (probes.ts `stampProblem`): the commit of the install the stamp
 * names, which a run starts from, and the Claude Code version it names. Each null when it can't be read, `notes` saying
 * why; and a note when `here`, the checkout this dry run is in, is not that install, since a hand-run dry run's own
 * checkout may be at another commit. Reads only: the stamp, opened as the config is, and git's `rev-parse` in the install.
 */
export type RunsOn = { commit: string | null; pinned: string | null; notes: string[] };
export async function runsOn(run: Runner, here: string, stampPath: string): Promise<RunsOn> {
  const notes: string[] = [];
  let stamp: unknown = null;
  try {
    const text = readOwnedFile(stampPath, false);
    if (text === null) notes.push(`there is no probe stamp at ${shown(stampPath, 200)}, so no install or Claude Code is stamped for a run yet`);
    else stamp = JSON.parse(text);
  } catch (e) {
    notes.push(`the probe stamp couldn't be read: ${shown((e as Error).message, 200)}`);
  }
  const named = isObject(stamp) ? stamp : null;
  const claude = named !== null && isObject(named.claude) ? named.claude : null;
  const pinned = claude !== null && typeof claude.version === "string" && claude.version.trim() !== "" ? shown(claude.version, 40) : null;
  if (named !== null && pinned === null) notes.push("the probe stamp names no Claude Code version");
  const install = named !== null && typeof named.install === "string" && named.install !== "" ? named.install : null;
  let commit: string | null = null;
  if (named !== null && install === null) notes.push("the probe stamp names no install");
  if (install !== null) {
    const at = await run(["git", ...GIT_SAFE, "-C", install, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], { cwd: "/" });
    if (at.code === 0 && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(at.stdout.trim())) commit = at.stdout.trim();
    else notes.push(`the install's commit couldn't be read in ${shown(install, 200)} (${at.code === 0 ? `git answered ${shown(at.stdout.trim(), 80)}` : shown(at.stderr.trim() || `exit ${at.code}`, 160)})`);
    if (install !== here) notes.push(`this dry run's checkout (${shown(here, 200)}) is not the stamp's install: a run starts from ${shown(install, 200)}`);
  }
  return { commit, pinned, notes };
}

/** The dry run's line for what a run would run on (`runsOn`), and a line for each note. */
export function runsOnLines(r: RunsOn): string[] {
  const install = r.commit === null ? "no install's commit read" : `the install at ${r.commit}`;
  const claude = r.pinned === null ? "no pinned Claude Code read" : `Claude Code ${r.pinned}, the probe stamp's`;
  return [`A run would run on ${install}, with ${claude}.`, ...r.notes.map((n) => `  note: ${shown(n, 300)}`)];
}

/** An approval a ticket passed on, in one line: who, with what kind of key, when, under what policy, and the copy's Linear time. */
export function approvalLine(a: TicketApproval): string {
  return `approved by ${shown(a.decider.name, 80)} (${shown(a.decider.kind ?? "no kind", 20)} key) at ${shown(a.approvedAt, 40)}, ${a.policy === null ? "under no policy" : `under the policy "${shown(a.policy, 100)}"`}${a.linearUpdatedAt ? `, of the text board-sync copied at Linear's ${shown(a.linearUpdatedAt, 40)}` : ""}`;
}

/** The dry run as text: a line per ticket, its reasons under it, and what a run would take, then what it would run on when read (`runsOn`). Untrusted text is shown on one line, made printable. */
export function render(r: DryRun, cfg: Config, on?: RunsOn): string {
  const lines = [
    "Agent runner, dry run (SMD-4087 cut 1): reads only, claims nothing, writes nothing.",
    ...(r.rework ? reworkLines(r.rework, r.taken) : []),
    r.approvalsNote ? `No ticket was read: the approvals in the brain, which name the tickets to read, can't be read.` : `${r.tickets} open ticket(s) with an open approval in the brain, in ${shown(cfg.team, 40)}'s projects of the initiative "${shown(cfg.initiative, 120)}".`,
  ];
  if (r.approvalsNote) lines.push(`Approvals can't be read: ${shown(r.approvalsNote, 300)}.`);
  if (r.claimsNote) lines.push(`Claims can't be read: ${shown(r.claimsNote, 300)}.`);
  if (r.provenance) lines.push("Whose words each ticket holds (SMD-5001) is read for a person, under each ticket: the selection reads none of it until SMD-5002, and an operator's approval reads none.");
  for (const v of r.verdicts) {
    lines.push(`  ${shown(v.identifier, 20).padEnd(10)} ${v.take ? "take" : "skip"}  ${shown(v.title, 120)}`);
    if (v.approval) lines.push(`      ${approvalLine(v.approval)}`);
    for (const why of v.reasons) lines.push(`      - ${shown(why, 300)}`);
    for (const note of v.notes ?? []) lines.push(`      note: ${shown(note, 300)}`);
    const p = r.provenance?.[v.identifier];
    if (p) for (const l of provenanceLines(p.read, p.checks)) lines.push(`      ${shown(l, 400)}`);
  }
  if (r.provenanceNote) lines.push(`Provenance: ${shown(r.provenanceNote, 300)}.`);
  lines.push(r.taken ? `A run would take ${shown(r.taken, 20)}.` : `A run would take nothing${r.approvalsNote ? ", since approvals can't be read" : r.claimsNote ? ", since claims can't be read" : r.tickets ? ": every ticket has a reason above" : ""}.`);
  if (r.labelledNote) lines.push(`${shown(r.labelledNote, 300)}.`);
  if (r.labelled !== undefined && !r.approvalsNote) {
    // What a tick would mirror onto agent-ready (SMD-5000 PR 2b, mirror.ts): the dry run writes none of it.
    const plan = mirrorPlan(r);
    if (plan.add.length || plan.remove.length) lines.push(`A tick with its gates open would mirror the approvals onto ${READY_LABEL} (the dry run writes nothing): ${plan.add.length ? `put it on ${plan.add.map((a) => shown(a.identifier, 20)).join(", ")}` : ""}${plan.add.length && plan.remove.length ? "; " : ""}${plan.remove.length ? `take it off ${plan.remove.slice(0, 30).map((id) => shown(id, 20)).join(", ")}, each once its own reads still find no approval that counts` : ""}, ${MIRROR_TICKETS} tickets a tick at most.`);
  }
  if (r.labelled?.length) lines.push(`Labelled ${READY_LABEL} with no approval that counts, so not taken (the label approves nothing since SMD-5000; approve_ticket does): ${r.labelled.slice(0, 30).map((id) => shown(id, 20)).join(", ")}${r.labelled.length > 30 ? `, and ${r.labelled.length - 30} more` : ""}.`);
  if (on) lines.push(...runsOnLines(on));
  return lines.join("\n");
}

/** Bun.spawn's shape, the part used: a stub stands in for it in the self-check. */
export type SpawnImpl = (cmd: string[], opts: { stdout: "pipe"; stderr: "pipe"; env: Record<string, string>; cwd?: string }) => { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void };

/** Runs a command with gitEnv's environment (never the caller's), in the directory given, and ends it after `timeoutMs`. */
export function spawner(home: string, spawnImpl: SpawnImpl, timeoutMs = 60_000): Runner {
  return async (cmd, opts) => {
    const p = spawnImpl(cmd, { stdout: "pipe", stderr: "pipe", env: gitEnv(home), ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    try {
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: await p.exited, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** fetch with SAFE_REQUEST's options over whatever a caller passes: Linear's client, and every reader, are handed this. */
export function noRedirect(fetchImpl: Fetch): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => fetchImpl(String(url), { ...init, ...SAFE_REQUEST })) as typeof fetch;
}

/** Everything the dry run takes from its process, so the self-check can run the whole of it on stubs. */
export type Io = {
  argv: string[];
  env: Record<string, string | undefined>;
  runnerDir: string;
  /** The home a `~/` in the config means. */
  home: string;
  /** Where the temporary home git runs with is made, and removed again. */
  tmpRoot: string;
  platform: string;
  /** The flags Bun was started with (process.execArgv): START_FLAGS must be among them. */
  execArgv: string[];
  /** The working directory a relative --config is read from. */
  cwd: string;
  fetch: Fetch;
  spawnImpl: SpawnImpl;
  out: (s: string) => void;
  err: (s: string) => void;
};

/**
 * The dry run from its arguments to its exit code. Bun's start, the environment, the runner's directory, the config
 * and every key, on macOS with their access lists, are checked before any request; then the facts are read and the
 * verdicts printed, with "<a key>" in place of any key's value an answer carried. 0 once printed, 1 when a read
 * fails, 2 for anything refused.
 */
export async function main(io: Io): Promise<number> {
  const refuse = (message: string): number => {
    io.err(`dry-run: ${shown(message, 400)}`);
    return 2;
  };
  const opts = parseArgs(io.argv);
  if (opts.error) return refuse(opts.error);
  if (opts["--self-check"]) return selfCheck();
  if (opts["--help"]) {
    io.out(`${START} [--config <path>] [--json] | bun scripts/agent-runner/dry-run.ts --self-check   (the README beside this script has the config)`);
    return 0;
  }
  const flags = startFlagsProblem(io.execArgv);
  if (flags) return refuse(flags);
  const risky = riskyEnv(io.env);
  if (risky.length) return refuse(`the environment sets ${risky.join(", ")}, which could reroute a request, change what TLS trusts, log headers or load code: unset it for the run`);
  const dirProblem = privateDirProblem(io.runnerDir);
  if (dirProblem) return refuse(dirProblem);
  const configPath = resolve(io.cwd, typeof opts["--config"] === "string" ? opts["--config"] : join(io.runnerDir, "config.json"));
  let cfg: Config;
  let keys: { linear: string | null; brain: string | null; github: string | null };
  try {
    const text = readOwnedFile(configPath, false);
    if (text === null) return refuse(`no config at ${configPath}: the README beside this script says what it holds`);
    const parsed = parseConfig(text, io.home);
    if ("error" in parsed) return refuse(`${configPath}: ${parsed.error}`);
    cfg = parsed;
    keys = { linear: readKey(io.runnerDir, "linear"), brain: readKey(io.runnerDir, "brain"), github: readKey(io.runnerDir, "github") };
  } catch (e) {
    return refuse((e as Error).message);
  }
  if (!keys.linear) return refuse(`there is no Linear key at ${join(io.runnerDir, KEY_FILES.linear)} (SMD-4089 gives the runner its own)`);
  const mask = masker([keys.linear, keys.brain, keys.github]);
  const home = mkdtempSync(join(io.tmpRoot, "agent-runner-git-"));
  try {
    const run = spawner(home, io.spawnImpl);
    if (io.platform === "darwin") {
      const paths = [io.runnerDir, configPath, ...Object.values(KEY_FILES).map((f) => join(io.runnerDir, f))].filter((p) => {
        try {
          lstatSync(p);
          return true;
        } catch {
          return false;
        }
      });
      const ls = await run(["/bin/ls", "-lde", ...paths], { cwd: "/" });
      if (ls.code !== 0) return refuse(`the access control lists of the runner's files can't be read (ls exited ${ls.code})`);
      if (hasAclEntry(ls.stdout)) return refuse("an access control list is on the runner's directory, config or a key, and one can grant what the mode doesn't: remove it (chmod -N)");
    }
    const safeFetch = noRedirect(io.fetch);
    const result = await dryRun(cfg, { gql: linearClient(keys.linear, safeFetch, { timeoutMs: TIME_LIMITS.linear }), run, fetch: safeFetch, keys: { brain: keys.brain, github: keys.github }, rework: { state: DEFAULT_STATE(io.home), runnerDir: io.runnerDir }, own: { state: DEFAULT_STATE(io.home), runnerDir: io.runnerDir }, listLabelled: true, provenance: true });
    // The board the verdicts were read from, and the approvals they were held to, are for the tick (cut 3c-2b, SMD-5000
    // PR 2a): neither --json nor the text prints them. Each verdict carries the approval it passed on, and the approvals'
    // functions would read as nothing in JSON (review pass 2).
    const { board: _board, approvals: _approvals, ...shown } = result;
    // What a run would run on (SMD-5250). The stamp's name is probes.ts's, imported here alone: the tick, which imports
    // this module for dryRun, needs none of probes.ts.
    const { STAMP_FILE } = await import("./probes.ts");
    const on = await runsOn(run, realpathSync(fileURLToPath(new URL("../..", import.meta.url))), join(DEFAULT_STATE(io.home), STAMP_FILE));
    const masked = JSON.parse(mask(JSON.stringify({ ...shown, runsOn: on }))) as Omit<DryRun, "board" | "approvals"> & { runsOn: RunsOn };
    io.out(opts["--json"] ? safeJson(masked) : render({ ...masked, board: result.board, approvals: result.approvals }, cfg, masked.runsOn));
    return 0;
  } catch (e) {
    io.err(`dry-run: a read failed: ${shown(mask((e as Error).message), 400)}`);
    return 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ── Self-check: every rule and reader on fixtures, offline ─────────────────────────────────────────────────────

const MAINTAINER = "0f0e0d0c-0b0a-4908-8706-050403020100";
const RULES: Rules = { handedBackLabelId: "L-back" };
const T0 = "2026-11-02T00:00:00.000Z";
/** A ticket on the ready board; its text's hashes follow its title (and an empty description) unless given. */
const ticket = (over: Partial<Ticket> = {}): Ticket => {
  const t = {
    identifier: "SMD-100", title: "A low-level ticket", priority: 3, createdAt: "2026-11-01T00:00:00.000Z", stateType: "backlog", stateName: "Backlog",
    assigneeId: null, delegateId: null, labelIds: [], history: [], historyComplete: false, blockers: [], blockersComplete: true, ...over,
  };
  return { ...t, titleSha256: over.titleSha256 ?? sha256Text(t.title), descriptionSha256: over.descriptionSha256 !== undefined ? over.descriptionSha256 : sha256Text("") };
};
/** The runner's own key's agent id, as `/v1/whoami` names it, and an operator's. */
const OWN_AGENT = "a0000000-0000-4000-8000-00000000000a";
const OPERATOR_AGENT = "b0000000-0000-4000-8000-00000000000b";
/** An open, live approval of SMD-100's text by an operator key, at T0 (SMD-5000). */
const approval = (over: Partial<TicketApproval> = {}): TicketApproval => ({
  id: "ap-1", seq: 1, ticket: "SMD-100", titleSha256: sha256Text("A low-level ticket"), descriptionSha256: sha256Text(""), linearUpdatedAt: T0, policy: null, reasons: null,
  decider: { name: "maintainer-operator", agentId: OPERATOR_AGENT, kind: "operator" }, approvedAt: T0, live: true, notLive: null, matchesCopy: null, ...over,
});
/** The approval facts: these approvals by ticket, and each ticket's last run (none, unless given). */
const approvalsOf = (list: TicketApproval[], lastRun: ApprovalFacts["lastRun"] = () => null): ApprovalFacts => ({
  read: { ownAgentId: OWN_AGENT, tickets: [...new Set(list.map((a) => a.ticket))], of: (id) => list.filter((a) => a.ticket.toUpperCase() === id.toUpperCase()) },
  lastRun,
});
/** Every ticket given approved, by an operator, of its own text. */
const approvedAll = (ts: Ticket[]): ApprovalFacts => approvalsOf(ts.map((t, i) => approval({ id: `ap-${i}`, seq: i + 1, ticket: t.identifier, titleSha256: t.titleSha256, descriptionSha256: t.descriptionSha256 ?? "" })));
/** select over tickets every one of which is approved: the rule's other checks alone decide. */
const sel = (ts: Ticket[], f: Facts): Verdict[] => select(ts, f, RULES, approvedAll(ts));
const claim = (over: Partial<Claim> = {}): Claim => ({ id: "c1", issue: "SMD-100", piece: null, holder: "codex", label: "codex@laptop michaelharris/smd-100-x", state: "live", expiresAt: "2026-11-07T00:00:00.000Z", ...over });
const facts = (over: Partial<Facts> = {}, claims: ClaimsRead = { claims: [], truncated: false }, prs: Record<string, BranchPrs> = {}): Facts => ({
  branches: [], worktrees: [], openPrs: [], trustedAuthors: ["mharris-sgymd"], claims: () => claims, prsOfBranch: (b) => prs[b] ?? null, ...over,
});
const merged = (head: string): BranchPrs => ({ open: false, merged: true, closedHeads: [head] });
const closed = (head: string): BranchPrs => ({ open: false, merged: false, closedHeads: [head] });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const throws = async (f: () => unknown, has: string, hasNot?: string): Promise<boolean> => {
  try {
    await f();
    return false;
  } catch (e) {
    const m = (e as Error).message;
    return m.includes(has) && (hasNot === undefined || !m.includes(hasNot));
  }
};
const stream = (s: string) => new Response(s).body as ReadableStream<Uint8Array>;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
/** The queries as last reviewed. A stub can't tell a field the query no longer selects, so a change to a query must change its hash here. */
const QUERY_HASHES = {
  board: "d3e265a89c25922684e69f7d7772d5d12a9856cf6b78a15eb8afe8b4b2ae63f2",
  initiative: "99b069c290b70b50aa83a40d0c104e3e97f5e8579685c8894777e3bc39148901",
  labels: "1ea985ef8b6ff599efda4133e00676ad274582dceaab500c2219dceb821f3460",
  /** SMD-5325: a PR's feedback from GitHub's GraphQL API, each kind's `bodyHTML` since SMD-5327 PR 2b-2, its latest closes and reopens since PR 2c-3b. The rework board is BOARD_QUERY with its own label (review pass 5). */
  feedback: "25c0810dd3c8fdf6ccf532f8cd8a9a203d381f947c04ed73616e09f20844fff3",
  /** SMD-5325 review pass 2: the agent-rework label by name, the team's or the workspace's. */
  reworkLabel: "6c9b55d3427343004137445b340dac9c3891067338de8119a8231f2580017141",
};

async function selfCheck(): Promise<number> {
  /** An empty board, for a DryRun built by hand to render. */
  const NO_BOARD: DryRun["board"] = { readyLabelId: "", handedBackLabelId: "", tickets: [], initiativeId: "" };
  /** No approval at all, for a DryRun built by hand to render. */
  const NO_APPROVALS: ApprovalFacts = approvalsOf([]);
  /**
   * A runner state with no runs and no claim tokens (SMD-5000 PR 2a): the approval check reads its last runs (none),
   * and the neighbour rule finds none of the runner's own claims there, as with no records at all.
   */
  const noRecords = mkdtempSync(join(tmpdir(), "agent-runner-norecords-"));
  const NO_RECORDS = { state: noRecords, runnerDir: noRecords };
  let passed = 0;
  let failed = 0;
  /** One case. Its check runs inside, so a throw fails this case by name and the cases after it still run. */
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${shown(String((e as Error)?.message ?? e), 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };
  /** A group of cases. A throw in its setup fails the group by name, and the next group still runs. */
  const section = async (name: string, body: () => Promise<void>): Promise<void> => {
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: its setup threw (${shown(String((e as Error)?.message ?? e), 160)})`);
    }
  };
  const chr = (cp: number) => String.fromCodePoint(cp);
  const esc = chr(0x1b);
  const base = { initiative: "Initiative", maintainerLinearId: MAINTAINER, mainCheckout: "~/src/repo" };
  const conf = (over: Record<string, unknown>) => parseConfig(JSON.stringify({ ...base, ...over }), "/home/x");
  const cfg = conf({ restUrl: "http://127.0.0.1:8010/api", githubAppId: "123456", githubAppInstallationId: "7890", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "4242" }) as Config;
  const noUrl = conf({}) as Config;
  const issue = (over: Record<string, unknown> = {}) => ({
    identifier: "SMD-9", title: "t", priority: 2, createdAt: "2026-11-01T00:00:00.000Z", state: { name: "Backlog", type: "backlog" }, assignee: null, delegate: null, labelIds: ["L-ready"],
    inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] as unknown[] },
    history: { pageInfo: { hasNextPage: false }, nodes: [{ createdAt: T0, updatedAt: T0, actorId: MAINTAINER, botActor: null, addedLabelIds: ["L-ready"], updatedDescription: false, toTitle: null }] as unknown[] },
    ...over,
  });

  /** Linear's answer to the initiative, labels or board query: the initiative, both labels, and one page of `nodes`. */
  const linearData = (query: string, nodes: unknown[]) =>
    query.includes("initiatives(")
      ? { initiatives: { nodes: [{ id: "i", name: "Initiative" }] } }
      : query.includes("issueLabels")
        ? { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }] } }
        : query === APPROVED_QUERY
          ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: nodes.map((n) => ({ description: "", ...(n as object) })) } }
          : { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };

  /**
   * The stable brain's approvals for a whole dry run on stubs (SMD-5000 PR 2a): `/v1/whoami` names the runner's agent,
   * and `/v1/approvals` holds an operator's approval of each node's text (its title, its description or none). Null for
   * any other URL, so a stub goes on to its own routes.
   */
  const approvalsAnswer = (u: string, nodes: { identifier?: unknown; title?: unknown; description?: unknown }[]): Response | null => {
    if (u === "http://127.0.0.1:8010/api/v1/whoami") return json({ name: "agent-runner", scope: "read", agentId: OWN_AGENT });
    if (u !== "http://127.0.0.1:8010/api/v1/approvals") return null;
    const rows = nodes.map((n, i) => ({
      id: `ap-${i}`, seq: i + 1, ticket: String(n.identifier ?? "SMD-9"), titleSha256: sha256Text(String(n.title ?? "t")), descriptionSha256: sha256Text(typeof n.description === "string" ? n.description : ""),
      textCopiedAt: T0, linearUpdatedAt: T0, policy: null, reasons: null, decider: { name: "maintainer-operator", agentId: OPERATOR_AGENT, kind: "operator", declared: false },
      approvedAt: T0, closedAt: null, closeReason: null, closedBy: null, withdrawnBy: null, live: true, notLive: null, matchesCopy: true,
    }));
    return json({ ticket: null, approvals: rows, truncated: false, nextBeforeSeq: null });
  };

  await section("options and config", async () => {
    await ok(() => parseArgs(["--config", "a.json", "--json"])["--config"] === "a.json" && parseArgs(["--config=b.json"])["--config"] === "b.json", "values by space and by =");
    await ok(() => !!parseArgs(["--configs", "x"]).error && !!parseArgs(["--config"]).error && !!parseArgs(["--json=1"]).error && !!parseArgs(["constructor"]).error && !!parseArgs(["constructor", "x"]).error && !!parseArgs(["toString"]).error, "an unknown option, a missing value, a flag with a value and a prototype name, with a value or without, are refused");
    const good = conf({});
    await ok(() => !("error" in good) && good.mainCheckout === "/home/x/src/repo" && good.team === "SMD" && good.repo === "MHarris-SgyMd/OB1" && good.restUrl === null && good.githubAppId === null && good.githubAppInstallationId === null && good.githubAppSlug === null && good.githubAppBotUserId === null && good.initiative === "Initiative" && good.maintainerLinearId === MAINTAINER, "a config fills its defaults and expands a ~/ path");
    await ok(() => ["initiative", "maintainerLinearId", "mainCheckout"].every((k) => {
      const c: Record<string, unknown> = { ...base };
      delete c[k];
      const r = parseConfig(JSON.stringify(c), "/h");
      return "error" in r && r.error.includes(k);
    }) && "error" in conf({ extra: 1 }) && "error" in conf({ readyLabel: "Bug" }) && "error" in conf({ linearKeyFile: "/x" }), "each required key is required, and unknown ones are refused: the labels and key paths are not config");
    const minimal = `"initiative": "I", "maintainerLinearId": "${MAINTAINER}", "mainCheckout": "/r"`;
    await ok(() => "error" in parseConfig(`{"constructor": "x", ${minimal}}`, "/h") && "error" in parseConfig(`{"__proto__": {"x": 1}, ${minimal}}`, "/h") && "error" in parseConfig(`{"toString": "x", ${minimal}}`, "/h") && !("error" in parseConfig(`{${minimal}}`, "/h")), "a prototype name is no config key");
    // config.json's limits (SMD-4963): optional, today's values without them, each bad one refusing the config by name.
    await ok(() => { const r = conf({}); return !("error" in r) && r.limits.workerUsd === 10 && r.limits.reviewUsd === 3 && r.limits.runsPerDay === 3 && r.limits.usdPerDay === 40; }, "a config with no limits holds today's: $10 a worker, $3 a review, 3 runs and $40 a day");
    await ok(() => { const r = conf({ limits: { runsPerDay: 6, usdPerDay: 80 } }); return !("error" in r) && r.limits.runsPerDay === 6 && r.limits.usdPerDay === 80 && r.limits.workerUsd === 10; }, "limits sets the keys it gives, the rest today's");
    await ok(() => { const r = conf({ limits: { workerUsd: 0 } }); return "error" in r && r.error.includes("limits.workerUsd"); }, "a bad limit refuses the config, naming the setting");
    await ok(() => { const r = conf({ limits: null }); return "error" in r && r.error.includes("limits must be an object"); }, "a limits that isn't an object is refused");
    // config.json's hours (SMD-4962): optional, the default without them, each bad one refusing the config by name.
    await ok(() => { const r = conf({}); return !("error" in r) && r.hours.from === "09:00" && r.hours.to === "16:00" && r.hours.timeZone === "America/Chicago" && r.hours.days.length === 5; }, "a config with no hours holds the default: weekdays, 09:00 to 16:00 Central");
    await ok(() => { const r = conf({ hours: { to: "22:00" } }); return !("error" in r) && r.hours.to === "22:00" && r.hours.from === "09:00" && r.limits.runsPerDay === 3; }, "hours sets the keys it gives, the rest the default's");
    await ok(() => { const r = conf({ hours: { days: [] } }); return "error" in r && r.error.includes("hours.days"); }, "bad hours refuse the config, naming the setting");
    await ok(() => { const r = conf({ extra: 1 }); return "error" in r && r.error.includes("limits"); }, "an unknown key's refusal names limits among the keys the runner knows");
    const secretName = parseConfig(`{"lin_api_${"s".repeat(20)}": 1, ${minimal}}`, "/h");
    await ok(() => "error" in secretName && !secretName.error.includes("lin_api_") && secretName.error.includes("1 key(s)"), "an unknown key is counted, not named");
    const notJson = parseConfig("lin_api_" + "s".repeat(20), "/h");
    await ok(() => "error" in notJson && notJson.error === "the config is not JSON", "a config that is no JSON is refused without echoing what it held");
    await ok(() => ["not a repo", "../..", "a b/c", "a/b/c", "a/", "/b"].every((r) => "error" in conf({ repo: r })) && "error" in conf({ team: 7 }) && "error" in conf({ mainCheckout: "  " }) && !("error" in conf({ repo: "a-b.c_d/e-f.g_h" })), "a bad repo, a dot segment, a non-string and a blank value are refused, and a repo of the allowed characters is taken");
    const badRepo = conf({ repo: "evil/../x" });
    await ok(() => "error" in badRepo && !badRepo.error.includes("evil"), "a refused repo isn't echoed");
    await ok(() => "error" in conf({ maintainerLinearId: "<the maintainer's Linear user id>" }) && "error" in conf({ maintainerLinearId: "u1" }) && !("error" in conf({ maintainerLinearId: MAINTAINER.toUpperCase() })), "the maintainer's id must be a Linear user id, a UUID");
    // SMD-5325: the maintainer's GitHub login, optional (a config from before it still loads), a login or refused.
    const noLogin = conf({});
    await ok(() => !("error" in noLogin) && noLogin.maintainerGithubLogin === null, "maintainerGithubLogin is optional: a config without it loads, with none (SMD-5325)");
    const login = conf({ maintainerGithubLogin: "MHarris-SgyMd" });
    await ok(() => !("error" in login) && login.maintainerGithubLogin === "MHarris-SgyMd", "a GitHub login is taken as given");
    await ok(() => ["<the maintainer's GitHub login>", "a b", "-x", "x".repeat(40), "@me", "x[bot]", ""].every((v) => "error" in conf({ maintainerGithubLogin: v })) && "error" in conf({ maintainerGithubLogin: 7 }), "a placeholder, or anything GitHub wouldn't take as a login, is refused");
    await ok(() => ["x-", "a--b", "x".repeat(39)].every((v) => !("error" in conf({ maintainerGithubLogin: v }))), "an older account's trailing or doubled hyphen is a login, as github.ts reads one (review pass 2)");
    const appLogin = conf({ githubAppId: "123456", githubAppInstallationId: "7890", githubAppSlug: "ob1-agent-runner", maintainerGithubLogin: "OB1-Agent-Runner" });
    await ok(() => "error" in appLogin && appLogin.error.includes("the App's own login"), "the App's own login, whatever its case, is refused as the maintainer's (review pass 3)");
    const app = { githubAppId: "123456", githubAppInstallationId: "7890", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "4242" };
    const withApp = conf(app);
    await ok(() => !("error" in withApp) && withApp.githubAppId === "123456" && withApp.githubAppInstallationId === "7890" && withApp.githubAppSlug === "ob1-agent-runner" && withApp.githubAppBotUserId === "4242", "the App's id, installation, slug and bot user id are read");
    await ok(() => ["githubAppId", "githubAppInstallationId", "githubAppSlug"].every((k) => { const r = conf({ ...app, [k]: null }); return "error" in r && r.error.includes("all three"); }), "the App's three keys come together: one missing is refused");
    await ok(() => { const old = conf({ ...app, githubAppBotUserId: null }); return !("error" in old) && old.githubAppBotUserId === null && "error" in conf({ githubAppBotUserId: "4242" }); }, "the bot user's id may be missing beside the three (a config from before it), but never without them");
    await ok(() => ["0", "12a", "-1", "1".repeat(17)].every((v) => "error" in conf({ ...app, githubAppId: v })) && "error" in conf({ ...app, githubAppInstallationId: "x" }) && ["0", "x", "4242[bot]"].every((v) => "error" in conf({ ...app, githubAppBotUserId: v })) && ["Bad", "a b", "-a", "a-", "a/b", "a[bot]"].every((v) => "error" in conf({ ...app, githubAppSlug: v })), "an id that isn't a number, or a slug that isn't one, is refused");
    const nulls = conf({ githubAppSlug: null, restUrl: null });
    await ok(() => !("error" in nulls) && nulls.githubAppSlug === null && nulls.restUrl === null && "error" in conf({ initiative: null }) && "error" in conf({ team: null }), "null is taken for a key whose default is null, and refused for any other");
    const url = (u: string) => conf({ restUrl: u });
    const okUrl = url("http://127.0.0.1:8010/api/");
    await ok(() => !("error" in okUrl) && okUrl.restUrl === "http://127.0.0.1:8010/api" && !("error" in url("https://brain.example.com/api")) && !("error" in url("http://localhost:8010/api")) && !("error" in url("http://[::1]:8010/api")), "a loopback http URL and an https one are taken, the trailing slash dropped");
    await ok(() => ["http://127.0.0.1:8010/api?key=x", "http://u:p@127.0.0.1/api", "http://127.0.0.1/api#f", "file:///etc", "ftp://127.0.0.1/api", "http://10.0.0.5:8010/api", "not a url"].every((u) => "error" in url(u)), "a URL with a query, credentials or a fragment, a non-http URL, plain http off loopback, and no URL are refused");
  });

  await section("the environment and access lists", async () => {
    const mustCatch = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "SOCKS_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_OPTIONS", "SSL_CERT_FILE", "SSL_CERT_DIR", "BUN_CONFIG_VERBOSE_FETCH", "BUN_OPTIONS", "BUN_INSPECT", "BUN_INSPECT_PRELOAD", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"];
    await ok(() => mustCatch.every((k) => riskyEnv({ [k]: "x" }).join() === k), "each proxy, TLS, logging and code-loading setting is caught: Bun's, Node's, OpenSSL's, the loader's and every proxy");
    await ok(() => riskyEnv({ PATH: "/bin", HOME: "/h", LANG: "C", NO_PROXY: "*", no_proxy: "*", BUN_INSTALL: "/b", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HTTP_PROXY: "" }).length === 0 && riskyEnv({ BUN_RUNTIME_TRANSPILER_CACHE_PATH: "/tmp/c" }).join() === "BUN_RUNTIME_TRANSPILER_CACHE_PATH" && riskyEnv({ SSL_CERT_FILE: "/x", BUN_OPTIONS: "y" }).join() === "BUN_OPTIONS,SSL_CERT_FILE", "Bun's install path, the no-proxy list, the transpiler cache turned off and empty values pass, and the rest are named in order");
    await ok(() => hasAclEntry("drwx------+ 2 me staff 64 Nov 6 /d\n 0: group:everyone allow list,search\n") && hasAclEntry("-rw-------+ 1 me staff 65 /k\n 12: user:x deny read\n") && !hasAclEntry("drwx------  2 me staff 64 Nov 6 /d\n-rw-------  1 me staff 65 Nov 6 /d/brain.key\n"), "an access list entry in ls -lde's output is found, whatever it allows or denies, and plain modes aren't one");
  });

  await section("files and keys", async () => {
    const flagsOk = (OPEN_FLAGS & constants.O_NOFOLLOW) !== 0 && (OPEN_FLAGS & constants.O_NONBLOCK) !== 0 && (OPEN_FLAGS & (constants.O_WRONLY | constants.O_RDWR)) === 0;
    await ok(() => flagsOk, "the runner's files are opened read-only, never through a link and never waiting on a pipe");
    const dir = mkdtempSync(join(tmpdir(), "agent-runner-check-"));
    try {
      chmodSync(dir, 0o700);
      await ok(() => privateDirProblem(dir) === null, "a private directory of the user's holds keys");
      const open = join(dir, "open");
      mkdirSync(open, { mode: 0o755 });
      chmodSync(open, 0o755);
      const groupDir = join(dir, "group");
      mkdirSync(groupDir, { mode: 0o750 });
      chmodSync(groupDir, 0o750);
      const linkedDir = join(dir, "linked");
      symlinkSync(dir, linkedDir);
      const plainFile = join(dir, "plain-file");
      writeFileSync(plainFile, "x");
      await ok(() => (privateDirProblem(open) ?? "").includes("chmod 700") && (privateDirProblem(groupDir) ?? "").includes("chmod 700") && (privateDirProblem(linkedDir) ?? "").includes("not a link") && (privateDirProblem(plainFile) ?? "").includes("not a link") && (privateDirProblem(join(dir, "none")) ?? "").includes("no runner directory"), "an open directory, one its group can read, a link, a file and a missing one hold none");
      const brain = "ab".repeat(32);
      const keyFile = join(dir, "brain.key");
      writeFileSync(keyFile, `${brain}\n`, { mode: 0o600 });
      chmodSync(keyFile, 0o600);
      await ok(() => readKey(dir, "brain") === brain && readKey(dir, "linear") === null, "a key of its shape is read, and a missing one is no key");
      writeFileSync(join(dir, "linear.key"), "not-a-linear-key-but-a-secret\n", { mode: 0o600 });
      await ok(() => throws(() => readKey(dir, "linear"), "right shape", "not-a-linear-key"), "a value not of the key's shape is refused, and the message doesn't show it");
      rmSync(join(dir, "linear.key"));
      chmodSync(keyFile, 0o644);
      await ok(() => throws(() => readKey(dir, "brain"), "chmod 600"), "a key others can read is refused");
      chmodSync(keyFile, 0o640);
      await ok(() => throws(() => readKey(dir, "brain"), "chmod 600"), "a key its group can read is refused");
      chmodSync(keyFile, 0o400);
      await ok(() => readKey(dir, "brain") === brain, "a key only its owner can read, read-only, is read");
      chmodSync(keyFile, 0o600);
      linkSync(keyFile, join(dir, "brain.hard"));
      await ok(() => throws(() => readKey(dir, "brain"), "other links"), "a key with another hard link is refused");
      rmSync(join(dir, "brain.hard"));
      writeFileSync(join(dir, "big.key"), "x".repeat(70_000), { mode: 0o600 });
      await ok(() => throws(() => readOwnedFile(join(dir, "big.key"), true), "too large"), "a file larger than a key or a config can be is refused");
      const elsewhere = join(dir, "elsewhere");
      writeFileSync(elsewhere, `${brain}\n`, { mode: 0o600 });
      rmSync(keyFile);
      symlinkSync(elsewhere, keyFile);
      await ok(() => throws(() => readKey(dir, "brain"), "is a link"), "a key that is a link is refused, not followed");
      rmSync(keyFile);
      mkdirSync(keyFile);
      await ok(() => throws(() => readKey(dir, "brain"), "not a regular file"), "a key that is a directory is refused");
      rmSync(keyFile, { recursive: true });
      if (flagsOk) {
        const fifo = Bun.spawnSync(["/usr/bin/mkfifo", keyFile]);
        await ok(async () => fifo.exitCode === 0 && (await throws(() => readKey(dir, "brain"), "not a regular file")), "a key that is a pipe is refused without waiting on it");
      } else await ok(() => false, "a key that is a pipe is refused without waiting on it (not run: the open flags would wait on it)");
      const cfgFile = join(dir, "config.json");
      writeFileSync(cfgFile, "{}", { mode: 0o644 });
      chmodSync(cfgFile, 0o644);
      await ok(() => readOwnedFile(cfgFile, false) === "{}", "a config others can read, but not write, is read");
      chmodSync(cfgFile, 0o664);
      await ok(() => throws(() => readOwnedFile(cfgFile, false), "written by others"), "a config its group can write is refused");
      chmodSync(cfgFile, 0o666);
      await ok(() => throws(() => readOwnedFile(cfgFile, false), "written by others"), "a config others can write is refused");
      chmodSync(cfgFile, 0o644);
      linkSync(cfgFile, join(dir, "config.hard"));
      await ok(() => readOwnedFile(cfgFile, false) === "{}", "a config with another hard link is read: only a key must have one link");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await ok(() => KEY_SHAPES.linear.test("lin_api_" + "A1b2".repeat(10)) && KEY_SHAPES.linear.test("lin_oauth_" + "c".repeat(20)) && KEY_SHAPES.github.test("ghp_" + "a".repeat(36)) && KEY_SHAPES.github.test("github_pat_" + "b_".repeat(20)) && !KEY_SHAPES.brain.test("AB".repeat(32)) && !KEY_SHAPES.linear.test("lin_api_short") && !KEY_SHAPES.linear.test(`lin_api_${"a".repeat(20)}\nX-Evil: 1`), "the key shapes: Linear's, GitHub's, and the brain's lowercase hex, with no room for a second header line");
  });

  await section("untrusted text on a terminal and in the JSON", async () => {
    const hidden = [0x1b, 0x07, 0x7f, 0x9b, 0x202e, 0x2066, 0x2028, 0x2029, 0x200b, 0xfeff, 0x00ad, 0x3164, 0x115f, 0xffa0, 0xfe0f, 0x2800, 0xe000, 0x0378, 0xe0041, 0xf0000];
    const hostile = `ok ${hidden.map(chr).join("x")}\n  SMD-999    take  forged`;
    const shownText = printable(hostile);
    await ok(() => hidden.every((cp) => !shownText.includes(chr(cp)) && shownText.includes(`<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>`)) && !shownText.includes("\n"), "printable shows controls, DEL, C1, bidi, isolates, separators, zero-width, fillers, variation selectors, the braille blank, private-use, unassigned and tag characters as <U+XXXX>");
    await ok(() => printable("Plain — text, ✓ é 漢字 😀") === "Plain — text, ✓ é 漢字 😀", "ordinary text, dashes, marks, accents, CJK and emoji pass printable unchanged");
    await ok(() => shown(`a${" ".repeat(61)}b`, 120) === "a b" && shown("a\t\n\r b", 120) === "a b" && shown("x".repeat(200), 120).length === 120 && shown("x".repeat(200), 120).endsWith("…") && [...shown("😀".repeat(200), 120)].length === 120, "shown closes whitespace runs and cuts long text by code points");
    const js = safeJson({ t: hostile });
    await ok(() => JSON.parse(js).t === hostile && hidden.filter((cp) => cp > 0x1f).every((cp) => !js.includes(chr(cp))) && !js.includes(esc) && js.includes(`${BACKSLASH}udb80${BACKSLASH}udc00`), "the JSON escapes every hidden code point, astral ones as surrogate pairs, and reads back the same");
    const forged = render({ tickets: 1, board: NO_BOARD, approvalsNote: null, approvals: NO_APPROVALS, claimsNote: `tier ${esc}[2J`, taken: null, verdicts: [{ identifier: "SMD-1", title: `t${" ".repeat(61)}  SMD-999    take  x\n  SMD-998    take  y`, take: false, reasons: [`r${esc}[1A`, `pad${chr(0x2800).repeat(70)}SMD-997 take z`] }] }, cfg);
    await ok(() => !forged.split("\n").some((l) => /^\s*SMD-99[789]/.test(l)) && !forged.includes(esc) && !forged.includes(chr(0x2800)) && forged.includes("<U+001B>[2J"), "a title, reason or claims note can't forge a line, pad itself out to wrap into one, or reach the terminal raw");
    const masked = masker(["lin_api_" + "m".repeat(20), null, "ab".repeat(32)]);
    await ok(() => masked(`x lin_api_${"m".repeat(20)} y ${"ab".repeat(32)}${"ab".repeat(32)}`) === "x <a key> y <a key><a key>" && masker([null])("plain") === "plain", "a key's value, wherever it appears, is masked");
  });

  await section("ticket ids and labels' branches", async () => {
    await ok(() => mentionsTicket("michaelharris/smd-4087-cut1", "SMD-4087") && mentionsTicket("SMD-4087: the runner", "SMD-4087") && mentionsTicket("fix (smd-4087)", "SMD-4087") && mentionsTicket("ab2-12-x", "AB2-12") && mentionsTicket("fix_smd-4087", "SMD-4087") && mentionsTicket("smd-4087fix", "SMD-4087"), "a branch, a title, a parenthesis, an underscore before it, letters after it and a team key with a digit name the ticket");
    await ok(() => !mentionsTicket("smd-40871-x", "SMD-4087") && !mentionsTicket("xsmd-4087", "SMD-4087") && !mentionsTicket("1smd-4087", "SMD-4087") && !mentionsTicket("smd-4087", "SMD-408") && !mentionsTicket("smd-3336-3173-x", "SMD-3173"), "a longer id, a glued prefix, a shorter id and a joint branch's second number do not");
    await ok(() => branchOfLabel("codex@laptop a/b michaelharris/smd-1-x", "SMD-1") === "michaelharris/smd-1-x" && branchOfLabel("codex@laptop michaelharris/smd-1-old michaelharris/smd-1-x", "SMD-1") === "michaelharris/smd-1-x" && branchOfLabel("codex@laptop michaelharris/smd-1-x (in ~/w/y)", "SMD-1") === "michaelharris/smd-1-x" && branchOfLabel("codex@laptop (michaelharris/smd-1-x),", "SMD-1") === "michaelharris/smd-1-x" && branchOfLabel("codex@laptop michaelharris/smd-2-x", "SMD-1") === null && branchOfLabel(null, "SMD-1") === null && branchOfLabel("no branch here", "SMD-1") === null, "a claim label's branch is its last word with a slash that names the ticket, without the punctuation around it");
  });

  await section("the approval rule (SMD-5000)", async () => {
    const T1 = "2026-11-03T00:00:00.000Z";
    const v = (list: TicketApproval[], over: Partial<Ticket> = {}, lastRun: ApprovalFacts["lastRun"] = () => null) => approvalVerdict(ticket(over), approvalsOf(list, lastRun));
    const says = (r: { reasons: string[] }, has: string) => r.reasons.some((x) => x.includes(has));
    const pass = v([approval()]);
    await ok(() => pass.reasons.length === 0 && pass.approval?.id === "ap-1", "a live approval by an operator key, of the ticket's text as Linear has it now, passes, and is the one named");
    await ok(() => { const r = v([]); return r.approval === null && r.reasons.join() === "no approval in the brain (approve_ticket): a label approves nothing"; }, "a ticket with no approval is refused");
    await ok(() => { const r = v([], { labelIds: ["L-ready"] }); return r.approval === null && says(r, "a label approves nothing"); }, "Verify: a label with no approval record is not enough");
    await ok(() => { const r = v([approval({ live: false, notLive: ["not_a_decider"] })]); return r.approval === null && says(r, "is not live (not_a_decider)"); }, "Verify: an approval whose decider is no decider now is refused, naming why");
    await ok(() => says(v([approval({ live: false, notLive: ["no_active_key"] })]), "is not live (no_active_key)"), "Verify: one whose decider's keys were revoked since is refused");
    await ok(() => says(v([approval({ live: false, notLive: null })]), "the brain doesn't say why"), "one not live for no reason given is refused all the same");
    await ok(() => { const r = v([approval({ decider: { name: "runner", agentId: OWN_AGENT, kind: "operator" } })]); return r.approval === null && says(r, "the runner's own key, which never approves its own work"); }, "an approval made with the runner's own key never counts, whatever its kind");
    await ok(() => { const r = v([approval({ decider: { name: "reviewer-bot", agentId: "c0", kind: "agent" } })]); return r.approval === null && says(r, "a key of kind agent: the runner counts an operator key's alone until SMD-5002"); }, "a declared agent decider's approval doesn't count yet (the maintainer's pick, 2026-12-20)");
    await ok(() => says(v([approval({ decider: { name: "x", agentId: "c1", kind: null } })]), "kind none"), "a key of no kind doesn't count");
    const title = v([approval()], { title: "A low-level ticket, renamed" });
    await ok(() => title.approval === null && title.reasons.join() === `its title in Linear is not the text maintainer-operator's approval of ${T0} approved (board-sync's copy of ${T0}): approve it again once board-sync has copied the ticket`, "Verify: a ticket whose title changed after the approval is refused, naming the title");
    await ok(() => says(v([approval()], { descriptionSha256: sha256Text("now with more") }), "its description in Linear is not the text"), "and one whose description changed, naming the description");
    await ok(() => says(v([approval()], { title: "x", descriptionSha256: sha256Text("y") }), "its title and description in Linear are not the text"), "and both, naming both");
    await ok(() => says(v([approval({ linearUpdatedAt: null })], { title: "x" }), "approved: approve it again"), "a copy with no Linear time is said without one");
    const two = v([approval({ id: "old", seq: 1, descriptionSha256: sha256Text("older text") }), approval({ id: "new", seq: 2, decider: { name: "other-operator", agentId: "d0", kind: "operator" } })]);
    await ok(() => two.reasons.length === 0 && two.approval?.id === "new", "of two operators' approvals, the one matching the text passes");
    await ok(() => v([approval({ id: "a", seq: 3 }), approval({ id: "b", seq: 9 })]).approval?.id === "b", "of two that match, the newest is named");
    await ok(() => { const r = v([approval()], {}, () => ({ run: "r1", startedAt: T1, outcome: "work-failure", endsAt: T1 })); return r.approval === null && says(r, `was given before the runner's run of ${T1} on it ended (work-failure, at ${T1}), or within 10 minutes after: a ticket the runner ran needs a fresh approval, given after its run ended: ${APPROVE_AGAIN}`) && APPROVE_AGAIN.startsWith("withdraw_ticket_approval, then approve_ticket"); }, "an approval older than the runner's last run on the ticket doesn't count (a hand-back needs a fresh one), and the reason says how to give one: withdraw, then approve (review pass 1: the same approval again answers unchanged, its time the old one's)");
    const start = Date.parse(T1);
    const after = (ms: number) => v([approval({ approvedAt: new Date(start + ms).toISOString() })], {}, () => ({ run: "r1", startedAt: T1, outcome: "work-failure", endsAt: T1 })).approval !== null;
    await ok(() => !after(5 * 60_000) && !after(APPROVAL_CLOCK_MARGIN_MS) && after(APPROVAL_CLOCK_MARGIN_MS + 1), "an approval within ten minutes after a run's end reads as given before it: the brain's clock and the Mac's may drift apart, and a drift holds, never passes (review pass 1)");
    // Review pass 2: an attempt ends when its run does, or for a published run when its PR does.
    const T2 = "2026-11-04T00:00:00.000Z";
    const published = v([approval()], {}, () => ({ run: "r1", startedAt: T0, outcome: "published", endsAt: null }));
    await ok(() => published.approval === null && published.reasons.join() === "the runner's run r1 on it is published and its draft PR open: the ticket is the runner's until the PR ends, and an approval given before then won't count after it" && !published.reasons.join().includes("withdraw_ticket_approval"), "a published run whose PR is open holds the ticket, and asks for no approval: one given now would be older than the PR's end (review pass 2)");
    const duringReview = v([approval({ approvedAt: T1 })], {}, () => ({ run: "r1", startedAt: T0, outcome: "published", endsAt: T2 }));
    await ok(() => duringReview.approval === null && says(duringReview, `ended (published, at ${T2})`), "an approval given while the run's PR was in review doesn't count after the PR ends: each approval is good for one attempt (review pass 2)");
    await ok(() => v([approval({ approvedAt: "2026-11-05T00:00:00.000Z" })], {}, () => ({ run: "r1", startedAt: T0, outcome: "published", endsAt: T2 })).approval !== null, "one given after the PR ended counts");
    // Review pass 3: records as the runner writes them (record.ts startRecord, updateRecord), not shapes a fixture made
    // up: pass 2's row read an open PR by an outcome of "published" that an open PR's record never has.
    await ok(() => {
      const root = mkdtempSync(join(tmpdir(), "agent-runner-attempt-"));
      try {
        const open = startRecord(root, { run: "2026-11-02T00-00-00-000Z", ticket: "SMD-100", base: "b", branch: "agent/smd-100-x" });
        updateRecord(runDir(root, open.run), (r) => { r.startedAt = T0; r.pr = 40; r.claimId = "c1"; r.endedAt = T1; });
        const openEnd = attemptEnd(readRecord(runDir(root, open.run)));
        const round = startRecord(root, { run: "2026-11-05T00-00-00-000Z", ticket: "SMD-100", base: "b", branch: "agent/smd-100-x" });
        updateRecord(runDir(root, round.run), (r) => { r.startedAt = "2026-11-05T00:00:00.000Z"; r.round = { n: 1, published: open.run, pr: 40, claimId: "c1", startHead: "h", main: null, merged: null }; r.outcome = "no-op"; r.endedAt = "2026-11-05T01:00:00.000Z"; });
        const roundEnd = attemptEnd(readRecord(runDir(root, round.run)));
        const whileOpen = lastRuns(root);
        // Step 0 settles the PR's end as reconcile.ts settleAs writes it: the outcome, the PR's end and its time.
        updateRecord(runDir(root, open.run), (r) => { r.outcome = "published"; r.endedAt = "2026-11-06T00:00:00.000Z"; r.prEnd = { state: "closed", at: "2026-11-06T00:00:00.000Z" }; });
        const settled = lastRuns(root);
        const died = startRecord(root, { run: "2026-11-01T00-00-00-000Z", ticket: "SMD-101", base: "b", branch: "agent/smd-101-x" });
        updateRecord(runDir(root, died.run), (r) => { r.startedAt = T0; });
        const diedEnd = attemptEnd(readRecord(runDir(root, died.run)));
        return openEnd === null && roundEnd === "2026-11-05T01:00:00.000Z" && diedEnd === T0
          && !("unreadable" in whileOpen) && whileOpen.last.get("SMD-100")?.endsAt === null
          && !("unreadable" in settled) && settled.last.get("SMD-100")?.endsAt === "2026-11-06T00:00:00.000Z";
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, "an attempt's end, on records the runner writes: a published run's PR open (a PR, no outcome) holds the ticket, a rework round after it doesn't hide that, and once step 0 settles the PR the attempt ends at the PR's end, the latest of the ticket's runs; a run that died ends at its start (review pass 3)");
    await ok(() => says(v([approval({ matchesCopy: true })], { title: "x" }), "board-sync hasn't copied the edit yet") && says(v([approval({ matchesCopy: false })], { title: "x" }), "the brain's copy has changed since: approve it again now") && says(v([approval({ matchesCopy: null })], { title: "x" }), "approve it again once board-sync has copied the ticket"), "a changed text says whether board-sync's copy still lags (wait) or has caught up (approve now), by the listing's matchesCopy (review pass 2)");
    await ok(() => says(v([approval()], {}, () => ({ run: "r1", startedAt: T0, outcome: null, endsAt: T0 })), "ended (unfinished, at"), "nor one given at the very time a run started, or before a run not yet ended");
    await ok(() => v([approval({ approvedAt: T1 })], {}, () => ({ run: "r1", startedAt: T0, outcome: "handed-over", endsAt: T0 })).approval !== null, "one given after the last run passes");
    await ok(() => { const r = v([approval()], {}, () => ({ unreadable: "the run record x can't be read" })); return r.approval === null && r.reasons.join().startsWith(RUN_RECORDS_LIMIT) && r.reasons.join().includes("x can't be read"); }, "run records that can't say whether it ran since hold the ticket, as the runner's own limit");
    await ok(() => v([approval()], {}, () => ({ run: "r1", startedAt: "not a time", outcome: null, endsAt: "not a time" })).reasons.join().startsWith(RUN_RECORDS_LIMIT), "a run whose start time can't be read holds it too");
    await ok(() => { const r = approvalVerdict(ticket(), { read: { unreadable: "no route" }, lastRun: () => null }); return r.approval === null && r.reasons.join() === "its approvals can't be read: no route"; }, "approvals that can't be read hold the ticket");
    await ok(() => says(v([approval({ approvedAt: "not a time" })]), "holds a time the rule can't read"), "an approval whose time can't be read doesn't count");
    await ok(() => says(v([approval()], { descriptionSha256: null }), "description wasn't read"), "a ticket read without its description matches no approval");
    await ok(() => v([approval({ ticket: "smd-100" })]).approval !== null, "the brain's key matches whatever its case");
    await ok(() => handedBackReasons(ticket({ labelIds: ["L-back"] }), RULES).join().includes("handed back to a person") && handedBackReasons(ticket(), RULES).length === 0, "a ticket handed back to a person is refused, an approval or not");
    await ok(() => { const r = firstVerdict(ticket({ labelIds: ["L-back"], assigneeId: "u" }), RULES, approvalsOf([])); return r.reasons.length === 3 && r.reasons[0].includes("handed back") && r.reasons[1].includes("no approval") && r.reasons[2] === "assigned to someone"; }, "the first checks say every reason: the hand-back's, the approval's and the board's");
  });

  await section("the board", async () => {
    await ok(() => boardReasons(ticket()).length === 0, "Backlog, unassigned, undelegated, unblocked and plain passes");
    await ok(() => boardReasons(ticket({ stateType: "unstarted", stateName: "Todo" })).includes("in Todo, not Backlog") && boardReasons(ticket({ stateType: "triage", stateName: "Triage" })).length === 1 && boardReasons(ticket({ stateName: "Icebox" })).some((r) => r.includes("Icebox")) && boardReasons(ticket({ stateType: "unstarted", stateName: "Backlog" })).join() === "in a state named Backlog but of type unstarted", "Todo, Triage, a backlog state not named Backlog, and a state named Backlog of another type are refused, each saying which");
    await ok(() => boardReasons(ticket({ assigneeId: "u" })).includes("assigned to someone") && boardReasons(ticket({ delegateId: "a" })).includes("delegated to an agent"), "an assignee and a delegate are refused");
    await ok(() => boardReasons(ticket({ blockers: [{ identifier: "SMD-1", stateType: "completed" }, { identifier: "SMD-2", stateType: "canceled" }, { identifier: "SMD-3", stateType: "duplicate" }] })).length === 0, "blockers Done, Canceled or a Duplicate no longer block");
    await ok(() => ["started", "unstarted", "backlog", "triage", "something-new"].every((s) => boardReasons(ticket({ blockers: [{ identifier: "SMD-2", stateType: s }] })).includes("blocked by SMD-2")), "a blocker in any other state blocks: started, Todo, Backlog, Triage or one the rule doesn't know");
    await ok(() => boardReasons(ticket({ blockersComplete: false })).some((r) => r.includes("more relations")), "relations read only in part are refused");
    await ok(() => [0xe0041, 0x200b, 0x3164, 0x2800, 0xe000, 0x202e].every((cp) => boardReasons(ticket({ title: `Fix a typo${chr(cp)}` })).some((r) => r.includes("don't show"))), "a title holding a tag, zero-width, filler, blank, private-use or bidi character is refused");
  });

  await section("nobody's work", async () => {
    const w = workReasons;
    const head = "aaaa1111";
    await ok(() => w("SMD-100", facts()).length === 0, "no branch, worktree, PR or claim passes");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "michaelharris/smd-100-x", sha: head }, { name: "main", sha: "b" }] })).join() === "branch michaelharris/smd-100-x (no PR)", "a branch naming the ticket, with no PR, holds it, and says so");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: head }] }, undefined, { "smd-100-x": merged(head) })).length === 0 && w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: head }] }, undefined, { "smd-100-x": closed(head) })).length === 0, "a branch whose PR merged, or closed, at its current commit is done with");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: "bbbb2222" }] }, undefined, { "smd-100-x": merged(head) })).join() === "branch smd-100-x (no PR of it merged or closed into main at its commit)", "a branch with commits past its merged PR holds it, and says why");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: head }] }, undefined, { "smd-100-x": { open: true, merged: true, closedHeads: [head] } })).join() === "branch smd-100-x (a PR open)", "a branch with an open PR still holds it");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: head }], prsOfBranch: () => undefined })).join() === "branch smd-100-x (its PRs not looked up)", "a branch whose PRs weren't looked up says so, not that it is unmerged");
    await ok(() => w("SMD-100", facts({ branches: [{ name: "smd-100-x", sha: head }, { name: "smd-100-x", sha: "bbbb2222" }, { name: "smd-100-y", sha: head }] }, undefined, { "smd-100-x": merged(head) })).join() === "branches smd-100-x (no PR of it merged or closed into main at its commit), smd-100-y (no PR)", "a branch read twice holds it if one copy isn't done, and two branches are named together");
    await ok(() => w("SMD-100", facts({ worktrees: [{ path: "/w/smd-100-x", branch: null, sha: head }] })).join() === "worktree /w/smd-100-x (detached)" && w("SMD-100", facts({ worktrees: [{ path: "/w/x", branch: "smd-100-y", sha: head }] })).join() === "worktree /w/x (on smd-100-y: no PR)", "a worktree naming it by path or branch holds it, and says why");
    await ok(() => w("SMD-100", facts({ worktrees: [{ path: "/w/x", branch: "smd-100-y", sha: head }] }, undefined, { "smd-100-y": merged(head) })).length === 0, "a worktree on a branch done with at its commit is done with");
    await ok(() => w("SMD-100", facts({ worktrees: [{ path: "/w/x", branch: "smd-100-y", sha: "bbbb2222" }] }, undefined, { "smd-100-y": merged(head) })).length === 1 && w("SMD-100", facts({ worktrees: [{ path: "/w/x", branch: "smd-100-y", sha: null }] }, undefined, { "smd-100-y": merged(head) })).length === 1, "a worktree with commits past its branch's merged PR, or whose commit can't be read, holds it");
    const pr = (over: Partial<Facts["openPrs"][number]>) => facts({ openPrs: [{ number: 7, title: "x", body: "", head: "y", author: "someone", ...over }] });
    await ok(() => w("SMD-100", pr({ head: "fix/smd-100" })).join() === "open PR 7 by someone" && w("SMD-100", pr({ title: "SMD-100: fix" })).length === 1, "an open PR naming it in its head branch or title holds it, whoever wrote it");
    await ok(() => w("SMD-100", pr({ body: "Fixes SMD-100.", author: "MHarris-SgyMd" })).length === 1 && w("SMD-100", pr({ body: "Fixes SMD-100 and SMD-101." })).length === 0, "a PR body naming it holds it only when the maintainer or the bot wrote the PR");
    await ok(() => w("SMD 100", facts()).some((r) => r.includes("no ticket id")), "an id the rule can't match holds the ticket");
    await ok(() => w("SMD-100", facts({}, { unreadable: "no key" })).join() === "claims can't be read: no key", "claims that can't be read are a reason");
    await ok(() => w("SMD-100", facts({}, { claims: [], truncated: true })).some((r) => r.includes("cut at 1000")), "a claim list cut at the cap holds it");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ piece: "PR 2", state: "lapsed" })], truncated: false })).join() === `a lapsed claim on its piece "PR 2" by codex (codex@laptop michaelharris/smd-100-x)` && w("SMD-100", facts({}, { claims: [claim({ piece: "PR 2", state: "released" })], truncated: false })).length === 0, "an unreleased piece claim holds it, and a released one doesn't");
    await ok(() => w("SMD-100", facts({}, { claims: [claim()], truncated: false })).join() === "a live claim by codex (codex@laptop michaelharris/smd-100-x), until 2026-11-07T00:00:00.000Z", "a live claim holds it, with its holder, label and lease end");
    await ok(() => w("SMD-100", facts({}, { claims: [claim()], truncated: false }, { "michaelharris/smd-100-x": merged(head) })).join() === "a stale live claim by codex (codex@laptop michaelharris/smd-100-x), its PR merged: tell the maintainer" && w("SMD-100", facts({}, { claims: [claim()], truncated: false }, { "michaelharris/smd-100-x": closed(head) })).some((r) => r.includes("its PR closed")), "a live claim whose PR merged or closed still holds it, named stale, with which");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ state: "lapsed" })], truncated: false })).join() === "a lapsed claim by codex (codex@laptop michaelharris/smd-100-x), never released, with no merged or closed PR found: maybe work paused on another machine" && w("SMD-100", facts({}, { claims: [claim({ state: "lapsed" })], truncated: false }, { "michaelharris/smd-100-x": { open: true, merged: false, closedHeads: [] } })).some((r) => r.includes("its PR open")), "a lapsed claim with no PR, or an open one, holds it");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ state: "lapsed" })], truncated: false }, { "michaelharris/smd-100-x": { open: true, merged: true, closedHeads: [head] } })).some((r) => r.includes("its PR open")), "a lapsed claim with an open PR beside a merged one still holds it");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ state: "lapsed" })], truncated: false }, { "michaelharris/smd-100-x": closed("c") })).length === 0 && w("SMD-100", facts({}, { claims: [claim({ state: "released" })], truncated: false })).length === 0, "a lapsed claim whose PR closed, and a released one, hold nothing");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ state: "lapsed", label: "codex@laptop michaelharris/smd-99-x" })], truncated: false }, { "michaelharris/smd-99-x": merged(head) })).length === 1, "a claim whose label names another ticket's branch isn't freed by that branch's PR");
    await ok(() => w("SMD-100", facts({}, { claims: [claim({ state: "paused" })], truncated: false })).join() === "a claim by codex (codex@laptop michaelharris/smd-100-x) in a state the rule doesn't know (paused)", "a claim in an unknown state holds it, and names the state");
  });

  await section("order and the one take", async () => {
    const older = ticket({ identifier: "SMD-1", createdAt: "2026-10-01T00:00:00.000Z" });
    const urgent = ticket({ identifier: "SMD-2", priority: 1, createdAt: "2026-11-05T00:00:00.000Z" });
    const none = ticket({ identifier: "SMD-3", priority: 0, createdAt: "2026-09-01T00:00:00.000Z" });
    const low = ticket({ identifier: "SMD-4", priority: 4, createdAt: "2026-11-06T00:00:00.000Z" });
    const odd = ticket({ identifier: "SMD-5", priority: 7, createdAt: "2026-08-01T00:00:00.000Z" });
    await ok(() => [none, low, ticket(), odd, older, urgent].sort(byPriorityThenAge).map((t) => t.identifier).join() === "SMD-2,SMD-1,SMD-100,SMD-4,SMD-5,SMD-3", "urgent first, low before none, an unknown priority as none, then the oldest first");
    const picked = sel([ticket(), older, urgent], facts());
    await ok(() => picked.map((v) => `${v.identifier}:${v.take}`).join() === "SMD-2:true,SMD-1:false,SMD-100:false", "only the first ticket that passes is taken, and the verdicts come in the order a run considers them");
    await ok(() => picked.filter((v) => !v.take).every((v) => v.reasons.join() === "a run takes one ticket, and SMD-2 comes first"), "each later ticket that passes is skipped with that reason alone");
    await ok(() => sel([ticket()], facts({}, { unreadable: "x" })).every((v) => !v.take && v.reasons.join() === "claims can't be read: x"), "nothing is taken while claims can't be read");
    const assigned = sel([ticket({ assigneeId: "u" })], facts({}, { unreadable: "x" }))[0];
    await ok(() => assigned.reasons.join() === "assigned to someone" && firstVerdict(ticket(), RULES, approvedAll([ticket()])).reasons.length === 0, "a ticket failing the hand-back, approval or board checks is skipped for those alone");
    await ok(() => sel([ticket({ identifier: "SMD-7", title: "Seven" })], facts())[0].title === "Seven", "a verdict carries its ticket's title");
  });

  await section("the neighbour check (SMD-5137)", async () => {
    const UNTIL = "2026-12-20T00:00:00.000Z";
    const near = (over: Partial<Neighbour> = {}): Neighbour => ({ key: "SMD-91", relation: "blocks", via: null, claims: [{ holder: "claude-code", piece: null, state: "live", expiresAt: UNTIL }], ...over });
    const read = (r: NeighboursRead) => facts({ neighbours: () => r });
    const v = (r: NeighboursRead, t: Ticket = ticket()) => sel([t], read(r))[0];
    const free = v({ known: true, neighbours: [] });
    await ok(() => free.take && free.reasons.length === 0 && free.notes?.length === 0, "a known ticket with no claimed neighbour is taken, with no note");
    const live = v({ known: true, neighbours: [near()] });
    await ok(() => !live.take && live.reasons.join() === `a live claim on its neighbour SMD-91 (blocks it) by claude-code, until ${UNTIL}`, "a live claim one link away holds the ticket, naming the neighbour, how it stands and the holder");
    const two = v({ known: true, neighbours: [near({ key: "SMD-11", relation: "relates_to", via: { key: "SMD-10", relation: "relates_to" }, claims: [{ holder: "codex", piece: "PR 2", state: "live", expiresAt: UNTIL }] })] });
    await ok(() => two.reasons.join() === `a live claim on its neighbour SMD-11 (related to SMD-10, which is settled and related to it) on its piece "PR 2" by codex, until ${UNTIL}`, "a live piece claim two links away, through a settled ticket, holds it too, said through the ticket between");
    const lapsed = v({ known: true, neighbours: [near({ claims: [{ holder: "codex", piece: null, state: "lapsed", expiresAt: UNTIL }] })] });
    await ok(() => lapsed.take && lapsed.reasons.length === 0, "a lapsed claim on a neighbour, never released, holds nothing: the brief names it (PR 3b)");
    const odd = v({ known: true, neighbours: [near({ claims: [{ holder: "codex", piece: null, state: "paused", expiresAt: UNTIL }] })] });
    await ok(() => !odd.take && odd.reasons.join() === `a claim on its neighbour SMD-91 (blocks it) by codex in a state the rule doesn't know (paused)`, "a neighbour's claim in a state the rule doesn't know holds the ticket");
    const unknown = v({ known: false, neighbours: [] });
    await ok(() => !unknown.take && unknown.reasons.join() === "the brain holds no row of its own for it (board-sync has not taken it in yet), so whether a ticket near it is claimed is not known", "a ticket the brain holds no row for is held: its empty list says nothing");
    const unknownNear = v({ known: false, neighbours: [near()] });
    await ok(() => unknownNear.reasons.length === 2 && unknownNear.reasons[1].startsWith("a live claim on its neighbour SMD-91"), "not known, a live claim other links reach is said beside it");
    const silent = v({ known: null, neighbours: [] });
    await ok(() => !silent.take && silent.reasons.join().startsWith("the brain's neighbour answer doesn't say whether it holds the ticket"), "an answer that doesn't say whether the brain holds the ticket holds it (read as not known)");
    const notRun = v({ notRun: "claimed_neighbours answered 500" });
    await ok(() => notRun.take && notRun.reasons.length === 0 && notRun.notes?.join() === "the neighbour check did not run: claimed_neighbours answered 500", "a check that could not run holds nothing: the ticket is taken, and a note says so");
    const unread = sel([ticket()], facts())[0];
    await ok(() => unread.take && unread.notes?.join() === "the neighbour check did not run: the neighbours were not read", "facts with no neighbour read take the ticket, saying the check didn't run");
    const firstFails = v({ notRun: "x" }, ticket({ assigneeId: "u" }));
    await ok(() => firstFails.reasons.join() === "assigned to someone" && firstFails.notes?.length === 0, "a ticket failing the label or board checks is not held to the neighbour check, and carries no note");
    const asked: string[] = [];
    const own = sel([ticket()], facts({ neighbours: (id) => { asked.push(id); return { known: true, neighbours: [near()] }; } }, { claims: [claim()], truncated: false }))[0];
    await ok(() => own.reasons.length === 1 && own.reasons[0].startsWith("a live claim by codex") && own.notes?.length === 0 && asked.length === 0, "a ticket its own work holds is not held to the neighbour check, and carries no note (review pass 1)");
    const seen: string[] = [];
    sel([ticket({ identifier: "SMD-1" }), ticket({ identifier: "SMD-2", assigneeId: "u" })], facts({ neighbours: (id) => { seen.push(id); return { known: true, neighbours: [] }; } }));
    await ok(() => seen.join() === "SMD-1", "the neighbours are asked only for a ticket past the label and board checks");
  });

  await section("the neighbour rule's reach (SMD-5415): a live claim through a settled ticket, and the runner's own, hold nothing", async () => {
    const UNTIL = "2026-12-23T00:00:00.000Z";
    const live = (holder: string, piece: string | null = null) => ({ holder, piece, state: "live", expiresAt: UNTIL });
    const lapsedBy = (holder: string) => ({ holder, piece: null, state: "lapsed", expiresAt: UNTIL });
    const n = (key: string, via: Neighbour["via"], claims: Neighbour["claims"]): Neighbour => ({ key, relation: "relates_to", via, claims });
    const through = (key: string) => ({ key, relation: "relates_to" });
    const none: IsOwn = () => false;
    const keys = (r: NeighboursRead) => ("notRun" in r ? "notRun" : r.neighbours.map((x) => x.key).join());

    const mixed: NeighboursRead = { known: true, neighbours: [n("SMD-3716", through("SMD-5137"), [live("agent-runner")]), n("SMD-4446", null, [live("claude-code", "PR 3d-2")]), n("SMD-4630", through("SMD-4600"), [lapsedBy("codex")])] };
    const narrowed = narrowNeighbours(mixed, none);
    await ok(() => keys(narrowed) === "SMD-4446,SMD-4630" && !("notRun" in narrowed) && narrowed.known === true, `a live claim through a settled ticket is taken out; one a link away, and a lapsed one through a settled ticket, stay (${keys(narrowed)})`);
    await ok(() => keys(narrowNeighbours(mixed, (k) => k === "SMD-4446")) === "SMD-4630", "the runner's own live claim a link away is taken out too");
    const both: NeighboursRead = { known: true, neighbours: [n("SMD-9", through("SMD-8"), [live("codex"), { holder: "codex", piece: null, state: "paused", expiresAt: UNTIL }])] };
    await ok(() => { const r = narrowNeighbours(both, none); return !("notRun" in r) && r.neighbours.length === 1 && r.neighbours[0].claims.map((c) => c.state).join() === "paused"; }, "a claim in a state the rule doesn't know stays, even through a settled ticket: the rule holds the ticket for it");
    await ok(() => { const r = narrowNeighbours({ notRun: "claimed_neighbours answered 500" }, none); return "notRun" in r && r.notRun === "claimed_neighbours answered 500"; }, "a read that did not run passes as it came");
    // Review pass 4: the dry run's one isOwn answers for every candidate's read, so a ticket a link from one
    // candidate can be two links, through a settled ticket, from another. There it is said as the run's read after its
    // claim says it.
    const twoAway: NeighboursRead = { known: true, neighbours: [n("SMD-3716", through("SMD-5137"), [live("agent-runner")])] };
    const said = (briefNeighbours(twoAway, () => true).passed ?? []).join(" | ");
    await ok(() => said.includes("two links away through settled work") && !said.includes("the runner's own claim"), `a claim through a settled ticket is said as that, even when the same ticket's claim is the runner's own a link from another candidate (${said})`);

    // The board of 2026-12-16 (the ticket's table): SMD-4655 held only through settled tickets, SMD-4779 by a
    // session's claim a link away.
    const day: Record<string, NeighboursRead> = {
      "SMD-4655": { known: true, neighbours: [n("SMD-3716", through("SMD-5137"), [live("agent-runner")]), n("SMD-4645", through("SMD-4630"), [live("agent-runner")]), n("SMD-4446", through("SMD-4630"), [live("claude-code", "PR 3d-2")])] },
      "SMD-4779": { known: true, neighbours: [n("SMD-3716", through("SMD-5137"), [live("agent-runner")]), n("SMD-4645", through("SMD-5137"), [live("agent-runner")]), n("SMD-4446", null, [live("claude-code", "PR 3d-2")])] },
    };
    const pick = (narrow: boolean) => {
      const vs = sel([ticket({ identifier: "SMD-4655" }), ticket({ identifier: "SMD-4779", createdAt: "2026-11-02T00:00:00.000Z" })], facts({ neighbours: (id) => (narrow ? narrowNeighbours(day[id], none) : day[id]) }));
      return (id: string) => vs.find((x) => x.identifier === id) as Verdict;
    };
    const now = pick(true);
    await ok(() => now("SMD-4655").take && now("SMD-4655").reasons.length === 0, "the day's shape: SMD-4655, held only by claims through settled tickets, is taken");
    await ok(() => !now("SMD-4779").take && now("SMD-4779").reasons.join() === `a live claim on its neighbour SMD-4446 (related to it) on its piece "PR 3d-2" by claude-code, until ${UNTIL}`, "and SMD-4779 is still skipped for its one claim a link away, named, the two through a settled ticket not");
    const before = pick(false);
    await ok(() => !before("SMD-4655").take && before("SMD-4655").reasons.length === 3, "unnarrowed, the same board holds both, as on 2026-12-16 (the rule's reach is the narrowing's alone)");

    // The runner's own claim: its published run keeps the token, and the ticket's claims hold that run's claim.
    const ownRuns = (key: string) => (key === "SMD-3716" ? [{ claimId: "c-3716", tokenKept: true }] : []);
    const asked: string[][] = [];
    const claimsWith = (over: Partial<Claim> = {}) => async (ks: string[]) => { asked.push(ks); return new Map<string, ClaimsRead>(ks.map((k) => [k, { claims: [claim({ id: "c-3716", issue: k, holder: "agent-runner", state: "live", ...over })], truncated: false }])); };
    const direct: NeighboursRead = { known: true, neighbours: [n("SMD-3716", null, [live("agent-runner")]), n("SMD-4446", null, [live("claude-code")])] };
    const isOwn = await ownClaims([direct], ownRuns, claimsWith());
    await ok(() => isOwn("SMD-3716", live("agent-runner")) && JSON.stringify(asked) === '[["SMD-3716"]]', "a live claim a link away is the runner's own when its one published run keeps the token and the ticket's claims hold that run's claim, live, by the same holder; only that ticket's claims are asked");
    await ok(() => !isOwn("SMD-3716", live("claude-code")) && !isOwn("SMD-3716", live("agent-runner", "PR 2")) && !isOwn("SMD-4446", live("claude-code")), "another holder's claim, a piece's claim, and a ticket with no published run are not the runner's");
    await ok(async () => !(await ownClaims([direct], ownRuns, claimsWith({ id: "c-other" })))("SMD-3716", live("agent-runner")), "a claim whose id isn't the run's is not");
    await ok(async () => !(await ownClaims([direct], ownRuns, claimsWith({ state: "released" })))("SMD-3716", live("agent-runner")), "the run's claim no longer live is not");
    await ok(async () => !(await ownClaims([direct], () => [{ claimId: "c-3716", tokenKept: false }], claimsWith()))("SMD-3716", live("agent-runner")), "a run whose token isn't kept is not");
    await ok(async () => !(await ownClaims([direct], () => [{ claimId: "c-3716", tokenKept: true }, { claimId: "c-3716b", tokenKept: true }], claimsWith()))("SMD-3716", live("agent-runner")), "two published runs on the ticket, not told apart, are not");
    await ok(async () => !(await ownClaims([direct], () => ({ unreadable: "x" }), claimsWith()))("SMD-3716", live("agent-runner")), "runs that can't be read are not");
    await ok(async () => !(await ownClaims([direct], ownRuns, async () => new Map<string, ClaimsRead>([["SMD-3716", { unreadable: "x" }]])))("SMD-3716", live("agent-runner")), "claims that can't be read are not");
    const quiet: string[][] = [];
    await ownClaims([{ known: true, neighbours: [n("SMD-3716", null, [lapsedBy("agent-runner")])] }, { notRun: "x" }], ownRuns, async (ks) => { quiet.push(ks); return new Map(); });
    await ok(() => quiet.length === 0, "with no live whole-ticket claim on a ticket of a published run, no claims are asked");
    const viaAsked: string[][] = [];
    const viaOwn = await ownClaims([{ known: true, neighbours: [n("SMD-3716", through("SMD-5137"), [live("agent-runner")])] }], ownRuns, async (ks) => { viaAsked.push(ks); return new Map(); });
    const odd = await ownClaims([direct], ownRuns, async (ks) => new Map<string, ClaimsRead>(ks.map((k) => [k, { claims: [null, 7, "x"] as unknown as Claim[], truncated: false }])));
    await ok(() => { try { return !odd("SMD-3716", live("agent-runner")); } catch { return false; } }, "a claims answer whose elements aren't objects is no claim of the runner's, and nothing throws (review pass 3)");
    await ok(() => viaAsked.length === 0 && !viaOwn("SMD-3716", live("agent-runner")), "a neighbour through a settled ticket is never asked whose claim it is: its live claim holds nothing whoever holds it (review pass 2)");
    await ok(() => { const r = narrowNeighbours(direct, isOwn); return keys(r) === "SMD-4446"; }, "narrowed by the runner's own: its claim goes, a session's a link away stays");
  });

  await section("Linear's issue as the rule reads it, and the queries", async () => {
    const t9 = toTicket(issue({
      title: "Nine", priority: 4, createdAt: "2026-10-09T00:00:00.000Z", state: { name: "Icebox", type: "backlog" }, assignee: { id: "u9" }, delegate: { id: "agent" },
      inverseRelations: { pageInfo: { hasNextPage: true }, nodes: [{ type: "blocks", issue: { identifier: "SMD-8", state: { type: "started" } } }, { type: "related", issue: { identifier: "SMD-7", state: { type: "started" } } }] },
      history: { pageInfo: { hasNextPage: true }, nodes: [
        { createdAt: T0, updatedAt: "2026-11-02T00:00:01.000Z", actorId: null, botActor: { name: null, type: "workflow" }, addedLabelIds: null, updatedDescription: true, toTitle: "New" },
        { createdAt: T0, updatedAt: T0, actorId: "x", botActor: null, addedLabelIds: null, updatedDescription: null, toTitle: null },
        { createdAt: T0, updatedAt: null, actorId: "y", botActor: { name: null, type: null }, addedLabelIds: ["L-ready"], updatedDescription: false, toTitle: null },
      ] },
    }) as never);
    await ok(() => t9.identifier === "SMD-9" && t9.title === "Nine" && t9.priority === 4 && t9.createdAt === "2026-10-09T00:00:00.000Z" && t9.stateName === "Icebox" && t9.stateType === "backlog" && t9.assigneeId === "u9" && t9.delegateId === "agent" && t9.labelIds.join() === "L-ready", "a Linear issue's id, title, priority, age, state, assignee, delegate and labels are read as they are");
    await ok(() => t9.blockers.length === 1 && t9.blockers[0].identifier === "SMD-8" && t9.blockers[0].stateType === "started" && !t9.historyComplete && !t9.blockersComplete, "its blockers are its \"blocks\" relations with their state, and paged connections read as incomplete");
    const [h1, h2, h3] = t9.history;
    await ok(() => h1.updatedDescription && h1.titleChanged && h1.botActor === "workflow" && h1.updatedAt === "2026-11-02T00:00:01.000Z" && h1.actorId === null && !h2.updatedDescription && !h2.titleChanged && h2.addedLabelIds.length === 0 && h2.botActor === null && h2.actorId === "x" && h3.botActor === "a bot" && h3.updatedAt === T0 && h3.addedLabelIds.join() === "L-ready", "a history entry's edit, title change, actor, bot (named or not), labels and later update are read, and empty fields read as none");
    await ok(() => ["team: { key: { eq: $team } }", "labels: { some: { name: { eq: $label } } }", "initiatives: { some: { id: { eq: $initiative } } }", 'state: { type: { nin: ["completed", "canceled", "duplicate"] } }', "after: $after", "inverseRelations(", "labelIds", "botActor", "updatedDescription", "updatedAt", "toTitle", "actorId", "addedLabelIds", "issue { identifier state { type } }"].every((s) => BOARD_QUERY.includes(s)), "the board query filters by team, label, the initiative's id and open states, pages on, and reads what the rule needs");
    await ok(() => sha256(BOARD_QUERY) === QUERY_HASHES.board && sha256(INITIATIVE_QUERY) === QUERY_HASHES.initiative && sha256(LABELS_QUERY) === QUERY_HASHES.labels, "the three queries are exactly the ones reviewed: a field dropped would read as null, so as unassigned or unblocked (change a query, then its hash here)");
  });

  await section("git's output", async () => {
    await ok(() => JSON.stringify(parseLsRemote("abc123\trefs/heads/main\ndef456\trefs/heads/michaelharris/smd-1-x\n\n")) === JSON.stringify([{ name: "main", sha: "abc123" }, { name: "michaelharris/smd-1-x", sha: "def456" }]), "ls-remote's branches and their commits");
    await ok(async () => (await throws(() => parseLsRemote("abc123\trefs/heads/main\nbad line\n"), "can't read")) && (await throws(() => parseLocalBranches("zz main\n"), "can't read")) && (await throws(() => parseWorktrees("HEAD a1\nbranch refs/heads/main\n"), "can't read")), "a line or block git answered that can't be read is an error, not a branch or worktree dropped");
    await ok(() => JSON.stringify(parseLocalBranches("abc123 main\ndef456 smd-1-x\n")) === JSON.stringify([{ name: "main", sha: "abc123" }, { name: "smd-1-x", sha: "def456" }]), "the main checkout's branches and their commits");
    await ok(() => JSON.stringify(parseWorktrees("worktree /r\nHEAD a1\nbranch refs/heads/main\n\nworktree /r/w\nHEAD b2\ndetached\n\nworktree /r/l\nHEAD c3\nbranch refs/heads/smd-1-x\nlocked\n\n")) === JSON.stringify([{ path: "/r", branch: "main", sha: "a1" }, { path: "/r/w", branch: null, sha: "b2" }, { path: "/r/l", branch: "smd-1-x", sha: "c3" }]), "worktrees and their commits, a detached one without a branch, a locked one as any other");
  });

  await section("git's environment, arguments and process", async () => {
    await ok(() => JSON.stringify(gitEnv("/empty")) === JSON.stringify({ PATH: "/usr/bin:/bin", HOME: "/empty", LANG: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null/no-grafts", GIT_ATTR_NOSYSTEM: "1" }), "git's environment is built from nothing: no credential, agent socket, prompt or config of the maintainer's");
    await ok(() => GIT_SAFE.join(" ") === "-c credential.helper= -c protocol.allow=never -c protocol.https.allow=always -c http.followRedirects=false -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20", "every git call drops the credential helpers, allows https alone, follows no redirect and gives up a stalled transfer");
    const spawned: { cmd: string[]; opts: Parameters<SpawnImpl>[1] }[] = [];
    const recorder: SpawnImpl = (cmd, opts) => {
      spawned.push({ cmd, opts });
      return { stdout: stream("out"), stderr: stream("err"), exited: Promise.resolve(3), kill() {} };
    };
    const ran = await spawner("/h", recorder)(["git", "status"], { cwd: "/" });
    await ok(() => ran.stdout === "out" && ran.stderr === "err" && ran.code === 3 && JSON.stringify(spawned[0].opts.env) === JSON.stringify(gitEnv("/h")) && spawned[0].opts.cwd === "/" && spawned[0].cmd.join(" ") === "git status", "the spawner runs the command with gitEnv's environment and the directory given, and answers its output and exit code");
    let killed = false;
    const hung: SpawnImpl = () => {
      let end: (n: number) => void = () => {};
      const exited = new Promise<number>((r) => (end = r));
      return { stdout: stream(""), stderr: stream(""), exited, kill() { killed = true; end(143); } };
    };
    const timedOut = await Promise.race([spawner("/h", hung, 30)(["git", "ls-remote"]), Bun.sleep(2_000).then(() => null)]);
    await ok(() => killed && timedOut?.code === 143, "the spawner ends a command that runs past its time");
    const realHome = mkdtempSync(join(tmpdir(), "agent-runner-env-"));
    try {
      const shownEnv = await spawner(realHome, Bun.spawn as unknown as SpawnImpl)(["/usr/bin/env"]);
      const names = shownEnv.stdout.split("\n").filter(Boolean).map((l) => l.split("=")[0]).sort();
      await ok(() => names.join() === Object.keys(gitEnv(realHome)).sort().join(), "a real child of the spawner sees gitEnv's settings and nothing else");
    } finally {
      rmSync(realHome, { recursive: true, force: true });
    }
    const passedOn: { url: string; init?: RequestInit }[] = [];
    await noRedirect(async (u, init) => {
      passedOn.push({ url: u, init });
      return json({});
    })("https://api.linear.app/graphql", { method: "POST", body: "{}", redirect: "follow", headers: { A: "b" } });
    const pinit = passedOn[0].init as RequestInit & { verbose?: boolean; tls?: { rejectUnauthorized?: boolean } };
    await ok(() => passedOn[0].url === "https://api.linear.app/graphql" && pinit.redirect === "manual" && pinit.verbose === false && pinit.tls?.rejectUnauthorized === true && pinit.method === "POST" && pinit.body === "{}" && JSON.stringify(pinit.headers) === '{"A":"b"}', "the no-redirect fetch forces no redirect, no logging and checked TLS, and keeps the request");
  });

  await section("the readers, on stubs", async () => {
    const asked: string[] = [];
    const recordAll: Fetch = async (u) => {
      asked.push(u);
      return json({ tier: "stable", claims: [], truncated: false });
    };
    await ok(async () => {
      const noUrlRead = await readClaims(recordAll, noUrl, "k", ["SMD-1"]);
      const noKeyRead = await readClaims(recordAll, cfg, null, ["SMD-1"]);
      return "unreadable" in noUrlRead && noUrlRead.unreadable.includes("no REST URL") && "unreadable" in noKeyRead && noKeyRead.unreadable.includes("no brain key") && asked.length === 0;
    }, "claims can't be read without a REST URL or a key, and nothing is sent");
    const answering = (body: Response): Fetch => async () => body;
    await ok(async () => "unreadable" in (await readClaims(answering(json({ tier: "canary" })), cfg, "k", ["SMD-1"])) && "unreadable" in (await readClaims(answering(json({ tier: null })), cfg, "k", ["SMD-1"])) && "unreadable" in (await readClaims(answering(json({})), cfg, "k", ["SMD-1"])), "a brain whose tier is another, unset or missing is refused");
    await ok(async () => {
      const reflected = await readClaims(answering(new Response("k-reflected not json", { status: 200 })), cfg, "k", ["SMD-1"]);
      return "unreadable" in reflected && reflected.unreadable.includes("isn't JSON") && !reflected.unreadable.includes("k-reflected");
    }, "a brain answer that isn't JSON is a reason that says so and doesn't quote it");
    const stable = (claims: Response): Fetch => async (u) => {
      asked.push(u);
      return u === "http://127.0.0.1:8010/api/v1/brain" ? json({ tier: "stable" }) : claims;
    };
    await ok(async () => "unreadable" in (await readClaims(stable(new Response("", { status: 404 })), cfg, "k", ["SMD-1"])), "a brain with no claim operations is said so");
    asked.length = 0;
    await ok(async () => {
      const readOk = await readClaims(stable(json({ claims: [claim()], truncated: true })), cfg, "k", ["SMD-1"]);
      return !("unreadable" in readOk) && (readOk.get("SMD-1") as { claims: Claim[] }).claims.length === 1 && (readOk.get("SMD-1") as { truncated: boolean }).truncated === true;
    }, "a stable brain's claims are read, truncation and all");
    await ok(() => asked.join() === "http://127.0.0.1:8010/api/v1/brain,http://127.0.0.1:8010/api/v1/claims?ticket=SMD-1&include_ended=true&limit=1000", "the configured brain alone is asked, its tier first, then each ticket's claims with include_ended and limit 1000");
    await ok(async () => {
      const failedRead = await readClaims(stable(new Response("", { status: 500 })), cfg, "k", ["SMD-1"]);
      return !("unreadable" in failedRead) && "unreadable" in (failedRead.get("SMD-1") as ClaimsRead);
    }, "a failed list is a reason for that ticket, not an empty list");
    await ok(async () => {
      const shapes = await Promise.all([json({ rows: [] }), json({ claims: [] }), new Response("not json", { status: 200 })].map((r) => readClaims(stable(r), cfg, "k", ["SMD-1"])));
      const why = shapes.map((s) => ("unreadable" in s ? "" : ((s.get("SMD-1") as { unreadable?: string }).unreadable ?? "")));
      return why[0].includes("shape") && why[1].includes("shape") && why[2].includes("isn't JSON");
    }, "an answer in an unknown shape, without its truncated flag, or no JSON at all, is a reason, not claims, saying which");
    const redirecting: Fetch = async (u, init) => (init?.redirect === "manual" ? new Response("", { status: 307, headers: { Location: "http://elsewhere/" } }) : json(u.endsWith("/v1/brain") ? { tier: "stable" } : { claims: [], truncated: false }));
    const redirectingClaims: Fetch = async (u, init) => (u.endsWith("/v1/brain") ? json({ tier: "stable" }) : init?.redirect === "manual" ? new Response("", { status: 307, headers: { Location: "http://elsewhere/" } }) : json({ claims: [], truncated: false }));
    await ok(async () => {
      const viaRedirect = await readClaims(redirectingClaims, cfg, "k", ["SMD-1"]);
      return "unreadable" in (await readClaims(redirecting, cfg, "k", ["SMD-1"])) && !("unreadable" in viaRedirect) && "unreadable" in (viaRedirect.get("SMD-1") as ClaimsRead);
    }, "every brain request asks fetch not to follow a redirect, and a redirect is a reason");
    const prUrls: string[] = [];
    const prAnswer = (rows: unknown, status = 200, headers: Record<string, string> = {}): Fetch => async (u) => {
      prUrls.push(u);
      return json(rows, status, headers);
    };
    const into = (state: string, merged_at: string | null, sha: string, baseRef = "main") => ({ state, merged_at, head: { sha }, base: { ref: baseRef } });
    await ok(async () => (await readBranchPrs(prAnswer([]), cfg, null, "b")) === null && JSON.stringify(await readBranchPrs(prAnswer([into("closed", "x", "h1"), into("open", null, "h2"), into("closed", null, "h3")]), cfg, null, "b")) === JSON.stringify({ open: true, merged: true, closedHeads: ["h1", "h3"], ended: [{ createdAt: "" }, { createdAt: "" }] }), "a branch's PRs: none, or whether any is open or merged, with the merged and closed ones' heads");
    await ok(async () => JSON.stringify(await readBranchPrs(prAnswer([into("closed", "x", "h1", "smd-1-base"), into("closed", null, "h2", "smd-1-base")]), cfg, null, "b")) === JSON.stringify({ open: false, merged: false, closedHeads: [], ended: [{ createdAt: "" }, { createdAt: "" }] }) && JSON.stringify(await readBranchPrs(prAnswer([into("open", null, "h9", "smd-1-base"), into("closed", "x", "h1")]), cfg, null, "b")) === JSON.stringify({ open: true, merged: true, closedHeads: ["h1"], ended: [{ createdAt: "" }] }), "a PR merged or closed into another branch, a stacked one, frees nothing, and an open one into it still holds");
    await ok(async () => JSON.stringify((await readBranchPrs(prAnswer([{ ...into("closed", null, "h1", "smd-1-base"), user: { login: "app[bot]" }, created_at: "2026-11-29T10:00:00Z" }, { ...into("open", null, "h2"), user: { login: "x" }, created_at: "t" }]), cfg, null, "b"))?.ended) === JSON.stringify([{ createdAt: "2026-11-29T10:00:00Z" }]), "the ended PRs, into any base, are listed with their opening times; an open one isn't");
    await ok(() => prUrls.length === 5 && prUrls.every((u) => u === `https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=all&per_page=100&head=${encodeURIComponent("MHarris-SgyMd:b")}&page=1`), "a branch's PRs are looked up in this repo, state=all, 100 a page, with the owner in the head filter");
    const pagesAsked: string[] = [];
    const fullPage100 = () => Array.from({ length: 100 }, (_, i) => into("closed", null, `s${i}`));
    await ok(async () => {
      const paged = await readBranchPrs(async (u) => {
        pagesAsked.push(u);
        return json(u.endsWith("&page=1") ? fullPage100() : [into("open", null, "last")]);
      }, cfg, null, "b");
      return paged?.open === true && paged.closedHeads.length === 100 && pagesAsked.map((u) => /&page=(\d+)$/.exec(u)?.[1]).join() === "1,2";
    }, "a branch's PRs are read page by page: an open one on the second page still counts");
    await ok(async () => {
      const firstAsked: string[] = [];
      const firstOpen = await readBranchPrs(async (u) => {
        firstAsked.push(u);
        return json(u.endsWith("&page=1") ? [into("open", null, "o1"), ...fullPage100().slice(1)] : [into("closed", "x", "h-last")]);
      }, cfg, null, "b");
      const exactAsked: string[] = [];
      const hundred = await readBranchPrs(async (u) => {
        exactAsked.push(u);
        return json(u.endsWith("&page=1") ? fullPage100() : []);
      }, cfg, null, "b");
      return firstOpen?.open === true && firstAsked.length === 2 && hundred !== null && hundred.closedHeads.length === 100 && exactAsked.length === 2;
    }, "an open PR on the first page still counts once a second is read, and exactly 100 PRs take two requests and read whole");
    await ok(async () => {
      const capped: string[] = [];
      const threw = await throws(() => readBranchPrs(async (u) => {
        capped.push(u);
        return json(fullPage100());
      }, cfg, null, "b"), "1,000 or more");
      return threw && capped.map((u) => /&page=(\d+)$/.exec(u)?.[1]).join() === "1,2,3,4,5,6,7,8,9,10";
    }, "1,000 or more PRs from one branch is an error after ten pages, not a branch freed");
    await ok(async () => (await throws(() => readBranchPrs(prAnswer({}, 403, { "x-ratelimit-remaining": "0" }), cfg, null, "b"), "rate limit is spent")) && (await throws(() => readBranchPrs(prAnswer({}, 429, { "x-ratelimit-remaining": "0" }), cfg, null, "b"), "rate limit is spent")) && (await throws(() => readBranchPrs(prAnswer({}, 403), cfg, null, "b"), "answered 403")), "a spent rate limit is named as such, and another refusal by its status");
    await ok(() => throws(() => readBranchPrs(answering(new Response("reflected-secret <html>", { status: 200 })), cfg, null, "b"), "isn't JSON", "reflected-secret"), "a GitHub body that isn't JSON is an error that doesn't quote it");
    await ok(async () => (await throws(() => readBranchPrs(answering(json(null)), cfg, null, "b"), "isn't a list")) && (await throws(() => readOpenPrs(answering(json({ message: "x" })), cfg, null), "isn't a list")), "GitHub JSON that isn't a list, null among it, is an error that says so");
    await ok(async () => {
      const brainNull = await readClaims(answering(json(null)), cfg, "k", ["SMD-1"]);
      const claimsNull = await readClaims(stable(json(null)), cfg, "k", ["SMD-1"]);
      return "unreadable" in brainNull && brainNull.unreadable.includes("isn't an object") && !("unreadable" in claimsNull) && (claimsNull.get("SMD-1") as { unreadable: string }).unreadable.includes("shape");
    }, "JSON null from the brain, as its tier or a claim list, is a reason that names its shape, not a body that isn't JSON");
    await ok(() => throws(() => readOpenPrs(prAnswer({}, 500), cfg, null), "answered 500"), "a failed open-PR list is an error, not an empty list");
    await ok(async () => {
      const saved = TIME_LIMITS.request;
      TIME_LIMITS.request = 20;
      try {
        const stall: Fetch = (_u, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
        const ended = (read: Promise<unknown>) => Promise.race([read.then(() => "answered", () => "ended"), Bun.sleep(2_000).then(() => "hung")]);
        return (await ended(readOpenPrs(stall, cfg, null))) === "ended" && (await ended(readBranchPrs(stall, cfg, null, "b"))) === "ended" && (await ended(readClaims(stall, cfg, "k", ["SMD-1"]))) === "ended";
      } finally {
        TIME_LIMITS.request = saved;
      }
    }, "a GitHub or brain request that stalls ends at its time limit");
    const openUrls: string[] = [];
    const openHeaders: unknown[] = [];
    const openRows = [{ number: 5, title: "T", body: null, head: { ref: "h-5" }, user: { login: "L" } }, { number: 6, title: "U", body: "B", head: { ref: "h-6" }, user: null }];
    const token = `ghp_${"t".repeat(36)}`;
    const listed = await readOpenPrs(async (u, init) => {
      openUrls.push(u);
      openHeaders.push((init?.headers as Record<string, string>).Authorization);
      return json(openRows);
    }, cfg, token);
    await readOpenPrs(async (_u, init) => {
      openHeaders.push((init?.headers as Record<string, string>).Authorization);
      return json([]);
    }, cfg, null);
    await ok(() => JSON.stringify(listed) === JSON.stringify([{ number: 5, title: "T", body: "", head: "h-5", author: "L" }, { number: 6, title: "U", body: "B", head: "h-6", author: "" }]) && openUrls.join() === "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=open&per_page=100&page=1", "the open PRs are read with their number, title, body, head branch and author, 100 a page");
    await ok(() => openHeaders[0] === `Bearer ${token}` && openHeaders[1] === undefined, "a GitHub token goes in GitHub's Authorization header, and no token sends none");
    const gitStub = (fail = ""): Runner => async (cmd) => {
      if (fail && cmd.includes(fail)) return { code: 128, stdout: "", stderr: "fatal: no" };
      return { code: 0, stderr: "", stdout: cmd.includes("ls-remote") ? "a1\trefs/heads/main\n" : cmd.includes("worktree") ? "worktree /r\nHEAD a1\nbranch refs/heads/main\n" : "a1 main\n" };
    };
    await ok(() => throws(() => readBranches(gitStub("ls-remote"), cfg), "exited 128"), "a git read that fails is an error, not no branches");
    await ok(async () => (await throws(() => readBranches(gitStub("for-each-ref"), cfg), "exited 128")) && (await throws(() => readBranches(gitStub("worktree"), cfg), "exited 128")), "a failed read of the main checkout's branches or worktrees is an error too");
    const pages: unknown[] = [];
    const vars: Record<string, unknown>[] = [];
    const boardGql = (initiatives: number, labelCopies = 1, errors: { message: string }[] = []): Gql => async <T>(query: string, variables: Record<string, unknown> = {}) => {
      vars.push({ query: query.includes("initiatives(") ? "initiatives" : query.includes("issueLabels") ? "labels" : "board", ...variables });
      if (query.includes("initiatives(")) return { data: { initiatives: { nodes: Array.from({ length: initiatives }, (_, i) => ({ id: `i${i}`, name: "I" })) } } as T, errors: [] };
      if (query.includes("issueLabels")) return { data: { issueLabels: { nodes: [...Array.from({ length: labelCopies }, () => ({ id: "L-ready", name: "agent-ready" })), { id: "L-back", name: "agent-handed-back" }] } } as T, errors: [] };
      pages.push(variables.after);
      const first = variables.after === null;
      return { data: { issues: { pageInfo: { hasNextPage: first, endCursor: first ? "cursor-1" : null }, nodes: [issue({ identifier: first ? "SMD-1" : "SMD-2" })] } } as T, errors };
    };
    const two = await readBoard(boardGql(1), { ...cfg, team: "QA" }, ["QA-2", "QA-1", "qa-1", "SMD-3", "QA-x", "QA-2"]).catch(() => null);
    await ok(() => two?.tickets.map((t) => t.identifier).join() === "SMD-1,SMD-2" && JSON.stringify(pages) === JSON.stringify([null, "cursor-1"]) && two.readyLabelId === "L-ready" && two.handedBackLabelId === "L-back", "the board reads every page, each from the last one's cursor, with both labels' ids");
    await ok(() => {
      const [ini, lab, firstPage] = vars;
      return ini.query === "initiatives" && ini.name === "Initiative" && lab.query === "labels" && lab.team === "QA" && JSON.stringify(lab.names) === JSON.stringify(["agent-ready", "agent-handed-back"]) && firstPage.query === "board" && firstPage.team === "QA" && JSON.stringify(firstPage.numbers) === "[1,2]" && !("label" in firstPage) && firstPage.initiative === "i0" && firstPage.after === null;
    }, "the queries ask for the configured initiative by name, both labels on the team, and the board by team, the approved tickets' numbers (this team's alone, each once, any case) and the initiative's id");
    vars.length = 0;
    const none = await readBoard(boardGql(1), cfg, []);
    await ok(() => none.tickets.length === 0 && none.readyLabelId === "L-ready" && !vars.some((v) => v.query === "board"), "no approved ticket asks no board: the labels and initiative alone are read");
    vars.length = 0;
    pages.length = 0;
    await readBoard(boardGql(1), cfg, Array.from({ length: 150 }, (_, i) => `SMD-${i + 1}`));
    await ok(() => { const asked = vars.filter((v) => v.query === "board" && v.after === null).map((v) => (v.numbers as number[]).length); return asked.join() === "100,50"; }, `the approved numbers are asked a hundred at a time (${vars.filter((v) => v.query === "board").length} reads)`);
    await ok(async () => (await throws(() => readBoard(boardGql(0), cfg), "0 initiatives")) && (await throws(() => readBoard(boardGql(2), cfg), "2 initiatives")) && (await throws(() => readBoard(boardGql(1, 2), cfg), "2 labels named agent-ready")), "no initiative, two of one name, or two labels of one name is an error");
    await ok(() => throws(() => readBoard(boardGql(1, 1, [{ message: "assignee: not authorized" }]), cfg, ["SMD-1"]), "GraphQL error"), "a board answered with an error, partial data and all, is an error, not a board");
    await ok(() => APPROVED_QUERY.includes("number: { in: $numbers }") && APPROVED_QUERY.includes("description") && !APPROVED_QUERY.includes("history(") && !APPROVED_QUERY.includes("labels: { some"), "the ready board asks by number, with the description and no history, and not by label");
    const labelledVars: Record<string, unknown>[] = [];
    const labelled = await readLabelled(async <T>(q: string, v: Record<string, unknown> = {}) => {
      labelledVars.push(v);
      const first = v.after === null;
      return { data: { issues: { pageInfo: { hasNextPage: first, endCursor: first ? "c1" : null }, nodes: first ? [{ identifier: "SMD-7", state: { name: "Backlog" } }, { identifier: "SMD-6", state: { name: "Icebox" } }, { identifier: "SMD-5", state: { name: "Backlog" }, labels: { nodes: [{ name: "agent-ready" }, { name: "agent-handed-back" }] } }] : [{ identifier: "SMD-8", state: { name: "Backlog" }, labels: { nodes: [{ name: "agent-ready" }] } }] } } as T, errors: [] };
    }, cfg, "i0");
    await ok(() => labelled.join() === "SMD-7,SMD-8" && LABELLED_QUERY.includes("state { name }") && LABELLED_QUERY.includes("labels(first: 50) { nodes { name } }") && labelledVars[0].label === "agent-ready" && labelledVars[0].initiative === "i0" && labelledVars[1].after === "c1", "the labelled tickets are read by the ready label in the initiative, every page");
  });

  await section("the approvals as the brain answers them (SMD-5000 PR 2a)", async () => {
    const BASE = "http://127.0.0.1:8010/api";
    const row = (over: Record<string, unknown> = {}) => ({
      id: "ap-1", seq: 5, ticket: "SMD-1", titleSha256: "a".repeat(64), descriptionSha256: "b".repeat(64), textCopiedAt: T0, linearUpdatedAt: T0, policy: "p", reasons: "r",
      decider: { name: "op", agentId: OPERATOR_AGENT, kind: "operator", declared: false }, approvedAt: T0, closedAt: null, closeReason: null, closedBy: null, withdrawnBy: null,
      live: true, notLive: null, matchesCopy: true, ...over,
    });
    const page = (rows: unknown[], truncated = false, nextBeforeSeq: number | null = null) => ({ ticket: null, approvals: rows, truncated, nextBeforeSeq });
    const brainAt = (pages: Record<string, () => Response>, sent: { url: string; init?: RequestInit }[] = [], who: unknown = { agentId: OWN_AGENT }): Fetch => async (u, init) => {
      sent.push({ url: u, init });
      if (u === `${BASE}/v1/brain`) return json({ tier: "stable" });
      if (u === `${BASE}/v1/whoami`) return json(who);
      const at = u.slice(`${BASE}/v1/approvals`.length);
      return pages[at]?.() ?? json({ code: "NO_ROUTE" }, 404);
    };
    const KEY = "k".repeat(64);
    const sent: { url: string; init?: RequestInit }[] = [];
    const read = await readApprovals(brainAt({ "": () => json(page([row(), row({ id: "ap-2", seq: 4, ticket: "smd-2" })], true, 4)), "?before_seq=4": () => json(page([row({ id: "ap-3", seq: 3 })])) }, sent), cfg, KEY);
    await ok(() => !("unreadable" in read) && read.ownAgentId === OWN_AGENT && read.of("SMD-1").map((a) => a.id).join() === "ap-1,ap-3" && read.of("smd-2").length === 1 && read.of("SMD-2")[0].ticket === "smd-2" && read.tickets.sort().join() === "SMD-1,SMD-2", "the listing is read page by page by its cursor, every ticket's open approvals by its key in any case, and the runner's own agent id");
    await ok(() => sent.every((x) => (x.init?.headers as Record<string, string>)["x-brain-key"] === KEY && !x.url.includes(KEY) && x.init?.redirect === "manual") && sent.map((x) => x.url.slice(BASE.length)).join() === "/v1/brain,/v1/whoami,/v1/approvals,/v1/approvals?before_seq=4", "the key goes in its header and no URL, no redirect is followed, and the stable tier, whoami and the listing are asked in order");
    const a = !("unreadable" in read) ? read.of("SMD-1")[0] : null;
    await ok(() => a !== null && a.policy === "p" && a.reasons === "r" && a.decider.kind === "operator" && a.decider.agentId === OPERATOR_AGENT && a.live && a.notLive === null && a.linearUpdatedAt === T0 && a.titleSha256 === "a".repeat(64), "an approval's fields are read as the brain gives them");
    const why = async (f: Fetch, key: string | null = KEY, c = cfg) => { const r = await readApprovals(f, c, key); return "unreadable" in r ? r.unreadable : "read"; };
    await ok(async () => (await why(brainAt({}), null)).includes("no brain key") && (await why(brainAt({}), KEY, { ...cfg, restUrl: null })).includes("no REST URL"), "no key, or no REST URL, is a reason, and nothing is asked");
    await ok(async () => (await why(async (u) => (u.endsWith("/v1/brain") ? json({ tier: "canary" }) : json({})))).includes("not stable"), "a brain not of the stable tier is a reason");
    await ok(async () => (await why(brainAt({}))).includes("no ticket_approvals route") && (await why(brainAt({ "": () => json({}, 405) }))).includes("no ticket_approvals route"), "a brain before PR 1b (404 NO_ROUTE, or 405) says so");
    await ok(async () => (await why(brainAt({ "": () => json({ code: "OTHER" }, 404) }))) === "ticket_approvals answered 404" && (await why(brainAt({ "": () => json({}, 500) }))) === "ticket_approvals answered 500", "any other refusal names its status");
    await ok(async () => (await why(brainAt({}, [], { name: "x" }))).includes("names no agent id") && (await why(async (u) => (u.endsWith("/v1/brain") ? json({ tier: "stable" }) : json({}, 401)))).includes("whoami answered 401"), "a key the brain names no agent id for, or a whoami refused, is a reason: its own approvals couldn't be told");
    await ok(async () => (await why(brainAt({ "": () => json(page([row({ closedAt: T0 })])) }))).includes("shape") && (await why(brainAt({ "": () => json(page([row({ live: "yes" })])) }))).includes("shape") && (await why(brainAt({ "": () => json(page([row({ titleSha256: "A".repeat(64) })])) }))).includes("shape") && (await why(brainAt({ "": () => json(page([row({ decider: { name: "x" } })])) }))).includes("shape") && (await why(brainAt({ "": () => json(page([row({ notLive: "x" })])) }))).includes("shape") && (await why(brainAt({ "": () => json({ ticket: "SMD-1", approvals: [] }) }))).includes("shape"), "a closed approval, a live that isn't a boolean, a hash not in lower hex, a decider without its id, a not-live that isn't a list, or one ticket's read in place of the listing, is a shape the runner doesn't read");
    await ok(async () => (await why(brainAt({ "": () => new Response("<html>", { status: 200 }) }))).includes("isn't JSON"), "a body that isn't JSON says so");
    await ok(async () => (await why(brainAt({ "": () => json(page([row()], true, null)) }))).includes("no cursor") && (await why(brainAt({ "": () => json(page([row()], true, 4)), "?before_seq=4": () => json(page([row()], true, 4)) }))).includes("no cursor"), "a cut page with no cursor, or one that doesn't move down, is a reason: never read forever");
    await ok(async () => (await why(async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); })).includes("no answer in"), "a request that throws is a reason, naming a time limit");
    let asked = 0;
    const endless: Fetch = async (u) => {
      if (u.endsWith("/v1/brain")) return json({ tier: "stable" });
      if (u.endsWith("/v1/whoami")) return json({ agentId: OWN_AGENT });
      asked++;
      return json(page([row()], true, 1_000_000 - asked));
    };
    await ok(async () => (await why(endless)).includes(`more than ${APPROVAL_PAGES * 1000} open approvals`) && asked === APPROVAL_PAGES, `the listing stops at its page limit, read no further (${asked} pages)`);
    const one = (answer: () => Response) => readTicketApprovals(async (u) => (u === `${BASE}/v1/approvals?ticket=SMD-1` ? answer() : json({}, 404)), cfg, KEY, "SMD-1");
    await ok(async () => {
      const open = await one(() => json({ ticket: "SMD-1", copy: null, approvals: [row(), row({ id: "gone", closedAt: T0 })], historyTruncated: false, closedMore: 0 }));
      const listing = await one(() => json(page([row()])));
      const refused = await one(() => json({}, 500));
      const odd = await one(() => json({ ticket: "SMD-1", approvals: [row({ live: "yes" })] }));
      const thrown = await readTicketApprovals(async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); }, cfg, KEY, "SMD-1");
      const noKey = await readTicketApprovals(async () => json({}), cfg, null, "SMD-1");
      return Array.isArray(open) && open.length === 1 && open[0].id === "ap-1" && "unreadable" in listing && listing.unreadable.includes("shape") && "unreadable" in refused && refused.unreadable.includes("500") && "unreadable" in odd && "unreadable" in thrown && thrown.unreadable.includes("no answer in") && "unreadable" in noKey;
    }, "one ticket's approvals read again (SMD-5000 PR 2b): its open ones alone, the closed left out; the listing's shape, a refusal, an approval it can't read, a request that throws, no key: each a reason, never a throw");
    await ok(() => approvalOf(row({ linearUpdatedAt: undefined, policy: undefined, reasons: undefined, notLive: undefined })) !== null && approvalOf(row({ decider: { name: "x", agentId: "y" } }))?.decider.kind === null, "absent optional fields read as none");

    const root = mkdtempSync(join(tmpdir(), "agent-runner-lastruns-"));
    try {
      const write = (run: string, rec: Record<string, unknown> | string) => {
        mkdirSync(join(root, "runs", run), { recursive: true });
        writeFileSync(join(root, "runs", run, "record.json"), typeof rec === "string" ? rec : JSON.stringify(rec));
      };
      const rec = (ticket: string, startedAt: string, outcome: string | null) => ({ run: startedAt, ticket, startedAt, outcome, owed: [], steps: [] });
      await ok(() => { const r = lastRuns(join(root, "absent")); return !("unreadable" in r) && r.last.size === 0; }, "no runs directory is no runs");
      write("2026-11-01T00-00-00-000Z", rec("SMD-1", "2026-11-01T00:00:00.000Z", "work-failure"));
      write("2026-11-02T00-00-00-000Z", rec("SMD-1", "2026-11-02T00:00:00.000Z", "env-failure"));
      write("2026-11-03T00-00-00-000Z", rec("smd-2", "2026-11-03T00:00:00.000Z", null));
      const r1 = lastRuns(root);
      await ok(() => !("unreadable" in r1) && r1.last.get("SMD-1")?.startedAt === "2026-11-01T00:00:00.000Z" && r1.last.get("SMD-1")?.outcome === "work-failure" && r1.last.get("SMD-2")?.outcome === null, "each ticket's last run that counts: an env failure's aside, a run not yet ended counted, the ticket in any case");
      const r2 = lastRuns(root, "2026-11-01T00-00-00-000Z");
      await ok(() => !("unreadable" in r2) && !r2.last.has("SMD-1"), "a publish's own run is left out");
      write("2026-11-04T00-00-00-000Z", "{ torn");
      await ok(() => "unreadable" in lastRuns(root), "a record that can't be read, nor its ticket, holds every ticket");
      write("2026-11-04T00-00-00-000Z", JSON.stringify({ ticket: "SMD-3", torn: true }));
      const r3 = lastRuns(root);
      await ok(() => !("unreadable" in r3) && r3.held.get("SMD-3")?.includes("can't be read") === true && r3.last.has("SMD-1"), "a record that isn't one the runner writes holds its own ticket alone");
      write("2026-11-04T00-00-00-000Z", rec("SMD-3", "2026-11-04T00:00:00.000Z", null));
      write("2026-11-05T00-00-00-000Z", JSON.stringify({ run: "2026-11-05T00-00-00-000Z", startedAt: "2026-11-05T00:00:00.000Z", outcome: null, owed: [], steps: [] }));
      await ok(() => { try { const r = lastRuns(root); return "unreadable" in r && r.unreadable.includes("2026-11-05"); } catch { return false; } }, "a record that reads but names no ticket holds every ticket, and never throws out of the read (review pass 1)");
      write("2026-11-05T00-00-00-000Z", JSON.stringify({ run: "2026-11-05T00-00-00-000Z", ticket: "SMD-4", outcome: null, owed: [], steps: [] }));
      await ok(() => { const r = lastRuns(root); return !("unreadable" in r) && r.held.has("SMD-4") && !r.last.has("SMD-4"); }, "one that names its ticket and no start holds that ticket");
      const facts = await readApprovalFacts(brainAt({ "": () => json(page([row()])) }), cfg, KEY, root);
      await ok(() => { const l = facts.lastRun("SMD-1"); const h = facts.lastRun("smd-4"); return l !== null && !("unreadable" in l) && l.outcome === "work-failure" && h !== null && "unreadable" in h && facts.lastRun("SMD-9") === null; }, "the approval facts give each ticket its last run, a held one's reason, or none");
      const blind = await readApprovalFacts(brainAt({ "": () => json(page([])) }), cfg, KEY, null);
      await ok(() => { const l = blind.lastRun("SMD-1"); return l !== null && "unreadable" in l && l.unreadable.includes("no run records"); }, "no records given holds every ticket");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const hashed = toTicket(issue({ title: "Été 漢字", description: null }) as never);
    await ok(() => hashed.titleSha256 === sha256Text("Été 漢字") && hashed.descriptionSha256 === sha256Text("") && sha256Text("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" && toTicket(issue({ description: "d" }) as never).descriptionSha256 === sha256Text("d") && toTicket(issue() as never).descriptionSha256 === null, "a ticket's text is hashed as UTF-8, no description as \"\", and a read without one gives none");
  });

  await section("the claimed neighbours as the brain answers them (SMD-5137)", async () => {
    const BASE = "http://127.0.0.1:8010/api";
    const FRESH = { worker: "board-sync", stale: false, ended: false, outcome: "ok" };
    const brainOf = (beats: unknown = [FRESH], tier = "stable") => ({ tier, database: { workers: { heartbeats: beats } } });
    const neighboursOf = (body: unknown) => ({ ticket: "SMD-1", known: true, neighbours: [], waitingRead: true, ...(body as object) });
    const brain = (brainBody: unknown, answer: (ticket: string) => Response | Promise<Response>, sent: { url: string; init?: RequestInit }[] = []): Fetch => async (u, init) => {
      sent.push({ url: u, init });
      if (u === `${BASE}/v1/brain`) return json(brainBody);
      const m = /^http:\/\/127\.0\.0\.1:8010\/api\/v1\/claims\/neighbours\?ticket=(.+)$/.exec(u);
      if (m) return answer(decodeURIComponent(m[1]));
      return json({}, 404);
    };
    const nr = async (f: Fetch, tickets = ["SMD-1"], c: Config = cfg, k: string | null = "k") => readNeighbours(f, c, k, tickets);
    const notRun = (m: Map<string, NeighboursRead>, id = "SMD-1"): string => { const r = m.get(id); return r && "notRun" in r ? r.notRun : "(read)"; };
    await ok(() => boardSyncStale(brainOf()) === null, "board-sync current: a row neither stale nor ended, its last pass not failed");
    await ok(() => (boardSyncStale(brainOf([{ ...FRESH, outcome: "failed", limited: { until: "2026-12-13T00:00:00Z", by: "linear" } }])) ?? "").includes("last pass failed") && (boardSyncStale(brainOf([{ ...FRESH, limited: { until: "2000-01-01T00:00:00Z", by: "linear" } }])) ?? "").includes("holding on Linear's rate limit"), "a rate-limit hold as board-sync writes it, its last pass failed, is not current; nor is one past its time, since no pass has cleared it (review pass 4)");
    await ok(() => [
      [{ tier: "stable", database: { workers: {} } }, "carries no worker heartbeats"], [{ tier: "stable" }, "carries no worker heartbeats"], [brainOf([]), "no board-sync heartbeat"],
      [brainOf([{ ...FRESH, worker: "sleep" }]), "no board-sync heartbeat"], [brainOf([{ ...FRESH, stale: true }]), "is stale"], [brainOf([{ ...FRESH, stale: undefined }]), "is stale"],
      [brainOf([{ ...FRESH, ended: true }]), "has stopped"], [brainOf([{ ...FRESH, outcome: "failed" }]), "last pass failed"],
      [brainOf([{ ...FRESH, outcome: null }]), "finished no pass"], [brainOf([{ ...FRESH, ended: true, outcome: "stopped" }]), "has stopped"],
      [brainOf([{ ...FRESH, limited: { until: "2099-01-01T00:00:00Z", by: "linear" } }]), "holding on Linear's rate limit until 2099-01-01T00:00:00Z"],
    ].every(([b, has]) => (boardSyncStale(b) ?? "").includes(has as string)), "board-sync stale, stopped, failed, absent or unread is said, and never read as current");
    const none: { url: string }[] = [];
    const quiet = brain(brainOf(), () => json(neighboursOf({})), none);
    const noUrl = await nr(quiet, ["SMD-1", "SMD-2"], { ...cfg, restUrl: null });
    const noKey = await nr(quiet, ["SMD-1"], cfg, null);
    const noTickets = await nr(quiet, []);
    await ok(() => notRun(noUrl).includes("no REST URL") && notRun(noUrl, "SMD-2").includes("no REST URL") && notRun(noKey).includes("no brain key") && noTickets.size === 0 && none.length === 0, "no REST URL, no key, or no ticket: nothing is asked, and every ticket says why");
    await ok(async () => notRun(await nr(brain(brainOf([FRESH], "canary"), () => json(neighboursOf({}))))).includes("not stable"), "a brain not stable is not read");
    await ok(async () => notRun(await nr(brain(brainOf([{ ...FRESH, stale: true }]), () => json(neighboursOf({}))))) === "board-sync's heartbeat is stale, so the links it copied may be old", "board-sync stale: the check doesn't run, and says why");
    const sent: { url: string; init?: RequestInit }[] = [];
    const good = await nr(brain(brainOf(), (t) => json(neighboursOf({ ticket: t, neighbours: [{ key: "SMD-11", relation: "relates_to", via: { key: "SMD-10", relation: "blocks" }, claims: [{ holder: "codex", piece: "PR 2", label: "ignored", state: "live", expiresAt: "2026-12-20T00:00:00.000Z", waiting: null }] }] })), sent), ["SMD-1", "SMD 2"]);
    await ok(() => JSON.stringify(good.get("SMD-1")) === JSON.stringify({ known: true, neighbours: [{ key: "SMD-11", relation: "relates_to", via: { key: "SMD-10", relation: "blocks" }, claims: [{ holder: "codex", piece: "PR 2", state: "live", expiresAt: "2026-12-20T00:00:00.000Z" }] }] }), "an answer read: known, each neighbour, how it stands, the ticket between, and each claim's holder, piece, state and lease (never its label)");
    await ok(() => sent.map((x) => x.url).join() === `${BASE}/v1/brain,${BASE}/v1/claims/neighbours?ticket=SMD-1,${BASE}/v1/claims/neighbours?ticket=SMD%202` && sent.every((x) => (x.init?.headers as Record<string, string>)["x-brain-key"] === "k" && x.init?.redirect === "manual" && x.init?.signal instanceof AbortSignal), "the brain is asked once, then each ticket, its key encoded, with the key in the header, no redirect followed, and a time limit");
    const routeless: { url: string }[] = [];
    const noRoute = await nr(brain(brainOf(), () => json({ code: "NO_ROUTE" }, 404), routeless), ["SMD-1", "SMD-2"]);
    await ok(() => notRun(noRoute).includes("no claimed_neighbours route") && notRun(noRoute, "SMD-2").includes("no claimed_neighbours route") && routeless.filter((x) => x.url.includes("/neighbours")).length === 1, "no route (a release before SMD-5137): asked once, every ticket says the check didn't run");
    const LIVE = [{ key: "SMD-9", relation: "blocks", via: null, claims: [{ holder: "codex", piece: null, state: "live", expiresAt: "2026-12-20T00:00:00.000Z" }] }];
    // Review pass 2: no route is the REST core's own refusal, by its code, wherever it comes; any other 404 is one ticket's.
    const proxy404 = await nr(brain(brainOf(), (t) => (t === "SMD-1" ? json({ code: "NOT_FOUND", message: "not found" }, 404) : json(neighboursOf({ neighbours: LIVE })))), ["SMD-1", "SMD-2"]);
    await ok(() => notRun(proxy404) === "claimed_neighbours answered 404" && JSON.stringify(proxy404.get("SMD-2")) === JSON.stringify({ known: true, neighbours: LIVE }), "a 404 that isn't the REST core's NO_ROUTE, on the first ticket too, is that ticket's alone: the next is read, its live claim with it (review pass 2)");
    const method = await nr(brain(brainOf(), () => json({ code: "METHOD_NOT_ALLOWED" }, 405)), ["SMD-1", "SMD-2"]);
    await ok(() => notRun(method).includes("no claimed_neighbours route") && notRun(method, "SMD-2").includes("no claimed_neighbours route"), "a 405 (a path the core serves another method on) is no route too");
    const lateRoute = await nr(brain(brainOf(), (t) => (t === "SMD-1" ? json(neighboursOf({ neighbours: LIVE })) : json({ code: "NO_ROUTE" }, 404))), ["SMD-1", "SMD-2", "SMD-3"]);
    await ok(() => JSON.stringify(lateRoute.get("SMD-1")) === JSON.stringify({ known: true, neighbours: LIVE }) && notRun(lateRoute, "SMD-2").includes("no claimed_neighbours route") && notRun(lateRoute, "SMD-3").includes("no claimed_neighbours route"), "NO_ROUTE after a read keeps the read, and says no route for the rest");
    const stalled: { url: string }[] = [];
    const stall = await nr(async (u) => {
      stalled.push({ url: u });
      if (u.endsWith("/v1/brain")) return json(brainOf());
      return new Response(new ReadableStream({ start: (c) => c.error(Object.assign(new Error("t"), { name: "TimeoutError" })) }), { status: 200 });
    }, ["SMD-1", "SMD-2"]);
    await ok(() => notRun(stall) === "claimed_neighbours: the request failed (no answer in 20 s)" && notRun(stall, "SMD-2").startsWith("an earlier claimed_neighbours read failed") && stalled.filter((x) => x.url.includes("/neighbours")).length === 1, "a body that stalls after its headers ends the reads, as a request that throws does, and is said as no answer, not as a body that isn't JSON (review pass 2)");
    const thrownLater = await nr(brain(brainOf(), (t) => { if (t === "SMD-2") throw new TypeError("reset"); return json(neighboursOf({ neighbours: LIVE })); }), ["SMD-1", "SMD-2", "SMD-3"]);
    await ok(() => JSON.stringify(thrownLater.get("SMD-1")) === JSON.stringify({ known: true, neighbours: LIVE }) && notRun(thrownLater, "SMD-2") === "claimed_neighbours: the request failed (TypeError)" && notRun(thrownLater, "SMD-3").startsWith("an earlier claimed_neighbours read failed"), "a request that throws after a live claim was read keeps that read: only the tickets after it say the earlier failure (review pass 2)");
    const lateMissing = await nr(brain(brainOf(), (t) => (t === "SMD-1" ? json(neighboursOf({ neighbours: LIVE })) : json({}, 404))), ["SMD-1", "SMD-2"]);
    await ok(() => JSON.stringify(lateMissing.get("SMD-1")) === JSON.stringify({ known: true, neighbours: LIVE }) && notRun(lateMissing, "SMD-2") === "claimed_neighbours answered 404", "a 404 after a ticket was read is that ticket's alone, and never erases a live claim read before it (review pass 1)");
    const hung: { url: string }[] = [];
    const ended = await nr(async (u, init) => { hung.push({ url: u }); if (u.endsWith("/v1/brain")) return json(brainOf()); void init; throw Object.assign(new Error("t"), { name: "TimeoutError" }); }, ["SMD-1", "SMD-2", "SMD-3"]);
    await ok(() => notRun(ended).endsWith("(no answer in 20 s)") && notRun(ended, "SMD-3") === "an earlier claimed_neighbours read failed (the request failed (no answer in 20 s)), so this one wasn't asked" && hung.filter((x) => x.url.includes("/neighbours")).length === 1, "a request that throws ends the reads: the rest say so and aren't asked, so a hung brain costs one time limit (review pass 1)");
    const oddThrow = await nr(async (u) => { if (u.endsWith("/v1/brain")) return json(brainOf()); throw null; });
    await ok(() => notRun(oddThrow) === "claimed_neighbours: the request failed (an error)", "a thrown value that is no Error is a check that didn't run too (review pass 1)");
    const nullKnown = await nr(brain(brainOf(), () => json(neighboursOf({ known: null }))));
    const newWord = await nr(brain(brainOf(), () => json(neighboursOf({ neighbours: [{ ...LIVE[0], relation: "follows-up2" }] }))));
    await ok(() => JSON.stringify(nullKnown.get("SMD-1")) === JSON.stringify({ known: null, neighbours: [] }) && (newWord.get("SMD-1") as { neighbours: Neighbour[] }).neighbours[0]?.relation === "follows-up2", "an explicit known: null reads as one left out, which holds; a relation word the rule doesn't know is read, its claims with it (review pass 1)");
    const mixed = await nr(brain(brainOf(), (t) => (t === "SMD-1" ? json({}, 500) : json(neighboursOf({})))), ["SMD-1", "SMD-2"]);
    await ok(() => notRun(mixed) === "claimed_neighbours answered 500" && !("notRun" in (mixed.get("SMD-2") as NeighboursRead)), "a failed read is that ticket's alone: the next is read");
    const silent = await nr(brain(brainOf(), () => json({ ticket: "SMD-1", neighbours: [], waitingRead: true })));
    await ok(() => JSON.stringify(silent.get("SMD-1")) === JSON.stringify({ known: null, neighbours: [] }), "an answer with no known reads as null, which the rule holds");
    const shapes = await Promise.all([
      new Response("not json", { status: 200 }), json(null), json([]), json(neighboursOf({ neighbours: null })), json(neighboursOf({ known: "yes" })),
      json(neighboursOf({ neighbours: [{ key: "not a key", relation: "blocks", via: null, claims: [] }] })), json(neighboursOf({ neighbours: [{ key: "SMD-2", relation: "Blocks It", via: null, claims: [] }] })),
      json(neighboursOf({ neighbours: [{ key: "SMD-2", relation: "blocks", via: { key: "SMD-3" }, claims: [] }] })), json(neighboursOf({ neighbours: [{ key: "SMD-2", relation: "blocks", claims: [] }] })),
      json(neighboursOf({ neighbours: [{ key: "SMD-2", relation: "blocks", via: null, claims: [{ holder: "x", piece: null, state: "live" }] }] })),
      json(neighboursOf({ neighbours: [{ key: "SMD-2", relation: "blocks", via: null, claims: [null] }] })),
    ].map((r) => nr(brain(brainOf(), () => r))));
    await ok(() => shapes.every((m) => notRun(m).startsWith("claimed_neighbours answered")), "a body that isn't JSON, or an answer in a shape the runner doesn't read (a neighbour or claim missing a field, a key that isn't one, a relation not a word, known not a boolean), says the check didn't run");
    const thrown = await nr(async (u) => { if (u.endsWith("/v1/brain")) return json(brainOf()); throw new TypeError("connection refused"); });
    const timedOut = await nr(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); });
    await ok(() => notRun(thrown) === "claimed_neighbours: the request failed (TypeError)" && notRun(timedOut).endsWith("the request failed (no answer in 20 s)") && notRun(timedOut).includes("/v1/brain"), "a request that throws is a check that didn't run, never the selection's failure; its message is not quoted");
    await ok(async () => notRun(await nr(async () => new Response("x", { status: 502 }))).endsWith("/v1/brain answered 502"), "the brain's own refusal is said");
  });

  await section("the whole dry run on stubs", async () => {
    const sent: { url: string; init?: RequestInit }[] = [];
    const commands: { cmd: string[]; cwd?: string }[] = [];
    const queries: string[] = [];
    const SENTINEL = "sentinel-brain-key";
    const GH_TOKEN = `ghp_${"g".repeat(36)}`;
    const boardNodes = [
      issue({ identifier: "SMD-10" }),
      issue({ identifier: "SMD-11", priority: 1 }),
      issue({ identifier: "SMD-12", priority: 4 }),
      issue({ identifier: "SMD-13", priority: 4 }),
      issue({ identifier: "SMD-14", priority: 4 }),
      issue({ identifier: "SMD-15", priority: 4, assignee: { id: "u" } }),
      issue({ identifier: "SMD-16", priority: 4 }),
      issue({ identifier: "SMD-17", priority: 4 }),
      issue({ identifier: "SMD-18", priority: 4 }),
      issue({ identifier: "SMD-19", priority: 4 }),
    ];
    const gql: Gql = async <T>(query: string) => {
      queries.push(query);
      return { data: linearData(query, boardNodes) as T, errors: [] };
    };
    const run: Runner = async (cmd, opts) => {
      commands.push({ cmd, cwd: opts?.cwd });
      const out = cmd.includes("ls-remote") ? "a1a1\trefs/heads/main\nb12b\trefs/heads/smd-12-merged\nc15c\trefs/heads/smd-15-x\n" : cmd.includes("worktree") ? "worktree /r\nHEAD e11e\nbranch refs/heads/smd-11-wip\n\nworktree /w/smd-12-tree\nHEAD f12f\nbranch refs/heads/feature-x\n" : "a1a1 main\nd13d smd-13-local\n";
      return { code: 0, stderr: "", stdout: out };
    };
    const GH = "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls";
    const lookup = (b: string) => `${GH}?state=all&per_page=100&head=${encodeURIComponent(`MHarris-SgyMd:${b}`)}&page=1`;
    const fullPage = Array.from({ length: 100 }, (_, i) => (i === 0 ? { number: 999, title: "work", body: "Closes SMD-16.", head: { ref: "feature" }, user: { login: "MHarris-SgyMd" } } : i === 1 ? { number: 1001, title: "bot work", body: "Fixes SMD-17.", head: { ref: "agent/fix" }, user: { login: "ob1-agent-runner[bot]" } } : { number: 1000 + i, title: "other", body: "Mentions SMD-10 in passing.", head: { ref: `other-${i}` }, user: { login: "someone" } }));
    const fetchStub: Fetch = async (u, init) => {
      sent.push({ url: u, init });
      const approved = approvalsAnswer(u, boardNodes);
      if (approved) return approved;
      if (u === `${GH}?state=open&per_page=100&page=1`) return json(fullPage);
      if (u === `${GH}?state=open&per_page=100&page=2`) return json([]);
      if (u === lookup("smd-12-merged")) return json([{ state: "closed", merged_at: "2026-11-01T00:00:00Z", head: { sha: "b12b" }, base: { ref: "main" } }]);
      if (u === lookup("michaelharris/smd-14-x")) return json([{ state: "closed", merged_at: null, head: { sha: "c14" }, base: { ref: "main" } }]);
      if (u === lookup("feature-x")) return json([{ state: "closed", merged_at: "2026-11-01T00:00:00Z", head: { sha: "f12f" }, base: { ref: "main" } }]);
      if (u.startsWith(`${GH}?state=all&per_page=100&head=`)) return json([]);
      if (u === "http://127.0.0.1:8010/api/v1/brain") return json({ tier: "stable", database: { workers: { heartbeats: [{ worker: "board-sync", stale: false, ended: false, outcome: "ok" }] } } });
      // SMD-5137: SMD-10's neighbour holds only a lapsed claim, SMD-18's a live one, SMD-19 the brain doesn't hold, and
      // SMD-12's read fails.
      if (u.startsWith("http://127.0.0.1:8010/api/v1/claims/neighbours?ticket=")) {
        const t = decodeURIComponent(u.slice(u.indexOf("=") + 1));
        const held = (state: string) => [{ key: "SMD-90", relation: "blocks", via: null, claims: [{ holder: "codex", piece: null, label: "x", state, expiresAt: "2026-12-20T00:00:00.000Z", waiting: null }] }];
        if (t === "SMD-12") return json({}, 500);
        return json({ ticket: t, known: t !== "SMD-19", neighbours: t === "SMD-10" ? held("lapsed") : t === "SMD-18" ? held("live") : [], waitingRead: true });
      }
      if (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=")) return json({ claims: u.includes("ticket=SMD-14&") ? [claim({ issue: "SMD-14", state: "lapsed", label: "codex@laptop michaelharris/smd-14-x" })] : u.includes("ticket=SMD-13&") ? [claim({ issue: "SMD-13", piece: "PR 2", state: "lapsed", label: "codex@laptop michaelharris/smd-13-piece" })] : [], truncated: false });
      return json({ message: "the stub doesn't know this URL" }, 404);
    };
    const result = await dryRun(cfg, { own: NO_RECORDS, gql, run, fetch: fetchStub, keys: { brain: SENTINEL, github: GH_TOKEN } });
    const verdict = (id: string) => result.verdicts.find((v) => v.identifier === id) as Verdict;
    const hdr = (s: { init?: RequestInit }) => (s.init?.headers ?? {}) as Record<string, string>;
    await ok(() => result.taken === "SMD-10" && result.verdicts[0].identifier === "SMD-11" && verdict("SMD-11").reasons.join() === "worktree /r (on smd-11-wip: no PR)", "the dry run skips the urgent ticket a worktree holds, and takes the next");
    await ok(() => verdict("SMD-12").reasons.join() === "a run takes one ticket, and SMD-10 comes first" && verdict("SMD-14").reasons.join() === "a run takes one ticket, and SMD-10 comes first", "a branch merged into main at its head, a worktree named by its path on such a branch, and a lapsed claim whose labelled branch's PR closed, free their tickets");
    await ok(() => verdict("SMD-13").reasons[0] === "branch smd-13-local (no PR)", "a local branch of the main checkout, with no PR, holds its ticket");
    await ok(() => verdict("SMD-13").reasons[1] === 'a lapsed claim on its piece "PR 2" by codex (codex@laptop michaelharris/smd-13-piece)' && !sent.some((s) => s.url === lookup("michaelharris/smd-13-piece")), "a piece claim holds its ticket, and its label's branch isn't looked up");
    await ok(() => verdict("SMD-15").reasons.join() === "assigned to someone" && !sent.some((s) => s.url.includes("smd-15") || s.url.includes("SMD-15")), "a ticket failing the board checks gets no claim or PR lookup");
    await ok(() => verdict("SMD-16").reasons.join() === "open PR 999 by MHarris-SgyMd" && verdict("SMD-17").reasons.join() === "open PR 1001 by ob1-agent-runner[bot]" && verdict("SMD-10").reasons.length === 0, "a PR body of the maintainer's or the bot's holds its ticket, and other people's bodies hold none");
    await ok(() => sent.length > 0 && sent.every((s) => (s.init?.method ?? "GET") === "GET" && s.init?.redirect === "manual" && (s.init as { verbose?: boolean }).verbose === false && (s.init as { tls?: { rejectUnauthorized?: boolean } }).tls?.rejectUnauthorized === true) && queries.every((q) => !/^\s*mutation\b/.test(q)), "every request is a GET or a GraphQL query, follows no redirect, logs nothing and checks TLS: it writes nothing");
    await ok(() => sent.length > 0 && sent.every((s) => s.init?.signal instanceof AbortSignal), "every request carries an abort signal");
    const claimUrls = sent.filter((s) => s.url.includes("/v1/claims?"));
    await ok(() => claimUrls.length === 9 && claimUrls.every((s) => /^http:\/\/127\.0\.0\.1:8010\/api\/v1\/claims[?]ticket=SMD-1[0-46-9]&include_ended=true&limit=1000$/.test(s.url) && hdr(s)["x-brain-key"] === SENTINEL) && sent.every((s) => !s.url.includes(SENTINEL)), "each candidate's claims are asked of the configured brain by ticket, with include_ended and limit 1000, the key in a header and in no URL");
    await ok(() => sent.filter((s) => s.url.startsWith("https://api.github.com/")).every((s) => hdr(s).Authorization === `Bearer ${GH_TOKEN}` && !JSON.stringify(hdr(s)).includes(SENTINEL)) && sent.filter((s) => !s.url.startsWith("https://api.github.com/")).every((s) => !JSON.stringify(hdr(s)).includes(GH_TOKEN)), "the GitHub token goes to GitHub alone, and the brain key to the brain alone");
    await ok(() => ["smd-12-merged", "smd-13-local", "smd-11-wip", "feature-x", "michaelharris/smd-14-x"].every((b) => sent.some((s) => s.url === lookup(b))), "each branch or worktree naming a candidate, and each claim's labelled branch, is looked up with state=all and the owner");
    await ok(() => sent.filter((s) => s.url.includes("pulls?state=open")).map((s) => s.url).join() === `${GH}?state=open&per_page=100&page=1,${GH}?state=open&per_page=100&page=2`, "the open PRs are listed with state=open, 100 a page, and a full first page brings the second");
    const nearUrls = sent.filter((s) => s.url.includes("/v1/claims/neighbours"));
    await ok(() => nearUrls.map((s) => s.url.slice(s.url.indexOf("=") + 1)).join() === "SMD-10,SMD-12,SMD-14,SMD-18,SMD-19" && nearUrls.every((s) => hdr(s)["x-brain-key"] === SENTINEL), "the neighbours are asked, by the brain key in its header, only for the candidates their own work leaves clear: none for a ticket a worktree, branch, PR or claim holds, or the board checks fail (review pass 1)");
    await ok(() => result.taken === "SMD-10" && verdict("SMD-10").notes?.length === 0, "a lapsed claim on a neighbour leaves the ticket taken, with no note");
    await ok(() => verdict("SMD-18").reasons.join() === "a live claim on its neighbour SMD-90 (blocks it) by codex, until 2026-12-20T00:00:00.000Z", "a live claim on a neighbour holds its ticket");
    await ok(() => verdict("SMD-19").reasons.join() === "the brain holds no row of its own for it (board-sync has not taken it in yet), so whether a ticket near it is claimed is not known", "a ticket the brain doesn't hold is held");
    await ok(() => verdict("SMD-12").reasons.join() === "a run takes one ticket, and SMD-10 comes first" && verdict("SMD-12").notes?.join() === "the neighbour check did not run: claimed_neighbours answered 500" && verdict("SMD-16").notes?.length === 0, "a neighbour read that fails holds nothing and leaves a note beside the verdict; a ticket held by its own work has none");
    const lsRemotes = commands.filter((c) => c.cmd.includes("ls-remote"));
    await ok(() => lsRemotes.length === 1 && lsRemotes[0].cmd.includes("https://github.com/MHarris-SgyMd/OB1.git") && lsRemotes[0].cwd === "/", "ls-remote reads this repo, where the App's branches are too, from outside any repository");
    const local = (verb: string) => commands.find((c) => c.cmd.includes(verb));
    await ok(() => commands.every((c) => c.cmd[0] === "git" && c.cmd.slice(1, 1 + GIT_SAFE.length).join(" ") === GIT_SAFE.join(" ")) && local("for-each-ref")?.cmd.slice(1 + GIT_SAFE.length).join(" ") === "-C /home/x/src/repo for-each-ref --format=%(objectname) %(refname:lstrip=2) refs/heads" && local("worktree")?.cmd.slice(1 + GIT_SAFE.length).join(" ") === "-C /home/x/src/repo worktree list --porcelain", "every git call starts with the safe arguments, and the main checkout's branches, named whole, and worktrees are read there");
    const text = render(result, cfg);
    await ok(() => text.includes("      - a run takes one ticket, and SMD-10 comes first\n      note: the neighbour check did not run: claimed_neighbours answered 500"), "the text gives each note under the verdict's reasons");
    await ok(() => text.includes("A run would take SMD-10.") && text.includes(`  SMD-13     skip  t\n      approved by maintainer-operator (operator key) at ${T0}, under no policy, of the text board-sync copied at Linear's ${T0}\n      - branch smd-13-local (no PR)`) && text.includes("reads only"), "the text names the ticket a run would take, and lists each skip with its approval (who, what key, when, under what policy) and its reasons");
    await ok(() => text.includes("10 open ticket(s) with an open approval in the brain") && !text.includes("Labelled agent-ready"), "the text counts the approved tickets, and lists no labelled ones unless asked");
    await ok(() => render({ tickets: 1, board: NO_BOARD, approvalsNote: null, approvals: NO_APPROVALS, claimsNote: null, taken: null, verdicts: [{ identifier: "SMD-1", title: "t", take: false, reasons: ["x"] }] }, cfg).endsWith("A run would take nothing: every ticket has a reason above.") && render({ tickets: 0, board: NO_BOARD, approvalsNote: null, approvals: NO_APPROVALS, claimsNote: null, taken: null, verdicts: [] }, cfg).endsWith("A run would take nothing."), "with nothing taken, the last line says why: every ticket has a reason, or there is none");
    const before = sent.length;
    const blind = await dryRun(noUrl, { own: NO_RECORDS, gql, run, fetch: fetchStub, keys: { brain: SENTINEL, github: null } });
    await ok(() => blind.taken === null && blind.approvalsNote?.includes("no REST URL") === true && blind.tickets === 0 && render(blind, noUrl).includes("Approvals can't be read: the config names no REST URL") && render(blind, noUrl).includes("would take nothing, since approvals can't be read") && !sent.slice(before).some((s) => s.url.includes("pulls?state=all")), "with approvals unreadable it reads no ticket, takes nothing, says why, and looks up no branch's PRs");
    await ok(() => !sent.slice(before).some((s) => s.url.includes("/v1/claims/neighbours")), "with claims unreadable, no neighbours are asked: a run takes nothing then");
    // SMD-5000 PR 2a: the labelled tickets no approval counts for, listed when asked (the dry run's main asks).
    const labelledGql: Gql = async <T>(query: string) => (query === LABELLED_QUERY ? { data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ identifier: "SMD-10", state: { name: "Backlog" } }, { identifier: "SMD-99", state: { name: "Backlog" } }] } } as T, errors: [] } : gql<T>(query));
    const listed = await dryRun(cfg, { own: NO_RECORDS, gql: labelledGql, run, fetch: fetchStub, keys: { brain: SENTINEL, github: GH_TOKEN }, listLabelled: true });
    const blindListed = await dryRun(noUrl, { own: NO_RECORDS, gql: labelledGql, run, fetch: fetchStub, keys: { brain: SENTINEL, github: GH_TOKEN }, listLabelled: true });
    await ok(() => blindListed.labelled === undefined && render(blindListed, noUrl).includes("No ticket was read: the approvals in the brain, which name the tickets to read, can't be read.") && !render(blindListed, noUrl).includes("0 open ticket(s)") && LABELLED_QUERY.includes('state: { type: { eq: "backlog" } }'), "with approvals unread, no labelled list and no count of approved tickets: both unknown (review pass 2); the list holds Backlog tickets alone");
    await ok(() => render(listed, cfg).includes("A tick with its gates open would mirror the approvals onto agent-ready (the dry run writes nothing): take it off SMD-99, each once its own reads still find no approval that counts, 10 tickets a tick at most.") && !render(result, cfg).includes("would mirror"), "asked for the labelled list, the dry run says what a tick would mirror, writing nothing (SMD-5000 PR 2b); unasked, it says nothing of it");
    await ok(() => listed.labelled?.join() === "SMD-99" && render(listed, cfg).includes("Labelled agent-ready with no approval that counts, so not taken (the label approves nothing since SMD-5000; approve_ticket does): SMD-99.") && result.labelled === undefined, "asked, the dry run lists the labelled tickets no approval counts for (an approved one not among them); unasked, it reads none");
    const failingLabelled: Gql = async <T>(query: string) => (query === LABELLED_QUERY ? { data: null as T, errors: [{ message: "refused" }] } : gql<T>(query));
    const noList = await dryRun(cfg, { own: NO_RECORDS, gql: failingLabelled, run, fetch: fetchStub, keys: { brain: SENTINEL, github: GH_TOKEN }, listLabelled: true });
    await ok(() => noList.labelled === undefined && noList.labelledNote?.startsWith("the labelled tickets couldn't be read") === true && noList.taken === result.taken && render(noList, cfg).includes("the labelled tickets couldn't be read") && !render(noList, cfg).includes("would mirror"), "a labelled read that fails is a note: the verdicts stand, and no mirror is said (SMD-5000 PR 2b review pass 1)");
    // SMD-5001 PR 3: whose words each ticket holds, read when asked (the dry run's main asks; the tick doesn't): the
    // brain's class of each ticket's text (the approved text's, by its hashes, where a ticket passed on an approval),
    // and the GitHub check of each source a trusted class rests on unchecked.
    const provSent: string[] = [];
    const SHA40 = "abc1234" + "0".repeat(33);
    const provCfg = { ...cfg, maintainerGithubLogin: "the-maintainer" } as Config;
    const provBody = (t: string, cls: unknown) => ({ ticket: t, copy: { title_sha256: "a".repeat(64), description_sha256: "b".repeat(64), copied_at: T0, linear_updated_at: null }, text: { titleSha256: "a".repeat(64), descriptionSha256: "b".repeat(64), from: "copy" }, class: cls, records: [], historyTruncated: false, more: 0 });
    const provFetchOf = (noRoute: boolean): Fetch => (u, init) => {
      if (u.startsWith("http://127.0.0.1:8010/api/v1/provenance/")) {
        provSent.push(u);
        if (noRoute) return Promise.resolve(json({ code: "NO_ROUTE" }, 404));
        const t = decodeURIComponent(u.slice(u.lastIndexOf("/") + 1).split("?")[0]);
        if (t === "SMD-11") return Promise.resolve(json({}, 500));
        return Promise.resolve(json(provBody(t, t === "SMD-10"
          ? { class: "trusted", by: "sources", records: 1, why: "every source trusted, the GitHub ones for the runner to check", outside: [], unchecked: [{ kind: "pr", ref: "MHarris-SgyMd/OB1#12" }, { kind: "commit", ref: SHA40 }] }
          : t === "SMD-12" ? { class: "outside", by: "sources", records: 1, why: "https://x: a source of kind url counts as outside", outside: [{ record: null, kind: "url", ref: "https://x", writer: "w", why: "a source of kind url counts as outside" }], unchecked: [{ kind: "pr", ref: "77" }] }
          : { class: "unknown", by: null, records: 0, why: "no provenance record for this text", outside: [], unchecked: [] })));
      }
      if (u === "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls/12") { provSent.push(u); return Promise.resolve(json({ number: 12, state: "closed", merged_at: T0, base: { ref: "main" }, user: { login: "a-stranger" } })); }
      if (u === `https://api.github.com/repos/MHarris-SgyMd/OB1/compare/main...${SHA40}?per_page=1`) { provSent.push(u); return Promise.resolve(json({ status: "behind", merge_base_commit: { sha: SHA40 } })); }
      return fetchStub(u, init);
    };
    const withProv = await dryRun(provCfg, { own: NO_RECORDS, gql, run, fetch: provFetchOf(false), keys: { brain: SENTINEL, github: GH_TOKEN }, provenance: true });
    const provText = render(withProv, provCfg);
    const p10 = withProv.provenance?.["SMD-10"];
    const reads = provSent.filter((u) => u.includes("/v1/provenance/"));
    await ok(() => withProv.taken === result.taken && p10 !== undefined && !("unreadable" in p10.read) && p10.read.class === "trusted" && p10.checks.map((c) => c.verdict).join() === "fails,holds"
      && provText.includes("A run would take SMD-10.")
      && provText.includes("Whose words each ticket holds (SMD-5001) is read for a person, under each ticket: the selection reads none of it until SMD-5002, and an operator's approval reads none.")
      && provText.includes(`      its text is trusted (by its records' sources): every source trusted, the GitHub ones for the runner to check; but of its 2 GitHub sources, 1 fails, so an agent decider's approval of it would not count, once SMD-5002 counts one\n      GitHub source pr MHarris-SgyMd/OB1#12: FAILS (an agent decider's approval of this text would not count, once SMD-5002 counts one), #12 was opened by a-stranger, not under the maintainer's login (the-maintainer)\n      GitHub source commit ${SHA40}: holds, ${SHA40} is on main`)
      && provText.includes("      its text's provenance can't be read: ticket_text_provenance answered 500 for SMD-11")
      && provText.includes("      its text is unknown: no provenance record for this text"),
      "asked, the dry run says once that the selection reads none of it, and gives each ticket's text class and each GitHub source's check under its verdict, a read that fails said there; the selection is the same");
    await ok(() => reads.length === withProv.verdicts.length && reads[0].startsWith("http://127.0.0.1:8010/api/v1/provenance/SMD-10?title_sha256=")
      && reads.every((u) => u.includes("?") === Boolean(withProv.verdicts.find((v) => v.identifier === decodeURIComponent(u.slice(u.lastIndexOf("/") + 1).split("?")[0]))?.approval))
      && provSent.filter((u) => u.startsWith("https://api.github.com/")).length === 2 && withProv.provenance?.["SMD-12"]?.checks.length === 0
      && result.provenance === undefined && !sent.some((s) => s.url.includes("/v1/provenance/")) && !render(result, cfg).includes("its text is") && !render(result, cfg).includes("Whose words"),
      "the ticket a run would take is read first; each ticket that passed on an approval (here, all) has the text it binds read by the approval's hashes; GitHub is asked only of a trusted text's sources, an outside text's left unchecked; not asked (as the tick doesn't), nothing is read or said");
    provSent.length = 0;
    const noRoute = await dryRun(provCfg, { own: NO_RECORDS, gql, run, fetch: provFetchOf(true), keys: { brain: SENTINEL, github: GH_TOKEN }, provenance: true });
    await ok(() => provSent.length === 1 && noRoute.provenanceNote === "whose words a ticket holds stopped after SMD-10, as http://127.0.0.1:8010/api has no ticket_text_provenance route (a release before SMD-5001 PR 2)"
      && render(noRoute, provCfg).includes("Provenance: whose words a ticket holds stopped after SMD-10, as http://127.0.0.1:8010/api has no ticket_text_provenance route"),
      "a brain with no provenance route is asked once: the reads stop, and the note says after which ticket and why");
    await ok(() => withProv.verdicts.length <= PROVENANCE_TICKETS && withProv.provenanceNote === undefined
      && render({ ...withProv, provenanceNote: `whose words a ticket holds was read for the first ${PROVENANCE_TICKETS} tickets alone, of 25` }, provCfg).includes(`Provenance: whose words a ticket holds was read for the first ${PROVENANCE_TICKETS} tickets alone, of 25.`)
      && SOURCE_CHECKS === 30,
      "within PROVENANCE_TICKETS no note; past it the note counting the rest is said; SOURCE_CHECKS is the docs' 30");
    const noClaimOps = sent.length;
    const claimless = await dryRun(cfg, { own: NO_RECORDS, gql, run, fetch: (u, init) => (u.startsWith("http://127.0.0.1:8010/api/v1/claims?") ? Promise.resolve(json({}, 404)) : fetchStub(u, init)), keys: { brain: SENTINEL, github: GH_TOKEN } });
    await ok(() => claimless.claimsNote !== null && claimless.taken === null && !sent.slice(noClaimOps).some((s) => s.url.includes("/v1/claims/neighbours")), "a brain with no claim operations, whose neighbours could be read, is not asked them: claims unreadable, a run takes nothing");
    await ok(() => render(claimless, cfg).includes("would take nothing, since claims can't be read") && !sent.slice(noClaimOps).some((s) => s.url.includes("pulls?state=all")), "with claims unreadable it takes nothing, says why, and looks up no branch's PRs");
    await ok(() => claimless.verdicts.find((v) => v.identifier === "SMD-13")?.reasons.includes("branch smd-13-local (its PRs not looked up)") === true, "with claims unreadable, a branch's reason says its PRs weren't looked up, not that it is unmerged");
    const quiet = sent.length;
    const onlyAssigned = await dryRun(cfg, { own: NO_RECORDS, gql: async <T>(query: string) => ({ data: linearData(query, boardNodes.filter((n) => n.identifier === "SMD-15")) as T, errors: [] }), run, fetch: fetchStub, keys: { brain: SENTINEL, github: GH_TOKEN } });
    await ok(() => onlyAssigned.taken === null && onlyAssigned.verdicts.length === 1 && !sent.slice(quiet).some((s) => s.url.startsWith("https://api.github.com/")), "with no ticket past the label and board checks, nothing is asked of GitHub");
    // SMD-5415: the same board, SMD-10's neighbour now holding a live claim. Through a settled ticket it holds nothing;
    // a link away it holds SMD-10, unless it is the runner's own on a published run whose token it keeps (the records
    // under `own`).
    const asked90: string[] = [];
    const nearOf10 = (neighbours: unknown): Fetch => async (u, init) => {
      if (u === "http://127.0.0.1:8010/api/v1/claims/neighbours?ticket=SMD-10") return json({ ticket: "SMD-10", known: true, neighbours, waitingRead: true });
      if (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=SMD-90&")) return (asked90.push(u), json({ claims: [claim({ id: "c-SMD-90", issue: "SMD-90", holder: "agent-runner", state: "live" })], truncated: false }));
      return fetchStub(u, init);
    };
    const liveOn90 = (via: unknown) => [{ key: "SMD-90", relation: "relates_to", via, claims: [{ holder: "agent-runner", piece: null, label: "x", state: "live", expiresAt: "2026-12-23T00:00:00.000Z", waiting: null }] }];
    const throughSettled = await dryRun(cfg, { own: NO_RECORDS, gql, run, fetch: nearOf10(liveOn90({ key: "SMD-5137", relation: "relates_to" })), keys: { brain: SENTINEL, github: GH_TOKEN } });
    await ok(() => throughSettled.taken === "SMD-10", `the dry run takes a ticket whose only live claim next door is two links away through a settled ticket (SMD-5415; took ${throughSettled.taken})`);
    const note10 = (r: DryRun) => (r.verdicts.find((x) => x.identifier === "SMD-10")?.notes ?? []).join(" | ");
    await ok(() => note10(throughSettled).includes("a live claim next door holds nothing (SMD-5415): SMD-90 (related to SMD-5137, which is settled and related to it): a live claim by agent-runner, two links away through settled work"), `and its verdict notes the claim it passed over, so the dry run and the tick's log show it (review pass 2; ${note10(throughSettled)})`);
    const seven = Array.from({ length: 7 }, (_, i) => ({ key: `SMD-${91 + i}`, relation: "relates_to", via: { key: "SMD-5137", relation: "relates_to" }, claims: [{ holder: "codex", piece: null, label: "x", state: "live", expiresAt: "2026-12-23T00:00:00.000Z", waiting: null }] }));
    const many = await dryRun(cfg, { own: NO_RECORDS, gql, run, fetch: nearOf10(seven), keys: { brain: SENTINEL, github: GH_TOKEN } });
    const manyNotes = many.verdicts.find((x) => x.identifier === "SMD-10")?.notes ?? [];
    await ok(() => many.taken === "SMD-10" && manyNotes.filter((x) => x.startsWith("a live claim next door holds nothing (SMD-5415): ")).length === 5 && manyNotes.includes("and 2 more live claims next door that hold nothing"), `seven passed-over claims: five noted, the rest counted (review pass 3; ${manyNotes.length} notes)`);
    const linkAway = await dryRun(cfg, { own: NO_RECORDS, gql, run, fetch: nearOf10(liveOn90(null)), keys: { brain: SENTINEL, github: GH_TOKEN } });
    await ok(() => linkAway.taken !== "SMD-10" && (linkAway.verdicts.find((x) => x.identifier === "SMD-10")?.reasons.join() ?? "").startsWith("a live claim on its neighbour SMD-90 (related to it) by agent-runner"), "and skips it for the same claim a link away, naming it, given no records");
    const ownRoot = mkdtempSync(join(tmpdir(), "agent-runner-own-"));
    try {
      const ownState = join(ownRoot, "state");
      const ownRunner = join(ownRoot, "runner");
      startRecord(ownState, { run: "R90", ticket: "SMD-90", base: "b".repeat(40), branch: "agent/smd-90-x" });
      updateRecord(runDir(ownState, "R90"), (r) => Object.assign(r, { head: "a".repeat(40), claimId: "c-SMD-90", pr: 390, step: "publish" }));
      const withoutToken = await dryRun(cfg, { gql, run, fetch: nearOf10(liveOn90(null)), keys: { brain: SENTINEL, github: GH_TOKEN }, own: { state: ownState, runnerDir: ownRunner } });
      await ok(() => withoutToken.taken !== "SMD-10" && (withoutToken.verdicts.find((x) => x.identifier === "SMD-10")?.reasons.join() ?? "").startsWith("a live claim on its neighbour SMD-90 (related to it) by agent-runner"), "a link away, the runner's published run without its token kept is not its own: the claim holds, named (review pass 5)");
      writeToken(claimsDir(ownRunner), { id: "c-SMD-90", token: "wc_x", ticket: "SMD-90", piece: null, lease_seconds: 604800 });
      const askedBefore = asked90.length;
      const own = await dryRun(cfg, { gql, run, fetch: nearOf10(liveOn90(null)), keys: { brain: SENTINEL, github: GH_TOKEN }, own: { state: ownState, runnerDir: ownRunner } });
      await ok(() => note10(own).includes("SMD-90 (related to it): the runner's own claim, on a PR it published"), `the runner's own claim passed over is noted as its own (${note10(own)})`);
      await ok(() => own.taken === "SMD-10" && asked90.length > askedBefore, "with its token kept, the runner's own claim a link away on a published run holds nothing: the dry run takes the ticket, having read that ticket's claims");
      // Review pass 1: a claims read that throws (the brain timed out) is unreadable: the claim holds, and the dry run
      // doesn't throw.
      const throwing: Fetch = async (u, init) => (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=SMD-90&") ? Promise.reject(new DOMException("timed out", "TimeoutError")) : nearOf10(liveOn90(null))(u, init));
      await ok(async () => { const r = await dryRun(cfg, { gql, run, fetch: throwing, keys: { brain: SENTINEL, github: GH_TOKEN }, own: { state: ownState, runnerDir: ownRunner } }); return r.taken !== "SMD-10" && (r.verdicts.find((x) => x.identifier === "SMD-10")?.reasons.join() ?? "").startsWith("a live claim on its neighbour SMD-90"); }, "a claims read that throws leaves the claim holding, and the dry run doesn't throw (review pass 1)");
    } finally {
      rmSync(ownRoot, { recursive: true, force: true });
    }
  });

  await section("rework (SMD-5325 PR 2): the reads that feed the rule, and the dry run's lines", async () => {
    // ── The board query, and the label not made yet ──
    const SMD_TEAM = { key: "SMD" };
    await ok(() => sha256(FEEDBACK_QUERY) === QUERY_HASHES.feedback && sha256(REWORK_LABEL_QUERY) === QUERY_HASHES.reworkLabel, "the rework label's and the feedback query are exactly the ones reviewed (change a query, then its hash here)");
    type LabelRow = { id: string; name: string; team: { key: string } | null };
    const reworkGql = (labels: LabelRow[], nodes: unknown[], asked: { query: string; vars: Record<string, unknown> }[], moreLabels = false): Gql => async <T>(query: string, vars?: Record<string, unknown>) => {
      asked.push({ query, vars: vars ?? {} });
      const data = query.includes("issueLabels") ? { issueLabels: { pageInfo: { hasNextPage: moreLabels }, nodes: labels } } : query.includes("initiatives(") ? { initiatives: { nodes: [{ id: "i", name: "Initiative" }] } } : { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
      return { data: data as T, errors: [] };
    };
    const asked: { query: string; vars: Record<string, unknown> }[] = [];
    const missing = await readReworkBoard(reworkGql([{ id: "L-ready", name: "agent-ready", team: SMD_TEAM }, { id: "x", name: "agent-rework", team: { key: "QA" } }], [issue()], asked), cfg, "i");
    await ok(() => missing.reworkLabelId === null && missing.tickets.length === 0 && missing.note === "neither team SMD nor the workspace has a label named agent-rework yet (the maintainer makes it), so no rework ticket is read" && asked.length === 1 && asked[0].query === REWORK_LABEL_QUERY && asked[0].vars.name === "agent-rework", "a team without agent-rework, and a workspace without it (another team's is neither), says so in one note, reads no rework ticket, and throws nothing");
    const twice = await readReworkBoard(reworkGql([{ id: "a", name: "agent-rework", team: SMD_TEAM }, { id: "b", name: "agent-rework", team: null }], [issue()], []), cfg, "i");
    await ok(() => twice.reworkLabelId === null && twice.tickets.length === 0 && twice.note?.includes("2 labels named agent-rework") === true, "the team's label and the workspace's of the name read no rework ticket, saying how many (review pass 2)");
    const workspace = await readReworkBoard(reworkGql([{ id: "W-rework", name: "agent-rework", team: null }], [issue({ identifier: "SMD-31", state: { name: "In Progress", type: "started" } })], []), cfg, "i");
    await ok(() => workspace.reworkLabelId === "W-rework" && workspace.note === null && workspace.tickets.length === 1, "a workspace label of the name is found, as the board's query matches it by name (review pass 2)");
    const tooMany = await readReworkBoard(reworkGql([{ id: "L-rework", name: "agent-rework", team: SMD_TEAM }], [issue()], [], true), cfg, "i");
    await ok(() => tooMany.reworkLabelId === null && tooMany.note?.includes("more labels named agent-rework than the dry run reads") === true, "more labels of the name than one read takes is a note, not a guess");
    const askedOne: { query: string; vars: Record<string, unknown> }[] = [];
    const one = await readReworkBoard(reworkGql([{ id: "L-rework", name: "agent-rework", team: SMD_TEAM }], [issue({ identifier: "SMD-31", state: { name: "In Progress", type: "started" } })], askedOne), cfg, "i");
    await ok(() => one.reworkLabelId === "L-rework" && one.note === null && one.tickets.map((t) => t.identifier).join() === "SMD-31" && askedOne.some((a) => a.query === BOARD_QUERY && a.vars.label === "agent-rework" && a.vars.initiative === "i" && a.vars.team === "SMD") && !askedOne.some((a) => a.query === INITIATIVE_QUERY), "with the label, the rework board is the board's own query, every open state (review pass 5), read by its label's name, the team and the initiative readBoard found, never asked again (review pass 1)");

    // ── The records, as published runs ──
    const root = mkdtempSync(join(tmpdir(), "agent-runner-rework-"));
    try {
      const state = join(root, "state");
      const runner = join(root, "runner");
      const H = "a".repeat(40);
      const record = (run: string, ticket: string, over: Partial<RunRecord> = {}): void => {
        startRecord(state, { run, ticket, base: "b".repeat(40), branch: `agent/${ticket.toLowerCase()}-x` });
        updateRecord(runDir(state, run), (r) => Object.assign(r, { head: H, claimId: `c-${ticket}`, pr: 300, step: "publish", ...over }));
      };
      const token = (ticket: string) => writeToken(claimsDir(runner), { id: `c-${ticket}`, token: "wc_x", ticket, piece: null, lease_seconds: 604800 });
      await ok(() => { const r = readPublished(state, runner); return !("unreadable" in r) && r.runs.length === 0; }, "no runs directory: no published run, and no failure");
      record("R1", "SMD-31");
      token("SMD-31");
      record("R2", "SMD-32", { ci: { head: H, failed: ["brain-checks"] }, owed: [{ kind: "label", why: "label SMD-32 for a person: CI failed", at: T0 }] });
      record("R3", "SMD-33");
      record("R4", "SMD-34", { outcome: "published" });
      record("R7", "SMD-36", { outcome: "work-failure", pr: null });
      record("R5", "SMD-35", { ci: { head: H, failed: [] } });
      record("R8", "SMD-37", { ci: { head: "e".repeat(40), failed: ["brain-checks"] } });
      // SMD-33's token path is a directory: something there that isn't a token file (review pass 8).
      mkdirSync(join(claimsDir(runner), "c-SMD-33.json"), { recursive: true });
      const read = readPublished(state, runner);
      const runs = "unreadable" in read ? [] : read.runs;
      const of = (t: string) => runs.find((x) => x.record.ticket === t);
      const r1 = of("SMD-31");
      const p1 = r1 ? publishedRun(r1.record, r1.token, true) : null;
      await ok(() => JSON.stringify(p1) === JSON.stringify({ run: "R1", pr: 300, branch: "agent/smd-31-x", pushedHead: H, claimId: "c-SMD-31", tokenKept: true, rounds: 0, lastReadAt: null, ciFailed: false, relabelOwed: false, prOpen: true }), "a published record maps whole: its PR, branch, head as the commit last pushed, claim and kept token; with no rounds kept, none counted and no read time; no CI failure and no relabel owed");
      await ok(() => { const r = of("SMD-32"); const p = r ? publishedRun(r.record, r.token, null) : null; return p !== null && p.ciFailed && p.relabelOwed && r?.token === "none" && !p.tokenKept && p.tokenOdd === undefined && p.prOpen === null; }, "CI's runs that failed on its head make ciFailed, an owed label step relabelOwed, a token not there tokenKept false, and a PR not read prOpen null");
      await ok(() => { const r = of("SMD-33"); const p = r ? publishedRun(r.record, r.token, null) : null; return r?.token === "odd" && p !== null && !p.tokenKept && p.tokenOdd === true; }, "a token path that is there but isn't a file is read as odd, not as gone: the run keeps no token it can read (review pass 8)");
      await ok(() => { const r = of("SMD-35"); return !!r && !publishedRun(r.record, r.token, true).ciFailed; }, "CI read on its head with nothing failed is no CI failure");
      await ok(() => { const r = of("SMD-37"); return !!r && !publishedRun(r.record, r.token, true).ciFailed; }, "CI that failed on another head than the one the runner pushed is no CI failure of its head (review pass 1)");
      await ok(() => !!of("SMD-33") && !of("SMD-34") && !of("SMD-36") && runs.length === 5, "a run with an outcome (its PR settled by step 0, or one that never published) is no published run: reconcile.ts classify decides");
      mkdirSync(runDir(state, "R6"), { recursive: true });
      writeFileSync(recordFile(runDir(state, "R6")), "{ torn");
      await ok(() => { const r = readPublished(state, runner); return "unreadable" in r && r.unreadable === "the run record R6 can't be read"; }, "a record that can't be read, its ticket with it, makes every ticket's published runs unreadable: its ticket can't be told");
      rmSync(runDir(state, "R6"), { recursive: true });
      mkdirSync(runDir(state, "R6"), { recursive: true });
      writeFileSync(recordFile(runDir(state, "R6")), JSON.stringify({ ticket: "SMD-39" }));
      await ok(() => { const r = readPublished(state, runner); return !("unreadable" in r) && r.held.get("SMD-39") === "the run record R6 can't be read" && r.held.size === 1 && r.runs.some((x) => x.record.ticket === "SMD-31"); }, "a record that can't be read but names its ticket holds that ticket alone: the others' runs are read (review pass 5)");
      rmSync(runDir(state, "R6"), { recursive: true });
      // An outcome or a head of a shape the runner never writes: the record isn't one of its own (review pass 1).
      for (const [field, value] of [["outcome", 5], ["head", 7], ["ci", null], ["ci", { head: H }], ["owed", [null]], ["owed", [{ why: "x" }]]] as const) {
        record("R9", "SMD-38");
        updateRecord(runDir(state, "R9"), (r) => Object.assign(r, { [field]: value }));
        await ok(() => { const r = readPublished(state, runner); return !("unreadable" in r) && r.held.get("SMD-38") === "the run record R9 isn't one the runner writes" && r.held.size === 1; }, `a record whose ${field} is ${JSON.stringify(value)}, not of the runner's shape, holds its own ticket, named (review passes 1, 2, 5)`);
        rmSync(runDir(state, "R9"), { recursive: true });
      }
      record("R9", "SMD-38");
      updateRecord(runDir(state, "R9"), (r) => Object.assign(r, { ticket: 38, owed: [null] }));
      await ok(() => { const r = readPublished(state, runner); return "unreadable" in r && r.unreadable === "the run record R9 isn't one the runner writes"; }, "one whose ticket isn't text holds every ticket: whose run it is can't be told");
      rmSync(runDir(state, "R9"), { recursive: true });
      record("R9", "SMD-38");
      updateRecord(runDir(state, "R9"), (r) => { delete (r as { head?: string | null }).head; });
      await ok(() => { const r = readPublished(state, runner); return !("unreadable" in r) && r.runs.some((x) => x.record.ticket === "SMD-38"); }, "a record with no head at all (from before cut 3b-2a, read as null) is still read");
      rmSync(runDir(state, "R9"), { recursive: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // ── Feedback, from GitHub's GraphQL API ──
    const conn = (nodes: unknown[], more = false) => ({ pageInfo: { hasNextPage: more }, nodes });
    const gqlPr = (o: { comments?: unknown; reviews?: unknown; reviewThreads?: unknown; author?: unknown; timelineItems?: unknown } = {}) => ({
      data: { repository: { pullRequest: {
        number: 300, state: "OPEN", createdAt: "2026-12-14T10:00:00Z", headRefName: "agent/smd-31-x", headRefOid: "a".repeat(40), author: "author" in o ? o.author : { __typename: "Bot", login: "ob1-agent-runner" },
        timelineItems: "timelineItems" in o ? o.timelineItems : { nodes: [] },
        comments: o.comments ?? conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: "2026-12-14T11:30:00Z", isMinimized: false, body: "please rename the flag", bodyHTML: "<p dir=\"auto\">please rename the flag</p>" }, { author: null, createdAt: "2026-12-14T11:05:00Z", lastEditedAt: null, isMinimized: false, body: "a ghost's" }]),
        reviewThreads: o.reviewThreads ?? conn([{ isResolved: false, comments: conn([{ id: "L1" }]) }]),
        reviews: o.reviews ?? conn([
          { author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: false, body: "", bodyHTML: "", comments: conn([{ id: "L1", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: false, body: "this line", bodyHTML: "<p dir=\"auto\">this line</p>", path: "a.ts", line: 4 }, { id: "L2", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: false, body: "outdated", path: "b.ts", line: null }]) },
          { author: { __typename: "User", login: "MHarris-SgyMd" }, state: "PENDING", submittedAt: null, lastEditedAt: null, isMinimized: false, body: "draft", comments: conn([{ id: "L3", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: false, body: "drafted", path: "c.ts", line: 1 }]) },
        ]),
      } } },
    });
    const fb = mapFeedback(gqlPr());
    const items = "unread" in fb ? [] : fb.items;
    await ok(() => !("unread" in fb) && fb.number === 300 && fb.author === "ob1-agent-runner[bot]" && fb.head === "agent/smd-31-x" && fb.headSha === "a".repeat(40) && fb.open && fb.createdAt === "2026-12-14T10:00:00Z" && fb.complete && ["MERGED", "CLOSED"].every((st) => { const m = mapFeedback({ data: { repository: { pullRequest: { ...gqlPr().data.repository.pullRequest, state: st } } } }); return !("unread" in m) && !m.open; }), "a PR's number, author, head, head commit, state (OPEN is open; MERGED and CLOSED are not) and opening are read");
    await ok(() => items[0].kind === "comment" && items[0].at === "2026-12-14T11:00:00Z" && items[0].editedAt === "2026-12-14T11:30:00Z" && items[0].reviewState === null && items[1].author === "", "a comment counts from its creation, carries its last edit and no review state; a deleted account's author is no login");
    const lines = items.filter((i) => i.kind === "line");
    // SMD-5327 PR 2b-2: each kind's rendered HTML (bodyHTML) is carried as `html`, absent or null read as none
    // (brief.ts feedbackProblem refuses an item with a body and no HTML); any other shape is unread.
    const shaped = (bodyHTML: unknown) => [
      gqlPr({ comments: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: null, isMinimized: false, body: "x", bodyHTML }]) }),
      gqlPr({ reviewThreads: conn([]), reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: false, body: "x", bodyHTML, comments: conn([]) }]) }),
      gqlPr({ reviewThreads: conn([]), reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: false, body: "", bodyHTML: "", comments: conn([{ id: "L5", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: false, body: "x", bodyHTML, path: "a.ts", line: 1 }]) }]) }),
    ].map((b) => mapFeedback(b));
    const htmlOf = (m: ReturnType<typeof mapFeedback>) => ("unread" in m ? "unread" : m.items.find((i) => i.body === "x")?.html);
    await ok(() => items[0].html === "<p dir=\"auto\">please rename the flag</p>" && items[1].html === null && lines[0].html === "<p dir=\"auto\">this line</p>" && lines[1].html === null && items.find((i) => i.kind === "review")?.html === "" && FEEDBACK_QUERY.split("bodyHTML").length === 4 && !FEEDBACK_QUERY.includes("bodyText") && shaped("<p>rendered</p>").every((m) => htmlOf(m) === "<p>rendered</p>") && shaped(null).every((m) => htmlOf(m) === null) && shaped(7).every((m) => htmlOf(m) === "unread") && shaped({}).every((m) => htmlOf(m) === "unread"), "each kind's rendered HTML (bodyHTML, asked of all three, bodyText of none) is carried as html; absent or null is none; any other shape is unread (SMD-5327 PR 2b-2)");
    await ok(() => lines.length === 3 && lines[0].at === "2026-12-14T11:10:00Z" && lines[0].reviewState === "COMMENTED" && lines[0].path === "a.ts" && lines[0].line === 4 && lines[1].line === null && lines[2].at === null && lines[2].reviewState === "PENDING", "a line comment carries its review's state and its review's submission as its time: a pending review's has none");
    await ok(() => items.filter((i) => i.kind === "review").map((r) => `${r.reviewState}@${r.at}`).join() === "COMMENTED@2026-12-14T11:10:00Z,PENDING@null", "a review counts from its submission, null while pending");
    const more = [gqlPr({ comments: conn([], true) }), gqlPr({ reviews: conn([], true) }), gqlPr({ reviews: conn([{ author: { __typename: "User", login: "x" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: false, body: "", comments: conn([], true) }]) }), gqlPr({ reviewThreads: conn([], true) }), gqlPr({ reviewThreads: conn([{ isResolved: false, comments: conn([], true) }]) })];
    await ok(() => more.every((b) => { const m = mapFeedback(b); return !("unread" in m) && m.complete === false; }), "more comments, more reviews, more line comments on one review, more threads or more comments in one thread than a read takes: the PR is incomplete");
    const hidden = mapFeedback(gqlPr({ comments: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: null, isMinimized: true, body: "hidden" }]) }));
    await ok(() => !("unread" in hidden) && !hidden.items.some((i) => i.body === "hidden") && hidden.items.some((i) => i.body === "this line"), "a comment the maintainer hid is withdrawn (review pass 1)");
    const hiddenLine = mapFeedback(gqlPr({ reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: false, body: "", comments: conn([{ id: "L9", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: true, body: "hidden line", path: "a.ts", line: 1 }]) }]) }));
    await ok(() => !("unread" in hiddenLine) && !hiddenLine.items.some((i) => i.kind === "line"), "a hidden line comment is withdrawn too");
    const hiddenReview = mapFeedback(gqlPr({ reviewThreads: conn([]), reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: true, body: "hidden review", comments: conn([{ id: "L8", author: { __typename: "User", login: "MHarris-SgyMd" }, lastEditedAt: null, isMinimized: false, body: "its line", path: "a.ts", line: 2 }]) }]) }));
    await ok(() => !("unread" in hiddenReview) && hiddenReview.items.filter((i) => i.kind === "review").every((i) => i.hidden === true && i.body === "hidden review") && hiddenReview.items.some((i) => i.kind === "review") && !hiddenReview.items.some((i) => i.kind === "line") && "unread" in mapFeedback(gqlPr({ reviews: conn([{ author: { __typename: "User", login: "x" }, state: "COMMENTED", submittedAt: null, lastEditedAt: null, body: "", comments: conn([]) }]) })), "a review the maintainer hid is kept marked hidden, its line comments dropped; a review with no hidden flag is unread (review passes 3, 4)");
    const hiddenAsk = mapFeedback(gqlPr({ reviewThreads: conn([]), reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-14T11:20:00Z", lastEditedAt: null, isMinimized: true, body: "hidden ask", comments: conn([]) }]) }));
    const askRules = reworkRulesOf({ ...cfg, maintainerGithubLogin: "MHarris-SgyMd" }, { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back" }, null);
    const asked2 = "unread" in hiddenAsk ? null : feedbackFor(hiddenAsk, askRules, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z"));
    await ok(() => asked2 !== null && asked2.reasons.some((r) => r.includes("requests changes")) && !asked2.items.some((i) => i.body === "hidden ask"), "a hidden review requesting changes, the reviewer's latest, still holds the ticket as step 0 would hand it over, and its body is no feedback (review pass 4)");
    // review pass 8: a Bot's login gets its [bot], so a user named like the App's slug is a reviewer, and the App isn't.
    const asks = (author: unknown) => mapFeedback(gqlPr({ reviewThreads: conn([]), reviews: conn([{ author, state: "CHANGES_REQUESTED", submittedAt: "2026-12-14T11:20:00Z", lastEditedAt: null, isMinimized: false, body: "", comments: conn([]) }]) }));
    const slugUser = asks({ __typename: "User", login: "ob1-agent-runner" });
    const appBot = asks({ __typename: "Bot", login: "ob1-agent-runner" });
    const window = (f: ReturnType<typeof mapFeedback>) => ("unread" in f ? null : feedbackFor(f, askRules, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z")).reasons);
    await ok(() => window(slugUser)?.some((r) => r.includes("requests changes (ob1-agent-runner)")) === true && window(appBot)?.some((r) => r.includes("requests changes")) === false && "unread" in mapFeedback(gqlPr({ author: { login: "ob1-agent-runner" } })), "a user whose login is the App's slug requesting changes holds the ticket; the App's Bot review doesn't; an author without its type is unread (review pass 8)");
    const hiddenMore = mapFeedback(gqlPr({ reviewThreads: conn([]), reviews: conn([{ author: { __typename: "User", login: "MHarris-SgyMd" }, state: "COMMENTED", submittedAt: "2026-12-14T11:10:00Z", lastEditedAt: null, isMinimized: true, body: "hidden", comments: conn([], true) }]) }));
    await ok(() => !("unread" in hiddenMore) && hiddenMore.complete, "a hidden review whose line comments page past the read leaves the PR complete: they are none of the feedback (review pass 8)");
    const settled = mapFeedback(gqlPr({ reviewThreads: conn([{ isResolved: true, comments: conn([{ id: "L1" }]) }, { isResolved: false, comments: conn([{ id: "L2" }]) }]) }));
    await ok(() => !("unread" in settled) && settled.complete && settled.items.filter((i) => i.kind === "line").map((i) => i.body).join() === "outdated,drafted", "a line comment in a resolved thread is withdrawn; one in an open thread, or in none read, stays (review pass 1)");
    await ok(() => ["unread" in mapFeedback(gqlPr({ reviewThreads: conn([{ isResolved: "yes", comments: conn([]) }]) })), "unread" in mapFeedback(gqlPr({ reviewThreads: conn([{ isResolved: true, comments: conn([{ id: 5 }]) }]) })), "unread" in mapFeedback(gqlPr({ comments: conn([{ author: null, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: null, body: "x" }]) }))].every(Boolean), "a thread, a thread's comment id or a comment's hidden flag of another shape is unread");
    const odd = [null, {}, { data: {} }, { data: { repository: { pullRequest: { number: "300" } } } }, gqlPr({ comments: { nodes: [] } }), gqlPr({ author: { __typename: "User", login: 7 } }), gqlPr({ comments: conn([{ author: { __typename: "User", login: "x" }, createdAt: 5, lastEditedAt: null, body: "" }]) })];
    await ok(() => odd.every((b) => { const m = mapFeedback(b); return "unread" in m && m.unread.includes("shape"); }) && (mapFeedback({ data: { repository: { pullRequest: null } } }) as { unread: string }).unread.includes("no such PR"), "an answer of any other shape is unread, and a PR GitHub doesn't have says so");
    // SMD-5327 PR 2c-3b: the PR's latest closes and reopens, each with its time and actor; any other node is unread.
    const ev = (typename: string, actor: unknown = { __typename: "User", login: "MHarris-SgyMd" }) => ({ __typename: typename, createdAt: "2026-12-14T13:00:00Z", actor });
    const evs = mapFeedback(gqlPr({ timelineItems: { nodes: [ev("ClosedEvent"), ev("ReopenedEvent", null), ev("ReopenedEvent", { __typename: "Bot", login: "some-app" })] } }));
    await ok(() => !("unread" in evs) && JSON.stringify(evs.events) === JSON.stringify([{ kind: "closed", at: "2026-12-14T13:00:00Z", actor: "MHarris-SgyMd" }, { kind: "reopened", at: "2026-12-14T13:00:00Z", actor: "" }, { kind: "reopened", at: "2026-12-14T13:00:00Z", actor: "some-app[bot]" }]) && evs.state === "OPEN" && FEEDBACK_QUERY.includes("timelineItems(itemTypes: [CLOSED_EVENT, REOPENED_EVENT], last: 20)") && FEEDBACK_QUERY.includes("... on ClosedEvent { createdAt actor { __typename login } }") && FEEDBACK_QUERY.includes("... on ReopenedEvent { createdAt actor { __typename login } }"), "a PR's closes and reopens are read, oldest first, each with its time and its actor (a deleted account's \"\", a Bot's with [bot]); the query asks the last 20 of both kinds");
    await ok(() => [gqlPr({ timelineItems: { nodes: [ev("MergedEvent")] } }), gqlPr({ timelineItems: { nodes: [ev("ClosedEvent", { login: "x" })] } }), gqlPr({ timelineItems: { nodes: [{ __typename: "ReopenedEvent", createdAt: 5, actor: null }] } }), gqlPr({ timelineItems: undefined }), gqlPr({ timelineItems: { nodes: "none" } })].every((b) => { const m = mapFeedback(b); return "unread" in m && m.unread.includes("shape"); }), "an event of another kind, an actor without its type, a time that isn't text, or no timeline at all: unread");
    const GH = `ghp_${"q".repeat(36)}`;
    const posted: { url: string; init?: RequestInit }[] = [];
    const answer = (res: Response | (() => never)): Fetch => async (u, init) => { posted.push({ url: u, init }); return typeof res === "function" ? res() : res; };
    const noToken = await readFeedback(answer(json(gqlPr())), cfg, null, 300);
    await ok(() => "unread" in noToken && noToken.unread === "no read token: rework needs github.token" && posted.length === 0, "with no read token: unread, saying rework needs github.token, and nothing is sent");
    const good = await readFeedback(answer(json(gqlPr())), cfg, GH, 300);
    const sentInit = posted[0]?.init;
    const sentBody = JSON.parse(String(sentInit?.body ?? "{}")) as { query?: string; variables?: Record<string, unknown> };
    await ok(() => !("unread" in good) && posted[0].url === GRAPHQL_URL && sentInit?.method === "POST" && sentInit.redirect === "manual" && (sentInit as { verbose?: boolean }).verbose === false && sentInit.signal instanceof AbortSignal && (sentInit.headers as Record<string, string>).Authorization === `Bearer ${GH}` && sentBody.query === FEEDBACK_QUERY && JSON.stringify(sentBody.variables) === JSON.stringify({ owner: "MHarris-SgyMd", name: "OB1", number: 300 }), "the read is one GraphQL query POSTed to GitHub with the read token, following no redirect, with the repo and the PR as variables");
    const errs = await readFeedback(answer(json({ data: null, errors: [{ type: "NOT_FOUND", message: `no such thing ${GH}` }] })), cfg, GH, 300);
    await ok(() => "unread" in errs && errs.unread === "GitHub's GraphQL API answered 1 error(s) (NOT_FOUND)" && !errs.unread.includes(GH), "GraphQL errors are unread, by their count and type, no message quoted");
    const status = await readFeedback(answer(json({ message: GH }, 502)), cfg, GH, 300);
    const limited = await readFeedback(answer(json({}, 403, { "x-ratelimit-remaining": "0" })), cfg, GH, 300);
    const notJson = await readFeedback(answer(new Response(`<html>${GH}</html>`, { status: 200 })), cfg, GH, 300);
    const threw = await readFeedback(answer(() => { throw new Error(`boom ${GH}`); }), cfg, GH, 300);
    await ok(() => "unread" in status && status.unread === "GitHub's GraphQL API answered 502" && "unread" in limited && limited.unread.includes("rate limit") && "unread" in notJson && notJson.unread.includes("isn't JSON") && "unread" in threw && threw.unread === "the request failed (Error)" && ![status, limited, notJson, threw].some((r) => JSON.stringify(r).includes(GH)), "a status but 200, a spent rate limit, a body that isn't JSON and a request that throws are unread, each in a few words, never the token");

    // ── The rules ──
    const rr = reworkRulesOf({ ...cfg, maintainerGithubLogin: "MHarris-SgyMd", limits: { ...cfg.limits, reworkRounds: 5 } }, { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back" }, "agent-runner");
    await ok(() => JSON.stringify(rr) === JSON.stringify({ reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back", maintainerId: MAINTAINER, maintainerLogin: "MHarris-SgyMd", botLogins: ["ob1-agent-runner[bot]"], rounds: 5, runnerHolder: "agent-runner" }) && reworkRulesOf(noUrl, { reworkLabelId: "r", readyLabelId: "a", handedBackLabelId: "b" }, null).botLogins.length === 0, "the rules: the maintainer on both services, the App's login as REST names it (the feedback read gives a Bot's with [bot], review pass 8), the round cap; no App, no logins");
    const holderClaims = (id: string): ClaimsRead => (id === "SMD-41" ? { unreadable: "x" } : { claims: [claim({ id: "c-other", holder: "codex" }), claim({ id: "c-42", holder: "agent-runner" })], truncated: false });
    await ok(() => runnerHolderOf([{ ticket: "SMD-41", claimId: "c-41" }, { ticket: "SMD-42", claimId: "c-42" }], holderClaims) === "agent-runner" && runnerHolderOf([{ ticket: "SMD-42", claimId: "c-none" }], holderClaims) === null, "the runner's holder is its published run's own claim's holder; none found is null");

    // ── The whole dry run, with rework: the ticket's Verify item ──
    const wroot = mkdtempSync(join(tmpdir(), "agent-runner-rework-dry-"));
    try {
      const state = join(wroot, "state");
      const runner = join(wroot, "runner");
      const H = "c".repeat(40);
      const pub = (run: string, ticket: string, pr: number): void => {
        startRecord(state, { run, ticket, base: "b".repeat(40), branch: `agent/${ticket.toLowerCase()}-x` });
        updateRecord(runDir(state, run), (r) => Object.assign(r, { head: H, claimId: `c-${ticket}`, pr, step: "publish" }));
        writeToken(claimsDir(runner), { id: `c-${ticket}`, token: "wc_x", ticket, piece: null, lease_seconds: 604800 });
      };
      pub("R1", "SMD-31", 300);
      pub("R2", "SMD-32", 320);
      const LOGIN = "MHarris-SgyMd";
      const rcfg: Config = { ...cfg, maintainerGithubLogin: LOGIN };
      const inProgress = { name: "In Progress", type: "started" };
      const hist = (adds: [string, string[]][]) => ({ pageInfo: { hasNextPage: false }, nodes: adds.map(([iso, labels]) => ({ createdAt: iso, updatedAt: iso, actorId: MAINTAINER, botActor: null, addedLabelIds: labels, updatedDescription: false, toTitle: null })) });
      const reworkHist = hist([["2026-12-10T09:00:00Z", ["L-ready"]], ["2026-12-14T12:00:00Z", ["L-rework"]]]);
      const readyBoard = [issue({ identifier: "SMD-30", priority: 1 })];
      const reworkBoard = [
        issue({ identifier: "SMD-31", priority: 4, state: inProgress, labelIds: ["L-ready", "L-rework"], history: reworkHist }),
        issue({ identifier: "SMD-32", priority: 4, state: inProgress, labelIds: ["L-ready", "L-rework"], history: reworkHist, assignee: { id: "u" } }),
      ];
      const queries: string[] = [];
      /** A board read under the agent-rework label: the rework board (BOARD_QUERY, review pass 5). */
      const isRework = (query: string, vars?: Record<string, unknown>): boolean => query === BOARD_QUERY && vars?.label === "agent-rework";
      let reworkReads = 0;
      const gql: Gql = async <T>(query: string, vars?: Record<string, unknown>) => {
        queries.push(query);
        if (isRework(query, vars)) reworkReads++;
        const data = query.includes("issueLabels") ? { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }, { id: "L-rework", name: "agent-rework", team: { key: "SMD" } }], pageInfo: { hasNextPage: false } } } : query.includes("initiatives(") ? { initiatives: { nodes: [{ id: "i", name: "Initiative" }] } } : { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: isRework(query, vars) ? reworkBoard : readyBoard.map((n) => ({ description: "", ...n })) } };
        return { data: data as T, errors: [] };
      };
      const gitCmds: string[][] = [];
      let reviewTree = false;
      const gitRun: Runner = async (cmd) => (gitCmds.push(cmd), { code: 0, stderr: "", stdout: cmd.includes("ls-remote") ? `a1a1\trefs/heads/main\n${H}\trefs/heads/agent/smd-31-x\n${H}\trefs/heads/agent/smd-32-x\n` : cmd.includes("worktree") ? `worktree /m\nHEAD a1a1\nbranch refs/heads/main\n\n${reviewTree ? `worktree /w/review\nHEAD ${H}\nbranch refs/heads/agent/smd-31-x\n\n` : ""}worktree /w/review32\nHEAD ${H}\nbranch refs/heads/agent/smd-32-x\n` : "a1a1 main\n" });
      const sentW: { url: string; init?: RequestInit }[] = [];
      const REPO = "https://api.github.com/repos/MHarris-SgyMd/OB1";
      const prRow = (n: number, branch: string) => ({ number: n, html_url: `https://github.com/MHarris-SgyMd/OB1/pull/${n}`, state: "open", merged: false, user: { login: "ob1-agent-runner[bot]" }, head: { ref: branch, sha: H, repo: { full_name: "MHarris-SgyMd/OB1" } }, base: { ref: "main" } });
      let nearOf: (t: string) => unknown[] = () => [];
      let pr320 = "open";
      /** PR 300's closes and reopens and its reviews, as GitHub's GraphQL answers them (SMD-5327 PR 2c-3b). */
      let timeline300: unknown[] = [];
      let reviews300: unknown[] = [];
      const fetchW: Fetch = async (u, init) => {
        sentW.push({ url: u, init });
        const approved = approvalsAnswer(u, readyBoard);
        if (approved) return approved;
        if (u === GRAPHQL_URL) return json({ data: { repository: { pullRequest: { number: 300, state: "OPEN", createdAt: "2026-12-14T10:00:00Z", headRefName: "agent/smd-31-x", headRefOid: H, author: { __typename: "Bot", login: "ob1-agent-runner" }, timelineItems: { nodes: timeline300 }, comments: conn([{ author: { __typename: "User", login: LOGIN }, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: null, isMinimized: false, body: "please rename the flag", bodyHTML: "<p dir=\"auto\">please rename the flag</p>" }]), reviewThreads: conn([]), reviews: conn(reviews300) } } } });
        if (u === `${REPO}/pulls/300`) return json(prRow(300, "agent/smd-31-x"));
        if (u === `${REPO}/pulls/320`) return json({ ...prRow(320, "agent/smd-32-x"), state: pr320 });
        if (u.startsWith(`${REPO}/pulls?state=open`)) return json([{ number: 300, title: "[agent] t (SMD-31)", body: "Closes SMD-31.", head: { ref: "agent/smd-31-x" }, user: { login: "ob1-agent-runner[bot]" } }, { number: 320, title: "[agent] t (SMD-32)", body: "", head: { ref: "agent/smd-32-x" }, user: { login: "ob1-agent-runner[bot]" } }]);
        if (u.startsWith(`${REPO}/pulls?state=all`)) return json(u.includes("smd-31") ? [{ state: "open", merged_at: null, head: { sha: H }, base: { ref: "main" } }] : []);
        if (u === "http://127.0.0.1:8010/api/v1/brain") return json({ tier: "stable", database: { workers: { heartbeats: [{ worker: "board-sync", stale: false, ended: false, outcome: "ok" }] } } });
        if (u.startsWith("http://127.0.0.1:8010/api/v1/claims/neighbours?ticket=")) return json({ known: true, neighbours: nearOf(decodeURIComponent(u.slice(u.indexOf("=") + 1))) });
        if (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=SMD-31&")) return json({ claims: [claim({ id: "c-SMD-31", issue: "SMD-31", holder: "agent-runner", label: "agent-runner agent/smd-31-x" })], truncated: false });
        if (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=")) return json({ claims: [], truncated: false });
        return json({ message: "the stub doesn't know this URL" }, 404);
      };
      const GHT = `ghp_${"w".repeat(36)}`;
      const SENTINEL_KEY = "sentinel-brain-key";
      const reworkDeps = { state, runnerDir: runner };
      const initiativesBefore = queries.filter((q) => q === INITIATIVE_QUERY).length;
      const withRework = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => queries.filter((q) => q === INITIATIVE_QUERY).length - initiativesBefore === 1 && withRework.board.initiativeId === "i", "the dry run asks for the initiative once: readBoard answers its id, and the rework board reads by it (review pass 1)");
      await ok(() => !sentW.some((s) => /\/pulls\/\d+$/.test(s.url)), "with no runner's claim next door, no PR is read for whether it is open: only rework.ts runnersOwn reads that (review pass 1)");
      const w = withRework.rework;
      const v31 = w?.verdicts.find((v) => v.identifier === "SMD-31");
      await ok(() => withRework.taken === "SMD-30" && w?.taken === "SMD-31" && v31?.take === true && v31.pr === 300 && JSON.stringify(v31.feedback) === JSON.stringify({ comments: 1, reviews: 0, lines: 0 }), "Verify: a fixture ticket with the label and the maintainer's feedback is taken by rework, its PR and its one comment counted");
      const text = render(withRework, rcfg);
      const at = (s: string) => text.indexOf(s);
      await ok(() => at("Rework (SMD-5325)") > 0 && at("Rework (SMD-5325)") < at("open ticket(s) with an open approval") && text.includes("Rounds are not built yet (SMD-5327)") && text.includes("A rework round would take SMD-31, ahead of SMD-30, the approved ticket a run would take below.") && text.includes("A run would take SMD-30."), "Verify: the dry run shows it ahead of an approved ticket of higher priority, the rework section first, saying rounds are not built yet");
      await ok(() => text.includes("  SMD-31     take  t\n      PR 300; the feedback a round would be handed, counted: 1 comment(s), 0 review(s), 0 line comment(s)") && text.includes("  SMD-32     skip  t\n      PR 320") === false && text.includes("  SMD-32     skip  t\n      - assigned to someone"), "each rework ticket is named take or skip with its reasons, its PR and its feedback counted");
      await ok(() => !text.includes("please rename the flag") && !JSON.stringify(withRework).includes("please rename the flag"), "the feedback is counted, never quoted, in the text or the JSON");
      const posts = sentW.filter((s) => s.url === GRAPHQL_URL);
      await ok(() => posts.length === 1 && JSON.parse(String(posts[0].init?.body)).variables.number === 300 && sentW.every((s) => s.url === GRAPHQL_URL ? s.init?.method === "POST" : (s.init?.method ?? "GET") === "GET") && sentW.every((s) => s.init?.redirect === "manual") && queries.every((q) => !/^\s*mutation\b/.test(q)), "GitHub's GraphQL API is asked only for the PR the rule reaches (none for a ticket held before it), every other request is a GET, none follows a redirect: the dry run writes nothing");
      await ok(() => sentW.filter((s) => s.url.startsWith("https://api.github.com/")).every((s) => (s.init?.headers as Record<string, string>).Authorization === `Bearer ${GHT}`) && sentW.filter((s) => !s.url.startsWith("https://api.github.com/")).every((s) => !JSON.stringify(s.init?.headers ?? {}).includes(GHT)), "the read token goes to GitHub alone");
      await ok(() => sentW.some((s) => s.url.includes("/v1/claims?ticket=SMD-31&")) && sentW.some((s) => s.url.includes("/v1/claims/neighbours?ticket=SMD-31")) && !sentW.some((s) => s.url.includes("/v1/claims/neighbours?ticket=SMD-32")), "a rework ticket's claims are read, and its neighbours only where the rule reaches them");
      await ok(() => !sentW.some((s) => s.url.includes("/v1/claims?ticket=SMD-32&") || (s.url.includes("pulls?state=all") && s.url.includes("smd-32"))), "a rework ticket its board state holds (assigned) has no claims or branch PRs read; the one that passes does (review pass 2)");
      // SMD-31's neighbour SMD-32 holds a live claim of the runner's: its published run's PR is read, and only it.
      nearOf = (t) => (t === "SMD-31" ? [{ key: "SMD-32", relation: "blocks", via: null, claims: [{ holder: "agent-runner", piece: null, label: "x", state: "live", expiresAt: "2026-12-20T00:00:00.000Z", waiting: null }] }] : []);
      const nearFrom = sentW.length;
      const runnerNear = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => runnerNear.rework?.taken === "SMD-31" && sentW.slice(nearFrom).filter((s) => /\/pulls\/\d+$/.test(s.url)).map((s) => s.url).join() === `${REPO}/pulls/320`, "a runner's live claim next door: that neighbour's PR alone is read, found open, and holds nothing (review pass 1)");
      // Only where rework.ts runnersOwn reads it: a neighbour whose token is gone, or with two published runs, is read for
      // nothing (review pass 5).
      rmSync(join(claimsDir(runner), "c-SMD-32.json"));
      const noToken32From = sentW.length;
      const noToken32 = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      writeToken(claimsDir(runner), { id: "c-SMD-32", token: "wc_x", ticket: "SMD-32", piece: null, lease_seconds: 604800 });
      startRecord(state, { run: "R2b", ticket: "SMD-32", base: "b".repeat(40), branch: "agent/smd-32-y" });
      updateRecord(runDir(state, "R2b"), (r) => Object.assign(r, { head: H, claimId: "c-SMD-32b", pr: 321, step: "publish" }));
      const twoRunsFrom = sentW.length;
      const twoRuns32 = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      rmSync(runDir(state, "R2b"), { recursive: true });
      const prReadsFrom = (n: number) => sentW.slice(n).filter((s) => /\/pulls\/\d+$/.test(s.url));
      await ok(() => prReadsFrom(noToken32From).length === 0 && prReadsFrom(twoRunsFrom).length === 0 && noToken32.rework?.taken === null && twoRuns32.rework?.taken === null, "a runner's claim next door whose published run lost its token, or whose ticket has two published runs, has no PR state read: the claim holds the ticket (review pass 5)");
      pr320 = "closed";
      const closedNear = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => closedNear.rework?.taken === null && closedNear.rework.verdicts.find((v) => v.identifier === "SMD-31")?.reasons.some((r) => r.includes("SMD-32")) === true, "the same claim with that PR closed holds the ticket");
      nearOf = () => [];
      pr320 = "open";
      // SMD-5327 PR 2c-3b: a PR closed and reopened, or approved by the maintainer, since agent-rework's add holds the
      // ticket, the dry run saying why (the maintainer's call, 2026-12-30, "Hold at selection too").
      timeline300 = [{ __typename: "ClosedEvent", createdAt: "2027-01-01T00:00:00Z", actor: { __typename: "User", login: LOGIN } }, { __typename: "ReopenedEvent", createdAt: "2027-01-01T00:01:00Z", actor: { __typename: "User", login: LOGIN } }];
      const reopened = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      timeline300 = [];
      reviews300 = [{ author: { __typename: "User", login: LOGIN }, state: "APPROVED", submittedAt: "2027-01-01T00:00:00Z", lastEditedAt: null, isMinimized: false, body: "", bodyHTML: "", comments: conn([]) }];
      const approvedLater = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      reviews300 = [];
      const heldText = (r: DryRun) => render(r, rcfg);
      await ok(() => reopened.rework?.taken === null && heldText(reopened).includes("- its PR #300 was closed or reopened since agent-rework's add (2 time(s), the last reopened at 2027-01-01T00:01:00Z by MHarris-SgyMd): a round would end short at its push") && approvedLater.rework?.taken === null && heldText(approvedLater).includes("- its PR #300 was approved by the maintainer since agent-rework's add (at 2027-01-01T00:00:00Z): a round would end short at its push"), "a PR closed and reopened, or approved by the maintainer, since agent-rework's add: the rework ticket skipped, the dry run naming why (SMD-5327 PR 2c-3b)");
      const before = sentW.length;
      const reworkBoards = reworkReads;
      const without = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT } });
      const tickRead = (r: DryRun) => JSON.stringify({ tickets: r.tickets, claimsNote: r.claimsNote, taken: r.taken, verdicts: r.verdicts, board: r.board });
      await ok(() => without.rework === undefined && tickRead(without) === tickRead(withRework) && !sentW.slice(before).some((s) => s.url === GRAPHQL_URL || s.url.includes("/pulls/300")) && reworkReads === reworkBoards, "a rework take changes nothing the tick reads: with no rework deps (the tick's call) nothing of rework is read, and the selection's answer is the same with or without it");
      const noToken = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: null }, rework: reworkDeps });
      await ok(() => noToken.rework?.taken === null && noToken.rework.verdicts.find((v) => v.identifier === "SMD-31")?.reasons.join() === "its PR 300's feedback can't be read: no read token: rework needs github.token", "with no read token, the rework ticket is skipped, saying rework needs github.token");
      const noLabel = await dryRun(rcfg, { own: NO_RECORDS, gql: async <T>(q: string) => ({ data: (q.includes("issueLabels") ? { issueLabels: { pageInfo: { hasNextPage: false }, nodes: [{ id: "L-ready", name: "agent-ready", team: { key: "SMD" } }, { id: "L-back", name: "agent-handed-back", team: { key: "SMD" } }] } } : linearData(q, readyBoard)) as T, errors: [] }), run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => noLabel.taken === "SMD-30" && noLabel.rework?.note?.includes("has a label named agent-rework yet") === true && render(noLabel, rcfg).includes("  neither team SMD nor the workspace has a label named agent-rework yet (the maintainer makes it), so no rework ticket is read.\n") && !render(noLabel, rcfg).includes("A rework round would take"), "without the label the dry run says so in one note, reads no rework ticket, and still takes the agent-ready one");
      const broken = await dryRun(rcfg, { own: NO_RECORDS, gql: async <T>(q: string, v?: Record<string, unknown>) => { if (isRework(q, v)) throw new Error("Linear answered 503"); return gql<T>(q, v); }, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => broken.taken === "SMD-30" && broken.rework?.note === "the rework reads failed: Linear answered 503" && broken.rework.verdicts.length === 0, "a rework read that fails says so in one note, and the selection's verdicts stand");
      // The extra claims read failing (the brain's /v1/brain answering 500) is the extra ids' alone: a candidate's claims
      // are the selection's own read (review pass 4).
      const unassigned = reworkBoard.map((t) => ({ ...t, assignee: null }));
      const gqlBoth: Gql = async <T>(q: string, v?: Record<string, unknown>) => (isRework(q, v) ? { data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: unassigned } } as T, errors: [] } : gql<T>(q, v));
      const brainDown: Fetch = (u, init) => (u === "http://127.0.0.1:8010/api/v1/brain" ? Promise.resolve(json({}, 500)) : fetchW(u, init));
      const selWork: Facts = { branches: [{ name: "agent/smd-31-x", sha: H }], worktrees: [], openPrs: [], trustedAuthors: [LOGIN], claims: (id) => (id === "SMD-31" ? { claims: [claim({ id: "c-SMD-31", issue: "SMD-31", holder: "agent-runner", label: "agent-runner agent/smd-31-x" })], truncated: false } : { unreadable: "not read" }), prsOfBranch: () => undefined };
      const split = await readRework(rcfg, { gql: gqlBoth, fetch: brainDown, keys: { brain: SENTINEL_KEY, github: GHT }, state, runnerDir: runner }, { readyLabelId: "L-ready", handedBackLabelId: "L-back", initiativeId: "i", work: selWork, candidates: ["SMD-31"], claimsNote: null });
      const reasonsOf = (id: string) => split.verdicts.find((v) => v.identifier === id)?.reasons ?? [];
      await ok(() => !reasonsOf("SMD-31").some((r) => r.startsWith("claims can't be read")) && reasonsOf("SMD-32").some((r) => r.startsWith("claims can't be read") && r.includes("answered 500")), "a failed read of the extra ids' claims holds those alone: a candidate's claims, read fine by the selection, carry no \"claims can't be read\" (review pass 4)");
      // A labelled ticket in Backlog is read and said with its state's reason; a malformed record of another rework ticket
      // holds that ticket alone (review pass 5).
      const wider = [...reworkBoard, issue({ identifier: "SMD-34", priority: 4, labelIds: ["L-ready", "L-rework"], history: reworkHist }), issue({ identifier: "SMD-35", priority: 4, state: inProgress, labelIds: ["L-ready", "L-rework"], history: reworkHist })];
      const gqlWider: Gql = async <T>(q: string, v?: Record<string, unknown>) => (isRework(q, v) ? { data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: wider } } as T, errors: [] } : gql<T>(q, v));
      mkdirSync(runDir(state, "R7"), { recursive: true });
      writeFileSync(recordFile(runDir(state, "R7")), JSON.stringify({ ticket: "SMD-35", owed: [null] }));
      const widened = await dryRun(rcfg, { own: NO_RECORDS, gql: gqlWider, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      rmSync(runDir(state, "R7"), { recursive: true });
      const wv = (id: string) => widened.rework?.verdicts.find((v) => v.identifier === id);
      await ok(() => wv("SMD-34")?.take === false && wv("SMD-34")?.reasons.includes("in Backlog, not In Progress") === true && render(widened, rcfg).includes("4 ticket(s) labelled agent-rework in an open state."), "a ticket labelled agent-rework in Backlog is read, every open state as the board's query reads them, and skipped for its state (review pass 5)");
      await ok(() => widened.rework?.taken === "SMD-31" && wv("SMD-35")?.reasons.join() === "the runner's records can't be read: the run record R7 can't be read", "a malformed record of SMD-35 holds SMD-35 alone, and SMD-31 is still taken (review pass 5)");
      rmSync(join(claimsDir(runner), "c-SMD-31.json"));
      const lost = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      await ok(() => lost.rework?.verdicts.find((v) => v.identifier === "SMD-31")?.reasons.join() === "its published run (R1) no longer keeps its claim's token", "the token looked for in the runner's claims directory: gone, the ticket is held");
      writeToken(claimsDir(runner), { id: "c-SMD-31", token: "wc_x", ticket: "SMD-31", piece: null, lease_seconds: 604800 });
      reviewTree = true;
      const wip = await dryRun(rcfg, { own: NO_RECORDS, gql, run: gitRun, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, rework: reworkDeps });
      reviewTree = false;
      await ok(() => wip.rework?.taken === null && wip.rework.verdicts.find((v) => v.identifier === "SMD-31")?.reasons.some((r) => r.startsWith("worktree /w/review ")) === true && !gitCmds.some((c) => c.includes("status")), "a worktree on the run's branch at the PR's head holds the ticket, its reason naming it, and no git status is run: no worktree is the run's own (review pass 4, the maintainer's rule)");
      // SMD-5327 PR 2d: the named ticket taken for a round run by hand (rework-reads.ts `readReworkTake`), over the
      // selection's reads made for it alone, as live-run.ts `takeRound` makes them; last, as its reads would move the
      // counts of the requests rows above.
      const takeSel = async (id: string) => ({ readyLabelId: "L-ready", handedBackLabelId: "L-back", initiativeId: "i", ...(await readWorkFacts(rcfg, { run: gitRun, fetch: fetchW, brainKey: SENTINEL_KEY, githubToken: GHT }, [id]).then((r) => ({ work: r.facts, claimsNote: r.claimsNote }))), candidates: [id] });
      const takeDeps = { gql, fetch: fetchW, keys: { brain: SENTINEL_KEY, github: GHT }, state, runnerDir: runner };
      const took31 = await readReworkTake(rcfg, takeDeps, await takeSel("SMD-31"), "SMD-31");
      await ok(() => took31.ok && took31.take.run.run === "R1" && took31.take.pr === 300 && took31.take.since === "2026-12-14T10:00:00Z" && took31.take.lastAdd === Date.parse("2026-12-14T12:00:00Z") && took31.take.labels.reworkAt === took31.take.lastAdd && took31.take.labels.pair === "ready" && took31.take.items.length === 1 && JSON.stringify(took31.take.feedback) === JSON.stringify({ comments: 1, reviews: 0, lines: 0 }), `readReworkTake: the ticket the rule takes, with its published run, PR, window's start (the PR's opening), agent-rework's add, the labels read from its row and its feedback (${took31.ok ? "" : took31.message})`);
      const took32 = await readReworkTake(rcfg, takeDeps, await takeSel("SMD-32"), "SMD-32");
      await ok(() => !took32.ok && took32.code === 2 && took32.message.includes("assigned to someone"), `readReworkTake: a ticket the rule holds is refused with its reasons, code 2 (${took32.ok ? "taken" : took32.message.slice(0, 120)})`);
      const took99 = await readReworkTake(rcfg, takeDeps, await takeSel("SMD-99"), "SMD-99");
      await ok(() => !took99.ok && took99.code === 2 && took99.message.includes("not an open ticket of the board labelled agent-rework"), "readReworkTake: a ticket not on the rework board is refused, code 2");
      const tookDown = await readReworkTake(rcfg, { ...takeDeps, gql: (async () => { throw new Error("Linear answered 503"); }) as unknown as Gql }, await takeSel("SMD-31"), "SMD-31");
      await ok(() => !tookDown.ok && tookDown.code === 1 && tookDown.message.includes("Linear answered 503"), "readReworkTake: a rework board that can't be read is a read that failed, code 1");
    } finally {
      rmSync(wroot, { recursive: true, force: true });
    }
  });

  await section("the whole of main, on a temporary runner directory and stubs", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-runner-main-"));
    try {
      const runnerDir = join(root, "runner");
      const tmpRoot = join(root, "tmp");
      mkdirSync(runnerDir, { mode: 0o700 });
      chmodSync(runnerDir, 0o700);
      mkdirSync(tmpRoot);
      const configBody = JSON.stringify({ initiative: "Initiative", maintainerLinearId: MAINTAINER, mainCheckout: "/m", restUrl: "http://127.0.0.1:8010/api" });
      const configPath = join(runnerDir, "config.json");
      writeFileSync(configPath, configBody, { mode: 0o600 });
      const linearKey = "lin_api_" + "k".repeat(40);
      const brainKey = "ab".repeat(32);
      const ghToken = `ghp_${"h".repeat(36)}`;
      writeFileSync(join(runnerDir, "linear.key"), `${linearKey}\n`, { mode: 0o600 });
      const mainSent: { url: string; init?: RequestInit }[] = [];
      const lines: string[] = [];
      const errs: string[] = [];
      let title = "t";
      let claimsFor20: Claim[] = [];
      const mainFetch: Fetch = async (u, init) => {
        mainSent.push({ url: u, init });
        const approved = approvalsAnswer(u, [{ identifier: "SMD-20", title }]);
        if (approved) return approved;
        if (u === "https://api.linear.app/graphql") {
          const q = String(JSON.parse(String(init?.body)).query);
          return json({ data: linearData(q, [issue({ identifier: "SMD-20", title })]) });
        }
        if (u === "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=open&per_page=100&page=1") return json([]);
        if (u.startsWith("https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=all&per_page=100&head=")) return json([]);
        if (u === "http://127.0.0.1:8010/api/v1/brain") return json({ tier: "stable" });
        if (u === "http://127.0.0.1:8010/api/v1/claims?ticket=SMD-20&include_ended=true&limit=1000") return json({ claims: claimsFor20, truncated: false });
        return json({ message: "the stub doesn't know this URL" }, 404);
      };
      const spawned: string[][] = [];
      const mainSpawn: SpawnImpl = (cmd) => {
        spawned.push(cmd);
        const out = cmd[0] === "/bin/ls" ? "drwx------  2 me staff 64 /r\n" : cmd.includes("ls-remote") ? "a1a1\trefs/heads/main\n" : cmd.includes("worktree") ? "worktree /m\nHEAD a1a1\nbranch refs/heads/main\n" : "a1a1 main\n";
        return { stdout: stream(out), stderr: stream(""), exited: Promise.resolve(0), kill() {} };
      };
      const io = (over: Partial<Io> = {}): Io => ({ argv: [], env: {}, runnerDir, home: root, tmpRoot, platform: "darwin", execArgv: [...START_FLAGS], cwd: root, fetch: mainFetch, spawnImpl: mainSpawn, out: (s) => lines.push(s), err: (s) => errs.push(s), ...over });
      const nothingSent = () => mainSent.length === 0;
      await ok(async () => (await main(io({ execArgv: ["--no-env-file", "--config=/dev/null"] }))) === 2 && nothingSent() && errs.at(-1)?.endsWith(startFlagsProblem(["--no-env-file", "--config=/dev/null"]) ?? "no problem") === true, "a start with the two older flags and no --no-install is refused before anything is sent, in the words every command gives (guard.ts startFlagsProblem, SMD-5376)");
      // No one flag stands for the three: the command refuses a start that lacks any one of them (review pass 2; the
      // rows went in pass 3 with the checks they held and came back in pass 4, when a call narrowed to pass one older
      // flag stood in every command).
      for (const flag of START_FLAGS) await ok(async () => (await main(io({ execArgv: START_FLAGS.filter((f) => f !== flag) }))) === 2 && nothingSent() && errs.at(-1)?.includes(`(this start had no ${flag})`) === true, `a start with every flag but ${flag} is refused before anything is sent, naming it`);
      await ok(async () => (await main(io({ argv: ["--bogus"] }))) === 2 && nothingSent() && errs.at(-1)?.includes("unknown option") === true, "an unknown option is refused before anything is read");
      await ok(async () => (await main(io({ argv: ["--help"] }))) === 0 && lines.at(-1)?.startsWith("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/dry-run.ts") === true && nothingSent(), "--help prints how to start it, and sends nothing");
      writeFileSync(join(runnerDir, "brain.key"), "not-a-brain-key\n", { mode: 0o600 });
      await ok(async () => (await main(io({ env: { HTTP_PROXY: "http://proxy:8080" } }))) === 2 && nothingSent() && errs.at(-1)?.includes("HTTP_PROXY") === true, "a proxy setting in the environment is refused before any key is read or request sent");
      await ok(async () => (await main(io({ env: { SSL_CERT_FILE: "/x.pem", BUN_OPTIONS: "--preload=x" } }))) === 2 && errs.at(-1)?.includes("BUN_OPTIONS, SSL_CERT_FILE") === true, "a TLS trust or code-loading setting is refused, each named");
      await ok(async () => (await main(io({ runnerDir: join(root, "missing") }))) === 2 && nothingSent() && errs.at(-1)?.includes("no runner directory") === true, "a missing runner directory is refused");
      await ok(async () => (await main(io())) === 2 && nothingSent() && errs.at(-1)?.includes("right shape") === true && !errs.at(-1)?.includes("not-a-brain-key"), "a key of the wrong shape is refused before any request, its value unshown");
      rmSync(join(runnerDir, "brain.key"));
      writeFileSync(join(runnerDir, "brain.key"), `${brainKey}\n`, { mode: 0o600 });
      writeFileSync(join(root, "bad.json"), "{ not json", { mode: 0o600 });
      await ok(async () => (await main(io({ argv: ["--config", "bad.json"] }))) === 2 && nothingSent() && errs.at(-1)?.includes("not JSON") === true, "a config that isn't JSON is refused before any request");
      await ok(async () => (await main(io({ argv: ["--config", "absent.json"] }))) === 2 && nothingSent() && errs.at(-1)?.includes(`no config at ${join(root, "absent.json")}`) === true, "a missing config is refused, named by its whole path");
      const aclSpawn: SpawnImpl = (cmd) => ({ stdout: stream(cmd[0] === "/bin/ls" ? "-rw-------+ 1 me staff 65 /r/linear.key\n 0: group:everyone allow read\n" : ""), stderr: stream(""), exited: Promise.resolve(0), kill() {} });
      await ok(async () => (await main(io({ spawnImpl: aclSpawn }))) === 2 && nothingSent() && errs.at(-1)?.includes("access control list is on") === true, "an access list on the runner's files is refused before any request");
      const lsFails: SpawnImpl = (cmd) => ({ stdout: stream(""), stderr: stream("ls: no"), exited: Promise.resolve(cmd[0] === "/bin/ls" ? 1 : 0), kill() {} });
      await ok(async () => (await main(io({ spawnImpl: lsFails }))) === 2 && nothingSent() && errs.at(-1)?.includes("can't be read (ls exited 1)") === true, "access lists that can't be read are refused too");
      spawned.length = 0;
      await ok(async () => (await main(io())) === 0 && lines.at(-1)?.includes("A run would take SMD-20.") === true, "the dry run runs whole from main, and prints what a run would take");
      await ok(() => JSON.stringify(spawned.find((c) => c[0] === "/bin/ls")) === JSON.stringify(["/bin/ls", "-lde", runnerDir, configPath, join(runnerDir, "linear.key"), join(runnerDir, "brain.key")]), "the access lists are read with ls -lde, of the directory, the config and each key there is");
      await ok(async () => (await main(io({ platform: "linux", spawnImpl: aclSpawn }))) === 0, "off macOS, no ls -lde is run");
      // What a run would run on (SMD-5250), from the probe stamp: none yet, so no git is asked.
      const here = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
      const stampDir = DEFAULT_STATE(root);
      const stampFile = join(stampDir, "probe-stamp.json");
      spawned.length = 0;
      await ok(async () => (await main(io())) === 0 && lines.at(-1)?.endsWith(`A run would run on no install's commit read, with no pinned Claude Code read.\n  note: there is no probe stamp at ${stampFile}, so no install or Claude Code is stamped for a run yet`) === true && !spawned.some((c) => c.includes("rev-parse")), "with no probe stamp, the dry run says nothing is stamped for a run, and asks git nothing of an install (SMD-5250)");
      mkdirSync(stampDir, { recursive: true, mode: 0o700 });
      const stamp = (s: unknown): void => writeFileSync(stampFile, typeof s === "string" ? s : JSON.stringify(s), { mode: 0o600 });
      const revParses: string[][] = [];
      const headSpawn: SpawnImpl = (cmd) => {
        if (!cmd.includes("rev-parse")) return mainSpawn(cmd, { stdout: "pipe", stderr: "pipe", env: {} });
        revParses.push(cmd);
        return { stdout: stream(`${"b".repeat(40)}\n`), stderr: stream(""), exited: Promise.resolve(0), kill() {} };
      };
      stamp({ claude: { path: "/c", sha256: "f".repeat(64), version: "2.1.329" }, install: here });
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.endsWith(`A run would take SMD-20.\nA run would run on the install at ${"b".repeat(40)}, with Claude Code 2.1.329, the probe stamp's.`) === true, "the stamp's install, this checkout, at a commit, and its version: both named, and no note");
      await ok(() => revParses.length === 1 && revParses[0]!.join(" ") === ["git", ...GIT_SAFE, "-C", here, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"].join(" "), "the install's commit is read once, with git's safe arguments, in the install the stamp names");
      await ok(async () => { if ((await main(io({ argv: ["--json"], spawnImpl: headSpawn }))) !== 0) return false; const on = JSON.parse(lines.at(-1) ?? "{}").runsOn; return on?.commit === "b".repeat(40) && on?.pinned === "2.1.329" && on?.notes?.length === 0; }, "--json carries what a run would run on");
      // A hand-run dry run from a checkout that isn't the install: the commit is the install's, and a note says so.
      revParses.length = 0;
      stamp({ claude: { path: "/c", sha256: "f".repeat(64), version: "2.1.329" }, install: "/elsewhere/install" });
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.includes(`A run would run on the install at ${"b".repeat(40)}, with Claude Code 2.1.329, the probe stamp's.\n  note: this dry run's checkout (${here}) is not the stamp's install: a run starts from /elsewhere/install`) === true && revParses[0]?.includes("/elsewhere/install") === true, "a dry run from another checkout names the stamp's install's commit, read there, and says its own checkout is not that install");
      await ok(async () => (await main(io())) === 0 && lines.at(-1)?.includes("with Claude Code 2.1.329, the probe stamp's.\n  note: the install's commit couldn't be read in /elsewhere/install (git answered a1a1 main)") === true, "git answering something that isn't a commit id: no commit, and the note says what it answered");
      stamp({ claude: { path: "/c", version: "" }, install: here });
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.includes("with no pinned Claude Code read.\n  note: the probe stamp names no Claude Code version") === true, "a stamp whose version is empty: none read, and the note says so");
      stamp({ claude: { path: "/c" }, install: here });
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.includes("with no pinned Claude Code read.\n  note: the probe stamp names no Claude Code version") === true, "a stamp that names no version: none read, and the note says so");
      revParses.length = 0;
      stamp({ claude: { path: "/c", version: "2.1.329" } });
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.includes("A run would run on no install's commit read, with Claude Code 2.1.329, the probe stamp's.\n  note: the probe stamp names no install") === true && revParses.length === 0, "a stamp that names no install: no commit, git asked nothing, and the note says so");
      stamp("{ not json");
      await ok(async () => (await main(io({ spawnImpl: headSpawn }))) === 0 && lines.at(-1)?.includes("  note: the probe stamp couldn't be read: ") === true, "a stamp that isn't JSON: none read, the dry run goes on and says why");
      rmSync(stampFile);
      const linearCall = mainSent.find((s) => s.url === "https://api.linear.app/graphql");
      await ok(() => linearCall?.init?.redirect === "manual" && (linearCall?.init as { verbose?: boolean }).verbose === false && (linearCall?.init as { tls?: { rejectUnauthorized?: boolean } }).tls?.rejectUnauthorized === true && JSON.stringify(linearCall?.init?.headers).includes(linearKey) && linearCall?.init?.signal instanceof AbortSignal, "main hands Linear's client the no-redirect fetch, with the runner's own key and an abort signal");
      await ok(() => readdirSync(tmpRoot).length === 0, "main removes the temporary home git ran with");
      title = `Fix ${chr(0x202e)}gnp.exe`;
      await ok(async () => (await main(io({ argv: ["--json"] }))) === 0 && JSON.parse(lines.at(-1) ?? "{}").verdicts?.[0]?.title === title && !(lines.at(-1) ?? "").includes(chr(0x202e)) && !("board" in JSON.parse(lines.at(-1) ?? "{}")) && !("approvals" in JSON.parse(lines.at(-1) ?? "{}")) && JSON.parse(lines.at(-1) ?? "{}").verdicts?.[0]?.approval?.decider?.kind === "operator", "--json prints the verdicts as JSON, a bidi character escaped, each with the approval it passed on, without the board or the approvals they came from (cut 3c-2b; SMD-5000 PR 2a review pass 2)");
      title = "t";
      mkdirSync(join(root, "alt"));
      writeFileSync(join(root, "alt", "conf.json"), configBody, { mode: 0o600 });
      spawned.length = 0;
      await ok(async () => (await main(io({ argv: ["--config", "alt/conf.json"] }))) === 0 && spawned.find((c) => c[0] === "/bin/ls")?.[3] === join(root, "alt", "conf.json"), "a relative --config is read from the working directory, and its access list checked at that same path");
      writeFileSync(join(runnerDir, "github.token"), `${ghToken}\n`, { mode: 0o600 });
      mainSent.length = 0;
      await ok(async () => (await main(io())) === 0 && mainSent.some((s) => s.url.startsWith("https://api.github.com/")) && mainSent.every((s) => s.url.startsWith("https://api.github.com/") === JSON.stringify(s.init?.headers ?? {}).includes(ghToken)), "the runner's GitHub token is read, and sent to GitHub alone");
      rmSync(join(runnerDir, "github.token"));
      claimsFor20 = [claim({ issue: "SMD-20", label: `codex@laptop ${brainKey}` })];
      await ok(async () => (await main(io())) === 0 && (lines.at(-1) ?? "").includes("<a key>") && !(lines.at(-1) ?? "").includes(brainKey), "a key an answer carries back is printed as <a key>");
      claimsFor20 = [];
      const failing: Fetch = async (u, init) => (u.includes("api.github.com") ? Promise.reject(new Error(`boom ${esc}[2J ${linearKey}`)) : mainFetch(u, init));
      await ok(async () => (await main(io({ fetch: failing }))) === 1 && errs.at(-1)?.includes("<U+001B>") === true && !errs.at(-1)?.includes(esc) && errs.at(-1)?.includes("<a key>") === true && !errs.at(-1)?.includes(linearKey), "a failed read exits 1, its message printable and any key in it masked");
      await ok(() => readdirSync(tmpRoot).length === 0, "the temporary home is removed after a failed read too");
      await ok(async () => {
        const saved = TIME_LIMITS.linear;
        TIME_LIMITS.linear = 20;
        try {
          const stallLinear: Fetch = (u, init) => (u === "https://api.linear.app/graphql" ? new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stopped")))) : mainFetch(u, init));
          return (await Promise.race([main(io({ fetch: stallLinear })), Bun.sleep(2_000).then(() => "hung")])) === 1;
        } finally {
          TIME_LIMITS.linear = saved;
        }
      }, "a Linear read that stalls ends at its time limit, and the run exits 1");
      // main through to a rework verdict (review pass 6): the rework label and board, a published record under the state
      // DEFAULT_STATE(home) names, its token in the runner's claims directory, its claims and its PR's feedback.
      {
        const RH = "d".repeat(40);
        const reworkState = DEFAULT_STATE(root);
        startRecord(reworkState, { run: "R1", ticket: "SMD-31", base: "b".repeat(40), branch: "agent/smd-31-x" });
        updateRecord(runDir(reworkState, "R1"), (r) => Object.assign(r, { head: RH, claimId: "c-SMD-31", pr: 300, step: "publish" }));
        writeToken(claimsDir(runnerDir), { id: "c-SMD-31", token: "wc_x", ticket: "SMD-31", piece: null, lease_seconds: 604800 });
        writeFileSync(join(runnerDir, "github.token"), `${ghToken}\n`, { mode: 0o600 });
        writeFileSync(join(root, "rework.json"), JSON.stringify({ initiative: "Initiative", maintainerLinearId: MAINTAINER, mainCheckout: "/m", restUrl: "http://127.0.0.1:8010/api", maintainerGithubLogin: "MHarris-SgyMd", githubAppId: "123456", githubAppInstallationId: "7890", githubAppSlug: "ob1-agent-runner" }), { mode: 0o600 });
        const at = (iso: string, labels: string[]) => ({ createdAt: iso, updatedAt: iso, actorId: MAINTAINER, botActor: null, addedLabelIds: labels, updatedDescription: false, toTitle: null });
        const reworkFetch: Fetch = async (u, init) => {
          if (u === "https://api.linear.app/graphql") {
            const body = JSON.parse(String(init?.body)) as { query: string; variables?: { label?: string } };
            if (body.query === REWORK_LABEL_QUERY) return json({ data: { issueLabels: { pageInfo: { hasNextPage: false }, nodes: [{ id: "L-rework", name: "agent-rework", team: { key: "SMD" } }] } } });
            if (body.query === BOARD_QUERY && body.variables?.label === "agent-rework") return json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue({ identifier: "SMD-31", title: "rework me", state: { name: "In Progress", type: "started" }, labelIds: ["L-ready", "L-rework"], history: { pageInfo: { hasNextPage: false }, nodes: [at("2026-12-14T12:00:00Z", ["L-rework"]), at("2026-12-10T09:00:00Z", ["L-ready"])] } })] } } });
          }
          if (u === GRAPHQL_URL) return json({ data: { repository: { pullRequest: { number: 300, state: "OPEN", createdAt: "2026-12-14T10:00:00Z", headRefName: "agent/smd-31-x", headRefOid: RH, author: { __typename: "Bot", login: "ob1-agent-runner" }, timelineItems: { nodes: [] }, comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: { __typename: "User", login: "MHarris-SgyMd" }, createdAt: "2026-12-14T11:00:00Z", lastEditedAt: null, isMinimized: false, body: "please rename the flag", bodyHTML: "<p dir=\"auto\">please rename the flag</p>" }] }, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] }, reviews: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
          if (u === "http://127.0.0.1:8010/api/v1/claims?ticket=SMD-31&include_ended=true&limit=1000") return json({ claims: [claim({ id: "c-SMD-31", issue: "SMD-31", holder: "agent-runner", label: "agent-runner agent/smd-31-x" })], truncated: false });
          return mainFetch(u, init);
        };
        const code = await main(io({ argv: ["--config", "rework.json"], fetch: reworkFetch }));
        const text = lines.at(-1) ?? "";
        await ok(() => code === 0 && text.includes("Rework (SMD-5325)") && /^ {2}SMD-31 +take {2}rework me$/m.test(text) && !text.includes("rework reads failed") && text.includes("A rework round would take SMD-31, ahead of SMD-20"), "main runs through to a rework verdict: the rework section names the published ticket taken, from its record under the state directory, its token, its claims and its PR's feedback (review pass 6)");
        rmSync(join(runnerDir, "github.token"));
        rmSync(reworkState, { recursive: true, force: true });
        rmSync(claimsDir(runnerDir), { recursive: true, force: true });
      }
      rmSync(join(runnerDir, "linear.key"));
      await ok(async () => (await main(io())) === 2 && errs.at(-1)?.includes("no Linear key") === true && readdirSync(tmpRoot).length === 0, "a missing Linear key is refused, before any temporary home is made");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  rmSync(NO_RECORDS.state, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exit(
    await main({
      argv: process.argv.slice(2),
      env: process.env,
      runnerDir: RUNNER_DIR,
      home: homedir(),
      tmpRoot: tmpdir(),
      platform: process.platform,
      execArgv: process.execArgv,
      cwd: process.cwd(),
      fetch,
      spawnImpl: Bun.spawn as unknown as SpawnImpl,
      out: (s) => console.log(s),
      err: (s) => console.error(s),
    }),
  );
}
