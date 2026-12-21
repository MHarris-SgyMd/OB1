/**
 * preflight/schema/index.ts — the direct-connection block's areas, in the order they run (SMD-4720). preflight.ts
 * opens the one connection and calls run() inside its try; its catch reads DIRECT_CHECKS.
 *
 * A new check: its add() goes in the area that owns its migration, and its name in that area's CHECKS where the
 * source first adds it. A value an earlier area found is read through the area's Pick<…Out, …>, and that area
 * returns it. A new area is a file here, named in AREAS, called in run() in that order and spread into
 * DIRECT_CHECKS. test-preflight [4] fails until these agree.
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

/**
 * The areas over one connection, in AREAS' order, each handed what the ones before it found. An area's return is
 * spread over the base, so a key it returns must not be one of Base's (sql, results, …), or it would replace it.
 */
export async function run(ctx: Context, s0: Base): Promise<void> {
  const afterCapture = { ...s0, ...(await capture.check(ctx, s0)) };
  await audit.check(ctx, afterCapture);
  await search.check(ctx, afterCapture);
  await claims.check(ctx, afterCapture);
  await forget.check(ctx, afterCapture);
  await plan.check(ctx, afterCapture);
  const afterEmbedding = { ...afterCapture, ...(await embedding.check(ctx, afterCapture)) };
  await passes.check(ctx, afterEmbedding);
  await ledger.check(ctx, afterEmbedding);
  await workers.check(ctx, afterEmbedding);
}
