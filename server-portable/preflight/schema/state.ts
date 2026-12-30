/**
 * preflight/schema/state.ts — what preflight.ts hands the direct-connection block's areas (SMD-4720): the
 * connection and its string, the report's rows, the access keys' records, the flags its catch reads, and the
 * settings it derived beside the context.
 */

import type { SQL } from "bun";
import type { parseKeyRecords } from "../../auth.ts";
import type { WorkerHeartbeat } from "../../brain-info.ts";
import type { Check } from "../context.ts";

/** Checks that ran and added no row (claims.ts sets the first two, runs.ts the third), so preflight.ts's catch must not call them unreached. */
export type Quiet = { reviewList: boolean; claimPlace: boolean; runs: boolean };

/** The base every area is handed beside the context; preflight.ts builds it where it calls run(). */
export type Base = {
  sql: SQL;
  conn: string;
  results: readonly Check[];
  quiet: Quiet;
  embUnfit: "width" | "model" | null;
  retagVersion: number;
  retagWord: string | undefined;
  retagOffHere: boolean;
  retagUnfitHere: "version" | "model" | null;
  accessKeys: ReturnType<typeof parseKeyRecords>;
  retagOnHere: boolean;
  sleepTakesRetag: (b: WorkerHeartbeat | undefined) => boolean;
};
