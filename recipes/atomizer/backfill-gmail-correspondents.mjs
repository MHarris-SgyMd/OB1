#!/usr/bin/env bun
/**
 * backfill-gmail-correspondents.mjs — record every Gmail thought's From / To / Cc correspondents as its entity
 * mentions, through the brain's REST core (SMD-2140). Idempotent: a thought's set is recorded whole under the source
 * `gmail-header`, and the same set again writes nothing (the core answers it with no event), so a re-run is safe and
 * needs no pre-check.
 *
 * A Gmail thought is one whose metadata holds a `gmail` object, as gmail-smart-pull's records carry it: this reads them
 * through list_thoughts' `has_metadata` (SMD-5432), a thousand a call, or every thought on a brain that predates it.
 *
 * Usage (Bun):
 *   bun backfill-gmail-correspondents.mjs              # live run
 *   bun backfill-gmail-correspondents.mjs --dry-run    # report what would be stated, write nothing
 *   bun backfill-gmail-correspondents.mjs --since=2026-04-20   # thoughts captured from that date on (not the mail's)
 *   bun backfill-gmail-correspondents.mjs --limit=500  # the first 500 Gmail thoughts, oldest first
 *   bun backfill-gmail-correspondents.mjs --help
 *
 * Env (from .env.local beside this script, or the process's):
 *   BRAIN_URL     required: the brain's REST core (http://127.0.0.1:8000/api, opened by compose.api-public.yaml)
 *   BRAIN_KEY     required: a key of write scope (record_thought_mentions writes); a read key serves --dry-run
 *   SELF_EMAILS   optional comma list of your own addresses, left out of every set
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { brainFromEnv, gmailOf, isoDate, notCallable, thoughts, wholeNumber } from "./lib/brain.mjs";
import { correspondentMentions, loadEnv, recordCorrespondents, selfEmailsOf } from "./lib/entity-resolver.mjs";

/** The counters a run reports, each summed over the thoughts it recorded (the core's own words for what it did). */
const SUMMED = ["added", "removed", "changed", "heldElsewhere", "newEntities", "refused", "requeued"];

/**
 * record_thought_mentions once, and once more after a second if another write holds the thought: the core's
 * THOUGHT_MENTIONS_BUSY, 503, retryable (review pass 2: it retried on `BUSY`, the transport's key-registry code).
 */
async function record(brain, id, mentions) {
  try {
    return await recordCorrespondents(brain, id, mentions);
  } catch (err) {
    if (err.code !== "THOUGHT_MENTIONS_BUSY") throw err;
    await new Promise((r) => setTimeout(r, 1000));
    return recordCorrespondents(brain, id, mentions);
  }
}

/**
 * Record the correspondents of the brain's Gmail thoughts, oldest first: `since` (an ISO date or time) keeps those
 * captured from then on, `limit` stops after that many Gmail thoughts, `dryRun` states nothing. Returns the run's
 * counts; `log` takes each line said along the way.
 */
export async function backfillCorrespondents(brain, { dryRun = false, since = null, limit = 0, selfEmails = new Set(), sleepMs = 0 } = {}, log = console.log) {
  const from = since ? Date.parse(since) : null;
  if (since && Number.isNaN(from)) throw new Error(`--since is no date: ${String(since).slice(0, 40)}`);
  if (!dryRun) {
    const missing = await notCallable(brain, ["record_thought_mentions"]);
    if (missing?.length) throw new Error("the key may not call record_thought_mentions: a live run needs a write key; nothing was tried (use --dry-run with a read key)");
  }
  const run = { seen: 0, gmail: 0, stated: 0, recorded: 0, unchanged: 0, leftSelf: 0, leftRefused: 0, cut: 0, gone: 0, errors: 0 };
  for (const k of SUMMED) run[k] = 0;
  for await (const t of thoughts(brain, { holding: ["gmail"] }, log)) {
    run.seen++;
    const gmail = gmailOf(t);
    if (!gmail) continue;
    if (from !== null && !(t.created_at && Date.parse(t.created_at) >= from)) continue;
    if (limit && run.gmail >= limit) break;
    run.gmail++;
    const { mentions, left } = correspondentMentions(gmail, selfEmails);
    run.leftSelf += left.self;
    run.leftRefused += left.refused;
    run.cut += left.cut;
    if (mentions.length) run.stated++;
    if (dryRun) {
      if (mentions.length && run.stated <= 5) log(`  [DRY] ${t.id} -> ${mentions.length} correspondents`);
      continue;
    }
    // An empty set is sent too: it withdraws what the source stated before (the owner, once SELF_EMAILS names them, on
    // mail to self alone), and writes nothing where nothing stood (review pass 1: it was skipped, the owner kept).
    try {
      const r = await record(brain, t.id, mentions);
      run.recorded++;
      if (r.event === null) run.unchanged++;
      for (const k of SUMMED) run[k] += Number(r[k]) || 0;
    } catch (err) {
      if (err.status === 403) throw new Error(`${err.message}: the key may not write; nothing more is tried (${run.recorded} recorded before)`);
      if (err.code === "NOT_FOUND") { run.gone++; continue; }
      run.errors++;
      log(`  [err] ${t.id}: ${err.message}`);
    }
    if (run.gmail % 2000 === 0) log(`  progress: gmail=${run.gmail} recorded=${run.recorded} new entities=${run.newEntities} errors=${run.errors}`);
    if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
  }
  return run;
}

export function parseArgs(argv) {
  const args = { dryRun: false, since: null, limit: 0, sleepMs: 0 };
  for (const a of argv) {
    if (a === "--dry-run") args.dryRun = true;
    else if (a.startsWith("--since=")) args.since = isoDate("--since", a.slice("--since=".length));
    else if (a.startsWith("--limit=")) args.limit = wholeNumber("--limit", a.slice("--limit=".length));
    else if (a.startsWith("--sleep-ms=")) args.sleepMs = wholeNumber("--sleep-ms", a.slice("--sleep-ms=".length));
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`unknown argument: ${a.slice(0, 40)}`);
  }
  return args;
}

const USAGE = `bun backfill-gmail-correspondents.mjs [--dry-run] [--since=<ISO date>] [--limit=N] [--sleep-ms=N]
  --since     only thoughts captured on or after this date (the brain's created_at, not the mail's date)
  --limit     stop after N Gmail thoughts (default: all)
  --sleep-ms  wait this long between thoughts (default 0)
  Env: BRAIN_URL, BRAIN_KEY (write scope; read for --dry-run), SELF_EMAILS (optional).
  Exit: 0 done; 1 a setup fault, nothing more tried; 2 some sets not recorded (the [err] lines say which).`;

/** 0 every set recorded; 2 some were not (re-run); a setup fault or a 403 exits 1 (review pass 3: one code for all). */
export const backfillExitCode = (run) => (run.errors ? 2 : 0);

/** The run said: what was read and stated, and, live, what the core did with it. */
export function report(run, dryRun) {
  const lines = [
    `  thoughts read:        ${run.seen} (holding a gmail key, whatever its value; every thought on a brain before has_metadata)`,
    `  gmail thoughts:       ${run.gmail}`,
    `  with correspondents:  ${run.stated}`,
    `  left out (self):      ${run.leftSelf}`,
    `  left out (a name the brain refuses): ${run.leftRefused}`,
    `  cut past 200:         ${run.cut}`,
  ];
  if (!dryRun) {
    lines.push(
      `  recorded:             ${run.recorded} (${run.unchanged} already standing, nothing written)`,
      `  gone while walked:    ${run.gone}`,
      `  mentions added:       ${run.added}`,
      `  withdrawn:            ${run.removed}`,
      `  re-stated:            ${run.changed}`,
      `  held by another source's row: ${run.heldElsewhere}`,
      `  new entities:         ${run.newEntities}`,
      `  names the core's entity gate refused: ${run.refused}`,
      `  sent back for re-extraction: ${run.requeued} (a thought a withdrawal touched, once extraction had run on it: one model call each)`,
      `  errors:               ${run.errors}`,
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const env = loadEnv(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env.local"));
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log(USAGE); process.exit(0); }
    const brain = brainFromEnv(env);
    const selfEmails = selfEmailsOf(env);
    console.log(`[backfill-correspondents] start${args.dryRun ? " (DRY-RUN)" : ""}${args.since ? ` since=${args.since}` : ""}${args.limit ? ` limit=${args.limit}` : ""} self_emails=${selfEmails.size}`);
    const run = await backfillCorrespondents(brain, { ...args, selfEmails });
    console.log(`\n[backfill-correspondents] done${args.dryRun ? " (DRY-RUN)" : ""}\n${report(run, args.dryRun)}`);
    process.exit(backfillExitCode(run));
  } catch (err) {
    console.error(`[backfill-correspondents] FAILED: ${err.message}`);
    process.exit(1);
  }
}
