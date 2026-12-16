/**
 * claim-run.ts — the claim engines' run scaffolding (SMD-5387): what
 * consolidate.ts, extract-entities.ts and retag.ts each held a copy of around
 * their own work, once. Earlier tickets moved the worker loop and the run()
 * preamble (db/claim-loop.ts, SMD-4308 and SMD-4727) and the follower's outage
 * code (db/worker-bootstrap.ts, SMD-2636). What was left moves here a piece at
 * a time, by SMD-5387's pull requests; the first moved the numbers below (and
 * the CLI's door, to db/lease.ts's passDoor, beside the signal handlers it
 * installs).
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
 * argv read and no listener, which test-engines' census holds over the whole
 * file. A refusal is returned in words for the caller to say: run() returns
 * it, and the CLI prints it and exits 2. On the command line, only the lease
 * pair is returned so: a value that is malformed or breaks its flag's rule
 * (`--workers 0`, `--limit 0`, past a bound) is refused by the scanner the CLI
 * hands in (cli.ts's commandLine), which exits on it itself, as it always has.
 */

import { leaseRefusal, DEFAULT_HEARTBEAT_S, DEFAULT_TTL_S, heartbeatFor, MAX_BATCH, MAX_WORKERS } from "./lease.ts";
import { MAX_CALL_TIMEOUT_S } from "./worker-bootstrap.ts";
import type { CommandLine, optionReader } from "./cli.ts";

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
  // more, consolidation's up to --k, re-tag's one — so a bigger batch buys nothing, and a
  // worker that dies holds fewer rows. (Until migration 031 there was a second
  // reason: the lease was stamped per claim and could not be moved, so a batch
  // of four at a 300 s timeout could outlive a 900 s lease and be worked
  // twice. The heartbeat retires it.)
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
 * The CLI's sizes, by the scanner's rules, in run()'s order. A value that is
 * malformed or breaks its flag's rule is refused by the scanner itself (its
 * exit 2). A heartbeat not given is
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
