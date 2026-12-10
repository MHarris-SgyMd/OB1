// Settled parts, read (SMD-4446 PR 3c): the accepted parts that stand on a thought, as fetch carries them.
//
// A settled part (151) is a statement of one thought that the other thought of a pair shows no longer holds, or is
// done. A reviewer's accept makes it stand: the accept supersedes and demotes nothing, and a read of the thought says
// which of its statements a later record settled, what settled it, and the thought that did (the ticket's words for
// PR 3). One rule for every read, migration 163's: an accepted part stands on its thought while the thought's text
// says the statement. The rule whole, with what an edit does to a part, is that file's header (item 2) and the
// function's COMMENT, and is not written out here (review pass 4: it was, one of a dozen copies to keep alike). The
// parts of a thought come in the order its text says them, and are counted as parts: one for each pair's judgement.
//
// fetch gives each part whole: the statement (the thought's own words), the words that show it and the thought they
// are from, with its trust. MCP's reply marks that thought's title where it is outside text, as a relation's other
// thought's is, and puts the ingested notice before its words (render.ts); REST's value carries neither mark. It
// labels and never ranks: nothing here is read by a search's order. The thought and its parts are two reads: an edit
// of the thought between them shows in that one reply, as a relation's `stale` can (review pass 1 measured it; not
// taken, one request wide).

import type { ThoughtStore } from "../store.ts";
import { PART_GROUP_WORDS, type PartGroup } from "../part-listing.ts";
import { PARTS_ON_FETCH, PARTS_UNREAD_WHY, type PartOn, type PartsOn } from "../parts-on.ts";
import { otherThought, type RelatedThought } from "./relations.ts";

/**
 * The thought that shows a part: a relation's other thought, always with its title. Its id, title, trust (`ingested`
 * for outside text), time and the thought superseding it, built where a relation's is (review pass 3).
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
/** A thought's parts: the first shown, in the order its text says them, and how many more stand. */
export type SettledHit = { settled: SettledShown[]; settledMore: number };

const groupWord = (g: string): PartGroup | null => (Object.hasOwn(PART_GROUP_WORDS, g) ? g as PartGroup : null);

const shown = (p: PartOn, superseded: Record<string, string>): SettledShown => ({
  id: p.id, group: groupWord(p.group), word: p.word, statement: p.statement, shownBy: p.shownBy, otherIs: p.otherIs,
  by: otherThought(p.other, superseded[p.other.id], p.other.head),
  acceptedAt: p.acceptedAt, editedSince: p.holderEdited, shownByInText: p.shownByInText,
});

/**
 * The settled label: per result, the accepted parts standing on it, the first `per` in its text's order and how many
 * more. One read for the page, and one for the thoughts superseding the ones that show them. Best-effort, as the
 * relations label is: a brain before 163, a role without settled_parts, or a parts read that fails gives null: not
 * read, which the reply says, and the log says why; a result with none is absent. SqlStore tells the first two from
 * the catalog and answers them `unread`: a read it rules out sends no statement to fail (review pass 4) and ends no
 * operation of the store as a fault (review pass 5). Where it still remembers that it could read, it sends the
 * statement, which fails: a minute at most (review pass 7: this said no statement is sent to fail at each fetch;
 * store-sql.ts's settledUnreadNow says when). That, and a lock not granted in the function's 200 ms, are among the
 * reads that fail. The superseding read is the
 * store's own best-effort one: SqlStore's answers none where it fails, so there `supersededBy` reads null and
 * nothing is said (review pass 2: this said every failed read gives null; SMD-4639). A store whose read throws is
 * taken as not read, as the parts' is. It labels and never ranks.
 */
export async function settledOf(store: Pick<ThoughtStore, "settledPartsAmong" | "supersededAmong">, hits: readonly { id: string }[], per: number = PARTS_ON_FETCH): Promise<Record<string, SettledHit> | null> {
  const ids = hits.map((h) => h.id);
  const out: Record<string, SettledHit> = {};
  if (ids.length === 0) return out;
  let read: Record<string, PartsOn>, superseded: Record<string, string>;
  try {
    const answer = await store.settledPartsAmong(ids, per);
    if (answer.unread !== null) {
      console.error(`settled: the settled parts read failed (${answer.unread}): ${PARTS_UNREAD_WHY[answer.unread]}; results carry settled: null`);
      return null;
    }
    read = answer.parts;
    const others = [...new Set(Object.values(read).flatMap((r) => r.parts.map((p) => p.other.id)))];
    superseded = others.length ? await store.supersededAmong(others) : {};
  } catch (e) {
    const err = e as { errno?: unknown; code?: unknown; message?: unknown };
    console.error(`settled: the settled parts read failed (${String(err.errno ?? err.code ?? "no code")}): ${String(err.message ?? e).slice(0, 200)}; results carry settled: null`);
    return null;
  }
  for (const [id, r] of Object.entries(read)) out[id] = { settled: r.parts.map((p) => shown(p, superseded)), settledMore: Math.max(0, r.total - r.parts.length) };
  return out;
}

/**
 * fetch's settled fields (ChatGPT's shape): only where the thought holds a standing part, as `relations` is carried,
 * so a thought with none keeps the shape exactly; `settled: null` when the read failed.
 */
export const settledResult = (all: Record<string, SettledHit> | null, id: string): { settled?: SettledShown[] | null; settledMore?: number } => {
  if (all === null) return { settled: null };
  const r = all[id];
  return r?.settled.length ? { settled: r.settled, ...(r.settledMore > 0 ? { settledMore: r.settledMore } : {}) } : {};
};
