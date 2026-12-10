// The validity read (SMD-3887 PR 2b): migration 149's thought_validity as an operation of the core, so the REST core
// and the MCP server answer it alike. docs/claim-validity.md decides what each state means and which record it is read
// from; the database reads them, and this file turns its answer into a value, or a fault where 149 refuses. It labels only: nothing it
// reads moves a rank, and no other read changes.

import type { Principal } from "../auth.ts";
import { labelReadAgain, labelUnreadOnce } from "../store.ts";
import type { MarkUnread, ValidityThought } from "../validity.ts";
import type { Ctx } from "./context.ts";
import { ok, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { SETTLED_LABEL, settledReason } from "./settled.ts";

/**
 * The validity read's value: the cap on distinct ids, and each thought asked for, in the order given, a repeat once.
 * `settledUnread`: why the partly settled mark was not read, each cause that holds (validity.ts's MARK_UNREAD), absent
 * where it was read or no thought was found (review pass 4: the causes were the answer's shape to tell, which REST's
 * clients could not).
 */
export type ValidityResult = { cap: number; thoughts: ValidityThought[]; settledUnread?: MarkUnread[] };
/** None: the schema holds the list to the cap, so 149 has nothing to refuse a call from here. */
export type ValidityCode = never;

export async function validity(ctx: Ctx, _principal: Principal, input: Input<"validity">): Promise<Outcome<ValidityResult, ValidityCode>> {
  const ids = input.ids.map((s) => s.trim().toLowerCase());
  const a = await (await ctx.store()).thoughtValidity(ids);
  if (a.ok) {
    // The mark's read is 163's, the one fetch and the pages make, and it says a failure as they do: once a reason,
    // under their label, until a read of the parts succeeds (review pass 4: the brain's function swallowed the
    // failure, so a client that only asked validity left no line in any log). A mark not read for the role, or by a
    // read from before the mark, is no failure of that read and says nothing here.
    // The reason is kept by the key a page's thrown failure is kept by (settledReason), so what one of them said of
    // a failure Postgres raised is not said again by the other. Not so a read the catalog rules out: the pages' store
    // asks the catalog and keeps that state under the catalog's word, and this read asks no catalog. Where 163's
    // function itself is away the pages say `no_function` and this says Postgres's 42883, a line each (review pass
    // 6: pass 5 wrote "the same key" of every failure).
    // A read of the parts succeeded where a found thought carries its mark, and only there is what was said
    // forgotten (review pass 5: "no cause named" was taken for "the mark was read". The causes are the found
    // thoughts', so a call that found none names none: on a brain whose every read of the parts fails, each
    // validity call for an id that is no thought made the pages' next failure a line in the log again). Since review
    // pass 6 the brain's function makes no read of the parts for a call that found no thought and names no state
    // for one; the rule stands as it is, since such a call proves no read. And since review pass 7 a state that an
    // answer of another build names beside no found thought is no `markFailed` (validity.ts), so it says no line.
    if (a.markFailed) {
      const { state, message } = a.markFailed;
      if (labelUnreadOnce(SETTLED_LABEL, settledReason(state, message))) console.error(`validity: the partly settled mark's read failed (${state}): ${message.slice(0, 200)}; thoughts carry settled: null`);
    } else if (a.thoughts.some((t) => t.found && Array.isArray(t.validity.settled))) labelReadAgain(SETTLED_LABEL);
    return ok({ cap: a.cap, thoughts: a.thoughts, ...(a.settledUnread ? { settledUnread: a.settledUnread } : {}) });
  }
  // The schema holds the list to the cap (at most 100 ids, so at most 100 distinct): a TOO_MANY from 149 is the
  // store's fault.
  if (a.error === "TOO_MANY") throw new Error(`thought_validity answered TOO_MANY (${a.given} over ${a.cap}) to a list the operation's schema holds to the cap`);
  // The server's own role cannot read thoughts: a fault of the deployment, not of the call (149 answers NOT_READABLE
  // where a role lacks the one table it cannot do without).
  if (a.error === "NOT_READABLE") throw new Error("thought_validity: the server's database role cannot read thoughts");
  // The schema holds the list non-empty, so 149's NO_IDS never meets a call from here.
  throw new Error("thought_validity answered NO_IDS to a list the operation's schema holds non-empty");
}
