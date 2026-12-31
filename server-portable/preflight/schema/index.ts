/**
 * preflight/schema/index.ts — the direct-connection block's areas, in the order they run (SMD-4720). preflight.ts
 * opens the one connection and calls run() inside its try; its catch reads DIRECT_CHECKS.
 *
 * A new check: its add() calls go in the area whose rows it sits among (each file's header names them), and its name
 * in that area's CHECKS at the place of its first add(). A value an earlier area found is read through the reading
 * area's Pick<…Out, …>, and the earlier area returns it; run() spreads capture's and embedding's returns over the
 * base for the areas after them, so a value from another area needs run() to spread that area's return too, or tsc
 * fails. A check that can run and add no row needs a flag in state.ts's Quiet that preflight.ts's catch reads, as
 * the review list's does, or a later throw has the catch call it unreached. A new area is a file here, named in
 * AREAS, called in run() in that order and spread into DIRECT_CHECKS. test-preflight [4] fails until AREAS, run(),
 * each CHECKS and the add() calls agree.
 *
 * [4] reads a check's name from its add() call, bare or a method's such as ctx's (but not one on a Set the file makes
 * or types as one), so the call names it as one string literal. A name computed from data (an
 * add() whose first argument is anything else, as plan.ts's loop over db/plan-config.mjs's memoryRows) is listed in
 * [4]'s COMPUTED instead: the area, the call as the area spells it, and every name it can add, each in that area's
 * CHECKS where the call stands. [4] fails a computed call COMPUTED does not list, and an entry whose call has gone
 * or been respelt (SMD-5610).
 *
 * A new check catches its own errors, as the others do (SMD-2062): a throw inside an area lands in preflight.ts's
 * catch, and every check after it then says only that it was not reached. A remedy sentence lives in the area that
 * adds its row, or in shared.ts when two areas read it. test-schema part 1 [31] reads preflight.ts and every module
 * under preflight/ for the functions its REMEDIED list names: a remedy saying which file last defines one ("NNN last
 * defines …") must name that file whole. A remedy that only applies a file is held by nothing there (SMD-5096).
 * capture.ts holds the THEN_ chains most remedies share; audit.ts and plan.ts build a few of their own. For a
 * migration a check finds absent, the remedy is capture's ledgerRemedy(migration, apply), `migration` the file's
 * three-digit prefix ("046"): the migrator's re-run when the ledger records it; else `apply`, followed for some
 * migrations (042, 046, 055, 060, 061, 073, 079, 134, 139, 169) by the later files the migrator would run after it;
 * and where the ledger cannot be read, a clause giving the re-run if it records the migration after all. Beside it
 * capture hands on ledgerPresent (schema_migrations exists), ledgerRead (this role read its names) and whyUnread
 * (why it could not, in a remedy's words).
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
import * as runs from "./runs.ts";

/** The areas by their files' names, in the order run() runs them. */
export const AREAS = ["capture", "audit", "search", "claims", "forget", "plan", "embedding", "passes", "ledger", "workers", "runs"];

// Every check the direct-connection block owns, in the order they report.
// A throw anywhere in that block lands in one catch, and a check that prints
// nothing looks like one that passed — so the catch reports each of these
// that has not reported yet, rather than one name for whatever went wrong.
export const DIRECT_CHECKS = [...capture.CHECKS, ...audit.CHECKS, ...search.CHECKS, ...claims.CHECKS, ...forget.CHECKS, ...plan.CHECKS, ...embedding.CHECKS, ...passes.CHECKS, ...ledger.CHECKS, ...workers.CHECKS, ...runs.CHECKS];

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
  await runs.check(ctx, afterEmbedding);
}
