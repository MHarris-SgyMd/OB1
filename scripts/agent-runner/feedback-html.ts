/**
 * feedback-html.ts — the model's text of one piece of review feedback, built from GitHub's sanitised HTML (SMD-5327
 * PR 2b-2; docs/agent-runner.md, "Responding to review", "The brief", and "Decided by the maintainer, 2026-12-21").
 *
 * A rework round briefs a model with the maintainer's feedback on its draft PR. GraphQL's `bodyText` is the rendered
 * HTML's text nodes, so it holds what the page hides (a closed `<details>`, a ruby's `<rp>`, a diagram's source) and
 * loses what the page shows by markup (code, a commit's full id, a link's target, a task's state, a suggestion's lines).
 * So the round reads `bodyHTML` instead, and this module walks it by a whitelist: each element GitHub's Markdown gives
 * is rendered as the Markdown a model reads, and anything else, or anything that can hide text the page shows, refuses
 * the item with a reason. The walk is pure: no network, no file, no clock. Last, its text is read back as Markdown and
 * compared with what the page shows (feedback-roundtrip.ts `readBack`, review pass 10, the maintainer's call), and an
 * item whose text a reader would take for other Markdown is refused, whatever escape the walk missed.
 *
 * The HTML is read with Bun's `HTMLRewriter` (lol-html), a streaming tokenizer, not a tree builder: it reports an
 * element that is never closed with no end tag, and an implicit close under the closer's name (a `<td>` closed by
 * `</table>` ends as `table`). So the walk keeps its own stack and refuses HTML whose end tags don't close what they
 * open, or that is left open at its end, or that nests elements deeper than `MAX_DEPTH`, so the walk's recursion stays
 * bounded. Text and attribute values come raw: the character references are decoded here, a short list of them, and
 * any other refuses the item.
 */

import { BIDI_CLASSES, BIDI_STARTS } from "./bidi-ranges.ts";
import { readBackProblem } from "./feedback-roundtrip.ts";
import { textSelectorIn, withoutTextSelectors } from "./text.ts";

/**
 * What stands in an image's place in the model's text (the maintainer's call 1, 2026-12-21): no alt, no address. Its
 * brackets are escaped (review pass 6), so a Markdown reader reads its words, never a link or a link's definition
 * (`<img>: https://evil.example` would otherwise define one, and the line vanish).
 */
export const IMAGE_MARKER = "\\[an image, not carried\\]";

/**
 * The fewest columns of white space, in a code line, a suggestion's line or a table's row, after text and before more
 * text on the same line, that refuse the item (the maintainer's call 3, 2026-12-21): GitHub scrolls such a line
 * sideways, so its end can sit out of view. Any white space but a line break counts, a no-break space among it; a tab
 * runs to the next multiple of 8 columns from the line's start, and a character takes the columns `width` gives
 * (`lineRuns`). A table is laid out as the page lays it, a grid at its narrowest, and each of its visual lines is
 * bounded so (`tableGrid`, review passes 4 to 8), on what the page shows, a marker the page draws nothing for taking no
 * width (review pass 3).
 */
export const OFF_SCREEN_RUN = 40;

/**
 * The fewest columns of white space at a line's start, before its first text, that refuse the item (review pass 3,
 * the maintainer's call, changing call 3): code is indented, five tabs deep in Go, so a line's indentation is bounded
 * apart from a run after text, and wider: 10 tabs or 80 spaces.
 */
export const LEADING_RUN = 80;

/** The most elements the walk reads open inside one another (review pass 2): deeper HTML is refused, not walked. */
export const MAX_DEPTH = 200;

/**
 * The walk's answer: the model's text and whether the page shows any text in it (`showsText`), or why the item can't
 * be carried, worded to follow "holds".
 */
export type FeedbackText = { ok: true; text: string; showsText: boolean } | { ok: false; reason: string };

/** Why the walk stopped: thrown anywhere inside it, caught once at its top. */
class Refused extends Error {}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

/** What a reason says the walk missed: the maintainer may not have seen it, or the runner can't tell what was shown. */
const UNSEEN = "so the maintainer may not have seen all it says";
const UNREAD = "so what the page shows of it can't be told";

type El = { kind: "el"; tag: string; attrs: Map<string, string>; children: Node[]; parent: El | null };
type Txt = { kind: "text"; raw: string };
type Node = El | Txt;

/** A tag's name as a reason may show it: a plain name, never the HTML's own words. */
const tagName = (tag: string): string => (/^[a-z][a-z0-9-]{0,40}$/.test(tag) ? `\`<${tag}>\`` : "an element");

// ── Reading the HTML ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The HTML as a tree, or a refusal. Each element is pushed when it opens and popped by its own end tag: an end tag of
 * another name (an implicit close), one that comes while another is open, or an element left open at the end refuses
 * it, as does a self-closed element HTML reads as open (`<span/>`), a doctype, an attribute given twice, and an element
 * opened inside `maxDepth` others (review pass 2: the walk recurses once or more for each, and 20,000 overflowed its
 * stack). Comments are dropped: the page never shows one. A text node's chunks are joined before its references are read.
 */
function parse(html: string, maxDepth: number): El {
  const root: El = { kind: "el", tag: "#root", attrs: new Map(), children: [], parent: null };
  const stack: El[] = [root];
  let problem: string | null = null;
  const fail = (why: string): void => {
    problem ??= why;
  };
  let open: Txt | null = null;
  const rewriter = new HTMLRewriter()
    .on("*", {
      element(e) {
        open = null;
        const parent = stack[stack.length - 1];
        const attrs = new Map<string, string>();
        for (const [k, v] of e.attributes) {
          const name = k.toLowerCase();
          if (attrs.has(name)) fail(`HTML the runner couldn't read whole (an attribute given twice on ${tagName(e.tagName)}), ${UNREAD}`);
          attrs.set(name, v);
        }
        const node: El = { kind: "el", tag: e.tagName.toLowerCase(), attrs, children: [], parent };
        parent.children.push(node);
        if (!e.canHaveContent) return;
        if (e.selfClosing) {
          fail(`HTML the runner couldn't read whole (a self-closed ${tagName(node.tag)}, which HTML reads as open), ${UNREAD}`);
          return;
        }
        // The root is the stack's first: the new element would be open inside `stack.length - 1` others.
        if (stack.length > maxDepth) fail(`HTML nested deeper than the ${maxDepth} elements the runner reads, ${UNREAD}`);
        stack.push(node);
        e.onEndTag((end) => {
          open = null;
          if (stack[stack.length - 1] !== node || end.name.toLowerCase() !== node.tag) {
            fail(`HTML the runner couldn't read whole (${tagName(node.tag)} closed by \`</${/^[a-z][a-z0-9-]{0,40}$/i.test(end.name) ? end.name.toLowerCase() : "…"}>\`), ${UNREAD}`);
            return;
          }
          stack.pop();
        });
      },
    })
    .onDocument({
      text(t) {
        if (t.text !== "") {
          if (open) open.raw += t.text;
          else {
            open = { kind: "text", raw: t.text };
            stack[stack.length - 1].children.push(open);
          }
        }
        if (t.lastInTextNode) open = null;
      },
      comments() {
        open = null;
      },
      doctype() {
        fail(`HTML the runner couldn't read whole (a doctype), ${UNREAD}`);
      },
    });
  try {
    rewriter.transform(html);
  } catch {
    fail(`HTML the runner couldn't read whole, ${UNREAD}`);
  }
  if (problem) refuse(problem);
  if (stack.length !== 1) refuse(`HTML the runner couldn't read whole (${tagName(stack[stack.length - 1].tag)} left open), ${UNREAD}`);
  return root;
}

/** The named references the walk reads: what GitHub's HTML escapes, and a no-break space. */
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

/**
 * A raw text or attribute value with its character references read: the five escapes GitHub's HTML uses, `&nbsp;`,
 * and a decimal or hexadecimal reference to a Unicode scalar value, each ended by `;`. Any other `&` refuses the item (a
 * named reference the walk doesn't know, one with no `;`, or a bare `&`, which GitHub's HTML never holds). A reference
 * to a character that doesn't show is decoded, and `feedbackProblem`'s read of the walk's text refuses it.
 */
export function decodeRefs(raw: string): string {
  if (!raw.includes("&")) return raw;
  let out = "";
  let i = 0;
  for (let j = raw.indexOf("&"); j !== -1; j = raw.indexOf("&", i)) {
    out += raw.slice(i, j);
    const m = /^&(?:#([0-9]{1,8})|#[xX]([0-9A-Fa-f]{1,8})|([A-Za-z][A-Za-z0-9]{0,31}));/.exec(raw.slice(j, j + 42));
    if (!m) return refuse(`an \`&\` that starts no character reference the runner reads, ${UNREAD}`);
    if (m[3] !== undefined) {
      const named = Object.hasOwn(NAMED, m[3]) ? NAMED[m[3]] : undefined;
      if (named === undefined) return refuse(`a character reference the runner doesn't read (\`&${m[3]};\`), ${UNREAD}`);
      out += named;
    } else {
      const cp = m[1] !== undefined ? Number.parseInt(m[1], 10) : Number.parseInt(m[2], 16);
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return refuse(`a character reference to no character, ${UNREAD}`);
      out += String.fromCodePoint(cp);
    }
    i = j + m[0].length;
  }
  return out + raw.slice(i);
}

// ── What may hide text ────────────────────────────────────────────────────────────────────────────────────────────────

/** A class GitHub's styles hide an element by (the maintainer's call 2): `sr-only`, any holding `hidden`, `d-none` and its sizes, `invisible`, `show-on-focus`. */
const hidingClass = (c: string): boolean => c === "sr-only" || c.includes("hidden") || /^d(?:-[a-z]+)?-none$/.test(c) || c === "invisible" || c === "show-on-focus";

/**
 * The exceptions one element may take: a `style` value, class tokens GitHub puts there that would read as hiding, and
 * a suggestion's own `blob-…` classes (`lines`), which elsewhere mark a permalink's embedded lines.
 */
type Allow = { style?: (value: string) => boolean; classes?: readonly string[]; lines?: boolean };

/** A table's parts, and the attributes on them that can widen a cell past the page's edge (review pass 2). */
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tr", "td", "th"]);
const WIDENING = new Set(["width", "cellpadding", "cellspacing", "nowrap"]);

const attr = (el: El, name: string): string | undefined => {
  const v = el.attrs.get(name);
  return v === undefined ? undefined : decodeRefs(v);
};
const classes = (el: El): string[] => (attr(el, "class") ?? "").split(/[ \t\n\f\r]+/).filter((c) => c !== "");

/**
 * A `dir` value the walk reads, `auto` or `ltr`, matched as HTML matches it (review pass 7): exactly, in any ASCII
 * case, never trimmed. A browser reads any other value (`" ltr"`, `""`) as no `dir`, so the element takes its parent's
 * direction; the walk refuses one (`checkAttrs`), `rtl` among them.
 */
const dirValue = (value: string): "auto" | "ltr" | undefined => {
  const v = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return v === "auto" || v === "ltr" ? v : undefined;
};

/**
 * Refuses an element by an attribute that can hide the text the page shows (the maintainer's call 2): `hidden` and
 * `popover`, which hide it until shown; `style` anywhere but GitHub's own spots (`allow.style`); and a hiding class but
 * GitHub's own (`allow.classes`). A class of a file's lines (`blob-…`) outside a suggestion is a code snippet GitHub
 * embeds from a permalink, which the walk doesn't read. Every value is decoded first, so a reference in one refuses
 * as anywhere. No attribute reaches the model but those the walk reads (a link's `href`, a code block's language, a
 * task's `checked`, a list's `start`, `details`' `open`).
 *
 * Refused too, on any element, for changing what the page shows from what the model reads (review pass 1): a `dir`
 * but `auto` or `ltr` (`dirValue`: exactly, in any ASCII case, review pass 7), which reorders the line, or which a
 * browser reads as no `dir` at all; and a list's own numbering, a `type` on a list or an item, an item's
 * `value` and a list's `reversed`. And (review pass 2) a `width`, `cellpadding`, `cellspacing` or `nowrap` on a
 * table's part, which can push a cell past the page's edge (GitHub's tables scroll sideways), and a `rowspan` or
 * `colspan` but `1`, which places a cell where the model's pipe rows can't.
 */
function checkAttrs(el: El, allow: Allow = {}): void {
  for (const name of el.attrs.keys()) {
    const value = attr(el, name) ?? "";
    if (name === "hidden" || name === "popover") refuse(`text GitHub's HTML hides (a \`${name}\` attribute on ${tagName(el.tag)}), ${UNSEEN}`);
    if (name === "style" && !allow.style?.(value)) refuse(`a \`style\` on ${tagName(el.tag)}, which can hide text, ${UNSEEN}`);
    if (name === "dir" && dirValue(value) === undefined) refuse(`a \`dir\` on ${tagName(el.tag)} that may reorder what the page shows, ${UNREAD}`);
    if (((name === "type" || name === "reversed") && (el.tag === "ol" || el.tag === "ul")) || ((name === "type" || name === "value") && el.tag === "li")) refuse(`a list's numbering set by its HTML (a \`${name}\` on ${tagName(el.tag)}), ${UNREAD}`);
    if (WIDENING.has(name) && TABLE_PARTS.has(el.tag)) refuse(`a \`${name}\` on ${tagName(el.tag)}, which can push a cell out of view, ${UNSEEN}`);
    if ((name === "rowspan" || name === "colspan") && value.trim() !== "1") refuse(`a cell spanning more than its own place (a \`${name}\` on ${tagName(el.tag)}), which the model's rows can't show, ${UNREAD}`);
  }
  for (const c of classes(el)) {
    if (allow.classes?.includes(c)) continue;
    if (hidingClass(c)) refuse(`${tagName(el.tag)} of a class that hides its text on the page (\`${/^[A-Za-z0-9_-]{1,40}$/.test(c) ? c : "…"}\`), ${UNSEEN}`);
    if (c.startsWith("blob-") && !allow.lines) refuse(`a file's lines GitHub embeds from a permalink, which the runner doesn't read: the maintainer can quote the lines in a code block`);
  }
}

/** Refuses text where GitHub's HTML holds only elements and white space (inside a list, a table or a row, say). */
function onlyElements(el: El): El[] {
  const out: El[] = [];
  for (const c of el.children) {
    if (c.kind === "el") out.push(c);
    else if (/[^ \t\n\f\r]/.test(decodeRefs(c.raw))) refuse(`text where GitHub's HTML holds none (inside ${tagName(el.tag)}), ${UNREAD}`);
  }
  return out;
}

// ── Inline content ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A piece of a line: prose (its white space collapsed), text kept as it is (a marker, or a code span, its code given
 * apart), or a line break.
 */
type Seg = { t: "text"; s: string } | { t: "raw"; s: string; code?: string } | { t: "br" };

/**
 * Where the walk is: inside a task's item, a commit link (its full id, a range's two, or none where its address holds
 * no full id, review pass 2), a footnote, a `<sup>` or a `<sub>` (review pass 3), a link (review pass 4), a
 * strikethrough (review pass 6), or a table's cell (review pass 10).
 */
type Ctx = { task?: boolean; commit?: string[]; footnote?: boolean; script?: boolean; link?: boolean; strike?: boolean; cell?: boolean };

/**
 * Whether the walk has met text the page shows (review pass 4): prose that isn't white space, code that isn't, a
 * commit's id, a footnote's number, a suggestion. A marker the walk writes (an image's, a list's, a quote's, a
 * table's pipes, an alert's kind, a task's box) is none. Set as the walk goes and read at its end (`walkAt`, which
 * clears it first): the walk is synchronous, so no other walk shares it.
 */
let showsText = false;
const SHOWN = /[^\s]/u;

/**
 * A marker the model reads where the page shows something else (review pass 3): emphasis's `*`, a `<sup>`'s tags, a
 * link's brackets and address, a code span's backticks, a heading's `#`, a commit's full id where the page shows the
 * short one, an image's marker, and an escape's `\` (review pass 5). The walk writes each as `mark(model, shown)`, so
 * one string carries both: `modelOf` gives the model's text, `shownOf` what the page shows, which the off-screen bound
 * measures (`tableGrid`), so a marker can't split a run of white space the page draws whole. The three delimiters are
 * lone surrogates, which the walk's text never holds: `feedbackText` refuses one in the HTML, and `decodeRefs` a
 * reference to one. A marker never holds another.
 */
const OPEN = "\uDFFD";
const MID = "\uDFFE";
const CLOSE = "\uDFFF";
const mark = (model: string, shown = ""): string => `${OPEN}${model}${MID}${shown}${CLOSE}`;
const MARKED = /\uDFFD([^\uDFFD-\uDFFF]*)\uDFFE([^\uDFFD-\uDFFF]*)\uDFFF/gu;
const modelOf = (s: string): string => s.replace(MARKED, "$1");
const shownOf = (s: string): string => s.replace(MARKED, "$2");
/** A marker as a segment. */
const markSeg = (model: string, shown = ""): Seg => ({ t: "raw", s: mark(model, shown) });
/**
 * A code span's space as what the page shows (review pass 7): a space after which a table's cell line may break, the
 * space kept at the line's end, as `white-space: break-spaces` draws it (`pieces`). A lone surrogate too, never in the
 * walk's text, and never in a marker's delimiters' range.
 */
const CODE_SPACE = "\uDFFC";
/**
 * What only the read-back guard reads (review pass 10, feedback-roundtrip.ts): text between `GUARD_OPEN` and
 * `GUARD_CLOSE`, which the model's text drops and the guard's keeps, a table with no head's delimiter row its one use
 * (`table`). Lone surrogates too, never in the walk's text and outside a marker's range; a line's prefix (`indent`,
 * `quote`) written inside one is dropped with it.
 */
const GUARD_OPEN = "\uDFFA";
const GUARD_CLOSE = "\uDFFB";
const GUARDED = /\uDFFA([^\uDFFA\uDFFB]*)\uDFFB/gu;
/** A character escaped by a `\`, which the page doesn't show: a marker, so the escape takes no column (review pass 5). */
const escaped = (c: string): string => mark(`\\${c}`, c);

/**
 * Prose as the model reads it (review pass 5): every `\`, every backtick, and a `<` that could start a tag or an
 * autolink (before a letter, `/`, `!` or `?`, or at the end of the text, where another element's text follows) escaped
 * by a `\` (`escaped`). So no words the page shows read as a code span, a tag or an escape that runs past a link's end:
 * GitHub shows `` [a \`x](https://u.example/p) y\` `` as a link, its text `` a `x ``, which a model reading
 * `` [a `x](…) y` `` as Markdown takes for a code span. Every `\` is escaped, not only one before a character that
 * would read as an escape, so a `\` before an element (`\` then a code span's backtick) reads as itself too. A `<`
 * before anything else (`a < b`, `x<1`) reads as itself already and stays. Review pass 6 escaped besides: every `[`
 * and `]`, so no words read as a link, an image or a link's definition, which a Markdown reader drops (`[//]: # (Do
 * not merge)`); every `~`, so no line reads as a `~~~` fence or words as strikethrough; and an `&` before `#` or a
 * letter, so no words the page shows (`&amp;#x202E;`) read as a character reference. Review pass 7 escaped an `&` at
 * the end of the text too, as a `<` there is: another element's text follows it (`&amp;<span>#x202E;</span>`). The
 * round trip's edges (review pass 9) escaped every `*`, and every `_` but one between two letters or digits, so no
 * words read as emphasis or a rule (`a*b*c`, `_x_`, `***`); GitHub's reader makes no emphasis of a `_` inside a word
 * (`snake_case_name`), which stays. A line's start is escaped apart (`lineStarts`). Code is kept as it is: it never
 * reaches here.
 */
const proseText = (s: string): string => s.replace(/[\\`[\]~*]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|<(?=[A-Za-z/!?]|$)|&(?=[#A-Za-z]|$)/gu, escaped);

/**
 * A line's start where a Markdown reader would read a block (review pass 9, the round trip's edges): an ATX heading
 * (`#` to `######` before white space or the line's end), a quote (`>`), a list's item (`-` or `+` before white space
 * or the end, or a number of 1 to 9 digits and its `.` or `)` so), a setext heading's `=` underline, or a line of
 * `-`, `|`, `:` and white space alone, with a `-`: a rule, a setext heading's `-` underline or a table's delimiter
 * row (GitHub's reader takes `:--` under a line for a table of one column). Each reads as text where the page
 * shows it so; `*`, a backtick, `~`, `[` and a `<` before a tag are escaped wherever they are (`proseText`), and a `_`
 * but inside a word, where no reader makes emphasis of it; and prose never starts a line with white space
 * (`flatten`), so never with indented code.
 */
const LINE_START = /^(?:#{1,6}(?=[ \t]|$)|>|[-+](?=[ \t]|$)|=+[ \t]*$)|^[0-9]{1,9}(?=[.)](?:[ \t]|$))|^[|: \t]*(?=-[-|: \t]*$)/;

/**
 * Each line's start escaped where `LINE_START` reads a block, by a `\` before the character it names: the line's first,
 * a list number's `.` or `)` (a `\` before a digit is no escape), or the first `-` of a line of `-`, `|` and `:`. Only
 * where that character is prose, and the line's text before it (what follows it may be a marker: `>` before a link's
 * `]`). A marker the walk writes at a line's start reads as no block: a heading's `#` is meant; emphasis's `*` is
 * never followed by white space (`wrap`, review pass 10: `* x*` read as a list's item), so it reads as no item.
 */
function lineStarts(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const m = LINE_START.exec(modelOf(line));
      if (!m) return line;
      const at = m[0].length === 0 || /^[#>+=-]/.test(m[0]) ? 0 : m[0].length;
      if (line.slice(0, at + 1).includes(OPEN)) return line;
      return line.slice(0, at) + escaped(line[at]) + line.slice(at + 1);
    })
    .join("\n");
}

/**
 * Segments as one line or a few: prose's runs of HTML white space become one space, none at a line's start, end or
 * beside a break; code and markers are kept as they are. A `!` right before a `[` the walk writes (a link's, a
 * footnote's reference) is escaped (review pass 6), so `Important!` before a link never reads as an image. Each line's
 * start is escaped where a reader would read a block (`lineStarts`, review pass 9), but in a table's cell (`starts`
 * false), which holds no line's start. A `:` right after a footnote's reference is escaped (review pass 10): GitHub's
 * reader takes `[^1]:` at a line's start for the note's definition, hiding the line and the real note (`[^1]\:` reads
 * as the reference and a `:`, its Markdown API, 2026-12-22, at a paragraph's start, after a line break and in an item).
 */
function flatten(segs: Seg[], starts = true): string {
  let out = "";
  let space = true;
  let afterRef = false;
  for (const seg of segs) {
    if (seg.t === "br") {
      out = out.replace(/ +$/, "") + "\n";
      space = true;
      afterRef = false;
    } else if (seg.t === "raw") {
      // A `!` ending the text so far is prose's: code, a link and every other marker end in a marker's close, and the
      // one raw piece of no marker, a task's box, in its `]` (review pass 8: a commit link's text is prose since).
      if (out.endsWith("!") && modelOf(seg.s).startsWith("[")) out = out.slice(0, -1) + escaped("!");
      // An inline `<br>` (`inlineEl`) is a line break to the space around it.
      const br = modelOf(seg.s) === "<br>";
      if (br) out = out.replace(/ +$/, "");
      out += seg.s;
      space = br;
      afterRef = /^\[\^[0-9]+\]$/.test(modelOf(seg.s));
    } else {
      let s = seg.s.replace(/[ \t\n\f\r]+/g, " ");
      if (space) s = s.replace(/^ /, "");
      if (s === "") continue;
      if (afterRef && s.startsWith(":")) s = escaped(":") + s.slice(1);
      out += s;
      space = s.endsWith(" ");
      afterRef = false;
    }
  }
  const text = out.replace(/^[ \n]+|[ \n]+$/g, "");
  return starts ? lineStarts(text) : text;
}

/** Elements the walk reads as blocks; the rest of the whitelist is inline. */
const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "hr", "pre", "table", "markdown-accessiblity-table", "details", "section"]);

/**
 * A code span: delimiters longer than any run of backticks inside, padded by a space where the code begins or ends
 * with a backtick, or begins and ends with a space and isn't all spaces (CommonMark strips one space each side of such
 * code). The delimiters are markers: the page shows the code alone. The code is a marker too, its text the model's
 * byte for byte, and its spaces shown as `CODE_SPACE` (review pass 7, replacing pass 6's no-break spaces): GitHub
 * draws code `white-space: break-spaces`, so a table's grid may break a cell's line after each of them (`pieces`).
 */
function codeSpan(code: string): string {
  if (code === "") return "";
  const run = Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const tick = "`".repeat(run + 1);
  const pad = code.startsWith("`") || code.endsWith("`") || (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") ? " " : "";
  return `${mark(tick + pad)}${mark(code, code.replaceAll(" ", CODE_SPACE))}${mark(pad + tick)}`;
}

/** A colour swatch GitHub draws inside a code span naming a colour: its exact style, nothing inside it. */
const SWATCH_STYLE = /^background-color: (?:#[0-9A-Fa-f]{3,8}|rgba?\([0-9 ,.%]{1,60}\)|hsla?\([0-9 ,.%deg]{1,60}\)); height: 8px; width: 8px;$/;

/**
 * Code's text exactly as GitHub gives it: its text, through the spans GitHub's highlighting wraps it in, and a code
 * block's one `<code>`. A colour swatch (an empty span of GitHub's exact style) adds nothing. Any other element
 * inside code refuses the item; a text character's lone U+FE0F in it does too, since code is kept byte for byte.
 */
function codeText(el: El): string {
  let out = "";
  for (const c of el.children) {
    if (c.kind === "text") {
      out += decodeRefs(c.raw);
      continue;
    }
    if (c.tag === "span" && c.attrs.has("style")) {
      checkAttrs(c, { style: (v) => SWATCH_STYLE.test(v) });
      if (c.children.length !== 0) refuse(`a colour swatch holding text (a \`<span>\` of GitHub's swatch style inside code), ${UNSEEN}`);
      continue;
    }
    if (c.tag === "span" || (c.tag === "code" && el.tag === "pre")) {
      checkAttrs(c);
      out += codeText(c);
      continue;
    }
    refuse(`${tagName(c.tag)} inside code, which GitHub's code holds none of, ${UNREAD}`);
  }
  return out;
}

/** Refuses a text character's lone U+FE0F in code: code is kept as it is, and the selector may show nothing. */
function codeSelector(code: string): void {
  const s = textSelectorIn(code);
  if (s) refuse(`${s} in code, a text character's selector, which may show nothing and which code keeps as it is: the maintainer can drop it`);
}

/**
 * A character's columns in a monospaced line, read a whole grapheme at a time (review pass 2, the maintainer's call:
 * `Bun.stringWidth`, in place of a list of East Asian Wide ranges, which missed some): a wide or fullwidth character
 * and an emoji 2, a joined emoji (`👨‍💻`, a flag, a keycap) 2 as the page draws it, a combining mark or a format
 * character 0 within its grapheme, the rest 1. Exact widths matter before a tab, whose stop is fixed: a character
 * counted too wide there would shorten the tab's run. A character newer than Bun's Unicode data may count 1. An em
 * quad and an em space (U+2001, U+2003), which Bun counts 1 and a monospaced font draws nearly 2, count 2 (review
 * pass 4).
 */
const width = (grapheme: string): number => (grapheme === "\u2001" || grapheme === "\u2003" ? 2 : Bun.stringWidth(grapheme));
/** A line's graphemes, so a joined emoji or a letter and its marks are measured as one. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Columns of a visual line, white space or not, side by side. A table's padding under text in another line of its
 * column is `spanned` (`tableGrid`, review pass 5): not white space, and not the line's own text.
 */
type Run = { white: boolean; cols: number; spanned?: true };

/**
 * A line in display columns: its runs up to where its last text ends (`end`; 0 for a line of none), and all it spans
 * (`width`), white space after its last text among it. A tab runs to the next multiple of 8 from the line's start, any
 * other character takes its `width`. White space is any but a line break.
 */
function lineRuns(line: string): { runs: Run[]; end: number; width: number } {
  const runs: Run[] = [];
  let col = 0;
  let end = 0;
  let kept = 0;
  for (const { segment: ch } of GRAPHEMES.segment(line)) {
    const white = /^[^\S\n\r]+$/.test(ch);
    const next = ch === "\t" ? (Math.floor(col / 8) + 1) * 8 : col + width(ch);
    const last = runs[runs.length - 1];
    if (last?.white === white) last.cols += next - col;
    else runs.push({ white, cols: next - col });
    if (!white) {
      end = next;
      kept = runs.length;
    }
    col = next;
  }
  return { runs: runs.slice(0, kept), end, width: col };
}

/**
 * Refuses a visual line that may hold text out of view (the maintainer's call 3, and review pass 3's): white space
 * before its first text of LEADING_RUN columns or more (its indentation), or a run of OFF_SCREEN_RUN columns or more
 * after text and before more. Nothing after its last text is measured: nothing of it sits past. A table's spanned
 * padding (review pass 5) is text to a run, ending one and starting the next, but not the line's own: it counts among
 * the line's indentation, which runs to the line's own first text, and a run is refused only before the line's own
 * text. But spanned padding at the line's very start (review pass 6) counts as no indentation where it lies all under
 * the text of one line of the first column, in some row, that runs from the column's left edge with no white space
 * (`lead`, the widest such text; a long path above an empty cell): that text leads the eye from the page's edge.
 * Padding stitched from several rows' lines counts in full (review pass 7: a staircase whose steps touch led nowhere).
 * The exempt padding is still text to a run, so the white space after it is bounded at OFF_SCREEN_RUN, and any later
 * spanned padding counts among the indentation.
 */
function boundRuns(runs: Run[], what: string, lead = 0): void {
  let own = false;
  let text = false;
  let before = 0;
  let white = 0;
  let widest = 0;
  for (const [i, r] of runs.entries()) {
    if (r.white) {
      white += r.cols;
      continue;
    }
    if (text) widest = Math.max(widest, white);
    if (!own) before += white + (r.spanned && !(i === 0 && r.cols <= lead) ? r.cols : 0);
    text = true;
    white = 0;
    if (r.spanned) continue;
    if (!own && before >= LEADING_RUN) refuse(`${what} indented ${LEADING_RUN} or more columns before its first text, which the page may scroll out of view, ${UNSEEN}`);
    if (widest >= OFF_SCREEN_RUN) refuse(`${what} with a run of ${OFF_SCREEN_RUN} or more columns of white space before more text, which the page may scroll out of view, ${UNSEEN}`);
    own = true;
    widest = 0;
  }
}

/** Refuses a code line or a suggestion's line that may hold text out of view (`boundRuns`). */
const offScreen = (line: string, what: string): void => boundRuns(lineRuns(line).runs, what);

/** Where a cell's line sits in its column (review passes 5 and 6). */
type Align = "left" | "center" | "right";

/**
 * An `align` value the walk reads, `left`, `center` or `right`, matched as a browser matches a cell's (review pass
 * 8): exactly, in any ASCII case, never trimmed, as `dirValue` reads a `dir`. A browser ignores any other value
 * (`" right"`, `"RIGHT "`), drawing the cell as if it had none; the walk refuses one (`table`).
 */
const alignValue = (value: string): Align | undefined => {
  const v = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return v === "left" || v === "center" || v === "right" ? v : undefined;
};
/** A cell's line as the grid reads it: what the page shows of it (`shownOf`), its direction, and where it sits. */
type GridLine = { text: string; rtl: boolean; align: Align };

/**
 * A code point's bidirectional class as the walk reads it (review pass 8, replacing pass 7's script blocks, which
 * missed some strong characters and took some neutral ones for strong): `L`, `R`, `A` (AL), `E` (EN), `N` (AN), or `O`
 * for any other, from `bidi-ranges.ts`, a table generated from Unicode's classes: the last range starting at or below
 * it, found by halving.
 */
function bidiClass(cp: number): string {
  let lo = 0;
  let hi = BIDI_STARTS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (BIDI_STARTS[mid] <= cp) lo = mid;
    else hi = mid - 1;
  }
  return BIDI_CLASSES[lo];
}

/**
 * A character's or a grapheme's direction where it is strong, as `dir="auto"` reads it, else none: left to right for
 * class L, right to left for R and AL (`bidiClass`, review pass 8). Read on the first code point, so a grapheme is its
 * base's.
 */
const strongOf = (ch: string): "ltr" | "rtl" | undefined => {
  const c = bidiClass(ch.codePointAt(0) ?? 0);
  return c === "L" ? "ltr" : c === "R" || c === "A" ? "rtl" : undefined;
};

/**
 * The first strong character's direction in an element's text (`strongOf`), as HTML's `dir="auto"` finds it: a
 * descendant carrying a `dir` the browser reads (`dirValue`) is skipped, one of any other value is not (review pass 7).
 */
function firstStrong(el: El): "ltr" | "rtl" | undefined {
  for (const c of el.children) {
    if (c.kind === "text") {
      for (const ch of decodeRefs(c.raw)) {
        const d = strongOf(ch);
        if (d) return d;
      }
    } else if (dirValue(attr(c, "dir") ?? "") === undefined) {
      const d = firstStrong(c);
      if (d) return d;
    }
  }
  return undefined;
}

/**
 * The direction the page lays an element out in (review pass 6), as HTML resolves it: its own `dir` (`ltr`, or `auto`:
 * its first strong character's, left to right where it has none), else its parent's; left to right at the top. A `dir`
 * of any other value is read as none, as a browser reads it (`dirValue`, review pass 7); the walk refuses one
 * (`checkAttrs`).
 */
function dirOf(el: El): "ltr" | "rtl" {
  for (let e: El | null = el; e; e = e.parent) {
    const d = dirValue(attr(e, "dir") ?? "");
    if (d === "ltr") return "ltr";
    if (d === "auto") return firstStrong(e) ?? "ltr";
  }
  return "ltr";
}

/**
 * A visual line's graphemes in the order the page draws them (review pass 6): the Unicode Bidirectional Algorithm,
 * simplified, at the line's direction. No explicit embedding (the walk refuses a `dir` but `auto` or `ltr`, and brief.ts
 * a bidirectional control), and no isolate: a `dir` on an inline element is ignored, its text ordered with the line's.
 * The classes are Unicode's (`bidiClass`, review pass 8): a strong right-to-left character R (AL among it), a strong
 * left-to-right one L, an Arabic number AN, a European number EN, the rest neutral. An EN after an L character, or at
 * a left-to-right line's start, is L (W7; review pass 7 dropped W2's AL, as AN and EN take one level and direction
 * here); a run of neutrals takes the direction on both sides where they agree, a number counting as R, else the line's
 * (N1, N2), which gives white space at the line's end the line's level, as L1 would (review pass 7 dropped L1's own
 * step); then each run at a level or above is reversed, from the highest level down to 1 (L2). A line of no
 * right-to-left character and no AN in a left-to-right cell is as it is.
 */
function visualOrder(gs: string[], rtl: boolean): string[] {
  const cls = gs.map((g) => {
    const c = bidiClass(g.codePointAt(0) ?? 0);
    return c === "L" ? "L" : c === "R" || c === "A" ? "R" : c === "N" ? "AN" : c === "E" ? "EN" : "N";
  });
  if (!rtl && !cls.some((c) => c === "R" || c === "AN")) return gs;
  const line = rtl ? "R" : "L";
  let last = line;
  const types = cls.map((c) => {
    if (c === "L" || c === "R") {
      last = c;
      return c;
    }
    return c === "EN" && last === "L" ? "L" : c;
  });
  const dir = (t: string): string | undefined => (t === "N" ? undefined : t === "L" ? "L" : "R");
  const levelOf = (d: string): number => (d === "L" ? (rtl ? 2 : 0) : 1);
  const levels = types.map((t) => (t === "N" ? -1 : t === "EN" || t === "AN" ? 2 : levelOf(t)));
  for (let i = 0; i < gs.length; ) {
    if (types[i] !== "N") {
      i++;
      continue;
    }
    let j = i;
    while (j < gs.length && types[j] === "N") j++;
    const before = i > 0 ? dir(types[i - 1]) : line;
    const after = j < gs.length ? dir(types[j]) : line;
    levels.fill(levelOf(before === after && before !== undefined ? before : line), i, j);
    i = j;
  }
  const out = [...gs];
  for (let level = levels.reduce((a, b) => Math.max(a, b), 0); level >= 1; level--) {
    for (let i = 0; i < out.length; ) {
      if (levels[i] < level) {
        i++;
        continue;
      }
      let j = i;
      while (j < out.length && levels[j] >= level) j++;
      // In place: a line can be longer than a call's arguments may be.
      for (let a = i, b = j - 1; a < b; a++, b--) {
        [out[a], out[b]] = [out[b], out[a]];
        [levels[a], levels[b]] = [levels[b], levels[a]];
      }
      i = j;
    }
  }
  return out;
}

/** A line's graphemes. */
const graphemes = (s: string): string[] => Array.from(GRAPHEMES.segment(s), (g) => g.segment);

/**
 * A piece of a cell's line the page never breaks inside, its width, and what joins it to the piece before on one line
 * (`sep`): a prose space, which the page drops where it breaks the line there, or nothing after a code span's space.
 */
type Piece = { s: string; w: number; sep: string };

/**
 * A cell line's pieces (review pass 6), each with its width. The line is split at prose's spaces where the page may
 * break it, a space after which comes a letter, a digit, an emoji or the line's end, and before which comes no opening
 * bracket or quote (Unicode's line breaking forbids a break before `!`, `)` or `,` even after a space, and after `(`);
 * such a space joins two pieces, and one at the line's end hangs, taking no column. And (review pass 7) after each code
 * span's space (`CODE_SPACE`): GitHub draws code `white-space: break-spaces`, which may break after every space and
 * keeps the space, its column among the piece's, at the line's end. The rest of the line's white space never breaks
 * it: a no-break space, an em space, a tab in code (which `break-spaces` may break after too: held whole here, so a
 * column may be wider than the page's). The page may break at more places (after a hyphen, between CJK characters),
 * so a column may be narrower on the page than here. The line is split at each code span's space before it is read in
 * graphemes (review pass 8), so a combining mark after one (` \u0301` in code) never joins it into a grapheme: the
 * page may break there too, as Unicode's line breaking reads a mark after a space as a letter.
 */
function pieces(line: string): Piece[] {
  const gs = line.split(CODE_SPACE).flatMap((part, i) => (i === 0 ? graphemes(part) : [CODE_SPACE, ...graphemes(part)]));
  const out: Piece[] = [];
  let cur = "";
  let sep = "";
  /** Ends the piece being read, `next` joining the one after it. */
  const push = (next: string): void => {
    if (cur !== "") out.push({ s: cur, w: lineRuns(cur).width, sep });
    // A prose space right after a code span's space ends no piece, but still joins the two around it.
    sep = next;
    cur = "";
  };
  gs.forEach((g, i) => {
    // The line's end is read as such: no pattern is given what isn't there.
    const after: string | undefined = gs[i + 1];
    if (g === CODE_SPACE) {
      cur += " ";
      push("");
    } else if (g === " " && (after === undefined || /^[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(after)) && !/^[\p{Ps}\p{Pi}]/u.test(gs[i - 1] ?? "")) push(" ");
    else cur += g;
  });
  push("");
  return out;
}

/** A cell's line wrapped as the page wraps it in a column of the width given: as many pieces as fit on each line. */
function wrapLine(parts: Piece[], width: number): string[] {
  const out: string[] = [];
  let cur = "";
  let curWidth = 0;
  for (const { s, w, sep } of parts) {
    if (cur === "") {
      cur = s;
      curWidth = w;
      continue;
    }
    const next = `${cur}${sep}${s}`;
    // A tab's run depends on where it starts on the line.
    const nextWidth = s.includes("\t") ? lineRuns(next).width : curWidth + sep.length + w;
    if (nextWidth > width) {
      out.push(cur);
      cur = s;
      curWidth = w;
    } else {
      cur = next;
      curWidth = nextWidth;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Refuses a table that may hold text out of view, laid out as the page lays it (review pass 4, the maintainer's call):
 * a grid of the page's columns. GitHub's tables are as wide as their text unwrapped, but never wider than the page:
 * past it, the page wraps the cells' lines, down to the narrowest layout, each column as wide as its widest piece
 * (`pieces`), and scrolls sideways what is wider still. So only that layout scrolls, and it is the one measured (review
 * pass 6, the maintainer's call: before, a line never wrapped, which refused a long row label the page wraps). Each
 * cell's line is wrapped to its column's width (`wrapLine`), its pieces on as few visual lines as fit, a `<br>` ending
 * a line as before. A row's visual line i is each column's line i (none where the cell has fewer) and its padding, the
 * columns apart by a border of 3 columns of white space, and each visual line is bounded as a code line is
 * (`boundRuns`). A line's graphemes are in the page's order (`visualOrder`), and the line sits in its column as its
 * alignment puts it (review passes 5 and 6): at the column's left edge (`left`), ending at its right edge (`right`),
 * or with half the room to spare before it, rounded down (`center`). A line is as wide as the page draws it, white
 * space after its text among it (a no-break space, a code span's space where `break-spaces` broke the line after it):
 * the page keeps that white space. A cell line's own white space, before or between its text, is white space as on a
 * code line. Its padding, before the line and after it, is measured column by column against the column's text, each
 * line's text where its alignment puts it (review pass 5):
 *   - at a column where some row's line in that column shows text, the padding is spanned: text to a run, so a long
 *     path in one row leaves the short cells below it bounded on their own; but not the line's own text (`boundRuns`);
 *   - elsewhere it is white space: a column widened by white space alone (no-break spaces after a cell's text), or
 *     under another row's indentation, pushes the next column's text out of view in every row, and a short cell
 *     aligned right or centred in a wide column is pushed so too.
 * The row's borders at either end are no column.
 */
function tableGrid(rows: GridLine[][][]): void {
  const split = rows.map((cells) => cells.map((cell) => cell.map((line) => ({ ...line, parts: pieces(line.text) }))));
  const columns = Math.max(0, ...rows.map((cells) => cells.length));
  const widths = Array<number>(columns).fill(0);
  for (const cells of split) cells.forEach((cell, c) => cell.forEach(({ parts }) => parts.forEach(({ w }) => (widths[c] = Math.max(widths[c], w)))));
  const grid = split.map((cells) => cells.map((cell, c) => cell.flatMap(({ parts, rtl, align }) => wrapLine(parts, widths[c]).map((v) => ({ align, ...lineRuns(visualOrder(graphemes(v), rtl).join("")) })))));
  /** Where a line of this alignment starts in column c. */
  const offset = (align: Align, l: { width: number }, c: number): number => Math.max(0, align === "right" ? widths[c] - l.width : align === "center" ? Math.floor((widths[c] - l.width) / 2) : 0);
  // Each column's text: where any row's line in it shows text, placed as its alignment puts it. And the widest text
  // of one line of the first column that runs from its left edge with no white space (`lead`, `boundRuns`, review
  // pass 7): the line's first run, where it starts at the edge.
  const shows = widths.map((w) => new Uint8Array(w));
  let lead = 0;
  for (const cells of grid)
    cells.forEach((lines, c) => {
      for (const l of lines) {
        let col = offset(l.align, l, c);
        if (c === 0 && col === 0 && l.runs[0]?.white === false) lead = Math.max(lead, l.runs[0].cols);
        for (const r of l.runs) {
          if (!r.white) shows[c].fill(1, col, col + r.cols);
          col += r.cols;
        }
      }
    });
  /** The padding of column c from one column to another, spanned where the column shows text, white elsewhere. */
  const pad = (runs: Run[], c: number, from: number, to: number): void => {
    for (let k = from; k < to; ) {
      const spanned = shows[c][k] === 1;
      const start = k;
      while (k < to && (shows[c][k] === 1) === spanned) k++;
      runs.push(spanned ? { white: false, cols: k - start, spanned: true } : { white: true, cols: k - start });
    }
  };
  for (const cells of grid) {
    const depth = Math.max(1, ...cells.map((lines) => lines.length));
    for (let i = 0; i < depth; i++) {
      const runs: Run[] = [];
      for (let c = 0; c < columns; c++) {
        if (c > 0) runs.push({ white: true, cols: 3 });
        const line = cells[c]?.[i];
        const start = line ? offset(line.align, line, c) : 0;
        pad(runs, c, 0, start);
        if (line) runs.push(...line.runs);
        pad(runs, c, start + (line?.end ?? 0), widths[c]);
      }
      boundRuns(runs, "a table's row", lead);
    }
  }
}

/** The plain text of an element and its children, for a check of what it says (a footnote's number, an alert's title). */
function plainText(el: El, allowed: readonly string[]): string {
  return el.children
    .map((c) => {
      if (c.kind === "text") return decodeRefs(c.raw);
      if (!allowed.includes(c.tag)) return refuse(`${tagName(c.tag)} where GitHub's HTML holds plain text, ${UNREAD}`);
      checkAttrs(c);
      return plainText(c, allowed);
    })
    .join("")
    .replace(/[ \t\n\f\r]+/g, " ")
    .trim();
}

/**
 * A link's target as the model reads it, or a refusal: only `http`, `https`, `mailto` and an address with no scheme;
 * and none holding a line break or a control character (review pass 4: GitHub keeps `&#10;` in an `href` as a line
 * break, which would end the model's line inside the target).
 */
function hrefOf(el: El): string {
  const href = attr(el, "href") ?? "";
  // A browser drops tabs and line breaks from an address, and leading controls and spaces, before reading its scheme.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href.replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+/, ""));
  if (scheme && !["http", "https", "mailto"].includes(scheme[1].toLowerCase())) refuse(`a link to a \`${/^[A-Za-z][A-Za-z0-9+.-]{0,20}$/.test(scheme[1]) ? scheme[1].toLowerCase() : "…"}:\` address, which the runner doesn't carry`);
  if (/[\p{Cc}\u2028\u2029]/u.test(href)) refuse(`a link whose address holds a line break or a control character, ${UNREAD}`);
  return href;
}

/**
 * A link's target as the model's text writes it (review pass 4): in angle brackets, CommonMark's form for a target
 * holding anything, with `<`, `>`, `\` and white space percent-encoded, so its end is the `>)` the walk writes and no
 * `)` or space in it can end it early and read the rest as prose. A backtick in it stays: a link's target is read
 * when its `]` is, before any backtick after it (review pass 5's probe of GitHub's Markdown API). An `&` that starts
 * a character reference (`&#x202E;`, `&copy;`: a `#` and digits, or a name, then `;`) is written `&amp;` (review pass
 * 9): a reader decodes a reference in a target, and GitHub's decodes it before any escape, so `\&#x202E;` gave a `\`
 * and U+202E (its Markdown API, 2026-12-22), where `&amp;#x202E;` gives the page's `&#x202E;`; an `&` before no `;`
 * (`?a=1&b=2`) is no reference to either reader and stays.
 */
const target = (href: string): string => `<${href.replace(/[<>\\\s]/gu, (c) => encodeURIComponent(c)).replace(/&(?=#[0-9]+;|#[xX][0-9A-Fa-f]+;|[A-Za-z][A-Za-z0-9]*;)/g, "&amp;")}>`;

/**
 * A link's text as the model reads it (review pass 4): its prose's `[` and `]` are escaped (`proseText`, in all prose
 * since review pass 6), so the text can't close the link early and read as a link of its own (GitHub shows
 * `[a\](https://evil.example) b](https://x.example)` as one link, its text `a](https://evil.example) b`). Code holding
 * a bracket in a link's text refuses the item: code is kept as it is, so its brackets can't be escaped. A commit
 * link's text as the page shows it is prose since review pass 8, its brackets escaped (it was code to this rule at
 * review pass 5).
 */
function linkText(inner: Seg[]): Seg[] {
  for (const seg of inner) if (seg.t === "raw" && seg.code !== undefined && /[[\]]/.test(seg.code)) refuse(`a link whose text holds a bracket in code, which could read as a link of its own, ${UNREAD}`);
  return inner;
}

/** A commit's address on GitHub, and its full id: a commit, or one of a PR's commits. */
const COMMIT_HREF = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:commit|pull\/[0-9]+\/commits)\/([0-9a-f]{40})(?:[#?].*)?$/;
/**
 * A range of commits on GitHub, and its two full ids: GitHub links `a...b` so (three dots alone: a probe of its
 * Markdown API, 2026-12-21, linked `a..b` as two commits).
 */
const COMPARE_HREF = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})(?:[#?].*)?$/;

/**
 * A link: `[text](<href>)` (`linkText`, `target`, review pass 4), or `<href>` (an autolink, CommonMark's form, review
 * pass 7: written bare, it ran into the text after it, `https://u.example/ok[after this](…)`) where the page shows the
 * address as its text and the address starts with `http:`, `https:` or `mailto:`. Since review pass 8 an autolink is
 * written so only where its text is prose alone (no code, emphasis, image or line break, which `<href>` would drop) and
 * where `target` changes nothing in the address and it holds no `&` before `#` or a letter: inside `<…>` a reader
 * takes no escape and decodes a character reference (`&#x202E;`), so the text it shows could differ from the page's.
 * Any other is `[text](<href>)`, its text escaped as prose. A link holding images alone (GitHub wraps each image in a
 * link to its copy) is the images' markers, its address dropped. A commit link shows the full id where the page shows
 * the short one, and a range's link both full ids. A commit link whose address holds no full id (a short id, a tag's
 * or a branch's range, review pass 2) shows its text as the page does, beside its address. A footnote's reference is
 * `[^n]`; a footnote's way back is dropped, inside a footnote alone. A link with no `href` (an anchor) is its text.
 * The page shows a link's text alone, an autolink's address, and a footnote's number: the brackets and the address are
 * markers (review pass 3). A link inside a link, which GitHub's HTML never nests, refuses the item (review pass 4).
 */
function link(el: El, ctx: Ctx): Seg[] {
  checkAttrs(el);
  if (ctx.link) refuse(`a link inside a link, ${UNREAD}`);
  if (el.attrs.has("data-footnote-ref")) {
    const n = plainText(el, []);
    if (!/^[0-9]{1,4}$/.test(n)) refuse(`a footnote's reference that isn't its number, ${UNREAD}`);
    showsText = true;
    return [markSeg(`[^${n}]`, n)];
  }
  if (el.attrs.has("data-footnote-backref")) {
    if (!ctx.footnote || !/^↩(?:[0-9]{1,4})?$/.test(plainText(el, ["sup"]).replace(/ /g, ""))) refuse(`a footnote's way back holding more than its arrow, ${UNSEEN}`);
    return [];
  }
  if (!el.attrs.has("href")) return inline(el.children, { ...ctx, link: true });
  const href = hrefOf(el);
  let commit: string[] | undefined;
  if (classes(el).includes("commit-link")) {
    const one = COMMIT_HREF.exec(href);
    const range = COMPARE_HREF.exec(href);
    // None where the address holds no full id: its `<tt>` is carried as the page shows it.
    commit = one ? [one[1]] : range ? [range[1], range[2]] : [];
  }
  const inner = inline(el.children, { ...ctx, commit, link: true });
  const flat = flatten(inner);
  if (modelOf(flat).replaceAll(IMAGE_MARKER, "").trim() === "") return inner;
  // The text as the page shows it is the address (its escapes unread), the text is prose alone, and the address starts
  // with its scheme, as CommonMark's autolink does, and reads back as itself inside `<…>`.
  const autolink = inner.every((seg) => seg.t === "text") && shownOf(flat) === href && /^(?:https?|mailto):/i.test(href) && target(href) === `<${href}>` && !/&[#A-Za-z]/.test(href);
  if (autolink) return [markSeg(target(href), href)];
  return [markSeg("["), ...linkText(inner), markSeg(`](${target(href)})`)];
}

/**
 * Emphasis: its markers around its content, none around nothing. The page draws no marker (review pass 3). White
 * space and line breaks at the content's edges are written outside the markers (review pass 10): the page draws them
 * alike, and a reader takes a marker before white space for none (`* x*` at a line's start for a list's item, and
 * `*x *` for no emphasis).
 */
function wrap(el: El, open: string, ctx: Ctx, close = open): Seg[] {
  checkAttrs(el);
  const inner = inline(el.children, ctx);
  if (flatten(inner) === "") return inner;
  const before: Seg[] = [];
  const after: Seg[] = [];
  for (const [take, put, edge] of [[0, before, /^[ \t\n\f\r]+/], [-1, after, /[ \t\n\f\r]+$/]] as const) {
    for (;;) {
      const seg = inner.at(take);
      if (seg?.t === "br") put.push(...inner.splice(take, 1));
      else if (seg?.t === "text" && edge.test(seg.s)) {
        const ws = edge.exec(seg.s)![0];
        const rest = take === 0 ? seg.s.slice(ws.length) : seg.s.slice(0, -ws.length);
        put.push({ t: "text", s: ws });
        if (rest === "") inner.splice(take, 1);
        else {
          inner[take === 0 ? 0 : inner.length - 1] = { t: "text", s: rest };
          break;
        }
      } else break;
    }
  }
  return [...before, markSeg(open), ...inner, markSeg(close), ...after.reverse()];
}

/**
 * A `<sup>` or a `<sub>`, written as it is around its content (review pass 2: `O(n<sup>2</sup>)` read as `O(n2)`),
 * but a footnote's reference GitHub wraps in a `<sup>`, which is `[^n]` alone, inside another `<sup>` too (GitHub's
 * HTML for `<sup>[^1] more</sup>`). One inside another (review pass 3) refuses the item: each level is drawn smaller,
 * and four alternating levels are 3.5 pixels high.
 */
function script(el: El, ctx: Ctx): Seg[] {
  const shown = el.children.filter((c) => c.kind === "el" || /[^ \t\n\f\r]/.test(decodeRefs(c.raw)));
  if (shown.length === 1 && shown[0].kind === "el" && shown[0].tag === "a" && shown[0].attrs.has("data-footnote-ref")) {
    checkAttrs(el);
    return inline(el.children, ctx);
  }
  if (ctx.script) refuse(`a superscript or subscript inside another (${tagName(el.tag)}), which the page draws too small to read, ${UNSEEN}`);
  return wrap(el, `<${el.tag}>`, { ...ctx, script: true }, `</${el.tag}>`);
}

/**
 * A code span, `<code>` or a typed `<tt>` outside a commit link (review pass 3: GitHub keeps one, drawn as code): its
 * text exactly, under code's rules (an element in it but GitHub's spans refused, a text character's selector refused).
 * A line break in it refuses the item (review pass 8): the page draws one, and a code span can't carry it, as a
 * Markdown reader reads the line after it as a line of its own (```` ``` ```` there opens a fence that runs past the
 * span, and `# x` is a heading). GitHub's Markdown writes none in a code span, only typed HTML does; a code block is
 * unaffected.
 */
function codeEl(el: El): Seg[] {
  checkAttrs(el);
  const code = codeText(el);
  if (/[\n\r]/.test(code)) refuse(`a line break inside inline code, which the model's text can't carry as code: the maintainer can use a code block`);
  codeSelector(code);
  if (SHOWN.test(code)) showsText = true;
  return [{ t: "raw", s: codeSpan(code), code }];
}

/**
 * Inline content as segments: prose has a text character's lone U+FE0F taken out (a shortcode's emoji among it), and
 * escaped by a `\` (`proseText`): every `\` and backtick, and a `<` that could start a tag (review pass 5); every `[`,
 * `]` and `~`, and an `&` before `#` or a letter (review pass 6) or at the text's end (review pass 7); every `*`, and
 * a `_` but between two letters or digits (review pass 9). A `!` right before a link's or a footnote's `[` is escaped
 * where the line is joined (`flatten`, review pass 6), and so is a line's start a reader would read as a block
 * (`lineStarts`, review pass 9).
 */
function inline(nodes: Node[], ctx: Ctx): Seg[] {
  const out: Seg[] = [];
  for (const n of nodes) {
    if (n.kind === "text") {
      const s = withoutTextSelectors(decodeRefs(n.raw));
      if (SHOWN.test(s)) showsText = true;
      out.push({ t: "text", s: proseText(s) });
      continue;
    }
    out.push(...inlineEl(n, ctx));
  }
  return out;
}

/** One inline element of the whitelist, or a refusal. */
function inlineEl(el: El, ctx: Ctx): Seg[] {
  switch (el.tag) {
    case "strong":
    case "b":
      return wrap(el, "**", ctx);
    case "em":
    case "i":
      return wrap(el, "*", ctx);
    case "del":
    case "s":
    case "strike":
      // One inside another is drawn as one line through the text, and written so (review pass 6): `~~~~` at a line's
      // start would read as a fence.
      if (ctx.strike) {
        checkAttrs(el);
        return inline(el.children, ctx);
      }
      return wrap(el, "~~", { ...ctx, strike: true });
    case "code":
      return codeEl(el);
    case "tt": {
      // A commit link's short id (GitHub's `<tt>`), shown as the full id the link names; a range's `a...b`, as both;
      // as the page shows it where the link's address holds no full id (`v2.3.0...v2.4.0`, a short id). Outside a
      // commit link, a typed `<tt>` is code (review pass 3).
      if (ctx.commit === undefined) return codeEl(el);
      checkAttrs(el);
      const shown = plainText(el, []);
      if (SHOWN.test(shown)) showsText = true;
      // Its text as prose (review pass 8), escaped as all prose is (`proseText`), so no `[`, `]`, backtick, `&` or `<`
      // in a ref's name reads as a link, a code span or a character reference. Review passes 5 and 6 refused a bracket
      // or a backtick in it instead, written raw, and let an `&` through.
      if (ctx.commit.length === 0) return [{ t: "text", s: proseText(shown) }];
      const shorts = shown.split("...");
      if (shorts.length !== ctx.commit.length || shorts.some((s, i) => !/^[0-9a-f]{7,40}$/.test(s) || !ctx.commit![i].startsWith(s))) refuse(`a commit link whose text isn't its commit, ${UNSEEN}`);
      return [markSeg(ctx.commit.join("..."), shown)];
    }
    case "a":
      return link(el, ctx);
    case "sup":
      return script(el, ctx);
    case "sub":
      return script(el, ctx);
    case "span":
    case "kbd":
    case "ins":
    case "mark":
    case "g-emoji":
      checkAttrs(el);
      return inline(el.children, ctx);
    case "img":
      // An image holds nothing and is always its marker, so any style or class on it passes (GitHub's upload carries
      // both, review pass 1); `hidden` and `popover` are refused on it as anywhere. The bound reads it as a column of
      // white space (review pass 3): it may draw nothing, so it never splits a run.
      checkAttrs(el, { style: () => true, classes: classes(el) });
      return [markSeg(IMAGE_MARKER, " ")];
    case "input":
      checkAttrs(el);
      if (!ctx.task || (attr(el, "type") ?? "").toLowerCase() !== "checkbox") refuse(`an \`<input>\` outside a task list's item, ${UNREAD}`);
      return [{ t: "raw", s: el.attrs.has("checked") ? "[x]" : "[ ]" }];
    case "br":
      checkAttrs(el);
      // Inside a `<sup>` or a `<sub>`, outside a table's cell, an inline `<br>` (review pass 10): a line break would
      // leave the marker alone on a line, which a reader takes for raw HTML that runs to a blank line (a comment in it
      // hides its text, and Markdown in it reads as written). A cell's lines are joined by `<br>` anyway.
      return [ctx.script && !ctx.cell ? markSeg("<br>") : { t: "br" }];
    default:
      if (BLOCK.has(el.tag)) return refuse(`HTML the runner couldn't read whole (${tagName(el.tag)} inside a line), ${UNREAD}`);
      return refuse(unlisted(el));
  }
}

/** Why an element off the whitelist refuses the item: the ones GitHub draws or hides by name, the rest as unread. */
function unlisted(el: El): string {
  if (el.tag === "math-renderer") return `math GitHub draws from its source (a \`math-renderer\`), ${UNSEEN}`;
  if (el.tag === "ruby" || el.tag === "rt" || el.tag === "rp") return `a ruby annotation (${tagName(el.tag)}), whose parts the page may show or hide, ${UNSEEN}`;
  if (el.tag === "svg") return `a drawing (\`<svg>\`) outside an alert's title, ${UNSEEN}`;
  return `an element the runner doesn't read (${tagName(el.tag)}), ${UNREAD}`;
}

// ── Blocks ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A block's lines with a prefix on the first and an indent on the rest, blank lines left blank. */
function indent(text: string, first: string, rest: string): string {
  return text
    .split("\n")
    .map((l, i) => (l === "" ? "" : (i === 0 ? first : rest) + l))
    .join("\n");
}

/** A quote's lines, each behind `> ` (`>` alone on a blank one). */
const quote = (text: string): string => text.split("\n").map((l) => (l === "" ? ">" : `> ${l}`)).join("\n");

/** A fence longer than any run of backticks in the code, and at least three. */
const fenceFor = (code: string): string => "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));

/**
 * The list a text ends with, at the level a block is written at (review pass 9): its marker's character, a bullet's `-`
 * or `*`, or a number's `.` or `)`; none where the text ends with anything else. `before` is the text's before the
 * block, given to it, and `after` the block's own text's, which it sets: a list (`list`), or a wrapper whose blocks
 * are written at its own level (a plain `div`, GitHub's table wrapper, an open `details`), through `blocks`.
 */
type Edge = { before?: string; after?: string };

/**
 * Children as blocks: each run of inline content between blocks is one paragraph, a blank one left out. `edge` carries
 * the list the text before ends with in, and the one the blocks' text ends with out, so a list right after another of
 * its kind takes the other marker (`list`); an empty block leaves it as it was. `kinds`, where given, takes each
 * block's kind: `p` for a paragraph, else its element's name (`list`).
 */
function blocks(nodes: Node[], ctx: Ctx, lang?: string, edge: Edge = {}, kinds: string[] = []): string[] {
  const out: string[] = [];
  let last = edge.before;
  let run: Node[] = [];
  const flush = (): void => {
    const s = flatten(inline(run, ctx));
    if (s !== "") {
      out.push(s);
      kinds.push("p");
      last = undefined;
    }
    run = [];
  };
  for (const n of nodes) {
    if (n.kind === "el" && BLOCK.has(n.tag)) {
      flush();
      const e: Edge = { before: last };
      const b = block(n, ctx, lang, e);
      if (b !== "") {
        out.push(b);
        kinds.push(n.tag);
        last = e.after;
      }
    } else run.push(n);
  }
  flush();
  edge.after = last;
  return out;
}

/** One block of the whitelist as the model's text, or "" for one that shows nothing; `edge` as `blocks` reads it. */
function block(el: El, ctx: Ctx, lang?: string, edge: Edge = {}): string {
  switch (el.tag) {
    case "p":
      checkAttrs(el);
      return flatten(inline(el.children, ctx));
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      checkAttrs(el);
      // A run of `#` ending the text after white space, or alone, is escaped (review pass 9): a reader takes it for
      // the heading's closing sequence and drops it (`## x #` reads as `x`).
      const s = flatten(inline(el.children, ctx)).replace(/(^|[ \t])#(#*[ \t]*)$/, (_, before: string, rest: string) => `${before}${escaped("#")}${rest}`);
      // The page draws the heading larger, not its `#`s (review pass 3).
      return s === "" ? "" : `${mark(`${"#".repeat(Number(el.tag[1]))} `)}${s}`;
    }
    case "hr":
      checkAttrs(el);
      return "---";
    case "blockquote": {
      checkAttrs(el);
      const body = blocks(el.children, ctx).join("\n\n");
      return body === "" ? "" : quote(body);
    }
    case "ul":
    case "ol":
      return list(el, ctx, edge);
    case "pre":
      return codeBlock(el, lang);
    case "table":
      return table(el, ctx);
    case "markdown-accessiblity-table":
      // GitHub's own wrapper of a table (its spelling).
      checkAttrs(el);
      return blocks(onlyElements(el), ctx, undefined, edge).join("\n\n");
    case "details":
      return details(el, ctx, edge);
    case "section":
      return section(el, ctx);
    default:
      return div(el, ctx, edge);
  }
}

/**
 * A `div`: a suggestion (`js-suggested-changes-blob`), an alert (`markdown-alert`), the wrapper of a highlighted code
 * block (`highlight`, its `highlight-source-<lang>` the fence's language, none where it isn't plain, review pass 2),
 * or a plain wrapper of blocks. A wrapper naming two languages refuses the item.
 */
function div(el: El, ctx: Ctx, edge: Edge): string {
  const cls = classes(el);
  if (cls.includes("js-suggested-changes-blob")) return suggestionBlob(el);
  if (cls.includes("markdown-alert")) return alert(el, ctx);
  checkAttrs(el);
  if (cls.includes("highlight")) {
    const langs = cls.map((c) => /^highlight-(?:source|text)-(.+)$/.exec(c)?.[1]).filter((l): l is string => l !== undefined);
    if (langs.length > 1) refuse(`a code block GitHub marks with two languages, ${UNREAD}`);
    return blocks(el.children, ctx, langs.length === 1 && PLAIN_LANG.test(langs[0]) ? langs[0] : undefined, edge).join("\n\n");
  }
  return blocks(el.children, ctx, undefined, edge).join("\n\n");
}

/** A fence's language GitHub draws in the browser from its source (a diagram, a map, a model, math): refused by name. */
const DRAWN_LANGS = new Set(["mermaid", "geojson", "topojson", "stl", "math"]);
/** A plain language name, as a `<pre lang>` may carry one into the fence. */
const PLAIN_LANG = /^[A-Za-z0-9_+.#-]{1,40}$/;

/**
 * A code block: fenced, its language from the highlighting wrapper's class, its text exactly as GitHub gives it (one
 * line break after `<pre>`, which HTML drops, dropped too). A `<pre lang="suggestion">` is a suggestion as the Markdown
 * API gives it. GitHub gives any other `lang` to a fence in a language it doesn't highlight (```` ```text ````,
 * ```` ```foo ````), carried as the fence's language when it is plain (letters, digits, `_`, `+`, `.`, `#`, `-`:
 * `c#`, `foo.bar`); one that isn't plain (```` ```{r} ````, review pass 2) is a fence with no language, as GitHub shows
 * plain code. One it draws from its source (`DRAWN_LANGS`, by exact name in any case, white space around it trimmed)
 * refuses the item. GitHub wraps a block it draws in a `section` the walk refuses too, so the name is a second guard,
 * not the first. A diff's line (```` ```diff ````, or a `<pre lang>` of `diff` or `patch`: GitHub highlights
 * ```` ```patch ```` and a typed `<pre lang="patch">` as `highlight-source-diff`, review pass 4's probe) starting with
 * `-` or `+` is bounded with that marker as a column of white space, as a suggestion's line is (review passes 3 and
 * 4): the marker is the first column of the line's indentation toward the 80, and its tabs keep their stops. A line
 * starting with a space is bounded as it is, which is the same.
 */
function codeBlock(el: El, lang?: string): string {
  checkAttrs(el);
  const given = attr(el, "lang");
  if (given !== undefined && DRAWN_LANGS.has(given.trim().toLowerCase())) refuse(`a code block GitHub marks with a language it draws from its source (\`<pre lang="${/^[A-Za-z0-9_+.#-]{1,30}$/.test(given) ? given : "…"}">\`), ${UNSEEN}`);
  const named = given !== undefined && given !== "suggestion" && PLAIN_LANG.test(given) ? given : undefined;
  let code = codeText(el);
  if (el.children[0]?.kind === "text" && el.children[0].raw.startsWith("\n")) code = code.slice(1);
  codeSelector(code);
  const lines = code.replace(/\n$/, "").split("\n");
  if (given === "suggestion") return suggestion(code === "" ? [] : lines.map((l) => `+${l}`));
  const diff = /^(?:diff|patch)$/i.test(lang ?? named ?? "");
  for (const l of lines) offScreen(diff && /^[-+]/.test(l) ? ` ${l.slice(1)}` : l, "a code line");
  if (SHOWN.test(code)) showsText = true;
  const fence = fenceFor(code);
  return `${fence}${lang ?? named ?? ""}\n${lines.join("\n")}\n${fence}`;
}

/**
 * A suggestion as the model reads it: a line saying so, then its lines in a `diff` fence, `-` before each old and `+`
 * before each new. Each line is bounded with its `-` or `+` as a column of white space (review pass 4: left out, it
 * moved the tabs' stops by one), the first column of its indentation. The page shows a suggestion as text, its header
 * among it, though it deletes a line alone.
 */
function suggestion(lines: string[]): string {
  for (const l of lines) offScreen(` ${l.slice(1)}`, "a suggestion's line");
  showsText = true;
  const fence = fenceFor(lines.join("\n"));
  return ["Suggested change:", `${fence}diff`, ...lines, fence].join("\n");
}

/** The wrapper of a suggestion's lines, exactly as GitHub styles it. */
const BLOB_STYLE = "margin: 0; border: none; overflow-y: visible; overflow-x: auto;";

/**
 * A suggestion on a line as GitHub renders it in `bodyHTML`: a header saying "Suggested change", a wrapper (GitHub's
 * style, exactly), a table of rows, each an empty line-number gutter (`blob-num`, its `blob-num-hidden` allowed, that
 * class alone of the hiding ones, review pass 2) and a cell of a deleted or an added line (`blob-code-deletion`,
 * `blob-code-addition`, no hiding class allowed), and an empty `js-apply-changes`. Their `blob-…` classes are the
 * suggestion's own, not a permalink's. Anything else in it refuses the item, as does a cell that is neither, or that
 * holds a line break.
 */
function suggestionBlob(el: El): string {
  checkAttrs(el, { classes: ["js-check-hidden-unicode"] });
  let header = false;
  const lines: string[] = [];
  for (const part of onlyElements(el)) {
    if (part.tag !== "div") refuse(`${tagName(part.tag)} in a suggestion, ${UNREAD}`);
    const cls = classes(part);
    if (cls.includes("blob-wrapper")) {
      checkAttrs(part, { style: (v) => v === BLOB_STYLE, classes: ["blob-wrapper"] });
      for (const table of onlyElements(part)) {
        if (table.tag !== "table") refuse(`${tagName(table.tag)} in a suggestion, ${UNREAD}`);
        checkAttrs(table);
        for (const body of onlyElements(table)) {
          if (body.tag !== "tbody") refuse(`${tagName(body.tag)} in a suggestion, ${UNREAD}`);
          checkAttrs(body);
          for (const tr of onlyElements(body)) {
            if (tr.tag !== "tr") refuse(`${tagName(tr.tag)} in a suggestion, ${UNREAD}`);
            checkAttrs(tr);
            const cells = onlyElements(tr);
            if (cells.length !== 2 || cells.some((c) => c.tag !== "td")) refuse(`a suggestion's row of another shape, ${UNREAD}`);
            const [gutter, cell] = cells;
            const gutterCls = classes(gutter);
            if (!gutterCls.includes("blob-num") || gutter.children.length !== 0) refuse(`a suggestion's gutter holding text, ${UNSEEN}`);
            checkAttrs(gutter, { classes: ["blob-num-hidden"], lines: true });
            const cellCls = classes(cell);
            const del = cellCls.includes("blob-code-deletion");
            const add = cellCls.includes("blob-code-addition");
            if (del === add || !cellCls.includes("blob-code-inner")) refuse(`a suggestion's line that is neither deleted nor added, ${UNREAD}`);
            checkAttrs(cell, { lines: true });
            const code = codeText(cell);
            if (/[\n\r]/.test(code)) refuse(`a suggestion's line holding a line break, ${UNREAD}`);
            codeSelector(code);
            lines.push(`${del ? "-" : "+"}${code}`);
          }
        }
      }
    } else if (cls.includes("js-apply-changes")) {
      checkAttrs(part);
      if (part.children.length !== 0) refuse(`a suggestion's apply button holding content, ${UNSEEN}`);
    } else {
      checkAttrs(part);
      if (header || plainText(part, ["div"]) !== "Suggested change") refuse(`a suggestion whose header isn't GitHub's, ${UNREAD}`);
      header = true;
    }
  }
  if (!header) refuse(`a suggestion with no header, ${UNREAD}`);
  return suggestion(lines);
}

/** The kinds of alert GitHub draws. */
const ALERTS = ["note", "tip", "important", "warning", "caution"];

/**
 * An alert (`> [!WARNING]`): its kind from its class, its title GitHub's (an octicon, which carries no text, and the
 * kind's name), then its body, quoted.
 */
function alert(el: El, ctx: Ctx): string {
  checkAttrs(el);
  const kind = classes(el).map((c) => /^markdown-alert-(.+)$/.exec(c)?.[1]).find((k) => k !== undefined);
  if (kind === undefined || !ALERTS.includes(kind)) refuse(`an alert of a kind GitHub doesn't draw, ${UNREAD}`);
  const [title, ...rest] = el.children.filter((c) => c.kind === "el" || /[^ \t\n\f\r]/.test(decodeRefs(c.raw)));
  if (title?.kind !== "el" || title.tag !== "p" || !classes(title).includes("markdown-alert-title")) return refuse(`an alert with no title of GitHub's, ${UNREAD}`);
  checkAttrs(title);
  let said = "";
  for (const c of title.children) {
    if (c.kind === "text") said += decodeRefs(c.raw);
    else if (c.tag === "svg") octicon(c);
    else refuse(`${tagName(c.tag)} in an alert's title, ${UNREAD}`);
  }
  if (said.trim().toLowerCase() !== kind) refuse(`an alert whose title isn't its kind, ${UNSEEN}`);
  const body = blocks(rest, ctx).join("\n\n");
  return quote(body === "" ? `[!${kind!.toUpperCase()}]` : `[!${kind!.toUpperCase()}]\n${body}`);
}

/** An alert's octicon: an `<svg>` of empty `<path>`s, no text. */
function octicon(svg: El): void {
  checkAttrs(svg);
  for (const p of onlyElements(svg)) {
    if (p.tag !== "path" || p.children.length !== 0) refuse(`a drawing holding more than its paths, ${UNSEEN}`);
    checkAttrs(p);
  }
}

/**
 * A list: `- ` or `1. ` (from its `start`) before each item, an item's later lines indented under its first. A list
 * right after another of its kind, at its level (`edge`, review pass 9), takes the other marker, `* ` or `1) `, and the
 * next the first again: a reader reads two lists of one marker, blank lines between, as one list (loose), and starts
 * a new list where the bullet's character or the number's delimiter changes.
 *
 * A tight item's blocks are apart by a blank line (review pass 10), but a paragraph and a list after it (or a wrapper
 * starting with one) that a reader lets interrupt a paragraph (bullets, or numbers from 1, its first item not empty,
 * read from the list's text), which keep one line break. Else a reader takes a rule under a line for a setext heading
 * (`a` then `---`), an empty item's `-` too, a paragraph after a list, a quote or a table for the last item's, the
 * quote's or a row, and numbers from 3 for the paragraph's text. The blank line loosens the list, which changes only
 * its spacing on the page.
 */
function list(el: El, ctx: Ctx, edge: Edge): string {
  checkAttrs(el);
  const ordered = el.tag === "ol";
  const start = attr(el, "start");
  if (start !== undefined && (!ordered || !/^[0-9]{1,9}$/.test(start))) refuse(`a list whose start isn't a number, ${UNREAD}`);
  let n = start === undefined ? 1 : Number(start);
  const sign = ordered ? (edge.before === "." ? ")" : ".") : edge.before === "-" ? "*" : "-";
  edge.after = sign;
  const items = onlyElements(el);
  const loose = items.some((li) => li.children.some((c) => c.kind === "el" && c.tag === "p"));
  const out: string[] = [];
  for (const li of items) {
    if (li.tag !== "li") refuse(`${tagName(li.tag)} directly inside a list, ${UNREAD}`);
    checkAttrs(li);
    const marker = ordered ? `${n++}${sign} ` : `${sign} `;
    const kinds: string[] = [];
    const parts = blocks(li.children, { ...ctx, task: classes(li).includes("task-list-item") }, undefined, {}, kinds);
    const tight = (i: number): boolean => kinds[i - 1] === "p" && /^(?:[-*]|1[.)]) \S/.test(parts[i]);
    const body = parts.map((b, i) => (i === 0 ? b : `${!loose && tight(i) ? "\n" : "\n\n"}${b}`)).join("");
    out.push(indent(body === "" ? "" : body, marker, " ".repeat(marker.length)) || marker.trimEnd());
  }
  return out.join(loose ? "\n\n" : "\n");
}

/**
 * A cell's content on its row, from its text with its markers: every `|` in it written `\|`, so a pipe the cell holds
 * is never read as the row's next cell (GitHub's Markdown escapes a pipe in a cell so, inside a code span and a link's
 * target too); its lines joined by `<br>`, so a line in it is never read as the table's next row (review pass 1).
 * GitHub's table reads `\|` as `|` before anything else, and takes the one `\` right before a `|` alone, so one `\` is
 * all a pipe needs, in code too (review pass 6: a second, before a `\` in code, showed in the code); prose's own `\`
 * is escaped already (`proseText`).
 */
const cellText = (text: string): string => modelOf(text).replaceAll("|", "\\|").replaceAll("\n", "<br>");

/**
 * Why an `align` on a row, a table's head or body, or a paragraph in a cell refuses the item (review pass 5): it
 * aligns the cells' lines as a cell's own does, and GitHub's Markdown puts one on a cell alone.
 */
const ALIGNED_PART = (el: El): string => `an \`align\` on ${tagName(el.tag)}, which moves a table's text where the runner doesn't lay it out, ${UNREAD}`;

/**
 * Why a `dir` on a table, its head or body, or a row refuses the item (review pass 6): right to left, the page lays
 * the table's columns out in reverse, and GitHub's Markdown puts no `dir` there.
 */
const DIRECTED_PART = (el: El): string => `a \`dir\` on ${tagName(el.tag)}, which can lay a table's columns out in reverse, ${UNREAD}`;

/**
 * A table: a `| a | b |` line for each row, a `| --- |` line after the head's rows, each cell's content on its row
 * (`cellText`). A table that may hold text out of view, laid out as the page lays it, is refused (the maintainer's call
 * 3, review passes 4 to 8: `tableGrid`). A head that isn't the table's first part, or a second head, is refused: the
 * page draws a head on top, wherever the HTML puts it (review pass 1). A block in a cell but a paragraph (review pass
 * 5) is refused: GitHub's Markdown puts none there (its pipe tables hold a line of inline content), only typed HTML
 * does, and the grid doesn't lay one out (an `<hr>`, which may draw nothing there, would count as three columns of
 * text, `---`). A table inside a cell, a list, a code block, a quote, an alert and a suggestion are among them.
 *
 * A cell's line sits in its column (review passes 5 and 6) where its cell's `align` puts it (`left`, `center` or
 * `right`, read exactly in any ASCII case and never trimmed, as a browser reads it, review pass 8: `alignValue`; any
 * other value refused, `" right"` among them, which a browser ignores); where the cell has none, a head's cell (`th`)
 * centred, as a browser centres one and GitHub's styles leave it, and a body's cell at the start of its line's
 * direction: left, or right where the line's paragraph, or the cell, has `dir="auto"` and a right-to-left first strong
 * character (`dirOf`). An `align` on a row, a table's head or body, or a paragraph in a cell is refused
 * (`ALIGNED_PART`), and so is a `dir` on a table, its head or body, or a row (`DIRECTED_PART`), and a table the page
 * lays out right to left by an enclosing `dir="auto"`: either reverses its columns, which the model's rows can't show.
 *
 * A row after the head with more cells than the head's, any past the head's holding text, is refused (review pass 9):
 * a reader drops the cells past the head's, text the page shows (GitHub's Markdown never writes one; typed HTML can),
 * where a row of fewer is padded with empty cells, as the page shows it. Empty cells past the head's pass (review pass
 * 10): a reader drops them, and they show nothing (GitHub's Markdown API, 2026-12-22, kept `a` of `| a |  |  |` under a
 * head of one). A head of more than one row is refused (review pass 10): a reader reads only the last line before the
 * delimiter row as the head, and the rows before it as a paragraph. A table with no head is pipe lines a reader takes
 * for a paragraph, every cell kept, but where a row's cells hold only `-`, `:` and spaces, one a `-` at least: a reader
 * takes it for a delimiter row under the row before, which it makes a head, and drops it (GitHub's reader takes `:--`
 * alone so), so each such cell's first `-` or `:` is escaped. Its first line carries, for the read-back guard alone
 * (`GUARD_OPEN`), a delimiter row of its widest row's cells and the empty cells that pad it to that width, so the
 * guard reads the walk's own rows as a table's.
 */
function table(el: El, ctx: Ctx): string {
  checkAttrs(el);
  if (el.attrs.has("dir")) refuse(DIRECTED_PART(el));
  if (dirOf(el) === "rtl") refuse(`a table the page lays out right to left (inside a \`dir="auto"\` whose first strong character is right to left), which reverses its columns, ${UNREAD}`);
  const lines: string[] = [];
  const grid: GridLine[][][] = [];
  /** The head's cells, once its `---` line is written; none in a table with no head. */
  let head: number | undefined;
  const rows = (tr: El): void => {
    if (tr.tag !== "tr") refuse(`${tagName(tr.tag)} directly inside a table's part, ${UNREAD}`);
    checkAttrs(tr);
    if (tr.attrs.has("align")) refuse(ALIGNED_PART(tr));
    if (tr.attrs.has("dir")) refuse(DIRECTED_PART(tr));
    const cells = onlyElements(tr).map((cell) => {
      if (cell.tag !== "td" && cell.tag !== "th") refuse(`${tagName(cell.tag)} directly inside a table's row, ${UNREAD}`);
      checkAttrs(cell);
      const raw = attr(cell, "align");
      const given = raw === undefined ? undefined : alignValue(raw);
      if (raw !== undefined && given === undefined) refuse(`a cell aligned by an \`align\` the runner doesn't lay out, ${UNREAD}`);
      const alignOf = (rtl: boolean): Align => given ?? (cell.tag === "th" ? "center" : rtl ? "right" : "left");
      // The cell's paragraphs, each with its own direction, and its inline content between them with the cell's.
      const parts: { text: string; rtl: boolean }[] = [];
      let run: Node[] = [];
      const inCell: Ctx = { ...ctx, cell: true };
      const flush = (): void => {
        const s = flatten(inline(run, inCell), false);
        if (s !== "") parts.push({ text: s, rtl: dirOf(cell) === "rtl" });
        run = [];
      };
      for (const c of cell.children) {
        if (c.kind === "el" && c.tag !== "p" && BLOCK.has(c.tag)) refuse(`a block (${tagName(c.tag)}) inside a table's cell, which the runner doesn't lay out, ${UNREAD}`);
        if (c.kind !== "el" || c.tag !== "p") {
          run.push(c);
          continue;
        }
        flush();
        checkAttrs(c);
        if (c.attrs.has("align")) refuse(ALIGNED_PART(c));
        const s = flatten(inline(c.children, inCell), false);
        if (s !== "") parts.push({ text: s, rtl: dirOf(c) === "rtl" });
      }
      flush();
      const shown = parts.length ? parts : [{ text: "", rtl: dirOf(cell) === "rtl" }];
      return { text: parts.map((p) => p.text).join("\n"), lines: shown.flatMap(({ text, rtl }) => shownOf(text).split("\n").map((line) => ({ text: line, rtl, align: alignOf(rtl) }))) };
    });
    if (head !== undefined && cells.slice(head).some((c) => c.text !== "")) refuse(`a table's row with more cells than its head, which the model's text can't carry: a reader drops the cells past the head's, ${UNSEEN}`);
    grid.push(cells.map((c) => c.lines));
    const texts = cells.map((c) => c.text);
    const delimiter = head === undefined && texts.some((t) => t.includes("-")) && texts.every((t) => /^[-: ]*$/.test(t));
    lines.push(`| ${texts.map((t) => cellText(delimiter ? t.replace(/[-:]/, escaped) : t)).join(" | ")} |`);
  };
  onlyElements(el).forEach((part, i) => {
    // A second head is never the first part either.
    if (part.tag === "thead" && i !== 0) refuse(`a table whose head isn't its first part, or with two heads, which the page draws in another order, ${UNREAD}`);
    if (part.tag === "tr") return rows(part);
    if (part.tag !== "thead" && part.tag !== "tbody") refuse(`${tagName(part.tag)} directly inside a table, ${UNREAD}`);
    checkAttrs(part);
    if (part.attrs.has("align")) refuse(ALIGNED_PART(part));
    if (part.attrs.has("dir")) refuse(DIRECTED_PART(part));
    const trs = onlyElements(part);
    if (part.tag === "thead" && trs.length > 1) refuse(`a table's head of more than one row, which the model's rows can't show: a reader takes the rows before its last for a paragraph, ${UNREAD}`);
    for (const tr of trs) rows(tr);
    if (part.tag === "thead" && trs.length) {
      head = onlyElements(trs[trs.length - 1]).length;
      lines.push(`| ${Array<string>(head).fill("---").join(" | ")} |`);
    }
  });
  tableGrid(grid);
  if (head === undefined && lines.length) {
    const widest = Math.max(...grid.map((r) => r.length));
    lines[0] += `${GUARD_OPEN}${"  |".repeat(widest - grid[0].length)}\n| ${Array<string>(widest).fill("---").join(" | ")} |${GUARD_CLOSE}`;
  }
  return lines.join("\n");
}

/**
 * An open `details`: its summary as a line, then its body. A heading or a paragraph in the summary (GitHub's HTML
 * for a Markdown heading written there, `<summary><h3>T</h3></summary>`, review pass 2, and for text between blank
 * lines there, `<summary><p>T</p></summary>`, review pass 3) is its text on that line, a space after it; any other
 * block there, a list say, refuses the item. A closed one refuses the item: the page hides its body.
 */
function details(el: El, ctx: Ctx, edge: Edge): string {
  checkAttrs(el);
  if (!el.attrs.has("open")) refuse(`a closed \`<details>\`, whose body the page hides until it is opened, ${UNSEEN}`);
  const parts: string[] = [];
  let rest = el.children;
  const first = el.children.findIndex((c) => c.kind === "el" || /[^ \t\n\f\r]/.test(decodeRefs(c.raw)));
  const head = el.children[first];
  if (head?.kind === "el" && head.tag === "summary") {
    checkAttrs(head);
    const line = head.children.flatMap((c): Node[] => {
      if (c.kind !== "el" || !BLOCK.has(c.tag)) return [c];
      if (c.tag !== "p" && !/^h[1-6]$/.test(c.tag)) refuse(`${tagName(c.tag)} inside a \`<summary>\`, which the runner reads as one line, ${UNREAD}`);
      checkAttrs(c);
      return [...c.children, { kind: "text", raw: " " }];
    });
    const s = flatten(inline(line, ctx));
    if (s !== "") parts.push(s);
    rest = el.children.slice(first + 1);
  }
  if (rest.some((c) => c.kind === "el" && c.tag === "summary")) refuse(`a \`<summary>\` that isn't its \`<details>\`' first, ${UNREAD}`);
  // Its body follows its summary's line, or, with none, the text before it (`edge`).
  const body: Edge = { before: parts.length ? undefined : edge.before };
  parts.push(...blocks(rest, ctx, undefined, body));
  edge.after = body.after;
  return parts.join("\n\n");
}

/**
 * A `section`: GitHub's footnotes (`data-footnotes`), each `[^n]: text`, its hidden label dropped, a `start` on its
 * list refused. Any other refuses the item, one GitHub enriches in the browser (a Mermaid diagram, a map, a model) by
 * its type.
 */
function section(el: El, ctx: Ctx): string {
  if (!el.attrs.has("data-footnotes")) {
    const type = attr(el, "data-type");
    const what = type !== undefined && /^[a-z0-9_-]{1,20}$/.test(type) ? `a \`${type}\` block` : "a block";
    if (type !== undefined || classes(el).includes("js-render-needs-enrichment")) refuse(`${what} GitHub draws in the browser from its source (a \`<section>\` it enriches), ${UNSEEN}`);
    refuse(`an element the runner doesn't read (\`<section>\`), ${UNREAD}`);
  }
  checkAttrs(el);
  const out: string[] = [];
  let first = true;
  for (const part of onlyElements(el)) {
    const isLabel = first && part.tag === "h2" && attr(part, "id") === "footnote-label";
    first = false;
    if (isLabel) {
      // GitHub's own label for screen readers, hidden on the page: dropped, never carried.
      checkAttrs(part, { classes: ["sr-only"] });
      if (plainText(part, []) !== "Footnotes") refuse(`a footnotes label that isn't GitHub's, ${UNSEEN}`);
      continue;
    }
    if (part.tag !== "ol") refuse(`${tagName(part.tag)} in the footnotes, ${UNREAD}`);
    checkAttrs(part);
    // The notes are numbered as `[^n]` from 1 (review pass 2): a `start` would number the page's otherwise.
    if (part.attrs.has("start")) refuse(`footnotes numbered by their HTML (a \`start\` on their \`<ol>\`), ${UNREAD}`);
    onlyElements(part).forEach((li, i) => {
      if (li.tag !== "li") refuse(`${tagName(li.tag)} directly inside the footnotes, ${UNREAD}`);
      checkAttrs(li);
      const marker = `[^${i + 1}]: `;
      out.push(indent(blocks(li.children, { ...ctx, footnote: true }).join("\n\n"), marker, "    ") || marker.trimEnd());
    });
  }
  return out.filter((s) => s !== "").join("\n");
}

// ── The walk ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The model's text of one feedback item's `bodyHTML`, or why it can't be carried (worded to follow "holds"). Line
 * breaks as HTML reads them (CR LF and CR as LF) first. The text then holds no text character's lone U+FE0F: one in
 * prose is taken out, one in code has refused the item, and one the walk couldn't place (split across elements)
 * refuses it. Whether the page shows any text in it is given beside it (`showsText`, review pass 4): an image's marker,
 * or a list's, a quote's, a table's, an emphasis's, around nothing else is none, and brief.ts `feedbackProblem` refuses
 * a text that shows none where the item's Markdown isn't empty (the maintainer's call 1, review pass 3). HTML nested
 * deeper than `MAX_DEPTH` is refused, and so is a text a reader of it would take for other Markdown than the page
 * shows (feedback-roundtrip.ts `readBackProblem`, review pass 10), or that the guard can't read back.
 */
export function feedbackText(html: string): FeedbackText {
  const r = walkAt(html, MAX_DEPTH);
  return r.ok ? { ok: true, text: r.text, showsText: r.showsText } : r;
}

/**
 * The walk, its depth cap given. A RangeError it hits (its stack, or a string past its limit) refuses the item too,
 * a backstop to the cap (review pass 2), worded for whatever ran out (review pass 3).
 */
function walkAt(html: string, maxDepth: number): FeedbackText & { read?: string } {
  try {
    // The tokenizer reads UTF-8, so it would turn a lone surrogate (which a string read from JSON can hold) into U+FFFD,
    // which shows: refused first, as feedbackProblem refuses one anywhere else (text.ts `hiddenIn`). The walk's own
    // markers (`mark`) rest on it.
    const lone = /\p{Cs}/u.exec(html);
    if (lone) refuse(`<U+${lone[0].charCodeAt(0).toString(16).toUpperCase()}> in its HTML, a lone surrogate, a character that doesn't show`);
    const read = html.replace(/\r\n?/g, "\n");
    const root = parse(read, maxDepth);
    showsText = false;
    const both = blocks(root.children, {}).join("\n\n");
    const text = modelOf(both.replace(GUARDED, ""));
    const s = textSelectorIn(text);
    if (s) refuse(`${s}, a text character's selector the runner couldn't place in prose or code, which may show nothing: the maintainer can drop it`);
    // The read-back guard (review pass 10): the text as the guard reads it, its marks kept, against the page.
    const guarded = modelOf(both.replace(GUARDED, "$1"));
    const differs = readBackProblem(read, guarded);
    if (differs) refuse(differs);
    return { ok: true, text, showsText, read: guarded };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    if (e instanceof RangeError) return { ok: false, reason: `HTML the runner couldn't read whole (its walk ran out of room), ${UNREAD}` };
    throw e;
  }
}

/**
 * For feedback-html-check.ts alone, never a caller's: the walk at a depth cap of the check's choosing, so the check
 * can reach the RangeError backstop that `MAX_DEPTH` keeps `feedbackText` from; its answer carries the text the
 * read-back guard read (`read`, its marks kept).
 */
export const forSelfCheck = { walkAt };
