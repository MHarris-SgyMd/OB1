// Where each operation lives on the REST core (SMD-2284): its method, its path
// and the status a success answers — one row per tool in the manifest
// (tools.ts), keyed by its name, so a tool added there without a route here,
// or a route for a tool the manifest lacks, is a compile error. The input is
// the tool's own zod schema (core/schemas.ts): a path's `{name}` fills the
// field of that name, a GET or DELETE reads the rest from the query string, a
// POST or PATCH from the JSON body. Free text a search runs on travels in a
// body, so it never sits in a URL a log or a proxy may keep.

import type { ToolName } from "../tools.ts";
import { CALLS, type Call } from "../core/index.ts";
import type { RefusalCode } from "../core/refusal.ts";

export type { CallOptions } from "../core/index.ts";

/**
 * The HTTP status each refusal answers with — one per code, so a new refusal
 * does not compile until it has one. 400 a shape the caller can fix, 403 a
 * rule the caller may not pass, 404 nothing there, 409 the state changed or
 * conflicts, 422 a reference to nothing or a refusal the store named that
 * this server does not know (REFUSED), 501 a mode not built, 503 retry —
 * with Retry-After when the refusal is retryable, without it when the server waits
 * on an operator (CLAIM_UNATTRIBUTED's and PRIORITY_UNATTRIBUTED's set-up causes,
 * and EMBEDDING_PROVIDER_ERROR's provider answering an error: its key, its model,
 * its address, a gateway's body, or a setting it will not take).
 */
export const REFUSAL_STATUS: Record<RefusalCode, 400 | 403 | 404 | 409 | 422 | 501 | 503> = {
  NOT_FOUND: 404,
  REFUSED_FILTER: 400,
  REFUSED_EGRESS: 403,
  REFUSED_SINCE: 400,
  REFUSED_CURSOR: 400,
  REFUSED_THREAD_INPUT: 400,
  ENTITY_NOT_FOUND: 404,
  EMBEDDING_PROVIDER_UNAVAILABLE: 503,
  EMBEDDING_PROVIDER_ERROR: 503,
  REFUSED_SUPERSEDES_SHAPE: 400,
  REFUSED_DERIVED_FROM_SHAPE: 400,
  REFUSED_METADATA_SHAPE: 400,
  REFUSED_CLIENT_KEY_SHAPE: 400,
  REFUSED_CLIENT_KEY_SCOPE: 403,
  REFUSED_SUPPORT_SCOPE: 403,
  REFUSED_UPSTREAMS_SCOPE: 403,
  REFUSED_UPSTREAM_NOT_YOURS: 403,
  REFUSED_DERIVED_VERSIONS: 400,
  REFUSED_INPUT: 400,
  REFUSED_SOURCE_RESERVED: 400,
  SUPERSEDES_UNJUDGED: 503,
  REFUSED_SUPERSEDES_UNKNOWN: 422,
  DERIVED_FROM_MISSING: 422,
  UNGROUNDED: 422,
  REFUSED_CITES_SHAPE: 400,
  CITES_MISSING: 422,
  REFUSED_GROUNDING_SCOPE: 403,
  REFUSED_WINDOW_ORDER: 422,
  REFUSED_WINDOW_TIME: 422,
  REFUSED_NOTHING_TO_UPDATE: 400,
  REFUSED_STALE_READ: 409,
  REFUSED_DUPLICATE_CONTENT: 409,
  REFUSED_WOULD_CYCLE: 409,
  REFUSED_CITED: 409,
  REFUSED_CONFIRM: 400,
  FORGOTTEN: 409,
  REPLAYING: 503,
  REFUSED: 422,
  REFUSED_NOT_OPERATOR: 403,
  REFUSED_NOT_CAPTURE_STAMP: 409,
  REFUSED_THOUGHT_EVIDENCE: 409,
  THOUGHT_EVIDENCE_BUSY: 503,
  REFUSED_MENTION: 400,
  THOUGHT_MENTIONS_BUSY: 503,
  WORK_CLAIMED: 409,
  CLAIM_LIMIT: 409,
  CLAIM_NOT_FOUND: 404,
  CLAIM_NOT_YOURS: 403,
  CLAIM_RELEASED: 409,
  REFUSED_CLAIM_INPUT: 400,
  REFUSED_CLAIM_KEY: 403,
  CLAIM_UNATTRIBUTED: 503,
  CLAIM_CAP_UNATTRIBUTED: 503,
  SUBJECT_REPO_UNATTRIBUTED: 503,
  SUBJECT_REPO_TOO_MANY_KEYS: 409,
  REFUSED_SUBJECT_REPO_INPUT: 400,
  RELEASE_HOLDER_UNATTRIBUTED: 503,
  LISTEN_ORDER_UNATTRIBUTED: 503,
  LOGGED_SEARCHES_UNATTRIBUTED: 503,
  LISTEN_ORDER_TOO_SOON: 409,
  ITEM_NOT_FOUND: 404,
  ITEM_NOT_YOURS: 403,
  REFUSED_PRIORITY_INPUT: 400,
  READ_ONLY_KEY: 403,
  PRIORITY_UNATTRIBUTED: 503,
  REFUSED_ITEM_INPUT: 400,
  ITEM_UNATTRIBUTED: 503,
  ITEM_UNOWNABLE: 403,
  ORIGIN_NOT_FOUND: 404,
  EVIDENCE_NOT_FOUND: 404,
  ITEM_SETTLED: 409,
  PROPOSAL_NOT_FOUND: 404,
  PROPOSAL_DECIDED: 409,
  PROPOSAL_YOURS: 403,
  CONFIRM_NOT_YOURS: 403,
  WRITE_SCOPE_REQUIRED: 403,
  SPEC_NOT_FOUND: 422,
  SPEC_IS_SELF: 409,
  ALREADY_A_DELIVERABLE: 409,
  OUTPUT_EXISTS: 409,
  NOT_A_DELIVERABLE: 404,
  ILLEGAL_TRANSITION: 409,
  VERIFY_NOT_YOURS: 403,
  APPROVAL_UNATTRIBUTED: 503,
  REFUSED_NOT_A_DECIDER: 403,
  REFUSED_NO_ACTIVE_KEY: 403,
  APPROVAL_NO_BOARD_COPY: 422,
  APPROVAL_TEXT_DIFFERS: 409,
  REFUSED_APPROVAL_INPUT: 400,
  REFUSED_UNTRUSTED_TEXT: 403,
  REFUSED_AGENT_DECIDER_RULE: 403,
  PROVENANCE_UNATTRIBUTED: 503,
  PROVENANCE_NO_BOARD_COPY: 422,
  REFUSED_PROVENANCE_INPUT: 400,
  CLAIMS_UNREADABLE: 503,
  ORDER_UNAVAILABLE: 503,
  REFUSED_WEIGHTS: 400,
  REFUSED_FINDING_INPUT: 400,
  REFUSED_FINDING_DECISION: 409,
  REFUSED_EDITED_SINCE: 409,
  REFUSED_LINEAGE_PAIR: 409,
  REFUSED_WRITER: 409,
  REFUSED_REVIEW_ARGUMENT: 400,
  REFUSED_DIRECTION_REQUIRED: 400,
  REFUSED_ALREADY_ACCEPTED: 409,
  REFUSED_ALREADY_SUPERSEDES: 409,
  REFUSED_PROPOSAL_WOULD_CYCLE: 409,
  REFUSED_SUPERSEDED_GONE: 422,
  REFUSED_PART_STALE_READ: 409,
  REFUSED_PART_ALREADY_DECIDED: 409,
  REFUSED_PART_WRITER: 409,
  REFUSED_EMPTY_WORK_TYPE: 400,
  REFUSED_LIVE_LEASE_NEEDS_WORKER: 400,
  RUN_WORKER_DRAIN_NOT_AVAILABLE: 501,
};

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export type Route<K extends ToolName> = {
  method: Method;
  /** OpenAPI's path form: `{field}` names an input field filled from the path. */
  path: string;
  /** The status a success answers: 200, a creation 201, a job accepted 202. */
  ok: 200 | 201 | 202;
  /**
   * What a fault the operation throws answers as, when it is not FAILED:
   * capture's is the transient the session hook keeps and retries
   * (SMD-1978), as the MCP tool says it.
   */
  fault?: "STORE_UNAVAILABLE";
  /** The operation the route calls — the MCP tool's own, from core/calls.ts. */
  call: Call<K>;
};

export const ROUTES: { [K in ToolName]: Route<K> } = {
  // ChatGPT's compatibility shapes, beside the brain's own search and fetch.
  search: { method: "POST", path: "/v1/search/compat", ok: 200, call: CALLS.search },
  fetch: { method: "GET", path: "/v1/thoughts/{id}", ok: 200, call: CALLS.fetch },
  search_thoughts: { method: "POST", path: "/v1/search", ok: 200, call: CALLS.search_thoughts },
  search_thoughts_keyword: { method: "POST", path: "/v1/search/keyword", ok: 200, call: CALLS.search_thoughts_keyword },
  list_thoughts: { method: "GET", path: "/v1/thoughts", ok: 200, call: CALLS.list_thoughts },
  // Work threads (SMD-3306 PR 7a-2a): a key or a thought id in the query, as a key holds a colon and a phrase spaces.
  thread: { method: "GET", path: "/v1/thread", ok: 200, call: CALLS.thread },
  // Judged relations (SMD-2726; SMD-3306 PR 7a-2b): the thought's id, a word and a cursor in the query.
  relations: { method: "GET", path: "/v1/relations", ok: 200, call: CALLS.relations },
  // The entity graph, read (SMD-2993 PR 1): a thought's entities, and an entity, each by its id in the path (PR 1b: the
  // maintainer's, 2026-12-14; a name is PR 2's listing's, at /v1/entities).
  thought_entities: { method: "GET", path: "/v1/thoughts/{id}/entities", ok: 200, call: CALLS.thought_entities },
  entity: { method: "GET", path: "/v1/entities/{id}", ok: 200, call: CALLS.entity },
  // The listing and the counts (SMD-2993 PR 2): the counts at a path of their own, so no entity id is ever taken for them.
  list_entities: { method: "GET", path: "/v1/entities", ok: 200, call: CALLS.list_entities },
  entity_counts: { method: "GET", path: "/v1/entity-counts", ok: 200, call: CALLS.entity_counts },
  // The bounded path between two entities (SMD-2993 PR 3), at a path of its own as the counts.
  entity_path: { method: "GET", path: "/v1/entity-path", ok: 200, call: CALLS.entity_path },
  list_thought_ids: { method: "GET", path: "/v1/thought-ids", ok: 200, call: CALLS.list_thought_ids },
  list_logged_searches: { method: "GET", path: "/v1/logged-searches", ok: 200, call: CALLS.list_logged_searches },
  list_supersession_proposals: { method: "GET", path: "/v1/proposals", ok: 200, call: CALLS.list_supersession_proposals },
  // The settled parts' listing (SMD-4446 PR 3a, migration 163): its filters and its cursor in the query.
  list_settled_parts: { method: "GET", path: "/v1/settled-parts", ok: 200, call: CALLS.list_settled_parts },
  thought_stats: { method: "GET", path: "/v1/stats", ok: 200, call: CALLS.thought_stats },
  thought_changes: { method: "GET", path: "/v1/changes", ok: 200, call: CALLS.thought_changes },
  worker_status: { method: "GET", path: "/v1/workers", ok: 200, call: CALLS.worker_status },
  task_status: { method: "GET", path: "/v1/status", ok: 200, call: CALLS.task_status },
  brain_info: { method: "GET", path: "/v1/brain", ok: 200, call: CALLS.brain_info },
  job_status: { method: "GET", path: "/v1/jobs/{job_id}", ok: 200, call: CALLS.job_status },
  scan_thoughts: { method: "POST", path: "/v1/scans", ok: 202, call: CALLS.scan_thoughts },
  capture_thought: { method: "POST", path: "/v1/thoughts", ok: 201, fault: "STORE_UNAVAILABLE", call: CALLS.capture_thought },
  update_thought: { method: "PATCH", path: "/v1/thoughts/{id}", ok: 200, call: CALLS.update_thought },
  delete_thought: { method: "DELETE", path: "/v1/thoughts/{id}", ok: 200, call: CALLS.delete_thought },
  forget_thought: { method: "POST", path: "/v1/thoughts/{id}/forget", ok: 200, call: CALLS.forget_thought },
  reset_capture_stamp: { method: "POST", path: "/v1/thoughts/{id}/reset-capture-stamp", ok: 200, call: CALLS.reset_capture_stamp },
  append_thought_evidence: { method: "POST", path: "/v1/thoughts/{id}/evidence", ok: 200, call: CALLS.append_thought_evidence },
  // A caller's statement of a thought's entity mentions from one source (SMD-3339 PR 2, migration 162).
  record_thought_mentions: { method: "POST", path: "/v1/thoughts/{id}/mentions", ok: 200, call: CALLS.record_thought_mentions },
  review_supersession_proposal: { method: "POST", path: "/v1/proposals/{id}/review", ok: 200, call: CALLS.review_supersession_proposal },
  // A reviewer's decision on a settled part (SMD-4446 PR 3b-2, migration 171).
  review_settled_part: { method: "POST", path: "/v1/settled-parts/{id}/review", ok: 200, call: CALLS.review_settled_part },
  retry_failed: { method: "POST", path: "/v1/workers/retry", ok: 200, call: CALLS.retry_failed },
  release_stale_leases: { method: "POST", path: "/v1/workers/release-leases", ok: 200, call: CALLS.release_stale_leases },
  run_worker: { method: "POST", path: "/v1/workers/run", ok: 200, call: CALLS.run_worker },
  // Work claims (SMD-3598, migration 115): the token rides a JSON body, never a URL a log or a proxy may keep.
  list_claims: { method: "GET", path: "/v1/claims", ok: 200, call: CALLS.list_claims },
  // SMD-5137: one ticket's claimed neighbours, read as the agenda's note is.
  claimed_neighbours: { method: "GET", path: "/v1/claims/neighbours", ok: 200, call: CALLS.claimed_neighbours },
  claim_work: { method: "POST", path: "/v1/claims", ok: 200, call: CALLS.claim_work },
  renew_claim: { method: "POST", path: "/v1/claims/{id}/renew", ok: 200, call: CALLS.renew_claim },
  release_claim: { method: "POST", path: "/v1/claims/{id}/release", ok: 200, call: CALLS.release_claim },
  // Whose move a claim is (SMD-4596, migration 158): a stamp, the holder's token in the body as a renewal's is.
  set_claim_waiting: { method: "POST", path: "/v1/claims/{id}/waiting", ok: 200, call: CALLS.set_claim_waiting },
  // The review list (SMD-4596 PR 3, migration 159): the limit, the rise age and the weights in the query string, as the agenda takes its own.
  review_list: { method: "GET", path: "/v1/review-list", ok: 200, call: CALLS.review_list },
  // Priority assertions (SMD-3664, migration 116): an item by its kind and key in the path; a reason rides the body.
  set_priority: { method: "POST", path: "/v1/priorities/{kind}/{key}", ok: 200, call: CALLS.set_priority },
  clear_priority: { method: "DELETE", path: "/v1/priorities/{kind}/{key}", ok: 200, call: CALLS.clear_priority },
  // The operator's weights every read takes as its defaults (SMD-4193 PR 2, migration 132): the weights in the body, {} to clear.
  set_priority_weights: { method: "POST", path: "/v1/priority-weights", ok: 200, call: CALLS.set_priority_weights },
  set_work_claim_cap: { method: "POST", path: "/v1/work-claim-cap", ok: 200, call: CALLS.set_work_claim_cap },
  // The operator's repository for the brain's pr: and version: subject keys (SMD-3887 PR 3b-2, migrations 153 and 155).
  set_subject_repo: { method: "POST", path: "/v1/subject-repo", ok: 200, call: CALLS.set_subject_repo },
  release_holder_claims: { method: "POST", path: "/v1/claims/release-holder", ok: 200, call: CALLS.release_holder_claims },
  // An operator's order that ends one caller's listen streams (SMD-4493 PR 3a, migration 160): the order is a row,
  // which the MCP server reads on its pass and applies once (mcp-server/listen-pass.ts, PR 3b).
  end_listen_streams: { method: "POST", path: "/v1/listen-streams/orders", ok: 200, call: CALLS.end_listen_streams },
  priority_history: { method: "GET", path: "/v1/priorities/{kind}/{key}", ok: 200, call: CALLS.priority_history },
  // The priority review's findings (SMD-3671 PR 2, migration 142): the list's filters in the query, a decision in the body.
  list_priority_findings: { method: "GET", path: "/v1/priority-findings", ok: 200, call: CALLS.list_priority_findings },
  review_priority_finding: { method: "POST", path: "/v1/priority-findings/{id}/review", ok: 200, call: CALLS.review_priority_finding },
  // Open items (SMD-3665 PR 2, migration 117): an item by its id in the path, a proposed close by its own.
  list_items: { method: "GET", path: "/v1/items", ok: 200, call: CALLS.list_items },
  // The agenda (SMD-3669, migration 123): the scope and flags in the query string.
  agenda: { method: "GET", path: "/v1/agenda", ok: 200, call: CALLS.agenda },
  // plan_context (SMD-2684): the request in the body, as a search's query is.
  plan_context: { method: "POST", path: "/v1/plan-context", ok: 200, call: CALLS.plan_context },
  open_item: { method: "POST", path: "/v1/items", ok: 200, call: CALLS.open_item },
  item_history: { method: "GET", path: "/v1/items/{id}", ok: 200, call: CALLS.item_history },
  update_item: { method: "PATCH", path: "/v1/items/{id}", ok: 200, call: CALLS.update_item },
  set_item_status: { method: "POST", path: "/v1/items/{id}/status", ok: 200, call: CALLS.set_item_status },
  propose_item_close: { method: "POST", path: "/v1/items/{id}/proposals", ok: 200, call: CALLS.propose_item_close },
  decide_item_close: { method: "POST", path: "/v1/item-proposals/{id}/decision", ok: 200, call: CALLS.decide_item_close },
  // Deliverables (SMD-1715 PR 2, migration 134): a deliverable by its thought's id in the path, a verification posted to it.
  capture_deliverable: { method: "POST", path: "/v1/deliverables", ok: 200, call: CALLS.capture_deliverable },
  deliverable_history: { method: "GET", path: "/v1/deliverables/{id}", ok: 200, call: CALLS.deliverable_history },
  // A thought's state on three axes (149, SMD-3887 PR 2b): the ids in the query, `ids` once per id.
  validity: { method: "GET", path: "/v1/validity", ok: 200, call: CALLS.validity },
  // The revalidation read (SMD-3900 PR 1): a read, posted for its body (each id with the version held), as search's.
  revalidate: { method: "POST", path: "/v1/revalidate", ok: 200, call: CALLS.revalidate },
  // Support records (SMD-3896 PR 2, migration 173): a thought's support and its dependents, each by the thought's id in the path.
  thought_support: { method: "GET", path: "/v1/thoughts/{id}/support", ok: 200, call: CALLS.thought_support },
  thought_dependents: { method: "GET", path: "/v1/thoughts/{id}/dependents", ok: 200, call: CALLS.thought_dependents },
  // Upstream entries (SMD-3895 PR 2, migration 189): a thought's, by its id; one closed by its own id, the reason in the
  // body, as a claim's release is.
  thought_upstreams: { method: "GET", path: "/v1/thoughts/{id}/upstreams", ok: 200, call: CALLS.thought_upstreams },
  withdraw_upstream: { method: "POST", path: "/v1/upstreams/{id}/withdraw", ok: 200, call: CALLS.withdraw_upstream },
  // What correcting a thought touches (SMD-3897 PR 2, migration 177): the thought in the path; the version, bounds and cursor in the query.
  thought_impact: { method: "GET", path: "/v1/thoughts/{id}/impact", ok: 200, call: CALLS.thought_impact },
  verify_deliverable: { method: "POST", path: "/v1/deliverables/{id}/verifications", ok: 200, call: CALLS.verify_deliverable },
  // Ticket approvals (SMD-5000 PR 1b, migration 174): a ticket by its key in the path; the read's ticket and cursor in the query.
  approve_ticket: { method: "POST", path: "/v1/approvals/{ticket}", ok: 200, call: CALLS.approve_ticket },
  withdraw_ticket_approval: { method: "DELETE", path: "/v1/approvals/{ticket}", ok: 200, call: CALLS.withdraw_ticket_approval },
  ticket_approvals: { method: "GET", path: "/v1/approvals", ok: 200, call: CALLS.ticket_approvals },
  // Ticket text provenance (SMD-5001 PR 2, migration 176): a ticket by its key in the path, the text's hashes in the
  // read's query; a record withdrawn by its id.
  record_ticket_text: { method: "POST", path: "/v1/provenance/{ticket}", ok: 200, call: CALLS.record_ticket_text },
  ticket_text_provenance: { method: "GET", path: "/v1/provenance/{ticket}", ok: 200, call: CALLS.ticket_text_provenance },
  withdraw_ticket_text: { method: "DELETE", path: "/v1/provenance/records/{id}", ok: 200, call: CALLS.withdraw_ticket_text },
};

/** The `{field}` names a route's path fills, in order — core/calls.ts's, which a plugin's manifest is checked by too. */
export { pathFields } from "../core/index.ts";

/** The path in Hono's form, `:field` for `{field}`. */
export const honoPath = (path: string): string => path.replace(/\{([a-z_]+)\}/g, ":$1");

/** Whether a route's input rides the query string (GET, DELETE) or a JSON body (POST, PATCH). */
export const readsQuery = (method: Method): boolean => method === "GET" || method === "DELETE";
