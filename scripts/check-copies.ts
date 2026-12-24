#!/usr/bin/env bun
/**
 * check-copies.ts — copied code in our own code changes only on the record (SMD-5386).
 *
 * No check found code copied from one place to another: every past cleanup of
 * one began because someone noticed it (SMD-4308, SMD-4727, SMD-2636). This
 * one runs jscpd, pinned in scripts/package.json, for copies of 70 tokens
 * and 5 lines or more, exact but for white space and comments (jscpd's mild
 * mode), and holds what it finds to scripts/copied-code.json: for each file,
 * how many of its code lines a copy touches (blank and comment-only lines
 * are not held: jscpd skips comments, so a copy spans comment lines that
 * differ between its places), then a print of each (the line's text, white
 * space folded, hashed), each line once however many copies hold it, both
 * places of a copy counted. The tree must match the record. A file with a
 * print the record does not hold (as often) fails, naming those lines and
 * every copy over them, both places: a new copy, a copy edited in one place
 * or alike in its places, or a copy's edge moved. A file that only lost
 * prints fails too, so freed slack cannot be spent on a later copy. A change
 * that is meant runs `--write`, which prints the same comparison against the
 * record it replaces (for the pull request: the record's own diff is
 * hashes), and commits the record with it, where review sees it: so copied
 * code can grow only through a record change review reads. A record git left
 * conflicted by a merge is refused, not written over: written over, it would
 * record whatever copies the merge made, unread.
 *
 * Why prints per file (review passes 1 and 2): jscpd reports each copy
 * against one earlier place it saw, so when three or more files share a
 * block, which pairs it names depends on edits elsewhere and on path order
 * (an edit that added no copy moved 22 pairs, 11 between files it never
 * touched); a file's lines inside some copy move with the edited file
 * alone. A count of those lines missed a swap, a copy added where as many
 * copied lines went in one file; a print of each line does not. A rename
 * that moves a file ahead of its partners in path order can still move
 * copies' edges, its own and other files' (3 of 8 renames measured at
 * review pass 2 did, by up to 17 lines in another file); the rename
 * rewrites the record anyway. jscpd can also stop reporting a copy when an
 * edit moves its place (a function moved within its file), which then reads
 * as gone.
 *
 * The scope is our own code without tests (the maintainer's choice,
 * 2026-12-17): every file git tracks with a TS or JS extension, but not a
 * declaration file, nothing under integrations/, extensions/ or recipes/ (the
 * vendored code MAINTAINING.md names), and no test file: by name (`test-*`,
 * `smoke*`, `*.test.*`), the agent runner's self-check suites
 * (`scripts/agent-runner/*-check.ts`) and the schema suite's parts
 * (`db/test-schema/`). Tests repeat a row's setup on purpose: of the 231
 * copies in the name rule's tests on 2026-12-17, 214 were within one file.
 * NOT_A_TEST names the files with a test's name that stay in. jscpd is given
 * the files in scope and no others, so both places of every copy it counts
 * are in scope. A symlink is not read (it is the file it points to), and an
 * untracked file is not either: the check names each in scope.
 *
 * What jscpd would otherwise miss without a word, held:
 *  - a file larger than --max-size (1 MB by default: check-consistency.ts is
 *    larger): the limit passed is above the largest file in scope;
 *  - a copy between `jscpd:ignore-start` and `-end`: jscpd reads a copy of
 *    each file, made in a temporary directory, in which every `jscpd:ignore`
 *    reads `jscpd:defuse` (as long, so every line stays);
 *  - a copy across lines ended by a lone CR: in the copy each reads LF (as
 *    long). One across lines ended by U+2028 or U+2029, which JS reads as
 *    line ends and jscpd does not: a file holding either raw is a finding
 *    (inside a string it is the string's, so the copy cannot change it; the
 *    `\u2028` escape gives the same string);
 *  - every copy in a file oxc does not parse: jscpd parses with oxc and reads
 *    such a file another way, from the error on or in whole, in which its
 *    copies are not found. oxlint (pinned, no rule on) parses each file, and
 *    each it refuses is a finding with its line;
 *  - every copy in a file jscpd does not read at all (one not UTF-8): a
 *    second run reads each file with the same block of code (SENTINEL)
 *    before it, beside a reference file per extension holding that block
 *    alone; a file not linked to its reference through the copies jscpd
 *    reports was not read, and is a finding.
 * Not held: jscpd 5.4.3 compares a TS file with a TS file and a JS file with
 * a JS file, never a TS file with a JS one, `--cross-formats` or not, and
 * never `.ts` with `.tsx` or `.js` with `.jsx` (none of either is in scope
 * today); and it counts a copy only when each place spans 5 lines, so a copy
 * squeezed onto fewer lines is not found. oxlint 1.98.0 refuses one form
 * Bun runs and jscpd reads (a `v`-flag class subtraction, `/[\p{L}--[a-z]]/v`),
 * so such a file is a finding it need not be.
 *
 * Before the tree, a probe: files written to a temporary directory, each case
 * its own body so no two match by chance, read by the same function the tree
 * is read by. It must report exactly the copies it holds, at their lines, how
 * many lines each file holds inside them, and four files' held lines (each at
 * its number, with its print):
 * across two files, within one, between ignore markers, in JS, in a file over
 * 1 MB, across lone CRs, in one block in three files, after a BOM, after a
 * `#!` line, and across comment and blank lines that differ between its
 * places (held as the same code lines); no copy under 70 tokens; and
 * exactly its five files not read as code (not UTF-8; cut short; cut short
 * where a block after it would complete it; a `#!` past the first line;
 * code Bun accepts and oxc refuses), with its tiny file read and its symlink
 * not. Judged, it must fail with those, its raw U+2028 and U+2029 files and
 * a caller's finding, and write no record, and pass the record the writer
 * makes of it without them. The scope's rule is read over fixed paths, and
 * printOf, the record's writing and reading and the judgement over fixed
 * cases. An upgrade that reads otherwise, or a step that stops working,
 * fails here rather than passing the tree.
 *
 * Run: bun scripts/check-copies.ts [--write]   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 the tree matches the record (or, with --write, the record was
 * written); 1 findings: files whose prints differ from the record, a file
 * not read as code, a raw line separator, a record this check did not write
 * or one git left conflicted;
 * 2 the tool, its pins or its probe did not hold, or the run could not go
 * on (git failed, a tracked path under check-copies-reference/), which no
 * change to the record answers.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const JSCPD_DIR = join(HERE, "node_modules", "jscpd");
const OXLINT_DIR = join(HERE, "node_modules", "oxlint");
/** oxlint's launcher, run under bun (its `#!/usr/bin/env node` asks for node), as check-unused.ts runs it. */
const OXLINT = join(OXLINT_DIR, "bin", "oxlint");
const RECORD = join(HERE, "copied-code.json");
const RECORD_NAME = "scripts/copied-code.json";
const MIN_TOKENS = 70;
const MIN_LINES = 5;
/** The tracked files read: every TS and JS extension, as check-unused.ts reads. */
const CODE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
/** The vendored trees (MAINTAINING.md, "Vendored code"): not ours to hold. */
const VENDORED = ["integrations/", "extensions/", "recipes/"];
/** A test file: by its name, the agent runner's self-check suites, the schema suite's parts. */
const TEST = /(?:^|\/)(?:test-[^/]*|smoke[^/]*|[^/]*\.test\.[^/]+)$|^scripts\/agent-runner\/[^/]*-check\.ts$|^db\/test-schema\//;
/** Files with a test's name that are not tests, so stay in scope. */
const NOT_A_TEST = new Set([
  ".github/ci/test-counts-page.ts", // renders CI's test counts
]);
/** jscpd's ignore marker, and what the copy reads instead: as long, so no line moves. */
const MARKER = /jscpd:ignore/gi;
const DEFUSED = "jscpd:defuse";
/** A lone CR, which jscpd does not read as a line end; the copy reads LF, as long. */
const LONE_CR = /\r(?!\n)/g;
/**
 * U+2028 or U+2029 as UTF-8, read as latin1: JS ends a line at either and
 * jscpd does not, so lines joined by one hide a copy. One inside a string is
 * the string's, so it cannot be made a line end in the copy; a file holding
 * one raw is a finding, and the `\u2028` escape gives the same string.
 */
const SEPARATOR = /\xe2\x80[\xa8\xa9]/;
/**
 * The block the second run puts before each file: code in any TS or JS file,
 * module or script, and long enough to be a copy. Its numbers are its own, so
 * nothing in the tree matches it.
 */
const SENTINEL = ["function checkCopiesSentinel(input, offset) {", ...Array.from({ length: 20 }, (_, i) => `  const v${i} = input.map((x) => x * ${97100 + i} + offset).filter((y) => y > ${971000 + i});`), "  return offset;", "}", ""].join("\n");
/** Where the second run's reference files sit, beside the files read. */
const REFERENCE_DIR = "check-copies-reference";

class Stop extends Error {}
function stop(why: string): never {
  throw new Stop(why);
}

/** Whether `path`, a tracked path from the root, is in the check's scope. */
function inScope(path: string): boolean {
  if (!CODE.test(path) || DECLARATION.test(path)) return false;
  if (VENDORED.some((v) => path.startsWith(v))) return false;
  return !TEST.test(path) || NOT_A_TEST.has(path);
}

type Place = { name: string; start: number; end: number };
type Clone = { firstFile: Place; secondFile: Place; lines: number };
type Report = { duplicates: Clone[]; statistics: { total: { sources: number } } };
/** One copy: its two places, named from the directory scanned, in order. */
type Copy = { a: Place; b: Place; at: string };
type Run = (args: readonly string[], options: { cwd: string; encoding: "utf8"; maxBuffer: number }) => { status: number | null; signal: string | null; error?: Error; stdout: string; stderr: string };
/** A line inside some copy: its number, and its print (printOf its text). */
type Held = { line: number; print: string };
/** What a read of some files found: the copies, each file's lines inside them, the files not read as code (each with why). */
type Measure = { copies: Copy[]; held: Record<string, Held[]>; unread: string[] };
/** The record's files: each file's prints, in order, one per line inside a copy. */
type Prints = Record<string, string[]>;
type Outcome = { lines: string[]; code: number; record?: Prints };

/**
 * Copies of `files` (paths under `from`) under `to`, each ignore marker
 * defused and each lone CR made LF. Read and written as latin1, so every byte
 * is copied as it is. A path missing from the working tree is left out (git
 * still tracks it; CI's checkout has it), and so is a symlink; one that is
 * neither a file nor a symlink is returned to be named.
 */
function prepare(from: string, to: string, files: string[]): { copied: string[]; symlinks: string[]; notFiles: string[]; separators: string[]; largest: number } {
  const copied: string[] = [];
  const separators: string[] = [];
  const symlinks: string[] = [];
  const notFiles: string[] = [];
  let largest = 0;
  for (const f of files) {
    const st = statOf(join(from, f));
    if (!st) continue;
    if (st.isSymbolicLink()) {
      symlinks.push(f);
      continue;
    }
    if (!st.isFile()) {
      notFiles.push(f);
      continue;
    }
    largest = Math.max(largest, st.size);
    mkdirSync(dirname(join(to, f)), { recursive: true });
    const text = readFileSync(join(from, f), "latin1");
    if (SEPARATOR.test(text)) separators.push(f);
    writeFileSync(join(to, f), text.replace(MARKER, DEFUSED).replace(LONE_CR, "\n"), "latin1");
    copied.push(f);
  }
  return { copied, symlinks, notFiles, separators, largest };
}

/** The path's own stat (a symlink's, not its target's), or null when there is nothing there. */
function statOf(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/** The scanner, with what it needs between runs: the empty config and the report's directory. */
class Scanner {
  readonly config: string;
  readonly out: string;
  constructor(private readonly run: Run, dir: string) {
    this.config = join(dir, "jscpd.json");
    writeFileSync(this.config, "{}");
    this.out = join(dir, "report");
  }

  /**
   * jscpd over `files`, from `cwd`, every count given, an empty config, no
   * ignore file, its JSON report written to a file. Paths come back absolute
   * (without --absolute they are base names alone) and are named here from
   * `cwd` again.
   */
  scan(cwd: string, files: string[], maxSize: number): Copy[] {
    rmSync(this.out, { recursive: true, force: true });
    const r = this.run([
      "-c", this.config, "--silent", "--no-gitignore", "--no-colors", "--no-tips", "--absolute",
      "--min-tokens", String(MIN_TOKENS), "--min-lines", String(MIN_LINES), "--mode", "mild",
      "--max-size", String(maxSize), "--reporters", "json", "--output", this.out, "--", ...files,
    ], { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.error) stop(`jscpd did not run: ${r.error.message}`);
    if (r.status !== 0) stop(`jscpd exited ${r.status ?? r.signal}:\n${(r.stdout + r.stderr).slice(0, 4000)}`);
    const at = join(this.out, "jscpd-report.json");
    if (!existsSync(at)) stop(`jscpd wrote no report:\n${(r.stdout + r.stderr).slice(0, 4000)}`);
    const report = JSON.parse(readFileSync(at, "utf8")) as Report;
    if (!Array.isArray(report.duplicates)) stop("jscpd's report has no duplicates list");
    const root = `${realpathSync(cwd)}/`;
    const named = (p: Place): Place => {
      if (!p.name.startsWith(root)) stop(`jscpd named ${p.name}, outside the directory it scanned (${root})`);
      return { name: p.name.slice(root.length), start: p.start, end: p.end };
    };
    return report.duplicates.map((c) => {
      const [a, b] = [named(c.firstFile), named(c.secondFile)].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.start - y.start));
      return { a, b, at: `${a.name}:${a.start}-${a.end} ~ ${b.name}:${b.start}-${b.end}` };
    });
  }
}

/**
 * A line's print: its text with white space folded, hashed, 10 hex digits.
 * The record holds a file's prints, not only their number, so a copy added
 * where an equal number of copied lines went (a swap in one file) still
 * shows: its lines' prints are new.
 */
function printOf(text: string): string {
  return createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 10);
}

/**
 * Whether a line is code: not blank, and not a comment alone (`//`, `/*`, or
 * a `*` that goes on a block comment). jscpd's mild mode skips comments, so
 * a copy spans comment lines that differ between its places; held, they
 * would make a comment reworded in one place read as a new copy.
 */
function isCode(text: string): boolean {
  const t = text.trim();
  return t !== "" && !/^(?:\/\/|\/\*|\*)/.test(t);
}

/** Each file's code lines inside some copy (under `dir`), each line once, with its print, in the order of the file names. */
function heldOf(dir: string, copies: Copy[]): Record<string, Held[]> {
  const lines = new Map<string, Set<number>>();
  for (const c of copies) {
    for (const p of [c.a, c.b]) {
      const s = lines.get(p.name) ?? new Set<number>();
      for (let l = p.start; l <= p.end; l++) s.add(l);
      lines.set(p.name, s);
    }
  }
  const out: Record<string, Held[]> = {};
  for (const name of [...lines.keys()].sort()) {
    const text = readFileSync(join(dir, name), "utf8").split("\n");
    const held = [...lines.get(name)!].sort((x, y) => x - y).filter((line) => isCode(text[line - 1] ?? "")).map((line) => ({ line, print: printOf(text[line - 1]!) }));
    if (held.length) out[name] = held;
  }
  return out;
}

/** The record's form of `held`: each file's prints, sorted. */
function printsOf(held: Record<string, Held[]>): Prints {
  const out: Prints = {};
  for (const [f, h] of Object.entries(held)) out[f] = h.map((x) => x.print).sort();
  return out;
}

const total = (m: Record<string, unknown[]>) => Object.values(m).reduce((s, x) => s + x.length, 0);
const n = (x: number) => x.toLocaleString("en-US");

/** Why jscpd did not read `file` (under `root`), when that can be said: it skips a file that is not UTF-8. */
function whyUnread(root: string, file: string): string {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, file)));
  } catch {
    return "it is not UTF-8, and jscpd skips such a file";
  }
  return UNNAMED;
}
const UNNAMED = "jscpd did not read it, for a reason this check cannot name";

/**
 * The files of `files` (under `dir`) oxc does not parse, each with its line
 * and oxc's words: oxlint, pinned beside jscpd, with no rule on, reports
 * nothing else. jscpd parses with oxc and reads a file oxc refuses another
 * way, from the error on or in whole, in which none of its copies is found.
 * The report goes to a file: under bun, oxlint's stdout through a pipe is cut
 * short (check-unused.ts).
 */
function unparsed(oxlint: string, dir: string, files: string[], work: string): string[] {
  const config = join(work, "oxlintrc.json");
  writeFileSync(config, JSON.stringify({ plugins: [], categories: { correctness: "off", suspicious: "off", pedantic: "off", perf: "off", style: "off", restriction: "off", nursery: "off" }, rules: {} }));
  const reportAt = join(work, "oxlint.json");
  const fd = openSync(reportAt, "w");
  let r;
  try {
    r = spawnSync(process.execPath, [oxlint, "-c", config, "--no-ignore", "--format=json", "--", ...files], { cwd: dir, stdio: ["ignore", fd, "pipe"], encoding: "utf8", maxBuffer: 64 << 20 });
  } finally {
    closeSync(fd);
  }
  if (r.error) stop(`oxlint did not run: ${r.error.message}`);
  let report: { diagnostics: { filename?: string | null; message: string; labels?: { span: { line: number } }[] }[]; number_of_files: number };
  try {
    report = JSON.parse(readFileSync(reportAt, "utf8"));
  } catch {
    stop(`oxlint exited ${r.status} without a JSON report:\n${readFileSync(reportAt, "utf8").slice(0, 4000)}${r.stderr ?? ""}`);
  }
  const root = `${realpathSync(dir)}/`;
  return report.diagnostics.map((d) => {
    // A file oxlint cannot open (not UTF-8) has no name of its own; its message names its real path.
    const opened = /^Failed to open file (.+?) with error "?(.*?)"?$/.exec(d.message.split("\n")[0]);
    if (opened) return `${opened[1].startsWith(root) ? opened[1].slice(root.length) : opened[1]}: oxc cannot read it (${opened[2]})`;
    return `${d.filename ?? "?"}: it does not parse (line ${d.labels?.[0]?.span.line ?? "?"}: ${d.message.split("\n")[0]}), and jscpd reads such a file another way, in which its copies are not found`;
  }).concat(report.number_of_files === files.length ? [] : [`(oxlint): it parsed ${report.number_of_files} of the ${files.length} files given, so some file's parse is unchecked; check-unused.ts names a file oxlint skips`]);
}

/**
 * The read of `files` (paths under `dir`, prepared): the copies jscpd finds
 * and each file's lines inside them, then the files not read as code. Those
 * are the files oxc does not parse (`unparsed`), and the files jscpd did not
 * read at all: a second run copies each file under `${dir}-read` with
 * SENTINEL before it, beside one reference file per extension holding
 * SENTINEL alone, and links the files of every copy it reports; a file not
 * linked to its extension's reference was not read. The block goes before
 * the file, where nothing in the file can complete it into code.
 */
function measure(scanner: Scanner, oxlint: string, dir: string, files: string[], largest: number): Measure {
  const copies = scanner.scan(dir, files, largest + 1);
  if (files.some((f) => f.startsWith(`${REFERENCE_DIR}/`))) stop(`a file to read is under ${REFERENCE_DIR}/, which the read as code needs for itself`);
  const readDir = `${dir}-read`;
  rmSync(readDir, { recursive: true, force: true });
  const refs = new Map<string, string>();
  for (const f of files) {
    const ext = extname(f);
    if (!refs.has(ext)) refs.set(ext, `${REFERENCE_DIR}/reference${ext}`);
    mkdirSync(dirname(join(readDir, f)), { recursive: true });
    writeFileSync(join(readDir, f), Buffer.concat([Buffer.from(`${SENTINEL}\n`), readFileSync(join(dir, f))]));
  }
  mkdirSync(join(readDir, REFERENCE_DIR), { recursive: true });
  for (const ref of refs.values()) writeFileSync(join(readDir, ref), SENTINEL);
  const linked = scanner.scan(readDir, [...refs.values(), ...files], largest + SENTINEL.length + 2);
  rmSync(readDir, { recursive: true, force: true });
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  for (const c of linked) {
    const [ra, rb] = [find(c.a.name), find(c.b.name)];
    if (ra !== rb) parent.set(ra, rb);
  }
  const work = `${dir}-parse`;
  mkdirSync(work, { recursive: true });
  const parse = unparsed(oxlint, dir, files, work);
  rmSync(work, { recursive: true, force: true });
  // Each file not read as code once, with every reason found for it: oxc's, then jscpd's.
  const why = new Map<string, string[]>();
  const add = (f: string, reason: string) => why.set(f, [...(why.get(f) ?? []), reason]);
  for (const l of parse) add(l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2));
  for (const f of files) {
    if (find(f) === find(refs.get(extname(f))!)) continue;
    const reason = whyUnread(dir, f);
    // A file oxc refused is not linked either; "a reason this check cannot name" would only repeat it.
    if (!why.has(f) || reason !== UNNAMED) add(f, reason);
  }
  return { copies, held: heldOf(dir, copies), unread: [...why.keys()].sort().map((f) => `${f}: ${why.get(f)!.join("; ")}`) };
}

/** The record's text for `prints`: each file on one line, its count of lines first, so a diff shows how it moved. */
function recordText(prints: Prints): string {
  const files = Object.fromEntries(Object.entries(prints).map(([f, ps]) => [f, `${ps.length} | ${ps.join(" ")}`]));
  const record = {
    comment: "For each file of our own code that holds a copy: how many of its code lines a copy touches, then a print of each (its text, white space folded, hashed), sorted (SMD-5386). Written by `bun scripts/check-copies.ts --write`; that check fails while the tree differs from it.",
    files,
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** The record's files, or why the text is not a record this check wrote (`conflict` when git left a merge's markers in it). */
function readRecord(text: string): { files: Prints } | { error: string; conflict?: boolean } {
  if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(text)) return { error: "it holds a merge's conflict markers", conflict: true };
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch (e) {
    return { error: `not JSON (${(e as Error).message})` };
  }
  const files = (r as { files?: unknown } | null)?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return { error: "no `files` object" };
  const out: Prints = {};
  const bad: string[] = [];
  for (const [f, v] of Object.entries(files)) {
    const m = typeof v === "string" ? /^(\d+) \| ([0-9a-f]{10}(?: [0-9a-f]{10})*)$/.exec(v) : null;
    const prints = m?.[2].split(" ") ?? [];
    if (!m || Number(m[1]) !== prints.length) bad.push(f);
    else out[f] = prints;
  }
  if (bad.length) return { error: `not a count and that many 10-digit prints for ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? " …" : ""}` };
  return { files: out };
}

/** How many times each print occurs. */
function counts(prints: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of prints) out.set(p, (out.get(p) ?? 0) + 1);
  return out;
}

/**
 * Each file's prints against the record's. A file with a print more often
 * than the record has it grew: its lines with a print the record lacks are
 * named (or, when there are none, its lines with a print the record holds
 * fewer times, such as a repeated call), with every copy over any line whose
 * print rose. A file that only lost prints is gone or fell.
 */
function compare(m: { copies: Copy[]; held: Record<string, Held[]> }, was: Prints): { grew: string[]; fell: string[] } {
  const grew: string[] = [];
  const fell: string[] = [];
  for (const f of [...new Set([...Object.keys(was), ...Object.keys(m.held)])].sort()) {
    const held = m.held[f] ?? [];
    const before = counts(was[f] ?? []);
    const now = counts(held.map((h) => h.print));
    const more = new Set([...now].filter(([p, k]) => k > (before.get(p) ?? 0)).map(([p]) => p));
    const fewer = [...before].some(([p, k]) => k > (now.get(p) ?? 0));
    const head = `  ${f}: ${(was[f] ?? []).length} → ${held.length} lines`;
    if (more.size) {
      const absent = new Set([...more].filter((p) => !before.has(p)));
      const sure = held.filter((h) => absent.has(h.print)).map((h) => h.line);
      const repeated = held.filter((h) => more.has(h.print) && !absent.has(h.print)).map((h) => h.line);
      const lines = new Set(sure.length ? sure : repeated);
      const also = sure.length && repeated.length ? ` (and text the record holds fewer times, on ${repeated.length} other line${repeated.length > 1 ? "s" : ""})` : "";
      const rose = new Set([...sure, ...repeated]);
      grew.push(`${head}; code inside a copy and not in the record: line${lines.size > 1 ? "s" : ""} ${ranges([...lines])}${also}`,
        ...m.copies.filter((c) => [c.a, c.b].some((p) => p.name === f && [...rose].some((l) => l >= p.start && l <= p.end))).map((c) => `      ${c.at}`));
    } else if (fewer) {
      fell.push(head);
    }
  }
  return { grew, fell };
}

const CAUSES = "Each line not in the record is in one of: a new copy (move its code to one place both import); a copy edited in one place (does the change belong in its other places too?); a copy edited alike in its places, or reformatted; a copy's edge moved (an edit or a rename can move one). A change that is meant is recorded: run `bun scripts/check-copies.ts --write` (it prints this comparison again; paste it into the pull request) and commit " + RECORD_NAME + " with it.";

/**
 * The judgement: findings first (with them nothing is compared or written),
 * then the record's reading, then each file's prints against it. With
 * `--write` the comparison is printed and the record written, whatever it shows,
 * unless git left the record conflicted.
 */
function judge(m: { copies: Copy[]; held: Record<string, Held[]> }, findings: string[], recorded: { files: Prints } | { error: string; conflict?: boolean }, write: boolean, said: string): Outcome {
  if (findings.length) return { lines: [...findings, "", `check-copies: ${findings.length} finding(s); the copies were not compared with ${RECORD_NAME}${write ? ", and it was not written" : ""}.`], code: 1 };
  if ("error" in recorded && recorded.conflict) {
    return { lines: [`check-copies: ${RECORD_NAME} ${recorded.error}. Don't write it over: that would record whatever copies the merge made, unread. Take main's record (\`git checkout <main> -- ${RECORD_NAME}\`), run the check, read each line it names as any new copy, then run --write.`], code: 1 };
  }
  if ("error" in recorded) {
    if (write) return { lines: [`check-copies: wrote ${RECORD_NAME} (there was no record to compare it with: ${recorded.error}) — ${said}.`], code: 0, record: printsOf(m.held) };
    return { lines: [`check-copies: ${RECORD_NAME} is missing or not a record this check wrote (${recorded.error}): run \`bun scripts/check-copies.ts --write\` and commit it.`], code: 1 };
  }
  const { grew, fell } = compare(m, recorded.files);
  const shown = [
    ...(grew.length ? ["Code lines inside copies that the record does not hold, by file (the copies over them, both places):", ...grew] : []),
    ...(fell.length ? ["Code lines inside copies that are gone, by file:", ...fell] : []),
  ];
  const tally = `${n(total(m.held))} code lines inside copies in our own code, and ${RECORD_NAME} records ${n(total(recorded.files))}`;
  if (write) return { lines: [...shown, ...(shown.length ? [""] : []), `check-copies: wrote ${RECORD_NAME} — ${said}; the tree has ${tally} before this write.`], code: 0, record: printsOf(m.held) };
  if (!shown.length) return { lines: [`check-copies: PASS — ${said}, as ${RECORD_NAME} records.`], code: 0 };
  return { lines: [...shown, "", `check-copies: the tree has ${tally}. ${grew.length ? CAUSES : `A change that is meant is recorded: run \`bun scripts/check-copies.ts --write\` and commit ${RECORD_NAME} with it.`}`], code: 1 };
}

/** Line numbers as runs: 3-5, 9. */
function ranges(lines: number[]): string {
  const sorted = [...lines].sort((x, y) => x - y);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(j > i ? `${sorted[i]}-${sorted[j]}` : `${sorted[i]}`);
    i = j;
  }
  return out.join(", ");
}

/**
 * The whole read of `files` (paths under `from`), as the tree and the probe
 * are read alike: prepared under `to`, measured, every path that is not a file,
 * holds a raw line separator or is not read as code a finding (with `extra`,
 * the caller's own), then judged against `recorded`, the record's text.
 */
function assess(scanner: Scanner, oxlint: string, from: string, to: string, files: string[], recorded: string, write: boolean, extra: string[], label: (m: Measure, read: number, symlinks: number) => string): { outcome: Outcome; m: Measure; read: number } {
  const prepared = prepare(from, to, files);
  if (!prepared.copied.length) stop(`no file to read under ${from}`);
  const m = measure(scanner, oxlint, to, prepared.copied, prepared.largest);
  const findings = [
    ...extra,
    ...prepared.notFiles.map((f) => `${f}: a tracked path with a TS or JS name that is neither a file nor a symlink, so nothing in it is checked`),
    ...prepared.separators.map((f) => `${f}: it holds a raw U+2028 or U+2029, a line end to JS and not to jscpd, so a copy written across such lines is not found; write it as the \\u2028 or \\u2029 escape`),
    ...m.unread.map((u) => `${u}; so nothing in it is checked`),
  ];
  const outcome = judge(m, findings, recorded ? readRecord(recorded) : { error: "no file" }, write, label(m, prepared.copied.length, prepared.symlinks.length));
  return { outcome, m, read: prepared.copied.length };
}

/** The body of probe case `k`: its own constants, so no two cases share a copy. */
function body(k: number, ts: boolean): string[] {
  const head = ts ? `export function case${k}(input: number[], offset: number): number {` : `export function case${k}(input, offset) {`;
  return [head, ...Array.from({ length: 20 }, (_, i) => `  const v${i} = input.map((x) => x * ${k * 100 + i} + offset).filter((y) => y > ${k * 1000 + i});`), "  return offset;", "}"];
}

/** The probe's cases of printOf, readRecord and judge, each with what it must give; what went wrong. */
function judgeCases(): string[] {
  const wrong: string[] = [];
  if (printOf("  const a  =\t1; ") !== printOf("const a = 1;") || printOf("const a = 1;") === printOf("const a = 2;") || !/^[0-9a-f]{10}$/.test(printOf("x"))) wrong.push("printOf does not fold white space alone into one print, or gives two texts one print");
  const copy = (a: string, as: number, ae: number, b: string, bs: number, be: number): Copy => ({ a: { name: a, start: as, end: ae }, b: { name: b, start: bs, end: be }, at: `${a}:${as}-${ae} ~ ${b}:${bs}-${be}` });
  const P = (i: number) => i.toString(16).padStart(10, "0");
  const lines = (from: number, n: number, first: number) => Array.from({ length: n }, (_, i) => ({ line: from + i, print: P(first + i) }));
  // a.ts 1-10 and b.ts 5-14 hold one copy: line by line, the same prints 1-10.
  const m = { copies: [copy("a.ts", 1, 10, "b.ts", 5, 14)], held: { "a.ts": lines(1, 10, 1), "b.ts": lines(5, 10, 1) } };
  const ps = (first: number, n: number) => Array.from({ length: n }, (_, i) => P(first + i));
  const rec = (files: Prints) => ({ files });
  const want = (name: string, o: Outcome, code: number, has: string[], record: boolean) => {
    const text = o.lines.join("\n");
    if (o.code !== code || has.some((h) => !text.includes(h)) || (o.record !== undefined) !== record) wrong.push(`${name}: got exit ${o.code}${o.record ? " with a record" : ""}: ${text.slice(0, 300)}`);
  };
  const same = { "a.ts": ps(1, 10), "b.ts": ps(1, 10) };
  want("equal", judge(m, [], rec(same), false, "S"), 0, ["PASS — S"], false);
  want("grew", judge(m, [], rec({ "a.ts": ps(1, 10), "b.ts": ps(1, 4) }), false, "S"), 1, ["b.ts: 4 → 10 lines; code inside a copy and not in the record: lines 9-14", "a.ts:1-10 ~ b.ts:5-14", "records 14"], false);
  want("new file", judge(m, [], rec({ "a.ts": ps(1, 10) }), false, "S"), 1, ["b.ts: 0 → 10 lines; code inside a copy and not in the record: lines 5-14", "a.ts:1-10 ~ b.ts:5-14"], false);
  want("swap: one line's print new, the count the same", judge(m, [], rec({ "a.ts": [...ps(1, 9), P(99)], "b.ts": ps(1, 10) }), false, "S"), 1, ["a.ts: 10 → 10 lines; code inside a copy and not in the record: line 10", "a.ts:1-10 ~ b.ts:5-14"], false);
  want("a print new to the record where it repeats another", judge(m, [], rec({ "a.ts": [...ps(1, 9), P(1)], "b.ts": ps(1, 10) }), false, "S"), 1, ["a.ts: 10 → 10 lines; code inside a copy and not in the record: line 10"], false);
  // a.ts holds prints 1, 2, 3, 1: print 3 is new, print 1 is held once more than recorded.
  const m2 = { copies: [copy("a.ts", 1, 4, "b.ts", 1, 4)], held: { "a.ts": [{ line: 1, print: P(1) }, { line: 2, print: P(2) }, { line: 3, print: P(3) }, { line: 4, print: P(1) }] } };
  want("a new print and a repeated one", judge(m2, [], rec({ "a.ts": [P(1), P(2)] }), false, "S"), 1, ["a.ts: 2 → 4 lines; code inside a copy and not in the record: line 3 (and text the record holds fewer times, on 2 other lines)"], false);
  want("only a repeated print", judge(m2, [], rec({ "a.ts": [P(1), P(2), P(3)] }), false, "S"), 1, ["a.ts: 3 → 4 lines; code inside a copy and not in the record: lines 1, 4"], false);
  want("fell", judge(m, [], rec({ ...same, "c.ts": ps(50, 7) }), false, "S"), 1, ["gone", "c.ts: 7 → 0 lines", "--write"], false);
  want("fell by one", judge(m, [], rec({ "a.ts": [...ps(1, 10), P(1)], "b.ts": ps(1, 10) }), false, "S"), 1, ["a.ts: 11 → 10 lines"], false);
  want("one grew, another fell", judge(m, [], rec({ "a.ts": [...ps(1, 10), P(1)], "b.ts": ps(1, 9) }), false, "S"), 1, ["a.ts: 11 → 10 lines", "b.ts: 9 → 10 lines; code inside a copy and not in the record: line 14", "a copy edited in one place"], false);
  // A new copy over repeated text alone: every copy over a line whose print rose is listed, not only those over the lines named.
  // a.ts 9-10 repeat 3-4 (the new copy), and line 20 is new text in another copy.
  const m3 = { copies: [copy("a.ts", 1, 4, "b.ts", 1, 4), copy("a.ts", 3, 4, "a.ts", 9, 10), copy("a.ts", 20, 20, "c.ts", 1, 1)], held: { "a.ts": [{ line: 1, print: P(1) }, { line: 2, print: P(2) }, { line: 3, print: P(3) }, { line: 4, print: P(4) }, { line: 9, print: P(3) }, { line: 10, print: P(4) }, { line: 20, print: P(9) }] } };
  want("a new copy of repeated text", judge(m3, [], rec({ "a.ts": [P(1), P(2), P(3), P(4)] }), false, "S"), 1, ["a.ts: 4 → 7 lines; code inside a copy and not in the record: line 20 (and text the record holds fewer times, on 4 other lines)", "a.ts:3-4 ~ a.ts:9-10", "a.ts:20-20 ~ c.ts:1-1"], false);
  want("findings", judge(m, ["x.ts: unread"], rec(same), false, "S"), 1, ["x.ts: unread", "1 finding(s)"], false);
  want("findings with --write", judge(m, ["x.ts: unread"], { error: "e" }, true, "S"), 1, ["it was not written"], false);
  want("--write over no record", judge(m, [], { error: "e" }, true, "S"), 0, ["wrote", "no record to compare it with"], true);
  want("--write prints the comparison", judge(m, [], rec({ "a.ts": ps(1, 10), "b.ts": ps(1, 4) }), true, "S"), 0, ["b.ts: 4 → 10 lines", "a.ts:1-10 ~ b.ts:5-14", "wrote", "records 14 before this write"], true);
  want("a conflicted record", judge(m, [], readRecord(`{\n<<<<<<< HEAD\n  "files": {}\n=======\n  "files": {}\n>>>>>>> topic\n}\n`), false, "S"), 1, ["conflict markers", "Don't write it over", "git checkout <main>"], false);
  want("a conflicted record and --write", judge(m, [], readRecord("<<<<<<< HEAD\n"), true, "S"), 1, ["Don't write it over"], false);
  want("no record", judge(m, [], { error: "e" }, false, "S"), 1, ["missing or not a record", "(e)"], false);
  const ok = `2 | ${P(1)} ${P(2)}`;
  for (const [text, good] of [[`{"files":{"a.ts":"${ok}"}}`, true], [`{"files":{}}`, true], [`{"files":{"a.ts":"3 | ${P(1)} ${P(2)}"}}`, false], [`{"files":{"a.ts":"${P(1)} ${P(2)}"}}`, false], [`{"files":{"a.ts":3}}`, false], [`{"files":{"a.ts":""}}`, false], [`{"files":{"a.ts":"${ok} "}}`, false], [`{"files":{"a.ts":"1 | ${P(1)}x"}}`, false], [`{"files":{"a.ts":["${P(1)}"]}}`, false], [`{"files":[3]}`, false], ["null", false], ["<<<<<<< HEAD", false]] as [string, boolean][]) {
    if (("files" in readRecord(text)) !== good) wrong.push(`readRecord(${text}) should ${good ? "read" : "refuse"} it`);
  }
  // The writer's text reads back as what it wrote.
  const back = readRecord(recordText({ "a.ts": [P(1), P(1), P(2)], "b c.ts": [P(3)] }));
  if (!("files" in back) || JSON.stringify(back.files) !== JSON.stringify({ "a.ts": [P(1), P(1), P(2)], "b c.ts": [P(3)] })) wrong.push(`recordText does not read back as what it wrote: ${JSON.stringify(back)}`);
  return wrong;
}

/** The whole check: what to print, the exit code, and the record to write. */
function check(dir: string, write: boolean): Outcome {
  // The pin: the jscpd installed, and the binary it runs, are the version
  // scripts/package.json names, so a stale install cannot pass a tree.
  const pinned = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).devDependencies?.jscpd;
  if (typeof pinned !== "string") stop("scripts/package.json pins no jscpd in its devDependencies");
  if (!/^\d+\.\d+\.\d+$/.test(pinned)) stop(`scripts/package.json pins jscpd as ${pinned}: pin one exact version`);
  if (!existsSync(join(JSCPD_DIR, "package.json"))) stop("no jscpd in scripts/node_modules: run `bun install --frozen-lockfile` in scripts/ first");
  const installed = JSON.parse(readFileSync(join(JSCPD_DIR, "package.json"), "utf8")).version;
  if (installed !== pinned) stop(`scripts/node_modules holds jscpd ${installed}, and scripts/package.json pins ${pinned}: run \`bun install --frozen-lockfile\` in scripts/`);
  // The launcher finds this platform's binary (a package of its own); it throws when there is none.
  const { runJscpd } = createRequire(join(JSCPD_DIR, "index.js"))("./index.js") as { runJscpd: Run };
  const version = runJscpd(["-V"], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 20 });
  if (version.error) stop(`jscpd's binary did not run: ${version.error.message}`);
  if (version.stdout.trim() !== `jscpd ${pinned}`) stop(`jscpd's binary says ${JSON.stringify(version.stdout.trim())}, not jscpd ${pinned}: run \`bun install --frozen-lockfile\` in scripts/`);
  const oxPinned = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).devDependencies?.oxlint;
  if (typeof oxPinned !== "string" || !existsSync(OXLINT)) stop("no pinned oxlint in scripts/node_modules (it parses each file): run `bun install --frozen-lockfile` in scripts/ first");
  const oxInstalled = JSON.parse(readFileSync(join(OXLINT_DIR, "package.json"), "utf8")).version;
  if (oxInstalled !== oxPinned) stop(`scripts/node_modules holds oxlint ${oxInstalled}, and scripts/package.json pins ${oxPinned}: run \`bun install --frozen-lockfile\` in scripts/`);
  const scanner = new Scanner(runJscpd, dir);

  // The scope's rule, and the judgement, over fixed cases.
  const SCOPE: [string, boolean][] = [
    ["server-portable/store.ts", true], ["db/consolidate.ts", true], ["evals/lib.ts", true], ["deploy/auth/server.ts", true],
    ["dashboard/src/lib/tidy.ts", true], ["scripts/check-unused.ts", true], ["db/config.mjs", true], ["db/contest-x.ts", true],
    [".github/ci/test-counts-page.ts", true], ["deploy/auth/restart-check.ts", true], ["scripts/agent-runner/checks-probe.ts", true],
    ["scripts/agent-runner/board.ts", true], ["scripts/check-consistency.ts", true], ["db/test-schema.ts", false],
    ["db/test-live.ts", false], ["server-portable/test-support.ts", false], ["dashboard/smoke.ts", false], ["x/y.test.ts", false],
    ["scripts/agent-runner/board-check.ts", false], ["db/test-schema/part-2.ts", false], ["db/test-schema/support.ts", false],
    ["db/version.d.mts", false], ["db/a.d.ts", false], ["recipes/x/server.ts", false], ["integrations/_shared/auth.ts", false],
    ["extensions/x/index.ts", false], ["deploy/smoke.sh", false], ["dashboard/src/App.svelte", false],
  ];
  const misread = SCOPE.filter(([p, want]) => inScope(p) !== want);
  if (misread.length) stop(`the scope's rule did not read its list as it must: ${misread.map(([p, want]) => `${p} should be ${want ? "in" : "out"}`).join(", ")}`);
  const wrongJudged = judgeCases();
  if (wrongJudged.length) stop(`the judgement against the record did not read its cases as it must:\n  ${wrongJudged.join("\n  ")}`);

  // The probe, read by the tree's own function: written, prepared, measured.
  // The markers are built from parts, so this file holds none.
  const ignore = "jscpd:" + "ignore";
  const filler = Array.from({ length: 40000 }, (_, i) => `export const f${i} = ${i};`);
  // Two files share only this, a copy under 70 tokens.
  const short = ["export function short(a: number): number {", "  const b = a * 2 + 1;", "  const c = b * 3 - a;", "  const d = c + b + a;", "  return d - a;", "}"];
  const probes: Record<string, string[] | Buffer> = {
    "a.ts": body(1, true),
    "b.ts": ["export const pad = 1;", ...body(1, true)],
    "within.ts": [...body(2, true), "", ...body(2, true).map((l) => l.replace("case2", "again2"))],
    "hidden-a.ts": body(3, true),
    "hidden-b.ts": [`// ${ignore}-start`, ...body(3, true), `// ${ignore}-end`],
    "big.ts": [...filler, ...body(4, true)],
    "big-b.ts": body(4, true),
    "c.mjs": body(5, false),
    "d.js": body(5, false),
    "short-a.ts": [...body(6, true), ...short],
    "short-b.ts": [...body(7, true), ...short],
    "tiny.ts": ["export const x = 1;"],
    "cut-a.ts": [...body(8, true), "export const open = {"],
    "cut-b.ts": body(8, true),
    "cr-a.ts": Buffer.from(`${body(9, true).join("\r")}\r`),
    "cr-b.ts": body(9, true),
    "latin1.ts": Buffer.concat([Buffer.from(`${body(10, true).join("\n")}\n// caf`), Buffer.from([0xe9]), Buffer.from("\n")]),
    "latin1-b.ts": body(10, true),
    "oxc-only.ts": [...body(11, true), "export const made = new holder?.Maker();"],
    "oxc-only-b.ts": body(11, true),
    "tri-a.ts": body(12, true),
    "tri-b.ts": body(12, true),
    "tri-c.ts": body(12, true),
    // Cut short where a block after it would complete it (export default function …).
    "tail-a.ts": [...body(13, true), "export default"],
    "tail-b.ts": body(13, true),
    "bom.ts": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${body(14, true).join("\n")}\n`)]),
    "bom-b.ts": body(14, true),
    "shebang.ts": ["#!/usr/bin/env bun", ...body(15, true)],
    "shebang-b.ts": body(15, true),
    // A `#!` past the first line: jscpd reads up to it and no further, so only oxlint's parse names this file.
    "bang.ts": [...body(17, true), "#!/usr/bin/env bun", ...body(18, true)],
    "bang-b.ts": body(18, true),
    "sep.ts": [body(16, true).join("\u2028")],
    "sep2.ts": [body(20, true).join("\u2029")],
    // One copy whose places differ in a comment line and a blank line, which jscpd skips: they are not held.
    "comment-a.ts": [...body(19, true).slice(0, 10), "  // the first place's words", ...body(19, true).slice(10)],
    "comment-b.ts": [...body(19, true).slice(0, 10), "  /* the second place's words */", "", ...body(19, true).slice(10)],
    "sep-b.ts": body(16, true),
  };
  const WANT_COPIES = [
    "a.ts:1-23 ~ b.ts:2-24",
    "within.ts:1-23 ~ within.ts:25-47",
    "hidden-a.ts:1-23 ~ hidden-b.ts:2-24",
    "big-b.ts:1-23 ~ big.ts:40001-40023",
    "c.mjs:1-23 ~ d.js:1-23",
    "cr-a.ts:1-23 ~ cr-b.ts:1-23",
    "tri-a.ts:1-23 ~ tri-b.ts:1-23",
    "tri-a.ts:1-23 ~ tri-c.ts:1-23",
    "bom-b.ts:1-23 ~ bom.ts:1-23",
    "shebang-b.ts:1-23 ~ shebang.ts:2-24",
    "comment-a.ts:1-24 ~ comment-b.ts:1-25",
  ];
  const WANT_LINES = { "a.ts": 23, "b.ts": 23, "big-b.ts": 23, "big.ts": 23, "bom-b.ts": 23, "bom.ts": 23, "c.mjs": 23, "comment-a.ts": 23, "comment-b.ts": 23, "cr-a.ts": 23, "cr-b.ts": 23, "d.js": 23, "hidden-a.ts": 23, "hidden-b.ts": 23, "shebang-b.ts": 23, "shebang.ts": 23, "tri-a.ts": 23, "tri-b.ts": 23, "tri-c.ts": 23, "within.ts": 46 };
  // Each of the five files not read as code, with what its line must hold: oxc's reason, and for latin1.ts jscpd's too.
  const WANT_UNREAD: [string, string[]][] = [
    ["bang.ts", ["it does not parse (line 24: Invalid Character"]],
    ["cut-a.ts", ["it does not parse (line 25:"]],
    ["latin1.ts", ["oxc cannot read it (", "it is not UTF-8, and jscpd skips such a file"]],
    ["oxc-only.ts", ["it does not parse (line 24: Invalid optional chain"]],
    ["tail-a.ts", ["it does not parse (line 25:"]],
  ];
  const probeFrom = join(dir, "probe-src");
  const probeTo = join(dir, "probe");
  mkdirSync(probeFrom);
  for (const [name, content] of Object.entries(probes)) writeFileSync(join(probeFrom, name), Buffer.isBuffer(content) ? content : `${content.join("\n")}\n`);
  // A symlink to a.ts: read, it would be one more copy of a.ts's body.
  symlinkSync("a.ts", join(probeFrom, "link.ts"));
  if (Buffer.byteLength(`${(probes["big.ts"] as string[]).join("\n")}\n`) <= 1 << 20) stop("the probe's big.ts is not over 1 MB, so it proves nothing about the size limit");
  const label = () => "S";
  const names = [...Object.keys(probes), "link.ts"];
  const whole = assess(scanner, OXLINT, probeFrom, probeTo, names, "", false, [], label);
  const probed = whole.m;
  const gotCopies = probed.copies.map((c) => c.at).sort();
  // The five files not read as code, each with its reasons; one oxc refused gives oxc's alone, not also the unnamed one.
  const unreadRight = probed.unread.length === WANT_UNREAD.length && WANT_UNREAD.every(([f, has]) => probed.unread.some((u) => u.startsWith(`${f}: `) && has.every((h) => u.includes(h))))
    && !probed.unread.some((u) => u.includes("does not parse") && u.includes(UNNAMED));
  const gotLines = Object.fromEntries(Object.entries(probed.held).map(([f, h]) => [f, h.length]));
  // Each held line is the file's own, at its number, with that line's print: a.ts holds body 1 at
  // lines 1-23 and b.ts at 2-24; comment-a.ts and comment-b.ts hold body 19's code lines, their comment
  // and blank lines not held.
  const heldAs = (from: number, lines: string[]) => lines.map((text, i) => ({ line: from + i, print: printOf(text) }));
  const b19 = body(19, true);
  const WANT_HELD: Record<string, Held[]> = {
    "a.ts": heldAs(1, body(1, true)),
    "b.ts": heldAs(2, body(1, true)),
    "comment-a.ts": [...heldAs(1, b19.slice(0, 10)), ...heldAs(12, b19.slice(10))],
    "comment-b.ts": [...heldAs(1, b19.slice(0, 10)), ...heldAs(13, b19.slice(10))],
  };
  const printsRight = Object.entries(WANT_HELD).every(([f, want]) => JSON.stringify(probed.held[f]) === JSON.stringify(want));
  if (JSON.stringify(gotCopies) !== JSON.stringify([...WANT_COPIES].sort()) || JSON.stringify(gotLines) !== JSON.stringify(WANT_LINES) || !unreadRight || !printsRight) {
    stop(`its probe did not read as it must, with jscpd ${pinned}:\n  wanted copies ${WANT_COPIES.join(", ")}\n  got           ${gotCopies.join(", ") || "none"}\n  wanted lines ${JSON.stringify(WANT_LINES)}\n  got          ${JSON.stringify(gotLines)}\n  the held lines and prints of a.ts, b.ts, comment-a.ts and comment-b.ts as planted: ${printsRight}\n  wanted not read as code: ${WANT_UNREAD.map(([f, has]) => `${f} (${has.join(" + ")})`).join("; ")}\n  got                      ${probed.unread.join("; ") || "none"}`);
  }
  // The same read, judged: with its files not read as code, its separator files
  // and a caller's finding it fails, naming each, and writes no record; without
  // them, it passes its own record.
  const failed = assess(scanner, OXLINT, probeFrom, `${probeTo}-w`, names, "", true, ["extra.ts: the caller's own finding"], label).outcome;
  const unreadNames = [...WANT_UNREAD.map(([f]) => f), "sep.ts", "sep2.ts", "extra.ts"];
  const readable = names.filter((f) => !unreadNames.includes(f));
  const passed = assess(scanner, OXLINT, probeFrom, `${probeTo}-ok`, readable, recordText(printsOf(whole.m.held)), false, [], label).outcome;
  if (failed.code !== 1 || failed.record || unreadNames.some((u) => !failed.lines.some((l) => l.startsWith(`${u}: `))) || passed.code !== 0) {
    stop(`its probe was not judged as it must, with jscpd ${pinned}: with its files not read as code, wanted exit 1 naming ${unreadNames.join(", ")} and no record, got exit ${failed.code}${failed.record ? " with a record" : ""}: ${failed.lines.join(" | ").slice(0, 600)}; without them, wanted a PASS, got exit ${passed.code}: ${passed.lines.join(" | ").slice(0, 600)}`);
  }

  // The tree.
  const findings: string[] = [];
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: ROOT });
    if (r.exitCode !== 0) stop(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
    return r.stdout.toString().split("\0").filter(Boolean);
  };
  const tracked = git(["ls-files", "-z"]);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).filter(inScope);
  const trackedSet = new Set(tracked);
  for (const p of NOT_A_TEST) if (!trackedSet.has(p)) findings.push(`${p}: NOT_A_TEST in scripts/check-copies.ts names it, and git does not track it; take it out of the list`);
  const onDisk = existsSync(RECORD) ? readFileSync(RECORD, "utf8") : "";
  const { outcome } = assess(scanner, OXLINT, ROOT, join(dir, "tree"), tracked.filter(inScope), onDisk, write, findings, (m, read, symlinks) =>
    `jscpd ${pinned}: ${n(total(m.held))} code lines inside ${n(m.copies.length)} copies, in ${Object.keys(m.held).length} of the ${n(read)} files of our own code (its probe read first; every file read as code${symlinks ? `; ${symlinks} symlink(s) not read` : ""})`);
  if (untracked.length) outcome.lines.push(`check-copies: not read, as git does not track them (git add them to have them checked): ${untracked.join(", ")}`);
  return outcome;
}

const args = process.argv.slice(2);
let dir: string | undefined;
let result: Outcome;
if (args.some((a) => a !== "--write")) {
  result = { lines: [`check-copies: unknown argument(s) ${args.filter((a) => a !== "--write").join(" ")}; the one flag is --write`], code: 2 };
} else {
  try {
    dir = mkdtempSync(join(tmpdir(), "check-copies-"));
    result = check(dir, args.includes("--write"));
    if (result.record) writeFileSync(RECORD, recordText(result.record));
  } catch (e) {
    result = { lines: [`check-copies: ${e instanceof Stop ? e.message : `threw: ${(e as Error)?.stack ?? e}`}`], code: 2 };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
(result.code === 2 ? console.error : console.log)(result.lines.join("\n"));
process.exit(result.code);
