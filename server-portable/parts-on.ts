// The settled parts that stand on a thought (SMD-4446 PR 3c): migration 157's settled_parts_on read as a value. One
// read for every surface that shows a thought with its accepted parts, as part-listing.ts is one read for the
// listing: the columns are named here once.

import type { SQL } from "bun";
import { isoTimestampOrNull } from "./store.ts";
import type { PartGroup } from "./part-listing.ts";

/** How many parts of one thought fetch shows; the rest are counted (157's p_per admits 1 to 50). */
export const PARTS_ON_FETCH = 20;
/** How many parts of one result a search or list page shows; the rest are counted, and fetch shows them. */
export const PARTS_ON_PAGE = 3;

/**
 * The other thought of a part's pair, which holds the words that show the part: its id, capture time, trust
 * (`ingested` for outside text) and `head`, its first 500 characters as they are now: the length the reads title a
 * thought from (store.ts's THREAD_HEAD_CHARS; review pass 1: 200 gave a short title where a text opens on white space).
 * `head` is null where the read was asked for no words (a page's): the text stays in the database.
 */
export type PartOther = { id: string; created_at: string | null; trust: string | null; head: string | null };

/**
 * One accepted part standing on a thought: a statement of the thought that the other thought of a pair shows no
 * longer holds, or is done, as a reviewer accepted it. `statement` is the thought's own words, and `shownBy` the
 * other thought's, each as the part's row keeps them; `shownBy` is null where the read was asked for no words. `group` is what anything that acts on a part reads (151's
 * word_group), `word` the writer's label, kept as data. `otherIs`: which of the pair the other thought is, by capture
 * order. `holderEdited`: the thought's text has moved since the part was judged, the statement still in it.
 * `shownByInText`: the other thought's text says the words that show it, as written or as the fold reads them. A text
 * unmoved since the part was judged is not judged again; one that has moved is asked for whole words.
 */
export type PartOn = {
  id: string;
  statement: string;
  shownBy: string | null;
  word: string;
  group: PartGroup;
  otherIs: "older" | "newer";
  other: PartOther;
  acceptedAt: string | null;
  holderEdited: boolean;
  shownByInText: boolean;
};

/** A thought's standing parts as one read gives them: the first few in the order its text says them, and how many stand in all. */
export type PartsOn = { total: number; parts: PartOn[] };

const text = (v: unknown): string | null => (v == null ? null : String(v));

/** settled_parts_on's row → PartOn. */
export function normalisePartOn(r: Record<string, unknown>): PartOn {
  return {
    id: String(r.id),
    statement: String(r.statement),
    shownBy: text(r.shown_by),
    word: String(r.word),
    group: String(r.word_group) as PartGroup,
    otherIs: r.other_is === "older" ? "older" : "newer",
    other: { id: String(r.other_id), created_at: isoTimestampOrNull(r.other_created_at), trust: text(r.other_trust), head: text(r.other_head) },
    acceptedAt: isoTimestampOrNull(r.accepted_at),
    holderEdited: r.holder_edited === true,
    shownByInText: r.shown_by_in_text === true,
  };
}

/**
 * The accepted parts standing on each of `ids`, at most `per` of each in the order its text says them: migration
 * 157's read, its two arguments always given and its columns by name, never `*` (SMD-3302: a later file that adds a
 * column leaves this statement's result type as it was). A thought with none is absent. The rows come grouped by
 * thought and in order, as the function returns them. The function's row also gives when a part was judged and its
 * place in the text. No surface shows either, so neither is read here (PR 3c-1's review pass 2: both were
 * selected, and the first carried into the value, where nothing but the suites read it).
 *
 * `words`: with the other thought's words and its head (fetch), or without them (a search or list page, whose reply
 * may carry no word of that thought). Without, the statement gives NULL for both, so the text never leaves the
 * database, as the relations label's page read leaves its heads there (review pass 1: every page part fetched both
 * and dropped them). One statement, the flag bound into it as that read binds its own (review pass 2: two stood
 * here, their column lists kept alike by hand).
 */
export async function partsOn(sql: SQL, ids: readonly string[], per: number, words: boolean): Promise<Record<string, PartsOn>> {
  const out: Record<string, PartsOn> = {};
  if (ids.length === 0) return out;
  const rows = (await sql`
    SELECT holder_id, id, statement, word, word_group, other_is, other_id, other_created_at, other_trust,
           CASE WHEN ${words}::boolean THEN shown_by END AS shown_by, CASE WHEN ${words}::boolean THEN other_head END AS other_head,
           accepted_at, holder_edited, shown_by_in_text, total
      FROM settled_parts_on(${sql.array([...ids], "UUID")}::uuid[], ${per}::int)`) as Record<string, unknown>[];
  for (const r of rows) {
    const holder = String(r.holder_id);
    (out[holder] ??= { total: Number(r.total), parts: [] }).parts.push(normalisePartOn(r));
  }
  return out;
}
