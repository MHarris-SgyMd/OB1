/**
 * feedback-html.ts — the model's text of one piece of review feedback, built from GitHub's sanitised HTML (SMD-5327
 * PR 2b-2; docs/agent-runner.md, "Responding to review", "The brief", and "Decided by the maintainer, 2026-12-21").
 *
 * A rework round briefs a model with the maintainer's feedback on its draft PR. GraphQL's `bodyText` is the rendered
 * HTML's text nodes, so it holds what the page hides (a closed `<details>`, a ruby's `<rp>`, a diagram's source) and
 * loses what the page shows by markup (code, a commit's full id, a link's target, a task's state, a suggestion's lines).
 * So the round reads `bodyHTML` instead, and this module walks it by a whitelist: each element GitHub's Markdown gives
 * is rendered as the Markdown a model reads, and anything else, or anything that can hide text the page shows, refuses
 * the item with a reason. The walk is pure: no network, no file, no clock.
 *
 * The HTML is read with Bun's `HTMLRewriter` (lol-html), a streaming tokenizer, not a tree builder: it reports an
 * element that is never closed with no end tag, and an implicit close under the closer's name (a `<td>` closed by
 * `</table>` ends as `table`). So the walk keeps its own stack and refuses HTML whose end tags don't close what they
 * open, or that is left open at its end. Text and attribute values come raw: the character references are decoded
 * here, a short list of them, and any other refuses the item.
 */

import { textSelectorIn, withoutTextSelectors } from "./text.ts";

/** What stands in an image's place in the model's text (the maintainer's call 1, 2026-12-21): no alt, no address. */
export const IMAGE_MARKER = "[an image, not carried]";

/**
 * The fewest columns of white space, in a code line, a suggestion's line or a table's row, before more text on the
 * same line, that refuse the item (the maintainer's call 3, 2026-12-21): GitHub scrolls such a line sideways, so its
 * end can sit out of view. Any white space but a line break counts, a no-break space among it; a tab runs to the next
 * multiple of 8 columns from the line's start, and a wide character takes 2 (`columns`).
 */
export const OFF_SCREEN_RUN = 40;

/** The walk's answer: the model's text, or why the item can't be carried, worded to follow "holds". */
export type FeedbackText = { ok: true; text: string } | { ok: false; reason: string };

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
 * it, as does a self-closed element HTML reads as open (`<span/>`), a doctype, and an attribute given twice. Comments
 * are dropped: the page never shows one. A text node's chunks are joined before its references are read.
 */
function parse(html: string): El {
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
 * A raw text or attribute value with its character references read: the five GitHub escapes with, `&nbsp;`, and a
 * decimal or hexadecimal reference to a Unicode scalar value, each ended by `;`. Any other `&` refuses the item (a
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

/** The exceptions one element may take: a `style` value, and class tokens GitHub puts there that would read as hiding. */
type Allow = { style?: (value: string) => boolean; classes?: readonly string[] };

const attr = (el: El, name: string): string | undefined => {
  const v = el.attrs.get(name);
  return v === undefined ? undefined : decodeRefs(v);
};
const classes = (el: El): string[] => (attr(el, "class") ?? "").split(/[ \t\n\f\r]+/).filter((c) => c !== "");

/**
 * Refuses an element by an attribute that can hide the text the page shows (the maintainer's call 2): `hidden` and
 * `popover`, which hide it until shown; `style` anywhere but GitHub's own spots (`allow.style`); and a hiding class but
 * GitHub's own (`allow.classes`). A class of a file's lines (`blob-…`) outside a suggestion is a code snippet GitHub
 * embeds from a permalink, which the walk doesn't read. Every value is decoded first, so a reference in one refuses
 * as anywhere. No attribute reaches the model but those the walk reads (a link's `href`, a code block's language, a
 * task's `checked`, a list's `start`, `details`' `open`).
 *
 * Refused too, on any element, for changing what the page shows from what the model reads (review pass 1): a `dir`
 * but `auto` or `ltr`, which reorders the line; and a list's own numbering, a `type` on a list or an item, an item's
 * `value` and a list's `reversed`.
 */
function checkAttrs(el: El, allow: Allow = {}): void {
  for (const name of el.attrs.keys()) {
    const value = attr(el, name) ?? "";
    if (name === "hidden" || name === "popover") refuse(`text GitHub's HTML hides (a \`${name}\` attribute on ${tagName(el.tag)}), ${UNSEEN}`);
    if (name === "style" && !allow.style?.(value)) refuse(`a \`style\` on ${tagName(el.tag)}, which can hide text, ${UNSEEN}`);
    if (name === "dir" && !["auto", "ltr"].includes(value.trim().toLowerCase())) refuse(`a \`dir\` on ${tagName(el.tag)} that may reorder what the page shows, ${UNREAD}`);
    if (((name === "type" || name === "reversed") && (el.tag === "ol" || el.tag === "ul")) || ((name === "type" || name === "value") && el.tag === "li")) refuse(`a list's numbering set by its HTML (a \`${name}\` on ${tagName(el.tag)}), ${UNREAD}`);
  }
  for (const c of classes(el)) {
    if (allow.classes?.includes(c)) continue;
    if (hidingClass(c)) refuse(`${tagName(el.tag)} of a class that hides its text on the page (\`${/^[A-Za-z0-9_-]{1,40}$/.test(c) ? c : "…"}\`), ${UNSEEN}`);
    if (c.startsWith("blob-")) refuse(`a file's lines GitHub embeds from a permalink, which the runner doesn't read: the maintainer can quote the lines in a code block`);
  }
}

/** Refuses text where GitHub's HTML holds only elements and white space (inside a list, a table, a row, an image). */
function onlyElements(el: El): El[] {
  const out: El[] = [];
  for (const c of el.children) {
    if (c.kind === "el") out.push(c);
    else if (/[^ \t\n\f\r]/.test(decodeRefs(c.raw))) refuse(`text where GitHub's HTML holds none (inside ${tagName(el.tag)}), ${UNREAD}`);
  }
  return out;
}

// ── Inline content ───────────────────────────────────────────────────────────────────────────────────────────────────

/** A piece of a line: prose (its white space collapsed), text kept as it is (code, a marker), or a line break. */
type Seg = { t: "text"; s: string } | { t: "raw"; s: string } | { t: "br" };

/** Where the walk is: inside a task's item, a commit link (its full id, or a range's two), or a footnote. */
type Ctx = { task?: boolean; commit?: string[]; footnote?: boolean };

/**
 * Segments as one line or a few: prose's runs of HTML white space become one space, none at a line's start, end or
 * beside a break; code and markers are kept as they are.
 */
function flatten(segs: Seg[]): string {
  let out = "";
  let space = true;
  for (const seg of segs) {
    if (seg.t === "br") {
      out = out.replace(/ +$/, "") + "\n";
      space = true;
    } else if (seg.t === "raw") {
      out += seg.s;
      space = false;
    } else {
      let s = seg.s.replace(/[ \t\n\f\r]+/g, " ");
      if (space) s = s.replace(/^ /, "");
      if (s === "") continue;
      out += s;
      space = s.endsWith(" ");
    }
  }
  return out.replace(/^[ \n]+|[ \n]+$/g, "");
}

/** Elements the walk reads as blocks; the rest of the whitelist is inline. */
const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "hr", "pre", "table", "markdown-accessiblity-table", "details", "section"]);

/** A code span: delimiters longer than any run of backticks inside, padded by a space where the code begins or ends with one. */
function codeSpan(code: string): string {
  if (code === "") return "";
  const run = Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const tick = "`".repeat(run + 1);
  const pad = code.startsWith("`") || code.endsWith("`") || (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") ? " " : "";
  return `${tick}${pad}${code}${pad}${tick}`;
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
 * Whether a character is East Asian Wide or Fullwidth, or shown as an emoji by default: 2 columns in a monospaced
 * line. A compact list of the ranges, U+303F (a half-width space) left out.
 */
const wide = (ch: string): boolean => {
  const cp = ch.codePointAt(0)!;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x3000 ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd) ||
    /\p{Emoji_Presentation}/u.test(ch)
  );
};

/**
 * The widest run of white space (any but a line break) a line holds before more text on it, in display columns: a
 * tab runs to the next multiple of 8 from the line's start, a wide character (`wide`) takes 2, any other 1. A run with
 * no text after it is not counted: nothing sits past it.
 */
function columns(line: string): number {
  let col = 0;
  let start = -1;
  let widest = 0;
  for (const ch of line) {
    const white = /[^\S\n\r]/.test(ch);
    if (white && start < 0) start = col;
    if (!white && start >= 0) {
      widest = Math.max(widest, col - start);
      start = -1;
    }
    col = ch === "\t" ? (Math.floor(col / 8) + 1) * 8 : col + (wide(ch) ? 2 : 1);
  }
  return widest;
}

/** Refuses a line with a run of OFF_SCREEN_RUN columns of white space before more text (the maintainer's call 3). */
function offScreen(line: string, what: string): void {
  if (columns(line) >= OFF_SCREEN_RUN) refuse(`${what} with a run of ${OFF_SCREEN_RUN} or more columns of white space before more text, which the page may scroll out of view, ${UNSEEN}`);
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

/** A link's target as the model reads it, or a refusal: only `http`, `https`, `mailto` and an address with no scheme. */
function hrefOf(el: El): string {
  const href = attr(el, "href") ?? "";
  // A browser drops tabs and line breaks from an address, and leading controls and spaces, before reading its scheme.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href.replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+/, ""));
  if (scheme && !["http", "https", "mailto"].includes(scheme[1].toLowerCase())) refuse(`a link to a \`${/^[A-Za-z][A-Za-z0-9+.-]{0,20}$/.test(scheme[1]) ? scheme[1].toLowerCase() : "…"}:\` address, which the runner doesn't carry`);
  return href;
}

/** A commit's address on GitHub, and its full id: a commit, or one of a PR's commits. */
const COMMIT_HREF = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:commit|pull\/[0-9]+\/commits)\/([0-9a-f]{40})(?:[#?].*)?$/;
/**
 * A range of commits on GitHub, and its two full ids: GitHub links `a...b` so (three dots alone: a probe of its
 * Markdown API, 2026-12-21, linked `a..b` as two commits).
 */
const COMPARE_HREF = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})(?:[#?].*)?$/;

/**
 * A link: `[text](href)`, or the address alone where the text is the address (an autolink). A link holding images
 * alone (GitHub wraps each image in a link to its copy) is the images' markers, its address dropped. A commit link
 * shows the full id where the page shows the short one, and a range's link both full ids. A footnote's reference is
 * `[^n]`; a footnote's way back is dropped, inside a footnote alone. A link with no `href` (an anchor) is its text.
 */
function link(el: El, ctx: Ctx): Seg[] {
  checkAttrs(el);
  if (el.attrs.has("data-footnote-ref")) {
    const n = plainText(el, []);
    if (!/^[0-9]{1,4}$/.test(n)) refuse(`a footnote's reference that isn't its number, ${UNREAD}`);
    return [{ t: "raw", s: `[^${n}]` }];
  }
  if (el.attrs.has("data-footnote-backref")) {
    if (!ctx.footnote || !/^↩(?:[0-9]{1,4})?$/.test(plainText(el, ["sup"]).replace(/ /g, ""))) refuse(`a footnote's way back holding more than its arrow, ${UNSEEN}`);
    return [];
  }
  if (!el.attrs.has("href")) return inline(el.children, ctx);
  const href = hrefOf(el);
  let commit: string[] | undefined;
  if (classes(el).includes("commit-link")) {
    const one = COMMIT_HREF.exec(href);
    const range = COMPARE_HREF.exec(href);
    commit = one ? [one[1]] : range ? [range[1], range[2]] : undefined;
  }
  const inner = inline(el.children, { ...ctx, commit });
  const text = flatten(inner);
  if (text.replaceAll(IMAGE_MARKER, "").trim() === "") return inner;
  if (text === href) return [{ t: "raw", s: href }];
  return [{ t: "raw", s: "[" }, ...inner, { t: "raw", s: `](${href})` }];
}

/** Emphasis: its markers around its content, none around nothing. */
function wrap(el: El, mark: string, ctx: Ctx): Seg[] {
  checkAttrs(el);
  const inner = inline(el.children, ctx);
  if (flatten(inner) === "") return inner;
  return [{ t: "raw", s: mark }, ...inner, { t: "raw", s: mark }];
}

/** Inline content as segments: prose has a text character's lone U+FE0F taken out (a shortcode's emoji among it). */
function inline(nodes: Node[], ctx: Ctx): Seg[] {
  const out: Seg[] = [];
  for (const n of nodes) {
    if (n.kind === "text") {
      out.push({ t: "text", s: withoutTextSelectors(decodeRefs(n.raw)) });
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
      return wrap(el, "~~", ctx);
    case "code": {
      checkAttrs(el);
      const code = codeText(el);
      codeSelector(code);
      return [{ t: "raw", s: codeSpan(code) }];
    }
    case "tt": {
      // A commit link's short id (GitHub's `<tt>`), shown as the full id the link names; a range's `a...b`, as both.
      checkAttrs(el);
      if (ctx.commit === undefined) refuse(`a \`<tt>\` outside a commit link, ${UNREAD}`);
      const shorts = plainText(el, []).split("...");
      if (shorts.length !== ctx.commit!.length || shorts.some((s, i) => !/^[0-9a-f]{7,40}$/.test(s) || !ctx.commit![i].startsWith(s))) refuse(`a commit link whose text isn't its commit, ${UNSEEN}`);
      return [{ t: "raw", s: ctx.commit!.join("...") }];
    }
    case "a":
      return link(el, ctx);
    case "span":
    case "sup":
    case "sub":
    case "kbd":
    case "ins":
    case "mark":
    case "g-emoji":
      checkAttrs(el);
      return inline(el.children, ctx);
    case "img":
      // An image holds nothing and is always its marker, so any style or class on it passes (GitHub's upload carries
      // both, review pass 1); `hidden` and `popover` are refused on it as anywhere.
      checkAttrs(el, { style: () => true, classes: classes(el) });
      return [{ t: "raw", s: IMAGE_MARKER }];
    case "input":
      checkAttrs(el);
      if (!ctx.task || (attr(el, "type") ?? "").toLowerCase() !== "checkbox") refuse(`an \`<input>\` outside a task list's item, ${UNREAD}`);
      return [{ t: "raw", s: el.attrs.has("checked") ? "[x]" : "[ ]" }];
    case "br":
      checkAttrs(el);
      return [{ t: "br" }];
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

/** Children as blocks: each run of inline content between blocks is one paragraph, a blank one left out. */
function blocks(nodes: Node[], ctx: Ctx, lang?: string): string[] {
  const out: string[] = [];
  let run: Node[] = [];
  const flush = (): void => {
    const s = flatten(inline(run, ctx));
    if (s !== "") out.push(s);
    run = [];
  };
  for (const n of nodes) {
    if (n.kind === "el" && BLOCK.has(n.tag)) {
      flush();
      const b = block(n, ctx, lang);
      if (b !== "") out.push(b);
    } else run.push(n);
  }
  flush();
  return out;
}

/** One block of the whitelist as the model's text, or "" for one that shows nothing. */
function block(el: El, ctx: Ctx, lang?: string): string {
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
      const s = flatten(inline(el.children, ctx));
      return s === "" ? "" : `${"#".repeat(Number(el.tag[1]))} ${s}`;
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
      return list(el, ctx);
    case "pre":
      return codeBlock(el, lang);
    case "table":
      return table(el, ctx);
    case "markdown-accessiblity-table":
      // GitHub's own wrapper of a table (its spelling).
      checkAttrs(el);
      return blocks(onlyElements(el), ctx).join("\n\n");
    case "details":
      return details(el, ctx);
    case "section":
      return section(el, ctx);
    default:
      return div(el, ctx);
  }
}

/**
 * A `div`: a suggestion (`js-suggested-changes-blob`), an alert (`markdown-alert`), the wrapper of a highlighted code
 * block (`highlight`, its `highlight-source-<lang>` the fence's language), or a plain wrapper of blocks.
 */
function div(el: El, ctx: Ctx): string {
  const cls = classes(el);
  if (cls.includes("js-suggested-changes-blob")) return suggestionBlob(el);
  if (cls.includes("markdown-alert")) return alert(el, ctx);
  checkAttrs(el);
  if (cls.includes("highlight")) {
    const langs = cls.map((c) => /^highlight-(?:source|text)-(.+)$/.exec(c)?.[1]).filter((l): l is string => l !== undefined);
    if (langs.length > 1 || (langs.length === 1 && !/^[a-z0-9_+.#-]{1,40}$/.test(langs[0]))) refuse(`a code block whose language isn't plain, ${UNREAD}`);
    return blocks(el.children, ctx, langs[0]).join("\n\n");
  }
  return blocks(el.children, ctx).join("\n\n");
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
 * `c#`, `foo.bar`); one it draws from its source (`DRAWN_LANGS`, by exact name in any case) or one that isn't plain
 * refuses the item. GitHub wraps a block it draws in a `section` the walk refuses too, so the name is a second guard,
 * not the first.
 */
function codeBlock(el: El, lang?: string): string {
  checkAttrs(el);
  const given = attr(el, "lang");
  if (given !== undefined && given !== "suggestion" && (!PLAIN_LANG.test(given) || DRAWN_LANGS.has(given.toLowerCase()))) refuse(`a code block GitHub marks with a language it may draw from its source, or one that isn't plain (\`<pre lang="${/^[A-Za-z0-9_+.#-]{1,30}$/.test(given) ? given : "…"}">\`), ${UNSEEN}`);
  let code = codeText(el);
  if (el.children[0]?.kind === "text" && el.children[0].raw.startsWith("\n")) code = code.slice(1);
  codeSelector(code);
  const lines = code.replace(/\n$/, "").split("\n");
  if (given === "suggestion") return suggestion(code === "" ? [] : lines.map((l) => `+${l}`));
  for (const l of lines) offScreen(l, "a code line");
  const fence = fenceFor(code);
  return `${fence}${lang ?? given ?? ""}\n${lines.join("\n")}\n${fence}`;
}

/** A suggestion as the model reads it: a line saying so, then its lines in a `diff` fence, `-` before each old and `+` before each new. */
function suggestion(lines: string[]): string {
  for (const l of lines) offScreen(l.slice(1), "a suggestion's line");
  const fence = fenceFor(lines.join("\n"));
  return ["Suggested change:", `${fence}diff`, ...lines, fence].join("\n");
}

/** The wrapper of a suggestion's lines, exactly as GitHub styles it. */
const BLOB_STYLE = "margin: 0; border: none; overflow-y: visible; overflow-x: auto;";

/**
 * A suggestion on a line as GitHub renders it in `bodyHTML`: a header saying "Suggested change", a wrapper (GitHub's
 * style, exactly), a table of rows, each an empty line-number gutter (`blob-num`, its `blob-num-hidden` allowed) and
 * a cell of a deleted or an added line (`blob-code-deletion`, `blob-code-addition`), and an empty `js-apply-changes`.
 * Anything else in it refuses the item, as does a cell that is neither, or that holds a line break.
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
            checkAttrs(gutter, { classes: gutterCls.filter((c) => c.startsWith("blob-num")) });
            const cellCls = classes(cell);
            const del = cellCls.includes("blob-code-deletion");
            const add = cellCls.includes("blob-code-addition");
            if (del === add || !cellCls.includes("blob-code-inner")) refuse(`a suggestion's line that is neither deleted nor added, ${UNREAD}`);
            checkAttrs(cell, { classes: cellCls.filter((c) => c.startsWith("blob-code")) });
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

/** A list: `- ` or `1. ` (from its `start`) before each item, an item's later lines indented under its first. */
function list(el: El, ctx: Ctx): string {
  checkAttrs(el);
  const ordered = el.tag === "ol";
  const start = attr(el, "start");
  if (start !== undefined && (!ordered || !/^[0-9]{1,9}$/.test(start))) refuse(`a list whose start isn't a number, ${UNREAD}`);
  let n = start === undefined ? 1 : Number(start);
  const items = onlyElements(el);
  const loose = items.some((li) => li.children.some((c) => c.kind === "el" && c.tag === "p"));
  const out: string[] = [];
  for (const li of items) {
    if (li.tag !== "li") refuse(`${tagName(li.tag)} directly inside a list, ${UNREAD}`);
    checkAttrs(li);
    const marker = ordered ? `${n++}. ` : "- ";
    const body = blocks(li.children, { ...ctx, task: classes(li).includes("task-list-item") }).join(loose ? "\n\n" : "\n");
    out.push(indent(body === "" ? "" : body, marker, " ".repeat(marker.length)) || marker.trimEnd());
  }
  return out.join(loose ? "\n\n" : "\n");
}

/**
 * A cell's content on its row: a `|` in it written `\|`, any backslashes right before it doubled, so a pipe the cell
 * holds is never read as the row's next cell (GitHub's Markdown escapes a pipe in a cell so, inside a code span too);
 * its lines joined by `<br>`, so a line in it is never read as the table's next row (review pass 1).
 */
const cellText = (text: string): string => text.replace(/(\\*)\|/g, (_, b: string) => `${b}${b}\\|`).replaceAll("\n", "<br>");

/**
 * A table: a `| a | b |` line for each row, a `| --- |` line after the head's rows, each cell's content on its row
 * (`cellText`). A row with a run of white space before more text is refused (the maintainer's call 3): a wide table
 * scrolls sideways. A head that isn't the table's first part, or a second head, is refused: the page draws a head on
 * top, wherever the HTML puts it (review pass 1).
 */
function table(el: El, ctx: Ctx): string {
  checkAttrs(el);
  const lines: string[] = [];
  const rows = (tr: El): void => {
    if (tr.tag !== "tr") refuse(`${tagName(tr.tag)} directly inside a table's part, ${UNREAD}`);
    checkAttrs(tr);
    const cells = onlyElements(tr).map((cell) => {
      if (cell.tag !== "td" && cell.tag !== "th") refuse(`${tagName(cell.tag)} directly inside a table's row, ${UNREAD}`);
      checkAttrs(cell);
      return cellText(blocks(cell.children, ctx).join("\n"));
    });
    const row = `| ${cells.join(" | ")} |`;
    offScreen(row, "a table's row");
    lines.push(row);
  };
  onlyElements(el).forEach((part, i) => {
    // A second head is never the first part either.
    if (part.tag === "thead" && i !== 0) refuse(`a table whose head isn't its first part, or with two heads, which the page draws in another order, ${UNREAD}`);
    if (part.tag === "tr") return rows(part);
    if (part.tag !== "thead" && part.tag !== "tbody") refuse(`${tagName(part.tag)} directly inside a table, ${UNREAD}`);
    checkAttrs(part);
    const trs = onlyElements(part);
    for (const tr of trs) rows(tr);
    if (part.tag === "thead" && trs.length) lines.push(`| ${onlyElements(trs[trs.length - 1]).map(() => "---").join(" | ")} |`);
  });
  return lines.join("\n");
}

/** An open `details`: its summary as a line, then its body. A closed one refuses the item: the page hides its body. */
function details(el: El, ctx: Ctx): string {
  checkAttrs(el);
  if (!el.attrs.has("open")) refuse(`a closed \`<details>\`, whose body the page hides until it is opened, ${UNSEEN}`);
  const parts: string[] = [];
  let rest = el.children;
  const first = el.children.findIndex((c) => c.kind === "el" || /[^ \t\n\f\r]/.test(decodeRefs(c.raw)));
  const head = el.children[first];
  if (head?.kind === "el" && head.tag === "summary") {
    checkAttrs(head);
    const s = flatten(inline(head.children, ctx));
    if (s !== "") parts.push(s);
    rest = el.children.slice(first + 1);
  }
  if (rest.some((c) => c.kind === "el" && c.tag === "summary")) refuse(`a \`<summary>\` that isn't its \`<details>\`' first, ${UNREAD}`);
  parts.push(...blocks(rest, ctx));
  return parts.join("\n\n");
}

/**
 * A `section`: GitHub's footnotes (`data-footnotes`), each `[^n]: text`, its hidden label dropped; any other refuses
 * the item, one GitHub enriches in the browser (a Mermaid diagram, a map, a model) by its type.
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
 * refuses it. A text that is blank, or nothing but image markers, refuses it (the maintainer's call 1).
 */
export function feedbackText(html: string): FeedbackText {
  try {
    // The tokenizer reads UTF-8, so it would turn a lone surrogate (which a string read from JSON can hold) into U+FFFD,
    // which shows: refused first, as feedbackProblem refuses one anywhere else (text.ts `hiddenIn`).
    const lone = /\p{Cs}/u.exec(html);
    if (lone) refuse(`<U+${lone[0].charCodeAt(0).toString(16).toUpperCase()}> in its HTML, a lone surrogate, a character that doesn't show`);
    const root = parse(html.replace(/\r\n?/g, "\n"));
    const text = blocks(root.children, {}).join("\n\n");
    if (text.replaceAll(IMAGE_MARKER, "").trim() === "") refuse("nothing GitHub shows as text, an image alone say: the maintainer can say it in words");
    const s = textSelectorIn(text);
    if (s) refuse(`${s}, a text character's selector the runner couldn't place in prose or code, which may show nothing: the maintainer can drop it`);
    return { ok: true, text };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    throw e;
  }
}
