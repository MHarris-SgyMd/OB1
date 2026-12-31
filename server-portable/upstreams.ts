// Upstream entries (SMD-3895 PR 2): migration 190's answers as the store's values. The database decides every rule —
// an entry's shape, its status (asserted for a key's word, unknown for a write naming no key, verified only for the
// brain's own import entries, which its import path and 190's backfill write), which entries are the writing key's
// set, who may close one — and these readers hold its jsonb to the shapes the server shows, an answer that is not one
// refused by name, as support.ts's are: the server never passes on a word it was not told of.
//
// Four answers: record_thought_upstreams's (the `upstreams` argument of capture_thought and update_thought, a write in
// its own transaction after the thought's, as a support record's is), record_import_upstream's (the import path's, the
// same shape, db/ingest-structure.ts), withdraw_thought_upstream's (withdraw_upstream), and thought_upstreams's (the
// thought_upstreams read). Each is put in the API's names, camelCase.

import { isoTimestamp } from "./store.ts";
import { isRecord } from "./is-record.ts";
import { missingFunction, sqlState } from "./sqlstate.ts";

/** What an upstream is (190's CHECK): a page, a document, a dataset, an instrument, the brain's own import, or another thought. */
export const UPSTREAM_KINDS = ["url", "document", "dataset", "instrument", "import", "thought"] as const;
/** The kinds a capture-only key may not name: a thought (whether one exists is a reader's to learn) and an import (the brain's own source row). */
export const UPSTREAM_READER_KINDS: ReadonlySet<string> = new Set(["thought", "import"]);
/** The status the database sets, and the words a caller may ask for (kept beside it where they differ). */
export const UPSTREAM_STATUSES = ["verified", "asserted", "unknown"] as const;
/** How an entry was closed: replaced (by its writer's later set, or for the brain's own by the import path), withdrawn, or found unavailable (which keeps it listed). */
export const UPSTREAM_CLOSE_REASONS = ["replaced", "withdrawn", "unavailable"] as const;
/** What withdraw_upstream may close an entry as. */
export const UPSTREAM_WITHDRAW_REASONS = ["withdrawn", "unavailable"] as const;
/** A mark read now: closed unavailable; a thought upstream gone or forgotten; a verified import whose source row moved. */
const UPSTREAM_MARKS = ["unavailable", "gone", "forgotten", "moved"] as const;
/** The most entries one write sends (190). */
export const UPSTREAMS_MAX = 20;

type UpstreamKind = (typeof UPSTREAM_KINDS)[number];
type UpstreamStatus = (typeof UPSTREAM_STATUSES)[number];

/** One entry a caller sends, as record_thought_upstreams takes it: the `upstreams` argument's shape (core/schemas.ts holds it). */
export type UpstreamInput = { kind: UpstreamKind; ref: string; version?: string; observed_at?: string; status?: UpstreamStatus };

/** One entry as 190's ob1_upstream_json gives it. */
export type UpstreamEntry = {
  id: string; kind: UpstreamKind; ref: string; version: string | null; observedAt: string | null;
  status: UpstreamStatus; askedStatus: UpstreamStatus | null;
  /** The key that wrote it, stamped from the key; null where the write named none. */
  writer: { name: string; agentId: string | null; kind: string | null; scope: string | null } | null;
  recordedAt: string; closedAt: string | null; closeReason: (typeof UPSTREAM_CLOSE_REASONS)[number] | null;
  closedBy: { name: string; agentId: string | null } | null;
  mark: (typeof UPSTREAM_MARKS)[number] | null;
};

/**
 * Why an upstream write raised, as a word a value carries: an answer of a shape this server does not read, a brain with
 * no record_thought_upstreams (before 190), a role without the grant on thought_upstreams (the support group's for the
 * server, the structure group's for the import path), or any other fault of the store's, its log saying which.
 */
export type UpstreamsFault = "answer_unread" | "no_record_upstreams" | "no_upstreams_grant" | "store_fault";

/**
 * record_thought_upstreams's answer. Written or unchanged: how many entries were added, closed (`replaced`) and kept,
 * and the writing key's entries as they stand, open or marked unavailable (record_import_upstream's: the thought's
 * verified imports). Refused: 190's code and what it named, or the server's UNAVAILABLE where the write gave no answer
 * this server reads; the thought standing as it was.
 */
export type UpstreamsWrite =
  | { ok: true; unchanged: boolean; added: number; closed: number; kept: number; entries: UpstreamEntry[] }
  | { ok: false; error: "BAD_ENTRIES"; reason: string }
  | { ok: false; error: "THOUGHT_NOT_FOUND" }
  | { ok: false; error: "FORGOTTEN"; forgottenAt: string | null }
  | { ok: false; error: "UPSTREAM_NOT_FOUND"; upstreams: { ref: string; forgotten: boolean }[] }
  /** The server's, not 190's: the write gave no answer this server reads. Retryable for store_fault alone, as a support record's. */
  | { ok: false; error: "UNAVAILABLE"; retryable: boolean; reason: UpstreamsFault };

/** withdraw_thought_upstream's answer: closed, closed already, or refused (no such entry; another key's, or the brain's own verified import, to a key not of operator kind). */
export type WithdrawUpstreamAnswer =
  | { outcome: "withdrawn" | "nothing_to_withdraw"; entry: UpstreamEntry }
  | { outcome: "refused"; code: "NOT_FOUND"; entry: null }
  | { outcome: "refused"; code: "NOT_YOURS"; entry: UpstreamEntry };

/** thought_upstreams's answer: the open entries and those closed unavailable, then the newest 100 closed otherwise. */
export type UpstreamsRead = { thoughtId: string; found: boolean; forgottenAt: string | null; entries: UpstreamEntry[]; history: UpstreamEntry[]; more: number };

function upstreamsFault(e: unknown): UpstreamsFault {
  if (/^(record_thought_upstreams|record_import_upstream|thought_upstreams) answered/.test(String((e as Error)?.message ?? ""))) return "answer_unread";
  if (missingFunction(e, "record_thought_upstreams") || missingFunction(e, "record_import_upstream")) return "no_record_upstreams";
  if (sqlState(e) === "42501") return "no_upstreams_grant";
  return "store_fault";
}

/** An upstream write that raised beside a write that landed, as the value UNAVAILABLE: its reason the server's word, retryable for a store's fault alone. */
export function upstreamsUnavailable(e: unknown): Extract<UpstreamsWrite, { error: "UNAVAILABLE" }> {
  const reason = upstreamsFault(e);
  return { ok: false, error: "UNAVAILABLE", retryable: reason === "store_fault", reason };
}

const obj = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const word = <T extends string>(words: readonly T[], v: unknown): T | undefined => (typeof v === "string" && (words as readonly string[]).includes(v) ? (v as T) : undefined);
const whole = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const textOrNull = (v: unknown): string | null | undefined => (v === null ? null : typeof v === "string" ? v : undefined);

/** One entry of 190's ob1_upstream_json; a shape or a word it does not name throws, naming the call. */
export function normaliseUpstreamEntry(r: unknown, what: string): UpstreamEntry {
  const o = obj(r);
  const kind = word(UPSTREAM_KINDS, o?.kind), status = word(UPSTREAM_STATUSES, o?.status);
  const asked = o?.asked_status === null ? null : word(UPSTREAM_STATUSES, o?.asked_status);
  const reason = o?.close_reason === null ? null : word(UPSTREAM_CLOSE_REASONS, o?.close_reason);
  const mark = o?.mark === null ? null : word(UPSTREAM_MARKS, o?.mark);
  const version = textOrNull(o?.version);
  if (!o || typeof o.id !== "string" || !kind || typeof o.ref !== "string" || !status || asked === undefined || reason === undefined
      || mark === undefined || version === undefined || o.recorded_at == null || (o.observed_at != null && typeof o.observed_at !== "string")
      || (o.closed_at != null && typeof o.closed_at !== "string")) {
    throw new Error(`${what} answered an entry this server cannot read`);
  }
  const w = o.writer === null ? null : obj(o.writer), c = o.closed_by == null ? null : obj(o.closed_by);
  if ((o.writer !== null && (!w || typeof w.name !== "string")) || (o.closed_by != null && (!c || typeof c.name !== "string"))) {
    throw new Error(`${what} answered an entry this server cannot read`);
  }
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: o.id, kind, ref: o.ref, version, observedAt: o.observed_at == null ? null : isoTimestamp(o.observed_at),
    status, askedStatus: asked,
    writer: w ? { name: w.name as string, agentId: str(w.agent_id), kind: str(w.kind), scope: str(w.scope) } : null,
    recordedAt: isoTimestamp(o.recorded_at), closedAt: o.closed_at == null ? null : isoTimestamp(o.closed_at), closeReason: reason,
    closedBy: c ? { name: c.name as string, agentId: str(c.agent_id) } : null,
    mark,
  };
}

const entriesOf = (v: unknown, what: string): UpstreamEntry[] => {
  if (!Array.isArray(v)) throw new Error(`${what} answered no entry list this server reads`);
  return v.map((e) => normaliseUpstreamEntry(e, what));
};

/** 190's record_thought_upstreams (or record_import_upstream) answer as an UpstreamsWrite; a shape or a word it does not name throws, naming the call. */
export function normaliseUpstreamsWrite(r: unknown, what: string): UpstreamsWrite {
  const o = obj(r);
  if (!o) throw new Error(`${what} answered no envelope this server reads`);
  if (o.ok === true) {
    const added = whole(o.added), closed = whole(o.closed), kept = whole(o.kept);
    if (added === undefined || closed === undefined || kept === undefined || typeof o.unchanged !== "boolean") throw new Error(`${what} answered a write this server cannot read`);
    return { ok: true, unchanged: o.unchanged, added, closed, kept, entries: entriesOf(o.entries, what) };
  }
  if (o.ok !== false) throw new Error(`${what} answered no envelope this server reads`);
  switch (o.error) {
    case "BAD_ENTRIES": if (typeof o.reason === "string") return { ok: false, error: "BAD_ENTRIES", reason: o.reason }; break;
    case "THOUGHT_NOT_FOUND": return { ok: false, error: "THOUGHT_NOT_FOUND" };
    case "FORGOTTEN": return { ok: false, error: "FORGOTTEN", forgottenAt: o.forgotten_at == null ? null : isoTimestamp(o.forgotten_at) };
    case "UPSTREAM_NOT_FOUND": {
      const ups = Array.isArray(o.upstreams) ? o.upstreams.map(obj) : undefined;
      if (ups?.length && ups.every((u) => u && typeof u.ref === "string" && typeof u.forgotten === "boolean")) {
        return { ok: false, error: "UPSTREAM_NOT_FOUND", upstreams: ups.map((u) => ({ ref: u!.ref as string, forgotten: u!.forgotten as boolean })) };
      }
      break;
    }
  }
  throw new Error(`${what} answered a refusal this server does not read`);
}

/** 190's withdraw_thought_upstream answer; a shape or a word it does not name throws. */
export function normaliseWithdrawUpstream(r: unknown, what: string): WithdrawUpstreamAnswer {
  const o = obj(r);
  if (o?.outcome === "withdrawn" || o?.outcome === "nothing_to_withdraw") return { outcome: o.outcome, entry: normaliseUpstreamEntry(o.entry, what) };
  if (o?.outcome === "refused" && o.code === "NOT_FOUND") return { outcome: "refused", code: "NOT_FOUND", entry: null };
  if (o?.outcome === "refused" && o.code === "NOT_YOURS") return { outcome: "refused", code: "NOT_YOURS", entry: normaliseUpstreamEntry(o.entry, what) };
  throw new Error(`${what} answered an outcome this server does not read`);
}

/** 190's thought_upstreams answer; a shape it does not name throws. */
export function normaliseUpstreamsRead(r: unknown, what: string): UpstreamsRead {
  const o = obj(r);
  const more = whole(o?.more);
  if (!o || typeof o.thought_id !== "string" || typeof o.found !== "boolean" || more === undefined || (o.forgotten_at != null && typeof o.forgotten_at !== "string")) {
    throw new Error(`${what} answered a read this server cannot read`);
  }
  return {
    thoughtId: o.thought_id, found: o.found, forgottenAt: o.forgotten_at == null ? null : isoTimestamp(o.forgotten_at),
    entries: entriesOf(o.entries, what), history: entriesOf(o.history, what), more,
  };
}

/** An upstream write as a db/ worker's tally counts it: `written`, `unchanged`, `refused <code>` or `not written <reason>`. */
export function upstreamsCounted(u: UpstreamsWrite): string {
  return u.ok ? (u.unchanged ? "unchanged" : "written") : u.error === "UNAVAILABLE" ? `not written ${u.reason}` : `refused ${u.error}`;
}
