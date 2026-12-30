// The valid window on each result (SMD-2011 PR 2a): search_thoughts', search_thoughts_keyword's, list_thoughts' and
// fetch's results each carry `window`, {from, until, closedBy}, as migration 183's ob1_windows_of reads it, the rule
// thought_validity writes out too (test-schema [166] holds the two to one answer). `from` is the thought's
// valid_from, else its created_at (Work 6's default, said where the window is read); `until` is when it stopped
// holding, null while open; `closedBy` is the earliest-starting thought whose supersedes names it, the one the close
// was taken from (179's ob1_window_close_of), not 068's newest, which `supersededBy` names, and null where the end a
// writer stated came first (187). `fromStated` and `untilStated` say which ends a writer stated. The default read labels a
// closed window and keeps the thought (SMD-2011, decided 2026-10-13); on request PR 2b's valid_at marks by it, and
// valid_now leaves out by it.
//
// A write that states an end sets it; a pointer's close is sleep's window pass's (179), at the pass after it moves, so a thought superseded
// since the last pass reads `supersededBy` with an open window until the next, and one whose pointer was cleared
// reads a closed window with no `closedBy`.
//
// Best-effort, as the other labels are: a read that fails (a brain before 183 among them) gives every result
// `window: null`, and the log says why, once a reason until a read succeeds. This read labels and never
// ranks: where the window ranks, under prefer_current and in plan_context, the database does it (189, SMD-5728 PR 2).

import { labelReadAgain, labelUnreadOnce, type ThoughtStore, type ThoughtWindow } from "../store.ts";
import { faultCode, faultMessage } from "../sqlstate.ts";
import { isoTime, statedTime } from "./since.ts";
import type { Refusal } from "./refusal.ts";
import { windowMark } from "../window-words.ts";

/** The log's key for a failed window read: once a reason (store.ts's labelUnreadOnce). */
export const WINDOW_LABEL = "window";

/** Per id asked, lower-cased, its window; null when the read failed. A thought absent from a read that did not fail went. */
export async function windowsOf(store: Pick<ThoughtStore, "windowsAmong">, rows: readonly { id: string }[]): Promise<Record<string, ThoughtWindow> | null> {
  if (rows.length === 0) return {};
  try {
    const windows = await store.windowsAmong(rows.map((r) => r.id));
    labelReadAgain(WINDOW_LABEL);
    return windows;
  } catch (e) {
    const code = faultCode(e), message = faultMessage(e);
    if (labelUnreadOnce(WINDOW_LABEL, `${code}: ${message.slice(0, 80)}`)) console.error(`window: the valid window read failed (${code}): ${message.slice(0, 200)}; results carry window: null`);
    return null;
  }
}

/**
 * A compat search result's `window` (SMD-5728): only where it says something (it ended, or a stated end or start is
 * still to come), so every other result keeps ChatGPT's shape; null as windowLabel gives it.
 */
export const windowResult = (all: Record<string, ThoughtWindow> | null, id: string): { window?: ThoughtWindow | null } => {
  const { window } = windowLabel(all, id);
  return window !== null && windowMark(window) === null ? {} : { window };
};

/** A result's `window`: null where the read failed or the thought went between the two reads. */
export const windowLabel = (all: Record<string, ThoughtWindow> | null, id: string): { window: ThoughtWindow | null } =>
  ({ window: all?.[id.toLowerCase()] ?? null });

// ── valid_now and valid_at (SMD-2011 PR 2b) ──────────────────────────────────
// A read's instant in VALID time: whether each result held then, by its window. Not transaction time (what the brain
// had learned by then: db/fold.ts --as-of, SMD-2117): a thought whose window opened after the instant (its stated
// start, else its capture) did not hold then, and one superseded before it no longer did. The window is sleep's window pass's (179),
// so it lags a pointer until that pass runs: a thought superseded since reads as holding until then.

/**
 * Whether a window holds at an instant (ms since the epoch): it has begun (`from` at or before it; an undated thought,
 * `from` null, has no start the brain knows and is taken to have begun) and not ended (`until` null, or after it). A
 * window of no length (179's clamp, where a superseder began earlier) holds at no instant.
 */
export function windowHolds(w: ThoughtWindow, at: number): boolean {
  // Review pass 2: a bound JavaScript cannot read (a created_at past year 275760 comes back "Invalid Date") reads as
  // PR 2a's windowEnded reads it: a start as begun, an end as open. It read as not begun and as ended, so one hit could
  // show both `⚠ Valid until` and `⚠ Not valid at`.
  if (w.from !== null) {
    const from = edge(w.from);
    if (!Number.isNaN(from) && !(from <= at)) return false;
  }
  if (w.until === null) return true;
  const until = edge(w.until);
  return Number.isNaN(until) || until > at;
}
/**
 * A window's bound as a number: `infinity` and `-infinity` (created_at allows both, so a window can carry either) as
 * the infinities (review pass 1), where Date.parse gives NaN, which windowHolds reads as an unreadable bound: begun, or
 * open.
 */
const edge = (t: string): number => (t === "infinity" ? Infinity : t === "-infinity" ? -Infinity : Date.parse(t));

/**
 * The windows of a read's rows for valid_now or valid_at: a call that asked for either gets it or a fault, never a
 * page judged by nothing (the eligible mode's rule). Throws where the read failed (a brain before 183) or a row has no
 * window (the thought went between the two reads).
 */
export async function windowsFor(store: Pick<ThoughtStore, "windowsAmong">, rows: readonly { id: string }[]): Promise<Record<string, ThoughtWindow>> {
  const all = await windowsOf(store, rows);
  if (all === null) throw new Error("valid_now and valid_at read each result's valid window, and that read failed (the brain needs migration 183's ob1_windows_of, executable by the server's role)");
  const missing = rows.find((r) => !all[r.id.toLowerCase()]);
  if (missing) throw new Error(`the valid window read answered no window for ${missing.id}, which went between the two reads; ask again`);
  return all;
}

/**
 * A read's valid instant: valid_at's (the schema took only a time isoTime reads) or, under valid_now alone, the call's
 * now; null with neither, the window a label only.
 */
export const validInstant = (valid_at: string | undefined, valid_now: boolean): string | null =>
  valid_at !== undefined ? isoTime(valid_at, true) : valid_now ? new Date().toISOString() : null;

/**
 * What a read's valid instant did to what it read: `at`, the instant (an ISO time); `read`, how many results it judged
 * (under valid_now, search_thoughts' window or list_thoughts' page, before the eligible rule; under valid_at alone, the
 * page returned); and either `hidden` (under valid_now: those not holding then, left out) or `notValidAt` (valid_at
 * alone: those not holding then, kept and marked). `window`, under valid_now on search_thoughts alone: the window's
 * size, min(100, 4 × limit), so a reader can tell a window that filled (a higher limit reads more) from matches that
 * ran out (review pass 2).
 */
export type ValidAtRead = { at: string; read: number; hidden?: number; notValidAt?: number; window?: number };

/** The rows holding at `at`, in their order, and those not. Throws on a row with no window (windowsFor's rule). */
export function splitByWindow<T extends { id: string }>(rows: readonly T[], windows: Record<string, ThoughtWindow>, at: string): { holding: T[]; outside: T[] } {
  const t = Date.parse(at), holding: T[] = [], outside: T[] = [];
  for (const r of rows) {
    const w = windows[r.id.toLowerCase()];
    if (!w) throw new Error(`no valid window for ${r.id}`);
    (windowHolds(w, t) ? holding : outside).push(r);
  }
  return { holding, outside };
}

// ── a stated window (SMD-2011 PR 3, migration 187) ───────────────────────────
// capture_thought's and update_thought's valid_from and valid_until: when the fact began and stopped being true. The
// database keeps the stated end apart (stated_until) and closes the window at the earlier of it and the earliest
// superseder's start. The arguments ride the write event (046), which records what the write declared.

/** The two ends a write states: absent leaves the row's, null (an edit's alone) clears it, a time states it. */
export type StatedWindow = { valid_from?: string | null; valid_until?: string | null };

/** An end in the form it is sent on in (statedTime's), or a text past the schema's rule as it came, for the database to read. */
const sentAs = (t: string): { time: string; at: number | null } => statedTime(t) ?? { time: t, at: null };

/** Whether a write names either end. */
export const statesWindow = (w: StatedWindow): boolean => w.valid_from !== undefined || w.valid_until !== undefined;

/**
 * The stated ends as the event carries them, each in statedTime's form, or the refusal of a pair out of order: before
 * any model call where both are instants; where a region's clock is one of them the database reads it and says so
 * (windowRaised).
 */
export function windowEvent(w: StatedWindow): { ok: true; event: StatedWindow } | { ok: false; refusal: Refusal } {
  const from = typeof w.valid_from === "string" ? sentAs(w.valid_from) : null, until = typeof w.valid_until === "string" ? sentAs(w.valid_until) : null;
  if (from && until && from.at !== null && until.at !== null && from.at > until.at) {
    return { ok: false, refusal: { code: "REFUSED_WINDOW_ORDER", retryable: false, validFrom: from.time, validUntil: until.time } };
  }
  return { ok: true, event: {
    ...(w.valid_from !== undefined ? { valid_from: from?.time ?? null } : {}),
    ...(w.valid_until !== undefined ? { valid_until: until?.time ?? null } : {}),
  } };
}

/**
 * validate_write_event's window refusals (046) as values, for what only Postgres reads: a region's clock out of order
 * with the other end, or a region its own zone table lacks. Null for any other error. Each time is given as it was sent
 * on, not as the caller spelled it (review pass 2: MCP's value nulled the rest).
 */
export function windowRaised(e: unknown, w: StatedWindow): Refusal | null {
  const msg = String((e as Error)?.message ?? e);
  if (/event\.valid_from \(.*\) is after valid_until \(/.test(msg)) {
    return { code: "REFUSED_WINDOW_ORDER", retryable: false, ...(w.valid_from ? { validFrom: sentAs(w.valid_from).time } : {}), ...(w.valid_until ? { validUntil: sentAs(w.valid_until).time } : {}) };
  }
  const bad = /event\.(valid_from|valid_until) must be a timestamp/.exec(msg);
  return bad ? { code: "REFUSED_WINDOW_TIME", retryable: false, argument: bad[1] as "valid_from" | "valid_until" } : null;
}

/**
 * What a capture says of the window it stated: written on a new thought; not on one that held the text already, whose
 * window is its own (035's rule for provenance); `written` null where it cannot be said: to a key that cannot read,
 * as the answer would say whether the text was in the brain, or by a brain before migration 187, whose row has none.
 * `from` and `until`, but from a brain before 187, are the ends as read, the same whatever the brain held.
 */
export type CapturedWindow = ({ written: boolean } | { written: null; why: "not_told" | "before_187" }) & Partial<StatedEnds>;
/** The ends as the database read them (a region's clock is an instant only there), null for one not stated. */
export type StatedEnds = { from: string | null; until: string | null };
/**
 * What an edit says of the window it stated: as it left it (`endDropped`: an end no write stated, that a start past it
 * opened), or null from a brain before 187, whose row has none.
 */
export type EditedWindow = ThoughtWindow & { statedUntil: string | null; endMoved: boolean; endDropped: string | null };
