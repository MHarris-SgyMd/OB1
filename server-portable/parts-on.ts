// The settled parts that stand on a thought (SMD-4446 PR 3c): migration 162's settled_parts_on read as a value. One
// read for every surface that shows a thought with its accepted parts, as part-listing.ts is one read for the
// listing: the columns are named here once.

import type { SQL } from "bun";
import { isoTimestampOrNull } from "./store.ts";
import type { PartGroup } from "./part-listing.ts";

/** How many parts of one thought fetch shows; the rest are counted (162's p_per admits 1 to 50). */
export const PARTS_ON_FETCH = 20;
/** How many parts of one result a search or list page shows; the rest are counted, and fetch shows the thought's first PARTS_ON_FETCH. */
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
 * other thought's, each as the part's row keeps them; `shownBy` is null where the read was asked for no words.
 * `group` is what anything that acts on a part reads (151's word_group), `word` the writer's label, kept as data.
 * `otherIs`: which of the pair the other thought is, by capture order. `holderEdited`: the thought's text has moved
 * since the part was judged, the statement still in it. `shownByInText`: the other thought's text says the words
 * that show it, as written or as the fold reads them. When a part stands, and how a text is asked for a quote, is
 * the function's rule: 162's header, item 2, and its COMMENT (PR 3c-1's review pass 4: the rule was written out
 * here as well, one of a dozen copies to keep alike).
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

/** Why 162's read cannot be made on a brain, as its catalog says it: the function is not there, or this role holds no SELECT on the parts' table. */
export type PartsUnread = "no_function" | "ungranted";
/**
 * Each reason as the log says it. PR 3c-3's review pass 6: the first named the plain run alone. That mends a brain
 * before the file; on one past it, whose function was dropped or renamed by hand, a plain run skips the recorded
 * file and a re-apply puts the function back, as the validity reply's note says of the same state. Review pass 7:
 * with the stop that run needs, as preflight's remedy and that note say it.
 */
export const PARTS_UNREAD_WHY: Record<PartsUnread, string> = {
  no_function: "no settled_parts_on is on this brain: the migration that makes it is not applied (bun db/migrate.ts), or it is recorded and the function was dropped since (bun db/migrate.ts --reapply runs every file again, with the server and every worker stopped)",
  ungranted: "this server's role holds no SELECT on the settled_parts table (a grant of its columns alone is not counted): preflight's settled parts row has the grant",
};
/**
 * A read of the parts standing on some thoughts, as a store answers it: the parts by thought, or `unread`, why the
 * brain cannot give them, as its catalog said before any statement was sent to fail (PR 3c-1's review pass 4).
 *
 * PR 3c-1's review pass 5: that state is a value. The store threw an error of its own for it, from inside the traced store
 * operation, so with a collector named each read on such a brain ended a span as an error and added a point the
 * dashboard's faults series counts, for a state the reader takes as expected. A statement that fails is still
 * thrown: that one is a fault.
 */
export type PartsRead = { unread: null; parts: Record<string, PartsOn> } | { unread: PartsUnread; parts: null };

/**
 * Whether a statement's failure may say the catalog's answer has changed since a store remembered "readable": a
 * function not there (42883), or a privilege (42501). A store asks the catalog again for these alone. PR 3c-1's
 * review pass 5: it forgot at any failure, a lock's 55P03 among them, so under a lock each read sent the catalog's question and
 * then the statement that fails.
 *
 * PR 3c-1's review pass 6: the two codes are wider than the catalog's two answers. EXECUTE revoked on the read's function or
 * on a helper under it, a helper gone, and a function of the read's name with other arguments beside none of its
 * own, each fail with one of them, and the catalog's question, which asks after the function's name and the
 * table's SELECT, still answers "readable": the store asked the catalog and sent the failing statement at every
 * read (run on PostgreSQL 16 by the sixth review, four such states). So a store asks again once for a failure, by
 * its code and its words (partsFailure), and where the catalog still answers "readable" the same failure does not
 * ask it a second time: one question a minute while such a state lasts, as while nothing is wrong.
 */
export const partsAnswerChanged = (e: unknown): boolean => ["42883", "42501"].includes(String((e as { errno?: unknown } | null | undefined)?.errno ?? ""));
/** A failure's code and words, by which a store tells one failure from the next: "" where they cannot be read. */
export const partsFailure = (e: unknown): string => {
  try { return `${String((e as { errno?: unknown } | null | undefined)?.errno ?? "")}: ${e instanceof Error ? e.message : String(e)}`; } catch { return ""; }
};

/**
 * Null when the read can be made, else why not. Asked of the catalog: whether a function of the name is visible
 * along the search path (pg_proc, pg_function_is_visible), and whether this role may read the table (to_regclass,
 * has_table_privilege). Neither raises for a thing that is not there, and each finds its object as the statement
 * itself does. The privilege asked is the table's own SELECT, which the grant groups give. A role granted the
 * read's columns alone, by hand, is answered "ungranted" though the statement would read (review pass 6, run on
 * PostgreSQL 16 by the review: the question is stricter than the statement there, and the reason says so). Neither
 * waits on a lock held on the table (run on PostgreSQL 16 under ACCESS EXCLUSIVE: answered at once). A table gone
 * from under the function, which is made by hand and which preflight fails, is not told apart here: the statement
 * is sent and fails, as any other fault.
 *
 * PR 3c-1's review pass 5: the function is asked for by its name. It was asked for by its exact signature (to_regprocedure),
 * while the statement below is written to outlive a later file that widens it: two arguments given, columns by
 * name. On a brain where a later file had dropped the short form for one with a defaulted argument, the question
 * answered "not on this brain" at every fetch and the statement itself answered (the fifth code review ran it on
 * PostgreSQL 16). A name that stands in two forms the call cannot choose between is the statement's own failure
 * to say, as any other fault's.
 */
export async function partsUnreadNow(sql: SQL): Promise<PartsUnread | null> {
  const [r] = (await sql`
    SELECT EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname = 'settled_parts_on' AND pg_function_is_visible(p.oid)) AS reader,
           CASE WHEN to_regclass('settled_parts') IS NULL THEN NULL ELSE has_table_privilege('settled_parts', 'SELECT') END AS granted`) as { reader: boolean; granted: boolean | null }[];
  return !r?.reader ? "no_function" : r.granted === false ? "ungranted" : null;
}

/**
 * The accepted parts standing on each of `ids`, at most `per` of each in the order its text says them: migration
 * 162's read, its two arguments always given and its columns by name, never `*` (SMD-3302: a later file that adds a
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
