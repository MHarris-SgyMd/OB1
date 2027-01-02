// plan_context (SMD-2684): what the brain holds for a request, in one read, so a client starting work judges whether it
// can and plans with it. Not a planner: no model call, no verdict. Sections, each present or said not available:
//   knowledge   search_thoughts' hybrid arm with prefer_current, each hit labelled as search_thoughts labels it;
//   board       the tickets those hits name, in one agenda call (migration 126's keys scope: the maintainer's choice,
//               2026-11-09, so one ranking serves both reads), and the named ones it does not list — settled or of an
//               unknown status type, not yet startable, or unknown to the brain — so each named ticket is said once;
//               and beside them, whatever the request, the agenda's first AGENDA_TOP rows (SMD-5392), in a second
//               call: what the agenda tool answers by default, so a "what next" request is not answered by the
//               tickets old conversations named alone;
//   specs       not available: SMD-2683 (a spec record) has not landed; deliverables (SMD-1715) are recorded, and read
//               through deliverable_history, not here;
//   procedures  not available: SMD-1721 has not landed;
//   tools       what this key's scope may call here, core and plugin, and that other servers' tools are unknown to it;
//   gaps        what it could not find, as values: no hit at all, every hit superseded or ingested, a named ticket the
//               brain does not hold, tickets past the board's reach, semantic search unavailable, a board not read.
// Bounded: one deadline, held by the calls that wait on something else — the query's embedding (the provider),
// stopped early enough to leave the board its reserve, and the board's two agenda calls, side by side (each under what
// is left, the wait for a pool connection counted). An embedding past its stop answers by exact matches alone, as a
// provider that did not answer does; a board past the deadline, or failing, is a gap, and the agenda's first rows say
// they were not read. The search's own SQL and the labels run under the database's statement
// timeout, as every read does.
// Logged as one query_log row of its own kind (126): the request, the hits' ids, the board's tickets, why it was not read.

import type { Principal } from "../auth.ts";
import type { AgendaItem, AgendaOther, AgendaWaiting, ThoughtHybridMatch } from "../store.ts";
import { TOOLS, unlocks, visibleToolNames, type ToolScope } from "../tools.ts";
import type { Ctx } from "./context.ts";
import { loadPlugins } from "./plugins.ts";
import { knownMarks, labelHitsRead, markItems, runSearch, ticketsNamedBy, type MarkOpts, type QueryVectorFailed, type SearchHit } from "./reads.ts";
import { snipText } from "../consolidate.ts";
import { faultCode, faultMessage, readFailedLine } from "../sqlstate.ts";
import { itemKey, marksOn, showsFailure } from "./marks.ts";
import type { ItemMarks, ThoughtWindow, WaitingUnread } from "../store.ts";
import { windowLabel, windowsOf } from "./windows.ts";
import { claimsUnread, holdsLapsed, namesLiveClaim, neighboursOf, ticketKeys, withNeighbours } from "./neighbours.ts";
import { ok, refuse, type Outcome, type Refusal } from "./refusal.ts";
import type { Input } from "./schemas.ts";

/** The read's deadline, in ms: the query's embedding and the board's two agenda calls (SMD-5392: the agenda's first rows beside the named tickets). */
export const PLAN_DEADLINE_MS = 10_000;
/**
 * What the embedding leaves the board: it is stopped this long before the deadline, or at half of it, whichever is
 * later (review pass 2: a provider slow but alive took the whole deadline, and the board, which needs no provider,
 * was never read).
 */
export const BOARD_RESERVE_MS = 2_000;
/** The board's reach: the agenda's own ceiling of 500 keys (126). Named tickets past it are counted, not read. */
export const BOARD_KEYS = 500;
/** The board's list: the agenda's ceiling of 100 items. Open named tickets past it are counted, not read. */
export const BOARD_LIMIT = 100;

/**
 * The reply's budget (SMD-4191: one canary answer ran to 63,108 characters for 8 hits): about 16,400 characters for that
 * answer's shape at the default 8 hits, 18,100 with claims and every hit's topics; every list capped by count and every
 * item by length, so a reply is bounded — 20 hits and every list full of items at their longest come to about
 * 62,600 (55,700 before SMD-4517 PR 2 gave each shown board line a claimed neighbour), and the largest shape
 * tested, that one with three long settled parts on every hit, to about 70,700 (HIT_STATEMENT, below, has both
 * measures; review pass 7: this named the first as the largest tested). SMD-5392's agenda rows, at their longest
 * (three, ids for keys, titles cut to TOP_TITLE), add about 740 characters to each shape: 15,626 became 16,367,
 * 17,339 18,080, 18,990 19,731, 61,813 62,554 and 69,953 70,694 (measured 2026-12-17; SMD-5728's marks, 2026-12-29:
 * a closed window on every hit adds 254 characters a hit, 62,554 becoming 67,634, and an open one nothing), and the maintainer chose that
 * day to move test-server's ceilings by that, SMD-5233's size for the whole reply being still to choose. SMD-4446 PR
 * 3c-2's review pass 3 measured the figures without parts again: they were from before each hit's lean value
 * carried its count of settled parts, twelve characters a hit (`,"settled":0`). Every cap here is applied in
 * the core, so REST and MCP still give one record. What is left out is counted in the `trimmed` gap, and so is a
 * text or a title cut short; a metadata item or a settled statement cut short ends in an ellipsis and is counted
 * nowhere (SMD-4446 PR 3c-2's review pass 2: this said each cut is counted). A hit's `moved`, `demoted` and
 * `matchedNeedles` are not among the lists capped, so "every list" above is every list named below: SMD-4647.
 * - HIT_TEXT_BUDGET: the knowledge's text, shared across the hits, each at least HIT_TEXT_MIN, cut to its head;
 * - HIT_LABELS: a hit's labels, past which the rest are counted in its `…More`, as search_thoughts counts its own,
 *   its settled parts among them, each statement to HIT_STATEMENT;
 * - BOARD_SHOWN: the open tickets listed, the rest counted; BOARD_TITLE: a title's characters;
 * - OTHERS_TITLED: the settled and unknown-type tickets listed with their titles, the rest by key and status.
 */
export const HIT_TEXT_BUDGET = 1_200;
export const HIT_TEXT_MIN = 100;
export const HIT_LABELS = { claimed: 2, relations: 2, priority: 3, settled: 1 } as const;
/**
 * A settled part's statement on a knowledge hit, in characters (SMD-4446 PR 3c-2, review pass 1). A hit's parts rode
 * the budget uncut and uncounted: three a hit, each statement up to 2,000 characters in REST's value and 160 on the
 * text's line. One part a hit now, the rest counted in `settledMore` and in the `trimmed` gap's labels, its
 * statement to this many characters. Measured on the shapes test-server holds, each part with every mark a part
 * prints (review pass 2: the first figures were of parts that print none): three long parts on each of the default
 * 8 hits add about 3,400 characters to the reply (18,990 against 15,630), and on each of 20, in the largest shape
 * tested, about 8,100 (69,950 against 61,810, each 6,090 more since main's claimed neighbours came under this
 * cut: 63,860 against 55,720 before). (Review pass 3: measured again with the statement cut as its line
 * reads it, which keeps this many characters before the ellipsis where it kept one fewer. Review pass 7: and with
 * each mark beside its own thought, one character a line more.)
 */
export const HIT_STATEMENT = 80;
/**
 * The lists a thought's metadata and a board line carry (review pass 2: an importer's 30 topics on every hit made a
 * reply of 220,703 characters, and 12 blockers on every open ticket 59,058): a hit's topics, people and action items,
 * and an open ticket's blockers and its live and lapsed claims' holders, each to its first few, the cut counted.
 */
export const HIT_META = { topics: 3, people: 3, action_items: 2 } as const;
/** A metadata item's characters, past which it is cut (the block's own one-line caps are 80 and 200). */
export const HIT_META_ITEM = 60;
/**
 * A board line's blockers, holders and claimed neighbours, and a neighbour's claims (SMD-4517 PR 2: two neighbours of
 * two claims each on every shown line, pieces then quoted to 100, took the largest reply from 55,500 characters to
 * 76,300; one of one, to 61,500). Each is kept whole (review pass 3: a cut identity could not be followed); the text
 * quotes a blocker and a holder to 80, a piece to 40, and says a neighbour's key, a ticket key, as it is.
 */
export const TICKET_LABELS = { blockers: 3, claimed: 1, lapsedClaim: 1, neighbours: 1, neighbourClaims: 1 } as const;
/**
 * How many of an open ticket's blockers, holders and claimed neighbours the budget left out, so its line and the value
 * still count them (review pass 3).
 */
export type TicketMore = {
  blockers: number; claimed: number; lapsedClaim: number; neighbours: number;
  /**
   * Of the claimed neighbours left out, how many hold a lapsed claim (review pass 3), so the line still says one is
   * there; present only when any do.
   */
  neighboursLapsed?: number;
};
export const BOARD_SHOWN = 15;
export const BOARD_TITLE = 72;
/**
 * The agenda's first rows on the board (SMD-5392): open, startable, unclaimed and unstarted work in the agenda's
 * order, as the agenda tool answers with no argument, read whatever the request and marked as such. On 2026-12-15
 * both brains answered "what is the highest value unstarted open issue?" with old "what next" session summaries,
 * whose board ranked only the tickets those named, and the agenda's own first two were on neither. Each row is its
 * place, key, title to TOP_TITLE and score; one the board lists too says so.
 */
export const AGENDA_TOP = 3;
/** A top row's title, in characters: shorter than a board line's, the rows being pointers to the agenda's own lines. */
export const TOP_TITLE = 40;
export const OTHERS_TITLED = 5;
/**
 * The lists that grew with the board's reach of 500 keys (review pass 1: 400 settled and 100 waiting tickets made a
 * reply of 68,825 characters): settled and unknown-type tickets listed to OTHERS_LISTED, those not yet startable to
 * WAITING_LISTED, the keys no thought records to MISSING_LISTED, each past it counted.
 */
export const OTHERS_LISTED = 40;
export const WAITING_LISTED = 10;
export const MISSING_LISTED = 20;

/** A string's head of at most `n` UTF-16 units, never ending in half of a surrogate pair (review pass 1: a cut through an emoji left a lone surrogate). */
export function headOf(s: string, n: number): string {
  if (s.length <= n) return s;
  const head = s.slice(0, n);
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

const shortTitle = (t: string, n = BOARD_TITLE): { title: string; cut: boolean } =>
  t.length <= n ? { title: t, cut: false } : { title: `${headOf(t, n - 1)}…`, cut: true };
/**
 * A kept part with its statement as its line reads it, held to HIT_STATEMENT characters: the line's own function
 * (one-line.ts's snipText: one line, then a cut by code point), the cut shown by the ellipsis after HIT_STATEMENT
 * characters. Review pass 2 folded before it cut, where the cut was of the raw characters and a statement wrapped
 * over indented lines lost words its line had room for. Review pass 3: that fold was `\s+` and the cut in UTF-16
 * units, so it held for spaces alone. A statement wrapped by a next-line mark or a control, which a line reads as a
 * space, was still cut where the line shows it whole, and one of 45 emoji, under the bound in characters, was cut
 * to 39. Review pass 4: one of HIT_STATEMENT characters or fewer was given as stored, line breaks and all, so REST's
 * value had three forms and said which of none. Every kept statement is one line now, cut or whole.
 * Review pass 5: it is the line's function that cuts it (snipText, in consolidate.ts from that pass and in
 * one-line.ts since SMD-4787, consolidate.ts exporting it as before). The three steps were written out here, a copy
 * that passes 2, 3 and 4 each brought back to the line's.
 */
const shortStatement = <P extends { statement: string }>(part: P): P => ({ ...part, statement: snipText(part.statement, HIT_STATEMENT) });

/** A list cut to its first `n`, the rest added to its count of more. */
function capped<T>(list: T[] | null, more: number, n: number): { list: T[] | null; more: number; cut: number } {
  if (list === null || list.length <= n) return { list, more, cut: 0 };
  return { list: list.slice(0, n), more: more + list.length - n, cut: list.length - n };
}

/**
 * The reply held to its budget (SMD-4191): each hit's text cut to its share of HIT_TEXT_BUDGET, each hit's labels to
 * HIT_LABELS, the board's open tickets to BOARD_SHOWN and every title to BOARD_TITLE, the settled ones past
 * OTHERS_TITLED by key and status alone; what was left out said in one `trimmed` gap. A metadata item or a settled
 * statement cut short ends in an ellipsis and is counted in no gap, and a kept statement is read as one line (the
 * header above; review pass 4: this still said every cut is in the gap and nothing else changes). Nothing else changes.
 */
export function budgetPlan(v: Omit<PlanContextResult, "knowledge"> & { knowledge: Omit<PlanContextResult["knowledge"], "hits"> & { hits: WindowedHit[] } }): PlanContextResult {
  const trimmed: PlanTrimmed = { gap: "trimmed", hitText: 0, labels: 0, boardLabels: 0, tickets: 0, titles: 0, unlisted: 0 };
  const share = v.knowledge.hits.length ? Math.max(HIT_TEXT_MIN, Math.floor(HIT_TEXT_BUDGET / v.knowledge.hits.length)) : HIT_TEXT_BUDGET;
  const hits: PlanHit[] = v.knowledge.hits.map((h) => {
    const contentChars = h.content.length;
    if (contentChars > share) trimmed.hitText++;
    const claimed = capped(h.claimed, h.claimedMore ?? 0, HIT_LABELS.claimed);
    const relations = capped(h.relations, h.relationsMore ?? 0, HIT_LABELS.relations);
    const priority = capped(h.priority, h.priorityMore ?? 0, HIT_LABELS.priority);
    const settled = capped(h.settled, h.settledMore ?? 0, HIT_LABELS.settled);
    trimmed.labels += claimed.cut + relations.cut + priority.cut + settled.cut;
    // The metadata lists the block prints, each to its first few (a copy: the thought's own metadata is untouched).
    const metadata: Record<string, unknown> = { ...(h.metadata ?? {}) };
    for (const [k, n] of Object.entries(HIT_META)) {
      const list = metadata[k];
      if (!Array.isArray(list)) continue;
      // Only what the block would print (review pass 3: empty entries took the slots of real ones).
      const printable = list.filter((x) => x !== null && x !== undefined && String(x).trim() !== "");
      if (printable.length > n) trimmed.labels += printable.length - n;
      metadata[k] = printable.slice(0, n).map((x) => (typeof x === "string" && x.length > HIT_META_ITEM ? `${headOf(x, HIT_META_ITEM - 1)}…` : x));
    }
    // Marks past the reach kept for the priorities shown (review passes 2 and 3): the items the read did not reach that
    // a kept priority's marks are about, and no other, so every other null still reads as a failed read.
    const shown = new Set((priority.list ?? []).flatMap(marksOn).map((m) => itemKey(m.item)));
    const unchecked = (h.unreviewedUnchecked ?? []).filter((i) => shown.has(itemKey(i)));
    const { unreviewedUnchecked: _all, ...rest } = h;
    return {
      ...rest, metadata, content: headOf(h.content, share), contentChars,
      claimed: claimed.list, claimedMore: claimed.more, relations: relations.list, relationsMore: relations.more, priority: priority.list, priorityMore: priority.more,
      settled: settled.list === null ? null : settled.list.map(shortStatement), settledMore: settled.more,
      ...(unchecked.length ? { unreviewedUnchecked: unchecked } : {}),
    };
  });
  let board = v.board;
  // The agenda's first rows (SMD-5392), on either board: each title to TOP_TITLE, a cut counted as a board title's.
  if (board.top?.read) {
    const rows = board.top.rows.map((row) => { const c = shortTitle(row.title, TOP_TITLE); if (c.cut) trimmed.titles++; return { ...row, title: c.title }; });
    board = { ...board, top: { ...board.top, rows } };
  }
  if (board.available) {
    const shown = board.tickets.slice(0, BOARD_SHOWN);
    // Past the list, by key (review pass 1: the agenda tool takes no keys, so a cut ticket was out of reach).
    const moreOpen = board.tickets.slice(BOARD_SHOWN).map((t) => t.key);
    trimmed.tickets = moreOpen.length;
    const ticketMore: Record<string, TicketMore> = {};
    const tickets = shown.map((t) => {
      const c = shortTitle(t.title);
      if (c.cut) trimmed.titles++;
      // A line's blockers and holders to their first few, kept whole; how many were left out kept per ticket (review
      // passes 2 and 3), so the line says "and N more" and the value counts them all.
      const more: TicketMore = { blockers: Math.max(0, t.blockers.length - TICKET_LABELS.blockers), claimed: Math.max(0, t.claimed.length - TICKET_LABELS.claimed),
                                 lapsedClaim: Math.max(0, t.lapsedClaim.length - TICKET_LABELS.lapsedClaim),
                                 neighbours: Math.max(0, (t.claimedNeighbours?.length ?? 0) - TICKET_LABELS.neighbours) };
      // The read lists a neighbour holding a lapsed claim first, and a lapsed claim first within a neighbour
      // (neighboursOf, one link away alone since SMD-5415), so the neighbour kept is one holding a lapsed claim if any
      // does, and its claim kept a lapsed one if it holds any; a neighbour holding a lapsed claim cut behind it is
      // counted in `neighboursLapsed` (review passes 1 to 3).
      const lapsedCut = (t.claimedNeighbours ?? []).slice(TICKET_LABELS.neighbours).filter(holdsLapsed).length;
      if (lapsedCut) more.neighboursLapsed = lapsedCut;
      // A kept neighbour's claims to their first few too, the rest counted on it (its `claimsMore`) and in the gap.
      const neighbours = t.claimedNeighbours?.slice(0, TICKET_LABELS.neighbours).map((x) => {
        const cutClaims = Math.max(0, x.claims.length - TICKET_LABELS.neighbourClaims);
        return cutClaims ? { ...x, claims: x.claims.slice(0, TICKET_LABELS.neighbourClaims), claimsMore: cutClaims } : x;
      });
      const claimsCut = (neighbours ?? []).reduce((sum, x) => sum + (x.claimsMore ?? 0), 0);
      const n = more.blockers + more.claimed + more.lapsedClaim + more.neighbours;
      if (n) ticketMore[t.key] = more;
      trimmed.boardLabels += n + claimsCut;
      return { ...t, blockers: t.blockers.slice(0, TICKET_LABELS.blockers), claimed: t.claimed.slice(0, TICKET_LABELS.claimed),
               lapsedClaim: t.lapsedClaim.slice(0, TICKET_LABELS.lapsedClaim), title: c.title, ...(neighbours ? { claimedNeighbours: neighbours } : {}) };
    });
    const waitingMore = Math.max(0, board.waiting.length - WAITING_LISTED);
    const waiting = board.waiting.slice(0, WAITING_LISTED).map((t) => { const c = shortTitle(t.title); if (c.cut) trimmed.titles++; return { ...t, title: c.title }; });
    const othersMore = Math.max(0, board.others.length - OTHERS_LISTED);
    const others = board.others.slice(0, OTHERS_LISTED).map((t, i) => {
      if (i >= OTHERS_TITLED) { if (t.title) trimmed.titles++; return { ...t, title: "" }; }
      const c = shortTitle(t.title); if (c.cut) trimmed.titles++; return { ...t, title: c.title };
    });
    trimmed.unlisted = waitingMore + othersMore;
    board = { ...board, tickets, waiting, others, ...(Object.keys(ticketMore).length ? { ticketMore } : {}), ...(moreOpen.length ? { moreOpen } : {}), ...(othersMore ? { othersMore } : {}), ...(waitingMore ? { waitingMore } : {}) };
  }
  const gaps: PlanGap[] = v.gaps.map((g) => {
    if (g.gap !== "tickets_missing" || g.keys.length <= MISSING_LISTED) return g;
    trimmed.unlisted += g.keys.length - MISSING_LISTED;
    return { gap: "tickets_missing", keys: g.keys.slice(0, MISSING_LISTED), more: (g.more ?? 0) + g.keys.length - MISSING_LISTED };
  });
  const cut = trimmed.hitText + trimmed.labels + trimmed.boardLabels + trimmed.tickets + trimmed.titles + trimmed.unlisted > 0;
  // The waiting state's note stands only where a live claim is still said once the board is cut (review pass 3: judged
  // before the cut, it stood in the value where the text, judged after, said nothing).
  const liveKept = board.available && namesLiveClaim(board.tickets.flatMap((t) => (t.claimedNeighbours ? [t.claimedNeighbours] : [])));
  const notes = v.notes?.filter((n) => n.note !== "neighbour_waiting_not_read" || liveKept);
  return { ...v, knowledge: { ...v.knowledge, hits }, board, gaps: cut ? [...gaps, trimmed] : gaps, ...(notes ? { notes } : {}) };
}
/** A ticket key as the agenda takes one (126's `c_key`, 068's form). Kept in step with the SQL: one key it refuses fails the whole call. */
export const AGENDA_KEY = /^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}$/;

/** A section this brain cannot fill yet: why, and the tickets whose landing fills it. */
export type NotAvailable = { available: false; reason: string; waitsOn: string[] };
export type BoardNotRead = "deadline" | "failed" | "no_keys_scope";

/**
 * One of the agenda's first rows (SMD-5392): its place, kind, key, title and score as the agenda gives them, and
 * `onBoard`, whether the board's read lists it too (review pass 1: from the keys the hits name, it was said of a board
 * not read, and of a named ticket past the board's list).
 */
export type AgendaTopRow = { rank: number; kind: "ticket" | "item"; key: string; title: string; effective: number; onBoard: boolean };
/**
 * The agenda's first AGENDA_TOP rows, read whatever the request, and how many it ranks in all (`total`, its count of
 * startable, unclaimed and unstarted work); `claimsRead`, the agenda's: false where this role may not read claims, so
 * nothing was left out for a claim and claimed work may be among the rows (review pass 1). Or why they were not read:
 * out of time (none left, the wait for a pool connection spent it, or the statement cancelled), or a failure the
 * server's log names. Never a failure of the read.
 */
export type AgendaTop = { read: true; rows: AgendaTopRow[]; total: number; claimsRead: boolean } | { read: false; reason: "deadline" | "failed" };

export type PlanBoard =
  | {
      available: true;
      /** The agenda's first rows, whatever the request (SMD-5392). */
      top: AgendaTop;
      /** The named tickets the agenda ranks, in its order, blocked, claimed and started ones included (each says so). */
      tickets: AgendaItem[];
      /** The named tickets it does not rank: settled, or a status type this brain does not know. */
      others: AgendaOther[];
      /** The named tickets a not_before ahead keeps out: not yet startable, and when they will be. */
      waiting: AgendaWaiting[];
      /** Per open ticket listed, keyed by its key, how many blockers and holders the budget left out (SMD-4191 review pass 3). */
      ticketMore?: Record<string, TicketMore>;
      /** Held to the reply's budget (SMD-4191): the keys of open tickets past the list's first BOARD_SHOWN, and how many settled or waiting tickets went unlisted. */
      moreOpen?: string[];
      othersMore?: number;
      waitingMore?: number;
      /** False when this role may not read work_claims: no claim is named on a ticket. Null when no ticket was named, so nothing was read. */
      claimsRead: boolean | null;
      /** The live claims this brain records on any ticket; 0 means work claimed through another brain is not seen here. Null when not read. */
      claimsLive: number | null;
      /** board-sync's last heartbeat, so a reader knows how fresh the statuses are. */
      boardSync: { at: string; outcome: unknown } | null;
    }
  /** Read apart (SMD-5392), so a board not read still gives the agenda's first rows. */
  | { available: false; reason: BoardNotRead; waitsOn: string[]; top: AgendaTop };

/**
 * Where "the brain has little on this" begins (SMD-4212), measured once in its PR 1 (evals/eval-little.ts; the ticket's
 * comment 7689f339): no knowledge hit with a similarity of LITTLE_BAR or more, on the embedding LITTLE_MEASURED_ON. On
 * 40 held-out requests it scored 0.885 balanced accuracy and 0.789 precision. Similarity is the embedding's own scale,
 * so on any other the bar is not applied and a note says it was not measured there. A request whose ticket the brain
 * holds only as its board record reads as covered: its own record is a close match.
 */
export const LITTLE_BAR = 0.74;
export const LITTLE_MEASURED_ON = "qwen3-embedding:4b@1024";
/**
 * The hits the bar was measured over: the first 8 in the search's order (plan_context's default limit). A larger limit
 * reads its first 8, as measured; a smaller one reads what it has. On the 80 measured requests, the best of the first
 * 1, 3 or 5 hits made the same call as the best of 8 on every one (review pass 1), though an exact-literal hit ranks
 * first whatever its similarity.
 */
export const LITTLE_HITS = 8;

export type PlanGap =
  | { gap: "no_knowledge" }
  | { gap: "all_superseded"; hits: number }
  | { gap: "ingested_only"; hits: number }
  | { gap: "semantic_unavailable"; reason: string }
  /**
   * The best similarity of the first LITTLE_HITS hits under LITTLE_BAR, on the embedding it was measured on: the brain
   * may hold little here. Null: no hit read has a similarity.
   */
  | { gap: "little"; topSimilarity: number | null; bar: number; embeddingId: string }
  /** A note, not a coverage gap: this server's embedding is not the one the bar was measured on, so no bar is applied. */
  | { gap: "little_not_measured"; topSimilarity: number | null; embeddingId: string; measuredOn: string }
  | { gap: "tickets_missing"; keys: string[]; more?: number }
  | { gap: "tickets_not_read"; count: number }
  | { gap: "section_unavailable"; section: "board"; reason: BoardNotRead; named: number }
  | PlanTrimmed;

/**
 * A note, not a gap (SMD-3671 PR 3, review pass 3: it sat among the gaps, which the words filtered): unreviewed marks
 * not read — the knowledge hits', in the knowledge's share of the deadline, or the board's, in what is left of it — out
 * of time, or failed. Each such mark is null, and its override mark with it (SMD-5390 PR 2: one read).
 */
export type PlanNote =
  | { note: "unreviewed_not_read"; section: "knowledge" | "board"; reason: "deadline" | "failed" }
  /**
   * The board's claimed neighbours (SMD-4517 PR 2) not read (out of what is left of the deadline, failed, or not asked
   * where claims cannot be read), each shown ticket's `claimedNeighbours` then null. Or read without their claims'
   * waiting state, 158's reader missing or not granted, kept only where a live claim is still said once the budget has
   * cut the board (budgetPlan, review pass 3).
   */
  | { note: "neighbours_not_read"; section: "board"; reason: "deadline" | "failed" | "claims_unread" }
  | { note: "neighbour_waiting_not_read"; section: "board"; reason: WaitingUnread };

/**
 * What the reply's budget cut (SMD-4191), so nothing is dropped without a word: hits whose text was cut to its head
 * (`fetch` reads the whole), labels past a hit's caps (`fetch`, `relations` and `list_claims` read them), open tickets
 * past the board's first BOARD_SHOWN (the agenda lists them), and titles shortened or left off.
 */
export type PlanTrimmed = {
  gap: "trimmed"; hitText: number; labels: number;
  /**
   * A board line's blockers, holders, claimed neighbours and a neighbour's claims past their first few (the last two
   * since SMD-4517 PR 2).
   */
  boardLabels: number;
  tickets: number; titles: number; unlisted: number;
};

export type PlanTools = {
  scope: Principal["scope"];
  /** The core tools this key's scope may call, sorted. */
  core: string[];
  /** The enabled plugins' operations this key's scope may call, by MCP tool name, sorted; null when the plugin list could not be read. */
  plugins: string[] | null;
  /** Tools served by another server — a vendored recipe's, an n8n workflow's — are not known here, and none is left out silently. */
  elsewhere: "unknown";
};

/**
 * A knowledge hit as plan_context hands it over: its text perhaps cut to its head, `contentChars` the whole text's
 * length; and its valid window (SMD-5728), null when not read.
 */
export type PlanHit = WindowedHit & { contentChars: number };
/** A knowledge hit before the budget; `window` absent from a search that reads none (a test's stub). */
type WindowedHit = SearchHit & { window?: ThoughtWindow | null };

export type PlanContextResult = {
  request: string;
  knowledge: { hits: PlanHit[]; preferCurrent: true; vectorFailed?: QueryVectorFailed };
  board: PlanBoard;
  specs: NotAvailable;
  procedures: NotAvailable;
  tools: PlanTools;
  gaps: PlanGap[];
  /** Notes the reply makes beside its sections (SMD-3671 PR 3 review pass 3): none, usually. */
  notes: PlanNote[];
  deadlineMs: number;
};

const SPECS: NotAvailable = { available: false, reason: "this brain records no specs yet, and its deliverables are read through deliverable_history", waitsOn: ["SMD-2683"] };
const PROCEDURES: NotAvailable = { available: false, reason: "this brain records no procedures yet", waitsOn: ["SMD-1721"] };

/**
 * The tickets a page of hits names, as the agenda takes keys: each hit's filed keys, then those its text names, in hit
 * order, once each; the first BOARD_KEYS read, and the distinct keys past them counted (review pass 1: a per-hit count
 * summed counted a key twice, and a key another hit read as not read). A token outside the agenda's key form (SMD-0,
 * a prefix past 16 characters) is no ticket the board can read, and is dropped.
 */
export function boardKeysOf(hits: readonly { content: string; metadata?: Record<string, unknown> | null }[]): { keys: string[]; notRead: number } {
  const seen = new Set<string>();
  for (const h of hits) {
    const { filed, named } = ticketsNamedBy(h);
    for (const key of [...filed, ...named]) if (AGENDA_KEY.test(key)) seen.add(key);
  }
  const all = [...seen];
  return { keys: all.slice(0, BOARD_KEYS), notRead: Math.max(0, all.length - BOARD_KEYS) };
}

/** The tools section: the manifest's tools and the enabled plugins' operations this key's scope unlocks. */
export function toolsFor(ctx: Pick<Ctx, "env">, principal: Pick<Principal, "scope">): PlanTools {
  const core = visibleToolNames(principal).filter((n) => TOOLS.some((t) => t.name === n)).sort();
  let plugins: string[] | null;
  try {
    plugins = loadPlugins(ctx.env().OB1_PLUGINS).flatMap((p) => p.operations).filter((o) => unlocks(principal, o.scope as ToolScope)).map((o) => o.tool).sort();
  } catch {
    // A plugin list the server cannot load is preflight's to say; here, not read.
    plugins = null;
  }
  return { scope: principal.scope, core, plugins, elsewhere: "unknown" };
}

const ingested = (h: { metadata?: Record<string, unknown> | null }) => h.metadata?.trust === "ingested";

/**
 * The gaps the knowledge section shows: no hit at all, every hit superseded, every hit outside text, no vector, and,
 * given the embedding the search ran on (`<model>@<dim>`), little on this (SMD-4212): the best similarity of the first
 * LITTLE_HITS hits under LITTLE_BAR, or a note that no bar is measured for that embedding. A hit with no similarity
 * counts as 0, as the measurement read it, and none having one is said as no similarity. No vector (the hits are exact
 * matches), no hit, or no embedding named: no little gap.
 */
export function knowledgeGaps(hits: readonly Pick<SearchHit, "supersededBy" | "metadata" | "similarity">[], vectorFailed: QueryVectorFailed | undefined, embeddingId?: string): PlanGap[] {
  const gaps: PlanGap[] = [];
  if (vectorFailed) gaps.push({ gap: "semantic_unavailable", reason: vectorFailed.reason });
  if (hits.length === 0) gaps.push({ gap: "no_knowledge" });
  else {
    if (hits.every((h) => h.supersededBy !== null)) gaps.push({ gap: "all_superseded", hits: hits.length });
    if (hits.every(ingested)) gaps.push({ gap: "ingested_only", hits: hits.length });
  }
  if (!vectorFailed && hits.length && embeddingId !== undefined) {
    const sims = hits.slice(0, LITTLE_HITS).map((h) => h.similarity).filter((s): s is number => typeof s === "number");
    const topSimilarity = sims.length ? Math.max(...sims) : null;
    if (embeddingId !== LITTLE_MEASURED_ON) gaps.push({ gap: "little_not_measured", topSimilarity, embeddingId, measuredOn: LITTLE_MEASURED_ON });
    else if ((topSimilarity ?? 0) < LITTLE_BAR) gaps.push({ gap: "little", topSimilarity, bar: LITTLE_BAR, embeddingId });
  }
  return gaps;
}

/** The embedding this server searches with, as `<model>@<dim>` (the form SMD-4212's bar names); undefined when the context can't say. */
export function embeddingIdOf(ctx: Partial<Pick<Ctx, "embedConfig">>): string | undefined {
  if (typeof ctx.embedConfig !== "function") return undefined;
  const c = ctx.embedConfig();
  return `${c.embeddingModel}@${c.embeddingDim}`;
}

/**
 * The agenda's first AGENDA_TOP rows (SMD-5392): one agenda call as the agenda tool makes it with no argument — every
 * scope, no flag on, by priority — under what is left of the deadline as its statement timeout. Each row's `onBoard`
 * is false here; boardOf sets it from the board's read. Out of time (none left, or 57014) or failing, not read and
 * why; an unexplained failure is logged. It never throws.
 */
export async function agendaTopOf(ctx: Pick<Ctx, "store">, leftMs: number): Promise<AgendaTop> {
  if (leftMs <= 0) return { read: false, reason: "deadline" };
  try {
    const store = await ctx.store();
    const a = await store.agenda({ scope: {}, limit: AGENDA_TOP, includeBlocked: false, includeClaimed: false, includeProposed: false, includeStarted: false, timeoutMs: leftMs });
    return { read: true, total: a.total, claimsRead: a.claimsRead !== false,
             rows: a.items.slice(0, AGENDA_TOP).map((i) => ({ rank: i.rank, kind: i.kind, key: i.key, title: i.title, effective: i.effective, onBoard: false })) };
  } catch (e) {
    if (faultCode(e) === "57014") return { read: false, reason: "deadline" };
    console.error(`${readFailedLine("plan_context: the agenda's first rows failed", e)}; they are not read`);
    return { read: false, reason: "failed" };
  }
}

/**
 * The board section: the named tickets in one agenda call (126's keys scope), and beside it, in a second, the agenda's
 * first rows (agendaTopOf), each marked where this read lists it. The keyed call has every flag on, so blocked, claimed
 * and started tickets are listed and say so, under what is left of the deadline as its statement timeout. Its gaps: the
 * named keys no thought records, tickets past the reach, and a board not read — out of time (none left, or a statement
 * cancelled, 57014: the deadline, or a stricter timeout the database keeps), an agenda before 126 (which refuses the
 * keys scope by name), or any other failure, which the server's log names. A failure never fails the read.
 */
export async function boardOf(ctx: Pick<Ctx, "store">, given: { keys: string[]; notRead: number }, leftMs: number,
  known: ReadonlyMap<string, ItemMarks> = new Map(), clock: () => number = () => performance.now()): Promise<{ board: PlanBoard; gaps: PlanGap[]; notes: PlanNote[] }> {
  const started = clock();
  const gaps: PlanGap[] = [];
  const notes: PlanNote[] = [];
  let named = given;
  // The agenda's first rows (SMD-5392), beside the named tickets' read and under the same time, whatever the hits name.
  const topRead = agendaTopOf(ctx, leftMs);
  let board: Omit<Extract<PlanBoard, { available: true }>, "top"> | Omit<Extract<PlanBoard, { available: false }>, "top">;
  if (named.keys.length === 0) {
    board = { available: true, tickets: [], others: [], waiting: [], claimsRead: null, claimsLive: null, boardSync: null };
  } else if (leftMs <= 0) {
    board = { available: false, reason: "deadline", waitsOn: [] };
  } else {
    try {
      const store = await ctx.store();
      const a = await store.agenda({
        scope: { keys: named.keys }, limit: BOARD_LIMIT, includeBlocked: true, includeClaimed: true, includeProposed: false, includeStarted: true, timeoutMs: leftMs,
      });
      // An agenda before 126 refuses a keys scope (below), so an answer without `keyed` is a fault.
      if (a.keyed === null) throw new Error("agenda answered no keyed tickets for a keys scope");
      // The unreviewed mark (SMD-3671 PR 3), as the agenda's, for the first BOARD_SHOWN tickets alone, the ones the
      // reply's budget shows in its order (review pass 3; the rest go by key, unmarked): the tickets the knowledge hits'
      // marks already read not asked again (review pass 1), the rest under what is left of the deadline, its statement
      // timeout as the agenda's; out of time or failed, every mark not read is null, and a note says why. It never throws.
      // The claimed neighbours' note (SMD-4517 PR 2) beside the marks, for the same shown tickets and in the same time;
      // out of time or failed, each shown ticket's note is null and `neighbours_not_read` says why. It never throws.
      const shown = a.items.slice(0, BOARD_SHOWN);
      const left = leftMs - (clock() - started);
      // Not asked where the role may not read claims (review pass 1), which the board's claimsRead says.
      const [marked, near] = await Promise.all([markItems(store, shown, { known, timeoutMs: left }),
        a.claimsRead === false ? claimsUnread() : neighboursOf(store, ticketKeys(shown), { timeoutMs: left })]);
      if (marked.failed) notes.push({ note: "unreviewed_not_read", section: "board", reason: marked.failed });
      if (near.failed) notes.push({ note: "neighbours_not_read", section: "board", reason: near.failed });
      // Only where a live claim is noted: with none there is no waiting state to miss (review pass 2: a lapsed one says
      // none). budgetPlan drops it again where the budget left no live claim said (review pass 3).
      if (near.waitingUnread && namesLiveClaim(near.by.values())) notes.push({ note: "neighbour_waiting_not_read", section: "board", reason: near.waitingUnread });
      board = { available: true, tickets: [...withNeighbours(marked.items, near), ...a.items.slice(BOARD_SHOWN)], others: a.keyed.others, waiting: a.keyed.waiting, claimsRead: a.claimsRead, claimsLive: a.claimsLive, boardSync: a.boardSync };
      if (a.keyed.missing.length) gaps.push({ gap: "tickets_missing", keys: a.keyed.missing });
      // Open named tickets past the list's 100: in total alone (review pass 2).
      named = { ...named, notRead: named.notRead + Math.max(0, a.total - a.items.length) };
    } catch (e) {
      const code = faultCode(e);
      if (code === "57014") board = { available: false, reason: "deadline", waitsOn: [] };
      else if (code === "22023" && /not an agenda scope: keys/.test(faultMessage(e))) board = { available: false, reason: "no_keys_scope", waitsOn: [] };
      else {
        console.error(`${readFailedLine("plan_context: the board's agenda read failed", e)}; the board is a gap`);
        board = { available: false, reason: "failed", waitsOn: [] };
      }
    }
  }
  // How many tickets the hits named, so a board not read still says what it would have read (review pass 2).
  if (!board.available) gaps.push({ gap: "section_unavailable", section: "board", reason: board.reason, named: named.keys.length });
  if (named.notRead > 0) gaps.push({ gap: "tickets_not_read", count: named.notRead });
  // A top row the board's read lists says so (review pass 1): a board not read lists none.
  const top = await topRead;
  const listed = new Set(board.available ? board.tickets.map((t) => t.key) : []);
  const marked: AgendaTop = top.read ? { ...top, rows: top.rows.map((row) => ({ ...row, onBoard: listed.has(row.key) })) } : top;
  return { board: { ...board, top: marked }, gaps, notes };
}

/** The knowledge read: the shared search and its labels. A seam, so the whole read is tested with a stub (review pass 1). */
export type PlanSearch = (ctx: Ctx, principal: Principal, q: { query: string; limit: number; signal: AbortSignal; marks?: MarkOpts }) =>
  Promise<{ refusal: Refusal } | { refusal?: undefined; rows: ThoughtHybridMatch[]; hits: WindowedHit[]; vectorFailed?: QueryVectorFailed; marksUnread?: "deadline" | "failed" | null }>;

/** The hybrid arm with prefer_current, unlogged (this read logs its own row), its embedding stopped by the signal. */
export const planSearch: PlanSearch = async (ctx, principal, q) => {
  const r = await runSearch(ctx, principal, { tool: "plan_context", arm: "hybrid", query: q.query, limit: q.limit, threshold: 0, recencyWeight: 0, filter: {}, preferCurrent: true, unlogged: true, signal: q.signal });
  if (r.refusal) return { refusal: r.refusal };
  if (!r.rows.length) return { rows: r.rows, hits: [], marksUnread: null, ...(r.vectorFailed ? { vectorFailed: r.vectorFailed } : {}) };
  // SMD-5728: each hit's valid window beside its labels, so a fact that ended is not planned from as a current one.
  const [labelled, windows] = await Promise.all([labelHitsRead(ctx, principal, r.rows, undefined, q.marks), windowsOf(await ctx.store(), r.rows)]);
  return { rows: r.rows, hits: labelled.hits.map((h) => ({ ...h, ...windowLabel(windows, h.id) })), marksUnread: labelled.unread, ...(r.vectorFailed ? { vectorFailed: r.vectorFailed } : {}) };
};

export async function planContext(ctx: Ctx, principal: Principal, input: Input<"plan_context">,
  opts: { deadlineMs?: number; now?: () => number; search?: PlanSearch } = {}): Promise<Outcome<PlanContextResult>> {
  const clock = opts.now ?? (() => performance.now());
  const deadlineMs = opts.deadlineMs ?? PLAN_DEADLINE_MS;
  const started = clock();
  const request = input.request;

  // Knowledge: the embedding stopped before the deadline, leaving the board its reserve; answered then by exact matches.
  const stopMs = Math.max(deadlineMs - BOARD_RESERVE_MS, Math.floor(deadlineMs / 2));
  const stop = AbortSignal.timeout(stopMs);
  // The hits' unreviewed marks are read in the knowledge's share too (review pass 2: a level's sources, read last, ate
  // the board's reserve): not all read, out of it or failed, a note says which, from what the read returned (pass 3).
  const marks: MarkOpts = { leftMs: () => stopMs - (clock() - started) };
  const r = await (opts.search ?? planSearch)(ctx, principal, { query: request, limit: input.limit, signal: stop, marks });
  if (r.refusal) return refuse(r.refusal);
  const { rows, hits } = r;
  const gaps = knowledgeGaps(hits, r.vectorFailed, embeddingIdOf(ctx));
  const notes: PlanNote[] = [];

  // Board: the named tickets, in one agenda call, with what is left of the deadline.
  const named = boardKeysOf(hits);
  // The marks the knowledge's labels read are the board's too, where they name its tickets (SMD-3671 PR 3 review pass 1).
  const { board, gaps: boardGaps, notes: boardNotes } = await boardOf(ctx, named, deadlineMs - (clock() - started), knownMarks(hits), clock);
  gaps.push(...boardGaps);
  notes.push(...boardNotes);

  // Held to the reply's budget (SMD-4191); the log below names every hit and ticket read, cut or not.
  const value = budgetPlan({
    request,
    knowledge: { hits, preferCurrent: true, ...(r.vectorFailed ? { vectorFailed: r.vectorFailed } : {}) },
    board, specs: SPECS, procedures: PROCEDURES, tools: toolsFor(ctx, principal), gaps, notes, deadlineMs,
  });
  // The knowledge's note only where its failure left a mark a kept hit shows null (review pass 5): on a page whose
  // hits show no such mark it says nothing, in the value as in the text, which reads the same rule (showsFailure).
  if (r.marksUnread && value.knowledge.hits.some((h) => showsFailure(h.priority ?? [], h.unreviewedUnchecked))) {
    value.notes.unshift({ note: "unreviewed_not_read", section: "knowledge", reason: r.marksUnread });
  }
  // A board not read says why in the row's filter, so its empty items are not read as a board that named nothing.
  await ctx.logPlanContext(principal, {
    query: request, matchCount: input.limit, arm: r.vectorFailed ? "literal" : "current",
    resultIds: rows.map((h) => h.id), resultScores: rows.map((h) => h.score ?? null),
    items: board.available ? board.tickets.map((t) => ({ kind: t.kind, key: t.key, effective: t.effective })) : [],
    filter: board.available ? {} : { board: board.reason },
  });
  return ok(value);
}
