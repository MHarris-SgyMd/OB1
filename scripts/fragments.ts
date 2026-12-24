/**
 * fragments.ts — read and validate a changes/smd-NNNN.md release fragment
 * (SMD-1804), or one pull request's changes/smd-NNNN-<piece>.md (SMD-4630).
 *
 * One definition of what a fragment is — its parts AND its rules
 * (fragmentProblems) — shared by the check that validates them
 * (check-consistency.ts, check 16) and the release step that consumes
 * them (assemble-release.ts), so the two cannot disagree and a cut refuses
 * what CI would (SMD-1917). Plain string work, no Bun API.
 */
import { FRAGMENT, ticketsOf } from "./changes-index.ts";
import { MECHANISMS } from "./commit-grammar.ts";

/** Front matter as parsed: a scalar per key, or a list for `[a, b]` / `- item` forms. */
export type FragmentFrontMatter = Record<string, string | string[]>;

/** Split `---` front matter and the body of a fragment; null if no front matter. */
export function parseFragment(text: string): { fm: FragmentFrontMatter; body: string } | null {
  // An editor's byte-order mark or CRLF endings are not a missing front matter.
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
  if (!m) return null;
  const fm: FragmentFrontMatter = {};
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].replace(/\s+#.*$/, "").trim(); // an inline `# comment` (the README's template carries them) is not the value
    if (val === "") {
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(lines[++i].replace(/^\s*-\s+/, "").replace(/\s+#.*$/, "").trim());
      fm[key] = items;
    } else if (val.startsWith("[")) {
      fm[key] = val.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } else {
      fm[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  return { fm, body: m[2] };
}

/**
 * The record section's heading: `## Record` since SMD-3765, `## FORK` before it.
 * Both are read, so a fragment written before the rename needs no edit; one
 * fragment carrying both is refused (fragmentProblems).
 */
export const RECORD_HEADINGS = ["Record", "FORK"];

/**
 * A `## <name>` body from a fragment: null when the heading is absent, "" when it
 * is there and empty. `## Changelog` runs to the next `## `; the record (`## Record`,
 * or `## FORK`) runs to the END of the file — it may carry `## ` sub-headings of
 * its own, as changes 19 and 79 do, so a second-level heading cannot end it (a
 * Changelog placed after it is refused by fragmentProblems).
 */
export function fragmentSection(body: string, name: string): string | null {
  const toEnd = RECORD_HEADINGS.includes(name);
  const m = new RegExp(`(?:^|\\n)## ${name}[ \\t]*(?:\\n|$)([\\s\\S]*?)${toEnd ? "$" : "(?=\\n## |$)"}`).exec(body);
  if (!m) return null;
  const text = m[1].trim();
  return !toEnd && text.startsWith("## ") ? "" : text; // an empty section: the lazy capture ran into the next heading
}

/**
 * The heading a fragment's record sits under — `Record`, or `FORK` in one written
 * before SMD-3765 — or null with neither. With both, the first in the file: a
 * later one is the record's own sub-heading (refused, but read whole until then).
 */
export function recordHeading(body: string): string | null {
  const at = RECORD_HEADINGS.map((h) => [h, headingAt(body, h)] as const).filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]);
  return at.length ? at[0][0] : null;
}

/** A fragment's record body: under `## Record`, or `## FORK` in one written before SMD-3765. */
export function fragmentRecord(body: string): string | null {
  const h = recordHeading(body);
  return h === null ? null : fragmentSection(body, h);
}

/**
 * Where a `## <name>` heading starts in a fragment's body, or -1. A fenced block
 * is blanked first, offsets kept: a record that quotes a fragment's `## FORK`
 * in a ``` fence has not got a second record heading.
 */
function headingAt(body: string, name: string): number {
  const unfenced = body.replace(/^```[\s\S]*?^```/gm, (m) => m.replace(/[^\n]/g, " "));
  return unfenced.search(new RegExp(`(?:^|\\n)## ${name}[ \\t]*(?:\\n|$)`));
}

/**
 * A record's title: its first line, a heading mark off (check 16 refuses one;
 * the writer strips it anyway). What the cut writes after `# N. `, and what
 * check 15 holds to one record (SMD-4630).
 */
export function recordTitle(record: string): string {
  return record.trim().split("\n")[0].replace(/^#+\s*/, "").trim();
}

export const FRAGMENT_TYPES = new Set(["added", "changed", "deprecated", "removed", "fixed", "security"]);
export const BUMPS = new Set(["major", "minor", "patch"]);

/** The cells changes/README.md gives the header of a record's review table ("The shape of the record"). */
export const REVIEW_TABLE_HEADER = ["Pass", "Finding", "Caught", "Fix"];

/**
 * The review tables that are not read (SMD-5025): each was written before the
 * rule below was held, and says otherwise than the page does (`cold read`,
 * `Caught by`, a header in lower case). changes/README.md lets a table begun
 * before SMD-4874 keep its own words, and a merged record is history. When a
 * table was begun is in git's history alone, so the tables are named: by their
 * fragment's file and by a mark of the table itself (tablePrint: its header
 * line and its first row), since a file's name is not the table's. A name
 * comes back after a release (smd-2435.md was numbered at 2.0.0 and merged
 * anew a fortnight later), and a later pull request may add a table to a
 * merged fragment: neither is the table named here, and each is read.
 *
 * Named: the 79 review tables that differed in 69 fragments on main at
 * 5f993955, three of them begun after SMD-4874 merged (in smd-4087-cut-3c-2b,
 * smd-4715-pr-5 and smd-4867), those of the seven pull requests of SMD-4446's
 * third piece, one each, begun before SMD-4874 and open as this is written, and
 * smd-5032's, begun after it and merged at d706297a while this was in review,
 * with a word of its own in one Caught cell.
 *
 * A name whose file is not in changes/ is passed over: not merged yet, or
 * numbered by a release, after which the entry exempts nothing and stays
 * until it is taken out. Check 16 refuses an entry whose file is there
 * without the table, or with the table as the page gives it, and a name or
 * a mark given twice; the list may be emptied at any time that leaves the
 * checker passing.
 */
export const REVIEW_TABLE_ENTRIES: readonly (readonly [name: string, marks: readonly string[]])[] = [
  ["smd-2298.md", ["32ef545c"]],
  ["smd-2435-pr-3c-2.md", ["f8d419aa"]],
  ["smd-2435-pr-3c-3.md", ["b834a8a0"]],
  ["smd-2929-pr-2b.md", ["a76873f9"]],
  ["smd-2929.md", ["c22ae859"]],
  ["smd-3318.md", ["d34e320f"]],
  ["smd-3319-pr-2.md", ["3e5c8764"]],
  ["smd-3319-pr-3.md", ["ed6f2e17"]],
  ["smd-3319.md", ["40715da7"]],
  ["smd-3320-pr-2.md", ["69ba3a85"]],
  ["smd-3320.md", ["0373ae19"]],
  ["smd-3379.md", ["b3929f69", "19826ab3", "9cf262c5"]],
  ["smd-3656.md", ["d2f515a9"]],
  ["smd-3887.md", ["58b65eab"]],
  ["smd-4087-cut-3b-3c.md", ["1f0c9ef9"]],
  ["smd-4087-cut-3b-3d.md", ["a72add5a"]],
  ["smd-4087-cut-3c-1.md", ["22b4b32f"]],
  ["smd-4087-cut-3c-2a.md", ["53ab30e9"]],
  ["smd-4087-cut-3c-2b.md", ["a6e629c8"]],
  ["smd-4087.md", ["d19ca93c"]],
  ["smd-4338.md", ["ec32241f", "b14a04aa", "3192f64e"]],
  ["smd-4378.md", ["58c97286"]],
  ["smd-4382.md", ["8d7dfab2"]],
  ["smd-4384.md", ["3935a728"]],
  ["smd-4440.md", ["bf6b3f9b"]],
  ["smd-4446-pr-3a-1.md", ["8eafda19"]],
  ["smd-4446-pr-3a-2.md", ["291ba4fe"]],
  ["smd-4446-pr-3a-3.md", ["f15c2316"]],
  ["smd-4446-pr-3c-1.md", ["001f1b45"]],
  ["smd-4446-pr-3c-2.md", ["fdacbd9b"]],
  ["smd-4446-pr-3c-3.md", ["dc4ce3bf"]],
  ["smd-4446-pr-3d-1.md", ["d4aa0cda"]],
  ["smd-4446.md", ["b1a67456"]],
  ["smd-4458.md", ["21f98610"]],
  ["smd-4459.md", ["94b38dd5"]],
  ["smd-4468.md", ["cd201f35"]],
  ["smd-4493-pr-3b.md", ["774e1323"]],
  ["smd-4493-pr-4a.md", ["da8389de"]],
  ["smd-4493-pr-4b-1.md", ["8b628e69"]],
  ["smd-4493-pr-4b-2.md", ["e3b8a6e8"]],
  ["smd-4493.md", ["baee529f"]],
  ["smd-4495.md", ["9923087b"]],
  ["smd-4513.md", ["2bbabd7c"]],
  ["smd-4540.md", ["03e2a434", "71328229"]],
  ["smd-4574.md", ["d1be063a"]],
  ["smd-4589.md", ["a9b7e2c0"]],
  ["smd-4594.md", ["a33b48ec", "bffc62ef"]],
  ["smd-4596.md", ["5f153b01", "576bc825", "88465883"]],
  ["smd-4599.md", ["b64c85b3"]],
  ["smd-4605.md", ["269bd69b"]],
  ["smd-4607.md", ["0cd1c576"]],
  ["smd-4627.md", ["e39057d7"]],
  ["smd-4635.md", ["1b94aee1"]],
  ["smd-4715-pr-1.md", ["48551c19"]],
  ["smd-4715-pr-2.md", ["0cf52251"]],
  ["smd-4715-pr-3.md", ["4b4d6661"]],
  ["smd-4715-pr-4.md", ["69ecf0d0"]],
  ["smd-4715-pr-5.md", ["cf4d5c12"]],
  ["smd-4716.md", ["3718405d"]],
  ["smd-4717.md", ["a5a3faa3"]],
  ["smd-4718.md", ["ab1ead0d"]],
  ["smd-4721.md", ["5aa13297", "94f17444", "cc5ad301"]],
  ["smd-4723.md", ["0421015c"]],
  ["smd-4730.md", ["72542120"]],
  ["smd-4739-part-1.md", ["c51cd824"]],
  ["smd-4743.md", ["278afea0"]],
  ["smd-4748.md", ["c0c31949"]],
  ["smd-4749.md", ["06035d42"]],
  ["smd-4750.md", ["ecc7b2b2"]],
  ["smd-4768.md", ["7b2f08e2"]],
  ["smd-4769.md", ["af7763ba"]],
  ["smd-4773.md", ["afc50a17"]],
  ["smd-4781.md", ["e355c1df"]],
  ["smd-4812.md", ["4f2e1069"]],
  ["smd-4838.md", ["b2c9377b"]],
  ["smd-4867.md", ["41b35a60"]],
  ["smd-5032.md", ["8f1a574e"]],
];
/** REVIEW_TABLE_ENTRIES by fragment: the marks of the review tables in it that are not read. */
export const REVIEW_TABLES_BEFORE: ReadonlyMap<string, readonly string[]> = new Map(REVIEW_TABLE_ENTRIES);

/**
 * A table row's cells, as GitHub's tables split a row (GFM, "Tables"): at each
 * `|` with no backslash right before it, however many stand there, so `\|` is
 * a pipe in a cell and so is the pipe of `\\|`: cmark-gfm takes a cell as the
 * longest run of escaped characters and others, and GitHub shows a row so
 * written with the pipe in its cell. A pipe in a code span splits the row
 * too. A pipe that opens or closes the row is no cell's, and each cell's
 * spaces are taken off; its backslashes stay.
 */
function rowCells(line: string): string[] {
  const cells = line.trim().split(/(?<!\\)\|/);
  if (cells.length > 1 && cells[0].trim() === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

/**
 * A table's mark in REVIEW_TABLES_BEFORE: eight hex digits of its header line
 * and its first row (FNV-1a), which a row added under them leaves as it was.
 */
export function tablePrint(header: string, firstRow: string): string {
  let h = 0x811c9dc5;
  for (const ch of `${header}\n${firstRow}`) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * A review table of a record: its header line and its rows as written
 * (trimmed, the header without the list markers it opens with), its mark,
 * whether the lead alone made it one, and what is wrong with it.
 */
export type ReviewTable = { header: string; rows: string[]; print: string; byLead: boolean; problems: string[] };

/**
 * A record's review tables, each with what is wrong with it against
 * changes/README.md's "Review passes" (SMD-4874; held since SMD-5025): the
 * header is `| Pass | Finding | Caught | Fix |` by its cells, every row has
 * four cells, and each Caught cell is one or more of the words a commit's
 * `(caught: …)` tag takes (commit-grammar.ts's MECHANISMS), each once, with a
 * comma and a space between. A table headed otherwise is told so and its rows
 * are not read.
 *
 * What a table is follows GitHub's rules (GFM, "Tables"), since that is where a
 * record is read, as far as a reader of single lines can: a line with a pipe
 * and, under it, a delimiter row of as many cells, each of hyphens with a
 * colon at either end or none (a row of one cell with a pipe in it: a bare
 * `---` under a line is a heading's rule); its rows are the lines under that,
 * to the first blank line, heading, quotation, list item, rule or fence. The
 * pipes that open and close a line may be left out. A fenced block is not read
 * (CommonMark, "Fenced code blocks"): from a line that begins with three or
 * more backticks or tildes to a line of as many or more of the same and
 * nothing else, or to the end; a line of backticks with a backtick after them
 * opens none, being a code span. A line is read without the list markers it
 * opens with (`-`, `*`, `+`, or up to nine digits and `.` or `)`, then spaces
 * or tabs or the line's end), so a fence's opener, a lead or a table may stand
 * on an item's own line; a fence's closer is read as written, a marker before
 * it making it the block's text. And a line is read without its indent, so
 * where a block ends by its indent alone is not known (below).
 *
 * Which table is a review table is taken from the records themselves, the 131
 * fragments and 530 numbered files on main at 5f993955: a table whose header
 * has a Pass cell and a Finding cell, in any case and with its emphasis
 * off (117 tables in the fragments, 326 in the numbered files), or the first
 * table under a `**Review passes` lead, in a list item or not, before the next
 * line that begins with bold or is a heading (two more in the fragments, 16
 * in the numbered files, each a review table under other headers).
 *
 * Not read: what a Pass, a Finding or a Fix cell says; whether a record whose
 * passes found something has a table at all; a review table under another
 * header and no such lead, or under a lead worded otherwise (`**Review.**`,
 * `**Review pass 1.**`, a heading); a table in a quotation (`> | …`).
 *
 * Read otherwise than GitHub shows it. For want of the indent: a table set in
 * four spaces under no list is read; a line set four spaces further in than
 * the table right above it is taken for a row; a fence that its list item
 * ends unclosed is taken to run on, and a fence line at the margin after it
 * for its closer; a fence line set in four spaces opens and closes; a line of
 * prose set out of its list item, right under the item's table, is taken for
 * a row. For reading each line alone: a table in an HTML comment or block is
 * read, and a line of raw HTML right under a table's last row is taken for a
 * row; a number other than 1 that opens a line in a paragraph's middle is
 * taken for a list marker, so a fence or a table after it on that line is
 * read as one; a header and a delimiter row are read as a table though they
 * stand in two list items, or the second is not set in under the first; a
 * heading written as a line over a rule of `=` or `-` ends no lead. And
 * three rules not taken: a table of one column whose delimiter row has a
 * colon and no pipe is not seen; a `|` alone right under a table, which ends
 * it, is a short row; a line of a no-break space alone, which is a row, ends
 * the table.
 */
export function reviewTables(body: string): ReviewTable[] {
  const ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/, RULE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const raw = body.split("\n").map((l) => l.trim());
  // Each line without the list markers it opens with.
  const lines: (string | null)[] = raw.map((l) => { let t = l; while (ITEM.test(t)) t = t.replace(ITEM, ""); return t; });
  // Fenced blocks out: null is a line of one, its opener and closer too. An
  // opener may stand on a list item's own line; a closer is a line of the
  // fence's characters alone, as written: with a marker before them it is the
  // block's text (`- ` and three backticks in a fence close none).
  for (let i = 0, open: string | null = null; i < lines.length; i++) {
    if (open === null) {
      const m = /^(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) { open = m[1]; lines[i] = null; }
    } else {
      if (raw[i].length >= open.length && raw[i] === open[0].repeat(raw[i].length)) open = null;
      lines[i] = null;
    }
  }
  const isDelimiter = (l: string, n: number): boolean => { const cells = rowCells(l); return (n > 1 || l.includes("|")) && cells.length === n && cells.every((c) => /^:?-+:?$/.test(c)); };
  const given = `\`| ${REVIEW_TABLE_HEADER.join(" | ")} |\``, shown = (l: string) => (l.length > 120 ? `${l.slice(0, 120)}…` : l); // a header or a Caught cell as a message shows it
  const tables: ReviewTable[] = [];
  let lead = false; // under a `**Review passes` lead, no table and no other lead or heading since
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l === null) continue;
    if (/^\*\*review passes\b/i.test(l)) lead = true;
    else if (/^\*\*|^#{1,6}(?:[ \t]|$)/.test(l)) lead = false;
    const next = lines[i + 1];
    if (!l.includes("|") || next == null || !isDelimiter(next, rowCells(l).length)) continue;
    const header = rowCells(l), plain = header.map((c) => c.replace(/[*_`]/g, "").trim().toLowerCase());
    const rows: string[] = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const r = lines[j];
      if (r === null || r === "" || /^#{1,6}(?:[ \t]|$)|^>/.test(r) || ITEM.test(raw[j]) || RULE.test(raw[j])) break;
      rows.push(r);
    }
    const named = plain.includes("pass") && plain.includes("finding"), isReview = lead || named;
    const byLead = lead && !named;
    lead = false;
    i = j - 1;
    if (!isReview) continue;
    const problems: string[] = [];
    if (header.length !== REVIEW_TABLE_HEADER.length || header.some((c, k) => c !== REVIEW_TABLE_HEADER[k])) {
      problems.push(`its review table${byLead ? ", the first table under its `**Review passes` lead," : ""} is headed \`${shown(l)}\`, where changes/README.md ("The shape of the record") gives ${given} — head it so${byLead ? ", or put the review table first under that lead" : ""}; its rows are not read until it is`);
    } else {
      const few: number[] = [], many: number[] = [], said = new Map<string, number[]>();
      rows.forEach((r, k) => {
        const cells = rowCells(r);
        if (cells.length < REVIEW_TABLE_HEADER.length) few.push(k + 1);
        else if (cells.length > REVIEW_TABLE_HEADER.length) many.push(k + 1);
        else {
          const words = cells[2].split(", ");
          if (words.some((w) => !MECHANISMS.includes(w)) || new Set(words).size !== words.length) (said.get(cells[2]) ?? said.set(cells[2], []).get(cells[2])!).push(k + 1);
        }
      });
      if (few.length) problems.push(`row ${few.join(", ")} of its review table has fewer cells than the header's four: a line right under a table's last row is a row of it, as GitHub shows it — leave a blank line above what is none; and a \`|\` with a backslash right before it ends no cell`);
      if (many.length) problems.push(`row ${many.join(", ")} of its review table has more cells than the header's four: a \`|\` inside a cell splits it, in a code span too — write it \`\\|\``);
      if (said.size) problems.push(`its review table says ${[...said].map(([w, at]) => `\`${shown(w)}\` (row ${at.join(", ")})`).join(", ")} under Caught, where changes/README.md gives the words a commit's \`(caught: …)\` tag takes — ${MECHANISMS.join(", ")} — one or more of them, each once, with a comma and a space between; CI is \`automated\``);
    }
    tables.push({ header: l, rows, print: tablePrint(l, rows[0] ?? ""), byLead, problems });
  }
  // With more than one review table, each problem says which it is of.
  if (tables.length > 1) tables.forEach((t, k) => { t.problems = t.problems.map((p) => p.replace("its review table", `its review table ${k + 1} of ${tables.length}`)); });
  return tables;
}

/**
 * What is wrong with a record's review tables, in words — nothing when each
 * is as changes/README.md gives it (reviewTables), but for the tables whose
 * marks `before` holds, which are not read.
 */
export function reviewTableProblems(body: string, before: ReadonlySet<string> = new Set()): string[] {
  return reviewTables(body).filter((t) => !before.has(t.print)).flatMap((t) => t.problems);
}

/**
 * What is wrong with a fragment's text, in words — nothing when it is well
 * formed: front matter naming a Keep a Changelog type, a bump the migrations it
 * lists allow, SMD-#### tickets and three-digit migrations; before the record
 * exactly one `## Changelog` — one to three plain lines (no bullet, heading
 * or list marker; the release step writes the `- `) naming every listed ticket
 * and no other — then `## Record` (`## FORK` before SMD-3765, never both),
 * nothing between them (a section there is written nowhere); the record runs to
 * the end of the file, its first line the plain
 * title ending in every ticket the front matter lists and no other (check 17b
 * reads a released ticket from that title once it is a numbered file, and
 * counts its records against its changelog entries, SMD-4645), nothing on the
 * second line, `## ` sub-headings of its own kept, and no numbered heading; and
 * no path to a fragment, since the cut numbers every one and rewrites no mention
 * (a path pinned to a commit, `<sha>:changes/smd-N.md`, still resolves; SMD-2047).
 * Its review tables are as reviewTables reads them, but for the ones `before`
 * names under the fragment's `name` (REVIEW_TABLES_BEFORE; SMD-5025).
 */
export function fragmentProblems(text: string, name?: string, before: ReadonlyMap<string, readonly string[]> = REVIEW_TABLES_BEFORE): string[] {
  const problems: string[] = [];
  const parsed = parseFragment(text);
  if (!parsed) { problems.push("no `---` front matter"); return problems; }
  const { fm, body } = parsed;
  // The name's ticket (changes/smd-NNNN.md, or a piece's smd-NNNN-<piece>.md) is
  // one the front matter lists: the cut's order and a reader of the directory go
  // by the name, the changelog and the pairing by the front matter, and the two
  // must not disagree.
  const named = name ? FRAGMENT.exec(name) : null;
  if (named && Array.isArray(fm.tickets) && !fm.tickets.includes(`SMD-${Number(named[1])}`)) problems.push(`is named for SMD-${Number(named[1])}, which its \`tickets:\` does not list`);
  if (typeof fm.type !== "string" || !FRAGMENT_TYPES.has(fm.type)) problems.push(`type must be one of ${[...FRAGMENT_TYPES].join("|")}, got ${JSON.stringify(fm.type ?? null)}`);
  if (typeof fm.bump !== "string" || !BUMPS.has(fm.bump)) problems.push(`bump must be one of ${[...BUMPS].join("|")}, got ${JSON.stringify(fm.bump ?? null)}`);
  const tickets = Array.isArray(fm.tickets) ? fm.tickets : [];
  if (fm.tickets !== undefined && !Array.isArray(fm.tickets)) problems.push(`tickets: ${JSON.stringify(fm.tickets)} is a scalar — tickets: is a list, \`[SMD-1234]\``);
  else if (tickets.length === 0) problems.push("tickets: must list at least one SMD-#### id");
  for (const t of tickets) if (!/^SMD-\d+$/.test(t)) problems.push(`tickets: ${JSON.stringify(t)} is not an SMD-#### id`);
  // A scalar (`migrations: 045`) read as "no migrations" passed the check and
  // skipped the patch-bump rule below, and the cut then iterated the digits and
  // refused "migration 000" (SMD-1870, caught by typing the front matter).
  if (fm.migrations !== undefined && !Array.isArray(fm.migrations)) problems.push(`migrations: ${JSON.stringify(fm.migrations)} is a scalar — migrations: is a list, \`[045]\`, or \`[]\` for none`);
  const migrations = Array.isArray(fm.migrations) ? fm.migrations : [];
  for (const mig of migrations) if (!/^\d{3}$/.test(String(mig))) problems.push(`migrations: ${JSON.stringify(mig)} is not a three-digit number`);
  if (fm.bump === "patch" && migrations.length > 0) problems.push(`bump: patch cannot ship a migration (migrations: ${migrations.join(", ")}) — a migration is additive, at least a MINOR`);
  const changelog = fragmentSection(body, "Changelog");
  const both = RECORD_HEADINGS.every((h) => headingAt(body, h) >= 0);
  if (both) problems.push("carries both `## Record` and `## FORK` — one record section, `## Record` (its name since SMD-3765)");
  const rec = recordHeading(body) ?? "Record";
  const fork = fragmentSection(body, rec);
  const forkAt = headingAt(body, rec);
  const changelogAt = body.search(/(?:^|\n)## Changelog[ \t]*(?:\n|$)/);
  if (changelog === null) problems.push("missing a `## Changelog` section");
  else if (changelog === "") problems.push("the `## Changelog` section is empty — one to three lines for CHANGELOG.md, ending in the ticket and migration numbers");
  else {
    const n = changelog.split("\n").map((s) => s.trim()).filter(Boolean).length;
    if (n < 1 || n > 3) problems.push(`the \`## Changelog\` body is ${n} line(s); Keep a Changelog wants 1–3`);
    if (changelog.split("\n").some((l) => /^\s*(?:[-*+]\s|#|\d+\.\s)/.test(l))) problems.push("a `## Changelog` line is a bullet, a heading or a list item — the release step writes the `- `; give it plain sentences");
    // The changelog line is what the release pairing (check 17b) reads a version's
    // tickets from: it names every front-matter ticket and no other.
    const named = new Set([...changelog.matchAll(/\bSMD-(\d+)\b/g)].map((m) => `SMD-${m[1]}`));
    const declared = tickets.filter((t) => /^SMD-\d+$/.test(t));
    const missing = declared.filter((t) => !named.has(t));
    const extra = [...named].filter((t) => !declared.includes(t));
    if (missing.length) problems.push(`the \`## Changelog\` body does not name ${missing.join(", ")} — it ends in every ticket the front matter lists; the release pairing reads a version's tickets from it`);
    if (extra.length) problems.push(`the \`## Changelog\` body names ${extra.join(", ")}, which the front matter does not list — CHANGELOG.md would pair a version with a ticket it does not carry; cite the other ticket in the record instead`);
  }
  // One of each section, in order, nothing between: a second `## Changelog` or a
  // `## Notes` before the record is content the cut writes nowhere.
  const headingsBeforeFork = [...body.slice(0, forkAt < 0 ? body.length : forkAt).matchAll(/(?:^|\n)## ([^\n]*)/g)].map((m) => m[1].trim());
  if (headingsBeforeFork.filter((h) => h === "Changelog").length > 1) problems.push("two `## Changelog` sections — one, of one to three lines");
  for (const h of headingsBeforeFork) if (h !== "Changelog") problems.push(`a \`## ${h}\` section before \`## ${rec}\` — the cut writes it nowhere; a fragment is \`## Changelog\` then \`## Record\` (put the rest in the record)`);
  if (fork === null) problems.push("missing a `## Record` section");
  else if (fork === "") problems.push(`the \`## ${rec}\` section is empty — its first line is the title, then the record`);
  else if (changelogAt > forkAt) problems.push(`the \`## Changelog\` section sits after \`## ${rec}\` — the record runs to the end of the file (its own \`## \` sub-headings included), so the Changelog comes first`);
  else {
    const [first, second = ""] = fork.split("\n");
    if (/^#/.test(first)) problems.push(`the \`## ${rec}\` body opens with a heading — its first line is the plain title (what follows \`# N. \` once numbered); the release step writes the heading`);
    else if (second.trim() !== "") problems.push(`the \`## ${rec}\` body's title runs onto a second line — one line for the title, then a blank line, then the record (a wrapped title would become the file's first paragraph)`);
    else {
      const named = new Set(ticketsOf(first));
      const missing = tickets.filter((t) => /^SMD-\d+$/.test(t) && !named.has(t));
      if (missing.length) problems.push(`the \`## ${rec}\` title does not end in ${missing.join(", ")} — the title names every ticket the front matter lists, as "(SMD-1 / 2)", so the release pairing can read them from the numbered file`);
      // And no other (SMD-4645): a numbered record's tickets are its title's, and its changelog entry names the front
      // matter's alone, so a ticket the title adds is a record the release pairing counts with no entry of its own.
      const extra = [...named].filter((t) => !tickets.includes(t));
      if (extra.length) problems.push(`the \`## ${rec}\` title ends in ${extra.join(", ")}, which the front matter does not list — a numbered record's tickets are its title's, and its changelog entry names the front matter's alone, so the release pairing would count a record of ${extra.length > 1 ? "them" : "it"} with no entry; list ${extra.length > 1 ? "them" : "it"} in \`tickets:\`, or cite ${extra.length > 1 ? "them" : "it"} in the record instead`);
    }
    const prose = fork.replace(/^```[\s\S]*?^```/gm, ""); // a `# 1. install` comment in a fenced snippet is not a heading
    if (/\n#{1,6} \d+\. |# change \d+/i.test("\n" + prose)) problems.push(`the \`## ${rec}\` body carries a numbered heading — the release step assigns the change number and writes the \`# N.\` heading`);
  }
  // The record's review tables, but those the list names under this fragment's
  // name (SMD-5025).
  problems.push(...reviewTableProblems(body, new Set(name === undefined ? [] : before.get(name))));
  // A path to a fragment dies at the cut: the release step numbers every fragment
  // and rewrites no mention of one. Five pending fragments held eight such paths,
  // six to fragments 2.0.0 numbers and two to one 1.9.0 had (SMD-2047). Name the
  // ticket; a path pinned to a commit still resolves.
  // What opens as a fragment's path is found by a pattern with one repeat (a
  // long near-match costs its length once), and is a path to a fragment when
  // its name is one FRAGMENT takes: a stray's name, quoted, points at no record.
  const paths = [...new Set([...body.matchAll(/([0-9a-f]{7,40}:)?changes\/(smd-\d[a-z0-9-]*\.md)/g)].filter((m) => !m[1] && FRAGMENT.test(m[2])).map((m) => m[0]))];
  if (paths.length) problems.push(`names a fragment by its path (${paths.join(", ")}) — the cut numbers every fragment and rewrites no mention, so the path points at nothing after it; name the ticket ("SMD-NNNN's record", or "SMD-NNNN's record of PR 2" for one pull request's) instead, or pin the path to a commit (\`<sha>:changes/smd-NNNN.md\`)`);
  return problems;
}
