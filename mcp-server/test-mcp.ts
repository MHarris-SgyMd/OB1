#!/usr/bin/env bun
/**
 * test-mcp.ts — the MCP server as a client of the REST core (SMD-2287), with
 * no database: the real REST app over a stub core behind it, in process.
 *
 * It holds that the server says what server-portable says:
 * - the tool list is the caller's operations, as whoami names them;
 * - every reply is what render.ts makes of the outcome the in-process core
 *   would have handed it — a success, a refusal (carried whole through the
 *   forwarder slot), a fault and capture's STORE_UNAVAILABLE;
 * - a scan's links sit under the endpoint;
 * - the key refusals are the edge's envelopes (mcp-edge.ts), a refused
 *   notification's answer bare;
 * - /health, the worker mirrors and the job routes answer as index.ts's;
 * - an enabled plugin's operation is a tool where whoami names it, called by
 *   its route and said by render.ts's renderPlugin (PR 4a).
 * server-portable's suites that drive an MCP server run against it too,
 * through stack.ts (since PR 6a, never index.ts).
 *
 *   bun test-mcp.ts
 */

import { childPort, createAssert, stopOnCut, watchStream } from "../db/test-support.ts";
import { hashKey, type Principal } from "../server-portable/auth.ts";
import type { Core } from "../server-portable/core/index.ts";
import { ok, refuse, type Refusal } from "../server-portable/core/refusal.ts";
import { createRestApp } from "../server-portable/rest/app.ts";
import * as say from "../server-portable/render.ts";
import { mcpLine } from "../server-portable/test-support.ts";
import { visibleToolNames } from "../server-portable/tools.ts";
import { REVOKED_MESSAGE, BUSY_MESSAGE, MIRROR_BODY_CODE, MIRROR_BODY_WORDS, MIRROR_WORDS, revisionOf, parsedBody } from "../server-portable/mcp-edge.ts";
import type { AgentOutcome } from "../server-portable/agents.ts";
import { createRestClient, OPERATIONS } from "../rest-client/index.ts";
import { argumentsById, createMcpApp, LISTEN_GRANT_ENDED_MESSAGE } from "./app.ts";
import { traceOf } from "../server-portable/telemetry.ts";
import { createExchanger, exchangeSettings, GRANT_CLAIM, GRANT_DIGEST, grantOf, MAX_ENTRIES } from "./exchange.ts";
import { createGrantsAsker, ENDED_GRANTS_MAX, ENDED_GRANTS_URL, listedOf, noGrantsAnswerOf } from "./ended-grants.ts";
import { checkerOver, subjectHash, tokenSettings } from "../server-portable/oauth-token.ts";
import { AuthReachability, useAuthReachability } from "../server-portable/oauth-edge.ts";
import { loadPlugins, runOperation } from "../server-portable/core/plugins.ts";
import { definePlugin, ok as pluginOk, operation, refuse as pluginRefuse, z } from "../server-portable/plugin-sdk.ts";

const { assert, report, cut } = createAssert();
/**
 * Every entry the suite starts, and the preload row's directory, held until they end: a run cut by a signal or by a
 * throw outside a row's guard stops them, removes it, and says its tally so far (SMD-5490).
 */
const atCut = stopOnCut(cut);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Every run of sixteen digits in a digest of 64, its 49: what a row looks for, so that a digest cut short at either end is found too (SMD-4493). */
const runsOfDigest = (digest: string) => Array.from({ length: 49 }, (_, i) => digest.slice(i, i + 16));

// ── The REST core over a stub core, and the MCP server in front of it ───────
const calls: { name: string; principal: Principal | string; input: unknown }[] = [];
let answer: (name: string) => unknown = () => ok({});
const core = new Proxy({}, {
  get: (_t, prop) => async (principal: Principal | string, input: unknown) => {
    calls.push({ name: String(prop), principal, input });
    return answer(String(prop));
  },
}) as unknown as Core;
let identity: AgentOutcome = { status: "ok", agentId: "agent-1" };
/** Set to hold the registry's word on a caller's key until it resolves: its tables locked. */
let resolveGate: Promise<void> | null = null;
/** How long each lookup of a caller's key takes: a slow registry, which answers. */
let resolveDelayMs = 0;
/** The key list as it comes, and as a row of the pass has it for a while (SMD-4493): a line gone, a key rotated, a caller renamed. */
const KEY_LINES = [`laptop:write:${hashKey("write-raw")}`, `chatgpt:read:${hashKey("read-raw")}`, `hook:capture:${hashKey("cap-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`];
let keyLines = [...KEY_LINES];
/** The digests the agent registry has revoked, as a row of the pass sets them: what `POST /v1/callers/standing` reads. */
const revokedNow = new Set<string>();
/** The registry not read by that route while a row says so: its 503. */
let registryAway = false;
/** The orders an operator has made, by the name each is on, as a row of the pass sets them (SMD-4493 PR 3b): what that route reads of them, each with when it was made by this machine's clock, from which its age is counted as the real read counts it by the database's. */
const ordersNow = new Map<string, { id: string; madeAt: number }>();
/** The orders not read by that route while a row says so: its `ordersRead: false`, the standings answered all the same. */
let ordersAway = false;
/** How often that route's read of the orders has been asked for: once a request of a pass, so a row can make an order just after one. */
let ordersAsked = 0;
/** The route's read of the orders, as api.ts wires the store's: the latest on each name asked of, with its age, never under nought. */
const ordersOfNow = async (names: readonly string[]) => {
  ordersAsked++;
  if (ordersAway) throw new Error("the orders are away, as a row of the pass has it");
  return names.flatMap((name) => {
    const order = ordersNow.get(name);
    return order ? [{ name, id: order.id, orderedAt: new Date(order.madeAt).toISOString(), ageSeconds: Math.max(0, (Date.now() - order.madeAt) / 1000) }] : [];
  });
};
/** That route left unanswered while a row says so: a request the asker must give up on. */
let registryHangs = false;
/** How often that route has read the registry, answered or not: once a request of a pass, so a row can count the passes made (SMD-4715). */
let registryAsked = 0;
const restApp = createRestApp({
  core,
  init: () => {},
  keys: () => ({ MCP_ACCESS_KEYS: keyLines.join(",") }),
  revoked: async (digests) => {
    registryAsked++;
    while (registryHangs) await Bun.sleep(20);
    if (registryAway) throw new Error("the registry is away, as a row of the pass has it");
    return digests.filter((digest) => revokedNow.has(digest));
  },
  orders: ordersOfNow,
  faultLog: () => {},
  resolve: async (p) => {
    if (p.scope === "forward") return { status: "ok", agentId: "agent-f" };
    if (resolveGate) await resolveGate;
    if (resolveDelayMs) await Bun.sleep(resolveDelayMs);
    return identity;
  },
  track: (run) => run(),
  log: () => {},
});
let restDown = false;
/** The REST core away for an operation, whoami still answering: a call that fails past the caller's check. */
let restDownForCalls = false;
const rest = createRestClient({
  baseUrl: "http://api.ob1.internal",
  fetch: async (req) => {
    if (restDown || (restDownForCalls && !new URL(req.url).pathname.endsWith("/whoami"))) throw new TypeError("fetch failed: connection refused");
    return restApp.fetch(req);
  },
  forwarderKey: "fwd-raw",
});
const warned: string[] = [];
const app = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (l) => warned.push(l) });

let rpcId = 1;
type Rpc = { status: number; headers: Headers; body: Record<string, unknown> | null };
const MODERN = "2026-07-28";
/** The 2026-07-28 revision's per-request envelope, which takes the place of `initialize`: the revision, who the client is, what it can do. */
const ENVELOPE = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "test-mcp", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} };
type RpcOpts = { notification?: boolean; via?: "header" | "query" | "bearer"; path?: string; modern?: boolean; headers?: Record<string, string>; envelope?: Record<string, unknown>; signal?: AbortSignal };
/**
 * One JSON-RPC request to the endpoint. `modern`: as a 2026-07-28 client sends it — the envelope in `params._meta`, and
 * the revision, the method and a called tool's name as headers. `headers` and `envelope` replace values of those, for
 * a request the SDK's handler must refuse.
 */
function requestFor(method: string, params: unknown, key?: string, opts: RpcOpts = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (opts.modern) {
    headers["mcp-protocol-version"] = MODERN;
    headers["mcp-method"] = method;
    const named = (params as { name?: unknown } | null)?.name;
    if (typeof named === "string") headers["mcp-name"] = named;
    params = { ...(params as object), _meta: { ...ENVELOPE, ...opts.envelope } };
  }
  Object.assign(headers, opts.headers);
  const via = opts.via ?? "header";
  if (key && via === "header") headers["x-brain-key"] = key;
  if (key && via === "bearer") headers.authorization = `Bearer ${key}`;
  const url = `http://mcp${opts.path ?? "/mcp"}${key && via === "query" ? `?key=${key}` : ""}`;
  const message = opts.notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: rpcId++, method, params };
  return new Request(url, { method: "POST", headers, body: JSON.stringify(message), signal: opts.signal });
}
/** The first JSON-RPC message of an answer, a JSON body or an event stream's first `data:` line. */
const firstMessage = (text: string): Record<string, unknown> | null => {
  const line = mcpLine(text);
  return line ? JSON.parse(line) : null;
};
/** What a listen asks for in the rows: the one thing this server could send. */
const listenParams = { notifications: { toolsListChanged: true } };
/** An event stream's messages, one for each `data:` line. */
const framesOf = (text: string) => text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { method?: string; params?: { notifications?: unknown }; result?: { resultType?: unknown } });
/** Waits, two seconds at most, for what a row is about to read, and says whether it came. */
const until = async (ok: () => boolean) => { for (let waited = 0; !ok() && waited < 2_000; waited += 10) await Bun.sleep(10); return ok(); };
/** A stream's last event with the blank line that ends it, or nothing where its text ends in none: a client reads no event without that line (review pass 1). */
const lastFrame = (text: string) => (text.endsWith("\n\n") ? text.slice(text.lastIndexOf("event: message")) : "");
/** The closing frames among a text's whole events, each ended by its blank line. */
const closings = (text: string) => text.split("\n\n").slice(0, -1).filter((event) => framesOf(event).some((f) => f.result?.resultType === "complete")).length;
/** An answer's stream, read a while at a time and never past its deadline, so a stream that stays open is said to. */
const reading = (r: Response) => {
  const reader = r.body!.getReader();
  const decoder = new TextDecoder();
  let pending: ReturnType<typeof reader.read> | null = null;
  return {
    status: r.status,
    type: r.headers.get("content-type") ?? "",
    async read(ms: number): Promise<{ text: string; ended: boolean }> {
      let text = "";
      const deadline = Bun.sleep(ms).then(() => null);
      for (;;) {
        pending ??= reader.read();
        const next = await Promise.race([pending, deadline]);
        if (next === null) return { text, ended: false };
        pending = null;
        if (next.done) return { text, ended: true };
        text += decoder.decode(next.value);
      }
    },
    close: () => reader.cancel().catch(() => {}),
  };
};
async function rpc(method: string, params: unknown, key?: string, opts: RpcOpts & { app?: { fetch(req: Request): Response | Promise<Response> } } = {}): Promise<Rpc> {
  const r = await (opts.app ?? app).fetch(requestFor(method, params, key, opts));
  return { status: r.status, headers: r.headers, body: firstMessage(await r.text()) };
}
type Reply = { text: string; sc: Record<string, unknown>; isError: boolean };
/** A tool call's reply in a JSON-RPC message: its texts joined by newlines, its structured content or `{}`, and whether it is an error. */
const replyIn = (message: Record<string, unknown> | null | undefined): Reply => {
  const result = (message?.result ?? {}) as { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  return { text: (result.content ?? []).map((c) => c.text).join("\n"), sc: result.structuredContent ?? {}, isError: result.isError === true };
};
/** A tool list's names in a JSON-RPC message, in the order listed. */
const namesIn = (message: Record<string, unknown> | null | undefined): string[] =>
  (((message?.result as { tools?: { name: string }[] } | undefined)?.tools) ?? []).map((t) => t.name);
const toolsOf = async (key: string, via?: "header" | "query" | "bearer") => namesIn((await rpc("tools/list", {}, key, { via })).body).sort();
async function tool(name: string, args: Record<string, unknown>, key = "write-raw", path?: string): Promise<Reply> {
  return replyIn((await rpc("tools/call", { name, arguments: args }, key, { path })).body);
}
const expectReply = (got: Reply, want: say.Reply) => got.text === want.content[0].text && same(got.sc, want.structuredContent) && got.isError === (want.isError === true);

console.log("[1] The tool list is the caller's operations, as the REST core's whoami names them");
{
  for (const [key, scope] of [["write-raw", "write"], ["read-raw", "read"], ["cap-raw", "capture"]] as const) {
    const tools = await toolsOf(key);
    assert(same(tools, [...visibleToolNames({ scope })].sort()), `${scope} key: its scope's tools (${tools.length})`);
  }
  assert(same(await toolsOf("read-raw", "query"), await toolsOf("read-raw")) && same(await toolsOf("read-raw", "bearer"), await toolsOf("read-raw")), "the key in ?key= or a Bearer token reads the same list");
  // A forwarder key before a client's key is passed over: the client's key is the caller (auth.ts presentedKeys' order).
  const r = await rpc("tools/list", {}, "read-raw", { via: "query", headers: { "x-brain-key": "fwd-raw" } });
  const listed = namesIn(r.body).sort();
  assert(same(listed, [...visibleToolNames({ scope: "read" })].sort()), `a forwarder key in x-brain-key beside a read key in ?key=: the read key's list (${listed.length})`);
}

console.log("\n[2] Each reply is what render.ts makes of the core's outcome, carried over REST");
{
  const thought = { id: "00000000-0000-4000-8000-000000000001", content: "alpha", metadata: { type: "idea" }, created_at: "2026-10-01T00:00:00Z" };
  const stats = { total: 3, oldest: "2026-10-01T00:00:00Z", newest: "2026-10-02T00:00:00Z", types: { idea: 3 }, topics: { rest: 2 }, people: {}, aggregated: 3 };
  const cases: [string, Record<string, unknown>, string, unknown, (o: never) => say.Reply][] = [
    ["thought_stats", {}, "thoughtStats", stats, (o) => say.renderThoughtStats(o)],
    ["fetch", { id: thought.id }, "fetch", { id: thought.id, title: "alpha", text: "alpha", url: "https://x/1", metadata: {} }, (o) => say.renderFetch(o)],
    ["list_thought_ids", { limit: 2 }, "listThoughtIds", { total: 1, digest: null, ids: [thought.id], cursor: null }, (o) => say.renderThoughtIds(o)],
  ];
  for (const [name, args, op, value, render] of cases) {
    answer = (n) => (n === op ? ok(value) : ok({}));
    calls.length = 0;
    const got = await tool(name, args);
    assert(expectReply(got, render(ok(value) as never)) && calls[0]?.name === op, `${name}: the in-process reply, from ${op} over REST (${got.text.slice(0, 60)})`);
  }
  // brain_info's table needs a whole record, which the suites over a real database render (test-auth, test-e2e-sql).
}

console.log("\n[3] A refusal is said as server-portable says it: the refusal whole, carried by the forwarder slot");
{
  const refusals: [string, Record<string, unknown>, string, Refusal, (o: never) => say.Reply][] = [
    ["fetch", { id: "00000000-0000-4000-8000-000000000009" }, "fetch", { code: "NOT_FOUND", retryable: false, id: "00000000-0000-4000-8000-000000000009" }, (o) => say.renderFetch(o)],
    ["search_thoughts", { query: "q", filter: { a: 1 } }, "searchThoughts", { code: "REFUSED_FILTER", retryable: false, message: "filter key a is not one the boundary knows" }, (o) => say.renderSearchThoughts(o, false)],
    ["capture_thought", { content: "x", supersedes: "nope" }, "capture", { code: "REFUSED_SUPERSEDES_SHAPE", retryable: false, value: "nope", orNull: false }, (o) => say.renderCapture(o)],
    ["delete_thought", { id: "00000000-0000-4000-8000-000000000002" }, "deleteThought", { code: "REFUSED_CITED", retryable: false, id: "00000000-0000-4000-8000-000000000002", citedBy: 1 }, (o) => say.renderDelete(o)],
    ["run_worker", { work_type: "w" }, "runWorker", { code: "RUN_WORKER_DRAIN_NOT_AVAILABLE", retryable: false }, (o) => say.renderRunWorker(o)],
  ];
  for (const [name, args, op, refusal, render] of refusals) {
    answer = (n) => (n === op ? refuse(refusal as never) : ok({}));
    const got = await tool(name, args);
    assert(got.isError && expectReply(got, render({ ok: false, refusal } as never)), `${name} ${refusal.code}: the words in-process (${got.text.slice(0, 70)})`);
  }
}

console.log("\n[4] A fault is the tool's fault words: FAILED, capture's STORE_UNAVAILABLE, and the REST core away");
{
  answer = () => { throw new Error("relation \"thoughts\" does not exist"); };
  let got = await tool("thought_stats", {});
  assert(expectReply(got, say.failed(new Error("relation \"thoughts\" does not exist"))), `a read's fault: Error and its message (${got.text})`);
  got = await tool("update_thought", { id: "00000000-0000-4000-8000-000000000001", content: "z" });
  assert(expectReply(got, say.failed(new Error("relation \"thoughts\" does not exist"), { lead: "update_thought failed: " })), `a write's fault: its lead (${got.text})`);
  got = await tool("capture_thought", { content: "z" });
  assert(expectReply(got, say.storeUnavailable(new Error("relation \"thoughts\" does not exist"))) && got.sc.code === "STORE_UNAVAILABLE" && got.sc.retryable === true,
    `capture's fault: STORE_UNAVAILABLE, retryable, the verdict the session hook keys on (${JSON.stringify(got.sc)})`);
  answer = () => ok({});
  // The REST core away: whoami cannot answer, so the request itself fails; a call already past it is the tool's fault.
  restDown = true;
  const away = await app.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "x-brain-key": "write-raw", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }));
  restDown = false;
  assert(away.status === 500, `the REST core away before the caller is known: a 500 (${away.status})`);
  // Away mid-call: capture's STORE_UNAVAILABLE, so the session hook keeps the capture and retries; a re-capture of the text upserts its row (073).
  restDownForCalls = true;
  got = await tool("capture_thought", { content: "z" });
  const read = await tool("thought_stats", {});
  restDownForCalls = false;
  assert(got.sc.code === "STORE_UNAVAILABLE" && got.sc.retryable === true && /connection refused/.test(got.text), `the REST core away mid-capture: STORE_UNAVAILABLE, retryable (${got.text})`);
  assert(read.isError && /^Error: fetch failed: connection refused/.test(read.text), `…and mid-read: the read's fault words (${read.text})`);
}

/** A listed tool's JSON Schema, as much of it as `sample` reads. */
type Schema = { type?: string | string[]; enum?: unknown[]; const?: unknown; anyOf?: Schema[]; oneOf?: Schema[]; format?: string; minLength?: number; minimum?: number; exclusiveMinimum?: number; minItems?: number; items?: Schema; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: unknown };
/** A value each required field of a listed tool's JSON Schema takes, so the SDK passes the call on and the argument a row varies alone decides it. */
const sample = (s: Schema | undefined): unknown => {
  if (!s) return null;
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  if (s.anyOf ?? s.oneOf) return sample((s.anyOf ?? s.oneOf)![0]);
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === "string") return s.format === "uuid" ? "00000000-0000-4000-8000-000000000001" : "x".repeat(Math.max(1, s.minLength ?? 1));
  if (type === "integer" || type === "number") return s.minimum ?? (s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + 1 : 1);
  if (type === "boolean") return true;
  if (type === "array") return Array.from({ length: s.minItems ?? 0 }, () => sample(s.items));
  if (type === "object") return Object.fromEntries((s.required ?? []).map((k) => [k, sample(s.properties?.[k])]));
  return null;
};

console.log("\n[4b] An id no URL path carries (`\"\"`, `.`, `..`) is an input refusal, nothing sent, on every tool whose route has one in its path (SMD-5316)");
{
  const { useRequestLog } = await import("../server-portable/telemetry.ts");
  const lines: Record<string, unknown>[] = [];
  const before = useRequestLog((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
  // What reaches the REST core past the caller's check: a call the REST client refused itself sends nothing.
  const sentPaths: string[] = [];
  const counting = createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path !== "/v1/whoami") sentPaths.push(`${req.method} ${path}`);
      return restApp.fetch(req);
    } }),
    edge: () => ({ configured: false, origin: null }),
    warn: () => {},
  });
  const callOn = async (name: string, args: Record<string, unknown>): Promise<Reply> => {
    const result = ((await rpc("tools/call", { name, arguments: args }, "write-raw", { app: counting })).body?.result ?? {}) as { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
    return { text: (result.content ?? []).map((c) => c.text).join("\n"), sc: result.structuredContent ?? {}, isError: result.isError === true };
  };
  try {
    // The tools the list names whose REST route has a field in its path: read from the list and the REST client's routes, never typed here.
    const listed = ((await rpc("tools/list", {}, "write-raw", { app: counting })).body?.result as { tools?: { name: string; inputSchema?: Schema }[] } | undefined)?.tools ?? [];
    const walked = listed.flatMap((t) => {
      const route = (OPERATIONS as Record<string, { path: string } | undefined>)[t.name];
      const fields = route ? [...route.path.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]) : [];
      return fields.length ? [{ name: t.name, fields, base: sample(t.inputSchema) as Record<string, unknown> }] : [];
    });
    const wrong: string[] = [];
    const mapped = new Set<string>();
    for (const { name, fields, base } of walked) {
      for (const field of fields) {
        for (const bad of ["", ".", ".."]) {
          sentPaths.length = 0;
          const at = lines.length;
          const got = await callOn(name, { ...base, [field]: bad });
          const line = lines.slice(at).find((l) => l.tool === name);
          // The REST client's refusal said as an input refusal: REFUSED_INPUT naming the argument, its line `refused`, the
          // reason in the text, and the value shaped as the REST core's own REFUSED_INPUT is when a tool says it — held by
          // render.ts's guard, the argument's name kept and its sentence nulled (review pass 1).
          const issue = { path: field, message: `${JSON.stringify(bad)} is no value a URL path can carry` };
          const { text: _said, ...valueOf } = got.sc;
          const { text: _coreSaid, ...coreValue } = say.renderCapture({ ok: false, refusal: { code: "REFUSED_INPUT", retryable: false, issues: [issue] } } as never).structuredContent;
          const refusedHere = got.isError && got.sc.code === "REFUSED_INPUT" && got.sc.retryable === false && got.text.startsWith(`Refused: ${field}: ${issue.message}. `)
            && same(valueOf, coreValue) && same(got.sc.issues, [{ path: field, message: null }]) && line?.outcome === "refused" && line?.code === "REFUSED_INPUT";
          // …or the tool's own schema refusing that argument first (entity's `min(1)`, a uuid, an enum), as the SDK does: an input refusal too.
          const bySchema = got.isError && got.sc.code === undefined && /Input validation error/.test(got.text) && got.text.includes(`${field}: `);
          if (refusedHere) mapped.add(name);
          if (!(refusedHere || bySchema) || sentPaths.length > 0) wrong.push(`${name}.${field}=${JSON.stringify(bad)}: ${got.sc.code ?? "no code"} ${got.text.slice(0, 80)}${sentPaths.length ? ` (sent ${sentPaths.join(", ")})` : ""}`);
        }
      }
    }
    const names = walked.map((w) => w.name);
    assert(wrong.length === 0 && ["fetch", "thought_entities", "entity"].every((n) => names.includes(n) && mapped.has(n)) && mapped.size > 3,
      `each of the ${walked.length} listed tools with an id in its route's path, given "", "." or "..": an input refusal — REFUSED_INPUT naming the argument, its line \`refused\` (${mapped.size} tools), or its schema's — never FAILED, and nothing sent (${wrong.slice(0, 3).join(" | ") || names.join(",")})`);
    // A fault of the REST core is still FAILED: the same tool, an id the path carries, sent, and the core throwing.
    answer = () => { throw new Error("the store is down"); };
    sentPaths.length = 0;
    const at = lines.length;
    const faulted = await callOn("fetch", { id: "00000000-0000-4000-8000-000000000001" });
    const line = lines.slice(at).find((l) => l.tool === "fetch");
    assert(expectReply(faulted, say.failed(new Error("the store is down"))) && faulted.sc.code === "FAILED" && sentPaths.includes("GET /v1/thoughts/00000000-0000-4000-8000-000000000001")
      && line?.outcome === "error" && line?.code === "FAILED",
      `…and a fault of the REST core on that route still FAILED, its line \`error\` (${faulted.text}; ${JSON.stringify(line)})`);
  } finally {
    answer = () => ok({});
    useRequestLog(before);
  }
}

console.log("\n[4c] An argument a tool's schema does not name is refused, naming it, on every tool, as the REST core refuses the same input (SMD-5564)");
{
  // What reaches the REST core past the caller's check, and the core behind it: a call the schema refused reaches neither.
  const sentPaths: string[] = [];
  const counting = createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path !== "/v1/whoami") sentPaths.push(`${req.method} ${path}`);
      return restApp.fetch(req);
    } }),
    edge: () => ({ configured: false, origin: null }),
    warn: () => {},
  });
  // The REST core as a client reaches it, with no forwarder: the same input, and the REST core's own answer to it.
  const direct = createRestClient({ baseUrl: "http://api.ob1.internal", fetch: async (req) => restApp.fetch(req) });
  const callOn = async (name: string, args: Record<string, unknown>, modern = false): Promise<Reply> =>
    replyIn((await rpc("tools/call", { name, arguments: args }, "write-raw", { app: counting, modern })).body);
  const restRefusal = async (name: string, args: Record<string, unknown>) => {
    const a = await direct.call(name as never, args as never, { key: "write-raw" });
    const body = (a.body ?? {}) as { code?: unknown; issues?: { path: string; message: string }[] };
    return { status: a.status, sent: a.sent, code: body.code, messages: (body.issues ?? []).map((i) => i.message) };
  };
  const unrecognized = (...keys: string[]) => `Unrecognized key${keys.length > 1 ? "s" : ""}: ${keys.map((k) => JSON.stringify(k)).join(", ")}`;
  /** An MCP reply that is the SDK's input refusal naming `keys`, with nothing sent past the caller's check and the core not called. */
  const refusedNaming = (got: Reply, ...keys: string[]) => got.isError && /Input validation error/.test(got.text) && got.text.includes(unrecognized(...keys)) && sentPaths.length === 0 && calls.length === 0;
  const listed = ((await rpc("tools/list", {}, "write-raw", { app: counting })).body?.result as { tools?: { name: string; inputSchema?: Schema }[] } | undefined)?.tools ?? [];
  // Every tool a write key lists, read from the list, never typed here: its required arguments and one it does not name.
  const wrong: string[] = [];
  for (const t of listed) {
    const base = sample(t.inputSchema) as Record<string, unknown>;
    sentPaths.length = 0;
    calls.length = 0;
    const got = await callOn(t.name, { ...base, extra: 1 });
    const viaMcp = refusedNaming(got, "extra");
    const viaRest = await restRefusal(t.name, { ...base, extra: 1 });
    const restNames = viaRest.sent && viaRest.status === 400 && viaRest.code === "REFUSED_INPUT" && viaRest.messages.includes(unrecognized("extra"));
    // The list says so too, as the REST core's OpenAPI document does: no property but those named.
    const listedClosed = t.inputSchema?.additionalProperties === false;
    if (!(viaMcp && restNames && listedClosed)) wrong.push(`${t.name}: MCP ${viaMcp ? "refused" : `${got.isError ? "error" : "ok"} ${got.text.slice(0, 90)}${sentPaths.length ? ` (sent ${sentPaths.join(", ")})` : ""}${calls.length ? ` (core ${calls[0].name})` : ""}`}; REST ${restNames ? "refused" : `${viaRest.status} ${String(viaRest.code)} ${viaRest.messages.join("; ").slice(0, 60)}`}; listed ${listedClosed ? "closed" : "open"}`);
  }
  const everyTool = same(listed.map((t) => t.name).sort(), [...visibleToolNames({ scope: "write" })].sort());
  assert(wrong.length === 0 && everyTool && listed.length > 60,
    `each of the ${listed.length} tools a write key lists, given its required arguments and \`extra\`: refused, the SDK's input refusal naming it (Unrecognized key: "extra"), nothing sent and the core not called; the REST core refuses the same input 400 REFUSED_INPUT in the same words; and the list's schema names no other property (${wrong.slice(0, 3).join(" | ") || "every tool"})`);

  // The cases the ticket was seen by (SMD-5564): an argument of another tool's, a pin misspelt, a filter misspelt.
  const approve = sample(listed.find((t) => t.name === "approve_ticket")?.inputSchema) as Record<string, unknown>;
  const cases: [string, Record<string, unknown>, string[]][] = [
    ["approve_ticket", { ...approve, extra: 1 }, ["extra"]],
    ["approve_ticket", { ...approve, before_seq: 3 }, ["before_seq"]],
    ["approve_ticket", { ...approve, title_hash: "0".repeat(64) }, ["title_hash"]],
    ["list_thoughts", { tpye: "task" }, ["tpye"]],
    ["list_thoughts", { tpye: "task", topc: "rest" }, ["tpye", "topc"]],
  ];
  for (const [name, args, keys] of cases) {
    sentPaths.length = 0;
    calls.length = 0;
    const got = await callOn(name, args);
    const overRest = await restRefusal(name, args);
    assert(refusedNaming(got, ...keys) && overRest.status === 400 && overRest.code === "REFUSED_INPUT" && overRest.messages.includes(unrecognized(...keys)),
      `${name} with ${keys.join(" and ")}: refused, naming ${keys.length > 1 ? "each" : "it"}, nothing approved or read; the REST core's refusal of the same input names the same (${got.text.slice(0, 120)})`);
  }
  // On the 2026-07-28 revision too: its server is built by the same registration.
  sentPaths.length = 0;
  calls.length = 0;
  const modern = await callOn("list_thoughts", { tpye: "task" }, true);
  assert(refusedNaming(modern, "tpye"), `a 2026-07-28 request: the same refusal (${modern.text.slice(0, 120)})`);
  // …and an argument the tool does name is still taken, and reaches the core as it was sent.
  answer = () => ok({ thoughts: [], cursor: null });
  calls.length = 0;
  await callOn("list_thoughts", { type: "task" });
  answer = () => ok({});
  assert(calls[0]?.name === "listThoughts" && (calls[0].input as { type?: unknown }).type === "task", `list_thoughts with \`type\`, which it names: taken and sent on (${JSON.stringify(calls[0]?.input)})`);
}

console.log("\n[5] A scan's job links sit under the endpoint the call came to, as server-portable's do");
{
  answer = (n) => (n === "scanThoughts" ? ok({ jobId: "job-7", status: "accepted", poll: "/jobs/job-7", stream: "/jobs/job-7/stream" }) : ok({}));
  for (const [path, base] of [["/mcp", "/mcp"], ["/", ""], ["//mcp/", "/mcp"]] as const) {
    const got = await tool("scan_thoughts", { limit: 5 }, "write-raw", path);
    assert(got.sc.poll === `${base}/jobs/job-7` && got.sc.stream === `${base}/jobs/job-7/stream`, `at ${path}: poll ${got.sc.poll}, stream ${got.sc.stream}`);
  }
  answer = () => ok({});
}

console.log("\n[6] The key refusals are the edge's: the JSON-RPC envelope for a request, a bare answer for a notification");
{
  let r = await rpc("tools/list", {});
  assert(r.status === 200 && (r.body?.error as { code?: number } | undefined)?.code === -32001, `no key: the -32001 envelope (${JSON.stringify(r.body)})`);
  r = await rpc("tools/list", {}, "wrong");
  assert(r.status === 200 && (r.body?.error as { code?: number } | undefined)?.code === -32001, "a wrong key: the same");
  r = await rpc("tools/list", {}, "fwd-raw");
  assert(r.status === 200 && (r.body?.error as { code?: number } | undefined)?.code === -32001, "a forwarder key alone: the same, no tool list");
  r = await rpc("notifications/initialized", {}, "wrong", { notification: true });
  assert(r.status === 202 && r.body === null, `a notification with a wrong key: 202, no body (${r.status})`);
  identity = { status: "revoked", agentId: "agent-1", revokedAt: "2026-10-05T00:00:00Z", reason: null };
  r = await rpc("tools/list", {}, "write-raw");
  assert((r.body?.error as { message?: string } | undefined)?.message === REVOKED_MESSAGE, "a revoked key: the revocation's own words");
  identity = { status: "busy" } as AgentOutcome;
  r = await rpc("tools/list", {}, "write-raw");
  assert((r.body?.error as { code?: number; message?: string } | undefined)?.code === -32003 && (r.body?.error as { message?: string }).message === BUSY_MESSAGE && r.headers.get("retry-after") === "2", "a busy registry: -32003, Retry-After 2");
  r = await rpc("notifications/initialized", {}, "write-raw", { notification: true });
  assert(r.status === 503 && r.headers.get("retry-after") === "2", `…and a notification then: 503, Retry-After (${r.status})`);
  identity = { status: "ok", agentId: "agent-1" };
  // This server's own forwarder refused: a misconfiguration, a fault — never a caller's refusal.
  const misconfigured = createMcpApp({ rest: createRestClient({ baseUrl: "http://api.ob1.internal", fetch: (req) => Promise.resolve(restApp.fetch(req)), forwarderKey: "not-a-forwarder" }), edge: () => ({ configured: false, origin: null }) });
  const m = await misconfigured.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "x-brain-key": "write-raw", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" }));
  assert(m.status === 500, `a forwarder key the REST core refuses: a 500, not the caller's -32001 (${m.status})`);
}

console.log("\n[7] /health: liveness, and the brain's record for a key that may read it");
{
  const record = { version: "1.0.0", store: "sql" };
  answer = () => record;
  const health = async (key?: string, method = "GET") => {
    const r = await app.fetch(new Request("http://mcp/mcp/health", { method, headers: key ? { "x-brain-key": key } : {} }));
    return { status: r.status, text: await r.text() };
  };
  let h = await health();
  assert(h.status === 200 && h.text === "ok", "no key: ok");
  h = await health("read-raw");
  const body = JSON.parse(h.text) as Record<string, unknown>;
  assert(h.status === 200 && body.version === "1.0.0" && same(body.oauth, { configured: false, origin: null, advertised: false }), `a read key: the record, the edge's view beside it (${h.text})`);
  for (const key of ["cap-raw", "wrong", "fwd-raw"]) {
    h = await health(key);
    assert(h.text === "ok", `${key}: ok`);
  }
  calls.length = 0;
  h = await health("read-raw", "HEAD");
  assert(h.status === 200 && h.text === "" && !calls.some((c) => c.name === "brainInfo"), `a keyed HEAD: 200, no body, nothing read for it (${calls.map((c) => c.name).join(",") || "nothing"})`);
  answer = () => ok({});
}

console.log("\n[8] The keyed mirrors and the job routes answer as index.ts's");
{
  answer = (n) => (n === "workerStatus" ? ok({ pools: [{ workType: "w", pending: 1 }] }) : n === "runWorker" ? refuse({ code: "REFUSED_EMPTY_WORK_TYPE", retryable: false }) : ok({}));
  let r = await app.fetch(new Request("http://mcp/worker-status", { headers: { "x-brain-key": "read-raw" } }));
  assert(r.status === 200 && same(await r.json(), [{ workType: "w", pending: 1 }]), "GET /worker-status: the bare rows");
  r = await app.fetch(new Request("http://mcp/worker-status", { headers: { "x-brain-key": "cap-raw" } }));
  assert(r.status === 200 && (await r.text()) === "ok", "…a capture key is shown ok");
  r = await app.fetch(new Request("http://mcp/worker-run", { method: "POST", headers: { "x-brain-key": "write-raw", "content-type": "application/json" }, body: JSON.stringify({ work_type: 5 }) }));
  const run = await r.json() as Record<string, unknown>;
  assert(r.status === 400 && same(run, { error: MIRROR_WORDS.run_worker.REFUSED_EMPTY_WORK_TYPE, code: "REFUSED_EMPTY_WORK_TYPE" }), `POST /worker-run with a work type that is no string: its words, a 400 (${JSON.stringify(run)})`);
  r = await app.fetch(new Request("http://mcp/worker-run", { method: "POST", headers: { "x-brain-key": "read-raw" }, body: "{}" }));
  assert(r.status === 200 && (await r.text()) === "ok", "…a read key is shown ok");
  answer = (n) => (n === "jobStatus" ? ok({ jobId: "job-7", kind: "scan", status: "succeeded" }) : ok({}));
  r = await app.fetch(new Request("http://mcp/mcp/jobs/job-7", { headers: { "x-brain-key": "read-raw" } }));
  assert(r.status === 200 && same(await r.json(), { jobId: "job-7", kind: "scan", status: "succeeded" }), "GET /mcp/jobs/<id>: the job's state");
  answer = (n) => (n === "jobStatus" ? refuse({ code: "NOT_FOUND", retryable: false, id: "job-8" }) : ok({}));
  r = await app.fetch(new Request("http://mcp/mcp/jobs/job-8", { headers: { "x-brain-key": "read-raw" } }));
  assert(r.status === 404 && same(await r.json(), { error: "not found" }), "an unknown job: 404 not found");
  r = await app.fetch(new Request("http://mcp/mcp/jobs/job-8/stream", { headers: { "x-brain-key": "read-raw" } }));
  assert(r.status === 404, `an unknown job's stream: 404 (${r.status})`);
  answer = () => ok({});
}

console.log("\n[8a] A worker mirror's body (SMD-4461): one that is there and no JSON object is refused REFUSED_MIRROR_BODY, the REST core not asked; an object reaches it as given; none or white space alone is none, as before; a read cut by its client or the stop asks nothing");
{
  const { useRequestLog } = await import("../server-portable/telemetry.ts");
  const said: string[] = [];
  const before = useRequestLog((l) => said.push(l));
  const lastLine = () => JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
  const stopping = { cut: false, drainEnded: false };
  const mirrorApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, stop: stopping });
  const MIRRORS = [["/worker-run", "runWorker"], ["/worker-retry-failed", "retryFailed"], ["/worker-release-leases", "releaseStaleLeases"]] as const;
  const post = (path: string, init: { body?: BodyInit; signal?: AbortSignal } = {}) =>
    mirrorApp.fetch(new Request(`http://mcp${path}`, { method: "POST", headers: { "x-brain-key": "write-raw", "content-type": "application/json" }, ...init, ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit));
  const asked = (op: string) => calls.filter((c) => c.name === op).map((c) => c.input);
  try {
    answer = () => ok({});
    // Present and no JSON object: refused in its own words, the REST core not asked, the line `refused` with the code.
    for (const [path, op] of MIRRORS) {
      for (const [what, body] of [["truncated JSON", '{"work_type": "embed", "limit": 5'], ["an array", "[1]"], ["a string", '"embed"'], ["null", "null"], ["a number", "5"], ["text that is no JSON", "work_type=embed"]] as const) {
        calls.length = 0;
        const r = await post(path, { body });
        const got = await r.json() as Record<string, unknown>;
        const line = lastLine();
        assert(r.status === 400 && same(got, { error: MIRROR_BODY_WORDS, code: MIRROR_BODY_CODE }) && asked(op).length === 0 && line.outcome === "refused" && line.code === MIRROR_BODY_CODE && line.route === path && line.status === 400,
          `${path} sent ${what}: 400 ${MIRROR_BODY_CODE}, the REST core not asked, its line \`refused\` with the code (${r.status} ${JSON.stringify(got)}; ${asked(op).length} asked; ${said.at(-1)})`);
      }
    }
    // A well-formed body: the REST core asked with it as given.
    const given: [string, string, Record<string, unknown>][] = [
      ["/worker-run", "runWorker", { work_type: "embed", dry_run: true, limit: 5 }],
      ["/worker-retry-failed", "retryFailed", { work_type: "embed" }],
      ["/worker-release-leases", "releaseStaleLeases", { work_type: "embed", worker_id: "w-1", include_live: true }],
    ];
    for (const [path, op, body] of given) {
      calls.length = 0;
      const r = await post(path, { body: JSON.stringify(body) });
      await r.text();
      assert(r.status === 200 && same(asked(op), [body]) && lastLine().outcome === "ok", `${path} sent ${JSON.stringify(body)}: the REST core asked with it as given (${r.status}; ${JSON.stringify(asked(op))})`);
    }
    // …behind one byte-order mark, as the runtime's json() read it.
    calls.length = 0;
    const marked = await post("/worker-run", { body: String.fromCharCode(0xfeff) + JSON.stringify({ work_type: "embed", dry_run: true }) });
    await marked.text();
    assert(marked.status === 200 && same(asked("runWorker"), [{ work_type: "embed", dry_run: true }]), `/worker-run sent an object behind a byte-order mark: asked with it (${marked.status}; ${JSON.stringify(asked("runWorker"))})`);
    // No body, an empty one, or white space alone: none, as it always was — release-leases' every pool, the others' empty work type.
    const empty: [string, string, Record<string, unknown>][] = [
      ["/worker-run", "runWorker", { work_type: "", dry_run: false }],
      ["/worker-retry-failed", "retryFailed", { work_type: "" }],
      ["/worker-release-leases", "releaseStaleLeases", { include_live: false }],
    ];
    for (const [path, op, input] of empty) {
      for (const [what, body] of [["no body", undefined], ["an empty body", ""], ["white space alone", " \n\t "]] as const) {
        calls.length = 0;
        const r = await post(path, body === undefined ? {} : { body });
        await r.text();
        assert(r.status === 200 && same(asked(op), [input]), `${path} sent ${what}: none, the REST core asked as before (${r.status}; ${JSON.stringify(asked(op))})`);
      }
    }
    // A read that fails: refused, the REST core not asked.
    const cutStream = (cut: (ctl: ReadableStreamDefaultController<Uint8Array>) => void) => new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(new TextEncoder().encode('{"work_type": "em')); cut(ctl); } });
    for (const [path, op] of MIRRORS) {
      calls.length = 0;
      const r = await post(path, { body: cutStream((ctl) => ctl.error(new Error("the read failed"))) });
      const got = await r.json().catch(() => null) as Record<string, unknown> | null;
      assert(r.status === 400 && got?.code === MIRROR_BODY_CODE && asked(op).length === 0 && lastLine().outcome === "refused" && lastLine().code === MIRROR_BODY_CODE,
        `${path} whose body's read fails: 400 ${MIRROR_BODY_CODE}, the REST core not asked (${r.status}; ${asked(op).length} asked; ${said.at(-1)})`);
    }
    // Cut mid-upload by its client going: nothing asked, the line `abandoned`.
    for (const [path, op] of MIRRORS) {
      calls.length = 0;
      const leaving = new AbortController();
      const r = await post(path, { signal: leaving.signal, body: cutStream((ctl) => queueMicrotask(() => { leaving.abort(); ctl.error(new Error("the client went")); })) });
      await r.text().catch(() => "");
      assert(asked(op).length === 0 && lastLine().outcome === "abandoned" && lastLine().route === path, `${path} whose client goes mid-upload: the REST core not asked, its line \`abandoned\` (${r.status}; ${asked(op).length} asked; ${said.at(-1)})`);
    }
    // …and by the server's stop: nothing asked, the line `cut`. A body cut to nothing is not read as none.
    for (const [path, op] of MIRRORS) {
      for (const [what, stream] of [
        ["part of an object", () => cutStream((ctl) => queueMicrotask(() => { stopping.cut = true; ctl.error(new Error("the stop closed it")); }))],
        ["nothing of it", () => new ReadableStream<Uint8Array>({ start(ctl) { queueMicrotask(() => { stopping.cut = true; ctl.close(); }); } })],
      ] as const) {
        calls.length = 0;
        stopping.cut = false;
        const r = await post(path, { body: stream() });
        await r.text().catch(() => "");
        stopping.cut = false;
        assert(asked(op).length === 0 && lastLine().outcome === "cut" && lastLine().route === path, `${path} cut by the stop with ${what} read: the REST core not asked, its line \`cut\` (${r.status}; ${asked(op).length} asked; ${said.at(-1)})`);
      }
    }
  } finally {
    stopping.cut = false;
    useRequestLog(before);
    answer = () => ok({});
  }
}

console.log("\n[8b] Review pass 1: a capture key's capture, a reply that cannot be said, the tools' order, /health's first key, the mirrors' deadline, a job poll's fault");
{
  // The session hook's own path: a capture key's capture is said as in-process — the REST core hands the forwarder the whole value.
  const captured = {
    id: "00000000-0000-4000-8000-0000000000aa", reader: false, tags: { type: "idea", topics: ["rest"], people: ["Ann"], action_items: ["do x"] }, chunks: 0, contextFailures: 0, headWindow: null, recapture: null,
    embeddings: { allowed: true, reason: "allowed" }, chat: { allowed: true, reason: "allowed", base: "http://ollama:11434/v1" },
  };
  answer = (n) => (n === "capture" ? ok(captured) : ok({}));
  for (const key of ["cap-raw", "write-raw"]) {
    const got = await tool("capture_thought", { content: "Session summary", source: "claude-code" }, key);
    const want = say.renderCapture(ok(captured) as never);
    assert(!got.isError && expectReply(got, want), `${key}: the capture said as in-process (${got.text.slice(0, 70)})`);
  }
  // A capture saved without its vector because the provider did not answer (SMD-2888): the forwarded value says it as in-process, for both keys.
  // Each key with its own value, as the REST core hands it: a capture key's (reader false), a write key's (reader true, existed false).
  const vf = { reason: "provider_unreachable", detail: "the connection was refused", base: "http://ollama:11434/v1" };
  for (const [key, away, words] of [
    ["cap-raw", { ...captured, vectorFailed: vf }, /the embedding provider was unavailable\./],
    ["write-raw", { ...captured, reader: true, existed: false, vectorFailed: vf }, /saved WITHOUT a vector — the embedding provider at http:\/\/ollama:11434\/v1 was unavailable \(the connection was refused\)/],
  ] as const) {
    answer = (n) => (n === "capture" ? ok(away) : ok({}));
    const got = await tool("capture_thought", { content: "Session summary", source: "claude-code" }, key);
    const want = say.renderCapture(ok(away) as never);
    assert(!got.isError && expectReply(got, want) && words.test(got.text) && got.sc.vectorFailed === "provider_unreachable",
      `${key}: a capture saved without its vector said as in-process (${got.text.split("\n\n").find((p) => /vector/.test(p))?.slice(0, 90)})`);
  }
  // A search answered without a vector because the provider did not answer (SMD-2891): the forwarded value says it as in-process — the header and word, and the compat search's note and field.
  const hitless = { query: "plain words", preferCurrent: false, hits: [], facts: { needles: [], needleCounts: [], commonNeedles: [], literalOnly: null }, window: null, vectorFailed: vf };
  answer = (n) => (n === "searchThoughts" ? ok(hitless) : ok({}));
  const st = await tool("search_thoughts", { query: "plain words" }, "write-raw");
  assert(!st.isError && expectReply(st, say.renderSearchThoughts(ok(hitless) as never, false)) && /^No thoughts found matching "plain words"\. Semantic search is unavailable — the embedding provider at http:\/\/ollama:11434\/v1 failed/.test(st.text) && st.sc.vectorFailed === "provider_unreachable",
    `search_thoughts answered without a vector said as in-process (${st.text.slice(0, 120)})`);
  const literal = { results: [{ id: "00000000-0000-4000-8000-0000000000ab", title: "SMD-1 names it", url: "u", trust: undefined }], vectorFailed: vf };
  answer = (n) => (n === "search" ? ok(literal) : ok({}));
  const compat = await tool("search", { query: "SMD-1" }, "write-raw");
  assert(!compat.isError && expectReply(compat, say.renderSearch(ok(literal) as never)) && /"note":"Semantic search is unavailable/.test(compat.text) && compat.text.includes("[exact match — semantic search unavailable] SMD-1 names it") && compat.sc.vectorFailed === "provider_unreachable",
    `search answered without a vector said as in-process, its note and field (${compat.text.slice(0, 160)})`);
  // An empty compat answer without a vector is refused (review pass 4); the forwarder carries the refusal whole and says it as in-process.
  const unavailable = { code: "EMBEDDING_PROVIDER_UNAVAILABLE", retryable: true, ...vf, matched: "literals", needles: [], commonNeedles: ["COMMON-1"] } as const;
  answer = (n) => (n === "search" ? { ok: false, refusal: unavailable } as never : ok({}));
  const emptyCompat = await tool("search", { query: "COMMON-1" }, "write-raw");
  assert(emptyCompat.isError && expectReply(emptyCompat, say.renderSearch({ ok: false, refusal: unavailable } as never)) && emptyCompat.sc.code === "EMBEDDING_PROVIDER_UNAVAILABLE" && /Too common to match exactly .*: COMMON-1/.test(emptyCompat.text),
    `an empty search answered without a vector: refused, said as in-process (${emptyCompat.text.slice(-120)})`);
  // The brain's embedding provider refusing its key (SMD-2892): carried whole and said as in-process, and its line ends
  // as an error, not a refusal, so the fault panels keep a refused key (review pass 1).
  {
    const { useRequestLog } = await import("../server-portable/telemetry.ts");
    const lines: string[] = [];
    const before = useRequestLog((l) => lines.push(l));
    try {
      const keyless = { code: "EMBEDDING_PROVIDER_ERROR", retryable: false, reason: "provider_401", detail: "it answered 401 (its credential was refused)", status: 401, setting: "OB1_LLM_BASE_URL", base: "http://ollama:11434/v1" } as const;
      answer = (n) => (n === "searchThoughts" ? { ok: false, refusal: keyless } as never : ok({}));
      const refusedSt = await tool("search_thoughts", { query: "plain words" }, "write-raw");
      const line = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.door === "mcp" && l.tool === "search_thoughts");
      assert(refusedSt.isError && expectReply(refusedSt, say.renderSearchThoughts({ ok: false, refusal: keyless } as never, false)) && refusedSt.sc.code === "EMBEDDING_PROVIDER_ERROR"
        && line?.outcome === "error" && line?.code === "EMBEDDING_PROVIDER_ERROR",
        `an EMBEDDING_PROVIDER_ERROR said as in-process, its line \`error\` (${refusedSt.text.slice(0, 100)}; ${JSON.stringify(line)})`);
    } finally {
      useRequestLog(before);
    }
  }
  // A value render.ts cannot say is the tool's fault, coded, as index.ts's run catches it — never the SDK's uncoded error.
  answer = (n) => (n === "thoughtStats" ? ok({}) : ok({}));
  const unsayable = await tool("thought_stats", {});
  assert(unsayable.isError && unsayable.sc.code === "FAILED" && unsayable.text.startsWith("Error: "), `a value that does not render: FAILED, coded (${JSON.stringify(unsayable.sc).slice(0, 80)})`);
  answer = () => ok({});
  // tools/list in index.ts's registration order.
  const order = ["search", "fetch", "search_thoughts", "search_thoughts_keyword", "list_thoughts", "thread", "relations", "thought_entities", "entity", "list_entities", "entity_counts", "entity_path", "list_supersession_proposals", "list_settled_parts", "thought_stats", "thought_changes", "list_thought_ids", "list_logged_searches", "worker_status", "task_status", "brain_info", "capture_thought", "update_thought", "delete_thought", "forget_thought", "reset_capture_stamp", "append_thought_evidence", "record_thought_mentions", "review_supersession_proposal", "review_settled_part", "retry_failed", "release_stale_leases", "run_worker", "claim_work", "renew_claim", "release_claim", "list_claims", "claimed_neighbours", "set_claim_waiting", "review_list", "set_work_claim_cap", "release_holder_claims", "end_listen_streams", "set_subject_repo", "set_priority", "clear_priority", "set_priority_weights", "priority_history", "list_priority_findings", "review_priority_finding", "open_item", "update_item", "set_item_status", "propose_item_close", "decide_item_close", "item_history", "list_items", "capture_deliverable", "verify_deliverable", "deliverable_history", "approve_ticket", "withdraw_ticket_approval", "ticket_approvals", "record_ticket_text", "withdraw_ticket_text", "ticket_text_provenance", "validity", "revalidate", "thought_support", "thought_dependents", "thought_upstreams", "withdraw_upstream", "thought_impact", "agenda", "plan_context", "job_status", "scan_thoughts"];
  type ListedTool = { name: string; annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean; destructiveHint?: boolean } };
  const tools = ((await rpc("tools/list", {}, "write-raw")).body?.result as { tools?: ListedTool[] } | undefined)?.tools ?? [];
  const listed = tools.map((t) => t.name);
  assert(same(listed, order), `tools/list in index.ts's order (${listed.slice(0, 4).join(",")}…)`);
  // The priority review's findings (SMD-3671 PR 2): the list a read, the decision a write a second call is refused, and a read key sees the list alone.
  const findingTools = Object.fromEntries(tools.filter((t) => /priority_finding/.test(t.name)).map((t) => [t.name, t.annotations]));
  const readerSees = namesIn((await rpc("tools/list", {}, "read-raw")).body).filter((n) => /priority_finding/.test(n));
  assert(findingTools.list_priority_findings?.readOnlyHint === true && findingTools.review_priority_finding?.readOnlyHint === false
      && findingTools.review_priority_finding?.idempotentHint === false && findingTools.review_priority_finding?.destructiveHint === false && same(readerSees, ["list_priority_findings"]),
    `list_priority_findings read-only, review_priority_finding a write neither idempotent nor destructive; a read key lists the first alone (${JSON.stringify(findingTools)} ${readerSees.join(",")})`);
  // /health decided by the first key the REST core knows, as index.ts authenticates the first.
  const record = { version: "1.0.0", store: "sql" };
  answer = () => record;
  const health = async (headers: Record<string, string>, query = "") => (await app.fetch(new Request(`http://mcp/mcp/health${query}`, { headers }))).text();
  assert((await health({ "x-brain-key": "cap-raw" }, "?key=read-raw")) === "ok", "a capture key before a read key: ok, as the first key decides");
  assert(JSON.parse(await health({ "x-brain-key": "read-raw" }, "?key=cap-raw")).version === "1.0.0", "…and a read key first: the record");
  assert(JSON.parse(await health({ "x-brain-key": "wrong" }, "?key=read-raw")).version === "1.0.0", "…and a key the core does not know passes to the next");
  answer = () => ok({});
  // A mirror's key check held to the health deadline: the registry silent, ok at it.
  let release: () => void = () => {};
  resolveGate = new Promise<void>((done) => { release = done; });
  const t0 = performance.now();
  // Raced against a deadline of its own, so a check with no bound fails here rather than hanging the suite.
  const silent = await Promise.race([
    Promise.resolve(app.fetch(new Request("http://mcp/worker-status", { headers: { "x-brain-key": "read-raw" } }))),
    Bun.sleep(6_000).then(() => new Response("no answer within 6 s", { status: 599 })),
  ]);
  const took = performance.now() - t0;
  const silentText = await silent.text();
  release();
  resolveGate = null;
  assert(silent.status === 200 && silentText === "ok" && took >= 2_400 && took < 4_000, `a mirror with the registry silent: ok at the deadline (${Math.round(took)} ms)`);
  // A job poll's fault is a fault, not "not found", which a poller gives up on.
  answer = (n) => { if (n === "jobStatus") throw new Error("the durable job store is away"); return ok({}); };
  const poll = await app.fetch(new Request("http://mcp/mcp/jobs/job-7", { headers: { "x-brain-key": "read-raw" } }));
  assert(poll.status === 500, `a job poll whose read faults: 500, not 404 (${poll.status})`);
  answer = () => ok({});
}

console.log("\n[8c] Review pass 2: /health's one deadline, a job stream's answers, a misconfigured forwarder said once");
{
  // A registry that answers each lookup in 1.5 s: the key's standing and the record asked together, as index.ts starts
  // its read with the registry's check, so the record comes at about 1.5 s, not 3 (PR 4b review pass 3: one after the
  // other, they ran past the deadline together); past the deadline, one deadline over both answers `ok` at it.
  answer = () => ({ version: "1.0.0" });
  resolveDelayMs = 1_500;
  let t0 = performance.now();
  const slow = await app.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "read-raw" } }));
  let took = performance.now() - t0;
  const slowText = await slow.text();
  assert(slowText.includes('"version":"1.0.0"') && took < 2_200, `a registry at 1.5 s: /health's record, the key's check and the read together (${Math.round(took)} ms, ${slowText.slice(0, 30)})`);
  // A key the core does not know before the one that decides: its record asked from the start too (review pass 4).
  t0 = performance.now();
  const second = await app.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "bogus-raw", "x-access-key": "read-raw" } }));
  took = performance.now() - t0;
  const secondText = await second.text();
  assert(secondText.includes('"version":"1.0.0"') && took < 2_200, `an unknown key before a read key, the registry at 1.5 s: the read key's record, asked from the start (${Math.round(took)} ms, ${secondText.slice(0, 30)})`);
  resolveDelayMs = 2_700;
  t0 = performance.now();
  const past = await app.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "read-raw" } }));
  took = performance.now() - t0;
  const pastText = await past.text();
  resolveDelayMs = 0;
  answer = () => ok({});
  assert(pastText === "ok" && took < 2_900, `a registry past the deadline: /health answers ok within its one deadline (${Math.round(took)} ms, ${pastText.slice(0, 30)})`);
  // A job stream's answers from the REST core, each as index.ts answers it.
  const streamApp = (status: number) => createMcpApp({
    rest: createRestClient({
      baseUrl: "http://api.ob1.internal",
      forwarderKey: "fwd-raw",
      fetch: async (req) => new URL(req.url).pathname.endsWith("/whoami")
        ? Response.json({ name: "chatgpt", scope: "read", operations: ["job_status"] })
        : new Response(JSON.stringify({ code: status === 404 ? "NOT_FOUND" : status === 503 ? "BUSY" : "FAILED" }), { status, headers: { "content-type": "application/json" } }),
    }),
    edge: () => ({ configured: false, origin: null }),
  });
  const streamed = async (status: number) => {
    const r = await streamApp(status).fetch(new Request("http://mcp/mcp/jobs/job-7/stream", { headers: { "x-brain-key": "read-raw" } }));
    return { status: r.status, text: await r.text() };
  };
  const [missing, fault, busy] = [await streamed(404), await streamed(500), await streamed(503)];
  assert(missing.status === 404 && JSON.parse(missing.text).error === "not found", "a job not there: its stream 404, not found");
  assert(fault.status === 500, `a job stream the REST core faults on: 500, not "not found" (${fault.status})`);
  assert(busy.status === 200 && busy.text === "ok", `a stream the registry is busy on: ok, as index.ts's busy key is shown (${busy.status} ${busy.text})`);
  // This server's forwarder refused: /health and the mirrors show ok, and the log says why, once.
  const lines: string[] = [];
  const misconfigured = createMcpApp({ rest: createRestClient({ baseUrl: "http://api.ob1.internal", fetch: (req) => Promise.resolve(restApp.fetch(req)), forwarderKey: "not-a-forwarder" }), edge: () => ({ configured: false, origin: null }), warn: (l) => lines.push(l) });
  for (const path of ["/mcp/health", "/worker-status", "/mcp/health"]) await (await misconfigured.fetch(new Request(`http://mcp${path}`, { headers: { "x-brain-key": "read-raw" } }))).text();
  assert(lines.length === 1 && /forwarder/.test(lines[0]), `a forwarder the REST core refuses: one line, naming it, however often asked (${lines.length}: ${lines[0]?.slice(0, 80)})`);
}

console.log("\n[8d] Review pass 3: the forwarder's busy key, the registry busy mid-call, one line for a route's throw, the entry's idle timeout and its refusal of a base");
{
  // A REST core whose answers this test writes: whoami, then the call.
  const scripted = (whoami: () => Response, call: () => Response, lines?: string[]) => createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => (new URL(req.url).pathname.endsWith("/whoami") ? whoami() : call()) }),
    edge: () => ({ configured: false, origin: null }),
    warn: (l) => lines?.push(l),
  });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const reader = () => json(200, { name: "chatgpt", scope: "read", operations: ["worker_status", "job_status", "thought_stats"] });
  // The registry busy on this server's own key: busy, -32003 and Retry-After, as on a caller's — not a misconfiguration's 500.
  const fwdBusy = scripted(() => json(503, { code: "BUSY", retryable: true, credential: "forwarder" }), () => json(200, {}));
  const r = await fwdBusy.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "x-brain-key": "read-raw", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }));
  const rBody = await r.json() as { error?: { code?: number } };
  assert(r.status === 200 && rBody.error?.code === -32003 && r.headers.get("retry-after") === "2", `the forwarder's key busy: -32003 with Retry-After (${r.status} ${JSON.stringify(rBody)})`);
  // The registry busy between the key's check and the call: ok, as index.ts shows a busy key.
  const midBusy = scripted(reader, () => json(503, { code: "BUSY", retryable: true }));
  for (const path of ["/worker-status", "/mcp/jobs/job-7"]) {
    const m = await midBusy.fetch(new Request(`http://mcp${path}`, { headers: { "x-brain-key": "read-raw" } }));
    assert(m.status === 200 && (await m.text()) === "ok", `${path} with the registry busy mid-call: ok (${m.status})`);
  }
  const run = await scripted(() => json(200, { name: "laptop", scope: "write", operations: ["run_worker"] }), () => json(503, { code: "BUSY", retryable: true })).fetch(new Request("http://mcp/worker-run", { method: "POST", headers: { "x-brain-key": "write-raw" }, body: "{}" }));
  assert(run.status === 200 && (await run.text()) === "ok", "…and a worker POST: ok");
  // A route's throw: Hono's 500 and one line, however often, not a stack per request.
  const lines: string[] = [];
  const broken = scripted(() => json(401, { code: "UNAUTHORIZED", credential: "forwarder" }), () => json(200, {}), lines);
  const statuses: number[] = [];
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  for (let i = 0; i < 3; i++) statuses.push((await broken.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "x-brain-key": "read-raw", "content-type": "application/json" }, body: "{}" }))).status);
  console.error = originalError;
  assert(same(statuses, [500, 500, 500]) && lines.length === 1 && /forwarder/.test(lines[0]) && errors.length === 0, `a forwarder refused at the endpoint: three 500s, one line, no stack (${statuses}; ${lines.length} lines, ${errors.length} errors)`);
  // A route's throw is said as a route's, with the REST core's address (review pass 4).
  const named: string[] = [];
  // A REST core that answers whoami 500: a route's throw, said as the route's (a forwarder refused is said as the misconfiguration, review pass 6 of PR 4b).
  const brokenNamed = createMcpApp({ rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async () => json(500, { code: "FAILED", message: "the registry threw" }) }), edge: () => ({ configured: false, origin: null }), warn: (l) => named.push(l), restUrl: "http://api.test:8000" });
  await (await brokenNamed.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "x-brain-key": "read-raw", "content-type": "application/json" }, body: "{}" }))).text();
  assert(named.length === 1 && named[0].includes("POST a route failed") && named[0].includes("(REST core at http://api.test:8000)"), `a route's throw: named as a route's, the REST core's address beside it (${named[0]?.slice(0, 90)})`);
  // A client gone while its key is asked: the abandoned line's, not a fault line (review pass 4).
  const quiet: string[] = [];
  let releaseWhoami: () => void = () => {};
  const held = new Promise<void>((done) => { releaseWhoami = done; });
  const slowWhoami = createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => { await held; if (req.signal.aborted) throw req.signal.reason; return reader(); } }),
    edge: () => ({ configured: false, origin: null }),
    warn: (l) => quiet.push(l),
  });
  const leaving = new AbortController();
  const pendingAnswer = slowWhoami.fetch(new Request("http://mcp/mcp", { method: "POST", signal: leaving.signal, headers: { "x-brain-key": "read-raw", "content-type": "application/json" }, body: "{}" }));
  await Bun.sleep(20);
  leaving.abort();
  releaseWhoami();
  await Promise.resolve(pendingAnswer).catch(() => null);
  assert(!quiet.some((l) => /failed|could not be found/.test(l)), `a client gone during whoami: no fault line (${quiet.join(" | ") || "none"})`);
  // The entry: Bun's longest idle timeout — its 10 s default cuts a GET whose handler has not answered — and a base it cannot serve refused in words.
  const entry = (await import("./index.ts")).default as { idleTimeout?: number };
  assert(entry.idleTimeout === 255, `the entry's idle timeout is Bun's ceiling (${entry.idleTimeout})`);
  const badBase = atCut.child(Bun.spawn(["bun", "index.ts"], { cwd: import.meta.dir, env: { ...process.env, OB1_FORWARDER_KEY: "x".repeat(64), OB1_REST_URL: "http://api?x=1" }, stdout: "pipe", stderr: "pipe" }));
  const code = await badBase.exited;
  const said = await new Response(badBase.stderr).text();
  assert(code === 2 && /OB1_REST_URL/.test(said) && !/\n\s+at /.test(said), `a base the client refuses: exit 2, in words, no stack (${code}: ${said.trim().slice(0, 80)})`);
  const withPassword = atCut.child(Bun.spawn(["bun", "index.ts"], { cwd: import.meta.dir, env: { ...process.env, OB1_FORWARDER_KEY: "x".repeat(64), OB1_REST_URL: "http://svc:hunter2pass@api" }, stdout: "pipe", stderr: "pipe" }));
  const pwCode = await withPassword.exited;
  const pwSaid = await new Response(withPassword.stderr).text();
  assert(pwCode === 2 && !pwSaid.includes("hunter2pass") && /credentials/.test(pwSaid), `a base carrying credentials: refused without printing them (${pwSaid.trim().slice(0, 90)})`);
  // Imported, not run, the entry leaves a bad base to its importer: a throw, never the importer's exit 2 (review pass 4).
  const imported = atCut.child(Bun.spawn(["bun", "-e", "await import('./index.ts').catch((e) => { console.log('threw: ' + e.message.slice(0, 40)); process.exit(0); })"], { cwd: import.meta.dir, env: { ...process.env, OB1_FORWARDER_KEY: "x".repeat(64), OB1_REST_URL: "http://api?x=1" }, stdout: "pipe", stderr: "pipe" }));
  const impCode = await imported.exited;
  const impSaid = await new Response(imported.stdout).text();
  assert(impCode === 0 && impSaid.startsWith("threw: "), `imported with a bad base: it throws to its importer (${impCode}: ${impSaid.trim()})`);
}

console.log("\n[8e] An enabled plugin's operation: a tool where whoami names it, called on the REST core by its route, said as index.ts says it");
{
  // A plugin of the suite's own: a value, a value with a field named `refusal`, a refusal, a throw, and a write.
  let thrown = false;
  const probe = definePlugin({
    name: "probe-kit", title: "Probe", description: "The suite's own plugin.",
    operations: {
      item: operation({
        title: "An item", description: "Echoes its path field.", scope: "read", method: "GET", path: "/items/{item_id}",
        input: { item_id: z.string(), verbose: z.boolean().default(false) }, output: { item_id: z.string(), verbose: z.boolean(), refusal: z.object({ note: z.string() }).optional() },
        async handler(_ctx, input) {
          if (input.item_id === "boom") { thrown = true; throw new Error("the plugin's own fault"); }
          if (input.item_id === "gone") return pluginRefuse(404, "ITEM_GONE", { item_id: input.item_id, message: "no such item" });
          return pluginOk({ item_id: input.item_id, verbose: input.verbose, ...(input.item_id === "odd" ? { refusal: { note: "a field of its own" } } : {}) });
        },
      }),
      pin: operation({
        title: "Pin", description: "A write.", scope: "write", method: "POST", path: "/pins",
        input: { text: z.string() }, output: { pinned: z.string() },
        async handler(_ctx, input) { return pluginOk({ pinned: input.text }); },
      }),
      // Steps that would not give the same value parsed twice, or refuse their own output (review pass 2).
      shape: operation({
        title: "Shape", description: "Echoes what its steps made.", scope: "read", method: "POST", path: "/shape",
        input: { n: z.preprocess((v) => Number(v) + 1, z.number()), flag: z.stringbool(), word: z.string().overwrite((w) => `${w}!`) }, output: { n: z.number(), flag: z.boolean(), word: z.string() },
        async handler(_ctx, input) { return pluginOk({ n: input.n, flag: input.flag, word: input.word }); },
      }),
      vet: operation({
        title: "Vet", description: "An async refinement.", scope: "read", method: "POST", path: "/vet",
        input: { s: z.string().refine(async (v) => v.length > 0, "empty") }, output: { s: z.string() },
        async handler(_ctx, input) { return pluginOk({ s: input.s }); },
      }),
      tally: operation({
        title: "Tally", description: "A default a step changes.", scope: "read", method: "POST", path: "/tally",
        input: { n: z.number().default(1).transform((x) => x + 1) }, output: { n: z.number() },
        async handler(_ctx, input) { return pluginOk({ n: input.n }); },
      }),
      seek: operation({
        title: "Seek", description: "A GET's steps.", scope: "read", method: "GET", path: "/seek",
        input: { n: z.number().transform((x) => x + 1), flag: z.stringbool() }, output: { n: z.number(), flag: z.boolean() },
        async handler(_ctx, input) { return pluginOk({ n: input.n, flag: input.flag }); },
      }),
    },
  });
  const other = definePlugin({
    name: "other-kit", title: "Other", description: "A plugin the REST core runs and the MCP server was not given.",
    operations: { look: operation({ title: "Look", description: "d", scope: "read", method: "GET", path: "/look", input: {}, output: {}, async handler() { return pluginOk({}); } }) },
  });
  const restWithPlugins = createRestApp({
    core,
    init: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: [`laptop:write:${hashKey("write-raw")}`, `chatgpt:read:${hashKey("read-raw")}`, `hook:capture:${hashKey("cap-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`].join(",") }),
    resolve: async (p) => ({ status: "ok", agentId: p.scope === "forward" ? "agent-f" : "agent-1" }),
    track: (run) => run(),
    log: () => {},
    plugins: () => loadPlugins("probe-kit, other-kit", [probe, other]),
  });
  const sentPaths: string[] = [];
  const pluginRest = createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => { sentPaths.push(`${req.method} ${new URL(req.url).pathname}`); return restWithPlugins.fetch(req); } });
  const pluginWarned: string[] = [];
  const withPlugins = createMcpApp({ rest: pluginRest, plugins: () => loadPlugins("probe-kit", [probe]), edge: () => ({ configured: false, origin: null }), warn: (l) => pluginWarned.push(l) });
  const ask = async (method: string, params: unknown, key: string) =>
    (await rpc(method, params, key, { app: withPlugins })).body as { result?: Record<string, unknown>; error?: { message: string } };
  const callTool = async (name: string, args: Record<string, unknown>, key = "read-raw"): Promise<Reply> => replyIn(await ask("tools/call", { name, arguments: args }, key));

  type Listed = { name: string; annotations?: { readOnlyHint?: boolean }; outputSchema?: { properties?: Record<string, unknown> } };
  const listOf = async (key: string) => ((await ask("tools/list", {}, key)).result?.tools ?? []) as Listed[];
  const read = await listOf("read-raw");
  const names = read.map((t) => t.name);
  assert(same(names, [...names.filter((n) => !n.startsWith("probe_kit_")), "probe_kit_item", "probe_kit_shape", "probe_kit_vet", "probe_kit_tally", "probe_kit_seek"]) && names.includes("search"), `a read key: the core's tools, then its plugin operations in the manifest's order, as index.ts lists them (${names.slice(-3).join(", ")})`);
  const item = read.find((t) => t.name === "probe_kit_item");
  assert(item?.annotations?.readOnlyHint === true && item.outputSchema?.properties !== undefined && "item_id" in item.outputSchema.properties, "…with the manifest's read-only hint and output schema");
  assert(!names.includes("other_kit_look"), "a plugin the REST core runs and this server was not given: no tool here");
  await listOf("read-raw");
  assert(pluginWarned.length === 1 && pluginWarned[0].includes("other_kit_look") && pluginWarned[0].includes("OB1_PLUGINS"), `…said once in the log, naming the operation and OB1_PLUGINS (${pluginWarned.join(" | ")})`);
  assert((await listOf("write-raw")).some((t) => t.name === "probe_kit_pin") && !names.includes("probe_kit_pin"), "a write operation: a write key's tool, not a read key's");
  assert(!(await listOf("cap-raw")).some((t) => t.name.startsWith("probe_kit_")), "a capture key: no plugin tool");

  // The reply index.ts gives: renderPlugin over runOperation's own outcome, in process, the input as the SDK parses it.
  const ops = loadPlugins("probe-kit", [probe])[0].operations;
  const inProcess = async (key: string, input: Record<string, unknown>, scope: "read" | "write" = "read") => {
    const op = ops.find((o) => o.key === key)!;
    return say.renderPlugin(await runOperation(op, { core, principal: { name: "chatgpt", scope } as Principal }, await op.input.parseAsync(input)));
  };
  sentPaths.length = 0;
  let got = await callTool("probe_kit_item", { item_id: "a b", verbose: true });
  assert(expectReply(got, await inProcess("item", { item_id: "a b", verbose: true })) && sentPaths.includes("GET /v1/plugins/probe-kit/items/a%20b"),
    `a value: renderPlugin's reply, the operation called by its route (${got.text} via ${sentPaths.join(", ")})`);
  got = await callTool("probe_kit_item", { item_id: "odd" });
  assert(expectReply(got, await inProcess("item", { item_id: "odd" })) && got.sc.refusal !== undefined && !got.isError, `a value with a field named refusal: a value still (${got.text.slice(0, 80)})`);
  got = await callTool("probe_kit_item", { item_id: "gone" });
  assert(expectReply(got, await inProcess("item", { item_id: "gone" })) && got.isError,
    `a refusal: renderPlugin's, from the refusal the forwarder slot carried whole (${got.text})`);
  got = await callTool("probe_kit_item", { item_id: "boom" });
  // index.ts says a plugin's throw as say.failed of the error it caught.
  assert(thrown && expectReply(got, say.failed(new Error("the plugin's own fault"))), `a throw: the tool's fault as index.ts says it (${got.text.slice(0, 80)})`);
  // An id no URL path carries (SMD-5316): each listed plugin tool whose route has a field in its path, read from the
  // list and the loaded manifest, refused as the core's tools are — REFUSED_INPUT naming the argument, nothing sent.
  {
    const routeOf = new Map(loadPlugins("probe-kit", [probe])[0].operations.map((o) => [o.tool, o.path]));
    const pathTools = (await listOf("write-raw")).flatMap((t) => {
      const fields = [...(routeOf.get(t.name) ?? "").matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
      return fields.length ? [{ name: t.name, fields }] : [];
    });
    const wrong: string[] = [];
    for (const { name, fields } of pathTools) {
      for (const field of fields) {
        for (const bad of ["", ".", ".."]) {
          sentPaths.length = 0;
          const said = await callTool(name, { [field]: bad }, "write-raw");
          // A plugin tool's value carries the refusal's facts whole, as renderPlugin carries a plugin's REFUSED_INPUT.
          const issue = { path: field, message: `${JSON.stringify(bad)} is no value a URL path can carry` };
          const { text: _said, ...valueOf } = said.sc;
          const { text: _pluginSaid, ...pluginValue } = say.renderPlugin({ ok: false, refusal: { code: "REFUSED_INPUT", retryable: false, issues: [issue] } } as never).structuredContent;
          const refusedHere = said.isError && said.sc.code === "REFUSED_INPUT" && said.text.startsWith(`Refused: ${field}: ${issue.message}. `)
            && same(valueOf, pluginValue) && same(said.sc.issues, [issue]);
          if (!refusedHere || sentPaths.some((p) => !p.endsWith("/whoami"))) wrong.push(`${name}.${field}=${JSON.stringify(bad)}: ${said.sc.code ?? "no code"} ${said.text.slice(0, 80)}`);
        }
      }
    }
    assert(wrong.length === 0 && pathTools.some((t) => t.name === "probe_kit_item"),
      `a plugin tool with an id in its route's path, given "", "." or "..": REFUSED_INPUT naming the argument, not FAILED, nothing sent (${wrong.slice(0, 3).join(" | ") || pathTools.map((t) => t.name).join(",")})`);
  }
  // A stray argument, one the manifest's shape does not name, in a POST's body and a GET's query: refused, the SDK's
  // input refusal naming it, nothing sent, as the REST core refuses the same input (SMD-5564: it was dropped).
  {
    const direct = createRestClient({ baseUrl: "http://api.ob1.internal", fetch: async (req) => restWithPlugins.fetch(req) });
    for (const [key, args] of [["shape", { n: 1, flag: "yes", word: "a", stray: "an argument the schema does not name" }], ["seek", { n: 1, flag: "true", stray: "x" }]] as const) {
      const op = ops.find((o) => o.key === key)!;
      sentPaths.length = 0;
      got = await callTool(`probe_kit_${key}`, args);
      const sent = sentPaths.filter((p) => !p.endsWith("/whoami"));
      const overRest = await direct.callPath(op.method, op.path, args, { key: "read-raw" });
      const restBody = (overRest.body ?? {}) as { code?: unknown; issues?: { message: string }[] };
      assert(got.isError && /Input validation error/.test(got.text) && got.text.includes('Unrecognized key: "stray"') && sent.length === 0
        && overRest.status === 400 && restBody.code === "REFUSED_INPUT" && (restBody.issues ?? []).some((i) => i.message === 'Unrecognized key: "stray"'),
        `${key} with a stray argument: refused, naming it, nothing sent; the REST core refuses the same input in the same words (${got.text.slice(0, 120)}${sent.length ? `; sent ${sent.join(", ")}` : ""}; REST ${overRest.status})`);
    }
  }
  // A body behind two byte-order marks, over HTTP as a client sends it, which the SDK's decoder reads: its arguments
  // read too, the steps' value once, never the SDK's parse in their place (review pass 4: it was parsed again).
  const bomJson = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "probe_kit_shape", arguments: { n: 1, flag: "yes", word: "a" } } });
  // The route's text of such a body holds one mark: the runtime's read dropped the other. Two there is a body sent behind
  // three, which the SDK refuses, and it reads none of it either (SMD-4460: one helper reads the body for every part).
  assert(argumentsById(`\uFEFF${bomJson}`).get("1") !== undefined && argumentsById(bomJson).get("1") !== undefined && argumentsById(`\uFEFF\uFEFF${bomJson}`).size === 0,
    "argumentsById reads a body as the SDK reads the route's text of it: behind one byte-order mark or none, and not behind two");
  const served = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => withPlugins.fetch(req) });
  let bomText = "";
  try {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, ...new TextEncoder().encode(bomJson)]);
    bomText = await (await fetch(`http://127.0.0.1:${served.port}/mcp`, { method: "POST", signal: AbortSignal.timeout(5_000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw" }, body: bytes })).text();
  } finally {
    served.stop(true);
  }
  const bomMessage = firstMessage(bomText);
  assert(!(bomMessage?.result as { content?: unknown } | undefined)?.content || expectReply(replyIn(bomMessage), await inProcess("shape", { n: 1, flag: "yes", word: "a" })),
    `over HTTP behind two byte-order marks: refused as a body, or the client's arguments with the steps' value once — never their value twice (${bomText.replace(/\s+/g, " ").slice(0, 160)})`);
  for (const [key, args] of [["shape", { n: 1, flag: "yes", word: "a" }], ["seek", { n: 1, flag: "true" }]] as const) {
    got = await callTool(`probe_kit_${key}`, args);
    assert(expectReply(got, await inProcess(key, args)) && !got.isError, `${key}: a preprocess, a codec and an overwrite run once, as in process (${got.text})`);
  }
  got = await callTool("probe_kit_vet", { s: "ok" });
  assert(expectReply(got, await inProcess("vet", { s: "ok" })) && !got.isError, `an async refinement: parsed and run, as in process (review pass 3: the REST core's sync parse threw) (${got.text})`);
  // No arguments at all: read as {}, as the SDK reads them, the step run once (review pass 3: it fell back to the SDK's parse).
  const bare = replyIn(await ask("tools/call", { name: "probe_kit_tally" }, "read-raw"));
  assert(expectReply(bare, await inProcess("tally", {})), `a call with no arguments: the default's step run once, as in process (${bare.text})`);
  // Two calls of one batch under one id: refused, never run with the other's arguments (review pass 3).
  sentPaths.length = 0;
  const batch = await withPlugins.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "write-raw" }, body: JSON.stringify([
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "probe_kit_pin", arguments: { text: "A" } } },
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "probe_kit_pin", arguments: { text: "B" } } },
  ]) }));
  const batchText = await batch.text();
  assert(!sentPaths.some((path) => path.includes("/pins")) && /share the JSON-RPC id 9/.test(batchText) && !batchText.includes('"pinned"'), `a batch whose two calls share an id: both refused, neither sent (${batchText.replace(/\s+/g, " ").slice(0, 120)})`);
  got = await callTool("probe_kit_pin", { text: "hello" }, "write-raw");
  assert(expectReply(got, await inProcess("pin", { text: "hello" }, "write")) && sentPaths.includes("POST /v1/plugins/probe-kit/pins"), `a write: its body sent, its value said (${got.text})`);
  const refusedCall = await ask("tools/call", { name: "probe_kit_pin", arguments: { text: "x" } }, "read-raw");
  assert(JSON.stringify(refusedCall).includes("probe_kit_pin") && (refusedCall.error !== undefined || (refusedCall.result as { isError?: boolean })?.isError === true), "a read key calling a write operation: not its tool, refused before any call");
  {
    // The same plugin tool for a 2026-07-28 client (SMD-4345): its list and its reply, as a 2025-era client's.
    const listed = ((await rpc("tools/list", {}, "read-raw", { modern: true, app: withPlugins })).body?.result as { tools?: Listed[] } | undefined)?.tools ?? [];
    assert(same(listed, read), `a 2026-07-28 client's list holds the plugin's operations as a 2025-era client's does, each definition the same (${listed.filter((t) => t.name.startsWith("probe_kit_")).length} of the plugin's)`);
    const legacyItem = await callTool("probe_kit_item", { item_id: "a b", verbose: true });
    const modernItem = ((await rpc("tools/call", { name: "probe_kit_item", arguments: { item_id: "a b", verbose: true } }, "read-raw", { modern: true, app: withPlugins })).body?.result ?? {}) as { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; resultType?: unknown };
    assert(modernItem.content?.[0]?.text === legacyItem.text && same(modernItem.structuredContent, legacyItem.sc) && modernItem.isError !== true && modernItem.resultType === "complete" && legacyItem.text !== "",
      `…and a call of one answers a 2026-07-28 client as a 2025-era one, its raw arguments read by the call's id (${modernItem.content?.[0]?.text?.slice(0, 60)})`);
  }
  const bad = await ask("tools/call", { name: "probe_kit_item", arguments: { item_id: 7 } }, "read-raw");
  assert(JSON.stringify(bad).includes("item_id") && (bad.error !== undefined || (bad.result as { isError?: boolean })?.isError === true), "an argument its schema refuses: refused by the SDK, before any call");
  // The entry: the plugins OB1_PLUGINS names are its tools, over a REST core that runs them (PR 4a).
  const exampleRest = createRestApp({
    core,
    init: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: [`chatgpt:read:${hashKey("read-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`].join(",") }),
    resolve: async (p) => ({ status: "ok", agentId: p.scope === "forward" ? "agent-f" : "agent-1" }),
    track: (run) => run(),
    log: () => {},
    plugins: () => loadPlugins("example"),
  });
  const restServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => exampleRest.fetch(req) });
  // PORT 0: the entry binds a port no one holds and says which (SMD-3296).
  const entry = atCut.child(Bun.spawn(["bun", "index.ts"], { cwd: import.meta.dir, env: { ...process.env, PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_FORWARDER_KEY: "fwd-raw", OB1_REST_URL: `http://127.0.0.1:${restServer.port}`, OB1_PLUGINS: "example" }, stdout: "pipe", stderr: "pipe" }));
  const { port: entryPort } = await childPort(entry, 20_000);
  let entryTools: string[] = [];
  try {
    for (let i = 0; i < 100 && entryTools.length === 0; i++) {
      const r = await fetch(`http://127.0.0.1:${entryPort}/mcp`, { method: "POST", signal: AbortSignal.timeout(2_000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }).catch(() => null);
      if (r?.ok) {
        const text = await r.text();
        entryTools = namesIn(firstMessage(text));
      } else await Bun.sleep(50);
    }
  } finally {
    entry.kill();
    await entry.exited;
    restServer.stop(true);
  }
  // What the entry said, when it served no list (review pass 1: a failed start read only "none of 0").
  if (entryTools.length === 0) console.log((await new Response(entry.stderr).text()).split("\n").slice(-10).map((l) => `      ${l}`).join("\n"));
  assert(entryTools.includes("example_recent") && entryTools.includes("search"), `bun index.ts with OB1_PLUGINS=example: a read key's tools/list holds example_recent (${entryTools.filter((n) => n.startsWith("example")).join() || "none"} of ${entryTools.length})`);
  // The entry: a name that is no plugin stops it in words, as it stops the REST core (PR 4a).
  const noPlugin = atCut.child(Bun.spawn(["bun", "index.ts"], { cwd: import.meta.dir, env: { ...process.env, OB1_FORWARDER_KEY: "x".repeat(64), OB1_PLUGINS: "no-such-plugin" }, stdout: "pipe", stderr: "pipe" }));
  const npCode = await noPlugin.exited;
  const npSaid = await new Response(noPlugin.stderr).text();
  assert(npCode === 2 && /OB1_PLUGINS/.test(npSaid) && /no-such-plugin/.test(npSaid) && !/\n\s+at /.test(npSaid), `OB1_PLUGINS naming no plugin: exit 2, in words (${npCode}: ${npSaid.trim().slice(0, 90)})`);
}

console.log("\n[8e2] A keyed route's line (review passes 1 to 3 of PR 4b): a fault is `error` FAILED, not a key refused; a keyed HEAD asks the REST core nothing, a keyless one at a mirror is `refused`");
{
  const { useRequestLog } = await import("../server-portable/telemetry.ts");
  const said: string[] = [];
  const before = useRequestLog((l) => said.push(l));
  let sent = 0;
  let healthDown = false;
  let turnedAfterWhoami = false;
  let afterWhoami: Record<string, unknown> | null = null;
  let healthBody: string | null = null;
  const healthAsked: string[] = [];
  const countingWarned: string[] = [];
  const counting = createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => {
      sent++;
      const path = new URL(req.url).pathname;
      if (path === "/health") healthAsked.push(req.headers.get("x-brain-key") ?? "?");
      if (restDown || (healthDown && path === "/health")) throw new TypeError("fetch failed: connection refused");
      // A streamed body, as a socket's is: one a cancel disturbs, where a string's survives it.
      const streamed = (body: unknown) => new Response(new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode(JSON.stringify(body))); ctl.close(); } }), { status: 401, headers: { "content-type": "application/json" } });
      if (turnedAfterWhoami && path !== "/v1/whoami") return streamed({ code: "REVOKED" });
      if (afterWhoami && path !== "/v1/whoami") return streamed(afterWhoami);
      if (healthBody !== null && path === "/health") return new Response(healthBody, { status: 200, headers: { "content-type": "application/json" } });
      return restApp.fetch(req);
    } }),
    edge: () => ({ configured: false, origin: null }),
    warn: (l) => countingWarned.push(l),
  });
  try {
    restDown = true;
    const r = await counting.fetch(new Request("http://mcp/worker-status", { headers: { "x-brain-key": "read-raw" } }));
    const answered = await r.text();
    restDown = false;
    const line = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    assert(r.status === 200 && answered === "ok" && line.outcome === "error" && line.code === "FAILED" && line.route === "/worker-status",
      `the REST core away at a mirror: shown \`ok\`, its line \`error\` FAILED, not \`refused\` (${said.at(-1)})`);
    sent = 0;
    const head = await counting.fetch(new Request("http://mcp/health", { method: "HEAD", headers: { "x-brain-key": "read-raw" } }));
    const headLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    assert(head.status === 200 && sent === 0 && headLine.method === "HEAD" && headLine.outcome === "ok" && headLine.route === "/health",
      `a keyed HEAD at /health: liveness at once, nothing sent to the REST core, its line \`ok\` (${sent} sent; ${said.at(-1)})`);
    // The mirrors' keyed HEADs the same, as index.ts answers them before the key's check (review pass 2).
    for (const [path, route] of [["/worker-status", "/worker-status"], ["/jobs/00000000-0000-4000-8000-000000000009", "/jobs/:id"], ["/jobs/00000000-0000-4000-8000-000000000009/stream", "/jobs/:id/stream"]] as const) {
      sent = 0;
      const r = await counting.fetch(new Request(`http://mcp${path}`, { method: "HEAD", headers: { "x-brain-key": "read-raw" } }));
      const l = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
      assert(r.status === 200 && sent === 0 && l.outcome === "ok" && l.route === route, `a keyed HEAD at ${route}: liveness at once, nothing sent (${sent} sent; ${said.at(-1)})`);
    }
    // A keyless HEAD at a mirror is a caller shown nothing, `refused`, as index.ts's (review pass 3: no test held it).
    for (const [path, route] of [["/worker-status", "/worker-status"], ["/jobs/00000000-0000-4000-8000-000000000009", "/jobs/:id"], ["/jobs/00000000-0000-4000-8000-000000000009/stream", "/jobs/:id/stream"]] as const) {
      sent = 0;
      const r = await counting.fetch(new Request(`http://mcp${path}`, { method: "HEAD" }));
      const l = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
      assert(r.status === 200 && sent === 0 && l.outcome === "refused" && l.route === route && !("agent" in l), `a keyless HEAD at ${route}: shown nothing, \`refused\`, no key named (${said.at(-1)})`);
    }
    // A key the registry revoked between its check and the call: `refused` REVOKED, shown `ok`, as index.ts reads it — never a fault, nor a poll's 500 (review pass 3).
    turnedAfterWhoami = true;
    for (const [path, route, method, key] of [
      ["/worker-status", "/worker-status", "GET", "read-raw"],
      ["/jobs/00000000-0000-4000-8000-000000000009", "/jobs/:id", "GET", "read-raw"],
      ["/jobs/00000000-0000-4000-8000-000000000009/stream", "/jobs/:id/stream", "GET", "read-raw"],
      ["/worker-retry-failed", "/worker-retry-failed", "POST", "write-raw"],
    ] as const) {
      const r = await counting.fetch(new Request(`http://mcp${path}`, { method, headers: { "x-brain-key": key, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) }));
      const text = await r.text();
      const l = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
      assert(r.status === 200 && text === "ok" && l.outcome === "refused" && l.code === "REVOKED" && l.route === route, `a key revoked after whoami at ${route}: \`refused\` REVOKED, shown \`ok\` (${r.status} ${said.at(-1)})`);
    }
    turnedAfterWhoami = false;
    // The stream's other 401s: an unknown key `refused` with no code, never the 500 a body read after its cancel gave (review pass 4).
    afterWhoami = { code: "UNAUTHORIZED" };
    const unknownAt = await counting.fetch(new Request("http://mcp/jobs/00000000-0000-4000-8000-000000000009/stream", { headers: { "x-brain-key": "read-raw" } }));
    await unknownAt.text();
    const unknownLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    assert(unknownAt.status === 200 && unknownLine.outcome === "refused" && !("code" in unknownLine), `a 401 UNAUTHORIZED at the stream after whoami: \`refused\`, no code, no 500 (${unknownAt.status} ${said.at(-1)})`);
    // This server's forwarder revoked mid-call is its misconfiguration, as standingOf reads it — not the caller's key (review pass 4).
    afterWhoami = { code: "REVOKED", credential: "forwarder" };
    countingWarned.length = 0;
    // A tool call first: its fault said in the log too (review pass 6: a tool's was never said).
    const fwdTool = await counting.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thought_stats", arguments: {} } }) }));
    const toolText = await fwdTool.text();
    const toolSaid = [...countingWarned];
    const fwdAt = await counting.fetch(new Request("http://mcp/worker-status", { headers: { "x-brain-key": "read-raw" } }));
    await fwdAt.text();
    const fwdLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    const fwdSaid = [...countingWarned];
    const fwdPoll = await counting.fetch(new Request("http://mcp/jobs/00000000-0000-4000-8000-000000000009", { headers: { "x-brain-key": "read-raw" } }));
    await fwdPoll.text();
    const fwdPollLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    const fwdStream = await counting.fetch(new Request("http://mcp/jobs/00000000-0000-4000-8000-000000000009/stream", { headers: { "x-brain-key": "read-raw" } }));
    await fwdStream.text();
    const fwdStreamLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    afterWhoami = null;
    assert(toolSaid.length === 1 && /this server is misconfigured.*forwarder key.*OB1_FORWARDER_KEY/.test(toolSaid[0]), `a forwarder revoked during a tool call: said in the log as this server's misconfiguration, the fix beside it (review pass 6) (${toolSaid.join(" | ")})`);
    assert(toolText.includes("forwarder key") && !toolText.includes("OB1_FORWARDER_KEY") && !toolText.includes("MCP_ACCESS_KEYS"), `…the client told the forwarder was refused, never this server's settings (${toolText.replace(/\s+/g, " ").slice(0, 160)})`);
    assert(fwdLine.outcome === "error" && fwdLine.code === "FAILED" && fwdSaid.length === 1, `…at a mirror \`error\` FAILED, and no second line: one misconfiguration, one line (${fwdSaid.join(" | ")})`);
    assert(countingWarned.length === 1, `…the poll and the stream adding none, every route saying it in the one line (${countingWarned.join(" | ")})`);
    assert(fwdPoll.status === 500 && fwdPollLine.outcome === "error", `…a 500 \`error\` at the job poll (${fwdPoll.status} ${JSON.stringify(fwdPollLine)})`);
    assert(fwdStreamLine.outcome === "error" && fwdStreamLine.status === 500, `…and at the stream, a 500 \`error\` as at the poll, not the caller's key refused (review pass 5) (${JSON.stringify(fwdStreamLine)})`);
    // A record asked for the first key that could decide alone, as index.ts reads the first key that matches (review pass 5):
    // two valid keys, one read; an unknown key first, its read and the next key's.
    healthAsked.length = 0;
    await (await counting.fetch(new Request("http://mcp/health", { headers: { "x-brain-key": "read-raw", "x-access-key": "write-raw" } }))).text();
    const twoValid = [...healthAsked];
    healthAsked.length = 0;
    await (await counting.fetch(new Request("http://mcp/health", { headers: { "x-brain-key": "bogus-raw", "x-access-key": "read-raw" } }))).text();
    const unknownFirst = [...healthAsked];
    assert(same(twoValid, ["read-raw"]) && same(unknownFirst, ["bogus-raw", "read-raw"]), `/health's record asked for the first key that could decide alone (two valid: ${twoValid.join()}; unknown first: ${unknownFirst.join()})`);
    // /health answered with no record: `error` FAILED, not a string's characters served as fields (review pass 3).
    healthBody = JSON.stringify("garbage");
    const junk = await counting.fetch(new Request("http://mcp/health", { headers: { "x-brain-key": "read-raw" } }));
    const junkText = await junk.text();
    healthBody = null;
    const junkLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    assert(junkText === "ok" && junkLine.outcome === "error" && junkLine.code === "FAILED", `/health answered with no record: liveness, its line \`error\` FAILED (${junkText.slice(0, 30)}; ${said.at(-1)})`);
    // /health's record call after the key cleared: the REST core gone between the two is `error` FAILED, not the key refused (review pass 2).
    healthDown = true;
    const torn = await counting.fetch(new Request("http://mcp/health", { headers: { "x-brain-key": "read-raw" } }));
    const tornText = await torn.text();
    healthDown = false;
    const tornLine = JSON.parse(said.at(-1) ?? "{}") as Record<string, unknown>;
    assert(torn.status === 200 && tornText === "ok" && tornLine.outcome === "error" && tornLine.code === "FAILED" && tornLine.agent === "chatgpt",
      `/health's record call faulting after whoami cleared the key: liveness, its line \`error\` FAILED, the key named (${said.at(-1)})`);
  } finally {
    restDown = false;
    healthDown = false;
    turnedAfterWhoami = false;
    afterWhoami = null;
    healthBody = null;
    useRequestLog(before);
  }
}

console.log("\n[8f] The entry's stop: it waits for a tool call past its client's request, then cuts it, its line `cut` (SMD-2287 PR 4b)");
{
  // A REST core whose every operation hangs, and the entry in front of it with a short grace: the stop finds a tool call running.
  const hangingCore = new Proxy({}, { get: () => () => new Promise(() => {}) }) as unknown as Core;
  const hangingRest = createRestApp({
    core: hangingCore,
    init: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: [`laptop:write:${hashKey("write-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`].join(",") }),
    resolve: async (p) => ({ status: "ok", agentId: p.scope === "forward" ? "agent-f" : "agent-1" }),
    track: (run) => run(),
    log: () => {},
  });
  const restServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => hangingRest.fetch(req) });
  // PORT 0: the entry binds a port no one holds and says which (SMD-3296).
  const entry = atCut.child(Bun.spawn(["bun", "index.ts"], { cwd: import.meta.dir, env: { ...process.env, PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_FORWARDER_KEY: "fwd-raw", OB1_REST_URL: `http://127.0.0.1:${restServer.port}`, OB1_STOP_GRACE: "3", OB1_PLUGINS: "" }, stdout: "pipe", stderr: "pipe" }));
  const { port, stdout: entryOut } = await childPort(entry, 20_000);
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false);
    if (!up) await Bun.sleep(50);
  }
  const pending = fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "write-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thought_stats", arguments: {} } }) }).then((r) => r.text()).catch(() => "gone");
  await Bun.sleep(300);
  entry.kill("SIGTERM");
  const hung = setTimeout(() => entry.kill("SIGKILL"), 10_000);
  const code = await entry.exited;
  clearTimeout(hung);
  await pending;
  restServer.stop(true);
  const out = await entryOut.rest();
  const err = await new Response(entry.stderr).text();
  const lines = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
  const cut = lines.filter((l) => l.door === "mcp" && l.tool === "thought_stats");
  assert(up && cut.length === 1 && cut[0].outcome === "cut" && cut[0].agent === "laptop" && /SIGTERM: no longer accepting; .*1 tool call running/.test(out) && /cut off by the server's stop/.test(err),
    `SIGTERM with a tool call running: the stop waits on it, then cuts it, one \`cut\` line naming its key (exit ${code}; ${JSON.stringify(cut)}; ${err.split("\n").filter(Boolean).slice(0, 2).join(" | ").slice(0, 200)})`);
}

console.log("\n[8h] The entry's stop with listen streams held (SMD-4347 PR 2a; held by the entry as it ships since PR 2b-2): it waits for the rest and closes each stream itself, with its closing frame, after its flush or at its cut; a server that holds none stops as before; each stream's end recorded (SMD-4459)");
{
  const counted = { total: 3, oldest: "2026-10-01T00:00:00Z", newest: "2026-10-02T00:00:00Z", types: { idea: 3 }, topics: { rest: 2 }, people: {}, aggregated: 3 };
  const restServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => restApp.fetch(req) });
  // An entry given this collector sends its spans here. Each start below names its own: this one, the collector
  // that never answers (`silent`), or none.
  // The environment's own OTEL_* is set aside, as [8g] does.
  const exported: string[] = [];
  // …and its metric exports, for the count of open streams (SMD-4458).
  const metered: string[] = [];
  /** When each of those arrived, by the suite's clock. */
  const meteredAt: number[] = [];
  // …and its log records, for a stream's end (SMD-4459).
  const logged: string[] = [];
  const collector = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/v1/traces") exported.push(await req.text());
    else if (path === "/v1/logs") logged.push(await req.text());
    else if (path === "/v1/metrics") {
      metered.push(await req.text());
      meteredAt.push(performance.now());
    }
    return Response.json({});
  } });
  type OtlpValue = { stringValue?: string; intValue?: number | string; doubleValue?: number };
  type OtlpPairs = { key: string; value: OtlpValue }[];
  const pairsOf = (pairs: OtlpPairs | undefined) => Object.fromEntries((pairs ?? []).map(({ key, value }) => [key, value.stringValue ?? Number(value.intValue ?? value.doubleValue)]));
  /** The log records the collector has had since the `from`th export, each with its name and its body's fields. */
  const recordsOf = (from: number) => logged.slice(from).flatMap((t) => (JSON.parse(t) as { resourceLogs: { scopeLogs: { logRecords: { eventName?: string; severityText?: string; traceId?: string; spanId?: string; body?: { kvlistValue?: { values: OtlpPairs } } }[] }[] }[] }).resourceLogs)
    .flatMap((r) => r.scopeLogs).flatMap((x) => x.logRecords).map((r) => ({ name: r.eventName, severity: r.severityText, body: pairsOf(r.body?.kvlistValue?.values), under: `${r.traceId ?? ""}${r.spanId ?? ""}` }));
  /** A histogram's points in the last export since the `from`th that carries it (its counts are cumulative): each one's labels, count and sum. */
  const histogramOf = (name: string, from: number) => (metered.slice(from).map((t) => (JSON.parse(t) as { resourceMetrics: { scopeMetrics: { metrics: { name: string; histogram?: { dataPoints: { attributes?: OtlpPairs; count: number | string; sum?: number }[] } }[] }[] }[] }).resourceMetrics
    .flatMap((r) => r.scopeMetrics).flatMap((x) => x.metrics).filter((m) => m.name === name).flatMap((m) => m.histogram?.dataPoints ?? [])).filter((points) => points.length > 0).at(-1) ?? [])
    .map((pt) => ({ labels: pairsOf(pt.attributes), count: Number(pt.count), sum: pt.sum ?? 0 }));
  type Point = { asDouble?: number; asInt?: number | string };
  /** The points of one metric, a gauge's or a sum's, among the exports the collector has had since the `from`th, each export's in turn; where times are given, those that arrived between them. */
  const pointsOf = (name: string, from: number, after = -Infinity, before = Infinity) => metered.slice(from).filter((_, i) => meteredAt[from + i] > after && meteredAt[from + i] < before).flatMap((t) => (JSON.parse(t) as { resourceMetrics: { scopeMetrics: { metrics: { name: string; gauge?: { dataPoints: Point[] }; sum?: { dataPoints: Point[] } }[] }[] }[] }).resourceMetrics)
    .flatMap((r) => r.scopeMetrics).flatMap((x) => x.metrics).filter((m) => m.name === name).flatMap((m) => m.gauge?.dataPoints ?? m.sum?.dataPoints ?? []).map((pt) => Number(pt.asDouble ?? pt.asInt));
  /**
   * The three settings that make an entry trade OAuth tokens, and so give its pass the second question (SMD-5037).
   * None is taken from the environment the suite runs in: an entry has them only where a row gives them (review
   * pass 2: with the three in a runner's environment, the row of an entry that trades none failed).
   */
  const TRADING = ["COMPOSE_PROFILES", "OB1_PUBLIC_ORIGIN", "OB1_AUTH_SECRET_MCP"];
  const trades = { COMPOSE_PROFILES: "auth", OB1_PUBLIC_ORIGIN: "https://brain.example.test", OB1_AUTH_SECRET_MCP: "c0de".repeat(16) };
  /** The spans the collector has been sent for listen requests, by count. */
  const listenSpans = () => exported.flatMap((t) => (JSON.parse(t) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }).resourceSpans).flatMap((r) => r.scopeSpans).flatMap((x) => x.spans).filter((x) => /subscriptions\/listen/.test(x.name)).length;
  const envOf = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OTEL_") && !k.startsWith("OB1_TEST_LISTEN_PASS_") && k !== "OB1_TEST_LISTEN_OFF" && k !== "OB1_TEST_LISTEN_CLOSE" && k !== "OB1_TEST_METRIC_FLOOR_MS" && k !== "OB1_TEST_GRANTS_UNANSWERED_S" && k !== "OB1_TEST_GRANTED_STREAMS" && !TRADING.includes(k))), PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_FORWARDER_KEY: "fwd-raw", OB1_REST_URL: `http://127.0.0.1:${restServer.port}`, OB1_STOP_GRACE: "3", OB1_PLUGINS: "" };
  /**
   * A holding entry's metrics every 250 ms, under the floor the preload lowers for the suite where a second is the
   * server's shortest (SMD-4715): a row that waits on an export waits a quarter of a second.
   */
  const EXPORT_MS = 250;
  const exportsOften = { OB1_TEST_METRIC_FLOOR_MS: String(EXPORT_MS), OTEL_METRIC_EXPORT_INTERVAL: String(EXPORT_MS) };
  /**
   * A grace of 2 s, for a row whose stop runs its bounds out (SMD-4715). Its drain is then half a second, the
   * shortest (MIN_DRAIN_MS), where the suite's grace of 3 gives a second. A silent collector's flush is 0.8 s after a
   * finished drain with a stream held (1.8 s at 3), a second with none (2 s), and half a second after a cut (1 s).
   */
  const shortGrace = { OB1_STOP_GRACE: "2" };
  /**
   * The entry in a process of its own. `"as it ships"` is the entry alone, with no preload. `true` is that entry
   * under the suite's preload (test-listen-on.ts), which gives the streams' module one last line, a check of its
   * own reading of it, and changes no other line until a row names one of the suite's other words. `false` is the entry
   * made to hold no listen stream, by the preload's one word, as every entry was until SMD-4347's last pull request.
   * `"close hangs"` and `"close throws"` are the entry as it ships under a preload of their own (test-listen-close.ts),
   * its streams' close made to do that (SMD-4482).
   */
  const start = async (holding: boolean | "as it ships" | "close hangs" | "close throws", collectorPort: number | null = holding ? collector.port! : null, warmed = true, more: Record<string, string> = {}) => {
    const closing = holding === "close hangs" ? "hangs" : holding === "close throws" ? "throws" : undefined;
    const entry = atCut.child(Bun.spawn(holding === "as it ships" ? ["bun", "index.ts"] : closing ? ["bun", "--preload", "./test-listen-close.ts", "index.ts"] : ["bun", "--preload", "./test-listen-on.ts", "index.ts"], { cwd: import.meta.dir, env: { ...envOf, ...(collectorPort !== null ? { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collectorPort}` } : {}), ...(holding === false ? { OB1_TEST_LISTEN_OFF: "1" } : {}), ...(closing ? { OB1_TEST_LISTEN_CLOSE: closing } : {}), ...more }, stdout: "pipe", stderr: "pipe" }));
    const { port, stdout } = await childPort(entry, 20_000);
    const errs = watchStream(entry.stderr);
    // Not warmed: no request is sent it, its health probe neither, so it has yet to learn its server (it does from its first request).
    let up = !warmed && port > 0;
    for (let i = 0; warmed && i < 100 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false);
      if (!up) await Bun.sleep(50);
    }
    // The SDK loads after the server answers: its start line, before the requests whose spans are read.
    if (collectorPort !== null) up = (await errs.until(/ go to \S+ over OTLP\/HTTP/, 10_000)) && up;
    const url = `http://127.0.0.1:${port}/mcp`;
    /** A 2026-07-28 request to it, as requestFor builds one. */
    const send = async (method: string, params: unknown, key = "write-raw") => {
      const made = requestFor(method, params, key, { modern: true });
      // An entry that never came up answers nothing: said as an answer of its own, so its rows fail and the suite goes on.
      return fetch(url, { method: "POST", headers: made.headers, body: await made.text(), signal: AbortSignal.timeout(15_000) }).catch((e: Error) => new Response(`(unsent: ${e.message})`, { status: 599 }));
    };
    /** The stop: SIGTERM, and what the entry said and how it left, with how long it took. */
    const stop = async () => {
      const t0 = performance.now();
      entry.kill("SIGTERM");
      const hung = setTimeout(() => entry.kill("SIGKILL"), 10_000);
      const code = await entry.exited;
      clearTimeout(hung);
      const ms = performance.now() - t0;
      const out = await stdout.rest();
      const err = await errs.rest();
      const lines = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
      return { code, ms, out, err, lines };
    };
    return { up, send, stop, url, port };
  };
  /** A stream read to its end, with when it ended; "(still open)" if it had not by the deadline, eight seconds unless the row holds it longer. */
  const toEnd = (r: Response, deadlineMs = 8_000) => {
    let endedAt = 0;
    const text = Promise.race([r.text().then((t) => { endedAt = performance.now(); return t; }, (e: Error) => { endedAt = performance.now(); return `(dropped: ${e.message})`; }), Bun.sleep(deadlineMs).then(() => "(still open)")]);
    return { text, endedAt: () => endedAt };
  };
  /** A text with a terminal's colour codes taken off. */
  const plainOf = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  /**
   * What an entry that did not start, or a run of the preload, said of itself: Bun's own line for the error, where
   * it begins `error:` or with a class whose name ends in Error, with a terminal's colour codes off, and not the
   * lines of source that Bun prints above it, which can hold the same words (review passes 5 and 6: three messages
   * each quoted a line of the preload's source). Every refusal the preload makes is such a line. A system's error
   * (`ENOENT: …`), a class named otherwise, or a thrown value that is no Error is not, and the caller then shows
   * what else it has (review pass 7).
   */
  const errorLineOf = (text: string) => plainOf(text).split("\n").find((l) => /^\w*[Ee]rror: /.test(l));
  // What an entry says of tools.listChanged. An answer that is no JSON, or one cut off under the read, is none: the
  // row then fails with what was read, where the suite ended with no tally and left the entry running (review pass 8).
  const capabilityOf = async (e: Awaited<ReturnType<typeof start>>): Promise<unknown> => {
    const text = await e.send("server/discover", {}, "read-raw").then((r) => r.text()).catch((x: Error) => `(dropped: ${x.message})`);
    try {
      return ((firstMessage(text)?.result ?? {}) as { capabilities?: { tools?: { listChanged?: unknown } } }).capabilities?.tools?.listChanged;
    } catch {
      return `(no JSON: ${JSON.stringify(text.slice(0, 80))})`;
    }
  };

  // A collector that never answers: a stop's flush then holds the process for its whole bound (shortGrace's note says
  // how long).
  const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  try {
    // The entry as it ships, with no preload and no word of the suite's: it says it holds streams, holds the one
    // asked of it, and closes it with its frame at its stop (SMD-4347 PR 2b-2). Every holding entry below is this one
    // under the preload, which is what the suite's times need.
    answer = () => ok({});
    const shipped = await start("as it ships", null);
    const shippedSays = await capabilityOf(shipped);
    const shippedStream = await shipped.send("subscriptions/listen", listenParams);
    const shippedEnd = toEnd(shippedStream);
    await Bun.sleep(200);
    const shippedHealth = (await fetch(`http://127.0.0.1:${shipped.port}/mcp/health`, { headers: { "x-brain-key": "read-raw" }, signal: AbortSignal.timeout(5_000) }).then((r) => r.json()).then((v) => v ?? {}).catch(() => ({}))) as { listen?: { open?: number; max?: number; perCaller?: number } };
    const shippedStopped = await shipped.stop();
    const shippedText = await shippedEnd.text;
    assert(shipped.up && shippedSays === true && shippedStream.status === 200 && shippedHealth.listen?.open === 1 && shippedHealth.listen.max === 256 && shippedHealth.listen.perCaller === 32 && shippedStopped.code === 0
      && /; 1 stream held open, not waited on \(SMD-4347\)/.test(shippedStopped.out) && /SIGTERM: stopped in .*; 1 held stream closed; exit 0/.test(shippedStopped.out)
      && shippedText.includes("notifications/subscriptions/acknowledged") && shippedText.includes('"resultType":"complete"') && !shippedText.startsWith("("),
      `the entry as it ships, with no preload, holds listen streams: it says tools.listChanged true, holds the stream asked of it, counts it on keyed /health under the bounds 256 and 32, and closes it with its frame at its stop, exit 0 (listChanged ${shippedSays}; ${shippedStream.status}; ${JSON.stringify(shippedHealth.listen)}; exit ${shippedStopped.code}; ${shippedStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")}; ${JSON.stringify(shippedText.slice(-120))})`);

    // The preload's word to hold none is 1 and nothing else, and it is not dropped where another of the suite's words
    // is given beside it (review pass 1: neither was held by a row; review pass 2: one value was tried where "any" was
    // said, and the count given beside the word was never read, so the row says only what it reads). The refused
    // entries are sent no request.
    const offRefused: string[] = [];
    for (const value of ["0", "true", "", "10", "1 "]) {
      const refused = await start(true, null, false, { OB1_TEST_LISTEN_OFF: value });
      const stopped = await refused.stop();
      // Exit 1, Bun's for a throw in a preload: the entry left by itself. One that said its refusal and stayed is ended by
      // the row's own signal, with another code (review pass 6: such a preload passed, each value after the helper's 20 s).
      offRefused.push(!refused.up && stopped.code === 1 && stopped.err.includes(`test-listen-on.ts: OB1_TEST_LISTEN_OFF is ${JSON.stringify(value)}, not 1`) ? "refused" : `up ${refused.up}, exit ${stopped.code}, ${JSON.stringify(errorLineOf(stopped.err)?.slice(0, 120) ?? "no error line of Bun's")}`);
    }
    const offCounted = await start(false, null, true, { OB1_TEST_GRANTED_STREAMS: "3" });
    const offCountedSays = await capabilityOf(offCounted);
    const offCountedStopped = await offCounted.stop();
    assert(offRefused.every((x) => x === "refused") && offCounted.up && offCountedSays === false && offCountedStopped.code === 0 && !/held open/.test(offCountedStopped.out),
      `the preload's word to hold none: 0, true, the empty string, 10 and a 1 with a space after it each stop the entry at its start, which then leaves by itself with exit 1, in the preload's own words, and 1 still has the entry hold none where a count of the suite's is given beside it (${offRefused.join("; ")}; 1 beside a count: listChanged ${offCountedSays}, exit ${offCountedStopped.code})`);
    // …and what the preload makes of a module, over modules of the suite's own in a directory of the system's, each
    // under the path the preload looks for: it starts nothing whose word it cannot read as one line that says `true`,
    // and its word to hold none changes that line (review passes 1 and 2: no row held any of it).
    {
      const { mkdtempSync, mkdirSync, realpathSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      let dir: string | null = null;
      const TRUE = "export const HOLD_LISTEN_STREAMS = true;";
      const FALSE = "export const HOLD_LISTEN_STREAMS = false;";
      const modules: [string, string, Record<string, string>, string][] = [
        ["says true", `${TRUE}\n`, {}, "HOLD=true"],
        ["says true, with the word to hold none", `${TRUE}\n`, { OB1_TEST_LISTEN_OFF: "1" }, "HOLD=false"],
        ["says false", `${FALSE}\n`, {}, "has 1 line(s) that begin"],
        ["has no such line", "export const OTHER = true;\n", {}, "has 0 line(s) that begin"],
        ["says false under a line comment that quotes the line", `// ${TRUE}\n${FALSE}\n`, {}, "has 1 line(s) that begin"],
        ["says false under a block comment whose line is the line", `/*\n${TRUE}\n*/\n${FALSE}\n`, {}, "has 2 line(s) that begin"],
        ["says true under a block comment whose line is the line, with the word to hold none", `/*\n${TRUE}\n*/\n${TRUE}\n`, { OB1_TEST_LISTEN_OFF: "1" }, "has 2 line(s) that begin"],
        ["says true with a space after it", `${TRUE} \n`, {}, "has 1 line(s) that begin"],
        ["says true under a line comment that quotes the line, with the word to hold none", `// ${TRUE}\n${TRUE}\n`, { OB1_TEST_LISTEN_OFF: "1" }, "HOLD=false"],
        ["says true beside a longer name", `export const HOLD_LISTEN_STREAMS_MAX = 256;\n${TRUE}\n`, {}, "HOLD=true"],
        ["says false as `export let`, under a block comment whose line is the line", `/*\n${TRUE}\n*/\nexport let HOLD_LISTEN_STREAMS = false;\n`, {}, "where this preload's reading of its one line made it true"],
        ["says true behind an indent, under a block comment whose line is the line, with the word to hold none", `/*\n${TRUE}\n*/\n  ${TRUE}\n`, { OB1_TEST_LISTEN_OFF: "1" }, "where this preload's reading of its one line made it false"],
        ["says false, with the word to hold none", `${FALSE}\n`, { OB1_TEST_LISTEN_OFF: "1" }, "has 1 line(s) that begin"],
        ["says false as `export let`, under a template string whose line is the line", "const quoted = `\n" + TRUE + "\n`;\nexport let HOLD_LISTEN_STREAMS = false;\nvoid quoted;\n", {}, "where this preload's reading of its one line made it true"],
        ["has the name from another module alone, under a block comment whose line is the line", `/*\n${TRUE}\n*/\nexport { HOLD_LISTEN_STREAMS } from "./other.ts";\n`, {}, "is no name of the module's own, where this preload's reading"],
        ["says false as `export let` and ends in a statement left open, under a block comment whose line is the line", `/*\n${TRUE}\n*/\nexport let HOLD_LISTEN_STREAMS = false;\nif (false)\n`, {}, "where this preload's reading of its one line made it true"],
        // …and with a count of the suite's given, which changes one more line of the module: a count of 0 and one of 1000
        // are refused (the two ends alone: what is between 1 and 999 is the preload's to say), its line is there once, and
        // the look at the word comes after it (review pass 4: no module had a count; pass 5: the line once; pass 6: the
        // count's own value was held by no row).
        ["says true, with a count of 0", `${TRUE}\n`, { OB1_TEST_GRANTED_STREAMS: "0" }, "OB1_TEST_GRANTED_STREAMS is \"0\", not a whole number from 1 to 999"],
        ["says true, with a count of 1000", `${TRUE}\n`, { OB1_TEST_GRANTED_STREAMS: "1000" }, "OB1_TEST_GRANTED_STREAMS is \"1000\", not a whole number from 1 to 999"],
        ["says true, with a count given and no line to give it", `${TRUE}\n`, { OB1_TEST_GRANTED_STREAMS: "3" }, "has 0 line(s) `granted:"],
        ["says true, with a count given and the count's line twice, once in a comment", `${TRUE}\nconst heldStreams: { grant?: string }[] = [];\n/*\n    granted: () => [...heldStreams].filter((s) => s.grant !== undefined).length,\n*/\nexport const counts = {\n    granted: () => [...heldStreams].filter((s) => s.grant !== undefined).length,\n};\n`, { OB1_TEST_GRANTED_STREAMS: "3" }, "has 2 line(s) `granted:"],
        ["says false as `export let`, under a block comment whose line is the line, with a count given", `/*\n${TRUE}\n*/\nexport let HOLD_LISTEN_STREAMS = false;\nconst heldStreams: { grant?: string }[] = [];\nexport const counts = {\n    granted: () => [...heldStreams].filter((s) => s.grant !== undefined).length,\n};\n`, { OB1_TEST_GRANTED_STREAMS: "3" }, "where this preload's reading of its one line made it true"],
      ];
      const got: string[] = [];
      try {
        // Held, so a run cut inside the row removes it too: a signal runs no `finally` (SMD-5490).
        const made = atCut.dir(realpathSync(mkdtempSync(join(tmpdir(), "ob1-test-mcp-preload-"))));
        dir = made;
        modules.forEach(([, source], i) => {
          mkdirSync(join(made, String(i), "mcp-server"), { recursive: true });
          writeFileSync(join(made, String(i), "mcp-server", "listen-streams.ts"), source);
          writeFileSync(join(made, String(i), "mcp-server", "other.ts"), `${TRUE}\n`);
          writeFileSync(join(made, String(i), "main.ts"), 'import * as m from "./mcp-server/listen-streams.ts";\nconsole.log(`HOLD=${String((m as Record<string, unknown>).HOLD_LISTEN_STREAMS)}`);\n');
        });
        for (const [i, [, , more, want]] of modules.entries()) {
          // Stopped at 10 s, and by a signal no child can refuse (review pass 4: one that outlived SIGTERM held the suite all the same).
          const ran = Bun.spawnSync(["bun", "--preload", join(import.meta.dir, "test-listen-on.ts"), join(made, String(i), "main.ts")], { cwd: join(made, String(i)), env: { ...envOf, ...more }, stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL" });
          const said = `${ran.stdout.toString()}\n${ran.stderr.toString()}`;
          const loaded = want.startsWith("HOLD=");
          // What it said of itself, by errorLineOf, with the row's directory cut from it: its path alone can be most of the 160 characters shown.
          const lines = said.split("\n");
          const word = (errorLineOf(said) ?? lines.find((l) => l.includes("HOLD=")) ?? plainOf(said)).replaceAll(made, "<the row's directory>").slice(0, 160);
          // A run with no exit code was stopped, at the row's 10 s or by a signal: never as wanted, whatever it printed first
          // (review pass 5: a refused module that printed its refusal and then never ended passed). And the preload does not
          // end, so the modules after it would each take as long: the row leaves here, short of its count.
          if (ran.exitCode === null) {
            got.push(`stopped at the row's 10 s, or by a signal: ${JSON.stringify(word)}`);
            break;
          }
          got.push(said.includes(want) && (ran.exitCode === 0) === loaded && (loaded || !said.includes("HOLD=")) ? "as wanted" : `exit ${ran.exitCode}: ${JSON.stringify(word)}`);
        }
      } catch (e) {
        // The system's directory not made, or no `bun` for the runs: a row that fails, and the suite goes on (review pass 4).
        got.push(`threw: ${(e as Error).message.slice(0, 160)}`);
      } finally {
        if (dir !== null) atCut.removeDir(dir);
      }
      assert(got.length === modules.length && got.every((x) => x === "as wanted"),
        `the preload over a module, each run stopped at 10 s: it loads one whose one line of the name says \`true\`, a longer name beside it or not, and changes that line and no quoted one at its word to hold none; it stops, in its own words, at a module that says \`false\`, has no such line, has the line with anything after it, or has a second line that begins so, a quoted one in a block comment among them, whichever the real line says and whether or not the word to hold none is given; and at a module whose real word is in another shape than the line it read, quoted in a block comment or a template string, which then holds otherwise than it was started to or has no such name of its own, a statement left open at the module's end or not; and at a count given of 0 or of 1000, or where the count's line is not there once (${modules.map(([name], i) => `${name}: ${got[i] ?? "not run"}`).join("; ")})`);
    }

    // An entry made to hold none, by the preload's word, as every entry was until SMD-4347's last pull request: it
    // says it holds no stream, and its stop says nothing of one. Started as on a stack with the authorization
    // server: an entry that trades tokens and holds no stream sends neither series of the second question (SMD-5037).
    const plain = await start(false, collector.port!, true, trades);
    const plainSays = await capabilityOf(plain);
    // A listen, which it acknowledges honouring nothing and ends: no stream held, so no end to say (below).
    // Read under a deadline: were the stream held, as with the preload's word doing nothing, the rows below say so,
    // where an answer read to its end would hold the suite to its request's 15 s and then throw (a mutant, this piece).
    const plainListened = await toEnd(await plain.send("subscriptions/listen", listenParams), 3_000).text;
    const plainStopped = await plain.stop();
    /** The listen spans that entry sent this collector, which the holding entries' counts below leave out. */
    const plainListenSpans = listenSpans();
    assert(plain.up && plainSays === false && plainStopped.code === 0 && !/held open/.test(plainStopped.out), `an entry made to hold none holds no listen stream, and stops as an entry did before any held one (listChanged ${plainSays}; exit ${plainStopped.code}; ${plainStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);
    // …and it sends no count of streams (SMD-4458): its metrics reached the collector, the uptime gauge among them, and no such series.
    assert(pointsOf("process.uptime", 0).length >= 1 && pointsOf("ob1.mcp.listen_streams", 0).length === 0 && pointsOf("ob1.mcp.listen_pass.unanswered", 0).length === 0 && pointsOf("ob1.mcp.listen_pass.grants_unanswered", 0).length === 0 && pointsOf("ob1.mcp.listen_streams.granted", 0).length === 0 && !/no OAuth token is traded/.test(plainStopped.err),
      `…and its metrics, sent at its stop, hold no count of listen streams, of all or of those that name a grant, and no reading of a pass, of either question, though it is given the three settings that make an entry trade tokens and says of none of them that no token is traded (${pointsOf("process.uptime", 0).length} uptime point(s); ${JSON.stringify(pointsOf("ob1.mcp.listen_streams", 0))}; ${JSON.stringify(pointsOf("ob1.mcp.listen_pass.unanswered", 0))}; ${JSON.stringify(pointsOf("ob1.mcp.listen_pass.grants_unanswered", 0))}; ${JSON.stringify(pointsOf("ob1.mcp.listen_streams.granted", 0))})`);
    // …and nothing of a stream's end (SMD-4459): no such line, no such record, no such series.
    assert(plainListened.includes('"resultType":"complete"') && plainStopped.lines.filter((l) => l.rpc === "subscriptions/listen" && l.outcome === "ok").length === 1 && plainListenSpans === 1
      && !plainStopped.lines.some((l) => "event" in l) && recordsOf(0).length >= 1 && recordsOf(0).every((r) => r.name === "ob1.request") && histogramOf("ob1.mcp.listen_stream.duration", 0).length === 0 && histogramOf("http.server.request.duration", 0).length >= 1,
      `…and of a listen it answers and ends at once it says no end: one request's line, no \`listen_end\` line, its log records all requests', and no histogram of time held beside the requests' own (${plainStopped.lines.filter((l) => l.rpc === "subscriptions/listen").length} listen line(s), ${plainStopped.lines.filter((l) => "event" in l).length} end line(s); ${JSON.stringify([...new Set(recordsOf(0).map((r) => r.name))])}; ${histogramOf("ob1.mcp.listen_stream.duration", 0).length} point(s) of time held, ${histogramOf("http.server.request.duration", 0).length} of requests; ${plainListenSpans} listen span(s))`);
    // …and its cut is the one it had: the connections go at the bound. A call of each revision whose work comes back
    // after it is not answered then, though a silent collector holds the process half a second longer, at the short
    // grace. As in the silent cut below, the work comes back once the suite has seen both connections dropped, which
    // must be at least 150 ms before the exit: kept open to the exit, they would drop only then (review pass 2: a work
    // timed to end 300 ms past the drain left an answer 200 ms to show before the exit, where main's left 700). And the
    // drop must come within 1.5 s of the signal, the drain's half second and a second more: the timed work, ending
    // past the bound, held the cut to it, and the gate does not (review pass 3: a drain of the whole grace, 2 s, passed
    // the row with the gate alone; a quarter of a CPU with two busy loops saw the drop at 905 ms).
    let plainWorked = 0;
    const plainGate = Promise.withResolvers<void>();
    answer = (n) => (n === "thoughtStats" ? plainGate.promise.then(() => { plainWorked++; return ok(counted); }) : ok({}));
    const plainCutting = await start(false, silent.port!, true, shortGrace);
    const plainAnswers = [true, false].map((modern) => fetch(plainCutting.url, { method: "POST", headers: requestFor("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern }).headers, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "thought_stats", arguments: {}, ...(modern ? { _meta: ENVELOPE } : {}) } }) })
      .then((r) => r.text().then((t) => (/Total thoughts/.test(t) ? "answered in full" : `ended with ${t.length} bytes`), () => "dropped"), () => "dropped"));
    await Bun.sleep(200);
    const plainAt = performance.now();
    const plainStopping = plainCutting.stop();
    const plainGot = await Promise.all(plainAnswers);
    const plainDroppedMs = Math.round(performance.now() - plainAt);
    plainGate.resolve();
    const plainCut = await plainStopping;
    answer = () => ok({});
    assert(plainCutting.up && plainCut.code === 1 && plainGot.every((x) => x === "dropped") && plainDroppedMs < 1_500 && plainDroppedMs < plainCut.ms - 150 && plainWorked === 2 && plainCut.lines.filter((l) => l.outcome === "cut").length === 2 && /2 requests still in flight.*closed unfinished/.test(plainCut.out) && !/held open/.test(plainCut.out),
      `…and it cuts as before: two calls whose work comes back after the bound are dropped at it, within 1.5 s of the signal and at least 150 ms before the exit, not answered in the half second its flush then takes (${plainGot.join(", ")} at ${plainDroppedMs} ms, ${plainWorked} work(s) come back; exit ${plainCut.code} in ${Math.round(plainCut.ms)} ms; ${plainCut.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);

    // The entry holding streams, with one open and nothing else in flight: no wait, the stream's closing frame, exit 0. No collector here; the next two stops have one.
    const alone = await start(true, null);
    const aloneSays = await capabilityOf(alone);
    const stream = await alone.send("subscriptions/listen", listenParams);
    const streamEnd = toEnd(stream);
    await Bun.sleep(200);
    const stopped = await alone.stop();
    const streamText = await streamEnd.text;
    const listenLines = stopped.lines.filter((l) => l.rpc === "subscriptions/listen");
    assert(alone.up && aloneSays === true && stream.status === 200 && stopped.code === 0 && stopped.ms < 500
      && /SIGTERM: no longer accepting; 0 requests in flight.*; 1 stream held open, not waited on \(SMD-4347\)/.test(stopped.out) && /SIGTERM: stopped in .*; 1 held stream closed; exit 0/.test(stopped.out),
      `a stop with one listen stream open and nothing else: not waited on, closed, exit 0 in under half its bound of a second (listChanged ${aloneSays}; exit ${stopped.code} in ${Math.round(stopped.ms)} ms; ${stopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);
    assert(streamText.includes("notifications/subscriptions/acknowledged") && streamText.includes('"resultType":"complete"') && !streamText.startsWith("(") && !streamText.includes("(dropped"),
      `…its client reads the stream's closing frame before the connection goes (${JSON.stringify(streamText.slice(-160))})`);
    assert(listenLines.length === 1 && listenLines[0].outcome === "ok" && listenLines[0].status === 200 && listenLines[0].agent === "laptop" && !stopped.lines.some((l) => l.outcome === "cut" || l.outcome === "abandoned" || l.outcome === "stalled") && !/abandoned|cut off/.test(stopped.err),
      `…and the log has one line for the stream, \`ok\`, and nothing cut, abandoned or stalled (${JSON.stringify(listenLines)}; ${stopped.err.split("\n").filter((l) => /abandoned|cut off/.test(l)).join(" | ").slice(0, 200)})`);
    // Its end (SMD-4459): one line more, the stop's, written as the drain ends: after the stop's first line and before its last.
    const aloneEnds = stopped.lines.filter((l) => l.event === "listen_end");
    const aloneOut = stopped.out.split("\n");
    const endAt = aloneOut.findIndex((l) => l.includes('"event":"listen_end"'));
    assert(aloneEnds.length === 1 && Object.keys(aloneEnds[0]).join() === "ts,door,event,agent,end,held_ms" && aloneEnds[0].door === "mcp" && aloneEnds[0].agent === "laptop" && aloneEnds[0].end === "stop"
      && (aloneEnds[0].held_ms as number) >= 190 && (aloneEnds[0].held_ms as number) < 2_000 && endAt > aloneOut.findIndex((l) => /SIGTERM: no longer accepting/.test(l)) && endAt < aloneOut.findIndex((l) => /SIGTERM: stopped in/.test(l)),
      `…and one line for its end: \`listen_end\`, the stop's, with about the 200 ms it was held, between the stop's two lines; no outcome, no status (${JSON.stringify(aloneEnds)})`);

    // A close that does not finish (SMD-4482): the entry as it ships, its streams' close made to hang or to throw by a
    // preload of its own, two streams held, after a drain that finished and at a cut (a call that never ends, under the
    // short grace's drain of half a second). No frame is written, and closing the connections gives back each stream's
    // place: the stop counts what its close left open before it closes them, and says the two were dropped, not that
    // they were closed and only their frames not seen to leave.
    const unclosed: string[] = [];
    for (const close of ["hangs", "throws"] as const) {
      for (const cut of [false, true]) {
        answer = (n) => (cut && n === "thoughtStats" ? new Promise(() => {}) : ok({}));
        const closing = await start(`close ${close}`, null, true, shortGrace);
        const opened = await Promise.all([0, 1].map(() => closing.send("subscriptions/listen", listenParams)));
        const ends = opened.map((r) => toEnd(r));
        const never = cut ? closing.send("tools/call", { name: "thought_stats", arguments: {} }).then((r) => r.text()).catch(() => "") : Promise.resolve("");
        await Bun.sleep(200);
        const closingStopped = await closing.stop();
        await never;
        const texts = await Promise.all(ends.map((x) => x.text));
        const framed = texts.filter((t) => t.includes('"resultType":"complete"')).length;
        const code = cut ? 1 : 0;
        const last = closingStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ");
        if (!(closing.up && opened.every((r) => r.status === 200) && closingStopped.code === code && framed === 0 && (!cut || /closed unfinished/.test(closingStopped.out))
          && new RegExp(`SIGTERM: stopped in .*; 2 held streams not closed in time, dropped; exit ${code}`).test(closingStopped.out))) {
          unclosed.push(`a close that ${close}, ${cut ? "cut" : "finished"}: up ${closing.up}, ${opened.map((r) => r.status).join()}; ${framed} of 2 frames read; exit ${closingStopped.code}; ${last}`);
        }
      }
    }
    answer = () => ok({});
    assert(unclosed.length === 0, `a stop whose streams' close hangs or throws, after a drain that finished and at a cut: no frame read, and each of the four says its two streams were not closed in time, dropped (${unclosed.join(" || ") || "all four"})`);

    // A stream open and a call that ends inside the bound: the call is waited on and answered in full, and the stream closed after it.
    answer = (n) => (n === "thoughtStats" ? Bun.sleep(600).then(() => ok(counted)) : ok({}));
    const meteredBefore = metered.length;
    // Its metrics every 250 ms, so that one export reads the stream while it is open.
    const both = await start(true, collector.port!, true, exportsOften);
    const heldStream = toEnd(await both.send("subscriptions/listen", listenParams));
    for (let waited = 0; !pointsOf("ob1.mcp.listen_streams", meteredBefore).includes(1) && waited < 5_000; waited += 50) await Bun.sleep(50);
    let callEndedAt = 0;
    const slowCall = both.send("tools/call", { name: "thought_stats", arguments: {} }).then(async (r) => { const t = await r.text(); callEndedAt = performance.now(); return { status: r.status, message: firstMessage(t) }; }, (e: Error) => ({ status: 0, message: { error: e.message } as Record<string, unknown> }));
    await Bun.sleep(200);
    const stopping = both.stop();
    // A connection attempted once the stop has begun is refused: not served, and not answered 500 by a handler closing under it.
    await Bun.sleep(150);
    const late = await fetch(both.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "write-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }), signal: AbortSignal.timeout(2_000) }).then((r) => `answered ${r.status}`, (e: Error) => (e.name === "TimeoutError" ? "timed out" : "refused"));
    const bothStopped = await stopping;
    const answered = await slowCall;
    const heldText = await heldStream.text;
    const total = ((answered.message?.result as { structuredContent?: { total?: unknown } } | undefined)?.structuredContent ?? {}).total;
    assert(bothStopped.code === 0 && answered.status === 200 && total === 3 && heldText.includes('"resultType":"complete"') && callEndedAt > 0 && heldStream.endedAt() >= callEndedAt
      && /1 request in flight.*; 1 stream held open, not waited on/.test(bothStopped.out) && bothStopped.lines.some((l) => l.tool === "thought_stats" && l.outcome === "ok"),
      `a stop with a stream open and a call running: the call is waited on and answered in full, then the stream is closed with its frame, exit 0 (exit ${bothStopped.code} in ${Math.round(bothStopped.ms)} ms; call ${answered.status}, total ${total}; the stream ended ${Math.round(heldStream.endedAt() - callEndedAt)} ms after the call; ${bothStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);
    const spansBoth = listenSpans() - plainListenSpans;
    assert(spansBoth === 1 && /; telemetry sent; 1 held stream closed; exit 0/.test(bothStopped.out), `…and with a collector, the stream's span has been sent by the stop's end (${spansBoth} span(s) in all; ${bothStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM: stopped")).join(" | ")})`);
    // The count of open streams (SMD-4458): 1 while the stream was open, and 0 as the stop's flush read it, though the stream is closed only after that flush.
    // With a collector that answers, the flush's is the last point this server sends: left at 1, a panel that sums the servers would count the stream beside the next server's.
    // And the entry says nothing of a count it could not make: it made it.
    const openSeen = pointsOf("ob1.mcp.listen_streams", meteredBefore);
    assert(openSeen.includes(1) && openSeen.at(-1) === 0 && !/could not be made/.test(bothStopped.err), `…and its metrics hold the count of listen streams: 1 while the stream was open, and 0 at the stop's flush, its last point, with no word at its start of a count not made (${JSON.stringify(openSeen)} in ${metered.length - meteredBefore} export(s))`);
    assert(both.up && late === "refused", `…and a connection attempted after the signal is refused, not served and not answered by a handler that is closing (${late})`);

    // Streams open and a call cut at the bound: the call's line is `cut`, every stream still gets its closing frame, exit 1.
    // Twenty-four of them, under the one name's bound of 32: the frames of many must all have left before the connections are cut.
    answer = (n) => (n === "thoughtStats" ? new Promise(() => {}) : ok({}));
    const meteredAtCut = metered.length;
    // Its metrics every 250 ms, and the suite's grace of 3 s, so a drain of a second: some exports are read during it.
    const cutting = await start(true, collector.port!, true, exportsOften);
    const cutStreams = await Promise.all(Array.from({ length: 24 }, async () => toEnd(await cutting.send("subscriptions/listen", listenParams))));
    for (let waited = 0; !pointsOf("ob1.mcp.listen_streams", meteredAtCut).includes(24) && waited < 5_000; waited += 50) await Bun.sleep(50);
    const hungCall = cutting.send("tools/call", { name: "thought_stats", arguments: {} }).then(async (r) => (r.status === 599 ? "no answer: dropped" : `${r.status} ` + (await r.text().then((t) => `ended whole (${t.length} bytes)`, () => "dropped"))));
    // A 2025-era call beside it, which the SDK's handler knows nothing of: cut by the connections' close alone.
    const hungLegacy = fetch(cutting.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "write-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "thought_stats", arguments: {} } }) })
      .then((r) => r.text().then((t) => `${r.status} ended whole (${t.length} bytes)`, () => "dropped"), () => "no answer: dropped");
    await Bun.sleep(200);
    const cutAt = performance.now();
    const cutStopped = await cutting.stop();
    const hung = [await hungCall, await hungLegacy];
    const cutTexts = await Promise.all(cutStreams.map((x) => x.text));
    const framed = cutTexts.filter((t) => t.includes('"resultType":"complete"') && !t.includes("(dropped")).length;
    const cutCall = cutStopped.lines.filter((l) => l.tool === "thought_stats");
    const cutListen = cutStopped.lines.filter((l) => l.rpc === "subscriptions/listen");
    const cutEnds = cutStopped.lines.filter((l) => l.event === "listen_end");
    // By the stop's word and not by its close: the word is said as the drain ends, before the stop's line for what it
    // cut, and the close comes after that line. A close after the drain's end says `stop` too, and would follow it.
    const cutOut = cutStopped.out.split("\n");
    const wordBeforeClose = cutOut.map((l) => l.includes('"event":"listen_end"')).lastIndexOf(true) < cutOut.findIndex((l) => /closed unfinished/.test(l));
    assert(cutStopped.code === 1 && cutCall.length === 2 && cutCall.every((l) => l.outcome === "cut") && cutListen.length === 24 && cutListen.every((l) => l.outcome === "ok") && framed === 24
      && cutEnds.length === 24 && cutEnds.every((l) => l.end === "stop") && new Set(cutEnds.map((l) => l.trace)).size === 24 && cutEnds.every((l) => cutListen.some((o) => o.trace === l.trace)) && wordBeforeClose
      && /2 requests still in flight.*closed unfinished/.test(cutStopped.out) && /24 held streams closed; exit 1/.test(cutStopped.out) && /cut off by the server's stop/.test(cutStopped.err),
      `a stop with 24 streams open and two calls that never end, one of each revision: the calls cut at the bound and counted alone, each line \`cut\`; each stream's line \`ok\`, its closing frame read all the same and its end said once, the stop's, with its opening's trace id, by the stop's word before the stop's line for what it cut (SMD-4459; ${cutEnds.length} end(s) ${JSON.stringify([...new Set(cutEnds.map((l) => l.end))])}, ${new Set(cutEnds.map((l) => l.trace)).size} trace id(s), all before that line ${wordBeforeClose}); exit 1 (exit ${cutStopped.code} in ${Math.round(cutStopped.ms)} ms; ${JSON.stringify(cutCall.map((l) => l.outcome))}; ${cutListen.filter((l) => l.outcome === "ok").length} lines ok; ${framed} of 24 frames read; ${cutStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")}; ${cutStopped.err.split("\n").filter(Boolean).join(" | ").slice(0, 240)})`);
    const spansCut = listenSpans() - plainListenSpans;
    assert(spansCut === 25 && /; telemetry sent; 24 held streams closed; exit 1/.test(cutStopped.out), `…their spans sent too by the stop's end (${spansCut} span(s) in all; ${cutStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM: stopped")).join(" | ")})`);
    // The count of open streams was 24 while they were open, the entry's own count and not a 1 for any; at this stop's flush it is 0 too.
    const openSeenAtCut = pointsOf("ob1.mcp.listen_streams", meteredAtCut);
    assert(openSeenAtCut.includes(24) && openSeenAtCut.at(-1) === 0, `…and the count of open streams its metrics hold: 24 while they were open, and 0 at this stop's flush (${JSON.stringify(openSeenAtCut)})`);
    // During the drain it is still the count: the stop serves its streams until the drain ends, 1 s on here, and only
    // then does the count read 0.
    const openSeenInDrain = pointsOf("ob1.mcp.listen_streams", meteredAtCut, cutAt, cutAt + 900);
    assert(openSeenInDrain.length >= 1 && openSeenInDrain.every((n) => n === 24), `…and through the drain the count is the streams still open, 24 in each export the collector had between the signal and 0.9 s on, not the 0 the drain's end brings (${JSON.stringify(openSeenInDrain)})`);
    assert(hung.every((x) => x.endsWith("dropped")) && cutStopped.err.split("\n").filter((l) => /cut off by the server's stop/.test(l)).length === 2,
      `…and each cut call's own answer is dropped with its connection, not ended as a whole answer of nothing; one warning for each (${hung.join(", ")}; ${cutStopped.err.split("\n").filter((l) => /cut off/.test(l)).length} warning(s))`);

    // The end of a stream (SMD-4459), on the entry with a collector. One stream its client closes after 400 ms, one
    // the server ends itself (a listen that asks for nothing), and one held to the stop. Each end is a line, a log
    // record and a point of its own; the stop's is recorded as its drain ends, so its flush sends it, and the
    // request-duration histogram has the three openings and nothing more.
    answer = () => ok({});
    const loggedAtEnds = logged.length;
    const meteredAtEnds = metered.length;
    const ending = await start(true, collector.port!, true, { OTEL_METRIC_EXPORT_INTERVAL: "1000" });
    const leaving = new AbortController();
    const leavingAsk = requestFor("subscriptions/listen", listenParams, "read-raw", { modern: true });
    const askedAt = performance.now();
    // An entry that never came up answers nothing: said as an answer of its own, as `send` says it, so the rows fail and the suite goes on (review pass 1: the constant set back stopped the suite here).
    const leavingStream = await fetch(ending.url, { method: "POST", headers: leavingAsk.headers, body: await leavingAsk.text(), signal: leaving.signal }).catch((e: Error) => new Response(`(unsent: ${e.message})`, { status: 599 }));
    const openedAt = performance.now();
    void leavingStream.text().catch(() => {});
    await Bun.sleep(400);
    const leftAt = performance.now();
    leaving.abort();
    // Read to its end inside its request, as the server ends it there: its record must be under no span all the same.
    const askedNothing = await (await ending.send("subscriptions/listen", { notifications: {} })).text();
    const staying = toEnd(await ending.send("subscriptions/listen", listenParams));
    await Bun.sleep(250);
    const endingStopped = await ending.stop();
    const stayingText = await staying.text;
    const ends = endingStopped.lines.filter((l) => l.event === "listen_end");
    const opens = endingStopped.lines.filter((l) => l.rpc === "subscriptions/listen");
    const [clientEnd, stopEnd] = [ends.find((l) => l.end === "client"), ends.find((l) => l.end === "stop")];
    assert(ending.up && leavingStream.status === 200 && ends.length === 3 && opens.length === 3 && clientEnd !== undefined && Object.keys(clientEnd).join() === "ts,door,event,agent,end,held_ms,trace" && clientEnd.agent === "chatgpt"
      && (clientEnd.held_ms as number) >= leftAt - openedAt - 1 && (clientEnd.held_ms as number) <= leftAt - askedAt + 250 && clientEnd.trace === opens.find((l) => l.agent === "chatgpt")?.trace && typeof clientEnd.trace === "string",
      `a stream its client closes after 400 ms: one line for its end, \`client\`, under its caller's name, held about as long, with the trace id of the line that opened it (${JSON.stringify(clientEnd)}; closed ${Math.round(leftAt - openedAt)} ms after it opened; ${ends.length} end(s), ${opens.length} opening(s))`);
    assert(endingStopped.code === 0 && stopEnd !== undefined && stopEnd.agent === "laptop" && (stopEnd.held_ms as number) >= 240 && typeof stopEnd.trace === "string" && stopEnd.trace === opens.filter((l) => l.agent === "laptop").at(-1)?.trace && stayingText.includes('"resultType":"complete"')
      && /; telemetry sent; 1 held stream closed; exit 0/.test(endingStopped.out) && endingStopped.ms < 1_000 && !ends.some((l) => "outcome" in l || "status" in l || "method" in l || "rpc" in l)
      && askedNothing.includes('"resultType":"complete"') && ends.filter((l) => l.end === "server" && l.agent === "laptop" && (l.held_ms as number) < 500 && l.trace === opens.filter((o) => o.agent === "laptop")[0]?.trace && l.trace !== stopEnd.trace).length === 1,
      `…and the one held to the stop: one line, \`stop\`, with its own opening's trace id and not the other's under its name, the stream still closed with its frame after the flush, and the stop no longer for it; the one that asked for nothing, \`server\`, with its own; no end's line has anything a request's has (${JSON.stringify(stopEnd)}; exit ${endingStopped.code} in ${Math.round(endingStopped.ms)} ms; ${endingStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM: stopped")).join(" | ")})`);
    const endRecords = recordsOf(loggedAtEnds).filter((r) => r.name === "ob1.listen_end");
    const heldPoints = histogramOf("ob1.mcp.listen_stream.duration", meteredAtEnds);
    const listenRequests = histogramOf("http.server.request.duration", meteredAtEnds).filter((pt) => pt.labels["mcp.method.name"] === "subscriptions/listen");
    const without = (l: Record<string, unknown>) => { const { ts: _ts, ...rest } = l; return JSON.stringify(rest); };
    const listenRecords = recordsOf(loggedAtEnds).filter((r) => r.name === "ob1.request" && r.body.rpc === "subscriptions/listen");
    assert(endRecords.length === 3 && endRecords.every((r) => r.severity === "INFO" && r.under === "") && endRecords.map((r) => JSON.stringify(r.body)).sort().join() === ends.map(without).sort().join()
      && listenRecords.length === 3 && listenRecords.every((r) => r.under.length === 48),
      `…and the collector has each end as a log record of its own name, the stop's among them by the stop's end, its body the line's fields, under no span, the server's own end too, which is said inside its request; the three openings are the requests' records, each under its span (${JSON.stringify(endRecords)})`);
    assert(heldPoints.length === 3 && heldPoints.map((pt) => `${JSON.stringify(pt.labels)} ${pt.count}`).sort().join() === '{"ob1.end":"client"} 1,{"ob1.end":"server"} 1,{"ob1.end":"stop"} 1'
      && Math.abs((heldPoints.find((pt) => pt.labels["ob1.end"] === "client")?.sum ?? 0) - (clientEnd?.held_ms as number) / 1000) < 0.002
      && listenRequests.reduce((n, pt) => n + pt.count, 0) === 3 && listenRequests.every((pt) => pt.labels["ob1.outcome"] === "ok" && pt.sum < 1),
      `…and one point each on the histogram of time held, by how it ended, the stop's sent by its flush; the request-duration histogram has the three openings, \`ok\` and a request's length, and no end (${JSON.stringify(heldPoints)}; ${JSON.stringify(listenRequests.map((pt) => [pt.labels["ob1.outcome"], pt.count, pt.sum]))})`);
    // No run of sixteen digits of either caller's digest, which whoami gives this entry for each (SMD-4493), is in
    // anything the collector was sent, nor in the entry's own output, its lines, or an answer's headers.
    const everySent = [...exported, ...logged, ...metered, endingStopped.out, endingStopped.err, JSON.stringify(endingStopped.lines), JSON.stringify([...leavingStream.headers])].join("\n");
    assert(ending.up && exported.length > 0 && everySent.includes("subscriptions/listen") && everySent.includes("chatgpt") && ![hashKey("read-raw"), hashKey("write-raw")].some((digest) => runsOfDigest(digest).some((run) => everySent.includes(run))),
      `…and nothing the collector was sent, in a span, a log record or a metric, nor the entry's own output, its lines or an answer's headers, has a run of sixteen digits of either caller's digest (${exported.length} export(s) of spans, ${logged.length} of log records, ${metered.length} of metrics)`);

    // The pass in the entry itself (SMD-4493 PR 2c-2), at a suite's interval of 150 ms where it is a minute: over
    // real connections, a caller the registry revokes has its stream ended within two seconds, with its frame;
    // the other caller's is kept to the stop, and nothing the entry says has either caller's digest.
    const meteredAtPass = metered.length;
    const loggedAtPass = logged.length;
    const passing = await start(true, collector.port!, true, { OB1_TEST_LISTEN_PASS_MS: "150", OB1_TEST_LISTEN_PASS_DEADLINE_MS: "300", ...exportsOften });
    /**
     * Waits, to a bound of 5 s, for an export the collector had after `after` to read the pass unanswered (`more`:
     * above 0) or answered (0), and for the registry to have been asked `asks` times since the call: an outage some
     * passes long, or the first reading after it ends (SMD-4715: each phase was a fixed sleep of a few exports at a
     * second each). Each pass asks once here, and a pass is made only once the one before it has ended, so three asks
     * are two passes failed and a third made, whatever the entry's timers. An outage is waited out past its first
     * failed pass, so a pass that said every failure, not the first alone, writes more lines than the row allows
     * (review passes 1 and 2). True once both are seen, false at the bound.
     */
    const passReads = async (more: boolean, after: number, asks = 0) => {
      const askedFrom = registryAsked;
      for (let waited = 0; waited < 5_000; waited += 25) {
        if (registryAsked - askedFrom >= asks && pointsOf("ob1.mcp.listen_pass.unanswered", meteredAtPass, after).some((seconds) => (seconds > 0) === more)) return true;
        await Bun.sleep(25);
      }
      return false;
    };
    const revokedStream = toEnd(await passing.send("subscriptions/listen", listenParams));
    // Held to the stop, some four seconds on.
    const standingStream = toEnd(await passing.send("subscriptions/listen", listenParams, "read-raw"), 15_000);
    await Bun.sleep(400);
    // The first export of its metrics: the pass's reading at rest.
    for (let waited = 0; pointsOf("ob1.mcp.listen_pass.unanswered", meteredAtPass).length === 0 && waited < 5_000; waited += 50) await Bun.sleep(50);
    const bothOpen = revokedStream.endedAt() === 0 && standingStream.endedAt() === 0;
    const passHealth = await fetch(`http://127.0.0.1:${passing.port}/mcp/health`, { headers: { "x-brain-key": "read-raw" }, signal: AbortSignal.timeout(5_000) })
      .then((res) => res.json() as Promise<{ listen?: { open?: number; pass?: { answered: string | null; unanswered_since: string | null } | null } }>)
      .catch(() => ({}) as { listen?: { open?: number; pass?: { answered: string | null; unanswered_since: string | null } | null } });
    revokedNow.add(hashKey("write-raw"));
    const revokedAt = performance.now();
    const revokedText = await revokedStream.text;
    const endedAfterMs = revokedStream.endedAt() - revokedAt;
    revokedNow.clear();
    await Bun.sleep(350);
    const standingKept = standingStream.endedAt() === 0;
    // An operator's order, in the entry (SMD-4493 PR 3b): the caller whose key stands again holds a stream, and an
    // order on its name, made once that stream has been held a while, ends it with its frame; the other caller's
    // is kept.
    const orderedStream = toEnd(await passing.send("subscriptions/listen", listenParams));
    await Bun.sleep(700);
    const orderedHeld = orderedStream.endedAt() === 0;
    // The order is made just after a pass of the entry's has asked, the next then some 140 ms off: the stream
    // opened after the order is held before the order ends the other, and the row holds that it was. (Made at a
    // fixed time after the stream's opening, the order fell on a pass in half the runs, which ended the stream
    // before the other was held, and the row then showed nothing of it: review passes 2 and 3.)
    const askedSoFar = ordersAsked;
    for (let waited = 0; ordersAsked === askedSoFar && waited < 2_000; waited += 2) await Bun.sleep(2);
    await Bun.sleep(10);
    ordersNow.set("laptop", { id: "0d0e0f00-0000-4000-8000-0000000000e1", madeAt: Date.now() });
    const orderedAt = performance.now();
    // …and a stream that caller opens once the order is made is kept by it, to the stop.
    await Bun.sleep(5);
    const afterTheOrder = toEnd(await passing.send("subscriptions/listen", listenParams), 15_000);
    const afterTheOrderHeldAt = performance.now();
    const orderedText = await orderedStream.text;
    const heldBeforeTheEnd = afterTheOrderHeldAt < orderedStream.endedAt();
    const orderedAfterMs = orderedStream.endedAt() - orderedAt;
    await Bun.sleep(350);
    const keptThroughTheOrder = standingStream.endedAt() === 0;
    const keptAfterTheOrder = afterTheOrder.endedAt() === 0;
    ordersNow.clear();
    // The registry away until it has been asked three times, two passes failed, and an export of the entry's metrics
    // reads the outage; then back: the entry's own two lines, and its reading.
    registryAway = true;
    const awaySeen = await passReads(true, performance.now(), 3);
    registryAway = false;
    // Answered again, and a reading of 0 sent. Then the route left unanswered past the pass's deadline, 300 ms here
    // where it is ten seconds, until it has been asked three times, two passes run out their deadline, and an export
    // reads that outage. Then the entry is stopped while it is (review pass 2: an entry that passed its request on
    // without the deadline's signal, and a gauge that kept its last reading through the stop, passed every row).
    const backSeen = await passReads(false, performance.now());
    registryHangs = true;
    const hangSeen = await passReads(true, performance.now(), 3);
    const passingStopped = await passing.stop();
    registryHangs = false;
    const standingText = await standingStream.text;
    const afterTheOrderText = await afterTheOrder.text;
    const passingEnds = passingStopped.lines.filter((l) => l.event === "listen_end");
    const passingSaid = [...exported, ...logged, ...metered, passingStopped.out, passingStopped.err, JSON.stringify(passingStopped.lines)].join("\n");
    const passLinesOf = passingStopped.err.split("\n").filter((line) => line.startsWith("listen pass:"));
    const unansweredRead = pointsOf("ob1.mcp.listen_pass.unanswered", meteredAtPass);
    /** The entry's lines of the pass as the collector had them: log records, each a line and what it says. */
    const passRecords = recordsOf(loggedAtPass).filter((record) => record.name === "ob1.listen_pass");
    /** The readings as runs of nought and of more: at rest, in the first outage, answered again, in the second, and at the stop. */
    const unansweredShape = unansweredRead.map((seconds) => (seconds > 0 ? "+" : "0")).join("").replace(/(.)\1+/g, "$1");
    assert(passing.up && bothOpen && awaySeen && backSeen && hangSeen && passHealth.listen?.open === 2 && typeof passHealth.listen?.pass?.answered === "string" && passHealth.listen.pass.unanswered_since === null
      // This entry trades no OAuth token, so its pass has no second question: no reading of one, no count of the streams that name a grant, and nothing of one on keyed /health (SMD-5037).
      && pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtPass).length === 0 && pointsOf("ob1.mcp.listen_streams.granted", meteredAtPass).length === 0 && !("grants" in passHealth.listen.pass)
      && revokedText.includes('"resultType":"complete"') && revokedText.endsWith("\n\n") && endedAfterMs > 0 && endedAfterMs < 2_000 && standingKept && standingText.includes('"resultType":"complete"')
      && passingEnds.length === 4 && passingEnds.some((l) => l.end === "revoked" && l.agent === "laptop") && passingEnds.some((l) => l.end === "stop" && l.agent === "chatgpt")
      && heldBeforeTheEnd && keptAfterTheOrder && afterTheOrderText.includes('"resultType":"complete"') && passingEnds.some((l) => l.end === "stop" && l.agent === "laptop")
      && orderedHeld && orderedText.includes('"resultType":"complete"') && orderedText.endsWith("\n\n") && orderedAfterMs > 0 && orderedAfterMs < 2_000 && keptThroughTheOrder && passingEnds.filter((l) => l.end === "ordered" && l.agent === "laptop" && (l.held_ms as number) >= 600).length === 1
      && passingStopped.code === 0 && /; 2 held streams closed; exit 0/.test(passingStopped.out) && passLinesOf.length === 3 && /^listen pass: the REST core did not say which callers stand \(503: the agent registry not read\)/.test(passLinesOf[0]) && /^listen pass: answered again, \d+ s after it first had no answer$/.test(passLinesOf[1])
      && /^listen pass: the REST core did not say which callers stand \(no answer within 0\.3 s\)/.test(passLinesOf[2])
      && unansweredShape === "0+0+0" && unansweredRead.every((seconds) => seconds >= 0 && seconds < 10)
      && JSON.stringify(passRecords.map((record) => [record.severity, record.body.state, record.under, record.body.door, record.body.event])) === JSON.stringify([["WARN", "unanswered", "", "mcp", "listen_pass"], ["INFO", "answered", "", "mcp", "listen_pass"], ["WARN", "unanswered", "", "mcp", "listen_pass"]])
      && same(passRecords.map((record) => record.body.message), passLinesOf) && passRecords[0]?.body.cause === "503: the agent registry not read" && passRecords[0].body.requests === 1 && passRecords[0].body.unanswered === 1
      && typeof passRecords[1]?.body.after_s === "number" && passRecords[2]?.body.cause === "no answer within 0.3 s"
      && ![hashKey("read-raw"), hashKey("write-raw")].some((digest) => runsOfDigest(digest).some((run) => passingSaid.includes(run))),
      `the pass in the entry, at a suite's interval: both callers' streams are kept while both stand, keyed /health saying when a pass was answered; the caller the registry revokes has its stream ended with its frame within two seconds, recorded \`revoked\`; that caller, standing again, has the stream it then holds ended by an operator's order on its name, with its frame within two seconds, recorded \`ordered\`, and the stream it opens once the order is made, held before the order has ended the other, is kept by it; that one and the other caller's are kept to the stop, which is clean; the registry away for a while is two lines on the entry's stderr, one as it begins and one as it ends; the route then left unanswered is a third, at the pass's own deadline; each line is at the collector as a log record too, ob1.listen_pass, at WARN and the one that says a pass was answered again at INFO, its body the line and what it says, under no span; ob1.mcp.listen_pass.unanswered at the collector reads 0, more in the first outage, 0 once answered, more in the second, and 0 from the stop made during it; and no run of sixteen digits of either digest in anything the entry says or sends (ended ${Math.round(endedAfterMs)} ms after the revocation, and ${Math.round(orderedAfterMs)} ms after the order, held ${passingEnds.find((l) => l.end === "ordered")?.held_ms} ms, ${orderedHeld ? "held until it" : "NOT held until it"}, the other ${keptThroughTheOrder ? "kept" : "NOT kept"}, the one opened after it ${heldBeforeTheEnd ? "held before that end" : "NOT held before that end"} and ${keptAfterTheOrder ? "kept" : "NOT kept"}; ${JSON.stringify(passHealth.listen)}; ${JSON.stringify(passingEnds.map((l) => [l.agent, l.end]))}; exit ${passingStopped.code}; ${JSON.stringify(passLinesOf.map((line) => line.slice(0, 70)))}; unanswered, as read: ${JSON.stringify(unansweredRead)}; the outage, the answer and the hang each read in an export: ${JSON.stringify([awaySeen, backSeen, hangSeen])})`);

    // …and the entry exports at the interval it is given, 250 ms: the median gap between its exports' arrivals, the
    // flush's left out, is over half an interval and under 1.8 intervals. The rows above wait for an export, each to a
    // bound of seconds, so a reader that made its exports at twice the interval or more passed them all, where main's
    // fixed sleeps failed it (review pass 3). The reader skips a tick while an export runs, so a slow machine's lag
    // adds to every gap: 1.5 intervals, tried first, left a starved run's median of 294 ms only 81 ms of room
    // (review pass 4).
    const passArrivals = meteredAt.slice(meteredAtPass, -1);
    const passGaps = passArrivals.slice(1).map((at, i) => at - passArrivals[i]).sort((a, b) => a - b);
    const passMedianGap = passGaps.length === 0 ? 0 : passGaps[Math.floor(passGaps.length / 2)];
    assert(passGaps.length >= 6 && passMedianGap > EXPORT_MS / 2 && passMedianGap < EXPORT_MS * 1.8,
      `…and the entry exports at the interval it is given, ${EXPORT_MS} ms: the median gap between its exports over half an interval and under 1.8 (${Math.round(passMedianGap)} ms, of ${passGaps.length} gap(s))`);

    /** Why an entry read nothing, where it never started: the preload's own word, if it refused a line it does not know. */
    const whyDown = (up: boolean, err: string) => (up ? "" : `; the entry did not start: ${(errorLineOf(err) ?? plainOf(err).split("\n").find((l) => l.trim() !== "") ?? "nothing on its stderr").trim().slice(0, 300)}`);
    // The entry as a server that trades OAuth tokens (SMD-5037): started with the three settings that make it one, so
    // that its pass is given the second question. Only a key caller's stream is held, which names no grant: the pass
    // asks the authorization server nothing, so none stands in here, and its own reading would be 0 throughout. The
    // preload gives it one of the suite's, 7 seconds at every reading, so that the row sees what the entry sends of
    // it: 7 at each export, and 0 from the end of its stop's drain, which the stop's flush reads. What this holds
    // is the entry's own line: that such a server sends the second question's series at all, beside the first's and
    // reading its own, that it sends 0 from the end of the stop's drain, and that it says `grants` on keyed /health.
    // The count of held streams that name a grant is held the same way, by a count of the suite's, 3, where the
    // entry's own would be 0.
    // What the row cannot show, holding no stream that names a grant: the pass asking the authorization server from
    // the entry, or the exchanger's time used. (Review pass 1: with the line that makes the gauge deleted, and with
    // the line that gives the pass its asker deleted, every row passed. Review pass 2: so it did with the guard for
    // the drain taken out.)
    const trader = await start(true, collector.port!, true, { OB1_TEST_LISTEN_PASS_MS: "150", OB1_TEST_LISTEN_PASS_DEADLINE_MS: "300", OB1_TEST_GRANTS_UNANSWERED_S: "7", OB1_TEST_GRANTED_STREAMS: "3", ...trades, ...exportsOften });
    const traderStream = toEnd(await trader.send("subscriptions/listen", listenParams, "read-raw"), 15_000);
    // Three exports of the second question's reading from here, with the stream held, some passes made meanwhile.
    const meteredAtTrader = metered.length;
    for (let waited = 0; pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtTrader).length < 3 && waited < 5_000; waited += 50) await Bun.sleep(50);
    const traderHealth = await fetch(`http://127.0.0.1:${trader.port}/mcp/health`, { headers: { "x-brain-key": "read-raw" }, signal: AbortSignal.timeout(5_000) })
      .then((res) => res.json() as Promise<{ listen?: { open?: number; pass?: { answered?: unknown; grants?: unknown } | null } }>)
      .catch(() => ({}) as { listen?: { open?: number; pass?: { answered?: unknown; grants?: unknown } | null } });
    // The REST core away until the first question's gauge reads it: the second question's reads the suite's 7
    // through that, its own reading and never the first's (review pass 1: wired to the first's, it passed every row).
    registryAway = true;
    for (let waited = 0; !pointsOf("ob1.mcp.listen_pass.unanswered", meteredAtTrader).some((seconds) => seconds > 0) && waited < 5_000; waited += 25) await Bun.sleep(25);
    registryAway = false;
    const traderStopAt = performance.now();
    const traderStopped = await trader.stop();
    await traderStream.text;
    const grantsRead = pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtTrader);
    const firstRead = pointsOf("ob1.mcp.listen_pass.unanswered", meteredAtTrader);
    const grantedRead = pointsOf("ob1.mcp.listen_streams.granted", meteredAtTrader);
    // What a series read up to its first 0, and whether it read 0 from there on. A stop with a stream held closes
    // its streams after its flush and exits after that: an export at the reader's own interval can fall between the
    // two, and reads 0 as the flush did. So the 0 of the stop's flush may be sent twice, and the rows take a run of
    // them (review pass 4: 2 of 45 stops made at a random moment sent two, and one suite run of 206 under load).
    const untilZero = (read: number[]) => {
      const at = read.indexOf(0);
      return { before: at < 0 ? read : read.slice(0, at), ended: at >= 0 && read.slice(at).every((value) => value === 0) };
    };
    const [grantedTo, grantsTo] = [untilZero(grantedRead), untilZero(grantsRead)];
    // The run of 0 alone would let a series fall to 0 before the stop, as a gauge would that read 0 while the REST
    // core is away: so what reached the collector before the stop was asked for is held too, every reading the
    // suite's (review pass 5: such a gauge, and such a count, passed every row).
    const [grantedBefore, grantsBefore] = [pointsOf("ob1.mcp.listen_streams.granted", meteredAtTrader, -Infinity, traderStopAt), pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtTrader, -Infinity, traderStopAt)];
    assert(trader.up && traderHealth.listen?.open === 1 && grantedBefore.length >= 4 && grantedBefore.every((streams) => streams === 3) && grantsBefore.length >= 4 && grantsBefore.every((seconds) => seconds === 7) && grantedTo.before.every((streams) => streams === 3) && grantedTo.ended && grantsTo.before.every((seconds) => seconds === 7) && grantsTo.ended && firstRead.length >= 3 && firstRead.some((seconds) => seconds > 0) && firstRead.every((seconds) => seconds !== 7)
      && same(traderHealth.listen.pass?.grants, { answered: null, unanswered_since: null }) && typeof traderHealth.listen.pass?.answered === "string" && !/could not be made/.test(traderStopped.err) && traderStopped.code === 0,
      `the entry as a server that trades OAuth tokens, a key caller's stream held: it sends the second question's gauge beside the first's, the reading the suite gives its pass at every export before its stop is asked for, and 0 in every export from the end of that stop's drain, through a time in which the first reads the REST core away and never that reading; the count of streams that name a grant the same way, the count the suite gives and then 0; keyed /health has \`grants\`, with nothing of it answered and no time open, beside the first question's answer; and it says of neither that it could not be made (${grantsRead.length} and ${firstRead.length} reading(s), in order ${JSON.stringify(grantsRead)}, ${grantsBefore.length} before the stop; counts ${JSON.stringify(grantedRead)}, ${grantedBefore.length} before; ${JSON.stringify(traderHealth.listen?.pass)}; exit ${traderStopped.code}${whyDown(trader.up, traderStopped.err)})`);

    // The same entry with no stream held at all, the reading given as before and the count left its own, 0: the
    // gauge is sent as read all the same. It reads through whatever is held, by the maintainer's choice of
    // 2026-12-15, where the first question's reads 0 with no stream held (review pass 3: with the entry's line
    // reading 0 where no stream names a grant, or where none is held, every row passed).
    const bare = await start(true, collector.port!, true, { OB1_TEST_LISTEN_PASS_MS: "150", OB1_TEST_LISTEN_PASS_DEADLINE_MS: "300", OB1_TEST_GRANTS_UNANSWERED_S: "7", ...trades, ...exportsOften });
    const meteredAtBare = metered.length;
    for (let waited = 0; pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtBare).length < 3 && waited < 5_000; waited += 50) await Bun.sleep(50);
    const bareStopAt = performance.now();
    const bareStopped = await bare.stop();
    const [bareGrants, bareGranted, bareOpen] = [pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtBare), pointsOf("ob1.mcp.listen_streams.granted", meteredAtBare), pointsOf("ob1.mcp.listen_streams", meteredAtBare)];
    const bareUntil = untilZero(bareGrants);
    const bareBefore = pointsOf("ob1.mcp.listen_pass.grants_unanswered", meteredAtBare, -Infinity, bareStopAt);
    assert(bare.up && bareBefore.length >= 3 && bareBefore.every((seconds) => seconds === 7) && bareUntil.before.every((seconds) => seconds === 7) && bareUntil.ended && bareGranted.length >= 4 && bareGranted.every((streams) => streams === 0)
      && bareOpen.length >= 4 && bareOpen.every((streams) => streams === 0) && !/could not be made/.test(bareStopped.err) && bareStopped.code === 0,
      `…and with no stream held at all it sends that gauge as read, the suite's reading at every export before its stop is asked for and 0 from that stop, beside a count of no stream that names a grant and a count of none open: the second question's gauge reads through whatever is held (${bareGrants.length} reading(s), in order ${JSON.stringify(bareGrants)}; counts ${JSON.stringify([...new Set(bareGranted)])} and ${JSON.stringify([...new Set(bareOpen)])}; exit ${bareStopped.code}${whyDown(bare.up, bareStopped.err)})`);

    // The holding entry cut with a collector that never answers. Its streams are closed at the bound, each with its
    // frame, and its connections after them, as a server that holds none closes its own: a call's work and a job
    // poll's that come back then are answered to no one. The flush then runs out its bound, half a second at the
    // short grace, and the work must be seen to end inside it, before the exit: ended after it, the answer would be
    // dropped by the exit alone, and the row would show nothing of the connections' close. So the work comes back
    // once the suite has seen both connections dropped, at the cut, and not at a time of its own: at the short grace
    // the cut and the exit are half a second apart, and a timed work missed one side or the other on a starved
    // machine (review pass 1: a quarter of a CPU and two busy loops, twice in two runs; main's had a second). Were
    // the connections kept open past the cut, they would drop only at the exit: so the drop must come at least
    // 150 ms before it, of the half second the flush takes after the cut, which leaves the suite 350 ms to see it
    // (review pass 2: at 250, the suite's own lag had half the room).
    let windowWorked = 0;
    const windowGate = Promise.withResolvers<void>();
    answer = (n) => (n === "thoughtStats" || n === "jobStatus" ? windowGate.promise.then(() => { windowWorked++; return ok(n === "jobStatus" ? { jobId: "job-7", kind: "scan", status: "succeeded" } : counted); }) : ok({}));
    const windowed = await start(true, silent.port!, true, shortGrace);
    const windowStreams = await Promise.all([1, 2, 3].map(async () => toEnd(await windowed.send("subscriptions/listen", listenParams))));
    const dropped = (asking: Promise<Response>) => asking.then((r) => (r.status === 599 ? "dropped" : r.text().then((t) => `${r.status} answered with ${t.length} bytes`, () => "dropped")), () => "dropped");
    const windowCall = dropped(windowed.send("tools/call", { name: "thought_stats", arguments: {} }));
    const windowPoll = dropped(fetch(`http://127.0.0.1:${windowed.port}/mcp/jobs/job-7`, { headers: { "x-brain-key": "read-raw" } }));
    await Bun.sleep(200);
    const windowAt = performance.now();
    const windowStopping = windowed.stop();
    const windowGot = await Promise.all([windowCall, windowPoll]);
    const windowDroppedMs = Math.round(performance.now() - windowAt);
    windowGate.resolve();
    const windowStopped = await windowStopping;
    const windowTexts = await Promise.all(windowStreams.map((x) => x.text));
    const windowFramed = windowTexts.filter((t) => t.includes('"resultType":"complete"')).length;
    const windowClosedMs = Math.round(Math.max(...windowStreams.map((x) => x.endedAt())) - windowAt);
    // The flush's bound after the cut, as the stop says it: the grace less its margin, a second, less the stop's own
    // time since its signal, the half-second drain among it; about 500 ms, and never more on a slow machine. Read
    // nowhere before, a flush given the close's whole second after a cut, or one not less the stop's own time,
    // passed every row here and on main (review pass 3).
    const windowFlushMs = Number(/telemetry not all sent within (\d+) ms/.exec(windowStopped.out)?.[1]);
    assert(windowed.up && windowStopped.code === 1 && windowStopped.ms > 980 && windowGot.every((x) => x === "dropped") && windowDroppedMs < windowStopped.ms - 150 && windowWorked === 2 && windowFlushMs > 0 && windowFlushMs <= 550 && windowFramed === 3 && windowStreams.every((x) => x.endedAt() - windowAt < 900) && windowStopped.lines.filter((l) => l.outcome === "cut").length === 2
      && /2 requests still in flight.*closed unfinished/.test(windowStopped.out) && /3 held streams closed; exit 1/.test(windowStopped.out),
      `a holding entry cut, its collector silent: the three streams are closed at the bound, their frames read before the flush runs out its bound (${windowClosedMs} ms), and the connections after them, so a call and a job poll whose work comes back once their connections are seen dropped, at least 150 ms before the exit, are not answered, each line \`cut\`; exit 1 (${windowGot.join(", ")}; dropped at ${windowDroppedMs} ms, ${windowWorked} work(s) come back; the flush's bound ${windowFlushMs} ms, at most 550; ${windowFramed} of 3 frames; exit ${windowStopped.code} in ${Math.round(windowStopped.ms)} ms; ${windowStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);

    // A signal before the entry's first request. It has no server to stop accepting, so its listener stays open, as
    // it always has; what is sent it then, through the flush a silent collector holds, is not served: no stream is
    // held, no call run, nothing answered by a handler the stop then closes. (Left serving, it answered a tool call
    // 200 and empty, and a client asking again 500: found in review.)
    let coldAsked = 0;
    answer = (n) => { if (n === "thoughtStats") coldAsked++; return ok(counted); };
    // At the short grace, the flush holds it a second: the requests are sent 300 ms in.
    const cold = await start(true, silent.port!, false, shortGrace);
    const coldStopping = cold.stop();
    await Bun.sleep(300);
    const coldGot = await Promise.all([cold.send("subscriptions/listen", listenParams), cold.send("tools/call", { name: "thought_stats", arguments: {} }), cold.send("tools/list", {})].map((asking) => asking.then((r) => (r.status === 599 ? "dropped" : `answered ${r.status}`))));
    const coldStopped = await coldStopping;
    answer = () => ok({});
    assert(cold.up && coldStopped.code === 0 && coldGot.every((x) => x === "dropped") && coldAsked === 0 && coldStopped.lines.length === 3 && coldStopped.lines.every((l) => l.outcome === "cut" && l.status === 0)
      && !/held|has been closed|route failed/.test(coldStopped.out + coldStopped.err),
      `a holding entry signalled before its first request serves nothing sent it after: a listen, a call and a list each dropped with its connection, the core not asked, three lines \`cut\`, no stream held and no handler's 500; exit 0 (${coldGot.join(", ")}; asked ${coldAsked}; ${JSON.stringify(coldStopped.lines.map((l) => [l.outcome, l.status]))}; ${coldStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")}; ${coldStopped.err.split("\n").filter((l) => /closed|failed/.test(l)).join(" | ").slice(0, 160)})`);

    // A request whose headers are half sent at the signal, the rest of it sent after the drain has ended. Bun keeps
    // such a connection through its stop and serves the request once it is whole, without counting it meanwhile
    // (measured on macOS and on Linux; a connection opened and never used it keeps on macOS alone). The
    // collector here never answers, so the flush holds the process for its bound, 0.8 s at the short grace: time for
    // the rest to arrive, 250 ms in. The bound is said as more than 650 ms and at most 800, the 150 ms below it room
    // for the stop's own time before the flush (review pass 2: 54 ms of it in a starved run, where 100 were allowed).
    // At this grace the close's bound, 750 ms, falls inside that too, where at 3 it was a second against 1.8 s, so a
    // flush held to the close's bound is the silent cut's to fail.
    // It is not served, by the transport of either revision: no answer, the core not asked, a line `cut`, nothing
    // from a handler already closed; and the stream beside it still gets its closing frame, the exit still 0.
    const net = await import("node:net");
    let lateAsked = 0;
    answer = (n) => { if (n === "thoughtStats") lateAsked++; return ok(counted); };
    const lateEntry = await start(true, silent.port!, true, shortGrace);
    const lateStream = toEnd(await lateEntry.send("subscriptions/listen", listenParams));
    /** A bare connection, opened now, its request line and first header written; the rest written when told, and what came back by its close. */
    const early = (port: number, modern: boolean, method = "tools/call", params: unknown = { name: "thought_stats", arguments: {} }) => new Promise<{ send: () => void; got: Promise<string> }>((opened) => {
      let got = "";
      let done: (text: string) => void = () => {};
      const gotAll = new Promise<string>((resolve) => { done = resolve; });
      const socket = net.connect(port, "127.0.0.1", () => socket.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n", () => opened({
        send: () => {
          const made = requestFor(method, params, "write-raw", { modern });
          void made.text().then((body) => socket.write(`${[...made.headers].map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
        },
        got: gotAll,
      })));
      socket.on("data", (d) => { got += d.toString(); });
      socket.on("close", () => done(got));
      socket.on("error", () => {
        done(got);
        // An entry that never came up: no connection, said as one that got nothing, so its rows fail and the suite goes on.
        opened({ send: () => {}, got: gotAll });
      });
    });
    const earlyModern = await early(lateEntry.port, true);
    const earlyLegacy = await early(lateEntry.port, false);
    await Bun.sleep(200);
    const lateAt = performance.now();
    const lateStopping = lateEntry.stop();
    await Bun.sleep(250);
    earlyModern.send();
    earlyLegacy.send();
    const lateStopped = await lateStopping;
    const lateGot = [await earlyModern.got, await earlyLegacy.got];
    const lateText = await lateStream.text;
    const lateCut = lateStopped.lines.filter((l) => l.outcome === "cut");
    const lateFlushMs = Number(/telemetry not all sent within (\d+) ms/.exec(lateStopped.out)?.[1]);
    assert(lateEntry.up && lateStopped.code === 0 && lateStopped.ms > 700 && lateStream.endedAt() - lateAt > 700 && lateFlushMs > 650 && lateFlushMs <= 800 && /telemetry not all sent within \d+ ms; 1 held stream closed; exit 0/.test(lateStopped.out) && lateText.includes('"resultType":"complete"'),
      `a stop whose flush a silent collector holds for its whole bound of 0.8 s at the short grace (said within its last 150 ms, which the close's 750 ms falls in too): the stream is closed after the flush has run it out, not before, its frame read, exit 0 (exit ${lateStopped.code} in ${Math.round(lateStopped.ms)} ms, the stream ended at ${Math.round(lateStream.endedAt() - lateAt)} ms; ${lateStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM: stopped")).join(" | ")})`);
    assert(lateGot.every((x) => x === "") && lateAsked === 0 && lateCut.length === 2 && lateCut.every((l) => l.status === 0) && !lateStopped.lines.some((l) => l.status === 500 || l.outcome === "error" || l.outcome === "unrun") && !/has been closed|route failed/.test(lateStopped.err),
      `…and a request that is whole only then, its headers half sent at the signal, in either revision: not served and not answered, the core not asked, its line \`cut\`, and no 500 from a handler already closed (${JSON.stringify(lateGot.map((x) => x.slice(0, 40)))}; asked ${lateAsked}; ${JSON.stringify(lateStopped.lines.filter((l) => l.rpc !== "subscriptions/listen").map((l) => [l.outcome, l.status]))}; ${lateStopped.err.split("\n").filter((l) => /closed|failed/.test(l)).join(" | ").slice(0, 200)})`);
    // A listen made whole during the drain, on an entry that held no stream at its signal: its headers half sent
    // then, the rest 150 ms on, while the drain waits on a call. It is served, and is then a stream the server's own
    // end would wait on to the bound, a second: the drain looks for the call all the same, ends with it, and the
    // stream is closed after it with its frame.
    answer = (n) => (n === "thoughtStats" ? Bun.sleep(600).then(() => ok(counted)) : ok({}));
    const opening = await start(true, null);
    const openingCall = opening.send("tools/call", { name: "thought_stats", arguments: {} }).then(async (r) => (r.status === 200 && /Total thoughts: 3/.test(await r.text()) ? "answered in full" : `answered ${r.status}`));
    const earlyListen = await early(opening.port, true, "subscriptions/listen", listenParams);
    await Bun.sleep(200);
    const openingStopping = opening.stop();
    await Bun.sleep(150);
    earlyListen.send();
    const openingStopped = await openingStopping;
    const openingGot = [await openingCall, await earlyListen.got];
    answer = () => ok({});
    assert(opening.up && openingStopped.code === 0 && openingStopped.ms < 900 && openingGot[0] === "answered in full" && /^HTTP\/1\.1 200/.test(openingGot[1]) && openingGot[1].includes('"resultType":"complete"')
      && /SIGTERM: no longer accepting; 1 request in flight/.test(openingStopped.out) && !/held open/.test(openingStopped.out) && /; 1 held stream closed; exit 0/.test(openingStopped.out) && openingStopped.lines.some((l) => l.rpc === "subscriptions/listen" && l.outcome === "ok"),
      `a listen made whole during the drain of an entry that held none at its signal: held, the drain ended with the call and not at its bound of a second, the stream closed after it with its frame, exit 0 (exit ${openingStopped.code} in ${Math.round(openingStopped.ms)} ms; the call ${openingGot[0]}; the listen ${JSON.stringify(openingGot[1].slice(0, 15))}, frame ${openingGot[1].includes('"resultType":"complete"')}; ${openingStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);
    // An entry that holds none and such a request: its stop waits on that connection, as it always has (Bun's own end
    // does), and serves the request once it is whole. Where the holding stop differs from it most, and what holds it apart.
    answer = (n) => (n === "thoughtStats" ? ok(counted) : ok({}));
    const waiting = await start(false);
    const earlyPlain = await early(waiting.port, true);
    await Bun.sleep(100);
    const waitingStopping = waiting.stop();
    await Bun.sleep(250);
    earlyPlain.send();
    const waitingStopped = await waitingStopping;
    const waitingGot = await earlyPlain.got;
    answer = () => ok({});
    assert(waiting.up && waitingStopped.code === 0 && waitingStopped.ms >= 240 && /^HTTP\/1\.1 200/.test(waitingGot) && /Total thoughts: 3/.test(waitingGot) && waitingStopped.lines.some((l) => l.tool === "thought_stats" && l.outcome === "ok"),
      `an entry that holds none, a request's headers half sent at its signal: the stop waits on it and serves it once whole, as before (exit ${waitingStopped.code} in ${Math.round(waitingStopped.ms)} ms; ${JSON.stringify(waitingGot.slice(0, 15))}, result ${/Total thoughts: 3/.test(waitingGot)}; ${waitingStopped.out.split("\n").filter((l) => l.startsWith("SIGTERM")).join(" | ")})`);
  } finally {
    answer = () => ok({});
    restServer.stop(true);
    collector.stop(true);
    silent.stop(true);
  }
}

console.log("\n[8g] The entry's telemetry (SMD-2287 PR 4c): its spans to a collector as open-brain-mcp, sent at its stop; the REST core's span the child of its tool call's, across two processes; a plugin tool named on its line");
{
  const { setUpTelemetry } = await import("../server-portable/otel-setup.ts");
  // The environment's own OTEL_* set aside for the section — a service name, a sampler, an exporter turned off — in this
  // process and the entry's, so each sends under its own name (review pass 2: OTEL_SERVICE_NAME failed it).
  const otelSaved = Object.entries(process.env).filter(([k]) => k.startsWith("OTEL_"));
  for (const [k] of otelSaved) delete process.env[k];
  // The entry in a process of its own and the REST core in this one, each sending its spans to one collector here.
  const received: Record<string, string[]> = {};
  const collector = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { (received[new URL(req.url).pathname] ??= []).push(await req.text()); return Response.json({}); } });
  const tracing = setUpTelemetry("open-brain-api-test", { report: { warn: () => {} }, urls: { traces: `http://127.0.0.1:${collector.port}/v1/traces` } });
  const tracedRest = createRestApp({
    core,
    init: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: [`laptop:write:${hashKey("write-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`].join(",") }),
    resolve: async (p) => ({ status: "ok", agentId: p.scope === "forward" ? "agent-f" : "agent-1" }),
    track: (run) => run(),
    log: () => {},
    plugins: () => loadPlugins("example"),
  });
  const restServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => tracedRest.fetch(req) });
  // PORT 0: the entry binds a port no one holds and says which (SMD-3296).
  const entry = atCut.child(Bun.spawn(["bun", "index.ts"], {
    cwd: import.meta.dir,
    env: { ...process.env, PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_FORWARDER_KEY: "fwd-raw", OB1_REST_URL: `http://127.0.0.1:${restServer.port}`, OB1_STOP_GRACE: "3", OB1_PLUGINS: "example", OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}` },
    stdout: "pipe",
    stderr: "pipe",
  }));
  const { port, stdout: entryOut } = await childPort(entry, 20_000);
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false);
    if (!up) await Bun.sleep(50);
  }
  const call = (id: number, name: string, args: Record<string, unknown> = {}) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "write-raw" }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) }).then((r) => r.text()).catch((e: Error) => `(unsent: ${e.message})`);
  // The SDK loads after the server answers: its start line, before the calls whose spans are read.
  const said = watchStream(entry.stderr);
  const sdk = await said.until(/ go to \S+ over OTLP\/HTTP/, 10_000);
  let out = "";
  try {
    await call(1, "thought_stats");
    await call(2, "example_recent");
    // The brain's own embedding provider failing (SMD-2892): its tool span ends as an error, not a refusal (review pass 2).
    answer = (n) => (n === "searchThoughts" ? { ok: false, refusal: { code: "EMBEDDING_PROVIDER_ERROR", retryable: false, reason: "provider_401", detail: "it answered 401", status: 401, setting: "OB1_LLM_BASE_URL" } } as never : ok({}));
    await call(3, "search_thoughts", { query: "q" });
    answer = () => ok({});
    entry.kill("SIGTERM");
    const hung = setTimeout(() => entry.kill("SIGKILL"), 10_000);
    await entry.exited;
    clearTimeout(hung);
    out = await entryOut.rest();
    await tracing.flush();
  } finally {
    entry.kill();
    restServer.stop(true);
    await tracing.shutdown().catch(() => {});
    collector.stop(true);
    for (const [k, v] of otelSaved) process.env[k] = v;
  }
  // OTLP/JSON: each export's spans under their resource; a SERVER span is kind 2, and an attribute a key and a typed value.
  type OtlpAttributes = { key: string; value: { stringValue?: string } }[];
  type OtlpSpan = { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; attributes?: OtlpAttributes };
  type OtlpResource = { resource: { attributes: OtlpAttributes }; scopeSpans: { spans: OtlpSpan[] }[] };
  const sent = (received["/v1/traces"] ?? []).flatMap((t) => (JSON.parse(t) as { resourceSpans: OtlpResource[] }).resourceSpans);
  const valueOf = (attributes: OtlpAttributes | undefined, key: string) => attributes?.find((a) => a.key === key)?.value.stringValue;
  const spansOf = (rs: OtlpResource[]) => rs.flatMap((r) => r.scopeSpans).flatMap((sc) => sc.spans);
  // The entry's spans and the REST core's, told apart by their service — not by a door, which an export holding only a
  // call's tool span would lack (review pass 1: the batch's timer firing between a call's two spans).
  const serviceOf = (r: OtlpResource) => valueOf(r.resource.attributes, "service.name");
  const entrySent = sent.filter((r) => serviceOf(r) !== tracing.serviceName);
  const service = entrySent[0] && serviceOf(entrySent[0]);
  const mcpSpans = spansOf(entrySent);
  const statsCall = mcpSpans.find((sp) => sp.name === "execute_tool thought_stats");
  const statsRequest = mcpSpans.find((sp) => sp.name === "tools/call thought_stats" && sp.kind === 2);
  const restStats = spansOf(sent.filter((r) => serviceOf(r) === tracing.serviceName)).find((sp) => sp.kind === 2 && valueOf(sp.attributes, "ob1.tool") === "thought_stats");
  assert(up && sdk && service === "open-brain-mcp" && statsRequest !== undefined && statsCall?.parentSpanId === statsRequest.spanId && statsCall.traceId === statsRequest.traceId,
    `the entry sends its spans at its stop as open-brain-mcp: a tool call's span under its request's (${service}; ${mcpSpans.map((sp) => sp.name).join(", ")})`);
  assert(statsCall !== undefined && restStats?.traceId === statsCall.traceId && restStats.parentSpanId === statsCall.spanId,
    `the REST core's request continues the tool call's traceparent: one trace across two processes (${restStats?.traceId} ${restStats?.parentSpanId} under ${statsCall?.traceId} ${statsCall?.spanId})`);
  // The plugin call's line: the second tools/call, the calls made one after the other.
  const pluginLine = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.door === "mcp" && l.rpc === "tools/call")[1];
  const keylessCall = mcpSpans.find((sp) => sp.name === "execute_tool search_thoughts");
  assert(valueOf(keylessCall?.attributes, "ob1.outcome") === "error" && valueOf(keylessCall?.attributes, "ob1.code") === "EMBEDDING_PROVIDER_ERROR",
    `an EMBEDDING_PROVIDER_ERROR's tool span at the MCP door ends \`error\` (${JSON.stringify(keylessCall?.attributes)})`);
  assert(pluginLine?.tool === "example_recent" && mcpSpans.some((sp) => sp.name === "execute_tool example_recent"),
    `a plugin tool is named on the entry's line and its span, the REST core in another process (${JSON.stringify(pluginLine)})`);
}

console.log("\n[9] The method guard, the preflight and discovery, as index.ts answers them");
{
  let r = await app.fetch(new Request("http://mcp/mcp"));
  assert(r.status === 405 && r.headers.get("allow") === "POST, OPTIONS", `GET /mcp: 405, Allow POST, OPTIONS (${r.headers.get("allow")})`);
  r = await app.fetch(new Request("http://mcp/mcp/health", { method: "PUT" }));
  assert(r.status === 405 && r.headers.get("allow") === "GET, HEAD, POST, OPTIONS", "PUT at a health path: 405 naming its GET and HEAD");
  r = await app.fetch(new Request("http://mcp/mcp", { method: "OPTIONS" }));
  assert(r.status === 200 && r.headers.get("access-control-allow-origin") === "*", "OPTIONS: the CORS preflight");
  const allowed = (r.headers.get("access-control-allow-headers") ?? "").split(", ");
  assert(["mcp-protocol-version", "mcp-method", "mcp-name"].every((h) => allowed.includes(h)), `…its allow-headers name what a 2026-07-28 POST must carry, so a browser-hosted client's preflight passes (SMD-4345: ${allowed.filter((h) => h.startsWith("mcp-")).join(", ")})`);
  r = await app.fetch(new Request("http://mcp/.well-known/oauth-protected-resource/mcp"));
  assert(r.status === 404, "an unconfigured stack's protected-resource path: 404");
}

console.log("\n[9b] The 2026-07-28 revision beside the 2025-era ones (SMD-4345 PR 2): the same caller, tools, replies, refusals and lines, with no initialize; an app given no streams holds none open");
{
  const { useRequestLog } = await import("../server-portable/telemetry.ts");
  const lines: Record<string, unknown>[] = [];
  const before = useRequestLog((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
  const last = () => lines.at(-1) ?? {};
  type Result = Record<string, unknown> & { _meta?: Record<string, unknown> };
  const resultOf = (r: Rpc) => (r.body?.result ?? {}) as Result;
  const errorOf = (r: Rpc) => (r.body?.error ?? {}) as { code?: number; message?: string; data?: { supported?: unknown } };

  // server/discover, a 2026-07-28 client's first request: this server's revisions and what it can do, in place of initialize.
  const found = await rpc("server/discover", {}, "read-raw", { modern: true });
  const d = resultOf(found);
  assert(found.status === 200 && same(d.supportedVersions, [MODERN]) && (d._meta?.["io.modelcontextprotocol/serverInfo"] as { name?: unknown } | undefined)?.name === "open-brain",
    `server/discover with a key: 200, the 2026-07-28 revision, this server by name (${found.status} ${JSON.stringify(d).slice(0, 160)})`);
  assert((d.capabilities as { tools?: { listChanged?: unknown } } | undefined)?.tools?.listChanged === false, `…and, given no streams to hold, it says it sends no list-changed notification, so a client opens no stream for one (${JSON.stringify(d.capabilities)})`);
  assert(last().rpc === "server/discover" && last().status === 200 && last().outcome === "ok" && last().agent === "chatgpt", `…its line: the method, the key's name, ok (${JSON.stringify(last())})`);
  assert(found.headers.get("access-control-allow-origin") === "*" && !found.headers.has("mcp-session-id") && /^text\/event-stream/.test(found.headers.get("content-type") ?? ""), "…answered as an event stream with the CORS headers, as a 2025-era request is, and no session id");
  const keyless = await rpc("server/discover", {}, undefined, { modern: true });
  assert(keyless.status === 200 && errorOf(keyless).code === -32001 && last().rpc === "server/discover" && last().outcome === "refused" && last().code === "UNAUTHORIZED",
    `…and with no key it is refused at the key as a 2025-era request is, the -32001 envelope, before the SDK is asked which revision it is (${keyless.status} ${JSON.stringify(keyless.body)}; ${JSON.stringify(last())})`);

  // tools/list: the caller's tools, each definition as a 2025-era client reads it, with the revision's cache fields.
  for (const key of ["write-raw", "read-raw", "cap-raw"]) {
    const legacyTools = resultOf(await rpc("tools/list", {}, key)).tools as unknown[];
    const listed = resultOf(await rpc("tools/list", {}, key, { modern: true }));
    assert(same(listed.tools, legacyTools) && legacyTools.length > 0 && listed.ttlMs === 0 && listed.cacheScope === "private" && listed.resultType === "complete",
      `tools/list for ${key}: the ${legacyTools.length} definitions a 2025-era client is given, ttlMs 0 and private (ttlMs ${listed.ttlMs}, ${listed.cacheScope})`);
  }

  // tools/call with no initialize before it: a reply and a refusal, each as a 2025-era client is given it.
  const counted = { total: 3, oldest: "2026-10-01T00:00:00Z", newest: "2026-10-02T00:00:00Z", types: { idea: 3 }, topics: { rest: 2 }, people: {}, aggregated: 3 };
  const absent = { code: "NOT_FOUND", retryable: false, id: "00000000-0000-4000-8000-000000000009" };
  answer = (n) => (n === "thoughtStats" ? ok(counted) : n === "fetch" ? refuse(absent as never) : ok({}));
  const stats = await rpc("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern: true });
  const legacyStats = await tool("thought_stats", {});
  assert(same(replyIn(stats.body), legacyStats) && expectReply(legacyStats, say.renderThoughtStats(ok(counted) as never)) && resultOf(stats).resultType === "complete", `a core tool called with no initialize: the 2025-era reply, render.ts's (${replyIn(stats.body).text.slice(0, 50)})`);
  const gone = { name: "fetch", arguments: { id: absent.id } };
  const refusedCall = await rpc("tools/call", gone, "write-raw", { modern: true });
  const refusedLine = last();
  const legacyRefused = await tool("fetch", gone.arguments);
  assert(same(replyIn(refusedCall.body), legacyRefused) && legacyRefused.isError && refusedLine.rpc === "tools/call" && refusedLine.tool === "fetch" && refusedLine.outcome === "refused" && refusedLine.code === "NOT_FOUND"
    && last().outcome === "refused" && last().code === "NOT_FOUND" && typeof refusedLine.bytes === "number",
    `a refusal: the 2025-era reply, and its line \`refused\` NOT_FOUND as that one's is (${JSON.stringify(refusedLine)})`);
  answer = () => ok({});

  // The key's refusals: the edge's, before the SDK is asked which revision a request is, so one answer for both.
  const refusals: [string, AgentOutcome | null, string][] = [["a wrong key", null, "wrong"], ["a revoked key", { status: "revoked", agentId: "agent-1", revokedAt: "2026-10-05T00:00:00Z", reason: null }, "write-raw"], ["a busy registry", { status: "busy" } as AgentOutcome, "write-raw"]];
  for (const [what, as, key] of refusals) {
    if (as) identity = as;
    const legacy = await rpc("tools/list", {}, key);
    const legacyRev = last().rev;
    const modern = await rpc("tools/list", {}, key, { modern: true });
    assert(modern.status === legacy.status && same(errorOf(modern), errorOf(legacy)) && errorOf(modern).code !== undefined && modern.headers.get("retry-after") === legacy.headers.get("retry-after"),
      `${what}: the 2025-era refusal, status, code, words and Retry-After (${modern.status} ${errorOf(modern).code})`);
    assert(legacyRev === "unnamed" && last().rev === MODERN && last().outcome === "refused", `${what}: each refusal's line says the revision its request named (SMD-4363: ${legacyRev}, ${last().rev})`);
    identity = { status: "ok", agentId: "agent-1" };
  }
  const note = await rpc("notifications/cancelled", { requestId: 1 }, "write-raw", { modern: true, notification: true });
  assert(note.status === 202 && note.body === null && last().rpc === "notifications/cancelled", `a notification: 202 and no body (${note.status})`);

  // subscriptions/listen: acknowledged honouring nothing, then ended. No stream is held open: this app is given no streams to hold, as the entry held none until SMD-4347's PR 2b-2. [9c] has an app that holds them, and [8h] the entry as it ships.
  // Read with a deadline: a server that honoured the subscription would hold this stream open for good, and the row must fail then, not wait.
  const listening = await app.fetch(requestFor("subscriptions/listen", { notifications: { toolsListChanged: true } }, "read-raw", { modern: true }));
  const listened = await Promise.race([listening.text().catch((e: Error) => `(unread: ${e.message})`), Bun.sleep(3_000).then(() => "(still open after 3 s)")]);
  const frames = framesOf(listened);
  assert(frames.length === 2 && frames[0].method === "notifications/subscriptions/acknowledged" && same(frames[0].params?.notifications, {}) && frames[1].result?.resultType === "complete",
    `subscriptions/listen: acknowledged with nothing honoured, then its result, and the stream ends (${frames.length} frames; ${JSON.stringify(frames[0]?.params?.notifications)}${frames.length === 0 ? `; ${listened}` : ""})`);
  assert(last().rpc === "subscriptions/listen" && last().outcome === "ok" && !lines.some((l) => "event" in l), `…its line written at once, not when a client leaves, and no line for an end: no stream was held (SMD-4459; ${JSON.stringify(last())}; ${lines.filter((l) => "event" in l).length} end line(s))`);

  // What the SDK's handler refuses, it refuses in its own words; the line says so by its status.
  const crossed = await rpc("tools/list", {}, "read-raw", { modern: true, headers: { "mcp-method": "tools/call" } });
  assert(crossed.status === 400 && errorOf(crossed).code === -32020 && crossed.headers.get("access-control-allow-origin") === "*" && last().status === 400 && last().outcome === "refused",
    `a header that disagrees with the body: 400, -32020, with the CORS headers (${crossed.status} ${errorOf(crossed).code}; ${JSON.stringify(last())})`);
  const future = await rpc("tools/list", {}, "read-raw", { modern: true, headers: { "mcp-protocol-version": "2027-01-01" }, envelope: { "io.modelcontextprotocol/protocolVersion": "2027-01-01" } });
  assert(future.status === 400 && errorOf(future).code === -32022 && same(errorOf(future).data?.supported, [MODERN]), `a revision this server does not serve: 400, -32022, naming the one it does (${future.status} ${JSON.stringify(errorOf(future).data)})`);
  const stale = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } }, "read-raw");
  assert(stale.status === 200 && resultOf(stale).protocolVersion === "2025-06-18" && (resultOf(stale).capabilities as { tools?: { listChanged?: unknown } } | undefined)?.tools?.listChanged === true,
    `and initialize is still answered: a 2025-era client is served as it was, its server declaring what the SDK declares (${stale.status} ${resultOf(stale).protocolVersion} ${JSON.stringify(resultOf(stale).capabilities)})`);

  // A body past the SDK's 4 MiB bound: refused 413 in the same words whichever revision it speaks, as the
  // 2025-era transport always refused one. Just under it, each is answered by its tool.
  const calling = (bytes: number) => ({ name: "capture_thought", arguments: { content: "x".repeat(bytes) } });
  const longLegacy = await rpc("tools/call", calling(5 * 1024 * 1024), "write-raw");
  const longModern = await rpc("tools/call", calling(5 * 1024 * 1024), "write-raw", { modern: true });
  assert(longLegacy.status === 413 && /must not exceed 4194304 bytes/.test(errorOf(longLegacy).message ?? ""), `a 5 MiB 2025-era call: 413 by the SDK's bound (${longLegacy.status} ${errorOf(longLegacy).message})`);
  assert(longModern.status === 413 && same(longModern.body, longLegacy.body), `…and a 5 MiB 2026-07-28 call the same, word for word: one bound for both (${longModern.status})`);
  const nearLegacy = await rpc("tools/call", calling(3 * 1024 * 1024), "write-raw");
  const nearModern = await rpc("tools/call", calling(3 * 1024 * 1024), "write-raw", { modern: true });
  assert(nearLegacy.status === 200 && nearLegacy.body?.result !== undefined && same(replyIn(nearModern.body), replyIn(nearLegacy.body)) && nearModern.status === 200, `a 3 MiB call, either revision: answered by its tool (${nearLegacy.status}, ${nearModern.status})`);

  // The line says which revision each request named (SMD-4363), read in revisionOf's order: a 2026-07-28 request's
  // envelope; what an initialize offers; a 2025-era request's header once it has one; `unnamed` with none; `other` for
  // a string that is no revision this server serves. Read for a request refused at the key too. Never the caller's own text.
  {
    const revOf = async (method: string, params: unknown, key: string | undefined, opts: RpcOpts = {}) => { await rpc(method, params, key, opts); return last().rev; };
    const offered = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } };
    const got = {
      modern: await revOf("tools/list", {}, "read-raw", { modern: true }),
      modernKeyless: await revOf("server/discover", {}, undefined, { modern: true }),
      legacyBare: await revOf("tools/list", {}, "read-raw"),
      legacyHeader: await revOf("tools/list", {}, "read-raw", { headers: { "mcp-protocol-version": "2025-06-18" } }),
      initialize: await revOf("initialize", offered, "read-raw"),
      notServed: await revOf("tools/list", {}, "read-raw", { modern: true, headers: { "mcp-protocol-version": "2027-01-01" }, envelope: { "io.modelcontextprotocol/protocolVersion": "2027-01-01" } }),
      madeUp: await revOf("tools/list", {}, "read-raw", { headers: { "mcp-protocol-version": "the private thought" } }),
      // The envelope against a header that disagrees (the handler refuses the request): the body is the request's word on itself.
      crossed: await revOf("tools/list", {}, "read-raw", { modern: true, headers: { "mcp-protocol-version": "2025-06-18" } }),
      // An initialize under a header: the offer, which is what the transport acts on.
      initializeUnderHeader: await revOf("initialize", { ...offered, protocolVersion: "2025-11-25" }, "read-raw", { headers: { "mcp-protocol-version": "2025-03-26" } }),
      // An initialize that carries the envelope is a 2026-07-28 request to the SDK, whatever it offers: the envelope's.
      initializeEnveloped: await revOf("initialize", { ...offered }, "read-raw", { modern: true }),
      // A caller's own `unnamed` is not the route's word.
      saysUnnamed: await revOf("tools/list", {}, "read-raw", { headers: { "mcp-protocol-version": "unnamed" } }),
      // An envelope whose revision is no string is no envelope: the header's stands.
      oddEnvelope: await revOf("tools/list", {}, "read-raw", { modern: true, headers: { "mcp-protocol-version": "2026-07-28" }, envelope: { "io.modelcontextprotocol/protocolVersion": 7 } }),
    };
    // A batch, which only 2025-03-26 has and which carries no header: none named.
    await (await app.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw" }, body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]) }))).text();
    const batchLine = last();
    assert(batchLine.rpc === "batch" && batchLine.rev === "unnamed", `a batch with no header: \`unnamed\` (${JSON.stringify(batchLine)})`);
    // Under a header a batch is the header's: an array is read by its header alone.
    await (await app.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw", "mcp-protocol-version": "2025-03-26" }, body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]) }))).text();
    assert(last().rpc === "batch" && last().rev === "2025-03-26", `a batch under a header: the header's (${JSON.stringify(last())})`);
    // An initialize whose envelope is not whole is a 2025-era handshake to the SDK, and answered as one; its line says what the envelope claimed.
    const half = await rpc("initialize", { ...offered, protocolVersion: "2025-11-25", _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } }, "read-raw");
    assert(half.status === 200 && resultOf(half).protocolVersion === "2025-11-25" && last().rev === MODERN,
      `an initialize claiming 2026-07-28 in an envelope that is not whole: answered as a 2025-era handshake, and the line says the claim (${half.status} ${JSON.stringify(half.body)}; ${last().rev})`);
    const { initializeUnderHeader, initializeEnveloped, saysUnnamed, oddEnvelope, ...plain } = got;
    assert(initializeUnderHeader === "2025-11-25" && initializeEnveloped === MODERN && saysUnnamed === "other" && oddEnvelope === MODERN,
      `an initialize under a 2025-era header is its offer, and one carrying the envelope is the envelope's; a header that says \`unnamed\` is \`other\`; an envelope whose revision is no string leaves the header's (${initializeUnderHeader}, ${initializeEnveloped}, ${saysUnnamed}, ${oddEnvelope})`);
    assert(same(plain, { modern: MODERN, modernKeyless: MODERN, legacyBare: "unnamed", legacyHeader: "2025-06-18", initialize: "2025-06-18", notServed: "other", madeUp: "other", crossed: MODERN }),
      `each line's \`rev\`: the envelope's, a keyless request's too, and over a header that disagrees; a 2025-era header's, an initialize's offer, \`unnamed\` with none, \`other\` for a revision not served and for a made-up string (${JSON.stringify(got)})`);
    // Every field but the clock's: `ts` holds the year, and this row must not start failing on a date.
    const said = lines.map(({ ts: _ts, ...rest }) => JSON.stringify(rest));
    assert(!said.some((l) => l.includes("private") || l.includes("2027-01-01")), "…and nothing of a caller's own text on any line");
    // The list telemetry.ts holds is what this server serves, read from the installed SDK both ways: its 2025-era
    // list by its export, and its 2026-07-28 family by what server/discover answers here (the SDK keeps that list
    // apart and exports none of it). A bump that serves another revision of either family fails this row.
    const { MCP_REVISIONS } = await import("../server-portable/telemetry.ts");
    const { SUPPORTED_PROTOCOL_VERSIONS } = await import("@modelcontextprotocol/server");
    const discovered = (resultOf(await rpc("server/discover", {}, "read-raw", { modern: true })).supportedVersions ?? []) as string[];
    const served = [...discovered, ...SUPPORTED_PROTOCOL_VERSIONS, "unnamed"].sort();
    assert(discovered.length > 0 && same([...MCP_REVISIONS].sort(), served), `the revisions a line may name are what server/discover answers, the SDK's 2025-era list and \`unnamed\` (${[...MCP_REVISIONS].sort().join(", ")} against ${served.join(", ")})`);
    // A body that is no JSON, and one that is no request, still have a line: the header's word, or `unnamed`.
    const raw = async (body: string, headers: Record<string, string> = {}) => {
      await (await app.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": "read-raw", ...headers }, body }))).text();
      return last();
    };
    const notJson = await raw("{not json", { "mcp-protocol-version": "2025-06-18" });
    const noRequest = await raw("{}");
    assert(notJson.rev === "2025-06-18" && notJson.rpc === undefined && noRequest.rev === "unnamed" && noRequest.rpc === undefined,
      `a body that is no JSON under a header: the header's; a body that is no request: \`unnamed\`; neither a method (${JSON.stringify(notJson)}; ${JSON.stringify(noRequest)})`);
    // revisionOf by itself, one guard at a time, on what no request above sends. What it returns, before the line holds it:
    // the empty string is its word for "named, and no revision", which the line writes `other`.
    const V = "io.modelcontextprotocol/protocolVersion";
    const names = (headers: Record<string, string>, body: unknown): string => {
      try { return revisionOf(new Headers(headers), body === undefined ? null : parsedBody(JSON.stringify(body))); } catch (err) { return `threw: ${err}`; }
    };
    const alone = {
      offerElsewhere: names({}, { method: "tools/list", params: { protocolVersion: "2025-06-18" } }),
      offerNoString: names({}, { method: "initialize", params: { protocolVersion: 20250618 } }),
      emptyEnvelope: names({ "mcp-protocol-version": "2025-06-18" }, { method: "tools/list", params: { _meta: { [V]: "" } } }),
      oddEnvelopeOffer: names({}, { method: "initialize", params: { protocolVersion: "2025-06-18", _meta: { [V]: 7 } } }),
      arrayOfOne: names({}, [{ method: "initialize", params: { protocolVersion: "2025-03-26" } }]),
      emptyHeader: names({ "mcp-protocol-version": "" }, { method: "tools/list" }),
      saysUnnamed: names({ "mcp-protocol-version": "unnamed" }, { method: "tools/list" }),
      unread: names({ "mcp-protocol-version": "2025-06-18" }, undefined),
      unreadBare: names({}, undefined),
    };
    assert(same(alone, { offerElsewhere: "unnamed", offerNoString: "unnamed", emptyEnvelope: "", oddEnvelopeOffer: "2025-06-18", arrayOfOne: "unnamed", emptyHeader: "", saysUnnamed: "", unread: "2025-06-18", unreadBare: "unnamed" }),
      `revisionOf alone: an offer is an initialize's and a string; an empty envelope or header named something, no revision; an envelope that is no string leaves the offer; an array of one is read by its header; a caller's \`unnamed\` is not its word; a body unread leaves the header's (${JSON.stringify(alone)})`);
  }

  /** A request's body behind this many byte-order marks, as bytes, which is what a client's body is: the runtime's read of a string body is not a client's. */
  const behindMarks = async (marks: number, made: Request) => {
    const json = new TextEncoder().encode(await made.text());
    const body = new Uint8Array(marks * 3 + json.length);
    for (let i = 0; i < marks; i++) body.set([0xef, 0xbb, 0xbf], i * 3);
    body.set(json, marks * 3);
    return new Request(made.url, { method: "POST", headers: made.headers, body, signal: made.signal });
  };
  // A body behind byte-order marks (SMD-4460). The runtime's read of a body's bytes drops one mark and the SDK's decoder
  // one more, so behind two a call is served, and its line says what an unmarked one's says, in either revision: its
  // method, its tool, its revision (an initialize's offer is read from its body), and `unrun` for a call that never ran,
  // by the count of calls read from the same parse. Behind three the SDK refuses it, 400, -32700, and the line names no
  // method: not a call the SDK never read, `unrun`. With the route's parse reading the text plainly, behind two the line
  // named no method or tool and a call that never ran was `ok`; with every mark dropped, behind three it was `unrun`.
  {
    const said = async (marks: number, method: string, params: unknown, modern: boolean) => {
      const r = await app.fetch(await behindMarks(marks, requestFor(method, params, "write-raw", { modern })));
      const message = firstMessage(await r.text()) ?? {};
      const { rpc, tool, rev, status, outcome, code } = last();
      return { status: r.status, result: message.result, error: (message.error as { code?: unknown } | undefined)?.code, line: { rpc, tool, rev, status, outcome, code } };
    };
    answer = (n) => (n === "thoughtStats" ? ok(counted) : ok({}));
    const statsCall = { name: "thought_stats", arguments: {} };
    const missingCall = { name: "no_such_tool", arguments: {} };
    for (const modern of [false, true]) {
      const era = modern ? "2026-07-28" : "2025-era";
      const plain = await said(0, "tools/call", statsCall, modern);
      const [one, two, three] = [await said(1, "tools/call", statsCall, modern), await said(2, "tools/call", statsCall, modern), await said(3, "tools/call", statsCall, modern)];
      assert(plain.status === 200 && plain.result !== undefined && plain.line.rpc === "tools/call" && plain.line.tool === "thought_stats" && plain.line.outcome === "ok" && plain.line.rev === (modern ? MODERN : "unnamed")
        && [one, two].every((m) => same(m, plain)),
        `a ${era} tools/call behind one or two byte-order marks: served as an unmarked one is, its line the same, naming tools/call and its tool (${JSON.stringify([plain.line, one.line, two.line])})`);
      assert(three.status === 400 && three.error === -32700 && three.line.rpc === undefined && three.line.tool === undefined && three.line.outcome === "refused",
        `…and behind three, refused by the SDK as a body it cannot parse, its line naming no method or tool, never a call \`unrun\` (${three.status} ${three.error}; ${JSON.stringify(three.line)})`);
      const [plainMissing, twoMissing] = [await said(0, "tools/call", missingCall, modern), await said(2, "tools/call", missingCall, modern)];
      assert(plainMissing.line.outcome === "unrun" && same(twoMissing, plainMissing),
        `a ${era} call of a tool the caller has not, behind two marks: \`unrun\` as an unmarked one is, never \`ok\` (${JSON.stringify([plainMissing.line, twoMissing.line])})`);
    }
    const offer = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } };
    const [plainOffer, twoOffer] = [await said(0, "initialize", offer, false), await said(2, "initialize", offer, false)];
    assert(plainOffer.line.rev === "2025-06-18" && plainOffer.line.rpc === "initialize" && twoOffer.status === 200 && same(twoOffer.line, plainOffer.line),
      `an initialize behind two marks: its line the unmarked one's, the revision its body offers (${JSON.stringify([plainOffer.line, twoOffer.line])})`);
    // The key's refusals read the body as the SDK would: a request behind two marks is refused under its own id, and a
    // notification so sent bare, as unmarked ones are, while the line names the method (review pass 1: the refusal read
    // it plainly, answering id null, and a notification a JSON-RPC error, its line naming the notification).
    const refusedAs = async (marks: number, key: string, modern: boolean, notification: boolean) => {
      const made = requestFor(notification ? "notifications/cancelled" : "tools/call", notification ? { requestId: 1 } : statsCall, key, { modern, notification });
      const sent = await made.clone().json() as { id?: unknown };
      const r = await app.fetch(await behindMarks(marks, made));
      const text = await r.text();
      const message = firstMessage(text);
      const { rpc, tool, outcome, code } = last();
      return { status: r.status, retryAfter: r.headers.get("retry-after"), echoed: message ? message.id === sent.id : null, error: message?.error ?? null, empty: text === "", line: { rpc, tool, outcome, code } };
    };
    for (const [what, as, key] of refusals) {
      if (as) identity = as;
      for (const modern of [false, true]) {
        const era = modern ? "2026-07-28" : "2025-era";
        const [plainCall, twoCall] = [await refusedAs(0, key, modern, false), await refusedAs(2, key, modern, false)];
        const [plainNote, twoNote] = [await refusedAs(0, key, modern, true), await refusedAs(2, key, modern, true)];
        assert(plainCall.echoed === true && plainCall.error !== null && plainCall.line.rpc === "tools/call" && plainCall.line.tool === "thought_stats" && plainCall.line.outcome === "refused" && same(twoCall, plainCall),
          `${what}, a ${era} tools/call behind two marks: refused under its own id, as an unmarked one is, its line naming the call (${JSON.stringify([plainCall, twoCall])})`);
        assert(plainNote.empty && plainNote.line.rpc === "notifications/cancelled" && plainNote.line.outcome === "refused" && same(twoNote, plainNote),
          `${what}, a ${era} notification behind two marks: refused bare, as an unmarked one is, never a JSON-RPC error (${JSON.stringify([plainNote, twoNote])})`);
      }
      identity = { status: "ok", agentId: "agent-1" };
    }
    answer = () => ok({});
  }

  // A request the SDK's rule cannot place goes to the handler, which refuses it in its own words: a 2025-era
  // `initialize` under a 2026-07-28 header was served before this, and is a 400 now.
  const mixed = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } }, "read-raw", { headers: { "mcp-protocol-version": MODERN } });
  assert(mixed.status === 400 && errorOf(mixed).code === -32020 && last().status === 400, `a 2025-era initialize under a 2026-07-28 header: the handler's 400, -32020, not served (${mixed.status} ${errorOf(mixed).code})`);

  // Two callers at once through the one handler: each its own server, by the function its own request handed over.
  // Each key's own count, asked one at a time of the 2025-era path first: three different numbers, so a crossed list shows.
  const own = new Map<string, number>();
  for (const key of ["write-raw", "read-raw", "cap-raw"]) own.set(key, ((resultOf(await rpc("tools/list", {}, key)).tools as unknown[] | undefined) ?? []).length);
  const together = await Promise.all(["write-raw", "read-raw", "cap-raw", "write-raw", "read-raw", "cap-raw"].map(async (key) => [key, ((resultOf(await rpc("tools/list", {}, key, { modern: true })).tools as unknown[] | undefined) ?? []).length] as const));
  assert(new Set(own.values()).size === 3 && together.every(([key, n]) => n === own.get(key) && n > 0), `six 2026-07-28 requests at once under three keys: each its own key's list (${together.map(([k, n]) => `${k} ${n}`).join(", ")})`);

  // A fault building the server (here a plugin's tool named as a core tool is): this server's 500, said once in
  // the log as a route's throw, for both. The SDK's handler catches it and would say it nowhere.
  const clash = definePlugin({ name: "clash-kit", title: "C", description: "A plugin whose one operation is given a core tool's name below.", operations: { look: operation({ title: "L", description: "d", scope: "read", method: "GET", path: "/look", input: {}, output: {}, async handler() { return pluginOk({}); } }) } });
  // Loaded as a manifest must be, then its operation renamed past the manifest's own check, which refuses the name.
  const clashed = loadPlugins("clash-kit", [clash]).map((pl) => ({ ...pl, operations: pl.operations.map((o) => ({ ...o, tool: "thought_stats" })) }));
  for (const modern of [false, true]) {
    const era = modern ? "2026-07-28" : "2025-era";
    const said: string[] = [];
    const clashing = createMcpApp({ rest, plugins: () => clashed, edge: () => ({ configured: false, origin: null }), warn: (l) => said.push(l) });
    const failed = await clashing.fetch(requestFor("tools/list", {}, "write-raw", { modern }));
    const text = await failed.text();
    assert(failed.status === 500 && text === "Internal Server Error" && said.length === 1 && /POST a route failed/.test(said[0]) && /thought_stats is already registered/.test(said[0]) && last().status === 500 && last().outcome === "error",
      `a ${era} request whose server cannot be built: 500 in this server's words, one line naming the fault, its line \`error\` (${failed.status} ${text.slice(0, 60)}; ${said.join(" | ").slice(0, 110)})`);
  }

  // A slow call: comment frames keep its stream open, and a client that lets go of the answer mid-call is `abandoned`, for both.
  const slowWarned: string[] = [];
  const slow = createMcpApp({
    rest: createRestClient({ baseUrl: "http://api.ob1.internal", forwarderKey: "fwd-raw", fetch: async (req) => { if (!new URL(req.url).pathname.endsWith("/whoami")) await Bun.sleep(400); return restApp.fetch(req); } }),
    edge: () => ({ configured: false, origin: null }), warn: (l) => slowWarned.push(l), keepalive: { intervalMs: 25, maxMs: 60_000 },
  });
  for (const modern of [false, true]) {
    const era = modern ? "2026-07-28" : "2025-era";
    const text = await (await slow.fetch(requestFor("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern }))).text();
    const comments = text.split("\n").filter((l) => l.startsWith(":"));
    assert(comments.length >= 1 && firstMessage(text)?.result !== undefined, `a slow ${era} call: kept open by comment frames, then answered (${comments.length} frames)`);
    // The answer let go of at once, as a runtime does when its client leaves: the stream's cancel, not the request's signal.
    const linesBefore = lines.length;
    const answer = await slow.fetch(requestFor("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern }));
    await answer.body?.cancel();
    for (let waited = 0; lines.length === linesBefore && waited < 5_000; waited += 20) await Bun.sleep(20);
    assert(lines.length === linesBefore + 1 && last().rpc === "tools/call" && last().tool === "thought_stats" && last().outcome === "abandoned", `a ${era} call whose client lets go of the answer: its line \`abandoned\` (${JSON.stringify(last())})`);
    // Behind two byte-order marks, the log names the call as the request's line does (SMD-4460: it said `?`).
    const linesBeforeMarked = lines.length;
    const marked = await slow.fetch(await behindMarks(2, requestFor("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern })));
    await marked.body?.cancel();
    for (let waited = 0; lines.length === linesBeforeMarked && waited < 5_000; waited += 20) await Bun.sleep(20);
    assert(lines.length === linesBeforeMarked + 1 && last().rpc === "tools/call" && last().tool === "thought_stats" && last().outcome === "abandoned"
      && /^request abandoned by the client after [\d.]+ s: tools\/call thought_stats — /.test(slowWarned.at(-1) ?? ""),
      `…and one behind two byte-order marks: its line and the log's both name the call (${JSON.stringify(last())}; ${(slowWarned.at(-1) ?? "").slice(0, 80)})`);
  }
  useRequestLog(before);
}

console.log("\n[9c] A listen stream held open (SMD-4347 PR 2a): its line as it opens, no stall and no abandonment, a place under two bounds, a line of its own at its end (SMD-4459); the entry holds them (PR 2b-2)");
{
  const { useRequestLog } = await import("../server-portable/telemetry.ts");
  const { createListenStreams, HOLD_LISTEN_STREAMS, LISTEN_STREAMS_MAX, LISTEN_STREAMS_PER_CALLER } = await import("./listen-streams.ts");
  const lines: Record<string, unknown>[] = [];
  const before = useRequestLog((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
  const last = () => lines.at(-1) ?? {};
  /** The lines for a stream's end (SMD-4459), which are no request's. */
  const endsSaid = () => lines.filter((l) => l.event === "listen_end");
  // The app's own warnings, and the keepalive wrapper's, which goes to console.warn: both are read for what a held stream must not say.
  const said: string[] = [];
  const warnBefore = console.warn;
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  // An app that holds listen streams: three at most, two under one name, and a stall bound of 200 ms, so a row can outlast it.
  const streams = createListenStreams(true, 3, 2);
  const holding = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (l) => said.push(l), listen: streams, keepalive: { intervalMs: 20, maxMs: 200 } });
  const ask = (key: string, params: unknown = listenParams, opts: RpcOpts = {}) =>
    Promise.race([Promise.resolve(holding.fetch(requestFor("subscriptions/listen", params, key, { modern: true, ...opts }))), Bun.sleep(5_000).then(() => new Response("(never answered)", { status: 599 }))]);
  /** An answer's text, read under a deadline: a stream held open where an answer in one piece was due is said, and holds the suite up no longer. */
  const textUnder = (r: Response): Promise<string> => Promise.race([r.text().catch((e: Error) => `(unread: ${e.message})`), Bun.sleep(500).then(() => "(still open)")]);
  /** A refusal's body, read under a deadline: a stream held open where a refusal was due is said, and holds the suite up no longer. */
  const refusalOf = async (r: Response): Promise<{ id?: unknown; error?: { code?: number; message?: string } }> => {
    const text = await textUnder(r);
    if (text === "(still open)") return { error: { message: "(no refusal: a stream, held open)" } };
    try {
      return JSON.parse(text);
    } catch {
      return { error: { message: `(no refusal: ${text.slice(0, 80)})` } };
    }
  };

  // The entry holds them, and its bounds are the ones the page gives.
  assert(HOLD_LISTEN_STREAMS === true && createListenStreams().hold === true && createListenStreams(false).hold === false && LISTEN_STREAMS_MAX === 256 && LISTEN_STREAMS_PER_CALLER === 32,
    `the entry's own setting: streams held, since SMD-4347's last pull request, and the bounds 256 and 32 (${HOLD_LISTEN_STREAMS}, ${LISTEN_STREAMS_MAX}, ${LISTEN_STREAMS_PER_CALLER})`);

  // What a client is told: the capability, which is what makes it open a stream.
  const told = ((await rpc("server/discover", {}, "read-raw", { modern: true, app: holding })).body?.result ?? {}) as { capabilities?: { tools?: { listChanged?: unknown } } };
  assert(told.capabilities?.tools?.listChanged === true, `an app that holds streams says so: tools.listChanged true (${JSON.stringify(told.capabilities)})`);

  // One stream, held: acknowledged with what it asked for, not ended, counted, and its line written as it opened.
  const linesBefore = lines.length;
  const firstAsked = performance.now();
  const first = reading(await ask("write-raw"));
  const firstOpened = performance.now();
  const opened = await first.read(300);
  const ack = framesOf(opened.text);
  assert(first.status === 200 && /^text\/event-stream/.test(first.type) && ack.length === 1 && ack[0].method === "notifications/subscriptions/acknowledged" && same(ack[0].params?.notifications, { toolsListChanged: true }) && !opened.ended && streams.count === 1,
    `a listen stream: acknowledged with what it asked for, and held open, one counted (${first.status} ${first.type}; ${JSON.stringify(ack)}; ended ${opened.ended}; open ${streams.count})`);
  assert(lines.length === linesBefore + 1 && last().rpc === "subscriptions/listen" && last().rev === "2026-07-28" && last().agent === "laptop" && last().status === 200 && last().outcome === "ok" && typeof last().ms === "number" && (last().ms as number) < 250 && !("code" in last()),
    `…its line written as it opened, ok, its ms the time to open it (${JSON.stringify(last())})`);

  // Past the stall bound: still open, no second line, no word of a stall, and no frame of the wrapper's own.
  const later = await first.read(500);
  assert(!later.ended && lines.length === linesBefore + 1 && !said.some((l) => /still running|stalled/.test(l)) && !later.text.includes(": keepalive"),
    `…and past the stall bound it is still open: no \`stalled\` line, no warning, no keepalive frame of this server's own (ended ${later.ended}; ${lines.length - linesBefore} line(s); ${JSON.stringify(said)}; ${JSON.stringify(later.text)})`);

  // Its client lets it go: the place given back, and one line more, for its end (SMD-4459): a record of its own
  // kind, with how it ended and how long it was held. A client that closes its stream has abandoned no call.
  const firstClosing = performance.now();
  await first.close();
  const gone = await until(() => streams.count === 0 && endsSaid().length === 1);
  const firstGone = performance.now();
  const firstEnd = endsSaid()[0] ?? {};
  assert(gone && lines.length === linesBefore + 2 && last() === firstEnd && Object.keys(firstEnd).join() === "ts,door,event,agent,end,held_ms" && firstEnd.door === "mcp" && firstEnd.agent === "laptop" && firstEnd.end === "client"
    && (firstEnd.held_ms as number) >= firstClosing - firstOpened - 1 && (firstEnd.held_ms as number) <= firstGone - firstAsked + 1 && !said.some((l) => /abandoned/.test(l)),
    `…and when its client closes it the place is given back, and one line says its end: \`listen_end\`, \`client\`, held as long as it was, with no outcome and no word of abandonment (open ${streams.count}; ${JSON.stringify(firstEnd)}; closed ${Math.round(firstClosing - firstOpened)} to ${Math.round(firstGone - firstAsked)} ms on; ${JSON.stringify(said)})`);

  // A client gone by its request's signal, as a dropped connection is: the same.
  const dropped = new AbortController();
  const second = reading(await ask("write-raw", undefined, { signal: dropped.signal }));
  await second.read(100);
  const heldTwo = streams.count;
  dropped.abort();
  const goneTwo = await until(() => streams.count === 0);
  // Said by the abort alone, before anything lets go of the stream: in process nothing cancels it as a runtime would.
  const saidAtAbort = await until(() => endsSaid().length === 2);
  await second.close();
  await Bun.sleep(30);
  assert(heldTwo === 1 && goneTwo && saidAtAbort && endsSaid().length === 2 && endsSaid()[1].end === "client" && !said.some((l) => /abandoned|cut off/.test(l)),
    `a held stream whose connection drops: its place given back, and its end said at the request's abort, once, \`client\` as a stream its client closed is, the server being told one thing for both (held ${heldTwo}, open ${streams.count}; said at the abort ${saidAtAbort}; ${JSON.stringify(endsSaid().slice(1))}; ${JSON.stringify(said)})`);

  // The two bounds. Two under one name, and a third is refused in the SDK's own shape, its line `refused` with a code.
  const a1 = reading(await ask("write-raw"));
  const a2 = reading(await ask("write-raw"));
  await a1.read(100);
  await a2.read(100);
  const overCaller = await ask("write-raw");
  const overCallerBody = await refusalOf(overCaller);
  assert(overCaller.status === 200 && overCallerBody.error?.code === -32603 && /this caller holds as many/.test(overCallerBody.error?.message ?? "") && overCallerBody.id !== undefined && overCallerBody.id !== null && streams.count === 2
    && last().rpc === "subscriptions/listen" && last().outcome === "refused" && last().code === "LISTEN_CALLER_FULL" && last().agent === "laptop" && last().status === 200 && overCaller.headers.get("access-control-allow-origin") === "*",
    `a third stream under a name that may hold two: refused, a 200 carrying -32603 and the request's id, its line \`refused\` LISTEN_CALLER_FULL (${overCaller.status} ${JSON.stringify(overCallerBody)}; open ${streams.count}; ${JSON.stringify(last())})`);
  // A refusal is the end of its request: its client going afterwards writes nothing more.
  const refusedThenGone = new AbortController();
  await refusalOf(await ask("write-raw", undefined, { signal: refusedThenGone.signal }));
  const linesAtRefusal = lines.length;
  refusedThenGone.abort();
  await Bun.sleep(30);
  assert(lines.length === linesAtRefusal && !said.some((l) => /abandoned/.test(l)), `…and a client that goes after its refusal has abandoned nothing: no line, no warning (${lines.length - linesAtRefusal} line(s); ${JSON.stringify(said)})`);
  // Another name has its own share, up to the server's bound; past that, any name is refused.
  const b1 = reading(await ask("read-raw"));
  await b1.read(100);
  const overServer = await ask("cap-raw");
  const overServerBody = await refusalOf(overServer);
  assert(streams.count === 3 && overServer.status === 200 && overServerBody.error?.code === -32603 && /this server holds no more/.test(overServerBody.error?.message ?? "") && last().outcome === "refused" && last().code === "LISTEN_SERVER_FULL",
    `another name has its own share, to the server's bound of three; a fourth, under a third name, is refused (open ${streams.count}; ${overServer.status} ${JSON.stringify(overServerBody)}; ${JSON.stringify(last())})`);
  // What keyed /health says of them (SMD-4458): how many are open, the two bounds a refusal is read against, and each
  // caller's share, the most first. The two refusals above took nothing.
  const healthOf = async (from: { fetch: (r: Request) => Response | Promise<Response> } = holding) => {
    answer = () => ({ version: "1.0.0" });
    try {
      const r = await from.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "read-raw" } }));
      const text = await r.text();
      try {
        return JSON.parse(text) as { version?: unknown; oauth?: unknown; listen?: unknown };
      } catch {
        // Liveness, or anything that is no record: said, so its row fails and the section goes on.
        return { version: `(no record: ${text.slice(0, 40)})` };
      }
    } finally {
      answer = () => ok({});
    }
  };
  const atBound = await healthOf();
  assert(atBound.version === "1.0.0" && atBound.oauth !== undefined && same(atBound.listen, { open: 3, max: 3, perCaller: 2, callers: [{ name: "laptop", open: 2 }, { name: "chatgpt", open: 1 }], pass: null }),
    `keyed /health on a server that holds streams: beside the record, three open of three, two a caller, each caller's share, the most first, and no pass's word where the app was given no pass; a refusal at either bound left the count where it was (${JSON.stringify(atBound.listen)})`);
  // The streams whose end is still to be said are the streams open (SMD-4459): those ended above are not kept.
  assert(endsSaid().length === 2 && streams.unsaid() === 3, `…and the streams whose end is unsaid are those three: one whose end was said is kept no longer (${streams.unsaid()} unsaid; ${endsSaid().length} end(s) said so far)`);
  // A place given back is a place to take: one stream closed, and the name refused a moment ago is held.
  await a1.close();
  await until(() => streams.count === 2);
  const afterOne = await healthOf();
  assert(same(afterOne.listen, { open: 2, max: 3, perCaller: 2, callers: [{ name: "chatgpt", open: 1 }, { name: "laptop", open: 1 }], pass: null }),
    `…and after one stream's client closes it the count has fallen by one, its caller's with it; equal shares are in name order (${JSON.stringify(afterOne.listen)})`);
  const c1 = reading(await ask("cap-raw"));
  const c1Opened = await c1.read(100);
  assert(streams.count === 3 && c1.status === 200 && framesOf(c1Opened.text)[0]?.method === "notifications/subscriptions/acknowledged" && !c1Opened.ended, `a place given back is taken by the next to ask (open ${streams.count}; ${c1.status})`);
  for (const r of [a2, b1, c1]) await r.close();
  const emptied = await until(() => streams.count === 0);
  assert(emptied && streams.unsaid() === 0, `every stream closed, none counted and none kept for an end unsaid (open ${streams.count}; ${streams.unsaid()} unsaid)`);
  // With none open the field is still there, the bounds with it; an app that holds none says nothing of streams,
  // given streams' settings that hold none or given none.
  const noneOpen = await healthOf();
  const givenAndOff = await healthOf(createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (l) => said.push(l), listen: createListenStreams(false) }));
  const holdsNone = await healthOf(app);
  assert(same(noneOpen.listen, { open: 0, max: 3, perCaller: 2, callers: [], pass: null }) && holdsNone.version === "1.0.0" && holdsNone.oauth !== undefined && !("listen" in holdsNone) && givenAndOff.version === "1.0.0" && !("listen" in givenAndOff),
    `keyed /health with no stream open says none, and its bounds; an app that holds none has no such field, given streams' settings that hold none or no streams' settings at all (${JSON.stringify(noneOpen.listen)}; ${JSON.stringify(Object.keys(givenAndOff))}; ${JSON.stringify(Object.keys(holdsNone))})`);

  // A name's count is its streams still open: with one of its two closed it may open one more, and not two.
  const n1 = reading(await ask("write-raw"));
  const n2 = reading(await ask("write-raw"));
  await n1.read(50);
  await n2.read(50);
  await n1.close();
  await until(() => streams.count === 1);
  const n3 = reading(await ask("write-raw"));
  await n3.read(50);
  const n4Body = await refusalOf(await ask("write-raw"));
  assert(n3.status === 200 && streams.count === 2 && n4Body.error?.code === -32603 && /this caller holds as many/.test(n4Body.error?.message ?? ""), `a name with one of its two streams closed may open one more, and is refused a second (open ${streams.count}; ${JSON.stringify(n4Body)})`);
  await n2.close();
  await n3.close();
  await until(() => streams.count === 0);

  // A listen that asks for nothing this server sends is acknowledged and ended by the SDK, and holds no place after.
  const nothing = reading(await ask("write-raw", { notifications: {} }));
  const nothingRead = await nothing.read(1_000);
  const nothingFrames = framesOf(nothingRead.text);
  assert(nothingRead.ended && nothingFrames.at(-1)?.result?.resultType === "complete" && (await until(() => streams.count === 0)), `a listen that asks for nothing: acknowledged, ended, and no place held (ended ${nothingRead.ended}; open ${streams.count})`);
  // Its end is the server's own (SMD-4459): no client left it and no stop closed it.
  const nothingEnd = (await until(() => last().event === "listen_end")) ? last() : {};
  assert(nothingEnd.end === "server" && nothingEnd.agent === "laptop" && (nothingEnd.held_ms as number) < 1_000 && streams.unsaid() === 0, `…and its end is said as the server's own, \`server\`, and the stream kept no longer for an end unsaid (${JSON.stringify(nothingEnd)}; ${streams.unsaid()} unsaid)`);
  // One the SDK refuses in one piece, or with a 4xx, was never held: no end is said of it.
  const endsBeforeRefusals = endsSaid().length;
  // One the SDK refuses in one piece (no filter at all) is no stream, and holds no place.
  const refusedBySdk = await ask("write-raw", {});
  await textUnder(refusedBySdk);
  assert(!/^text\/event-stream/.test(refusedBySdk.headers.get("content-type") ?? "") && streams.count === 0, `a listen the SDK refuses in one piece: no stream, no place held (${refusedBySdk.status} ${refusedBySdk.headers.get("content-type")}; open ${streams.count})`);
  // One it refuses outright (its method header and its body disagree) is a 4xx: its line reads by its status, never the `ok` of a stream opened.
  // The route knows a listen by that header alone, and this is what lets it: the handler serves none the header does not name.
  const mismatched = await ask("write-raw", undefined, { headers: { "mcp-method": "tools/list" } });
  await textUnder(mismatched);
  assert(mismatched.status >= 400 && mismatched.status < 500 && streams.count === 0 && last().rpc === "subscriptions/listen" && last().status === mismatched.status && last().outcome !== "ok",
    `a listen the SDK refuses with a 4xx: no place held, and its line says the refusal (${mismatched.status}; open ${streams.count}; ${JSON.stringify(last())})`);
  await Bun.sleep(30);
  assert(endsSaid().length === endsBeforeRefusals, `…and neither refusal, never a stream held, has an end said of it (${endsSaid().length - endsBeforeRefusals} end line(s))`);
  // A listen behind a byte-order mark (over HTTP, two; a string body keeps its one), which the handler reads, and
  // this route reads as it does (SMD-4460; before, its parse read nothing). Known by its method header, by the
  // handler's own rule, it holds a place like any other, under both bounds.
  const markedAsk = async () => {
    const plain = requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true });
    return holding.fetch(new Request(plain.url, { method: "POST", headers: plain.headers, body: String.fromCharCode(0xfeff) + (await plain.text()) }));
  };
  const marked = reading(await markedAsk());
  const markedOpened = await marked.read(100);
  const markedLine = last();
  const beside = reading(await ask("write-raw"));
  await beside.read(100);
  const markedOver = await markedAsk();
  const markedOverBody = await refusalOf(markedOver);
  assert(marked.status === 200 && !markedOpened.ended && framesOf(markedOpened.text)[0]?.method === "notifications/subscriptions/acknowledged" && markedLine.rpc === "subscriptions/listen" && markedLine.outcome === "ok"
    && streams.count === 2 && markedOverBody.error?.code === -32603 && last().outcome === "refused" && last().code === "LISTEN_CALLER_FULL" && last().rpc === "subscriptions/listen",
    `a listen behind a byte-order mark, known by its method header: held, counted, its line naming it; and a third such under the name refused (${marked.status}, ended ${markedOpened.ended}; ${JSON.stringify({ rpc: markedLine.rpc, outcome: markedLine.outcome })}; open ${streams.count}; ${JSON.stringify(markedOverBody)}; ${JSON.stringify(last())})`);
  // A notification by that name, at the bound: no stream and no answer owed, so refused bare, as this route's other refusals are.
  const notedOver = await ask("write-raw", undefined, { notification: true });
  const notedOverText = await textUnder(notedOver);
  assert(notedOver.status === 202 && notedOverText === "" && last().outcome === "refused" && last().code === "LISTEN_CALLER_FULL" && last().status === 202 && streams.count === 2,
    `a notification by that name from a name at its bound: refused bare, 202 and no body (${notedOver.status} ${JSON.stringify(notedOverText)}; ${JSON.stringify(last())})`);
  await marked.close();
  await beside.close();
  await until(() => streams.count === 0);
  const noted = await ask("write-raw", undefined, { notification: true });
  await textUnder(noted);
  assert(noted.status === 202 && streams.count === 0 && last().outcome === "ok", `…and under it, the handler's own 202, and no place kept (${noted.status}; open ${streams.count}; ${JSON.stringify(last())})`);

  // A throw on the way: each gives the place back. The caller's server cannot be built (the handler's 500, thrown
  // here); the handler is closed (its fetch throws); and the log's own sink throws once the stream is open.
  {
    let unreadable = true;
    const faultyStreams = createListenStreams(true, 3, 2);
    // The plugins are read once and kept, so the throw has to be the first reading.
    const faulty = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: faultyStreams, plugins: () => { if (unreadable) throw new Error("plugins unreadable"); return []; } });
    const askFaulty = async () => faulty.fetch(requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true }));
    const unbuilt: number[] = [];
    for (let i = 0; i < 3; i++) unbuilt.push(await askFaulty().then(async (r) => { await textUnder(r); return r.status; }));
    const unbuiltOpen = faultyStreams.count;
    const unbuiltLine = last();
    unreadable = false;
    const built = reading(await askFaulty());
    const builtOpened = await built.read(100);
    assert(unbuilt.join() === "500,500,500" && unbuiltOpen === 0 && unbuiltLine.outcome === "error" && built.status === 200 && !builtOpened.ended && faultyStreams.count === 1,
      `a listen whose server cannot be built, three times under a name that may hold two: a 500 each, its line \`error\`, and no place kept, so the next is held (${unbuilt.join()}; open ${unbuiltOpen}, then ${faultyStreams.count}; ${JSON.stringify(unbuiltLine)})`);
    await faultyStreams.close();
    const closedRead = await built.read(500);
    const afterClose: number[] = [];
    for (let i = 0; i < 3; i++) afterClose.push(await askFaulty().then(async (r) => { await textUnder(r); return r.status; }));
    assert(closedRead.ended && closedRead.text.includes('"resultType":"complete"') && (await until(() => faultyStreams.count === 0)) && afterClose.every((x) => x >= 500),
      `the app's close ends its stream with the closing frame, and a listen after it is a 500 that keeps no place (ended ${closedRead.ended}; ${afterClose.join()}; open ${faultyStreams.count})`);

    const collecting = useRequestLog(() => { throw new Error("the sink threw"); });
    const unsaid: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const r = await ask("write-raw");
        void r.body?.cancel().catch(() => {});
        unsaid.push(r.status);
      }
    } finally {
      useRequestLog(collecting);
    }
    const unsaidOpen = streams.count;
    const afterSink = reading(await ask("write-raw"));
    const afterSinkOpened = await afterSink.read(100);
    assert(unsaid.join() === "500,500,500" && unsaidOpen === 0 && afterSink.status === 200 && !afterSinkOpened.ended && streams.count === 1,
      `a throw once the stream is open and handed to no one (the log's sink): a 500, and the place given back, so the name is not shut out (${unsaid.join()}; open ${unsaidOpen}, then ${streams.count})`);
    await afterSink.close();
    await until(() => streams.count === 0);
  }

  // A held stream keeps nothing of its request but, since SMD-4493, the listen's own id and the grant its caller's
  // token named: a body of two megabytes is let go once the stream is open. Over a real connection, each client a
  // bare socket, so nothing on this side keeps the body either.
  {
    const { heapStats } = await import("bun:jsc");
    const net = await import("node:net");
    const roomyStreams = createListenStreams(true, 64, 64);
    const roomy = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: roomyStreams });
    const served = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 255, fetch: (req) => roomy.fetch(req) });
    const asHeaders = [...requestFor("subscriptions/listen", {}, "write-raw", { modern: true }).headers].map(([k, v]) => `${k}: ${v}`).join("\r\n");
    const settledHeap = async () => { for (let i = 0; i < 6; i++) { Bun.gc(true); await Bun.sleep(30); } return heapStats().heapSize / 1048576; };
    const sockets: { destroy: () => void }[] = [];
    const openWith = (pad: number) => new Promise<boolean>((resolve) => {
      const socket = net.connect(served.port!, "127.0.0.1", () => {
        let body: string | null = JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "subscriptions/listen", params: { ...listenParams, pad: "x".repeat(pad), _meta: ENVELOPE } });
        socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n${asHeaders}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
        socket.write(body);
        body = null;
      });
      sockets.push(socket);
      let seen = "";
      socket.on("data", (d) => { if (seen.length < 600) { seen += d.toString(); if (/acknowledged/.test(seen)) resolve(true); else if (/"error"/.test(seen)) resolve(false); } });
      socket.on("error", () => resolve(false));
      setTimeout(() => resolve(false), 5_000);
    });
    try {
      for (let i = 0; i < 4; i++) await openWith(0);
      const heapBefore = await settledHeap();
      let opened = 0;
      for (let i = 0; i < 12; i++) if (await openWith(2 * 1024 * 1024)) opened++;
      const heapHeld = await settledHeap();
      assert(opened === 12 && roomyStreams.count === 16 && heapHeld - heapBefore < 8,
        `twelve streams opened with a body of two megabytes each, and held: the heap has not kept the bodies (${opened} opened, ${roomyStreams.count} held; ${Math.round(heapBefore)} MiB before, ${Math.round(heapHeld)} MiB with them held, 24 MiB sent)`);
    } finally {
      for (const socket of sockets) socket.destroy();
      await until(() => roomyStreams.count === 0);
      served.stop(true);
    }
  }

  // A 2025-era request of that name never reaches the handler, and takes no place.
  const legacyListen = await rpc("subscriptions/listen", listenParams, "write-raw", { app: holding });
  assert(streams.count === 0 && legacyListen.body?.error !== undefined, `a 2025-era request by that name: the transport's own refusal, and no place taken (open ${streams.count}; ${JSON.stringify(legacyListen.body?.error)})`);

  // Everything else on such an app is as it was: a tool call, its line written at its end.
  const stats = { total: 3, oldest: "2026-10-01T00:00:00Z", newest: "2026-10-02T00:00:00Z", types: { idea: 3 }, topics: { rest: 2 }, people: {}, aggregated: 3 };
  answer = (n) => (n === "thoughtStats" ? ok(stats) : ok({}));
  const called = await rpc("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern: true, app: holding });
  answer = () => ok({});
  assert(called.status === 200 && called.body?.result !== undefined && last().rpc === "tools/call" && last().tool === "thought_stats" && last().outcome === "ok", `a tool call on an app that holds streams: served and said as ever (${called.status}; ${JSON.stringify(last())})`);

  // The stop, as an app that holds streams sees it. Such a stop closes its streams through the handler a moment
  // before it closes the connections, and the handler's close ends the tool calls in flight too: in that moment a
  // call's answer goes no further and does not end, and no request is begun. And once the drain has ended, finished
  // or cut, nothing that arrives is served.
  {
    const stopping = { cut: false, drainEnded: false };
    const stoppable = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (l) => said.push(l), listen: createListenStreams(true, 3, 2), stop: stopping });
    const callOn = (app: typeof stoppable, modern: boolean) => app.fetch(requestFor("tools/call", { name: "thought_stats", arguments: {} }, "write-raw", { modern }));
    const unanswered = async (asked: Response | Promise<Response>) => Promise.race([Promise.resolve(asked).then((r) => `answered ${r.status}`), Bun.sleep(300).then(() => "unanswered")]);
    for (const modern of [true, false]) {
      // A call cut by the stop, its answer still open: nothing more of it goes out and it does not end, whether its own work ends it (here, 110 ms on) or the handler's close does.
      answer = (n) => (n === "thoughtStats" ? Bun.sleep(150).then(() => ok(stats)) : ok({}));
      stopping.cut = false;
      const linesAt = lines.length;
      const saidAt = said.length;
      const asking = callOn(stoppable, modern);
      await Bun.sleep(40);
      stopping.cut = true;
      // Under a deadline: a request the cut found before its transport is never answered at all.
      const cutRead = await reading(await Promise.race([Promise.resolve(asking), Bun.sleep(1_000).then(() => new Response("(never answered)"))])).read(400);
      const cutLines = lines.slice(linesAt);
      const cutWarned = said.slice(saidAt).filter((l) => /cut off by the server's stop/.test(l));
      assert(!cutRead.ended && !/Total thoughts/.test(cutRead.text) && !cutRead.text.includes('"result"') && cutLines.length === 1 && cutLines[0].outcome === "cut" && cutLines[0].tool === "thought_stats" && cutWarned.length === 1,
        `a ${modern ? "2026-07-28" : "2025-era"} call whose work ends after the stop's cut: nothing of its result goes out and its answer does not end; one line, \`cut\`, one warning (ended ${cutRead.ended}; ${JSON.stringify(cutRead.text.slice(0, 80))}; ${JSON.stringify(cutLines.map((l) => l.outcome))}; ${cutWarned.length} warning(s))`);
    }
    // A request the cut found before it reached a transport: not begun.
    let asked = 0;
    answer = (n) => { if (n === "thoughtStats") asked++; return ok(stats); };
    const linesAtCut = lines.length;
    const begunLate = await unanswered(callOn(stoppable, true));
    assert(begunLate === "unanswered" && asked === 0 && lines.length === linesAtCut + 1 && last().outcome === "cut", `a request the cut finds not yet at its transport is not begun: no answer, the core not asked, its line \`cut\` (${begunLate}; asked ${asked}; ${JSON.stringify(last())})`);
    // After the drain's end, whatever arrives: not served, a keyed request's line `cut` with the status of one never answered, a liveness probe's none.
    // With the cut's flag down, so that what holds each request back is this gate and not the guard before a transport.
    stopping.cut = false;
    stopping.drainEnded = true;
    const linesAtDrainEnd = lines.length;
    const lateCall = await unanswered(callOn(stoppable, false));
    const lateList = await unanswered(stoppable.fetch(requestFor("tools/list", {}, "write-raw", { modern: true })));
    const lateLines = lines.slice(linesAtDrainEnd);
    const lateProbe = await unanswered(stoppable.fetch(new Request("http://mcp/health")));
    assert(lateCall === "unanswered" && lateList === "unanswered" && lateProbe === "unanswered" && asked === 0 && lateLines.length === 2 && lateLines.every((l) => l.outcome === "cut" && l.status === 0) && lines.length === linesAtDrainEnd + 2,
      `a request that arrives after the stop's drain has ended is not served and not answered: its line \`cut\`, its status 0; a probe the same, with no line (${lateCall}, ${lateList}, ${lateProbe}; asked ${asked}; ${JSON.stringify(lateLines.map((l) => [l.outcome, l.status]))})`);
    // A listen whose client goes after its place is taken and before its stream is handed over (here as the caller's
    // server is built, which only a suite can time): its place is given back at once, though nothing in process
    // reads or cancels the answer, as the runtime would for a client that has gone.
    const goneEarly = new AbortController();
    const goneStreams = createListenStreams(true, 3, 2);
    const goneApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: goneStreams, plugins: () => { goneEarly.abort(); return []; } });
    const goneAnswered = await Promise.race([Promise.resolve(goneApp.fetch(requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true, signal: goneEarly.signal }))).then((r) => r.status, () => 0), Bun.sleep(1_000).then(() => -1)]);
    await Bun.sleep(50);
    assert(goneEarly.signal.aborted && goneAnswered === 200 && goneStreams.count === 0, `a listen whose client goes between its place and its stream holds no place (answered ${goneAnswered}; open ${goneStreams.count})`);
    void goneStreams.close();

    // An app that holds none has neither gate: its stop closes its connections at the cut and has no handler to close first, so a call that ends after the flag is whatever it was, and what arrives after the drain's end is served.
    const plainStop = { cut: false, drainEnded: false };
    const plainApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (l) => said.push(l), stop: plainStop });
    answer = (n) => (n === "thoughtStats" ? Bun.sleep(100).then(() => ok(stats)) : ok({}));
    const plainAsking = callOn(plainApp, true);
    await Bun.sleep(30);
    plainStop.cut = true;
    const plainRead = await reading(await plainAsking).read(500);
    assert(plainRead.ended && /Total thoughts: 3/.test(plainRead.text), `an app that holds no stream cuts nothing itself: a call that ends after the flag is answered as it was (ended ${plainRead.ended}; ${plainRead.text.length} bytes)`);
    plainStop.cut = false;
    plainStop.drainEnded = true;
    answer = () => ok({});
    const plainLate = await unanswered(plainApp.fetch(requestFor("tools/list", {}, "write-raw", { modern: true })));
    const plainProbe = await unanswered(plainApp.fetch(new Request("http://mcp/health")));
    assert(plainLate === "answered 200" && plainProbe === "answered 200", `…and with the drain's end flagged it still serves what arrives (${plainLate}, ${plainProbe})`);
    answer = () => ok({});

    // The end of a stream at the stop (SMD-4459). As the drain ends, each stream still open is recorded as the
    // stop's, and keeps its place: the stop counts its streams by their places until they are closed. The close that
    // follows gives the places back and records nothing more. One whose client went before the stop was said then.
    // Twenty-four are open, twelve under each of two names: the word is every stream's, not the first few's.
    const endStop = { cut: false, drainEnded: false };
    const endStreams = createListenStreams(true, 32, 16);
    const endApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: endStreams, stop: endStop });
    const askEnd = async (key: string) => reading(await endApp.fetch(requestFor("subscriptions/listen", listenParams, key, { modern: true })));
    const [e1, e2, e3] = [await askEnd("write-raw"), await askEnd("read-raw"), await askEnd("write-raw")];
    for (const r of [e1, e2, e3]) await r.read(50);
    await e3.close();
    await until(() => endStreams.count === 2);
    await Bun.sleep(30);
    const e4 = await askEnd("write-raw");
    await e4.read(50);
    const more = await Promise.all(Array.from({ length: 21 }, (_, i) => askEnd(i % 2 ? "write-raw" : "read-raw")));
    await Promise.all(more.map((r) => r.read(50)));
    const endsAtStop = endsSaid().length;
    endStop.drainEnded = true;
    endStreams.stopped();
    const atDrain = endsSaid().slice(endsAtStop);
    const placesAtDrain = endStreams.count;
    const unsaidAtDrain = endStreams.unsaid();
    await endStreams.close();
    const [e1Read, e2Read] = [await e1.read(500), await e2.read(500)];
    const placesBack = await until(() => endStreams.count === 0);
    await Bun.sleep(30);
    const afterClose = endsSaid().slice(endsAtStop);
    const moreEnded = (await Promise.all(more.map((r) => r.read(500)))).filter((r) => r.ended).length;
    assert(atDrain.length === 24 && atDrain.every((l) => l.end === "stop") && atDrain.filter((l) => l.agent === "laptop").length === 12 && atDrain.filter((l) => l.agent === "chatgpt").length === 12 && placesAtDrain === 24 && unsaidAtDrain === 0
      && e1Read.ended && e2Read.ended && e1Read.text.includes('"resultType":"complete"') && (await e4.read(500)).ended && moreEnded === 21 && placesBack && afterClose.length === 24,
      `the stop's drain ended with twenty-four streams open, one more closed by its client before it: each of the twenty-four is recorded then, \`stop\`, its place kept and its end no longer unsaid; the close that follows gives the places back and records nothing more (${atDrain.length} end(s) at the drain's end, ${atDrain.filter((l) => l.agent === "laptop").length} and ${atDrain.filter((l) => l.agent === "chatgpt").length} by name; ${placesAtDrain} place(s) and ${unsaidAtDrain} unsaid then, ${endStreams.count} place(s) after the close; ${afterClose.length} end(s) in all)`);
    // One caller's streams ended alone (SMD-4493 PR 2c-1). Each held stream is kept with its caller's name and the
    // digest whoami gave; the streams of the callers named are sent a closing frame, written by hand as the SDK
    // writes its own, and ended, their places given back and their ends recorded `revoked`, once; every other stream
    // stays open. The SDK's own frames are read afterwards, from streams it closes itself, under the same two ids.
    {
      const revStreams = createListenStreams(true, 8, 2);
      const revWarned: string[] = [];
      const revApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: (line) => revWarned.push(line), listen: revStreams, stop: { cut: false, drainEnded: false } });
      /** A listen under an id of the row's choosing: a string as Claude Code sends one, or a number. */
      const listenAs = async (app: { fetch: (r: Request) => Response | Promise<Response> }, id: unknown, key: string) => {
        const made = requestFor("subscriptions/listen", listenParams, key, { modern: true });
        const body = { ...(await made.json() as Record<string, unknown>), id };
        const answered = await app.fetch(new Request(made.url, { method: "POST", headers: made.headers, body: JSON.stringify(body) }));
        return Object.assign(reading(answered), { headers: JSON.stringify([...answered.headers]) });
      };
      const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);
      const LAPTOP = { name: "laptop", digest: hashKey("write-raw") }, CHATGPT = { name: "chatgpt", digest: hashKey("read-raw") };
      // The SDK's own side of each stream made from here, counted: its listen router's teardown closes the stream's
      // controller on every path, and its source's cancel is the path a body's cancel takes. Any stream the SDK
      // answers with in this window is counted, a tool call's too: nothing but the three listens is in flight in it, and
      // were another, the row would fail, never pass wrongly.
      const sdkSides: { cancelled: boolean; closed: boolean }[] = [];
      const PlainStream = globalThis.ReadableStream;
      globalThis.ReadableStream = new Proxy(PlainStream, {
        construct(target, args) {
          const source = args[0] as { start?: (c: ReadableStreamDefaultController) => unknown; cancel?: (reason?: unknown) => unknown } | undefined;
          if (source?.start && source.cancel && (new Error().stack ?? "").includes("@modelcontextprotocol/server")) {
            const side = { cancelled: false, closed: false };
            sdkSides.push(side);
            const [start, cancel] = [source.start, source.cancel];
            args[0] = {
              ...source,
              start(controller: ReadableStreamDefaultController) {
                const close = controller.close.bind(controller);
                controller.close = () => { side.closed = true; close(); };
                return start.call(source, controller);
              },
              cancel(reason?: unknown) { side.cancelled = true; return cancel.call(source, reason); },
            };
          }
          return Reflect.construct(target, args, target);
        },
      }) as typeof ReadableStream;
      const [w1, w2, r1] = [await listenAs(revApp, "listen:0", "write-raw"), await listenAs(revApp, 7, "write-raw"), await listenAs(revApp, "listen:0", "read-raw")];
      globalThis.ReadableStream = PlainStream;
      for (const r of [w1, w2, r1]) await r.read(50);
      // A third listen under the name, past its bound of two: its refusal is read below, for what it may not say.
      const overBound = await revApp.fetch(requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true }));
      const overBoundSaid = `${JSON.stringify([...overBound.headers])}\n${await overBound.text()}`;
      assert(same(revStreams.held().sort(byName), [CHATGPT, LAPTOP]) && revStreams.count === 3,
        `the callers whose streams are held, each once, by its name and the digest whoami gave for it (${JSON.stringify(revStreams.held().map((c) => c.name))}, ${revStreams.count} open)`);
      const before = endsSaid().length;
      const none = revStreams.end([{ name: "laptop", digest: CHATGPT.digest }, { name: "laptop-renamed", digest: LAPTOP.digest }, { name: "laptop", digest: hashKey("write-raw, after its key was rotated") }]);
      assert(none === 0 && revStreams.count === 3 && endsSaid().length === before && !(await w1.read(50)).ended,
        `a name under another's digest, a digest under another name, and a name under a digest it does not hold (a rotated key's new one) end nothing (${none} ended, ${revStreams.count} open)`);
      // What is printed while the streams are ended is kept, to be read below for what it may not say.
      const printed: string[] = [];
      const [logBefore, errorBefore] = [console.log, console.error];
      console.log = console.error = (...a: unknown[]) => void printed.push(a.join(" "));
      let ended = -1;
      try {
        ended = revStreams.end([{ name: "nobody", digest: "0".repeat(64) }, { name: "nobody-else", digest: "1".repeat(64) }, LAPTOP, { name: "nobody-more", digest: "2".repeat(64) }]);
      } finally {
        [console.log, console.error] = [logBefore, errorBefore];
      }
      const placesAtOnce = revStreams.count;
      const [w1End, w2End] = [await w1.read(500), await w2.read(500)];
      const r1Still = await r1.read(100);
      const saidOf = endsSaid().slice(before);
      assert(ended === 2 && placesAtOnce === 1 && w1End.ended && w2End.ended && closings(w1End.text) === 1 && closings(w2End.text) === 1,
        `the caller's two streams, named third of four callers, are each sent one closing frame and ended, their places given back as they are ended (${ended} ended, ${placesAtOnce} open at once, ${closings(w1End.text)} and ${closings(w2End.text)} closing frame(s))`);
      assert(!r1Still.ended && r1Still.text === "" && revStreams.unsaid() === 1 && same(revStreams.held(), [CHATGPT]), `…and another caller's stream stays open, with nothing sent on it, its end the one still unsaid and its caller the one still listed (${JSON.stringify(revStreams.held().map((c) => c.name))})`);
      assert(saidOf.length === 2 && saidOf.every((l) => l.end === "revoked" && l.agent === "laptop" && typeof l.held_ms === "number"), `…each end recorded \`revoked\`, under the caller's name, with a time held (${JSON.stringify(saidOf.map((l) => l.end))})`);
      await until(() => sdkSides.filter((s) => s.closed).length === 2);
      assert(same(sdkSides, [{ cancelled: true, closed: true }, { cancelled: true, closed: true }, { cancelled: false, closed: false }]),
        `…and the SDK's side of each is torn down, by its body's cancel as a client's leaving does it, the other caller's kept (${JSON.stringify(sdkSides)})`);
      await w1.close();
      await w2.close();
      await Bun.sleep(40);
      assert(endsSaid().length === before + 2 && revStreams.count === 1 && revStreams.end([LAPTOP]) === 0, `…once: what follows of each stream's end, its reader leaving among it, records nothing more and gives no place back twice, and a second end for the caller ends nothing (${endsSaid().length - before} end(s), ${revStreams.count} open)`);
      const w3 = await listenAs(revApp, 7, "write-raw");
      const w3Opened = await w3.read(50);
      assert(revStreams.count === 2 && framesOf(w3Opened.text)[0]?.method === "notifications/subscriptions/acknowledged" && same(revStreams.held().sort(byName), [CHATGPT, LAPTOP]), `a listen the caller makes afterwards is held like any, its caller listed again (${revStreams.count} open)`);
      const health = JSON.stringify(await healthOf(revApp));
      // Every run of sixteen digits of each digest, looked for in all this app said: its lines, keyed /health, its
      // warnings, a refusal, and its answers' headers and bodies (review pass 2: looked for whole, or by its first
      // digits, in the lines and /health alone, a digest in a warning, a header or a refusal passed every row).
      // …and a call's answer, and what was printed as the streams were ended or went to console.warn (review pass 3).
      const called = await revApp.fetch(requestFor("tools/list", {}, "write-raw", { modern: true }));
      const calledSaid = `${JSON.stringify([...called.headers])}\n${await called.text()}`;
      const everySaid = [JSON.stringify(lines), health, revWarned.join("\n"), said.join("\n"), printed.join("\n"), overBoundSaid, calledSaid, w1.headers, r1.headers, w3.headers, w1End.text, w2End.text, w3Opened.text].join("\n");
      assert(![LAPTOP, CHATGPT].some((c) => runsOfDigest(c.digest).some((run) => everySaid.includes(run))) && health.includes('"callers"') && overBoundSaid.includes("-32603") && w1.headers.includes("text/event-stream") && calledSaid.includes('"tools"'),
        "no run of sixteen digits of either digest is in a line, on keyed /health, in a warning, in what is printed as a stream is ended, in a refusal, or in an answer's headers or body, a call's too");
      // A held stream's answer is rebuilt around the stream it is read through: its headers are those of the same
      // answer from a server that holds none, which rebuilds nothing (review pass 3: with all but its content type
      // lost, every row passed).
      const unheld = await app.fetch(requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true }));
      const unheldHeaders = JSON.stringify([...unheld.headers]);
      // Read under a deadline, as [9b] reads its own: a server that held this stream would hold the suite here for good,
      // with no row failed and no tally (review pass 2: an app that declares the capability whatever it holds did so,
      // once this piece had bounded the read that used to stop that mutant sooner, in [8h]).
      const unheldText = await Promise.race([unheld.text().catch((e: Error) => `(unread: ${e.message})`), Bun.sleep(3_000).then(() => "(still open after 3 s)")]);
      assert(w1.headers === unheldHeaders && w3.headers === unheldHeaders && unheldHeaders.includes("no-transform") && !unheldText.startsWith("("), `a held stream's answer has the headers of the same answer from a server that holds none, whose own answer ends (${w1.headers}; ${unheldHeaders}; ${unheldText.slice(0, 40)})`);
      await revStreams.close();
      const [r1End, w3End] = [await r1.read(500), await w3.read(500)];
      assert(r1End.ended && w3End.ended && lastFrame(w1End.text) === lastFrame(r1End.text) && lastFrame(w2End.text) === lastFrame(w3End.text) && lastFrame(w1End.text) !== lastFrame(w2End.text) && lastFrame(w1End.text).includes('"resultType":"complete"') && w1End.text === r1End.text && w2End.text === w3End.text,
        `the frame written by hand is the SDK's own, byte for byte, for a string's id and for a number's, and it is all an ended stream is sent, as the SDK's is all one it closes is sent (${lastFrame(w1End.text).length} and ${lastFrame(w2End.text).length} characters; the SDK's ${lastFrame(r1End.text).length} and ${lastFrame(w3End.text).length})`);
      // Once the stop's drain has ended, the streams are the stop's: nothing is ended alone.
      const lateStop = { cut: false, drainEnded: false };
      const lateStreams = createListenStreams(true, 3, 2);
      const lateApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: lateStreams, stop: lateStop });
      const l1 = await listenAs(lateApp, "listen:0", "write-raw");
      await l1.read(50);
      // As the entry tells it: the drain's end, and the stop's word for each stream, in one turn.
      lateStop.drainEnded = true;
      lateStreams.stopped();
      const lateEnded = lateStreams.end([LAPTOP]);
      const l1Still = await l1.read(100);
      assert(lateEnded === 0 && !l1Still.ended && lateStreams.count === 1 && same(lateStreams.held(), [LAPTOP]), `once the stop's drain has ended nothing is ended alone: the stream is the stop's to close, its caller still listed until it is closed, the stop's word said (${lateEnded} ended, ${lateStreams.count} open)`);
      await lateStreams.close();
      await l1.read(500);
      await until(() => lateStreams.count === 0);
      const afterStop = lateStreams.held().length;
      // A stream that ends any other way is kept no longer either (review pass 1: kept for ever after any end but
      // `revoked`, its caller listed and asked of at every pass, passed every row): after its client's leaving and
      // the server's own end, as after the stop's close above.
      const otherEndStreams = createListenStreams(true, 4, 4);
      const otherEndApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: otherEndStreams, stop: { cut: false, drainEnded: false } });
      const left = await listenAs(otherEndApp, "listen:0", "write-raw");
      await left.read(50);
      const heldAtFirst = otherEndStreams.held().length;
      await left.close();
      await until(() => otherEndStreams.count === 0);
      const afterLeaving = [otherEndStreams.held().length, otherEndStreams.end([LAPTOP])];
      const askedNothing = reading(await otherEndApp.fetch(requestFor("subscriptions/listen", { notifications: {} }, "write-raw", { modern: true })));
      const nothingEnd = await askedNothing.read(500);
      await until(() => otherEndStreams.count === 0);
      const afterServer = [otherEndStreams.held().length, otherEndStreams.end([LAPTOP])];
      assert(heldAtFirst === 1 && nothingEnd.ended && JSON.stringify([afterLeaving, afterServer, afterStop]) === "[[0,0],[0,0],0]",
        `a stream that ends any other way is kept no longer: after its client's leaving, the server's own end and the stop's close its caller is not listed, and nothing is ended for it (${JSON.stringify([afterLeaving, afterServer, afterStop])}, ${heldAtFirst} listed at first)`);
      /** The REST core with its whoami's digest replaced by what `given` says at the time, or taken out where that is undefined. */
      const restGiving = (given: () => unknown) => ({ ...rest, call: async (...args: Parameters<typeof rest.call>) => {
        const answered = await rest.call(...args);
        if ((args[0] as string) !== "whoami" || !answered.body || typeof answered.body !== "object") return answered;
        const { digest: _digest, ...body } = answered.body as Record<string, unknown>;
        return { ...answered, body: given() === undefined ? body : { ...body, digest: given() } };
      } }) as typeof rest;
      // A listen whose body begins with a byte-order mark (over HTTP, two; a string body keeps its one), which the
      // SDK's handler reads and a plain parse does not (review pass 1: its frame was given no id): its frame carries
      // its id all the same, as the SDK's own does.
      const markStreams = createListenStreams(true, 4, 4);
      const markApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: markStreams, stop: { cut: false, drainEnded: false } });
      /** An id with a mark within it: only the marks before the body are dropped, as the SDK drops them. */
      const markedId = `listen${String.fromCharCode(0xfeff)}:0`;
      const markedListen = async (key: string) => {
        const made = requestFor("subscriptions/listen", listenParams, key, { modern: true });
        const body = JSON.stringify({ ...(await made.json() as Record<string, unknown>), id: markedId });
        return reading(await markApp.fetch(new Request(made.url, { method: "POST", headers: made.headers, body: String.fromCharCode(0xfeff) + body })));
      };
      const [m1, m2] = [await markedListen("write-raw"), await markedListen("read-raw")];
      for (const m of [m1, m2]) await m.read(50);
      const markEnded = markStreams.end([LAPTOP]);
      const m1End = await m1.read(500);
      await markStreams.close();
      const m2End = await m2.read(500);
      assert(markEnded === 1 && m1End.ended && m2End.ended && lastFrame(m1End.text) === lastFrame(m2End.text) && lastFrame(m1End.text).includes(`"id":${JSON.stringify(markedId)}`),
        `a listen whose body begins with a byte-order mark, another within its id: its frame carries its id whole, as the SDK's own does (${markEnded} ended; ${lastFrame(m1End.text).length} characters, the SDK's ${lastFrame(m2End.text).length})`);
      // Two names under one digest, and one name under two (a key rotated while a stream under its old one is
      // held), are each a caller to ask of, and one of them is ended alone.
      const [OLD, NEW] = ["a".repeat(64), "b".repeat(64)];
      let givenNow = OLD;
      const pairStreams = createListenStreams(true, 4, 4);
      const pairApp = createMcpApp({ rest: restGiving(() => givenNow), edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: pairStreams, stop: { cut: false, drainEnded: false } });
      const [p1, p2] = [await listenAs(pairApp, "listen:0", "write-raw"), await listenAs(pairApp, "listen:0", "read-raw")];
      givenNow = NEW;
      const p3 = await listenAs(pairApp, "listen:0", "write-raw");
      for (const p of [p1, p2, p3]) await p.read(50);
      const pairs = pairStreams.held().map((c) => `${c.name} ${c.digest[0]}`).sort();
      const oldEnded = pairStreams.end([{ name: "laptop", digest: OLD }]);
      const [p1End, p2Still, p3Still] = [await p1.read(500), await p2.read(50), await p3.read(50)];
      assert(same(pairs, ["chatgpt a", "laptop a", "laptop b"]) && oldEnded === 1 && p1End.ended && !p2Still.ended && !p3Still.ended && same(pairStreams.held().map((c) => `${c.name} ${c.digest[0]}`).sort(), ["chatgpt a", "laptop b"]),
        `two names under one digest, and one name under two (a key rotated while a stream under its old one is held), are each a caller to ask of, and one is ended alone (${JSON.stringify(pairs)}, ${oldEnded} ended, ${pairStreams.count} open)`);
      for (const p of [p1, p2, p3]) await p.close();
      await until(() => pairStreams.count === 0);
      // A REST core from before SMD-4493 gives no digest: its callers' streams are held as ever, and none can be asked
      // of or ended. Nor can one whose whoami gives what is no digest: the route the pass asks refuses a list with
      // one such pair in it whole, which would be no answer for every caller.
      /** Whether a caller whose whoami gives `digest` has its stream held, is among no callers to ask of, and has nothing ended alone. */
      const heldUnasked = async (digest: unknown) => {
        const streams = createListenStreams(true, 3, 2);
        const app = createMcpApp({ rest: restGiving(() => digest), edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: streams, stop: { cut: false, drainEnded: false } });
        const stream = await listenAs(app, "listen:0", "write-raw");
        const opened = await stream.read(50);
        const held = streams.count === 1 && framesOf(opened.text)[0]?.method === "notifications/subscriptions/acknowledged";
        const listed = streams.held().length;
        const unasked = listed === 0 && streams.end([LAPTOP, { name: "laptop", digest: digest as string }]) === 0 && !(await stream.read(50)).ended;
        await stream.close();
        await until(() => streams.count === 0);
        return { held, unasked, listed };
      };
      const older = await heldUnasked(undefined);
      assert(older.held && older.unasked, `a caller whose whoami gave no digest, as a REST core from before SMD-4493 gives none: its stream is held, it is not among the callers to ask of, and nothing ends it alone (${JSON.stringify(older)})`);
      const noDigests: unknown[] = [LAPTOP.digest.toUpperCase(), LAPTOP.digest.slice(1), `${LAPTOP.digest.slice(1)}g`, `${LAPTOP.digest}0`, `${LAPTOP.digest}\n`, 7, null, [LAPTOP.digest]];
      const others: { held: boolean; unasked: boolean; listed: number }[] = [];
      for (const given of noDigests) others.push(await heldUnasked(given));
      const asGiven = await heldUnasked(LAPTOP.digest);
      assert(others.every((o) => o.held && o.unasked) && asGiven.held && asGiven.listed === 1,
        `…nor one whose whoami gave what is no digest (in upper case, a digit short, with a letter past f, a digit long, with a line's end, a number, null; a list of one digest), where a digest given the same way is listed among the callers to ask of (${JSON.stringify(others.map((o) => o.held && o.unasked))}, ${JSON.stringify(asGiven)})`);
      // A caller is matched wherever it is named among the callers (review pass 3: matched among the first three
      // alone, it passed a row that named it third of four).
      const sweepStreams = createListenStreams(true, 4, 4);
      const sweepApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: sweepStreams, stop: { cut: false, drainEnded: false } });
      const placed: number[] = [];
      for (let at = 0; at < 4; at++) {
        const stream = await listenAs(sweepApp, "listen:0", "write-raw");
        await stream.read(50);
        const named = [0, 1, 2].map((n) => ({ name: `nobody-${n}`, digest: String(n).repeat(64) }));
        named.splice(at, 0, LAPTOP);
        placed.push(sweepStreams.end(named));
        await stream.read(500);
      }
      assert(same(placed, [1, 1, 1, 1]) && sweepStreams.count === 0, `a caller named first, second, third or last of four has its stream ended (${placed}; ${sweepStreams.count} open)`);
      // A stream the SDK ends itself, as it does a listen that asks for nothing this server sends, ended alone at each
      // of 48 moments after its answer: end() throws at none (review pass 3: the catch that keeps a throw in, where
      // the stream has ended in that moment, taken out, passed every row), and each stream's place comes back and
      // its end is said once, as `revoked` or as the server's own.
      const sweepBefore = endsSaid().length;
      const threw: number[] = [];
      for (let after = 0; after < 48; after++) {
        const stream = reading(await sweepApp.fetch(requestFor("subscriptions/listen", { notifications: {} }, "write-raw", { modern: true })));
        const first = stream.read(300);
        for (let turn = 0; turn < after; turn++) await null;
        try {
          sweepStreams.end([LAPTOP]);
        } catch {
          threw.push(after);
        }
        if (!(await first).ended) await stream.read(300);
        await until(() => sweepStreams.count === 0);
      }
      const sweepKinds = endsSaid().slice(sweepBefore).map((l) => l.end);
      assert(threw.length === 0 && sweepStreams.count === 0 && sweepStreams.unsaid() === 0 && same(sweepStreams.held(), []) && sweepKinds.length === 48 && sweepKinds.every((kind) => kind === "revoked" || kind === "server"),
        `a stream the SDK ends itself, ended alone at each of 48 moments after its answer: end() throws at none, and each place comes back with one end said (threw at ${JSON.stringify(threw)}; ${sweepKinds.filter((k) => k === "revoked").length} \`revoked\`, ${sweepKinds.filter((k) => k === "server").length} \`server\`, of ${sweepKinds.length})`);
      // ── The pass (SMD-4493 PR 2c-2, listen-pass.ts): the REST core asked which callers stand, and the rest ended ──
      const { createListenPass, LISTEN_PASS_INTERVAL_MS, LISTEN_PASS_DEADLINE_MS } = await import("./listen-pass.ts");
      type Asked = { callers: { name: string; digest: string }[] };
      type Answered = { status: number; body: unknown };
      /** A pass over some streams: it asks the suite's REST core, unless the row answers in its place; what it asked and said is kept. */
      const passOver = (over: ReturnType<typeof createListenStreams>, stopped: () => boolean = () => false, more: { deadlineMs?: number; intervalMs?: number; now?: () => number } = {}) => {
        const asked: Asked[] = [];
        const passLines: string[] = [];
        /** What each line says, as the pass gives it for a log record. */
        const passSaid: Parameters<Parameters<typeof createListenPass>[0]["warn"]>[1][] = [];
        const the = { answer: null as null | ((input: Asked, signal: AbortSignal) => Promise<Answered>) };
        const pass = createListenPass({ streams: over, rest: { call: async (name, input, init) => { asked.push(input); return the.answer ? the.answer(input, init.signal) : rest.call(name, input, init); } }, stopped, warn: (line, said) => { passLines.push(line); passSaid.push(said); }, ...more });
        return { pass, asked, lines: passLines, said: passSaid, the };
      };
      const passOf = async (from: { fetch: (r: Request) => Response | Promise<Response> }) => ((await healthOf(from)).listen as { pass?: { answered: string | null; unanswered_since: string | null } | null } | undefined)?.pass;
      const isTime = (text: unknown) => typeof text === "string" && Math.abs(Date.parse(text) - Date.now()) < 60_000;
      const standingStreams = createListenStreams(true, 8, 4);
      const standingStop = { cut: false, drainEnded: false };
      const standingApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: standingStreams, stop: standingStop });
      const standing = passOver(standingStreams, () => standingStop.drainEnded);
      const idle = await standing.pass.run();
      assert(same(idle, { asked: 0, answered: 0, ended: 0 }) && standing.asked.length === 0 && standing.lines.length === 0 && same(await passOf(standingApp), { answered: null, unanswered_since: null }) && LISTEN_PASS_INTERVAL_MS === 60_000 && LISTEN_PASS_DEADLINE_MS === 10_000,
        `the pass, once a minute and each request under ten seconds: with no stream held it asks nothing, and keyed /health says no pass was answered yet (${JSON.stringify(idle)}, ${standing.asked.length} request(s))`);
      const [s1, s2, s3] = [await listenAs(standingApp, "listen:0", "write-raw"), await listenAs(standingApp, 7, "write-raw"), await listenAs(standingApp, "listen:0", "read-raw")];
      for (const s of [s1, s2, s3]) await s.read(50);
      const allStand = await standing.pass.run();
      const afterAll = await passOf(standingApp);
      assert(same(allStand, { asked: 1, answered: 1, ended: 0 }) && same([...standing.asked[0].callers].sort(byName), [CHATGPT, LAPTOP]) && standingStreams.count === 3 && standing.lines.length === 0 && isTime(afterAll?.answered) && afterAll?.unanswered_since === null,
        `callers that stand: one request names each caller once, by name and digest, nothing is ended and nothing said, and keyed /health says when the pass was answered (${JSON.stringify(allStand)}, ${JSON.stringify(standing.asked[0]?.callers.map((c) => c.name))}, ${JSON.stringify(afterAll)})`);
      // A key the registry has revoked.
      revokedNow.add(LAPTOP.digest);
      const endsBeforePass = endsSaid().length;
      const revokedPass = await standing.pass.run();
      revokedNow.clear();
      const [s1End, s2End, s3Still] = [await s1.read(500), await s2.read(500), await s3.read(50)];
      const passEnds = endsSaid().slice(endsBeforePass);
      assert(same(revokedPass, { asked: 1, answered: 1, ended: 2 }) && s1End.ended && s2End.ended && closings(s1End.text) === 1 && closings(s2End.text) === 1 && lastFrame(s1End.text).includes('"id":"listen:0"') && lastFrame(s2End.text).includes('"id":7,')
        && standingStreams.count === 1 && !s3Still.ended && passEnds.length === 2 && passEnds.every((l) => l.end === "revoked" && l.agent === "laptop"),
        `a key the registry has revoked: its caller's two streams are each sent their closing frame and ended, their places given back and their ends recorded \`revoked\`, and the other caller's stays (${JSON.stringify(revokedPass)}, ${standingStreams.count} open, ${JSON.stringify(passEnds.map((l) => [l.agent, l.end]))})`);
      // A key whose line has gone from the key list.
      keyLines = KEY_LINES.filter((line) => !line.startsWith("chatgpt:"));
      const gonePass = await standing.pass.run();
      keyLines = [...KEY_LINES];
      const s3End = await s3.read(500);
      assert(same(gonePass, { asked: 1, answered: 1, ended: 1 }) && s3End.ended && closings(s3End.text) === 1 && standingStreams.count === 0 && endsSaid().at(-1)?.end === "revoked" && endsSaid().at(-1)?.agent === "chatgpt",
        `a key whose line has gone from the key list: its caller's stream is ended the same way (${JSON.stringify(gonePass)}, ${standingStreams.count} open)`);
      // A rotated key: one name under two digests, and the streams ended are those under the digest that has gone.
      const s4 = await listenAs(standingApp, "listen:0", "write-raw");
      keyLines = KEY_LINES.map((line) => (line.startsWith("laptop:") ? `laptop:write:${hashKey("write-new")}` : line));
      const s5 = await listenAs(standingApp, "listen:0", "write-new");
      for (const s of [s4, s5]) await s.read(50);
      const rotatedHeld = standingStreams.held().map((c) => `${c.name} ${c.digest === LAPTOP.digest ? "old" : c.digest === hashKey("write-new") ? "new" : "?"}`).sort();
      const rotatedPass = await standing.pass.run();
      const [s4End, s5Still] = [await s4.read(500), await s5.read(50)];
      assert(same(rotatedHeld, ["laptop new", "laptop old"]) && same(rotatedPass, { asked: 1, answered: 1, ended: 1 }) && s4End.ended && closings(s4End.text) === 1 && !s5Still.ended && same(standingStreams.held(), [{ name: "laptop", digest: hashKey("write-new") }]),
        `a rotated key: the stream opened under the digest that has gone is ended, and the one under the new digest stays (${JSON.stringify(rotatedHeld)}, ${JSON.stringify(rotatedPass)})`);
      await s5.close();
      await until(() => standingStreams.count === 0);
      keyLines = [...KEY_LINES];
      // Nothing ends for a caller renamed, or one whose scope changed: its digest is still a line's.
      const s6 = await listenAs(standingApp, "listen:0", "write-raw");
      await s6.read(50);
      keyLines = KEY_LINES.map((line) => (line.startsWith("laptop:") ? `laptop-renamed:write:${LAPTOP.digest}` : line));
      const renamedPass = await standing.pass.run();
      keyLines = KEY_LINES.map((line) => (line.startsWith("laptop:") ? `laptop:read:${LAPTOP.digest}` : line));
      const rescopedPass = await standing.pass.run();
      keyLines = [...KEY_LINES];
      assert(same(renamedPass, { asked: 1, answered: 1, ended: 0 }) && same(rescopedPass, { asked: 1, answered: 1, ended: 0 }) && !(await s6.read(50)).ended && standingStreams.count === 1 && standing.lines.length === 0,
        `a caller renamed, and one whose scope changed: nothing is ended (${JSON.stringify(renamedPass)}, ${JSON.stringify(rescopedPass)}, ${standingStreams.count} open)`);
      // No answer ends nothing, whatever stands in for one; each outage is one line, however many passes meet it, and
      // one more when a pass is answered again. A 200 that says `revoked` of other pairs than were asked is no answer.
      const noAnswers: [string, (input: Asked) => Promise<Answered>, RegExp][] = [
        ["the REST core away", async () => { throw new TypeError("fetch failed: connection refused"); }, /\(the REST core was not reached\)/],
        ["the registry not read", async () => ({ status: 503, body: { code: "STORE_UNAVAILABLE" } }), /\(503: the agent registry not read\)/],
        ["the forwarder's key refused", async () => ({ status: 401, body: { code: "UNAUTHORIZED", credential: "forwarder" } }), /\(401: the forwarder's key refused, OB1_FORWARDER_KEY being no forward key of the REST core's key list, or revoked in its registry\)/],
        ["a credential refused as a caller's, which the pass sends none of", async () => ({ status: 403, body: { code: "FORBIDDEN", needs: "forward" } }), /\(403\)/],
        ["a request past the route's bound", async () => ({ status: 413, body: null }), /\(413: a request past the route's bound on a body/],
        ["a REST core from before the route", async () => ({ status: 404, body: null }), /\(404: this REST core has no such route/],
        ["a fault", async () => ({ status: 500, body: { code: `${LAPTOP.digest}` } }), /\(500\)/],
        ["a 200 of fewer pairs", async () => ({ status: 200, body: { callers: [] } }), /\(a 200 that does not give each caller asked back/],
        ["a 200 of other pairs, each said revoked", async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, name: `${c.name}-other`, standing: "revoked" })) } }), /\(a 200 that does not give each caller asked back/],
        ["a 200 of other digests, each said revoked", async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, digest: "f".repeat(64), standing: "revoked" })) } }), /\(a 200 that does not give each caller asked back/],
        ["a 200 of one pair more", async (input) => ({ status: 200, body: { callers: [...input.callers, { name: "another", digest: "e".repeat(64), standing: "stands" }].map((c) => ({ standing: "revoked", ...c })) } }), /\(a 200 that does not give each caller asked back/],
        ["a 503 whose body says revoked", async (input) => ({ status: 503, body: { callers: input.callers.map((c) => ({ ...c, standing: "revoked" })) } }), /\(503: the agent registry not read\)/],
        ["a 200 with a word that is no standing", async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "gone" })) } }), /\(a 200 that does not give each caller asked back/],
        ["a 200 that is no object", async () => ({ status: 200, body: "revoked" }), /\(a 200 that does not give each caller asked back/],
      ];
      const unanswered: string[] = [];
      for (const [what, answerAs, line] of noAnswers) {
        const outage = passOver(standingStreams);
        await outage.pass.run();
        const answeredBefore = (await passOf(standingApp))?.answered;
        outage.the.answer = answerAs;
        const [first, second] = [await outage.pass.run(), await outage.pass.run()];
        const during = await passOf(standingApp);
        outage.the.answer = null;
        const third = await outage.pass.run();
        const after = await passOf(standingApp);
        const [began, over] = outage.said;
        const ok = outage.said.length === 2 && began.state === "unanswered" && outage.lines[0].includes(`(${began.cause})`) && began.requests === 1 && began.unanswered === 1 && over.state === "answered" && over.after_s >= 0
          && same(first, { asked: 1, answered: 0, ended: 0 }) && same(second, first) && same(third, { asked: 1, answered: 1, ended: 0 }) && standingStreams.count === 1 && outage.lines.length === 2 && line.test(outage.lines[0])
          && /no listen stream is ended as a revoked caller's or under an operator's order meanwhile, and it is asked again every 60 s$/.test(outage.lines[0]) && /^listen pass: answered again, \d+ s after it first had no answer$/.test(outage.lines[1]) && !outage.lines.join(" ").includes(LAPTOP.digest.slice(0, 16))
          && isTime(answeredBefore) && isTime(during?.unanswered_since) && during?.answered === answeredBefore && isTime(after?.answered) && after?.unanswered_since === null;
        if (!ok) unanswered.push(`${what}: ${JSON.stringify([first, second, third, outage.lines, during, after])}`);
      }
      assert(unanswered.length === 0 && !(await s6.read(50)).ended,
        `no answer ends nothing: the REST core away, a 503, the forwarder refused, a 404, a fault, and a 200 that does not give each pair asked back with a standing, one that says \`revoked\` of other pairs among them; each outage one line naming its cause and never the answer's own words, one more when a pass is answered again, each with what it says as fields for a log record, and keyed /health saying since when and keeping when it last was (${unanswered.join(" | ") || `each of ${noAnswers.length}`})`);
      // The pass's own deadline: a request the REST core never answers is given up at it.
      const slow = passOver(standingStreams, () => false, { deadlineMs: 40 });
      // Answered of itself after a second and a half, so that a pass with no deadline fails this row and does not hang the suite.
      slow.the.answer = (_input, signal) => new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        setTimeout(() => resolve({ status: 503, body: null }), 1_500).unref();
      });
      const slowFrom = performance.now();
      const slowPass = await slow.pass.run();
      const slowMs = performance.now() - slowFrom;
      assert(same(slowPass, { asked: 1, answered: 0, ended: 0 }) && slowMs >= 35 && slowMs < 300 && /\(no answer within 0\.04 s\)/.test(slow.lines[0] ?? "") && standingStreams.count === 1,
        `a request never answered is given up at the pass's own deadline, and is no answer (${JSON.stringify(slowPass)} in ${Math.round(slowMs)} ms; ${slow.lines[0]})`);
      // Around the stop: no pass once its drain has ended; and an answer that comes after is dropped, the stream the stop's.
      const late = passOver(standingStreams, () => standingStop.drainEnded);
      late.the.answer = async (input) => {
        standingStop.drainEnded = true;
        standingStreams.stopped();
        return { status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "revoked" })) } };
      };
      const endsBeforeStop = endsSaid().length;
      const latePass = await late.pass.run();
      const s6AtStop = await s6.read(50);
      const afterDrain = await late.pass.run();
      // …and a pass whose request fails as the drain ends writes no line promising another.
      let failingStopped = false;
      const failing = passOver(standingStreams, () => failingStopped);
      failing.the.answer = async () => {
        failingStopped = true;
        return { status: 503, body: null };
      };
      const failedAtStop = await failing.pass.run();
      await standingStreams.close();
      const s6End = await s6.read(500);
      await until(() => standingStreams.count === 0);
      const stopEnds = endsSaid().slice(endsBeforeStop);
      assert(same(latePass, { asked: 1, answered: 1, ended: 0 }) && !s6AtStop.ended && same(afterDrain, { asked: 0, answered: 0, ended: 0 }) && late.asked.length === 1 && late.lines.length === 0 && same(failedAtStop, { asked: 1, answered: 0, ended: 0 }) && failing.lines.length === 0 && s6End.ended && closings(s6End.text) === 1 && stopEnds.length === 1 && stopEnds[0].end === "stop",
        `around the stop: an answer that comes once its drain has ended is dropped, the stream left for the stop to close with one frame and recorded \`stop\`; no pass is made after; and a request that fails as the drain ends writes no line (${JSON.stringify(latePass)}, ${JSON.stringify(afterDrain)}, ${late.asked.length} request(s), ${JSON.stringify(stopEnds.map((l) => l.end))})`);
      // Streams held for a caller no digest was given for cannot be asked of: one line while any is held, and again for a later one.
      const unaskedStreams = createListenStreams(true, 3, 2);
      const unaskedApp = createMcpApp({ rest: restGiving(() => undefined), edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: unaskedStreams, stop: { cut: false, drainEnded: false } });
      const unaskedPass = passOver(unaskedStreams);
      const u1 = await listenAs(unaskedApp, "listen:0", "write-raw");
      await u1.read(50);
      const u1b = await listenAs(unaskedApp, 7, "write-raw");
      await u1b.read(50);
      const [unasked1, unasked2] = [await unaskedPass.pass.run(), await unaskedPass.pass.run()];
      await u1b.close();
      const linesWhileHeld = unaskedPass.lines.length;
      await u1.close();
      await until(() => unaskedStreams.count === 0);
      await unaskedPass.pass.run();
      const u2 = await listenAs(unaskedApp, "listen:0", "write-raw");
      await u2.read(50);
      await unaskedPass.pass.run();
      assert(same(unasked1, { asked: 0, answered: 0, ended: 0 }) && same(unasked2, unasked1) && unaskedPass.asked.length === 0 && linesWhileHeld === 1 && unaskedPass.lines.length === 2 && unaskedStreams.unasked() === 1 && unaskedPass.pass.unansweredS() === 0
        && /^listen pass: 2 listen streams held for a caller the REST core's whoami gave no digest for .*: the REST core is not asked of them, and none is ended as a revoked caller's or under an operator's order$/.test(unaskedPass.lines[0]) && same(unaskedPass.said[0], { state: "unasked", streams: 2 }) && same(unaskedPass.said[1], { state: "unasked", streams: 1 }) && !(await u2.read(50)).ended,
        `streams held for a caller no digest was given for: the REST core not asked of them and none ended on its answer, said in one line for as long as any is held, and again for one held later (${linesWhileHeld} then ${unaskedPass.lines.length} line(s); ${unaskedPass.lines[0]})`);
      await u2.close();
      await until(() => unaskedStreams.count === 0);
      // The route itself, asked of no caller: an outage met with a stream held, the stream then gone, is asked after
      // of the pair that names none, which the real route answers for like any, and ends when it does.
      const routeStreams = createListenStreams(true, 3, 2);
      const routeApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: routeStreams, stop: { cut: false, drainEnded: false } });
      const route = passOver(routeStreams);
      const held1 = await listenAs(routeApp, "listen:0", "write-raw");
      await held1.read(50);
      registryAway = true;
      const metWithAStream = await route.pass.run();
      await held1.close();
      await until(() => routeStreams.count === 0);
      const askedAwayOfNone = await route.pass.run();
      registryAway = false;
      const beforeItsAnswer = await passOf(routeApp);
      const answeredOfNone = await route.pass.run();
      const afterItsAnswer = await passOf(routeApp);
      const nothingMore = await route.pass.run();
      assert(same(metWithAStream, { asked: 1, answered: 0, ended: 0 }) && same(askedAwayOfNone, { asked: 1, answered: 0, ended: 0 }) && same(answeredOfNone, { asked: 1, answered: 1, ended: 0 }) && same(nothingMore, { asked: 0, answered: 0, ended: 0 })
        && route.asked.length === 3 && same(route.asked[1].callers, [{ name: "listen-pass", digest: "0".repeat(64) }]) && same(route.asked[2].callers, route.asked[1].callers)
        && route.lines.length === 2 && /\(503: the agent registry not read\)/.test(route.lines[0]) && /^listen pass: answered again, \d+ s after it first had no answer$/.test(route.lines[1])
        && beforeItsAnswer?.answered === null && isTime(beforeItsAnswer.unanswered_since) && isTime(afterItsAnswer?.answered) && afterItsAnswer?.unanswered_since === null,
        `the route asked of no caller: an outage met with a stream held is asked after once the stream has gone, of one pair that names none, and ends when the real route answers for it, keyed /health saying a pass was answered then, as it had said of none; nothing is asked after that (${JSON.stringify([metWithAStream, askedAwayOfNone, answeredOfNone, nothingMore])}; ${JSON.stringify(route.asked.map((a) => a.callers.map((c) => c.name)))}; ${JSON.stringify(route.lines.map((l) => l.slice(13, 70)))})`);
      // More callers than one request takes, and names too long for one body: asked of in several, and a request
      // with no answer leaves its own callers alone.
      const many = Array.from({ length: 300 }, (_, i) => ({ name: `caller-${i}`, digest: String(i % 10).repeat(64) }));
      const endedByStub: { name: string; digest: string }[] = [];
      let listed = many;
      let stubClock = 5_000_000;
      const stubStreams = { ...createListenStreams(true), held: () => listed, end: (callers: readonly { name: string; digest: string }[]) => { endedByStub.push(...callers); return callers.length; }, unasked: () => 0 };
      const stubbed = passOver(stubStreams, () => false, { now: () => stubClock });
      stubbed.the.answer = async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: c.name === "caller-299" || c.name === "caller-0" ? "unknown" : "stands" })), ordersRead: true } });
      const manyPass = await stubbed.pass.run();
      const manySizes = stubbed.asked.map((a) => a.callers.length);
      listed = ["a", "b", "c"].map((letter) => ({ name: letter.repeat(400 * 1024), digest: letter.repeat(64) }));
      stubbed.asked.length = 0;
      endedByStub.length = 0;
      stubbed.the.answer = async (input) => (input.callers[0].name.startsWith("b") ? { status: 503, body: null } : input.callers[0].name.startsWith("c") ? { status: 404, body: null } : { status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "revoked" })), ordersRead: true } });
      stubClock = 6_000_000;
      const longPass = await stubbed.pass.run();
      const longView = stubStreams.passed();
      stubClock += 30_000;
      const secondsInPart = stubbed.pass.unansweredS();
      assert(same(manyPass, { asked: 2, answered: 2, ended: 2 }) && same(manySizes, [256, 44]) && same(longPass, { asked: 3, answered: 1, ended: 1 }) && same(endedByStub.map((c) => c.digest[0]), ["a"]) && stubbed.lines.length === 1
        && /^listen pass: the REST core did not say whether some callers stand, in 2 of its 3 requests \(503: the agent registry not read\): none of their listen streams is ended as a revoked caller's or under an operator's order meanwhile, and it is asked again every \d+ s$/.test(stubbed.lines[0])
        && longView?.answered === new Date(6_000_000).toISOString() && longView.unanswered_since === new Date(6_000_000).toISOString() && secondsInPart === 30
        && same(stubbed.said[0], { state: "unanswered", cause: "503: the agent registry not read", requests: 3, unanswered: 2 }),
        `300 callers are asked of in two requests, 256 at most in one; three whose names are 400 KiB each in three, under the route's bound on a body; and requests with no answer leave their own callers alone, the other's answer standing, in one line that says how many and the first's cause, keyed /health saying a request was answered then and one has had no answer since then, from which the gauge counts (${JSON.stringify(manyPass)}, ${JSON.stringify(manySizes)}; ${JSON.stringify(longPass)}, ended ${JSON.stringify(endedByStub.map((c) => c.digest[0]))})`);
      // The body's bound is in bytes, as the route counts it: names of two bytes a character are asked of in the
      // requests their bytes need, where their characters would fit one. And each request has the deadline to
      // itself: one that runs to it takes nothing of the next one's.
      const wideStreams = { ...createListenStreams(true), held: () => ["é", "ü", "ñ"].map((letter, i) => ({ name: letter.repeat(200 * 1024), digest: String(i).repeat(64) })), end: () => 0, unasked: () => 0 };
      const wide = passOver(wideStreams);
      wide.the.answer = async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "stands" })), ordersRead: true } });
      const widePass = await wide.pass.run();
      const each = passOver(wideStreams, () => false, { deadlineMs: 400 });
      each.the.answer = (input, signal) => new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        // The first is answered of itself after a second and a half, so that a pass with no deadline fails this row and does not hang the suite.
        if (input.callers[0].name.startsWith("é")) setTimeout(() => resolve({ status: 503, body: null }), 1_500).unref();
        else setTimeout(() => resolve({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "stands" })), ordersRead: true } }), 30).unref();
      });
      const eachPass = await each.pass.run();
      // One pair past the bound is a request of its own, which the route refuses: said by its 413.
      const huge = passOver({ ...createListenStreams(true), held: () => [{ name: "h".repeat(800 * 1024), digest: "9".repeat(64) }], end: () => 0, unasked: () => 0 });
      huge.the.answer = async () => ({ status: 413, body: null });
      const hugePass = await huge.pass.run();
      assert(same(widePass, { asked: 3, answered: 3, ended: 0 }) && same(wide.asked.map((a) => a.callers.length), [1, 1, 1]) && same(eachPass, { asked: 3, answered: 2, ended: 0 }) && each.lines.length === 1 && /in 1 of its 3 requests \(no answer within 0\.4 s\)/.test(each.lines[0])
        && same(hugePass, { asked: 1, answered: 0, ended: 0 }) && huge.asked.length === 1 && huge.asked[0].callers.length === 1 && /did not say which callers stand \(413: /.test(huge.lines[0] ?? ""),
        `a request's bound is in bytes: three names of 200 KiB of two-byte characters, which would fit one request by their characters, are asked of in three; and each request has the deadline to itself, the two after one that ran to it being answered; and one name past the bound is a request of its own, said by the route's 413 (${JSON.stringify(widePass)}, ${JSON.stringify(wide.asked.map((a) => a.callers.length))}; ${JSON.stringify(eachPass)}; ${(each.lines[0] ?? "").slice(13, 110)})`);
      // An outage, once met, is asked after until a pass is answered, through a time with no stream held: the pass
      // then asks of one pair that names no caller, so the outage ends when the REST core answers again, and not
      // whenever a stream is next held (left unasked in such a time, an outage stood for a day with the REST core
      // well, and the next stream read as unanswered for all of it; ended there unsaid, its beginning was said
      // again each time a stream came back). It is counted from when its first pass was made, and the gauge reads
      // that count while a caller holds a stream and 0 while none does: the outage's age, for a stream opened late
      // in it too (counted afresh after a pass that found no stream held, an hour's outage through which streams
      // came and went never read above a few minutes). A clock set back gives 0 s, in the line and the gauge.
      let clock = 1_000_000;
      const gapEnded: unknown[] = [];
      const gapStreams = { ...createListenStreams(true), held: () => listed, end: (callers: readonly unknown[]) => { gapEnded.push(...callers); return callers.length; }, unasked: () => 0 };
      const gap = passOver(gapStreams, () => false, { now: () => clock });
      const down = async (): Promise<Answered> => ({ status: 503, body: null });
      const up = async (input: Asked): Promise<Answered> => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "stands" })), ordersRead: true } });
      listed = many.slice(0, 1);
      gap.the.answer = up;
      await gap.pass.run();
      listed = [];
      const idleWhileWell = await gap.pass.run();
      const askedWhileWell = gap.asked.length;
      listed = many.slice(0, 1);
      clock += 50_000;
      gap.the.answer = down;
      await gap.pass.run();
      const sinceTheFirst = gapStreams.passed();
      clock += 60_000;
      await gap.pass.run();
      clock += 30_000;
      const secondsInTheFirst = gap.pass.unansweredS();
      // No stream held, the REST core still away: asked all the same, of no caller, and still an outage.
      listed = [];
      clock += 3_600_000;
      const inTheGapDown = await gap.pass.run();
      const askedOfNoCaller = gap.asked.at(-1)?.callers;
      const inTheGap = gapStreams.passed();
      const secondsInTheGap = gap.pass.unansweredS();
      // …and at each pass for as long as it is away, a 200 that does not give the pair back being no answer for it.
      gap.the.answer = async () => ({ status: 200, body: "<html>a page of something between</html>" });
      const aPageInTheGap = await gap.pass.run();
      gap.the.answer = down;
      const thirdInTheGap = await gap.pass.run();
      const stillOpenInTheGap = gapStreams.passed()?.unanswered_since;
      // A stream held again with the REST core still away: the same outage, its whole time, before a pass has
      // asked of its caller and after, and no line more.
      listed = many.slice(0, 1);
      clock += 3_600_000;
      const secondsBeforeItsPass = gap.pass.unansweredS();
      await gap.pass.run();
      clock += 125_000;
      const secondsAfterTheGap = gap.pass.unansweredS();
      const linesInTheOutage = gap.lines.length;
      // No stream held, and the REST core answers again, saying `revoked` of the pair that names no caller: the
      // outage ends there, nothing is ended for that pair, and the stream that comes next reads 0.
      listed = [];
      gap.the.answer = async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "revoked" })), ordersRead: true } });
      const answeredInTheGap = await gap.pass.run();
      const afterTheGap = gapStreams.passed();
      const linesAtTheEnd = gap.lines.length;
      const idleAgain = await gap.pass.run();
      listed = many.slice(0, 1);
      clock += 86_400_000;
      const secondsADayOn = gap.pass.unansweredS();
      gap.the.answer = up;
      await gap.pass.run();
      const linesADayOn = gap.lines.length;
      // A clock set back in an outage.
      gap.the.answer = down;
      await gap.pass.run();
      clock -= 300_000;
      const secondsSetBack = gap.pass.unansweredS();
      gap.the.answer = up;
      await gap.pass.run();
      const firstOutageAt = new Date(1_050_000).toISOString();
      // Counted from when the pass was made, where its request took ten seconds to go unanswered.
      let slowClock = 2_000_000;
      const slowStreams = { ...createListenStreams(true), held: () => many.slice(0, 1), end: () => 0, unasked: () => 0 };
      const slowToFail = passOver(slowStreams, () => false, { now: () => slowClock });
      slowToFail.the.answer = async () => {
        slowClock += 10_000;
        return { status: 503, body: null };
      };
      await slowToFail.pass.run();
      const secondsSlowToFail = slowToFail.pass.unansweredS();
      // Only streams with no digest held in an outage: no caller's stream is kept by it, and the gauge reads 0.
      let onlyUndigested = false;
      const undigested = passOver({ ...createListenStreams(true), count: 1, held: () => (onlyUndigested ? [] : many.slice(0, 1)), end: () => 0, unasked: () => (onlyUndigested ? 1 : 0) }, () => false, { now: () => slowClock });
      undigested.the.answer = down;
      await undigested.pass.run();
      slowClock += 40_000;
      const secondsWithACaller = undigested.pass.unansweredS();
      onlyUndigested = true;
      const secondsWithNoneAskedOf = undigested.pass.unansweredS();
      assert(same(idleWhileWell, { asked: 0, answered: 0, ended: 0 }) && askedWhileWell === 1 && same(idleAgain, { asked: 0, answered: 0, ended: 0 })
        && same(inTheGapDown, { asked: 1, answered: 0, ended: 0 }) && askedOfNoCaller?.length === 1 && askedOfNoCaller[0].digest === "0".repeat(64) && !many.some((c) => c.name === askedOfNoCaller[0].name)
        && same(aPageInTheGap, { asked: 1, answered: 0, ended: 0 }) && same(thirdInTheGap, { asked: 1, answered: 0, ended: 0 }) && stillOpenInTheGap === firstOutageAt
        && same(answeredInTheGap, { asked: 1, answered: 1, ended: 0 }) && gapEnded.length === 0 && afterTheGap?.unanswered_since === null
        && same([secondsInTheFirst, secondsInTheGap, secondsBeforeItsPass, secondsAfterTheGap, secondsADayOn, secondsSetBack, gap.pass.unansweredS()], [90, 0, 7_290, 7_415, 0, 0, 0]) && secondsWithACaller === 40 && secondsWithNoneAskedOf === 0
        && sinceTheFirst?.unanswered_since === firstOutageAt && inTheGap?.unanswered_since === firstOutageAt && slowStreams.passed()?.unanswered_since === new Date(2_000_000).toISOString() && secondsSlowToFail === 10
        && linesInTheOutage === 1 && linesAtTheEnd === 2 && linesADayOn === 2 && /did not say which callers stand/.test(gap.lines[0]) && gap.lines[1] === "listen pass: answered again, 7415 s after it first had no answer"
        && gap.lines.length === 4 && gap.lines[3] === "listen pass: answered again, 0 s after it first had no answer" && same(gap.said[1], { state: "answered", after_s: 7_415 }) && same(gap.said[3], { state: "answered", after_s: 0 }),
        `an outage through a time with no stream held: nothing is asked while none is open; one open is asked after of a pair that names no caller, at each pass and a 200 that is no answer to it among them, said once, counted from when its first pass was made; the gauge 0 while no caller holds a stream, streams with no digest alone among them, and the outage's whole time when one does, a stream held again before its own first pass too; the outage ends when the REST core answers, a stream held or not, with nothing ended for the pair that names none, and the stream that comes a day later reads 0; a clock set back gives 0 s (${JSON.stringify([secondsInTheFirst, secondsInTheGap, secondsBeforeItsPass, secondsAfterTheGap, secondsADayOn, secondsSetBack, secondsWithACaller, secondsWithNoneAskedOf])}; ${JSON.stringify(askedOfNoCaller)}; ${JSON.stringify(gap.lines.map((l) => l.slice(13, 75)))}; ${JSON.stringify(inTheGap)})`);
      // An outage is one line whatever becomes of its cause: the first's is said, and a later one is not. Once a
      // pass is answered, the stream still held, the gauge reads 0.
      const changing = passOver({ ...createListenStreams(true), held: () => many.slice(0, 1), end: () => 0, unasked: () => 0 }, () => false, { now: () => slowClock });
      for (const answer of [down, async (): Promise<Answered> => ({ status: 401, body: null }), async (): Promise<Answered> => { throw new Error("away"); }, async (): Promise<Answered> => ({ status: 404, body: null })]) {
        changing.the.answer = answer;
        await changing.pass.run();
        slowClock += 60_000;
      }
      const [linesWhileItChanged, secondsWhileItChanged] = [[...changing.lines], changing.pass.unansweredS()];
      changing.the.answer = up;
      await changing.pass.run();
      slowClock += 5_000;
      assert(linesWhileItChanged.length === 1 && /\(503: the agent registry not read\)/.test(linesWhileItChanged[0]) && secondsWhileItChanged === 240 && changing.asked.length === 5 && changing.lines.length === 2
        && changing.lines[1] === "listen pass: answered again, 240 s after it first had no answer" && changing.pass.unansweredS() === 0,
        `an outage whose cause changes, a 503 then a 401, a call that throws and a 404: one line, with the first's cause, and none as it changes; the gauge counts through them all, and reads 0 once a pass is answered with the stream still held (${JSON.stringify(linesWhileItChanged.map((l) => l.slice(13, 100)))}; ${secondsWhileItChanged} s; ${changing.lines[1]})`);
      // One pass at a time: a pass asked for while one runs is that one.
      const oneAtATime = passOver({ ...createListenStreams(true), held: () => many.slice(0, 1), end: () => 0, unasked: () => 0 });
      oneAtATime.the.answer = async (input) => {
        await Bun.sleep(40);
        return up(input);
      };
      const together = await Promise.all([oneAtATime.pass.run(), oneAtATime.pass.run(), oneAtATime.pass.run()]);
      const afterThem = await oneAtATime.pass.run();
      assert(oneAtATime.asked.length === 2 && together.every((result) => same(result, { asked: 1, answered: 1, ended: 0 })) && same(afterThem, { asked: 1, answered: 1, ended: 0 }),
        `one pass at a time: three asked for at once are one pass and one request, and the next asked for is another (${oneAtATime.asked.length} request(s))`);
      // A pass that throws is this server's fault: said, and the next is made all the same.
      let throwing = 2;
      const faulty = passOver({ ...createListenStreams(true), held: () => { if (throwing-- > 0) throw throwing === 1 ? new RangeError("a fault of this server's own") : Object.assign(new Error("another"), { name: "E".repeat(100) }); return many.slice(0, 1); }, end: () => 0, unasked: () => 0 }, () => false, { intervalMs: 20 });
      faulty.the.answer = up;
      faulty.pass.start();
      await until(() => faulty.asked.length >= 2);
      faulty.pass.stop();
      assert(faulty.asked.length >= 2 && faulty.lines.length === 2 && faulty.lines[0] === "listen pass: failed, RangeError; made again in 0 s" && faulty.lines[1] === `listen pass: failed, ${"E".repeat(64)}; made again in 0 s` && same(faulty.said[0], { state: "failed", error: "RangeError" }) && same(faulty.said[1], { state: "failed", error: "E".repeat(64) }),
        `a pass that throws is said, by its error's name alone and 64 characters of it at most, and the next pass is made (${faulty.asked.length} request(s) after; ${JSON.stringify(faulty.lines)})`);
      // The timer: a pass at each interval once started, none before, none after its stop, and started once however often asked.
      listed = many.slice(0, 1);
      const ticking = passOver({ ...createListenStreams(true), held: () => listed, end: () => 0, unasked: () => 0 }, () => false, { intervalMs: 20 });
      ticking.the.answer = up;
      await Bun.sleep(60);
      const beforeStart = ticking.asked.length;
      ticking.pass.start();
      ticking.pass.start();
      await Bun.sleep(210);
      const whileStarted = ticking.asked.length;
      ticking.pass.stop();
      await Bun.sleep(40);
      const atStop = ticking.asked.length;
      await Bun.sleep(100);
      assert(beforeStart === 0 && whileStarted >= 4 && whileStarted <= 11 && ticking.asked.length === atStop,
        `the timer: no pass before it is started, one at each interval after, by one timer however often it is started, and none once it is stopped (${beforeStart} before, ${whileStarted} in 210 ms at 20 ms, ${ticking.asked.length - atStop} after its stop)`);
      // ── An operator's order (SMD-4493 PR 3b): the pass ends the streams held under a name that were opened before its latest order, once for each order's id ──
      const { LISTEN_ORDERS_REMEMBERED } = await import("./listen-pass.ts");
      const ORDER = (n: number) => `0d0e0f00-0000-4000-8000-${String(n).padStart(12, "0")}`;
      /** An hour ahead of this machine's clock: an order so dated is read with an age of nought, as one is where the database's clock was set back, and so as made in the moment the pass asked. */
      const aheadOfNow = () => Date.now() + 3_600_000;
      const orderStreams = createListenStreams(true, 12, 6);
      const orderStop = { cut: false, drainEnded: false };
      const orderApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: orderStreams, stop: orderStop });
      const ordering = passOver(orderStreams, () => orderStop.drainEnded);
      const endsFrom = (from: number) => endsSaid().slice(from).map((l) => `${l.agent} ${l.end}`);
      const [o1, o2, o3] = [await listenAs(orderApp, "listen:0", "write-raw"), await listenAs(orderApp, 7, "write-raw"), await listenAs(orderApp, "listen:0", "read-raw")];
      for (const s of [o1, o2, o3]) await s.read(50);
      // Half a second from the streams' opening to the order: an order is placed by its age counted back from when
      // the pass's request was sent, a moment before it was made, and a stream opened in that moment is not ended.
      await Bun.sleep(500);
      ordersNow.set("laptop", { id: ORDER(1), madeAt: Date.now() });
      await Bun.sleep(20);
      const o4 = await listenAs(orderApp, "listen:1", "write-raw");
      await o4.read(50);
      const endsAtOrder = endsSaid().length;
      const orderedPass = await ordering.pass.run();
      const placesAtTheOrder = [orderStreams.count, orderStreams.unsaid()];
      const [o1End, o2End, o3Still, o4Still] = [await o1.read(500), await o2.read(500), await o3.read(50), await o4.read(50)];
      const orderedEnds = endsFrom(endsAtOrder);
      const orderedAgain = await ordering.pass.run();
      assert(same(orderedPass, { asked: 1, answered: 1, ended: 2 }) && o1End.ended && o2End.ended && closings(o1End.text) === 1 && closings(o2End.text) === 1 && lastFrame(o1End.text).includes('"id":"listen:0"') && lastFrame(o2End.text).includes('"id":7,')
        && o1End.text === w1End.text && o2End.text === w2End.text && o1End.text === r1End.text && o2End.text === w3End.text && same(placesAtTheOrder, [2, 2])
        && !o3Still.ended && !o4Still.ended && orderStreams.count === 2 && orderStreams.unsaid() === 2 && same(orderedEnds, ["laptop ordered", "laptop ordered"]) && same(orderedAgain, { asked: 1, answered: 1, ended: 0 }) && endsSaid().length === endsAtOrder + 2 && ordering.lines.length === 0,
        `an operator's order on a name: the two streams held under it that were opened before the order are each sent their closing frame, which is all each is sent from then and is the SDK's own byte for byte, for a string's id and a number's, and ended, their places given back at once, before either client has read its end, and their ends recorded \`ordered\`; the stream that name opened after the order is kept, and so is another caller's; the next pass, given the same order, ends nothing; and nothing is said (${JSON.stringify(orderedPass)}, ${JSON.stringify(orderedEnds)}, ${orderStreams.count} open; then ${JSON.stringify(orderedAgain)})`);
      // Once for each order's id, however the clocks read. The order applied, read again as made this moment: it
      // ends nothing. An order older than the stream ends nothing either, and is spent by that: read again as made
      // this moment, it still ends nothing. A new order read so ends the stream.
      ordersNow.set("laptop", { id: ORDER(1), madeAt: aheadOfNow() });
      const sameIdPass = await ordering.pass.run();
      ordersNow.set("laptop", { id: ORDER(2), madeAt: Date.now() - 3_600_000 });
      const olderPass = await ordering.pass.run();
      ordersNow.set("laptop", { id: ORDER(2), madeAt: aheadOfNow() });
      const spentPass = await ordering.pass.run();
      const o4Kept = !(await o4.read(50)).ended;
      ordersNow.set("laptop", { id: ORDER(3), madeAt: aheadOfNow() });
      const endsAtThird = endsSaid().length;
      const thirdPass = await ordering.pass.run();
      const heldAtOnce = [orderStreams.count, orderStreams.held()];
      const o4End = await o4.read(500);
      assert(same([sameIdPass, olderPass, spentPass], Array(3).fill({ asked: 1, answered: 1, ended: 0 })) && o4Kept && same(thirdPass, { asked: 1, answered: 1, ended: 1 }) && o4End.ended && closings(o4End.text) === 1 && lastFrame(o4End.text).includes('"id":"listen:1"')
        && same(endsFrom(endsAtThird), ["laptop ordered"]) && same(heldAtOnce, [1, [CHATGPT]]) && !(await o3.read(50)).ended && orderStreams.count === 1,
        `once for each order's id: the order applied, read again with an age of nought, ends nothing; an order made before the stream was opened ends nothing, and read again with an age of nought still ends nothing, being spent; a new order read so ends the stream held as the pass asked, its caller listed no longer at once, and no other caller's (${JSON.stringify([sameIdPass, olderPass, spentPass, thirdPass])}, ${JSON.stringify(endsFrom(endsAtThird))})`);
      // By the whole name, whatever the digest; and a caller that no longer stands, ordered as well: a rotated
      // key's old stream is ended as `revoked`, first, and the stream under the new digest by the order.
      const o5 = await listenAs(orderApp, "listen:0", "write-raw");
      keyLines = KEY_LINES.map((line) => (line.startsWith("laptop:") ? `laptop:write:${hashKey("write-new")}` : line));
      const o6 = await listenAs(orderApp, "listen:2", "write-new");
      for (const s of [o5, o6]) await s.read(50);
      ordersNow.set("laptop", { id: ORDER(4), madeAt: aheadOfNow() });
      const endsAtBoth = endsSaid().length;
      const bothPass = await ordering.pass.run();
      const [o5End, o6End] = [await o5.read(500), await o6.read(500)];
      const bothEnds = endsFrom(endsAtBoth);
      keyLines = [...KEY_LINES];
      // The order's id is kept though the revoked were ended first: the stream the name opens next is kept, the same
      // order read as made this moment.
      const o6b = await listenAs(orderApp, "listen:3", "write-raw");
      await o6b.read(50);
      ordersNow.set("laptop", { id: ORDER(4), madeAt: aheadOfNow() });
      const bothAgain = await ordering.pass.run();
      const o6bKept = !(await o6b.read(50)).ended;
      await o6b.close();
      await until(() => orderStreams.count === 1);
      assert(same(bothPass, { asked: 1, answered: 1, ended: 2 }) && o5End.ended && o6End.ended && closings(o5End.text) === 1 && closings(o6End.text) === 1 && lastFrame(o6End.text).includes('"id":"listen:2"') && same(bothEnds, ["laptop revoked", "laptop ordered"])
        && same(bothAgain, { asked: 1, answered: 1, ended: 0 }) && o6bKept && orderStreams.count === 1 && !(await o3.read(50)).ended,
        `a name under two digests, the key rotated, and ordered too: the stream under the digest that has gone is ended as \`revoked\`, first, and the one under the new digest by the order, as \`ordered\`, each with one frame; the pass counts both, and the order's id is kept: a stream the name opens next is kept, that order read as made this moment (${JSON.stringify(bothPass)}, ${JSON.stringify(bothEnds)}; then ${JSON.stringify(bothAgain)})`);
      // The orders not read: the standings are answered all the same, so a revoked caller's stream is ended on that
      // pass; the order waits, said in one line for as long as it lasts, and is applied by the first pass that reads it.
      const o7 = await listenAs(orderApp, "listen:0", "write-raw");
      await o7.read(50);
      ordersNow.set("laptop", { id: ORDER(5), madeAt: aheadOfNow() });
      ordersAway = true;
      revokedNow.add(CHATGPT.digest);
      const endsAtUnread = endsSaid().length;
      const [unreadPass, unreadAgain] = [await ordering.pass.run(), await ordering.pass.run()];
      revokedNow.clear();
      const o3End = await o3.read(500);
      const o7Kept = !(await o7.read(50)).ended;
      const [endsWhileUnread, linesWhileUnread] = [endsFrom(endsAtUnread), [...ordering.lines]];
      ordersAway = false;
      const readPass = await ordering.pass.run();
      const o7End = await o7.read(500);
      const readAgainSaid = ordering.said[1];
      assert(same(unreadPass, { asked: 1, answered: 1, ended: 1 }) && same(unreadAgain, { asked: 1, answered: 1, ended: 0 }) && o3End.ended && o7Kept && same(endsWhileUnread, ["chatgpt revoked"]) && linesWhileUnread.length === 1
        && linesWhileUnread[0] === "listen pass: the REST core said which callers stand and not which an operator has ordered ended, in 1 of the pass's 1 request (the REST core could not read them): an order ends no listen stream meanwhile, and is applied by the first pass that reads it"
        && same(ordering.said[0], { state: "orders_unread", cause: "the REST core could not read them", requests: 1, unread: 1 })
        && same(readPass, { asked: 1, answered: 1, ended: 1 }) && o7End.ended && closings(o7End.text) === 1 && same(endsFrom(endsAtUnread), ["chatgpt revoked", "laptop ordered"]) && ordering.lines.length === 2
        && /^listen pass: an operator's orders are read again, \d+ s after an answer first gave none$/.test(ordering.lines[1]) && readAgainSaid.state === "orders_read" && readAgainSaid.after_s >= 0 && Object.keys(readAgainSaid).join() === "state,after_s" && orderStreams.count === 0
        && same(await passOf(orderApp), { answered: (await passOf(orderApp))?.answered, unanswered_since: null }),
        `the orders not read, the standings answered: a revoked caller's stream is ended on that pass all the same, and the order ends nothing meanwhile, said in one line however many passes meet it, with its cause and counts as fields; the first pass that reads the orders applies the one that waited, and says they are read again; none of it is an outage on keyed /health (${JSON.stringify([unreadPass, unreadAgain, readPass])}, ${JSON.stringify(endsFrom(endsAtUnread))}; ${JSON.stringify(ordering.lines.map((l) => l.slice(13, 90)))})`);
      // The orders unread and no stream held: nothing is asked, since a pass asks only while a stream is held, but
      // through an outage. That time of orders unread is over with the last stream, unsaid; with a stream held
      // again and the orders unread still, it is said again, as begun then. The pair that names no caller is not
      // asked of for the orders' sake; a caller that has its name is ordered like any.
      ordersAway = true;
      const o8 = await listenAs(orderApp, "listen:0", "write-raw");
      await o8.read(50);
      const awayWithAStream = await ordering.pass.run();
      await o8.close();
      await until(() => orderStreams.count === 0);
      const askedWithAStream = ordering.asked.length;
      const awayWithNone = await ordering.pass.run();
      ordersAway = false;
      const readWithNone = await ordering.pass.run();
      const [linesWithNone, askedWithNone, healthWithNone] = [ordering.lines.length, ordering.asked.length - askedWithAStream, await passOf(orderApp)];
      keyLines = [...KEY_LINES, `listen-pass:read:${hashKey("pass-raw")}`];
      const o9 = await listenAs(orderApp, "listen:0", "pass-raw");
      await o9.read(50);
      ordersAway = true;
      const awayAgain = await ordering.pass.run();
      const linesAwayAgain = ordering.lines.length;
      ordersAway = false;
      ordersNow.set("listen-pass", { id: ORDER(7), madeAt: aheadOfNow() });
      const endsAtNamesake = endsSaid().length;
      const namesakePass = await ordering.pass.run();
      const o9End = await o9.read(500);
      keyLines = [...KEY_LINES];
      ordersNow.clear();
      assert(same(awayWithAStream, { asked: 1, answered: 1, ended: 0 }) && same(awayWithNone, { asked: 0, answered: 0, ended: 0 }) && same(readWithNone, { asked: 0, answered: 0, ended: 0 }) && askedWithNone === 0
        && linesWithNone === 3 && /could not read them/.test(ordering.lines[2]) && healthWithNone?.unanswered_since === null
        && same(awayAgain, { asked: 1, answered: 1, ended: 0 }) && linesAwayAgain === 4 && ordering.lines[3] === ordering.lines[2] && same(ordering.said[3], ordering.said[2])
        && same(namesakePass, { asked: 1, answered: 1, ended: 1 }) && o9End.ended && closings(o9End.text) === 1 && same(endsFrom(endsAtNamesake), ["listen-pass ordered"]) && ordering.lines.length === 5 && /^listen pass: an operator's orders are read again, /.test(ordering.lines[4]),
        `the orders unread with no stream held: nothing is asked, of the pair that names no caller neither, while they are unread or once they could be read, and no outage is begun; that time of orders unread is over with the last stream, unsaid, and with a stream held again and the orders unread still it is said again; the pass then given them says they are read again; and that stream's caller, whose name is the very one of the pair that names none, is ended by an order on it like any (${JSON.stringify([awayWithAStream, awayWithNone, readWithNone, awayAgain, namesakePass])}; ${askedWithNone} request(s) with none held; ${JSON.stringify(endsFrom(endsAtNamesake))}; ${JSON.stringify(ordering.lines.slice(2).map((l) => l.slice(13, 70)))})`);
      // One name held under a digest and under none: the pass asks of the one, and an order on the name ends both.
      let digestGiven = true;
      const siblingStreams = createListenStreams(true, 6, 4);
      const siblingApp = createMcpApp({ rest: restGiving(() => (digestGiven ? LAPTOP.digest : undefined)), edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: siblingStreams, stop: { cut: false, drainEnded: false } });
      const sibling = passOver(siblingStreams);
      const sd1 = await listenAs(siblingApp, "listen:0", "write-raw");
      digestGiven = false;
      const sd2 = await listenAs(siblingApp, "listen:1", "write-raw");
      for (const s of [sd1, sd2]) await s.read(50);
      const siblingHeld = [siblingStreams.held(), siblingStreams.unasked(), siblingStreams.count];
      ordersNow.set("laptop", { id: ORDER(50), madeAt: aheadOfNow() });
      const endsAtSibling = endsSaid().length;
      const siblingPass = await sibling.pass.run();
      const [sd1End, sd2End] = [await sd1.read(500), await sd2.read(500)];
      ordersNow.clear();
      assert(same(siblingHeld, [[LAPTOP], 1, 2]) && same(sibling.asked[0]?.callers, [LAPTOP]) && same(siblingPass, { asked: 1, answered: 1, ended: 2 }) && sd1End.ended && sd2End.ended && closings(sd1End.text) === 1 && closings(sd2End.text) === 1
        && lastFrame(sd2End.text).includes('"id":"listen:1"') && same(endsFrom(endsAtSibling), ["laptop ordered", "laptop ordered"]) && siblingStreams.count === 0 && siblingStreams.unasked() === 0,
        `one name held under a digest and under none: the pass asks of the one pair, and an order on the name ends both streams, the one held with no digest too, each with its frame and recorded \`ordered\` (${JSON.stringify(siblingHeld.slice(1))} held with none and in all; ${JSON.stringify(siblingPass)}; ${JSON.stringify(endsFrom(endsAtSibling))})`);
      // An order that comes only beside a pair that no longer stands: the name held under a digest the registry has
      // revoked, and under none. The streams under the digest are ended as `revoked`; the order, which rode on that
      // pair alone, ends what is left under the name.
      digestGiven = true;
      const sd3 = await listenAs(siblingApp, "listen:2", "write-raw");
      digestGiven = false;
      const sd4 = await listenAs(siblingApp, "listen:3", "write-raw");
      for (const s of [sd3, sd4]) await s.read(50);
      revokedNow.add(LAPTOP.digest);
      ordersNow.set("laptop", { id: ORDER(51), madeAt: aheadOfNow() });
      const endsAtLonePair = endsSaid().length;
      const lonePairPass = await sibling.pass.run();
      revokedNow.clear();
      ordersNow.clear();
      const [sd3End, sd4End] = [await sd3.read(500), await sd4.read(500)];
      assert(same(lonePairPass, { asked: 1, answered: 1, ended: 2 }) && sd3End.ended && sd4End.ended && closings(sd3End.text) === 1 && closings(sd4End.text) === 1 && same(endsFrom(endsAtLonePair), ["laptop revoked", "laptop ordered"]) && siblingStreams.count === 0,
        `an order that comes only beside a pair that no longer stands: the stream under the revoked digest is ended as \`revoked\`, and the order on that one pair ends what is left under the name, a stream held under no digest, as \`ordered\` (${JSON.stringify(lonePairPass)}; ${JSON.stringify(endsFrom(endsAtLonePair))})`);
      // The app's own ending under an order: by the whole name and no other, a stream held with no digest among
      // them; only those opened before the time given; and nothing once the stop's drain has ended.
      const plainStreams = createListenStreams(true, 6, 4);
      const plainStop = { cut: false, drainEnded: false };
      const plainApp = createMcpApp({ rest: restGiving(() => undefined), edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: plainStreams, stop: plainStop });
      const beforeAny = Date.now();
      const [plain1, plain2] = [await listenAs(plainApp, "listen:0", "write-raw"), await listenAs(plainApp, 9, "read-raw")];
      for (const s of [plain1, plain2]) await s.read(50);
      await Bun.sleep(5);
      const endsAtPlain = endsSaid().length;
      const endedByOthers = [plainStreams.endOrdered([]), plainStreams.endOrdered([{ name: "lapto", before: Infinity }, { name: "laptop ", before: Infinity }, { name: "Laptop", before: Infinity }, { name: "", before: Infinity }]), plainStreams.endOrdered([{ name: "laptop", before: beforeAny }, { name: "laptop", before: 0 }, { name: "laptop", before: Number.NaN }])];
      const heldAsUnasked = plainStreams.unasked();
      const endedByName = plainStreams.endOrdered([{ name: "nobody", before: Infinity }, { name: "laptop", before: Date.now() }]);
      const [plain1End, plain2Still] = [await plain1.read(500), await plain2.read(50)];
      const endedTwice = plainStreams.endOrdered([{ name: "laptop", before: Infinity }]);
      plainStop.drainEnded = true;
      const endedAtStop = plainStreams.endOrdered([{ name: "chatgpt", before: Infinity }]);
      const plain2AtStop = await plain2.read(50);
      plainStreams.stopped();
      await plainStreams.close();
      await plain2.read(500);
      await until(() => plainStreams.count === 0);
      assert(same(endedByOthers, [0, 0, 0]) && heldAsUnasked === 2 && same(plainStreams.held(), []) && endedByName === 1 && plain1End.ended && closings(plain1End.text) === 1 && lastFrame(plain1End.text).includes('"id":"listen:0"') && !plain2Still.ended && endedTwice === 0
        && endedAtStop === 0 && !plain2AtStop.ended && same(endsFrom(endsAtPlain), ["laptop ordered", "chatgpt stop"]) && plainStreams.count === 0 && plainStreams.unsaid() === 0,
        `the app's ending under an order: no order ends nothing; a name that is not the whole name, cut short, with a space more, in another case or empty, ends nothing; a time before the stream's opening, nought, or no time at all ends nothing; the name with a time after it ends its stream, one held with no digest, with its frame, its place given back and its end \`ordered\`, and no other name's; a second time it ends nothing; and once the stop's drain has ended nothing is ended, the stream left the stop's (${JSON.stringify(endedByOthers)}, ${endedByName}, ${endedTwice}, ${endedAtStop}; ${JSON.stringify(endsFrom(endsAtPlain))})`);
      // How the pass places an order, and what it takes for one, over streams that say what they were asked to end.
      type Ordered = { name: string; before: number };
      const orderedByStub: Ordered[][] = [];
      const revokedByStub: string[] = [];
      let orderClock = 9_000_000;
      let orderListed = many.slice(0, 2);
      const orderStub = { ...createListenStreams(true), held: () => orderListed, end: (callers: readonly { name: string }[]) => { revokedByStub.push(...callers.map((c) => c.name)); return callers.length; }, endOrdered: (orders: readonly Ordered[]) => { orderedByStub.push(orders.map((o) => ({ ...o }))); return orders.length * 2; }, unasked: () => 0 };
      /** A 200 that gives each pair asked back as standing, `caller-1` as revoked, with what `more` gives for a pair beside it and `whole` beside them all; the clock is moved on by `takesMs` before it answers. */
      const giving = (more: (c: { name: string; digest: string }, request: number) => Record<string, unknown>, whole: Record<string, unknown> | ((request: number) => Record<string, unknown>) = { ordersRead: true }, takesMs = 0) => {
        let request = 0;
        return async (input: Asked): Promise<Answered> => {
          const n = request++;
          orderClock += takesMs;
          return { status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: c.name === "caller-1" ? "revoked" : "stands", ...more(c, n) })), ...(typeof whole === "function" ? whole(n) : whole) } };
        };
      };
      const AT = "2026-12-01T00:00:00.000Z";
      const byStub = passOver(orderStub, () => false, { now: () => orderClock });
      // An order 90.5 s old as its row was read, in an answer that took 7 s: placed 90.5 s before the request was sent.
      byStub.the.answer = giving((c) => (c.name === "caller-0" ? { order: { id: ORDER(10), at: AT, ageSeconds: 90.5 } } : {}), { ordersRead: true }, 7_000);
      const placedPass = await byStub.pass.run();
      const placedAt = orderedByStub.map((orders) => [...orders]);
      const placedAgain = await byStub.pass.run();
      const callsAfterAgain = orderedByStub.length;
      // A new order with an age of nought and no `at`, its id 64 characters: placed at the request's sending.
      orderClock = 9_100_000;
      byStub.the.answer = giving((c) => (c.name === "caller-0" ? { order: { id: "f".repeat(64), ageSeconds: 0 } } : {}));
      await byStub.pass.run();
      assert(same(placedPass, { asked: 1, answered: 1, ended: 3 }) && same(placedAt, [[{ name: "caller-0", before: 8_909_500 }]]) && same(placedAgain, { asked: 1, answered: 1, ended: 1 }) && callsAfterAgain === 1 && same(revokedByStub, ["caller-1", "caller-1", "caller-1"])
        && orderedByStub.length === 2 && same(orderedByStub[1], [{ name: "caller-0", before: 9_100_000 }]) && byStub.lines.length === 0,
        `an order is placed by its age, counted back from when the pass's request was sent and not from its answer, 7 s after: one 90.5 s old is 90.5 s before the request; the pass's count is the revoked and the ordered together; the order is given to the app once, the next pass ending only the revoked; and a new order whose age is nought, with no \`at\` and an id of 64 characters, is placed at the request's sending (${JSON.stringify(placedPass)}, ${JSON.stringify(orderedByStub)})`);
      // An answer that does not give the orders: nothing is ended under one, its standings stand, and it is said by
      // its cause. `ordersRead` false; absent, or anything but true; and an order that is not of the route's shape.
      const A_GOOD_ORDER = { id: ORDER(11), at: AT, ageSeconds: 1 };
      const notGiven: [string, Record<string, unknown>, unknown, string][] = [
        ["`ordersRead` false, an order beside it", { ordersRead: false }, A_GOOD_ORDER, "the REST core could not read them"],
        ["`ordersRead` absent", {}, A_GOOD_ORDER, "its answer says nothing of them, as a REST core from before SMD-4493's orders says nothing"],
        ["`ordersRead` a word", { ordersRead: "true" }, A_GOOD_ORDER, "its answer says nothing of them, as a REST core from before SMD-4493's orders says nothing"],
        ["`ordersRead` null", { ordersRead: null }, A_GOOD_ORDER, "its answer says nothing of them, as a REST core from before SMD-4493's orders says nothing"],
        ["`ordersRead` 1", { ordersRead: 1 }, A_GOOD_ORDER, "its answer says nothing of them, as a REST core from before SMD-4493's orders says nothing"],
        ...([["null", null], ["a word", "an order"], ["a list", [A_GOOD_ORDER]], ["empty", {}], ["an id that is a number", { id: 7, ageSeconds: 1 }], ["an empty id", { id: "", ageSeconds: 1 }], ["an id of 65 characters", { id: "f".repeat(65), ageSeconds: 1 }], ["no id", { ageSeconds: 1 }],
          ["no age", { id: ORDER(11) }], ["an age that is a word", { id: ORDER(11), ageSeconds: "1" }], ["an age under nought", { id: ORDER(11), ageSeconds: -0.001 }], ["an age without end", { id: ORDER(11), ageSeconds: Infinity }], ["an age that is no number", { id: ORDER(11), ageSeconds: Number.NaN }], ["an age that is null", { id: ORDER(11), ageSeconds: null }],
        ] as [string, unknown][]).map(([what, order]): [string, Record<string, unknown>, unknown, string] => [`an order that is ${what}`, { ordersRead: true }, order, "an order that is not of the route's shape"]),
      ];
      const notGivenWrong: string[] = [];
      for (const [what, whole, order, cause] of notGiven) {
        const [callsBefore, revokedBefore] = [orderedByStub.length, revokedByStub.length];
        const one = passOver(orderStub, () => false, { now: () => orderClock });
        one.the.answer = giving((c) => (c.name === "caller-0" ? { order } : {}), whole);
        const [first, second] = [await one.pass.run(), await one.pass.run()];
        orderClock += 60_000;
        const gaugeAMinuteOn = one.pass.unansweredS();
        orderClock -= 60_000;
        const ok = same(first, { asked: 1, answered: 1, ended: 1 }) && same(second, first) && orderedByStub.length === callsBefore && same(revokedByStub.slice(revokedBefore), ["caller-1", "caller-1"]) && one.lines.length === 1
          && one.lines[0] === `listen pass: the REST core said which callers stand and not which an operator has ordered ended, in 1 of the pass's 1 request (${cause}): an order ends no listen stream meanwhile, and is applied by the first pass that reads it`
          && same(one.said[0], { state: "orders_unread", cause, requests: 1, unread: 1 }) && one.pass.unansweredS() === 0 && gaugeAMinuteOn === 0 && orderStub.passed()?.unanswered_since === null && orderStub.passed()?.answered === new Date(orderClock).toISOString();
        if (!ok) notGivenWrong.push(`${what}: ${JSON.stringify([first, second, orderedByStub.slice(callsBefore), one.lines])}`);
      }
      assert(notGivenWrong.length === 0,
        `an answer that gives the standings and not the orders: \`ordersRead\` false, absent or anything but true, an order beside it or not, and an order that is not of the route's shape, by its id, its age or what it is; nothing is ended under an order, the revoked caller in the same answer is ended all the same, and one line says it with its cause, a second pass saying nothing more; it is no outage: the gauge 0, a minute on too, and keyed /health's pass answered then (${notGivenWrong.join(" | ") || `each of ${notGiven.length}`})`);
      // A question of names that all hold a NUL is answered `ordersRead: true` with nothing read: it says nothing
      // either way, so it neither ends a time of orders unread nor takes an order. With one name that holds none, it does.
      const NUL = String.fromCharCode(0);
      const nulNames = [{ name: `a${NUL}b`, digest: "1".repeat(64) }, { name: NUL, digest: "2".repeat(64) }];
      const nul = passOver(orderStub, () => false, { now: () => orderClock });
      orderListed = [...nulNames, many[5]];
      nul.the.answer = giving(() => ({}), { ordersRead: false }, 9_000);
      await nul.pass.run();
      orderListed = nulNames;
      const callsAtNul = orderedByStub.length;
      nul.the.answer = async (input) => ({ status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: c.digest[0] === "1" ? "revoked" : "stands", order: A_GOOD_ORDER })), ordersRead: true } });
      await nul.pass.run();
      const [linesOfNulAlone, callsOfNulAlone, revokedOfNulAlone] = [nul.lines.length, orderedByStub.length - callsAtNul, revokedByStub.at(-1)];
      orderListed = [...nulNames, many[5]];
      orderClock += 240_000;
      nul.the.answer = giving(() => ({}), { ordersRead: true }, 4_000);
      await nul.pass.run();
      const quiet = passOver(orderStub, () => false, { now: () => orderClock });
      orderListed = nulNames;
      quiet.the.answer = giving(() => ({}));
      await quiet.pass.run();
      const quietWhenRead = quiet.lines.length;
      quiet.the.answer = giving(() => ({}), {});
      await quiet.pass.run();
      assert(linesOfNulAlone === 1 && callsOfNulAlone === 0 && revokedOfNulAlone === nulNames[0].name && nul.lines.length === 2 && nul.lines[1] === "listen pass: an operator's orders are read again, 253 s after an answer first gave none" && same(nul.said[1], { state: "orders_read", after_s: 253 })
        && quietWhenRead === 0 && quiet.lines.length === 1 && /\(its answer says nothing of them, /.test(quiet.lines[0]),
        `a question of names that all hold a NUL, answered \`ordersRead: true\`: it does not end a time of orders unread and takes no order, one in its answer among them; a caller of such a name that is revoked in it is ended all the same; an answer for a name that holds none does end it, counted from when the pass that first had none was made, 9 s before its answer, to when this one came, 4 s after its asking; with nothing unread it says nothing; and an answer for such names that does not say the orders were read is orders unread like any (${linesOfNulAlone} line(s), ${callsOfNulAlone} call(s); ${JSON.stringify(nul.lines.map((l) => l.slice(13, 80)))})`);
      // A pass of two requests, one name in both under two digests. Each reads the orders anew: where they give the
      // name two orders, the one made later is applied, once for the name. Where one reads them and the other does
      // not, the order read is applied all the same, and the line says how many did not. Where one has no answer,
      // the other's order is applied, and that is the outage's to say.
      const twice = [{ name: "twice", digest: "a".repeat(64) }, ...many.slice(2, 257), { name: "twice", digest: "b".repeat(64) }];
      orderListed = twice;
      orderClock = 10_000_000;
      const split = passOver(orderStub, () => false, { now: () => orderClock });
      const callsAtSplit = orderedByStub.length;
      split.the.answer = giving((c, request) => (c.name === "twice" ? { order: request === 0 ? { id: ORDER(20), at: AT, ageSeconds: 100 } : { id: ORDER(21), at: AT, ageSeconds: 10 } } : {}), { ordersRead: true }, 3_000);
      const twoOrders = await split.pass.run();
      split.the.answer = giving((c) => (c.name === "twice" ? { order: { id: ORDER(21), at: AT, ageSeconds: 70 } } : {}));
      const sameLater = await split.pass.run();
      const callsAfterSame = orderedByStub.length - callsAtSplit;
      orderClock = 11_000_000;
      split.the.answer = giving((c) => (c.name === "twice" ? { order: { id: ORDER(22), at: AT, ageSeconds: 5 } } : {}), (request) => ({ ordersRead: request % 2 === 0 }));
      const oneUnread = await split.pass.run();
      orderClock = 12_000_000;
      let splitRequest = 0;
      const lastOrder = giving((c) => (c.name === "twice" ? { order: { id: ORDER(23), at: AT, ageSeconds: 2 } } : {}));
      split.the.answer = async (input) => (splitRequest++ % 2 === 0 ? { status: 503, body: null } : lastOrder(input));
      const oneUnanswered = await split.pass.run();
      orderClock = 13_000_000;
      let laterRequest = 0;
      const anOrderFirst = giving((c) => (c.name === "twice" ? { order: { id: ORDER(24), at: AT, ageSeconds: 1 } } : {}));
      split.the.answer = async (input) => (laterRequest++ % 2 === 1 ? { status: 503, body: null } : anOrderFirst(input));
      const laterUnanswered = await split.pass.run();
      const splitCalls = orderedByStub.slice(callsAtSplit);
      assert(same(split.asked.slice(0, 2).map((a) => a.callers.length), [256, 1]) && same(twoOrders, { asked: 2, answered: 2, ended: 2 }) && same(sameLater, { asked: 2, answered: 2, ended: 0 }) && callsAfterSame === 1
        && same(splitCalls, [[{ name: "twice", before: 10_003_000 - 10_000 }], [{ name: "twice", before: 11_000_000 - 5_000 }], [{ name: "twice", before: 12_000_000 - 2_000 }], [{ name: "twice", before: 13_000_000 - 1_000 }]]) && same(oneUnread, { asked: 2, answered: 2, ended: 2 }) && same(oneUnanswered, { asked: 2, answered: 1, ended: 2 }) && same(laterUnanswered, oneUnanswered)
        && split.lines.length === 3 && /^listen pass: the REST core said which callers stand and not which an operator has ordered ended, in 1 of the pass's 2 requests \(the REST core could not read them\)/.test(split.lines[0]) && same(split.said[0], { state: "orders_unread", cause: "the REST core could not read them", requests: 2, unread: 1 })
        && /^listen pass: the REST core did not say whether some callers stand, in 1 of its 2 requests/.test(split.lines[1]) && split.lines[2] === "listen pass: an operator's orders are read again, 1000 s after an answer first gave none",
        `a pass of two requests with one name in both: given two orders, the name is ended once, under the one made later, placed from its own request's sending; the next pass, given that order by both, ends nothing; given an order by a request that read the orders while the other did not, it is applied, and one line says that one of two gave none; and with one request unanswered the other's order is applied, whether the unanswered one comes before it or after, the outage's line saying the rest, the orders read again by the answer that came (${JSON.stringify([twoOrders, sameLater, oneUnread, oneUnanswered])}; ${JSON.stringify(splitCalls)}; ${JSON.stringify(split.lines.map((l) => l.slice(13, 70)))})`);
      // An outage met while the orders are unread has its own line. And an answer that comes once the stop's drain
      // has ended applies no order.
      orderListed = many.slice(0, 1);
      const silent = passOver(orderStub, () => false, { now: () => orderClock });
      silent.the.answer = giving(() => ({}), { ordersRead: false });
      await silent.pass.run();
      silent.the.answer = async () => ({ status: 503, body: null });
      await silent.pass.run();
      const linesInSilence = silent.lines.map((l) => l.slice(13, 39));
      // No stream held, both still open: the pair that names no caller is asked of, for the outage. Its answer ends
      // the outage and is not read for the orders: an order on its name is not given to the app. The time
      // of orders unread is over with the last stream, unsaid: a pass that then asks of a caller and is given the
      // orders has nothing to say.
      orderListed = [];
      const callsInSilence = orderedByStub.length;
      silent.the.answer = giving(() => ({ order: { id: ORDER(31), at: AT, ageSeconds: 0 } }));
      const ofNoCaller = await silent.pass.run();
      const askedInSilence = silent.asked.at(-1)?.callers.map((c) => c.name);
      const callsForNoCaller = orderedByStub.length - callsInSilence;
      orderListed = many.slice(0, 1);
      let orderStopped = false;
      const callsAtStop = orderedByStub.length;
      const stopping = passOver(orderStub, () => orderStopped, { now: () => orderClock });
      const anOrderForAll = giving(() => ({ order: { id: ORDER(30), at: AT, ageSeconds: 0 } }));
      stopping.the.answer = async (input) => {
        orderStopped = true;
        return anOrderForAll(input);
      };
      const atTheStop = await stopping.pass.run();
      const linesOnceAnswered = silent.lines.length;
      silent.the.answer = giving(() => ({}));
      await silent.pass.run();
      assert(same(linesInSilence, ["the REST core said which c", "the REST core did not say "]) && same(ofNoCaller, { asked: 1, answered: 1, ended: 0 }) && same(askedInSilence, ["listen-pass"]) && callsForNoCaller === 0 && linesOnceAnswered === 3
        && /^listen pass: answered again, /.test(silent.lines[2]) && silent.lines.length === 3 && same(atTheStop, { asked: 1, answered: 1, ended: 0 }) && orderedByStub.length === callsAtStop && stopping.lines.length === 0,
        `an outage met while the orders are unread has its own line, and the orders' is not said again; with no stream held then, the pair that names no caller is asked of for the outage, which its answer ends; that answer gives the orders and an order on the pair's name, and neither is taken: nothing is given to the app; the time of orders unread was over with the last stream, and the next pass that asks of a caller and is given the orders says nothing of it; and an order in an answer that comes once the stop's drain has ended is not applied (${callsForNoCaller} call(s); ${JSON.stringify(askedInSilence)}; ${JSON.stringify(linesInSilence)}; ${JSON.stringify(atTheStop)})`);
      // A time of orders unread is of the streams held. With none held nothing is asked and it is over, unsaid; nine
      // days on, a stream held and the orders unread for another cause, it is said again with that cause, and
      // "read again" counts from then (left standing through the gap, the second failure wrote no line, and "read
      // again" counted the nine days).
      orderListed = many.slice(0, 1);
      orderClock = 30_000_000;
      const gapped = passOver(orderStub, () => false, { now: () => orderClock });
      gapped.the.answer = giving(() => ({}), { ordersRead: false });
      await gapped.pass.run();
      orderListed = [];
      const askedBeforeTheGap = gapped.asked.length;
      for (let passes = 0; passes < 3; passes++) {
        orderClock += 60_000;
        await gapped.pass.run();
      }
      const askedInTheGap = gapped.asked.length - askedBeforeTheGap;
      orderListed = many.slice(0, 1);
      orderClock += 9 * 86_400_000;
      gapped.the.answer = giving(() => ({}), {});
      await gapped.pass.run();
      await gapped.pass.run();
      orderClock += 120_000;
      gapped.the.answer = giving(() => ({}));
      await gapped.pass.run();
      assert(askedInTheGap === 0 && gapped.lines.length === 3 && /\(the REST core could not read them\)/.test(gapped.lines[0]) && /\(its answer says nothing of them, /.test(gapped.lines[1])
        && gapped.lines[2] === "listen pass: an operator's orders are read again, 120 s after an answer first gave none" && same(gapped.said[2], { state: "orders_read", after_s: 120 }),
        `a time of orders unread is of the streams held: with none held nothing is asked and it is over, unsaid; nine days on, with a stream held and the orders unread for another cause, it is said again, with that cause, once; and "read again" counts from that beginning (${askedInTheGap} request(s) in the gap; ${JSON.stringify(gapped.lines.map((l) => l.slice(13, 60)))}; ${gapped.lines[2]})`);
      // With a caller asked of throughout: a pass with no answer neither ends a time of orders unread nor says it
      // again, and a cause that changes is not said. Unread; no answer; unread for another cause; read.
      orderListed = many.slice(0, 1);
      orderClock = 40_000_000;
      const blip = passOver(orderStub, () => false, { now: () => orderClock });
      blip.the.answer = giving(() => ({}), { ordersRead: false });
      await blip.pass.run();
      orderClock += 60_000;
      blip.the.answer = async () => ({ status: 503, body: null });
      await blip.pass.run();
      orderClock += 60_000;
      blip.the.answer = giving(() => ({}), {});
      await blip.pass.run();
      orderClock += 60_000;
      blip.the.answer = giving(() => ({}));
      await blip.pass.run();
      assert(blip.lines.length === 4 && /\(the REST core could not read them\)/.test(blip.lines[0]) && /did not say which callers stand/.test(blip.lines[1]) && blip.lines[2] === "listen pass: answered again, 60 s after it first had no answer"
        && blip.lines[3] === "listen pass: an operator's orders are read again, 180 s after an answer first gave none",
        `with a caller asked of throughout, the orders unread, then no answer, then unread for another cause, then read: one line for the orders as that begins, none at the pass with no answer but the outage's own, none as the cause changes, and "read again" counted from the first, through the pass with no answer (${JSON.stringify(blip.lines.map((l) => l.slice(13, 75)))})`);
      // An order's id is kept through a pass that finds no stream held and through one with no answer: read again
      // after either, as made that moment, it is not given to the app.
      const sameOrder = giving((c) => (c.name === "caller-0" ? { order: { id: ORDER(60), at: AT, ageSeconds: 0 } } : {}));
      const keptThrough = passOver(orderStub, () => false, { now: () => orderClock });
      const callsAtKept = orderedByStub.length;
      keptThrough.the.answer = sameOrder;
      await keptThrough.pass.run();
      orderListed = [];
      await keptThrough.pass.run();
      orderListed = many.slice(0, 1);
      keptThrough.the.answer = async () => ({ status: 503, body: null });
      await keptThrough.pass.run();
      keptThrough.the.answer = sameOrder;
      await keptThrough.pass.run();
      await keptThrough.pass.run();
      const callsWhileKept = orderedByStub.length - callsAtKept;
      // Two names ordered, one in each of a pass's two requests: both are given to the app, at once.
      orderListed = many.slice(0, 300);
      const twoNames = passOver(orderStub, () => false, { now: () => orderClock });
      twoNames.the.answer = giving((c) => (c.name === "caller-0" || c.name === "caller-299" ? { order: { id: `order-of-${c.name}`, at: AT, ageSeconds: 0 } } : {}));
      const twoNamesPass = await twoNames.pass.run();
      const givenForTwoNames = orderedByStub.at(-1)?.map((o) => o.name);
      assert(callsWhileKept === 1 && same(twoNames.asked.map((a) => a.callers.length), [256, 44]) && same(givenForTwoNames, ["caller-0", "caller-299"]) && same(twoNamesPass, { asked: 2, answered: 2, ended: 5 }),
        `an order's id is kept through a pass that finds no stream held and one with no answer: read again after them with an age of nought, it is given to the app no second time; and two names ordered, one in each of a pass's two requests, are both given to the app, in one call (${callsWhileKept} call(s); ${JSON.stringify(givenForTwoNames)}; ${JSON.stringify(twoNamesPass)})`);
      // A stream held under no digest beside a caller asked of does not end a time of orders unread, or have it said
      // at every pass; held alone, with no caller to ask of, it does end it, unsaid, as no stream held does.
      orderListed = many.slice(0, 1);
      const besideNone = passOver({ ...orderStub, unasked: () => 1 }, () => false, { now: () => orderClock });
      besideNone.the.answer = giving(() => ({}), { ordersRead: false });
      await besideNone.pass.run();
      await besideNone.pass.run();
      const saidBeside = besideNone.said.map((said) => said.state);
      orderListed = [];
      const askedBesideNone = besideNone.asked.length;
      await besideNone.pass.run();
      const askedOfNoneAlone = besideNone.asked.length - askedBesideNone;
      orderListed = many.slice(0, 1);
      await besideNone.pass.run();
      assert(same(saidBeside, ["unasked", "orders_unread"]) && askedOfNoneAlone === 0 && same(besideNone.said.map((said) => said.state), ["unasked", "orders_unread", "orders_unread"]),
        `a stream held under no digest beside a caller asked of leaves a time of orders unread as it is, said once; held alone, with no caller to ask of, nothing is asked and that time is over, unsaid, and it is said again when a caller is asked of again (${JSON.stringify(besideNone.said.map((said) => said.state))}; ${askedOfNoneAlone} request(s) with that stream alone)`);
      // A pass of three requests, one that could not read the orders, one with no answer and one that says nothing of
      // them: one line, with how many of the pass's requests gave none and the first's cause. While one request
      // still gives none, the time of orders unread neither ends nor is said again; it ends when every answer gives them.
      const lettered = (of: (letter: string) => Answered | Record<string, unknown>) => async (input: Asked): Promise<Answered> => {
        const given = of(input.callers[0].name[0]);
        return typeof given.status === "number" ? (given as Answered) : { status: 200, body: { callers: input.callers.map((c) => ({ ...c, standing: "stands" })), ...given } };
      };
      orderListed = ["a", "b", "c"].map((letter) => ({ name: letter.repeat(400 * 1024), digest: letter.repeat(64) }));
      orderClock = 20_000_000;
      const mixed = passOver(orderStub, () => false, { now: () => orderClock });
      mixed.the.answer = lettered((letter) => (letter === "a" ? { ordersRead: false } : letter === "b" ? { status: 503, body: null } : {}));
      const mixedFirst = await mixed.pass.run();
      orderClock += 60_000;
      mixed.the.answer = lettered((letter) => ({ ordersRead: letter !== "b" }));
      const mixedSecond = await mixed.pass.run();
      const linesWhileMixed = [...mixed.lines];
      orderClock += 60_000;
      mixed.the.answer = lettered(() => ({ ordersRead: true }));
      await mixed.pass.run();
      // A clock set back while the orders are unread gives 0 s, as an outage's line has it.
      orderListed = many.slice(0, 1);
      const setBack = passOver(orderStub, () => false, { now: () => orderClock });
      setBack.the.answer = giving(() => ({}), { ordersRead: false });
      await setBack.pass.run();
      orderClock -= 300_000;
      setBack.the.answer = giving(() => ({}));
      await setBack.pass.run();
      assert(same(mixedFirst, { asked: 3, answered: 2, ended: 0 }) && same(mixedSecond, { asked: 3, answered: 3, ended: 0 }) && linesWhileMixed.length === 3
        && /^listen pass: the REST core did not say whether some callers stand, in 1 of its 3 requests/.test(linesWhileMixed[0])
        && linesWhileMixed[1] === "listen pass: the REST core said which callers stand and not which an operator has ordered ended, in 2 of the pass's 3 requests (the REST core could not read them): an order ends no listen stream meanwhile, and is applied by the first pass that reads it"
        && same(mixed.said[1], { state: "orders_unread", cause: "the REST core could not read them", requests: 3, unread: 2 }) && linesWhileMixed[2] === "listen pass: answered again, 60 s after it first had no answer"
        && mixed.lines.length === 4 && mixed.lines[3] === "listen pass: an operator's orders are read again, 120 s after an answer first gave none"
        && setBack.lines[1] === "listen pass: an operator's orders are read again, 0 s after an answer first gave none" && same(setBack.said[1], { state: "orders_read", after_s: 0 }),
        `a pass of three requests, one that could not read the orders, one unanswered and one that says nothing of them: one line for the orders, saying two of the pass's three and the first's cause; a pass in which one request of three still gives none neither ends that time nor says it again; one in which every answer gives them ends it, counted from the first; and a clock set back meanwhile gives 0 s (${JSON.stringify(mixed.lines.map((l) => l.slice(13, 100)))}; ${setBack.lines[1]})`);
      // The app throwing as it ends streams under an order: the pass throws, the order's id is not kept, and the
      // next pass gives the order to the app again.
      let throwsLeft = 1;
      const givenToThrowing: Ordered[][] = [];
      const throwingStub = { ...orderStub, endOrdered: (orders: readonly Ordered[]) => { givenToThrowing.push(orders.map((o) => ({ ...o }))); if (throwsLeft-- > 0) throw new Error("a fault of the app's own"); return 1; } };
      const faulted = passOver(throwingStub, () => false, { now: () => orderClock });
      faulted.the.answer = giving((c) => (c.name === "caller-0" ? { order: { id: ORDER(40), at: AT, ageSeconds: 0 } } : {}));
      const whatWasThrown = await faulted.pass.run().then(() => "nothing thrown", (e: Error) => e.message);
      const afterTheThrow = await faulted.pass.run();
      const andAfter = await faulted.pass.run();
      assert(whatWasThrown === "a fault of the app's own" && same(afterTheThrow, { asked: 1, answered: 1, ended: 1 }) && same(andAfter, { asked: 1, answered: 1, ended: 0 }) && givenToThrowing.length === 2 && same(givenToThrowing[0].map((o) => o.name), ["caller-0"]) && same(givenToThrowing[1].map((o) => o.name), ["caller-0"]),
        `the app throwing as it ends streams under an order: the pass throws with it, the order's id is not kept, the next pass gives the order to the app again, and the one after does not (${whatWasThrown}; ${JSON.stringify([afterTheThrow, andAfter])}; ${givenToThrowing.length} time(s) given)`);
      // The order last applied is remembered for 1,024 names, the name ordered longest ago forgotten first: a name
      // forgotten is given to the app again, which ends under it only what was opened before the order.
      const names = Array.from({ length: LISTEN_ORDERS_REMEMBERED + 1 }, (_, i) => ({ name: `n-${i}`, digest: String(i % 10).repeat(64) }));
      const remembering = passOver(orderStub, () => false, { now: () => orderClock });
      remembering.the.answer = giving((c) => ({ order: { id: `order-of-${c.name}`, at: AT, ageSeconds: 0 } }));
      const callsAtMany = orderedByStub.length;
      for (let from = 0; from < names.length; from += 205) {
        orderListed = names.slice(from, from + 205);
        await remembering.pass.run();
      }
      const givenWhileFilling = orderedByStub.slice(callsAtMany).map((orders) => orders.length);
      orderListed = [names[0], names[1], names[LISTEN_ORDERS_REMEMBERED]];
      await remembering.pass.run();
      const givenForTheFirst = orderedByStub.at(-1)?.map((o) => o.name);
      orderListed = [names[0], names[1], names[2]];
      await remembering.pass.run();
      const givenForTheSecond = orderedByStub.at(-1)?.map((o) => o.name);
      // A name ordered again, under a new id, is the one ordered last: the next forgotten is the oldest of the others.
      // Remembered now, oldest first: n-3 to n-1024, n-0, n-1.
      remembering.the.answer = giving((c) => ({ order: { id: c.name === "n-3" ? "a-second-order-of-n-3" : `order-of-${c.name}`, at: AT, ageSeconds: 0 } }));
      orderListed = [names[3]];
      await remembering.pass.run();
      const givenForANewId = orderedByStub.at(-1)?.map((o) => o.name);
      const callsBeforeNone = orderedByStub.length;
      orderListed = [names[3], names[5]];
      await remembering.pass.run();
      const callsForNone = orderedByStub.length - callsBeforeNone;
      const another = { name: "one-more", digest: "7".repeat(64) };
      orderListed = [another];
      await remembering.pass.run();
      orderListed = [names[3], names[4], names[5]];
      await remembering.pass.run();
      const givenOnceOneMore = orderedByStub.at(-1)?.map((o) => o.name);
      assert(LISTEN_ORDERS_REMEMBERED === 1024 && same(givenWhileFilling, [205, 205, 205, 205, 205]) && same(givenForTheFirst, ["n-0"]) && same(givenForTheSecond, ["n-1"]) && same(givenForANewId, ["n-3"]) && callsForNone === 0 && same(givenOnceOneMore, ["n-4"]) && orderedByStub.length === callsAtMany + 10,
        `the order last applied is remembered for 1,024 names: of 1,025 ordered in turn, the first is forgotten and given to the app again, the second and the last are not; and the second, then the oldest, is forgotten in its turn; a name ordered again under a new id is given again and is then the one ordered last, so that with one name more it is the oldest of the others that is forgotten (${JSON.stringify(givenWhileFilling)}; ${JSON.stringify([givenForTheFirst, givenForTheSecond, givenForANewId, givenOnceOneMore])}; ${callsForNone} call(s) for names remembered)`);
    }
    // A close after the drain's end that the app was not told of, as the twenty-four streams' stop further above was told, is the stop's all the same, said at the close.
    const flaggedStop = { cut: false, drainEnded: false };
    const flaggedStreams = createListenStreams(true, 3, 2);
    const flaggedApp = createMcpApp({ rest, edge: () => ({ configured: false, origin: null }), warn: () => {}, listen: flaggedStreams, stop: flaggedStop });
    const f1 = reading(await flaggedApp.fetch(requestFor("subscriptions/listen", listenParams, "write-raw", { modern: true })));
    await f1.read(50);
    const endsAtFlag = endsSaid().length;
    flaggedStop.drainEnded = true;
    await flaggedStreams.close();
    await f1.read(500);
    await until(() => endsSaid().length === endsAtFlag + 1);
    assert(endsSaid().length === endsAtFlag + 1 && endsSaid().at(-1)?.end === "stop" && flaggedStreams.count === 0 && flaggedStreams.unsaid() === 0, `a stream closed once the drain's end is flagged, with no word to the app first: its end is the stop's, said at its close, and it is kept no longer (${JSON.stringify(endsSaid().slice(endsAtFlag).map((l) => l.end))}; open ${flaggedStreams.count}, ${flaggedStreams.unsaid()} unsaid)`);
  }

  console.warn = warnBefore;
  useRequestLog(before);
}

console.log("\n[10] The token exchange at the hop (SMD-2286 PR 2): an OAuth token traded for the REST core's, cached by its digest, never sent as a key; its refusals RFC 6750's");
{
  const ORIGIN = "https://brain.example.test";
  const ISSUER = `${ORIGIN}/auth`;
  // ES256 by WebCrypto (its signature is JWS's r||s): the authorization server's key, and a JWT minted with it.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
  const mint = async (claims: Record<string, unknown>) => {
    // Every token the authorization server signs names its client (RFC 9068): a connector's, unless the claims say otherwise.
    const nowS = Math.floor(Date.now() / 1000);
    const head = `${b64({ alg: "ES256", typ: "at+jwt", kid: "t" })}.${b64({ iss: ISSUER, iat: nowS, exp: nowS + 600, client_id: "connector", ...claims })}`;
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(head)));
    return `${head}.${Buffer.from(sig).toString("base64url")}`;
  };
  const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  // The authorization server's token endpoint, as deploy/auth/server.ts's grant answers: the `mcp` client's secret, the
  // subject's /mcp audience, the same subject and scope, `act: {sub: "mcp", act: {sub: <the subject token's client>}}`
  // (SMD-3064), the REST core's audience.
  let asMode: "ok" | "down" | "busy" | "limited" | "truncated" | "stalled" | "echo" | "echo-hex" | "slow" | "invalid_grant" | "invalid_scope" | "invalid_client" = "ok";
  // A bare 64-hex value, the shape of OB1_AUTH_SECRET_MCP and of a keygen key, starting with a letter.
  const HEX64 = `f${"0123456789abcdef".repeat(4).slice(1)}`;
  // The authorization server's health, as the edge's probe reads it: asked every time (no TTL), so a step flips it.
  let asUp = true;
  useAuthReachability(new AuthReachability("http://auth.test/healthz", 0, 500, (async () => new Response(null, { status: asUp ? 200 : 503 })) as unknown as typeof fetch));
  let trades = 0;
  let lastForm: URLSearchParams | null = null;
  const asFetch = async (req: Request): Promise<Response> => {
    trades++;
    if (asMode === "down") throw new TypeError("fetch failed: connection refused");
    // Slower than the keyed routes' 2.5 s deadline, within the trade's 5 s.
    if (asMode === "slow") await new Promise((done) => setTimeout(done, 3_000));
    if (asMode === "busy") return new Response("busy", { status: 503 });
    if (asMode === "limited") return Response.json({ error: "slow_down" }, { status: 429 });
    // A 200 cut short, as a body that stalled past the timeout reads.
    if (asMode === "truncated") return new Response('{"access_token":"ey', { status: 200, headers: { "content-type": "application/json" } });
    // A refusal whose body stalls past the timeout, as the fetch's signal ends it.
    if (asMode === "stalled") return new Response(new ReadableStream({ start(c) { c.error(new DOMException("The operation timed out.", "TimeoutError")); } }), { status: 400, headers: { "content-type": "application/json" } });
    const form = new URLSearchParams(await req.text());
    lastForm = form;
    const okClient = req.headers.get("authorization") === `Basic ${Buffer.from("mcp:mcp-secret").toString("base64")}`;
    if (asMode === "invalid_client" || !okClient) return Response.json({ error: "invalid_client" }, { status: 401 });
    // An authorization server that echoes what it was sent in `error`: none of it may reach the log.
    if (asMode === "echo-hex") return Response.json({ error: HEX64 }, { status: 400 });
    if (asMode === "echo") return Response.json({ error: `invalid_request ${form.get("subject_token")} ${req.headers.get("authorization")}` }, { status: 400 });
    if (asMode !== "ok") return Response.json({ error: asMode }, { status: 400 });
    const subject = claimsOf(form.get("subject_token") ?? "");
    const exchanged = await mint({ sub: subject.sub, scope: subject.scope, aud: form.get("resource"), act: { sub: "mcp", act: { sub: subject.client_id } }, exp: subject.exp, client_id: "mcp" });
    // The token's lifetime as issued, not read off the wall clock: the
    // exchanger below runs on `clock`, so a wall-clock answer read 599 when
    // the mint and the trade fell either side of a second, and the "594 s on"
    // row then asked at the entry's `until`, the first instant it is gone, and
    // traded again (SMD-3470's review, once in ~14 runs beside the background
    // suites). A real server answers the time left (deploy/auth/server.ts);
    // the two agree when the mint and the trade fall in one wall-clock second,
    // and the stub answers the lifetime so that a straddle can't move the entry.
    return Response.json({ access_token: exchanged, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: (subject.exp as number) - (subject.iat as number), scope: subject.scope });
  };
  let clock = Date.now();
  let keysDown = false;
  const exchanger = createExchanger(exchangeSettings(ORIGIN, "mcp-secret")!, { fetch: asFetch, now: () => clock });
  // The REST core checking its own tokens (server-portable/oauth-token.ts), over the stub core above.
  const restWithTokens = createRestApp({
    core, init: () => {}, track: (run) => run(), log: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: [`laptop:write:${hashKey("write-raw")}`, `mcp:forward:${hashKey("fwd-raw")}`, `legacy:read:${hashKey("team.alice.k2026")}`].join(",") }),
    revoked: async (digests) => digests.filter((digest) => revokedNow.has(digest)),
    orders: ordersOfNow,
    faultLog: () => {},
    tokens: () => checkerOver(tokenSettings({ COMPOSE_PROFILES: "auth", OB1_PUBLIC_ORIGIN: ORIGIN })!, async () => {
      if (keysDown) throw new TypeError("fetch failed: the key set could not be read");
      return pair.publicKey;
    }),
    resolve: async (p) => (p.scope === "forward" ? { status: "ok", agentId: "agent-f" } : identity),
  });
  const restCalls: { key: string | null; bearer: string | null }[] = [];
  // A REST core echoing a secret in its code — at whoami, as the forwarder's refusal, at an operation: never printed whole.
  let whoamiEcho = false;
  let forwarderEcho = false;
  let opEcho = false;
  const tokenRest = createRestClient({
    baseUrl: "http://api.ob1.internal",
    fetch: async (req) => {
      restCalls.push({ key: req.headers.get("x-brain-key"), bearer: req.headers.get("authorization") });
      const atWhoami = new URL(req.url).pathname.endsWith("/whoami");
      if (whoamiEcho && atWhoami) return Response.json({ code: HEX64 }, { status: 500 });
      if (forwarderEcho && atWhoami) return Response.json({ code: HEX64, credential: "forwarder" }, { status: 401 });
      if (opEcho && !atWhoami) return Response.json({ code: HEX64 }, { status: 409 });
      return restWithTokens.fetch(req);
    },
    forwarderKey: "fwd-raw",
  });
  let trading: boolean = true;
  const tokenApp = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => (trading ? exchanger : null), warn: (line) => warned.push(line) });
  const warned: string[] = [];
  const ask = async (token: string | null, opts: { method?: string; params?: unknown; host?: string; key?: string; access?: string; path?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (opts.key) headers["x-brain-key"] = opts.key;
    if (opts.access) headers["x-access-key"] = opts.access;
    const r = await tokenApp.fetch(new Request(`${opts.host ?? ORIGIN}${opts.path ?? "/mcp"}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: opts.method ?? "tools/list", params: opts.params ?? {} }) }));
    return { status: r.status, headers: r.headers, body: firstMessage(await r.text()) };
  };
  const www = (r: { headers: Headers }) => r.headers.get("www-authenticate") ?? "";
  const toolNames = (r: { body: Record<string, unknown> | null }) => namesIn(r.body).sort();
  identity = { status: "ok", agentId: "agent-o" };

  // A write connector: traded once, then from the cache; its calls carry the exchanged token, never the client's.
  const write = await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-w" });
  trades = 0;
  restCalls.length = 0;
  let r = await ask(write);
  assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "write" })].sort()) && trades === 1, `a write token: traded once, a write key's tools (${r.status}, ${toolNames(r).length} tools, ${trades} trade)`);
  const sent = lastForm as URLSearchParams | null;
  assert(sent?.get("grant_type") === "urn:ietf:params:oauth:grant-type:token-exchange" && sent?.get("resource") === `${ORIGIN}/api` && sent?.get("subject_token") === write, "…by RFC 8693, for the REST core's resource, as the `mcp` client");
  assert(restCalls.every((c) => c.key === null && c.bearer !== `Bearer ${write}` && c.bearer?.startsWith("Bearer ")), "…and the REST core is sent the exchanged token as a bearer, never the client's token, never as a key");
  r = await ask(write);
  assert(r.status === 200 && trades === 1, `the same token again: from the cache, no second trade (${trades})`);
  // A token caller's listen stream is kept by its name and the digest whoami gives for it, and ended by them (SMD-4493 PR 2c-1).
  {
    const { createListenStreams } = await import("./listen-streams.ts");
    const tokenStreams = createListenStreams(true, 4, 4);
    const tokenHolding = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: () => {}, listen: tokenStreams, stop: { cut: false, drainEnded: false } });
    // Two tokens of one grant and one of another client's (review pass 2: the digest was held to a shape, and one made
    // of the token itself, which changes at every refresh and would always be answered `stands`, passed).
    const again = await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-w", jti: "a second token of the same grant" });
    const others = await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-x" });
    const tokenListen = async (token: string) => {
      const made = requestFor("subscriptions/listen", { notifications: { toolsListChanged: true } }, token, { modern: true, via: "bearer" });
      return tokenHolding.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: made.headers, body: await made.text() }));
    };
    const [stream, streamAgain, streamOthers] = [await tokenListen(write), await tokenListen(again), await tokenListen(others)];
    for (let waited = 0; tokenStreams.count < 3 && waited < 1_000; waited += 10) await Bun.sleep(10);
    const tokenHeld = tokenStreams.held().sort((a, b) => (a.name < b.name ? -1 : 1));
    const tokenMisnamed = tokenHeld.length === 2 ? tokenStreams.end([{ name: tokenHeld[0].name, digest: tokenHeld[1].digest }]) : -1;
    const tokenEnded = tokenStreams.end(tokenHeld.slice(0, 1));
    // Read under a bound: a stream that is not ended fails the row and does not hang the suite.
    const tokenReader = stream.body!.getReader();
    const late = Bun.sleep(1_000).then(() => "late" as const);
    let [tokenText, tokenClosed] = ["", false];
    for (;;) {
      const next = await Promise.race([tokenReader.read(), late]);
      if (next === "late") break;
      if (next.done) { tokenClosed = true; break; }
      tokenText += new TextDecoder().decode(next.value);
    }
    await tokenReader.cancel().catch(() => {});
    const openAfter = tokenStreams.count;
    for (const left of [streamAgain, streamOthers]) await left.body?.cancel().catch(() => {});
    for (let waited = 0; tokenStreams.count > 0 && waited < 1_000; waited += 10) await Bun.sleep(10);
    assert(stream.status === 200 && again !== write && tokenHeld.length === 2 && tokenHeld[0].name === "oauth:operator+connector-w" && tokenHeld[1].name === "oauth:operator+connector-x"
      && tokenHeld[0].digest === subjectHash(ISSUER, "operator", "connector-w") && tokenHeld[1].digest === subjectHash(ISSUER, "operator", "connector-x") && tokenMisnamed === 0 && tokenEnded === 2 && tokenClosed && openAfter === 1 && /"resultType":"complete".*\n\n$/.test(tokenText),
      `a token caller's listen streams are kept by its name and the digest whoami gives for it, which is the registry's own for its grant, one for two tokens of it and another for another client's, and ended by name and digest both with the closing frame (${stream.status}, ${JSON.stringify(tokenHeld.map((c) => c.name))}, ${tokenEnded} ended, closed ${tokenClosed}, ${openAfter} open after)`);
    // The pass over a token caller's stream (SMD-4493 PR 2c-2). It is in no key list, and stands all the same, until
    // the registry revokes it: then its stream is ended, with its frame.
    const { createListenPass } = await import("./listen-pass.ts");
    const tokenPass = createListenPass({ streams: tokenStreams, rest: tokenRest, stopped: () => false, warn: () => {} });
    const underPass = await tokenListen(write);
    for (let waited = 0; tokenStreams.count < 1 && waited < 1_000; waited += 10) await Bun.sleep(10);
    const tokenStands = await tokenPass.run();
    const openWhileStanding = tokenStreams.count;
    revokedNow.add(subjectHash(ISSUER, "operator", "connector-w"));
    const tokenRevoked = await tokenPass.run();
    revokedNow.clear();
    const underPassText = await Promise.race([underPass.text(), Bun.sleep(1_000).then(() => "(still open)")]);
    assert(same(tokenStands, { asked: 1, answered: 1, ended: 0 }) && openWhileStanding === 1 && same(tokenRevoked, { asked: 1, answered: 1, ended: 1 }) && /"resultType":"complete".*\n\n$/.test(underPassText) && tokenStreams.count === 0,
      `a token caller under the pass: in no key list, it stands and its stream is kept; revoked in the registry, its stream is ended with its frame (${JSON.stringify(tokenStands)}, ${JSON.stringify(tokenRevoked)}, ${tokenStreams.count} open)`);
  }
  // A token caller's listen stream keeps the grant its token names, and that grant's end ends it (SMD-4493 PR 4c-1,
  // decision 5). Nothing asks which grants have ended in these rows: they end them and say which are listed, as the
  // pass does (PR 4c-2; its own rows are below them).
  {
    const { createListenStreams } = await import("./listen-streams.ts");
    const { useRequestLog } = await import("../server-portable/telemetry.ts");
    // The authorization server's own shape, claim and digest, which this server's image does not hold.
    const { GRANT_DIGEST: AS_GRANT_DIGEST, GRANT_CLAIM: AS_GRANT_CLAIM, grantDigest } = await import("../deploy/auth/layout.ts");
    const [G1, G2, G3] = [grantDigest("grant-one"), grantDigest("grant-two"), grantDigest("grant-three")];
    assert(GRANT_DIGEST.source === AS_GRANT_DIGEST.source && GRANT_DIGEST.flags === AS_GRANT_DIGEST.flags && GRANT_CLAIM === AS_GRANT_CLAIM && [G1, G2, G3].every((g) => GRANT_DIGEST.test(g)) && new Set([G1, G2, G3]).size === 3,
      `the claim's name and a digest's shape are the authorization server's own, written out here (${GRANT_CLAIM}, /${GRANT_DIGEST.source}/${GRANT_DIGEST.flags})`);
    // What names no grant: a claim of another shape, in each place a shape can fail, and of another type.
    const NOT_GRANTS: unknown[] = [G1.slice(1), `${G1}A`, `${G1.slice(0, 42)}B`, `${G1.slice(0, 42)}=`, `+${G1.slice(1)}`, `/${G1.slice(1)}`, `${G1.slice(0, 20)} ${G1.slice(21)}`, `${G1}\n`, ` ${G1}`, "", 7, null, true, [G1], { digest: G1 }];
    const named = NOT_GRANTS.map((claim) => grantOf({ [GRANT_CLAIM]: claim }));
    assert(grantOf({ [GRANT_CLAIM]: G1 }) === G1 && grantOf({ [GRANT_CLAIM]: G2, other: G1 }) === G2 && named.every((g) => g === undefined) && grantOf({}) === undefined && grantOf({ grant: G1, ob1_Grant: G1 }) === undefined && grantOf(null) === undefined && grantOf(Object.create({ [GRANT_CLAIM]: G1 }) as Record<string, unknown>) === undefined,
      `a token names its grant by a claim of a digest's shape and by nothing else: one a character short or long, ending in a character no digest ends in, padded, holding a +, a /, a space or a line's end, empty, of another type, under another name, or inherited and not the payload's own, names none (${JSON.stringify(named.map((g) => g === undefined))})`);

    // The trade gives the grant with a token it traded, and with no other answer.
    const tokenOf = (claims: Record<string, unknown>) => mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-w", ...claims });
    const [g1, g1Again, g2, ungrantedToken, misshapen] = [await tokenOf({ [GRANT_CLAIM]: G1 }), await tokenOf({ [GRANT_CLAIM]: G1, jti: "refreshed" }), await tokenOf({ [GRANT_CLAIM]: G2 }), await tokenOf({ jti: "no claim" }), await tokenOf({ [GRANT_CLAIM]: G1.slice(1) })];
    trades = 0;
    const first = await exchanger.exchange(g1);
    const [kept, both] = [await exchanger.exchange(g1), await Promise.all([exchanger.exchange(g2), exchanger.exchange(g2)])];
    const [noClaim, badClaim] = [await exchanger.exchange(ungrantedToken), await exchanger.exchange(misshapen)];
    // Three trades at once, of two grants and of none: each asker is given its own token's (review pass 2: the two
    // askers above are of one token, and one grant kept for every asker passed).
    const atOnceTokens = [await tokenOf({ [GRANT_CLAIM]: G1, jti: "at once, one" }), await tokenOf({ [GRANT_CLAIM]: G2, jti: "at once, two" }), await tokenOf({ jti: "at once, none" })];
    const crossed = (await Promise.all(atOnceTokens.map((token) => exchanger.exchange(token)))).map((x) => (x as { grant?: string }).grant ?? null);
    assert(first.status === "ok" && first.grant === G1 && same(kept, first) && trades === 7 && both.every((x) => x.status === "ok" && x.grant === G2) && same(both[0], both[1])
      && noClaim.status === "ok" && !("grant" in noClaim) && badClaim.status === "ok" && !("grant" in badClaim) && same(crossed, [G1, G2, null]),
      `a trade that succeeds gives the grant its token names: the same from the trade kept, and to two askers of one trade; a token that names none, or what is no digest, is traded as ever and gives none; and of three trades at once, of two grants and of none, each asker is given its own (${trades} trades; ${JSON.stringify([first, kept, ...both, noClaim, badClaim].map((x) => (x as { grant?: string }).grant?.slice(0, 6) ?? null))}; ${JSON.stringify(crossed.map((g) => g?.slice(0, 6) ?? null))})`);
    const refusals: unknown[] = [];
    for (const mode of ["invalid_grant", "invalid_scope", "down", "busy", "limited", "truncated"] as const) {
      asMode = mode;
      refusals.push(await exchanger.exchange(await tokenOf({ [GRANT_CLAIM]: G3, jti: mode })));
    }
    asMode = "ok";
    const lapsedToken = await exchanger.exchange(await tokenOf({ [GRANT_CLAIM]: G3, exp: Math.floor(clock / 1000) - 1 }));
    assert(refusals.every((x) => !("grant" in (x as object)) && (x as { status: string }).status !== "ok") && same(lapsedToken, { status: "invalid" }) && !JSON.stringify(refusals).includes(G3.slice(0, 16)),
      `a token that is not traded gives no grant, whatever it names: refused by the authorization server, that server away, busy, limiting or answering short, or lapsed before the trade (${JSON.stringify(refusals.map((x) => (x as { status: string }).status))})`);
    // A kept trade's claims under another signature are another token: traded anew, and given no grant where that
    // trade is refused (review pass 1: a trade kept by the token's first two parts failed older rows only where two
    // tokens of one payload were minted in one second).
    const forged = `${g1.split(".").slice(0, 2).join(".")}.${g2.split(".")[2]}`;
    const tradesBeforeForged = trades;
    asMode = "invalid_grant";
    const forgedAnswer = await exchanger.exchange(forged);
    asMode = "ok";
    const keptAfterForged = await exchanger.exchange(g1);
    assert(forged !== g1 && forged.split(".")[1] === g1.split(".")[1] && same(forgedAnswer, { status: "invalid" }) && trades === tradesBeforeForged + 1 && same(keptAfterForged, first),
      `a token with a kept trade's claims and another signature is traded anew, and refused there gives no grant; the kept trade still answers for its own token (${JSON.stringify(forgedAnswer)}; ${trades - tradesBeforeForged} trade)`);

    // Streams under two tokens of one grant, one of another grant of the same client, two that name none, and a key's.
    const lines: Record<string, unknown>[] = [];
    const logBefore = useRequestLog((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    const endsSaid = () => lines.filter((l) => l.event === "listen_end");
    const grantWarned: string[] = [];
    const grantStop = { cut: false, drainEnded: false };
    const grantStreams = createListenStreams(true, 8, 6);
    const grantApp = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: (line) => grantWarned.push(line), listen: grantStreams, stop: grantStop });
    type Fetching = { fetch: (r: Request) => Response | Promise<Response> };
    /** The request `askUnder` made last: its record says whether it was refused at its key. */
    let lastAsked: Request | undefined;
    /** A request at the public resource as a 2026-07-28 client sends it, under a token as a bearer or a key in its header. */
    const askUnder = async (app: Fetching, method: string, params: unknown, cred: { token: string } | { key: string }, change: (message: Record<string, unknown>) => Record<string, unknown> = (m) => m, opts: RpcOpts & { marked?: boolean } = {}) => {
      const made = requestFor(method, params, "token" in cred ? cred.token : cred.key, { modern: true, via: "token" in cred ? "bearer" : "header", ...opts });
      const message = JSON.stringify(change(await made.json() as Record<string, unknown>));
      // `marked`: under two byte-order marks, as bytes, which is what a client's body is. The runtime's reading of a
      // body drops one mark of bytes and none of a string's, so this route reads such a body under one; the SDK's
      // handler reads past that one, and a plain parse does not (review pass 2: sent as a string under one mark, the
      // row stood for a body no client sends, and the pages said one mark).
      const body = opts.marked ? new TextEncoder().encode(`${String.fromCharCode(0xfeff).repeat(2)}${message}`) : message;
      lastAsked = new Request(`${ORIGIN}/mcp`, { method: "POST", headers: made.headers, body, signal: opts.signal });
      return app.fetch(lastAsked);
    };
    /** A listen so sent, by an id of the row's choosing, its answer read a while at a time. */
    const listenUnder = async (app: Fetching, cred: { token: string } | { key: string }, id: unknown = "listen:0", opts: { marked?: boolean } = {}) => {
      const answered = await askUnder(app, "subscriptions/listen", listenParams, cred, (message) => ({ ...message, id }), opts);
      return Object.assign(reading(answered), { headers: answered.headers, said: JSON.stringify([...answered.headers]) });
    };
    /** An answer's headers but its length, in order of name: what a refusal's shape is beside its status and body. */
    const headersOf = (answered: { headers: Headers }) => [...answered.headers].filter(([name]) => name !== "content-length").sort(([a], [b]) => (a < b ? -1 : 1));
    /** Every run of sixteen characters of a grant's digest: what a row looks for in what the server says. */
    const runsOf = (grant: string) => Array.from({ length: grant.length - 15 }, (_, i) => grant.slice(i, i + 16));
    const NAME = "oauth:operator+connector-w";
    type Refused = { jsonrpc?: unknown; id?: unknown; error?: { code?: number; message?: string } };
    /** A refusal's body, or nothing of one where the text is no JSON: a stream held where a refusal was due fails its row, and the suite goes on. */
    const refusedIn = (text: string): Refused => { try { return JSON.parse(text) as Refused; } catch { return {}; } };
    // What is printed while the streams are opened, ended and refused is kept, to be read below for what it may not
    // say (review pass 1: kept around the ends alone, a grant printed at a refusal passed).
    const printed: string[] = [];
    const quietly = async <T>(run: () => T | Promise<T>): Promise<T> => {
      const was = [console.log, console.error, console.warn, console.info, console.debug];
      const [outWas, errWas] = [process.stdout.write, process.stderr.write];
      console.log = console.error = console.warn = console.info = console.debug = (...a: unknown[]) => void printed.push(a.join(" "));
      // …and what is written to the process's own two streams, past the console (review pass 3).
      const kept = ((chunk: unknown) => { printed.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array)); return true; }) as typeof process.stdout.write;
      process.stdout.write = process.stderr.write = kept;
      try {
        return await run();
      } finally {
        [console.log, console.error, console.warn, console.info, console.debug] = was;
        [process.stdout.write, process.stderr.write] = [outWas, errWas];
      }
    };
    const [s1, s1Again, s2, sNone, sBad, sKey] = await quietly(async () => [await listenUnder(grantApp, { token: g1 }), await listenUnder(grantApp, { token: g1Again }, 7), await listenUnder(grantApp, { token: g2 }), await listenUnder(grantApp, { token: ungrantedToken }), await listenUnder(grantApp, { token: misshapen }), await listenUnder(grantApp, { key: "write-raw" })]);
    const opened = [s1, s1Again, s2, sNone, sBad, sKey];
    for (const s of opened) await s.read(50);
    // The callers to ask the REST core of, whole: each a name and a digest, and nothing of a grant (review pass 1).
    const heldSaid = JSON.stringify(grantStreams.held());
    assert(grantStreams.count === 6 && same(grantStreams.grants().sort(), [G1, G2].sort()) && grantStreams.granted() === 3 && grantStreams.ungranted() === 2 && grantStreams.held().every((c) => same(Object.keys(c), ["name", "digest"]))
      && same(grantStreams.held().map((c) => c.name).sort(), ["laptop", NAME]) && grantStreams.held().find((c) => c.name === NAME)?.digest === subjectHash(ISSUER, "operator", "connector-w"),
      `the grants held streams name, once each: two tokens of one grant name it once, and another grant of the same client, under the same name and digest, is another; the streams that name a grant are counted each, the two of one grant as two (SMD-5037); the two streams whose tokens named none are counted apart, a key's is in neither; and the callers the REST core is asked of are each a name and a registry digest, with nothing of a grant (${grantStreams.count} open, ${grantStreams.grants().length} grant(s) named by ${grantStreams.granted()} stream(s), ${grantStreams.ungranted()} with none; ${JSON.stringify(grantStreams.held().map((c) => c.name))})`);
    const endsBefore = endsSaid().length;
    const none = [grantStreams.endGrants([]), grantStreams.endGrants([G3]), grantStreams.endGrants([G1.slice(1), `${G1} `, G1.toLowerCase(), NAME, subjectHash(ISSUER, "operator", "connector-w"), "undefined", ""])];
    assert(same(none, [0, 0, 0]) && grantStreams.count === 6 && endsSaid().length === endsBefore && !(await s1.read(50)).ended && !(await sNone.read(50)).ended,
      `no grant, a grant no stream names, and what is no held grant (a digest cut short, padded or in lower case, the caller's name, its registry digest, the word undefined, nothing) end nothing (${none}; ${grantStreams.count} open)`);
    // What holds in the turn the streams are ended, before anything of their own ends is read (review pass 1: read
    // after a wait, a stream ended for its grant and still kept by the server passed).
    const atOnce = await quietly(() => {
      const ended = grantStreams.endGrants([G3, G1]);
      return { ended, places: grantStreams.count, grants: grantStreams.grants(), unsaid: grantStreams.unsaid(), again: grantStreams.endGrants([G1]) };
    });
    const [e1, e1Again] = [await s1.read(500), await s1Again.read(500)];
    const others = [await s2.read(60), await sNone.read(20), await sBad.read(20), await sKey.read(20)];
    const saidOf = endsSaid().slice(endsBefore);
    assert(atOnce.ended === 2 && atOnce.places === 4 && e1.ended && e1Again.ended && closings(e1.text) === 1 && closings(e1Again.text) === 1 && lastFrame(e1.text).includes('"id":"listen:0"') && lastFrame(e1Again.text).includes('"id":7')
      && e1.text === lastFrame(e1.text) && e1Again.text === lastFrame(e1Again.text) && same(atOnce.grants, [G2]) && atOnce.unsaid === 4 && atOnce.again === 0,
      `a grant named second of two has its streams ended, the two tokens' both: each is sent one closing frame, with its own request's id, and nothing else, and ended, its place given back as it is ended; in that same turn the grant is named no longer, its ends are said, and ending it again ends nothing (${atOnce.ended} ended, ${atOnce.places} open at once, ${closings(e1.text)} and ${closings(e1Again.text)} closing frame(s); ${JSON.stringify([atOnce.grants.length, atOnce.unsaid, atOnce.again])})`);
    assert(saidOf.length === 2 && saidOf.every((l) => l.end === "grant_ended" && l.agent === NAME && typeof l.held_ms === "number" && Object.keys(l).every((k) => ["ts", "door", "event", "agent", "end", "held_ms", "trace"].includes(k))),
      `…each end recorded \`grant_ended\`, under the caller's name, with a time held and nothing more (${JSON.stringify(saidOf.map((l) => [l.end, l.agent]))})`);
    assert(others.every((o) => !o.ended && o.text === "") && same(grantStreams.grants(), [G2]) && grantStreams.granted() === 1 && grantStreams.ungranted() === 2 && grantStreams.unsaid() === 4,
      `…and the other grant's stream, under the same name and the same registry digest, stays open with nothing sent on it, as the streams that name no grant do and the key's does, one stream now counted as naming a grant (${JSON.stringify(others.map((o) => o.ended))}; ${grantStreams.grants().length} grant(s) still named, by ${grantStreams.granted()} stream(s))`);
    await s1.close();
    await s1Again.close();
    await Bun.sleep(40);
    assert(endsSaid().length === endsBefore + 2 && grantStreams.count === 4 && grantStreams.endGrants([G1]) === 0,
      `…once: what follows of each stream's end records nothing more and gives no place back twice, and the grant ended again ends nothing (${endsSaid().length - endsBefore} end(s), ${grantStreams.count} open)`);
    // A stream belongs to the grant it was opened under: what its caller's name holds next is another stream's.
    const s1New = await listenUnder(grantApp, { token: g1 });
    await s1New.read(50);
    const afterwards = [grantStreams.count, grantStreams.endGrants([G2]), grantStreams.count];
    const [e2, s1NewStill] = [await s2.read(500), await s1New.read(50)];
    assert(same(afterwards, [5, 1, 4]) && e2.ended && closings(e2.text) === 1 && !s1NewStill.ended && same(grantStreams.grants(), [G1]),
      `a listen under the ended grant is held like any while nothing says the grant is listed, and the other grant's end ends that grant's stream alone (${afterwards}; ${JSON.stringify(grantStreams.grants().map((g) => g === G1))})`);
    // All this app said, read for the two grants: its lines, keyed /health, its warnings, what was printed, its
    // answers' headers and bodies, a call's too.
    const answerWas = answer;
    answer = () => ({ version: "1.0.0" });
    const healthSaid = await (await grantApp.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "write-raw" } }))).text();
    answer = answerWas;
    const called = await askUnder(grantApp, "tools/list", {}, { token: g1 });
    const calledSaid = `${JSON.stringify([...called.headers])}\n${await called.text()}`;
    const everySaid = [JSON.stringify(lines), healthSaid, grantWarned.join("\n"), printed.join("\n"), calledSaid, ...opened.map((s) => s.said), s1New.said, e1.text, e1Again.text, e2.text, heldSaid, JSON.stringify(grantStreams.held())].join("\n");
    assert(![G1, G2].some((g) => runsOf(g).some((run) => everySaid.includes(run))) && healthSaid.includes('"callers"') && healthSaid.includes(NAME) && calledSaid.includes('"tools"') && lines.some((l) => l.rpc === "subscriptions/listen" && l.agent === NAME) && heldSaid.includes(NAME),
      "no run of sixteen characters of either grant is in a line, on keyed /health, in a warning, in what is printed as a stream is opened or ended, among the callers the REST core is asked of, or in an answer's headers or body, a call's too");
    // Once the stop's drain has ended, the streams are the stop's: no grant's end ends one alone. They are still
    // held, and their grants still named, until the stop closes them.
    grantStop.drainEnded = true;
    const atStop = [grantStreams.endGrants([G1]), grantStreams.count, grantStreams.grants().length, grantStreams.ungranted()];
    grantStop.drainEnded = false;
    assert(same(atStop, [0, 4, 1, 2]) && !(await s1New.read(30)).ended, `once the stop's drain has ended a grant's end ends nothing: the streams are the stop's, still held, their grant still named and the two with none still counted (${atStop})`);
    for (const s of [s1New, sNone, sBad, sKey]) await s.close();
    await until(() => grantStreams.count === 0);
    assert(grantStreams.count === 0 && same(grantStreams.grants(), []) && grantStreams.granted() === 0 && grantStreams.ungranted() === 0 && grantStreams.unsaid() === 0, `with every stream closed no grant is named, no stream is counted as naming one and none as naming none (${grantStreams.count} open, ${grantStreams.grants().length} grant(s) named by ${grantStreams.granted()} stream(s), ${grantStreams.ungranted()} with none)`);
    // By the grant alone (review pass 1: every stream above is one name's, with a registry digest, and an end by one
    // name alone, or one that passed over a caller with no digest, passed). Two names under one grant, a third stream
    // under another, on a REST core whose whoami gives no digest, so that none of them is a caller to ask of.
    const undigested = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => {
      const answered = await tokenRest.call(...args);
      if ((args[0] as string) !== "whoami" || !answered.body || typeof answered.body !== "object") return answered;
      const { digest: _digest, ...body } = answered.body as Record<string, unknown>;
      return { ...answered, body };
    } } as typeof tokenRest;
    const aloneStreams = createListenStreams(true, 4, 4);
    const aloneApp = createMcpApp({ rest: undigested, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: () => {}, listen: aloneStreams, stop: { cut: false, drainEnded: false } });
    const [x1, x2] = [await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-x", [GRANT_CLAIM]: G1 }), await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, client_id: "connector-x", [GRANT_CLAIM]: G2 })];
    const [a1, aX1, aX2] = [await listenUnder(aloneApp, { token: g1 }), await listenUnder(aloneApp, { token: x1 }), await listenUnder(aloneApp, { token: x2 })];
    for (const a of [a1, aX1, aX2]) await a.read(50);
    const aloneAt = [aloneStreams.count, aloneStreams.held().length, aloneStreams.unasked(), aloneStreams.grants().length, aloneStreams.granted()];
    const aloneEndsBefore = endsSaid().length;
    const aloneEnded = aloneStreams.endGrants([G1]);
    const [a1End, aX1End, aX2Still] = [await a1.read(500), await aX1.read(500), await aX2.read(50)];
    const aloneAgents = endsSaid().slice(aloneEndsBefore).map((l) => `${l.end} ${l.agent}`).sort();
    assert(same(aloneAt, [3, 0, 3, 2, 3]) && aloneEnded === 2 && a1End.ended && aX1End.ended && closings(a1End.text) === 1 && closings(aX1End.text) === 1 && !aX2Still.ended && same(aloneAgents, [`grant_ended ${NAME}`, "grant_ended oauth:operator+connector-x"]) && same(aloneStreams.grants(), [G2]),
      `a grant's end is by the grant alone: its streams under two names are both ended, on a REST core that gave no digest for either, and the other grant's stream under one of those names is kept; each of the three is counted as naming a grant, with no digest (SMD-5037) (${aloneAt}; ${aloneEnded} ended; ${JSON.stringify(aloneAgents)})`);
    await aX2.close();
    await until(() => aloneStreams.count === 0);

    // A listen under a token whose grant this server knows as listed is refused, before a place is taken.
    const asked: unknown[] = [];
    const refusingStreams = createListenStreams(true, 4, 2);
    refusingStreams.listed = (grant) => { asked.push(grant); return grant === G1; };
    const refusing = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: (line) => grantWarned.push(line), listen: refusingStreams, stop: { cut: false, drainEnded: false } });
    const linesBefore = lines.length;
    const printedBefore = printed.length;
    const refusedListen = await quietly(() => listenUnder(refusing, { token: g1 }, "listen:9"));
    // The refusal's record: an accepted caller's request, refused, and not one refused at its key, which would put
    // it under the budget of callers no key names (review passes 1 and 3: a mutant that marked it so passed twice).
    const refusedAtKey = lastAsked ? traceOf(lastAsked)?.refusedAtKey : undefined;
    const refusedText = (await refusedListen.read(500)).text;
    const refusedBody = refusedIn(refusedText);
    const refusedLine = lines.slice(linesBefore).find((l) => l.rpc === "subscriptions/listen") ?? {};
    assert(refusedListen.status === 200 && /^application\/json\b/.test(refusedListen.type) && same(refusedBody, { jsonrpc: "2.0", id: "listen:9", error: { code: -32001, message: LISTEN_GRANT_ENDED_MESSAGE } })
      && refusedLine.outcome === "refused" && refusedLine.code === "LISTEN_GRANT_ENDED" && refusedLine.status === 200 && refusedLine.agent === NAME && refusedListen.headers.get("access-control-allow-origin") !== null
      && /the sign-in this token was issued under has ended/.test(LISTEN_GRANT_ENDED_MESSAGE) && /Sign in again\.$/.test(LISTEN_GRANT_ENDED_MESSAGE) && refusedAtKey === false
      && refusingStreams.count === 0 && same(refusingStreams.grants(), []) && !runsOf(G1).some((run) => `${refusedText}${refusedListen.said}${JSON.stringify(refusedLine)}`.includes(run)),
      `a listen under a token whose grant is listed: refused, a 200 carrying -32001, the request's id and words that say to sign in again, its line \`refused\` LISTEN_GRANT_ENDED under the caller's name; no stream is held, and nothing of it names the grant (${refusedListen.status} ${refusedText.slice(0, 160)}; ${JSON.stringify([refusedLine.outcome, refusedLine.code, refusedLine.status])}; open ${refusingStreams.count})`);
    // …before a place: refused asks hold none of the name's two, and at the name's bound the grant is still what refuses it.
    const heldOther = await listenUnder(refusing, { token: g2 });
    await heldOther.read(50);
    const refusedMore: unknown[] = [];
    for (let n = 0; n < 3; n++) refusedMore.push(refusedIn((await (await quietly(() => listenUnder(refusing, { token: g1Again }))).read(500)).text).error?.code);
    const heldSecond = await listenUnder(refusing, { token: g2 }, "listen:1");
    await heldSecond.read(50);
    const atBound = refusingStreams.count;
    const pastBoundListen = await listenUnder(refusing, { token: g2 }, "listen:2");
    const pastBound = refusedIn((await pastBoundListen.read(500)).text);
    const listedAtBound = refusedIn((await (await quietly(() => listenUnder(refusing, { token: g1 }, "listen:3"))).read(500)).text);
    const codesSaid = lines.slice(linesBefore).filter((l) => l.outcome === "refused").map((l) => l.code);
    assert(same(refusedMore, [-32001, -32001, -32001]) && atBound === 2 && pastBound.error?.code === -32603 && listedAtBound.error?.code === -32001
      && same(codesSaid, ["LISTEN_GRANT_ENDED", "LISTEN_GRANT_ENDED", "LISTEN_GRANT_ENDED", "LISTEN_GRANT_ENDED", "LISTEN_CALLER_FULL", "LISTEN_GRANT_ENDED"])
      && same(headersOf(refusedListen), headersOf(pastBoundListen)) && headersOf(refusedListen).length > 0,
      `…before a place is taken: three more refused asks, under another token of the grant, leave the name both its places for a grant that is not listed; at the name's bound that grant is refused for the bound, and the listed one still for its grant, under the headers the bound's refusal has and no other (${refusedMore}; ${atBound} open; ${JSON.stringify(codesSaid)}; ${JSON.stringify(headersOf(refusedListen).map(([name]) => name))})`);
    // A body under two byte-order marks, which the SDK's handler reads: its refusal carries its id, for its grant and
    // at each bound alike, and a notification so sent is still owed no answer (review pass 1: read plainly, the id was
    // null and the notification answered with a body, at a bound too, as before this piece; pass 2: a notification at
    // a bound, and the server's bound, were held by no row).
    /** A marked listen's refusal and a marked notification's answer, under one credential: `[id, code, the notification's status, its body]`. */
    const markedUnder = async (cred: { token: string } | { key: string }, id: string) => {
      const refusedSo = refusedIn((await (await quietly(() => listenUnder(refusing, cred, id, { marked: true }))).read(500)).text);
      const notedSo = await quietly(() => askUnder(refusing, "subscriptions/listen", listenParams, cred, undefined, { notification: true, marked: true }));
      return [refusedSo.id, refusedSo.error?.code, notedSo.status, await notedSo.text()];
    };
    const markedLinesFrom = lines.length;
    const markedListed = await markedUnder({ token: g1 }, "listen:marked");
    const markedAtBound = await markedUnder({ token: g2 }, "listen:marked-too");
    // …and at the server's bound, the key's two streams filling it.
    const fillers = [await listenUnder(refusing, { key: "write-raw" }), await listenUnder(refusing, { key: "write-raw" }, "listen:1")];
    for (const f of fillers) await f.read(50);
    const markedAtServerBound = await markedUnder({ token: g2 }, "listen:marked-full");
    const markedCodes = lines.slice(markedLinesFrom).filter((l) => l.outcome === "refused").map((l) => `${l.code} ${l.status}`);
    const fullAt = refusingStreams.count;
    for (const f of fillers) await f.close();
    await until(() => refusingStreams.count === 2);
    assert(same(markedListed, ["listen:marked", -32001, 202, ""]) && same(markedAtBound, ["listen:marked-too", -32603, 202, ""]) && same(markedAtServerBound, ["listen:marked-full", -32603, 202, ""]) && fullAt === 4 && refusingStreams.count === 2
      && same(markedCodes, ["LISTEN_GRANT_ENDED 200", "LISTEN_GRANT_ENDED 202", "LISTEN_CALLER_FULL 200", "LISTEN_CALLER_FULL 202", "LISTEN_SERVER_FULL 200", "LISTEN_SERVER_FULL 202"]),
      `a listen whose body begins with two byte-order marks, as a client sends them, is refused under its own id, for its grant, at its name's bound and at the server's, and a notification so sent is answered 202 with no body at each (${JSON.stringify([markedListed, markedAtBound, markedAtServerBound])}; ${JSON.stringify(markedCodes)})`);
    // A notification by that name is owed no answer; the token's calls are served; and what names no listed grant is admitted.
    const noted = await quietly(() => askUnder(refusing, "subscriptions/listen", listenParams, { token: g1 }, undefined, { notification: true }));
    const notedText = await noted.text();
    const notedLine = lines.at(-1) ?? {};
    const servedCall = await askUnder(refusing, "tools/list", {}, { token: g1 });
    const servedTools = ((firstMessage(await servedCall.text())?.result as { tools?: unknown[] } | undefined)?.tools ?? []).length;
    // A request whose header names the listen and whose body another method: under a listed grant it is refused for
    // its grant, as the bounds refuse such a request, where the handler would refuse it 400 (told to the maintainer;
    // review pass 3: held by no row).
    const disagreeing = await quietly(() => askUnder(refusing, "subscriptions/listen", listenParams, { token: g1 }, (message) => ({ ...message, method: "tools/list", id: "listen:disagreeing" })));
    const disagreeingBody = refusedIn(await disagreeing.text());
    const disagreeingLine = lines.at(-1) ?? {};
    // The token's call as a 2025-era client sends it, with no envelope, is served too (review pass 1: every call above
    // is 2026-07-28's).
    const olderMade = requestFor("tools/list", {}, g1, { via: "bearer" });
    const olderCall = await refusing.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: olderMade.headers, body: await olderMade.text() }));
    const olderTools = ((firstMessage(await olderCall.text())?.result as { tools?: unknown[] } | undefined)?.tools ?? []).length;
    const printedAtRefusals = printed.slice(printedBefore).join("\n");
    // A refusal is the end of its request: its client going afterwards writes nothing more.
    const gone = new AbortController();
    await (await askUnder(refusing, "subscriptions/listen", listenParams, { token: g1 }, undefined, { signal: gone.signal })).text();
    const [linesAtGone, warnedAtGone, printedAtGone] = [lines.length, grantWarned.length, printed.length];
    await quietly(async () => {
      gone.abort();
      await Bun.sleep(30);
    });
    assert(lines.length === linesAtGone && grantWarned.length === warnedAtGone && printed.length === printedAtGone,
      `a client that goes after its listen was refused for its grant has abandoned nothing: no line, no warning (${lines.length - linesAtGone} line(s); ${JSON.stringify([...grantWarned.slice(warnedAtGone), ...printed.slice(printedAtGone)])})`);
    await heldOther.close();
    await heldSecond.close();
    await until(() => refusingStreams.count === 0);
    const admitted = [await listenUnder(refusing, { token: ungrantedToken }), await listenUnder(refusing, { key: "write-raw" })];
    for (const s of admitted) await s.read(50);
    const admittedOpen = refusingStreams.count;
    assert(noted.status === 202 && notedText === "" && notedLine.outcome === "refused" && notedLine.code === "LISTEN_GRANT_ENDED" && notedLine.status === 202 && servedCall.status === 200 && servedTools > 0 && olderCall.status === 200 && olderTools === servedTools
      && admittedOpen === 2 && asked.length > 0 && asked.every((g) => g === G1 || g === G2) && ![G1, G2].some((g) => runsOf(g).some((run) => printedAtRefusals.includes(run)))
      && disagreeing.status === 200 && same([disagreeingBody.id, disagreeingBody.error?.code], ["listen:disagreeing", -32001]) && disagreeingLine.outcome === "refused" && disagreeingLine.code === "LISTEN_GRANT_ENDED",
      `a notification by that name under the listed grant is refused bare, a 202; the same token's call is served, as a 2025-era client sends it too; a token that names no grant and a key are admitted, nothing asking whether a grant they do not name is listed; nothing printed at a refusal, by the console or to the process's streams, names a grant; and a request whose header names the listen and whose body another method is refused for its grant (${disagreeing.status} ${disagreeingBody.error?.code} ${disagreeingLine.code}; ${noted.status}; ${servedCall.status}, ${servedTools} tools, ${olderCall.status}, ${olderTools}; ${admittedOpen} open; asked of ${new Set(asked).size} grant(s))`);
    for (const s of admitted) await s.close();
    await until(() => refusingStreams.count === 0);
    // A grant learned as listed while the handler was answering a listen under it, after the first asking and before
    // the stream is held: the listen is refused there, as the first asking refuses (review pass 1: both readers held a
    // stream under a listed grant that way; pass 2: ended as it was held, the stream sent its client a closing frame
    // with no acknowledgement, and its row read after a wait). Here the first asking of the grant is answered no and
    // every later one yes. The SDK's own side of the stream it had made is counted, as the rows of an ended stream
    // count theirs: left open, it would keep a place of the handler's own bound.
    let askedOfG1 = 0;
    const racingStreams = createListenStreams(true, 4, 2);
    racingStreams.listed = (grant) => grant === G1 && ++askedOfG1 > 1;
    const racingWarned: string[] = [];
    const racing = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: (line) => racingWarned.push(line), listen: racingStreams, stop: { cut: false, drainEnded: false } });
    const sdkSides: { cancelled: boolean }[] = [];
    const PlainStream = globalThis.ReadableStream;
    globalThis.ReadableStream = new Proxy(PlainStream, {
      construct(target, args) {
        const source = args[0] as { start?: unknown; cancel?: (reason?: unknown) => unknown } | undefined;
        if (source?.start && source.cancel && (new Error().stack ?? "").includes("@modelcontextprotocol/server")) {
          const side = { cancelled: false };
          sdkSides.push(side);
          const cancel = source.cancel;
          args[0] = { ...source, cancel(reason?: unknown) { side.cancelled = true; return cancel.call(source, reason); } };
        }
        return Reflect.construct(target, args, target);
      },
    }) as typeof ReadableStream;
    const [racedLinesFrom, racedPrintedFrom, racedEndsFrom] = [lines.length, printed.length, endsSaid().length];
    let racedAt: number[] = [];
    const raced = await quietly(async () => {
      const answered = await listenUnder(racing, { token: g1 }, "listen:raced");
      // As the answer is had, before anything of it is read and with no wait of this row's own.
      racedAt = [racingStreams.count, racingStreams.grants().length, racingStreams.unsaid(), askedOfG1, endsSaid().length - racedEndsFrom];
      return answered;
    }).finally(() => { globalThis.ReadableStream = PlainStream; });
    const racedRead = await raced.read(500);
    const racedBody = refusedIn(racedRead.text);
    const racedLines = lines.slice(racedLinesFrom).filter((l) => l.rpc === "subscriptions/listen" || l.event === "listen_end");
    const racedLine = racedLines[0] ?? {};
    await until(() => sdkSides.some((side) => side.cancelled));
    const racedSaid = [racedRead.text, raced.said, JSON.stringify(racedLines), racingWarned.join("\n"), printed.slice(racedPrintedFrom).join("\n")].join("\n");
    const racedNext = refusedIn((await (await listenUnder(racing, { token: g1 }, "listen:raced-next")).read(500)).text);
    const racedOther = await listenUnder(racing, { token: g2 });
    await racedOther.read(50);
    assert(raced.status === 200 && /^application\/json\b/.test(raced.type) && racedRead.ended && same(racedBody, { jsonrpc: "2.0", id: "listen:raced", error: { code: -32001, message: LISTEN_GRANT_ENDED_MESSAGE } }) && same(headersOf(raced), headersOf(refusedListen))
      && same(racedAt, [0, 0, 0, 2, 0]) && racedLine.outcome === "refused" && racedLine.code === "LISTEN_GRANT_ENDED" && racedLine.status === 200 && racedLine.agent === NAME && racedLines.length === 1
      && same(sdkSides, [{ cancelled: true }]) && ![G1, G2].some((g) => runsOf(g).some((run) => racedSaid.includes(run)))
      && racedNext.error?.code === -32001 && racingStreams.count === 1 && same(racingStreams.grants(), [G2]),
      `a grant learned as listed while the handler was answering a listen under it: the listen is refused as any under a listed grant is, in the same words and under the same headers, its line \`refused\` LISTEN_GRANT_ENDED and its only line; as its answer is had no stream is held, no place is kept and no end is said, and the handler's own side of the stream it had made is cancelled; nothing of it names the grant; the next ask is refused, and another grant's listen is held (${raced.status} ${raced.type}: ${racedRead.text.slice(0, 80)}; ${racedAt}; ${JSON.stringify([racedLine.outcome, racedLine.code, racedLine.status])}; ${JSON.stringify(sdkSides)}; ${racedNext.error?.code}; ${racingStreams.count} open)`);
    await racedOther.close();
    await until(() => racingStreams.count === 0);
    // The second asking is of a stream alone, and is made after the stop's drain has ended too (review pass 3: asked
    // of an answer that is no stream, or gated by the stop, each passed). On an app where a grant is listed from its
    // second asking on: a request the handler refuses in its own words, its header naming the listen and its body
    // another method, is asked of once, and answered as the handler answers it; and a listen whose first asking
    // ends the stop's drain is refused at its second all the same, where endGrants would end nothing.
    const onceStop = { cut: false, drainEnded: false };
    let [askedOnce, drainAtFirst] = [0, false];
    const onceStreams = createListenStreams(true, 4, 2);
    onceStreams.listed = (grant) => {
      if (drainAtFirst && askedOnce === 0) onceStop.drainEnded = true;
      return grant === G1 && ++askedOnce > 1;
    };
    const onceApp = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: () => {}, listen: onceStreams, stop: onceStop });
    const handlers = await askUnder(onceApp, "subscriptions/listen", listenParams, { token: g1 }, (message) => ({ ...message, method: "tools/list" }));
    const handlersBody = refusedIn(await handlers.text());
    const handlersAt = [handlers.status, askedOnce, onceStreams.count];
    [askedOnce, drainAtFirst] = [0, true];
    const atDrain = await listenUnder(onceApp, { token: g1 }, "listen:at-the-drain");
    const atDrainBody = refusedIn((await atDrain.read(500)).text);
    const atDrainAt = [onceStop.drainEnded, askedOnce, onceStreams.count, onceStreams.endGrants([G1])];
    onceStop.drainEnded = false;
    await atDrain.close();
    await until(() => onceStreams.count === 0);
    assert(same(handlersAt, [400, 1, 0]) && handlersBody.error?.code !== -32001 && typeof handlersBody.error?.code === "number"
      && same([atDrainBody.id, atDrainBody.error?.code], ["listen:at-the-drain", -32001]) && same(atDrainAt, [true, 2, 0, 0]),
      `the second asking is of a stream alone: a request the handler refuses in its own words is asked of once and answered as the handler answers it, its place given back; and a listen is refused at its second asking after the stop's drain has ended too (${handlersAt}, ${handlersBody.error?.code}; ${JSON.stringify([atDrainBody.id, atDrainBody.error?.code])}, ${atDrainAt})`);
    // As it comes no grant is listed; and a server that holds no stream refuses none for its grant.
    const plain = createListenStreams(true, 2, 2);
    const unheld = createListenStreams(false);
    unheld.listed = () => true;
    const unheldApp = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: () => {}, listen: unheld });
    const unheldListen = await listenUnder(unheldApp, { token: g1 });
    const unheldRead = await unheldListen.read(500);
    assert(!plain.listed(G1) && same([plain.grants(), plain.endGrants([G1]), plain.ungranted()], [[], 0, 0]) && unheldListen.status === 200 && /^text\/event-stream\b/.test(unheldListen.type) && unheldRead.ended && !unheldRead.text.includes("-32001") && unheld.count === 0,
      `as it comes no grant is listed, none is named and none is ended; and a server that holds no stream answers a listen as it always has, whatever is listed (${unheldListen.status} ${unheldListen.type}: ${unheldRead.text.slice(0, 120).replace(/\n/g, " ")})`);
    // ── The pass's second question (SMD-4493 PR 4c-2, decision 5): asked of the authorization server's own route, the
    // real listener of deploy/auth/admin.ts served here on loopback over a list of the rows' own. ──
    {
      const http = await import("node:http");
      const { adminListener, MAX_DIGESTS, ADMIN_PORT, ENDED_PATH } = await import("../deploy/auth/admin.ts");
      const { WindowLimit } = await import("../deploy/auth/limits.ts");
      const { ACCESS_TTL_S } = await import("../deploy/auth/layout.ts");
      const { createListenPass, LISTED_GRANT_REMEMBERED_MS, LISTED_GRANTS_REMEMBERED, LISTEN_ORDERS_REMEMBERED } = await import("./listen-pass.ts");
      const { LISTEN_STREAMS_MAX } = await import("./listen-streams.ts");
      assert(ENDED_GRANTS_MAX === MAX_DIGESTS && LISTEN_STREAMS_MAX <= ENDED_GRANTS_MAX && ENDED_GRANTS_URL === `http://auth.ob1.internal.:${ADMIN_PORT}${ENDED_PATH}`
        && LISTED_GRANT_REMEMBERED_MS === (ACCESS_TTL_S + 60) * 1000 && LISTED_GRANTS_REMEMBERED === LISTEN_ORDERS_REMEMBERED,
        `what passes between the two sides is the authorization server's own, written out here: the route's place, its bound on a question, which holds every grant a full server's streams can name, and a token's lifetime, a minute past which a listed grant is forgotten (${ENDED_GRANTS_URL}, ${ENDED_GRANTS_MAX}, ${LISTED_GRANT_REMEMBERED_MS} ms)`);

      /** What the authorization server lists, each question its list's read was asked, and its own log. */
      const onList = new Set<string>();
      const routeSaw: string[][] = [];
      const routeLogged: string[] = [];
      let listAway = false;
      /** What a read of the list does first while it is away: a row has it take time, by the row's clock. */
      let whenAway: () => void = () => {};
      const routeListener = adminListener({
        admitted: { gui: { gui: "gui-secret" }, exchange: { mcp: "mcp-secret" } },
        failures: new WindowLimit(20, 900_000),
        store: {
          grants: () => ({ grants: [], more: false }),
          dropGrant: () => null,
          listed: (digests) => {
            routeSaw.push(digests);
            if (listAway) {
              whenAway();
              throw new Error("the list of ended grants is away");
            }
            return digests.filter((d) => onList.has(d));
          },
        },
        revoked: () => {},
        log: (line) => void routeLogged.push(line),
      });
      const routeServer = http.createServer((req, res) => void Promise.resolve(routeListener(req, res)).catch(() => { res.writeHead(500); res.end(); }));
      await new Promise<void>((done) => routeServer.listen(0, "127.0.0.1", done));
      const routeUrl = `http://127.0.0.1:${(routeServer.address() as { port: number }).port}${ENDED_PATH}`;
      /** An answer the route never gives, in the real one's place, where a row sets one. */
      let oddly: ((req: Request) => Response | Promise<Response>) | null = null;
      const routeFetch = async (req: Request) => (oddly ? oddly(req) : fetch(req));
      const asker = createGrantsAsker({ clientId: "mcp", secret: "mcp-secret" }, { url: routeUrl, fetch: routeFetch });
      const within = () => ({ signal: AbortSignal.timeout(2_000) });
      // The pass's rows read what is written to stderr while they run: put back as the block ends, however it ends.
      let restoreConsole = () => {};
      try {
        // The asker and the route.
        onList.add(G1);
        const told = await asker([G1, G2], within());
        const none = await asker([], within());
        const most = await asker(Array.from({ length: ENDED_GRANTS_MAX }, (_, i) => grantDigest(`grant ${i}`)), within());
        const tooMany = await asker(Array.from({ length: ENDED_GRANTS_MAX + 1 }, (_, i) => grantDigest(`grant ${i}`)), within());
        const noDigest = await asker([G1, G1.slice(1)], within());
        const wrongSecret = await createGrantsAsker({ clientId: "mcp", secret: "another secret" }, { url: routeUrl })([G1], within());
        const guisOwn = await createGrantsAsker({ clientId: "gui", secret: "gui-secret" }, { url: routeUrl })([G1], within());
        onList.clear();
        assert(told.status === 200 && same(listedOf([G1, G2], told.body), [true, false]) && same(routeSaw[0], [G1, G2]) && none.status === 200 && same(listedOf([], none.body), [])
          && most.status === 200 && listedOf(Array.from({ length: ENDED_GRANTS_MAX }, (_, i) => grantDigest(`grant ${i}`)), most.body)?.length === ENDED_GRANTS_MAX
          && tooMany.status === 400 && noDigest.status === 400 && wrongSecret.status === 401 && guisOwn.status === 401,
          `the authorization server's own route answers this server's question: each grant asked, in order, listed or not, a question of none with none, and one of ${ENDED_GRANTS_MAX}; one grant more, or what is no digest, is refused whole, 400, and another secret or the GUI's own credentials 401 (${[told.status, none.status, most.status, tooMany.status, noDigest.status, wrongSecret.status, guisOwn.status]})`);
        const answers: unknown[] = [{ grants: [{ digest: G1, listed: true }] }, { grants: [{ digest: G1, listed: true }, { digest: G2, listed: false }, { digest: G3, listed: false }] }, { grants: [{ digest: G2, listed: false }, { digest: G1, listed: true }] },
          { grants: [{ digest: G1, listed: true }, { digest: G3, listed: false }] }, { grants: [{ digest: G1, listed: "true" }, { digest: G2, listed: false }] }, { grants: [{ digest: G1, listed: 1 }, { digest: G2, listed: 0 }] },
          { grants: [{ digest: G1 }, { digest: G2, listed: false }] }, { grants: [null, { digest: G2, listed: false }] }, { grants: null }, { grants: { [G1]: true, [G2]: false } }, {}, null, "listed", [true, false], { grants: [{ digest: G1.replace(/[a-zA-Z]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())), listed: true }, { digest: G2, listed: false }] }];
        const whole = answers.map((body) => listedOf([G1, G2], body));
        const causes = [noGrantsAnswerOf(401, undefined, 10_000), noGrantsAnswerOf(429, undefined, 10_000), noGrantsAnswerOf(400, undefined, 10_000), noGrantsAnswerOf(413, undefined, 10_000), noGrantsAnswerOf(503, undefined, 10_000), noGrantsAnswerOf(500, undefined, 10_000),
          noGrantsAnswerOf(200, undefined, 10_000), noGrantsAnswerOf(null, Object.assign(new Error("x"), { name: "TimeoutError" }), 10_000), noGrantsAnswerOf(null, new TypeError("refused"), 10_000)];
        assert(whole.every((w) => w === null) && same(listedOf([G1, G2], { grants: [{ digest: G1, listed: true, way: "sign-out" }, { digest: G2, listed: false }], more: 1 }), [true, false])
          && /^401: this server's credentials refused there, OB1_AUTH_SECRET_MCP/.test(causes[0]) && /^429: this server's address turned away/.test(causes[1]) && /^400: the question refused for its shape/.test(causes[2]) && /^413: the question refused/.test(causes[3])
          && causes[4] === "503: the list of ended grants not read" && causes[5] === "500" && /^a 200 that does not give each grant asked back/.test(causes[6]) && causes[7] === "no answer within 10 s" && causes[8] === "the authorization server was not reached",
          `an answer is a 200 that gives each grant asked back, in order, with a true or a false, whatever else it holds: fewer, more, another order, another grant, the grant in another case, a word or a number for the boolean, none, or another shape is no answer; and each cause is said by its status and what it means here (${JSON.stringify(whole.map((w) => w === null))}; ${JSON.stringify(causes.map((c) => c.slice(0, 24)))})`);

        // The exchanger's word on a token that names a grant, and a token's lapse.
        let xclock = Date.now();
        const fresh = createExchanger(exchangeSettings(ORIGIN, "mcp-secret")!, { fetch: asFetch, now: () => xclock });
        const grantedAts: (number | null)[] = [fresh.granted()];
        const unnamed = await fresh.exchange(await tokenOf({ jti: "pass, no claim" }));
        grantedAts.push(fresh.granted());
        asMode = "invalid_grant";
        await fresh.exchange(await tokenOf({ [GRANT_CLAIM]: G1, jti: "pass, refused" }));
        asMode = "ok";
        grantedAts.push(fresh.granted());
        const [tradedAt, namedToken] = [(xclock += 1_000), await tokenOf({ [GRANT_CLAIM]: G1, jti: "pass, named" })];
        const namedTraded = await fresh.exchange(namedToken);
        grantedAts.push(fresh.granted());
        xclock += 5_000;
        const namedKept = await fresh.exchange(namedToken);
        grantedAts.push(fresh.granted());
        asMode = "down";
        const awayTrade = await fresh.exchange(await tokenOf({ [GRANT_CLAIM]: G2, jti: "pass, away" }));
        asMode = "ok";
        grantedAts.push(fresh.granted());
        const tradedLater = (xclock += 30_000);
        await fresh.exchange(await tokenOf({ [GRANT_CLAIM]: G2, jti: "pass, named later" }));
        grantedAts.push(fresh.granted());
        xclock += 30_000;
        await fresh.exchange(await tokenOf({ jti: "pass, no claim, later" }));
        grantedAts.push(fresh.granted());
        await fresh.exchange(await tokenOf({ [GRANT_CLAIM]: "no digest", jti: "pass, a claim that is no digest, later" }));
        grantedAts.push(fresh.granted());
        const namedExp = (JSON.parse(Buffer.from(namedToken.split(".")[1], "base64url").toString()) as { exp: number }).exp;
        assert(same(grantedAts, [null, null, null, tradedAt, tradedAt, tradedAt, tradedLater, tradedLater, tradedLater]) && awayTrade.status === "unavailable" && unnamed.status === "ok" && typeof unnamed.exp === "number" && namedTraded.status === "ok" && namedTraded.exp === namedExp && same(namedKept, namedTraded),
          `the exchanger says when a token that names a grant was last traded at the authorization server: never, where none was, a token that names none or one that is refused changing nothing, a trade answered from those kept none either, nor one the authorization server did not answer, a later trade moving it, and a token that names none or a claim that is no digest traded after that leaving it; and a trade gives the token's own lapse with it (${JSON.stringify(grantedAts.map((t) => (t === null ? null : t - tradedAt)))})`);

        // The pass, over an app that holds streams. Its clock is the row's: the time of day, and what a row adds.
        let skew = 0;
        const passNow = () => Date.now() + skew;
        let tradedNamed: number | null = null;
        const passStop = { cut: false, drainEnded: false };
        const passStreams = createListenStreams(true, 8, 6);
        type Said = { line: string; said: { state: string; [k: string]: unknown } };
        // What the block's last row reads for a grant's digest, whatever a row empties of `passSaid`:
        // - every line of every pass made here, with the run it was said in and whether a grant was remembered then;
        // - the pass's own view for keyed /health (`passed`), read in the turn each run comes back or fails, before
        //   its row goes on: it is that pass's, whatever the row does next;
        // - keyed /health whole, read soon after each run that comes back: a row has often gone on by then, and
        //   made its next pass, so this one is of the app and of whichever pass is then the newest;
        // - what this app warned, and what was written to stderr while these rows ran.
        // Not read: the lines of the four passes made here with no sink (the two that throw, the bound's and the one
        // told again), which name other digests or none; and the view of a pass that the timer makes.
        const everySaid: (Said & { run: number; remembered: boolean })[] = [];
        const [passViews, healthsSaid, appWarned, stderrSaid]: string[][] = [[], [], [], []];
        let [passRuns, healthsReading, healthsFailed] = [0, 0, 0];
        const consoleWas = { warn: console.warn, error: console.error };
        console.warn = (...args: unknown[]) => { stderrSaid.push(args.map(String).join(" ")); consoleWas.warn.apply(console, args); };
        console.error = (...args: unknown[]) => { stderrSaid.push(args.map(String).join(" ")); consoleWas.error.apply(console, args); };
        restoreConsole = () => { [console.warn, console.error] = [consoleWas.warn, consoleWas.error]; };
        const passApp = createMcpApp({ rest: tokenRest, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: (line) => void appWarned.push(line), listen: passStreams, stop: passStop });
        const passSaid: Said[] = [];
        const keyedHealth = async () => (await passApp.fetch(new Request("http://mcp/mcp/health", { headers: { "x-brain-key": "write-raw" } }))).text();
        /** `grants` under `listen`'s `pass`, from that route's own answer: null where it says none (SMD-5037). */
        const grantsOnRoute = async () => (JSON.parse(await keyedHealth()) as { listen?: { pass?: { grants?: { answered: string | null; unanswered_since: string | null } } | null } }).listen?.pass?.grants ?? null;
        const passOver = (more: { rest?: typeof tokenRest; grantsARequest?: number; grantsRemembered?: number; grants?: typeof asker | null; deadlineMs?: number; intervalMs?: number; warn?: (line: string, said: Said["said"]) => void } = {}) => {
          const said = more.warn ?? ((line: string, said: Said["said"]) => void passSaid.push({ line, said }));
          const made = createListenPass({
            streams: passStreams, rest: more.rest ?? tokenRest, stopped: () => passStop.drainEnded, deadlineMs: more.deadlineMs ?? 2_000, now: passNow,
            warn: (line, record) => { everySaid.push({ line, said: record, run: passRuns, remembered: [G1, G2, G3].some((g) => passStreams.listed(g)) }); said(line, record); },
            ...(more.grants === null ? {} : { grants: more.grants ?? asker }), grantedAt: () => tradedNamed, ...(more.grantsARequest ? { grantsARequest: more.grantsARequest } : {}), ...(more.grantsRemembered ? { grantsRemembered: more.grantsRemembered } : {}),
            ...(more.intervalMs ? { intervalMs: more.intervalMs } : {}),
          });
          const run = made.run;
          // The run's own promise is given back as it is, so that a row reads what holds in the very turn a pass
          // comes back (a read awaited here hid a stream still held after its end). Keyed /health whole is read
          // once the run is back, and not once the stop's drain has ended: the app answers nothing more then. A run
          // that never comes back has no read, and nothing here waits on one (a read chained to such a run and
          // waited on at the block's end hung the suite, where the row that stalls a request should fail).
          made.run = () => {
            passRuns++;
            const going = run();
            const view = () => void passViews.push(JSON.stringify(passStreams.passed()));
            void going.then(view, view);
            void going.then(async () => {
              if (passStop.drainEnded) return;
              healthsReading++;
              try {
                healthsSaid.push(await keyedHealth());
              } catch {
                healthsFailed++;
              } finally {
                healthsReading--;
              }
            }, () => {});
            return going;
          };
          return made;
        };
        const statesSaid = () => passSaid.map((s) => s.said.state);
        /** A pass's result, or null where it has not come back in five seconds, far past its deadline: a question that never comes back fails its row, and does not hang the suite. */
        const backInTime = <T>(ran: Promise<T>): Promise<T | null> => Promise.race([ran, new Promise<null>((done) => { setTimeout(() => done(null), 5_000).unref(); })]);
        const opening = async (cred: { token: string } | { key: string }, id: unknown = "listen:0") => {
          const stream = await listenUnder(passApp, cred, id);
          await stream.read(50);
          return stream;
        };
        const refusedCode = async (token: string) => refusedIn((await (await listenUnder(passApp, { token })).read(500)).text).error?.code;

        // Nothing is ended for a grant that is not listed; a listed grant's streams are ended, once.
        let pass = passOver();
        const [p1, p2, pKey] = [await opening({ token: g1 }, "listen:p1"), await opening({ token: g2 }), await opening({ key: "write-raw" })];
        routeSaw.length = 0;
        const unlisted = await pass.run();
        const sawUnlisted = routeSaw.map((q) => [...q].sort());
        onList.add(G1);
        const passEndsFrom = endsSaid().length;
        const listedRun = await pass.run();
        const p1End = await p1.read(500);
        const listedEnds = endsSaid().slice(passEndsFrom).map((l) => `${l.end} ${l.agent}`);
        const [refusedNow, othersOpen] = [await refusedCode(g1Again), [!(await p2.read(30)).ended, !(await pKey.read(30)).ended]];
        const healthOnceListed = await keyedHealth();
        assert(same(unlisted, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 1 } }) && same(sawUnlisted, [[G1, G2].sort()]) && same(listedRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 1 } })
          && healthOnceListed.includes('"unanswered_since"') && !runsOf(G1).some((run) => healthOnceListed.includes(run))
          && p1End.ended && closings(p1End.text) === 1 && lastFrame(p1End.text).includes('"id":"listen:p1"') && same(listedEnds, [`grant_ended ${NAME}`]) && refusedNow === -32001 && same(othersOpen, [true, true]) && passStreams.count === 2
          && passStreams.listed(G1) && !passStreams.listed(G2)
          && same(passSaid, [{ line: `listen pass: the authorization server lists grant ${G1} as ended: 1 listen stream ended for it`, said: { state: "grant_listed", grant: G1, streams: 1 } }]),
          `the pass asks the authorization server of the grants its streams name, each once, beside its question of the REST core: a grant not listed ends nothing; a listed grant's stream is ended with its frame, recorded \`grant_ended\`, the other grant's and a key's kept, a listen under another token of that grant is refused from then, and one line says the grant is listed, by its digest, with the one stream ended for it, keyed /health naming no grant then (${JSON.stringify(unlisted)}; ${JSON.stringify(listedRun)}; ${JSON.stringify(listedEnds)}; ${refusedNow}; ${passStreams.count} open)`);
        // …once: the grant is not asked of again, and a "not listed" after the "listed" changes nothing while it is remembered.
        routeSaw.length = 0;
        onList.delete(G1);
        const again = await pass.run();
        const sawAgain = routeSaw.map((q) => q.join());
        skew += LISTED_GRANT_REMEMBERED_MS - 2_000;
        const stillRefused = [passStreams.listed(G1), await refusedCode(g1)];
        skew += 4_000;
        const forgotten = passStreams.listed(G1);
        const readmitted = await opening({ token: g1 }, "listen:p1-again");
        onList.add(G1);
        const afterForgetting = await pass.run();
        const readmittedEnd = await readmitted.read(500);
        assert(same(again, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 1 } }) && same(sawAgain, [G2]) && same(stillRefused, [true, -32001]) && forgotten === false && afterForgetting.ended === 1 && readmittedEnd.ended && passStreams.listed(G1)
          && passSaid.length === 2 && same(passSaid[1].said, { state: "grant_listed", grant: G1, streams: 1 }),
          `…once: the pass after asks of the other grant alone, and the grant is refused though the authorization server no longer lists it, for a token's lifetime and a minute; forgotten then, a token of it is admitted once more, and ended by the pass that asks of it again, which is told of it anew and says its line again (${JSON.stringify(again)}; ${JSON.stringify(sawAgain)}; ${stillRefused}; ${forgotten}; ${JSON.stringify(afterForgetting)})`);
        // …and after a restart of this server, which a pass made anew stands for: admitted once more, for a pass.
        pass = passOver();
        const afterRestart = [passStreams.listed(G1), (await opening({ token: g1Again }, "listen:restarted")).status];
        const restartRun = await pass.run();
        assert(same(afterRestart, [false, 200]) && restartRun.ended === 1 && passStreams.listed(G1) && passStreams.count === 2,
          `…after a restart, which remembers nothing, a token of the listed grant is admitted once more, and its stream ended by the first pass (${afterRestart}; ${JSON.stringify(restartRun)}; ${passStreams.count} open)`);

        // A grant is marked as listed before its streams are ended, in one turn; and a stream held under a grant
        // already known as listed, which the app's refusal keeps from being, is ended without the route being asked.
        onList.add(G2);
        const endGrantsWas = passStreams.endGrants;
        let markedAtEnd: boolean | null = null;
        passStreams.endGrants = (grants) => { markedAtEnd ??= grants.every((g) => passStreams.listed(g)); return endGrantsWas(grants); };
        const markedRun = await pass.run();
        const listedWas = passStreams.listed;
        passStreams.listed = () => false;
        const grantedBeforeSlip = passStreams.granted();
        const slipped = await opening({ token: g2 }, "listen:slipped");
        passStreams.listed = listedWas;
        // Such a stream is counted as naming a grant until the pass ends it (SMD-5037).
        const slippedCounted = [passStreams.listed(G2), passStreams.granted() - grantedBeforeSlip];
        routeSaw.length = 0;
        const saidBeforeSweep = passSaid.length;
        const sweptRun = await pass.run();
        const slippedEnd = await slipped.read(500);
        passStreams.endGrants = endGrantsWas;
        assert(same(slippedCounted, [true, 1]) && passStreams.granted() === grantedBeforeSlip && markedAtEnd === true && markedRun.ended === 1 && same(sweptRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 0, answered: 0 } }) && passSaid.length === saidBeforeSweep && routeSaw.length === 0 && slippedEnd.ended && closings(slippedEnd.text) === 1 && passStreams.count === 1,
          `a grant is known as listed before its streams are ended; and a stream held under a grant already known as listed is ended by the next pass, the authorization server not asked of it and no line written for a grant it was told of before, the stream counted as naming a grant until then (${markedAtEnd}; ${JSON.stringify(slippedCounted)}; ${JSON.stringify(markedRun)}; ${JSON.stringify(sweptRun)}; ${routeSaw.length} question(s))`);
        onList.clear();

        // No answer ends nothing: each way the question can go unanswered, with a stream of a listed grant held.
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        const pHeld = await opening({ token: g2 }, "listen:held");
        onList.add(G2);
        const json = (body: unknown, status = 200) => Response.json(body, { status });
        const NO_ANSWERS: [string, RegExp, (() => void) | ((req: Request) => Response | Promise<Response>)][] = [
          ["the server not reached", /^the authorization server was not reached$/, () => { throw new TypeError("fetch failed: connection refused"); }],
          ["no answer within the deadline", /^no answer within 0\.3 s$/, (req) => new Promise<Response>((_, fail) => req.signal.addEventListener("abort", () => fail(req.signal.reason)))],
          ["a body that stalls past the deadline", /^no answer within 0\.3 s$/, (req) => new Response(new ReadableStream({ start(c) { req.signal.addEventListener("abort", () => c.error(req.signal.reason)); } }), { status: 200, headers: { "content-type": "application/json" } })],
          ["401", /^401: this server's credentials refused there/, () => json({ error: "invalid_client" }, 401)],
          ["429", /^429: this server's address turned away/, () => new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 429, headers: { "retry-after": "900" } })],
          ["400", /^400: the question refused for its shape/, () => json({ error: "invalid_request" }, 400)],
          ["413", /^413: the question refused for its shape/, () => json({ error: "invalid_request" }, 413)],
          ["503", /^503: the list of ended grants not read$/, () => json({ error: "temporarily_unavailable" }, 503)],
          ["500", /^500$/, () => new Response("oops", { status: 500 })],
          ["a 503 whose body is a whole answer's", /^503: the list of ended grants not read$/, () => json({ grants: [{ digest: G2, listed: true }] }, 503)],
          ["a 401 whose body is a whole answer's", /^401: this server's credentials refused there/, () => json({ grants: [{ digest: G2, listed: true }] }, 401)],
          ["404", /^404$/, () => new Response("Not Found", { status: 404 })],
          ["a 200 of no grant", /^a 200 that does not give each grant asked back/, () => json({ grants: [] })],
          ["a 200 of another grant", /^a 200 that does not/, () => json({ grants: [{ digest: G3, listed: true }] })],
          ["a 200 whose word is no boolean", /^a 200 that does not/, () => json({ grants: [{ digest: G2, listed: "true" }] })],
          ["a 200 that is no JSON", /^a 200 that does not/, () => new Response("listed", { status: 200 })],
          ["a 200 that says listed of every grant by a word", /^a 200 that does not/, () => json({ listed: true })],
        ];
        const unanswered: string[] = [];
        for (const [what, cause, answer] of NO_ANSWERS) {
          // The deadline short, for the two that stall: the cause they are held to names it.
          pass = passOver({ deadlineMs: 300 });
          passSaid.length = 0;
          oddly = answer as (req: Request) => Response | Promise<Response>;
          const askedAt = performance.now();
          const ran = await backInTime(pass.run());
          const took = performance.now() - askedAt;
          if (ran === null) {
            oddly = null;
            unanswered.push(`${what}: the pass never came back`);
            break;
          }
          const second = await pass.run();
          oddly = null;
          const said = passSaid.filter((s) => s.said.state === "grants_unanswered");
          // A pass comes back at its deadline, 0.3 s here, and not at five times it: 1.2 s leaves a stalled loop 0.9 s.
          const good = took < 1_200 && same(ran, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 0 } }) && same(second, ran) && passStreams.count === 2 && !passStreams.listed(G2) && passSaid.length === 1 && said.length === 1
            && cause.test(String(said[0].said.cause)) && said[0].said.requests === 1 && said[0].said.unanswered === 1 && said[0].line.includes(String(said[0].said.cause)) && /no listen stream is ended for its grant meanwhile, and it is asked again every 60 s$/.test(said[0].line)
            && !runsOf(G2).some((run) => JSON.stringify(passSaid).includes(run));
          if (!good) unanswered.push(`${what}: ${JSON.stringify(ran)}, ${JSON.stringify(passSaid.map((s) => s.said))}, ${passStreams.count} open, back in ${Math.round(took)} ms`);
        }
        assert(unanswered.length === 0 && !(await pHeld.read(30)).ended,
          `no answer to the second question ends nothing, the first question answered all the same: the server not reached, no answer or a stalled body past the deadline, each status but a 200, and a 200 that is no whole answer each leave the listed grant's stream held and the grant not known as listed, the pass back within 1.2 seconds, with one line for two passes, its cause by the status and never the answer's words, and no grant in it (${NO_ANSWERS.length} ways; ${JSON.stringify(unanswered)})`);
        // …through the real route: a list that cannot be read is 503 there, with the authorization server's own line; and it is answered again.
        pass = passOver();
        passSaid.length = 0;
        [listAway, routeLogged.length] = [true, 0];
        // The first pass with no answer takes 40 s by the row's clock, between its start and its line: the time
        // without an answer is counted from the pass's start, and not from when it was said.
        whenAway = () => { skew += 40_000; };
        // What keyed /health and the second question's gauge say through it (SMD-5037), read at six moments: before
        // any pass of this one; with no answer and a stream that names a grant held; with that stream gone; after
        // the pass that asks on; answered again; and after a pass that asks nothing. The view is read from the
        // route's own answer; the seconds are what the gauge's callback reads of the pass, and `n` what the count's
        // reads of the streams: how many held streams name a grant.
        const grantsSeen = async () => ({ view: await grantsOnRoute(), s: pass.grantsUnansweredS(), n: passStreams.granted() });
        const seenBefore = await grantsSeen();
        const unreadFrom = passNow();
        const listUnread = await pass.run();
        whenAway = () => {};
        skew += 125_000;
        const seenUnread = await grantsSeen();
        // The clock set back past the start of that time: the seconds are 0, and never below.
        skew -= 400_000;
        const secondsClockBack = pass.grantsUnansweredS();
        skew += 400_000;
        // With no grant left to ask of, the time with no answer is asked after by a question of none.
        const pHeldOpen = passStreams.count;
        await pHeld.close();
        await until(() => passStreams.count === pHeldOpen - 1);
        const seenWithNoGrant = await grantsSeen();
        routeSaw.length = 0;
        const askedOn = await pass.run();
        const sawNone = routeSaw.map((q) => q.length);
        const seenAskedOn = await grantsSeen();
        listAway = false;
        const answeredFrom = passNow();
        const answeredAgain = await pass.run();
        const seenAnswered = await grantsSeen();
        // A second on by the row's clock, so that a pass that asks nothing and stamped an answer all the same would show.
        skew += 1_000;
        const quiet = await pass.run();
        const seenQuiet = await grantsSeen();
        const unreadSaid = passSaid.map((s) => [s.said.state, s.said.cause ?? null]);
        // The time since is the first pass's 40 s, the row's 125 s and what the row itself took: a second or two at the most.
        const afterS = Number(passSaid[1]?.said.after_s);
        assert(same(listUnread.grants, { asked: 1, answered: 0 }) && routeLogged.length >= 1 && /could not be read/.test(routeLogged[0]) && same(askedOn.grants, { asked: 1, answered: 0 }) && same(sawNone, [0])
          && same(answeredAgain.grants, { asked: 1, answered: 1 }) && same(quiet.grants, { asked: 0, answered: 0 }) && same(unreadSaid, [["grants_unanswered", "503: the list of ended grants not read"], ["grants_answered", null]])
          && afterS >= 165 && afterS <= 168 && passSaid[1].line === `listen pass: the authorization server says again which grants have ended, ${afterS} s after it first did not`,
          `a list the authorization server cannot read is no answer, said there and here; with no grant left to ask of the pass asks on, a question of none, until it is answered, says so with the time since the first such pass began, and then asks nothing (${JSON.stringify([listUnread.grants, askedOn.grants, answeredAgain.grants, quiet.grants])}; ${JSON.stringify(unreadSaid)}; ${JSON.stringify(sawNone)}; ${afterS} s)`);
        // The same time with no answer, as keyed /health has it and as the gauge and the count would read it: the
        // route's own answer, and the two functions the entry's instruments call, with no instrument made here
        // (SMD-5037). `unanswered_since` is the first such pass's start, whatever that pass took; the gauge counts
        // from it, the pass's 40 s and the row's 125 s and what the row took; with no stream that names a grant it
        // reads on, the count of such streams then 0, until the question of none is answered (the maintainer's
        // choice of 2026-12-15).
        const sinceMs = Date.parse(seenUnread.view?.unanswered_since ?? "");
        const answeredMs = Date.parse(seenAnswered.view?.answered ?? "");
        // A pass with no second question says nothing of one: made over the same streams, in place of the pass
        // above, whose time with no answer has ended by now. The rows after this make passes of their own.
        const noSecond = passOver({ grants: null });
        const noSecondSeen = { asks: noSecond.asksGrants, s: noSecond.grantsUnansweredS(), view: JSON.stringify((JSON.parse(await keyedHealth()) as { listen?: { pass?: unknown } }).listen?.pass) };
        assert(same(noSecondSeen, { asks: false, s: 0, view: JSON.stringify({ answered: null, unanswered_since: null }) }) && pass.asksGrants && same(seenBefore, { view: { answered: null, unanswered_since: null }, s: 0, n: 1 })
          && secondsClockBack === 0 && seenUnread.view?.answered === null && sinceMs >= unreadFrom && sinceMs <= unreadFrom + 3_000 && seenUnread.s >= 165 && seenUnread.s <= 168
          && seenUnread.n === 1 && same(seenWithNoGrant.view, seenUnread.view) && seenWithNoGrant.n === 0 && seenWithNoGrant.s >= seenUnread.s && seenWithNoGrant.s <= 170
          && same(seenAskedOn.view, seenUnread.view) && seenAskedOn.n === 0 && seenAskedOn.s >= seenWithNoGrant.s && seenAskedOn.s <= 170
          && seenAnswered.view?.unanswered_since === null && answeredMs >= answeredFrom && answeredMs <= answeredFrom + 3_000 && seenAnswered.s === 0
          && same(seenQuiet, seenAnswered),
          `…and keyed /health and the reading the gauge takes say so of the second question: nothing of it before a pass has asked; then since when it has had no answer, the start of the first such pass, and the seconds since, 165 to 168, with a stream that names a grant held, one by the reading the count takes; the seconds reading on with no such stream held, none by the count, and the time still said, through the pass that asks on; and once it is answered, when, no time open and 0, which a pass that asks nothing leaves as it is; a clock set back past that time's start reads 0 and never less; and a pass with no second question says nothing of one, on keyed /health or by that reading (${JSON.stringify([seenBefore, seenUnread, seenWithNoGrant, seenAskedOn, seenAnswered, seenQuiet, noSecondSeen])}; from ${unreadFrom} and ${answeredFrom})`);

        // The two questions stand apart: each ends its own with the other unanswered.
        const awayRest = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => ((args[0] as string) === "callers_standing" ? { status: 503, body: { code: "STORE_UNAVAILABLE" } } : tokenRest.call(...args)) } as typeof tokenRest;
        const pApart = await opening({ token: g2 }, "listen:apart");
        pass = passOver({ rest: awayRest });
        passSaid.length = 0;
        const firstAway = await pass.run();
        const apartEnd = await pApart.read(500);
        const firstAwaySaid = statesSaid();
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        onList.clear();
        const pRevoked = await opening({ token: g2 }, "listen:revoked");
        pass = passOver();
        passSaid.length = 0;
        revokedNow.add(subjectHash(ISSUER, "operator", "connector-w"));
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const revokedFrom = endsSaid().length;
        const secondAway = await pass.run();
        oddly = null;
        revokedNow.clear();
        const revokedEnd = await pRevoked.read(500);
        const secondAwaySaid = [statesSaid(), endsSaid().slice(revokedFrom).map((l) => l.end)];
        assert(same(firstAway, { asked: 1, answered: 0, ended: 1, grants: { asked: 1, answered: 1 } }) && apartEnd.ended && same(firstAwaySaid, ["grant_listed", "unanswered"])
          && same(secondAway, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 0 } }) && revokedEnd.ended && same(secondAwaySaid, [["grants_unanswered"], ["revoked"]]),
          `the two questions stand apart: with the REST core giving no answer a listed grant's stream is ended all the same, and with the authorization server giving none a revoked caller's is, each time with the line of the question that had none, the listed grant's own line before it the first time (${JSON.stringify(firstAway)}, ${JSON.stringify(firstAwaySaid)}; ${JSON.stringify(secondAway)}, ${JSON.stringify(secondAwaySaid)})`);
        await pKey.close();
        await until(() => passStreams.count === 0);

        // One stream, two reasons: its caller no longer stands and its grant is listed. The first names its end.
        const pBoth = await opening({ token: g2 }, "listen:both");
        onList.add(G2);
        revokedNow.add(subjectHash(ISSUER, "operator", "connector-w"));
        pass = passOver();
        passSaid.length = 0;
        const bothFrom = endsSaid().length;
        const bothRun = await pass.run();
        revokedNow.clear();
        await pBoth.read(500);
        const bothEnds = endsSaid().slice(bothFrom).map((l) => l.end);
        assert(same(bothRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 1 } }) && same(bothEnds, ["revoked"]) && passStreams.listed(G2) && passStreams.count === 0
          && same(passSaid, [{ line: `listen pass: the authorization server lists grant ${G2} as ended: 0 listen streams ended for it`, said: { state: "grant_listed", grant: G2, streams: 0 } }]),
          `a stream whose caller no longer stands and whose grant is listed, in one pass: ended once, recorded \`revoked\`, the grant known as listed all the same and its one line, the pass's only line, saying that no stream was ended for it (${JSON.stringify(bothRun)}; ${JSON.stringify(bothEnds)}; ${passSaid.length} line(s))`);
        onList.clear();

        // More grants than a question takes are asked of in parts, and a part with no answer leaves the others' standing.
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        const g3 = await tokenOf({ [GRANT_CLAIM]: G3 });
        const parts = [await opening({ token: g1 }, "listen:part1"), await opening({ token: g2 }, "listen:part2"), await opening({ token: g3 }, "listen:part3")];
        for (const g of [G1, G2, G3]) onList.add(g);
        pass = passOver({ grantsARequest: 2 });
        passSaid.length = 0;
        routeSaw.length = 0;
        let partsAsked = 0;
        oddly = (req) => (++partsAsked === 2 ? json({ error: "temporarily_unavailable" }, 503) : fetch(req));
        // How many held streams name a grant (SMD-5037), before the pass, after it and after the next: each stream of
        // the three, then the one whose grant's question had no answer, then none.
        const partGranted = [passStreams.granted()];
        const partRun = await pass.run();
        partGranted.push(passStreams.granted());
        // What keyed /health then has of the second question (SMD-5037), by the route's own answer: answered, by the
        // part that was, and a time with no answer open, by the part that was not.
        const partSeen = await grantsOnRoute();
        oddly = null;
        const partSizes = routeSaw.map((q) => q.length);
        const partSaid = passSaid.filter((s) => s.said.state !== "grant_listed").map((s) => [s.said.state, s.said.requests, s.said.unanswered, /in 1 of its 2 requests \(503: the list of ended grants not read\): none of their listen streams is ended for its grant meanwhile, and it is asked again every 60 s$/.test(s.line)]);
        const wholeRun = await pass.run();
        partGranted.push(passStreams.granted());
        const wholeSeen = await grantsOnRoute();
        for (const part of parts) await part.read(500);
        // No grant is named but in a listed grant's own line: the lines of the time with no answer, said in passes that listed grants, name none.
        const partNamed = passSaid.filter((s) => s.said.state !== "grant_listed" && [G1, G2, G3].some((g) => runsOf(g).some((run) => JSON.stringify(s).includes(run)))).length;
        assert(same(partRun.grants, { asked: 2, answered: 1 }) && partRun.ended === 2 && same(partSizes, [2]) && same(partSaid, [["grants_unanswered", 2, 1, true]]) && same(wholeRun.grants, { asked: 1, answered: 1 }) && wholeRun.ended === 1
          && same(passSaid.map((s) => s.said.state), ["grant_listed", "grant_listed", "grants_unanswered", "grant_listed", "grants_answered"]) && partNamed === 0 && passStreams.count === 0
          && typeof partSeen?.answered === "string" && typeof partSeen.unanswered_since === "string" && typeof wholeSeen?.answered === "string" && wholeSeen.unanswered_since === null && same(partGranted, [3, 1, 0]),
          `three grants where a question takes two are asked of in two requests; one with no answer leaves its grant's stream held, said as one of two, and the other's two ended; the pass after asks of the one left, and ends it; and the lines of the time with no answer name no grant, listed at that pass or not; keyed /health has the second question as both answered and with a time open after the pass answered in part, and with none open after the next; and the held streams that name a grant are counted three, one and none (${JSON.stringify(partRun)}; ${JSON.stringify(partSaid)}; ${JSON.stringify(wholeRun)}; ${JSON.stringify(partSeen)}; ${JSON.stringify(partGranted)})`);
        onList.clear();

        // The second question's times on keyed /health and its gauge's seconds, by the row's clock (SMD-5371): a pass
        // answered whole that takes 10 s; a minute on, a pass with no answer, which opens a time; half a minute on, a
        // pass answered in part within it; and the gauge read, and read again half a second on. Two streams that name
        // a grant, neither listed, and a question that takes one grant, so that each pass makes two requests.
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        const timed = [await opening({ token: g1 }, "listen:timed1"), await opening({ token: g2 }, "listen:timed2")];
        pass = passOver({ grantsARequest: 1 });
        passSaid.length = 0;
        const keptFrom = [passNow()];
        // The first request takes 10 s by the row's clock before the route answers it; the second goes straight there.
        oddly = (req) => { oddly = null; skew += 10_000; return fetch(req); };
        const keptWhole = await pass.run();
        oddly = null;
        const keptWholeSeen = await grantsOnRoute();
        skew += 60_000;
        keptFrom.push(passNow());
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const keptNone = await pass.run();
        oddly = null;
        const [keptNoneSeen, keptNoneS] = [await grantsOnRoute(), pass.grantsUnansweredS()];
        skew += 30_000;
        keptFrom.push(passNow());
        let keptAsked = 0;
        oddly = (req) => (++keptAsked === 2 ? json({ error: "temporarily_unavailable" }, 503) : fetch(req));
        const keptPart = await pass.run();
        oddly = null;
        const keptPartSeen = await grantsOnRoute();
        // The gauge's seconds, the time still open: read, and read again with the row's clock half a second on. The
        // difference is read as more than 0.49 and not as 0.5 or more: two readings either side of a power of two can
        // differ by a hair under 0.5 in floating point. A reading made whole differs by 0 or 1, either way outside.
        const keptS = pass.grantsUnansweredS();
        skew += 500;
        const keptHalfOn = pass.grantsUnansweredS() - keptS;
        const keptStates = statesSaid();
        for (const stream of timed) await stream.close();
        await until(() => passStreams.count === 0);
        const msOf = (at: string | null | undefined) => Date.parse(at ?? "");
        const [wholeAt, noneSince, partAt] = [msOf(keptWholeSeen?.answered), msOf(keptNoneSeen?.unanswered_since), msOf(keptPartSeen?.answered)];
        const keptSaid = `${JSON.stringify([keptWhole.grants, keptNone.grants, keptPart.grants])}; ${JSON.stringify([keptWholeSeen, keptNoneSeen, keptPartSeen])}; from ${JSON.stringify(keptFrom)}; ${keptNoneS} s, ${keptS} s and ${keptHalfOn} s more; ${JSON.stringify(keptStates)}`;
        assert(same(keptWhole.grants, { asked: 2, answered: 2 }) && keptWholeSeen?.unanswered_since === null && wholeAt >= keptFrom[0] + 10_000 && wholeAt <= keptFrom[0] + 13_000,
          `a pass of the second question answered whole, its answer taking 10 s by the row's clock: keyed /health's \`answered\` is the pass's end, 10 to 13 s after its start, and not its start (${keptSaid})`);
        assert(same(keptNone.grants, { asked: 2, answered: 0 }) && keptNoneSeen?.answered === keptWholeSeen?.answered && noneSince >= keptFrom[1] && noneSince <= keptFrom[1] + 3_000 && keptNoneS >= 0 && keptNoneS <= 3
          && same(keptStates, ["grants_unanswered"]),
          `…a minute on, a pass with no answer: \`unanswered_since\` is that pass's start, and not the answer before it, which \`answered\` keeps; and the gauge reads 0 to 3 s from that start, and not the minute since the answer; the one line the time's (${keptSaid})`);
        assert(same(keptPart.grants, { asked: 2, answered: 1 }) && partAt >= keptFrom[2] && partAt <= keptFrom[2] + 3_000 && keptPartSeen?.unanswered_since === keptNoneSeen?.unanswered_since,
          `…half a minute on, a pass answered in part within that time: \`answered\` moves to that pass, at most 3 s after its start, though no whole answer has come since the time opened; and the time stays open from where it was (${keptSaid})`);
        assert(keptS >= 30 && keptS <= 34 && keptHalfOn > 0.49 && keptHalfOn < 0.9,
          `…and the gauge's seconds are not made whole: 30 to 34 from the time's start, and half a second more with the row's clock half a second on (${keptSaid})`);

        // The grants remembered have a bound, and the grant told longest ago is forgotten first.
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        pass = passOver({ grantsRemembered: 2 });
        const remembered: boolean[][] = [];
        for (const [token, grant] of [[g1, G1], [g2, G2], [g3, G3]] as const) {
          const stream = await opening({ token }, "listen:bound");
          onList.add(grant);
          await pass.run();
          await stream.read(500);
          remembered.push([G1, G2, G3].map((g) => passStreams.listed(g)));
        }
        onList.clear();
        assert(same(remembered, [[true, false, false], [true, true, false], [false, true, true]]) && passStreams.count === 0,
          `where two listed grants are remembered, a third told forgets the first told, and not the newest (${JSON.stringify(remembered)})`);

        // The stop: no question is asked once the drain has ended, and an answer that comes after it ends nothing and is not kept.
        skew += LISTED_GRANT_REMEMBERED_MS + 1_000;
        pass = passOver();
        passSaid.length = 0;
        const pStop = await opening({ token: g1 }, "listen:stop");
        // A pass answered before the stop, its grant not yet listed, and the row's clock a second on: what the pass
        // then says of the second question is that pass's, and the answer that comes once the drain has ended leaves
        // it so, `answered` too (SMD-5371). Keyed /health answers nothing then; this is what it would say. The read
        // of keyed /health made after the pass before is let finish first, so that the drain's end does not cut it.
        await pass.run();
        const beforeStopSeen = passStreams.passed()?.grants;
        await until(() => healthsReading === 0);
        skew += 1_000;
        onList.add(G1);
        oddly = (req) => { passStop.drainEnded = true; return fetch(req); };
        const duringStop = await pass.run();
        oddly = null;
        const duringStopSeen = passStreams.passed()?.grants;
        routeSaw.length = 0;
        const afterStop = await pass.run();
        const stopped = [passStreams.listed(G1), passStreams.count, routeSaw.length, passSaid.length];
        passStop.drainEnded = false;
        const afterwards = await pass.run();
        await pStop.read(500);
        assert(same(duringStop, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 1 } }) && same(afterStop, { asked: 0, answered: 0, ended: 0, grants: { asked: 0, answered: 0 } }) && same(stopped, [false, 1, 0, 0]) && afterwards.ended === 1
          && typeof beforeStopSeen?.answered === "string" && beforeStopSeen.unanswered_since === null && same(duringStopSeen, beforeStopSeen),
          `an answer of the second question that comes once the stop's drain has ended ends nothing and is not kept, \`answered\` staying that of the pass before, and no pass is made after it: the streams are the stop's (${JSON.stringify(duringStop)}; ${JSON.stringify(afterStop)}; ${stopped}; ${JSON.stringify([beforeStopSeen, duringStopSeen])})`);
        onList.clear();

        // A stream opened under a token that named no grant (the maintainer's answer of 2026-12-08): ended once that
        // token has lapsed, where a token that names a grant has been traded since the stream was opened.
        skew = 0;
        pass = passOver();
        passSaid.length = 0;
        const [uNone, uBad, uNamed, uKey] = [await opening({ token: ungrantedToken }, "listen:unnamed"), await opening({ token: misshapen }, "listen:misshapen"), await opening({ token: g3 }), await opening({ key: "write-raw" })];
        const openedBy = Date.now();
        const lapse = 601_000;
        const steps: [string, number | null, number][] = [["none traded, the token lapsed", null, lapse], ["one traded before the stream was opened, the token lapsed", openedBy - 60_000, lapse], ["one traded since, the token still good", openedBy + 1_000, 0]];
        const kept: string[] = [];
        for (const [what, traded, by] of steps) {
          [tradedNamed, skew] = [traded, by];
          const ran = await pass.run();
          if (ran.ended !== 0 || passStreams.count !== 4) kept.push(`${what}: ${JSON.stringify(ran)}, ${passStreams.count} open`);
        }
        const ungrantedFrom = endsSaid().length;
        [tradedNamed, skew] = [openedBy + 1_000, lapse];
        // …and once the stop's drain has ended, by the app's own gate: the streams are the stop's.
        passStop.drainEnded = true;
        const ungrantedAtStop = passStreams.endUngranted(openedBy + 1_000, Date.now() + lapse);
        passStop.drainEnded = false;
        if (ungrantedAtStop !== 0 || passStreams.count !== 4) kept.push(`once the stop's drain has ended: ${ungrantedAtStop} ended, ${passStreams.count} open`);
        const ungrantedRun = await pass.run();
        const [uNoneEnd, uBadEnd] = [await uNone.read(500), await uBad.read(500)];
        const ungrantedEnds = endsSaid().slice(ungrantedFrom).map((l) => `${l.end} ${l.agent}`);
        const ungrantedSaid = passSaid.map((s) => [s.said.state, s.said.streams]);
        const left = [!(await uNamed.read(30)).ended, !(await uKey.read(30)).ended, passStreams.count, passStreams.ungranted()];
        const onceMore = await pass.run();
        assert(kept.length === 0 && ungrantedRun.ended === 2 && uNoneEnd.ended && uBadEnd.ended && closings(uNoneEnd.text) === 1 && lastFrame(uNoneEnd.text).includes('"id":"listen:unnamed"') && same(ungrantedEnds, [`ungranted ${NAME}`, `ungranted ${NAME}`])
          && same(left, [true, true, 2, 0]) && onceMore.ended === 0 && same(ungrantedSaid, [["ungranted", 2]]) && /^listen pass: 2 listen streams held under a token that names no grant/.test(passSaid[0].line),
          `a stream opened under a token that named no grant is kept while no token naming a grant has been traded, while one was traded only before it was opened, and while its own token is still good, and once the stop's drain has ended; once its token has lapsed and one has been traded since, it is ended with its frame, recorded \`ungranted\`, a stream that names a grant and a key's kept; and one line says such streams are held, once (${JSON.stringify(kept)}; ${JSON.stringify(ungrantedRun)}; ${JSON.stringify(ungrantedEnds)}; ${left}; ${JSON.stringify(ungrantedSaid)})`);
        // …and a pass with no second question says and ends nothing of them, and lists no grant.
        [tradedNamed, skew] = [null, 0];
        const uAgain = await opening({ token: ungrantedToken }, "listen:unnamed-again");
        // Its token lapsed and a token that names a grant traded since: what would end it, on a pass with the second question.
        [tradedNamed, skew] = [Date.now() + 1_000, lapse];
        passSaid.length = 0;
        const listedWithout = passStreams.listed;
        const without = passOver({ grants: null });
        onList.add(G3);
        routeSaw.length = 0;
        const withoutRun = await without.run();
        [tradedNamed, skew] = [null, 0];
        assert(same(withoutRun, { asked: 1, answered: 1, ended: 0 }) && passSaid.length === 0 && routeSaw.length === 0 && passStreams.count === 3 && passStreams.listed === listedWithout,
          `a pass with no second question, as on a server that trades no token, asks the authorization server nothing, says nothing of a stream that names no grant and ends none, its token lapsed and a token that names a grant traded since, and leaves what is listed as it was (${JSON.stringify(withoutRun)}; ${passSaid.length} line(s); ${passStreams.count} open)`);
        // A pass that throws while its second question is still out must not end the server: the timer says a pass
        // that failed and makes the next, and what the second question threw meanwhile is no rejection left unhandled.
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => void unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        const faultyStreams = {
          ...createListenStreams(true),
          grants: (): string[] => { throw new SyntaxError("the second question's own fault"); },
          unasked: (): number => { throw new RangeError("the first question's own fault"); },
        };
        const bothThrew = await createListenPass({ streams: faultyStreams, rest: tokenRest, stopped: () => false, warn: () => {}, grants: asker }).run().then(() => null, (err: unknown) => (err as Error).name);
        const secondThrew = await createListenPass({ streams: { ...faultyStreams, unasked: () => 0 }, rest: tokenRest, stopped: () => false, warn: () => {}, grants: asker }).run().then(() => null, (err: unknown) => (err as Error).name);
        // A rejection nothing handles is reported once its turn's microtasks are done: well within these.
        for (let turn = 0; turn < 3; turn++) await new Promise((done) => setTimeout(done, 10));
        process.off("unhandledRejection", onUnhandled);
        assert(bothThrew === "RangeError" && secondThrew === "SyntaxError" && unhandled.length === 0,
          `a pass that throws while its second question is out throws its own fault and leaves no rejection unhandled, and a second question that throws by itself is the pass's fault (${bothThrew}; ${secondThrew}; ${unhandled.length} unhandled: ${unhandled.map((r) => (r as Error)?.name).join(", ")})`);
        onList.clear();
        for (const s of [uNamed, uKey, uAgain]) await s.close();
        await until(() => passStreams.count === 0);

        // ── Since the first review: rules the pages state that no row held (each by a mutant of a reader's that passed). ──
        // The order of ends in one pass, pair by pair: each stream has two reasons to be ended, and the earlier names its end.
        skew = 0;
        pass = passOver();
        passSaid.length = 0;
        const [NAME_X, NAME_Y] = ["oauth:operator+connector-x", "oauth:operator+connector-y"];
        const inOrder = [
          await opening({ token: g1 }, "listen:listed-and-ordered"),
          await opening({ token: await tokenOf({ client_id: "connector-x", jti: "the order of ends, x" }) }, "listen:revoked-and-ungranted"),
          await opening({ token: await tokenOf({ client_id: "connector-y", jti: "the order of ends, y" }) }, "listen:ordered-and-ungranted"),
        ];
        const inOrderOpenedBy = Date.now();
        onList.add(G1);
        // Each order made an hour ahead, as the pass's own rows make theirs: its age is nought, and every stream held is before it.
        ordersNow.set(NAME, { id: "0d0e0f00-0000-4000-8000-0000000000f1", madeAt: Date.now() + 3_600_000 });
        ordersNow.set(NAME_Y, { id: "0d0e0f00-0000-4000-8000-0000000000f2", madeAt: Date.now() + 3_600_000 });
        revokedNow.add(subjectHash(ISSUER, "operator", "connector-x"));
        [tradedNamed, skew] = [inOrderOpenedBy + 1_000, lapse];
        const inOrderFrom = endsSaid().length;
        const inOrderRun = await pass.run();
        revokedNow.clear();
        ordersNow.clear();
        onList.clear();
        for (const s of inOrder) await s.read(500);
        const inOrderEnds = endsSaid().slice(inOrderFrom).map((l) => `${l.end} ${l.agent}`).sort();
        [tradedNamed, skew] = [null, 0];
        assert(inOrderRun.ended === 3 && same(inOrderEnds, [`grant_ended ${NAME}`, `ordered ${NAME_Y}`, `revoked ${NAME_X}`]) && passStreams.count === 0,
          `the ends of one pass come in an order, and the first reason names a stream's end: a listed grant's before an order's, a revoked caller's before a token that named no grant, and an order's before such a token (${JSON.stringify(inOrderRun)}; ${JSON.stringify(inOrderEnds)}; ${passStreams.count} open)`);

        // The two questions are asked side by side: each is sent before the other is answered.
        const sideEvents: string[] = [];
        const slowRest = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => {
          if ((args[0] as string) !== "callers_standing") return tokenRest.call(...args);
          sideEvents.push("the first sent");
          const answered = await tokenRest.call(...args);
          sideEvents.push("the first answered");
          return answered;
        } } as typeof tokenRest;
        const sideStream = await opening({ token: g2 }, "listen:side");
        // Each sending is in the pass's first turn, before any answer can come: the row waits on nothing, and its pass
        // has five seconds where `passOver` gives two, so a stall of the loop fails nothing here.
        pass = passOver({ rest: slowRest, deadlineMs: 5_000 });
        oddly = async (req) => {
          sideEvents.push("the second sent");
          const answered = await fetch(req);
          sideEvents.push("the second answered");
          return answered;
        };
        const sideRun = await pass.run();
        oddly = null;
        const at = (event: string) => sideEvents.indexOf(event);
        assert(same(sideRun, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 1 } }) && sideEvents.length === 4 && at("the second sent") < at("the first answered") && at("the first sent") < at("the second answered"),
          `the two questions are asked side by side: the second is sent before the first is answered, and the first before the second is (${JSON.stringify(sideEvents)})`);
        await sideStream.close();
        await until(() => passStreams.count === 0);

        // A stream that names a grant, held for a caller the REST core's whoami gave no digest for: the REST core is
        // asked nothing, and the second question is asked, answered, unanswered and answered again all the same.
        const bareStreams = createListenStreams(true, 4, 4);
        const bareApp = createMcpApp({ rest: undigested, edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: () => {}, listen: bareStreams, stop: passStop });
        const bareSaid: Said[] = [];
        const barePass = createListenPass({ streams: bareStreams, rest: undigested, stopped: () => passStop.drainEnded, warn: (line, said) => void bareSaid.push({ line, said }), deadlineMs: 2_000, now: passNow, grants: asker, grantedAt: () => null });
        const bare1 = await listenUnder(bareApp, { token: g1 }, "listen:bare1");
        await bare1.read(50);
        const bareHeld = [bareStreams.held().length, bareStreams.grants().length];
        const registryAskedBefore = registryAsked;
        onList.add(G1);
        const bareRun = await barePass.run();
        const bare1End = await bare1.read(500);
        const bare2 = await listenUnder(bareApp, { token: g2 }, "listen:bare2");
        await bare2.read(50);
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const bareAway = [await barePass.run(), await barePass.run()];
        oddly = null;
        const bareBack = await barePass.run();
        const bareStates = bareSaid.map((s) => s.said.state);
        const registryAskedSince = registryAsked - registryAskedBefore;
        await bare2.close();
        await until(() => bareStreams.count === 0);
        onList.clear();
        assert(same(bareHeld, [0, 1]) && same(bareRun, { asked: 0, answered: 0, ended: 1, grants: { asked: 1, answered: 1 } }) && bare1End.ended && closings(bare1End.text) === 1 && lastFrame(bare1End.text).includes('"id":"listen:bare1"')
          && bareAway.every((ran) => same(ran, { asked: 0, answered: 0, ended: 0, grants: { asked: 1, answered: 0 } })) && same(bareBack, { asked: 0, answered: 0, ended: 0, grants: { asked: 1, answered: 1 } })
          && same(bareStates, ["unasked", "grant_listed", "grants_unanswered", "grants_answered"]) && registryAskedSince === 0,
          `with no caller the REST core can be asked of, a stream that names a grant has the second question asked all the same: a listed grant's stream ended with its frame and counted, a time with no answer said as it begins and as it ends, and the REST core asked nothing throughout, that time open or not (${JSON.stringify(bareHeld)}; ${JSON.stringify(bareRun)}; ${JSON.stringify(bareAway)}; ${JSON.stringify(bareBack)}; ${JSON.stringify(bareStates)}; ${registryAskedSince} request(s) of the REST core)`);
        // …and the other way: while the REST core gives no answer and no stream names a grant, the authorization server is asked nothing.
        const keyOnly = await opening({ key: "write-raw" }, "listen:key-only");
        pass = passOver({ rest: awayRest });
        passSaid.length = 0;
        routeSaw.length = 0;
        const restAway = [await pass.run(), await pass.run()];
        await keyOnly.close();
        await until(() => passStreams.count === 0);
        restAway.push(await pass.run());
        assert(restAway.every((ran) => same(ran, { asked: 1, answered: 0, ended: 0, grants: { asked: 0, answered: 0 } })) && routeSaw.length === 0 && same(statesSaid(), ["unanswered"]),
          `while the REST core gives no answer, a stream held or none, the authorization server is asked nothing where no stream names a grant: the one question's time with no answer is not the other's (${JSON.stringify(restAway)}; ${routeSaw.length} question(s); ${JSON.stringify(statesSaid())})`);

        // A question in three requests: the first has no answer within its own deadline, the second is refused, and the
        // third is asked all the same, within a deadline of its own, and answered.
        pass = passOver({ grantsARequest: 1, deadlineMs: 300 });
        passSaid.length = 0;
        const three = [await opening({ token: g1 }, "listen:three1"), await opening({ token: g2 }, "listen:three2"), await opening({ token: g3 }, "listen:three3")];
        for (const g of [G1, G2, G3]) onList.add(g);
        const threeAsked: string[][] = [];
        oddly = async (req) => {
          threeAsked.push(((await req.clone().json()) as { digests: string[] }).digests);
          if (threeAsked.length === 1) return new Promise<Response>((_, fail) => req.signal.addEventListener("abort", () => fail(req.signal.reason)));
          if (threeAsked.length === 2) return json({ error: "invalid_client" }, 401);
          return fetch(req);
        };
        const threeRun = (await backInTime(pass.run())) ?? { asked: 0, answered: 0, ended: 0, grants: { asked: -1, answered: -1 } };
        oddly = null;
        const threeSaid = passSaid.filter((s) => s.said.state !== "grant_listed").map((s) => [s.said.state, s.said.requests, s.said.unanswered, s.said.cause, /in 2 of its 3 requests \(no answer within 0\.3 s\)/.test(s.line)]);
        const threeListed = [G1, G2, G3].filter((g) => passStreams.listed(g));
        const threeListedSaid = passSaid.filter((s) => s.said.state === "grant_listed").map((s) => [s.said.grant, s.said.streams]);
        onList.clear();
        assert(same(threeRun.grants, { asked: 3, answered: 1 }) && threeRun.ended === 1 && threeAsked.length === 3 && threeAsked.every((q) => q.length === 1) && same(threeListed, threeAsked[2]) && passStreams.count === 2
          && same(threeSaid, [["grants_unanswered", 3, 2, "no answer within 0.3 s", true]]) && same(threeListedSaid, [[threeAsked[2]?.[0], 1]]) && passSaid.length === 2,
          `a question in three requests, the first with no answer within its deadline and the second refused: the third is asked all the same, with a deadline of its own, its grant's stream ended and its grant alone said as listed, and the line names the first cause met, for two of three (${JSON.stringify(threeRun)}; ${JSON.stringify(threeSaid)}; ${threeAsked.length} asked; ${passStreams.count} open)`);
        for (const s of three) await s.close();
        await until(() => passStreams.count === 0);

        // The lapse is the token's own `exp`, to the millisecond; and a stream opened in the very millisecond of the trade is kept.
        const shortExp = Math.floor(Date.now() / 1000) + 120;
        const shortLived = await opening({ token: await tokenOf({ jti: "a shorter life", exp: shortExp }) }, "listen:short");
        const tradedSince = Date.now() + 1_000;
        const atLapse = [passStreams.endUngranted(tradedSince, shortExp * 1000 - 1), passStreams.endUngranted(tradedSince, shortExp * 1000)];
        const shortEnd = await shortLived.read(500);
        const clockWas = Date.now;
        const fixedAt = clockWas();
        Date.now = () => fixedAt;
        let openedAtFixed: Awaited<ReturnType<typeof opening>>;
        try {
          openedAtFixed = await opening({ token: ungrantedToken }, "listen:fixed");
        } finally {
          Date.now = clockWas;
        }
        const longAfter = fixedAt + 3_600_000;
        const atTrade = [passStreams.endUngranted(fixedAt - 1, longAfter), passStreams.endUngranted(fixedAt, longAfter), passStreams.endUngranted(fixedAt + 1, longAfter)];
        const fixedEnd = await openedAtFixed.read(500);
        assert(same(atLapse, [0, 1]) && shortEnd.ended && same(atTrade, [0, 0, 1]) && fixedEnd.ended && passStreams.count === 0,
          `a token's lapse is its own \`exp\`: a stream under a token of two minutes is kept a millisecond before it and ended at it; and a stream is kept where the last trade was before its opening or in its very millisecond, and ended where it was a millisecond after (${atLapse}; ${atTrade})`);

        // The line for streams that name no grant: for one stream, in the singular; and said again once such a stream is held anew.
        pass = passOver();
        passSaid.length = 0;
        const lone = await opening({ token: ungrantedToken }, "listen:lone");
        await pass.run();
        await pass.run();
        await lone.close();
        await until(() => passStreams.count === 0);
        await pass.run();
        const loneAgain = await opening({ token: ungrantedToken }, "listen:lone-again");
        await pass.run();
        const loneLines = passSaid.filter((s) => s.said.state === "ungranted").map((s) => s.line);
        await loneAgain.close();
        await until(() => passStreams.count === 0);
        assert(passSaid.length === 2 && loneLines.length === 2 && loneLines.every((line) => /^listen pass: 1 listen stream held under a token that names no grant, as an authorization server built before SMD-4493's claim issues \(rebuild `auth`, where it is still such a build\): no grant's end reaches it; each is ended once its token has lapsed, where a token that names a grant has been traded since it was opened, and until then an operator's order can end one$/.test(line)),
          `the line for streams held under a token that names no grant is written once for as long as any is held, of one stream in the singular, and again once such a stream is held anew (${passSaid.length} line(s): ${JSON.stringify(loneLines.map((line) => line.slice(0, 60)))})`);

        // The bound on the grants remembered, as it comes: 1,024, the first told forgotten first.
        const toldInTurn = Array.from({ length: 5 }, (_, batch) => Array.from({ length: ENDED_GRANTS_MAX }, (_, i) => grantDigest(`the bound, batch ${batch}, grant ${i}`)));
        let namedNow: string[] = [];
        const boundStreams = { ...createListenStreams(true), grants: () => namedNow };
        const boundAsked: number[] = [];
        const boundPass = createListenPass({ streams: boundStreams, rest: tokenRest, stopped: () => false, warn: () => {}, now: passNow,
          grants: async (digests) => { boundAsked.push(digests.length); return { status: 200, body: { grants: digests.map((digest) => ({ digest, listed: true })) } }; } });
        for (const batch of toldInTurn) {
          namedNow = batch;
          await boundPass.run();
        }
        const boundKept = toldInTurn.map((batch) => batch.filter((grant) => boundStreams.listed(grant)).length);
        assert(same(boundAsked, [256, 256, 256, 256, 256]) && same(boundKept, [0, 256, 256, 256, 256]) && LISTED_GRANTS_REMEMBERED === 1024,
          `as it comes the pass remembers 1,024 listed grants: of 1,280 told in five passes, each in one request, the first 256 are forgotten and the rest known (${boundAsked}; ${boundKept})`);

        // The asker's credentials are form-urlencoded, each half, as the listener reads them; and a redirect is not followed.
        const oddSecret = "s3cret:with+symbols and 100%";
        const oddSaw: string[][] = [];
        const oddListener = adminListener({
          admitted: { gui: { gui: "gui-secret" }, exchange: { mcp: oddSecret } },
          failures: new WindowLimit(20, 900_000),
          store: { grants: () => ({ grants: [], more: false }), dropGrant: () => null, listed: (digests) => { oddSaw.push(digests); return []; } },
          revoked: () => {},
          log: () => {},
        });
        const oddServer = http.createServer((req, res) => {
          if (req.url === "/elsewhere") {
            res.writeHead(307, { location: ENDED_PATH });
            res.end();
            return;
          }
          void Promise.resolve(oddListener(req, res)).catch(() => { res.writeHead(500); res.end(); });
        });
        await new Promise<void>((done) => oddServer.listen(0, "127.0.0.1", done));
        const oddBase = `http://127.0.0.1:${(oddServer.address() as { port: number }).port}`;
        try {
          const encoded = await createGrantsAsker({ clientId: "mcp", secret: oddSecret }, { url: `${oddBase}${ENDED_PATH}` })([G1], within());
          const oddSawBefore = oddSaw.length;
          const redirected = await createGrantsAsker({ clientId: "mcp", secret: oddSecret }, { url: `${oddBase}/elsewhere` })([G1], within());
          assert(encoded.status === 200 && same(listedOf([G1], encoded.body), [false]) && oddSawBefore === 1 && redirected.status === 307 && oddSaw.length === oddSawBefore,
            `a secret of symbols is admitted by the authorization server's listener, each half of the credentials form-urlencoded as it reads them; and a redirect is not followed, the question and its credentials sent nowhere else (${encoded.status}; ${redirected.status}; the list read ${oddSaw.length} time(s))`);
        } finally {
          oddServer.closeAllConnections();
          await new Promise<void>((done) => oddServer.close(() => done()));
        }

        // ── Since the second review: more that no row held (each by a mutant of a reader's that passed). ──
        // The two questions stand apart past the first pass of a time with no answer too.
        pass = passOver();
        passSaid.length = 0;
        const apartLater = await opening({ token: g2 }, "listen:apart-later");
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const grantsAwayRuns = [await pass.run()];
        revokedNow.add(subjectHash(ISSUER, "operator", "connector-w"));
        grantsAwayRuns.push(await pass.run());
        revokedNow.clear();
        oddly = null;
        const apartLaterEnd = await apartLater.read(500);
        const apartLater2 = await opening({ token: g1 }, "listen:apart-later-2");
        pass = passOver({ rest: awayRest });
        const restAwayRuns = [await pass.run()];
        onList.add(G1);
        restAwayRuns.push(await pass.run());
        onList.clear();
        const apartLater2End = await apartLater2.read(500);
        assert(same(grantsAwayRuns, [{ asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 0 } }, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 0 } }]) && apartLaterEnd.ended
          && same(restAwayRuns, [{ asked: 1, answered: 0, ended: 0, grants: { asked: 1, answered: 1 } }, { asked: 1, answered: 0, ended: 1, grants: { asked: 1, answered: 1 } }]) && apartLater2End.ended && passStreams.count === 0,
          `the two questions stand apart at every pass of a time with no answer, and not at its first alone: a caller revoked while the authorization server has given none for a pass has its stream ended at the next, and a grant listed while the REST core has given none is asked of and its stream ended (${JSON.stringify(grantsAwayRuns)}; ${JSON.stringify(restAwayRuns)})`);

        // Both questions unanswered in one pass: each says so, and each says when it is answered again.
        const bothAway = await opening({ token: g2 }, "listen:both-away");
        let restIsAway = true;
        const awayForNow = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => (restIsAway && (args[0] as string) === "callers_standing" ? { status: 503, body: { code: "STORE_UNAVAILABLE" } } : tokenRest.call(...args)) } as typeof tokenRest;
        pass = passOver({ rest: awayForNow });
        passSaid.length = 0;
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const bothAwayRuns = [await pass.run(), await pass.run()];
        [oddly, restIsAway] = [null, false];
        const bothBack = await pass.run();
        assert(bothAwayRuns.every((ran) => same(ran, { asked: 1, answered: 0, ended: 0, grants: { asked: 1, answered: 0 } })) && same(bothBack, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 1 } })
          && same(statesSaid(), ["grants_unanswered", "unanswered", "grants_answered", "answered"]),
          `both questions unanswered in one pass are two times with no answer, each said as it begins and as it ends, and neither's line stands for the other's (${JSON.stringify(statesSaid())}; ${JSON.stringify(bothAwayRuns)}; ${JSON.stringify(bothBack)})`);

        // A stream whose token named no grant is ended while the second question has no answer: its end waits on no answer of it.
        const ungrantedAway = await opening({ token: ungrantedToken }, "listen:ungranted-away");
        pass = passOver();
        passSaid.length = 0;
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        [tradedNamed, skew] = [Date.now() + 1_000, lapse];
        const ungrantedAwayFrom = endsSaid().length;
        const ungrantedAwayRun = await pass.run();
        oddly = null;
        [tradedNamed, skew] = [null, 0];
        const ungrantedAwayEnd = await ungrantedAway.read(500);
        assert(same(ungrantedAwayRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 0 } }) && ungrantedAwayEnd.ended && same(endsSaid().slice(ungrantedAwayFrom).map((l) => l.end), ["ungranted"])
          && same(statesSaid(), ["ungranted", "grants_unanswered"]) && passStreams.count === 1,
          `a stream whose token named no grant is ended, its token lapsed and a token that names a grant traded since, in a pass whose second question has no answer: that end is of no answer of the authorization server's (${JSON.stringify(ungrantedAwayRun)}; ${JSON.stringify(statesSaid())})`);

        // The second question unanswered as the stop's drain ends: nothing is said or kept of that pass.
        pass = passOver();
        passSaid.length = 0;
        oddly = () => { passStop.drainEnded = true; return json({ error: "temporarily_unavailable" }, 503); };
        const stoppedAway = await pass.run();
        oddly = null;
        passStop.drainEnded = false;
        const afterStoppedAway = await pass.run();
        assert(same(stoppedAway, { asked: 1, answered: 1, ended: 0, grants: { asked: 1, answered: 0 } }) && same(afterStoppedAway.grants, { asked: 1, answered: 1 }) && passSaid.length === 0,
          `a second question unanswered as the stop's drain ends is neither said nor kept: no line then, and none that says it is answered again at a pass after (${JSON.stringify(stoppedAway)}; ${JSON.stringify(afterStoppedAway)}; ${JSON.stringify(statesSaid())})`);
        await bothAway.close();
        await until(() => passStreams.count === 0);

        // A time with no answer, and then no stream held at all, of any caller: the seconds read on, through the pass
        // that asks on with a question of none, until the answer. The first question's gauge reads 0 with no stream
        // held, and this one does not, by the maintainer's choice of 2026-12-15 (SMD-5037; review pass 3: the row of
        // six moments keeps a key caller's stream held throughout, and a reading that is 0 with no stream held
        // passed it).
        const lastHeld = await opening({ token: g2 }, "listen:last-held");
        pass = passOver();
        passSaid.length = 0;
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const lastAway = await pass.run();
        skew += 30_000;
        await lastHeld.close();
        await until(() => passStreams.count === 0);
        const noneHeld = [passStreams.count, passStreams.granted(), pass.grantsUnansweredS()];
        const noneSeen = await grantsOnRoute();
        const noneAskedOn = await pass.run();
        skew += 30_000;
        const noneStill = pass.grantsUnansweredS();
        oddly = null;
        const noneAnswered = await pass.run();
        const noneAfter = pass.grantsUnansweredS();
        const noneAnsweredSeen = await grantsOnRoute();
        skew = 0;
        assert(same(lastAway.grants, { asked: 1, answered: 0 }) && same(noneHeld.slice(0, 2), [0, 0]) && noneHeld[2] >= 30 && noneHeld[2] <= 33
          && noneAskedOn.asked === 0 && same(noneAskedOn.grants, { asked: 1, answered: 0 }) && noneStill >= 60 && noneStill <= 66 && same(noneAnswered.grants, { asked: 1, answered: 1 }) && noneAfter === 0
          && noneSeen?.answered === null && typeof noneSeen.unanswered_since === "string" && noneAnsweredSeen?.unanswered_since === null && typeof noneAnsweredSeen.answered === "string"
          && same(statesSaid(), ["grants_unanswered", "grants_answered"]),
          `with no stream held at all, of any caller, a time with no answer reads on by the second question's seconds, 30 and then 60 of the row's clock, through a pass that asks the REST core nothing and the authorization server a question of none; and reads 0 once that is answered; keyed /health says since when with none held, and no time open once it is answered (${JSON.stringify(noneHeld)}; ${JSON.stringify([noneSeen, noneAnsweredSeen])}; ${JSON.stringify(noneAskedOn)}; ${noneStill} s; ${JSON.stringify(noneAnswered)}; ${noneAfter}; ${JSON.stringify(statesSaid())})`);

        // ── Since the third review: more that no row held (each by a mutant of a reader's that passed). ──
        // A stream whose token named no grant, ended in a pass that asks the authorization server nothing, no stream
        // naming a grant: the ordinary case after a rebuild. And what holds before its client has read that end.
        pass = passOver();
        passSaid.length = 0;
        routeSaw.length = 0;
        const [soleUngranted, soleKey] = [await opening({ token: ungrantedToken }, "listen:sole-ungranted"), await opening({ key: "write-raw" }, "listen:sole-key")];
        [tradedNamed, skew] = [Date.now() + 1_000, lapse];
        const soleRun = await pass.run();
        // Read before the client reads its stream's end: the place is back and the stream no longer held, and a second end ends nothing.
        const soleAtOnce = [passStreams.count, passStreams.ungranted(), passStreams.endUngranted(Date.now() + 2_000, Date.now() + lapse)];
        [tradedNamed, skew] = [null, 0];
        const soleEnd = await soleUngranted.read(500);
        const soleKeyHeld = !(await soleKey.read(30)).ended;
        await soleKey.close();
        await until(() => passStreams.count === 0);
        assert(same(soleRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 0, answered: 0 } }) && routeSaw.length === 0 && same(soleAtOnce, [1, 0, 0]) && soleEnd.ended && closings(soleEnd.text) === 1 && soleKeyHeld,
          `a stream whose token named no grant is ended where no stream names a grant and the authorization server is asked nothing; and before its client has read that end its place is back, it is no longer among those held, and a second end ends nothing (${JSON.stringify(soleRun)}; ${routeSaw.length} question(s); ${soleAtOnce})`);

        // A pass that takes time, by the clock: what it keeps, ends and says is counted from where the clock stands as
        // it does so, and not from the pass's start. The second pass's answer takes 40 s, and a token lapses in them.
        const slowExp = Math.floor(Date.now() / 1000) + 600;
        const slowUngranted = await opening({ token: await tokenOf({ jti: "a slow pass", exp: slowExp }) }, "listen:slow-ungranted");
        pass = passOver();
        passSaid.length = 0;
        const slowListed = await opening({ token: g1 }, "listen:slow-listed");
        // The second pass begins 20 s before the lapse, and the first 100 s before that.
        const slowStartsAt = slowExp * 1000 - Date.now() - 20_000;
        skew = slowStartsAt - 100_000;
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        const slowFirst = await pass.run();
        skew = slowStartsAt;
        onList.add(G1);
        tradedNamed = Date.now() + 1_000;
        oddly = (req) => { skew += 40_000; return fetch(req); };
        const slowFrom = endsSaid().length;
        const slowSecond = await pass.run();
        oddly = null;
        onList.clear();
        tradedNamed = null;
        const slowEnds = endsSaid().slice(slowFrom).map((l) => l.end).sort();
        const slowAfterS = Number(passSaid.find((s) => s.said.state === "grants_answered")?.said.after_s);
        skew += LISTED_GRANT_REMEMBERED_MS - 10_000;
        const slowStillListed = passStreams.listed(G1);
        skew += 20_000;
        const slowForgotten = !passStreams.listed(G1);
        for (const s of [slowUngranted, slowListed]) await s.read(500);
        skew = 0;
        assert(slowFirst.ended === 0 && same(slowSecond, { asked: 1, answered: 1, ended: 2, grants: { asked: 1, answered: 1 } }) && same(slowEnds, ["grant_ended", "ungranted"]) && slowAfterS >= 140 && slowAfterS <= 142
          && slowStillListed && slowForgotten && same(statesSaid(), ["ungranted", "grants_unanswered", "grant_listed", "grants_answered"]) && passStreams.count === 0,
          `a pass whose answer takes 40 s by the clock: a token that lapses in them is lapsed for it, a grant it is told of is remembered 660 s from the telling, and the time with no answer is counted to where the clock then stands (${JSON.stringify(slowSecond)}; ${JSON.stringify(slowEnds)}; ${slowAfterS} s; still listed 650 s on ${slowStillListed}, forgotten 670 s on ${slowForgotten})`);

        // ── Since the fourth review: what a line-by-line sweep of the pass still found unheld. ──
        // A stream held under a grant already known as listed, beside one under a grant not yet asked of: ended at
        // that pass, the authorization server asked of the other alone.
        pass = passOver();
        passSaid.length = 0;
        const knownFirst = await opening({ token: g2 }, "listen:known-first");
        onList.add(G2);
        const knownTold = await pass.run();
        await knownFirst.read(500);
        const listedIs = passStreams.listed;
        passStreams.listed = () => false;
        const slippedBeside = await opening({ token: g2 }, "listen:slipped-beside");
        passStreams.listed = listedIs;
        const besideIt = await opening({ token: g3 }, "listen:beside");
        routeSaw.length = 0;
        const besideRun = await pass.run();
        const besideSaw = routeSaw.map((q) => q.join());
        const slippedBesideEnd = await slippedBeside.read(500);
        onList.clear();
        await besideIt.close();
        await until(() => passStreams.count === 0);
        assert(knownTold.ended === 1 && same(besideRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 1 } }) && same(besideSaw, [G3]) && slippedBesideEnd.ended && closings(slippedBesideEnd.text) === 1,
          `a stream held under a grant already known as listed is ended in a pass that asks of another grant too, the authorization server asked of that other alone (${JSON.stringify(besideRun)}; asked of ${besideSaw.length} question(s))`);

        // A clock set back between the pass that first had no answer and the one that has one: the time said is nought, and never less.
        const clockBack = await opening({ token: g3 }, "listen:clock-back");
        pass = passOver();
        passSaid.length = 0;
        skew = 200_000;
        oddly = () => json({ error: "temporarily_unavailable" }, 503);
        await pass.run();
        oddly = null;
        skew = 0;
        await pass.run();
        const backSaid = passSaid.filter((s) => s.said.state === "grants_answered").map((s) => [s.said.after_s, s.line]);
        await clockBack.close();
        await until(() => passStreams.count === 0);
        assert(same(backSaid, [[0, "listen pass: the authorization server says again which grants have ended, 0 s after it first did not"]]),
          `a clock set back 200 s between the pass that first had no answer and the one that has one: the time said since is nought, and never less (${JSON.stringify(backSaid)})`);

        // A grant told a second time, once its first telling has lapsed, is the grant told last: at the bound it is
        // the one told longest ago that is forgotten, and not it.
        const [toldA, toldB, toldC] = ["a", "b", "c"].map((name) => grantDigest(`a grant told again, ${name}`));
        let toldNow: string[] = [];
        const toldStreams = { ...createListenStreams(true), grants: () => toldNow };
        const toldPass = createListenPass({ streams: toldStreams, rest: tokenRest, stopped: () => false, warn: () => {}, now: passNow, grantsRemembered: 2,
          grants: async (digests) => ({ status: 200, body: { grants: digests.map((digest) => ({ digest, listed: true })) } }) });
        skew = 0;
        // A at nought; B 300 s on; A again 661 s on, its first telling lapsed and B's not; C a second after.
        for (const [later, grant] of [[0, toldA], [300_000, toldB], [361_000, toldA], [1_000, toldC]] as const) {
          skew += later;
          toldNow = [grant];
          await toldPass.run();
        }
        const toldKnown = [toldA, toldB, toldC].map((grant) => toldStreams.listed(grant));
        skew = 0;
        assert(same(toldKnown, [true, false, true]),
          `where two listed grants are remembered, one told again after its first telling lapsed is the grant told last: a third told then forgets the other, told longest ago, and not it (${toldKnown})`);

        // ── Since the maintainer's answer of 2026-12-10: the line for a grant told as listed. ──
        // Once for each grant told at a pass, every stream ended for it counted, two under one grant as two.
        pass = passOver();
        passSaid.length = 0;
        // The grants are told in the order their streams were opened, which is here neither digest order nor its
        // reverse: the middle digest first, then the greatest, then the least. The lines come in the order told.
        const byDigest = [G1, G2, G3].sort();
        const toldOrder = [byDigest[1], byDigest[2], byDigest[0]];
        const tokensOf: Record<string, string[]> = { [G1]: [g1, g1Again], [G2]: [g2], [G3]: [g3] };
        const listedTogether: Awaited<ReturnType<typeof opening>>[] = [];
        for (const g of toldOrder) for (const token of tokensOf[g]) listedTogether.push(await opening({ token }, `listen:together-${listedTogether.length}`));
        for (const g of [G1, G2, G3]) onList.add(g);
        const togetherRun = await pass.run();
        for (const s of listedTogether) await s.read(500);
        const togetherSaid = Object.fromEntries(passSaid.map((s) => [String(s.said.grant), [s.said.state, s.said.streams, s.line]]));
        const togetherOrder = passSaid.map((s) => s.said.grant);
        const togetherAfter = await pass.run();
        onList.clear();
        assert(togetherRun.ended === 4 && togetherAfter.ended === 0 && passSaid.length === 3 && passStreams.count === 0 && same(togetherOrder, toldOrder)
          && same(togetherSaid[G1], ["grant_listed", 2, `listen pass: the authorization server lists grant ${G1} as ended: 2 listen streams ended for it`])
          && same(togetherSaid[G2], ["grant_listed", 1, `listen pass: the authorization server lists grant ${G2} as ended: 1 listen stream ended for it`])
          && same(togetherSaid[G3], ["grant_listed", 1, `listen pass: the authorization server lists grant ${G3} as ended: 1 listen stream ended for it`]),
          `a grant told as listed is said in one line at that pass, by its whole digest, with the streams ended for it, two under one grant counted as two and each other grant's apart, three grants told at one pass in three lines, in the order told and not their digests'; and nothing more is said of any at the pass after (${JSON.stringify(togetherRun)}; ${passSaid.length} line(s); ${JSON.stringify(Object.values(togetherSaid).map((v) => [v[0], v[1]]))}; told ${toldOrder.map((g) => byDigest.indexOf(g))}, said ${togetherOrder.map((g) => byDigest.indexOf(String(g)))})`);

        // ── Since the fifth review. ──
        // A line that cannot be written leaves no stream held that its pass would have ended: every end of a pass,
        // the last of them among them, is made before the first line for a listed grant is written.
        const unwritable = passOver({ warn: (line, said) => { if (said.state === "grant_listed") throw new Error("a line that cannot be written"); passSaid.push({ line, said }); } });
        passSaid.length = 0;
        const unwritten = [await opening({ token: g1 }, "listen:unwritten-a"), await opening({ token: g2 }, "listen:unwritten-b"), await opening({ token: ungrantedToken }, "listen:unwritten-c")];
        for (const g of [G1, G2]) onList.add(g);
        [tradedNamed, skew] = [Date.now() + 1_000, 601_000];
        const unwrittenFrom = endsSaid().length;
        const unwrittenThrew = await unwritable.run().then(() => null, (thrown: unknown) => thrown);
        [tradedNamed, skew] = [null, 0];
        for (const s of unwritten) await s.read(500);
        const unwrittenEnds = endsSaid().slice(unwrittenFrom).map((l) => l.end);
        onList.clear();
        assert(unwrittenThrew instanceof Error && same(unwrittenEnds, ["grant_ended", "grant_ended", "ungranted"]) && passStreams.count === 0 && passStreams.listed(G1) && passStreams.listed(G2),
          `where the line for a listed grant cannot be written, the pass fails with every end it had to make already made: each listed grant's stream, and after them a stream whose token named no grant (${unwrittenThrew instanceof Error ? unwrittenThrew.message : String(unwrittenThrew)}; ${JSON.stringify(unwrittenEnds)}; ${passStreams.count} open)`);

        // ── Since the sixth review. ──
        // Nought for a grant whose one stream its client closed while the question was out, and the line of the
        // grant told after it all the same, in the order told.
        pass = passOver();
        passSaid.length = 0;
        const [leaving, staying] = [await opening({ token: g1 }, "listen:leaving"), await opening({ token: g2 }, "listen:staying")];
        for (const g of [G1, G2]) onList.add(g);
        oddly = async (req) => {
          await leaving.close();
          await until(() => passStreams.count === 1);
          return fetch(req);
        };
        const leftRun = (await backInTime(pass.run())) ?? { asked: 0, answered: 0, ended: -1 };
        oddly = null;
        await staying.read(500);
        onList.clear();
        const leftSaid = passSaid.map((s) => [s.said.state, s.said.grant, s.said.streams, s.line.replace(/^.* as ended: /, "")]);
        assert(leftRun.ended === 1 && passStreams.count === 0 && passStreams.listed(G1) && passStreams.listed(G2)
          && same(leftSaid, [["grant_listed", G1, 0, "0 listen streams ended for it"], ["grant_listed", G2, 1, "1 listen stream ended for it"]]),
          `a grant whose one stream its client closed while the question was out is said as listed all the same, with nought, and remembered; and the grant told after it has its own line, with its one stream (${JSON.stringify(leftRun)}; ${JSON.stringify(leftSaid.map((s) => [s[0], s[2]]))})`);

        // The REST core answering again in the very pass that lists a grant: the grant's line, then that one.
        let coreAway = true;
        const comingBack = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => (coreAway && (args[0] as string) === "callers_standing" ? { status: 503, body: { code: "STORE_UNAVAILABLE" } } : tokenRest.call(...args)) } as typeof tokenRest;
        pass = passOver({ rest: comingBack });
        passSaid.length = 0;
        const backBeside = await opening({ token: g3 }, "listen:back-beside");
        const awayFirst = await pass.run();
        coreAway = false;
        onList.add(G3);
        const backRun = await pass.run();
        await backBeside.read(500);
        onList.clear();
        assert(same(awayFirst, { asked: 1, answered: 0, ended: 0, grants: { asked: 1, answered: 1 } }) && same(backRun, { asked: 1, answered: 1, ended: 1, grants: { asked: 1, answered: 1 } }) && same(statesSaid(), ["unanswered", "grant_listed", "answered"]) && passStreams.count === 0,
          `the REST core answers again in the pass that lists a grant: the grant's stream is ended and its line written, and then the line that says the REST core answers again (${JSON.stringify(awayFirst)}; ${JSON.stringify(backRun)}; ${JSON.stringify(statesSaid())})`);

        // ── Since the seventh review. ──
        // The kinds of line no row above has a pass write while it remembers a grant: the line for streams that
        // name no grant, the two of an operator's orders unread, and the timer's own, of a pass that fails. One pass
        // is told of a grant and remembers it, holds a stream under another, and then writes each.
        let ordersAway = false;
        const ordersUnreadNow = { ...tokenRest, call: async (...args: Parameters<typeof tokenRest.call>) => {
          const answer = await tokenRest.call(...args);
          return ordersAway && (args[0] as string) === "callers_standing" && answer.status === 200 ? { ...answer, body: { ...(answer.body as Record<string, unknown>), ordersRead: false } } : answer;
        } } as typeof tokenRest;
        pass = passOver({ rest: ordersUnreadNow, intervalMs: 20 });
        passSaid.length = 0;
        const [lifeListed, lifeHeld] = [await opening({ token: g1 }, "listen:life-listed"), await opening({ token: g2 }, "listen:life-held")];
        onList.add(G1);
        await pass.run();
        await lifeListed.read(500);
        const lifeUngranted = await opening({ token: ungrantedToken }, "listen:life-ungranted");
        await pass.run();
        ordersAway = true;
        await pass.run();
        ordersAway = false;
        await pass.run();
        // The timer's line: its pass fails, by a fault of this row's making, and the timer says so.
        const grantsWas = passStreams.grants;
        passStreams.grants = () => { throw new Error("a pass's own fault"); };
        pass.start();
        const failedSaid = await until(() => passSaid.some((s) => s.said.state === "failed"));
        pass.stop();
        passStreams.grants = grantsWas;
        onList.clear();
        // A pass the timer began may still be out: the next run is that one, or a sound one, and either is waited on.
        await pass.run().then(() => {}, () => {});
        const lifeSaid = [...new Set(statesSaid())];
        const lifeRemembering = passSaid.length > 0 && everySaid.slice(-passSaid.length).every((s) => s.remembered);
        for (const s of [lifeHeld, lifeUngranted]) await s.close();
        await until(() => passStreams.count === 0);
        assert(failedSaid && same(lifeSaid, ["grant_listed", "ungranted", "orders_unread", "orders_read", "failed"]) && lifeRemembering,
          `one pass, told of a grant and remembering it with a stream held under another, then writes the line for streams that name no grant, the two of an operator's orders unread and read again, and by its timer the line of a pass that failed: each while the grant is remembered (${JSON.stringify(lifeSaid)}; ${passSaid.length} line(s), every one with a grant remembered: ${lifeRemembering})`);

        // No line of a pass but a listed grant's own names a grant, and nothing else these rows could read does:
        // every line every pass of this block wrote, each pass's own view for keyed /health as its run came back,
        // keyed /health whole soon after each run, what the app warned, and what was written to stderr meanwhile,
        // each read for sixteen characters of a digest.
        const namesAGrant = (text: string) => [G1, G2, G3].some((g) => runsOf(g).some((run) => text.includes(run)));
        const listedSaid = everySaid.filter((s) => s.said.state === "grant_listed");
        const otherSaid = [...everySaid, ...bareSaid].filter((s) => s.said.state !== "grant_listed");
        const naming = otherSaid.filter((s) => namesAGrant(JSON.stringify([s.line, s.said])));
        const listingRuns = new Set(listedSaid.map((s) => s.run));
        const besideAListing = [...new Set(everySaid.filter((s) => s.said.state !== "grant_listed" && listingRuns.has(s.run)).map((s) => s.said.state))].sort();
        const whileRemembering = [...new Set(everySaid.filter((s) => s.said.state !== "grant_listed" && s.remembered).map((s) => s.said.state))].sort();
        // The stderr read is shown to read: a line of this row's own is found in it.
        console.warn("test-mcp: a line of the suite's own, to see that what is written to stderr is read");
        const stderrRead = stderrSaid.some((line) => line.includes("a line of the suite's own"));
        restoreConsole();
        const healthsRead = await until(() => healthsReading === 0);
        const [viewsNaming, healthsNaming, warnedNaming, stderrNaming] = [passViews, healthsSaid, appWarned, stderrSaid].map((said) => said.filter(namesAGrant).length);
        assert(naming.length === 0 && viewsNaming === 0 && healthsNaming === 0 && warnedNaming === 0 && stderrNaming === 0 && stderrRead
          && passViews.length >= 80 && passViews.every((view) => view.includes('"unanswered_since"')) && healthsRead && healthsFailed === 0 && healthsSaid.length >= 60 && healthsSaid.every((h) => h.includes('"unanswered_since"'))
          && listedSaid.length >= 15 && listedSaid.every((s) => namesAGrant(s.line) && namesAGrant(JSON.stringify(s.said)))
          && ["answered", "grants_answered", "grants_unanswered", "unanswered"].every((state) => besideAListing.includes(state))
          && ["answered", "failed", "grants_answered", "grants_unanswered", "orders_read", "orders_unread", "unanswered", "ungranted"].every((state) => whileRemembering.includes(state)) && otherSaid.some((s) => s.said.state === "unasked"),
          `no line of a pass but a listed grant's own names a grant, and nothing else read here does: of every line the passes of these rows wrote, of each pass's own view for keyed /health as its run came back, of keyed /health whole soon after, of what the app warned and of what was written to stderr, none has sixteen characters of a digest; every kind of line was written by a pass that remembered a grant, the one for callers with no digest aside, and four of them in passes that listed one; and each listed grant's line and record have it (${otherSaid.length} other line(s), ${naming.length} naming: ${JSON.stringify(naming.map((s) => s.said.state))}; ${passViews.length} view(s) of at least 80, ${viewsNaming} naming; ${healthsSaid.length} read(s) of keyed /health of at least 60, ${healthsNaming} naming, ${healthsFailed} failed, all back: ${healthsRead}; ${appWarned.length} warning(s) of the app, ${warnedNaming} naming; ${stderrSaid.length} line(s) on stderr, ${stderrNaming} naming, read: ${stderrRead}; ${listedSaid.length} line(s) for a listed grant of at least 15; beside a listing: ${JSON.stringify(besideAListing)}; while a grant is remembered: ${JSON.stringify(whileRemembering)})`);
      } finally {
        restoreConsole();
        oddly = null;
        routeServer.closeAllConnections();
        await new Promise<void>((done) => routeServer.close(() => done()));
      }
    }
    useRequestLog(logBefore);
  }
  calls.length = 0;
  answer = () => ok({ id: "t1", reader: false, tags: {}, chunks: 0, contextFailures: 0, headWindow: null, recapture: null, embeddings: { allowed: true, reason: "allowed" }, chat: { allowed: true, reason: "allowed", base: "http://x/v1" } });
  r = await ask(write, { method: "tools/call", params: { name: "capture_thought", arguments: { content: "a token's thought" } } });
  const p = calls.find((c) => c.name === "capture")?.principal as Principal | undefined;
  assert(p?.name === "oauth:operator+connector-w" && p.scope === "write" && same(p.act, { name: "oauth:mcp" }), `a capture runs at the REST core as the operator through its connector, oauth:operator+connector-w, act the MCP service (${JSON.stringify(p && { name: p.name, scope: p.scope, act: p.act })})`);
  answer = () => ok({});

  // Verify: a read connector and a write connector of the same subject — the read one's calls never carry write.
  const read = await mint({ sub: "operator", scope: "brain:read", aud: `${ORIGIN}/mcp` });
  r = await ask(read);
  assert(same(toolNames(r), [...visibleToolNames({ scope: "read" })].sort()), `a read token of the same subject, the write one cached: a read key's tools (${toolNames(r).length})`);
  calls.length = 0;
  r = await ask(read, { method: "tools/call", params: { name: "capture_thought", arguments: { content: "x" } } });
  const readCapture = (r.body?.result as { isError?: boolean } | undefined)?.isError === true || (r.body?.error !== undefined);
  assert(readCapture && !calls.some((c) => c.name === "capture"), "…and its capture is refused, the core never asked: the cache keys by the token, not the subject");
  const both = await Promise.all([ask(write), ask(read)]);
  assert(same(toolNames(both[0]), [...visibleToolNames({ scope: "write" })].sort()) && same(toolNames(both[1]), [...visibleToolNames({ scope: "read" })].sort()), "…both at once: each its own scope");

  // One trade at a time per token; the entry lives until 5 s before the exchanged token's expiry.
  const fresh = await mint({ sub: "operator", scope: "brain:read", aud: `${ORIGIN}/mcp` });
  trades = 0;
  await Promise.all(Array.from({ length: 10 }, () => ask(fresh)));
  assert(trades === 1, `ten requests at once with a new token: one trade (${trades})`);
  clock += (600 - 6) * 1000;
  await ask(fresh);
  assert(trades === 1, `594 s on: still from the cache (${trades})`);
  // At the entry's `until` exactly, a known moment since the stub's lifetime
  // is fixed: the first instant the entry is gone.
  clock += 1000;
  await ask(fresh);
  assert(trades === 2, `595 s on, at the 5 s margin: traded again (${trades})`);
  clock = Date.now();

  // Refused before any trade, on the claims: expired, another audience, another issuer, more audiences than /mcp, no expiry.
  trades = 0;
  for (const [label, made] of [
    ["expired", mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, exp: Math.floor(Date.now() / 1000) - 5 })],
    ["the REST core's audience", mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/api` })],
    ["another issuer", mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, iss: "https://elsewhere.example.test/auth" })],
    ["an audience list naming /mcp and the REST core", mint({ sub: "operator", scope: "brain:write", aud: [`${ORIGIN}/mcp`, `${ORIGIN}/api`] })],
    ["no expiry", mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, exp: undefined })],
  ] as const) {
    r = await ask(await made);
    assert(r.status === 401 && (r.headers.get("www-authenticate") ?? "").includes('error="invalid_token"') && (r.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`), `${label}: 401 invalid_token naming the document (${r.status} ${r.headers.get("www-authenticate")})`);
  }
  assert(trades === 0, `…none of them traded (${trades})`);
  // The authorization server away: an expired token's refresh cannot finish, so 503, never a 401 that sends the client to an interactive sign-in.
  asUp = false;
  const lapsed = await mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, exp: Math.floor(Date.now() / 1000) - 5 });
  r = await ask(lapsed);
  assert(r.status === 503 && r.headers.get("retry-after") === "30", `an expired token with the authorization server away: 503, retry in 30 s (${r.status} ${r.headers.get("retry-after")})`);
  asUp = true;

  // The authorization server's answers to a trade.
  const live = async () => mint({ sub: "operator", scope: "brain:write", aud: `${ORIGIN}/mcp`, jti: crypto.randomUUID() });
  asMode = "invalid_grant";
  r = await ask(await live());
  assert(r.status === 401 && (r.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'), `the authorization server refuses the subject token (invalid_grant): 401 invalid_token, so the client refreshes (${r.status})`);
  asMode = "invalid_scope";
  r = await ask(await live());
  assert(r.status === 403 && www(r).includes('error="insufficient_scope"') && www(r).includes('scope="brain:read"'), `its scopes name no key scope (invalid_scope): 403 insufficient_scope, naming brain:read to step up to (${r.status} ${www(r)})`);
  warned.length = 0;
  for (const [mode, label] of [["down", "away"], ["busy", "answering 503"], ["limited", "limiting this server (429)"], ["truncated", "answering a 200 cut short"], ["stalled", "stalling a refusal's body"]] as const) {
    asMode = mode;
    r = await ask(await live());
    assert(r.status === 503 && r.headers.get("retry-after") === "30", `the authorization server ${label}: 503, retry in 30 s — not a 401 that restarts a sign-in (${r.status} ${r.headers.get("retry-after")})`);
  }
  assert(warned.some((l) => l.includes("an OAuth token could not be checked") && l.includes("it could not be reached")) && warned.some((l) => l.includes("rate-limited")), `…each said in the log, why in this server's own words (${warned.length} lines: ${warned.join(" | ").slice(0, 160)})`);
  asMode = "invalid_client";
  warned.length = 0;
  r = await ask(await live());
  assert(r.status === 500, `this server's own client refused (invalid_client): a fault, not the caller's refusal (${r.status})`);
  assert(warned.some((l) => l.includes("this server is misconfigured") && l.includes("OB1_AUTH_SECRET_MCP")), `…said as this server's misconfiguration, with its fix (${warned.join(" | ")})`);
  asMode = "echo";
  warned.length = 0;
  const echoed = await live();
  r = await ask(echoed);
  assert(r.status === 500 && warned.length === 1 && !warned[0].includes(echoed.slice(-20)) && !warned[0].includes("Basic") && warned[0].includes("no error code"), `an error code echoing the token and the client's secret: a fault, neither printed (${warned.join(" | ").slice(0, 160)})`);
  // Asked of the exchange itself: the log says a line once a minute, and the echo above said this one.
  asMode = "echo-hex";
  const hexSaid = await exchanger.exchange(await live()).then((x) => `no throw: ${x.status}`, (e: Error) => e.message);
  assert(hexSaid.includes("no error code") && !hexSaid.includes(HEX64), `an error that is a bare 64-hex value, a secret's shape: never printed (${hexSaid.slice(0, 120)})`);
  asMode = "ok";
  whoamiEcho = true;
  warned.length = 0;
  await ask(await live());
  await ask(null, { key: "write-raw" });
  whoamiEcho = false;
  assert(warned.length === 2 && warned.every((l) => !l.includes(HEX64)), `a whoami code echoing a secret, for a token and for a key: never printed (${warned.join(" | ").slice(0, 160)})`);
  forwarderEcho = true;
  warned.length = 0;
  await ask(null, { key: "write-raw" });
  forwarderEcho = false;
  assert(warned.length === 1 && warned[0].includes("forwarder key") && !warned[0].includes(HEX64), `…as the forwarder's refusal: never printed (${warned.join(" | ").slice(0, 120)})`);
  opEcho = true;
  r = await ask(null, { key: "write-raw", method: "tools/call", params: { name: "thought_stats", arguments: {} } });
  opEcho = false;
  const opText = JSON.stringify(r.body ?? {});
  assert(opText.includes("the REST core answered 409") && !opText.includes(HEX64), `…at an operation: the tool's fault names the status, never the code (${opText.slice(0, 120)})`);

  // The REST core's word on the exchanged token: a revoked subject is refused as a revoked key is (no sign-in loop).
  identity = { status: "revoked", agentId: "agent-o", revokedAt: "2026-10-19T00:00:00Z", reason: null };
  r = await ask(await live());
  const revokedMessage = ((r.body?.error as { message?: string } | undefined)?.message ?? "");
  assert(r.status !== 401 && revokedMessage === REVOKED_MESSAGE, `the subject revoked in the registry: the revoked key's refusal, not a 401 challenge (${r.status} ${revokedMessage.slice(0, 40)})`);
  identity = { status: "ok", agentId: "agent-o" };
  // Its scopes reaching no operation there (brain:read with brain:capture): 403, as the authorization server's invalid_scope.
  const narrow = await mint({ sub: "operator", scope: "brain:read brain:capture", aud: `${ORIGIN}/mcp`, jti: crypto.randomUUID() });
  r = await ask(narrow);
  assert(r.status === 403 && www(r).includes('error="insufficient_scope"'), `the REST core finds the exchanged token's scopes reach nothing: 403 insufficient_scope (${r.status} ${www(r)})`);
  // Its trade kept, the authorization server away: still 403, a scope no retry mends — only a refused token waits on the server.
  asUp = false;
  r = await ask(narrow);
  asUp = true;
  assert(r.status === 403, `…and with the authorization server away, from its kept trade: 403 still, not 503 (${r.status})`);
  // Its key set unreadable there: 503, retry — never a 401 sign-in, never a busy registry's JSON-RPC refusal.
  keysDown = true;
  r = await ask(await live());
  keysDown = false;
  assert(r.status === 503 && r.headers.get("retry-after") === "30", `the REST core cannot read the authorization server's keys: 503, retry in 30 s (${r.status} ${r.headers.get("retry-after")})`);

  // The keyed routes at the origin's Host take a token as they take a key: a scan's job links, the mirrors; /health's record is a key's.
  answer = (n) => (n === "workerStatus" ? ok({ pools: [{ workType: "w", pending: 1 }] }) : n === "jobStatus" ? ok({ jobId: "job-7", kind: "scan", status: "succeeded" }) : { version: "1.0.0", store: "sql" });
  const keyedGet = async (path: string, token: string, host = ORIGIN) => {
    const k = await tokenApp.fetch(new Request(`${host}${path}`, { headers: { authorization: `Bearer ${token}` } }));
    return { status: k.status, text: await k.text() };
  };
  restCalls.length = 0;
  let k = await keyedGet("/mcp/jobs/job-7", read);
  assert(k.status === 200 && k.text.includes('"status":"succeeded"'), `a read token at a job link under the origin: the job (${k.status} ${k.text.slice(0, 60)})`);
  k = await keyedGet("/mcp/worker-status", read);
  assert(k.status === 200 && k.text === JSON.stringify([{ workType: "w", pending: 1 }]), `…at a keyed mirror: the rows (${k.text.slice(0, 60)})`);
  assert(restCalls.length > 0 && restCalls.every((c) => c.key === null && c.bearer?.startsWith("Bearer ") && c.bearer !== `Bearer ${read}`), "…each read with the exchanged token, the client's never sent");
  trades = 0;
  restCalls.length = 0;
  k = await keyedGet("/mcp/health", read);
  assert(k.text === "ok" && trades === 0 && restCalls.length === 0, `…at /health: liveness, no trade, nothing sent (the REST core's record is a key's) (${k.text.slice(0, 40)}, ${trades}, ${restCalls.length})`);
  k = await keyedGet("/mcp/worker-status", read, "http://127.0.0.1:8000");
  assert(k.text === "ok", `…and at a loopback Host, no trade: shown nothing (${k.text.slice(0, 40)})`);
  const keyedHead = async (path: string, token: string) => {
    const h = await tokenApp.fetch(new Request(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${token}` } }));
    await h.text();
    return { status: h.status, www: h.headers.get("www-authenticate") ?? "", retry: h.headers.get("retry-after") };
  };
  let kh = await keyedHead("/mcp/jobs/job-7", lapsed);
  assert(kh.status === 401 && kh.www.includes('error="invalid_token"'), `an expired token at a job link: 401 invalid_token, so the poller refreshes — never \`ok\` for ever (${kh.status} ${kh.www.slice(0, 60)})`);
  kh = await keyedHead("/mcp/jobs/job-7/stream", await mint({ sub: "operator", scope: "brain:read", aud: `${ORIGIN}/api` }));
  assert(kh.status === 401 && kh.www.includes('error="invalid_token"'), `…a token for another audience at a job stream: 401 (${kh.status})`);
  asMode = "invalid_scope";
  kh = await keyedHead("/mcp/worker-status", await live());
  asMode = "ok";
  assert(kh.status === 403 && kh.www.includes('error="insufficient_scope"'), `…scopes reaching nothing at a mirror: 403 insufficient_scope (${kh.status})`);
  asUp = false;
  kh = await keyedHead("/mcp/jobs/job-7", lapsed);
  asUp = true;
  assert(kh.status === 503 && kh.retry === "30", `…an expired token at a job link with the authorization server away: 503, retry in 30 s (${kh.status} ${kh.retry})`);
  {
    const { useRequestLog } = await import("../server-portable/telemetry.ts");
    const lines: Record<string, unknown>[] = [];
    const before = useRequestLog((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    await keyedHead("/mcp/jobs/job-7", lapsed);
    asUp = false;
    await keyedHead("/mcp/jobs/job-7", lapsed);
    asUp = true;
    useRequestLog(before);
    const ours = lines.filter((l) => l.door === "mcp" && l.route === "/jobs/:id");
    assert(ours.length === 2 && ours[0].outcome === "refused" && ours[0].code === "UNAUTHORIZED" && ours[0].status === 401 && ours[1].outcome === "refused" && ours[1].code === "AUTH_UNREACHABLE" && ours[1].status === 503, `…its line \`refused\`, the code beside it (${JSON.stringify(ours.map((l) => [l.status, l.outcome, l.code]))})`);
  }
  // A trade slower than the keyed routes' deadline: 503, retry, never \`ok\`; the next poll is answered from the kept trade.
  asMode = "slow";
  warned.length = 0;
  const slowToken = await live();
  kh = await keyedHead("/mcp/jobs/job-7", slowToken);
  assert(kh.status === 503 && kh.retry === "30" && warned.some((l) => l.includes("an OAuth token could not be checked")), `a trade past a job link's deadline: 503, retry in 30 s, said in the log (${kh.status} ${kh.retry})`);
  await new Promise((done) => setTimeout(done, 700));
  asMode = "ok";
  const after = await keyedGet("/mcp/jobs/job-7", slowToken);
  assert(after.status === 200 && after.text.includes('"status":"succeeded"'), `…and the next poll, the trade kept: the job (${after.status} ${after.text.slice(0, 40)})`);
  answer = () => ok({});

  // A token beside a key form is a key client's, and is still never sent on as a key.
  restCalls.length = 0;
  await ask(write, { key: "unknown-raw" });
  await ask(write, { path: "/mcp?key=" });
  await tokenApp.fetch(new Request(`${ORIGIN}/mcp/health`, { headers: { authorization: `Bearer ${write}`, "x-brain-key": "unknown-raw" } }));
  assert(restCalls.length > 0 && restCalls.every((c) => c.key !== write && c.bearer !== `Bearer ${write}`), `a token beside an unknown key or an empty ?key=: never sent to the REST core (${restCalls.length} calls)`);

  // A raw key with dots in a key form is a key, as the REST core reads it: only the bearer slot's JWT shape is passed over.
  r = await ask(null, { key: "team.alice.k2026" });
  assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "read" })].sort()), `a dotted raw key as x-brain-key: a read key's tools (${r.status}, ${toolNames(r).length})`);
  r = await ask(null, { path: "/mcp?key=team.alice.k2026" });
  assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "read" })].sort()), `…as ?key=: the same (${r.status}, ${toolNames(r).length})`);
  for (const [form, opts] of [["x-brain-key", { key: "team.alice.k2026" }], ["x-access-key", { access: "team.alice.k2026" }], ["?key=", { path: "/mcp?key=team.alice.k2026" }]] as const) {
    r = await ask("team.alice.k2026", opts);
    assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "read" })].sort()), `…as ${form} and the bearer both: the same (${r.status}, ${toolNames(r).length})`);
  }
  // A keygen key (hex, no dots) as a bearer on a stack with OAuth: a key, as ever.
  r = await ask("write-raw");
  assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "write" })].sort()), `a key with no dots as a bearer on a stack with OAuth: a key's tools (${r.status}, ${toolNames(r).length})`);
  /** tools/list to another app of this section, with a bearer: its status and its text. */
  const listWith = async (app: ReturnType<typeof createMcpApp>, bearer: string) => {
    const res = await app.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/list", params: {} }) }));
    return { status: res.status, text: await res.text() };
  };
  // A stack with no public origin has no OAuth: a bearer of any shape is a key there, as server-portable reads it.
  const noOAuth = createMcpApp({ rest: tokenRest, edge: () => ({ configured: false, origin: null }), exchanger: () => exchanger, warn: () => {} });
  const lone = await listWith(noOAuth, "team.alice.k2026");
  assert(lone.status === 200 && lone.text.includes('"name":"search"') && !lone.text.includes("capture_thought"), `…as a lone bearer on a stack with no OAuth: a read key's tools (${lone.status} ${lone.text.slice(0, 50)})`);
  answer = (n) => (n === "workerStatus" ? ok({ pools: [{ workType: "w", pending: 1 }] }) : { version: "1.0.0", store: "sql" });
  const dotted = await tokenApp.fetch(new Request(`${ORIGIN}/mcp/worker-status`, { headers: { "x-brain-key": "team.alice.k2026" } }));
  const dottedHealth = await tokenApp.fetch(new Request(`${ORIGIN}/mcp/health`, { headers: { "x-brain-key": "team.alice.k2026" } }));
  const dottedRecord = await dottedHealth.text();
  assert((await dotted.text()) === JSON.stringify([{ workType: "w", pending: 1 }]) && dottedRecord.includes('"version":"1.0.0"'), `…at a mirror and /health: the rows and the record (${dottedRecord.slice(0, 40)})`);
  answer = () => ok({});

  /** This section's MCP app at ORIGIN, trading, over a REST core of its own (the forwarder's key alone) checking tokens with `tokens`, its log kept in `warned`. */
  const appOverRest = (tokens: (() => ReturnType<typeof checkerOver>) | undefined, warned: string[]) => {
    const rest = createRestApp({
      core, init: () => {}, track: (run) => run(), log: () => {},
      keys: () => ({ MCP_ACCESS_KEYS: `mcp:forward:${hashKey("fwd-raw")}` }),
      ...(tokens ? { tokens } : {}),
      resolve: async (p) => (p.scope === "forward" ? { status: "ok", agentId: "agent-f" } : identity),
    });
    return createMcpApp({ rest: createRestClient({ baseUrl: "http://api.ob1.internal", fetch: async (req) => rest.fetch(req), forwarderKey: "fwd-raw" }), edge: () => ({ configured: true, origin: ORIGIN }), exchanger: () => exchanger, warn: (line) => warned.push(line) });
  };
  // A REST core that checks no token: an exchanged token's 401 is this stack's misconfiguration, a fault with its fix, never invalid_token.
  const plainWarned: string[] = [];
  const plain = await listWith(appOverRest(undefined, plainWarned), await live());
  assert(plain.status === 500 && plainWarned.some((l) => l.includes("refused a token traded for it") && l.includes("checking no token") && l.includes("auth profile")), `a REST core that checks no token: a fault, logged with its fix (${plain.status} ${plainWarned.join(" | ").slice(0, 120)})`);
  // One checking another origin's tokens refuses this one on its claims, credential token: the same misconfiguration, never invalid_token.
  const elsewhereWarned: string[] = [];
  const elsewhere = await listWith(appOverRest(() => checkerOver(tokenSettings({ COMPOSE_PROFILES: "auth", OB1_PUBLIC_ORIGIN: "https://elsewhere.example.test" })!, async () => pair.publicKey), elsewhereWarned), await live());
  assert(elsewhere.status === 500 && elsewhereWarned.some((l) => l.includes("refused a token traded for it") && !l.includes("checking no token") && l.includes("OB1_PUBLIC_ORIGIN")), `a REST core on another origin: a fault, logged with its fix, never a sign-in loop (${elsewhere.status} ${elsewhereWarned.join(" | ").slice(0, 120)})`);

  // Where no token is traded: at another Host, or a server given no exchange — and a token is never sent as a key.
  trades = 0;
  restCalls.length = 0;
  r = await ask(write, { host: "http://127.0.0.1:8000" });
  assert(trades === 0 && r.status === 200 && (r.body?.error as { code?: number } | undefined)?.code === -32001, `a token at a loopback Host: today's refusal, no trade (${r.status}, ${trades})`);
  trading = false;
  asUp = false;
  r = await ask(write);
  // No caller, so the edge answers a token as before: its challenge while the authorization server answers its probe, 503 while it does not (as here).
  assert(trades === 0 && r.status === 503 && r.headers.get("retry-after") === "30", `a server given no exchange (no secret): the token is no caller, the edge's answer as before (${r.status})`);
  assert(restCalls.every((c) => c.key !== write && c.bearer !== `Bearer ${write}`), "…and in neither case is the client's token sent to the REST core, as a key or a bearer");
  trading = true;
  asUp = true;

  // Verify (step 4's half): a key client goes on working with the authorization server away.
  asMode = "down";
  r = await ask(null, { key: "write-raw" });
  assert(r.status === 200 && same(toolNames(r), [...visibleToolNames({ scope: "write" })].sort()), `a key client with the authorization server away: served as ever (${r.status})`);
  asMode = "ok";

  // The cache is bounded.
  const bounded = createExchanger(exchangeSettings(ORIGIN, "mcp-secret")!, { fetch: asFetch });
  for (let i = 0; i < MAX_ENTRIES + 20; i++) await bounded.exchange(await mint({ sub: "operator", scope: "brain:read", aud: `${ORIGIN}/mcp`, jti: `j${i}` }));
  assert(bounded.size() === MAX_ENTRIES, `${MAX_ENTRIES + 20} distinct tokens: the cache holds ${MAX_ENTRIES} (${bounded.size()})`);
  // A token that lapses inside the margin is used once and never kept.
  const brief = createExchanger(exchangeSettings(ORIGIN, "mcp-secret")!, { fetch: asFetch });
  const once = await brief.exchange(await mint({ sub: "operator", scope: "brain:read", aud: `${ORIGIN}/mcp`, exp: Math.floor(Date.now() / 1000) + 3 }));
  assert(once.status === "ok" && brief.size() === 0, `a token 3 s from expiry: traded, not kept (${once.status}, ${brief.size()})`);
  useAuthReachability(null);
}

report();
