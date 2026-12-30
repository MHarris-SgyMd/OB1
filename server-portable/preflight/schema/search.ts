/**
 * preflight/schema/search.ts — the keyword and hybrid searches, the stats summary, and provenance (SMD-4720): rows
 * of preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over
 * one connection inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet
 * reported warns with the error, and each later one is skipped as not reached.
 */

import { THOUGHT_STATS_SHIPPED_RE } from "../../../db/plan-config.mjs";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";
import { THEN_189 } from "./plan.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["keyword search", "hybrid search", "stats summary", "provenance"];

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "ledgerRemedy">): Promise<void> {
  const { add } = ctx;
  const { sql, ledgerRemedy } = s;
  /**
   * Migration 012's function, checked because the tool that calls it is
   * registered unconditionally.
   *
   * A server built after SMD-944 running against a database still at 011
   * advertises `search_thoughts_keyword` in tools/list and answers every
   * call to it with `function search_thoughts_keyword(unknown) does not
   * exist`. Nothing else notices: the handshake succeeds, the liveness
   * probe passes, the other eight tools work. That is precisely the
   * failure preflight exists to convert into a startup message, and every
   * other migration that backs a registered feature is already checked
   * by it — 004, 008, 010, 011. This one was missed.
   *
   * A failure rather than a warning, matching `atomic capture` and `audit
   * trail`: the absence does not degrade the tool, it breaks it. The
   * compose stack runs the migrator to completion before the server
   * starts, so the ordinary upgrade path never reaches this.
   */
  const keyword = await sql`
          SELECT count(*)::int AS c FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'search_thoughts_keyword' AND n.nspname = 'public'`;
  if (Number(keyword[0].c) >= 1) add("keyword search", "ok", "search_thoughts_keyword present");
  else add("keyword search", "fail",
           "search_thoughts_keyword is missing, but the tool that calls it is registered — every call to it would fail",
           "Apply db/migrations/012_search_thoughts_keyword.sql. Then db/migrations/074_min_trust.sql, its last definer: 012's file alone re-creates the 4-argument form, without min_trust and with ROWS 1000 (SMD-1724).");

  /**
   * Migration 017's function. `search` and `search_thoughts` call it
   * unconditionally since SMD-958, so a database that stops at 016 breaks
   * the two most-used tools rather than a new one — the same shape of
   * failure as the 012 check above, on a bigger surface, same severity.
   */
  const hybrid = await sql`
          SELECT count(*)::int AS c FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'search_thoughts_hybrid' AND n.nspname = 'public'`;
  if (Number(hybrid[0].c) >= 1) add("hybrid search", "ok", "search_thoughts_hybrid present");
  else add("hybrid search", "fail",
           "search_thoughts_hybrid is missing, but search and search_thoughts call it — every semantic search would fail",
           "Apply the migrations through db/migrations/027_search_thoughts_relative_floor.sql (017_search_thoughts_hybrid.sql defines it; 020_match_thoughts_recency.sql redefines it with the arguments the server sends; 027's body is the one that stands — stopping at 020 would leave 020's body over 027's). Then db/migrations/074_min_trust.sql, 075_min_trust_hybrid.sql and 077_references_settled.sql: 020's file re-creates match_thoughts' 6-argument form, which beside 074's 7-argument one makes every 6-argument call 'function is not unique', 075 last defines the hybrid, its 8-argument min_trust form beside the 7 (SMD-1724), and 077 search_thoughts_current's 8-argument body (SMD-2271)." + THEN_189);

  /**
   * Migration 024's function. On the SQL path thought_stats calls
   * thought_stats_summary() to aggregate the whole corpus in one statement
   * (SMD-1249); a database that stops at 023 has the tool registered but no
   * function behind it, so every thought_stats call fails with `function
   * thought_stats_summary() does not exist` while the other tools work —
   * the same shape the keyword and hybrid checks above convert to a startup
   * message. A fail, not a warn: the absence breaks the tool, it does not
   * degrade it.
   */
  const stats = await sql`
          SELECT p.prosrc AS src FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'thought_stats_summary' AND n.nspname = 'public'`;
  // And whose body (SMD-1250): 024 took this function from the
  // edge-function-cost-optimization recipe (retired by SMD-1800) and hardened it — topics and
  // people unnested only when they are arrays, null elements dropped. The
  // recipe's migration, pasted onto a migrated brain, puts the recipe's
  // body back under the same signature with no error, and thought_stats
  // then raises on the first thought whose topics hold a null element.
  if (stats.length === 0) add("stats summary", "fail",
           "thought_stats_summary is missing, but thought_stats calls it on the SQL path — every thought_stats call would fail",
           ledgerRemedy("024", "Apply db/migrations/024_thought_stats_summary.sql."));
  else if (!stats.some((s: { src: string }) => THOUGHT_STATS_SHIPPED_RE.test(String(s.src)))) add("stats summary", "warn",
           "thought_stats_summary present, but its body is not 024's — it does not guard the topics array by type, so a thought whose topics hold a null element or are not an array makes every thought_stats call raise (field name must not be null) — a CREATE OR REPLACE from outside the migrations put another there (the edge-function-cost-optimization recipe's migration, which 024 took this function from)",
           ledgerRemedy("024", "Apply db/migrations/024_thought_stats_summary.sql."));
  else add("stats summary", "ok", "thought_stats_summary present, 024's body");

  /**
   * Migration 025's provenance functions (SMD-1253). trace_provenance and
   * find_derivatives back the store's read methods, and 025 also teaches
   * upsert_thought to write derived_from/supersedes and the search tools to
   * label a superseded hit. A database that stops at 024 has the OLD
   * upsert_thought, which ignores the derived_from/supersedes envelope keys
   * SILENTLY — a capture that names a source or a supersession is accepted
   * and the provenance dropped — and lacks the read/label functions. A
   * fail, not a warn: the write path accepts input it cannot honour, the
   * exact silent-and-wrong shape Daemonic Brain removes. (SQL-only, like
   * the checks around it; the store's label lookup is best-effort so search
   * itself survives a pre-025 schema — this check is how the operator
   * learns why the labels never appear.)
   */
  const prov = await sql`
          SELECT
            count(*) FILTER (WHERE p.proname = 'trace_provenance')::int AS t,
            count(*) FILTER (WHERE p.proname = 'find_derivatives')::int AS f,
            bool_or(p.proname = 'trace_provenance' AND p.prosrc LIKE '%ob1:provenance-walk-bounded%') AS bounded
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname IN ('trace_provenance', 'find_derivatives') AND n.nspname = 'public'`;
  // Per function, not a combined count: a double-overload of one plus the
  // other absent must still fail, as the sibling signature checks do
  // (review pass 1, SMD-1253). And whose body: 026 redefined
  // trace_provenance as a walk-global BFS under the sentinel
  // `ob1:provenance-walk-bounded` (SMD-1288); 025 re-applied by hand puts
  // 025's per-path walk back with no error. Upstream's provenance-chains
  // body, under the same signature, does NOT install over it — its
  // RETURNS TABLE differs, so CREATE OR REPLACE fails on the return type
  // — but does after the DROP its own rollback runs, and the migrator's
  // re-run then fails on the same return type until both functions are
  // dropped again (SMD-1250, fourth review pass, which ran it).
  const DROP_FIRST = " If the body there returns other columns than 026's (upstream's provenance-chains, installed after a DROP), the re-run fails with 'cannot change return type': run DROP FUNCTION trace_provenance(uuid, int, int), find_derivatives(uuid, int); first.";
  if (Number(prov[0].t) >= 1 && Number(prov[0].f) >= 1) {
    if (prov[0].bounded) add("provenance", "ok", "trace_provenance and find_derivatives present; trace_provenance's body is 026's, the walk bounded");
    else add("provenance", "warn",
             "trace_provenance and find_derivatives present, but trace_provenance's body is not 026's — the bounded walk's sentinel is absent — so a CREATE OR REPLACE from outside the migrations put another there (025 re-applied by hand, or upstream's provenance-chains body after a DROP): a dense derivation graph expands multiplicatively again and a trace can run to the statement timeout (SMD-1288)",
             ledgerRemedy("026", "Apply db/migrations/026_trace_provenance_bounded.sql.") + DROP_FIRST);
  } else add("provenance", "fail",
           "migration 025's provenance functions are missing, but capture_thought accepts derived_from/supersedes (silently dropped by the pre-025 upsert_thought) and search labels superseded hits",
           ledgerRemedy("025", "Apply db/migrations/025_thought_provenance.sql."));
}
