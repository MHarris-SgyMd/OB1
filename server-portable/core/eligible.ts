// What is fit to act on (SMD-3900): the maintainer's rule over SMD-3887's validity read (docs/claim-validity.md, which
// left the question to this ticket). One function over a validity row, so the revalidation read (PR 1) and the
// eligible mode on search, list and fetch (PR 3) judge alike.
//
// The rule, decided 2026-12-18:
// - validity reads unchallenged or supported (superseded, contested and unresolved are left out; a pending proposal
//   leaves out the side that would fall, which validity reads contested or unresolved, and its review alone leaves out
//   neither side; but its lineage row names both texts, so once either is edited both sides read freshness stale, and
//   are left out on that axis: review pass 1);
// - freshness reads current, legacy or none (legacy is 061's backfill whose fingerprints still match: as fresh as
//   current; stale and requested are left out, which is where a pending or failed re-derivation lands);
// - no axis reads unknown (unknown is never eligible: a record that could have left the thought out was not read);
// - the review axis alone never leaves a thought out;
// - a thought not found, or forgotten, is not eligible.
// An open reassessment (SMD-3898) is no reason yet: nothing records one.

import type { FreshnessState, ValidityState, ValidityThought } from "../validity.ts";

/** The validity states a thought may be acted on in. */
export const ELIGIBLE_VALIDITY: readonly ValidityState[] = ["unchallenged", "supported"];
/** The freshness states a thought may be acted on in. */
export const ELIGIBLE_FRESHNESS: readonly FreshnessState[] = ["current", "legacy", "none"];

/**
 * Why a thought is not fit to act on: the axis and the state it read, or, for an id that is no thought, `thought`
 * with `forgotten` (139's ledger holds it) or `not_found` (it does not, or the ledger could not be read).
 */
export type IneligibleReason =
  | { axis: "thought"; state: "not_found" | "forgotten" }
  | { axis: "validity"; state: Exclude<ValidityState, "unchallenged" | "supported"> }
  | { axis: "review"; state: "unknown" }
  | { axis: "freshness"; state: Exclude<FreshnessState, "current" | "legacy" | "none"> };

export type Eligibility = { eligible: boolean; reasons: IneligibleReason[] };

/**
 * A thought's eligibility under the rule above, with every reason that holds, validity's first, then review's, then
 * freshness's: an empty list is an eligible thought.
 */
export function eligibilityOf(t: ValidityThought): Eligibility {
  if (!t.found) return { eligible: false, reasons: [{ axis: "thought", state: t.forgotten === true ? "forgotten" : "not_found" }] };
  const reasons: IneligibleReason[] = [];
  const v = t.validity.state;
  if (!ELIGIBLE_VALIDITY.includes(v)) reasons.push({ axis: "validity", state: v as Exclude<ValidityState, "unchallenged" | "supported"> });
  if (t.review.state === "unknown") reasons.push({ axis: "review", state: "unknown" });
  const f = t.freshness.state;
  if (!ELIGIBLE_FRESHNESS.includes(f)) reasons.push({ axis: "freshness", state: f as Exclude<FreshnessState, "current" | "legacy" | "none"> });
  return { eligible: reasons.length === 0, reasons };
}

/** A reason in words, for the replies' text: `superseded`, `freshness stale`, `review unknown`, `forgotten`. */
export function reasonWords(r: IneligibleReason): string {
  if (r.axis === "thought") return r.state === "forgotten" ? "forgotten" : "not found";
  return r.axis === "validity" ? r.state : `${r.axis} ${r.state}`;
}
