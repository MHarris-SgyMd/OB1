#!/usr/bin/env bun
/**
 * brain-compare.ts — one "how do these two brains differ" call (SMD-2109).
 *
 * SMD-1806 runs Daemonic Brain as three brains (stable, canary, working) over
 * one corpus, each its own stack on its own port since SMD-2872. That only pays
 * off if you can answer, in one step, "are these two telling me the same thing,
 * and if not, why?" — version, migration, corpus freshness, retrieval. The
 * pieces existed and nothing composed them: brain_info (SMD-2041) reports ONE
 * brain; tier.ts --diff (slice 2) is the merge-time replay path, not "point
 * these two live brains at each other now". A 2026-09-24 grooming session built
 * the comparison by hand — two searches, a stats compare, manual staleness
 * reasoning — and only then noticed the canary's corpus was frozen a day behind
 * (407 vs 597 thoughts) and still calling two started tickets Backlog.
 *
 *   bun db/tier.ts --compare <a> <b> [--replay --queries-file <path>] [--json]
 *
 * A brain reference <a>/<b> is either an http(s):// base URL (its read key from
 * --a-key/--b-key, OB1_COMPARE_KEY, or the URL's own ?key=; labelled by host and
 * path, since two tiers share an origin), or a Claude Code MCP
 * connector NAME (open-brain, open-brain-canary) resolved through `claude mcp get`
 * — the same base URL and x-brain-key an operator already registered. Either way
 * the compare reaches each brain the way a client does: as ONE HTTP process by URL
 * (CLAUDE.md), with a read key, never Postgres, and never prints a key. The default
 * compare writes nothing (a keyed GET /health and the read-only thought_stats).
 * `--replay` issues REAL searches, which a brain running with OB1_QUERY_LOG=on
 * records in query_log — telemetry (migration 034), never the thoughts corpus —
 * exactly as any client's search does; the retrieval section says so.
 *
 * What it reads and why it is HTTP, not SQL:
 *   • Identity — the keyed GET /health body is the whole brain_info record as JSON
 *     (version, commit, tier, releaseRange, the tree's latest migration against the
 *     ledger's highest, schema version, embedding, pgvector, counts, size; beside it
 *     the server's `oauth` view, SMD-2382, and the MCP server's `listen`, its count
 *     of listen streams, SMD-4458, neither of which compare reads). version
 *     and commit are the server PROCESS's build facts, in no database — only the
 *     running brain can say them, so identity is an HTTP read by nature.
 *   • Freshness — counts.thoughts and the migration delta come from that same body
 *     (machine-readable); newest capture is read best-effort from thought_stats.
 *   • Id set — list_thought_ids (SMD-2244) enumerates each corpus's ids, id-only,
 *     with a first-page md5 digest that lets an identical pair skip enumeration;
 *     the two sets are diffed for the EXACT "which thoughts one holds and the other
 *     does not", not the thought-count stand-in the count line still shows.
 *   • Retrieval — the two search tools, called against both brains over the same
 *     queries, their returned ids diffed. The VECTOR arm needs no model here: the
 *     brain embeds the query server-side, so search_thoughts (hybrid) replays it.
 *     The query set is supplied (--query/--queries-file) or drawn from a brain's own
 *     log (--from-log, via list_logged_searches, SMD-2245) — each logged search on
 *     the arm that ran it, `current` as search_thoughts with prefer_current (059,
 *     SMD-2255).
 *
 * All three of SMD-2109's once-deferred limits are now closed over the read surface:
 * the EXACT id-set difference rides list_thought_ids (SMD-2244), a replay sourced
 * from a brain's own query_log rides list_logged_searches (SMD-2245), and the
 * board-sync watermark (max metadata.linear_updated_at) rides the keyed /health
 * record the identity is read from (SMD-2261) — the one signal that catches a brain
 * that missed the board's status moves, which change no count, no newest capture
 * and no migration.
 *
 * Until SMD-2037 lands, a refreshed brain runs at pgvector's default HNSW scan
 * settings, so a hybrid-arm difference here can be GUC-induced rather than a real
 * corpus delta; the retrieval section says so.
 */

import type { BrainInfo } from "../server-portable/brain-info.ts";
import { splitUserinfo } from "../server-portable/embed.ts";

// ---------------------------------------------------------------------------
// Reaching a brain — a reference resolves to a base URL and a read key.
// ---------------------------------------------------------------------------

/** A brain the caller can reach: where it is, the key to read it, and the name to print (never the key). */
export interface BrainEndpoint {
  /** The label shown in the report — the connector name, or the URL's host and path. */
  label: string;
  /** The MCP base URL, no trailing slash, no ?key= (the key rides a header) and no userinfo. */
  base: string;
  /** The read key sent as x-brain-key; never printed. */
  key: string;
  /** The URL's user and password as a Basic credential, for a front before the brain: sent beside the key, on every Bun (SMD-2894). */
  basic?: string;
}

/** Strip a trailing slash (or several) so `${base}/` is exactly one — the shape the POST route wants. */
export function trimBase(url: string): string {
  let u = url;
  while (u.endsWith("/")) u = u.slice(0, -1);
  return u;
}

/**
 * Split a `?key=` off a URL: the base with the query cleared and trailing slashes
 * trimmed, and the key it carried. Null for an unparseable URL. The key travels as
 * a header, never on the POST/GET target a proxy would log — the one normalization
 * both the URL and the connector paths use (boyscout: it was inline in each). A
 * user and password come off too, by embed.ts's splitUserinfo (which says why), and
 * go as `basic` (SMD-2894).
 */
export function splitKeyFromUrl(url: string): { base: string; urlKey: string | undefined; basic?: string } | null {
  try {
    const u = new URL(url);
    const urlKey = u.searchParams.get("key") ?? undefined;
    u.search = "";
    const { base, basic } = splitUserinfo(trimBase(u.toString()));
    return { base, urlKey, basic };
  } catch {
    return null;
  }
}

/** The verb a reference was given to and its key flags, for the messages: --compare's, or tier.ts --diff's (SMD-2875). */
export interface AskedBy {
  verb: string;
  keys: string;
}
const COMPARE_ASKS: AskedBy = { verb: "--compare", keys: "--a-key/--b-key" };

/**
 * A reference is a URL or a connector name. A URL carries its key in --*-key, the
 * env, or its own ?key= (which is then taken OFF the base — the key travels as a
 * header, and a ?key= on the POST target would be logged by every proxy). A name
 * is resolved by `claude mcp get`, whose output carries the URL and the header;
 * that output also prints the key, so this reads only the two lines it needs and
 * returns the key without ever putting it in a message.
 */
export async function resolveBrain(ref: string, keyArg: string | undefined, envKey: string | undefined, how: AskedBy = COMPARE_ASKS): Promise<BrainEndpoint> {
  if (/^https?:\/\//i.test(ref)) {
    const parsed = splitKeyFromUrl(ref);
    // Never echo the raw ref: an invalid URL cannot be parsed to strip a ?key=, so
    // show only the part before any query string (review pass 2 — a key-safety tidy
    // in already-merged code, reachable via --a/--b too).
    // Neither a ?key= nor a user and password in it is echoed (review pass 4:
    // `http://u:pw@bad host/mcp`). The userinfo is cut to the last @ first, so
    // a password holding a raw ? or / cannot end the cut early (pass 5).
    if (!parsed) throw new Error(`${how.verb}: ${JSON.stringify(ref.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@]*@/i, "$1…@").split("?")[0])} is not a valid URL.`);
    // Host and path: two brains on one origin differ only in the path (/mcp
    // against /canary/mcp, as the tiers did from SMD-2294 until SMD-2878), and a
    // host alone would label both alike.
    const at = new URL(parsed.base);
    const label = at.host + (at.pathname === "/" ? "" : at.pathname);
    const key = keyArg ?? parsed.urlKey ?? envKey;
    if (!key) throw new Error(`${how.verb}: no read key for ${label}. Pass ${how.keys}, set OB1_COMPARE_KEY, or put it in the URL as ?key=.`);
    return { label, base: parsed.base, key, basic: parsed.basic };
  }
  // A connector name — resolve it the way canary.sh does, reading the URL and the
  // x-brain-key header out of `claude mcp get`, and echoing neither back.
  return resolveConnector(ref, keyArg, envKey, how);
}

/** Read a connector's base URL and key from `claude mcp get <name>` — its key is used, never printed. */
export async function resolveConnector(name: string, keyArg: string | undefined, envKey: string | undefined, how: AskedBy = COMPARE_ASKS): Promise<BrainEndpoint> {
  let out: string;
  let code: number;
  try {
    const proc = Bun.spawn(["claude", "mcp", "get", name], { stdout: "pipe", stderr: "pipe" });
    [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  } catch (e) {
    // The binary is not on PATH (ENOENT) — say so, rather than surface a raw spawn
    // error, and point at the URL path that needs no CLI (review pass 3).
    throw new Error(`${how.verb}: the connector-name path needs the Claude CLI (\`claude\`) on PATH to resolve ${JSON.stringify(name)} — pass an http(s):// URL instead. (${(e as Error).message})`);
  }
  if (code !== 0) {
    throw new Error(`${how.verb}: could not resolve the brain named ${JSON.stringify(name)} — \`claude mcp get ${name}\` exited ${code}. Pass an http(s):// URL instead, or register the connector.`);
  }
  // Read the `URL: http://…` line and the `x-brain-key: …` header line; the URL is
  // normalized below (a ?key= split off), never followed or rewritten otherwise.
  const urlLine = out.split("\n").find((l) => /^\s*URL:/i.test(l));
  const url = urlLine?.replace(/^\s*URL:\s*/i, "").trim();
  if (!url) throw new Error(`${how.verb}: \`claude mcp get ${name}\` named no URL.`);
  const headerLine = out.split("\n").find((l) => /x-brain-key:/i.test(l));
  const headerKey = headerLine?.replace(/^.*x-brain-key:\s*/i, "").trim() || undefined;
  // A connector may hold its key as ?key= on the URL rather than a header; split it
  // off the base (which then has /health appended) so the key never rides the POST
  // target a proxy logs — the same normalization the URL path does (review pass 1).
  const parsed = splitKeyFromUrl(url);
  if (!parsed) throw new Error(`${how.verb}: the connector ${JSON.stringify(name)} named an invalid URL.`);
  const key = keyArg ?? headerKey ?? parsed.urlKey ?? envKey;
  if (!key) throw new Error(`${how.verb}: the connector ${JSON.stringify(name)} carries no x-brain-key and none was given. Pass ${how.keys} or set OB1_COMPARE_KEY.`);
  return { label: name, base: parsed.base, key, basic: parsed.basic };
}

// ---------------------------------------------------------------------------
// The MCP-over-HTTP client — a keyed GET /health and a keyed tools/call.
// ---------------------------------------------------------------------------

const HTTP_TIMEOUT_MS = 20_000;

/**
 * fetch with the compare's timeout, rewrapping a network/timeout rejection as the
 * brain's label rather than leaving Bun's raw message (which can name the base URL)
 * to surface (review pass 2). The key rides a header, never the URL, so a rewrapped
 * message carries no key.
 */
async function fetchOrThrow(ep: BrainEndpoint, url: string, init: RequestInit): Promise<Response> {
  try {
    const headers = new Headers(init.headers);
    if (ep.basic) headers.set("authorization", `Basic ${ep.basic}`);
    // No redirect is followed: fetch keeps x-brain-key on a hop to another
    // host (it drops only Authorization), so a redirect would hand the brain's
    // key to wherever it points (SMD-2875 review pass 4).
    return await fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (e) {
    const why = e instanceof Error && e.name === "TimeoutError" ? `no reply within ${HTTP_TIMEOUT_MS} ms` : (e as Error).message;
    throw new Error(`${ep.label}: could not be reached — ${why}`);
  }
}

/** The brain_info record as the keyed GET /health body carries it — the whole BrainInfo, as JSON. */
export async function getBrainInfo(ep: BrainEndpoint): Promise<BrainInfo> {
  const r = await fetchOrThrow(ep, `${ep.base}/health`, {
    headers: { "x-brain-key": ep.key, accept: "application/json" },
  });
  if (!r.ok) throw new Error(`${ep.label}: GET /health → ${r.status} (a read key whose hash is in MCP_ACCESS_KEYS gets the record; without one /health is the bare body "ok").`);
  const text = await r.text();
  if (text.trim() === "ok") throw new Error(`${ep.label}: GET /health returned "ok", not the record — the key was not admitted as a reader (revoked, or hash not in MCP_ACCESS_KEYS).`);
  try {
    return JSON.parse(text) as BrainInfo;
  } catch {
    throw new Error(`${ep.label}: GET /health did not return JSON (${text.slice(0, 80)}).`);
  }
}

/**
 * Call one read tool over MCP. The server answers a POST to the base with either
 * raw JSON or an SSE frame (a `data: {…}` line); no initialize handshake is needed
 * for a keyed tools/call. Returns the concatenated text content, or throws the
 * tool's own error text.
 */
export async function callTool(ep: BrainEndpoint, name: string, args: Record<string, unknown>): Promise<string> {
  return (await callToolReply(ep, name, args)).text;
}

/** callTool's reply with its typed result beside the text, for a reader of a field (SMD-2891). */
export async function callToolReply(ep: BrainEndpoint, name: string, args: Record<string, unknown>): Promise<{ text: string; structured: Record<string, unknown> | undefined }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const r = await fetchOrThrow(ep, `${ep.base}/`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": ep.key },
    body,
  });
  // A non-2xx is infrastructure (a gateway/proxy 404, a 502), not the protocol —
  // classify it as HTTP status, never the body, so a "404 page not found" page can't
  // be read downstream as an absent tool (review pass 2).
  if (!r.ok) throw new Error(`${ep.label}: ${name} → HTTP ${r.status}`);
  const raw = await r.text();
  const msg = unwrapRpc(raw);
  if (!msg) throw new Error(`${ep.label}: ${name} returned no JSON-RPC reply (${raw.slice(0, 80)}).`);
  if (msg.error) throw new Error(`${ep.label}: ${name} refused — ${msg.error.message ?? JSON.stringify(msg.error)}`);
  const result = msg.result;
  if (result?.isError) throw new Error(`${ep.label}: ${name} — ${textOf(result)}`);
  return { text: textOf(result), structured: result?.structuredContent };
}

interface RpcReply { error?: { message?: string }; result?: { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> } }

/** A reply is raw JSON or an SSE stream; take the last `data:`-prefixed (or bare) JSON object. */
export function unwrapRpc(raw: string): RpcReply | null {
  const lines = raw.split("\n").map((l) => l.replace(/^data:\s?/, "").trim()).filter((l) => l.startsWith("{"));
  const last = lines[lines.length - 1];
  if (!last) return null;
  try {
    return JSON.parse(last) as RpcReply;
  } catch {
    return null;
  }
}

/** The text content of a tool result, joined. */
function textOf(result: RpcReply["result"]): string {
  return (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

// ---------------------------------------------------------------------------
// Reading each brain: identity, freshness, and (opt-in) retrieval.
// ---------------------------------------------------------------------------

/** What a brain reports about itself, distilled to what the compare diffs. */
export interface BrainReading {
  label: string;
  info: BrainInfo;
  /** thoughts count from brain_info's database counts, or null when the database did not answer. */
  thoughts: number | null;
  /** The ledger's highest applied migration, or null when unread. */
  highestMigration: number | null;
  /** The tree's last migration the server was built from. */
  latestMigration: number;
  /** Newest capture, best-effort from thought_stats' date range; null when unavailable. */
  newestCapture: string | null;
  /**
   * The board-sync watermark (SMD-2261): the newest Linear updatedAt the brain
   * reflects, an ISO instant; null when no thought carries a usable one — or
   * when it was not read, and then `boardSyncUnread` says why. A high-water
   * mark: the newest board move the brain reflects, not proof it reflects every
   * move before it.
   */
  boardSync: string | null;
  /** Why the watermark was not read (an older server, a read that did not answer); null when it was. */
  boardSyncUnread: string | null;
}

/** The database summary shape brain_info carries when the database answered. */
type DbSummary = Extract<BrainInfo["database"], { counts: unknown }>;
const dbOf = (info: BrainInfo): DbSummary | null => ("error" in info.database ? null : info.database);

/** Read a brain's identity and freshness signals over HTTP. */
export async function readBrain(ep: BrainEndpoint): Promise<BrainReading> {
  const info = await getBrainInfo(ep);
  const db = dbOf(info);
  return {
    label: ep.label,
    info,
    thoughts: db?.counts?.thoughts ?? null,
    highestMigration: db?.highestMigration ?? null,
    latestMigration: info.latestMigration,
    newestCapture: await newestCapture(ep),
    ...boardSyncOf(info),
  };
}

/**
 * The watermark the record carries, or why it does not: a server older than
 * SMD-2261 has no field, a read that did not answer is named in `unread`, and a
 * value that is not the server's ISO instant is not read here either. None of
 * them is "no watermark" — that is a null the record states.
 */
export function boardSyncOf(info: BrainInfo): Pick<BrainReading, "boardSync" | "boardSyncUnread"> {
  const db = dbOf(info);
  if (!db) return { boardSync: null, boardSyncUnread: NO_DATABASE };
  if (!("boardSync" in db)) return { boardSync: null, boardSyncUnread: OLDER_SERVER };
  // The record's reason is one token (timeout, refused, deadline, …); its message, the database's words, stays out of the line.
  if (db.unread?.boardSync) return { boardSync: null, boardSyncUnread: `the brain did not read it: ${UNREAD_REASONS.has(db.unread.boardSync.reason) ? db.unread.boardSync.reason : "error"}` };
  const w: unknown = db.boardSync;
  if (w === null) return { boardSync: null, boardSyncUnread: null };
  if (typeof w !== "string" || !ISO_INSTANT.test(w) || Number.isNaN(Date.parse(w))) return { boardSync: null, boardSyncUnread: "the record's value is not an ISO instant" };
  return { boardSync: w, boardSyncUnread: null };
}

/** Why an older server's watermark is unread — every v1.5.0 peer, so the verdict stays quiet about it. */
export const OLDER_SERVER = "the server is older than SMD-2261";

/** brain-info.ts's UnreadReason, as the record may spell it. */
const UNREAD_REASONS = new Set<string>(["refused", "timeout", "deadline", "invisible", "error"]);

/** Why a watermark is unread when the whole database did not answer — the ledger and the count are unread too, and say so. */
const NO_DATABASE = "the database did not answer";

/** A watermark a server that has the field did not give: a read past the /health deadline, refused, or malformed. */
const boardSyncMissed = (r: BrainReading) => r.boardSyncUnread !== null && r.boardSyncUnread !== OLDER_SERVER && r.boardSyncUnread !== NO_DATABASE;

/** The watermark's one shape, as brain-info.ts's boardSyncValue sends it. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * How b's watermark stands against a's: whole days apart (b − a; negative when b
 * is older), or one side holding none while the other does. Null when either side
 * was not read or both hold none — an unread axis is not a delta. Rounded as
 * captureDaysApart rounds, half a day or more reading as a day, by magnitude so
 * the standing does not depend on which brain is a (Math.round(-0.5) is -0,
 * Math.round(0.5) is 1). It is the gap between the two newest board moves each
 * reflects, not how long a brain has been stale: a canary refreshed after a quiet
 * week reads seven days older the hour the board next moves.
 */
export type BoardSyncDelta = { days: number } | { none: "a" | "b" };
export function boardSyncDelta(a: BrainReading, b: BrainReading): BoardSyncDelta | null {
  if (a.boardSyncUnread !== null || b.boardSyncUnread !== null) return null;
  if (a.boardSync === null && b.boardSync === null) return null;
  if (a.boardSync === null) return { none: "a" };
  if (b.boardSync === null) return { none: "b" };
  const ta = Date.parse(a.boardSync);
  const tb = Date.parse(b.boardSync);
  const d = (tb - ta) / 86_400_000;
  return { days: Math.sign(d) * Math.round(Math.abs(d)) || 0 };
}

/** Whether a board-sync standing is a delta the report and the exit code count. */
const isBoardSyncDelta = (d: BoardSyncDelta | null): boolean => d !== null && ("none" in d || d.days !== 0);

/**
 * Newest capture, read from thought_stats — the one machine-unfriendly read here.
 * The tool renders prose ("Date range: <oldest> → <newest>"), so this is a
 * best-effort parse of the second date and returns null when it cannot, rather
 * than let a format change break the whole compare. The count and migration
 * deltas — the signals the verdict rests on — come from brain_info, not this.
 */
export async function newestCapture(ep: BrainEndpoint): Promise<string | null> {
  try {
    const text = await callTool(ep, "thought_stats", {});
    const m = /Date range:\s*.+?\s*→\s*(.+)/.exec(text);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * The arms a replay knows: keyword and hybrid, and current — search_thoughts
 * with prefer_current (migration 059, SMD-2255), the hybrid with settled and
 * superseded thoughts ranked below current ones.
 */
export type ReplayArm = "keyword" | "hybrid" | "current";

/**
 * The ids a brain returns for one query on one arm, in rank order (parsed from
 * the `ID:` lines). A search the brain answered by exact matches alone,
 * because its embedding provider did not answer (its typed `vectorFailed`,
 * SMD-2891), is that brain failing the search, as it was when such a search
 * was an error: its ids are no ranking to compare, and two brains whose
 * shared provider is down would otherwise read as unmoved (review pass 1).
 */
export async function searchIds(ep: BrainEndpoint, arm: ReplayArm, query: string): Promise<string[]> {
  const tool = arm === "keyword" ? "search_thoughts_keyword" : "search_thoughts";
  const { text, structured } = await callToolReply(ep, tool, arm === "current" ? { query, prefer_current: true } : { query });
  const failed = structured?.vectorFailed;
  if (failed !== undefined && failed !== null) throw new Error(`${ep.label}: ${tool} was answered by exact matches alone — the brain's embedding provider did not answer (${String(failed)})`);
  return parseResultIds(text);
}

/**
 * The result ids of a search reply, in rank order. Each hit is a block that opens
 * `--- Result N (…) ---` and carries `ID: <uuid>` as its FIRST field line (both
 * search tools, SMD-1248). A thought whose content holds its own `ID: <uuid>`
 * line (a memory quoting a search result) would be counted as an extra id by a
 * bare `ID:` match; the header-anchored match is content-safe because the
 * server fences a hit's text (`│ ` before every line, SMD-2483), so no line of
 * it is a header or a field. Before the fence a content line quoting a whole
 * header and its `ID:` line was counted (review pass 1 called this safe), and
 * against a brain from before it — `tier --compare` reads across versions — a
 * quoted header at a line's start still is; the match is held to a line's
 * start, which rules out one mid-line. A "Superseded … ID <id>" marker has no
 * colon and is excluded regardless.
 */
export function parseResultIds(text: string): string[] {
  const ids: string[] = [];
  const re = /^--- Result[^\n]*---\r?\n\s*ID:\s*([0-9a-fA-F-]{36})/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) ids.push(m[1].toLowerCase());
  return ids;
}

// ---------------------------------------------------------------------------
// The corpus id set — the exact id-set difference (SMD-2244).
// ---------------------------------------------------------------------------

/** One page of `list_thought_ids`. */
interface ThoughtIdPage {
  ids: string[];
  total: number;
  /** md5 of all ids (first page, SQL store); null on the PostgREST shim or an empty corpus. */
  digest: string | null;
  cursor: string | null;
}

/** The exact id-set difference between two corpora, or `unavailable` when a brain predates the surface. */
export interface IdDiff {
  equal: boolean;
  /** ids A holds that B does not. */
  onlyA: string[];
  /** ids B holds that A does not. */
  onlyB: string[];
  /** the whole-corpus totals, from each first page. */
  totalA: number;
  totalB: number;
  /** set when a brain does not expose list_thought_ids (older than SMD-2244) — the count stand-in still stands. */
  unavailable?: boolean;
  /** set when the id-set read FAILED for another reason (a timeout, a refusal, a mid-walk error) — the reason. Distinct from `unavailable`: the tool is there, the read did not finish; the rest of the compare still prints. */
  failed?: string;
}

/** A safety bound on the enumeration walk — 10M ids at the 1000-default page. */
const MAX_ID_PAGES = 10_000;

/** Fetch one page of a brain's thought ids. */
async function fetchIdPage(ep: BrainEndpoint, after: string | null): Promise<ThoughtIdPage> {
  const text = await callTool(ep, "list_thought_ids", after ? { after } : {});
  let page: Partial<ThoughtIdPage>;
  try {
    page = JSON.parse(text) as Partial<ThoughtIdPage>;
  } catch {
    throw new Error(`${ep.label}: list_thought_ids did not return JSON (${text.slice(0, 80)}).`);
  }
  // A valid-JSON page whose `ids` is not an array is a broken page, not an empty
  // corpus — throw so it reads as a failure, never a silent "this brain holds
  // nothing" that would report the peer's whole corpus as a difference (review pass 2).
  if (!Array.isArray(page.ids)) throw new Error(`${ep.label}: list_thought_ids returned no ids array.`);
  return {
    ids: page.ids.map(String),
    total: Number(page.total ?? 0),
    digest: page.digest ?? null,
    cursor: page.cursor ?? null,
  };
}

/** Page a brain's whole id set into a Set, starting from an already-read first page. */
async function collectIds(ep: BrainEndpoint, first: ThoughtIdPage): Promise<Set<string>> {
  const set = new Set(first.ids);
  let cursor = first.cursor;
  for (let guard = 0; cursor && guard < MAX_ID_PAGES; guard++) {
    const page = await fetchIdPage(ep, cursor);
    // A cursor that does not advance would page the same rows until the guard and
    // return a partial set read as a real diff — throw so a buggy server reads as a
    // failure, not a wrong answer (review pass 2).
    if (page.cursor === cursor) throw new Error(`${ep.label}: list_thought_ids cursor did not advance past ${cursor.slice(0, 8)}.`);
    for (const id of page.ids) set.add(id);
    cursor = page.cursor;
  }
  return set;
}

/**
 * The exact id-set difference, in one of four shapes. Reads each brain's first
 * page; when both carry a digest and the two match, the corpora are identical and
 * neither is enumerated (the fast path, `equal`). Otherwise both are paged in full
 * and the sets are diffed (`onlyA`/`onlyB`). A brain that does not expose
 * `list_thought_ids` (older than SMD-2244) is `unavailable` — the thought-count
 * stand-in holds. Any other read failure (a refusal, a timeout, a mid-walk error,
 * a short enumeration) is `failed` with its reason. None of the three non-diff
 * shapes aborts the compare: the rest of the report still prints.
 */
export async function corpusIdDiff(a: BrainEndpoint, b: BrainEndpoint): Promise<IdDiff> {
  const blank = (patch: Partial<IdDiff>): IdDiff => ({ equal: false, onlyA: [], onlyB: [], totalA: 0, totalB: 0, ...patch });
  // An unknown tool is an older brain (degrade to unavailable, the count stands in);
  // anything else is a real failure of the read, kept distinct so the wrong cause
  // is never asserted and — crucially — so the rest of the compare still prints
  // (review pass 1). The MCP SDK answers an unregistered tool with `Tool <name> not
  // found` (server/mcp.js); others say "unknown tool"/"method not found". Match those
  // phrasings, NOT a bare "not found" — a proxy's "404 page not found" body is a read
  // failure, not an absent tool, and callTool's r.ok check keeps it out of here (review pass 2).
  const isAbsent = (e: unknown) => /\bunknown tool\b|\btool\b[^]*?\bnot found\b|\bmethod not found\b|\bno such tool\b/i.test((e as Error).message);
  let pa: ThoughtIdPage;
  let pb: ThoughtIdPage;
  try {
    [pa, pb] = await Promise.all([fetchIdPage(a, null), fetchIdPage(b, null)]);
  } catch (e) {
    return isAbsent(e) ? blank({ unavailable: true }) : blank({ failed: (e as Error).message });
  }
  // Equal NON-null digests only: two null digests (the shim, or two empty corpora)
  // must be enumerated, not read as a match.
  if (pa.digest != null && pa.digest === pb.digest) {
    return { equal: true, onlyA: [], onlyB: [], totalA: pa.total, totalB: pb.total };
  }
  // The full walk fails soft too: a mid-enumeration error (a timeout on page 2 of a
  // corpus with hundreds of differing ids) marks the id-set failed rather than
  // aborting the whole compare over its one optional axis (review pass 1).
  try {
    const [setA, setB] = await Promise.all([collectIds(a, pa), collectIds(b, pb)]);
    // The walk must account for the whole corpus the first page counted. Fewer ids
    // than `total` means an incomplete enumeration — a PostgREST db-max-rows below
    // the page size (a short page reads as the last), or a concurrent delete — so
    // fail rather than report a partial set as a real difference (review pass 3).
    if (setA.size < pa.total || setB.size < pb.total) {
      return blank({ failed: `the id enumeration returned fewer ids than the corpus total (${setA.size}/${pa.total}, ${setB.size}/${pb.total}) — a paging limit or a concurrent change; not comparing a partial set`, totalA: pa.total, totalB: pb.total });
    }
    const onlyA = [...setA].filter((id) => !setB.has(id));
    const onlyB = [...setB].filter((id) => !setA.has(id));
    return { equal: onlyA.length === 0 && onlyB.length === 0, onlyA, onlyB, totalA: pa.total, totalB: pb.total };
  } catch (e) {
    return blank({ failed: (e as Error).message, totalA: pa.total, totalB: pb.total });
  }
}

// ---------------------------------------------------------------------------
// The log-sourced replay plan (SMD-2245).
// ---------------------------------------------------------------------------

/**
 * A brain's logged searches, as list_logged_searches returns them. `keys` says whose (SMD-5056): `every` key's for a
 * key the brain's registry classifies operator, only the key's `own` for any other. A brain before SMD-5056 sends
 * none, and its page holds every key's.
 */
interface LoggedSearchPage {
  searches: { query: string; arm: ReplayArm | null }[];
  truncated: boolean;
  keys: "every" | "own";
}

/**
 * Where a log-sourced plan came from, for the report: the brain's label, and, when its key is not the operator's, that
 * the plan holds only that key's own searches (SMD-5056), so a short replay is not read as the brain's whole log.
 */
export const logSource = (label: string, page: Pick<LoggedSearchPage, "keys">): string =>
  page.keys === "own" ? `the log of ${label} (this key's own searches only: a key the brain does not classify operator lists no other key's)` : `the log of ${label}`;

/** Fetch a window of a brain's logged searches — the queries a log-sourced replay draws from. */
export async function fetchLoggedSearches(ep: BrainEndpoint, since: string | null): Promise<LoggedSearchPage> {
  const args: Record<string, unknown> = {};
  if (since) args.since = since;
  const text = await callTool(ep, "list_logged_searches", args);
  let page: Partial<LoggedSearchPage>;
  try {
    page = JSON.parse(text) as Partial<LoggedSearchPage>;
  } catch {
    throw new Error(`${ep.label}: list_logged_searches did not return JSON (${text.slice(0, 80)}).`);
  }
  // A page whose searches are not a list is not an empty log: the caller says it could not read it.
  if (!Array.isArray(page.searches)) throw new Error(`${ep.label}: list_logged_searches returned no list of searches (${text.slice(0, 80)}).`);
  return { searches: page.searches, truncated: page.truncated === true, keys: page.keys === "own" ? "own" : "every" };
}

/**
 * A replay plan from logged searches: each search on the arm that ran it, a
 * null-arm row skipped (pre-045 rows carry no arm, so which one produced the ids
 * is unknown — as the SQL replay skips them), a `literal` row skipped too (106,
 * SMD-2891: answered with no vector, which no brain whose provider answers
 * repeats), an empty query skipped, and identical
 * (query, arm) pairs collapsed so a query logged a hundred times replays once.
 */
export function replayPlanFromLog(searches: { query: string; arm: string | null }[]): ReplayEntry[] {
  const seen = new Set<string>();
  const plan: ReplayEntry[] = [];
  for (const s of searches) {
    if (s.arm !== "keyword" && s.arm !== "hybrid" && s.arm !== "current") continue;
    if (typeof s.query !== "string" || s.query.length === 0) continue;
    const key = `${s.arm}\u0000${s.query}`;
    if (seen.has(key)) continue;
    seen.add(key);
    plan.push({ query: s.query, arm: s.arm });
  }
  return plan;
}

// ---------------------------------------------------------------------------
// The comparison.
// ---------------------------------------------------------------------------

export interface FieldDelta {
  field: string;
  a: string;
  b: string;
}

export interface RetrievalRow {
  query: string;
  arm: ReplayArm;
  a: string[];
  b: string[];
  /** ids b returned that a did not. */
  onlyB: string[];
  /** ids a returned that b did not. */
  onlyA: string[];
  reordered: boolean;
  changed: boolean;
  /** Set when the row could not be compared (a brain refused or failed the query); the reason. A skipped row never counts as changed. */
  skipped?: string;
  /** Set when one brain failed the query and the other answered it: which one failed. Both failing is a plain skip. */
  failedOn?: "a" | "b";
}

export interface Comparison {
  a: BrainReading;
  b: BrainReading;
  /** The identity fields that differ, named. */
  identity: FieldDelta[];
  /** b's ledger highest minus a's — positive means b is ahead, negative behind; null when either is unread. */
  migrationDelta: number | null;
  /** a and b thoughts counts. */
  counts: { a: number | null; b: number | null };
  /** The exact id-set difference (SMD-2244), or unavailable on a brain that predates list_thought_ids. */
  idDiff: IdDiff;
  /** The retrieval rows, when --replay ran; the arms that ran, the replay count, where the queries came from, whether a log source was truncated, and any log-source read failure. */
  retrieval: { rows: RetrievalRow[]; arms: string[]; queries: number; source: string; truncated?: boolean; sourceError?: string } | null;
  /** The one-line verdict. */
  verdict: string;
}

/** How a brain names a field for the identity diff. */
function identityFields(r: BrainReading): Record<string, string> {
  const info = r.info;
  const db = dbOf(info);
  const range = info.releaseRange ? `${info.releaseRange[0]}–${info.releaseRange[1]}` : "none";
  return {
    version: info.version,
    commit: info.commit,
    tier: info.tier ?? "(none)",
    releaseRange: range,
    latestMigration: String(info.latestMigration),
    highestMigration: r.highestMigration === null ? "unread" : String(r.highestMigration),
    schemaVersion: db?.schemaVersion ?? "none",
    "embedding.model": info.embedding.model,
    "embedding.dim": String(info.embedding.dim),
    postgres: db ? db.postgres.split(" ")[0] : "unread",
    // db present but pgvector null is "none" (not installed — the fact the record
    // carries); only a database that did not answer at all is "unread" (review pass 2).
    pgvector: db ? (db.pgvector ? db.pgvector.version : "none") : "unread",
  };
}

/** Compose the two readings into a comparison, optionally replaying a query set. */
/** One entry of a retrieval plan: a query and the arm to replay it on. */
export interface ReplayEntry {
  query: string;
  arm: ReplayArm;
}

export async function compareBrains(
  a: BrainEndpoint,
  b: BrainEndpoint,
  opts: {
    /** A supplied query set (replayed on keyword, plus hybrid when `hybrid`). */
    queries?: string[];
    hybrid?: boolean;
    /** A resolved plan from a brain's log (`--from-log`) — {query, arm} pairs — used in place of `queries`. */
    fromLog?: ReplayEntry[];
    /** Where the plan came from, for the report: "the supplied queries" or "the log of <label>". */
    source?: string;
    /** Whether a `fromLog` source was truncated (more searches in the window than replayed). */
    truncated?: boolean;
    /** Set when a `fromLog` source could not be READ (the source lacks the tool, or is unreachable) — the reason. The rest of the compare still prints, like the id-set path (review pass 1). */
    sourceError?: string;
  } = {},
): Promise<Comparison> {
  const [ra, rb, idDiff] = await Promise.all([readBrain(a), readBrain(b), corpusIdDiff(a, b)]);

  const fa = identityFields(ra);
  const fb = identityFields(rb);
  const identity: FieldDelta[] = [];
  for (const field of Object.keys(fa)) {
    if (fa[field] !== fb[field]) identity.push({ field, a: fa[field], b: fb[field] });
  }

  const migrationDelta =
    ra.highestMigration === null || rb.highestMigration === null ? null : rb.highestMigration - ra.highestMigration;

  // The replay plan — {query, arm} pairs — from a supplied set (each query on the
  // keyword arm, and hybrid when asked) or from a brain's log (each logged search on
  // its OWN arm). One loop replays either against both brains.
  let retrieval: Comparison["retrieval"] = null;
  const suppliedArms: ("keyword" | "hybrid")[] = opts.hybrid ? ["keyword", "hybrid"] : ["keyword"];
  const plan: ReplayEntry[] = opts.fromLog
    ? opts.fromLog
    : (opts.queries ?? []).flatMap((query) => suppliedArms.map((arm) => ({ query, arm })));
  // A `fromLog` source with no rows still reports (so the operator learns the log
  // was empty); a supplied set with no queries means retrieval was not asked.
  if (plan.length || opts.fromLog || opts.sourceError) {
    const rows: RetrievalRow[] = [];
    for (const { query, arm } of plan) {
      // One query a brain refuses (an egress-gated embedding) or fails must not
      // abort the whole compare — mark the row skipped-with-reason and go on,
      // the way newestCapture degrades (review pass 1). When only one brain
      // failed it, that brain is named: the other answered, so the two differ
      // (SMD-2875: a canary whose search broke is a failed gate, not a skip).
      const [ra, rb] = await Promise.allSettled([searchIds(a, arm, query), searchIds(b, arm, query)]);
      if (ra.status === "fulfilled" && rb.status === "fulfilled") {
        rows.push(diffRow(query, arm, ra.value, rb.value));
      } else {
        // A search's error already starts with its brain's label (callTool's).
        const why = (r: PromiseSettledResult<string[]>, ep: BrainEndpoint) => {
          if (r.status !== "rejected") return null;
          const msg = (r.reason as Error).message;
          return msg.startsWith(`${ep.label}:`) ? msg : `${ep.label}: ${msg}`;
        };
        const reason = [why(ra, a), why(rb, b)].filter(Boolean).join("; ");
        const failedOn = ra.status === "fulfilled" ? "b" : rb.status === "fulfilled" ? "a" : undefined;
        rows.push({ query, arm, a: [], b: [], onlyA: [], onlyB: [], reordered: false, changed: false, skipped: reason, ...(failedOn ? { failedOn } : {}) });
      }
    }
    retrieval = { rows, arms: [...new Set(plan.map((p) => p.arm))], queries: plan.length, source: opts.source ?? "the supplied queries", truncated: opts.truncated, sourceError: opts.sourceError };
  }

  return {
    a: ra,
    b: rb,
    identity,
    migrationDelta,
    counts: { a: ra.thoughts, b: rb.thoughts },
    idDiff,
    retrieval,
    verdict: freshnessVerdict(ra, rb, migrationDelta),
  };
}

/** One retrieval row: what b returned against what a returned for the same query and arm. */
export function diffRow(query: string, arm: ReplayArm, a: string[], b: string[]): RetrievalRow {
  const aSet = new Set(a);
  const bSet = new Set(b);
  const onlyB = b.filter((id) => !aSet.has(id));
  const onlyA = a.filter((id) => !bSet.has(id));
  const sameSet = onlyA.length === 0 && onlyB.length === 0;
  const reordered = sameSet && a.join(",") !== b.join(",");
  return { query, arm, a, b, onlyB, onlyA, reordered, changed: onlyA.length > 0 || onlyB.length > 0 || reordered };
}

/**
 * The one-line verdict: current when the two are in lockstep on migration and
 * count, and on the board-sync watermark where both servers have it, else how
 * far b trails or leads a — the "trust or distrust this tier's answer at a
 * glance" line a grooming session reads.
 */
export function freshnessVerdict(a: BrainReading, b: BrainReading, migrationDelta: number | null): string {
  const parts: string[] = [];
  if (migrationDelta !== null && migrationDelta !== 0) {
    const n = Math.abs(migrationDelta);
    parts.push(`${b.label} is ${n} migration${n === 1 ? "" : "s"} ${migrationDelta < 0 ? "behind" : "ahead of"} ${a.label}`);
  }
  const days = captureDaysApart(a.newestCapture, b.newestCapture);
  if (days !== null && Math.abs(days) >= 1) {
    parts.push(`${b.label}'s newest capture is ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ${days < 0 ? "older" : "newer"}`);
  }
  // The board's status moves change no count, capture or migration: a brain that
  // missed a day of them is caught here alone (SMD-2261). Worded as the capture
  // gap is — the watermarks' gap, not a staleness the brain has been in.
  const board = boardSyncDelta(a, b);
  if (board && "none" in board) {
    parts.push(`${board.none === "a" ? a.label : b.label} holds no usable board-sync watermark`);
  } else if (board && board.days !== 0) {
    const n = Math.abs(board.days);
    parts.push(`${b.label}'s board-sync watermark is ${n} day${n === 1 ? "" : "s"} ${board.days < 0 ? "older" : "newer"}`);
  }
  const ca = a.thoughts;
  const cb = b.thoughts;
  if (ca !== null && cb !== null && ca !== cb) {
    parts.push(`${cb.toLocaleString("en-US")} vs ${ca.toLocaleString("en-US")} thoughts`);
  }
  if (parts.length === 0) {
    // "current" is a claim about what was compared: assert it only for the signals
    // that actually answered. A ledger or a count unread on a side is not "same"
    // (review pass 1: it read "same migration and thought count" over two nulls).
    const migKnown = migrationDelta !== null;
    const countsKnown = a.thoughts !== null && b.thoughts !== null;
    // Claimed only over two watermarks compared: none on both sides is not "apart".
    const boardKnown = board !== null && "days" in board;
    // A server that has the field but did not give it (a read that timed out or
    // failed — the last the /health deadline reaches) leaves the one signal this
    // incident shows on unread: not "current" (review pass 2). An older server's
    // absence stays quiet.
    const boardMissed = boardSyncMissed(a) || boardSyncMissed(b);
    if (migKnown && countsKnown && !boardMissed) return `current with each other — same migration and thought count${boardKnown ? ", board-sync watermarks under half a day apart" : ""}.`;
    const unread = [migKnown ? null : "migration ledger", countsKnown ? null : "thought count", boardMissed ? "board-sync watermark" : null].filter((x): x is string => x !== null);
    const named = unread.length > 1 ? `${unread.slice(0, -1).join(", ")} and ${unread.at(-1)}` : unread[0];
    return `no delta on what could be read; ${named} unread, so freshness is not certain.`;
  }
  return parts.join("; ") + ".";
}

/**
 * Whole days between two best-effort capture dates (b − a), or null when either is
 * unparseable. Rounded, not truncated: newestCapture is thought_stats' displayDate,
 * a UTC `YYYY-MM-DD` since SMD-5309 but a local-midnight date on a brain before it,
 * and a day that crosses a DST change is 23 or 25 hours — `trunc(23h)` would read
 * a real one-day drift as zero (review pass 2).
 */
export function captureDaysApart(aDate: string | null, bDate: string | null): number | null {
  if (!aDate || !bDate) return null;
  const ta = Date.parse(aDate);
  const tb = Date.parse(bDate);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return null;
  return Math.round((tb - ta) / 86_400_000);
}

// ---------------------------------------------------------------------------
// Rendering.
// ---------------------------------------------------------------------------

const shortId = (id: string) => id.slice(0, 8);

/** The report as a human table; --json prints the Comparison instead. */
export function renderComparison(c: Comparison): string {
  const lines: string[] = [];
  lines.push(`comparing ${c.a.label} (a) vs ${c.b.label} (b)`);
  lines.push("");

  lines.push("Identity:");
  if (c.identity.length === 0) {
    lines.push("  no delta — version, commit, tier, migrations, schema, embedding and Postgres all match.");
  } else {
    for (const d of c.identity) lines.push(`  ${d.field}: a=${d.a}  b=${d.b}`);
  }

  lines.push("");
  lines.push("Freshness:");
  const ca = c.counts.a;
  const cb = c.counts.b;
  lines.push(`  thoughts: a=${ca === null ? "unread" : ca.toLocaleString("en-US")}  b=${cb === null ? "unread" : cb.toLocaleString("en-US")}`);
  lines.push(`  newest capture: a=${c.a.newestCapture ?? "n/a"}  b=${c.b.newestCapture ?? "n/a"}`);
  lines.push(`  migration ledger: a=${c.a.highestMigration ?? "unread"}  b=${c.b.highestMigration ?? "unread"}`);
  // The exact id-set difference (SMD-2244): which thoughts one holds and the other does not.
  const d = c.idDiff;
  if (d.unavailable) {
    lines.push(`  id-set: unavailable — a brain does not expose list_thought_ids (older than SMD-2244); the thought count above stands in.`);
  } else if (d.failed) {
    lines.push(`  id-set: could not be read — ${d.failed}; the thought count above stands in.`);
  } else if (d.equal) {
    lines.push(`  id-set: identical — both brains hold the same ${d.totalA.toLocaleString("en-US")} thought ids.`);
  } else {
    const ex = (ids: string[]) => (ids.length ? ` (e.g. ${ids.slice(0, 3).map(shortId).join(", ")}${ids.length > 3 ? ", …" : ""})` : "");
    lines.push(`  id-set: ${d.onlyA.length.toLocaleString("en-US")} only in a${ex(d.onlyA)}; ${d.onlyB.length.toLocaleString("en-US")} only in b${ex(d.onlyB)}.`);
  }
  // Why, when a server that has the field did not give it — the verdict's "not certain" (review pass 3).
  const boardSide = (r: BrainReading) => (r.boardSyncUnread === null ? r.boardSync ?? "none" : boardSyncMissed(r) ? `unread (${r.boardSyncUnread})` : "unread");
  lines.push(`  board sync: a=${boardSide(c.a)}  b=${boardSide(c.b)}`);

  lines.push("");
  lines.push("Retrieval:");
  if (!c.retrieval) {
    lines.push("  skipped — pass --replay with --query/--queries-file, or --from-log <brain> to source the queries from a brain's own log.");
  } else if (c.retrieval.sourceError) {
    // A --from-log source that resolved but whose log could not be read.
    lines.push(`  could not read ${c.retrieval.source} — ${c.retrieval.sourceError.replace(/\.$/, "")}; identity and freshness above still compare.`);
  } else if (c.retrieval.queries === 0) {
    // A --from-log source that yielded nothing (OB1_QUERY_LOG off, or an empty window).
    lines.push(`  no queries — ${c.retrieval.source} logged no searches (OB1_QUERY_LOG off, or none in the window).`);
  } else {
    const moved = c.retrieval.rows.filter((r) => r.changed);
    // A row one brain failed and the other answered is a difference, shown
    // apart from the rows both failed (review pass 2).
    const oneSided = c.retrieval.rows.filter((r) => r.failedOn !== undefined);
    const skipped = c.retrieval.rows.filter((r) => r.skipped && r.failedOn === undefined);
    const trunc = c.retrieval.truncated ? " (window truncated — the most recent were replayed)" : "";
    const hybridNote = c.retrieval.arms.includes("hybrid") ? " (hybrid = the vector arm, embedded by each brain; until SMD-2037 a hybrid diff can be HNSW-GUC-induced)" : "";
    // "replays" not "queries": the count is query-arm pairs (a query on two arms is two).
    lines.push(`  arms: ${c.retrieval.arms.join(", ")} over ${c.retrieval.queries} replay${c.retrieval.queries === 1 ? "" : "s"} from ${c.retrieval.source}${trunc}${hybridNote}`);
    lines.push(`  (these are real searches — a brain running OB1_QUERY_LOG=on records them in query_log, telemetry, not the thoughts corpus.)`);
    for (const r of skipped) lines.push(`  ~ [${r.arm}] ${JSON.stringify(r.query.slice(0, 60))}: skipped — ${r.skipped}`);
    for (const r of oneSided) lines.push(`  ✗ [${r.arm}] ${JSON.stringify(r.query.slice(0, 60))}: ${r.failedOn === "a" ? "a failed, b answered" : "b failed, a answered"} — ${r.skipped}`);
    if (oneSided.length > 0 && moved.length === 0) {
      lines.push(`  ${oneSided.length} replay${oneSided.length === 1 ? "" : "s"} failed on one brain and answered on the other — a delta.`);
    } else if (moved.length === 0) {
      // All rows skipped is not "no delta" — nothing was compared (review pass 3).
      const allSkipped = skipped.length > 0 && skipped.length === c.retrieval.rows.length;
      lines.push(allSkipped
        ? skipped.length === 1 ? "  nothing compared — the one replay was skipped." : `  nothing compared — all ${skipped.length} replays were skipped.`
        : `  no delta — b returns the same ids as a for every replay${skipped.length ? ` (${skipped.length} skipped)` : ""}.`);
    } else {
      for (const r of moved) {
        const bits: string[] = [];
        if (r.onlyA.length) bits.push(`only-a ${r.onlyA.map(shortId).join(",")}`);
        if (r.onlyB.length) bits.push(`only-b ${r.onlyB.map(shortId).join(",")}`);
        if (r.reordered) bits.push("reordered");
        lines.push(`  • [${r.arm}] ${JSON.stringify(r.query.slice(0, 60))}: ${bits.join("; ")}`);
      }
    }
  }

  lines.push("");
  lines.push(`Verdict: ${c.verdict}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI — the --compare verb of db/tier.ts dispatches here.
// ---------------------------------------------------------------------------

export interface CompareArgs {
  a: string;
  b: string;
  aKey?: string;
  bKey?: string;
  replay: boolean;
  hybrid: boolean;
  queries: string[];
  /** A brain reference whose logged searches source the replay (--from-log), in place of `queries` (SMD-2245). */
  fromLog?: string;
  /** The window for --from-log's logged searches (ISO-8601). */
  since?: string;
  json: boolean;
}

/** Run --compare end to end: resolve both brains, compare, print. Returns the exit code (1 when anything differs). */
export async function runCompare(args: CompareArgs): Promise<number> {
  const envKey = process.env.OB1_COMPARE_KEY;
  const [a, b] = await Promise.all([
    resolveBrain(args.a, args.aKey, envKey),
    resolveBrain(args.b, args.bKey, envKey),
  ]);
  // The retrieval source, resolved: a supplied query set, or a brain's own log
  // (--from-log), or nothing when --replay was not asked.
  let replayOpts: Parameters<typeof compareBrains>[2] = {};
  if (args.replay) {
    if (args.fromLog) {
      // A bad --from-log ref aborts (a usage error, as a bad --a/--b does); a source
      // that resolves but whose log cannot be READ (an older brain without the tool,
      // an unreachable one) degrades — the id-set/identity/freshness still print
      // (review pass 1). src.label carries no key, so the reason is safe to show.
      const src = await resolveBrain(args.fromLog, undefined, envKey);
      try {
        const page = await fetchLoggedSearches(src, args.since ?? null);
        replayOpts = { fromLog: replayPlanFromLog(page.searches), source: logSource(src.label, page), truncated: page.truncated };
      } catch (e) {
        replayOpts = { fromLog: [], source: `the log of ${src.label}`, sourceError: (e as Error).message };
      }
    } else {
      replayOpts = { queries: args.queries, hybrid: args.hybrid, source: "the supplied queries" };
    }
  }
  const c = await compareBrains(a, b, replayOpts);
  if (args.json) {
    // The endpoints (and their keys) are never in the Comparison — only labels.
    console.log(JSON.stringify(c, null, 2));
  } else {
    console.log(renderComparison(c));
  }
  // The exit code is the gate a script keys on, so every axis the report calls a
  // delta must move it — identity, migration, retrieval AND freshness (a count or a
  // newest-capture difference). A same-migration corpus drift (597 vs 407 thoughts,
  // no new migration — the confidently-stale case this tool exists to catch) has an
  // empty identity and a zero migration delta, and must still exit non-zero
  // (review pass 1: it exited 0 while the verdict printed the count delta).
  const countDelta = c.counts.a !== null && c.counts.b !== null && c.counts.a !== c.counts.b;
  const captureDelta = captureDaysApart(c.a.newestCapture, c.b.newestCapture);
  // An id-set difference is a delta too (a same-count corpus that drifted, SMD-2244).
  // A read that could not be had — `unavailable` (older brain) or `failed` — is not a
  // delta: the count stand-in already spoke and we do not force the gate on an unread axis.
  const idSetDelta = !c.idDiff.unavailable && !c.idDiff.failed && !c.idDiff.equal;
  // Board-sync watermarks half a day or more apart once rounded (SMD-2261), or one
  // side with no usable watermark; a side that did not give it is not a delta.
  const boardDelta = isBoardSyncDelta(boardSyncDelta(c.a, c.b));
  const freshDelta = countDelta || (captureDelta !== null && captureDelta !== 0) || idSetDelta || boardDelta;
  const anyDelta =
    c.identity.length > 0 ||
    (c.migrationDelta ?? 0) !== 0 ||
    freshDelta ||
    (c.retrieval?.rows.some((r) => r.changed || r.failedOn !== undefined) ?? false);
  return anyDelta ? 1 : 0;
}

// ---------------------------------------------------------------------------
// The tier gate — db/tier.ts --replay and --diff (SMD-2875).
// ---------------------------------------------------------------------------

/** --replay and --diff: stable's logged searches replayed on stable and the canary, each over HTTP. */
export interface TierReplayArgs {
  /** Stable: the brain whose logged searches are replayed. */
  from: string;
  /** The canary, replayed beside it. */
  to: string;
  fromKey?: string;
  toKey?: string;
  /** The window for stable's logged searches (ISO-8601). */
  since?: string;
  /** --diff: exit 1 when a ranking moved and 3 when nothing was compared; --replay reports, and both exit 1 on a log not read or a search one brain failed. */
  gate: boolean;
  json: boolean;
}

/**
 * What a log-sourced replay found: `unread` when stable's log could not be
 * read; `failed` when a brain failed a search the other answered (a canary
 * whose search broke must not pass as a skip); `empty` when no search was
 * compared.
 */
export type ReplayVerdict = "moved" | "unmoved" | "empty" | "unread" | "failed";

export function replayVerdict(r: NonNullable<Comparison["retrieval"]>): ReplayVerdict {
  if (r.sourceError) return "unread";
  if (r.rows.some((row) => row.failedOn !== undefined)) return "failed";
  const ran = r.rows.filter((row) => !row.skipped);
  if (ran.length === 0) return "empty";
  return ran.some((row) => row.changed) ? "moved" : "unmoved";
}

/**
 * The gate's lines under the report: the window and the counts, then the
 * verdict in words. A window that compared nothing says why, so --diff's exit
 * 3 is not read as a pass (SMD-2182). `own`: stable listed only the reading
 * key's own searches (SMD-5056), said under the counts, so neither a short
 * replay nor "logged no searches" is read as the brain's whole log.
 */
export function replayGateLines(r: NonNullable<Comparison["retrieval"]>, labels: { stable: string; canary: string }, since: string | undefined, gate: boolean, noArm = 0, literal = 0, own = false): string[] {
  const verdict = replayVerdict(r);
  if (verdict === "unread") return [`nothing replayed: the log of ${labels.stable} could not be read.`];
  const ran = r.rows.filter((row) => !row.skipped);
  // A skip is a search both brains failed; one failed on one brain alone is counted apart (review pass 3).
  const oneSided = r.rows.filter((row) => row.failedOn !== undefined).length;
  const skipped = r.rows.length - ran.length - oneSided;
  // The window as stable's log gives it: --since's, else its most recent page.
  const window = since !== undefined ? `since ${since} (--since)` : `in the most recent page of ${labels.stable}'s log`;
  // Searches are counted once per (query, arm); one logged before migration 045 has no arm to replay on,
  // and one answered by exact literals while the provider was down (arm literal, 106) none a replay can take.
  const apart = [noArm ? `${noArm} more logged with no arm, before migration 045` : "", literal ? `${literal} more answered by exact matches alone while the embedding provider was down (arm literal)` : ""].filter(Boolean);
  const lines = [`replayed ${ran.length} of ${r.queries} distinct logged searches ${window} (${skipped} skipped${oneSided ? `, ${oneSided} failed on one brain` : ""}${apart.length ? `; ${apart.join(", and ")}, not replayed` : ""})`];
  if (own) lines.push(`whose: this key's own searches only — ${labels.stable} lists every key's only to a key it classifies operator; pass the operator's key as --from-key to replay every key's (SMD-5056).`);
  const moved = ran.filter((row) => row.changed).length;
  if (verdict === "failed") {
    const on = (side: "a" | "b") => r.rows.filter((row) => row.failedOn === side).length;
    const parts = [on("b") ? `${labels.canary} failed ${on("b")} that ${labels.stable} answered` : "", on("a") ? `${labels.stable} failed ${on("a")} that ${labels.canary} answered` : ""].filter(Boolean);
    if (moved) lines.push(`what moved: ${moved} of ${ran.length} replayed searches returned different ids (under Retrieval, above).`);
    lines.push(`failed: ${parts.join(", and ")} (under Retrieval, above) — not a pass.`);
  } else if (verdict === "empty") {
    lines.push(r.queries === 0
      ? noArm || literal
        ? `nothing to compare: every search in the window was ${[noArm ? "logged before migration 045, with no arm to replay it on" : "", literal ? "answered by exact matches alone while the embedding provider was down" : ""].filter(Boolean).join(", or ")}.`
        : `nothing to compare: ${labels.stable} logged no searches in the window. A brain logs them only with OB1_QUERY_LOG=on${since !== undefined ? ", and an earlier --since widens the window" : ""}.`
      : "nothing to compare: both brains failed every search in the window.");
  } else if (verdict === "unmoved") {
    const scope = skipped ? `the ${ran.length} replayed (${skipped} skipped, not compared)` : ran.length === 1 ? "the one replayed" : `all ${ran.length} replayed`;
    lines.push(gate ? `what moved: nothing — ${labels.canary} returns ${labels.stable}'s ids on ${scope}.` : `no ranking moved on ${scope}.`);
  } else {
    lines.push(`what moved: ${moved} of ${ran.length} replayed searches returned different ids (under Retrieval, above).`);
  }
  return lines;
}

/**
 * Run --replay or --diff end to end: stable's logged searches, each on the arm
 * that ran it, replayed on both brains as a client searches, the ids diffed.
 * Neither brain's database is reached, and each embeds its own query. Returns
 * the exit code: 1 when stable's log could not be read or a brain failed a
 * search the other answered, and for --diff 1 when a ranking moved, 3 when
 * nothing was compared.
 */
export async function runTierReplay(args: TierReplayArgs): Promise<number> {
  const how: AskedBy = { verb: args.gate ? "--diff" : "--replay", keys: "--from-key/--to-key" };
  const envKey = process.env.OB1_COMPARE_KEY;
  const [stable, canary] = await Promise.all([
    resolveBrain(args.from, args.fromKey, envKey, how),
    resolveBrain(args.to, args.toKey, envKey, how),
  ]);
  let opts: Parameters<typeof compareBrains>[2];
  let noArm = 0, literal = 0, own = false;
  try {
    const page = await fetchLoggedSearches(stable, args.since ?? null);
    opts = { fromLog: replayPlanFromLog(page.searches), source: logSource(stable.label, page), truncated: page.truncated };
    own = page.keys === "own";
    // Distinct, as the plan's own count is: one query logged a hundred times with no arm is one.
    // A query the plan replays on another arm is replayed, not apart (review pass 1).
    const replayed = new Set((opts.fromLog ?? []).map((p) => p.query));
    const distinct = (arm: string | null) => new Set(page.searches.filter((s) => s.arm === arm && typeof s.query === "string" && s.query.length > 0 && !replayed.has(s.query)).map((s) => s.query)).size;
    noArm = distinct(null);
    literal = distinct("literal");
  } catch (e) {
    opts = { fromLog: [], source: `the log of ${stable.label}`, sourceError: (e as Error).message };
  }
  const c = await compareBrains(stable, canary, opts);
  // A plan from a log always reports, an empty one included.
  const retrieval = c.retrieval!;
  const verdict = replayVerdict(retrieval);
  if (args.json) {
    console.log(JSON.stringify({ ...c, gate: verdict }, null, 2));
  } else {
    console.log(renderComparison(c));
    console.log("");
    for (const line of replayGateLines(retrieval, { stable: stable.label, canary: canary.label }, args.since, args.gate, noArm, literal, own)) console.log(line);
  }
  if (verdict === "unread" || verdict === "failed") return 1;
  if (!args.gate) return 0;
  return verdict === "moved" ? 1 : verdict === "empty" ? 3 : 0;
}
