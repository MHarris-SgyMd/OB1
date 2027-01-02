// The settled parts' listing (SMD-4446 PR 3a): migration 163's list_settled_parts read as a value. One read for
// db/consolidate.ts --parts and for the server's store, as proposal-review.ts is one decision for both: the columns
// are named here once, so the CLI and the server cannot list by different ones.

import type { SQL } from "bun";
import { isoTimestamp, isoTimestampOrNull, ListCursorRefused, timeCastFailed, type ListedReviewer } from "./store.ts";
import { visibleIn, type QuoteIn } from "./one-line.ts";

/** The statuses a settled part's row can have (151's CHECK). */
export const PART_STATUSES = ["pending", "accepted", "rejected", "stale"] as const;
export type PartStatus = (typeof PART_STATUSES)[number];

/** The two groups a part's word falls in (151's word_group; docs/subject-anchored-claims.md, row 9), in the words a reader meets. */
export const PART_GROUP_WORDS = { no_longer_holds: "no longer holds", done_or_settled: "done or settled" } as const;
export type PartGroup = keyof typeof PART_GROUP_WORDS;
/**
 * A group as one this server knows, by PART_GROUP_WORDS' own keys, else null: a word of a later brain is no group
 * here, and neither is the name of a property every object has. The one guard every read of a group makes: the
 * listing, the pages, fetch and the validity read (PR 3c-2's review pass 2 and PR 3c-3's review pass 1, each of
 * which found copies: four below this cut, and three with the validity read's).
 */
export const partGroupOf = (g: unknown): PartGroup | null => (typeof g === "string" && Object.hasOwn(PART_GROUP_WORDS, g) ? g as PartGroup : null);

/**
 * How many characters of a text the listing gives either side of a quote (163's p_context, which admits 0 to 500).
 * Whether a context was cut from a longer text is the listing's to say (PartQuote's `moreBefore` and `moreAfter`):
 * a reader that told it from the context's length marked one that reached its text's edge as cut (review pass 1).
 */
export const PART_CONTEXT = 120;

/**
 * One of a part's two quotes, as its thought holds it now. `text` is the row's own: its thought's characters as the
 * pass read them. `inText`: the thought's text holds it, read as the part's identity reads a statement (case and
 * white space folded). A text that has not moved since the part was judged is not judged again: the pass found the
 * quote there by its own rule. One that has moved is asked for whole words, no letter or digit on either side, by
 * the database's classes (163's ob1_part_quote_place; review pass 3: every text was asked, and where the database's
 * classes differ from the pass's an unmoved text read as having lost its quote).
 * `before` and `after`: up to PART_CONTEXT characters either side of the place the listing shows it at, where the
 * text holds the row's characters there: the first place the database reads as whole words, or, in a text that has
 * not moved and has none, the first place of the characters (review pass 5: this said "its first place" of every
 * text). Null where the text holds them only as the fold reads them, only inside a longer word once it has moved,
 * or not at all. `moreBefore` and `moreAfter`: the text goes on beyond that context; false where the context reaches the
 * text's edge, and where there is none. The shape is one-line.ts's QuoteIn, which makes a quote's pieces for the
 * listing's block and the settled parts page (SMD-4787: that file typed a copy of it).
 */
export type PartQuote = QuoteIn;

/**
 * One thought of a part's pair as it is now: `head` its first 200 characters and `headMore` whether its text goes on
 * beyond them (review pass 4: a reader told that from the cleaned head's length), `edited` whether its text has moved
 * since the part was judged, `trust` the word its text was written under (`ingested`: outside text, which a listing
 * marks before it prints the text, SMD-1724; null where none is recorded), and `supersededBy` the thought that
 * supersedes it now: its newest successor by capture time, as every read of a thought names one (068's rule; review
 * pass 2: the listing named the first, as the proposals' listing does, 094); null when none does.
 */
export type PartSide = { id: string; created_at: string | null; head: string; headMore: boolean; edited: boolean; trust: string | null; supersededBy: string | null };

/**
 * The whole-thought proposal on a part's pair (029 holds one a pair): `supersedingId` the thought an accept made
 * stand, null unless accepted; `byPass` a rejection that is the pass's own settle (067's marker on the note), which
 * no reviewer made; `note` that settle's own note, marker and all, which says why, and null for any other proposal
 * (review pass 3: the listing read the note for its marker and dropped it, and a reader was sent to the proposals'
 * listing for the cause, where no door reads one proposal).
 */
export type PartWhole = { id: string; status: string; verdict: string; supersedingId: string | null; byPass: boolean; note: string | null };

/**
 * One row of migration 163's listing: a settled part (151), with its two quotes as its thoughts hold them now. The
 * holder's thought holds the statement, and the pair's other thought the words that show it.
 */
export type SettledPart = {
  id: string;
  status: PartStatus;
  holder: "older" | "newer";
  /** One of SMD-3116's eight settling labels, kept as data; anything that acts on a part reads `group`. */
  word: string;
  group: PartGroup;
  reason: string;
  judgeKey: string;
  judgedAt: string;
  reviewedAt: string | null;
  reviewNote: string | null;
  /** Who decided an accepted or rejected row; null on an undecided row and on a decided one whose decision named nobody. */
  reviewer: ListedReviewer | null;
  statement: PartQuote;
  shownBy: PartQuote;
  older: PartSide;
  newer: PartSide;
  whole: PartWhole | null;
};

/** Where a page ended on the listing's order: `judgedAt` Postgres's own text of the time, to the microsecond. */
export type PartPosition = { judgedAt: string; id: string };

/** What a reader asks the listing for: a status (null: every one), a page's size, one pass's key, and the place to start after. */
export type PartsQuery = { status?: PartStatus | null; limit?: number; judgeKey?: string; after?: PartPosition };

/** A page of the listing: `next` the place the next page starts after, null when none follows; `remaining` how many follow this page. */
export type PartPage = { parts: SettledPart[]; next: PartPosition | null; remaining: number };

const text = (v: unknown): string | null => (v == null ? null : String(v));

/**
 * The thought that holds a part's statement, as every reader takes it: `newer`, or else `older`. 151's CHECK admits
 * the two words alone; a value off the wire can carry another, and it is read as the older thought's. One rule for
 * the listing's row, the block and the reply's value (SMD-4446 PR 3a-2, review pass 4: each had typed it, and the
 * two in render.ts had each read the raw word once in an earlier pass). "Every reader" is this server's: the SQL of
 * 151 and of the listing reads `older`, or else `newer`, so a third word would be the newer thought's there. No row
 * holds one, and the two are left as they are (review pass 6).
 */
export const holderOf = (p: { holder?: unknown }): "older" | "newer" => (p.holder === "newer" ? "newer" : "older");
/** The quote a part takes from one side: the statement from its holder, the words that show it from the other thought. */
export const sideQuote = (p: { holder?: unknown; statement: PartQuote; shownBy: PartQuote }, side: "older" | "newer"): PartQuote =>
  holderOf(p) === side ? p.statement : p.shownBy;

/** list_settled_parts's row → SettledPart. */
export function normalisePart(r: Record<string, unknown>): SettledPart {
  const quote = (name: "statement" | "shown_by"): PartQuote =>
    ({ text: String(r[name]), inText: r[`${name}_in_text`] === true, before: text(r[`${name}_before`]), after: text(r[`${name}_after`]),
       moreBefore: r[`${name}_more_before`] === true, moreAfter: r[`${name}_more_after`] === true });
  const side = (name: "older" | "newer"): PartSide =>
    ({ id: String(r[`${name}_id`]), created_at: isoTimestampOrNull(r[`${name}_created_at`]), head: String(r[`${name}_head`] ?? ""), headMore: r[`${name}_head_more`] === true, edited: r[`${name}_edited`] === true,
       trust: text(r[`${name}_trust`]), supersededBy: text(r[`${name}_superseded_by`]) });
  // A name that shows nothing names nobody: white space, controls, zero-width characters or direction marks alone
  // (review pass 5: the raw name was tested here, so a part decided under such a name with no agent was a reviewer
  // to every reader of the value, while the block said no actor was recorded, in the proposals' sentence about a
  // decision made before migration 114, which no part predates; and a zero-width name printed as a name).
  const recorded = text(r.reviewed_by);
  const name = recorded !== null && visibleIn(recorded) ? recorded : null;
  const agentRecorded = r.reviewed_by_agent === true;
  return {
    id: String(r.id),
    status: String(r.status) as PartStatus,
    holder: holderOf(r),
    word: String(r.word),
    group: String(r.word_group) as PartGroup,
    reason: String(r.reason),
    judgeKey: String(r.judge_key),
    judgedAt: isoTimestamp(r.judged_at),
    reviewedAt: isoTimestampOrNull(r.reviewed_at),
    reviewNote: text(r.review_note),
    // No name and no agent is nobody; the agent's id stays out (ListedReviewer).
    reviewer: name !== null || agentRecorded ? { name, agentRecorded, kind: text(r.reviewed_by_kind), kindNow: text(r.reviewed_by_kind_now) } : null,
    statement: quote("statement"),
    shownBy: quote("shown_by"),
    older: side("older"),
    newer: side("newer"),
    whole: r.whole_id == null ? null
      : { id: String(r.whole_id), status: String(r.whole_status), verdict: String(r.whole_verdict), supersedingId: text(r.whole_superseding_id), byPass: r.whole_by_pass === true, note: text(r.whole_note) },
  };
}

/**
 * The error a brain short of migration 163 answers the listing with, and one that records 163 whose listing was
 * dropped since: the function by the six arguments listParts calls it with. A later file that gives the listing
 * other arguments is another error on a brain that holds 163, and is not answered with this file's name (review
 * pass 3 of PR 3a-2: any signature read as this one).
 */
export const PARTS_LISTING_MISSING = /list_settled_parts\(text, ?integer, ?text, ?timestamp with time zone, ?uuid, ?integer\) does not exist/;
// Whether a brain holds the listing is asked by the status lines before they name --parts (review pass 5: both named
// it on a brain at 151 to 160): a column of the parts' store's own question, and the file to apply beside it
// (consolidate-decide.ts's PARTS_STORE_SQL and PARTS_LISTING_HINT, since review pass 6).

/**
 * A page of the settled parts in one status (null: every status), oldest judged first: migration 163's listing, its
 * six arguments always given and its columns by name, never `*`, as the proposals' listing is read (SMD-3302: a
 * later file that adds a column leaves this statement's result type as it was). `after` starts past that place. A
 * cursor whose time Postgres cannot read is the caller's (ListCursorRefused), as list_thoughts' is. The time is
 * asked again on `sql` to tell, so `sql` is a pool's handle: inside a transaction that second question is refused
 * with the transaction (25P02), and that refusal is what the caller would be given (review pass 5; no caller passes
 * a transaction's handle).
 */
export async function listParts(sql: SQL, opts: PartsQuery): Promise<PartPage> {
  const a = opts.after;
  let rows: Record<string, unknown>[];
  try {
    rows = (await sql`
      SELECT id, status, holder, statement, shown_by, word, word_group, reason, judge_key, judged_at, reviewed_at, review_note,
             reviewed_by, reviewed_by_agent, reviewed_by_kind, reviewed_by_kind_now,
             older_id, older_created_at, older_head, older_head_more, older_edited, older_trust, older_superseded_by,
             newer_id, newer_created_at, newer_head, newer_head_more, newer_edited, newer_trust, newer_superseded_by,
             statement_in_text, statement_before, statement_after, statement_more_before, statement_more_after,
             shown_by_in_text, shown_by_before, shown_by_after, shown_by_more_before, shown_by_more_after,
             whole_id, whole_status, whole_verdict, whole_superseding_id, whole_by_pass, whole_note, page_key, remaining
        FROM list_settled_parts(${opts.status === undefined ? "pending" : opts.status}::text, ${opts.limit ?? null}::int, ${opts.judgeKey ?? null}::text,
                                ${a?.judgedAt ?? null}::timestamptz, ${a?.id ?? null}::uuid, ${PART_CONTEXT}::int)`) as Record<string, unknown>[];
  } catch (e) {
    if (!a || !timeCastFailed(e)) throw e;
    const unread = await sql`SELECT ${a.judgedAt}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
    if (unread) throw new ListCursorRefused();
    throw e;
  }
  // Each row's page_key is its place for the next call; remaining counts the selection from this page's first on,
  // so what follows the page is that less the rows listed (110's shape).
  const remaining = rows.length ? Math.max(0, Number(rows[0].remaining) - rows.length) : 0;
  const lastKey = remaining > 0 ? JSON.parse(String(rows[rows.length - 1].page_key)) as string[] : null;
  return { parts: rows.map(normalisePart), next: lastKey ? { judgedAt: lastKey[0], id: lastKey[1] } : null, remaining };
}
