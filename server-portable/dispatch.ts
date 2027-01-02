// The dispatch: how the REST core asks its brain's coordinator to start a run
// it opened, and what the coordinator answers (SMD-5504; docs/brain-coordinator.md,
// "An interactive tool call", steps 3, 4 and 6, and "The dispatch"). One
// module for both sides, so neither holds a copy of the shape: the
// coordinator's listener (db/dispatch.ts) reads a request with
// readDispatchRequest and answers a DispatchAnswer; the REST core's sender
// (SMD-5503) builds a DispatchRequest and reads the answer with
// readDispatchAnswer.
//
// It imports the run's shapes alone (run-shapes.ts, which imports nothing):
// the coordinator runs as root and takes on none of the REST core's graph.
//
// The request names the run by the sha256 of its id, never the id (the
// maintainer's choice of 2026-12-30, SMD-5503): the coordinator needs no
// bearer secret to start a run or to report its end, so its memory and its
// log hold none. It names the workflow by its plugin and the name the plugin
// declares it under (plugin-workflows.ts), never a trigger's path: the
// coordinator starts only a workflow an enabled plugin declares, whose file
// it has read and found to keep the workflow rules.
//
// How the REST core closes on an answer (SMD-5503's rule, in the record under
// "The dispatch"): `answered` by the value; `failed` as failed; and
// `unavailable`, `outcome_unknown`, no answer, a refusal and anything this
// module cannot read all alike, by asking closeRun for `unavailable`, which
// makes it `outcome_unknown` where a handle of the run was spent. So an
// outcome's name is no state to close with: between those two the
// coordinator's word is for the run's code and the logs.
//
// Clocks. `deadlineMs` is a moment: the sender takes it from the run's row,
// so it is the database's, and the coordinator compares it with its own
// host's clock. In the stack the two are one clock, Postgres being on the
// coordinator's host. The coordinator answers DEADLINE_PASSED at that moment;
// a sender that has heard nothing DISPATCH_ANSWER_MARGIN_MS past it has no
// answer.
//
// The sender's call. It carries the dispatch key and the handle in plain
// http, so it goes to the coordinator direct and nowhere else: no redirect
// followed (`redirect: "manual"`), and the coordinator's host kept off any
// proxy the environment names (offProxy, below, as the coordinator keeps its
// own two calls). Its wait is bounded by the sender's own clock, to the
// deadline and the margin; Bun's fetch gives up after five minutes of its
// own (a TimeoutError at 304 s on 1.5.0, measured in the fifth review pass)
// unless told `timeout: false`, which a longer deadline needs.
//
// One dispatch a run. The REST core sends each run once: a further execution
// of it, with a new handle, is the coordinator's own to start (retries,
// SMD-5504 PR 3), never the REST core's to send again. Whether a workflow may
// be run twice is its declaration's word, which the coordinator reads from
// the plugin's workflows.json itself: the request does not carry it (chosen
// by the maintainer on 2026-12-31, where the request first did).

import { RUN_DIGEST_RE, RUN_FAILURE_CODE_RE, RUN_SECRET_RE } from "./run-shapes.ts";

/** The coordinator's dispatch listener, on the brain's own networks: published nowhere, and refused without the dispatch key. */
export const DISPATCH_PORT = 8097;
export const DISPATCH_PATH = "/v1/dispatch";
/** Where the REST core reaches it in the stack (deploy/compose.yaml: the coordinator's name on `data` and `egress`). */
export const DISPATCH_URL = `http://coordinator:${DISPATCH_PORT}${DISPATCH_PATH}`;
/** The header the dispatch key travels in (chosen by the maintainer on 2026-12-30, beside `x-ob1-trigger`). */
export const DISPATCH_HEADER = "x-ob1-dispatch";
/** The setting both sides read the dispatch key from (chosen the same day): the REST core sends it, the coordinator checks it. */
export const DISPATCH_KEY_ENV = "OB1_DISPATCH_KEY";
/** The setting the coordinator reads its own `coordinate` key from, with which it reports a run's end (chosen the same day). */
export const COORDINATE_KEY_ENV = "OB1_COORDINATE_KEY";

/** The dispatch key is at least this long, as provisioning asks of the trigger key (`openssl rand -hex 32` gives 64). */
export const MIN_STACK_KEY = 32;

/** What is wrong with a key one of the stack's services sends in a header, or null: shorter than `min`, or not printable ASCII (a header would not carry it whole). The words never hold the key. */
export function stackKeyProblem(setting: string, key: string, min: number = MIN_STACK_KEY): string | null {
  if (key.length < min) return `${setting} is ${key.length} character${key.length === 1 ? "" : "s"} long, under ${min}`;
  if (!/^[\x21-\x7e]+$/.test(key)) return `${setting} holds a character that is not printable ASCII (a space, or one outside ASCII)`;
  return null;
}

/** A dispatch request's body is a few short fields: more than this is no dispatch. */
export const DISPATCH_BODY_MAX = 4096;
/** A name in a request (a plugin's, a workflow's) is at most this long: a file's name is, so every name a plugin can declare fits. */
export const DISPATCH_NAME_MAX = 255;
/** How long past `deadlineMs` a sender waits for the coordinator's answer before it has none: the answer for a run past its deadline leaves at the deadline (0 to 2 ms after it, measured on one idle Mac). */
export const DISPATCH_ANSWER_MARGIN_MS = 2000;

/** A run's class, as its row holds it (migration 180): PR 2's admission puts `live` ahead of `background`. */
export const RUN_CLASSES = ["live", "background"] as const;
export type RunClass = (typeof RUN_CLASSES)[number];

/** What the REST core sends to start one execution of a run it opened: the whole request, and nothing of the run's input. */
export type DispatchRequest = {
  /** The run, by the sha256 of its id (core/runs.ts runDigestOf). */
  run: string;
  /** This execution's handle: the one thing the workflow's trigger is sent. */
  handle: string;
  class: RunClass;
  /** The run's deadline, in milliseconds since the epoch. */
  deadlineMs: number;
  /** The plugin whose workflow this is, which its cap counts by (SMD-5504 PR 2). */
  plugin: string;
  /** The workflow, by the name its plugin declares it under: its file's in `plugins/<plugin>/workflows/`, without `.json`. */
  workflow: string;
  /** A chained run's root, by the sha256 of its id, whose admission the run counts against; left out, the run is its own root (SMD-5506). */
  root?: string;
};

const REQUEST_KEYS: readonly string[] = ["run", "handle", "class", "deadlineMs", "plugin", "workflow", "root"];
const isName = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= DISPATCH_NAME_MAX && v === v.trim();

/** A parsed body as a request, or what is wrong with it: every field of its type, and no field this module does not name. The words name fields, never a value: a handle is a secret. */
export function readDispatchRequest(value: unknown): { request: DispatchRequest } | { problem: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "the body is not a JSON object" };
  const v = value as Record<string, unknown>;
  const stranger = Object.keys(v).find((k) => !REQUEST_KEYS.includes(k));
  if (stranger !== undefined) return { problem: `the body holds a field that is no part of a dispatch (${JSON.stringify(stranger.slice(0, 40))})` };
  if (typeof v.run !== "string" || !RUN_DIGEST_RE.test(v.run)) return { problem: "run is not the sha256 of a run's id, 64 lower-case hex digits" };
  if (typeof v.handle !== "string" || !RUN_SECRET_RE.test(v.handle)) return { problem: "handle is not 32 lower-case hex digits" };
  if (!(RUN_CLASSES as readonly unknown[]).includes(v.class)) return { problem: `class is not one of ${RUN_CLASSES.join(", ")}` };
  if (typeof v.deadlineMs !== "number" || !Number.isSafeInteger(v.deadlineMs) || v.deadlineMs <= 0) return { problem: "deadlineMs is not a whole number of milliseconds since the epoch" };
  if (!isName(v.plugin)) return { problem: `plugin is not a name of 1 to ${DISPATCH_NAME_MAX} characters` };
  if (!isName(v.workflow)) return { problem: `workflow is not a name of 1 to ${DISPATCH_NAME_MAX} characters` };
  if (v.root !== undefined && (typeof v.root !== "string" || !RUN_DIGEST_RE.test(v.root))) return { problem: "root is not the sha256 of a run's id, 64 lower-case hex digits" };
  if (v.root === v.run) return { problem: "root is the run itself: a run that is its own root leaves it out" };
  return { request: { run: v.run, handle: v.handle, class: v.class as RunClass, deadlineMs: v.deadlineMs, plugin: v.plugin, workflow: v.workflow, ...(v.root === undefined ? {} : { root: v.root }) } };
}

/**
 * What the coordinator answers a request it took (HTTP 200), by what it knows
 * of the execution. Each code is a run failure code's shape (core/runs.ts
 * RUN_FAILURE_CODE_RE), so the run's row can carry it as its code. How the
 * run closes is the rule at this file's head, not the outcome's name.
 *
 * - `answered`: n8n answered 200 with JSON. `answer` is the last node's
 *   output as n8n sent it, text for text: a value for the output schema or a
 *   `{ refusal }` (a PluginRefusal), which is the REST core's to tell apart.
 *   The coordinator adds no reading of its own. readDispatchAnswer takes a
 *   parsed body, so a sender that parses the reply reads a number as
 *   JSON.parse does (one past 2^53 is rounded there): a sender that must
 *   keep the text reads it from the reply's own text. The value is of any
 *   depth n8n sent: JSON.parse takes one 100,000 deep, and a sender's own
 *   recursive walk of it (JSON.stringify, a schema check) may not.
 * - `failed`: the workflow ran and did not answer so. Steps may have
 *   committed.
 * - `unavailable`: nothing was handed to n8n, or n8n said it ran nothing.
 * - `outcome_unknown`: handed over, and lost or still running. Steps may
 *   have committed.
 */
export const DISPATCH_CODES = {
  failed: [
    /** n8n answered 500: a node failed, or a timeout of the node's or the execution's passed (n8n's answers for these name no node). */
    "WORKFLOW_FAILED",
    /** n8n answered 200 with a body that is not JSON. */
    "ANSWER_NOT_JSON",
    /** n8n answered 200 with a body over DISPATCH_ANSWER_MAX. */
    "ANSWER_TOO_LARGE",
  ],
  unavailable: [
    /** No enabled plugin declares this workflow with a file that keeps the workflow rules, as the coordinator read them at its start. */
    "NO_WORKFLOW",
    /** The request reached the coordinator at or past the run's deadline. */
    "PAST_DEADLINE",
    /** n8n answered 403: the trigger key is not the one its credential holds. */
    "TRIGGER_REFUSED",
    /** n8n answered 404: no workflow is published at the trigger's path. */
    "NOT_PUBLISHED",
    /** n8n's name did not resolve, or the connection was refused: nothing was sent. */
    "N8N_UNREACHABLE",
  ],
  outcome_unknown: [
    /** The deadline passed with no answer from n8n. */
    "DEADLINE_PASSED",
    /** The connection to n8n was lost after the request was sent. */
    "CONNECTION_LOST",
    /** n8n answered a status that is none of 200, 403, 404 and 500. */
    "TRIGGER_STATUS",
    /** The coordinator was stopped while it waited. */
    "COORDINATOR_STOPPED",
  ],
} as const;
export type DispatchOutcome = keyof typeof DISPATCH_CODES;
export type DispatchCode<O extends DispatchOutcome = DispatchOutcome> = (typeof DISPATCH_CODES)[O][number];

export type DispatchAnswer =
  | { outcome: "answered"; answer: unknown }
  | { [O in DispatchOutcome]: { outcome: O; code: DispatchCode<O> } }[DispatchOutcome];

/** The most of n8n's answer the coordinator hands back, in bytes, as n8n sent it: past it the run is `failed`, `ANSWER_TOO_LARGE`. */
export const DISPATCH_ANSWER_MAX = 1_048_576;

/** What the sender reads of an answer that is no `answered`: its outcome, one of this module's, and its code, which a newer coordinator may have added. */
export type DispatchLoss = { outcome: DispatchOutcome; code: string };

/**
 * A parsed 200 body as the coordinator's answer, or null where it is none:
 * `answered` with its answer and nothing else, or an outcome this module
 * names with a code of a run failure code's shape. The code need not be one listed
 * above: the run closes by the outcome (this file's head), the code is the
 * row's and the log's, and a coordinator a release ahead may say one this
 * sender has not heard of (admission's, SMD-5504 PR 2).
 */
export function readDispatchAnswer(value: unknown): { outcome: "answered"; answer: unknown } | DispatchLoss | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (v.outcome === "answered") return keys.length === 2 && Object.hasOwn(v, "answer") ? { outcome: "answered", answer: v.answer } : null;
  if (typeof v.outcome !== "string" || !Object.hasOwn(DISPATCH_CODES, v.outcome)) return null;
  if (keys.length !== 2 || typeof v.code !== "string" || !RUN_FAILURE_CODE_RE.test(v.code)) return null;
  return { outcome: v.outcome as DispatchOutcome, code: v.code };
}

/**
 * How the coordinator refuses a request it did not take: one of these
 * statuses with the body `{ "code": … }`, and this request started nothing.
 * - `UNAUTHORIZED`: no dispatch key, or another; asked for before anything
 *   else of the request is read.
 * - `REFUSED_INPUT`: the body is no request (`problem` names the field); or
 *   its deadline is more than a second past the workflow's declared one, for
 *   a run that is its own root (a child's is its parent's remaining time,
 *   which can be longer: the maintainer's choice of 2026-12-31); or it is
 *   further off than any run's may be (RUN_DEADLINE_MAX_S, a child's too).
 *   A request that names no workflow the coordinator starts is answered
 *   NO_WORKFLOW before either is looked at.
 * - `RUN_IN_FLIGHT`: an earlier execution of the run still holds its place,
 *   so two are never in flight together at the coordinator. A first dispatch
 *   that meets it was sent twice.
 * - `STOPPING`: the coordinator's stop has been asked for.
 * - `NO_ROUTE`: another path or method.
 */
export const DISPATCH_REFUSALS = { UNAUTHORIZED: 401, REFUSED_INPUT: 400, NO_ROUTE: 404, RUN_IN_FLIGHT: 409, STOPPING: 503 } as const;
export type DispatchRefusal = keyof typeof DISPATCH_REFUSALS;

/**
 * A response that is no 200 as one of the refusals above, or null: its
 * status and the code in its parsed body must be a pair this module names.
 * Null is no word of the coordinator's at all (a 413 from the listener's own
 * bound on a body, a 500, a proxy's page), and says nothing of whether the
 * run was started: the sender closes as for no answer.
 */
export function readDispatchRefusal(status: number, value: unknown): DispatchRefusal | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const code = (value as Record<string, unknown>).code;
  return typeof code === "string" && Object.hasOwn(DISPATCH_REFUSALS, code) && DISPATCH_REFUSALS[code as DispatchRefusal] === status ? (code as DispatchRefusal) : null;
}

/**
 * The NO_PROXY value that keeps calls to `origins` off a proxy the process's
 * environment names (the coordinator's two calls, and the sender's one): the entries of every spelling the environment holds
 * (`current`: NO_PROXY's and no_proxy's), each once, then each origin's host
 * that is not among them. Bun's fetch sends a plain-http call through
 * HTTP_PROXY or ALL_PROXY, headers and body with it (measured on 1.5.0,
 * review pass 1), and an engine's own settings can put one in a container's
 * environment; each call's secrets go to its own host and through no proxy:
 * the trigger key and the handle to n8n, the `coordinate` key to the REST
 * core, the dispatch key and the handle to the coordinator. Pure: a process
 * writes the one value to both spellings before its
 * first call. One value, since Bun reads the lower-case
 * spelling first: a no_proxy made of the two hosts alone would stand in
 * front of an operator's NO_PROXY and put their own exemptions back on the
 * proxy, for this process and each pass it starts (review pass 2).
 */
export function offProxy(origins: readonly string[], ...current: (string | undefined)[]): string {
  const have = current.flatMap((c) => (c ?? "").split(",")).map((h) => h.trim()).filter((h, i, all) => h !== "" && all.indexOf(h) === i);
  const hosts = origins.map((o) => new URL(o).hostname).filter((h, i, all) => all.indexOf(h) === i && !have.includes(h));
  return [...have, ...hosts].join(",");
}
