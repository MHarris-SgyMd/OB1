/**
 * The coordinator's dispatch (SMD-5504 PR 1; docs/brain-coordinator.md, "An
 * interactive tool call", steps 3 to 6, and "The dispatch"): it takes the REST
 * core's request to start a run the REST core opened, starts the workflow's
 * Webhook trigger in n8n, waits for the last node's answer up to the run's
 * deadline, answers the REST core, and reports the run's end. It never reads
 * a workflow's answer: the value or the refusal in it is the REST core's.
 *
 * What it holds: the dispatch key, which it checks; the trigger key, which it
 * sends to n8n and nowhere else; its `coordinate` key, which it sends to the
 * REST core and nowhere else; and, of each run in flight, the sha256 of its id
 * and, until the trigger is called, the execution's handle. No run's id and
 * no input ever reach it (server-portable/dispatch.ts has the request).
 *
 * Which workflows it starts. At its start it reads the enabled plugins'
 * workflow files (readWorkflows): a request names a plugin and a file, and
 * only a trigger path one of those files serves is ever called, so the
 * dispatch key reaches no other webhook of n8n's. From each file it keeps the
 * workflow's own execution timeout and its longest HTTP Request node timeout,
 * the hold grace (chosen by the maintainer on 2026-12-30, as the record
 * proposed).
 *
 * A run's place. A run in flight holds a place from the request until n8n's
 * side of it is over, as far as that can be known: PR 2's caps count places.
 * - n8n answered 200, or the answer says nothing ran (403, 404, a name that
 *   does not resolve, a connection refused): the place goes at once.
 * - n8n answered otherwise (500: a node failed, or a timeout passed, and n8n
 *   answers at its execution timeout while a node it began runs on), or the
 *   connection was lost after the request was sent: the place is held one
 *   hold grace more.
 * - Nothing answered by the deadline: the REST core is told so then
 *   (`DEADLINE_PASSED`), the connection is kept, and the place is held until
 *   n8n answers, as above, or until the later of the deadline and the
 *   workflow's execution timeout, plus one hold grace, when the connection is
 *   dropped.
 * While a run holds a place, a second request for it is refused
 * (`RUN_IN_FLIGHT`): two executions of one run are never in flight together.
 *
 * The run's end is reported (`POST /v1/run-end`, the `coordinate` key) when
 * n8n answers that the execution ended: 200 or 500, before the deadline or
 * after it. A late one is the only word the REST core gets of that end.
 * n8n's answers name no failing node (measured 2026-12-18, on 2.40.6), so
 * none is reported. Nothing is reported for a run n8n never started, nor for
 * one whose connection was lost or dropped: no end was seen, and the REST
 * core closes those by what it knows (its own answer to the caller, or the
 * sweep).
 *
 * Not here yet: admission (the caps and the queue, PR 2) and retries (PR 3).
 * A request is started as it arrives, once.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { executionTimeoutMs, HANDLE_FIELD, isTriggerPathOf, nodeTimeoutsMs, TRIGGER_HEADER, triggerPath, WORKFLOW_FILE } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_PATH, DISPATCH_PORT, DISPATCH_REFUSALS, readDispatchRequest, stackKeyProblem,
  type DispatchAnswer, type DispatchRefusal, type DispatchRequest, type RunClass,
} from "../server-portable/dispatch.ts";
import { RUN_DEADLINE_MAX_S } from "../server-portable/plugin-workflows.ts";
import { RUN_END_PATH } from "../server-portable/run-shapes.ts";
import { PLUGIN_NAME_RE } from "./plugin-logins.mjs";

/** n8n in the stack, on `egress`: its own port, which the trigger answers on beneath `/webhook/`. */
export const N8N_ORIGIN = "http://n8n:5678";
/** The REST core's main listener in the stack, where the run's end is reported. */
export const API_ORIGIN = "http://api:8000";
/** The setting the trigger key is read from, as provisioning reads it (deploy/orchestration/provision.ts). */
export const TRIGGER_KEY_ENV = "OB1_TRIGGER_KEY";

/** A workflow file past this many bytes is not read: none comes near it. */
export const WORKFLOW_FILE_MAX = 1_048_576;
/**
 * The longest timeout a startable workflow sets, of its execution or of a node: a run's longest deadline. Rule 7 holds
 * both within a declared deadline; this holds them where a file declares none, so the hold's limit (the later of the
 * deadline and the execution timeout, plus one hold grace) is at most two days, which a timer can count.
 */
export const TIMEOUT_MAX_MS = RUN_DEADLINE_MAX_S * 1000;

/** A workflow the coordinator may start, as it read the file. */
export type Startable = {
  plugin: string;
  /** The file's name, without `.json`. */
  workflow: string;
  /** The trigger's path, beneath n8n's `/webhook/`. */
  path: string;
  /** The workflow's own execution timeout. */
  executionMs: number;
  /** The hold grace: its longest HTTP Request node timeout. */
  graceMs: number;
};

/** How a workflow is named in the map: its plugin, a `/`, its file's name without `.json`. A plugin's name holds no `/`. */
export const startableKey = (plugin: string, workflow: string): string => `${plugin}/${workflow}`;

/**
 * The workflows the coordinator may start: of each plugin `plugins` names, the
 * files of `<dir>/<plugin>/workflows/` named as workflow files are. A file is
 * left out, and said in `lines`, where the coordinator could not start it or
 * hold its place: it is no regular file (a link is not followed), is past
 * WORKFLOW_FILE_MAX, is not JSON, its trigger's path is not under its
 * plugin's name (rule 11), it sets no execution timeout, an HTTP Request
 * node of it sets no timeout of its own (rule 7), or either timeout is past
 * TIMEOUT_MAX_MS. Two files on one path are
 * both left out: n8n serves a path from one workflow, and which is not known
 * here. Provisioning refuses each of these too, so n8n holds none of them.
 * The rest of the rules are provisioning's and check 31's to hold; this reads
 * only what it acts on.
 */
export function readWorkflows(dir: string, plugins: readonly string[]): { startable: Map<string, Startable>; lines: string[] } {
  const lines: string[] = [];
  const read: Startable[] = [];
  const left = (file: string, why: string) => lines.push(`dispatch: ${file} is not started: ${why}`);
  for (const plugin of [...new Set(plugins)]) {
    if (!PLUGIN_NAME_RE.test(plugin)) { lines.push(`dispatch: OB1_PLUGINS names ${JSON.stringify(plugin.slice(0, 60))}, which is no plugin's name — none of its workflows is started`); continue; }
    const wdir = join(dir, plugin, "workflows");
    if (lstatSync(wdir, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    for (const name of readdirSync(wdir).sort()) {
      const file = `plugins/${plugin}/workflows/${name}`;
      if (!WORKFLOW_FILE.test(name)) { if (/\.json$/i.test(name)) left(file, "it is not named as a workflow file is"); continue; }
      const stat = lstatSync(join(wdir, name), { throwIfNoEntry: false });
      if (stat?.isFile() !== true) { left(file, "it is no regular file"); continue; }
      if (stat.size > WORKFLOW_FILE_MAX) { left(file, `it is over ${WORKFLOW_FILE_MAX} bytes`); continue; }
      let workflow: unknown;
      try { workflow = JSON.parse(readFileSync(join(wdir, name), "utf8")); } catch { left(file, "it is not JSON"); continue; }
      const path = triggerPath(workflow);
      if (!isTriggerPathOf(plugin, path)) { left(file, `its trigger's path is not under ${plugin}/`); continue; }
      const executionMs = executionTimeoutMs(workflow);
      if (executionMs === undefined) { left(file, "it sets no execution timeout"); continue; }
      if (executionMs > TIMEOUT_MAX_MS) { left(file, `its execution timeout is over ${RUN_DEADLINE_MAX_S} seconds, the longest a run's deadline may be`); continue; }
      const nodes = nodeTimeoutsMs(workflow);
      const untimed = nodes.find((n) => n.ms === undefined);
      if (nodes.length === 0 || untimed) { left(file, nodes.length === 0 ? "it has no HTTP Request node, so no fetch of its input" : `its node ${JSON.stringify(untimed!.name.slice(0, 60))} sets no timeout of its own`); continue; }
      const graceMs = Math.max(...nodes.map((n) => n.ms as number));
      if (graceMs > TIMEOUT_MAX_MS) { left(file, `a node's timeout of it is over ${RUN_DEADLINE_MAX_S} seconds, the longest a run's deadline may be`); continue; }
      read.push({ plugin, workflow: name.slice(0, -".json".length), path, executionMs, graceMs });
    }
  }
  const startable = new Map<string, Startable>();
  for (const s of read) {
    const same = read.filter((o) => o.path === s.path);
    if (same.length > 1) { left(`plugins/${s.plugin}/workflows/${s.workflow}.json`, `its trigger's path (${s.path}) is also ${same.filter((o) => o !== s).map((o) => `${o.plugin}/${o.workflow}`).join(", ")}'s`); continue; }
    startable.set(startableKey(s.plugin, s.workflow), s);
  }
  return { startable, lines };
}

export type DispatchSettings = { key: string; triggerKey: string; coordinateKey: string };

/**
 * The dispatch's three keys from the environment: null where OB1_DISPATCH_KEY
 * is unset (no dispatch, and nothing said: the core passes run as before); a
 * `problem` to say where it is set and the listener cannot do its work — the
 * key itself will not do, the trigger key or the `coordinate` key is unset or
 * will not do, or two of the three hold one value. Pure; no word of it holds
 * a key.
 */
export function dispatchSettings(env: Record<string, string | undefined>): DispatchSettings | { problem: string } | null {
  const key = env[DISPATCH_KEY_ENV]?.trim();
  if (!key) return null;
  const none = "not listening for runs, so a workflow operation answers UNAVAILABLE";
  const bad = stackKeyProblem(DISPATCH_KEY_ENV, key);
  if (bad) return { problem: `coordinator: ${bad} — ${none}. Mint one: openssl rand -hex 32` };
  const triggerKey = env[TRIGGER_KEY_ENV]?.trim(), coordinateKey = env[COORDINATE_KEY_ENV]?.trim();
  if (!triggerKey) return { problem: `coordinator: ${DISPATCH_KEY_ENV} is set, but ${TRIGGER_KEY_ENV} is not: no workflow's trigger could be started — ${none}` };
  const badTrigger = stackKeyProblem(TRIGGER_KEY_ENV, triggerKey);
  if (badTrigger) return { problem: `coordinator: ${badTrigger} — ${none}` };
  if (!coordinateKey) return { problem: `coordinator: ${DISPATCH_KEY_ENV} is set, but ${COORDINATE_KEY_ENV} is not: no run's end could be reported — ${none}` };
  // A brain key, whose length is the registry's to rule: here only that a header carries it whole.
  const badCoordinate = stackKeyProblem(COORDINATE_KEY_ENV, coordinateKey, 1);
  if (badCoordinate) return { problem: `coordinator: ${badCoordinate} — ${none}` };
  // Three keys, three values: n8n's store holds the trigger key in the clear, so a key that shares its value is read there too.
  const same = ([[DISPATCH_KEY_ENV, key, TRIGGER_KEY_ENV, triggerKey], [DISPATCH_KEY_ENV, key, COORDINATE_KEY_ENV, coordinateKey], [TRIGGER_KEY_ENV, triggerKey, COORDINATE_KEY_ENV, coordinateKey]] as const).find(([, a, , b]) => a === b);
  if (same) return { problem: `coordinator: ${same[0]} and ${same[2]} hold one value: each is a key of its own, and n8n's store holds the trigger key in the clear — ${none}` };
  return { key, triggerKey, coordinateKey };
}

/** How one call of a workflow's trigger ended, as far as the coordinator saw. */
export type TriggerEnd =
  /** n8n answered 200 with JSON. */
  | { kind: "answered"; answer: unknown }
  /** n8n answered 200 with a body that will not do. */
  | { kind: "bad_answer"; code: "ANSWER_NOT_JSON" | "ANSWER_TOO_LARGE" }
  /** n8n answered another status. */
  | { kind: "status"; status: number }
  /** The call threw: `sent` false where nothing can have reached n8n. */
  | { kind: "lost"; sent: boolean };

/**
 * A throw's codes that mean the request never left: the name did not resolve,
 * or the connection was refused (Bun 1.5.0 throws a TypeError with `code`
 * ECONNREFUSED, or ENOTFOUND; EAI_AGAIN is a resolver's "not now"). Every
 * other throw may follow a request n8n took: a reset is the one sign seen of
 * a run lost after the hand-off (measured 2026-12-18).
 */
const NOTHING_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"]);
const codeOf = (e: unknown): string | undefined => (typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : undefined);
/** Whether a throw of the trigger's call means nothing reached n8n: its code is one of the above. A throw with another code, or none, may follow a request n8n took. Pure. */
export const nothingSent = (e: unknown): boolean => NOTHING_SENT.has(codeOf(e) ?? "");

/** The answer the REST core is given for an end. Pure. */
export function answerOf(end: TriggerEnd): DispatchAnswer {
  switch (end.kind) {
    case "answered": return { outcome: "answered", answer: end.answer };
    case "bad_answer": return { outcome: "failed", code: end.code };
    case "lost": return end.sent ? { outcome: "outcome_unknown", code: "CONNECTION_LOST" } : { outcome: "unavailable", code: "N8N_UNREACHABLE" };
    case "status":
      if (end.status === 403) return { outcome: "unavailable", code: "TRIGGER_REFUSED" };
      if (end.status === 404) return { outcome: "unavailable", code: "NOT_PUBLISHED" };
      if (end.status === 500) return { outcome: "failed", code: "WORKFLOW_FAILED" };
      return { outcome: "outcome_unknown", code: "TRIGGER_STATUS" };
  }
}

/** Whether n8n said the execution ended: it answered 200 or 500. What the coordinator reports. Pure. */
export const endSeen = (end: TriggerEnd): boolean => end.kind === "answered" || end.kind === "bad_answer" || (end.kind === "status" && end.status === 500);

/** Whether the place is held one hold grace past an end: every end but a 200 and an answer that says nothing ran. Pure. */
export const heldPast = (end: TriggerEnd): boolean => (end.kind === "status" && end.status !== 403 && end.status !== 404) || (end.kind === "lost" && end.sent);

/** A run's place, as places() shows it: who holds it, and whether n8n's answer is still waited for or the place is held past it. */
export type Place = {
  /** The run, by the sha256 of its id. */
  run: string;
  plugin: string;
  workflow: string;
  class: RunClass;
  /** When the request was taken (Date.now()). */
  since: number;
  /** `waiting`: the trigger's answer is not in. `held`: it is, or the connection is gone, and the hold grace runs. */
  state: "waiting" | "held";
};

export type DispatcherOptions = DispatchSettings & {
  workflows: ReadonlyMap<string, Startable>;
  /** n8n's origin, in place of N8N_ORIGIN: a suite's stand-in. */
  n8n?: string;
  /** The REST core's origin, in place of API_ORIGIN. */
  api?: string;
  /** DISPATCH_PORT unless a suite asks for another (0, any free). */
  port?: number;
  hostname?: string;
  log?: (line: string) => void;
  /** Called when a place is taken or let go. */
  onChange?: () => void;
  /** The waits before each further try of a report the REST core did not take: REPORT_WAITS_MS unless a suite shortens them. */
  reportWaitsMs?: readonly number[];
  /** SAY_EVERY_MS unless a suite shortens it. */
  sayEveryMs?: number;
};

export type Dispatcher = {
  port: number;
  /** The places held now. */
  places(): Place[];
  /** Resolves once no report is on its way: a suite's, to read what the REST core was told. */
  reported(): Promise<void>;
  /** Stop listening, answer every waiting request `COORDINATOR_STOPPED`, drop n8n's connections and let every place go. */
  stop(): Promise<void>;
};

/** A report the REST core did not take (a 503, or no answer) is tried again after each of these, then left: the sweep closes the run. */
export const REPORT_WAITS_MS: readonly number[] = [250, 1000, 4000];
/** One try of a report waits this long for the REST core. */
export const REPORT_TIMEOUT_MS = 10_000;
/** A kind of line is said at most once in this long, the next saying how many more there were. */
export const SAY_EVERY_MS = 60_000;

const digest = (s: string) => createHash("sha256").update(s).digest();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refusal = (code: DispatchRefusal, problem?: string) => json(DISPATCH_REFUSALS[code], { code, ...(problem ? { problem } : {}) });

/** Start the listener. Throws where the port cannot be taken. */
export function startDispatch(opts: DispatcherOptions): Dispatcher {
  const n8n = opts.n8n ?? N8N_ORIGIN, api = opts.api ?? API_ORIGIN;
  const log = opts.log ?? (() => {});
  const want = digest(opts.key);
  const keyOk = (got: string | null) => got !== null && timingSafeEqual(digest(got), want);
  const waits = opts.reportWaitsMs ?? REPORT_WAITS_MS;
  const sayEveryMs = opts.sayEveryMs ?? SAY_EVERY_MS;

  type Held = Place & { abort: AbortController; timer: ReturnType<typeof setTimeout> | null };
  const places = new Map<string, Held>();
  const reports = new Set<Promise<void>>();
  let stopping = false;
  let stop!: () => void;
  const stopped = new Promise<"stopped">((settle) => { stop = () => settle("stopped"); });

  // One line a kind in SAY_EVERY_MS: a workflow failing thirty times a second says so once a minute, with the count.
  const said = new Map<string, { at: number; more: number }>();
  const say = (kind: string, line: string) => {
    const now = Date.now(), last = said.get(kind);
    if (last && now - last.at < sayEveryMs) { last.more++; return; }
    log(`dispatch: ${line}${last?.more ? ` (and ${last.more} more like it since the last such line)` : ""}`);
    said.set(kind, { at: now, more: 0 });
  };
  const named = (p: { plugin: string; workflow: string; run: string }) => `${p.plugin}/${p.workflow}, run ${p.run.slice(0, 12)}…`;

  const release = (p: Held) => {
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    if (places.get(p.run) === p) { places.delete(p.run); opts.onChange?.(); }
  };
  const holdFor = (p: Held, ms: number) => {
    p.state = "held";
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => release(p), ms);
    opts.onChange?.();
  };

  /** One call of the trigger, to its end: never throws. Sends the trigger key in its header and the handle alone in the body, and follows no redirect, which would carry the key elsewhere. */
  const trigger = async (s: Startable, handle: string, signal: AbortSignal): Promise<TriggerEnd> => {
    let res: Response;
    try {
      res = await fetch(`${n8n}/webhook/${s.path}`, {
        method: "POST",
        headers: { [TRIGGER_HEADER]: opts.triggerKey, "content-type": "application/json" },
        body: JSON.stringify({ [HANDLE_FIELD]: handle }),
        redirect: "manual",
        signal,
        // Bun's own five-minute bound on a fetch: the wait here is the run's deadline's.
        timeout: false,
      });
    } catch (e) {
      return { kind: "lost", sent: !nothingSent(e) };
    }
    if (res.status !== 200) { void res.body?.cancel().catch(() => {}); return { kind: "status", status: res.status }; }
    try {
      const length = Number(res.headers.get("content-length") ?? "0");
      if (length > DISPATCH_ANSWER_MAX) { void res.body?.cancel().catch(() => {}); return { kind: "bad_answer", code: "ANSWER_TOO_LARGE" }; }
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (res.body) for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > DISPATCH_ANSWER_MAX) { void res.body.cancel().catch(() => {}); return { kind: "bad_answer", code: "ANSWER_TOO_LARGE" }; }
        chunks.push(chunk);
      }
      try { return { kind: "answered", answer: JSON.parse(Buffer.concat(chunks).toString("utf8")) }; } catch { return { kind: "bad_answer", code: "ANSWER_NOT_JSON" }; }
    } catch {
      // The status was 200 and the body broke off: the execution's end is not known.
      return { kind: "lost", sent: true };
    }
  };

  /** Tell the REST core n8n's end of a run was seen: its digest alone, with the `coordinate` key. A 503 or no answer is tried again; any other refusal is said and left. */
  const report = (p: Place) => {
    const tell = async () => {
      for (let i = 0; ; i++) {
        let status: number | null = null;
        try {
          const res = await fetch(`${api}${RUN_END_PATH}`, {
            method: "POST",
            headers: { [KEY_HEADERS[0]]: opts.coordinateKey, "content-type": "application/json" },
            body: JSON.stringify({ run: p.run }),
            redirect: "manual",
            signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
          });
          status = res.status;
          void res.body?.cancel().catch(() => {});
        } catch { status = null; }
        if (status === 200) return;
        const again = (status === null || status === 503) && i < waits.length && !stopping;
        if (!again) {
          say(`report ${status}`, `the end of ${named(p)} was not recorded: the REST core ${status === null ? "did not answer" : `answered ${status}`} at ${RUN_END_PATH}${status === 401 ? ` (${COORDINATE_KEY_ENV} is not a \`coordinate\` key it lists, or is revoked)` : ""} — its sweep closes the run at its deadline`);
          return;
        }
        await Promise.race([Bun.sleep(waits[i]!), stopped]);
      }
    };
    const going: Promise<void> = tell().finally(() => reports.delete(going));
    reports.add(going);
  };

  /** What an end does to the run's place and the REST core's row: the report where an end was seen, the place let go now or one hold grace on. */
  const settle = (p: Held, s: Startable, end: TriggerEnd) => {
    if (endSeen(end)) report(p);
    if (heldPast(end)) holdFor(p, s.graceMs);
    else release(p);
  };

  /** One request, from its place to its answer. */
  const run = async (r: DispatchRequest): Promise<Response> => {
    const s = opts.workflows.get(startableKey(r.plugin, r.workflow));
    if (!s) { say("NO_WORKFLOW", `no enabled plugin's file is ${JSON.stringify(`${r.plugin}/${r.workflow}`.slice(0, 200))}, as read at this coordinator's start — the run answers unavailable (NO_WORKFLOW)`); return json(200, { outcome: "unavailable", code: "NO_WORKFLOW" } satisfies DispatchAnswer); }
    const now = Date.now();
    if (r.deadlineMs - now > RUN_DEADLINE_MAX_S * 1000) return refusal("REFUSED_INPUT", `deadlineMs is more than ${RUN_DEADLINE_MAX_S} seconds away`);
    if (places.has(r.run)) { say(`in flight ${s.plugin}/${s.workflow}`, `${named({ ...s, run: r.run })} was asked for while an execution of it holds its place — refused (RUN_IN_FLIGHT)`); return refusal("RUN_IN_FLIGHT"); }
    if (r.deadlineMs <= now) return json(200, { outcome: "unavailable", code: "PAST_DEADLINE" } satisfies DispatchAnswer);

    const p: Held = { run: r.run, plugin: s.plugin, workflow: s.workflow, class: r.class, since: now, state: "waiting", abort: new AbortController(), timer: null };
    places.set(p.run, p);
    opts.onChange?.();
    const call = trigger(s, r.handle, p.abort.signal);
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<"deadline">((settle) => { deadlineTimer = setTimeout(() => settle("deadline"), r.deadlineMs - Date.now()); });
    const first = await Promise.race([call, deadline, stopped]);
    if (deadlineTimer) clearTimeout(deadlineTimer);

    if (first === "stopped") {
      p.abort.abort();
      release(p);
      return json(200, { outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" } satisfies DispatchAnswer);
    }
    if (first !== "deadline") {
      const answer = answerOf(first);
      if (answer.outcome !== "answered") say(`${answer.code} ${s.plugin}/${s.workflow}`, `${named(p)}: ${answer.outcome} (${answer.code})${first.kind === "status" ? `, n8n's status ${first.status}` : ""}`);
      settle(p, s, first);
      return json(200, answer);
    }

    // The deadline, and no answer: said now, the connection kept until n8n ends it or the hold's limit.
    say(`DEADLINE_PASSED ${s.plugin}/${s.workflow}`, `${named(p)}: no answer from n8n by its deadline — the run answers outcome_unknown (DEADLINE_PASSED), and its place is held until n8n answers or the hold grace passes`);
    const limit = Math.max(r.deadlineMs, now + s.executionMs) + s.graceMs;
    void (async () => {
      let limitTimer: ReturnType<typeof setTimeout> | null = null;
      const late = await Promise.race([call, new Promise<"limit">((settle) => { limitTimer = setTimeout(() => settle("limit"), Math.max(0, limit - Date.now())); }), stopped]);
      if (limitTimer) clearTimeout(limitTimer);
      if (late === "stopped" || late === "limit") {
        p.abort.abort();
        release(p);
        if (late === "limit") say(`no end ${s.plugin}/${s.workflow}`, `${named(p)}: n8n had not answered ${Math.round((Date.now() - p.since) / 1000)} s after it was started, past its execution timeout and the hold grace — the connection is dropped and its place let go`);
        return;
      }
      settle(p, s, late);
    })();
    return json(200, { outcome: "outcome_unknown", code: "DEADLINE_PASSED" } satisfies DispatchAnswer);
  };

  const server = Bun.serve({
    port: opts.port ?? DISPATCH_PORT,
    ...(opts.hostname ? { hostname: opts.hostname } : {}),
    maxRequestBodySize: DISPATCH_BODY_MAX,
    async fetch(req, srv) {
      if (new URL(req.url).pathname !== DISPATCH_PATH || req.method !== "POST") return refusal("NO_ROUTE");
      // The key before the body: a request without it is read no further.
      if (!keyOk(req.headers.get(DISPATCH_HEADER))) return refusal("UNAUTHORIZED");
      if (stopping) return refusal("STOPPING");
      let body: unknown;
      try { body = JSON.parse(await req.text()); } catch { return refusal("REFUSED_INPUT", "the body is not JSON"); }
      const read = readDispatchRequest(body);
      if ("problem" in read) return refusal("REFUSED_INPUT", read.problem);
      // The wait is the run's deadline's, not the listener's idle bound.
      srv.timeout(req, 0);
      return run(read.request);
    },
    error() { return json(500, { code: "FAULT" }); },
  });

  return {
    port: server.port as number,
    places: () => [...places.values()].map(({ run, plugin, workflow, class: c, since, state }) => ({ run, plugin, workflow, class: c, since, state })),
    reported: async () => { while (reports.size) await Promise.all([...reports]); },
    async stop() {
      if (stopping) return;
      stopping = true;
      stop();
      // A place held past its end goes now. One still waited for goes as its request hears the stop, which drops
      // n8n's connection and answers COORDINATOR_STOPPED; a moment for those, and for a report on its way.
      for (const p of [...places.values()]) if (p.state === "held") release(p);
      await Promise.race([Promise.all([server.stop(), ...reports]), Bun.sleep(1000)]);
      await server.stop(true);
    },
  };
}
