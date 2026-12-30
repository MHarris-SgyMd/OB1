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

import type { Ctx } from "./context.ts";
import { RUN_SWEPT_CODE } from "./runs.ts";

/**
 * Seconds from one tick's end to the next one's start. A run nothing else closed, with no call held on it, is closed
 * within that long of its deadline and the tick's own length: a tick takes the runs oldest deadline first and waits
 * RUN_SWEEP_WAIT_MS on each one a call still holds, so some seconds more where many are held (review pass 3: of
 * 2,843 runs swept in a soak, 120 were closed more than 5.9 s past their deadline, the latest at 7.2 s).
 */
export const RUN_SWEEP_INTERVAL_S = 5;
/** The runs a tick reads, oldest deadline first; a tick that read as many has more to close, and the next comes at once. */
export const RUN_SWEEP_SCAN = 1_000;
/** The longest a tick waits for one run's rows, in milliseconds: a held call's run is left for the next tick. */
export const RUN_SWEEP_WAIT_MS = 250;
/** How often the loop deletes the closed runs past retention: retention is counted in days. */
const RUN_PRUNE_EVERY_MS = 3_600_000;
/** How long the loop leaves a database it cannot sweep before it looks again: the table not there, or not this role's to read. */
const RUN_IDLE_LOOK_MS = 300_000;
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
 * OB1_RUN_RETENTION_DAYS: whole days a closed run's row is kept, 1 to MAX_RUN_RETENTION_DAYS; unset, the default.
 * A value that does not read gives no days (null), and says so: nothing is deleted until it reads. It is never taken
 * for the default, since the first deletion comes two seconds after the server starts: a value meant to keep rows
 * longer (5000, `365d`) or to keep them all (`0`, `off`) would delete on 7 days what it was set to keep (review pass 3).
 */
export function runRetentionFrom(raw: string | undefined): { days: number | null; problem: string | null } {
  const v = raw?.trim();
  if (v === undefined || v === "") return { days: DEFAULT_RUN_RETENTION_DAYS, problem: null };
  if (/^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_RUN_RETENTION_DAYS) return { days: Number(v), problem: null };
  return { days: null, problem: `OB1_RUN_RETENTION_DAYS=${JSON.stringify(raw)} is not a whole number of days from 1 to ${MAX_RUN_RETENTION_DAYS}; no closed run's row is deleted until it is (unset, they are kept ${DEFAULT_RUN_RETENTION_DAYS} days)` };
}

/** What a tick did. */
export type RunSweepTick = {
  /** Another process holds the leader lock, or the store has no runs: this tick read and wrote nothing. */
  skipped: boolean;
  /** The runs' table is not there (`absent`) or not this role's to read (`ungranted`): nothing to sweep, and nothing asked that the database would refuse. Null where it can be read. */
  idle: "absent" | "ungranted" | null;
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
 * `stopped` is read before each close and before the deletion: a stop starts no further one, and the tick ends
 * with what it had closed, for the loop to say.
 * A database with no runs table, or a role that may not read it, is `idle`: nothing is read. A read that throws,
 * the database away, throws out of the tick, and the loop backs off.
 */
export async function sweepRunsOnce(ctx: Ctx, opts: { pruneDays?: number | null; stopped?: () => boolean } = {}): Promise<RunSweepTick> {
  const tick: RunSweepTick = { skipped: false, idle: null, unavailable: 0, outcomeUnknown: 0, held: 0, failed: 0, firstError: null, more: false, pruned: null, pruneError: null, lockKept: false };
  const store = await ctx.store();
  if (!store.runsPastDeadline || !store.closeRun) return { ...tick, skipped: true };
  // Asked of the catalogue first, which refuses no one: a server whose role was never given the runs group (a plain
  // grant leaves it out) serves no run, and its sweep must not send a read the database refuses and logs, tick
  // after tick (review pass 3).
  const readable = store.runsReadable ? await store.runsReadable() : "ok";
  if (readable !== "ok") return { ...tick, idle: readable };
  // A suite's fake store may hold no lock: it acts alone.
  const release = store.sweepLock ? await store.sweepLock() : async () => true;
  if (!release) return { ...tick, skipped: true };
  try {
    const due = await store.runsPastDeadline(RUN_SWEEP_SCAN);
    tick.more = due.length >= RUN_SWEEP_SCAN;
    for (const digest of due) {
      if (opts.stopped?.()) break;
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
    if (opts.pruneDays != null && store.pruneRuns && !opts.stopped?.()) {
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

/** Why an idle loop has nothing to sweep, in a line's words: neither is a fault of a server that serves no plugin workflow. */
const IDLE_WORDS: Record<"absent" | "ungranted", string> = {
  absent: "this database has no coordinator_runs table (migration 180 not applied?), so there is no run to close",
  ungranted: "this server's database role does not hold the runs' tables, so it serves no run and has none to close; a REST core that serves plugin workflows is granted the runs group (cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups runs)",
};

/**
 * The loop: a tick FIRST_SWEEP_DELAY_MS after start, then one every `intervalS`, or at once after a tick that closed
 * something and read as many runs as it may; never two at once. A tick that throws doubles the wait, up to
 * MAX_TICK_BACKOFF times the interval, and a tick that runs resets it. Where the runs' table cannot be swept (not
 * there, or not this role's to read) the loop is idle, says why once, and looks again every `idleLookMs`, five
 * minutes. The closed runs past `retentionDays` are deleted at the first tick and then once every `pruneEveryMs`, an
 * hour unless a suite names another; a deletion that fails is tried again after as long, and holds no tick back.
 * With no `retentionDays` (a setting that did not read) nothing is deleted.
 *
 * Says a line when a tick closed runs, when runs past their deadline are first found held by a call, when closes
 * fail and their count changes, when rows are deleted past retention, when that deletion fails in words that differ
 * from the last, a tick that throws when its words differ from the last, and once if the lock was not let go.
 * Never one per idle tick, and never a run's id or digest. A tick in flight when the loop is stopped makes no
 * further close, says its lines as it ends, and is followed by no other; `settled()` resolves once it has ended, so
 * a server stopping waits for it before it closes the store (review pass 3: a started server exited 16 ms after
 * its signal, and the 305 runs its tick had closed went unsaid).
 */
export function startRunSweep(ctx: Ctx, opts: { intervalS?: number; retentionDays: number | null; log?: (line: string) => void; firstDelayMs?: number; pruneEveryMs?: number; idleLookMs?: number }): { stop(): void; ticks(): number; settled(): Promise<void> } {
  const log = opts.log ?? ((line: string) => console.log(line));
  const intervalMs = (opts.intervalS ?? RUN_SWEEP_INTERVAL_S) * 1000;
  /** The tick in flight, or null between ticks. */
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1;
  let ticks = 0;
  let threw = "";
  let lockSaid = false;
  let heldSaid = false;
  let failedSaid = 0;
  let pruneSaid = "";
  let idleSaid: "absent" | "ungranted" | null = null;
  const pruneEveryMs = opts.pruneEveryMs ?? RUN_PRUNE_EVERY_MS;
  let prunedAt: number | null = null;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => { inFlight = run().finally(() => { inFlight = null; }); }, Math.min(ms, MAX_TIMER_MS));
    // The sweep never holds the process open: a stop exits as it would without it.
    (timer as { unref?: () => void }).unref?.();
  };
  const run = async () => {
    let next = intervalMs;
    try {
      const prune = opts.retentionDays !== null && (prunedAt === null || Date.now() - prunedAt >= pruneEveryMs);
      const t = await sweepRunsOnce(ctx, { pruneDays: prune ? opts.retentionDays : null, stopped: () => stopped });
      ticks++;
      backoff = 1;
      threw = "";
      // No stop check here: a tick that ended as the loop was stopped still says what it closed and deleted, since
      // its writes are committed (review pass 2). The stop keeps it from a further close, and the next tick from being scheduled.
      if (t.lockKept && !lockSaid) {
        log("run sweep: the leader lock was not let go by the session that took it — a pooler in statement or transaction mode between this server and Postgres? Point DATABASE_URL at Postgres itself; no other server sweeps until this one's connection closes");
        lockSaid = true;
      }
      if (t.skipped) return;
      if (t.idle !== null) {
        if (t.idle !== idleSaid) log(`run sweep: idle — ${IDLE_WORDS[t.idle]}; looked at again every ${Math.round((opts.idleLookMs ?? RUN_IDLE_LOOK_MS) / 60_000)} min`);
        idleSaid = t.idle;
        next = opts.idleLookMs ?? RUN_IDLE_LOOK_MS;
        return;
      }
      if (idleSaid !== null) log("run sweep: the runs' table can be read now; runs past their deadline are closed from here on");
      idleSaid = null;
      if (t.pruned !== null || t.pruneError !== null) prunedAt = Date.now();
      const closed = t.unavailable + t.outcomeUnknown;
      if (closed > 0) log(`run sweep: closed ${closed} run${closed === 1 ? "" : "s"} past the deadline that nothing else had closed — ${t.unavailable} unavailable (no handle was spent, so nothing ran), ${t.outcomeUnknown} outcome_unknown (a handle was spent); each one's input row went with it`);
      if (t.held > 0 && !heldSaid) log(`run sweep: ${t.held} run${t.held === 1 ? "" : "s"} past the deadline ${t.held === 1 ? "has" : "have"} a call still in flight, begun before it; each is closed once its calls end`);
      heldSaid = t.held > 0;
      if (t.failed > 0 && t.failed !== failedSaid) log(`run sweep: ${t.failed} run${t.failed === 1 ? "" : "s"} past the deadline could not be closed, and ${t.failed === 1 ? "is" : "are"} tried again at the next tick${t.firstError ? ` (first: ${t.firstError})` : ""}`);
      failedSaid = t.failed;
      if (t.pruned) log(`run sweep: deleted ${t.pruned} run row${t.pruned === 1 ? "" : "s"} closed more than ${opts.retentionDays} day${opts.retentionDays === 1 ? "" : "s"} ago (OB1_RUN_RETENTION_DAYS)`);
      if (t.pruneError !== null && t.pruneError !== pruneSaid) log(`run sweep: the closed runs' rows past retention could not be deleted, and are tried again in ${Math.round(pruneEveryMs / 60_000)} min (${t.pruneError})`);
      if (t.pruned !== null || t.pruneError !== null) pruneSaid = t.pruneError ?? "";
      // More past the deadline than a tick reads, and this one made headway: the next comes at once.
      if (t.more && closed > 0) next = 0;
    } catch (e) {
      ticks++;
      // After a stop the pool is closing and its errors are expected.
      if (stopped) return;
      backoff = Math.min(backoff * 2, MAX_TICK_BACKOFF);
      const words = cut(e instanceof Error ? e.message : String(e));
      if (words !== threw) log(`run sweep: the tick failed: ${words}; tried again in ${Math.round(Math.min(intervalMs * backoff, MAX_TIMER_MS) / 1000)} s`);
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
    settled: () => inFlight ?? Promise.resolve(),
  };
}
