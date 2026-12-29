// A thought's state on three axes (SMD-3887 PR 2b): migration 149's thought_validity, read by the store and served by
// the core's `validity` operation over REST and MCP alike. docs/claim-validity.md decides the states, their order and
// the records each is read from; the database reads them, and this file holds its answer to that shape.
//
// The axes' states are checked against the record's words, and an answer naming another throws: the server never
// passes on a state it was not told of. The records behind each state ride as the database wrote them (the record's
// "The shape" names their keys); the server checks only that each
// is an object, and puts a record's `at` in the API's timestamp form (review pass 2).
//
// Since migration 165 (SMD-4446 PR 3c-3) the validity axis carries the partly settled mark beside its state: the
// accepted settled parts standing on the thought, read by the database through the one read fetch and the search and
// list pages make (164's). The mark is checked whole, as a state is, and given under the names those pages give a
// part (core/settled.ts), its type taken from theirs: a page's part less the statement, and of the thought that
// shows it the id alone, where a page gives that thought's trust, time and superseder as well (review pass 1: "one
// shape for a client that reads both" stood here, and the two differ in `by`). It moves no state.

import { isoTimestamp, type ThoughtWindow } from "./store.ts";
import { isRecord } from "./is-record.ts";
import { partGroupOf } from "./part-listing.ts";
import type { SettledMark } from "./core/settled.ts";

/** Validity's states, in precedence order, then unknown, outside it (the record's row 2). */
export const VALIDITY_STATES = ["superseded", "contested", "unresolved", "supported", "unchallenged", "unknown"] as const;
/** Review's states, in precedence order, then unknown (row 5). */
export const REVIEW_STATES = ["pending", "decided", "checked", "unchecked", "none", "unknown"] as const;
/** Freshness's states, worst first, then none and unknown (row 6). */
export const FRESHNESS_STATES = ["stale", "requested", "legacy", "current", "none", "unknown"] as const;
/**
 * The cap on ids a call may ask for: 149's c_cap on distinct ids, held by the operation's schema on the list itself,
 * since a REST request line carries some 400 ids before Bun refuses it (431), short of 149's raw bound of 1,000
 * (review pass 1).
 */
export const VALIDITY_CAP = 100;
/**
 * How many parts of one thought the mark lists: three, a page's count, as 165's c_parts is. The number is the SQL's,
 * so test-server [39] reads it from the read's last definer and holds this to it; `settledMore` counts the rest, and
 * fetch shows a thought's first twenty with their words. Review pass 2: this was an alias of fetch's count, which a
 * change made for fetch would have moved here and not in the database.
 */
export const VALIDITY_PARTS = 3;
/**
 * Why a call's partly settled mark was not read, each cause that holds, as the value names them (review pass 4: the
 * causes were told apart by the answer's shape alone, an absent key against a null one, which only the MCP reply
 * decoded, and a read that could not be run answered alike for its three causes).
 * - `role`: the server's role may not read settled_parts (each thought's `unread` names `part`);
 * - `no_mark`: the brain's thought_validity is from before migration 165 and carries no mark;
 * - `missing`, `refused`, `lock`: 164's read of the parts was tried and could not be made. Its function or a helper
 *   under it is away (42883), EXECUTE is closed to the role (42501), or a lock was not granted in the 200 ms the read
 *   waits (55P03). 165's envelope gives the state.
 */
export const MARK_UNREAD = ["role", "no_mark", "missing", "refused", "lock"] as const;
export type MarkUnread = (typeof MARK_UNREAD)[number];
/**
 * The causes of a read of the parts that was tried and could not be made, as a list: the reply reads a call's cause
 * from the value by it (review pass 5: render.ts typed the three again, tied to these by a comment). In the order
 * written, which is the order the reply looks for them in: a value that names several gets the first one's note.
 * This release's core names one a call. (Review pass 6: the list was the values of MARK_STATE_CAUSE, and JavaScript
 * gives an object's keys that are whole numbers first and by number, so `refused` (42501) stood before `missing`
 * (42883) and a value naming both got the closed function's note.) The states' map takes its causes from this list
 * by type, so a state whose cause is not in it does not compile; test-server [39] holds each of the three to its note.
 */
export const MARK_READ_FAILED = ["missing", "refused", "lock"] as const satisfies readonly MarkUnread[];
/** The states 165's handler answers as "not read", by the cause each is: one of the list's, by type. */
const MARK_STATE_CAUSE: Record<string, (typeof MARK_READ_FAILED)[number]> = { "42883": "missing", "42501": "refused", "55P03": "lock" };

export type ValidityState = (typeof VALIDITY_STATES)[number];
export type ReviewState = (typeof REVIEW_STATES)[number];
export type FreshnessState = (typeof FRESHNESS_STATES)[number];
/** A record a state was read from, as the database wrote it, its `at` in the API's form. */
export type ValidityRecord = Record<string, unknown>;
/** One freshness kind: its worst row's state, its producers, what moved under its stale rows, and whether no pool re-runs it. */
export type FreshnessKind = { kind: string; state: FreshnessState; produced_by: string[]; moved: string[]; no_pool: boolean };

/**
 * One accepted settled part standing on a thought, as the validity read marks it (165): its id; the group anything
 * that acts on a part reads, null for one this server does not know (a brain migrated ahead); the writer's word, kept
 * as data; `by`, the other thought of its pair, which holds the words that show it, and `otherIs`, which of the pair
 * that is by capture order; when a reviewer accepted it; `editedSince`, the thought's text has moved since the part
 * was judged, the statement still in it; and `shownByInText`, the other thought still holds those words. No word of
 * either thought: fetch gives the statement and the words that show it.
 *
 * A page's part (SettledMark) less its statement, with the id alone of the thought that shows it: the one type, so a
 * field renamed there is renamed here (review pass 1: the fields were declared a second time).
 */
export type ValidityPart = Omit<SettledMark, "statement" | "by"> & { statement?: never; by: Pick<SettledMark["by"], "id"> };

/** A thought the brain holds, on its three axes. */
export type ValidityFound = {
  id: string;
  found: true;
  version: { fingerprint: string; seq: number | null };
  /**
   * `settled` is the partly settled mark: the accepted settled parts standing on the thought, the first
   * VALIDITY_PARTS in the order its text says them, and `settledMore` how many more stand. It sits beside the state
   * and moves none: the state is as it reads, a superseded thought with a part superseded. Null: the read did not
   * read the parts, because the server's role may not read them (`unread` names `part`) or because migration 164's
   * read of them could not be run (`part` read). Absent, beside a `settledMore` of 0: the brain's read carries no
   * mark, a thought_validity from before migration 165 (review pass 2: absent and null were one null, so a read
   * without the mark under a role without the table named the role alone). A REST core from before the mark sends
   * neither key, which the MCP reply tells from this (review pass 3). Which of these a call met is the value's
   * `settledUnread` to say, in words (review pass 4): absent here does not mean "none", as it does on fetch.
   */
  /**
   * `window` is the thought's valid window (migration 183, SMD-2011 PR 2a), as the search and list pages and fetch
   * label it (store.ts's ThoughtWindow): from, until (null while open) and closedBy. Beside the state, as the mark is,
   * moving none. Null: the thought went during the call. Absent: the brain's read carries no window, a
   * thought_validity from before 183.
   */
  validity: { state: ValidityState; found: Exclude<ValidityState, "unknown">; records: ValidityRecord[]; settled?: ValidityPart[] | null; settledMore: number; window?: ThoughtWindow | null };
  review: { state: ReviewState; records: ValidityRecord[] };
  freshness: { state: FreshnessState; kinds: FreshnessKind[]; records: ValidityRecord[] };
  /** The record kinds the server's role could not read. */
  unread: string[];
};
/** An id that is no thought: forgotten (139's ledger holds it), not (false), or unknown (null: the ledger unread). */
export type ValidityMissing = { id: string; found: false; forgotten: boolean | null; forgottenAt: string | null; unread: string[] };
export type ValidityThought = ValidityFound | ValidityMissing;

/**
 * thought_validity's answer: the thoughts, or its refusal of the call whole. `settledUnread`: why the found thoughts'
 * mark was not read, each cause that holds, absent where it was read or no thought was found. `markFailed`: what
 * Postgres said where 164's read was tried and could not be made, for the log, absent where no thought was found
 * (review pass 7); it is no part of the value.
 */
export type ValidityAnswer =
  | { ok: true; cap: number; thoughts: ValidityThought[]; settledUnread?: MarkUnread[]; markFailed?: { state: string; message: string } }
  | { ok: false; error: "TOO_MANY"; cap: number; given: number }
  | { ok: false; error: "NO_IDS"; cap: number }
  | { ok: false; error: "NOT_READABLE"; cap: number; unread: string[] };

const obj = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : undefined);
/** The records as the database wrote them, a record's `at` put in the API's timestamp form (jsonb gives `+00:00` and microseconds; review pass 2). */
const records = (v: unknown): ValidityRecord[] | undefined =>
  Array.isArray(v) && v.every((r) => obj(r))
    ? (v as ValidityRecord[]).map((r) => (typeof r.at === "string" ? { ...r, at: isoTimestamp(r.at) } : r))
    : undefined;
const oneOf = <T extends string>(words: readonly T[], v: unknown): T | undefined => (typeof v === "string" && (words as readonly string[]).includes(v) ? (v as T) : undefined);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);

function kindOf(v: unknown, what: string): FreshnessKind {
  const o = obj(v);
  const state = oneOf(FRESHNESS_STATES, o?.state);
  const producedBy = strings(o?.produced_by), moved = strings(o?.moved);
  if (!o || typeof o.kind !== "string" || !state || !producedBy || !moved || typeof o.no_pool !== "boolean") {
    throw new Error(`${what} answered a freshness kind this server cannot read`);
  }
  return { kind: o.kind, state, produced_by: producedBy, moved, no_pool: o.no_pool };
}

function partOf(v: unknown, what: string): ValidityPart {
  const o = obj(v);
  if (!o || typeof o.part !== "string" || typeof o.other !== "string" || typeof o.word !== "string" || (o.other_is !== "older" && o.other_is !== "newer")
      || typeof o.edited !== "boolean" || typeof o.shown_by_in_text !== "boolean" || (o.accepted_at != null && typeof o.accepted_at !== "string")) {
    throw new Error(`${what} answered a settled part this server cannot read`);
  }
  return {
    id: o.part, group: partGroupOf(o.group), word: o.word, otherIs: o.other_is, by: { id: o.other },
    acceptedAt: o.accepted_at == null ? null : isoTimestamp(o.accepted_at as string), editedSince: o.edited, shownByInText: o.shown_by_in_text,
  };
}

/**
 * 165's `validity.settled` as the mark's two fields. Absent (a thought_validity from before 165): no mark, and the
 * key is left out. Null (the role may not read settled_parts, or 164's read could not be run): not read. Else
 * {total, parts}, checked whole: a total below the parts listed is no answer this server reads.
 */
function markOf(v: unknown, what: string): { settled?: ValidityPart[] | null; settledMore: number } {
  if (v === undefined) return { settledMore: 0 };
  if (v === null) return { settled: null, settledMore: 0 };
  const o = obj(v);
  const total = count(o?.total);
  if (!o || total === undefined || !Array.isArray(o.parts) || total < o.parts.length) throw new Error(`${what} answered a partly settled mark this server cannot read`);
  return { settled: (o.parts as unknown[]).map((p) => partOf(p, what)), settledMore: total - o.parts.length };
}

/**
 * 183's `validity.window` as the field the pages give (store.ts's ThoughtWindow): absent (a thought_validity from
 * before 183) left out; null kept; else {from, until, closed_by} and, since 187, from_stated and until_stated, each time put in the API's form, checked whole.
 */
function windowOf(v: unknown, what: string): { window?: ThoughtWindow | null } {
  if (v === undefined) return {};
  if (v === null) return { window: null };
  const o = obj(v);
  const time = (x: unknown) => x === null || typeof x === "string";
  if (!o || !time(o.from) || !time(o.until) || !(o.closed_by === null || typeof o.closed_by === "string") || (o.until === null && o.closed_by !== null)
    || !(o.from_stated === undefined || typeof o.from_stated === "boolean") || !(o.until_stated === undefined || typeof o.until_stated === "boolean")) {
    throw new Error(`${what} answered a valid window this server cannot read`);
  }
  return { window: { from: o.from === null ? null : isoTimestamp(o.from as string), until: o.until === null ? null : isoTimestamp(o.until as string), closedBy: o.closed_by as string | null,
    ...(typeof o.from_stated === "boolean" ? { fromStated: o.from_stated } : {}), ...(typeof o.until_stated === "boolean" ? { untilStated: o.until_stated } : {}) } };
}

function thoughtOf(v: unknown, what: string): ValidityThought {
  const o = obj(v);
  const unread = strings(o?.unread);
  if (!o || typeof o.id !== "string" || typeof o.found !== "boolean" || !unread) throw new Error(`${what} answered a thought this server cannot read`);
  if (!o.found) {
    if (o.forgotten !== null && typeof o.forgotten !== "boolean") throw new Error(`${what} answered a missing thought this server cannot read`);
    return { id: o.id, found: false, forgotten: o.forgotten as boolean | null, forgottenAt: o.forgotten_at == null ? null : isoTimestamp(o.forgotten_at as string | Date), unread };
  }
  const version = obj(o.version), validity = obj(o.validity), review = obj(o.review), freshness = obj(o.freshness);
  const vState = oneOf(VALIDITY_STATES, validity?.state);
  const vFound = oneOf(VALIDITY_STATES, validity?.found);
  const rState = oneOf(REVIEW_STATES, review?.state);
  const fState = oneOf(FRESHNESS_STATES, freshness?.state);
  const vRecords = records(validity?.records), rRecords = records(review?.records), fRecords = records(freshness?.records);
  const seq = version?.seq == null ? null : count(version.seq);
  if (!version || typeof version.fingerprint !== "string" || seq === undefined || !vState || !vFound || vFound === "unknown" || !rState || !fState
      || !vRecords || !rRecords || !fRecords || !Array.isArray(freshness?.kinds)) {
    throw new Error(`${what} answered a thought this server cannot read`);
  }
  return {
    id: o.id, found: true,
    version: { fingerprint: version.fingerprint, seq },
    validity: { state: vState, found: vFound, records: vRecords, ...markOf(validity?.settled, what), ...windowOf(validity?.window, what) },
    review: { state: rState, records: rRecords },
    freshness: { state: fState, kinds: (freshness.kinds as unknown[]).map((k) => kindOf(k, what)), records: fRecords },
    unread,
  };
}

/** 149's thought_validity answer as the store's ValidityAnswer; a shape or a word it does not name throws, naming the call and nothing of the row. */
export function normaliseValidity(r: unknown, what: string): ValidityAnswer {
  const o = obj(r);
  const cap = count(o?.cap);
  if (!o || cap === undefined) throw new Error(`${what} answered no envelope this server reads`);
  if (o.ok === true) {
    if (!Array.isArray(o.thoughts)) throw new Error(`${what} answered no thoughts this server reads`);
    const thoughts = (o.thoughts as unknown[]).map((t) => thoughtOf(t, what));
    // 165's envelope names the state where the mark's read was tried and could not be made (review pass 4). A state
    // it does not answer so is no answer this server reads, as a word it was not told of is none.
    const failed = o.settled_unread == null ? undefined : obj(o.settled_unread);
    const state = failed?.state;
    if (o.settled_unread != null && (typeof state !== "string" || !Object.hasOwn(MARK_STATE_CAUSE, state))) throw new Error(`${what} answered a reason for an unread mark this server does not read`);
    // The causes are the found thoughts' (`found.length &&`, below: review pass 5). Since review pass 6 this release's
    // 165 makes no read of the parts for a call that found no thought, so it names no state beside none; the clause
    // stays as a defence for an answer of another build, which test-server [39] still feeds it.
    // Review pass 7: `markFailed` takes the same clause. For that answer the value named no cause, and the core
    // still wrote the line for a failed read of the mark and kept its reason under the settled label: the line
    // review pass 6's commit named as wrong, for a call that has no thought to mark.
    const found = thoughts.filter((t): t is ValidityFound => t.found);
    const causes: MarkUnread[] = [
      ...(found.some((t) => t.unread.includes("part")) ? ["role" as const] : []),
      ...(found.some((t) => t.validity.settled === undefined) ? ["no_mark" as const] : []),
      ...(found.length && typeof state === "string" ? [MARK_STATE_CAUSE[state]] : []),
    ];
    return {
      ok: true, cap, thoughts, ...(causes.length ? { settledUnread: causes } : {}),
      ...(found.length && typeof state === "string" ? { markFailed: { state, message: typeof failed?.message === "string" ? failed.message : "" } } : {}),
    };
  }
  if (o.ok === false && o.error === "TOO_MANY" && count(o.given) !== undefined) return { ok: false, error: "TOO_MANY", cap, given: count(o.given)! };
  if (o.ok === false && o.error === "NO_IDS") return { ok: false, error: "NO_IDS", cap };
  if (o.ok === false && o.error === "NOT_READABLE" && strings(o.unread)) return { ok: false, error: "NOT_READABLE", cap, unread: strings(o.unread)! };
  throw new Error(`${what} answered a refusal this server does not read`);
}
