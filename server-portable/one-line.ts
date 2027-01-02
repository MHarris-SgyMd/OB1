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
 * The scripts whose words join or part two letters with U+200C (zero width non-joiner) or U+200D (zero width joiner):
 * the cursive ones, Arabic (as Persian writes it), Syriac, N'Ko and Mongolian, and the Indic ones, which make or break
 * a conjunct with them, Devanagari (as Hindi writes it) and its neighbours (SMD-5257).
 */
const JOINING_SCRIPTS = ["Arabic", "Syriac", "Nko", "Mongolian", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala", "Myanmar", "Khmer"];
const JOINER = String.raw`[\u200c\u200d]`;
/** A letter of the script `s`. */
const letterOf = (s: string): string => String.raw`(?=\p{L})\p{Script=${s}}`;
/**
 * Where a joiner joins, asked from just after it: an emoji follows, and an emoji (its skin tone or emoji-style
 * selector after it) stands before it; or a letter of a joining script follows, and a letter of that script (any
 * marks on it, as a Hindi joiner follows the virama on its letter) stands before it. Marks may stand between the
 * joiner and the letter after it too, as a Bengali ya-phala after ra and a Sinhala touching letter put a virama
 * there (SMD-5257's review: the look ahead read a letter alone and dropped both). The look back reads the joiner
 * itself, so a run of joiners joins nothing. Each alternative asks of what follows first, and a match only starts at
 * a joiner, so the look back over a run of marks is read once a joiner: linear.
 */
const JOINS = [
  String.raw`(?=\p{Extended_Pictographic})(?<=\p{Extended_Pictographic}[\p{Emoji_Modifier}\ufe0f]*${JOINER})`,
  ...JOINING_SCRIPTS.map((s) => String.raw`(?=\p{M}*${letterOf(s)})(?<=${letterOf(s)}\p{M}*${JOINER})`),
].join("|");

/**
 * The variation selectors, 256 of them: U+FE00 to U+FE0F and U+E0100 to U+E01EF (SMD-5789). Each chooses a form of
 * the character before it and draws nothing of its own, so a run of them, one byte a selector, spells a message after
 * any character that a model reads and a person never sees.
 */
const SELECTOR = String.raw`[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]`;
/**
 * Where a selector chooses a form, asked from just before it. U+FE0E and U+FE0F, an emoji's or a sign's plain or
 * coloured form, after a character with the Emoji property (a digit, `#` and `*` among them, for a keycap). U+E0100
 * and up, the forms of a Chinese or Japanese character some names are written in (the Ideographic Variation
 * Database's), after an ideograph. U+FE00 to U+FE0D, Unicode's standardized variants, after any character visibleIn
 * counts that is not default-ignorable: their bases are math signs, the digit zero, Myanmar, Phags-pa and Manichaean
 * letters, East Asian punctuation, CJK ideographs and more, a list too long to carry here and one each Unicode version
 * grows. Default-ignorable characters (U+034F, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the Mongolian
 * free variation selectors) draw nothing and oneLine keeps them, so one between each pair of selectors after an emoji
 * would carry a whole message past the run rule (SMD-5789's review); none is any variant's base. A selector stands in
 * this class as visibleIn counts it, so a run of them is STRAY_SELECTOR's first half to drop, not this one's.
 */
const CHOOSES = [
  String.raw`(?<=\p{Emoji})[\ufe0e\ufe0f]`,
  String.raw`(?<=\p{Ideographic})[\u{e0100}-\u{e01ef}]`,
  String.raw`(?<=${SELECTOR}|(?!\p{Default_Ignorable_Code_Point})[^\p{C}\p{Z}])[\ufe00-\ufe0d]`,
].join("|");
/**
 * A selector that chooses nothing, in two halves: one after another selector, since one character takes one
 * selector and a run of two or more has no use; and one after nothing it can apply to (CHOOSES), a text's start, a
 * space, a character dropped here or a character of another kind. Each half drops what the other keeps: the last
 * of CHOOSES counts a selector as a character it follows, so the first half is what drops a run of them after a
 * letter, and the second what drops one at a text's start. Each look is one character wide, so a run costs a
 * linear scan.
 */
const STRAY_SELECTOR = String.raw`(?:(?<=${SELECTOR})|(?!${CHOOSES}))${SELECTOR}`;

/**
 * What a reply never quotes, decided 2026-12-30 (SMD-5257): characters a model reads and a person never sees, by
 * which text quoted in a reply could carry words the reviewer of it cannot read. The zero-width space, the word
 * joiner and U+FEFF; the private-use characters; Unicode's tag characters (U+E0000 to U+E007F), which spell ASCII
 * invisibly; and U+200C and U+200D anywhere but between two emoji or two letters of a script that uses them (JOINS),
 * so a family emoji, a Persian word and a Hindi one read as written, and a joiner inside or after a Latin word goes.
 * And a variation selector that chooses nothing (STRAY_SELECTOR, SMD-5789), so a red heart, a rainbow flag and a
 * Japanese name in its registered form read as written, and a message spelled in selectors shows none of them past
 * the one a character may keep. The soft hyphen, U+034F and U+3164 stay: unlike a selector or a tag, each is one
 * character, whose value spells nothing, and no selector after one is kept (CHOOSES); dropping them would not make
 * two names that look alike look any less so; and the last two are characters visibleIn counts, which the database's
 * rule for a reviewer's name reads as a name, so what it counts is SMD-4809's to weigh.
 * Dropped, not shown escaped (the maintainer's call): a flag spelled with tag characters shows as the plain black
 * flag. Part of UNSHOWN, so every reader of that gets it. pass-key.ts's judgeKeyText does not read it: a judge key
 * shows these characters escaped, so that no key passes for another (SMD-3248's review pass 4).
 */
const HIDDEN = new RegExp(String.raw`[\u200b\u2060\ufeff\p{Co}\u{e0000}-\u{e007f}]|${JOINER}(?!${JOINS})|${STRAY_SELECTOR}`, "gu");

/**
 * What a line of fenced text may not keep: the C0 and C1 controls but the tab
 * (an ESC sequence or a backspace moves a terminal's cursor back over the
 * fence), DEL, and the bidirectional controls, which lay a line out
 * right-to-left with its fence at the far end (SMD-2483, review pass 1); and
 * HIDDEN, which no reply quotes (SMD-5257). A match is one code point, which
 * may be two UTF-16 units (a tag or a private-use character past the Basic
 * Multilingual Plane). Global, for `.replace`: a `.test` or `.exec` on it
 * would carry `lastIndex` from one call to the next.
 */
export const UNSHOWN = new RegExp(String.raw`[\x00-\x08\x0e-\x1f\x7f-\x84\x86-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|${HIDDEN.source}`, "gu");

/**
 * Untrusted text on one line: every LINE_BREAK a space, cleanForDisplay's
 * controls and UNSHOWN's dropped (HIDDEN among them, SMD-5257), whitespace
 * collapsed (SMD-2510's rule; `\s` matches none of NEL, FS, GS and RS).
 * consolidate.ts's snipText cuts it for a reply, and parseJudgement for the row
 * it stores (SMD-2536). quote-fold.ts's foldLine runs these steps on the same
 * patterns, so a quote is found in the text a reply shows.
 */
export function oneLine(text: string): string {
  return cleanForDisplay(text.split(LINE_BREAK).join(" ")).replace(UNSHOWN, "").replace(/\s+/g, " ").trim();
}

/**
 * Whether a cleaned line has a character a reader can see: one that is no separator and none of Unicode's "other"
 * classes, which are the controls, the format characters, the surrogates, the private-use characters and the code
 * points not assigned (PR 3a-1's review pass 6: this named the first two, and the pattern takes all five; SMD-4809
 * weighs both edges of it). A soft hyphen, a joiner between two emoji and the other format characters HIDDEN leaves
 * are characters oneLine keeps (it drops a zero-width space, a word joiner and a tag character since SMD-5257), so a
 * line of them alone is not empty, and it shows nothing; and the name as recorded still holds what oneLine drops.
 * SMD-4446 PR 3d-1's review
 * pass 4: a thought that opens on one printed as a link of nothing on the settled parts page, and a decider's name
 * made of them as a name of nothing, there and in the listing's own line. Both read this, and so do the listing's
 * row (part-listing.ts) and the store's reading of who decided (store-sql.ts) since PR 3a-1's review passes 5 and 6,
 * the first of which made a file of this name for it: the two are this one. The pass (db/consolidate.ts) asks it
 * through render.ts's nameShown (review pass 7: this said the pass reads it here, and did not name the store).
 * oneLine drops and folds only characters this does not count, so a text shows
 * something exactly when its cleaned line does (held by a row over every code point of the Basic Multilingual
 * Plane, test-server [38]), but for one kind: a variation selector that chooses nothing (SMD-5789), which this counts,
 * as the database's rule for a reviewer's name reads U+E0100 as a name, and oneLine drops. So a name of such
 * selectors alone is somebody's to the row and prints as nothing; what this counts is SMD-4809's to weigh.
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
