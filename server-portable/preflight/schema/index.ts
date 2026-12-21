/**
 * preflight/schema/index.ts — the direct-connection block's areas, in the order they run (SMD-4720). preflight.ts
 * opens the one connection and calls run() inside its try; its catch reads DIRECT_CHECKS.
 */

import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import * as capture from "./capture.ts";
import * as audit from "./audit.ts";
import * as search from "./search.ts";
import * as claims from "./claims.ts";
import * as forget from "./forget.ts";
import * as plan from "./plan.ts";
import * as embedding from "./embedding.ts";
import * as passes from "./passes.ts";
import * as ledger from "./ledger.ts";
import * as workers from "./workers.ts";

/** The areas by their files' names, in the order run() runs them. */
export const AREAS = ["capture", "audit", "search", "claims", "forget", "plan", "embedding", "passes", "ledger", "workers"];

// Every check the direct-connection block owns, in the order the SQL path reports them.
// A throw anywhere in that block lands in one catch, and a check that prints
// nothing looks like one that passed — so the catch reports each of these
// that has not reported yet, rather than one name for whatever went wrong.
export const DIRECT_CHECKS = [...capture.CHECKS, ...audit.CHECKS, ...search.CHECKS, ...claims.CHECKS, ...forget.CHECKS, ...plan.CHECKS, ...embedding.CHECKS, ...passes.CHECKS, ...ledger.CHECKS, ...workers.CHECKS];

/** The areas over one connection, in AREAS' order, each handed what the ones before it found. */
export async function run(ctx: Context, s0: Base): Promise<void> {
  const s1 = { ...s0, ...(await capture.check(ctx, s0)) };
  await audit.check(ctx, s1);
  await search.check(ctx, s1);
  await claims.check(ctx, s1);
  await forget.check(ctx, s1);
  await plan.check(ctx, s1);
  const s7 = { ...s1, ...(await embedding.check(ctx, s1)) };
  await passes.check(ctx, s7);
  await ledger.check(ctx, s7);
  await workers.check(ctx, s7);
}
