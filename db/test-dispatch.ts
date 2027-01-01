/**
 * db/test-dispatch.ts — the coordinator's dispatch (SMD-5504 PR 1;
 * docs/brain-coordinator.md, "The dispatch"): the request's and the answer's
 * shapes (server-portable/dispatch.ts), the read of the three keys and of the
 * enabled plugins' declarations and workflow files, and the listener, by
 * itself and as the coordinator starts it, against a stand-in n8n and a
 * stand-in REST core, each a server of this suite's on the loopback. No
 * database, no n8n, no network beyond the loopback.
 *
 *   cd db && bun test-dispatch.ts
 *
 * The times a row waits on are a test's: an execution timeout of 0.3 s and a
 * node timeout of 200 ms in most planted files, so a hold grace is 200 ms.
 * A row waits on what happened (until) where the suite can see it happen. A
 * bound on a wait has a lower side that delay cannot break; its upper side is
 * LATE (700 ms) past the length, but for three that say "at once" or "within
 * the margin" and allow 200 to 300 ms. Where a wrong length must be told from
 * the right one, the two are far apart (900 ms against 200).
 */

import { heapStats } from "bun:jsc";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDLE_FIELD, keepsEveryRule, TRIGGER_HEADER } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MARGIN_MS, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_CODES, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_NAME_MAX, DISPATCH_PATH, DISPATCH_PORT, DISPATCH_REFUSALS, DISPATCH_URL, MIN_STACK_KEY,
  offProxy, readDispatchAnswer, readDispatchRefusal, readDispatchRequest, stackKeyProblem,
  type DispatchRequest,
} from "../server-portable/dispatch.ts";
import { pluginNames } from "../server-portable/plugin-names.ts";
import { DECLARATIONS_FILE, DEFAULT_DEADLINE_S, RUN_DEADLINE_MAX_S, type WorkflowDeclaration } from "../server-portable/plugin-workflows.ts";
import { RUN_DIGEST_RE, RUN_END_PATH, RUN_FAILURE_CODE_RE, RUN_SECRET_RE } from "../server-portable/run-shapes.ts";
import { CHILDREN, COORDINATOR_OWN, childEnv, coordinate } from "./coordinator.ts";
import {
  answerOf, answerText, API_ORIGIN, DEADLINE_SLACK_MS, dispatchSettings, endSeen, heldPast, N8N_ORIGIN, nothingSent, PROBE_WAITS_MS, readWorkflows, REMEDIES, START_LINE_MAX, REPORT_TIMEOUT_MS, REPORT_WAITS_MS, startDispatch, startableKey, TRIGGER_KEY_ENV,
  type Dispatcher, type TriggerEnd,
} from "./dispatch.ts";
import { createAssert, type BooleanAssert } from "./test-support.ts";

const { assert, report } = createAssert();
const ok: BooleanAssert = assert;
const section = (name: string) => console.log(`\n${name}`);
/** One section: a throw inside it is a failed row of its own, so a broken mechanism costs rows and the tally is still printed. */
async function part(name: string, body: () => Promise<void>): Promise<void> {
  section(name);
  try { await body(); } catch (e) { ok(false, `${name.slice(0, 4)} ran to its end`, e instanceof Error ? `${e.name}: ${e.message}` : String(e)); }
}

const secret = (tag: string) => `${tag}-${randomBytes(24).toString("hex")}`;
const DISPATCH_KEY = secret("dispatch"), TRIGGER_KEY = secret("trigger"), COORDINATE_KEY = secret("coordinate");
const handles: string[] = [];
const newHandle = () => { const h = randomBytes(16).toString("hex"); handles.push(h); return h; };
/** The runs this suite's REST core stand-in has: a report of any other digest is answered as the REST core answers one, 404, unless a row plans another answer (probeAnswers). */
const knownRuns = new Set<string>();
const newRun = () => { const run = createHash("sha256").update(randomBytes(16)).digest("hex"); knownRuns.add(run); return run; };

/** Wait until `cond` holds, at most `ms`: true where it came to hold. */
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!cond()) { if (performance.now() > end) return false; await Bun.sleep(5); }
  return true;
}
/** How far past a wait's length a busy runner may be and a row still hold. */
const LATE = 700;

// ── The planted plugins' directories ────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), "ob1-dispatch-"));
// A run cut off by a signal takes its tree with it, as one that ends does.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* left behind */ } process.exit(130); });
const plugins = join(root, "plugins");
const EXECUTION_S = 0.3, NODE_MS = 200, LONG_MS = 900;
type Planting = { path?: string; executionS?: number | null; nodeMs?: number | null; edit?: (w: any) => void; declare?: WorkflowDeclaration | null | unknown; text?: string };
const declarations = new Map<string, Record<string, unknown>>();
/** A plugin's directory, as provisioning tells one: it holds an index.ts. */
function plugin(base: string, name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "index.ts"))) writeFileSync(join(dir, "index.ts"), "");
  return dir;
}
/** A workflow file that keeps every rule (workflow-rules.ts), under a name of its own in n8n, with the times a row asks for, and its declaration beside it (`declare: null` for none). */
function plant(name: string, file: string, o: Planting = {}, base: string = plugins): void {
  const w = keepsEveryRule(name, null);
  w.name = `${name}: ${file}`;
  w.nodes[0].parameters.path = o.path ?? `${name}/${file}`;
  if (o.executionS === null) delete w.settings.executionTimeout; else w.settings.executionTimeout = o.executionS ?? EXECUTION_S;
  for (const n of w.nodes) if (n.parameters?.options?.timeout !== undefined) { if (o.nodeMs === null) delete n.parameters.options.timeout; else n.parameters.options.timeout = o.nodeMs ?? NODE_MS; }
  o.edit?.(w);
  mkdirSync(join(plugin(base, name), "workflows"), { recursive: true });
  writeFileSync(join(base, name, "workflows", `${file}.json`), o.text ?? JSON.stringify(w));
  declare(name, file, o.declare === undefined ? {} : o.declare, base);
}
function declare(name: string, workflow: string, d: unknown, base: string = plugins): void {
  const key = plugin(base, name);
  const all = declarations.get(key) ?? {};
  if (d !== null) all[workflow] = d;
  declarations.set(key, all);
  writeFileSync(join(key, DECLARATIONS_FILE), JSON.stringify(all));
}
const BEHAVIOURS = ["ok", "refusal", "exact", "forbidden", "unpublished", "fails", "text", "large", "chunked", "no-content", "created", "moved", "silent", "late-ok", "late-fail", "late-missing"] as const;
for (const b of BEHAVIOURS) plant("example", b);
// A workflow whose node timeouts differ: the hold grace is the longest.
plant("example", "two-speeds", { executionS: 1, edit: (w) => { const http = w.nodes.filter((n: any) => n.parameters?.options?.timeout !== undefined); http[0].parameters.options.timeout = 150; http[1].parameters.options.timeout = LONG_MS; } });
// One that fails with an execution timeout far past its node timeout; two whose hold grace is 900 ms; one declared idempotent with a deadline of its own.
plant("example", "fails-slow", { executionS: 5 });
plant("example", "fails-long", { executionS: 1, nodeMs: LONG_MS });
plant("example", "late-ok-long", { executionS: 1, nodeMs: LONG_MS });
plant("example", "declared", { declare: { deadlineSeconds: 2, idempotent: true } });
const EXTRA = 5;
// A plugin OB1_PLUGINS does not name.
plant("unlisted", "ok");

// ── The stand-ins ───────────────────────────────────────────────────────────
type Seen = { path: string; headers: Record<string, string>; body: string; aborted: boolean };
const n8nSeen: Seen[] = [];
let elsewhereHits = 0;
const elsewhere = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { elsewhereHits++; return new Response("{}"); } });
const LATE_MS = 380;
const EXACT = `{"id":9007199254740993,"price":0.10,"a":1,"a":2}`;
const n8n = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const seen: Seen = { path, headers: Object.fromEntries(req.headers), body: await req.text(), aborted: false };
    n8nSeen.push(seen);
    req.signal.addEventListener("abort", () => { seen.aborted = true; });
    const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    switch (path.replace("/webhook/example/", "")) {
      case "ok": case "two-speeds": case "declared": return j(200, { count: 3 });
      case "refusal": return j(200, { refusal: { status: 409, code: "ALREADY" } });
      case "exact": return new Response(EXACT, { status: 200, headers: { "content-type": "application/json" } });
      case "forbidden": return new Response("Authorization data is wrong!", { status: 403 });
      case "unpublished": return j(404, { code: 404, message: "not registered" });
      case "fails": case "fails-slow": case "fails-long": return j(500, { message: "Error in workflow" });
      case "text": return new Response("not JSON at all", { status: 200 });
      case "large": return new Response(JSON.stringify("x".repeat(DISPATCH_ANSWER_MAX)), { status: 200, headers: { "content-type": "application/json" } });
      // No length said: the body comes in pieces, two MiB of them.
      case "chunked": return new Response(new ReadableStream({ start(c) { for (let i = 0; i < 32; i++) c.enqueue(new TextEncoder().encode("y".repeat(65_536))); c.close(); } }), { status: 200 });
      case "no-content": return new Response(null, { status: 204 });
      case "created": return j(201, { count: 3 });
      case "moved": return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-key` } });
      case "silent": await new Promise<void>((settle) => req.signal.addEventListener("abort", () => settle())); return j(200, {});
      case "late-ok": case "late-ok-long": await Bun.sleep(LATE_MS); return j(200, { late: true });
      case "late-fail": await Bun.sleep(LATE_MS); return j(500, { message: "Error in workflow" });
      case "late-missing": await Bun.sleep(LATE_MS); return j(404, { code: 404 });
      default: return j(404, { code: 404 });
    }
  },
});
const seenAt = (workflow: string) => n8nSeen.filter((s) => s.path === `/webhook/example/${workflow}`);
const seenOf = (r: DispatchRequest) => n8nSeen.find((s) => s.body === JSON.stringify({ handle: r.handle }));

type Reported = { headers: Record<string, string>; body: string; run: string | null };
const apiSeen: Reported[] = [];
/** Reports of a digest no run of this suite's has: the start's ask about the coordinate key. */
const probes: Reported[] = [];
/** What the stand-in REST core answers each report of a run, in order: 200 once a run's list is used up, or where it has none. */
const apiPlan = new Map<string, number[]>();
/** What it answers the next reports of a digest it does not have, in order: its own 404 once the list is used up. */
const probeAnswers: number[] = [];
const restCore = async (req: Request): Promise<Response> => {
    if (new URL(req.url).pathname !== RUN_END_PATH || req.method !== "POST") return new Response("no route", { status: 404 });
    const body = await req.text();
    let run: string | null = null;
    try { run = JSON.parse(body).run; } catch { run = null; }
    const seen = { headers: Object.fromEntries(req.headers), body, run };
    const j = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    // As the REST core does: the key first, then the run.
    if (seen.headers[KEY_HEADERS[0]] !== COORDINATE_KEY) { (run !== null && knownRuns.has(run) ? apiSeen : probes).push(seen); return j(401, { code: "UNAUTHORIZED", credential: "coordinate" }); }
    if (typeof run !== "string" || !RUN_DIGEST_RE.test(run)) { probes.push(seen); return j(400, { code: "REFUSED_INPUT" }); }
    if (!knownRuns.has(run)) {
      probes.push(seen);
      const status = probeAnswers.shift() ?? 404;
      if (status === 307) return new Response(null, { status, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-coordinate-key` } });
      return j(status, status === 404 ? { code: "RUN_NOT_FOUND" } : { code: "BUSY" });
    }
    apiSeen.push(seen);
    const status = apiPlan.get(run)?.shift() ?? 200;
    if (status === 307) return new Response(null, { status, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-coordinate-key` } });
    return j(status, status === 200 ? { state: "outcome_unknown", closed: false, nodeRecorded: false } : { code: "X" });
};
const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: restCore });
// A host that is not n8n's stand-in's, for the rows that must tell the two apart in NO_PROXY. Nothing listens there,
// and no row waits on a dial of it: it is reached through this suite's stand-in proxy, or not at all.
const ELSEWHERE_HOST = "127.0.0.2";
const reportsOf = (run: string) => apiSeen.filter((r) => r.run === run);

/** A raw server on the loopback that does `on` with each connection's first bytes; `hits` counts connections. */
async function rawServer(on: (socket: import("node:net").Socket) => void): Promise<{ port: number; hits: () => number; times: number[]; close: () => void }> {
  const times: number[] = [];
  const server = createServer((socket) => { times.push(performance.now()); socket.on("error", () => {}); socket.once("data", () => on(socket)); });
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", () => settle()));
  return { port: (server.address() as { port: number }).port, hits: () => times.length, times, close: () => server.close() };
}
// Takes the request and drops the connection, as a killed n8n does.
const dropper = await rawServer((socket) => socket.destroy());
// Answers 200 with half a body, then drops the connection.
const breaker = await rawServer((socket) => { socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"count":`); setTimeout(() => socket.destroy(), 40); });
// A port nothing listens on.
const closed = createServer();
await new Promise<void>((settle) => closed.listen(0, "127.0.0.1", () => settle()));
const closedPort = (closed.address() as { port: number }).port;
await new Promise<void>((settle) => closed.close(() => settle()));

/** One raw request to a dispatcher, sent in the pieces given with `gapMs` between; resolves with what came back, or "" where nothing did in `waitMs`, when the connection is dropped. */
function raw(port: number, pieces: string[], o: { gapMs?: number; waitMs?: number; between?: () => void } = {}): Promise<string> {
  return new Promise((settle) => {
    let got = "";
    const socket = connect(port, "127.0.0.1", async () => {
      for (let i = 0; i < pieces.length; i++) {
        if (i > 0) { await Bun.sleep(o.gapMs ?? 150); o.between?.(); }
        socket.write(pieces[i]!);
      }
    });
    socket.on("data", (d) => { got += d.toString("utf8"); if (/\r\n\r\n/.test(got)) { socket.destroy(); settle(got); } });
    socket.on("error", () => settle(got));
    setTimeout(() => { socket.destroy(); settle(got); }, o.waitMs ?? 2000);
  });
}
const head = (body: string, key: string | null = DISPATCH_KEY) => `POST ${DISPATCH_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n${key === null ? "" : `${DISPATCH_HEADER}: ${key}\r\n`}content-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n`;

const lines: string[] = [];
const { startable, lines: readLines } = readWorkflows(plugins, ["example"]);
const start = (over: Partial<Parameters<typeof startDispatch>[0]> = {}): Dispatcher => startDispatch({
  key: DISPATCH_KEY, triggerKey: TRIGGER_KEY, coordinateKey: COORDINATE_KEY, workflows: startable,
  n8n: `http://127.0.0.1:${n8n.port}`, api: `http://127.0.0.1:${api.port}`, port: 0, hostname: "127.0.0.1", log: (l) => lines.push(l), reportWaitsMs: [20, 20], ...over,
});
const d = start();

type Asked = { status: number; body: any; text: string };
async function ask(to: { port: number }, body: unknown, o: { key?: string | null; method?: string; path?: string } = {}): Promise<Asked> {
  const key = o.key === undefined ? DISPATCH_KEY : o.key;
  const res = await fetch(`http://127.0.0.1:${to.port}${o.path ?? DISPATCH_PATH}`, {
    method: o.method ?? "POST",
    headers: { ...(key === null ? {} : { [DISPATCH_HEADER]: key }), "content-type": "application/json" },
    ...((o.method ?? "POST") === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { status: res.status, body: parsed, text };
}
const request = (workflow: string, over: Partial<DispatchRequest> = {}): DispatchRequest =>
  ({ run: newRun(), handle: newHandle(), class: "live", deadlineMs: Date.now() + 5000, plugin: "example", workflow, ...over });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const saidSince = (from: number, re: RegExp) => lines.slice(from).filter((l) => re.test(l)).length;

try {
  // ── [1] the shapes ────────────────────────────────────────────────────────
  await part("[1] the request's and the answer's shapes (server-portable/dispatch.ts)", async () => {
    const whole = { ...request("ok"), root: newRun() };
    const read = readDispatchRequest(JSON.parse(JSON.stringify(whole)));
    ok("request" in read && same(read.request, whole) && same(Object.keys(whole).sort(), ["class", "deadlineMs", "handle", "plugin", "root", "run", "workflow"]), "a whole request is read as it was sent, its seven fields with it");
    const { root: _root, ...rootless } = whole;
    const read2 = readDispatchRequest(rootless);
    ok("request" in read2 && !Object.hasOwn(read2.request, "root"), "…and one with no root has none");
    const long = "w".repeat(DISPATCH_NAME_MAX);
    const atBound = readDispatchRequest({ ...whole, workflow: long, plugin: long });
    ok(DISPATCH_NAME_MAX === 255 && "request" in atBound, "a name as long as a file's name may be (255) is taken");
    const stranger = "s".repeat(100);
    const bad: [string, unknown, RegExp, string?][] = [
      ["no object", [whole], /not a JSON object/],
      ["a run's id in place of its digest", { ...whole, run: "ab".repeat(16) }, /^run is not the sha256/, "ab".repeat(16)],
      ["a digest one digit too long", { ...whole, run: `${whole.run}0` }, /^run is not the sha256/, `${whole.run}0`],
      ["a digest in capitals", { ...whole, run: whole.run.toUpperCase().replace(/[0-9]/g, "A") }, /^run is not the sha256/],
      ["a handle of the wrong length", { ...whole, handle: "ab12ab12" }, /^handle is not 32/, "ab12ab12"],
      ["a handle one digit too long", { ...whole, handle: `${whole.handle}0` }, /^handle is not 32/, `${whole.handle}0`],
      ["a handle in capitals", { ...whole, handle: "ABCDEF0123456789ABCDEF0123456789" }, /^handle is not 32/, "ABCDEF0123456789ABCDEF0123456789"],
      ["a class of its own", { ...whole, class: "urgent-class" }, /^class is not one of live, background/, "urgent-class"],
      ["a deadline as text", { ...whole, deadlineMs: String(whole.deadlineMs) }, /^deadlineMs is not a whole number/, String(whole.deadlineMs)],
      ["a deadline with a fraction", { ...whole, deadlineMs: whole.deadlineMs + 0.5 }, /^deadlineMs is not a whole number/],
      ["a deadline of nothing", { ...whole, deadlineMs: 0 }, /^deadlineMs is not a whole number/],
      ["no plugin", { ...whole, plugin: "" }, /^plugin is not a name/],
      ["a workflow's name one past the bound", { ...whole, workflow: `${long}w` }, /^workflow is not a name of 1 to 255/, long],
      ["a workflow's name with a space after it", { ...whole, workflow: "a-secret-name " }, /^workflow is not a name/, "a-secret-name"],
      ["a root that is no digest", { ...whole, root: "root-value-here" }, /^root is not the sha256/, "root-value-here"],
      ["a root one digit too long", { ...whole, root: `${whole.root}0` }, /^root is not the sha256/],
      ["a run that names itself its root", { ...whole, root: whole.run }, /^root is the run itself/, whole.run],
      ["the run's input beside it", { ...whole, input: { text: "a private thought" } }, /holds a field that is no part of a dispatch \("input"\)/, "a private thought"],
      ["a trigger's path beside it", { ...whole, path: "example/ok" }, /no part of a dispatch \("path"\)/],
      ["whether it may run twice beside it, which the declaration alone says", { ...whole, idempotent: true }, /no part of a dispatch \("idempotent"\)/],
      ["a field with a long name of its own", { ...whole, [stranger]: 1 }, /no part of a dispatch \("s{40}"\)/, stranger],
    ];
    for (const [name, value, says, hidden] of bad) {
      const r = readDispatchRequest(value);
      ok("problem" in r && says.test(r.problem) && !r.problem.includes(whole.handle) && (hidden === undefined || !r.problem.includes(hidden)), `refused, by its field's name and never the value it held: ${name}`, r);
    }
    for (const field of ["run", "handle", "class", "deadlineMs", "plugin", "workflow"] as const) {
      const { [field]: _gone, ...rest } = whole;
      const r = readDispatchRequest(rest);
      ok("problem" in r && r.problem.startsWith(`${field} `), `refused without its ${field}`, r);
    }
    ok(RUN_DIGEST_RE.test(whole.run) && RUN_SECRET_RE.test(whole.handle) && !RUN_SECRET_RE.test(whole.run) && !RUN_DIGEST_RE.test(whole.handle), "a digest is 64 lower-case hex digits and a handle 32: neither reads as the other");

    const codes = Object.entries(DISPATCH_CODES).flatMap(([outcome, list]) => list.map((code) => ({ outcome, code })));
    ok(codes.length === 12 && codes.every((c) => RUN_FAILURE_CODE_RE.test(c.code)), "every code of an answer has a run failure code's shape, by the rule a run's row is held to, so the row can carry it");
    ok(codes.every((c) => same(readDispatchAnswer(JSON.parse(JSON.stringify(c))), c)), "each outcome's answer with a code of its own is read");
    ok(readDispatchAnswer({ outcome: "failed", code: "C".repeat(64) }) !== null && readDispatchAnswer({ outcome: "failed", code: "C".repeat(65) }) === null, "a code of 64 characters is read, and one of 65 is not: a run's row holds no longer");
    ok(same(readDispatchAnswer({ outcome: "unavailable", code: "QUEUE_FULL" }), { outcome: "unavailable", code: "QUEUE_FULL" }), "a code this module does not list, under an outcome it does, is read: a newer coordinator may say more, and a run closes by the outcome");
    ok(readDispatchAnswer({ outcome: "answered", answer: null })?.outcome === "answered" && readDispatchAnswer({ outcome: "answered", answer: { refusal: {} } }) !== null, "an answered one is read, whatever the answer holds");
    const noAnswer: [string, unknown][] = [
      ["a code that has no code's shape", { outcome: "failed", code: "the workflow failed" }], ["a code that is no text", { outcome: "failed", code: 500 }], ["an outcome of its own", { outcome: "succeeded", code: "OK" }],
      ["answered with no answer", { outcome: "answered" }], ["answered with a code beside it", { outcome: "answered", answer: 1, code: "X" }],
      ["answered with two fields, neither the answer", { outcome: "answered", value: 1 }],
      ["a failure with more beside it", { outcome: "failed", code: "WORKFLOW_FAILED", node: "Fetch" }], ["no object", "answered"], ["an outcome named by a prototype's key", { outcome: "constructor", code: "X" }],
    ];
    for (const [name, value] of noAnswer) ok(readDispatchAnswer(value) === null, `no answer: ${name}`);

    ok(same(DISPATCH_REFUSALS, { UNAUTHORIZED: 401, REFUSED_INPUT: 400, NO_ROUTE: 404, RUN_IN_FLIGHT: 409, STOPPING: 503 }) && Object.entries(DISPATCH_REFUSALS).every(([code, status]) => readDispatchRefusal(status, { code }) === code), "each refusal is read by its status and its code together");
    ok(readDispatchRefusal(401, { code: "STOPPING" }) === null && readDispatchRefusal(413, "") === null && readDispatchRefusal(500, { code: "FAULT" }) === null && readDispatchRefusal(503, { code: "toString" }) === null && readDispatchRefusal(404, null) === null,
      "a code at another's status, a 413 with no body, a 500 and a code that is no refusal's are no word of the coordinator's: the sender closes as for no answer");
    ok(DISPATCH_HEADER === "x-ob1-dispatch" && DISPATCH_KEY_ENV === "OB1_DISPATCH_KEY" && COORDINATE_KEY_ENV === "OB1_COORDINATE_KEY" && TRIGGER_KEY_ENV === "OB1_TRIGGER_KEY" && TRIGGER_HEADER === "x-ob1-trigger" && HANDLE_FIELD === "handle",
      "the names are the ones chosen: OB1_DISPATCH_KEY in x-ob1-dispatch, OB1_COORDINATE_KEY, and the trigger key in x-ob1-trigger with the handle as `handle`");
    ok(N8N_ORIGIN === "http://n8n:5678" && API_ORIGIN === "http://api:8000", "in the stack the coordinator dials n8n and the REST core by their service names: no row here dials either, so the two are held as written");
    ok(DISPATCH_URL === `http://coordinator:${DISPATCH_PORT}/v1/dispatch` && DISPATCH_PORT === 8097 && DISPATCH_BODY_MAX === 4096 && DISPATCH_ANSWER_MAX === 1_048_576 && DISPATCH_ANSWER_MARGIN_MS === 2000, "the listener's place and its bounds are the ones written");

    ok(stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY)) === null && stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY - 1)) === `A_KEY is ${MIN_STACK_KEY - 1} characters long, under ${MIN_STACK_KEY}` && stackKeyProblem("A_KEY", "k") === `A_KEY is 1 character long, under ${MIN_STACK_KEY}`, `a key of ${MIN_STACK_KEY} characters will do, and one shorter will not`);
    ok([" ", "é", "\x7f", "\t"].every((c) => /not printable ASCII/.test(stackKeyProblem("A_KEY", `${"k".repeat(40)}${c}k`) ?? "")) && stackKeyProblem("A_KEY", `${"k".repeat(40)}~!`) === null, "a key with a space, a tab, DEL or a character outside ASCII will not do: a header would not carry it whole");
    ok(same(pluginNames(" example , ,other,"), ["example", "other"]) && same(pluginNames(undefined), []) && same(pluginNames(""), []) && same(pluginNames("one"), ["one"]) && same(pluginNames("a b,c"), ["a b", "c"]), "OB1_PLUGINS is split at commas alone, each name trimmed, blanks dropped");
  });

  // ── [2] the settings ──────────────────────────────────────────────────────
  await part("[2] the three keys from the environment (dispatchSettings), and the proxy kept off (offProxy)", async () => {
    const env = { [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY };
    ok(dispatchSettings({}) === null && dispatchSettings({ [DISPATCH_KEY_ENV]: "  ", [TRIGGER_KEY_ENV]: TRIGGER_KEY }) === null, "with no dispatch key there is no dispatch, and nothing to say");
    const got = dispatchSettings({ ...env, [DISPATCH_KEY_ENV]: ` ${DISPATCH_KEY} ` });
    ok(got !== null && !("problem" in got) && got.key === DISPATCH_KEY && got.triggerKey === TRIGGER_KEY && got.coordinateKey === COORDINATE_KEY, "with all three, each is read, trimmed");
    const line = `coordinator:coordinate:${createHash("sha256").update(COORDINATE_KEY).digest("hex")}`;
    const problems: [string, Record<string, string>, RegExp][] = [
      ["a short dispatch key", { ...env, [DISPATCH_KEY_ENV]: "short" }, /^coordinator: OB1_DISPATCH_KEY is 5 characters long, under 32 — not listening for runs/],
      ["no trigger key", { ...env, [TRIGGER_KEY_ENV]: "" }, /OB1_DISPATCH_KEY is set, but OB1_TRIGGER_KEY is not/],
      ["a short trigger key", { ...env, [TRIGGER_KEY_ENV]: "t".repeat(31) }, /OB1_TRIGGER_KEY is 31 characters long, under 32/],
      ["no coordinate key, with how to mint one", { ...env, [COORDINATE_KEY_ENV]: " " }, /OB1_DISPATCH_KEY is set, but OB1_COORDINATE_KEY is not.* Mint one: bun server-portable\/keygen\.ts --name coordinator --scope coordinate, the line it prints into MCP_ACCESS_KEYS and the key itself here$/],
      ["a coordinate key no header carries", { ...env, [COORDINATE_KEY_ENV]: "key with spaces" }, /OB1_COORDINATE_KEY holds a character that is not printable ASCII/],
      ["the key's line for MCP_ACCESS_KEYS where the key goes", { ...env, [COORDINATE_KEY_ENV]: line }, /OB1_COORDINATE_KEY holds a key's line for MCP_ACCESS_KEYS \(name:scope:hash\), not the key itself/],
      ["a line of another scope there", { ...env, [COORDINATE_KEY_ENV]: line.replace(":coordinate:", ":run:") }, /holds a key's line for MCP_ACCESS_KEYS/],
      ["the line with its hash in capitals, and a comma after it", { ...env, [COORDINATE_KEY_ENV]: `${line.toUpperCase().replace(":COORDINATE:", ":coordinate:")},` }, /holds a key's line for MCP_ACCESS_KEYS/],
      ["two lines pasted together", { ...env, [COORDINATE_KEY_ENV]: `laptop:write:${"ab".repeat(32)},${line}` }, /holds a key's line for MCP_ACCESS_KEYS/],
      ["the line after other text with a colon in it", { ...env, [COORDINATE_KEY_ENV]: `x:y,${line}` }, /holds a key's line for MCP_ACCESS_KEYS/],
      ["the trigger key's value as the dispatch key", { ...env, [DISPATCH_KEY_ENV]: TRIGGER_KEY }, /OB1_DISPATCH_KEY and OB1_TRIGGER_KEY hold one value/],
      ["the coordinate key's value as the dispatch key", { ...env, [COORDINATE_KEY_ENV]: DISPATCH_KEY }, /OB1_DISPATCH_KEY and OB1_COORDINATE_KEY hold one value/],
      ["the trigger key's value as the coordinate key", { ...env, [COORDINATE_KEY_ENV]: TRIGGER_KEY }, /OB1_TRIGGER_KEY and OB1_COORDINATE_KEY hold one value/],
    ];
    for (const [name, e, says] of problems) {
      const r = dispatchSettings(e);
      ok(r !== null && "problem" in r && says.test(r.problem) && /a workflow operation answers UNAVAILABLE/.test(r.problem) && !Object.values(e).some((v) => v.length >= 8 && r.problem.includes(v)), `said, and no listener: ${name}`, r);
    }
    const short = dispatchSettings({ ...env, [COORDINATE_KEY_ENV]: "c" });
    ok(short !== null && !("problem" in short), "a coordinate key's length is the registry's to rule, not this reader's");
    ok([DISPATCH_KEY_ENV, TRIGGER_KEY_ENV, COORDINATE_KEY_ENV].every((k) => COORDINATOR_OWN.includes(k)), "the three are the coordinator's own settings");
    ok(COORDINATOR_OWN.includes("OB1_PLUGINS") && COORDINATOR_OWN.includes("BUN_CONFIG_MAX_HTTP_REQUESTS"), "…and so are the plugin list, which no pass reads, and the size of its own fetch's pool");
    const handed = childEnv(CHILDREN.sleep, { ...env, OB1_PLUGINS: "example", BUN_CONFIG_MAX_HTTP_REQUESTS: "1024", OB1_LLM_MODEL: "a-model" });
    ok(handed.OB1_LLM_MODEL === "a-model" && handed.OB1_PLUGINS === undefined && handed.BUN_CONFIG_MAX_HTTP_REQUESTS === undefined && !Object.keys(handed).some((k) => k in env) && !Object.values(handed).some((v) => [DISPATCH_KEY, TRIGGER_KEY, COORDINATE_KEY].includes(v)), "…so a pass is handed none of them, among what it is handed");

    const hosts = ["http://n8n:5678", "http://api:8000"];
    ok(offProxy(hosts) === "n8n,api" && offProxy(hosts, undefined, "") === "n8n,api", "with no NO_PROXY in either spelling, the two hosts are it");
    ok(offProxy(hosts, "localhost, 10.0.0.0/8 ,api") === "localhost,10.0.0.0/8,api,n8n", "an operator's own entries are kept, and a host already among them is not said twice");
    ok(offProxy(hosts, "corp.example,10.0.0.0/8", undefined) === "corp.example,10.0.0.0/8,n8n,api" && offProxy(hosts, undefined, "corp.example") === "corp.example,n8n,api" && offProxy(hosts, "a,b", "b,c") === "a,b,c,n8n,api",
      "the entries of both spellings are kept, each once: the one value is then written to both, so neither spelling stands in front of the other's exemptions");
    ok(offProxy(["http://127.0.0.1:5678", "http://127.0.0.1:8000"], "x") === "x,127.0.0.1", "two origins on one host are one entry: a host, never a port");
  });

  // ── [3] the files ─────────────────────────────────────────────────────────
  await part("[3] the enabled plugins' declarations and workflow files (readWorkflows)", async () => {
    ok(readLines.length === 0 && startable.size === BEHAVIOURS.length + EXTRA, `every planted, declared file of the enabled plugin is startable (${startable.size}), and nothing is said`, readLines);
    const one = startable.get(startableKey("example", "ok"));
    ok(same(one, { plugin: "example", workflow: "ok", path: "example/ok", deadlineS: DEFAULT_DEADLINE_S, idempotent: false, executionMs: EXECUTION_S * 1000, graceMs: NODE_MS }), "a declared file is started at the path its plugin's name and its declared name make, with the declaration's default deadline, its execution timeout in ms and its node timeout as the hold grace", one);
    const own = startable.get(startableKey("example", "declared"));
    ok(own?.deadlineS === 2 && own.idempotent === true, "a declaration's own deadline and its idempotent are carried: whether a workflow may run twice is read here, from the declaration alone");
    ok(startable.get(startableKey("example", "two-speeds"))?.graceMs === LONG_MS, "the hold grace is the longest of a file's node timeouts");
    ok(![...startable.keys()].some((k) => k.startsWith("unlisted/")), "a plugin OB1_PLUGINS does not name has none of its files read");

    // A second tree: what the coordinator does not start, each said in the rules' own words.
    const other = join(root, "others");
    const dir = join(other, "broken", "workflows");
    const putIn = (file: string, o: Planting = {}) => plant("broken", file, o, other);
    putIn("fine");
    putIn("a-day", { executionS: RUN_DEADLINE_MAX_S, nodeMs: RUN_DEADLINE_MAX_S * 1000, declare: { deadlineSeconds: RUN_DEADLINE_MAX_S } });
    putIn("undeclared", { declare: null });
    putIn("constructor", { declare: null });
    putIn("bad-deadline", { declare: { deadlineSeconds: 0 } });
    putIn("with-more", { declare: { idempotent: false, retries: 3 } });
    putIn("past-its-deadline", { executionS: 60 });
    putIn("no-execution-timeout", { executionS: null });
    putIn("a-node-untimed", { nodeMs: null });
    putIn("a-node-past-the-execution", { nodeMs: LONG_MS });
    putIn("elsewhere", { path: "broken/elsewhere-than-its-name" });
    putIn("another-plugins-path", { path: "example/ok" });
    putIn("retries", { edit: (w) => { w.nodes[1].retryOnFail = true; } });
    putIn("saves-its-runs", { edit: (w) => { w.settings.saveDataErrorExecution = "all"; } });
    putIn("same-name-a", { edit: (w) => { w.name = "broken: one name for two"; } });
    putIn("same-name-b", { edit: (w) => { w.name = "broken: one name for two"; } });
    // A declared file that takes the n8n name of an undeclared one before it: provisioning asks the set rule about both.
    putIn("aaa-first-undeclared", { declare: null, edit: (w) => { w.name = "broken: taken by an undeclared file"; } });
    putIn("zzz-later-declared", { edit: (w) => { w.name = "broken: taken by an undeclared file"; } });
    putIn("not-json", { text: "{ this is no JSON" });
    declare("broken", "ghost", {}, other);
    declare("broken", "a-link", {}, other);
    declare("broken", "a-directory", {}, other);
    writeFileSync(join(dir, "Capitals.json"), "{}");
    writeFileSync(join(dir, "old.json.bak"), "{}");
    writeFileSync(join(dir, "shout.JSON"), "{}");
    // An undeclared file that is a link: said once, as undeclared, and not read through.
    symlinkSync(join(dir, "fine.json"), join(dir, "undeclared-link.json"));
    writeFileSync(join(dir, "notes.txt"), "not a workflow");
    symlinkSync(join(dir, "fine.json"), join(dir, "a-link.json"));
    mkdirSync(join(dir, "a-directory.json"));
    const broken = readWorkflows(other, ["broken"]);
    ok([...broken.startable.keys()].join() === "broken/a-day,broken/fine,broken/same-name-a", "of a tree of files it will not start, only the sound, declared ones are startable: one whose timeouts are a day exactly, and the first of two that take one name in n8n", [...broken.startable.keys()]);
    const said = (file: string, why: RegExp) => broken.lines.filter((l) => l.startsWith(`dispatch: plugins/broken/workflows/${file} is not started: `) && why.test(l)).length === 1;
    const expected: [string, RegExp][] = [
      ["undeclared.json", /it is not declared: plugins\/broken\/workflows\.json has no "undeclared", so no operation runs it$/],
      ["constructor.json", /it is not declared: plugins\/broken\/workflows\.json has no "constructor"/],
      ["aaa-first-undeclared.json", /it is not declared: /],
      ["zzz-later-declared.json", /it breaks the workflow rules: workflow: its name \(broken: taken by an undeclared file\) is plugins\/broken\/workflows\/aaa-first-undeclared\.json's too/],
      ["past-its-deadline.json", /it breaks the workflow rules: settings: executionTimeout is 60 s, past the declaration's deadline of 30 s \(rule 7/],
      ["no-execution-timeout.json", /it breaks the workflow rules: settings: executionTimeout is nothing, not a positive number of seconds/],
      ["a-node-untimed.json", /it breaks the workflow rules in \d+ places, the first: .*its timeout \(options\.timeout\) is nothing/],
      ["a-node-past-the-execution.json", /it breaks the workflow rules in \d+ places, the first: .*its timeout is 900 ms, past the execution timeout of 300 ms/],
      ["elsewhere.json", /its path is "broken\/elsewhere-than-its-name", not "broken\/elsewhere": the coordinator starts a workflow at its plugin's name and its own \(rule 11/],
      ["another-plugins-path.json", /its path is "example\/ok", not "broken\/" and then parts .* \(rule 11/],
      ["retries.json", /it breaks the workflow rules: .*\(rule 6/],
      ["saves-its-runs.json", /it breaks the workflow rules: settings: saveDataErrorExecution is "all", not "none".*\(rule 1/],
      ["same-name-b.json", /it breaks the workflow rules: workflow: its name \(broken: one name for two\) is plugins\/broken\/workflows\/same-name-a\.json's too/],
      ["not-json.json", /it breaks the workflow rules: workflow: is not JSON /],
      ["a-link.json", /it is no regular file$/], ["a-directory.json", /it is no regular file$/], ["Capitals.json", /it is not named as a workflow file is$/],
      ["old.json.bak", /it is not named as a workflow file is$/], ["shout.JSON", /it is not named as a workflow file is$/], ["undeclared-link.json", /it is not declared: /],
    ];
    for (const [file, why] of expected) ok(said(file, why), `left out, and said once: ${file}`, broken.lines.filter((l) => l.includes(file)));
    const ofDeclarations = (why: RegExp) => broken.lines.filter((l) => l.startsWith("dispatch: plugins/broken/workflows.json ") && why.test(l)).length === 1;
    ok(ofDeclarations(/declares workflow "ghost", which has no file: plugins\/broken\/workflows\/ghost\.json$/), "a declaration with no file is said");
    ok(ofDeclarations(/workflow "bad-deadline": its deadlineSeconds is not a whole number of seconds from 1 to 86400$/) && ofDeclarations(/workflow "with-more": declares "retries"/) && !broken.lines.some((l) => /workflows\/(bad-deadline|with-more)\.json/.test(l)),
      "an unsound declaration is said once, by the declarations' own rule, and its file is not started");
    ok(!broken.lines.some((l) => l.includes("notes.txt")), "a file that is no .json is passed over with nothing said");
    ok(broken.lines.length === expected.length + 3 && broken.lines.every((l) => l.startsWith("dispatch: ")), `…and nothing else is said (${broken.lines.length} lines)`, broken.lines);
    const twice = readWorkflows(other, ["broken", "broken"]);
    ok(same([...twice.startable.keys()], [...broken.startable.keys()]) && same(twice.lines, broken.lines), "a plugin named twice is read once: nothing is started or said a second time");

    // The declarations file itself, and the directories.
    const odd = join(root, "odd");
    plant("garbled", "ok", {}, odd);
    writeFileSync(join(odd, "garbled", DECLARATIONS_FILE), "{ no JSON");
    plant("linked", "ok", {}, odd);
    rmSync(join(odd, "linked", DECLARATIONS_FILE));
    symlinkSync(join(odd, "garbled", DECLARATIONS_FILE), join(odd, "linked", DECLARATIONS_FILE));
    plant("none-declared", "ok", {}, odd);
    rmSync(join(odd, "none-declared", DECLARATIONS_FILE));
    plant("sound", "ok", {}, odd);
    writeFileSync(join(plugin(odd, "linked-workflows"), DECLARATIONS_FILE), JSON.stringify({ ok: {} }));
    symlinkSync(join(odd, "sound", "workflows"), join(odd, "linked-workflows", "workflows"));
    symlinkSync(join(odd, "sound"), join(odd, "a-link"));
    writeFileSync(join(odd, "a-file"), "no directory");
    plugin(odd, "bare");
    plant("no-index", "ok", {}, odd);
    rmSync(join(odd, "no-index", "index.ts"));
    plant("index-a-directory", "ok", {}, odd);
    rmSync(join(odd, "index-a-directory", "index.ts"));
    mkdirSync(join(odd, "index-a-directory", "index.ts"));
    plant("index-a-link", "ok", {}, odd);
    rmSync(join(odd, "index-a-link", "index.ts"));
    symlinkSync(join(odd, "sound", "index.ts"), join(odd, "index-a-link", "index.ts"));
    // An entry of a name's shape too long for any directory: the read of it fails, and it is still said by its place.
    const tooLong = `k${"a".repeat(319)}`;
    // An entry with a name's shape that is no plugin: a key pasted into the list would look so.
    const pasted = `k${randomBytes(20).toString("hex")}`;
    const named = ["garbled", "linked", "none-declared", "linked-workflows", "a-link", "a-file", "bare", "absent", "../plugins/example", "no-index", pasted, "index-a-directory", "index-a-link", tooLong, "sound"];
    const got = readWorkflows(odd, named);
    ok([...got.startable.keys()].join() === "sound/ok", "a plugin whose declarations or directories will not do costs its own workflows alone: the sound plugin named last is still read", [...got.startable.keys()]);
    const line = (re: RegExp) => got.lines.filter((l) => re.test(l)).length === 1;
    ok(line(/^dispatch: plugins\/garbled\/workflows\.json is not JSON .* — none of the plugin's workflows is started$/), "declarations that are not JSON: said, and none of the plugin's workflows started", got.lines);
    ok(line(/^dispatch: plugins\/linked\/workflows\.json is not a regular file: a link is not followed — none of the plugin's workflows is started$/), "declarations that are a link are not followed");
    ok(line(/^dispatch: plugins\/none-declared\/workflows\/ok\.json is not started: it is not declared/), "a plugin with files and no declarations has every file undeclared");
    ok(line(/^dispatch: plugins\/linked-workflows\/workflows is no directory \(a link is not followed\)/) && line(/^dispatch: plugins\/linked-workflows\/workflows\.json declares workflow "ok", which has no file/), "a `workflows` that is a link is not read through, and is said");
    const noPlugin = (entry: number) => line(new RegExp(`^dispatch: OB1_PLUGINS' entry ${entry} is no plugin of this image \\(a directory of plugins/ that holds an index\\.ts; a link is not followed\\) — no workflow is started for it$`));
    ok(noPlugin(5) && noPlugin(6) && noPlugin(8) && noPlugin(10) && noPlugin(11) && noPlugin(12) && noPlugin(13), "an entry whose directory is a link, a file or not there, or whose index.ts is missing, a directory or a link, is no plugin, as provisioning tells one: said by its place in the list");
    ok(line(/^dispatch: OB1_PLUGINS' entry 14 could not be read \(ENAMETOOLONG\) — /) && !got.lines.join("\n").includes(tooLong), "an entry whose read fails before it is known for a plugin is said by its place too");
    ok(line(/^dispatch: OB1_PLUGINS' entry 9 is no plugin's name — no workflow is started for it$/), "an entry that is no plugin's name is said by its place, and no directory is read through it");
    ok(!got.lines.join("\n").includes(pasted) && !got.lines.join("\n").includes("../plugins/example") && !got.lines.join("\n").includes("a-file"), "an entry that is no plugin is never said by its text: a key pasted into OB1_PLUGINS stays out of the log");
    ok(!got.lines.some((l) => l.includes("plugins/bare")) && !got.lines.some((l) => l.includes("plugins/sound")) && got.lines.length === 14, "a plugin with no workflows, and a sound one, say nothing", got.lines);

    // The set rule's order is provisioning's: plugins by name, then files by name, whatever order OB1_PLUGINS names
    // them in, and not the order of their joined paths (where `a-b/` sorts before `a/`).
    const order = join(root, "order");
    plant("a-b", "sound", { edit: (w) => { w.name = "a-b: one name in two plugins"; } }, order);
    plant("a", "taker", { declare: null, edit: (w) => { w.name = "a-b: one name in two plugins"; } }, order);
    plant("a", "other", {}, order);
    const ordered = readWorkflows(order, ["a-b", "a"]);
    ok([...ordered.startable.keys()].join() === "a/other" && ordered.lines.some((l) => /^dispatch: plugins\/a-b\/workflows\/sound\.json is not started: it breaks the workflow rules: workflow: its name \(a-b: one name in two plugins\) is plugins\/a\/workflows\/taker\.json's too/.test(l)),
      "a sound file of plugin a-b that takes the name of an undeclared file of plugin a is the later of the two, as provisioning orders them, and is not started", { started: [...ordered.startable.keys()], lines: ordered.lines });

    // A plugin's own words in a line of the start's log (a declared name, a workflow's name in n8n) bring no line of their own, and no 64 kB.
    const loud = join(root, "loud");
    plant("loud", "fine", {}, loud);
    declare("loud", `ghost\ndispatch: the REST core lists this coordinator's \`coordinate\` key\u001b[31m\u202e`, {}, loud);
    declare("loud", "g".repeat(64_000), {}, loud);
    plant("loud", "same-a", { edit: (w) => { w.name = `loud: one\u2028\u0000\u007f\u0085\u2029\u2066dispatch: forged`; } }, loud);
    plant("loud", "same-b", { edit: (w) => { w.name = `loud: one\u2028\u0000\u007f\u0085\u2029\u2066dispatch: forged`; } }, loud);
    const heard = readWorkflows(loud, ["loud"]);
    ok(heard.startable.has("loud/fine") && heard.lines.length >= 3 && heard.lines.every((l) => l.startsWith("dispatch: plugins/loud/") && l.length <= START_LINE_MAX + 7 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(l)) && START_LINE_MAX === 1000 && heard.lines.some((l) => l.endsWith("… (cut)") && l.length === START_LINE_MAX + 7) && heard.lines.some((l) => l.includes("its name (loud: one??????dispatch: forged)")) && heard.lines.some((l) => /ghost\?dispatch: the REST core lists/.test(l)),
      "a plugin's own words in a line of the start's log bring no line break, escape or direction mark, and a line is cut at its bound", heard.lines.map((l) => l.slice(0, 200)));

    if (process.getuid?.() !== 0) {
      const shut = join(root, "shut");
      plant("locked", "ok", {}, shut);
      plant("unreadable-file", "ok", {}, shut);
      plant("unreadable-file", "undeclared", { declare: null }, shut);
      chmodSync(join(shut, "unreadable-file", "workflows", "undeclared.json"), 0o000);
      plant("after", "ok", {}, shut);
      chmodSync(join(shut, "locked", "workflows"), 0o000);
      chmodSync(join(shut, "unreadable-file", "workflows", "ok.json"), 0o000);
      // The directory is opened again whatever the read does, so the suite's own cleanup can remove it.
      let r: ReturnType<typeof readWorkflows>;
      try { r = readWorkflows(shut, ["locked", "unreadable-file", "after"]); } finally { chmodSync(join(shut, "locked", "workflows"), 0o700); }
      ok([...r.startable.keys()].join() === "after/ok" && r.lines.some((l) => /^dispatch: plugins\/locked could not be read \(EACCES\)/.test(l)) && r.lines.some((l) => /^dispatch: plugins\/unreadable-file\/workflows\/ok\.json is not started: it could not be read \(EACCES\)$/.test(l)),
        "a directory or a file this process may not read is said as that, and the plugins after it are still read", r.lines);
      ok(r.lines.filter((l) => l.includes("unreadable-file/workflows/undeclared.json")).length === 1 && r.lines.some((l) => /unreadable-file\/workflows\/undeclared\.json is not started: it is not declared/.test(l)), "an undeclared file it may not read is said once, as undeclared", r.lines);
    }
  });

  // ── [4] the classification ────────────────────────────────────────────────
  await part("[4] what an end of the trigger's call means (answerOf, answerText, endSeen, heldPast, nothingSent)", async () => {
    const table: [string, TriggerEnd, string, string | null, boolean, boolean][] = [
      ["n8n's 200 with JSON", { kind: "answered", raw: `{"a":1}` }, "answered", null, true, false],
      ["a 200 that is not JSON", { kind: "bad_answer", code: "ANSWER_NOT_JSON" }, "failed", "ANSWER_NOT_JSON", true, false],
      ["a 200 too large", { kind: "bad_answer", code: "ANSWER_TOO_LARGE" }, "failed", "ANSWER_TOO_LARGE", true, false],
      ["a 500", { kind: "status", status: 500 }, "failed", "WORKFLOW_FAILED", true, true],
      ["a 403", { kind: "status", status: 403 }, "unavailable", "TRIGGER_REFUSED", false, false],
      ["a 404", { kind: "status", status: 404 }, "unavailable", "NOT_PUBLISHED", false, false],
      ["a 302", { kind: "status", status: 302 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a 503", { kind: "status", status: 503 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a 201", { kind: "status", status: 201 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a throw before anything was sent", { kind: "lost", sent: false }, "unavailable", "N8N_UNREACHABLE", false, false],
      ["a throw after, or a 200 whose body broke off", { kind: "lost", sent: true }, "outcome_unknown", "CONNECTION_LOST", false, true],
    ];
    for (const [name, end, outcome, code, seen, held] of table) {
      const a = answerOf(end);
      ok(a.outcome === outcome && (a.outcome === "answered" ? code === null : a.code === code) && same(readDispatchAnswer(JSON.parse(answerText(end))), a) && endSeen(end) === seen && heldPast(end) === held,
        `${name}: ${outcome}${code ? ` (${code})` : ""}; ${seen ? "an end, reported where the answer does not carry it" : "no end to report"}; its place ${held ? "held one grace more" : "let go at once"}`, a);
    }
    ok(answerText({ kind: "answered", raw: ` ${EXACT}\n` }) === `{"outcome":"answered","answer": ${EXACT}\n}`, "an answer's text is n8n's own, inside the answer, character for character");
    ok(same(Object.keys(REMEDIES).sort(), ["N8N_UNREACHABLE", "NOT_PUBLISHED", "TRIGGER_REFUSED"]) && Object.keys(REMEDIES).every((c) => (DISPATCH_CODES.unavailable as readonly string[]).includes(c)), "the three codes that name a fault of the stack's setting up each have what to do about it");
    const thrown = (code?: string) => Object.assign(new TypeError("x"), code === undefined ? {} : { code });
    ok(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"].every((c) => nothingSent(thrown(c))), "a refused connection and a name that does not resolve mean nothing was sent");
    ok(!["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"].some((c) => nothingSent(thrown(c))) && !nothingSent(thrown()) && !nothingSent(new DOMException("aborted", "AbortError")) && !nothingSent("ENOTFOUND"), "a reset, a timeout, an abort, and a throw with no code may each follow a request n8n took");
  });

  // ── [5] who may ask ───────────────────────────────────────────────────────
  await part("[5] the dispatch key: a request without it starts nothing, and it is asked for first", async () => {
    const before = n8nSeen.length;
    const linesBefore = lines.length;
    const r = request("ok");
    const none = await ask(d, r, { key: null });
    ok(none.status === DISPATCH_REFUSALS.UNAUTHORIZED && none.status === 401 && same(none.body, { code: "UNAUTHORIZED" }) && readDispatchRefusal(none.status, none.body) === "UNAUTHORIZED", "no key: 401 UNAUTHORIZED, and nothing more said to the asker", none);
    const wrong = await ask(d, r, { key: TRIGGER_KEY });
    ok(wrong.status === 401 && wrong.body?.code === "UNAUTHORIZED", "another of the stack's keys: 401", wrong);
    const near = await ask(d, r, { key: `${DISPATCH_KEY.slice(0, -1)}${DISPATCH_KEY.endsWith("0") ? "1" : "0"}` });
    ok(near.status === 401, "a key one character off: 401", near);
    ok(saidSince(linesBefore, /^dispatch: a request without this coordinator's dispatch key was refused \(UNAUTHORIZED\): if it is the REST core's, its OB1_DISPATCH_KEY is another value than this coordinator's$/) === 1, "it is said in the coordinator's log, once for the three: a REST core holding another value is found there", lines.slice(linesBefore));
    const elsewhereNoKey = await ask(d, r, { key: null, path: "/v1/relay" });
    const getNoKey = await ask(d, null, { key: null, method: "GET" });
    ok(elsewhereNoKey.status === 401 && getNoKey.status === 401, "without the key every path and method answers 401: the key is asked for before the route is read", { elsewhereNoKey, getNoKey });
    const get = await ask(d, null, { method: "GET" });
    const off = await ask(d, r, { path: "/v1/relay" });
    ok(get.status === 404 && same(get.body, { code: "NO_ROUTE" }) && off.status === 404, "with the key, a GET and another path are no route", { get, off });
    // The key before the body: the head of a request with no key and a body still to come is answered at once.
    const t0 = performance.now();
    const early = await raw(d.port, [head("x".repeat(200), null)], { waitMs: 1500 });
    ok(/^HTTP\/1\.1 401 /.test(early) && performance.now() - t0 < 1000, "the key is asked for before the body is read: a request with no key whose body never comes is answered 401 at its head", early.slice(0, 60));
    const noHost = await raw(d.port, [`POST ${DISPATCH_PATH} HTTP/1.0\r\ncontent-length: 2\r\n\r\n{}`], { waitMs: 1500 });
    const oddHost = await raw(d.port, [`POST ${DISPATCH_PATH} HTTP/1.1\r\nHost: ][\r\ncontent-length: 2\r\n\r\n{}`], { waitMs: 1500 });
    ok(/^HTTP\/1\.[01] 401 /.test(noHost) && /^HTTP\/1\.1 40[01] /.test(oddHost), "a request with no Host, or one that is no host, and no key is refused as any other, not a fault", { noHost: noHost.slice(0, 40), oddHost: oddHost.slice(0, 40) });
    ok(n8nSeen.length === before && d.places().length === 0 && apiSeen.length === 0, "none of them reached n8n, took a place or made a report");
  });

  // ── [6] a run started and answered ────────────────────────────────────────
  await part("[6] a dispatched run reaches the trigger with the trigger key and the handle alone, and its answer comes back", async () => {
    const r = request("ok");
    const got = await ask(d, r);
    ok(got.status === 200 && same(got.body, { outcome: "answered", answer: { count: 3 } }) && readDispatchAnswer(got.body) !== null, "the last node's answer comes back", got);
    const seen = seenAt("ok");
    ok(seen.length === 1 && seen[0]!.headers[TRIGGER_HEADER] === TRIGGER_KEY, "the trigger was called once, at /webhook/<plugin>/<workflow>, with the trigger key in x-ob1-trigger", seen.map((s) => s.path));
    ok(seen[0]!.body === JSON.stringify({ handle: r.handle }), "its body is the handle and nothing else: no input, no run, no deadline", seen[0]!.body);
    const sent = JSON.stringify(seen[0]!.headers) + seen[0]!.body;
    ok(!sent.includes(DISPATCH_KEY) && !sent.includes(COORDINATE_KEY) && !sent.includes(r.run) && seen[0]!.headers[DISPATCH_HEADER] === undefined && KEY_HEADERS.every((h) => seen[0]!.headers[h] === undefined), "n8n is sent neither the dispatch key, nor the coordinate key, nor the run's digest");
    ok(d.places().length === 0, "the run's place is let go as n8n answers");
    await Bun.sleep(60);
    await d.reported();
    ok(apiSeen.length === 0 && probes.length === 0, "nothing is reported for an end the answer carried: inside the deadline the answer is the word, and the REST core's own close records the end");

    const exact = await ask(d, request("exact"));
    ok(exact.status === 200 && exact.text === `{"outcome":"answered","answer":${EXACT}}`, "n8n's text is passed on as it came: a figure past 2^53, a trailing zero and a key given twice all reach the REST core", exact.text);
    const refused = await ask(d, request("refusal"));
    ok(refused.status === 200 && refused.body?.outcome === "answered" && refused.body.answer?.refusal?.code === "ALREADY", "a workflow's refusal is an answer like any other here: the REST core's to read", refused);
    const child = await ask(d, { ...request("declared", { deadlineMs: Date.now() + 1500 }), class: "background", root: newRun() });
    ok(child.body?.outcome === "answered", "a background run with a root is started as any other, until admission reads them", child);

    // Nothing of an answered run is kept: after 300 more of them, a full collection leaves about as many promises as before, not 300 more.
    const promises = () => { Bun.gc(true); return heapStats().objectTypeCounts.Promise ?? 0; };
    for (let i = 0; i < 20; i++) await ask(d, request("ok"));
    const before = promises();
    for (let i = 0; i < 300; i += 20) await Promise.all(Array.from({ length: 20 }, () => ask(d, request("ok"))));
    const after = promises();
    ok(after - before < 100, `an answered run leaves nothing behind in the dispatcher: 300 runs on, ${after - before} more promises are alive`, { before, after });
  });

  // ── [7] what is refused or answered with nothing started ─────────────────
  await part("[7] a request the coordinator does not start", async () => {
    const before = n8nSeen.length;
    const okBefore = seenAt("ok").length;
    const linesBefore = lines.length;
    const malformed = await ask(d, { ...request("ok"), handle: "nope" });
    ok(malformed.status === DISPATCH_REFUSALS.REFUSED_INPUT && malformed.status === 400 && malformed.body?.code === "REFUSED_INPUT" && /^handle is not 32/.test(malformed.body.problem), "a malformed request: 400 REFUSED_INPUT, naming the field", malformed);
    const noJson = await ask(d, "{ not JSON");
    ok(noJson.status === 400 && noJson.body?.code === "REFUSED_INPUT", "a body that is not JSON: 400", noJson);
    const withInput = await ask(d, { ...request("ok"), input: { content: "a thought" } });
    ok(withInput.status === 400 && /no part of a dispatch/.test(withInput.body?.problem ?? ""), "a request that carries the run's input is refused: none is ever sent on", withInput);
    // The listener's own bound on a body: 4096 bytes are read, one more is not.
    const padded = (bytes: number) => { const body = JSON.stringify(request("ok")); return body + " ".repeat(bytes - body.length); };
    const atBound = await ask(d, padded(4096));
    const pastBound = await ask(d, padded(4097)).catch((e: unknown) => ({ status: 0, body: undefined, text: String(e) }));
    ok(atBound.status === 200 && pastBound.status === 413 && readDispatchRefusal(pastBound.status, pastBound.body) === null, "a body of 4096 bytes is read, and one byte more is answered 413 by the listener itself, with no word of the coordinator's", { at: atBound.status, past: pastBound.status });
    const far = await ask(d, request("ok", { deadlineMs: Date.now() + DEFAULT_DEADLINE_S * 1000 + DEADLINE_SLACK_MS + 5000 }));
    ok(far.status === 400 && /^deadlineMs is past the workflow's declared deadline of 30 seconds$/.test(far.body?.problem ?? ""), "a deadline past the workflow's declared one, for a run that is its own root: 400, since no root run of it has one", far);
    ok(saidSince(linesBefore, /^dispatch: example\/ok, run [0-9a-f]{12}…: its deadline is past the workflow's declared 30 s — refused \(REFUSED_INPUT\); where every run of a workflow is refused so, the database's clock is ahead of this host's$/) === 1, "…and said, with what it means where every run is refused so");
    // The declared deadline is 2 s and the slack 1 s: a deadline 2.85 s away is within it, one 3.3 s away is not.
    const justIn = await ask(d, request("declared", { deadlineMs: Date.now() + 2000 + DEADLINE_SLACK_MS - 150 }));
    const justOut = await ask(d, request("declared", { deadlineMs: Date.now() + 2000 + DEADLINE_SLACK_MS + 300 }));
    const within = await ask(d, request("ok", { deadlineMs: Date.now() + DEFAULT_DEADLINE_S * 1000 }));
    ok(DEADLINE_SLACK_MS === 1000 && justIn.status === 200 && justOut.status === 400 && /declared deadline of 2 seconds/.test(justOut.body?.problem ?? "") && within.status === 200, "…by the workflow's own declaration, with one second of slack and no more; a deadline at the declared length is taken", { justIn: justIn.status, justOut: justOut.status, within: within.status });
    const past = await ask(d, request("ok", { deadlineMs: Date.now() - 1 }));
    ok(past.status === 200 && same(past.body, { outcome: "unavailable", code: "PAST_DEADLINE" }) && saidSince(linesBefore, /^dispatch: example\/ok, run [0-9a-f]{12}…: asked for at or past its deadline — unavailable \(PAST_DEADLINE\), nothing was started$/) === 1, "a run already past its deadline: unavailable (PAST_DEADLINE), and said", past);
    const unknown = await ask(d, request("no-such-workflow"));
    ok(unknown.status === 200 && same(unknown.body, { outcome: "unavailable", code: "NO_WORKFLOW" }) && saidSince(linesBefore, /^dispatch: no workflow an enabled plugin declares, with a file that keeps the rules, is "example\/no-such-workflow", as read at this coordinator's start — the run answers unavailable \(NO_WORKFLOW\); after a change to OB1_PLUGINS recreate the coordinator, and after one to a declaration or a workflow file rebuild the image first$/) === 1,
      "a workflow no plugin declares: unavailable (NO_WORKFLOW), said with what makes the coordinator read the files again", unknown);
    const unlisted = await ask(d, request("ok", { plugin: "unlisted" }));
    ok(unlisted.body?.code === "NO_WORKFLOW", "a workflow of a plugin that is not enabled: NO_WORKFLOW, though it is declared and its file is there", unlisted);
    const climbing = await ask(d, request("../../unlisted/workflows/ok"));
    ok(climbing.body?.code === "NO_WORKFLOW", "a name that climbs out is a name no declaration has: NO_WORKFLOW", climbing);
    // A child run is not held to its own workflow's declared deadline: its deadline is its parent's remaining time.
    const childFar = await ask(d, request("declared", { deadlineMs: Date.now() + 10_000, root: newRun() }));
    ok(childFar.status === 200 && childFar.body?.outcome === "answered", "a run with a root is taken with a deadline past its own workflow's declared one: a child's deadline is its parent's", childFar);
    // No run's deadline, a child's included, is further off than the longest a workflow may declare. A timer of 2^31 ms or more fires at once: a child 25 days out would be answered DEADLINE_PASSED on the spot.
    const linesAtCeiling = lines.length;
    for (const [what, at] of [["half a second past the longest a run may have and its slack", () => Date.now() + RUN_DEADLINE_MAX_S * 1000 + DEADLINE_SLACK_MS + 500], ["25 days off", () => Date.now() + 25 * 86_400_000], ["as far off as a whole number goes", () => Number.MAX_SAFE_INTEGER]] as const) {
      const far = await ask(d, request("declared", { deadlineMs: at(), root: newRun() }));
      ok(far.status === 400 && far.body?.code === "REFUSED_INPUT" && /more than 86400 seconds away/.test(String(far.body?.problem)), `a child run with a deadline ${what} is refused (REFUSED_INPUT), not started and not answered as past its deadline`, far);
    }
    // Inside the second's slack past it, a run is taken: the two clocks are read a moment apart.
    const underCeiling = await ask(d, request("ok", { deadlineMs: Date.now() + RUN_DEADLINE_MAX_S * 1000 + 300, root: newRun() }));
    ok(underCeiling.status === 200 && underCeiling.body?.outcome === "answered" && saidSince(linesAtCeiling, /^dispatch: example\/declared, run [0-9a-f]{12}…: its deadline is more than 86400 s away, the longest any run may have — refused \(REFUSED_INPUT\)$/) === 1, "one inside the slack is taken, and the refusal is said, once for its kind, the run by its first twelve digits", { underCeiling, lines: lines.slice(linesAtCeiling) });
    const longPast = await ask(d, request("ok", { deadlineMs: Date.now() - 2 * 86_400_000, root: newRun() }));
    ok(longPast.status === 200 && longPast.body?.code === "PAST_DEADLINE", "a deadline two days gone is past, not too far: the ceiling is of what is ahead", longPast);
    ok(n8nSeen.length === before + 5 && seenAt("ok").length === okBefore + 3 && d.places().length === 0, "only the five sound ones reached n8n, and no place is left");
    // What a request names reaches the log cut to 200 characters, with nothing in it but printable ASCII.
    const said: string[] = [];
    const fresh = start({ log: (l) => said.push(l) });
    try {
      await ask(fresh, request(`e\u00e9\u2028\u202e\u0085\n\u001b\u007f${"x".repeat(240)}`));
      const quoted = said[0]?.match(/is ("[^"]*"), as read/)?.[1] ?? "";
      ok(said.length === 1 && quoted.length === 202 && quoted.startsWith(`"example/e???????xxx`) && /^[\x20-\x7e]*$/.test(quoted) && !/[\u00e9\u2028\u202e\u0085]/.test(said[0] ?? "\u2028"), "a name a request gives is said cut to 200 characters, each one outside printable ASCII as a question mark: no line break or direction mark of its own reaches the log", said);
    } finally { await fresh.stop(); }
  });

  // ── [8] n8n says nothing ran ──────────────────────────────────────────────
  await part("[8] n8n answers 403 or 404, or cannot be reached: nothing ran", async () => {
    const linesBefore = lines.length;
    const forbidden = request("forbidden"), unpublished = request("unpublished");
    const f = await ask(d, forbidden);
    ok(f.status === 200 && same(f.body, { outcome: "unavailable", code: "TRIGGER_REFUSED" }), "a 403: unavailable (TRIGGER_REFUSED)", f);
    const u = await ask(d, unpublished);
    ok(same(u.body, { outcome: "unavailable", code: "NOT_PUBLISHED" }), "a 404: unavailable (NOT_PUBLISHED)", u);
    ok(d.places().length === 0, "the place is let go at once: nothing of n8n's runs on");
    const again = await ask(d, { ...forbidden, handle: newHandle() });
    ok(again.status === 200 && seenAt("forbidden").length === 2, "…so the run's place is free for a further execution at once");
    const down = start({ n8n: `http://127.0.0.1:${closedPort}` });
    try {
      const r = await ask(down, request("ok"));
      ok(same(r.body, { outcome: "unavailable", code: "N8N_UNREACHABLE" }) && down.places().length === 0, "a refused connection: unavailable (N8N_UNREACHABLE), the place let go at once", r);
    } finally { await down.stop(); }
    ok(saidSince(linesBefore, /unavailable \(TRIGGER_REFUSED\), n8n's status 403 — this coordinator's OB1_TRIGGER_KEY is not the value provisioning gave n8n: set one value in the env file, run provisioning and recreate the coordinator$/) === 1
      && saidSince(linesBefore, /unavailable \(NOT_PUBLISHED\), n8n's status 404 — n8n has no workflow published at that path: run provisioning \(bun deploy\/orchestration\/provision\.ts\)$/) === 1
      && saidSince(linesBefore, /unavailable \(N8N_UNREACHABLE\) — n8n is not up, or not on this coordinator's network: bring the orchestration profile up$/) === 1,
      "each is said with what to do about it", lines.slice(linesBefore));
  });

  // ── [9] a workflow that fails ─────────────────────────────────────────────
  await part("[9] n8n answers 500: the run failed, and its place is held one hold grace", async () => {
    const linesBefore = lines.length;
    const wall = Date.now();
    const r = request("fails", { class: "background" });
    const got = await ask(d, r);
    const answeredAt = performance.now();
    ok(got.status === 200 && same(got.body, { outcome: "failed", code: "WORKFLOW_FAILED" }), "failed (WORKFLOW_FAILED): n8n's own words are not passed on", got);
    const held = d.places();
    ok(held.length === 1 && same({ ...held[0], since: 0 }, { run: r.run, plugin: "example", workflow: "fails", class: "background", since: 0, state: "held" }) && held[0]!.since >= wall && held[0]!.since <= Date.now(), "its place is held, with its class and when it was taken: a node n8n began may still run", held);
    // Asked for again under another workflow's name first: a place is a run's, and the line names the workflow that holds it, not the one asked for.
    const okSeen = seenAt("ok").length;
    const asAnother = await ask(d, { ...r, handle: newHandle(), workflow: "ok" });
    ok(asAnother.status === 409 && seenAt("fails").length === 1 && seenAt("ok").length === okSeen && saidSince(linesBefore, /^dispatch: example\/fails, run [0-9a-f]{12}… was asked for again while an execution of it holds its place — refused \(RUN_IN_FLIGHT\)$/) === 1 && saidSince(linesBefore, /example\/ok, run .* was asked for again/) === 0,
      "a request for the run under another workflow's name meanwhile is refused (RUN_IN_FLIGHT) and starts nothing, and the line names the workflow that holds the place", asAnother);
    const second = await ask(d, { ...r, handle: newHandle() });
    ok(second.status === DISPATCH_REFUSALS.RUN_IN_FLIGHT && second.status === 409 && same(second.body, { code: "RUN_IN_FLIGHT" }) && seenAt("fails").length === 1, "…and so is a second request under its own: two executions are never in flight together", second);
    const other = await ask(d, request("ok"));
    ok(other.body?.outcome === "answered", "another run is started meanwhile");
    ok(await until(() => d.places().length === 0), "the place is let go");
    const heldMs = performance.now() - answeredAt;
    ok(heldMs >= NODE_MS - 30 && heldMs < NODE_MS + LATE, `…one hold grace after the answer, not before and not long after (${Math.round(heldMs)} ms of ${NODE_MS})`);
    const third = await ask(d, { ...r, handle: newHandle() });
    ok(third.status === 200 && seenAt("fails").length === 2, "after it, the run can be asked for again");
    // The hold is the node timeout's length, not the execution timeout's: here the two are 200 ms and 5 s.
    const slow = request("fails-slow");
    await ask(d, slow);
    const at = performance.now();
    ok(await until(() => !d.places().some((p) => p.run === slow.run), 2500) && performance.now() - at < NODE_MS + LATE, `a workflow whose execution timeout is 5 s is held its longest node timeout, 200 ms, and no more (${Math.round(performance.now() - at)} ms)`);
    // …and it is one grace, not several: a grace of 900 ms is over within 1.6 s, where three would take 2.7 s.
    const long = request("fails-long");
    await ask(d, long);
    const at2 = performance.now();
    ok(await until(() => !d.places().some((p) => p.run === long.run), 4000) && performance.now() - at2 >= LONG_MS - 30 && performance.now() - at2 < LONG_MS + LATE, `a hold grace of 900 ms is held 900 ms, once (${Math.round(performance.now() - at2)} ms)`);
    await until(() => d.places().length === 0);
    await d.reported();
    ok(apiSeen.length === 0, "no end inside the deadline is reported, a failure's no more than a value's");
  });

  // ── [10] answers that will not do ─────────────────────────────────────────
  await part("[10] a 200 that is not JSON, is too large or breaks off, and a status that is none of the four", async () => {
    const t = await ask(d, request("text"));
    ok(same(t.body, { outcome: "failed", code: "ANSWER_NOT_JSON" }), "a 200 whose body is not JSON: failed (ANSWER_NOT_JSON)", t);
    const l = await ask(d, request("large"));
    ok(same(l.body, { outcome: "failed", code: "ANSWER_TOO_LARGE" }) && l.text.length < 200, `a 200 past ${DISPATCH_ANSWER_MAX} bytes: failed (ANSWER_TOO_LARGE), and none of it is passed on`, l.text.slice(0, 120));
    const c = await ask(d, request("chunked"));
    ok(same(c.body, { outcome: "failed", code: "ANSWER_TOO_LARGE" }), "the same where n8n says no length: the body is counted as it comes", c.text.slice(0, 120));
    ok(d.places().length === 0, "after a 200 the place is let go at once: the execution is over");
    for (const [workflow, status] of [["no-content", 204], ["created", 201]] as const) {
      const r = request(workflow);
      const got = await ask(d, r);
      ok(same(got.body, { outcome: "outcome_unknown", code: "TRIGGER_STATUS" }) && d.places().some((p) => p.run === r.run && p.state === "held"), `a ${status} is no 200: outcome_unknown (TRIGGER_STATUS), its place held one grace`, got);
    }
    const moved = request("moved");
    const m = await ask(d, moved);
    ok(same(m.body, { outcome: "outcome_unknown", code: "TRIGGER_STATUS" }), "a redirect: outcome_unknown (TRIGGER_STATUS)", m);
    ok(elsewhereHits === 0, "…and it is not followed: the trigger key goes to n8n and nowhere else");
    ok(d.places().some((p) => p.run === moved.run && p.state === "held"), "its place is held one grace: what ran is not known");
    const breaking = start({ n8n: `http://127.0.0.1:${breaker.port}` });
    try {
      const r = request("ok");
      const got = await ask(breaking, r);
      ok(same(got.body, { outcome: "outcome_unknown", code: "CONNECTION_LOST" }) && breaking.places().some((p) => p.run === r.run && p.state === "held"), "a 200 whose body breaks off: outcome_unknown (CONNECTION_LOST), its place held: the run ran, and its end is not known", got);
    } finally { await breaking.stop(); }
    await until(() => d.places().length === 0);
  });

  // ── [11] the deadline ─────────────────────────────────────────────────────
  section("[11] a stand-in that never answers: at the deadline the run's outcome is not known, and its place is held until the hold's limit");
  for (const DEADLINE of [250, 600]) await part(`[11] a deadline ${DEADLINE} ms away`, async () => {
    // The limit: the later of the deadline and the execution timeout (300 ms), plus the hold grace. Each side of the "later" has its run.
    const limit = Math.max(DEADLINE, EXECUTION_S * 1000) + NODE_MS;
    const linesBefore = lines.length;
    const t0 = performance.now();
    const r = request("silent", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, r);
    const answeredMs = performance.now() - t0;
    ok(got.status === 200 && same(got.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), `at the deadline the REST core is told outcome_unknown (DEADLINE_PASSED)`, got);
    ok(answeredMs >= DEADLINE - 30 && answeredMs < DEADLINE + 200, `…at the deadline, not before, and within the margin a sender waits (${Math.round(answeredMs)} ms of ${DEADLINE})`);
    const seen = seenOf(r);
    ok(seen !== undefined && !seen.aborted && d.places().some((p) => p.run === r.run && p.state === "waiting"), "its place is still held and n8n's connection kept: n8n may yet answer");
    const second = await ask(d, { ...r, handle: newHandle(), deadlineMs: Date.now() + 5000 });
    ok(second.status === 409 && seenAt("silent").filter((s) => !s.aborted).length === 1, "a second request for it meanwhile is refused (RUN_IN_FLIGHT)", second);
    ok(await until(() => !d.places().some((p) => p.run === r.run)), "the place is let go");
    const gone = performance.now() - t0;
    ok(gone >= limit - 30 && gone < limit + LATE, `…at the later of the deadline and the execution timeout, plus one hold grace (${Math.round(gone)} ms of ${limit})`);
    ok(await until(() => seen?.aborted === true), "n8n's connection is dropped then");
    await d.reported();
    ok(reportsOf(r.run).length === 0, "no end is reported: none was seen, and the REST core's sweep closes the run");
    if (DEADLINE === 250) ok(saidSince(linesBefore, /example\/silent, run [0-9a-f]{12}…: no answer from n8n by its deadline/) === 1 && saidSince(linesBefore, /example\/silent.*the connection is dropped and its place let go/) === 1, "both are said, the run named by the start of its digest");
  });

  // ── [12] a late end ───────────────────────────────────────────────────────
  await part("[12] an end the answer did not carry is reported: one after the deadline, and one nobody was there to hear", async () => {
    const DEADLINE = 150;
    const late = request("late-ok", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, late);
    ok(same(got.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }) && reportsOf(late.run).length === 0 && d.places().some((p) => p.run === late.run), "at the deadline: outcome_unknown, nothing reported yet, the place held", got);
    ok(await until(() => reportsOf(late.run).length === 1), "when n8n answers 200, the end is reported: the one word the REST core gets of it");
    const told = reportsOf(late.run)[0];
    ok(told?.headers[KEY_HEADERS[0]] === COORDINATE_KEY && told.body === JSON.stringify({ run: late.run }), "…at /v1/run-end, with the coordinate key and the run's digest alone", told);
    const reported = JSON.stringify(told?.headers) + told?.body;
    ok(!reported.includes(TRIGGER_KEY) && !reported.includes(DISPATCH_KEY) && !reported.includes(late.handle), "the REST core is sent neither the trigger key, nor the dispatch key, nor the handle");
    ok(await until(() => !d.places().some((p) => p.run === late.run), 300), "…and the place is let go");
    ok(seenOf(late)?.aborted === false, "n8n's connection was kept to its answer, not dropped");
    // "At once" against a grace: here the grace is 900 ms, and the place goes within 300 ms of the report.
    const longLate = request("late-ok-long", { deadlineMs: Date.now() + DEADLINE });
    await ask(d, longLate);
    ok(await until(() => reportsOf(longLate.run).length === 1) && (await until(() => !d.places().some((p) => p.run === longLate.run), 300)), "after a late 200 the place goes at once, not one hold grace on");

    const fail = request("late-fail", { deadlineMs: Date.now() + DEADLINE });
    const first = await ask(d, fail);
    ok(same(first.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), "a workflow that fails after its deadline is first answered as any that has not answered", first);
    ok(await until(() => reportsOf(fail.run).length === 1), "when n8n answers 500 after the deadline, the end is reported too");
    const at = performance.now();
    ok(d.places().some((p) => p.run === fail.run && p.state === "held"), "…and the place is held one hold grace from that answer");
    ok(await until(() => !d.places().some((p) => p.run === fail.run)) && performance.now() - at >= NODE_MS - 40 && performance.now() - at < NODE_MS + LATE, `…and let go after it (${Math.round(performance.now() - at)} ms of ${NODE_MS})`);

    // A late answer that is no end: n8n says, after the deadline, that it ran nothing.
    const missing = request("late-missing", { deadlineMs: Date.now() + DEADLINE });
    await ask(d, missing);
    ok(await until(() => !d.places().some((p) => p.run === missing.run)) && (await Bun.sleep(60), await d.reported(), reportsOf(missing.run).length === 0), "a late 404 is no end: nothing is reported, and the place goes");

    // Nobody there to hear: the REST core's request is gone before n8n answers, inside the deadline.
    const unheard = request("late-ok");
    const body = JSON.stringify(unheard);
    await raw(d.port, [head(body) + body], { waitMs: 100 });
    ok(await until(() => reportsOf(unheard.run).length === 1), "an answer inside the deadline whose asker has gone is carried by nothing, so its end is reported");
    await d.reported();
    ok([late, longLate, fail, unheard].every((r) => reportsOf(r.run).length === 1), "each such end is reported once");
  });

  // ── [13] a dropped connection ─────────────────────────────────────────────
  await part("[13] a stand-in that drops the connection: lost after the hand-off", async () => {
    const dropping = start({ n8n: `http://127.0.0.1:${dropper.port}` });
    try {
      const reportsBefore = apiSeen.length;
      const r = request("ok");
      const got = await ask(dropping, r);
      const at = performance.now();
      ok(got.status === 200 && same(got.body, { outcome: "outcome_unknown", code: "CONNECTION_LOST" }), "outcome_unknown (CONNECTION_LOST): the request was sent, so the run may have run", got);
      ok(dropping.places().some((p) => p.run === r.run && p.state === "held"), "its place is held one hold grace, so nothing is started beside what may still run");
      ok(await until(() => dropping.places().length === 0) && performance.now() - at >= NODE_MS - 30 && performance.now() - at < NODE_MS + LATE, "…and let go after it");
      await dropping.reported();
      ok(apiSeen.length === reportsBefore, "no end is reported for a lost run");
    } finally { await dropping.stop(); }
  });

  // ── [14] the report ───────────────────────────────────────────────────────
  await part("[14] a late end's report the REST core does not take", async () => {
    // Eight late ends at once, seven with answers of their own from the REST core.
    const plans: Record<string, number[]> = { taken: [503, 503], given_up: [503, 503, 503], unauthorized: [401], no_run: [404], fault: [500], moved: [307], accepted: [202], plain: [] };
    const runs = Object.fromEntries(Object.keys(plans).map((k) => [k, request("late-ok", { deadlineMs: Date.now() + 150 })])) as Record<string, DispatchRequest>;
    for (const [k, plan] of Object.entries(plans)) apiPlan.set(runs[k]!.run, [...plan]);
    const linesBefore = lines.length;
    const elsewhereBefore = elsewhereHits;
    await Promise.all(Object.values(runs).map((r) => ask(d, r)));
    ok(await until(() => Object.values(runs).every((r) => reportsOf(r.run).length >= 1)), "each late end is reported");
    await d.reported();
    const tries = (k: string) => reportsOf(runs[k]!.run).length;
    const saidOf = (k: string, re: RegExp) => lines.slice(linesBefore).some((l) => l.includes(`run ${runs[k]!.run.slice(0, 12)}…`) && re.test(l));
    ok(tries("plain") === 1 && tries("taken") === 3 && new Set(reportsOf(runs.taken!.run).map((x) => x.body)).size === 1, "a 503 (the run's calls in flight, or the store away) is tried again, the same words each time, until it is taken", tries("taken"));
    ok(tries("accepted") === 1 && saidOf("accepted", /was not recorded: the REST core answered 202 at \/v1\/run-end/), "a 2xx that is not the route's 200 is no report taken: said, and not tried again");
    // Over the whole log, not this section's part: a line of one kind is said once a minute, and an earlier section's report would have had it.
    ok(!lines.some((l) => /answered 200 at/.test(l)) && !saidOf("plain", /recorded/), "a report the REST core took writes no line, here or in any section before", lines.filter((l) => /answered 200 at/.test(l)));
    ok(tries("given_up") === 3 && saidOf("given_up", /^dispatch: the late end of example\/late-ok, run [0-9a-f]{12}… was not recorded: the REST core answered 503 at \/v1\/run-end — the run is closed by its sweep all the same$/) && !saidOf("taken", /not recorded/), "after its tries it is left, and said: the sweep closes the run all the same", lines.slice(linesBefore));
    ok(tries("unauthorized") === 1 && saidOf("unauthorized", /answered 401 at \/v1\/run-end \(OB1_COORDINATE_KEY is not a `coordinate` key it lists, or is revoked\)/), "a refusal that is no \"try again\" (401) is not tried again, and says what to look at");
    ok(tries("no_run") === 1 && saidOf("no_run", /answered 404 at \/v1\/run-end/) && tries("fault") === 1 && saidOf("fault", /answered 500 at \/v1\/run-end/), "nor is a 404 (no such run), nor a 500, and each is said: a 503 alone asks for another try");
    ok(tries("moved") === 1 && elsewhereHits === elsewhereBefore && saidOf("moved", /answered 307 at \/v1\/run-end/), "a redirect is not followed: the coordinate key goes to the REST core and nowhere else", { tries: tries("moved"), elsewhere: elsewhereHits - elsewhereBefore });
    ok(REPORT_WAITS_MS.join() === "250,1000,4000" && REPORT_TIMEOUT_MS === 10_000, "outside a suite the further tries come 250 ms, 1 s and 4 s apart, each waiting 10 s for its answer");

    // No answer at all: a REST core that takes the connection and drops it, three times; and one that takes it and says nothing.
    const deaf = await rawServer((socket) => socket.destroy());
    const unheard = start({ api: `http://127.0.0.1:${deaf.port}` });
    try {
      await ask(unheard, request("late-ok", { deadlineMs: Date.now() + 150 }));
      ok(await until(() => deaf.hits() === 3) && (await unheard.reported(), deaf.hits() === 3) && lines.some((l) => /was not recorded: the REST core did not answer at \/v1\/run-end/.test(l)), "with no answer from the REST core the report is tried again as after a 503, then left and said", deaf.hits());
    } finally { await unheard.stop(); deaf.close(); }
    const mute = await rawServer(() => {});
    const patient = start({ api: `http://127.0.0.1:${mute.port}`, reportTimeoutMs: 120 });
    try {
      const t0 = performance.now();
      await ask(patient, request("late-ok", { deadlineMs: Date.now() + 150 }));
      ok(await until(() => mute.hits() === 3, 4000) && (await patient.reported(), performance.now() - t0 >= LATE_MS + 3 * 120 - 40), "a REST core that takes a report and says nothing is waited on for the report's own bound, each try", { hits: mute.hits(), ms: Math.round(performance.now() - t0) });
    } finally { await patient.stop(); }
    // The stop ends a report on its way, and its tries.
    const stuck = start({ api: `http://127.0.0.1:${mute.port}`, reportWaitsMs: [] });
    try {
      const hitsBefore = mute.hits();
      const linesBeforeStop = lines.length;
      await Promise.all([1, 2, 3].map(() => ask(stuck, request("late-ok", { deadlineMs: Date.now() + 150 }))));
      ok(await until(() => mute.hits() === hitsBefore + 3), "three reports are on their way to a REST core that does not answer");
      const t0 = performance.now();
      await stuck.stop();
      await stuck.reported();
      // One line for the three, written by the stop: a line a kind a minute would name the first and never count the others.
      ok(performance.now() - t0 < 1500 && mute.hits() === hitsBefore + 3 && saidSince(linesBeforeStop, /^dispatch: the late end of example\/late-ok, run [0-9a-f]{12}… may not have been recorded: the coordinator stopped before the REST core took its report at \/v1\/run-end \(and 2 more late ends the same\)$/) === 1 && saidSince(linesBeforeStop, /recorded/) === 1,
        "a stop ends them, and says in one line that the three ends may not have been recorded: nothing of the dispatch goes on for the report's ten seconds", { ms: Math.round(performance.now() - t0), lines: lines.slice(linesBeforeStop) });
    } finally { await stuck.stop(); mute.close(); }

    // A stop that cut no report says nothing of one, and one that cut two names one and counts one more.
    const quiet: string[] = [];
    await start({ log: (l) => quiet.push(l) }).stop();
    ok(!quiet.some((l) => /late end/.test(l)), "a stop that cut no report writes no line of one", quiet);
    const deaf2 = await rawServer(() => {});
    const pair: string[] = [];
    const two = start({ api: `http://127.0.0.1:${deaf2.port}`, reportWaitsMs: [], log: (l) => pair.push(l) });
    try {
      const asked = [1, 2].map(() => request("late-ok", { deadlineMs: Date.now() + 150 }));
      await Promise.all(asked.map((r) => ask(two, r)));
      await until(() => deaf2.hits() === 2);
      await two.stop();
      const ofEnds = pair.filter((l) => /late end/.test(l));
      ok(ofEnds.length === 1 && asked.some((r) => ofEnds[0]!.includes(`run ${r.run.slice(0, 12)}…`)) && / \(and 1 more late end the same\)$/.test(ofEnds[0]!), "a stop that cut two names one of them and counts one more", pair);
    } finally { await two.stop(); deaf2.close(); }

    // A stop ends the waiting between tries.
    const waiting = start({ reportWaitsMs: [60_000] });
    try {
      const r = request("late-ok", { deadlineMs: Date.now() + 150 });
      apiPlan.set(r.run, [503, 503]);
      const before = lines.length;
      await ask(waiting, r);
      ok(await until(() => reportsOf(r.run).length === 1), "a report refused 503 waits for its next try");
      // The dispatcher has read the 503 a moment after the stand-in sent it: either side of that moment, the stop ends the tries and says so.
      const t0 = performance.now();
      await waiting.stop();
      await waiting.reported();
      ok(performance.now() - t0 < 1500 && reportsOf(r.run).length === 1 && saidSince(before, /the late end of example\/late-ok, run [0-9a-f]{12}… may not have been recorded: the coordinator stopped before the REST core took its report at \/v1\/run-end$/) === 1 && saidSince(before, /was not recorded/) === 0, "a stop ends that wait: no further try is made, and the stop says it, in its own line and no other", { ms: Math.round(performance.now() - t0), tries: reportsOf(r.run).length, lines: lines.slice(before) });
    } finally { await waiting.stop(); }

    // Nothing of a late end, or of a report tried again, is kept either: 60 of each on, a full collection finds about as many promises as before.
    const promises = () => { Bun.gc(true); return heapStats().objectTypeCounts.Promise ?? 0; };
    await until(() => d.places().length === 0);
    await d.reported();
    const base = promises();
    const batch = Array.from({ length: 60 }, () => request("late-ok", { deadlineMs: Date.now() + 150 }));
    for (const r of batch) apiPlan.set(r.run, [503]);
    await Promise.all(batch.map((r) => ask(d, r)));
    ok(await until(() => batch.every((r) => reportsOf(r.run).length === 2), 5000), "60 late ends are each reported, and each report tried a second time");
    await d.reported();
    await until(() => d.places().length === 0);
    const kept = promises() - base;
    ok(kept < 30, `a run answered at its deadline, its late end and its report's wait leave nothing behind: ${kept} more promises are alive after 60 of them`, { base, kept });
  });

  // ── [15] what is said ─────────────────────────────────────────────────────
  await part("[15] the lines: one a kind in a while, and never a key or a handle", async () => {
    const quiet: string[] = [];
    const q = start({ log: (l) => quiet.push(l), sayEveryMs: 400 });
    try {
      for (let i = 0; i < 3; i++) await ask(q, request("unpublished"));
      ok(quiet.filter((l) => /NOT_PUBLISHED/.test(l)).length === 1, "three runs that end the same way in a row are one line", quiet);
      await ask(q, request("forbidden"));
      ok(quiet.filter((l) => /TRIGGER_REFUSED/.test(l)).length === 1, "another kind of end is a line of its own");
      await ask(q, request("fails"));
      await ask(q, request("fails-slow"));
      ok(quiet.filter((l) => /WORKFLOW_FAILED/.test(l)).length === 2 && quiet.some((l) => l.includes("example/fails-slow, run ")), "one code from two workflows is two kinds: each workflow's first is said");
      await Bun.sleep(420);
      await ask(q, request("unpublished"));
      ok(quiet.filter((l) => /NOT_PUBLISHED/.test(l)).length === 2 && /\(and 2 more like it since the last such line\)$/.test(quiet.at(-1) ?? ""), "after the while, the next says how many it stood for", quiet.at(-1));
      for (let i = 0; i < 3; i++) await ask(q, request(`no-such-${i}`));
      ok(quiet.filter((l) => /NO_WORKFLOW/.test(l)).length === 1, "names no declaration has are one kind, however many are asked for: the lines are bounded by the files");
      await ask(q, request("ok"));
      ok(!quiet.some((l) => l.includes("example/ok, run ")), "a run that is answered says nothing");
    } finally { await q.stop(); }
    // A log that throws costs its line and nothing else.
    const loud = start({ log: () => { throw new Error("the log is broken"); }, onChange: () => { throw new Error("so is the listener"); } });
    try {
      const r = request("fails");
      const got = await ask(loud, r);
      ok(same(got.body, { outcome: "failed", code: "WORKFLOW_FAILED" }) && (await until(() => loud.places().length === 0, 2000)), "a log, or a listener for places, that throws costs its own line: the run is answered and its place let go", got);
    } finally { await loud.stop(); }
    const all = [...lines, ...quiet].join("\n");
    ok(lines.length > 5 && ![DISPATCH_KEY, TRIGGER_KEY, COORDINATE_KEY].some((k) => all.includes(k)), `no line of this suite's (${lines.length + quiet.length}) holds a key`);
    ok(handles.length > 40 && !handles.some((h) => all.includes(h)), `…nor one of its ${handles.length} handles`);
    ok([...lines, ...quiet].every((l) => l.startsWith("dispatch: ")), "each is the dispatch's, by its first word");
  });

  // ── [16] the stop ─────────────────────────────────────────────────────────
  await part("[16] the coordinator's stop: no new run from when it is asked for, and those waiting answered when it comes", async () => {
    const s = start();
    const failed = request("fails");
    await ask(s, failed);
    const r = request("silent");
    const waiting = ask(s, r);
    ok(await until(() => s.places().length === 2 && seenOf(r) !== undefined) && s.places().some((p) => p.run === failed.run && p.state === "held"), "one run is in flight, and another's place is held past its end");
    const seen = seenOf(r);

    // The stop asked for: nothing new is started, and what waits goes on.
    const before = n8nSeen.length;
    s.quiesce();
    const refused = await ask(s, request("ok"));
    ok(refused.status === DISPATCH_REFUSALS.STOPPING && refused.status === 503 && same(refused.body, { code: "STOPPING" }) && n8nSeen.length === before, "from the moment the stop is asked for, a new request is refused (STOPPING) and starts nothing", refused);
    ok(s.places().some((p) => p.run === r.run && p.state === "waiting") && seen?.aborted === false, "…while the run in flight goes on waiting for its answer");

    const stopping = s.stop();
    const again = s.stop();
    const got = await waiting;
    ok(got.status === 200 && same(got.body, { outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" }), "at the stop its request is answered: outcome_unknown (COORDINATOR_STOPPED)", got);
    ok(again === stopping, "a second stop is the first's own: it waits on it, and answers no sooner");
    await stopping;
    ok(s.places().length === 0 && (await until(() => seen?.aborted === true)), "both places are let go, and the waiting run's connection to n8n dropped");
    const after = await ask(s, request("ok")).then((x) => x.status, () => "refused");
    ok(after === "refused", "and the listener is gone", after);

    // A request whose head arrives before the stop and whose body after: refused or dropped, and nothing started. Once
    // with the stop only asked for, once with the stop itself.
    for (const [how, act] of [["asked for", (x: Dispatcher) => x.quiesce()], ["come", (x: Dispatcher) => void x.stop()]] as const) {
      const s2 = start();
      try {
        const r2 = request("ok");
        const body = JSON.stringify(r2);
        const got2 = await raw(s2.port, [head(body), body], { between: () => act(s2) });
        await Bun.sleep(50);
        ok((/^HTTP\/1\.1 503 /.test(got2) || (how === "come" && got2 === "")) && seenOf(r2) === undefined && s2.places().length === 0, `a request whose body comes after the stop has ${how} starts nothing`, got2.slice(0, 60));
      } finally { await s2.stop(); }
    }
  });

  // ── [17] the coordinator's own start and stop ─────────────────────────────
  await part("[17] the coordinator starts the listener where the dispatch key is set, and not where it is not; its ask at the start, and what that reads of an answer", async () => {
    const env = { PATH: process.env.PATH ?? "", [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY, OB1_PLUGINS: "example,broken", OB1_LISTEN_HOST: "127.0.0.1" };
    const tree = join(root, "tree");
    plant("example", "ok", {}, tree);
    plant("example", "unpublished", {}, tree);
    plant("example", "late-ok", {}, tree);
    plant("broken", "undeclared", { declare: null }, tree);
    const planted = { port: 0, n8n: `http://127.0.0.1:${n8n.port}`, api: `http://127.0.0.1:${api.port}`, pluginsDir: tree, probeWaitsMs: [20, 20] };
    // A pass that takes most of a second to end once told to, and ends by itself if the suite is gone.
    const slowPass = join(root, "slow-pass.ts");
    const passUp = join(root, "slow-pass.up");
    writeFileSync(slowPass, `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 700));\nprocess.on("SIGINT", () => setTimeout(() => process.exit(0), 700));\nconst parent = process.ppid;\nsetInterval(() => { if (process.ppid !== parent) process.exit(0); }, 250);\nawait Bun.write(${JSON.stringify(passUp)}, "up");\n`);
    const running: { stop(signal: "SIGTERM"): void; done: Promise<number> }[] = [];
    const begin = (over: Partial<Parameters<typeof coordinate>[0]>, said: string[]) => {
      const c = coordinate({ env, sql: null, asOwnUsers: false, children: [], writer: { out: (l) => void said.push(l), err: (l) => void said.push(l) }, dispatch: planted, ...over });
      running.push(c);
      return c;
    };
    // The environment as an operator's might be: their own exemption, in the upper-case spelling alone.
    const kept = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    try {
      process.env.NO_PROXY = "corp.example";
      delete process.env.no_proxy;
      const said: string[] = [];
      const probesBefore = probes.length;
      const c = begin({ children: [{ ...CHILDREN["board-sync"], script: slowPass, args: () => [] }] }, said);
      const line = said.find((l) => /^coordinator: starts the runs the REST core asks for, on :\d+\/v1\/dispatch \(OB1_DISPATCH_KEY\) — 3 workflows the enabled plugins declare: example\/late-ok, example\/ok, example\/unpublished$/.test(l));
      const port = Number(line?.match(/on :(\d+)\//)?.[1]);
      ok(line !== undefined, "it says where it listens and which workflows it starts", said);
      ok(said.some((l) => l === `dispatch: plugins/broken/workflows/undeclared.json is not started: it is not declared: plugins/broken/workflows.json has no "undeclared", so no operation runs it`), "what it will not start is said in its own log at its start", said);
      ok(process.env.NO_PROXY === "corp.example,127.0.0.1" && process.env.no_proxy === process.env.NO_PROXY, "n8n's and the REST core's hosts are kept off any proxy, after the operator's own exemptions, the one value in both spellings", { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy });
      ok(await until(() => said.some((l) => l === "dispatch: the REST core lists this coordinator's `coordinate` key (asked at /v1/run-end for a run that is not there: 404 RUN_NOT_FOUND)")) && probes.length === probesBefore + 1 && probes.at(-1)?.headers[KEY_HEADERS[0]] === COORDINATE_KEY,
        "at its start it asks the REST core, once, whether it lists the coordinate key, and says that it does", said);
      const r = request("ok");
      const got = await ask({ port }, r);
      ok(got.body?.outcome === "answered" && seenOf(r) !== undefined, "a request to it starts the run", got);
      await ask({ port }, request("unpublished"));
      ok(said.some((l) => /^dispatch: example\/unpublished, run [0-9a-f]{12}…: unavailable \(NOT_PUBLISHED\), n8n's status 404 — /.test(l)), "the dispatch's own lines reach the coordinator's log");
      const late = request("late-ok", { deadlineMs: Date.now() + 150 });
      await ask({ port }, late);
      ok(await until(() => reportsOf(late.run).length === 1), "a late end is reported to the REST core it was given");
      ok(!said.join("\n").includes(DISPATCH_KEY) && !said.join("\n").includes(TRIGGER_KEY) && !said.join("\n").includes(COORDINATE_KEY), "no line of it holds a key");

      // The stop is asked for while a pass takes 700 ms to end: nothing new is started meanwhile.
      ok(await until(() => existsSync(passUp), 5000), "its planted pass is up, and will take 700 ms to end once told to");
      const before = n8nSeen.length;
      const t0 = performance.now();
      c.stop("SIGTERM");
      const during = await ask({ port }, request("ok")).then((x) => x, () => null);
      ok(during !== null && during.status === 503 && same(during.body, { code: "STOPPING" }) && n8nSeen.length === before, "from the moment its stop is asked for, while its passes are still ending, a new request is refused (STOPPING) and starts nothing", during);
      ok((await c.done) === 0 && performance.now() - t0 >= 600, "the stop ends it, 0, once its pass has ended");
      ok((await ask({ port }, request("ok")).then((x) => x.status, () => "refused")) === "refused", "…and its listener with it");

      const without: string[] = [];
      const c2 = begin({ env: { ...env, [DISPATCH_KEY_ENV]: "" } }, without);
      ok(!without.some((l) => /runs|dispatch|OB1_DISPATCH_KEY|OB1_TRIGGER_KEY|OB1_COORDINATE_KEY/.test(l)), "with no dispatch key it listens for none and says nothing of runs: the passes run as before", without);
      c2.stop("SIGTERM");
      await c2.done;

      const half: string[] = [];
      const c3 = begin({ env: { ...env, [COORDINATE_KEY_ENV]: "" } }, half);
      ok(half.some((l) => /OB1_DISPATCH_KEY is set, but OB1_COORDINATE_KEY is not: no run's end could be reported to the REST core — not listening for runs/.test(l)) && !half.some((l) => /starts the runs/.test(l)), "with the dispatch key and not its coordinate key, it says so and does not listen", half);
      c3.stop("SIGTERM");
      await c3.done;

      // A coordinate key the REST core does not list: found at the start, not at some run's late end. Started with
      // the operator's exemption in the lower-case spelling alone, this time.
      delete process.env.NO_PROXY;
      process.env.no_proxy = "low.example";
      const unlisted: string[] = [];
      const c5 = begin({ env: { ...env, [COORDINATE_KEY_ENV]: secret("another-coordinate") } }, unlisted);
      ok(process.env.no_proxy === "low.example,127.0.0.1" && process.env.NO_PROXY === process.env.no_proxy, "an exemption in the lower-case spelling alone is kept as well, and the one value written to both", { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy });
      ok(await until(() => unlisted.some((l) => /^dispatch: the REST core does not take this coordinator's `coordinate` key \(401 at \/v1\/run-end\): no end will be recorded until OB1_COORDINATE_KEY is a key it lists and has not revoked — the key itself here, its line \(keygen\.ts --scope coordinate\) in MCP_ACCESS_KEYS, and the REST core and the coordinator recreated$/.test(l)))
        && unlisted.some((l) => /starts the runs/.test(l)), "a coordinate key the REST core does not list is said at the start, with what mends it, and the dispatch runs on", unlisted);
      c5.stop("SIGTERM");
      await c5.done;

      // The REST core not there to ask: asked twice more, each after its wait, then left and said.
      const away: string[] = [];
      const gone = await rawServer((socket) => socket.destroy());
      const c6 = begin({ dispatch: { ...planted, api: `http://127.0.0.1:${gone.port}`, probeWaitsMs: [150, 150] } }, away);
      ok(await until(() => away.some((l) => /^dispatch: could not ask the REST core whether it takes this coordinator's `coordinate` key: it did not answer at \/v1\/run-end — a key it does not take will show at a run's late end$/.test(l))) && gone.hits() === 3 && gone.times[1]! - gone.times[0]! >= 120 && gone.times[2]! - gone.times[1]! >= 120,
        "with the REST core away at the start, the ask is made again after each of its waits, then left and said", { hits: gone.hits(), gaps: gone.times.slice(1).map((t, i) => Math.round(t - gone.times[i]!)), away });
      c6.stop("SIGTERM");
      await c6.done;
      gone.close();

      // A REST core that is busy at the start is asked again, and its answer then taken.
      const busy: string[] = [];
      probeAnswers.push(503);
      const probesBusy = probes.length;
      const c8 = begin({}, busy);
      ok(await until(() => busy.some((l) => /the REST core lists this coordinator's `coordinate` key/.test(l))) && probes.length === probesBusy + 2 && probes.at(-1)?.body === probes.at(-2)?.body, "a 503 to the start's ask has it asked again, of the same digest, and the next answer is taken", { busy, asks: probes.length - probesBusy });
      c8.stop("SIGTERM");
      await c8.done;

      // An answer that is not the REST core's own for a run that is not there says nothing of the key: a redirect, which is not followed, and another's 404.
      const turned: string[] = [];
      probeAnswers.push(307);
      const elsewhereBefore = elsewhereHits;
      const c9 = begin({}, turned);
      ok(await until(() => turned.some((l) => /^dispatch: could not ask the REST core whether it takes this coordinator's `coordinate` key: the answer was 307, which is not the REST core's for a run that is not there at \/v1\/run-end/.test(l))) && elsewhereHits === elsewhereBefore, "a redirect to the start's ask is not followed, and is no word on the key", turned);
      c9.stop("SIGTERM");
      await c9.done;
      const another: string[] = [];
      const c10 = begin({ dispatch: { ...planted, api: `http://127.0.0.1:${n8n.port}` } }, another);
      ok(await until(() => another.some((l) => /could not ask the REST core whether it takes this coordinator's `coordinate` key: the answer was 404, which is not the REST core's for a run that is not there/.test(l))) && !another.some((l) => /lists this coordinator's/.test(l)), "a 404 from something that is not the REST core, n8n at that address here, does not say the key is listed", another);
      c10.stop("SIGTERM");
      await c10.done;

      // The stop ends an ask on its way.
      const mute = await rawServer(() => {});
      const cutAsk: string[] = [];
      const c11 = begin({ dispatch: { ...planted, api: `http://127.0.0.1:${mute.port}` } }, cutAsk);
      ok(await until(() => mute.hits() === 1), "the start's ask is on its way to a REST core that does not answer");
      const tStop = performance.now();
      c11.stop("SIGTERM");
      await c11.done;
      ok(performance.now() - tStop < 600 && !cutAsk.some((l) => /`coordinate` key|late end/.test(l)), `the stop ends it, does not wait on it, and says nothing of the key or of a late end (${Math.round(performance.now() - tStop)} ms)`, cutAsk);

      // What answers at the REST core's address may not be the REST core. Only its own 404 says the key is listed, and of what another says only a code of a code's shape reaches the log.
      const askAt = async (answer: () => Response) => {
        const heard: string[] = [], sent: Record<string, string>[] = [];
        const odd = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { sent.push(Object.fromEntries(req.headers)); return answer(); } });
        const asking = start({ api: `http://127.0.0.1:${odd.port}`, probeKey: true, probeWaitsMs: [], log: (l) => heard.push(l) });
        try { await until(() => heard.some((l) => /`coordinate` key/.test(l))); } finally { await asking.stop(); await odd.stop(true); }
        return { line: heard.find((l) => /`coordinate` key/.test(l)) ?? "", sent };
      };
      const said404 = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const forged = await askAt(() => said404(404, { code: `X\ndispatch: forged ${"y".repeat(3000)}` }));
      ok(/the answer was 404, which is not the REST core's/.test(forged.line) && !/forged|\n/.test(forged.line) && forged.line.length < 300, "a code that has no code's shape is not said: what answers there cannot write a line of the log", forged.line.slice(0, 300));
      const noRoute = await askAt(() => said404(404, { code: "NO_ROUTE" }));
      ok(/the answer was 404 NO_ROUTE, which is not the REST core's for a run that is not there/.test(noRoute.line), "a REST core from before the route answers 404 NO_ROUTE: said with its code, and no word that the key is listed", noRoute.line);
      const otherStatus = await askAt(() => said404(400, { code: "RUN_NOT_FOUND" }));
      ok(/the answer was 400 RUN_NOT_FOUND, which is not/.test(otherStatus.line), "RUN_NOT_FOUND under another status is not the REST core's answer either", otherStatus.line);
      const unsized = await askAt(() => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(5); c.enqueue(new TextEncoder().encode(JSON.stringify({ code: "RUN_NOT_FOUND" }))); c.close(); } }), { status: 404 }));
      ok(/the answer was 404, which is not/.test(unsized.line) && unsized.sent.length === 1, "a body sent in chunks, which says no length, is not read: its 404 is no word on the key", unsized.line);
      const shortForged = await askAt(() => said404(404, { code: "X\ndispatch: forged" }));
      ok(/the answer was 404, which is not/.test(shortForged.line) && !/forged|\n/.test(shortForged.line), "nor is a short one that has no code's shape", shortForged.line);
      const padded = (bytes: number) => { const empty = JSON.stringify({ code: "RUN_NOT_FOUND", pad: "" }); return new Response(JSON.stringify({ code: "RUN_NOT_FOUND", pad: "p".repeat(bytes - empty.length) }), { status: 404, headers: { "content-type": "application/json" } }); };
      const [atBound, pastBound] = [await askAt(() => padded(4096)), await askAt(() => padded(4097))];
      ok(/lists this coordinator's/.test(atBound.line) && /the answer was 404, which is not/.test(pastBound.line), "an answer of 4096 bytes is read, and one of 4097 is not", { atBound: atBound.line, pastBound: pastBound.line });
      // The same ask of a server that writes its answer's bytes itself, for what a Response cannot say.
      const askRaw = async (answer: string) => {
        const heard: string[] = [];
        const raw = await rawServer((socket) => socket.end(answer));
        const asking = start({ api: `http://127.0.0.1:${raw.port}`, probeKey: true, probeWaitsMs: [], log: (l) => heard.push(l) });
        try { await until(() => heard.some((l) => /`coordinate` key/.test(l))); } finally { await asking.stop(); raw.close(); }
        return heard;
      };
      // A body sent in chunks beside a length: the length is not the bytes that would be read (512 MiB were, in the fifth review pass). However the header spells it.
      const chunkedHeard = await askRaw(`HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: 24\r\nTransfer-Encoding: Chunked\r\n\r\n18\r\n{"code":"RUN_NOT_FOUND"}\r\n0\r\n\r\n`);
      ok(chunkedHeard.some((l) => /could not ask/.test(l)) && !chunkedHeard.some((l) => /lists this coordinator's/.test(l)), "a body sent in chunks beside a length is not read either", chunkedHeard);
      // A body that ends with its connection says neither a length nor chunks.
      const closedHeard = await askRaw(`HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{"code":"RUN_NOT_FOUND"}`);
      ok(closedHeard.some((l) => /the answer was 404, which is not/.test(l)) && !closedHeard.some((l) => /lists this coordinator's/.test(l)), "nor is a body that says no length and ends with its connection", closedHeard);
      const [code64, code65] = [await askAt(() => said404(404, { code: "A".repeat(64) })), await askAt(() => said404(404, { code: "A".repeat(65) }))];
      ok(code64.line.includes(`the answer was 404 ${"A".repeat(64)}, which is not`) && /the answer was 404, which is not/.test(code65.line), "a code of 64 characters is said, and one of 65 is not", { code64: code64.line.slice(0, 200), code65: code65.line.slice(0, 200) });
      // An encoded answer is not decoded: 804 bytes of br would otherwise be read as 256 MiB, whatever the request asked for.
      const packed = await askAt(() => new Response(Bun.gzipSync(JSON.stringify({ code: "RUN_NOT_FOUND" })), { status: 404, headers: { "content-type": "application/json", "content-encoding": "gzip" } }));
      ok(/the answer was 404, which is not/.test(packed.line), "an answer that comes encoded is read as the bytes it is, so not as the REST core's: it is never decoded", packed.line);
      ok(forged.sent[0]?.["accept-encoding"] === "identity", "the ask, as a report, asks for its answer as it is sent", forged.sent[0]);
      mute.close();
      ok(PROBE_WAITS_MS.join() === "1000,2000,4000,8000,15000,30000", "outside a suite the ask is made again over about a minute, while the REST core starts");

      // The REST core on a host of its own: that host is kept off the proxy as n8n's is. (Stopped at once: its ask of that host is ended by the stop.)
      const c7 = begin({ dispatch: { ...planted, api: `http://${ELSEWHERE_HOST}:1` } }, []);
      ok(process.env.NO_PROXY === `low.example,127.0.0.1,${ELSEWHERE_HOST}` && process.env.no_proxy === process.env.NO_PROXY, "where the REST core is on another host than n8n, both hosts are kept off the proxy", { NO_PROXY: process.env.NO_PROXY });
      c7.stop("SIGTERM");
      await c7.done;

      // The port taken: said, and the coordinator runs on.
      const taken: string[] = [];
      const c4 = begin({ dispatch: { ...planted, port: d.port } }, taken);
      ok(taken.some((l) => new RegExp(`^coordinator: could not listen on :${d.port} for runs \\(.+\\) — a workflow operation answers UNAVAILABLE$`).test(l)), "a port already taken is said, and the coordinator runs on", taken);
      c4.stop("SIGTERM");
      ok((await c4.done) === 0, "…to its own stop");
    } finally {
      // Whatever a row did, no coordinator of this section's is left running, and the environment is as it was.
      for (const c of running) c.stop("SIGTERM");
      await Promise.all(running.map((c) => c.done));
      for (const [name, value] of Object.entries(kept)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });

  // ── [18] a proxy in the environment ───────────────────────────────────────
  await part("[18] a proxy the environment names takes neither the trigger's call nor the report", async () => {
    // A stand-in proxy that answers every request itself, and keeps what it was sent.
    const proxied: string[] = [];
    const proxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (data) => { proxied.push(data.toString("utf8")); socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 13\r\nconnection: close\r\n\r\n{"via":"prx"}`); socket.end(); });
    });
    await new Promise<void>((settle) => proxy.listen(0, "127.0.0.1", () => settle()));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // A coordinator in a process of its own, with the proxy in its environment: it says where it listens, and stops when its input ends.
    // `guard` says what it does about the proxy: the coordinator's own start (whole), n8n's host alone, or nothing.
    const child = join(root, "proxy-child.ts");
    writeFileSync(child, `
import { coordinate } from ${JSON.stringify(join(import.meta.dir, "coordinator.ts"))};
import { readWorkflows, startDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch.ts"))};
import { offProxy } from ${JSON.stringify(join(import.meta.dir, "../server-portable/dispatch.ts"))};
const [n8n, api, plugins, guard] = process.argv.slice(2);
const keys = { key: process.env.OB1_DISPATCH_KEY, triggerKey: process.env.OB1_TRIGGER_KEY, coordinateKey: process.env.OB1_COORDINATE_KEY };
let stop;
if (guard === "whole") {
  const c = coordinate({ env: { ...process.env, OB1_PLUGINS: "example", OB1_LISTEN_HOST: "127.0.0.1" }, sql: null, asOwnUsers: false, children: [], writer: { out() {}, err(l) { const m = /on :(\\d+)\\/v1\\/dispatch/.exec(l); if (m) console.log("PORT " + m[1]); } }, dispatch: { port: 0, n8n, api, pluginsDir: plugins, probeWaitsMs: [20] } });
  stop = async () => { c.stop("SIGTERM"); await c.done; };
} else {
  if (guard === "n8n-alone") for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = offProxy([n8n], process.env[name]);
  const d = startDispatch({ ...keys, workflows: readWorkflows(plugins, ["example"]).startable, n8n, api, port: 0, hostname: "127.0.0.1", reportWaitsMs: [] });
  console.log("PORT " + d.port);
  stop = () => d.stop();
}
for await (const _ of Bun.stdin.stream()) { /* until the suite closes it */ }
await stop();
process.exit(0);
`);
    const run = async (variable: string, guard: string, workflow: string, restCoreAt = `http://127.0.0.1:${api.port}`) => {
      proxied.length = 0;
      const p = Bun.spawn([process.execPath, "--no-install", "--no-env-file", child, `http://127.0.0.1:${n8n.port}`, restCoreAt, plugins, guard],
        { env: { PATH: process.env.PATH ?? "", [variable]: proxyUrl, NO_PROXY: "corp.example", [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      try {
        let out = "";
        const reader = p.stdout.getReader();
        const port = await (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return 0; out += new TextDecoder().decode(value); const m = /PORT (\d+)/.exec(out); if (m) return Number(m[1]); } })();
        reader.releaseLock();
        // Asked once the child listens: a late end is one n8n gives 380 ms on, past a deadline 150 ms away.
        const r = request(workflow, { deadlineMs: Date.now() + (workflow === "late-ok" ? 150 : 5000) });
        const got = port ? await ask({ port }, r).then((x) => x, () => null) : null;
        // What follows the answer: a late end's report, to the REST core or wherever the environment sends it.
        if (workflow === "late-ok") await until(() => reportsOf(r.run).length === 1 || proxied.some((x) => x.includes(RUN_END_PATH)), 2500);
        return { got, direct: seenOf(r) !== undefined, reported: reportsOf(r.run).length, proxied: [...proxied] };
      } finally {
        p.stdin.end();
        await p.exited;
      }
    };
    for (const variable of ["HTTP_PROXY", "ALL_PROXY"]) {
      const bare = await run(variable, "bare", "ok");
      ok(bare.proxied.length >= 1 && bare.proxied[0]!.includes(TRIGGER_KEY) && !bare.direct, `with ${variable} set and nothing done, Bun sends the trigger's call to the proxy, key and all: what the guard is for`, { proxied: bare.proxied.length, direct: bare.direct });
      // The REST core on another host than n8n here, which only the proxy is ever asked for.
      const half = await run(variable, "n8n-alone", "late-ok", `http://${ELSEWHERE_HOST}:${api.port}`);
      ok(half.direct && half.reported === 0 && half.proxied.some((x) => x.includes(RUN_END_PATH) && x.includes(COORDINATE_KEY)), `…and with n8n's host alone kept off it, the report goes to the proxy, the coordinate key with it`, { direct: half.direct, reported: half.reported, proxied: half.proxied.length });
      const whole = await run(variable, "whole", "late-ok");
      ok(whole.proxied.length === 0 && whole.direct && whole.reported === 1 && same(whole.got?.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), `the coordinator's own start keeps both off it under ${variable}: the trigger's call reaches n8n, and the start's ask and the late end's report reach the REST core, direct`, { proxied: whole.proxied.length, direct: whole.direct, reported: whole.reported, got: whole.got?.body });
    }
    proxy.close();
  });
} finally {
  await d.stop();
  n8n.stop(true);
  api.stop(true);
  elsewhere.stop(true);
  dropper.close();
  breaker.close();
  rmSync(root, { recursive: true, force: true });
}

report();
