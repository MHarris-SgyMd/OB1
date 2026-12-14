// A settled part's decision (SMD-4446 PR 3b-2): migration 167's review_settled_part read as a value. One decision
// for the server's store and for db/consolidate.ts, as proposal-review.ts is for a proposal's and part-listing.ts
// one read for the listing: the function's arguments are written here once.

import type { SQL } from "bun";
import { isoTimestamp, isoTimestampOrNull } from "./store.ts";
import type { Reviewer } from "./proposal-review.ts";
import type { PartStatus } from "./part-listing.ts";

/**
 * What a decision asks: the part, accept or reject, and the decision its caller read. `was` is the part's status as
 * read, and `wasAt` the time of that decision, which a decided status comes with and an undecided one has none of
 * (167 raises on either misuse: the core refuses both before this is called). `actor`: actorPayload's envelope,
 * which 167 requires to name a reviewer.
 */
export type PartReviewRequest = {
  id: string; decision: "accept" | "reject"; note?: string | null; force?: boolean;
  was: PartStatus | null; wasAt?: string | null;
  actor: Record<string, unknown> | null;
};

/**
 * review_settled_part's answer (167). A decision made: the status it left and the one it replaced, the time of the
 * decision it replaced (null: the part was undecided) and its own, `forced` on an accept (true only where force
 * waived a moved text), and the reviewer the row records. A refusal: the function's own word, with the row's status
 * and the time of its decision on STALE_READ, and which text moved on EDITED_SINCE.
 */
export type PartReviewResult =
  | { ok: true; id: string; status: "accepted" | "rejected"; was: string; wasAt: string | null; reviewedAt: string; forced: boolean; reviewer: Reviewer | null }
  | { ok: false; error: string; id: string; status?: string; reviewedAt?: string | null; olderEdited?: boolean; newerEdited?: boolean };

/**
 * The error a brain short of migration 167 answers the decision with: the function by the seven arguments
 * reviewPart calls it with. A brain at 151 to 166 holds the six-argument form, which this never calls: that form
 * asks no actor and compares the status alone.
 */
export const PART_REVIEW_MISSING = /review_settled_part\(uuid, ?text, ?text, ?jsonb, ?boolean, ?text, ?timestamp with time zone\) does not exist/;

/**
 * Decide a part: 167's function, and on a decision written the reviewer the row records, in one transaction. The
 * function takes the supersession lock and the row's itself, so nothing is locked here first. Its seven arguments
 * are always given: where 151 was applied again by hand its six-argument form stands beside this one, and a call of
 * six arguments or fewer is refused as not unique (167's header), which a call of seven is not. A refusal writes
 * nothing. The transaction is opened at READ COMMITTED by name, which the function requires: a role or a database
 * whose default is above it would otherwise have every decision refused as a fault (review pass 1: under a role set
 * to REPEATABLE READ it was, where a proposal's decision is made).
 */
export async function reviewPart(sql: SQL, r: PartReviewRequest): Promise<PartReviewResult> {
  return await sql.begin("ISOLATION LEVEL READ COMMITTED", async (q) => {
    const [{ r: said }] = (await q`
      SELECT review_settled_part(${r.id}::uuid, ${r.decision}::text, ${r.note ?? null}::text, ${r.actor}::jsonb, ${r.force === true}::boolean,
                                 ${r.was ?? null}::text, ${r.wasAt ?? null}::timestamptz) AS r`) as { r: Record<string, unknown> }[];
    if (said.ok !== true) {
      return {
        ok: false, error: String(said.error), id: r.id,
        ...(typeof said.status === "string" ? { status: said.status } : {}),
        ...("reviewed_at" in said ? { reviewedAt: isoTimestampOrNull(said.reviewed_at ?? null) } : {}),
        ...("older_edited" in said ? { olderEdited: said.older_edited === true, newerEdited: said.newer_edited === true } : {}),
      };
    }
    // Who the row records (114's columns on the part's table, stamped by 151's trigger from the envelope), and for an
    // agent the registry's kind now beside the kind it had when it decided, as a proposal's reviewer is read.
    const [row] = (await q`SELECT reviewed_by, reviewed_by_agent_id::text AS agent, reviewed_by_kind,
                                  CASE WHEN reviewed_by_agent_id IS NOT NULL THEN ob1_registry_kind(reviewed_by_agent_id, reviewed_by) END AS kind_now
                             FROM settled_parts WHERE id = ${r.id}::uuid`) as { reviewed_by: string | null; agent: string | null; reviewed_by_kind: string | null; kind_now: string | null }[];
    const reviewer = row && (row.reviewed_by !== null || row.agent !== null) ? { name: row.reviewed_by, agentId: row.agent, kind: row.reviewed_by_kind, kindNow: row.kind_now } : null;
    return {
      ok: true, id: r.id, status: said.status === "accepted" ? "accepted" : "rejected", was: String(said.was),
      wasAt: isoTimestampOrNull(said.was_at ?? null), reviewedAt: isoTimestamp(said.reviewed_at), forced: said.forced === true, reviewer,
    };
  });
}
