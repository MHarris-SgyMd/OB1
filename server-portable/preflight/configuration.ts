/**
 * preflight/configuration.ts — the store selection row: the first row of every report (SMD-4720).
 */

import { DEFAULT_STORE, POSTGREST_RETIRED } from "../store.ts";
import type { Context } from "./context.ts";

// ── Configuration ────────────────────────────────────────────────────────────

export function check(ctx: Context): void {
  const { add, env, store } = ctx;
  // The SQL store is the only one (change 97 made it the default, SMD-1797;
  // SMD-3152 retired the PostgREST store and its Workers target). A PostgREST
  // selection is refused by name, as createStore refuses it.
  if (store === "postgrest") {
    add("store selection", "fail", "OB1_STORE=postgrest — the PostgREST store, retired", POSTGREST_RETIRED);
  } else if (store !== "sql") {
    add("store selection", "fail", `OB1_STORE="${store}" is not a known store`,
        `Unset OB1_STORE: "${DEFAULT_STORE}" is the only store.`);
  } else {
    add("store selection", "ok", env.OB1_STORE === undefined ? `OB1_STORE unset — ${DEFAULT_STORE}, the only store` : `OB1_STORE=${store}`);
  }
}
