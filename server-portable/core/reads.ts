// The read operations (SMD-2283): what the read tools did inside their MCP
// closures, as functions of a principal and a typed input. Each returns the
// typed value or a typed refusal (core/refusal.ts) and throws a fault; none
// knows MCP or writes a sentence — the MCP registration renders the value in
// the words it always has, and the REST core (SMD-2284) answers it as JSON.

import { thoughtTitle, thoughtUrl } from "../thoughts.ts";
import { mayLeaveBox, type EgressSubject } from "../egress.ts";
import { providerDown, shownBase } from "../embed.ts";
import { heardFrom } from "../provider-health.ts";
import { fromItemTerm, type FromItem, ListCursorRefused, RELATIONS_FETCHED, storeKind, UUID_RE, type AuditChange, type EffectivePriority, type PriorityTerm, type PriorityWeights, type ListPosition, type ListSort, type LoggedSearchPage, type SupersessionProposal, type ThoughtHybridMatch, type ThoughtIdPage, type ThoughtKeywordMatch, type ThoughtListItem, type ThoughtStats, type ThoughtStore, type ThoughtWindow, type ItemMarks, type OverrideMark, type UnreviewedMark, type WorkerStatusRow } from "../store.ts";
import { keysInOrder, MOVED_READ, movedAmong, typesOf, type Moved, type MovedHit, type MovedType } from "../stated-status.ts";
import { readJob, startJob, type JobHandle, type PublicJob, type StartJobOptions } from "../jobs.ts";
import { brainInfo as readBrain, taskStates, type BrainInfo, type ReadOptions, type ServerFacts, type TaskStatusResult } from "../brain-info.ts";
import { BRAIN_VERSION, LATEST_MIGRATION, RELEASE_RANGE } from "../version.ts";
import { BRAIN_INFO_TOOL_DEADLINE_MS, HEALTH_DEADLINE_MS } from "../deadlines.ts";
import { canRead, type Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { embeddingProviderError, providerLogWords } from "./provider-refusal.ts";
import { FilterError, parseFilter, trustAtOrAbove, withActorFilter, type Trust } from "./filter.ts";
import { ok, refuse, type Outcome, type Refusal } from "./refusal.ts";
import { unattributedAs } from "./caller.ts";
import { listCursor, parseListCursor, parsePartsCursor, parseProposalCursor, partsCursor, proposalCursor, samePartSelection, sameSelection, type PartSelection, type ProposalSelection } from "./list-cursor.ts";
import type { SettledPart } from "../part-listing.ts";
import { parseSince } from "./since.ts";
import { fetchedThreads, type FetchedThread } from "./threads.ts";
import { relationsLabel, relationsOf, relationsResult } from "./relations.ts";
import { settledLabel, settledOnFetch, settledOnPage, settledResult } from "./settled.ts";
import { versionLabel, versionsOf } from "./versions.ts";
import { splitByWindow, validInstant, windowLabel, windowsFor, windowsOf, windowResult, type ValidAtRead } from "./windows.ts";
import { eligibilityAmong, keepEligible, type LeftOut } from "./eligible-read.ts";
import { SCAN_DEFAULT, SCAN_MAX, type Input } from "./schemas.ts";
import { weightsRefused } from "./weights.ts";
import { itemKey, marksOn, type Markable, type MarkItem } from "./marks.ts";
import { faultCode, readFailedLine } from "../sqlstate.ts";
import { priorityWindow } from "./search-window.ts";

// ── The one search operation ─────────────────────────────────────────────────

/**
 * A query the embedding provider did not answer for (SMD-2891): what
 * providerDown read — its marker word and its words, never the text — the
 * endpoint the call went to, which the reply names, and what was matched
 * without a vector: the query's literals (the hybrid's exact-literal arm);
 * then, those matching nothing, the whole query as one text, as
 * search_thoughts_keyword matches it (review pass 4, the maintainer's call;
 * pass 5: whether or not the query held a literal); or nothing — no literal,
 * and a query too short or only common words to match as text.
 */
export type QueryVectorFailed = { reason: string; detail: string; base: string; matched: "literals" | "text" | "none" };

/**
 * The question the hybrid arm asks before embedding a query (SMD-1903): the
 * subject the embedding will be judged and sent under, and the refusal when it
 * may not leave.
 */
function gateQuery(ctx: Ctx, query: string, principal: Principal): { subject: EgressSubject; refusal?: Refusal } {
  const cfg = ctx.embedConfig();
  const subject: EgressSubject = { kind: "query", actor: principal.name, content: query };
  const gate = mayLeaveBox(subject, cfg.embeddings, cfg.egress);
  return gate.allowed ? { subject } : { subject, refusal: { code: "REFUSED_EGRESS", retryable: false, rule: gate.rule, reason: gate.reason, actor: principal.name } };
}

// The one search operation the three search tools share (SMD-1490). It owns
// the policy that was copy-pasted across the handlers — and dropped the filter
// in three places, and never logged keyword at all: the egress gate before a
// query leaves for its embedding (hybrid only — a keyword search embeds
// nothing, so nothing leaves the box), the arm dispatch, and the query-log
// write with the filter, the arm and the tier on it. Each tool is a thin
// operation over it; the rows come back typed per arm, so search_thoughts still
// gets its needle facts and keyword its occurrence counts.
type Refused = { refusal: Refusal; rows?: undefined; embedding?: undefined };
interface RunSearch {
  // The hybrid arm hands back the query embedding it computed, so a caller
  // (search_thoughts's zero-result probe) reuses it without a second gate or
  // provider call.
  // An embedding of null is a query the provider did not answer for, and
  // vectorFailed says why (SMD-2891).
  (ctx: Ctx, principal: Principal, opts: { tool: string; arm: "hybrid"; query: string; limit: number; threshold: number; recencyWeight: number; filter: Record<string, unknown>; preferCurrent?: boolean; minTrust?: Trust; unlogged?: boolean; signal?: AbortSignal }):
    Promise<Refused | { refusal?: undefined; rows: ThoughtHybridMatch[]; embedding: number[] | null; vectorFailed?: QueryVectorFailed; facts?: QueryFacts }>;
  (ctx: Ctx, principal: Principal, opts: { tool: string; arm: "keyword"; query: string; limit: number; offset: number; filter: Record<string, unknown>; minTrust?: Trust }):
    Promise<{ refusal?: undefined; rows: ThoughtKeywordMatch[] }>;
}
export const runSearch: RunSearch = (async (ctx: Ctx, principal: Principal, opts: {
  tool: string; arm: "hybrid" | "keyword"; query: string; limit: number;
  threshold?: number; recencyWeight?: number; offset?: number; filter: Record<string, unknown>; preferCurrent?: boolean; minTrust?: Trust; unlogged?: boolean; signal?: AbortSignal;
}): Promise<{ refusal?: Refusal; rows: (ThoughtHybridMatch | ThoughtKeywordMatch)[]; embedding?: number[] | null; vectorFailed?: QueryVectorFailed; facts?: QueryFacts }> => {
  // min_trust (SMD-1724) is no column of query_log, so a search with it is not
  // logged: a replay (db/tier.ts) would run it without the floor and report
  // the rows it kept out as a difference (the maintainer's call; the column is
  // SMD-2479). Every logged row replays as it ran. A priority-ranked search
  // (SMD-3668: priority_weight, min_priority) is not logged for the same
  // reason, and the window it reads is no row's limit either (`unlogged`).
  const logged = opts.minTrust === undefined && opts.unlogged !== true;
  if (opts.arm === "keyword") {
    const rows = await (await ctx.store()).keywordThoughts({ query: opts.query, limit: opts.limit, offset: opts.offset ?? 0, filter: opts.filter, minTrust: opts.minTrust });
    // A keyword search takes no threshold or recency weight; log them as the
    // compat `search` does its fixed zeros, so the column is a number not a NULL.
    if (logged) await ctx.logSearch(principal, opts.tool, { query: opts.query, limit: opts.limit, threshold: 0, recencyWeight: 0, filter: opts.filter, arm: "keyword" }, rows);
    return { rows };
  }
  // The query text leaves for its embedding as a thought's does (SMD-1903).
  const q = gateQuery(ctx, opts.query, principal);
  if (q.refusal) return { refusal: q.refusal, rows: [] };
  // A provider that did not answer (refused, timed out, 5xx — providerDown)
  // leaves the search what needs no model (answerWithoutVector, SMD-2891).
  // Any other failure — a 4xx, a width mismatch — still fails the search, so
  // a misconfigured brain says so, as a capture does (SMD-2888).
  let embedding: number[];
  const embedStarted = performance.now();
  try {
    embedding = await ctx.embedder.getEmbedding(opts.query, q.subject, "query", opts.signal);
  } catch (e) {
    // The caller's own stop (plan_context's deadline, SMD-2684): answered as a provider that did not answer in time,
    // by exact matches alone, and not said of the provider's health — the provider was not what stopped.
    const stopped = opts.signal?.aborted === true;
    const down = stopped ? { reason: "deadline", detail: "the read's deadline came before the provider answered" } : providerDown(e);
    if (!down) {
      heardFrom(ctx.providerHealth, embedStarted, e);
      // The provider's other answers — a credential refused, a model not there, a redirect, a 2xx that is not JSON or
      // holds no embedding — refuse the search, coded and final, and the provider's words go to the log (SMD-2892);
      // anything else is still a fault.
      const at = ctx.embedConfig().embeddings;
      const refused = embeddingProviderError(e, at, canRead(principal));
      if (!refused) throw e;
      console.error(`${opts.tool}: the embedding provider at ${shownBase(at)} refused the query's embedding: ${providerLogWords(e, at)}`);
      return { refusal: refused, rows: [] };
    }
    // As a row prints an endpoint: userinfo masked (SMD-2885).
    const base = shownBase(ctx.embedConfig().embeddings);
    console.error(stopped ? `${opts.tool}: the embedding provider at ${base} did not answer before the caller's deadline; answered by exact matches alone`
      : `${opts.tool}: the embedding provider at ${base} was unavailable: ${down.detail}; answered by exact matches alone`);
    // The provider's state, as every embedding call tells it (SMD-2890) — not when the caller stopped the call.
    if (!stopped) heardFrom(ctx.providerHealth, embedStarted, e);
    const a = await answerWithoutVector(await ctx.store(), opts, { ...down, base });
    // Logged as arm `literal` (106): no arm a replay could take, since a
    // replay's provider answers; db/brain-compare.ts leaves it out of a plan.
    if (logged) await ctx.logSearch(principal, opts.tool, { query: opts.query, limit: opts.limit, threshold: opts.threshold ?? 0, recencyWeight: opts.recencyWeight ?? 0, filter: opts.filter, arm: "literal" }, a.rows);
    return { rows: a.rows, embedding: null, vectorFailed: a.vectorFailed, ...(a.facts ? { facts: a.facts } : {}) };
  }
  // Answered: the provider's state says so (SMD-2890).
  heardFrom(ctx.providerHealth, embedStarted);
  // prefer_current (059, SMD-2255) is the same arm through another function,
  // logged as arm `current` so a replay takes the same one.
  const preferCurrent = opts.preferCurrent === true;
  const rows = await (await ctx.store()).hybridThoughts({
    query: opts.query, embedding, threshold: opts.threshold ?? 0, limit: opts.limit,
    filter: opts.filter, recencyWeight: opts.recencyWeight ?? 0, preferCurrent, minTrust: opts.minTrust,
  });
  if (logged) await ctx.logSearch(principal, opts.tool, { query: opts.query, limit: opts.limit, threshold: opts.threshold ?? 0, recencyWeight: opts.recencyWeight ?? 0, filter: opts.filter, arm: preferCurrent ? "current" : "hybrid" }, rows);
  return { rows, embedding };
}) as RunSearch;

/**
 * A search with no query vector (SMD-2891). First the hybrid function with
 * none — its exact-literal arm, filter, floor and prefer_current as ever.
 * Then, that matching nothing, the query as one text (trimmed; 3 to 64
 * characters and a word the English parser keeps — 017's rule for a span)
 * through the bounded textThoughts, its order newest first, prefer_current
 * ranking none of it. Otherwise nothing could be matched.
 *
 * With nothing found, why, first fact first: a literal some thought outside
 * a filtered search's scope holds (the hybrid's unfiltered probe); the text
 * held only outside the scope; each literal absent or too common — which is
 * all a literal can be once no unfiltered search matched it, so
 * literalFacts reads rarity alone; the text held by none.
 */
async function answerWithoutVector(
  store: ThoughtStore,
  opts: { query: string; limit: number; threshold?: number; recencyWeight?: number; filter: Record<string, unknown>; preferCurrent?: boolean; minTrust?: Trust },
  failed: { reason: string; detail: string; base: string },
): Promise<{ rows: ThoughtHybridMatch[]; vectorFailed: QueryVectorFailed; facts?: QueryFacts }> {
  // One text for every statement: the query without the whitespace at its
  // ends, which no reader sees — JS trims a no-break space or a BOM that
  // 017's tokeniser keeps, and a literal arm on the untrimmed query read
  // " XY_2" while literalFacts read "XY_2" (review pass 11). NEL (U+0085)
  // too, which Unicode calls whitespace and neither JS's \s nor 017's strips;
  // and a lone surrogate made the U+FFFD Postgres receives, so a reply shows
  // the text it searched (review pass 12).
  const text = opts.query
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    .replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");
  const rows = await store.hybridThoughts({
    query: text, embedding: null, threshold: opts.threshold ?? 0, limit: opts.limit,
    filter: opts.filter, recencyWeight: opts.recencyWeight ?? 0, preferCurrent: opts.preferCurrent === true, minTrust: opts.minTrust,
  });
  if (rows.length > 0) return { rows, vectorFailed: { ...failed, matched: "literals" } };
  const { literals, textable } = await store.literalFacts(text);
  const vectorFailed: QueryVectorFailed = { ...failed, matched: textable ? "text" : literals.length > 0 ? "literals" : "none" };
  if (textable) {
    // A literal too common to match exactly is why the text was asked; its rows say so.
    const common = literals.filter((l) => l.common).map((l) => l.needle);
    const kw = await store.textThoughts({ query: text, limit: opts.limit, filter: opts.filter, minTrust: opts.minTrust });
    if (kw.length > 0) return { rows: kw.map((k) => textRow(k, text, common)), vectorFailed };
  }
  const scoped = Object.keys(opts.filter).length > 0 || opts.minTrust !== undefined;
  // The probe finds a row only for a literal neither absent nor too common, so it runs only when literalFacts leaves one possible.
  const probe = scoped && literals.some((l) => !l.common) ? (await store.hybridThoughts({ query: text, embedding: null, threshold: -1, limit: 1, filter: {} }))[0] : undefined;
  if (probe) return { rows: [], vectorFailed, facts: { ...factsOf(probe)!, literalOnly: null } };
  const outside = textable && scoped ? ((await store.textThoughts({ query: text, limit: 1, filter: {} }))[0]?.totalCount ?? 0) : 0;
  const facts: QueryFacts = outside > 0 ? { needles: [text], needleCounts: [outside], commonNeedles: [], literalOnly: null }
    : literals.length > 0 ? factsFromLiterals(literals)
    : { needles: textable ? [text] : [], needleCounts: textable ? [0] : [], commonNeedles: [], literalOnly: null };
  return { rows: [], vectorFailed, facts };
}

/** A keyword row as a hybrid one, the whole query its one literal (SMD-2891): no similarity, no score; the count the keyword arm's own, and the query's too-common literals beside it. */
function textRow(k: ThoughtKeywordMatch, query: string, common: string[]): ThoughtHybridMatch {
  return { id: k.id, content: k.content, metadata: k.metadata, created_at: k.created_at, similarity: null, matchedNeedles: [query], needles: [query], needleCounts: [k.totalCount], commonNeedles: common, literalOnly: false, score: 0, fused: 0, demoted: [] };
}

/** The filter a search tool was given, folded and bounded — or the refusal of it. */
function searchFilter(input: { filter?: unknown; said_by?: string; actor?: string }): { filter: Record<string, unknown> } | { refusal: Refusal } {
  try {
    return { filter: withActorFilter(parseFilter(input.filter), input.said_by, input.actor) };
  } catch (e) {
    if (e instanceof FilterError) return { refusal: { code: "REFUSED_FILTER", retryable: false, message: e.message } };
    throw e;
  }
}

// ── search and fetch: ChatGPT's shapes ───────────────────────────────────────

// ChatGPT compatibility: restricted connector surfaces, company knowledge, and deep
// research look for exact read-only `search` and `fetch` tool shapes.
//
// Hybrid (migration 017, SMD-958), not vector-only: this tool cannot grow a
// `mode` parameter without breaking the shape ChatGPT matches on, so it is the
// one surface that could never reach search_thoughts_keyword. For an
// identifier it got what 012 measured — the containing thought outside the
// top ten 37 times in 60. The fused function returns exactly what
// match_thoughts returned for any query without an identifier in it.
//
// Nor can it grow `recency_weight` (migration 020, SMD-945), so it sends a
// fixed one — 0, by measurement: on the 486-issue corpus a weight lowered
// MRR at every setting tried (0.899 → 0.894 at 0.1 over 365 days, 0.811 at
// 0.2 over 90; evals/eval-recency.ts), and this surface has no caller who
// can turn it off. An operator whose brain is a working log rather than a
// reference can ask search_thoughts for a weight; this tool stays where
// every result is the one the query names.
//
// Nor can it grow `prefer_current` (migration 059, SMD-2255), so it never
// demotes: on the topical task the demotion only costs (eval-supersession.ts:
// TOPICAL -0.127, a note under a Done ticket -0.292 and -0.524 once the
// window fills, a settled ticket looked up by its key -0.750 to -1.000), and
// this surface has no caller who can ask for it.
//
// It does carry the stated-status label (SMD-2540), as search_thoughts does:
// a label moves no rank, and the maintainer's call is the title AND a field —
// the title because it is what every ChatGPT surface hands the model, the
// field for a reader that reads the shape (render.ts).
const SEARCH_COMPAT_RECENCY_WEIGHT = 0;
const SEARCH_COMPAT_PREFER_CURRENT = false;

/**
 * ChatGPT's search shape, with each result's trust (SMD-1724) and, where a
 * ticket it names moved, its moved tickets (SMD-2540) beside it — render.ts
 * marks the title with both and sends the shape, `moved` only where one moved. Likewise the newest thought that
 * supersedes a result, and its valid window where that says something (SMD-5728).
 * Absent, not empty, elsewhere: an MCP server older than this REST core passes
 * an unknown field through, and then only the results it is about carry it.
 */
export type SearchResult = {
  results: ({ id: string; title: string; url: string; trust: unknown; moved?: MovedType[]; movedNotRead?: number; supersededBy?: string } & ReturnType<typeof windowResult> & ReturnType<typeof claimedResult> & ReturnType<typeof priorityResult>)[];
  /** Present only when the provider did not answer for the query, and the results are its exact matches alone (SMD-2891); with none, the search is refused EMBEDDING_PROVIDER_UNAVAILABLE. */
  vectorFailed?: QueryVectorFailed;
};

export async function search(ctx: Ctx, principal: Principal, { query }: Input<"search">): Promise<Outcome<SearchResult>> {
  // The one search op, hybrid arm (SMD-1490); this surface is fixed, so it
  // pins every knob and exposes none — no filter (filter: {}), no caller
  // threshold (0, not 0.5, SMD-1300: admission is relative to the top match
  // since 027, so a low absolute floor lets it govern), and the fixed
  // recency weight above. runSearch gates the query (SMD-1903) and logs.
  const r = await runSearch(ctx, principal, { tool: "search", arm: "hybrid", query, limit: 10, threshold: 0, recencyWeight: SEARCH_COMPAT_RECENCY_WEIGHT, preferCurrent: SEARCH_COMPAT_PREFER_CURRENT, filter: {} });
  if (r.refusal) return refuse(r.refusal);
  // Nothing answered without a vector: refused, as the outage was before
  // (review pass 4, the maintainer's call) — an empty list reads as "nothing
  // stored" on a surface that shows results alone — saying what was matched
  // and of each literal whether it is absent or too common (review pass 2).
  if (r.vectorFailed && r.rows.length === 0) {
    const f = r.facts ?? { needles: [], needleCounts: [], commonNeedles: [], literalOnly: null };
    return refuse({ code: "EMBEDDING_PROVIDER_UNAVAILABLE", retryable: true, reason: r.vectorFailed.reason, detail: r.vectorFailed.detail, base: r.vectorFailed.base, matched: r.vectorFailed.matched,
      needles: f.needles.filter((_, i) => f.needleCounts[i] === 0), commonNeedles: f.commonNeedles });
  }
  const store = await ctx.store();
  // No relations here (review pass 1, the maintainer's call): ChatGPT's search shape is a list to fetch from, and fetch
  // carries them.
  const [moved, claimed, priority, superseded, windows] = await Promise.all([movedOf(store, r.rows, null), claimedOf(store, principal, r.rows), priorityOf(store, r.rows),
    newestSuperseders(store, r.rows.map((t) => t.id)), windowsOf(store, r.rows)]);
  return ok({
    results: r.rows.map((t) => ({
      id: t.id,
      title: thoughtTitle(t.content, t.created_at),
      url: thoughtUrl(ctx.citationBase(), t.id),
      trust: t.metadata?.trust,
      ...resultLabel(moved[t.id]),
      ...supersededResult(superseded, t.id),
      ...windowResult(windows, t.id),
      ...claimedResult(claimed, t.id),
      ...priorityResult(priority, t.id),
    })),
    ...(r.vectorFailed ? { vectorFailed: r.vectorFailed } : {}),
  });
}

/**
 * fetch's thought: ChatGPT's compat shape, its claims where a ticket it names is claimed, and `threads` where it stands
 * in a work thread (SMD-3306 PR 7a-2a) — the thought it continues and the one continuing it in each, null when they
 * could not be read — and `settled` where an accepted settled part stands on it (SMD-4446 PR 3c): each statement of
 * its text a later record settled, the words that show it and the thought they are from, null when not read; and its
 * `version`, the version it was read at (SMD-3900 PR 2), null when not given; and its valid `window` (SMD-2011 PR 2a),
 * null when not read; and `supersededBy`, the newest thought that supersedes it (025), where one does (SMD-5664).
 */
export type FetchedThought = { id: string; title: string; text: string; url: string; metadata: Record<string, unknown>; supersededBy?: string; threads?: FetchedThread[] | null } & ReturnType<typeof versionLabel> & ReturnType<typeof windowLabel> & ReturnType<typeof claimedResult> & ReturnType<typeof relationsResult> & ReturnType<typeof priorityResult> & ReturnType<typeof settledResult>;

/**
 * The newest thought that supersedes each of a read's thoughts, for fetch, search and keyword search (SMD-5664). The store
 * answers none on any error today (SMD-4639); one that throws is said in the log and answers none too, so a label's
 * failed read is never the read's.
 */
async function newestSuperseders(store: Pick<ThoughtStore, "supersededAmong">, ids: string[]): Promise<Record<string, string>> {
  try {
    return await store.supersededAmong(ids);
  } catch (e) {
    console.error(`${readFailedLine("superseded: the superseding read failed", e)}; fetch, search and keyword search carry no superseder`);
    return {};
  }
}
/** The compat pair's `supersededBy` (search, fetch): only where a newer thought supersedes it; every other result keeps ChatGPT's shape. */
const supersededResult = (all: Record<string, string>, id: string): { supersededBy?: string } => (all[id] ? { supersededBy: all[id] } : {});

export async function fetchThought(ctx: Ctx, principal: Principal, { id }: Input<"fetch">): Promise<Outcome<FetchedThought>> {
  const store = await ctx.store();
  const thought = await store.getThought(id);
  if (!thought) return refuse({ code: "NOT_FOUND", retryable: false, id });
  // Click-through relevance (034): the caller opened this id after a
  // search. Only on a hit — a fetch of a missing id labels nothing.
  const [, claimed, threads, related, priority, settled, versions, windows, superseded] = await Promise.all([ctx.logActions(principal, [{ tool: "fetch", targetId: id }]), claimedOf(store, principal, [thought]), fetchedThreads(store, thought.id), relationsOf(store, [thought], RELATIONS_FETCHED, true), priorityOf(store, [thought]), settledOnFetch(store, thought), versionsOf(store, [thought]), windowsOf(store, [thought]), newestSuperseders(store, [thought.id])]);
  return ok({
    id: thought.id,
    title: thoughtTitle(thought.content, thought.created_at),
    text: thought.content,
    url: thoughtUrl(ctx.citationBase(), thought.id),
    metadata: {
      ...thought.metadata,
      created_at: thought.created_at,
      updated_at: thought.updated_at,
    },
    // SMD-3900 PR 2: the version it was read at, for revalidate; null where it was not read. Always given, so a client
    // holding versions finds the field on every fetch.
    ...versionLabel(versions, thought.id),
    // SMD-2011 PR 2a: its valid window, always given (null where not read), as the version is.
    ...windowLabel(windows, thought.id),
    // SMD-5664: the newest thought that supersedes it, only where one does, so a current thought keeps its shape. A failed
    // read gives none, as on every read that carries the label (SMD-4639).
    ...supersededResult(superseded, thought.id),
    ...claimedResult(claimed, thought.id),
    // SMD-2726: its judged relations, only where it has some, as `claimed` rides.
    ...relationsResult(related, thought.id),
    ...priorityResult(priority, thought.id),
    // SMD-4446 PR 3c: the accepted parts standing on it, only where it holds one, as `relations` rides.
    ...settledResult(settled, thought.id),
    // Only where it stands in a thread, or the read failed: a thought in none adds nothing to ChatGPT's shape.
    ...(threads === null || threads.length > 0 ? { threads } : {}),
  });
}

// ── search_thoughts and search_thoughts_keyword ──────────────────────────────

/**
 * What the query was taken to mean — every hybrid row carries the same four.
 * literalOnly is null for a search answered without a vector (SMD-2891): a
 * text match, or facts read by answerWithoutVector.
 */
export type QueryFacts = Pick<ThoughtHybridMatch, "needles" | "needleCounts" | "commonNeedles"> & { literalOnly: boolean | null };
/**
 * A hybrid hit, with the newer thought that supersedes it (025), if any, and
 * the tickets it names that moved since it was written (095, SMD-2540):
 * `moved` null when they were not checked (superseded, a ticket row or a note
 * under one, no written time, a brain before 095), empty when checked and none
 * moved or it names none; `movedNotRead` the keys past the first 50, not checked.
 * And `settled`, the accepted settled parts standing on it as a page marks them
 * (SMD-4446 PR 3c-2), null when not read.
 */
export type SearchHit = Pick<ThoughtHybridMatch, "id" | "content" | "metadata" | "created_at" | "similarity" | "matchedNeedles" | "score" | "fused" | "demoted"> & { supersededBy: string | null; moved: Moved[] | null; movedNotRead: number } & ReturnType<typeof claimedLabel> & ReturnType<typeof relationsLabel> & ReturnType<typeof priorityLabel> & ReturnType<typeof settledLabel>;
/** A search_thoughts hit: a labelled hit with the version it was read at (SMD-3900 PR 2), which plan_context's hits do not carry. */
export type SearchThoughtsHit = SearchHit & ReturnType<typeof versionLabel> & ReturnType<typeof windowLabel> & { notValidAt?: boolean };
export type SearchThoughtsResult = {
  query: string;
  preferCurrent: boolean;
  hits: SearchThoughtsHit[];
  /**
   * The query's facts: from the first hit, or — when nothing was returned —
   * from a one-row probe with no threshold, unfiltered, so the facts are the
   * query's and not the filtered scope's; null when the brain had no row to
   * report them on. Without a vector, answerWithoutVector's, never null.
   */
  facts: QueryFacts | null;
  /** prefer_current's window (059): what it held, for the header note. Null without the flag. */
  window: NonNullable<ThoughtHybridMatch["window"]> | null;
  /** The priority ranking (SMD-3668): its weight and floor, the window it read and what it kept. Null with neither set. */
  priority: PriorityRanking | null;
  /** Present only when the provider did not answer for the query, and the hits are its exact matches alone (SMD-2891). */
  vectorFailed?: QueryVectorFailed;
  /** Present only under the eligible mode (SMD-3900 PR 3): what it left out of the window it read, by reason. */
  leftOut?: LeftOut;
  /** Present only under valid_now or valid_at (SMD-2011 PR 2b): the instant, what it judged, and what it left out or marked. */
  validAt?: ValidAtRead;
};

const factsOf = (r: ThoughtHybridMatch | undefined): QueryFacts | null =>
  r ? { needles: r.needles, needleCounts: r.needleCounts, commonNeedles: r.commonNeedles, literalOnly: r.literalOnly } : null;

/**
 * The query's facts when no row reports them and no vector was made
 * (SMD-2891), in the hybrid's own terms: read only once no unfiltered search
 * matched a literal, so a literal is absent — a needle counted 0 — or too
 * common, a common needle alone, as the hybrid never lists a common one among
 * its needles.
 */
function factsFromLiterals(lits: { needle: string; common: boolean }[]): QueryFacts {
  const absent = lits.filter((l) => !l.common).map((l) => l.needle);
  return { needles: absent, needleCounts: absent.map(() => 0), commonNeedles: lits.filter((l) => l.common).map((l) => l.needle), literalOnly: null };
}

/**
 * The stated-status label (SMD-2540): per hit, the tickets it names whose
 * status moved since it was written — moved-session-settled, the reading
 * evals/eval-stated-status.ts measured (stated-status.ts). It labels and never
 * ranks. Read only when a hit names a ticket: then which hits are superseded
 * (`superseded`, or one query when the caller has not read it) and one query
 * for the rest's lifecycles and tickets. Best-effort, as supersededAmong: a
 * brain before 095, or a role without ob1_config, labels nothing and the
 * search goes on.
 */
/** A search_thoughts hit's label fields: `[]` when it names no ticket, null when its tickets were not checked, the unread keys counted. */
export const hitLabel = (content: string, checked: MovedHit | undefined): { moved: Moved[] | null; movedNotRead: number } =>
  ({ moved: keysInOrder(content).length === 0 ? [] : (checked?.moved ?? null), movedNotRead: checked?.notRead ?? 0 });

/**
 * A compat result's label fields, only where a ticket moved, in status types:
 * an MCP server older than this REST core passes them through to ChatGPT as
 * they stand (review pass 5), so no board name and no empty field.
 */
export const resultLabel = (checked: MovedHit | undefined): { moved?: MovedType[]; movedNotRead?: number } =>
  checked?.moved.length ? { moved: typesOf(checked.moved), ...(checked.notRead > 0 ? { movedNotRead: checked.notRead } : {}) } : {};

export async function movedOf(store: Pick<ThoughtStore, "supersededAmong" | "ticketStatusInputs">, hits: readonly Pick<ThoughtHybridMatch, "id" | "content" | "created_at" | "metadata">[], superseded: Record<string, string> | null): Promise<Record<string, MovedHit>> {
  // A ticket row tells its own status and is never labelled (movedAmong): its keys are not sent.
  const naming = hits.filter((h) => h.metadata?.issue === undefined && keysInOrder(h.content).length > 0);
  if (naming.length === 0) return {};
  // Each hit's first MOVED_READ keys mentioned (stated-status.ts): 095's call grows with the keys sent.
  const keysOf = (rows: typeof naming) => [...new Set(rows.flatMap((h) => keysInOrder(h.content).slice(0, MOVED_READ)))];
  if (superseded === null) {
    // search has not read supersession: both reads at once (review pass 7), the superseded hits' keys
    // sent too and their rows left out by movedAmong.
    const [over, inputs] = await Promise.all([store.supersededAmong(naming.map((h) => h.id)), store.ticketStatusInputs(naming.map((h) => h.id), keysOf(naming))]);
    return inputs ? movedAmong(naming, over, inputs) : {};
  }
  // Only the unsuperseded hits' tickets are read; movedAmong leaves the superseded ones out.
  const open = naming.filter((h) => !superseded[h.id]);
  const tickets = keysOf(open);
  if (tickets.length === 0) return {};
  const inputs = await store.ticketStatusInputs(open.map((h) => h.id), tickets);
  return inputs ? movedAmong(naming, superseded, inputs) : {};
}

/**
 * An unreleased work claim on a ticket a result names (SMD-3599), as the result carries it: the claim's id, the ticket
 * and piece, its holder's key and whether that is the caller's own, its label (the holder's words, quoted where
 * printed), when it was claimed and when it runs out, and its state — `live`, or `lapsed` and never released, which
 * AGENTS.md reads as work that may be paused. `waiting` (SMD-4596, migration 158), on a live claim whose state is
 * known: in work, waiting on the maintainer or parked, and whether a stamp says so or the lease is read so. Absent
 * for a lapsed claim, an unknown state, and a state not read (a brain before 158, a role without the grant): the
 * label then says nothing of it. Never a token, and never a stamp's note, which is another key's words.
 */
export type ClaimedOn = { id: string; ticket: string; piece: string | null; holder: string; ownKey: boolean; label: string | null; claimedAt: string; expiresAt: string; state: "live" | "lapsed"; waiting?: { state: "work" | "maintainer" | "parked"; source: "stamp" | "lease" } };
/** A result's claims: the first CLAIMED_SHOWN, how many more, and how many tickets it names that were not read. */
export type ClaimedHit = { claimed: ClaimedOn[]; claimedMore: number; claimedNotRead: number };
/** How many of a result's claims it names (a ticket's whole and its pieces each count). */
const CLAIMED_SHOWN = 10;
/** One call's reach. Past it the read stopped short, and the tickets it may not have reached are counted, not read. */
const CLAIMS_READ = 1000;
const TICKET_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;
/** A key a row's metadata files it under (a ticket row's `issue`, a note's `ticket`), as 115 keys it, when it is one. */
const filedUnder = (v: unknown) => (typeof v === "string" && TICKET_KEY.test(v.trim().toUpperCase()) ? v.trim().toUpperCase() : null);
/** The tickets a result names: those its metadata files it under, then the first MOVED_READ others its text mentions; the rest counted. */
export function claimKeysOf(h: { content: string; metadata?: Record<string, unknown> | null }): { keys: string[]; notRead: number } {
  const { filed, named } = ticketsNamedBy(h);
  return { keys: [...filed, ...named.slice(0, MOVED_READ)], notRead: Math.max(0, named.length - MOVED_READ) };
}

/** Every ticket a result names: those its metadata files it under, then the others its text mentions, in order, once each. */
export function ticketsNamedBy(h: { content: string; metadata?: Record<string, unknown> | null }): { filed: string[]; named: string[] } {
  const filed = [...new Set([filedUnder(h.metadata?.issue), filedUnder(h.metadata?.ticket)].filter((k): k is string => k !== null))];
  // A filed key the text also names is read as filed: not one of the text's 50, nor counted past them (review pass 1).
  return { filed, named: keysInOrder(h.content).filter((k) => !filed.includes(k)) };
}

/**
 * The claimed label (SMD-3599): per result, the unreleased claims on the tickets it names — live, and lapsed but never
 * released (the maintainer's call, review pass 1: AGENTS.md reads one as work that may be paused) — so an answer to
 * "what next" from any search or list sees held work before it calls list_claims. It is a prompt, not the check: a
 * released claim, a branch or an open PR with no claim, and a claim whose PR merged are AGENTS.md's to find. One read
 * for the whole page, none when no result names a ticket. Unlike `moved`, a ticket's own row and a superseded thought
 * are labelled too: who holds a ticket is a fact about now. Best-effort, as movedOf: a brain before 115, a server role
 * without the claims grant, or a read that fails, gives null — not checked, which the replies say; a result naming no claimed ticket, `[]`. It labels
 * and never ranks.
 */
export async function claimedOf(store: Pick<ThoughtStore, "unreleasedClaimsOn">, principal: Principal, hits: readonly { id: string; content: string; metadata?: Record<string, unknown> | null }[]): Promise<Record<string, ClaimedHit> | null> {
  const keyed = hits.map((h) => ({ id: h.id, ...claimKeysOf(h) }));
  const tickets = [...new Set(keyed.flatMap((h) => h.keys))];
  const out: Record<string, ClaimedHit> = {};
  if (tickets.length === 0) {
    for (const h of keyed) out[h.id] = { claimed: [], claimedMore: 0, claimedNotRead: h.notRead };
    return out;
  }
  let claims;
  try {
    claims = await store.unreleasedClaimsOn(tickets, CLAIMS_READ);
  } catch (e) {
    // The replies say the claims could not be read; the log says why — a missing grant (42501), a brain before 115
    // (42P01), or a fault of this code — so an operator need not guess (whole-branch review). No token reaches it.
    console.error(`${readFailedLine("claimed: the work claims read failed", e)}; results carry claimed: null`);
    return null;
  }
  const byTicket = new Map<string, ClaimedOn[]>();
  for (const c of claims) {
    if (c.state !== "live" && c.state !== "lapsed") continue;
    // 158's state, read with the claims (SMD-4596): only what is known of a live claim.
    const w = c.state === "live" && c.waiting && c.waiting.state !== null && c.waiting.source !== "unknown" ? { waiting: { state: c.waiting.state, source: c.waiting.source } } : {};
    const on: ClaimedOn = { id: c.id, ticket: c.issue, piece: c.piece, holder: c.holder, ownKey: c.holder === principal.name, label: c.label, claimedAt: c.claimedAt, expiresAt: c.expiresAt, state: c.state, ...w };
    byTicket.set(c.issue, [...(byTicket.get(c.issue) ?? []), on]);
  }
  // A read that stopped at its reach went in the database's order, which is its collation's, not this process's
  // (review pass 1): every ticket it brought nothing back for, and the last it reached, may be unread — counted so, an
  // over-count rather than a miss. It takes a thousand unreleased claims on one page's tickets.
  const last = claims.length >= CLAIMS_READ ? claims[claims.length - 1].issue : null;
  for (const h of keyed) {
    const all = h.keys.flatMap((k) => byTicket.get(k) ?? []);
    const cut = last === null ? 0 : h.keys.filter((k) => k === last || !byTicket.has(k)).length;
    out[h.id] = { claimed: all.slice(0, CLAIMED_SHOWN), claimedMore: Math.max(0, all.length - CLAIMED_SHOWN), claimedNotRead: h.notRead + cut };
  }
  return out;
}

/** A result's claimed fields where every read carries them: null when the read failed, else the claims and counts. */
export const claimedLabel = (all: Record<string, ClaimedHit> | null, id: string): { claimed: ClaimedOn[] | null; claimedMore: number; claimedNotRead: number } =>
  all === null ? { claimed: null, claimedMore: 0, claimedNotRead: 0 } : (all[id] ?? { claimed: [], claimedMore: 0, claimedNotRead: 0 });
/**
 * The compat shapes' claimed fields (search, fetch): only where a ticket is claimed, as `moved` is carried, so every
 * other result keeps ChatGPT's shape exactly (test-e2e-sql's pin) — its claims, and beside them the rest and the
 * tickets not read, as `movedNotRead` rides beside a move; and `claimed: null` on every result when the read failed
 * (review pass 1: a failure read as nothing held).
 */
export const claimedResult = (all: Record<string, ClaimedHit> | null, id: string): { claimed?: ClaimedOn[] | null; claimedMore?: number; claimedNotRead?: number } => {
  if (all === null) return { claimed: null };
  const c = all[id];
  return c?.claimed.length ? { claimed: c.claimed, ...(c.claimedMore > 0 ? { claimedMore: c.claimedMore } : {}), ...(c.claimedNotRead > 0 ? { claimedNotRead: c.claimedNotRead } : {}) } : {};
};

// ── priority_weight and min_priority (SMD-3668) ─────────────────────────────

// The matches a priority-ranked or eligible search reads, min(100, 4 × limit): its own module, with no imports
// (SMD-3900 PR 4), re-exported here for the callers that read it from this file.
export { priorityWindow };

/**
 * What a priority-ranked search did (SMD-3668): its weight and floor, how many matches it read, kept, and found a known
 * priority on; the call's own weights (SMD-4193), null for the brain's defaults, and the scale its blend divided by
 * (null when no weight blended, or nothing was read).
 */
export type PriorityRanking = { weight: number; min: number | null; window: number; read: number; kept: number; known: number; weights: Partial<PriorityWeights> | null; span: number | null };
/** A match's priority as the ranking reads it: the effective priority counted, and whether it is known (a level stated, read from its open items, or inherited). */
export type MatchPriority = { effective: number; known: boolean };

/**
 * Each row's priority as the ranking reads it (SMD-3668): its own thought's effective priority, from the window's one
 * read of its rows' own thoughts (readPriorities with `tickets: false`). 122 decides it as
 * docs/priority.md decision 5 says (review pass 1: an earlier reading took the highest of a thought's and its filed
 * tickets', against three of the ADR's rules):
 * - a ticket's own row reads as its ticket;
 * - any other thought takes its own stated level, else the highest counted on its open items (125, SMD-4149), else one
 *   inherited from the ticket it is about (metadata ticket or issue, else its standing subject) at one level less a
 *   hop, counted only above unknown's 2, and nothing from a settled ticket; its due time its own, else its open items'
 *   soonest;
 * - a ticket its text only mentions does not rank it: inheritance through mentions waits for SMD-3662's numbers ("Not
 *   decided here"); the label shows that ticket's priority beside the row's own.
 * Known is a stated level, one read from its open items, or a counted inherited one; otherwise the row's unknown,
 * ordered as 122's `unknown` weight (plus any urgency its due time adds).
 */
export function prioritiesOf(read: PriorityRead, rows: readonly { id: string }[]): Record<string, MatchPriority> {
  const out: Record<string, MatchPriority> = {};
  for (const { id } of rows) {
    const p = read.by.get(`thought:${id}`);
    out[id] = p ? { effective: p.effective, known: knownPriority(p) } : { effective: 0, known: false };
  }
  return out;
}

/**
 * A priority is known when a counted statement states its level, a thought reads one from its open items (`from_items`,
 * migration 125, SMD-4149), or it inherits a counted one (decision 5): unknown's 2 is no label, nor is a due time alone.
 */
const knownPriority = (p: Pick<EffectivePriority, "level" | "inheritedFrom" | "terms">) =>
  p.level !== null || p.inheritedFrom !== null || p.terms.some((t) => t.term === "from_items");

/**
 * A prioritised item a result names (SMD-3668 PR 2), as 122 read it: the result itself (`self`) — a ticket's own row
 * as its ticket, kind `ticket` — or a ticket it is filed under or names. Its effective priority and the level behind
 * it, stated (`level`), read from an open item opened from it (`fromItem`, migration 125) or inherited
 * (`inheritedFrom`); its due time, the urgency or overdue term it adds, the open
 * items it unblocks; whether it is settled (a finished ticket's own level stands, its urgency and unblocks dropped)
 * or waiting on a not_before; every term, named, as the agenda shows them; and `unreviewed` (SMD-3671 PR 3), sleep's
 * pending stale finding on the item: a mark that never moves a weight, an order or a rank (UnreviewedMark). A level
 * read from an open item or inherited carries its source's mark on `fromItem` and `inheritedFrom` (review pass 1):
 * the statement under review is the source's, and the item itself is not said stale for it. `override` (SMD-5390 PR 2),
 * the item's pending override finding, read with it and carried alike, its sources' too (OverrideMark).
 */
export type PriorityOn = {
  kind: "thought" | "ticket"; key: string; self: boolean; effective: number; level: number | null;
  inheritedFrom: { kind: string; key: string; level: number; hops: number; unreviewed: UnreviewedMark; override: OverrideMark } | null;
  fromItem: FromItem | null;
  dueAt: string | null; urgency: number; overdue: boolean; unblocks: number; settled: boolean; notBefore: string | null; waiting: boolean;
  terms: PriorityTerm[];
  unreviewed: UnreviewedMark;
  override: OverrideMark;
};
/**
 * A result's priorities: the first PRIORITY_SHOWN, how many more, and how many tickets it names that were not read;
 * `unreviewedUnchecked`, present when any, the distinct items among its marks (its items' and their sources') past
 * the unreviewed read's reach, each `{kind, key}` (SMD-3671 PR 3, review pass 3: which, not how many, so a cut list
 * still tells them from a failed read's). A null mark not among them is a read that failed.
 */
export type PriorityHit = { priority: PriorityOn[]; priorityMore: number; priorityNotRead: number; unreviewedUnchecked?: MarkItem[] };
/** How many of a result's prioritised items it names in full (itself first, then the most pressing). */
const PRIORITY_SHOWN = 10;
/** One read's reach: 122 reads at most 1000 items at once. The rows' own thoughts first, then the tickets they name. */
const PRIORITY_READ = 1000;
/** A ticket key as 115 and 122 take it: a key the text names that is no ticket (SMD-0, a 17-letter team) would fail the whole read. */
const PRIORITY_TICKET = /^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$/;
/** One effective_priority read for a page (SMD-3668): every answer by `kind:key`, and per row the tickets asked for it and those it names that were not. */
export type PriorityRead = { by: Map<string, EffectivePriority>; keyed: Map<string, { keys: string[]; notRead: number }> };

type PriorityRow = { id: string; content: string; metadata?: Record<string, unknown> | null };

/**
 * The page's one priority read (SMD-3668): each row as its own thought — a ticket's own row reads as its ticket, and a
 * note inherits from the ticket it is about, as 122 decides — then the tickets each row is filed under and the first
 * MOVED_READ others its text names (claimKeysOf, as the claimed label reads them), each once, to 122's reach of 1000.
 * A key that is no ticket key by 115's rule is not sent. Throws as the store does: a ranked search refuses on it,
 * priorityOf reads it as not read.
 *
 * `tickets: false` asks the rows' own thoughts alone: a ranked search's window read, which ranks by them and refuses
 * on a failure, so a ticket only a row it drops names can neither cost it nor fail it (review pass 1). `have` holds
 * answers already read, not asked again: the label of a ranked page reuses the window's. Nothing to ask, no call.
 */
export async function readPriorities(store: Pick<ThoughtStore, "effectivePriority">, rows: readonly PriorityRow[],
  opts: { tickets?: boolean; have?: ReadonlyMap<string, EffectivePriority>; weights?: Partial<PriorityWeights>; ask?: ReturnType<typeof priorityAsk> } = {}): Promise<PriorityRead> {
  // The ask, when the caller already made it (priorityRead's marks read the same keys, review pass 3), is not made again.
  const { ids, tickets, keyed } = opts.ask ?? priorityAsk(rows, opts);
  const by = new Map(opts.have ?? []);
  if (ids.length + tickets.length === 0) return { by, keyed };
  // 122 answers each item as asked, normalised: a thought by its id, lower-case, as the store's ids are; a ticket upper-case.
  // A call's own weights (SMD-4193) when it passed any; else the store's call is as it was, the defaults.
  const items = [...ids.map((key) => ({ kind: "thought", key })), ...tickets.map((key) => ({ kind: "ticket", key }))];
  const read = await (opts.weights === undefined ? store.effectivePriority(items) : store.effectivePriority(items, { weights: opts.weights }));
  for (const p of read) by.set(`${p.item.kind}:${p.item.key}`, p);
  return { by, keyed };
}

/**
 * What a page's priority read asks (readPriorities): the rows' own thoughts `have` does not answer, then the tickets
 * each names, to the reach; per row the tickets asked for it and those it names that were not. Pure: the unreviewed
 * marks' first read asks the same keys beside it (SMD-3671 PR 3 review pass 1).
 */
function priorityAsk(rows: readonly PriorityRow[], opts: { tickets?: boolean; have?: ReadonlyMap<string, EffectivePriority> } = {}): { ids: string[]; tickets: string[]; keyed: PriorityRead["keyed"] } {
  const have = opts.have ?? new Map<string, EffectivePriority>();
  const ids = [...new Set(rows.map((r) => r.id))].filter((id) => !have.has(`thought:${id}`));
  const tickets: string[] = [];
  const seen = new Set<string>();
  const keyed = new Map<string, { keys: string[]; notRead: number }>();
  for (const r of rows) {
    if (keyed.has(r.id) || opts.tickets === false) continue;
    const { keys, notRead } = claimKeysOf(r);
    // A ticket's own row is asked by its key too, though 122 may read its thought as that ticket: whether it does rests
    // on the raw metadata and the row's linear source identity, which this side cannot see (review pass 3: a lower-case
    // `issue`, which 122 does not map, lost its ticket when the key was skipped). priorityLabels shows it once.
    const asked: string[] = [];
    let cut = notRead;
    for (const k of keys.filter((k) => PRIORITY_TICKET.test(k))) {
      if (!seen.has(k)) {
        if (ids.length + tickets.length >= PRIORITY_READ) { cut++; continue; }
        seen.add(k);
        tickets.push(k);
      }
      asked.push(k);
    }
    keyed.set(r.id, { keys: asked, notRead: cut });
  }
  return { ids, tickets, keyed };
}

/** The ticket a thought's answer reads as (122 names it in its first term's `as`), else null. */
const readAs = (p: EffectivePriority): string | null => {
  const as = p.terms[0]?.detail.as as { kind?: unknown; key?: unknown } | undefined;
  return as?.kind === "ticket" && typeof as.key === "string" ? as.key : null;
};
const priorityOn = (p: EffectivePriority, self: boolean): PriorityOn => {
  const as = self ? readAs(p) : null;
  return {
    kind: as !== null || p.item.kind === "ticket" ? "ticket" : "thought", key: as ?? p.item.key, self, effective: p.effective, level: p.level,
    inheritedFrom: p.inheritedFrom ? { ...p.inheritedFrom, unreviewed: null, override: null } : null, fromItem: fromItemTerm(p.terms), dueAt: p.dueAt, urgency: p.urgency, overdue: p.overdue, unblocks: p.unblocks, settled: p.settled,
    notBefore: p.notBefore, waiting: p.waiting, terms: p.terms,
    // Not read until priorityRead reads the findings, the sources' marks too.
    unreviewed: null, override: null,
  };
};

/**
 * Each row's label from the read (SMD-3668 PR 2): the known priorities of the row itself and of the tickets it names —
 * itself first, then by effective priority, a tie in the order named; a settled item by the level it keeps, said
 * settled, as finished-ness is its own fact (the maintainer, SMD-3668 PR 1's review pass 2) — the first PRIORITY_SHOWN and the rest counted, and
 * the tickets it names past the read's reach counted. A ticket's own row is shown once, as its ticket. An unknown
 * priority is no label: 122 reads it as 2, which says nothing of the item. It labels and never ranks.
 */
export function priorityLabels(read: PriorityRead, rows: readonly { id: string }[]): Record<string, PriorityHit> {
  const out: Record<string, PriorityHit> = {};
  for (const { id } of rows) {
    const own = read.by.get(`thought:${id}`);
    const self = own && knownPriority(own) ? priorityOn(own, true) : null;
    const as = own ? readAs(own) : null;
    const k = read.keyed.get(id) ?? { keys: [], notRead: 0 };
    const named = k.keys
      .filter((key) => key !== as)
      .map((key) => read.by.get(`ticket:${key}`))
      .filter((p): p is EffectivePriority => p !== undefined && knownPriority(p))
      .map((p) => priorityOn(p, false))
      .sort((a, b) => b.effective - a.effective);
    const all = self ? [self, ...named] : named;
    out[id] = { priority: all.slice(0, PRIORITY_SHOWN), priorityMore: Math.max(0, all.length - PRIORITY_SHOWN), priorityNotRead: k.notRead };
  }
  return out;
}

/**
 * The priority label (SMD-3668 PR 2) for a page: one read, best-effort, as claimedOf — a brain before 122, a server
 * role without its grants, or a read that fails gives null, which the replies say. A ranked page passes its window's
 * answers (`have`), so only its tickets are asked; an empty page asks nothing (review pass 1). `weights`: the ranked
 * search's own (SMD-4193), so its tickets read as its window did. Then the labelled items' unreviewed and override
 * marks (priorityRead). Every caller but plan_context takes the labels alone.
 */
export async function priorityOf(store: Pick<ThoughtStore, "effectivePriority" | "pendingMarksOn">, rows: readonly PriorityRow[], have?: ReadonlyMap<string, EffectivePriority>, weights?: Partial<PriorityWeights>): Promise<Record<string, PriorityHit> | null> {
  return (await priorityRead(store, rows, have, weights)).labels;
}

/**
 * The priority label and its unreviewed and override marks and their sources' (SMD-3671 PR 3; SMD-5390 PR 2), whose
 * failure leaves every mark null and the priorities as read: a first read of the keys the priority read asks, beside it
 * (review pass 1: after it, the marks cost every read a round trip), and a second, only when 122's answer names an item
 * the first did not ask — a level's source, or a ticket a row reads as — and the first read something. `unread` says
 * why the marks were not all read, if they were not (review pass 3: a return, where a callback dropped a failure's
 * reason): plan_context's note.
 */
export async function priorityRead(store: Pick<ThoughtStore, "effectivePriority" | "pendingMarksOn">, rows: readonly PriorityRow[], have?: ReadonlyMap<string, EffectivePriority>, weights?: Partial<PriorityWeights>,
  marks: MarkOpts = {}): Promise<{ labels: Record<string, PriorityHit> | null; unread: UnreviewedRead["failed"] }> {
  // Every row's own thought (a ranked page's, which `have` answers, included) and the tickets the priority read asks.
  const ask = priorityAsk(rows, { have });
  const first = unreviewedOf(store, [...new Set(rows.map((r) => r.id))].map((key) => ({ kind: "thought", key }))
    .concat(ask.tickets.map((key) => ({ kind: "ticket", key }))), { timeoutMs: marks.leftMs?.() });
  let labels: Record<string, PriorityHit>;
  try {
    labels = priorityLabels(await readPriorities(store, rows, { have, ask, ...(weights === undefined ? {} : { weights }) }), rows);
  } catch (e) {
    // The first read's own failure goes unsaid (review pass 2): the priorities' is the reply's, and logged here. Under a
    // deadline (plan_context's, in its own transaction) it is settled before the reply goes, its wait bounded (review
    // pass 4); elsewhere it is left to finish, so a failed read never waits on an unbounded one (review pass 5). It
    // never rejects, nor logs.
    console.error(`${readFailedLine("priority: the effective priority read failed", e)}; results carry priority: null`);
    if (marks.leftMs) await first;
    return { labels: null, unread: null };
  }
  const reads = [await first];
  // A first read that read nothing asks no second (review pass 2): its marks, and the sources', are not read.
  if (!reads[0].failed) {
    const missing = Object.values(labels).flatMap((h) => h.priority.flatMap(marksOn)).map((m) => m.item).filter((i) => !reads[0].asked.has(itemKey(i)));
    if (missing.length) reads.push(await unreviewedOf(store, missing, { timeoutMs: marks.leftMs?.() }));
  }
  reads.forEach(sayFault);
  return { labels: Object.fromEntries(Object.entries(labels).map(([id, h]) => [id, withMarks(h, reads)])), unread: reads.find((r) => r.failed)?.failed ?? null };
}

// ── The unreviewed and override marks (SMD-3671 PR 3; SMD-5390 PR 2) ────────

/**
 * How a reply's marks are read (review pass 2): `leftMs`, what is left of its deadline when each read starts —
 * plan_context's knowledge, so a level's sources cannot eat the board's reserve; none elsewhere.
 */
export type MarkOpts = { leftMs?: () => number };
/** The unreviewed read's reach: one statement asks at most this many items, as 122's read does. */
export const UNREVIEWED_READ = 1000;
/**
 * One unreviewed read: the items it asked (by `kind:key`), those past its reach (`cut`), the marks of each asked item
 * that has a pending stale or override finding (SMD-5390 PR 2: one read for both), and why it read nothing, if it did
 * not: out of the reply's time, or failed — then `fault`, its log line, which the caller says (sayFault) unless another
 * failure already speaks for the reply.
 */
type UnreviewedRead = { asked: Set<string>; cut: Set<string>; by: Map<string, ItemMarks>; failed: "deadline" | "failed" | null; fault: string | null };
/** A failed read's log line, said once. */
const sayFault = (r: UnreviewedRead) => { if (r.fault) console.error(r.fault); };

/**
 * Sleep's pending stale findings on these items (SMD-3671 PR 3, the maintainer's decisions of 2026-11-18), and their
 * pending override findings in the same statement (SMD-5390 PR 2, the maintainer's decision of 2026-12-16): one indexed
 * read of priority_findings for the distinct items, the first UNREVIEWED_READ alone, and none when there are none; under
 * `timeoutMs` when given (plan_context's deadline, none left none asked). Best-effort, as claimedOf and priorityOf: a
 * brain before 142, a role without SELECT on the table, or a read that fails reads nothing and says why in `failed`
 * and `fault` (none for the deadline, as the board's agenda logs none); it never throws, nor logs itself. A mark, not
 * a weight: no order, rank or filter reads it. A stale mark lags sleep's scan, which writes and moots findings at most
 * every six hours, and with sleep off there are none to read; an override one set_priority and clear_priority open and
 * moot at once (migration 172), the scan keeping it.
 */
export async function unreviewedOf(store: Pick<ThoughtStore, "pendingMarksOn">, items: readonly MarkItem[], opts: { timeoutMs?: number } = {}): Promise<UnreviewedRead> {
  const asked = new Set<string>(), cut = new Set<string>(), ask: MarkItem[] = [];
  for (const i of items) {
    const k = itemKey(i);
    if (asked.has(k)) continue;
    if (ask.length >= UNREVIEWED_READ) { cut.add(k); continue; }
    asked.add(k);
    ask.push({ kind: i.kind, key: i.key });
  }
  const none = (failed: UnreviewedRead["failed"], fault: string | null = null): UnreviewedRead => ({ asked, cut, by: new Map(), failed, fault });
  if (ask.length === 0) return none(null);
  if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) return none("deadline");
  try {
    const found = await (opts.timeoutMs === undefined ? store.pendingMarksOn(ask) : store.pendingMarksOn(ask, { timeoutMs: opts.timeoutMs }));
    return { asked, cut, by: new Map(found.map((f) => [itemKey(f.item), { unreviewed: f.unreviewed ?? false, override: f.override ?? false }])), failed: null, fault: null };
  } catch (e) {
    if (opts.timeoutMs !== undefined && faultCode(e) === "57014") return none("deadline");
    return none("failed", `${readFailedLine("unreviewed: the priority findings read failed", e)}; priorities carry unreviewed: null and override: null`);
  }
}

/** An item's two marks, or null for both when not checked. */
type Checked = { unreviewed: UnreviewedMark; override: OverrideMark };
const UNCHECKED: Checked = { unreviewed: null, override: null };
const NONE: ItemMarks = { unreviewed: false, override: false };

/**
 * An item's marks from its reads: its findings, false for none; null when the read that asked it failed (`cut` false)
 * or none reached it (`cut` true) — unless the read that left it past its reach failed too (review pass 4): then no
 * second read ran for it, and it is that failure's, not unchecked. `mark` the unreviewed mark, `override` the override
 * mark (SMD-5390 PR 2), one read's and so null together.
 */
export function markOf(reads: readonly UnreviewedRead[], item: MarkItem): { mark: UnreviewedMark; override: OverrideMark; cut: boolean } {
  const k = itemKey(item);
  const r = reads.find((x) => x.asked.has(k));
  if (r) {
    const m = r.failed ? UNCHECKED : (r.by.get(k) ?? NONE);
    return { mark: m.unreviewed, override: m.override, cut: false };
  }
  return { mark: null, override: null, cut: reads.some((x) => x.cut.has(k) && !x.failed) };
}

/** A priority, an agenda item or a board ticket with its marks and its level's sources' marks. */
function marked<T extends Markable>(p: T, mark: (i: MarkItem) => Checked): T & Checked {
  return {
    ...p, ...mark(p),
    ...(p.fromItem ? { fromItem: { ...p.fromItem, ...mark({ kind: "item", key: p.fromItem.key }) } } : {}),
    ...(p.inheritedFrom ? { inheritedFrom: { ...p.inheritedFrom, ...mark(p.inheritedFrom) } } : {}),
  };
}

/** A mark function over some reads that keeps the distinct items no read reached, in the order met (review passes 2 and 3). */
function marker(mark: (i: MarkItem) => ReturnType<typeof markOf>) {
  const cut = new Map<string, MarkItem>();
  return {
    mark: (i: MarkItem): Checked => {
      const m = mark(i);
      if (m.cut) cut.set(itemKey(i), { kind: i.kind, key: i.key });
      return { unreviewed: m.mark, override: m.override };
    },
    unchecked: () => (cut.size ? { unreviewedUnchecked: [...cut.values()] } : {}),
  };
}

/** A result's priorities with their marks and their sources', and the distinct items no read reached. */
function withMarks(h: PriorityHit, reads: readonly UnreviewedRead[]): PriorityHit {
  const m = marker((i) => markOf(reads, i));
  const priority = h.priority.map((p) => marked(p, m.mark));
  return { ...h, priority, ...m.unchecked() };
}

/**
 * Marks for a list of items and their level's sources, attached (the agenda's and plan_context's board, review passes
 * 1 and 2): the sources come in the agenda's own answer, so one read asks them with the items; those `known` holds —
 * the marks a reply already read, plan_context's knowledge hits' — are not asked again; under `timeoutMs` when given.
 * `failed` says why that read read nothing, if it did not; its log line is said here.
 */
export async function markItems<T extends Markable>(store: Pick<ThoughtStore, "pendingMarksOn">, items: readonly T[],
  opts: { timeoutMs?: number; known?: ReadonlyMap<string, ItemMarks> } = {}): Promise<{ items: (T & Checked & { unreviewedUnchecked?: MarkItem[] })[]; failed: UnreviewedRead["failed"] }> {
  const known = opts.known ?? new Map<string, ItemMarks>();
  const read = await unreviewedOf(store, items.flatMap(marksOn).map((m) => m.item).filter((i) => !known.has(itemKey(i))), { timeoutMs: opts.timeoutMs });
  sayFault(read);
  // Past the read's reach, an item's marks are not checked, said apart from a failed read (review pass 3), as search's are.
  return {
    items: items.map((i) => {
      const m = marker((x) => { const had = known.get(itemKey(x)); return had !== undefined ? { mark: had.unreviewed, override: had.override, cut: false } : markOf([read], x); });
      return { ...marked(i, m.mark), ...m.unchecked() };
    }),
    failed: read.failed,
  };
}

/**
 * The marks a page's results carry that were read (a finding or none), by `kind:key`, the sources' included: what a
 * later read in the same reply need not ask again. Both marks are one read's, so an item is known when its unreviewed
 * mark was read and its override mark was too (SMD-5390 PR 2): one without it (a value built before the override
 * mark) is asked again.
 */
export function knownMarks(hits: readonly { priority?: readonly PriorityOn[] | null }[]): Map<string, ItemMarks> {
  const out = new Map<string, ItemMarks>();
  for (const m of hits.flatMap((h) => h.priority ?? []).flatMap(marksOn)) {
    if (m.mark !== null && m.mark !== undefined && m.override !== null && m.override !== undefined) out.set(itemKey(m.item), { unreviewed: m.mark, override: m.override });
  }
  return out;
}

/** A result's priority fields where every read carries them: null when the read failed, else the items and counts. */
export const priorityLabel = (all: Record<string, PriorityHit> | null, id: string): { priority: PriorityOn[] | null; priorityMore: number; priorityNotRead: number; unreviewedUnchecked?: MarkItem[] } =>
  all === null ? { priority: null, priorityMore: 0, priorityNotRead: 0 } : (all[id] ?? { priority: [], priorityMore: 0, priorityNotRead: 0 });
/** The compat shapes' priority fields (search, fetch), as claimedResult: only where an item is prioritised, or `priority: null` when the read failed. */
export const priorityResult = (all: Record<string, PriorityHit> | null, id: string): { priority?: PriorityOn[] | null; priorityMore?: number; priorityNotRead?: number; unreviewedUnchecked?: MarkItem[] } => {
  if (all === null) return { priority: null };
  const p = all[id];
  return p?.priority.length ? { priority: p.priority, ...(p.priorityMore > 0 ? { priorityMore: p.priorityMore } : {}), ...(p.priorityNotRead > 0 ? { priorityNotRead: p.priorityNotRead } : {}),
    ...(p.unreviewedUnchecked?.length ? { unreviewedUnchecked: p.unreviewedUnchecked } : {}) } : {};
};

/**
 * The window re-ranked and filtered (SMD-3668): each match scored (1 − weight) × relevance + weight × priority —
 * relevance its place in the window, (n − i) / n, so the first is 1 and the last 1/n; priority its effective over
 * `span`, the brain's largest effective priority (ob1_priority_span, migration 128; 5.8 under 127's defaults), capped at 1 — in that order, a tie in the window's own; then, with a floor, only matches whose
 * priority is known and at least it; then the first `limit`. Pure, for the unit test.
 *
 * By place, not score (review pass 2): the hybrid's score is its fusion score, 0 for a text match, for every row of
 * a literal-only query without the literal, and for every row when no thought holds it — rows the search ordered by
 * similarity or newness, which a score over the top's left to priority alone at any weight. The window's order is the
 * search's own, ties and all; and the fusion scores bunch (the 40th about 0.6 of the first), which place does not.
 */
export function rankByPriority<T extends { id: string }>(rows: readonly T[], prio: Record<string, MatchPriority>, weight: number, min: number | null, limit: number, span: number): T[] {
  // A span that is no positive number would make every score NaN and the order the engine's (review pass 4).
  if (!(span > 0) || !Number.isFinite(span)) throw new Error(`rankByPriority needs a positive span; got ${span}`);
  const n = rows.length;
  const priority = (r: T) => Math.min(1, Math.max(0, prio[r.id]?.effective ?? 0) / span);
  const scored = rows.map((r, i) => ({ r, i, s: (1 - weight) * ((n - i) / n) + weight * priority(r) }));
  // The window's own order breaks a tie, so a weight of 0 with a floor keeps it.
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  const kept = min === null ? scored : scored.filter(({ r }) => prio[r.id]?.known === true && prio[r.id].effective >= min);
  return kept.slice(0, limit).map(({ r }) => r);
}

/**
 * A page of hybrid rows as search_thoughts' hits: which a newer thought superseded, the tickets they name that moved,
 * their claims, judged relations, priorities and settled parts, each read once for the page. `labels` is a priority read already
 * made (a ranked search's). Shared with plan_context's knowledge section (SMD-2684), so its hits read as these do.
 */
export async function labelHits(ctx: Ctx, principal: Principal, data: readonly ThoughtHybridMatch[], labels?: Promise<Record<string, PriorityHit> | null> | null): Promise<SearchHit[]> {
  return (await labelHitsRead(ctx, principal, data, labels)).hits;
}
/** labelHits, and why the marks were not all read, if they were not, under `marks`' deadline (plan_context's knowledge, review pass 3). */
export async function labelHitsRead(ctx: Ctx, principal: Principal, data: readonly ThoughtHybridMatch[], labels?: Promise<Record<string, PriorityHit> | null> | null,
  marks?: MarkOpts): Promise<{ hits: SearchHit[]; unread: UnreviewedRead["failed"] }> {
  const store = await ctx.store();
  const claims = claimedOf(store, principal, data), relating = relationsOf(store, data), settling = settledOnPage(store, data);
  const prios = labels ? labels.then((l) => ({ labels: l, unread: null })) : priorityRead(store, data, undefined, undefined, marks);
  const superseded = await store.supersededAmong(data.map((t) => t.id));
  const [moved, claimed, related, prioritised, settled] = await Promise.all([movedOf(store, data, superseded), claims, relating, prios, settling]);
  return {
    hits: data.map((t) => ({
      id: t.id, content: t.content, metadata: t.metadata, created_at: t.created_at, similarity: t.similarity,
      matchedNeedles: t.matchedNeedles, score: t.score, fused: t.fused, demoted: t.demoted,
      supersededBy: superseded[t.id] ?? null, ...hitLabel(t.content, moved[t.id]), ...claimedLabel(claimed, t.id), ...relationsLabel(related, t.id), ...priorityLabel(prioritised.labels, t.id), ...settledLabel(settled, t.id),
    })),
    unread: prioritised.unread,
  };
}

export async function searchThoughts(ctx: Ctx, principal: Principal, input: Input<"search_thoughts">): Promise<Outcome<SearchThoughtsResult>> {
  const { query, limit, threshold, recency_weight, prefer_current, min_trust, priority_weight, min_priority, eligible, valid_now, valid_at } = input;
  // SMD-2011 PR 2b: the valid instant; null with neither flag, the window a label only.
  const at = validInstant(valid_at, valid_now);
  // The call's own weights (SMD-4193): none given, or an empty set, is the defaults.
  const weights = input.weights && Object.keys(input.weights).length ? input.weights : undefined;
  // SMD-3668: a weight above 0 or a floor reads a window and its priorities; neither is today's search, untouched.
  const ranked = priority_weight > 0 || min_priority !== undefined;
  // SMD-4193: a call's own weights reweigh that read; with no ranking nothing would read them, so they are refused,
  // before the search runs, rather than ignored.
  if (weights !== undefined && !ranked) return refuse({ code: "REFUSED_WEIGHTS", retryable: false, problem: "unranked", message: "weights given without priority_weight above 0 or min_priority", named: [] });
  // SMD-3900 PR 3: the eligible mode reads the ranking's window too, so the page it keeps is full where the window
  // holds enough thoughts fit to act on; like a ranked search it is not logged, a replay running it without the rule.
  // SMD-2011 PR 2b: valid_now leaves results out as eligible does, so it reads the same window.
  const window = ranked || eligible || valid_now ? priorityWindow(limit) : limit;
  // parseFilter refuses a shape jsonb should not run.
  const f = searchFilter(input);
  if ("refusal" in f) return refuse(f.refusal);
  // The one search op, hybrid arm (SMD-1490): it gates the query
  // (SMD-1903), embeds it, runs the filter and logs.
  const r = await runSearch(ctx, principal, { tool: "search_thoughts", arm: "hybrid", query, limit: window, threshold, recencyWeight: recency_weight, filter: f.filter, preferCurrent: prefer_current, minTrust: min_trust, unlogged: ranked || eligible || valid_now });
  if (r.refusal) return refuse(r.refusal);
  let data = r.rows;
  let leftOut: LeftOut | undefined;
  // What the window read, before valid_now's and the eligible mode's filters. The priority ranking reads the priorities
  // of all of it and orders what they kept, so its `read` and `known` are of one set, the window, whatever they left out
  // (review pass 3: passes 1 and 2 gave `read` the window's and `known` the fit's, and an emptied window no read at all).
  const windowRows = data;
  // SMD-2011 PR 2b: valid_now over the window first, before the eligible rule, the ranking and the cut to `limit`:
  // what did not hold at the instant is no candidate for any of them. The windows read here label the page too.
  let windows: Record<string, ThoughtWindow> | null = null;
  let validAt: ValidAtRead | undefined;
  if (valid_now && at !== null) {
    if (data.length) {
      windows = await windowsFor(await ctx.store(), data);
      const split = splitByWindow(data, windows, at);
      validAt = { at, read: data.length, hidden: split.outside.length, window };
      data = split.holding;
    } else validAt = { at, read: 0, hidden: 0, window };
  }
  // The rule over the window, before the ranking and the cut to `limit`: what it leaves out is no candidate for either.
  // A literal-only answer (the provider away) is judged alike: the verdict reads no vector. Under valid_now it judges
  // what held at the instant.
  if (eligible && data.length) {
    const judged = keepEligible(data, await eligibilityAmong(await ctx.store(), data.map((t) => t.id)));
    data = judged.kept;
    leftOut = judged.leftOut;
  } else if (eligible) leftOut = { read: 0, kept: 0, total: 0, reasons: [] };
  if ((eligible || valid_now) && !ranked) data = data.slice(0, limit);
  let priority: PriorityRanking | null = null;
  // A ranked search reads its window's own thoughts, which rank it, and refuses on a failed read, as PR 1's did. Its
  // label then reads the tickets of the page it keeps, best-effort, reusing the window's answers (SMD-3668 PR 2, review
  // pass 1: a window read of every ticket its rows name read up to 900 the page never shows, and could fail the search
  // on one). An unranked search reads its page's, best-effort, beside the claims.
  let labels: Promise<Record<string, PriorityHit> | null> | null = null;
  if (ranked && windowRows.length) {
    const store = await ctx.store();
    // The blend's scale is the brain's own (SMD-4194): read beside the window, and only when a weight blends; a floor
    // alone at weight 0 never divides. The window read's failure is the one said when both fail (review pass 1: on a
    // brain before 122 the span's failed first, and the hint named 128 alone).
    // A call's own weights (SMD-4193) read the window and scale the blend: 131's span under them, 128's without.
    const blends = priority_weight > 0;
    const [allRead, spanRead] = await Promise.allSettled([readPriorities(store, windowRows, { tickets: false, ...(weights === undefined ? {} : { weights }) }), blends ? store.prioritySpan(weights) : Promise.resolve(1)]);
    // 122's refusal of the weights (22023, naming the weight), from either read: the caller's to mend, not a fault.
    for (const s of [allRead, spanRead]) {
      const bad = s.status === "rejected" ? weightsRefused(s.reason, weights) : null;
      if (bad) return refuse(bad);
    }
    if (allRead.status === "rejected") throw allRead.reason;
    if (spanRead.status === "rejected") throw spanRead.reason;
    const all = allRead.value, span = spanRead.value;
    const prio = prioritiesOf(all, windowRows);
    const read = windowRows.length;
    data = rankByPriority(data, prio, priority_weight, min_priority ?? null, limit, span);
    labels = priorityOf(store, data, all.by, weights);
    priority = { weight: priority_weight, min: min_priority ?? null, window, read, kept: data.length, known: Object.values(prio).filter((p) => p.known).length, weights: weights ?? null, span: blends ? span : null };
  } else if (ranked) {
    // No priority was read: the window held none.
    priority = { weight: priority_weight, min: min_priority ?? null, window, read: 0, kept: 0, known: 0, weights: weights ?? null, span: null };
  }
  const failed = r.vectorFailed ? { vectorFailed: r.vectorFailed } : {};

  if (data.length === 0) {
    // Nothing cleared the threshold and no literal matched — but WHY is
    // worth saying, and the function reports it only on rows. One more
    // call with no threshold and one row returns the query-level facts
    // whenever the brain has any embedded thought at all (review pass:
    // the first version said "no thoughts found" about a literal that
    // 150 thoughts contained, because it was too common to match). Reuses
    // the arm's embedding, and stays unfiltered — no min_trust either — so
    // the facts are the query's, not the filtered scope's.
    // Without a vector the facts are answerWithoutVector's (SMD-2891).
    const facts = r.vectorFailed ? (r.facts ?? null) : factsOf((await (await ctx.store()).hybridThoughts({ query, embedding: r.embedding, threshold: -1, limit: 1, filter: {} }))[0]);
    // valid_at alone marks the page it returns, and there is none.
    if (at !== null && !valid_now) validAt = { at, read: 0, notValidAt: 0 };
    // A floor that kept none of the window's matches says so (SMD-3668): the facts are still the query's.
    return ok({ query, preferCurrent: prefer_current, hits: [], facts, window: null, priority, ...failed, ...(leftOut ? { leftOut } : {}), ...(validAt ? { validAt } : {}) });
  }

  // 025 (SMD-1253): which of these hits a newer thought has superseded,
  // and by which. One extra query; the labelling half of the retrieval
  // decision — the ranking half is prefer_current, opt-in (059,
  // SMD-2255), priced by eval-supersession.ts. A hit ranked beside the
  // version that replaced it is the failure this ticket is about — say so
  // on the row rather than let it pass as current.
  // SMD-3900 PR 2: the version each hit was read at, read beside its labels (labelHits is plan_context's too, whose
  // hits carry none).
  // SMD-2011 PR 2a: and each hit's valid window, which plan_context reads for its own hits (planSearch, SMD-5728).
  const store = await ctx.store();
  // SMD-2011 PR 2b: valid_now's windows label the page (no second read); valid_at alone reads the page's, a fault on
  // failure as the filter's, and marks each hit that did not hold then.
  const [hits, versions, pageWindows] = await Promise.all([labelHits(ctx, principal, data, labels), versionsOf(store, data),
    windows ?? (at !== null ? windowsFor(store, data) : windowsOf(store, data))]);
  let outside: Set<string> | null = null;
  if (at !== null && !valid_now) {
    const split = splitByWindow(data, pageWindows!, at);
    outside = new Set(split.outside.map((t) => t.id));
    validAt = { at, read: data.length, notValidAt: outside.size };
  }
  return ok({
    query,
    preferCurrent: prefer_current,
    hits: hits.map((h) => ({ ...h, ...versionLabel(versions, h.id), ...windowLabel(pageWindows, h.id), ...(outside ? { notValidAt: outside.has(h.id) } : {}) })),
    // A text match has no literal-only reading: unknown, not false (review pass 6).
    facts: r.vectorFailed?.matched === "text" ? { ...factsOf(data[0])!, literalOnly: null } : factsOf(data[0]),
    window: data[0].window ?? null,
    priority,
    ...failed,
    ...(leftOut ? { leftOut } : {}),
    ...(validAt ? { validAt } : {}),
  });
}

export type KeywordHit = Pick<ThoughtKeywordMatch, "id" | "content" | "metadata" | "created_at" | "occurrences"> & { supersededBy: string | null } & ReturnType<typeof windowLabel> & ReturnType<typeof claimedLabel> & ReturnType<typeof relationsLabel> & ReturnType<typeof priorityLabel> & ReturnType<typeof settledLabel>;
export type KeywordResult = { query: string; offset: number; total: number | null; hits: KeywordHit[] };

export async function searchThoughtsKeyword(ctx: Ctx, principal: Principal, input: Input<"search_thoughts_keyword">): Promise<Outcome<KeywordResult>> {
  const { query, limit, offset, min_trust } = input;
  const f = searchFilter(input);
  if ("refusal" in f) return refuse(f.refusal);
  // The one search op, keyword arm (SMD-1490): no gate (a keyword search
  // embeds nothing, so nothing leaves the box), the filter applied inside
  // the scan, and — new since SMD-1490 — a query_log row written with
  // arm='keyword' (034 logged only the semantic path).
  const { rows } = await runSearch(ctx, principal, { tool: "search_thoughts_keyword", arm: "keyword", query, limit, offset, filter: f.filter, minTrust: min_trust });
  const store = rows.length ? await ctx.store() : null;
  // SMD-2011 PR 2a: each hit's valid window too; SMD-5664: and the newest thought that supersedes it, as list_thoughts reads it.
  const [claimed, related, prioritised, settled, windows, superseded] = store ? await Promise.all([claimedOf(store, principal, rows), relationsOf(store, rows), priorityOf(store, rows), settledOnPage(store, rows), windowsOf(store, rows), newestSuperseders(store, rows.map((t) => t.id))]) : [{}, {}, {}, {}, {}, {} as Record<string, string>];
  return ok({
    query,
    offset,
    // The whole match set, not the page: every row carries it. An empty first page is none; an empty later page (an offset past the end) says nothing of the set, so null (review pass 6).
    total: rows.length ? rows[0].totalCount : offset === 0 ? 0 : null,
    hits: rows.map((t) => ({ id: t.id, content: t.content, metadata: t.metadata, created_at: t.created_at, occurrences: t.occurrences, supersededBy: superseded[t.id] ?? null, ...windowLabel(windows, t.id), ...claimedLabel(claimed, t.id), ...relationsLabel(related, t.id), ...priorityLabel(prioritised, t.id), ...settledLabel(settled, t.id) })),
  });
}

// ── list_thoughts and list_supersession_proposals ────────────────────────────

export type ListedThought = ThoughtListItem & { supersededBy: string | null; notValidAt?: boolean } & ReturnType<typeof versionLabel> & ReturnType<typeof windowLabel> & ReturnType<typeof claimedLabel> & ReturnType<typeof relationsLabel> & ReturnType<typeof priorityLabel> & ReturnType<typeof settledLabel>;
/** A page (SMD-2995): the thoughts, the sort they are in, and the cursor for the next page — null when no more follow. */
export type ListThoughtsResult = { thoughts: ListedThought[]; sort: ListSort; cursor: string | null; leftOut?: LeftOut; validAt?: ValidAtRead };

export async function listThoughts(ctx: Ctx, principal: Principal, { limit, type, topic, person, days, said_by, actor, min_trust, has_metadata, sort, after, eligible, valid_now, valid_at }: Input<"list_thoughts">): Promise<Outcome<ListThoughtsResult>> {
  // SMD-2011 PR 2b: the valid instant, as search_thoughts takes it.
  const at = validInstant(valid_at, valid_now);
  // SMD-2995: the cursor is decided here, before any call: a string that is no
  // cursor of this tool's, or one made under the other sort, is refused, the
  // sort it was made under named so the caller can pass it.
  let from: ListPosition | null = null;
  // An empty or blank `after` is no cursor, refused (review pass 3): taken for the first page, a client sending
  // `after=` at the end of a walk read page one again, forever.
  if (after !== undefined) {
    const c = parseListCursor(after);
    if (!c) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after, reason: "shape" });
    if (c.sort !== sort) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after, reason: "sort", sort: c.sort });
    from = { at: c.at, id: c.id };
  }
  // min_trust (SMD-1724) as the ladder's words at or above it: a containment
  // clause's sibling (no ob1_trust_rank call).
  let page;
  try {
    page = await (await ctx.store()).listThoughts({ limit, type, topic, person, days, saidBy: said_by, actor, trustIn: min_trust === undefined ? undefined : trustAtOrAbove(min_trust), hasMetadata: has_metadata, sort, after: from });
  } catch (e) {
    // A cursor of the right shape whose time Postgres cannot read (review pass 1): the same refusal, not a fault quoting it.
    if (e instanceof ListCursorRefused && after !== undefined) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after, reason: "shape" });
    throw e;
  }
  const cursor = page.next ? listCursor(sort, page.next.at, page.next.id) : null;
  // SMD-3900 PR 3: under the eligible mode the page leaves out what the rule leaves out; the cursor is the page's as
  // read, so the walk goes on past the thoughts it left out, and a page may be short, or empty with a cursor.
  let rows = page.thoughts;
  let leftOut: LeftOut | undefined;
  // SMD-2011 PR 2b: valid_now leaves out of the page what did not hold at the instant, before the eligible rule, the
  // cursor the page's as read; valid_at alone marks the page below. The windows read here label it.
  let windows: Record<string, ThoughtWindow> | null = null;
  let validAt: ValidAtRead | undefined;
  if (valid_now && at !== null) {
    if (rows.length) {
      windows = await windowsFor(await ctx.store(), rows);
      const split = splitByWindow(rows, windows, at);
      validAt = { at, read: rows.length, hidden: split.outside.length };
      rows = split.holding;
    } else validAt = { at, read: 0, hidden: 0 };
  }
  if (eligible) {
    const judged = rows.length ? keepEligible(rows, await eligibilityAmong(await ctx.store(), rows.map((t) => t.id))) : { kept: rows, leftOut: { read: 0, kept: 0, total: 0, reasons: [] } };
    rows = judged.kept;
    leftOut = judged.leftOut;
  }
  if (at !== null && !valid_now && !rows.length) validAt = { at, read: 0, notValidAt: 0 };
  const mode = { ...(leftOut ? { leftOut } : {}), ...(validAt ? { validAt } : {}) };
  if (!rows.length) return ok({ thoughts: [], sort, cursor, ...mode });
  // 025 (SMD-1253): mark the listed thoughts a newer thought supersedes,
  // and name the replacement — the same label search_thoughts prints.
  const store = await ctx.store();
  // SMD-3900 PR 2: and the version each was read at. SMD-2011 PR 2a: and its valid window.
  const [superseded, claimed, related, prioritised, settled, versions, pageWindows] = await Promise.all([store.supersededAmong(rows.map((t) => t.id)), claimedOf(store, principal, rows), relationsOf(store, rows), priorityOf(store, rows), settledOnPage(store, rows), versionsOf(store, rows),
    windows ?? (at !== null ? windowsFor(store, rows) : windowsOf(store, rows))]);
  // SMD-2011 PR 2b: valid_at alone marks each thought that did not hold then.
  let outside: Set<string> | null = null;
  if (at !== null && !valid_now) {
    const split = splitByWindow(rows, pageWindows!, at);
    outside = new Set(split.outside.map((t) => t.id));
    mode.validAt = { at, read: rows.length, notValidAt: outside.size };
  }
  return ok({ thoughts: rows.map((t) => ({ ...t, supersededBy: superseded[t.id] ?? null, ...(outside ? { notValidAt: outside.has(t.id) } : {}), ...versionLabel(versions, t.id), ...windowLabel(pageWindows, t.id), ...claimedLabel(claimed, t.id), ...relationsLabel(related, t.id), ...priorityLabel(prioritised, t.id), ...settledLabel(settled, t.id) })), sort, cursor, ...mode });
}

/**
 * A page of the queue (SMD-3249): `cursor` the next page's `after` while more follow, else null; `remaining` how many
 * follow this page; `pastCursor` whether this page followed a cursor, so an empty one is said as the walk's end, not
 * an empty queue (review pass 1; review pass 2: named apart from the input's `after`, the cursor itself).
 */
export type ProposalsResult = {
  status: Input<"list_supersession_proposals">["status"]; lineage?: boolean; judgeKey?: string; proposals: SupersessionProposal[]; cursor: string | null; remaining: number; pastCursor: boolean;
  /** Whether the decided rows' reviewers were read: false when the page lists a decided row on a brain short of 114 (SMD-3338). */
  reviewersRead: boolean;
};

export async function listSupersessionProposals(ctx: Ctx, _principal: Principal, { status, limit, lineage, judge_key: judgeKey, after }: Input<"list_supersession_proposals">): Promise<Outcome<ProposalsResult>> {
  // SMD-3249: `after` is a cursor a page ended with — one of this listing's, read before the store sees it; list_thoughts'
  // shape and refusal (SMD-2995). It carries the selection it was made under, and one passed with other filters is
  // refused, as list_thoughts' made under the other sort is (review pass 1: it started this listing at a place in
  // another, and the rows above that place were skipped without a word).
  const selection: ProposalSelection = { status, lineage: lineage ?? null, judgeKey: judgeKey ?? null };
  const position = after === undefined ? undefined : parseProposalCursor(after);
  if (position === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after!, reason: "shape" });
  if (position && !sameSelection(position.selection, selection)) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after!, reason: "filters", made: position.selection });
  let page;
  try {
    // SMD-3248: judge_key selects one pass, in the SQL (109), so the cap counts its rows alone.
    page = await (await ctx.store()).listSupersessionProposals({ status: status === "all" ? null : status, limit, ...(lineage === undefined ? {} : { lineage }), ...(judgeKey === undefined ? {} : { judgeKey }), ...(position ? { after: { confidence: position.confidence, judgedAt: position.judgedAt, id: position.id } } : {}) });
  } catch (e) {
    if (e instanceof ListCursorRefused && after !== undefined) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after, reason: "shape" });
    throw e;
  }
  const cursor = page.next ? proposalCursor(selection, page.next.confidence, page.next.judgedAt, page.next.id) : null;
  return ok({ status, ...(lineage === undefined ? {} : { lineage }), ...(judgeKey === undefined ? {} : { judgeKey }), proposals: page.proposals, cursor, remaining: page.remaining, pastCursor: position !== undefined, reviewersRead: page.reviewersRead });
}

/**
 * A page of the settled parts (SMD-4446 PR 3a): `cursor` the next page's `after` while more follow, else null;
 * `remaining` how many follow this page; `pastCursor` whether this page followed a cursor, so an empty one is said as
 * the walk's end, not an empty queue (the proposals' listing's shape, SMD-3249).
 */
export type PartsResult = { status: Input<"list_settled_parts">["status"]; judgeKey?: string; parts: SettledPart[]; cursor: string | null; remaining: number; pastCursor: boolean };

export async function listSettledParts(ctx: Ctx, _principal: Principal, { status, limit, judge_key: judgeKey, after }: Input<"list_settled_parts">): Promise<Outcome<PartsResult>> {
  // `after` is a cursor a page of this listing ended with, read before the store sees it. It carries the selection it
  // was made under, and one passed with other filters is refused rather than read as a place in another selection
  // (list_supersession_proposals' rule, SMD-3249).
  const selection: PartSelection = { list: "parts", status, judgeKey: judgeKey ?? null };
  const position = after === undefined ? undefined : parsePartsCursor(after);
  if (position === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after!, reason: "shape" });
  if (position && !samePartSelection(position.selection, selection)) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after!, reason: "filters", made: position.selection });
  let page;
  try {
    page = await (await ctx.store()).listSettledParts({ status: status === "all" ? null : status, limit, ...(judgeKey === undefined ? {} : { judgeKey }), ...(position ? { after: { judgedAt: position.judgedAt, id: position.id } } : {}) });
  } catch (e) {
    // A cursor of the right shape whose time Postgres cannot read: the same refusal, not a fault quoting it.
    if (e instanceof ListCursorRefused && after !== undefined) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after, reason: "shape" });
    throw e;
  }
  const cursor = page.next ? partsCursor(selection, page.next.judgedAt, page.next.id) : null;
  return ok({ status, ...(judgeKey === undefined ? {} : { judgeKey }), parts: page.parts, cursor, remaining: page.remaining, pastCursor: position !== undefined });
}

// ── thought_stats and thought_changes ────────────────────────────────────────

export async function thoughtStats(ctx: Ctx, _principal: Principal, _input: Input<"thought_stats">): Promise<Outcome<ThoughtStats>> {
  // The store aggregates: migration 024's thought_stats_summary() over the
  // whole corpus in one statement — the total, the date range, and the count
  // maps, plus how many rows the breakdowns cover. (See store.ts:ThoughtStats.)
  return ok(await (await ctx.store()).statsSummary());
}

// thought_changes's `since`, and list_logged_searches's (its time arm): its own module, which imports no package, so
// db/tier.ts reads --since by the same rule without reaching zod through this file (SMD-2280 PR 2b review pass 2).
export { parseSince };

export type ChangesResult = {
  /** The page, oldest first. */
  changes: AuditChange[];
  /** Whether more changes follow the page (bounded) or precede it (unbounded). */
  more: boolean;
  /** Bounded — from a time or a cursor — pages forward; unbounded is the newest changes. */
  bounded: boolean;
  since: string | null;
  after: string | null;
  /** The writer asked for, trimmed; null for every writer. */
  agent: string | null;
  /** The writer left out (others_only: the caller's own key); null for none. */
  notAgent: string | null;
  /** The kinds of change asked for, deduplicated; null for every kind. */
  actions: AuditChange["action"][] | null;
  /** The `since` that continues from here: the last change's id, or on an empty page the cursor that was passed (the text says keep it; review pass 6); null for an empty page with no cursor. */
  cursor: string | null;
};

export async function thoughtChanges(ctx: Ctx, principal: Principal, { since, others_only, agent, actions, limit }: Input<"thought_changes">): Promise<Outcome<ChangesResult>> {
  // `since` is decided here, before any call: a uuid is a cursor, anything
  // else must read as a time, and a word that is neither is refused naming
  // both forms rather than surfacing as a Postgres cast error.
  const start = parseSince(since);
  if ("refused" in start) return refuse({ code: "REFUSED_SINCE", retryable: false, value: start.refused });
  const name = agent?.trim() || null;
  const notAgent = others_only ? principal.name : null;
  const kinds = actions?.length ? [...new Set(actions)] : null;
  // Bounded — from a time or a cursor — the function pages forward; with
  // no bound it returns the newest rows.
  const bounded = start.since !== null || start.after !== null;
  // One more than shown, so the reply can say whether more follow
  // without a count query; the function caps at 201.
  const rows = await (await ctx.store()).listChanges({
    since: start.since,
    after: start.after,
    agent: name,
    notAgent,
    actions: kinds,
    limit: limit + 1,
  });
  const more = rows.length > limit;
  // Forward from a bound the extra row is the NEWEST, past the page; with
  // no bound the function returns the newest limit+1 oldest first, so the
  // extra row is the OLDEST — slicing the same end would drop the latest
  // change, the one a resumer most needs (caught: cold-read, pass 1).
  const shown = !more ? rows : bounded ? rows.slice(0, limit) : rows.slice(1);
  return ok({
    changes: shown, more, bounded, since: start.since, after: start.after, agent: name, notAgent, actions: kinds,
    cursor: shown.length ? shown[shown.length - 1].id : start.after,
  });
}

// ── list_thought_ids, list_logged_searches, worker_status ────────────────────

export async function listThoughtIds(ctx: Ctx, _principal: Principal, { limit, after }: Input<"list_thought_ids">): Promise<Outcome<ThoughtIdPage>> {
  if (after !== undefined && !UUID_RE.test(after)) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after });
  return ok(await (await ctx.store()).listThoughtIds({ limit, after: after ?? null }));
}

/**
 * list_logged_searches: a window of query_log's searches. Whose is the database's to say by the key's agent id
 * (SMD-5056): an operator's key reads every key's, any other only its own, and the page's `keys` says which. Without
 * the agent id it can tell neither, so the registry's absence is refused (LOGGED_SEARCHES_UNATTRIBUTED) rather than
 * answered with a page that holds none of the caller's searches; a principal with none by design owns no row.
 */
export async function listLoggedSearches(ctx: Ctx, principal: Principal, { since, limit }: Input<"list_logged_searches">): Promise<Outcome<LoggedSearchPage, "REFUSED_SINCE" | "LOGGED_SEARCHES_UNATTRIBUTED">> {
  // thought_changes's reading of a time (parseSince), its cursor arm excepted: Date.parse took `1` and `Oct 23`, which
  // Postgres's timestamptz does not, so they reached the store as its 500 (SMD-2280 PR 2b review pass 1); a clock with
  // no zone, read in the database's, is refused here as there. A change-feed cursor names no time of this log.
  const start = since === undefined ? { since: null, after: null } : parseSince(since);
  if ("refused" in start || start.after !== null) return refuse({ code: "REFUSED_SINCE", retryable: false, value: (since ?? "").trim() });
  const away = unattributedAs("LOGGED_SEARCHES_UNATTRIBUTED", principal);
  if (away) return away;
  return ok(await (await ctx.store()).listLoggedSearches({ since: start.since, limit, caller: principal.agentId ?? null }));
}

/** The pools, under a key: a JSON result is an object (an array is wrapped by the MCP wire codec, SEP-2106). */
export type WorkerStatusResult = { pools: WorkerStatusRow[] };

export async function workerStatus(ctx: Ctx, _principal: Principal, _input: Input<"worker_status">): Promise<Outcome<WorkerStatusResult>> {
  return ok({ pools: await (await ctx.store()).workerStatus() });
}

// ── task_status (SMD-3476 PR 3) ──────────────────────────────────────────────

/** Each of the brain's tasks in one word, from the heartbeat rows: the status surface (brain-info.ts's taskStates), which brain_info and preflight read too. */
export async function taskStatus(ctx: Ctx, _principal: Principal, _input: Input<"task_status">): Promise<Outcome<TaskStatusResult>> {
  return ok(taskStates(await (await ctx.store()).heartbeats()));
}

// ── brain_info ───────────────────────────────────────────────────────────────

// The two surfaces' deadlines are deadlines.ts's, which imports nothing, so a
// server that only asks holds its keyed checks to them (SMD-2287).
export { HEALTH_DEADLINE_MS, BRAIN_INFO_TOOL_DEADLINE_MS };
export type BrainInfoSurface = "health" | "tool";
const SURFACES: Record<BrainInfoSurface, { deadlineMs: number; opts: ReadOptions }> = {
  health: { deadlineMs: HEALTH_DEADLINE_MS, opts: { statementTimeoutMs: 800, lockTimeoutMs: 300 } },
  tool: { deadlineMs: BRAIN_INFO_TOOL_DEADLINE_MS, opts: {} },
};

// What this brain is (SMD-2041): the server's own facts beside the database's,
// one read under the brain_info tool and the keyed /health body.
function serverFacts(ctx: Ctx): ServerFacts {
  const cfg = ctx.embedConfig();
  return {
    version: BRAIN_VERSION,
    releaseRange: RELEASE_RANGE,
    latestMigration: LATEST_MIGRATION,
    commit: ctx.env().OB1_GIT_SHA || "unknown",
    store: storeKind(ctx.env()),
    tier: ctx.env().OB1_TIER || null,
    embedding: { model: cfg.embeddingModel, dim: cfg.embeddingDim },
    provider: { ...ctx.providerHealth.state(), reprobeS: ctx.reprobeS, reprobeByCall: ctx.reprobeByCall },
  };
}

/**
 * The brain-info read for one surface. One read in flight per surface, so
 * concurrent callers share one pool connection rather than taking one each
 * (forty probes against a locked table once held the pool). Keyed by surface,
 * so a probe never gets the tool's deadline and ceilings. Released when the
 * answer settles: an abandoned read finishes its last statement within its
 * ceiling (800 ms for health) beside the next caller's, and a read hung on a
 * half-open connection pins nothing. brainInfo never raises: a database that
 * cannot answer is a field of the record.
 *
 * Shared per store instance, not per core (review passes 2–3): the reads in
 * flight are keyed by the store a core's reader resolves to, so a second core
 * in the same process (the REST core beside the MCP one, SMD-2284) joins the
 * first's read whatever reader it was handed — `db`, `() => db()` — rather
 * than taking a pool connection of its own. A process has one environment, so
 * the joined read's server facts are the joiner's too. A store that cannot be
 * built has no instance to key on; its read runs alone, and the record says
 * why the database could not answer.
 */
const INFLIGHT = new WeakMap<object, Map<BrainInfoSurface, Promise<BrainInfo>>>();
export function brainInfoReader(ctx: Ctx): (surface: BrainInfoSurface) => Promise<BrainInfo> {
  return async (surface) => {
    const { deadlineMs, opts } = SURFACES[surface];
    const read = () => readBrain(serverFacts(ctx), async (progress) => (await ctx.store()).databaseFacts(opts, progress), deadlineMs);
    const store = await ctx.store().catch(() => null);
    if (!store) return read();
    const inflight = INFLIGHT.get(store) ?? new Map<BrainInfoSurface, Promise<BrainInfo>>();
    INFLIGHT.set(store, inflight);
    const shared = inflight.get(surface);
    if (shared) return shared;
    const answer = read().finally(() => { if (inflight.get(surface) === answer) inflight.delete(surface); });
    inflight.set(surface, answer);
    return answer;
  };
}

// ── job_status and scan_thoughts (SMD-2273) ──────────────────────────────────

export async function jobStatus(_ctx: Ctx, principal: Principal, { job_id }: Input<"job_status">): Promise<Outcome<PublicJob>> {
  // Ownership-scoped: a job is visible only to the key that started it, so a
  // wrong id or another key's job reads as not found.
  const job = await readJob(principal, job_id);
  return job ? ok(job) : refuse({ code: "NOT_FOUND", retryable: false, id: job_id });
}

/**
 * The reference async job: a bounded, paged scan of the corpus that returns a
 * job HANDLE at once. It walks pageThoughtMeta in pages up to `limit`,
 * tallying metadata coverage and a breakdown by type, reporting progress per
 * page. `track` wraps the detached run so the server's stop waits for it.
 */
export async function scanThoughts(ctx: Ctx, principal: Principal, { limit }: Input<"scan_thoughts">, opts: Pick<StartJobOptions, "track"> = {}): Promise<Outcome<JobHandle>> {
  const cap = Math.min(limit ?? SCAN_DEFAULT, SCAN_MAX);
  return ok(startJob(principal, "scan_thoughts", async (job) => {
    const store = await ctx.store();
    const total = Math.min(await store.countThoughts(), cap);
    let scanned = 0;
    let withCreatedAt = 0;
    const byType: Record<string, number> = {};
    const PAGE = 200;
    for (let offset = 0; offset < total; offset += PAGE) {
      if (job.signal.aborted) break;
      const page = await store.pageThoughtMeta(offset, Math.min(PAGE, total - offset));
      if (page.length === 0) break;
      for (const row of page) {
        scanned++;
        if (row.created_at !== null) withCreatedAt++;
        const type = typeof row.metadata.type === "string" ? row.metadata.type : "(none)";
        byType[type] = (byType[type] ?? 0) + 1;
      }
      job.progress(scanned, total);
    }
    return { scanned, total, withCreatedAt, byType };
  }, { track: opts.track }));
}
