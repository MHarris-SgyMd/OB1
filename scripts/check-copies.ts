#!/usr/bin/env bun
/**
 * check-copies.ts — copied code in our own code can only fall (SMD-5386).
 *
 * No check found code copied from one place to another: every past cleanup of
 * one began because someone noticed it (SMD-4308, SMD-4727, SMD-2636). This
 * one runs jscpd, pinned in scripts/package.json, for exact copies of 70
 * tokens and 5 lines or more, and holds what it finds to
 * scripts/copied-code.json: the copied lines of each pair of files, as
 * `a.ts ~ b.ts` (a file's copies of itself as `a.ts ~ a.ts`). The measured
 * pairs must equal the record. A pair that grew, or one that is new, fails,
 * named with the line ranges of both places; so does one that fell, so slack
 * a removal frees cannot be spent on a later copy. Either way, a change that
 * is meant runs `--write` and commits the record with it, where review sees
 * it.
 *
 * The scope is our own code without tests (the maintainer's choice,
 * 2026-12-17): every file git tracks with a TS or JS extension, but not a
 * declaration file, nothing under integrations/, extensions/ or recipes/ (the
 * vendored code MAINTAINING.md names), and no test file, by name: `test-*`,
 * `smoke*` or `*.test.*`. Tests repeat a row's setup on purpose: of the 231
 * copies in them on 2026-12-17, 214 were within one file. NOT_A_TEST names the files with a test's
 * name that stay in. jscpd is given the files in scope and no others, so
 * both places of every copy it counts are in scope.
 *
 * What jscpd would otherwise drop without a word:
 *  - a file larger than --max-size (1 MB by default: check-consistency.ts is
 *    larger): the limit passed is above the largest file in scope;
 *  - a copy between `jscpd:ignore-start` and `-end`: jscpd reads a copy of
 *    each file, made in a temporary directory, in which every `jscpd:ignore`
 *    reads `jscpd:defuse` (as long, so every line stays);
 *  - a file it does not count. It counts no file under 70 tokens. When it
 *    reads fewer files than it was given, halving the list names the files
 *    it skipped, and each is checked alone: two copies of it, under neutral
 *    names, must hold no copy of each other, so it is too small to hold one.
 *    A skipped file that fails this is a finding;
 *  - every copy in a file that does not parse. jscpd parses JS and TS with
 *    oxc, and a file oxc refuses is read another way, whose tokens match no
 *    file that parsed: a function copied whole into one was found, the same
 *    lines cut short were not, and the file's other copies went too. Each
 *    file in scope goes through Bun's transpiler first, and one it refuses is
 *    a finding (check-unused.ts refuses a file oxlint cannot parse, too).
 * jscpd 5.4.3 compares a TS file with a TS file and a JS file with a JS file,
 * never a TS file with a JS one, `--cross-formats` or not.
 *
 * Before the tree, a probe: files written to a temporary directory, each case
 * its own body so no two match by chance. Read the same way as the tree, it
 * must report exactly the copies it holds, at their lines: across two files,
 * within one, between ignore markers, in JS, and in a file over 1 MB; no
 * copy under 70 tokens, and none between a file that does not parse and one
 * that does (which is why the parse is checked, and the transpiler must
 * refuse that file and no other); its one tiny file skipped and checked as
 * too small.
 * The scope's rule is read over a fixed list of paths too. An upgrade that
 * reads otherwise, or a step that stops working, fails here rather than
 * passing the tree.
 *
 * Run: bun scripts/check-copies.ts [--write]   (after `bun install --frozen-lockfile` in scripts/)
 * Exit: 0 the tree matches the record (or, with --write, the record was
 * written); 1 findings: pairs that differ from the record, a file jscpd does
 * not read or that does not parse, a record this check did not write; 2 the tool, its pin or its
 * probe did not hold, which is never the tree's fault.
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/** A test file, by its name. */
const TEST = /(?:^|\/)(?:test-[^/]*|smoke[^/]*|[^/]*\.test\.[^/]+)$/;
/** Files with a test's name that are not tests, so stay in scope. */
const NOT_A_TEST = new Set([
  ".github/ci/test-counts-page.ts", // renders CI's test counts
]);
/** jscpd's ignore marker, and what the copy reads instead: as long, so no line moves. */
const MARKER = /jscpd:ignore/gi;
const DEFUSED = "jscpd:defuse";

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
/** One copy, its places named from the scanned directory, the pair's two names in order. */
type Copy = { pair: string; lines: number; at: string };
type Run = (args: readonly string[], options: { cwd: string; encoding: "utf8"; maxBuffer: number }) => { status: number | null; signal: string | null; error?: Error; stdout: string; stderr: string };

/**
 * Copies of `files` (paths under `from`) under `to`, each ignore marker
 * defused. Read and written as latin1, so every byte is copied as it is. A
 * path missing from the working tree is left out (git still tracks it; CI's
 * checkout has it); one that is not a file is returned to be named.
 */
function defusedCopies(from: string, to: string, files: string[]): { copied: string[]; notFiles: string[]; largest: number } {
  const copied: string[] = [];
  const notFiles: string[] = [];
  let largest = 0;
  for (const f of files) {
    const src = join(from, f);
    if (!existsSync(src)) continue;
    const st = statSync(src);
    if (!st.isFile()) {
      notFiles.push(f);
      continue;
    }
    largest = Math.max(largest, st.size);
    mkdirSync(dirname(join(to, f)), { recursive: true });
    writeFileSync(join(to, f), readFileSync(src, "latin1").replace(MARKER, DEFUSED), "latin1");
    copied.push(f);
  }
  return { copied, notFiles, largest };
}

/** The scanner, with what it needs between runs: the empty config, the report's directory, the size limit. */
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
  scan(cwd: string, files: string[], maxSize: number): { report: Report; copies: Copy[] } {
    rmSync(this.out, { recursive: true, force: true });
    const r = this.run([
      "-c", this.config, "--silent", "--no-gitignore", "--no-colors", "--no-tips", "--absolute",
      "--min-tokens", String(MIN_TOKENS), "--min-lines", String(MIN_LINES), "--mode", "mild",
      "--max-size", String(maxSize), "--reporters", "json", "--output", this.out, "--", ...files,
    ], { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.error) stop(`jscpd did not run: ${r.error.message}`);
    if (r.status !== 0) stop(`jscpd exited ${r.status ?? r.signal}:\n${(r.stdout + r.stderr).slice(0, 4000)}`);
    const at = join(this.out, "jscpd-report.json");
    if (!existsSync(at)) {
      // Given only files too small to count, jscpd writes no report.
      if (/analyzed no files/.test(r.stdout + r.stderr)) return { report: { duplicates: [], statistics: { total: { sources: 0 } } }, copies: [] };
      stop(`jscpd wrote no report:\n${(r.stdout + r.stderr).slice(0, 4000)}`);
    }
    const report = JSON.parse(readFileSync(at, "utf8")) as Report;
    if (!Array.isArray(report.duplicates) || typeof report.statistics?.total?.sources !== "number") stop("jscpd's report has no duplicates list or no count of the files read");
    const root = `${realpathSync(cwd)}/`;
    const named = (p: Place) => {
      if (!p.name.startsWith(root)) stop(`jscpd named ${p.name}, outside the directory it scanned (${root})`);
      return p.name.slice(root.length);
    };
    const copies = report.duplicates.map((c) => {
      const [a, b] = [{ ...c.firstFile, name: named(c.firstFile) }, { ...c.secondFile, name: named(c.secondFile) }].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.start - y.start));
      return { pair: `${a.name} ~ ${b.name}`, lines: c.lines, at: `${a.name}:${a.start}-${a.end} ~ ${b.name}:${b.start}-${b.end}` };
    });
    return { report, copies };
  }

  /** The files of `files` jscpd does not count: halves until each short count is pinned to its files. */
  skippedOf(cwd: string, files: string[], maxSize: number): string[] {
    if (!files.length) return [];
    if (this.scan(cwd, files, maxSize).report.statistics.total.sources === files.length) return [];
    if (files.length === 1) return files;
    const half = Math.ceil(files.length / 2);
    return [...this.skippedOf(cwd, files.slice(0, half), maxSize), ...this.skippedOf(cwd, files.slice(half), maxSize)];
  }

  /**
   * Whether `file` (under `cwd`) could hold a copy: two copies of it, under
   * names jscpd treats as nothing special, read together. A file too small to
   * count holds no copy of itself; one jscpd skipped for any other reason does.
   */
  couldHoldACopy(cwd: string, file: string, dir: string): boolean {
    const at = join(dir, "alone");
    rmSync(at, { recursive: true, force: true });
    mkdirSync(at);
    const ext = extname(file);
    const body = readFileSync(join(cwd, file));
    writeFileSync(join(at, `one${ext}`), body);
    writeFileSync(join(at, `two${ext}`), body);
    return this.scan(at, [`one${ext}`, `two${ext}`], body.length + 1).copies.length > 0;
  }
}

/** Bun's loader for each extension read. */
const LOADER: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };

/** The files of `files` (under `root`) Bun's transpiler refuses, each with the first line of why. */
function unparsed(root: string, files: string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    const loader = LOADER[extname(f)];
    if (!loader) stop(`no loader for ${f}`);
    try {
      new Bun.Transpiler({ loader }).transformSync(readFileSync(join(root, f), "utf8"));
    } catch (e) {
      out.push(`${f}: ${String((e as Error)?.message ?? e).split("\n")[0]}`);
    }
  }
  return out;
}

/** The copied lines of each pair, its keys in order. */
function pairsOf(copies: Copy[]): Record<string, number> {
  const pairs: Record<string, number> = {};
  for (const c of [...copies].sort((x, y) => (x.pair < y.pair ? -1 : x.pair > y.pair ? 1 : 0))) pairs[c.pair] = (pairs[c.pair] ?? 0) + c.lines;
  return pairs;
}

const total = (pairs: Record<string, number>) => Object.values(pairs).reduce((s, n) => s + n, 0);

/** The body of probe case `k`: its own constants, so no two cases share a copy. */
function body(k: number, ts: boolean): string[] {
  const head = ts ? `export function case${k}(input: number[], offset: number): number {` : `export function case${k}(input, offset) {`;
  return [head, ...Array.from({ length: 20 }, (_, i) => `  const v${i} = input.map((x) => x * ${k * 100 + i} + offset).filter((y) => y > ${k * 1000 + i});`), "  return offset;", "}"];
}

/** The whole check: what to print, and the exit code. */
function check(dir: string, write: boolean): { lines: string[]; code: number } {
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

  // The scope's rule, over a fixed list.
  const SCOPE: [string, boolean][] = [
    ["server-portable/store.ts", true], ["db/consolidate.ts", true], ["evals/lib.ts", true], ["deploy/auth/server.ts", true],
    ["dashboard/src/lib/tidy.ts", true], ["scripts/check-unused.ts", true], ["db/config.mjs", true], ["db/contest-x.ts", true],
    [".github/ci/test-counts-page.ts", true],
    ["db/test-live.ts", false], ["server-portable/test-support.ts", false], ["dashboard/smoke.ts", false], ["x/y.test.ts", false],
    ["db/version.d.mts", false], ["db/a.d.ts", false], ["recipes/x/server.ts", false], ["integrations/_shared/auth.ts", false],
    ["extensions/x/index.ts", false], ["deploy/smoke.sh", false], ["dashboard/src/App.svelte", false],
  ];
  const misread = SCOPE.filter(([p, want]) => inScope(p) !== want);
  if (misread.length) stop(`the scope's rule did not read its list as it must: ${misread.map(([p, want]) => `${p} should be ${want ? "in" : "out"}`).join(", ")}`);

  // The probe, read as the tree is: written, copied with its markers
  // defused, scanned. The markers are built from parts, so this file holds none.
  const ignore = "jscpd:" + "ignore";
  const filler = Array.from({ length: 40000 }, (_, i) => `export const f${i} = ${i};`);
  // Read (each file is long enough), and sharing only a copy under 70 tokens.
  const short = ["export function short(a: number): number {", "  const b = a * 2 + 1;", "  const c = b * 3 - a;", "  const d = c + b + a;", "  return d - a;", "}"];
  const probes: Record<string, string[]> = {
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
    "broken-a.ts": [...body(8, true), "}}}"],
    "broken-b.ts": body(8, true),
  };
  const WANT = [
    "a.ts:1-23 ~ b.ts:2-24 (23)",
    "within.ts:1-23 ~ within.ts:25-47 (23)",
    "hidden-a.ts:1-23 ~ hidden-b.ts:2-24 (23)",
    "big-b.ts:1-23 ~ big.ts:40001-40023 (23)",
    "c.mjs:1-23 ~ d.js:1-23 (23)",
  ];
  const probeFrom = join(dir, "probe-src");
  const probeTo = join(dir, "probe");
  mkdirSync(probeFrom);
  for (const [name, lines] of Object.entries(probes)) writeFileSync(join(probeFrom, name), `${lines.join("\n")}\n`);
  const probe = defusedCopies(probeFrom, probeTo, Object.keys(probes));
  if (probe.largest <= 1 << 20) stop("the probe's big.ts is not over 1 MB, so it proves nothing about the size limit");
  const probed = scanner.scan(probeTo, probe.copied, probe.largest + 1);
  const got = probed.copies.map((c) => `${c.at} (${c.lines})`).sort();
  const skipped = scanner.skippedOf(probeTo, probe.copied, probe.largest + 1);
  const refused = unparsed(probeTo, probe.copied).map((l) => l.split(":")[0]);
  const tinyAlone = scanner.couldHoldACopy(probeTo, "tiny.ts", dir);
  const bigAlone = scanner.couldHoldACopy(probeTo, "big-b.ts", dir);
  if (JSON.stringify(got) !== JSON.stringify([...WANT].sort()) || probed.report.statistics.total.sources !== probe.copied.length - 1
    || JSON.stringify(skipped) !== JSON.stringify(["tiny.ts"]) || tinyAlone || !bigAlone || JSON.stringify(refused) !== JSON.stringify(["broken-a.ts"])) {
    stop(`its probe did not read as it must, with jscpd ${pinned}:\n  wanted ${WANT.join(", ")}\n  got    ${got.join(", ") || "none"}\n  wanted ${probe.copied.length - 1} files read, tiny.ts skipped and too small to hold a copy, big-b.ts able to hold one, broken-a.ts alone refused by the transpiler; got ${probed.report.statistics.total.sources} read, skipped ${skipped.join(", ") || "none"}, tiny.ts ${tinyAlone ? "able" : "unable"}, big-b.ts ${bigAlone ? "able" : "unable"}, refused ${refused.join(", ") || "none"}`);
  }

  // The tree.
  const findings: string[] = [];
  const ls = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT });
  if (ls.exitCode !== 0) stop(`git ls-files failed: ${ls.stderr.toString()}`);
  const tracked = ls.stdout.toString().split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  for (const p of NOT_A_TEST) if (!trackedSet.has(p)) findings.push(`${p}: NOT_A_TEST in scripts/check-copies.ts names it, and git does not track it; take it out of the list`);
  const treeTo = join(dir, "tree");
  const tree = defusedCopies(ROOT, treeTo, tracked.filter(inScope));
  if (!tree.copied.length) stop("git tracks no TS or JS file in scope here: is this the repository?");
  findings.push(...tree.notFiles.map((f) => `${f}: a tracked path with a TS or JS name that is not a file, so nothing in it is checked`));
  findings.push(...unparsed(treeTo, tree.copied).map((l) => `${l} — this file does not parse, and jscpd reads such a file another way, in which none of its copies is found`));
  const maxSize = tree.largest + 1;
  const scanned = scanner.scan(treeTo, tree.copied, maxSize);
  let tooSmall = 0;
  if (scanned.report.statistics.total.sources !== tree.copied.length) {
    const lost = scanner.skippedOf(treeTo, tree.copied, maxSize);
    if (!lost.length) stop(`jscpd read ${scanned.report.statistics.total.sources} of the ${tree.copied.length} files it was given, and halving the list reads them all`);
    for (const f of lost) {
      if (scanner.couldHoldACopy(treeTo, f, dir)) findings.push(`${f}: jscpd does not read this file, though it could hold a copy, so nothing in it is checked`);
      else tooSmall++;
    }
  }
  if (findings.length) return { lines: [...findings, "", `check-copies: ${findings.length} finding(s); the copies were not compared with ${RECORD_NAME}.`], code: 1 };

  const now = pairsOf(scanned.copies);
  const summary = `${scanned.copies.length} copies (${total(now).toLocaleString("en-US")} lines) in ${Object.keys(now).length} pairs of files, over ${tree.copied.length} files of our own code`;
  const read = `its probe read first; ${tooSmall} files too small to hold a copy`;
  if (write) {
    const record = {
      comment: `The copied lines of each pair of files in our own code, as jscpd ${pinned} finds them (SMD-5386). Written by \`bun scripts/check-copies.ts --write\`; that check fails while the tree differs from it.`,
      pairs: now,
    };
    writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
    return { lines: [`check-copies: wrote ${RECORD_NAME} — ${summary} (${read}).`], code: 0 };
  }

  let recorded: Record<string, number>;
  try {
    const r = JSON.parse(readFileSync(RECORD, "utf8"));
    if (!r || typeof r.pairs !== "object" || Array.isArray(r.pairs) || !Object.values(r.pairs).every((n) => Number.isInteger(n) && (n as number) > 0)) throw new Error("no pairs of whole numbers");
    recorded = r.pairs;
  } catch (e) {
    return { lines: [`check-copies: ${RECORD_NAME} is missing or not a record this check wrote (${(e as Error).message}): run \`bun scripts/check-copies.ts --write\` and commit it.`], code: 1 };
  }
  const grew: string[] = [];
  const fell: string[] = [];
  for (const pair of [...new Set([...Object.keys(recorded), ...Object.keys(now)])].sort()) {
    const was = recorded[pair] ?? 0;
    const is = now[pair] ?? 0;
    if (is > was) {
      grew.push(`  ${pair}: ${was} → ${is} lines`, ...scanned.copies.filter((c) => c.pair === pair).map((c) => `      ${c.lines} lines: ${c.at}`));
    } else if (is < was) {
      fell.push(`  ${pair}: ${was} → ${is} lines`);
    }
  }
  if (grew.length || fell.length) {
    return {
      lines: [
        ...(grew.length ? ["Copied code that grew, or is new (each copy now in the pair):", ...grew] : []),
        ...(fell.length ? ["Copied code that fell, or is gone:", ...fell] : []),
        "",
        `check-copies: the tree has ${total(now).toLocaleString("en-US")} copied lines in our own code, and ${RECORD_NAME} records ${total(recorded).toLocaleString("en-US")}.`
          + (grew.length ? " A new copy: move the code to one place both import." : "")
          + ` A change that is meant${fell.length ? ", and every removal," : ""} is recorded: run \`bun scripts/check-copies.ts --write\` and commit ${RECORD_NAME} with it.`,
      ],
      code: 1,
    };
  }
  return { lines: [`check-copies: PASS — jscpd ${pinned}: ${summary}, as ${RECORD_NAME} records (${read}).`], code: 0 };
}

const args = process.argv.slice(2);
let dir: string | undefined;
let result: { lines: string[]; code: number };
if (args.some((a) => a !== "--write")) {
  result = { lines: [`check-copies: unknown argument(s) ${args.filter((a) => a !== "--write").join(" ")}; the one flag is --write`], code: 2 };
} else {
  try {
    dir = mkdtempSync(join(tmpdir(), "check-copies-"));
    result = check(dir, args.includes("--write"));
  } catch (e) {
    result = { lines: [`check-copies: ${e instanceof Stop ? e.message : `threw: ${(e as Error)?.stack ?? e}`}`], code: 2 };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
(result.code === 2 ? console.error : console.log)(result.lines.join("\n"));
process.exit(result.code);
