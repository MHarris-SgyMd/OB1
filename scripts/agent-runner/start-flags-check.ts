/**
 * start-flags-check.ts — what the runner's third start flag is for, measured (SMD-5376; guard.ts `START_FLAGS`).
 *
 * A child Bun runs a module that imports a package nothing holds, from a directory with no `node_modules` above it,
 * pointed at a registry of this check's own on 127.0.0.1 that records what it is asked. Twice, each on a home of its
 * own that this check names and Bun makes if it fetches:
 *   - the control, with the two older flags: the registry must be asked for the package, or this check could not see
 *     a fetch at all;
 *   - with the runner's flags: the import fails naming the package, the registry is asked nothing, and Bun makes no
 *     cache.
 * The child's exit and words are the same both times, which a row holds too: without a registry that records, the
 * flag's work can't be seen.
 *
 * What it measures is an import Bun can't resolve. The runner also fetches by its own asking, which no start flag
 * governs: the gate's commitlint through `bunx` (live-run.ts) and the suites' `bun install` (packages.ts).
 *
 * Before that, how the flags are written down: each command that refuses a start without them has a shebang with all
 * of them, and no file of the runner's, nor its design page, writes the first two out, one after the other, without
 * the rest. A usage line, a refusal or a README command with two flags is one a reader pastes and the command
 * refuses. That reader sees one form alone, the flags in START_FLAGS' order with a space between: another order, a
 * line break between them or a list in code is not read.
 *
 * A check of its own because it needs a loopback socket. A sandbox that denies loopback, as a worker's does, can't
 * run it, and the dry run's self-check stays one such a sandbox can. CI runs it. Nothing here reaches the real
 * registry: the children get an environment of this check's own.
 *
 *   bun scripts/agent-runner/start-flags-check.ts --self-check
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { START_FLAGS } from "./guard.ts";

/** A package no install holds and no registry has a reason to serve. */
const MISSING_PACKAGE = "ob1-agent-runner-self-check-no-such-package";
/** The flag under measure. */
const NO_INSTALL = "--no-install";
/** How long a child may take before it is killed. */
const CHILD_MS = 120_000;

/** The `node_modules` directories above `dir`: any one of them keeps Bun from fetching for a module under `dir`. */
function nodeModulesAbove(dir: string): string[] {
  const found: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules"))) found.push(join(at, "node_modules"));
    if (dirname(at) === at) return found;
  }
}

/** The commands that refuse a start without the flags, a list by hand (each has rows of its own for the refusal). */
const REFUSING = ["dry-run.ts", "tick.ts", "live-run.ts", "report.ts", "probes.ts", "checks-probe.ts", "guard.ts"];
/** The runner's design page, from this file: written as one path, so the checker's reading of which code names a document sees it (check 47). */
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
    if (!text.startsWith(whole, at)) found.push(text.slice(Math.max(0, text.lastIndexOf("\n", at) + 1), at + head.length + 30).trim().slice(0, 160));
  }
  return found;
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

  // How the flags are written down (review pass 1: a usage line, a shebang and a refusal's command each kept two
  // flags under a mutant, and no row saw it).
  const whole = START_FLAGS.join(" ");
  const older = START_FLAGS.slice(0, 2).join(" ");
  ok(shortForms(`bun ${older} x.ts\nbun ${whole} x.ts\n["${START_FLAGS.join('", "')}"]`, START_FLAGS).length === 1 && shortForms(`bun ${whole} x.ts`, START_FLAGS).length === 0, "the reader of written flags finds a line with the two older flags alone, and neither the three nor a list in code");
  const shebangs = REFUSING.map((f) => ({ f, first: readFileSync(join(import.meta.dir, f), "utf8").split("\n", 1)[0] }));
  const wrong = shebangs.filter((s) => s.first !== `#!/usr/bin/env -S bun ${whole}`).map((s) => s.f);
  ok(wrong.length === 0, `each of the ${REFUSING.length} commands that refuse a start without the flags has a shebang with all of them${wrong.length ? ` (not ${wrong.join(", ")})` : ""}`);
  const read = [...readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") || f.endsWith(".md")).map((f) => join(import.meta.dir, f)), DESIGN_PAGE].filter((p) => existsSync(p) && lstatSync(p).isFile());
  const short = read.flatMap((p) => shortForms(readFileSync(p, "utf8"), START_FLAGS).map((line) => `${p.split("/").slice(-2).join("/")}: ${line}`));
  // The floor under "none found": each file that is known to write the flags out was read, and does (review pass 2:
  // the row passed with the README unread, and with no command's file read).
  const unread = [...REFUSING, "README.md"].map((f) => join(import.meta.dir, f)).concat(DESIGN_PAGE).filter((p) => !read.includes(p) || !readFileSync(p, "utf8").includes(whole)).map((p) => basename(p));
  ok(unread.length === 0 && short.length === 0, `no file of the runner's, nor its design page, writes the two older flags, one after the other, without the rest (${read.length} files read, the refusing commands, the README and the design page among them, each writing the three out)${unread.length ? `: not read, or not writing them, ${unread.join(", ")}` : ""}${short.length ? `: ${short.slice(0, 5).join(" | ")}` : ""}`);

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
    const start = async (name: string, flags: readonly string[]): Promise<{ code: number; asked: string[]; said: string; late: string; cache: boolean; home: boolean }> => {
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
      return { code, asked: [...asked], said, late, cache: existsSync(join(home, ".bun", "install", "cache")), home: existsSync(home) };
    };
    const control = await start("control", START_FLAGS.filter((f) => f !== NO_INSTALL));
    const held = await start("held", START_FLAGS);
    ok(control.asked.includes(`/${MISSING_PACKAGE}`), `the control: started with the two older flags, Bun asks the registry for a package it can't find, so this check can see a fetch (asked ${JSON.stringify(control.asked)}${control.late})${control.asked.length ? "" : ": nothing was asked, so the measure below shows nothing. Can a process here connect to 127.0.0.1?"}`);
    ok(control.cache, "the control's Bun made its cache under the home this check named for it, so the children run on no home but the check's");
    ok(held.asked.length === 0 && held.code === 1 && held.said.includes("Cannot find package") && held.said.includes(MISSING_PACKAGE), `started with the runner's flags, it fails naming the package and the registry is asked nothing (asked ${JSON.stringify(held.asked)}, exit ${held.code}${held.late})`);
    ok(!held.home, "and it made no cache: the home this check named for it was never made");
    ok(control.code === held.code && control.said === held.said, "the two fail alike, in their exit and in every word they say: without a registry that records, the flag's work can't be seen");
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
