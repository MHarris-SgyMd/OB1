/**
 * db/test-dispatch.ts — the coordinator's dispatch (SMD-5504 PR 1;
 * docs/brain-coordinator.md, "The dispatch"): the request's and the answer's
 * shapes (server-portable/dispatch.ts), the read of the enabled plugins'
 * workflow files, and the listener itself against a stand-in n8n and a
 * stand-in REST core, each a Bun.serve of this suite's on the loopback. No
 * database, no n8n, no network beyond the loopback.
 *
 *   cd db && bun test-dispatch.ts
 *
 * The times a row waits on are a test's: an execution timeout of 0.3 s and a
 * node timeout of 200 ms in the planted files, so a hold grace is 200 ms.
 * Each row waits on what happened (until), never on a length of time alone.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepsEveryRule, TRIGGER_HEADER } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_CODES, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_PATH, DISPATCH_REFUSALS, MIN_STACK_KEY, readDispatchAnswer, readDispatchRequest, stackKeyProblem,
  type DispatchRequest,
} from "../server-portable/dispatch.ts";
import { RUN_DEADLINE_MAX_S } from "../server-portable/plugin-workflows.ts";
import { RUN_END_PATH } from "../server-portable/run-shapes.ts";
import { CHILDREN, COORDINATOR_OWN, childEnv, coordinate } from "./coordinator.ts";
import { answerOf, dispatchSettings, endSeen, heldPast, nothingSent, readWorkflows, startDispatch, startableKey, TRIGGER_KEY_ENV, WORKFLOW_FILE_MAX, type Dispatcher, type TriggerEnd } from "./dispatch.ts";
import { createAssert, type BooleanAssert } from "./test-support.ts";

const { assert, report } = createAssert();
const ok: BooleanAssert = assert;
const section = (name: string) => console.log(`\n${name}`);

const secret = (tag: string) => `${tag}-${randomBytes(24).toString("hex")}`;
const DISPATCH_KEY = secret("dispatch"), TRIGGER_KEY = secret("trigger"), COORDINATE_KEY = secret("coordinate");
const newHandle = () => randomBytes(16).toString("hex");
const newRun = () => createHash("sha256").update(randomBytes(16)).digest("hex");
const handles: string[] = [];

/** Wait until `cond` holds, at most `ms`: true where it came to hold. */
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!cond()) { if (performance.now() > end) return false; await Bun.sleep(5); }
  return true;
}

// ── The planted plugins' directory ──────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), "ob1-dispatch-"));
const plugins = join(root, "plugins");
const EXECUTION_S = 0.3, NODE_MS = 200;
/** A workflow file that keeps every rule (workflow-rules.ts), at the path and with the times a row asks for. */
function plant(plugin: string, file: string, o: { path?: string; executionS?: number | null; nodeMs?: number | null; edit?: (w: any) => void } = {}, base: string = plugins): void {
  const w = keepsEveryRule(plugin, null);
  w.nodes[0].parameters.path = o.path ?? `${plugin}/${file}`;
  if (o.executionS === null) delete w.settings.executionTimeout; else w.settings.executionTimeout = o.executionS ?? EXECUTION_S;
  for (const n of w.nodes) if (n.parameters?.options?.timeout !== undefined) { if (o.nodeMs === null) delete n.parameters.options.timeout; else n.parameters.options.timeout = o.nodeMs ?? NODE_MS; }
  o.edit?.(w);
  mkdirSync(join(base, plugin, "workflows"), { recursive: true });
  writeFileSync(join(base, plugin, "workflows", `${file}.json`), JSON.stringify(w));
}
const BEHAVIOURS = ["ok", "refusal", "forbidden", "unpublished", "fails", "text", "large", "moved", "silent", "late-ok", "late-fail"] as const;
for (const b of BEHAVIOURS) plant("example", b);
// A workflow whose node timeouts differ: the hold grace is the longest.
plant("example", "two-speeds", { edit: (w) => { const http = w.nodes.filter((n: any) => n.parameters?.options?.timeout !== undefined); http[0].parameters.options.timeout = 150; http[1].parameters.options.timeout = 900; } });
// A plugin OB1_PLUGINS does not name.
plant("unlisted", "ok");

// ── The stand-ins ───────────────────────────────────────────────────────────
type Seen = { path: string; headers: Record<string, string>; body: string; aborted: boolean };
const n8nSeen: Seen[] = [];
const elsewhere = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { elsewhereHits++; return new Response("{}"); } });
let elsewhereHits = 0;
const LATE_MS = 380;
const n8n = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const seen: Seen = { path, headers: Object.fromEntries(req.headers), body: await req.text(), aborted: false };
    n8nSeen.push(seen);
    req.signal.addEventListener("abort", () => { seen.aborted = true; });
    const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    switch (path.replace("/webhook/example/", "")) {
      case "ok": case "two-speeds": return j(200, { count: 3 });
      case "refusal": return j(200, { refusal: { status: 409, code: "ALREADY" } });
      case "forbidden": return new Response("Authorization data is wrong!", { status: 403 });
      case "unpublished": return j(404, { code: 404, message: "not registered" });
      case "fails": return j(500, { message: "Error in workflow" });
      case "text": return new Response("not JSON at all", { status: 200 });
      case "large": return new Response(JSON.stringify("x".repeat(DISPATCH_ANSWER_MAX)), { status: 200, headers: { "content-type": "application/json" } });
      case "moved": return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${elsewhere.port}/took-the-key` } });
      case "silent": await new Promise<void>((settle) => req.signal.addEventListener("abort", () => settle())); return j(200, {});
      case "late-ok": await Bun.sleep(LATE_MS); return j(200, { late: true });
      case "late-fail": await Bun.sleep(LATE_MS); return j(500, { message: "Error in workflow" });
      default: return j(404, { code: 404 });
    }
  },
});
const seenAt = (workflow: string) => n8nSeen.filter((s) => s.path === `/webhook/example/${workflow}`);

type Reported = { headers: Record<string, string>; body: string };
const apiSeen: Reported[] = [];
/** What the stand-in REST core answers the next reports: 200 once the list is used up. */
let apiAnswers: number[] = [];
const api = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    if (new URL(req.url).pathname !== RUN_END_PATH || req.method !== "POST") return new Response("no route", { status: 404 });
    apiSeen.push({ headers: Object.fromEntries(req.headers), body: await req.text() });
    const status = apiAnswers.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? { state: "succeeded", closed: false, nodeRecorded: false } : { code: "X" }), { status, headers: { "content-type": "application/json" } });
  },
});
const reportsOf = (run: string) => apiSeen.filter((r) => { try { return JSON.parse(r.body).run === run; } catch { return false; } });

// A stand-in that takes the request and drops the connection, as a killed n8n does.
const dropper = createServer((socket) => { socket.once("data", () => socket.destroy()); });
await new Promise<void>((settle) => dropper.listen(0, "127.0.0.1", () => settle()));
const dropperPort = (dropper.address() as { port: number }).port;
// A port nothing listens on.
const closed = createServer();
await new Promise<void>((settle) => closed.listen(0, "127.0.0.1", () => settle()));
const closedPort = (closed.address() as { port: number }).port;
await new Promise<void>((settle) => closed.close(() => settle()));

const lines: string[] = [];
const { startable, lines: readLines } = readWorkflows(plugins, ["example"]);
const start = (over: Partial<Parameters<typeof startDispatch>[0]> = {}): Dispatcher => startDispatch({
  key: DISPATCH_KEY, triggerKey: TRIGGER_KEY, coordinateKey: COORDINATE_KEY, workflows: startable,
  n8n: `http://127.0.0.1:${n8n.port}`, api: `http://127.0.0.1:${api.port}`, port: 0, hostname: "127.0.0.1", log: (l) => lines.push(l), reportWaitsMs: [20, 20], ...over,
});
const d = start();

type Asked = { status: number; body: any; text: string };
async function ask(to: Dispatcher, body: unknown, o: { key?: string | null; method?: string; path?: string } = {}): Promise<Asked> {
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
const request = (workflow: string, over: Partial<DispatchRequest> = {}): DispatchRequest => {
  const handle = newHandle();
  handles.push(handle);
  return { run: newRun(), handle, class: "live", deadlineMs: Date.now() + 5000, plugin: "example", workflow, idempotent: false, ...over };
};

try {
  // ── [1] the shapes ────────────────────────────────────────────────────────
  section("[1] the request's and the answer's shapes (server-portable/dispatch.ts)");
  {
    const whole = { ...request("ok"), root: newRun() };
    const read = readDispatchRequest(JSON.parse(JSON.stringify(whole)));
    ok("request" in read && JSON.stringify(read.request) === JSON.stringify(whole), "a whole request is read as it was sent, its root with it");
    const { root: _root, ...rootless } = whole;
    const read2 = readDispatchRequest(rootless);
    ok("request" in read2 && !Object.hasOwn(read2.request, "root"), "…and one with no root has none");
    const bad: [string, unknown, RegExp][] = [
      ["no object", [whole], /not a JSON object/],
      ["a run's id in place of its digest", { ...whole, run: newHandle() }, /^run is not the sha256/],
      ["a handle of the wrong length", { ...whole, handle: "ab12" }, /^handle is not 32/],
      ["a handle in capitals", { ...whole, handle: whole.handle.toUpperCase().replace(/[0-9]/g, "A") }, /^handle is not 32/],
      ["a class of its own", { ...whole, class: "urgent" }, /^class is not one of live, background/],
      ["a deadline as text", { ...whole, deadlineMs: String(whole.deadlineMs) }, /^deadlineMs is not a whole number/],
      ["a deadline with a fraction", { ...whole, deadlineMs: whole.deadlineMs + 0.5 }, /^deadlineMs is not a whole number/],
      ["a deadline of nothing", { ...whole, deadlineMs: 0 }, /^deadlineMs is not a whole number/],
      ["no plugin", { ...whole, plugin: "" }, /^plugin is not a name/],
      ["a workflow's name of 101 characters", { ...whole, workflow: "w".repeat(101) }, /^workflow is not a name/],
      ["a workflow's name with a space after it", { ...whole, workflow: "ok " }, /^workflow is not a name/],
      ["idempotent as text", { ...whole, idempotent: "false" }, /^idempotent is not true or false/],
      ["a root that is no digest", { ...whole, root: "root" }, /^root is not the sha256/],
      ["the run's input beside it", { ...whole, input: { text: "a thought" } }, /holds a field that is no part of a dispatch \("input"\)/],
      ["a trigger's path beside it", { ...whole, path: "example/ok" }, /no part of a dispatch \("path"\)/],
    ];
    for (const [name, value, says] of bad) {
      const r = readDispatchRequest(value);
      ok("problem" in r && says.test(r.problem) && !r.problem.includes(whole.handle), `refused, by its field's name and never its value: ${name}`, r);
    }
    for (const field of ["run", "handle", "class", "deadlineMs", "plugin", "workflow", "idempotent"] as const) {
      const { [field]: _gone, ...rest } = whole;
      const r = readDispatchRequest(rest);
      ok("problem" in r && r.problem.startsWith(`${field} `), `refused without its ${field}`, r);
    }

    const codes = Object.entries(DISPATCH_CODES).flatMap(([outcome, list]) => list.map((code) => ({ outcome, code })));
    ok(codes.length === 12 && codes.every((c) => /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(c.code) && c.code.length <= 64), "every code of an answer has a run failure code's shape, so a run can be closed with it");
    ok(codes.every((c) => JSON.stringify(readDispatchAnswer(JSON.parse(JSON.stringify(c)))) === JSON.stringify(c)), "each outcome's answer with a code of its own is read");
    ok(readDispatchAnswer({ outcome: "answered", answer: null })?.outcome === "answered" && readDispatchAnswer({ outcome: "answered", answer: { refusal: {} } }) !== null, "an answered one is read, whatever the answer holds");
    const noAnswer: [string, unknown][] = [
      ["a code of another outcome's", { outcome: "unavailable", code: "WORKFLOW_FAILED" }], ["an outcome of its own", { outcome: "succeeded", code: "OK" }],
      ["answered with no answer", { outcome: "answered" }], ["answered with a code beside it", { outcome: "answered", answer: 1, code: "X" }],
      ["a failure with more beside it", { outcome: "failed", code: "WORKFLOW_FAILED", node: "Fetch" }], ["no object", "answered"], ["an outcome named by a prototype's key", { outcome: "constructor", code: "X" }],
    ];
    for (const [name, value] of noAnswer) ok(readDispatchAnswer(value) === null, `no answer: ${name}`);

    ok(stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY)) === null && stackKeyProblem("A_KEY", "k".repeat(MIN_STACK_KEY - 1)) === `A_KEY is ${MIN_STACK_KEY - 1} characters, under ${MIN_STACK_KEY}`, `a key of ${MIN_STACK_KEY} characters will do, and one shorter will not`);
    ok(/not printable ASCII/.test(stackKeyProblem("A_KEY", `${"k".repeat(40)} k`) ?? "") && /not printable ASCII/.test(stackKeyProblem("A_KEY", `${"k".repeat(40)}é`) ?? ""), "a key with a space, or a character outside ASCII, will not do: a header would not carry it whole");
  }

  // ── [2] the settings ──────────────────────────────────────────────────────
  section("[2] the three keys from the environment (dispatchSettings)");
  {
    const env = { [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY };
    ok(dispatchSettings({}) === null && dispatchSettings({ [DISPATCH_KEY_ENV]: "  ", [TRIGGER_KEY_ENV]: TRIGGER_KEY }) === null, "with no dispatch key there is no dispatch, and nothing to say");
    const got = dispatchSettings({ ...env, [DISPATCH_KEY_ENV]: ` ${DISPATCH_KEY} ` });
    ok(got !== null && !("problem" in got) && got.key === DISPATCH_KEY && got.triggerKey === TRIGGER_KEY && got.coordinateKey === COORDINATE_KEY, "with all three, each is read, trimmed");
    const problems: [string, Record<string, string>, RegExp][] = [
      ["a short dispatch key", { ...env, [DISPATCH_KEY_ENV]: "short" }, /^coordinator: OB1_DISPATCH_KEY is 5 characters, under 32 — not listening for runs/],
      ["no trigger key", { ...env, [TRIGGER_KEY_ENV]: "" }, /OB1_DISPATCH_KEY is set, but OB1_TRIGGER_KEY is not/],
      ["a short trigger key", { ...env, [TRIGGER_KEY_ENV]: "t".repeat(31) }, /OB1_TRIGGER_KEY is 31 characters, under 32/],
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
    ok(COORDINATOR_OWN.includes("OB1_PLUGINS"), "…and so is the plugin list, which no pass reads");
    const handed = childEnv(CHILDREN.sleep, { ...env, OB1_PLUGINS: "example", OB1_LLM_MODEL: "a-model" });
    ok(handed.OB1_LLM_MODEL === "a-model" && handed.OB1_PLUGINS === undefined && !Object.keys(handed).some((k) => k in env) && !Object.values(handed).some((v) => [DISPATCH_KEY, TRIGGER_KEY, COORDINATE_KEY].includes(v)), "…so a pass is handed none of them, among what it is handed");
  }

  // ── [3] the files ─────────────────────────────────────────────────────────
  section("[3] the enabled plugins' workflow files (readWorkflows)");
  {
    ok(readLines.length === 0 && startable.size === BEHAVIOURS.length + 1, `every planted file of the enabled plugin is startable (${startable.size}), and nothing is said`, readLines);
    const one = startable.get(startableKey("example", "ok"));
    ok(one?.path === "example/ok" && one.executionMs === EXECUTION_S * 1000 && one.graceMs === NODE_MS, "a file gives its trigger's path, its execution timeout in ms and its node timeout as the hold grace", one);
    ok(startable.get(startableKey("example", "two-speeds"))?.graceMs === 900, "the hold grace is the longest of a file's node timeouts");
    ok(![...startable.keys()].some((k) => k.startsWith("unlisted/")), "a plugin OB1_PLUGINS does not name has none of its files read");
    ok(readWorkflows(plugins, ["example", "unlisted", "example"]).startable.size === startable.size + 1, "a plugin named twice is read once");

    // A second tree, of files the coordinator could not start or hold a place for.
    const other = join(root, "others");
    const dir = join(other, "broken", "workflows");
    const putIn = (file: string, o: Parameters<typeof plant>[2]) => plant("broken", file, o, other);
    putIn("fine", {});
    putIn("no-execution-timeout", { executionS: null });
    putIn("a-node-untimed", { nodeMs: null });
    putIn("zero-node-timeout", { nodeMs: 0 });
    putIn("a-day-and-a-second", { executionS: RUN_DEADLINE_MAX_S + 1 });
    putIn("a-node-of-two-days", { nodeMs: 2 * RUN_DEADLINE_MAX_S * 1000 });
    putIn("a-day-exactly", { executionS: RUN_DEADLINE_MAX_S, nodeMs: RUN_DEADLINE_MAX_S * 1000 });
    putIn("another-plugins-path", { path: "example/ok" });
    putIn("climbs-out", { path: "broken/../example/ok" });
    putIn("no-trigger", { edit: (w) => { w.nodes.shift(); } });
    putIn("no-http-node", { edit: (w) => { w.nodes = w.nodes.filter((n: any) => n.parameters?.options?.timeout === undefined); } });
    putIn("same-path-a", { path: "broken/shared" });
    putIn("same-path-b", { path: "broken/shared" });
    writeFileSync(join(dir, "not-json.json"), "{ this is no JSON");
    writeFileSync(join(dir, "Capitals.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "not a workflow");
    writeFileSync(join(dir, "too-large.json"), `{"pad":"${"x".repeat(WORKFLOW_FILE_MAX)}"}`);
    symlinkSync(join(dir, "fine.json"), join(dir, "a-link.json"));
    mkdirSync(join(dir, "a-directory.json"));
    const broken = readWorkflows(other, ["broken", "../plugins/example", "no-such-plugin"]);
    ok([...broken.startable.keys()].join() === "broken/a-day-exactly,broken/fine", "of a tree of files it could not start, only the sound ones are startable: one whose timeouts are a day exactly is", [...broken.startable.keys()]);
    const said = (file: string, why: RegExp) => broken.lines.some((l) => l.startsWith(`dispatch: plugins/broken/workflows/${file} is not started: `) && why.test(l));
    const expected: [string, RegExp][] = [
      ["no-execution-timeout.json", /it sets no execution timeout/], ["a-node-untimed.json", /its node "[^"]+" sets no timeout of its own/], ["zero-node-timeout.json", /sets no timeout of its own/],
      ["a-day-and-a-second.json", /its execution timeout is over 86400 seconds/], ["a-node-of-two-days.json", /a node's timeout of it is over 86400 seconds/],
      ["another-plugins-path.json", /its trigger's path is not under broken\//], ["climbs-out.json", /its trigger's path is not under broken\//], ["no-trigger.json", /its trigger's path is not under broken\//],
      ["no-http-node.json", /it has no HTTP Request node/], ["same-path-a.json", /its trigger's path \(broken\/shared\) is also broken\/same-path-b's/], ["same-path-b.json", /is also broken\/same-path-a's/],
      ["not-json.json", /it is not JSON/], ["Capitals.json", /it is not named as a workflow file is/], ["too-large.json", /it is over 1048576 bytes/], ["a-link.json", /it is no regular file/], ["a-directory.json", /it is no regular file/],
    ];
    for (const [file, why] of expected) ok(said(file, why), `left out, and said: ${file}`, broken.lines.filter((l) => l.includes(file)));
    ok(!broken.lines.some((l) => l.includes("notes.txt")), "a file that is no .json is passed over with nothing said");
    ok(broken.lines.some((l) => /OB1_PLUGINS names "\.\.\/plugins\/example", which is no plugin's name/.test(l)) && !broken.startable.has("../plugins/example/ok"), "a name that is no plugin's name is said, and no directory is read through it");
    ok(broken.lines.length === expected.length + 1, "…and a plugin with no workflows directory says nothing", broken.lines);
  }

  // ── [4] the classification ────────────────────────────────────────────────
  section("[4] what an end of the trigger's call means (answerOf, endSeen, heldPast, nothingSent)");
  {
    const table: [string, TriggerEnd, string, string | null, boolean, boolean][] = [
      ["n8n's 200 with JSON", { kind: "answered", answer: { a: 1 } }, "answered", null, true, false],
      ["a 200 that is not JSON", { kind: "bad_answer", code: "ANSWER_NOT_JSON" }, "failed", "ANSWER_NOT_JSON", true, false],
      ["a 200 too large", { kind: "bad_answer", code: "ANSWER_TOO_LARGE" }, "failed", "ANSWER_TOO_LARGE", true, false],
      ["a 500", { kind: "status", status: 500 }, "failed", "WORKFLOW_FAILED", true, true],
      ["a 403", { kind: "status", status: 403 }, "unavailable", "TRIGGER_REFUSED", false, false],
      ["a 404", { kind: "status", status: 404 }, "unavailable", "NOT_PUBLISHED", false, false],
      ["a 302", { kind: "status", status: 302 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a 503", { kind: "status", status: 503 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a 201", { kind: "status", status: 201 }, "outcome_unknown", "TRIGGER_STATUS", false, true],
      ["a throw before anything was sent", { kind: "lost", sent: false }, "unavailable", "N8N_UNREACHABLE", false, false],
      ["a throw after", { kind: "lost", sent: true }, "outcome_unknown", "CONNECTION_LOST", false, true],
    ];
    for (const [name, end, outcome, code, seen, held] of table) {
      const a = answerOf(end);
      ok(a.outcome === outcome && (a.outcome === "answered" ? code === null : a.code === code) && readDispatchAnswer(JSON.parse(JSON.stringify(a))) !== null && endSeen(end) === seen && heldPast(end) === held,
        `${name}: ${outcome}${code ? ` (${code})` : ""}; its end ${seen ? "reported" : "not reported"}; its place ${held ? "held one grace more" : "let go at once"}`, a);
    }
    const thrown = (code?: string) => Object.assign(new TypeError("x"), code === undefined ? {} : { code });
    ok(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"].every((c) => nothingSent(thrown(c))), "a refused connection and a name that does not resolve mean nothing was sent");
    ok(!["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"].some((c) => nothingSent(thrown(c))) && !nothingSent(thrown()) && !nothingSent(new DOMException("aborted", "AbortError")) && !nothingSent("ENOTFOUND"), "a reset, a timeout, an abort, and a throw with no code may each follow a request n8n took");
  }

  // ── [5] who may ask ───────────────────────────────────────────────────────
  section("[5] a request without the dispatch key starts nothing");
  {
    const before = n8nSeen.length;
    const r = request("ok");
    const none = await ask(d, r, { key: null });
    ok(none.status === 401 && none.body?.code === "UNAUTHORIZED", "no key: 401 UNAUTHORIZED", none);
    const wrong = await ask(d, r, { key: TRIGGER_KEY });
    ok(wrong.status === 401 && wrong.body?.code === "UNAUTHORIZED", "another of the stack's keys: 401", wrong);
    const near = await ask(d, r, { key: `${DISPATCH_KEY.slice(0, -1)}${DISPATCH_KEY.endsWith("0") ? "1" : "0"}` });
    ok(near.status === 401, "a key one character off: 401", near);
    const junk = await ask(d, "{ not JSON", { key: null });
    ok(junk.status === 401, "the key is checked before the body is read: a body that is no JSON, without the key, is 401 too", junk);
    const get = await ask(d, null, { method: "GET" });
    const off = await ask(d, r, { path: "/v1/relay" });
    ok(get.status === 404 && get.body?.code === "NO_ROUTE" && off.status === 404, "a GET, and another path, are no route, with the key or without", { get, off });
    ok(n8nSeen.length === before && d.places().length === 0 && apiSeen.length === 0, "none of them reached n8n, took a place or made a report");
    ok(none.status === DISPATCH_REFUSALS.UNAUTHORIZED && get.status === DISPATCH_REFUSALS.NO_ROUTE && (Object.values(DISPATCH_REFUSALS) as number[]).every((s) => s !== 200), "each refusal's status is the contract's, and none is the 200 an answer has");
  }

  // ── [6] a run started and answered ────────────────────────────────────────
  section("[6] a dispatched run reaches the trigger with the trigger key and the handle alone, and its answer comes back");
  {
    const r = request("ok");
    const got = await ask(d, r);
    ok(got.status === 200 && JSON.stringify(got.body) === JSON.stringify({ outcome: "answered", answer: { count: 3 } }) && readDispatchAnswer(got.body) !== null, "the last node's answer comes back, unread", got);
    const seen = seenAt("ok");
    ok(seen.length === 1 && seen[0]!.headers[TRIGGER_HEADER] === TRIGGER_KEY, "the trigger was called once, at /webhook/<the file's path>, with the trigger key in x-ob1-trigger", seen.map((s) => s.path));
    ok(seen[0]!.body === JSON.stringify({ handle: r.handle }), "its body is the handle and nothing else: no input, no run, no deadline", seen[0]!.body);
    const sent = JSON.stringify(seen[0]!.headers) + seen[0]!.body;
    ok(!sent.includes(DISPATCH_KEY) && !sent.includes(COORDINATE_KEY) && !sent.includes(r.run) && seen[0]!.headers[DISPATCH_HEADER] === undefined && KEY_HEADERS.every((h) => seen[0]!.headers[h] === undefined), "n8n is sent neither the dispatch key, nor the coordinate key, nor the run's digest");
    ok(d.places().length === 0, "the run's place is let go as n8n answers");
    await d.reported();
    const told = reportsOf(r.run);
    ok(told.length === 1 && told[0]!.headers[KEY_HEADERS[0]] === COORDINATE_KEY && told[0]!.body === JSON.stringify({ run: r.run }), "its end is reported once at /v1/run-end, with the coordinate key and the run's digest alone", told);
    const reported = JSON.stringify(told[0]!.headers) + told[0]!.body;
    ok(!reported.includes(TRIGGER_KEY) && !reported.includes(DISPATCH_KEY) && !reported.includes(r.handle), "the REST core is sent neither the trigger key nor the handle back");

    const refused = await ask(d, request("refusal"));
    ok(refused.status === 200 && refused.body?.outcome === "answered" && refused.body.answer?.refusal?.code === "ALREADY", "a workflow's refusal is an answer like any other here: the REST core's to read", refused);
    const child = await ask(d, { ...request("ok"), class: "background", idempotent: true, root: newRun() });
    ok(child.body?.outcome === "answered", "a background run, idempotent, with a root: started as any other until admission and retries read them", child);
  }

  // ── [7] what is refused or answered with nothing started ─────────────────
  section("[7] a request the coordinator does not start");
  {
    const before = n8nSeen.length;
    const malformed = await ask(d, { ...request("ok"), handle: "nope" });
    ok(malformed.status === DISPATCH_REFUSALS.REFUSED_INPUT && malformed.status === 400 && malformed.body?.code === "REFUSED_INPUT" && /^handle is not 32/.test(malformed.body.problem), "a malformed request: 400 REFUSED_INPUT, naming the field", malformed);
    const noJson = await ask(d, "{ not JSON");
    ok(noJson.status === 400 && noJson.body?.code === "REFUSED_INPUT", "a body that is not JSON: 400", noJson);
    const withInput = await ask(d, { ...request("ok"), input: { content: "a thought" } });
    ok(withInput.status === 400 && /no part of a dispatch/.test(withInput.body?.problem ?? ""), "a request that carries the run's input is refused: none is ever sent on", withInput);
    const big = await ask(d, { ...request("ok"), pad: "x".repeat(DISPATCH_BODY_MAX) }).catch((e: unknown) => ({ status: 0, body: undefined, text: String(e) }));
    ok(big.status === 413 || big.status === 0, "a body past the request's bound is not read", big.status);
    const far = await ask(d, request("ok", { deadlineMs: Date.now() + RUN_DEADLINE_MAX_S * 1000 + 60_000 }));
    ok(far.status === 400 && /deadlineMs is more than 86400 seconds away/.test(far.body?.problem ?? ""), "a deadline more than a day away: 400, since no run has one", far);
    const past = await ask(d, request("ok", { deadlineMs: Date.now() - 1 }));
    ok(past.status === 200 && JSON.stringify(past.body) === JSON.stringify({ outcome: "unavailable", code: "PAST_DEADLINE" }), "a run already past its deadline: unavailable (PAST_DEADLINE)", past);
    const unknown = await ask(d, request("no-such-workflow"));
    ok(unknown.status === 200 && JSON.stringify(unknown.body) === JSON.stringify({ outcome: "unavailable", code: "NO_WORKFLOW" }), "a workflow no file is: unavailable (NO_WORKFLOW)", unknown);
    const unlisted = await ask(d, request("ok", { plugin: "unlisted" }));
    ok(unlisted.body?.code === "NO_WORKFLOW", "a workflow of a plugin that is not enabled: NO_WORKFLOW, though its file is there", unlisted);
    const climbing = await ask(d, request("../../unlisted/workflows/ok"));
    ok(climbing.body?.code === "NO_WORKFLOW", "a name that climbs out is a name no file has: NO_WORKFLOW", climbing);
    ok(n8nSeen.length === before && d.places().length === 0, "none of them reached n8n or took a place");
  }

  // ── [8] n8n says nothing ran ──────────────────────────────────────────────
  section("[8] n8n answers 403 or 404, or cannot be reached: nothing ran");
  {
    const reportsBefore = apiSeen.length;
    const forbidden = request("forbidden"), unpublished = request("unpublished");
    const f = await ask(d, forbidden);
    ok(f.status === 200 && JSON.stringify(f.body) === JSON.stringify({ outcome: "unavailable", code: "TRIGGER_REFUSED" }), "a 403: unavailable (TRIGGER_REFUSED)", f);
    const u = await ask(d, unpublished);
    ok(JSON.stringify(u.body) === JSON.stringify({ outcome: "unavailable", code: "NOT_PUBLISHED" }), "a 404: unavailable (NOT_PUBLISHED)", u);
    ok(d.places().length === 0, "the place is let go at once: nothing of n8n's runs on");
    const again = await ask(d, { ...forbidden, handle: newHandle() });
    ok(again.status === 200 && seenAt("forbidden").length === 2, "…so the run can be asked for again straight away, as a retry will");
    const down = start({ n8n: `http://127.0.0.1:${closedPort}` });
    try {
      const r = await ask(down, request("ok"));
      ok(JSON.stringify(r.body) === JSON.stringify({ outcome: "unavailable", code: "N8N_UNREACHABLE" }) && down.places().length === 0, "a refused connection: unavailable (N8N_UNREACHABLE), the place let go at once", r);
    } finally { await down.stop(); }
    await d.reported();
    ok(apiSeen.length === reportsBefore, "no end is reported for a run n8n never started");
  }

  // ── [9] a workflow that fails ─────────────────────────────────────────────
  section("[9] n8n answers 500: the run failed, its end is reported, and its place is held one hold grace");
  {
    const r = request("fails");
    const got = await ask(d, r);
    const answeredAt = performance.now();
    ok(got.status === 200 && JSON.stringify(got.body) === JSON.stringify({ outcome: "failed", code: "WORKFLOW_FAILED" }), "failed (WORKFLOW_FAILED): n8n's own words are not passed on", got);
    const held = d.places();
    ok(held.length === 1 && held[0]!.run === r.run && held[0]!.state === "held" && held[0]!.plugin === "example" && held[0]!.workflow === "fails" && held[0]!.class === "live", "its place is held: a node n8n began may still run", held);
    const second = await ask(d, { ...r, handle: newHandle() });
    ok(second.status === DISPATCH_REFUSALS.RUN_IN_FLIGHT && second.status === 409 && second.body?.code === "RUN_IN_FLIGHT" && seenAt("fails").length === 1, "a second request for the run meanwhile is refused (RUN_IN_FLIGHT) and starts nothing: two executions are never in flight together", second);
    const other = await ask(d, request("ok"));
    ok(other.body?.outcome === "answered", "another run is started meanwhile");
    ok(await until(() => d.places().length === 0), "the place is let go");
    const heldMs = performance.now() - answeredAt;
    ok(heldMs >= NODE_MS - 30, `…one hold grace after the answer, not before (${Math.round(heldMs)} ms of ${NODE_MS})`);
    const third = await ask(d, { ...r, handle: newHandle() });
    ok(third.status === 200 && seenAt("fails").length === 2, "after it, the run can be asked for again");
    await until(() => d.places().length === 0);
    await d.reported();
    ok(reportsOf(r.run).length === 2, "each end n8n gave was reported");
  }

  // ── [10] answers that will not do ─────────────────────────────────────────
  section("[10] a 200 that is not JSON or is too large, and a status that is none of the four");
  {
    const text = request("text"), large = request("large"), moved = request("moved");
    const t = await ask(d, text);
    ok(JSON.stringify(t.body) === JSON.stringify({ outcome: "failed", code: "ANSWER_NOT_JSON" }), "a 200 whose body is not JSON: failed (ANSWER_NOT_JSON)", t);
    const l = await ask(d, large);
    ok(JSON.stringify(l.body) === JSON.stringify({ outcome: "failed", code: "ANSWER_TOO_LARGE" }) && l.text.length < 200, `a 200 past ${DISPATCH_ANSWER_MAX} bytes: failed (ANSWER_TOO_LARGE), and none of it is passed on`, l.text.slice(0, 120));
    ok(d.places().length === 0, "after a 200 the place is let go at once: the execution is over");
    const m = await ask(d, moved);
    ok(JSON.stringify(m.body) === JSON.stringify({ outcome: "outcome_unknown", code: "TRIGGER_STATUS" }), "a redirect: outcome_unknown (TRIGGER_STATUS)", m);
    ok(elsewhereHits === 0, "…and it is not followed: the trigger key goes to n8n and nowhere else");
    ok(d.places().some((p) => p.run === moved.run && p.state === "held"), "its place is held one grace: what ran is not known");
    await until(() => d.places().length === 0);
    await d.reported();
    ok(reportsOf(text.run).length === 1 && reportsOf(large.run).length === 1 && reportsOf(moved.run).length === 0, "an end n8n gave with a 200 is reported; a status that says no end is not");
  }

  // ── [11] the deadline ─────────────────────────────────────────────────────
  section("[11] a stand-in that never answers: lost after the hand-off, and its place held until the grace passes");
  {
    const reportsBefore = apiSeen.length;
    const DEADLINE = 250;
    const t0 = performance.now();
    const r = request("silent", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, r);
    const answered = performance.now() - t0;
    ok(got.status === 200 && JSON.stringify(got.body) === JSON.stringify({ outcome: "outcome_unknown", code: "DEADLINE_PASSED" }), "at the deadline the REST core is told: outcome_unknown (DEADLINE_PASSED)", got);
    ok(answered >= DEADLINE - 30 && answered < DEADLINE + 1500, `…at the deadline, not before (${Math.round(answered)} ms of ${DEADLINE})`);
    const seen = seenAt("silent").at(-1)!;
    ok(d.places().some((p) => p.run === r.run && p.state === "waiting") && !seen.aborted, "its place is still held and n8n's connection kept: n8n may yet answer");
    const second = await ask(d, { ...r, handle: newHandle(), deadlineMs: Date.now() + 5000 });
    ok(second.status === 409 && seenAt("silent").length === 1, "a second request for it meanwhile is refused (RUN_IN_FLIGHT)", second);
    ok(await until(() => !d.places().some((p) => p.run === r.run)), "the place is let go");
    const gone = performance.now() - t0;
    // The limit: the later of the deadline and the execution timeout, plus the hold grace.
    const limit = Math.max(DEADLINE, EXECUTION_S * 1000) + NODE_MS;
    ok(gone >= limit - 30, `…at the later of the deadline and the execution timeout, plus one hold grace, not before (${Math.round(gone)} ms of ${limit})`);
    ok(await until(() => seen.aborted), "n8n's connection is dropped then");
    await d.reported();
    ok(apiSeen.length === reportsBefore, "no end is reported: none was seen, and the REST core's sweep closes the run");
    ok(lines.some((l) => /example\/silent, run [0-9a-f]{12}…: no answer from n8n by its deadline/.test(l)) && lines.some((l) => /example\/silent.*the connection is dropped and its place let go/.test(l)), "both are said, the run named by the start of its digest");
  }

  section("[12] an answer after the deadline: the end is reported late, and the place follows the answer");
  {
    const DEADLINE = 150;
    const late = request("late-ok", { deadlineMs: Date.now() + DEADLINE });
    const got = await ask(d, late);
    ok(JSON.stringify(got.body) === JSON.stringify({ outcome: "outcome_unknown", code: "DEADLINE_PASSED" }) && reportsOf(late.run).length === 0 && d.places().some((p) => p.run === late.run), "at the deadline: outcome_unknown, nothing reported yet, the place held", got);
    ok(await until(() => reportsOf(late.run).length === 1), "when n8n answers 200, the end is reported: the one word the REST core gets of it");
    ok(await until(() => !d.places().some((p) => p.run === late.run), 100), "…and the place is let go at once");
    ok(!seenAt("late-ok").at(-1)!.aborted, "n8n's connection was kept to its answer, not dropped");

    const fail = request("late-fail", { deadlineMs: Date.now() + DEADLINE });
    await ask(d, fail);
    ok(await until(() => reportsOf(fail.run).length === 1), "when n8n answers 500 after the deadline, the end is reported too");
    const at = performance.now();
    ok(d.places().some((p) => p.run === fail.run && p.state === "held"), "…and the place is held one hold grace from that answer");
    ok(await until(() => !d.places().some((p) => p.run === fail.run)) && performance.now() - at >= NODE_MS - 40, `…and let go after it (${Math.round(performance.now() - at)} ms of ${NODE_MS})`);
  }

  // ── [13] a dropped connection ─────────────────────────────────────────────
  section("[13] a stand-in that drops the connection: lost after the hand-off");
  {
    const dropping = start({ n8n: `http://127.0.0.1:${dropperPort}` });
    try {
      const reportsBefore = apiSeen.length;
      const r = request("ok");
      const got = await ask(dropping, r);
      const at = performance.now();
      ok(got.status === 200 && JSON.stringify(got.body) === JSON.stringify({ outcome: "outcome_unknown", code: "CONNECTION_LOST" }), "outcome_unknown (CONNECTION_LOST): the request was sent, so the run may have run", got);
      ok(dropping.places().some((p) => p.run === r.run && p.state === "held"), "its place is held one hold grace, so nothing is started beside what may still run");
      ok(await until(() => dropping.places().length === 0) && performance.now() - at >= NODE_MS - 30, "…and let go after it");
      await dropping.reported();
      ok(apiSeen.length === reportsBefore, "no end is reported for a lost run");
    } finally { await dropping.stop(); }
  }

  // ── [14] the report ───────────────────────────────────────────────────────
  section("[14] a report the REST core does not take");
  {
    const r1 = request("ok");
    apiAnswers = [503, 503];
    await ask(d, r1);
    await d.reported();
    ok(reportsOf(r1.run).length === 3 && new Set(reportsOf(r1.run).map((x) => x.body)).size === 1, "a 503 (the run's calls in flight, or the store away) is tried again, the same words each time, until it is taken", reportsOf(r1.run).length);
    const r2 = request("ok");
    apiAnswers = [503, 503, 503];
    const linesBefore = lines.length;
    await ask(d, r2);
    await d.reported();
    ok(reportsOf(r2.run).length === 3 && lines.slice(linesBefore).some((l) => /the end of example\/ok, run [0-9a-f]{12}… was not recorded: the REST core answered 503 at \/v1\/run-end — its sweep closes the run at its deadline/.test(l)), "after its tries it is left, and said: the sweep closes the run", lines.slice(linesBefore));
    const r3 = request("ok");
    apiAnswers = [401];
    await ask(d, r3);
    await d.reported();
    ok(reportsOf(r3.run).length === 1 && lines.some((l) => /answered 401 at \/v1\/run-end \(OB1_COORDINATE_KEY is not a `coordinate` key it lists, or is revoked\)/.test(l)), "a refusal that is no \"try again\" (401) is not tried again, and says what to look at");
    const r4 = request("ok");
    apiAnswers = [404];
    await ask(d, r4);
    await d.reported();
    ok(reportsOf(r4.run).length === 1, "nor is a 404 (no such run)");
    const unheard = start({ api: `http://127.0.0.1:${closedPort}` });
    try {
      const r5 = request("ok");
      const got = await ask(unheard, r5);
      await unheard.reported();
      ok(got.body?.outcome === "answered" && lines.some((l) => /was not recorded: the REST core did not answer at \/v1\/run-end/.test(l)), "with the REST core away the answer still goes back, and the unrecorded end is said");
    } finally { await unheard.stop(); }
  }

  // ── [15] what is said ─────────────────────────────────────────────────────
  section("[15] the lines: one a kind in a while, and never a key or a handle");
  {
    const quiet: string[] = [];
    const q = start({ log: (l) => quiet.push(l), sayEveryMs: 300 });
    try {
      for (let i = 0; i < 3; i++) await ask(q, request("unpublished"));
      ok(quiet.filter((l) => /NOT_PUBLISHED/.test(l)).length === 1, "three runs that end the same way in a row are one line", quiet);
      await ask(q, request("forbidden"));
      ok(quiet.filter((l) => /TRIGGER_REFUSED/.test(l)).length === 1, "another kind of end is a line of its own");
      await Bun.sleep(320);
      await ask(q, request("unpublished"));
      ok(quiet.filter((l) => /NOT_PUBLISHED/.test(l)).length === 2 && /\(and 2 more like it since the last such line\)$/.test(quiet.at(-1) ?? ""), "after the while, the next says how many it stood for", quiet.at(-1));
      for (let i = 0; i < 3; i++) await ask(q, request(`no-such-${i}`));
      ok(quiet.filter((l) => /NO_WORKFLOW/.test(l)).length === 1, "names no file has are one kind, however many are asked for: the lines are bounded by the files");
    } finally { await q.stop(); }
    const all = [...lines, ...quiet].join("\n");
    ok(lines.length > 5 && ![DISPATCH_KEY, TRIGGER_KEY, COORDINATE_KEY].some((k) => all.includes(k)), `no line of this suite's (${lines.length + quiet.length}) holds a key`);
    ok(handles.length > 20 && !handles.some((h) => all.includes(h)), "…nor a handle");
    ok([...lines, ...quiet].every((l) => l.startsWith("dispatch: ")), "each is the dispatch's, by its first word");
  }

  // ── [16] the stop ─────────────────────────────────────────────────────────
  section("[16] the coordinator stopped while a run waits");
  {
    const s = start();
    const failed = request("fails");
    await ask(s, failed);
    const r = request("silent");
    const waiting = ask(s, r);
    ok(await until(() => s.places().length === 2 && seenAt("silent").at(-1)?.body === JSON.stringify({ handle: r.handle })) && s.places().some((p) => p.run === failed.run && p.state === "held"), "one run is in flight, and another's place is held past its end");
    const seen = seenAt("silent").at(-1)!;
    const stopping = s.stop();
    const got = await waiting;
    ok(got.status === 200 && JSON.stringify(got.body) === JSON.stringify({ outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" }), "its request is answered as the stop begins: outcome_unknown (COORDINATOR_STOPPED)", got);
    await stopping;
    ok(s.places().length === 0 && (await until(() => seen.aborted)), "both places are let go, and the waiting run's connection to n8n dropped");
    const after = await ask(s, request("ok")).then((x) => x.status, () => "refused");
    ok(after === "refused", "and the listener is gone", after);
  }

  // ── [17] the coordinator's own start ──────────────────────────────────────
  section("[17] the coordinator starts the listener where the dispatch key is set, and not where it is not");
  {
    const env = { [DISPATCH_KEY_ENV]: DISPATCH_KEY, [TRIGGER_KEY_ENV]: TRIGGER_KEY, [COORDINATE_KEY_ENV]: COORDINATE_KEY, OB1_PLUGINS: "example", OB1_LISTEN_HOST: "127.0.0.1" };
    const planted = { port: 0, n8n: `http://127.0.0.1:${n8n.port}`, api: `http://127.0.0.1:${api.port}`, pluginsDir: plugins };
    const said: string[] = [];
    const writer = { out: (l: string) => void said.push(l), err: (l: string) => void said.push(l) };
    const c = coordinate({ env, sql: null, children: [], writer, dispatch: planted });
    const line = said.find((l) => /^coordinator: starts the runs the REST core asks for, on :\d+\/v1\/dispatch \(OB1_DISPATCH_KEY\) — \d+ workflows of the enabled plugins: /.test(l));
    const port = Number(line?.match(/on :(\d+)\//)?.[1]);
    ok(line !== undefined && line.includes("example/ok") && !line.includes("unlisted/"), "it says where it listens and which workflows it starts", said);
    const r = request("ok");
    const got = await ask({ port } as Dispatcher, r);
    ok(got.body?.outcome === "answered" && seenAt("ok").at(-1)?.body === JSON.stringify({ handle: r.handle }), "a request to it starts the run", got);
    ok(!said.join("\n").includes(DISPATCH_KEY) && !said.join("\n").includes(TRIGGER_KEY) && !said.join("\n").includes(COORDINATE_KEY), "no line of its start holds a key");
    c.stop("SIGTERM");
    ok((await c.done) === 0, "a stop ends it, 0");
    ok((await ask({ port } as Dispatcher, request("ok")).then((x) => x.status, () => "refused")) === "refused", "…and its listener with it");

    const without: string[] = [];
    const c2 = coordinate({ env: { ...env, [DISPATCH_KEY_ENV]: "" }, sql: null, children: [], writer: { out: (l) => void without.push(l), err: (l) => void without.push(l) }, dispatch: planted });
    ok(!without.some((l) => /runs|dispatch|OB1_DISPATCH_KEY|OB1_TRIGGER_KEY|OB1_COORDINATE_KEY/.test(l)), "with no dispatch key it listens for none and says nothing of runs: the passes run as before", without);
    c2.stop("SIGTERM");
    await c2.done;

    const half: string[] = [];
    const c3 = coordinate({ env: { ...env, [COORDINATE_KEY_ENV]: "" }, sql: null, children: [], writer: { out: (l) => void half.push(l), err: (l) => void half.push(l) }, dispatch: planted });
    ok(half.some((l) => /OB1_DISPATCH_KEY is set, but OB1_COORDINATE_KEY is not: no run's end could be reported — not listening for runs/.test(l)) && !half.some((l) => /starts the runs/.test(l)), "with the dispatch key and not its coordinate key, it says so and does not listen", half);
    c3.stop("SIGTERM");
    await c3.done;

    // The port taken: said, and the coordinator runs on.
    const taken: string[] = [];
    const c4 = coordinate({ env, sql: null, children: [], writer: { out: (l) => void taken.push(l), err: (l) => void taken.push(l) }, dispatch: { ...planted, port: d.port } });
    ok(taken.some((l) => new RegExp(`^coordinator: could not listen on :${d.port} for runs \\(.+\\) — a workflow operation answers UNAVAILABLE$`).test(l)), "a port already taken is said, and the coordinator runs on", taken);
    c4.stop("SIGTERM");
    ok((await c4.done) === 0, "…to its own stop");
  }
} finally {
  await d.stop();
  n8n.stop(true);
  api.stop(true);
  elsewhere.stop(true);
  dropper.close();
  rmSync(root, { recursive: true, force: true });
}

report();
