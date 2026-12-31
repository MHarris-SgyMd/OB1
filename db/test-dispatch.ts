/**
 * db/test-dispatch.ts — the coordinator's dispatch (SMD-5504 PR 1;
 * docs/brain-coordinator.md, "The dispatch"): the request's and the answer's
 * shapes (server-portable/dispatch.ts), the read of the enabled plugins'
 * declarations and workflow files, and the listener itself against a stand-in
 * n8n and a stand-in REST core, each a server of this suite's on the
 * loopback. No database, no n8n, no network beyond the loopback.
 *
 *   cd db && bun test-dispatch.ts
 *
 * The times a row waits on are a test's: an execution timeout of 0.3 s and a
 * node timeout of 200 ms in the planted files, so a hold grace is 200 ms.
 * Each row waits on what happened (until), never on a length of time alone;
 * a bound on a wait has a lower side that delay cannot break and an upper
 * side wide enough for a busy runner.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDLE_FIELD, keepsEveryRule, TRIGGER_HEADER } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MARGIN_MS, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_CODES, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_NAME_MAX, DISPATCH_PATH, DISPATCH_PORT, DISPATCH_REFUSALS, DISPATCH_URL, MIN_STACK_KEY,
  readDispatchAnswer, readDispatchRefusal, readDispatchRequest, stackKeyProblem,
  type DispatchRequest,
} from "../server-portable/dispatch.ts";
import { pluginNames } from "../server-portable/plugin-names.ts";
import { DECLARATIONS_FILE, DEFAULT_DEADLINE_S, RUN_DEADLINE_MAX_S, type WorkflowDeclaration } from "../server-portable/plugin-workflows.ts";
import { RUN_DIGEST_RE, RUN_END_PATH, RUN_SECRET_RE } from "../server-portable/run-shapes.ts";
import { CHILDREN, COORDINATOR_OWN, childEnv, coordinate } from "./coordinator.ts";
import {
  answerOf, answerText, DEADLINE_SLACK_MS, dispatchSettings, endSeen, heldPast, nothingSent, offProxy, readWorkflows, REPORT_WAITS_MS, startDispatch, startableKey, TRIGGER_KEY_ENV, WORKFLOW_FILE_MAX,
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
const newRun = () => createHash("sha256").update(randomBytes(16)).digest("hex");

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
const plugins = join(root, "plugins");
const EXECUTION_S = 0.3, NODE_MS = 200;
type Planting = { path?: string; executionS?: number | null; nodeMs?: number | null; edit?: (w: any) => void; declare?: WorkflowDeclaration | null | unknown; text?: string };
const declarations = new Map<string, Record<string, unknown>>();
/** A workflow file that keeps every rule (workflow-rules.ts), with the times a row asks for, and its declaration beside it (`declare: null` for none). */
function plant(plugin: string, file: string, o: Planting = {}, base: string = plugins): void {
  const w = keepsEveryRule(plugin, null);
  w.nodes[0].parameters.path = o.path ?? `${plugin}/${file}`;
  if (o.executionS === null) delete w.settings.executionTimeout; else w.settings.executionTimeout = o.executionS ?? EXECUTION_S;
  for (const n of w.nodes) if (n.parameters?.options?.timeout !== undefined) { if (o.nodeMs === null) delete n.parameters.options.timeout; else n.parameters.options.timeout = o.nodeMs ?? NODE_MS; }
  o.edit?.(w);
  mkdirSync(join(base, plugin, "workflows"), { recursive: true });
  writeFileSync(join(base, plugin, "workflows", `${file}.json`), o.text ?? JSON.stringify(w));
  declare(plugin, file, o.declare === undefined ? {} : o.declare, base);
}
function declare(plugin: string, name: string, d: unknown, base: string = plugins): void {
  const key = join(base, plugin);
  const all = declarations.get(key) ?? {};
  if (d !== null) all[name] = d;
  declarations.set(key, all);
  mkdirSync(key, { recursive: true });
  writeFileSync(join(key, DECLARATIONS_FILE), JSON.stringify(all));
}
const BEHAVIOURS = ["ok", "refusal", "exact", "forbidden", "unpublished", "fails", "text", "large", "chunked", "no-content", "created", "moved", "silent", "late-ok", "late-fail"] as const;
for (const b of BEHAVIOURS) plant("example", b);
// A workflow whose node timeouts differ: the hold grace is the longest.
plant("example", "two-speeds", { executionS: 1, edit: (w) => { const http = w.nodes.filter((n: any) => n.parameters?.options?.timeout !== undefined); http[0].parameters.options.timeout = 150; http[1].parameters.options.timeout = 900; } });
// One that fails with an execution timeout far past its node timeout, and one declared idempotent with a deadline of its own.
plant("example", "fails-slow", { executionS: 5 });
plant("example", "declared", { declare: { deadlineSeconds: 2, idempotent: true } });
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
      case "fails": case "fails-slow": return j(500, { message: "Error in workflow" });
      case "text": return new Response("not JSON at all", { status: 200 });
      case "large": return new Response(JSON.stringify("x".repeat(DISPATCH_ANSWER_MAX)), { status: 200, headers: { "content-type": "application/json" } });
      // No length said: the body comes in pieces, two MiB of them.
      case "chunked": return new Response(new ReadableStream({ start(c) { for (let i = 0; i < 32; i++) c.enqueue(new TextEncoder().encode("y".repeat(65_536))); c.close(); } }), { status: 200 });
      case "no-content": return new Response(null, { status: 204 });
      case "created": return j(201, { count: 3 });
      case "moved": return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-key` } });
      case "silent": await new Promise<void>((settle) => req.signal.addEventListener("abort", () => settle())); return j(200, {});
      case "late-ok": await Bun.sleep(LATE_MS); return j(200, { late: true });
      case "late-fail": await Bun.sleep(LATE_MS); return j(500, { message: "Error in workflow" });
      default: return j(404, { code: 404 });
    }
  },
});
const seenAt = (workflow: string) => n8nSeen.filter((s) => s.path === `/webhook/example/${workflow}`);

type Reported = { headers: Record<string, string>; body: string; run: string | null };
const apiSeen: Reported[] = [];
/** What the stand-in REST core answers each report of a run, in order: 200 once a run's list is used up, or where it has none. */
const apiPlan = new Map<string, number[]>();
const api = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    if (new URL(req.url).pathname !== RUN_END_PATH || req.method !== "POST") return new Response("no route", { status: 404 });
    const body = await req.text();
    let run: string | null = null;
    try { run = JSON.parse(body).run; } catch { run = null; }
    apiSeen.push({ headers: Object.fromEntries(req.headers), body, run });
    const status = (run ? apiPlan.get(run)?.shift() : undefined) ?? 200;
    if (status === 307) return new Response(null, { status, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-coordinate-key` } });
    return new Response(JSON.stringify(status === 200 ? { state: "outcome_unknown", closed: false, nodeRecorded: false } : { code: "X" }), { status, headers: { "content-type": "application/json" } });
  },
});
const reportsOf = (run: string) => apiSeen.filter((r) => r.run === run);

/** A raw server on the loopback that does `on` with each connection's first bytes; `hits` counts connections. */
async function rawServer(on: (socket: import("node:net").Socket) => void): Promise<{ port: number; hits: () => number; close: () => void }> {
  let hits = 0;
  const server = createServer((socket) => { hits++; socket.on("error", () => {}); socket.once("data", () => on(socket)); });
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", () => settle()));
  return { port: (server.address() as { port: number }).port, hits: () => hits, close: () => server.close() };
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

/** One raw request to a dispatcher, sent in the pieces given with `gapMs` between; resolves with what came back, or "" where nothing did in `waitMs`. */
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
  ({ run: newRun(), handle: newHandle(), class: "live", deadlineMs: Date.now() + 5000, plugin: "example", workflow, idempotent: false, ...over });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

try {
  // ── [1] the shapes ────────────────────────────────────────────────────────
  await part("[1] the request's and the answer's shapes (server-portable/dispatch.ts)", async () => {
    const whole = { ...request("ok"), root: newRun() };
    const read = readDispatchRequest(JSON.parse(JSON.stringify(whole)));
    ok("request" in read && same(read.request, whole), "a whole request is read as it was sent, its root with it");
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
      ["idempotent as text", { ...whole, idempotent: "false" }, /^idempotent is not true or false/],
      ["a root that is no digest", { ...whole, root: "root-value-here" }, /^root is not the sha256/, "root-value-here"],
      ["the run's input beside it", { ...whole, input: { text: "a private thought" } }, /holds a field that is no part of a dispatch \("input"\)/, "a private thought"],
      ["a trigger's path beside it", { ...whole, path: "example/ok" }, /no part of a dispatch \("path"\)/],
      ["a field with a long name of its own", { ...whole, [stranger]: 1 }, /no part of a dispatch \("s{40}"\)/, stranger],
    ];
    for (const [name, value, says, hidden] of bad) {
      const r = readDispatchRequest(value);
      ok("problem" in r && says.test(r.problem) && !r.problem.includes(whole.handle) && (hidden === undefined || !r.problem.includes(hidden)), `refused, by its field's name and never the value it held: ${name}`, r);
    }
    for (const field of ["run", "handle", "class", "deadlineMs", "plugin", "workflow", "idempotent"] as const) {
      const { [field]: _gone, ...rest } = whole;
      const r = readDispatchRequest(rest);
      ok("problem" in r && r.problem.startsWith(`${field} `), `refused without its ${field}`, r);
    }
    ok(RUN_DIGEST_RE.test(whole.run) && RUN_SECRET_RE.test(whole.handle) && !RUN_SECRET_RE.test(whole.run) && !RUN_DIGEST_RE.test(whole.handle), "a digest is 64 lower-case hex digits and a handle 32: neither reads as the other");

    const codes = Object.entries(DISPATCH_CODES).flatMap(([outcome, list]) => list.map((code) => ({ outcome, code })));
    ok(codes.length === 12 && codes.every((c) => /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(c.code) && c.code.length <= 64), "every code of an answer has a run failure code's shape, so a run's row can carry it");
    ok(codes.every((c) => same(readDispatchAnswer(JSON.parse(JSON.stringify(c))), c)), "each outcome's answer with a code of its own is read");
    ok(readDispatchAnswer({ outcome: "answered", answer: null })?.outcome === "answered" && readDispatchAnswer({ outcome: "answered", answer: { refusal: {} } }) !== null, "an answered one is read, whatever the answer holds");
    const noAnswer: [string, unknown][] = [
      ["a code of another outcome's", { outcome: "unavailable", code: "WORKFLOW_FAILED" }], ["an outcome of its own", { outcome: "succeeded", code: "OK" }],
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
    ok(DISPATCH_URL === `http://coordinator:${DISPATCH_PORT}/v1/dispatch` && DISPATCH_PORT === 8097 && DISPATCH_BODY_MAX === 4096 && DISPATCH_ANSWER_MAX === 1_048_576 && DISPATCH_ANSWER_MARGIN_MS === 2000, "the listener's place and its bounds are the ones written");

    ok(stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY)) === null && stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY - 1)) === `A_KEY is ${MIN_STACK_KEY - 1} characters long, under ${MIN_STACK_KEY}` && stackKeyProblem("A_KEY", "k") === `A_KEY is 1 character long, under ${MIN_STACK_KEY}`, `a key of ${MIN_STACK_KEY} characters will do, and one shorter will not`);
    ok([" ", "é", "\x7f", "\t"].every((c) => /not printable ASCII/.test(stackKeyProblem("A_KEY", `${"k".repeat(40)}${c}k`) ?? "")) && stackKeyProblem("A_KEY", `${"k".repeat(40)}~!`) === null, "a key with a space, a tab, DEL or a character outside ASCII will not do: a header would not carry it whole");
    ok(same(pluginNames(" example , ,other,"), ["example", "other"]) && same(pluginNames(undefined), []) && same(pluginNames(""), []) && same(pluginNames("one"), ["one"]), "OB1_PLUGINS is split at commas, each name trimmed, blanks dropped");
  });

  // ── [2] the settings ──────────────────────────────────────────────────────
  await part("[2] the three keys from the environment (dispatchSettings), and the proxy kept off (offProxy)", async () => {
    const env = { [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY };
    ok(dispatchSettings({}) === null && dispatchSettings({ [DISPATCH_KEY_ENV]: "  ", [TRIGGER_KEY_ENV]: TRIGGER_KEY }) === null, "with no dispatch key there is no dispatch, and nothing to say");
    const got = dispatchSettings({ ...env, [DISPATCH_KEY_ENV]: ` ${DISPATCH_KEY} ` });
    ok(got !== null && !("problem" in got) && got.key === DISPATCH_KEY && got.triggerKey === TRIGGER_KEY && got.coordinateKey === COORDINATE_KEY, "with all three, each is read, trimmed");
    const problems: [string, Record<string, string>, RegExp][] = [
      ["a short dispatch key", { ...env, [DISPATCH_KEY_ENV]: "short" }, /^coordinator: OB1_DISPATCH_KEY is 5 characters long, under 32 — not listening for runs/],
      ["no trigger key", { ...env, [TRIGGER_KEY_ENV]: "" }, /OB1_DISPATCH_KEY is set, but OB1_TRIGGER_KEY is not/],
      ["a short trigger key", { ...env, [TRIGGER_KEY_ENV]: "t".repeat(31) }, /OB1_TRIGGER_KEY is 31 characters long, under 32/],
      ["no coordinate key", { ...env, [COORDINATE_KEY_ENV]: " " }, /OB1_DISPATCH_KEY is set, but OB1_COORDINATE_KEY is not/],
      ["a coordinate key no header carries", { ...env, [COORDINATE_KEY_ENV]: "key with spaces" }, /OB1_COORDINATE_KEY holds a character that is not printable ASCII/],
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

    ok(offProxy(["http://n8n:5678", "http://api:8000"], undefined) === "n8n,api" && offProxy(["http://n8n:5678", "http://api:8000"], "") === "n8n,api", "with no NO_PROXY, the two hosts are it");
    ok(offProxy(["http://n8n:5678", "http://api:8000"], "localhost, 10.0.0.0/8 ,api") === "localhost,10.0.0.0/8,api,n8n", "an operator's own entries are kept, and a host already among them is not said twice");
    ok(offProxy(["http://127.0.0.1:5678", "http://127.0.0.1:8000"], "x") === "x,127.0.0.1", "two origins on one host are one entry: a host, never a port");
  });

  // ── [3] the files ─────────────────────────────────────────────────────────
  await part("[3] the enabled plugins' declarations and workflow files (readWorkflows)", async () => {
    ok(readLines.length === 0 && startable.size === BEHAVIOURS.length + 3, `every planted, declared file of the enabled plugin is startable (${startable.size}), and nothing is said`, readLines);
    const one = startable.get(startableKey("example", "ok"));
    ok(same(one, { plugin: "example", workflow: "ok", path: "example/ok", deadlineS: DEFAULT_DEADLINE_S, idempotent: false, executionMs: EXECUTION_S * 1000, graceMs: NODE_MS }), "a file gives its trigger's path, the declaration's default deadline, its execution timeout in ms and its node timeout as the hold grace", one);
    const own = startable.get(startableKey("example", "declared"));
    ok(own?.deadlineS === 2 && own.idempotent === true, "a declaration's own deadline and its idempotent are carried");
    ok(startable.get(startableKey("example", "two-speeds"))?.graceMs === 900, "the hold grace is the longest of a file's node timeouts");
    ok(![...startable.keys()].some((k) => k.startsWith("unlisted/")), "a plugin OB1_PLUGINS does not name has none of its files read");
    ok(readWorkflows(plugins, ["example", "unlisted", "example"]).startable.size === startable.size + 1, "a plugin named twice is read once");

    // A second tree: what the coordinator does not start, each said in the rules' own words.
    const other = join(root, "others");
    const dir = join(other, "broken", "workflows");
    const putIn = (file: string, o: Planting = {}) => plant("broken", file, o, other);
    putIn("fine");
    putIn("a-day", { executionS: RUN_DEADLINE_MAX_S, nodeMs: RUN_DEADLINE_MAX_S * 1000, declare: { deadlineSeconds: RUN_DEADLINE_MAX_S } });
    putIn("undeclared", { declare: null });
    putIn("bad-deadline", { declare: { deadlineSeconds: 0 } });
    putIn("with-more", { declare: { idempotent: false, retries: 3 } });
    putIn("past-its-deadline", { executionS: 60 });
    putIn("no-execution-timeout", { executionS: null });
    putIn("a-node-untimed", { nodeMs: null });
    putIn("a-node-past-the-execution", { nodeMs: 900 });
    putIn("elsewhere", { path: "broken/elsewhere-than-its-name" });
    putIn("another-plugins-path", { path: "example/ok" });
    putIn("retries", { edit: (w) => { w.nodes[1].retryOnFail = true; } });
    putIn("saves-its-runs", { edit: (w) => { w.settings.saveDataErrorExecution = "all"; } });
    putIn("not-json", { text: "{ this is no JSON" });
    putIn("too-large", { text: `{"pad":"${"x".repeat(WORKFLOW_FILE_MAX)}"}` });
    declare("broken", "ghost", {}, other);
    declare("broken", "a-link", {}, other);
    declare("broken", "a-directory", {}, other);
    writeFileSync(join(dir, "Capitals.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "not a workflow");
    symlinkSync(join(dir, "fine.json"), join(dir, "a-link.json"));
    mkdirSync(join(dir, "a-directory.json"));
    const broken = readWorkflows(other, ["broken"]);
    ok([...broken.startable.keys()].join() === "broken/a-day,broken/fine", "of a tree of files it will not start, only the sound, declared ones are startable: one whose timeouts are a day exactly is", [...broken.startable.keys()]);
    const said = (file: string, why: RegExp) => broken.lines.filter((l) => l.startsWith(`dispatch: plugins/broken/workflows/${file} is not started: `) && why.test(l)).length === 1;
    const expected: [string, RegExp][] = [
      ["undeclared.json", /it is not declared: plugins\/broken\/workflows\.json has no "undeclared", so no operation runs it$/],
      ["past-its-deadline.json", /it breaks the workflow rules: settings: executionTimeout is 60 s, past the declaration's deadline of 30 s \(rule 7/],
      ["no-execution-timeout.json", /it breaks the workflow rules: settings: executionTimeout is nothing, not a positive number of seconds/],
      ["a-node-untimed.json", /it breaks the workflow rules in \d+ places, the first: .*its timeout \(options\.timeout\) is nothing/],
      ["a-node-past-the-execution.json", /it breaks the workflow rules in \d+ places, the first: .*its timeout is 900 ms, past the execution timeout of 300 ms/],
      ["elsewhere.json", /its path is "broken\/elsewhere-than-its-name", not "broken\/elsewhere": the coordinator starts a workflow at its plugin's name and its own \(rule 11/],
      ["another-plugins-path.json", /its path is "example\/ok", not "broken\/" and then parts .* \(rule 11/],
      ["retries.json", /it breaks the workflow rules: .*\(rule 6/],
      ["saves-its-runs.json", /it breaks the workflow rules: settings: saveDataErrorExecution is "all", not "none".*\(rule 1/],
      ["not-json.json", /it breaks the workflow rules: workflow: is not JSON /],
      ["too-large.json", /it is over 1048576 bytes$/], ["a-link.json", /it is no regular file$/], ["a-directory.json", /it is no regular file$/], ["Capitals.json", /it is not named as a workflow file is$/],
    ];
    for (const [file, why] of expected) ok(said(file, why), `left out, and said once: ${file}`, broken.lines.filter((l) => l.includes(file)));
    const ofDeclarations = (why: RegExp) => broken.lines.filter((l) => l.startsWith("dispatch: plugins/broken/workflows.json ") && why.test(l)).length === 1;
    ok(ofDeclarations(/declares workflow "ghost", which has no file: plugins\/broken\/workflows\/ghost\.json$/), "a declaration with no file is said");
    ok(ofDeclarations(/workflow "bad-deadline": its deadlineSeconds is not a whole number of seconds from 1 to 86400$/) && ofDeclarations(/workflow "with-more": declares "retries"/) && !broken.lines.some((l) => /workflows\/(bad-deadline|with-more)\.json/.test(l)),
      "an unsound declaration is said once, by the declarations' own rule, and its file is not started");
    ok(!broken.lines.some((l) => l.includes("notes.txt")), "a file that is no .json is passed over with nothing said");
    ok(broken.lines.length === expected.length + 3 && broken.lines.every((l) => l.startsWith("dispatch: ")), `…and nothing else is said (${broken.lines.length} lines)`, broken.lines);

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
    mkdirSync(join(odd, "linked-workflows"));
    writeFileSync(join(odd, "linked-workflows", DECLARATIONS_FILE), JSON.stringify({ ok: {} }));
    symlinkSync(join(odd, "sound", "workflows"), join(odd, "linked-workflows", "workflows"));
    symlinkSync(join(odd, "sound"), join(odd, "a-link"));
    writeFileSync(join(odd, "a-file"), "no directory");
    mkdirSync(join(odd, "bare"));
    const got = readWorkflows(odd, ["garbled", "linked", "none-declared", "linked-workflows", "a-link", "a-file", "bare", "absent", "../plugins/example", "sound"]);
    ok([...got.startable.keys()].join() === "sound/ok", "a plugin whose declarations or directories will not do costs its own workflows alone: the sound plugin named last is still read", [...got.startable.keys()]);
    const line = (re: RegExp) => got.lines.filter((l) => re.test(l)).length === 1;
    ok(line(/^dispatch: plugins\/garbled\/workflows\.json is not JSON .* — none of the plugin's workflows is started$/), "declarations that are not JSON: said, and none of the plugin's workflows started", got.lines);
    ok(line(/^dispatch: plugins\/linked\/workflows\.json is not a regular file: a link is not followed — none of the plugin's workflows is started$/), "declarations that are a link are not followed");
    ok(line(/^dispatch: plugins\/none-declared\/workflows\/ok\.json is not started: it is not declared/), "a plugin with files and no declarations has every file undeclared");
    ok(line(/^dispatch: plugins\/linked-workflows\/workflows is no directory \(a link is not followed\)/) && line(/^dispatch: plugins\/linked-workflows\/workflows\.json declares workflow "ok", which has no file/), "a `workflows` that is a link is not read through, and is said");
    ok(line(/^dispatch: plugins\/a-link is no directory \(a link is not followed\) — none of its workflows is started$/) && line(/^dispatch: plugins\/a-file is no directory/) && line(/^dispatch: plugins\/absent is no plugin of this image/), "a plugin's directory that is a link, a file or not there is said, and not read");
    ok(line(/OB1_PLUGINS names "\.\.\/plugins\/example", which is no plugin's name/), "a name that is no plugin's name is said, and no directory is read through it");
    ok(!got.lines.some((l) => l.includes("plugins/bare")) && !got.lines.some((l) => l.includes("plugins/sound")), "a plugin with no workflows, and a sound one, say nothing");

    if (process.getuid?.() !== 0) {
      const shut = join(root, "shut");
      plant("locked", "ok", {}, shut);
      plant("unreadable-file", "ok", {}, shut);
      plant("after", "ok", {}, shut);
      chmodSync(join(shut, "locked", "workflows"), 0o000);
      chmodSync(join(shut, "unreadable-file", "workflows", "ok.json"), 0o000);
      // The directory is opened again whatever the read does, so the suite's own cleanup can remove it.
      let r: ReturnType<typeof readWorkflows>;
      try { r = readWorkflows(shut, ["locked", "unreadable-file", "after"]); } finally { chmodSync(join(shut, "locked", "workflows"), 0o700); }
      ok([...r.startable.keys()].join() === "after/ok" && r.lines.some((l) => /^dispatch: plugins\/locked could not be read \(EACCES\)/.test(l)) && r.lines.some((l) => /^dispatch: plugins\/unreadable-file\/workflows\/ok\.json is not started: it could not be read \(EACCES\)$/.test(l)),
        "a directory or a file this process may not read is said as that, and the plugins after it are still read", r.lines);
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
        `${name}: ${outcome}${code ? ` (${code})` : ""}; ${seen ? "an end, reported where it comes late" : "no end to report"}; its place ${held ? "held one grace more" : "let go at once"}`, a);
    }
    ok(answerText({ kind: "answered", raw: ` ${EXACT}\n` }) === `{"outcome":"answered","answer": ${EXACT}\n}`, "an answer's text is n8n's own, inside the answer, character for character");
    const thrown = (code?: string) => Object.assign(new TypeError("x"), code === undefined ? {} : { code });
    ok(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"].every((c) => nothingSent(thrown(c))), "a refused connection and a name that does not resolve mean nothing was sent");
    ok(!["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"].some((c) => nothingSent(thrown(c))) && !nothingSent(thrown()) && !nothingSent(new DOMException("aborted", "AbortError")) && !nothingSent("ENOTFOUND"), "a reset, a timeout, an abort, and a throw with no code may each follow a request n8n took");
  });

  // ── [5] who may ask ───────────────────────────────────────────────────────
  await part("[5] a request without the dispatch key starts nothing", async () => {
    const before = n8nSeen.length;
    const r = request("ok");
    const none = await ask(d, r, { key: null });
    ok(none.status === DISPATCH_REFUSALS.UNAUTHORIZED && none.status === 401 && same(none.body, { code: "UNAUTHORIZED" }) && readDispatchRefusal(none.status, none.body) === "UNAUTHORIZED", "no key: 401 UNAUTHORIZED, and nothing more said", none);
    const wrong = await ask(d, r, { key: TRIGGER_KEY });
    ok(wrong.status === 401 && wrong.body?.code === "UNAUTHORIZED", "another of the stack's keys: 401", wrong);
    const near = await ask(d, r, { key: `${DISPATCH_KEY.slice(0, -1)}${DISPATCH_KEY.endsWith("0") ? "1" : "0"}` });
    ok(near.status === 401, "a key one character off: 401", near);
    const elsewhereNoKey = await ask(d, r, { key: null, path: "/v1/relay" });
    const getNoKey = await ask(d, null, { key: null, method: "GET" });
    ok(elsewhereNoKey.status === 401 && getNoKey.status === 401, "without the key every path and method answers 401: the key is asked for before the route is read", { elsewhereNoKey, getNoKey });
    const get = await ask(d, null, { method: "GET" });
    const off = await ask(d, r, { path: "/v1/relay" });
    ok(get.status === 404 && same(get.body, { code: "NO_ROUTE" }) && off.status === 404, "with the key, a GET and another path are no route", { get, off });
    // The key before the body: the head of a request with no key and a body still to come is answered at once.
    const t0 = performance.now();
    const early = await raw(d.port, [`POST ${DISPATCH_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 200\r\n\r\n`], { waitMs: 1500 });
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
    ok(apiSeen.length === 0, "nothing is reported for an end the answer carried: inside the deadline the answer is the word, and the REST core's own close records the end");

    const exact = await ask(d, request("exact"));
    ok(exact.status === 200 && exact.text === `{"outcome":"answered","answer":${EXACT}}`, "n8n's text is passed on as it came: a figure past 2^53, a trailing zero and a key given twice all reach the REST core", exact.text);
    const refused = await ask(d, request("refusal"));
    ok(refused.status === 200 && refused.body?.outcome === "answered" && refused.body.answer?.refusal?.code === "ALREADY", "a workflow's refusal is an answer like any other here: the REST core's to read", refused);
    const child = await ask(d, { ...request("declared", { deadlineMs: Date.now() + 1500 }), class: "background", idempotent: true, root: newRun() });
    ok(child.body?.outcome === "answered", "a background run, idempotent, with a root: started as any other until admission and retries read them", child);
  });

  // ── [7] what is refused or answered with nothing started ─────────────────
  await part("[7] a request the coordinator does not start", async () => {
    const before = n8nSeen.length;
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
    ok(far.status === 400 && /^deadlineMs is past the workflow's declared deadline of 30 seconds$/.test(far.body?.problem ?? ""), "a deadline past the workflow's declared one: 400, since no run of it has one", far);
    const farOwn = await ask(d, request("declared", { deadlineMs: Date.now() + 10_000 }));
    const within = await ask(d, request("ok", { deadlineMs: Date.now() + DEFAULT_DEADLINE_S * 1000 }));
    ok(farOwn.status === 400 && /declared deadline of 2 seconds/.test(farOwn.body?.problem ?? "") && within.status === 200, "…by the workflow's own declaration; a deadline at the declared length is taken", { farOwn, within: within.status });
    const past = await ask(d, request("ok", { deadlineMs: Date.now() - 1 }));
    ok(past.status === 200 && same(past.body, { outcome: "unavailable", code: "PAST_DEADLINE" }), "a run already past its deadline: unavailable (PAST_DEADLINE)", past);
    const unknown = await ask(d, request("no-such-workflow"));
    ok(unknown.status === 200 && same(unknown.body, { outcome: "unavailable", code: "NO_WORKFLOW" }), "a workflow no plugin declares: unavailable (NO_WORKFLOW)", unknown);
    const unlisted = await ask(d, request("ok", { plugin: "unlisted" }));
    ok(unlisted.body?.code === "NO_WORKFLOW", "a workflow of a plugin that is not enabled: NO_WORKFLOW, though it is declared and its file is there", unlisted);
    const climbing = await ask(d, request("../../unlisted/workflows/ok"));
    ok(climbing.body?.code === "NO_WORKFLOW", "a name that climbs out is a name no declaration has: NO_WORKFLOW", climbing);
    ok(n8nSeen.length === before + 2 && seenAt("ok").length === 3 && d.places().length === 0, "only the two sound ones reached n8n, and no place is left");
  });

  // ── [8] n8n says nothing ran ──────────────────────────────────────────────
  await part("[8] n8n answers 403 or 404, or cannot be reached: nothing ran", async () => {
    const forbidden = request("forbidden"), unpublished = request("unpublished");
    const f = await ask(d, forbidden);
    ok(f.status === 200 && same(f.body, { outcome: "unavailable", code: "TRIGGER_REFUSED" }), "a 403: unavailable (TRIGGER_REFUSED)", f);
    const u = await ask(d, unpublished);
    ok(same(u.body, { outcome: "unavailable", code: "NOT_PUBLISHED" }), "a 404: unavailable (NOT_PUBLISHED)", u);
    ok(d.places().length === 0, "the place is let go at once: nothing of n8n's runs on");
    const again = await ask(d, { ...forbidden, handle: newHandle() });
    ok(again.status === 200 && seenAt("forbidden").length === 2, "…so the run can be asked for again straight away, as a retry will");
    const down = start({ n8n: `http://127.0.0.1:${closedPort}` });
    try {
      const r = await ask(down, request("ok"));
      ok(same(r.body, { outcome: "unavailable", code: "N8N_UNREACHABLE" }) && down.places().length === 0, "a refused connection: unavailable (N8N_UNREACHABLE), the place let go at once", r);
    } finally { await down.stop(); }
  });

  // ── [9] a workflow that fails ─────────────────────────────────────────────
  await part("[9] n8n answers 500: the run failed, and its place is held one hold grace", async () => {
    const r = request("fails");
    const got = await ask(d, r);
    const answeredAt = performance.now();
    ok(got.status === 200 && same(got.body, { outcome: "failed", code: "WORKFLOW_FAILED" }), "failed (WORKFLOW_FAILED): n8n's own words are not passed on", got);
    const held = d.places();
    ok(held.length === 1 && same({ ...held[0], since: 0 }, { run: r.run, plugin: "example", workflow: "fails", class: "live", since: 0, state: "held" }), "its place is held: a node n8n began may still run", held);
    const second = await ask(d, { ...r, handle: newHandle() });
    ok(second.status === DISPATCH_REFUSALS.RUN_IN_FLIGHT && second.status === 409 && same(second.body, { code: "RUN_IN_FLIGHT" }) && seenAt("fails").length === 1, "a second request for the run meanwhile is refused (RUN_IN_FLIGHT) and starts nothing: two executions are never in flight together", second);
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
    ok(same(c.body, { outcome: "failed", code: "ANSWER_TOO_LARGE" }) && seenAt("chunked").at(-1)?.headers !== undefined, "the same where n8n says no length: the body is counted as it comes", c.text.slice(0, 120));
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
  section("[11] a stand-in that never answers: lost after the hand-off, and its place held until the grace passes");
  for (const DEADLINE of [250, 600]) await part(`  a deadline ${DEADLINE} ms away`, async () => {
    // The limit: the later of the deadline and the execution timeout (300 ms), plus the hold grace. Each side of the "later" has its run.
    const limit = Math.max(DEADLINE, EXECUTION_S * 1000) + NODE_MS;
    const linesBefore = lines.length;
    const t0 = performance.now();
    const r = request("silent", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, r);
    const answeredMs = performance.now() - t0;
    ok(got.status === 200 && same(got.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), `a deadline ${DEADLINE} ms away: at it the REST core is told outcome_unknown (DEADLINE_PASSED)`, got);
    ok(answeredMs >= DEADLINE - 30 && answeredMs < DEADLINE + 200, `…at the deadline, not before, and within the margin a sender waits (${Math.round(answeredMs)} ms of ${DEADLINE})`);
    const seen = seenAt("silent").find((s) => s.body === JSON.stringify({ handle: r.handle }));
    ok(seen !== undefined && !seen.aborted && d.places().some((p) => p.run === r.run && p.state === "waiting"), "its place is still held and n8n's connection kept: n8n may yet answer");
    const second = await ask(d, { ...r, handle: newHandle(), deadlineMs: Date.now() + 5000 });
    ok(second.status === 409 && seenAt("silent").filter((s) => !s.aborted).length === 1, "a second request for it meanwhile is refused (RUN_IN_FLIGHT)", second);
    ok(await until(() => !d.places().some((p) => p.run === r.run)), "the place is let go");
    const gone = performance.now() - t0;
    ok(gone >= limit - 30 && gone < limit + LATE, `…at the later of the deadline and the execution timeout, plus one hold grace (${Math.round(gone)} ms of ${limit})`);
    ok(await until(() => seen?.aborted === true), "n8n's connection is dropped then");
    await d.reported();
    ok(reportsOf(r.run).length === 0, "no end is reported: none was seen, and the REST core's sweep closes the run");
    if (DEADLINE === 250) ok(lines.slice(linesBefore).some((l) => /example\/silent, run [0-9a-f]{12}…: no answer from n8n by its deadline/.test(l)) && lines.slice(linesBefore).some((l) => /example\/silent.*the connection is dropped and its place let go/.test(l)), "both are said, the run named by the start of its digest");
  });

  await part("[12] an answer after the deadline: the end is reported, late, and the place follows the answer", async () => {
    const DEADLINE = 150;
    const late = request("late-ok", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, late);
    ok(same(got.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }) && reportsOf(late.run).length === 0 && d.places().some((p) => p.run === late.run), "at the deadline: outcome_unknown, nothing reported yet, the place held", got);
    ok(await until(() => reportsOf(late.run).length === 1), "when n8n answers 200, the end is reported: the one word the REST core gets of it");
    const told = reportsOf(late.run)[0]!;
    ok(told.headers[KEY_HEADERS[0]] === COORDINATE_KEY && told.body === JSON.stringify({ run: late.run }), "…at /v1/run-end, with the coordinate key and the run's digest alone", told);
    const reported = JSON.stringify(told.headers) + told.body;
    ok(!reported.includes(TRIGGER_KEY) && !reported.includes(DISPATCH_KEY) && !reported.includes(late.handle), "the REST core is sent neither the trigger key, nor the dispatch key, nor the handle");
    ok(await until(() => !d.places().some((p) => p.run === late.run), 300), "…and the place is let go at once");
    ok(seenAt("late-ok").at(-1)?.aborted === false, "n8n's connection was kept to its answer, not dropped");

    const fail = request("late-fail", { deadlineMs: Date.now() + DEADLINE });
    const first = await ask(d, fail);
    ok(same(first.body, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), "a workflow that fails after its deadline is first answered as any that has not answered", first);
    ok(await until(() => reportsOf(fail.run).length === 1), "when n8n answers 500 after the deadline, the end is reported too");
    const at = performance.now();
    ok(d.places().some((p) => p.run === fail.run && p.state === "held"), "…and the place is held one hold grace from that answer");
    ok(await until(() => !d.places().some((p) => p.run === fail.run)) && performance.now() - at >= NODE_MS - 40 && performance.now() - at < NODE_MS + LATE, `…and let go after it (${Math.round(performance.now() - at)} ms of ${NODE_MS})`);
    await d.reported();
    ok(reportsOf(late.run).length === 1 && reportsOf(fail.run).length === 1, "each late end is reported once");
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
    // Seven late ends at once, each with its own answers from the REST core.
    const plans: Record<string, number[]> = { taken: [503, 503], given_up: [503, 503, 503], unauthorized: [401], no_run: [404], fault: [500], moved: [307], plain: [] };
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
    ok(tries("given_up") === 3 && saidOf("given_up", /^dispatch: the late end of example\/late-ok, run [0-9a-f]{12}… was not recorded: the REST core answered 503 at \/v1\/run-end — the run is closed by its sweep all the same$/) && !saidOf("taken", /not recorded/), "after its tries it is left, and said: the sweep closes the run all the same", lines.slice(linesBefore));
    ok(tries("unauthorized") === 1 && saidOf("unauthorized", /answered 401 at \/v1\/run-end \(OB1_COORDINATE_KEY is not a `coordinate` key it lists, or is revoked\)/), "a refusal that is no \"try again\" (401) is not tried again, and says what to look at");
    ok(tries("no_run") === 1 && tries("fault") === 1, "nor is a 404 (no such run), nor a 500: a 503 alone asks for another try");
    ok(tries("moved") === 1 && elsewhereHits === elsewhereBefore && saidOf("moved", /answered 307 at \/v1\/run-end/), "a redirect is not followed: the coordinate key goes to the REST core and nowhere else", { tries: tries("moved"), elsewhere: elsewhereHits - elsewhereBefore });
    ok(REPORT_WAITS_MS.join() === "250,1000,4000", "outside a suite the further tries come 250 ms, 1 s and 4 s apart");

    // No answer at all: a REST core that takes the connection and drops it, three times.
    const deaf = await rawServer((socket) => socket.destroy());
    const unheard = start({ api: `http://127.0.0.1:${deaf.port}` });
    try {
      await ask(unheard, request("late-ok", { deadlineMs: Date.now() + 150 }));
      ok(await until(() => deaf.hits() === 3) && (await unheard.reported(), deaf.hits() === 3) && lines.some((l) => /was not recorded: the REST core did not answer at \/v1\/run-end/.test(l)), "with no answer from the REST core the report is tried again as after a 503, then left and said", deaf.hits());
    } finally { await unheard.stop(); deaf.close(); }

    // A stop ends the waiting between tries.
    const waiting = start({ reportWaitsMs: [60_000] });
    try {
      const r = request("late-ok", { deadlineMs: Date.now() + 150 });
      apiPlan.set(r.run, [503, 503]);
      await ask(waiting, r);
      ok(await until(() => reportsOf(r.run).length === 1), "a report refused 503 waits for its next try");
      const t0 = performance.now();
      await waiting.stop();
      await waiting.reported();
      ok(performance.now() - t0 < 1500 && reportsOf(r.run).length === 1 && lines.some((l) => /was not recorded: the coordinator stopped before its next try/.test(l)), "a stop ends that wait, no further try is made, and it is said", { ms: Math.round(performance.now() - t0), tries: reportsOf(r.run).length });
    } finally { await waiting.stop(); }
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
    ok(await until(() => s.places().length === 2 && seenAt("silent").some((x) => x.body === JSON.stringify({ handle: r.handle }))) && s.places().some((p) => p.run === failed.run && p.state === "held"), "one run is in flight, and another's place is held past its end");
    const seen = seenAt("silent").find((x) => x.body === JSON.stringify({ handle: r.handle }))!;

    // The stop asked for: nothing new is started, and what waits goes on.
    const before = n8nSeen.length;
    s.quiesce();
    const refused = await ask(s, request("ok"));
    ok(refused.status === DISPATCH_REFUSALS.STOPPING && refused.status === 503 && same(refused.body, { code: "STOPPING" }) && n8nSeen.length === before, "from the moment the stop is asked for, a new request is refused (STOPPING) and starts nothing", refused);
    ok(s.places().some((p) => p.run === r.run && p.state === "waiting") && !seen.aborted, "…while the run in flight goes on waiting for its answer");

    const stopping = s.stop();
    const again = s.stop();
    const got = await waiting;
    ok(got.status === 200 && same(got.body, { outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" }), "at the stop its request is answered: outcome_unknown (COORDINATOR_STOPPED)", got);
    ok(again === stopping, "a second stop is the first's own: it waits on it, and answers no sooner");
    await stopping;
    ok(s.places().length === 0 && (await until(() => seen.aborted)), "both places are let go, and the waiting run's connection to n8n dropped");
    const after = await ask(s, request("ok")).then((x) => x.status, () => "refused");
    ok(after === "refused", "and the listener is gone", after);

    // A request whose head arrives before the stop is asked for and whose body after: refused, nothing started.
    const s2 = start();
    try {
      const r2 = request("ok");
      const body = JSON.stringify(r2);
      const seenBefore = n8nSeen.length;
      const got2 = await raw(s2.port, [`POST ${DISPATCH_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n${DISPATCH_HEADER}: ${DISPATCH_KEY}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n`, body], { between: () => s2.quiesce() });
      ok(/^HTTP\/1\.1 503 /.test(got2) && n8nSeen.length === seenBefore && s2.places().length === 0, "a request whose body comes after the stop was asked for is refused too, and starts nothing", got2.slice(0, 60));
    } finally { await s2.stop(); }
  });

  // ── [17] the coordinator's own start and stop ─────────────────────────────
  await part("[17] the coordinator starts the listener where the dispatch key is set, and not where it is not", async () => {
    const env = { PATH: process.env.PATH ?? "", [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY, OB1_PLUGINS: "example,broken", OB1_LISTEN_HOST: "127.0.0.1" };
    // The enabled plugins here: the sound one, and the tree of files that will not do.
    const tree = join(root, "tree");
    plant("example", "ok", {}, tree);
    plant("example", "unpublished", {}, tree);
    plant("broken", "undeclared", { declare: null }, tree);
    const planted = { port: 0, n8n: `http://127.0.0.1:${n8n.port}`, api: `http://127.0.0.1:${api.port}`, pluginsDir: tree };
    // A pass that takes most of a second to end once told to.
    const slowPass = join(root, "slow-pass.ts");
    const passUp = join(root, "slow-pass.up");
    writeFileSync(slowPass, `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 700));\nprocess.on("SIGINT", () => setTimeout(() => process.exit(0), 700));\nsetInterval(() => {}, 1000);\nawait Bun.write(${JSON.stringify(passUp)}, "up");\n`);
    const said: string[] = [];
    const writer = { out: (l: string) => void said.push(l), err: (l: string) => void said.push(l) };
    const c = coordinate({ env, sql: null, asOwnUsers: false, children: [{ ...CHILDREN["board-sync"], script: slowPass, args: () => [] }], writer, dispatch: planted });
    const line = said.find((l) => /^coordinator: starts the runs the REST core asks for, on :\d+\/v1\/dispatch \(OB1_DISPATCH_KEY\) — 2 workflows the enabled plugins declare: example\/ok, example\/unpublished$/.test(l));
    const port = Number(line?.match(/on :(\d+)\//)?.[1]);
    ok(line !== undefined, "it says where it listens and which workflows it starts", said);
    ok(said.some((l) => l === `dispatch: plugins/broken/workflows/undeclared.json is not started: it is not declared: plugins/broken/workflows.json has no "undeclared", so no operation runs it`), "what it will not start is said in its own log at its start", said);
    ok((process.env.NO_PROXY ?? "").split(",").includes("127.0.0.1") && (process.env.no_proxy ?? "").split(",").includes("127.0.0.1"), "n8n's and the REST core's hosts are kept off any proxy, in both spellings of the setting");
    const r = request("ok");
    const got = await ask({ port }, r);
    ok(got.body?.outcome === "answered" && seenAt("ok").at(-1)?.body === JSON.stringify({ handle: r.handle }), "a request to it starts the run", got);
    await ask({ port }, request("unpublished"));
    ok(said.some((l) => /^dispatch: example\/unpublished, run [0-9a-f]{12}…: unavailable \(NOT_PUBLISHED\), n8n's status 404$/.test(l)), "the dispatch's own lines reach the coordinator's log");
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
    const c2 = coordinate({ env: { ...env, [DISPATCH_KEY_ENV]: "" }, sql: null, asOwnUsers: false, children: [], writer: { out: (l) => void without.push(l), err: (l) => void without.push(l) }, dispatch: planted });
    ok(!without.some((l) => /runs|dispatch|OB1_DISPATCH_KEY|OB1_TRIGGER_KEY|OB1_COORDINATE_KEY/.test(l)), "with no dispatch key it listens for none and says nothing of runs: the passes run as before", without);
    c2.stop("SIGTERM");
    await c2.done;

    const half: string[] = [];
    const c3 = coordinate({ env: { ...env, [COORDINATE_KEY_ENV]: "" }, sql: null, asOwnUsers: false, children: [], writer: { out: (l) => void half.push(l), err: (l) => void half.push(l) }, dispatch: planted });
    ok(half.some((l) => /OB1_DISPATCH_KEY is set, but OB1_COORDINATE_KEY is not: no run's late end could be reported — not listening for runs/.test(l)) && !half.some((l) => /starts the runs/.test(l)), "with the dispatch key and not its coordinate key, it says so and does not listen", half);
    c3.stop("SIGTERM");
    await c3.done;

    // The port taken: said, and the coordinator runs on.
    const taken: string[] = [];
    const c4 = coordinate({ env, sql: null, asOwnUsers: false, children: [], writer: { out: (l) => void taken.push(l), err: (l) => void taken.push(l) }, dispatch: { ...planted, port: d.port } });
    ok(taken.some((l) => new RegExp(`^coordinator: could not listen on :${d.port} for runs \\(.+\\) — a workflow operation answers UNAVAILABLE$`).test(l)), "a port already taken is said, and the coordinator runs on", taken);
    c4.stop("SIGTERM");
    ok((await c4.done) === 0, "…to its own stop");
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
    // A process of its own, as the coordinator's is, with the proxy in its environment: it starts a dispatcher, asks it for one run and prints the answer.
    const child = join(root, "proxy-child.ts");
    writeFileSync(child, `
import { offProxy, readWorkflows, startDispatch } from ${JSON.stringify(join(import.meta.dir, "dispatch.ts"))};
const [n8n, api, key, trigger, coordinate, plugins, guard, request] = process.argv.slice(2);
if (guard === "guarded") for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = offProxy([n8n, api], process.env[name]);
const d = startDispatch({ key, triggerKey: trigger, coordinateKey: coordinate, workflows: readWorkflows(plugins, ["example"]).startable, n8n, api, port: 0, hostname: "127.0.0.1" });
const socket = await Bun.connect({ hostname: "127.0.0.1", port: d.port, socket: { data(_s, data) { process.stdout.write(data); } } });
socket.write("POST /v1/dispatch HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nx-ob1-dispatch: " + key + "\\r\\ncontent-type: application/json\\r\\ncontent-length: " + request.length + "\\r\\n\\r\\n" + request);
await Bun.sleep(900);
await d.stop();
process.exit(0);
`);
    const run = async (variable: string, guard: string) => {
      proxied.length = 0;
      const r = request("ok");
      const seenBefore = seenAt("ok").length;
      const p = Bun.spawn([process.execPath, "--no-install", "--no-env-file", child, `http://127.0.0.1:${n8n.port}`, `http://127.0.0.1:${api.port}`, DISPATCH_KEY, TRIGGER_KEY, COORDINATE_KEY, plugins, guard, JSON.stringify(r)],
        { env: { PATH: process.env.PATH ?? "", [variable]: proxyUrl }, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      await p.exited;
      return { out, direct: seenAt("ok").length - seenBefore, proxied: [...proxied] };
    };
    for (const variable of ["HTTP_PROXY", "ALL_PROXY"]) {
      const bare = await run(variable, "bare");
      ok(bare.proxied.length === 1 && bare.proxied[0]!.includes(TRIGGER_KEY) && bare.direct === 0, `with ${variable} set and nothing done, Bun sends the trigger's call to the proxy, key and all: what the guard is for`, { proxied: bare.proxied.length, direct: bare.direct });
      const guarded = await run(variable, "guarded");
      ok(guarded.proxied.length === 0 && guarded.direct === 1 && /"outcome":"answered","answer":\{"count":3\}/.test(guarded.out), `with n8n's and the REST core's hosts in NO_PROXY, as the coordinator sets them, the call goes to n8n direct under ${variable}`, { proxied: guarded.proxied.length, direct: guarded.direct, out: guarded.out.slice(-80) });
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
