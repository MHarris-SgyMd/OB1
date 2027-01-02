/**
 * The fold the quote check reads a text through, and the same fold kept with where each of its characters came from
 * (SMD-4529).
 *
 * evidenceIn (consolidate.ts) reads a quote and a thought's text with their markdown folded away (withoutMarkdown),
 * on one line, in small letters and with curly quotes, long dashes and an ellipsis in their ASCII forms (plainText).
 * ownWords then reads the quote back as a run of the thought's own characters, which is what a settled part's row
 * keeps (SMD-4446). It used to find that run by a search over candidate runs of the raw text, each folded on its own,
 * which lost fair quotes at a link's edge and late in long lists (SMD-4529). Now the text is folded once and each
 * character of the folded text keeps the range of the raw text it came from, so the quote is found where the check
 * finds it and the run's two ends are read off the map.
 *
 * One implementation: withoutMarkdown and plainText are this module's steps run with no map asked for, so the text
 * the check reads and the text the map was made from cannot drift apart. Each step is a pattern and what each of its
 * matches becomes: a range of the matched text kept, or a literal that stands for the whole match. The map, when one
 * is asked for, is carried through the steps alongside the string.
 */
import { LINE_BREAK, UNSHOWN } from "./one-line.ts";

/**
 * A text folded, and when a map was asked for, the raw range `[from[k], to[k])` each UTF-16 unit `k` of it came from.
 * `spans`: each inline link or image, and each code span, the markdown step read, in raw offsets, in the text's
 * order for each kind, recorded only with a map.
 */
export type Folded = { s: string; from: number[] | null; to: number[] | null; spans: FoldSpan[] };

/**
 * A span whose closing marks withoutMarkdown reads only with its opening ones, in raw offsets. A link or image,
 * `[text](target)` or `![text](target)`: `open` is its first character (`[` or `!`), its text is
 * `[textStart, textEnd)`, and its tail, `](target)` with an optional title, is `[textEnd, tailEnd)`. A code span,
 * `` `text` ``: `open` is its opening backtick, its text `[textStart, textEnd)`, its closing backtick
 * `[textEnd, tailEnd)`. A run of the text that starts inside one and runs past it reads its closing marks otherwise
 * than the whole text does: a link's tail stays, a closing backtick pairs with a later one.
 */
export type FoldSpan = { kind: "link" | "code"; open: number; textStart: number; textEnd: number; tailEnd: number };

/**
 * What one match of a step becomes: a range of the string being folded kept as it is, or a literal standing for the
 * range it names.
 */
type Piece = readonly [number, number] | { readonly lit: string; readonly at: readonly [number, number] };
type Match = RegExpExecArray & { indices: Array<[number, number] | undefined> };

/** A pattern compiled for a step: global, with the indices of its groups. */
const stepPattern = (re: RegExp): RegExp => new RegExp(re.source, [...new Set(`${re.flags}gd`)].join(""));

/** The text before any step: each unit its own range, when a map is asked for. */
function unfolded(raw: string, map: boolean): Folded {
  if (!map) return { s: raw, from: null, to: null, spans: [] };
  const from = new Array<number>(raw.length), to = new Array<number>(raw.length);
  for (let k = 0; k < raw.length; k++) { from[k] = k; to[k] = k + 1; }
  return { s: raw, from, to, spans: [] };
}

/** `f.s.replace(re, …)`, each match becoming the pieces `pieces` names, and the map carried where `f` has one. */
function step(f: Folded, re: RegExp, pieces: (x: Match) => readonly Piece[]): Folded {
  const { from, to } = f;
  const F: number[] | null = from ? [] : null, T: number[] | null = to ? [] : null;
  let s = "", last = 0;
  const copy = (i: number, j: number) => {
    if (j <= i) return;
    s += f.s.slice(i, j);
    if (F && T && from && to) for (let k = i; k < j; k++) { F.push(from[k]); T.push(to[k]); }
  };
  for (const found of f.s.matchAll(re)) {
    const x = found as Match;
    const i = x.index, j = i + x[0].length;
    copy(last, i);
    for (const p of pieces(x)) {
      if (Array.isArray(p)) copy(p[0], p[1]);
      else {
        const { lit, at } = p as { lit: string; at: readonly [number, number] };
        s += lit;
        if (F && T && from && to) for (let k = 0; k < lit.length; k++) { F.push(from[at[0]]); T.push(to[at[1] - 1]); }
      }
    }
    last = j;
  }
  copy(last, f.s.length);
  return { s, from: F, to: T, spans: f.spans };
}

const group1 = (x: Match): Piece[] => (x.indices[1] ? [x.indices[1]] : []);
const whole = (x: Match): Piece[] => [[x.index, x.index + x[0].length]];
const literal = (lit: string) => (x: Match): Piece[] => [{ lit, at: [x.index, x.index + x[0].length] }];
const nothing = (): Piece[] => [];

/**
 * An inline link or image: its text, at most 200 characters on lines with no blank one between, and its target, at
 * most 1,000, with an optional title.
 */
const LINK = stepPattern(/!?\[((?:[^[\]\n]|\n(?![ \t]*\n)){0,200})\]\(\s{0,16}<?[^\s()<>]{0,1000}>?(?:\s{1,16}"[^"\n]{0,200}")?\s{0,16}\)/);
const CODE_OR_STRIKE = stepPattern(/`(?:[^`\n]|\n(?![ \t]*\n)){0,1000}`|~~(?=[^\s~])(?:[^~\n]|\n(?![ \t]*\n)){0,1000}(?<=[^\s~])~~/);
const HEADING_OR_QUOTE = stepPattern(/(^|\s)(?:#{1,6}(?=\s|$)|>+(?![=>]))/);
const ESCAPE = stepPattern(/\\([\\`*_{}[\]()#+\-.!|>~])/);
const BRACKET_AFTER_WORD = stepPattern(/(?<=[\p{L}\p{N}])\[/u);
const MARKS = stepPattern(/`+|\*+|~~|[[\]]/);
const EDGE_UNDERSCORES = stepPattern(/(?<![\p{L}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{N}_])/u);

/**
 * withoutMarkdown's seven steps, in its order. The first runs on the raw text, so its matches' offsets are raw
 * offsets; the second's are read through the map. Each link and code span read is recorded where a map is kept.
 */
function foldMarkdown(f: Folded): Folded {
  const spans: FoldSpan[] = [];
  f = step(f, LINK, (x) => {
    const t = x.indices[1] as [number, number];
    if (f.from) spans.push({ kind: "link", open: x.index, textStart: t[0], textEnd: t[1], tailEnd: x.index + x[0].length });
    return [t];
  });
  f = { ...f, spans };
  f = step(f, CODE_OR_STRIKE, (x) => {
    if (x[0][0] === "~") return [];
    const { from } = f;
    if (from) {
      const last = x.index + x[0].length - 1;
      spans.push({ kind: "code", open: from[x.index], textStart: from[x.index] + 1, textEnd: from[last], tailEnd: from[last] + 1 });
    }
    return whole(x);
  });
  f = step(f, HEADING_OR_QUOTE, group1);
  f = step(f, ESCAPE, group1);
  f = step(f, BRACKET_AFTER_WORD, literal(" "));
  f = step(f, MARKS, nothing);
  return step(f, EDGE_UNDERSCORES, nothing);
}

const BREAKS = stepPattern(LINE_BREAK);
// eslint-disable-next-line no-control-regex
const CONTROLS = stepPattern(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/);
const HIDDEN = stepPattern(UNSHOWN);
const SPACES = stepPattern(/\s+/);

/**
 * oneLine's steps (one-line.ts): every line break a space, the controls cleanForDisplay drops and UNSHOWN's dropped,
 * white space one space, trimmed. UNSHOWN itself, not a copy, so the characters no reply quotes (one-line.ts's HIDDEN,
 * SMD-5257) go here as there, and a joiner is read in the same context: its look around sees the text as it stands
 * after the breaks and the controls, as oneLine's does. So is a variation selector (SMD-5789): one that chooses no
 * form of the character before it, a run's second and after among them, goes here as there, so a quote copied from
 * a reply, its one kept selector in it, is found in a text that holds the run (test-server [16o]).
 */
function foldLine(f: Folded): Folded {
  f = step(f, BREAKS, literal(" "));
  f = step(f, CONTROLS, nothing);
  f = step(f, HIDDEN, nothing);
  f = step(f, SPACES, literal(" "));
  let i = 0, j = f.s.length;
  while (i < j && /\s/.test(f.s[i])) i++;
  while (j > i && /\s/.test(f.s[j - 1])) j--;
  return { s: f.s.slice(i, j), from: f.from?.slice(i, j) ?? null, to: f.to?.slice(i, j) ?? null, spans: f.spans };
}

/**
 * Small letters, the map carried: one code point can lower to more units than it had (a capital dotted I lowers to
 * an i and a combining dot), each of which comes from it. The string is the whole text lowered, as toLowerCase reads
 * a final sigma by what follows it; the map counts each code point's own lowering, which is as long. Where the two
 * lengths ever disagree the map is dropped (null), and ownWords then reads nothing back from this text.
 */
function foldCase(f: Folded): Folded {
  const s = f.s.toLowerCase();
  if (!f.from || !f.to) return { ...f, s };
  if (s.length === f.s.length) return { ...f, s };
  const F: number[] = [], T: number[] = [];
  for (let i = 0; i < f.s.length;) {
    const n = (f.s.codePointAt(i) as number) > 0xffff ? 2 : 1;
    const len = f.s.slice(i, i + n).toLowerCase().length;
    for (let k = 0; k < len; k++) { F.push(f.from[i]); T.push(f.to[i + n - 1]); }
    i += n;
  }
  return F.length === s.length ? { s, from: F, to: T, spans: f.spans } : { s, from: null, to: null, spans: f.spans };
}

const SINGLE_QUOTES = stepPattern(/[‘’]/), DOUBLE_QUOTES = stepPattern(/[“”]/), DASHES = stepPattern(/[–—]/), ELLIPSES = stepPattern(/…/);

/**
 * plainText's steps: one line, small letters, curly quotes and long dashes as their ASCII forms, an ellipsis as three
 * dots.
 */
function foldPlain(f: Folded): Folded {
  f = foldCase(foldLine(f));
  f = step(f, SINGLE_QUOTES, literal("'"));
  f = step(f, DOUBLE_QUOTES, literal('"'));
  f = step(f, DASHES, literal("-"));
  return step(f, ELLIPSES, literal("..."));
}

/**
 * Text as a reader sees it, its markdown folded away (SMD-3151). A model quoting a thought copies the words it reads,
 * not the markup around them, so a quote across `**bold**`, a code span or a link must still be found. Applied to the
 * quote and to the text alike, before plainText. The quote arrives on one line (oneLine), so a link's text, a strike
 * and a code span may cross one line break, never a blank line, and a marker that opened a line may sit mid-quote. An
 * inline link or image, `[text](target)`, keeps its text and loses its target; a bare URL or an autolink stays. Struck
 * text goes with its `~~`, read as withdrawn, by GFM's rule: the markers flank the words and never sit in a code span,
 * so a stray `~~` opens nothing. A heading's `#`s and a `>` run that opens a word go, a comparison's `>` among them
 * (`p95 > 200` reads `p95 200`), but not `>=`. An escape loses its backslash. An opening bracket after a letter or
 * digit reads as a space (`argv[2]`, a footnote's `[1]`), so the words either side stay apart. Asterisks, backticks,
 * any bracket or `~~` left over and an underscore run at a word's edge go; one inside a word (`snake_case`, `a__b`)
 * stays. Every run a rule may take is bounded (a link's text 200 characters, its target 1,000 and the space around it
 * 16; a strike or a code span 1,000) or, a single character repeated, tried from its start alone, so each costs a
 * linear scan: a run of spaces three parts of a link could each take (review pass 1) and an underscore run tried from
 * each of its characters (pass 2) were quadratic. The same steps, with the map kept, are what ownWords reads a text
 * through (foldForQuote).
 */
export function withoutMarkdown(t: string): string {
  return foldMarkdown(unfolded(t, false)).s;
}

/**
 * Text as evidenceIn compares it: on one line as oneLine makes it, lower case, curly quotes and long dashes as their
 * ASCII forms (a model often types the plain one), an ellipsis as three dots.
 */
export function plainText(t: string): string {
  return foldPlain(unfolded(t, false)).s;
}

/** What forQuote takes off a quote's start, and off its end: each one character's class. */
const QUOTE_OPENS = /[\s"'`.]/, QUOTE_CLOSES = /[\s"'`.,;:]/;

/**
 * A quote as evidenceIn looks for it: plain, its wrapping — quote marks, an ellipsis either end, closing punctuation —
 * taken off. Single character classes, not alternatives: an alternation that can match a dot two ways backtracks
 * exponentially on a run of dots (review pass 2 measured 0.3 s a call at 45). Taken off by two scans from the ends,
 * not by a pattern anchored at the end: that pattern is tried from each character of a run of dots or commas inside
 * the text, and each try reads the run to its end (SMD-4446 PR 2a, review pass 2: 12.8 ms a call on 5,100 dots).
 */
export function forQuote(t: string): string {
  const p = plainText(t);
  let a = 0, b = p.length;
  while (a < b && QUOTE_OPENS.test(p[a])) a++;
  while (b > a && QUOTE_CLOSES.test(p[b - 1])) b--;
  return p.slice(a, b);
}

/** A quote folded as evidenceIn folds it: its markdown away, then forQuote. */
export const foldQuote = (t: string): string => forQuote(withoutMarkdown(t));

/**
 * A text as evidenceIn reads it, plainText(withoutMarkdown(t)), with the map back to `t` and the spans read. `from`
 * and `to` are null where the map could not be kept (foldCase).
 */
export function foldForQuote(t: string): Folded {
  return foldPlain(foldMarkdown(unfolded(t, true)));
}

const WORD = /[\p{L}\p{N}]/u;

/**
 * Each place `q` stands in `text` as whole words, no letter or digit on either side, in order, `limit` of them at
 * most. The quote check's rule (evidenceIn) and the places ownWords reads a quote back at are this one function.
 */
export function wordPlaces(text: string, q: string, limit = Infinity): number[] {
  const out: number[] = [];
  if (!q) return out;
  for (let i = text.indexOf(q); i >= 0 && out.length < limit; i = text.indexOf(q, i + 1)) {
    if (!WORD.test(text[i - 1] ?? "") && !WORD.test(text[i + q.length] ?? "")) out.push(i);
  }
  return out;
}

/** Whether `q` occurs in `text` as whole words: no letter or digit on either side of it. */
export const holdsWords = (text: string, q: string): boolean => wordPlaces(text, q, 1).length > 0;
