/**
 * lease.ts — the heartbeat that keeps a worker's leases alive while it works,
 * the one rule for sizing a lease against it, the signals that stop a pass
 * (`stopOnSignals`, SMD-2304), and the CLI's door that installs them
 * (`passDoor`, SMD-5387).
 *
 * The lease rule is shared by the four claim passes that size a lease by it —
 * reembed.ts, extract-entities.ts, consolidate.ts and retag.ts — so it lives
 * once (SMD-1023).
 *
 * Before migration 031 a lease was stamped per claim and could not be moved,
 * so each worker carried arithmetic of its own to keep a batch inside it:
 * reembed.ts grew its default lease to --batch × the timeout, and
 * extract-entities.ts and consolidate.ts refused the product above the lease
 * and defaulted to one thought per claim.
 * A heartbeat retires all of it. While a worker holds rows it calls
 * `renew_claims` every --heartbeat seconds, which moves every deadline it holds
 * to now() + --ttl; so the lease has to outlast a MISSED BEAT, not the batch,
 * and --ttl means one thing: how long a dead worker's rows stay out of the
 * pool.
 *
 * The rule: --ttl >= 2 × --heartbeat, so one delayed beat — the event loop
 * busy, a slow round trip — cannot let a lease lapse. A pair that breaks it is
 * refused before anything is claimed (`leaseRefusal`), as is either flag above
 * what the runtime holds: claim_thoughts and renew_claims take an int, so a
 * lease over 2,147,483,647 s would fail every claim on its signature, and a
 * timer holds a 32-bit millisecond count, so a heartbeat over 2,147,483 s
 * would overflow into a beat every millisecond. When no interval is
 * given it is derived from the lease (`heartbeatFor`): 60 s, or a third of the
 * lease when that is shorter, at least one second, so any lease of two seconds
 * or more has a heartbeat that fits and only a one-second lease is refused.
 *
 * What a beat learns. `renew_claims` returns the ids still held. A row the
 * worker thought it held that is not among them is no longer this worker's:
 * reaped (the beats stopped reaching the database for a whole lease), requeued
 * by 016's edit trigger while it waited its turn, or deleted with its claim
 * row. It goes into `lost`, the loop skips it rather than repeating the
 * provider's work, and asks the row which of the three it was (`lostReason`)
 * before naming and counting it — a deleted row is counted with the deleted,
 * not the lost. Two things keep the verdict itself honest. A row the loop
 * has finished is removed from `held` BEFORE its release is sent, so a beat in
 * flight across a release does not read the release as a loss: a loss is an id
 * that was held when the beat was sent AND is still held when it returns AND
 * was not returned. And a claim made while a beat was in flight voids that
 * beat's verdict: the loop hands every batch to `claimed()`, which bumps a
 * generation the beat compares on return, because an id released and won back
 * inside one round trip would otherwise look lost. `claimed()` also takes the
 * ids out of `lost` — a claim returning an id is proof the lease is this
 * worker's again (016's edit trigger requeues a row mid-extraction, and a
 * near-empty pool hands it straight back), and a row marked lost for ever
 * would be skipped while held, returned by the finally, and reported pending.
 */

import type { SQL } from "bun";
import { cleanForDisplay } from "../server-portable/consolidate.ts";
import type { CallWaits } from "../server-portable/model-call.ts";
import { closeThenExit, openSql } from "./connect.ts";

/** The lease when --ttl is not given: 015's default for claim_thoughts. */
export const DEFAULT_TTL_S = 900;
/** The heartbeat when --heartbeat is not given and the lease is long enough for it. */
export const DEFAULT_HEARTBEAT_S = 60;
/** The largest lease claim_thoughts and renew_claims take: their p_ttl_seconds is an int. */
export const MAX_TTL_S = 2147483647;
/**
 * The most rows one claim takes: claim_thoughts' p_batch is an int, so a
 * larger --batch matched no signature and every claim failed, the workers
 * stopping with the pool untouched — the dry run having accepted it (SMD-2304).
 */
export const MAX_BATCH = 2147483647;
/**
 * The most workers a run takes: a connection each and the heartbeat's spare is
 * the pool's max, which Bun's client takes up to 2^31 — past it the client
 * threw, connect.ts read that as "the database client refused the URL", the
 * CLI ended in a stack trace and run() threw rather than returned 2, the dry
 * run included (review pass 1). Far below it a pool that size stalls on its
 * first query; that is the pool's sizing, not a number refused here.
 */
export const MAX_WORKERS = 2147483647;
/** The longest interval a timer holds: a 32-bit signed millisecond count, whole seconds. */
export const MAX_HEARTBEAT_S = 2147483;

/** The heartbeat a lease implies when none is given: 60 s, or a third of the lease when that is shorter, whole seconds, at least one. */
export function heartbeatFor(ttlS: number): number {
  return Math.max(1, Math.min(DEFAULT_HEARTBEAT_S, Math.floor(ttlS / 3)));
}

/**
 * Why a lease and heartbeat pair is refused, or null: the lease must cover two
 * beats, so one missed beat cannot lapse it. `derived` says the heartbeat was
 * not given but taken from the lease, so the text does not quote a flag the
 * operator never passed.
 */
export function leaseRefusal(ttlS: number, heartbeatS: number, derived = false): string | null {
  if (ttlS > MAX_TTL_S) {
    return `--ttl ${ttlS} s is more than claim_thoughts and renew_claims take (an int, at most ${MAX_TTL_S} s): every claim would fail on its signature. Lower --ttl.`;
  }
  if (heartbeatS > MAX_HEARTBEAT_S) {
    return `--heartbeat ${heartbeatS} s is more than a timer can hold (at most ${MAX_HEARTBEAT_S} s, the 32-bit millisecond ceiling): the runtime would beat every millisecond instead. Lower --heartbeat.`;
  }
  if (ttlS >= 2 * heartbeatS) return null;
  return (
    `--ttl ${ttlS} s cannot cover two ${derived ? `beats of the ${heartbeatS} s heartbeat derived from it` : `heartbeats of --heartbeat ${heartbeatS} s`}: one delayed beat would let the lease expire, and another worker\n` +
    `  would repeat rows this one is still working on. The lease is how long a dead worker's rows stay out of the pool, and nothing else\n` +
    `  since migration 031; it need not cover the batch. ${heartbeatS <= 1 ? "Raise --ttl." : "Raise --ttl or lower --heartbeat."}`
  );
}

/** Who holds leases under a key right now, and until when: one row per worker, for --status. */
export type LeaseHolder = { worker_id: string; rows: number; deadline: string };

export async function leaseHolders(sql: SQL, job: string): Promise<LeaseHolder[]> {
  return (await sql`
    SELECT worker_id, count(*)::int AS rows, min(ttl_expires_at)::text AS deadline
      FROM thought_work_claims WHERE work_type = ${job} AND status = 'claimed'
     GROUP BY worker_id ORDER BY worker_id`) as LeaseHolder[];
}

/**
 * How a dead holder's rows under `job` come back before a claim reaps them (SMD-2656): the release_stale_leases tool
 * in preflight's words (server-portable/preflight/schema/passes.ts's `reclaim`) — work_type alone once the lease has
 * lapsed, include_live with the holder's worker_id before then — and the SQL call for an operator with only a
 * database connection. `worker` is the holder where the line knows it; else the one --status names.
 */
export function leaseRelease(job: string, worker?: string): string {
  const key = cleanForDisplay(job);
  const who = worker === undefined ? "the worker_id --status names" : `the worker_id ${cleanForDisplay(worker)}`;
  return `the release_stale_leases tool (work_type ${key}) returns them now once their lease has lapsed, and (work_type ${key}, include_live with ${who}) before then, which a live holder would read as a lost lease; with only a database connection, SELECT release_claims_for_worker(job, worker_id) returns them at once`;
}

/**
 * The --status line for one holder. The deadline moves on every beat while the
 * holder lives; a dead holder's stands until the reaper. worker_id is text any
 * claimant wrote, so it is cleaned before it reaches a terminal.
 */
export function describeHolder(h: LeaseHolder, job: string): string {
  return `    held by ${cleanForDisplay(h.worker_id)}: ${h.rows} rows, earliest lease deadline ${h.deadline} — moved forward on each heartbeat while the holder lives, so a deadline still ahead means it was alive at its last beat; a dead holder's rows return when it passes — ${leaseRelease(job, h.worker_id)}`;
}

/**
 * What became of a row a beat found no longer this worker's — asked of the
 * row, so the loop names it rightly. `reaped` is the reaper's own verdict: 015
 * marks a row failed at its last allowed expiry WITHOUT changing worker_id, so
 * a failed row still naming this worker was failed by the reaper while this
 * worker held it (the beats stopped reaching the database for a whole lease on
 * its third attempt), not finished by anyone else; --retry-failed returns it.
 */
type LostReason =
  | { kind: "deleted" }
  | { kind: "pending" }
  | { kind: "claimed"; worker: string }
  | { kind: "reaped" }
  | { kind: "finished"; status: string; worker: string };

async function lostReason(sql: SQL, job: string, workerId: string, id: string): Promise<LostReason> {
  const rows = (await sql`SELECT status, worker_id FROM thought_work_claims WHERE thought_id = ${id}::uuid AND work_type = ${job}`) as
    { status: string; worker_id: string | null }[];
  if (rows.length === 0) return { kind: "deleted" };
  const { status, worker_id } = rows[0];
  if (status === "pending") return { kind: "pending" };
  if (status === "claimed") return { kind: "claimed", worker: worker_id ?? "?" };
  if (status === "failed" && worker_id === workerId) return { kind: "reaped" };
  return { kind: "finished", status, worker: worker_id ?? "?" };
}

/**
 * The lost-at-top step the claim loops share (claim-loop.ts's, which all four
 * passes run, and consolidate's own): ask the row, print the line, say
 * which count the row joins — "deleted" for a deleted thought, "lost" for the
 * rest. A read that fails is printed as such, not thrown: the next row's
 * write or the next claim is where a database gone stops the worker. `err`
 * is where the line goes: an engine's Writer (SMD-2304), stderr otherwise.
 */
export async function reportLost(sql: SQL, job: string, workerId: string, id: string, err: (line: string) => void = (l) => console.error(l)): Promise<"deleted" | "lost"> {
  const why = await lostReason(sql, job, workerId, id).catch(() => null);
  err(`  ${id}: ${describeLoss(why)}`);
  return why?.kind === "deleted" ? "deleted" : "lost";
}

/** The line a worker prints for a lost row, from what the row said. Every kind but `deleted` is a row the run did not finish. */
function describeLoss(why: LostReason | null): string {
  if (why === null) return "no longer this worker's, and the row could not be read; skipping";
  switch (why.kind) {
    case "pending": return "back in the pool — reaped after a missed lease, requeued by an edit, or returned by hand with release_claims_for_worker — for a later claim, this run's or the next's; skipping";
    case "claimed": return `another worker (${cleanForDisplay(why.worker)}) holds it now; skipping`;
    case "reaped": return "marked failed by the reaper while this worker held it — its lease had expired for the last allowed time (last_error says so); --retry-failed returns it; skipping";
    case "finished": return `already ${why.status} under ${cleanForDisplay(why.worker)}; skipping`;
    case "deleted": return "deleted while it was leased";
  }
}

export type Heartbeat = {
  /** Ids this worker holds and has not yet released. `claimed()` adds a batch; the loop removes each row before releasing it. */
  held: Set<string>;
  /** A batch the claim returned: into `held`, out of `lost` (the claim is proof the lease is ours again), and any beat in flight is voided. */
  claimed(ids: string[]): void;
  /** Ids a beat found no longer this worker's — reaped, requeued by an edit, or deleted; `lostReason` says which. The loop skips them. */
  lost: Set<string>;
  /** Beats sent, and the current run of consecutive errors (0 after a beat that answered). */
  beats: number;
  consecutiveErrors: number;
  /** Stop the timer, and void any beat still in flight. Idempotent; the worker's finally calls it before returning the leases. */
  stop(): void;
};

/**
 * Start beating for one worker. One `renew_claims` call every `everyS` seconds
 * while `held` is non-empty; nothing is sent while it is empty, so an idle
 * worker between batches costs nothing. Beats never overlap: a tick that finds
 * one in flight is skipped, and the next carries the deadline forward. The
 * timer is unref'd, so it never holds the process open on its own — the worker
 * stops it in its finally, and a process that exits another way leaves the
 * leases to expire as it would have anyway.
 */
export function startHeartbeat(opts: {
  sql: SQL;
  job: string;
  workerId: string;
  ttlS: number;
  everyS: number;
  /** Called with the ids a beat found lost, once per beat that found any. */
  onLost?: (ids: string[]) => void;
  /** Called on each beat that failed, with the length of the current run of failures (1 on the first). */
  onError?: (e: Error, consecutive: number) => void;
}): Heartbeat {
  const held = new Set<string>();
  const lost = new Set<string>();
  let inFlight = false;
  let stopped = false;
  // Bumped by every claim; a beat whose generation moved while it was in
  // flight draws no verdict (see the header).
  let generation = 0;
  const hb: Heartbeat = {
    held,
    lost,
    beats: 0,
    consecutiveErrors: 0,
    claimed(ids) {
      generation++;
      for (const id of ids) {
        lost.delete(id);
        held.add(id);
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
  const beat = async () => {
    if (inFlight || stopped || held.size === 0) return;
    inFlight = true;
    const sent = [...held];
    const sentAt = generation;
    try {
      hb.beats++;
      const rows = (await opts.sql`SELECT thought_id FROM renew_claims(${opts.job}, ${opts.workerId}, ${opts.ttlS})`) as { thought_id: string }[];
      hb.consecutiveErrors = 0;
      // Stopped meanwhile: the finally is returning the leases, and this beat
      // would read every one of them as lost. Claimed meanwhile: an id may
      // have been released and won back inside this round trip.
      if (stopped || sentAt !== generation) return;
      const still = new Set(rows.map((r) => r.thought_id));
      // Lost: held when the beat was sent, still held now, not renewed. A row
      // released meanwhile left `held` before its release went out, so it is
      // not read as lost.
      const gone = sent.filter((id) => held.has(id) && !still.has(id));
      if (gone.length > 0) {
        for (const id of gone) {
          held.delete(id);
          lost.add(id);
        }
        opts.onLost?.(gone);
      }
    } catch (e) {
      hb.consecutiveErrors++;
      // Not after stop(): a beat in flight then answers to a pass that has
      // ended, and an engine's Writer may be its caller's no longer (SMD-2304).
      if (!stopped) opts.onError?.(e as Error, hb.consecutiveErrors);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void beat(), Math.max(1, opts.everyS) * 1000);
  timer.unref?.();
  return hb;
}

/** What an engine's run() says when a caller's signal was aborted before its pass began (SMD-2304). */
export const STOPPED_EARLY = "\n  stopped before the pass began: the caller's signal was aborted; nothing was claimed";

/**
 * Wait `ms`, or less when `wake` aborts first — a stop waking a follower's
 * poll or a pause on a provider error (SMD-2304). Nothing is kept once it
 * returns: the timer is cleared on a wake and the listener removed on the
 * timer, so a follower polling for days holds no more than one (review pass
 * 3: a promise's `.then` per sleep kept ~430 bytes each until a stop). A
 * wait past what a timer holds (MAX_TIMER_MS) is re-armed in steps, where a
 * single timer would fire after 1 ms: a --follow of 25 days or more polled
 * in a hot loop (review pass 4); main's Bun.sleep held it.
 */
export function sleepUnless(ms: number, wake: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (wake.aborted) return resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      wake.removeEventListener("abort", done);
      resolve();
    };
    const arm = (left: number) => {
      timer = left > MAX_TIMER_MS ? setTimeout(() => arm(left - MAX_TIMER_MS), MAX_TIMER_MS) : setTimeout(done, Math.max(0, left));
    };
    arm(ms);
    wake.addEventListener("abort", done, { once: true });
  });
}

/** The longest delay a timer holds: a 32-bit signed millisecond count; past it, the runtime fires after 1 ms. */
export const MAX_TIMER_MS = 2147483647;

/**
 * A claim worker's admit gate (SMD-3379 PR 1b), an engine option: awaited,
 * with the pass's stop signal, wherever the pass would start new work —
 * before each claim, at the start of each pass (its pool and counts;
 * re-embed's start before its drain), before each window of a long thought
 * and before each pair of a thought's consolidation. Resolved, the work goes
 * on; pending, the worker waits, its claim and lease kept mid-thought and none
 * held between thoughts; rejected once the signal has aborted, the worker
 * stops as a stop finds it there. An open gate resolves whatever its signal
 * says, and should answer with a promise already settled (a plain `async`
 * function with no await does), since one that is not reads as a wait and
 * costs the claim's read again (`admitted`'s "waited") at every window and
 * pair; so a gate that never closes runs as none. One a worker waits at must
 * reject, never resolve, once its signal aborts, and must take its listener
 * off the signal when it resolves — the engine's signal lives the whole pass.
 * The engine's signal also aborts when the pass ends for a reason of its own —
 * another worker's outage, the provider's refusal, a worker's throw — and a
 * rejection before it aborts ends the pass with the caller's error. The sleep
 * scheduler is to close it while its brain is live (SMD-3379 PR 1c). An engine
 * given none runs as before. `closedSince(t)`, where a gate keeps it: whether
 * it has been closed at any time from `t` on (performance.now()) — a
 * closure that opened again before the next ask is one too (`admitted`'s
 * `lastAsk`, SMD-3379 PR 1c-3a).
 */
export type Admit = ((signal: AbortSignal) => Promise<void>) & { closedSince?: (t: number) => boolean };

/** A gate its caller closes and opens (liveGate). */
export type LiveGate = { readonly admit: Admit; readonly closed: boolean; readonly waiting: number; close(): void; open(): void };

/**
 * An admit gate the caller closes and opens (SMD-3379 PR 1c-3a): the sleep
 * scheduler's, closed while its brain is live. It begins open. Open, an ask is
 * let through at once, a promise already settled; closed, it waits until
 * open() — or its signal aborts, rejected then — its listener taken off the
 * signal either way, as Admit's contract asks. `closedSince` is kept: closed
 * now, or opened again at or after `t`, on `now` — performance.now(), a clock
 * that never steps back, and the engines' `lastAsk` (review pass 1: a wall
 * clock stepped back hid a closure); another `now` is a test's alone.
 * `waiting`: the asks it holds now.
 */
export function liveGate(now: () => number = () => performance.now()): LiveGate {
  let closed = false;
  let openedAt = -Infinity;
  const waiting = new Set<() => void>();
  const admit: Admit = Object.assign((signal: AbortSignal): Promise<void> => {
    if (!closed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const stop = () => { waiting.delete(go); reject(new Error("stopped at the admit gate")); };
      const go = () => { signal.removeEventListener("abort", stop); waiting.delete(go); resolve(); };
      if (signal.aborted) return stop();
      waiting.add(go);
      signal.addEventListener("abort", stop, { once: true });
    });
  }, { closedSince: (t: number) => closed || openedAt >= t });
  return {
    admit,
    get closed() { return closed; },
    get waiting() { return waiting.size; },
    close() { closed = true; },
    open() {
      if (!closed) return;
      closed = false;
      openedAt = now();
      for (const go of [...waiting]) go();
    },
  };
}

/**
 * A rejection of the admit gate that was no stop, carried out of a thought in
 * hand so the worker ends the pass with the caller's error, not record the
 * thought failed with it (SMD-3379 PR 1b-1, review pass 1).
 */
export class AdmitThrow extends Error {
  constructor(readonly error: unknown) {
    super(`the admit gate rejected: ${error instanceof Error ? error.message : String(error)}`);
    this.name = "AdmitThrow";
  }
}

/**
 * Whether the claim on the thought in hand is still this worker's, read after
 * the admit gate held its worker mid-thought (SMD-3379 PR 1b-1, review passes
 * 3 and 4): a live write is what closes the gate, so a delete or an edit of
 * that thought lands while its worker waits, and its text must not go to the
 * provider after. "ours"; "deleted", the thought gone; "requeued", the claim
 * the pool's again (an edit's requeue under the key 016 follows); "lost",
 * another's or settled (a reap); "moved", still this worker's but its text
 * changed (an edit under a key nothing requeues) or its metadata, which the
 * egress gate reads (review pass 6). `fingerprint` and `metadataHash` are the
 * claim's as the worker read them: the fingerprint by the engine's own rule —
 * `coalesced` reads the stored key first, as extraction does, else the text's
 * — and the metadata as `md5(metadata::text)`, compared in SQL, since a value
 * decoded to JavaScript and bound back can differ from the stored one (an
 * integer past 2^53, a jsonb null; review pass 7).
 */
export async function claimAfterWait(sql: SQL, job: string, workerId: string, id: string, fingerprint: string | null, coalesced: boolean, metadataHash: string | null): Promise<"ours" | "deleted" | "requeued" | "lost" | "moved"> {
  const [r] = (await sql`
    SELECT t.fingerprint, t.retagged, c.status, c.worker_id
      FROM (SELECT 1) one
      LEFT JOIN (SELECT CASE WHEN ${coalesced} THEN COALESCE(content_fingerprint, content_fingerprint_of(content)) ELSE content_fingerprint_of(content) END AS fingerprint,
                        md5(metadata::text) IS DISTINCT FROM ${metadataHash}::text AS retagged
                   FROM thoughts WHERE id = ${id}::uuid) t ON true
      LEFT JOIN thought_work_claims c ON c.thought_id = ${id}::uuid AND c.work_type = ${job}`) as { fingerprint: string | null; retagged: boolean | null; status: string | null; worker_id: string | null }[];
  if (r.fingerprint === null) return "deleted";
  if (r.status === "pending") return "requeued";
  if (r.status !== "claimed" || r.worker_id !== workerId) return "lost";
  return (fingerprint === null || r.fingerprint === fingerprint) && !r.retagged ? "ours" : "moved";
}

/** The claim on the thought in hand found not this worker's to go on with after the admit gate held it (claimAfterWait): nothing more of it is sent. */
export class ClaimGoneAtGate extends Error {
  constructor(readonly claim: "deleted" | "requeued" | "lost" | "moved") {
    super(`the thought was ${claim === "deleted" ? "deleted" : claim === "lost" ? "reaped" : claim === "requeued" ? "requeued (an edit, or its lease returned by hand)" : "edited"} while its worker waited at the admit gate`);
    this.name = "ClaimGoneAtGate";
  }
}

/** Raced against the gate's answer: an answer already given beats it, one still to come does not (admitted). */
const PENDING = Symbol("pending");

/**
 * Wait at the admit gate: "open" when it let the work through at once,
 * "waited" when it held the worker first — its promise still pending when
 * asked, which a worker mid-thought reads its claim again after
 * (claimAfterWait) — and false when it rejected after `signal` aborted: a stop
 * reaching a waiting worker, or the pass ending for a reason of its own. Any
 * other rejection is the caller's, and is thrown. `lastAsk`, the worker's last
 * pass of the gate (performance.now()): an open answer from a gate that
 * closed since — a closure that began and ended during the worker's call —
 * is "waited" too, so the claim is read again (SMD-3379 PR 1c-3a; 1b-1's
 * follow-up: "waited" saw only a closure still in force).
 */
export async function admitted(admit: Admit, signal: AbortSignal, lastAsk?: number): Promise<false | "open" | "waited"> {
  try {
    const answer = admit(signal);
    if ((await Promise.race([answer, Promise.resolve(PENDING)])) !== PENDING) return lastAsk !== undefined && admit.closedSince?.(lastAsk) ? "waited" : "open";
    await answer;
    return "waited";
  } catch (e) {
    if (signal.aborted) return false;
    throw e;
  }
}

/**
 * A pass's stop, as a claim worker's engine hands it to its caller when the
 * pass begins (SMD-2304). The first call asks every worker to stop after the
 * thought in hand, their unfinished claims going back to the pool, and returns
 * null. A call made while the pass is already stopping — a second call, or
 * (extract's and consolidate's) the first after the provider's refusal
 * stopped the workers itself; reembed's halt on the provider's first answer
 * is not a stop, and a call after it is a first — is the hard stop: it
 * returns the release of every worker's leases, after which a worker writes
 * nothing more nor releases the thought in hand (each still returns
 * its own leases as it ends), and the CLI ends the process when it settles
 * (stopOnSignals). A call after the run has returned does nothing.
 * `cut` marks a hard stop as the caller's own — the sleep scheduler's, setting
 * extraction aside or ending its passes for a reason of its own — not a
 * wake's nor the operator's: extraction counts it
 * on the thought in hand apart from its stops (migration 101, SMD-3060); the
 * other engines count no stop and read it not.
 */
export type PassStop = (opts?: { cut?: boolean }) => Promise<unknown> | null;

/**
 * The calls a pass has in hand (SMD-3379 PR 1b-2), handed to the caller
 * beside the pass's stop: abort(olderThanMs) aborts each worker's model call
 * that has run at least that long — since the worker took up its thought,
 * last passed the admit gate or ended a provider pause, a worker with no call
 * to abort (at the gate, in a provider pause, in the decider's call) passed
 * over — and every one with no argument. The thought goes behind every
 * thought queued before it (setBack) — the sleep scheduler is to order its
 * own stopped thoughts after (PR 1c) — or, deleted or no longer this worker's
 * meanwhile, is counted so; extraction keeps the windows it has answered and
 * counts the stop on it, as a wake's (093); and the worker carries on with
 * its next claim — no restart, no start probe, no pool. An abort that comes
 * between a thought's calls sets it back at its next call — before the admit
 * gate, at a window or pair, when one is given. Returns how many it aborted.
 * Inert once the pass is stopping or the run has returned. The sleep
 * scheduler is to call it while its gate is closed (SMD-3379 PR 1c, N12).
 */
export type InHandAbort = (olderThanMs?: number) => number;

/**
 * One worker's model call for the thought it holds (inHandCalls): its abort,
 * which the engine joins with the hard stop's for the calls; when it began —
 * the thought taken up, the admit gate last passed or a provider pause ended;
 * whether it has no call to abort now (at the gate, in a pause, in the
 * decider's call); whether it was aborted; whether a wait for a slot aborts
 * it (`abortWaiting`: the pass stopping); whether its call waits for a
 * slot now — on the hook alone, where `waiting` covers the gate, a pause and
 * the decider's whole call too (review pass 6); and whether it is inside
 * idleWhile, which a slot wait's end leaves idle (review pass 7).
 */
export type InHandCall = { abort: AbortController; since: number; waiting: boolean; aborted: boolean; noWait?: boolean; slotWait?: boolean; idle?: boolean };

/**
 * The calls a pass's workers hold, behind its InHandAbort (SMD-3379 PR 1b-2):
 * an entry a worker, begun as it takes up a thought and ended when it is done
 * with it; abortInHand aborts each entry at least `olderThanMs` old that is
 * not waiting, and does nothing while `inert()` — the pass stopping, the run
 * returned. One place for the four claim passes, so the rule cannot drift
 * between them (review pass 3). `abortWaiting`, at the pass's first stop,
 * aborts each call waiting for a slot on the model-call seam's hook, and each
 * that starts waiting after it, so the thought goes back to the pool rather
 * than the stop waiting out other processes' calls (SMD-3379 PR 2b-1, review
 * pass 5: a SIGTERM waited 36 s on a slot, past which the coordinator's grace
 * kills).
 */
export function inHandCalls(inert: () => boolean): { begin(workerId: string): InHandCall; get(workerId: string): InHandCall | undefined; end(workerId: string): void; abortInHand: InHandAbort; abortWaiting(): number } {
  const calls = new Map<string, InHandCall>();
  let noWait = false;
  return {
    begin(workerId) {
      const call = { abort: new AbortController(), since: Date.now(), waiting: false, aborted: false, noWait };
      calls.set(workerId, call);
      return call;
    },
    get: (workerId) => calls.get(workerId),
    end(workerId) {
      calls.delete(workerId);
    },
    abortInHand(olderThanMs = 0) {
      if (inert()) return 0;
      const now = Date.now();
      let n = 0;
      for (const c of calls.values()) {
        if (c.aborted || c.waiting || now - c.since < olderThanMs) continue;
        c.aborted = true;
        c.abort.abort(new AbortedInHand());
        n++;
      }
      return n;
    },
    abortWaiting() {
      noWait = true;
      let n = 0;
      for (const c of calls.values()) {
        c.noWait = true;
        // On the hook only: a call running — the decider's, inside idleWhile's `waiting` — finishes (review pass 6).
        if (c.slotWait && waitAborted(c)) n++;
      }
      return n;
    },
  };
}

/** Aborts a call in hand that waits for a slot once its pass is stopping (`abortWaiting`); whether it did. */
function waitAborted(c: InHandCall): boolean {
  if (!c.noWait || c.aborted) return false;
  c.aborted = true;
  c.abort.abort(new StoppedWaiting());
  return true;
}

/**
 * Await `pending` with the worker's call entry marked as holding no call to
 * abort — a wait at the admit gate, a provider pause, the decider's call —
 * and its call's time starting again after (InHandCall).
 */
export async function idleWhile<T>(call: InHandCall | undefined, pending: Promise<T>): Promise<T> {
  if (!call) return pending;
  // Marked, so a wait on the seam's hook that began as `pending` was made — before this line, its argument evaluated
  // first — does not end the idle when it ends (review pass 7: N12 could abort the decider's running call). A worker
  // holds one idleWhile at a time: none nests.
  call.idle = true;
  call.waiting = true;
  try {
    return await pending;
  } finally {
    call.idle = false;
    call.waiting = false;
    call.since = Date.now();
  }
}

/**
 * A worker's call entry told of its model calls' waits on the model-call
 * seam's hook (SMD-3379 PR 2a, review pass 3): while any of the thought's
 * calls waits for a slot — a fan-out's several at once — it holds no call to
 * abort, as at the admit gate (idleWhile); once the last runs, its call's time
 * starts again. A wait inside one idleWhile already holds — the decider's call
 * — leaves it as idleWhile set it. `also`, a pass's own clock beside it
 * (extraction's stall), told at the same two edges.
 */
export function callWaitsFor(get: () => InHandCall | undefined, also?: CallWaits): CallWaits {
  let waiting = 0;
  let before: boolean | undefined;
  return {
    waiting() {
      if (waiting++ > 0) return;
      const c = get();
      before = c?.waiting;
      if (c) {
        c.waiting = true;
        c.slotWait = true;
      }
      also?.waiting();
      if (c) waitAborted(c);
    },
    running() {
      if (waiting === 0 || --waiting > 0) return;
      const c = get();
      if (c) c.slotWait = false;
      // Inside an idleWhile the entry stays idle, whichever began first.
      if (c && before === false && !c.idle) {
        c.waiting = false;
        c.since = Date.now();
      }
      before = undefined;
      also?.running();
    },
  };
}

/**
 * A deadline that stops counting while its calls wait for a slot on the
 * model-call seam's hook (SMD-3379 PR 2b-1): `signal` aborts with a
 * TimeoutError once `ms` of the calls' own time has passed, `waits` pauses and
 * resumes it — callWaitsFor's `also`, told at its first wait and its last
 * run — and `dispose` clears its timer. Consolidation's per-pair bound, one
 * for a pair's calls (the judge's, or decide mode's three), which a wait for a
 * slot would otherwise eat into.
 */
export function pausableTimeout(ms: number): { signal: AbortSignal; waits: CallWaits; dispose(): void } {
  const ac = new AbortController();
  let left = ms;
  let since = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => ac.abort(new DOMException("The operation timed out.", "TimeoutError"));
  const arm = () => {
    since = Date.now();
    timer = setTimeout(fire, Math.max(0, left));
  };
  arm();
  return {
    signal: ac.signal,
    waits: {
      waiting() {
        if (timer === null || ac.signal.aborted) return;
        clearTimeout(timer);
        timer = null;
        left -= Date.now() - since;
      },
      running() {
        if (timer !== null || ac.signal.aborted) return;
        arm();
      },
    },
    dispose() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

/** The reason an InHandAbort aborts a worker's call with: the worker reads it, apart from a hard stop's or a timeout's. */
export class AbortedInHand extends Error {
  constructor() {
    super("the call in hand was aborted by the pass's caller; the thought goes to the back of the queue");
    this.name = "AbortedInHand";
  }
}

/**
 * A call in hand aborted as it waited for a slot at the pass's first stop
 * (`abortWaiting`, SMD-3379 PR 2b-1): an engine that tells it apart treats
 * it as that stop — extraction counts no stop for it (review pass 6: counted
 * as an N12 abort, a deploy's restart reset the thought's gained windows).
 */
export class StoppedWaiting extends AbortedInHand {
  constructor() {
    super();
    this.name = "StoppedWaiting";
    this.message = "the pass stopped while the call in hand waited for a slot; the thought goes back to the pool";
  }
}

/**
 * Put a thought this worker holds at the back of the queue (InHandAbort): its
 * claim back to pending, its attempt not counted — release_claims_for_worker's
 * rule for a thought a worker did not finish — and its enqueued_at now, which
 * claim_thoughts orders by, or `aheadMs` past now, behind what is queued until
 * then too: an order, not a delay, since claim_thoughts reads no clock (the
 * subject sweep's thought set back after an outage, SMD-3306 PR 6b-1); with
 * `keepLater`, a date already past that is kept (the sweep's thought aborted in
 * hand, which a set-back after an outage may have dated ahead: SMD-3306
 * PR 6b-1's review pass 7, cold read); with `mark`, its last_error that, which
 * claim_thoughts and a hand-back keep (the sweep's hung thought: review pass 7,
 * the maintainer's choice). True when it was this worker's to put back; a
 * database error is thrown.
 */
export async function setBack(sql: SQL, job: string, workerId: string, id: string, aheadMs = 0, keepLater = false, mark: string | null = null): Promise<boolean> {
  const rows = (await sql`
    UPDATE thought_work_claims c
       SET status = 'pending', ttl_expires_at = NULL, attempt_count = GREATEST(c.attempt_count - 1, 0),
           enqueued_at = CASE WHEN ${keepLater}::boolean THEN GREATEST(c.enqueued_at, now() + make_interval(secs => ${aheadMs / 1000})) ELSE now() + make_interval(secs => ${aheadMs / 1000}) END,
           last_error = COALESCE(${mark}::text, c.last_error)
     WHERE c.thought_id = ${id}::uuid AND c.work_type = ${job} AND c.worker_id = ${workerId} AND c.status = 'claimed'
    RETURNING 1 AS ok`) as { ok: number }[];
  return rows.length > 0;
}

/**
 * Hand this worker's claim on `id` back to the pool at its front (SMD-2641): pending, its attempt refunded, dated just
 * before the oldest row pending or claimed under `job` — a suspect of a follower's provider outage, which the isolated
 * pass after it claims before anything else, however the pool's dates tie (a backlog pooled in one statement) — and
 * never past now(), as the subject sweep's front never is: a pool the sleep scheduler dated ahead (stoppedLast) would
 * otherwise put it behind a capture made meanwhile (review pass 2). False when the claim is no longer this worker's.
 */
export async function setFront(sql: SQL, job: string, workerId: string, id: string): Promise<boolean> {
  const rows = (await sql`
    UPDATE thought_work_claims c
       SET status = 'pending', ttl_expires_at = NULL, attempt_count = GREATEST(c.attempt_count - 1, 0),
           -- The oldest pending row by the claim's own index, and the oldest claimed by the workers' index: one min over
           -- both statuses reads every pending row, ~200 ms at 1.5M pending (review pass 2, run-it).
           enqueued_at = LEAST(c.enqueued_at, now(), LEAST(
             (SELECT o.enqueued_at FROM thought_work_claims o WHERE o.work_type = ${job} AND o.status = 'pending' ORDER BY o.enqueued_at LIMIT 1),
             (SELECT min(o.enqueued_at) FROM thought_work_claims o WHERE o.work_type = ${job} AND o.status = 'claimed')) - interval '1 millisecond')
     WHERE c.thought_id = ${id}::uuid AND c.work_type = ${job} AND c.worker_id = ${workerId} AND c.status = 'claimed'
    RETURNING 1 AS ok`) as { ok: number }[];
  return rows.length > 0;
}

/**
 * The CLI's signals for a claim worker's pass: SIGINT and SIGTERM call the
 * pass's stop, and a stop that returns a release ends the process with 130
 * once the leases are returned, or after `graceMs` if they are not — leases
 * not returned expire as a dead worker's do. The CLI installs it from the
 * engine's onPass hook, which the engine calls where the script installed its
 * handlers before, so a signal before the pass still ends the process at once.
 * Returns the uninstall; `exit` is for the suite.
 */
export function stopOnSignals(stop: PassStop, exit: (code: number) => void = (code) => process.exit(code), graceMs = 3000): () => void {
  const handler = () => {
    const release = stop();
    if (release === null) return;
    const hardStop = setTimeout(() => exit(130), graceMs);
    void release.catch(() => null).finally(() => { clearTimeout(hardStop); exit(130); });
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

/**
 * A claim pass's CLI door (SMD-5387), once a copy in each of consolidate.ts's,
 * extract-entities.ts's and retag.ts's CLI blocks. The pool is one connection
 * per worker and a spare (run()'s rule), opened lazily: a refusal before the
 * first query opens none, and the first opens them all, Bun's pool connecting
 * every one it may hold. `run` is handed the client and the onPass hook that
 * installs stopOnSignals, inside connect.ts's closeThenExit. The signal
 * handlers go when run() settles: a signal while the door closes the pool and
 * flushes ends the process, as one before the pass does, rather than reaching
 * a stop with no pass left.
 */
export function passDoor(url: string, workers: number, run: (sql: SQL, onPass: (stop: PassStop) => void) => Promise<number>): Promise<never> {
  const sql = openSql(url, { max: workers + 1 });
  let uninstall = () => {};
  return closeThenExit(sql, async () => {
    return run(sql, (stop) => { uninstall = stopOnSignals(stop); }).finally(() => uninstall());
  });
}
