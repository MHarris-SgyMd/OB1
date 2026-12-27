// Ticket approvals (SMD-5000 PR 1b): migration 174's calls as operations of the core, so the REST core and the MCP
// server answer them alike. The database decides every rule — who is a decider, the text approved (board-sync's copy,
// hashed), the same approval again, what is live — and this file asks the two things the server knows first (the key's
// scope, and whether its agent id is to hand), has the store send the envelope with the write scope stated, and turns
// 174's answers into values and refusals.
//
// The write scope is stated in the envelope because the server's own envelope states a scope for a capture key alone,
// and 174 refuses any but write (READ_ONLY_KEY: review pass 5 of PR 1a). A key without it is refused here, before the
// store, though over REST and MCP the manifest refuses a read key FORBIDDEN first (review pass 3). The read takes no
// actor: any key with the read tool reads every approval, reasons included.

import type { Principal } from "../auth.ts";
import { ApprovalInputRefused, type Approval, type ApprovalCopy, type ApprovalsRead, type TextClass } from "../approvals.ts";
import { asked, unattributedAs } from "./caller.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { actorOf } from "./writes.ts";

/** provenance: 176's class of the text approved, for a decider not of operator kind; null for an operator's. */
export type ApproveTicketResult = { outcome: "approved" | "unchanged"; approval: Approval; replaced: string | null; copy: ApprovalCopy | null; provenance: TextClass | null };
export type ApproveTicketCode = "WRITE_SCOPE_REQUIRED" | "APPROVAL_UNATTRIBUTED" | "REFUSED_NOT_A_DECIDER" | "REFUSED_NO_ACTIVE_KEY" | "APPROVAL_NO_BOARD_COPY" | "APPROVAL_TEXT_DIFFERS" | "REFUSED_UNTRUSTED_TEXT" | "REFUSED_AGENT_DECIDER_RULE" | "REFUSED_APPROVAL_INPUT";
export type WithdrawTicketApprovalResult = { outcome: "withdrawn" | "nothing_to_withdraw"; withdrawn: Approval[] };
export type WithdrawTicketApprovalCode = "WRITE_SCOPE_REQUIRED" | "APPROVAL_UNATTRIBUTED" | "REFUSED_APPROVAL_INPUT";
export type TicketApprovalsResult = ApprovalsRead;
export type TicketApprovalsCode = "REFUSED_APPROVAL_INPUT";

/** 115's ob1_work_claim_text cleaning alone, no case changed: core/text-provenance.ts matches a ticket key and a source's ref on it. */
export const cleanText = (s: string) => s.replace(/\p{Cc}/gu, " ").replace(/[\u00AD\u200B\u2060\uFEFF]/g, "").replace(/\s+/g, " ").trim();
/** A ticket key as a refusal names it when 174 or 176 answered none: the caller's, cleaned and upper-cased, the key they read. */
export const ticketOf = (s: string) => cleanText(s).toUpperCase();
/**
 * 174 answers READ_ONLY_KEY only when the envelope states no write scope, and every key reaching the store has it: the
 * envelope the store built lost it. A fault, never a caller told it has no write scope (review pass 1). 176's writers
 * too, as 176 reads the key through 174's ob1_approval_actor.
 */
export const lostScope = (what: string) => { throw new Error(`${what} answered READ_ONLY_KEY for a write key: the envelope the store sent states no write scope`); };
export const writeScopeRequired = (principal: Principal) => refuse({ code: "WRITE_SCOPE_REQUIRED", retryable: false, key: principal.name });
const inputRefused = (e: ApprovalInputRefused) => refuse({ code: "REFUSED_APPROVAL_INPUT", retryable: false, problem: e.problem, message: e.message });
/** 174 found no agent for the key: the registry knows none by its name, and the server holds none (registry_unknown). */
const unattributed = () => refuse({ code: "APPROVAL_UNATTRIBUTED", retryable: false, cause: "registry_unknown" });

export async function approveTicket(ctx: Ctx, principal: Principal, input: Input<"approve_ticket">): Promise<Outcome<ApproveTicketResult, ApproveTicketCode>> {
  if (principal.scope !== "write") return writeScopeRequired(principal);
  const away = unattributedAs("APPROVAL_UNATTRIBUTED", principal);
  if (away) return away;
  const a = await asked(ApprovalInputRefused, async () => (await ctx.store()).approveTicket({
    ticket: input.ticket, policy: input.policy, reasons: input.reasons,
    titleSha256: input.title_sha256?.trim().toLowerCase(), descriptionSha256: input.description_sha256?.trim().toLowerCase(),
    actor: actorOf(ctx, principal),
  }));
  if (a instanceof ApprovalInputRefused) return inputRefused(a);
  if ((a.outcome === "approved" || a.outcome === "unchanged") && a.approval) {
    return ok({ outcome: a.outcome, approval: a.approval, replaced: a.replaced, copy: a.copy, provenance: a.provenance });
  }
  const ticket = ticketOf(input.ticket);
  switch (a.code) {
    case "APPROVAL_UNATTRIBUTED": return unattributed();
    case "READ_ONLY_KEY": return lostScope("approve_ticket");
    case "NOT_A_DECIDER": return refuse({ code: "REFUSED_NOT_A_DECIDER", retryable: false, key: principal.name, kind: a.kind, agentId: a.agentId });
    case "NO_ACTIVE_KEY": return refuse({ code: "REFUSED_NO_ACTIVE_KEY", retryable: false, key: principal.name });
    case "NO_BOARD_COPY": {
      const problem = a.problem ?? "no_copy";
      // Never retryable: no_copy is also a ticket outside the boards board-sync reads, which no retry copies (review pass 2).
      return refuse({ code: "APPROVAL_NO_BOARD_COPY", retryable: false, ticket, problem });
    }
    case "TEXT_DIFFERS":
      if (a.differs && a.copy) return refuse({ code: "APPROVAL_TEXT_DIFFERS", retryable: false, ticket, differs: a.differs, copy: a.copy });
      break;
    // 176 (SMD-5001): a decider not of operator kind approves only trusted text.
    case "UNTRUSTED_TEXT":
      if (a.provenance) {
        const p = a.provenance;
        return refuse({ code: "REFUSED_UNTRUSTED_TEXT", retryable: false, ticket, textClass: p.class, why: p.why, outside: p.outside, unchecked: p.unchecked });
      }
      break;
    // 185 (SMD-5605): and, unless the operator vouched for it, only text an operator-kind key recorded, none of it recorded by
    // the decider's own agent, citing no ticket whose text breaks either. Each fact 185 gives, or a fault (review pass 1).
    case "AGENT_DECIDER_RULE":
      // Each word with its facts: its agent's records for decider_recorded_text alone, tickets for
      // cited_ticket_breaks_rule alone (review pass 3: an answer naming a word with an empty list was a refusal with
      // nothing in it).
      if (a.rules?.length && a.records && a.tickets
          && a.rules.includes("decider_recorded_text") === a.records.length > 0 && a.rules.includes("cited_ticket_breaks_rule") === a.tickets.length > 0) {
        return refuse({ code: "REFUSED_AGENT_DECIDER_RULE", retryable: false, ticket, rules: a.rules, recordIds: a.records, tickets: a.tickets });
      }
  }
  throw new Error("approve_ticket answered an outcome this server does not read");
}

export async function withdrawTicketApproval(ctx: Ctx, principal: Principal, input: Input<"withdraw_ticket_approval">): Promise<Outcome<WithdrawTicketApprovalResult, WithdrawTicketApprovalCode>> {
  if (principal.scope !== "write") return writeScopeRequired(principal);
  const away = unattributedAs("APPROVAL_UNATTRIBUTED", principal);
  if (away) return away;
  const a = await asked(ApprovalInputRefused, async () => (await ctx.store()).withdrawTicketApproval({ ticket: input.ticket, actor: actorOf(ctx, principal) }));
  if (a instanceof ApprovalInputRefused) return inputRefused(a);
  if (a.outcome === "withdrawn" || a.outcome === "nothing_to_withdraw") return ok({ outcome: a.outcome, withdrawn: a.withdrawn });
  if (a.code === "APPROVAL_UNATTRIBUTED") return unattributed();
  if (a.code === "READ_ONLY_KEY") return lostScope("withdraw_ticket_approval");
  throw new Error("withdraw_ticket_approval answered an outcome this server does not read");
}

export async function ticketApprovals(ctx: Ctx, _principal: Principal, input: Input<"ticket_approvals">): Promise<Outcome<TicketApprovalsResult, TicketApprovalsCode>> {
  // The cursor pages the listing alone: said here, before the store, in 174's words with the argument by its API name.
  if (input.ticket !== undefined && input.before_seq !== undefined) {
    return refuse({ code: "REFUSED_APPROVAL_INPUT", retryable: false, problem: "cursor", message: "before_seq pages the listing across tickets; a ticket's own read takes none" });
  }
  // The text is one ticket's (SMD-5658): the listing would carry every approved ticket's whole text in one answer.
  if (input.include_text && input.ticket === undefined) {
    return refuse({ code: "REFUSED_APPROVAL_INPUT", retryable: false, problem: "include_text", message: "include_text reads one ticket's text; name the ticket" });
  }
  const r = await asked(ApprovalInputRefused, async () => (await ctx.store()).ticketApprovals({ ticket: input.ticket, beforeSeq: input.before_seq, includeText: input.include_text === true }));
  if (r instanceof ApprovalInputRefused) return inputRefused(r);
  return ok(r);
}
