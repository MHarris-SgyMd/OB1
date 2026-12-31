/**
 * The coordinator's dispatch (SMD-5504 PR 1; docs/brain-coordinator.md, "An
 * interactive tool call", steps 3 to 6, and "The dispatch"): it takes the REST
 * core's request to start a run the REST core opened, starts the workflow's
 * Webhook trigger in n8n, waits for the last node's answer up to the run's
 * deadline and answers the REST core. It never reads a workflow's answer: the
 * value or the refusal in it is the REST core's, and n8n's text is passed on
 * as it came.
 *
 * What it holds: the dispatch key, which it checks; the trigger key, which it
 * sends to n8n and nowhere else; its `coordinate` key, which it sends to the
 * REST core and nowhere else; and, of each run that holds a place, the sha256
 * of its id and, while the trigger's call lasts, the execution's handle. No
 * run's id and no input ever reach it (server-portable/dispatch.ts has the
 * request).
 *
 * Which workflows it starts. At its start it reads the enabled plugins'
 * declarations and workflow files (readWorkflows). A request names a plugin
 * and a workflow, and only one that is declared, and whose file keeps every
 * workflow rule under its declaration, is ever started: the verdict check 31
 * and provisioning give, by their own function (chosen by the maintainer on
 * 2026-12-31). So the dispatch key reaches no other webhook of n8n's, and a
 * file provisioning would refuse is not started while n8n still serves an
 * older version of it. From each file it keeps the workflow's own execution
 * timeout and its longest HTTP Request node timeout, the hold grace (chosen
 * on 2026-12-30, as the record proposed).
 *
 * A run's place. A run in flight holds a place from the request until n8n's
 * side is over, as far as that can be known: PR 2's caps count places.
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
 * The run's end is reported (`POST /v1/run-end`, the `coordinate` key) only
 * where the answer did not carry it: n8n answered 200 or 500 after the REST
 * core had been told `DEADLINE_PASSED` (chosen by the maintainer on
 * 2026-12-31; before, every end was reported, and a report could reach the
 * REST core ahead of the answer). Inside the deadline the answer is the
 * word, and the REST core's own close records the end. n8n's answers name no
 * failing node (measured 2026-12-18, on 2.40.6), so none is reported.
 *
 * Not here yet: admission (the caps and the queue, PR 2) and retries (PR 3).
 * A request is started as it arrives, once.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { executionTimeoutMs, HANDLE_FIELD, nodeTimeoutsMs, pluginFileProblems, problemText, TRIGGER_HEADER, WORKFLOW_FILE } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_PATH, DISPATCH_PORT, DISPATCH_REFUSALS, readDispatchRequest, stackKeyProblem,
  type DispatchAnswer, type DispatchRefusal, type DispatchRequest, type RunClass,
} from "../server-portable/dispatch.ts";
import { DECLARATIONS_FILE, declaredWorkflows, DEFAULT_DEADLINE_S, NOT_A_FILE, triggerPathOf, unmatchedWorkflows, type DeclaredWorkflows } from "../server-portable/plugin-workflows.ts";
import { RUN_END_PATH } from "../server-portable/run-shapes.ts";
import { PLUGIN_NAME_RE } from "./plugin-logins.mjs";

/** n8n in the stack, on `egress`: its own port, which the trigger answers on beneath `/webhook/`. */
export const N8N_ORIGIN = "http://n8n:5678";
/** The REST core's main listener in the stack, where a run's late end is reported. */
export const API_ORIGIN = "http://api:8000";
/** The setting the trigger key is read from, as provisioning reads it (deploy/orchestration/provision.ts). */
export const TRIGGER_KEY_ENV = "OB1_TRIGGER_KEY";

/** A workflow file, or a declarations file, past this many bytes is not read: none comes near it. */
export const WORKFLOW_FILE_MAX = 1_048_576;
/** A request's deadline may be this much past the workflow's declared one before it is refused: the two are read off one host's clock, a moment apart. */
export const DEADLINE_SLACK_MS = 1000;

/** A workflow the coordinator may start, as it read the declaration and the file. */
export type Startable = {
  plugin: string;
  /** The workflow's name: its declaration's, and its file's without `.json`. */
  workflow: string;
  /** The trigger's path, beneath n8n's `/webhook/`: `<plugin>/<name>`, which rule 11 holds the file to. */
  path: string;
  /** The declared deadline, in seconds: a request's is within it. */
  deadlineS: number;
  /** Whether the declaration is idempotent: the retry rule's to read (PR 3). */
  idempotent: boolean;
  /** The workflow's own execution timeout. */
  executionMs: number;
  /** The hold grace: its longest HTTP Request node timeout. */
  graceMs: number;
};

/** How a workflow is named in the map: its plugin, a `/`, its name. A plugin's name holds no `/`. */
export const startableKey = (plugin: string, workflow: string): string => `${plugin}/${workflow}`;

const codeOf = (e: unknown): string | undefined => (typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : undefined);

/**
 * The workflows the coordinator may start: of each plugin `plugins` names,
 * those `<dir>/<plugin>/workflows.json` declares soundly and whose file in
 * `<dir>/<plugin>/workflows/` keeps every workflow rule under its
 * declaration (pluginFileProblems, as check 31 and provisioning call it, with
 * no outside credential: no manifest can declare one yet, and the day one
 * can, this read must be handed the same). Everything else is left out and
 * said in `lines`, in the rules' own words: a file no declaration names, a
 * declaration with no file, a declaration that is unsound or unreadable, a
 * file that is no regular file (a link is never followed, nor is a plugin's
 * directory or its `workflows` that is one), is past WORKFLOW_FILE_MAX or
 * cannot be read, and a file that breaks a rule. A plugin whose directory
 * cannot be read costs that plugin's workflows alone. Never throws.
 */
export function readWorkflows(dir: string, plugins: readonly string[]): { startable: Map<string, Startable>; lines: string[] } {
  const lines: string[] = [];
  const startable = new Map<string, Startable>();
  const kind = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  for (const plugin of [...new Set(plugins)]) {
    if (!PLUGIN_NAME_RE.test(plugin)) { lines.push(`dispatch: OB1_PLUGINS names ${JSON.stringify(plugin.slice(0, 60))}, which is no plugin's name — none of its workflows is started`); continue; }
    const at = `plugins/${plugin}`;
    const left = (file: string, why: string) => lines.push(`dispatch: ${at}/workflows/${file} is not started: ${why}`);
    try {
      const pdir = join(dir, plugin);
      const pstat = kind(pdir);
      if (pstat?.isDirectory() !== true) { lines.push(`dispatch: ${at} is ${pstat ? "no directory (a link is not followed)" : "no plugin of this image"} — none of its workflows is started`); continue; }

      const dfile = join(pdir, DECLARATIONS_FILE);
      const dstat = kind(dfile);
      const declared: DeclaredWorkflows = dstat === undefined ? declaredWorkflows(null)
        : !dstat.isFile() ? NOT_A_FILE
        : dstat.size > WORKFLOW_FILE_MAX ? { workflows: {}, names: null, problems: [`is over ${WORKFLOW_FILE_MAX} bytes`] }
        : declaredWorkflows(readFileSync(dfile, "utf8"));
      for (const problem of declared.problems) lines.push(`dispatch: ${at}/${DECLARATIONS_FILE} ${problem}${declared.names === null ? " — none of the plugin's workflows is started" : ""}`);

      const wdir = join(pdir, "workflows");
      const wstat = kind(wdir);
      if (wstat !== undefined && !wstat.isDirectory()) lines.push(`dispatch: ${at}/workflows is no directory (a link is not followed) — none of the plugin's workflows is started`);
      const entries = wstat?.isDirectory() ? readdirSync(wdir).sort() : [];
      const files = entries.filter((n) => WORKFLOW_FILE.test(n));
      for (const n of entries) if (!WORKFLOW_FILE.test(n) && /\.json$/i.test(n)) left(n, "it is not named as a workflow file is");
      for (const u of unmatchedWorkflows(plugin, declared, files)) {
        if (u.file === null) lines.push(`dispatch: ${at}/${DECLARATIONS_FILE} ${u.what}`);
        else left(u.file, `it ${u.what}`);
      }

      for (const file of files) {
        const name = file.slice(0, -".json".length);
        // Not declared (said above) or declared unsoundly (said with the declarations' problems).
        if (!Object.hasOwn(declared.workflows, name)) continue;
        const d = declared.workflows[name]!;
        const stat = kind(join(wdir, file));
        if (stat?.isFile() !== true) { left(file, "it is no regular file"); continue; }
        if (stat.size > WORKFLOW_FILE_MAX) { left(file, `it is over ${WORKFLOW_FILE_MAX} bytes`); continue; }
        let text: string;
        try { text = readFileSync(join(wdir, file), "utf8"); } catch (e) { left(file, `it could not be read (${codeOf(e) ?? "an error with no code"})`); continue; }
        const problems = pluginFileProblems(text, plugin, name, d, DEFAULT_DEADLINE_S);
        if (problems.length) { left(file, `it breaks the workflow rules${problems.length === 1 ? "" : ` in ${problems.length} places, the first`}: ${problemText(problems[0]!)}`); continue; }
        // Rule 7 holds each of these set; they are read again here as what this module acts on.
        const workflow: unknown = JSON.parse(text);
        const executionMs = executionTimeoutMs(workflow);
        const nodes = nodeTimeoutsMs(workflow).map((n) => n.ms);
        if (executionMs === undefined || nodes.length === 0 || nodes.some((ms) => ms === undefined)) { left(file, "its timeouts could not be read"); continue; }
        startable.set(startableKey(plugin, name), {
          plugin, workflow: name, path: triggerPathOf(plugin, name), deadlineS: d.deadlineSeconds ?? DEFAULT_DEADLINE_S, idempotent: d.idempotent === true,
          executionMs, graceMs: Math.max(...(nodes as number[])),
        });
      }
    } catch (e) {
      lines.push(`dispatch: ${at} could not be read (${codeOf(e) ?? "an error with no code"}) — its workflows not read before that are not started`);
    }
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
  if (!coordinateKey) return { problem: `coordinator: ${DISPATCH_KEY_ENV} is set, but ${COORDINATE_KEY_ENV} is not: no run's late end could be reported — ${none}` };
  // A brain key, whose length is the registry's to rule: here only that a header carries it whole.
  const badCoordinate = stackKeyProblem(COORDINATE_KEY_ENV, coordinateKey, 1);
  if (badCoordinate) return { problem: `coordinator: ${badCoordinate} — ${none}` };
  // Three keys, three values: n8n's store holds the trigger key in the clear, so a key that shares its value is read there too.
  const same = ([[DISPATCH_KEY_ENV, key, TRIGGER_KEY_ENV, triggerKey], [DISPATCH_KEY_ENV, key, COORDINATE_KEY_ENV, coordinateKey], [TRIGGER_KEY_ENV, triggerKey, COORDINATE_KEY_ENV, coordinateKey]] as const).find(([, a, , b]) => a === b);
  if (same) return { problem: `coordinator: ${same[0]} and ${same[2]} hold one value: each is a key of its own, and n8n's store holds the trigger key in the clear — ${none}` };
  return { key, triggerKey, coordinateKey };
}

/**
 * The NO_PROXY value that keeps calls to `origins` off a proxy the process's
 * environment names: `current`'s entries, then each origin's host that is not
 * among them. Bun's fetch sends a plain-http call through HTTP_PROXY or
 * ALL_PROXY, headers and body with it (measured on 1.5.0, review pass 1), and
 * an engine's own settings can put one in a container's environment; the
 * trigger key and the `coordinate` key go to n8n and the REST core alone.
 * Pure: the coordinator sets it, in both spellings, before its first call.
 */
export function offProxy(origins: readonly string[], current: string | undefined): string {
  const have = (current ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const hosts = origins.map((o) => new URL(o).hostname).filter((h, i, all) => all.indexOf(h) === i && !have.includes(h));
  return [...have, ...hosts].join(",");
}

/** How one call of a workflow's trigger ended, as far as the coordinator saw. */
export type TriggerEnd =
  /** n8n answered 200 with JSON: `raw` is its text, which parses. */
  | { kind: "answered"; raw: string }
  /** n8n answered 200 with a body that will not do. */
  | { kind: "bad_answer"; code: "ANSWER_NOT_JSON" | "ANSWER_TOO_LARGE" }
  /** n8n answered another status. */
  | { kind: "status"; status: number }
  /** The call threw, or a 200's body broke off: `sent` false where nothing can have reached n8n. */
  | { kind: "lost"; sent: boolean };

/**
 * A throw's codes that mean the request never left: the name did not resolve,
 * or the connection was refused (Bun 1.5.0 throws a TypeError with `code`
 * ECONNREFUSED, or ENOTFOUND; EAI_AGAIN is a resolver's "not now"). Every
 * other throw may follow a request n8n took: a reset is the one sign seen of
 * a run lost after the hand-off (measured 2026-12-18).
 */
const NOTHING_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"]);
/** Whether a throw of the trigger's call means nothing reached n8n: its code is one of the above. A throw with another code, or none, may follow a request n8n took. Pure. */
export const nothingSent = (e: unknown): boolean => NOTHING_SENT.has(codeOf(e) ?? "");

/** The answer the REST core is given for an end, as a value. Pure. */
export function answerOf(end: TriggerEnd): DispatchAnswer {
  switch (end.kind) {
    case "answered": return { outcome: "answered", answer: JSON.parse(end.raw) };
    case "bad_answer": return { outcome: "failed", code: end.code };
    case "lost": return end.sent ? { outcome: "outcome_unknown", code: "CONNECTION_LOST" } : { outcome: "unavailable", code: "N8N_UNREACHABLE" };
    case "status":
      if (end.status === 403) return { outcome: "unavailable", code: "TRIGGER_REFUSED" };
      if (end.status === 404) return { outcome: "unavailable", code: "NOT_PUBLISHED" };
      if (end.status === 500) return { outcome: "failed", code: "WORKFLOW_FAILED" };
      return { outcome: "outcome_unknown", code: "TRIGGER_STATUS" };
  }
}

/** The answer as the text sent: n8n's own text inside it, as it came, so a figure or a key this process would read otherwise reaches the REST core unchanged. Pure. */
export const answerText = (end: TriggerEnd): string => (end.kind === "answered" ? `{"outcome":"answered","answer":${end.raw}}` : JSON.stringify(answerOf(end)));

/** Whether n8n said the execution ended: it answered 200 or 500. What a late report tells. Pure. */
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
  /** Take no new request from now on (`STOPPING`), and let those waiting go on: the coordinator's, as its own stop is asked for. */
  quiesce(): void;
  /** Stop listening, answer every waiting request `COORDINATOR_STOPPED`, drop n8n's connections and let every place go. A second call waits on the first. */
  stop(): Promise<void>;
};

/** A report the REST core did not take (a 503, or no answer) is tried again after each of these, then left: the sweep has closed the run by then, or will. */
export const REPORT_WAITS_MS: readonly number[] = [250, 1000, 4000];
/** One try of a report waits this long for the REST core. */
export const REPORT_TIMEOUT_MS = 10_000;
/** A kind of line is said at most once in this long, the next saying how many more there were. */
export const SAY_EVERY_MS = 60_000;

const digest = (s: string) => createHash("sha256").update(s).digest();
const HEADERS = { "content-type": "application/json", "cache-control": "no-store" } as const;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const refusal = (code: DispatchRefusal, problem?: string) => json(DISPATCH_REFUSALS[code], { code, ...(problem ? { problem } : {}) });
const answered = (answer: DispatchAnswer) => json(200, answer);

/** Start the listener. Throws where the port cannot be taken. */
export function startDispatch(opts: DispatcherOptions): Dispatcher {
  const n8n = opts.n8n ?? N8N_ORIGIN, api = opts.api ?? API_ORIGIN;
  // A log or a listener that throws costs its own line, never a run's place.
  const log = (line: string) => { try { opts.log?.(line); } catch { /* the line is lost */ } };
  const changed = () => { try { opts.onChange?.(); } catch { /* the listener's own */ } };
  const want = digest(opts.key);
  const keyOk = (got: string | null) => got !== null && timingSafeEqual(digest(got), want);
  const waits = opts.reportWaitsMs ?? REPORT_WAITS_MS;
  const sayEveryMs = opts.sayEveryMs ?? SAY_EVERY_MS;

  type Held = Place & { abort: AbortController; timer: ReturnType<typeof setTimeout> | null };
  const places = new Map<string, Held>();
  const reports = new Set<Promise<void>>();
  /** No new request is taken (quiesce, or the stop). */
  let closing = false;
  /** The stop has begun: its promise, which a second call waits on. */
  let stopping: Promise<void> | null = null;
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
    if (places.get(p.run) === p) { places.delete(p.run); changed(); }
  };
  const holdFor = (p: Held, ms: number) => {
    p.state = "held";
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => release(p), ms);
    changed();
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
      // Counted as it comes: a body with no length, or more than it said, is cut at the bound too.
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (res.body) for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > DISPATCH_ANSWER_MAX) { void res.body.cancel().catch(() => {}); return { kind: "bad_answer", code: "ANSWER_TOO_LARGE" }; }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      try { JSON.parse(raw); } catch { return { kind: "bad_answer", code: "ANSWER_NOT_JSON" }; }
      return { kind: "answered", raw };
    } catch {
      // The status was 200 and the body broke off: the execution's end is not known.
      return { kind: "lost", sent: true };
    }
  };

  /** Tell the REST core that n8n ended a run after its deadline's answer: the digest alone, with the `coordinate` key. A 503 or no answer is tried again; any other answer is said and left, and no redirect is followed. */
  const report = (p: Place) => {
    const tell = async () => {
      for (let i = 0; ; i++) {
        // A stop between tries ends them: the REST core's sweep closes the run all the same.
        if (i > 0 && stopping !== null) { say("report stopped", `the late end of ${named(p)} was not recorded: the coordinator stopped before its next try at ${RUN_END_PATH}`); return; }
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
        const again = (status === null || status === 503) && i < waits.length && stopping === null;
        if (!again) {
          say(`report ${status}`, `the late end of ${named(p)} was not recorded: the REST core ${status === null ? "did not answer" : `answered ${status}`} at ${RUN_END_PATH}${status === 401 ? ` (${COORDINATE_KEY_ENV} is not a \`coordinate\` key it lists, or is revoked)` : ""} — the run is closed by its sweep all the same`);
          return;
        }
        await Promise.race([Bun.sleep(waits[i]!), stopped]);
      }
    };
    const going: Promise<void> = tell().finally(() => reports.delete(going));
    reports.add(going);
  };

  /** What an end does to the run's place: let go now, or one hold grace on. `late`, the REST core was answered before it, so an end n8n gave is reported. */
  const settle = (p: Held, s: Startable, end: TriggerEnd, late: boolean) => {
    if (late && endSeen(end)) report(p);
    if (heldPast(end)) holdFor(p, s.graceMs);
    else release(p);
  };

  /** One request, from its place to its answer. */
  const run = async (r: DispatchRequest): Promise<Response> => {
    const s = opts.workflows.get(startableKey(r.plugin, r.workflow));
    if (!s) { say("NO_WORKFLOW", `no workflow an enabled plugin declares, with a file that keeps the rules, is ${JSON.stringify(`${r.plugin}/${r.workflow}`.slice(0, 200))}, as read at this coordinator's start — the run answers unavailable (NO_WORKFLOW)`); return answered({ outcome: "unavailable", code: "NO_WORKFLOW" }); }
    const now = Date.now();
    if (r.deadlineMs - now > s.deadlineS * 1000 + DEADLINE_SLACK_MS) return refusal("REFUSED_INPUT", `deadlineMs is past the workflow's declared deadline of ${s.deadlineS} seconds`);
    if (places.has(r.run)) { say(`in flight ${s.plugin}/${s.workflow}`, `${named({ ...s, run: r.run })} was asked for while an execution of it holds its place — refused (RUN_IN_FLIGHT)`); return refusal("RUN_IN_FLIGHT"); }
    if (r.deadlineMs <= now) return answered({ outcome: "unavailable", code: "PAST_DEADLINE" });

    const p: Held = { run: r.run, plugin: s.plugin, workflow: s.workflow, class: r.class, since: now, state: "waiting", abort: new AbortController(), timer: null };
    places.set(p.run, p);
    changed();
    const call = trigger(s, r.handle, p.abort.signal);
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<"deadline">((settle) => { deadlineTimer = setTimeout(() => settle("deadline"), Math.max(0, r.deadlineMs - Date.now())); });
    const first = await Promise.race([call, deadline, stopped]);
    if (deadlineTimer) clearTimeout(deadlineTimer);

    if (first === "stopped") {
      p.abort.abort();
      release(p);
      return answered({ outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" });
    }
    if (first !== "deadline") {
      const answer = answerOf(first);
      if (answer.outcome !== "answered") say(`${answer.code} ${s.plugin}/${s.workflow}`, `${named(p)}: ${answer.outcome} (${answer.code})${first.kind === "status" ? `, n8n's status ${first.status}` : ""}`);
      settle(p, s, first, false);
      return new Response(answerText(first), { status: 200, headers: HEADERS });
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
      settle(p, s, late, true);
    })();
    return answered({ outcome: "outcome_unknown", code: "DEADLINE_PASSED" });
  };

  const server = Bun.serve({
    port: opts.port ?? DISPATCH_PORT,
    ...(opts.hostname ? { hostname: opts.hostname } : {}),
    // Bun's own bound on a body, which it answers 413 for before this handler runs: no key is asked for, and nothing is read.
    maxRequestBodySize: DISPATCH_BODY_MAX,
    async fetch(req, srv) {
      // The key before anything else of the request is read: its URL, its method, its body.
      if (!keyOk(req.headers.get(DISPATCH_HEADER))) return refusal("UNAUTHORIZED");
      let path: string | null = null;
      try { path = new URL(req.url).pathname; } catch { path = null; }
      if (path !== DISPATCH_PATH || req.method !== "POST") return refusal("NO_ROUTE");
      if (closing) return refusal("STOPPING");
      let body: unknown;
      try { body = JSON.parse(await req.text()); } catch { return refusal("REFUSED_INPUT", "the body is not JSON"); }
      // Again: the stop may have come while the body did.
      if (closing) return refusal("STOPPING");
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
    quiesce() { closing = true; },
    stop() {
      if (stopping) return stopping;
      closing = true;
      stopping = (async () => {
        stop();
        // A place held past its end goes now. One still waited for goes as its request hears the stop, which drops
        // n8n's connection and answers COORDINATOR_STOPPED; a moment for those, and for a report on its way.
        for (const p of [...places.values()]) if (p.state === "held") release(p);
        await Promise.race([Promise.all([server.stop(), ...reports]), Bun.sleep(1000)]);
        await server.stop(true);
      })();
      return stopping;
    },
  };
}
