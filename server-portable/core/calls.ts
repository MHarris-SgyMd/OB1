// Which operation each tool name runs (SMD-2310): the one table from a name in
// the manifest to the core's function for it. The REST core's routes call
// through it (rest/routes.ts), and so does a plugin's ctx.call (plugins.ts) —
// one mapping, so a plugin calling `fetch` runs what GET /v1/thoughts/{id}
// runs.

import type { Principal } from "../auth.ts";
import type { ToolName } from "../tools.ts";
import { ok, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import type { createCore } from "./index.ts";

type Core = ReturnType<typeof createCore>;

/** What a call needs beyond the principal and the input: the stop's tracker, for an operation that starts detached work. */
export type CallOptions = { track?: <T>(run: () => Promise<T>) => Promise<T>; plugin?: string };

/** A tool's call: the core, the caller, the tool's parsed input. */
export type Call<K extends ToolName> = (core: Core, principal: Principal, input: Input<K>, opts: CallOptions) => Promise<Outcome<object>>;

// `satisfies`, not an annotation, so each row keeps its operation's own answer
// type for CoreAnswer below.
export const CALLS = {
  search: (c, p, i) => c.search(p, i),
  fetch: (c, p, i) => c.fetch(p, i),
  search_thoughts: (c, p, i) => c.searchThoughts(p, i),
  search_thoughts_keyword: (c, p, i) => c.searchThoughtsKeyword(p, i),
  list_thoughts: (c, p, i) => c.listThoughts(p, i),
  list_thought_ids: (c, p, i) => c.listThoughtIds(p, i),
  list_logged_searches: (c, p, i) => c.listLoggedSearches(p, i),
  list_supersession_proposals: (c, p, i) => c.listSupersessionProposals(p, i),
  list_settled_parts: (c, p, i) => c.listSettledParts(p, i),
  thought_stats: (c, p, i) => c.thoughtStats(p, i),
  thought_changes: (c, p, i) => c.thoughtChanges(p, i),
  worker_status: (c, p, i) => c.workerStatus(p, i),
  task_status: (c, p, i) => c.taskStatus(p, i),
  brain_info: async (c) => ok(await c.brainInfo("tool")),
  job_status: (c, p, i) => c.jobStatus(p, i),
  scan_thoughts: (c, p, i, o) => c.scanThoughts(p, i, { track: o.track }),
  // The plugin rides here too (SMD-5384): a plugin's name as a source, and its key prefix, are its own call's alone.
  capture_thought: (c, p, i, o) => c.capture(p, i, { plugin: o.plugin }),
  update_thought: (c, p, i, o) => c.updateThought(p, i, { plugin: o.plugin }),
  delete_thought: (c, p, i) => c.deleteThought(p, i),
  forget_thought: (c, p, i) => c.forgetThought(p, i),
  reset_capture_stamp: (c, p, i) => c.resetCaptureStamp(p, i),
  append_thought_evidence: (c, p, i) => c.appendThoughtEvidence(p, i),
  record_thought_mentions: (c, p, i) => c.recordThoughtMentions(p, i),
  review_supersession_proposal: (c, p, i) => c.reviewSupersessionProposal(p, i),
  review_settled_part: (c, p, i) => c.reviewSettledPart(p, i),
  retry_failed: (c, p, i) => c.retryFailed(p, i),
  release_stale_leases: (c, p, i) => c.releaseStaleLeases(p, i),
  run_worker: (c, p, i) => c.runWorker(p, i),
  claim_work: (c, p, i) => c.claimWork(p, i),
  renew_claim: (c, p, i) => c.renewClaim(p, i),
  release_claim: (c, p, i) => c.releaseClaim(p, i),
  list_claims: (c, p, i) => c.listClaims(p, i),
  claimed_neighbours: (c, p, i) => c.claimedNeighbours(p, i),
  set_claim_waiting: (c, p, i) => c.setClaimWaiting(p, i),
  review_list: (c, p, i) => c.reviewList(p, i),
  thread: (c, p, i) => c.thread(p, i),
  relations: (c, p, i) => c.relations(p, i),
  thought_entities: (c, p, i) => c.thoughtEntities(p, i),
  entity: (c, p, i) => c.entity(p, i),
  list_entities: (c, p, i) => c.listEntities(p, i),
  entity_counts: (c, p, i) => c.entityCounts(p, i),
  entity_path: (c, p, i) => c.entityPath(p, i),
  // The plugin rides here too: 117 lets a plugin's call state a priority on an item its row stands for (SMD-3665 PR 2).
  set_priority: (c, p, i, o) => c.setPriority(p, i, { plugin: o.plugin }),
  clear_priority: (c, p, i) => c.clearPriority(p, i),
  set_priority_weights: (c, p, i) => c.setPriorityWeights(p, i),
  set_work_claim_cap: (c, p, i) => c.setWorkClaimCap(p, i),
  set_subject_repo: (c, p, i) => c.setSubjectRepo(p, i),
  release_holder_claims: (c, p, i) => c.releaseHolderClaims(p, i),
  end_listen_streams: (c, p, i) => c.endListenStreams(p, i),
  priority_history: (c, p, i) => c.priorityHistory(p, i),
  list_priority_findings: (c, p, i) => c.listPriorityFindings(p, i),
  review_priority_finding: (c, p, i) => c.reviewPriorityFinding(p, i),
  // The plugin a ctx.call came through rides to 117's envelope (SMD-3665 PR 2): a plugin row's item is the plugin's.
  open_item: (c, p, i, o) => c.openItem(p, i, { plugin: o.plugin }),
  update_item: (c, p, i, o) => c.updateItem(p, i, { plugin: o.plugin }),
  set_item_status: (c, p, i, o) => c.setItemStatus(p, i, { plugin: o.plugin }),
  propose_item_close: (c, p, i, o) => c.proposeItemClose(p, i, { plugin: o.plugin }),
  decide_item_close: (c, p, i, o) => c.decideItemClose(p, i, { plugin: o.plugin }),
  item_history: (c, p, i) => c.itemHistory(p, i),
  capture_deliverable: (c, p, i) => c.captureDeliverable(p, i),
  verify_deliverable: (c, p, i) => c.verifyDeliverable(p, i),
  deliverable_history: (c, p, i) => c.deliverableHistory(p, i),
  approve_ticket: (c, p, i) => c.approveTicket(p, i),
  withdraw_ticket_approval: (c, p, i) => c.withdrawTicketApproval(p, i),
  ticket_approvals: (c, p, i) => c.ticketApprovals(p, i),
  record_ticket_text: (c, p, i) => c.recordTicketText(p, i),
  withdraw_ticket_text: (c, p, i) => c.withdrawTicketText(p, i),
  ticket_text_provenance: (c, p, i) => c.ticketTextProvenance(p, i),
  validity: (c, p, i) => c.validity(p, i),
  revalidate: (c, p, i) => c.revalidate(p, i),
  thought_support: (c, p, i) => c.thoughtSupport(p, i),
  thought_dependents: (c, p, i) => c.thoughtDependents(p, i),
  thought_upstreams: (c, p, i) => c.thoughtUpstreams(p, i),
  withdraw_upstream: (c, p, i) => c.withdrawUpstream(p, i),
  thought_impact: (c, p, i) => c.thoughtImpact(p, i),
  list_items: (c, p, i) => c.listItems(p, i),
  agenda: (c, p, i) => c.agenda(p, i),
  plan_context: (c, p, i) => c.planContext(p, i),
} satisfies { [K in ToolName]: Call<K> };

/** The `{field}` names a route's path fills, in order: a core route's (rest/routes.ts) or a plugin operation's. */
export const pathFields = (path: string): string[] => [...path.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);

/** What a core operation answers, by its tool name: its typed value or its refusal — what a plugin's `ctx.call` hands back. */
export type CoreAnswer<K extends ToolName> = Awaited<ReturnType<(typeof CALLS)[K]>>;
