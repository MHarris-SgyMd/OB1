// Settled parts, read (SMD-4446 PR 3c): the accepted parts that stand on a thought, as fetch carries them whole and
// as search_thoughts, search_thoughts_keyword and list_thoughts mark them on a page.
//
// A settled part (151) is a statement of one thought that the other thought of a pair shows no longer holds, or is
// done. A reviewer's accept makes it stand: the accept supersedes and demotes nothing, and a read of the thought says
// which of its statements a later record settled, what settled it, and the thought that did (the ticket's words for
// PR 3). One rule for every read, migration 164's: an accepted part stands on its thought while the thought's text
// says the statement. The rule whole, with what an edit does to a part, is that file's header (item 2) and the
// function's COMMENT, and is not written out here (PR 3c-1's review pass 4: it was, one of a dozen copies). The
// parts of a thought come in the order its text says them, and are counted as parts: one for each pair's judgement.
//
// fetch gives each part whole: the statement (the thought's own words), the words that show it and the thought they
// are from, with its trust. MCP's reply marks that thought's title where it is outside text, as a relation's other
// thought's is, and puts the ingested notice before its words (render.ts); REST's value carries neither mark. A
// search or list page gives the statement, which is the result's own text, and names the thought that shows it by
// its place on the page or its id: never its words or its title, as the relations label names another thought
// (SMD-2726, review pass 1: a label must not carry outside text into a read filtered to keep it out). The
// ChatGPT-shape search carries none; fetch has them. It labels and never ranks: nothing here is read by a search's
// order. The thought and its parts are two reads: an edit of the thought between them shows in that one reply, as a
// relation's `stale` can (PR 3c-1's review pass 1 measured it; not taken, one request wide).

import { labelReadAgain, labelUnreadOnce, type ThoughtStore } from "../store.ts";
import { partGroupOf, type PartGroup } from "../part-listing.ts";
import { PARTS_ON_FETCH, PARTS_ON_PAGE, PARTS_UNREAD_WHY, type PartOn } from "../parts-on.ts";
import { otherThought, type RelatedThought } from "./relations.ts";
import { faultCode, faultMessage } from "../sqlstate.ts";
import { oneLine } from "../one-line.ts";

/**
 * The thought that shows a part, as fetch gives it: a relation's other thought, always with its title. Its id,
 * title, trust (`ingested` for outside text), time and the thought superseding it, built where a relation's is
 * (PR 3c-1's review pass 3).
 */
export type SettledBy = RelatedThought & { title: string };
/**
 * A part as fetch shows it: its id; the group anything that acts on it reads, null for one this server does not
 * know (a brain migrated ahead); the writer's word, kept as data; the statement, the thought's own words; the words
 * that show it, the other thought's, and that thought (`otherIs` older or newer of the pair, by capture order); when
 * it was accepted; `editedSince`, the thought's text has moved since the part was judged, the statement still in it;
 * and `shownByInText`, the other thought's text still holds the words that show it.
 */
export type SettledShown = {
  id: string; group: PartGroup | null; word: string; statement: string; shownBy: string; otherIs: "older" | "newer"; by: SettledBy;
  acceptedAt: string | null; editedSince: boolean; shownByInText: boolean;
};
/**
 * A part as a search or list page marks it: fetch's less every word of the other thought, neither `shownBy` nor a
 * title. By type, and by a read that leaves both in the database (review pass 1: one shape with the two optional
 * served both reads, told apart by a positional flag, and a page's read fetched the words to drop them). The type
 * says what a mark lacks (review pass 2: it named only what a mark has, so a whole part was assignable to one).
 */
export type SettledMark = Omit<SettledShown, "shownBy" | "by"> & { shownBy?: never; by: Omit<SettledBy, "title"> & { title?: never } };
/** A thought's parts: the first shown, in the order its text says them, and how many more stand. */
export type SettledHit<P> = { settled: P[]; settledMore: number };

/** A part as a page marks it. */
const mark = (p: PartOn, superseded: Record<string, string>): SettledMark => ({
  id: p.id, group: partGroupOf(p.group), word: p.word, statement: p.statement, otherIs: p.otherIs,
  by: otherThought(p.other, superseded[p.other.id]),
  acceptedAt: p.acceptedAt, editedSince: p.holderEdited, shownByInText: p.shownByInText,
});
/**
 * A part as fetch shows it: the mark, with the other thought's words and its title, its fields written out in
 * fetch's order. A read asked for the words that gave none is a failed read, said as one, and not a part whose
 * words are "" under a title of its date alone (review pass 2). The statement and the words that show it through
 * the replies' cleaner (oneLine), as the parts' listing quotes them, and the title through thoughtTitle's: fetch's
 * value is its reply as JSON, and these were passed through as stored (SMD-5789). A page's mark is not: its MCP
 * text quotes the statement through the same cleaner.
 */
const whole = (p: PartOn, superseded: Record<string, string>): SettledShown => {
  if (p.shownBy === null || p.other.head === null) throw new Error("the read gave a part without the other thought's words, which it was asked for");
  const m = mark(p, superseded);
  return {
    id: m.id, group: m.group, word: m.word, statement: oneLine(m.statement), shownBy: oneLine(p.shownBy), otherIs: m.otherIs,
    by: otherThought(p.other, superseded[p.other.id], p.other.head),
    acceptedAt: m.acceptedAt, editedSince: m.editedSince, shownByInText: m.shownByInText,
  };
};
type Shape<P> = (p: PartOn, superseded: Record<string, string>) => P;
/**
 * How a label reads: how many parts of a thought, with the other thought's words or without, and the shape that
 * carries them or cannot. One value, so in the two readings this file makes (WHOLE and MARKED, each typed by its
 * part) a count, a flag and a shape of another reading do not compile together. The type alone does not close it: an
 * argument wider than a part, `Reading<unknown>`, takes a page's count and flag with fetch's shape, and nothing here
 * names one (review pass 7: this said "do not compile together" of every reading).
 * Review pass 2 tied the flag to the shape, where they were two positional arguments. Review pass 3 ties the count,
 * which still was one, and the part's type follows from the reading, where an assertion stood in for it. Review
 * pass 4: the count was `number` in both arms, so fetch's twenty compiled as a page's; each arm names its own.
 */
type Reading<P> = P extends SettledShown ? { per: typeof PARTS_ON_FETCH; words: true; shape: Shape<P> } : { per: typeof PARTS_ON_PAGE; words: false; shape: Shape<P> };
const WHOLE: Reading<SettledShown> = { per: PARTS_ON_FETCH, words: true, shape: whole };
const MARKED: Reading<SettledMark> = { per: PARTS_ON_PAGE, words: false, shape: mark };
/**
 * This label's name where the log's said-once rule keeps its reasons (store.ts's labelUnreadOnce): a failed read is
 * said once a reason until a read succeeds. Every page read makes this read, so a brain before 164 or a role without
 * the table would otherwise write a line a search (review pass 2: before the pages only fetch asked).
 */
export const SETTLED_LABEL = "settled";
/**
 * A failed read's reason as the said-once rule keeps it: its code and the head of what was said (review pass 3: the
 * code alone, so a second cause under one SQLSTATE was never said while no read succeeded). One key for a failure the
 * pages' read threw and for the validity read's mark, which is the same read made in the database (SMD-4446 PR 3c-3,
 * review pass 5: each typed it, so nothing held that a failure one of them said is not said again by the other).
 * A read the catalog rules out is no thrown failure: the pages' store answers a word for it, and that word is its
 * key (`standing`, below), which the validity read, asking no catalog, never keeps. So where 164's function itself
 * is away the pages say it under `no_function` and a validity call under what Postgres said, 42883, a line each for
 * the one cause; a role without the table is the pages' `ungranted` alone, the validity read naming the role in its
 * value and writing no line (review pass 6: pass 5 wrote "the same key" of every failure, and no row made a page
 * read to hold it).
 */
export const settledReason = (code: string, message: string): string => `${code}: ${message.slice(0, 80)}`;

/**
 * The read both labels make: per thought asked for, the accepted parts standing on it, the first of them in its text's
 * order and how many more. One read for the thoughts, and one for the thoughts superseding the ones that show a part.
 * Best-effort, as the relations label is: a brain before 164, a role without settled_parts, or a parts read that
 * fails gives null: not read, which the reply says, and the log says why, once a reason until a read succeeds; a
 * thought with none is absent. SqlStore tells the first two from the catalog and answers them `unread`: a read it
 * rules out sends no statement to fail (PR 3c-1's review pass 4) and ends no operation of the store as a fault
 * (PR 3c-1's review pass 5). Where it still remembers that it could read, it sends the statement, which fails: a
 * minute at most (PR 3c-1's review pass 7: this said no statement is sent to fail at each read; store-sql.ts's
 * settledUnreadNow says when). That, and a lock not granted in the function's 200 ms, are among the reads that fail.
 * The superseding read is the store's own best-effort one: SqlStore's answers none where it fails, so there
 * `supersededBy` reads null and nothing is said (PR 3c-1's review pass 2: this said every failed read gives null;
 * SMD-4639). A store whose read throws is taken as not read, as the parts' is, and so is a part the shape refuses.
 */
async function standing<P>(store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, hits: readonly { id: string }[], as: Reading<P>): Promise<Record<string, SettledHit<P>> | null> {
  const ids = hits.map((h) => h.id);
  const out: Record<string, SettledHit<P>> = {};
  if (ids.length === 0) return out;
  try {
    const answer = await store.settledPartsAmong(ids, as.per, as.words);
    if (answer.unread !== null) {
      // The catalog rules the read out: the store's answer, and no fault of its operation (PR 3c-1's review pass 5).
      // Said once a reason, as a read that failed is.
      if (labelUnreadOnce(SETTLED_LABEL, answer.unread)) console.error(`settled: the settled parts read failed (${answer.unread}): ${PARTS_UNREAD_WHY[answer.unread]}; results carry settled: null`);
      return null;
    }
    const read = answer.parts;
    const others = [...new Set(Object.values(read).flatMap((r) => r.parts.map((p) => p.other.id)))];
    const superseded: Record<string, string> = others.length ? await store.supersededAmong(others) : {};
    for (const [id, r] of Object.entries(read)) out[id] = { settled: r.parts.map((p) => as.shape(p, superseded)), settledMore: Math.max(0, r.total - r.parts.length) };
    labelReadAgain(SETTLED_LABEL);
  } catch (e) {
    // A rejection that is no object has no code and no message of its own (review pass 4: the read of `errno` threw
    // on one that was undefined or null, inside the catch, and the label rejected where it answers null). Nor has one
    // that cannot be made text (review pass 5: String() of an object with no prototype, or of a code whose toString
    // is no function, threw here). Nor one whose field throws as it is read (review pass 6: the two fields were read
    // outside the guard that makes them text, so a getter that throws, or a revoked proxy, made the label reject from
    // inside its catch: the third of one family in three passes). faultCode and faultMessage (sqlstate.ts, SMD-4733)
    // read each half and make it text inside one guard, so the family is closed by its shape.
    const code = faultCode(e), message = faultMessage(e);
    // A reason is the code and the head of the message (settledReason; review pass 3: the code alone, so a second
    // cause under one SQLSTATE, another missing function or a second table refused, and every failure with no code
    // after the first, was never said while no read succeeded: the log's one line named a cause already mended).
    if (labelUnreadOnce(SETTLED_LABEL, settledReason(code, message))) console.error(`settled: the settled parts read failed (${code}): ${message.slice(0, 200)}; results carry settled: null`);
    return null;
  }
  return out;
}

/** fetch's label: the first PARTS_ON_FETCH parts of the one thought, each whole. It labels and never ranks. */
export const settledOnFetch = (store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, thought: { id: string }) =>
  standing(store, [thought], WHOLE);
/** A page's label: the first PARTS_ON_PAGE parts of each result, with no word of the other thought. It labels and never ranks. */
export const settledOnPage = (store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, hits: readonly { id: string }[]) =>
  standing(store, hits, MARKED);

/** A result's settled fields where every page read carries them: null when the read failed, else the parts and the rest's count. */
export const settledLabel = (all: Record<string, SettledHit<SettledMark>> | null, id: string): { settled: SettledMark[] | null; settledMore: number } =>
  all === null ? { settled: null, settledMore: 0 } : (all[id] ?? { settled: [], settledMore: 0 });
/**
 * fetch's settled fields (ChatGPT's shape): only where the thought holds a standing part, as `relations` is carried,
 * so a thought with none keeps the shape exactly; `settled: null` when the read failed.
 */
export const settledResult = (all: Record<string, SettledHit<SettledShown>> | null, id: string): { settled?: SettledShown[] | null; settledMore?: number } => {
  if (all === null) return { settled: null };
  const r = all[id];
  return r?.settled.length ? { settled: r.settled, ...(r.settledMore > 0 ? { settledMore: r.settledMore } : {}) } : {};
};
