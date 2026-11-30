// Settled parts, read (SMD-4446 PR 3c): the accepted parts that stand on a thought, as fetch carries them whole and
// as search_thoughts, search_thoughts_keyword and list_thoughts mark them on a page.
//
// A settled part (151) is a statement of one thought that the other thought of a pair shows no longer holds, or is
// done. A reviewer's accept makes it stand: the thought is not superseded and not demoted, and a read of it says
// which of its statements a later record settled, what settled it, and the thought that did (the ticket's words for
// PR 3). One rule for every read, migration 157's: an accepted part stands on its thought while the thought's text
// still says the statement as whole words, both read as the part's identity reads a statement, so a statement edited
// out, or that an edit ran on into a letter or digit, is on no read, and a pending, stale or rejected part never is.
// One an edit continued past a punctuation mark ("$5" to "$5.50") still stands, with `editedSince` true (SMD-4638).
// Standing is read from the words each time: a statement that is in the text again is shown again. The parts of
// a thought come in the order its text says them, and are counted as parts: one for each pair's judgement.
//
// fetch gives each part whole: the statement (the thought's own words), the words that show it and the thought they
// are from, its title marked by its trust where it is outside text, as a relation's other thought is; the reply puts
// the ingested notice before such a thought's words (render.ts). A search or list page gives the statement, which is
// the result's own text, and names the thought that shows it by its place on the page or its id: never its words or
// its title, as the relations label names another thought (SMD-2726, review pass 1: a label must not carry outside
// text into a read filtered to keep it out). The ChatGPT-shape search carries none; fetch has them. It labels and
// never ranks: nothing here is read by a search's order. The thought and its parts are two reads: an edit of the
// thought between them shows in that one reply, as a relation's `stale` can (PR 3c-1's review pass 1 measured it;
// not taken, one request wide).

import { thoughtTitle } from "../thoughts.ts";
import type { ThoughtStore } from "../store.ts";
import { PART_GROUP_WORDS, type PartGroup } from "../part-listing.ts";
import { PARTS_ON_FETCH, PARTS_ON_PAGE, type PartOn, type PartsOn } from "../parts-on.ts";
import type { Trust } from "./filter.ts";
import { trustWord } from "./relations.ts";

/** The thought that shows a part, as fetch gives it: its id, title, time, trust (`ingested` for outside text) and the thought superseding it. */
export type SettledBy = { id: string; title: string; trust: Trust | null; created_at: string | null; supersededBy: string | null };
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
 * served both reads, told apart by a positional flag, and a page's read fetched the words to drop them).
 */
export type SettledMark = Omit<SettledShown, "shownBy" | "by"> & { by: Omit<SettledBy, "title"> };
/** A thought's parts: the first shown, in the order its text says them, and how many more stand. */
export type SettledHit<P = SettledShown> = { settled: P[]; settledMore: number };

const groupWord = (g: string): PartGroup | null => (Object.hasOwn(PART_GROUP_WORDS, g) ? g as PartGroup : null);

/** A part as a page marks it. */
const mark = (p: PartOn, superseded: Record<string, string>): SettledMark => ({
  id: p.id, group: groupWord(p.group), word: p.word, statement: p.statement, otherIs: p.otherIs,
  by: { id: p.other.id, trust: trustWord(p.other.trust), created_at: p.other.created_at, supersededBy: superseded[p.other.id] ?? null },
  acceptedAt: p.acceptedAt, editedSince: p.holderEdited, shownByInText: p.shownByInText,
});
/** A part as fetch shows it: the mark, with the other thought's words and its title. */
const whole = (p: PartOn, superseded: Record<string, string>): SettledShown => {
  const m = mark(p, superseded);
  return {
    id: m.id, group: m.group, word: m.word, statement: m.statement, shownBy: p.shownBy ?? "", otherIs: m.otherIs,
    by: { id: m.by.id, title: thoughtTitle(p.other.head ?? "", p.other.created_at), trust: m.by.trust, created_at: m.by.created_at, supersededBy: m.by.supersededBy },
    acceptedAt: m.acceptedAt, editedSince: m.editedSince, shownByInText: m.shownByInText,
  };
};

/**
 * The read both labels make: per thought asked for, the accepted parts standing on it, the first `per` in its text's
 * order and how many more. One read for the thoughts, and one for the thoughts superseding the ones that show a part.
 * Best-effort, as the relations label is: a brain before 157, a role without settled_parts, or a parts read that
 * fails gives null: not read, which the reply says, and the log says why; a thought with none is absent. The
 * superseding read is the store's own best-effort one: SqlStore's answers none where it fails, so there
 * `supersededBy` reads null and nothing is said (PR 3c-1's review pass 2: this said every failed read gives null;
 * SMD-4639). A store whose read throws is taken as not read, as the parts' is.
 */
async function standing<P>(store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, hits: readonly { id: string }[], per: number, words: boolean,
  shape: (p: PartOn, superseded: Record<string, string>) => P): Promise<Record<string, SettledHit<P>> | null> {
  const ids = hits.map((h) => h.id);
  const out: Record<string, SettledHit<P>> = {};
  if (ids.length === 0) return out;
  let read: Record<string, PartsOn>, superseded: Record<string, string>;
  try {
    read = await store.settledPartsAmong(ids, per, words);
    const others = [...new Set(Object.values(read).flatMap((r) => r.parts.map((p) => p.other.id)))];
    superseded = others.length ? await store.supersededAmong(others) : {};
  } catch (e) {
    const err = e as { errno?: unknown; code?: unknown; message?: unknown };
    console.error(`settled: the settled parts read failed (${String(err.errno ?? err.code ?? "no code")}): ${String(err.message ?? e).slice(0, 200)}; results carry settled: null`);
    return null;
  }
  for (const [id, r] of Object.entries(read)) out[id] = { settled: r.parts.map((p) => shape(p, superseded)), settledMore: Math.max(0, r.total - r.parts.length) };
  return out;
}

/** fetch's label: the first PARTS_ON_FETCH parts of the one thought, each whole. It labels and never ranks. */
export const settledOnFetch = (store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, thought: { id: string }) =>
  standing(store, [thought], PARTS_ON_FETCH, true, whole);
/** A page's label: the first PARTS_ON_PAGE parts of each result, with no word of the other thought. It labels and never ranks. */
export const settledOnPage = (store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, hits: readonly { id: string }[]) =>
  standing(store, hits, PARTS_ON_PAGE, false, mark);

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
