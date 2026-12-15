// The pass (SMD-4493, docs/mcp-listen-streams.md, "A stream whose client or key is gone", decision 3): once a minute,
// while a listen stream is held, this server asks the REST core whether each caller that holds one still stands, and
// ends the streams of those that do not.
//
// It asks `POST /v1/callers/standing` under its own forwarder key, by each caller's name and the digest `whoami` gave
// for it. A caller answered `revoked` (the registry's word) or `unknown` (a key whose line has gone from the key
// list, or that was rotated) has its streams ended, each with a closing frame (the streams' `end`). `stands` ends
// nothing, and so does no answer: any answer but a 200 that gives each pair asked back with its standing, a call
// that throws, or one past the pass's own deadline. No stream is then ended as a revoked caller's, and the next
// pass asks again; what the pass's second question ends, below, it ends all the same.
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
//
// The pass has a second question (decision 5), where this server trades OAuth tokens: it asks the authorization
// server which of the grants that held streams name are on its list of ended grants (ended-grants.ts), and ends a
// listed grant's streams, each with a closing frame (the streams' `endGrants`). The two questions stand apart, asked
// side by side: no answer to one ends none of the streams it asked about, leaves the other's answer standing, and
// is said in a line of its own as it begins and as it ends. A grant it is told is listed it remembers, for a
// token's lifetime and a minute, by the clock that tells the time of day: a listen under a token of that grant is
// refused meanwhile (the app asks `listed`), so its streams are ended once and not at each pass, and the
// authorization server is not asked of it again. A grant is marked before its streams are ended, in one turn: the
// app's second asking finds it. With no grant to ask of, a time with no answer is asked after with a question of
// none, as the first question's is with a pair that names no caller.
//
// And it ends a stream opened under a token that named no grant, once that token has lapsed, where a token that
// names a grant has been traded since the stream was opened (the maintainer's answer of 2026-12-08): an
// authorization server rebuilt with the claim issues such tokens, and the stream's client, asking again, comes with
// one. Against an authorization server that names no grant in any token none is traded, and nothing is ended. One
// line says that such streams are held, for as long as any is.
//
// A grant told as listed is said in one line, by its digest, with how many streams were ended for it: the digest
// is the one the authorization server's line for the grant's end gives, and what joins the two logs (the
// maintainer's answer of 2026-12-10). No other line of this server names a grant.
//
// Where one stream could be ended for more than one reason in a pass, the first of these names its end: its caller
// no longer stands; its grant is listed; an operator's order reaches it; its token named no grant.
import type { ListenPassSaid } from "../server-portable/telemetry.ts";
import { ENDED_GRANTS_MAX, listedOf, noGrantsAnswerOf, type GrantsAsker } from "./ended-grants.ts";
import type { ListenStreams, PassSeen } from "./listen-streams.ts";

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

/**
 * How long a grant told as listed is remembered: an access token's lifetime at the authorization server, 600 s
 * (deploy/auth/layout.ts's ACCESS_TTL_S, written out, this server's image holding no deploy/auth), and a minute
 * more, a margin for the two servers' clocks. A token of the grant is stamped before the grant's end, so 600 s from
 * the telling none is good, and none can open a stream.
 */
export const LISTED_GRANT_REMEMBERED_MS = 660_000;

/**
 * The most listed grants remembered, the grant told longest ago forgotten first: four times the server's own bound
 * on streams, as the orders' is. A grant forgotten while a token of it is still good is admitted again, and its
 * stream ended by the pass after.
 */
export const LISTED_GRANTS_REMEMBERED = 1024;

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
 *
 * `grants` says the same of the second question, where the pass has it to ask (SMD-5037): `answered`, when the
 * authorization server last answered a request of it; and `unanswered_since`, when the pass was made that first
 * had such a request with no answer, until every request of one pass is answered. Through a time with no stream
 * that names a grant the pass goes on asking, a question of no grant, so that too stands only while the
 * authorization server does not answer. A pass with no grant to ask of and no such time open asks nothing, and
 * leaves both as they were.
 */
export type PassView = PassSeen;

/**
 * What one pass did, for its caller and a suite: the requests it made of the REST core, how many were answered, and
 * the streams it ended, for whatever reason, together. `grants` is of its second question, the requests made of the
 * authorization server and how many were answered: there only where the pass has that question to ask.
 */
export type PassResult = { asked: number; answered: number; ended: number; grants?: { asked: number; answered: number } };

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
  /** Whether this pass has the second question to ask: whether it was given the authorization server's asker. */
  asksGrants: boolean;
  /**
   * The same of the second question (SMD-5037): the seconds since the pass that first had a request of it with no
   * answer, while a held stream names a grant; 0 once every request of one pass is answered, while no held stream
   * names a grant, and on a pass with no second question. What the entry's metric of this question reads. As
   * above, it is the age of the time with no answer and not one stream's: a stream opened under a grant late in it
   * reads the whole of it. While no held stream names a grant it reads 0 with that time still open, as the first
   * reads 0 with no stream held, and keyed /health says since when. A stream held under a grant already known as
   * listed names a grant like any other, until the next pass ends it.
   */
  grantsUnansweredS: () => number;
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
 * then the stop's); `warn` takes its lines, each with what it says as fields, for a log record. The pass gives the
 * streams their `passed`, which keyed /health reads, through `setPass`. `now` is the clock, `Date.now` as it comes:
 * an order is placed by it against a stream's opening, which the streams keep by `Date.now`; a listed grant is
 * remembered by it, and a token's lapse is read against it.
 */
export function createListenPass(deps: {
  streams: ListenStreams; rest: PassRest; stopped: () => boolean; warn: (line: string, said: ListenPassSaid) => void; intervalMs?: number; deadlineMs?: number; now?: () => number;
  /** The second question's asker (ended-grants.ts), where this server trades OAuth tokens: absent, the pass has no second question, and no grant is ever listed. */
  grants?: GrantsAsker;
  /** When a token that names a grant was last traded (the exchanger's `granted`), by the clock `now` is: absent or null, or on a pass with no second question, no stream is ended for its token naming no grant. */
  grantedAt?: () => number | null;
  /** The most grants in one request of the second question, for a suite: the route's own bound as it comes. */
  grantsARequest?: number;
  /** The most listed grants remembered, for a suite: LISTED_GRANTS_REMEMBERED as it comes. */
  grantsRemembered?: number;
}): ListenPass {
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

  // The second question (decision 5). The grants told as listed, each with the time until which it is remembered,
  // the grant told last coming last; since when the question has had no answer; and whether the line for streams
  // held under a token that names no grant has been written, for as long as any is held.
  const askGrants = deps.grants;
  const [grantsARequest, grantsRemembered] = [deps.grantsARequest ?? ENDED_GRANTS_MAX, deps.grantsRemembered ?? LISTED_GRANTS_REMEMBERED];
  const listedUntil = new Map<string, number>();
  let grantsUnansweredSince: number | null = null;
  /** When the authorization server last answered a request of the second question (SMD-5037). */
  let grantsAnsweredAt: number | null = null;
  let ungrantedSaid = false;
  const listedNow = (grant: string): boolean => {
    const until = listedUntil.get(grant);
    return until !== undefined && now() < until;
  };
  // What keyed /health says of the pass; and what refuses a listen under a listed grant, which the app asks at each
  // such listen. The second is given only where the pass has the question to ask: without it no grant is listed, as
  // the streams come.
  streams.setPass({
    passed: () => ({
      answered: iso(answeredAt), unanswered_since: iso(unansweredSince),
      ...(askGrants ? { grants: { answered: iso(grantsAnsweredAt), unanswered_since: iso(grantsUnansweredSince) } } : {}),
    }),
    ...(askGrants ? { listed: listedNow } : {}),
  });

  /** The second question, asked of the grants held streams name that are not yet known as listed: what it was told, and how it went. */
  const grantsQuestion = async (): Promise<{ requests: number; answered: number; why: string; listed: string[]; known: string[] }> => {
    for (const [grant, until] of listedUntil) if (until <= now()) listedUntil.delete(grant);
    // A grant already known as listed is not asked of again. No stream is held under one as the app refuses its
    // listens; were one held all the same, it is ended with those the answer lists.
    const [known, toAsk] = [[] as string[], [] as string[]];
    for (const grant of streams.grants()) (listedNow(grant) ? known : toAsk).push(grant);
    // No grant to ask of. With no time without an answer open nothing is asked. With one open, a question of no
    // grant is, which the route answers with none: so that time ends when the authorization server answers again,
    // and not whenever a stream next names a grant.
    if (toAsk.length === 0 && grantsUnansweredSince === null) return { requests: 0, answered: 0, why: "", listed: [], known };
    const requests: string[][] = toAsk.length === 0 ? [[]] : [];
    for (let at = 0; at < toAsk.length; at += grantsARequest) requests.push(toAsk.slice(at, at + grantsARequest));
    const listed: string[] = [];
    let [answered, why] = [0, ""];
    for (const asked of requests) {
      let [status, thrown]: [number | null, unknown] = [null, undefined];
      let told: boolean[] | null = null;
      try {
        const answer = await askGrants!(asked, { signal: AbortSignal.timeout(deadlineMs) });
        status = answer.status;
        if (status === 200) told = listedOf(asked, answer.body);
      } catch (err) {
        thrown = err;
      }
      if (told === null) {
        // The first cause is the one said: a time with no answer is one line.
        why ||= noGrantsAnswerOf(status, thrown, deadlineMs);
        continue;
      }
      answered++;
      for (const [i, is] of told.entries()) if (is) listed.push(asked[i]);
    }
    return { requests: requests.length, answered, why, listed, known };
  };

  const once = async (): Promise<PassResult> => {
    const nothing: PassResult = { asked: 0, answered: 0, ended: 0, ...(askGrants ? { grants: { asked: 0, answered: 0 } } : {}) };
    if (stopped()) return nothing;
    const madeAt = now();
    // Streams held under a token that named no grant: no grant's end reaches them. Said once for as long as any is
    // held, where this server has the second question to ask.
    const ungranted = askGrants ? streams.ungranted() : 0;
    if (ungranted > 0 && !ungrantedSaid) warn(`listen pass: ${ungranted} listen stream${ungranted === 1 ? "" : "s"} held under a token that names no grant, as an authorization server built before SMD-4493's claim issues (rebuild \`auth\`, where it is still such a build): no grant's end reaches ${ungranted === 1 ? "it" : "them"}; each is ended once its token has lapsed, where a token that names a grant has been traded since it was opened, and until then an operator's order can end one`, { state: "ungranted", streams: ungranted });
    ungrantedSaid = ungranted > 0;
    // The second question is sent beside the first: neither is held back for the other's answer or its deadline.
    // The pass's ends wait on both.
    const grantsAsked = askGrants ? grantsQuestion() : null;
    // Awaited below, after the first question. A pass that throws before then leaves this one unawaited: what it
    // might throw is marked as seen here, so that no rejection goes unhandled, and is thrown below where it is awaited.
    grantsAsked?.catch(() => {});
    // Streams held for callers no digest was given for, by a REST core from before SMD-4493 or one that gave what is
    // none: the REST core cannot be asked of them, and none is ended as a revoked caller's or under an order. The
    // second question is asked of such a stream's grant all the same. Said once for as long as any is held.
    const unasked = streams.unasked();
    if (unasked > 0 && !unaskedSaid) warn(`listen pass: ${unasked} listen stream${unasked === 1 ? "" : "s"} held for a caller the REST core's whoami gave no digest for (a REST core from before SMD-4493 gives none): the REST core is not asked of them, and none is ended as a revoked caller's or under an operator's order`, { state: "unasked", streams: unasked });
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
    // Nothing to ask the REST core: no caller, and no outage open.
    const requests = noCaller ? (unansweredSince === null ? [] : [[NO_CALLER]]) : requestsOf(callers);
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
    const grants = grantsAsked === null ? null : await grantsAsked;
    const grantsDid = grants === null ? {} : { grants: { asked: grants.requests, answered: grants.answered } };
    // The stop's drain ended while the pass asked: nothing is ended, the streams being the stop's, and nothing is
    // said or kept of this pass, no other following it.
    if (stopped()) return { asked: requests.length, answered, ended: 0, ...grantsDid };
    let ended = toEnd.length > 0 ? streams.end(toEnd) : 0;
    // The grants told as listed: each remembered first, so that the app refuses a listen under it from this turn,
    // one that is being opened as this runs among them; then their streams ended, after the revoked, whose streams
    // are theirs. What was ended for each grant told at this pass is kept for its line, below.
    const listedEnded: [grant: string, endedFor: number][] = [];
    if (grants !== null) {
      for (const grant of grants.listed) {
        listedUntil.delete(grant);
        listedUntil.set(grant, now() + LISTED_GRANT_REMEMBERED_MS);
      }
      for (const grant of listedUntil.keys()) {
        if (listedUntil.size <= grantsRemembered) break;
        listedUntil.delete(grant);
      }
      for (const grant of grants.known) ended += streams.endGrants([grant]);
      for (const grant of grants.listed) {
        const endedFor = streams.endGrants([grant]);
        ended += endedFor;
        listedEnded.push([grant, endedFor]);
      }
    }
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
    // The streams opened under a token that named no grant, whose token has lapsed, where a token that names a
    // grant has been traded since: last, what is left after every other end. Only where this server has the second
    // question, as their line is: the two come and go together.
    const traded = askGrants ? (deps.grantedAt?.() ?? null) : null;
    if (traded !== null) ended += streams.endUngranted(traded, now());
    // The line for each grant told as listed at this pass: the file's header has what it says, and why it names the
    // grant by its digest. The lines are written once every end of the pass is made, so that no end waits on a
    // line: a line that cannot be written leaves no stream held. The other way about, a pass that throws as it
    // makes a later end writes no line for the grants it was told of. Either needs a sink or an end that throws,
    // and none here does.
    for (const [grant, endedFor] of listedEnded) {
      warn(`listen pass: the authorization server lists grant ${grant} as ended: ${endedFor} listen stream${endedFor === 1 ? "" : "s"} ended for it`, { state: "grant_listed", grant, streams: endedFor });
    }
    // The second question's time with no answer: one line as it begins, with the first cause, and one as it ends.
    if (grants !== null && grants.requests > 0) {
      if (grants.answered > 0) grantsAnsweredAt = now();
      if (grants.answered === grants.requests) {
        if (grantsUnansweredSince !== null) {
          const afterS = Math.max(0, Math.round((now() - grantsUnansweredSince) / 1000));
          warn(`listen pass: the authorization server says again which grants have ended, ${afterS} s after it first did not`, { state: "grants_answered", after_s: afterS });
        }
        grantsUnansweredSince = null;
      } else if (grantsUnansweredSince === null) {
        grantsUnansweredSince = madeAt;
        warn(grants.answered === 0
          ? `listen pass: the authorization server did not say which grants have ended (${grants.why}): no listen stream is ended for its grant meanwhile, and it is asked again every ${everyS} s`
          : `listen pass: the authorization server did not say whether some grants have ended, in ${grants.requests - grants.answered} of its ${grants.requests} requests (${grants.why}): none of their listen streams is ended for its grant meanwhile, and it is asked again every ${everyS} s`,
          { state: "grants_unanswered", cause: grants.why, requests: grants.requests, unanswered: grants.requests - grants.answered });
      }
    }
    // Nothing was asked of the REST core: nothing of its answers to keep or to say.
    if (requests.length === 0) return { asked: 0, answered: 0, ended, ...grantsDid };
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
        ? `listen pass: the REST core did not say which callers stand (${why}): no listen stream is ended as a revoked caller's or under an operator's order meanwhile, and it is asked again every ${everyS} s`
        : `listen pass: the REST core did not say whether some callers stand, in ${requests.length - answered} of its ${requests.length} requests (${why}): none of their listen streams is ended as a revoked caller's or under an operator's order meanwhile, and it is asked again every ${everyS} s`,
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
    return { asked: requests.length, answered, ended, ...grantsDid };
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
    asksGrants: Boolean(askGrants),
    grantsUnansweredS: () => (grantsUnansweredSince === null || streams.grants().length === 0 ? 0 : Math.max(0, (now() - grantsUnansweredSince) / 1000)),
  };
}
