// The support reads (SMD-3896 PR 2): migration 173's support_of and support_dependents as operations of the core, so
// the REST core and the MCP server answer them alike. docs/support-records.md decides what each state means; the
// database reads them, and this file turns its answer into a value. Neither refuses a thought that is not there:
// thought_support answers found false, as the validity read answers it, and thought_dependents answers no rows. The
// write is capture_thought's and update_thought's `support` argument (writes.ts's writeSupport).

import type { Principal } from "../auth.ts";
import type { SupportDependent, SupportRead } from "../support.ts";
import type { Ctx } from "./context.ts";
import { ok, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";

export type ThoughtSupportResult = SupportRead;
/** None: an id that is no thought is an answer, found false. */
export type ThoughtSupportCode = never;
/** What rests on the thought, the first `limit` rows, and whether more stand beyond them. */
export type ThoughtDependentsResult = { dependents: SupportDependent[]; truncated: boolean };
/** None: the schema holds the limit to 1..1999, one under support_dependents' own clamp (2000). */
export type ThoughtDependentsCode = never;

export async function thoughtSupport(ctx: Ctx, _principal: Principal, input: Input<"thought_support">): Promise<Outcome<ThoughtSupportResult, ThoughtSupportCode>> {
  return ok(await (await ctx.store()).supportOf(input.id.trim().toLowerCase(), { provenance: true }));
}

export async function thoughtDependents(ctx: Ctx, _principal: Principal, input: Input<"thought_dependents">): Promise<Outcome<ThoughtDependentsResult, ThoughtDependentsCode>> {
  // One row past the limit, so a page that fills it says whether more stand. The schema's cap is one under
  // support_dependents' own clamp (2000, 173), so the row past the page is always one it gives and `truncated` is
  // exact at every limit (review pass 1: at a cap of 2000 a full page holding every row read truncated).
  const rows = await (await ctx.store()).supportDependents(input.id.trim().toLowerCase(), input.limit + 1);
  const truncated = rows.length > input.limit;
  return ok({ dependents: rows.slice(0, input.limit), truncated });
}
