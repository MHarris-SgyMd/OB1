/**
 * hit-text.ts — a page's hit as its text is shown (SMD-3251).
 *
 * search_thoughts, search_thoughts_keyword and list_thoughts give every hit on a page, and nothing bounds a thought's
 * size: a capture over MCP has no cap, and neither does an import. One long thought made a page too large for a
 * client, whose tool-output cap then cut or refused the reply and lost the page's other hits with it (SMD-2493's
 * review pass 3 measured 646,885 bytes for one keyword hit, 1,008,937 for each hit of a 1 MB conversation). So each
 * hit's text is held to HIT_TEXT_MAX characters, UTF-16 units as a string's length counts them, never through a
 * surrogate pair: its head, or, where the first literal the search matched ends past the head, the window around that
 * match, HIT_TEXT_LEAD characters before it. `fetch` returns the whole text, and a cut hit says so.
 *
 * The bound is the transports', not the core's: the REST core's answer (rest/app.ts's `answered`) and the MCP reply
 * (render.ts) hold each hit to it, and the core's operations keep the whole text, so a plugin's ctx.call still reads
 * a hit whole (smart-ingest compares a hit's text with an item's). The MCP server reads the REST core's held answer
 * and holds what it gets once more, so a REST core older than it, which sends each text whole, is held too.
 *
 * It imports nothing but types, so render.ts and the REST core take it without the core's graph.
 */

import type { KeywordResult, ListThoughtsResult, SearchThoughtsResult } from "./core/reads.ts";

/** The most of a hit's text a page shows, in characters (UTF-16 units). */
export const HIT_TEXT_MAX = 2_000;
/** How much of the text a window keeps before the match it is around, in characters. */
export const HIT_TEXT_LEAD = 400;

/**
 * A hit's text as a page gives it: `content` at most HIT_TEXT_MAX characters, and `contentChars` the whole text's
 * length. A cut hit also carries `contentFrom`, where `content` starts in the whole text (0 for its head), and
 * `contentMore`, how many characters of the whole `content` leaves out.
 */
export type HitText = { content: string; contentChars: number; contentFrom?: number; contentMore?: number };

const SYNTAX = /[.*+?^${}()|[\]\\]/g;
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Where the first of `needles` stands in `text`, case aside, as the keyword search's ILIKE and the hybrid's literals
 * match it; null when none is found (a fold Postgres makes and JS does not, say). Its place is in `text` itself: a
 * lower-cased copy can change length ('İ' is two units lower-cased), so a regular expression finds it.
 */
export function firstMatch(text: string, needles: readonly string[]): { at: number; length: number } | null {
  let best: { at: number; length: number } | null = null;
  for (const n of needles) {
    if (typeof n !== "string" || n === "") continue;
    let at: number;
    try {
      at = new RegExp(n.replace(SYNTAX, "\\$&"), "iu").exec(text)?.index ?? -1;
    } catch {
      at = text.indexOf(n);
    }
    if (at >= 0 && (best === null || at < best.at)) best = { at, length: n.length };
  }
  return best;
}

/**
 * A text held to `max` characters: whole when it fits; else its head, or the window around the first of `needles`
 * when that match ends past the head — HIT_TEXT_LEAD characters before it, and none past the text's end. Never
 * through a surrogate pair at either end. Pure, for the unit test.
 */
export function cutText(text: string, needles: readonly string[] = [], max = HIT_TEXT_MAX): HitText {
  if (text.length <= max) return { content: text, contentChars: text.length };
  const m = firstMatch(text, needles);
  let from = 0;
  if (m && m.at + m.length > max) {
    from = Math.max(0, Math.min(m.at - HIT_TEXT_LEAD, text.length - max));
    if (from > 0 && isLow(text.charCodeAt(from))) from++;
  }
  let to = Math.min(text.length, from + max);
  if (to < text.length && isHigh(text.charCodeAt(to - 1))) to--;
  const content = text.slice(from, to);
  return { content, contentChars: text.length, contentFrom: from, contentMore: text.length - content.length };
}

/** A count as a reply reads it: a whole number from none up, else not given. */
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * What a reply shows of a hit it was handed: its text held to the bound once more (a REST core older than this one
 * sends it whole), and where that stands in the thought's whole text — the length and start a held answer gave, else
 * the text's own. `more` is how many characters of the whole are not shown; 0 when it is all there.
 */
export function shownOf(h: { content: string; contentChars?: unknown; contentFrom?: unknown }, needles: readonly string[]): { content: string; whole: number; from: number; more: number } {
  const local = cutText(h.content, needles);
  const given = count(h.contentChars);
  const whole = given !== null && given >= h.content.length ? given : h.content.length;
  const from = (given !== null && given >= h.content.length ? count(h.contentFrom) ?? 0 : 0) + (local.contentFrom ?? 0);
  return { content: local.content, whole, from, more: whole - local.content.length };
}

/**
 * A hit held to the bound: one that fits as it was given, so a page of thoughts within the bound is the core's value
 * exactly; one cut with its text's length, start and remainder, and `fetch`, the URL of the thought read that returns
 * it whole.
 */
function heldHit<H extends { id: string; content: string }>(h: H, needles: readonly string[], fetchAt: (id: string) => string): H | (H & HitText & { fetch: string }) {
  const held = cutText(h.content, needles);
  return held.contentMore ? { ...h, ...held, fetch: fetchAt(h.id) } : h;
}

/** Whether a value read off the wire is a list of hits this can hold: each an object with an id and a text. */
const hitsIn = (v: unknown): v is { id: string; content: string }[] =>
  Array.isArray(v) && v.every((h) => typeof h === "object" && h !== null && typeof (h as { id?: unknown }).id === "string" && typeof (h as { content?: unknown }).content === "string");

/**
 * The REST core's page with each hit held to the bound (SMD-3251): search_thoughts' hits by their own matched
 * literals, search_thoughts_keyword's by its query, list_thoughts' thoughts by their heads. A cut hit carries
 * `contentChars`, `contentFrom`, `contentMore` and `fetch`; a hit without them is whole. Any other value, and a page
 * of another shape, as given.
 */
export function heldPage(name: string, value: object, fetchAt: (id: string) => string): object {
  if (name === "search_thoughts") {
    const v = value as SearchThoughtsResult;
    return hitsIn(v.hits) ? { ...v, hits: v.hits.map((h) => heldHit(h, Array.isArray(h.matchedNeedles) ? h.matchedNeedles : [], fetchAt)) } : value;
  }
  if (name === "search_thoughts_keyword") {
    const v = value as KeywordResult;
    return hitsIn(v.hits) ? { ...v, hits: v.hits.map((h) => heldHit(h, typeof v.query === "string" ? [v.query] : [], fetchAt)) } : value;
  }
  if (name === "list_thoughts") {
    const v = value as ListThoughtsResult;
    return hitsIn(v.thoughts) ? { ...v, thoughts: v.thoughts.map((t) => heldHit(t, [], fetchAt)) } : value;
  }
  return value;
}
