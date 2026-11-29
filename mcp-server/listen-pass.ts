// The pass (SMD-4493, docs/mcp-listen-streams.md, "A stream whose client or key is gone", decision 3): once a minute,
// while a listen stream is held, this server asks the REST core whether each caller that holds one still stands, and
// ends the streams of those that do not.
//
// It asks `POST /v1/callers/standing` under its own forwarder key, by each caller's name and the digest `whoami` gave
// for it. A caller answered `revoked` (the registry's word) or `unknown` (a key whose line has gone from the key
// list, or that was rotated) has its streams ended, each with a closing frame (the app's `end`). `stands` ends
// nothing, and so does no answer: any answer but a 200 that gives each pair asked back with its standing, a call
// that throws, or one past the pass's own deadline. The streams are then kept and the next pass asks again.
//
// What it says: one line as an outage begins and one as it ends, where its own once a minute would write one a
// minute; and one line while streams are held for callers no digest was given for, which it cannot ask of.
import type { ListenStreams } from "./listen-streams.ts";

/** How often a pass is made. */
export const LISTEN_PASS_INTERVAL_MS = 60_000;

/**
 * How long one request of a pass may take: its own deadline, where the REST client's, as this server makes it, is
 * ten minutes. Well under the interval, so no pass is still asking when the next is due.
 */
export const LISTEN_PASS_DEADLINE_MS = 10_000;

/** The most pairs in one request: the route's own bound. */
const PAIRS_A_REQUEST = 256;

/**
 * The most bytes of pairs in one request, by their JSON: under the route's bound of 1 MiB on a body, which it
 * refuses whole past it. A name has no bound of its own, so callers whose names are long are asked of in more than
 * one request.
 */
const BYTES_A_REQUEST = 768 * 1024;

type Pair = { name: string; digest: string };

/** What the pass asks with: the REST client's `call`, as much of it as the pass uses. */
export type PassCall = (name: "callers_standing", input: { callers: Pair[] }, init: { signal: AbortSignal }) => Promise<{ status: number; body: unknown }>;

/** What keyed /health says of the pass: when one was last answered whole, and since when none has been. */
export type PassView = { answered: string | null; unanswered_since: string | null };

/** What one pass did, for its caller and a suite: the requests it made, how many were answered, and the streams it ended. */
export type PassResult = { asked: number; answered: number; ended: number };

export interface ListenPass {
  /** Makes one pass now: the timer's, and a suite's. */
  run: () => Promise<PassResult>;
  /** Starts the timer, which keeps no process alive. */
  start: () => void;
  /** Stops the timer: the entry's, as its stop's drain ends. */
  stop: () => void;
}

/** The pairs in requests of at most the route's count and under its body's bound. A pair too long for any request is one of its own, and is refused there. */
function requestsOf(callers: readonly Pair[]): Pair[][] {
  const requests: Pair[][] = [];
  let [current, bytes] = [[] as Pair[], 0];
  for (const pair of callers) {
    const size = Buffer.byteLength(JSON.stringify(pair)) + 1;
    if (current.length > 0 && (current.length >= PAIRS_A_REQUEST || bytes + size > BYTES_A_REQUEST)) {
      requests.push(current);
      [current, bytes] = [[], 0];
    }
    current.push(pair);
    bytes += size;
  }
  if (current.length > 0) requests.push(current);
  return requests;
}

/**
 * The standings a 200 gave, one for each pair asked and in their order, or null where the answer is not that: the
 * route gives each pair back with its standing, and an answer that gives other pairs, fewer, or a word that is no
 * standing answers for no caller.
 */
function standingsOf(asked: readonly Pair[], body: unknown): ("stands" | "revoked" | "unknown")[] | null {
  const given = (body as { callers?: unknown } | null)?.callers;
  if (!Array.isArray(given) || given.length !== asked.length) return null;
  const standings: ("stands" | "revoked" | "unknown")[] = [];
  for (const [i, pair] of asked.entries()) {
    const one = given[i] as { name?: unknown; digest?: unknown; standing?: unknown } | null;
    if (one?.name !== pair.name || one.digest !== pair.digest) return null;
    if (one.standing !== "stands" && one.standing !== "revoked" && one.standing !== "unknown") return null;
    standings.push(one.standing);
  }
  return standings;
}

/** Why a request of a pass had no answer, for the outage's line: the status and what it means here, never the answer's own words. */
function noAnswerOf(status: number | null, thrown: unknown, deadlineMs: number): string {
  if (status === null) return (thrown as { name?: unknown } | null)?.name === "TimeoutError" ? `no answer within ${deadlineMs / 1000} s` : "the REST core was not reached";
  if (status === 200) return "a 200 that does not give each caller asked back with its standing";
  if (status === 404) return "404: this REST core has no such route, as one from before SMD-4493 has none";
  if (status === 401 || status === 403) return `${status}: the forwarder's key refused (OB1_FORWARDER_KEY against the REST core's key list)`;
  if (status === 503) return "503: the agent registry not read";
  return `${status}`;
}

/**
 * The pass over one app's streams. `call` is the REST client's; `stopped` says whether the stop's drain has ended,
 * after which no pass is made (an answer still in flight then ends nothing: the streams' own `end` refuses, they
 * being the stop's); `warn` takes its lines. It sets the streams' `passed`, which keyed /health reads.
 */
export function createListenPass(deps: { streams: ListenStreams; call: PassCall; stopped: () => boolean; warn: (line: string) => void; intervalMs?: number; deadlineMs?: number; now?: () => number }): ListenPass {
  const { streams, call, stopped, warn } = deps;
  const now = deps.now ?? Date.now;
  const [intervalMs, deadlineMs] = [deps.intervalMs ?? LISTEN_PASS_INTERVAL_MS, deps.deadlineMs ?? LISTEN_PASS_DEADLINE_MS];
  let answeredAt: number | null = null;
  let unansweredSince: number | null = null;
  /** Whether the line for streams held under no digest has been written, for as long as any is held. */
  let unaskedSaid = false;
  let running: Promise<PassResult> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
  streams.passed = () => ({ answered: iso(answeredAt), unanswered_since: iso(unansweredSince) });

  const once = async (): Promise<PassResult> => {
    const nothing = { asked: 0, answered: 0, ended: 0 };
    if (stopped()) return nothing;
    // Streams held for callers no digest was given for, by a REST core from before SMD-4493 or one that gave what is
    // none: they cannot be asked of, and are kept. Said once for as long as any is held.
    const unasked = streams.unasked();
    if (unasked > 0 && !unaskedSaid) warn(`listen pass: ${unasked} listen stream${unasked === 1 ? "" : "s"} held for a caller the REST core's whoami gave no digest for (a REST core from before SMD-4493 gives none): not asked of, and kept until the stream's own end`);
    unaskedSaid = unasked > 0;
    const requests = requestsOf(streams.held());
    if (requests.length === 0) return nothing;
    const toEnd: Pair[] = [];
    let [answered, why] = [0, ""];
    for (const asked of requests) {
      let [status, thrown]: [number | null, unknown] = [null, undefined];
      let standings: ReturnType<typeof standingsOf> = null;
      try {
        const answer = await call("callers_standing", { callers: asked }, { signal: AbortSignal.timeout(deadlineMs) });
        status = answer.status;
        if (status === 200) standings = standingsOf(asked, answer.body);
      } catch (err) {
        thrown = err;
      }
      if (standings === null) {
        why ||= noAnswerOf(status, thrown, deadlineMs);
        continue;
      }
      answered++;
      for (const [i, standing] of standings.entries()) if (standing !== "stands") toEnd.push(asked[i]);
    }
    // Where the stop's drain ended while the pass asked, `end` ends nothing: the streams are then the stop's, and the answer is dropped there.
    const ended = toEnd.length > 0 ? streams.end(toEnd) : 0;
    if (answered === requests.length) {
      if (unansweredSince !== null) warn(`listen pass: answered again, after ${Math.round((now() - unansweredSince) / 1000)} s with no answer`);
      [answeredAt, unansweredSince] = [now(), null];
    } else if (unansweredSince === null) {
      unansweredSince = now();
      warn(`listen pass: the REST core did not say which callers stand (${why}): no listen stream is ended meanwhile, a revoked caller's among them, and it is asked again every ${Math.round(intervalMs / 1000)} s`);
    }
    return { asked: requests.length, answered, ended };
  };

  /** One pass at a time: a pass asked for while one runs is that one. */
  const run = (): Promise<PassResult> => (running ??= once().finally(() => { running = null; }));

  return {
    run,
    start: () => {
      if (timer !== undefined) return;
      // A pass that throws would be this server's fault, and must not end it: said, and the next pass is made.
      timer = setInterval(() => void run().catch((err) => warn(`listen pass: failed, ${(err as Error)?.name ?? "Error"}; made again in ${Math.round(intervalMs / 1000)} s`)), intervalMs);
      timer.unref();
    },
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
