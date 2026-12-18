// A claimed neighbour (SMD-4517 PR 2): the agenda's rows and plan_context's board say when a ticket one link from one
// is under an unreleased claim (SMD-5415: not two links away, through a settled ticket, as claimed_neighbours reads
// them), so a session does not start in code another session is changing. A note, not a term: read after the agenda
// decided its list, it never moves a place, and a ticket with a claimed neighbour is listed as it was. Best-effort, as
// the unreviewed mark: a read that does not answer leaves every row's note null, never a failure. The
// claimed_neighbours tool at the end (SMD-5137) reads the same for one ticket, two links away too, and is not
// best-effort: it fails or refuses where the note would be null.

import type { AgendaNeighbour, ClaimedNeighbours, NeighbourClaim, ThoughtStore, WaitingUnread } from "../store.ts";
import { faultCode, faultMessage, readFailedLine } from "../sqlstate.ts";
import type { Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";

/**
 * The agenda's ceiling on the read, in milliseconds (the agenda takes no deadline of its own): the read took 65 to 125
 * ms on the canary's board on 2026-12-11, with stable's claimed tickets, and its cost grows with the board's links
 * (SMD-5120), so a slow read leaves the note unread rather than holding the agenda. It bounds the statements, as every
 * statement timeout here does, not a wait for a free connection from the pool (review pass 4).
 */
export const NEIGHBOURS_CEILING_MS = 2_000;

/**
 * One read's notes by the row's ticket key, and why it read nothing, if it did not: out of time, failed, or not asked
 * because the role may not read claims (`claims_unread`: the agenda's `claimsRead` false, which its own line says);
 * and, where it read, why its claims carry no waiting state, if they do not (`waitingUnread`).
 */
export type NeighboursRead = { by: Map<string, AgendaNeighbour[]>; failed: NeighboursUnread | null; waitingUnread: WaitingUnread | null };
export type NeighboursUnread = "deadline" | "failed" | "claims_unread";

/**
 * No read, as for a role without the claims group (review pass 1: its read failed and logged on every call). A new
 * answer each call (review pass 3: one shared answer's map could carry notes from call to call).
 */
export const claimsUnread = (): NeighboursRead => ({ by: new Map(), failed: "claims_unread", waitingUnread: null });

/**
 * The claimed tickets near these tickets, read once (store.claimedNeighbours) under `timeoutMs` when given: nothing is
 * asked for no tickets, nor with no time left (`deadline`). A statement past the deadline reads as `deadline`, any
 * other failure as `failed` and its line in the server's log. It never throws.
 *
 * The note keeps the neighbours one link away alone (SMD-5415, the maintainer's call of 2026-12-18): one two links
 * away, through a settled ticket, is left out. A settled ticket many tickets relate to made each a neighbour of all the
 * others, so one claim near it could put a note on every ticket around it. claimed_neighbours keeps both, for the agent
 * runner, whose brief names the far ones.
 */
export async function neighboursOf(store: Pick<ThoughtStore, "claimedNeighbours">, keys: readonly string[], opts: { timeoutMs?: number } = {}): Promise<NeighboursRead> {
  const by = new Map<string, AgendaNeighbour[]>();
  const page = [...new Set(keys)];
  if (page.length === 0) return { by, failed: null, waitingUnread: null };
  if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) return { by, failed: "deadline", waitingUnread: null };
  try {
    const r = await store.claimedNeighbours(page, opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs });
    return { by: groupNeighbours({ neighbours: r.neighbours.filter((n) => n.via === null), claims: r.claims }), failed: null, waitingUnread: r.waitingUnread };
  } catch (e) {
    if (opts.timeoutMs !== undefined && faultCode(e) === "57014") return { by: new Map(), failed: "deadline", waitingUnread: null };
    console.error(`${readFailedLine("neighbours: the claimed neighbours read failed", e)}; rows carry claimedNeighbours: null`);
    return { by: new Map(), failed: "failed", waitingUnread: null };
  }
}

/**
 * The store's answer grouped by the ticket each neighbour is near, each with its unreleased claims (SMD-4517 PR 2; a
 * function of its own since SMD-5137, so the agenda's note and claimed_neighbours order alike). A neighbour with no
 * claim listed is skipped, a guard: the read lists a neighbour and its claims from one snapshot, so each has one, and
 * one with none names no claim to check. The nearest come first, one link ahead of two as the store's pick orders
 * them; among the equally near, a neighbour holding a lapsed claim ahead of one with live claims alone, each kind in
 * the read's order (the maintainer's call, 2026-12-11, SMD-4517's review pass 3: its pass 2's lapsed-first-however-far
 * put a paused claim two links away ahead of a live one on the ticket's parent); and a lapsed claim first among a
 * neighbour's claims. With `place` (claimed_neighbours alone, SMD-5193 PR 3), each claim keeps where its holder last
 * said it works (`worktree`, `branch`, `session`, migration 167); the agenda's and plan_context's notes leave it out.
 */
export function groupNeighbours(r: Pick<ClaimedNeighbours, "neighbours" | "claims">, opts: { place?: boolean } = {}): Map<string, AgendaNeighbour[]> {
  const by = new Map<string, AgendaNeighbour[]>();
  const claimsOf = new Map<string, NeighbourClaim[]>();
  for (const c of r.claims) {
    if (c.state === "released") continue;
    const list = claimsOf.get(c.issue) ?? [];
    list.push({ holder: c.holder, piece: c.piece, label: c.label, state: c.state, expiresAt: c.expiresAt, waiting: c.waiting ?? null,
                ...(opts.place ? { worktree: c.worktree, branch: c.branch, session: c.session } : {}) });
    claimsOf.set(c.issue, list);
  }
  for (const n of r.neighbours) {
    const claims = claimsOf.get(n.key) ?? [];
    if (claims.length === 0) continue;
    const list = by.get(n.of) ?? [];
    list.push({ key: n.key, relation: n.relation, via: n.via, claims: lapsedFirst(claims) });
    by.set(n.of, list);
  }
  const near = (n: AgendaNeighbour) => n.via === null;
  for (const [of, list] of by) {
    by.set(of, [...list.filter((n) => near(n) && holdsLapsed(n)), ...list.filter((n) => near(n) && !holdsLapsed(n)),
                ...list.filter((n) => !near(n) && holdsLapsed(n)), ...list.filter((n) => !near(n) && !holdsLapsed(n))]);
  }
  return by;
}

/** Whether a neighbour holds a lapsed claim, which its note says, or counts among those past the ones said. */
export const holdsLapsed = (n: AgendaNeighbour) => n.claims.some((c) => c.state === "lapsed");
/** Claims with the lapsed ones first, each kind in the read's order (piece, then time claimed). */
const lapsedFirst = (cs: NeighbourClaim[]) => [...cs.filter((c) => c.state === "lapsed"), ...cs.filter((c) => c.state !== "lapsed")];
/**
 * Whether the notes hold a live claim, the only kind whose waiting state is said (review pass 2: a lapsed one says
 * none): the agenda's `neighboursWaitingUnread` is a fact of the claims its value carries, and plan_context's
 * `neighbour_waiting_not_read` one of the claims its budget kept (plan.ts budgetPlan, review pass 3); whether either's
 * words say the line is a fact of the claims they say (render.ts neighbourNotes).
 */
export const namesLiveClaim = (notes: Iterable<readonly AgendaNeighbour[]>) => [...notes].some((ns) => ns.some((n) => n.claims.some((c) => c.state === "live")));

/**
 * Rows with their notes: a ticket's from the read, an open item's empty (no board link names one), and every row's
 * null when the read did not answer.
 */
export function withNeighbours<T extends { kind: string; key: string }>(rows: readonly T[], read: NeighboursRead): (T & { claimedNeighbours: AgendaNeighbour[] | null })[] {
  return rows.map((r) => ({ ...r, claimedNeighbours: read.failed ? null : r.kind === "ticket" ? (read.by.get(r.key) ?? []) : [] }));
}

/** The ticket keys of a list's rows, the ones a read asks. */
export const ticketKeys = (rows: readonly { kind: string; key: string }[]): string[] => rows.filter((r) => r.kind === "ticket").map((r) => r.key);

// ── claimed_neighbours (SMD-5137 PR 1) ──────────────────────────────────────

/**
 * claimed_neighbours' answer: the ticket as read, its claimed neighbours, whether their waiting state was read, and
 * `known`, whether the brain holds the ticket's own Linear row (SMD-5137 PR 2, the maintainer's call of 2026-12-13):
 * false, the brain holds none (for example, board-sync has not taken it in, it is no ticket of this board, or its row
 * was deleted or forgotten), and an empty `neighbours` says nothing about the board. Not known, `neighbours` can still
 * hold claimed tickets other links reach.
 */
export type ClaimedNeighboursResult = { ticket: string; known: boolean; neighbours: AgendaNeighbour[]; waitingRead: boolean; waitingUnread?: WaitingUnread };
export type ClaimedNeighboursCode = "CLAIMS_UNREADABLE" | "REFUSED_CLAIM_INPUT";

/** 115's free-text marks (ob1_work_claim_text): the soft hyphen, zero-width space, word joiner and byte-order mark. */
const CLAIM_TEXT_MARKS = /[\u00AD\u200B\u2060\uFEFF]/g;
/** 115's runs of white space, Unicode's included. */
const CLAIM_TEXT_SPACE = /[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g;
/** 115's ticket key (ob1_work_claim_issue), matched as ASCII before it is upper-cased. */
const CLAIM_TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$/;

/**
 * A ticket key as migration 115's ob1_work_claim_issue reads one, which claim_work reads through (list_claims reads
 * its filter by 115's ob1_work_claim_text alone, with no key rule: review pass 3): control characters made spaces,
 * the four marks deleted, white space collapsed and trimmed, matched as ASCII and then upper-cased; null for anything
 * else, and past 200 characters. Review pass 1 put this in place of a trim and upper-case alone, which read `SMD-9`
 * with a zero-width space as no key and `ſmd-9` as SMD-9, and answered a non-key with no neighbours, not a refusal.
 */
export function claimTicketKey(p: string): string | null {
  if (p.length > 200) return null;
  const v = p.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(CLAIM_TEXT_MARKS, "").replace(CLAIM_TEXT_SPACE, " ").trim();
  return CLAIM_TICKET_KEY.test(v) ? v.toUpperCase() : null;
}

/**
 * One ticket's claimed neighbours as an operation (SMD-5137, the maintainer's calls of 2026-12-12: a REST route and
 * a tool of the manifest), for the agent runner, which reads the board from Linear and asks the brain by ticket, and
 * for a session about to claim. The agenda's note for one ticket, and wider: the same read (store.claimedNeighbours)
 * and the same grouping and order (groupNeighbours), with the neighbours two links away, through a settled ticket, that
 * the note leaves out (SMD-5415). `waitingRead` and `waitingUnread` as list_claims says them; `known`, asked
 * of the store (SMD-5137 PR 2), whether the brain holds the ticket's own row. Each claim carries its place
 * (`worktree`, `branch`, `session`, SMD-5193 PR 3), null where none was recorded or on a brain before 167.
 *
 * Unlike the note it is not best-effort, so "none" is never an answer it could not stand behind (review pass 1):
 * a ticket that is no key is refused REFUSED_CLAIM_INPUT, as claim_work refuses one; the read runs under the
 * agenda's ceiling (NEIGHBOURS_CEILING_MS: its cost grows with the board's links, SMD-5120), and past it the statement
 * is cancelled and the call fails; any other failed read is the call's failure; and a role without the claims group
 * is refused CLAIMS_UNREADABLE, as the agenda's `holder: mine` is.
 */
export async function claimedNeighbours(ctx: Ctx, _principal: Principal, input: Input<"claimed_neighbours">): Promise<Outcome<ClaimedNeighboursResult, ClaimedNeighboursCode>> {
  const ticket = claimTicketKey(input.ticket);
  if (ticket === null) {
    return refuse({ code: "REFUSED_CLAIM_INPUT", retryable: false, problem: "ticket",
      message: `not a ticket key: ${JSON.stringify(input.ticket.slice(0, 80))} (a team key of at most 16 letters and digits, a hyphen and a number with no leading zero, such as SMD-3379)` });
  }
  let r: ClaimedNeighbours;
  try {
    r = await (await ctx.store()).claimedNeighbours([ticket], { timeoutMs: NEIGHBOURS_CEILING_MS, known: true });
  } catch (e) {
    // A role without the claims group: the read's own refusal on work_claims, by the table's name (another table's
    // 42501 stays a fault naming that table).
    if (faultCode(e) === "42501" && /\bwork_claims\b/.test(faultMessage(e))) {
      return refuse({ code: "CLAIMS_UNREADABLE", retryable: false });
    }
    throw e;
  }
  return ok({ ticket, known: r.known.includes(ticket), neighbours: groupNeighbours(r, { place: true }).get(ticket) ?? [], waitingRead: r.waitingUnread === null,
              ...(r.waitingUnread ? { waitingUnread: r.waitingUnread } : {}) });
}
