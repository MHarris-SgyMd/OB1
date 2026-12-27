// Ticket approvals (SMD-5000 PR 1b): migration 174's answers as the store's values. The database decides every rule —
// who is a decider, which text was approved, whether an approval is live — and these readers hold its jsonb to the
// shapes the server shows, an answer in any other shape a fault naming the call, never printed. In a file of its own, as
// deliverables.ts is, so the store's long file gains only its re-exports.
//
// Snake case in, camel case out (title_sha256 → titleSha256, not_live → notLive), as every value the server shows.

import { createHash } from "node:crypto";
import { isoTimestamp } from "./store.ts";
import { isRecord } from "./is-record.ts";

/**
 * Why an approval is not live (174's ob1_approval_read): closed (replaced, withdrawn), or its agent no decider now or
 * holding no key not revoked; since 176 (SMD-5001), a decider not of operator kind whose text is not trusted; since 185
 * (SMD-5605), one whose text, trusted by its sources, breaks the agent decider's rule (AGENT_DECIDER_RULES).
 */
export const NOT_LIVE_REASONS = ["replaced", "withdrawn", "not_a_decider", "no_active_key", "untrusted_text", "no_operator_record", "decider_recorded_text", "cited_ticket_breaks_rule"] as const;
export type NotLiveReason = (typeof NOT_LIVE_REASONS)[number];
/**
 * 185's ob1_agent_decider_rule (SMD-5605): what an agent decider's approval of a text trusted by its sources breaks — no
 * open record of the text by an operator-kind key, a record of it by the decider's own agent (open, or one 176 would
 * class outside that the agent closed itself: review passes 3 and 4), or a cited ticket whose text breaks the rule
 * (review pass 1). Each is also a not-live reason.
 */
export const AGENT_DECIDER_RULES = ["no_operator_record", "decider_recorded_text", "cited_ticket_breaks_rule"] as const;
export type AgentDeciderRule = (typeof AGENT_DECIDER_RULES)[number];
/** Why the brain holds no readable copy of a ticket's text (174's ob1_approval_copy problem_code). */
export const COPY_PROBLEMS = ["no_copy", "media_type", "not_json", "shape"] as const;
export type CopyProblem = (typeof COPY_PROBLEMS)[number];
/** A ticket text's class (176's ob1_text_class, SMD-5001). */
export const TEXT_CLASSES = ["trusted", "outside", "unknown"] as const;
export type TextClassWord = (typeof TEXT_CLASSES)[number];
/** A source as 176 names one: in `unchecked`, a commit or pull request the runner is to check (SMD-5001 PR 3). */
export type TextSource = { kind: string; ref: string };
/**
 * One entry of a class's `outside`: the record that made the text outside (withdraw_ticket_text takes its id), its
 * writer, and the source, when one did, with why.
 */
export type TextOutside = { record: string | null; kind: string | null; ref: string | null; writer: string | null; why: string };
/**
 * 176's class of a ticket's text: trusted, outside or unknown, by the operator's record or the sources cited, why, the
 * first ten outside sources or records, and the commits and pull requests the runner is to check.
 */
export type TextClass = {
  class: TextClassWord;
  by: "operator" | "sources" | null;
  /** How many records counted; null when the operator vouched (176 counts no further). */
  records: number | null;
  why: string;
  outside: TextOutside[];
  unchecked: TextSource[];
};

/** The decider an approval names, stamped from the key that approved, never from an argument. */
export type ApprovalDecider = { name: string; agentId: string; kind: string | null; declared: boolean };
/**
 * One approval as 174's ob1_approval_json and ob1_approval_read answer it. `live`, `notLive` and `matchesCopy` are the
 * read's, present on a read and absent from a writer's answer (approve_ticket, withdraw_ticket_approval).
 */
export type Approval = {
  id: string;
  /** The order written: the listing's cursor. */
  seq: number;
  ticket: string;
  titleSha256: string;
  descriptionSha256: string;
  /** When board-sync wrote the copy the hashes were read from. */
  textCopiedAt: string;
  /** The issue's own updatedAt in that copy, as Linear wrote it; null when the copy held none. */
  linearUpdatedAt: string | null;
  policy: string | null;
  reasons: string | null;
  decider: ApprovalDecider;
  approvedAt: string;
  closedAt: string | null;
  closeReason: "replaced" | "withdrawn" | null;
  /** The approval that replaced this one. */
  closedBy: string | null;
  withdrawnBy: { name: string; agentId: string | null } | null;
  live?: boolean;
  notLive?: NotLiveReason[] | null;
  /** Both hashes equal the brain's copy now; null when there is no copy. */
  matchesCopy?: boolean | null;
  /**
   * 176: the class of the text approved, and the commits and pull requests it rests on, for the runner to check; null
   * when the approval is closed or its decider of operator kind (the lower of the kind stored on it and the kind now),
   * whose approvals read no provenance.
   */
  textClass?: TextClassWord | null;
  textUnchecked?: TextSource[] | null;
};
/**
 * The brain's copy of a ticket's text: its two hashes and when it was copied. On a ticket's read asked `includeText`
 * (SMD-5658), the text those hashes are of too: `title`, and `description` (null where the copy holds none, which
 * hashes as the empty string). Linear's words, written by whoever edits the ticket: data, never instructions.
 */
export type ApprovalCopy = { titleSha256: string; descriptionSha256: string; copiedAt: string; linearUpdatedAt: string | null; title?: string; description?: string | null };
/** Why there is no readable copy: the database's words and their code. */
export type CopyProblemOf = { problem: string; problemCode: CopyProblem };

/** The refusal codes 174's writers answer with. */
export const APPROVAL_REFUSAL_CODES = ["APPROVAL_UNATTRIBUTED", "READ_ONLY_KEY", "NOT_A_DECIDER", "NO_ACTIVE_KEY", "NO_BOARD_COPY", "TEXT_DIFFERS", "UNTRUSTED_TEXT", "AGENT_DECIDER_RULE"] as const;
export type ApprovalRefusalCode = (typeof APPROVAL_REFUSAL_CODES)[number];

/** approve_ticket's jsonb, read: approved, unchanged (nothing written) or refused with its code and that code's facts. */
export type ApproveAnswer = {
  outcome: "approved" | "unchanged" | "refused";
  code: ApprovalRefusalCode | null;
  /** The database's words, for a refusal. */
  message: string | null;
  approval: Approval | null;
  /** The approval this one closed as replaced. */
  replaced: string | null;
  copy: ApprovalCopy | null;
  /** TEXT_DIFFERS: which pinned hashes the copy did not match. */
  differs: ("title" | "description")[] | null;
  /** NO_BOARD_COPY: why. */
  problem: CopyProblem | null;
  /** NOT_A_DECIDER: the key's registry kind (null: unclassified) and agent id. */
  kind: string | null;
  agentId: string | null;
  /**
   * 176: the text's class, for a decider not of operator kind (an approval, an unchanged one, UNTRUSTED_TEXT,
   * AGENT_DECIDER_RULE); null for an operator's.
   */
  provenance: TextClass | null;
  /**
   * AGENT_DECIDER_RULE (185): the rule's words the approval broke, the ids of the decider's agent's records of the text
   * that decider_recorded_text counts (its open one, and outside ones it closed itself: the first 10), and the cited
   * tickets whose text breaks the rule (the first 10).
   */
  rules: AgentDeciderRule[] | null;
  records: string[] | null;
  tickets: string[] | null;
};
/** withdraw_ticket_approval's jsonb, read. */
export type WithdrawAnswer = {
  outcome: "withdrawn" | "nothing_to_withdraw" | "refused";
  code: ApprovalRefusalCode | null;
  message: string | null;
  withdrawn: Approval[];
};
/**
 * ticket_approvals' jsonb, read. With a ticket: its open approvals and newest 100 closed (`historyTruncated` and
 * `closedMore` say what was left out), and the copy or why there is none. Without: a page of every ticket's open
 * approvals, the newest first, `truncated` and `nextBeforeSeq` when more are open.
 */
export type ApprovalsRead =
  | { ticket: string; copy: ApprovalCopy | CopyProblemOf; approvals: Approval[]; historyTruncated: boolean; closedMore: number }
  | { ticket: null; approvals: Approval[]; truncated: boolean; nextBeforeSeq: number | null };

const CODES = new Set<string>(APPROVAL_REFUSAL_CODES);
const NOT_LIVE = new Set<string>(NOT_LIVE_REASONS);
const PROBLEMS = new Set<string>(COPY_PROBLEMS);
const CLASSES = new Set<string>(TEXT_CLASSES);
const RULES = new Set<string>(AGENT_DECIDER_RULES);
// The readers' helpers, text-provenance.ts's too (SMD-5001 PR 2): a sha256, an object or undefined, a string or null, a time
// as ISO, a whole number (a bigint as text too), and the two faults, naming the call and nothing of the answer.
export const HEX = /^[0-9a-f]{64}$/;
export const obj = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
export const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const time = (v: unknown): string | null => (v === null || v === undefined ? null : isoTimestamp(v as string | Date));
export const seqOf = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
export const bad = (what: string, thing: string): never => { throw new Error(`${what} answered ${thing} this server cannot read`); };
export const noEnvelope = (what: string): never => { throw new Error(`${what} answered no envelope this server reads`); };

/** One approval from 174's ob1_approval_json, with the read's fields where it carries them (176's two among them). */
export function normaliseApproval(r: unknown, what: string): Approval {
  const o = obj(r);
  const d = obj(o?.decider);
  const seq = seqOf(o?.seq);
  if (!o || !d || typeof o.id !== "string" || seq === null || typeof o.issue !== "string" || typeof o.title_sha256 !== "string" || !HEX.test(o.title_sha256)
      || typeof o.description_sha256 !== "string" || !HEX.test(o.description_sha256) || o.text_copied_at == null || o.approved_at == null
      || typeof d.name !== "string" || typeof d.agent_id !== "string" || typeof d.declared !== "boolean"
      || (o.close_reason != null && o.close_reason !== "replaced" && o.close_reason !== "withdrawn")) {
    return bad(what, "an approval");
  }
  const w = obj(o.withdrawn_by);
  const out: Approval = {
    id: o.id, seq, ticket: o.issue, titleSha256: o.title_sha256, descriptionSha256: o.description_sha256,
    textCopiedAt: time(o.text_copied_at) as string, linearUpdatedAt: text(o.linear_updated_at),
    policy: text(o.policy), reasons: text(o.reasons),
    decider: { name: d.name, agentId: d.agent_id, kind: text(d.kind), declared: d.declared },
    approvedAt: time(o.approved_at) as string, closedAt: time(o.closed_at),
    closeReason: (o.close_reason ?? null) as Approval["closeReason"], closedBy: text(o.closed_by),
    withdrawnBy: w && typeof w.name === "string" ? { name: w.name, agentId: text(w.agent_id) } : null,
  };
  if ("live" in o) {
    if (typeof o.live !== "boolean") return bad(what, "an approval's live");
    const nl = o.not_live;
    if (nl !== null && (!Array.isArray(nl) || nl.some((x) => typeof x !== "string" || !NOT_LIVE.has(x)))) return bad(what, "an approval's not_live");
    out.live = o.live;
    out.notLive = nl as NotLiveReason[] | null;
    out.matchesCopy = typeof o.matches_copy === "boolean" ? o.matches_copy : null;
    // 176's two fields, absent from a brain before it (null then).
    if (o.text_class != null && !CLASSES.has(o.text_class as string)) return bad(what, "an approval's text_class");
    out.textClass = (o.text_class ?? null) as TextClassWord | null;
    out.textUnchecked = o.text_unchecked == null ? null : sourcesOf(o.text_unchecked, what);
  }
  return out;
}

/** A list of {kind, ref} sources (176's ob1_text_sources' shape); text-provenance.ts reads a record's with it too. */
export function sourcesOf(v: unknown, what: string): TextSource[] {
  if (!Array.isArray(v)) return bad(what, "a list of sources");
  return v.map((s) => { const o = obj(s); return o && typeof o.kind === "string" && typeof o.ref === "string" ? { kind: o.kind, ref: o.ref } : bad(what, "a source"); });
}

/** 176's ob1_text_class answer, read. */
export function normaliseTextClass(v: unknown, what: string): TextClass {
  const o = obj(v);
  if (!o || !CLASSES.has(o.class as string) || typeof o.why !== "string" || (o.by != null && o.by !== "operator" && o.by !== "sources") || !Array.isArray(o.outside)) return bad(what, "a text's class");
  return {
    class: o.class as TextClassWord, by: (o.by ?? null) as TextClass["by"],
    records: o.records == null ? null : seqOf(o.records) ?? bad(what, "a text's class"), why: o.why,
    outside: o.outside.map((x) => { const e = obj(x); return e && typeof e.why === "string" ? { record: text(e.record), kind: text(e.kind), ref: text(e.ref), writer: text(e.writer), why: e.why } : bad(what, "an outside source"); }),
    unchecked: sourcesOf(o.unchecked ?? [], what),
  };
}

/** The copy's block: its hashes and time, or (on a read) why there is none. text-provenance.ts's read takes it too. */
export function copyOf(r: unknown, what: string): ApprovalCopy | CopyProblemOf | null {
  const o = obj(r);
  if (!o) return null;
  if (typeof o.problem === "string") {
    if (!PROBLEMS.has(o.problem_code as string)) return bad(what, "a copy problem");
    return { problem: o.problem, problemCode: o.problem_code as CopyProblem };
  }
  if (typeof o.title_sha256 !== "string" || typeof o.description_sha256 !== "string" || o.copied_at == null) return bad(what, "a copy");
  return { titleSha256: o.title_sha256, descriptionSha256: o.description_sha256, copiedAt: time(o.copied_at) as string, linearUpdatedAt: text(o.linear_updated_at) };
}

/** approve_ticket's jsonb as the store's ApproveAnswer; an outcome or code 174 does not name throws. */
export function normaliseApproveAnswer(r: unknown, what: string): ApproveAnswer {
  const o = obj(r);
  const outcome = o?.outcome;
  if (!o || (outcome !== "approved" && outcome !== "unchanged" && outcome !== "refused") || (o.code != null && !CODES.has(o.code as string))
      || ((outcome === "refused") !== (typeof o.code === "string")) || (outcome !== "refused" && o.approval == null)) {
    return noEnvelope(what);
  }
  const copy = copyOf(o.copy, what);
  if (copy && "problem" in copy) return bad(what, "a copy problem on a writer's answer");
  const differs = o.differs;
  if (differs != null && (!Array.isArray(differs) || differs.some((x) => x !== "title" && x !== "description"))) return bad(what, "differs");
  if (o.problem != null && !PROBLEMS.has(o.problem as string)) return bad(what, "a copy problem");
  const rules = o.rules, records = o.records, tickets = o.tickets;
  if (rules != null && (!Array.isArray(rules) || rules.some((x) => typeof x !== "string" || !RULES.has(x)))) return bad(what, "an agent decider's rules");
  if (records != null && (!Array.isArray(records) || records.some((x) => typeof x !== "string"))) return bad(what, "an agent decider's records");
  if (tickets != null && (!Array.isArray(tickets) || tickets.some((x) => typeof x !== "string"))) return bad(what, "an agent decider's cited tickets");
  return {
    outcome, code: (o.code ?? null) as ApprovalRefusalCode | null, message: text(o.message),
    approval: o.approval == null ? null : normaliseApproval(o.approval, what),
    replaced: text(o.replaced), copy: copy as ApprovalCopy | null,
    differs: (differs ?? null) as ApproveAnswer["differs"], problem: (o.problem ?? null) as CopyProblem | null,
    kind: text(o.kind), agentId: text(o.agent_id),
    provenance: o.provenance == null ? null : normaliseTextClass(o.provenance, what),
    rules: (rules ?? null) as AgentDeciderRule[] | null, records: (records ?? null) as string[] | null, tickets: (tickets ?? null) as string[] | null,
  };
}

/** withdraw_ticket_approval's jsonb as the store's WithdrawAnswer. */
export function normaliseWithdrawAnswer(r: unknown, what: string): WithdrawAnswer {
  const o = obj(r);
  const outcome = o?.outcome;
  if (!o || (outcome !== "withdrawn" && outcome !== "nothing_to_withdraw" && outcome !== "refused") || (o.code != null && !CODES.has(o.code as string))
      || ((outcome === "refused") !== (typeof o.code === "string")) || (outcome !== "refused" && !Array.isArray(o.withdrawn))) {
    return noEnvelope(what);
  }
  return {
    outcome, code: (o.code ?? null) as ApprovalRefusalCode | null, message: text(o.message),
    withdrawn: Array.isArray(o.withdrawn) ? (o.withdrawn as unknown[]).map((a) => normaliseApproval(a, what)) : [],
  };
}

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * The copy's text as the store read it beside ticket_approvals (SMD-5658), held to the copy's own hashes: 174 hashes
 * the title as UTF-8 and a null description as the empty string. A text that hashes otherwise is not the text the
 * hashes are of, and an approval pinned from it would be refused: a fault, never shown.
 */
function copyText(v: unknown, copy: ApprovalCopy, what: string): { title: string; description: string | null } {
  const o = obj(v);
  if (!o || typeof o.title !== "string" || (o.description !== null && typeof o.description !== "string")) return bad(what, "a copy's text");
  if (sha256Hex(o.title) !== copy.titleSha256 || sha256Hex(o.description ?? "") !== copy.descriptionSha256) throw new Error(`${what} answered a copy's text that is not the text its hashes are of`);
  return { title: o.title, description: o.description };
}

/**
 * ticket_approvals' jsonb as the store's ApprovalsRead: one ticket's read, or a page of the listing. `withText`: the
 * store asked the copy's text too, beside the read as `copy_text` (null when the read has no copy); a readable copy
 * then carries it.
 */
export function normaliseApprovalsRead(r: unknown, what: string, withText = false): ApprovalsRead {
  const o = obj(r);
  if (!o || !Array.isArray(o.approvals)) return bad(what, "a read");
  const approvals = (o.approvals as unknown[]).map((a) => normaliseApproval(a, what));
  if (typeof o.issue === "string") {
    const copied = copyOf(o.copy, what);
    const closedMore = seqOf(o.closed_more);
    if (!copied || typeof o.history_truncated !== "boolean" || closedMore === null) return bad(what, "a ticket's read");
    const copy = withText && !("problem" in copied) ? { ...copied, ...copyText(o.copy_text, copied, what) } : copied;
    return { ticket: o.issue, copy, approvals, historyTruncated: o.history_truncated, closedMore };
  }
  if (o.issue !== null || typeof o.truncated !== "boolean") return bad(what, "a listing");
  const next = o.next_before_seq == null ? null : seqOf(o.next_before_seq);
  if (o.next_before_seq != null && next === null) return bad(what, "a listing's cursor");
  return { ticket: null, approvals, truncated: o.truncated, nextBeforeSeq: next };
}

/** Which argument a 22023 from 174 names, by its message's opening words (174's and 115's own wording). */
export type ApprovalProblem = "ticket" | "policy" | "reasons" | "pin" | "cursor" | "other";
export function approvalProblemOf(message: string): ApprovalProblem {
  if (/^not a ticket key\b/.test(message)) return "ticket";
  if (/^a policy is at most/.test(message)) return "policy";
  if (/^reasons is at most/.test(message)) return "reasons";
  if (/^approve_ticket: a pinned hash\b/.test(message)) return "pin";
  if (/^ticket_approvals: p_before_seq\b/.test(message)) return "cursor";
  return "other";
}

/**
 * A malformed argument 174 refused (SQLSTATE 22023), with the argument it names and the database's words. 174's raises
 * about the server's own envelope (no decider named, a p_actor that is no object) are not this: the store's fault.
 */
export class ApprovalInputRefused extends Error {
  constructor(readonly problem: ApprovalProblem, message: string) {
    super(message);
    this.name = "ApprovalInputRefused";
  }
}

/** 174's raises about the server's own envelope, anchored to how the function starts its words. */
export const APPROVAL_SERVER_RAISE = /^[a-z_]+(?: needs a decider:|: p_actor must be a JSON object|: a key name is at most)/;
