/**
 * preflight/version-module.ts — the generated version module against the tree it sits in (SMD-4720).
 */

import { pad3 } from "../brain-info.ts";
import { LATEST_MIGRATION } from "../version.ts";
import type { Context } from "./context.ts";

export async function check(ctx: Context): Promise<void> {
  const { add } = ctx;
  // The generated version module against the tree it sits in (SMD-2041 review
  // pass 4). In a checkout db/migrations/ is beside the server, and a migration
  // added without `bun scripts/gen-version.ts` leaves version.ts naming the
  // previous tree: the brain the migrator just brought up would read as "ahead"
  // of this server. The image carries no db/migrations/, so there is nothing to
  // compare there and no row; check 17e holds the committed file in CI.
  {
    const { latestMigration } = await import("../../db/version.mjs");
    const treeLast = latestMigration();
    {
      if (treeLast !== null && treeLast !== LATEST_MIGRATION)
        add("version module", "warn",
            `server-portable/version.ts says the tree ends at ${pad3(LATEST_MIGRATION)}, but db/migrations/ ends at ${pad3(treeLast)} — brain_info and the ledger rows would judge this brain against the wrong tree`,
            "Regenerate it: bun scripts/gen-version.ts");
      else if (treeLast !== null) add("version module", "ok", `server-portable/version.ts matches db/migrations/ (${pad3(treeLast)})`);
    }
  }
}
