/**
 * preflight/schema/passes.ts — the re-embed, consolidate and retag passes, proposals, settled parts, priority
 * findings and threads (SMD-4720): rows of preflight's direct-connection block, moved from preflight.ts. index.ts's
 * run() calls the areas in order over one connection inside preflight.ts's try, so a throw here lands in its catch:
 * the first of DIRECT_CHECKS not yet reported warns with the error, and each later one is skipped as not reached.
 */

import { PARTS_STORE_SQL, type PartsStoreRow, consolidatePassKey, decideKeyModels, pairHoldsPartSql } from "../../consolidate-decide.ts";
import { type PassCounts, parseReembedKey, reembedKey } from "../../../db/pass-keys.mjs";
import { STALE_WHY } from "../../consolidate.ts";
import { type SleepHold, type WorkerHeartbeat, ago, deniedObject, freshBeat, handFollowersOf, holdWords, priorityFindingsRow, reembedRunner, retagKeyUnfit, settledPartsCheck, shellWord, sleepBeatOf, threadsRow } from "../../brain-info.ts";
import type { Context, Status } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as EmbeddingOut } from "./embedding.ts";
import type { Out as CaptureOut } from "./capture.ts";
import { PART_DECISIONS_FILE, allWaitWords, reembedDownRemedy } from "./shared.ts";
import { sqlState } from "../../sqlstate.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["re-embed pass", "consolidate pass", "proposals", "settled parts", "retag pass", "priority findings", "threads", "window pass"];

// ── The pass rows' leases (SMD-2423) ────────────────────────────────────────
/**
 * A pass's claimed rows by lease (SMD-2423): live, and expired by the rule
 * release_stale_leases and worker_status use (`ttl_expires_at < now()`), so the
 * three cannot disagree on what a stale lease is — and the latest live
 * lease's end, for the running row's words. Both pass rows' queries carry the
 * three columns, written out in each.
 */
type LeaseRow = { live: number; expired: number; live_until: string | null };

type Leases = { live: number; expired: number; liveUntil: string | null };

const NO_LEASES: Leases = { live: 0, expired: 0, liveUntil: null };

function leasesByKey(rows: ({ work_type: string } & LeaseRow)[]): Map<string, Leases> {
  const out = new Map<string, Leases>();
  for (const r of rows) {
    const l = out.get(r.work_type) ?? { ...NO_LEASES };
    l.live += Number(r.live);
    l.expired += Number(r.expired);
    // Only the claimed group carries it: grouped by status, there is one.
    if (r.live_until) l.liveUntil = r.live_until;
    out.set(r.work_type, l);
  }
  return out;
}

/** A pass a worker holds a live lease in: running, not stopped. */
const runningWords = (l: Leases, c: PassCounts) =>
  `a pass under this key is running: ${l.live} in flight${l.liveUntil ? ` (leases live until ${l.liveUntil} UTC)` : ""}, ${c.pending} pending${l.expired ? `, ${l.expired} left by a worker that died, which a pass reclaims` : ""}`;

/** A pass whose only claimed rows' leases expired: its worker died holding them. */
const diedWords = (l: Leases) => `a worker died holding ${l.expired} of the claim(s) in flight, their leases expired`;

const reclaim = (key: string) => `The next pass reclaims the expired claims (a row on its third expiry is marked failed); the release_stale_leases tool (work_type ${key}) returns them now. `;

/** What the expired claims wait on beside such followers, and the fix that comes before the reclaim. */
const besideWords = (beside: readonly WorkerHeartbeat[]) => (beside.length ? ", once the follower(s) beside it stop" : "");

const besideFix = (beside: readonly WorkerHeartbeat[]) =>
  beside.length ? `Stop the follower(s) beside it first (${beside.map((b) => b.job ?? b.key).join(", ")}), or the scheduler ends at its next poll.` : "";

/** A fix of several sentences, in order, the empty ones left out: one space between, none at the ends. */
const fixOf = (...parts: string[]) => parts.map((p) => p.trim()).filter((p) => p !== "").join(" ");

/** A working scheduler's passes, running or paused by a live call (SMD-3379 PR 1c), as the rows of the passes it runs say them. */
const asleepWords = (h: Pick<WorkerHeartbeat, "paused">) => (h.paused ? "paused by a live call, its passes going on once the brain is quiet" : "working, its passes running");

/**
 * What the scheduler is doing with one pass, as that pass's row says it:
 * held out (SMD-3379 PR 1c), paused, idle, or working — its passes waiting
 * for the provider at their start running nothing, as the sleep row says
 * (SMD-2752 PR 3), nor those waiting mid-pass for one that stopped
 * answering (SMD-2905) — or running.
 */
const passWords = (sleeping: WorkerHeartbeat, pass: SleepHold["pass"], awake: string, leaveHold = false) => {
  // `leaveHold`: the row says the hold in words of its own (re-embed's set-down or set-aside, review pass 2).
  const hold = leaveHold ? undefined : sleeping.holds?.find((x) => x.pass === pass);
  if (hold) return `held out: ${holdWords(hold, sleeping)}`;
  const waits = sleeping.waiting?.length || sleeping.waitingMidPass?.length ? allWaitWords(sleeping.waiting ?? null, sleeping.waitingMidPass ?? null) : null;
  // Paused, a provider wait goes on beside it (draft 5's §3, review pass 2).
  if (sleeping.paused) return `${asleepWords(sleeping)}${waits ? `, ${waits}` : ""}`;
  if (!sleeping.running) return awake;
  return waits ? `working, ${waits}` : asleepWords(sleeping);
};

/**
 * A running pass's failed rows: a worker never retries them on its own (a
 * follower's --retry-failed runs once, before it follows), so a running row
 * with failed rows warns, names them, and says how they go back — or a
 * follower would hide them for as long as it ran (review pass 1). The way back
 * is the retry_failed tool for the key: it puts them back to pending and the
 * running worker takes them, any key, no second worker — a CLI --retry-failed
 * was refused under a key naming another model, and runs a pass of its own
 * (review pass 2).
 */
function runningRow(key: string, c: PassCounts, words: string, tail = ""): { status: Status; detail: string; fix?: string } {
  if (c.failed === 0) return { status: "ok", detail: `${words}${tail}` };
  return {
    status: "warn",
    detail: `${words}; ${c.failed} failed row(s) the running pass will not retry${tail}`,
    fix: `Once their cause is fixed, the retry_failed tool (work_type ${key}) puts the failed rows back to pending, and the running worker takes them: no second worker.`,
  };
}

/** How long a pending proposal may wait before the proposals row warns, in days (SMD-2680). */
const PROPOSALS_WARN_DAYS = 7;

/** OB1_PROPOSALS_WARN_DAYS read: whole days, 1 to 3650; the default when unset, and when not that, with the reason. */
function proposalsWarnDays(raw: string | undefined): { days: number; problem?: string } {
  if (raw === undefined || raw === "") return { days: PROPOSALS_WARN_DAYS };
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(n) && n >= 1 && n <= 3650) return { days: n };
  return { days: PROPOSALS_WARN_DAYS, problem: `OB1_PROPOSALS_WARN_DAYS is ${JSON.stringify(raw.slice(0, 40))}, not whole days from 1 to 3650` };
}

/** The settled parts row's remedy where the decision this server calls is missing, or an older form stands beside it (SMD-4446 PR 3b-2): the file makes the one and drops the other. */
const APPLY_PART_DECISIONS = `Apply db/migrations/${PART_DECISIONS_FILE}: it makes the seven-argument review_settled_part and drops the six-argument form (cd db && bun migrate.ts --url <the owner's connection string> --reapply runs every file in order).`;

/** The parts' table, where no ledger says whether its file is recorded: the migrator applies it and the files after it that the ledger does not record. */
const APPLY_151 = "Apply db/migrations/151_settled_parts.sql and the migrations after it: cd db && bun migrate.ts --url <the owner's connection string> applies each the ledger does not record.";

export async function check(ctx: Context, s: Base & Pick<EmbeddingOut, "columnWidth" | "haveLabel" | "recorded"> & Pick<CaptureOut, "facts" | "ledger" | "ledgerPresent" | "ledgerRead" | "ledgerRemedy" | "whyUnread">): Promise<void> {
  const { add, embDim, embModel, env, judgeModel, metaModel, resolvedEmbed } = ctx;
  const { embUnfit, sleepTakesRetag, sql, columnWidth, facts, haveLabel, ledger, ledgerPresent, ledgerRead, ledgerRemedy, recorded, whyUnread } = s;
  /**
   * The fresh followers a sleep scheduler refuses beside, ending at its next
   * poll, as sleep.ts's followersOutside reads them: claim followers outside it, and
   * a re-embed follower run by hand beside one whose row carries a re-embed key
   * — or this version kept out of re-embed by its model name, which refuses
   * beside one all the same (SMD-3486); v1.9.0's does not (SMD-3485 review pass 2).
   */
  const followersBeside = (beats: readonly WorkerHeartbeat[], scheduler: WorkerHeartbeat): WorkerHeartbeat[] =>
    beats.filter((b) => typeof b.job === "string" && freshBeat(b)
      && (b.worker === "extract" || b.worker === "consolidate" || (b.worker === "reembed" && (scheduler.reembedJob !== undefined || embUnfit === "model"))));
  /**
   * An unfinished re-embed pass (SMD-1024). `db/reembed.ts --switch-model`
   * records the new model in ob1_config before any row is re-embedded —
   * deliberately: that is what lets a server configured for the new model
   * pass the embedding contract (embedding.ts) and be switched mid-pass.
   * So that row says "matching" for a pass that died at 5%, or was never re-run
   * after --retry-failed, while most vectors are another model's and every
   * search ranks across the two. The claim table is the record of the
   * pass (migration 015's fourth principle) and reembed.ts writes the
   * record and the pool in one transaction, so its counts are the whole
   * signal: a pass is unfinished while any row under its key is pending,
   * leased or failed — passUnfinished() in db/pass-keys.mjs, the rule
   * reembed.ts prints by, in the phrase formatPassCounts() gives both. No
   * marker row: a second record could disagree with the first and would
   * need clearing across processes. Every key with the tool's prefix is
   * read, so a backfill under --job is reported too; extraction keys are
   * not — 016's trigger keeps that pool fed between worker runs. Thoughts
   * with no row under a key are detail, not a signal: after a finished
   * switch every new capture is one.
   *
   * A warning, as embedding.ts's model mismatch is: the server answers, and
   * ranks across the old and the new vectors until the pass is finished.
   * A row the provider refuses permanently is the operator's to accept
   * (`reembed.ts --accept-failed`), and a superseded key's record theirs
   * to retire (`--retire`); the remedies name both, in place of the hand
   * DELETE they named before (SMD-1067).
   */
  try {
    const { ACCEPTED_CAVEAT_PREFIX, formatPassCounts, passUnfinished, poolModelFor, REEMBED_KEY_PREFIX } = await import("../../../db/pass-keys.mjs");
    const [{ present }] = await sql`SELECT to_regclass('thought_work_claims') IS NOT NULL AS present`;
    if (!present) {
      add("re-embed pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
    } else {
      // A prefix LIKE cannot use the key's btree index under a non-C
      // collation, so this reads the claim table once per start; it is
      // one row per (thought, pass), grouped, and the corpus count is
      // evaluated only when there are groups.
      const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c, count(*) FILTER (WHERE last_error IS NOT NULL)::int AS noted,
                     count(*) FILTER (WHERE last_error IS NOT NULL AND starts_with(last_error, ${ACCEPTED_CAVEAT_PREFIX})
                                      AND EXISTS (SELECT 1 FROM thoughts x WHERE x.id = thought_id AND COALESCE(x.updated_at, x.created_at) <= COALESCE(claimed_at, finished_at, '-infinity'::timestamptz)))::int AS accepted,
                     (SELECT count(*)::int FROM thoughts) AS thoughts, count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${REEMBED_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
        ({ work_type: string; status: string; c: number; noted: number; accepted: number; thoughts: number } & LeaseRow)[];
      const byKey = new Map<string, PassCounts>();
      const leases = leasesByKey(rows);
      for (const r of rows) {
        const c = byKey.get(r.work_type) ?? { thoughts: Number(r.thoughts), succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: Number(r.thoughts) };
        const n = Number(r.c);
        if (r.status === "succeeded") { c.succeeded = n; c.fellBack = Number(r.noted); c.accepted = Number(r.accepted); }
        else if (r.status === "failed") c.failed = n;
        else if (r.status === "claimed") c.claimed = n;
        else if (r.status === "pending") c.pending = n;
        c.unpooled -= n;
        byKey.set(r.work_type, c);
      }
      // "Not yet in the pool" is what a run under the key would add, and
      // reembed.ts builds its pool by the key's shape: under a model's own
      // key (`reembed:<model>@<dim>`, nothing after) the thoughts NOT AT
      // THAT MODEL — no vector, or another or no label — with no row under
      // it, rather than every thought with no row, which after a finished
      // switch is every new capture; under any other key (a suffix, or no
      // model named) every thought with no row, as every pass did before
      // 021 — a backfill's reason is not the model. One rule, poolModelFor
      // in db/pass-keys.mjs, read by both tools, or the two would print
      // different numbers for one key (the first review pass found a key
      // naming no model counted two ways; the second, a key naming another
      // model).
      if (haveLabel) {
        for (const [key, c] of byKey) {
          // Only for the keys whose counts are printed: a finished key's
          // count is never shown, and each is a scan of thoughts.
          const poolModel = poolModelFor(key);
          if (poolModel === null || !passUnfinished(c)) continue;
          const [{ n }] = await sql`
                  SELECT count(*)::int AS n FROM thoughts t
                  WHERE (t.embedding IS NULL OR t.embedding_model IS DISTINCT FROM ${poolModel})
                    AND NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${key})`;
          c.unpooled = Number(n);
        }
      }
      const configuredKey = reembedKey(embModel, embDim);
      // The command has to be one reembed.ts will run: --switch-model when
      // the record disagrees with the configuration (it refuses without) —
      // unless the command sets the recorded model in its environment,
      // where there is no disagreement; and the model the key names in the
      // environment when that is not this shell's (it refuses a --job
      // naming another model).
      const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
      const cmd = (envPrefix: string, flags: string) => `${envPrefix}bun reembed.ts --url $DATABASE_URL${flags}`;
      const finishIt = (envPrefix: string, jobFlag: string, c: PassCounts, needsSwitch: boolean) =>
        `Finish it: cd db && ${cmd(envPrefix, `${jobFlag}${needsSwitch ? " --switch-model" : ""}`)}` +
        // Acceptance is a command of its own, under the KEY (the shell's
        // default key is another pass), and not offered beside
        // --switch-model: reembed.ts refuses it under a model change, and
        // refuses the two flags together (second review pass).
        `${c.failed ? ` (--retry-failed for the ${c.failed} failed row(s) once their cause is fixed${needsSwitch ? "" : `, or ${cmd(envPrefix, `${jobFlag} --accept-failed <thought-id…>`)} for one the provider refuses permanently`})` : ""}; ` +
        `${cmd(envPrefix, `${jobFlag} --status`)} shows where it stands.`;
      let unfinished = 0;
      for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
        if (!passUnfinished(c)) continue;
        unfinished++;
        // A worker holds a live lease: the pass is running, whatever key
        // it is under — an ok row, no remedy that would start a second
        // worker (SMD-2423).
        const l = leases.get(key) ?? NO_LEASES;
        if (l.live > 0) {
          // The configured key's pass still leaves two models side by side until it ends.
          const mixed = key === configuredKey ? "; until it finishes, the rows it has not reached carry what they had before it" : "";
          const r = runningRow(key, c, `${key}: ${formatPassCounts(c)} — ${runningWords(l, c)}${mixed}`);
          add("re-embed pass", r.status, r.detail, r.fix);
          continue;
        }
        // A running worker's failed rows: retried once their cause is
        // fixed, or one the provider refuses permanently accepted — a
        // retry of that fails again at every pass (review passes 1 and 2:
        // main's way out was lost). Under the key's own model, by --job
        // where it is not the shell's; not under a model change, which
        // refuses acceptance.
        const named = parseReembedKey(key);
        const keyEnv = named && named.model !== embModel ? `OB1_EMBEDDING_MODEL=${shellWord(named.model)} ` : "";
        const failedFix = (taker: string) =>
          `Once their cause is fixed, the retry_failed tool (work_type ${key}) puts the failed rows back to pending, which ${taker} takes${recordDiffers && keyEnv === "" ? "" : `; for one the provider refuses permanently, cd db && ${keyEnv}bun reembed.ts --url $DATABASE_URL${key === configuredKey ? "" : ` --job ${key}`} --accept-failed <thought-id…>`}.`;
        // Who runs re-embed under this key: the one answer every row reads
        // (brain-info.ts's reembedRunner, SMD-2679 PR 4b-2, review pass 4).
        const runner = reembedRunner(facts.workers?.heartbeats, key, configuredKey, recorded.embedding_model, embModel);
        // A re-embed follower run by hand, fresh on this key: between its
        // polls it holds no lease, and "finish it" would start a second
        // worker beside it (SMD-2679 PR 4b, as the consolidate row's).
        if (runner.by === "follower") {
          const follower = runner.beat;
          const words = `${key}: ${formatPassCounts(c)} — a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the embedding provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`;
          if (c.failed) add("re-embed pass", "warn", `${words}; ${c.failed} failed row(s) the running pass will not retry`, failedFix("the follower"));
          else add("re-embed pass", "ok", words);
          continue;
        }
        // The sleep scheduler, fresh, on its row's own key: it runs
        // re-embed first in each period with work, and between its
        // periods holds no lease (SMD-2679 PR 4b). Set aside, the key falls
        // to the record's own words below, as its sleep row says. A dead
        // worker's expired leases are its work too — it reclaims them when
        // it next works the key — so they add a clause and the reclaim, not
        // "finish it" beside it (SMD-3485). The scheduler's key is its
        // row's (`reembedJob`, review pass 5); a row without one runs no
        // re-embed (review pass 6).
        if (runner.by === "scheduler") {
          const sleeping = runner.beat;
          // Resting after a sleep its budget stopped, quiet alone wakes nothing: the next begins after a live call, as the sleep row says (review pass 2).
          const awake = sleeping.resting ? "awake, resting — the next sleep begins after a live call and the quiet" : "idle, no period running";
          const words = `${key}: ${formatPassCounts(c)} — the sleep scheduler runs this key, re-embed first in each period with work (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "reembed", awake, runner.down !== null || runner.clears !== null)})`;
          // Its failed rows: retried once their cause is fixed, or one the
          // provider refuses permanently accepted — a retry of that fails
          // again, every period (review pass 1: main's way out was lost).
          const failedWords = c.failed ? `; ${c.failed} failed row(s) it will not retry` : "";
          const made = runner.clears ? `; set aside until ${runner.clears === "poll" ? "its next poll" : "its next sleep"} — the brain records this stack's model now, or none — and the next sleep with work takes this key up` : "";
          // A hand follower beside it: it refuses at its next poll and ends, so the key is not its for long (review pass 4).
          const conflict = runner.conflicts.length ? `; a re-embed follower run by hand runs beside it (${runner.conflicts.map((b) => b.job ?? b.key).join(", ")}), so it refuses at its next poll and ends` : "";
          const conflictFix = runner.conflicts.length ? " Stop that follower first, as the sleep row says, or the scheduler ends." : "";
          // A dead worker's expired claims: the scheduler reclaims them when it next works this key —
          // once re-embed runs again after a set-down, or the followers beside it, which end it,
          // stopped; those come first in the words and the fix (review passes 1 and 2).
          const beside = followersBeside(facts.workers?.heartbeats ?? [], sleeping);
          const workersBeside = beside.filter((b) => b.worker !== "reembed");
          const until = runner.down ? `, once re-embed runs again${beside.length ? " and the follower(s) beside it stop" : ""}` : besideWords(beside);
          const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${until}` : "";
          const diedFix = l.expired ? reclaim(key).trim() : "";
          if (runner.down) {
            add("re-embed pass", "warn", `${words}; re-embed ${runner.down === "statement" ? "held until a restart" : `set down for ${sleeping.running ? "this" : "its last"} period`} (${runner.down})${failedWords}${conflict}${died}`,
                fixOf(`${reembedDownRemedy(runner.down, false, sleeping.budget?.statementTimeoutS === 0).replace(/^./, (ch) => ch.toUpperCase())}. ${runner.down === "statement" ? "It is held until the scheduler restarts" : "The next period with work tries it again"}, with no second worker.`, c.failed ? failedFix("its next period") : "", conflictFix, died ? besideFix(workersBeside) : "", diedFix));
          } else if (c.failed || conflict || died) {
            add("re-embed pass", "warn", `${words}${made}${failedWords}${conflict}${died}`, fixOf(c.failed ? failedFix("its next period") : "", conflictFix, died ? besideFix(workersBeside) : "", diedFix));
          } else {
            add("re-embed pass", "ok", `${words}${made}`);
          }
          continue;
        }
        // A scheduler stopped or stale here takes the configured key up
        // again once started: the choice is named, not two workers (review
        // pass 3: "finish it" beside the sleep row's "start it again").
        const schedulerStopped = runner.by === "stopped";
        // Superseded: the key names a model or width that is not the
        // current one — the recorded model, or this server's when nothing
        // is recorded (as reembed.ts's --retire judges, so the two agree:
        // with no record a stale key fell to "finish it under X", which
        // would have re-embedded the corpus to X — SMD-1067's third review
        // pass); the COLUMN's width, before any record (a hand-edited
        // record must not make the one finishable key superseded — third
        // pass; before that, a missing width row made every width "other"
        // — SMD-1024's second review pass — then no width at all, then
        // this server's configured width, which a misconfigured server
        // made wrong — SMD-1067's first and second passes).
        const currentModelHere = recorded.embedding_model ?? embModel;
        const otherModel = named !== null && named.model !== currentModelHere;
        const widthHere = Number(columnWidth ?? recorded.embedding_dim ?? embDim);
        const otherWidth = named !== null && named.dim !== widthHere;
        // The tool's own flag, not a hand DELETE: it refuses the recorded
        // model's keys and a key with a live lease (SMD-1067).
        const retire = `retire its record: cd db && ${cmd("", ` --retire ${shellWord(key)}`)}`;
        if (otherModel) {
          // A switch that was abandoned or reverted: the recorded model
          // has moved on, so finishing this pass under the current shell
          // would write the wrong model's vectors — reembed.ts refuses
          // it. Either that switch is completed, or its record retired.
          // Judged before the configured key: a server still configured
          // for the model the record moved on from has THIS key, and its
          // operator has the same two choices — the first review pass's
          // "finish it" alone offered no way to let the revert stand
          // (third review pass).
          add("re-embed pass", "warn",
              `${key}: ${formatPassCounts(c)} — a pass to ${named.model} @ ${named.dim}, which is ${recorded.embedding_model === undefined ? `not this server's model (${embModel}; nothing is recorded)` : `no longer the recorded model (${recorded.embedding_model} @ ${recorded.embedding_dim ?? widthHere})`}; its rows describe a switch that was abandoned or reverted`,
              `Either finish that switch — cd db && ${cmd(`OB1_EMBEDDING_MODEL=${shellWord(named.model)} OB1_EMBEDDING_DIM=${named.dim} `, " --switch-model")} — or, if the revert stands, ${retire}`);
        } else if (key === configuredKey) {
          add("re-embed pass", "warn",
              `the pass to ${embModel} @ ${embDim} has not finished: ${formatPassCounts(c)} — until it does, the rows it has not reached carry what they had before it (another model's vector, after --switch-model), and searches rank across the two${l.expired > 0 ? `; ${diedWords(l)}` : ""}`,
              `${l.expired > 0 ? reclaim(key) : ""}${finishIt("", "", c, recordDiffers)}${schedulerStopped ? " Or start the sleep scheduler again (the sleep row), which runs it first in its next sleep with work — one or the other, not both." : ""}`);
        } else if (otherWidth) {
          // The same model at another width. Migration 006 keeps the
          // recorded width equal to the column's, so no run can finish
          // this: a width change is a schema migration that does not
          // exist, and reembed.ts refuses one. Only the record can go.
          add("re-embed pass", "warn",
              `${key}: ${formatPassCounts(c)} — a pass to ${named.model} at ${named.dim} dimensions, where the column and the record are ${widthHere}; a width change is a schema migration that does not exist yet, so no run can finish this`,
              `Nothing can complete it (reembed.ts refuses a width other than the column's); ${retire}`);
        } else {
          const envPrefix = named && named.model !== embModel ? `OB1_EMBEDDING_MODEL=${shellWord(named.model)} ` : "";
          add("re-embed pass", "warn",
              `${key}: ${formatPassCounts(c)} — ${l.expired > 0 ? diedWords(l) : "a pass under this key stopped before it finished"}`,
              `${l.expired > 0 ? reclaim(key) : ""}${finishIt(envPrefix, ` --job ${shellWord(key)}`, c, recordDiffers && envPrefix === "")}`);
        }
      }
      if (unfinished === 0) add("re-embed pass", "ok", "none unfinished");
    }
  } catch (e) {
    add("re-embed pass", "warn", `could not verify: ${(e as Error).message}`,
        "The check reads thought_work_claims and counts thoughts.");
  }

  /**
   * An unfinished consolidation pass (SMD-1294).
   * db/consolidate.ts is the third consumer of the claim table, under
   * keys with the consolidate: prefix (one per judge model and prompt
   * version), and its product is migration 029's proposal table. The
   * same rule as the re-embed check — a pass is unfinished while any
   * row under its key is pending, leased or failed — read from the same
   * counts; "not yet in the pool" is the worker's own pool rule, the
   * thoughts WITH entities and no row under the key, since a thought
   * without entities has no candidates and is not pooled. The queue a
   * pass leaves for a reviewer is the proposals row's, below (SMD-2680).
   */
  try {
    const { CONSOLIDATE_KEY_PREFIX, formatPassCounts, passUnfinished } = await import("../../../db/pass-keys.mjs");
    const [{ claimsPresent, proposalsPresent }] = await sql`
            SELECT to_regclass('thought_work_claims') IS NOT NULL AS "claimsPresent", to_regclass('supersession_proposals') IS NOT NULL AS "proposalsPresent"`;
    if (!claimsPresent) {
      add("consolidate pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
    } else if (!proposalsPresent) {
      add("consolidate pass", "skip", "not checked — supersession_proposals does not exist (migration 029 not applied)");
    } else {
      // The universe and "not yet in the pool" both come from migration
      // 029's consolidation_pool — the worker's own rule, one definition
      // — the second counted per key rather than subtracted: a thought
      // re-extracted to no entities keeps its claim row, and a
      // subtraction went negative (review pass 1; the second pass found
      // three copies of the rule and made it one).
      const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c,
                     (SELECT count(*)::int FROM consolidation_pool(NULL)) AS thoughts, count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${CONSOLIDATE_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
        ({ work_type: string; status: string; c: number; thoughts: number } & LeaseRow)[];
      const leases = leasesByKey(rows);
      const byKey = new Map<string, PassCounts>();
      for (const r of rows) {
        const c = byKey.get(r.work_type) ?? { thoughts: Number(r.thoughts), succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: Number(r.thoughts) };
        const n = Number(r.c);
        if (r.status === "succeeded") c.succeeded = n;
        else if (r.status === "failed") c.failed = n;
        else if (r.status === "claimed") c.claimed = n;
        else if (r.status === "pending") c.pending = n;
        byKey.set(r.work_type, c);
      }
      let unfinished = 0;
      for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
        if (!passUnfinished(c)) continue;
        unfinished++;
        const [{ n: unpooled }] = await sql`SELECT count(*)::int AS n FROM consolidation_pool(${key})`;
        c.unpooled = Number(unpooled);
        // The key names who judged: the judge's model before the prompt
        // version, `<model>@p<n>`, or decide mode's decider and writer,
        // `<decider>+<writer>@p<n>d<m>` (SMD-3115). The command has to run
        // under that configuration, or consolidate.ts pools under another
        // key; the judge's own knobs since SMD-1901, so the remedy leaves
        // the extractor where it is. A key of this server's own models
        // needs none, whatever its versions, as before decide mode.
        const rest = key.slice(CONSOLIDATE_KEY_PREFIX.length);
        const decided = decideKeyModels(key);
        const judged = decided ? undefined : /^(.+)@p\d+$/.exec(rest)?.[1];
        // The key the scheduler runs now: this configuration's, whatever a
        // model name holds — the parse splits a `+` in a name wrongly
        // (review pass 2).
        const currentKey = key === consolidatePassKey(resolvedEmbed);
        const ownKey = currentKey || (resolvedEmbed.decider ? decided?.decider === resolvedEmbed.decider && decided.writer === judgeModel : judged === judgeModel);
        // The names are text read from the store, each printed as one shell word (review pass 5: unquoted, a
        // name with a space or a semicolon in it printed a command that ran something else).
        const envPrefix = ownKey ? ""
          : decided ? `OB1_CONSOLIDATE_DECIDER=${shellWord(decided.decider)} OB1_JUDGE_MODEL=${shellWord(decided.writer)} `
          : judged ? `${resolvedEmbed.decider ? "OB1_CONSOLIDATE_DECIDER= " : ""}OB1_JUDGE_MODEL=${shellWord(judged)} ` : "";
        const counts = formatPassCounts(c).replace(/ thoughts — /, " thoughts with entities — ");
        // Running: a worker holds a live lease, or the key's follower
        // stamped a fresh heartbeat and has not ended — between its polls
        // it holds none (SMD-2423, SMD-2261 item 7). An ok row, with no
        // remedy that would start a second worker.
        const l = leases.get(key) ?? NO_LEASES;
        const beat = facts.workers?.heartbeats.find((h) => h.worker === "consolidate" && h.job === key);
        const follower = beat && !beat.stale && !beat.ended ? beat : undefined;
        // The sleep scheduler, fresh, on this server's own key (SMD-1794):
        // heartbeat:sleep carries no job, so only the key this server's
        // configuration names can be its (SMD-2678's own row can match
        // the scheduler's), decide mode's included (SMD-3115).
        const sleeping = ownKey
          ? facts.workers?.heartbeats.find((h) => h.worker === "sleep" && !h.stale && !h.ended)
          : undefined;
        // A follower killed outright leaves its claims' leases live until
        // they lapse (900 s by default) while its heartbeat goes stale: the
        // heartbeat is the fresher word, so the row says the follower is
        // gone rather than "running" beside a workers row that says it is
        // (review pass 3, a walkthrough) — unless the scheduler is asleep,
        // whose own claims those live leases may be, beside an old
        // workers-profile row (SMD-1794 review pass 3).
        if (beat && !follower && l.live > 0 && !sleeping?.running) {
          add("consolidate pass", "warn",
              `${key}: ${counts} — its follower is not running (the workers row says so), and ${l.live} claim(s) it held keep live leases until ${l.liveUntil ?? "they lapse"} UTC`,
              `Start it again as the workers row says: it reclaims them once their leases lapse; the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`);
          continue;
        }
        if (l.live > 0 || follower) {
          const followerWords = follower
            ? `a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`
            : "";
          const r = runningRow(key, c, `${key}: ${counts} — ${l.live > 0 ? runningWords(l, c) : followerWords}`);
          add("consolidate pass", r.status, r.detail, r.fix);
          continue;
        }
        // An earlier prompt or decide version of this judge's key, which
        // ownKey also matches: no worker runs it any more — consolidate.ts
        // has no --job, and runs the current key as the scheduler does —
        // whether a scheduler runs here or not. Said so, with nothing to
        // finish or retry, its expired claims and failed rows included
        // (SMD-3485 review passes 1 to 3: it read as the scheduler's, and
        // "Finish it" ran the current key, beside it where it ran).
        if (ownKey && !currentKey) {
          add("consolidate pass", "ok", `${key}: ${counts} — an earlier prompt or decide version's pool, which no worker runs any more: consolidate.ts and the sleep scheduler judge these thoughts under ${consolidatePassKey(resolvedEmbed)}, nothing here to finish or retry${l.expired ? `; ${l.expired} claim(s) left by a worker that died, which nothing takes up` : ""}`);
          continue;
        }
        // No lease live, no follower: the sleep scheduler works the key it
        // runs now between its periods — its followers stamp through
        // heartbeat:sleep, and idle it holds no lease. The row is its, with
        // no remedy that starts a worker beside it, where it would read
        // stopped (an old workers-pass row included). A dead worker's
        // expired leases are its work too — it reclaims them when it next
        // works the key — so they add a clause and the reclaim, not "finish
        // it" beside it (SMD-3485; SMD-1794's review pass 2 had left them
        // their words below).
        if (sleeping) {
          const beside = followersBeside(facts.workers?.heartbeats ?? [], sleeping);
          const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${besideWords(beside)}` : "";
          const diedFix = l.expired ? fixOf(besideFix(beside), reclaim(key)) : "";
          const words = `${key}: ${counts} — the sleep scheduler runs this key (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "consolidate", "idle, no period running")})`;
          if (sleeping.outcome === "failed") {
            const failedRows = c.failed ? ` The retry_failed tool (work_type ${key}) puts its ${c.failed} failed row(s) back to pending once their cause is fixed.` : "";
            // Waiting mid-pass, the cause is the provider, by the row's own word (SMD-2905) — consolidation's wait,
            // not another pass's, the subject sweep's on the same chat endpoint among them (SMD-3306 PR 6b-2).
            add("consolidate pass", "warn", `${words}, and its last pass failed${died}`,
                fixOf(sleeping.running && sleeping.waitingMidPass?.includes("consolidate")
                  ? `The provider stopped answering mid-pass — check it, and the model provider rows here (--deep probes chat); the scheduler's pass goes on by itself once it answers, with no second worker.${failedRows}`
                  : `The scheduler's log says why — a pass refused at its start, which it retries, or the provider kept failing — with no second worker.${failedRows}`, diedFix));
          } else {
            const r = runningRow(key, c, words, died);
            if (l.expired) add("consolidate pass", "warn", r.detail, fixOf(r.fix ?? "", diedFix));
            else add("consolidate pass", r.status, r.detail, r.fix);
          }
          continue;
        }
        // A follower of this key that stopped or went stale: the workers
        // row names its restart, which finishes the pass — a one-shot run
        // here as well would be a second remedy, and a second worker
        // (review pass 2).
        const stoppedFollower = facts.workers?.heartbeats.some((h) => h.worker === "consolidate" && h.job === key);
        const failedNote = c.failed ? ` (--retry-failed for the ${c.failed} failed row(s) once their cause is fixed)` : "";
        add("consolidate pass", "warn",
            `${key}: ${counts} — ${l.expired > 0 ? diedWords(l) : "a consolidation pass under this key stopped before it finished"}`,
            `${l.expired > 0 ? reclaim(key) : ""}${stoppedFollower
                    ? `Its follower is not running: start it again as the workers row says${failedNote}; it finishes the pass.`
                    : `Finish it: cd db && ${envPrefix}bun consolidate.ts --url $DATABASE_URL${failedNote}; ${envPrefix}bun consolidate.ts --url $DATABASE_URL --status shows where it stands.`}`);
      }
      if (unfinished === 0) add("consolidate pass", "ok", `none unfinished`);
    }
  } catch (e) {
    add("consolidate pass", "warn", `could not verify: ${(e as Error).message}`,
        "The check reads thought_work_claims and consolidation_pool().");
  }

  // The review queue (SMD-2680): what consolidation proposed and nobody
  // has decided, from the record's own read (brain-info.ts), so this row,
  // brain_info and keyed /health say one thing. A backlog, not a broken
  // brain: it warns once the oldest pending row has waited past the
  // threshold, and never fails. Relations are not here — nothing waits
  // on one.
  {
    const p = facts.proposals;
    const knob = proposalsWarnDays(env.OB1_PROPOSALS_WARN_DAYS);
    if (p === null) {
      const u = facts.unread.proposals;
      if (!u) add("proposals", "skip", "no supersession_proposals — migration 029 is not applied.");
      // The queue's read touches supersession_proposals alone.
      else if (u.reason === "refused")
        add("proposals", "warn", `could not verify: ${u.message}`,
            "Grant the server's role SELECT on supersession_proposals — the server group's row (SMD-2680): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).");
      else if (u.reason === "invisible")
        add("proposals", "warn", `could not verify: ${u.message}`, "Put that schema on the server role's search_path (ALTER ROLE … SET search_path), or GRANT USAGE on it.");
      else add("proposals", "warn", `could not verify: ${u.message}`,
               u.reason === "timeout"
                 ? "A migration or a long transaction may hold supersession_proposals, or the scan outran the statement cap; run preflight again once it has finished."
                 : "The check reads supersession_proposals; the message says why it failed.");
    } else {
      // The board pairs are a read of their own (review pass 2): one
      // that did not answer is said, never shown as none (review pass
      // 3), and a refusal — the function's EXECUTE, or a table 079's
      // predicate reads — warns with its grant.
      const bu = facts.unread["proposals.boardPairs"];
      const denied = bu?.reason === "refused" ? deniedObject(bu.message) : null;
      const boardFix = bu?.reason !== "refused" ? null
        : denied?.kind === "function"
          ? `GRANT EXECUTE ON FUNCTION ${denied.name}(jsonb, jsonb) TO <the server's role>; — PUBLIC holds it unless a REVOKE took it (079).`
          : `Grant the server's role SELECT on ${denied?.name ?? "thoughts and thought_facets"} — the capture group's rows: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).`;
      const board = bu
        ? `; board pairs not counted (${bu.reason === "refused" ? bu.message : bu.reason === "timeout" ? "not read in time" : bu.reason === "deadline" ? "not read before the deadline" : bu.message})`
        : p.boardPairs ? `; ${p.boardPairs} pair two tickets the board does not link` : "";
      // A judge-mode server's pass leaves a stale proposal on a pair that holds an undecided settled part to a
      // decide-mode pass: it neither judges the pair, settles the proposal nor pools its thought for it
      // (SMD-4446 PR 2b-2, review pass 5: this row said of every stale proposal that the next pass settles
      // it, and that pass, run twice, left them). Counted where this server runs judge mode and its role may
      // read the parts, with the bound the census reads to; a read that fails says nothing more than before.
      let staleLeft = 0;
      if (p.stale > 0 && !resolvedEmbed.decider) {
        try {
          const [store] = (await sql.unsafe(PARTS_STORE_SQL)) as PartsStoreRow[];
          if (store?.has && store.reads) {
            const [l] = (await sql.unsafe(`SELECT count(*)::int AS n FROM (SELECT 1 FROM public.supersession_proposals p WHERE p.status = 'stale' AND ${pairHoldsPartSql("p")} LIMIT 10001) x`)) as { n: number }[];
            staleLeft = Math.min(Number(l.n), p.stale);
          }
        } catch { /* said as before */ }
      }
      const NEXT_PASS = "replaces one it finds in conflict again and settles one it does not";
      const LEFT = "on a pair that holds an undecided settled part: this server's judge-mode pass leaves those to a decide-mode pass";
      const stale = !p.stale ? ""
        : staleLeft === 0 ? `; ${p.stale} stale (${STALE_WHY}; the next pass ${NEXT_PASS})`
        : staleLeft === p.stale ? `; ${p.stale} stale (${STALE_WHY}, each ${LEFT}, which ${NEXT_PASS})`
        : `; ${p.stale} stale (${STALE_WHY}; the next pass ${NEXT_PASS}, but for ${staleLeft} ${LEFT})`;
      const settles = staleLeft === 0 ? "the next pass settles them" : staleLeft === p.stale ? "a decide-mode pass settles them" : "the next pass settles the others, and a decide-mode pass those";
      const words = p.pending === 0
        ? `none pending${stale}`
        : `${p.pending} pending review, the oldest judged ${p.oldestPendingS === null ? "at an unknown time" : `${ago(p.oldestPendingS)} ago`}${board}${stale}`;
      const old = p.pending > 0 && p.oldestPendingS !== null && p.oldestPendingS > knob.days * 86400;
      // The stale ones' flag after a comma: in parentheses after the command, bash refused it pasted with it (SMD-4584).
      const review = `cd db && bun consolidate.ts --url $DATABASE_URL --list${p.stale ? ", --list stale for the stale ones" : ""}, or the list_supersession_proposals tool, then --accept or --reject each`;
      // A knob that is not whole days and a refused board count warn on
      // their own; an old queue still says so beside them, with its remedy.
      const backlog = `A backlog, not a fault: review them — ${review}. OB1_PROPOSALS_WARN_DAYS (${knob.days}) sets how long after its verdict a proposal may wait before this row warns; a pass that re-judges a stale proposal restarts its clock.`;
      const knobFix = knob.problem ? `Set OB1_PROPOSALS_WARN_DAYS to whole days, 1 to 3650, or unset it for ${PROPOSALS_WARN_DAYS}.` : null;
      // The remedies in the detail's order: the board, the backlog, the knob (review pass 4).
      const fixes = [boardFix, old ? backlog : null, knobFix].filter((f): f is string => f !== null);
      const detail = `${words}${old ? ` — unreviewed past ${knob.days} day(s)` : ""}${knob.problem ? `${old ? ";" : " —"} ${knob.problem}, so ${PROPOSALS_WARN_DAYS} days are used` : ""}`;
      if (fixes.length) add("proposals", "warn", detail, fixes.join(" "));
      // Stale alone: the next pass settles them, or a decide-mode pass those this server's pass leaves
      // (`settles`), and --list stale shows each with the decision it takes (review pass 5).
      else add("proposals", "ok", p.pending > 0 ? `${words} — review with ${review}`
        : p.stale > 0 ? `${words} — ${settles}; to decide one sooner, cd db && bun consolidate.ts --url $DATABASE_URL --list stale shows each with its --accept or --reject`
        : words);
    }
  }

  // The settled parts' queue (SMD-4446 PR 3a-3, migration 151): what a decide-mode pass recorded and no
  // reviewer has decided. A queue, not a fault: a pending or a stale part never warns. Which parts wait for
  // the pass, and for what, is the lineage row's.
  //
  // The row is decided in one function, settledPartsCheck (brain-info.ts), whose docblock is the account of
  // every state: what it is given here is this run's own question to the catalog, whether the table stands in
  // public, put after the ledger was read; whether that ledger records 151, or why it was not read; the
  // record's read of the queue; and the by-the-ledger remedy.
  //
  // How it came to ask so. Review pass 3: a table not there while the ledger records 151 read "migration 151
  // not applied", a skip with no remedy. Review pass 4: the table's absence was taken from the record's
  // catalog read, made before the ledger's, so a preflight that overlapped the migrator's commit of 151 failed
  // a brain mid-migration, and a namesake outside public sent a brain with no table of its own to the search
  // path's warning. Review pass 5: a question that failed, and one that found a table the record had not,
  // each fell to "not applied", and three of the arms were held by no row; the arms left this block for the
  // function.
  {
    const stands = await sql.unsafe(`SELECT to_regclass('public.settled_parts') IS NOT NULL AS has_t`)
      .then((r): boolean | { error: string } => (r as { has_t: boolean }[])[0]?.has_t === true, (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    // The decision's forms (SMD-4446 PR 3b-2): the seven-argument one this server calls, and how many of the
    // name stand in public. A question that fails leaves the row the queue's alone.
    const decision = await sql.unsafe(`
              SELECT to_regprocedure('public.review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)') IS NOT NULL AS current,
                     (SELECT count(*)::int FROM pg_proc w JOIN pg_namespace wn ON wn.oid = w.pronamespace WHERE wn.nspname = 'public' AND w.proname = 'review_settled_part') AS forms`)
      .then((r) => (r as { current: boolean; forms: number }[])[0], () => undefined);
    const r = settledPartsCheck({
      stands,
      recorded: ledger.has("151") ? true : ledgerPresent && !ledgerRead ? { unread: whyUnread } : false,
      queue: facts.settledParts, unread: facts.unread.settledParts,
      remedy: ledgerRemedy("151", APPLY_151),
      ...(decision ? { decision: { current: decision.current === true, forms: Number(decision.forms), recorded: ledger.has(PART_DECISIONS_FILE.slice(0, 3)) ? true : ledgerPresent && !ledgerRead ? { unread: whyUnread } : false, remedy: APPLY_PART_DECISIONS } } : {}),
    });
    add("settled parts", r.status, r.detail, r.fix);
  }

  /**
   * An unfinished re-tag pass (SMD-2298 PR 3a). db/retag.ts is the claim
   * table's fourth consumer, under keys with the retag: prefix (one per
   * metadata model and prompt version); its first writing run records
   * its key in ob1_config.retag_key, and rebuild_derived requeues a
   * stale tags row under that key (150). The re-embed and consolidate
   * rows' rule: a pass is unfinished while a row under its key is
   * pending, leased or failed. "Not yet in the pool" is the worker's own
   * backlog, db/pass-keys.mjs's RETAG_BACKLOG_SQL, one definition. A live
   * lease, or a follower's fresh heartbeat for the key (PR 4a-2), is a
   * run in progress — but a live lease beside the key's follower row
   * stale or ended is a follower gone, its leases named for release; the
   * sleep scheduler's run of it (PR 4b-3) is read here since PR 4b-4 — a
   * fresh scheduler row naming the key (retagJob) is the run, its leases
   * and its pool its, and the backlog its next period's — so otherwise
   * pending rows wait for a run: one that stopped, or a text move's
   * rebuild requeued them (150), which nothing here tells apart. An
   * earlier key's pool with no live lease and no follower running it is
   * no worker's and counts as nothing unfinished. With nothing
   * unfinished, a backlog waiting for a run is said beside "none
   * unfinished": the lineage row counts its kinds (review pass 1: an
   * earlier pool hid it for good, and every pending row read as a run
   * that stopped). Since PR 3b the recorded key is the tags' target
   * recipe, and a row under another recipe is behind it: where this
   * server tags captures under another key than the one recorded, a line
   * says what follows (each capture behind it; a plain run here refused,
   * the switch the way forward; or the tree that recorded the key named).
   */
  try {
    const { RETAG_BACKLOG_AS_KEY_SQL, RETAG_BACKLOG_SQL, RETAG_KEY_PREFIX, formatPassCounts, parseRetagKey, passUnfinished, retagKey } = await import("../../../db/pass-keys.mjs");
    const { METADATA_PROMPT_VERSION } = await import("../../metadata.ts");
    const [{ claimsPresent, marksPresent, configPresent }] = await sql`
            SELECT to_regclass('thought_work_claims') IS NOT NULL AS "claimsPresent",
                   EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('derivations') AND attname = 'stale_since' AND NOT attisdropped) AS "marksPresent",
                   to_regclass('ob1_config') IS NOT NULL AS "configPresent"`;
    if (!claimsPresent) {
      add("retag pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
    } else if (!marksPresent) {
      add("retag pass", "skip", "not checked — derivations.stale_since does not exist (migration 063 not applied)");
    } else {
      const recorded: string | null = configPresent
        ? ((await sql`SELECT NULLIF(value, '') AS key FROM ob1_config WHERE key = 'retag_key'`) as { key: string | null }[])[0]?.key ?? null
        : null;
      const serverKey = retagKey(metaModel, METADATA_PROMPT_VERSION);
      const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c,
                     count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${RETAG_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
        ({ work_type: string; status: string; c: number } & LeaseRow)[];
      const leases = leasesByKey(rows);
      const byKey = new Map<string, PassCounts>();
      for (const r of rows) {
        const c = byKey.get(r.work_type) ?? { thoughts: 0, succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: 0 };
        const n = Number(r.c);
        if (r.status === "succeeded") c.succeeded = n;
        else if (r.status === "failed") c.failed = n;
        else if (r.status === "claimed") c.claimed = n;
        else if (r.status === "pending") c.pending = n;
        byKey.set(r.work_type, c);
      }
      type RetagBacklog = { missing: number; marked: number; stale: number; recipe: number; fallback: number; unpooled: number; due: number };
      // With no key recorded, a run under `key` records it before it pools: its backlog is the one with `key` the
      // target (PR 3b review pass 2: the recorded key's, none, had stood in for it, the run's recipe rows left out).
      const backlogOf = async (key: string) => ((await sql.unsafe(recorded === null ? RETAG_BACKLOG_AS_KEY_SQL : RETAG_BACKLOG_SQL, [key])) as RetagBacklog[])[0];
      // How a run reaches a key from this tree: under the key's own model, which the server's knob may name
      // otherwise. A key at another prompt version is not this tree's to run, its extractor writing its own: an
      // older one is left by --switch-key, a newer one is a newer tree's, which a switch here would take back. A
      // key db/retag.ts never makes (hand-set: --job refuses its shape) no run is under (review pass 1: a plain
      // run, refused, was named for it, and --switch-key for a newer tree's). `reclaims`: whether a pass claims
      // under the key again, so an expired lease's reclaim is true of it — the newer tree's does; no pass takes up
      // an older version's or a hand-set key's (review pass 2). `target`: the key the run it names records, whose
      // backlog the none-unfinished line counts (PR 3b review pass 3).
      const runUnder = (key: string): { prefix: string } | { words: string; reclaims: boolean; target: string } => {
        const parsed = parseRetagKey(key);
        if (parsed === null) {
          return { reclaims: false, target: serverKey, words: `${key} is not a key db/retag.ts makes (retag:<model>@p<version>), so no run is under it: cd db && bun retag.ts --url $DATABASE_URL --switch-key records ${serverKey}, and the backlog is re-tagged under it.` };
        }
        if (parsed.promptVersion > METADATA_PROMPT_VERSION) {
          return { reclaims: true, target: key, words: `${key} was recorded by a tree whose tag prompt is version ${parsed.promptVersion}, newer than this tree's ${METADATA_PROMPT_VERSION}: run db/retag.ts from that tree. A --switch-key here would re-tag the backlog back at version ${METADATA_PROMPT_VERSION}.` };
        }
        if (parsed.promptVersion < METADATA_PROMPT_VERSION) {
          return { reclaims: false, target: serverKey, words: `This tree's tag prompt is version ${METADATA_PROMPT_VERSION}, so a run here re-tags under ${serverKey}, which needs --switch-key: it records the new key, and the backlog is re-tagged under it.` };
        }
        return { prefix: parsed.model !== metaModel ? `OB1_METADATA_MODEL=${shellWord(parsed.model)} ` : "" };
      };
      let unfinished = 0;
      // The key a follower runs here (the workers row's K, review pass 5), and a re-tag follower's row that is no
      // longer stamping, under any key: where one is, the workers row says how the follower starts again, and a
      // one-shot run named here as well would be a second worker.
      const followerKey = recorded ?? serverKey;
      const followerGone = (facts.workers?.heartbeats ?? []).some((h) => h.worker === "retag" && !freshBeat(h));
      // The sleep scheduler, fresh, running `key` (SMD-2298 PR 4b-4): its row names the key it runs (retagJob, PR
      // 4b-2), so no configuration is read to guess it, as the consolidate row must. Its followers stamp through its
      // row, so a pool it works is its, with no remedy that starts a worker beside it.
      const sleepRow = sleepBeatOf(facts.workers?.heartbeats ?? []);
      const schedulerOn = (key: string): WorkerHeartbeat | undefined =>
        sleepRow !== undefined && freshBeat(sleepRow) && sleepRow.retagJob === key ? sleepRow : undefined;
      // Whether the scheduler takes re-tag (sleepTakesRetag), and the key it runs: a fresh row's own, a stopped one's
      // start under this configuration's.
      const schedTakes = sleepTakesRetag(sleepRow);
      const schedFresh = sleepRow !== undefined && freshBeat(sleepRow);
      const schedKey = !schedTakes ? undefined : schedFresh ? sleepRow!.retagJob : serverKey;
      // Held (key) by the record, as the scheduler reads it at its next poll, not by its row's last word: a hold the
      // row carries past a --switch-key the sleep row reads lifted, and a stopped row's start holds whatever its last
      // word was (review pass 2, walkthrough: the row's word, read here, said held beside the sleep row's lift).
      const schedHeld = schedTakes && recorded !== null && recorded !== schedKey;
      const schedHeldWords = `ob1_config.retag_key records ${recorded}, not ${schedKey}, the key the scheduler runs${schedFresh ? "" : " once started again"}`;
      // A key a follower can run: its model name one a row carries, which retag.ts --follow refuses otherwise — a
      // one-shot run is not refused (review pass 2: the rows sent the operator to each other under an unfit name).
      const follows = (k: string): boolean => {
        const pk = parseRetagKey(k);
        return pk !== null && retagKeyUnfit(pk.model, pk.promptVersion) === null;
      };
      for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
        if (!passUnfinished(c)) continue;
        c.unpooled = Number((await backlogOf(key)).unpooled);
        // The universe: what the key pooled, and the backlog not pooled under it (a re-tag is no corpus-wide pass).
        c.thoughts = c.succeeded + c.failed + c.claimed + c.pending + c.unpooled;
        const counts = formatPassCounts(c).replace(/ thoughts — /, " thoughts pooled or behind their tags — ");
        const l = leases.get(key) ?? NO_LEASES;
        // A follower of this key (SMD-2298 PR 4a-2), as the consolidate row reads one (SMD-2423, SMD-2261 item 7):
        // running while it holds a live lease or its fresh heartbeat has not ended — between its polls it holds
        // none. One killed outright leaves its claims' leases live while its row goes stale: the row is the
        // fresher word, so the follower reads gone, not running.
        const beat = facts.workers?.heartbeats.find((h) => h.worker === "retag" && h.job === key);
        const follower = beat && freshBeat(beat) ? beat : undefined;
        const sleeping = schedulerOn(key);
        // Live leases beside a stale hand follower's row are the scheduler's while it works this key, not a follower
        // gone (PR 4b-3 review pass 1's carried note: the row offered the release of the scheduler's own leases).
        if (beat && !follower && l.live > 0 && !sleeping?.running) {
          unfinished++;
          const how = runUnder(key);
          // Under another key than K no start here runs this pool again (review pass 5): its leases lapse, or are
          // returned; under K, the follower's start reclaims them.
          add("retag pass", "warn",
              `${key}: ${counts} — its follower is not running (the workers row says so), and ${l.live} claim(s) it held keep live leases until ${l.liveUntil ?? "they lapse"} UTC`,
              // Beside a scheduler that takes re-tag the follower is retired, as the workers row says, not started
              // (review pass 2, walkthrough: the first pass mended this in the no-lease branch alone). No row of a
              // follower under a model name no row carries is read, so this branch never meets one.
              key === followerKey && schedTakes
                ? `The sleep scheduler takes re-tag here${schedFresh ? "" : " once it is started again"} and will not run beside a re-tag follower: retire the follower's row as the workers row says, rather than start it. The leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now${key === schedKey ? `; the scheduler then re-tags the pool${schedHeld ? ", once its key hold is settled (the sleep row)" : ""}` : ""}.`
              // Under a key no follower of this tree runs (another prompt version, hand-set), the workers row points
              // here: the leases' release and the run that key takes (review pass 3: the rows pointed at each other).
              : key === followerKey && "words" in how
                ? `No follower here runs ${key}: the leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now. ${how.words}`
              : key === followerKey
                ? `Start it again as the workers row says: it reclaims them once their leases lapse; the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`
                : `${key} is an earlier key than ${followerKey}, which no start here runs again: the leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`);
          continue;
        }
        // A follower still running an earlier key than K — started before a --switch-key elsewhere: it reads the
        // recorded key only at its start, so it goes on tagging what stands behind K (review pass 5).
        if (follower && key !== followerKey) {
          unfinished++;
          add("retag pass", "warn",
              `${key}: ${counts} — a follower still runs ${key} (stamped ${ago(follower.ageS)} ago), not ${followerKey}, the key a follower here runs: what it tags stands behind ${followerKey}`,
              `Stop it (its log names it); the workers row then says how the follower under ${followerKey} starts.`);
          continue;
        }
        if (l.live > 0 || follower) {
          unfinished++;
          const followerWords = follower
            ? `a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`
            : "";
          const r = runningRow(key, c, `${key}: ${counts} — ${l.live > 0 ? runningWords(l, c) : followerWords}`);
          add("retag pass", r.status, r.detail, r.fix);
          continue;
        }
        // No live lease, no follower: the scheduler works the key it runs between its periods (PR 4b-4), as the
        // consolidate row reads it — its pool its, with no "finish it" beside it, and a dead worker's expired leases
        // its to reclaim when it next works the key.
        if (sleeping) {
          const beside = [...followersBeside(facts.workers?.heartbeats ?? [], sleeping), ...handFollowersOf(facts.workers?.heartbeats ?? [], "retag")];
          const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${besideWords(beside)}` : "";
          const diedFix = l.expired ? fixOf(besideFix(beside), reclaim(key)) : "";
          const words = `${key}: ${counts} — the sleep scheduler runs this key (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "retag", "idle, no period running")})`;
          unfinished++;
          if (schedHeld) {
            add("retag pass", "warn", `${words}${died}`, fixOf(`The scheduler holds re-tag (key): ${schedHeldWords}, and it re-tags nothing until that is settled — the sleep row says the ways out.`, diedFix));
          } else if (sleeping.outcome === "failed") {
            const failedRows = c.failed ? ` The retry_failed tool (work_type ${key}) puts its ${c.failed} failed row(s) back to pending once their cause is fixed.` : "";
            add("retag pass", "warn", `${words}, and its last pass failed${died}`,
                fixOf(sleeping.running && sleeping.waitingMidPass?.includes("retag")
                  ? `The provider stopped answering mid-pass — check it, and the model provider rows here (--deep probes chat); the scheduler's pass goes on by itself once it answers, with no second worker.${failedRows}`
                  : `The scheduler's log and the sleep row say why — re-tag set down for a period, a pass refused at its start, or the provider kept failing — with no second worker.${failedRows}`, diedFix));
          } else {
            const r = runningRow(key, c, words, died);
            if (l.expired) add("retag pass", "warn", r.detail, fixOf(r.fix ?? "", diedFix));
            else add("retag pass", r.status, r.detail, r.fix);
          }
          continue;
        }
        // A key other than the recorded one: a pool a --switch-key left (PR 2's record names it). db/retag.ts runs
        // the recorded key, refusing any other without --switch-key, and rebuild_derived feeds it: nothing finishes
        // this one, so it is said, with no remedy that would switch back.
        if (recorded !== null && key !== recorded) {
          add("retag pass", "ok", `${key}: ${counts} — an earlier key's pool, which no worker runs any more: db/retag.ts and rebuild_derived re-tag under ${recorded} (ob1_config.retag_key), nothing here to finish or retry`);
          continue;
        }
        unfinished++;
        const how = runUnder(key);
        // The flag in a sentence of its own, so the command pastes as it is (review pass 1).
        const failedNote = c.failed ? ` Once their cause is fixed, --retry-failed returns the ${c.failed} failed row(s) to the pool first.` : "";
        // A follower of this key that stopped or went stale: the workers row names its restart, which finishes the
        // pass — a one-shot run here as well would be a second worker (the consolidate row's rule).
        // Beside a scheduler that takes re-tag (stopped, or held on another key) a hand follower is no restart — the
        // workers row retires it (review pass 1: this said start it, the workers row retire it): a stopped scheduler
        // re-tags its own key's pool once started, and any other key's pool a one-shot run finishes, no follower.
        // Beside a scheduler held on the record, its ways out, the sleep row's — not a switch under the shell's model
        // (review pass 2, walkthrough: two commands for one switch).
        const finish = schedHeld ? `The sleep scheduler holds re-tag (key): ${schedHeldWords} — the sleep row says the ways out.${failedNote}`
          : "words" in how ? how.words
          : schedTakes && !schedFresh && key === schedKey ? `The sleep scheduler re-tags it once it is started again (the sleep row)${beat || followerGone ? "; a hand follower's row beside it is retired, as the workers row says" : ""}.${failedNote}`
          : (beat || followerGone) && !schedTakes && follows(key) ? `Its follower is not running: start it again as the workers row says; it finishes the pass.${failedNote}`
          : `Finish it: cd db && ${how.prefix}bun retag.ts --url $DATABASE_URL; ${how.prefix}bun retag.ts --url $DATABASE_URL --status shows where it stands.${failedNote}`;
        const waiting = c.pending > 0
          ? `${c.pending} pending row(s) wait for a run under this key: one that stopped, or a text move's rebuild requeued them`
          : `a run under this key left ${c.failed} failed row(s)`;
        const reclaims = l.expired > 0 && ("prefix" in how || how.reclaims);
        add("retag pass", "warn", `${key}: ${counts} — ${l.expired > 0 ? diedWords(l) : waiting}`, fixOf(reclaims ? reclaim(key) : "", finish));
      }
      if (unfinished === 0) {
        // With none recorded, a scheduler that takes re-tag records its own key (schedKey: a running one's retagJob, a
        // stopped one's start under this configuration) at its first period, the count's target then (review pass 3:
        // counted under the api's, it was not what the scheduler re-tags).
        const key = recorded ?? schedKey ?? serverKey;
        const how = runUnder(key);
        // An older prompt version's key or a hand-set one: the count is this server's key's, which a follower of
        // `key` pools none of — its switch, or a held scheduler's ways out (review pass 3: review pass 1 put the
        // follower ahead of the switch too).
        const switchFirst = "words" in how && how.target !== key;
        // The count is the run's the remedy names: a switch's records this server's key, so its backlog is the one
        // with that key the target (PR 3b review pass 3: the recorded key's stood beside a switch).
        const b = switchFirst
          ? ((await sql.unsafe(RETAG_BACKLOG_AS_KEY_SQL, [how.target])) as RetagBacklog[])[0]
          : await backlogOf(key);
        const behind = Number(b.missing) + Number(b.marked) + Number(b.stale) + Number(b.recipe) + Number(b.fallback);
        // With no key recorded the count is a first run's, this server's key the target (backlogOf), and the rows
        // behind it by their recipe alone are named (PR 3b review passes 1 and 2).
        const words = `none unfinished; ${behind} thought(s) behind their tags wait for a run${recorded === null ? ` (none has run here: ob1_config.retag_key is unset${Number(b.recipe) > 0 ? `; a first run records ${key}, ${b.recipe} of them behind it by their tags' recipe alone` : ""})` : ""}`;
        // A follower of the key takes the backlog at its next poll; one stopped, at its restart — not a one-shot run
        // beside it, a second worker (review pass 1: the line named the run whatever the follower did).
        const beat = facts.workers?.heartbeats.find((h) => h.worker === "retag" && h.job === key);
        // The scheduler that takes re-tag re-tags the backlog (PR 4b-4): a running one on this key — its claims each
        // poll, the rest at a rescan of its pools or a period other work begins — held, once its key is settled; a
        // stopped one, once started again.
        const sched = schedTakes ? sleepRow : undefined;
        // Held, by the record (review pass 2): said whatever key the count is under. Not held, the record is its key,
        // or none is — its first period records its own, which the api's may not be (review pass 2, walkthrough: a
        // hand run was named, which records the api's key and holds the scheduler).
        const schedWords = sched === undefined ? null
          : schedHeld ? `the sleep scheduler holds re-tag (key)${schedFresh ? "" : " once it is started again"} until its key is settled (the sleep row says how), then re-tags them`
          : !schedFresh ? "the sleep scheduler re-tags them once it is started again (the sleep row)"
          : `the sleep scheduler re-tags them (stamped ${ago(sched.ageS)} ago): in a period other work begins, or after its next rescan of its pools${recorded === null ? `, its first recording ${schedKey}${schedKey !== serverKey ? ` — not ${serverKey}, this server's: recreate api and the coordinator together (up -d api coordinator), or the captures stand behind it` : ""}` : ""}`;
        if (behind === 0) add("retag pass", "ok", "none unfinished");
        // A follower running the key is the fresher word, beside a stopped scheduler too (review pass 1).
        else if (beat && freshBeat(beat) && !switchFirst) add("retag pass", "ok", `${words} — the follower running this key (stamped ${ago(beat.ageS)} ago) pools them at its next poll`);
        else if (schedWords !== null) add("retag pass", "ok", `${words} — ${schedWords}`);
        else if ("words" in how) add("retag pass", "ok", `${words} — ${how.words}`);
        // Not beside a scheduler that takes re-tag, which refuses beside a follower: the workers row retires it.
        else if ((beat || followerGone) && sched === undefined && follows(key)) add("retag pass", "ok", `${words} — its follower is not running: start it again as the workers row says, and it re-tags them`);
        else add("retag pass", "ok", `${words} — cd db && ${how.prefix}bun retag.ts --url $DATABASE_URL re-tags them`);
      }
      // The server's captures against the target (PR 3b): a capture's tags carry this server's key, and a row under
      // another recipe than the recorded key's is behind it. Another model at this tree's version may be meant (a
      // fast model at capture, a stronger one re-tagging), so it is said, ok; another version or a hand-set key is
      // not this tree's to keep up — a plain run here is refused, or this tree is the older one.
      if (recorded !== null && recorded !== serverKey) {
        const rec = parseRetagKey(recorded);
        const lead = `ob1_config.retag_key is ${recorded}, and this server tags captures under ${serverKey}`;
        if (rec && rec.promptVersion === METADATA_PROMPT_VERSION) {
          add("retag pass", "ok", `${lead}: each capture's tags stand behind the recorded key until db/retag.ts re-tags them with ${rec.model}, one model call each`);
        } else if (rec && rec.promptVersion > METADATA_PROMPT_VERSION) {
          add("retag pass", "warn", `${lead}: the recorded key's tag prompt is version ${rec.promptVersion}, newer than this tree's ${METADATA_PROMPT_VERSION}, so this server's captures stand behind it`,
              `Run this server from the tree that recorded ${recorded}; db/retag.ts from there re-tags what this one captured.`);
        } else {
          add("retag pass", "warn", `${lead}: ${rec ? `this tree's tag prompt is version ${METADATA_PROMPT_VERSION}, newer than the recorded key's ${rec.promptVersion}` : `${recorded} is not a key db/retag.ts makes`}, so a plain run here is refused, and each capture's tags stand behind the recorded key`,
              schedHeld ? `The sleep scheduler holds re-tag (key) while ${recorded} is recorded: the sleep row says the ways out.`
                : `Make ${serverKey} the target: cd db && bun retag.ts --url $DATABASE_URL --switch-key records it, and re-tags the corpus under it (a --dry-run first says how many).`);
        }
      }
    }
  } catch (e) {
    add("retag pass", "warn", `could not verify: ${(e as Error).message}`,
        "The check reads thought_work_claims, derivations and ob1_config.retag_key.");
  }

  // The priority review's findings (SMD-3671 PR 2, migration 142): what
  // sleep's scan proposed and no operator has decided, from the record's
  // own read (brain-info.ts), so this row and brain_info say one thing. A
  // queue, not a fault: it never warns for pending findings, only when the
  // table could not be read. The priority row says what the role's grants
  // on it fail.
  {
    const r = priorityFindingsRow(facts.priorityFindings, facts.unread.priorityFindings);
    add("priority findings", r.status, r.detail, r.fix);
  }

  // The work threads (SMD-3306 PR 7a-2c): whether each thread's edges (120)
  // are the ones its thoughts want, from the record's own read (brain-info.ts
  // threadCensus), so this row and brain_info say one thing. Bounded and
  // exact: the first keys in key order, a key the bound cuts left out; the
  // row says when it stopped there. An unlinked key warns — a thread the
  // upgrade has not linked, or a gap a delete left — and never fails: every
  // read works without its edges, the thread's own reading the subjects. It
  // names no key: db/threads.ts --status does.
  {
    const r = threadsRow(facts.threads, facts.unread.threads);
    add("threads", r.status, r.detail, r.fix);
  }

  // The valid window (SMD-2011, migration 179): whether what keeps it stands — the audit trigger's and the projector's
  // bodies carry it (060 re-applied by hand puts back bodies that drop it), and the queue trigger feeds the pass — and
  // what the pass has still to take, the oldest row's age beside it. A queue, not a fault: sleep drains
  // it; a brain where nothing runs sleep keeps its windows where they were. Never a failure: every read works on the
  // window it finds.
  try {
    const [w] = (await sql`
            SELECT to_regprocedure('public.ob1_close_windows(integer)') IS NOT NULL AS has179,
                   EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE n.nspname = 'public' AND p.proname = 'thoughts_write_audit' AND p.prosrc LIKE '%ob1:valid-window-in-the-diff%') AS audit_body,
                   EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE n.nspname = 'public' AND p.proname = 'ob1_project_thought_event' AND p.prosrc LIKE '%ob1:valid-window-projected%') AS projector_body,
                   EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.thoughts'::regclass AND t.tgname = 'thoughts_window_queue'
                              AND t.tgenabled <> 'D') AS queue_trigger,
                   to_regprocedure('public.ob1_window_close(uuid, timestamptz, timestamptz, timestamptz)') IS NOT NULL AS has187,
                   ARRAY(SELECT DISTINCT p.proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.prosrc !~ 'stated_until|ob1_capture_window|ob1_window_close[(]'
                            AND (p.proname IN ('thoughts_write_audit', 'ob1_project_thought_event', 'thoughts_queue_window', 'ob1_window_close_of', 'update_thought', 'ob1_windows_of', 'thought_validity')
                                 OR p.proname = 'upsert_thought' AND p.pronargs < 4)
                          ORDER BY 1) AS before_187`) as { has179: boolean; audit_body: boolean; projector_body: boolean; queue_trigger: boolean; has187: boolean; before_187: string[] }[];
    const APPLY_179 = "Apply db/migrations/179_valid_window.sql: cd db && bun migrate.ts --url <the owner's connection string> applies it, or re-runs it where the ledger records it.";
    if (!w.has179) {
      add("window pass", "skip", "not checked — ob1_close_windows does not exist (migration 179 not applied)");
    } else if (!w.audit_body || !w.projector_body) {
      const which = [!w.audit_body ? "the audit trigger's" : "", !w.projector_body ? "the projector's" : ""].filter(Boolean).join(" and ");
      add("window pass", "warn", `${which} body is from before 179 (060 re-applied by hand): ${!w.audit_body ? "a raw write of a thought's valid window is no event and a projection is not held to it" : ""}${!w.audit_body && !w.projector_body ? "; " : ""}${!w.projector_body ? "the window pass's events project no window, and a fold rebuilds none" : ""}`,
          ledgerRemedy("179", APPLY_179));
    } else if (!w.queue_trigger) {
      add("window pass", "warn", "the trigger thoughts_window_queue is missing or disabled: a pointer set, moved or cleared queues no window, so the older thought's valid_until stays where it was",
          ledgerRemedy("179", APPLY_179));
    } else if (w.has187 && w.before_187.length > 0) {
      // SMD-2011 PR 3: 187 stands and a file it carries was applied by hand over it.
      add("window pass", "warn", `${w.before_187.join(", ")} ${w.before_187.length === 1 ? "is" : "are"} from before 187 (an earlier file applied by hand over it): a valid window a write states is dropped, or read by the rule before it`,
          ledgerRemedy("187", "Apply db/migrations/187_stated_window.sql: cd db && bun migrate.ts --url <the owner's connection string> applies it where the ledger does not record it."));
    } else {
      const queued = await sql`SELECT count(*)::int AS n, extract(epoch FROM now() - min(queued_at))::bigint AS oldest_s FROM ob1_window_queue`
        .then((r) => (r as { n: number; oldest_s: number | null }[])[0], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
      if (queued instanceof Error && sqlState(queued) === "42501") {
        // The queue is the worker group's to read; a server's role need not hold it (review pass 1).
        add("window pass", "ok", `the bodies stand; the queue is not read by this role (${queued.message}) — it is the worker group's, which sleep's role holds`);
      } else if (queued instanceof Error) {
        // Any other failure is not a role's want (review pass 2: a dropped table or a timeout read as ok).
        add("window pass", "warn", `the bodies stand, but the queue could not be read: ${queued.message}`,
            "The row reads ob1_window_queue; the message says why it failed. Migration 179 makes the table: cd db && bun migrate.ts --url <the owner's connection string> applies it, or re-runs it where the ledger records it.");
      } else if (queued.n > 0 && Number(queued.oldest_s ?? 0) > WINDOW_STALE_S) {
        // Rows a day old: nothing drains the queue — sleep is not run, or its pass stopped (review pass 1).
        add("window pass", "warn", `the bodies stand, but ${queued.n} queued row(s) wait, the oldest ${fmtAge(Number(queued.oldest_s))} old: the window pass has not taken them, so those thoughts' windows are where they were — sleep is not running, its pass stopped, or one work period has held it that long (it runs at idle polls and at a period's start)`,
            "Run the sleep scheduler, which runs the pass at each idle poll and each period's start: the coordinator runs it where OB1_PASSES names sleep, or cd db && bun sleep.ts by hand, under a role holding every group (bun migrate.ts --grant <role>). Its log says `window pass: …` when the pass stopped, and why; the sleep row says whether a period is running.");
      } else {
        add("window pass", "ok", queued.n === 0
          ? "the bodies stand and the queue is empty: every window is where its pointers put it"
          : `the bodies stand; ${queued.n} queued row(s) for sleep's window pass, the oldest ${fmtAge(Number(queued.oldest_s ?? 0))} old — a window lags its pointer until the pass takes it`);
      }
    }
  } catch (e) {
    add("window pass", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_proc, pg_trigger and ob1_window_queue.");
  }
}

/** How old the queue's oldest row may be before the row says nothing drains it: a day, past a usual work period. */
const WINDOW_STALE_S = 86_400;

/** A queue row's age in words: in seconds, minutes, hours or days, the largest unit it holds two of. */
function fmtAge(s: number): string {
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}
