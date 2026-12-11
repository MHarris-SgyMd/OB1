// The brain's MCP server as a client of its REST core (SMD-2287): the MCP
// endpoint, its public /health and its keyed mirrors, answered as
// server-portable's index.ts answered them — the same edge (mcp-edge.ts), the
// same words (render.ts) — with every operation a call to the REST core
// through rest-client, the caller's key forwarded beside this server's
// forward-scope key. It holds no store, no key list and no model: the REST
// core authenticates every caller (its whoami says who a key is and what it
// may call), runs every operation and answers every refusal, carried whole
// so its words are the ones server-portable says. `index.ts` in a comment
// below is that file, the MCP server this one replaced, retired in SMD-2287
// PR 6b (`git show 52f77d4f:server-portable/index.ts`), never this directory's.

import { createMcpHandler, isLegacyRequest, McpServer, SERVER_INFO_META_KEY, SUBSCRIPTION_ID_META_KEY, WebStandardStreamableHTTPServerTransport, type AuthInfo } from "@modelcontextprotocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { Hono, type Context } from "hono";
import { presentedKeys, queryOf } from "../server-portable/auth.ts";
import { BRAIN_VERSION } from "../server-portable/version.ts";
import { SPECS, type Input } from "../server-portable/core/schemas.ts";
import type { ToolName } from "../server-portable/tools.ts";
import { HEALTH_DEADLINE_MS } from "../server-portable/deadlines.ts";
import type { Refusal } from "../server-portable/core/refusal.ts";
import type { LoadedOp, LoadedPlugin } from "../server-portable/core/plugins.ts";
import * as say from "../server-portable/render.ts";
import { abandonedRequestLine, labelPart, requestLabel, SSE_KEEPALIVE_MAX_MS, SSE_KEEPALIVE_MS, withSseKeepalive } from "../server-portable/sse.ts";
import { beginRequest, endListenStream, endsWithStream, outcomeOf as outcomeOfStatus, toolOutcome, traceOf, withToolSpan, type ListenEnd, type RequestOutcome, type ToolSpan } from "../server-portable/telemetry.ts";
import type { CallCount } from "../server-portable/shutdown.ts";
import { atOriginHost, authReachability, edgeSettings, edgeView, forPublicDocument, forPublicResource, JWT_SHAPE, PRM_PATH, presentedKind, protectedResourceDocument, refusalAt, type EdgeSettings } from "../server-portable/oauth-edge.ts";
import { codeWord, ExchangeMisconfigured, type Exchanger } from "./exchange.ts";
import {
  BUSY_MESSAGE, challengeResponse, corsHeaders, cutByStopLine, edgeRefusal, HEALTH_METHOD_NOT_ALLOWED_HEADERS, HEALTH_PATH, JSON_RPC_BUSY_CODE, JSON_RPC_UNAUTHORIZED_CODE, MCP_METHODS,
  METHOD_NOT_ALLOWED_HEADERS, MIRROR_INPUT, MIRROR_WORDS, nameRoute, notCleared, notificationRefusedResponse, parsedBody,
  partsOf, rawPath, readBodyText, recordCall, REFUSAL_BODY_LIMIT, refusalTarget, RETRY_AFTER_SECONDS, REVOKED_MESSAGE, revisionOf, shownNothing,
  unauthorizedResponse, unavailableResponse, worseOutcome, type CallRecord, type MirrorTool, type RefusalTarget, type RequestParts,
} from "../server-portable/mcp-edge.ts";
import type { Answer, RestClient } from "../rest-client/index.ts";
import type { ListenStreams } from "./listen-streams.ts";

/**
 * This server's name: what MCP clients see in `initialize`, as server-portable's
 * (`open-brain`). The door a write records is the REST core's, which runs it;
 * this server is named beside it as the request's carrier (`act`).
 */
export const SERVER_NAME = "open-brain";

/**
 * The longest a call to the REST core may take: an answer's stream is kept
 * alive that long (sse.ts's SSE_KEEPALIVE_MAX_MS), so a capture whose model
 * calls run long is answered within it, and no longer.
 */
export const REST_TIMEOUT_MS = SSE_KEEPALIVE_MAX_MS;

export interface McpDeps {
  /** The REST core's client, built with this server's forward-scope key (rest-client's forwarderKey). */
  rest: RestClient;
  /** The public origin's settings (oauth-edge.ts), read at the first request that needs them and kept, as index.ts reads them once the environment is frozen. */
  edge: () => EdgeSettings;
  /** The keepalive's timing on an answer's stream (sse.ts); the defaults unless a suite stalls a call quickly. */
  keepalive?: { intervalMs: number; maxMs: number };
  /** Where a client gone mid-call is told, one line (sse.ts's abandonedRequestLine); stderr unless a suite listens. */
  warn?: (line: string) => void;
  /** Where the REST core answers, for this server's fault lines (credentials blanked by the entry); none named unless given. */
  restUrl?: string;
  /**
   * The enabled plugins (SMD-2310), for their operations' names, schemas and
   * routes — the REST core runs them — read at the first request that needs
   * them; none unless given. A plugin the REST core runs and this server was
   * not given is no tool here.
   */
  plugins?: () => readonly LoadedPlugin[];
  /** The tool calls running, counted for the stop (SMD-2250), as index.ts counts its own: a call whose client left still runs to its end. */
  toolCalls?: CallCount & { track<T>(run: () => T | Promise<T>): Promise<T> };
  /**
   * Set by the entry's stop. `cut`: when it cuts what is still in flight, so a request it ends then is `cut`, said
   * by the stop's line, not `abandoned`. `drainEnded`: when its drain has ended, finished or cut, on a server that
   * holds listen streams (SMD-4347). Where the drain finished, such a server keeps its connections open through
   * the flush, to close its streams after it; a request that arrives from then is not served.
   */
  stop?: { cut: boolean; drainEnded?: boolean };
  /**
   * The token exchange (exchange.ts, SMD-2286): read at the first request that
   * needs it; null or absent where this server trades no token (a stack not
   * configured, or no `mcp` client secret), and a token is then no caller.
   */
  exchanger?: () => Exchanger | null;
  /**
   * The listen streams (listen-streams.ts, SMD-4347): whether this server holds a 2026-07-28 `subscriptions/listen`
   * stream open, how many, and how many under one caller's name. The app keeps its count of the open ones there.
   * Absent, or `hold` false: none is held, and a listen is acknowledged and ended as before.
   */
  listen?: ListenStreams;
}

/**
 * The REST core refused this server's own forward-scope key — unknown, out of
 * scope, revoked: the server is misconfigured, whichever route asked. Said once
 * in the log in these words wherever it arrives (review pass 5 of PR 4b: four
 * routes said it four ways, one as the caller refused).
 */
export class ForwarderRefused extends Error {
  /** The operator's fix, for the log alone: a client is told the forwarder was refused, never this server's settings (review pass 6). */
  readonly hint = "set OB1_FORWARDER_KEY to a forward-scope key MCP_ACCESS_KEYS holds";
  constructor(status: number, code: string | undefined) {
    super(`the REST core refused this server's forwarder key (${status} ${codeWord(code) || "?"})`);
  }
}

/** The caller's digest as whoami gave it, where it is one: 64 lower-case hex digits, as the REST core takes it back. */
const digestOf = (body: { digest?: unknown }): { digest?: string } => (typeof body.digest === "string" && /^[0-9a-f]{64}$/.test(body.digest) ? { digest: body.digest } : {});

/**
 * Who a request's key is, as the REST core's whoami says: its name, its scope
 * and the operations it may call — or why not. A caller `via` a token carries
 * the exchanged token in `key`'s place (credOf sends it as a bearer); the
 * token's own refusals are apart from a key's, since an OAuth client is told
 * them as OAuth answers.
 */
export type Standing =
  // `digest` is what the REST core's agent registry knows the caller by (its whoami gives it since SMD-4493; an older
  // core gives none): no credential, kept with a listen stream to ask whether its caller still stands.
  // `grant` is the grant a token caller's token names, by a digest (exchange.ts's grantOf; SMD-4493, decision 5): no
  // credential either, kept with a listen stream so that the grant's end ends the stream. A key caller has none, and
  // neither has a token that names none. `lapses` is when a token caller's token lapses, in milliseconds, as the
  // token says (the trade's `exp`): kept with a stream opened under a token that names no grant, which is ended
  // once that token has lapsed.
  | { kind: "caller"; via: "key" | "token"; key: string; name: string; scope: string; operations: ReadonlySet<string>; digest?: string; grant?: string; lapses?: number }
  | { kind: "none" } // no key, or none the core knows
  | { kind: "revoked"; name?: string }
  | { kind: "busy"; name?: string }
  | { kind: "token-invalid" } // a token the authorization server or the REST core refused: refresh or sign in
  | { kind: "token-scope" } // a token whose scopes name no key scope
  | { kind: "token-unavailable"; why: string }; // the authorization server did not answer, or the REST core has no keys to check with: `why` for the log

const REST_TOKENS_HINT = "run the REST core from this release with the auth profile and this server's OB1_PUBLIC_ORIGIN, on the mesh where it reads the authorization server's keys, so it checks the tokens this server trades for it";

/** What a caller's calls on the REST core carry: its key, or the exchanged token as a bearer. */
export const credOf = (caller: Extract<Standing, { kind: "caller" }>): { key: string } | { token: string } => (caller.via === "token" ? { token: caller.key } : { key: caller.key });

/**
 * A stack with a public origin, where a bearer of a JWT's shape is an OAuth
 * token: its exchange (null where this server trades none, or not on this
 * route), the origin, and which of that origin's requests take one: the MCP
 * endpoint exactly `/mcp` (forPublicResource, the default), the keyed routes
 * the proxy hands this server under it at the origin's `Host` (atOriginHost:
 * a scan's job links, the mirrors). With no route — no origin, so no OAuth —
 * such a bearer is a key, as server-portable reads it (review pass 2: a
 * dotted raw key sent as a bearer was refused on a stack with no OAuth).
 */
export type TokenRoute = { exchanger: Exchanger | null; origin: string; admits?: (req: Request, origin: string) => boolean };

/**
 * A traded token refused, by the authorization server (an expired, revoked or
 * foreign subject token) or by the REST core: 401 `invalid_token`, so the
 * client refreshes or signs in again (RFC 6750 §3.1), naming the document.
 */
export function tokenRefusedResponse(origin: string, target: RefusalTarget): Response {
  return edgeRefusal(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}${PRM_PATH}", error="invalid_token", error_description="the token is not valid here; refresh it or sign in again"` }, target, JSON_RPC_UNAUTHORIZED_CODE, "Unauthorized: the OAuth token is not valid here; refresh it or sign in again.");
}

/**
 * A token whose scopes name no access key's (none of the brain's, or
 * brain:read with brain:capture and no brain:write): 403 `insufficient_scope`,
 * naming `scope="brain:read"`, the least that reaches an operation. An MCP
 * client steps up to its scope joined with the challenge's (the SDK's
 * scope-challenge handling): with no scope named, that join is the token's
 * own, so a token with no brain scope only refreshed into the same 403 and
 * never asked the user to sign in again (review pass 1, measured on MCP SDK
 * v2). For read with capture the join adds nothing: its client refreshes,
 * and is mended only if the refresh widens to the grant's scope (review
 * pass 2).
 */
export function tokenScopeResponse(origin: string, target: RefusalTarget): Response {
  return edgeRefusal(403, { "WWW-Authenticate": `Bearer resource_metadata="${origin}${PRM_PATH}", error="insufficient_scope", scope="brain:read", error_description="this token's scopes reach no operation: brain:write, brain:read or brain:capture"` }, target, JSON_RPC_UNAUTHORIZED_CODE, "Forbidden: the OAuth token's scopes reach no operation; sign in for brain:write, brain:read or brain:capture.");
}

/**
 * A token refused, answered as OAuth answers it, at /mcp and at the keyed
 * routes alike: 401 `invalid_token`, 403 `insufficient_scope`, or 503 with
 * Retry-After — and a 503 in place of the 401 while the authorization server
 * fails its health check, since the refresh a 401 starts cannot finish and a
 * client then falls back to an interactive sign-in (review pass 2, measured
 * on MCP SDK v2: an expired token with the server away opened one). The
 * probe is cached 30 s; a check it has to make can run past a keyed route's
 * deadline, once per 30 s.
 */
export async function tokenRefusal(kind: "token-invalid" | "token-scope" | "token-unavailable", origin: string, target: RefusalTarget, reachable: () => Promise<boolean>): Promise<{ response: Response; code: string }> {
  if (kind === "token-unavailable" || (kind === "token-invalid" && !(await reachable()))) return { response: unavailableResponse(target), code: "AUTH_UNREACHABLE" };
  if (kind === "token-scope") return { response: tokenScopeResponse(origin, target), code: "FORBIDDEN" };
  return { response: tokenRefusedResponse(origin, target), code: "UNAUTHORIZED" };
}

/** The `Authorization: Bearer` value, read as auth.ts presentedKeys reads it. */
const bearerOf = (req: Request): string | undefined => req.headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];

/**
 * The keys a request presents to send on as keys (auth.ts presentedKeys),
 * less, on a stack with OAuth (`tokens`), a bearer of a JWT's shape that no
 * key form also carries: an OAuth token beside an empty `?key=` or an unknown
 * key is still a token, never a key (review pass 1). A dotted value in
 * `x-brain-key`, `x-access-key` or `?key=` stays a key: an operator's raw
 * `MCP_ACCESS_KEY` may have dots, and the REST core takes it (review pass 2:
 * every form of it was refused).
 */
export function keysToSend(req: Request, tokens: boolean): string[] {
  const keys = presentedKeys(req);
  if (!tokens) return keys;
  const bearer = bearerOf(req);
  if (!bearer || !JWT_SHAPE.test(bearer)) return keys;
  const inForm = [req.headers.get("x-brain-key"), req.headers.get("x-access-key"), queryOf(req.url).get("key")].includes(bearer);
  return inForm ? keys : keys.filter((key) => key !== bearer);
}

/**
 * The caller, as server-portable finds one: each key the request presents —
 * `x-brain-key`, `x-access-key`, `?key=`, `Bearer` (auth.ts presentedKeys) — in
 * turn, the first the REST core knows deciding. A key it does not know (401
 * UNAUTHORIZED) passes to the next; one it knows but has revoked, or cannot
 * confirm while its registry is busy, decides as it stands. The forwarder slot
 * this server fills is its own: refused there, the server is misconfigured,
 * and the request is a fault, never a caller's refusal.
 */
export async function standingOf(rest: RestClient, req: Request, signal?: AbortSignal, onUnknown?: (key: string) => void, token?: TokenRoute | null): Promise<Standing> {
  // On a stack with a public origin, a bearer of a JWT's shape with no key
  // form beside it is an OAuth client's token (oauth-edge.ts presentedKind),
  // and is never sent to the REST core as a key: that is the passthrough the
  // MCP spec forbids. It is traded at the public resource of a stack that
  // trades (SMD-2286), and anywhere else is no caller (at any other Host,
  // hosts reach the brain with keys).
  if (token && presentedKind(req) === "token") {
    if (!token.exchanger || !(token.admits ?? forPublicResource)(req, token.origin)) return { kind: "none" };
    const traded = await token.exchanger.exchange(bearerOf(req) ?? "");
    if (traded.status === "invalid") return { kind: "token-invalid" };
    if (traded.status === "scope") return { kind: "token-scope" };
    if (traded.status === "unavailable") return { kind: "token-unavailable", why: `the authorization server did not trade it: ${traded.why}` };
    const a = await rest.call("whoami" as never, {} as never, { token: traded.token, signal });
    const body = (a.body ?? {}) as { code?: string; credential?: string; name?: string; scope?: string; operations?: string[]; digest?: unknown };
    const named = typeof body.name === "string" ? { name: body.name } : {};
    if (body.credential === "forwarder" && a.status === 503) return { kind: "busy", ...named };
    if (body.credential === "forwarder") throw new ForwarderRefused(a.status, body.code);
    if (a.status === 200) return { kind: "caller", via: "token", key: traded.token, name: String(body.name), scope: String(body.scope), operations: new Set(body.operations ?? []), ...digestOf(body), ...(traded.grant !== undefined ? { grant: traded.grant } : {}), lapses: traded.exp * 1000 };
    // A subject the registry revoked: refused as a revoked key is, a JSON-RPC refusal, not a 401 that would send the client to a sign-in no token escapes.
    if (a.status === 401 && body.code === "REVOKED") return { kind: "revoked", ...named };
    // A token the authorization server minted for this REST core a moment ago (or kept, until 5 s before it lapses),
    // refused there: the REST core checks none (its auth profile off, older than SMD-2286 PR 1) or checks another
    // origin's, or cannot match the server's keys — this stack's misconfiguration, never the client's to refresh out
    // of (review passes 2 and 3: a 401 sent the client round sign-in for ever, nothing logged).
    if (a.status === 401) throw new ExchangeMisconfigured(`the REST core refused a token traded for it a moment ago (whoami 401${body.credential === "token" ? "" : ", checking no token"})`, REST_TOKENS_HINT);
    if (a.status === 403) return { kind: "token-scope" };
    if (a.status === 503 && body.credential === "token") return { kind: "token-unavailable", why: "the REST core could not read the authorization server's keys" };
    if (a.status === 503) return { kind: "busy", ...named };
    throw new Error(`the REST core answered whoami for a token ${a.status} ${codeWord(body.code)}`.trim());
  }
  for (const key of keysToSend(req, token != null)) {
    const a = await rest.call("whoami" as never, {} as never, { key, signal });
    const body = (a.body ?? {}) as { code?: string; credential?: string; name?: string; scope?: string; operations?: string[]; digest?: unknown };
    // This server's own key in the forwarder slot: busy is the registry's, as for a caller's key (review pass 3: it read
    // as a misconfiguration); refused, the server is misconfigured.
    // A caller's key the registry revoked or is busy on is named, as the REST core names it to a forwarder, for the line.
    const named = typeof body.name === "string" ? { name: body.name } : {};
    if (body.credential === "forwarder" && a.status === 503) return { kind: "busy", ...named };
    if (body.credential === "forwarder") throw new ForwarderRefused(a.status, body.code);
    if (a.status === 200) return { kind: "caller", via: "key", key, name: String(body.name), scope: String(body.scope), operations: new Set(body.operations ?? []), ...digestOf(body) };
    if (a.status === 401 && body.code === "REVOKED") return { kind: "revoked", ...named };
    if (a.status === 503) return { kind: "busy", ...named };
    if (a.status !== 401) throw new Error(`the REST core answered whoami ${a.status} ${codeWord(body.code)}`.trim());
    // A key the REST core does not know: the next decides, if one does.
    onUnknown?.(key);
  }
  return { kind: "none" };
}

/** An operation's answer from the REST core, as render.ts reads an outcome: its value, its refusal whole, or a fault. */
type Outcome = { ok: true; value: unknown } | { ok: false; refusal: Refusal } | { fault: Error };

/**
 * A REST answer as the outcome the in-process core would have handed
 * render.ts: a success's value whatever its fields — a plugin's may name one
 * `refusal`; a refusal the forwarder slot carried whole; a fault — FAILED or
 * capture's STORE_UNAVAILABLE — as the error its message names, so the tool's
 * fault words say it as they always have. Anything else (a refusal of the
 * key mid-call, an input the client answered itself) is a fault naming its
 * code. No success carries a refusal since SMD-3153 took the 201 that did.
 */
export function outcomeOf(a: Answer): Outcome {
  if (a.ok) return { ok: true, value: a.body };
  const body = (a.body ?? {}) as { refusal?: Refusal; code?: string; message?: string; credential?: string; issues?: { path: string; message: string }[] };
  if (body.refusal && typeof body.refusal === "object") return { ok: false, refusal: body.refusal };
  // This server's forwarder refused mid-call: its misconfiguration, whichever operation asked (review pass 5). Busy is the registry's (turned).
  if (body.credential === "forwarder" && a.status !== 503) return { fault: new ForwarderRefused(a.status, body.code) };
  if ((body.code === "FAILED" || body.code === "STORE_UNAVAILABLE") && typeof body.message === "string") return { fault: new Error(body.message) };
  if (body.code === "REFUSED_INPUT" && body.issues?.length) return { fault: new Error(body.issues.map((i) => `${i.path || "input"}: ${i.message}`).join("; ")) };
  return { fault: new Error(`the REST core answered ${a.status}${codeWord(body.code) ? ` ${codeWord(body.code)}` : ""}`) };
}

/** Two calls of one request under one JSON-RPC id: which arguments are whose cannot be told (review pass 3). */
export const AMBIGUOUS = Symbol("two calls share an id");
/**
 * Each tools/call's arguments as its client sent them, by the request's
 * JSON-RPC id (JSON-written), from a body of one message or a batch: none
 * given is `{}`, as the SDK reads it (review pass 3: a call with no arguments
 * fell back to the SDK's parse, and a step ran twice); an id two calls share
 * is AMBIGUOUS, never the first one's (review pass 3: both ran with it).
 */
export type RawArguments = ReadonlyMap<string, Record<string, unknown> | typeof AMBIGUOUS>;
export function argumentsById(body: string | null): RawArguments {
  const out = new Map<string, Record<string, unknown> | typeof AMBIGUOUS>();
  let parsed: unknown;
  // Leading byte-order marks dropped, as the SDK's decoder drops them (review pass 4: two made this parse fail where the SDK's did not).
  try { parsed = body ? JSON.parse(body.replace(/^\uFEFF+/, "")) : null; } catch { return out; }
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    const msg = m as { id?: unknown; method?: unknown; params?: { arguments?: unknown } } | null;
    if (msg?.method !== "tools/call" || msg.id === undefined) continue;
    // None given is {}, as the SDK reads it; a null the SDK refuses before any handler runs, so it is no call's.
    const args = msg.params?.arguments === undefined ? {} : msg.params.arguments;
    if (typeof args !== "object" || Array.isArray(args)) continue;
    const key = JSON.stringify(msg.id);
    out.set(key, out.has(key) ? AMBIGUOUS : args as Record<string, unknown>);
  }
  return out;
}

/**
 * How each tool says its answer (render.ts), and its fault — server-portable
 * index.ts's registrations, the call made over REST — in index.ts's order,
 * which tools/list keeps.
 */
type Words = {
  render: (o: never, input: never) => say.Reply;
  fault: (err: unknown, input: never) => say.Reply;
};
const readFault = (hint?: (input: never) => ((msg: string) => string) | undefined) =>
  (err: unknown, input: never) => say.failed(err, { hint: hint?.(input) });
const writeFault = (lead: string, hint?: (msg: string) => string) => (err: unknown) => say.failed(err, { lead, hint });
const WORDS: Record<ToolName, Words> = {
  search: { render: (o) => say.renderSearch(o), fault: readFault() },
  fetch: { render: (o) => say.renderFetch(o), fault: readFault() },
  search_thoughts: { render: (o, input: Input<"search_thoughts">) => say.renderSearchThoughts(o, input.prefer_current), fault: readFault((input: Input<"search_thoughts">) => say.searchHint(input)) },
  search_thoughts_keyword: { render: (o) => say.renderSearchThoughtsKeyword(o), fault: readFault((input: Input<"search_thoughts_keyword">) => say.searchHint(input)) },
  list_thoughts: { render: (o) => say.renderListThoughts(o), fault: readFault() },
  // Work threads (SMD-3306 PR 7a-2a).
  thread: { render: (o) => say.renderThread(o), fault: readFault() },
  // Judged relations (SMD-2726; SMD-3306 PR 7a-2b).
  relations: { render: (o) => say.renderRelations(o), fault: readFault() },
  list_supersession_proposals: { render: (o) => say.renderSupersessionProposals(o), fault: readFault(() => say.proposalsHint) },
  thought_stats: { render: (o) => say.renderThoughtStats(o), fault: readFault() },
  thought_changes: { render: (o) => say.renderThoughtChanges(o), fault: readFault(() => say.changesHint) },
  list_thought_ids: { render: (o) => say.renderThoughtIds(o), fault: readFault() },
  list_logged_searches: { render: (o) => say.renderLoggedSearches(o), fault: readFault(() => say.loggedSearchesHint) },
  worker_status: { render: (o) => say.renderWorkerStatus(o), fault: readFault() },
  task_status: { render: (o) => say.renderTaskStatus(o), fault: readFault() },
  // brain_info's record is never a refusal: the reply renders the value itself.
  brain_info: { render: (o) => say.renderBrainInfoReply((o as { value: never }).value), fault: readFault() },
  // capture's fault is STORE_UNAVAILABLE, the transient the session hook keeps and retries (SMD-1978).
  capture_thought: { render: (o) => say.renderCapture(o), fault: (err) => say.storeUnavailable(err) },
  update_thought: { render: (o) => say.renderUpdate(o), fault: writeFault("update_thought failed: ") },
  delete_thought: { render: (o) => say.renderDelete(o), fault: writeFault("delete_thought failed: ") },
  // Forgetting (SMD-1723 PR 2, migrations 139 and 144).
  forget_thought: { render: (o) => say.renderForget(o), fault: writeFault("forget_thought failed: ", say.forgetHint) },
  reset_capture_stamp: { render: (o) => say.renderResetCaptureStamp(o), fault: writeFault("reset_capture_stamp failed: ", say.resetHint) },
  append_thought_evidence: { render: (o) => say.renderAppendThoughtEvidence(o), fault: writeFault("append_thought_evidence failed: ") },
  review_supersession_proposal: { render: (o) => say.renderReviewProposal(o), fault: writeFault("review_supersession_proposal failed: ", say.reviewHint) },
  retry_failed: { render: (o) => say.renderRetryFailed(o), fault: writeFault("retry_failed failed: ") },
  release_stale_leases: { render: (o) => say.renderReleaseStaleLeases(o), fault: writeFault("release_stale_leases failed: ") },
  run_worker: { render: (o) => say.renderRunWorker(o), fault: writeFault("run_worker failed: ") },
  // Work claims (SMD-3598): claim_work's reply carries the token, said to the caller who claimed and nowhere else.
  claim_work: { render: (o) => say.renderClaimWork(o), fault: writeFault("claim_work failed: ") },
  renew_claim: { render: (o) => say.renderRenewClaim(o), fault: writeFault("renew_claim failed: ") },
  release_claim: { render: (o) => say.renderReleaseClaim(o), fault: writeFault("release_claim failed: ") },
  list_claims: { render: (o) => say.renderListClaims(o), fault: readFault() },
  // Whose move a claim is (SMD-4596, migration 158).
  set_claim_waiting: { render: (o) => say.renderSetClaimWaiting(o), fault: writeFault("set_claim_waiting failed: ", say.setClaimWaitingHint) },
  // The review list (SMD-4596 PR 3, migration 159).
  review_list: { render: (o) => say.renderReviewList(o), fault: readFault(() => say.reviewListHint) },
  // The per-holder claim cap (SMD-3606 PR 1b, migration 140).
  set_work_claim_cap: { render: (o) => say.renderSetWorkClaimCap(o), fault: writeFault("set_work_claim_cap failed: ", say.setCapHint) },
  release_holder_claims: { render: (o) => say.renderReleaseHolderClaims(o), fault: writeFault("release_holder_claims failed: ", say.releaseHolderHint) },
  // An operator's order that ends one caller's listen streams (SMD-4493 PR 3a, migration 160).
  end_listen_streams: { render: (o) => say.renderEndListenStreams(o), fault: writeFault("end_listen_streams failed: ", say.endListenStreamsHint) },
  // The operator's subject-key repository (SMD-3887 PR 3b-2, migrations 153 and 155).
  set_subject_repo: { render: (o) => say.renderSetSubjectRepo(o), fault: writeFault("set_subject_repo failed: ", say.setSubjectRepoHint) },
  // Priority assertions (SMD-3664).
  set_priority: { render: (o) => say.renderSetPriority(o), fault: writeFault("set_priority failed: ") },
  clear_priority: { render: (o) => say.renderClearPriority(o), fault: writeFault("clear_priority failed: ") },
  set_priority_weights: { render: (o) => say.renderSetPriorityWeights(o), fault: writeFault("set_priority_weights failed: ", say.setWeightsHint) },
  priority_history: { render: (o) => say.renderPriorityHistory(o), fault: readFault() },
  // The priority review's findings (SMD-3671 PR 2): a brain before 142 faults, its hint naming the migration.
  list_priority_findings: { render: (o) => say.renderPriorityFindings(o), fault: readFault(() => say.findingsHint) },
  review_priority_finding: { render: (o) => say.renderReviewPriorityFinding(o), fault: writeFault("review_priority_finding failed: ", say.findingsHint) },
  // Open items (SMD-3665 PR 2).
  open_item: { render: (o) => say.renderOpenItem(o), fault: writeFault("open_item failed: ") },
  update_item: { render: (o) => say.renderUpdateItem(o), fault: writeFault("update_item failed: ") },
  set_item_status: { render: (o) => say.renderSetItemStatus(o), fault: writeFault("set_item_status failed: ") },
  propose_item_close: { render: (o) => say.renderProposeItemClose(o), fault: writeFault("propose_item_close failed: ") },
  decide_item_close: { render: (o) => say.renderDecideItemClose(o), fault: writeFault("decide_item_close failed: ") },
  item_history: { render: (o) => say.renderItemHistory(o), fault: readFault() },
  list_items: { render: (o) => say.renderListItems(o), fault: readFault() },
  // Deliverables (SMD-1715 PR 2).
  capture_deliverable: { render: (o) => say.renderCaptureDeliverable(o), fault: writeFault("capture_deliverable failed: ") },
  verify_deliverable: { render: (o) => say.renderVerifyDeliverable(o), fault: writeFault("verify_deliverable failed: ") },
  deliverable_history: { render: (o) => say.renderDeliverableHistory(o), fault: readFault() },
  // The validity read (SMD-3887 PR 2b).
  validity: { render: (o) => say.renderValidity(o), fault: readFault() },
  // The agenda (SMD-3669).
  agenda: { render: (o) => say.renderAgenda(o), fault: readFault(() => say.weightSettingHint) },
  // plan_context (SMD-2684).
  plan_context: { render: (o) => say.renderPlanContext(o), fault: readFault() },
  job_status: { render: (o) => say.renderJobStatus(o), fault: readFault() },
  scan_thoughts: { render: (o) => say.renderJobHandle(o), fault: readFault() },
};

/** The revision family a request speaks, as the SDK names the two: `legacy` the 2025-era revisions, `modern` 2026-07-28 and later. */
type Era = "legacy" | "modern";

/**
 * A listen stream refused at one of this server's two bounds (SMD-4347): the answer the SDK gives one past its own,
 * a 200 carrying -32603, and which bound, in words that hold nothing of the caller's.
 */
function listenLimitResponse(id: RefusalTarget["id"], full: "server" | "caller"): Response {
  const message = full === "server" ? "Subscription limit reached: this server holds no more listen streams" : "Subscription limit reached: this caller holds as many listen streams as one caller may";
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32603, message } }, { status: 200, headers: corsHeaders });
}

/** What a listen under a grant that has ended is told (SMD-4493, decision 5): nothing of the caller's, and what mends it. */
export const LISTEN_GRANT_ENDED_MESSAGE = "Unauthorized: the sign-in this token was issued under has ended, so no listen stream is opened for it. Sign in again.";

/**
 * A listen refused because the grant its token names is listed as ended (SMD-4493, decision 5): a 200 carrying a
 * JSON-RPC error, as a listen at a bound is refused and as a revoked caller is, the shape decision 3's gate
 * measured a client against. Its code is the one this server refuses a credential with. It is a listen's answer
 * alone: the same token's calls are served until it lapses.
 */
function listenGrantEndedResponse(id: RefusalTarget["id"]): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code: JSON_RPC_UNAUTHORIZED_CODE, message: LISTEN_GRANT_ENDED_MESSAGE } }, { status: 200, headers: corsHeaders });
}

/** Who this server says it is: to the SDK, which puts it in each stream's closing frame, and in the frame this server writes by hand. */
const SERVER_INFO = { name: SERVER_NAME, version: BRAIN_VERSION };

/**
 * A listen stream's closing frame, as the SDK's listen router writes its own, written by hand (SMD-4493) for a
 * stream this server ends alone: why the SDK writes none then is said at `heldStreams`, in createMcpApp. `id` is the
 * listen request's own, as the SDK reads it (listenTargetOf). A row of the suite holds the frame to the SDK's, byte for
 * byte, its closing blank line with it: a client reads no event without that line.
 */
const closingFrame = (id: string | number | null): Uint8Array =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", _meta: { [SUBSCRIPTION_ID_META_KEY]: id, [SERVER_INFO_META_KEY]: SERVER_INFO } } })}\n\n`);

/**
 * What a listen request is owed, as the SDK's handler reads its body: leading byte-order marks dropped first, as
 * argumentsById drops them. Read plainly, a body under two marks, which the handler reads and holds a stream for,
 * would give its closing frame no id (SMD-4493); and its refusal no id either, or a body where it was a
 * notification and owed none.
 */
const listenTargetOf = (body: string | null): RefusalTarget => refusalTarget(body ? body.replace(/^\uFEFF+/, "") : body);

/**
 * The MCP server for one request: the tools the caller's operations name,
 * each validated by the SDK against the tool's own schema (core/schemas.ts,
 * or a plugin's manifest), called on the REST core with the caller's key, and
 * its answer said by render.ts. `endpoint`: the path the request came to, no
 * trailing slash — a scan's job links go under it, as server-portable's do.
 * `ops`: the enabled plugins' operations. `raw`: each call's arguments as its
 * client sent them (argumentsById), which a plugin tool sends on. `era`: the
 * revision family the request speaks (SMD-4345). `holdsListen`: whether this
 * server holds a `subscriptions/listen` stream open (SMD-4347), which is what a
 * 2026-07-28 server's `tools.listChanged` says here. It sends no notification
 * either way: told `false`, a client opens no stream (Claude Code, measured);
 * told `true`, it opens one, and lists again when a restart ends it. The
 * 2025-era server declares what the SDK declares for it, as it always has.
 */
function buildServer(rest: RestClient, caller: Extract<Standing, { kind: "caller" }>, endpoint: string, ops: readonly LoadedOp[], raw: RawArguments, record: CallRecord, track: <T>(run: () => Promise<T>) => Promise<T>, tell: (err: unknown) => void, era: Era, holdsListen: boolean): McpServer {
  const server = new McpServer(SERVER_INFO, era === "modern" ? { capabilities: { tools: { listChanged: holdsListen } } } : undefined);
  const registerTool = server.registerTool.bind(server) as unknown as (name: string, spec: unknown, handler: (input: never, ctx: { mcpReq?: { id?: unknown } }) => Promise<say.Reply>) => unknown;
  // Each call counted while it runs, past its client leaving, for the stop (index.ts's registerTool, SMD-2250), and
  // under its own span, the request's child (index.ts's registerOp, PR 4c): what it sends the REST core carries that
  // span's traceparent, so the operation's spans are its children, one trace.
  const register = (name: string, spec: unknown, handler: (input: never, ctx: { mcpReq?: { id?: unknown } }, span: ToolSpan) => Promise<say.Reply>) =>
    registerTool(name, spec, (input, ctx) => track(() => withToolSpan(name, (span) => handler(input, ctx, span))));
  // One call's end on the request's record, for its line, and on its span: how it ended, and the code an error reply carries (index.ts's ended).
  const ended = (reply: say.Reply, outcome: "ok" | "refused" | "error", span: ToolSpan): say.Reply => {
    const code = reply.isError && typeof reply.structuredContent.code === "string" ? reply.structuredContent.code : undefined;
    // A refusal whose code is a fault's — the brain's own embedding provider failing (SMD-2892) — ends as an error,
    // as the REST core's outcomeOf counts it, so a refused key stays on the fault panels (review pass 1).
    const said = outcome === "refused" ? toolOutcome(false, code) : outcome;
    recordCall(record, said, code);
    span.end(said, code);
    return reply;
  };
  /**
   * A fault's reply as the call's end — and a fault reply that itself throws is still an error, counted (index.ts's
   * registerOp); this server's forwarder refused mid-call said in the log too, as on every route (review pass 6). The
   * fault's kind on the call's span, never its message (PR 2c); a call this server refused before sending has none.
   */
  const faulted = (err: unknown, say_: () => say.Reply, span: ToolSpan): say.Reply => {
    if (err instanceof ForwarderRefused) tell(err);
    if (err !== null) span.fault(err);
    try {
      return ended(say_(), "error", span);
    } catch (err) {
      recordCall(record, "error", undefined);
      throw err;
    }
  };
  for (const name of Object.keys(WORDS) as ToolName[]) {
    if (!caller.operations.has(name)) continue;
    const words = WORDS[name];
    register(name, SPECS[name], async (input: never, _ctx, span) => {
      // The call and its rendering under one catch, as index.ts's registerOp runs
      // them: a reply that cannot be said is the tool's fault, its code the
      // session hook reads (review pass 1: a throw past it reached the SDK as an
      // uncoded error).
      try {
        let outcome = outcomeOf(await rest.call(name as never, input, credOf(caller)));
        if ("fault" in outcome) return faulted(outcome.fault, () => words.fault((outcome as { fault: Error }).fault, input), span);
        if (name === "scan_thoughts" && outcome.ok) {
          // The handle's links under this server's endpoint, as atEndpoint puts them (jobs.ts): its /jobs routes, not the REST core's /v1/jobs.
          const handle = outcome.value as { jobId: string };
          outcome = { ok: true, value: { ...handle, poll: `${endpoint}/jobs/${handle.jobId}`, stream: `${endpoint}/jobs/${handle.jobId}/stream` } };
        }
        const reply = words.render(outcome as never, input);
        return ended(reply, reply.isError ? "refused" : "ok", span);
      } catch (err) {
        return faulted(err, () => words.fault(err, input), span);
      }
    });
  }
  // The enabled plugins' operations (SMD-2310), after the core's as index.ts
  // registers them: a tool `<plugin>_<operation>` where whoami names it, held
  // by the SDK to the manifest's schemas, called on the REST core by its route
  // and said by render.ts's renderPlugin. What it sends is its client's
  // arguments, not the SDK's parse of them, so the value is the REST core's one
  // parse as index.ts's is its SDK's (review pass 2: a preprocess, an overwrite
  // or a codec ran on its own output); the SDK's validation runs the steps too.
  for (const op of ops) {
    if (!caller.operations.has(op.tool)) continue;
    register(op.tool, { title: op.title, description: op.description, annotations: op.annotations, inputSchema: op.input, outputSchema: op.output }, async (_input: never, ctx, span) => {
      try {
        const id = JSON.stringify(ctx?.mcpReq?.id);
        const given = raw.get(id);
        if (given === AMBIGUOUS) return faulted(null, () => say.failed(new Error(`two calls in this request share the JSON-RPC id ${id}: each call needs an id of its own`)), span);
        // Never the SDK's parse in its place, which the REST core would parse again (review pass 4: a body the SDK read and this server did not).
        if (!given) return faulted(null, () => say.failed(new Error(`this server could not read the arguments of call ${id} from its request`)), span);
        const sent = Object.fromEntries(Object.entries(given).filter(([field]) => Object.hasOwn(op.shape, field)));
        const outcome = outcomeOf(await rest.callPath(op.method, op.path, sent, credOf(caller)));
        if ("fault" in outcome) return faulted(outcome.fault, () => say.failed(outcome.fault), span);
        const reply = say.renderPlugin(outcome as never);
        return ended(reply, reply.isError ? "refused" : "ok", span);
      } catch (err) {
        return faulted(err, () => say.failed(err), span);
      }
    });
  }
  return server;
}

export function createMcpApp(deps: McpDeps): Hono {
  const app = new Hono();
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const keepalive = deps.keepalive ?? { intervalMs: SSE_KEEPALIVE_MS, maxMs: SSE_KEEPALIVE_MAX_MS };
  let edge: EdgeSettings | null = null;
  const edgeHere = (): EdgeSettings => (edge ??= deps.edge());
  let pluginOps: readonly LoadedOp[] | null = null;
  const opsHere = (): readonly LoadedOp[] => (pluginOps ??= (deps.plugins?.() ?? []).flatMap((p) => p.operations));
  /**
   * Each operation whoami names that this server has no tool for — a plugin
   * the REST core runs and this server was not given, or a core tool of a
   * newer REST core, which the name cannot tell apart — said once: the caller
   * sees no tool, so the log is where the mismatch shows (review passes 1, 2).
   */
  const untooled = new Set<string>();
  const noteUntooled = (operations: ReadonlySet<string>) => {
    for (const name of operations) {
      if (untooled.has(name) || name in WORDS || opsHere().some((op) => op.tool === name)) continue;
      untooled.add(name);
      warn(`mcp-server: the REST core runs ${name}, which is no tool here: run this server from the REST core's build, with its OB1_PLUGINS`);
    }
  };

  // The listen streams this server holds open (SMD-4347), where it holds any: how many are open (`listen.count`, for
  // the entry's stop, and since SMD-4458 for keyed /health and the entry's metric), and how many under each caller's
  // name. The SDK bounds the streams of the whole server and nothing else, so one caller could take every place; the
  // route gives each caller its share before the handler is asked, and gives the place back when the stream ends,
  // however it ends.
  const listen = deps.listen?.hold ? deps.listen : null;
  const listening = new Map<string, number>();
  /** A place for one more stream under this caller's name, to be given back once; or which bound refused it. */
  const placeFor = (streams: ListenStreams, caller: string): { release: () => void } | { full: "server" | "caller" } => {
    if (streams.count >= streams.max) return { full: "server" };
    const mine = listening.get(caller) ?? 0;
    if (mine >= streams.perCaller) return { full: "caller" };
    streams.count++;
    listening.set(caller, mine + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        streams.count--;
        const left = (listening.get(caller) ?? 1) - 1;
        if (left > 0) listening.set(caller, left);
        else listening.delete(caller);
      },
    };
  };
  /**
   * What keyed /health says of the listen streams, on a server that holds any (SMD-4458): how many are open, the
   * two bounds a refusal is read against, and each caller's share, the most first. It is shown to whoever may read
   * the record, and a caller's name is its key's, or for a token its subject and client together.
   */
  const listenView = (streams: ListenStreams) => ({
    open: streams.count,
    max: streams.max,
    perCaller: streams.perCaller,
    callers: [...listening].map(([name, open]) => ({ name, open })).sort((a, b) => b.open - a.open || (a.name < b.name ? -1 : 1)),
    // The pass that asks whether each caller still stands (SMD-4493): when a request of one was last answered, and since when one has had none.
    pass: streams.passed(),
  });
  /**
   * Whether the stop has cut what is in flight, on a server that holds listen streams. Such a stop closes the
   * streams before the connections, through the SDK's handler, so for a moment (milliseconds as a rule, 200 ms
   * at most) the handler is closed and the connections are not: a tool call's answer must not end in it, and
   * no request at `/mcp` is begun in it. The connections' close, which follows, is the cut for everything else, as
   * ever: another route's answer that is ready in that moment still leaves.
   */
  const cutNow = () => listen !== null && deps.stop?.cut === true;
  /**
   * Whether the stop's drain has ended, on such a server: what arrives from then is not served. An app that holds
   * no stream has neither this gate nor the one above: for it `cut` only names a request the stop cut, as it did.
   */
  const drainEndedNow = () => listen !== null && deps.stop?.drainEnded === true;

  // The SDK's handler for the 2026-07-28 revision (SMD-4345), one for the app. It builds a server for each request
  // by the function the request's route hands it (forRequest), so that server is the caller's, as a 2025-era
  // request's is. 2025-era traffic never reaches it (`legacy: "reject"`): the route sends that to the transport it
  // always had. What it serves it answers as an event stream, as that transport does: a JSON body would arrive
  // only when the tool ends, with nothing for withSseKeepalive to keep open (SMD-1864). What it refuses before
  // serving (a header that disagrees with the body, a revision it does not serve, a body not sent as JSON, one
  // past its bound) is a JSON answer. Its own 15 s keepalive stays on, as the transport's does, so sse.ts's account
  // of a stream past its bound holds for both.
  //
  // `onerror` is told of each request it refused and of each fault it caught, a throw building the server among
  // them, which it answers 500 and says nowhere else. The route cannot tell the two apart there, so the error is
  // kept for the request that is running (handlerSaid) and the route reads it once it has the answer's status.
  const handlerSaid = new AsyncLocalStorage<{ err?: Error }>();
  // The handler's own bound (`maxSubscriptions`), set to the server's: the route's count is the bound, and this one
  // is what a stream that count has lost runs into, at 256 and not the handler's 1,024.
  const modern = createMcpHandler((ctx) => {
    const build = (ctx.authInfo?.extra as { build?: () => McpServer } | undefined)?.build;
    if (!build) throw new Error("a 2026-07-28 request reached the SDK's handler with no caller");
    return build();
  }, { legacy: "reject", responseMode: "sse", onerror: (err) => { const said = handlerSaid.getStore(); if (said) said.err ??= err; }, ...(listen ? { maxSubscriptions: listen.max } : {}) });
  // The entry's stop ends the streams through this, after its flush or at its cut (listen-streams.ts): the handler's own close, which sends each its closing frame.
  if (listen) listen.close = () => modern.close();
  // The streams held open whose end is not yet said, each by what says it (SMD-4459).
  const unsaid = new Set<(end: ListenEnd) => void>();
  // The streams held open, each with its caller and what ends it alone (SMD-4493). The SDK writes their closing frames
  // only as it closes them all (`close`, above); one alone is ended by its body's cancel, with none. So a held stream's
  // body is read through a stream this server can write a frame to and end (`tapped`); ending that one cancels the
  // SDK's, as a client's leaving does (a row counts the SDK's side). The digest is whoami's for the caller: past the
  // request, whose Standing has it, it is kept here alone, and it is said in no line, no span and no answer.
  // A stream's opening is kept by the clock that tells the time of day (SMD-4493, decision 4): an order's age is
  // counted on the database's such clock, and the pass sets the two beside each other.
  // The grant is the one a token caller's token named as the stream was opened (decision 5), kept as the digest is:
  // a stream belongs to that grant for its whole life, whatever token its client holds later. Nothing here says
  // it, in a line, a span or an answer; the pass alone names a grant, in its line for one told as listed.
  // `ungranted` marks a token caller's stream whose token named none, which no grant's end can reach: `lapses` is
  // when that token lapses, by the token's own word, and the pass ends such a stream once it has (`endUngranted`).
  type HeldStream = { name: string; digest: string | undefined; grant: string | undefined; ungranted: boolean; lapses: number | undefined; opened: number; end: (kind: "revoked" | "ordered" | "grant_ended" | "ungranted") => void };
  const heldStreams = new Set<HeldStream>();
  /** A stream's answer read through a stream this server can write to and end, with what does so. Made here and not in the route, for holdStream's reason. */
  const tapped = (response: Response): { response: Response; out: TransformStreamDefaultController<Uint8Array> } => {
    let out!: TransformStreamDefaultController<Uint8Array>;
    const through = new TransformStream<Uint8Array, Uint8Array>({ start(controller) { out = controller; } });
    return { response: new Response(response.body!.pipeThrough(through), { status: response.status, statusText: response.statusText, headers: response.headers }), out };
  };
  /**
   * A stream held open from now, under the place `release` gives back: what its ends call. Each gives the place
   * back and records the stream's end, once, with how it ended and how long it was held (telemetry.ts's
   * endListenStream): `client` for its request's abort or its reader's leaving, and `server` for the stream's own
   * end, which is the stop's where the stop's drain has ended. The stop's own word comes first as a rule: as its
   * drain ends it has each stream still open recorded (`listen.stopped`, below), the place kept until the stream is
   * really closed, since the stop counts the streams by their places; that close then records nothing.
   * `alone` is what a stream is ended alone by (SMD-4493): its caller's digest, which with the name says whose it
   * is; its listen request's id, for the closing frame; and the controller that writes that frame and ends the
   * stream. A stream so ended is recorded `revoked`, `ordered` where an operator's order ended it, `grant_ended`
   * where its grant's end did (`alone.grant`, the grant its caller's token named), or `ungranted` where its token
   * named none and has lapsed (`alone.lapses`, when a token caller's token lapses: absent for a key caller), and
   * what follows of its end records nothing either.
   * A stream is in `unsaid` until its end is said, and an end is said only by taking it out: one thing says each end
   * once and keeps the set to the streams still open (review pass 1: a flag said it once and a line of its own
   * took the stream out of the set, which no row held; without that line an entry kept eight objects for every
   * stream it had held). `listen.unsaid` says the set's size, which a row holds to the streams open (review pass 2:
   * the flag put back beside the set passed every row, the set never emptied).
   * Made here and handed plain values and the stream's own controller: a function made in the route would keep that
   * request's scope, its body with it, for as long as the stream is held (SMD-4347: 30 streams opened with 3 MiB
   * bodies kept 90 MiB). Of the request it keeps the listen's id, a second copy beside the SDK's, and the grant its
   * caller's token named, with that token's lapse (SMD-4493).
   */
  const holdStream = (release: () => void, agent: string, trace: string | undefined, alone: { digest: string | undefined; grant: string | undefined; lapses: number | undefined; id: string | number | null; out: TransformStreamDefaultController<Uint8Array> }): { client: () => void; server: () => void } => {
    const from = performance.now();
    const say = (end: ListenEnd) => {
      if (unsaid.delete(say)) endListenStream({ agent, end, heldMs: performance.now() - from, trace });
    };
    unsaid.add(say);
    const ended = (end: ListenEnd) => {
      release();
      say(end);
      heldStreams.delete(mine);
    };
    const mine: HeldStream = {
      name: agent,
      digest: alone.digest,
      grant: alone.grant,
      ungranted: alone.lapses !== undefined && alone.grant === undefined,
      lapses: alone.lapses,
      opened: Date.now(),
      // The place given back and the end said first, as the stop says its own before it closes a stream; then the
      // frame and the stream's end, which cancels the SDK's side of it: that side writes no frame of its own.
      end: (kind) => {
        ended(kind);
        try {
          alone.out.enqueue(closingFrame(alone.id));
          alone.out.terminate();
        } catch {
          // Its reader has left, or it has ended, in this same moment: there is no one to write to.
        }
      },
    };
    heldStreams.add(mine);
    return { client: () => ended("client"), server: () => ended(drainEndedNow() ? "stop" : "server") };
  };
  if (listen) {
    listen.stopped = () => { for (const say of [...unsaid]) say("stop"); };
    listen.unsaid = () => unsaid.size;
    listen.unasked = () => {
      let unasked = 0;
      for (const s of heldStreams) if (s.digest === undefined) unasked++;
      return unasked;
    };
    listen.held = () => {
      const callers = new Map<string, { name: string; digest: string }>();
      for (const s of heldStreams) if (s.digest !== undefined) callers.set(`${s.digest} ${s.name}`, { name: s.name, digest: s.digest });
      return [...callers.values()];
    };
    listen.end = (callers) => {
      // Once the stop's drain has ended the streams are the stop's: it has said their ends, and closes them itself.
      // Its cut never comes before that (shutdown.ts tells the drain's end first), so this is the one gate.
      if (drainEndedNow()) return 0;
      let ended = 0;
      for (const s of [...heldStreams]) {
        if (s.digest === undefined || !callers.some((c) => c.name === s.name && c.digest === s.digest)) continue;
        s.end("revoked");
        ended++;
      }
      return ended;
    };
    listen.endOrdered = (orders) => {
      // The stop's gate, as `end` has it.
      if (drainEndedNow()) return 0;
      let ended = 0;
      for (const s of [...heldStreams]) {
        if (!orders.some((o) => o.name === s.name && s.opened < o.before)) continue;
        s.end("ordered");
        ended++;
      }
      return ended;
    };
    listen.grants = () => {
      const grants = new Set<string>();
      for (const s of heldStreams) if (s.grant !== undefined) grants.add(s.grant);
      return [...grants];
    };
    listen.endGrants = (grants) => {
      // The stop's gate, as `end` has it.
      if (drainEndedNow()) return 0;
      let ended = 0;
      for (const s of [...heldStreams]) {
        if (s.grant === undefined || !grants.includes(s.grant)) continue;
        s.end("grant_ended");
        ended++;
      }
      return ended;
    };
    listen.ungranted = () => {
      let ungranted = 0;
      for (const s of heldStreams) if (s.ungranted) ungranted++;
      return ungranted;
    };
    listen.endUngranted = (traded, now) => {
      // The stop's gate, as `end` has it.
      if (drainEndedNow()) return 0;
      let ended = 0;
      for (const s of [...heldStreams]) {
        if (!s.ungranted || s.lapses === undefined || s.lapses > now || s.opened >= traded) continue;
        s.end("ungranted");
        ended++;
      }
      return ended;
    };
  }
  /** What the handler is given for one request: no token and no identity of the SDK's, only the function that builds the caller's server. */
  const forRequest = (build: () => McpServer): AuthInfo => ({ token: "", clientId: "", scopes: [], extra: { build } });

  // Every request's record (SMD-1849, telemetry.ts's RequestTrace), made first
  // and ended here, as index.ts's first middleware makes and ends it — the MCP
  // endpoint and a job stream mark it deferred and end it themselves — save
  // the liveness probe's: a GET or HEAD at a health path with no key, which
  // gets no record at all. A route's throw is Hono's 500 (onError, below).
  app.use("*", async (c, next) => {
    const probe = (c.req.method === "GET" || c.req.method === "HEAD") && HEALTH_PATH.test(c.req.path)
      && !c.req.path.startsWith("/.well-known/") && presentedKeys(c.req.raw).length === 0;
    // Arrived after the stop's drain ended: on a connection the runtime kept through its stop with no whole
    // request on it (its headers half sent at the signal; on macOS, one never used), or on any connection to an
    // entry signalled before its first request, whose listener stays open. The stop waits on nothing more, and its
    // handler is about to be closed. Not served and not answered: its line `cut`, and its connection goes with the
    // process, as one that arrived a moment later would find it.
    if (drainEndedNow()) {
      if (!probe) beginRequest("mcp", c.req.raw).end({ outcome: "cut" });
      return new Promise<Response>(() => {});
    }
    if (probe) return next();
    const trace = beginRequest("mcp", c.req.raw);
    try {
      await trace.run(next);
    } catch (err) {
      trace.fault(err);
      trace.end({ status: 500, outcome: "error" });
      throw err;
    }
    if (trace.deferred || trace.ended) return;
    const at = performance.now();
    const gone = trace.clientGone;
    const code = gone ? undefined : trace.code;
    const outcome = gone ? "abandoned" : trace.outcome ?? outcomeOfStatus(c.res.status, code);
    trace.end({ status: c.res.status, outcome, code }, at);
  });

  // CORS preflight — required for browser/Electron-based clients (Claude Desktop, claude.ai).
  app.options("*", (c) => c.text("ok", 200, corsHeaders));

  // OAuth discovery: the protected-resource document only while the stack is
  // configured, the request is for the public origin and the authorization
  // server answers (oauth-edge.ts); every other /.well-known path a 404 —
  // index.ts's routes, in its order.
  app.get(PRM_PATH, async (c, next) => {
    const { origin } = edgeHere();
    if (!origin || !forPublicDocument(c.req.raw, origin) || !(await authReachability().reachable())) return next();
    return c.json(protectedResourceDocument(origin), 200, { ...corsHeaders, "Cache-Control": "no-store" });
  });
  app.all("/.well-known/*", (c) => c.text("Not Found", 404, corsHeaders));

  /**
   * A fault — finding the caller (this server's forwarder refused, the REST
   * core away) or a route's throw — said at most once a minute per message,
   * the REST core's address beside it: /health and the mirrors show `ok` for
   * it, and the endpoint a 500, so the log is where it is seen, and seen again
   * if it comes back (review passes 2 to 4).
   */
  const lastSaid = new Map<string, number>();
  const sayOnce = (err: unknown, lead = "the caller could not be found") => {
    // This server's forwarder refused, or its token exchange, is one misconfiguration, said in one line whichever
    // route met it (review pass 6; SMD-2286 PR 2 review pass 1: the exchange's said no fix).
    const misconfigured = err instanceof ForwarderRefused || err instanceof ExchangeMisconfigured;
    const said = misconfigured ? "this server is misconfigured" : lead;
    const hint = misconfigured ? `: ${err.hint}` : "";
    const line = `mcp-server: ${said}${deps.restUrl ? ` (REST core at ${deps.restUrl})` : ""}: ${(err as Error)?.message ?? String(err)}${hint}`;
    const now = Date.now();
    if (now - (lastSaid.get(line) ?? -Infinity) < 60_000) return;
    lastSaid.set(line, now);
    warn(line);
  };
  /** The registry busy on a key between its check and the call: shown `ok`, as index.ts shows a busy key at every keyed route (review pass 3). */
  const busyNow = (a: Answer) => a.status === 503 && (a.body as { code?: string } | null)?.code === "BUSY";
  /** The registry's word on a key it turned between its check and the call — busy, or revoked — or none (review pass 3 of PR 4b: a revoked one read as a fault). */
  const turned = (a: Answer): { status: "busy" | "revoked" } | null =>
    busyNow(a) ? { status: "busy" } : a.status === 401 && (a.body as { code?: string; credential?: string } | null)?.code === "REVOKED" && (a.body as { credential?: string }).credential !== "forwarder" ? { status: "revoked" } : null;
  /**
   * The caller of a keyed mirror or /health, its key's standing within
   * HEALTH_DEADLINE_MS, as index.ts races the registry against it: a
   * standing not had by then — the registry's tables locked — is none, and
   * the route shows `ok` (review pass 1: it waited out the REST timeout).
   * With `tokens`, an OAuth token is traded too, at the origin's Host, so a
   * token client's job links and mirrors answer it as they answer its key
   * (review pass 1 of SMD-2286 PR 2: a scan's job link refused the client
   * that started it). A token refused there is answered as at /mcp, never
   * shown `ok`, which a poller would read for ever without refreshing
   * (review pass 2). /health asks without: the REST core's record is a key's
   * (rest/app.ts). A token whose trade or standing is not had within the
   * deadline is 503, retry (review pass 3: with the authorization server
   * silent, a poll read `ok` two times in three); a key's is shown nothing,
   * as index.ts shows it.
   */
  type Found = Standing | { kind: "fault"; err: unknown } | { kind: "late" };
  const keyedTokenRoute = (tokens: boolean): TokenRoute | null => {
    const origin = edgeHere().origin;
    return origin ? { exchanger: tokens ? deps.exchanger?.() ?? null : null, origin, admits: atOriginHost } : null;
  };
  /** Whether this request's token is traded at a keyed route: a lone JWT-shaped bearer, at the origin's Host, on a stack that trades. */
  const tradesHere = (req: Request): boolean => {
    const route = keyedTokenRoute(true);
    return route?.exchanger != null && presentedKind(req) === "token" && atOriginHost(req, route.origin);
  };
  /** A refused token's answer, at /mcp and the keyed routes: an unanswered trade said in the log first. */
  const answerToken = (standing: Extract<Standing, { kind: "token-invalid" | "token-scope" | "token-unavailable" }>, target: RefusalTarget) => {
    if (standing.kind === "token-unavailable") sayOnce(new Error(standing.why), "an OAuth token could not be checked");
    return tokenRefusal(standing.kind, edgeHere().origin!, target, () => authReachability().reachable());
  };
  const standingInTime = async (req: Request, budget: AbortSignal, onUnknown?: (key: string) => void, tokens = true): Promise<Found> => {
    if (budget.aborted) return { kind: "late" };
    let onAbort: () => void = () => {};
    const standing = await Promise.race([
      standingOf(deps.rest, req, budget, onUnknown, keyedTokenRoute(tokens)).catch((err): Found => {
        // The deadline's own abort is the registry's silence, shown nothing; any other throw is this server's fault (review pass 1 of PR 4b).
        if (budget.aborted) return { kind: "late" };
        sayOnce(err);
        return { kind: "fault", err };
      }),
      new Promise<Found>((resolve) => {
        onAbort = () => resolve({ kind: "late" });
        budget.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    budget.removeEventListener("abort", onAbort);
    return standing;
  };
  /**
   * A keyed route's caller — one whose key the REST core knows, stands by,
   * and lets call the route's tool — or the route's answer to one it does not
   * have: `ok`, a 200 that shows nothing. Its line, as index.ts's: the route
   * as a template and its tool (nameRoute), the key's name once known, and
   * `refused` for a caller shown nothing — REVOKED or BUSY where the registry
   * said which (mcp-edge.ts shownNothing, notCleared).
   */
  type Caller = Extract<Standing, { kind: "caller" }>;
  const keyedCaller = async (c: Context, route: string, tool: ToolName, budget: AbortSignal = AbortSignal.timeout(HEALTH_DEADLINE_MS), onUnknown?: (key: string) => void, tokens = true): Promise<Caller | Response> => {
    const trace = nameRoute(c, route, tool);
    const standing = await standingInTime(c.req.raw, budget, onUnknown, tokens);
    if (standing.kind === "caller" && standing.operations.has(tool)) {
      if (trace) trace.agent = standing.name;
      return standing;
    }
    if (standing.kind === "revoked" || standing.kind === "busy") {
      if (trace && standing.name) trace.agent = standing.name;
      return notCleared(c, trace, { status: standing.kind });
    }
    const tokenRefused = (response: Response, code: string) => {
      if (trace) { trace.outcome = "refused"; trace.refusedAtKey = true; trace.code = code; }
      return response;
    };
    if (standing.kind === "late" && tokens && tradesHere(c.req.raw)) {
      sayOnce(new Error(`no standing within ${HEALTH_DEADLINE_MS} ms (the trade, or the REST core's whoami)`), "an OAuth token could not be checked");
      return tokenRefused(unavailableResponse({ expectsReply: false, id: null }), "AUTH_UNREACHABLE");
    }
    if (standing.kind === "token-invalid" || standing.kind === "token-scope" || standing.kind === "token-unavailable") {
      const { response, code } = await answerToken(standing, { expectsReply: false, id: null });
      return tokenRefused(response, code);
    }
    // The REST core away, this server's forwarder refused, a whoami that threw: shown `ok` as before, its line
    // `error` FAILED, not a key refused (review pass 1 of PR 4b: an outage read as every key turned away).
    if (standing.kind === "fault") {
      if (trace) { trace.outcome = "error"; trace.code = "FAILED"; trace.fault(standing.err); }
      return c.text("ok", 200, corsHeaders);
    }
    return shownNothing(c, trace);
  };
  /**
   * A keyed HEAD: no body to carry an answer, so liveness at once, asking the REST core nothing, a probe never
   * waiting on the registry (review passes 1 and 2 of PR 4b: asking whoami first, a locked registry held it 1.8 s);
   * its line `ok`, the route named and no key, where index.ts matched the key's hash. Liveness alone: its line and its
   * point, its span and record unsent, so a monitor's probes spend none of the budget for requests no key was accepted
   * for (PR 4c review pass 1).
   */
  const headAtOnce = (c: Context, route: string, tool: ToolName) => {
    const trace = traceOf(c.req.raw);
    if (trace) trace.liveness = true;
    nameRoute(c, route, tool);
    return c.text("ok", 200, corsHeaders);
  };
  /** A route that faulted: its line `error` FAILED, its kind on the span; a mirror's 200 {error} answer as index.ts's, or (`shownOk`) liveness. */
  const faultedAt = (c: Context, err: unknown, shownOk = false) => {
    if (err instanceof ForwarderRefused) sayOnce(err);
    const trace = traceOf(c.req.raw);
    if (trace) { trace.outcome = "error"; trace.code = "FAILED"; trace.fault(err); }
    return shownOk ? c.text("ok", 200, corsHeaders) : c.json({ error: (err as Error).message }, 200, corsHeaders);
  };

  // /health: liveness, and with a key that may read it, what the brain is
  // (index.ts's route). The record is the REST core's keyed /health — the
  // health surface, under its deadline, the registry's word on the key
  // included — with this server's view of the public origin beside it.
  app.get("*", async (c, next) => {
    if (!HEALTH_PATH.test(c.req.path)) return next();
    if (presentedKeys(c.req.raw).length === 0) return c.text("ok", 200, corsHeaders);
    if (c.req.method === "HEAD") return headAtOnce(c, "/health", "brain_info");
    // The first key the REST core knows decides, as index.ts authenticated the
    // first that matched: a capture or revoked key before a read key is `ok`,
    // not the record (review pass 1).
    // One deadline for the key's standing and the record together, as index.ts
    // started both under one: the record's call is cut at what is left of it,
    // and the route answers `ok` (review pass 2: one after the other, a keyed
    // probe could wait twice the deadline).
    const budget = AbortSignal.timeout(HEALTH_DEADLINE_MS);
    // The record asked beside the key's standing, as index.ts starts its read with the registry's check: one after the
    // other, a slow registry and a slow read each inside the deadline ran past it together (review passes 3 and 4 of PR
    // 4b). A key's record is asked once every key before it is found unknown — the first that could decide, as index.ts
    // reads the first key that matches, never one more (review pass 5: each valid key asked cost a read and a lookup).
    // The REST core's registry runs one lookup per key at a time (agents.ts), so a read shares its key's whoami lookup;
    // the edge's view starts beside them, for any key presented — index.ts starts it once a key matches its hash, at
    // once; its probe is cached 30 s.
    type Read = { a: Answer | null; fault: unknown };
    const early = new AbortController();
    const signal = AbortSignal.any([budget, early.signal]);
    // The record is a key's: a token is shown liveness, never traded here and never read with as a key (standingOf
    // passes over one; review pass 1 of SMD-2286 PR 2: the client's own token went to the REST core as a key).
    const keys = keysToSend(c.req.raw, edgeHere().origin !== null);
    const reads = new Map<string, Promise<Read>>();
    const ask = (key: string | undefined) => {
      if (key === undefined || reads.has(key)) return;
      reads.set(key, deps.rest.call("health" as never, {} as never, { key, signal }).then((a): Read => ({ a, fault: null }), (fault): Read => ({ a: null, fault })));
    };
    ask(keys[0]);
    const oauth = edgeView(edgeHere(), () => authReachability().reachable());
    const caller = await keyedCaller(c, "/health", "brain_info", budget, (key) => ask(keys[keys.indexOf(key) + 1]), false);
    if (caller instanceof Response) {
      early.abort();
      return caller;
    }
    ask(caller.key); // defensive: the deciding key's record is asked by now, every key before it unknown
    const { a, fault } = await reads.get(caller.key)!;
    early.abort();
    // The deadline's own abort is the registry's silence: liveness, `refused` (index.ts's notCleared). Any other throw,
    // or an answer that is no record and no liveness, is this server's fault: liveness all the same, its line `error`
    // FAILED (review pass 2 of PR 4b: the REST core gone between the two calls read as the key refused).
    // The caller was found; its record was not (review pass 3: the default lead sent the operator after the key).
    const recordFault = (err: unknown) => {
      sayOnce(err, "/health's record could not be read");
      return faultedAt(c, err, true);
    };
    if (budget.aborted) return notCleared(c, traceOf(c.req.raw), null);
    if (fault !== null || !a?.ok) return recordFault(fault ?? new Error(`the REST core answered /health ${a?.status}`));
    const body = a.body as Record<string, unknown> | null;
    // Liveness where the record was asked: the registry did not clear the key in time (index.ts's notCleared).
    if (!body || (Object.keys(body).length === 1 && body.status === "ok")) return notCleared(c, traceOf(c.req.raw), null);
    // An answer that is no object is no record (review pass 3: a string's characters were served as its fields).
    if (typeof body !== "object" || Array.isArray(body)) return recordFault(new Error("the REST core answered /health with no record"));
    // Beside the REST core's record, what this server alone knows: its view of the public origin, and, where it holds
    // listen streams, how many are open as it answers (SMD-4458). A server that holds none says nothing of them.
    const edgeSeen = await oauth;
    return c.json({ ...body, oauth: edgeSeen, ...(listen ? { listen: listenView(listen) } : {}) }, 200, corsHeaders);
  });

  // The worker-queue status as a keyed GET (SMD-2131), the worker_status tool's REST mirror.
  const WORKER_STATUS_PATH = /(^|\/)worker-status\/?$/;
  app.get("*", async (c, next) => {
    if (!WORKER_STATUS_PATH.test(c.req.path)) return next();
    if (c.req.method === "HEAD" && presentedKeys(c.req.raw).length > 0) return headAtOnce(c, "/worker-status", "worker_status");
    const caller = await keyedCaller(c, "/worker-status", "worker_status");
    if (caller instanceof Response) return caller;
    try {
      const answered = await deps.rest.call("worker_status", {}, credOf(caller));
      const word = turned(answered);
      if (word) return notCleared(c, traceOf(c.req.raw), word);
      const o = outcomeOf(answered);
      if ("fault" in o) return faultedAt(c, o.fault);
      // The operation answers an object (a tool result is one); this route has always answered the bare rows.
      return c.json(o.ok ? (o.value as { pools: unknown }).pools : [], 200, corsHeaders);
    } catch (e) {
      return faultedAt(c, e);
    }
  });

  // The worker-queue actions as keyed POSTs (SMD-2132, SMD-2272), each its tool's REST mirror.
  const MIRRORS: [RegExp, MirrorTool, string][] = [
    [/(^|\/)worker-retry-failed\/?$/, "retry_failed", "/worker-retry-failed"],
    [/(^|\/)worker-release-leases\/?$/, "release_stale_leases", "/worker-release-leases"],
    [/(^|\/)worker-run\/?$/, "run_worker", "/worker-run"],
  ];
  app.post("*", async (c, next) => {
    const mirror = MIRRORS.find(([re]) => re.test(c.req.path));
    if (!mirror) return next();
    const [, tool, route] = mirror;
    const caller = await keyedCaller(c, route, tool);
    if (caller instanceof Response) return caller;
    const body = await c.req.json().catch(() => null);
    const args: Record<string, unknown> = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    try {
      const answered = await deps.rest.call(tool, MIRROR_INPUT[tool](args) as never, credOf(caller));
      const word = turned(answered);
      if (word) return notCleared(c, traceOf(c.req.raw), word);
      const o = outcomeOf(answered);
      if ("fault" in o) return faultedAt(c, o.fault);
      if (o.ok) return c.json(o.value as object, 200, corsHeaders);
      // A refusal's code on the record for the line, as it is answered (index.ts's).
      const trace = traceOf(c.req.raw);
      if (trace) trace.code = o.refusal.code;
      const words = MIRROR_WORDS[tool] as Record<string, string>;
      return c.json({ error: words[o.refusal.code], code: o.refusal.code }, 400, corsHeaders);
    } catch (e) {
      return faultedAt(c, e);
    }
  });

  // A job's poll and stream as keyed GETs (SMD-2273): the handle's links, on the REST core's job routes.
  const JOBS_STREAM_PATH = /(^|\/)jobs\/([^/]+)\/stream\/?$/;
  const JOBS_PATH = /(^|\/)jobs\/([^/]+)\/?$/;
  app.get("*", async (c, next) => {
    const streamMatch = JOBS_STREAM_PATH.exec(c.req.path);
    const pollMatch = streamMatch ? null : JOBS_PATH.exec(c.req.path);
    if (!streamMatch && !pollMatch) return next();
    const id = (streamMatch ?? pollMatch)![2];
    const route = streamMatch ? "/jobs/:id/stream" : "/jobs/:id";
    if (c.req.method === "HEAD" && presentedKeys(c.req.raw).length > 0) return headAtOnce(c, route, "job_status");
    const caller = await keyedCaller(c, route, "job_status");
    if (caller instanceof Response) return caller;
    if (streamMatch) {
      const upstream = await deps.rest.stream(id, { ...credOf(caller), signal: c.req.raw.signal });
      if (upstream.status !== 200 || !upstream.body) {
        // A 401's code read, its body consumed by the read; any other's let go unread (review pass 4 of PR 4b: a clone
        // after the cancel threw, and every 401 at the stream was a 500).
        const refusal = upstream.status === 401 ? (await upstream.json().catch(() => null)) as { code?: string; credential?: string } | null : null;
        if (upstream.status !== 401) void upstream.body?.cancel().catch(() => {});
        // Not there for this key: index.ts's 404. A fault — the durable job
        // store away — is Hono's 500, as index.ts's throw is; a key the REST
        // core no longer stands by is shown `ok` (review pass 2: all three read
        // "not found", which a poller gives up on).
        if (upstream.status === 404) return c.json({ error: "not found" }, 404, corsHeaders);
        if (upstream.status >= 500 && upstream.status !== 503) throw new Error(`the REST core answered the job stream ${upstream.status}`);
        // This server's forwarder refused or revoked there: its misconfiguration, a 500 said once, as at the poll (review pass 5 of PR 4b).
        if (refusal?.credential === "forwarder") throw new ForwarderRefused(401, refusal.code);
        return notCleared(c, traceOf(c.req.raw), upstream.status === 503 ? { status: "busy" } : refusal?.code === "REVOKED" ? { status: "revoked" } : null);
      }
      const response = new Response(upstream.body, { status: 200, headers: { ...corsHeaders, "content-type": "text/event-stream", "cache-control": "no-cache" } });
      // Its line written where the stream ends, with its bytes, as index.ts's job stream's is.
      const trace = traceOf(c.req.raw);
      const ends = trace ? endsWithStream(trace, c.req.raw.signal) : {};
      return withSseKeepalive(response, { signal: c.req.raw.signal, label: `jobs/${labelPart(id)}/stream`, ...ends });
    }
    const answered = await deps.rest.call("job_status", { job_id: id }, credOf(caller));
    const word = turned(answered);
    if (word) return notCleared(c, traceOf(c.req.raw), word);
    const o = outcomeOf(answered);
    if ("fault" in o) throw o.fault;
    if (!o.ok) return c.json({ error: "not found" }, 404, corsHeaders);
    return c.json(o.value as object, 200, corsHeaders);
  });

  // The MCP endpoint, POST at every path (index.ts's route): the caller's
  // standing first — refused as server-portable refuses, the edge's envelopes
  // and a notification's bare answer — then the SDK's transport over a server
  // whose tools are the caller's operations. Its record, which the first
  // middleware made, it ends itself, once, when the request ends — answered
  // (with the bytes the transport wrote), refused at the key, left by its
  // client, cut by the stop, stalled, or thrown — as index.ts's route does:
  // the JSON-RPC method and tool once the body is read, the key's name once
  // known, and how the tools ended; a tool call asked for that never ran to an
  // end is `unrun`, and a batch says its worst.
  app.on(MCP_METHODS, "*", async (c) => {
    const trace = traceOf(c.req.raw)!;
    trace.deferred = true;
    let parts: RequestParts = { toolCalls: 0 };
    const read = (bodyText: string | null) => {
      const body = parsedBody(bodyText);
      parts = partsOf(body);
      trace.rpc = parts.rpc;
      trace.tool = parts.tool;
      trace.rev = revisionOf(c.req.raw.headers, body);
    };
    const call: CallRecord = {};
    const finish = (end?: RequestOutcome, code?: string, bytes?: number) => {
      if (trace.ended) return;
      const ran = (call.ended ?? 0) < parts.toolCalls ? worseOutcome(call.outcome, "unrun") : call.outcome;
      const outcome = end ?? ran ?? outcomeOfStatus(trace.status);
      trace.end({ outcome, code: code ?? (outcome === call.outcome ? call.code : undefined), bytes });
    };
    /** Refused before any tool ran: the key, the registry; the answer's status and why. */
    const refused = (response: Response, code: string): Response => {
      trace.status = response.status;
      trace.refusedAtKey = true;
      finish("refused", code);
      return response;
    };
    const signal = c.req.raw.signal;
    let label = "?";
    let settled = false;
    const abandoned = () => {
      if (settled) return;
      settled = true;
      const cut = deps.stop?.cut === true;
      warn((cut ? cutByStopLine : abandonedRequestLine)(label, performance.now() - trace.started));
      finish(cut ? "cut" : "abandoned");
    };
    signal.addEventListener("abort", abandoned, { once: true });
    if (signal.aborted) {
      // Gone before the route ran: the line and nothing else; 408 is the nearest name for what happened.
      trace.status = 408;
      abandoned();
      return c.body(null, 408);
    }
    // Anything that throws from here — the REST core away, this server's
    // forwarder refused, the transport — is Hono's 500, the request settled
    // and its line written first (index.ts's catch; review passes 1 and 2).
    try {
      return await answer();
    } catch (err) {
      settled = true;
      trace.status = 500;
      trace.fault(err);
      finish("error");
      throw err;
    }
    async function answer(): Promise<Response> {
      const origin = edgeHere().origin;
      const standing = await standingOf(deps.rest, c.req.raw, signal, undefined, origin ? { exchanger: deps.exchanger?.() ?? null, origin } : null);
      // A traded token refused (SMD-2286): RFC 6750's answers at the public resource, the protected-resource document named.
      if (standing.kind === "token-invalid" || standing.kind === "token-scope" || standing.kind === "token-unavailable") {
        const bodyText = await readBodyText(c.req.raw, REFUSAL_BODY_LIMIT);
        const target = refusalTarget(bodyText);
        read(bodyText);
        settled = true;
        const { response, code } = await answerToken(standing, target);
        return refused(response, code);
      }
      if (standing.kind === "none") {
        const edgeAnswer = await refusalAt(edgeHere(), c.req.raw, () => authReachability().reachable());
        const bodyText = await readBodyText(c.req.raw, REFUSAL_BODY_LIMIT);
        const target = refusalTarget(bodyText);
        read(bodyText);
        settled = true;
        if (edgeAnswer.kind === "challenge") return refused(challengeResponse(edgeAnswer.origin, edgeAnswer.refusedToken, target), "UNAUTHORIZED");
        if (edgeAnswer.kind === "unavailable") return refused(unavailableResponse(target), "AUTH_UNREACHABLE");
        return refused(target.expectsReply ? unauthorizedResponse(target.id) : notificationRefusedResponse(), "UNAUTHORIZED");
      }
      if (standing.kind === "revoked" || standing.kind === "busy") {
        if (standing.name) trace.agent = standing.name;
        const bodyText = await readBodyText(c.req.raw);
        const target = refusalTarget(bodyText);
        read(bodyText);
        settled = true;
        if (standing.kind === "revoked") return refused(target.expectsReply ? unauthorizedResponse(target.id, REVOKED_MESSAGE) : notificationRefusedResponse(), "REVOKED");
        return refused(target.expectsReply
          ? unauthorizedResponse(target.id, BUSY_MESSAGE, JSON_RPC_BUSY_CODE, { retryAfter: RETRY_AFTER_SECONDS })
          : notificationRefusedResponse({ retryAfter: RETRY_AFTER_SECONDS }), "BUSY");
      }
      // Named from here on, so a line written later — the client gone, a throw — says whose key it was.
      trace.agent = standing.name;
      noteUntooled(standing.operations);
      // The body read once and handed to the transport rebuilt: v2's transport reads the raw stream (SMD-2278).
      const rawBody = await c.req.text().catch(() => null);
      label = requestLabel(rawBody);
      read(rawBody);
      const track = deps.toolCalls ? <T>(run: () => Promise<T>) => deps.toolCalls!.track(run) : <T>(run: () => Promise<T>) => run();
      const build = (era: Era) => buildServer(deps.rest, standing, rawPath(c.req.raw).replace(/\/{2,}/g, "/").replace(/\/+$/, ""), opsHere(), argumentsById(rawBody), call, track, (err) => sayOnce(err), era, listen !== null);
      const request = new Request(c.req.raw.url, { method: c.req.raw.method, headers: c.req.raw.headers, body: rawBody ?? undefined });
      // Cut by the stop before it reached a transport (its key still being looked up at the bound): not begun in
      // the moment before its connection goes, where the handler is closed already and would answer it 500.
      if (cutNow()) {
        abandoned();
        return new Promise<Response>(() => {});
      }
      let response: Response | undefined;
      let place: { release: () => void } | null = null;
      /** A listen refused in this route's own words, its line `refused` with the code that says why. */
      const refuseListen = (answer: (id: RefusalTarget["id"]) => Response, code: string): Response => {
        const target = listenTargetOf(rawBody);
        settled = true;
        trace.rpc ??= "subscriptions/listen";
        // A notification by that name opens no stream and is owed no answer: refused bare, as this route's other refusals are.
        const refusal = target.expectsReply ? answer(target.id) : notificationRefusedResponse();
        trace.status = refusal.status;
        finish("refused", code);
        return refusal;
      };
      // Which revision family the request speaks, by the SDK's own rule (SMD-4345). A well-formed 2025-era
      // request (no envelope, no 2026-07-28 header) stays on the 2025-era transport, as every request did. One
      // carrying the 2026-07-28 envelope goes to the SDK's handler. So does whatever the rule cannot place: a
      // request that mixes the two (a 2026-07-28 header on a 2025-era body, or the reverse), a body that is JSON
      // and no JSON-RPC message, and a body past the SDK's 4 MiB bound. The handler refuses each in its own
      // words, where the transport's differed or it served the request; the SDK asks that its rule's `false` go
      // to the handler and never to a 2025-era one. Each path reads the body itself, so the bound is one: handing
      // either the body already parsed would lift it for one revision and not the other.
      if (await isLegacyRequest(request)) {
        const transport = new WebStandardStreamableHTTPServerTransport();
        await build("legacy").connect(transport);
        response = await transport.handleRequest(request);
      } else {
        // A listen stream this server would hold needs a place first: past the server's bound or the caller's own
        // it is refused here, as the SDK refuses one past its bound (a 200, -32603), its line `refused` with a
        // code, where the SDK's refusal is a 200 whose line reads `ok`.
        //
        // Which request is one: its `Mcp-Method` header says so. The handler holds a stream only for a request
        // whose header names the method (one whose header and body disagree it refuses, 400: a row of the suite
        // holds it to that), and it reads the body with a decoder of its own: a body that begins with two
        // byte-order marks it reads, and this route's parse does not. Asked by the body as this route reads it,
        // such a listen would be held with no place, under neither bound, and would hold the stop to its bound
        // (found in review). A place taken for a request the handler then refuses is given straight back.
        if (listen && request.headers.get("mcp-method") === "subscriptions/listen") {
          // A token whose grant this server knows as listed, ended at the authorization server (SMD-4493, decision
          // 5): refused before a place is taken, so that a refused client's further asks hold none of its
          // name's places. What knows a grant as listed is the pass's (`listen.listed`); until one says so, none is.
          // It is asked once more where the stream would be held (below): the handler's answer is awaited between the two.
          if (standing.grant !== undefined && listen.listed(standing.grant)) return refuseListen(listenGrantEndedResponse, "LISTEN_GRANT_ENDED");
          const asked = placeFor(listen, standing.name);
          // Which bound, on the line: one caller's sessions, or the whole server full, are mended differently.
          if ("full" in asked) return refuseListen((id) => listenLimitResponse(id, asked.full), asked.full === "server" ? "LISTEN_SERVER_FULL" : "LISTEN_CALLER_FULL");
          place = asked;
        }
        const said: { err?: Error } = {};
        try {
          response = await handlerSaid.run(said, () => modern.fetch(request, { authInfo: forRequest(() => build("modern")) }));
        } catch (err) {
          place?.release();
          throw err;
        }
        // A fault the handler caught and answered 500: thrown here, so it is said and recorded as a 2025-era
        // request's is (the catch above: this server's 500, its line `error`, one line in the log). A request the
        // handler refused is a 4xx, and its error is let go: the request's line says it by its status.
        if (response.status >= 500 && said.err) {
          place?.release();
          void response.body?.cancel().catch(() => {});
          throw said.err;
        }
      }
      if (!response) {
        settled = true;
        trace.status = 500;
        finish("error");
        return c.json({ error: "No response from MCP transport" }, 500, corsHeaders);
      }
      response.headers.delete("mcp-session-id");
      for (const [k, v] of Object.entries(corsHeaders)) response.headers.set(k, v);
      trace.status = response.status;
      if (place) {
        const release = place.release;
        // What the handler answered in one piece is no stream to hold: it refused the listen in its own words.
        if (!/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) release();
        else {
          // A listen stream, held open from here, unless its grant is by now known as listed (the first lines below).
          // Its request is answered once the stream is: the line is written now, `ok`, its `ms` the time to open it,
          // so the log shows the stream as it opens and the request's duration is a request's. Its end is no
          // request's end: a client that closes it has not abandoned a call, and one open after ten minutes has not
          // stalled. It writes a record of its own (holdStream; SMD-4459). The SDK keeps the stream alive, a comment
          // every 15 s.
          let ends: ReturnType<typeof holdStream> | undefined;
          let tap: ReturnType<typeof tapped> | undefined;
          try {
            // Its grant learned as listed while the handler was answering, after the first asking: what ended
            // that grant's streams found none of this one. Asked again here, in the turn the stream would be held,
            // nothing awaited between this and the holding, and refused as the first asking refuses: the place given
            // back, the handler's stream cancelled, which tears down its side as a client's leaving does, and no
            // stream held. So no stream is held under a grant this server knows as listed (SMD-4493, review
            // passes 1 and 2: the first held the stream and ended it at once, which sent its client a closing frame
            // with no acknowledgement before it). It is asked of a stream alone: what the handler answered in one
            // piece is the handler's own refusal, and stands. And it refuses once the stop's drain has ended too,
            // where `endGrants` ends nothing: a refusal ends no stream, and such a listen is not left to the stop.
            if (standing.grant !== undefined && listen?.listed(standing.grant)) {
              release();
              void response.body?.cancel().catch(() => {});
              return refuseListen(listenGrantEndedResponse, "LISTEN_GRANT_ENDED");
            }
            trace.rpc ??= "subscriptions/listen";
            finish("ok");
            // The request's own listener is taken off: left on, it kept this request alive, its body with it, for
            // as long as the stream was held (measured: 30 streams opened with 3 MiB bodies, 90 MiB kept).
            signal.removeEventListener("abort", abandoned);
            tap = tapped(response);
            ends = holdStream(release, standing.name, trace.traceId, { digest: standing.digest, grant: standing.grant, lapses: standing.lapses, id: listenTargetOf(rawBody).id, out: tap.out });
            signal.addEventListener("abort", ends.client, { once: true });
            // Its client gone while it was being opened: the listener above will never fire.
            if (signal.aborted) ends.client();
            // This app's own interval and bound are given like any answer's: `held` is what sets them aside.
            return withSseKeepalive(tap.response, { held: true, signal, label, ...keepalive, onEnd: ends.server, onCancel: ends.client });
          } catch (err) {
            // A throw with the stream open and handed to no one (a log sink that throws): the place given back, and
            // the stream ended; by the server, where it had been held at all.
            if (ends) ends.server();
            else release();
            // Cancelled through the tap where one was made: the handler's own body is locked to it by then.
            void (tap?.response ?? response).body?.cancel().catch(() => {});
            throw err;
          }
        }
      }
      // The line is written at the stream's end, with the bytes the transport wrote; a stall settles the request too.
      return withSseKeepalive(response, {
        signal, label, startedAt: trace.started, ...keepalive,
        // After the stop's cut nothing more of this answer goes out, and it does not end: its connection's close
        // is its end, as a cut call's always was. A server that holds listen streams closes them through the SDK's
        // handler before it closes the connections, and that ends each call in flight with them, as an answer of
        // nothing that ends whole (measured without this: a 200, an empty stream, no warning).
        isCut: cutNow,
        onEnd: (bytes) => { settled = true; finish(undefined, undefined, bytes); },
        onStall: () => { settled = true; finish("stalled"); },
        onCancel: abandoned,
      });
    }
  });

  // A throw from a route — the REST core away, this server's forwarder refused, a job store's fault — is a 500, as
  // Hono's default answers it, and one line naming the route at most once a minute, not a stack trace per request;
  // none for a client already gone, whose abandoned line says it (review passes 3 and 4).
  app.onError((err, c) => {
    if (!c.req.raw.signal.aborted) sayOnce(err, `${c.req.method} ${HEALTH_PATH.test(c.req.path) ? "/health" : "a route"} failed`);
    return c.text("Internal Server Error", 500);
  });

  // Whatever no route above matched: 405 with `Allow` (index.ts's notFound) — and a line for a path the first middleware never saw (one holding an encoded line break), as index.ts wrote it.
  app.notFound((c) => {
    if (!traceOf(c.req.raw)) beginRequest("mcp", c.req.raw).end({ status: 405, outcome: "refused" });
    return c.text("Method Not Allowed", 405, HEALTH_PATH.test(c.req.path) ? HEALTH_METHOD_NOT_ALLOWED_HEADERS : METHOD_NOT_ALLOWED_HEADERS);
  });
  return app;
}

/** The public origin's settings from an environment (oauth-edge.ts), for the entry. */
export const edgeFrom = (env: { COMPOSE_PROFILES?: string; OB1_PUBLIC_ORIGIN?: string }): EdgeSettings => edgeSettings(env);
