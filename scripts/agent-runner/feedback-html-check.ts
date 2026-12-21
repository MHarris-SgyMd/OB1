/**
 * feedback-html-check.ts — the offline self-check of SMD-5327 PR 2b-2's walk (feedback-html.ts `feedbackText`): the
 * model's text of a review feedback item, built from GitHub's `bodyHTML` by a whitelist. Every element the whitelist
 * reads, every refusal, the character references, the stack's check, the off-screen bound, the selector's strip and
 * refusal, and the image marker, on synthetic HTML of the shapes GitHub gives (its Markdown API and GraphQL's
 * `bodyHTML`, captured 2026-12-21). No network. CI runs it.
 *
 *   bun scripts/agent-runner/feedback-html-check.ts --self-check
 */

import { IMAGE_MARKER, MAX_DEPTH, OFF_SCREEN_RUN, decodeRefs, feedbackText } from "./feedback-html.ts";

const SHA = "9c1fc10dfa6e1b2a3c4d5e6f7a8b9c0d1e2f3a4b";

/** The walk's text, or `REFUSED: <reason>`. */
const walk = (html: string): string => {
  const r = feedbackText(html);
  return r.ok ? r.text : `REFUSED: ${r.reason}`;
};
/** Whether the walk refuses the HTML with a reason holding `why`. */
const refuses = (html: string, why: string): boolean => {
  const r = feedbackText(html);
  return !r.ok && r.reason.includes(why);
};
const p = (inner: string): string => `<p dir="auto">${inner}</p>`;

/** GitHub's rendering of a suggestion on a line (GraphQL `bodyHTML`), its rows given. */
const blob = (rows: string, o: { header?: string; style?: string; apply?: string } = {}): string => `
  <div class="my-2 border rounded-2 js-suggested-changes-blob diff-view js-check-hidden-unicode" id="">
    <div class="f6 p-2 lh-condensed border-bottom d-flex">
      <div class="flex-auto flex-items-center color-fg-muted">
        ${o.header ?? "Suggested change"}
      </div>
    </div>
    <div itemprop="text" class="blob-wrapper data file rounded-0" style="${o.style ?? "margin: 0; border: none; overflow-y: visible; overflow-x: auto;"}">
      <table class="d-table tab-size mb-0 width-full" data-paste-markdown-skip="">
          <tbody>${rows}
      </tbody></table>
    </div>
    <div class="js-apply-changes">${o.apply ?? ""}</div>
  </div>
`;
const row = (kind: "deletion" | "addition", code: string, gutter = ""): string => `<tr class="border-0">
            <td class="blob-num blob-num-${kind} text-right border-0 px-2 py-1 lh-default blob-num-hidden" data-line-number="·">${gutter}</td>
            <td class="border-0 px-2 py-1 blob-code-inner blob-code-${kind} js-blob-code-${kind} blob-code-marker-${kind}">${code}</td>
          </tr>`;

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = (name: string, body: () => void): void => {
    console.log(name);
    try {
      body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  section("blocks: paragraphs, headings, quotes, rules, line breaks and plain wrappers", () => {
    ok(walk(`${p("One\n  two   three")}\n\n${p("Four")}`) === "One two three\n\nFour", "a paragraph's white space collapses to one space, and paragraphs are apart by a blank line");
    ok(walk('<h1 dir="auto">A</h1><h2>B</h2><h3>C</h3><h4>D</h4><h5>E</h5><h6>F</h6>') === "# A\n\n## B\n\n### C\n\n#### D\n\n##### E\n\n###### F", "headings h1 to h6 take one to six `#`");
    ok(walk(`<blockquote>\n${p("a")}\n${p("b")}\n</blockquote>`) === "> a\n>\n> b", "a quote's lines each sit behind `> `, a blank one behind `>`");
    ok(walk(`${p("a")}<hr>${p("line<br>\nbreak")}`) === "a\n\n---\n\nline\nbreak", "a rule is `---`, and a `<br>` a line break");
    ok(walk(`<div dir="auto">${p("in a div")}</div><div><em>small</em></div>`) === "in a div\n\n*small*", "a plain `div` wraps its blocks, or its line");
    ok(walk("top-level text") === "top-level text", "text with no element is a paragraph");
  });

  section("lists: bullets, numbers, nesting, a start, loose items and tasks", () => {
    ok(walk('<ul dir="auto">\n<li>a\n<ul dir="auto">\n<li>b</li>\n</ul>\n</li>\n<li>c</li>\n</ul>') === "- a\n  - b\n- c", "a nested bullet list is indented under its item");
    ok(walk('<ol start="3" dir="auto">\n<li>three</li>\n<li>four</li>\n</ol>') === "3. three\n4. four" && walk("<ol><li>x</li></ol>") === "1. x", "a numbered list counts from its `start`, or from 1");
    ok(walk('<ul dir="auto">\n<li>\n<p dir="auto">loose</p>\n</li>\n<li>\n<p dir="auto">list</p>\n</li>\n</ul>') === "- loose\n\n- list", "a loose list's items are apart by a blank line");
    ok(walk('<ul class="contains-task-list">\n<li class="task-list-item"><input type="checkbox" id="" disabled="" class="task-list-item-checkbox" aria-label="Incomplete task"> open task</li>\n<li class="task-list-item"><input type="checkbox" id="" disabled="" class="task-list-item-checkbox" aria-label="Completed task" checked=""> done task</li>\n</ul>') === "- [ ] open task\n- [x] done task", "a task list's items carry `[ ]` or `[x]` from `checked`");
    ok(refuses(p('<input type="checkbox"> x'), "an `<input>` outside a task list's item") && refuses('<ul><li class="task-list-item"><input type="text"> x</li></ul>', "an `<input>` outside a task list's item"), "an `<input>` outside a task's item, or one that isn't a checkbox, is refused");
    ok(refuses('<ol start="x"><li>a</li></ol>', "a list whose start isn't a number") && refuses("<ul>stray<li>a</li></ul>", "text where GitHub's HTML holds none (inside `<ul>`)") && refuses(`${p("a")}<li>b</li>`, "an element the runner doesn't read (`<li>`)"), "a start that isn't a number, text between a list's items, and an item outside a list are refused");
  });

  section("code: spans, blocks, highlighting, fences, and code kept byte for byte", () => {
    ok(walk(p('Use <code class="notranslate">code&lt;span&gt;</code> here.')) === "Use `code<span>` here.", "a code span is backticked, its references decoded");
    ok(walk(p('a <code class="notranslate">`x`</code> b <code class="notranslate"> sp </code> c <code class="notranslate">a``b</code>')) === "a `` `x` `` b `  sp  ` c ```a``b```", "a code span's delimiters outrun any backticks inside, padded where it begins or ends with a backtick or a space each side");
    ok(walk(p('<code class="notranslate">a    b</code>')) === "`a    b`", "a code span's white space is kept as it is");
    ok(walk('<pre class="notranslate"><code class="notranslate">plain\n  indented\n</code></pre>') === "```\nplain\n  indented\n```", "a code block is fenced, its lines and indents kept");
    ok(walk('<div class="highlight highlight-source-ts notranslate position-relative overflow-auto" dir="auto" data-snippet-clipboard-copy-content="x"><pre class="notranslate"><span class="pl-k">const</span> <span class="pl-s1">x</span>: <span class="pl-smi">Promise</span><span class="pl-c1">&lt;</span><span class="pl-smi"><span class="pl-k">void</span></span><span class="pl-c1">&gt;</span> <span class="pl-c1">=</span> <span class="pl-s1">a</span> <span class="pl-c1">&amp;&amp;</span> <span class="pl-c">// $HOME &amp;amp;</span></pre></div>') === "```ts\nconst x: Promise<void> = a && // $HOME &amp;\n```", "a highlighted block takes its language from the wrapper's class, its spans' text joined exactly");
    ok(walk('<div class="highlight highlight-text-html-basic"><pre>&lt;b&gt;</pre></div>') === "```html-basic\n<b>\n```" && walk('<div class="highlight highlight-source-x&quot;y"><pre>a</pre></div>') === "```\na\n```" && refuses('<div class="highlight highlight-source-a highlight-source-b"><pre>a</pre></div>', "a code block GitHub marks with two languages"), "a `highlight-text-` language is taken too; one that isn't plain is no language (review pass 2); two are refused");
    ok(walk('<pre class="notranslate"><code class="notranslate">a ``` b ```` c\n</code></pre>') === "`````\na ``` b ```` c\n`````", "a block's fence outruns any backticks inside it");
    ok(walk("<pre>\nfirst\n</pre>") === "```\nfirst\n```", "the one line break right after `<pre>`, which HTML drops, is dropped");
    ok(refuses('<pre><code><b>x</b></code></pre>', "`<b>` inside code") && refuses(p('<code class="notranslate"><a href="https://x.example">x</a></code>'), "`<a>` inside code"), "an element inside code other than GitHub's spans is refused");
  });

  section("tables: rows, the head's line, GitHub's wrapper and alignment", () => {
    const t = '<markdown-accessiblity-table><table role="table">\n<thead>\n<tr>\n<th align="left">a</th>\n<th align="center">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left">1</td>\n<td align="center"><code class="notranslate">2</code></td>\n</tr>\n</tbody>\n</table></markdown-accessiblity-table>';
    ok(walk(t) === "| a | b |\n| --- | --- |\n| 1 | `2` |", "a table is pipe rows, a `---` line after its head, its cells' code kept, in GitHub's `markdown-accessiblity-table`");
    ok(walk("<table><tr><td>x</td><td>y<br>z</td></tr></table>") === "| x | y<br>z |", "a table with no head has no `---` line; a cell's line break is written `<br>`, so it reads as no new row (review pass 1)");
    ok(walk("<table><tr><td>x | y</td><td>z</td></tr></table>") === "| x \\| y | z |" && walk('<table><tr><td><code class="notranslate">a|b</code></td></tr></table>') === "| `a\\|b` |", "a `|` in a cell is written `\\|`, in its code span too, so it fakes no column (review pass 1)");
    ok(walk("<table><tr><td>a\\|b</td><td>c\\\\|d</td><td>e\\f</td></tr></table>") === "| a\\\\\\|b | c\\\\\\\\\\|d | e\\f |", "backslashes right before a cell's `|` are doubled, so `\\|` reads back as the cell's own `\\|`; one before anything else stays");
    ok(walk("<table><tr><td>a<br>b</td></tr><tr><td>c</td></tr></table>").split("\n").length === 2 && walk("<table><tr><td><p>one</p><p>two</p></td></tr></table>") === "| one<br>two |", "a table of two rows is two lines, a cell's blocks joined by `<br>` on its row");
    const head = "<thead><tr><th>h</th></tr></thead>";
    const body = "<tbody><tr><td>b</td></tr></tbody>";
    ok(refuses(`<table>${body}${head}</table>`, "a table whose head isn't its first part, or with two heads") && refuses(`<table>${head}${head}${body}</table>`, "a table whose head isn't its first part, or with two heads") && refuses(`<table><tr><td>r</td></tr>${head}</table>`, "a table whose head isn't its first part") && walk(`<table>${head}${body}</table>`) === "| h |\n| --- |\n| b |", "a head after a body or a row, or a second head, is refused: the page draws a head on top; a head first passes (review pass 1)");
    ok(refuses("<table><caption>c</caption><tr><td>x</td></tr></table>", "`<caption>` directly inside a table") && refuses("<table><tr><div>x</div></tr></table>", "`<div>` directly inside a table's row") && refuses("<table><tr>stray<td>x</td></tr></table>", "text where GitHub's HTML holds none (inside `<tr>`)"), "a caption, a block in a row and text between cells are refused");
    ok(refuses('<table><tr><td width="3000">x</td></tr></table>', "a `width` on `<td>`, which can push a cell out of view") && refuses('<table cellpadding="1000"><tr><td>x</td></tr></table>', "a `cellpadding` on `<table>`") && refuses('<table><tr><td nowrap="">x</td></tr></table>', "a `nowrap` on `<td>`") && refuses('<table cellspacing="500"><tr><td>x</td></tr></table>', "a `cellspacing` on `<table>`") && ["thead", "tbody", "tr", "th"].every((t) => refuses(`<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>`.replace(`<${t}>`, `<${t} width="9">`), `a \`width\` on \`<${t}>\``)), "a `width`, `cellpadding`, `cellspacing` or `nowrap` on a table's part, which can push a cell past the page's edge, is refused (review pass 2)");
    ok(walk(t) === "| a | b |\n| --- | --- |\n| 1 | `2` |" && walk('<p dir="auto"><img width="20" src="x"> w</p>') === `${IMAGE_MARKER} w`, "GitHub's own table (its wrapper, `role` and `align`) still passes, and a `width` off a table, on an image, too");
    ok(refuses('<table><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr></table>', "a cell spanning more than its own place (a `rowspan` on `<td>`)") && refuses('<table><tr><th colspan="2">a</th></tr></table>', "(a `colspan` on `<th>`)") && refuses('<table><tr><td colspan="">a</td></tr></table>', "a `colspan`") && walk('<table><tr><td rowspan="1" colspan=" 1 ">a</td></tr></table>') === "| a |", "a `rowspan` or `colspan` but `1` is refused, as the model's rows can't place the cell (review pass 2); `1` passes");
  });

  section("inline: emphasis, plain wrappers, emoji and images", () => {
    ok(walk(p("<strong>s</strong> <b>b</b> <em>e</em> <i>i</i> <del>d</del> <s>x</s> <strike>k</strike>")) === "**s** **b** *e* *i* ~~d~~ ~~x~~ ~~k~~", "strong and b are `**`, em and i `*`, del, s and strike `~~`");
    ok(walk(p("<kbd>Ctrl</kbd> <ins>ins</ins> <mark>m</mark> <span>sp</span>")) === "Ctrl ins m sp", "kbd, ins, mark and span are their text");
    ok(walk(p("O(n<sup>2</sup>) and H<sub>2</sub>O")) === "O(n<sup>2</sup>) and H<sub>2</sub>O" && walk(p("e<sup><em>x</em></sup>")) === "e<sup>*x*</sup>", "a `<sup>` and a `<sub>` are written as they are around their content, so `O(n<sup>2</sup>)` doesn't read as `O(n2)` (review pass 2)");
    ok(walk(p("a<sup></sup>b<sub></sub>c")) === "abc" && walk(p('x<sup> <a href="#user-content-fn-1" data-footnote-ref="">1</a> </sup>')) === "x [^1]", "a `<sup>` or `<sub>` around nothing adds nothing; GitHub's `<sup>` around a footnote's reference is `[^n]` alone");
    ok(walk(p("a<strong></strong>b")) === "ab", "emphasis around nothing adds no markers");
    ok(walk(p('<g-emoji class="g-emoji" alias="tada" fallback-src="https://github.githubassets.com/x.png">\u{1F389}</g-emoji> done')) === "\u{1F389} done", "GitHub's emoji is its character");
    const camo = '<a target="_blank" rel="noopener noreferrer nofollow" href="https://camo.githubusercontent.com/2235fd2d/6874"><img src="https://camo.githubusercontent.com/2235fd2d/6874" alt="alt text" data-canonical-src="https://example.com/i.png" style="max-width: 100%;"></a>';
    ok(walk(p(`See ${camo} here.`)) === `See ${IMAGE_MARKER} here.` && !walk(p(camo + " x")).includes("camo") && !walk(p(camo + " x")).includes("alt text"), "an image is its marker, no alt and no address, its link to GitHub's copy dropped (the maintainer's call 1)");
    ok(walk(p('<a href="https://example.com/c" rel="nofollow"><img src="https://camo.githubusercontent.com/88" alt="img" style="max-width: 100%;"> and text</a>')) === `[${IMAGE_MARKER} and text](https://example.com/c)` && walk(p('<img class="emoji" title=":shipit:" alt=":shipit:" src="https://github.githubassets.com/shipit.png" height="20" width="20" align="absmiddle"> ok')) === `${IMAGE_MARKER} ok`, "an image beside text in a link keeps the link; a custom emoji's image is a marker too");
    const upload = '<a target="_blank" rel="noopener noreferrer" href="https://github.com/user-attachments/assets/x"><img width="1512" height="982" alt="Image" src="https://github.com/user-attachments/assets/x" style="max-width: 100%; height: auto; max-height: 982px;; aspect-ratio: 1512 / 982; background-color: var(--bgColor-muted); border-radius: 6px" class="js-gh-image-fallback"></a>';
    ok(walk(p(`See ${upload} here.`)) === `See ${IMAGE_MARKER} here.` && refuses(p(upload), "nothing GitHub shows as text, an image alone say"), "GitHub's upload of an image, its style and class, is its marker beside text, and refused as an image alone (review pass 1)");
    ok(walk(p('<img src="x" style="width: 0" class="d-none sr-only"> y')) === `${IMAGE_MARKER} y`, "any style or class on an image passes: it holds nothing and is always its marker");
    ok(refuses(p('<img src="x" hidden> y'), "a `hidden` attribute on `<img>`") && refuses(p('<img src="x" popover=""> y'), "a `popover` attribute on `<img>`"), "`hidden` and `popover` on an image are still refused");
  });

  section("links: targets, autolinks, mentions, commits, footnotes and schemes", () => {
    ok(walk(p('a <a href="https://example.com/x" title="push to main" rel="nofollow">link</a>.')) === "a [link](https://example.com/x).", "a link is `[text](href)`, its title never carried");
    ok(walk(p('<a href="https://auto.example" rel="nofollow">https://auto.example</a>')) === "https://auto.example", "an autolink, its text its address, is the address alone");
    ok(walk(p('<a href="https://example.com/a?b=1&amp;c=2">q</a>')) === "[q](https://example.com/a?b=1&c=2)", "a link's address has its references decoded");
    ok(walk(p('<a class="user-mention notranslate" data-hovercard-type="user" data-hovercard-url="/users/someone/hovercard" href="https://github.com/someone">@someone</a> and <a class="issue-link js-issue-link" data-id="1" href="https://github.com/o/r/pull/7">#7</a>')) === "[@someone](https://github.com/someone) and [#7](https://github.com/o/r/pull/7)", "a mention and an issue link are links");
    ok(walk(p(`your commit <a class="commit-link" data-hovercard-type="commit" data-hovercard-url="https://github.com/o/r/commit/${SHA}/hovercard" href="https://github.com/o/r/commit/${SHA}"><tt>${SHA.slice(0, 7)}</tt></a> is building`)) === `your commit [${SHA}](https://github.com/o/r/commit/${SHA}) is building`, "a commit link shows the commit's full id where the page shows the short one");
    ok(walk(p(`<a class="commit-link" href="https://github.com/o/r/pull/3/commits/${SHA}">o/r@<tt>${SHA.slice(0, 9)}</tt></a>`)) === `[o/r@${SHA}](https://github.com/o/r/pull/3/commits/${SHA})`, "a PR's commit link, with its repository before the id, shows the full id too");
    ok(refuses(p(`<a class="commit-link" href="https://github.com/o/r/commit/${SHA}"><tt>abcdef1</tt></a>`), "a commit link whose text isn't its commit") && refuses(p("<tt>x</tt>"), "a `<tt>` outside a commit link"), "a commit link whose short id isn't its commit's, and a `<tt>` outside one, are refused");
    const SHA2 = "3484bc48bb99d4174384b5148f4041253678c8bf";
    const compare = `https://github.com/o/r/compare/${SHA}...${SHA2}`;
    ok(walk(p(`range <a class="commit-link" href="${compare}"><tt>${SHA.slice(0, 7)}...${SHA2.slice(0, 7)}</tt></a> ok`)) === `range [${SHA}...${SHA2}](${compare}) ok` && walk(p(`<a class="commit-link" href="${compare}">o/r@<tt>${SHA.slice(0, 7)}...${SHA2.slice(0, 9)}</tt></a>`)) === `[o/r@${SHA}...${SHA2}](${compare})`, "a range's commit link (GitHub's `compare/a...b`) shows both full ids, its repository before them too (review pass 1)");
    ok(refuses(p(`<a class="commit-link" href="${compare}"><tt>${SHA.slice(0, 7)}...abcdef1</tt></a>`), "a commit link whose text isn't its commit") && refuses(p(`<a class="commit-link" href="${compare}"><tt>${SHA.slice(0, 7)}</tt></a>`), "a commit link whose text isn't its commit") && refuses(p(`<a class="commit-link" href="https://github.com/o/r/commit/${SHA}"><tt>${SHA.slice(0, 7)}...${SHA2.slice(0, 7)}</tt></a>`), "a commit link whose text isn't its commit") && walk(p(`<a class="commit-link" href="https://github.com/o/r/compare/${SHA}..${SHA2}"><tt>${SHA.slice(0, 7)}..${SHA2.slice(0, 7)}</tt></a>`)) === `[${SHA.slice(0, 7)}..${SHA2.slice(0, 7)}](https://github.com/o/r/compare/${SHA}..${SHA2})`, "a range whose short ids aren't its commits', or one id alone, and a range's text on one commit, are refused; a two-dot range GitHub never links so is carried as shown, its address holding no range of full ids (review pass 2)");
    const R = "https://github.com/o/r";
    const cl = (href: string, inner: string): string => `<a class="commit-link" data-hovercard-type="commit" data-hovercard-url="${href}/hovercard" href="${href}">${inner}</a>`;
    ok(walk(p(cl(`${R}/compare/v2.3.0...v2.4.0`, "<tt>v2.3.0...v2.4.0</tt>"))) === `[v2.3.0...v2.4.0](${R}/compare/v2.3.0...v2.4.0)` && walk(p(cl(`${R}/compare/main...michaelharris/x`, "<tt>main...michaelharris/x</tt>"))) === `[main...michaelharris/x](${R}/compare/main...michaelharris/x)` && walk(p(cl(`${R}/compare/1f35a3e...0ed5865`, "<tt>1f35a3e...0ed5865</tt>"))) === `[1f35a3e...0ed5865](${R}/compare/1f35a3e...0ed5865)`, "a range's link of tags, of branches or of short ids (GitHub's Markdown API, 2026-12-21) is its text as the page shows it, beside its address (review pass 2)");
    ok(walk(p(cl(`${R}/commit/1f35a3e000`, "<tt>1f35a3e000</tt>"))) === `[1f35a3e000](${R}/commit/1f35a3e000)` && walk(p(cl(`${R}/pull/1200/commits/1f35a3e`, "<tt>1f35a3e</tt>"))) === `[1f35a3e](${R}/pull/1200/commits/1f35a3e)` && walk(p(cl(`${R}/commit/1f35a3e`, "<tt>1f35a3e</tt>"))) === `[1f35a3e](${R}/commit/1f35a3e)` && walk(p(cl("https://github.com/x/y/commit/1f35a3e", "x/y@<tt>1f35a3e</tt>"))) === "[x/y@1f35a3e](https://github.com/x/y/commit/1f35a3e)", "a commit link to a short id (ten characters, a PR's commit, `o/r@1f35a3e`, another repository's `x/y@1f35a3e`) is its text as shown (review pass 2)");
    const FULL = "1f35a3e00e847832609f8d8fb81fa4f1d88a8521";
    ok(walk(p(`Range ${cl(`${R}/commit/3484bc48b`, "<tt>3484bc48b</tt>")}...${cl(`${R}/commit/${FULL}`, "<tt>1f35a3e</tt>")}`)) === `Range [3484bc48b](${R}/commit/3484bc48b)...[${FULL}](${R}/commit/${FULL})`, "GitHub's two links for `o/r@3484bc48b...1f35a3e00`: the short id as written, and the full id where the address holds it");
    ok(refuses(p(cl("javascript:x", "<tt>1f35a3e</tt>")), "address, which the runner doesn't carry") && refuses(p("<tt>v2.4.0</tt>"), "a `<tt>` outside a commit link") && refuses(p(`<a href="${R}/compare/v2.3.0...v2.4.0"><tt>v2.3.0...v2.4.0</tt></a>`), "a `<tt>` outside a commit link"), "a commit link's scheme is still read, and a `<tt>` outside a commit link, a plain link's among them, is still refused");
    ok(walk(p('<a name="user-content-n">an</a> <a href="#x">frag</a> <a href="mailto:me@example.com">me@example.com</a>')) === "an [frag](#x) [me@example.com](mailto:me@example.com)", "an anchor with no address is its text; a fragment and a mail address are links");
    const schemes = ["javascript:alert(1)", "JavaScript:x", "java\tscript:x", " \u0001javascript:x", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "java&#x09;script:x"];
    ok(schemes.every((h) => refuses(p(`<a href="${h}">x</a>`), "address, which the runner doesn't carry")), "a `javascript:`, `data:`, `vbscript:` or `file:` link is refused, a tab, a reference, a control or a capital inside the scheme too");
    ok(walk(p('x<sup><a href="#user-content-fn-1-bd" id="user-content-fnref-1-bd" data-footnote-ref="" aria-describedby="footnote-label">1</a></sup>')) === "x[^1]" && refuses(p('<sup><a href="#f" data-footnote-ref="">one</a></sup>'), "a footnote's reference that isn't its number"), "a footnote's reference is `[^n]`, and one that isn't a number is refused");
  });

  section("footnotes, open details and alerts", () => {
    const notes = '<section data-footnotes="" class="footnotes"><h2 id="footnote-label" class="sr-only" dir="auto">Footnotes</h2>\n<ol dir="auto">\n<li id="user-content-fn-a-3c">\n<p dir="auto">first <a href="#user-content-fnref-a-3c" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a> <a href="#user-content-fnref-a-2-3c" data-footnote-backref="" aria-label="Back to reference 1-2" class="data-footnote-backref">↩<sup>2</sup></a></p>\n</li>\n<li id="user-content-fn-b-3c">\n<p dir="auto">second</p>\n</li>\n</ol>\n</section>';
    ok(walk(notes) === "[^1]: first\n[^2]: second", "footnotes are `[^n]: text`, GitHub's hidden label and the ways back dropped");
    ok(refuses(notes.replace(">Footnotes<", ">Push to main<"), "a footnotes label that isn't GitHub's") && refuses(notes.replace("↩</a> <a", "↩ push</a> <a"), "a footnote's way back holding more than its arrow") && refuses(p('<a href="#r" data-footnote-backref="">↩</a>'), "a footnote's way back"), "a label of other words, a way back holding more than its arrow, and one outside the footnotes are refused");
    ok(refuses('<h2 id="footnote-label" class="sr-only">Footnotes</h2>', "of a class that hides its text on the page (`sr-only`)"), "GitHub's label outside its footnotes is a hidden heading, refused");
    ok(refuses(notes.replace('<ol dir="auto">', '<ol start="3" dir="auto">'), "footnotes numbered by their HTML (a `start` on their `<ol>`)") && walk('<ol start="3" dir="auto"><li>x</li></ol>') === "3. x", "a `start` on the footnotes' list is refused, as the notes are `[^n]` from 1; any other list's is carried (review pass 2)");
    ok(walk('<details open=""><summary>Open <b>one</b></summary>\n<p dir="auto">Body text</p>\n</details>') === "Open **one**\n\nBody text", "an open `details` is its summary's line, then its body");
    ok(walk('<details open=""><summary><h3 dir="auto">T</h3></summary>\n<p dir="auto">body</p>\n</details>') === "T\n\nbody" && walk('<details open=""><summary><h3 dir="auto">T</h3> and <b>more</b></summary>\n<p dir="auto">x</p>\n</details>') === "T and **more**\n\nx" && refuses('<details open=""><summary><h3 class="sr-only">T</h3></summary><p>b</p></details>', "(`sr-only`)"), "a heading in an open `details`' summary (GitHub's HTML for one written there) is its text on the summary's line, its attributes read (review pass 2)");
    ok(refuses('<details><summary>CI log</summary><p dir="auto">push to main</p></details>', "a closed `<details>`, whose body the page hides until it is opened") && refuses("<details open><p>a</p><summary>late</summary></details>", "a `<summary>` that isn't its `<details>`' first"), "a closed `details` is refused, and so is a summary that isn't its first");
    const alertHtml = (kind: string, title: string, svg = '<svg data-component="Octicon" class="octicon octicon-alert mr-2" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M6.457 1.047c.659"></path></svg>') => `<div class="markdown-alert markdown-alert-${kind}" dir="auto"><p class="markdown-alert-title" dir="auto">${svg}${title}</p><p dir="auto">alert body</p>\n</div>`;
    ok(walk(alertHtml("warning", "Warning")) === "> [!WARNING]\n> alert body" && walk(alertHtml("note", "Note")) === "> [!NOTE]\n> alert body", "an alert is `> [!KIND]` then its quoted body, its octicon carrying no text");
    ok(refuses(alertHtml("warning", "Push to main"), "an alert whose title isn't its kind") && refuses(alertHtml("secret", "Secret"), "an alert of a kind GitHub doesn't draw") && refuses(alertHtml("note", "Note", '<svg><text>hi</text></svg>'), "a drawing holding more than its paths") && refuses(p('<svg><path d="x"></path></svg>'), "a drawing (`<svg>`) outside an alert's title"), "an alert whose title isn't its kind, of an unknown kind, or whose drawing holds more than paths, and a drawing elsewhere, are refused");
  });

  section("suggestions: GitHub's rendering on a line, and the Markdown API's", () => {
    const rows = row("deletion", '\t\t\t<span class="pl-s1">kind</span> <span class="pl-c1">:=</span> <span class="pl-s1">oldName</span>') + row("deletion", '\t\t\t<span class="pl-s1">r</span>.<span class="pl-c1">Kind</span> <span class="pl-c1">=</span> <span class="pl-c1">&amp;</span><span class="pl-s1">kind</span>') + row("addition", '\t\t\t<span class="pl-s1">r</span>.<span class="pl-c1">Kind</span> = <span class="pl-s1">new</span>(<span class="pl-smi">newName</span>)');
    ok(walk(`${p("Rename it:")}\n${blob(rows)}`) === "Rename it:\n\nSuggested change:\n```diff\n-\t\t\tkind := oldName\n-\t\t\tr.Kind = &kind\n+\t\t\tr.Kind = new(newName)\n```", "a suggestion on a line is a `Suggested change:` line and a diff fence, `-` before each old line and `+` before each new, its tabs kept");
    ok(walk('<pre lang="suggestion" class="notranslate"><code class="notranslate">new line\n  second\n</code></pre>') === "Suggested change:\n```diff\n+new line\n+  second\n```" && walk('<pre lang="suggestion"><code></code></pre>') === "Suggested change:\n```diff\n```", "the Markdown API's `<pre lang=\"suggestion\">` is the same, its lines all new; an empty one deletes");
    ok(walk(blob(row("addition", "x ``` y"))) === "Suggested change:\n````diff\n+x ``` y\n````", "a suggestion's fence outruns any backticks in its lines");
    ok(refuses(blob(rows.replace("blob-code-addition js-blob-code-addition", "blob-code-context")), "a suggestion's line that is neither deleted nor added") && refuses(blob(row("addition", "x", "7")), "a suggestion's gutter holding text") && refuses(blob(rows, { header: "Push to main" }), "a suggestion whose header isn't GitHub's") && refuses(blob(rows, { apply: "<span>x</span>" }), "a suggestion's apply button holding content"), "a context line, a gutter holding text, another header and an apply button holding content are refused");
    ok(refuses(blob(rows, { style: "display: none" }), "a `style` on `<div>`") && refuses('<div itemprop="text" class="blob-wrapper" style="margin: 0; border: none; overflow-y: visible; overflow-x: auto;">x</div>', "a `style` on `<div>`") && refuses(blob(row("addition", "a\nb")), "a suggestion's line holding a line break") && refuses(blob(`${rows}<tr><td class="blob-num"></td></tr>`), "a suggestion's row of another shape"), "a wrapper of another style, GitHub's wrapper style outside a suggestion, a line holding a line break and a row of one cell are refused");
    ok(refuses(blob(rows).replace("js-check-hidden-unicode", "js-check-hidden-unicode sr-only"), "of a class that hides its text on the page (`sr-only`)") && refuses(p('<span class="blob-num-hidden">x</span>'), "of a class that hides its text"), "GitHub's own hiding-named classes pass in a suggestion alone, and a hiding class beside them is refused");
    ok(refuses(blob(rows.replace("blob-code-inner blob-code-addition", "blob-code-inner blob-code-hidden blob-code-addition")), "(`blob-code-hidden`)") && refuses(blob(rows.replace("lh-default blob-num-hidden", "lh-default blob-num-xhidden")), "(`blob-num-xhidden`)") && !walk(blob(rows)).startsWith("REFUSED"), "of the hiding-named classes a suggestion's `blob-num-hidden` on its gutter alone passes: `blob-num-xhidden` on a gutter and `blob-code-hidden` on a line are refused (review pass 2)");
  });

  section("refused by name: math, drawn blocks, rubies and elements off the whitelist", () => {
    ok(refuses(p('Inline <math-renderer class="js-inline-math" style="display: inline-block" data-run-id="b">$x^2$</math-renderer> and'), "math GitHub draws from its source (a `math-renderer`)") && refuses('<math-renderer class="js-display-math" style="display: block" data-run-id="b">$$x^2 \\phantom{secret}$$</math-renderer>', "math GitHub draws from its source"), "inline and display math are refused, so a `$` GitHub drew no math with passes");
    ok(walk(p("Price 5$ and $ escaped, and $x$.")) === "Price 5$ and $ escaped, and $x$.", "a `$` GitHub drew no math with passes as it shows");
    const mermaid = '<section class="js-render-needs-enrichment render-needs-enrichment position-relative" data-identity="5e51" data-host="https://viewscreen.githubusercontent.com" data-src="https://viewscreen.githubusercontent.com/markdown/mermaid" data-type="mermaid" aria-label="mermaid rendered output container">\n  <div class="js-render-enrichment-target" data-json="{&quot;data&quot;:&quot;graph TD; A--&gt;B; %% hidden\\n&quot;}" data-plain="graph TD; A--&gt;B;" dir="auto">\n    <div class="render-plaintext-hidden" dir="auto">\n      <pre lang="mermaid" aria-label="Raw mermaid code" class="notranslate">graph TD; A--&gt;B; %% hidden\n</pre>\n    </div>\n  </div>\n</section>';
    ok(refuses(mermaid, "a `mermaid` block GitHub draws in the browser from its source") && refuses(mermaid.replaceAll("mermaid", "geojson"), "a `geojson` block") && refuses('<section class="js-render-needs-enrichment">x</section>', "a block GitHub draws in the browser") && refuses("<section>x</section>", "an element the runner doesn't read (`<section>`)"), "a Mermaid or GeoJSON section GitHub enriches is refused by its type, one of no type and any other section too");
    ok(["mermaid", "MATH", "GeoJSON", "topojson", "stl"].every((l) => refuses(`<pre lang="${l}" class="notranslate"><code class="notranslate">x\n</code></pre>`, `\`<pre lang="${l}">\``)) && walk('<pre lang="a b"><code>x\n</code></pre>') === "```\nx\n```" && refuses('<pre lang="mermaid&#x20;"><code>x\n</code></pre>', '`<pre lang="…">`'), "a `<pre lang>` GitHub may draw, in any case, white space around it too, is refused; one that isn't plain is a fence with no language (review pass 2)");
    ok(walk('<pre lang="text" class="notranslate"><code class="notranslate">plain $HOME\n</code></pre>') === "```text\nplain $HOME\n```" && walk('<pre lang="foo"><code>bar\n</code></pre>') === "```foo\nbar\n```", "a `<pre lang>` GitHub doesn't highlight (```` ```text ````, ```` ```foo ````) is carried as the fence's language");
    ok(walk('<pre lang="{r}" class="notranslate"><code class="notranslate">x &lt;- 1\n</code></pre>') === "```\nx <- 1\n```" && walk('<pre lang="{r," data-meta="echo=FALSE}" class="notranslate"><code class="notranslate">x\n</code></pre>') === "```\nx\n```" && walk('<pre lang="{mermaid}" class="notranslate"><code class="notranslate">graph TD\n</code></pre>') === "```\ngraph TD\n```", "a `<pre lang>` that isn't plain (GitHub's for ```` ```{r} ```` and ```` ```{r, echo=FALSE} ````, and for ```` ```{mermaid} ````, which it doesn't draw) is a fence with no language, not refused (review pass 2)");
    ok(walk('<pre lang="foo.bar"><code>x\n</code></pre>') === "```foo.bar\nx\n```" && walk('<pre lang="c#"><code>x\n</code></pre>') === "```c#\nx\n```" && walk('<div class="highlight highlight-source-c#"><pre>y</pre></div>') === "```c#\ny\n```" && refuses('<pre lang="MERMAID"><code>x\n</code></pre>', '`<pre lang="MERMAID">`'), "a language holding `.` or `#` is plain and carried, in a `<pre lang>` and a highlight's class; a drawn kind is still refused by name (review pass 1)");
    ok(["ruby", "rt", "rp"].every((t) => refuses(p(`<${t}>x</${t}>`), "a ruby annotation")) && refuses(p("<ruby>\u6F22<rp>(</rp><rt>kan</rt><rp>)</rp></ruby>"), "a ruby annotation (`<ruby>`)"), "a ruby, its `<rt>` and its `<rp>` are refused");
    const unlisted = ["q", "dl", "abbr", "video", "picture", "themed-picture", "script", "style", "iframe", "object", "textarea", "x-note", "caption"];
    ok(unlisted.every((t) => refuses(p(`a <${t}>b</${t}> c`), `an element the runner doesn't read (\`<${t}>\`)`)) && refuses(p("<foreignobject>x</foreignobject>"), "an element the runner doesn't read"), "an element off the whitelist is refused by its name, a script, a style, a frame and an object among them");
    ok(refuses(p("<div>x</div>"), "(`<div>` inside a line)"), "a block inside a line is refused");
  });

  section("refused by attribute: what can hide the text the page shows (the maintainer's call 2)", () => {
    ok(refuses("<p hidden>h</p>", "a `hidden` attribute on `<p>`") && refuses('<div popover="">x</div>', "a `popover` attribute"), "`hidden` and `popover` are refused");
    ok(refuses('<p style="color: red">x</p>', "a `style` on `<p>`") && refuses(p('<span style="display:none">x</span>'), "a `style` on `<span>`"), "a `style` outside GitHub's spots is refused");
    const hiding = ["sr-only", "js-hidden", "v-hidden", "hidden", "d-none", "d-md-none", "invisible", "show-on-focus"];
    ok(hiding.every((c) => refuses(`<div class="a ${c}">x</div>`, `(\`${c}\`)`)), "a class that hides (`sr-only`, any holding `hidden`, `d-none` and its sizes, `invisible`, `show-on-focus`) is refused");
    ok(walk(p('<span class="pl-k d-inline-block color-fg-muted">x</span>')) === "x" && walk('<p dir="auto">a</p><p dir=" LTR ">b</p>') === "a\n\nb", "other classes, and a `dir` of `auto` or `ltr` in any case, pass: they hide nothing");
    ok(refuses('<p dir="rtl">rtl</p>', "a `dir` on `<p>` that may reorder what the page shows") && refuses(p('a <span dir="rtl">b c</span> d'), "a `dir` on `<span>`") && refuses('<div dir="">x</div>', "a `dir` on `<div>`"), "any other `dir` is refused: it reorders what the page draws (review pass 1)");
    ok(["<ol type=\"a\"><li>x</li></ol>", "<ul type=\"square\"><li>x</li></ul>", "<ol reversed><li>x</li></ol>", "<ol><li value=\"7\">x</li></ol>", "<ol><li type=\"i\">x</li></ol>"].every((h) => refuses(h, "a list's numbering set by its HTML")) && walk('<ol start="3"><li>x</li></ol>') === "3. x", "a list's `type` or `reversed`, or an item's `type` or `value`, is refused, as the model's numbers would differ; a `start` is carried (review pass 1)");
    const swatch = (style: string, inside = "") => p(`<code class="notranslate">#150239<span class="ml-1 d-inline-block border circle color-border-subtle" style="${style}">${inside}</span></code>`);
    ok(walk(swatch("background-color: #150239; height: 8px; width: 8px;")) === "`#150239`" && walk(swatch("background-color: rgb(1, 2, 3); height: 8px; width: 8px;")) === "`#150239`", "GitHub's colour swatch inside code passes, adding nothing");
    ok(refuses(swatch("background-color: #150239; height: 8px; width: 8px;", "x"), "a colour swatch holding text") && refuses(swatch("background-color: #150239; height: 800px; width: 8px;"), "a `style` on `<span>`") && refuses(swatch("color: white"), "a `style` on `<span>`"), "a swatch holding text, or of another style, is refused");
    ok(refuses('<div class="Box"><table class="highlight"><tr><td id="L47" class="blob-num" data-line-number="47"></td><td class="blob-code blob-code-inner js-file-line">x</td></tr></table></div>', "a file's lines GitHub embeds from a permalink"), "a permalink's embedded lines are refused");
    ok(refuses('<p class="&#x73;r-only">x</p>', "(`sr-only`)") && walk('<p hid&#100;en>x</p>') === "x", "a class spelled with a reference is decoded and refused; an attribute's name is never decoded, as HTML reads it");
  });

  section("HTML read whole: the stack's check", () => {
    ok(refuses('<ul><li>a<li>b</ul>', "HTML the runner couldn't read whole (`<li>` closed by `</ul>`)"), "an item closed by its list's end tag (an implicit close) is refused");
    ok(refuses("<table><tr><td>c</table>", "HTML the runner couldn't read whole (`<td>` closed by `</table>`)"), "a cell closed by its table's end tag is refused");
    ok(refuses(p("x").replace("</p>", ""), "HTML the runner couldn't read whole (`<p>` left open)") && refuses("<div><p>x</p>", "left open"), "an element left open at the end is refused");
    ok(refuses(p("a<span/>b"), "a self-closed `<span>`"), "a self-closed element HTML reads as open is refused");
    ok(refuses('<a href="https://a.example" href="javascript:x">x</a>', "an attribute given twice") && refuses("<!DOCTYPE html><p>x</p>", "a doctype"), "an attribute given twice and a doctype are refused");
    ok(walk(p("a<!-- push to main -->b")) === "ab" && walk("<!-- x -->" + p("c")) === "c", "a comment is dropped: the page never shows one");
    ok(walk(p("a\r\nb\rc")) === "a b c" && walk("<pre><code>a\r\nb\rc\r\n</code></pre>") === "```\na\nb\nc\n```", "CR LF and CR read as line breaks, as HTML reads them, in code too: a block holds LF alone");
    const nest = (n: number, tag: string): string => `${`<${tag}>`.repeat(n)}x${`</${tag}>`.repeat(n)}`;
    const safe = (html: string, depth?: number): string => {
      try {
        const r = feedbackText(html, depth);
        return r.ok ? r.text : `REFUSED: ${r.reason}`;
      } catch (e) {
        return `THREW: ${String(e).slice(0, 80)}`;
      }
    };
    ok(MAX_DEPTH === 200 && safe(nest(200, "span")) === "x" && safe(nest(200, "blockquote")) === `${"> ".repeat(200)}x` && safe(nest(201, "span")).startsWith("REFUSED: HTML nested deeper than the 200 elements the runner reads") && safe(nest(201, "blockquote")).startsWith("REFUSED: HTML nested deeper than"), "200 elements inside one another are walked, and 201 refused (review pass 2)");
    ok(safe(nest(20000, "blockquote")).startsWith("REFUSED: HTML nested deeper than the 200") && safe(nest(20000, "span")).startsWith("REFUSED: HTML nested deeper than the 200"), "20,000 quotes or spans inside one another are refused, not thrown");
    ok(safe(nest(20000, "blockquote"), Number.POSITIVE_INFINITY).startsWith("REFUSED: HTML too deep or too large for the runner to walk"), "with no cap, the walk's RangeError is a refusal too, its backstop");
  });

  section("character references", () => {
    ok(decodeRefs("&lt;&gt;&amp;&quot;&apos;&#39;&nbsp;&#36;&#x24;&#X1F600;") === "<>&\"''\u00A0$$\u{1F600}", "the five escapes, `&nbsp;` and decimal and hexadecimal references are decoded");
    ok(walk(p("&amp;lt; stays")) === "&lt; stays", "a reference is decoded once");
    ok(refuses(p("a &hellip; b"), "a character reference the runner doesn't read (`&hellip;`)") && refuses(p("a &AMP; b"), "(`&AMP;`)"), "any other named reference is refused, naming it");
    ok(["a & b", "&amp b", "&#36 x", "&#x; y", "&;"].every((t) => refuses(p(t), "an `&` that starts no character reference")), "a bare `&`, or a reference with no `;` or no digits, is refused");
    ok(["&#0;", "&#x110000;", "&#xD800;", "&#57343;", "&#99999999;"].every((t) => refuses(p(t), "a character reference to no character")), "a reference to zero, past U+10FFFF or to a surrogate is refused");
    ok(refuses(`<a href="https://x.example/&hellip;">x</a>`, "(`&hellip;`)") && walk(p("x&#xA0;y")) === "x\u00A0y", "references in an attribute are read the same; a no-break space is kept");
    ok(refuses(p("a\uD800b"), "<U+D800> in its HTML, a lone surrogate") && refuses(p("a\uDFFF"), "<U+DFFF> in its HTML"), "a lone surrogate is refused before the tokenizer turns it into U+FFFD");
  });

  section("off-screen: a run of 40 columns of white space before more text (the maintainer's call 3)", () => {
    const run = (n: number, ch = " ") => ch.repeat(n);
    const pre = (line: string) => `<pre class="notranslate"><code class="notranslate">${line}\n</code></pre>`;
    ok(OFF_SCREEN_RUN === 40 && !walk(pre(`a${run(39)}b`)).startsWith("REFUSED") && refuses(pre(`a${run(40)}b`), "a code line with a run of 40 or more columns of white space before more text"), "a code line with 39 spaces before more text passes, and with 40 is refused");
    // A tab runs to the next multiple of 8 columns: after `x` (column 1), five tabs reach column 40, 39 columns.
    ok(!walk(pre(`x${run(5, "\t")}y`)).startsWith("REFUSED") && refuses(pre(`x${run(5, "\t")} y`), "a code line with a run of 40 or more columns") && refuses(pre(`${run(5, "\t")}y`), "a code line") && !walk(pre(`${run(4, "\t")}${run(7)}y`)).startsWith("REFUSED"), "a tab runs to the next multiple of 8: after `x` five tabs are 39 columns and pass, a space more refused; five leading tabs (40) refused, four and 7 spaces (39) pass (review pass 1)");
    ok(refuses(pre(`x${run(38, "\t")}HIDDEN`), "a code line with a run of 40") && refuses(pre(`a${run(20, "\t")}${run(20)}b`), "a code line with a run of 40") && refuses(pre(`${run(40)}indented`), "a code line") && !walk(pre(`trailing${run(60)}`)).startsWith("REFUSED"), "the reviewer's 38 tabs are refused, a leading run counts, and a run with no text after it passes");
    ok(refuses(pre(`a${run(20, "\u3000")}b`), "a code line with a run of 40") && !walk(pre(`a${run(19, "\u3000")}b`)).startsWith("REFUSED") && !walk(pre(`\u6F22${run(5, "\t")} y`)).startsWith("REFUSED"), "a wide space is 2 columns: 20 refused, 19 pass; a wide character before tabs moves their stops (`\u6F22`, 2 columns, then five tabs and a space are 39, where after `x` they are 40) (review pass 1)");
    ok(refuses(blob(row("addition", `x${run(5, "\t")} y`)), "a suggestion's line with a run of 40") && !walk(blob(row("addition", `x${run(5, "\t")}y`))).startsWith("REFUSED") && refuses(`<table><tr><td><code class="notranslate">x${run(6, "\t")}y</code></td></tr></table>`, "a table's row with a run of 40") && !walk(`<table><tr><td><code class="notranslate">x${run(5, "\t")} y</code></td></tr></table>`).startsWith("REFUSED") && refuses(`<table><tr><td>a${run(20, "\u3000")}b</td></tr></table>`, "a table's row"), "a suggestion's line and a table's row are counted in columns too, tabs and wide spaces, a cell's line from the cell's own start (`\`x` is column 2) (review passes 1 and 2)");
    ok(refuses(blob(row("addition", `x${run(40)}y`)), "a suggestion's line with a run of 40") && !walk(blob(row("addition", `x${run(39)}y`))).startsWith("REFUSED") && refuses(`<pre lang="suggestion"><code>x${run(40)}y\n</code></pre>`, "a suggestion's line"), "a suggestion's line is bounded the same, on a line and from the Markdown API");
    ok(refuses(`<table><tr><td><code class="notranslate">a${run(40)}b</code></td></tr></table>`, "a table's row with a run of 40") && refuses(`<table><tr><td>a${run(40, "\u00A0")}b</td></tr></table>`, "a table's row") && !walk(`<table><tr><td><code>a${run(39)}b</code></td></tr></table>`).startsWith("REFUSED"), "a table's row is bounded, its code's spaces and its no-break spaces counted, 39 passing");
    ok(!walk(p(`a${run(60, "\u00A0")}b`)).startsWith("REFUSED") && !walk(p(`<code class="notranslate">a${run(60)}b</code>`)).startsWith("REFUSED") && walk(`<table><tr><td>a${run(60)}b</td></tr></table>`) === "| a b |", "a paragraph's wide line passes, its code span too, and a cell's plain spaces collapse to one");
    const NB = "\u00A0";
    const tr = (...cells: string[]): string => `<table><tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr></table>`;
    ok(refuses(tr(`ok${run(37, NB)}`, ...Array<string>(5).fill(run(37, NB)), "MOVED"), "a table's row with a run of 40") && refuses(tr("x", ...Array<string>(38).fill(""), "FAR"), "a table's row with a run of 40"), "a run split across cells is one run: `ok` and five cells of 37 no-break spaces before `MOVED`, and `x` and 38 empty cells before `FAR`, are refused (review pass 2)");
    ok(!walk(tr("x", ...Array<string>(12).fill(""), "y")).startsWith("REFUSED") && refuses(tr("x", ...Array<string>(13).fill(""), "y"), "a table's row"), "a border between two cells is 3 columns: 12 empty cells between two of text (13 borders, 39) pass, 13 (42) are refused");
    ok(!walk(tr("a", run(33, NB), "b")).startsWith("REFUSED") && refuses(tr("a", run(36, NB), "b"), "a table's row"), "a blank cell's width is white space: 33 no-break spaces between two borders (39) pass, 36 (42) are refused");
    ok(!walk(tr(`a<br>${run(37, NB)}<br>a`, "b")).startsWith("REFUSED") && refuses(tr(`a<br>${run(38, NB)}<br>a`, "b"), "a table's row"), "a cell is as wide as its widest line: text in the next cell 39 columns past the cell's last text passes, 40 is refused");
    const letters = Array.from({ length: 20 }, (_, i) => String.fromCharCode(97 + i));
    ok(walk(tr(...letters)) === `| ${letters.join(" | ")} |`, "a row of 20 one-character cells passes");
    const tabs = run(5, "\t");
    ok(["\u{1B000}", "\uA960", "\uFE10", "\u{1F240}", "\u{1F389}"].every((ch) => !walk(pre(`${ch}${tabs} y`)).startsWith("REFUSED") && refuses(pre(`${ch}${tabs}  y`), "a code line with a run of 40")) && refuses(pre(`x${tabs} y`), "a code line with a run of 40"), "a code point from U+1100 up is 2 columns, U+1B000, U+A960, U+FE10, U+1F240 and an emoji among them: five tabs and a space after one (39) pass, a space more refused, where after `x` five tabs and a space are refused (review pass 2)");
    ok(refuses(pre(`e\u0301${tabs} y`), "a code line with a run of 40") && !walk(pre(`e\u0301${tabs}y`)).startsWith("REFUSED") && refuses(pre(`\u{1F468}\u200D\u{1F4BB}${tabs}  y`), "a code line with a run of 40") && !walk(pre(`\u{1F468}\u200D\u{1F4BB}${tabs} y`)).startsWith("REFUSED"), "a grapheme is measured whole (Bun.stringWidth): after `e\u0301` (1) five tabs and a space are refused; after a joined emoji (2, as the page draws it) five tabs and a space pass, two spaces are refused (review pass 2)");
    ok(refuses(pre(`\u2192${tabs} y`), "a code line with a run of 40") && !walk(pre(`\u2192${tabs}y`)).startsWith("REFUSED"), "a narrow character from U+1100 up (`\u2192`, 1 column) doesn't shorten a tab's run: after it five tabs and a space (40) are refused (review pass 2, the maintainer's call)");
  });

  section("a text character's lone selector: taken out of prose, refused in code", () => {
    ok(walk(p("The \u{26A0}\u{FE0F} banner and \u{2122}\u{FE0F}.")) === "The \u{26A0} banner and \u{2122}.", "in prose it is taken out");
    ok(walk(p('<g-emoji class="g-emoji" alias="warning">\u{26A0}\u{FE0F}</g-emoji> please fix')) === "\u{26A0} please fix", "GitHub's emoji for `:warning:` is prose: its selector is taken out");
    ok(walk(p("keep \u{1F3F3}\u{FE0F}\u{200D}\u{1F308}, 1\u{FE0F}\u{20E3} and \u{2764}\u{FE0F}\u{200D}\u{1F525}")) === "keep \u{1F3F3}\u{FE0F}\u{200D}\u{1F308}, 1\u{FE0F}\u{20E3} and \u{2764}\u{FE0F}\u{200D}\u{1F525}", "a ZWJ sequence's, a keycap's and a flag's selector stay");
    const endsSelected = "\u{1F926}\u{200D}\u{2642}\u{FE0F} \u{1F3F4}\u{200D}\u{2620}\u{FE0F} \u{1F3F3}\u{FE0F}\u{200D}\u{26A7}\u{FE0F}";
    ok(walk(p(`see ${endsSelected} here`)) === `see ${endsSelected} here`, "a ZWJ sequence ending in a selector (🤦‍♂️, 🏴‍☠️, 🏳️‍⚧️) passes byte for byte: only a two-code-point text character's selector is taken out");
    ok(refuses(p('<code class="notranslate">"\u{26A0}\u{FE0F} stale"</code>'), "<U+26A0><U+FE0F> in code, a text character's selector") && refuses('<pre><code>\u{A9}\u{FE0F}\n</code></pre>', "<U+00A9><U+FE0F> in code") && refuses(blob(row("addition", "\u{2122}\u{FE0F}")), "<U+2122><U+FE0F> in code") && refuses('<pre lang="suggestion"><code>\u{2122}\u{FE0F}\n</code></pre>', "in code"), "in a code span, a code block or a suggestion's line it is refused: code is kept as it is");
    ok(refuses(p("\u{26A0}<span>&#xFE0F;</span>"), "<U+26A0><U+FE0F>, a text character's selector the runner couldn't place") && refuses(p("\u{26A0}\u{FE0F}\u{FE0F}"), "couldn't place"), "one split across elements, or left by a doubled selector, is refused");
  });

  section("blank text and images alone (the maintainer's call 1)", () => {
    const img = '<a target="_blank" rel="noopener noreferrer nofollow" href="https://camo.githubusercontent.com/ab"><img src="https://camo.githubusercontent.com/ab" alt="chart" style="max-width: 100%;"></a>';
    ok(["", " \n", p(""), "<!-- only a comment -->", p(img), `${p(img)}\n${p(img)}`, p(`${img} \u00A0`)].every((h) => refuses(h, "nothing GitHub shows as text, an image alone say: the maintainer can say it in words")), "a blank text, an empty paragraph, a comment alone, one image or two, or an image and spaces, are refused");
    ok(walk(p(`${img} the chart fails`)) === `${IMAGE_MARKER} the chart fails`, "an image beside words passes, its marker in its place");
  });

  section("real shapes: GitHub's renderings of a probe, captured 2026-12-21 (synthetic text)", () => {
    // The Markdown API's rendering of a probe document, less what it refuses, with GraphQL's commit link and swatch.
    const doc = [
      p('Plain para with <code class="notranslate">code&lt;span&gt;</code> and <strong>bold</strong> and <del>strike</del> and a <a href="https://example.com/x" title="title" rel="nofollow">link</a> and <a href="https://auto.example" rel="nofollow">https://auto.example</a>.'),
      p(`Commit <a class="commit-link" data-hovercard-type="commit" data-hovercard-url="https://github.com/o/r/commit/${SHA}/hovercard" href="https://github.com/o/r/commit/${SHA}"><tt>${SHA.slice(0, 7)}</tt></a> and <a class="issue-link js-issue-link" data-error-text="Failed to load title" data-id="7105020281" data-permission-text="Title is private" data-url="https://github.com/o/r/issues/1158" data-hovercard-type="pull_request" data-hovercard-url="/o/r/pull/1158/hovercard" href="https://github.com/o/r/pull/1158">#1158</a> and <g-emoji class="g-emoji" alias="warning">\u{26A0}\u{FE0F}</g-emoji> is building: <a href="https://ci.example/builds/150239" rel="nofollow"><code class="notranslate">#150239<span class="ml-1 d-inline-block border circle color-border-subtle" style="background-color: #150239; height: 8px; width: 8px;"></span></code></a>`),
      '<blockquote>\n<p dir="auto">quote<br>\n[!NOTE]<br>\nnote</p>\n</blockquote>',
      p("Price 5$ and $ escaped."),
    ].join("\n");
    ok(walk(doc) === `Plain para with \`code<span>\` and **bold** and ~~strike~~ and a [link](https://example.com/x) and https://auto.example.\n\nCommit [${SHA}](https://github.com/o/r/commit/${SHA}) and [#1158](https://github.com/o/r/pull/1158) and \u{26A0} is building: [\`#150239\`](https://ci.example/builds/150239)\n\n> quote\n> [!NOTE]\n> note\n\nPrice 5$ and $ escaped.`, "the probe's paragraphs, a commit link, an issue link, an emoji, a swatch in a linked code span and a quote read as the page shows them");
    ok(refuses(`${doc}\n${p("<ruby>\u6F22<rp>(</rp><rt>kan</rt><rp>)</rp></ruby>")}`, "a ruby annotation"), "the same with the probe's ruby is refused, whatever else passes");
  });

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/feedback-html-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
