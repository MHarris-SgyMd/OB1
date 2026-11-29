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
// An outage, once met, is asked after until it ends: with no stream held, and so no caller to ask of, the pass then
// asks of one pair that names no caller (the maintainer's word of 2026-11-29). Left unasked, an outage still open as
// the last stream ended stood for as long as none was held, the REST core long since well; and the stream that came
// next read as unanswered for all that time (review pass 3).
//
// What it says: one line as an outage begins and one as it ends, where its own once a minute would write one a
// minute; and one line while streams are held for callers no digest was given for, which it cannot ask of.
import type { ListenPassSaid } from "../server-portable/telemetry.ts";
import type { ListenStreams } from "./listen-streams.ts";

/** How often a pass is made. */
export const LISTEN_PASS_INTERVAL_MS = 60_000;

/**
 * How long one request of a pass may take: its own deadline, where the REST client's, as this server makes it, is
 * ten minutes. A pass is one request as a rule; one of several is still asking when the next is due only if six
 * run to their deadlines, and then the next pass is that one (`run`, below).
 */
export const LISTEN_PASS_DEADLINE_MS = 10_000;

/** The most pairs in one request: the route's own bound. */
const PAIRS_A_REQUEST = 256;

/**
 * The most bytes of pairs in one request, by their JSON: under the route's bound of 1 MiB on a body, which it
 * refuses whole past it. A name has no bound of its own, so callers whose names are long are asked of in more than
 * one request; and a caller whose one pair is past the route's bound is refused there at every pass, its streams
 * never ended by one.
 */
const BYTES_A_REQUEST = 768 * 1024;

type Pair = { name: string; digest: string };

/**
 * The pair asked of while an outage is open and no caller holds a stream: it names no caller, a digest of noughts
 * being no key's, and the route reads the registry for it as for any, so its answer says the REST core answers
 * again. Whatever it is answered, nothing is ended for it.
 */
const NO_CALLER: Pair = { name: "listen-pass", digest: "0".repeat(64) };

/** What the pass asks with: the REST client, as much of it as the pass uses. Given whole, so the entry has nothing to pass on by hand. */
export type PassRest = { call: (name: "callers_standing", input: { callers: Pair[] }, init: { signal: AbortSignal }) => Promise<{ status: number; body: unknown }> };

/**
 * What keyed /health says of the pass: `answered`, when the REST core last answered a request of one; and
 * `unanswered_since`, when the pass was made that first had a request with no answer, until a pass is answered
 * whole. Through a time with no stream held the pass goes on asking, of no caller, so it stands only while the
 * REST core does not answer.
 */
export type PassView = { answered: string | null; unanswered_since: string | null };

/** What one pass did, for its caller and a suite: the requests it made, how many were answered, and the streams it ended. */
export type PassResult = { asked: number; answered: number; ended: number };

export interface ListenPass {
  /** Makes one pass now: the timer's, and a suite's. One at a time: asked for while one runs, it is that one. */
  run: () => Promise<PassResult>;
  /** Starts the timer, which keeps no process alive. */
  start: () => void;
  /** Stops the timer: the entry's, as its stop's drain ends. */
  stop: () => void;
  /**
   * The seconds for which streams have been kept with no answer: since the pass that first had a request with no
   * answer, among passes with a caller to ask of and none since that found no caller. 0 once a pass is answered
   * whole, and while no caller holds a stream to be kept by it: what the entry's metric reads.
   */
  unansweredS: () => number;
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
  if (status === 401) return "401: the forwarder's key refused, OB1_FORWARDER_KEY being no forward key of the REST core's key list, or revoked in its registry";
  if (status === 413) return "413: a request past the route's bound on a body, as one caller's name alone can be";
  if (status === 503) return "503: the agent registry not read";
  return `${status}`;
}

/**
 * The pass over one app's streams. `rest` is the REST client; `stopped` says whether the stop's drain has ended,
 * after which no pass is made, and one whose answer comes after ends nothing and says nothing (the streams are
 * then the stop's); `warn` takes its lines, each with what it says as fields, for a log record. It sets the streams'
 * `passed`, which keyed /health reads.
 */
export function createListenPass(deps: { streams: ListenStreams; rest: PassRest; stopped: () => boolean; warn: (line: string, said: ListenPassSaid) => void; intervalMs?: number; deadlineMs?: number; now?: () => number }): ListenPass {
  const { streams, rest, stopped, warn } = deps;
  const now = deps.now ?? Date.now;
  const [intervalMs, deadlineMs] = [deps.intervalMs ?? LISTEN_PASS_INTERVAL_MS, deps.deadlineMs ?? LISTEN_PASS_DEADLINE_MS];
  const everyS = Math.round(intervalMs / 1000);
  let answeredAt: number | null = null;
  let unansweredSince: number | null = null;
  /**
   * Since when streams have been kept with no answer, which the metric counts from: when the pass was made that
   * first had a request with no answer, among passes with a caller to ask of, none since having found no caller or
   * been answered whole. It is not the outage's beginning: counted from that, a stream opened after a pass that
   * found none held read as kept for the whole outage until its own first pass (review pass 4: 240 s and more, for a
   * stream held under a minute with the REST core well again, which the alert rule read as an outage).
   */
  let keptSince: number | null = null;
  /** Whether the line for streams held under no digest has been written, for as long as any is held. */
  let unaskedSaid = false;
  let running: Promise<PassResult> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
  streams.passed = () => ({ answered: iso(answeredAt), unanswered_since: iso(unansweredSince) });

  const once = async (): Promise<PassResult> => {
    const nothing = { asked: 0, answered: 0, ended: 0 };
    if (stopped()) return nothing;
    const madeAt = now();
    // Streams held for callers no digest was given for, by a REST core from before SMD-4493 or one that gave what is
    // none: they cannot be asked of, and are kept. Said once for as long as any is held.
    const unasked = streams.unasked();
    if (unasked > 0 && !unaskedSaid) warn(`listen pass: ${unasked} listen stream${unasked === 1 ? "" : "s"} held for a caller the REST core's whoami gave no digest for (a REST core from before SMD-4493 gives none): not asked of, and kept until the stream's own end`, { state: "unasked", streams: unasked });
    unaskedSaid = unasked > 0;
    const callers = streams.held();
    // No caller to ask of. With no outage open nothing is asked. With one open, one pair that names no caller is,
    // so that the outage ends when the REST core answers and not whenever a stream is next held. (Review pass 1
    // ended it here, unsaid, and its beginning was said again each time a stream came back; review pass 2 let it
    // stand unasked, and it stood for a day with the REST core well.)
    const noCaller = callers.length === 0;
    if (noCaller) keptSince = null;
    if (noCaller && unansweredSince === null) return nothing;
    const requests = noCaller ? [[NO_CALLER]] : requestsOf(callers);
    const toEnd: Pair[] = [];
    let [answered, why] = [0, ""];
    for (const asked of requests) {
      let [status, thrown]: [number | null, unknown] = [null, undefined];
      let standings: ReturnType<typeof standingsOf> = null;
      try {
        const answer = await rest.call("callers_standing", { callers: asked }, { signal: AbortSignal.timeout(deadlineMs) });
        status = answer.status;
        if (status === 200) standings = standingsOf(asked, answer.body);
      } catch (err) {
        thrown = err;
      }
      if (standings === null) {
        // The first cause is the one said: an outage is one line.
        why ||= noAnswerOf(status, thrown, deadlineMs);
        continue;
      }
      answered++;
      if (!noCaller) for (const [i, standing] of standings.entries()) if (standing !== "stands") toEnd.push(asked[i]);
    }
    // The stop's drain ended while the pass asked: nothing is ended, the streams being the stop's, and nothing is
    // said or kept of this pass, no other following it.
    if (stopped()) return { asked: requests.length, answered, ended: 0 };
    const ended = toEnd.length > 0 ? streams.end(toEnd) : 0;
    if (answered > 0) answeredAt = now();
    if (answered === requests.length) {
      if (unansweredSince !== null) {
        const afterS = Math.max(0, Math.round((now() - unansweredSince) / 1000));
        warn(`listen pass: answered again, ${afterS} s after it first had no answer`, { state: "answered", after_s: afterS });
      }
      unansweredSince = null;
      keptSince = null;
    } else {
      if (!noCaller) keptSince ??= madeAt;
      if (unansweredSince !== null) return { asked: requests.length, answered, ended };
      unansweredSince = madeAt;
      warn(answered === 0
        ? `listen pass: the REST core did not say which callers stand (${why}): no listen stream is ended meanwhile, a revoked caller's among them, and it is asked again every ${everyS} s`
        : `listen pass: the REST core did not say whether some callers stand, in ${requests.length - answered} of its ${requests.length} requests (${why}): their listen streams are kept meanwhile, a revoked caller's among them, and it is asked again every ${everyS} s`,
        { state: "unanswered", cause: why, requests: requests.length, unanswered: requests.length - answered });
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
      timer = setInterval(() => void run().catch((err) => {
        const error = String((err as Error)?.name ?? "Error").slice(0, 64);
        warn(`listen pass: failed, ${error}; made again in ${everyS} s`, { state: "failed", error });
      }), intervalMs);
      timer.unref();
    },
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    unansweredS: () => (keptSince === null || streams.held().length === 0 ? 0 : Math.max(0, (now() - keptSince) / 1000)),
  };
}
