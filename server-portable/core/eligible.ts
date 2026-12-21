// What is fit to act on (SMD-3900): the maintainer's rule over SMD-3887's validity read (docs/claim-validity.md, which
// left the question to this ticket). One function over a validity row, so the revalidation read (PR 1) and the
// eligible mode on search_thoughts and list_thoughts (PR 3) judge alike.
//
// The rule, decided 2026-12-18:
// - validity reads unchallenged or supported (superseded, contested and unresolved are left out; a pending proposal
//   leaves out the side that would fall, which validity reads contested or unresolved, and its review alone leaves out
//   neither side);
// - freshness reads current, legacy or none (legacy is 061's backfill whose fingerprints still match: as fresh as
//   current; stale and requested are left out: a view derived before the thought's text moved, or a re-derivation
//   asked. A pending proposal's row is derived again only when an operator asks the pass to judge the pair again (a
//   rebuild, or migration 175's re-judge), so an edit of the standing side's own text puts it out until then: review
//   pass 5);
// - a lineage row stale only through another thought's edit, or its removal, is not counted (decided 2026-12-18, after
//   review pass 1 found it): a proposal's and a relation's row name both texts, so an edit of one thought read every
//   thought paired with it stale, the standing side of a proposal among them, and nothing judges a pending pair again
//   on an edit (only an operator asks: a rebuild, or a re-judge), so the standing side stayed out. A stale row counts
//   where this thought's own text moved under it, or where what moved cannot be read; the other thoughts are listed
//   (`othersMoved`). A requested row counts whoever's text moved (review pass 4): once a rebuild, a re-judge or a
//   forget marks a shared row, the other thought is out again until the row is derived again, and a generated
//   section's row only an operator clears;
// - no axis reads unknown (unknown is never eligible: a record that could have left the thought out was not read);
// - the review axis alone never leaves a thought out;
// - a thought not found, or forgotten, is not eligible.
// An open reassessment (SMD-3898) is no reason yet: nothing records one.

import type { FreshnessState, ValidityFound, ValidityState, ValidityThought } from "../validity.ts";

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

/**
 * The verdict, every reason that holds, and `othersMoved`: the other thoughts whose edit or removal alone made a
 * lineage row of this one stale, a row the rule does not count (sorted, lower-cased; empty where there is none, and
 * for an id that is no thought). Read from stale rows only: a requested row names none, and counts. Listed whatever
 * the verdict, so a reader sees what moved around a thought left in or out.
 */
export type Eligibility = { eligible: boolean; reasons: IneligibleReason[]; othersMoved: string[] };

/**
 * Freshness as the rule reads it: the read's state, unless it is stale and every stale row it rests on moved only under
 * other thoughts' texts; then the worst of the rest, requested where a row is, else current (current and legacy are
 * eligible alike, so the two are not told apart here). A row whose `moved` cannot be read as a list of ids counts, and
 * a stale state with no stale row to read stays stale.
 */
export function freshnessForActing(t: ValidityFound): { state: FreshnessState; othersMoved: string[] } {
  if (t.freshness.state !== "stale") return { state: t.freshness.state, othersMoved: [] };
  const own = t.id.toLowerCase(), others = new Set<string>();
  let counted = false, uncounted = false, requested = false;
  for (const r of t.freshness.records) {
    if (r.state === "requested") requested = true;
    if (r.state !== "stale") continue;
    const moved = Array.isArray(r.moved) && r.moved.length > 0 && r.moved.every((m) => typeof m === "string") ? (r.moved as string[]).map((m) => m.toLowerCase()) : null;
    if (moved === null || moved.includes(own)) {
      counted = true;
      continue;
    }
    uncounted = true;
    for (const m of moved) others.add(m);
  }
  const state: FreshnessState = counted || !uncounted ? "stale" : requested ? "requested" : "current";
  return { state, othersMoved: [...others].sort() };
}

/**
 * A thought's eligibility under the rule above, with every reason that holds, validity's first, then review's, then
 * freshness's: an empty list is an eligible thought.
 */
export function eligibilityOf(t: ValidityThought): Eligibility {
  if (!t.found) return { eligible: false, reasons: [{ axis: "thought", state: t.forgotten === true ? "forgotten" : "not_found" }], othersMoved: [] };
  const reasons: IneligibleReason[] = [];
  const v = t.validity.state;
  if (!ELIGIBLE_VALIDITY.includes(v)) reasons.push({ axis: "validity", state: v as Exclude<ValidityState, "unchallenged" | "supported"> });
  if (t.review.state === "unknown") reasons.push({ axis: "review", state: "unknown" });
  const { state: f, othersMoved } = freshnessForActing(t);
  if (!ELIGIBLE_FRESHNESS.includes(f)) reasons.push({ axis: "freshness", state: f as Exclude<FreshnessState, "current" | "legacy" | "none"> });
  return { eligible: reasons.length === 0, reasons, othersMoved };
}

/** A reason in words, for the replies' text: `superseded`, `freshness stale`, `review unknown`, `forgotten`. */
export function reasonWords(r: IneligibleReason): string {
  if (r.axis === "thought") return r.state === "forgotten" ? "forgotten" : "not found";
  return r.axis === "validity" ? r.state : `${r.axis} ${r.state}`;
}
