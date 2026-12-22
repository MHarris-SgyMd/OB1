#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * approve.ts — the operator's approvals for the agent runner, from a terminal (SMD-5658 PR 1). The runner takes a ticket
 * only on a live approval in the stable brain made with an operator-kind key (SMD-5000); this approves a ticket,
 * withdraws its approvals, or lists them, over the brain's REST core, with the operator's key read from its file.
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/approve.ts SMD-1234 [--policy <p>] [--reasons <r>] [--yes]
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/approve.ts --withdraw SMD-1234
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/approve.ts --list [SMD-1234]
 *   bun scripts/agent-runner/approve.ts --self-check                                       # offline, on stubs; CI runs it
 *
 * An approval binds what you read. The ticket's title and description are read from Linear, with the runner's own
 * read of Linear (its `linear.key`), the text the runner hashes at each tick; they are shown, and once you say yes they
 * are pinned by their sha256 (`title_sha256`, `description_sha256`), so the brain approves that text or refuses. Before
 * it asks, it compares them with the brain's copy (board-sync's, which lags Linear by up to a pass): where they differ,
 * it sends nothing and says to wait for the copy, since the brain would refuse the pins. It reads the runner's own run
 * records too (approvals.ts `lastRuns`, the rule's own read). Where the runner holds the ticket whatever its approvals
 * (a record it can't read, its draft PR open, a run with no end recorded: running, or died and not yet settled), it
 * sends nothing; so do records it can't read at all, while which the runner holds every ticket. Otherwise it approves,
 * then reads the records and the ticket's approvals again as the runner does (approvals.ts `lastRuns`,
 * `readTicketApprovals`) and asks the runner's own rule (select.ts `approvalVerdict`) whether it counts the approval:
 * the brain's stamp against the last run's end on the brain's clock, which the rule's margin is for, the decider's
 * kind, whether the approval is live. One the rule doesn't count is said in the rule's words, and ends 1.
 *
 * The brain is the runner's own, the config's `restUrl` (the stable brain's REST core). The key is the operator's, at
 * `--key-file` (by default ~/.config/open-brain/operator.key, which deploy/operator-key.ts writes): a regular file of
 * yours, one link, no group or other bits, 64 lowercase hex. It goes in the x-brain-key header alone and is never
 * printed. A key the brain doesn't take as a decider is refused with the brain's own code (REFUSED_NOT_A_DECIDER, with
 * its kind), which this prints. As the dry run, it starts only with Bun's three start flags and no setting in its
 * environment that could reroute a request, change what TLS trusts, log headers or load code.
 *
 * Exit 0 once done (approved, unchanged, withdrawn, nothing to withdraw, listed), 1 when the brain or Linear refused or
 * failed, or you said no, 2 for a refused option, start, environment, file or key.
 */

import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { linearClient, type Gql } from "../../db/linear-api.ts";
import { KEY_FILES, RUNNER_DIR, START_FLAGS, noRedirect, parseConfig, privateDirProblem, readKey, readOwnedFile, riskyEnv, startFlagsProblem } from "./dry-run.ts";
import { lastRuns, readTicketApprovals } from "./approvals.ts";
import { APPROVAL_CLOCK_MARGIN_MS, approvalVerdict, type LastRunRead, type Ticket } from "./select.ts";
import { SAFE_REQUEST, TIME_LIMITS, sha256Text, type Config, type Fetch } from "./facts.ts";
import { DEFAULT_STATE, startRecord, updateRecord, runDir } from "./record.ts";
import { isObject, printable, shownText } from "./guard.ts";

const START = `bun ${START_FLAGS.join(" ")} scripts/agent-runner/approve.ts`;
const USAGE = [
  `${START} <ticket> [--policy <policy>] [--reasons <why>] [--yes] [--key-file <path>]   approve the ticket's text in Linear`,
  `${START} --withdraw <ticket> [--key-file <path>]                                    withdraw every open approval of it`,
  `${START} --list [<ticket>] [--key-file <path>]                                      the open approvals, or one ticket's`,
  "bun scripts/agent-runner/approve.ts --self-check",
].join("\n");

/** The operator key's file when --key-file names none: where deploy/operator-key.ts writes it. */
export const DEFAULT_KEY_FILE = (home: string): string => join(home, ".config", "open-brain", "operator.key");
/** A ticket key as the brain takes one (115's ob1_work_claim_issue): a team key of 2 to 16 letters and digits, a hyphen, a number with no leading zero. */
const TICKET = /^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$/;
/** keygen.ts's key: 64 lowercase hex, nothing a header could carry beside it. */
const BRAIN_KEY = /^[0-9a-f]{64}$/;
/** The policy an approval from here is given under when --policy names none. */
export const DEFAULT_POLICY = "maintainer";
/** Lines of a description shown at most; the rest are counted. The pin covers the whole text either way. */
export const SHOWN_LINES = 200;

export const ISSUE_QUERY = `query($id: String!) { issue(id: $id) { identifier title description updatedAt } }`;

/** Everything approve.ts takes from its process, so the self-check runs the whole of it on stubs. */
export type Io = {
  argv: string[];
  env: Record<string, string | undefined>;
  runnerDir: string;
  /** The runner's state, where its run records are (record.ts DEFAULT_STATE). */
  state: string;
  home: string;
  execArgv: string[];
  cwd: string;
  fetch: Fetch;
  /** One line from the terminal, or null when there is none to read (no terminal, or its end). */
  ask: (question: string) => Promise<string | null>;
  now: () => Date;
  out: (s: string) => void;
  err: (s: string) => void;
};

type Mode = { kind: "approve"; ticket: string } | { kind: "withdraw"; ticket: string } | { kind: "list"; ticket: string | null } | { kind: "self-check" } | { kind: "help" };
type Opts = { mode: Mode; policy: string | null; reasons: string | null; yes: boolean; keyFile: string | null };

/** The arguments, or why they are refused. A ticket key is upper-cased, as the brain reads it. */
export function parseArgs(argv: string[]): Opts | { error: string } {
  let mode: Mode | null = null;
  const o: Omit<Opts, "mode"> = { policy: null, reasons: null, yes: false, keyFile: null };
  const ticketOf = (v: string | undefined, what: string): string | { error: string } => {
    const t = (v ?? "").trim();
    if (!TICKET.test(t)) return { error: `${what} takes a ticket key, such as SMD-1234` };
    return t.toUpperCase();
  };
  const setMode = (m: Mode): { error: string } | null => {
    if (mode) return { error: "give one of a ticket to approve, --withdraw <ticket> and --list" };
    mode = m;
    return null;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string | { error: string } => {
      const v = argv[++i];
      return v === undefined || v.startsWith("--") ? { error: `${a} takes a value` } : v;
    };
    let problem: { error: string } | null = null;
    if (a === "--self-check" || a === "--help") problem = setMode({ kind: a === "--help" ? "help" : "self-check" });
    else if (a === "--withdraw") {
      const t = ticketOf(argv[++i], "--withdraw");
      problem = typeof t === "string" ? setMode({ kind: "withdraw", ticket: t }) : t;
    } else if (a === "--list") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        i++;
        const t = ticketOf(next, "--list");
        problem = typeof t === "string" ? setMode({ kind: "list", ticket: t }) : t;
      } else problem = setMode({ kind: "list", ticket: null });
    } else if (a === "--policy" || a === "--reasons" || a === "--key-file") {
      const v = value();
      if (typeof v !== "string") problem = v;
      else if (a === "--policy") o.policy = v;
      else if (a === "--reasons") o.reasons = v;
      else o.keyFile = v;
    } else if (a === "--yes") o.yes = true;
    else if (a.startsWith("--")) problem = { error: `unknown option ${a}` };
    else {
      const t = ticketOf(a, "approving");
      problem = typeof t === "string" ? setMode({ kind: "approve", ticket: t }) : t;
    }
    if (problem) return problem;
  }
  if (!mode) return { error: "give a ticket to approve, --withdraw <ticket> or --list" };
  const m = mode as Mode;
  if (m.kind !== "approve" && (o.policy !== null || o.reasons !== null || o.yes)) return { error: "--policy, --reasons and --yes are for an approval" };
  // Counted in UTF-16 units, as the server's schema counts them (zod's max): an emoji is two.
  if (o.policy !== null && (visible(o.policy) === "" || o.policy.length > 100)) return { error: "--policy is 1 to 100 characters (an emoji counts two)" };
  if (o.reasons !== null && (visible(o.reasons) === "" || o.reasons.length > 1000)) return { error: "--reasons is 1 to 1000 characters (an emoji counts two)" };
  return { mode: m, ...o };
}

/** A text as the server keeps it (174, core/approvals.ts cleanText): with the marks that don't show deleted and white space closed; "" is none. */
const visible = (s: string): string => s.replace(/[\u00AD\u200B\u2060\uFEFF]/g, "").replace(/\s+/g, " ").trim();

/** The operator's key from its file, refused unless the file is private and the key of keygen.ts's shape; never shown. */
export function readOperatorKey(path: string): string {
  const text = readOwnedFile(path, true);
  if (text === null) return fail(`there is no operator key at ${path}: deploy/operator-key.ts makes one (SETUP.md, "Configure")`);
  const key = text.trim();
  if (!BRAIN_KEY.test(key)) return fail(`${path} doesn't hold a brain key of keygen.ts's shape, 64 lowercase hex (its value is not shown)`);
  return key;
}

function fail(message: string): never {
  throw new Error(message);
}

/** A brain answer: its status and its body parsed, or the body's text when it isn't JSON. */
type Answer = { status: number; body: unknown };

/** One call on the brain's REST core: the key in its header, never followed past a redirect, under the request's time limit. */
export function brainCall(fetchImpl: Fetch, base: string, key: string, mask: (s: string) => string = (s) => s): (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => Promise<Answer> {
  return async (method, path, body) => {
    const headers: Record<string, string> = { "x-brain-key": key, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetchImpl(`${base}${path}`, { ...SAFE_REQUEST, method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(TIME_LIMITS.request) });
    // Masked whole, before anything is parsed or cut: a key cut in two by a shortened line would no longer match.
    const text = mask(await res.text());
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  };
}

/** A refusal's code and words on one line, or the status and the body's head when the answer is no refusal of the brain's. */
export function refusalLine(a: Answer): string {
  if (isObject(a.body) && typeof a.body.code === "string") {
    const b = a.body;
    const extra: string[] = [];
    if (typeof b.kind === "string" || b.kind === null) extra.push(`the key's kind: ${b.kind ?? "none"}`);
    if (typeof b.problem === "string") extra.push(`problem: ${b.problem}`);
    if (Array.isArray(b.differs)) extra.push(`differs: ${b.differs.join(", ")}`);
    if (Array.isArray(b.issues)) extra.push(`issues: ${JSON.stringify(b.issues)}`);
    const msg = typeof b.message === "string" ? ` ${b.message}` : "";
    return shownText(`HTTP ${a.status} ${b.code}${extra.length ? ` (${extra.join("; ")})` : ""}${msg}`, 400);
  }
  return shownText(`HTTP ${a.status}: ${typeof a.body === "string" ? a.body : JSON.stringify(a.body)}`, 300);
}

/** Linear's text of a ticket: its key, title, description ("" for none, as migration 174 hashes it) and updatedAt. */
export type LinearText = { identifier: string; title: string; description: string; updatedAt: string };

export async function readLinearText(gql: Gql, ticket: string): Promise<LinearText | { error: string }> {
  const r = await gql<{ issue: { identifier: string; title: string; description: string | null; updatedAt: string } | null }>(ISSUE_QUERY, { id: ticket });
  // An answer with errors is no answer, even beside data: Linear answers a partial query with both (linear-api.ts).
  if (r.errors.length) return { error: `Linear answered: ${shownText(r.errors.map((e) => e.message).join("; "), 200)}` };
  const i = r.data?.issue;
  if (!i) return { error: `Linear holds no ticket ${ticket}` };
  if (typeof i.title !== "string" || typeof i.identifier !== "string" || typeof i.updatedAt !== "string" || !(typeof i.description === "string" || i.description === null)) return { error: "Linear's answer is not an issue's" };
  return { identifier: i.identifier, title: i.title, description: i.description ?? "", updatedAt: String(i.updatedAt) };
}

/** A text's lines for a terminal: each hidden code point as <U+XXXX>, at most SHOWN_LINES of them, the rest counted. */
export function shownLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/).map((l) => printable(l));
  return lines.length > SHOWN_LINES ? [...lines.slice(0, SHOWN_LINES), `… and ${lines.length - SHOWN_LINES} more lines, which the pin covers too`] : lines;
}

/** One approval of a listing as a line: its ticket, decider and kind, whether it is live (and why not), and its policy. */
export function approvalLine(v: unknown): string {
  if (!isObject(v)) return "  (an approval of a shape this doesn't read)";
  const d = isObject(v.decider) ? v.decider : {};
  const notLive = Array.isArray(v.notLive) && v.notLive.length ? ` (${v.notLive.join(", ")})` : "";
  const closed = typeof v.closedAt === "string" ? `, closed ${v.closedAt}${typeof v.closeReason === "string" ? ` (${v.closeReason})` : ""}` : "";
  const matches = v.matchesCopy === true ? "matches the copy" : v.matchesCopy === false ? "differs from the copy" : "copy not compared";
  return shownText(`  ${v.ticket} by ${d.name ?? "?"} (${d.kind ?? "no kind"}), approved ${v.approvedAt}, ${v.live === true ? "live" : `not live${notLive}`}, ${matches}${closed}; policy ${v.policy ?? "none"}`, 400);
}

/**
 * approve.ts from its arguments to its exit code. The arguments, the start, the environment, the config and the keys
 * are checked before any request; the copy and the runner's runs, which need a read, before the approval is sent.
 */
export async function main(io: Io): Promise<number> {
  const refuse = (message: string): number => {
    io.err(`approve: ${shownText(message, 400)}`);
    return 2;
  };
  const parsed = parseArgs(io.argv);
  if ("error" in parsed) {
    refuse(parsed.error);
    io.err(USAGE);
    return 2;
  }
  const { mode } = parsed;
  if (mode.kind === "self-check") return selfCheck();
  if (mode.kind === "help") {
    io.out(USAGE);
    return 0;
  }
  const flags = startFlagsProblem(io.execArgv);
  if (flags) return refuse(flags);
  const risky = riskyEnv(io.env);
  if (risky.length) return refuse(`the environment sets ${risky.join(", ")}, which could reroute a request, change what TLS trusts, log headers or load code: unset it`);
  const dirProblem = privateDirProblem(io.runnerDir);
  if (dirProblem) return refuse(dirProblem);
  let cfg: Config;
  let key: string;
  let linearKey: string | null = null;
  let runnerKey: string | null = null;
  try {
    const configPath = join(io.runnerDir, "config.json");
    const text = readOwnedFile(configPath, false);
    if (text === null) return refuse(`no config at ${configPath}: the README beside this script says what it holds`);
    const c = parseConfig(text, io.home);
    if ("error" in c) return refuse(`${configPath}: ${c.error}`);
    cfg = c;
    key = readOperatorKey(parsed.keyFile ? resolve(io.cwd, parsed.keyFile) : DEFAULT_KEY_FILE(io.home));
    if (mode.kind === "approve") {
      linearKey = readKey(io.runnerDir, "linear");
      if (!linearKey) return refuse(`there is no Linear key at ${join(io.runnerDir, KEY_FILES.linear)}: the ticket's text is read with the runner's (SMD-4089)`);
      if (linearKey === key) return refuse("the operator key and the runner's Linear key are one value: nothing sent");
      // The runner's own brain key: the rule never counts its agent's approval, and reads that agent's id by the key's
      // whoami, as the runner does (approvals.ts readApprovals).
      runnerKey = readKey(io.runnerDir, "brain");
      if (runnerKey === key) return refuse("the operator key is the runner's own brain key, whose approval the runner never counts: nothing sent");
    }
  } catch (e) {
    return refuse((e as Error).message);
  }
  if (!cfg.restUrl) return refuse("the runner's config names no restUrl, the stable brain's REST core: the approvals are made there");
  const base = cfg.restUrl.replace(/\/+$/, "");
  const fetchSafe = noRedirect(io.fetch);
  // A key a server echoed is still never printed (review of the dry run's rule: every answer is masked), and is masked
  // in each answer whole, before it is cut.
  const secrets = [key, linearKey, runnerKey].filter((k): k is string => !!k);
  const mask = (s: string) => secrets.reduce((t, k) => t.split(k).join("<a key>"), s);
  const call = brainCall(fetchSafe, base, key, mask);
  const say = (s: string) => io.out(mask(s));
  const sayErr = (s: string) => io.err(mask(s));
  try {
    if (mode.kind === "list") {
      const a = await call("GET", mode.ticket ? `/v1/approvals?ticket=${encodeURIComponent(mode.ticket)}` : "/v1/approvals");
      if (a.status !== 200 || !isObject(a.body) || !Array.isArray(a.body.approvals)) {
        sayErr(`approve: the approvals could not be read: ${refusalLine(a)}`);
        return 1;
      }
      const b = a.body;
      const list = b.approvals as unknown[];
      if (mode.ticket) {
        const c = isObject(b.copy) ? b.copy : null;
        say(shownText(c && typeof c.problemCode === "string" ? `${mode.ticket}: the brain holds no readable copy (${c.problemCode})` : `${mode.ticket}: the brain's copy is of Linear's ${c?.linearUpdatedAt ?? "unknown time"}`, 200));
      }
      say(list.length ? `${list.length} approval(s)${mode.ticket ? ", open and closed" : " open"}:` : mode.ticket ? "no approvals" : "no open approvals");
      if (mode.ticket && (b.historyTruncated === true || (typeof b.closedMore === "number" && b.closedMore > 0))) say(`  … and ${typeof b.closedMore === "number" ? b.closedMore : "more"} older closed approval(s), not listed`);
      for (const v of list) say(approvalLine(v));
      if (b.truncated === true) say("  … more open approvals than one page holds");
      return 0;
    }
    if (mode.kind === "withdraw") {
      const a = await call("DELETE", `/v1/approvals/${encodeURIComponent(mode.ticket)}`);
      if (a.status !== 200 || !isObject(a.body) || typeof a.body.outcome !== "string") {
        sayErr(`approve: ${mode.ticket} was not withdrawn: ${refusalLine(a)}`);
        return 1;
      }
      const gone = Array.isArray(a.body.withdrawn) ? a.body.withdrawn : [];
      say(a.body.outcome === "withdrawn" ? `${mode.ticket}: withdrew ${gone.length} approval(s)` : `${mode.ticket}: nothing to withdraw`);
      for (const v of gone) say(approvalLine(v));
      return 0;
    }
    // Approve: Linear's text, the brain's copy, the question, then the pinned approval.
    const gql = linearClient(linearKey as string, fetchSafe, { timeoutMs: TIME_LIMITS.linear });
    const lin = await readLinearText(gql, mode.ticket);
    if ("error" in lin) {
      sayErr(`approve: ${mode.ticket}'s text could not be read from Linear: ${lin.error}`);
      return 1;
    }
    if (lin.identifier.toUpperCase() !== mode.ticket) {
      sayErr(`approve: Linear answered ${shownText(lin.identifier, 40)} for ${mode.ticket}: nothing sent`);
      return 1;
    }
    const pins = { title_sha256: sha256Text(lin.title), description_sha256: sha256Text(lin.description) };
    const read = await call("GET", `/v1/approvals?ticket=${encodeURIComponent(mode.ticket)}`);
    if (read.status !== 200 || !isObject(read.body)) {
      sayErr(`approve: the brain's copy of ${mode.ticket} could not be read: ${refusalLine(read)}`);
      return 1;
    }
    const copy = isObject(read.body.copy) ? read.body.copy : null;
    say(shownText(`${mode.ticket} in Linear, updated ${lin.updatedAt}:`, 200));
    say(`  title: ${printable(lin.title)}`);
    say("  description:");
    for (const l of lin.description === "" ? ["(none)"] : shownLines(lin.description)) say(`    ${l}`);
    if (!copy || typeof copy.problemCode === "string") {
      sayErr(shownText(`approve: the brain holds no readable copy of ${mode.ticket} (${copy?.problemCode ?? "no answer"}): board-sync copies a ticket of its boards within a pass. Nothing sent`, 300));
      return 1;
    }
    const differs = [copy.titleSha256 !== pins.title_sha256 ? "title" : null, copy.descriptionSha256 !== pins.description_sha256 ? "description" : null].filter(Boolean);
    if (differs.length) {
      sayErr(shownText(`approve: the brain's copy (of Linear's ${copy.linearUpdatedAt ?? "unknown time"}) differs from this text in its ${differs.join(" and ")}: board-sync hasn't copied the edit yet, and the brain would refuse the pins. Run this again after its next pass. Nothing sent`, 400));
      return 1;
    }
    // The runner's own runs on the ticket, as its rule reads them (select.ts approvalVerdict). Before the approval is
    // sent, only what holds the ticket whatever its approvals: no clock is compared here, since the rule compares the
    // brain's (an approval's time is the brain's stamp, and this machine's clock drifts from it).
    const runs = lastRuns(io.state);
    let last: { run: string; startedAt: string; outcome: string | null; endsAt: string | null } | null = null;
    if ("unreadable" in runs) {
      sayErr(shownText(`approve: the runner's run records can't be read (${runs.unreadable}), and it holds every ticket while they can't: no approval would count. Nothing sent`, 300));
      return 1;
    } else {
      const held = runs.held.get(mode.ticket);
      if (held) {
        sayErr(shownText(`approve: ${held}, so the runner holds ${mode.ticket} whatever its approvals. Nothing sent`, 300));
        return 1;
      }
      last = runs.last.get(mode.ticket) ?? null;
      if (last && (!Number.isFinite(Date.parse(last.startedAt)) || (last.endsAt !== null && !Number.isFinite(Date.parse(last.endsAt))))) {
        sayErr(shownText(`approve: when the runner's run ${last.run} on ${mode.ticket} started or ended can't be read, so the runner holds it whatever its approvals. Nothing sent`, 300));
        return 1;
      }
      if (last && last.endsAt === null) {
        sayErr(shownText(`approve: the runner's run ${last.run} on ${mode.ticket} is published and its draft PR open: an approval given now won't count after the PR ends. Nothing sent`, 300));
        return 1;
      }
      // A run whose record keeps no end yet reads as ending at its start (approvals.ts attemptEnd): it is running, or
      // died and the next tick's step 0 settles it. Its end will come after any approval given now.
      if (last && last.outcome === null && last.endsAt === last.startedAt) {
        sayErr(shownText(`approve: the runner's run ${last.run} on ${mode.ticket}, started ${last.startedAt}, has no end recorded: it is running, or died and the runner's next tick settles it. An approval given now would be older than its end and wouldn't count: approve once it has ended. Nothing sent`, 400));
        return 1;
      }
    }
    if (!parsed.yes) {
      const answer = await io.ask(`Approve this text of ${mode.ticket} for the agent runner? [y/N] `);
      if (answer === null) {
        sayErr("approve: no answer was read (no terminal, or its input ended): run it in one, or pass --yes. Nothing sent");
        return 1;
      }
      if (!/^\s*y(es)?\s*$/i.test(answer)) {
        say("Not approved. Nothing sent.");
        return 1;
      }
    }
    const policy = parsed.policy ?? DEFAULT_POLICY;
    // Timed to the second, so approving again by default replaces the approval (a new time) rather than answering
    // `unchanged`, which keeps the first one's: an approval older than the runner's last run doesn't count (select.ts).
    const reasons = parsed.reasons ?? `Approved with scripts/agent-runner/approve.ts at ${io.now().toISOString().slice(0, 19)}Z, the text read from Linear and pinned by its sha256`;
    const a = await call("POST", `/v1/approvals/${encodeURIComponent(mode.ticket)}`, { policy, reasons, ...pins });
    if (a.status !== 200 || !isObject(a.body) || (a.body.outcome !== "approved" && a.body.outcome !== "unchanged")) {
      sayErr(`approve: ${mode.ticket} was not approved: ${refusalLine(a)}`);
      return 1;
    }
    const ap = isObject(a.body.approval) ? a.body.approval : {};
    const d = isObject(ap.decider) ? ap.decider : {};
    say(shownText(a.body.outcome === "unchanged"
      ? `${mode.ticket}: already approved with this text, policy and reasons by ${d.name ?? "?"} (${d.kind ?? "no kind"}); nothing written, and the approval keeps its time, ${ap.approvedAt ?? "?"}`
      : `${mode.ticket}: approved by ${d.name ?? "?"} (${d.kind ?? "no kind"}), approval ${ap.id ?? "?"}, at ${ap.approvedAt ?? "?"}, policy ${policy}${typeof a.body.replaced === "string" ? `, replacing ${a.body.replaced}` : ""}`, 600));
    // The runner's own rule on the runner's own reads, made again now: the records (a run may have started or ended
    // while the question waited) and the ticket's open approvals as the brain lists them, live or not.
    const now = lastRuns(io.state);
    const lastRun: LastRunRead = "unreadable" in now ? { unreadable: now.unreadable } : now.held.get(mode.ticket) ? { unreadable: now.held.get(mode.ticket) as string } : (now.last.get(mode.ticket) ?? null);
    const listed = await readTicketApprovals(fetchSafe, cfg, key, mode.ticket);
    // The runner's agent id, by its own key's whoami; with no key the runner reads no approvals at all (readApprovals).
    let own: string | { unreadable: string };
    if (!runnerKey) own = { unreadable: "the runner has no brain key in its directory (SMD-4089), so it reads no approvals" };
    else {
      const who = await brainCall(fetchSafe, base, runnerKey, mask)("GET", "/v1/whoami");
      const id = who.status === 200 && isObject(who.body) ? who.body.agentId : undefined;
      own = typeof id === "string" && id ? id : { unreadable: `the brain names no agent id for the runner's key (whoami answered ${who.status})` };
    }
    const row = { identifier: mode.ticket, title: lin.title, titleSha256: pins.title_sha256, descriptionSha256: pins.description_sha256 } as unknown as Ticket;
    const approvalsRead = "unreadable" in listed ? { unreadable: listed.unreadable } : typeof own !== "string" ? own : { ownAgentId: own, tickets: [mode.ticket], of: () => listed };
    const verdict = approvalVerdict(row, { read: approvalsRead, lastRun: () => lastRun });
    if (!verdict.approval) {
      const timed = lastRun !== null && !("unreadable" in lastRun) && lastRun.endsAt !== null ? ` An approval counts once the brain stamps it after ${new Date(Date.parse(lastRun.endsAt) + APPROVAL_CLOCK_MARGIN_MS).toISOString()}, by its clock${a.body.outcome === "unchanged" ? "; the same reasons again answer unchanged and keep this time, so approve without --reasons or with others" : ""}.` : "";
      sayErr(shownText(`approve: the runner won't count this approval, as its rule reads it now: ${verdict.reasons.join("; ")}.${timed}`, 900));
      return 1;
    }
    say(shownText(`the runner's rule counts it (as its run records and the brain read now)`, 120));
    return 0;
  } catch (e) {
    sayErr(`approve: a request failed: ${shownText((e as Error)?.message ?? String(e), 200)}`);
    return 1;
  }
}

/** Reads one line from the terminal, or null when stdin is no terminal or ends first. */
async function askTerminal(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  process.stdout.write(question);
  for await (const line of console) return line;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The self-check: the whole of main on a stubbed fetch (Linear and the brain), a temp runner directory and key files.
// ---------------------------------------------------------------------------------------------------------------------

async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${shownText(String((e as Error)?.message ?? e), 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };

  const root = mkdtempSync(join(tmpdir(), "approve-check-"));
  const home = join(root, "home");
  const runnerDir = join(home, ".config", "open-brain", "agent-runner");
  mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
  chmodSync(runnerDir, 0o700);
  const KEY = "ab".repeat(32);
  const LINEAR_KEY = "lin_api_" + "Q".repeat(40);
  const RUNNER_KEY = "cd".repeat(32);
  const keyFile = DEFAULT_KEY_FILE(home);
  const state = DEFAULT_STATE(home);
  const writeSecret = (p: string, v: string) => {
    writeFileSync(p, v, { mode: 0o600 });
    chmodSync(p, 0o600);
  };
  writeSecret(keyFile, `${KEY}\n`);
  writeSecret(join(runnerDir, "linear.key"), `${LINEAR_KEY}\n`);
  writeSecret(join(runnerDir, "brain.key"), `${RUNNER_KEY}\n`);
  const config = {
    team: "SMD", initiative: "The initiative", maintainerLinearId: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", repo: "o/r", githubAppId: null, githubAppInstallationId: null, githubAppSlug: null,
    githubAppBotUserId: null, mainCheckout: "~/checkout", restUrl: "https://brain.example/api/", maintainerGithubLogin: null,
  };
  writeFileSync(join(runnerDir, "config.json"), JSON.stringify(config), { mode: 0o600 });
  // The config's parser reads what it can't trust; whether this fixture is one it takes is the first check below.
  const cfgOk = !("error" in parseConfig(JSON.stringify(config), home));

  type Issue = { identifier: string; title: string; description: string | null; updatedAt: string } | null;
  type World = { runnerAgentId?: string; issue: Issue; linearErrors?: string[]; copy: Record<string, unknown>; approve?: { status: number; body: unknown }; withdraw?: { status: number; body: unknown }; list?: { status: number; body: unknown } };
  const TITLE = "Fix the thing \u202Eevil";
  const DESC = "Line one\nLine two \u001b[31mred\u001b[0m";
  const issue = (over: Partial<NonNullable<Issue>> = {}): Issue => ({ identifier: "SMD-42", title: TITLE, description: DESC, updatedAt: "2026-12-22T10:00:00.000Z", ...over });
  const copyOf = (title: string, desc: string) => ({ titleSha256: sha256Text(title), descriptionSha256: sha256Text(desc), copiedAt: "2026-12-22T10:01:00.000Z", linearUpdatedAt: "2026-12-22T10:00:00.000Z" });
  const approval = (over: Record<string, unknown> = {}) => ({ id: "ap-1", seq: 7, ticket: "SMD-42", titleSha256: sha256Text(TITLE), descriptionSha256: sha256Text(DESC), approvedAt: "2026-12-22T10:02:00.000Z", linearUpdatedAt: "2026-12-22T10:00:00.000Z", policy: "maintainer", reasons: "r", decider: { name: "maintainer", agentId: "ag-1", kind: "operator" }, live: true, notLive: null, matchesCopy: true, closedAt: null, ...over });

  /** A stub of Linear's GraphQL endpoint and the brain's REST core, recording each call. */
  const run = async (argv: string[], world: World, over: Partial<Io> = {}) => {
    const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
    let posted: unknown = null;
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const fetchStub: Fetch = async (url, init) => {
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const method = init?.method ?? "GET";
      calls.push({ url, method, headers, body });
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (url.startsWith("https://api.linear.app/")) return json(200, { data: { issue: world.issue }, ...(world.linearErrors ? { errors: world.linearErrors.map((message) => ({ message })) } : {}) });
      if (url === "https://brain.example/api/v1/whoami") return json(200, headers["x-brain-key"] === RUNNER_KEY ? { name: "agent-runner", scope: "write", agentId: world.runnerAgentId ?? "runner-agent" } : { name: "maintainer", scope: "write", agentId: "ag-1" });
      if (url.startsWith("https://brain.example/api/v1/approvals")) {
        if (method === "POST") {
          const body = world.approve?.body ?? { outcome: "approved", approval: approval(), replaced: null, copy: world.copy, provenance: null };
          if (isObject(body) && isObject(body.approval)) posted = body.approval;
          return json(world.approve?.status ?? 200, body);
        }
        if (method === "DELETE") return json(world.withdraw?.status ?? 200, world.withdraw?.body ?? { outcome: "withdrawn", withdrawn: [approval({ closedAt: "2026-12-22T11:00:00.000Z", closeReason: "withdrawn", live: false, notLive: ["closed"] })] });
        if (world.list) return json(world.list.status, world.list.body);
        return json(200, url.includes("ticket=") ? { ticket: "SMD-42", copy: world.copy, approvals: posted ? [posted] : [], historyTruncated: false, closedMore: 0 } : { ticket: null, approvals: [approval()], truncated: false, nextBeforeSeq: null });
      }
      return json(404, { error: "no such route in the stub" });
    };
    const io: Io = {
      argv, env: {}, runnerDir, state, home, execArgv: [...START_FLAGS], cwd: root, fetch: fetchStub,
      ask: async (q) => { asked.push(q); return "y"; }, now: () => new Date("2026-12-22T12:00:00Z"),
      out: (s) => out.push(s), err: (s) => err.push(s), ...over,
    };
    const code = await main(io);
    const all = [...out, ...err].join("\n");
    return { code, calls, out, err, asked, all, posts: calls.filter((c) => c.method !== "GET" && !c.url.startsWith("https://api.linear.app/")) };
  };
  const matching: World = { issue: issue(), copy: copyOf(TITLE, DESC) };
  const neverShown = (r: { all: string }) => !r.all.includes(KEY) && !r.all.includes(LINEAR_KEY) && !r.all.includes(RUNNER_KEY);

  console.log("approve.ts self-check (SMD-5658 PR 1)");
  await ok(() => cfgOk, "the fixture's config is one the runner's parser takes");

  // The arguments.
  {
    writeSecret(join(runnerDir, "brain.key"), `${KEY}\n`);
    const own = await run(["SMD-42", "--yes"], matching);
    writeSecret(join(runnerDir, "brain.key"), `${RUNNER_KEY}\n`);
    await ok(() => own.code === 2 && own.calls.length === 0 && own.err.join(" ").includes("runner's own brain key"), "the runner's own brain key given as the operator's: refused before anything is sent");
  }
  {
    const errs: string[] = [];
    const code = await main({ argv: ["--bogus"], env: {}, runnerDir: root, state: root, home: root, execArgv: [], cwd: root, fetch: async () => new Response(""), ask: async () => null, now: () => new Date(), out: () => {}, err: (s) => errs.push(s) });
    await ok(() => code === 2 && errs.length === 2 && errs[0].includes("unknown option --bogus") && errs[1] === USAGE, "a refused argument is said on one line, and the usage after it whole");
  }
  await ok(() => "error" in parseArgs([]) && "error" in parseArgs(["smd"]) && "error" in parseArgs(["SMD-1", "SMD-2"]) && "error" in parseArgs(["--withdraw"]) && "error" in parseArgs(["--list", "--withdraw", "SMD-1"]), "no ticket, a malformed one, two, --withdraw without one, and two modes are refused");
  await ok(() => "error" in parseArgs(["--withdraw", "SMD-1", "--yes"]) && "error" in parseArgs(["--list", "--policy", "p"]) && "error" in parseArgs(["SMD-1", "--policy", "x".repeat(101)]) && "error" in parseArgs(["SMD-1", "--reasons", " "]) && "error" in parseArgs(["SMD-1", "--bogus"]), "--yes and --policy away from an approval, a policy past 100 characters, blank reasons and an unknown option are refused");
  await ok(() => "error" in parseArgs(["SMD-0042"]) && "error" in parseArgs(["S-1"]) && "error" in parseArgs([`${"A".repeat(17)}-1`]) && "error" in parseArgs(["--withdraw", "SMD-0"]) && !("error" in parseArgs(["AB-1"])) && !("error" in parseArgs([`${"A".repeat(16)}-1234567890`])), "a ticket key is held to the brain's rule: a team key of 2 to 16, a number with no leading zero");
  await ok(() => "error" in parseArgs(["SMD-1", "--policy", "\u200B\u200B"]) && "error" in parseArgs(["SMD-1", "--reasons", " \uFEFF "]), "a policy or reasons of marks that don't show alone are refused, as the server would keep none");
  await ok(() => "error" in parseArgs(["SMD-1", "--policy", "\u{1F600}".repeat(51)]) && !("error" in parseArgs(["SMD-1", "--policy", "\u{1F600}".repeat(50)])), "--policy's 100 is counted in UTF-16 units, as the server's schema counts it: 51 emoji are refused, 50 taken");
  await ok(() => {
    const p = parseArgs([" smd-42 ", "--policy", "docs", "--yes"]);
    const l = parseArgs(["--list"]);
    return !("error" in p) && p.mode.kind === "approve" && p.mode.ticket === "SMD-42" && p.policy === "docs" && p.yes && !("error" in l) && l.mode.kind === "list" && l.mode.ticket === null;
  }, "a ticket is trimmed and upper-cased; --list takes an optional ticket");

  // Refused before any request.
  {
    const noFlag = await run(["SMD-42", "--yes"], matching, { execArgv: START_FLAGS.slice(1) });
    await ok(() => noFlag.code === 2 && noFlag.calls.length === 0 && noFlag.err.join(" ").includes(START_FLAGS[0]), "a start without one of the three flags is refused before anything is sent, naming it");
    const risky = await run(["SMD-42", "--yes"], matching, { env: { HTTPS_PROXY: "http://evil" } });
    await ok(() => risky.code === 2 && risky.calls.length === 0 && risky.err.join(" ").includes("HTTPS_PROXY"), "a proxy in the environment is refused before anything is sent");
    const noKey = await run(["--list"], matching, { argv: ["--list", "--key-file", join(root, "absent.key")] });
    await ok(() => noKey.code === 2 && noKey.calls.length === 0 && noKey.err.join(" ").includes("deploy/operator-key.ts"), "no key file: refused, pointing at the command that makes one");
    const loose = join(root, "loose.key");
    writeFileSync(loose, KEY, { mode: 0o644 });
    chmodSync(loose, 0o644);
    const looseRun = await run(["--list", "--key-file", loose], matching);
    await ok(() => looseRun.code === 2 && looseRun.calls.length === 0 && looseRun.err.join(" ").includes("chmod 600") && neverShown(looseRun), "a key file others can read is refused, its value not shown");
    const link = join(root, "link.key");
    symlinkSync(keyFile, link);
    const linkRun = await run(["--list", "--key-file", link], matching);
    await ok(() => linkRun.code === 2 && linkRun.calls.length === 0 && linkRun.err.join(" ").includes("link"), "a key file that is a link is refused");
    const bad = join(root, "bad.key");
    writeSecret(bad, `${KEY.toUpperCase()}\n`);
    const badRun = await run(["--list", "--key-file", bad], matching);
    await ok(() => badRun.code === 2 && badRun.calls.length === 0 && neverShown(badRun) && !badRun.all.includes(KEY.toUpperCase()), "a key not of keygen.ts's shape (upper case) is refused, its value not shown");
    rmSync(join(runnerDir, "linear.key"));
    const noLinear = await run(["SMD-42", "--yes"], matching);
    const listNoLinear = await run(["--list"], matching);
    writeSecret(join(runnerDir, "linear.key"), `${LINEAR_KEY}\n`);
    await ok(() => noLinear.code === 2 && noLinear.calls.length === 0 && noLinear.err.join(" ").includes("linear.key") && listNoLinear.code === 0, "an approval needs the runner's Linear key, refused before anything is sent without it; a listing doesn't");
    writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ ...config, restUrl: null }), { mode: 0o600 });
    const noUrl = await run(["--list"], matching);
    writeFileSync(join(runnerDir, "config.json"), JSON.stringify(config), { mode: 0o600 });
    await ok(() => noUrl.code === 2 && noUrl.calls.length === 0 && noUrl.err.join(" ").includes("restUrl"), "a config with no restUrl is refused");
  }

  // Approve.
  {
    const r = await run(["SMD-42"], matching);
    const post = r.posts[0];
    await ok(() => r.code === 0 && r.posts.length === 1 && post.url === "https://brain.example/api/v1/approvals/SMD-42" && post.method === "POST", "approved: one POST to the ticket's approvals on the config's brain");
    await ok(() => post.body && (post.body as Record<string, string>).title_sha256 === sha256Text(TITLE) && (post.body as Record<string, string>).description_sha256 === sha256Text(DESC), "the pins are sha256 of the title and description Linear answered");
    await ok(() => (post.body as Record<string, string>).policy === DEFAULT_POLICY && (post.body as Record<string, string>).reasons.includes("2026-12-22"), "the default policy and reasons, dated");
    await ok(() => r.calls.filter((c) => !c.url.startsWith("https://api.linear.app/") && !c.url.endsWith("/v1/whoami")).every((c) => c.headers["x-brain-key"] === KEY) && r.calls.filter((c) => c.url.endsWith("/v1/whoami")).every((c) => c.headers["x-brain-key"] === RUNNER_KEY) && r.calls.filter((c) => c.url.startsWith("https://api.linear.app/")).every((c) => !Object.values(c.headers).includes(KEY)), "the operator key goes to the brain alone, in its header, and the runner's key only to whoami, as the runner reads its own agent id; Linear never sees either");
    await ok(() => r.calls.every((c) => !c.url.includes(KEY)) && neverShown(r), "no key in a URL or in anything printed");
    await ok(() => r.asked.length === 1 && r.asked[0].includes("SMD-42") && r.all.includes("Fix the thing <U+202E>evil") && !r.all.includes("\u202E") && r.all.includes("Line two") && r.all.includes("<U+001B>") && !r.all.includes("\u001b"), "it asks once, after showing the title and description, a bidi mark in the title shown as <U+202E> and a control character in the description as <U+001B>");
    await ok(() => r.out.some((l) => l.includes("approved by maintainer (operator)")), "it says who approved, and the key's kind");

    const yes = await run(["SMD-42", "--yes", "--policy", "docs", "--reasons", "small and clear"], matching);
    await ok(() => yes.code === 0 && yes.asked.length === 0 && (yes.posts[0]?.body as Record<string, string>)?.policy === "docs" && (yes.posts[0]?.body as Record<string, string>)?.reasons === "small and clear", "--yes asks nothing; --policy and --reasons are sent as given");
    const no = await run(["SMD-42"], matching, { ask: async () => "n" });
    const eof = await run(["SMD-42"], matching, { ask: async () => null });
    await ok(() => no.code === 1 && no.posts.length === 0 && eof.code === 1 && eof.posts.length === 0 && eof.err.join(" ").includes("--yes"), "a no, or no terminal to ask on, sends nothing");

    const nullDesc = await run(["SMD-42", "--yes"], { issue: issue({ description: null }), copy: copyOf(TITLE, ""), approve: { status: 200, body: { outcome: "approved", approval: approval({ descriptionSha256: sha256Text("") }), replaced: null, copy: null, provenance: null } } });
    await ok(() => nullDesc.code === 0 && (nullDesc.posts[0]?.body as Record<string, string>)?.description_sha256 === sha256Text(""), "no description pins sha256 of the empty string, as migration 174 hashes it");

    const lag = await run(["SMD-42"], { issue: issue({ description: "edited" }), copy: copyOf(TITLE, DESC) });
    await ok(() => lag.code === 1 && lag.posts.length === 0 && lag.asked.length === 0 && lag.err.join(" ").includes("description") && lag.err.join(" ").includes("next pass"), "a copy behind Linear's text sends nothing and says which part differs and to wait for board-sync");
    const noCopy = await run(["SMD-42", "--yes"], { issue: issue(), copy: { problem: "board-sync holds no copy of this ticket", problemCode: "no_copy" } });
    await ok(() => noCopy.code === 1 && noCopy.posts.length === 0 && noCopy.err.join(" ").includes("no_copy"), "no copy in the brain sends nothing, naming the problem");
    const gone = await run(["SMD-42", "--yes"], { issue: null, linearErrors: ["Entity not found: Issue"], copy: copyOf(TITLE, DESC) });
    await ok(() => gone.code === 1 && gone.calls.every((c) => c.url.startsWith("https://api.linear.app/")) && gone.err.join(" ").includes("Entity not found"), "a ticket Linear doesn't hold: nothing asked of the brain, Linear's words said");
    const partial = await run(["SMD-42", "--yes"], { issue: issue(), linearErrors: ["Field 'labels' is not available"], copy: copyOf(TITLE, DESC) });
    await ok(() => partial.code === 1 && partial.calls.every((c) => c.url.startsWith("https://api.linear.app/")) && partial.err.join(" ").includes("not available"), "a partial answer from Linear, an issue beside errors, is no answer: nothing asked of the brain");
    const other = await run(["SMD-42", "--yes"], { issue: issue({ identifier: "SMD-43" }), copy: copyOf(TITLE, DESC) });
    await ok(() => other.code === 1 && other.posts.length === 0, "Linear answering another ticket sends nothing");

    const notDecider = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 403, body: { code: "REFUSED_NOT_A_DECIDER", retryable: false, key: "claude-code", kind: "agent", message: "the key is no decider" } } });
    await ok(() => notDecider.code === 1 && notDecider.err.join(" ").includes("REFUSED_NOT_A_DECIDER") && notDecider.err.join(" ").includes("kind: agent"), "a key that isn't operator kind is refused with the brain's own code and the key's kind");
    const raced = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 409, body: { code: "APPROVAL_TEXT_DIFFERS", differs: ["title"], message: "the copy differs" } } });
    await ok(() => raced.code === 1 && raced.err.join(" ").includes("APPROVAL_TEXT_DIFFERS") && raced.err.join(" ").includes("title"), "a copy that moved between the read and the POST: the brain's refusal said, which part");
    const unchanged = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 200, body: { outcome: "unchanged", approval: approval(), replaced: null, copy: null, provenance: null } } });
    await ok(() => unchanged.code === 0 && unchanged.out.some((l) => l.includes("nothing written") && l.includes("keeps its time")) && !unchanged.err.some((l) => l.includes("won't count")), "the same approval again is unchanged, and said so with the time it keeps; with no run of the runner's on the ticket it stands");
    const timed = await run(["SMD-42", "--yes"], matching, { now: () => new Date("2026-12-22T12:34:56.789Z") });
    await ok(() => (timed.posts[0]?.body as Record<string, string>)?.reasons.includes("2026-12-22T12:34:56Z"), "the default reasons carry the time to the second, so approving again by default replaces the approval");
    const agentDecider = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 200, body: { outcome: "approved", approval: approval({ decider: { name: "bot", agentId: "a", kind: "agent" } }), replaced: null, copy: null, provenance: null } } });
    await ok(() => agentDecider.code === 1 && agentDecider.err.join(" ").includes("kind agent") && agentDecider.err.join(" ").includes("won't count") && r.code === 0 && r.out.some((l) => l.includes("rule counts it")), "a declared decider of agent kind is approved, and the rule's words that it won't count it end 1; an operator's counts, exit 0");
    const sameAgent = await run(["SMD-42", "--yes"], { ...matching, runnerAgentId: "ag-1" });
    await ok(() => sameAgent.code === 1 && sameAgent.err.join(" ").includes("runner's own key") && sameAgent.calls.some((c) => c.url.endsWith("/v1/whoami") && c.headers["x-brain-key"] === RUNNER_KEY), "an approval whose decider is the runner's own agent (its id read by the runner's key's whoami, as the runner reads it): the rule's words, exit 1");
    rmSync(join(runnerDir, "brain.key"));
    const noRunnerKey = await run(["SMD-42", "--yes"], matching);
    writeSecret(join(runnerDir, "brain.key"), `${RUNNER_KEY}\n`);
    await ok(() => noRunnerKey.code === 1 && noRunnerKey.posts.length === 1 && noRunnerKey.err.join(" ").includes("no brain key"), "with no brain key of the runner's, the runner reads no approvals: said, exit 1");
    const notLive = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 200, body: { outcome: "approved", approval: approval({ live: false, notLive: ["no_active_key"] }), replaced: null, copy: null, provenance: null } } });
    await ok(() => notLive.code === 1 && notLive.err.join(" ").includes("not live (no_active_key)"), "an approval the brain lists as not live: the rule's words, exit 1");
    const unreadTime = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 200, body: { outcome: "approved", approval: approval({ approvedAt: "not a time" }), replaced: null, copy: null, provenance: null } } });
    await ok(() => unreadTime.code === 1 && unreadTime.err.join(" ").includes("can't read"), "an approval whose time the rule can't read, with no run records: exit 1");
    const schema = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 400, body: { code: "REFUSED_INPUT", issues: [{ path: ["policy"], message: "Too big" }] } } });
    await ok(() => schema.code === 1 && schema.err.join(" ").includes("REFUSED_INPUT") && schema.err.join(" ").includes("Too big"), "a schema refusal says its issues");
    const longEcho = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 500, body: { code: "INTERNAL", message: `${"x".repeat(360)}${KEY}` } } });
    await ok(() => longEcho.code === 1 && !longEcho.all.includes(KEY.slice(0, 16)), "a key echoed where the printed line is cut is masked before the cut: not even its head is printed");
    const echoed = await run(["SMD-42", "--yes"], { ...matching, approve: { status: 500, body: { code: "INTERNAL", message: `boom ${KEY} and ${LINEAR_KEY} and ${RUNNER_KEY}` } } });
    await ok(() => echoed.code === 1 && neverShown(echoed) && !echoed.all.includes(RUNNER_KEY) && echoed.err.join(" ").split("<a key>").length === 4, "a key a server echoes back, the operator's or the runner's Linear key, is masked in what is printed");
    const down = await run(["SMD-42", "--yes"], matching, { fetch: async (url) => { if (url.startsWith("https://api.linear.app/")) throw new Error("connect ECONNREFUSED"); return new Response("{}"); } });
    await ok(() => down.code === 1 && down.err.join(" ").includes("ECONNREFUSED"), "a request that fails ends 1, saying why");
  }

  // The runner's own runs on the ticket.
  {
    const rec = (run: string, ticket: string, set: (r: import("./record.ts").RunRecord) => void) => {
      startRecord(state, { run, ticket, base: "b", branch: `agent/${ticket.toLowerCase()}-x` });
      updateRecord(runDir(state, run), set);
    };
    // A run that ends while the question waits: the rule's read after the approval sees it, the one before didn't.
    const endsWhileAsked = await run(["SMD-42"], { ...matching, approve: { status: 200, body: { outcome: "approved", approval: approval({ approvedAt: "2026-12-22T12:01:00.000Z" }), replaced: null, copy: null, provenance: null } } }, {
      ask: async () => {
        rec("2026-12-22T11-00-00-000Z", "SMD-42", (r) => { r.startedAt = "2026-12-22T11:00:00.000Z"; r.outcome = "work-failure"; r.endedAt = "2026-12-22T11:58:00.000Z"; });
        return "y";
      },
    });
    rmSync(state, { recursive: true, force: true });
    await ok(() => endsWhileAsked.code === 1 && endsWhileAsked.posts.length === 1 && endsWhileAsked.err.join(" ").includes("won't count"), "a run that ends while the question waits is read after the approval: within its margin, said as won't count");
    const stamped = (approvedAt: string, outcome = "approved") => ({ ...matching, approve: { status: 200, body: { outcome, approval: approval({ approvedAt }), replaced: null, copy: null, provenance: null } } });
    rec("2026-12-22T10-00-00-000Z", "SMD-42", (r) => { r.startedAt = "2026-12-22T10:00:00.000Z"; r.outcome = "work-failure"; r.endedAt = "2026-12-22T11:55:00.000Z"; });
    const atMargin = await run(["SMD-42", "--yes"], stamped("2026-12-22T12:05:00.000Z"));
    const pastMargin = await run(["SMD-42", "--yes"], stamped("2026-12-22T12:05:00.001Z"));
    await ok(() => atMargin.code === 1 && atMargin.posts.length === 1 && atMargin.err.join(" ").includes("won't count") && atMargin.err.join(" ").includes("after 2026-12-22T12:05:00.000Z, by its clock") && pastMargin.code === 0 && !pastMargin.err.some((l) => l.includes("won't count")), "the approval as the brain stamped it is judged by the rule itself: at exactly ten minutes after the run's end it doesn't count (said, exit 1), a millisecond later it does");
    const macAhead = await run(["SMD-42", "--yes"], stamped("2026-12-22T12:05:00.001Z"), { now: () => new Date("2026-12-22T11:56:00Z") });
    const macBehind = await run(["SMD-42", "--yes"], stamped("2026-12-22T12:00:00.000Z"), { now: () => new Date("2026-12-23T00:00:00Z") });
    await ok(() => macAhead.code === 0 && macBehind.code === 1 && macBehind.err.join(" ").includes("won't count"), "this machine's clock decides nothing: the brain's stamp counts, or doesn't, whatever the time here");
    const oldUnchanged = await run(["SMD-42", "--yes", "--reasons", "same"], stamped("2026-12-22T11:00:00.000Z", "unchanged"));
    const goodUnchanged = await run(["SMD-42", "--yes", "--reasons", "same"], stamped("2026-12-22T13:00:00.000Z", "unchanged"));
    await ok(() => oldUnchanged.code === 1 && oldUnchanged.err.join(" ").includes("without --reasons") && goodUnchanged.code === 0 && goodUnchanged.out.some((l) => l.includes("nothing written")), "an unchanged approval keeping a time before the run's end is said not to count, with how to approve again; one after it stands, exit 0");
    rec("2026-12-22T14-00-00-000Z", "SMD-42", (r) => { r.startedAt = "2026-12-22T14:00:00.000Z"; r.outcome = null; });
    const inFlight = await run(["SMD-42", "--yes"], stamped("2026-12-22T15:00:00.000Z"));
    await ok(() => inFlight.code === 1 && inFlight.posts.length === 0 && inFlight.err.join(" ").includes("no end recorded"), "a run with no end recorded (running, or died and not yet settled) holds the ticket: nothing sent");
    rec("2026-12-22T16-00-00-000Z", "SMD-42", (r) => { r.startedAt = "2026-12-22T16:00:00.000Z"; r.pr = 7; r.outcome = null; });
    const open = await run(["SMD-42", "--yes"], matching, { now: () => new Date("2026-12-23T12:00:00Z") });
    await ok(() => open.code === 1 && open.posts.length === 0 && open.err.join(" ").includes("draft PR open"), "while the runner's draft PR on the ticket is open nothing is sent");
    rmSync(state, { recursive: true, force: true });
    rec("2026-12-22T10-00-00-000Z", "SMD-42", (r) => { r.startedAt = "not a time"; r.outcome = "work-failure"; r.endedAt = "2026-12-22T11:55:00.000Z"; });
    const oddStart = await run(["SMD-42", "--yes"], stamped("2026-12-22T15:00:00.000Z"));
    await ok(() => oddStart.code === 1 && oddStart.posts.length === 0 && oddStart.err.join(" ").includes("can't be read"), "a run whose start can't be read holds the ticket, as the rule does: nothing sent");
    rmSync(state, { recursive: true, force: true });
    mkdirSync(join(state, "runs", "2026-12-22T09-00-00-000Z"), { recursive: true });
    writeFileSync(join(state, "runs", "2026-12-22T09-00-00-000Z", "record.json"), JSON.stringify({ ticket: "SMD-42" }));
    const heldRun = await run(["SMD-42", "--yes"], stamped("2026-12-22T15:00:00.000Z"));
    await ok(() => heldRun.code === 1 && heldRun.posts.length === 0 && heldRun.err.join(" ").includes("holds SMD-42 whatever"), "a record of the ticket the rule can't read holds it: nothing sent");
    rmSync(state, { recursive: true, force: true });
    mkdirSync(join(state, "runs", "2026-12-22T09-00-00-000Z"), { recursive: true });
    writeFileSync(join(state, "runs", "2026-12-22T09-00-00-000Z", "record.json"), "not json");
    const blind = await run(["SMD-42", "--yes"], stamped("2026-12-22T15:00:00.000Z"));
    await ok(() => blind.code === 1 && blind.posts.length === 0 && blind.err.join(" ").includes("holds every ticket"), "records that can't be read at all hold every ticket, as the rule does: nothing sent");
    const otherTicket = await run(["SMD-42", "--yes"], { ...matching, issue: issue() }, { argv: ["SMD-42", "--yes"], state: join(root, "no-state") });
    await ok(() => otherTicket.code === 0, "with no run records at all, the ticket is approved");
    rmSync(state, { recursive: true, force: true });
  }

  // Withdraw and list.
  {
    const w = await run(["--withdraw", "smd-42"], matching);
    await ok(() => w.code === 0 && w.posts.length === 1 && w.posts[0].method === "DELETE" && w.posts[0].url === "https://brain.example/api/v1/approvals/SMD-42" && w.posts[0].body === undefined && w.out[0].includes("withdrew 1"), "withdraw: one DELETE with no body, the count withdrawn said");
    const none = await run(["--withdraw", "SMD-42"], { ...matching, withdraw: { status: 200, body: { outcome: "nothing_to_withdraw", withdrawn: [] } } });
    await ok(() => none.code === 0 && none.out[0].includes("nothing to withdraw"), "nothing to withdraw is said");
    const l = await run(["--list"], matching);
    await ok(() => l.code === 0 && l.calls.length === 1 && l.calls[0].url === "https://brain.example/api/v1/approvals" && l.out.some((s) => s.includes("SMD-42 by maintainer (operator)") && s.includes("live")), "--list reads the open approvals, one line each");
    const one = await run(["--list", "SMD-42"], { ...matching, list: { status: 200, body: { ticket: "SMD-42", copy: copyOf(TITLE, DESC), approvals: [approval({ live: false, notLive: ["closed"], closedAt: "2026-12-22T11:00:00.000Z", closeReason: "withdrawn" })], historyTruncated: false, closedMore: 0 } } });
    await ok(() => one.code === 0 && one.calls[0].url.endsWith("?ticket=SMD-42") && one.out.some((s) => s.includes("not live (closed)") && s.includes("withdrawn")), "--list <ticket> reads its history, a closed approval said closed and why");
    const older = await run(["--list", "SMD-42"], { ...matching, list: { status: 200, body: { ticket: "SMD-42", copy: copyOf(TITLE, DESC), approvals: [approval()], historyTruncated: true, closedMore: 3 } } });
    await ok(() => older.code === 0 && older.out.some((s) => s.includes("3 older closed")), "a ticket's history cut short says how many older closed approvals it left out");
    const hostile = await run(["--list"], { ...matching, list: { status: 200, body: { ticket: null, approvals: [approval({ policy: "p\u001b]0;owned\u0007" })], truncated: true, nextBeforeSeq: 1 } } });
    await ok(() => hostile.code === 0 && !hostile.all.includes("\u001b") && hostile.out.some((s) => s.includes("more open approvals")), "a policy holding control characters is shown escaped; a truncated listing says so");
  }

  rmSync(root, { recursive: true, force: true });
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
      state: DEFAULT_STATE(homedir()),
      home: homedir(),
      execArgv: process.execArgv,
      cwd: process.cwd(),
      fetch,
      ask: askTerminal,
      now: () => new Date(),
      out: (s) => console.log(s),
      err: (s) => console.error(s),
    }),
  );
}
