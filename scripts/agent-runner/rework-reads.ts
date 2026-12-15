/**
 * rework-reads.ts — the reads that feed the rework rule (SMD-5325 PR 2; rework.ts; docs/agent-runner.md, "Responding to
 * review"): the rework board from Linear (facts.ts `readReworkBoard`), the runner's published runs from its records,
 * each PR's feedback from GitHub's GraphQL API on the read token, whether a worktree on a published run's branch holds
 * changes of its own, and the rules. dry-run.ts calls `readRework` after its selection, on the work facts that selection
 * read; the tick doesn't, since no tick takes a rework ticket until SMD-5327 builds the round.
 *
 * Every read is a GET, a GraphQL query, a record or token file looked at, or a git command that takes no lock: nothing
 * here claims or writes. A read a rule asks for is made only when the rule asks for it: the rule runs once to learn
 * which PRs' feedback it wants, again to learn which tickets' neighbours, then on the answers.
 */

import { lstatSync } from "node:fs";
import type { Gql } from "../../db/linear-api.ts";
import { GIT_SAFE, NOT_JSON, SAFE_REQUEST, TIME_LIMITS, jsonOf, readBranchPrs, readClaims, readNeighbours, readOpenPrs, readReworkBoard, type Config, type Fetch, type Runner } from "./facts.ts";
import { claimsDir, hasToken, tokenState } from "./claims.ts";
import { botLogin, prReads } from "./github.ts";
import { shownText } from "./guard.ts";
import { branchLookups } from "./precheck.ts";
import { classify } from "./reconcile.ts";
import { listRuns, readRecord, runDir, runsDir, type RunRecord } from "./record.ts";
import { reworkFirstReasons, selectRework, type FeedbackItem, type PrFeedback, type PublishedRun, type ReworkFacts, type ReworkRules, type ReworkVerdict } from "./rework.ts";
import type { BranchPrs, ClaimsRead, Facts, NeighboursRead } from "./select.ts";

// ── Published runs, from the runner's records ─────────────────────────────────────────────────────────────────────

/**
 * A published run as the rework rule reads it, from its record (reconcile.ts `classify` says `published`: a PR and no
 * outcome): the commit the runner last pushed is the record's `head`; its claim's token is kept when claims.ts finds
 * the file; CI failed when step 0 recorded runs that didn't pass on that very head (`ci.failed`, a list of their names); a
 * relabel for a person is owed while the record owes a `label` step. `prOpen` is GitHub's answer, or null.
 */
export function publishedRun(r: RunRecord, tokenKept: boolean, prOpen: boolean | null): PublishedRun {
  return {
    run: r.run,
    pr: r.pr as number,
    branch: r.branch,
    // A published record always has its head; one without can match no PR's head, so the rule holds its ticket.
    pushedHead: typeof r.head === "string" ? r.head : "",
    claimId: r.claimId ?? "",
    tokenKept,
    // No record field holds a round's count, or when a round last read its feedback, until SMD-5327 builds the round:
    // none has run, so none and never (the PR's opening stands in for the latter, rework.ts).
    rounds: 0,
    lastReadAt: null,
    // CI failed on the head the runner pushed, not on one before it (review pass 1).
    ciFailed: r.ci !== undefined && r.ci.head === r.head && Array.isArray(r.ci.failed) && r.ci.failed.length > 0,
    relabelOwed: Array.isArray(r.owed) && r.owed.some((o) => o.kind === "label"),
    prOpen,
  };
}

/** The runner's published records, each with whether its claim's token is kept; `unreadable` when any record can't be read. */
export type PublishedRecords = { runs: { record: RunRecord; tokenKept: boolean }[] } | { unreadable: string };

/**
 * Every published run in the runner's records (`<state>/runs/`), its token looked for in the runner's claims directory.
 * No runs directory is no runs. A record that can't be read, or isn't one the runner writes, answers `unreadable`: its
 * ticket can't be told, so the rule holds every rework ticket (it could be any one's run).
 */
export function readPublished(state: string, runnerDir: string): PublishedRecords {
  try {
    if (!lstatSync(runsDir(state)).isDirectory()) return { unreadable: `${runsDir(state)} is not a directory` };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { runs: [] };
    return { unreadable: `${runsDir(state)} can't be read` };
  }
  const listed = listRuns(state);
  if (!listed.exists) return { unreadable: `${runsDir(state)} can't be read` };
  if (listed.unreadable.length) return { unreadable: `${listed.unreadable.length} run record(s) can't be read (${listed.unreadable.slice(0, 3).map((n) => shownText(n, 60)).join(", ")})` };
  const dir = claimsDir(runnerDir);
  const runs: { record: RunRecord; tokenKept: boolean }[] = [];
  for (const name of listed.runs) {
    let r: RunRecord;
    try {
      r = readRecord(runDir(state, name));
    } catch {
      return { unreadable: `the run record ${shownText(name, 60)} can't be read` };
    }
    // `head` absent is a record from before cut 3b-2a, which record.ts reads as null. `ci`, absent or step 0's object, and
    // each owed step, an object of a kind, are read below (review pass 2).
    const ci = (r as { ci?: unknown }).ci;
    if (ci !== undefined && (ci === null || typeof ci !== "object" || typeof (ci as { head?: unknown }).head !== "string" || !Array.isArray((ci as { failed?: unknown }).failed))) return { unreadable: `the run record ${shownText(name, 60)} isn't one the runner writes` };
    if (Array.isArray(r.owed) && !r.owed.every((o: unknown) => o !== null && typeof o === "object" && typeof (o as { kind?: unknown }).kind === "string")) return { unreadable: `the run record ${shownText(name, 60)} isn't one the runner writes` };
    if (typeof r.ticket !== "string" || typeof r.branch !== "string" || !Array.isArray(r.owed) || (r.pr !== null && typeof r.pr !== "number") || (r.claimId !== null && typeof r.claimId !== "string") || (r.outcome !== null && typeof r.outcome !== "string") || (r.head !== undefined && r.head !== null && typeof r.head !== "string")) return { unreadable: `the run record ${shownText(name, 60)} isn't one the runner writes` };
    if (classify(r, r.claimId === null ? "none" : tokenState(dir, r.claimId)) !== "published") continue;
    runs.push({ record: r, tokenKept: r.claimId !== null && hasToken(dir, r.claimId) });
  }
  return { runs };
}

// ── Feedback, from GitHub's GraphQL API ──────────────────────────────────────────────────────────────────────────

export const GRAPHQL_URL = "https://api.github.com/graphql";
/** How many of each kind one read takes: a PR's comments, its reviews, and each review's line comments. More is `complete: false`. */
export const FEEDBACK_PAGE = 100;

/**
 * One PR's feedback: its number, state, opening, head and author; its comments, and its reviews, each with its line
 * comments. `lastEditedAt` is on all three kinds (confirmed by introspection, 2026-12-15); REST gives a review none.
 * Whether a comment is hidden (`isMinimized`), and which line comments sit in a resolved thread (`reviewThreads`, by
 * their ids): both are withdrawn (review pass 1).
 */
export const FEEDBACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state createdAt headRefName headRefOid
      author { login }
      comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { author { login } createdAt lastEditedAt isMinimized body } }
      reviewThreads(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { isResolved comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { id } } } }
      reviews(first: ${FEEDBACK_PAGE}) {
        pageInfo { hasNextPage }
        nodes {
          author { login } state submittedAt lastEditedAt isMinimized body
          comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { id author { login } lastEditedAt isMinimized body path line } }
        }
      }
    }
  }
}`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
/** An author's login: a deleted account (GitHub's ghost) answers null, which matches no login. */
const loginOf = (v: unknown): string | null => (v === null ? "" : isObj(v) && str(v.login) ? v.login : null);
/** A connection's nodes, and whether GitHub has more than it gave; null when it isn't one. */
const connection = (v: unknown): { nodes: unknown[]; more: boolean } | null => {
  if (!isObj(v) || !isObj(v.pageInfo) || typeof v.pageInfo.hasNextPage !== "boolean" || !Array.isArray(v.nodes)) return null;
  return { nodes: v.nodes, more: v.pageInfo.hasNextPage };
};

/**
 * FEEDBACK_QUERY's answer as rework.ts reads it, or why it can't be. A comment counts from its creation; a review from
 * its submission (null while pending); a line comment carries its review's state and submission, so a dismissed or
 * pending review takes its line comments with it. A comment the maintainer hid (`isMinimized`), and a line comment in a
 * resolved thread, are withdrawn (review pass 1); so is a hidden review, with its line comments (review pass 3). Any kind, or any thread, past what one read takes makes the PR
 * `complete: false`.
 * An answer of any other shape is unread, and nothing of it is quoted.
 */
export function mapFeedback(body: unknown): PrFeedback | { unread: string } {
  const odd = { unread: "GitHub's GraphQL API answered in a shape the runner doesn't read" };
  if (!isObj(body) || !isObj(body.data)) return odd;
  const repo = body.data.repository;
  if (repo === null) return { unread: "GitHub's GraphQL API found no such repository" };
  if (!isObj(repo)) return odd;
  const p = repo.pullRequest;
  if (p === null) return { unread: "GitHub's GraphQL API found no such PR" };
  if (!isObj(p) || typeof p.number !== "number" || !str(p.state) || !str(p.createdAt) || !str(p.headRefName) || !str(p.headRefOid)) return odd;
  const author = loginOf(p.author);
  const comments = connection(p.comments);
  const reviews = connection(p.reviews);
  const threads = connection(p.reviewThreads);
  if (author === null || !comments || !reviews || !threads) return odd;
  const items: FeedbackItem[] = [];
  let more = comments.more || reviews.more || threads.more;
  // The ids of the line comments in resolved threads.
  const resolved = new Set<string>();
  for (const t of threads.nodes) {
    const inThread = isObj(t) ? connection(t.comments) : null;
    if (!isObj(t) || typeof t.isResolved !== "boolean" || !inThread) return odd;
    more ||= inThread.more;
    for (const c of inThread.nodes) {
      if (!isObj(c) || !str(c.id)) return odd;
      if (t.isResolved) resolved.add(c.id);
    }
  }
  for (const c of comments.nodes) {
    const who = isObj(c) ? loginOf(c.author) : null;
    if (!isObj(c) || who === null || !str(c.createdAt) || !strOrNull(c.lastEditedAt) || typeof c.isMinimized !== "boolean" || !str(c.body)) return odd;
    if (c.isMinimized) continue;
    items.push({ kind: "comment", author: who, at: c.createdAt, editedAt: c.lastEditedAt, body: c.body, reviewState: null });
  }
  for (const r of reviews.nodes) {
    const who = isObj(r) ? loginOf(r.author) : null;
    const lines = isObj(r) ? connection(r.comments) : null;
    if (!isObj(r) || who === null || !lines || !str(r.state) || !strOrNull(r.submittedAt) || !strOrNull(r.lastEditedAt) || typeof r.isMinimized !== "boolean" || !str(r.body)) return odd;
    // A review the maintainer hid is withdrawn whole, its line comments with it, as a dismissed one is (review pass 3).
    const hidden = r.isMinimized;
    if (!hidden) items.push({ kind: "review", author: who, at: r.submittedAt, editedAt: r.lastEditedAt, body: r.body, reviewState: r.state });
    more ||= lines.more;
    for (const l of lines.nodes) {
      const by = isObj(l) ? loginOf(l.author) : null;
      if (!isObj(l) || by === null || !str(l.id) || !strOrNull(l.lastEditedAt) || typeof l.isMinimized !== "boolean" || !str(l.body) || !str(l.path) || !(l.line === null || typeof l.line === "number")) return odd;
      if (hidden || l.isMinimized || resolved.has(l.id)) continue;
      // Timed by its review's submission, and withdrawn with it (rework.ts FeedbackItem).
      items.push({ kind: "line", author: by, at: r.submittedAt, editedAt: l.lastEditedAt, body: l.body, reviewState: r.state, path: l.path, line: l.line });
    }
  }
  return { number: p.number, author, head: p.headRefName, headSha: p.headRefOid, open: p.state === "OPEN", createdAt: p.createdAt, items, complete: !more };
}

/** A GraphQL error's type when it is a plain word (NOT_FOUND), else nothing: no message of GitHub's is quoted. */
const errorType = (e: unknown): string | null => (isObj(e) && str(e.type) && /^[A-Z_]{1,40}$/.test(e.type) ? e.type : null);

/**
 * One PR's feedback (FEEDBACK_QUERY), POSTed to GitHub's GraphQL API with the runner's read token, which GraphQL
 * requires: with none, the answer says so. A request that fails, a status but 200, GraphQL errors, or a body of another
 * shape are each `unread` with a short reason; no header, token or body of GitHub's is quoted.
 */
export async function readFeedback(fetchImpl: Fetch, cfg: Config, token: string | null, pr: number): Promise<PrFeedback | { unread: string }> {
  if (!token) return { unread: "no read token: rework needs github.token" };
  const [owner, name] = cfg.repo.split("/");
  let res: Response;
  try {
    res = await fetchImpl(GRAPHQL_URL, {
      ...SAFE_REQUEST,
      method: "POST",
      headers: { Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "agent-runner-dry-run", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: FEEDBACK_QUERY, variables: { owner, name, number: pr } }),
      signal: AbortSignal.timeout(TIME_LIMITS.request),
    });
  } catch (e) {
    const kind = isObj(e) && str(e.name) ? e.name : "an error";
    return { unread: `the request failed (${kind === "TimeoutError" ? `no answer in ${TIME_LIMITS.request / 1000} s` : shownText(kind, 40)})` };
  }
  if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") return { unread: "GitHub's rate limit is spent" };
  if (res.status !== 200) return { unread: `GitHub's GraphQL API answered ${res.status}` };
  const body = await jsonOf(res);
  if (body === NOT_JSON) return { unread: "GitHub's GraphQL API answered a body that isn't JSON" };
  const errors = isObj(body) && Array.isArray(body.errors) ? body.errors : [];
  if (errors.length) {
    const type = errorType(errors[0]);
    return { unread: `GitHub's GraphQL API answered ${errors.length} error(s)${type ? ` (${type})` : ""}` };
  }
  return mapFeedback(body);
}

// ── Worktrees, the rules, and the whole read ─────────────────────────────────────────────────────────────────────

/**
 * `git status`'s arguments that keep it from running what a worktree's config names: `status` honours an fsmonitor hook
 * and a clean filter (and its untracked cache writes), where the plumbing the runner reads elsewhere runs none. The
 * hooks path goes nowhere, submodules are not entered, and no optional lock is taken, so the index is never written.
 * And so a repo's config can't hide a new file (review pass 3): no excludes file but the repo's own .gitignore (which
 * still ignores Claude Code's session files), and untracked files listed whatever `status.showUntrackedFiles` says
 * (`--untracked-files=normal`, on the call).
 */
export const STATUS_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "core.excludesFile=", "--no-optional-locks"];

/**
 * Whether each worktree holds no change of its own, with the runner's git environment (the Runner's). Its config is read
 * first, which runs nothing: a clean filter there could run under `status`, so any `filter.` key is null, and so is a
 * config read that fails (exit 1 with nothing is no such key). Then `git status --porcelain` with STATUS_SAFE: empty
 * output is clean; any output is not; a git that fails, or can't be run, is null (review pass 1).
 */
export async function readWorktreeClean(run: Runner, paths: string[]): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  for (const path of paths) {
    try {
      const filters = await run(["git", ...GIT_SAFE, "--no-optional-locks", "-C", path, "config", "--get-regexp", "^filter\\."]);
      if (filters.code !== 1 || filters.stdout.trim() !== "") {
        out.set(path, null);
        continue;
      }
      const r = await run(["git", ...GIT_SAFE, ...STATUS_SAFE, "-C", path, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"]);
      out.set(path, r.code === 0 ? r.stdout.trim() === "" : null);
    } catch {
      out.set(path, null);
    }
  }
  return out;
}

/** The rework rule's rules from the config and the labels: the App's logins are its `<slug>[bot]` and the `<slug>` GraphQL names it by. */
export function reworkRulesOf(cfg: Config, labels: { reworkLabelId: string; readyLabelId: string; handedBackLabelId: string }, runnerHolder: string | null): ReworkRules {
  return {
    ...labels,
    maintainerId: cfg.maintainerLinearId,
    maintainerLogin: cfg.maintainerGithubLogin,
    botLogins: cfg.githubAppSlug ? [botLogin(cfg.githubAppSlug), cfg.githubAppSlug] : [],
    rounds: cfg.limits.reworkRounds,
    runnerHolder,
  };
}

/**
 * The brain key the runner claims under, as the claims read names a holder: the holder of a published run's own claim
 * (every published run is the runner's), or null when no such claim is among the claims read.
 */
export function runnerHolderOf(runs: { ticket: string; claimId: string }[], claims: (id: string) => ClaimsRead): string | null {
  for (const r of runs) {
    const read = claims(r.ticket);
    if ("unreadable" in read) continue;
    const own = read.claims.find((c) => c.id === r.claimId);
    if (own) return own.holder;
  }
  return null;
}

/** What the rework reads read with: the dry run's readers, and where the runner keeps its records and its claims' tokens. */
export type ReworkDeps = { gql: Gql; run: Runner; fetch: Fetch; keys: { brain: string | null; github: string | null }; state: string; runnerDir: string };

/** What the dry run says of rework: the tickets the rework board holds, a note when none could be read, and the verdicts. */
export type ReworkRead = { tickets: number; note: string | null; taken: string | null; verdicts: ReworkVerdict[] };

/** The selection's own reads, reused: its labels, work facts, the candidates whose claims it read, and why claims couldn't be. */
export type SelectionReads = { readyLabelId: string; handedBackLabelId: string; initiativeId: string; work: Facts; candidates: string[]; claimsNote: string | null };

/**
 * The rework verdicts, after the selection. The rework board; the records; then, only for the rework tickets that pass
 * the checks before any read, the claims the selection didn't read, their branches' PRs, the open PRs when the
 * selection read none, and the worktrees on their published runs' branches. Then the rule, asking GitHub's GraphQL API only for the PRs it reaches, the brain only for the neighbours
 * it reaches, and GitHub whether a PR is open only for a neighbour's published run whose live claim the runner holds:
 * the one place the rule reads it (rework.ts `runnersOwn`; review pass 1). Every other run's `prOpen` stays null.
 */
export async function readRework(cfg: Config, deps: ReworkDeps, sel: SelectionReads): Promise<ReworkRead> {
  const board = await readReworkBoard(deps.gql, cfg, sel.initiativeId);
  if (board.reworkLabelId === null) return { tickets: 0, note: board.note, taken: null, verdicts: [] };
  if (!board.tickets.length) return { tickets: 0, note: null, taken: null, verdicts: [] };

  const records = readPublished(deps.state, deps.runnerDir);
  const byTicket = new Map<string, PublishedRun[]>();
  if (!("unreadable" in records)) {
    for (const { record, tokenKept } of records.runs) byTicket.set(record.ticket, [...(byTicket.get(record.ticket) ?? []), publishedRun(record, tokenKept, null)]);
  }
  const published = (id: string): PublishedRun[] | { unreadable: string } => ("unreadable" in records ? { unreadable: records.unreadable } : (byTicket.get(id) ?? []));
  // Only a ticket that passes the checks before any read (rework.ts reworkFirstReasons) has its work read: one held by
  // its labels, its board state or its published run asks the brain, GitHub and git nothing (review pass 2). The
  // runner's holder doesn't enter those checks.
  const labelIds = { reworkLabelId: board.reworkLabelId, readyLabelId: sel.readyLabelId, handedBackLabelId: sel.handedBackLabelId };
  const firstRules = reworkRulesOf(cfg, labelIds, null);
  const ids = board.tickets.filter((t) => { const f = reworkFirstReasons(t, published(t.identifier), firstRules); return f.run !== null && f.reasons.length === 0; }).map((t) => t.identifier);

  // The claims of rework tickets the selection didn't read; with claims unreadable there, they are here too.
  const extra = ids.filter((id) => !sel.candidates.includes(id));
  const extraRead = sel.claimsNote !== null ? { unreadable: sel.claimsNote } : extra.length ? await readClaims(deps.fetch, cfg, deps.keys.brain, extra) : new Map<string, ClaimsRead>();
  const claims = (id: string): ClaimsRead => ("unreadable" in extraRead ? { unreadable: extraRead.unreadable } : (extraRead.get(id) ?? sel.work.claims(id)));

  const runBranches = ids.flatMap((id) => {
    const runs = published(id);
    return "unreadable" in runs ? [] : runs.map((r) => r.branch);
  });
  // A branch's PRs only once claims can be read, as the selection looks them up, and none it already looked up.
  const prs = new Map<string, BranchPrs | null>();
  if (!("unreadable" in extraRead)) {
    for (const b of branchLookups(ids, { branches: sel.work.branches, worktrees: sel.work.worktrees, claims }, runBranches)) {
      if (sel.work.prsOfBranch(b) === undefined) prs.set(b, await readBranchPrs(deps.fetch, cfg, deps.keys.github, b));
    }
  }
  const openPrs = sel.candidates.length || !ids.length ? sel.work.openPrs : await readOpenPrs(deps.fetch, cfg, deps.keys.github);
  const clean = await readWorktreeClean(deps.run, sel.work.worktrees.filter((w) => w.branch !== null && runBranches.includes(w.branch)).map((w) => w.path));

  const holderRuns = ids.flatMap((id) => {
    const runs = published(id);
    return "unreadable" in runs ? [] : runs.map((r) => ({ ticket: id, claimId: r.claimId }));
  });
  const rules = reworkRulesOf(cfg, labelIds, runnerHolderOf(holderRuns, claims));
  const base: Omit<ReworkFacts, "feedback"> = {
    ...sel.work,
    openPrs,
    claims,
    prsOfBranch: (b) => (prs.has(b) ? (prs.get(b) ?? null) : sel.work.prsOfBranch(b)),
    published,
    worktreeClean: (path) => clean.get(path) ?? null,
  };

  // The rule, first to learn which PRs' feedback it reaches (a ticket held before it reads none: rework.ts), then which
  // tickets' neighbours, then on what those reads answered.
  const askedPrs = new Set<number>();
  const notYet = "not read yet";
  selectRework(board.tickets, { ...base, feedback: (n) => (askedPrs.add(n), { unread: notYet }), neighbours: () => ({ notRun: notYet }) }, rules);
  const feedback = new Map<number, PrFeedback | { unread: string }>();
  for (const n of askedPrs) feedback.set(n, await readFeedback(deps.fetch, cfg, deps.keys.github, n));
  const feedbackOf = (n: number): PrFeedback | { unread: string } => feedback.get(n) ?? { unread: "not read" };
  const askedNear = new Set<string>();
  selectRework(board.tickets, { ...base, feedback: feedbackOf, neighbours: (id) => (askedNear.add(id), { notRun: notYet }) }, rules);
  const near: Map<string, NeighboursRead> = askedNear.size ? await readNeighbours(deps.fetch, cfg, deps.keys.brain, [...askedNear]) : new Map();
  // Whether a PR is open, only for a neighbour's published run whose live whole-ticket claim the runner holds.
  const reads = cfg.githubAppSlug ? prReads({ fetch: deps.fetch, app: { repo: cfg.repo, botLogin: botLogin(cfg.githubAppSlug) }, token: deps.keys.github }) : null;
  const runnersNear = new Set<string>();
  for (const read of near.values()) {
    if ("notRun" in read) continue;
    for (const n of read.neighbours) if (n.claims.some((c) => rules.runnerHolder !== null && c.holder === rules.runnerHolder && c.state === "live" && c.piece === null)) runnersNear.add(n.key);
  }
  for (const key of runnersNear) {
    for (const run of byTicket.get(key) ?? []) {
      const got = reads ? await reads.pr(run.pr, run.branch) : null;
      run.prOpen = got && got.ok ? got.state === "open" : null;
    }
  }
  const verdicts = selectRework(board.tickets, { ...base, feedback: feedbackOf, neighbours: (id) => near.get(id) ?? { notRun: "the neighbours were not read" } }, rules);
  return { tickets: board.tickets.length, note: null, taken: verdicts.find((v) => v.take)?.identifier ?? null, verdicts };
}
