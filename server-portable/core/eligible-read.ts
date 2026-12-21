// The eligible mode (SMD-3900 PR 3): an opt-in `eligible` on search_thoughts and list_thoughts that applies the rule
// of what is fit to act on (core/eligible.ts, PR 1) to the read's own results: each leaves out what the rule leaves
// out and counts it by reason. fetch and search take no mode: they keep ChatGPT's exact shapes (the maintainer,
// 2026-12-21), and revalidate gives a thought's verdict. Labels stay the default read: none of this runs, and no field
// of it is given, unless a call asks for it.
//
// The verdict is read from SMD-3887's thought_validity (migration 165), as revalidate reads it: in calls of at most
// its cap, the ids distinct, trimmed and lower-cased. A refusal of the call, or an id the read does not answer, is a
// fault, not a thought left out: a call that asked for the mode gets the mode or an error, never a page quietly
// filtered by nothing. An unknown axis is a reason like any other (the rule: unknown is never eligible).

import { VALIDITY_CAP } from "../validity.ts";
import type { ThoughtStore } from "../store.ts";
import { eligibilityOf, type Eligibility, type IneligibleReason } from "./eligible.ts";

/** A reason the mode left thoughts out for, and how many read it: a thought with two reasons counts under each. */
export type ReasonCount = IneligibleReason & { count: number };
/**
 * What the mode left out of a page: `read`, the results it judged (search_thoughts' whole window, list_thoughts' page);
 * `kept`, those of them fit to act on (search_thoughts shows the first `limit` of them, after any priority ranking);
 * `total`, those left out; `reasons`, each reason that held with how many it held for, in the rule's order (thought,
 * validity, review, freshness), then by state.
 */
export type LeftOut = { read: number; kept: number; total: number; reasons: ReasonCount[] };

const AXIS_ORDER: Record<IneligibleReason["axis"], number> = { thought: 0, validity: 1, review: 2, freshness: 3 };

/**
 * Each id's verdict under the rule, keyed by the id trimmed and lower-cased, from thought_validity in calls of at most
 * its cap. Throws on a refusal or a row not answered.
 */
export async function eligibilityAmong(store: Pick<ThoughtStore, "thoughtValidity">, ids: readonly string[]): Promise<Map<string, Eligibility>> {
  const distinct = [...new Set(ids.map((id) => id.trim().toLowerCase()))];
  const out = new Map<string, Eligibility>();
  for (let i = 0; i < distinct.length; i += VALIDITY_CAP) {
    const chunk = distinct.slice(i, i + VALIDITY_CAP);
    const a = await store.thoughtValidity(chunk);
    if (!a.ok) throw new Error(`thought_validity answered ${a.error} to the eligible mode's read of ${chunk.length} id(s)`);
    for (const t of a.thoughts) out.set(t.id.toLowerCase(), eligibilityOf(t));
    const missing = chunk.find((id) => !out.has(id));
    if (missing) throw new Error(`thought_validity answered no row for ${missing}`);
  }
  return out;
}

/**
 * The rows fit to act on, in their order, and what was left out, counted by reason. Throws on a row with no verdict.
 */
export function keepEligible<T extends { id: string }>(rows: readonly T[], by: ReadonlyMap<string, Eligibility>): { kept: T[]; leftOut: LeftOut } {
  const kept: T[] = [];
  const counts = new Map<string, ReasonCount>();
  let total = 0;
  for (const row of rows) {
    const e = by.get(row.id.toLowerCase());
    if (!e) throw new Error(`the eligible mode has no verdict for ${row.id}`);
    if (e.eligible) {
      kept.push(row);
      continue;
    }
    total++;
    for (const r of e.reasons) {
      const key = `${r.axis}:${r.state}`;
      const c = counts.get(key);
      if (c) c.count++;
      else counts.set(key, { ...r, count: 1 });
    }
  }
  const reasons = [...counts.values()].sort((a, b) => AXIS_ORDER[a.axis] - AXIS_ORDER[b.axis] || a.state.localeCompare(b.state));
  return { kept, leftOut: { read: rows.length, kept: kept.length, total, reasons } };
}
