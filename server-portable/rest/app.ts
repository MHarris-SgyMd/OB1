// The REST core's HTTP surface (SMD-2284): every operation the MCP tools
// expose, as JSON, over the same core (core/index.ts) — routes from ROUTES,
// inputs held to the tool's own zod schema, a refusal answered as its code and
// its declared facts, a fault as FAILED. Authorization is here: a key's scope
// — or the key scope an authorization server's token maps to (oauth-token.ts,
// SMD-2286) — decides which operations it may call, and the agent registry
// decides whether the key still stands. Nothing here reads the store or calls a model; that is
// the core's, as it is for the MCP server.

import { Hono, type Context } from "hono";
import { z } from "zod";
import { authenticate, bearerOf, canRead, CLIENT_SCOPES, hashKey, headerKeys, isClientScope, parseKeyRecords, queryOf, type AuthConfig, type ClientScope, type Principal } from "../auth.ts";
import type { AgentOutcome } from "../agents.ts";
import { HEALTH_DEADLINE_MS, SPECS, type Core } from "../core/index.ts";
import { failure, refusalValue, RETRY_AFTER_SECONDS, type Refusal } from "../core/refusal.ts";
import { boundKeyword, boundList, boundSearch } from "../core/hit-text.ts";
import { mayCall, scopeOf, unlocks, visibleToolNames, type ToolName } from "../tools.ts";
import { JWT_SHAPE, UNREACHABLE_RETRY_AFTER_SECONDS } from "../oauth-edge.ts";
import type { TokenCheck } from "../oauth-token.ts";
import { asLive, runHook, runOperation, type LoadedHook, type LoadedOp, type LoadedPlugin } from "../core/index.ts";
import { boundAllows, isRunFailureNode, parseRunHeader, runBound, runDeclaration, runHeaderValue, runPrincipal, runRefusalOf, RUN_DIGEST_RE, RUN_SECRET_RE, type Bound, type RunRefusalCode } from "../core/index.ts";
import { subscribe as subscribeJob } from "../jobs.ts";
import { labelPart, withSseKeepalive } from "../sse.ts";
import { honoPath, pathFields, readsQuery, REFUSAL_STATUS, ROUTES, type CallOptions, type Method } from "./routes.ts";

export { REFUSAL_STATUS } from "./routes.ts";
import { openApiDocument } from "./openapi.ts";
import { beginRequest, endsWithStream, knowTools, logRequest, outcomeOf, requestLine, toolOutcome, traceOf, withToolSpan, type RequestRecord } from "../telemetry.ts";
import { isRecord } from "../is-record.ts";

/** The codes the REST core answers on its own, before or around an operation. */
export type TransportCode = "UNAUTHORIZED" | "REVOKED" | "BUSY" | "FORBIDDEN" | "REFUSED_INPUT" | "NO_ROUTE" | "METHOD_NOT_ALLOWED" | "FAILED" | "STORE_UNAVAILABLE" | "RUN_LISTENER_ONLY" | "RUN_CALLS_ONLY"
  // A run's pair (SMD-5501), on the run listener alone (SMD-5670): a run id with no `run` key, a refusal of the run
  // (core/runs.ts's RunRefusalCode), its declaration no longer enabled, a call the run's declaration does not list; and
  // the fetch's own, a handle no open run holds and one spent.
  | "RUN_ID_ALONE" | RunRefusalCode | "RUN_DECLARATION_GONE" | "CALL_NOT_DECLARED" | "NO_SUCH_HANDLE" | "HANDLE_SPENT"
  // A run's call whose hold ended while the call ran: answered as no retry, since it may have acted.
  | "RUN_HOLD_LOST"
  // The coordinator's report of a run's end (SMD-5501 PR 2): a digest that names no run, and a run whose calls in
  // flight outlasted the report's wait.
  | "RUN_NOT_FOUND" | "RUN_HELD";

export interface RestDeps {
  core: Core;
  /** Seeds the environment before the first read of it (root.ts's initEnv); runs on every request, a no-op once seeded. */
  init(): void;
  /** The configured keys. */
  keys(): AuthConfig;
  /**
   * The check of the authorization server's access tokens (oauth-token.ts),
   * or null where none is accepted: a stack that is not configured. Read per
   * request, as the keys are; absent, no token is accepted (SMD-2286).
   */
  tokens?(): TokenCheck | null;
  /** The agent registry's answer for a key: its stable id, a revocation, or busy (agents.ts). */
  resolve(principal: Principal): Promise<AgentOutcome>;
  /**
   * Which of these key digests the agent registry has revoked, read fresh and nothing written (agents.ts's `revoked`,
   * SMD-4493); a throw is a registry that could not be read. Absent, the route that asks it answers that it cannot.
   */
  revoked?(keyHashes: readonly string[]): Promise<string[]>;
  /**
   * The latest order an operator made to end each of these names' listen streams, for the names that have one (the
   * store's `latestListenOrders`, migration 160; SMD-4493 PR 3a); a throw is orders that could not be read. Absent,
   * the route that asks it answers with no order.
   */
  orders?(names: readonly string[]): Promise<{ name: string; id: string; orderedAt: string; ageSeconds: number }[]>;
  /** Wraps a detached run (a job), so the stop waits for it. */
  track: CallOptions["track"];
  /** Where the one line per request goes (telemetry.ts's requestLine); telemetry.ts's request log unless a suite listens. */
  log?: (line: string) => void;
  /** The enabled plugins (root.ts's plugins), read at the first request that needs them; none when absent (SMD-2310). */
  plugins?: () => readonly LoadedPlugin[];
  /** The webhooks served and their secrets (root.ts's hooks), read at the first delivery; none when absent (SMD-2310). */
  hooks?: () => { hooks: readonly LoadedHook[]; secrets: ReadonlyMap<string, string> };
  /**
   * Where a webhook fault's one line goes — the message its anonymous sender
   * is not told — stderr unless a suite listens. Not the request line, which
   * holds no free text (telemetry.ts); that line still says the 500 and FAILED.
   */
  faultLog?: (line: string) => void;
}

/** The most callers one question of their standing may name (SMD-4493): the MCP server's own bound on the streams it holds. */
export const STANDING_CALLERS_MAX = 256;
/**
 * The most that question's body may be, past which it is refused (413) unread: 1 MiB, some four thousand bytes a pair.
 * A name has no bound of its own here, since a key's has none in the key list: one caller with a long name must not
 * turn every question that names it into a refusal, which answers for no caller.
 */
const STANDING_BODY_LIMIT = 1024 * 1024;
/** A fault's first line for a log line, 200 characters at the most: of anything thrown, one whose words cannot be read among them. */
function faultWords(err: unknown): string {
  try {
    return String((err as Error)?.message ?? err).split("\n")[0].slice(0, 200);
  } catch {
    return "a fault whose words could not be read";
  }
}

/** The question: each caller by its name and the digest `whoami` gave for it. */
const STANDING_INPUT = z.object({
  callers: z.array(z.object({ name: z.string().min(1), digest: z.string().regex(/^[0-9a-f]{64}$/, "not 64 lower-case hex digits") }).strict()).max(STANDING_CALLERS_MAX),
}).strict();

/**
 * The digests of the keys a caller may present, as the key list holds them now: each listed key of a caller's scope,
 * and the old single key's. A service's key (a forwarder's, a run key, the coordinator's) is no caller's.
 */
function callerDigests(cfg: AuthConfig): Set<string> {
  const digests = new Set(cfg.MCP_ACCESS_KEYS ? parseKeyRecords(cfg.MCP_ACCESS_KEYS).keys.filter((k) => isClientScope(k.scope)).map((k) => k.sha256) : []);
  if (cfg.MCP_ACCESS_KEY) digests.add(hashKey(cfg.MCP_ACCESS_KEY));
  return digests;
}

/**
 * The scope the key list holds now for a caller's key digest (SMD-5501): a listed caller's key's own scope, the old
 * single key's write, or null for a digest no caller's key in the list has (taken out, rotated, or a service's key).
 */
function listedScopeOf(cfg: AuthConfig, digest: string): ClientScope | null {
  const listed = cfg.MCP_ACCESS_KEYS ? parseKeyRecords(cfg.MCP_ACCESS_KEYS).keys.find((k) => k.sha256 === digest && isClientScope(k.scope)) : undefined;
  if (listed) return listed.scope as ClientScope;
  return cfg.MCP_ACCESS_KEY && hashKey(cfg.MCP_ACCESS_KEY) === digest ? "write" : null;
}

/** The most a webhook delivery's body may be: 1 MiB, past which it is refused (413) before a handler reads it. */
export const HOOK_BODY_LIMIT = 1024 * 1024;

/** A request's body as bytes, read until `limit` and no further: null, the stream cancelled, past it. */
async function boundedBody(req: Request, limit: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

/**
 * An operation's call under its tool's span (telemetry.ts, PR 2b), ended with
 * how the operation ended: `ok`, a refusal with its code, or — thrown — an
 * error with the code its answer will carry, and the throw's kind and code
 * (PR 2c).
 */
function traced<O extends { ok: boolean }>(tool: string, faultCode: string, call: () => Promise<O>): Promise<O> {
  return withToolSpan(tool, async (span) => {
    try {
      const outcome = await call();
      // A refusal whose code is a fault's (the brain's own embedding provider failing, SMD-2892) ends as an error, as
      // the request line and the MCP server's tool span count it (review pass 2).
      const code = (outcome as { refusal?: { code?: string } }).refusal?.code;
      span.end(toolOutcome(outcome.ok, code), code);
      return outcome;
    } catch (err) {
      span.fault(err);
      span.end("error", faultCode);
      throw err;
    }
  });
}

/** The transport's refusals of a caller's key: none or a wrong one, a revoked one, the registry busy, a scope that lacks the route. */
const KEY_REFUSALS: ReadonlySet<string> = new Set(["UNAUTHORIZED", "REVOKED", "BUSY", "FORBIDDEN",
  // A run's pair refused is the credential's refusal, as a key's is (SMD-5501).
  "RUN_ID_ALONE", "NO_SUCH_RUN", "RUN_KEY_NO_PLUGIN", "RUN_WRONG_PLUGIN", "RUN_PAST_DEADLINE", "RUN_SUPERSEDED", "RUN_CALLER_REVOKED", "RUN_DECLARATION_GONE"]);

/** The status each refusal of a run's pair answers: 401 for the pair that names no run it may act as now, 403 for a key or a declaration an operator must set right. */
const RUN_REFUSAL_STATUS: Record<RunRefusalCode | "RUN_DECLARATION_GONE", 401 | 403> = {
  NO_SUCH_RUN: 401, RUN_PAST_DEADLINE: 401, RUN_SUPERSEDED: 401, RUN_CALLER_REVOKED: 401,
  RUN_KEY_NO_PLUGIN: 403, RUN_WRONG_PLUGIN: 403, RUN_DECLARATION_GONE: 403,
};

/** The most a fetch's body may be: its one handle, and room for white space. */
const RUN_INPUT_BODY_LIMIT = 4 * 1024;
/** The fetch's body: the handle alone, never in an address or a header (docs/brain-coordinator.md, "Identity"). */
const RUN_INPUT_BODY = z.object({ handle: z.string().regex(RUN_SECRET_RE, "not 32 lower-case hex digits") }).strict();

/** The most a reported end's body may be: a run's digest, a node's name, and room for white space. */
const RUN_END_BODY_LIMIT = 4 * 1024;
/**
 * A reported end's body: the run by its id's sha256 (of the id's 16 bytes, core/runs.ts runDigestOf: a digest of
 * its 32 hex characters names no run), never the id, which no route of the main listener is sent; and the failing
 * node's name where n8n's answer gave one, held to a name's shape by its sender: a name out of shape refuses the
 * whole report, the end's time with it.
 */
const RUN_END_BODY = z.object({
  run: z.string().regex(RUN_DIGEST_RE, "not 64 lower-case hex digits"),
  node: z.string().refine(isRunFailureNode, "not a node's name: empty, untrimmed, over 128 characters, not well-formed text or holding a control character").optional(),
}).strict();

/** The `Retry-After` header for each 503 marked retryable, set to core/refusal.ts's RETRY_AFTER_SECONDS, whose docblock lists those 503s. */
const RETRY_AFTER = { "Retry-After": String(RETRY_AFTER_SECONDS) };

/** The REST core reads keys from headers alone (auth.ts headerKeys). Re-exported for test-rest. */
export { headerKeys };

/**
 * The forwarder slot (SMD-2284, the ADR's decision 7): when the MCP server
 * forwards a client's key, it sends its own key here, and the REST core records
 * it as who carried the request (`act`). Only a forward-scope key is taken — a
 * key that is no caller's (auth.ts) — so a client holding two keys cannot stamp
 * one as the other's carrier. Its own header, apart from the caller's three, so
 * a forwarder is never read as a caller and a caller's key never as a forwarder.
 */
export const FORWARDER_HEADER = "x-brain-forwarder";

/**
 * A run's id, as n8n presents it beside its plugin's `run` key (docs/brain-coordinator.md, "Identity"), and the
 * route of the fetch of a run's input (its decisions' row 15). Both are read and served here (SMD-5501): the header
 * by caller()'s runCaller, the route below. Both are inside the stack only (row 16), so every public route to the
 * REST core deletes the header, and none reaches the path: the /api overlay and the edge leave it out, and the /hooks
 * overlay keeps its own prefix (SMD-5497). Checks 28, 28c and 36 read both names from this file and hold the tables to them,
 * so renaming the header or moving the route moves the tables too.
 */
export const RUN_HEADER = "x-brain-run";
export const RUN_INPUT_PATH = "/v1/run-input";

/**
 * The route of the coordinator's report of a run's end (SMD-5501 PR 2; docs/brain-coordinator.md, "Failure and
 * limits": the REST core records an end the coordinator reports with the `coordinate` key). On the main listener:
 * the coordinator is on no `runs` network. Inside the stack only, as a route a service's key reaches alone: a request
 * that came through /api is told there is no such route.
 */
export const RUN_END_PATH = "/v1/run-end";

/**
 * The routes a service's key reaches alone, which read no caller and no run's id: the forwarder's question and the
 * coordinator's report. The run listener serves none of them, with a run's id beside the request or without (the
 * door, below). **A new route of this kind is added here** (SMD-5504's, for a retry's handle or a task's run), or the
 * run listener serves it to any request that carries `x-brain-run`, as it served the report before review pass 1;
 * and a route that must stay inside the stack refuses a request with `X-Forwarded-Prefix` itself, as the report's does.
 */
const SERVICE_PATHS: ReadonlySet<string> = new Set(["/v1/callers/standing", RUN_END_PATH]);

/**
 * Each field's JSON-schema type, for reading it from a query string: "number", "integer", "boolean", "array", "object",
 * or anything else as text; an object's own fields' types beside it (`props`).
 */
function queryTypes(shape: Record<string, z.ZodType>): Map<string, { type: string; props: Map<string, string> }> {
  const out = new Map<string, { type: string; props: Map<string, string> }>();
  for (const [field, schema] of Object.entries(shape)) {
    const js = z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" }) as { type?: string; properties?: Record<string, { type?: string }> };
    out.set(field, { type: js.type ?? "string", props: new Map(Object.entries(js.properties ?? {}).map(([k, p]) => [k, p.type ?? "string"])) });
  }
  return out;
}

/** A number or a boolean read from a query value's text when it is one, by the type its field declares; else the text, for the schema to refuse. */
function queryValue(type: string | undefined, v: string): unknown {
  // A number as JavaScript prints one too (`1e-7`, `1e+21`), so a client's String(n) reads back as n.
  if ((type === "number" || type === "integer") && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v)) return Number(v);
  if (type === "boolean" && (v === "true" || v === "false")) return v === "true";
  return v;
}

/**
 * A query string as a tool's input: a number or a boolean read from its text
 * when it is one (else left as text, for the schema to refuse), an array field
 * from every value it is given, an object field from one parameter per field
 * of it, `weights[overdue]=3` (OpenAPI's deepObject style, which openapi-fetch
 * sends; SMD-4193), and any other field from one value — given twice, it is
 * refused. The schema then holds the result as it holds a body.
 */
export function inputFromQuery(name: ToolName, params: URLSearchParams): { input: Record<string, unknown> } | { problem: string; path?: string } {
  return inputFromQueryShape(SPECS[name].inputSchema, params);
}

/** inputFromQuery over an input's shape: a core tool's, or a plugin operation's (SMD-2310). */
function inputFromQueryShape(shape: Record<string, z.ZodType>, params: URLSearchParams): { input: Record<string, unknown> } | { problem: string; path?: string } {
  const types = queryTypes(shape);
  // No prototype: a `__proto__` key is a key like any other, which the strict
  // schema then refuses, rather than an assignment that drops it unseen.
  const input: Record<string, unknown> = Object.create(null);
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    // An object field's own field (SMD-4193): `field[name]`, read by the type its schema gives that name; a name it
    // does not know stays text, for the strict schema to refuse by name.
    const deep = /^([A-Za-z_][A-Za-z0-9_]*)\[([^[\]]*)\]$/.exec(key);
    if (deep && types.get(deep[1])?.type === "object") {
      if (values.length > 1) return { problem: `${labelPart(key)} is given more than once` };
      const obj = (input[deep[1]] ??= Object.create(null)) as Record<string, unknown>;
      obj[deep[2]] = queryValue(types.get(deep[1])!.props.get(deep[2]), values[0]);
      continue;
    }
    // A field of another type given an object's form (a client's object, sent as deepObject): refused naming the field.
    if (deep && types.has(deep[1])) return { problem: `${labelPart(deep[1])} is not an object: give it as one value, ${labelPart(deep[1])}=value`, path: deep[1] };
    const type = types.get(key)?.type;
    if (type === "array") { input[key] = values; continue; }
    if (type === "object") return { problem: `${labelPart(key)} is an object: give each of its fields as its own parameter, ${labelPart(key)}[name]=value`, path: key };
    if (values.length > 1) return { problem: `${labelPart(key)} is given more than once` };
    input[key] = queryValue(type, values[0]);
  }
  return { input };
}

/** The issues of a refused input, each its field's path and zod's message — never the value it was given. */
const issuesOf = (error: z.ZodError) => error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));

/**
 * The methods each path answers, for a 405's `Allow`: a request whose path is
 * a route's and whose method is not (a PUT, a GET on a POST route) is told
 * which it may send, not that nothing is there.
 */
const ROUTE_METHODS: [RegExp, Method | "GET"][] = [
  ...Object.values(ROUTES).map((r) => [new RegExp(`^${r.path.replace(/\{[a-z_]+\}/g, "[^/]+")}$`), r.method] as [RegExp, Method]),
  [/^\/v1\/whoami$/, "GET"], [/^\/v1\/callers\/standing$/, "POST"], [/^\/v1\/run-input$/, "POST"], [/^\/v1\/run-end$/, "POST"], [/^\/v1\/plugins$/, "GET"], [/^\/v1\/jobs\/[^/]+\/stream$/, "GET"], [/^\/health$/, "GET"], [/^\/openapi\.json$/, "GET"],
];
const allowedOn = (path: string, plugins: readonly [RegExp, Method][]): string[] => {
  const methods = new Set<string>([...ROUTE_METHODS, ...plugins].filter(([re]) => re.test(path)).map(([, m]) => m));
  if (methods.has("GET")) methods.add("HEAD");
  return [...methods].sort();
};

/**
 * `template`: a plugin operation's route, for the request line — its Hono route is the one catch-all parameter.
 * `carrier`: the forwarder slot's forward-scope key, or null for none — checked once, by the first middleware (carrierOf).
 * `Bindings`: the listener the request came in on (RestDoor), as its server hands it; none for the main listener.
 */
type RestEnv = { Variables: { template?: string; carrier?: Principal | null; run?: RunCall }; Bindings: RestDoor | undefined };

/**
 * The listener a request came in on (SMD-5670): `run`, the REST core's run listener on the `runs` network (api.ts,
 * run-listener.ts), whose server hands it as the fetch's second argument; anything else is the main listener.
 */
export type RestDoor = { door?: "run" };

/** Whether a request is a run call: the fetch of a run's input, or a call carrying a run's id (docs/brain-coordinator.md, "Identity"). */
export const isRunCall = (req: Request, path: string) => path === RUN_INPUT_PATH || req.headers.has(RUN_HEADER);

/**
 * A call made with a run's pair (SMD-5501), as caller() resolved it: the run's id and the execution the pair carries,
 * the `run` key's digest, and the run's bound for this call. The route makes the call with the run's row held
 * (core.runs.held) and the run read again under that hold.
 */
type RunCall = { runId: string; execution: number; keyHash: string; bound: Bound; plugin: string };

export function createRestApp(deps: RestDeps): Hono<RestEnv> {
  const app = new Hono<RestEnv>();
  const write = (r: RequestRecord) => (deps.log ? deps.log(requestLine(r)) : logRequest(r));
  const faultLog = deps.faultLog ?? ((line: string) => console.error(line));
  /** Whether the standing route's read of the orders last failed: its line is written as that begins and as it ends, not at every pass of every MCP server. */
  let ordersUnread = false;
  /**
   * `ordersBegun` counts the reads of the orders begun; `ordersHeard` is the latest begun of those whose end set
   * `ordersUnread`. Several MCP servers ask at once, and a read begun before another may end after it: such a straggler
   * says nothing of now, and neither ends an outage that lasts nor begins one that is over (review pass 4).
   */
  let ordersBegun = 0;
  let ordersHeard = 0;

  // The enabled plugins' operations (SMD-2310), read at the first request that
  // needs them — the environment is seeded by then — and the document with
  // them; their tool names join the core's in the request line.
  type PluginRoute = { op: LoadedOp; method: Method; pattern: RegExp; fields: string[] };
  let pluginRouteList: PluginRoute[] | null = null;
  const pluginRoutes = (): PluginRoute[] =>
    (pluginRouteList ??= (deps.plugins?.() ?? []).flatMap((pl) => pl.operations).map((op) => (knowTools([op.tool]), {
      op,
      method: op.method,
      // A manifest's path is lower-case words, hyphens and {field} (plugins.ts), so nothing in it needs escaping.
      pattern: new RegExp(`^${op.path.replace(/\{[a-z_]+\}/g, "([^/]+)")}$`),
      fields: pathFields(op.path),
    })));
  let doc: Record<string, unknown> | null = null;

  // Every model call made while a request is served is live, unless run asBackground — a detached job, a hook's deferred
  // work (SMD-3379 PR 2a): the context model-call.ts reads, background outside it.
  app.use("*", (_c, next) => asLive(() => next()));

  // One JSON line per request (SMD-1849, telemetry.ts): the method, the
  // route's template — never the path it was given (an id), the query string,
  // a key or a body — the operation it runs, the key's name once it has
  // authenticated, the status, how it ended (its status's outcome, or
  // `abandoned` for a client gone before the answer — a body read the client
  // cut off is a throw, and onError's 500, which no one receives and is no
  // fault of the server's), an error answer's code and the time — to the
  // answer, or for the job stream, which ends its own record, to the
  // stream's end. The record (telemetry.ts's RequestTrace) is made here,
  // first, so every answer below is counted, and the handlers fill in what
  // they learn (notFound makes one for a path this middleware never sees) —
  // but the liveness probe, a GET or HEAD of /health that presents no key,
  // gets none: the container's healthcheck asks every 30 s, and half the log
  // was its 200 (SMD-2284 PR 3 review pass 1). Decided as it arrives, so
  // nothing (PR 2b's span included) starts for it; the route answers it 200
  // every time, and an environment that will not seed is a 500 the
  // healthcheck itself reports. A keyed /health is a request like any other
  // (SMD-2287).
  app.use("*", async (c, next) => {
    if ((c.req.method === "GET" || c.req.method === "HEAD") && c.req.path === "/health" && headerKeys(c.req.raw).length === 0) {
      deps.init();
      return next();
    }
    // The record first, so an environment that will not seed (init throws,
    // onError's 500) is still a line; a throw that is not an Error, which
    // Hono passes up rather than to onError, ends it as one. A request whose
    // forwarder slot holds a forward-scope key continues its traceparent: the
    // MCP server's tool call, of which this is the operation (SMD-2287 PR 4c).
    const carrier = carrierOf(c.req.raw);
    if (carrier !== undefined) c.set("carrier", carrier);
    const trace = beginRequest("api", c.req.raw, write, { trustParent: carrier != null });
    try {
      deps.init();
      // Under the request's span, so the operation's span is its child (PR 2b).
      await trace.run(next);
    } catch (err) {
      // An Error goes on to onError, whose 500 says FAILED; a non-Error escapes, with no body. Either's kind is on the span.
      trace.fault(err);
      trace.end({ status: 500, outcome: "error", code: err instanceof Error ? "FAILED" : undefined });
      throw err;
    }
    if (trace.deferred || trace.ended) return;
    // A plugin operation's or a hook's route is the template its handler set ("-" for none it takes), not the catch-all route's.
    const template = c.get("template");
    trace.route ??= template !== undefined ? (template === "-" ? undefined : template) : c.req.routePath === "*" || c.req.routePath === "/*" ? undefined : c.req.routePath;
    // An error answer's code is the one set as it was answered (answerError, or the hook route from its handler's checked JSON), never read back from the answer (PR 2c).
    const at = performance.now();
    const gone = trace.clientGone;
    const code = gone ? undefined : trace.code;
    const outcome = gone ? "abandoned" : trace.outcome ?? outcomeOf(c.res.status, code);
    trace.end({ status: c.res.status, outcome, code }, at);
  });

  // Run calls are n8n's alone (SMD-5670; docs/brain-coordinator.md, "Inside the
  // stack means n8n alone"): the run listener, on the `runs` network that the
  // REST core and n8n alone join, serves them and nothing else but its keyless
  // liveness (a GET or HEAD of /health), and the main listener, which every
  // other container reaches, refuses them before any caller's key is checked.
  // A key of the `run` scope sent alone is refused there too, by the caller
  // check as no caller (401, as a wrong key, so a leaked one is told nothing);
  // SMD-5501 admits it through this run door alone (review pass 1). It runs
  // after the request's line begins, so a refusal has one (a keyless /health
  // aside, which that middleware lets pass unrecorded). The run calls passed
  // here are SMD-5501's: the fetch's route (RUN_INPUT_PATH) and caller()'s
  // runCaller.
  app.use("*", async (c, next) => {
    const onRun = c.env?.door === "run";
    const runCall = isRunCall(c.req.raw, c.req.path);
    const liveness = c.req.path === "/health" && (c.req.method === "GET" || c.req.method === "HEAD") && headerKeys(c.req.raw).length === 0;
    // What the run listener serves is narrower than what the main one refuses (SMD-5501 review pass 2): a run's id
    // reaches a route that reads a caller, under /v1/, and no other. A route that reads none (a keyed /health,
    // /openapi.json, a webhook, the standing route) would ignore the id and serve its own answer there.
    // The coordinator's report of a run's end reads none either, and is the main listener's (SMD-5501 PR 2's review pass 1): SERVICE_PATHS.
    const served = c.req.path === RUN_INPUT_PATH || (runCall && c.req.path.startsWith("/v1/") && !SERVICE_PATHS.has(c.req.path));
    if (onRun && !served && !liveness) return refuse(c, 404, { code: "RUN_CALLS_ONLY" });
    if (!onRun && runCall) return refuse(c, 403, { code: "RUN_LISTENER_ONLY" });
    return next();
  });

  // Liveness, for the container's healthcheck: no key, no store, no answer
  // about the brain. Internal only — the public /health is the MCP server's,
  // which reads its keyed record here (SMD-2287): a key that may read
  // brain_info, which the registry clears within HEALTH_DEADLINE_MS, is
  // answered the brain's record on the health surface (brain-info.ts's
  // statements capped to fit the deadline). Any other key — a wrong one, one
  // whose scope lacks the tool, a revoked one, one the registry is busy on or
  // does not answer for in time — is answered liveness as no key is: this
  // route shows nothing, and refuses no one. The rules were server-portable
  // index.ts's /health's (retired in SMD-2287 PR 6b). The forwarder slot is not read here (the middleware
  // reads it for the span's parent alone): the record is the caller's key's to
  // see, whoever carried it.
  app.get("/health", async (c) => {
    const keys = headerKeys(c.req.raw);
    if (keys.length === 0) return c.json({ status: "ok" });
    const trace = traceOf(c.req.raw);
    if (trace) {
      trace.route = "/health";
      trace.tool = "brain_info";
    }
    /** Shown liveness, nothing about the brain; the line says it refused, with the registry's word where it gave one. */
    const shown = (word?: "REVOKED" | "BUSY") => {
      if (trace) {
        trace.outcome = "refused";
        trace.refusedAtKey = true;
        if (word) trace.code = word;
      }
      return c.json({ status: "ok" });
    };
    let principal: Principal | null = null;
    for (const key of keys) {
      principal = authenticate(key, deps.keys(), { admit: CLIENT_SCOPES });
      if (principal) break;
    }
    if (!principal || !mayCall(principal, "brain_info")) return shown();
    if (trace) trace.agent = principal.name;
    // A HEAD has no body to carry the record: liveness, and no read for nothing.
    if (c.req.method === "HEAD") return c.body(null, 200, { "content-type": "application/json" });
    // The read and the registry's word start together, under one deadline, as
    // index.ts's /health started them: a registry that has not answered by then
    // could still say revoked, so the key is shown nothing.
    const info = deps.core.brainInfo("health");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const identity = await Promise.race([
      deps.resolve(principal).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), HEALTH_DEADLINE_MS); }),
    ]);
    clearTimeout(timer);
    if (!identity || identity.status !== "ok") return shown(identity?.status === "revoked" ? "REVOKED" : identity?.status === "busy" ? "BUSY" : undefined);
    return c.json(await info);
  });
  // The document names where its paths are, as the caller reached it: `/api`
  // through the proxy's opt-in route, the root on the mesh — so a client
  // generated from it calls this server, not the origin's root, which is the
  // MCP server's (review pass 1).
  app.get("/openapi.json", (c) => c.json({ ...(doc ??= openApiDocument(pluginRoutes().map((r) => r.op))), servers: [{ url: linkBase(c) || "/" }] }));

  /**
   * An error answer: its JSON, and its code on the request's record for the
   * line — set here, as it is answered, so the middleware never clones and
   * reads an answer back (PR 2c). A refused HEAD's line has its GET's code.
   */
  const answerError = (c: Context, body: object, status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 422 | 500 | 501 | 503, headers: Record<string, string> = {}) => {
    const trace = traceOf(c.req.raw);
    const code = (body as { code?: unknown }).code;
    if (trace && typeof code === "string") trace.code = code;
    return c.json(body, status, headers);
  };
  const refuse = (c: Context, status: 400 | 401 | 403 | 404 | 405 | 503, body: { code: TransportCode } & Record<string, unknown>, headers: Record<string, string> = {}) => {
    // The route's own refusal of the caller's key — none, a wrong one, revoked, busy, or one whose scope lacks the
    // route — is the key's, not the tool's: its point labels no tool (telemetry.ts labelsOf; PR 2c review pass 4).
    // Only the transport refuses here; an operation's or a plugin's refusal answers through answerError.
    if (KEY_REFUSALS.has(body.code)) {
      const trace = traceOf(c.req.raw);
      if (trace) trace.refusedAtKey = true;
    }
    return answerError(c, body, status, headers);
  };
  /**
   * A HEAD answers what the GET would say before it looks anything up — the
   * caller's standing and, on an operation, its input as the schema holds it
   * — with the GET's content type and no body, and never runs the operation:
   * a fetch would write an action-log row for a probe, a stream would
   * subscribe for no one. So a HEAD for a thought or a job that is not there
   * is still a 200, and so is one whose `since` or `after` the operation itself
   * would refuse (REFUSED_SINCE, REFUSED_CURSOR). Bun adds `content-length: 0`.
   */
  const headOnly = (c: Context, type = "application/json") => c.req.method === "HEAD" ? c.body(null, 200, { "content-type": type }) : null;

  /**
   * A service route's JSON body (the standing route's, the fetch of a run's input, a run's reported end): read until `limit` and no further,
   * then held to `schema`. Its value, or the answer that refuses it: 413 past the limit, 400 REFUSED_INPUT for a body
   * that is not JSON or does not fit, naming each issue's path and never the value.
   */
  async function jsonBody<T>(c: Context, limit: number, schema: z.ZodType<T>): Promise<{ value: T } | Response> {
    const raw = await boundedBody(c.req.raw, limit);
    if (raw === null) return answerError(c, { code: "REFUSED_INPUT", retryable: false }, 413);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: "", message: "the body is not JSON" }] });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) return refuse(c, 400, { code: "REFUSED_INPUT", issues: issuesOf(parsed.error) });
    return { value: parsed.data };
  }

  /**
   * The forward-scope key the forwarder slot holds — null for none, or a slot
   * that holds no such key — checked by its digest once, before the request's
   * span starts, so the span continues the forwarder's trace (SMD-2287 PR 4c),
   * and `caller` reads it from there. Only a key's holder passes: any other
   * caller's traceparent is linked, not continued. The registry's word on the
   * key is not asked here (a revoked forwarder is refused below all the same).
   * Undefined where the keys cannot be read: no trust, and `caller` reads them
   * itself, its throw onError's. Before the middleware's own init, so it seeds
   * the environment itself (review pass 2: an in-process REST core's first
   * forwarded request was linked); init's throw is the middleware's 500.
   */
  function carrierOf(req: Request): Principal | null | undefined {
    const forwarded = req.headers.get(FORWARDER_HEADER);
    if (!forwarded) return null;
    try {
      deps.init();
      return authenticate(forwarded, deps.keys(), { admit: ["forward"] });
    } catch {
      return undefined;
    }
  }

  /**
   * The caller, or the answer that refuses it: a key that authenticates (a
   * caller's scope — a forwarder key alone is unknown here) or, configured, the
   * authorization server's token (SMD-2286), then the registry's word on it — revoked is refused for good, busy
   * for now — with its stable agent id set for the audit row. A request that
   * carries the forwarder slot is refused unless the slot holds a forward-scope
   * key the registry stands by (the refusal says `credential: "forwarder"`), and
   * otherwise names its carrier as `act`; the client's key still decides what
   * the request may do.
   *
   * A run's id in `x-brain-run` makes the request a run's (SMD-5501), which
   * only the run listener lets through (SMD-5670's door, above): `run` routes
   * (a core operation's) resolve the pair to the run's caller (runCaller);
   * every other route that reads a caller (whoami, the plugins' list and
   * operations, a job's stream) refuses it, CALL_NOT_DECLARED, reading nothing,
   * since no declaration lists one. Routes that read no caller (/health,
   * /openapi.json, a webhook, the standing route) read no run's id either, and
   * answer as they do anywhere (review pass 2). A `run` key with no run's id
   * is no caller here, as a wrong key is (401): it is read beside a run's id
   * and at the fetch alone.
   */
  async function caller(c: Context, opts: { run?: boolean } = {}): Promise<Principal | Response> {
    const keys = deps.keys();
    const runHeader = c.req.raw.headers.get(RUN_HEADER);
    if (runHeader !== null) {
      if (!opts.run) return refuse(c, 403, { code: "CALL_NOT_DECLARED" });
      return await runCaller(c, runKeyOf(c.req.raw, keys), runHeader);
    }
    let principal: Principal | null = null;
    for (const key of headerKeys(c.req.raw)) {
      principal = authenticate(key, keys, { admit: CLIENT_SCOPES });
      if (principal) break;
    }
    // No key matched: a bearer of a JWT's shape is the authorization server's
    // token, checked where the stack is configured (oauth-token.ts). A token
    // that is not one this server accepts is refused as a token
    // (`credential: "token"`, RFC 6750's invalid_token, or insufficient_scope
    // for a valid one whose scopes name no key scope); with no keys to check
    // it against, it is answered as the MCP server answers a token while the
    // authorization server is down: 503, retry in 30 s. Unconfigured, it is an
    // unknown key, as before.
    const bearer = bearerOf(c.req.raw);
    const check = !principal && bearer !== undefined && JWT_SHAPE.test(bearer) ? deps.tokens?.() ?? null : null;
    const byToken = check !== null;
    if (check) {
      const checked = await check(bearer!);
      if (checked.status === "unavailable") return refuse(c, 503, { code: "BUSY", retryable: true, credential: "token" }, { "Retry-After": String(UNREACHABLE_RETRY_AFTER_SECONDS) });
      if (checked.status === "invalid") return refuse(c, 401, { code: "UNAUTHORIZED", credential: "token" }, { "WWW-Authenticate": 'Bearer error="invalid_token"' });
      // A valid token whose scopes name no key scope (none of the brain's, or read with capture and no write) reaches no operation: RFC 6750's insufficient_scope.
      if (checked.status === "scope") return refuse(c, 403, { code: "FORBIDDEN", credential: "token" }, { "WWW-Authenticate": 'Bearer error="insufficient_scope"' });
      principal = checked.principal;
    }
    if (!principal) return refuse(c, 401, { code: "UNAUTHORIZED" }, { "WWW-Authenticate": "Bearer" });
    const trace = traceOf(c.req.raw);
    if (trace) trace.agent = principal.name;
    // Present at all, even empty, the forwarder slot must hold a forwarder's
    // key: a slot the caller filled is never ignored (an empty one is no
    // carrier named). Its digest is checked before either key reaches the
    // registry, so a request refused for a forwarder that is no forward key
    // registers no one; one refused as a revoked or busy forwarder has resolved
    // the caller first (a valid key; it is granted nothing).
    const forwarded = c.req.raw.headers.get(FORWARDER_HEADER);
    const checked = c.get("carrier");
    const carrier = forwarded === null ? null : checked !== undefined ? checked : authenticate(forwarded, keys, { admit: ["forward"] });
    if (forwarded !== null && !carrier) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    const identity = await deps.resolve(principal);
    // Named to a forwarder, whose own line names the key as index.ts's did (SMD-2287 PR 4b): the caller presented it,
    // and the forwarder's key matched its digest above. Its own revocation is read after the caller's (PR 3a's lock
    // order), so a revoked forwarder holding a revoked caller's key is told that key's name — its label, no more.
    const named = carrier ? { name: principal.name } : {};
    // A token's principal revoked in the registry says so as a token's refusal: no sign-in clears it, since its digest is fixed (oauth-token.ts).
    if (identity.status === "revoked") return refuse(c, 401, { code: "REVOKED", ...named, ...(byToken ? { credential: "token" } : {}) }, { "WWW-Authenticate": "Bearer" });
    if (identity.status === "busy") return refuse(c, 503, { code: "BUSY", retryable: true, ...named }, RETRY_AFTER);
    principal.agentId = identity.agentId;
    principal.agentUnresolved = identity.unresolved;
    if (carrier) {
      // After the caller's, not beside it: a lookup started for the carrier
      // while the registry is locked holds one more connection waiting on the
      // lock, and the forwarder's answer is the agent cache's for its TTL in
      // any case (SMD-2287 PR 3a review pass 2, not taken).
      const carried = await deps.resolve(carrier);
      // The caller, resolved, named beside the forwarder's busy registry, for the forwarder's line (SMD-2287 PR 4b review
      // pass 5); a revoked forwarder is the server's misconfiguration, whose line names no caller.
      if (carried.status === "revoked") return refuse(c, 401, { code: "REVOKED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
      if (carried.status === "busy") return refuse(c, 503, { code: "BUSY", retryable: true, credential: "forwarder", name: principal.name }, RETRY_AFTER);
      // An exchanged token names its own carrier, signed (`act`, oauth-token.ts): that stands, and the slot's key, still
      // checked above, only says the forwarder's traceparent may be continued.
      principal.act ??= { name: carrier.name, ...(carried.agentId ? { agentId: carried.agentId } : {}) };
    }
    return principal;
  }

  /** The first `coordinate` key among the request's keys (auth.ts headerKeys), or null: the coordinator's own, no caller's. */
  function coordinateKeyOf(req: Request, keys: AuthConfig): Principal | null {
    for (const key of headerKeys(req)) {
      const p = authenticate(key, keys, { admit: ["coordinate"] });
      if (p) return p;
    }
    return null;
  }

  /** The first `run` key among the request's keys (auth.ts headerKeys), or null. */
  function runKeyOf(req: Request, keys: AuthConfig): Principal | null {
    for (const key of headerKeys(req)) {
      const p = authenticate(key, keys, { admit: ["run"] });
      if (p) return p;
    }
    return null;
  }

  /**
   * A run's pair resolved to the run's caller (SMD-5501; docs/brain-coordinator.md, "Identity"), or the answer that
   * refuses it, each with its own code: the run id alone (RUN_ID_ALONE; the `run` key alone is no run call, which the
   * run listener refuses, RUN_CALLS_ONLY, and the main listener reads as no caller), an id that names no open run
   * (NO_SUCH_RUN, a value of another shape among them), and core/runs.ts's runRefusalOf's others, read fresh from the
   * store; then a declaration its plugin no longer has (RUN_DECLARATION_GONE). The `run`
   * key itself is the registry's to stand by, as any key is. A forwarder's slot is refused beside it: a run's call is
   * made inside the stack by n8n, never forwarded. The route reads the run again with its row held, so this read
   * decides only who the caller is and what its bound is.
   */
  async function runCaller(c: Context, runKey: Principal | null, header: string): Promise<Principal | Response> {
    if (!runKey) return refuse(c, 401, { code: "RUN_ID_ALONE", credential: "run" }, { "WWW-Authenticate": "Bearer" });
    if (c.req.raw.headers.get(FORWARDER_HEADER) !== null) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    const trace = traceOf(c.req.raw);
    // The key's own standing first, so a revoked `run` key is told so whatever it sends beside it (review pass 1).
    const keyRefused = await runKeyStanding(c, runKey);
    if (keyRefused) return keyRefused;
    const parsed = parseRunHeader(header);
    if (!parsed) return refuse(c, 401, { code: "NO_SUCH_RUN" });
    let standing;
    try {
      standing = await deps.core.runs.standing(parsed.runId, runKey.keyHash);
    } catch (err) {
      trace?.fault(err);
      return refuse(c, 503, { code: "STORE_UNAVAILABLE", retryable: true }, RETRY_AFTER);
    }
    const why = runRefusalOf(standing, parsed.execution) ?? (callerStands(standing!) ? null : "RUN_CALLER_REVOKED");
    if (why) return refuse(c, RUN_REFUSAL_STATUS[why], { code: why });
    // The run's bound now: the scope its row records, held to its declaration as the plugin declares it now, and the
    // calls listed there. A declaration gone, or widened past what the run was opened with, ends the run's calls.
    const declared = runDeclaration(deps.plugins?.() ?? [], standing!);
    const bound = declared ? runBound(standing!, declared) : null;
    if (!bound) return refuse(c, 403, { code: "RUN_DECLARATION_GONE" });
    const principal = runPrincipal(standing!, bound, runKey, parsed.runId);
    if (trace) trace.agent = principal.name;
    c.set("run", { runId: parsed.runId, execution: parsed.execution, keyHash: runKey.keyHash, bound, plugin: standing!.plugin });
    return principal;
  }

  /** The registry's word on a `run` key itself, as on any key: null where it stands, else the answer that refuses it. */
  async function runKeyStanding(c: Context, runKey: Principal): Promise<Response | null> {
    const identity = await deps.resolve(runKey);
    if (identity.status === "revoked") return refuse(c, 401, { code: "REVOKED", credential: "run" }, { "WWW-Authenticate": "Bearer" });
    if (identity.status === "busy") return refuse(c, 503, { code: "BUSY", retryable: true, credential: "run" }, RETRY_AFTER);
    runKey.agentId = identity.agentId;
    return null;
  }

  /**
   * Whether a run's caller is still a caller the key list stands by (SMD-5501, "each use checks … its caller is still
   * valid"; review pass 1): a keyed caller's key still listed, at a scope that still covers the run's bound. A key
   * taken out of the list, rotated, or narrowed below the run's bound ends its runs at their next call and fetch, as a
   * revocation in the registry does (read beside it, fresh, by the store). A hook's or a task's service principal holds
   * no key, and a token caller (`oauth:…`) is the registry's and the authorization server's to end: its revocation in
   * the registry ends its runs; a token that lapses does not, until the run's deadline.
   */
  function callerStands(caller: { callerName: string; callerKeyHash: string | null; bound: ClientScope }): boolean {
    if (caller.callerKeyHash === null || caller.callerName.startsWith("oauth:")) return true;
    const listed = listedScopeOf(deps.keys(), caller.callerKeyHash);
    return listed !== null && unlocks({ scope: listed }, caller.bound);
  }

  // The enabled plugins (SMD-2310), for the operator GUI's nav (SMD-2280):
  // each plugin's name, title and description, its pages (a path under the
  // plugin's and a label), and the operations of it this key may call. Any
  // caller's key; a disabled plugin is not listed, nor one the key can call nothing of. Before the operations'
  // route below, which takes every other path under /v1/plugins.
  app.get("/v1/plugins", async (c) => {
    const named = traceOf(c.req.raw);
    if (named) named.route = c.req.routePath;
    const p = await caller(c);
    if (p instanceof Response) return p;
    if (c.req.method === "HEAD") return c.body(null, 200, { "content-type": "application/json" });
    // A plugin none of whose operations the key may call is not listed: its pages would be a nav entry to nothing the key can use.
    return c.json({
      plugins: (deps.plugins?.() ?? [])
        .map((pl) => ({ pl, operations: pl.operations.filter((op) => unlocks(p, op.scope)).map((op) => op.tool) }))
        .filter(({ operations }) => operations.length > 0)
        .map(({ pl, operations }) => ({ name: pl.name, title: pl.title, description: pl.description, pages: pl.pages, operations })),
    });
  });

  // Who is calling: the key's name, its scope, its digest (what the agent
  // registry knows the caller by: the key's SHA-256, or of a token caller a
  // digest of its issuer, subject and client, which a new token keeps; no
  // credential, and what the MCP server keeps with a listen stream to ask
  // of its caller's standing, SMD-4493), its stable agent id, the
  // operations it may call, and — forwarded — who carried it (`act`): what the
  // MCP server's tools/list and the GUI's sign-in read once SMD-2287 and
  // SMD-2280 are clients.
  app.get("/v1/whoami", async (c) => {
    const named = traceOf(c.req.raw);
    if (named) named.route = c.req.routePath;
    const p = await caller(c);
    if (p instanceof Response) return p;
    return c.json({ name: p.name, scope: p.scope, digest: p.keyHash, ...(p.agentId ? { agentId: p.agentId } : {}), operations: [...visibleToolNames(p), ...pluginRoutes().filter((r) => unlocks(p, r.op.scope)).map((r) => r.op.tool)].sort(), ...(p.act ? { act: p.act } : {}) });
  });

  // Whether callers still stand (SMD-4493, docs/mcp-listen-streams.md): the
  // MCP server's question of the callers whose listen streams it holds, each
  // by its name and the digest whoami gave. Made by hand, as whoami is, and no
  // operation of the manifest. It is asked under the forwarder's own key, in
  // the forwarder's slot, with no caller's credential beside it: so no
  // caller's scope reaches it, and where the REST core is published the proxy,
  // which deletes that header, leaves it unreachable. No caller asked of is
  // registered, renamed or stamped: of them it reads, and writes nothing. The
  // forwarder itself is looked up as on any request it carries, which registers
  // it at first sight and stamps it when its last use is five minutes old.
  //   revoked  the registry has revoked the digest
  //   unknown  a key caller's digest that the key list no longer holds: its
  //            line gone, or the key rotated. Never said of a token caller
  //            (`oauth:…`), which is in no key list
  //   stands   every other: a renamed caller, one whose scope changed, and one
  //            the registry has no row for among them
  // Every pair is answered, or none: any answer but the 200 answers for no
  // caller, and the asker ends nothing on it. A registry that cannot be read
  // is a 503: the read's (STORE_UNAVAILABLE; a held table ends it at its cap),
  // or the forwarder's own lookup's where that met the fault first, as it does
  // when the forwarder's answer is not cached (BUSY, `credential: "forwarder"`,
  // after its retries, some two seconds). A name is taken on the asker's word:
  // one that begins `oauth:` is answered as a token caller's.
  //   Each pair also carries `order` where an operator has ordered that name's
  // listen streams ended (decision 4, migration 160): the name's latest order,
  // its `id`, when it was made (`at`) and how long ago that was as its row was
  // read (`ageSeconds`), both by the database's clock, so the asker need
  // compare no clock of its own with it. The MCP server ends that name's
  // streams once for each id, those opened before it. The orders are read
  // after the revocations and are never this answer's failure: where they
  // cannot be read (a database before 160, a role without the grant, a held
  // table, a read past its second) every pair is answered with its standing
  // and no order, the answer says so (`ordersRead: false`; true says every
  // order on a name asked of is in the answer), and one line here says so as
  // that begins and one as it ends, by the read begun last where several
  // overlap. So an order made meanwhile waits for a pass that can read it,
  // and a revocation is never failed by an order. It can wait on one: the
  // read's statement is cut at a second and its lock wait sooner, and what is
  // outside those (a connection from the pool, the transaction's own round
  // trips) has no bound here but the asker's.
  app.post("/v1/callers/standing", async (c) => {
    const named = traceOf(c.req.raw);
    if (named) named.route = c.req.routePath;
    // A key or a bearer token in a caller's header, forwarded or not, is refused before it is checked: what the
    // header held is not asked of the key list, the registry or the token check. (A header that carries neither,
    // an Authorization of another scheme among them, is not a caller's.)
    if (headerKeys(c.req.raw).length > 0) return refuse(c, 403, { code: "FORBIDDEN", needs: "forward" });
    const keys = deps.keys();
    const forwarded = c.req.raw.headers.get(FORWARDER_HEADER);
    const checked = c.get("carrier");
    const carrier = forwarded === null ? null : checked !== undefined ? checked : authenticate(forwarded, keys, { admit: ["forward"] });
    if (!carrier) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    // The line names the forwarder, whose request this is.
    if (named) named.agent = carrier.name;
    const carried = await deps.resolve(carrier);
    if (carried.status === "revoked") return refuse(c, 401, { code: "REVOKED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    if (carried.status === "busy") return refuse(c, 503, { code: "BUSY", retryable: true, credential: "forwarder" }, RETRY_AFTER);
    const read = await jsonBody(c, STANDING_BODY_LIMIT, STANDING_INPUT);
    if (read instanceof Response) return read;
    const { callers } = read.value;
    let revoked: Set<string>;
    try {
      if (!deps.revoked) throw new Error("this REST core was given no read of the agent registry");
      const asked = new Set(callers.map((p) => p.digest));
      const read = callers.length > 0 ? await deps.revoked([...asked]) : [];
      // Anything but a list of digests that were asked of is a read that did not answer: never "none revoked".
      if (!Array.isArray(read) || read.some((digest) => typeof digest !== "string" || !asked.has(digest))) throw new Error("the agent registry's read answered something other than digests it was asked of");
      revoked = new Set(read);
    } catch (err) {
      // No answer: the registry could not be read, whatever the cause, and the asker keeps what it holds.
      named?.fault(err);
      return refuse(c, 503, { code: "STORE_UNAVAILABLE", retryable: true }, RETRY_AFTER);
    }
    const listed = callerDigests(keys);
    const orders = new Map<string, { id: string; at: string; ageSeconds: number }>();
    // Whether every order on a name asked of is in this answer: true where the orders were read, and where no name
    // asked of can have one, with nothing read (so true says nothing of whether the orders can be read); false where
    // they could not be; absent where the REST core was given no read of them, or no caller was asked of.
    let ordersRead: boolean | undefined;
    if (deps.orders && callers.length > 0) {
      // Each name once; and none that holds a NUL. Postgres's text cannot hold one, so no order is on such a name,
      // whoever wrote it, and one sent to the read would fail it for every name beside it.
      const names = [...new Set(callers.map((p) => p.name))].filter((name) => !name.includes(String.fromCharCode(0)));
      // No name left to ask of: nothing is read and there is no order to give, which is an answer and not an outage.
      // The line that says the orders are unread is neither begun nor ended by it (review pass 3).
      if (names.length === 0) {
        ordersRead = true;
      } else {
        const begun = ++ordersBegun;
        try {
          for (const o of await deps.orders(names)) {
            // A row that is no order, from a store that is not the SQL store's, is a read that failed.
            if (typeof o?.name !== "string" || typeof o.id !== "string" || typeof o.orderedAt !== "string" || !Number.isFinite(o.ageSeconds) || o.ageSeconds < 0) throw new Error("the orders' read answered a row that is no order");
            orders.set(o.name, { id: o.id, at: o.orderedAt, ageSeconds: o.ageSeconds });
          }
          ordersRead = true;
          if (begun > ordersHeard) {
            ordersHeard = begun;
            if (ordersUnread) faultLog("callers/standing: an operator's orders to end listen streams are read again");
            ordersUnread = false;
          }
        } catch (err) {
          orders.clear();
          ordersRead = false;
          if (begun > ordersHeard) {
            ordersHeard = begun;
            if (!ordersUnread) faultLog(`callers/standing: an operator's orders to end listen streams could not be read (${faultWords(err)}); each caller is answered with its standing and no order, so an order made meanwhile waits (migration 160 applied? the server group's grant on listen_stream_orders held?)`);
            ordersUnread = true;
          }
        }
      }
    }
    return c.json({
      ...(ordersRead === undefined ? {} : { ordersRead }),
      callers: callers.map(({ name, digest }) => {
        const order = orders.get(name);
        return { name, digest, standing: revoked.has(digest) ? "revoked" : name.startsWith("oauth:") || listed.has(digest) ? "stands" : "unknown", ...(order ? { order } : {}) };
      }),
    });
  });

  // The fetch of a run's input (SMD-5501; docs/brain-coordinator.md, row 15): a
  // workflow's first node, with its plugin's `run` key and the handle the
  // trigger was sent, in the body, never in an address or a header. Answered
  // once per handle, with the input and `run`, what every later call of this
  // execution sends in `x-brain-run`: the run's id and the execution the handle
  // began (its count of handles). It is the one call no declaration lists.
  // Refused, and the handle not spent: no `run` key (UNAUTHORIZED, credential
  // "run"), a revoked one (REVOKED), a body that is not the handle alone
  // (REFUSED_INPUT), a handle no open run holds (NO_SUCH_HANDLE: none, a
  // replaced one, or one whose run closed and its input with it), a key whose
  // agent names no plugin or another plugin than the run's (RUN_KEY_NO_PLUGIN,
  // RUN_WRONG_PLUGIN), a run past its deadline (RUN_PAST_DEADLINE), or one
  // whose caller is revoked (RUN_CALLER_REVOKED). A spent handle is
  // HANDLE_SPENT. Inside the stack only (row 16): the /api overlay and the
  // edge leave the route out, and the hooks overlay keeps its prefix (SMD-5497).
  app.post(RUN_INPUT_PATH, async (c) => {
    const named = traceOf(c.req.raw);
    if (named) named.route = c.req.routePath;
    const runKey = runKeyOf(c.req.raw, deps.keys());
    if (!runKey) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "run" }, { "WWW-Authenticate": "Bearer" });
    if (named) named.agent = runKey.name;
    // As at a run's call: no fetch is forwarded (review pass 1).
    if (c.req.raw.headers.get(FORWARDER_HEADER) !== null) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    const keyRefused = await runKeyStanding(c, runKey);
    if (keyRefused) return keyRefused;
    const read = await jsonBody(c, RUN_INPUT_BODY_LIMIT, RUN_INPUT_BODY);
    if (read instanceof Response) return read;
    let got;
    try {
      got = await deps.core.runs.fetchInput(read.value.handle, runKey.keyHash, callerStands);
    } catch (err) {
      named?.fault(err);
      return refuse(c, 503, { code: "STORE_UNAVAILABLE", retryable: true }, RETRY_AFTER);
    }
    switch (got.status) {
      case "ok": return c.json({ run: runHeaderValue(got.runId, got.execution), input: got.input });
      case "no_handle": return refuse(c, 404, { code: "NO_SUCH_HANDLE" });
      case "spent": return answerError(c, { code: "HANDLE_SPENT", retryable: false }, 409);
      case "key_no_plugin": return refuse(c, 403, { code: "RUN_KEY_NO_PLUGIN" });
      case "wrong_plugin": return refuse(c, 403, { code: "RUN_WRONG_PLUGIN" });
      case "past_deadline": return refuse(c, 401, { code: "RUN_PAST_DEADLINE" });
      case "caller_revoked": return refuse(c, 401, { code: "RUN_CALLER_REVOKED" });
    }
  });

  // The coordinator's report of a run's end (SMD-5501 PR 2): with its
  // `coordinate` key, the run named by its id's sha256, and the failing node's
  // name where n8n's answer gave one. The REST core stays the one closer
  // (core/runs.ts recordRunEnd): the report records when the end was reported
  // and, on a run closed failed or outcome_unknown, the node's name, once; a
  // run it finds open past its deadline it closes as the sweep would, the end
  // in the close. Answered with the run's state after it, whether this report
  // closed the run (`closed`) and whether the node's name was kept
  // (`nodeRecorded`: an open run's row holds none, and a closed one's keeps
  // its first). Refused: no `coordinate` key (UNAUTHORIZED, credential
  // "coordinate"; a caller's key is none), a revoked one (REVOKED), a
  // forwarder slot beside it, a body that is not the digest and at most a node's name
  // (REFUSED_INPUT), a digest that names no run (RUN_NOT_FOUND), and a run
  // whose calls in flight outlast the wait (RUN_HELD, 503, retryable: nothing
  // was recorded). Inside the stack only: reached through /api it is no
  // route, as a webhook is not (X-Forwarded-Prefix, which the proxy sets and
  // a client cannot unset), and the run listener serves run calls alone: it
  // refuses this route with or without a run's id beside it (RUN_CALLS_ONLY),
  // and the main listener refuses it with one (RUN_LISTENER_ONLY).
  app.post(RUN_END_PATH, async (c) => {
    const named = traceOf(c.req.raw);
    if (named) named.route = c.req.routePath;
    if (c.req.header("x-forwarded-prefix") !== undefined) return refuse(c, 404, { code: "NO_ROUTE" });
    const key = coordinateKeyOf(c.req.raw, deps.keys());
    if (!key) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "coordinate" }, { "WWW-Authenticate": "Bearer" });
    if (named) named.agent = key.name;
    // As a run's call: the coordinator's report is made inside the stack, never forwarded.
    if (c.req.raw.headers.get(FORWARDER_HEADER) !== null) return refuse(c, 401, { code: "UNAUTHORIZED", credential: "forwarder" }, { "WWW-Authenticate": "Bearer" });
    const identity = await deps.resolve(key);
    if (identity.status === "revoked") return refuse(c, 401, { code: "REVOKED", credential: "coordinate" }, { "WWW-Authenticate": "Bearer" });
    if (identity.status === "busy") return refuse(c, 503, { code: "BUSY", retryable: true, credential: "coordinate" }, RETRY_AFTER);
    const read = await jsonBody(c, RUN_END_BODY_LIMIT, RUN_END_BODY);
    if (read instanceof Response) return read;
    let got;
    try {
      got = await deps.core.runs.recordEnd(read.value.run, { node: read.value.node });
    } catch (err) {
      named?.fault(err);
      return refuse(c, 503, { code: "STORE_UNAVAILABLE", retryable: true }, RETRY_AFTER);
    }
    switch (got.status) {
      case "recorded": return c.json({ state: got.state, closed: got.closed, nodeRecorded: got.nodeKept });
      case "no_run": return refuse(c, 404, { code: "RUN_NOT_FOUND" });
      case "held": return refuse(c, 503, { code: "RUN_HELD", retryable: true }, RETRY_AFTER);
    }
  });

  // A job's event stream (SMD-2273): its progress and its end as SSE, kept
  // alive while it runs. Its owner alone reads it, as the poll (job_status).
  app.get("/v1/jobs/:job_id/stream", async (c) => {
    // Named as it starts, so a refusal or a stop's cut before the stream opens says which route and operation.
    const named = traceOf(c.req.raw);
    if (named) {
      named.route = c.req.routePath;
      named.tool = "job_status";
    }
    const p = await caller(c);
    if (p instanceof Response) return p;
    if (!mayCall(p, "job_status")) return refuse(c, 403, { code: "FORBIDDEN", needs: scopeOf("job_status") });
    // A HEAD would subscribe and keep a stream alive that no one reads.
    const head = headOnly(c, "text/event-stream");
    if (head) return head;
    const id = c.req.param("job_id");
    const stream = await subscribeJob(p, id);
    if (!stream) {
      const r: Refusal = { code: "NOT_FOUND", retryable: false, id };
      return answerError(c, { ...refusalValue(r), ...wholeFor(p, r) }, 404);
    }
    const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    // Its line is written where the stream ends — the job's end, the client
    // gone, the keepalive's ceiling — not as it opens (telemetry.ts
    // endsWithStream); the middleware leaves the record to it.
    const ends = named ? endsWithStream(named, c.req.raw.signal) : {};
    return withSseKeepalive(response, { signal: c.req.raw.signal, label: `api jobs/${labelPart(id)}/stream`, ...ends });
  });

  /**
   * An operation's input, held to its schema, or the answer that refuses it:
   * the path's fields, then the query string or the body — and only the one
   * the route reads: input sent the other way is refused, not dropped (a
   * DELETE's body `detach_citations` would otherwise be ignored).
   */
  async function inputFor(c: Context, method: Method, shape: Record<string, z.ZodType>, path: Record<string, string>): Promise<{ input: unknown } | Response> {
    let rest: Record<string, unknown>;
    const query = queryOf(c.req.url);
    if (readsQuery(method)) {
      // Bun hands a GET's handler no body, whatever was sent: the headers
      // that announced one are what is left of it (review pass 2).
      // Any length but zero counts: Bun joins a repeated Content-Length
      // into "11, 11", which is no number (review pass 3).
      const length = c.req.header("content-length");
      const announced = c.req.method !== "DELETE" && ((length !== undefined && !/^\s*0+\s*$/.test(length)) || c.req.header("transfer-encoding") !== undefined);
      if (announced || (await c.req.text()).trim() !== "") return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: "", message: `${method} reads its input from the query string, not a body` }] });
      const read = inputFromQueryShape(shape, query);
      if ("problem" in read) return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: read.path ?? "", message: read.problem }] });
      rest = read.input;
    } else {
      if (query.size > 0) return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: "", message: `${method} reads its input from a JSON body, not the query string` }] });
      const text = await c.req.text();
      let body: unknown = {};
      try {
        body = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: "", message: "the body is not JSON" }] });
      }
      if (!isRecord(body)) return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: "", message: "the body is not a JSON object" }] });
      rest = body;
    }
    for (const f of Object.keys(path)) {
      if (f in rest) return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: f, message: `${f} comes from the path` }] });
    }
    // Awaited, so a plugin's async refinement runs as the MCP SDK's validation runs it (SMD-2287 PR 4a review pass 3).
    const parsed = await z.object(shape).strict().safeParseAsync({ ...rest, ...path });
    if (!parsed.success) return refuse(c, 400, { code: "REFUSED_INPUT", issues: issuesOf(parsed.error) });
    return { input: parsed.data };
  }

  for (const name of Object.keys(ROUTES) as ToolName[]) {
    const route = ROUTES[name];
    const fields = pathFields(route.path);
    app.on(route.method, honoPath(route.path), async (c) => {
      const trace = traceOf(c.req.raw);
      if (trace) {
        trace.tool = name;
        trace.route = c.req.routePath;
      }
      const p = await caller(c, { run: true });
      if (p instanceof Response) return p;
      // A run's call (SMD-5501): one its declaration lists, within its bound's scope (core/bound.ts, the bound a
      // handler's ctx.call is held to), so swapping a handler for a workflow changes nothing a caller can do.
      const run = c.get("run");
      if (run) {
        const allowed = boundAllows(run.bound, name);
        if (allowed === "undeclared") return refuse(c, 403, { code: "CALL_NOT_DECLARED", call: name });
        if (allowed === "scope") return refuse(c, 403, { code: "FORBIDDEN", needs: scopeOf(name) });
      }
      if (!mayCall(p, name)) return refuse(c, 403, { code: "FORBIDDEN", needs: scopeOf(name) });
      const read = await inputFor(c, route.method, SPECS[name].inputSchema, Object.fromEntries(fields.map((f) => [f, c.req.param(f)!])));
      if (read instanceof Response) return read;
      const head = headOnly(c);
      if (head) return head;

      let outcome;
      // A run's call carries its plugin, as a handler's ctx.call does (core/plugins.ts), so a workflow is refused
      // and allowed what its handler would be: a source or a label its plugin owns among them (review pass 1).
      const call = () => traced(name, route.fault ?? "FAILED", () => route.call(deps.core, p, read.input as never, { track: deps.track, ...(run ? { plugin: run.plugin } : {}) }));
      // The call begun under a hold, so a hold lost while it runs is waited out and answered as the call's (below).
      let begun: Promise<unknown> | null = null;
      // A fault: FAILED with what was thrown, as the MCP tool's text says it
      // to the same key; no `retryable` until SMD-2461 classifies faults —
      // but capture's, the transient the session hook retries, as the tool
      // gives it (SMD-1978). A run's call's own fault is answered so too.
      const faulted = (err: unknown) => (route.fault ? answerError(c, { code: route.fault, retryable: true, message: failure(err).message }, 503, RETRY_AFTER) : answerError(c, failure(err), 500));
      try {
        if (run) {
          // With the run's row held, and the run read again under the hold (row 16: nothing the REST core accepted for
          // a run commits after the run closes): a close waits for this call to end, and a call after a close, past
          // the deadline, or after a newer handle or a revocation is refused here, its operation never begun.
          type Held = { why: RunRefusalCode } | { outcome: Awaited<ReturnType<typeof call>> } | { fault: unknown };
          const held = await deps.core.runs.held<Held>(run.runId, run.keyHash, async (standing) => {
            const why = runRefusalOf(standing, run.execution) ?? (standing && !callerStands(standing) ? "RUN_CALLER_REVOKED" : null);
            if (why) return { why };
            const going = call();
            begun = going;
            // The operation's own fault is kept apart from the hold's (review pass 2): returned, so the hold ends as
            // any does, and answered below as the same call's fault would be for a key.
            try {
              return { outcome: await going };
            } catch (fault) {
              return { fault };
            }
          });
          if ("why" in held) return refuse(c, RUN_REFUSAL_STATUS[held.why], { code: held.why });
          if ("fault" in held) return faulted(held.fault);
          outcome = held.outcome;
        } else {
          outcome = await call();
        }
      } catch (err) {
        if (run && begun) {
          // The hold ended under a call already begun (its session ended, or its commit failed): the call's own writes
          // go through the store's pool, not the hold's connection, so they may commit, and after a close that the lost
          // hold no longer kept waiting. So the call is waited out and answered as no retry: whether it acted is not
          // known here (row 16's first invariant). What a hold cannot stop is SMD-5501's record's to say (review pass 1).
          await Promise.resolve(begun).catch(() => {});
          return answerError(c, { code: "RUN_HOLD_LOST", retryable: false, message: failure(err).message }, 500);
        }
        // The hold could not be taken (no connection, its read failed): no operation began, so a retry is safe, as
        // runCaller answers the same store failure a step earlier (review pass 2).
        if (run) return refuse(c, 503, { code: "STORE_UNAVAILABLE", retryable: true }, RETRY_AFTER);
        return faulted(err);
      }
      if (outcome.ok) return answered(c, name, route.ok, outcome.value, p);
      const r = outcome.refusal as Refusal;
      const status = REFUSAL_STATUS[r.code];
      // A 503 the caller may retry says when; one that waits on an operator (CLAIM_UNATTRIBUTED's set-up causes) does not.
      return answerError(c, { ...refusalValue(r), ...wholeFor(p, r) }, status, status === 503 && r.retryable ? RETRY_AFTER : {});
    });
  }

  // The enabled plugins' operations (SMD-2310), under /v1/plugins/<name>: one
  // route that finds the operation, since which plugins are enabled is read
  // from the environment at the first request and Hono takes no route after
  // its first match. Then as a core route: the caller, the gate (a plugin
  // operation's group, by the rule mayCall applies — tools.ts's unlocks), the
  // input held to its schema, and its answer — a value its output schema
  // holds, a refusal at its status, a fault as FAILED.
  // Matched by a parameter that takes a line break too: Hono's `*` does not, so a path field holding one fell to the
  // 405 that names the very method it was sent with (SMD-2287 PR 4a review pass 2).
  app.on(["GET", "POST", "PATCH", "DELETE"], "/v1/plugins/:rest{[\\s\\S]+}", async (c) => {
    const method = (c.req.method === "HEAD" ? "GET" : c.req.method) as Method;
    const found = pluginRoutes().find((r) => r.method === method && r.pattern.test(c.req.path));
    if (!found) {
      // No operation's route: the request line says so as any unrouted one does, not the catch-all route's template.
      c.set("template", "-");
      return c.notFound();
    }
    const { op } = found;
    c.set("template", honoPath(op.path));
    // Named as it starts, so a refusal or a stop's cut says which route and operation.
    const named = traceOf(c.req.raw);
    if (named) {
      named.route = honoPath(op.path);
      named.tool = op.tool;
    }
    const p = await caller(c);
    if (p instanceof Response) return p;
    if (!unlocks(p, op.scope)) return refuse(c, 403, { code: "FORBIDDEN", needs: op.scope });
    const values = found.pattern.exec(c.req.path)!.slice(1);
    const path: Record<string, string> = {};
    for (const [i, field] of found.fields.entries()) {
      try {
        path[field] = decodeURIComponent(values[i]);
      } catch {
        return refuse(c, 400, { code: "REFUSED_INPUT", issues: [{ path: field, message: `${field} is not a well-formed path segment` }] });
      }
    }
    const read = await inputFor(c, op.method, op.shape, path);
    if (read instanceof Response) return read;
    const head = headOnly(c);
    if (head) return head;
    let outcome;
    try {
      outcome = await traced(op.tool, "FAILED", () => runOperation(op, { core: deps.core, principal: p, track: deps.track }, read.input));
    } catch (err) {
      return answerError(c, failure(err), 500);
    }
    if (outcome.ok) return c.json(outcome.value, 200);
    // Forwarded, the refusal whole beside its facts, its status in it, as a core refusal's (SMD-2287): the carrier
    // words it as server-portable does (render.ts renderPlugin), and tells it from a refusal of the key mid-call.
    // A plugin's 503 is its one retryable refusal (SMD-1992): Retry-After with it, as a core operation's retryable 503.
    const { status, ...facts } = outcome.refusal;
    return answerError(c, { ...facts, ...wholeFor(p, outcome.refusal) }, status, status === 503 ? RETRY_AFTER : {});
  });

  // The enabled plugins' webhooks (SMD-2310): a POST to /hooks/<plugin>/<name>
  // for a plugin OB1_HOOKS names, with no key — the sender holds none — so the
  // handler verifies the delivery against its secret. Its body is counted as
  // it arrives and cut at HOOK_BODY_LIMIT, and handed over as the bytes sent
  // (a signature is over them) and as text; the handler runs as
  // `hook:<plugin>`, a capture-only caller. Off, or a name it does not serve,
  // the path is NO_ROUTE, as any unrouted one.
  app.all("/hooks/:plugin/:hook", async (c) => {
    // Reached through a prefix another route strips — compose.api-public.yaml's
    // /api, whose router sends X-Forwarded-Prefix — not through
    // compose.hooks-public.yaml, which keeps the path: the operator who named
    // /api did not open /hooks, so it is no route here (final review).
    if (c.req.header("x-forwarded-prefix") !== undefined) {
      c.set("template", "-");
      return refuse(c, 404, { code: "NO_ROUTE" });
    }
    const served = deps.hooks?.();
    const hook = served?.hooks.find((h) => h.plugin === c.req.param("plugin") && h.name === c.req.param("hook"));
    if (!hook || !served) {
      c.set("template", "-");
      return refuse(c, 404, { code: "NO_ROUTE" });
    }
    c.set("template", hook.path);
    if (c.req.method !== "POST") return refuse(c, 405, { code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
    // No secret, nothing to verify a delivery against: refused here, whatever the handler would do (PR 4 review pass 1).
    const secret = served.secrets.get(hook.plugin);
    if (!secret) return answerError(c, { code: "HOOK_NOT_CONFIGURED", retryable: false }, 503);
    const tooLarge = () => answerError(c, { code: "TOO_LARGE", retryable: false, limit: HOOK_BODY_LIMIT }, 413);
    if (Number(c.req.header("content-length") ?? "0") > HOOK_BODY_LIMIT) return tooLarge();
    // Read with a running count and cut at the limit: a chunked body declares
    // no length, and reading it whole first let an anonymous sender fill the
    // server's memory (PR 4 review pass 1). Kept as bytes — a signature is
    // over what was sent, which decoding would change (a BOM, invalid UTF-8).
    let body: Uint8Array | null;
    try {
      body = await boundedBody(c.req.raw, HOOK_BODY_LIMIT);
    } catch {
      // The sender went away mid-body: nothing to answer it with, and nothing of why.
      return answerError(c, { code: "REFUSED_INPUT", retryable: false }, 400);
    }
    if (body === null) return tooLarge();
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, name) => { headers[name.toLowerCase()] = value; });
    const query: Record<string, string> = {};
    for (const [k, v] of queryOf(c.req.url)) query[k] = v;
    let answer;
    try {
      answer = await runHook(hook, {
        core: deps.core,
        secret,
        track: deps.track,
        // Work the handler deferred: its failure the same one line as a fault — after the answer for its work, before the 500 for a failed handler's discards.
        deferredFault: (message) => faultLog(`api hook ${hook.path} deferred fault: ${message}`),
      }, { headers, query, body, text: new TextDecoder().decode(body) });
    } catch (err) {
      // The sender is anonymous: it is told FAILED and nothing of why; the
      // operator's stderr has the message, one line, bounded, and the
      // request's span the throw's kind and code alone (PR 2c).
      faultLog(`api hook ${hook.path} fault: ${String(failure(err).message).replace(/\s+/g, " ").slice(0, 300)}`);
      traceOf(c.req.raw)?.fault(err);
      return answerError(c, { code: "FAILED", retryable: false }, 500);
    }
    const { status, text, verified } = answer;
    // A delivery whose sender the handler says it verified is not held to the anonymous budget (telemetry.ts, review pass 3).
    // The handler's word, not the status: a 2xx may answer anyone, as readwise's Test Endpoint 200 does (SMD-4083).
    if (verified) {
      const accepted = traceOf(c.req.raw);
      if (accepted) accepted.hookAccepted = true;
    }
    if (status === 204 || text === null) return c.body(null, 204);
    // A handler's own refusal: its code for the line, from the JSON text runHook checked.
    if (status >= 400) {
      let said: unknown;
      try {
        said = (JSON.parse(text) as { code?: unknown } | null)?.code;
      } catch {}
      const named = traceOf(c.req.raw);
      if (named && typeof said === "string") named.code = said;
    }
    // The JSON text runHook checked before the work started, not the body read again (review pass 3).
    return c.body(text, status, { "content-type": "application/json" });
  });

  // A path a route serves, sent with another method, is a 405 naming the
  // ones it takes; any other path is NO_ROUTE.
  app.notFound((c) => {
    const allow = allowedOn(c.req.path, pluginRoutes().map((r) => [r.pattern, r.method]));
    const answer = allow.length
      ? refuse(c, 405, { code: "METHOD_NOT_ALLOWED" }, { Allow: allow.join(", ") })
      : refuse(c, 404, { code: "NO_ROUTE" });
    // A path the `*` middleware never matched (one holding an encoded line
    // break) reaches here with no record: its line is written here, so such a
    // probe is seen like any other (review pass 3).
    if (!traceOf(c.req.raw)) beginRequest("api", c.req.raw, write).end({ status: answer.status, outcome: "refused", code: allow.length ? "METHOD_NOT_ALLOWED" : "NO_ROUTE" });
    return answer;
  });
  // What escapes a route — a throw outside an operation's own catch — is a
  // JSON fault like any other, not a text 500 and a stack on stderr.
  app.onError((err, c) => {
    traceOf(c.req.raw)?.fault(err);
    return answerError(c, failure(err), 500);
  });
  return app;
}

/**
 * A refusal whole, for a request a forwarder carried (SMD-2287): the MCP
 * server words it as it always has — the caller's input quoted back, the
 * store's or the egress gate's words — and those are what the facts leave out
 * (refusalValue). It is the refusal as the operation made it for this caller,
 * the existence-oracle rule applied, which render.ts has always been handed in
 * process: the carrier is the renderer, and it bounds and picks from it as
 * before (a citing statement cut at 120 characters; a write key's own registry
 * kind, or its name, not said in full). A caller with no carrier gets the
 * facts alone.
 */
const wholeFor = <R = Refusal>(p: Principal, r: R): { refusal?: R } => (forwarded(p) ? { refusal: r } : {});

/**
 * Whether the MCP server carried the request (SMD-2284): a forwarder named as `act`, which words what it is answered
 * with render.ts, so it is answered whole. A run's `act` is its `run` key (SMD-5501): n8n, which renders nothing, so
 * a run is answered as its caller's own key would be (review pass 1: a capture-only run was told the tags and the
 * egress gate's words).
 */
const forwarded = (p: Principal): boolean => p.act !== undefined && p.run === undefined;

/**
 * What a key that cannot read is told of its capture: the fields the MCP tool
 * gives it (render.ts's capture value) — the id, whether its embedding was
 * made, its chunks and context failures, and the word for a provider that did
 * not answer it (SMD-2888), and `support` (null: SMD-3896's record is refused
 * such a key), and `grounding` (SMD-1733: the stance it declared, the same
 * whatever the brain holds), and `window` (SMD-2011: that it stated one, not
 * whether it was written), and `upstreams` (SMD-3895 PR 2: its own entries'
 * write, its key's set alone) — and not the provider's address, the egress
 * gate's reasons or the extractor's tags (the maintainer's call, SMD-2284
 * review pass 1). A reader is told the whole value.
 */
type Captured = Extract<Awaited<ReturnType<Core["capture"]>>, { ok: true }>["value"];
const capturedFor = (p: Principal, v: Captured): object =>
  canRead(p) ? v : { id: v.id, ...(v.existed === undefined ? {} : { existed: v.existed }), embeddingCall: v.embeddings.allowed, chunks: v.chunks, contextFailures: v.contextFailures, ...(v.vectorFailed ? { vectorFailed: v.vectorFailed.reason } : {}), support: v.support, upstreams: v.upstreams, ...(v.grounding ? { grounding: v.grounding } : {}), ...(v.window ? { window: v.window } : {}) };

/**
 * Where this server's routes sit in the URL its caller used: "" on the mesh,
 * `/api` through the proxy's opt-in route, whose stripPrefix adds it as
 * `X-Forwarded-Prefix` — after the entrypoint has dropped any the client sent,
 * an untrusted forwarded header (Traefik's default; measured through the
 * stack). A caller on the mesh may send its own; it shapes only that caller's
 * links. A value that is not a plain path of one to four segments is ignored,
 * so a link stays on this origin.
 */
export function linkBase(c: Context): string {
  const prefix = c.req.header("x-forwarded-prefix")?.trim() ?? "";
  return /^(?:\/[A-Za-z0-9_-]+){1,4}$/.test(prefix) ? prefix : "";
}

/** A success as JSON: the operation's value, with a creation's Location, and a job's links on this server's own routes. */
function answered(c: Context, name: ToolName, status: 200 | 201 | 202, value: object, p: Principal): Response {
  if (name === "capture_thought") {
    const v = value as Captured;
    // Attached: this capture wrote its vector with the row — the embedding
    // call was made (the egress gate allowed it) and, on a re-capture, its
    // vector refreshed the row's (review pass 2: this said true either way).
    // A refused call writes none: a new row has no vector, and a re-capture's
    // row keeps the one it had (073's upsert) — so false says what this
    // capture did, not what the row holds, which a key that cannot read may
    // not learn (whether the text was already a thought). Carried by a
    // forwarder, the value is whole whatever the key's scope, as a refusal is
    // (wholeFor): the MCP server words it with render.ts, which picks from it
    // what a key that cannot read is told — the trimmed value had no tags, so
    // a capture key's capture threw there (SMD-2287 PR 3a review pass 1).
    return c.json({ ...(forwarded(p) ? v : capturedFor(p, v)), embeddingAttached: v.embeddings.allowed && !v.vectorFailed }, 201, { Location: `${linkBase(c)}/v1/thoughts/${v.id}` });
  }
  if (name === "scan_thoughts") {
    const { jobId } = value as { jobId: string };
    const base = linkBase(c);
    return c.json({ ...value, poll: `${base}/v1/jobs/${jobId}`, stream: `${base}/v1/jobs/${jobId}/stream` }, 202, { Location: `${base}/v1/jobs/${jobId}` });
  }
  // claim_work's answer can carry its token, a secret: no cache keeps it (RFC 6749's rule for a token's answer, SMD-3598).
  if (name === "claim_work") return c.json(value, status, { "Cache-Control": "no-store" });
  // SMD-3251: a search's or a list's hits each at most HIT_TEXT_MAX of their text, a cut one with `cut` and `whole`,
  // the path of fetch, which returns the whole text — so one long thought cannot make the page too large for a client.
  // Forwarded too: the MCP server prints the hit as it came (render.ts reads its `cut`).
  const whole = (id: string) => `${linkBase(c)}/v1/thoughts/${encodeURIComponent(id)}`;
  if (name === "search_thoughts") return c.json(boundSearch(value as Parameters<typeof boundSearch>[0], whole), status);
  if (name === "search_thoughts_keyword") return c.json(boundKeyword(value as Parameters<typeof boundKeyword>[0], whole), status);
  if (name === "list_thoughts") return c.json(boundList(value as Parameters<typeof boundList>[0], whole), status);
  return c.json(value, status);
}
