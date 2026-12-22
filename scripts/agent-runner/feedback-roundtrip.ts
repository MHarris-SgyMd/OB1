/**
 * feedback-roundtrip.ts — the read-back guard on the model's text of review feedback (SMD-5327 PR 2b-2 review pass 10,
 * the maintainer's call; docs/agent-runner.md, "The brief"). feedback-html.ts `feedbackText` writes the Markdown a
 * model reads from GitHub's `bodyHTML`; `readBack` reads that Markdown back, rendered by Bun's Markdown
 * (`Bun.markdown.html`, its GFM defaults: tables, strikethrough, task lists, raw HTML; no footnotes, no math, no links
 * of bare addresses), and compares what a reader of it is shown with what the page shows of the HTML. The walk refuses
 * an item where the two differ, so a text a reader would take for other Markdown than the page shows (an escape the
 * walk missed, a line read as a block, a fence or a code span opened by prose) never reaches the model. It began as the
 * self-check's oracle (review pass 8), and is that still: feedback-html-check.ts reads every input through it.
 *
 * Both sides are read by `oview`, a lenient reader of its own (not the walk), to what a page shows: its blocks (a
 * paragraph, a heading and its level, a quote, a list and its start, an item, a code block, a table's rows and cells, a
 * rule), and in each its text, with what draws differently marked: code, a link and its target, emphasis,
 * strikethrough, `<sup>`, `<sub>`, a line break, an image, a task's box. The view's own syntax (`(`, `)`, `{`, `}`, `\`
 * and the marks `⟨⟩⟦⟧`) is escaped in text and code, so no text reads as structure. What it keeps as the same, each a
 * place a real difference could hide, and each because the page and a reader of the model's text show the same:
 *   - White space as HTML draws it: a run in prose is one space; none at a paragraph's or a cell's edges or beside a
 *     line break; an element around nothing, or around a space, is that space; a space or a line break at the inside
 *     edge of emphasis, strikethrough, a `<sup>`, a `<sub>` or a link is one outside it (the walk writes them outside
 *     emphasis's markers). CR LF and CR are LF.
 *   - A soft line break in the rendered text is a line break: GitHub draws a comment's line breaks so. Two or more
 *     line breaks in a paragraph part it in two (`paragraphs`): each draws an empty line between the texts.
 *   - U+FE0F is dropped from prose: it chooses how a character is drawn, not which (the walk takes a text character's
 *     out; one it can't place, or in code, it refuses).
 *   - A task's box takes the space after it, as a reader drops it.
 *   - A link's target with its references decoded and its percent-encoding read: a browser follows either alike, and
 *     the walk percent-encodes `<`, `>`, `\` and white space.
 *   - A table's empty cells at a row's end are none: a reader pads a short row with empty cells, and drops a long
 *     row's past its head's, and an empty cell shows nothing. A head's rows and a body's are rows alike. A table's
 *     `\|` is read as GitHub's reader reads it (`tablePipes`), before Bun's splits the row.
 *   - A code block's leading tabs are spaces to a stop of 4 on both sides: Bun's reader writes them so, where GitHub's
 *     keeps the tab; the walk keeps code byte for byte.
 *   - The walk's forms, each the maintainer's call or the walk's design: an image is its marker, a link of images alone
 *     the images; a commit link's short id is the full id the walk writes; a wrapper (`<div>`, GitHub's table wrapper,
 *     an open `<details>`) is none, a summary a paragraph, a heading or paragraph in it its text; an alert is a quote
 *     whose first paragraph is `[!KIND]`, then a line break and the body's first paragraph where the body starts with
 *     one, as a reader with no alerts shows the walk's text; a suggestion is `Suggested change:` and a code block of
 *     its lines; a strikethrough inside another is one; a cell's paragraphs are its lines.
 *   - Footnotes, which Bun's reader lacks, as words (`footnotesAsWords`): GitHub's `<sup>` around a reference alone and
 *     its ways back are none.
 *   - A table with no head, which Markdown can't write: the walk's pipe lines are given the delimiter row a reader
 *     needs to read them as a table (and their first row padded to the widest), by marks only the guard reads
 *     (feedback-html.ts `GUARD_OPEN`); every other character compared is the walk's own.
 *
 * What it can't see: a text Bun's reader reads as the page shows it and GitHub's doesn't. GitHub's footnotes but as the
 * mapping reads them, its math (`$x$`, which no escape stops: `\$` and `&#36;` read as math alike, its Markdown API,
 * 2026-12-22), its links of bare addresses (an escape inside one is kept in its address), its emoji shortcodes
 * (`:x:`), its alerts but as the mapping reads them, a reference it decodes inside an autolink or after a `\` in a
 * target, and `:--` under a line, which it reads as a table of one column. Nor what no reader shows: a code block's
 * language, where a line breaks or how wide it is (the off-screen bound's). It fails closed: where it can't read back
 * (no `Bun.markdown`, or a reader that throws), the item is refused.
 */

type ONode = { tag: string; attrs: Map<string, string>; kids: (ONode | string)[]; void: boolean };

/** HTML as a tree: an end tag closes the innermost open element of its name; comments are dropped. */
function oparse(html: string): ONode {
  const root: ONode = { tag: "#root", attrs: new Map(), kids: [], void: false };
  const stack: ONode[] = [root];
  new HTMLRewriter()
    .on("*", {
      element(e) {
        const node: ONode = { tag: e.tagName.toLowerCase(), attrs: new Map([...e.attributes].map(([k, v]) => [k.toLowerCase(), v])), kids: [], void: !e.canHaveContent };
        stack[stack.length - 1].kids.push(node);
        if (node.void || e.selfClosing) return;
        stack.push(node);
        e.onEndTag(() => {
          const i = stack.lastIndexOf(node);
          if (i > 0) stack.length = i;
        });
      },
    })
    .onDocument({
      text(t) {
        if (t.text !== "") stack[stack.length - 1].kids.push(t.text);
      },
    })
    .transform(html);
  return root;
}

const isEl = (k: ONode | string, ...tags: string[]): k is ONode => typeof k !== "string" && (tags.length === 0 || tags.includes(k.tag));

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00A0" };
const odecode = (s: string): string => s.replace(/&(?:#([0-9]+)|#[xX]([0-9A-Fa-f]+)|([A-Za-z]+));/g, (m, d?: string, h?: string, name?: string) => (d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(Number.parseInt(h, 16)) : (ENTITIES[name ?? ""] ?? m)));
const oattr = (n: ONode, name: string): string | undefined => (n.attrs.has(name) ? odecode(n.attrs.get(name)!) : undefined);
const oclasses = (n: ONode): string[] => (oattr(n, "class") ?? "").split(/\s+/).filter((c) => c !== "");
const otext = (n: ONode | string): string => (typeof n === "string" ? odecode(n) : n.kids.map(otext).join(""));

/** The view's own syntax escaped in text, so no text reads as a block, a mark or code. */
const esc = (s: string): string => s.replace(/[\\(){}⟨⟩⟦⟧]/g, "\\$&");
/** Code in the view: percent-encoded (its white space exact), its parentheses escaped. */
const ocode = (s: string): string => encodeURIComponent(s).replace(/[()]/g, "\\$&");

type OInl = { k: "text" | "code" | "tok"; s: string };

/** A link's target with its percent-encoding read, each run that decodes as UTF-8; the walk encodes some characters. */
const otarget = (href: string): string =>
  href.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
type Side = "page" | "model";

/** What the model's side shows where the walk wrote an image: its marker's words. */
const IMAGE_WORDS = "[an image, not carried]";

/** A paragraph's pieces as one string: prose's white space collapsed and escaped, code kept whole, marks as `⟨…⟩`. */
function onorm(items: OInl[], side: Side): string {
  let out = "";
  for (const it of items) {
    if (it.k === "code") out += it.s === "" ? "" : `⟦${ocode(it.s)}⟧`;
    else if (it.k === "tok") out += `⟨${it.s}⟩`;
    else {
      const t = it.s.replace(/\uFE0F/g, "").replace(/[ \t\n\r\f]+/g, " ");
      out += side === "model" ? t.split(IMAGE_WORDS).map(esc).join("⟨img⟩") : esc(t);
    }
  }
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out
      .replace(/ ?⟨br⟩ ?/g, "⟨br⟩")
      .replace(/⟨(\w+)⟩( ?)⟨\/\1⟩/g, "$2")
      .replace(/⟨((?:i|b|s|sup|sub)|a [^⟨⟩]*)⟩( |⟨br⟩)/g, "$2⟨$1⟩")
      .replace(/( |⟨br⟩)⟨\/(i|b|s|sup|sub|a)⟩/g, "⟨/$2⟩$1")
      .replace(/ {2,}/g, " ")
      .replace(/(⟨\[[ x]\]⟩) /g, "$1");
  }
  return out.replace(/^(?: |⟨br⟩)+|(?: |⟨br⟩)+$/g, "");
}

const COMMIT_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:commit|pull\/[0-9]+\/commits)\/([0-9a-f]{40})(?:[#?].*)?$/;
const RANGE_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})(?:[#?].*)?$/;

/** Inline content as pieces. `commit` is a commit link's full ids ("" where its address holds none). */
function oinline(kids: (ONode | string)[], side: Side, commit?: string, strike = false): OInl[] {
  const out: OInl[] = [];
  kids.forEach((k) => {
    if (typeof k === "string") {
      const t = odecode(k);
      if (side === "page") return void out.push({ k: "text", s: t });
      // The rendered text's soft line break is a line break, as GitHub reads a comment's. The walk writes no hard
      // break (`\` or two spaces at a line's end), so none comes with one of Bun's own.
      t.split("\n").forEach((part, j) => {
        if (j > 0) out.push({ k: "tok", s: "br" });
        out.push({ k: "text", s: part });
      });
      return;
    }
    const wrap = (name: string, inner: OInl[]): void => void out.push({ k: "tok", s: name }, ...inner, { k: "tok", s: `/${name}` });
    switch (k.tag) {
      case "br":
        out.push({ k: "tok", s: "br" });
        break;
      case "img":
        out.push({ k: "tok", s: "img" });
        break;
      case "input":
        out.push({ k: "tok", s: k.attrs.has("checked") ? "[x]" : "[ ]" });
        break;
      case "code":
        out.push({ k: "code", s: otext(k) });
        break;
      case "tt":
        if (commit === undefined) out.push({ k: "code", s: otext(k) });
        else out.push({ k: "text", s: commit === "" ? otext(k) : commit });
        break;
      case "strong":
      case "b":
        wrap("b", oinline(k.kids, side, commit, strike));
        break;
      case "em":
      case "i":
        wrap("i", oinline(k.kids, side, commit, strike));
        break;
      case "del":
      case "s":
      case "strike":
        // One inside another is drawn as one line through the text, as the walk writes it.
        if (strike) out.push(...oinline(k.kids, side, commit, true));
        else wrap("s", oinline(k.kids, side, commit, true));
        break;
      case "sup":
      case "sub": {
        const shown = k.kids.filter((c) => typeof c !== "string" || /\S/.test(c));
        if (side === "page" && shown.length === 1 && isEl(shown[0], "a") && shown[0].attrs.has("data-footnote-ref")) out.push(...oinline(k.kids, side, commit));
        else wrap(k.tag, oinline(k.kids, side, commit));
        break;
      }
      case "a": {
        if (side === "page" && k.attrs.has("data-footnote-ref")) out.push({ k: "text", s: `FNREF-${otext(k).trim()}` });
        else if (side === "page" && k.attrs.has("data-footnote-backref")) break;
        else if (!k.attrs.has("href")) out.push(...oinline(k.kids, side, commit));
        else {
          const href = oattr(k, "href") ?? "";
          const one = COMMIT_RE.exec(href);
          const range = RANGE_RE.exec(href);
          const ids = side === "page" && oclasses(k).includes("commit-link") ? (one ? one[1] : range ? `${range[1]}...${range[2]}` : "") : undefined;
          const inner = oinline(k.kids, side, ids);
          // A link of images alone is the images' markers (the walk drops its address).
          if (side === "page" && inner.every((x) => (x.k === "text" && !/\S/.test(x.s)) || (x.k === "tok" && x.s === "img"))) out.push(...inner);
          // Its target too (review pass 9), read as a browser reads it: references decoded, percent-encoding read.
          else out.push({ k: "tok", s: `a ${esc(otarget(href))}` }, ...inner, { k: "tok", s: "/a" });
        }
        break;
      }
      default:
        out.push(...oinline(k.kids, side, commit, strike));
    }
  });
  return out;
}

const OBLOCK = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li", "pre", "table", "thead", "tbody", "tr", "td", "th", "hr", "div", "details", "summary", "section", "markdown-accessiblity-table"]);

/** A code block's text with each line's leading tabs as spaces to a stop of 4, as Bun's reader writes them. */
const leadingTabs = (code: string): string => code.replace(/^[ \t]+/gm, (ws) => [...ws].reduce((col, c) => (c === "\t" ? col + " ".repeat(4 - (col.length % 4)) : `${col} `), ""));

/** A suggestion's two blocks (`Suggested change:` and its code block). */
const osuggestion = (lines: string[]): string[] => ["P(Suggested change:)", `PRE(${ocode(leadingTabs(lines.join("\n")))})`];

/**
 * A paragraph's view, split where it holds an empty line: two line breaks or more draw an empty line between the
 * texts, as a blank line between two paragraphs does, and the walk writes `<br><br>` so. Inside a mark the split
 * leaves it unclosed in each part, which no reading of the walk's text matches.
 */
const paragraphs = (t: string): string[] => t.split(/(?:⟨br⟩){2,}/).filter((x) => x !== "").map((x) => `P(${x})`);

/** Children as blocks, each a string: a run of inline content between blocks is a paragraph. */
function oblocks(kids: (ONode | string)[], side: Side): string[] {
  const out: string[] = [];
  let run: (ONode | string)[] = [];
  const flush = (): void => {
    const t = onorm(oinline(run, side), side);
    out.push(...paragraphs(t));
    run = [];
  };
  for (const k of kids) {
    if (!isEl(k) || !OBLOCK.has(k.tag)) {
      run.push(k);
      continue;
    }
    flush();
    out.push(...oblock(k, side));
  }
  flush();
  return out;
}

/** One block as the page draws it. */
function oblock(n: ONode, side: Side): string[] {
  const cls = oclasses(n);
  if (side === "page" && n.tag === "div" && cls.includes("js-suggested-changes-blob")) {
    const lines: string[] = [];
    const rows = (m: ONode): void =>
      m.kids.forEach((c) => {
        if (!isEl(c)) return;
        const cc = oclasses(c);
        if (c.tag === "td" && cc.includes("blob-code-inner")) lines.push(`${cc.includes("blob-code-deletion") ? "-" : "+"}${otext(c)}`);
        else rows(c);
      });
    rows(n);
    return osuggestion(lines);
  }
  if (side === "page" && n.tag === "div" && cls.includes("markdown-alert")) {
    const kind = cls.map((c) => /^markdown-alert-(.+)$/.exec(c)?.[1]).find((x) => x !== undefined && x !== "title") ?? "";
    const body = oblocks(n.kids.filter((c) => !(isEl(c, "p") && oclasses(c).includes("markdown-alert-title"))), side);
    const head = esc(`[!${kind.toUpperCase()}]`);
    return [`QUOTE{${body[0]?.startsWith("P(") ? [`P(${head}⟨br⟩${body[0].slice(2)}`, ...body.slice(1)].join("") : [`P(${head})`, ...body].join("")}}`];
  }
  if (side === "page" && n.tag === "section" && n.attrs.has("data-footnotes")) {
    // Each note an item: its number a paragraph of its own, then its blocks (`footnotesAsWords`).
    const items: string[] = [];
    for (const ol of n.kids) {
      if (!isEl(ol, "ol")) continue;
      for (const li of ol.kids) if (isEl(li, "li")) items.push(`LI{P(FNDEF-${items.length + 1}:)${oblocks(li.kids, side).join("")}}`);
    }
    return [`UL{${items.join("")}}`];
  }
  switch (n.tag) {
    case "p":
      return paragraphs(onorm(oinline(n.kids, side), side));
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const t = onorm(oinline(n.kids, side), side);
      return t === "" ? [] : [`H${n.tag[1]}(${t})`];
    }
    case "summary": {
      // A summary's heading or paragraph is its line, a space after it.
      return paragraphs(onorm(oinline(n.kids.flatMap((c) => (isEl(c) && OBLOCK.has(c.tag) ? [...c.kids, " "] : [c])), side), side));
    }
    case "blockquote": {
      const b = oblocks(n.kids, side);
      return b.length ? [`QUOTE{${b.join("")}}`] : [];
    }
    case "ul":
    case "ol": {
      const items = n.kids.filter((c): c is ONode => isEl(c, "li")).map((li) => `LI{${oblocks(li.kids, side).join("")}}`);
      return [`${n.tag === "ol" ? `OL${esc(oattr(n, "start") ?? "1")}` : "UL"}{${items.join("")}}`];
    }
    case "pre": {
      let code = otext(n);
      if (side === "page" && typeof n.kids[0] === "string" && n.kids[0].startsWith("\n")) code = code.slice(1);
      if (side === "page" && oattr(n, "lang") === "suggestion") return osuggestion(code === "" ? [] : code.replace(/\n$/, "").split("\n").map((l) => `+${l}`));
      return [`PRE(${ocode(leadingTabs(code.replace(/\n$/, "")))})`];
    }
    case "hr":
      return ["HR"];
    case "table": {
      const rows: string[] = [];
      const read = (m: ONode): void =>
        m.kids.forEach((c) => {
          if (!isEl(c)) return;
          if (c.tag !== "tr") return read(c);
          const cells = c.kids
            .filter((x): x is ONode => isEl(x, "td", "th"))
            .map((cell) => {
              // A cell's paragraphs are its lines, a line break between, as the walk writes them.
              const parts: OInl[] = [];
              let inl: (ONode | string)[] = [];
              const push = (items: OInl[]): void => {
                if (onorm(items, side) === "") return;
                if (parts.length) parts.push({ k: "tok", s: "br" });
                parts.push(...items);
              };
              for (const x of cell.kids) {
                if (isEl(x, "p")) {
                  push(oinline(inl, side));
                  inl = [];
                  push(oinline(x.kids, side));
                } else inl.push(x);
              }
              push(oinline(inl, side));
              return `CELL(${onorm(parts, side)})`;
            });
          while (cells.length && cells[cells.length - 1] === "CELL()") cells.pop();
          rows.push(`ROW{${cells.join("")}}`);
        });
      read(n);
      return [`TABLE{${rows.join("")}}`];
    }
    default:
      return oblocks(n.kids, side);
  }
}

/** What a page shows of HTML, as `oblocks` reads it, its top-level blocks a line each. */
const oview = (html: string, side: Side): string => oblocks(oparse(html).kids, side).join("\n");

/**
 * A container's marks at a line's start, before a footnote's definition: quotes' `>`, items' markers, indentation.
 * Only white space and these, so a definition inside an item or a quote is told from one at the top.
 */
const CONTAINERS = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|[0-9]{1,9}[.)](?=[ \t])))*[ \t]*/;

/**
 * The model's text with footnotes as words, before Bun's reader, which has none, renders it: as GitHub's reader reads
 * them, outside code (a fenced block's lines, and a code span on a line, are left as they are). `[^n]: ` at the start
 * of a top-level line, a note's definition, is an item `FNDEF-n:` of a list of its own (`+`, apart from the walk's `-`
 * and `*`), its text a paragraph after it, its later lines (indented 4, as GitHub's reader reads a note's) under it.
 * One inside an item or a quote, which GitHub's reader takes for a definition too and hides from there (its Markdown
 * API, 2026-12-22: `- [^1]: x` is an empty item), is the word `FNDEF-n:` where it stands, which the page's reference
 * never reads as. Each other `[^n]` not escaped by a `\` is the word `FNREF-n`.
 */
function footnotesAsWords(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const pre = CONTAINERS.exec(line)?.[0] ?? "";
      const rest = line.slice(pre.length);
      if (fence !== null) {
        if (new RegExp(`^${fence}\`*[ \\t]*$`).test(rest)) fence = null;
        return line;
      }
      const open = /^(`{3,})[^`]*$/.exec(rest);
      if (open) {
        fence = open[1];
        return line;
      }
      const def = /^\[\^([0-9]{1,4})\]:(?: |$)/.exec(rest);
      const head = def ? (pre === "" ? `+   FNDEF-${def[1]}:\n\n    ` : `${pre}FNDEF-${def[1]}: `) : pre;
      // The line's prose, its code spans (a backtick run to the next of its length, not escaped) left as they are.
      const body = (def ? rest.slice(def[0].length) : rest).split(/((?<!\\)(?:\\\\)*`+)/);
      let out = "";
      for (let i = 0; i < body.length; i++) {
        const tick = /`+$/.exec(body[i])?.[0];
        if (i % 2 === 1 && tick) {
          const close = body.findIndex((b, j) => j > i && j % 2 === 1 && /`+$/.exec(b)?.[0] === tick);
          if (close !== -1) {
            out += body.slice(i, close + 1).join("");
            i = close;
            continue;
          }
        }
        out += i % 2 === 1 ? body[i] : body[i].replace(/(?<=(?:^|[^\\])(?:\\\\)*)\[\^([0-9]{1,4})\]/g, "FNREF-$1");
      }
      return head + out;
    })
    .join("\n");
}

/** Where a table's `\|` stands while Bun's reader splits the row: a private-use character, never in the walk's text. */
const PIPE = "\uE000";

/**
 * A table's rows with each `\|` as `PIPE`, read back as `|` after: GitHub's reader takes `\|` as `|` before it splits a
 * row's cells, whatever comes before the `\`, where Bun's reads `\\|` as an escaped `\` and a cell's end (review pass
 * 6's probe of GitHub's Markdown API). A table's row is a line whose first character, after a quote's `>` and a list's
 * indentation, is `|`, outside a fenced code block. Bun's reader percent-encodes a `PIPE` in a link's target, read
 * back as `|` too.
 */
function tablePipes(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const rest = line.slice((CONTAINERS.exec(line)?.[0] ?? "").length);
      if (fence !== null) {
        if (new RegExp(`^${fence}\`*[ \\t]*$`).test(rest)) fence = null;
        return line;
      }
      const open = /^(`{3,})[^`]*$/.exec(rest);
      if (open) fence = open[1];
      return /^(?:> ?| )*\|/.test(line) ? line.replaceAll("\\|", PIPE) : line;
    })
    .join("\n");
}

/** A structure of the view in words, for a reason's hint. */
const WORDS: Record<string, string> = { P: "a paragraph", QUOTE: "a quote", UL: "a list", OL: "a list", LI: "a list's item", PRE: "a code block", TABLE: "a table", ROW: "a table's row", CELL: "a table's cell", HR: "a rule", i: "emphasis", b: "bold", s: "strikethrough", sup: "a superscript", sub: "a subscript", a: "a link", code: "code", img: "an image", br: "a line break", "[x]": "a task's box", "[ ]": "a task's box" };

/** The innermost structure open at `at` in a view, or opening there, in words: a block, or a mark inside one. */
function openAt(view: string, at: number): string {
  const stack: string[] = [];
  for (let i = 0; i < at && i < view.length; i++) {
    const c = view[i];
    if (c === "\\") i++;
    else if (c === "(" || c === "{") stack.push(/([A-Z][A-Z0-9]*)$/.exec(view.slice(Math.max(0, i - 8), i))?.[1] ?? "");
    else if (c === ")" || c === "}") stack.pop();
    else if (c === "⟦") stack.push("code");
    else if (c === "⟧") stack.pop();
    else if (c === "⟨") {
      const end = view.indexOf("⟩", i);
      const name = view.slice(i + 1, end === -1 ? view.length : end).split(" ")[0];
      if (name.startsWith("/")) stack.pop();
      else if (WORDS[name]) stack.push(name);
      i = end === -1 ? view.length : end;
    }
  }
  // What the view opens right at `at`, where the two first differ, is the innermost.
  const opens = /^(?:([A-Z][A-Z0-9]*)[({]|(HR)(?![A-Z(])|⟨([^/⟨⟩ ]+)[ ⟩]|(⟦))/.exec(view.slice(at));
  if (opens) stack.push(opens[1] ?? opens[2] ?? opens[3] ?? "code");
  const top = (stack[stack.length - 1] ?? "").replace(/^OL[0-9]+$/, "OL");
  return WORDS[top] ?? (/^H[1-6]$/.test(top) ? "a heading" : "the text between blocks");
}

/** The guard's answer: the two views alike, where they first differ, or why it couldn't read back. */
export type ReadBack = { verdict: "same" } | { verdict: "differs"; page: string; model: string; at: number } | { verdict: "unread"; why: string };

/**
 * One item's read-back: the page's view of its HTML (CR LF and CR read as LF, as the walk reads them) against the view
 * of `text` rendered by Bun's Markdown, footnotes as words and a table's `\|` as GitHub's reader takes it. `text` is
 * the walk's text with its guard marks read (feedback-html.ts `GUARD_OPEN`), or, in the self-check's own rows, a text
 * standing in for it.
 */
export function readBack(html: string, text: string): ReadBack {
  const md = (Bun as { markdown?: { html?: (s: string, o: object) => string } }).markdown;
  if (typeof md?.html !== "function") return { verdict: "unread", why: "its Bun has no `Bun.markdown`" };
  let page: string;
  let model: string;
  try {
    page = oview(html.replace(/\r\n?/g, "\n"), "page");
    model = oview(md.html(tablePipes(footnotesAsWords(text)), {}).replaceAll(PIPE, "|").replaceAll(encodeURIComponent(PIPE), "|"), "model");
  } catch {
    return { verdict: "unread", why: "its reader failed" };
  }
  if (page === model) return { verdict: "same" };
  let at = 0;
  while (at < page.length && page[at] === model[at]) at++;
  return { verdict: "differs", page, model, at };
}

/**
 * Why the walk's text can't be carried, or null where it reads back as the page shows it: worded to follow "holds", a
 * hint of where (the top-level block, and what is open there on each side) and never the item's own words.
 */
export function readBackProblem(html: string, text: string): string | null {
  const r = readBack(html, text);
  if (r.verdict === "same") return null;
  if (r.verdict === "unread") return `text the runner couldn't read back as Markdown (${r.why}), so whether the model reads what the page shows can't be told`;
  const block = r.page.slice(0, r.at).split("\n").length;
  const page = openAt(r.page, r.at);
  const model = openAt(r.model, r.at);
  const where = page === model ? `in ${page}` : `${page} on the page, ${model} in the model's reading`;
  return `text the model would read as other Markdown than the page shows (first at its block ${block}, ${where}), so the model may not read what the maintainer wrote`;
}
