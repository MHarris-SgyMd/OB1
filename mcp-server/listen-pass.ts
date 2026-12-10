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
// An operator's order (decision 4, `end_listen_streams`) comes on the same answer: beside a pair's standing, the
// latest order on its name, with its id and its age as its row was read. The pass ends the streams held under that
// name that were opened before the order, whatever their digest, and remembers the order's id for the name, so
// that each order is applied once however the clocks read: while its id is remembered, a stream opened again
// after it is not ended by it at a later pass.
// The order is placed in time by its age, counted back from when the request that brought it was sent: no later
// than it was made, so no stream opened after it is ended, and one opened in the moment before it can be missed
// (on a clock that is not set back meanwhile: docs/mcp-listen-streams.md, decision 4, "Why that clock").
// A caller answered `revoked` or `unknown` and ordered too has the streams under its digest ended as `revoked`, and
// what is left under its name by the order, as `ordered`. With no answer no order is applied, and it waits for a
// pass that reads it.
//
// What it says: one line as an outage begins and one as it ends, where a line at each pass would be one a
// minute; one line while streams are held for callers no digest was given for, which it cannot ask of; one
// for a pass that throws, which the timer writes; and, where an answer gives the standings and not the orders,
// one line as that begins and one as it ends. Nothing is asked for the orders' sake with no caller to ask of: at a
// pass that finds none, a time of orders unread is over, with no line, and it is said again if one is asked of
// again and an answer still gives none.
import type { ListenPassSaid } from "../server-portable/telemetry.ts";
import type { ListenStreams } from "./listen-streams.ts";

/** How often a pass is made. */
export const LISTEN_PASS_INTERVAL_MS = 60_000;

/**
 * How long one request of a pass may take: its own deadline, where the REST client's, as this server makes it, is
 * ten minutes. A pass is one request as a rule; a pass of several is still asking when the next is due only if
 * six of them run to their deadlines, and then the next pass is that one (`run`, below).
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

/**
 * The most names whose last order applied is remembered, the names ordered longest ago forgotten first: four times
 * the server's own bound on streams. A name is forgotten once 1,024 others have had an order applied since its own.
 * It then has its order applied again, and is ended by it only where a stream of its own reads as opened before it.
 */
export const LISTEN_ORDERS_REMEMBERED = 1024;

/** The most characters of an order's id that are kept: the route's is 36. A longer one is no order of the route's shape. */
const ORDER_ID_MAX = 64;

/** What no name an order can be made on holds, and the route leaves out of its read. */
const NUL = String.fromCharCode(0);

type Pair = { name: string; digest: string };

/** An order as the route gives it for a pair, as much of it as the pass uses: `at` is for showing, and is not read. */
type Order = { id: string; ageS: number };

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

/** What one pass did, for its caller and a suite: the requests it made, how many were answered, and the streams it ended, a revoked caller's and those under an order together. */
export type PassResult = { asked: number; answered: number; ended: number };

export interface ListenPass {
  /** Makes one pass now: the timer's, and a suite's. One at a time: asked for while one runs, it is that one. */
  run: () => Promise<PassResult>;
  /** Starts the timer, which keeps no process alive. */
  start: () => void;
  /** Stops the timer: the entry's, as its stop's drain ends. */
  stop: () => void;
  /**
   * The seconds since the pass that first had a request with no answer, while a caller holds a stream; 0 once a
   * pass is answered whole, and while no caller holds one: what the entry's metric reads. It is the outage's age
   * and not one stream's, so a stream opened late in an outage reads the whole of it. (Counted afresh after a pass
   * that found no stream held, an hour's outage through which streams came and went never read above a few
   * minutes, and the alert rule was silent through it.)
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

/**
 * What a 200 that gave the standings says of an operator's orders: the order on each name asked of that has one; or
 * why it gives none, for the line; or null, where it says nothing either way. `ordersRead` true says that every
 * order on a name asked of is in the answer. A question of names that all hold a NUL is answered so with nothing
 * read, which says nothing of whether the orders can be read. Anything but true or false is an answer that does
 * not speak of orders, as a REST core from before them gives. An order that is not of the route's shape leaves
 * this answer's orders unread, and its standings stand all the same.
 */
function ordersOf(asked: readonly Pair[], body: unknown): { orders: Map<string, Order> } | { unread: string } | null {
  const { ordersRead, callers: given } = body as { ordersRead?: unknown; callers: { order?: unknown }[] };
  if (ordersRead === false) return { unread: "the REST core could not read them" };
  if (ordersRead !== true) return { unread: "its answer says nothing of them, as a REST core from before SMD-4493's orders says nothing" };
  if (asked.every((pair) => pair.name.includes(NUL))) return null;
  const orders = new Map<string, Order>();
  for (const [i, pair] of asked.entries()) {
    const order = given[i].order as { id?: unknown; ageSeconds?: unknown } | null | undefined;
    if (order === undefined) continue;
    const { id, ageSeconds } = order ?? {};
    if (typeof id !== "string" || id.length === 0 || id.length > ORDER_ID_MAX || !Number.isFinite(ageSeconds) || (ageSeconds as number) < 0) return { unread: "an order that is not of the route's shape" };
    orders.set(pair.name, { id, ageS: ageSeconds as number });
  }
  return { orders };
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
 * then the stop's); `warn` takes its lines, each with what it says as fields, for a log record. The pass sets the
 * streams' `passed`, which keyed /health reads. `now` is the clock, `Date.now` as it comes: an order is placed by it
 * against a stream's opening, which the app keeps by `Date.now`.
 */
export function createListenPass(deps: { streams: ListenStreams; rest: PassRest; stopped: () => boolean; warn: (line: string, said: ListenPassSaid) => void; intervalMs?: number; deadlineMs?: number; now?: () => number }): ListenPass {
  const { streams, rest, stopped, warn } = deps;
  const now = deps.now ?? Date.now;
  const [intervalMs, deadlineMs] = [deps.intervalMs ?? LISTEN_PASS_INTERVAL_MS, deps.deadlineMs ?? LISTEN_PASS_DEADLINE_MS];
  const everyS = Math.round(intervalMs / 1000);
  let answeredAt: number | null = null;
  let unansweredSince: number | null = null;
  /** Whether the line for streams held under no digest has been written, for as long as any is held. */
  let unaskedSaid = false;
  /** The id of the order last applied to each name, the name ordered last coming last (decision 4). */
  const applied = new Map<string, string>();
  /** When the pass was made that first had an answer without the orders: until one gives them, or a pass finds no caller to ask of. */
  let ordersUnreadSince: number | null = null;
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
    // so that the outage ends when the REST core answers and not whenever a stream is next held. Ended here
    // unsaid, its beginning was said again each time a stream came back; left unasked, it stood for a day with
    // the REST core well.
    // Orders unread are no such case: with no caller to ask of nothing is asked for them, as agreed. A time of
    // orders unread is of the callers asked of: at a pass that finds none, no stream being held or only streams
    // under no digest, which no order then reaches, it is over, unsaid; and it is said again, as begun then, if a
    // caller is asked of again and an answer still gives none.
    // (Left standing through such a time, a later failure to read them wrote no line, and "read again" counted days.)
    const noCaller = callers.length === 0;
    if (noCaller) ordersUnreadSince = null;
    if (noCaller && unansweredSince === null) return nothing;
    const requests = noCaller ? [[NO_CALLER]] : requestsOf(callers);
    const toEnd: Pair[] = [];
    /** The orders this pass was given, one a name: where two requests gave a name each its own, the one made later. */
    const ordered = new Map<string, { id: string; before: number }>();
    let [answered, why] = [0, ""];
    let [ordersGiven, ordersUnread, whyUnread] = [0, 0, ""];
    for (const asked of requests) {
      let [status, thrown, body]: [number | null, unknown, unknown] = [null, undefined, undefined];
      let standings: ReturnType<typeof standingsOf> = null;
      const sentAt = now();
      try {
        const answer = await rest.call("callers_standing", { callers: asked }, { signal: AbortSignal.timeout(deadlineMs) });
        [status, body] = [answer.status, answer.body];
        if (status === 200) standings = standingsOf(asked, body);
      } catch (err) {
        thrown = err;
      }
      if (standings === null) {
        // The first cause is the one said: an outage is one line.
        why ||= noAnswerOf(status, thrown, deadlineMs);
        continue;
      }
      answered++;
      // The pair that names no caller: nothing is ended for it, by its standing or by an order on its name, which an
      // operator can make; and its answer, asked for the outage's sake, is not read for the orders.
      if (noCaller) continue;
      for (const [i, standing] of standings.entries()) if (standing !== "stands") toEnd.push(asked[i]);
      const given = ordersOf(asked, body);
      if (given === null) continue;
      if ("unread" in given) {
        ordersUnread++;
        whyUnread ||= given.unread;
        continue;
      }
      ordersGiven++;
      for (const [name, order] of given.orders) {
        const before = sentAt - order.ageS * 1000;
        const other = ordered.get(name);
        if (other === undefined || before > other.before) ordered.set(name, { id: order.id, before });
      }
    }
    // The stop's drain ended while the pass asked: nothing is ended, the streams being the stop's, and nothing is
    // said or kept of this pass, no other following it.
    if (stopped()) return { asked: requests.length, answered, ended: 0 };
    let ended = toEnd.length > 0 ? streams.end(toEnd) : 0;
    // An operator's orders, each applied once: across the whole pass, since one name can be in two requests, and
    // after the revoked, whose streams are theirs. Its id is remembered whatever it ended.
    const due = [...ordered].filter(([name, order]) => applied.get(name) !== order.id);
    if (due.length > 0) ended += streams.endOrdered(due.map(([name, order]) => ({ name, before: order.before })));
    for (const [name, order] of due) {
      applied.delete(name);
      applied.set(name, order.id);
    }
    for (const name of applied.keys()) {
      if (applied.size <= LISTEN_ORDERS_REMEMBERED) break;
      applied.delete(name);
    }
    if (answered > 0) answeredAt = now();
    if (answered === requests.length) {
      if (unansweredSince !== null) {
        const afterS = Math.max(0, Math.round((now() - unansweredSince) / 1000));
        warn(`listen pass: answered again, ${afterS} s after it first had no answer`, { state: "answered", after_s: afterS });
      }
      unansweredSince = null;
    } else if (unansweredSince === null) {
      unansweredSince = madeAt;
      warn(answered === 0
        ? `listen pass: the REST core did not say which callers stand (${why}): no listen stream is ended meanwhile, a revoked caller's among them, and it is asked again every ${everyS} s`
        : `listen pass: the REST core did not say whether some callers stand, in ${requests.length - answered} of its ${requests.length} requests (${why}): their listen streams are kept meanwhile, a revoked caller's among them, and it is asked again every ${everyS} s`,
        { state: "unanswered", cause: why, requests: requests.length, unanswered: requests.length - answered });
    }
    // The orders unread: by the answers this pass had, one that gave none beginning it and all that spoke of them
    // giving them ending it. A pass with no answer says nothing of them, and the outage's line stands for it.
    if (ordersUnread > 0) {
      if (ordersUnreadSince === null) {
        ordersUnreadSince = madeAt;
        warn(`listen pass: the REST core said which callers stand and not which an operator has ordered ended, in ${ordersUnread} of the pass's ${requests.length} request${requests.length === 1 ? "" : "s"} (${whyUnread}): an order ends no listen stream meanwhile, and is applied by the first pass that reads it`,
          { state: "orders_unread", cause: whyUnread, requests: requests.length, unread: ordersUnread });
      }
    } else if (ordersGiven > 0 && ordersUnreadSince !== null) {
      const afterS = Math.max(0, Math.round((now() - ordersUnreadSince) / 1000));
      warn(`listen pass: an operator's orders are read again, ${afterS} s after an answer first gave none`, { state: "orders_read", after_s: afterS });
      ordersUnreadSince = null;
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
    unansweredS: () => (unansweredSince === null || streams.held().length === 0 ? 0 : Math.max(0, (now() - unansweredSince) / 1000)),
  };
}
