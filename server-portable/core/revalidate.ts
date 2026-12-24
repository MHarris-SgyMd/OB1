// The revalidation read (SMD-3900 PR 1): before a consequential step, a client gives the ids it read at the versions it
// read them, and the brain answers for each whether it is still at that version, and whether it is fit to act on and
// why not. One read of SMD-3887's thought_validity for the ids (migration 165), the version compared, and the
// eligibility rule applied (core/eligible.ts). The brain keeps no record of what a client read: the client holds the
// versions, from each hit of search_thoughts, list_thoughts and fetch (PR 2, core/versions.ts) or from a validity read.
//
// A version is a thought's content fingerprint, and the seq of the newest event in its audit log (the record's row 7).
// `textMoved` compares the fingerprint alone: an edit of the text as the fingerprint reads it, which folds case and
// spacing, and is the stored key, which a write outside the brain's own functions can leave behind (review pass 1).
// `moved` compares what the client held, either part: an edit, or any later event on the thought (a metadata change, a
// trust change). A seq held as null is a thought read at no event, as validity gives one whose log holds none, and is
// compared (review pass 1: the schema refused it); a seq not given is not, nor one given beside `auditUnread: true`,
// which a hit's version carries where the log could not be read when it was read (PR 2's review pass 2: a hit's version
// given whole was refused for that key, and its seq of null, given alone, read later as an event since). Where the
// audit log could not be read now (`unread` names `audit`), the seq reads null for every thought, and the seq is not
// compared. Neither says whether the thought may be acted on: a thought superseded since writes its event on the
// thought that supersedes it, and answers unmoved and not eligible, superseded — until sleep's window pass closes its
// valid window (SMD-2011, migration 179), an update event on the thought itself, after which it answers moved (the
// maintainer, 2026-12-21: a close is a real change to the thought's record, and moves its version).

import type { Principal } from "../auth.ts";
import type { ValidityThought } from "../validity.ts";
import type { Ctx } from "./context.ts";
import { eligibilityOf, type IneligibleReason } from "./eligible.ts";
import { ok, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";

/**
 * A thought's version: its content fingerprint and its newest audit seq (null where its log holds no event, and
 * wherever the audit log could not be read: `auditUnread`).
 */
export type ThoughtVersion = { fingerprint: string; seq: number | null };

/**
 * One thought as revalidated, in the order asked (a repeat answered again, against its own held version):
 * - `held`: the version the client gave, each part null where it gave none (a seq given as null reads null too);
 * - `now`: the thought's version now, null for an id that is no thought;
 * - `moved`: a part held differs from now (null where neither was compared, or the thought is gone);
 * - `textMoved`: the fingerprint held differs from now (null where none was held, or the thought is gone);
 * - `seqMoved`: the seq held differs from now (null where it was not compared: none given, the audit log unread, or the
 *   thought gone), so a reader knows which parts `moved` rests on (review pass 3);
 * - `auditUnread`: the audit log could not be read now, so the seq was not compared and an event since cannot be seen
 *   (review pass 2: `moved` read false over it, with nothing to say so);
 * - `eligible` and `reasons`: the rule's verdict, every reason that holds, none when eligible;
 * - `othersMoved`: the other thoughts whose edit or removal alone made a lineage row of this one stale, a row the rule
 *   does not count (from stale rows only: a requested row counts, and names none).
 */
export type RevalidatedThought = {
  id: string;
  found: boolean;
  held: { fingerprint: string | null; seq: number | null };
  now: ThoughtVersion | null;
  moved: boolean | null;
  textMoved: boolean | null;
  seqMoved: boolean | null;
  auditUnread: boolean;
  eligible: boolean;
  reasons: IneligibleReason[];
  othersMoved: string[];
};
export type RevalidateResult = { cap: number; thoughts: RevalidatedThought[] };
/** None: the schema holds the list to the cap, so thought_validity has nothing to refuse a call from here. */
export type RevalidateCode = never;

/** One held version against the thought as read now. */
export function revalidated(held: { id: string; fingerprint?: string; seq?: number | null; auditUnread?: boolean }, t: ValidityThought): RevalidatedThought {
  const { eligible, reasons, othersMoved } = eligibilityOf(t);
  // A seq read under an unread log says nothing: held as none. The input refuses a number beside it (PR 2's review
  // pass 3), so what `held` echoes, null, is what was given.
  const seqHeld = held.auditUnread === true ? undefined : held.seq;
  const fingerprint = held.fingerprint ?? null, seq = seqHeld ?? null;
  const auditUnread = t.unread.includes("audit");
  if (!t.found) return { id: held.id, found: false, held: { fingerprint, seq }, now: null, moved: null, textMoved: null, seqMoved: null, auditUnread, eligible, reasons, othersMoved };
  const now = { fingerprint: t.version.fingerprint, seq: t.version.seq };
  // The input is lower-cased; the stored key is compared in the same case (review pass 2: a key stored in capitals by a
  // write outside the brain's functions read as moved).
  const textMoved = fingerprint === null ? null : fingerprint !== now.fingerprint.toLowerCase();
  const seqMoved = seqHeld === undefined || auditUnread ? null : seq !== now.seq;
  const moved = textMoved === null && seqMoved === null ? null : textMoved === true || seqMoved === true;
  return { id: held.id, found: true, held: { fingerprint, seq }, now, moved, textMoved, seqMoved, auditUnread, eligible, reasons, othersMoved };
}

export async function revalidate(ctx: Ctx, _principal: Principal, input: Input<"revalidate">): Promise<Outcome<RevalidateResult, RevalidateCode>> {
  const asked = input.thoughts.map((t) => ({ ...t, id: t.id.trim().toLowerCase() }));
  const a = await (await ctx.store()).thoughtValidity([...new Set(asked.map((t) => t.id))]);
  if (a.ok) {
    const byId = new Map(a.thoughts.map((t) => [t.id, t]));
    return ok({
      cap: a.cap,
      thoughts: asked.map((h) => {
        const t = byId.get(h.id);
        // The read answers every id it was given: one missing from its answer is the store's fault, not a thought gone.
        if (!t) throw new Error(`thought_validity answered no row for ${h.id}`);
        return revalidated(h, t);
      }),
    });
  }
  // As the validity read (core/validity.ts): the schema holds the list to the cap and non-empty, so a refusal of either
  // is the store's fault; a role that cannot read thoughts is the deployment's.
  if (a.error === "TOO_MANY") throw new Error(`thought_validity answered TOO_MANY (${a.given} over ${a.cap}) to a list the operation's schema holds to the cap`);
  if (a.error === "NOT_READABLE") throw new Error("thought_validity: the server's database role cannot read thoughts");
  throw new Error("thought_validity answered NO_IDS to a list the operation's schema holds non-empty");
}
