// The canonical MCP tool surface — the single, typed source (SMD-1805). The
// names live here as `as const`, so `ToolName` is a real union TypeScript checks
// a tool name against; a JSON import would widen every name to `string`, which
// is why the source is TS and not tools.json. scripts/gen-tools.ts writes
// tools.json from this for deploy/smoke.sh (bash, no bun in the deploy job), and
// check-consistency.ts round-trips the two so they cannot drift.

import type { ClientScope, Scope } from "./auth.ts";

/** A tool's scope is a caller's key scope (auth.ts ClientScope): one literal union, so a new caller's scope is added once (tenth review pass); a service's scope names no tool (SMD-5499). */
export type ToolScope = ClientScope;

export interface ToolEntry {
  readonly name: string;
  /**
   * The tool's group, named for the key scope that unlocks it alone: `read`
   * (a read or a write key), `capture` (a write key or the capture-only key,
   * SMD-1298), `write` (a write key alone). A key's surface is the union of
   * the groups its scope unlocks, UNLOCKS below. This is the only statement
   * of a tool's gate: index.ts registers an MCP tool and the REST core admits
   * a route through mayCall (SMD-1931), and visibleToolNames() derives what
   * the drift guards expect, so they read the manifest rather than a fixed
   * count. A future flag-gated or optional tool adds its condition here and
   * extends those functions.
   */
  readonly scope: ToolScope;
}

// `satisfies` checks each entry against ToolEntry (so a bad scope like "reed" is
// a compile error at the source) while `as const` keeps the literal names for
// the union below.
export const TOOLS = [
  { name: "search", scope: "read" },
  { name: "fetch", scope: "read" },
  { name: "search_thoughts", scope: "read" },
  { name: "search_thoughts_keyword", scope: "read" },
  { name: "list_thoughts", scope: "read" },
  { name: "list_thought_ids", scope: "read" },
  { name: "list_logged_searches", scope: "read" },
  { name: "worker_status", scope: "read" },
  { name: "task_status", scope: "read" },
  { name: "job_status", scope: "read" },
  { name: "scan_thoughts", scope: "read" },
  { name: "list_supersession_proposals", scope: "read" },
  // The settled parts' listing (SMD-4446 PR 3a, migration 163): any key that reads lists them, as it lists the proposals.
  { name: "list_settled_parts", scope: "read" },
  { name: "thought_stats", scope: "read" },
  { name: "thought_changes", scope: "read" },
  { name: "brain_info", scope: "read" },
  { name: "list_claims", scope: "read" },
  // The agenda's claimed-neighbour note for one ticket (SMD-5137), for the agent runner and a session about to claim.
  { name: "claimed_neighbours", scope: "read" },
  { name: "priority_history", scope: "read" },
  // The priority review's findings (SMD-3671 PR 2, migration 142): any key that reads lists them.
  { name: "list_priority_findings", scope: "read" },
  { name: "item_history", scope: "read" },
  { name: "list_items", scope: "read" },
  // Deliverables (SMD-1715 PR 2, migration 134): the read is any key's; the writers below a write key's alone, as 134 refuses any other.
  { name: "deliverable_history", scope: "read" },
  // Ticket approvals (SMD-5000 PR 1b, migration 174): the read is any key's; the writers below a write key's alone, as 174 refuses any other.
  { name: "ticket_approvals", scope: "read" },
  // Ticket text provenance (SMD-5001 PR 2, migration 176): the read is any key's; the writers below a write key's alone, as 176 refuses any other.
  { name: "ticket_text_provenance", scope: "read" },
  // The validity read (SMD-3887 PR 2b, migration 149): a thought's state on three axes, labels only.
  { name: "validity", scope: "read" },
  // The revalidation read (SMD-3900 PR 1): ids at the versions a client read them, moved or not, fit to act on or why not.
  { name: "revalidate", scope: "read" },
  // Support records (SMD-3896 PR 2, migration 173): a thought's support and its dependents, one level deep.
  { name: "thought_support", scope: "read" },
  { name: "thought_dependents", scope: "read" },
  // Upstream entries (SMD-3895 PR 2, migration 189): the read is any key's; withdraw_upstream below a write key's.
  { name: "thought_upstreams", scope: "read" },
  // What correcting a thought touches (SMD-3897 PR 2, migration 177): every recorded dependency, walked down and paged.
  { name: "thought_impact", scope: "read" },
  // The agenda (SMD-3669, migration 123): a read over every kind of open item, ranked by effective priority.
  { name: "agenda", scope: "read" },
  // plan_context (SMD-2684): what the brain holds for a request, in one read — knowledge, board, tools and gaps.
  { name: "plan_context", scope: "read" },
  // Work threads (SMD-3306 PR 7a-2a).
  { name: "thread", scope: "read" },
  // Judged relations (SMD-2726; SMD-3306 PR 7a-2b).
  { name: "relations", scope: "read" },
  // SMD-2993 PR 1: the entity graph, read — a thought's entities, and an entity with its thoughts and neighbours.
  { name: "thought_entities", scope: "read" },
  { name: "entity", scope: "read" },
  // SMD-2993 PR 2: the entity listing (by type, by name, the most recently seen or the most mentioned) and its counts.
  { name: "list_entities", scope: "read" },
  { name: "entity_counts", scope: "read" },
  // SMD-2993 PR 3: the bounded path between two entities.
  { name: "entity_path", scope: "read" },
  { name: "capture_thought", scope: "capture" },
  // A capture-only key states a priority on a thought it captured (decision 10, migration 116), and 116 refuses it any other.
  { name: "set_priority", scope: "capture" },
  { name: "clear_priority", scope: "capture" },
  // Open items (SMD-3665 PR 2): the writers are the capture group's, as set_priority is — a capture-only key on its
  // own items, a plugin hook (capture scope) on its rows' — and 117 refuses either anything else.
  { name: "open_item", scope: "capture" },
  { name: "update_item", scope: "capture" },
  { name: "set_item_status", scope: "capture" },
  { name: "propose_item_close", scope: "capture" },
  { name: "decide_item_close", scope: "capture" },
  { name: "update_thought", scope: "write" },
  { name: "delete_thought", scope: "write" },
  // SMD-1723 PR 2 (migrations 139 and 144): forgetting, which the audit trail cannot undo; the id is echoed in `confirm`.
  { name: "forget_thought", scope: "write" },
  { name: "reset_capture_stamp", scope: "write" },
  { name: "append_thought_evidence", scope: "write" },
  // SMD-3339 PR 2 (migration 162): a caller's statement of a thought's entity mentions.
  { name: "record_thought_mentions", scope: "write" },
  // SMD-4193 PR 2 (migration 132): the operator's weights; past the scope, the database admits an operator key alone.
  { name: "set_priority_weights", scope: "write" },
  // SMD-3606 PR 1b (migration 140): the operator's per-holder claim cap; past the scope, the database admits an operator key alone.
  { name: "set_work_claim_cap", scope: "write" },
  { name: "release_holder_claims", scope: "write" },
  // SMD-4493 PR 3a (migration 160): an operator's order that ends one caller's listen streams; past the scope, the database admits an operator key alone.
  { name: "end_listen_streams", scope: "write" },
  // SMD-3887 PR 3b-2 (migrations 153, 155): the operator's repository for subject keys; past the scope, the database admits an operator key alone.
  { name: "set_subject_repo", scope: "write" },
  // SMD-3671 PR 2 (migration 142): an operator's decision on a priority finding; past the scope, the database admits an operator key alone.
  { name: "review_priority_finding", scope: "write" },
  { name: "capture_deliverable", scope: "write" },
  { name: "verify_deliverable", scope: "write" },
  { name: "approve_ticket", scope: "write" },
  { name: "withdraw_ticket_approval", scope: "write" },
  { name: "record_ticket_text", scope: "write" },
  { name: "withdraw_ticket_text", scope: "write" },
  { name: "withdraw_upstream", scope: "write" },
  { name: "review_supersession_proposal", scope: "write" },
  // SMD-4446 PR 3b-2 (migration 171): a reviewer's decision on a settled part, open to any write key as a proposal's is.
  { name: "review_settled_part", scope: "write" },
  { name: "retry_failed", scope: "write" },
  { name: "release_stale_leases", scope: "write" },
  { name: "run_worker", scope: "write" },
  { name: "claim_work", scope: "write" },
  { name: "renew_claim", scope: "write" },
  { name: "release_claim", scope: "write" },
  // SMD-4596 (migration 158): whose move a claim is. The holder stamps with its token; past the scope, the database admits an operator key alone to park.
  { name: "set_claim_waiting", scope: "write" },
  // SMD-4596 PR 3 (migration 159): the review list, a read over the claims that wait on the maintainer.
  { name: "review_list", scope: "read" },
] as const satisfies readonly ToolEntry[];

/** Every tool name as a literal union — the type a tool name is checked against. */
export type ToolName = (typeof TOOLS)[number]["name"];

const namesIn = (groups: readonly ToolScope[]): ToolName[] => TOOLS.filter((t) => groups.includes(t.scope)).map((t) => t.name).sort();

/** The tool groups each key scope unlocks — the one statement of the scope hierarchy. */
export const UNLOCKS: Readonly<Record<Scope, readonly ToolScope[]>> = {
  read: ["read"],
  capture: ["capture"],
  write: ["read", "capture", "write"],
  // A service's key reaches no tool: a forwarder's (SMD-2284), n8n's run key and the coordinator's (SMD-5499); no
  // server admits one as a caller.
  forward: [],
  run: [],
  coordinate: [],
};

const SCOPE_OF: ReadonlyMap<ToolName, ToolScope> = new Map(TOOLS.map((t) => [t.name, t.scope]));
/** A tool's group, from its manifest entry; a name the manifest lacks is a bug, and throws. */
export const scopeOf = (name: ToolName): ToolScope => {
  const scope = SCOPE_OF.get(name);
  if (!scope) throw new Error(`"${name}" is not in the tool manifest (tools.ts)`);
  return scope;
};

/**
 * Whether a key's scope unlocks a tool — the one gate both surfaces ask
 * (SMD-1931): index.ts registers an MCP tool only where it holds, and the REST
 * core refuses a route with FORBIDDEN where it does not, so a tool's scope is
 * stated once, here, and not again beside either registration.
 */
export const mayCall = (caller: { scope: Scope }, name: ToolName): boolean => unlocks(caller, scopeOf(name));

/**
 * Whether a key's scope unlocks a group — mayCall's rule, for an operation the
 * manifest does not list: a plugin's (SMD-2310), whose group its own manifest
 * states. One rule, so a plugin operation and a core tool of the same group are
 * reached by the same keys.
 */
export const unlocks = ({ scope }: { scope: Scope }, group: ToolScope): boolean => (UNLOCKS[scope] ?? []).includes(group);

/** Every tool name a write-scoped key sees, sorted — derived from UNLOCKS, not restated (eleventh review pass: it was every manifest entry, a second statement of the hierarchy). */
export const TOOL_NAMES: ToolName[] = namesIn(UNLOCKS.write);
/** The read group, sorted — the surface a read-only key sees. */
export const READ_TOOL_NAMES: ToolName[] = namesIn(["read"]);
/** The write group, sorted — what a write key alone unlocks: update and delete. */
export const WRITE_TOOL_NAMES: ToolName[] = namesIn(["write"]);
/** The capture group, sorted — the surface a capture-only key sees (SMD-1298). */
export const CAPTURE_TOOL_NAMES: ToolName[] = namesIn(["capture"]);

/**
 * The tool names a caller sees, derived from the manifest for the caller's
 * scope — the one place "which tools are expected" is computed, so the drift
 * guards stay correct as tools gain conditions. Today the only condition is
 * the key's scope; a flag-gated tool would take its flag as another field here.
 */
export function visibleToolNames({ scope }: { scope: Scope }): ToolName[] {
  return namesIn(UNLOCKS[scope]);
}
