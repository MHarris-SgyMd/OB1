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
 * among those read and write the three out, or the row fails. And none writes a command that refuses with no flag at
 * all (`bareStarts`, SMD-5376 PR 2b): `bun`, then `setup.ts`'s path and `verify`, is a line a reader pastes and the
 * command refuses. It reads one form, `bun` and then the file's path, and lets a `--self-check` or a `--help` be,
 * which need none. This file writes no such line itself: its probe is put together from parts.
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
 * The files whose code writes the flags out in a string (a usage line, a `--help`, a refusal's command): they must be
 * among the files read, or the reading read no code.
 */
const WRITTEN_IN_CODE = ["tick.ts", "live-run.ts", "probes.ts", "suites.ts", "setup.ts"].map((f) => join(import.meta.dir, f));
/** The files whose commands refuse a start without the flags: the seven of SMD-5376 PR 1, and PR 2b's two. */
export const REFUSING = ["dry-run.ts", "tick.ts", "live-run.ts", "report.ts", "probes.ts", "checks-probe.ts", "guard.ts", "setup.ts", "suites.ts"];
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
 * The places where `text` starts one of `commands` (file names in the runner's directory) with no flag: `bun`, then
 * the file by a path that ends in `scripts/agent-runner/<file>`, then anything but `--self-check` or `--help`. Each
 * with what follows on its line, cut.
 */
export function bareStarts(text: string, commands: readonly string[]): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/\bbun (?:[^\s`"']*\/)?scripts\/agent-runner\/([a-z-]+\.ts)([^\n`"']{0,60})/g)) {
    if (commands.includes(m[1] as string) && !/^ --(?:self-check|help)(?![\w-])/.test(m[2] as string)) found.push(m[0].trim().slice(0, 100));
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

  // A command that refuses, written with no flag at all (SMD-5376 PR 2b: setup.ts's twelve README lines were so).
  const at = (file: string, prefix = ""): string => `${prefix}scripts/agent-runner/${file}`;
  const bare = bareStarts([`bun ${at("setup.ts")} verify`, `bun ${whole} ${at("setup.ts")} verify`, `bun ${at("setup.ts")} --self-check`, `bun ${at("probes.ts")} --help`, `bun ${at("tick.ts", "/x/install/")} --claude y`, `bun ${at("brief-check.ts")}`, `bun ${at("setup.ts")} --self-checks`].join("\n"), REFUSING);
  ok(bare.length === 3 && bare[0] === `bun ${at("setup.ts")} verify` && bare[1] === `bun ${at("tick.ts", "/x/install/")} --claude y` && bare[2].endsWith("--self-checks"), `the reader of bare starts finds a refusing command written with no flag, by any path, and neither one with the three, a --self-check or a --help, nor a file that refuses nothing (${JSON.stringify(bare)})`);
  ok(REFUSING.length === 9 && REFUSING.every((f) => existsSync(join(import.meta.dir, f)) && readFileSync(join(import.meta.dir, f), "utf8").includes("startFlagsProblem")), "the nine files whose commands refuse are here, and each names the one check");
  const bareFound = files.flatMap((f) => bareStarts(f.text, REFUSING).map((line) => `${f.name.split("/").slice(-2).join("/")}: ${line}`));
  ok(bareFound.length === 0, `no file of the runner's, nor its design page, writes a command that refuses with no flag at all (${files.length} files read)${bareFound.length ? `: ${bareFound.slice(0, 5).join(" | ")}` : ""}`);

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
    const alike = control.code === held.code && control.said === held.said;
    ok(alike, `the two fail alike, in their exit and in every word they say: without a registry that records, the flag's work can't be seen${alike ? "" : ` (the control: exit ${control.code}, ${JSON.stringify(control.said.slice(0, 200))}; with the runner's flags: exit ${held.code}, ${JSON.stringify(held.said.slice(0, 200))})`}`);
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
