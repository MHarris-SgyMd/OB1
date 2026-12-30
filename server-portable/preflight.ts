#!/usr/bin/env bun
/**
 * preflight.ts — fail a bad deployment before it serves traffic.
 *
 * Without this the REST core starts happily when misconfigured: it listens,
 * every liveness probe reports green, including the container healthcheck,
 * because the HTTP layer genuinely is fine, and the first real operation fails
 * ("Error: OB1_STORE is unset, which selects the SQL store, and DATABASE_URL is
 * not set. …") — the data layer is built lazily on first use.
 *
 * The settings it reads are environment values someone wrote (in the compose
 * stack the env file: the database password, from which compose builds
 * DATABASE_URL, the access keys, the model provider's endpoint and key; in a
 * pipeline or a checkout, whatever exports them), so any of them can be wrong,
 * and the failure is silent until a user tries to capture a thought.
 *
 * Run it as a deploy gate, an init container, or a readiness probe:
 *
 *   bun preflight.ts             # config + connectivity + schema
 *   bun preflight.ts --deep      # also calls the embedding and chat providers (costs a token per model),
 *                                # each call a span and a point where a collector is named (SMD-1849)
 *   bun preflight.ts --json      # machine-readable, for a pipeline step
 *
 * Exit codes: 0 all good, 1 something is wrong, 2 could not run the checks.
 */

import { freshBeat, reembedKeyUnfit, retagKeyUnfit, type WorkerHeartbeat } from "./brain-info.ts";
import { trimmedEnv } from "../db/config.mjs"; // static: `env` below is built before the checks' dynamic imports of config.mjs resolve
import { newReport, resolveSettings, type Context } from "./preflight/context.ts";
import { check as checkConfiguration } from "./preflight/configuration.ts";
import { check as checkProvider } from "./preflight/provider.ts";
import { check as checkLocalEndpoint } from "./preflight/local-endpoint.ts";
import { check as checkEgress } from "./preflight/egress.ts";
import { check as checkKnobs } from "./preflight/knobs.ts";
import { check as checkAccessKeys } from "./preflight/access-keys.ts";
import { check as checkPlugins } from "./preflight/plugins.ts";
import { check as checkOrigin } from "./preflight/origin.ts";
import { check as checkDatabaseUrl } from "./preflight/database-url.ts";
import { check as checkVersionModule } from "./preflight/version-module.ts";
import { check as checkDataLayer } from "./preflight/data-layer.ts";
import { DIRECT_CHECKS, run as runSchemaChecks } from "./preflight/schema/index.ts";
import { check as checkDeep } from "./preflight/deep.ts";
import { check as checkTier } from "./preflight/tier.ts";
import { report } from "./preflight/report.ts";

const args = process.argv.slice(2);
const deep = args.includes("--deep");
const asJson = args.includes("--json");

/** The report: its rows, and the one way every check adds one (preflight/context.ts). */
const { results, add } = newReport();


// Trimmed once, as root.ts's initEnv trims the server's — the gate judges the
// values the server will read (SMD-1843).
const env = trimmedEnv(process.env as Record<string, string | undefined>);
/**
 * The settings every check reads, resolved once from that environment (preflight/context.ts, SMD-4720), and the
 * context each check module is handed. The names destructured below are the settings that the rows after the
 * configuration checks read here: the re-embed and re-tag keys' inputs, which the schema areas are handed.
 */
const settings = resolveSettings(env);
const ctx: Context = { ...settings, add, deep };
const { embModel, embDim, metaModel } = settings;

/** Why this configuration forms no re-embed key the heartbeat rows carry — its width or its model name — or null: the sleep scheduler and a hand follower run none under it (SMD-3486). */
const embUnfit = reembedKeyUnfit(embModel, embDim);
/** This tree's tag prompt version: the re-tag key's, with the metadata model (SMD-2298). */
const { METADATA_PROMPT_VERSION: retagVersion } = await import("./metadata.ts");
/**
 * Whether the sleep scheduler, started under this configuration, runs re-tag (SMD-2298 PR 4b-4): OB1_SLEEP_RETAG on or
 * unset — the coordinator hands it as --retag, `off` the maintainer's opt-out — and a metadata model's name forming a
 * key its row carries (retagKeyUnfit); either keeps re-tag out of it, a follower by hand then re-tag's runner, not
 * refused. A word neither on nor off sleep.ts refuses (2), running no pass, which the sleep row warns of (review pass 2).
 * Read raw, not trimmed as `env` is: the coordinator hands it to sleep.ts as it is (review pass 3: " off" read as the
 * opt-out here, and sleep.ts refused it).
 */
const retagWord = process.env.OB1_SLEEP_RETAG;
const retagOffHere = retagWord !== undefined && retagWord !== "" && retagWord !== "on";
const retagUnfitHere = retagKeyUnfit(metaModel, retagVersion);
const retagOnHere = !retagOffHere && retagUnfitHere === null;
/**
 * Whether the scheduler a sleep row is takes re-tag (PR 4b-4): a fresh row's own word, its retagJob, as a running
 * scheduler read its settings at its start; a stopped or stale one's start under this configuration — its row's word
 * outlives it, and under --retag off its old retagJob would have a hand follower stopped that is now re-tag's runner
 * (PR 4b-3 review pass 5). Where it takes re-tag, it refuses beside a re-tag follower by hand.
 */
const sleepTakesRetag = (b: WorkerHeartbeat | undefined): boolean => b !== undefined && (freshBeat(b) ? b.retagJob !== undefined : retagOnHere);


// ── Configuration ────────────────────────────────────────────────────────────
// Each section's rows are a module of preflight/ (SMD-4720), run in the report's order.

checkConfiguration(ctx);
await checkProvider(ctx);
await checkLocalEndpoint(ctx);
checkEgress(ctx);
checkKnobs(ctx);
/** The access keys' records, parsed once: the `agent identity` row reads them too. */
const accessKeys = checkAccessKeys(ctx);
checkPlugins(ctx);
checkOrigin(ctx);
/** The connection string, read once: every direct-connection check below dials it. */
const conn = checkDatabaseUrl(ctx);
await checkVersionModule(ctx);

const configFailed = results.some((r) => r.status === "fail");

// ── Connectivity and schema ──────────────────────────────────────────────────
// The data layer and the schema row (preflight/data-layer.ts), then every check under preflight/schema/ over one
// direct connection.

const built = await checkDataLayer(ctx, conn, configFailed);
if (built) {
  // Checks that ran and had nothing to say (the review list on a brain before migration 159, the claim place on one
  // before 167; claims.ts sets them): the catch below must not then call them unreached. One object, handed to the
  // areas by reference, so a flag an area set before a throw is still set in the catch.
  const quiet = { reviewList: false, claimPlace: false, runs: false };
  // Every check under preflight/schema/ (index.ts's run) reads the catalog over this direct connection.
  if (conn) {
    try {
      const { SQL } = await import("bun");
      const sql = new SQL({ url: conn, max: 1 });
      await runSchemaChecks(ctx, { sql, conn, results, quiet, accessKeys, embUnfit, retagVersion, retagWord, retagOffHere, retagUnfitHere, retagOnHere, sleepTakesRetag });
      await sql.close();
    } catch (e) {
      // The connection, or a read between two checks, failed: the first
      // check that has not reported carries the error as a warning, and
      // every later one says it was not reached — never a second row for a
      // check that already reported, never silence for one that did not.
      const missing = DIRECT_CHECKS.filter((name) => !results.some((r) => r.name === name) && !(name === "review list" && quiet.reviewList) && !(name === "claim place" && quiet.claimPlace) && !(name === "runs" && quiet.runs));
      if (missing.length) add(missing[0], "warn", `could not verify: ${(e as Error).message}`);
      else add("direct connection", "warn", `every check reported, then the connection failed to close: ${(e as Error).message}`);
      for (const name of missing.slice(1)) add(name, "skip", `not checked — the direct connection failed before it: ${(e as Error).message}`);
    }
  }

  await built.close();
}

// ── Optional: the model provider, under --deep (preflight/deep.ts) ───────────

await checkDeep(ctx);

// ── Optional: the typed-decision tier (SMD-2050, preflight/tier.ts) ──────────

await checkTier(ctx, results);

// ── Report (preflight/report.ts) ─────────────────────────────────────────────

process.exit(report(results, asJson));
