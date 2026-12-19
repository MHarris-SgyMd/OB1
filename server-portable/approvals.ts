// Ticket approvals (SMD-5000 PR 1b): migration 174's answers as the store's values. The database decides every rule —
// who is a decider, which text was approved, whether an approval is live — and these readers hold its jsonb to the
// shapes the server shows, an answer in any other shape a fault naming the call, never printed. In a file of its own, as
// deliverables.ts is, so the store's long file gains only its re-exports.
//
// Snake case in, camel case out (title_sha256 → titleSha256, not_live → notLive), as every value the server shows.

import { isoTimestamp } from "./store.ts";
import { isRecord } from "./is-record.ts";

/** Why an approval is not live (174's ob1_approval_read): closed (replaced, withdrawn), or its agent no decider now or holding no key not revoked. */
export const NOT_LIVE_REASONS = ["replaced", "withdrawn", "not_a_decider", "no_active_key"] as const;
export type NotLiveReason = (typeof NOT_LIVE_REASONS)[number];
/** Why the brain holds no readable copy of a ticket's text (174's ob1_approval_copy problem_code). */
export const COPY_PROBLEMS = ["no_copy", "media_type", "not_json", "shape"] as const;
export type CopyProblem = (typeof COPY_PROBLEMS)[number];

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
};
/** The brain's copy of a ticket's text: its two hashes and when it was copied. */
export type ApprovalCopy = { titleSha256: string; descriptionSha256: string; copiedAt: string; linearUpdatedAt: string | null };
/** Why there is no readable copy: the database's words and their code. */
export type CopyProblemOf = { problem: string; problemCode: CopyProblem };

/** The refusal codes 174's writers answer with. */
export const APPROVAL_REFUSAL_CODES = ["APPROVAL_UNATTRIBUTED", "READ_ONLY_KEY", "NOT_A_DECIDER", "NO_ACTIVE_KEY", "NO_BOARD_COPY", "TEXT_DIFFERS"] as const;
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
const HEX = /^[0-9a-f]{64}$/;
const obj = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const time = (v: unknown): string | null => (v === null || v === undefined ? null : isoTimestamp(v as string | Date));
const seqOf = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
const bad = (what: string, thing: string): never => { throw new Error(`${what} answered ${thing} this server cannot read`); };
const noEnvelope = (what: string): never => { throw new Error(`${what} answered no envelope this server reads`); };

/** One approval from 174's ob1_approval_json, with the read's three fields where it carries them. */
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
  }
  return out;
}

/** The copy's block: its hashes and time, or (on a read) why there is none. */
function copyOf(r: unknown, what: string): ApprovalCopy | CopyProblemOf | null {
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
  return {
    outcome, code: (o.code ?? null) as ApprovalRefusalCode | null, message: text(o.message),
    approval: o.approval == null ? null : normaliseApproval(o.approval, what),
    replaced: text(o.replaced), copy: copy as ApprovalCopy | null,
    differs: (differs ?? null) as ApproveAnswer["differs"], problem: (o.problem ?? null) as CopyProblem | null,
    kind: text(o.kind), agentId: text(o.agent_id),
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

/** ticket_approvals' jsonb as the store's ApprovalsRead: one ticket's read, or a page of the listing. */
export function normaliseApprovalsRead(r: unknown, what: string): ApprovalsRead {
  const o = obj(r);
  if (!o || !Array.isArray(o.approvals)) return bad(what, "a read");
  const approvals = (o.approvals as unknown[]).map((a) => normaliseApproval(a, what));
  if (typeof o.issue === "string") {
    const copy = copyOf(o.copy, what);
    const closedMore = seqOf(o.closed_more);
    if (!copy || typeof o.history_truncated !== "boolean" || closedMore === null) return bad(what, "a ticket's read");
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
