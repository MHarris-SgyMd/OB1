/**
 * rework-reads.ts — the reads that feed the rework rule (SMD-5325 PR 2; rework.ts; docs/agent-runner.md, "Responding to
 * review"): the rework board from Linear (facts.ts `readReworkBoard`), the runner's published runs from its records,
 * each PR's feedback from GitHub's GraphQL API on the read token, and the rules. dry-run.ts calls `readRework` after its
 * selection, on the work facts that selection read; the tick doesn't, since no tick takes a rework ticket until SMD-5328
 * wires in the round SMD-5327 builds. No git runs here: any worktree on a published run's branch holds its ticket
 * (review pass 4).
 *
 * Every read is a GET, a GraphQL query, or a record or token file looked at: nothing here claims or writes. A read a
 * rule asks for is made only when the rule asks for it: the rule runs once to learn which PRs' feedback it wants, again
 * to learn which tickets' neighbours, then on the answers.
 */

import { lstatSync } from "node:fs";
import type { Gql } from "../../db/linear-api.ts";
import { NOT_JSON, SAFE_REQUEST, TIME_LIMITS, jsonOf, readBranchPrs, readClaims, readNeighbours, readOpenPrs, readReworkBoard, type Config, type Fetch } from "./facts.ts";
import { claimsDir, tokenState } from "./claims.ts";
import { botLogin, prReads } from "./github.ts";
import { shownText } from "./guard.ts";
import { branchLookups, roundLabelsOf, type RoundLabelIds, type RoundLabels } from "./precheck.ts";
import { listRuns, readNoFollow, readRecord, recordFile, runDir, runsDir, isRound, readRounds, type RunRecord } from "./record.ts";
import { reworkFirstReasons, reworkReasons, selectRework, type FeedbackItem, type PrEvent, type PrFeedback, type PublishedRun, type ReworkFacts, type ReworkRules, type ReworkVerdict } from "./rework.ts";
import type { BranchPrs, ClaimsRead, Facts, NeighboursRead, Ticket } from "./select.ts";

// ── Published runs, from the runner's records ─────────────────────────────────────────────────────────────────────

/**
 * Whether a record is a published run: a PR and no outcome, and no rework round's own record (`isRound`, SMD-5327
 * PR 2a), as reconcile.ts `classify` answers before it reads the token or anything else, a round read first. Written
 * here rather than imported: reconcile.ts imports report.ts, which reads dry-run.ts's START_FLAGS as it loads, so an
 * import of reconcile.ts from here (dry-run.ts imports this file) makes a cycle that throws at load.
 * reconcile-check.ts holds the two to one answer.
 */
export const isPublished = (r: RunRecord): boolean => !isRound(r) && r.pr !== null && r.outcome === null;

/**
 * A published run as the rework rule reads it, from its record (`isPublished`). Each round number is read once, from the
 * list's last entry for it. Its rounds are those whose worker session started, or that wrote a head to push (record.ts
 * `readRounds`; one that ended before its session counts for nothing, SMD-5327). The commit the runner last pushed is
 * the `pushedHead` of the latest such round whose push GitHub took (`pushed` `yes`), else the record's `head`; a later
 * push that may or may not have landed (`maybe`, or a head written with no outcome and no end) is `pushUnsettled`. The
 * latest round whose push landed ended its feedback's window at its `windowEnd` (agent-rework's add it was taken by,
 * SMD-5327 PR 2d), where the next window starts (`lastReadAt`), its `readAt` standing in on an entry with none (written
 * before PR 2d); where that doesn't parse (a `windowEnd` there but no time, or with none a `readAt` no time) it is
 * `readUnreadable`, never read from the other field.
 * A record with no `rounds` reads as before any round. Its claim's token is kept when claims.ts `tokenState` finds a
 * file at its path, and odd when it finds something else there (review pass 8); CI failed when step 0 recorded runs
 * that didn't pass on that very head, the one last pushed (`ci.failed`, a list of their names); a relabel for a person
 * is owed while the record owes a `label` step. `prOpen` is GitHub's answer, or null.
 */
export function publishedRun(r: RunRecord, token: "file" | "none" | "odd", prOpen: boolean | null): PublishedRun {
  // The rounds, the head the runner last pushed and whether a push is unsettled, read as step 0 and the report read
  // them (record.ts `readRounds`, SMD-5327 PR 2a). An unsettled push holds the ticket, saying so, until step 0's read of
  // the PR settles it: either guess can make the rule misread the PR's head as someone else's push, for good. A
  // published record always has its head; one without can match no PR's head, so the rule holds its ticket.
  const { counted, unsettled, pushedHead, lastLanded, lastN } = readRounds(r);
  // The feedback's window moves only for a round whose push landed: one that pushed nothing acted on nothing it read, so
  // that feedback is still the next round's (the maintainer's call, review pass 2). Before any such round, the PR's
  // opening stands in (rework.ts). The latest such round's window's end decides, agent-rework's add it was taken by
  // (`windowEnd`, SMD-5327 PR 2d), so feedback made between that add and the round's read is the next round's (SMD-5551);
  // an entry written before PR 2d has none, and its read time stands in. One that doesn't parse holds the ticket
  // (`readUnreadable`), since an earlier round's would hand the next round feedback that push answered (review pass 3),
  // and a `windowEnd` there but no time is never passed over for the read time, which is later than the add.
  const bound = lastLanded === undefined ? undefined : lastLanded.windowEnd !== undefined ? lastLanded.windowEnd : lastLanded.readAt;
  const readOk = lastLanded !== undefined && typeof bound === "string" && Number.isFinite(Date.parse(bound));
  const readAt = readOk ? (bound as string) : null;
  const readUnreadable = lastLanded !== undefined && !readOk ? lastLanded.n : null;
  return {
    run: r.run,
    pr: r.pr as number,
    branch: r.branch,
    pushedHead,
    claimId: r.claimId ?? "",
    tokenKept: token === "file",
    ...(token === "odd" ? { tokenOdd: true as const } : {}),
    rounds: counted.length,
    ...(lastN > 0 ? { lastN } : {}),
    lastReadAt: readAt,
    ...(unsettled !== null ? { pushUnsettled: unsettled } : {}),
    ...(readUnreadable !== null ? { readUnreadable } : {}),
    // CI failed on the head the runner last pushed, not on one before it (review pass 1).
    ciFailed: r.ci !== undefined && r.ci.head === pushedHead && Array.isArray(r.ci.failed) && r.ci.failed.length > 0,
    relabelOwed: Array.isArray(r.owed) && r.owed.some((o) => o.kind === "label"),
    prOpen,
  };
}

/**
 * The runner's published records, each with whether its claim's token is kept, and the tickets a record that can't be
 * read holds (`held`, ticket → why); `unreadable` when a record's ticket itself can't be read, so it holds every ticket.
 */
export type PublishedRecords = { runs: { record: RunRecord; token: "file" | "none" | "odd" }[]; held: Map<string, string> } | { unreadable: string };

/**
 * Every published run in the runner's records (`<state>/runs/`), its token looked for in the runner's claims directory.
 * No runs directory is no runs. A record that can't be read, or isn't one the runner writes, holds its own ticket when
 * its `ticket` reads as text (`held`): a torn record of a long-finished ticket holds no other (review pass 5). One whose
 * ticket can't be read answers `unreadable`, and the rule holds every rework ticket (it could be any one's run).
 */
export function readPublished(state: string, runnerDir: string): PublishedRecords {
  try {
    if (!lstatSync(runsDir(state)).isDirectory()) return { unreadable: `${runsDir(state)} is not a directory` };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { runs: [], held: new Map() };
    return { unreadable: `${runsDir(state)} can't be read` };
  }
  const listed = listRuns(state);
  if (!listed.exists) return { unreadable: `${runsDir(state)} can't be read` };
  const held = new Map<string, string>();
  /** The ticket a record's file names, when it parses and names one as text; else null. */
  const ticketOf = (name: string): string | null => {
    try {
      const t = (JSON.parse(readNoFollow(recordFile(runDir(state, name)))) as { ticket?: unknown } | null)?.ticket;
      return typeof t === "string" ? t : null;
    } catch {
      return null;
    }
  };
  const hold = (ticket: string | null, why: string): PublishedRecords | null => {
    if (ticket === null) return { unreadable: why };
    if (!held.has(ticket)) held.set(ticket, why);
    return null;
  };
  for (const name of listed.unreadable) {
    const all = hold(ticketOf(name), `the run record ${shownText(name, 60)} can't be read`);
    if (all) return all;
  }
  const dir = claimsDir(runnerDir);
  const runs: { record: RunRecord; token: "file" | "none" | "odd" }[] = [];
  for (const name of listed.runs) {
    let r: RunRecord;
    try {
      r = readRecord(runDir(state, name));
    } catch {
      const all = hold(ticketOf(name), `the run record ${shownText(name, 60)} can't be read`);
      if (all) return all;
      continue;
    }
    const ticket = typeof r.ticket === "string" ? r.ticket : null;
    const odd = (): PublishedRecords | null => hold(ticket, `the run record ${shownText(name, 60)} isn't one the runner writes`);
    // `head` absent is a record from before cut 3b-2a, which record.ts reads as null. `ci`, absent or step 0's object, and
    // each owed step, an object of a kind, are read below (review pass 2).
    const ci = (r as { ci?: unknown }).ci;
    const ciOdd = ci !== undefined && (ci === null || typeof ci !== "object" || typeof (ci as { head?: unknown }).head !== "string" || !Array.isArray((ci as { failed?: unknown }).failed));
    const owedOdd = Array.isArray(r.owed) && !r.owed.every((o: unknown) => o !== null && typeof o === "object" && typeof (o as { kind?: unknown }).kind === "string");
    if (ciOdd || owedOdd || ticket === null || typeof r.branch !== "string" || !Array.isArray(r.owed) || (r.pr !== null && typeof r.pr !== "number") || (r.claimId !== null && typeof r.claimId !== "string") || (r.outcome !== null && typeof r.outcome !== "string") || (r.head !== undefined && r.head !== null && typeof r.head !== "string")) {
      const all = odd();
      if (all) return all;
      continue;
    }
    if (!isPublished(r)) continue;
    // The token's path as claims.ts reads it: a file, nothing, or something else there (review pass 8).
    runs.push({ record: r, token: r.claimId === null ? "none" : tokenState(dir, r.claimId) });
  }
  return { runs, held };
}

// ── Feedback, from GitHub's GraphQL API ──────────────────────────────────────────────────────────────────────────

export const GRAPHQL_URL = "https://api.github.com/graphql";
/** How many of each kind one read takes: a PR's comments, its reviews, and each review's line comments. More is `complete: false`. */
export const FEEDBACK_PAGE = 100;
/** How many of a PR's latest closes and reopens one read takes (SMD-5327 PR 2c-3b). */
export const TIMELINE_EVENTS = 20;

/**
 * One PR's feedback: its number, state, opening, head and author; its comments, and its reviews, each with its line
 * comments. `lastEditedAt` is on all three kinds (confirmed by introspection, 2026-12-15); REST gives a review none.
 * Whether a comment is hidden (`isMinimized`), and which line comments sit in a resolved thread (`reviewThreads`, by
 * their ids): both are withdrawn (review pass 1). It asks each kind's `bodyHTML` too, the HTML GitHub renders from its
 * body, from which feedback-html.ts builds what a round's model reads (SMD-5327 PR 2b-2, in place of PR 2b's
 * `bodyText`): `bodyHTML` is on the Comment interface, which IssueComment, PullRequestReview and
 * PullRequestReviewComment all implement. Since SMD-5327 PR 2c-3b it asks the PR's latest closes and reopens
 * (`timelineItems`, the last TIMELINE_EVENTS of those two kinds), which a round's read before its push and the rework
 * rule read against agent-rework's add: the latest are enough, since any made after the add are among them unless
 * every one taken is too.
 */
export const FEEDBACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state createdAt headRefName headRefOid
      author { __typename login }
      timelineItems(itemTypes: [CLOSED_EVENT, REOPENED_EVENT], last: ${TIMELINE_EVENTS}) { nodes { __typename ... on ClosedEvent { createdAt actor { __typename login } } ... on ReopenedEvent { createdAt actor { __typename login } } } }
      comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { author { __typename login } createdAt lastEditedAt isMinimized body bodyHTML } }
      reviewThreads(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { isResolved comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { id } } } }
      reviews(first: ${FEEDBACK_PAGE}) {
        pageInfo { hasNextPage }
        nodes {
          author { __typename login } state submittedAt lastEditedAt isMinimized body bodyHTML
          comments(first: ${FEEDBACK_PAGE}) { pageInfo { hasNextPage } nodes { id author { __typename login } lastEditedAt isMinimized body bodyHTML path line } }
        }
      }
    }
  }
}`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
/**
 * A node's `bodyHTML` (SMD-5327 PR 2b-2): the HTML, or null when GitHub gave none (absent or null), which brief.ts
 * `feedbackProblem` refuses for an item whose body isn't empty, never falling back to the body; any other shape is unread.
 */
const htmlOk = (v: unknown): boolean => v === undefined || v === null || typeof v === "string";
const htmlOf = (v: unknown): string | null => (typeof v === "string" ? v : null);
/**
 * An author's login as REST names it: a Bot's with `[bot]` (GraphQL drops it), so a user whose login is the App's slug
 * is never taken for the App (review pass 8); a deleted account (GitHub's ghost, an author of null) answers "", which
 * matches no login. An author of another shape answers null, and the answer is unread.
 */
const loginOf = (v: unknown): string | null => {
  if (v === null) return "";
  if (!isObj(v) || !str(v.login) || !str(v.__typename)) return null;
  return v.__typename === "Bot" ? `${v.login}[bot]` : v.login;
};
/** A connection's nodes, and whether GitHub has more than it gave; null when it isn't one. */
const connection = (v: unknown): { nodes: unknown[]; more: boolean } | null => {
  if (!isObj(v) || !isObj(v.pageInfo) || typeof v.pageInfo.hasNextPage !== "boolean" || !Array.isArray(v.nodes)) return null;
  return { nodes: v.nodes, more: v.pageInfo.hasNextPage };
};

/**
 * FEEDBACK_QUERY's answer as rework.ts reads it, or why it can't be. A comment counts from its creation; a review from
 * its submission (null while pending); a line comment carries its review's state and submission, so a dismissed or
 * pending review takes its line comments with it. A comment the maintainer hid (`isMinimized`), and a line comment in a
 * resolved thread, are withdrawn (review pass 1); so is a hidden review's body, marked `hidden`, with its line comments
 * (review passes 3, 4). Any kind, or any thread, past what one read takes makes the PR `complete: false`, but for a
 * hidden review's line comments, which are none of the feedback (review pass 8). The PR's closes and reopens are its
 * `events`, oldest first, each with its time and its actor's login (`loginOf`), any other node unread (SMD-5327 PR
 * 2c-3b). An answer of any other shape is unread, and nothing of it is quoted.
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
  if (author === null || !comments || !reviews || !threads || !isObj(p.timelineItems) || !Array.isArray(p.timelineItems.nodes)) return odd;
  const events: PrEvent[] = [];
  for (const e of p.timelineItems.nodes) {
    const actor = isObj(e) ? loginOf(e.actor) : null;
    if (!isObj(e) || actor === null || !str(e.createdAt) || (e.__typename !== "ClosedEvent" && e.__typename !== "ReopenedEvent")) return odd;
    events.push({ kind: e.__typename === "ClosedEvent" ? "closed" : "reopened", at: e.createdAt, actor });
  }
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
    if (!isObj(c) || who === null || !str(c.createdAt) || !strOrNull(c.lastEditedAt) || typeof c.isMinimized !== "boolean" || !str(c.body) || !htmlOk(c.bodyHTML)) return odd;
    if (c.isMinimized) continue;
    items.push({ kind: "comment", author: who, at: c.createdAt, editedAt: c.lastEditedAt, body: c.body, html: htmlOf(c.bodyHTML), reviewState: null });
  }
  for (const r of reviews.nodes) {
    const who = isObj(r) ? loginOf(r.author) : null;
    const lines = isObj(r) ? connection(r.comments) : null;
    if (!isObj(r) || who === null || !lines || !str(r.state) || !strOrNull(r.submittedAt) || !strOrNull(r.lastEditedAt) || typeof r.isMinimized !== "boolean" || !str(r.body) || !htmlOk(r.bodyHTML)) return odd;
    // A review the maintainer hid is no feedback, and its line comments go with it, as a dismissed one's do (review pass
    // 3). Its verdict still counts, as step 0's REST read, which has no hidden flag, counts it: it is kept, marked
    // `hidden`, for rework.ts feedbackFor's latest-verdict check alone (review pass 4).
    const hidden = r.isMinimized;
    items.push({ kind: "review", author: who, at: r.submittedAt, editedAt: r.lastEditedAt, body: r.body, html: htmlOf(r.bodyHTML), reviewState: r.state, ...(hidden ? { hidden: true } : {}) });
    // A hidden review's line comments are none of the feedback, so more of them than the read takes holds nothing (review
    // pass 8).
    if (!hidden) more ||= lines.more;
    for (const l of lines.nodes) {
      const by = isObj(l) ? loginOf(l.author) : null;
      if (!isObj(l) || by === null || !str(l.id) || !strOrNull(l.lastEditedAt) || typeof l.isMinimized !== "boolean" || !str(l.body) || !htmlOk(l.bodyHTML) || !str(l.path) || !(l.line === null || typeof l.line === "number")) return odd;
      if (hidden || l.isMinimized || resolved.has(l.id)) continue;
      // Timed by its review's submission, and withdrawn with it (rework.ts FeedbackItem).
      items.push({ kind: "line", author: by, at: r.submittedAt, editedAt: l.lastEditedAt, body: l.body, html: htmlOf(l.bodyHTML), reviewState: r.state, path: l.path, line: l.line });
    }
  }
  return { number: p.number, author, head: p.headRefName, headSha: p.headRefOid, open: p.state === "OPEN", state: p.state, createdAt: p.createdAt, items, events, complete: !more };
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

// ── The rules, and the whole read ──────────────────────────────────────────────────────────────────────────────

/** The rework rule's rules from the config and the labels: the App's login is its `<slug>[bot]`, as REST and the feedback read name it. */
export function reworkRulesOf(cfg: Config, labels: { reworkLabelId: string; readyLabelId: string; handedBackLabelId: string }, runnerHolder: string | null): ReworkRules {
  return {
    ...labels,
    maintainerId: cfg.maintainerLinearId,
    maintainerLogin: cfg.maintainerGithubLogin,
    botLogins: cfg.githubAppSlug ? [botLogin(cfg.githubAppSlug)] : [],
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
export type ReworkDeps = { gql: Gql; fetch: Fetch; keys: { brain: string | null; github: string | null }; state: string; runnerDir: string };

/** What the dry run says of rework: the tickets the rework board holds, a note when none could be read, the ticket taken, and the verdicts. */
export type ReworkRead = { tickets: number; note: string | null; taken: string | null; verdicts: ReworkVerdict[] };

/** The selection's own reads, reused: its labels, work facts, the candidates whose claims it read, and why claims couldn't be. */
export type SelectionReads = { readyLabelId: string; handedBackLabelId: string; initiativeId: string; work: Facts; candidates: string[]; claimsNote: string | null };

/**
 * The rework verdicts, after the selection. The rework board; the records; then, only for the rework tickets that pass
 * the checks before any read, the claims the selection didn't read, their branches' PRs, and the open PRs when the
 * selection read none. Then the rule, asking GitHub's GraphQL API only for the PRs it reaches, the brain only for the
 * neighbours it reaches, and GitHub whether a PR is open only for a neighbour's published run whose live claim the
 * runner holds: the one place the rule reads it (rework.ts `runnersOwn`; review pass 1). Every other run's `prOpen`
 * stays null.
 */
export async function readRework(cfg: Config, deps: ReworkDeps, sel: SelectionReads): Promise<ReworkRead> {
  const board = await readReworkBoard(deps.gql, cfg, sel.initiativeId);
  if (board.reworkLabelId === null) return { tickets: 0, note: board.note, taken: null, verdicts: [] };
  if (!board.tickets.length) return { tickets: 0, note: null, taken: null, verdicts: [] };
  const world = await reworkWorld(cfg, deps, sel, board.reworkLabelId, board.tickets);
  const verdicts = selectRework(board.tickets, world.facts, world.rules);
  return { tickets: board.tickets.length, note: null, taken: verdicts.find((v) => v.take)?.identifier ?? null, verdicts };
}

/**
 * The facts and rules the rework rule reads for `tickets` (`readRework`'s reads, factored out for `readReworkTake`,
 * SMD-5327 PR 2d): the records; the claims, branches' PRs and open PRs of the tickets that pass the checks before any
 * read; then each PR's feedback and each ticket's neighbours the rule reaches, read as `readRework` reads them.
 */
async function reworkWorld(cfg: Config, deps: ReworkDeps, sel: SelectionReads, reworkLabelId: string, tickets: Ticket[]): Promise<{ facts: ReworkFacts; rules: ReworkRules }> {
  const records = readPublished(deps.state, deps.runnerDir);
  const byTicket = new Map<string, PublishedRun[]>();
  if (!("unreadable" in records)) {
    for (const { record, token } of records.runs) byTicket.set(record.ticket, [...(byTicket.get(record.ticket) ?? []), publishedRun(record, token, null)]);
  }
  const published = (id: string): PublishedRun[] | { unreadable: string } => {
    if ("unreadable" in records) return { unreadable: records.unreadable };
    const why = records.held.get(id);
    return why !== undefined ? { unreadable: why } : (byTicket.get(id) ?? []);
  };
  // Only a ticket that passes the checks before any read (rework.ts reworkFirstReasons) has its work read: one held by
  // its labels, its board state or its published run asks the brain and GitHub nothing (review pass 2). The
  // runner's holder doesn't enter those checks.
  const labelIds = { reworkLabelId, readyLabelId: sel.readyLabelId, handedBackLabelId: sel.handedBackLabelId };
  const firstRules = reworkRulesOf(cfg, labelIds, null);
  const ids = tickets.filter((t) => { const f = reworkFirstReasons(t, published(t.identifier), firstRules); return f.run !== null && f.reasons.length === 0; }).map((t) => t.identifier);
  // The claims of rework tickets the selection didn't read; with claims unreadable there, they are here too.
  const extra = ids.filter((id) => !sel.candidates.includes(id));
  const extraRead = sel.claimsNote !== null ? { unreadable: sel.claimsNote } : extra.length ? await readClaims(deps.fetch, cfg, deps.keys.brain, extra) : new Map<string, ClaimsRead>();
  // A candidate's claims are the selection's own read; the extra read's failure is the extra ids' alone (PR 2 review
  // pass 4).
  const claims = (id: string): ClaimsRead => (sel.candidates.includes(id) ? sel.work.claims(id) : "unreadable" in extraRead ? { unreadable: extraRead.unreadable } : (extraRead.get(id) ?? sel.work.claims(id)));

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
  };

  // The rule, first to learn which PRs' feedback it reaches (a ticket held before it reads none: rework.ts), then which
  // tickets' neighbours, then on what those reads answered.
  const askedPrs = new Set<number>();
  const notYet = "not read yet";
  selectRework(tickets, { ...base, feedback: (n) => (askedPrs.add(n), { unread: notYet }), neighbours: () => ({ notRun: notYet }) }, rules);
  const feedback = new Map<number, PrFeedback | { unread: string }>();
  for (const n of askedPrs) feedback.set(n, await readFeedback(deps.fetch, cfg, deps.keys.github, n));
  const feedbackOf = (n: number): PrFeedback | { unread: string } => feedback.get(n) ?? { unread: "not read" };
  const askedNear = new Set<string>();
  selectRework(tickets, { ...base, feedback: feedbackOf, neighbours: (id) => (askedNear.add(id), { notRun: notYet }) }, rules);
  const near: Map<string, NeighboursRead> = askedNear.size ? await readNeighbours(deps.fetch, cfg, deps.keys.brain, [...askedNear]) : new Map();
  // Whether a PR is open, only for a neighbour's published run whose live whole-ticket claim the runner holds.
  const reads = cfg.githubAppSlug ? prReads({ fetch: deps.fetch, app: { repo: cfg.repo, botLogin: botLogin(cfg.githubAppSlug) }, token: deps.keys.github }) : null;
  const runnersNear = new Set<string>();
  for (const read of near.values()) {
    if ("notRun" in read) continue;
    for (const n of read.neighbours) if (n.claims.some((c) => rules.runnerHolder !== null && c.holder === rules.runnerHolder && c.state === "live" && c.piece === null)) runnersNear.add(n.key);
  }
  for (const key of runnersNear) {
    // Only where rework.ts runnersOwn reads it: one published run of the neighbour, its token kept (review pass 5).
    const runs = published(key);
    if ("unreadable" in runs || runs.length !== 1 || !runs[0].tokenKept) continue;
    const run = runs[0];
    const got = reads ? await reads.pr(run.pr, run.branch) : null;
    run.prOpen = got && got.ok ? got.state === "open" : null;
  }
  return { facts: { ...base, feedback: feedbackOf, neighbours: (id) => near.get(id) ?? { notRun: "the neighbours were not read" } }, rules };
}

/**
 * A rework ticket taken for a round run by hand (SMD-5327 PR 2d; `live-run.ts --rework`): its row on the rework board,
 * its one published run, the PR, the feedback the round is handed and its window's start (`since`), agent-rework's last
 * add (`lastAdd`, ms), the labels it is taken with (precheck.ts `roundLabelsOf`, read from the same row, kept in memory
 * to step 8), the labels' ids, and the feedback counted by kind.
 */
export type ReworkTake = { row: Ticket; run: PublishedRun; pr: number; items: FeedbackItem[]; since: string; lastAdd: number; labels: RoundLabels; ids: RoundLabelIds; feedback: { comments: number; reviews: number; lines: number } };

/**
 * The named ticket judged for a round by the full rework rule, alone (SMD-5327 PR 2d): the rework board read, the
 * ticket's row found on it, and `readRework`'s reads (`reworkWorld`) made over that one ticket, then rework.ts
 * `reworkReasons` on it, so it is never ranked against another rework ticket (a round run by hand names its ticket).
 * The pair label is the one the row carries (agent-ready with no agent-handed-back, or step 0's relabel for a CI
 * failure), and the labels' times are read from that row (precheck.ts `roundLabelsOf`). Answers `code` 1 for a read
 * that failed (the board, the label's note, or a read of the rule's that throws), 2 for a ticket the rule holds, every
 * reason at once. Reads only, as `readRework` does.
 */
export async function readReworkTake(cfg: Config, deps: ReworkDeps, sel: SelectionReads, ticketId: string): Promise<{ ok: true; take: ReworkTake } | { ok: false; code: 1 | 2; message: string }> {
  let board: Awaited<ReturnType<typeof readReworkBoard>>;
  try {
    board = await readReworkBoard(deps.gql, cfg, sel.initiativeId);
  } catch (e) {
    return { ok: false, code: 1, message: `reading the rework board failed: ${String((e as Error)?.message ?? e)}` };
  }
  if (board.reworkLabelId === null) return { ok: false, code: 1, message: `the agent-rework label can't be read: ${board.note ?? "no such label"}` };
  const row = board.tickets.find((t) => t.identifier === ticketId);
  if (row === undefined) return { ok: false, code: 2, message: `${ticketId} is not an open ticket of the board labelled agent-rework, so no round takes it` };
  // Its reads throw where GitHub or the brain answers what can't be read (`readBranchPrs`, `readClaims`), as `dryRun`
  // catches `readRework`'s: a read that failed, code 1 (review pass 1).
  let world: Awaited<ReturnType<typeof reworkWorld>>;
  try {
    world = await reworkWorld(cfg, deps, sel, board.reworkLabelId, [row]);
  } catch (e) {
    return { ok: false, code: 1, message: `the rework reads for ${ticketId} failed: ${String((e as Error)?.message ?? e)}` };
  }
  const r = reworkReasons(row, world.facts, world.rules);
  if (r.reasons.length) return { ok: false, code: 2, message: `${ticketId} isn't taken for a round: ${r.reasons.join("; ")}` };
  if (r.run === null || r.lastAdd === null || r.since === null || r.pr === null) return { ok: false, code: 2, message: `${ticketId} isn't taken for a round: the rework rule gave no reason, and no published run, add or window` };
  const ready = row.labelIds.includes(sel.readyLabelId);
  const handed = row.labelIds.includes(sel.handedBackLabelId);
  // The rule refused both and neither (rework.ts `reworkLabelReasons`), so one is on.
  const pair = ready && !handed ? "ready" : "handed-back";
  const ids: RoundLabelIds = { reworkLabelId: board.reworkLabelId, readyLabelId: sel.readyLabelId, handedBackLabelId: sel.handedBackLabelId, maintainerId: cfg.maintainerLinearId };
  const labels = roundLabelsOf(row, pair, ids);
  if (labels === null) return { ok: false, code: 2, message: `${ticketId} isn't taken for a round: when its labels were added can't be read from its history` };
  if (labels.reworkAt !== r.lastAdd) return { ok: false, code: 2, message: `${ticketId} isn't taken for a round: agent-rework's add the labels read (${labels.reworkAt}) isn't the one the rule read (${r.lastAdd})` };
  const count = (k: FeedbackItem["kind"]): number => r.items.filter((i) => i.kind === k).length;
  return { ok: true, take: { row, run: r.run, pr: r.pr, items: r.items, since: r.since, lastAdd: r.lastAdd, labels, ids, feedback: { comments: count("comment"), reviews: count("review"), lines: count("line") } } };
}
