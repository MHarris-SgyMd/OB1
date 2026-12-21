/**
 * text-provenance.ts — whose words a ticket holds (SMD-5001 PR 3; docs/agent-runner.md, "Whose words a ticket holds"):
 * the stable brain's class of a ticket's text (`ticket_text_provenance`, `GET /v1/provenance/{ticket}`, migration 176),
 * and the runner's own check of each GitHub source the class rests on unchecked, which the brain can't make (it reads
 * no GitHub; the maintainer's decision 3 of 2026-12-19):
 * - a pull request holds when it is on this repository (`cfg.repo`; a bare number names it), merged, and written by
 *   the maintainer (`cfg.maintainerGithubLogin`);
 * - a commit holds when it is on `main` (GitHub's compare of the commit with `main` says `ahead` or `identical`).
 * Any other answer fails, naming why; a read that can't say is `unknown`, never a pass. Reads only: GETs to the brain and
 * to GitHub, none following a redirect.
 *
 * The dry run's main asks for these (dry-run.ts `Deps.provenance`), the tick doesn't: the checks spend GitHub's limit,
 * and the runner counts an operator's approval alone until SMD-5002, whose approvals read no provenance. SMD-5002
 * wires the check into the selection, for an agent decider's approval.
 */

import { githubError, githubInit, jsonOf, NOT_JSON, SAFE_REQUEST, TIME_LIMITS, type Config, type Fetch } from "./facts.ts";
import { shownText } from "./guard.ts";
import { DEFAULT_BRANCH } from "./select.ts";

/** A source as 176 names one: its kind (`pr`, `commit` among the unchecked) and its ref, in 176's one spelling. */
export type TextSource = { kind: string; ref: string };
/** One entry of a class's `outside`: the record and source that made the text outside, and why. */
export type OutsideEntry = { record: string | null; kind: string | null; ref: string | null; writer: string | null; why: string };
/** 176's class of a ticket's text as board-sync last copied it (server-portable/text-provenance.ts, ProvenanceRead). */
export type TextProvenance = {
  class: "trusted" | "outside" | "unknown";
  by: "operator" | "sources" | null;
  why: string;
  outside: OutsideEntry[];
  unchecked: TextSource[];
};
export type ProvenanceRead = TextProvenance | { unreadable: string };
/** One unchecked source, checked: `holds`, `fails` (with why) or `unknown` (the read couldn't say). */
export type SourceCheck = TextSource & { verdict: "holds" | "fails" | "unknown"; why: string };

/** GitHub requests one dry run spends on sources at most; the rest are said, not checked. */
export const SOURCE_CHECKS = 30;
/** Tickets one dry run reads the provenance of at most, in the verdicts' order; the rest are counted, not read. */
export const PROVENANCE_TICKETS = 20;

const isObject = (b: unknown): b is Record<string, unknown> => b !== NOT_JSON && b !== null && typeof b === "object" && !Array.isArray(b);
const orNull = (x: unknown): string | null => (typeof x === "string" ? x : null);
/** A request that threw, in words: a time limit as such, else the error's name, never its message. */
const failed = (e: unknown, where: string): string => {
  const name = isObject(e) && typeof e.name === "string" ? e.name : "an error";
  return `a request to ${where} failed (${name === "TimeoutError" ? `no answer in ${TIME_LIMITS.request / 1000} s` : name})`;
};

/** 176's class answer, read; null when it isn't one. */
function classOf(v: unknown): TextProvenance | null {
  if (!isObject(v) || (v.class !== "trusted" && v.class !== "outside" && v.class !== "unknown") || typeof v.why !== "string") return null;
  if (v.by !== null && v.by !== undefined && v.by !== "operator" && v.by !== "sources") return null;
  if (!Array.isArray(v.outside) || !Array.isArray(v.unchecked ?? [])) return null;
  const outside: OutsideEntry[] = [];
  for (const e of v.outside) {
    if (!isObject(e) || typeof e.why !== "string") return null;
    outside.push({ record: orNull(e.record), kind: orNull(e.kind), ref: orNull(e.ref), writer: orNull(e.writer), why: e.why });
  }
  const unchecked: TextSource[] = [];
  for (const s of (v.unchecked ?? []) as unknown[]) {
    if (!isObject(s) || typeof s.kind !== "string" || typeof s.ref !== "string") return null;
    unchecked.push({ kind: s.kind, ref: s.ref });
  }
  return { class: v.class, by: (v.by ?? null) as TextProvenance["by"], why: v.why, outside, unchecked };
}

/**
 * One ticket's provenance class from the stable brain, or why it can't be read: no REST URL or key, a brain with no
 * provenance route (404 `NO_ROUTE` or 405: a release before SMD-5001 PR 2), any other status, or an answer in a shape
 * the runner doesn't read. A ticket the brain holds no copy of answers `unknown`, the copy's problem its why. The key
 * goes in the `x-brain-key` header, never the URL.
 */
export async function readTextProvenance(fetchImpl: Fetch, cfg: Config, key: string | null, ticket: string): Promise<ProvenanceRead> {
  if (!cfg.restUrl) return { unreadable: "the config names no REST URL for the stable brain" };
  if (!key) return { unreadable: "there is no brain key in the runner's directory (SMD-4089)" };
  const base = cfg.restUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/v1/provenance/${encodeURIComponent(ticket)}`, { ...SAFE_REQUEST, headers: { "x-brain-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIME_LIMITS.request) });
    const body = await jsonOf(res);
    if ((res.status === 404 && isObject(body) && body.code === "NO_ROUTE") || res.status === 405) return { unreadable: `${base} has no ticket_text_provenance route (a release before SMD-5001 PR 2)` };
    if (res.status !== 200) return { unreadable: `ticket_text_provenance answered ${res.status} for ${shownText(ticket, 20)}` };
    if (!isObject(body)) return { unreadable: `ticket_text_provenance answered ${shownText(ticket, 20)} with ${body === NOT_JSON ? "a body that isn't JSON" : "JSON that isn't an object"}` };
    if (body.class === null || body.class === undefined) {
      const copy = isObject(body.copy) ? body.copy : null;
      const problem = copy && typeof copy.problem === "string" ? copy.problem : "no text was read";
      return { class: "unknown", by: null, why: `the brain holds no readable copy of its text: ${problem}`, outside: [], unchecked: [] };
    }
    return classOf(body.class) ?? { unreadable: `ticket_text_provenance answered ${shownText(ticket, 20)} in a shape the runner doesn't read` };
  } catch (e) {
    return { unreadable: failed(e, base) };
  }
}

/** 176's spellings of a pull request: `12`, `#12`, `owner/repo#12` (the `#` needed after a repository). */
const PR_REF = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)?([1-9][0-9]{0,9})$/;
const SHA = /^[0-9a-f]{7,40}$/i;

/** One source checked against GitHub (the module's header says the rule). */
export async function checkSource(fetchImpl: Fetch, cfg: Config, token: string | null, s: TextSource): Promise<SourceCheck> {
  const verdict = (v: SourceCheck["verdict"], why: string): SourceCheck => ({ kind: s.kind, ref: s.ref, verdict: v, why });
  try {
    if (s.kind === "pr") {
      const m = PR_REF.exec(s.ref);
      if (!m) return verdict("fails", "not a pull request in a shape the runner reads");
      const repo = m[1] ?? cfg.repo;
      if (repo.toLowerCase() !== cfg.repo.toLowerCase()) return verdict("fails", `a pull request on ${shownText(repo, 140)}, not ${cfg.repo}: only this repository's count`);
      if (!cfg.maintainerGithubLogin) return verdict("unknown", "the config names no maintainerGithubLogin, so a pull request's author can't be matched");
      const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/pulls/${m[2]}`, githubInit(token));
      if (res.status === 404) return verdict("fails", `there is no pull request #${m[2]} on ${cfg.repo}`);
      if (!res.ok) return verdict("unknown", githubError(res, `pull request #${m[2]}`).message);
      const pr = await jsonOf(res);
      const user = isObject(pr) && isObject(pr.user) && typeof pr.user.login === "string" ? pr.user.login : null;
      if (!isObject(pr) || user === null) return verdict("unknown", `GitHub answered pull request #${m[2]} in a shape the runner doesn't read`);
      if (typeof pr.merged_at !== "string") return verdict("fails", `#${m[2]} is not merged (${typeof pr.state === "string" ? shownText(pr.state, 20) : "its state unread"})`);
      if (user.toLowerCase() !== cfg.maintainerGithubLogin.toLowerCase()) return verdict("fails", `#${m[2]} was written by ${shownText(user, 40)}, not the maintainer (${cfg.maintainerGithubLogin})`);
      return verdict("holds", `#${m[2]} merged, written by the maintainer`);
    }
    if (s.kind === "commit") {
      if (!SHA.test(s.ref)) return verdict("fails", "not a commit sha (7 to 40 hexadecimal digits)");
      const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/compare/${s.ref}...${DEFAULT_BRANCH}`, githubInit(token));
      if (res.status === 404) return verdict("fails", `there is no commit ${s.ref} on ${cfg.repo}`);
      if (!res.ok) return verdict("unknown", githubError(res, `commit ${s.ref}`).message);
      const cmp = await jsonOf(res);
      const status = isObject(cmp) && typeof cmp.status === "string" ? cmp.status : null;
      if (status === null) return verdict("unknown", `GitHub answered the compare of ${s.ref} in a shape the runner doesn't read`);
      // Compared with `main` as the head: `ahead` (main has commits after it) or `identical` (it is main's head) puts
      // the commit on main; `behind` or `diverged` doesn't.
      if (status === "ahead" || status === "identical") return verdict("holds", `${s.ref} is on ${DEFAULT_BRANCH}`);
      return verdict("fails", `${s.ref} is not on ${DEFAULT_BRANCH} (${shownText(status, 20)})`);
    }
    return verdict("unknown", `a source of kind ${shownText(s.kind, 30)} is none the runner checks on GitHub`);
  } catch (e) {
    return verdict("unknown", failed(e, "GitHub"));
  }
}

/**
 * Each unchecked source checked once (176 lists each once; a repeat here is checked once all the same), in order, until
 * `budget.left` GitHub requests are spent: the rest answer `unknown`, said so. The budget is shared across a dry run's
 * tickets, so one with fifty sources can't spend GitHub's limit for the others.
 */
export async function checkSources(fetchImpl: Fetch, cfg: Config, token: string | null, sources: TextSource[], budget: { left: number }): Promise<SourceCheck[]> {
  const seen = new Set<string>();
  const out: SourceCheck[] = [];
  for (const s of sources) {
    const k = `${s.kind}\u0000${s.ref}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (budget.left <= 0) {
      out.push({ ...s, verdict: "unknown", why: `not checked: the dry run checks ${SOURCE_CHECKS} GitHub sources at most` });
      continue;
    }
    budget.left--;
    out.push(await checkSource(fetchImpl, cfg, token, s));
  }
  return out;
}

/** A ticket's provenance and its sources' checks, as the dry run's lines under the ticket, each shown on one line. */
export function provenanceLines(read: ProvenanceRead, checks: SourceCheck[]): string[] {
  if ("unreadable" in read) return [`its text's provenance can't be read: ${shownText(read.unreadable, 300)}`];
  const by = read.by === "operator" ? " (the operator vouched for it)" : read.by === "sources" ? " (by its records' sources)" : "";
  const lines = [`its text is ${read.class}${by}: ${shownText(read.why, 200)}`];
  for (const e of read.outside.slice(0, 3)) lines.push(`outside: ${shownText(e.ref ?? e.writer ?? "a record", 80)}: ${shownText(e.why, 160)}${e.record ? ` (record ${shownText(e.record, 40)})` : ""}`);
  if (read.outside.length > 3) lines.push(`and ${read.outside.length - 3} more outside`);
  for (const c of checks) lines.push(`GitHub source ${shownText(c.kind, 20)} ${shownText(c.ref, 80)}: ${c.verdict === "holds" ? "holds" : c.verdict === "fails" ? "FAILS" : "can't say"}, ${shownText(c.why, 200)}`);
  return lines;
}
