/**
 * text-provenance.ts — whose words a ticket holds (SMD-5001 PR 3; docs/agent-runner.md, "Whose words a ticket holds"):
 * the stable brain's class of a ticket's text (`ticket_text_provenance`, `GET /v1/provenance/{ticket}`, migration 176),
 * and the runner's own check of each GitHub source the class rests on unchecked, which the brain can't make (it reads
 * no GitHub; the maintainer's decision 3 of 2026-12-19):
 * - a pull request holds when it is cited as `owner/repo#N` on this repository (`cfg.repo`; a bare number names no
 *   repository, and can't say), merged into `main`, and opened under the maintainer's login
 *   (`cfg.maintainerGithubLogin`). Sessions open pull requests under that login too, so this proves the pull request
 *   is this repository's own work, not whose words its body holds (SMD-5605);
 * - a commit holds when it is on `main`, whoever wrote it (decision 2, as the maintainer ruled on 2026-12-21: about
 *   620 commits on main are upstream contributors'), cited by its full 40-digit sha (a short one can name more than
 *   one commit, and can't say). GitHub's compare of `main` with the commit answers `behind` or `identical` for one on
 *   main, and then holds no files or commits to send; its merge base must be the sha cited, not a branch or tag.
 * Any other answer fails, naming why; a read that can't say is `unknown`, never a pass. A spent rate limit (primary or
 * secondary), a token GitHub refuses, GitHub failing or a request that fails or stalls stops the checks that follow
 * (`Budget.stopped`), so a hung GitHub costs one time limit. Reads only: GETs to the brain and to GitHub, none
 * following a redirect.
 *
 * The dry run's main asks for these (dry-run.ts `Deps.provenance`), the tick doesn't: the checks spend GitHub's limit,
 * and the runner counts an operator's approval alone until SMD-5002, whose approvals read no provenance. SMD-5002
 * wires the check into the selection, for an agent decider's approval.
 */

import { githubError, githubInit, jsonOf, NOT_JSON, SAFE_REQUEST, TIME_LIMITS, type Config, type Fetch } from "./facts.ts";
import { isObject, shownText } from "./guard.ts";
import { DEFAULT_BRANCH } from "./select.ts";

/** A source as 176 names one: its kind (`pr`, `commit` among the unchecked) and its ref, in 176's one spelling. */
export type TextSource = { kind: string; ref: string };
/** One entry of a class's `outside`: the record and source that made the text outside, and why. */
export type OutsideEntry = { record: string | null; kind: string | null; ref: string | null; writer: string | null; why: string };
/** 176's class of one text of a ticket (server-portable/text-provenance.ts, ProvenanceRead's class). */
export type TextProvenance = {
  class: "trusted" | "outside" | "unknown";
  by: "operator" | "sources" | null;
  why: string;
  outside: OutsideEntry[];
  unchecked: TextSource[];
};
/**
 * A read, or why it can't be: `final` when no later read of the same brain can do better (no REST URL or key for it, no
 * route on it, or a request that failed or stalled), so the dry run stops asking.
 */
export type ProvenanceRead = TextProvenance | { unreadable: string; final?: true };
/** One unchecked source, checked: `holds`, `fails` (with why) or `unknown` (the read couldn't say). */
export type SourceCheck = TextSource & { verdict: "holds" | "fails" | "unknown"; why: string };
/** A text named by its two hashes (an approval's), to class that text rather than board-sync's copy. */
export type TextPins = { titleSha256: string; descriptionSha256: string };

/** Sources one dry run checks on GitHub at most with a token, and without one (GitHub's 60 an hour, shared with the tick). */
export const SOURCE_CHECKS = 30;
export const SOURCE_CHECKS_NO_TOKEN = 10;
/** Tickets one dry run reads the provenance of at most, the one a run would take first; the rest are counted, not read. */
export const PROVENANCE_TICKETS = 20;

/**
 * What a dry run's checks share: the sources left to check, each source's check once made (one cited by several
 * tickets is checked once), and why the checks stopped, once they did.
 */
export type Budget = { left: number; seen: Map<string, SourceCheck>; stopped: string | null };
export const newBudget = (token: string | null): Budget => ({ left: token ? SOURCE_CHECKS : SOURCE_CHECKS_NO_TOKEN, seen: new Map(), stopped: null });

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
 * One ticket's provenance class from the stable brain, of the text `pins` name (an approval's) or, with none, of
 * board-sync's copy; or why it can't be read: no REST URL or key, a brain with no provenance route (404 `NO_ROUTE` or
 * 405: a release before SMD-5001 PR 2), any other status, or an answer in a shape the runner doesn't read (176 always
 * names the ticket it read and the copy, or why there is none). With no text to class (no pins, no copy) it answers
 * `unknown`, the copy's problem its why. The key goes in the `x-brain-key` header, never the URL.
 */
export async function readTextProvenance(fetchImpl: Fetch, cfg: Config, key: string | null, ticket: string, pins: TextPins | null = null): Promise<ProvenanceRead> {
  if (!cfg.restUrl) return { unreadable: "the config names no REST URL for the stable brain", final: true };
  if (!key) return { unreadable: "there is no brain key in the runner's directory (SMD-4089)", final: true };
  const base = cfg.restUrl.replace(/\/+$/, "");
  const query = pins ? `?title_sha256=${encodeURIComponent(pins.titleSha256)}&description_sha256=${encodeURIComponent(pins.descriptionSha256)}` : "";
  try {
    const res = await fetchImpl(`${base}/v1/provenance/${encodeURIComponent(ticket)}${query}`, { ...SAFE_REQUEST, headers: { "x-brain-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIME_LIMITS.request) });
    const body = await jsonOf(res);
    if ((res.status === 404 && isObject(body) && body.code === "NO_ROUTE") || res.status === 405) return { unreadable: `${base} has no ticket_text_provenance route (a release before SMD-5001 PR 2)`, final: true };
    if (res.status !== 200) return { unreadable: `ticket_text_provenance answered ${res.status} for ${shownText(ticket, 20)}` };
    if (!isObject(body) || typeof body.ticket !== "string" || body.ticket.toUpperCase() !== ticket.toUpperCase() || !isObject(body.copy)) {
      return { unreadable: `ticket_text_provenance answered ${shownText(ticket, 20)} ${body === NOT_JSON ? "with a body that isn't JSON" : "in a shape the runner doesn't read"}` };
    }
    if (body.class === null || body.class === undefined) {
      const problem = typeof body.copy.problem === "string" ? body.copy.problem : "no text was named";
      return { class: "unknown", by: null, why: `the brain holds no readable copy of its text: ${problem}`, outside: [], unchecked: [] };
    }
    return classOf(body.class) ?? { unreadable: `ticket_text_provenance answered ${shownText(ticket, 20)} in a shape the runner doesn't read` };
  } catch (e) {
    return { unreadable: failed(e, base), final: true };
  }
}

/** 176's spellings of a pull request: `12`, `#12`, `owner/repo#12` (the `#` needed after a repository). */
const PR_REF = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)?([1-9][0-9]{0,9})$/;
/** 176's spelling of a commit, 7 to 40 hexadecimal digits; the check can say only of a full 40-digit one. */
const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * A source's identity for the shared cache: a pull request by its repository and number, a commit by its sha. A bare
 * number is its own key: it names no repository and can't say, so it may share no answer with a cited one (the
 * boyscout read of review pass 3).
 */
function sourceKey(cfg: Config, s: TextSource): string {
  if (s.kind === "pr") {
    const m = PR_REF.exec(s.ref);
    if (m) return m[1] === undefined ? `pr #${m[2]}` : `pr ${m[1].toLowerCase()}#${m[2]}`;
  }
  return `${s.kind} ${s.kind === "commit" ? s.ref.toLowerCase() : s.ref}`;
}

/**
 * One source checked against GitHub (the module's header says the rule). `halt` says why no later check can do better
 * (a spent rate limit, primary or secondary, a token GitHub refuses, GitHub failing, a request that failed or stalled),
 * which stops the dry run's checks. `spend` is asked just before the one request a check sends, and a reason from it
 * (the budget spent, the checks stopped) answers `unknown` without sending: a check that sends nothing spends nothing
 * (review pass 2).
 */
export async function checkSource(fetchImpl: Fetch, cfg: Config, token: string | null, s: TextSource, spend: () => string | null = () => null): Promise<SourceCheck & { halt?: string }> {
  const verdict = (v: SourceCheck["verdict"], why: string): SourceCheck => ({ kind: s.kind, ref: s.ref, verdict: v, why });
  /** GitHub's refusal: one no later request would pass halts (review pass 2: a bad token and a secondary limit went on); any other status can't say. */
  const refused = async (res: Response, what: string): Promise<SourceCheck & { halt?: string }> => {
    const why = githubError(res, what).message;
    const body = res.status === 403 ? await jsonOf(res) : null;
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get("retry-after") !== null || (isObject(body) && typeof body.message === "string" && /rate limit/i.test(body.message))));
    const halts = /rate limit is spent/.test(why) || limited || res.status === 401 || res.status >= 500;
    return { ...verdict("unknown", limited && !/rate limit/.test(why) ? `${why}: a secondary rate limit` : why), ...(halts ? { halt: why } : {}) };
  };
  try {
    if (s.kind === "pr") {
      const m = PR_REF.exec(s.ref);
      if (!m) return verdict("fails", "not a pull request in a shape the runner reads");
      if (m[1] === undefined) return verdict("unknown", `#${m[2]} names no repository, and pull request numbers repeat across them: cite ${cfg.repo}#${m[2]}`);
      const repo = m[1];
      if (repo.toLowerCase() !== cfg.repo.toLowerCase()) return verdict("fails", `a pull request on ${shownText(repo, 140)}, not ${cfg.repo}: only this repository's count`);
      if (!cfg.maintainerGithubLogin) return verdict("unknown", "the config names no maintainerGithubLogin, so a pull request's author can't be matched");
      const no = spend();
      if (no) return verdict("unknown", no);
      const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/pulls/${m[2]}`, githubInit(token));
      if (res.status === 404) return verdict("fails", `GitHub shows no pull request #${m[2]} on ${cfg.repo} (there is none, or the token can't see it)`);
      if (!res.ok) return await refused(res, `pull request #${m[2]}`);
      const pr = await jsonOf(res);
      const user = isObject(pr) && isObject(pr.user) && typeof pr.user.login === "string" ? pr.user.login : null;
      if (!isObject(pr) || user === null) return verdict("unknown", `GitHub answered pull request #${m[2]} in a shape the runner doesn't read`);
      if (typeof pr.merged_at !== "string") return verdict("fails", `#${m[2]} is not merged (${typeof pr.state === "string" ? shownText(pr.state, 20) : "its state unread"})`);
      const base = isObject(pr.base) && typeof pr.base.ref === "string" ? pr.base.ref : null;
      if (base !== DEFAULT_BRANCH) return verdict("fails", `#${m[2]} was merged into ${base === null ? "a branch GitHub didn't name" : shownText(base, 60)}, not ${DEFAULT_BRANCH}`);
      if (user.toLowerCase() !== cfg.maintainerGithubLogin.toLowerCase()) return verdict("fails", `#${m[2]} was opened by ${shownText(user, 40)}, not under the maintainer's login (${cfg.maintainerGithubLogin})`);
      return verdict("holds", `#${m[2]} merged, opened under the maintainer's login`);
    }
    if (s.kind === "commit") {
      if (!SHA.test(s.ref)) return verdict("fails", "not a commit sha (7 to 40 hexadecimal digits)");
      if (s.ref.length !== 40) return verdict("unknown", `${s.ref} is a short sha, which can name more than one commit: cite the full 40-digit sha`);
      const no = spend();
      if (no) return verdict("unknown", no);
      // main as the base, the commit as the head: one on main is `behind` it (or `identical`, main's head), and then
      // GitHub's answer holds no files or commits, however old the commit (review pass 1: the other way round sent
      // every commit and diff since).
      const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/compare/${DEFAULT_BRANCH}...${s.ref}?per_page=1`, githubInit(token));
      if (res.status === 404) return verdict("fails", `GitHub shows no commit ${s.ref} on ${cfg.repo} (there is none, or the token can't see it)`);
      if (!res.ok) return await refused(res, `commit ${s.ref}`);
      const cmp = await jsonOf(res);
      const status = isObject(cmp) && typeof cmp.status === "string" ? cmp.status : null;
      if (status === null) return verdict("unknown", `GitHub answered the compare of ${s.ref} in a shape the runner doesn't read`);
      if (status === "behind" || status === "identical") {
        // GitHub may read a hex ref as a branch or tag of that name rather than a commit (review pass 2): one on main
        // is its own merge base with main, so the base's sha must be the one cited.
        const mb = isObject(cmp) && isObject(cmp.merge_base_commit) ? cmp.merge_base_commit : null;
        const base = mb !== null && typeof mb.sha === "string" ? mb.sha.toLowerCase() : null;
        if (base === null || base !== s.ref.toLowerCase()) return verdict("unknown", `${s.ref} named ${base === null ? "something GitHub gave no merge base for" : `${shownText(base.slice(0, 12), 12)}, not that commit: a branch or tag of that name`}`);
        return verdict("holds", `${s.ref} is on ${DEFAULT_BRANCH}`);
      }
      return verdict("fails", `${s.ref} is not on ${DEFAULT_BRANCH} (${shownText(status, 20)})`);
    }
    return verdict("unknown", `a source of kind ${shownText(s.kind, 30)} is none the runner checks on GitHub`);
  } catch (e) {
    const why = failed(e, "GitHub");
    return { ...verdict("unknown", why), halt: why };
  }
}

/**
 * Each unchecked source checked, in order: one already checked for another ticket answers as it did; once the budget
 * is spent, or a check halted (checkSource's `halt` says when), the rest answer `unknown`, said so.
 */
export async function checkSources(fetchImpl: Fetch, cfg: Config, token: string | null, sources: TextSource[], budget: Budget): Promise<SourceCheck[]> {
  const out: SourceCheck[] = [];
  const here = new Set<string>();
  for (const s of sources) {
    const k = sourceKey(cfg, s);
    if (here.has(k)) continue;
    here.add(k);
    const known = budget.seen.get(k);
    if (known) {
      out.push({ ...known, kind: s.kind, ref: s.ref });
      continue;
    }
    const spend = (): string | null => {
      if (budget.stopped !== null) return `not checked: the checks stopped, as ${budget.stopped}`;
      if (budget.left <= 0) return `not checked: the dry run checks ${token ? SOURCE_CHECKS : SOURCE_CHECKS_NO_TOKEN} sources at most${token ? "" : " without a GitHub token"}`;
      budget.left--;
      return null;
    };
    const { halt, ...c } = await checkSource(fetchImpl, cfg, token, s, spend);
    if (halt) budget.stopped = halt;
    else budget.seen.set(k, c);
    out.push(c);
  }
  return out;
}

/** A ticket's provenance and its sources' checks, as the dry run's lines under the ticket, each shown on one line. */
export function provenanceLines(read: ProvenanceRead, checks: SourceCheck[]): string[] {
  if ("unreadable" in read) return [`its text's provenance can't be read: ${shownText(read.unreadable, 300)}`];
  const by = read.by === "operator" ? " (the operator vouched for it)" : read.by === "sources" ? " (by its records' sources)" : "";
  // A trusted class rests on its GitHub sources: one that fails or can't say leaves it unconfirmed (review pass 2).
  const failing = checks.filter((c) => c.verdict === "fails").length, unsaid = checks.filter((c) => c.verdict === "unknown").length;
  const its = `its ${checks.length} GitHub source${checks.length === 1 ? "" : "s"}`;
  const unconfirmed = read.class !== "trusted" || failing + unsaid === 0 ? ""
    : failing > 0
      ? `; but of ${its}, ${failing} fail${failing === 1 ? "s" : ""}${unsaid ? ` and ${unsaid} can't be said` : ""}, so an agent decider's approval of it would not count, once SMD-5002 counts one`
      : `; but ${unsaid} of ${its} can't be said by this run, so it is unconfirmed`;
  const lines = [`its text is ${read.class}${by}: ${shownText(read.why, 200)}${unconfirmed}`];
  for (const e of read.outside.slice(0, 3)) lines.push(`outside: ${shownText(e.ref ?? e.writer ?? "a record", 80)}: ${shownText(e.why, 160)}${e.record ? ` (record ${shownText(e.record, 40)})` : ""}`);
  if (read.outside.length > 3) lines.push(`and ${read.outside.length - 3} more outside`);
  for (const c of checks) lines.push(`GitHub source ${shownText(c.kind, 20)} ${shownText(c.ref, 80)}: ${c.verdict === "holds" ? "holds" : c.verdict === "fails" ? "FAILS (an agent decider's approval of this text would not count, once SMD-5002 counts one)" : "can't say"}, ${shownText(c.why, 200)}`);
  return lines;
}
