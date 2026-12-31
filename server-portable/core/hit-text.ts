// A hit's text as a search or a list shows it (SMD-3251): up to a bound, so one
// long thought cannot fill a client's tool-output cap and lose the page's other
// hits with it. Nothing bounds a thought's size where it is written (a capture
// over MCP has no cap, nor has an import), so a reply bounds what it shows of
// each hit: its start, or, for a hit holding an exact match that ends past
// that start, a window around the first one. fetch still returns the whole
// text. The REST core cuts its search and list answers with this (rest/app.ts),
// and render.ts cuts what an MCP reply prints, so both say the same; a hit the
// REST core already cut carries its `cut`, and is printed as it came.
//
// The bound counts UTF-16 code units, JavaScript's string length, and the words
// say so. A cut never splits a surrogate pair at either end, so a cut text can
// be a unit shorter than the bound.

/** The most of a hit's text a search or list reply shows, in UTF-16 code units. */
export const HIT_TEXT_MAX = 4000;

/**
 * Where a hit's text was cut: `length` the whole text's, `start` and `end` the
 * shown part's place in it ([start, end)), `more` the units not shown (length
 * less what is shown), all in UTF-16 code units; `at` is `head` for the text's
 * start, `match` for a window around its first exact match, which ends past the
 * head.
 */
export type HitCut = { length: number; start: number; end: number; more: number; at: "head" | "match" };

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The first place one of `needles` is in `text`, as [start, end), case folded as the keyword search folds it; null where none is. */
export function firstMatch(text: string, needles: readonly string[]): [number, number] | null {
  let best: [number, number] | null = null;
  for (const n of needles) {
    if (typeof n !== "string" || n === "") continue;
    const m = new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").exec(text);
    if (m && (best === null || m.index < best[0])) best = [m.index, m.index + m[0].length];
  }
  return best;
}

/**
 * A hit's text up to `max` UTF-16 code units, and where it was cut (null when it
 * is shown whole: a text exactly `max` long is). A text holding one of
 * `needles` (the keyword search's query, or the exact literals a search
 * matched) whose first match ends past the head is shown as a window around
 * that match, clamped to the text's ends; any other, its head.
 */
export function cutHitText(text: string, needles: readonly string[] = [], max = HIT_TEXT_MAX): { text: string; cut: HitCut | null } {
  if (text.length <= max) return { text, cut: null };
  let start = 0, at: HitCut["at"] = "head";
  const m = firstMatch(text, needles);
  if (m && m[1] > max) {
    at = "match";
    const len = m[1] - m[0];
    // The match in the middle of the window; a match longer than the window shows its own start.
    start = len >= max ? m[0] : m[0] - Math.floor((max - len) / 2);
    start = Math.max(0, Math.min(start, text.length - max));
  }
  let end = Math.min(text.length, start + max);
  // No surrogate pair split at either end: a pair at the start is left out, as is one at the end.
  if (start > 0 && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start++;
  if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end--;
  return { text: text.slice(start, end), cut: { length: text.length, start, end, more: text.length - (end - start), at } };
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A value's `cut` read as a HitCut, or null where it is of no such shape. */
export function cutOf(v: unknown): HitCut | null {
  if (v === null || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  if (!isCount(c.length) || !isCount(c.start) || !isCount(c.end) || !isCount(c.more) || (c.at !== "head" && c.at !== "match")) return null;
  if (c.start > c.end || c.end > c.length || c.more !== c.length - (c.end - c.start)) return null;
  return { length: c.length, start: c.start, end: c.end, more: c.more, at: c.at };
}

/**
 * The text a reply shows of a hit, and its cut: a hit the REST core cut (its
 * `cut` of a shape, its content as long as the cut says) as it came; any other
 * cut here.
 */
export function shownText(h: { content: string; cut?: unknown }, needles: readonly string[] = []): { text: string; cut: HitCut | null } {
  const came = cutOf(h.cut);
  if (came && h.content.length === came.end - came.start) return { text: h.content, cut: came };
  return cutHitText(h.content, needles);
}

/** Where fetch reads a thought whole, by its id: the REST core's path for it. */
export type WholeAt = (id: string) => string;
type Hit = { id: string; content: string; cut?: unknown };

/** A hit with its text cut, and `cut` and `whole` beside it where it was; a hit shown whole is as it came. */
function boundHit<T extends Hit>(h: T, needles: readonly string[], whole: WholeAt): T {
  const { text, cut } = shownText(h, needles);
  return cut ? { ...h, content: text, cut, whole: whole(h.id) } : h;
}

// An answer with no hits (a suite's stub core) goes on as it came: the cut is of hits, not a check of the answer's shape.
/** search_thoughts' answer, each hit cut around the first of the literals it matched exactly. */
export const boundSearch = <V extends { hits: readonly (Hit & { matchedNeedles?: readonly string[] })[] }>(v: V, whole: WholeAt): V =>
  ({ ...v, hits: v.hits?.map((h) => boundHit(h, h.matchedNeedles ?? [], whole)) });
/** search_thoughts_keyword's answer, each hit cut around the query's first occurrence. */
export const boundKeyword = <V extends { query: string; hits: readonly Hit[] }>(v: V, whole: WholeAt): V =>
  ({ ...v, hits: v.hits?.map((h) => boundHit(h, [v.query], whole)) });
/** list_thoughts' answer, each thought's head. */
export const boundList = <V extends { thoughts: readonly Hit[] }>(v: V, whole: WholeAt): V =>
  ({ ...v, thoughts: v.thoughts?.map((t) => boundHit(t, [], whole)) });

/** A cut said in a reply: which part is shown, how much more there is, and how to read it whole. */
export function cutWords(c: HitCut): string {
  const where = c.at === "head"
    ? `its first ${c.end} of ${c.length} UTF-16 code units shown`
    : `UTF-16 code units ${c.start}–${c.end} of ${c.length} shown, a window around its first exact match, which ends past the first ${HIT_TEXT_MAX}`;
  return `✂ Text cut: ${where}; ${c.more} more not shown. fetch with its ID returns the whole text.`;
}

/** What the three listing tools' descriptions say of the cut (not fetch's, which returns the whole text). */
export const HIT_CUT_TEXT =
  `A hit's text longer than ${HIT_TEXT_MAX} UTF-16 code units is cut to at most that many: its start, or, where an exact match (the keyword query, or a literal search_thoughts matched) first ends past them, a window around that match. ` +
  "A `✂ Text cut:` line before the text says which part is shown and how many units more there are (the value's `cut`: `length`, `start`, `end`, `more`, `at` head or match); fetch with its id returns the whole text.";

/** What the REST core's search and list answers say of the cut (rest/openapi.ts). */
export const REST_CUT_TEXT =
  `Each hit's \`content\` is at most ${HIT_TEXT_MAX} UTF-16 code units (SMD-3251): a longer text is cut to its start, or, where an exact match (the keyword query, or a literal the search matched) first ends past them, to a window around that match, and the hit carries \`cut\` — \`length\` (the whole text's), \`start\` and \`end\` (the shown part's place in it), \`more\` (the units not shown) and \`at\` (head or match) — and \`whole\`, the path of fetch (GET /v1/thoughts/{id}), which returns the whole text. A hit shown whole carries neither.`;
