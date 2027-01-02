// The transport-free core (SMD-2283): every tool's logic as a function of a
// principal and a typed input, bound once to the context a server builds. The
// MCP registration in ../index.ts validates (the SDK runs SPECS' zod), calls an
// operation and renders its answer; the REST core (SMD-2284) will call the
// same operations and answer JSON — one gateway, not two (SMD-1931).

import { createContext, type CoreDeps, type Ctx } from "./context.ts";
import * as reads from "./reads.ts";
import * as writes from "./writes.ts";
import * as mentions from "./mentions.ts";
import * as workers from "./workers.ts";
import * as mend from "./mend.ts";
import * as runSweep from "./run-sweep.ts";
import * as claims from "./claims.ts";
import * as neighbours from "./neighbours.ts";
import * as listen from "./listen.ts";
import * as priority from "./priority.ts";
import * as weights from "./weights.ts";
import * as findings from "./findings.ts";
import * as threads from "./threads.ts";
import * as relations from "./relations.ts";
import * as graph from "./graph.ts";
import * as items from "./items.ts";
import * as deliverables from "./deliverables.ts";
import * as approvals from "./approvals.ts";
import * as textProvenance from "./text-provenance.ts";
import * as validityRead from "./validity.ts";
import * as revalidateRead from "./revalidate.ts";
import * as supportRead from "./support.ts";
import * as upstreamsOps from "./upstreams.ts";
import * as impactRead from "./impact.ts";
import * as agendaRead from "./agenda.ts";
import * as reviewRead from "./review.ts";
import * as planRead from "./plan.ts";
import { pluginChat, type ModelAnswer, type ModelCaller, type ModelRequest } from "./model.ts";
import { PROBE_WORD, startProviderReprobe } from "../provider-health.ts";
import { mayLeaveBox } from "../egress.ts";
import { resolveJevConfig } from "../jev.ts";
import type { LatestListenOrder, PluginSql, RunCaller, RunClosed, RunEndRecorded, RunFetch, RunStanding } from "../store.ts";
import * as runs from "./runs.ts";
import { PLUGINS } from "../../plugins/registry.ts";

export type { CoreDeps, CoreEnv, Ctx } from "./context.ts";
export type { Outcome, Refusal, RefusalCode, Failure } from "./refusal.ts";
export { failure } from "./refusal.ts";
export { SPECS, type Input, type ToolSpec } from "./schemas.ts";
export { CALLS, pathFields, type Call, type CallOptions, type CoreAnswer } from "./calls.ts";
export { enabledHooks, hookSecrets, loadPlugins, runHook, runOperation, type LoadedHook, type LoadedOp, type LoadedPlugin } from "./plugins.ts";
/** A run's pair as the REST core reads it (SMD-5501): its value's form, why it may not act now, its declaration, bound and principal. */
export { isRunFailureNode, parseRunHeader, runBound, runDeclaration, runDigestOf, runHeaderValue, runPrincipal, runRefusalOf, RUN_CLOSE_WAIT_MS, RUN_DIGEST_RE, RUN_END_PATH, RUN_FAILURE_CODE_RE, RUN_FAILURE_NODE_MAX, RUN_SECRET_RE, RUN_SWEPT_CODE, type RunOutcome, type RunRefusalCode } from "./runs.ts";
export { boundAllows, type Bound } from "./bound.ts";
/** How long a keyed /health takes at most, the registry's word on its key included: either server's (SMD-2287). */
export { HEALTH_DEADLINE_MS } from "./reads.ts";
/** The REST core runs each request asLive, so its model calls count live (SMD-3379 PR 2a, model-call.ts). */
export { asLive } from "../model-call.ts";
/** Background calls held to OB1_BACKGROUND_SLOTS' share, the api's hook among the brain's processes' (SMD-3379 PR 2b-1, slots.ts). */
export { installBackgroundSlots } from "../slots.ts";
export { mendIntervalFrom, newMendState, type MendState } from "./mend.ts";
export { DEFAULT_RUN_RETENTION_DAYS, MAX_RUN_RETENTION_DAYS, RUN_SWEEP_INTERVAL_S, runRetentionFrom, type RunSweepTick } from "./run-sweep.ts";
export { reprobeIntervalFrom } from "../provider-health.ts";

/**
 * Plugins whose name reserves no label (SMD-5384, the maintainer's call, 2026-12-16): the example plugin is a template,
 * writes no label of its own (its hook captures under `example-hook`), and its name is a word any client may use as a
 * source or a key.
 */
const LABEL_FREE_PLUGINS: ReadonlySet<string> = new Set<string>(["example"]);

/** The operations, each taking the caller's principal and the tool's typed input. */
export function createCore(deps: CoreDeps) {
  // The tree's plugins own their labels (SMD-5384), whether or not this brain runs them, but for LABEL_FREE_PLUGINS.
  const pluginNames = deps.pluginNames ?? PLUGINS.map((p) => p.name).filter((name) => !LABEL_FREE_PLUGINS.has(name));
  const ctx: Ctx = createContext({ ...deps, pluginNames });
  return {
    search: bind(ctx, reads.search),
    fetch: bind(ctx, reads.fetchThought),
    searchThoughts: bind(ctx, reads.searchThoughts),
    searchThoughtsKeyword: bind(ctx, reads.searchThoughtsKeyword),
    listThoughts: bind(ctx, reads.listThoughts),
    listSupersessionProposals: bind(ctx, reads.listSupersessionProposals),
    listSettledParts: bind(ctx, reads.listSettledParts),
    thoughtStats: bind(ctx, reads.thoughtStats),
    thoughtChanges: bind(ctx, reads.thoughtChanges),
    listThoughtIds: bind(ctx, reads.listThoughtIds),
    listLoggedSearches: bind(ctx, reads.listLoggedSearches),
    workerStatus: bind(ctx, reads.workerStatus),
    taskStatus: bind(ctx, reads.taskStatus),
    brainInfo: reads.brainInfoReader(ctx),
    jobStatus: bind(ctx, reads.jobStatus),
    scanThoughts: bind(ctx, reads.scanThoughts),
    capture: bind(ctx, writes.capture),
    updateThought: bind(ctx, writes.updateThought),
    deleteThought: bind(ctx, writes.deleteThought),
    forgetThought: bind(ctx, writes.forgetThought),
    resetCaptureStamp: bind(ctx, writes.resetCaptureStamp),
    appendThoughtEvidence: bind(ctx, writes.appendThoughtEvidence),
    recordThoughtMentions: bind(ctx, mentions.recordThoughtMentions),
    reviewSupersessionProposal: bind(ctx, writes.reviewSupersessionProposal),
    reviewSettledPart: bind(ctx, writes.reviewSettledPart),
    retryFailed: bind(ctx, workers.retryFailed),
    releaseStaleLeases: bind(ctx, workers.releaseStaleLeases),
    runWorker: bind(ctx, workers.runWorker),
    claimWork: bind(ctx, claims.claimWork),
    renewClaim: bind(ctx, claims.renewClaim),
    releaseClaim: bind(ctx, claims.releaseClaim),
    listClaims: bind(ctx, claims.listClaims),
    claimedNeighbours: bind(ctx, neighbours.claimedNeighbours),
    setClaimWaiting: bind(ctx, claims.setClaimWaiting),
    reviewList: bind(ctx, reviewRead.reviewList),
    setWorkClaimCap: bind(ctx, claims.setWorkClaimCap),
    releaseHolderClaims: bind(ctx, claims.releaseHolderClaims),
    endListenStreams: bind(ctx, listen.endListenStreams),
    thread: bind(ctx, threads.thread),
    setSubjectRepo: bind(ctx, threads.setSubjectRepo),
    relations: bind(ctx, relations.relations),
    thoughtEntities: bind(ctx, graph.thoughtEntities),
    entity: bind(ctx, graph.entity),
    listEntities: bind(ctx, graph.listEntities),
    entityCounts: bind(ctx, graph.entityCounts),
    entityPath: bind(ctx, graph.entityPath),
    setPriority: bind(ctx, priority.setPriority),
    clearPriority: bind(ctx, priority.clearPriority),
    priorityHistory: bind(ctx, priority.priorityHistory),
    setPriorityWeights: bind(ctx, weights.setPriorityWeights),
    listPriorityFindings: bind(ctx, findings.listPriorityFindings),
    reviewPriorityFinding: bind(ctx, findings.reviewPriorityFinding),
    openItem: bind(ctx, items.openItem),
    updateItem: bind(ctx, items.updateItem),
    setItemStatus: bind(ctx, items.setItemStatus),
    proposeItemClose: bind(ctx, items.proposeItemClose),
    decideItemClose: bind(ctx, items.decideItemClose),
    itemHistory: bind(ctx, items.itemHistory),
    listItems: bind(ctx, items.listItems),
    captureDeliverable: bind(ctx, deliverables.captureDeliverable),
    verifyDeliverable: bind(ctx, deliverables.verifyDeliverable),
    deliverableHistory: bind(ctx, deliverables.deliverableHistory),
    approveTicket: bind(ctx, approvals.approveTicket),
    withdrawTicketApproval: bind(ctx, approvals.withdrawTicketApproval),
    ticketApprovals: bind(ctx, approvals.ticketApprovals),
    recordTicketText: bind(ctx, textProvenance.recordTicketText),
    withdrawTicketText: bind(ctx, textProvenance.withdrawTicketText),
    ticketTextProvenance: bind(ctx, textProvenance.ticketTextProvenance),
    validity: bind(ctx, validityRead.validity),
    revalidate: bind(ctx, revalidateRead.revalidate),
    thoughtSupport: bind(ctx, supportRead.thoughtSupport),
    thoughtDependents: bind(ctx, supportRead.thoughtDependents),
    thoughtUpstreams: bind(ctx, upstreamsOps.thoughtUpstreams),
    withdrawUpstream: bind(ctx, upstreamsOps.withdrawUpstream),
    thoughtImpact: bind(ctx, impactRead.thoughtImpact),
    agenda: bind(ctx, agendaRead.agenda),
    planContext: bind(ctx, planRead.planContext),
    /**
     * A plugin's own tables (SMD-2310): a transaction as its role, in its
     * schema (store-sql.ts's pluginTx). A store without one (a suite's fake)
     * says so when a plugin asks.
     */
    pluginTx: async <T>(plugin: string, fn: (sql: PluginSql) => Promise<T>): Promise<T> => {
      const store = await ctx.store();
      if (!store.pluginTx) throw new Error(`a plugin's tables need the SQL store; this brain runs the ${store.kind} store`);
      return store.pluginTx(plugin, fn);
    },
    /**
     * A plugin handler's model call (SMD-2690 PR 3a, core/model.ts): one chat
     * call through the brain's own provider path and egress gate, made as the
     * caller's key for the plugin. ctx.model.chat is this, bound to its call.
     */
    pluginChat: (who: ModelCaller, req: ModelRequest): Promise<ModelAnswer> => pluginChat(ctx.embedConfig(), who, req),
    /**
     * The trust a capture by this key, declaring `declared`, is stamped with
     * (SMD-2690 PR 4): the store's trustCeiling, the database's own rule.
     * ctx.caller.trust is this, bound to its caller. A store without it (a
     * suite's fake) says so when a plugin asks.
     */
    trustOf: async (who: { agentId?: string; name: string }, declared: string | null): Promise<string | null> => {
      const store = await ctx.store();
      if (!store.trustCeiling) throw new Error(`a key's trust needs the SQL store; this brain runs the ${store.kind} store`);
      return store.trustCeiling(who.agentId ?? null, who.name, declared);
    },
    /**
     * The kind the registry gives this caller by its agent id alone, as the
     * operator-only writes read it (SMD-3982): null with no agent id (a name
     * lends no kind, SMD-2608), or none classified. ctx.caller.kind is this.
     */
    kindOf: async (who: { agentId?: string }): Promise<string | null> => {
      if (!who.agentId) return null;
      const store = await ctx.store();
      if (!store.registryKind) throw new Error(`a key's kind needs the SQL store; this brain runs the ${store.kind} store`);
      return store.registryKind(who.agentId);
    },
    /**
     * The latest order an operator made to end each of these names' listen streams, for the names that have one
     * (SMD-4493 PR 3a): the store's latestListenOrders, for the route that answers whether callers stand. No
     * operation: no caller's key reaches it, and the route is the forwarder's alone. A throw is orders that could
     * not be read, and what that means is the route's to say.
     */
    latestListenOrders: async (names: readonly string[]): Promise<LatestListenOrder[]> => (await ctx.store()).latestListenOrders(names),
    /**
     * Runs (SMD-5501, core/runs.ts): open one, fetch its input by a handle, read what it is now, make a call with
     * its row held, close it, make a retry's handle, and record the coordinator's report of an end. No operation: no
     * caller's key reaches them. The REST core alone serves the fetch and the report and resolves a run's pair; the
     * operation kind that opens and closes a run is SMD-5503's, and the route a retry's handle is asked through,
     * SMD-5504's; a suite calls them itself.
     */
    runs: {
      open: async (o: runs.RunOpening): Promise<runs.OpenedRun> => runs.openRun(await ctx.store(), o),
      fetchInput: async (handle: string, runKeyHash: string, callerStands?: (caller: RunCaller) => boolean): Promise<RunFetch> => {
        const store = await ctx.store();
        if (!store.fetchRunInput) throw runs.noRunStore(store);
        return store.fetchRunInput(handle, runKeyHash, callerStands);
      },
      standing: async (runId: string, runKeyHash: string): Promise<RunStanding | null> => {
        const store = await ctx.store();
        if (!store.runStanding) throw runs.noRunStore(store);
        return store.runStanding(runId, runKeyHash);
      },
      held: async <T>(runId: string, runKeyHash: string, fn: (standing: RunStanding | null) => Promise<T>): Promise<T> => {
        const store = await ctx.store();
        if (!store.withRunHeld) throw runs.noRunStore(store);
        return store.withRunHeld(runId, runKeyHash, fn);
      },
      close: async (runDigest: string, outcome: runs.RunOutcome, opts?: { waitMs?: number }): Promise<RunClosed> => runs.closeRun(await ctx.store(), runDigest, outcome, opts),
      newHandle: async (runDigest: string, opts: { whenSpent: "replace" | "refuse"; waitMs?: number }): Promise<runs.NewRunHandle> => runs.newRunHandle(await ctx.store(), runDigest, opts),
      recordEnd: async (runDigest: string, opts?: { node?: string; waitMs?: number }): Promise<RunEndRecorded> => runs.recordRunEnd(await ctx.store(), runDigest, opts),
    },
    /** The run sweep's loop (SMD-5501 PR 2, core/run-sweep.ts): the REST core starts one at boot, which closes the runs past their deadline that nothing else closed and deletes closed runs past OB1_RUN_RETENTION_DAYS. */
    startRunSweep: bind(ctx, runSweep.startRunSweep),
    /** One tick of it, for a suite. */
    sweepRunsOnce: bind(ctx, runSweep.sweepRunsOnce),
    /** The longest one capture's model calls may run under this brain's settings, in seconds: what a webhook's id lease is sized from (SMD-2768). */
    captureSeconds: (): number => writes.captureCallSeconds(ctx.embedConfig(), resolveJevConfig(ctx.env())),
    /** The vector mender's loop (SMD-2889): both servers start one at boot, under OB1_VECTOR_MEND_INTERVAL. */
    startVectorMender: bind(ctx, mend.startVectorMender),
    /** One tick of it, for a suite. */
    mendOnce: bind(ctx, mend.mendOnce),
    /**
     * The provider's re-probe loop (SMD-2890): both servers start one at boot,
     * under OB1_PROVIDER_REPROBE_INTERVAL. What it probes, when, and how each
     * outage ends is startProviderReprobe's; the call it may spend is made
     * here, the server's own embedding of PROBE_WORD as a query.
     */
    startProviderReprobe: (intervalS: number) => {
      // The probe's call is asked of the gate once, here, as the call itself
      // would be: refused (a probeable endpoint not declared local, under deny
      // with terms the word cannot meet), it is not made, and the state's
      // words say so (review pass 4: made and refused, it said nothing, and
      // the outage it was there to end stood).
      const cfg = ctx.embedConfig();
      const subject = { kind: "query" as const, content: PROBE_WORD };
      const callAllowed = mayLeaveBox(subject, cfg.embeddings, cfg.egress).allowed;
      const loop = startProviderReprobe(ctx.providerHealth, {
        endpoint: () => ctx.embedConfig().embeddings,
        intervalS,
        ...(callAllowed ? { call: () => ctx.embedder.getEmbedding(PROBE_WORD, subject, "query") } : {}),
      });
      ctx.reprobeS = loop.reprobeS;
      ctx.reprobeByCall = loop.byCall;
      return loop;
    },
    /** The provider's state, for a suite. */
    providerHealth: ctx.providerHealth,
  };
}

export type Core = ReturnType<typeof createCore>;

function bind<A extends unknown[], R>(ctx: Ctx, op: (ctx: Ctx, ...args: A) => R): (...args: A) => R {
  return (...args) => op(ctx, ...args);
}
