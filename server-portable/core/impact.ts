// What correcting a thought touches (SMD-3897 PR 2): migration 177's thought_impact as an operation of the core, so the
// REST core and the MCP server answer it alike. The database walks, orders and pages; this file binds the page's cursor
// to its walk, which 177 leaves to its caller (it checks a key's shape alone, and a key from another walk is shaped as
// one), and turns the answer into a value. An id that is no thought is an answer, found false, as thought_support's is.

import type { Principal } from "../auth.ts";
import type { ImpactRead } from "../impact.ts";
import type { Ctx } from "./context.ts";
import { impactCursor, parseImpactCursor } from "./list-cursor.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";

/** The report, its page's cursor bound to the walk (null on the last page) in place of 177's bare key. */
export type ThoughtImpactResult =
  | (Omit<Extract<ImpactRead, { found: true }>, "next"> & { cursor: string | null })
  | Extract<ImpactRead, { found: false }>;
/** A cursor not of this tool's shape, or one made under another walk: another thought, version asked about or bounds. */
export type ThoughtImpactCode = "REFUSED_CURSOR";

export async function thoughtImpact(ctx: Ctx, _principal: Principal, input: Input<"thought_impact">): Promise<Outcome<ThoughtImpactResult, ThoughtImpactCode>> {
  const thought = input.id.trim().toLowerCase();
  const walk = { thought, replaced: input.fingerprint ?? null, maxDepth: input.max_depth, workCap: input.work_cap };
  const cur = input.after === undefined ? undefined : parseImpactCursor(input.after);
  if (cur === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: input.after ?? "", reason: "shape" });
  // A key read from another walk orders the same way and would page this one from a place in another's order: 177
  // would take it, so the walk it was made under is asked here.
  if (cur && (cur.thought !== walk.thought || cur.replaced !== walk.replaced || cur.maxDepth !== walk.maxDepth || cur.workCap !== walk.workCap)) {
    return refuse({ code: "REFUSED_CURSOR", retryable: false, value: input.after ?? "", reason: "filters" });
  }
  const read = await (await ctx.store()).thoughtImpact(thought, { fingerprint: walk.replaced, maxDepth: walk.maxDepth, workCap: walk.workCap, after: cur?.key ?? null, limit: input.limit });
  if (!read.found) return ok(read);
  const { next, ...report } = read;
  return ok({ ...report, cursor: next === null ? null : impactCursor({ ...walk, key: next }) });
}
