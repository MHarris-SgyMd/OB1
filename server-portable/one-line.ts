/**
 * one-line.ts — untrusted text on one line: the cleaner every listing prints a thought's, a judge's or a reviewer's
 * words through.
 *
 * It imports nothing, so the operator GUI's build takes this file alone (server-portable/Dockerfile's
 * dashboard-build stage, held by test-server [36h]) and the settled parts page cleans a text with the listing's own
 * code, as every other list of the GUI does through dashboard/src/lib/format.ts since SMD-4614 (test-server [40b]
 * holds the two to each other). Until SMD-4446 PR 3d-1's review pass 2 the page kept a copy, typed by hand, which
 * nine texts held to this one. consolidate.ts, where the cleaner lived, imports it from here and exports it again for
 * the readers that still take it there: of the server's, consolidate-decide.ts, subject.ts and
 * core/provider-refusal.ts; db/'s scripts; the evals; and the suites (review pass 7: this named the first two and
 * db/'s scripts). render.ts reads it here (review pass 6: this said its readers are as they were).
 */

/**
 * Untrusted text about to be rendered — a thought's content, an entity's name,
 * the judge's reason — with ASCII control characters and ESC removed (tab,
 * newline and return kept), so a thought cannot move the cursor or rewrite the
 * `ID:` line a reviewer is about to paste (review pass 3). The CLI and the MCP
 * tool both render through this.
 */
export function cleanForDisplay(v: unknown): string {
  // eslint-disable-next-line no-control-regex
  return typeof v === "string" ? v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "") : "";
}

/**
 * Every break a reader may take as a new line: CRLF, CR, LF, VT, FF, the three
 * information separators Python's splitlines() breaks on (FS, GS, RS), NEL,
 * and Unicode's line and paragraph separators (SMD-2483, review pass 1).
 * render.ts fences a text's lines on it, and oneLine makes each a space. It
 * lives here, beside cleanForDisplay, so consolidate.ts's parseJudgement can
 * use it without importing render.ts, which imports consolidate.ts (SMD-2536).
 */
export const LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]/;
/**
 * What a line of fenced text may not keep: the C0 and C1 controls but the tab
 * (an ESC sequence or a backspace moves a terminal's cursor back over the
 * fence), DEL, and the bidirectional controls, which lay a line out
 * right-to-left with its fence at the far end (SMD-2483, review pass 1).
 * Global, for `.replace`: a `.test` or `.exec` on it would carry `lastIndex`
 * from one call to the next.
 */
// eslint-disable-next-line no-control-regex
export const UNSHOWN = /[\x00-\x08\x0e-\x1f\x7f-\x84\x86-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Untrusted text on one line: every LINE_BREAK a space, cleanForDisplay's
 * controls and UNSHOWN's dropped, whitespace collapsed (SMD-2510's rule; `\s`
 * matches none of NEL, FS, GS and RS). consolidate.ts's snipText cuts it for a
 * reply, and parseJudgement for the row it stores (SMD-2536).
 */
export function oneLine(text: string): string {
  return cleanForDisplay(text.split(LINE_BREAK).join(" ")).replace(UNSHOWN, "").replace(/\s+/g, " ").trim();
}

/**
 * Whether a cleaned line has a character a reader can see: one that is no separator and none of Unicode's "other"
 * classes, which are the controls, the format characters, the surrogates, the private-use characters and the code
 * points not assigned (PR 3a-1's review pass 6: this named the first two, and the pattern takes all five; SMD-4809
 * weighs both edges of it). A zero-width space, a word joiner, a soft hyphen and a tag character are format
 * characters oneLine keeps, so a line of them alone is not empty, and it shows nothing. SMD-4446 PR 3d-1's review
 * pass 4: a thought that opens on one printed as a link of nothing on the settled parts page, and a decider's name
 * made of them as a name of nothing, there and in the listing's own line. Both read this, and so do the listing's
 * row (part-listing.ts) and the store's reading of who decided (store-sql.ts) since PR 3a-1's review passes 5 and 6,
 * the first of which made a file of this name for it: the two are this one. The pass (db/consolidate.ts) asks it
 * through render.ts's nameShown (review pass 7: this said the pass reads it here, and did not name the store).
 * oneLine drops and folds only characters this does not count, so a text shows
 * something exactly when its cleaned line does (held by a row over every code point of the Basic Multilingual
 * Plane, test-server [38]).
 */
export const visibleIn = (line: string): boolean => /[^\p{C}\p{Z}]/u.test(line);

/**
 * The first `max` code points of `t`, so an emoji or other astral character
 * at the bound is kept or dropped whole, never left as half a surrogate pair.
 * No more UTF-16 units than the bound is no more code points; past it, the
 * walk stops at the bound, not at the end of a whole thought's text.
 */
export function cutByCodePoint(t: string, max: number): string {
  if (t.length <= max) return t;
  let cut = "";
  let n = 0;
  for (const c of t) {
    if (n === max) return cut;
    cut += c;
    n++;
  }
  return t;
}
