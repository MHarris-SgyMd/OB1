// Ticket text provenance (SMD-5001 PR 2): migration 176's three calls as operations of the core, so the REST core and
// the MCP server answer them alike. The database decides every rule — who may record (a write key whose agent holds a
// key not revoked), which text a record names (the writer's two hashes, or board-sync's copy), the class of a text —
// and this file asks the two things the server knows first (the key's scope, and whether its agent id is to hand), has
// the store send the envelope with the write scope stated, and turns 176's answers into values and refusals.
//
// As approvals.ts does (core/approvals.ts): the write scope is stated in the envelope, as 176 reads the key through
// 174's ob1_approval_actor and refuses any but write (READ_ONLY_KEY); a key without it is refused here, before the
// store. The read takes no actor: any key with the read tool reads every record, notes included.

import type { Principal } from "../auth.ts";
import type { TextClass } from "../approvals.ts";
import { ProvenanceInputRefused, type ProvenanceRead, type ProvenanceRecord, type RecordedText } from "../text-provenance.ts";
import { cleanText, lostScope, ticketOf, writeScopeRequired } from "./approvals.ts";
import { asked, unattributedAs } from "./caller.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { actorOf } from "./writes.ts";

/** class: the text's class with this record counted (176's ob1_text_class). */
export type RecordTicketTextResult = { outcome: "recorded" | "unchanged"; record: ProvenanceRecord; replaced: string | null; text: RecordedText; class: TextClass };
export type RecordTicketTextCode = "WRITE_SCOPE_REQUIRED" | "PROVENANCE_UNATTRIBUTED" | "REFUSED_NO_ACTIVE_KEY" | "PROVENANCE_NO_BOARD_COPY" | "REFUSED_PROVENANCE_INPUT";
export type WithdrawTicketTextResult = { outcome: "withdrawn" | "nothing_to_withdraw"; record: ProvenanceRecord | null };
export type WithdrawTicketTextCode = "WRITE_SCOPE_REQUIRED" | "PROVENANCE_UNATTRIBUTED";
export type TicketTextProvenanceResult = ProvenanceRead;
export type TicketTextProvenanceCode = "REFUSED_PROVENANCE_INPUT";

const inputRefused = (e: ProvenanceInputRefused) => refuse({ code: "REFUSED_PROVENANCE_INPUT", retryable: false, problem: e.problem, message: e.message });
/** 176 found no agent for the key: the registry knows none by its name, and the server holds none (registry_unknown). */
const unattributed = () => refuse({ code: "PROVENANCE_UNATTRIBUTED", retryable: false, cause: "registry_unknown" });
/**
 * The shapes 176 reads a source of a known kind in (ob1_text_source_class), each matched as 176 matches it: on the ref
 * cleaned as 115 cleans it and never upper-cased, its letters ASCII ranges written out, for JavaScript's upper-casing
 * maps some other letters onto ASCII ones (U+017F to S, U+0131 to I) where 176's match does not (review pass 2). 176
 * classes a ref of a known kind in any other shape outside, which taints the text for every decider but the operator; a
 * pull request given as its URL is the likely slip, so the server refuses it, naming the shapes and kind `url` (review
 * pass 1).
 */
const SOURCE_SHAPES: Record<string, { shape: RegExp; words: string }> = {
  thought: { shape: /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/, words: "a thought's id (a uuid)" },
  commit: { shape: /^[0-9A-Fa-f]{7,40}$/, words: "a sha, 7 to 40 hexadecimal digits" },
  pr: { shape: /^(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#)?[1-9][0-9]{0,9}$/, words: "12, #12 or owner/repo#12" },
  ticket: { shape: /^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$/, words: "a ticket key such as SMD-3379" },
};
/**
 * A caller's text in a refusal: JSON-quoted, and every character outside printable ASCII written as its code point
 * (`\u{200E}`), so a bidi mark, a non-breaking hyphen or a C1 control is seen rather than hidden or dropped by the
 * words' one-line cleaning (review pass 4).
 */
// The backslash is String.fromCharCode(92): this file's editing tools turn a typed backslash-u into the character itself.
const shown = (s: string, max: number) =>
  JSON.stringify(s.slice(0, max)).replace(/[^\x20-\x7e]/gu, (c) => `${String.fromCharCode(92)}u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`);
/**
 * The first source the server refuses before 176, in words; null when none (review passes 1-4):
 * - a kind that is not ASCII letters and underscores once its spaces are trimmed (176 folds a kind as
 *   lower(btrim(kind)), and Postgres's lower() maps some other letters onto ASCII ones where JavaScript's does not,
 *   U+0130 to i: a kind folded apart here would pass this check and be classed outside there);
 * - a ref of a known kind in no shape 176 reads for it (the table looked up by its own keys alone: `constructor` is
 *   no kind of it);
 * - a ticket citing itself, which 176 classes outside once the copy holds the text: the cited ticket's class is read
 *   from the record citing it, one level down, where a cited ticket counts as outside.
 * A ticket key 115 would refuse is left to 176, which names it (`ticket`), before any source is read (review pass 4).
 */
function misshapen(ticket: string, sources: { kind: string; ref: string }[] | undefined): string | null {
  const key = cleanText(ticket);
  if (!SOURCE_SHAPES.ticket.shape.test(key)) return null;
  for (const x of sources ?? []) {
    const trimmed = x.kind.replace(/^ +| +$/g, "");
    if (!/^[A-Za-z_]+$/.test(trimmed)) return `a source's kind is a word of ASCII letters and underscores, not ${shown(x.kind, 40)}`;
    const kind = trimmed.toLowerCase();
    const known = Object.hasOwn(SOURCE_SHAPES, kind) ? SOURCE_SHAPES[kind] : undefined;
    const ref = cleanText(x.ref);
    if (known && !known.shape.test(ref)) return `a source of kind ${kind} takes ${known.words}, not ${shown(ref, 80)}${/:\/\/|^www\./i.test(ref) ? "; cite a link as kind url" : ""}`;
    if (kind === "ticket" && ref.toUpperCase() === key.toUpperCase()) return `a ticket's record never cites the ticket itself (${key.toUpperCase()}): once the copy holds the text, its class would rest on this record, which counts it outside`;
  }
  return null;
}
/** A hash as 176 compares it: trimmed and lower-cased (176 does the same; done here so the store sends one spelling). */
const pin = (h: string | undefined) => h?.trim().toLowerCase();

export async function recordTicketText(ctx: Ctx, principal: Principal, input: Input<"record_ticket_text">): Promise<Outcome<RecordTicketTextResult, RecordTicketTextCode>> {
  if (principal.scope !== "write") return writeScopeRequired(principal);
  const away = unattributedAs("PROVENANCE_UNATTRIBUTED", principal);
  if (away) return away;
  const shape = misshapen(input.ticket, input.sources);
  if (shape) return refuse({ code: "REFUSED_PROVENANCE_INPUT", retryable: false, problem: "sources", message: shape });
  const a = await asked(ProvenanceInputRefused, async () => (await ctx.store()).recordTicketText({
    ticket: input.ticket, sources: input.sources, note: input.note,
    titleSha256: pin(input.title_sha256), descriptionSha256: pin(input.description_sha256),
    actor: actorOf(ctx, principal),
  }));
  if (a instanceof ProvenanceInputRefused) return inputRefused(a);
  if ((a.outcome === "recorded" || a.outcome === "unchanged") && a.record && a.text && a.class) {
    return ok({ outcome: a.outcome, record: a.record, replaced: a.replaced, text: a.text, class: a.class });
  }
  switch (a.code) {
    case "PROVENANCE_UNATTRIBUTED": return unattributed();
    case "READ_ONLY_KEY": return lostScope("record_ticket_text");
    case "NO_ACTIVE_KEY": return refuse({ code: "REFUSED_NO_ACTIVE_KEY", retryable: false, key: principal.name });
    // Never retryable, as approve_ticket's: no_copy is also a ticket on a board board-sync does not read.
    case "NO_BOARD_COPY": return refuse({ code: "PROVENANCE_NO_BOARD_COPY", retryable: false, ticket: ticketOf(input.ticket), problem: a.problem ?? "no_copy" });
  }
  throw new Error("record_ticket_text answered an outcome this server does not read");
}

export async function withdrawTicketText(ctx: Ctx, principal: Principal, input: Input<"withdraw_ticket_text">): Promise<Outcome<WithdrawTicketTextResult, WithdrawTicketTextCode>> {
  if (principal.scope !== "write") return writeScopeRequired(principal);
  const away = unattributedAs("PROVENANCE_UNATTRIBUTED", principal);
  if (away) return away;
  // The id is a uuid by the operation's schema, so 176 raises on nothing a caller sends: any raise is the store's fault.
  const a = await (await ctx.store()).withdrawTicketText({ id: input.id.toLowerCase(), actor: actorOf(ctx, principal) });
  if (a.outcome === "withdrawn" || a.outcome === "nothing_to_withdraw") return ok({ outcome: a.outcome, record: a.record });
  if (a.code === "PROVENANCE_UNATTRIBUTED") return unattributed();
  if (a.code === "READ_ONLY_KEY") return lostScope("withdraw_ticket_text");
  throw new Error("withdraw_ticket_text answered an outcome this server does not read");
}

export async function ticketTextProvenance(ctx: Ctx, _principal: Principal, input: Input<"ticket_text_provenance">): Promise<Outcome<TicketTextProvenanceResult, TicketTextProvenanceCode>> {
  const r = await asked(ProvenanceInputRefused, async () => (await ctx.store()).ticketTextProvenance({
    ticket: input.ticket, titleSha256: pin(input.title_sha256), descriptionSha256: pin(input.description_sha256),
  }));
  if (r instanceof ProvenanceInputRefused) return inputRefused(r);
  return ok(r);
}
