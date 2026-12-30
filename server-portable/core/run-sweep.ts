// The run sweep (SMD-5501 PR 2; docs/brain-coordinator.md, row 16, "every run closes, and its input row goes,
// whatever was lost"): the REST core's loop that closes each open run past its deadline that nothing else closed, and
// deletes the closed runs' rows past retention. Chosen by the maintainer on 2026-12-24 over the coordinator closing
// runs alone: a run whose request an `api` restart lost, whose coordinator went away or whose n8n never answered
// still closes, and its input's row goes with it.
//
// What the sweep closes a run as is what the REST core knows of it (row 16's first invariant): `unavailable` where no
// handle of the run was spent, so nothing ran, and `outcome_unknown` where one was. The code is RUN_SWEPT_CODE.
//
// A run with a call still held on it (store.withRunHeld) is not closed under that call: the sweep waits a moment for
// the run's row, leaves it, and comes back at the next tick, so nothing the REST core accepted for a run commits
// after its close (row 16's third invariant, which the maintainer's choice of the same day keeps by having a close
// wait). Such a run closes late, by as long as its last call runs. No new call begins on it meanwhile: a call past
// the deadline is refused as it begins.
//
// One sweeps at a time: a tick acts only under the store's leader lock (sweepLock), as the vector mender's does.

import { sqlState } from "../sqlstate.ts";
import type { Ctx } from "./context.ts";
import { RUN_SWEPT_CODE } from "./runs.ts";

/** Seconds between ticks: how long past its deadline a run nothing else closed may stay open, and its input with it, when no call is held on it. */
export const RUN_SWEEP_INTERVAL_S = 5;
/** The runs a tick reads, oldest deadline first; a tick that read as many has more to close, and the next comes at once. */
export const RUN_SWEEP_SCAN = 1_000;
/** The longest a tick waits for one run's rows, in milliseconds: a held call's run is left for the next tick. */
export const RUN_SWEEP_WAIT_MS = 250;
/** How often the loop deletes the closed runs past retention: retention is counted in days. */
const RUN_PRUNE_EVERY_MS = 3_600_000;
/** The first tick's delay after start, so the runs a restart orphaned are closed soon after it. */
const FIRST_SWEEP_DELAY_MS = 2_000;
/** The most a run of ticks that throw (the database away, the read refused) stretches the interval, as a multiple of it. */
const MAX_TICK_BACKOFF = 64;
/** setTimeout's ceiling: a longer delay fires at once (Bun, as Node), so every delay is clamped to it. */
const MAX_TIMER_MS = 2_147_483_647;

/** Days a closed run's row is kept when OB1_RUN_RETENTION_DAYS is unset (docs/brain-coordinator.md, "Failure and limits"). */
export const DEFAULT_RUN_RETENTION_DAYS = 7;
/** The most days the setting takes: ten years. */
export const MAX_RUN_RETENTION_DAYS = 3_650;

/**
 * OB1_RUN_RETENTION_DAYS: whole days a closed run's row is kept, 1 to MAX_RUN_RETENTION_DAYS. A value that does not
 * read falls back to the default and says so: a typo must not keep rows for good, nor delete them a day in.
 */
export function runRetentionFrom(raw: string | undefined): { days: number; problem: string | null } {
  const v = raw?.trim();
  if (v === undefined || v === "") return { days: DEFAULT_RUN_RETENTION_DAYS, problem: null };
  if (/^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_RUN_RETENTION_DAYS) return { days: Number(v), problem: null };
  return { days: DEFAULT_RUN_RETENTION_DAYS, problem: `OB1_RUN_RETENTION_DAYS=${JSON.stringify(raw)} is not a whole number of days from 1 to ${MAX_RUN_RETENTION_DAYS}; a closed run's row is kept ${DEFAULT_RUN_RETENTION_DAYS} days` };
}

/** What a tick did. */
export type RunSweepTick = {
  /** Another process holds the leader lock, or the store has no runs: this tick read and wrote nothing. */
  skipped: boolean;
  /** Runs closed `unavailable`: past their deadline with no handle spent. */
  unavailable: number;
  /** Runs closed `outcome_unknown`: past their deadline with a handle spent. */
  outcomeUnknown: number;
  /** Runs past their deadline left open because a call is still held on them. */
  held: number;
  /** Runs whose close threw, and the first one's words. */
  failed: number;
  firstError: string | null;
  /** The tick read as many runs as it may: more may be past their deadline. */
  more: boolean;
  /** Closed runs' rows deleted past retention; null when this tick did not prune, or its deletion failed. */
  pruned: number | null;
  /** Why this tick's deletion past retention failed, in the error's words; null when it did not, or was not tried. */
  pruneError: string | null;
  /** The leader lock was not let go by the session that took it, which is still open (a pooler in statement or transaction mode). */
  lockKept: boolean;
};

const cut = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}…` : s);

/**
 * One tick: under the leader lock, each open run past its deadline, oldest deadline first, closed in a transaction
 * of its own (one run's refusal closes no other's, migration 180's note), then, given `pruneDays`, the closed runs
 * past retention deleted. A run a call is held on is counted `held` and left; one another closer reached first is
 * nothing to count. The deletion's failure is its own (`pruneError`): the closes before it stand and are reported.
 * A read of the runs that throws, the database away or the role refused, throws out of the tick, and the loop
 * backs off.
 */
export async function sweepRunsOnce(ctx: Ctx, opts: { pruneDays?: number | null } = {}): Promise<RunSweepTick> {
  const tick: RunSweepTick = { skipped: false, unavailable: 0, outcomeUnknown: 0, held: 0, failed: 0, firstError: null, more: false, pruned: null, pruneError: null, lockKept: false };
  const store = await ctx.store();
  if (!store.runsPastDeadline || !store.closeRun) return { ...tick, skipped: true };
  // A suite's fake store may hold no lock: it acts alone.
  const release = store.sweepLock ? await store.sweepLock() : async () => true;
  if (!release) return { ...tick, skipped: true };
  try {
    const due = await store.runsPastDeadline(RUN_SWEEP_SCAN);
    tick.more = due.length >= RUN_SWEEP_SCAN;
    for (const digest of due) {
      try {
        const closed = await store.closeRun(digest, { state: "unavailable", failureCode: RUN_SWEPT_CODE, pastDeadline: true, waitMs: RUN_SWEEP_WAIT_MS });
        if (closed.status === "closed") {
          if (closed.state === "unavailable") tick.unavailable++;
          else tick.outcomeUnknown++;
        } else if (closed.status === "held") {
          tick.held++;
        }
      } catch (e) {
        tick.failed++;
        tick.firstError ??= cut(e instanceof Error ? e.message : String(e));
      }
    }
    if (opts.pruneDays != null && store.pruneRuns) {
      try {
        tick.pruned = await store.pruneRuns(opts.pruneDays);
      } catch (e) {
        tick.pruneError = cut(e instanceof Error ? e.message : String(e));
      }
    }
  } finally {
    // A release that throws has lost its session, and the lock went with it: not kept, and never the tick's failure.
    tick.lockKept = !(await release().catch(() => true));
  }
  return tick;
}

/** Why a tick whose read of the runs threw can do nothing until an operator acts, in a line's words; null for any other failure. */
function idleCause(e: unknown): string | null {
  const state = sqlState(e);
  if (state === "42P01") return "this database has no coordinator_runs table (migration 180 not applied?), so there is no run to close";
  if (state === "42501") return "this server's database role may not read the runs' table (the runs group grants it: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups runs)";
  return null;
}

/**
 * The loop: a tick FIRST_SWEEP_DELAY_MS after start, then one every `intervalS`, or at once after a tick that closed
 * something and read as many runs as it may; never two at once. A tick that throws doubles the wait, up to
 * MAX_TICK_BACKOFF times the interval, and a tick that runs resets it. The closed runs past `retentionDays` are
 * deleted at the first tick and then once every `pruneEveryMs`, an hour unless a suite names another; a deletion that
 * fails is tried again after as long, and holds no tick back.
 *
 * Says a line when a tick closed runs, when runs past their deadline are first found held by a call, when closes
 * fail and their count changes, when rows are deleted past retention, when that deletion fails in words that differ
 * from the last, a tick that throws when its words differ from the last, and once if the lock was not let go.
 * Never one per idle tick, and never a run's id or digest. A tick in flight when the loop is stopped still says its
 * lines as it ends, and no other tick follows it.
 */
export function startRunSweep(ctx: Ctx, opts: { intervalS?: number; retentionDays: number; log?: (line: string) => void; firstDelayMs?: number; pruneEveryMs?: number }): { stop(): void; ticks(): number } {
  const log = opts.log ?? ((line: string) => console.log(line));
  const intervalMs = (opts.intervalS ?? RUN_SWEEP_INTERVAL_S) * 1000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1;
  let ticks = 0;
  let threw = "";
  let lockSaid = false;
  let heldSaid = false;
  let failedSaid = 0;
  let pruneSaid = "";
  const pruneEveryMs = opts.pruneEveryMs ?? RUN_PRUNE_EVERY_MS;
  let prunedAt: number | null = null;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(run, Math.min(ms, MAX_TIMER_MS));
    // The sweep never holds the process open: a stop exits as it would without it.
    (timer as { unref?: () => void }).unref?.();
  };
  const run = async () => {
    let next = intervalMs;
    try {
      const prune = prunedAt === null || Date.now() - prunedAt >= pruneEveryMs;
      const t = await sweepRunsOnce(ctx, { pruneDays: prune ? opts.retentionDays : null });
      ticks++;
      backoff = 1;
      threw = "";
      // No stop check here: a tick that ended as the loop was stopped still says what it closed and deleted, since
      // its writes are committed (review pass 2). The stop only keeps the next tick from being scheduled.
      if (t.lockKept && !lockSaid) {
        log("run sweep: the leader lock was not let go by the session that took it — a pooler in statement or transaction mode between this server and Postgres? Point DATABASE_URL at Postgres itself; no other server sweeps until this one's connection closes");
        lockSaid = true;
      }
      if (t.skipped) return;
      if (t.pruned !== null || t.pruneError !== null) prunedAt = Date.now();
      const closed = t.unavailable + t.outcomeUnknown;
      if (closed > 0) log(`run sweep: closed ${closed} run${closed === 1 ? "" : "s"} past the deadline that nothing else had closed — ${t.unavailable} unavailable (no handle was spent, so nothing ran), ${t.outcomeUnknown} outcome_unknown (a handle was spent); each one's input row went with it`);
      if (t.held > 0 && !heldSaid) log(`run sweep: ${t.held} run${t.held === 1 ? "" : "s"} past the deadline ${t.held === 1 ? "has" : "have"} a call still in flight, begun before it; each is closed once its calls end`);
      heldSaid = t.held > 0;
      if (t.failed > 0 && t.failed !== failedSaid) log(`run sweep: ${t.failed} run${t.failed === 1 ? "" : "s"} past the deadline could not be closed, and ${t.failed === 1 ? "is" : "are"} tried again at the next tick${t.firstError ? ` (first: ${t.firstError})` : ""}`);
      failedSaid = t.failed;
      if (t.pruned) log(`run sweep: deleted ${t.pruned} run row${t.pruned === 1 ? "" : "s"} closed more than ${opts.retentionDays} day${opts.retentionDays === 1 ? "" : "s"} ago (OB1_RUN_RETENTION_DAYS)`);
      if (t.pruneError !== null && t.pruneError !== pruneSaid) log(`run sweep: the closed runs' rows past retention could not be deleted, and are tried again in ${Math.round(pruneEveryMs / 60_000)} min; runs are still closed at their deadline (${t.pruneError})`);
      if (t.pruned !== null || t.pruneError !== null) pruneSaid = t.pruneError ?? "";
      // More past the deadline than a tick reads, and this one made headway: the next comes at once.
      if (t.more && closed > 0) next = 0;
    } catch (e) {
      ticks++;
      // After a stop the pool is closing and its errors are expected.
      if (stopped) return;
      backoff = Math.min(backoff * 2, MAX_TICK_BACKOFF);
      const idle = idleCause(e);
      const words = idle ?? cut(e instanceof Error ? e.message : String(e));
      if (words !== threw) log(idle ? `run sweep: idle — ${idle}` : `run sweep: the tick failed: ${words}; tried again in ${Math.round(Math.min(intervalMs * backoff, MAX_TIMER_MS) / 1000)} s`);
      threw = words;
    } finally {
      if (!stopped) schedule(next * backoff);
    }
  };
  schedule(opts.firstDelayMs ?? FIRST_SWEEP_DELAY_MS);
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    ticks: () => ticks,
  };
}
