// The item kinds migration 116 takes a priority on (SMD-3664): one list, read by
// the store (a row of another kind is a fault) and by the tools' schema (an
// argument of another kind is refused), in a file of its own so the schema loads
// no store. Open items (`item`) are 117's (SMD-3665).

export const PRIORITY_KINDS = ["thought", "ticket", "entity", "item"] as const;
export type PriorityKind = (typeof PRIORITY_KINDS)[number];

// The priority review's findings (migration 142, SMD-3671): what a finding is about, and where its decision stands —
// the list's filters and the store's read of a row, here for the same reason. `override` is 172's (SMD-5390): an
// agent's level outvoted by the source's.
export const FINDING_KINDS = ["stale", "overdue", "disagree", "settled", "override"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export const FINDING_STATUSES = ["pending", "accepted", "rejected", "moot"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
/** Whether a value is one of 142's finding kinds, or statuses: the one test for each. */
export const isFindingKind = (v: unknown): v is FindingKind => (FINDING_KINDS as readonly unknown[]).includes(v);
export const isFindingStatus = (v: unknown): v is FindingStatus => (FINDING_STATUSES as readonly unknown[]).includes(v);
/** 142's refusals of a decision's arguments, asked after who may decide: the store reads them, the refusal names them. */
export const FINDING_INPUT_ERRORS = ["BAD_DECISION", "BAD_NOTE", "ACCEPT_NEEDS_OUTCOME", "BAD_OUTCOME"] as const;
export type FindingInputError = (typeof FINDING_INPUT_ERRORS)[number];
/**
 * What the priority writers' override step did (172's ob1_priority_override_step, SMD-5390): opened a finding,
 * refreshed or left the pending one, reopened the item's newest moot one within the window (review pass 3), found it
 * held back by a decision at the same levels (review pass 2), or made it moot.
 */
export const OVERRIDE_STEPS = ["found", "reopened", "refreshed", "unchanged", "suppressed", "moot"] as const;
export type OverrideStep = (typeof OVERRIDE_STEPS)[number];
/** Whether a value is one of 172's override steps, as isFindingStatus is for a status. */
export const isOverrideStep = (v: unknown): v is OverrideStep => (OVERRIDE_STEPS as readonly unknown[]).includes(v);
