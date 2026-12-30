// What the servers say about their requests (SMD-1849): one JSON line per
// request, on every route of both servers (the keyless liveness probe aside),
// built here and nowhere else, so what may be said is decided once.
//
// The brain is personal data, and a connector carries its key in `?key=`; so a
// line never holds the URL, its query string, a header, a key, a body, an
// argument, a thought's text or a search's — the query log (migration 034) is
// where search text lives, behind its own switch and retention, and this does
// not keep a second copy. What it holds is the allow-list below, each value
// checked against its own rule as the line is written, so a caller's string
// that reaches a field by mistake is `?`, not the string.
//
// One line is no request's: the end of a listen stream the MCP server held open
// (endListenStream, SMD-4459). It is built here too and held to the same
// rules, and its point and its log record are its own, not a request's.
//
// Lines go to stdout, which compose's log rotation bounds (deploy/compose.yaml,
// x-logging). Each request is also an OpenTelemetry span (PR 2b), whose
// attributes are the line's checked values and nothing else, a point on the
// request-duration histogram labelled with some of them, and a log record
// whose body is the line's checked fields (PR 2c). All three are the API's
// no-ops, recorded and sent nowhere, until an operator names a collector
// (OTEL_EXPORTER_OTLP_ENDPOINT, or a signal's own variable), when
// startTelemetry loads the SDK (otel-setup.ts). Nothing here sends anything
// anywhere on its own. The spans inside a tool call — a provider call, a store
// operation — a job's body and a webhook's deferred work are spans.ts's, on
// the API through tracing.ts, which this module installs (PR 2d).

import * as otel from "@opentelemetry/api";
import type { FlushResult } from "./shutdown.ts";
import type { AdvisoryRow } from "./brain-info.ts";
import { TOOLS } from "./tools.ts";
import { labelPart } from "./sse.ts";
import { useTracing, type HistogramSpec } from "./spans.ts";
import { cutOpenSpans, histogram, markFault, OTEL_TRACING, tracer } from "./tracing.ts";

// The provider calls', the store's, the jobs' and the deferred work's spans (spans.ts) are the API's from here on, in
// every process that loads this module — a server, preflight under --deep — and nothing in a db/ worker or an eval,
// which never does (PR 2d).
useTracing(OTEL_TRACING);

/** Which server answered: the MCP server, or the REST core. */
export type Door = "mcp" | "api";

/**
 * How a request ended — on every line of both doors, so one question ("what
 * did not end ok") is one filter. An MCP tool call is a 200 whatever the tool
 * said, so a request that asked for a tool says the tool's end:
 * - `ok`: the tool answered;
 * - `refused`: it answered with a refusal as a value (a code, as render.ts
 *   says it), or the request was refused at its key — any request, whatever
 *   its method and status;
 * - `error`: the tool threw and its reply is the fault, or the route itself
 *   threw or had no answer (a 500);
 * - `unrun`: a tool call that never ran to an end — the transport refused the
 *   request (a 4xx, or a 5xx of its own), the SDK its input, the key's scope
 *   does not register the tool, or it was sent as a notification (no `id`),
 *   which the transport answers 202 and never runs;
 * - `abandoned`: the client left before a stream ended (an MCP answer, either
 *   job stream) or before any other answer was handed over — the call
 *   itself runs on to its end, which this line does not say;
 * - `cut`: the server's stop closed it while its client was still there, on
 *   either server (one already gone is `abandoned`); on the MCP server, which
 *   holds listen streams (SMD-4347), also a request that arrived after the
 *   stop's drain had ended and was never served;
 * - `stalled`: a stream still running at the keepalive's ceiling (sse.ts);
 *   the line is written then, and its own end writes none.
 * A batch's line says its worst call's: error, then refused, unrun, ok. Any
 * other request — an `initialize`, a `tools/list`, a mirror, every REST
 * request — says its answer's (outcomeOf), unless the middleware or the
 * handler says otherwise: a keyed mirror that shows a caller nothing is
 * `refused` (the handler's RequestTrace.outcome: for a key missing, wrong or
 * out of scope, and for one the registry did not clear, with REVOKED or BUSY
 * where it said which), and a mirror's fault answered 200 is `error`; or
 * `abandoned`, `cut` or, for a job stream, `stalled`.
 */
export type RequestOutcome = "ok" | "refused" | "error" | "unrun" | "abandoned" | "cut" | "stalled";

/**
 * The codes a fault is answered with — `failure()`'s, and capture's retryable one — as against a refusal's; and the
 * brain's own embedding provider failing (EMBEDDING_PROVIDER_ERROR, SMD-2892), a refusal by its shape but the brain's
 * fault, not the caller's: a key or a model refused stays on the fault panels and logs at ERROR, as it did when it
 * was thrown (review pass 1).
 */
const FAULT_CODES: ReadonlySet<string> = new Set(["FAILED", "STORE_UNAVAILABLE", "EMBEDDING_PROVIDER_ERROR"]);

/** Whether an answer's code is a fault's (FAULT_CODES): a tool reply carrying one ends as an error, not a refusal. */
const isFaultCode = (code: string | undefined): boolean => code !== undefined && FAULT_CODES.has(code);

/** How a tool call that answered ended: `ok`, else `refused` — or `error` when the refusal's code is a fault's (SMD-2892), on either door. */
export const toolOutcome = (ok: boolean, code: string | undefined): "ok" | "refused" | "error" => (ok ? "ok" : isFaultCode(code) ? "error" : "refused");

/**
 * A request's outcome from its status and its answer's code, for one that
 * called no tool: `error` for a fault — a 5xx whose code is a fault's, or that
 * has none — `refused` for any other 4xx or 5xx (a 503 BUSY is a refusal for
 * now, as the MCP server says it), and `ok` for anything else.
 */
export function outcomeOf(status: number, code?: string): RequestOutcome {
  if (status < 400) return "ok";
  return status >= 500 && (code === undefined || FAULT_CODES.has(code)) ? "error" : "refused";
}

/** One request, as its line says it: these keys and no other, in this order. */
export interface RequestRecord {
  door: Door;
  /** The HTTP method. */
  method: string;
  /** The route as a template, never the path it was given: the REST core's (`/v1/thoughts/:id`), or an MCP server mirror's (`/jobs/:id/stream`). */
  route?: string;
  /** The MCP server's JSON-RPC method (`tools/call`), or `batch` for a body of several messages. */
  rpc?: string;
  /** The MCP revision the request named (`2026-07-28`), or `unnamed` for one that named none, as mcp-edge.ts's revisionOf reads it (SMD-4363). The MCP endpoint's alone. */
  rev?: string;
  /** The tool: an MCP tool call's, the operation a REST route runs, or the tool a mirror mirrors. */
  tool?: string;
  /** The configured name of the key that authenticated — never the key. */
  agent?: string;
  status: number;
  outcome?: RequestOutcome;
  /** A refusal's or a fault's code (`NOT_FOUND`, `FAILED`), the MCP server's from the tool's reply or the key, the REST core's from its error answer. */
  code?: string;
  /** Milliseconds from the request's arrival to its end: a stream's end (an MCP answer, a job stream); any other answer's handing over; a listen stream held open, its opening, where its record ends (SMD-4347). */
  ms: number;
  /** The bytes of the answer's body, where the server counted them: a stream's (an MCP answer, either job stream). */
  bytes?: number;
  /** The W3C trace id the request's span has — a continued `traceparent`'s, or its own — or, with no collector set, an incoming `traceparent`'s. */
  trace?: string;
}

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);
/**
 * The JSON-RPC methods an MCP client sends this server (the 2025-06-18
 * schema's, client to server, and the two the 2026-07-28 revision adds,
 * `server/discover` and `subscriptions/listen`: a client that offers that
 * revision probes with the first before it initializes, SMD-4345), and
 * `batch`, which the MCP server writes for a body of several messages; any
 * other is `other`.
 */
const RPC_METHODS = new Set([
  "batch", "initialize", "ping", "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read",
  "resources/subscribe", "resources/unsubscribe", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel",
  "notifications/initialized", "notifications/cancelled", "notifications/progress", "notifications/roots/list_changed",
  "server/discover", "subscriptions/listen",
]);
/**
 * What a line may say of the MCP revision a request named (SMD-4363): the
 * revisions the SDK's two paths serve (2026-07-28, and the 2025-era ones its
 * transport negotiates; test-mcp.ts holds this list to the installed SDK's),
 * and `unnamed`, the route's word for a request that named none. Any other
 * string is `other`: a revision not served, or no revision at all.
 */
export const MCP_REVISIONS: ReadonlySet<string> = new Set(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07", "unnamed"]);
const TOOL_NAMES: ReadonlySet<string> = new Set(TOOLS.map((t) => t.name));
/** The enabled plugins' tool names (SMD-2310), known beside the core's once a server loads them (knowTools). */
const PLUGIN_TOOLS = new Set<string>();

/** Adds the tools a server serves beyond the core's — its enabled plugins' operations — to the names a line may hold. */
export function knowTools(names: Iterable<string>): void {
  for (const name of names) PLUGIN_TOOLS.add(name);
}
const OUTCOMES: ReadonlySet<string> = new Set<RequestOutcome>(["ok", "refused", "error", "unrun", "abandoned", "cut", "stalled"]);
/** A route template — the REST core's path pattern, or an MCP server mirror's — segments of letters, digits, `_`, `-`, `.` and `:name`. */
const ROUTE = /^(?:\/[A-Za-z0-9_.:-]+)+$|^\/$/;
/** A refusal's or a fault's code: the core's enum spelling. */
const CODE = /^[A-Z][A-Z0-9_]{0,47}$/;
/** A W3C trace id: 32 lower-case hex digits, not all zero. */
const TRACE_ID = /^(?!0{32})[0-9a-f]{32}$/;

const count = (n: number | undefined): number | undefined => (n === undefined || !Number.isFinite(n) || n < 0 ? undefined : Math.round(n));

const known = (v: string | undefined, set: ReadonlySet<string>, other = "?") => (v === undefined ? undefined : set.has(v) ? v : other);
const spelled = (v: string | undefined, rule: RegExp) => (v === undefined ? undefined : rule.test(v) ? v : "?");
/** A tool's name held to the manifest's and the enabled plugins' (`?` for any other). */
const toolName = (v: string | undefined) => (v !== undefined && PLUGIN_TOOLS.has(v) ? v : known(v, TOOL_NAMES));

/** A record's fields, each held to its rule: what a line, and a span, may say of a request. */
type CheckedRecord = ReturnType<typeof checked>;

/**
 * A record's fields in RequestRecord's order, each held to its rule — a
 * method, an RPC method, an MCP revision, a tool and an outcome to their known sets, a route,
 * a code and a trace id to their spellings, the agent's name to printable
 * ASCII of at most 64 characters, numbers to non-negative integers; what
 * fails its rule is `?` (a trace id that fails is left out), and an absent
 * field is undefined. The line and the span read these, never the record's
 * own strings, which a caller may have put there (the tool a body names, the
 * method a request says).
 */
function checked(r: RequestRecord) {
  return {
    door: r.door === "api" ? "api" as const : "mcp" as const,
    method: known(r.method, METHODS),
    route: spelled(r.route, ROUTE),
    rpc: known(r.rpc, RPC_METHODS, "other"),
    rev: known(r.rev, MCP_REVISIONS, "other"),
    tool: toolName(r.tool),
    agent: r.agent === undefined ? undefined : labelPart(r.agent),
    status: count(r.status) ?? 0,
    outcome: known(r.outcome, OUTCOMES) as RequestOutcome | "?" | undefined,
    code: spelled(r.code, CODE),
    ms: count(r.ms) ?? 0,
    bytes: count(r.bytes),
    trace: r.trace !== undefined && TRACE_ID.test(r.trace) ? r.trace : undefined,
  };
}

/** The line for a request: JSON with `ts` first, then its checked fields (an absent one left out). */
export function requestLine(r: RequestRecord, now: Date = new Date()): string {
  return JSON.stringify({ ts: now.toISOString(), ...checked(r) });
}

let sink: (line: string) => void = (line) => console.log(line);

/** Writes the request's line. */
export function logRequest(r: RequestRecord): void {
  sink(requestLine(r));
}

/** Where request lines go — stdout unless a suite listens; returns the sink it replaced. */
export function useRequestLog(next: (line: string) => void): (line: string) => void {
  const previous = sink;
  sink = next;
  return previous;
}

/** The SDK, once startTelemetry has set it up; `starting` while it loads, so a second call waits on the first; `generation`, so a stop during a start wins. */
let sdk: import("./otel-setup.ts").Telemetry | undefined;
/** Where each signal's exports stood at the stop's signal (markTelemetry), which its flush counts from (SMD-3297). */
let stopMark: import("./otel-setup.ts").TelemetryMark | undefined;
let starting: Promise<boolean> | undefined;
let generation = 0;
let stopping: Promise<void> | undefined;

/**
 * A request the server did not accept — no key, one it refused (revoked, busy,
 * outside the door's scopes), a webhook delivery whose sender its plugin did not
 * verify, a 2xx included (SMD-4083) — sends its
 * span and log record within this many a minute per server, each start of the
 * SDK a fresh count; past it, its point on the request-duration histogram and
 * its line still count it (the line naming a trace that was not sent), and one
 * line says how many sent neither, at the minute's end, the next minute's first
 * or the stop's flush (SMD-1849 PR 3a review passes 2–3: a keyless flood put
 * about 1 KB a request on a collector's disk, measured, and Loki and Tempo
 * expire by age alone). Only the request's own span is held: work it ran under
 * it — a refused key's registry lookup, a delivery its plugin refused after a
 * capture — still sends its spans, without their parent. A key accepted, or a
 * delivery whose answer says its plugin verified the sender (`verified: true`,
 * whatever the status), is never held to it.
 */
export const ANONYMOUS_PER_MINUTE = 60;
let anonymous = { minute: -1, sent: 0, unsent: 0 };
let clock = (): number => Date.now();
let telemetryLog: (line: string) => void = (line) => console.warn(line);

/** The clock the anonymous budget reads its minutes from, for a suite; returns the one it replaced. */
export function useBudgetClock(next: () => number): () => number {
  const previous = clock;
  clock = next;
  return previous;
}

/** Whether a request the server did not accept sends its span and record: within the minute's budget. */
function anonymousSent(): boolean {
  const now = clock();
  const minute = Math.floor(now / 60_000);
  if (minute !== anonymous.minute) {
    sayUnsent();
    anonymous = { minute, sent: 0, unsent: 0 };
  }
  if (anonymous.sent < ANONYMOUS_PER_MINUTE) {
    anonymous.sent += 1;
    return true;
  }
  // The minute's first past the budget: its count is said when the minute ends, or by the next minute's first, or at the stop's flush.
  if (anonymous.unsent++ === 0) setTimeout(sayUnsent, Math.max(0, (minute + 1) * 60_000 - now)).unref?.();
  return false;
}

/** Says how many requests the server did not accept sent no span or record since it last said, once. */
function sayUnsent(): void {
  const n = anonymous.unsent;
  if (n === 0) return;
  anonymous.unsent = 0;
  try {
    telemetryLog(`telemetry: ${n} ${n === 1 ? "request" : "requests"} the server did not accept past ${ANONYMOUS_PER_MINUTE} in a minute sent no span or log record, counted on the request-duration histogram and in the line alone (SMD-1849)`);
  } catch {}
}

/** What a request's record is told on its way: every RequestRecord field but the door, the method, the time and the trace id, which the record keeps itself. */
export type RequestFields = Partial<Omit<RequestRecord, "door" | "method" | "ms" | "trace">>;

/**
 * A request's `traceparent` for the W3C propagator, and nothing else: the
 * propagator would also carry a client's `tracestate` — its text — on every
 * span to the collector (review pass 1).
 */
const HEADERS: otel.TextMapGetter<Headers> = { get: (h, key) => (key === "traceparent" ? h.get(key) ?? undefined : undefined), keys: () => ["traceparent"] };

/** Whether a caller's `traceparent` is continued: only where the operator says its proxy sets it. */
const trustsTraceparent = () => process.env.OB1_OTEL_TRUST_TRACEPARENT === "1";

/**
 * A trusted incoming `traceparent`'s trace id, for the line when no collector is set,
 * read as the W3C propagator reads one: version `ff` invalid, version `00`
 * exactly four fields, a later version more; no id of all zeros.
 */
function incomingTrace(header: string | null): string | undefined {
  const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(-.*)?$/.exec(header ?? "");
  if (!m || m[1] === "ff" || (m[1] === "00" && m[4] !== undefined) || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) return undefined;
  return m[2];
}

/** The span name and status a request's checked fields give, and its attributes — the line's values, under the HTTP and MCP conventions' names. */
function spanOf(c: CheckedRecord, refusedAtKey: boolean): { name: string; error: boolean; attributes: otel.Attributes } {
  // A status the client was handed: none for one gone first, or cut by the
  // stop — a 408, a REST body read's 500, a 0 are the line's names for that,
  // not answers anyone received.
  const answered = c.status > 0 && c.outcome !== "abandoned" && c.outcome !== "cut";
  const error = (answered && c.status >= 500) || c.outcome === "error" || c.outcome === "stalled" || c.outcome === "cut";
  const method = c.method === "?" ? "_OTHER" : c.method;
  const route = c.route === "?" ? undefined : c.route;
  const tool = c.tool === "?" ? undefined : c.tool;
  const mcpMethod = c.rpc === "batch" || c.rpc === "other" ? undefined : c.rpc;
  // A tools/call names its tool; it is an execution only where the call ran — not refused at its key, not unrun
  // (review pass 6: a keyless caller could count any tool's executions). The key's refusal is the route's word,
  // not a code: a plugin may refuse with UNAUTHORIZED or BUSY of its own, and its call ran (review pass 7).
  const named = mcpMethod === "tools/call" && tool !== undefined;
  const toolCall = named && c.outcome !== "unrun" && !refusedAtKey;
  // Nor does a request refused at its key say a revision here (SMD-4363): the conventions' attribute is the version
  // used, it used none, and a caller with no key would count under whichever it named. Its line keeps the word, beside its `refused`.
  const rev = refusedAtKey ? undefined : c.rev;
  const name = mcpMethod !== undefined ? (named ? `${mcpMethod} ${tool}` : mcpMethod)
    : `${method === "_OTHER" ? "HTTP" : method}${route !== undefined ? ` ${route}` : ""}`;
  return {
    name,
    error,
    attributes: {
      "http.request.method": method,
      "http.route": route,
      "http.response.status_code": answered ? c.status : undefined,
      "http.response.body.size": c.bytes,
      "mcp.method.name": mcpMethod,
      // The revision under the MCP conventions' name where it is one; the line's other two words under ob1.rev, as
      // ob1.rpc holds what mcp.method.name cannot say. Not a label of the duration histogram: the line counts
      // requests by revision, and a label would multiply every series by the revisions served.
      "mcp.protocol.version": rev === "unnamed" || rev === "other" ? undefined : rev,
      "ob1.rev": rev === "unnamed" || rev === "other" ? rev : undefined,
      // A tool call's, under the MCP conventions' names too: the operation's
      // name here alone, not on the call's own span, so a backend counting
      // tool executions counts a single MCP call once (review pass 2); a REST
      // operation's and a batch's calls carry none.
      "gen_ai.operation.name": toolCall ? "execute_tool" : undefined,
      "gen_ai.tool.name": toolCall ? tool : undefined,
      "ob1.door": c.door,
      // Only what mcp.method.name cannot say: a batch, or a method the line's rpc writes `other`.
      "ob1.rpc": mcpMethod === undefined ? c.rpc : undefined,
      "ob1.tool": tool,
      "ob1.agent": c.agent,
      "ob1.outcome": c.outcome,
      "ob1.code": c.code,
      "error.type": error ? c.code ?? (c.outcome !== undefined && c.outcome !== "ok" ? c.outcome : String(c.status)) : undefined,
    },
  };
}

/** The span attributes the request-duration histogram is labelled with (labelsOf): no agent, no trace, no code but a fault's. */
const METRIC_KEYS = ["http.request.method", "http.route", "http.response.status_code", "error.type", "mcp.method.name", "ob1.door", "ob1.rpc", "ob1.tool", "ob1.outcome"] as const;

/**
 * The request-duration histogram's labels, from the span's attributes, each
 * from a set the server's own words bound (review pass 3): `error.type` a
 * fault's code (`FAILED`, `STORE_UNAVAILABLE`, `EMBEDDING_PROVIDER_ERROR`),
 * else what the span would say without a code (its outcome, or its status) —
 * never a refusal's code, which a plugin's webhook may take from its sender,
 * minting a series per delivery until the SDK's limit swallows every new one
 * — and no `ob1.tool` for a request refused at its key, on either door: that
 * refusal is the key's, not the tool's, and counted under the tool any
 * caller could raise any tool's refusal rate. The span keeps both.
 */
function labelsOf(attributes: otel.Attributes, fields: CheckedRecord, refusedAtKey: boolean): otel.Attributes {
  const labels: otel.Attributes = {};
  for (const key of METRIC_KEYS) if (attributes[key] !== undefined) labels[key] = attributes[key];
  if (labels["error.type"] !== undefined && !(fields.code !== undefined && FAULT_CODES.has(fields.code))) {
    labels["error.type"] = fields.outcome !== undefined && fields.outcome !== "ok" ? fields.outcome : String(fields.status);
  }
  if (refusedAtKey) delete labels["ob1.tool"];
  return labels;
}

/**
 * The request-duration histogram's bounds, in seconds: the HTTP conventions'
 * advice, and on past ten seconds — a capture through a local model takes
 * several, an MCP answer's stream or a job's can take minutes — to the
 * keepalive's ceiling, 600 s, where a stream still running is `stalled`
 * (sse.ts; review pass 1).
 */
const REQUEST_DURATION: HistogramSpec = {
  unit: "s",
  description: "How long each request took, to its answer or its stream's end; a listen stream held open, to its opening (SMD-1849, SMD-4347)",
  bounds: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 300, 600],
};

/** The records not yet ended, so the stop can end each (cutOpenRequests). */
const OPEN = new Set<RequestTrace>();
/** Each request's record, by the Request object both a server's middleware and its handlers hold. */
const RECORDS = new WeakMap<Request, RequestTrace>();

/**
 * One request, from its arrival to its line (SMD-1849 PR 2a): the one record
 * a server's first middleware makes for every request it is handed but the
 * keyless liveness probe (notFound makes one for a path it never sees), filled
 * in by the handler that serves it — the route, the tool, the key's name —
 * and ended exactly once, where the request ends. The middleware ends it when
 * the handler returns; a handler whose answer outlives it (a stream) marks it
 * `deferred` and ends it itself, at the stream's end. A second `end` does
 * nothing, so every request has one line and no more. The record is the
 * request's span too (PR 2b): started with it, its handlers run under it
 * (`run`), and ended with the line, from the line's checked values.
 */
export class RequestTrace {
  /** When the request arrived (performance.now()). */
  readonly started = performance.now();
  route?: string;
  rpc?: string;
  rev?: string;
  tool?: string;
  agent?: string;
  /** The answer's status, once there is one (0 before). */
  status = 0;
  /**
   * How the request ended, when its handler knows better than the answer's
   * status says — a keyed mirror whose key the registry did not clear answers
   * `ok`, a 200, and is `refused` — with its code; the middleware takes these
   * over the status's.
   */
  outcome?: RequestOutcome;
  code?: string;
  /** Set by a handler whose answer outlives it: the middleware leaves the end to it. */
  deferred = false;
  /** Set where the request was refused at its key, before any tool could run (the MCP route's refusal, a keyed mirror's, the REST core's). */
  refusedAtKey = false;
  /** Set where a plugin's webhook answer says it verified its sender (`verified: true`, whatever the status, SMD-4083): not held to the anonymous budget (review pass 3). */
  hookAccepted = false;
  /**
   * Set where a request was liveness alone — the MCP server's keyed HEAD, which asks the REST core nothing, so knows
   * no key: its line and its point, but no span or record, and none of the anonymous budget, where the keyless probe has
   * no record at all (SMD-2287 PR 4c review pass 1: a monitor's keyed HEADs spent the budget, and a refusal after went unsent).
   */
  liveness = false;
  /**
   * Whether the SDK was running when the request began: one begun before it loaded, and not accepted, spends none of
   * the anonymous budget and sends no record (review passes 3, 5). Not whether its span records — an unsampled span, or spans turned off, records nothing
   * while the request's log record still goes, and the budget holds that record too (review pass 4).
   */
  private readonly loaded = sdk !== undefined;
  private done = false;
  /** The request's server span, and the context its handlers run in (run). */
  private readonly span: otel.Span;
  private readonly context: otel.Context;
  /** The trace id an incoming `traceparent` names, for the line when the span has none of its own. */
  private readonly incoming?: string;

  constructor(readonly door: Door, readonly method: string, private readonly write: (r: RequestRecord) => void, private readonly signal: AbortSignal, headers: Headers, trustParent = false) {
    OPEN.add(this);
    // A caller's traceparent is its own choice: continued, it would pick this
    // request's trace — joining any trace it knows, colliding with another
    // request's line, deciding the ratio sampler — so by default the request
    // starts its own trace and links the caller's, as OpenTelemetry advises
    // for a public endpoint; an operator whose proxy sets the header trusts it
    // (OB1_OTEL_TRUST_TRACEPARENT=1) and it is continued (review pass 6), as is
    // one a server's caller holds a key for (`trustParent`: the REST core's
    // forwarder, SMD-2287 PR 4c).
    const remote = otel.propagation.extract(otel.ROOT_CONTEXT, headers, HEADERS);
    const trusted = trustParent || trustsTraceparent();
    const parent = trusted ? remote : otel.ROOT_CONTEXT;
    const caller = trusted ? undefined : otel.trace.getSpanContext(remote);
    this.incoming = trusted ? incomingTrace(headers.get("traceparent")) : undefined;
    const name = METHODS.has(method) ? method : "?";
    // An SDK that throws as the span starts leaves the request a span that records nothing, not a failed request (review pass 2).
    let span: otel.Span;
    try {
      span = tracer().startSpan(name === "?" ? "HTTP" : name, {
        kind: otel.SpanKind.SERVER,
        startTime: this.started,
        attributes: { "http.request.method": name === "?" ? "_OTHER" : name, "ob1.door": door },
        links: caller && otel.isSpanContextValid(caller) ? [{ context: caller }] : undefined,
      }, parent);
    } catch {
      span = otel.trace.wrapSpanContext(otel.INVALID_SPAN_CONTEXT);
    }
    this.span = span;
    this.context = otel.trace.setSpan(parent, this.span);
  }

  /** The request's trace id: its span's, or, where no collector is set, a trusted incoming `traceparent`'s. */
  get traceId(): string | undefined {
    try {
      const own = this.span.spanContext();
      if (otel.isSpanContextValid(own)) return own.traceId;
    } catch {}
    return this.incoming;
  }

  /** Runs `fn` with the request's span current, so a tool's span (withToolSpan) is its child. */
  run<T>(fn: () => T): T {
    return otel.context.with(this.context, fn);
  }

  /** Whether the client is gone: its request's signal aborted. */
  get clientGone(): boolean {
    return this.signal.aborted;
  }

  /** Whether the line is written. */
  get ended(): boolean {
    return this.done;
  }

  /** Marks a fault on the request's span, by its kind and code alone (faultOf) — a webhook's, whose request has no tool span (PR 2c). */
  fault(err: unknown): void {
    if (!this.done) markFault(this.span, err);
  }

  /**
   * Writes the line, once, with what the record holds and what `fields` adds;
   * later calls do nothing. `at` is when the request ended (performance.now()),
   * now unless the caller noted it before work of its own, so `ms` is the
   * request's time, not the log's.
   */
  end(fields: RequestFields = {}, at: number = performance.now()): void {
    if (this.done) return;
    this.done = true;
    OPEN.delete(this);
    const { route, rpc, rev, tool, agent, status, outcome, code } = this;
    const record: RequestRecord = { door: this.door, method: this.method, route, rpc, rev, tool, agent, status, outcome, code, ...fields, ms: at - this.started, trace: this.traceId };
    try {
      this.write(record);
    } finally {
      // The span, the histogram's point and the log record whatever the line's sink does.
      const fields = checked(record);
      const span = spanOf(fields, this.refusedAtKey);
      // A request the server did not accept: its span unended (never exported) and no record past the minute's budget; its point always.
      const accepted = (record.agent !== undefined && !this.refusedAtKey) || this.hookAccepted;
      // One begun before the SDK loaded has no span to send and spends none of the budget; its record goes nowhere either (review pass 5).
      const sent = !this.liveness && (accepted || sdk === undefined || (this.loaded && anonymousSent()));
      // Never the request's undoing: an SDK that throws here loses its span (review pass 2), its point and its record (PR 2c), not the request.
      try {
        this.span.updateName(span.name);
        this.span.setAttributes(span.attributes);
        if (span.error) this.span.setStatus({ code: otel.SpanStatusCode.ERROR });
        if (sent) this.span.end(at);
      } catch {}
      try {
        histogram("http.server.request.duration", REQUEST_DURATION).record(Math.max(0, at - this.started) / 1000, labelsOf(span.attributes, fields, this.refusedAtKey));
        if (sdk && sent) {
          const body: Record<string, string | number> = {};
          for (const [key, value] of Object.entries(fields)) if (value !== undefined) body[key] = value;
          sdk.emit({ body, severity: span.error ? "ERROR" : fields.outcome === undefined || fields.outcome === "ok" ? "INFO" : "WARN", context: this.context, at });
        }
      } catch {}
    }
  }
}

/**
 * One tool call's span, a child of its request's (PR 2b): `execute_tool
 * <tool>`, its tool's name held to the manifest's (`gen_ai.tool.name`), ended
 * once with how the call ended — the outcomes a call can have — and its code.
 * Its name is held to the manifest's tools and the enabled plugins'.
 */
export interface ToolSpan {
  end(outcome: "ok" | "refused" | "error" | "cut", code?: string): void;
  /** Marks what the call threw on its span, by its kind and code alone (faultOf), before it ends (PR 2c). */
  fault(err: unknown): void;
}

/**
 * Runs one tool call under its own span, current while it runs (so what the
 * call starts — a provider call, a store operation — is its child): `fn`
 * ends it with how the call ended; one that throws first ends it as an error,
 * and one that returns without ending it ends it `ok` (tracing.ts).
 */
export function withToolSpan<T>(tool: string, fn: (span: ToolSpan) => Promise<T>): Promise<T> {
  const name = toolName(tool) ?? "?";
  // A throw's error.type is its outcome, as a tool call's has always been: a tool's fault code is its reply's, not the throw's.
  return OTEL_TRACING.run(`execute_tool ${name}`, { attributes: { "gen_ai.tool.name": name }, errorType: () => "error" }, (work) => fn({
    end: (outcome, code) => {
      const checkedCode = spelled(code, CODE);
      work.set({ "ob1.code": checkedCode });
      // A fault, or a call the stop cut off, as a request's span says either.
      work.end(outcome, checkedCode);
    },
    fault: work.fault,
  }));
}

/** The exporter and protocol values the OpenTelemetry SDKs name, which a line may echo; any other is not shown. */
const KNOWN_SETTINGS: ReadonlySet<string> = new Set(["otlp", "none", "console", "prometheus", "zipkin", "jaeger", "logging", "grpc", "http/protobuf", "http/json"]);

/** Each signal: its name, what a line calls what it sends, and its part of the variables' names. */
const SIGNALS = [["traces", "spans", "TRACES"], ["metrics", "metrics", "METRICS"], ["logs", "log records", "LOGS"]] as const;

/** Words as a sentence lists them: `a`, `a and b`, `a, b and c`. */
const listed = (words: readonly string[], last: "and" | "or") => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} ${last} ${words[words.length - 1]}`);

/**
 * What a telemetry line says, beside its words (SMD-2909), so a reader judges by the kind and never the prose:
 * `goes` (where signals go), `unread` (a setting not read; the signal goes anyway), `off` (switched off on purpose:
 * OTEL_SDK_DISABLED or an exporter's `none`), `no-url` (an endpoint that is no http(s) URL), `query` (the shared
 * endpoint with a query string or fragment), `not-started` (the SDK would not load or set up), `not-sent` (what an
 * export, a full queue or the anonymous budget lost) and `note` (a setting held to its bound, or not read and its
 * default used). `unread` is no problem and `note` a warning: what is unread changes nothing that is sent (a console
 * exporter, a protocol), while a note's default changes how the server sends (its interval, batch or queue).
 */
export type SaidKind = "goes" | "unread" | "off" | "no-url" | "query" | "not-started" | "not-sent" | "note";
/** A telemetry line and what it says. */
export interface Said {
  line: string;
  kind: SaidKind;
}

/** Where each signal goes, by startTelemetry's reading of the environment: each signal's URL, why one goes nowhere or what is not read (`reasons`, each a line and its kind), and where the others go. */
export interface TelemetryPlan {
  urls: Partial<Record<"traces" | "metrics" | "logs", string>>;
  reasons: Said[];
  goes: { variable: string; origin: string; words: string[] }[];
}

/**
 * Where each signal goes (PR 2c): to its own endpoint
 * (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, …_METRICS_…, …_LOGS_…) as given, else
 * to OTEL_EXPORTER_OTLP_ENDPOINT with the signal's path (`/v1/traces`), as the
 * SDK's variables say; nowhere with neither. A signal named somewhere goes
 * nowhere under OTEL_SDK_DISABLED=true or its own exporter's `none`
 * (OTEL_TRACES_EXPORTER, OTEL_METRICS_EXPORTER, OTEL_LOGS_EXPORTER), where
 * the URL it would be sent to is no http(s) URL, or where the shared endpoint
 * has a query string or a fragment, which the signal's path would follow —
 * each said in a line, by the variable's name, never its value. Only `otlp`
 * and `none` of an exporter's values are read (a list that names `none` is
 * off), and only OTLP/HTTP JSON is sent: any other exporter or protocol asked
 * for is said, and the signal goes as OTLP/HTTP JSON (review pass 1). Each
 * value is read trimmed, a blank one as unset, and an endpoint with
 * whitespace inside is no URL (review pass 2).
 */
export function planTelemetry(env: Record<string, string | undefined> = process.env): TelemetryPlan {
  const plan: TelemetryPlan = { urls: {}, reasons: [], goes: [] };
  // A value is read trimmed, and one that is blank is unset (review pass 2: a trailing space after a path was sent to `/%20/…`).
  const read = (name: string) => env[name]?.trim() || undefined;
  const named = SIGNALS.flatMap(([signal, word, part]) => {
    const own = `OTEL_EXPORTER_OTLP_${part}_ENDPOINT`;
    const variable = read(own) ? own : read("OTEL_EXPORTER_OTLP_ENDPOINT") ? "OTEL_EXPORTER_OTLP_ENDPOINT" : undefined;
    return variable === undefined ? [] : [{ signal, word, part, variable }];
  });
  if (named.length === 0) return plan;
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") {
    const variables = [...new Set(named.map((n) => n.variable))];
    plan.reasons.push({ line: `telemetry: ${listed(variables, "and")} ${variables.length === 1 ? "is" : "are"} set, but OTEL_SDK_DISABLED=true: no ${listed(named.map((n) => n.word), "or")} are sent (SMD-1849)`, kind: "off" });
    return plan;
  }
  // Each why with its kind (SMD-2909), and the signals it holds back.
  const nowhere = new Map<string, { kind: SaidKind; words: string[] }>();
  const unread = new Map<string, string[]>();
  const somewhere = new Map<string, { variable: string; origin: string; words: string[] }>();
  const add = (map: Map<string, string[]>, key: string, word: string) => map.set(key, [...(map.get(key) ?? []), word]);
  // A value echoed only where it is a setting the SDKs know (`console`, `grpc`, a list of them): another may be a
  // secret pasted into the wrong variable, and is named by its variable alone (review passes 3–4).
  const quoted = (value: string) => (value.toLowerCase().split(",").every((v) => KNOWN_SETTINGS.has(v.trim())) ? JSON.stringify(value) : "(a value not shown)");
  for (const { signal, word, part, variable } of named) {
    const endpoint = read(variable)!;
    const shared = variable === "OTEL_EXPORTER_OTLP_ENDPOINT";
    // The URL the exporter is handed, checked itself: a base the parser forgives can make one it does not (review pass 1).
    const target = shared ? `${endpoint.replace(/\/?$/, "/")}v1/${signal}` : endpoint;
    let url: URL | undefined;
    try {
      url = new URL(target);
    } catch {}
    // An exporter is a list (`otlp,console`): one that names `none` is off, as the SDK's own reading has it (review pass 2).
    const exporterValue = read(`OTEL_${part}_EXPORTER`);
    const exporters = (exporterValue ?? "").toLowerCase().split(",").map((e) => e.trim()).filter((e) => e !== "");
    const [why, kind]: [string, SaidKind] | [undefined, undefined] = exporters.includes("none") ? [`${variable} is set, but OTEL_${part}_EXPORTER=none`, "off"]
      : url === undefined || (url.protocol !== "http:" && url.protocol !== "https:") || /\s/.test(endpoint) ? [`${variable} is not an http(s) URL`, "no-url"]
      : shared && /[?#]/.test(endpoint) ? [`${variable} has a query string or a fragment, which the signal's path would follow`, "query"] : [undefined, undefined];
    // No URL is always a why (no http(s) URL), so past this a URL is there.
    if (why !== undefined || url === undefined) {
      nowhere.set(why!, { kind: kind!, words: [...(nowhere.get(why!)?.words ?? []), word] });
      continue;
    }
    if (exporters.some((e) => e !== "otlp")) add(unread, `OTEL_${part}_EXPORTER ${quoted(exporterValue!)} is not read (only otlp or none)`, word);
    const protocolVariable = read(`OTEL_EXPORTER_OTLP_${part}_PROTOCOL`) ? `OTEL_EXPORTER_OTLP_${part}_PROTOCOL` : "OTEL_EXPORTER_OTLP_PROTOCOL";
    const protocol = read(protocolVariable);
    if (protocol && protocol.toLowerCase() !== "http/json") add(unread, `${protocolVariable} ${quoted(protocol)} is not read`, word);
    plan.urls[signal] = target;
    const key = `${variable} ${url.origin}`;
    const goes = somewhere.get(key) ?? { variable, origin: url.origin, words: [] };
    goes.words.push(word);
    somewhere.set(key, goes);
  }
  for (const [why, { kind, words }] of nowhere) plan.reasons.push({ line: `telemetry: ${why}: no ${listed(words, "or")} are sent (SMD-1849)`, kind });
  for (const [what, words] of unread) plan.reasons.push({ line: `telemetry: ${what}: ${listed(words, "and")} go as OTLP/HTTP JSON (SMD-1849)`, kind: "unread" });
  plan.goes = [...somewhere.values()];
  return plan;
}

/** The lines saying where a plan's signals go, as a start that set the SDK up says them (SMD-2909: shared, so a reader's cells are the start's own). */
export function goesLines(serviceName: string, plan: TelemetryPlan): Said[] {
  return plan.goes.map((goes) => ({ line: `telemetry: ${labelPart(serviceName)}'s ${listed(goes.words, "and")} go to ${goes.origin} over OTLP/HTTP (${goes.variable}, SMD-1849)`, kind: "goes" }));
}

/**
 * Sets up the OpenTelemetry SDK where an operator names a collector — a server
 * calls it where it serves, and the SDK (otel-setup.ts) is loaded only then, so
 * a process that names no collector never loads it. Each signal goes where
 * planTelemetry says, and what goes nowhere is said, by planTelemetry's reasons.
 * Says where the rest go — the variable and the endpoint's origin alone, so a
 * credential in it stays out of the log — or that its SDK could not be loaded
 * or set up, by the error's name alone (a message can carry the URL). A
 * request that arrives before the SDK has loaded (tens of milliseconds) has a
 * no-op span; one that also ends before has no point and no log record, and
 * one that ends after has both, with no trace id, as its line has none (review
 * pass 3). `log` is given each line with its kind (`Said`), which preflight's
 * row reads; `load` is otel-setup.ts but for a suite. Returns whether it set
 * one up.
 */
export function startTelemetry(
  serviceName: string,
  log: (line: string, kind: SaidKind) => void = (line) => console.warn(line),
  load: () => Promise<Pick<typeof import("./otel-setup.ts"), "setUpTelemetry">> = () => import("./otel-setup.ts"),
  { oneShot = false }: { oneShot?: boolean } = {},
): Promise<boolean> {
  if (starting) return starting;
  const plan = planTelemetry();
  for (const { line, kind } of plan.reasons) log(line, kind);
  if (plan.goes.length === 0) return Promise.resolve(false);
  const own = generation;
  // After a stop still in progress, so this start's SDK is never the one it shuts down (review pass 7).
  starting = (stopping ?? Promise.resolve()).then(load).then(async ({ setUpTelemetry }) => {
    const set = setUpTelemetry(serviceName, { report: { warn: (line) => log(line, "not-sent"), note: (line) => log(line, "note") }, urls: plan.urls, oneShot });
    // A stop came while this loaded: this start is not the SDK's, and goes before the stop returns (review passes 6–7).
    if (own !== generation) {
      await set.shutdown();
      return undefined;
    }
    sdk = set;
    // A count left by a stop (requests ended while it shut down) is said before the reset (review pass 6).
    sayUnsent();
    anonymous = { minute: -1, sent: 0, unsent: 0 };
    telemetryLog = (line) => log(line, "not-sent");
    return set;
  }).catch((err: unknown) => {
    // The import's failure or the setup's, a server that serves either way (review pass 4: a throw in the setup killed it).
    log(`telemetry: not started (${err instanceof Error ? err.name : "error"}): no ${listed(plan.goes.flatMap((g) => g.words), "or")} are sent (SMD-1849)`, "not-started");
    return undefined;
  }).then((set) => {
    // Said outside the guard, of this start's own SDK: a sink that throws here leaves it running, and is not read as a failed start (review pass 5).
    if (set) {
      try {
        for (const { line, kind } of goesLines(set.serviceName, plan)) log(line, kind);
      } catch {}
    }
    return set !== undefined;
  });
  return starting;
}

/**
 * `preflight --deep`'s telemetry row (PR 2d review passes 1–2), from what the
 * start and the send said (`said`, startTelemetry's lines, each with its kind:
 * the status reads the kinds alone, the words only make the detail, SMD-2909),
 * the signals with a URL, the provider probes made and how the send went: `ok`
 * where the probes' spans or points went — by the signals that go, a flush
 * that found nothing left counted as gone, since a span batch may have sent
 * them first; a warning for what the server would share — an export not sent,
 * an endpoint that is no URL or has a query string, an SDK that would not
 * start, a setting held to its bound or read as its default — whatever was
 * sent; a skip where no collector is named, spans and points both go nowhere
 * (a signal off on purpose by `OTEL_SDK_DISABLED` or an exporter's `none`
 * among them), or no probe ran. A line that says where a signal goes, what is
 * not read, or what is off is no problem. Each line once, in a row's words.
 */
export function telemetryRow(state: { started: boolean; said: readonly Said[]; urls: TelemetryPlan["urls"]; probes: number; sent?: FlushResult; boundMs: number }): AdvisoryRow {
  // Judged by each line's kind, never its words (SMD-2909); the skips below come from what goes, not from a kind.
  const wrong = state.said.some(({ kind }) => kind !== "goes" && kind !== "unread" && kind !== "off");
  // The detail: no `telemetry:` before, no ticket after; one of each: the flush and the shutdown each send the metrics' reading, so a refused one is said twice.
  const said = [...new Set(state.said.map(({ line }) => line.replace(/^telemetry: /, "").replace(/ \(SMD-1849\)$/, "").replace(/, SMD-1849\)$/, ")")))];
  const row = (status: "ok" | "warn" | "skip", detail: string) => status === "warn"
    ? { status, detail, fix: "Fix what the row names, or check the collector is up and reachable from here; the server reads the same variables and sends to the same." }
    : { status, detail };
  if (!state.started && said.length === 0) return row("skip", "no collector named (OTEL_EXPORTER_OTLP_ENDPOINT or a signal's own endpoint): the probes' spans and points go nowhere");
  // What the probes make — spans, points — by the signals that go somewhere; a log record they never make.
  const carried = state.started ? [state.urls.traces ? "spans" : undefined, state.urls.metrics ? "points" : undefined].filter((w): w is string => w !== undefined) : [];
  if (carried.length === 0) return row(wrong ? "warn" : "skip", `the probes' spans and points go nowhere — ${said.join("; ")}`);
  if (state.probes === 0) return row(wrong ? "warn" : "skip", `no provider probe ran, so nothing was sent — ${said.join("; ")}`);
  const went = state.sent === "sent" || state.sent === "none";
  const what = `the provider probes' ${carried.join(" and ")}`;
  const how = went ? "sent" : state.sent === "timeout" ? `not all sent within ${state.boundMs / 1000} s` : "not all sent";
  return row(went && !wrong ? "ok" : "warn", `${what} ${how} — ${said.join("; ")}`);
}

/**
 * Shuts the SDK down and forgets its start, so a suite can start it again;
 * spans are no-ops after. A start still loading is waited for, its own SDK
 * shut down before this returns, and a start made meanwhile waits for this.
 */
export async function stopTelemetry(): Promise<void> {
  generation += 1;
  const loading = starting;
  starting = undefined;
  const stop = (async () => {
    await loading;
    sayUnsent();
    await sdk?.shutdown();
    sdk = undefined;
    stopMark = undefined;
  })();
  stopping = stop;
  try {
    await stop;
  } finally {
    if (stopping === stop) stopping = undefined;
  }
}

/**
 * Where each signal's exports stand, kept for the flush: a server's stop takes
 * it at its signal, so the stop's word counts an export lost while it drains
 * as well as in its flush, and never one lost before the signal, which was
 * said on its own line then (SMD-3297). Nothing with no collector set, or one
 * still loading at the signal: that stop counts from its flush's start.
 */
export function markTelemetry(): void {
  stopMark = sdk?.mark();
}

/**
 * Sends what each signal still holds — the spans and log records batched, the
 * metrics' last reading — and waits for what is on its way: how that ended
 * since markTelemetry where the stop took one, else since the flush began, or
 * undefined with no collector set. A server's stop runs it beside closing its
 * pool, under a bound of its own (SMD-2902), and says which (shutdown.ts);
 * first it says what the anonymous budget held back, since a server's stop
 * never shuts the SDK down (review pass 3).
 */
export async function flushTelemetry(): Promise<FlushResult | undefined> {
  sayUnsent();
  return sdk?.flush(stopMark);
}

/**
 * The stop's flush cut short, at its bound or by a second signal (SMD-2902):
 * says, by signal, how many spans, log records and metric exports were on
 * their way or still batched, as not sent for `kind` — the stop's own line
 * then says only that not all was sent. Nothing with no collector set.
 */
export function cutTelemetry(kind: string): void {
  sdk?.cut(kind);
}

/**
 * A request's record, made as a server's first middleware receives it; `write` is where its line goes (logRequest
 * unless a suite says). `trustParent`: its `traceparent` is continued, whatever OB1_OTEL_TRUST_TRACEPARENT says — the
 * REST core's word for a request its forwarder carried (SMD-2287 PR 4c).
 */
export function beginRequest(door: Door, req: Request, write: (r: RequestRecord) => void = logRequest, { trustParent = false } = {}): RequestTrace {
  const trace = new RequestTrace(door, req.method, write, req.signal, req.headers, trustParent);
  RECORDS.set(req, trace);
  return trace;
}

/** Writes the `traceparent` key alone: a span this server started carries no caller's `tracestate` (HEADERS), and nothing else goes. */
const TRACEPARENT_ONLY: otel.TextMapSetter<Record<string, string>> = { set: (carrier, key, value) => { if (key === "traceparent") carrier[key] = value; } };

/**
 * The current span's `traceparent`, for a call this server makes on another
 * (the MCP server's on the REST core, SMD-2287 PR 4c): the REST core continues
 * it for its forwarder, so a tool call and the operation it ran are one trace.
 * None with no SDK, or no span current.
 */
export function outgoingTraceparent(): Record<string, string> {
  const carrier: Record<string, string> = {};
  try {
    otel.propagation.inject(otel.context.active(), carrier, TRACEPARENT_ONLY);
  } catch {}
  return carrier;
}

/**
 * How many records are open: a request in flight, or one whose end never
 * came — the suites hold it to where it started once their requests are done.
 */
export function openRequestCount(): number {
  return OPEN.size;
}

/** The record the middleware made for this request, if one did. */
export function traceOf(req: Request): RequestTrace | undefined {
  return RECORDS.get(req);
}

/** What a stream's keepalive (sse.ts withSseKeepalive) is handed to end a record with. */
export type StreamEnds = { onEnd: (bytes?: number) => void; onStall: () => void; onCancel: () => void };

/**
 * Ties a request's record to the event stream that answers it, for a handler
 * whose answer outlives it (a job stream): the record is deferred — the
 * middleware leaves it — and ended where the stream ends, whichever comes
 * first: `ok` with its bytes when the stream closes, `stalled` at the
 * keepalive's ceiling, or `abandoned` when the client is gone — already gone
 * as the handler gets here (a listener added to an aborted signal never
 * fires, so that is checked by hand), gone later (the signal), or the body
 * let go of with no abort (sse.ts's onCancel, how a runtime that never aborts
 * the signal says it).
 */
export function endsWithStream(trace: RequestTrace, signal: AbortSignal): StreamEnds {
  trace.deferred = true;
  trace.status = 200;
  const gone = () => trace.end({ outcome: "abandoned" });
  if (signal.aborted) gone();
  else signal.addEventListener("abort", gone, { once: true });
  return {
    onEnd: (bytes) => trace.end({ outcome: "ok", bytes }),
    onStall: () => trace.end({ outcome: "stalled" }),
    onCancel: gone,
  };
}

/**
 * How a listen stream the MCP server held open ended (SMD-4459), on the record its end writes:
 * - `client`: its client's side went. Its client closed it, or its connection dropped: the server is told one thing
 *   for both (measured on Bun 1.4.3: a fetch aborted, its reader cancelled, the client's exit, its kill, a socket
 *   half-closed, destroyed and reset each reach the request as "The connection was closed"), so the record has one
 *   word for them. Whether the proxy's access log tells the two apart was not measured;
 * - `stop`: the server's stop closed it. Written as the stop's drain ends, before its flush, so the record is sent;
 * - `server`: the server ended it itself: a listen that asks for nothing this server sends is acknowledged and
 *   closed at once;
 * - `revoked`: the server ended it because its caller no longer stands (SMD-4493). Written first; the stream is
 *   then sent a closing frame and ended;
 * - `ordered`: the server ended it because an operator ordered its caller's streams ended (SMD-4493,
 *   `end_listen_streams`). Written first, and the stream then ended, as a `revoked` one is. It is the one record
 *   that an order was applied;
 * - `grant_ended`: the server ended it because the grant its caller's token named has ended at the authorization
 *   server (SMD-4493, decision 5). Written first, and the stream then ended, as a `revoked` one is. Its caller
 *   stands, and a sign-in again is a new grant;
 * - `ungranted`: the server ended it because the token it was opened under named no grant and has lapsed, while
 *   the authorization server now issues tokens that name one (SMD-4493, the maintainer's answer of 2026-12-08).
 *   Written first, and the stream then ended, as a `revoked` one is. Its caller stands, and the stream its
 *   client opens next names its grant, where the authorization server still issues the claim.
 * None is a failure, and none is a request's outcome: a stream's request ended `ok` when the stream opened.
 */
export type ListenEnd = "client" | "stop" | "server" | "revoked" | "ordered" | "grant_ended" | "ungranted";
const LISTEN_ENDS: ReadonlySet<string> = new Set<ListenEnd>(["client", "stop", "server", "revoked", "ordered", "grant_ended", "ungranted"]);

/** A listen stream's end, as the route knows it: whose stream, how it ended, how long it was held, and its opening request's trace id. */
export interface ListenEndRecord {
  /** The configured name of the key that opened it, as its request's line has it. */
  agent?: string;
  end: ListenEnd;
  /** Milliseconds from the stream's opening, where its request's line was written, to its end. */
  heldMs: number;
  /** The trace id on its opening request's line, so the two lines are one stream's. */
  trace?: string;
}

/**
 * How long a listen stream was held, in seconds: from a second, under which a stream was opened and dropped, to a
 * day. A stream is held until its client goes or the server restarts, so most of a healthy brain's are hours.
 */
const LISTEN_HELD: HistogramSpec = {
  unit: "s",
  description: "How long each listen stream was held open, to its end (SMD-4459)",
  bounds: [1, 5, 15, 60, 300, 900, 3600, 14400, 43200, 86400],
};

/** An end's fields, each held to its rule as a request's are (checked): these keys and no other, in this order. */
function checkedEnd(r: ListenEndRecord) {
  return {
    door: "mcp" as const,
    event: "listen_end" as const,
    // A name that is no string is `?`.
    agent: r.agent === undefined ? undefined : typeof r.agent === "string" ? labelPart(r.agent) : "?",
    end: known(r.end, LISTEN_ENDS) as ListenEnd | "?",
    held_ms: count(r.heldMs) ?? 0,
    trace: r.trace !== undefined && TRACE_ID.test(r.trace) ? r.trace : undefined,
  };
}

/** The line for a listen stream's end: JSON with `ts` first, then its checked fields (an absent one left out). */
export function listenEndLine(r: ListenEndRecord, now: Date = new Date()): string {
  return JSON.stringify({ ts: now.toISOString(), ...checkedEnd(r) });
}

/**
 * Records a listen stream's end (SMD-4459), at once and whole: its line, where request lines go; one point on
 * `ob1.mcp.listen_stream.duration`, labelled with how it ended; and, where log records are sent, a record named
 * `ob1.listen_end` whose body is the line's fields. Nothing of it is a request's: the line has an `event` and no
 * `outcome`, `method` or `status`, so what reads a line's `outcome` where it has one reads none of these (the
 * dashboard's panel of records not `ok` asks for one, and so does deploy/README.md's filter); no point
 * goes on the request-duration histogram, which the dashboard's percentiles and the failure alert read; and there is
 * no span, the stream's request having ended its own when the stream opened. Nothing is held open for it either: a
 * stream has no record between its opening's and this one.
 * It throws nothing: it is called from a stream's end and from the stop, and a sink or an SDK that throws loses what
 * it was writing and nothing else. A name that is no string is `?`, as an `end` it does not know is; a time held that is
 * no count is 0, and a trace id that fails its rule is left out. A record that is null or undefined is left unsaid;
 * any other value is read as a record, which the route's are.
 */
export function endListenStream(r: ListenEndRecord): void {
  let fields: ReturnType<typeof checkedEnd>;
  try {
    fields = checkedEnd(r);
  } catch {
    return;
  }
  try {
    sink(listenEndLine(r));
  } catch {}
  try {
    histogram("ob1.mcp.listen_stream.duration", LISTEN_HELD).record(fields.held_ms / 1000, { "ob1.end": fields.end });
  } catch {}
  try {
    if (!sdk) return;
    const body: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) body[key] = value;
    sdk.emit({ name: "ob1.listen_end", body, severity: "INFO", context: otel.ROOT_CONTEXT, at: performance.now() });
  } catch {}
}

/**
 * What a line of the MCP server's pass says (mcp-server/listen-pass.ts, SMD-4493), as fields: an outage as it
 * begins, with its cause in the line's own words and how many of the pass's requests had no answer; a pass answered
 * again, with the seconds since the pass that first was not; streams held for callers that cannot be asked of;
 * a pass that threw, by its error's name; and, of an operator's orders to end a caller's streams, that an answer
 * did not give them, with its cause and how many of the pass's answers gave none, and that they are read again.
 * And of the pass's second question, of the authorization server (decision 5): that it has no answer, with its
 * cause and how many of its requests had none; that it is answered again; streams held under a token that
 * names no grant; and a grant told as listed, by its digest, with how many streams were ended for it (the
 * maintainer's answer of 2026-12-10).
 */
export type ListenPassSaid =
  | { state: "unanswered"; cause: string; requests: number; unanswered: number }
  | { state: "answered"; after_s: number }
  | { state: "unasked"; streams: number }
  | { state: "failed"; error: string }
  | { state: "orders_unread"; cause: string; requests: number; unread: number }
  | { state: "orders_read"; after_s: number }
  | { state: "grants_unanswered"; cause: string; requests: number; unanswered: number }
  | { state: "grants_answered"; after_s: number }
  | { state: "ungranted"; streams: number }
  | { state: "grant_listed"; grant: string; streams: number };

/**
 * A line of the pass as a log record, where log records are sent (SMD-4493; the maintainer's word of 2026-11-29
 * for the four kinds of line there were then; the author's for the two of orders unread and for three of the
 * second question's four; its fourth, for a grant told as listed, is of the line the maintainer picked on
 * 2026-12-10, the record and its `INFO` being the author's): named `ob1.listen_pass`, at WARN, or at INFO for the lines
 * that say a pass was answered again, that the orders are read again, that the authorization server answers again and
 * that a grant is listed; its body the line itself as `message` and what it says as fields; under no span.
 * The line goes to the
 * server's stderr all the same, which the entry writes: this adds the record and nothing else, and throws nothing.
 * A line carries no caller's name and no caller's digest, and neither does a record. One carries a grant's digest:
 * the line for a grant told as listed, which is there to be joined to the authorization server's line by it.
 */
export function sayListenPass(line: string, said: ListenPassSaid): void {
  try {
    if (!sdk) return;
    sdk.emit({ name: "ob1.listen_pass", body: { door: "mcp", event: "listen_pass", ...said, message: line }, severity: said.state === "answered" || said.state === "orders_read" || said.state === "grants_answered" || said.state === "grant_listed" ? "INFO" : "WARN", context: otel.ROOT_CONTEXT, at: performance.now() });
  } catch {}
}

/**
 * Ends every record still open as `cut`: the stop's, when it closes what is
 * still in flight at its bound, and again just before its flush on every
 * path, for a record the runtime no longer counts (a client gone while its
 * handler waits). Each keeps the status its answer had, or 0 where there was
 * none yet. One whose client was already gone is `abandoned`, as the
 * middleware would have said had its handler returned first.
 */
export function cutOpenRequests(): void {
  // A tool call, a provider call, a store operation or a job still running is cut with it: its span ends too, so the
  // export carries it (review pass 1; PR 2d).
  cutOpenSpans();
  // Each ended alone: a sink that throws on one leaves the rest to end, and the stop to flush and exit (review pass 3).
  for (const trace of [...OPEN]) {
    try {
      trace.end({ outcome: trace.clientGone ? "abandoned" : "cut" });
    } catch {}
  }
}
