// Ticket text provenance (SMD-5001 PR 2): migration 176's three calls' answers as the store's values. The database
// decides every rule — who may record, which text a record names, the class of a text — and these readers hold its
// jsonb to the shapes the server shows, an answer in any other shape a fault naming the call, never printed. Beside
// approvals.ts, whose class reader (176's ob1_text_class), copy reader (174's ob1_approval_copy), source reader and
// small helpers they share.
//
// Snake case in, camel case out (title_sha256 → titleSha256, text_from → textFrom), as every value the server shows.

import { bad, COPY_PROBLEMS, copyOf, HEX, noEnvelope, normaliseTextClass, obj, seqOf, sourcesOf, text, time, type ApprovalCopy, type CopyProblem, type CopyProblemOf, type TextClass, type TextSource } from "./approvals.ts";

/** Where a record's text came from: board-sync's copy (the writer named no hashes) or the writer's own two hashes. */
export type TextFrom = "copy" | "writer";
/** The key that wrote a record, stamped from the key, never from an argument; kind the registry's at the time. */
export type ProvenanceWriter = { name: string; agentId: string; kind: string | null };
/** One provenance record as 176's ob1_text_record_json answers it; `thisText` the read's, absent from a writer's answer. */
export type ProvenanceRecord = {
  id: string;
  /** The order written. */
  seq: number;
  ticket: string;
  titleSha256: string;
  descriptionSha256: string;
  textFrom: TextFrom;
  /** The sources cited, each once, in the spelling 176 keeps (a sha lower-cased, a ticket key upper-cased…). */
  sources: TextSource[];
  /** The writer's words: data, trusted for nothing. */
  note: string | null;
  writer: ProvenanceWriter;
  recordedAt: string;
  closedAt: string | null;
  closeReason: "replaced" | "withdrawn" | null;
  /** The record that replaced this one. */
  closedBy: string | null;
  withdrawnBy: { name: string; agentId: string | null } | null;
  /** The read's: a record of the text the read named, open or closed (the open ones, closedAt null, are those its class counts). */
  thisText?: boolean;
  /**
   * The read's, the server's own: the record's hashes are the copy's now; null when the brain holds no readable copy. A
   * writer hashing what it sent rather than what Linear holds names a text the copy never holds (review pass 1).
   */
  matchesCopy?: boolean | null;
};
/** The text a writer's call named: its two hashes, from the copy or the writer, and, from the copy, when it was copied. */
export type RecordedText = { titleSha256: string; descriptionSha256: string; from: TextFrom; copiedAt: string | null; linearUpdatedAt: string | null };

/** The refusal codes 176's writers answer with. */
export const PROVENANCE_REFUSAL_CODES = ["PROVENANCE_UNATTRIBUTED", "READ_ONLY_KEY", "NO_ACTIVE_KEY", "NO_BOARD_COPY"] as const;
export type ProvenanceRefusalCode = (typeof PROVENANCE_REFUSAL_CODES)[number];

/** record_ticket_text's jsonb, read: recorded, unchanged (nothing written) or refused with its code. */
export type RecordTextAnswer = {
  outcome: "recorded" | "unchanged" | "refused";
  code: ProvenanceRefusalCode | null;
  message: string | null;
  record: ProvenanceRecord | null;
  /** Your earlier record of the same text, closed as replaced. */
  replaced: string | null;
  text: RecordedText | null;
  /** The text's class with this record counted. */
  class: TextClass | null;
  /** NO_BOARD_COPY: why. */
  problem: CopyProblem | null;
};
/** withdraw_ticket_text's jsonb, read. */
export type WithdrawTextAnswer = {
  outcome: "withdrawn" | "nothing_to_withdraw" | "refused";
  code: ProvenanceRefusalCode | null;
  message: string | null;
  record: ProvenanceRecord | null;
};
/**
 * ticket_text_provenance's jsonb, read: the copy or why there is none; the text read (named by its hashes, `pinned`,
 * or the copy's) and its class, both null with no hashes and no copy; the open records of that text whole and the
 * newest 100 of the rest, oldest first, `more` counting those left out.
 */
export type ProvenanceRead = {
  ticket: string;
  copy: ApprovalCopy | CopyProblemOf;
  text: { titleSha256: string; descriptionSha256: string; from: "pinned" | "copy" } | null;
  class: TextClass | null;
  records: ProvenanceRecord[];
  historyTruncated: boolean;
  more: number;
};

const CODES = new Set<string>(PROVENANCE_REFUSAL_CODES);
const PROBLEMS = new Set<string>(COPY_PROBLEMS);

/** One record from 176's ob1_text_record_json, with the read's `this_text` where it carries it. */
export function normaliseProvenanceRecord(r: unknown, what: string): ProvenanceRecord {
  const o = obj(r);
  const w = obj(o?.writer);
  const seq = seqOf(o?.seq);
  if (!o || !w || typeof o.id !== "string" || seq === null || typeof o.issue !== "string"
      || typeof o.title_sha256 !== "string" || !HEX.test(o.title_sha256) || typeof o.description_sha256 !== "string" || !HEX.test(o.description_sha256)
      || (o.text_from !== "copy" && o.text_from !== "writer") || o.recorded_at == null || typeof w.name !== "string" || typeof w.agent_id !== "string"
      || (o.close_reason != null && o.close_reason !== "replaced" && o.close_reason !== "withdrawn") || (o.this_text !== undefined && typeof o.this_text !== "boolean")) {
    return bad(what, "a provenance record");
  }
  const wb = obj(o.withdrawn_by);
  const out: ProvenanceRecord = {
    id: o.id, seq, ticket: o.issue, titleSha256: o.title_sha256, descriptionSha256: o.description_sha256, textFrom: o.text_from,
    sources: sourcesOf(o.sources ?? [], what), note: text(o.note),
    writer: { name: w.name, agentId: w.agent_id, kind: text(w.kind) },
    recordedAt: time(o.recorded_at) as string, closedAt: time(o.closed_at),
    closeReason: (o.close_reason ?? null) as ProvenanceRecord["closeReason"], closedBy: text(o.closed_by),
    withdrawnBy: wb && typeof wb.name === "string" ? { name: wb.name, agentId: text(wb.agent_id) } : null,
  };
  if (typeof o.this_text === "boolean") out.thisText = o.this_text;
  return out;
}

/** A writer's text block: the two hashes and where they came from, the copy's times when from it. */
function recordedTextOf(r: unknown, what: string): RecordedText | null {
  const o = obj(r);
  if (!o) return null;
  if (typeof o.title_sha256 !== "string" || !HEX.test(o.title_sha256) || typeof o.description_sha256 !== "string" || !HEX.test(o.description_sha256)
      || (o.from !== "copy" && o.from !== "writer")) {
    return bad(what, "a text");
  }
  return { titleSha256: o.title_sha256, descriptionSha256: o.description_sha256, from: o.from, copiedAt: time(o.copied_at), linearUpdatedAt: text(o.linear_updated_at) };
}

/** record_ticket_text's jsonb as the store's RecordTextAnswer; an outcome or code 176 does not name throws. */
export function normaliseRecordTextAnswer(r: unknown, what: string): RecordTextAnswer {
  const o = obj(r);
  const outcome = o?.outcome;
  if (!o || (outcome !== "recorded" && outcome !== "unchanged" && outcome !== "refused") || (o.code != null && !CODES.has(o.code as string))
      || ((outcome === "refused") !== (typeof o.code === "string")) || (outcome !== "refused" && (o.record == null || o.text == null || o.class == null))) {
    return noEnvelope(what);
  }
  if (o.problem != null && !PROBLEMS.has(o.problem as string)) return bad(what, "a copy problem");
  return {
    outcome, code: (o.code ?? null) as ProvenanceRefusalCode | null, message: text(o.message),
    record: o.record == null ? null : normaliseProvenanceRecord(o.record, what),
    replaced: text(o.replaced), text: recordedTextOf(o.text, what),
    class: o.class == null ? null : normaliseTextClass(o.class, what),
    problem: (o.problem ?? null) as CopyProblem | null,
  };
}

/** withdraw_ticket_text's jsonb as the store's WithdrawTextAnswer. */
export function normaliseWithdrawTextAnswer(r: unknown, what: string): WithdrawTextAnswer {
  const o = obj(r);
  const outcome = o?.outcome;
  if (!o || (outcome !== "withdrawn" && outcome !== "nothing_to_withdraw" && outcome !== "refused") || (o.code != null && !CODES.has(o.code as string))
      || ((outcome === "refused") !== (typeof o.code === "string")) || ((outcome === "withdrawn") !== (o.record != null))) {
    return noEnvelope(what);
  }
  return {
    outcome, code: (o.code ?? null) as ProvenanceRefusalCode | null, message: text(o.message),
    record: o.record == null ? null : normaliseProvenanceRecord(o.record, what),
  };
}

/** ticket_text_provenance's jsonb as the store's ProvenanceRead. */
export function normaliseProvenanceRead(r: unknown, what: string): ProvenanceRead {
  const o = obj(r);
  const copy = copyOf(o?.copy, what);
  const more = seqOf(o?.more);
  if (!o || typeof o.issue !== "string" || !copy || !Array.isArray(o.records) || typeof o.history_truncated !== "boolean" || more === null) return bad(what, "a read");
  let read: ProvenanceRead["text"] = null;
  if (o.text != null) {
    const t = obj(o.text);
    if (!t || typeof t.title_sha256 !== "string" || !HEX.test(t.title_sha256) || typeof t.description_sha256 !== "string" || !HEX.test(t.description_sha256)
        || (t.from !== "pinned" && t.from !== "copy")) {
      return bad(what, "a read's text");
    }
    read = { titleSha256: t.title_sha256, descriptionSha256: t.description_sha256, from: t.from };
  }
  // A class exactly when a text was read (176 answers both or neither).
  if ((read === null) !== (o.class == null)) return bad(what, "a read's class");
  return {
    ticket: o.issue, copy, text: read, class: o.class == null ? null : normaliseTextClass(o.class, what),
    records: (o.records as unknown[]).map((x) => {
      const rec = normaliseProvenanceRecord(x, what);
      rec.matchesCopy = "titleSha256" in copy ? rec.titleSha256 === copy.titleSha256 && rec.descriptionSha256 === copy.descriptionSha256 : null;
      return rec;
    }),
    historyTruncated: o.history_truncated, more,
  };
}

/** Which argument a 22023 from 176 names, by its message's opening words (176's, and 115's for a ticket key and a note). */
export type ProvenanceProblem = "ticket" | "sources" | "note" | "pin" | "other";
export function provenanceProblemOf(message: string): ProvenanceProblem {
  if (/^not a ticket key\b/.test(message)) return "ticket";
  if (/^(?:sources must be|at most \d+ sources|each source is|a source's kind is|a source of kind|a source's ref is at most)/.test(message)) return "sources";
  if (/^a note is at most/.test(message)) return "note";
  if (/^(?:record_ticket_text|ticket_text_provenance): (?:name a text by both|a hash is sha256)/.test(message)) return "pin";
  return "other";
}

/**
 * A malformed argument 176 refused (SQLSTATE 22023), with the argument it names and the database's words. Its raises
 * about the server's own envelope (approvals.ts's APPROVAL_SERVER_RAISE: 176 reads the key through 174's
 * ob1_approval_actor) are not this: the store's fault.
 */
export class ProvenanceInputRefused extends Error {
  constructor(readonly problem: ProvenanceProblem, message: string) {
    super(message);
    this.name = "ProvenanceInputRefused";
  }
}
