// Runs (SMD-5501; docs/brain-coordinator.md, rows 6, 15 and 16, "Identity" and "What a run must hold"): the REST
// core opens each run of a plugin declaration as a workflow, keeps its input for one fetch per handle, and resolves
// a plugin's `run` key presented with an open run's id to that run's caller, bounded by the caller's scope, the
// declaration's and the calls it lists. The pair is a short-lived bearer credential the REST core issued, bounded by
// the run: that is what row 6 accepts in exchange for keeping every caller's own credential out of n8n. "Handle"
// names the one-time fetch secret alone.
//
// The tables and their rules are migration 180's (SMD-5500). This file also closes a run, makes a retry's handle and
// records the coordinator's report of an end (SMD-5501's second PR); the sweep of the runs nothing closes is
// run-sweep.ts. The operation kind that opens a run is SMD-5503's; the coordinator's dispatch, SMD-5504's.

import { createHash, randomBytes } from "node:crypto";
import type { Principal } from "../auth.ts";
import { isClientScope } from "../auth.ts";
import type { RunClosed, RunEndRecorded, RunEndState, RunOpened, RunStanding, ThoughtStore } from "../store.ts";
import { boundOf, type Bound, type Declaration } from "./bound.ts";
import type { LoadedPlugin } from "./plugins.ts";

/** A run's id or a handle: 128 random bits, as 32 lower-case hex digits. */
export const RUN_SECRET_RE = /^[0-9a-f]{32}$/;

/**
 * What `x-brain-run` carries (the maintainer's choice of 2026-12-24): the run's id and, after a dot, the execution
 * the fetch answered, the run's count of handles at that fetch. A call whose execution is not the run's current
 * count is refused, so once a retry's new handle is made no call of an earlier execution begins (row 16). Making
 * one waits for the calls of an earlier execution already begun (newRunHandle), so none is in flight either.
 */
export const RUN_HEADER_RE = /^([0-9a-f]{32})\.([1-9][0-9]{0,8})$/;

/** The most seconds a run's deadline may be from its opening: a day. A run is a call's, a hook's or a task's, never a standing grant. */
export const RUN_DEADLINE_MAX_S = 86_400;

/** 128 random bits as 32 lower-case hex digits: a run's id, or a handle. */
export const mintRunSecret = (): string => randomBytes(16).toString("hex");

/**
 * The sha256 of a run's id, in hex: what the run's row is keyed by, what an audit row names (`actor_context.run`),
 * and how a close, a new handle and a reported end name the run. Taken over the id's 16 bytes, as migration 180
 * takes it (`sha256(run_id)`), never over its 32 hex characters: a digest of the text names no run.
 */
export const runDigestOf = (runId: string): string => createHash("sha256").update(Buffer.from(runId, "hex")).digest("hex");

/** `x-brain-run`'s value as the fetch answers it: the run's id and its execution. */
export const runHeaderValue = (runId: string, execution: number): string => `${runId}.${execution}`;

/** What a run method throws on a store that has no runs: they need the SQL store. */
export const noRunStore = (store: ThoughtStore): Error => new Error(`a run needs the SQL store; this brain runs the ${store.kind} store`);

/** `x-brain-run`'s value read: the run's id and its execution, or null for anything else. */
export function parseRunHeader(value: string): { runId: string; execution: number } | null {
  const m = RUN_HEADER_RE.exec(value);
  return m ? { runId: m[1], execution: Number(m[2]) } : null;
}

/**
 * Why a run's pair may not call now, or null when it may (SMD-5501, the ticket's "Refuse"). The key's plugin is
 * asked before anything of the run, so a key that is not the run's own is told only that, not whether the run is
 * open, past its deadline, superseded or its caller revoked. That an id names a run at all it is told, by its code
 * against NO_SUCH_RUN's; knowing an id needs its 128-bit secret.
 * - NO_SUCH_RUN: the id names no run, or a run closed;
 * - RUN_KEY_NO_PLUGIN: the `run` key's agent names no plugin in the registry (an operator's to set: SMD-5675);
 * - RUN_WRONG_PLUGIN: it names another plugin than the run's;
 * - RUN_PAST_DEADLINE: the run is open past its deadline;
 * - RUN_SUPERSEDED: a newer handle was made, so this execution is over;
 * - RUN_CALLER_REVOKED: the registry has revoked the run's caller's key, or banned its subject.
 */
export type RunRefusalCode = "NO_SUCH_RUN" | "RUN_KEY_NO_PLUGIN" | "RUN_WRONG_PLUGIN" | "RUN_PAST_DEADLINE" | "RUN_SUPERSEDED" | "RUN_CALLER_REVOKED";

export function runRefusalOf(standing: RunStanding | null, execution: number): RunRefusalCode | null {
  if (!standing) return "NO_SUCH_RUN";
  if (standing.keyPlugin === null) return "RUN_KEY_NO_PLUGIN";
  if (standing.keyPlugin !== standing.plugin) return "RUN_WRONG_PLUGIN";
  if (!standing.open) return "NO_SUCH_RUN";
  if (!standing.withinDeadline) return "RUN_PAST_DEADLINE";
  if (standing.handlesMade !== execution) return "RUN_SUPERSEDED";
  if (standing.callerRevoked) return "RUN_CALLER_REVOKED";
  return null;
}

/**
 * An operation's or a hook's declaration as an enabled plugin declares it now: its scope and the calls it lists (a
 * hook's scope is capture, "A webhook"). Null for a plugin not enabled or a name it does not declare. A task
 * declares nothing yet (the record's step 4), so it has none.
 */
export function declarationOf(plugins: readonly LoadedPlugin[], plugin: string, kind: "operation" | "hook" | "task", name: string): Declaration | null {
  const pl = plugins.find((p) => p.name === plugin);
  if (!pl) return null;
  if (kind === "operation") {
    const op = pl.operations.find((o) => o.key === name);
    return op ? { scope: op.scope, calls: op.calls } : null;
  }
  if (kind === "hook") {
    const hook = pl.hooks.find((h) => h.name === name);
    return hook ? { scope: "capture", calls: hook.calls } : null;
  }
  return null;
}

/**
 * The declaration a run's row names, as the enabled plugins declare it now (declarationOf). Null when the plugin is
 * no longer enabled or no longer declares it: such a run calls nothing. A task's run, which only the coordinator will
 * open (SMD-5504), lists no call yet: its scope is its row's.
 */
export function runDeclaration(plugins: readonly LoadedPlugin[], standing: Pick<RunStanding, "plugin" | "declarationKind" | "declaration" | "bound">): Declaration | null {
  if (standing.declarationKind === "task") return plugins.some((p) => p.name === standing.plugin) ? { scope: standing.bound, calls: [] } : null;
  return declarationOf(plugins, standing.plugin, standing.declarationKind, standing.declaration);
}

/**
 * The run's bound for its next call: its row's scope (the caller's intersected with the declaration's when it
 * opened) intersected with the declaration's scope now, and the calls its declaration lists now (boundOf). So a
 * declaration narrowed since narrows the run, in its scope and its calls; one widened past the run's scope gives no
 * bound, and the run calls nothing more (review pass 1).
 */
export function runBound(standing: Pick<RunStanding, "bound">, declared: Declaration): Bound | null {
  return boundOf({ scope: standing.bound }, declared);
}

/**
 * The principal a run's pair acts as (docs/brain-coordinator.md, "Identity"): the run's caller as the subject, its
 * scope the run's bound for this call (runBound: its row's, narrowed by its declaration now), `act` the `run` key that
 * presented the run, and `run` the run's digest. A hook's or a task's service principal holds no key, so its digest
 * is empty, as hookPrincipal's is.
 */
export function runPrincipal(standing: RunStanding, bound: Bound, runKey: Principal, runId: string): Principal {
  return {
    name: standing.callerName,
    scope: bound.scope,
    keyHash: standing.callerKeyHash ?? "",
    ...(standing.callerAgentId ? { agentId: standing.callerAgentId } : {}),
    act: { name: runKey.name, ...(runKey.agentId ? { agentId: runKey.agentId } : {}) },
    run: runDigestOf(runId),
  };
}

/** What openRun needs: the caller the REST core checked, the enabled plugins, the declaration it runs, and the run's input. */
export type RunOpening = {
  caller: Principal;
  /** The enabled plugins, whose declaration of the run's operation or hook bounds it: never one the opener hands in. */
  plugins: readonly LoadedPlugin[];
  plugin: string;
  declarationKind: "operation" | "hook";
  declaration: string;
  class: "live" | "background";
  deadlineSeconds: number;
  input: unknown;
};

/**
 * An opened run: its id, its first handle, and its deadline by the database's clock. Both secrets are shown this
 * once. `runDigest` is the id's digest (runDigestOf), for the calls that name a run without its secret: closeRun,
 * newRunHandle, and the coordinator's report.
 */
export type OpenedRun = { runId: string; runDigest: string; handle: string } & RunOpened;

/**
 * Opens a run of an operation or a hook (SMD-5501's Work 1): its bound is the caller's scope intersected with the
 * declaration's as the enabled plugin declares it (boundOf, the one a handler's ctx.call is held to), never a
 * declaration the opener hands in (review pass 1). Its id and first handle are minted here, 128 random bits each,
 * and kept in the brain as digests but for the id in the input's row (row 16). Throws on a declaration no enabled
 * plugin has, a caller whose key does not cover it, a service's scope, or a deadline out of range: the REST core
 * refuses those before it opens a run, so a throw here is a caller's bug, never an answer. Migration 180's guards
 * refuse the rest. A task's run is opened at the coordinator's asking (SMD-5504), its caller the task's service
 * principal.
 */
export async function openRun(store: ThoughtStore, o: RunOpening): Promise<OpenedRun> {
  if (!store.openRun) throw noRunStore(store);
  if (!isClientScope(o.caller.scope)) throw new Error(`a run's caller holds a caller's scope, not ${o.caller.scope}`);
  if (o.caller.run !== undefined) throw new Error("a run's pair opens no run of its own: a child run is SMD-5506's");
  const declared = declarationOf(o.plugins, o.plugin, o.declarationKind, o.declaration);
  if (!declared) throw new Error(`no enabled plugin declares ${o.plugin}'s ${o.declarationKind} ${o.declaration}`);
  const bound = boundOf(o.caller, declared);
  if (!bound) throw new Error(`${o.caller.name}'s ${o.caller.scope} key does not cover ${o.plugin}'s ${o.declaration}, which needs ${declared.scope}`);
  if (!(Number.isFinite(o.deadlineSeconds) && o.deadlineSeconds > 0 && o.deadlineSeconds <= RUN_DEADLINE_MAX_S)) {
    throw new Error(`a run's deadline is more than 0 and at most ${RUN_DEADLINE_MAX_S} seconds away, not ${o.deadlineSeconds}`);
  }
  const runId = mintRunSecret();
  const handle = mintRunSecret();
  const keyed = o.caller.keyHash !== "";
  const opened = await store.openRun({
    runId,
    handle,
    caller: {
      name: o.caller.name,
      scope: o.caller.scope,
      keyHash: keyed ? o.caller.keyHash : null,
      agentId: o.caller.agentId ?? null,
      actName: o.caller.act?.name ?? null,
      actAgentId: o.caller.act?.agentId ?? null,
    },
    plugin: o.plugin,
    declarationKind: o.declarationKind,
    declaration: o.declaration,
    bound: bound.scope,
    class: o.class,
    deadlineSeconds: o.deadlineSeconds,
    input: o.input,
  });
  return { runId, runDigest: runDigestOf(runId), handle, ...opened };
}

/** The sha256 of a run's id (of its 16 bytes: runDigestOf) as 64 lower-case hex digits: how a close, a new handle and a reported end name a run, none of which needs its bearer secret. */
export const RUN_DIGEST_RE = /^[0-9a-f]{64}$/;

/** A failure's or a refusal's code as a run's row keeps one (migration 180's CHECK): upper-case words joined by underscores, at most 64 characters. */
export const RUN_FAILURE_CODE_RE = /^(?=.{1,64}$)[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

/** The most characters of a failing node's name a run's row keeps (migration 180's CHECK). */
export const RUN_FAILURE_NODE_MAX = 128;

/** The code of a run closed past its deadline by the sweep, or by a reported end that found it so: nothing else had closed it. */
export const RUN_SWEPT_CODE = "DEADLINE_PASSED";

/**
 * The longest a close, a new handle or a reported end waits for its run's rows, and so for the calls held on the
 * run, in milliseconds, unless its caller names another. It is counted from the call, for both rows together, the
 * time queued for a connection included. A call held past it leaves the run as it was
 * (`held`): the caller asks again, and the sweep closes a run past its deadline once its last call ends.
 */
export const RUN_CLOSE_WAIT_MS = 5_000;

/** A failing node's name as a run's row keeps one: not empty, trimmed, at most RUN_FAILURE_NODE_MAX characters, well-formed text, no control character. */
export function isRunFailureNode(name: string): boolean {
  // Characters as Postgres counts them (code points). No C0 or C1 control and no white space at either end: at least
  // what 180's CHECK refuses (its `[[:cntrl:]]` and btrim), which stays the last word.
  // Well-formed, too: a lone surrogate is no text Postgres takes.
  const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  return name !== "" && name === name.trim() && !loneSurrogate.test(name) && [...name].length <= RUN_FAILURE_NODE_MAX && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}

/** How a run ended, as closeRun takes it: its state, and on an end that did not succeed a code and the failing node's name. */
export type RunOutcome = {
  state: RunEndState;
  /** A refusal's code (a refused close needs one), or a failure's; never with `succeeded`. */
  code?: string;
  /** The failing node's name, where n8n's answer gives one: with `failed` or `outcome_unknown` alone. */
  node?: string;
  /** Whether the close also records the coordinator's report of n8n's end. */
  ended?: boolean;
};

const assertRunDigest = (runDigest: string): void => {
  if (!RUN_DIGEST_RE.test(runDigest)) throw new Error("a run is named here by the sha256 of its id, 64 lower-case hex digits (runDigestOf)");
};

/**
 * Closes a run (SMD-5501's Work 5): the REST core's alone to call, with the run's state and, on an end that did not
 * succeed, a code and the failing node's name. Migration 180 deletes the run's input in the same statement, and
 * lets a run close once: a close of a closed run answers `already`, with the state it holds. The close waits for
 * every call the REST core accepted for the run (row 16's third invariant), at most `waitMs`; past that the run is
 * left open and the answer is `held`, for the caller to ask again or leave to the sweep. An outcome of `unavailable`
 * (nothing ran) for a run whose handle was spent closes it `outcome_unknown` (row 16's first invariant: a caller is
 * told to retry only when no handle was spent), so the answer's `state` is what the caller may be told. Throws on an
 * outcome migration 180's CHECKs would refuse (a code on a success, none on a refusal, a node's name on a state that
 * holds none, either out of shape): a caller's bug, never an answer.
 */
export async function closeRun(store: ThoughtStore, runDigest: string, outcome: RunOutcome, opts: { waitMs?: number } = {}): Promise<RunClosed> {
  if (!store.closeRun) throw noRunStore(store);
  assertRunDigest(runDigest);
  if (outcome.code !== undefined && !RUN_FAILURE_CODE_RE.test(outcome.code)) throw new Error("a run's failure code is upper-case words joined by underscores, at most 64 characters");
  if (outcome.state === "succeeded" && outcome.code !== undefined) throw new Error("a run that succeeded closes with no code");
  if (outcome.state === "refused" && outcome.code === undefined) throw new Error("a refused run closes with its refusal's code");
  if (outcome.node !== undefined && !(outcome.state === "failed" || outcome.state === "outcome_unknown")) throw new Error(`a failing node's name goes with a failed or an unknown outcome, not ${outcome.state}`);
  if (outcome.node !== undefined && !isRunFailureNode(outcome.node)) throw new Error(`a failing node's name is not empty, trimmed, at most ${RUN_FAILURE_NODE_MAX} characters, well-formed text, and holds no control character`);
  return store.closeRun(runDigest, { state: outcome.state, failureCode: outcome.code ?? null, failureNode: outcome.node ?? null, ended: outcome.ended === true, waitMs: opts.waitMs ?? RUN_CLOSE_WAIT_MS });
}

/** A new handle made: the handle, shown this once, the execution it begins, and whether the handle it replaced had been spent; or why none was made. */
export type NewRunHandle =
  | { status: "ok"; handle: string; execution: number; spentBefore: boolean }
  | { status: "no_run" | "closed" | "past_deadline" | "spent" | "held" };

/**
 * A new handle for a run's next execution: a retry's (docs/brain-coordinator.md, "Failure and limits"). Minted here,
 * 128 random bits, and kept as its digest alone; it replaces the run's last handle, spent or not, and ends the
 * execution that handle began: every call of it is refused from then on (RUN_SUPERSEDED), and making the handle
 * waits for those already begun (at most `waitMs`, then `held`), so two executions of one run never both act (row
 * 16's second invariant). `whenSpent: "refuse"` makes none for a run whose last handle was spent: something ran, and
 * the coordinator retries that only for a declaration marked idempotent (`"replace"`). Which it passes, and the
 * route it asks through, are SMD-5504's.
 */
export async function newRunHandle(store: ThoughtStore, runDigest: string, opts: { whenSpent: "replace" | "refuse"; waitMs?: number }): Promise<NewRunHandle> {
  if (!store.newRunHandle) throw noRunStore(store);
  assertRunDigest(runDigest);
  const handle = mintRunSecret();
  const made = await store.newRunHandle(runDigest, handle, { whenSpent: opts.whenSpent, waitMs: opts.waitMs ?? RUN_CLOSE_WAIT_MS });
  return made.status === "ok" ? { ...made, handle } : made;
}

/**
 * Records the coordinator's report that n8n ended an execution of a run (SMD-5501's Work 5), with the failing
 * node's name where n8n's answer gave one. The REST core stays the one closer: a report on a closed run adds the
 * end's time and, once, the node's name where the run's state takes one, and changes nothing else; on an open run
 * inside its deadline it records the end's time alone. A report that finds its run open past its deadline closes it
 * as the sweep would (RUN_SWEPT_CODE; `unavailable` if no handle was spent, else `outcome_unknown`), the end in the
 * close: migration 180 lets such a run only be closed. Throws on a node's name out of shape, which the route refuses first.
 */
export async function recordRunEnd(store: ThoughtStore, runDigest: string, opts: { node?: string; waitMs?: number } = {}): Promise<RunEndRecorded> {
  if (!store.recordRunEnd) throw noRunStore(store);
  assertRunDigest(runDigest);
  if (opts.node !== undefined && !isRunFailureNode(opts.node)) throw new Error(`a failing node's name is not empty, trimmed, at most ${RUN_FAILURE_NODE_MAX} characters, well-formed text, and holds no control character`);
  return store.recordRunEnd(runDigest, { node: opts.node ?? null, pastDeadlineCode: RUN_SWEPT_CODE, waitMs: opts.waitMs ?? RUN_CLOSE_WAIT_MS });
}
