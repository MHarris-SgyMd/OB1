#!/usr/bin/env bun
/**
 * changes-index.ts — renders changes/README.md's index of numbered changes from
 * changes/ (SMD-1917; in FORK.md until SMD-3765).
 *
 * Changes 1–17 are FORK.md's table, the record of the fork era. Every numbered
 * change from 18 on is one file, changes/NNN-<slug>.md, and this writes the
 * one-line-per-change index changes/README.md carries between two marker
 * comments, so the count and the list are never kept by hand.
 * check-consistency.ts (check 15) renders the same block in memory and
 * fails when the committed one differs — the round-trip tools.json has.
 *
 *   bun scripts/changes-index.ts        # rewrite the block in changes/README.md
 *
 * A change file's first line is `# N. <title>`; the index shows the part of the
 * title before " — " (the house shape is "Thing — consequence") and the ticket
 * its title ends with. A changes/smd-NNNN.md file is SMD-1804's release
 * fragment — a change that has landed and takes its number at the next release;
 * one pull request of a ticket that lands as several may name its own,
 * changes/smd-NNNN-<piece>.md (SMD-4630) —
 * and is not listed: the block is the numbered table and one fixed sentence
 * pointing at the fragments, so a PR that adds a fragment leaves the index alone
 * and two such PRs never conflict on it. The block moves when a numbered file
 * does — at a release cut, when scripts/assemble-release.ts numbers the
 * fragments and re-renders it, or at a numbered record's retitle (SMD-2084).
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const CHANGES_DIR = "changes";
/** The file the index lives in, from the repository's root; its links are relative to changes/. */
export const INDEX_FILE = `${CHANGES_DIR}/README.md`;
/** The first numbered change with a file; 1–17 are FORK.md's table. */
export const FIRST_FILED = 18;
export const START = "<!-- changes-index:start — generated from changes/ by scripts/changes-index.ts; do not edit by hand -->";
export const END = "<!-- changes-index:end -->";
export const NUMBERED = /^(\d{3})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
/**
 * A release fragment's file name, unanchored: `smd-NNNN.md`, or `smd-NNNN-<piece>.md`
 * for one pull request of a ticket that lands as several (SMD-4630). A piece is
 * lower-case ASCII words joined by dashes, as a numbered file's slug is (`pr-3c-2`),
 * and opens with a letter: `smd-1301-1302.md`, a name for two tickets, is no fragment's.
 * Every reader of a fragment's name is built on this one pattern: the index, the
 * fragment check, the release step and the landing check. Its groups are the
 * ticket's number and the piece.
 */
export const FRAGMENT_NAME = String.raw`smd-(\d+)(?:-([a-z][a-z0-9]*(?:-[a-z0-9]+)*))?\.md`;
export const FRAGMENT = new RegExp(`^${FRAGMENT_NAME}$`);
export const H1 = /^# ([1-9]\d*)\. (.+?)\s*$/;

/** `{ n, title }` from a change file's first line, or null when it is not `# N. Title`. */
export function headingOf(text: string): { n: number; title: string } | null {
  const m = H1.exec(text.replace(/^\uFEFF/, "").split("\n", 1)[0]); // an editor's byte-order mark is not part of the heading
  return m ? { n: Number(m[1]), title: m[2] } : null;
}

/** The ticket(s) a title ends with — `(SMD-1843)`, `(SMD-1301 / 1302 / 1304)` — as text, or "". */
export function ticketOf(title: string): string {
  const m = /\((SMD-\d+(?:\s*[/,]\s*(?:SMD-)?\d+)*)\)\s*$/.exec(title);
  return m ? m[1].replace(/\s*[/,]\s*/g, ", ").replace(/, (\d)/g, ", SMD-$1") : "";
}

/** The tickets a title ends with, as ids — ["SMD-1301", "SMD-1302"] for "(SMD-1301 / 1302)"; [] for none. */
export function ticketsOf(title: string): string[] {
  return ticketOf(title).split(", ").filter(Boolean);
}

/** Three digits: 18 → "018". The one spelling the file names use. */
export const pad3 = (n: number): string => String(n).padStart(3, "0");

/** The part of a title the index shows: before the first " — " outside a code span, the ticket tail off. */
export function headOf(title: string): string {
  const bare = title.replace(/\s*\((SMD-\d+(?:\s*[/,]\s*(?:SMD-)?\d+)*)\)\s*$/, "");
  let inCode = false;
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === "`") inCode = !inCode;
    else if (!inCode && bare.startsWith(" — ", i)) return bare.slice(0, i).trim();
  }
  return bare.trim();
}

/** Text safe inside a table cell and a link's text: a pipe or a bracket is escaped, not a delimiter. */
export function cell(text: string): string {
  return text.replace(/[|[\]]/g, "\\$&");
}

const STOP_WORDS = new Set(["of", "so", "the", "and", "a", "an", "its", "not", "to", "is", "was", "as", "be", "for", "with", "on", "in", "at", "that", "which", "into", "s", "it", "by", "or", "no", "only"]);
/**
 * The slug a change file's name carries, from its title: the first clause, ASCII
 * lower-case words joined by dashes, at most 48 characters (a first word longer
 * than that is cut to it) and, when more than one word remains, never ending on
 * a stop word. The release step names a numbered file with it; the split did
 * too, with an earlier cut — the names 18–103 stand as they are.
 */
export function slugOf(title: string): string {
  const words = headOf(title)
    .replace(/`/g, "")
    .replace(/→/g, " to ")
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const out: string[] = [];
  let len = 0;
  for (const w of words) {
    if (out.length && len + 1 + w.length > 48) break;
    out.push(out.length ? w : w.slice(0, 48));
    len += (out.length > 1 ? 1 : 0) + out[out.length - 1].length;
  }
  while (out.length > 1 && STOP_WORDS.has(out[out.length - 1])) out.pop();
  return out.join("-") || "change";
}

/** The file name a numbered change takes: `NNN-<slug>.md`. */
export function changeFileName(n: number, title: string): string {
  return `${pad3(n)}-${slugOf(title)}.md`;
}

/** A directory entry as the readers hand it over; `text` is null for anything that is not a regular file. */
export type ChangeEntry = { name: string; text: string | null };
/** A numbered change file, classified: the number its name carries, its heading (null when the first line is not `# N. Title`), text and line count. */
export type NumberedChange = { name: string; n: number; heading: { n: number; title: string } | null; text: string; lines: number };
/** A release fragment, classified: the ticket its name carries, the piece of the ticket it is named for (null for `smd-NNNN.md`), text and line count. */
export type FragmentChange = { name: string; ticket: string; piece: string | null; text: string; lines: number };
/** Numbered files, fragments, and anything else (a stray is a finding). */
export type ClassifiedChanges = { numbered: NumberedChange[]; fragments: FragmentChange[]; other: ChangeEntry[] };

/**
 * What changes/ holds: numbered files (with their heading, text, line count and
 * the number their name carries), SMD-1804 fragments, and anything else — an
 * entry whose `text` is null is not a regular file (a directory, a socket) and is
 * "other" whatever its name. Pure over a listing of `{ name, text }`, so the
 * check can hand it an in-memory directory.
 */
export function classifyChanges(entries: ChangeEntry[]): ClassifiedChanges {
  const numbered: NumberedChange[] = [];
  const fragments: FragmentChange[] = [];
  const other: ChangeEntry[] = [];
  for (const { name, text } of entries) {
    if (text === null) { other.push({ name, text }); continue; } // not a regular file: a stray whatever its name
    const num = NUMBERED.exec(name);
    const frag = FRAGMENT.exec(name);
    const lines = text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
    if (num) numbered.push({ name, n: Number(num[1]), heading: headingOf(text), text, lines });
    else if (frag) fragments.push({ name, ticket: `SMD-${Number(frag[1])}`, piece: frag[2] ?? null, text, lines });
    else if (name !== "README.md" && !name.startsWith(".")) other.push({ name, text }); // a dotfile is the OS's, not a record
  }
  numbered.sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
  fragments.sort(fragmentOrder);
  return { numbered, fragments, other };
}

/**
 * The order fragments are listed in, and numbered in when they landed in one
 * merge: by ticket number; a ticket's `smd-NNNN.md` before its pieces; the pieces
 * by name, a run of digits read as its number (`pr-2` before `pr-10`, `pr-3b-2`
 * before `pr-3c-1`). Names that are not numbered alike go by the alphabet.
 */
export function fragmentOrder(a: FragmentChange, b: FragmentChange): number {
  return Number(a.ticket.slice(4)) - Number(b.ticket.slice(4))
    || (a.piece ?? "").localeCompare(b.piece ?? "", "en", { numeric: true }) // no piece sorts first
    || a.name.localeCompare(b.name);
}

/**
 * Each fragment that is a second one for its ticket and piece, with the first:
 * two spellings of one number (`smd-9.md` beside `smd-09.md`, `smd-9-pr-2.md`
 * beside `smd-9-pr-02.md`), which the release step would number twice and
 * fragmentOrder cannot tell apart. A ticket's pieces are each a fragment of
 * their own (SMD-4630), so `smd-9.md`, `smd-9-pr-2.md` and `smd-9-pr-3.md` are three.
 */
export function secondFragments(fragments: FragmentChange[]): { second: FragmentChange; first: FragmentChange }[] {
  const seen = new Map<string, FragmentChange>();
  const out: { second: FragmentChange; first: FragmentChange }[] = [];
  for (const f of fragments) {
    const key = `${f.ticket} ${(f.piece ?? "").replace(/0+(?=\d)/g, (zeros, at: number, piece: string) => (/\d/.test(piece[at - 1] ?? "") ? zeros : ""))}`; // a number's leading zeros are no part of a piece
    const first = seen.get(key);
    if (first) out.push({ second: f, first });
    else seen.set(key, f);
  }
  return out;
}

/**
 * Every entry of changes/ (any extension — a stray is a finding), as
 * `{ name, text }`; a directory or anything else that is not a regular file has
 * `text: null` rather than an EISDIR from the reader.
 */
export function readChangeEntries(root: string): ChangeEntry[] {
  const dir = join(root, CHANGES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => ({ name: d.name, text: d.isFile() ? readFileSync(join(dir, d.name), "utf8") : null }));
}

export function readChanges(root: string): ClassifiedChanges {
  return classifyChanges(readChangeEntries(root));
}

/**
 * What the block says of the fragments, whatever changes/ holds: the directory
 * lists them, not the index, so adding one moves nothing between the markers
 * (SMD-2084).
 */
export const FRAGMENTS_LINE = "Changes landed since the last release, if any, are the `smd-*.md` files in this directory, numbered at the next cut (SMD-1804).";

/**
 * The index block, markers excluded. One definition for the writer and the
 * check. It takes the numbered files alone — a fragment's presence or absence
 * renders the same block (SMD-2084).
 */
export function renderIndex(numbered: NumberedChange[]): string {
  const hi = numbered.length ? numbered[numbered.length - 1].n : FIRST_FILED - 1;
  const lines = [
    numbered.length
      ? `**${hi} numbered changes** since the pin: 1–${FIRST_FILED - 1} are [FORK.md's table](../FORK.md#what-we-changed); ` +
        `${FIRST_FILED}–${hi} are one file each in this directory, newest last. ` +
        "A change's record is its file; the review-pass prose behind it is in the commits " +
        "(`(caught: …)` tags, read by `scripts/mechanism-yield.ts`)."
      : `**${FIRST_FILED - 1} numbered changes** since the pin, all in [FORK.md's table](../FORK.md#what-we-changed); no change has a file in this directory yet.`,
    "",
    "| # | Change | Ticket |",
    "| --- | --- | --- |",
  ];
  for (const c of numbered) {
    const title = c.heading?.title ?? c.name;
    lines.push(`| ${c.n} | [${cell(headOf(title))}](${c.name}) | ${ticketOf(title) || "—"} |`); // 18–41 predate the ticket tail; a link relative to changes/, where the index lives
  }
  lines.push("", FRAGMENTS_LINE);
  return lines.join("\n") + "\n";
}

/**
 * Where the generated block sits: `{ s, e }` — the offsets just after START and
 * at END. Throws when the index file does not carry exactly one pair in order;
 * the check and the writer use the same test.
 */
export function indexSpan(indexText: string): { s: number; e: number } {
  const s = indexText.indexOf(START);
  const e = indexText.indexOf(END);
  if (s < 0 || e < 0 || e < s || indexText.indexOf(START, s + 1) >= 0 || indexText.indexOf(END, e + 1) >= 0) {
    throw new Error(`${INDEX_FILE} must carry exactly one \`${START.slice(0, 27)}…\` / \`${END}\` pair`);
  }
  return { s: s + START.length, e };
}

/** The index file's text with the block between the markers replaced. */
export function spliceIndex(indexText: string, block: string): string {
  const { s, e } = indexSpan(indexText);
  return indexText.slice(0, s) + "\n" + block + indexText.slice(e);
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Run as a script (not imported): the runtime resolves the entry through real paths
// while argv[1] keeps the spelling it was given, so compare real paths.
const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) {
  const index = join(ROOT, INDEX_FILE);
  const changes = readChanges(ROOT);
  writeFileSync(index, spliceIndex(readFileSync(index, "utf8"), renderIndex(changes.numbered)));
  console.log(`wrote the index into ${INDEX_FILE} (${changes.numbered.length} numbered changes; ${changes.fragments.length} fragments pending, not listed — the release step numbers them)`);
}
