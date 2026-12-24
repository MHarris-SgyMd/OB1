// The review list (SMD-4596 PR 3): of the work already claimed, what the
// maintainer should review or merge next, as one read of migration 159's
// review_list, each row's claim place read beside it by the store (SMD-5193
// PR 3). A read: the database decides the rows, their states and the
// order; this file turns the caller's arguments into the call and answers
// 122's refusal of the call's weights as REFUSED_WEIGHTS, the agenda's code.
// A brain before 159, and a role that may not read the claims or what the
// score reads, are faults: the first names the migration in its hint, the
// second says the table or the groups, and the fix, in the database's own
// words.

import type { Principal } from "../auth.ts";
import type { PriorityWeights, ReviewListResult } from "../store.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { weightsRefused } from "./weights.ts";

export type { ReviewListResult };
/** The review list's answer: the store's, and the weights the call passed, null for the defaults (as the agenda echoes them). */
export type ReviewListAnswer = ReviewListResult & { weights: Partial<PriorityWeights> | null };
export type ReviewListCode = "REFUSED_WEIGHTS";

export async function reviewList(ctx: Ctx, _principal: Principal, input: Input<"review_list">): Promise<Outcome<ReviewListAnswer, ReviewListCode>> {
  // The call's own weights: none given, or an empty set, is the defaults.
  const weights = input.weights && Object.keys(input.weights).length ? input.weights : undefined;
  let r: ReviewListResult;
  try {
    r = await (await ctx.store()).reviewList({
      limit: input.limit,
      ...(input.rise_hours === undefined ? {} : { riseHours: input.rise_hours }),
      ...(weights ? { weights } : {}),
    });
  } catch (e) {
    // The weights 122 refused (22023, its words naming the weight): the caller's to mend, 400, not a fault.
    const bad = weightsRefused(e, weights);
    if (bad) return refuse(bad);
    throw e;
  }
  return ok({ ...r, weights: weights ?? null });
}
