#!/usr/bin/env bun
/**
 * check-copies.ts — copied code in our own code can only fall (SMD-5386).
 *
 * No check found code copied from one place to another: every past cleanup of
 * one began because someone noticed it (SMD-4308, SMD-4727, SMD-2636). This
 * one runs jscpd, pinned in scripts/package.json, for exact copies of 70
 * tokens and 5 lines or more, and holds what it finds to
 * scripts/copied-code.json: for each file, how many of its lines lie inside a
 * copy (of a place in it or in another file), each line once however many
 * copies hold it. The measured files must equal the record. A file whose
 * count grew, or one that is new, fails, with both places of each copy in
 * it; so does one whose count fell, so slack a removal frees cannot be spent
 * on a later copy. Either way, a change that is meant runs `--write` and
 * commits the record with it, where review sees it.
 *
 * Why a count per file and not per pair of files (review pass 1): jscpd
 * reports each copy against one earlier place it saw, so when three or more
 * files share a block, which pairs it names depends on edits elsewhere and
 * on path order. An edit that added no copy moved 22 pairs, 11 of them
 * between files it never touched; the lines of a file inside some copy
 * moved in the edited file alone. A rename that moves a file ahead of its
 * partners in path order still moves the copies' edges, so its neighbours'
 * counts shift by a few lines; the rename rewrites the record anyway.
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
 * untracked file is not either: the summary names each in scope.
 *
 * What jscpd would otherwise miss without a word, held:
 *  - a file larger than --max-size (1 MB by default: check-consistency.ts is
 *    larger): the limit passed is above the largest file in scope;
 *  - a copy between `jscpd:ignore-start` and `-end`: jscpd reads a copy of
 *    each file, made in a temporary directory, in which every `jscpd:ignore`
 *    reads `jscpd:defuse` (as long, so every line stays);
 *  - a copy in a file whose lines end in a lone CR: jscpd reads such a file
 *    as one line, too short for a copy. In the copy each lone CR reads LF (as
 *    long, and an editor counts the lines the same);
 *  - every copy in a file jscpd does not read as code. It skips a file that
 *    is not UTF-8; it parses JS and TS with oxc, and reads a file oxc refuses
 *    another way, whose tokens match no file that parsed (a function copied
 *    whole into db/retag.ts was found, the same lines cut short were not, and
 *    the file's other copies went too). So a second run reads each file with
 *    the same block of code (SENTINEL) appended, beside a reference file per
 *    extension holding that block alone: a file read as code holds a copy of
 *    the block that links it, through the copies jscpd reports, to its
 *    reference. One that is not linked is a finding, with the reason when
 *    one can be named (not UTF-8; Bun's transpiler's error and its place).
 *    The block makes every file long enough to count, so a file too small to
 *    hold a copy is read as code too.
 * jscpd 5.4.3 compares a TS file with a TS file and a JS file with a JS file,
 * never a TS file with a JS one, `--cross-formats` or not, and never `.ts`
 * with `.tsx` or `.js` with `.jsx` (none of either is in scope today).
 *
 * Before the tree, a probe: files written to a temporary directory, each case
 * its own body so no two match by chance, read by the same function the tree
 * is read by. It must report exactly the copies it holds, at their lines, and
 * the lines each file holds inside them: across two files, within one,
 * between ignore markers, in JS, in a file over 1 MB, and in a file whose
 * lines end in a lone CR; no copy under 70 tokens; and exactly its three
 * files that are not read as code (one not UTF-8, one cut short, one Bun's
 * transpiler accepts and oxc refuses), with its tiny file read and its symlink not. The scope's
 * rule is read over fixed paths, and the record's reading and the judgement
 * against it over fixed cases. An upgrade that reads otherwise, or a step
 * that stops working, fails here rather than passing the tree.
 *
 * Run: bun scripts/check-copies.ts [--write]   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 the tree matches the record (or, with --write, the record was
 * written); 1 findings: files that differ from the record, a file jscpd does
 * not read as code, a record this check did not write; 2 the tool, its pin or
 * its probe did not hold, which is never the tree's fault.
 */
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const JSCPD_DIR = join(HERE, "node_modules", "jscpd");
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
 * The block the second run appends to each file: code in any TS or JS file,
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
/** What a read of some files found: the copies, each file's lines inside them, the files not read as code (each with why). */
type Measure = { copies: Copy[]; lines: Record<string, number>; unread: string[] };
type Outcome = { lines: string[]; code: number; record?: Record<string, number> };

/**
 * Copies of `files` (paths under `from`) under `to`, each ignore marker
 * defused and each lone CR made LF. Read and written as latin1, so every byte
 * is copied as it is. A path missing from the working tree is left out (git
 * still tracks it; CI's checkout has it), and so is a symlink; one that is
 * neither a file nor a symlink is returned to be named.
 */
function prepare(from: string, to: string, files: string[]): { copied: string[]; symlinks: string[]; notFiles: string[]; largest: number } {
  const copied: string[] = [];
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
    writeFileSync(join(to, f), readFileSync(join(from, f), "latin1").replace(MARKER, DEFUSED).replace(LONE_CR, "\n"), "latin1");
    copied.push(f);
  }
  return { copied, symlinks, notFiles, largest };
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
   * jscpd over `files`, from `cwd`, every count given, no config file, no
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

/** Each file's lines inside some copy, each line once, in the order of the file names. */
function linesOf(copies: Copy[]): Record<string, number> {
  const held = new Map<string, Set<number>>();
  for (const c of copies) {
    for (const p of [c.a, c.b]) {
      const s = held.get(p.name) ?? new Set<number>();
      for (let l = p.start; l <= p.end; l++) s.add(l);
      held.set(p.name, s);
    }
  }
  const out: Record<string, number> = {};
  for (const name of [...held.keys()].sort()) out[name] = held.get(name)!.size;
  return out;
}

const total = (m: Record<string, number>) => Object.values(m).reduce((s, x) => s + x, 0);
const n = (x: number) => x.toLocaleString("en-US");

/** Why `file` (under `root`) may not be read as code, as far as can be said. */
function whyUnread(root: string, file: string): string {
  const bytes = readFileSync(join(root, file));
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "it is not UTF-8, and jscpd skips such a file";
  }
  const loader = ({ ".tsx": "tsx", ".jsx": "jsx", ".js": "js", ".mjs": "js", ".cjs": "js" } as Record<string, "tsx" | "jsx" | "js">)[extname(file)] ?? "ts";
  try {
    new Bun.Transpiler({ loader }).transformSync(bytes.toString("utf8"));
  } catch (e) {
    const p = (e as { position?: { line?: number; column?: number } })?.position;
    const where = p?.line ? `line ${p.line}, column ${p.column}: ` : "";
    return `it does not parse (${where}${String((e as Error)?.message ?? e).split("\n")[0]}), and jscpd reads such a file another way, in which none of its copies is found`;
  }
  return "jscpd's parser (oxc) refuses it, though Bun's transpiler does not, and jscpd reads such a file another way, in which none of its copies is found";
}

/**
 * The read of `files` (paths under `dir`, prepared): the copies jscpd finds
 * and each file's lines inside them, then the files it does not read as code.
 * That second run copies each file under `${dir}-read` with SENTINEL appended,
 * beside one reference file per extension holding SENTINEL alone, and links
 * the files of every copy it reports: a file not linked to its extension's
 * reference was not read as code.
 */
function measure(scanner: Scanner, dir: string, files: string[], largest: number): Measure {
  const copies = scanner.scan(dir, files, largest + 1);
  if (files.some((f) => f.startsWith(`${REFERENCE_DIR}/`))) stop(`a file to read is under ${REFERENCE_DIR}/, which the read as code needs for itself`);
  const readDir = `${dir}-read`;
  rmSync(readDir, { recursive: true, force: true });
  const refs = new Map<string, string>();
  for (const f of files) {
    const ext = extname(f);
    if (!refs.has(ext)) refs.set(ext, `${REFERENCE_DIR}/reference${ext}`);
    mkdirSync(dirname(join(readDir, f)), { recursive: true });
    writeFileSync(join(readDir, f), Buffer.concat([readFileSync(join(dir, f)), Buffer.from(`\n\n${SENTINEL}`)]));
  }
  mkdirSync(join(readDir, REFERENCE_DIR), { recursive: true });
  for (const ref of refs.values()) writeFileSync(join(readDir, ref), SENTINEL);
  const linked = scanner.scan(readDir, [...refs.values(), ...files], largest + SENTINEL.length + 3);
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
  const unread = files.filter((f) => find(f) !== find(refs.get(extname(f))!)).map((f) => `${f}: ${whyUnread(dir, f)}`);
  rmSync(readDir, { recursive: true, force: true });
  return { copies, lines: linesOf(copies), unread };
}

/** The record's files, or why the text is not a record this check wrote. */
function readRecord(text: string): { files: Record<string, number> } | { error: string } {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch (e) {
    return { error: `not JSON (${(e as Error).message})` };
  }
  const files = (r as { files?: unknown } | null)?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return { error: "no `files` object" };
  const bad = Object.entries(files).filter(([, v]) => !Number.isInteger(v) || (v as number) <= 0).map(([k]) => k);
  if (bad.length) return { error: `not a whole number above 0 for ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? " …" : ""}` };
  return { files: files as Record<string, number> };
}

/**
 * The judgement: findings first (with them nothing is compared or written),
 * then `--write`, then the measured lines against the record's.
 */
function judge(m: { copies: Copy[]; lines: Record<string, number> }, findings: string[], recorded: { files: Record<string, number> } | { error: string }, write: boolean, said: string): Outcome {
  if (findings.length) return { lines: [...findings, "", `check-copies: ${findings.length} finding(s); the copies were not compared with ${RECORD_NAME}${write ? ", and it was not written" : ""}.`], code: 1 };
  if (write) return { lines: [`check-copies: wrote ${RECORD_NAME} — ${said}.`], code: 0, record: m.lines };
  if ("error" in recorded) return { lines: [`check-copies: ${RECORD_NAME} is missing or not a record this check wrote (${recorded.error}): run \`bun scripts/check-copies.ts --write\` and commit it.`], code: 1 };
  const was = recorded.files;
  const grew: string[] = [];
  const fell: string[] = [];
  for (const f of [...new Set([...Object.keys(was), ...Object.keys(m.lines)])].sort()) {
    const before = was[f] ?? 0;
    const now = m.lines[f] ?? 0;
    if (now > before) grew.push(`  ${f}: ${before} → ${now} lines`, ...m.copies.filter((c) => c.a.name === f || c.b.name === f).map((c) => `      ${c.at}`));
    else if (now < before) fell.push(`  ${f}: ${before} → ${now} lines`);
  }
  if (!grew.length && !fell.length) return { lines: [`check-copies: PASS — ${said}, as ${RECORD_NAME} records.`], code: 0 };
  return {
    lines: [
      ...(grew.length ? ["Lines inside copies that grew, by file (each copy in the file, both places):", ...grew] : []),
      ...(fell.length ? ["Lines inside copies that fell, by file:", ...fell] : []),
      "",
      `check-copies: the tree has ${n(total(m.lines))} lines inside copies in our own code, and ${RECORD_NAME} records ${n(total(was))}. If the change adds a copy, move the code to one place both import. A change that is meant (a removal, a rename, a copy kept) is recorded: run \`bun scripts/check-copies.ts --write\` and commit ${RECORD_NAME} with it.`,
    ],
    code: 1,
  };
}

/**
 * The whole read of `files` (paths under `from`), as the tree and the probe
 * are read alike: prepared under `to`, measured, every file that is not a file
 * or not read as code a finding (with `extra`, the caller's own), then judged
 * against `recordText`.
 */
function assess(scanner: Scanner, from: string, to: string, files: string[], recordText: string, write: boolean, extra: string[], label: (m: Measure, read: number, symlinks: number) => string): { outcome: Outcome; m: Measure; read: number } {
  const prepared = prepare(from, to, files);
  if (!prepared.copied.length) stop(`no file to read under ${from}`);
  const m = measure(scanner, to, prepared.copied, prepared.largest);
  const findings = [
    ...extra,
    ...prepared.notFiles.map((f) => `${f}: a tracked path with a TS or JS name that is neither a file nor a symlink, so nothing in it is checked`),
    ...m.unread.map((u) => `${u}; so nothing in it is checked`),
  ];
  const outcome = judge(m, findings, recordText ? readRecord(recordText) : { error: "no file" }, write, label(m, prepared.copied.length, prepared.symlinks.length));
  return { outcome, m, read: prepared.copied.length };
}

/** The body of probe case `k`: its own constants, so no two cases share a copy. */
function body(k: number, ts: boolean): string[] {
  const head = ts ? `export function case${k}(input: number[], offset: number): number {` : `export function case${k}(input, offset) {`;
  return [head, ...Array.from({ length: 20 }, (_, i) => `  const v${i} = input.map((x) => x * ${k * 100 + i} + offset).filter((y) => y > ${k * 1000 + i});`), "  return offset;", "}"];
}

/** The probe's cases of readRecord and judge, each with what it must give; what went wrong. */
function judgeCases(): string[] {
  const wrong: string[] = [];
  const copy = (a: string, as: number, ae: number, b: string, bs: number, be: number): Copy => ({ a: { name: a, start: as, end: ae }, b: { name: b, start: bs, end: be }, at: `${a}:${as}-${ae} ~ ${b}:${bs}-${be}` });
  const m = { copies: [copy("a.ts", 1, 10, "b.ts", 5, 14)], lines: { "a.ts": 10, "b.ts": 10 } };
  const rec = (files: Record<string, number>) => ({ files });
  const want = (name: string, o: Outcome, code: number, has: string[], record: boolean) => {
    const text = o.lines.join("\n");
    if (o.code !== code || has.some((h) => !text.includes(h)) || (o.record !== undefined) !== record) wrong.push(`${name}: got exit ${o.code}${o.record ? " with a record" : ""}: ${text.slice(0, 300)}`);
  };
  want("equal", judge(m, [], rec({ "a.ts": 10, "b.ts": 10 }), false, "S"), 0, ["PASS — S"], false);
  want("grew", judge(m, [], rec({ "a.ts": 10, "b.ts": 4 }), false, "S"), 1, ["b.ts: 4 → 10 lines", "a.ts:1-10 ~ b.ts:5-14", "records 14"], false);
  want("new file", judge(m, [], rec({ "a.ts": 10 }), false, "S"), 1, ["b.ts: 0 → 10 lines", "a.ts:1-10 ~ b.ts:5-14"], false);
  want("fell", judge(m, [], rec({ "a.ts": 10, "b.ts": 10, "c.ts": 7 }), false, "S"), 1, ["fell", "c.ts: 7 → 0 lines", "--write"], false);
  want("grew by one", judge(m, [], rec({ "a.ts": 9, "b.ts": 10 }), false, "S"), 1, ["a.ts: 9 → 10 lines"], false);
  want("fell by one", judge(m, [], rec({ "a.ts": 11, "b.ts": 10 }), false, "S"), 1, ["a.ts: 11 → 10 lines"], false);
  want("findings", judge(m, ["x.ts: unread"], rec({ "a.ts": 10, "b.ts": 10 }), false, "S"), 1, ["x.ts: unread", "1 finding(s)"], false);
  want("findings with --write", judge(m, ["x.ts: unread"], { error: "e" }, true, "S"), 1, ["it was not written"], false);
  want("--write", judge(m, [], { error: "e" }, true, "S"), 0, ["wrote"], true);
  want("no record", judge(m, [], { error: "e" }, false, "S"), 1, ["missing or not a record", "(e)"], false);
  for (const [text, ok] of [[`{"files":{"a.ts":3}}`, true], [`{"files":{}}`, true], [`{"pairs":{"a.ts":3}}`, false], [`{"files":{"a.ts":0}}`, false], [`{"files":{"a.ts":-2}}`, false], [`{"files":{"a.ts":1.5}}`, false], [`{"files":{"a.ts":"3"}}`, false], [`{"files":[3]}`, false], ["null", false], ["<<<<<<< HEAD", false]] as [string, boolean][]) {
    if (("files" in readRecord(text)) !== ok) wrong.push(`readRecord(${text}) should ${ok ? "read" : "refuse"} it`);
  }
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
  // Read (each file is long enough), and sharing only a copy under 70 tokens.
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
  ];
  const WANT_LINES = { "a.ts": 23, "b.ts": 23, "big-b.ts": 23, "big.ts": 23, "c.mjs": 23, "cr-a.ts": 23, "cr-b.ts": 23, "d.js": 23, "hidden-a.ts": 23, "hidden-b.ts": 23, "tri-a.ts": 23, "tri-b.ts": 23, "tri-c.ts": 23, "within.ts": 46 };
  const WANT_UNREAD = ["cut-a.ts: it does not parse", "latin1.ts: it is not UTF-8", "oxc-only.ts: jscpd's parser (oxc) refuses it"];
  const probeFrom = join(dir, "probe-src");
  const probeTo = join(dir, "probe");
  mkdirSync(probeFrom);
  for (const [name, content] of Object.entries(probes)) writeFileSync(join(probeFrom, name), Buffer.isBuffer(content) ? content : `${content.join("\n")}\n`);
  // A symlink to a.ts: read, it would be one more copy of a.ts's body.
  symlinkSync("a.ts", join(probeFrom, "link.ts"));
  if (Buffer.byteLength(`${(probes["big.ts"] as string[]).join("\n")}\n`) <= 1 << 20) stop("the probe's big.ts is not over 1 MB, so it proves nothing about the size limit");
  const label = () => "S";
  const names = [...Object.keys(probes), "link.ts"];
  const whole = assess(scanner, probeFrom, probeTo, names, "", false, [], label);
  const probed = whole.m;
  const gotCopies = probed.copies.map((c) => c.at).sort();
  const gotUnread = probed.unread.map((u) => WANT_UNREAD.find((w) => u.startsWith(w)) ?? u).sort();
  if (JSON.stringify(gotCopies) !== JSON.stringify([...WANT_COPIES].sort()) || JSON.stringify(probed.lines) !== JSON.stringify(WANT_LINES) || JSON.stringify(gotUnread) !== JSON.stringify(WANT_UNREAD)) {
    stop(`its probe did not read as it must, with jscpd ${pinned}:\n  wanted copies ${WANT_COPIES.join(", ")}\n  got           ${gotCopies.join(", ") || "none"}\n  wanted lines ${JSON.stringify(WANT_LINES)}\n  got          ${JSON.stringify(probed.lines)}\n  wanted not read as code: ${WANT_UNREAD.join("; ")}\n  got                      ${probed.unread.join("; ") || "none"}`);
  }
  // The same read, judged: with the three files not read as code it fails,
  // naming each, and writes no record; without them, it passes its own record.
  const failed = assess(scanner, probeFrom, `${probeTo}-w`, names, "", true, ["extra.ts: the caller's own finding"], label).outcome;
  const unreadNames = [...WANT_UNREAD.map((w) => w.split(":")[0]), "extra.ts"];
  const readable = names.filter((f) => !unreadNames.includes(f));
  const passed = assess(scanner, probeFrom, `${probeTo}-ok`, readable, JSON.stringify({ files: WANT_LINES }), false, [], label).outcome;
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
  const recordText = existsSync(RECORD) ? readFileSync(RECORD, "utf8") : "";
  const { outcome } = assess(scanner, ROOT, join(dir, "tree"), tracked.filter(inScope), recordText, write, findings, (m, read, symlinks) =>
    `jscpd ${pinned}: ${n(total(m.lines))} lines inside ${n(m.copies.length)} copies, in ${Object.keys(m.lines).length} of the ${n(read)} files of our own code (its probe read first; every file read as code${symlinks ? `; ${symlinks} symlink(s) not read` : ""})`);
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
    if (result.record) {
      const record = {
        comment: "For each file of our own code that holds a copy, how many of its lines lie inside one, as jscpd finds them (SMD-5386). Written by `bun scripts/check-copies.ts --write`; that check fails while the tree differs from it.",
        files: result.record,
      };
      writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
    }
  } catch (e) {
    result = { lines: [`check-copies: ${e instanceof Stop ? e.message : `threw: ${(e as Error)?.stack ?? e}`}`], code: 2 };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
(result.code === 2 ? console.error : console.log)(result.lines.join("\n"));
process.exit(result.code);
