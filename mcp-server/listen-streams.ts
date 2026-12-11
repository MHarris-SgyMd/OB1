// The 2026-07-28 listen streams this server holds (SMD-4347, docs/mcp-listen-streams.md): whether it holds them at
// all, how many, what the entry's stop needs of them, and, since SMD-4493, whose they are and what ends one caller's,
// one name's, one grant's, or those opened under a token that named no grant.
//
// A client opens `subscriptions/listen`, a POST whose answer is a stream that stays open. This server sends no
// notification on it. Holding it is the point: a restart of this server ends the stream, and a client that sees its
// stream end asks for it again and lists its tools again.

/**
 * Whether this server holds a listen stream open. It then declares `tools.listChanged: true` on 2026-07-28, and a
 * client told so opens one; told `false`, it opens none (Claude Code, measured).
 *
 * `false` until the stop, the stream's record and the caps have landed and been run against a real client (PR 2b).
 * One word, in a module of its own, and read by the entry alone: no setting turns it on. The suite's own apps are
 * given `createListenStreams(true, …)`, and its spawned entry is started with this module swapped for one that says
 * `true` (test-listen-on.ts, a preload).
 */
export const HOLD_LISTEN_STREAMS = false;

/**
 * The most streams this server holds at once, counted by the route with the bound below. The SDK's own bound for
 * the whole server, 1,024 as it comes, is set to this too: what a stream the route's count has lost would run into.
 */
export const LISTEN_STREAMS_MAX = 256;

/**
 * The most it holds under one caller's name. One name is every session of one key, so this counts sessions, not
 * clients; the SDK has no such bound, and one caller could fill the server's (prototyped: 1,024 in a fraction of a second).
 */
export const LISTEN_STREAMS_PER_CALLER = 32;

/** The listen streams of one app: its settings, and what the app says back to its entry. */
export interface ListenStreams {
  /** Whether a stream is held open at all. */
  readonly hold: boolean;
  /** The most held at once. */
  readonly max: number;
  /** The most held under one caller's name. */
  readonly perCaller: number;
  /** How many are open now: kept by the app. */
  count: number;
  /**
   * Ends every open stream with the SDK's closing frame: the app's, for the entry's stop, which calls it after its
   * flush, or at its cut. It closes the SDK's handler with them, so no 2026-07-28 request is served after it.
   */
  close: () => Promise<void>;
  /**
   * Records the end of every stream still open, as ended by the stop (SMD-4459): the app's, for the entry's stop,
   * which calls it as its drain ends. That is before its flush, so the records are sent, where the streams themselves
   * are closed after it; each is counted until then, and its close records nothing more.
   */
  stopped: () => void;
  /**
   * How many streams are held whose end is not yet said: the app's. At rest it is `count` until the stop's word and
   * 0 after it (a listen being opened has its place before it is held), and a suite holds it there, so that a stream
   * whose end was said is not kept (SMD-4459, review pass 2).
   */
  unsaid: () => number;
  /**
   * The callers whose streams are held, each by its name and the digest the REST core's whoami gave for it, once
   * each: the app's (SMD-4493). What is asked of the REST core, to learn whether each still stands. A stream whose
   * caller came with no digest, from a REST core older than SMD-4493, or with what is none, is not among them:
   * the REST core cannot be asked of it. A caller is among them until its stream is closed, the stop's own word for it said
   * or not.
   */
  held: () => { name: string; digest: string }[];
  /**
   * Ends the streams held under these callers, each by its name and digest both, and says how many: the app's. Each
   * has its place given back and its end recorded as `revoked`, once; then it is sent a closing frame, written as
   * the SDK writes its own, and ended. Nothing is ended once the stop's drain has ended: those streams are the
   * stop's. It throws nothing, where a stream ends of itself in the same moment too.
   */
  end: (callers: readonly { name: string; digest: string }[]) => number;
  /**
   * Ends the streams held under each of these names that were opened before the time given with it, and says how
   * many: the app's, for an operator's order (SMD-4493, decision 4). By the whole name and whatever the digest, a
   * stream held with none among them: an order names a name. `before` is in milliseconds by `Date.now()`, the clock
   * a stream's opening is kept by. Each is ended as `end` ends one, and recorded `ordered`. Nothing is ended once
   * the stop's drain has ended, and it throws nothing.
   */
  endOrdered: (orders: readonly { name: string; before: number }[]) => number;
  /**
   * How many streams are held for callers that `held` does not list, no digest having been given for them: the
   * app's. The pass cannot ask the REST core of them, and says so in a line.
   */
  unasked: () => number;
  /**
   * The grants that held streams name, once each: the app's (SMD-4493, decision 5). A token caller's stream names
   * the grant its token named as the stream was opened, by the digest the authorization server lists an ended grant
   * under, and keeps it for its whole life. What the pass asks that server of, to learn whether each has ended
   * (listen-pass.ts). A key caller's stream names none, and neither does one opened under a token that named
   * none (`ungranted`). A grant is among them until its last stream is closed or ended alone, the stop's own word
   * for it said or not: a grant whose streams `endGrants` has just ended is among them no longer.
   */
  grants: () => string[];
  /**
   * Ends the streams held under these grants, and says how many: the app's. By the grant alone, whatever the name
   * and the digest: one grant is one row on the authorization server's page of grants, and every sign-in that shares
   * it. Each is ended as `end` ends one, and recorded `grant_ended`. Nothing is ended once the stop's drain has
   * ended, and it throws nothing.
   */
  endGrants: (grants: readonly string[]) => number;
  /**
   * How many streams are held for token callers whose token named no grant, as one from an authorization server
   * built before the claim names none: the app's. No grant's end reaches such a stream, for as long as it is held.
   */
  ungranted: () => number;
  /**
   * Ends the streams that `ungranted` counts whose token has lapsed by `now` and that were opened before `traded`,
   * and says how many: the app's, by the maintainer's answer of 2026-12-08 (SMD-4493, decision 5). `traded` is when
   * a token that names a grant was last traded, which says that the authorization server issues such tokens: a
   * stream opened before it under a token that named none is one whose client, asking again, comes with a token
   * that names its grant. A stream opened since is kept: against an authorization server that names no grant in any
   * token nothing is traded that names one, and nothing is ended. Both times are in milliseconds by `Date.now()`,
   * the clock a stream's opening is kept by; a token's lapse is the token's own word. Each is ended as `end` ends
   * one, and recorded `ungranted`. Nothing is ended once the stop's drain has ended, and it throws nothing.
   */
  endUngranted: (traded: number, now: number) => number;
  /**
   * Whether this server knows a grant as listed, ended at the authorization server: what refuses a listen under a
   * token that names it. Set by what asks that server, and by that alone: one set after it replaces it. As it comes,
   * no grant is listed, and no listen is refused for its grant. The app's route at `/mcp` asks it at every listen
   * under a token that names a grant, before a place is taken; and once more where that answer was no and the
   * handler has answered with a stream, in the turn the stream would be held. It asks plainly: it must answer at
   * once and throw nothing, as a read of this server's memory does.
   */
  listed: (grant: string) => boolean;
  /**
   * What keyed /health says of the pass (listen-pass.ts): when the REST core last answered a request of one, and
   * since when one has had a request with no answer. The pass's, set as it is made; null where no pass is, as in
   * an app that holds no stream.
   */
  passed: () => { answered: string | null; unanswered_since: string | null } | null;
}

/** An app's listen streams: the entry's with no argument, a suite's with what it tests. */
export function createListenStreams(hold: boolean = HOLD_LISTEN_STREAMS, max: number = LISTEN_STREAMS_MAX, perCaller: number = LISTEN_STREAMS_PER_CALLER): ListenStreams {
  return { hold, max, perCaller, count: 0, close: async () => {}, stopped: () => {}, unsaid: () => 0, held: () => [], end: () => 0, endOrdered: () => 0, unasked: () => 0, grants: () => [], endGrants: () => 0, ungranted: () => 0, endUngranted: () => 0, listed: () => false, passed: () => null };
}
