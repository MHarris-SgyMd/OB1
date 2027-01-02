/**
 * The coordinator's dispatch (SMD-5504 PR 1; docs/brain-coordinator.md, "An
 * interactive tool call", steps 3 to 6, and "The dispatch"): it takes the REST
 * core's request to start a run the REST core opened, starts the workflow's
 * Webhook trigger in n8n, waits for the last node's answer up to the run's
 * deadline and answers the REST core. Of a workflow's answer it asks only
 * that it is JSON, and DISPATCH_ANSWER_MAX bytes at most: the value or the
 * refusal in it is the REST core's to read, and n8n's text is passed on as
 * it came.
 *
 * What it holds: the dispatch key, which it checks; the trigger key, which it
 * sends to n8n and nowhere else; its `coordinate` key, which it sends to the
 * REST core and nowhere else; and, of each run that holds a place or whose
 * late end is being reported, the sha256 of its id and, while the trigger's
 * call lasts, the execution's handle. No run's id and no input ever reach it
 * (server-portable/dispatch.ts has the request).
 *
 * Which workflows it starts. At its start it reads the enabled plugins'
 * declarations and workflow files (readWorkflows). A request names a plugin
 * and a workflow, and only one that is declared, and whose file keeps every
 * workflow rule under its declaration, is ever started: the verdict check 31
 * and provisioning give of that file, by their own functions (chosen by the
 * maintainer on 2026-12-31). So the dispatch key reaches no other webhook of
 * n8n's, and a file provisioning would refuse is not started while n8n still
 * serves an older version of it. The verdict is a file's: provisioning
 * refuses its whole run where one file of an enabled plugin is refused, and
 * the coordinator still starts the sound ones, at what n8n held before. From each file it keeps the workflow's own execution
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
 * (`RUN_IN_FLIGHT`): two executions of one run are never in flight together
 * at the coordinator.
 *
 * The run's end is reported (`POST /v1/run-end`, the `coordinate` key) only
 * where the answer did not carry it: n8n answered 200 or 500 after the REST
 * core had been told `DEADLINE_PASSED` (chosen by the maintainer on
 * 2026-12-31; before, every end was reported, and a report could reach the
 * REST core ahead of the answer), or the REST core's request was gone when
 * the answer was ready. Inside the deadline the answer is the word, and the
 * REST core's own close records the end. n8n's answers name no
 * failing node (measured 2026-12-18, on 2.40.6), so none is reported.
 * At the coordinator's start it asks the REST core once, by a report of a
 * digest no run has, whether it takes the `coordinate` key (probeKey).
 *
 * The stop. From the moment the coordinator's stop is asked for (quiesce), a
 * new request is refused (`STOPPING`) and the runs in flight go on. At the
 * stop itself each request still waiting is answered `COORDINATOR_STOPPED`,
 * n8n's connections are dropped, every place is let go, and a report or the
 * ask on its way is cut: the reports cut are said together, in one line.
 *
 * Not here yet: admission (the caps and the queue, PR 2) and retries (PR 3).
 * A request is started as it arrives, once.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { executionTimeoutMs, HANDLE_FIELD, nodeTimeoutsMs, pluginFileProblems, problemText, TRIGGER_HEADER, WORKFLOW_FILE, workflowSetProblems } from "../deploy/orchestration/workflow-rules.ts";
import { KEY_HEADERS } from "../server-portable/auth.ts";
import {
  COORDINATE_KEY_ENV, DISPATCH_ANSWER_MAX, DISPATCH_BODY_MAX, DISPATCH_HEADER, DISPATCH_KEY_ENV, DISPATCH_PATH, DISPATCH_PORT, DISPATCH_REFUSALS, readDispatchRequest, stackKeyProblem,
  type DispatchAnswer, type DispatchRefusal, type DispatchRequest, type RunClass,
} from "../server-portable/dispatch.ts";
import { DECLARATIONS_FILE, declaredWorkflows, DEFAULT_DEADLINE_S, NOT_A_FILE, RUN_DEADLINE_MAX_S, triggerPathOf, unmatchedWorkflows, type DeclaredWorkflows } from "../server-portable/plugin-workflows.ts";
import { RUN_END_PATH, RUN_FAILURE_CODE_RE } from "../server-portable/run-shapes.ts";
import { PLUGIN_NAME_RE } from "./plugin-logins.mjs";

/** n8n in the stack, on `egress`: its own port, which the trigger answers on beneath `/webhook/`. */
export const N8N_ORIGIN = "http://n8n:5678";
/** The REST core's main listener in the stack, where a run's late end is reported. */
export const API_ORIGIN = "http://api:8000";
/** The setting the trigger key is read from, as provisioning reads it (deploy/orchestration/provision.ts). */
export const TRIGGER_KEY_ENV = "OB1_TRIGGER_KEY";

/** A request's deadline may be this much past its bound before it is refused (a root run's bound is its workflow's declared deadline, any run's RUN_DEADLINE_MAX_S): the deadline and the moment it is checked at are read off one host's clock, a moment apart. */
export const DEADLINE_SLACK_MS = 1000;

/** A line readWorkflows returns is cut past this many characters, and marked as cut: a rule's words quote a plugin's own (a declared name, a workflow's name in n8n). */
export const START_LINE_MAX = 1000;
/** One line of the start's log as one line: a plugin's text in it brings no control character, line break or direction embedding, override or isolate of its own, and the line is cut at START_LINE_MAX characters, with a mark that says so. */
const oneLine = (line: string) => {
  const clean = line.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "?");
  return clean.length > START_LINE_MAX ? `${clean.slice(0, START_LINE_MAX)}… (cut)` : clean;
};

/** A workflow the coordinator may start, as it read the declaration and the file. */
export type Startable = {
  plugin: string;
  /** The workflow's name: its declaration's, and its file's without `.json`. */
  workflow: string;
  /** The trigger's path, beneath n8n's `/webhook/`: `<plugin>/<name>`, which rule 11 holds the file to. */
  path: string;
  /** The declared deadline, in seconds: a root run's request is within it, and a child's need not be. */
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
 * The workflows the coordinator may start: of each plugin `plugins` names
 * (a directory of `dir` that holds an `index.ts`, as provisioning tells one),
 * those `<dir>/<plugin>/workflows.json` declares soundly and whose file in
 * `<dir>/<plugin>/workflows/` keeps every workflow rule under its
 * declaration (pluginFileProblems, as check 31 and provisioning call it, with
 * no outside credential: no manifest can declare one yet, and the day one
 * can, this read must be handed the same), and that the set rule names no
 * fault of among the files so read (workflowSetProblems: one n8n name, or
 * one trigger path, for two files). Everything else is left out and said in
 * `lines`, in the rules' own words: a file no declaration names, an entry
 * with `.json` in its name that is not named as a workflow file is, a
 * declaration with no file, a
 * declaration that is unsound or unreadable, a file that is no regular file
 * (a link is never followed, nor is a plugin's directory or its `workflows`
 * that is one) or cannot be read, and a file that breaks a rule. A plugin
 * whose directory cannot be read costs that plugin's workflows alone. An
 * entry of `plugins` that is no plugin here is said by its place in the
 * list, never its text: OB1_PLUGINS sits beside the keys in the env file,
 * and a key pasted there can have a name's shape. Never throws.
 */
export function readWorkflows(dir: string, plugins: readonly string[]): { startable: Map<string, Startable>; lines: string[] } {
  const lines: string[] = [];
  const read: (Startable & { file: string })[] = [];
  // What the set rule is asked about: every workflow file of the enabled plugins that parses, declared or not, sound or
  // not, as provisioning asks it (its `flows`), so a declared file that takes an undeclared one's name is named too.
  const set: { plugin: string; name: string; file: string; workflow: unknown }[] = [];
  const kind = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  for (const [i, plugin] of plugins.entries()) {
    if (plugins.indexOf(plugin) !== i) continue;
    const entry = `OB1_PLUGINS' entry ${i + 1}`;
    if (!PLUGIN_NAME_RE.test(plugin)) { lines.push(`dispatch: ${entry} is no plugin's name — no workflow is started for it`); continue; }
    const at = `plugins/${plugin}`;
    const left = (file: string, why: string) => lines.push(`dispatch: ${at}/workflows/${file} is not started: ${why}`);
    // Named by its text only once it is known for a plugin of the image.
    let known = false;
    try {
      const pdir = join(dir, plugin);
      // A plugin is a directory that holds an index.ts, as provisioning tells one (pluginsIn); neither is followed if it is a link.
      if (kind(pdir)?.isDirectory() !== true || kind(join(pdir, "index.ts"))?.isFile() !== true) { lines.push(`dispatch: ${entry} is no plugin of this image (a directory of plugins/ that holds an index.ts; a link is not followed) — no workflow is started for it`); continue; }
      known = true;

      const dfile = join(pdir, DECLARATIONS_FILE);
      const dstat = kind(dfile);
      const declared: DeclaredWorkflows = dstat === undefined ? declaredWorkflows(null) : !dstat.isFile() ? NOT_A_FILE : declaredWorkflows(readFileSync(dfile, "utf8"));
      for (const problem of declared.problems) lines.push(`dispatch: ${at}/${DECLARATIONS_FILE} ${problem}${declared.names === null ? " — none of the plugin's workflows is started" : ""}`);

      const wdir = join(pdir, "workflows");
      const wstat = kind(wdir);
      if (wstat !== undefined && !wstat.isDirectory()) lines.push(`dispatch: ${at}/workflows is no directory (a link is not followed) — none of the plugin's workflows is started`);
      const entries = wstat?.isDirectory() ? readdirSync(wdir).sort() : [];
      const files = entries.filter((n) => WORKFLOW_FILE.test(n));
      for (const n of entries) if (!WORKFLOW_FILE.test(n) && /\.json/i.test(n)) left(n, "it is not named as a workflow file is");
      for (const u of unmatchedWorkflows(plugin, declared, files)) {
        if (u.file === null) lines.push(`dispatch: ${at}/${DECLARATIONS_FILE} ${u.what}`);
        else left(u.file, `it ${u.what}`);
      }

      for (const file of files) {
        const name = file.slice(0, -".json".length);
        // Not declared (said above) or declared unsoundly (said with the declarations' problems): not started, and
        // nothing more is said of it, but the set rule is still asked about it.
        const d = Object.hasOwn(declared.workflows, name) ? declared.workflows[name]! : undefined;
        const stat = kind(join(wdir, file));
        if (stat?.isFile() !== true) { if (d) left(file, "it is no regular file"); continue; }
        let text: string;
        try { text = readFileSync(join(wdir, file), "utf8"); } catch (e) { if (d) left(file, `it could not be read (${codeOf(e) ?? "an error with no code"})`); continue; }
        let workflow: unknown;
        try { workflow = JSON.parse(text); set.push({ plugin, name: file, file: `${at}/workflows/${file}`, workflow }); } catch { workflow = undefined; }
        if (!d) continue;
        const problems = pluginFileProblems(text, plugin, name, d, DEFAULT_DEADLINE_S);
        if (problems.length) { left(file, `it breaks the workflow rules${problems.length === 1 ? "" : ` in ${problems.length} places, the first`}: ${problemText(problems[0]!)}`); continue; }
        // Rule 7 holds each of these set; they are read again here as what this module acts on.
        const executionMs = executionTimeoutMs(workflow);
        const nodes = nodeTimeoutsMs(workflow).map((n) => n.ms);
        if (executionMs === undefined || nodes.length === 0 || nodes.some((ms) => ms === undefined)) { left(file, "its timeouts could not be read"); continue; }
        read.push({
          plugin, workflow: name, path: triggerPathOf(plugin, name), deadlineS: d.deadlineSeconds ?? DEFAULT_DEADLINE_S, idempotent: d.idempotent === true,
          executionMs, graceMs: Math.max(...(nodes as number[])), file: `${at}/workflows/${file}`,
        });
      }
    } catch (e) {
      lines.push(`dispatch: ${known ? at : entry} could not be read (${codeOf(e) ?? "an error with no code"}) — its workflows not read before that are not started`);
    }
  }
  // The set rule, in provisioning's order (plugins by name, then files by name): it names the later of two files that
  // take one n8n name, which provisioning would load over the first.
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const inOrder = [...set].sort((a, b) => by(a.plugin, b.plugin) || by(a.name, b.name));
  const refused = new Map<string, string>();
  for (const found of workflowSetProblems(inOrder)) if (!refused.has(found.file)) refused.set(found.file, problemText(found));
  const startable = new Map<string, Startable>();
  for (const { file, ...s } of read) {
    const why = refused.get(file);
    if (why !== undefined) lines.push(`dispatch: ${file} is not started: it breaks the workflow rules: ${why}`);
    else startable.set(startableKey(s.plugin, s.workflow), s);
  }
  return { startable, lines: lines.map(oneLine) };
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
  if (!coordinateKey) return { problem: `coordinator: ${DISPATCH_KEY_ENV} is set, but ${COORDINATE_KEY_ENV} is not: no run's end could be reported to the REST core — ${none}. Mint one: bun server-portable/keygen.ts --name coordinator --scope coordinate, the line it prints into MCP_ACCESS_KEYS and the key itself here` };
  // The registry's line for a key (name:scope:hash), pasted where the key goes: every report would be refused 401.
  if (/:[a-z]+:[0-9a-f]{64}/i.test(coordinateKey)) return { problem: `coordinator: ${COORDINATE_KEY_ENV} holds a key's line for MCP_ACCESS_KEYS (name:scope:hash), not the key itself, which keygen prints above that line — ${none}` };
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
/** Whether a throw of the trigger's call means nothing reached n8n: its code is one of the above, which a throw with no code is not. Pure. */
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

/** What an operator does about a code that names a fault of the stack's own setting up, said at the end of its line. */
export const REMEDIES: Readonly<Record<string, string>> = {
  N8N_UNREACHABLE: "n8n is not up, or not on this coordinator's network: bring the orchestration profile up",
  NOT_PUBLISHED: "n8n has no workflow published at that path: run provisioning (bun deploy/orchestration/provision.ts)",
  TRIGGER_REFUSED: `this coordinator's ${TRIGGER_KEY_ENV} is not the value provisioning gave n8n: set one value in the env file, run provisioning and recreate the coordinator`,
};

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
  /** Called when a place is taken, held past its end or let go. */
  onChange?: () => void;
  /** The waits before each further try of a report the REST core did not take: REPORT_WAITS_MS unless a suite shortens them. */
  reportWaitsMs?: readonly number[];
  /** SAY_EVERY_MS unless a suite shortens it. */
  sayEveryMs?: number;
  /** REPORT_TIMEOUT_MS unless a suite shortens it. */
  reportTimeoutMs?: number;
  /** Ask the REST core at the start whether it lists the `coordinate` key (probeKey): the coordinator's, which a suite leaves off. With it, the waits before each further ask while the REST core does not answer: PROBE_WAITS_MS unless a suite shortens them. */
  probeKey?: boolean;
  probeWaitsMs?: readonly number[];
};

export type Dispatcher = {
  port: number;
  /** The places held now. */
  places(): Place[];
  /** Resolves once no report, and no ask of the start's, is on its way: a suite's, to read what the REST core was told. */
  reported(): Promise<void>;
  /** Take no new request from now on (`STOPPING`), and let those waiting go on: the coordinator's, as its own stop is asked for. */
  quiesce(): void;
  /** Stop listening, answer every waiting request `COORDINATOR_STOPPED`, drop n8n's connections, let every place go and cut a report or the start's ask on its way; it waits a second at most for those, then says in one line the reports it cut. A second call waits on the first. */
  stop(): Promise<void>;
};

/** A report the REST core did not take (a 503, or no answer) is tried again after each of these, then left: the sweep has closed the run by then, or will. */
export const REPORT_WAITS_MS: readonly number[] = [250, 1000, 4000];
/** One try of a report, or of the start's ask, waits this long for the REST core. */
export const REPORT_TIMEOUT_MS = 10_000;
/** A kind of line is said at most once in this long, the next saying how many more there were. */
export const SAY_EVERY_MS = 60_000;
/** The start's ask about the `coordinate` key is made again after each of these while the REST core does not answer (it may still be starting), then left: about a minute in all. */
export const PROBE_WAITS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15_000, 30_000];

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
  /** Aborted at the stop: every wait on it wakes, and a report or the start's ask on its way ends with it. */
  const halt = new AbortController();
  // A wait on the stop is one listener on that signal, there only while the wait lasts. One promise for the
  // dispatcher's whole life would keep, in each race it was part of, the race's result: every answered run's whole
  // answer, until the stop (measured in review pass 2: 3,000 answers of 100 kB held 293 MiB).
  const untilStopped = (): { stopped: Promise<"stopped">; over: () => void } => {
    let wake!: () => void;
    const stopped = new Promise<"stopped">((settle) => { wake = () => settle("stopped"); });
    if (halt.signal.aborted) wake(); else halt.signal.addEventListener("abort", wake, { once: true });
    return { stopped, over: () => halt.signal.removeEventListener("abort", wake) };
  };
  const reportTimeoutMs = opts.reportTimeoutMs ?? REPORT_TIMEOUT_MS;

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

  /**
   * One POST of a run's digest to the REST core's run-end route, with the `coordinate` key and no redirect followed:
   * the status it ended on with the `code` of its body where one was read, null where the REST core did not answer, or
   * "stopped". A 503 or no answer is tried again after each of `waits`; any other answer is the end of it. A stop
   * ends the try on its way and the wait for the next. The report and the start's ask are this one call.
   */
  const post = async (run: string, waits: readonly number[]): Promise<{ status: number; code: string | null } | null | "stopped"> => {
    for (let i = 0; ; i++) {
      let got: { status: number; code: string | null } | null = null;
      try {
        const res = await fetch(`${api}${RUN_END_PATH}`, {
          method: "POST",
          // The answer is read as it is sent, and asked for so: its bound below is on its length, and Bun would decode
          // an encoded body whatever was asked for (804 bytes of br read back as 256 MiB, review pass 5).
          headers: { [KEY_HEADERS[0]]: opts.coordinateKey, "content-type": "application/json", "accept-encoding": "identity" },
          decompress: false,
          body: JSON.stringify({ run }),
          redirect: "manual",
          signal: AbortSignal.any([AbortSignal.timeout(reportTimeoutMs), halt.signal]),
        });
        // The code of a small JSON body, which tells the REST core's own answer from another's at that address. Only one
        // of a code's shape is kept: it is said in the log, and what answers there may not be the REST core.
        // The body is read only where its length is said and is the length of what would be read: one sent in chunks
        // beside a length is not (512 MiB were read so, review pass 5). An encoded body is its own bytes here.
        let code: string | null = null;
        if (!res.headers.has("transfer-encoding") && Number(res.headers.get("content-length") ?? "4097") <= 4096) { try { const c = (JSON.parse(await res.text()) as { code?: unknown } | null)?.code; code = typeof c === "string" && RUN_FAILURE_CODE_RE.test(c) ? c : null; } catch { code = null; } }
        else void res.body?.cancel().catch(() => {});
        got = { status: res.status, code };
      } catch { got = null; }
      if (got !== null && got.status !== 503) return got;
      if (halt.signal.aborted) return "stopped";
      if (i >= waits.length) return got;
      // Woken by the stop, the next try is cut before it is sent, and that is what says "stopped".
      const w = untilStopped();
      await Promise.race([Bun.sleep(waits[i]!), w.stopped]);
      w.over();
    }
  };
  const track = (going: Promise<void>) => { const g: Promise<void> = going.finally(() => reports.delete(g)); reports.add(g); };

  /** The runs whose reports the stop cut, for the one line the stop writes of them. */
  const cut: string[] = [];
  /** Tell the REST core that n8n ended a run and the answer did not carry it: the digest alone. What the REST core did not take is said and left: its sweep closes the run all the same. */
  const report = (p: Place) => track(post(p.run, waits).then((got) => {
    if (got !== null && got !== "stopped" && got.status === 200) return;
    // Cut by the stop, a report may have been taken all the same: the answer is what was lost. The stop says them together.
    if (got === "stopped") cut.push(named(p));
    else say(`report ${got?.status ?? null}`, `the late end of ${named(p)} was not recorded: the REST core ${got === null ? "did not answer" : `answered ${got.status}`} at ${RUN_END_PATH}${got?.status === 401 ? ` (${COORDINATE_KEY_ENV} is not a \`coordinate\` key it lists, or is revoked)` : ""} — the run is closed by its sweep all the same`);
  }));

  /**
   * Ask the REST core, once at the start, whether it takes the `coordinate` key (chosen by the maintainer on
   * 2026-12-31): a report of a digest no run has. Its own 404, `RUN_NOT_FOUND`, says the key is taken and the run is
   * not there, which is the right answer; a 401 that the key is not one it lists, or is revoked, which would otherwise
   * show only at some run's late end. Any other answer, another's 404 among them, is no word on the key. The dispatch
   * runs on whatever it hears.
   */
  const probeKey = () => track(post(createHash("sha256").update(crypto.getRandomValues(new Uint8Array(16))).digest("hex"), opts.probeWaitsMs ?? PROBE_WAITS_MS).then((got) => {
    if (got === "stopped") return;
    if (got?.status === 404 && got.code === "RUN_NOT_FOUND") log(`dispatch: the REST core lists this coordinator's \`coordinate\` key (asked at ${RUN_END_PATH} for a run that is not there: 404 RUN_NOT_FOUND)`);
    else if (got?.status === 401) log(`dispatch: the REST core does not take this coordinator's \`coordinate\` key (401 at ${RUN_END_PATH}): no end will be recorded until ${COORDINATE_KEY_ENV} is a key it lists and has not revoked — the key itself here, its line (keygen.ts --scope coordinate) in MCP_ACCESS_KEYS, and the REST core and the coordinator recreated`);
    else log(`dispatch: could not ask the REST core whether it takes this coordinator's \`coordinate\` key: ${got === null ? "it did not answer" : `the answer was ${got.status}${got.code ? ` ${got.code}` : ""}, which is not the REST core's for a run that is not there`} at ${RUN_END_PATH} — a key it does not take will show at a run's late end`);
  }));

  /** What an end does to the run's place: let go now, or one hold grace on. `late`, the answer did not carry it (the REST core was answered before it, or its request was gone), so an end n8n gave is reported. */
  const settle = (p: Held, s: Startable, end: TriggerEnd, late: boolean) => {
    if (late && endSeen(end)) report(p);
    if (heldPast(end)) holdFor(p, s.graceMs);
    else release(p);
  };

  /**
   * One request the listener read, to its answer. Checked in this order, a place taken only past the last: the
   * workflow is one this coordinator starts (else NO_WORKFLOW), the deadline is no further off than any run's may be
   * and, for a root run, than its workflow declares (REFUSED_INPUT), the run holds no place (RUN_IN_FLIGHT), and the
   * deadline is not past (PAST_DEADLINE). Past a DEADLINE_PASSED answer the wait for n8n goes on here, to the hold's
   * limit. `gone` aborts when the REST core's request does.
   */
  const run = async (r: DispatchRequest, gone: AbortSignal): Promise<Response> => {
    const s = opts.workflows.get(startableKey(r.plugin, r.workflow));
    if (!s) { say("NO_WORKFLOW", `no workflow an enabled plugin declares, with a file that keeps the rules, is ${JSON.stringify(`${r.plugin}/${r.workflow}`.slice(0, 200).replace(/[^\x20-\x7e]/g, "?"))}, as read at this coordinator's start — the run answers unavailable (NO_WORKFLOW); after a change to OB1_PLUGINS recreate the coordinator, and after one to a declaration or a workflow file rebuild the image first`); return answered({ outcome: "unavailable", code: "NO_WORKFLOW" }); }
    const now = Date.now();
    const asked = { ...s, run: r.run };
    // No run's deadline is further off than the longest a workflow may declare, a child's included: its parent's
    // remaining time is under that too. Past it the sender is wrong, and nothing is started on its word. It also keeps
    // every timer here under two days (the lint holds a file's timeouts under its declared deadline): Bun's setTimeout
    // fires at once for a wait of 2^31 ms or more, which would answer DEADLINE_PASSED on the spot.
    if (r.deadlineMs - now > RUN_DEADLINE_MAX_S * 1000 + DEADLINE_SLACK_MS) {
      say("past any deadline", `${named(asked)}: its deadline is more than ${RUN_DEADLINE_MAX_S} s away, the longest any run may have — refused (REFUSED_INPUT)`);
      return refusal("REFUSED_INPUT", `deadlineMs is more than ${RUN_DEADLINE_MAX_S} seconds away, the longest a run may have`);
    }
    // A run that is its own root is held to its workflow's declared deadline. A child run is not: its deadline is its
    // parent's remaining time ("Chained runs"), which can be longer (chosen by the maintainer on 2026-12-31).
    if (r.root === undefined && r.deadlineMs - now > s.deadlineS * 1000 + DEADLINE_SLACK_MS) {
      say(`past declared ${s.plugin}/${s.workflow}`, `${named(asked)}: its deadline is past the workflow's declared ${s.deadlineS} s — refused (REFUSED_INPUT); where every run of a workflow is refused so, the database's clock is ahead of this host's`);
      return refusal("REFUSED_INPUT", `deadlineMs is past the workflow's declared deadline of ${s.deadlineS} seconds`);
    }
    const holder = places.get(r.run);
    if (holder) { say(`in flight ${holder.plugin}/${holder.workflow}`, `${named(holder)} was asked for again while an execution of it holds its place — refused (RUN_IN_FLIGHT)`); return refusal("RUN_IN_FLIGHT"); }
    if (r.deadlineMs <= now) { say(`PAST_DEADLINE ${s.plugin}/${s.workflow}`, `${named(asked)}: asked for at or past its deadline — unavailable (PAST_DEADLINE), nothing was started`); return answered({ outcome: "unavailable", code: "PAST_DEADLINE" }); }

    const p: Held = { run: r.run, plugin: s.plugin, workflow: s.workflow, class: r.class, since: now, state: "waiting", abort: new AbortController(), timer: null };
    places.set(p.run, p);
    changed();
    const call = trigger(s, r.handle, p.abort.signal);
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<"deadline">((settle) => { deadlineTimer = setTimeout(() => settle("deadline"), Math.max(0, r.deadlineMs - Date.now())); });
    const wait = untilStopped();
    const first = await Promise.race([call, deadline, wait.stopped]);
    wait.over();
    if (deadlineTimer) clearTimeout(deadlineTimer);

    if (first === "stopped") {
      p.abort.abort();
      release(p);
      return answered({ outcome: "outcome_unknown", code: "COORDINATOR_STOPPED" });
    }
    if (first !== "deadline") {
      if (first.kind !== "answered") {
        const answer = answerOf(first) as Exclude<DispatchAnswer, { outcome: "answered" }>;
        say(`${answer.code} ${s.plugin}/${s.workflow}`, `${named(p)}: ${answer.outcome} (${answer.code})${first.kind === "status" ? `, n8n's status ${first.status}` : ""}${REMEDIES[answer.code] ? ` — ${REMEDIES[answer.code]}` : ""}`);
      }
      // An answer nobody is there to hear is carried by nothing: its end is reported, as a late one is.
      settle(p, s, first, gone.aborted);
      return new Response(answerText(first), { status: 200, headers: HEADERS });
    }

    // The deadline, and no answer: said now, the connection kept until n8n ends it or the hold's limit.
    say(`DEADLINE_PASSED ${s.plugin}/${s.workflow}`, `${named(p)}: no answer from n8n by its deadline — the run answers outcome_unknown (DEADLINE_PASSED), and its place is held until n8n answers or the hold grace passes`);
    const limit = Math.max(r.deadlineMs, now + s.executionMs) + s.graceMs;
    void (async () => {
      let limitTimer: ReturnType<typeof setTimeout> | null = null;
      const wait = untilStopped();
      const late = await Promise.race([call, new Promise<"limit">((settle) => { limitTimer = setTimeout(() => settle("limit"), Math.max(0, limit - Date.now())); }), wait.stopped]);
      wait.over();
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
    // Bun's own bound on a body. Where the request says its length, Bun answers 413 before this handler runs, key or
    // no key; where it does not (a chunked body), the handler runs, so the key is asked for first and the 413 comes at
    // the read.
    maxRequestBodySize: DISPATCH_BODY_MAX,
    async fetch(req, srv) {
      // The key before anything else of the request is read: its URL, its method, its body.
      if (!keyOk(req.headers.get(DISPATCH_HEADER))) {
        say("UNAUTHORIZED", `a request without this coordinator's dispatch key was refused (UNAUTHORIZED): if it is the REST core's, its ${DISPATCH_KEY_ENV} is another value than this coordinator's`);
        return refusal("UNAUTHORIZED");
      }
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
      // The wait is the run's deadline's, not the listener's idle bound. (On Bun 1.5.0 a request that waits 19 s is
      // not cut without this line either; it is kept against a runtime that counts a waiting request as idle.)
      srv.timeout(req, 0);
      return run(read.request, req.signal);
    },
    error() { return json(500, { code: "FAULT" }); },
  });

  if (opts.probeKey) probeKey();
  return {
    port: server.port as number,
    places: () => [...places.values()].map(({ run, plugin, workflow, class: c, since, state }) => ({ run, plugin, workflow, class: c, since, state })),
    // A turn of the event loop each time round: a set that did not empty would otherwise spin on settled promises, deaf to a signal.
    reported: async () => { while (reports.size) { await Promise.all([...reports]); await Bun.sleep(0); } },
    quiesce() { closing = true; },
    stop() {
      if (stopping) return stopping;
      closing = true;
      stopping = (async () => {
        halt.abort();
        // A place held past its end goes now. One still waited for goes as its wait hears the stop, which drops n8n's
        // connection and, where the REST core has no answer yet, answers COORDINATOR_STOPPED; a moment for those,
        // and for a report on its way.
        for (const p of [...places.values()]) if (p.state === "held") release(p);
        await Promise.race([Promise.all([server.stop(), ...reports]), Bun.sleep(1000)]);
        // One line for every report the stop cut: a line a kind a minute would name the first and never count the rest.
        if (cut.length) log(`dispatch: the late end of ${cut[0]} may not have been recorded: the coordinator stopped before the REST core took its report at ${RUN_END_PATH}${cut.length > 1 ? ` (and ${cut.length - 1} more late end${cut.length === 2 ? "" : "s"} the same)` : ""}`);
        await server.stop(true);
      })();
      return stopping;
    },
  };
}
