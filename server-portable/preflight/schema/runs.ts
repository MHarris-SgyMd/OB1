/**
 * preflight/schema/runs.ts — the runs' tables and the server role's grant on them (SMD-5501 PR 2): a row of
 * preflight's direct-connection block. index.ts's run() calls the areas in order over one connection inside
 * preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet reported warns with the
 * error, and each later one is skipped as not reached.
 */

import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["runs"];

/** The privileges the REST core needs on each of migration 180's tables: it opens, spends, closes and deletes. */
const RUN_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const RUN_TABLES = ["coordinator_runs", "coordinator_run_inputs"];
const PRUNE_FN = "prune_coordinator_runs(integer)";
const APPLY_180 = "Apply db/migrations/180_coordinator_runs.sql.";

/**
 * Migration 180's runs (SMD-5500), which the REST core opens, serves, closes and sweeps (SMD-5501): both tables,
 * the retention function, and the server role's privileges on the tables. The `runs` group is granted by name alone
 * (db/grants.mjs NAMED_ONLY_GRANT_GROUPS), so a role without it is the usual case for a server that is no stack's
 * REST core: that is a warning only where the key list holds a `run` or a `coordinate` key, which says runs are meant
 * to be served here. What then fails is whatever needs the missing privilege: the row names each one missing and
 * says no more of which call that is. On a brain before 180 the row is not there: the ledger row says a brain is
 * behind.
 */
export async function check(ctx: Context, s: Base & Pick<CaptureOut, "ledger" | "ledgerPresent" | "ledgerRead" | "ledgerRemedy" | "whyUnread">): Promise<void> {
  const { add, runRetention } = ctx;
  const { quiet, sql, accessKeys, ledger, ledgerPresent, ledgerRead, ledgerRemedy, whyUnread } = s;
  const read = await sql.unsafe(`
          SELECT ARRAY(SELECT t FROM unnest($1::text[]) WITH ORDINALITY AS x(t, o) WHERE to_regclass('public.' || t) IS NULL ORDER BY o) AS absent,
                 to_regprocedure('public.${PRUNE_FN}') IS NOT NULL AS has_prune,
                 -- CASE, not AND: has_table_privilege raises for a table not there.
                 ARRAY(SELECT t || ' (' || p || ')' FROM unnest($1::text[]) WITH ORDINALITY AS x(t, o) CROSS JOIN unnest($2::text[]) WITH ORDINALITY AS y(p, q)
                        WHERE CASE WHEN to_regclass('public.' || t) IS NULL THEN false ELSE NOT has_table_privilege('public.' || t, p) END ORDER BY o, q) AS ungranted`, [RUN_TABLES, RUN_PRIVILEGES])
    .then((r) => r as { absent: string[]; has_prune: boolean; ungranted: string[] }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  const row = Array.isArray(read) ? read[0] : null;
  const serviceKeys = accessKeys.keys.filter((k) => k.scope === "run" || k.scope === "coordinate").map((k) => k.name);
  const gone = row ? [...row.absent, ...(row.has_prune ? [] : [PRUNE_FN])] : [];
  if (!row) {
    add("runs", "warn", `could not verify: ${(read as Error).message}`, "The check reads coordinator_runs, coordinator_run_inputs and prune_coordinator_runs in public, and this role's privileges on the tables; the message says why it failed.");
  } else if (gone.length && ledger.has("180")) {
    // Recorded and not there (a --baseline adoption, a dropped table or function): with a table gone no run can be
    // opened, served or swept; with the function alone, no closed run's row is deleted.
    add("runs", "fail", `migration 180's ${gone.join(", ")} missing though the ledger records 180; ${row.absent.length ? "no run can be opened, served or closed, and the REST core's run sweep idles" : "the REST core's run sweep cannot delete closed runs past retention, though runs open and close"}`, ledgerRemedy("180", APPLY_180));
  } else if (gone.length && ledgerPresent && !ledgerRead) {
    add("runs", "warn", `${gone.join(", ")} missing, and ${whyUnread}, so whether migration 180 is recorded is unknown; ${row.absent.length ? "no run can be opened until it is there" : "closed runs are not deleted past retention until it is there"}`, ledgerRemedy("180", APPLY_180));
  } else if (gone.length) {
    // A brain before 180: nothing to say.
    quiet.runs = true;
  } else if (row.ungranted.length && serviceKeys.length) {
    add("runs", "warn", `the server's role lacks ${row.ungranted.join(", ")}, and the key list holds ${serviceKeys.join(", ")}: the REST core opens, serves, closes and deletes runs with all four privileges on both tables, so what needs a missing one answers STORE_UNAVAILABLE; the run sweep is idle without what a close needs, and deletes nothing without DELETE on coordinator_runs; a run opened that cannot then be closed stays open, its input with it`,
        "Grant the runs group to the REST core's role, and to no other: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups runs (db/README.md, Grants for a capturing role). A plain --grant leaves this group out.");
  } else if (row.ungranted.length) {
    add("runs", "ok", `the server's role lacks ${row.ungranted.join(", ")}, and the key list holds no run or coordinate key: no run is served here (the runs group is granted by name alone, to the REST core of a stack that runs plugin workflows)`);
  } else {
    add("runs", "ok", `coordinator_runs and its inputs present; the server's role opens, closes and sweeps runs, each closed at its deadline if nothing else closed it, and a closed run's row kept ${runRetention.days === null ? "until OB1_RUN_RETENTION_DAYS reads (the run retention row)" : `${runRetention.days} day${runRetention.days === 1 ? "" : "s"}`}`);
  }
}
