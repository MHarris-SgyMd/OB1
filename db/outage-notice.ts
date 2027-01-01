/**
 * outage-notice.ts — the coordinator's word to the operator that a pass has
 * waited on its model server or decision tier for longer than a set time, and
 * its word that the pass runs again (SMD-5704, work item 4).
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
 * What it reads. Every heartbeat row (brain-info.ts's readHeartbeats), once
 * each `everyS`. A row neither stale nor ended whose `waiting` or
 * `waitingMidPass` names a pass is a pass waiting now. The row says that a
 * pass waits, not on which of the two, so the item names both.
 *
 * The clock. Waiting time is counted between two reads in a row that both saw
 * a wait, so a wait seen once counts nothing and a pause shorter than the set
 * time opens no item. The count is held in ob1_config (`outage-notice`) with
 * the item's id, read and written under the row's lock in one transaction
 * with the item's own write: a coordinator restarted mid-outage goes on from
 * the count, and two coordinators beside each other share one count and one
 * item, each read counting from the last whoever made it. The time between
 * two reads is capped at two periods, so the time a coordinator was not
 * running is never counted as waiting. With no outage in hand before a read
 * or after it, nothing is written: a brain whose passes run writes no row a
 * minute for this.
 *
 * Back. A pass that runs is not a thing a read a minute apart can count on
 * seeing: on a quiet brain the sleep scheduler's periods last seconds. So the
 * passes say it. A stamper that has said any wait carries `waitRun`, a mark of
 * its own life, and `answered`, by pass, the time a wait of that pass last
 * ended on an answer — as the wait ends on one, or, where a wake or a
 * set-down ended it first, at the pass's next start whose first probe is
 * answered (pass-stamp.ts, sleep.ts's `unanswered`). At each sighting of a
 * wait the count keeps the row's two marks, and the pass is back when the row
 * shows another: a newer `answered` for it, or another `waitRun` or none — the
 * worker started again, which waits anew if its provider is still out — or
 * the row gone. Marks are compared for change, never for order, so the two
 * clocks need not agree. The outage is over once every pass that waited in it
 * is back and none has been seen waiting for CLEAR_S: longer than a
 * follower's pauses for a 5xx (65 s), so a provider that answers one probe
 * and fails the next call is one outage, not two.
 *
 * Once. One item for an outage, whatever passes wait in it and however long:
 * opened when the count passes the set time, closed (set done, with the
 * reason) when the passes are back. An item the operator settled by hand
 * meanwhile is left as they set it (it is closed here only while it is still
 * open), and no second one is opened for the same outage. A wait that never
 * reached the set time is forgotten FORGET_S after it was last seen. An
 * outage whose passes never say they are back (a follower held for good, a
 * worker of a release before these marks) is closed GIVE_UP_S after its last
 * sighting, saying so: no item stays open for ever.
 *
 * Who. The item is opened and closed as `coordinator`, with a write scope.
 * The coordinator classifies no name: set_agent_kind is the operator's, so
 * the item stands at the kind the operator gave that name, and at none until
 * they do (`SELECT set_agent_kind('coordinator', 'agent')`). Nothing reads an
 * item's trust to decide whether it shows.
 *
 * Limits. A follower run by `OB1_PASSES=workers` writes no row while it waits
 * at its start (changes/349), so that wait is not seen here: the sleep
 * scheduler's start waits and every mid-pass wait are. Re-embed set down for
 * its provider is held out, not waiting, and is not counted. The role the
 * coordinator connects as needs the `items` grant group, and the `capture`
 * group's read of the registry, which a plain `migrate.ts --grant` gives and
 * `--groups worker` alone does not: without them the count is kept, no item
 * is opened, and that is said once.
 */
import type { SQL } from "bun";
import { freshBeat, readHeartbeats, type SqlTag, type WorkerHeartbeat } from "../server-portable/brain-info.ts";

/** The setting, in whole minutes; 0 opens no item. */
export const NOTICE_SETTING = "OB1_OUTAGE_NOTICE_MINUTES";
/** The set time where the setting is unset: decided with the maintainer on 2026-12-30. */
export const DEFAULT_NOTICE_MINUTES = 15;
/** The setting's bound: a day. */
export const MAX_NOTICE_MINUTES = 1440;
/** ob1_config's key for the count and the item. */
export const NOTICE_KEY = "outage-notice";
/** The name the item is opened and closed under. */
export const NOTICE_ACTOR = "coordinator";
/** Seconds every pass that waited must have been back, none seen waiting, before the outage is over. */
export const CLEAR_S = 300;
/** Seconds after its last sighting that a wait which opened no item is forgotten. */
export const FORGET_S = 6 * 3600;
/** Seconds after its last sighting that an outage whose passes never said they were back is closed all the same. */
export const GIVE_UP_S = 24 * 3600;
/** Each statement's bound and each lock's, in ms: the database may be what is down. */
export const NOTICE_STATEMENT_MS = 3000;
export const NOTICE_LOCK_MS = 1000;

/**
 * The set time in seconds from the setting, or null for none (0), with a line
 * to say where the value was not taken: whole minutes, 1 to a day. Pure.
 */
export function noticeSeconds(raw: string | undefined): { seconds: number | null; line?: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { seconds: DEFAULT_NOTICE_MINUTES * 60 };
  if (/^0+$/.test(v)) return { seconds: null, line: `coordinator: ${NOTICE_SETTING} is 0, so a pass waiting on its model server or decision tier opens no item` };
  if (/^[0-9]{1,4}$/.test(v) && Number(v) <= MAX_NOTICE_MINUTES) return { seconds: Number(v) * 60 };
  return { seconds: DEFAULT_NOTICE_MINUTES * 60, line: `coordinator: ${NOTICE_SETTING} is not whole minutes from 0 to ${MAX_NOTICE_MINUTES}, so the default stands: ${DEFAULT_NOTICE_MINUTES}` };
}

/** A pass waiting now: its name, where in the pass, the row that says so, and the row's marks as it says so. */
export type Waiter = { pass: string; at: "start" | "mid-pass"; key: string; run: string | null; answered: string | null };
/** A pass that waited in the outage in hand: its row, and the row's marks at its last sighting waiting. */
export type Waited = { pass: string; key: string; run: string | null; answered: string | null };
/** What one read of the rows says: a pass waits, every pass that waited is back, or neither. */
export type Seen = { kind: "waiting"; waiters: Waiter[] } | { kind: "back" } | { kind: "none" };

/**
 * What the heartbeat rows say now, for an outage in which `waited` passes
 * waited (none while no outage is in hand). A pass is back when its row shows
 * marks other than the ones it had waiting: a newer answer, another stamper's
 * life or none, or no row. Pure.
 */
export function seen(beats: readonly WorkerHeartbeat[], waited: readonly Waited[]): Seen {
  const waiters: Waiter[] = [];
  for (const b of beats) {
    if (!freshBeat(b)) continue;
    const marks = (pass: string) => ({ run: b.waitRun ?? null, answered: (b.answered as Record<string, string> | undefined)?.[pass] ?? null });
    for (const pass of b.waiting ?? []) waiters.push({ pass, at: "start", key: b.key, ...marks(pass) });
    for (const pass of b.waitingMidPass ?? []) waiters.push({ pass, at: "mid-pass", key: b.key, ...marks(pass) });
  }
  if (waiters.length) return { kind: "waiting", waiters };
  if (waited.length === 0) return { kind: "none" };
  const back = (w: Waited): boolean => {
    const b = beats.find((x) => x.key === w.key);
    if (b === undefined) return true;
    if ((b.waitRun ?? null) !== w.run) return true;
    const answered = (b.answered as Record<string, string> | undefined)?.[w.pass] ?? null;
    return answered !== null && answered !== w.answered;
  };
  return waited.every(back) ? { kind: "back" } : { kind: "none" };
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
  /** The passes seen waiting in it, each with its row and the row's marks at its last sighting. */
  waited: Waited[];
  /** The first read, with no wait seen since, that found every one of them back. */
  backSince: string | null;
  /** The item opened for it, and when. */
  item: string | null;
  opened: string | null;
};

/** No outage in hand, as of `at`. */
export const noOutage = (at: string, last: Seen["kind"] = "none"): NoticeState =>
  ({ v: 1, at, last, waitedS: 0, since: null, lastWait: null, waited: [], backSince: null, item: null, opened: null });

/** The passes of an outage, each once, in the order first seen. */
export const passesOf = (waited: readonly Waited[]): string[] => [...new Set(waited.map((w) => w.pass))];

const isoOrNull = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);
const short = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
const seconds = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, 366 * 86_400) : 0);
const waitedOf = (v: unknown): Waited[] => {
  if (!Array.isArray(v)) return [];
  const out: Waited[] = [];
  for (const x of v.slice(0, 40)) {
    if (x === null || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    const pass = short(r.pass, 100), key = short(r.key, 300);
    if (pass === null || key === null || out.some((w) => w.pass === pass && w.key === key)) continue;
    out.push({ pass, key, run: short(r.run, 40), answered: short(r.answered, 40) });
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
  const at = isoOrNull(v.at);
  if (v.v !== 1 || at === null) return noOutage(now);
  const since = isoOrNull(v.since);
  const last = v.last === "waiting" || v.last === "back" ? v.last : "none";
  if (since === null) return noOutage(at, last);
  const item = typeof v.item === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.item) ? v.item.toLowerCase() : null;
  return {
    v: 1, at, last, waitedS: seconds(v.waitedS), since, lastWait: isoOrNull(v.lastWait) ?? since, waited: waitedOf(v.waited),
    backSince: isoOrNull(v.backSince), item, opened: item === null ? null : isoOrNull(v.opened),
  };
}

/** What a read asks of the store beyond the count: an item opened with this text, or the item closed with this reason. */
export type NoticeAction = { open: string } | { close: string; item: string } | null;

const minutes = (s: number): string => {
  const m = Math.max(1, Math.round(s / 60));
  return m < 120 ? `${m} min` : `${Math.round(m / 6) / 10} h`;
};
const minuteOf = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const andList = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/** At most six names, each at most forty characters: a row's pass names are the scheduler's own, and short. */
const named = (xs: readonly string[]): string[] => xs.slice(0, 6).map((x) => (x.length > 40 ? `${x.slice(0, 39)}…` : x));

/** The item's text: at most 1000 characters, open_item's bound. Pure. */
export function openText(passes: readonly string[], waiters: readonly Pick<Waiter, "pass" | "at">[], waitedS: number, since: string): string {
  const now = waiters.length ? ` Waiting now: ${andList(waiters.slice(0, 6).map((w) => `${named([w.pass])[0]} (${w.at === "start" ? "at its start" : "mid-pass"})`))}.` : "";
  return `Outage: ${andList(named(passes))} ${passes.length === 1 ? "has" : "have"} waited ${minutes(waitedS)} for the model server or the decision tier, first seen waiting at ${minuteOf(since)}.${now}`
    + " The pass does nothing until it answers. brain_info and preflight say which of the two does not answer and what to do; for the decision tier on a Mac, jev/h2o/install.sh --check."
    + " This item is closed by the coordinator once the pass is back.";
}

/** The reason the item is closed with once its passes are back. Pure. */
export function closeReason(passes: readonly string[], waitedS: number, backSince: string): string {
  return `${andList(named(passes))} ${passes.length === 1 ? "is" : "are"} back since about ${minuteOf(backSince)} (its provider answered, or the pass was started again), after about ${minutes(waitedS)} seen waiting: closed by the coordinator.`;
}

/** The reason an item is closed with when its passes never said they were back. Pure. */
export function giveUpReason(passes: readonly string[], lastWait: string): string {
  return `${andList(named(passes))} ${passes.length === 1 ? "was" : "were"} last seen waiting at ${minuteOf(lastWait)}, and nothing has said ${passes.length === 1 ? "it is" : "they are"} back since: closed by the coordinator after a day, the outage's end not seen.`;
}

/**
 * One read: the state after it, and what it asks of the store. `noticeS` is
 * the set time and `everyS` the reads' period, which caps the time between
 * two reads that is counted. Pure.
 */
export function step(state: NoticeState, saw: Seen, now: string, cfg: { noticeS: number; everyS: number }): { state: NoticeState; action: NoticeAction } {
  const since = (iso: string): number => (Date.parse(now) - Date.parse(iso)) / 1000;
  if (saw.kind === "waiting") {
    const dt = Math.max(0, Math.min(since(state.at), 2 * cfg.everyS));
    // Each waiter's marks as of now, over the ones kept for it; a pass that waited earlier and does not now keeps its own.
    const waited = [...state.waited.filter((w) => !saw.waiters.some((x) => x.pass === w.pass && x.key === w.key)), ...saw.waiters.map(({ pass, key, run, answered }) => ({ pass, key, run, answered }))]
      .filter((w, i, all) => all.findIndex((x) => x.pass === w.pass && x.key === w.key) === i);
    const waitedS = state.waitedS + (state.last === "waiting" ? dt : 0);
    const first = state.since ?? now;
    const next: NoticeState = { ...state, at: now, last: "waiting", waitedS, since: first, lastWait: now, waited, backSince: null };
    return { state: next, action: next.item === null && waitedS >= cfg.noticeS ? { open: openText(passesOf(waited), saw.waiters, waitedS, first) } : null };
  }
  if (state.since === null) return { state: noOutage(now, saw.kind), action: null };
  const passes = passesOf(state.waited);
  if (saw.kind === "back") {
    const backSince = state.backSince ?? now;
    if (since(backSince) < CLEAR_S) return { state: { ...state, at: now, last: "back", backSince }, action: null };
    return { state: noOutage(now, "back"), action: state.item === null ? null : { close: closeReason(passes, state.waitedS, backSince), item: state.item } };
  }
  // Neither: a wait that opened no item is forgotten in time, and one that did is closed after a day unseen.
  const unseenS = since(state.lastWait ?? state.since);
  if (state.item === null && unseenS > FORGET_S) return { state: noOutage(now), action: null };
  if (state.item !== null && unseenS > GIVE_UP_S) return { state: noOutage(now), action: { close: giveUpReason(passes, state.lastWait ?? state.since), item: state.item } };
  return { state: { ...state, at: now, last: "none", backSince: null }, action: null };
}

/** What one read did: for the coordinator's lines. */
export type TickResult =
  | { did: "counted"; state: NoticeState }
  | { did: "opened"; item: string; text: string; state: NoticeState }
  | { did: "closed"; item: string; outcome: string; state: NoticeState }
  | { did: "not-opened"; why: string; state: NoticeState };

type ItemAnswer = { outcome?: string; code?: string | null; message?: string | null; item?: { id?: string } | null };

/**
 * One read against the database, in one transaction under the count's row
 * lock: the rows read, the count moved, the item opened or closed, the count
 * written where an outage is in hand before or after. An item that could not
 * be opened (the role's grants) leaves the count written without it, so the
 * next read asks again.
 */
export async function tick(sql: SQL, cfg: { noticeS: number; everyS: number }): Promise<TickResult> {
  return (await sql.begin(async (tx) => {
    await tx`SELECT set_config('statement_timeout', ${String(NOTICE_STATEMENT_MS)}, true), set_config('lock_timeout', ${String(NOTICE_LOCK_MS)}, true)`;
    await tx`INSERT INTO ob1_config (key, value) VALUES (${NOTICE_KEY}, '{}') ON CONFLICT (key) DO NOTHING`;
    const [row] = (await tx`SELECT value, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now
                              FROM ob1_config WHERE key = ${NOTICE_KEY} FOR UPDATE`) as { value: string; now: string }[];
    const before = parseNotice(row.value, row.now);
    const { heartbeats } = await readHeartbeats(tx as unknown as SqlTag);
    const { state, action } = step(before, seen(heartbeats, before.waited), row.now, cfg);
    const save = (s: NoticeState) => tx`UPDATE ob1_config SET value = ${JSON.stringify(s)}, updated_at = now() WHERE key = ${NOTICE_KEY}`;
    if (action === null) {
      if (before.since !== null || state.since !== null) await save(state);
      return { did: "counted", state } satisfies TickResult;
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
        return { did: "not-opened", why: why.slice(0, 300), state } satisfies TickResult;
      }
      const withItem: NoticeState = { ...state, item: id.toLowerCase(), opened: row.now };
      await save(withItem);
      return { did: "opened", item: withItem.item as string, text: action.open, state: withItem } satisfies TickResult;
    }
    // Closed while it is still open; one the operator settled by hand, or that is gone, is left. Each leaves no outage in hand.
    let outcome: string;
    try {
      outcome = await tx.savepoint(async (sp) => {
        const [was] = (await sp`SELECT status FROM open_items WHERE item_id = ${action.item}::uuid FOR UPDATE`) as { status: string }[];
        if (!was) return "gone";
        if (was.status !== "open") return `left ${was.status}`;
        const [{ r }] = (await sp`SELECT set_item_status(${action.item}::text, 'done'::text, ${action.close}::text, ${envelope}::jsonb) AS r`) as { r: ItemAnswer }[];
        return r.outcome === "refused" ? `refused${r.code ? ` ${r.code}` : ""}` : r.outcome ?? "no outcome";
      });
    } catch (e) {
      outcome = `error: ${(e as Error).message.split("\n")[0].slice(0, 200)}`;
    }
    await save(state);
    return { did: "closed", item: action.item, outcome, state } satisfies TickResult;
  })) as TickResult;
}

/**
 * The watch the coordinator keeps: a read every `everyS`, never two at once,
 * each one's lines said through `err`; a failure is said once until a read
 * lands, and an item that could not be opened once until one is. The timer
 * holds no process open. `stop` ends it and waits for a read in hand, at most
 * `timeoutMs`.
 */
export function watchOutages(o: { sql: SQL; noticeS: number; everyS: number; err: (line: string) => void; timeoutMs?: number; run?: typeof tick }): { stop(): Promise<void> } {
  const run = o.run ?? tick;
  let inHand: Promise<void> | null = null;
  let failing = false;
  let unopened = false;
  const one = async (): Promise<void> => {
    try {
      const r = await run(o.sql, { noticeS: o.noticeS, everyS: o.everyS });
      failing = false;
      if (r.did === "opened") {
        unopened = false;
        o.err(`coordinator: ${passesOf(r.state.waited).join(", ")} waited ${minutes(r.state.waitedS)} for the model server or the decision tier: said by open item ${r.item}`);
      } else if (r.did === "closed") {
        unopened = false;
        o.err(`coordinator: the outage is over${r.outcome === "changed" ? ", and open item" : "; open item"} ${r.item} ${r.outcome === "changed" ? "is closed" : `was not closed by this (${r.outcome})`}`);
      } else if (r.did === "not-opened") {
        if (!unopened) o.err(`coordinator: ${passesOf(r.state.waited).join(", ")} waited ${minutes(r.state.waitedS)} for the model server or the decision tier, and no item could be opened to say so (${r.why}) — the role this connects as needs the items and capture grant groups (db/migrate.ts --grant); asked again every ${o.everyS} s`);
        unopened = true;
      }
    } catch (e) {
      if (!failing) o.err(`coordinator: could not read the passes' rows for an outage (${((e as Error)?.message ?? String(e)).split("\n")[0].slice(0, 200)}) — the passes run on, and it is read again every ${o.everyS} s`);
      failing = true;
    }
  };
  const timer = setInterval(() => {
    if (inHand !== null) return;
    inHand = one().finally(() => { inHand = null; });
  }, o.everyS * 1000);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      if (inHand === null) return;
      let late: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([inHand, new Promise<void>((resolve) => { late = setTimeout(resolve, o.timeoutMs ?? 10_000); })]);
      clearTimeout(late);
    },
  };
}
