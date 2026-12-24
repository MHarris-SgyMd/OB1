// The unreviewed and override marks' pure helpers (SMD-3671 PR 3, review pass 2; SMD-5390 PR 2): the items a
// priority's marks are about — the item itself, the open item its level is read from, the item it inherits from — keyed
// as 142 keys a finding's item. One place for the core's reads (reads.ts), plan_context's budget (plan.ts) and the
// words (render.ts), which each worked them out on their own; a leaf, so the renderer reaches no read.

import type { OverrideMark, UnreviewedMark } from "../store.ts";

/** An item as a finding keys it: its kind and key. */
export type MarkItem = { kind: string; key: string };
/** One item's marks as a value carries them: absent from a REST core older than the read that gives them. */
export type Marks = { unreviewed?: UnreviewedMark; override?: OverrideMark };
/** Anything that carries marks: a search result's priority, an agenda item, a board ticket. */
export type Markable = MarkItem & Marks & {
  fromItem?: ({ key: string } & Marks) | null;
  inheritedFrom?: ({ kind: string; key: string } & Marks) | null;
};

export const itemKey = (i: MarkItem) => `${i.kind}:${i.key}`;

/**
 * A priority's marks with the items they are about: its own, then its level's sources. `mark` the unreviewed mark,
 * `override` the override mark: one read reads both, so `mark` null (not checked) speaks for both.
 */
export const marksOn = (p: Markable): { item: MarkItem; mark: UnreviewedMark | undefined; override: OverrideMark | undefined }[] => [
  { item: { kind: p.kind, key: p.key }, mark: p.unreviewed, override: p.override },
  ...(p.fromItem ? [{ item: { kind: "item", key: p.fromItem.key }, mark: p.fromItem.unreviewed, override: p.fromItem.override }] : []),
  ...(p.inheritedFrom ? [{ item: { kind: p.inheritedFrom.kind, key: p.inheritedFrom.key }, mark: p.inheritedFrom.unreviewed, override: p.inheritedFrom.override }] : []),
];

/** The distinct items, by `kind:key`, whose marks among these were not checked (null). */
const unreadItems = (ps: readonly Markable[]): Set<string> =>
  new Set(ps.flatMap(marksOn).filter((m) => m.mark === null).map((m) => itemKey(m.item)));

/**
 * Whether these marks show a read that failed (review passes 3 and 5): a null mark on an item not among those past the
 * read's reach. One rule for the words and for plan_context's note, so the value and the text agree.
 */
export const showsFailure = (marks: readonly Markable[], unchecked: readonly MarkItem[] = []): boolean => {
  const past = new Set(unchecked.map(itemKey));
  return [...unreadItems(marks)].some((k) => !past.has(k));
};
