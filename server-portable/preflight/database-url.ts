/**
 * preflight/database-url.ts — the connection string and the retired store's leftovers (SMD-4720). Returns
 * the connection string, which every direct-connection check dials, or null.
 */

import { databaseUrl, maskUrl, missingDatabaseUrl } from "../store.ts";
import type { Context } from "./context.ts";

export function check(ctx: Context): string | null {
  const { add, env, store } = ctx;
  // The connection string, DATABASE_URL (store.ts:databaseUrl).
  // Read here once and reused by every direct-connection check preflight.ts
  // makes, so those checks cannot dial a different database from the one the
  // store was built on.
  const conn = store === "sql" ? databaseUrl(env) : null;
  if (store === "sql") {
    if (!conn) {
      const { problem, fix } = missingDatabaseUrl(env);
      add("DATABASE_URL", "fail", problem, fix);
    } else {
      add("DATABASE_URL", "ok", maskUrl(conn));
    }
    // SUPABASE_SERVICE_ROLE_KEY's "unused" warns only once the connection string is in
    // hand: with no DATABASE_URL the fail line above is the one to act on (first review pass).
    if (conn && env.SUPABASE_SERVICE_ROLE_KEY) {
      add("SUPABASE_SERVICE_ROLE_KEY", "warn", "set but unused with the SQL store",
          "Remove SUPABASE_SERVICE_ROLE_KEY: it was the retired PostgREST store's (SMD-3152).");
    }
    // A postgres:// SUPABASE_URL was read in DATABASE_URL's place, the SQL shim's spelling, until the alias went with the
    // shim (SMD-4739 part 2): one set now is read by none of the brain's servers, said so on an upgrade, DATABASE_URL set or
    // not (review pass 1).
    if (env.SUPABASE_URL) {
      add("SUPABASE_URL", "warn", "set, and read by none of the brain's servers: their connection string is DATABASE_URL alone (SMD-4739)",
          conn ? "Remove SUPABASE_URL, unless something else on this host reads it."
               : "Set DATABASE_URL to the brain's postgres:// connection string, and remove SUPABASE_URL unless something else on this host reads it.");
    }
  }
  return conn;
}
