// Runs (SMD-5501; docs/brain-coordinator.md, rows 6, 15 and 16, "Identity" and "What a run must hold"): the REST
// core opens each run of a plugin declaration as a workflow, keeps its input for one fetch per handle, and resolves
// a plugin's `run` key presented with an open run's id to that run's caller, bounded by the caller's scope, the
// declaration's and the calls it lists. The pair is a short-lived bearer credential the REST core issued, bounded by
// the run: that is what row 6 accepts in exchange for keeping every caller's own credential out of n8n. "Handle"
// names the one-time fetch secret alone.
//
// The tables and their rules are migration 180's (SMD-5500). Closing a run, a new handle for a retry and the sweep of
// runs nothing closes are SMD-5501's second PR; the operation kind that opens a run, SMD-5503's; the coordinator's
// dispatch, SMD-5504's.

import { createHash, randomBytes } from "node:crypto";
import type { Principal } from "../auth.ts";
import { isClientScope } from "../auth.ts";
import type { RunOpened, RunStanding, ThoughtStore } from "../store.ts";
import { boundOf, type Bound, type Declaration } from "./bound.ts";
import type { LoadedPlugin } from "./plugins.ts";

/** A run's id or a handle: 128 random bits, as 32 lower-case hex digits. */
export const RUN_SECRET_RE = /^[0-9a-f]{32}$/;

/**
 * What `x-brain-run` carries (the maintainer's choice of 2026-12-24): the run's id and, after a dot, the execution
 * the fetch answered, the run's count of handles at that fetch. A call whose execution is not the run's current
 * count is refused, so once a retry's new handle is made no call of an earlier execution begins (row 16). A call of
 * an earlier execution already begun goes on: a new handle writes the input's row alone, which takes no lock a held call holds. Whether
 * making one waits for those is SMD-5501's PR 2's (review pass 1).
 */
export const RUN_HEADER_RE = /^([0-9a-f]{32})\.([1-9][0-9]{0,8})$/;

/** The most seconds a run's deadline may be from its opening: a day. A run is a call's, a hook's or a task's, never a standing grant. */
export const RUN_DEADLINE_MAX_S = 86_400;

/** 128 random bits as 32 lower-case hex digits: a run's id, or a handle. */
export const mintRunSecret = (): string => randomBytes(16).toString("hex");

/** The sha256 of a run's id, in hex: what the run's row is keyed by, and what an audit row names (`actor_context.run`). */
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

/** An opened run: its id, its first handle, and its deadline by the database's clock. Both secrets are shown this once. */
export type OpenedRun = { runId: string; handle: string } & RunOpened;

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
  return { runId, handle, ...opened };
}
