// The 2026-07-28 listen streams this server holds (SMD-4347, docs/mcp-listen-streams.md): whether it holds them at
// all, how many, what the entry's stop needs of them, and, since SMD-4493, whose they are and what ends one caller's,
// one name's, one grant's, or those opened under a token that named no grant.
//
// A client opens `subscriptions/listen`, a POST whose answer is a stream that stays open. This server sends no
// notification on it. Holding it is the point: a restart of this server ends the stream, and a client that sees its
// stream end asks for it again and lists its tools again.
//
// The streams' whole record is kept here (SMD-4729): their count, each caller's share, the streams held and the ends
// not yet said. The app's route at `/mcp` asks for a place for each stream, and holds the stream. Once made, the app
// gives the streams its handler's close, whether its stop's drain has ended, and its closing frame (`attach`). The
// pass gives what keyed /health says of the pass, and which grants are listed (`setPass`). The entry's stop closes
// the streams.

import { endListenStream, type ListenEnd } from "../server-portable/telemetry.ts";

/**
 * Whether this server holds a listen stream open. It then declares `tools.listChanged: true` on 2026-07-28, and a
 * client told so opens one; told `false`, it opens none (Claude Code, measured).
 *
 * `true` since SMD-4347's last pull request; `false` before it, while the stop, the stream's record, the caps and
 * what ends a stream alone were built and run against a real client. One word, in a module of its own, and read by
 * the entry alone: no setting turns it off. The suite's own apps are given `createListenStreams(true, …)` or
 * `(false, …)`, and where a row wants the entry holding none, its spawned entry is started with this module swapped
 * for one that says `false` (test-listen-on.ts, a preload, at the suite's word).
 */
export const HOLD_LISTEN_STREAMS = true;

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

/** How a stream is ended alone (SMD-4493): by `end`, `endOrdered`, `endGrants` or `endUngranted`. */
type EndedAlone = "revoked" | "ordered" | "grant_ended" | "ungranted";

/**
 * What a held stream keeps of its request, so that it can be ended alone (SMD-4493). Plain values and the stream's
 * own controller only: `holdStream` says why.
 */
export interface HeldAlone {
  /** whoami's digest for its caller, which with the name says whose it is. It is said in no line, no span and no answer. */
  digest: string | undefined;
  /**
   * The grant the caller's token named as the stream was opened (decision 5), kept as the digest is: the stream
   * belongs to it for its whole life, whatever token its client holds later. Nothing here says it, in a line, a span
   * or an answer; the pass alone names a grant, in its line for one told as listed.
   */
  grant: string | undefined;
  /** When a token caller's token lapses, by the token's own word. It is absent for a key caller. */
  lapses: number | undefined;
  /**
   * The listen request's own id, for its closing frame. The frame is made from it only as the stream is ended
   * alone: it writes the id twice, escaped, so made at the start it would keep twice the id or more for the
   * stream's whole life (review pass 1).
   */
  id: string | number | null;
  /** The controller that writes that frame and ends the stream. */
  out: TransformStreamDefaultController<Uint8Array>;
}

/**
 * What keyed /health says of the pass (listen-pass.ts), typed here because `ListenView`, `setPass` and `passed`
 * carry it and this module imports nothing of the pass. `answered` is when the REST core last answered a request
 * of one; `unanswered_since` is when the pass was made that first had a request with no answer, until a pass is
 * answered whole. Through a time with no stream held the pass goes on asking, of no caller, so it stands only while
 * the REST core does not answer.
 *
 * `grants` says the same of the second question, to the authorization server, and is there only where the pass
 * has that question to ask, which is where this server trades OAuth tokens (SMD-5037): `answered`, when a request
 * of it was last answered; and `unanswered_since`, when the pass was made that first had such a request with no
 * answer, until every request of one pass is answered. Through a time with no stream that names a grant the pass
 * goes on asking, a question of no grant, so that too stands only while the authorization server does not answer.
 * A pass with no grant to ask of and no such time open asks nothing, and leaves both as they were.
 */
export type PassSeen = { answered: string | null; unanswered_since: string | null; grants?: { answered: string | null; unanswered_since: string | null } };

/** What keyed /health says of the listen streams (SMD-4458): `view`. */
export interface ListenView {
  open: number;
  max: number;
  perCaller: number;
  callers: { name: string; open: number }[];
  pass: PassSeen | null;
}

/** The listen streams of one app: its settings, its record of the streams held, and what ends them. */
export interface ListenStreams {
  /** Whether a stream is held open at all. */
  readonly hold: boolean;
  /** The most held at once. */
  readonly max: number;
  /** The most held under one caller's name. */
  readonly perCaller: number;
  /** How many are open now: a place taken and not yet given back. */
  readonly count: number;
  /**
   * A place for one more stream under this caller's name, to be given back once; or which bound refused it. The
   * route asks for it before the handler is asked, and gives it back however the stream ends.
   */
  place: (caller: string) => { release: () => void } | { full: "server" | "caller" };
  /**
   * A stream held open from now, under the place `release` gives back: what its ends call. Each gives the place
   * back and records the stream's end, once, with how it ended and how long it was held (telemetry.ts's
   * endListenStream): `client` for its request's abort or its reader's leaving, and `server` for the stream's own
   * end, which is the stop's where the stop's drain has ended. The stop's own word comes first as a rule: as its
   * drain ends it has each stream still open recorded (`stopped`), the place kept until the stream is really
   * closed, since the stop counts the streams by their places; that close then records nothing.
   * `alone` is what a stream is ended alone by (SMD-4493): its caller's digest, which with the name says whose it
   * is; its listen request's id, for the closing frame; and the controller that writes that frame and ends the
   * stream. A stream so ended is recorded `revoked`, `ordered` where an operator's order ended it, `grant_ended`
   * where its grant's end did (`alone.grant`, the grant its caller's token named), or `ungranted` where its token
   * named none and has lapsed (`alone.lapses`, when a token caller's token lapses: absent for a key caller), and
   * what follows of its end records nothing either.
   * A stream is in the set of ends not yet said until its end is said, and an end is said only by taking it out: one
   * thing says each end once and keeps the set to the streams still open (review pass 1 of SMD-4459: a flag said it
   * once and a line of its own took the stream out of the set, which no row held; without that line an entry kept
   * eight objects for every stream it had held). `unsaid` says the set's size, which a row holds to the streams open
   * (SMD-4459's review pass 2: the flag put back beside the set passed every row, the set never emptied).
   * Handed plain values and the stream's own controller, and made here: a function made in the route would keep that
   * request's scope, its body with it, for as long as the stream is held (SMD-4347: 30 streams opened with 3 MiB
   * bodies kept 90 MiB). Of the request it keeps the listen's id, a second copy beside the SDK's, and the grant its
   * caller's token named, with that token's lapse (SMD-4493).
   */
  holdStream: (release: () => void, agent: string, trace: string | undefined, alone: HeldAlone) => { client: () => void; server: () => void };
  /**
   * What keyed /health says of the listen streams (SMD-4458): how many are open, the two bounds a refusal is read
   * against, and each caller's share, the most first. It is shown to whoever may read the record, and a caller's
   * name is its key's, or for a token its subject and client together. With them, the pass's `passed`.
   */
  view: () => ListenView;
  /**
   * What the app gives its streams as it is made: its handler's close, which `close` calls; whether the stop's
   * drain has ended, after which no stream is ended alone and a stream's own end is recorded as the stop's; and a
   * listen's closing frame, written as the SDK writes its own (app.ts), for a stream ended alone. Until it is
   * given, `close` closes nothing, the drain has not ended and no frame is written: no stream is held without the
   * app. One registry is one app's: given again, each replaces what was given before.
   */
  attach: (app: { close: () => Promise<void>; drainEnded: () => boolean; closingFrame: (id: string | number | null) => Uint8Array }) => void;
  /**
   * What the pass gives its streams as it is made (listen-pass.ts): `passed`, which keyed /health reads, and, where
   * the pass asks the authorization server, `listed`. Each one given replaces the one given before; a `listed` left
   * out keeps the one before.
   */
  setPass: (pass: { passed: () => PassSeen; listed?: (grant: string) => boolean }) => void;
  /**
   * Ends every open stream with the SDK's closing frame: for the entry's stop, which calls it after its flush, or at
   * its cut. It closes the SDK's handler with them, so no 2026-07-28 request is served after it.
   */
  close: () => Promise<void>;
  /**
   * Records the end of every stream still open, as ended by the stop (SMD-4459): for the entry's stop, which calls
   * it as its drain ends. That is before its flush, so the records are sent, where the streams themselves are closed
   * after it; each is counted until then, and its close records nothing more.
   */
  stopped: () => void;
  /**
   * How many streams are held whose end is not yet said. At rest it is `count` until the stop's word and 0 after it
   * (a listen being opened has its place before it is held), and a suite holds it there, so that a stream whose end
   * was said is not kept (SMD-4459, review pass 2).
   */
  unsaid: () => number;
  /**
   * The callers whose streams are held, each by its name and the digest the REST core's whoami gave for it, once
   * each (SMD-4493). What is asked of the REST core, to learn whether each still stands. A stream whose caller came
   * with no digest, from a REST core older than SMD-4493, or with what is none, is not among them: the REST core
   * cannot be asked of it. A caller is among them until its stream is closed, the stop's own word for it said or not.
   */
  held: () => { name: string; digest: string }[];
  /**
   * Ends the streams held under these callers, each by its name and digest both, and says how many. Each has its
   * place given back and its end recorded as `revoked`, once; then it is sent a closing frame, written as the SDK
   * writes its own, and ended. Nothing is ended once the stop's drain has ended: those streams are the stop's. It
   * throws nothing, where a stream ends of itself in the same moment too.
   */
  end: (callers: readonly { name: string; digest: string }[]) => number;
  /**
   * Ends the streams held under each of these names that were opened before the time given with it, and says how
   * many: for an operator's order (SMD-4493, decision 4). By the whole name and whatever the digest, a stream held
   * with none among them: an order names a name. `before` is in milliseconds by `Date.now()`, the clock a stream's
   * opening is kept by. Each is ended as `end` ends one, and recorded `ordered`. Nothing is ended once the stop's
   * drain has ended, and it throws nothing.
   */
  endOrdered: (orders: readonly { name: string; before: number }[]) => number;
  /**
   * How many streams are held for callers that `held` does not list, no digest having been given for them. The pass
   * cannot ask the REST core of them, and says so in a line.
   */
  unasked: () => number;
  /**
   * The grants that held streams name, once each (SMD-4493, decision 5). A token caller's stream names the grant its
   * token named as the stream was opened, by the digest the authorization server lists an ended grant under, and
   * keeps it for its whole life. What the pass asks that server of, to learn whether each has ended
   * (listen-pass.ts). A key caller's stream names none, and neither does one opened under a token that named
   * none (`ungranted`). A grant is among them until its last stream is closed or ended alone, the stop's own word
   * for it said or not: a grant whose streams `endGrants` has just ended is among them no longer.
   */
  grants: () => string[];
  /**
   * How many held streams name a grant (SMD-5037): the streams a grant's end can reach, and so the ones kept while
   * the pass's second question has no answer. Each stream, not each grant: two streams of one grant are two. One
   * held under a grant already known as listed counts until the pass ends it. A key caller's stream, and one opened
   * under a token that named no grant, do not. What the entry's count of them reads.
   */
  granted: () => number;
  /**
   * Ends the streams held under these grants, and says how many. By the grant alone, whatever the name and the
   * digest: one grant is one row on the authorization server's page of grants, and every sign-in that shares it.
   * Each is ended as `end` ends one, and recorded `grant_ended`. Nothing is ended once the stop's drain has ended,
   * and it throws nothing.
   */
  endGrants: (grants: readonly string[]) => number;
  /**
   * How many streams are held for token callers whose token named no grant, as one from an authorization server
   * built before the claim names none. No grant's end reaches such a stream, for as long as it is held.
   */
  ungranted: () => number;
  /**
   * Ends the streams that `ungranted` counts whose token has lapsed by `now` and that were opened before `traded`,
   * and says how many, by the maintainer's answer of 2026-12-08 (SMD-4493, decision 5). `traded` is when a token
   * that names a grant was last traded, which says that the authorization server issues such tokens: a stream opened
   * before it under a token that named none is one whose client, asking again, comes with a token that names its
   * grant. A stream opened since is kept: against an authorization server that names no grant in any token nothing
   * is traded that names one, and nothing is ended. Both times are in milliseconds by `Date.now()`, the clock a
   * stream's opening is kept by; a token's lapse is the token's own word. Each is ended as `end` ends one, and
   * recorded `ungranted`. Nothing is ended once the stop's drain has ended, and it throws nothing.
   */
  endUngranted: (traded: number, now: number) => number;
  /**
   * Whether this server knows a grant as listed, ended at the authorization server: what refuses a listen under a
   * token that names it. Given by what asks that server (`setPass`); a suite that sets this field itself replaces
   * what was given, for as long as it is set. As it comes, no grant is listed, and no listen is refused for its
   * grant. The app's route at `/mcp` asks it at every listen under a token that names a grant, before a place is
   * taken; and once more where that answer was no and the handler has answered with a stream, in the turn the
   * stream would be held. It asks plainly: it must answer at once and throw nothing, as a read of this server's
   * memory does.
   */
  listed: (grant: string) => boolean;
  /**
   * What keyed /health says of the pass (listen-pass.ts): when the REST core last answered a request of one, and
   * since when one has had a request with no answer; and the same of its second question, where it has one. The
   * pass's, given as it is made (`setPass`); null where no pass is, as in an app that holds no stream.
   */
  passed: () => PassSeen | null;
}

/** One stream held open: its caller, what it is ended alone by, and what ends it so. */
type HeldStream = { name: string; digest: string | undefined; grant: string | undefined; ungranted: boolean; lapses: number | undefined; opened: number; end: (kind: EndedAlone) => void };

/**
 * An app's listen streams: the entry's with no argument, a suite's with what it tests. One registry is one app's:
 * the record is kept here, not by the app. Its functions read the record and the settings given here, not the
 * object's fields, save that `view` asks the object's `passed`. So a copy made by spreading it (as the suite's
 * stubs for the pass are) shares this record and these bounds, and its own `count` is the count as it was copied.
 * Give an app the registry itself.
 */
export function createListenStreams(hold: boolean = HOLD_LISTEN_STREAMS, max: number = LISTEN_STREAMS_MAX, perCaller: number = LISTEN_STREAMS_PER_CALLER): ListenStreams {
  let count = 0;
  /** How many are open under each caller's name. The SDK bounds the streams of the whole server and nothing else, so one caller could take every place. */
  const listening = new Map<string, number>();
  /** The streams held open whose end is not yet said, each by what says it (SMD-4459). */
  const unsaid = new Set<(end: ListenEnd) => void>();
  /**
   * The streams held open, each with its caller and what ends it alone (SMD-4493). The SDK writes their closing
   * frames only as it closes them all (`close`); one alone is ended by its body's cancel, with none. So a held
   * stream's body is read through a stream this server can write a frame to and end (app.ts's tapped); ending that
   * one cancels the SDK's, as a client's leaving does (a row counts the SDK's side). The digest is whoami's for the
   * caller: past the request, whose Standing has it, it is kept here alone. A stream's opening is kept by the clock
   * that tells the time of day (SMD-4493, decision 4): an order's age is counted on the database's such clock, and the
   * pass sets the two beside each other. `ungranted` marks a token caller's stream whose token named none, which no
   * grant's end can reach: the pass ends such a stream once its token has lapsed (`endUngranted`).
   */
  const heldStreams = new Set<HeldStream>();
  let closeHandler: () => Promise<void> = async () => {};
  let closingFrame: (id: string | number | null) => Uint8Array = () => new Uint8Array(0);
  let drainEnded: () => boolean = () => false;
  let passed: ListenStreams["passed"] = () => null;
  let listed: ListenStreams["listed"] = () => false;
  /**
   * Ends each held stream `which` picks, recorded as `kind`, and says how many. Once the stop's drain has ended the
   * streams are the stop's: it has said their ends, and closes them itself. Its cut never comes before that
   * (shutdown.ts tells the drain's end first), so this is the one gate.
   */
  const endWhere = (which: (s: HeldStream) => boolean, kind: EndedAlone): number => {
    if (drainEnded()) return 0;
    let ended = 0;
    for (const s of [...heldStreams]) {
      if (!which(s)) continue;
      s.end(kind);
      ended++;
    }
    return ended;
  };
  const streams: ListenStreams = {
    hold,
    max,
    perCaller,
    get count() {
      return count;
    },
    place: (caller) => {
      if (count >= max) return { full: "server" };
      const mine = listening.get(caller) ?? 0;
      if (mine >= perCaller) return { full: "caller" };
      count++;
      listening.set(caller, mine + 1);
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          count--;
          const left = (listening.get(caller) ?? 1) - 1;
          if (left > 0) listening.set(caller, left);
          else listening.delete(caller);
        },
      };
    },
    holdStream: (release, agent, trace, alone) => {
      const from = performance.now();
      const say = (end: ListenEnd) => {
        if (unsaid.delete(say)) endListenStream({ agent, end, heldMs: performance.now() - from, trace });
      };
      unsaid.add(say);
      const ended = (end: ListenEnd) => {
        release();
        say(end);
        heldStreams.delete(mine);
      };
      const mine: HeldStream = {
        name: agent,
        digest: alone.digest,
        grant: alone.grant,
        ungranted: alone.lapses !== undefined && alone.grant === undefined,
        lapses: alone.lapses,
        opened: Date.now(),
        // The place given back and the end said first, as the stop says its own before it closes a stream; then the
        // frame and the stream's end, which cancels the SDK's side of it: that side writes no frame of its own.
        end: (kind) => {
          ended(kind);
          try {
            alone.out.enqueue(closingFrame(alone.id));
            alone.out.terminate();
          } catch {
            // Its reader has left, or it has ended, in this same moment: there is no one to write to.
          }
        },
      };
      heldStreams.add(mine);
      return { client: () => ended("client"), server: () => ended(drainEnded() ? "stop" : "server") };
    },
    view: () => ({
      open: count,
      max,
      perCaller,
      callers: [...listening].map(([name, open]) => ({ name, open })).sort((a, b) => b.open - a.open || (a.name < b.name ? -1 : 1)),
      // The pass that asks whether each caller still stands (SMD-4493): when a request of one was last answered, and
      // since when one has had none; and, under `grants`, the same of its question to the authorization server (SMD-5037).
      pass: streams.passed(),
    }),
    attach: (app) => {
      closeHandler = app.close;
      closingFrame = app.closingFrame;
      drainEnded = app.drainEnded;
    },
    setPass: (pass) => {
      passed = pass.passed;
      if (pass.listed) listed = pass.listed;
    },
    close: () => closeHandler(),
    stopped: () => {
      for (const say of [...unsaid]) say("stop");
    },
    unsaid: () => unsaid.size,
    held: () => {
      const callers = new Map<string, { name: string; digest: string }>();
      for (const s of heldStreams) if (s.digest !== undefined) callers.set(`${s.digest} ${s.name}`, { name: s.name, digest: s.digest });
      return [...callers.values()];
    },
    end: (callers) => endWhere((s) => s.digest !== undefined && callers.some((c) => c.name === s.name && c.digest === s.digest), "revoked"),
    endOrdered: (orders) => endWhere((s) => orders.some((o) => o.name === s.name && s.opened < o.before), "ordered"),
    unasked: () => {
      let unasked = 0;
      for (const s of heldStreams) if (s.digest === undefined) unasked++;
      return unasked;
    },
    grants: () => {
      const grants = new Set<string>();
      for (const s of heldStreams) if (s.grant !== undefined) grants.add(s.grant);
      return [...grants];
    },
    granted: () => [...heldStreams].filter((s) => s.grant !== undefined).length,
    endGrants: (grants) => endWhere((s) => s.grant !== undefined && grants.includes(s.grant), "grant_ended"),
    ungranted: () => {
      let ungranted = 0;
      for (const s of heldStreams) if (s.ungranted) ungranted++;
      return ungranted;
    },
    endUngranted: (traded, now) => endWhere((s) => s.ungranted && s.lapses !== undefined && !(s.lapses > now) && !(s.opened >= traded), "ungranted"),
    listed: (grant) => listed(grant),
    passed: () => passed(),
  };
  return streams;
}
