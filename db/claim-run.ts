/**
 * claim-run.ts — the claim engines' run scaffolding (SMD-5387): what
 * consolidate.ts, extract-entities.ts and retag.ts each held a copy of around
 * their own work, once. Earlier tickets moved the worker loop and the run()
 * preamble (db/claim-loop.ts, SMD-4308 and SMD-4727) and the follower's outage
 * code (db/worker-bootstrap.ts, SMD-2636). What was left moves out a piece at
 * a time, by SMD-5387's pull requests: the first moved the numbers here, and
 * the CLI's door to db/lease.ts's passDoor, beside the signal handlers it
 * installs; the second, the run's start (below the numbers); the third, the
 * run's stop (below the start); the fourth, the passes (below the stop): the
 * follower's row, the passes it stamps and polls, the workers and their banner
 * line, the progress line and the summary's closing lines.
 *
 * The numbers every claim pass reads: --workers, --batch, --ttl, --heartbeat
 * and --timeout, then the lease pair, --limit and --follow. run() reads them
 * from its options (claimSizes, then claimEnds) and the CLI from argv
 * (cliSizes, then cliEnds), in the same order, so the two refuse the same
 * input first. Each half is a call of its own because an engine reads numbers
 * of its own between them, where it always read them: consolidate.ts's --k,
 * --min-sim and --min-confidence come before the lease pair, and its --stale
 * after --follow. extract-entities.ts and retag.ts read none, and call
 * claimNumbers and cliNumbers, the two halves together.
 *
 * Where the engines differ, they pass the difference: the workers a run starts
 * when --workers is not given (two for extraction and consolidation, one for
 * re-tag), and the model call's timeout when --timeout is not given (each
 * engine's own; re-tag gives none, its calls keep the configured timeout).
 *
 * Like claim-loop.ts, this module is engine code: no exit, no console call, no
 * argv read and no process listener, which test-engines' census holds over the
 * whole file. A refusal of the numbers is returned in words for the caller to
 * say: run() returns it, and the CLI prints it and exits 2. On the command
 * line, only the lease pair is returned so: a value that is malformed or
 * breaks its flag's rule (`--workers 0`, `--limit 0`, past a bound) is refused
 * by the scanner the CLI hands in (cli.ts's commandLine), which exits itself,
 * as it always has. The start's refusals are said through the run's writer.
 */

import type { SQL } from "bun";
import { admitted, leaseRefusal, leaseRelease, DEFAULT_HEARTBEAT_S, DEFAULT_TTL_S, heartbeatFor, MAX_BATCH, MAX_WORKERS, sleepUnless, type Admit, type PassStop } from "./lease.ts";
import { databaseUnavailable, followedPass, lookupOutage, MAX_CALL_TIMEOUT_S, probeAtStart, regateMessage, throughOutage, waitAtStart, workerIdentity, type FollowerRefusal, type Probe, type StartRefusal, type StartResult } from "./worker-bootstrap.ts";
import { printFailures } from "./claim-loop.ts";
import { passStamper, stampKey, type MalformedBlock, type PassStamper, type StampingWorker } from "./pass-stamp.ts";
import type { CommandLine, optionReader, Writer } from "./cli.ts";

// ── The numbers, from run()'s options ───────────────────────────────────────

/** An engine's reader of its numeric options: optionReader's, over its own flags. */
type Read = ReturnType<typeof optionReader>;

/** What each engine sets when its flag is absent: the workers a run starts, and the model call's timeout (null: none). */
export type Absent<T extends number | null> = { workers: number; timeout: T };

/** The sizes of a run: its workers, the rows a claim takes, the lease and its heartbeat, and the model call's timeout. */
export type ClaimSizes<T extends number | null> = { workers: number; batch: number; ttl: number; heartbeat: number; timeout: number | T };

/** How a run ends: after --limit thoughts (0, none), and whether it then polls every --follow seconds (0, it does not). */
export type ClaimEnds = { limit: number; follow: number };

/** The options the claim numbers are read from: each engine's run() options hold them. */
type SizeOptions = { workers?: number | null; batch?: number | null; ttl?: number | null; heartbeat?: number | null; timeout?: number | null };
type EndOptions = { heartbeat?: number | null; limit?: number | null; follow?: number | null };

/** The sizes from run()'s options, or the refusal of the first that breaks its flag's rule, in the CLI's order. */
export function claimSizes<T extends number | null>(read: Read, opts: SizeOptions, absent: Absent<T>): ClaimSizes<T> | string {
  const workers = read("--workers", opts.workers, absent.workers, { min: 1, max: MAX_WORKERS });
  if (typeof workers === "string") return workers;
  // One thought per claim. A claim costs half a millisecond against an
  // engine's model calls for a thought — extraction's one of ten seconds or
  // more, consolidation's up to --k, re-tag's one — so a bigger batch buys
  // nothing, and a worker that dies holds fewer rows. (Until migration 031
  // there was a second reason: the lease was stamped per claim and could not
  // be moved, so a batch of four at a 300 s timeout could outlive a 900 s
  // lease and be worked twice. The heartbeat retires it.)
  const batch = read("--batch", opts.batch, 1, { min: 1, max: MAX_BATCH });
  if (typeof batch === "string") return batch;
  // The lease is renewed on a heartbeat while the worker holds rows, so it has
  // to outlast a missed beat, not the batch — db/lease.ts holds the rule the
  // four claim passes share, and claimEnds' refusal is its.
  const ttl = read("--ttl", opts.ttl, DEFAULT_TTL_S);
  if (typeof ttl === "string") return ttl;
  const heartbeat = read("--heartbeat", opts.heartbeat, heartbeatFor(ttl));
  if (typeof heartbeat === "string") return heartbeat;
  // Absent, the engine's own timeout, or none.
  const timeout = opts.timeout == null ? absent.timeout : read("--timeout", opts.timeout, 0, { min: 1, max: MAX_CALL_TIMEOUT_S });
  if (typeof timeout === "string") return timeout;
  return { workers, batch, ttl, heartbeat, timeout };
}

/** The lease pair's refusal, then --limit and --follow from run()'s options, or the refusal of the first that breaks its rule. */
export function claimEnds(read: Read, opts: EndOptions, sizes: { ttl: number; heartbeat: number }): ClaimEnds | string {
  const lease = leaseRefusal(sizes.ttl, sizes.heartbeat, opts.heartbeat == null);
  if (lease) return lease;
  const limit = read("--limit", opts.limit, 0);
  if (typeof limit === "string") return limit;
  const follow = read("--follow", opts.follow, 0);
  if (typeof follow === "string") return follow;
  return { limit, follow };
}

/** claimSizes, then claimEnds: the numbers of an engine that reads none of its own. */
export function claimNumbers<T extends number | null>(read: Read, opts: SizeOptions & EndOptions, absent: Absent<T>): (ClaimSizes<T> & ClaimEnds) | string {
  const sizes = claimSizes(read, opts, absent);
  if (typeof sizes === "string") return sizes;
  const ends = claimEnds(read, opts, sizes);
  return typeof ends === "string" ? ends : { ...sizes, ...ends };
}

// ── The numbers, from argv ───────────────────────────────────────────────────

/**
 * The CLI's sizes, by the scanner's rules, in run()'s order (the scanner
 * refuses a bad value itself, with exit 2). A heartbeat not given is
 * undefined, for run() to derive from the lease as claimSizes does; a timeout
 * not given is the engine's own, or undefined for none.
 */
export function cliSizes<T extends number | undefined>(cli: CommandLine<"workers" | "batch" | "ttl" | "heartbeat" | "timeout">, absent: { workers: number; timeout: T }): { workers: number; batch: number; ttl: number; heartbeat: number | undefined; timeout: number | T } {
  const workers = cli.int("workers", { absent: absent.workers, min: 1, max: MAX_WORKERS });
  const batch = cli.int("batch", { absent: 1, min: 1, max: MAX_BATCH });
  const ttl = cli.int("ttl", { absent: DEFAULT_TTL_S, min: 1 });
  const heartbeat = cli.has("heartbeat") ? cli.int("heartbeat", { absent: DEFAULT_HEARTBEAT_S, min: 1 }) : undefined;
  const timeout = cli.has("timeout") ? cli.int("timeout", { absent: 0, min: 1, max: MAX_CALL_TIMEOUT_S }) : absent.timeout;
  return { workers, batch, ttl, heartbeat, timeout };
}

/** The lease pair's refusal, for the CLI to print before it exits 2; else --limit and --follow, each undefined when not given. */
export function cliEnds(cli: CommandLine<"limit" | "follow">, sizes: { ttl: number; heartbeat: number | undefined }): { limit: number | undefined; follow: number | undefined } | string {
  const lease = leaseRefusal(sizes.ttl, sizes.heartbeat ?? heartbeatFor(sizes.ttl), sizes.heartbeat === undefined);
  if (lease) return lease;
  const limit = cli.has("limit") ? cli.int("limit", { absent: 0, min: 1 }) : undefined;
  const follow = cli.has("follow") ? cli.int("follow", { absent: 0, bare: 15, min: 1 }) : undefined;
  return { limit, follow };
}

/** cliSizes, then cliEnds: the CLI's numbers of an engine that reads none of its own, or the lease pair's refusal. */
export function cliNumbers<T extends number | undefined>(cli: CommandLine<"workers" | "batch" | "ttl" | "heartbeat" | "timeout" | "limit" | "follow">, absent: { workers: number; timeout: T }): (ReturnType<typeof cliSizes<T>> & { limit: number | undefined; follow: number | undefined }) | string {
  const sizes = cliSizes(cli, absent);
  const ends = cliEnds(cli, sizes);
  return typeof ends === "string" ? ends : { ...sizes, ...ends };
}

// ── The start ────────────────────────────────────────────────────────────────

/** A caller's stamper (the sleep scheduler's), through which the start's wait says itself. */
type StartStamper = { startWait?: (on: boolean, answered?: boolean) => Promise<void> | void; startAnswered?: () => Promise<void> | void } | null;

/** What a claim pass's start reads of its run() options. */
type StartOptions = { url?: string; signal?: AbortSignal; check?: boolean; banner?: boolean; summary?: boolean; admit?: Admit; onStart?: (r: StartResult) => void; stamper?: StartStamper };

/** The start's helpers, which each engine's run builds once (passStart) and calls through its start and its run. */
export type PassStart = {
  /**
   * A caller's signal aborted before the pass began: said (the engine's line) and true, so the run stops before
   * its next write, returning 130, as a signal before the CLI's handlers ends the process where it stands.
   */
  stoppedEarly: () => boolean;
  /**
   * A statement of the start, before the first claim. A follower's outlasts the database going away
   * (worker-bootstrap.ts's throughOutage), since the sleep scheduler starts a pass at every sleep and meets a
   * restarting database there, where a follower meets it once (SMD-2752). Null when the caller's signal ends the
   * wait: the CLI has no handlers yet, so a signal ends the process outside a container, and inside one bun as
   * PID 1 ignores it until compose's grace runs out (SMD-2666). A run that waits out no outage (`waits` false: no
   * --follow, a read beside it, or re-tag's) runs the statement once and rejects on its error.
   */
  atStart: <T>(run: () => Promise<T>) => Promise<T | null>;
  /** An atStart wait the caller's signal ended (its null): a stop before the pass began, said, 130. */
  stoppedWaiting: () => number;
  /** The start alone, for the sleep scheduler's check (SMD-2752). */
  check: boolean;
  /** The start's banner, which a pass the scheduler drives leaves to its check (SMD-2752). */
  say: Writer["out"];
  /** The run's writer. */
  writer: Writer;
  /** The caller's signal, which ends the start's waits. */
  signal: AbortSignal | undefined;
  /** The database URL the worker key's lookup reads ("" without one: the lookup reads it only with a key). */
  url: string;
  /** Whether the start says its banner (the no-key warning is the banner's). */
  banner: boolean;
  /** The caller's stamper, for the start's wait. */
  stamper: StartStamper | undefined;
  /**
   * Whether the start's probe was made and answered with nothing refused, at once or after its wait (SMD-5704):
   * set by startProbe and startWait, read where a follower makes a row of its own (followerStamper), which marks
   * its provider answered. False where no probe is made: a one-shot run, a read beside one.
   */
  providerAnswered: boolean;
  /** The end-of-run summary's queries, which a pass the scheduler drives leaves out (SMD-2752). */
  summary: boolean;
  /** The scheduler's admit gate before each pass's writes (SMD-3379 PR 1b), when it drives the pass. */
  admit: Admit | undefined;
  /** A start refusal: said, reported to `onStart` by its kind (SMD-2752), 2. */
  refused: (kind: StartRefusal, line: string) => number;
};

/**
 * The start's helpers from run()'s options and writer. `stopped` is the engine's line for a stop before the pass
 * (STOPPED_EARLY, or consolidate.ts's for a decision); `waits`, whether its start waits out a database outage
 * (atStart): a follower's run, not a read beside it.
 */
export function passStart(opts: StartOptions, writer: Writer, o: { stopped: string; waits: boolean }): PassStart {
  const { out, err } = writer;
  const stoppedEarly = (): boolean => {
    if (opts.signal?.aborted !== true) return false;
    err(o.stopped);
    return true;
  };
  const said = { down: false };
  return {
    stoppedEarly,
    atStart: <T>(run: () => Promise<T>): Promise<T | null> =>
      o.waits ? throughOutage(run, { wake: opts.signal ?? new AbortController().signal, said, out, err }) : run(),
    stoppedWaiting: (): number => {
      stoppedEarly();
      return 130;
    },
    check: opts.check === true,
    say: opts.banner === false ? () => {} : out,
    writer,
    signal: opts.signal,
    url: opts.url ?? "",
    banner: opts.banner !== false,
    stamper: opts.stamper,
    providerAnswered: false,
    summary: opts.summary !== false,
    admit: opts.admit,
    refused: (kind, line) => {
      err(line);
      opts.onStart?.({ ok: false, refused: kind });
      return 2;
    },
  };
}

/**
 * The start's refusal of a chat probe that answered with the model unserved, or the endpoint refusing a one-token
 * call; null otherwise (the followers' words, SMD-2599). `missing.model` names the model as the line says it, and
 * `missing.knob` the knob that picks it.
 */
export function chatStartRefusal(p: Probe, base: string, missing: { model: string; knob: string }): string | null {
  if (p.state === "missing") {
    return `\n  ${base} does not serve ${missing.model} at start (${p.why.slice(0, 300)}).\n` +
      `  A --follow worker refuses this before it claims anything (SMD-2599): pull the model, or set ${missing.knob} to one the provider serves. Once running, a model that goes missing is waited for.`;
  }
  if (p.state === "refused") {
    return `\n  ${base} refuses a one-token call at start (${p.why.slice(0, 300)}).\n` +
      "  A --follow worker refuses this before it claims anything (SMD-2599): check the chat endpoint's key (OB1_CHAT_API_KEY, else OB1_LLM_API_KEY) and its base URL (OB1_CHAT_BASE_URL, else OB1_LLM_BASE_URL — an OpenAI-compatible one ends in /v1).";
  }
  return null;
}

/**
 * A follower's first probe, before it writes anything (worker-bootstrap.ts's probeAtStart): the code to return — a
 * stop before it, 130, or its refusal, 2 — or why the provider did not answer, waited for at the start (startWait),
 * null when it did.
 */
export async function startProbe(start: PassStart, o: { probe: (wake?: AbortSignal) => Promise<Probe>; refusal: (p: Probe, wake?: AbortSignal) => Promise<FollowerRefusal | null> }): Promise<{ code: number } | { out: string | null }> {
  if (start.stoppedEarly()) return { code: 130 };
  const first = await probeAtStart({ probe: o.probe, refusal: o.refusal, wake: start.signal });
  if ("refused" in first) return { code: start.refused(first.refused.kind, first.refused.line) };
  if (first.out === null) {
    // The first probe answered and nothing refuses the start: said through the caller's stamper in a word of its
    // own, no wait begun, so a wait of this pass that a set-down or a stop ended earlier is known to be over
    // (SMD-5704, the outage notice's mark).
    start.providerAnswered = true;
    await start.stamper?.startAnswered?.();
  }
  return { out: first.out };
}

/**
 * The worker key's identity (worker-bootstrap.ts's workerIdentity): the code to return, or the agent id and the
 * key's name. Resolution writes (first sight registers the agent), so the engine calls this only for a run that
 * writes. Without a key the URL is not read; with one, run() refused a missing URL. Where the start waits out an
 * outage (passStart's `waits`), a follower's lookup waits a database outage out (atStart) rather than writing
 * unattributed; where it does not (re-tag's), a follower's lookup rejects on one. A one-shot run's lookup warns of
 * an outage and goes on unattributed. The agent line and the no-key warning are the banner's; a lookup that could not
 * resolve is warned of whatever the banner (SMD-2752). A key that was set but did not resolve to a name is no actor:
 * the blanket gate credited one, so `regate` asks the egress gate again without, and its refusal is `lookup`, not
 * `egress`: a lookup that did not name the key, as when the database refuses connections, may name it next time
 * (SMD-2752). `regate` is null where no row is sent to the provider (consolidate.ts's review).
 */
export async function startIdentity(start: PassStart, o: {
  env: Record<string, string | undefined>;
  follow: boolean;
  /** The warning when OB1_WORKER_KEY is unset, which a pass whose banner is off does not say. */
  noKey: string;
  regate: { verb: string; refusal: () => string | null } | null;
}): Promise<{ code: number } | { agentId: string | null; keyName: string | undefined }> {
  if (start.stoppedEarly()) return { code: 130 };
  const id = await start.atStart(() => workerIdentity(start.url, o.env, {
    noKeyWarning: start.banner ? o.noKey : "",
    write: start.say,
    warn: (l) => { if (l) start.writer.err(l); },
    outage: o.follow ? lookupOutage : undefined,
  }));
  if (id === null) return { code: start.stoppedWaiting() };
  if (!id.ok) return { code: start.refused("identity", id.message) };
  if (o.env.OB1_WORKER_KEY && id.identity.keyName === undefined && o.regate) {
    const again = o.regate.refusal();
    if (again) return { code: start.refused("lookup", `\n  ${regateMessage(o.regate.verb, again)}`) };
  }
  return id.identity;
}

/**
 * A follower's wait at its start for a provider whose first probe got no answer (`why`, startProbe's; nothing to
 * wait for when null): the code to return — a stop while it waits, 130, or the refusal of what answered, 2 — or
 * null to go on. Before the CLI installs its handlers a signal ends the process; a caller's signal ends the wait.
 * Said through a caller's stamper while it lasts — the sleep scheduler's, so heartbeat:sleep and preflight's row
 * say a pass waits at its start for the provider, not that its passes run (SMD-2752).
 */
export async function startWait(start: PassStart, o: {
  why: string | null;
  /** The model the probe calls, and the endpoint, as the wait's line names them. */
  model: string;
  base: string;
  probe: (wake: AbortSignal) => Promise<Probe>;
  refusal: (p: Probe, wake: AbortSignal) => Promise<FollowerRefusal | null>;
  /** db/lease.ts's sleepUnless; the suite's own, to run the wait without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<number | null> {
  if (o.why === null) return null;
  const waited = await waitAtStart({
    who: "the provider",
    why: o.why,
    meanwhile: `claims nothing until it does; it calls ${o.model} at ${o.base} for one token`,
    probe: o.probe,
    refusal: o.refusal,
    wake: start.signal ?? new AbortController().signal,
    writer: start.writer,
    stamper: start.stamper,
    sleep: o.sleep,
  });
  if (waited === null) return start.stoppedWaiting();
  if (waited !== "up") return start.refused(waited.refused.kind, waited.refused.line);
  start.providerAnswered = true;
  return null;
}

// ── The stop ─────────────────────────────────────────────────────────────────

/**
 * A run's stop (db/lease.ts's PassStop), and the state it sets, which the engine reads as its run goes. The run
 * hands `stop` to its caller (onPass), where the CLI installs its signal handlers: before that a signal ends the
 * CLI at once. A first stop lets each worker finish the thought in hand and claim no more. One while already
 * stopping — a second, or the first after a refusal or a throw stopped the workers — is the hard stop: every
 * worker's leases released at once (`release`, the engine's), the CLI exiting 130 when that settles. A caller's
 * signal is a first stop in words that promise no second (`abort`, through `hearCaller`). After the run has returned
 * (`detach`, run()'s), there is no pass to stop, and the caller's listener is gone.
 *
 * Where the engines differ, they pass the difference: `once`, whether a second hard call returns the first one's
 * release rather than releasing again (extraction's and re-tag's do; consolidation's releases again); and
 * `hardFirst`, whether the hard stop aborts `onHardStop` before `onStop` (consolidation's and re-tag's) or after
 * (extraction's). Each is as the engine's copy had it.
 */
export class PassStops {
  /**
   * A stop was asked for, or the engine ends the run on its own (a refusal, a throw, a reason of its own): each
   * worker finishes the thought in hand and claims no more.
   */
  stopping = false;
  /**
   * Set by the hard stop alone, which has returned every worker's leases: a worker writes and releases nothing
   * more — the thought in hand is the pool's again, and may already be another worker's.
   */
  get hardStopped(): boolean {
    return this.hard;
  }
  private hard = false;
  /**
   * The pass's own wake, a new one for each pass (FollowedPasses makes it, so an abort ends one pass's waits and not
   * every later pass's): a worker pausing on the provider, or waiting at the admit gate, wakes on it. The stop, first
   * or hard, aborts the pass's current one; so does, under --follow, another worker's provider outage, which ends the
   * pass after the thought in hand (SMD-2599); and so do re-tag's refusals and throws. For those, the other engines
   * abort FollowedPasses' `ends` alone, which wakes a worker at the admit gate but not one pausing on the provider:
   * that one sleeps its pause out.
   */
  halt = new AbortController();
  /**
   * Aborted by the first stop (the hard stop finds it aborted, or aborts it): a follower's sleep between polls and
   * its wait for the provider, the admit gate, and the calls waiting for a model-call slot wake on it, so none holds
   * run() on a stopping pass (SMD-2401); the sleeps through db/lease.ts's sleepUnless, which keeps nothing per sleep.
   * A transient pause wakes on `halt`, which the first stop aborts too.
   */
  readonly onStop = new AbortController();
  /** Aborted by the hard stop: the model call in hand, and any window or retry after it (SMD-1794). */
  readonly onHardStop = new AbortController();
  /** The hard stop's release, returned again to a second hard call where `once`. */
  private hardRelease: Promise<unknown> | null = null;

  constructor(private readonly o: {
    /** Aborted when the run returns. */
    detach: AbortSignal;
    /** The lease, as the second signal's line names it. */
    ttl: number;
    err: (line: string) => void;
    /** A line said beside the run, where a writer that throws does not end it (the engine's errAside). */
    errAside: (line: string) => void;
    /** Every worker's leases released, for the hard stop; `how` is the stop's (a scheduler's cut). */
    release: (how?: { cut?: boolean }) => Promise<unknown>;
    once: boolean;
    hardFirst: boolean;
  }) {}

  /** The pass's stop, which the run hands its caller. */
  readonly stop: PassStop = (how) => {
    if (this.o.detach.aborted) return null;
    if (this.stopping) {
      if (this.o.once && this.hardRelease) return this.hardRelease;
      this.hard = true;
      if (this.o.hardFirst) {
        this.onHardStop.abort();
        this.onStop.abort();
      } else {
        this.onStop.abort();
        this.onHardStop.abort();
      }
      this.halt.abort();
      // The state set and the release started before the line is written: a writer that throws neither keeps the
      // leases nor leaves the workers writing.
      const release = this.o.release(how);
      if (this.o.once) this.hardRelease = release;
      this.o.err(`\n  second signal — exiting now; leases not returned in time expire within ${this.o.ttl} s`);
      return release;
    }
    this.stopping = true;
    this.onStop.abort();
    this.halt.abort();
    this.o.err("\n  stopping after the current thought; unfinished claims go back to the pool (again to exit now)");
    return null;
  };

  /** A caller's signal: a first stop, in words that promise no second. */
  readonly abort = (): void => {
    if (this.stopping) return;
    this.stopping = true;
    this.onStop.abort();
    this.halt.abort();
    this.o.errAside("\n  stopping after the current thought; unfinished claims go back to the pool");
  };

  /** The caller's signal heard as `abort` until the run returns. */
  hearCaller(signal: AbortSignal | undefined): void {
    signal?.addEventListener("abort", this.abort, { once: true, signal: this.o.detach });
  }
}

// ── The pass ─────────────────────────────────────────────────────────────────

/**
 * A follower's heartbeat (db/pass-stamp.ts, SMD-2261): stamped after every pass and re-stamped while one runs. A
 * one-shot run stamps nothing. A caller's stamper stands in for the engine's row (the sleep scheduler's, SMD-1794).
 * `onError` hears the row's first failed write, and the first after a write succeeds again (passStamper's); by
 * default it blames the role, and says the follower goes on.
 */
export function followerStamper(o: {
  sql: SQL;
  worker: StampingWorker;
  job: string;
  follow: number;
  /** run()'s option: the caller's stamper, or null for none; undefined, the engine's own row. */
  stamper: PassStamper | null | undefined;
  err: Writer["err"];
  onError?: (e: Error) => void;
  /** The start's word that its probe was answered (PassStart.providerAnswered): the engine's own row marks it (SMD-5704). */
  answered?: boolean;
}): PassStamper | null {
  if (o.stamper !== undefined) return o.follow ? o.stamper : null;
  if (!o.follow) return null;
  const own = passStamper({
    sql: o.sql, worker: o.worker, job: o.job, intervalS: o.follow,
    onError: o.onError ?? ((e) => o.err(`  heartbeat ${stampKey(o.worker, o.job)} not written: ${e.message.split("\n")[0]} — a role needs the worker grant group (INSERT, UPDATE on ob1_config); the follower goes on`)),
  });
  // A follower started again mid-outage waits at its start with no row; the row it makes once its provider answers
  // says so, by its own name, at its first stamp.
  if (o.answered) own.answered?.(o.worker);
  return own;
}

/**
 * A run's passes. Each is stamped on the follower's row; under --follow, one a database outage ended runs again once
 * the database answers (followedPass, SMD-2599). A pass in which a worker found the provider not answering is followed
 * by the engine's wait for it. Under --follow, the passes poll until the run stops or reaches its --limit. Each pass
 * makes its own `halt` (PassStops') and, where `gateEachPass`, its own `ends` and `gate`, so that one pass's abort
 * does not end every later pass's waits. It then returns the leases a worker could not return as it ended, a small
 * write and no new work, and takes the admit gate (SMD-3379 PR 1b) before its own writes. The engine's pass, its
 * counts and its wait for the provider are its own.
 */
export class FollowedPasses<C> {
  /**
   * The word stamped after a pass: "failed" when a worker of it stopped on the provider still failing after its
   * pauses — the provider down, not a thought it cannot read (consolidate.ts's review pass 2: counting rows done
   * against rows failed read a down judge as ok); "ok" for one with work otherwise; an idle poll keeps the last word.
   */
  outcome: "ok" | "failed" = "ok";
  /** The provider answered after a wait: the next poll runs at once (re-embed's rule, SMD-2636 PR 2). */
  pollNow = false;
  /**
   * Aborted when the pass ends for a reason of its own — the provider's refusal, a worker's throw — so a worker
   * waiting at the admit gate wakes to it, as one pausing on a provider error wakes on `halt`.
   */
  ends = new AbortController();
  /**
   * What the admit gate waits on: the first stop, `halt` and `ends`, made new with each pass where `gateEachPass`
   * (SMD-3379 PR 1b-1, review pass 1); else the first stop alone.
   */
  gate: AbortSignal;

  constructor(private readonly o: {
    /** followerStamper's. */
    stamper: PassStamper | null;
    /** Whether the row is the engine's own: run()'s `stamper` option was not given (followerStamper's undefined). */
    own: boolean;
    follow: number;
    stops: PassStops;
    sql: SQL;
    writer: Writer;
    /** The engine's pass, which returns its counts. */
    pass: () => Promise<C>;
    /** The leases workers could not return as they ended, returned as each pass begins (SMD-2599). */
    unreturned: { returnAll: () => Promise<unknown> };
    /** How many workers have stopped on the provider; the count only rises. */
    providerStops: () => number;
    /** Whether the last pass found nothing to do. */
    idle: () => boolean;
    /** The run's provider outage: `reason` is set when a worker finds the provider not answering. */
    outage: { reason: string | null };
    /** The engine's wait for its provider after such a pass. */
    waitForProvider: (wake: AbortSignal) => Promise<void>;
    /** The last judged block, stamped with each pass (extraction's, SMD-2266); none, a stamp without one. */
    block?: () => MalformedBlock | null;
    /** The scheduler's admit gate (SMD-3379 PR 1b), when it drives the pass. */
    admit: Admit | undefined;
    /** Whether each pass makes its own `ends` and `gate`: re-tag's always, the others' under the admit gate. */
    gateEachPass: boolean;
    /** What the pass returns when a stop ends its wait at the admit gate: the run ends with no pass. */
    atGate: () => Promise<C>;
  }) {
    this.gate = o.gateEachPass ? AbortSignal.any([o.stops.onStop.signal, o.stops.halt.signal, this.ends.signal]) : o.stops.onStop.signal;
  }

  /** The pass in the row's `during`, setting `outcome`. One that throws ends the run, the row ended failed first. */
  private async stamped(): Promise<C> {
    const { stamper } = this.o;
    const at = this.o.providerStops();
    const run = async (): Promise<C> => {
      const { stops } = this.o;
      stops.halt = new AbortController();
      if (this.o.gateEachPass) {
        this.ends = new AbortController();
        this.gate = AbortSignal.any([stops.onStop.signal, stops.halt.signal, this.ends.signal]);
      }
      await this.o.unreturned.returnAll();
      if (this.o.admit && !(await admitted(this.o.admit, this.gate))) return this.o.atGate();
      return this.o.pass();
    };
    try {
      const counted = await (stamper ? stamper.during(run()) : run());
      if (this.o.providerStops() > at) this.outcome = "failed";
      else if (!this.o.idle()) this.outcome = "ok";
      return counted;
    } catch (e) {
      // A database outage is no end under --follow: followedPass waits it out (SMD-2599), and an ended stamp would
      // say so for every pass after it.
      if (!(this.o.follow && databaseUnavailable(e))) await stamper?.end("failed");
      throw e;
    }
  }

  /** A pass a database outage does not end (followedPass, SMD-2599): its counts, or null when a stop ended its wait. */
  followed(): Promise<C | null> {
    const { stamper, stops } = this.o;
    return followedPass({
      pass: () => this.stamped(),
      // A worker found the provider not answering and ended the pass (SMD-2599): the row says so, and stays a
      // running follower's while the engine probes, so preflight reads it alive, not stale (SMD-2261).
      afterPass: async () => {
        if (this.o.outage.reason === null || stops.stopping) return;
        await stamper?.stamp("failed", this.o.block?.());
        await (stamper ? stamper.during(this.o.waitForProvider(stops.onStop.signal)) : this.o.waitForProvider(stops.onStop.signal));
      },
      follow: !!this.o.follow,
      check: () => this.o.sql`SELECT 1`,
      wake: stops.onStop.signal,
      writer: this.o.writer,
    });
  }

  /**
   * A follower's polls after its first pass, whose counts are `first`: each pass stamped, the first's included, until
   * the run stops or reaches its --limit. Returns the last pass's counts, or null when a stop ended its wait for the
   * database. `beforePass` runs before each poll's pass; `afterPass` after each pass, the first's included, before its
   * stamp.
   */
  async poll(first: C | null, o: { limitReached: () => boolean; beforePass?: () => Promise<void>; afterPass?: () => void }): Promise<C | null> {
    const { stamper, stops } = this.o;
    let after = first;
    o.afterPass?.();
    await stamper?.stamp(this.outcome, this.o.block?.());
    while (!stops.stopping && !o.limitReached()) {
      if (!this.pollNow) await sleepUnless(this.o.follow * 1000, stops.onStop.signal);
      this.pollNow = false;
      if (stops.stopping) break;
      await o.beforePass?.();
      after = await this.followed();
      o.afterPass?.();
      await stamper?.stamp(this.outcome, this.o.block?.());
    }
    return after;
  }

  /**
   * The follower ends — a signal, its --limit, or the provider refusing the request itself (`configError`) — and its
   * row says so: its age then warns, as it should. The provider's refusal is named on the engine's own row (SMD-3214);
   * a caller's row, which a driven pass stamps through, names its own.
   */
  async end(configError: string | null): Promise<void> {
    const { stamper } = this.o;
    if (configError && this.o.own) stamper?.refused?.("provider");
    await stamper?.end(configError ? "failed" : "stopped", this.o.block?.());
  }
}

/**
 * The banner's line of the run's workers: how many, the rows a claim takes, the lease and its heartbeat, the model
 * call's timeout where the engine sets one (re-tag's calls keep the configured one, and its line names none), then
 * --limit and --follow.
 */
export function workersBanner(o: { workers: number; batch: number; ttl: number; heartbeat: number; timeoutS?: number; limit: number; follow: number }): string {
  return `\n  ${o.workers} worker(s), ${o.batch} per claim, ${o.ttl} s leases renewed every ${o.heartbeat} s${o.timeoutS === undefined ? "" : `, ${o.timeoutS} s per model call`}${o.limit ? `, stopping after ${o.limit}` : ""}${o.follow ? `, then polling every ${o.follow} s` : ""}\n`;
}

/**
 * The pass's workers: every one, or a single one while the pass retries the last outage's suspects (`isolated`,
 * SMD-2641), which it says. A worker that throws — a Writer that throws, a follower's database error that ends it
 * (SMD-2636 PR 4) — stops the rest after the thought in hand (`stop`, the engine's). The pass then rejects with its
 * error once they have all ended, not while they still hold rows and the client.
 */
export async function passWorkers(o: { workers: number; isolated: boolean; suspected: number; err: Writer["err"] }, worker: (n: number) => Promise<void>, stop: () => void): Promise<void> {
  if (o.isolated) o.err(`  retrying the last outage's ${o.suspected} suspect thought(s) one at a time${o.workers > 1 ? `, one worker, before the pass goes back to ${o.workers}` : ""}; one that errs again alone is blamed only on a one-token call made at once`);
  const ends = await Promise.allSettled(Array.from({ length: o.isolated ? 1 : o.workers }, (_, i) => worker(i).catch((e: unknown) => {
    stop();
    throw e;
  })));
  const thrown = ends.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (thrown) throw thrown.reason;
}

/**
 * The run's progress line, at most every 3 s and at a pass's end (`force`): the thoughts finished of those it takes,
 * the rate, the engine's own counts (`counts`), the failures and the time left at that rate. Consolidation's and
 * extraction's; re-tag says its own, without a rate.
 */
export function rateProgress(o: {
  out: Writer["out"];
  limit: number;
  /** When the run began, Date.now()'s. */
  started: number;
  /** The thoughts done and failed so far, and the pool's size as the passes have read it. */
  tally: () => { done: number; failed: number; total: number };
  counts: () => string;
}): (force?: boolean) => void {
  const last = { at: 0 };
  return (force = false) => {
    const now = Date.now();
    if (!force && now - last.at < 3000) return;
    last.at = now;
    const { done, failed, total } = o.tally();
    const of = o.limit ? Math.min(o.limit, total) : total;
    const rate = done / Math.max((now - o.started) / 1000, 0.001);
    const eta = rate > 0 ? Math.round(Math.max(of - done - failed, 0) / rate) : null;
    o.out(`  ${done + failed}/${of}  ${rate.toFixed(2)}/s  ` + o.counts() + (failed ? `  ${failed} failed` : "") + (eta !== null ? `  ~${eta}s left` : ""));
  };
}

/**
 * A follower stopped while it waited for the database (SMD-2599): the counts cannot be read, and are not guessed.
 * `unread` names what else the summary reads ("the queue"). Returns the run's exit code: 2 on the provider's refusal,
 * else 130 after a hard stop, else 0.
 */
export function stoppedForDatabase(o: { err: Writer["err"]; summary: boolean; unread?: string; configError: string | null; hardStopped: boolean }): number {
  if (o.summary) o.err(`\n  stopped while the database was not answering: the pool's counts${o.unread ? ` and ${o.unread}` : ""} are not read — --status reads them once it answers`);
  if (o.configError) o.err(`\n  The provider refused the request itself: ${o.configError.slice(0, 300)}`);
  return o.configError ? 2 : o.hardStopped ? 130 : 0;
}

/** The failed rows, the newest ten, under their remedy (claim-loop.ts's printFailures). */
export async function failedRows(o: { sql: SQL; job: string; err: Writer["err"] }, failed: number): Promise<void> {
  o.err(`\n  failed rows (${Math.min(failed, 10)} of ${failed}) — fix the cause and re-run with --retry-failed:`);
  await printFailures(o.sql, o.job, o.err);
}

/**
 * What a run leaves in the pool: rows still leased, unless it stopped, and rows still pending, unless it stopped or
 * reached its --limit. `holders` adds how a holder is found and a dead one's rows returned under `job` (consolidation's
 * and extraction's): lease.ts's leaseRelease, preflight's release_stale_leases tool (SMD-2656).
 */
export function leftInPool(after: { claimed: number; pending: number }, o: { err: Writer["err"]; job: string; ttl: number; stopping: boolean; limitReached: () => boolean; holders: boolean }): void {
  if (after.claimed > 0 && !o.stopping) {
    o.err(`\n  ${after.claimed} row(s) are still leased — by another process running this job, or left by a worker that failed. They return to the pool within ${o.ttl} s of the holder's last heartbeat${o.holders ? `; --status names each holder. A dead one's rows: ${leaseRelease(o.job)}` : ""}.`);
  }
  if (after.pending > 0 && !o.stopping && !o.limitReached()) {
    o.err(`\n  ${after.pending} row(s) are still pending: every worker stopped before the pool was empty. Re-run.`);
  }
}
