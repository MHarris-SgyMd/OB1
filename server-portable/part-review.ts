// A settled part's decision (SMD-4446 PR 3b-2): migration 171's review_settled_part read as a value. One decision
// for the server's store and for db/consolidate.ts, as proposal-review.ts is for a proposal's and part-listing.ts
// one read for the listing: the function's arguments are written here once.

import type { SQL } from "bun";
import { isoTimestamp, isoTimestampOrNull } from "./store.ts";
import type { Reviewer } from "./proposal-review.ts";
import type { PartStatus } from "./part-listing.ts";
import { trustRank } from "./standing.ts";

/**
 * Why an accept of a part takes force for who wrote it (SMD-4446 PR 3b-5, the maintainer's word of 2026-12-15): the
 * proposals' WRITER rule (SMD-2707, standing.ts) read for a part. A proposal's accept makes one side stand over the
 * other, and is flagged where that side's text is a capture-only key's or of lower trust. A part's accept makes
 * nothing stand: it marks a statement of one thought settled on the word of the OTHER thought, the one whose words
 * show it. So that thought is the side an accept believes, and it is the one read: `shownBy` names it.
 */
export type PartWriterFlag = { shownBy: "older" | "newer"; captureOnly: boolean; lowerTrust: boolean };

/**
 * The flag on a part, or none. `captureOnly`: the showing thought's text is still a capture-only key's alone
 * (094's ob1_capture_only_text) and the thought that holds the statement was captured by another, so the accept
 * would let a key that may only capture settle another's statement. `lowerTrust`: both thoughts have a trust
 * recorded and the showing thought's ranks below the holder's (074's ladder: ingested below agent below operator);
 * a side with none recorded is not flagged for it, as a proposal's is not.
 */
export function partWriterFlag(p: { holder: string; sameCapturer: boolean; older: { trust: string | null; captureOnly: boolean }; newer: { trust: string | null; captureOnly: boolean } }): PartWriterFlag | null {
  const shownBy = p.holder === "newer" ? "older" : "newer";
  const shown = p[shownBy], held = p[shownBy === "older" ? "newer" : "older"];
  const captureOnly = shown.captureOnly && !p.sameCapturer;
  const lowerTrust = trustRank(shown.trust) > 0 && trustRank(held.trust) > 0 && trustRank(shown.trust) < trustRank(held.trust);
  return captureOnly || lowerTrust ? { shownBy, captureOnly, lowerTrust } : null;
}

/**
 * What a decision asks: the part, accept or reject, and the decision its caller read. `was` is the part's status as
 * read, and `wasAt` the time of that decision, which a decided status comes with and an undecided one has none of
 * (171 raises on either misuse: the core refuses both before this is called). `actor`: actorPayload's envelope,
 * which 171 requires to name a reviewer.
 */
export type PartReviewRequest = {
  id: string; decision: "accept" | "reject"; note?: string | null; force?: boolean;
  was: PartStatus | null; wasAt?: string | null;
  actor: Record<string, unknown> | null;
};

/**
 * review_settled_part's answer (171). A decision made: the status it left and the one it replaced, the time of the
 * decision it replaced (null: the part was undecided) and its own, `forced` on an accept (true only where force
 * waived a moved text), and the reviewer the row records. A refusal: the function's own word, with the row's status
 * and the time of its decision on STALE_READ, and which text moved on EDITED_SINCE.
 */
export type PartReviewResult =
  | { ok: true; id: string; status: "accepted" | "rejected"; was: string; wasAt: string | null; reviewedAt: string; forced: boolean; reviewer: Reviewer | null;
      /** The flag force waived on this accept, or none. 171 records `forced` for a moved text alone, so the row does not say this. */
      writerForced: PartWriterFlag | null }
  | { ok: false; error: string; id: string; status?: string; reviewedAt?: string | null; olderEdited?: boolean; newerEdited?: boolean;
      /** On WRITER, this module's own refusal: the flag, and whether a text has moved too, which force would also waive. */
      writer?: PartWriterFlag; edited?: boolean };

/**
 * The error a brain short of migration 171 answers the decision with: the function by the seven arguments
 * reviewPart calls it with. A brain at 151 to 166 holds the six-argument form, which this never calls: that form
 * asks no actor and compares the status alone.
 */
export const PART_REVIEW_MISSING = /review_settled_part\(uuid, ?text, ?text, ?jsonb, ?boolean, ?text, ?timestamp with time zone\) does not exist/;

/**
 * Decide a part: the guard on an accept (above), 171's function, and on a decision written the reviewer the row
 * records, in one transaction. The function takes the supersession lock and the row's itself; the guard takes both
 * first, in that order, on an accept. Its seven arguments
 * are always given: where 151 was applied again by hand its six-argument form stands beside this one, and a call of
 * six arguments or fewer is refused as not unique (171's header), which a call of seven is not. A refusal writes
 * nothing. The transaction is opened at READ COMMITTED by name, which the function requires: a role or a database
 * whose default is above it would otherwise have every decision refused as a fault (review pass 1: under a role set
 * to REPEATABLE READ it was, where a proposal's decision is made).
 */
/** 029's lock, which 171's function takes first: taken here before the guard's read, in the same order. */
const REVIEW_LOCK = "ob1:supersession-review";

/**
 * The guard's read of an accept: the part under its lock, whether it is still the decision the caller read (171's own
 * comparison, to the millisecond), and who wrote each thought. Null where the function answers without the guard's
 * help: no such part, a part no longer as read, or one accepted already. Those refusals come first, so a caller is
 * not told to force an accept that its stale read would then refuse.
 */
async function writerOf(q: SQL, r: PartReviewRequest): Promise<{ flag: PartWriterFlag | null; status: string; edited: boolean } | null> {
  await q`SELECT pg_advisory_xact_lock(hashtext(${REVIEW_LOCK}))`;
  const rows = (await q`
      SELECT sp.status, sp.holder,
             (${r.was ?? null}::text IS NULL OR (sp.status = ${r.was ?? null}::text
               AND date_trunc('milliseconds', sp.reviewed_at) IS NOT DISTINCT FROM date_trunc('milliseconds', ${r.wasAt ?? null}::timestamptz))) AS as_read,
             o.metadata->>'trust' AS older_trust, n.metadata->>'trust' AS newer_trust,
             ob1_capture_only_text(sp.older_id) AS older_only, ob1_capture_only_text(sp.newer_id) AS newer_only,
             COALESCE(ob1_capturer_of(sp.older_id) = ob1_capturer_of(sp.newer_id), false) AS same_capturer,
             (sp.older_fingerprint IS DISTINCT FROM content_fingerprint_of(o.content) OR sp.newer_fingerprint IS DISTINCT FROM content_fingerprint_of(n.content)) AS edited
        FROM settled_parts sp JOIN thoughts o ON o.id = sp.older_id JOIN thoughts n ON n.id = sp.newer_id
       WHERE sp.id = ${r.id}::uuid
         FOR UPDATE OF sp`) as Record<string, unknown>[];
  const w = rows[0];
  if (!w || w.as_read !== true || w.status === "accepted") return null;
  const text = (v: unknown) => (v == null ? null : String(v));
  return {
    flag: partWriterFlag({ holder: String(w.holder), sameCapturer: w.same_capturer === true,
      older: { trust: text(w.older_trust), captureOnly: w.older_only === true }, newer: { trust: text(w.newer_trust), captureOnly: w.newer_only === true } }),
    status: String(w.status), edited: w.edited === true,
  };
}

export async function reviewPart(sql: SQL, r: PartReviewRequest): Promise<PartReviewResult> {
  return await sql.begin("ISOLATION LEVEL READ COMMITTED", async (q) => {
    // SMD-4446 PR 3b-5: an accept whose showing thought is a capture-only key's text, or of lower trust than the
    // thought that holds the statement, takes force, as a proposal's accept does for the side that stands
    // (proposal-review.ts). Read on a forced accept too, so its reply can say what the force waived.
    const writer = r.decision === "accept" ? await writerOf(q, r) : null;
    if (writer?.flag && r.force !== true) return { ok: false, error: "WRITER", id: r.id, status: writer.status, writer: writer.flag, edited: writer.edited };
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
      writerForced: r.force === true ? writer?.flag ?? null : null,
    };
  });
}
