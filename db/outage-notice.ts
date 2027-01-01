/**
 * outage-notice.ts — the coordinator's word to the operator that a pass has
 * waited on its model server or decision tier for longer than a set time, and
 * its word that the pass is back (SMD-5704, work item 4).
 *
 * Why. On 2026-12-28 the canary's decision tier could not start after the Mac
 * restarted, and consolidation waited on it for about 85 minutes. The wait was
 * in plain sight (the sleep scheduler's row said "waiting for the provider at
 * a pass's start", and so did brain_info and preflight) and raised nowhere:
 * every container read healthy, and it was found by chance. A waiting pass
 * says so in its heartbeat row and has no way to tell anyone.
 *
 * The channel, decided with the maintainer on 2026-12-30: an open item in the
 * brain, which the agenda shows and which needs nothing of the host. A host
 * job that turns the item into a macOS notification is the pull request after
 * this one. Declined: the item alone, and a notification alone.
 *
 * What it reads. Every heartbeat row (NOTICE_ROWS at most: a brain that holds
 * more has the rest unread, and the watch says so), once each `everyS`, through
 * brain-info.ts's parser. A row neither stale nor ended whose `waiting` or
 * `waitingMidPass` names a pass is a pass waiting now. The row says that a
 * pass waits, not on which of the two, so the item names both. Re-embed on
 * the sleep scheduler's row is not read as waiting: the scheduler holds no
 * period open for it, sets it down (at once where its endpoint is down, after
 * two minutes at most where it suspects a thought) and holds it out until a
 * later rescan, which its row and preflight say, so its wait is never an
 * outage's and never keeps one open.
 *
 * The clock. Waiting time is counted between two reads in a row that both saw
 * a wait, so a wait seen once counts nothing, and one pause shorter than the
 * set time opens no item. The count is the outage's, not one wait's: waits of
 * one pass or several add up until the outage is over (Back, below). It is
 * held in ob1_config (`outage-notice`) with the item's id, read and written
 * under the row's lock in one transaction with the item's own write: a
 * coordinator restarted mid-outage goes on from the count, and two
 * coordinators beside each other share one count and one item, each read
 * counting from the last whoever made it. The time between two reads counts
 * as two periods at most, so the time a coordinator was not running is not
 * counted as waiting. A read that finds no outage in hand and no pass waiting
 * takes no lock and writes nothing. What is counted is the pass's own wait,
 * not its provider's outage: a waiting pass asks again at growing pauses,
 * five minutes apart at most, so it can wait that much longer than the
 * provider was out.
 *
 * Back. A pass that runs is not a thing a read a minute apart can count on
 * seeing: on a quiet brain the sleep scheduler's periods last seconds. So the
 * passes say it. A heartbeat row carries `answered`, by pass: the time that
 * pass's provider last answered a probe and refused nothing — at a start
 * whose first probe it answered, or as a wait ended on its answer
 * (pass-stamp.ts). A wait a stop, a wake or a set-down ended marks nothing,
 * and neither does a provider back with a refusal (a key revoked, a model
 * unserved): the pass still does not run. At each sighting of a wait the
 * count keeps the row's mark for that pass, and the pass is back when the row
 * shows another. Marks are compared for change, never for order, so the two
 * clocks need not agree. A scheduler or a follower started again writes its
 * own first mark only at a start its provider answers, so a restart alone is
 * not back, and neither is a pass the scheduler holds out: it holds one whose
 * start was refused, too. A pass once read back stays back until it is seen
 * waiting again, whatever its row shows later: a scheduler started again
 * writes a row with no mark. A row that is gone waits on nothing. The outage is
 * over once every pass that waited in it is back or gone, and none has been
 * seen waiting for CLEAR_S: longer than a follower's pauses for a 5xx (65 s),
 * so a provider that answers one probe and fails the next call is one outage,
 * not two.
 *
 * Once. One item for an outage, whatever passes wait in it and however long:
 * opened when the count comes within NOTICE_SLACK_S of the set time, closed
 * (set done, with the reason) when the outage is over. It is closed only
 * while it is still open and the coordinator's own: an item the operator
 * settled by hand is left as they set it, and no second one is opened for the
 * same outage. The close takes the item's own lock first, as every writer of
 * an item does (117's ob1_item_gate), and reads the status under it. A close
 * the database refuses or times out is asked again at each read, for
 * GIVE_UP_S from the first read that asked, then the item is left open and
 * that is said. A wait that opened no item is forgotten FORGET_S after it was
 * last seen. An outage whose passes never say they are back (a pass refused
 * for good, a worker of a release before these marks) is closed GIVE_UP_S
 * after its last sighting, saying so.
 *
 * Who. The item is opened and closed as `coordinator`, with a write scope.
 * The coordinator classifies no name: set_agent_kind is the operator's, so
 * the item stands at the kind the operator gave that name, and at none until
 * they do (`SELECT set_agent_kind('coordinator', 'agent')`). Nothing reads an
 * item's trust to decide whether it shows.
 *
 * Limits. A follower run by `OB1_PASSES=workers` writes no row while it waits
 * at its start (changes/349), so that wait is not seen here: the sleep
 * scheduler's start waits and the mid-pass waits are, re-embed's under the
 * scheduler excepted, so an outage of the embedding server alone opens no
 * item there. The scheduler's check of each pass at its own start marks
 * nothing (it has no row yet), so a scheduler started again once the provider
 * is mended says a pass back only when a period next starts it. A worker
 * killed while it waits, with no supervisor left to end its row, is read as
 * waiting until the row is stale: three of its intervals. With the setting at
 * 0 no watch runs, so an item open from before is left open. The role the
 * coordinator connects as needs the `items` grant group, and the `capture`
 * group's read of the registry, which a plain `migrate.ts --grant` gives and
 * `--groups worker` alone does not: without them the count is kept, no item
 * is opened, and that is said once an outage.
 */
import type { SQL } from "bun";
import { freshBeat, heartbeatKeyCarried, parseHeartbeats, SLEEP_PASSES, type WorkerHeartbeat } from "../server-portable/brain-info.ts";

/** The setting, in whole minutes; 0 opens no item. */
export const NOTICE_SETTING = "OB1_OUTAGE_NOTICE_MINUTES";
/** The set time where the setting is unset: decided with the maintainer on 2026-12-30. */
export const DEFAULT_NOTICE_MINUTES = 15;
/** The setting's bound: a day. */
export const MAX_NOTICE_MINUTES = 1440;
/** ob1_config's key for the count and the item. db/tier.ts's refresh removes it by this name, beside the heartbeat rows. */
export const NOTICE_KEY = "outage-notice";
/** The name the item is opened and closed under. */
export const NOTICE_ACTOR = "coordinator";
/** Seconds every pass that waited must have been back, none seen waiting, before the outage is over. */
export const CLEAR_S = 300;
/** Seconds after its last sighting that a wait which opened no item is forgotten. */
export const FORGET_S = 6 * 3600;
/**
 * Seconds after its last sighting that an outage whose passes never said they were back is closed all the same; and
 * seconds from its first ask that a refused close is asked again.
 */
export const GIVE_UP_S = 24 * 3600;
/** Each statement's bound and each lock's, in ms: the database may be what is down. */
export const NOTICE_STATEMENT_MS = 3000;
export const NOTICE_LOCK_MS = 1000;
/**
 * Seconds short of the set time at which it is met. The set time is a whole number of the reads' periods and a timer
 * fires some milliseconds early or late, so a count of 899.998 s would else wait a read more: on real processes four
 * items in ten opened a minute late.
 */
export const NOTICE_SLACK_S = 0.5;
/** The heartbeat rows one read takes: a brain holds a handful, and a read that met more says nothing of a row it did not take. */
export const NOTICE_ROWS = 500;

/**
 * The set time in seconds from the setting: whole minutes, 1 to a day, the
 * default where it is unset, and null for none (0). With a line to say where
 * it is 0, and where the value was not taken and the default stands. Pure.
 */
export function noticeSeconds(raw: string | undefined): { seconds: number | null; line?: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { seconds: DEFAULT_NOTICE_MINUTES * 60 };
  if (/^0+$/.test(v)) return { seconds: null, line: `coordinator: ${NOTICE_SETTING} is 0, so a pass waiting on its model server or decision tier opens no item` };
  if (/^[0-9]{1,4}$/.test(v) && Number(v) <= MAX_NOTICE_MINUTES) return { seconds: Number(v) * 60 };
  return { seconds: DEFAULT_NOTICE_MINUTES * 60, line: `coordinator: ${NOTICE_SETTING} is not whole minutes from 0 to ${MAX_NOTICE_MINUTES}, so the default stands: ${DEFAULT_NOTICE_MINUTES}` };
}

/** A pass waiting now: its name, where in the pass, the row that says so, and the row's mark of that pass's last answer. */
export type Waiter = { pass: string; at: "start" | "mid-pass"; key: string; answered: string | null };
/** A pass that waited in the outage in hand: its row, the row's mark for it at its last sighting waiting, and `back` once a read found it back. */
export type Waited = { pass: string; key: string; answered: string | null; back?: true };
/** What one read of the rows says: a pass waits, every pass that waited is back, or neither; and the outage's passes as this read leaves them, each found back kept so. */
export type Seen = { kind: "waiting"; waiters: Waiter[]; waited?: Waited[] } | { kind: "back" | "none"; waited?: Waited[] };

const answeredOf = (b: WorkerHeartbeat, pass: string): string | null => (b.answered as Record<string, string> | undefined)?.[pass] ?? null;

/**
 * What the heartbeat rows say now, for an outage in which `waited` passes
 * waited (none while no outage is in hand). `present` is every key the read
 * took, a row the parser left out among them, or null where the read met more
 * rows than it takes: a row is gone only where the read was whole and did not
 * hold its key. A pass is back when its row marks another answer for it than
 * it had waiting, or when its row is gone, and from then on until it is seen
 * waiting again: what a later row shows does not take that back. That is
 * noted at every read, one at which another pass still waits too: a row
 * written afresh before the other is back would else lose it. Pure.
 */
export function seen(beats: readonly WorkerHeartbeat[], waited: readonly Waited[], present: ReadonlySet<string> | null): Seen {
  const waiters: Waiter[] = [];
  for (const b of beats) {
    if (!freshBeat(b)) continue;
    // The scheduler's re-embed is set down and held out till a rescan, no period held open for it: its own row says so, and it is no wait here.
    const counted = (pass: string): boolean => !(b.worker === "sleep" && pass === "reembed");
    for (const pass of b.waiting ?? []) if (counted(pass)) waiters.push({ pass, at: "start", key: b.key, answered: answeredOf(b, pass) });
    for (const pass of b.waitingMidPass ?? []) if (counted(pass)) waiters.push({ pass, at: "mid-pass", key: b.key, answered: answeredOf(b, pass) });
  }
  const back = (w: Waited): boolean => {
    const b = beats.find((x) => x.key === w.key);
    if (b === undefined) return present !== null && !present.has(w.key);
    const answered = answeredOf(b, w.pass);
    return answered !== null && answered !== w.answered;
  };
  // A pass read back before keeps its `back` here whatever its row shows now: only a new sighting waiting takes it away (step).
  const read = waited.map((w): Waited => (back(w) ? { ...w, back: true } : w));
  if (waiters.length) return { kind: "waiting", waiters, waited: read };
  if (waited.length === 0) return { kind: "none" };
  return { kind: read.every((w) => w.back) ? "back" : "none", waited: read };
}

/** The count and the item, as ob1_config holds them. */
export type NoticeState = {
  v: 1;
  /** The last read's time. */
  at: string;
  /** What it saw. */
  last: Seen["kind"];
  /** Seconds of waiting counted in the outage in hand; `since` its first sighting and `lastWait` its last, null while none is. */
  waitedS: number;
  since: string | null;
  lastWait: string | null;
  /** The passes seen waiting in it, each with its row, the row's mark for it at its last sighting, and `back` once a read found it back. */
  waited: Waited[];
  /** The first read, with no wait seen since, that found every one of them back. */
  backSince: string | null;
  /** The item opened for it, and when: the time is for a reader of the row, and no rule here reads it. */
  item: string | null;
  opened: string | null;
  /** The first read that asked for the item's close and did not get it, with no wait seen since. */
  closeAsked: string | null;
};

/** No outage in hand, as of `at`. */
export const noOutage = (at: string, last: Seen["kind"] = "none"): NoticeState =>
  ({ v: 1, at, last, waitedS: 0, since: null, lastWait: null, waited: [], backSince: null, item: null, opened: null, closeAsked: null });

/** The passes of an outage, each once, in the order last seen waiting. */
export const passesOf = (waited: readonly Waited[]): string[] => [...new Set(waited.map((w) => w.pass))];

/** A time as the count writes it, and as a stamp does: nothing else is read as one (a hand-written "1" is a date to Date.parse). */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const instantOrNull = (v: unknown): string | null => (typeof v === "string" && INSTANT.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const short = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
/** At most a year of seconds: the count's own bound, so no stored number makes a text of its own. */
export const MAX_COUNTED_S = 366 * 86_400;
const seconds = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, MAX_COUNTED_S) : 0);
/** The passes one outage keeps: more than any brain has rows for. */
export const MAX_WAITED = 40;
/**
 * The passes the count holds, read as strictly as the heartbeat rows they came from (brain-info.ts's parseHeartbeats):
 * any role of the worker group can write ob1_config, the item's words are made of these names, and that group holds
 * no grant on items. So a pass is one of the scheduler's own names and a key one a heartbeat row may have; anything
 * else is left out, and its text goes nowhere.
 */
const waitedOf = (v: unknown): Waited[] => {
  if (!Array.isArray(v)) return [];
  const out: Waited[] = [];
  for (const x of v) {
    if (out.length >= MAX_WAITED) break;
    if (x === null || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    const pass = typeof r.pass === "string" && (SLEEP_PASSES as readonly string[]).includes(r.pass) ? r.pass : null;
    const key = typeof r.key === "string" && heartbeatKeyCarried(r.key) ? r.key : null;
    if (pass === null || key === null || out.some((w) => w.pass === pass && w.key === key)) continue;
    out.push({ pass, key, answered: short(r.answered, 40), ...(r.back === true ? { back: true as const } : {}) });
  }
  return out;
};

/** The stored value read back, anything not of the shape read as no outage in hand as of `now`. Pure. */
export function parseNotice(value: string | null | undefined, now: string): NoticeState {
  let v: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return noOutage(now);
    v = parsed as Record<string, unknown>;
  } catch {
    return noOutage(now);
  }
  const at = instantOrNull(v.at);
  if (v.v !== 1 || at === null) return noOutage(now);
  const since = instantOrNull(v.since);
  const last = v.last === "waiting" || v.last === "back" ? v.last : "none";
  if (since === null) return noOutage(at, last);
  const item = typeof v.item === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.item) ? v.item.toLowerCase() : null;
  return {
    v: 1, at, last, waitedS: seconds(v.waitedS), since, lastWait: instantOrNull(v.lastWait) ?? since, waited: waitedOf(v.waited),
    backSince: instantOrNull(v.backSince), item, opened: item === null ? null : instantOrNull(v.opened),
    closeAsked: item === null ? null : instantOrNull(v.closeAsked),
  };
}

/** What a read asks of the store beyond the count: an item opened with this text, or the item closed with this reason; `gaveUp` marks a close made with the outage's end not seen (giveUpReason). */
export type NoticeAction = { open: string } | { close: string; item: string; gaveUp?: true } | null;

const minutes = (s: number): string => {
  const m = Math.max(1, Math.round(s / 60));
  return m < 120 ? `${m} min` : `${Math.round(m / 6) / 10} h`;
};
const minuteOf = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const andList = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/** At most six names, each at most forty characters: a row's pass names are the scheduler's own, and short. */
const named = (xs: readonly string[]): string[] => xs.slice(0, 6).map((x) => (x.length > 40 ? `${x.slice(0, 39)}…` : x));

/** The item's text: at most 1000 characters, open_item's bound. The time is the outage's in all, not each pass's. Pure. */
export function openText(passes: readonly string[], waiters: readonly Pick<Waiter, "pass" | "at">[], waitedS: number, since: string): string {
  const now = waiters.length ? ` Waiting now: ${andList(waiters.slice(0, 6).map((w) => `${named([w.pass])[0]} (${w.at === "start" ? "at its start" : "mid-pass"})`))}.` : "";
  return `Outage: ${andList(named(passes))} seen waiting ${minutes(waitedS)} in all for the model server or the decision tier, first at ${minuteOf(since)}.${now}`
    + " A waiting pass does nothing until its provider answers. Preflight says which of the two does not answer and what to do; for the decision tier on a Mac, jev/h2o/install.sh --check."
    + " This item is closed by the coordinator once the pass is back.";
}

/** The reason the item is closed with once its passes wait no longer. Pure. */
export function closeReason(passes: readonly string[], waitedS: number, backSince: string): string {
  return `${andList(named(passes))} ${passes.length === 1 ? "waits" : "wait"} no longer since about ${minuteOf(backSince)} (the provider answered, or the pass's row is gone), after about ${minutes(waitedS)} seen waiting in all: closed by the coordinator.`;
}

/** The reason an item is closed with when its passes never said they were back. Pure. */
export function giveUpReason(passes: readonly string[], lastWait: string): string {
  return `${andList(named(passes))} ${passes.length === 1 ? "was" : "were"} last seen waiting at ${minuteOf(lastWait)}, and nothing has said ${passes.length === 1 ? "it is" : "they are"} back since: closed by the coordinator after a day, the outage's end not seen.`;
}

/**
 * One read: the state after it, and what it asks of the store. `noticeS` is
 * the set time and `everyS` the reads' period: the time between two reads
 * counts as two periods at most. Pure.
 */
export function step(state: NoticeState, saw: Seen, now: string, cfg: { noticeS: number; everyS: number }): { state: NoticeState; action: NoticeAction } {
  const since = (iso: string): number => (Date.parse(now) - Date.parse(iso)) / 1000;
  if (saw.kind === "waiting") {
    const dt = Math.max(0, Math.min(since(state.at), 2 * cfg.everyS));
    // Each waiter's mark as of now, over the one kept for it, back no longer; a pass that waited earlier and does not now
    // keeps its own, with what this read found of it: back, where its row shows another mark while the others wait.
    // Past the bound the oldest kept are dropped, never a pass waiting now.
    const waited = [...(saw.waited ?? state.waited).filter((w) => !saw.waiters.some((x) => x.pass === w.pass && x.key === w.key)), ...saw.waiters.map(({ pass, key, answered }) => ({ pass, key, answered }))]
      .filter((w, i, all) => all.findIndex((x) => x.pass === w.pass && x.key === w.key) === i)
      .slice(-MAX_WAITED);
    const waitedS = Math.min(MAX_COUNTED_S, state.waitedS + (state.last === "waiting" ? dt : 0));
    const first = state.since ?? now;
    const next: NoticeState = { ...state, at: now, last: "waiting", waitedS, since: first, lastWait: now, waited, backSince: null, closeAsked: null };
    return { state: next, action: next.item === null && waitedS >= cfg.noticeS - NOTICE_SLACK_S ? { open: openText(passesOf(waited), saw.waiters, waitedS, first) } : null };
  }
  if (state.since === null) return { state: noOutage(now, saw.kind), action: null };
  const passes = passesOf(state.waited);
  // The passes this read found back are kept so: seen's own list where it gave one.
  const waited = saw.waited ?? state.waited;
  if (saw.kind === "back") {
    const backSince = state.backSince ?? now;
    if (since(backSince) < CLEAR_S) return { state: { ...state, at: now, last: "back", waited, backSince }, action: null };
    return { state: noOutage(now, "back"), action: state.item === null ? null : { close: closeReason(passes, state.waitedS, backSince), item: state.item } };
  }
  // Neither: a wait that opened no item is forgotten in time, and one that did is closed after a day unseen.
  const unseenS = since(state.lastWait ?? state.since);
  if (state.item === null && unseenS > FORGET_S) return { state: noOutage(now), action: null };
  // The reason names only the passes never read back, since one read back did say so; all of them where that leaves none.
  const silent = passesOf(waited.filter((w) => !w.back));
  if (state.item !== null && unseenS > GIVE_UP_S) return { state: noOutage(now), action: { close: giveUpReason(silent.length ? silent : passes, state.lastWait ?? state.since), item: state.item, gaveUp: true } };
  return { state: { ...state, at: now, last: "none", waited, backSince: null }, action: null };
}

/** What one read did: for the coordinator's lines. `partial`: the brain held more heartbeat rows than a read takes, so a pass waiting among the rest was not seen. */
export type TickResult = (
  | { did: "counted"; state: NoticeState }
  | { did: "opened"; item: string; state: NoticeState }
  | { did: "closed"; item: string; outcome: string; state: NoticeState; gaveUp?: true }
  | { did: "not-opened"; why: string; state: NoticeState }
  | { did: "not-closed"; item: string; why: string; state: NoticeState }
) & { partial?: true };

type ItemAnswer = { outcome?: string; code?: string | null; message?: string | null; item?: { id?: string } | null };
/** A transaction's client, as tick uses one: a tagged statement, and a savepoint. */
type Tx = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) & { savepoint<T>(fn: (sp: Tx) => Promise<T>): Promise<T> };

/** Each statement and each lock of the transaction bounded, for the transaction alone. */
const bound = (tx: Tx) => tx`SELECT set_config('statement_timeout', ${String(NOTICE_STATEMENT_MS)}, true), set_config('lock_timeout', ${String(NOTICE_LOCK_MS)}, true)`;

/** The heartbeat rows, read whole where the brain holds at most NOTICE_ROWS: the parsed rows, and every key taken (null where there were more). */
async function rowsOf(tx: Tx): Promise<{ beats: WorkerHeartbeat[]; present: ReadonlySet<string> | null }> {
  const rows = (await tx`
    SELECT key, value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
           extract(epoch FROM now() - updated_at)::float8 AS age_s, count(*) OVER () AS total
      FROM ob1_config WHERE key LIKE 'heartbeat:%' ORDER BY key LIMIT ${NOTICE_ROWS}`) as { key: string; value: unknown; at: unknown; age_s: unknown; total: unknown }[];
  const whole = rows.length === 0 || Number(rows[0].total) <= rows.length;
  return { beats: parseHeartbeats(rows).heartbeats, present: whole ? new Set(rows.map((r) => r.key)) : null };
}

/**
 * One read against the database. With no outage in hand and no pass waiting
 * it is two reads in a transaction that takes no lock and writes nothing.
 * Otherwise a second transaction, under the count's row lock: the rows read,
 * the count moved, the item opened or closed, the count written. An item that
 * could not be opened (the role's grants) leaves the count written without
 * it, and one that could not be closed (a lock held, a statement's bound, a
 * refusal) leaves the outage in hand as this read saw it, with the time of
 * the first read that asked: the next read asks again, for GIVE_UP_S from
 * that time, and then the item is left open with no outage in hand.
 */
export async function tick(sql: SQL, cfg: { noticeS: number; everyS: number }): Promise<TickResult> {
  const idle = (await sql.begin(async (raw) => {
    const tx = raw as unknown as Tx;
    await bound(tx);
    const [r] = (await tx`SELECT (SELECT value FROM ob1_config WHERE key = ${NOTICE_KEY}) AS value,
                                 to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`) as { value: string | null; now: string }[];
    if (parseNotice(r.value, r.now).since !== null) return null;
    const { beats, present } = await rowsOf(tx);
    return seen(beats, [], present).kind === "waiting" ? null : { state: noOutage(r.now), partial: present === null };
  })) as { state: NoticeState; partial: boolean } | null;
  if (idle !== null) return { did: "counted", state: idle.state, ...(idle.partial ? { partial: true as const } : {}) };
  return (await sql.begin(async (raw) => {
    const tx = raw as unknown as Tx;
    await bound(tx);
    await tx`INSERT INTO ob1_config (key, value) VALUES (${NOTICE_KEY}, '{}') ON CONFLICT (key) DO NOTHING`;
    const [row] = (await tx`SELECT value, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now
                              FROM ob1_config WHERE key = ${NOTICE_KEY} FOR UPDATE`) as { value: string; now: string }[];
    const before = parseNotice(row.value, row.now);
    const { beats, present } = await rowsOf(tx);
    const saw = seen(beats, before.waited, present);
    const { state, action } = step(before, saw, row.now, cfg);
    const partial = present === null ? { partial: true as const } : {};
    const save = (s: NoticeState) => tx`UPDATE ob1_config SET value = ${JSON.stringify(s)}, updated_at = now() WHERE key = ${NOTICE_KEY}`;
    if (action === null) {
      await save(state);
      return { did: "counted", state, ...partial } satisfies TickResult;
    }
    const envelope = { name: NOTICE_ACTOR, scope: "write" };
    if ("open" in action) {
      // A savepoint: an item refused by the role's grants must not take the count's write with it.
      let opened: ItemAnswer | Error;
      try {
        opened = await tx.savepoint(async (sp) => {
          const [{ r }] = (await sp`SELECT open_item(${action.open}::text, NULL::text, NULL::text, NULL::uuid, NULL::text, false, ${envelope}::jsonb) AS r`) as { r: ItemAnswer }[];
          return r;
        });
      } catch (e) {
        opened = e as Error;
      }
      const id = opened instanceof Error ? undefined : opened.item?.id;
      if (opened instanceof Error || opened.outcome !== "opened" || typeof id !== "string") {
        await save(state);
        const why = opened instanceof Error ? opened.message.split("\n")[0] : `${opened.outcome ?? "no outcome"}${opened.code ? ` ${opened.code}` : ""}${opened.message ? `: ${opened.message}` : ""}`;
        return { did: "not-opened", why: why.slice(0, 300), state, ...partial } satisfies TickResult;
      }
      const withItem: NoticeState = { ...state, item: id.toLowerCase(), opened: row.now };
      await save(withItem);
      return { did: "opened", item: withItem.item as string, state: withItem, ...partial } satisfies TickResult;
    }
    // Closed while it is still open and the coordinator's own. One the operator settled by hand, one that is another's
    // (the count's row is the worker group's to write, items are not), or one that is gone is left: each leaves no
    // outage in hand. One the database would not close now (a lock held, a bound passed, a refusal) is asked again.
    // Said of this close whatever becomes of it: made, left, or given up in its turn.
    const gaveUp = "gaveUp" in action ? { gaveUp: true as const } : {};
    let outcome: string;
    let failed = false;
    try {
      outcome = await tx.savepoint(async (sp) => {
        // The item's own lock, which every writer of an item takes before its row (117's ob1_item_gate): the status
        // read under it is the one the close is made on, and no lock is taken out of the writers' order.
        await sp`SELECT ob1_item_lock(${action.item}::uuid)`;
        const [was] = (await sp`SELECT status, opened_by_name FROM open_items WHERE item_id = ${action.item}::uuid`) as { status: string; opened_by_name: string }[];
        if (!was) return "gone";
        if (was.opened_by_name !== NOTICE_ACTOR) return "left: not the coordinator's item";
        if (was.status !== "open") return `left ${was.status}`;
        const [{ r }] = (await sp`SELECT set_item_status(${action.item}::text, 'done'::text, ${action.close}::text, ${envelope}::jsonb) AS r`) as { r: ItemAnswer }[];
        if (r.outcome === "changed") return "changed";
        failed = true;
        return `${r.outcome ?? "no outcome"}${r.code ? ` ${r.code}` : ""}`;
      });
    } catch (e) {
      failed = true;
      outcome = (e as Error).message.split("\n")[0].slice(0, 200);
    }
    if (failed) {
      // Asked for a day and never made (a refusal that does not mend): the item is left open, said, and nothing is in
      // hand. The day is from the first read that asked, not from the outage's end: that may be a day old already.
      const asked = before.closeAsked ?? row.now;
      if ((Date.parse(row.now) - Date.parse(asked)) / 1000 > GIVE_UP_S) {
        await save(state);
        return { did: "closed", item: action.item, outcome: `left open, not closed in a day: ${outcome}`, state, ...gaveUp, ...partial } satisfies TickResult;
      }
      // The outage stays in hand, with what this read saw of it (no wait, so the next counts none from here, and each
      // pass found back): the next read finds it over again and asks again.
      const kept: NoticeState = { ...before, at: row.now, last: saw.kind, waited: saw.waited ?? before.waited, closeAsked: asked };
      await save(kept);
      return { did: "not-closed", item: action.item, why: outcome, state: kept, ...partial } satisfies TickResult;
    }
    await save(state);
    return { did: "closed", item: action.item, outcome, state, ...gaveUp, ...partial } satisfies TickResult;
  })) as TickResult;
}

/**
 * The watch the coordinator keeps: a read every `everyS`, never two at once,
 * each one's lines said through `err`. A failure is said once until a read
 * lands; a read that has not ended in `timeoutMs` (a database that holds the
 * connection and does not answer) is said once until a read lands, and no
 * further read starts until it ends; an item that could not be opened, or
 * closed, is said once an outage; a brain with more heartbeat rows than a read
 * takes is said once until a read is whole. The timer holds no process open.
 * `stop` ends it and waits for a read in hand, at most `timeoutMs`.
 */
export function watchOutages(o: { sql: SQL; noticeS: number; everyS: number; err: (line: string) => void; timeoutMs?: number; run?: typeof tick }): { stop(): Promise<void> } {
  const run = o.run ?? tick;
  const boundMs = o.timeoutMs ?? 10_000;
  let inHand: Promise<void> | null = null;
  let began = 0;
  let failing = false;
  let overdue = false;
  let unopened = false;
  let unclosed = false;
  let partial = false;
  const one = async (): Promise<void> => {
    try {
      const r = await run(o.sql, { noticeS: o.noticeS, everyS: o.everyS });
      failing = false;
      // A read landed: the next one the database holds is said afresh.
      overdue = false;
      // Said once until a read is whole again: a pass waiting on a row the read did not take is not seen.
      if (r.partial && !partial) o.err(`coordinator: the brain holds more than ${NOTICE_ROWS} heartbeat rows, so the outage watch reads the first ${NOTICE_ROWS} by key and a pass waiting on a row past them is not seen — remove the rows that are no worker's (ob1_config, key LIKE 'heartbeat:%')`);
      partial = r.partial === true;
      const passes = passesOf(r.state.waited).join(", ");
      if (r.did === "opened") {
        o.err(`coordinator: ${passes} seen waiting ${minutes(r.state.waitedS)} for the model server or the decision tier: said by open item ${r.item}`);
      } else if (r.did === "closed") {
        o.err(`coordinator: ${r.gaveUp ? "the outage's end was not seen in a day" : "the outage is over"}${r.outcome === "changed" ? ", and open item" : "; open item"} ${r.item} ${r.outcome === "changed" ? "is closed" : `was not closed by this (${r.outcome})`}`);
      } else if (r.did === "not-opened") {
        if (!unopened) o.err(`coordinator: ${passes} seen waiting ${minutes(r.state.waitedS)} for the model server or the decision tier, and no item could be opened to say so (${r.why}) — the role this connects as needs the items and capture grant groups (db/migrate.ts --grant); asked again every ${o.everyS} s`);
        unopened = true;
      } else if (r.did === "not-closed") {
        if (!unclosed) o.err(`coordinator: the outage is over, and open item ${r.item} could not be closed (${r.why}) — asked again every ${o.everyS} s`);
        unclosed = true;
      }
      // Each is said once an outage: with none in hand, the next one says its own.
      if (r.state.since === null) {
        unopened = false;
        unclosed = false;
      }
    } catch (e) {
      if (!failing) o.err(`coordinator: could not read the passes' rows, or write the count, for an outage (${((e as Error)?.message ?? String(e)).split("\n")[0].slice(0, 200)}) — the passes run on, and it is read again every ${o.everyS} s`);
      failing = true;
    }
  };
  const timer = setInterval(() => {
    if (inHand !== null) {
      if (!overdue && Date.now() - began > boundMs) {
        overdue = true;
        o.err(`coordinator: a read of the passes' rows for an outage has not ended in ${Math.round(boundMs / 1000)} s — the database holds it; no further read starts until it ends`);
      }
      return;
    }
    began = Date.now();
    inHand = one().finally(() => {
      inHand = null;
    });
  }, o.everyS * 1000);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      if (inHand === null) return;
      let late: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([inHand, new Promise<void>((resolve) => { late = setTimeout(resolve, boundMs); })]);
      clearTimeout(late);
    },
  };
}
