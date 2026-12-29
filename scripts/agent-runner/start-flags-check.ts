/**
 * start-flags-check.ts — what the runner's third start flag is for, measured (SMD-5376; guard.ts `START_FLAGS`).
 *
 * A child Bun runs a module that imports a package nothing holds, from a directory with no `node_modules` above it,
 * pointed at a registry of this check's own on 127.0.0.1 that records what it is asked. Twice, each on a home of its
 * own that this check names and Bun makes if it fetches:
 *   - the control, with the two older flags: the registry must be asked for the package, or this check could not see
 *     a fetch at all;
 *   - with the runner's flags: the import fails naming the package, and the registry is asked nothing.
 * The child's exit and words are the same both times, which a row holds too: without a registry that records, the
 * flag's work can't be seen. Three more children, each on a home of its own, start with a flag that asks for the
 * fetch beside the runner's (`-i` or `--install=force` after them, `--install=fallback` before): none brings a
 * fetch back, which one row holds.
 *
 * What it measures is an import Bun can't resolve. The runner also fetches by its own asking, which no start flag
 * governs: the gate's commitlint through `bunx` (live-run.ts), the clone's packages before the worker (packages.ts)
 * and the suites' install (suites.ts).
 *
 * Before that, the one check every refusing command makes (guard.ts `startFlagsProblem`), its words written out here;
 * and how the flags are written down: no file of the runner's, nor its design page, writes the first two out, one
 * after the other, without the rest. A usage line, a refusal or a README command with two flags is one a reader pastes
 * and the command refuses. The reader of written flags (`shortForms`) sees one form alone, the flags in START_FLAGS'
 * order with a space between: another order, a line break between them or a list in code is not read. Under "none
 * found" is a floor (`writtenProblems`): the README, the design page and the files of `WRITTEN_IN_CODE` must be
 * among those read and write the three out, or the row fails.
 *
 * And every start of a file that refuses, as these files write one, carries the three (SMD-5376 PR 2b,
 * `writtenStarts`): `bun`, then `setup.ts`'s path and a command, was twelve lines of the README, each one a reader
 * pastes and the command refuses. A start the file takes with no flag is let be, by the file (`REFUSING`): a
 * `--self-check` or a `--help`, where the file has one and the word comes first after the file; what follows that
 * word is not read, but for a second start on the line. A start built in code must not name one of the files in the
 * first `${…}` after `bun` (`builtStarts`): the tick's own refusal gave `setup.ts verify` so, and no reading of text
 * saw it. That reader knows the one shape; what each built start prints is pinned by a row of its own file's check.
 *
 * The reading is of the forms these files are written in and is no parser of a shell line. Not read: a start with no
 * path (`cd` there first; limits.ts tells of two so, in a comment) or with its path cut short (probes.ts's usage of
 * its one probe); one with a line break, an option's value as a word of its own, or an option with a quote in it,
 * between `bun` and the file; one that is not the word `bun` (`bunx`, a variable); a path with a blank in it, a file
 * named in another case or without its `.ts`; and a command named in a sentence without `bun`, which is a name. Under
 * "none refused" are two counts, each asked exactly (`README_SETUP_STARTS`, `README_BARE_STARTS`): a README line
 * rewritten in a form that is not read is a line fewer, and a line added is one more, so the number is set with the
 * line. To name a refused start on purpose, in a warning, write it without `bun`. This file writes no such line
 * itself: its probes are put together from parts.
 *
 * Its first rows are of the start a self-check makes of itself with the flags (install.ts `startedAgainWithFlags`,
 * SMD-5374 PR 2): they are here because this check never makes that start, so its exit is its own, and first
 * because the measure below ends the check early where it can't be made. Their script is started with this check's
 * own environment, its PATH changed: it asks no registry, having no package to find.
 *
 * A check of its own because it needs a loopback socket. A sandbox that denies loopback, as a worker's does, can't
 * run it, and the dry run's self-check stays one such a sandbox can. CI runs it. Nothing here reaches the real
 * registry: the children get an environment of this check's own.
 *
 *   bun scripts/agent-runner/start-flags-check.ts --self-check
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { START_FLAGS, startFlagsProblem } from "./guard.ts";
import { CHECK_RESTARTED } from "./install.ts";

/** A package no install holds and no registry has a reason to serve. */
const MISSING_PACKAGE = "ob1-agent-runner-self-check-no-such-package";
/** The flag under measure. */
const NO_INSTALL = "--no-install";
/** How long a child may take before it is killed. */
const CHILD_MS = 120_000;

/** The `node_modules` directories in `dir` or above it: any one keeps Bun from fetching for a module under `dir`. */
function nodeModulesAbove(dir: string): string[] {
  const found: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules"))) found.push(join(at, "node_modules"));
    if (dirname(at) === at) return found;
  }
}

/** The runner's README, from this file. */
const RUNNER_README = join(import.meta.dir, "README.md");
/**
 * The files that write the flags out: in a string of their code (a usage line, a `--help`, a refusal's command) or,
 * where START_FLAGS builds that string, in the first line (`suites.ts`) and a comment too (`setup.ts`). They must be
 * among the files read, or the reading read no code.
 */
const WRITTEN_IN_CODE = ["tick.ts", "live-run.ts", "probes.ts", "suites.ts", "setup.ts"].map((f) => join(import.meta.dir, f));
/**
 * The runner's design page, from this file: written as one path, so the checker's reading of which code names a
 * document sees it (check 47).
 */
const DESIGN_PAGE = join(import.meta.dir, "../../docs/agent-runner.md");

/**
 * The places where `text` writes the first two flags out, one after the other, and not the rest after them: what a
 * line written before a flag joined looks like. A list in code (`"--a", "--b"`) is not this form.
 */
export function shortForms(text: string, flags: readonly string[]): string[] {
  const head = flags.slice(0, 2).join(" ");
  const whole = flags.join(" ");
  const found: string[] = [];
  for (let at = text.indexOf(head); at >= 0; at = text.indexOf(head, at + 1)) {
    if (!text.startsWith(whole, at)) found.push(text.slice(Math.max(0, text.lastIndexOf("\n", at) + 1), at + head.length + 30).trim().slice(-160));
  }
  return found;
}

/**
 * The files whose commands refuse a start without the flags (the seven of SMD-5376 PR 1, PR 2b's two, and SMD-5658's
 * approve.ts), each with the arguments it takes with none. Written by hand from each file's own command: `setup.ts` has
 * no `--help`, and the checks' probe, the guard and `suites.ts` have neither. A row holds the names to the directory,
 * and each word to the file's own text and to `BARE_WORDS`: that a file writes a word somewhere says little, every
 * option being so written. A file or a word added here moves with it: the sentence of the README, and of the design
 * page, that says which commands refuse and what each takes bare; the line of the self-check's `lines` for that file
 * and word, which is read with this list; `README_BARE_STARTS`, where the README then gives the start; the file's own
 * rows; and, for an eleventh file, the 10 the row asks for. A third bare word goes into `BARE_WORDS` first, and into
 * the row that holds that list to two.
 */
export const REFUSING: Readonly<Record<string, readonly string[]>> = {
  "dry-run.ts": ["--self-check", "--help"],
  "tick.ts": ["--self-check", "--help"],
  "live-run.ts": ["--self-check", "--help"],
  "report.ts": ["--self-check", "--help"],
  "probes.ts": ["--self-check", "--help"],
  "setup.ts": ["--self-check"],
  "checks-probe.ts": [],
  "guard.ts": [],
  "suites.ts": [],
  "approve.ts": ["--self-check", "--help"],
};

/** The only arguments a refusing file takes with no flag. */
export const BARE_WORDS: readonly string[] = ["--self-check", "--help"];
/**
 * The README's whole starts of `setup.ts`, and its starts of the ten taken with no flag, counted: what stands under
 * "none refused". The row asks for each number exactly. One fewer, and a line was dropped, rewritten in a form the
 * reading doesn't see or, a bare one, given the flags; one more, and a line was added: the number is set with the
 * line. A count is all it is: a line added and another rewritten unread in one change leave it as it was.
 */
export const README_SETUP_STARTS = 16;
export const README_BARE_STARTS = 5;

/**
 * A start as a text writes it: the file, its line from `bun` on (cut short), whether its options hold the three, and
 * whether the file takes it with none.
 */
export type WrittenStart = { file: string; line: string; whole: boolean; excused: boolean };

/**
 * Each start of a refusing file that `text` writes: `bun`, a `run` or none, the options before the file, and the file
 * by a path that ends in `scripts/agent-runner/<file>` (quoted or not, with a directory before it or none, a `//` in
 * it, or a `./` before `scripts` or before the file's name). A period after the file ends a sentence; `<file>.bak` is
 * another file. What follows on its line is looked at and not taken, so a second start on the line is read too.
 *
 * `whole` when the options hold each of `flags`, in any order. `excused` when the first word after the file, a blank
 * between them, is one `refusing` lists for it, whole. The word ends at a blank, a quote or a backtick, a `)` or a
 * `]`, a shell's `;`, `|`, `&` or `>`, the line's end, or a period or a comma that a blank or the line's end follows,
 * so `--self-check=x`, `--help-me` and `--self-check,verify` are not it. The list is short on purpose and errs to a
 * refusal that names the line: a bare word followed by a string's `\n`, by a colon, or by a period and then a closing
 * quote or bracket is read as refused, though the start works. Write a blank or a backtick after the word.
 */
export function writtenStarts(text: string, flags: readonly string[], refusing: Readonly<Record<string, readonly string[]>>): WrittenStart[] {
  const found: WrittenStart[] = [];
  for (const m of text.matchAll(/\bbun[ \t]+(?:run[ \t]+)?((?:-[^\s`"']+[ \t]+)*)["']?(?:[^\s`]*\/)?scripts\/+agent-runner\/+(?:\.\/+)*([a-z-]+\.ts)(?![\w-]|\.\w)["']?(?=([^\n`]{0,60}))/g)) {
    const file = m[2] as string;
    if (!Object.hasOwn(refusing, file)) continue;
    const options = (m[1] as string).trim().split(/[ \t]+/);
    const next = /^[ \t]+(-[\w-]+)(?=$|[\s"');|&>\]]|[.,](?:\s|$))/.exec(m[3] as string)?.[1] ?? "";
    found.push({ file, line: (m[0] + (m[3] as string)).trim().slice(0, 120), whole: flags.every((f) => options.includes(f)), excused: (refusing[file] as readonly string[]).includes(next) });
  }
  return found;
}

/** Of those, the ones a reader pastes and the command refuses. */
export const refusedStarts = (starts: readonly WrittenStart[]): string[] => starts.filter((s) => !s.whole && !s.excused).map((s) => s.line);

/**
 * The starts a `.ts` text builds in a template: `bun`, one blank, and a `${…}` that names one of the refusing files
 * in double quotes, by its name alone or at the end of a path (the shape the install's own printed commands have).
 * What such a line prints has no flag before the file. A piece that holds the flags too is refused all the same, and
 * so is a start with a `--self-check` after it: a built start is given the flags whatever follows. What follows is
 * looked at and not taken, so a second one on a line is read. One shape alone: the flags given short, the file by a
 * constant, a concatenation and `${process.execPath}` for `bun` are not read. What a built start prints is pinned by
 * its own file's check: tick-check.ts holds the tick's, setup.ts and live-run-check.ts the install's, and
 * schedule-check.ts the job's.
 */
export function builtStarts(text: string, refusing: Readonly<Record<string, readonly string[]>>): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/\bbun \$\{([^}]*)\}(?=([^`\n]{0,40}))/g)) {
    if (Object.keys(refusing).some((f) => (m[1] as string).includes(`"${f}"`) || (m[1] as string).includes(`/${f}"`))) found.push((m[0] + (m[2] as string)).slice(0, 120));
  }
  return found;
}

/**
 * What is wrong with how `files` write the flags: each short form found, with its file's name, and each of `must` (the
 * files known to write the flags out) that is not among `files` or doesn't write them whole. The second is the floor
 * under "none found": a reading that read nothing finds nothing.
 */
export function writtenProblems(files: readonly { name: string; text: string }[], flags: readonly string[], must: readonly string[]): { short: string[]; unread: string[] } {
  const whole = flags.join(" ");
  return {
    short: files.flatMap((f) => shortForms(f.text, flags).map((line) => `${f.name.split("/").slice(-2).join("/")}: ${line}`)),
    unread: must.filter((m) => !files.some((f) => f.name === m && f.text.includes(whole))).map((m) => m.split("/").slice(-2).join("/")),
  };
}

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const done = (): number => {
    console.log(`${passed} passed, ${failed} failed`);
    console.log(failed ? `${failed} failed` : "all passed");
    return failed ? 1 : 0;
  };

  console.log("A self-check that needs the flags starts itself again with them, once (install.ts startedAgainWithFlags)");
  // On a script of a few lines, so that a break in the helper can start no chain of checks; and in this check, which
  // never starts itself again: in one that does, a helper that lost its start's exit would turn these rows' own
  // failure into a pass (review pass 2). Where it has the flags the script notes the start in a file, prints its
  // argument, a word of its environment and whether its mark names its parent, says a line on stderr, and exits 7
  // (or ends itself by a signal when asked); where the start it made of itself exited 7, it exits 70. It is started
  // with a PATH that holds no bun, so the start it makes is of this Bun by its own path.
  let restartDir: string | null = null;
  try {
    restartDir = mkdtempSync(join(tmpdir(), "obr-restart-"));
  } catch (e) {
    ok(false, `a temp directory for the restart's script: none could be made (${String((e as Error)?.message ?? e).slice(0, 200)})`);
  }
  if (restartDir !== null) try {
    const script = join(restartDir, "restart.ts");
    const starts = join(restartDir, "starts");
    writeFileSync(script, [
      'import { appendFileSync } from "node:fs";',
      `import { startedAgainWithFlags } from ${JSON.stringify(join(import.meta.dir, "install.ts"))};`,
      "const again = startedAgainWithFlags();",
      "if (again !== null) process.exit(again === 7 ? 70 : again);",
      'appendFileSync(process.argv[3], "x");',
      "console.log(`flagged, with ${process.argv[2]} and ${process.env.OBR_RESTART_WORD}, its mark its parent's: ${process.env." + CHECK_RESTARTED + " === String(process.ppid)}`);",
      'console.error("flagged, and said on stderr");',
      'if (process.argv[2] === "a signal") process.kill(process.pid, "SIGKILL");',
      "process.exit(7);",
    ].join("\n"));
    const started = (arg: string, env: Record<string, string>): { code: number | null; out: string; err: string; starts: number } => {
      writeFileSync(starts, "");
      const r = Bun.spawnSync([process.execPath, script, arg, starts], { stdio: ["ignore", "pipe", "pipe"], timeout: CHILD_MS, env: { ...(process.env as Record<string, string>), PATH: "/nonexistent", OBR_RESTART_WORD: "a word", ...env } });
      return { code: r.exitCode, out: r.stdout.toString(), err: `${r.stderr.toString()}${r.exitedDueToTimeout ? ` (ended at this check's limit, ${CHILD_MS / 1000} s)` : ""}`, starts: readFileSync(starts, "utf8").length };
    };
    const bare = started("an argument", {});
    ok(bare.code === 70 && bare.out === "flagged, with an argument and a word, its mark its parent's: true\n" && bare.err === "flagged, and said on stderr\n" && bare.starts === 1, `a self-check started without the flags starts itself again with them, once, with its arguments, its environment and the mark that names it, its output and its errors where the first start's go, and gives that start's exit (exit ${bare.code}, ${bare.starts} start(s): ${(bare.out + bare.err).slice(0, 200)})`);
    const marked = started("an argument", { [CHECK_RESTARTED]: String(process.pid) });
    ok(marked.code === 2 && marked.starts === 0 && marked.out === "" && marked.err.includes(`${CHECK_RESTARTED} is set to its parent's pid`), `one started without them whose mark names its own parent, as the start a self-check made of itself is, refuses and starts nothing more (exit ${marked.code}, ${marked.starts} start(s))`);
    // Pid 0 is no process's parent, wherever this runs (a "1" here would be the parent itself in a container whose
    // first process this check is; review pass 2).
    const inherited = started("an argument", { [CHECK_RESTARTED]: "0" });
    ok(inherited.code === 70 && inherited.starts === 1, `a mark that names another process, as one inherited from a restarted check above it, refuses nothing: the start is made (exit ${inherited.code}: ${inherited.err.slice(0, 160)}; review pass 1)`);
    const ended = started("a signal", {});
    ok(ended.code === 1 && ended.starts === 1 && ended.err.includes("SIGKILL"), `a start of itself that a signal ended gives a failing exit, and the signal is said (exit ${ended.code}: ${ended.err.slice(0, 400)})`);
  } finally {
    rmSync(restartDir, { recursive: true, force: true });
  }

  console.log("Started with the runner's flags, Bun fetches no package an import can't find");
  ok(START_FLAGS.includes(NO_INSTALL) && START_FLAGS.length === 3, `the runner's start flags are three, ${NO_INSTALL} among them`);

  // The one check every refusing command makes (guard.ts startFlagsProblem), its words written out here and nowhere else.
  const WHY = "Bun otherwise reads a .env and a bunfig.toml where it starts, which can load code, and fetches from the registry a package it can't find";
  const problem = (lacking: string): string => `start Bun with --no-env-file --config=/dev/null --no-install (this start had no ${lacking}): ${WHY}`;
  ok(startFlagsProblem([]) === problem("--no-env-file --config=/dev/null --no-install"), "a start with none of the flags: the problem names the three to start Bun with, the three it lacked, and what Bun does without them");
  for (const flag of START_FLAGS) ok(startFlagsProblem(START_FLAGS.filter((f) => f !== flag)) === problem(flag), `a start with every flag but ${flag}: a problem that names it (no one flag stands for the three)`);
  ok(startFlagsProblem([...START_FLAGS]) === null && startFlagsProblem(["--smol", ...START_FLAGS, "-i"]) === null, "a start with the three, alone or among other flags: not refused (a later flag that undoes one of the older two is SMD-5382's)");
  ok(startFlagsProblem(["--no-env-file", "--config=/dev/null.toml", "--no-install"]) === problem("--config=/dev/null") && startFlagsProblem(["--no-env-files", "--config=/dev/null", "--no-installs"]) === problem("--no-env-file --no-install"), "a flag that only begins as one of the three is not that flag");
  for (const alike of ["--no-instal", "--NO-INSTALL", " --no-install", "--no-install ", "--no_install", "no-install"]) ok(startFlagsProblem(["--no-env-file", "--config=/dev/null", alike]) === problem("--no-install"), `${JSON.stringify(alike)} is not --no-install`);

  // How the flags are written down (review pass 1: a usage line, a shebang and a refusal's command each kept two
  // flags under a mutant, and no row saw it).
  const whole = START_FLAGS.join(" ");
  const older = START_FLAGS.slice(0, 2).join(" ");
  ok(shortForms(`bun ${older} x.ts\nbun ${whole} x.ts\n["${START_FLAGS.join('", "')}"]`, START_FLAGS).length === 1 && shortForms(`bun ${whole} x.ts`, START_FLAGS).length === 0, "the reader of written flags finds a line with the two older flags alone, and neither the three nor a list in code");
  ok(shortForms(`${"x".repeat(300)} bun ${older} far.ts`, START_FLAGS)[0]?.includes(`bun ${older} far.ts`) === true, "and shows what it found with what stands before it, however far along the line");
  const fake = writtenProblems([{ name: "/r/first.ts", text: `bun ${whole} first.ts` }, { name: "/r/a.ts", text: `bun ${older} a.ts` }, { name: "/r/b.md", text: `bun ${whole} b.ts` }, { name: "/q/c.md", text: `bun ${whole} c.ts` }], START_FLAGS, ["/r/a.ts", "/r/b.md", "/r/c.md"]);
  ok(fake.short.length === 1 && fake.short[0].startsWith("r/a.ts: ") && fake.unread.join() === "r/a.ts,r/c.md", "and says which file writes them short, whichever it is among those read, and which file that must write the three out was not read (one of its name elsewhere is not it) or doesn't");
  // Every .ts and .md file of this directory and the design page, a link followed: what a reader opens is what is read.
  const files = [...readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") || f.endsWith(".md")).map((f) => join(import.meta.dir, f)), DESIGN_PAGE]
    .filter((path) => existsSync(path) && statSync(path).isFile())
    .map((path) => ({ name: path, text: readFileSync(path, "utf8") }));
  const written = writtenProblems(files, START_FLAGS, [RUNNER_README, DESIGN_PAGE, ...WRITTEN_IN_CODE]);
  ok(written.unread.length === 0 && written.short.length === 0, written.unread.length
    ? `how the flags are written down could not be read: ${written.unread.join(" and ")} must be here and write the three out, and ${written.unread.length === 1 ? "was" : "were"} not read or ${written.unread.length === 1 ? "doesn't" : "don't"}`
    : `no file of the runner's, nor its design page, writes the two older flags, one after the other, without the rest (${files.length} files read)${written.short.length ? `: ${written.short.slice(0, 5).join(" | ")}` : ""}`);

  // Every start of a file that refuses carries the three, or is one the file takes with none (SMD-5376 PR 2b:
  // setup.ts's twelve README lines had no flag).
  const at = (file: string, prefix = ""): string => `${prefix}scripts/agent-runner/${file}`;
  const NAMES = Object.keys(REFUSING);
  const [SETUP, TICK, SUITES] = ["setup.ts", "tick.ts", "suites.ts"];
  const lines: [string, string][] = [
    [`bun ${at(SETUP)} verify`, "refused"],
    [`bun ${whole} ${at(SETUP)} verify`, "whole"],
    [`bun ${[...START_FLAGS].reverse().join(" ")} --smol ${at(SETUP)} verify`, "whole"],
    [`bun --no-install ${at(SETUP)} verify`, "refused"],
    [`bun --no-env-file --no-install ${at(SETUP)} verify`, "refused"],
    [`bun ${at(SETUP)} ${whole} verify`, "refused"],
    [`bun run ${at(SETUP)} verify`, "refused"],
    [`bun  \t${at(SETUP)} verify`, "refused"],
    [`bun "${at(SETUP, "$R/")}" verify`, "refused"],
    [`bun ${at(TICK, "/x/install/")} --claude y`, "refused"],
    [`bun ${at(SETUP)} --self-check`, "excused"],
    [`bun ${at(SETUP)} --self-check dirs`, "excused"],
    [`bun ${at(SETUP)} --help`, "refused"],
    [`bun ${at(SETUP)} --self-checks`, "refused"],
    [`bun ${at(SETUP)} --self-check=x`, "refused"],
    [`bun ${at(SETUP)} verify --self-check`, "refused"],
    [`bun ${at(TICK)} --help`, "excused"],
    [`bun ${at(SUITES)} --self-check`, "refused"],
    [`bun ${at("brief-check.ts")}`, "unread"],
    [`bun ${at("setup.tsx")} verify`, "unread"],
    [`bun ${at("setup.ts.bak")} verify`, "unread"],
    [`Then run bun ${at(SETUP)}.`, "refused"],
    [`bun ${whole} ${at(SETUP)} dirs && bun ${at(SETUP)} verify`, "whole+refused"],
    [`bun ${at(TICK)} --help | head -1; bun ${at(TICK)} --publish`, "excused+refused"],
    [`bun run  ${at(SETUP)} verify`, "refused"],
    [`bun -i ${at(SETUP)} verify`, "refused"],
    [`bun ${START_FLAGS[0]}  ${START_FLAGS[1]}\t${START_FLAGS[2]} ${at(SETUP)} verify`, "whole"],
    [`bun ${START_FLAGS[0]} ${START_FLAGS[1]}.toml ${START_FLAGS[2]} ${at(SETUP)} verify`, "refused"],
    [`bun '${at(SETUP, "/x/")}' verify`, "refused"],
    [`bun "$R"/${at(SETUP)} verify`, "refused"],
    [`bun ${["scripts", "", "agent-runner", ".", SETUP].join("/")} verify`, "refused"],
    [`bun "${at(SETUP, "$R/")}" --self-check`, "excused"],
    [`bun ${at(SETUP)} --self-check.`, "excused"],
    [`(bun ${at(TICK)} --help)`, "excused"],
    [`bun "${at(SETUP)}" verify`, "refused"],
    [`bun ${whole} '${at(SETUP)}' verify`, "whole"],
    [`bun "${at(TICK)}" --help`, "excused"],
    [`bun ${at(SETUP)} --self-check,verify`, "refused"],
    [`bun "${at(SETUP)}"--self-check`, "refused"],
  ];
  const read = lines.map(([line, want]): string => {
    const got = writtenStarts(line, START_FLAGS, REFUSING);
    const kind = got.map((s) => (s.whole ? "whole" : s.excused ? "excused" : "refused")).join("+") || "unread";
    return kind === want && refusedStarts(got).length === want.split("+").filter((k) => k === "refused").length ? "" : `${JSON.stringify(line)} read as ${kind}, ${refusedStarts(got).length} refused, not ${want}`;
  }).filter((l) => l !== "");
  const shown = refusedStarts(writtenStarts(`Say: bun ${at(SETUP)} verify now\nand more`, START_FLAGS, REFUSING));
  ok(read.length === 0 && shown.length === 1 && shown[0] === `bun ${at(SETUP)} verify now`, `${read.length ? `${read.length} of ${lines.length} lines misread (${read.slice(0, 4).join(" | ")}; a line that names a real file is read with REFUSING as it stands): ` : ""}the reader of written starts reads ${lines.length} lines as written here: a start with no flag, with one, with two, with one that only begins as one of the three, with the three after the file, through \`run\`, after two blanks, by a path in quotes of either kind, a directory in them or none, or after a quoted word, with a \`//\` in it or a \`./\` before the file's name, and at a sentence's end is refused; the three in any order, among others, with two blanks or a tab between, is whole; a --self-check or a --help, where the file has one, is let be, a sentence's period or a \`)\` after it, and a word that only begins as one, runs on past a comma, has no blank before it or comes after a command is not; a second start on a line is read after a whole or an excused one; a file that refuses nothing, or only begins as one that does, is not read; and a refused start is shown with the words after it on its line${shown.length === 1 && shown[0] === `bun ${at(SETUP)} verify now` ? "" : ` (shown as ${JSON.stringify(shown)})`}`);
  ok(NAMES.every((f) => refusedStarts(writtenStarts(`bun ${at(f)} an-argument`, START_FLAGS, REFUSING)).length === 1), "and reads each of the ten by its name, a hyphen in three of them");
  const builtBare = "bun $" + `{join(import.meta.dir, "${SETUP}")} verify`;
  const builtWhole = "bun $" + `{START_FLAGS.join(" ")} $` + `{join(import.meta.dir, "${SETUP}")} verify`;
  ok(builtStarts(`${builtBare}\n${builtWhole}\nbun $` + "{shownText(first)}: said", REFUSING).length === 1 && builtStarts(builtBare, REFUSING)[0] === builtBare && builtStarts(`${builtWhole}; or ${builtBare}`, REFUSING).length === 1 && builtStarts("bun $" + `{first} ${builtBare}`, REFUSING).length === 1 && NAMES.every((f) => builtStarts("bun $" + `{join(import.meta.dir, "${f}")} x`, REFUSING).length === 1) && builtStarts("bun $" + `{shownText(join(here, "scripts/agent-runner/${SETUP}"), 4096)} checkout`, REFUSING).length === 1 && builtStarts("bun $" + `{join(here, "scripts/agent-runner/my-${SETUP}")} x\nbun $` + `{join(here, "scripts/agent-runner/${SETUP}.bak")} x`, REFUSING).length === 0, "the reader of starts built in code finds a template that names one of the ten in the first piece after `bun`, each of the ten by its name, one at the end of a path, and one right after another on its line, and neither one whose first piece is the flags, nor one that names none of them, nor one whose file only ends as one of the ten or goes on after it");
  // The ten, held to the directory: the files that are started and are no self-check of another file.
  const started = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith("-check.ts") && readFileSync(join(import.meta.dir, f), "utf8").includes("import.meta.main")).sort();
  const firstLine = `#!/usr/bin/env -S bun ${whole}\n`;
  const ten = NAMES.filter((f) => existsSync(join(import.meta.dir, f))).map((f) => ({ f, text: readFileSync(join(import.meta.dir, f), "utf8") }));
  const tenWrong = [
    ...started.filter((f) => !NAMES.includes(f)).map((f) => `${f} is read as a file that can be started (its text holds import.meta.main) and is not in REFUSING`),
    ...NAMES.filter((f) => !started.includes(f)).map((f) => `${f} is in REFUSING and is not read here as a file that can be started (a .ts file, no -check.ts, whose text holds import.meta.main)`),
    ...ten.filter((n) => !n.text.includes("startFlagsProblem")).map((n) => `${n.f} does not name startFlagsProblem`),
    ...ten.filter((n) => !n.text.startsWith(firstLine)).map((n) => `${n.f} does not begin with the line that starts it with the three`),
    ...ten.flatMap((n) => (REFUSING[n.f] as readonly string[]).filter((word) => !BARE_WORDS.includes(word) || !n.text.includes(`"${word}"`)).map((word) => `${n.f} is listed with ${word}, which is no bare word or not one the file writes in double quotes`)),
    ...(BARE_WORDS.join() === "--self-check,--help" ? [] : [`BARE_WORDS is ${BARE_WORDS.join(", ")}, and this row holds it to --self-check and --help`]),
  ];
  ok(tenWrong.length === 0 && ten.length === 10, `the ten files whose commands refuse are the files of this directory that can be started and are no check of another (${started.length} found, and this row asks for 10); each names the one check, begins with the line that starts it with the three, and is said to take with none only a --self-check or a --help, which it writes${tenWrong.length ? `: ${tenWrong.length} not so, among them ${tenWrong.slice(0, 6).join("; ")}` : ""}`);
  const starts = files.flatMap((f) => writtenStarts(f.text, START_FLAGS, REFUSING).map((start) => ({ ...start, in: f.name.split("/").slice(-2).join("/") })));
  const refused = files.flatMap((f) => refusedStarts(writtenStarts(f.text, START_FLAGS, REFUSING)).map((line) => `${f.name.split("/").slice(-2).join("/")}: ${line}`));
  const built = files.filter((f) => f.name.endsWith(".ts")).flatMap((f) => builtStarts(f.text, REFUSING).map((line) => `${f.name.split("/").slice(-2).join("/")}: ${line}`));
  const inReadme = starts.filter((start) => start.in === "agent-runner/README.md");
  const setupWhole = inReadme.filter((start) => start.file === SETUP && start.whole).length;
  const bare = inReadme.filter((start) => start.excused && !start.whole).length;
  const counted = setupWhole === README_SETUP_STARTS && bare === README_BARE_STARTS;
  ok(refused.length === 0 && built.length === 0 && counted, refused.length + built.length > 0 || counted
    ? `every start of the ten that the reading finds in a file of the runner's or its design page carries the three or is one the file takes with none, and none is built in code in the shape read (${starts.length} starts read in ${files.length} files; of the README's, ${setupWhole} are of ${SETUP} with the three, README_SETUP_STARTS being ${README_SETUP_STARTS}, and ${bare} are taken with no flag, README_BARE_STARTS being ${README_BARE_STARTS})${refused.length + built.length ? `: ${refused.length + built.length} not so, among them ${[...refused, ...built].slice(0, 5).join(" | ")}. In a written start, a --self-check or a --help that REFUSING lists for the file is let be as the first word after it (writtenStarts says where the word ends); a start built in code is given the flags whatever follows; to name a refused start on purpose, write it without \`bun\`` : ""}`
    : `the README's starts are not as counted: ${setupWhole} of ${SETUP} with the three where README_SETUP_STARTS says ${README_SETUP_STARTS}, and ${bare} taken with no flag where README_BARE_STARTS says ${README_BARE_STARTS}. One fewer: a line was dropped, rewritten in a form the reading doesn't see or, a bare one, given the flags. One more: a line was added. Put the line back, or set the number, in this file`);

  let root: string;
  try {
    root = realpathSync(mkdtempSync(join(tmpdir(), "start-flags-check-")));
  } catch (e) {
    ok(false, `a temp directory for the measure: none could be made (${String((e as Error)?.message ?? e).slice(0, 120)})`);
    return done();
  }
  let registry: ReturnType<typeof Bun.serve> | null = null;
  try {
    mkdirSync(join(root, "unit", "a", "node_modules"), { recursive: true });
    mkdirSync(join(root, "unit", "a", "b", "c"), { recursive: true });
    ok(nodeModulesAbove(join(root, "unit", "a", "b", "c")).includes(join(root, "unit", "a", "node_modules")) && !nodeModulesAbove(join(root, "unit")).includes(join(root, "unit", "a", "node_modules")), "the reader of node_modules directories finds one two levels above where it starts, and not one below");
    // What would keep the control from seeing a fetch, said before it is tried, and the measure not tried then: each
    // has made this check fail on a tree that was right (review pass 1).
    const work = join(root, "measure");
    mkdirSync(work);
    const above = nodeModulesAbove(work);
    ok(above.length === 0, `no node_modules directory is above the temp directory, so Bun's fetch isn't turned off by one${above.length ? ` (found ${above.join(", ")}: run this check with TMPDIR somewhere that has none above it)` : ""}`);
    if (above.length > 0) return done();
    const asked: string[] = [];
    try {
      registry = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) { asked.push(new URL(r.url).pathname); return new Response("{}", { status: 404 }); } });
    } catch (e) {
      ok(false, `a loopback socket for the stand-in registry: none could be made (${String((e as Error)?.message ?? e).slice(0, 120)}). This check can't run where loopback is denied, as in a worker's sandbox: CI runs it`);
      return done();
    }
    const port = registry.port;
    const probe = join(work, "probe-missing.ts");
    writeFileSync(probe, `await import(${JSON.stringify(MISSING_PACKAGE)});\n`);
    const start = async (name: string, flags: readonly string[]): Promise<{ code: number; asked: string[]; said: string; late: string; cache: boolean }> => {
      asked.length = 0;
      // A home of the check's own, which it names and doesn't make: a Bun that fetches makes its cache under HOME,
      // and the control is one that may.
      const home = join(root, `home-${name}`);
      const child = Bun.spawn([process.execPath, ...flags, probe], { cwd: work, env: { PATH: process.env.PATH ?? "", HOME: home, BUN_CONFIG_REGISTRY: `http://127.0.0.1:${port}/` }, stdout: "ignore", stderr: "pipe" });
      let late = "";
      const timer = setTimeout(() => { late = `, killed at ${CHILD_MS / 1000} s`; child.kill("SIGKILL"); }, CHILD_MS);
      const said = await new Response(child.stderr).text();
      const code = await child.exited;
      clearTimeout(timer);
      return { code, asked: [...asked], said, late, cache: existsSync(join(home, ".bun", "install", "cache")) };
    };
    const control = await start("control", START_FLAGS.filter((f) => f !== NO_INSTALL));
    const held = await start("held", START_FLAGS);
    ok(control.asked.includes(`/${MISSING_PACKAGE}`), `the control: started with the two older flags, Bun asks the registry for a package it can't find, so this check can see a fetch (asked ${JSON.stringify(control.asked)}${control.late})${control.asked.length ? "" : ": nothing was asked, so the measure below shows nothing. Can a process here connect to 127.0.0.1?"}`);
    ok(control.cache, "the control's Bun made its cache under the home this check named for it, so the children run on no home but the check's");
    ok(held.asked.length === 0 && held.code === 1 && held.said.includes("Cannot find package") && held.said.includes(MISSING_PACKAGE), `started with the runner's flags, it fails naming the package and the registry is asked nothing (asked ${JSON.stringify(held.asked)}, exit ${held.code}${held.late})`);
    // The one check asks for the flag's presence, so its effect must not depend on its neighbours: on this Bun a flag
    // that asks for the fetch, before it or after, does not bring it back (review pass 4: measured by three readers,
    // held by no row).
    const beside: string[] = [];
    for (const [name, flags] of [["after-i", [...START_FLAGS, "-i"]], ["after-force", [...START_FLAGS, "--install=force"]], ["before-fallback", ["--install=fallback", ...START_FLAGS]]] as const) {
      const r = await start(name, flags);
      if (r.asked.length > 0 || r.code !== 1 || !r.said.includes("Cannot find package")) beside.push(`${flags.join(" ")}: asked ${JSON.stringify(r.asked)}, exit ${r.code}${r.late}`);
    }
    ok(beside.length === 0, `-i or --install=force after the runner's flags, or --install=fallback before them, brings no fetch back${beside.length ? ` (${beside.join("; ")})` : ""}`);
    // From Bun 1.5 a start that asked the registry adds one line, `note: GET <address> - 404` or the like (SMD-5689); a
    // start that asked nothing must have none, and the rest of the words are the same.
    const unnoted = (said: string) => said.replace(/^note: .*\n+/gm, "");
    const alike = control.code === held.code && unnoted(control.said) === held.said;
    ok(alike, `the two fail alike, in their exit and in every word they say but the note a Bun from 1.5 adds of the fetch: without a registry that records, no more than that shows the flag's work${alike ? "" : ` (the control: exit ${control.code}, ${JSON.stringify(control.said.slice(0, 400))}; with the runner's flags: exit ${held.code}, ${JSON.stringify(held.said.slice(0, 400))})`}`);
  } finally {
    registry?.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
  return done();
}

if (import.meta.main) {
  if (!process.argv.includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/start-flags-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
