// A claimed neighbour (SMD-4517 PR 2): the agenda's rows and plan_context's board say when a ticket near one is under
// an unreleased claim, so a session does not start in code another session is changing. A note, not a term: read
// after the agenda decided its list, it never moves a place, and a ticket with a claimed neighbour is listed as it
// was. Best-effort, as the unreviewed mark: a read that does not answer leaves every row's note null, never a failure.

import type { AgendaNeighbour, NeighbourClaim, ThoughtStore, WaitingUnread } from "../store.ts";
import { sqlState } from "./reads.ts";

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
 */
export async function neighboursOf(store: Pick<ThoughtStore, "claimedNeighbours">, keys: readonly string[], opts: { timeoutMs?: number } = {}): Promise<NeighboursRead> {
  const by = new Map<string, AgendaNeighbour[]>();
  const page = [...new Set(keys)];
  if (page.length === 0) return { by, failed: null, waitingUnread: null };
  if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) return { by, failed: "deadline", waitingUnread: null };
  try {
    const r = await store.claimedNeighbours(page, opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs });
    const claimsOf = new Map<string, NeighbourClaim[]>();
    for (const c of r.claims) {
      if (c.state === "released") continue;
      const list = claimsOf.get(c.issue) ?? [];
      list.push({ holder: c.holder, piece: c.piece, label: c.label, state: c.state, expiresAt: c.expiresAt, waiting: c.waiting ?? null });
      claimsOf.set(c.issue, list);
    }
    for (const n of r.neighbours) {
      const claims = claimsOf.get(n.key) ?? [];
      // A guard: the read lists a neighbour and its claims from one snapshot, so each has one. With none it names no
      // claim to check, and is no note.
      if (claims.length === 0) continue;
      const list = by.get(n.of) ?? [];
      list.push({ key: n.key, relation: n.relation, via: n.via, claims: lapsedFirst(claims) });
      by.set(n.of, list);
    }
    // The nearest first, one link ahead of two as the store's pick orders them; among the equally near, a neighbour
    // holding a lapsed claim ahead of one with live claims alone, each kind in the read's order (the maintainer's call,
    // 2026-12-11, review pass 3: pass 2's lapsed-first-however-far put a paused claim two links away ahead of a live
    // one on the ticket's parent). The words say the first few, and how many of those past them hold a lapsed claim.
    const near = (n: AgendaNeighbour) => n.via === null;
    for (const [of, list] of by) {
      by.set(of, [...list.filter((n) => near(n) && holdsLapsed(n)), ...list.filter((n) => near(n) && !holdsLapsed(n)),
                  ...list.filter((n) => !near(n) && holdsLapsed(n)), ...list.filter((n) => !near(n) && !holdsLapsed(n))]);
    }
    return { by, failed: null, waitingUnread: r.waitingUnread };
  } catch (e) {
    const code = sqlState(e);
    if (opts.timeoutMs !== undefined && code === "57014") return { by: new Map(), failed: "deadline", waitingUnread: null };
    console.error(`neighbours: the claimed neighbours read failed (${code || "no code"}): ${String((e as { message?: unknown } | null | undefined)?.message ?? e).slice(0, 200)}; rows carry claimedNeighbours: null`);
    return { by: new Map(), failed: "failed", waitingUnread: null };
  }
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
