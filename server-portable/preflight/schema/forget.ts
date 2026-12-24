/**
 * preflight/schema/forget.ts — the forget definer, and what a forgotten thought leaves (SMD-4720): rows of
 * preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over one
 * connection inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet
 * reported warns with the error, and each later one is skipped as not reached.
 */

import { sqlState } from "../../sqlstate.ts";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["forget definer", "forgotten"];

/** How long preflight's `forgotten` row may read the stores (SMD-1723 PR 2): it gates the start. */
const FORGOTTEN_TIMEOUT_MS = 10_000;

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "ledgerRemedy">): Promise<void> {
  const { add } = ctx;
  const { sql, ledgerRemedy } = s;
  /**
   * Forgetting (SMD-1723 PR 2). `forget definer`: 144 made forget_thought a SECURITY DEFINER wrapper over 139's
   * body, its search_path pinned, and revoked it from PUBLIC; a re-applied 139 (CREATE OR REPLACE) puts the body
   * back under that name, running as its caller — the server's role meeting every store's privilege, or none. And whether
   * the server's role may run it at all: EXECUTE is the `server` group's, soft — without it the forget tool alone
   * fails. `forgotten`, the ticket's Work 3: every forgotten thought a store still holds the id or the text of
   * (144's ob1_forget_leftovers) — a write that raced the forget (SMD-4299) — named, since the brain promised those
   * gone. A warning, not the ticket's failure: preflight gates the server's start, and the sweep — a second
   * forget — runs through the server; the brain serves correctly meanwhile. Nothing to read before 144: a skip.
   */
  {
    const fRows = await sql.unsafe(`
            SELECT to_regprocedure('public.ob1_forget_leftovers()') IS NOT NULL AS has_144,
                   (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure('public.forget_thought(uuid, jsonb, boolean)')) AS definer,
                   (SELECT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%pg_temp')
                      FROM pg_proc p WHERE p.oid = to_regprocedure('public.forget_thought(uuid, jsonb, boolean)')) AS pinned,
                   CASE WHEN to_regprocedure('public.forget_thought(uuid, jsonb, boolean)') IS NULL THEN NULL
                        ELSE has_function_privilege('public.forget_thought(uuid, jsonb, boolean)', 'EXECUTE') END AS may,
                   -- 181 (SMD-5472): its helper stands, and the wrapper is 181's, listing the support dependents.
                   to_regprocedure('public.ob1_forget_stripped(uuid, uuid)') IS NOT NULL AS has_181,
                   (SELECT p.prosrc LIKE '%ob1:forget-lists-support-dependents%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.forget_thought(uuid, jsonb, boolean)')) AS lists_181`)
      .then((r) => r as { has_144: boolean; definer: boolean | null; pinned: boolean | null; may: boolean | null; has_181: boolean; lists_181: boolean | null }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const fd = Array.isArray(fRows) ? fRows[0] : null;
    if (!fd) {
      add("forget definer", "warn", `could not verify: ${(fRows as Error).message}`, "The check reads forget_thought in pg_proc; the message says why it failed.");
    } else if (!fd.has_144) {
      add("forget definer", "skip", "not checked — ob1_forget_leftovers does not exist (migration 144 not applied)");
    } else if (fd.definer !== true || fd.pinned !== true) {
      add("forget definer", "warn", "forget_thought runs as its caller, not its owner: a re-applied 139 put its body back in place of 144's SECURITY DEFINER wrapper, so the forget tool fails for any role but the owner's, naming the first store it may not touch",
          ledgerRemedy("144", "Re-apply db/migrations/144_forget_thought_definer.sql."));
    } else if (fd.has_181 && fd.lists_181 !== true) {
      add("forget definer", "warn", "forget_thought is 144's wrapper where 181 stands: a re-applied 144 put it back, so a forget runs as its owner but names no thought whose support record rests on the forgotten one (support_dependents), and nobody is told to review those",
          ledgerRemedy("181", "Apply db/migrations/181_forget_and_support.sql."));
    } else if (fd.may !== true) {
      add("forget definer", "warn", "the server's role holds no EXECUTE on forget_thought: the forget tool fails naming the function, and nothing else does",
          "Grant the server group (SMD-1723): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups server (db/README.md, Grants for a capturing role).");
    } else {
      add("forget definer", "ok", "forget_thought runs as its owner, its search_path pinned; the server's role may run it");
    }

    if (!fd?.has_144) {
      add("forgotten", "skip", fd ? "not checked — ob1_forget_leftovers does not exist (migration 144 not applied)" : "not checked — forget_thought could not be read (the row above)");
    } else {
      // Bounded: preflight gates the start, and the read is every store's (review pass 1 measured 12 s at
      // 300,000 logged searches before it read each store once).
      const left = await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL statement_timeout = '${FORGOTTEN_TIMEOUT_MS}ms'`);
        return (await tx.unsafe(`SELECT thought_id::text AS id, store, n::int AS n FROM ob1_forget_leftovers()`)) as { id: string; store: string; n: number }[];
      }).then((r) => r, (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
      if (!Array.isArray(left) && sqlState(left) === "57014") {
        add("forgotten", "warn", `not checked: reading every store forget_thought reaches took longer than ${FORGOTTEN_TIMEOUT_MS / 1000} s`,
            "Run it by hand, unbounded: SELECT thought_id, store, n FROM ob1_forget_leftovers(); a row is a forgotten thought a store still holds, which forget_thought again sweeps.");
      } else if (!Array.isArray(left)) {
        add("forgotten", "warn", `could not verify: ${left.message}`,
          "ob1_forget_leftovers reads every store forget_thought reaches, as its owner (migration 144); a role without EXECUTE on it is granted the server group: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups server.");
      } else if (left.length) {
        const byId = new Map<string, string[]>();
        for (const r of left) byId.set(r.id, [...(byId.get(r.id) ?? []), `${r.store} ${r.n}`]);
        const named = [...byId.entries()].slice(0, 5).map(([id, stores]) => `${id} (${stores.join(", ")})`);
        add("forgotten", "warn", `${byId.size} forgotten thought(s) still held by a store, which the brain promised gone: ${named.join("; ")}${byId.size > 5 ? `; and ${byId.size - 5} more` : ""}`,
            "A write that raced the forget left these (SMD-4299). Forget each again — the forget_thought tool with the id as `confirm`, or SELECT forget_thought('<id>'::uuid); a second forget sweeps what the first could not see. SELECT thought_id, store, n FROM ob1_forget_leftovers() lists them all.");
      } else {
        add("forgotten", "ok", "no store holds the id or the text of a forgotten thought");
      }
    }
  }
}
