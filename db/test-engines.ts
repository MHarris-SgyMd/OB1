#!/usr/bin/env bun
/**
 * test-engines.ts — the db/ scripts that are engines: importable without side
 * effects, and callable in-process through their run() (SMD-2304), hermetic.
 *
 * No Postgres, no model, no network beyond a loopback listener that counts
 * connections and closes each on arrival. For every engine in ENGINES:
 *   - importing it opens no connection, prints nothing and installs no
 *     process listener — the four scripts ran their whole pass at import;
 *   - its code — the whole file but the `if (import.meta.main)` block, which
 *     must come last, read as Bun's transpiler emits it (comments gone,
 *     strings intact) — holds none of the listed spellings of an exit, a
 *     process listener, an argv read, the CLI's URL resolver, the door, a
 *     console call or a stream write: run() returns its code and writes
 *     through the Writer it is given. What reads like one fails the census
 *     loudly — a string (`"will exit (code 1)"`), any `.exit(` method
 *     (`child.exit()`), a `worker.process.kill()`; reword it or name it apart.
 *     What it cannot see is an alias — `const p = process; p.on(…)`, a
 *     default import of node:process, `const c = console` — nor a read of
 *     process.env (DATABASE_URL, say) or a write to it: a spelling list over
 *     text is never complete, and those are left to review (review pass 4);
 *   - run() refuses what the CLI refuses, in the CLI's words (the spawned
 *     script's whole stdout and stderr) and with its exit code, before
 *     connecting;
 *   - run() never closes a client the caller passed it.
 * Runs beside test-cli.ts and test-connect.ts.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Writer } from "./cli.ts";
import { NO_DATABASE_URL, UNPARSEABLE_DATABASE_URL, openSql } from "./connect.ts";
import { createAssert, type BooleanAssert } from "./test-support.ts";

const { assert, report } = createAssert();
const ok: BooleanAssert = assert;

const HERE = import.meta.dir;
const MARK = "SECRET-2304";
/**
 * The engines, one more per SMD-2304 PR, the sleep scheduler that drives them (SMD-1794), rebuild_derived's door
 * (SMD-2679), and the re-tag pass, the fourth claim pass (SMD-2298), which the census missed until SMD-5172. An engine
 * comes before any engine that imports it — sleep.ts imports every other but migrate.ts, so it comes last — or its
 * in-process listener row below reads a module this process has already loaded, and runs none of its import (SMD-5172's
 * review pass 1: rebuild.ts and retag.ts were listed after sleep.ts). The fresh child's row holds either way.
 */
const ENGINES = ["migrate.ts", "extract-entities.ts", "consolidate.ts", "reembed.ts", "retag.ts", "rebuild.ts", "sleep.ts"] as const;
/** The control's run, by engine: a dry run, but for rebuild.ts, whose dry run needs a mode — its --status only reads. retag.ts's dry run reads the schema first, so it connects. */
const CONTROL: Partial<Record<(typeof ENGINES)[number], string>> = { "rebuild.ts": "status: true" };

/** A child's environment: this one without a database URL, any OB1_* knob or PG* variable; no .env file read. */
const BASE_ENV: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "DATABASE_URL" && !k.startsWith("OB1_") && !k.startsWith("PG")) BASE_ENV[k] = v;
BASE_ENV.OB1_ENV_FILES = "off";
// But the suite's background slots, off in CI and ci-parity.sh, as its PATH (SMD-3379 PR 2b-2b).
if (process.env.OB1_BACKGROUND_SLOTS !== undefined) BASE_ENV.OB1_BACKGROUND_SLOTS = process.env.OB1_BACKGROUND_SLOTS;

// A loopback listener that counts connections and closes each on arrival.
let seen = 0;
const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { seen++; s.end(); }, data() {} } });
const AT = `postgres://u:${MARK}@127.0.0.1:${listener.port}/x`;

/**
 * A child `bun --no-env-file` run asynchronously, so the listener accepts while
 * it runs, with the connections it opened counted. A control is stopped at its
 * first connection: Bun's client retries a socket closed on arrival.
 */
async function counted(argv: string[], env: Record<string, string> = {}, control = false) {
  seen = 0;
  const p = Bun.spawn(["bun", "--no-env-file", ...argv], { cwd: HERE, env: { ...BASE_ENV, ...env }, stdout: "pipe", stderr: "pipe" });
  const killer = setTimeout(() => p.kill(), 30_000);
  const watch = control ? setInterval(() => { if (seen > 0) p.kill(); }, 20) : undefined;
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(killer);
  if (watch) clearInterval(watch);
  await Bun.sleep(50);
  return { code, out, err, seen };
}

/** A writer that keeps what it is given. */
function capture(): Writer & { outs: string[]; errs: string[] } {
  const outs: string[] = [], errs: string[] = [];
  return { outs, errs, out: (l) => outs.push(l), err: (l) => errs.push(l) };
}

const SIGNALS = ["SIGINT", "SIGTERM", "exit", "beforeExit", "uncaughtException", "unhandledRejection"] as const;
const listenerCounts = () => SIGNALS.map((s) => process.listenerCount(s)).join(",");

// ---------------------------------------------------------------------------
// Importing an engine does nothing but define it.
// ---------------------------------------------------------------------------
for (const engine of ENGINES) {
  const r = await counted(["-e", `const m = await import("./${engine}"); console.log(typeof m.run);`], { DATABASE_URL: AT });
  ok(r.code === 0 && r.out === "function\n" && r.err === "" && r.seen === 0, `${engine} imports with no side effect: run is exported, nothing printed, no connection opened with DATABASE_URL set (exit ${r.code}, out ${JSON.stringify(r.out)}, err ${JSON.stringify(r.err.slice(0, 120))}, ${r.seen} connection(s))`);
  // The control: the same import, run, does reach the listener — so the zero
  // above counts. A dry run: extract's egress gate refuses a real one first here.
  const control = await counted(["-e", `const m = await import("./${engine}"); await m.run({ url: ${JSON.stringify(AT)}, ${CONTROL[engine] ?? "dryRun: true"} });`], {}, true);
  ok(control.seen > 0, `…the control: ${engine}'s run() on that URL does connect (${control.seen} connection(s))`);

  // Counted in a child that had not loaded it, as the libraries' rows below are: an engine another imports (sleep.ts
  // imports retag.ts and rebuild.ts) runs its import here only if it comes first, and this row holds in any order.
  const signals = JSON.stringify(SIGNALS);
  const listening = await counted(["-e", `const n = () => ${signals}.map((s) => process.listenerCount(s)).join(","); const before = n(); await import("./${engine}"); console.log(before + " → " + n());`]);
  const [was, now] = listening.out.trim().split(" → ");
  ok(listening.code === 0 && was !== undefined && was === now, `${engine} installs no process listener when imported, counted in a process that had not loaded it (${listening.out.trim() || listening.err.trim().slice(0, 80)})`);

  const before = listenerCounts();
  const m = await import(`./${engine}`);
  ok(listenerCounts() === before && typeof m.run === "function", `${engine} installs no process listener when imported in-process (${before} → ${listenerCounts()})`);
}

// ---------------------------------------------------------------------------
// The engine's code: no exit, no process handler, no argv, no console.
// ---------------------------------------------------------------------------
/** process, reached by `.`, `?.`, a bracket or both: `process.x`, `process?.x`, `process["x"]`, `process?.["x"]`. */
const P = String.raw`\bprocess\s*(?:\??\.\s*(?:\[\s*["'\x60])?|\[\s*["'\x60])`;
const FORBIDDEN: [RegExp, string][] = [
  // test-connect's exit shapes (a bare exit( is an alias or a node:process import), plus the other ways to end the process.
  [new RegExp(String.raw`\bexit\s*\(|=\s*process\.exit\b|${P}(exit|exitCode|kill|abort|reallyExit)\b|\bBun\.exit\b`), "an exit"],
  [new RegExp(String.raw`${P}(on|once|addListener|prependListener|prependOnceListener)\b`), "a process listener"],
  [new RegExp(String.raw`\bcommandLine\(|\bscriptArgv\(|${P}argv\b|\bBun\.argv\b`), "an argv read"],
  [/import\s*\{[^}]*\b(argv|exit|exitCode|kill|abort|stdout|stderr|on|once)\b[^}]*\}\s*from\s*["'](node:)?process["']/, "a name imported from node:process"],
  [/\bdatabaseUrl\(/, "databaseUrl (the CLI's resolver, which exits)"],
  // passDoor is a claim pass's door, through closeThenExit (db/lease.ts, SMD-5387).
  [/\b(closeThenExit|passDoor)\(/, "the door (it ends stdout and stderr, then exits)"],
  [/\bconsole\s*(\??\.|\[)|\{[^}]*\}\s*=\s*console\b/, "a console call (the Writer is the engine's output)"],
  [/\bconsoleWriter\s*(\??\.|\[)/, "a line written to the console past the Writer (only `opts.writer ?? consoleWriter` may name it)"],
  [new RegExp(String.raw`${P}(stdout|stderr)\b|\bBun\.(stdout|stderr)\b|\{[^}]*\b(stdout|stderr|exit|exitCode|argv|on|once|kill)\b[^}]*\}\s*=\s*(globalThis\.)?process\b|\b(writeSync|writeFileSync|appendFileSync|Bun\.write)\s*\(\s*[12]\s*,|\bBun\.file\s*\(\s*[12]\s*\)|["'\x60]\/dev\/std(out|err)["'\x60]`), "a direct stream write or a destructured process"],
];

/**
 * The file as Bun's transpiler emits it: comments gone — a doc comment naming
 * console.log( is prose, not a call — and strings intact, so a `/*` or a ` //`
 * inside one cannot hide the code after it (a regex strip could).
 */
const TRANSPILER = new Bun.Transpiler({ loader: "ts" });
function code(text: string): string {
  return TRANSPILER.transformSync(text);
}

/** The `if (import.meta.main) { … }` block and what follows it — the block read to its matching brace, braces inside strings not counted. */
function mainBlock(text: string): { block: string; after: string; before: string } | null {
  const at = text.indexOf("if (import.meta.main) {");
  if (at === -1) return null;
  let depth = 0;
  for (let i = text.indexOf("{", at); i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return { before: text.slice(0, at), block: text.slice(at, i + 1), after: text.slice(i + 1) };
  }
  return null;
}

for (const engine of ENGINES) {
  const text = readFileSync(join(HERE, engine), "utf8");
  const mains = text.split("if (import.meta.main)").length - 1;
  ok(mains === 1, `${engine} has one \`if (import.meta.main)\` (${mains})`);
  ok(/export async function run\(/.test(text), `${engine} exports run()`);
  const main = mainBlock(code(text));
  ok(main !== null && main.after.trim() === "", `${engine}'s CLI block is the file's last thing — nothing after it escapes the census (${JSON.stringify(main?.after.trim().slice(0, 40))})`);
  const engineText = main ? main.before + main.after : code(text);
  for (const [re, what] of FORBIDDEN) {
    const hit = engineText.match(re);
    ok(hit === null, `${engine}'s engine code (all but its CLI block) holds no ${what}${hit ? ` — found ${JSON.stringify(hit[0])}` : ""}`);
  }
  const noImports = engineText.replace(/^import\s[\s\S]*?\sfrom\s*["'][^"']+["'];?$/gm, "");
  const named = (noImports.match(/\bconsoleWriter\b/g) ?? []).length, asDefault = (noImports.match(/\?\?\s*consoleWriter\b/g) ?? []).length;
  // A claim pass's start is claim-loop.ts's passRun, which takes the default writer itself (SMD-4727; claim-loop.ts
  // is held to this rule below).
  const throughPassRun = /\breturn passRun\(opts, \{/.test(noImports);
  ok(named === asDefault && (asDefault >= 1 || throughPassRun), `${engine} names consoleWriter only as the default writer (${named} use(s), ${asDefault} as the default${throughPassRun ? ", its start passRun's" : ""})`);
  ok(main !== null && /\b(closeThenExit|passDoor)\(/.test(main.block) && /\brun\(/.test(main.block), `${engine}'s CLI block exits through the door with run()'s code`);
  // lease.ts's reportLost writes to stderr unless given a writer; an engine
  // gives it the Writer's err (no suite loses a row in-process to see the line).
  const lostCalls = [...engineText.matchAll(/\breportLost\(([^()]*)\)/g)];
  ok(lostCalls.every((c) => /,\s*err\s*$/.test(c[1])), `${engine}'s every reportLost call passes the Writer's err (${lostCalls.length} call(s))`);
}
// An engine's own library, which its CLI and an in-process caller both call
// (subject-sweep.ts: extract-entities.ts --subjects, SMD-3306): no CLI block,
// and held to the census over the whole file; its import does nothing, and
// its entry refuses a missing URL in the CLI's words before connecting.
for (const [lib, entry] of [["subject-sweep.ts", "sweepSubjects"]] as const) {
  const text = code(readFileSync(join(HERE, lib), "utf8"));
  ok(!text.includes("import.meta.main"), `${lib} is a library: no CLI block of its own`);
  for (const [re, what] of FORBIDDEN) {
    const hit = text.match(re);
    ok(hit === null, `${lib}'s code holds no ${what}${hit ? ` — found ${JSON.stringify(hit[0])}` : ""}`);
  }
  const noImports = text.replace(/^import\s[\s\S]*?\sfrom\s*["'][^"']+["'];?$/gm, "");
  const named = (noImports.match(/\bconsoleWriter\b/g) ?? []).length, asDefault = (noImports.match(/\?\?\s*consoleWriter\b/g) ?? []).length;
  ok(named === asDefault && asDefault >= 1, `${lib} names consoleWriter only as the default writer (${named} use(s), ${asDefault} as the default)`);
  const quiet = await counted(["-e", `const m = await import("./${lib}"); console.log(typeof m.${entry});`], { DATABASE_URL: AT });
  ok(quiet.code === 0 && quiet.out === "function\n" && quiet.err === "" && quiet.seen === 0, `${lib} imports with no side effect, nothing printed and no connection opened with DATABASE_URL set (exit ${quiet.code}, ${quiet.seen} connection(s))`);
  const control = await counted(["-e", `const m = await import("./${lib}"); await m.${entry}({ url: ${JSON.stringify(AT)}, dryRun: true });`], {}, true);
  ok(control.seen > 0, `…the control: ${entry}() on that URL does connect (${control.seen} connection(s))`);
  const before = listenerCounts();
  const m = (await import(`./${lib}`)) as Record<string, (o: object) => Promise<number>>;
  ok(listenerCounts() === before, `${lib} installs no process listener when imported in-process (${before} → ${listenerCounts()})`);
  const w = capture();
  const code2 = await m[entry]({ writer: w });
  ok(code2 === 2 && w.errs.join("\n") === NO_DATABASE_URL && w.outs.length === 0, `${entry}() with no URL refuses in the CLI's words, exit 2, before connecting (${code2}: ${JSON.stringify(w.errs.join(" | ").slice(0, 80))})`);
}
// claim-loop.ts, whose passRun is each claim pass's start (SMD-4727), is held
// to the census over the whole file, as the engines are, and names
// consoleWriter only as the default writer.
{
  const text = code(readFileSync(join(HERE, "claim-loop.ts"), "utf8"));
  for (const [re, what] of FORBIDDEN) {
    const hit = text.match(re);
    ok(hit === null, `claim-loop.ts's code holds no ${what}${hit ? ` — found ${JSON.stringify(hit[0])}` : ""}`);
  }
  const noImports = text.replace(/^import\s[\s\S]*?\sfrom\s*["'][^"']+["'];?$/gm, "");
  const named = (noImports.match(/\bconsoleWriter\b/g) ?? []).length, asDefault = (noImports.match(/\?\?\s*consoleWriter\b/g) ?? []).length;
  ok(named === asDefault && asDefault >= 1, `claim-loop.ts names consoleWriter only as the default writer (${named} use(s), ${asDefault} as the default)`);
}
// Engine code moved out of an engine into a module of its own: migrate.ts's
// plugin phase and --grant's helpers (SMD-4747), the status halves of
// extract-entities.ts and reembed.ts, and consolidate.ts's review and status
// half (SMD-4313), and the claim engines' run scaffolding (claim-run.ts,
// SMD-5387). Each is held to the census over the whole file, as its engine's
// code is. None names consoleWriter: the plugin phase and the SMD-4313
// modules and claim-run.ts write through the writer they are handed, and
// --grant's helpers print nothing. That each one's import does nothing is read in a
// child process of its own: this process imported the engines above, and
// with them these modules, so an import here would run none of them again.
for (const [lib, entry] of [["migrate-plugins.ts", "migratePlugins"], ["migrate-grant.ts", "exactTransaction"], ["extract-status.ts", "printStatus"], ["reembed-status.ts", "printStatus"], ["consolidate-review.ts", "printStatus"], ["claim-run.ts", "claimNumbers"]] as const) {
  const text = code(readFileSync(join(HERE, lib), "utf8"));
  ok(!text.includes("import.meta.main"), `${lib} is a library: no CLI block of its own`);
  for (const [re, what] of FORBIDDEN) {
    const hit = text.match(re);
    ok(hit === null, `${lib}'s code holds no ${what}${hit ? ` — found ${JSON.stringify(hit[0])}` : ""}`);
  }
  const noImports = text.replace(/^import\s[\s\S]*?\sfrom\s*["'][^"']+["'];?$/gm, "");
  const named = (noImports.match(/\bconsoleWriter\b/g) ?? []).length;
  ok(named === 0, `${lib} never names consoleWriter: it writes through a writer it is handed, if at all (${named} use(s))`);
  const quiet = await counted(["-e", `const m = await import("./${lib}"); console.log(typeof m.${entry});`], { DATABASE_URL: AT });
  ok(quiet.code === 0 && quiet.out === "function\n" && quiet.err === "" && quiet.seen === 0, `${lib} imports with no side effect, nothing printed and no connection opened with DATABASE_URL set (exit ${quiet.code}, ${quiet.seen} connection(s))`);
  const signals = JSON.stringify(SIGNALS);
  const listening = await counted(["-e", `const n = () => ${signals}.map((s) => process.listenerCount(s)).join(","); const before = n(); await import("./${lib}"); console.log(before + " → " + n());`]);
  const [was, now] = listening.out.trim().split(" → ");
  ok(listening.code === 0 && was !== undefined && was === now, `${lib} installs no process listener when imported, counted in a process that had not loaded it (${listening.out.trim() || listening.err.trim().slice(0, 80)})`);
}
// The census has teeth: the shapes a regression would write are seen, and the
// shapes PRs 2-4's engines will need are not.
const censusSees = (s: string) => FORBIDDEN.some(([re]) => re.test(s));
for (const s of [
  "process.exit(2)", `process["exit"](2)`, "process?.exit(2)", `process?.["exit"](2)`, "const { exit } = process; exit(2)", "const { exit } = globalThis.process",
  "process.exitCode = 1", "Bun.exit(1)", `process.kill(process.pid, "SIGINT")`, "process.abort()",
  `process.on("SIGINT", stop)`, `process["on"]("SIGINT", stop)`, `process?.once("SIGTERM", stop)`, `process?.["on"]("SIGINT", stop)`, `process.prependListener("SIGINT", stop)`,
  `commandLine("x.ts", {})`, "process.argv.slice(2)", "Bun.argv", `import { argv, on } from "node:process"`,
  "databaseUrl(flag)", "closeThenExit(sql, async () => { return 0; })", "passDoor(url, 2, (sql, onPass) => run({ sql, onPass }))",
  "console.error(line)", `console["log"](line)`, "console?.log(line)", "const { log } = console", "consoleWriter.err(line)",
  "process.stdout.write(s)", "process?.stdout.write(s)", "await Bun.write(Bun.stdout, s)", `await Bun.write("/dev/stdout", s)`, "await Bun.write(Bun.file(1), s)", "await Bun.write(1, s)", "writeSync(2, s)", "writeFileSync(2, s)", "appendFileSync(1, s)", "const { stdout } = process; stdout.write(s)",
]) ok(censusSees(s), `the engine census sees ${s}`);
for (const s of [`signal.addEventListener("abort", stop)`, `opts.signal?.addEventListener("abort", stop)`, `emitter.on("x", f)`, "const { on } = hooks", "function onExit() {}", "const r = { exitCode: 0 }", "writeSync(fd, s)"])
  ok(!censusSees(s), `…and does not flag ${s}`);
ok(!FORBIDDEN[0][0].test("await closeThenExit(sql, body)"), "…and the door's name is not an exit");
ok(!censusSees(code("/** prints with console.log(line) and exits via process.exit(2) */\nconst u = \"postgres://h/x\"; // closeThenExit(sql)\n")), "…nor a comment naming them, nor a URL's //");
ok(censusSees(code(`const g = "migrations/*.sql";\nprocess.exit(2);\n/** doc */\nconst t = \`--url \${g} // bad\`; process.exit(3);\n`)), "…and a /* or a // inside a string hides no code after it");
ok(mainBlock("x;\nif (import.meta.main) {\n  a({ b: \"}\" });\n}\nfunction late() {}\n")?.after.trim() === "function late() {}", "…and code after the CLI block is found, a brace in a string not counted");

/**
 * The scanner's words for a number past its flag's bound (SMD-2304 PR 5): a
 * bound case must open with them, not with a later rule both paths fall
 * through to when a bound is dropped from the CLI and run() at once — the
 * egress gate, the lease pair (review pass 1: five of six such doubles passed).
 */
const BOUND_WORDS: [RegExp, string][] = [
  [/^--batch past/, "--batch must be a decimal integer >= 1 and <= 2147483647"],
  [/^--timeout past/, "--timeout must be a decimal integer >= 1 and <= 9007199254740"],
  [/^--stale past/, "--stale must be a decimal integer >= 1 and <= 2000000"],
  [/^--workers past/, "--workers must be a decimal integer >= 1 and <= 2147483647"],
];
const boundWords = (what: string): string | undefined => BOUND_WORDS.find(([re]) => re.test(what))?.[1];
/**
 * The refusal that comes first where a case breaks two rules, or one rule the
 * CLI's scanner could let through (SMD-5387): the comparison holds run() and
 * the CLI to each other, and this holds both to the order the numbers are read
 * in, so a change made to both at once is seen.
 */
const FIRST_REFUSAL: Record<string, string> = {
  "a short lease and --limit 0": "--ttl 3 s cannot cover two heartbeats",
  "--ttl 0": "--ttl must be",
  "--limit 0": "--limit must be",
  "--heartbeat 0 and --ttl 0": "--ttl must be",
  "a short lease and --follow 0": "--ttl 3 s cannot cover two heartbeats",
  "--limit 0 and --follow 0": "--limit must be",
  "--k 51 and a short lease": "--k must be",
};

// ---------------------------------------------------------------------------
// run() refuses in the CLI's words, before connecting.
// ---------------------------------------------------------------------------
{
  const { run } = await import("./migrate.ts");
  /** run() in-process, counting the listener's connections. */
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ ...opts, writer: w } as never);
    await Bun.sleep(50);
    return { code, w, seen };
  };
  const firstErr = (s: string) => s.split("\n").find((l) => l.trim() !== "") ?? "";
  const cases: [string, Record<string, unknown>, string[], Record<string, string>][] = [
    ["no URL", {}, [], {}],
    ["an unparseable URL", { url: `postgres://u:${MARK}/x@127.0.0.1:1/x` }, ["--url", `postgres://u:${MARK}/x@127.0.0.1:1/x`], {}],
    // Retired, refused first: before the URL, and before --groups' own refusal (review pass 1).
    ["the retired --baseline with no URL", { baseline: true }, ["--baseline"], {}],
    ["the retired --force beside --groups", { url: AT, force: true, groups: "capture" }, ["--url", AT, "--force", "--groups", "capture"], {}],
    ["the retired --baseline beside --reapply",{ url: AT, reapply: true, baseline: true }, ["--url", AT, "--reapply", "--baseline"], {}],
    // connect.ts's whole rule, not only the parse (SMD-2317): Bun would send
    // ?database= to the server and connect to another database (review pass 5).
    ["a URL the readers split (?database=)", { url: `${AT}?database=other` }, ["--url", `${AT}?database=other`], {}],
    ["the retired --force", { url: AT, force: true }, ["--url", AT, "--force"], {}],
    ["the retired --baseline beside --grant", { url: AT, grant: "reader", baseline: true }, ["--url", AT, "--grant", "reader", "--baseline"], {}],
    ["--grant with --reapply", { url: AT, grant: "reader", reapply: true }, ["--url", AT, "--grant", "reader", "--reapply"], {}],
  ];
  for (const [what, opts, argv, env] of cases) {
    const r = await inProcess(opts);
    const cli = await counted(["migrate.ts", ...argv], env);
    ok(r.code === 2 && cli.code === 2, `migrate run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    // The whole of each stream, not a first line: the CLI printing more after
    // the refusal, or on stdout, would differ.
    ok(r.w.errs.length === 1 && cli.err === r.w.errs.map((l) => `${l}\n`).join("") && cli.out === "" && r.w.outs.length === 0, `…the refusal in the CLI's words, the whole of both streams (${JSON.stringify(firstErr(cli.err).slice(0, 90))})`);
    ok(r.seen === 0 && cli.seen === 0 && !r.w.errs.join("").includes(MARK) && !cli.err.includes(MARK) && !cli.out.includes(MARK), `…before connecting, and without the password, in-process or spawned (${r.seen}, ${cli.seen})`);
  }
  ok((await inProcess({})).w.errs[0] === NO_DATABASE_URL && (await inProcess({ url: "mysql://h/x" })).w.errs[0] === UNPARSEABLE_DATABASE_URL, "migrate run()'s URL refusals are connect.ts's own");

  // A caller's client: a pool wider than one is refused (session state), and it is never closed.
  const wide = openSql(AT, { max: 2 });
  const w = await inProcess({ sql: wide });
  ok(w.code === 2 && /needs a single connection/.test(w.w.errs[0] ?? "") && w.seen === 0, `migrate run() refuses a client wider than one connection (exit ${w.code}: ${w.w.errs[0]?.slice(0, 60)})`);
  await wide.close();
  let closed = false;
  const stub = { options: { max: 1 }, close: async () => { closed = true; } };
  const refused = await inProcess({ sql: stub, reapply: true, baseline: true });
  ok(refused.code === 2 && !closed, "migrate run() does not close a client the caller passed it");
  ok(process.listenerCount("SIGINT") === 0 && process.listenerCount("SIGTERM") === 0, "…and leaves no signal listener after its refusals");

  // An option given as null is absent, as `sql: null` is: `url: null` is no
  // URL, and `grant: null` is no --grant — so `--reapply` beside it is a
  // re-run (which queries the client), not --grant's refusal (review pass 4).
  const nullUrl = await inProcess({ url: null });
  // `sql: null` beside an unparseable URL: the URL's refusal, not a TypeError
  // reading null's options (review pass 5: nothing passed a null client).
  const nullSql = await inProcess({ sql: null, url: "mysql://h/x" });
  ok(nullSql.code === 2 && nullSql.w.errs[0] === UNPARSEABLE_DATABASE_URL, `migrate run() reads a null sql as absent, refusing the URL beside it (exit ${nullSql.code})`);
  const queried = Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 1 }, close: async () => {}, unsafe: () => { throw new Error("stub queried"); } });
  const nw = capture();
  const nullGrant = await run({ sql: queried, grant: null, reapply: true, writer: nw } as never).then((c) => String(c), (e: Error) => e.message);
  ok(nullUrl.code === 2 && nullUrl.w.errs[0] === NO_DATABASE_URL && !nw.errs.some((l) => l.startsWith("--grant")) && nullGrant !== "2", `migrate run() reads a null url or grant as absent (url: exit ${nullUrl.code}; grant: ${nullGrant.slice(0, 40)})`);
}

// ---------------------------------------------------------------------------
// extract-entities.ts: run() refuses in the CLI's words, before connecting.
// ---------------------------------------------------------------------------
{
  const { run } = await import("./extract-entities.ts");
  /** run() in-process under the child's environment, counting the listener's connections; its streams as a child's. */
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ env: BASE_ENV, ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };

  const cases: [string, Record<string, unknown>, string[], Record<string, string>][] = [
    ["no URL", {}, [], {}],
    ["an unparseable URL", { url: `postgres://u:${MARK}/x@127.0.0.1:1/x` }, ["--url", `postgres://u:${MARK}/x@127.0.0.1:1/x`], {}],
    ["a URL the readers split (?database=)", { url: `${AT}?database=other` }, ["--url", `${AT}?database=other`], {}],
    ["--workers 0", { url: AT, workers: 0 }, ["--url", AT, "--workers", "0"], {}],
    ["--batch 1.5", { url: AT, batch: 1.5 }, ["--url", AT, "--batch", "1.5"], {}],
    ["--heartbeat past 2^53", { url: AT, heartbeat: 2 ** 60 }, ["--url", AT, "--heartbeat", String(2 ** 60)], {}],
    ["a lease under two heartbeats", { url: AT, ttl: 3, heartbeat: 2 }, ["--url", AT, "--ttl", "3", "--heartbeat", "2"], {}],
    ["a one-second lease (its heartbeat derived)", { url: AT, ttl: 1 }, ["--url", AT, "--ttl", "1"], {}],
    // Two rules broken: the lease pair is refused first, before --limit, as the script always did.
    ["a short lease and --limit 0", { url: AT, ttl: 3, heartbeat: 2, limit: 0 }, ["--url", AT, "--ttl", "3", "--heartbeat", "2", "--limit", "0"], {}],
    ["--timeout 0 and a short lease", { url: AT, timeout: 0, ttl: 1 }, ["--url", AT, "--timeout", "0", "--ttl", "1"], {}],
    ["--follow 0", { url: AT, follow: 0 }, ["--url", AT, "--follow", "0"], {}],
    // The order the numbers are read in, one copy since SMD-5387 (db/claim-run.ts): --ttl before --heartbeat, the
    // lease pair before --limit and --follow, and --limit before --follow; --ttl 0 and --limit 0 each refused for its
    // own rule.
    ["--ttl 0", { url: AT, ttl: 0 }, ["--url", AT, "--ttl", "0"], {}],
    ["--limit 0", { url: AT, limit: 0 }, ["--url", AT, "--limit", "0"], {}],
    ["--heartbeat 0 and --ttl 0", { url: AT, ttl: 0, heartbeat: 0 }, ["--url", AT, "--heartbeat", "0", "--ttl", "0"], {}],
    ["a short lease and --follow 0", { url: AT, ttl: 3, heartbeat: 2, follow: 0 }, ["--url", AT, "--ttl", "3", "--heartbeat", "2", "--follow", "0"], {}],
    ["--limit 0 and --follow 0", { url: AT, limit: 0, follow: 0 }, ["--url", AT, "--follow", "0", "--limit", "0"], {}],
    // The bounds the CLI never had (SMD-2304 PR 5): claim_thoughts' int, Bun's pool max, and AbortSignal.timeout's range.
    ["--batch past claim_thoughts' int", { url: AT, batch: 2147483648 }, ["--url", AT, "--batch", "2147483648"], {}],
    ["--workers past the pool's max", { url: AT, workers: 2147483648 }, ["--url", AT, "--workers", "2147483648"], {}],
    ["--timeout past a call signal's range", { url: AT, timeout: 9007199254741 }, ["--url", AT, "--timeout", "9007199254741"], {}],
    // …each where the script read its number, before the lease pair the CLI checks after them.
    ["--batch past its bound and a short lease", { url: AT, batch: 2147483648, ttl: 3, heartbeat: 2 }, ["--url", AT, "--batch", "2147483648", "--ttl", "3", "--heartbeat", "2"], {}],
    ["--timeout past its bound and a short lease", { url: AT, timeout: 9007199254741, ttl: 3, heartbeat: 2 }, ["--url", AT, "--timeout", "9007199254741", "--ttl", "3", "--heartbeat", "2"], {}],
    ["--decide without the Jev tier", { url: AT, decide: true }, ["--url", AT, "--decide"], {}],
    // A blank value the scanner refuses, first — before the URL and the numbers — refused by run() in its words (SMD-2425: run() pooled and recorded under the key '').
    ["--job blank, before the URL", { job: "" }, ["--job", ""], {}],
    ["--dump blank", { url: AT, dump: "  " }, ["--url", AT, "--dump", "  "], {}],
    ["a blank --job before --workers 0", { url: AT, workers: 0, job: " " }, ["--url", AT, "--workers", "0", "--job", " "], {}],
    // The banner on stdout, then the blanket gate (SMD-1903): the default policy with nothing declared local.
    ["an egress policy that refuses every row", { url: AT }, ["--url", AT], {}],
    // …under a model named in the environment run() is given: its banner names it, as the CLI's does.
    ["the gate's refusal under OB1_METADATA_MODEL from env", { url: AT }, ["--url", AT], { OB1_METADATA_MODEL: "env-model" }],
    // …past the CLI's door with four workers: its pool follows --workers, or run() refuses the client it is handed (SMD-5387).
    ["--workers 4, then the gate's refusal", { url: AT, workers: 4 }, ["--url", AT, "--workers", "4"], {}],
  ];
  // Every bound case is checked for its refusal words: counted, so one renamed past BOUND_WORDS' patterns is seen (review pass 2).
  const boundCases = cases.filter(([w]) => boundWords(w) !== undefined).length;
  ok(boundCases === 5, `extract's bound cases all meet BOUND_WORDS (${boundCases} of 5)`);
  for (const [what, opts, argv, env] of cases) {
    const r = await inProcess({ ...opts, env: { ...BASE_ENV, ...env } });
    const cli = await counted(["extract-entities.ts", ...argv], env);
    const words = boundWords(what);
    if (words) ok(cli.err.startsWith(words) && r.err.startsWith(words), `…refused for its bound, in the scanner's words (${JSON.stringify(cli.err.split("\n")[0].slice(0, 80))})`);
    const first = FIRST_REFUSAL[what];
    if (first) ok(cli.err.startsWith(first) && r.err.startsWith(first), `…refused first for ${JSON.stringify(first)}, on both doors: the order the numbers are read in (${JSON.stringify(cli.err.split("\n")[0].slice(0, 80))})`);
    ok(r.code === 2 && cli.code === 2, `extract run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    ok(r.out === cli.out && r.err === cli.err && r.err !== "", `…in the CLI's words, the whole of both streams (${JSON.stringify(cli.err.trim().split("\n")[0].slice(0, 90))}${r.err === cli.err ? "" : ` — run() said ${JSON.stringify(r.err.slice(0, 90))}`})`);
    ok(r.seen === 0 && cli.seen === 0 && !(r.out + r.err + cli.out + cli.err).includes(MARK), `…before connecting, and without the password (${r.seen}, ${cli.seen})`);
  }
  // A caller's client: one short of a connection per worker and a spare is
  // refused, a worker key without the URL it resolves on is refused, and the
  // client is never closed.
  const narrow = openSql(AT, { max: 2 });
  const n = await inProcess({ sql: narrow });
  ok(n.code === 2 && /needs a client of at least 3 connections for 2 worker\(s\)/.test(n.err) && n.seen === 0, `extract run() refuses a client narrower than its workers and a spare (exit ${n.code}: ${n.err.slice(0, 70)})`);
  await narrow.close();
  let closed = false;
  const stub = Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 3 }, close: async () => { closed = true; }, unsafe: () => { throw new Error("stub queried"); } });
  const keyed = await inProcess({ sql: stub, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  ok(keyed.code === 2 && /resolves OB1_WORKER_KEY on a connection of its own/.test(keyed.err) && !closed, `extract run() refuses a worker key beside a client without a URL, and leaves the client open (exit ${keyed.code})`);
  // A URL beside the client is the worker key's, held to connect.ts's rule too.
  const beside = await inProcess({ sql: stub, url: "mysql://h/x" });
  ok(beside.code === 2 && beside.err === `${UNPARSEABLE_DATABASE_URL}\n` && !closed, `extract run() refuses a bad URL beside a caller's client (exit ${beside.code})`);
  // A reserved connection (`release`) or a transaction's handle (`savepoint`)
  // reports its pool's max but is one connection: refused, and not closed.
  for (const [what, extra] of [["a reserved connection", { release: () => {} }], ["a transaction's handle", { savepoint: async () => {} }]] as const) {
    const handle = Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 10 }, close: async () => { closed = true; } }, extra);
    const h = await inProcess({ sql: handle, url: AT });
    ok(h.code === 2 && /needs a pool, not a reserved connection or a transaction's handle/.test(h.err) && !closed && h.seen === 0, `extract run() refuses ${what} as its client (exit ${h.code})`);
  }
  // A signal aborted before the call: 130, nothing opened.
  const early = await inProcess({ url: AT, signal: AbortSignal.abort() });
  ok(early.code === 130 && /stopped before the pass began: the caller's signal was aborted; nothing was claimed/.test(early.err) && early.out === "" && early.seen === 0, `extract run() with a signal already aborted returns 130 before connecting (exit ${early.code}, ${early.seen} connection(s))`);
  const late = await inProcess({ sql: stub });
  ok(late.code === 2 && /Nothing would be extracted/.test(late.err) && !closed, `…and the egress gate's refusal, after the client is accepted, does not close it either (exit ${late.code})`);
  // null is absent: no URL, the default workers (so a max-3 client passes the width check and is queried).
  const nullUrl = await inProcess({ url: null });
  const nullWorkers = await run({ sql: stub, workers: null, dryRun: true, env: BASE_ENV, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok(nullUrl.code === 2 && nullUrl.err === `${NO_DATABASE_URL}\n` && nullWorkers === "stub queried", `extract run() reads a null url or workers as absent (url: exit ${nullUrl.code}; workers: ${nullWorkers.slice(0, 40)})`);
  ok(process.listenerCount("SIGINT") === 0 && process.listenerCount("SIGTERM") === 0, "…and leaves no signal listener after its refusals");
}

// ---------------------------------------------------------------------------
// consolidate.ts: run() refuses in the CLI's words, before connecting; its
// review flags' rules are a pure function the CLI and run() share.
// ---------------------------------------------------------------------------
{
  const { run, reviewProblem } = await import("./consolidate.ts");
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ env: BASE_ENV, ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };
  const ID = "00000000-0000-0000-0000-000000000001";
  const cases: [string, Record<string, unknown>, string[], Record<string, string>][] = [
    ["no URL", {}, [], {}],
    ["an unparseable URL", { url: `postgres://u:${MARK}/x@127.0.0.1:1/x` }, ["--url", `postgres://u:${MARK}/x@127.0.0.1:1/x`], {}],
    ["a URL the readers split (?database=)", { url: `${AT}?database=other` }, ["--url", `${AT}?database=other`], {}],
    ["--workers 0", { url: AT, workers: 0 }, ["--url", AT, "--workers", "0"], {}],
    ["--k 51", { url: AT, k: 51 }, ["--url", AT, "--k", "51"], {}],
    // The pass's own numbers sit between db/claim-run.ts's two halves, before the lease pair (SMD-5387).
    ["--k 51 and a short lease", { url: AT, k: 51, ttl: 3, heartbeat: 2 }, ["--url", AT, "--k", "51", "--ttl", "3", "--heartbeat", "2"], {}],
    ["--min-sim 1.5", { url: AT, minSim: 1.5 }, ["--url", AT, "--min-sim", "1.5"], {}],
    ["--min-confidence -0.1", { url: AT, minConfidence: -0.1 }, ["--url", AT, "--min-confidence", "-0.1"], {}],
    ["a lease under two heartbeats", { url: AT, ttl: 3, heartbeat: 2 }, ["--url", AT, "--ttl", "3", "--heartbeat", "2"], {}],
    // Two rules broken: the lease pair before --limit, and every number before a review flag, as the script always did.
    ["a short lease and --limit 0", { url: AT, ttl: 3, heartbeat: 2, limit: 0 }, ["--url", AT, "--ttl", "3", "--heartbeat", "2", "--limit", "0"], {}],
    ["--stale 0 and a bad --list word", { url: AT, stale: 0, list: "maybe" }, ["--url", AT, "--stale", "0", "--list", "maybe"], {}],
    ["a bad --list word", { url: AT, list: "maybe" }, ["--url", AT, "--list", "maybe"], {}],
    // Refused before the client opens, as main refused it: a URL Bun's client rejects meets the --list rule first (review pass 3).
    ["a bad --list word beside a URL Bun's client rejects", { url: `${AT}?sslmode=bogus`, list: "maybe" }, ["--url", `${AT}?sslmode=bogus`, "--list", "maybe"], {}],
    ["--accept not a UUID", { url: AT, accept: "12" }, ["--url", AT, "--accept", "12"], {}],
    ["--accept with --reject", { url: AT, accept: ID, reject: ID }, ["--url", AT, "--accept", ID, "--reject", ID], {}],
    ["--direction without --accept", { url: AT, direction: "newer" }, ["--url", AT, "--direction", "newer"], {}],
    ["--force without --accept", { url: AT, force: true }, ["--url", AT, "--force"], {}],
    ["--limit beside --list", { url: AT, limit: 5, list: "pending" }, ["--url", AT, "--limit", "5", "--list"], {}],
    ["--note alone", { url: AT, note: "hm" }, ["--url", AT, "--note", "hm"], {}],
    // The bounds the CLI never had (SMD-2304 PR 5): claim_thoughts' int, Bun's pool max, a call signal's range, and --stale's reach back.
    ["--batch past claim_thoughts' int", { url: AT, batch: 2147483648 }, ["--url", AT, "--batch", "2147483648"], {}],
    ["--workers past the pool's max", { url: AT, workers: 2147483648 }, ["--url", AT, "--workers", "2147483648"], {}],
    ["--timeout past a call signal's range", { url: AT, timeout: 9007199254741 }, ["--url", AT, "--timeout", "9007199254741"], {}],
    // …each where the script read its number, before the lease pair the CLI checks after them.
    ["--batch past its bound and a short lease", { url: AT, batch: 2147483648, ttl: 3, heartbeat: 2 }, ["--url", AT, "--batch", "2147483648", "--ttl", "3", "--heartbeat", "2"], {}],
    ["--timeout past its bound and a short lease", { url: AT, timeout: 9007199254741, ttl: 3, heartbeat: 2 }, ["--url", AT, "--timeout", "9007199254741", "--ttl", "3", "--heartbeat", "2"], {}],
    ["--stale past the timestamp floor", { url: AT, stale: 2000001 }, ["--url", AT, "--stale", "2000001"], {}],
    ["--note with the pass's marker", { url: AT, reject: ID, note: "settled by the pass: mine" }, ["--url", AT, "--reject", ID, "--note", "settled by the pass: mine"], {}],
    // A blank value the scanner refuses, first — before the URL, the numbers and the review rules — refused by run() in its words (SMD-2425: a blank note reached the decision).
    ["--dump blank, before the URL", { dump: "" }, ["--dump", ""], {}],
    ["--list blank", { url: AT, list: " " }, ["--url", AT, "--list", " "], {}],
    ["--accept blank", { url: AT, accept: "" }, ["--url", AT, "--accept", ""], {}],
    ["--reject blank", { url: AT, reject: "  " }, ["--url", AT, "--reject", "  "], {}],
    ["--direction blank", { url: AT, accept: ID, direction: " " }, ["--url", AT, "--accept", ID, "--direction", " "], {}],
    ["--note blank", { url: AT, reject: ID, note: "  " }, ["--url", AT, "--reject", ID, "--note", "  "], {}],
    // The pass's report beside a review (SMD-2405): beside a decision it never stopped the write (`--accept <id> --dry-run` accepted the proposal), beside a listing it was dropped without a word.
    ["--accept with --dry-run", { url: AT, accept: ID, dryRun: true }, ["--url", AT, "--accept", ID, "--dry-run"], {}],
    ["--reject with --status", { url: AT, reject: ID, status: true }, ["--url", AT, "--reject", ID, "--status"], {}],
    ["--status beside --list", { url: AT, status: true, list: "pending" }, ["--url", AT, "--status", "--list"], {}],
    ["--dry-run beside --stale", { url: AT, dryRun: true, stale: 90 }, ["--url", AT, "--dry-run", "--stale"], {}],
    ["a blank --note before --workers 0", { url: AT, workers: 0, reject: ID, note: " " }, ["--url", AT, "--workers", "0", "--reject", ID, "--note", " "], {}],
    // The banner on stdout, then the blanket gate (SMD-1903), under a judge model named in env.
    ["the egress gate's refusal under OB1_JUDGE_MODEL from env", { url: AT }, ["--url", AT], { OB1_JUDGE_MODEL: "env-judge" }],
    // …past the CLI's door with four workers: its pool follows --workers, or run() refuses the client it is handed (SMD-5387).
    ["--workers 4, then the egress gate's refusal", { url: AT, workers: 4 }, ["--url", AT, "--workers", "4"], { OB1_JUDGE_MODEL: "env-judge" }],
  ];
  // SMD-4611: each of a run's flags beside each review that takes the pass's place and reads none of them — --list,
  // --parts, --stale — and --limit beside --stale, where the listings refuse it in their own words: a row each, refused
  // before connecting, in the same words at both doors, which name the flag and the place. --workers is not one: every
  // run reads it, a listing and --stale too (below).
  const RUN_FLAGS: [string, Record<string, unknown>, string[]][] = [
    ["--follow", { follow: 15 }, ["--follow", "15"]],
    ["--retry-failed", { retryFailed: true }, ["--retry-failed"]],
    ["--dump", { dump: "ob1-no-such-dump.jsonl" }, ["--dump", "ob1-no-such-dump.jsonl"]],
    ["--batch", { batch: 2 }, ["--batch", "2"]],
    ["--ttl", { ttl: 1200 }, ["--ttl", "1200"]],
    ["--heartbeat", { heartbeat: 60 }, ["--heartbeat", "60"]],
    ["--timeout", { timeout: 30 }, ["--timeout", "30"]],
    ["--k", { k: 5 }, ["--k", "5"]],
    ["--min-sim", { minSim: 0.5 }, ["--min-sim", "0.5"]],
    ["--min-confidence", { minConfidence: 0.5 }, ["--min-confidence", "0.5"]],
  ];
  const PLACES: [string, Record<string, unknown>, string[]][] = [["--list", { list: "pending" }, ["--list"]], ["--parts", { parts: "pending" }, ["--parts"]], ["--stale", { stale: 90 }, ["--stale"]]];
  const BESIDE = (flag: string, place: string) => `${flag} goes with a run of the pass, and ${place} takes the pass's place, so ${flag} would be dropped without a word; pass one.`;
  const besideWords = new Map<string, string>();
  for (const [flag, o, argv] of [...RUN_FLAGS, ["--limit", { limit: 5 }, ["--limit", "5"]]] as [string, Record<string, unknown>, string[]][]) {
    for (const [place, po, pargv] of flag === "--limit" ? PLACES.filter(([p]) => p === "--stale") : PLACES) {
      cases.push([`${flag} beside ${place}`, { url: AT, ...po, ...o }, ["--url", AT, ...pargv, ...argv], {}]);
      besideWords.set(`${flag} beside ${place}`, BESIDE(flag, place));
    }
  }
  // Every bound case is checked for its refusal words: counted, so one renamed past BOUND_WORDS' patterns is seen (review pass 2).
  const boundCases = cases.filter(([w]) => boundWords(w) !== undefined).length;
  ok(boundCases === 6, `consolidate's bound cases all meet BOUND_WORDS (${boundCases} of 6)`);
  for (const [what, opts, argv, env] of cases) {
    const r = await inProcess({ ...opts, env: { ...BASE_ENV, ...env } });
    const cli = await counted(["consolidate.ts", ...argv], env);
    const words = boundWords(what);
    if (words) ok(cli.err.startsWith(words) && r.err.startsWith(words), `…refused for its bound, in the scanner's words (${JSON.stringify(cli.err.split("\n")[0].slice(0, 80))})`);
    const first = FIRST_REFUSAL[what];
    if (first) ok(cli.err.startsWith(first) && r.err.startsWith(first), `…refused first for ${JSON.stringify(first)}, on both doors: the order the numbers are read in (${JSON.stringify(cli.err.split("\n")[0].slice(0, 80))})`);
    const beside = besideWords.get(what);
    if (beside) ok(cli.err === `${beside}\n` && r.err === cli.err, `…refused in the words that name the flag and the place it would be dropped in, on both doors (${JSON.stringify(cli.err.split("\n")[0].slice(0, 90))})`);
    ok(r.code === 2 && cli.code === 2, `consolidate run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    ok(r.out === cli.out && r.err === cli.err && r.err !== "", `…in the CLI's words, the whole of both streams (${JSON.stringify(cli.err.trim().split("\n")[0].slice(0, 90))}${r.err === cli.err ? "" : ` — run() said ${JSON.stringify(r.err.slice(0, 90))}`})`);
    ok(r.seen === 0 && cli.seen === 0 && !(r.out + r.err + cli.out + cli.err).includes(MARK), `…before connecting, and without the password (${r.seen}, ${cli.seen})`);
  }
  // reviewProblem is pure and the rule itself: null for the combinations the CLI admits.
  ok(reviewProblem({}) === null && reviewProblem({ list: "stale" }) === null && reviewProblem({ accept: ID, direction: "older", force: true, note: "read both" }) === null && reviewProblem({ reject: ID, note: "  a note" }) === null && reviewProblem({ list: null, accept: null, note: null } as never) === null,
     "consolidate's reviewProblem admits what the CLI admits, null as absent");
  ok(reviewProblem({ accept: ID, note: "  settled by the pass: x" })?.includes("marker is the pass's own") === true, "…and refuses a note carrying the pass's marker after leading spaces");
  // SMD-2405: a decision combines with the reads (--list, --stale), which run after it; not with the pass's report.
  ok(reviewProblem({ accept: ID, list: "pending" }) === null && reviewProblem({ reject: ID, stale: 30 }) === null && reviewProblem({ status: true }) === null && reviewProblem({ dryRun: true, stale: 0 }) === null,
     "consolidate's reviewProblem admits a decision beside --list or --stale, and --status or --dry-run alone");
  ok(reviewProblem({ accept: ID, status: true, dryRun: true })?.startsWith("--dry-run writes nothing, and --accept writes a decision") === true && reviewProblem({ reject: ID, list: "all", status: true })?.startsWith("--status writes nothing, and --reject") === true,
     "…refuses the pass's report beside a decision first — before a listing beside it");
  // SMD-4446 PR 3b-3: a settled part's decision, on the read its reviewer made. Admitted: a part's id with the
  // status read, and for a decided status its time; a note, force on an accept, a listing beside it.
  const AT_READ = "2026-12-14T05:00:52.419Z";
  ok(reviewProblem({ acceptPart: ID, was: "pending" }) === null && reviewProblem({ rejectPart: ID, was: "stale", note: "not so" }) === null
      && reviewProblem({ acceptPart: ID, was: "rejected", wasAt: AT_READ, force: true, note: "read both" }) === null && reviewProblem({ rejectPart: ID, was: "accepted", wasAt: "2026-12-14 05:00:52.419+00" }) === null
      && reviewProblem({ acceptPart: ID, was: "pending", parts: "accepted" }) === null && reviewProblem({ acceptPart: ID, was: "pending", note: "settled by the pass: a part's note takes it" }) === null
      && reviewProblem({ acceptPart: null, rejectPart: null, was: null, wasAt: null } as never) === null
      && reviewProblem({ acceptPart: ID, was: "pending", retryFailed: false, limit: undefined, follow: undefined, dump: undefined }) === null
      && reviewProblem({ accept: ID, limit: 5, follow: 15, retryFailed: true }) === null,
     "consolidate's reviewProblem admits a part's decision on its read: the status, and with a decided one its time; a note, the pass's marker in it too, force on an accept, a listing beside it; null as absent; the pass's flags absent beside a part's decision, and present beside a proposal's (SMD-5308's to refuse)");
  // Refused, each in its own words: an id that is none, two decisions, no read, a read that is no status, a decided
  // read with no time, a time with an undecided read or one that is no time, the read with no part's decision, the
  // pass's report beside it, and force or a direction that is a proposal's.
  const refusals: [Record<string, unknown>, string][] = [
    [{ acceptPart: "not-a-uuid", was: "pending" }, "--accept-part needs a part id (a UUID from --parts or the list_settled_parts tool)."],
    [{ rejectPart: "not-a-uuid", was: "pending" }, "--reject-part needs a part id (a UUID from --parts or the list_settled_parts tool)."],
    [{ acceptPart: ID, rejectPart: ID, was: "pending" }, "--accept, --reject, --accept-part and --reject-part are one decision each; pass one."],
    [{ accept: ID, rejectPart: ID, was: "pending" }, "--accept, --reject, --accept-part and --reject-part are one decision each; pass one."],
    [{ acceptPart: ID }, "--accept-part takes --was <status>: the part's status as --parts showed it (pending, accepted, rejected, stale). The decision is refused if the part's is another by then."],
    [{ rejectPart: ID }, "--reject-part takes --was <status>: the part's status as --parts showed it (pending, accepted, rejected, stale). The decision is refused if the part's is another by then."],
    [{ acceptPart: ID, was: "open" }, "--was takes a part's status: pending, accepted, rejected or stale."],
    [{ rejectPart: ID, was: "accepted" }, "--was accepted takes --was-at <time>: the part's `decided at:` time as --parts accepted printed it. The decision is refused if the part was decided again since."],
    [{ acceptPart: ID, was: "rejected" }, "--was rejected takes --was-at <time>: the part's `decided at:` time as --parts rejected printed it. The decision is refused if the part was decided again since."],
    [{ acceptPart: ID, was: "pending", wasAt: AT_READ }, "--was-at goes with --was accepted or rejected: a pending part has no decision."],
    [{ rejectPart: ID, was: "stale", wasAt: AT_READ }, "--was-at goes with --was accepted or rejected: a stale part has no decision."],
    [{ rejectPart: ID, was: "accepted", wasAt: "yesterday" }, "--was-at takes an ISO-8601 time with its zone, as --parts prints a part's `decided at:` (2026-01-01T12:00:00.000Z)."],
    [{ was: "pending" }, "--was goes with --accept-part or --reject-part: it is the part's read the decision is made on."],
    [{ wasAt: AT_READ }, "--was-at goes with --accept-part or --reject-part: it is the part's read the decision is made on."],
    [{ accept: ID, was: "pending" }, "--was goes with --accept-part or --reject-part: it is the part's read the decision is made on."],
    [{ acceptPart: ID, was: "pending", dryRun: true }, "--dry-run writes nothing, and --accept-part writes a decision; pass one (--parts shows the part without deciding it)."],
    [{ rejectPart: ID, was: "pending", status: true }, "--status writes nothing, and --reject-part writes a decision; pass one (--parts shows the part without deciding it)."],
    // Review pass 1: --force beside a part's reject is answered in the part's words, and the pass's own flags
    // beside a part's decision are refused where they were dropped without a word.
    [{ rejectPart: ID, was: "pending", force: true }, "--force goes with --accept-part: it accepts a settled part whose thought was edited since the part was judged, or one the accept refuses for who wrote the thought that shows it settled (a capture-only key's text, or of lower trust); a reject has no check to waive."],
    [{ reject: ID, force: true }, "--force goes with --accept: it accepts a proposal whose thought was edited after it was judged, pending or stale, one standing on a lineage pair (070), or one flagged WRITER (094). With --accept-part it accepts a settled part whose thought was edited since the part was judged, or one the accept refuses for who wrote the thought that shows it settled (a capture-only key's text, or of lower trust)."],
    [{ acceptPart: ID, was: "pending", limit: 5 }, "--limit goes with a run of the pass, and --accept-part takes the pass's place, so --limit would be dropped without a word; pass one."],
    [{ rejectPart: ID, was: "pending", follow: 15 }, "--follow goes with a run of the pass, and --reject-part takes the pass's place, so --follow would be dropped without a word; pass one."],
    [{ acceptPart: ID, was: "pending", retryFailed: true }, "--retry-failed goes with a run of the pass, and --accept-part takes the pass's place, so --retry-failed would be dropped without a word; pass one."],
    [{ rejectPart: ID, was: "stale", dump: "/tmp/pairs.jsonl" }, "--dump goes with a run of the pass, and --reject-part takes the pass's place, so --dump would be dropped without a word; pass one."],
    [{ acceptPart: ID, was: "pending", limit: 5, parts: "pending" }, "--limit goes with a run of the pass, and --accept-part takes the pass's place, so --limit would be dropped without a word; pass one."],
    [{ acceptPart: ID, was: "pending", direction: "newer" }, "--direction takes newer or older, and only with --accept."],
    [{ note: "alone" }, "--note goes with --accept, --reject, --accept-part or --reject-part: it is recorded with the decision."],
  ];
  const wrong = refusals.filter(([o, said]) => reviewProblem(o as never) !== said).map(([o]) => `${JSON.stringify(o)} → ${reviewProblem(o as never)}`);
  ok(wrong.length === 0, `…and refuses, each in its own words: an id that is none, a second decision, no read or one that is no status, a decided read with no time, a time with an undecided read or that is no time, the read with no part's decision, the pass's report beside one, and force or a direction that is not its own (${refusals.length} cases${wrong.length ? `; ${wrong.join(" | ").slice(0, 400)}` : ""})`);
  // SMD-4446 PR 4: --rejudge, a request and no decision. Alone, or beside a listing or --stale, it is taken. An id
  // that is none, a decision beside it, the pass's report, one of the pass's own flags, a note, a part's read, force
  // and a direction are refused, each in its own words: the first four kinds by its own rules, the rest by the rules
  // they had.
  ok(reviewProblem({ rejudge: ID }) === null && reviewProblem({ rejudge: ID, list: "stale" }) === null && reviewProblem({ rejudge: ID, stale: 30 }) === null
      && reviewProblem({ rejudge: null, limit: 5, status: true } as never) === null && reviewProblem({ rejudge: ID, limit: undefined, follow: undefined, retryFailed: false, dump: undefined }) === null,
     "consolidate's reviewProblem admits --rejudge alone and beside a listing or --stale; null is none, and the pass's flags absent are no problem");
  const REJUDGE_ASKS = "--rejudge asks the pass to judge a pending proposal's pair again, and";
  const rejudgeRefusals: [Record<string, unknown>, string][] = [
    [{ rejudge: "not-a-uuid" }, "--rejudge needs a proposal id (a UUID from --list or the list_supersession_proposals tool)."],
    [{ rejudge: ID, accept: ID }, `${REJUDGE_ASKS} --accept writes a decision; pass one.`],
    [{ rejudge: ID, reject: ID }, `${REJUDGE_ASKS} --reject writes a decision; pass one.`],
    [{ rejudge: ID, acceptPart: ID, was: "pending" }, `${REJUDGE_ASKS} --accept-part writes a decision; pass one.`],
    [{ rejudge: ID, rejectPart: ID, was: "pending" }, `${REJUDGE_ASKS} --reject-part writes a decision; pass one.`],
    [{ rejudge: ID, dryRun: true }, "--dry-run writes nothing, and --rejudge sets a proposal stale; pass one (--list shows the proposal without moving it)."],
    [{ rejudge: ID, status: true, list: "stale" }, "--status writes nothing, and --rejudge sets a proposal stale; pass one (--list shows the proposal without moving it)."],
    [{ rejudge: ID, limit: 5 }, "--limit goes with a run of the pass, and --rejudge takes the pass's place, so --limit would be dropped without a word; pass one (the next run judges the pair)."],
    [{ rejudge: ID, follow: 15 }, "--follow goes with a run of the pass, and --rejudge takes the pass's place, so --follow would be dropped without a word; pass one (the next run judges the pair)."],
    [{ rejudge: ID, retryFailed: true }, "--retry-failed goes with a run of the pass, and --rejudge takes the pass's place, so --retry-failed would be dropped without a word; pass one (the next run judges the pair)."],
    [{ rejudge: ID, dump: "/tmp/pairs.jsonl", list: "stale" }, "--dump goes with a run of the pass, and --rejudge takes the pass's place, so --dump would be dropped without a word; pass one (the next run judges the pair)."],
    [{ rejudge: ID, note: "why" }, "--note goes with --accept, --reject, --accept-part or --reject-part: it is recorded with the decision."],
    [{ rejudge: ID, direction: "newer" }, "--direction takes newer or older, and only with --accept."],
    [{ rejudge: ID, was: "pending" }, "--was goes with --accept-part or --reject-part: it is the part's read the decision is made on."],
  ];
  const rejudgeWrong = rejudgeRefusals.filter(([o, said]) => reviewProblem(o as never) !== said).map(([o]) => `${JSON.stringify(o)} → ${reviewProblem(o as never)}`);
  ok(rejudgeWrong.length === 0 && reviewProblem({ rejudge: ID, force: true })?.startsWith("--force goes with --accept: it accepts a proposal") === true,
     `…and refuses, each in its own words: an id that is none, a decision of either kind beside it, the pass's report, each of the pass's own flags, a note, a direction, a part's read, and force (${rejudgeRefusals.length} refusals; wrong: ${rejudgeWrong.join(" | ") || "none"})`);
  // SMD-4446 PR 3a-2, review pass 4: --list takes each of a proposal's statuses, from the store's one list of them,
  // and its own three; its refusal names every word it takes. (The words were typed in the flag's hint, its list and
  // its refusal: a status added to the store's list was taken by the tool and refused here.)
  const { PROPOSAL_STATUS_WORDS: A_PROPOSALS_STATUSES } = await import("../server-portable/store.ts");
  const LIST_REFUSAL = reviewProblem({ list: "no such word" }) ?? "";
  ok(A_PROPOSALS_STATUSES.length === 4 && [...A_PROPOSALS_STATUSES, "lineage", "all", "relations"].every((w) => reviewProblem({ list: w }) === null && new RegExp(`[ ,]${w}[ ,]`).test(LIST_REFUSAL))
      && LIST_REFUSAL === "--list takes pending, accepted, rejected, stale, lineage, all or relations (or nothing, for pending).",
     "consolidate's reviewProblem admits --list with each status of the store's one list and with lineage, all and relations, and its refusal names each of them");
  // SMD-4446 PR 3a: --parts is a listing of its own, with --key and a cursor of its own.
  const { partsCursor, PART_SELECTION_WORDS, PROPOSAL_SELECTION_WORDS, proposalCursor: aProposalsCursor } = await import("../server-portable/core/list-cursor.ts");
  const PCUR = partsCursor({ list: "parts", status: "pending", judgeKey: null }, "2026-11-27 00:00:00.5+00", ID);
  ok(PART_SELECTION_WORDS.every((w) => reviewProblem({ parts: w }) === null) && reviewProblem({ parts: "pending" }) === null && reviewProblem({ parts: "all", key: "consolidate:a+b@p4d6" }) === null && reviewProblem({ parts: "pending", after: PCUR }) === null && reviewProblem({ parts: "stale", accept: ID }) === null,
     "consolidate's reviewProblem admits --parts alone, with each word of the one list a parts selection takes, with --key, with a --parts page's own cursor, and beside a decision");
  ok(reviewProblem({ parts: "lineage" })?.startsWith("--parts takes pending, accepted, rejected, stale or all") === true
      && reviewProblem({ parts: "pending", list: "pending" })?.startsWith("--list and --parts are one listing each") === true
      && reviewProblem({ key: "consolidate:a@p4" })?.startsWith("--key goes with --list or --parts") === true,
     "…refuses a word that is no status of a part, --list beside --parts, and --key with neither");
  ok(reviewProblem({ parts: "pending", after: aProposalsCursor({ status: "pending", lineage: null, judgeKey: null }, "0.90", "2026-11-27 00:00:00+00", ID) })?.startsWith("--after takes the cursor a --parts page printed") === true
      && reviewProblem({ list: "pending", after: PCUR })?.startsWith("--after takes the cursor a --list page printed") === true
      && reviewProblem({ parts: "accepted", after: PCUR })?.startsWith("--after's cursor was made for --parts pending:") === true
      && reviewProblem({ parts: "pending", key: "consolidate:a@p4", after: PCUR })?.startsWith("--after's cursor was made for --parts pending:") === true
      && reviewProblem({ after: PCUR })?.startsWith(`--after goes with --list <${PROPOSAL_SELECTION_WORDS.join("|")}> or --parts`) === true && PROPOSAL_SELECTION_WORDS.join("|") === "pending|accepted|rejected|stale|all",
     "…refuses a --list page's cursor beside --parts and a --parts page's beside --list, a cursor made under another status or key by the flags it was made for, and --after with no listing");
  ok(reviewProblem({ parts: "pending", status: true })?.startsWith("--status reports on the pass, and --parts takes the pass's place") === true
      && reviewProblem({ parts: "pending", limit: 3 })?.startsWith("--limit is the pass's thought cap and goes with a run; --parts prints") === true,
     "…and the pass's report or its thought cap beside --parts");
  // SMD-4611: the rest of a run's flags beside --list, --parts and --stale, each refused by its name and the place's,
  // and --limit beside --stale; --limit beside a listing keeps its own words, and comes first.
  const besideWrong = [...RUN_FLAGS.flatMap(([flag, o]) => PLACES.map(([place, po]) => [flag, place, reviewProblem({ ...po, ...o } as never)] as const)), ["--limit", "--stale", reviewProblem({ stale: 30, limit: 5 })] as const]
    .filter(([flag, place, said]) => said !== BESIDE(flag, place)).map(([flag, place, said]) => `${flag} beside ${place} → ${said}`);
  ok(besideWrong.length === 0 && reviewProblem({ list: "pending", limit: 5, follow: 15 })?.startsWith("--limit is the pass's thought cap") === true && reviewProblem({ parts: "all", limit: 5, k: 5 })?.startsWith("--limit is the pass's thought cap") === true,
     `consolidate's reviewProblem refuses each of a run's flags beside --list, --parts and --stale, naming the flag and the place (${RUN_FLAGS.length * PLACES.length + 1} cases; wrong: ${besideWrong.join(" | ").slice(0, 400) || "none"})`);
  // Admitted: a listing or --stale with none of them, or each absent, null or false; --workers, which every run reads
  // (the pool, and a caller's client held to workers + 1); --stale 0, which is none; the flags with no review; and
  // --min-sim beside --rejudge, which reads it (the candidate rule's floor), with a listing or --stale beside it.
  const NONE = { follow: undefined, retryFailed: false, dump: undefined, workers: undefined, batch: undefined, ttl: undefined, heartbeat: undefined, timeout: undefined, k: undefined, minSim: undefined, minConfidence: undefined, limit: undefined };
  const NULLS = { follow: null, retryFailed: null, dump: null, workers: null, batch: null, ttl: null, heartbeat: null, timeout: null, k: null, minSim: null, minConfidence: null, limit: null };
  ok(PLACES.every(([, po]) => reviewProblem(po as never) === null && reviewProblem({ ...po, ...NONE } as never) === null && reviewProblem({ ...po, ...NULLS } as never) === null && reviewProblem({ ...po, workers: 3 } as never) === null)
      && reviewProblem({ stale: 0, follow: 15, retryFailed: true, k: 5, workers: 3 }) === null && reviewProblem({ follow: 15, retryFailed: true, dump: "v.jsonl", workers: 3, batch: 2, ttl: 1200, heartbeat: 60, timeout: 30, k: 5, minSim: 0.5, minConfidence: 0.5, limit: 5 }) === null
      && reviewProblem({ rejudge: ID, list: "stale", minSim: 0.5 }) === null && reviewProblem({ rejudge: ID, stale: 30, minSim: 0.5 }) === null
      && reviewProblem({ rejudge: ID, list: "stale", k: 5 }) === BESIDE("--k", "--list") && reviewProblem({ accept: ID, parts: "pending", minSim: 0.5 }) === BESIDE("--min-sim", "--parts"),
     "…and admits a listing or --stale with none of them, or each absent, null or false, with --workers, --stale 0, the flags with no review, and --min-sim beside --rejudge, which reads it; not another of them there, nor --min-sim beside a decision");
  // A caller's client: the narrow one, the handles, a keyed run or decision without a URL; never closed.
  let closed = false;
  const stub = (extra: Record<string, unknown> = {}) => Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 3 }, close: async () => { closed = true; }, unsafe: () => { throw new Error("stub queried"); } }, extra);
  const narrow = await inProcess({ sql: stub({ options: { max: 2 } }) });
  ok(narrow.code === 2 && /needs a client of at least 3 connections for 2 worker\(s\)/.test(narrow.err), `consolidate run() refuses a client narrower than its workers and a spare (exit ${narrow.code})`);
  const reserved = await inProcess({ sql: stub({ release: () => {} }), url: AT });
  const tx = await inProcess({ sql: stub({ savepoint: async () => {} }), url: AT });
  ok([reserved, tx].every((r) => r.code === 2 && /needs a pool, not a reserved connection or a transaction's handle/.test(r.err)), "…refuses a reserved connection and a transaction's handle");
  const keyedRun = await inProcess({ sql: stub(), env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  const keyedDecision = await inProcess({ sql: stub(), accept: ID, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  const keyedList = await run({ sql: stub(), list: "pending", env: { ...BASE_ENV, OB1_WORKER_KEY: "k" }, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok([keyedRun, keyedDecision].every((r) => r.code === 2 && /resolves OB1_WORKER_KEY on a connection of its own/.test(r.err)) && keyedList === "stub queried",
     `…refuses a worker key beside a client without a URL for a run and a decision, not for a listing, which resolves nothing (list: ${keyedList.slice(0, 30)})`);
  const early = await inProcess({ url: AT, signal: AbortSignal.abort() });
  ok(early.code === 130 && /stopped before the pass began/.test(early.err) && early.seen === 0, `consolidate run() with a signal already aborted returns 130 before connecting (exit ${early.code})`);
  const reviewAborted = await run({ sql: stub(), list: "pending", signal: AbortSignal.abort(), writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok(reviewAborted === "stub queried", `…and a listing under an aborted signal reads on — it only reads (${reviewAborted.slice(0, 30)})`);
  // Review pass 1: --parts only reads, as --list does, by the one rule run()'s start and its body both read. Its
  // start had not named --parts: a worker key beside a caller's client was refused, an aborted signal stopped it,
  // and `check` beside it was taken.
  const { takesThePassPlace } = await import("./consolidate.ts");
  const reads = (o: Record<string, unknown>) => run({ sql: stub(), writer: capture(), ...o } as never).then((c) => String(c), (e: Error) => e.message);
  const keyedParts = await reads({ parts: "pending", env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } }), partsAborted = await reads({ parts: "pending", signal: AbortSignal.abort() });
  ok(keyedParts === "stub queried" && partsAborted === "stub queried",
     `consolidate run() takes --parts as a listing: beside a worker key and a client without a URL it resolves nothing and reads, and under an aborted signal it reads on (${keyedParts.slice(0, 30)}; ${partsAborted.slice(0, 30)})`);
  // SMD-4446 PR 4, review pass 2: a --rejudge request resolves no key, so a caller's client with no URL beside a
  // worker key is not refused for it, where a decision, which is audited under the key, is.
  const keyedRequest = await reads({ rejudge: ID, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  ok(keyedRequest === "stub queried" && keyedDecision.code === 2,
     `consolidate run() takes a --rejudge request beside a worker key and a client without a URL, and reads on, where a decision there is refused (${keyedRequest.slice(0, 30)}; a decision: exit ${keyedDecision.code})`);
  // A run that is not refused goes on to connect, to nothing: said as a row that fails, not as the suite's end.
  const checked = (o: Record<string, unknown>) => inProcess({ url: AT, check: true, follow: 60, ...o }).then((r) => r, (e: Error) => ({ code: -1, out: "", err: `threw: ${e.message}`, seen: -1 }));
  // SMD-4611: `follow` beside a listing is refused first, as a run's flag the listing would drop; without it, check is.
  const checkedParts = await checked({ parts: "pending" }), checkedList = await checked({ list: "pending" });
  const checkedPartsAlone = await checked({ parts: "pending", follow: undefined }), checkedListAlone = await checked({ list: "pending", follow: undefined });
  ok([checkedParts, checkedList].every((r) => r.code === 2 && /^--follow goes with a run of the pass, and --(parts|list) takes the pass's place/.test(r.err) && r.seen === 0)
      && [checkedPartsAlone, checkedListAlone].every((r) => r.code === 2 && /check is a follower run's start/.test(r.err) && r.seen === 0),
     `…and refuses check beside --parts as beside --list, before connecting: with follow, for follow first (exit ${checkedParts.code}, ${checkedList.code}, ${checkedPartsAlone.code}, ${checkedListAlone.code}; ${checkedParts.seen + checkedList.seen + checkedPartsAlone.seen + checkedListAlone.seen} connection(s))`);
  ok(takesThePassPlace({ parts: "pending" }, 0) && takesThePassPlace({ list: "all" }, 0) && takesThePassPlace({ accept: ID }, 0) && takesThePassPlace({ reject: ID }, 0) && takesThePassPlace({}, 1)
      && takesThePassPlace({ acceptPart: ID }, 0) && takesThePassPlace({ rejectPart: ID }, 0) && takesThePassPlace({ rejudge: ID }, 0) && !takesThePassPlace({ rejudge: null } as never, 0)
      && !takesThePassPlace({}, 0) && !takesThePassPlace({ parts: null, list: null, accept: null, reject: null, acceptPart: null, rejectPart: null } as never, 0),
     "…by one rule: a listing of either kind, a decision, a --rejudge request or --stale takes the pass's place, and none of them given, or each null, does not");
  // A null after is none, as every other option reads null: each listing reads on to its query.
  const nullAfterParts = await reads({ parts: "pending", after: null }), nullAfterList = await reads({ list: "pending", after: null });
  ok(nullAfterParts === "stub queried" && nullAfterList === "stub queried", `…and reads a null after as none, for --parts and for --list (${nullAfterParts.slice(0, 40)}; ${nullAfterList.slice(0, 40)})`);
  // SMD-4611, review pass 1: --workers is read beside a listing and --stale too — a caller's client is held to workers
  // and a spare — so it is admitted there: a caller with a client of max 2 lists by passing one worker.
  const narrowListings: string[] = [];
  for (const [, po] of PLACES) narrowListings.push(await reads({ ...po, sql: stub({ options: { max: 2 } }), workers: 1 }));
  ok(narrowListings.every((r) => r === "stub queried"), `consolidate run() takes --list, --parts and --stale beside workers: 1 on a client of max 2, and reads on (${narrowListings.map((r) => r.slice(0, 40)).join("; ")})`);
  // A decision writes: an aborted signal stops it before anything opens, as it stops a run (review pass 1).
  const decisionAborted = await inProcess({ url: AT, accept: ID, signal: AbortSignal.abort() });
  ok(decisionAborted.code === 130 && decisionAborted.err === "\n  stopped before the decision was written: the caller's signal was aborted\n" && decisionAborted.seen === 0, `…while a decision under an aborted signal returns 130 before connecting, in words that name no pass (exit ${decisionAborted.code}, ${decisionAborted.seen} connection(s))`);
  // SMD-4446 PR 4: a --rejudge request writes too, and stops the same way, in words that name a request.
  const requestAborted = await inProcess({ url: AT, rejudge: ID, signal: AbortSignal.abort() });
  ok(requestAborted.code === 130 && requestAborted.err === "\n  stopped before the request was written: the caller's signal was aborted\n" && requestAborted.seen === 0, `…and a --rejudge request under an aborted signal returns 130 before connecting, in words that name a request and no decision (exit ${requestAborted.code}, ${requestAborted.seen} connection(s))`);
  // …beside --dry-run, refused before the signal is read: a decision beside the pass's report is a usage error (SMD-2405; before it, the decision wrote whatever else was asked).
  const dryDecision = await inProcess({ url: AT, reject: ID, dryRun: true, signal: AbortSignal.abort() });
  ok(dryDecision.code === 2 && /^--dry-run writes nothing, and --reject writes a decision/.test(dryDecision.err) && dryDecision.seen === 0, `…and a decision beside --dry-run is refused before connecting, whatever the signal (exit ${dryDecision.code}, ${dryDecision.seen} connection(s))`);
  ok(!closed, "…and never closes the caller's client");
}

// ---------------------------------------------------------------------------
// reembed.ts: run() refuses in the CLI's words, before connecting; its modes'
// rule is a pure function the CLI and run() share; its model is the env's.
// ---------------------------------------------------------------------------
{
  const { run, modeProblem } = await import("./reembed.ts");
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ env: BASE_ENV, ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };
  const ID = "00000000-0000-0000-0000-000000000001";
  const LOCAL = { OB1_LLM_LOCAL: "1" };
  const BADDIM = { OB1_EMBEDDING_DIM: "99999" };
  const cases: [string, Record<string, unknown>, string[], Record<string, string>][] = [
    ["no URL", {}, [], {}],
    ["an unparseable URL", { url: `postgres://u:${MARK}/x@127.0.0.1:1/x` }, ["--url", `postgres://u:${MARK}/x@127.0.0.1:1/x`], {}],
    ["a URL the readers split (?database=)", { url: `${AT}?database=other` }, ["--url", `${AT}?database=other`], {}],
    ["--workers 0", { url: AT, workers: 0 }, ["--url", AT, "--workers", "0"], {}],
    ["--batch 1.5", { url: AT, batch: 1.5 }, ["--url", AT, "--batch", "1.5"], {}],
    // --ttl and --heartbeat are read after the configuration, as the script read them:
    // the configuration's own refusal comes first, the banner after.
    ["--ttl not a number (the CLI hands run() NaN)", { url: AT, ttl: NaN }, ["--url", AT, "--ttl", "abc"], LOCAL],
    ["--heartbeat past 2^53", { url: AT, heartbeat: 2 ** 60 }, ["--url", AT, "--heartbeat", String(2 ** 60)], LOCAL],
    // A --job key without the reembed: prefix is refused before the configuration and --ttl (SMD-1311; until it, a note).
    ["a bare --job key, refused before --ttl 0", { url: AT, job: "bare", ttl: 0 }, ["--url", AT, "--job", "bare", "--ttl", "0"], LOCAL],
    ["a configuration refused, before --ttl", { url: AT, ttl: NaN }, ["--url", AT, "--ttl", "abc"], BADDIM],
    ["two modes", { url: AT, status: true, retire: "reembed:x@1024" }, ["--url", AT, "--status", "--retire", "reembed:x@1024"], {}],
    ["--accept-failed with --retry-failed", { url: AT, acceptFailed: [], retryFailed: true }, ["--url", AT, "--accept-failed", "--retry-failed"], {}],
    ["--retire with --switch-model", { url: AT, retire: "reembed:x@1024", switchModel: true }, ["--url", AT, "--retire", "reembed:x@1024", "--switch-model"], {}],
    ["--all alone", { url: AT, all: true }, ["--url", AT, "--all"], {}],
    // The bounds the CLI never had (SMD-2304 PR 5): claim_thoughts' int and Bun's pool max — read before the modes' rule.
    ["--batch past claim_thoughts' int", { url: AT, batch: 2147483648 }, ["--url", AT, "--batch", "2147483648"], {}],
    ["--workers past the pool's max", { url: AT, workers: 2147483648 }, ["--url", AT, "--workers", "2147483648"], {}],
    ["--batch past its bound and two modes", { url: AT, batch: 2147483648, status: true, retire: "k" }, ["--url", AT, "--batch", "2147483648", "--status", "--retire", "k"], {}],
    // Every number before the modes, the modes before the configuration, as the script judged them.
    ["--workers 0 and two modes", { url: AT, workers: 0, status: true, acceptFailed: [ID] }, ["--url", AT, "--workers", "0", "--status", "--accept-failed", ID], {}],
    ["two modes and a configuration refused", { url: AT, status: true, retire: "k" }, ["--url", AT, "--status", "--retire", "k"], BADDIM],
    // Refused before the client opens, as main refused it: a URL Bun's client rejects meets the modes' rule first.
    ["two modes beside a URL Bun's client rejects", { url: `${AT}?sslmode=bogus`, status: true, retire: "k" }, ["--url", `${AT}?sslmode=bogus`, "--status", "--retire", "k"], {}],
    // The banner on stdout, then the blanket gate (SMD-1903): the default policy with nothing declared local.
    ["an egress policy that refuses every row", { url: AT }, ["--url", AT], {}],
    // A blank value the scanner refuses, before the URL, refused by run() in its words (review pass 1: run() pooled under the key '').
    ["--job blank", { job: "" }, ["--job", ""], {}],
    ["--retire blank", { url: AT, retire: "  " }, ["--url", AT, "--retire", "  "], {}],
    ["a blank --accept-failed id", { url: AT, acceptFailed: ["", ID] }, ["--url", AT, "--accept-failed", "", ID], {}],
    // …under a model named in the environment run() is given: its key and banner name it, as the CLI's do.
    ["the gate's refusal under OB1_EMBEDDING_MODEL from env", { url: AT }, ["--url", AT], { OB1_EMBEDDING_MODEL: "  env-model ", OB1_EMBEDDING_DIM: "768" }],
    // --follow (SMD-2679): its number, and the modes a follower does not combine with.
    ["--follow 0", { url: AT, follow: 0 }, ["--url", AT, "--follow", "0"], {}],
    ["--follow with --switch-model", { url: AT, follow: 5, switchModel: true }, ["--url", AT, "--follow", "5", "--switch-model"], {}],
    ["a bare --follow with --retire", { url: AT, follow: 15, retire: "reembed:x@1024" }, ["--url", AT, "--follow", "--retire", "reembed:x@1024"], {}],
    ["--follow with --accept-failed", { url: AT, follow: 5, acceptFailed: [ID] }, ["--url", AT, "--follow", "5", "--accept-failed", ID], {}],
  ];
  // Every bound case is checked for its refusal words: counted, so one renamed past BOUND_WORDS' patterns is seen (review pass 2).
  const boundCases = cases.filter(([w]) => boundWords(w) !== undefined).length;
  ok(boundCases === 3, `reembed's bound cases all meet BOUND_WORDS (${boundCases} of 3)`);
  for (const [what, opts, argv, env] of cases) {
    const r = await inProcess({ ...opts, env: { ...BASE_ENV, ...env } });
    const cli = await counted(["reembed.ts", ...argv], env);
    const words = boundWords(what);
    if (words) ok(cli.err.startsWith(words) && r.err.startsWith(words), `…refused for its bound, in the scanner's words (${JSON.stringify(cli.err.split("\n")[0].slice(0, 80))})`);
    ok(r.code === 2 && cli.code === 2, `reembed run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    ok(r.out === cli.out && r.err === cli.err && r.err !== "", `…in the CLI's words, the whole of both streams (${JSON.stringify(cli.err.trim().split("\n")[0].slice(0, 90))}${r.err === cli.err ? "" : ` — run() said ${JSON.stringify(r.err.slice(0, 90))}`})`);
    ok(r.seen === 0 && cli.seen === 0 && !(r.out + r.err + cli.out + cli.err).includes(MARK), `…before connecting, and without the password (${r.seen}, ${cli.seen})`);
  }
  // SMD-1311: a --job key without the reembed: prefix is refused in every mode, in --retire's shape, exit 2, before
  // connecting — so nothing is written — by run() and the CLI alike. The key's refusal comes after the modes' rule.
  const BARE_REFUSAL = "\n  Refusing --job other:key: its key does not start with reembed:, so it is another tool's pass, not this one's. Nothing was written.\n";
  const bareModes: [string, Record<string, unknown>, string[]][] = [
    ["a plain run", {}, []],
    ["--retry-fallbacks", { retryFallbacks: true }, ["--retry-fallbacks"]],
    ["--retry-failed", { retryFailed: true }, ["--retry-failed"]],
    ["--accept-failed <id>", { acceptFailed: [ID] }, ["--accept-failed", ID]],
    ["--accept-failed --all", { acceptFailed: [], all: true }, ["--accept-failed", "--all"]],
    ["--switch-model", { switchModel: true }, ["--switch-model"]],
    ["--retire", { retire: "reembed:x@1024" }, ["--retire", "reembed:x@1024"]],
    ["--status", { status: true }, ["--status"]],
    ["--dry-run", { dryRun: true }, ["--dry-run"]],
    ["--follow", { follow: 5 }, ["--follow", "5"]],
  ];
  for (const [mode, opts, argv] of bareModes) {
    const r = await inProcess({ url: AT, job: "other:key", ...opts, env: { ...BASE_ENV, ...LOCAL } });
    const cli = await counted(["reembed.ts", "--url", AT, "--job", "other:key", ...argv], LOCAL);
    ok(r.code === 2 && cli.code === 2 && r.err === BARE_REFUSAL && cli.err === BARE_REFUSAL && r.out === "" && cli.out === "" && r.seen === 0 && cli.seen === 0,
       `reembed --job other:key with ${mode}: refused, exit 2, in --retire's shape and nothing else, before connecting (${r.code}, ${cli.code}; ${JSON.stringify(cli.err.trim().slice(0, 90))}; ${r.seen + cli.seen} connection(s))`);
  }
  ok((await inProcess({ url: AT, job: "other:key", acceptFailed: [ID], retryFailed: true })).err.includes("--accept-failed and --retry-failed do not combine"),
     "…the modes' rule said first, where the command breaks both");
  // modeProblem is pure and the rule itself: null for what the CLI admits, null as absent.
  ok(modeProblem({}) === null && modeProblem({ status: true }) === null && modeProblem({ acceptFailed: [], all: true }) === null && modeProblem({ retire: "k" }) === null && modeProblem({ switchModel: true, retryFailed: true, retryFallbacks: true }) === null && modeProblem({ acceptFailed: null, retire: null, all: null } as never) === null,
     "reembed's modeProblem admits what the CLI admits, null as absent");
  ok(modeProblem({ status: true, retryFallbacks: true }) === null && modeProblem({ acceptFailed: [ID], retryFallbacks: true })?.includes("--accept-failed and --retry-fallbacks do not combine") === true,
     "…--status beside a run flag (the script admitted it), not --accept-failed beside one");
  ok(modeProblem({ follow: 5 }) === null && modeProblem({ follow: 5, retryFailed: true, status: true }) === null && modeProblem({ follow: 0, switchModel: true }) === null
      && modeProblem({ follow: 5, switchModel: true })?.includes("--follow and --switch-model do not combine — a follower never switches the model") === true,
     "…--follow beside a run's own flags and --status, never beside --switch-model (SMD-2679); a --follow of 0 is no follower");
  // The follower's own options, which the CLI does not take (SMD-2679): the
  // check needs follow and no read-only mode; session needs a client of its own.
  const heardStart: unknown[] = [];
  const checkAlone = await inProcess({ url: AT, check: true, onStart: (r: unknown) => heardStart.push(r) });
  const checkStatus = await inProcess({ url: AT, check: true, follow: 5, status: true });
  ok(checkAlone.code === 2 && checkStatus.code === 2 && /check is a follower's start — pass follow beside it, and no --status or --dry-run/.test(checkAlone.err + checkStatus.err) && JSON.stringify(heardStart) === JSON.stringify([{ ok: false, refused: "usage" }]) && checkAlone.seen + checkStatus.seen === 0,
     `reembed run() refuses check without follow, or beside --status, as the start's usage, before connecting (exit ${checkAlone.code}, ${checkStatus.code}; heard ${JSON.stringify(heardStart)})`);
  // A caller's client: the narrow one and the handles refused; never closed.
  let closed = false;
  const stub = (extra: Record<string, unknown> = {}) => Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 3 }, close: async () => { closed = true; }, unsafe: () => { throw new Error("stub queried"); } }, extra);
  const narrow = await inProcess({ sql: stub({ options: { max: 2 } }) });
  ok(narrow.code === 2 && /needs a client of at least 3 connections for 2 worker\(s\)/.test(narrow.err), `reembed run() refuses a client narrower than its workers and a spare (exit ${narrow.code})`);
  const reserved = await inProcess({ sql: stub({ release: () => {} }) });
  const tx = await inProcess({ sql: stub({ savepoint: async () => {} }) });
  ok([reserved, tx].every((r) => r.code === 2 && /needs a pool, not a reserved connection or a transaction's handle/.test(r.err)), "…refuses a reserved connection and a transaction's handle");
  const sessionBeside = await inProcess({ sql: stub(), session: { statement_timeout: "7s" } });
  ok(sessionBeside.code === 2 && /applies session settings to a client of its own: pass url without sql, or no session/.test(sessionBeside.err), `…refuses session beside a caller's client, which it would not reach (exit ${sessionBeside.code})`);
  const beside = await inProcess({ sql: stub(), url: "mysql://h/x" });
  ok(beside.code === 2 && beside.err === `${UNPARSEABLE_DATABASE_URL}\n`, `…and a bad URL beside a caller's client (exit ${beside.code})`);
  // Nothing needs a URL beside the client: reembed resolves no worker key.
  const noUrlBeside = await run({ sql: stub(), dryRun: true, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" }, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok(noUrlBeside === "stub queried", `…and a client alone is enough, a worker key set or not (${noUrlBeside.slice(0, 30)})`);
  // …for a run that writes too, where the other passes refuse the key (SMD-4727: passRun's workerKey; a dry run resolves no key in any pass).
  // It passes the start and meets the egress gate, as extract's run past its start does.
  const keyedRun = await inProcess({ sql: stub(), env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  ok(keyedRun.code === 2 && /Nothing would be re-embedded/.test(keyedRun.err) && !/OB1_WORKER_KEY/.test(keyedRun.err),
     `…and for a run that writes, a worker key set: past the start, to the egress gate (exit ${keyedRun.code}: ${JSON.stringify(keyedRun.err.trim().slice(0, 60))})`);
  // A signal aborted before the call: a run, --retire and --accept-failed write, and stop before connecting, each in its own words.
  const early = await inProcess({ url: AT, signal: AbortSignal.abort() });
  const earlyRetire = await inProcess({ url: AT, retire: "reembed:x@1024", signal: AbortSignal.abort() });
  const earlyAccept = await inProcess({ url: AT, acceptFailed: [ID], signal: AbortSignal.abort() });
  ok(early.code === 130 && /stopped before the pass began: the caller's signal was aborted; nothing was claimed/.test(early.err) && early.out === "" && early.seen === 0, `reembed run() with a signal already aborted returns 130 before connecting (exit ${early.code})`);
  ok(earlyRetire.code === 130 && earlyRetire.err === "\n  stopped before --retire wrote anything: the caller's signal was aborted\n" && earlyAccept.code === 130 && earlyAccept.err === "\n  stopped before --accept-failed wrote anything: the caller's signal was aborted\n" && earlyRetire.seen + earlyAccept.seen === 0,
     `…as do --retire and --accept-failed, in words that name no pass (exit ${earlyRetire.code}, ${earlyAccept.code})`);
  const statusAborted = await run({ sql: stub(), status: true, signal: AbortSignal.abort(), env: BASE_ENV, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  const acceptDryAborted = await run({ sql: stub(), dryRun: true, acceptFailed: [ID], signal: AbortSignal.abort(), env: BASE_ENV, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok(statusAborted === "stub queried" && acceptDryAborted === "stub queried", `…while --status and a --dry-run read on under an aborted signal — they only read (${statusAborted.slice(0, 20)}, ${acceptDryAborted.slice(0, 20)})`);
  // null is absent: no URL, the default workers (so a max-3 client passes the width check and is queried).
  const nullUrl = await inProcess({ url: null });
  const nullWorkers = await run({ sql: stub(), workers: null, ttl: null, dryRun: true, env: BASE_ENV, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  ok(nullUrl.code === 2 && nullUrl.err === `${NO_DATABASE_URL}\n` && nullWorkers === "stub queried", `reembed run() reads a null url, workers or ttl as absent (url: exit ${nullUrl.code}; workers: ${nullWorkers.slice(0, 40)})`);
  ok(!closed, "…and never closes the caller's client");
  ok(process.listenerCount("SIGINT") === 0 && process.listenerCount("SIGTERM") === 0, "…and leaves no signal listener after its refusals");
  // Every refusal of the maintenance modes is returned as run()'s code: a
  // `refuse(…)` not returned would let the mode run on past it (the script exited there).
  // The modes live in reembed-status.ts since SMD-4313. reembed.ts is read
  // too, so a refuse() written there again is held to the same rule.
  const calls = ["reembed.ts", "reembed-status.ts"].flatMap((file) => {
    const text = readFileSync(join(HERE, file), "utf8");
    return [...text.matchAll(/\brefuse(?:Current)?\(/g)].map((m) => text.slice(0, m.index).trimEnd());
  });
  // Returned, or an arrow's body (refuseCurrent's own call), which is.
  const unreturned = calls.filter((before) => !/\breturn$/.test(before) && !/=>$/.test(before));
  ok(calls.length >= 15 && unreturned.length === 0, `every refuse() call in reembed.ts and reembed-status.ts is returned (${calls.length} calls, ${unreturned.length} not)`);
}

// ---------------------------------------------------------------------------
// retag.ts: run()'s start refuses a caller's client as the other claim passes'
// starts do, before connecting (SMD-4727: the four share claim-loop.ts's passRun).
// ---------------------------------------------------------------------------
{
  const { run } = await import("./retag.ts");
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ env: BASE_ENV, ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };
  const queried = (opts: Record<string, unknown>) => run({ env: BASE_ENV, ...opts, writer: capture() } as never).then((c) => String(c), (e: Error) => e.message);
  let closed = false;
  const stub = (extra: Record<string, unknown> = {}) => Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 3 }, close: async () => { closed = true; }, unsafe: () => { throw new Error("stub queried"); } }, extra);
  const narrow = await inProcess({ sql: stub({ options: { max: 2 } }), workers: 2 });
  ok(narrow.code === 2 && narrow.err === "retag.ts needs a client of at least 3 connections for 2 worker(s): one each and a spare the heartbeat beats through (db/lease.ts). Pass a client opened with a larger max option, or a URL.\n",
     `retag run() refuses a client narrower than its workers and a spare, in the other passes' words (exit ${narrow.code}: ${narrow.err.slice(0, 70)})`);
  const reserved = await inProcess({ sql: stub({ release: () => {} }), url: AT });
  const tx = await inProcess({ sql: stub({ savepoint: async () => {} }), url: AT });
  ok([reserved, tx].every((r) => r.code === 2 && /^retag\.ts needs a pool, not a reserved connection or a transaction's handle: either is one connection whatever max it reports/.test(r.err) && r.seen === 0),
     "…refuses a reserved connection and a transaction's handle, saying why (its copy left the reason out)");
  const keyedRun = await inProcess({ sql: stub(), env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  const keyedStatus = await queried({ sql: stub(), status: true, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  ok(keyedRun.code === 2 && /^retag\.ts resolves OB1_WORKER_KEY on a connection of its own/.test(keyedRun.err) && keyedStatus === "stub queried",
     `…refuses a worker key beside a client without a URL for a run, not for --status, which resolves nothing (status: ${keyedStatus.slice(0, 30)})`);
  const early = await inProcess({ url: AT, signal: AbortSignal.abort() });
  const statusAborted = await queried({ sql: stub(), status: true, signal: AbortSignal.abort() });
  ok(early.code === 130 && /stopped before the pass began: the caller's signal was aborted; nothing was claimed/.test(early.err) && early.out === "" && early.seen === 0 && statusAborted === "stub queried",
     `…returns 130 before connecting under a signal already aborted, while --status reads on (exit ${early.code}; status: ${statusAborted.slice(0, 20)})`);
  // The one order: check's rule and the session refusal come before the client is read (retag's copy read the client first).
  const checkOnNarrow = await inProcess({ sql: stub({ options: { max: 1 } }), check: true });
  ok(checkOnNarrow.code === 2 && checkOnNarrow.err === "retag.ts: check is a follower run's start — pass follow beside it, and no --status or --dry-run.\n",
     `…refuses check without follow before a narrow client (${JSON.stringify(checkOnNarrow.err.slice(0, 60))})`);
  ok(!closed, "…and never closes the caller's client");
}

/** A caller's client that throws at its first statement: a run that reaches it is past the start. */
const stubClient = (extra: Record<string, unknown> = {}) =>
  Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 3 }, close: async () => {}, unsafe: () => { throw new Error("stub queried"); } }, extra);
/** A client that records each statement and its values, and answers every one with no rows. */
function recording(max = 10) {
  const queries: { text: string; values: unknown[] }[] = [];
  const record = (strings: TemplateStringsArray | string, ...values: unknown[]) => {
    queries.push({ text: typeof strings === "string" ? strings : strings.join("?"), values });
    return Promise.resolve([]);
  };
  return { queries, sql: Object.assign(record, { options: { max }, close: async () => {}, unsafe: (q: string, v?: unknown[]) => record(q, ...(v ?? [])) }) };
}
/** The follower rows a run ended: the key and value of each heartbeat row it wrote. */
const endedRows = (queries: { text: string; values: unknown[] }[]) =>
  queries.filter((q) => /INSERT INTO ob1_config/.test(q.text)).map((q) => ({ key: String(q.values[0]), value: JSON.parse(String(q.values[1])) as Record<string, unknown> }));

// ---------------------------------------------------------------------------
// The claim passes share one start (SMD-4727, claim-loop.ts's passRun). Each
// refuses session beside a caller's client in the same sentence, before it
// reads the client, so beside a reserved connection that refusal is the one
// said. A worker key beside a caller's client is refused only with no URL.
// ---------------------------------------------------------------------------
for (const engine of ["consolidate.ts", "extract-entities.ts", "reembed.ts", "retag.ts"]) {
  const { run } = await import(`./${engine}`);
  const w = capture();
  const code = await run({ sql: stubClient({ options: { max: 10 }, release: () => {} }), session: { statement_timeout: "7s" }, env: BASE_ENV, writer: w });
  ok(code === 2 && w.errs.join("\n") === `${engine} applies session settings to a client of its own: pass url without sql, or no session.`,
     `${engine} run() refuses session beside a reserved connection with the one session refusal, before the handle's (exit ${code}: ${JSON.stringify(w.errs.join("\n").slice(0, 70))})`);
}
// Given a URL, the key resolves on it, so a run that writes passes the start, to
// the egress gate (re-embed resolves no key, and is held in its own section).
for (const engine of ["consolidate.ts", "extract-entities.ts", "retag.ts"]) {
  const { run } = await import(`./${engine}`);
  const w = capture();
  const code = await run({ sql: stubClient(), url: AT, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" }, writer: w });
  const said = w.errs.join("\n");
  ok(code === 2 && /Nothing would be/.test(said) && !/OB1_WORKER_KEY/.test(said),
     `${engine} run() with a worker key and a URL beside a caller's client passes the start, to the egress gate (exit ${code}: ${JSON.stringify(said.trim().slice(0, 60))})`);
}

// ---------------------------------------------------------------------------
// passRun itself (SMD-4727, review pass 4): a follower's own row ended on its
// refused start, only where the row is its own; the abort read after the
// client's refusals; a URL of white space read as none.
// ---------------------------------------------------------------------------
{
  const { passRun } = await import("./claim-loop.ts");
  /** The follower's interval: one no constant in passRun would match by chance (the stamper floors it at 60). */
  const FOLLOW = 97;
  const drive = async (opts: Record<string, unknown>, pass: Record<string, unknown> = {}) => {
    const { queries, sql } = recording();
    const w = capture();
    const code = await passRun({ sql, env: BASE_ENV, writer: w, ...opts } as never, {
      script: "unit.ts", worker: "extract", flags: {}, hints: {}, blank: {},
      numbers: () => ({ workers: 1, follow: Number(opts.follow ?? FOLLOW) }),
      refusal: () => null, writes: () => true, workerKey: true, stopped: () => "stopped",
      refusedJob: () => "extract:unit-job",
      body: async (_sql: unknown, heard: { onStart?: (r: unknown) => void }) => { heard.onStart?.({ ok: false, refused: "egress" }); return 2; },
      ...pass,
    } as never);
    return { code, rows: endedRows(queries), errs: w.errs };
  };
  const ended = await drive({});
  ok(ended.code === 2 && ended.rows.length === 1 && ended.rows[0].key === "heartbeat:extract:unit-job" && ended.rows[0].value.refused === "egress" && ended.rows[0].value.ended === true && ended.rows[0].value.every_s === FOLLOW,
     `passRun ends a follower's own row on its refused start: its job's key, the kind, its interval (${JSON.stringify(ended.rows)})`);
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["under a caller's stamper (the scheduler's row)", { stamper: {} }, {}],
    ["for the scheduler's check", { check: true }, {}],
    ["under --status", { status: true }, {}],
    ["under --dry-run", { dryRun: true }, {}],
    ["with no follow", { follow: 0 }, {}],
    ["where refusedJob names none", {}, { refusedJob: () => null }],
    ["when the body refused nothing at its start", {}, { body: async () => 2 }],
    ["when the run did not end 2", {}, { body: async (_s: unknown, heard: { onStart?: (r: unknown) => void }) => { heard.onStart?.({ ok: false, refused: "egress" }); return 1; } }],
  ];
  for (const [what, opts, pass] of cases) {
    const r = await drive(opts, pass);
    ok(r.rows.length === 0, `…and ends none ${what} (${r.rows.length} row(s))`);
  }
  // The abort is read after the client's refusals: a narrow client under an aborted signal is refused, 2, not stopped.
  const narrowAborted = await drive({ sql: recording(1).sql, signal: AbortSignal.abort() }, { body: async () => 0 });
  ok(narrowAborted.code === 2 && /needs a client of at least 2 connections/.test(narrowAborted.errs.join("\n")), `passRun refuses a narrow client before it reads an aborted signal (exit ${narrowAborted.code})`);
  // A URL of white space is none: beside a client it is not refused as a URL, and a worker key beside them is.
  const blankUrl = await drive({ url: "  " }, { body: async () => 0 });
  const blankUrlKeyed = await drive({ url: "  ", env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } }, { body: async () => 0 });
  ok(blankUrl.code === 0 && blankUrlKeyed.code === 2 && /resolves OB1_WORKER_KEY/.test(blankUrlKeyed.errs.join("\n")),
     `…reads a URL of white space as none: a client beside it runs, and a worker key beside both is refused (exit ${blankUrl.code}, ${blankUrlKeyed.code})`);
}

// ---------------------------------------------------------------------------
// Each claim pass's own hooks (SMD-4727, review pass 4): the job a refused
// follower's row is ended under, its check rule, and a dry run as a read.
// ---------------------------------------------------------------------------
for (const [engine, extra, key, exact] of [
  // Each --job names another model than the run's own (OB1_METADATA_MODEL, or re-embed's default), so a hook that
  // ignored --job would end another row whatever the prompt version or the default dimension.
  ["extract-entities.ts", { job: "extract:unit-other" }, "heartbeat:extract:unit-other", true],
  ["reembed.ts", { job: "reembed:unit-other@768" }, "heartbeat:reembed:unit-other@768", true],
  ["retag.ts", { job: "retag:unit-other@p1" }, "heartbeat:retag:unit-other@p1", true],
  // Consolidate takes no --job: its key is the model's and the prompt's, so only the model is pinned.
  ["consolidate.ts", {}, "heartbeat:consolidate:unit-model@", false],
] as const) {
  const { run } = await import(`./${engine}`);
  const { queries, sql } = recording();
  const code = await run({ sql, follow: 97, env: { ...BASE_ENV, OB1_METADATA_MODEL: "unit-model" }, ...extra, writer: capture() });
  const rows = endedRows(queries);
  ok(code === 2 && rows.length === 1 && (exact ? rows[0].key === key : rows[0].key.startsWith(key)),
     `${engine} run() as a follower refused at its start ends its own row under ${"job" in extra ? "the --job given" : "its pass's key"} (${JSON.stringify(rows.map((r) => r.key))})`);
}
for (const [engine, opts, words] of [
  ["extract-entities.ts", { url: AT, check: true }, "extract-entities.ts: check is a follower's start"],
  ["extract-entities.ts", { url: AT, check: true, follow: 5, dryRun: true }, "extract-entities.ts: check is a follower's start"],
  ["consolidate.ts", { url: AT, check: true }, "consolidate.ts: check is a follower run's start"],
  ["consolidate.ts", { url: AT, check: true, list: "pending" }, "consolidate.ts: check is a follower run's start"],
  // SMD-4611: follow beside a listing is a run's flag the listing would drop, refused before check.
  ["consolidate.ts", { url: AT, check: true, follow: 5, list: "pending" }, "--follow goes with a run of the pass, and --list takes the pass's place"],
  ["reembed.ts", { url: AT, check: true, follow: 5, dryRun: true }, "reembed.ts: check is a follower's start"],
  ["retag.ts", { url: AT, check: true, job: "extract:x@p1" }, "retag.ts: --job names a re-tag pool"],
  ["retag.ts", { url: AT, job: "" }, "--job is empty"],
] as const) {
  const { run } = await import(`./${engine}`);
  const w = capture();
  const heard: unknown[] = [];
  seen = 0;
  // A run past its start meets the listener, which closes each connection: caught, so one row fails, not the suite.
  const code = await run({ env: BASE_ENV, ...opts, onStart: (r: unknown) => heard.push(r), writer: w }).then((c: number) => c, (e: Error) => e.message);
  await Bun.sleep(50);
  ok(code === 2 && w.errs.join("\n").startsWith(words) && JSON.stringify(heard) === JSON.stringify([{ ok: false, refused: "usage" }]) && seen === 0,
     `${engine} run() with ${JSON.stringify(opts).replace(AT, "<url>")}: refused first by ${JSON.stringify(words)}, as the start's usage, before connecting (exit ${code}: ${JSON.stringify(w.errs.join(" ").slice(0, 60))}; ${seen} connection(s))`);
}
for (const engine of ["extract-entities.ts", "retag.ts"]) {
  const { run } = await import(`./${engine}`);
  const asked = (opts: Record<string, unknown>) => run({ sql: stubClient(), env: BASE_ENV, writer: capture(), ...opts }).then((c: number) => String(c), (e: Error) => e.message);
  const aborted = await asked({ dryRun: true, signal: AbortSignal.abort() });
  const keyed = await asked({ dryRun: true, env: { ...BASE_ENV, OB1_WORKER_KEY: "k" } });
  ok(aborted === "stub queried" && keyed === "stub queried", `${engine} run() reads --dry-run as a read: on under an aborted signal, and with a worker key beside a client alone (${aborted}, ${keyed})`);
}

// ---------------------------------------------------------------------------
// claim-loop.ts's printFailures (SMD-4727): the failed rows each on stderr, and
// how many it listed, which decides whether re-embed's hint follows them.
// ---------------------------------------------------------------------------
{
  const { printFailures } = await import("./claim-loop.ts");
  const asked: unknown[][] = [];
  const texts: string[] = [];
  const stubSql = (rows: object[]) => ((strings: TemplateStringsArray, ...values: unknown[]) => { texts.push(strings.join("?").replace(/\s+/g, " ")); asked.push(values); return Promise.resolve(rows); }) as never;
  const errs: string[] = [];
  const two = await printFailures(stubSql([{ thought_id: "t1", attempt_count: 3, last_error: "provider error" }, { thought_id: "t2", attempt_count: 1, last_error: null }]), "retag:m@p2", (l) => errs.push(l), 7);
  ok(two === 2 && JSON.stringify(errs) === JSON.stringify(["    t1  attempt 3  provider error", "    t2  attempt 1  (no error recorded)"]),
     `printFailures says each failed row, "(no error recorded)" for none, and returns how many (${two}: ${JSON.stringify(errs)})`);
  ok(JSON.stringify(asked[0]) === JSON.stringify(["retag:m@p2", 7]), `…asking for the pass's job and the limit given (${JSON.stringify(asked[0])})`);
  ok(/WHERE work_type = \? AND status = 'failed' ORDER BY finished_at DESC LIMIT \?/.test(texts[0] ?? ""), `…its failed rows, the latest first (${JSON.stringify((texts[0] ?? "").slice(0, 160))})`);
  const quiet: string[] = [];
  const none = await printFailures(stubSql([]), "retag:m@p2", (l) => quiet.push(l));
  ok(none === 0 && quiet.length === 0 && JSON.stringify(asked[1]) === JSON.stringify(["retag:m@p2", 10]), `…and with none, says nothing and returns 0, the limit 10 by default (${none}, ${JSON.stringify(asked[1])})`);
}

// ---------------------------------------------------------------------------
// rebuild.ts: run() refuses in the CLI's words, before connecting (SMD-2679).
// ---------------------------------------------------------------------------
{
  const { run } = await import("./rebuild.ts");
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };
  const ID = "00000000-0000-0000-0000-000000000001";
  // The CLI hands run() --fingerprints split on its commas, and --limit as its number. Each case is held to
  // main's own first line of stderr: the CLI goes through run() now, so the two agreeing pins nothing alone —
  // a refusal reworded, or two swapped where a command breaks both, changed both sides (review pass 1, mutants).
  const MODES = "Say one thing: --input <id> [--reason …] [--gone [--fingerprints …]] [--force] [--dry-run] | --orphans [--limit N] [--dry-run] | --status";
  const WITH_INPUT = "--gone, --force and --fingerprints go with --input";
  const WITH_GONE = "--fingerprints goes with --gone: the earlier texts' fingerprints are what a leaving thought's snapshot rows are found by";
  const REASON_OUT = "--reason goes with --input: the sweep marks no row and --status writes nothing, so there is nothing to record it on";
  const LIMIT_OUT = "--limit goes with --orphans";
  const DRY_STATUS = "--dry-run goes with --input or --orphans: --status writes nothing";
  const DIGITS = "--limit must be a decimal integer >= 0";
  const cases: [string, Record<string, unknown>, string[], string][] = [
    ["no URL", { status: true }, ["--status"], NO_DATABASE_URL.split("\n")[0]],
    ["an unparseable URL", { url: `postgres://u:${MARK}/x@127.0.0.1:1/x`, status: true }, ["--url", `postgres://u:${MARK}/x@127.0.0.1:1/x`, "--status"], UNPARSEABLE_DATABASE_URL.split("\n")[0]],
    ["no mode", { url: AT }, ["--url", AT], MODES],
    ["two modes", { url: AT, status: true, orphans: true }, ["--url", AT, "--status", "--orphans"], MODES],
    ["--input and --orphans", { url: AT, input: ID, orphans: true }, ["--url", AT, "--input", ID, "--orphans"], MODES],
    ["--input not a UUID", { url: AT, input: `postgres://u:${MARK}@h/db` }, ["--url", AT, "--input", `postgres://u:${MARK}@h/db`], "--input takes a thought id (a UUID)"],
    ["--gone without --input", { url: AT, orphans: true, gone: true }, ["--url", AT, "--orphans", "--gone"], WITH_INPUT],
    ["--force without --input", { url: AT, status: true, force: true }, ["--url", AT, "--status", "--force"], WITH_INPUT],
    ["--fingerprints without --input (nor --gone)", { url: AT, orphans: true, fingerprints: ["a"] }, ["--url", AT, "--orphans", "--fingerprints", "a"], WITH_INPUT],
    ["--fingerprints without --gone", { url: AT, input: ID, fingerprints: ["a", "b"] }, ["--url", AT, "--input", ID, "--fingerprints", "a,b"], WITH_GONE],
    // `--fingerprints ","` splits to no fingerprint, which is still the flag given: refused, as main refused it.
    ["--fingerprints \",\" without --gone", { url: AT, input: ID, fingerprints: [] }, ["--url", AT, "--input", ID, "--fingerprints", ","], WITH_GONE],
    ["--reason on the sweep", { url: AT, orphans: true, reason: "why" }, ["--url", AT, "--orphans", "--reason", "why"], REASON_OUT],
    ["--limit outside --orphans", { url: AT, status: true, limit: 5 }, ["--url", AT, "--status", "--limit", "5"], LIMIT_OUT],
    ["--dry-run with --status", { url: AT, status: true, dryRun: true }, ["--url", AT, "--status", "--dry-run"], DRY_STATUS],
    ["--reason blank", { url: AT, input: ID, reason: "  " }, ["--url", AT, "--input", ID, "--reason", "  "], "--reason is empty; give it a value"],
    // Two rules broken at once: the first in main's order wins.
    ["no URL and --reason blank", { status: true, reason: "  " }, ["--status", "--reason", "  "], "--reason is empty; give it a value"],
    ["no URL and --limit 1.5", { status: true, limit: 1.5 }, ["--status", "--limit", "1.5"], NO_DATABASE_URL.split("\n")[0]],
    ["--limit 1.5 and two modes", { url: AT, limit: 1.5, status: true, orphans: true }, ["--url", AT, "--limit", "1.5", "--status", "--orphans"], DIGITS],
    ["two modes and --input not a UUID", { url: AT, input: "nope", orphans: true }, ["--url", AT, "--input", "nope", "--orphans"], MODES],
    ["--reason and --limit outside their modes", { url: AT, status: true, reason: "why", limit: 5 }, ["--url", AT, "--status", "--reason", "why", "--limit", "5"], REASON_OUT],
    ["--limit outside --orphans and --dry-run with --status", { url: AT, status: true, limit: 5, dryRun: true }, ["--url", AT, "--status", "--limit", "5", "--dry-run"], LIMIT_OUT],
    // …and pairs further apart in it, so a rule moved past more than one neighbour is seen too (review pass 2).
    ["--gone without --input and --reason on the sweep", { url: AT, orphans: true, gone: true, reason: "why" }, ["--url", AT, "--orphans", "--gone", "--reason", "why"], WITH_INPUT],
    ["--force without --input and --limit outside --orphans", { url: AT, status: true, force: true, limit: 5 }, ["--url", AT, "--status", "--force", "--limit", "5"], WITH_INPUT],
    ["--force without --input and --dry-run with --status", { url: AT, status: true, force: true, dryRun: true }, ["--url", AT, "--status", "--force", "--dry-run"], WITH_INPUT],
    ["--reason outside --input and --dry-run with --status", { url: AT, status: true, reason: "why", dryRun: true }, ["--url", AT, "--status", "--reason", "why", "--dry-run"], REASON_OUT],
    ["--fingerprints without --gone and --limit outside --orphans", { url: AT, input: ID, fingerprints: ["a"], limit: 5 }, ["--url", AT, "--input", ID, "--fingerprints", "a", "--limit", "5"], WITH_GONE],
  ];
  for (const [what, opts, argv, first] of cases) {
    const r = await inProcess(opts);
    const cli = await counted(["rebuild.ts", ...argv]);
    ok(r.code === 2 && cli.code === 2, `rebuild run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    ok(r.out === cli.out && r.err === cli.err && cli.err.split("\n")[0] === first, `…in main's words, the whole of both streams alike (${JSON.stringify(cli.err.trim().split("\n")[0].slice(0, 90))}${r.err === cli.err ? "" : ` — run() said ${JSON.stringify(r.err.slice(0, 90))}`})`);
    ok(r.seen === 0 && cli.seen === 0 && !(r.out + r.err + cli.out + cli.err).includes(MARK), `…before connecting, and without the password (${r.seen}, ${cli.seen})`);
  }
  // A caller's client: queried, never closed; a URL beside it held to the rule; null read as absent.
  let closed = false;
  const stub = () => Object.assign(() => { throw new Error("stub queried"); }, { options: { max: 1 }, close: async () => { closed = true; }, unsafe: () => { throw new Error("stub queried"); } });
  const queried = await inProcess({ sql: stub(), status: true });
  ok(queried.code === 1 && queried.err === "  failed: stub queried\n", `rebuild run() runs on a caller's client alone, its error the CLI's "failed" line (exit ${queried.code}: ${JSON.stringify(queried.err.slice(0, 40))})`);
  const beside = await inProcess({ sql: stub(), url: "mysql://h/x", status: true });
  ok(beside.code === 2 && beside.err === `${UNPARSEABLE_DATABASE_URL}\n`, `…refuses a bad URL beside a caller's client (exit ${beside.code})`);
  const nullUrl = await inProcess({ url: null, status: true });
  ok(nullUrl.code === 2 && nullUrl.err === `${NO_DATABASE_URL}\n`, `…reads a null url as absent (exit ${nullUrl.code})`);
  // Read as present, a null input was a second mode, a null reason or limit a flag outside its mode, a null fingerprint list a flag without --input.
  const nulls = await inProcess({ sql: stub(), status: true, input: null, reason: null, fingerprints: null, limit: null });
  ok(nulls.code === 1 && nulls.err === "  failed: stub queried\n", `…and a null input, reason, fingerprints or limit: --status runs on (exit ${nulls.code}: ${JSON.stringify(nulls.err.slice(0, 50))})`);
  // A transaction's handle cannot hold the dry run's own transaction: refused before a query, by run() and by sweepOrphans.
  const tx = () => Object.assign(stub(), { savepoint: async () => {} });
  const inTx = await inProcess({ sql: tx(), orphans: true, dryRun: true });
  ok(inTx.code === 2 && /dry run is a transaction of its own, rolled back: pass the client itself or a reserved connection, not a transaction's handle/.test(inTx.err) && inTx.out === "", `rebuild run() refuses a dry run on a transaction's handle before querying it (exit ${inTx.code}: ${inTx.err.slice(0, 60)})`);
  const txRun = await inProcess({ sql: tx(), status: true });
  ok(txRun.code === 1 && txRun.err === "  failed: stub queried\n", `…and runs a mode that is no dry run on one (exit ${txRun.code})`);
  const { sweepOrphans } = await import("./rebuild.ts");
  const swept = (o: Record<string, unknown>, sql: unknown = stub()) => sweepOrphans(sql as never, { writer: capture(), ...o }).then(() => "resolved", (e: Error) => e.message);
  const [txSweep, fraction, nan, plain] = await Promise.all([swept({ dryRun: true }, tx()), swept({ limit: 1.5 }), swept({ limit: NaN }), swept({ limit: 0 })]);
  ok(/not a transaction's handle/.test(txSweep) && /limit must be an integer \(1\.5\)/.test(fraction) && /limit must be an integer \(NaN\)/.test(nan) && plain === "stub queried",
     `sweepOrphans refuses a dry run on a transaction's handle and a limit that is no integer before querying, and queries for 0 (${[txSweep, fraction, nan, plain].map((m) => m.slice(0, 30)).join(" | ")})`);
  // A signal aborted already stops the sweep before its read: the sleep scheduler's wake (SMD-2679).
  const early = await sweepOrphans(stub() as never, { writer: capture(), signal: AbortSignal.abort() }).then((r) => JSON.stringify(r), (e: Error) => e.message);
  ok(early === JSON.stringify({ thoughts: 0, touched: 0, deleted: 0, refused: 0, failed: 0, windowed: false, stopped: true, whole: false, last: null }), `…and a signal aborted already stops it before its read (${early})`);
  ok(!closed, "…and never closes the caller's client");
}

// ---------------------------------------------------------------------------
// sleep.ts's settings (SMD-2679; SMD-3379 PR 1c-4b): the flags refused by
// run() in the CLI's words before connecting, and the session settings they make.
// ---------------------------------------------------------------------------
{
  const { run, budgetSession, budgetMemory, schedulerSession, SCHEDULER_TAG, statementTimedOut } = await import("./sleep.ts");
  const inProcess = async (opts: Record<string, unknown>) => {
    seen = 0;
    const w = capture();
    const code = await run({ env: BASE_ENV, ...opts, writer: w } as never);
    await Bun.sleep(50);
    const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join("");
    return { code, out: lines(w.outs), err: lines(w.errs), seen };
  };
  const cases: [string, Record<string, unknown>, string[], string][] = [
    // The flags v2.0.0 removed (SMD-3379 PR 1c-4b): refused, naming what replaced each, not taken for unknown.
    ["--quiet, removed", { url: AT, quiet: 300 }, ["--url", AT, "--quiet", "300"], "--quiet (OB1_SLEEP_QUIET) was removed in v2.0.0: a work period begins once a pass has work"],
    ["--budget, removed", { url: AT, budget: 60 }, ["--url", AT, "--budget=60"], "--budget (OB1_SLEEP_BUDGET) was removed in v2.0.0: a work period runs until its pools drain"],
    // The idle scheduler's rescan (PR 1c-4b): a minute at least, a day at most.
    ["--rescan under a minute", { url: AT, rescan: 59 }, ["--url", AT, "--rescan", "59"], "--rescan must be a decimal integer >= 60 and <= 86400"],
    ["--rescan past a day", { url: AT, rescan: 86401 }, ["--url", AT, "--rescan", "86401"], "--rescan must be a decimal integer >= 60 and <= 86400"],
    // The pause's quiet (SMD-3379 PR 1c-3b): a second at least, a day at most.
    ["--capture 0", { url: AT, capture: 0 }, ["--url", AT, "--capture", "0"], "--capture must be a decimal integer >= 1 and <= 86400"],
    ["--capture past a day", { url: AT, capture: 86401 }, ["--url", AT, "--capture", "86401"], "--capture must be a decimal integer >= 1 and <= 86400"],
    // N12's bound (SMD-3379 PR 1c-4a): at or above extraction's 60 s stall floor, a day at most.
    ["--abort-after under the stall floor", { url: AT, abortAfter: 59 }, ["--url", AT, "--abort-after", "59"], "--abort-after must be a decimal integer >= 60 and <= 86400"],
    ["--abort-after past a day", { url: AT, abortAfter: 86401 }, ["--url", AT, "--abort-after", "86401"], "--abort-after must be a decimal integer >= 60 and <= 86400"],
    // Re-embed's share of a period (SMD-4384): 0 (none) to a day.
    ["--reembed-share below 0", { url: AT, reembedShare: -1 }, ["--url", AT, "--reembed-share", "-1"], "--reembed-share must be a decimal integer >= 0 and <= 86400"],
    ["--reembed-share past a day", { url: AT, reembedShare: 86401 }, ["--url", AT, "--reembed-share", "86401"], "--reembed-share must be a decimal integer >= 0 and <= 86400"],
    ["--statement-timeout past a day", { url: AT, statementTimeout: 86401 }, ["--url", AT, "--statement-timeout", "86401"], "--statement-timeout must be a decimal integer >= 0 and <= 86400"],
    ["--work-mem 0", { url: AT, workMem: 0 }, ["--url", AT, "--work-mem", "0"], "--work-mem must be a decimal integer >= 1 and <= 2097151"],
    ["--maintenance-work-mem past Postgres's bound", { url: AT, maintenanceWorkMem: 2097152 }, ["--url", AT, "--maintenance-work-mem", "2097152"], "--maintenance-work-mem must be a decimal integer >= 1 and <= 2097151"],
    // In the CLI's order: --rescan before --workers, --workers before the session settings.
    ["--rescan past a day and --workers 0", { url: AT, rescan: 86401, workers: 0 }, ["--url", AT, "--workers", "0", "--rescan", "86401"], "--rescan must be a decimal integer >= 60 and <= 86400"],
    ["--workers 0 and --work-mem 0", { url: AT, workers: 0, workMem: 0 }, ["--url", AT, "--work-mem", "0", "--workers", "0"], "--workers must be a decimal integer >= 1"],
  ];
  for (const [what, opts, argv, first] of cases) {
    const r = await inProcess(opts);
    const cli = await counted(["sleep.ts", ...argv]);
    ok(r.code === 2 && cli.code === 2, `sleep run() with ${what}: exit 2, as the CLI (${r.code}, ${cli.code})`);
    ok(r.out === cli.out && r.err === cli.err && cli.err.startsWith(first), `…in the scanner's words, the whole of both streams alike (${JSON.stringify(cli.err.split("\n")[0].slice(0, 90))}${r.err === cli.err ? "" : ` — run() said ${JSON.stringify(r.err.slice(0, 90))}`})`);
    ok(r.seen === 0 && cli.seen === 0 && !(r.out + r.err + cli.out + cli.err).includes(MARK), `…before connecting, and without the password (${r.seen}, ${cli.seen})`);
  }
  // --max-wait (SMD-3379 PR 2c-2): the CLI's alone — the order of the slots' hook, which the CLI installs and run() does
  // not — refused in its words before connecting, a second at least and a day at most.
  for (const v of ["0", "86401", "1.5"]) {
    const cli = await counted(["sleep.ts", "--url", AT, "--max-wait", v]);
    ok(cli.code === 2 && cli.err.startsWith("--max-wait must be a decimal integer >= 1 and <= 86400") && cli.seen === 0 && !(cli.out + cli.err).includes(MARK),
      `sleep.ts --max-wait ${v}: exit 2 in the scanner's words, before connecting (${cli.code}, ${JSON.stringify(cli.err.split("\n")[0].slice(0, 90))}, ${cli.seen})`);
  }
  // --retag (SMD-2298 PR 4b-3), what the coordinator hands OB1_SLEEP_RETAG as: on or off alone, any other word refused
  // before connecting, and a value starting with -- by the scanner, so no setting reaches the CLI as a flag.
  for (const v of ["maybe", "OFF", "--follow"]) {
    const cli = await counted(["sleep.ts", "--url", AT, "--retag", v]);
    const said = v.startsWith("--") ? "--retag needs a value; a flag follows it" : `--retag takes on or off, not ${JSON.stringify(v)}`;
    ok(cli.code === 2 && cli.err.startsWith(said) && cli.seen === 0 && !(cli.out + cli.err).includes(MARK),
      `sleep.ts --retag ${v}: exit 2, said, before connecting (${cli.code}, ${JSON.stringify(cli.err.split("\n")[0].slice(0, 90))}, ${cli.seen})`);
  }
  const session = budgetSession({ statementTimeout: 300, workMem: 4, maintenanceWorkMem: 64 });
  const noTimeout = budgetSession({ statementTimeout: 0, workMem: 1, maintenanceWorkMem: 1 });
  ok(JSON.stringify(session) === JSON.stringify({ statement_timeout: "300s", work_mem: "4MB", maintenance_work_mem: "64MB" }) && !("statement_timeout" in noTimeout)
      && JSON.stringify(budgetMemory({ workMem: 4, maintenanceWorkMem: 64 })) === JSON.stringify({ work_mem: "4MB", maintenance_work_mem: "64MB" })
      // The scheduler's own: the memory settings and statement_timeout 0, beating a role's or database's own (review pass 2),
      // its name, which a migration's stop cancels by (SMD-3379 PR 1c-1), and each statement planned afresh (PR 1d).
      && JSON.stringify(schedulerSession({ workMem: 4, maintenanceWorkMem: 64 })) === JSON.stringify({ statement_timeout: "0", work_mem: "4MB", maintenance_work_mem: "64MB", application_name: SCHEDULER_TAG, plan_cache_mode: "force_custom_plan" })
      && /^ob1-sleep [0-9a-f]{8}$/.test(SCHEDULER_TAG),
     `sleep's budgetSession makes the three settings a pass's connections open with — no timeout at 0, so the role's or the database's own stands — and budgetMemory the two the scheduler's own take (${JSON.stringify(session)}; ${JSON.stringify(noTimeout)})`);
  // A statement timed out is 57014 in statement_timeout's words; an operator's cancel is 57014 too, and no budget's (review pass 1).
  const timedOut = { name: "PostgresError", errno: "57014", message: "canceling statement due to statement timeout" };
  const cancelled = { name: "PostgresError", errno: "57014", message: "canceling statement due to user request" };
  ok(statementTimedOut(timedOut) && !statementTimedOut(cancelled) && !statementTimedOut({ errno: "57P01", message: "statement timeout" }) && !statementTimedOut(null),
     "sleep's statementTimedOut reads statement_timeout's cancel, not an operator's, nor another code");
  // connect.ts's session takes settings by name: no startup parameter that is
  // no setting, no name of another shape, no NUL — thrown before connecting (review pass 3).
  const opened = (session: Record<string, string>) => { try { const c = openSql(AT, { session }); void c.close(); return "opened"; } catch (e) { return (e as Error).message; } };
  const refusals = ([{ user: "postgres" }, { Database: "other" }, { replication: "true" }, { "bad name": "1" }, { work_mem: "4MB\0x" }] as Record<string, string>[]).map(opened);
  ok(refusals.every((m) => /^openSql: session takes Postgres settings by name/.test(m)) && opened({ work_mem: "4MB", "app.custom_x": "1" }) === "opened" && seen === 0,
     `openSql refuses a session naming the user, the database or replication, a name of another shape and a NUL, and takes settings (${refusals.map((m) => m.slice(0, 20)).join(" | ")})`);
  // The tests' hooks are held to a rule, as passFollowS is: thrown, a caller's not an operator's.
  // Bounded: a hook the rule let through runs, and waits on its database, rather than failing (SMD-3196's mutant).
  const thrown = (o: Record<string, number>) => Promise.race([
    run({ url: AT, ...o, writer: capture() } as never).then((c) => String(c), (e: Error) => `${e.name}: ${e.message}`),
    Bun.sleep(5000).then(() => "still running after 5 s"),
  ]);
  // rescanMs and pollMs, positive (0) and whole (700.5) milliseconds (SMD-3196; PR 1c-4b).
  const [rescanHook, pollHook, partHook] = [await thrown({ rescanMs: 0 }), await thrown({ pollMs: 0.5 }), await thrown({ pollMs: 700.5 })];
  ok(/^RangeError: rescanMs must be/.test(rescanHook) && /^RangeError: pollMs must be/.test(pollHook) && /^RangeError: pollMs must be/.test(partHook),
     `…and a rescanMs of 0 and a pollMs of half a millisecond or of 700.5 are thrown, not run (${[rescanHook, pollHook, partHook].map((h) => h.slice(0, 40)).join(" | ")})`);
  // The pause's hooks (SMD-3379 PR 1c-3b): a capture of 0 ms, and N12's bound below the stall floor — the
  // shipped minute, or a test's own — where an abort would be a short stop and a thought never stall.
  const [captureHook, belowFloor, belowOwnFloor] = [await thrown({ captureMs: 0 }), await thrown({ abortAfterMs: 59_999 }), await thrown({ abortAfterMs: 999, stallFloorMs: 1000 })];
  ok(/^RangeError: captureMs must be/.test(captureHook) && /^RangeError: abortAfterMs must be .*>= 60000/.test(belowFloor) && /^RangeError: abortAfterMs must be .*>= 1000/.test(belowOwnFloor),
     `…and a captureMs of 0, or an abortAfterMs below the stall floor, are thrown, not run (${[captureHook, belowFloor, belowOwnFloor].map((h) => h.slice(0, 60)).join(" | ")})`);
}

// config.mjs's embeddingContract: the constants' rule over any record — over
// the environment config.mjs is imported under, the constants themselves.
for (const env of [{}, { OB1_EMBEDDING_MODEL: "  m1  ", OB1_EMBEDDING_DIM: " 768 " }, { OB1_EMBEDDING_MODEL: "", OB1_EMBEDDING_DIM: "" }, { OB1_EMBEDDING_DIM: "abc" }, { OB1_EMBEDDING_MODEL: "qwen3-embedding:4b", OB1_EMBEDDING_DIM: "1024", OB1_EMBEDDING_DIMENSIONS: " off " }] as Record<string, string>[]) {
  const r = await counted(["-e", `const c = await import("./config.mjs"); console.log(JSON.stringify([[c.EMBEDDING_MODEL, c.EMBEDDING_DIM, c.EMBEDDING_DIMENSIONS], Object.values(c.embeddingContract(process.env))]));`], env);
  const [constants, contract] = JSON.parse(r.out || "[[],[1]]") as unknown[][];
  ok(r.code === 0 && JSON.stringify(constants) === JSON.stringify(contract), `embeddingContract(process.env) is config.mjs's constants under ${JSON.stringify(env)} (${JSON.stringify(contract)})`);
}

// ---------------------------------------------------------------------------
// server-portable/embed.ts's `log`: the embedder's own lines go where its
// caller says (reembed's run() passes its Writer), and a throw from it
// rejects the call with that error — through the blurbs' and the whole
// content's degrading catches — and stops the call's other lines (SMD-2304
// review passes 1 and 2). A loopback stub answers: every embedding a unit
// vector, every blurb empty, the whole content 413 when asked.
// ---------------------------------------------------------------------------
{
  const { createEmbedder, resolveEmbedConfig } = await import("../server-portable/embed.ts");
  let refuseWhole = false;
  const doc = Array.from({ length: 1500 }, (_, k) => `word${k}`).join(" ");
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { input?: string; messages?: unknown };
      if (new URL(req.url).pathname.endsWith("/chat/completions")) return Response.json({ choices: [{ message: { content: "" } }] });
      if (refuseWhole && body.input === doc) return Response.json({ error: { message: "input too long" } }, { status: 413 });
      const v = new Array(8).fill(0);
      v[1] = 1;
      return Response.json({ data: [{ embedding: v }] });
    },
  });
  const cfgFor = (context: boolean) => resolveEmbedConfig({
    OB1_LLM_BASE_URL: `http://127.0.0.1:${stub.port}/v1`, OB1_LLM_LOCAL: "1",
    OB1_EMBEDDING_MODEL: "stub-embed", OB1_EMBEDDING_DIM: "8", OB1_CHUNK_CONTEXT: context ? "on" : "off",
  } as never);
  const subject = { kind: "re-embed" as const, content: doc };
  const lines: string[] = [];
  const quiet = createEmbedder(() => cfgFor(true), { rememberRefusal: false, log: (l) => lines.push(l) });
  const embedded = await quiet.embedCapture(doc, subject);
  const blurbLines = lines.filter((l) => l === "contextualiseChunk: the model returned an empty blurb").length;
  ok(embedded.chunks.length > 1 && blurbLines === embedded.chunks.length && embedded.contextFailures === embedded.chunks.length,
     `embed.ts's log receives the embedder's own lines — one empty blurb a window (${blurbLines} lines, ${embedded.chunks.length} windows)`);
  // A log that throws on the first blurb line: the call rejects with that very
  // error, not resolved with it as the blurb's reason, and no other line is written.
  const boom = new Error("log boom");
  let calls = 0;
  const throwing = createEmbedder(() => cfgFor(true), { rememberRefusal: false, log: () => { calls++; throw boom; } });
  const blurbOutcome = await throwing.embedCapture(doc, subject).then(() => "resolved", (e: unknown) => e);
  ok(blurbOutcome === boom && calls === 1, `…a throw from it on a blurb line rejects embedCapture with that error, and the call's other lines are not written (${blurbOutcome === boom ? "the error" : String(blurbOutcome)}, ${calls} call(s))`);
  // …and on the whole content's fallback line (a 413), through its degrading catch.
  refuseWhole = true;
  calls = 0;
  const wholeOutcome = await createEmbedder(() => cfgFor(false), { rememberRefusal: false, log: () => { calls++; throw boom; } }).embedCapture(doc, subject).then(() => "resolved", (e: unknown) => e);
  const fellBack: string[] = [];
  const fell = await createEmbedder(() => cfgFor(false), { rememberRefusal: false, log: (l) => fellBack.push(l) }).embedCapture(doc, subject);
  refuseWhole = false;
  ok(wholeOutcome === boom && calls === 1 && fell.wholeContentRefused && fellBack.some((l) => l.startsWith("embedCapture: stub-embed refused the whole content (413)")),
     `…and on the whole content's fallback line, where the same call with a quiet log falls back and says so (${wholeOutcome === boom ? "the error" : String(wholeOutcome)})`);
  stub.stop(true);
}

// worker-bootstrap.ts's MAX_CALL_TIMEOUT_S is AbortSignal.timeout's edge in
// seconds: the largest --timeout makes a signal, one more throws (SMD-2304 PR 5).
{
  const { MAX_CALL_TIMEOUT_S } = await import("./worker-bootstrap.ts");
  const atMax = (() => { try { AbortSignal.timeout(MAX_CALL_TIMEOUT_S * 1000); return "made"; } catch (e) { return (e as Error).message; } })();
  const past = (() => { try { AbortSignal.timeout((MAX_CALL_TIMEOUT_S + 1) * 1000); return "made"; } catch (e) { return (e as Error).message; } })();
  ok(atMax === "made" && past !== "made", `MAX_CALL_TIMEOUT_S (${MAX_CALL_TIMEOUT_S} s) makes a call's timeout signal and one second more throws (${past.slice(0, 60)})`);
}

// cli.ts's numberProblem: the scanner's words, judged by value — the engines'
// in-process numbers — and readNumber's own rule for a digit string.
{
  const { numberIn, numberProblem, readNumber } = await import("./cli.ts");
  ok(Number.isNaN(numberIn("abc")) && Number.isNaN(numberIn("1.5")) && numberIn("1.5", true) === 1.5 && numberIn("007") === 7 && Number.isNaN(numberIn("0x10")) && Number.isNaN(numberIn(" 7")),
     "numberIn reads readNumber's shapes and nothing else — what reembed's CLI hands run() for --ttl and --heartbeat");
  ok(numberProblem("--min-sim", 1e-7, { min: -1, max: 1, fraction: true }) === null, "numberProblem reads 1e-7 as the decimal number it is (a digit string of it, 0.0000001, passes the scanner too)");
  ok(numberProblem("--workers", 1.5, { min: 1 }) === "--workers must be a decimal integer >= 1" && numberProblem("--k", 51, { min: 1, max: 50 }) === "--k must be a decimal integer >= 1 and <= 50" && numberProblem("--x", 2 ** 60, { min: 1 }) === "--x is too large to read exactly" && numberProblem("--x", NaN, { min: 1 }) !== null,
     "…and refuses a fraction for an integer, out of range, past 2^53 and NaN in the scanner's words");
  for (const [raw, rule] of [["0", { min: 1 }], ["51", { min: 1, max: 50 }], ["1.5", { min: 1 }], ["0.5", { min: 0, max: 1, fraction: true }], ["9007199254740993", { min: 1 }], ["-1", { min: -1, max: 1, fraction: true }]] as const) {
    const scanned = readNumber("--f", raw, rule);
    const direct = numberProblem("--f", Number(raw), rule);
    ok((typeof scanned === "number" ? null : scanned.error) === direct, `readNumber("${raw}") and numberProblem(${raw}) agree (${JSON.stringify(scanned)})`);
  }
  // SMD-4308: the engines' one option reader — the copy each numbers() held.
  const { flagList, optionReader } = await import("./cli.ts");
  const spec = { workers: "one", "min-sim": "one" } as const;
  const hints = { workers: "<n>" };
  const read = optionReader(spec, hints);
  ok(read("--workers", null, 2) === 2 && read("--workers", undefined, 2) === 2 && read("--workers", 3, 2) === 3 && read("--min-sim", 0.5, 0, { min: -1, max: 1, fraction: true }) === 0.5 && read("--workers", 0, 2, { min: 0 }) === 0,
     "optionReader gives the default for an absent option and the option when its rule holds (a rule of its own, a fraction and 0 included)");
  ok(read("--workers", 0, 2) === `--workers must be a decimal integer >= 1\n${flagList(spec, hints)}` && read("--workers", 9, 2, { min: 1, max: 8 }) === `--workers must be a decimal integer >= 1 and <= 8\n${flagList(spec, hints)}`,
     "…and refuses a broken rule in numberProblem's words with the script's flag list under them, the default rule a whole number >= 1");
}

// ---------------------------------------------------------------------------
// db/lease.ts's stopOnSignals: a first stop is the engine's, a hard one exits 130.
// ---------------------------------------------------------------------------
{
  const { stopOnSignals } = await import("./lease.ts");
  const exits: number[] = [];
  let calls = 0;
  let release: Promise<unknown> | null = null;
  const before = listenerCounts();
  const uninstall = stopOnSignals(() => { calls++; return release; }, (c) => exits.push(c), 60);
  process.emit("SIGINT");
  await Bun.sleep(80);
  ok(calls === 1 && exits.length === 0, `a stop that returns null is the engine's: SIGINT calls it, nothing exits (${calls} call(s), exits ${JSON.stringify(exits)})`);
  let settle = () => {};
  release = new Promise<void>((r) => { settle = r; });
  process.emit("SIGTERM");
  await Bun.sleep(10);
  ok(calls === 2 && exits.length === 0, "a hard stop waits for its release…");
  settle();
  await Bun.sleep(10);
  ok(exits.length === 1 && exits[0] === 130, `…and exits 130 once it settles (${JSON.stringify(exits)})`);
  release = Promise.reject(new Error("release failed"));
  process.emit("SIGINT");
  await Bun.sleep(10);
  ok(exits.length === 2 && exits[1] === 130, "a release that fails still exits 130");
  release = new Promise(() => {});
  process.emit("SIGINT");
  await Bun.sleep(30);
  const early = exits.length;
  await Bun.sleep(80);
  ok(early === 2 && exits.length === 3 && exits[2] === 130, `a release that never settles exits 130 after the grace (${early} → ${exits.length})`);
  uninstall();
  ok(listenerCounts() === before, `the uninstall takes both handlers off (${before} → ${listenerCounts()})`);
}

// ---------------------------------------------------------------------------
// db/lease.ts's passDoor (SMD-5387): the CLI's door, in a child of its own, since
// it exits. A body that installs the handlers through onPass after an await, as an
// engine's run() does, and returns 7 after another: the pool is a connection per
// worker and a spare, opened lazily (a body that queries nothing connects
// nothing); the handlers are on while the body runs and off before the exit; and
// the process exits with the body's code. A body that rejects leaves them off too.
// ---------------------------------------------------------------------------
{
  const probe = `
    import { passDoor } from "./lease.ts";
    const n = () => ["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s)).join(",");
    const before = n();
    let max = -1, during = "";
    process.on("exit", (code) => { console.error(JSON.stringify({ code, before, during, after: n(), max })); });
    await passDoor(${JSON.stringify(AT)}, 3, async (sql, onPass) => { max = sql.options.max; await Bun.sleep(1); onPass(() => null); during = n(); await Bun.sleep(1); return 7; });
  `;
  const door = await counted(["-e", probe]);
  let seenDoor: { code?: number; before?: string; during?: string; after?: string; max?: number } = {};
  try { seenDoor = JSON.parse(door.err.split("\n").filter((l) => l.startsWith(`{"code"`)).at(-1) ?? "{}"); } catch { /* read below as not seen */ }
  const plusOne = (s?: string) => (s ?? "").split(",").map((x) => String(Number(x) + 1)).join(",");
  ok(door.code === 7 && seenDoor.code === 7 && seenDoor.max === 4 && door.seen === 0,
     `passDoor exits with the body's code, its pool a connection per worker and a spare, none opened by a body that queries nothing (exit ${door.code}, max ${seenDoor.max}, ${door.seen} connection(s))`);
  ok(seenDoor.during === plusOne(seenDoor.before) && seenDoor.after === seenDoor.before,
     `…the signal handlers on while the body runs, from its onPass, and off before the exit (SIGINT,SIGTERM listeners ${seenDoor.before} → ${seenDoor.during} → ${seenDoor.after})`);
  const rejecting = probe.replace("await Bun.sleep(1); return 7;", "await Bun.sleep(1); throw new Error(\"body failed\");");
  const failed = await counted(["-e", rejecting]);
  let seenFailed: { before?: string; during?: string; after?: string } = {};
  try { seenFailed = JSON.parse(failed.err.split("\n").filter((l) => l.startsWith(`{"code"`)).at(-1) ?? "{}"); } catch { /* read below as not seen */ }
  ok(rejecting !== probe && failed.code !== 0 && failed.err.includes("body failed") && seenFailed.during === plusOne(seenFailed.before) && seenFailed.after === seenFailed.before,
     `…and a body that rejects fails the process with its error, the handlers off before the exit (exit ${failed.code}, listeners ${seenFailed.before} → ${seenFailed.during} → ${seenFailed.after})`);
}

// ---------------------------------------------------------------------------
// db/claim-run.ts's numbers (SMD-5387): the defaults the claim passes share, the
// engine's own absent workers and timeout, and the lease pair refused before
// --limit and --follow, from run()'s options and from argv alike.
// ---------------------------------------------------------------------------
{
  const { claimEnds, claimNumbers, claimSizes, cliNumbers } = await import("./claim-run.ts");
  const { commandLine, optionReader } = await import("./cli.ts");
  const SPEC = { workers: "one", batch: "one", ttl: "one", heartbeat: "one", timeout: "one", limit: "one", follow: "optional" } as const;
  const read = optionReader(SPEC);
  const show = (v: unknown) => JSON.stringify(v, (_k, x) => (x === undefined ? "undefined" : x));
  const none = claimNumbers(read, {}, { workers: 2, timeout: 300 });
  ok(show(none) === show({ workers: 2, batch: 1, ttl: 900, heartbeat: 60, timeout: 300, limit: 0, follow: 0 }), `run()'s numbers with no option given: the engine's workers and timeout, one row a claim, a 900 s lease beaten every 60 s, no limit, no follow (${show(none)})`);
  const noTimeout = claimNumbers(read, {}, { workers: 1, timeout: null });
  const given = claimNumbers(read, { timeout: 30, workers: 4 }, { workers: 1, timeout: null });
  ok(typeof noTimeout === "object" && noTimeout.timeout === null && noTimeout.workers === 1 && typeof given === "object" && given.timeout === 30 && given.workers === 4,
     `an engine with no timeout of its own keeps none until --timeout is given, and a given number is read (${show(noTimeout)}, ${show(given)})`);
  const derived = claimNumbers(read, { ttl: 10 }, { workers: 2, timeout: 300 });
  ok(typeof derived === "object" && derived.heartbeat === 3, `a lease given alone beats every third of it (${show(derived)})`);
  const order = claimNumbers(read, { ttl: 10, heartbeat: 60, limit: -1, follow: -1 }, { workers: 2, timeout: 300 });
  ok(typeof order === "string" && /^--ttl 10 s cannot cover two heartbeats of --heartbeat 60 s/.test(order), `the lease pair is refused before --limit and --follow (${JSON.stringify(String(order).slice(0, 60))})`);
  const first = claimSizes(read, { workers: 0, batch: 0 }, { workers: 2, timeout: 300 });
  ok(typeof first === "string" && /^--workers/.test(first) && /flags:/.test(first), `the first broken rule is the one refused, with the flag list (${JSON.stringify(String(first).slice(0, 40))})`);
  const endsAlone = claimEnds(read, { limit: 2, follow: 15 }, { ttl: 900, heartbeat: 60 });
  ok(show(endsAlone) === show({ limit: 2, follow: 15 }), `claimEnds reads --limit and --follow once the pair stands (${show(endsAlone)})`);
  const argv = (args: string[], timeout?: number) => cliNumbers(commandLine("x.ts", SPEC, {}, args), { workers: 2, timeout });
  ok(show(argv([], 300)) === show({ workers: 2, batch: 1, ttl: 900, heartbeat: undefined, timeout: 300, limit: undefined, follow: undefined }),
     `the CLI's numbers with no flag given: a heartbeat, a limit and a follow left for run() (${show(argv([], 300))})`);
  const bare = argv(["--follow", "--timeout", "20"]);
  ok(typeof bare === "object" && bare.follow === 15 && bare.timeout === 20 && typeof argv([]) === "object" && (argv([]) as { timeout?: number }).timeout === undefined,
     `a bare --follow polls every 15 s, and a timeout is the one given or, with none of the engine's own, none (${show(bare)})`);
  const pair = argv(["--ttl", "10", "--heartbeat", "60", "--limit", "2"], 300);
  ok(typeof pair === "string" && /^--ttl 10 s cannot cover/.test(pair), `the CLI's lease pair is returned as its refusal, for the CLI to say (${JSON.stringify(String(pair).slice(0, 40))})`);
}

// ---------------------------------------------------------------------------
// db/claim-run.ts's start (SMD-5387 PR 2): the helpers each engine's run builds
// once — a stop before the pass, the start's waits, its refusals — and the
// follower's first probe, the worker key's lookup and the wait at the start.
// ---------------------------------------------------------------------------
{
  const { passStart, chatStartRefusal, startProbe, startIdentity, startWait } = await import("./claim-run.ts");
  const w = capture();
  const started: unknown[] = [];
  const quiet = passStart({ banner: false, summary: false, check: true, onStart: (r) => started.push(r) }, w, { stopped: "STOPPED", waits: false });
  quiet.say("not said");
  const refusedCode = quiet.refused("usage", "  refused line");
  ok(!quiet.stoppedEarly() && quiet.check && !quiet.summary && quiet.admit === undefined && w.outs.length === 0 && refusedCode === 2 && w.errs.join("|") === "  refused line" && JSON.stringify(started) === JSON.stringify([{ ok: false, refused: "usage" }]),
     `passStart: no signal, no stop; the banner off says nothing; a refusal is said, reported to onStart and 2 (${JSON.stringify({ outs: w.outs, errs: w.errs, started })})`);
  const stopped = new AbortController();
  stopped.abort();
  const w2 = capture();
  const early = passStart({ signal: stopped.signal }, w2, { stopped: "STOPPED", waits: true });
  ok(early.stoppedEarly() && early.stoppedWaiting() === 130 && w2.errs.join("|") === "STOPPED|STOPPED" && early.summary && !early.check && early.url === "" && early.banner,
     `…a caller's signal aborted stops the start in the engine's words, and a wait it ended is 130 (${JSON.stringify(w2.errs)})`);
  // atStart: a run that waits out no outage runs the statement once and rejects on its error; a follower's outlasts
  // the database going away, and a stop ends the wait with null.
  const outage = () => Object.assign(new Error("connection closed"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" });
  let tries = 0;
  // A signal that would end a wait, so a start that waited where it should not fails this row rather than the suite's clock.
  const late = new AbortController();
  setTimeout(() => late.abort(), 200);
  const once = passStart({ signal: late.signal }, capture(), { stopped: "STOPPED", waits: false });
  const rejected = await once.atStart(async () => { tries++; throw outage(); }).then(() => "resolved", (e: Error) => e.message);
  const waking = new AbortController();
  const w3 = capture();
  const follower = passStart({ signal: waking.signal }, w3, { stopped: "STOPPED", waits: true });
  let calls = 0;
  const waited = follower.atStart(async () => { calls++; throw outage(); });
  setTimeout(() => waking.abort(), 30);
  const waitedOut = await waited.catch((e: Error) => `threw ${e.message}`);
  ok(rejected === "connection closed" && tries === 1 && waitedOut === null && calls === 1 && /the database is not answering \(connection closed\) — waiting for it/.test(w3.errs.join("|")),
     `…atStart: without waits the statement runs once and rejects; a follower's waits the outage out, said once, and a stop ends it with null (${rejected}, ${tries} try; ${calls} call, ${JSON.stringify(w3.errs)})`);
  const answers = passStart({}, capture(), { stopped: "STOPPED", waits: true });
  ok((await answers.atStart(async () => 7)) === 7, "…and a statement that answers is its answer");
  // chatStartRefusal: the model unserved, named with its knob, and the endpoint refusing are each refused; a probe that
  // found the model up, or got no answer, is not.
  const missing = chatStartRefusal({ state: "missing", why: "404" }, "http://b/v1", { model: "m", knob: "K" });
  const endpoint = chatStartRefusal({ state: "refused", why: "401" }, "http://b/v1", { model: "m", knob: "K" });
  const long = chatStartRefusal({ state: "refused", why: `${"r".repeat(300)}CUT` }, "b", { model: "m", knob: "K" });
  const longMissing = chatStartRefusal({ state: "missing", why: `${"s".repeat(300)}CUT` }, "b", { model: "m", knob: "K" });
  ok(missing === "\n  http://b/v1 does not serve m at start (404).\n  A --follow worker refuses this before it claims anything (SMD-2599): pull the model, or set K to one the provider serves. Once running, a model that goes missing is waited for."
     && long?.includes(`(${"r".repeat(300)}).`) === true && !long?.includes("CUT")
     && endpoint === "\n  http://b/v1 refuses a one-token call at start (401).\n  A --follow worker refuses this before it claims anything (SMD-2599): check the chat endpoint's key (OB1_CHAT_API_KEY, else OB1_LLM_API_KEY) and its base URL (OB1_CHAT_BASE_URL, else OB1_LLM_BASE_URL — an OpenAI-compatible one ends in /v1)."
     && longMissing?.includes(`(${"s".repeat(300)}).`) === true && !longMissing?.includes("CUT")
     && chatStartRefusal({ state: "up" }, "b", { model: "m", knob: "K" }) === null && chatStartRefusal({ state: "out", why: "x" }, "b", { model: "m", knob: "K" }) === null,
     `chatStartRefusal names the model and its knob, refuses the endpoint with its remedy, and cuts a reason at 300 characters on both; up and out refuse nothing (${JSON.stringify(missing?.slice(0, 60))})`);
  // startProbe: a stop before it, 130; no answer, why, for the wait; a refusal, said and 2; an answer, null.
  type Probe = import("./worker-bootstrap.ts").Probe;
  const p = (state: "up" | "out" | "missing") => async (): Promise<Probe> => (state === "up" ? { state } : { state, why: `${state} why` });
  const refuseMissing = async (q: { state: string }) => (q.state === "missing" ? { kind: "model" as const, line: "  not served" } : null);
  const w4 = capture();
  const probeHeard: unknown[] = [];
  const probeSignal = new AbortController().signal;
  const probing = passStart({ signal: probeSignal, onStart: (r) => probeHeard.push(r) }, w4, { stopped: "STOPPED", waits: true });
  let probedWith: AbortSignal | undefined;
  await startProbe(probing, { probe: async (wake) => { probedWith = wake; return { state: "up" }; }, refusal: refuseMissing });
  const out = await startProbe(probing, { probe: p("out"), refusal: refuseMissing });
  const up = await startProbe(probing, { probe: p("up"), refusal: refuseMissing });
  const refusedProbe = await startProbe(probing, { probe: p("missing"), refusal: refuseMissing });
  const stoppedProbe = await startProbe(early, { probe: p("up"), refusal: refuseMissing });
  ok(JSON.stringify(out) === JSON.stringify({ out: "out why" }) && JSON.stringify(up) === JSON.stringify({ out: null }) && JSON.stringify(refusedProbe) === JSON.stringify({ code: 2 }) && w4.errs.join("|") === "  not served" && JSON.stringify(stoppedProbe) === JSON.stringify({ code: 130 })
     && JSON.stringify(probeHeard) === JSON.stringify([{ ok: false, refused: "model" }]) && probedWith === probeSignal,
     `startProbe: no answer is why, an answer null, a refusal said, heard by its kind and 2, a stop before it 130, the probe woken by the caller's signal (${JSON.stringify({ out, up, refusedProbe, stoppedProbe, probeHeard })})`);
  // The first probe answered with nothing refused: said through the caller's stamper in a word of its own, and kept on
  // the start for a follower's own row (SMD-5704). No answer, a refusal and a stop before it say nothing and keep nothing.
  const startWords: string[] = [];
  const word = () => passStart({ stamper: { startAnswered: () => { startWords.push("answered"); }, startWait: (on) => { startWords.push(`wait:${on}`); } } }, capture(), { stopped: "STOPPED", waits: true });
  const kits = { up: word(), out: word(), missing: word(), stopped: passStart({ signal: AbortSignal.abort(), stamper: { startAnswered: () => { startWords.push("answered"); } } }, capture(), { stopped: "STOPPED", waits: true }) };
  await startProbe(kits.up, { probe: p("up"), refusal: refuseMissing });
  const saidUp = startWords.join();
  await startProbe(kits.out, { probe: p("out"), refusal: refuseMissing });
  await startProbe(kits.missing, { probe: p("missing"), refusal: refuseMissing });
  await startProbe(kits.stopped, { probe: p("up"), refusal: refuseMissing });
  ok(saidUp === "answered" && startWords.join() === "answered" && kits.up.providerAnswered && !kits.out.providerAnswered && !kits.missing.providerAnswered && !kits.stopped.providerAnswered,
     `startProbe: an answer that refuses nothing is said once in the stamper's own word and kept on the start; no answer, a refusal and a stop say and keep nothing (${startWords.join()}; ${Object.entries(kits).map(([k, v]) => `${k}:${v.providerAnswered}`)})`);
  // startIdentity, with no database: no key warns in the banner's words (none with the banner off) and resolves no one;
  // a key without MCP_ACCESS_KEYS is refused as identity; a stop before it is 130.
  const w5 = capture();
  const none = await startIdentity(passStart({}, w5, { stopped: "STOPPED", waits: true }), { env: {}, follow: true, noKey: "  no key", regate: null });
  const w6 = capture();
  const unbannered = await startIdentity(passStart({ banner: false }, w6, { stopped: "STOPPED", waits: true }), { env: {}, follow: false, noKey: "  no key", regate: null });
  const w7 = capture();
  const kinds: unknown[] = [];
  const unchecked = await startIdentity(passStart({ url: "postgres://u@127.0.0.1:1/x", onStart: (r) => kinds.push(r) }, w7, { stopped: "STOPPED", waits: false }), { env: { OB1_WORKER_KEY: "k" }, follow: false, noKey: "  no key", regate: null });
  const stoppedId = await startIdentity(early, { env: {}, follow: false, noKey: "  no key", regate: null });
  ok(JSON.stringify(none) === JSON.stringify({ agentId: null }) && w5.errs.join("|") === "  no key" && w6.errs.length === 0 && JSON.stringify(unbannered) === JSON.stringify({ agentId: null })
     && JSON.stringify(unchecked) === JSON.stringify({ code: 2 }) && /MCP_ACCESS_KEYS is not/.test(w7.errs.join("|")) && JSON.stringify(kinds) === JSON.stringify([{ ok: false, refused: "identity" }]) && JSON.stringify(stoppedId) === JSON.stringify({ code: 130 }),
     `startIdentity: no key warns (not with the banner off) and resolves no one; a key it cannot check is refused as identity; a stop is 130 (${JSON.stringify({ none, unchecked, stoppedId, errs: w7.errs.map((l) => l.slice(0, 40)) })})`);
  // The worker key's lookup, still without a database: a key listed in MCP_ACCESS_KEYS whose lookup cannot connect.
  // A one-shot run's warns and resolves no name; a follower's start waits the outage out, and a stop ends it, 130.
  // (Each call's rejection is caught, so a lookup that throws where it should warn fails its row, not the suite.)
  // Unresolved, the egress gate is asked again: its refusal is said in the gate's words and heard as the lookup's,
  // which a scheduler retries; a gate that admits, or none to ask (a review), goes on.
  const { hashKey } = await import("../server-portable/auth.ts");
  const keyEnv = { OB1_WORKER_KEY: "raw-key", MCP_ACCESS_KEYS: `laptop:write:${hashKey("raw-key")}` };
  const closed = "postgres://u@127.0.0.1:1/x";
  let asked = 0;
  const regateHeard: unknown[] = [];
  const w9 = capture();
  const regated = await startIdentity(passStart({ url: closed, onStart: (r) => regateHeard.push(r) }, w9, { stopped: "STOPPED", waits: false }), {
    env: keyEnv, follow: false, noKey: "  no key", regate: { verb: "extracted", refusal: () => { asked++; return "the policy refuses"; } },
  }).catch((e: Error) => `threw ${e.message}`);
  const passed = await startIdentity(passStart({ url: closed }, capture(), { stopped: "STOPPED", waits: false }), { env: keyEnv, follow: false, noKey: "  no key", regate: { verb: "judged", refusal: () => null } }).catch((e: Error) => `threw ${e.message}`);
  const unasked = await startIdentity(passStart({ url: closed }, capture(), { stopped: "STOPPED", waits: false }), { env: keyEnv, follow: false, noKey: "  no key", regate: null }).catch((e: Error) => `threw ${e.message}`);
  ok(JSON.stringify(regated) === JSON.stringify({ code: 2 }) && asked === 1 && JSON.stringify(regateHeard) === JSON.stringify([{ ok: false, refused: "lookup" }])
     && w9.errs.some((l) => l === "\n  Nothing would be extracted: the policy refuses — the worker key did not resolve, so the pass carries no actor for an actor: term to name.")
     && JSON.stringify(passed) === JSON.stringify({ agentId: null }) && JSON.stringify(unasked) === JSON.stringify({ agentId: null })
     && w9.errs.some((l) => /^  ⚠  could not resolve the worker's identity \(.*\); rows will carry no agent id$/.test(l)),
     `startIdentity: a one-shot run's lookup that cannot connect warns and resolves no name; a key that did not resolve asks the gate again, its refusal heard as the lookup's in the gate's words; a gate that admits, or none, goes on (${JSON.stringify({ regated, asked, regateHeard, passed, unasked })})`);
  const lookupStop = new AbortController();
  const w10 = capture();
  const waitingLookup = startIdentity(passStart({ url: closed, signal: lookupStop.signal }, w10, { stopped: "STOPPED", waits: true }), { env: keyEnv, follow: true, noKey: "  no key", regate: null });
  setTimeout(() => lookupStop.abort(), 100);
  const waitedLookup = await waitingLookup.catch((e: Error) => `threw ${e.message}`);
  ok(JSON.stringify(waitedLookup) === JSON.stringify({ code: 130 }) && /the database is not answering .* — waiting for it/.test(w10.errs.join("|")) && w10.errs.at(-1) === "STOPPED",
     `…a follower's lookup waits the database out where its start waits, and a stop ends the wait, 130 (${JSON.stringify(waitedLookup)}, ${JSON.stringify(w10.errs.map((l) => l.slice(0, 60)))})`);
  // A read-scope worker key (SMD-2667): refused as identity, 2, before the lookup — a follower's start that asked the
  // closed port would wait the outage out until the stop, 130, and say so.
  const readStop = new AbortController();
  const w11 = capture();
  const readHeard: unknown[] = [];
  setTimeout(() => readStop.abort(), 200);
  const readKey = await startIdentity(passStart({ url: closed, signal: readStop.signal, onStart: (r) => readHeard.push(r) }, w11, { stopped: "STOPPED", waits: true }), {
    env: { OB1_WORKER_KEY: "raw-key", MCP_ACCESS_KEYS: `reader:read:${hashKey("raw-key")}` }, follow: true, noKey: "  no key", regate: { verb: "extracted", refusal: () => "the policy refuses" },
  }).catch((e: Error) => `threw ${e.message}`);
  ok(JSON.stringify(readKey) === JSON.stringify({ code: 2 }) && JSON.stringify(readHeard) === JSON.stringify([{ ok: false, refused: "identity" }])
     && /OB1_WORKER_KEY is "reader", a read-scope key/.test(w11.errs.join("|")) && !/waiting for it|STOPPED/.test(w11.errs.join("|")) && w11.outs.length === 0,
     `startIdentity: a read-scope worker key is refused as identity, 2, the registry not asked — no wait, no agent line (${JSON.stringify({ readKey, readHeard, errs: w11.errs.map((l) => l.trim().slice(0, 60)) })})`);
  // startWait: nothing to wait for, null; an answer, null and said; a refusal of what answered, heard by its kind and
  // 2; a stop, 130; said through the caller's stamper while it lasts. The wait's sleep is the suite's: no wall clock.
  const w8 = capture();
  // Each word with whether the provider answered and nothing refused (SMD-5704); with nothing to wait for the wait says nothing.
  const stamps: string[] = [];
  const waitHeard: unknown[] = [];
  const waitKit = passStart({ stamper: { startWait: (on, answered) => { stamps.push(`${on}:${answered}`); }, startAnswered: () => { stamps.push("answered at once"); } }, onStart: (r) => waitHeard.push(r) }, w8, { stopped: "STOPPED", waits: true });
  const instant = async () => {};
  const nothing = await startWait(waitKit, { why: null, model: "m", base: "b", probe: p("up"), refusal: refuseMissing, sleep: instant });
  const keptNothing = waitKit.providerAnswered;
  const answered = await startWait(waitKit, { why: "down", model: "m", base: "b", probe: p("up"), refusal: refuseMissing, sleep: instant });
  const keptAnswer = waitKit.providerAnswered;
  const refusedKit = passStart({ stamper: { startWait: (on, a) => { stamps.push(`${on}:${a}`); } }, onStart: (r) => waitHeard.push(r) }, w8, { stopped: "STOPPED", waits: true });
  const refusedWait = await startWait(refusedKit, { why: "down", model: "m", base: "b", probe: p("missing"), refusal: refuseMissing, sleep: instant });
  const saidBefore = w2.errs.length;
  // The probe answers after fifty calls: a wait that ignored the stop would end there, failing this row, rather than
  // spin on the instant sleep for ever.
  let outCalls = 0;
  const outThenUp = async (): Promise<Probe> => (++outCalls > 50 ? { state: "up" } : { state: "out", why: "still down" });
  const stoppedWait = await startWait(early, { why: "down", model: "m", base: "b", probe: outThenUp, refusal: refuseMissing, sleep: instant });
  const saidAtStop = w2.errs.slice(saidBefore);
  // A wait a stop ends is unsaid as not answered.
  const stoppedStamps: string[] = [];
  const stoppedKit = passStart({ stamper: { startWait: (on, answered) => { stoppedStamps.push(`${on}:${answered}`); } }, signal: AbortSignal.abort() }, capture(), { stopped: "STOPPED", waits: true });
  await startWait(stoppedKit, { why: "down", model: "m", base: "b", probe: async (): Promise<Probe> => ({ state: "out", why: "still down" }), refusal: refuseMissing, sleep: instant });
  ok(nothing === null && answered === null && refusedWait === 2 && stoppedWait === 130
     && /the provider is not answering at start \(down\) — the follower claims nothing until it does; it calls m at b for one token/.test(w8.errs[0] ?? "") && /the provider answers after/.test(w8.outs.join("|"))
     && JSON.stringify(waitHeard) === JSON.stringify([{ ok: false, refused: "model" }]) && w8.errs.includes("  not served") && JSON.stringify(stamps) === JSON.stringify(["true:undefined", "false:true", "true:undefined", "false:false"]) && JSON.stringify(stoppedStamps) === JSON.stringify(["true:undefined", "false:false"])
     && !keptNothing && keptAnswer && !refusedKit.providerAnswered && !stoppedKit.providerAnswered
     && saidAtStop.at(-1) === "STOPPED" && saidAtStop.filter((l) => l === "STOPPED").length === 1,
     `startWait: nothing to wait for and an answer go on, a refusal is said, heard by its kind and 2, a stop 130 with the engine's line, each said in the follower's words and through the stamper, with whether the provider answered and refused nothing, which the start keeps: a wait ended on a refusal or a stop is no answer (${JSON.stringify({ nothing, answered, refusedWait, stoppedWait, waitHeard, stamps, stoppedStamps, saidAtStop })})`);
}

// ---------------------------------------------------------------------------
// db/claim-run.ts's stop (SMD-5387 PR 3): the first stop, the hard stop and its
// release, the engines' two differences (`once`, `hardFirst`), a stop after the
// run returned, the caller's signal as a first stop, a writer that throws at
// either line, and the pass's halt.
// ---------------------------------------------------------------------------
{
  const { PassStops } = await import("./claim-run.ts");
  /** A PassStops with a recording writer and release, and the order its signals were aborted in. */
  const make = (o: { once: boolean; hardFirst: boolean; detach?: AbortSignal }) => {
    const errs: string[] = [], asides: string[] = [], released: (boolean | undefined)[] = [], order: string[] = [];
    const stops = new PassStops({
      detach: o.detach ?? new AbortController().signal, ttl: 777,
      err: (l) => errs.push(l), errAside: (l) => asides.push(l),
      release: async (how) => { released.push(how?.cut); return "released"; },
      once: o.once, hardFirst: o.hardFirst,
    });
    for (const [name, c] of [["stop", stops.onStop], ["hard", stops.onHardStop], ["halt", stops.halt]] as const) c.signal.addEventListener("abort", () => order.push(name));
    return { stops, errs, asides, released, order };
  };
  const first = make({ once: true, hardFirst: true });
  const firstStop = first.stops.stop();
  ok(firstStop === null && first.stops.stopping && !first.stops.hardStopped && first.stops.onStop.signal.aborted && first.stops.halt.signal.aborted && !first.stops.onHardStop.signal.aborted
     && first.errs.join("|") === "\n  stopping after the current thought; unfinished claims go back to the pool (again to exit now)" && first.released.length === 0,
     `PassStops: a first stop sets stopping, aborts onStop and halt, not onHardStop, says it and releases nothing (${JSON.stringify(first.errs)})`);
  const hard = first.stops.stop({ cut: true });
  const hardAgain = first.stops.stop();
  ok(hard instanceof Promise && (await hard) === "released" && hardAgain === hard && first.stops.hardStopped && first.stops.onHardStop.signal.aborted
     && JSON.stringify(first.released) === JSON.stringify([true]) && first.errs.at(-1) === "\n  second signal — exiting now; leases not returned in time expire within 777 s" && first.errs.length === 2,
     `…a second is the hard stop: hardStopped, onHardStop aborted, the leases released with the stop's cut, said once; with once, a third returns the same release (${JSON.stringify({ released: first.released, errs: first.errs.length })})`);
  const again = make({ once: false, hardFirst: true });
  again.stops.stop();
  const one = again.stops.stop(), two = again.stops.stop();
  ok(one instanceof Promise && two instanceof Promise && one !== two && JSON.stringify(again.released) === JSON.stringify([undefined, undefined]) && again.errs.length === 3,
     `…without once, a second hard call releases again and says so again, each with no cut, as the stop gave none (${JSON.stringify(again.released)})`);
  // The order the hard stop aborts its signals in: onHardStop first where hardFirst, onStop first otherwise. A
  // first stop would abort onStop and halt early, so the row sets `stopping` and calls the hard stop alone.
  const hardFirst = make({ once: true, hardFirst: true }), stopFirst = make({ once: true, hardFirst: false });
  hardFirst.stops.stopping = true;
  stopFirst.stops.stopping = true;
  hardFirst.stops.stop();
  stopFirst.stops.stop();
  ok(JSON.stringify(hardFirst.order) === JSON.stringify(["hard", "stop", "halt"]) && JSON.stringify(stopFirst.order) === JSON.stringify(["stop", "hard", "halt"]),
     `…the hard stop aborts onHardStop then onStop where hardFirst, onStop then onHardStop otherwise, then halt (${JSON.stringify(hardFirst.order)}, ${JSON.stringify(stopFirst.order)})`);
  const returned = new AbortController();
  returned.abort();
  const late = make({ once: true, hardFirst: true, detach: returned.signal });
  ok(late.stops.stop() === null && !late.stops.stopping && late.errs.length === 0, "…after the run has returned there is no pass to stop: null, nothing set or said");
  // The caller's signal: a first stop in words that promise no second, said aside; none once stopping; and none after
  // the run returned, the listener gone with `detach`.
  const caller = new AbortController(), runEnds = new AbortController();
  const heard = make({ once: true, hardFirst: true, detach: runEnds.signal });
  heard.stops.hearCaller(caller.signal);
  caller.abort();
  const asideOnce = [...heard.asides];
  heard.stops.abort();
  const stoppedFirst = make({ once: true, hardFirst: true });
  stoppedFirst.stops.stop();
  stoppedFirst.stops.abort();
  const gone = new AbortController(), goneEnds = new AbortController();
  const afterRun = make({ once: true, hardFirst: true, detach: goneEnds.signal });
  afterRun.stops.hearCaller(gone.signal);
  goneEnds.abort();
  gone.abort();
  ok(JSON.stringify(asideOnce) === JSON.stringify(["\n  stopping after the current thought; unfinished claims go back to the pool"]) && heard.stops.stopping && heard.stops.halt.signal.aborted && heard.stops.onStop.signal.aborted && !heard.stops.onHardStop.signal.aborted && !heard.stops.hardStopped && heard.errs.length === 0
     && heard.asides.length === 1 && stoppedFirst.asides.length === 0 && !afterRun.stops.stopping && afterRun.asides.length === 0,
     `…the caller's signal is a first stop alone, said aside in words that promise no second; none once stopping, and none after the run returned (${JSON.stringify({ asideOnce, again: heard.asides.length, afterRun: afterRun.stops.stopping })})`);
  // A writer that throws at the second signal's line: the release was started before the line, and with once kept
  // before it, so a hard call after the throw returns that release and releases nothing again.
  // (Each call is caught, so an order or a memo gone wrong fails this row rather than the suite.)
  const throwingReleased: (boolean | undefined)[] = [];
  const throwingStops = new PassStops({
    detach: new AbortController().signal, ttl: 900, errAside: () => {},
    err: (l) => { if (l.includes("second signal")) throw new Error("writer failed"); },
    release: async (how) => { throwingReleased.push(how?.cut); return "released"; }, once: true, hardFirst: true,
  });
  throwingStops.stop();
  const tryStop = (): { result?: Promise<unknown> | null; thrown?: string } => {
    try { return { result: throwingStops.stop() }; } catch (e) { return { thrown: (e as Error).message }; }
  };
  // A new pass's halt, as a run makes one, so the hard stop's own abort of it shows.
  throwingStops.halt = new AbortController();
  const atThrow = tryStop();
  const releasedAtThrow = throwingReleased.length;
  const stateAtThrow = { hard: throwingStops.hardStopped, onHardStop: throwingStops.onHardStop.signal.aborted, halt: throwingStops.halt.signal.aborted };
  const afterThrow = tryStop();
  const afterSettled = afterThrow.result instanceof Promise ? await afterThrow.result : afterThrow.result;
  ok(atThrow.thrown === "writer failed" && releasedAtThrow === 1 && stateAtThrow.hard && stateAtThrow.onHardStop && stateAtThrow.halt && afterThrow.thrown === undefined && afterSettled === "released" && throwingReleased.length === 1,
     `…a writer that throws at the second signal's line keeps no lease and stops the workers: the hard stop's state was set and the release had started, and with once the next hard call returns it, releasing nothing again (${JSON.stringify({ atThrow, releasedAtThrow, stateAtThrow, afterThrow: afterThrow.thrown ?? "returned", released: throwingReleased.length })})`);
  // The hard stop's state under each pair of options the engines pass (consolidation's, extraction's, re-tag's, and
  // the fourth): hardStopped, both signals and the pass's halt aborted, and the stop's cut handed to the release.
  const configs = [[false, true], [true, false], [true, true], [false, false]] as const;
  const underEach = configs.map(([once, hardFirst]) => {
    const c = make({ once, hardFirst });
    c.stops.stop();
    c.stops.halt = new AbortController();
    c.stops.stop({ cut: true });
    return { once, hardFirst, ok: c.stops.hardStopped && c.stops.onStop.signal.aborted && c.stops.onHardStop.signal.aborted && c.stops.halt.signal.aborted && JSON.stringify(c.released) === JSON.stringify([true]) };
  });
  ok(underEach.every((u) => u.ok), `…the hard stop sets its state, aborts both signals and the pass's halt, and hands the cut on, under each pair of once and hardFirst (${JSON.stringify(underEach)})`);
  // A writer that throws at the first stop's line: the state was set before it, so the run stops claiming, and the
  // operator's next signal is the hard stop.
  const firstThrows = new PassStops({
    detach: new AbortController().signal, ttl: 777, errAside: () => {}, release: async () => "released", once: true, hardFirst: true,
    err: (l) => { if (l.includes("stopping after the current thought")) throw new Error("writer failed"); },
  });
  let firstThrown = "";
  try { firstThrows.stop(); } catch (e) { firstThrown = (e as Error).message; }
  const firstState = { stopping: firstThrows.stopping, onStop: firstThrows.onStop.signal.aborted, halt: firstThrows.halt.signal.aborted };
  // Caught too: a first stop again would throw again, and this row would end the suite.
  let nextIsHard: Promise<unknown> | null | string = null;
  try { nextIsHard = firstThrows.stop(); } catch (e) { nextIsHard = `threw ${(e as Error).message}`; }
  ok(firstThrown === "writer failed" && firstState.stopping && firstState.onStop && firstState.halt && nextIsHard instanceof Promise && firstThrows.hardStopped,
     `…a writer that throws at the first stop's line finds its state already set: the run stops claiming, and the next signal is the hard stop (${JSON.stringify({ firstThrown, firstState, hard: firstThrows.hardStopped })})`);
  // The pass's halt, made new for each pass: the stop aborts the current one; and a hard call after the run returned,
  // while stopping, is refused as a first one is.
  const passes = make({ once: true, hardFirst: true });
  const firstHalt = passes.stops.halt;
  firstHalt.abort();
  passes.stops.halt = new AbortController();
  passes.stops.stop();
  const ended = new AbortController();
  const endedRun = make({ once: true, hardFirst: true, detach: ended.signal });
  endedRun.stops.stop();
  const keptRelease = endedRun.stops.stop();
  ended.abort();
  ok(passes.stops.halt !== firstHalt && passes.stops.halt.signal.aborted && keptRelease instanceof Promise && endedRun.stops.stop() === null && endedRun.released.length === 1,
     `…the stop aborts the pass's current halt, and after the run returned a hard call is refused, the release kept under once not returned again (${JSON.stringify({ halt: passes.stops.halt.signal.aborted, released: endedRun.released.length })})`);
}

// ---------------------------------------------------------------------------
// db/claim-run.ts's passes (SMD-5387 PR 4): the follower's row, the passes it
// stamps and polls with their own halt, end, gate and leases' return, the
// workers, the progress line and the summary's closing lines; and
// claim-loop.ts's callFault, the end of a thought's call loop.
// ---------------------------------------------------------------------------
{
  const { failedRows, FollowedPasses, followerStamper, leftInPool, passWorkers, PassStops, rateProgress, stoppedForDatabase, workersBanner } = await import("./claim-run.ts");
  const { callFault } = await import("./claim-loop.ts");
  const { AbortedInHand } = await import("./lease.ts");
  type Stamper = import("./pass-stamp.ts").PassStamper;
  type Block = import("./pass-stamp.ts").MalformedBlock;
  /** A Bun SQL stand-in: each statement answers `answer`'s rows (or throws), and is kept. */
  const fakeSql = (answer: () => unknown[]) => {
    const said: string[] = [];
    const values: unknown[][] = [];
    const sql = (async (strings: TemplateStringsArray, ...given: unknown[]) => {
      said.push(strings.join("?").replace(/\s+/g, " ").trim());
      values.push(given);
      return answer();
    }) as unknown as import("bun").SQL;
    return { sql, said, values };
  };
  /** A stamper that records what it is told, and in `timeline` when `during` is entered and each write lands. */
  const recorder = (timeline: string[] = []) => {
    const words: string[] = [];
    const stamper = {
      key: "heartbeat:test",
      // Each lands a moment after it is called, as a row's write does, so a write the code does not await is missing.
      stamp: async (o: string, m?: Block | null) => { await Bun.sleep(1); const w = `stamp:${o}${m === undefined ? "" : `:${JSON.stringify(m)}`}`; words.push(w); timeline.push(w); },
      end: async (o: string, m?: Block | null) => { await Bun.sleep(1); const w = `end:${o}${m === undefined ? "" : `:${JSON.stringify(m)}`}`; words.push(w); timeline.push(w); },
      during: async <T>(p: Promise<T>) => { words.push("during"); timeline.push("during"); return p; },
      alive: async () => {},
      refused: (why: string) => { words.push(`refused:${why}`); },
    } as unknown as Stamper;
    return { stamper, words };
  };
  const stops = () => new PassStops({ detach: new AbortController().signal, ttl: 777, err: () => {}, errAside: () => {}, release: async () => "released", once: true, hardFirst: true });

  // followerStamper: the caller's stamper under --follow, none for a one-shot run, the engine's own row otherwise,
  // whose first failed write is said in the default words or the engine's own.
  const given = recorder().stamper;
  const failing = fakeSql(() => { throw new Error("permission denied for table ob1_config\nDETAIL: more"); });
  const errs: string[] = [];
  const own = followerStamper({ sql: failing.sql, worker: "consolidate", job: "consolidate:j", follow: 300, stamper: undefined, err: (l) => errs.push(l) });
  await own?.stamp("ok");
  const ownLines: string[] = [];
  const custom = followerStamper({ sql: failing.sql, worker: "retag", job: "retag:j", follow: 5, stamper: undefined, err: () => {}, onError: (e) => ownLines.push(e.message.split("\n")[0]) });
  await custom?.stamp("ok");
  ok(followerStamper({ sql: failing.sql, worker: "consolidate", job: "j", follow: 5, stamper: given, err: () => {} }) === given
     && followerStamper({ sql: failing.sql, worker: "consolidate", job: "j", follow: 0, stamper: given, err: () => {} }) === null
     && followerStamper({ sql: failing.sql, worker: "consolidate", job: "j", follow: 5, stamper: null, err: () => {} }) === null
     && followerStamper({ sql: failing.sql, worker: "consolidate", job: "j", follow: 0, stamper: undefined, err: () => {} }) === null
     && own?.key === "heartbeat:consolidate:j" && failing.said.some((q) => q.startsWith("INSERT INTO ob1_config"))
     && (JSON.parse(String(failing.values[0]?.[1] ?? "{}")) as { every_s?: number }).every_s === 300
     && JSON.stringify(errs) === JSON.stringify(["  heartbeat heartbeat:consolidate:j not written: permission denied for table ob1_config — a role needs the worker grant group (INSERT, UPDATE on ob1_config); the follower goes on"])
     && custom?.key === "heartbeat:retag:j" && JSON.stringify(ownLines) === JSON.stringify(["permission denied for table ob1_config"]),
     `followerStamper: the caller's stamper under --follow, none without --follow or given none, else the engine's own row, its interval the follower's, its failed write said in the default words or the engine's (${JSON.stringify({ errs, ownLines, key: own?.key, value: failing.values[0]?.[1] })})`);

  /** A FollowedPasses over a recording pass, stamper and wait; `pass` stands in for the engine's, handed `seen`. */
  const passesWith = (o: { follow: number; own?: boolean; gateEachPass?: boolean; admit?: import("./lease.ts").Admit; atGate?: () => Promise<string>; block?: () => Block | null; pass?: (seen: string[]) => Promise<string>; stamped?: boolean }) => {
    const timeline: string[] = [];
    const r = recorder(timeline);
    const s = stops();
    const seen: string[] = [];
    let providerStops = 0;
    let idle = false;
    const outage = { reason: null as string | null };
    const p = new FollowedPasses<string>({
      stamper: o.stamped === false ? null : r.stamper, own: o.own ?? true, follow: o.follow, stops: s, sql: fakeSql(() => [{ "?column?": 1 }]).sql, writer: { out: (l) => seen.push(`out:${l}`), err: (l) => seen.push(`err:${l}`) },
      pass: async () => { seen.push("pass"); return o.pass ? o.pass(seen) : "counts"; },
      unreturned: { returnAll: async () => { seen.push("returnAll"); timeline.push("return:start"); await Bun.sleep(1); timeline.push("return:end"); } },
      providerStops: () => providerStops, idle: () => idle, outage,
      waitForProvider: async (wake) => { seen.push(`wait:${wake === s.onStop.signal}`); },
      block: o.block, admit: o.admit, gateEachPass: o.gateEachPass ?? false, atGate: o.atGate ?? (async () => "at gate"),
    });
    return { p, s, words: r.words, seen, timeline, outage, setStops: (n: number) => { providerStops = n; }, setIdle: (v: boolean) => { idle = v; } };
  };

  // A pass: its own halt, then the leases' return, then the pass, inside the row's `during`; and under the admit gate
  // its own end and gate, made anew, the gate waking on the end, the first stop and the halt.
  const one = passesWith({ follow: 0 });
  const firstHalt = one.s.halt;
  const counts = await one.p.followed();
  ok(counts === "counts" && one.s.halt !== firstHalt && JSON.stringify(one.seen) === JSON.stringify(["returnAll", "pass"]) && one.words[0] === "during"
     && JSON.stringify(one.timeline) === JSON.stringify(["return:start", "during", "return:end"]) && one.p.gate === one.s.onStop.signal,
     `FollowedPasses: a pass makes its own halt, returns the leases, then runs, the return and the pass inside the row's during; ungated, the gate is the first stop's (${JSON.stringify({ seen: one.seen, words: one.words, timeline: one.timeline })})`);
  const asked: AbortSignal[] = [];
  const open: import("./lease.ts").Admit = async (signal) => { asked.push(signal); };
  const gated = passesWith({ follow: 0, gateEachPass: true, admit: open, pass: async (seen) => { seen.push(`halt-new:${gated.s.halt !== gatedHalt}`); return "counts"; } });
  const gatedHalt = gated.s.halt;
  const firstEnds = gated.p.ends;
  await gated.p.followed();
  const passGate = gated.p.gate;
  const endsBefore = passGate.aborted;
  gated.p.ends.abort();
  ok(asked.length === 1 && asked[0] === passGate && gated.p.ends !== firstEnds && !endsBefore && passGate.aborted && JSON.stringify(gated.seen) === JSON.stringify(["returnAll", "pass", "halt-new:true"]),
     `…with gateEachPass, each pass makes its own end and gate, the admit gate asked on it after the leases' return, and the pass's end aborts it (${JSON.stringify({ asked: asked.length, seen: gated.seen })})`);
  const haltWakes = passesWith({ follow: 0, gateEachPass: true });
  await haltWakes.p.followed();
  const haltGate = haltWakes.p.gate;
  haltWakes.s.halt.abort();
  const stopWakes = passesWith({ follow: 0, gateEachPass: true });
  await stopWakes.p.followed();
  const stopGate = stopWakes.p.gate;
  stopWakes.s.stop();
  const notGated = passesWith({ follow: 0, gateEachPass: false, admit: open });
  await notGated.p.followed();
  ok(haltGate.aborted && stopGate.aborted && notGated.p.gate === notGated.s.onStop.signal && asked.length === 2 && asked[1] === notGated.s.onStop.signal,
     `…the gate wakes on the pass's halt and on the first stop; ungated it is the first stop's, which the admit gate is asked on (${JSON.stringify({ halt: haltGate.aborted, stop: stopGate.aborted })})`);
  /** A gate that stays closed until its signal aborts, as liveGate's does: one already aborted refuses at once. */
  const shut: import("./lease.ts").Admit = (signal) => new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("stopped"));
    else signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  });
  const atGate = passesWith({ follow: 0, gateEachPass: true, admit: shut });
  const waiting = atGate.p.followed();
  await Bun.sleep(5);
  atGate.s.stop();
  const atGateCounts = await waiting;
  ok(atGateCounts === "at gate" && JSON.stringify(atGate.seen) === JSON.stringify(["returnAll"]),
     `…a stop while the pass waits at the admit gate ends it with no pass: the engine's counts for it (${JSON.stringify({ atGateCounts, seen: atGate.seen })})`);
  // A stop before the pass begins: its new halt is not aborted, so the first stop alone wakes the gate, at once.
  const stoppedFirst = passesWith({ follow: 0, gateEachPass: true, admit: shut });
  stoppedFirst.s.stop();
  const stoppedFirstCounts = await Promise.race([stoppedFirst.p.followed(), Bun.sleep(500).then(() => "still waiting")]);
  ok(stoppedFirstCounts === "at gate" && !stoppedFirst.s.halt.signal.aborted,
     `…a stop before the pass begins wakes its admit gate at once, through the first stop: the pass's new halt is not aborted (${JSON.stringify({ stoppedFirstCounts })})`);

  // The pass's word: failed when a worker stopped on the provider during it, ok for one with work, kept by an idle one.
  const worded = passesWith({ follow: 0 });
  worded.setStops(0);
  await worded.p.followed();
  const afterWork = worded.p.outcome;
  // Each pass says itself whether it was idle, as an engine's pass sets lastPassIdle as it runs.
  const idleSteps = [false, true, false];
  let wordPass = 0;
  const stopping = passesWith({ follow: 0, pass: async () => { stopping.setIdle(idleSteps[wordPass++]); stopping.setStops(1); return "counts"; } });
  await stopping.p.followed();
  await stopping.p.followed();
  const keptIdle = stopping.p.outcome;
  await stopping.p.followed();
  ok(afterWork === "ok" && keptIdle === "failed" && stopping.p.outcome === "ok" && wordPass === 3,
     `…a pass's word: failed when a worker stopped on the provider, kept by an idle pass, ok for one with work (${JSON.stringify({ afterWork, keptIdle, last: stopping.p.outcome })})`);

  // A pass that throws: the row ended failed and the error thrown, but a database outage under --follow is no end.
  const thrower = passesWith({ follow: 0, block: () => ({ answers: 1, bad: 1, alarm: true }), pass: async () => { throw new Error("boom"); } });
  const thrown = await thrower.p.followed().then(() => "returned", (e: Error) => e.message);
  const outageErr = Object.assign(new Error("Connection closed"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" });
  const down = passesWith({ follow: 5, pass: async () => { throw outageErr; } });
  down.s.stop();
  const downCounts = await down.p.followed();
  // The wait wakes on the first stop alone: a pass's halt, which a worker's provider outage aborts, ends no wait.
  const haltDown = passesWith({ follow: 5, pass: async () => { throw outageErr; } });
  haltDown.s.halt.abort();
  const haltWait = await Promise.race([haltDown.p.followed().then((c) => `returned ${c}`), Bun.sleep(300).then(() => "still waiting")]);
  haltDown.s.stop();
  const oneShotDown = passesWith({ follow: 0, pass: async () => { throw outageErr; } });
  const oneShot = await Promise.race([oneShotDown.p.followed().then(() => "returned", (e: Error) => e.message), Bun.sleep(300).then(() => "still waiting")]);
  oneShotDown.s.stop();
  ok(thrown === "boom" && JSON.stringify(thrower.words) === JSON.stringify(["during", "end:failed"]) && downCounts === null && !down.words.includes("end:failed")
     && oneShot === "Connection closed" && oneShotDown.words.includes("end:failed") && haltWait === "still waiting",
     `…a pass that throws ends the row failed, with no block, and rejects; a database outage under --follow ends no row, and a stop during its wait gives null, the pass's halt aborted not; without --follow it ends the run (${JSON.stringify({ thrown, words: thrower.words, downCounts, downWords: down.words, oneShot, haltWait })})`);

  // A worker found the provider not answering: the row stamped failed with the block, and the engine's wait inside
  // `during`, woken by the first stop; nothing when no outage stands or the pass is stopping.
  const block: Block = { answers: 4, bad: 1, alarm: false };
  const waited = passesWith({ follow: 5, block: () => block, pass: async () => { waited.outage.reason = "down"; return "counts"; } });
  await waited.p.followed();
  const noOutage = passesWith({ follow: 5 });
  await noOutage.p.followed();
  const stoppedOutage = passesWith({ follow: 5, pass: async () => { stoppedOutage.outage.reason = "down"; stoppedOutage.s.stop(); return "counts"; } });
  await stoppedOutage.p.followed();
  ok(JSON.stringify(waited.words) === JSON.stringify(["during", `stamp:failed:${JSON.stringify(block)}`, "during"]) && waited.seen.includes("wait:true")
     && !noOutage.seen.some((l) => l.startsWith("wait")) && !stoppedOutage.seen.some((l) => l.startsWith("wait")),
     `…after a pass a worker found the provider down: stamped failed with the block, then the engine's wait inside during, on the first stop's signal; none without an outage or once stopping (${JSON.stringify({ words: waited.words, seen: waited.seen })})`);

  // The polls: each pass stamped with its word and block, the first's included; beforePass before each poll's pass
  // and afterPass after each pass, the first's included; pollNow runs the next at once; a stop or --limit ends them.
  const order: string[] = [];
  let passesRun = 0;
  // Each afterPass judges a block, as extraction's does, so a stamp shows whether it came after it; the second pass
  // stops a worker on the provider, so its stamp says failed. A stop after the fifth pass bounds the row: one that did
  // not read --limit fails it rather than polling for ever.
  let judgedBlocks = 0;
  const polled = passesWith({
    follow: 5, block: () => ({ answers: judgedBlocks, bad: 0, alarm: false }),
    pass: async () => { passesRun++; polled.p.pollNow = true; if (passesRun === 2) polled.setStops(1); order.push(`pass${passesRun}`); if (passesRun >= 5) polled.s.stop(); return `c${passesRun}`; },
  });
  const firstCounts = await polled.p.followed();
  const t0 = Date.now();
  const last = await polled.p.poll(firstCounts, {
    limitReached: () => passesRun >= 3,
    // beforePass takes a while, so a pass that did not wait for it starts first.
    beforePass: async () => { polled.timeline.push("before:start"); await Bun.sleep(20); order.push("before"); polled.timeline.push("before"); },
    afterPass: () => { judgedBlocks++; order.push("after"); polled.timeline.push("after"); },
  });
  // Each stamp has landed before the poll goes on: after its afterPass, before the next beforePass begins.
  const hooksAndStamps = polled.timeline.filter((e) => /^(after|before|stamp)/.test(e)).map((e) => e.startsWith("stamp:") ? e.split(":")[1] : e);
  const stamps = polled.words.filter((w) => w.startsWith("stamp"));
  const judgedStamp = (word: string, n: number) => `stamp:${word}:${JSON.stringify({ answers: n, bad: 0, alarm: false })}`;
  ok(last === "c3" && JSON.stringify(order) === JSON.stringify(["pass1", "after", "before", "pass2", "after", "before", "pass3", "after"])
     && JSON.stringify(stamps) === JSON.stringify([judgedStamp("ok", 1), judgedStamp("failed", 2), judgedStamp("ok", 3)]) && Date.now() - t0 < 2000
     && JSON.stringify(hooksAndStamps) === JSON.stringify(["after", "ok", "before:start", "before", "after", "failed", "before:start", "before", "after", "ok"]),
     `…poll: each pass stamped with its own word and the block judged after it, the hooks around each, pollNow taken without a sleep, --limit ending them with the last pass's counts (${JSON.stringify({ last, order, stamps, hooksAndStamps })})`);
  // A poll's pass is a followed one too: a worker that finds the provider down in it is followed by the wait.
  let outagePasses = 0;
  const pollOutage = passesWith({ follow: 5, stamped: false, pass: async () => { outagePasses++; pollOutage.p.pollNow = true; if (outagePasses === 2) pollOutage.outage.reason = "down"; if (outagePasses >= 5) pollOutage.s.stop(); return `c${outagePasses}`; } });
  const outageLast = await pollOutage.p.poll(await pollOutage.p.followed(), { limitReached: () => outagePasses >= 2 });
  ok(outageLast === "c2" && pollOutage.seen.filter((l) => l.startsWith("wait")).length === 1,
     `…a poll's pass is followed as the first is: a provider outage found in it is waited out (${JSON.stringify({ outageLast, seen: pollOutage.seen })})`);
  // pollNow is taken once: the next poll sleeps again, and a stop wakes the sleep.
  let resetRuns = 0;
  const resetPoll = passesWith({ follow: 1, stamped: false, pass: async () => { resetRuns++; return "c"; } });
  resetPoll.p.pollNow = true;
  const resetRun = resetPoll.p.poll("first", { limitReached: () => resetRuns >= 50 });
  setTimeout(() => resetPoll.s.stop(), 300);
  const resetLast = await resetRun;
  ok(resetRuns === 1 && resetLast === "c" && !resetPoll.p.pollNow,
     `…pollNow runs the next poll at once, once: the one after it sleeps (${JSON.stringify({ resetRuns, resetLast })})`);
  const stoppedPoll = passesWith({ follow: 5, stamped: false, pass: async () => { stoppedPoll.p.pollNow = true; return "c"; } });
  let beforeCalls = 0;
  stoppedPoll.p.pollNow = true;
  const stoppedAt = stoppedPoll.p.poll("first", { limitReached: () => false, beforePass: async () => { if (++beforeCalls === 2) stoppedPoll.s.stop(); } });
  const sleepy = passesWith({ follow: 1, stamped: false });
  const sleepT0 = Date.now();
  const sleepRun = sleepy.p.poll("first", { limitReached: () => false });
  setTimeout(() => sleepy.s.stop(), 300);
  const sleptOut = await sleepRun;
  ok((await stoppedAt) === "c" && beforeCalls === 2 && sleptOut === "first" && Date.now() - sleepT0 < 900 && sleepy.seen.length === 0,
     `…a stop ends the polls, during a poll's pass or its sleep, which the first stop wakes (${JSON.stringify({ beforeCalls, sleptOut, ms: Date.now() - sleepT0 })})`);

  // The end: on a refusal the engine's own row names the provider and ends failed, a caller's row ends failed
  // unnamed; a clean end is stopped; the block, where given, rides the end.
  const ownEnd = passesWith({ follow: 5, block: () => block });
  await ownEnd.p.end("refused");
  const callersEnd = passesWith({ follow: 5, own: false });
  await callersEnd.p.end("refused");
  const cleanEnd = passesWith({ follow: 5 });
  await cleanEnd.p.end(null);
  ok(JSON.stringify(ownEnd.words) === JSON.stringify(["refused:provider", `end:failed:${JSON.stringify(block)}`]) && JSON.stringify(callersEnd.words) === JSON.stringify(["end:failed"]) && JSON.stringify(cleanEnd.words) === JSON.stringify(["end:stopped"]),
     `…end: the engine's own row names the provider's refusal, a caller's does not; failed on a refusal, else stopped, the block with it (${JSON.stringify({ own: ownEnd.words, callers: callersEnd.words, clean: cleanEnd.words })})`);

  // passWorkers: every worker, or a single one while the last outage's suspects are retried, which it says; a worker
  // that throws stops the rest, and the pass rejects with its error once every worker has ended.
  const started: number[] = [];
  const lines: string[] = [];
  await passWorkers({ workers: 3, isolated: false, suspected: 0, err: (l) => lines.push(l) }, async (n) => { started.push(n); }, () => {});
  const isolatedStarted: number[] = [];
  await passWorkers({ workers: 3, isolated: true, suspected: 2, err: (l) => lines.push(l) }, async (n) => { isolatedStarted.push(n); }, () => {});
  await passWorkers({ workers: 1, isolated: true, suspected: 1, err: (l) => lines.push(l) }, async () => {}, () => {});
  const ended: number[] = [];
  const sawStop: boolean[] = [];
  let stopsCalled = 0;
  let stopped = false;
  // The others run on until the stop reaches them, as a worker finishes the thought in hand and claims no more.
  const rejected = await passWorkers({ workers: 3, isolated: false, suspected: 0, err: () => {} }, async (n) => {
    if (n === 0) throw new Error("worker 0 failed");
    const t = Date.now();
    while (!stopped && Date.now() - t < 200) await Bun.sleep(5);
    sawStop.push(stopped);
    ended.push(n);
  }, () => { stopsCalled++; stopped = true; }).then(() => "resolved", (e: Error) => e.message);
  ok(JSON.stringify(started) === JSON.stringify([0, 1, 2]) && JSON.stringify(isolatedStarted) === JSON.stringify([0])
     && JSON.stringify(lines) === JSON.stringify([
       "  retrying the last outage's 2 suspect thought(s) one at a time, one worker, before the pass goes back to 3; one that errs again alone is blamed only on a one-token call made at once",
       "  retrying the last outage's 1 suspect thought(s) one at a time; one that errs again alone is blamed only on a one-token call made at once",
     ])
     && rejected === "worker 0 failed" && stopsCalled === 1 && JSON.stringify(ended.sort()) === JSON.stringify([1, 2]) && JSON.stringify(sawStop) === JSON.stringify([true, true]),
     `passWorkers: every worker, or one said while the suspects are retried; a throw stops the rest while they run and rejects once every worker has ended (${JSON.stringify({ started, isolatedStarted, lines, rejected, stopsCalled, ended, sawStop })})`);

  // rateProgress: at most every 3 s unless forced; the thoughts finished of those the run takes, the rate, the
  // engine's counts, the failures and the time left.
  const said: string[] = [];
  const tally = { done: 0, failed: 0, total: 10 };
  const progress = rateProgress({ out: (l) => said.push(l), limit: 4, started: Date.now() - 1000, tally: () => tally, counts: () => "X counts" });
  progress();
  tally.done = 2;
  tally.failed = 1;
  progress();
  progress(true);
  const afterForced: string[] = [];
  const forcedFirst = rateProgress({ out: (l) => afterForced.push(l), limit: 0, started: Date.now() - 1000, tally: () => ({ done: 0, failed: 0, total: 3 }), counts: () => "W" });
  forcedFirst(true);
  forcedFirst();
  const withFailures: string[] = [];
  rateProgress({ out: (l) => withFailures.push(l), limit: 0, started: Date.now() - 1000, tally: () => ({ done: 2, failed: 2, total: 10 }), counts: () => "Z" })(true);
  const unlimited: string[] = [];
  rateProgress({ out: (l) => unlimited.push(l), limit: 0, started: Date.now() - 1000, tally: () => ({ done: 0, failed: 0, total: 7 }), counts: () => "Y" })();
  ok(said.length === 2 && said[0] === "  0/4  0.00/s  X counts" && /^ {2}3\/4 {2}[12]\.\d\d\/s {2}X counts {2}1 failed {2}~1s left$/.test(said[1]) && JSON.stringify(unlimited) === JSON.stringify(["  0/7  0.00/s  Y"])
     && /^ {2}4\/10 {2}[12]\.\d\d\/s {2}Z {2}2 failed {2}~3s left$/.test(withFailures[0] ?? "") && afterForced.length === 1,
     `rateProgress: throttled to every 3 s unless forced, a forced line restarting the clock; the thoughts of those taken (--limit's), the rate, the counts, the failures and the time left (${JSON.stringify({ said, unlimited, withFailures, afterForced })})`);

  // workersBanner: the workers' line, the model call's timeout only where the engine sets one (re-tag's sets none).
  const banners = [
    workersBanner({ workers: 2, batch: 4, ttl: 900, heartbeat: 300, timeoutS: 120, limit: 5, follow: 15 }),
    workersBanner({ workers: 1, batch: 1, ttl: 60, heartbeat: 20, limit: 0, follow: 0 }),
  ];
  ok(JSON.stringify(banners) === JSON.stringify([
       "\n  2 worker(s), 4 per claim, 900 s leases renewed every 300 s, 120 s per model call, stopping after 5, then polling every 15 s\n",
       "\n  1 worker(s), 1 per claim, 60 s leases renewed every 20 s\n",
     ]),
     `workersBanner: the workers, the claim, the lease and its heartbeat, the call's timeout where set, --limit and --follow where given (${JSON.stringify(banners)})`);

  // The summary's closing lines.
  const dbLines: string[] = [];
  const codes = [
    stoppedForDatabase({ err: (l) => dbLines.push(l), summary: true, unread: "the queue", configError: null, hardStopped: false }),
    stoppedForDatabase({ err: (l) => dbLines.push(l), summary: false, configError: null, hardStopped: true }),
    stoppedForDatabase({ err: (l) => dbLines.push(l), summary: true, configError: "x".repeat(400), hardStopped: true }),
  ];
  ok(JSON.stringify(codes) === JSON.stringify([0, 130, 2])
     && JSON.stringify(dbLines) === JSON.stringify([
       "\n  stopped while the database was not answering: the pool's counts and the queue are not read — --status reads them once it answers",
       "\n  stopped while the database was not answering: the pool's counts are not read — --status reads them once it answers",
       `\n  The provider refused the request itself: ${"x".repeat(300)}`,
     ]),
     `stoppedForDatabase: the summary's line naming what else it reads, the provider's refusal at 300 characters, and 0, 130 or 2 (${JSON.stringify({ codes, dbLines })})`);
  const failures = fakeSql(() => [{ thought_id: "t1", attempt_count: 2, last_error: "bad" }]);
  const failedLines: string[] = [];
  await failedRows({ sql: failures.sql, job: "extract:j", err: (l) => failedLines.push(l) }, 12);
  ok(failedLines[0] === "\n  failed rows (10 of 12) — fix the cause and re-run with --retry-failed:" && failedLines.length > 1 && failedLines.slice(1).join("\n").includes("t1") && failures.said.length === 1,
     `failedRows: the header with the newest ten of them, then the rows (${JSON.stringify(failedLines)})`);
  const left: string[] = [];
  leftInPool({ claimed: 2, pending: 3 }, { err: (l) => left.push(l), job: "extract:j", ttl: 900, stopping: false, limitReached: () => false, holders: true });
  leftInPool({ claimed: 1, pending: 0 }, { err: (l) => left.push(l), job: "retag:j", ttl: 60, stopping: false, limitReached: () => false, holders: false });
  leftInPool({ claimed: 2, pending: 3 }, { err: (l) => left.push(l), job: "extract:j", ttl: 900, stopping: true, limitReached: () => false, holders: true });
  leftInPool({ claimed: 0, pending: 3 }, { err: (l) => left.push(l), job: "extract:j", ttl: 900, stopping: false, limitReached: () => true, holders: true });
  leftInPool({ claimed: 4, pending: 3 }, { err: (l) => left.push(l), job: "retag:j", ttl: 30, stopping: false, limitReached: () => true, holders: false });
  ok(JSON.stringify(left) === JSON.stringify([
       "\n  2 row(s) are still leased — by another process running this job, or left by a worker that failed. They return to the pool within 900 s of the holder's last heartbeat; --status names each holder. A dead one's rows: the release_stale_leases tool (work_type extract:j) returns them now once their lease has lapsed, and (work_type extract:j, include_live with the worker_id --status names) before then, which a live holder would read as a lost lease; with only a database connection, SELECT release_claims_for_worker(job, worker_id) returns them at once.",
       "\n  3 row(s) are still pending: every worker stopped before the pool was empty. Re-run.",
       "\n  1 row(s) are still leased — by another process running this job, or left by a worker that failed. They return to the pool within 60 s of the holder's last heartbeat.",
       "\n  4 row(s) are still leased — by another process running this job, or left by a worker that failed. They return to the pool within 30 s of the holder's last heartbeat.",
     ]),
     `leftInPool: the leased and pending rows, the holders' remedy where asked, none once stopping, and at --limit the leased alone (${JSON.stringify(left)})`);
  // The --status line for a holder names the release_stale_leases tool under the key and that holder's worker_id
  // (preflight's reclaim, SMD-2656), the SQL call kept for a database connection alone, the worker_id cleaned.
  const { describeHolder } = await import("./lease.ts");
  const holderLine = describeHolder({ worker_id: "gh\x1bost", rows: 1, deadline: "2026-12-30 17:00:00+00" }, "reembed:test");
  ok(holderLine === "    held by ghost: 1 rows, earliest lease deadline 2026-12-30 17:00:00+00 — moved forward on each heartbeat while the holder lives, so a deadline still ahead means it was alive at its last beat; a dead holder's rows return when it passes — the release_stale_leases tool (work_type reembed:test) returns them now once their lease has lapsed, and (work_type reembed:test, include_live with the worker_id ghost) before then, which a live holder would read as a lost lease; with only a database connection, SELECT release_claims_for_worker(job, worker_id) returns them at once",
     `describeHolder: the tool under the key, include_live with the holder's cleaned worker_id, and the SQL fallback (${holderLine})`);

  // callFault: the caller's abort sets the thought back (or stops the worker when the database refuses that); anything
  // else is thoughtFault's: the thought failed, the worker stopping after it or not; called again; or stopped.
  const host = (o: { sql: import("bun").SQL; act: "thought" | "pause" | "fatal"; errs: string[] }) => ({
    sql: o.sql, job: "retag:j", follow: false, err: (l: string) => o.errs.push(l), outage: { reason: null } as unknown as import("./worker-bootstrap.ts").ProviderOutage,
    halt: () => new AbortController(), stopping: () => false, hardStopped: () => false, inCall: { get: () => undefined },
    read: () => ({ act: o.act, suspect: false }), probe: async () => ({ state: "up" as const }),
    fatal: () => { o.errs.push("fatal"); }, count: { providerStop: () => {}, failed: () => {}, lost: () => {}, vanished: () => {} },
    pausesMs: [1], limit: 0, taken: new Set<string>(), progress: () => {},
  }) as unknown as Parameters<typeof callFault>[0];
  const hb = { held: new Set<string>(["t1"]) } as unknown as import("./lease.ts").Heartbeat;
  const at = (attempt: number) => ({ id: "t1", workerId: "w1", hb, attempt, streak: { suspect: false }, backFirst: async () => {} });
  const backSql = fakeSql(() => [{ ok: 1 }]);
  const faultErrs: string[] = [];
  const setBackTurn = await callFault(host({ sql: backSql.sql, act: "thought", errs: faultErrs }), at(0), new AbortedInHand(), "tags call");
  const refusing = fakeSql(() => { throw new Error("connection refused"); });
  hb.held.add("t1");
  const refusedTurn = await callFault(host({ sql: refusing.sql, act: "thought", errs: faultErrs }), at(0), new AbortedInHand(), "judge call");
  const heldAfterRefused = hb.held.has("t1");
  let goneCalls = 0;
  const goneSql = fakeSql(() => { if (++goneCalls === 1) return []; throw new Error("the row could not be read"); });
  hb.held.add("t1");
  const goneTurn = await callFault(host({ sql: goneSql.sql, act: "thought", errs: faultErrs }), at(0), new AbortedInHand(), "call");
  const failedTurn = await callFault(host({ sql: backSql.sql, act: "thought", errs: faultErrs }), at(0), new Error("bad answer"), "call");
  const againTurn = await callFault(host({ sql: backSql.sql, act: "pause", errs: faultErrs }), at(0), new Error("503"), "call");
  const lastTurn = await callFault(host({ sql: backSql.sql, act: "pause", errs: faultErrs }), at(1), new Error("503"), "call");
  const fatalTurn = await callFault(host({ sql: backSql.sql, act: "fatal", errs: faultErrs }), at(0), new Error("401"), "call");
  ok(JSON.stringify(setBackTurn) === JSON.stringify({ outcome: { outcome: "setBack" }, stopAfter: false }) && backSql.said.some((q) => q.startsWith("UPDATE thought_work_claims"))
     && JSON.stringify(goneTurn) === JSON.stringify({ outcome: { outcome: "setBack", gone: "lost" }, stopAfter: false })
     && refusedTurn === "stop" && faultErrs.some((l) => l.includes("could not set t1 back in the queue after its judge call was aborted")) && heldAfterRefused
     && JSON.stringify(failedTurn) === JSON.stringify({ outcome: { outcome: "failed", error: "bad answer" }, stopAfter: false })
     && againTurn === null
     && JSON.stringify(lastTurn) === JSON.stringify({ outcome: { outcome: "failed", error: "provider error after 1 retries: 503" }, stopAfter: true })
     && fatalTurn === "stop" && faultErrs.includes("fatal"),
     `callFault: the caller's abort sets the thought back, saying when it was gone, or stops the worker when the database refuses; else thoughtFault's turn, the thought failed with whether the worker stops after it, called again, or stopped (${JSON.stringify({ setBackTurn, goneTurn, refusedTurn, failedTurn, againTurn, lastTurn, fatalTurn })})`);
}

// ---------------------------------------------------------------------------
// db/lease.ts's sleepUnless: a stop wakes it, and a follower's thousands of
// polls keep nothing (review pass 3: a `.then` per sleep kept ~430 bytes each).
// ---------------------------------------------------------------------------
{
  const { sleepUnless } = await import("./lease.ts");
  const wake = new AbortController();
  const t0 = Date.now();
  const long = sleepUnless(10_000, wake.signal);
  setTimeout(() => wake.abort(), 30);
  await long;
  const woke = Date.now() - t0;
  ok(woke < 500, `sleepUnless wakes when its signal aborts, not at its end (${woke} ms of 10000)`);
  const t1 = Date.now();
  await sleepUnless(10_000, wake.signal);
  ok(Date.now() - t1 < 50, "…and returns at once on a signal already aborted");
  const never = new AbortController();
  const t2 = Date.now();
  await sleepUnless(40, never.signal);
  ok(Date.now() - t2 >= 35, "…and waits its time out when nothing aborts");
  // Past a timer's 32-bit ceiling it sleeps on, where one timer fires after 1 ms (review pass 4).
  const far = new AbortController();
  let farDone = false;
  const farSleep = sleepUnless(3e9, far.signal).then(() => { farDone = true; });
  await Bun.sleep(100);
  const stillAsleep = !farDone;
  far.abort();
  await farSleep;
  ok(stillAsleep && farDone, "…and a sleep past a timer's ceiling (3e9 ms) sleeps on until its signal aborts, not 1 ms");
  // The baseline settled first — garbage from the cases above would read as
  // negative growth — and the sleeps run at once, as many pauses can.
  await Bun.sleep(50);
  Bun.gc(true);
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed;
  await Promise.all(Array.from({ length: 20_000 }, () => sleepUnless(0, never.signal)));
  Bun.gc(true);
  const grew = process.memoryUsage().heapUsed - before;
  ok(grew < 2_000_000, `20,000 sleeps on a signal that never aborts keep nothing (${(grew / 1e6).toFixed(2)} MB of heap after, under 2)`);
}

// The live gate (SMD-3379 PR 1c-3a): db/lease.ts' liveGate, the admit gate
// the sleep scheduler closes while its brain is live, as Admit's contract
// asks — an open ask settled at once, a closed one waiting until open() or
// its signal aborts, its listener taken off either way — and closedSince,
// which admitted's lastAsk reads a closure that opened again by.
{
  const { admitted, liveGate } = await import("./lease.ts");
  const gate = liveGate();
  const run = new AbortController();
  const began = performance.now();
  ok(!gate.closed && (await admitted(gate.admit, run.signal)) === "open" && gate.admit.closedSince?.(began) === false,
    "a live gate begins open: an ask goes through at once, and it has not closed since");
  /** A signal that counts the listeners on it, to see each taken off. */
  const counted = () => {
    const ac = new AbortController();
    let live = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...a: Parameters<typeof add>) => { live++; add(...a); }) as typeof add;
    ac.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { live--; remove(...a); }) as typeof remove;
    return { ac, get live() { return live; } };
  };
  const waiter = counted();
  gate.close();
  const asked = admitted(gate.admit, waiter.ac.signal);
  const early = await Promise.race([asked, Bun.sleep(50).then(() => "pending" as const)]);
  const listening = waiter.live;
  const held = gate.waiting;
  gate.open();
  ok(early === "pending" && listening === 1 && held === 1 && (await asked) === "waited" && waiter.live === 0 && gate.waiting === 0 && !gate.closed,
    `closed, an ask waits until the gate opens and reads waited, held and let go, its listener taken off (${early}, ${listening} → ${waiter.live}, ${held} held)`);
  await Bun.sleep(2);
  const since = performance.now();
  ok((await admitted(gate.admit, run.signal, began)) === "waited" && (await admitted(gate.admit, run.signal, since)) === "open"
      && gate.admit.closedSince?.(began) === true && gate.admit.closedSince?.(since) === false,
    "open again, an ask whose worker last passed before the closure reads waited — the closure opened again during its call — and one after it open");
  const stopping = counted();
  gate.close();
  const stoppedAsk = admitted(gate.admit, stopping.ac.signal);
  stopping.ac.abort();
  // Its listener goes with the abort it heard (`once`), which the count does not see; the gate keeps no hold on it.
  ok((await stoppedAsk) === false && gate.waiting === 0 && (await admitted(gate.admit, stopping.ac.signal)) === false && gate.waiting === 0 && gate.admit.closedSince?.(performance.now()) === true,
    "a stop turns a waiting ask away, and an ask whose signal has already aborted at once, while closed, the gate holding neither");
  gate.open();
  gate.open();
  ok(!gate.closed && (await admitted(gate.admit, stopping.ac.signal)) === "open", "opened twice, it stays open; an open gate lets an aborted signal's ask through, as Admit's contract has it");
  // On its own clock (review pass 1): a closure that opened again at t counts
  // from t itself; opening an open gate moves nothing.
  let clock = 10;
  const timed = liveGate(() => clock);
  timed.close();
  timed.open();
  const atOpen = [timed.admit.closedSince?.(10), timed.admit.closedSince?.(11)];
  clock = 20;
  timed.open();
  ok(atOpen[0] === true && atOpen[1] === false && timed.admit.closedSince?.(11) === false,
    `a closure that opened again at t counts from t on, and opening an open gate moves nothing (${JSON.stringify(atOpen)}, ${timed.admit.closedSince?.(11)})`);
}

// The scheduler's pause on its heartbeat (SMD-3379 PR 1c-3a): db/pass-stamp.ts'
// paused(), `paused { since }` while set, left out once cleared or ended.
{
  const { passStamper } = await import("./pass-stamp.ts");
  const writes: string[] = [];
  const fake = ((_s: TemplateStringsArray, ...v: unknown[]) => { writes.push(String(v[1])); return Promise.resolve([]); }) as never;
  const st = passStamper({ sql: fake, worker: "sleep", intervalS: 60 });
  const since = "2026-10-31T12:00:00.000Z";
  st.paused?.(since);
  await st.alive();
  const pausedValue = JSON.parse(writes.at(-1) ?? "{}");
  st.paused?.(null);
  await st.alive();
  const clearedValue = JSON.parse(writes.at(-1) ?? "{}");
  st.paused?.(since);
  await st.end("stopped");
  const endedValue = JSON.parse(writes.at(-1) ?? "{}");
  ok(pausedValue.paused?.since === since && !("paused" in clearedValue) && !("paused" in endedValue) && endedValue.ended === true,
    `the stamper writes paused { since } while set, and leaves it out once cleared or the row ends (${JSON.stringify([pausedValue.paused, clearedValue.paused, endedValue.paused])})`);
}

// The scheduler's holds on its heartbeat (SMD-3379 PR 1c-4a): db/pass-stamp.ts'
// holds(), `holds` while one is, left out once cleared or emptied, kept on the
// row's end as its last word, and a copy, so a caller's later change is not written.
{
  const { passStamper } = await import("./pass-stamp.ts");
  const writes: string[] = [];
  const fake = ((_s: TemplateStringsArray, ...v: unknown[]) => { writes.push(String(v[1])); return Promise.resolve([]); }) as never;
  const st = passStamper({ sql: fake, worker: "sleep", intervalS: 60 });
  const list = [{ pass: "reembed" as const, why: "model-switch" as const, until: null }, { pass: "extract" as const, why: "lookup" as const, until: "2026-11-02T12:00:00.000Z" }];
  st.holds?.(list);
  list[0].why = "provider" as never;
  await st.alive();
  const heldValue = JSON.parse(writes.at(-1) ?? "{}");
  st.holds?.([]);
  await st.alive();
  const emptyValue = JSON.parse(writes.at(-1) ?? "{}");
  st.holds?.([{ pass: "reembed", why: "outage", until: null }]);
  st.holds?.(null);
  await st.alive();
  const clearedValue = JSON.parse(writes.at(-1) ?? "{}");
  st.holds?.([{ pass: "consolidate", why: "provider", until: null }]);
  await st.end("stopped");
  const endedValue = JSON.parse(writes.at(-1) ?? "{}");
  ok(JSON.stringify(heldValue.holds) === JSON.stringify([{ pass: "reembed", why: "model-switch", until: null }, { pass: "extract", why: "lookup", until: "2026-11-02T12:00:00.000Z" }])
      && !("holds" in emptyValue) && !("holds" in clearedValue) && JSON.stringify(endedValue.holds) === JSON.stringify([{ pass: "consolidate", why: "provider", until: null }]) && endedValue.ended === true,
    `the stamper writes holds as given, a copy, leaves them out once emptied or cleared, and keeps them on the row's end (${JSON.stringify([heldValue.holds, emptyValue.holds, clearedValue.holds, endedValue.holds])})`);
}

// The scheduler's own keys on its heartbeat (SMD-2679 PR 4b-2; re-tag's, SMD-2298 PR 4b-2): each written on every
// stamp, the row's end included, when given, and left out when not.
{
  const { passStamper } = await import("./pass-stamp.ts");
  const writes: string[] = [];
  const fake = ((_s: TemplateStringsArray, ...v: unknown[]) => { writes.push(String(v[1])); return Promise.resolve([]); }) as never;
  const both = passStamper({ sql: fake, worker: "sleep", intervalS: 60, reembedJob: "reembed:stub-embed@1024", retagJob: "retag:stub-meta@p2" });
  await both.alive();
  const aliveValue = JSON.parse(writes.at(-1) ?? "{}");
  await both.end("stopped");
  const endedValue = JSON.parse(writes.at(-1) ?? "{}");
  const neither = passStamper({ sql: fake, worker: "sleep", intervalS: 60 });
  await neither.alive();
  const noneValue = JSON.parse(writes.at(-1) ?? "{}");
  const keys = [aliveValue, endedValue, noneValue].map((v) => [v.reembedJob ?? null, v.retagJob ?? null]);
  ok(JSON.stringify(keys) === JSON.stringify([["reembed:stub-embed@1024", "retag:stub-meta@p2"], ["reembed:stub-embed@1024", "retag:stub-meta@p2"], [null, null]]) && endedValue.ended === true,
    `the stamper writes the scheduler's re-embed and re-tag keys on each stamp, its end included, when given, and neither when not (${JSON.stringify(keys)})`);
}

// ---------------------------------------------------------------------------
// db/claim-loop.ts's claimWorker (SMD-4308): the loop around a thought, over a
// stand-in for the database. Each statement is told apart by its text.
// ---------------------------------------------------------------------------
{
  const { claimWorker } = await import("./claim-loop.ts");
  const { ProviderOutage, SUSPECT_WINDOW_MS, Unreturned } = await import("./worker-bootstrap.ts");
  type Row = { id: string };
  /** A database of claim batches: what each claim_thoughts call asked for, how many leases the worker's return freed, and the lost row's status. */
  const database = (batches: string[][], o: { lostStatus?: string | null; claimThrows?: Error; returnThrows?: Error } = {}) => {
    const wants: number[] = [];
    const statements: string[] = [];
    const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      if (text.includes("claim_thoughts(")) {
        statements.push("claim");
        wants.push(values[2] as number);
        if (o.claimThrows) return Promise.reject(o.claimThrows);
        return Promise.resolve((batches.shift() ?? []).slice(0, values[2] as number).map((thought_id) => ({ thought_id, attempt: 1 })));
      }
      if (text.includes("release_claims_for_worker(")) {
        statements.push("return");
        if (o.returnThrows) return Promise.reject(o.returnThrows);
        return Promise.resolve([{ n: 2 }]);
      }
      // reportLost's read of the row: none for a deleted thought.
      statements.push("lost-read");
      return Promise.resolve(o.lostStatus == null ? [] : [{ status: o.lostStatus, worker_id: null }]);
    }) as unknown as import("bun").SQL;
    return { sql, wants, statements };
  };
  const drive = async (db: ReturnType<typeof database>, o: { batch?: number; limit?: number; follow?: boolean; isolated?: boolean; outage?: InstanceType<typeof ProviderOutage>; admit?: import("./lease.ts").Admit; gate?: AbortSignal; row?: (id: string, hand: import("./claim-loop.ts").ClaimHand) => "stop" | "next"; extra?: Pick<import("./claim-loop.ts").ClaimWorkerOptions<Row>, "beforeClaim" | "leaseReturn">; active?: Set<string>; errThrows?: RegExp } = {}) => {
    const seen: string[] = [];
    const errs: string[] = [];
    const counts = { lost: 0, vanished: 0, beats: -1 };
    const taken = new Set<string>();
    const claiming = { n: 0 };
    const limit = o.limit ?? 0;
    const activeWorkers = o.active ?? new Set<string>();
    /** The Writer's err: it throws on a line a test names, as a caller's may. */
    const err = (l: string): void => {
      errs.push(l);
      if (o.errThrows?.test(l)) throw new Error("the Writer threw");
    };
    let polled = false;
    let workerId = "";
    let activeInRow = false;
    await claimWorker<Row>({
      sql: db.sql, job: "test:job", prefix: "probe", n: 3, ttlS: 900, heartbeatS: 60, batch: o.batch ?? 2, limit, follow: o.follow ?? false, admit: o.admit,
      gate: () => o.gate ?? new AbortController().signal, err, errAside: (l) => errs.push(l), ...o.extra,
      outage: o.outage ?? new ProviderOutage(), taken, claiming, limitReached: () => limit > 0 && taken.size + claiming.n >= limit, activeWorkers, unreturned: new Unreturned(async () => null), inCall: { end: () => {} },
      stopping: () => false, hardStopped: () => false, isolated: () => o.isolated ?? false, pollNow: () => { polled = true; },
      count: { lost: () => { counts.lost++; }, vanished: () => { counts.vanished++; }, beats: (k) => { counts.beats = k; } },
      readRows: async (ids) => ids.map((id) => ({ id })),
      row: async (b, row, hand) => {
        seen.push(`${b.thought_id}:${row?.id}`);
        workerId = hand.workerId;
        activeInRow = activeWorkers.has(hand.workerId) && hand.hb.held.has(b.thought_id);
        const answer = o.row?.(b.thought_id, hand) ?? "next";
        // An engine takes a thought out of the heartbeat's set as it releases it.
        if (answer === "next") hand.hb.held.delete(b.thought_id);
        return answer;
      },
    });
    return { seen, errs, counts, taken, activeWorkers, polled, workerId, activeInRow };
  };

  const plain = database([["a", "b"], ["c"]]);
  const p = await drive(plain);
  ok(p.seen.join(" ") === "a:a b:b c:c" && plain.wants.join(",") === "2,2,2" && plain.statements.join(" ") === "claim claim claim return",
     `claimWorker claims a batch at a time until the pool is empty, hands the engine each thought with its row, and returns its leases last (${p.seen.join(" ")}; ${plain.statements.join(" ")})`);
  ok(/^probe-.+-\d+-3-[0-9a-f]{8}$/.test(p.workerId) && p.activeInRow && p.activeWorkers.size === 0 && p.counts.beats === 0 && p.errs.join("") === "  " + p.workerId + ": returned 2 unfinished row(s) to the pool",
     `…under an id of the engine's name, the host, the process and the worker's number, active and beating for the thought while it is in hand, and neither once it ends; a run without --follow says what it returned (${p.errs.join(" | ")})`);
  const quiet = await drive(database([["a"]]), { follow: true });
  ok(quiet.errs.length === 0, `…and a follower's return says nothing (${quiet.errs.join(" | ")})`);

  // The row a beat found no longer this worker's is skipped, and counted by what the row says.
  for (const [status, want] of [["pending", "lost"], [null, "vanished"]] as const) {
    const db = database([["a", "b", "c"]], { lostStatus: status });
    const r = await drive(db, { batch: 3, row: (id, hand) => { if (id === "a") { hand.hb.held.delete("b"); hand.hb.lost.add("b"); } return "next"; } });
    ok(r.seen.join(" ") === "a:a c:c" && r.counts[want] === 1 && r.counts.lost + r.counts.vanished === 1 && db.statements.join(" ") === "claim lost-read claim return" && r.errs.some((l) => l.startsWith("  b: ")),
       `a thought a beat found lost before the loop reached it is not handed to the engine: its row is read, it is named, and it counts as ${want} (${r.seen.join(" ")}; ${JSON.stringify(r.counts)}; ${db.statements.join(" ")})`);
  }

  // "stop" ends the worker where it is; the rest of the batch goes back with its leases.
  const stopped = database([["a", "b"], ["c"]]);
  const s = await drive(stopped, { follow: true, row: () => "stop" });
  ok(s.seen.join(" ") === "a:a" && stopped.statements.join(" ") === "claim return", `an engine's "stop" ends the worker at that thought: no later thought, no further claim, the leases returned (${s.seen.join(" ")}; ${stopped.statements.join(" ")})`);

  // --limit: what is taken counts against it, and a claim asks for no more than is left.
  const limited = database([["a", "b"], ["c", "d"], ["e"]]);
  const l = await drive(limited, { limit: 3, follow: true });
  ok(l.seen.join(" ") === "a:a b:b c:c" && limited.wants.join(",") === "2,1" && l.taken.size === 3, `under --limit 3 a worker of batch 2 claims two, then the one left, and no more (asked for ${limited.wants.join(",")}; ${l.seen.join(" ")})`);

  // An isolated pass (SMD-2641) claims one thought at a time, and ends once no suspect is left to retry.
  const outage = new ProviderOutage(() => 0, SUSPECT_WINDOW_MS, true);
  outage.begin("500", "s1");
  outage.end();
  const iso = database([["s1"], ["x"], ["y"]]);
  const i = await drive(iso, { batch: 5, isolated: true, outage, follow: true });
  ok(outage.reason === null && iso.wants.join(",") === "1,1" && i.seen.join(" ") === "s1:s1 x:x" && i.polled && !outage.isolating(),
     `a pass retrying an outage's suspects claims one thought a claim whatever --batch is, and once a claim brings a thought that is no suspect it ends, the next pass polled at once (asked for ${iso.wants.join(",")}; ${i.seen.join(" ")}; polled ${i.polled})`);
  const whole = database([["a"]]);
  await drive(whole, { batch: 5, follow: true });
  ok(whole.wants[0] === 5, `…and any other pass claims its whole batch (asked for ${whole.wants[0]})`);

  // What re-embed passes beside the claim passes (SMD-4308 PR 3): a check before each claim, a reason of its own after the gate, and its own return of its leases.
  const checked = database([["a"]]);
  let asks = 0;
  const c1 = await drive(checked, { follow: true, extra: { beforeClaim: async () => ++asks > 1 } });
  ok(c1.seen.join(" ") === "a:a" && asks === 2 && checked.statements.join(" ") === "claim return", `an engine's check before each claim lets the claim through while it says no, and ends the worker with nothing claimed once it says yes (${asks} check(s); ${checked.statements.join(" ")})`);
  const checkFails = database([["a"]]);
  const c2 = await drive(checkFails, { follow: false, extra: { beforeClaim: () => Promise.reject(Object.assign(new Error("could not serialize access"), { name: "PostgresError", errno: "40001" })) } });
  ok(c2.seen.length === 0 && checkFails.statements.join(" ") === "return" && c2.errs.some((e) => /could not serialize access — this worker stops$/.test(e)), `…and a check the database refuses is the claim's own refusal: this worker stops with it said (${c2.errs.join(" | ")})`);
  // The check is asked past an open admit gate as it is with none, above (SMD-4413: re-embed's rule that a follower
  // which saw its record move claims no more is its check's now, where the loop asked it after the gate alone).
  const { liveGate: openGate } = await import("./lease.ts");
  const moved = database([["a"]]);
  const c3 = await drive(moved, { follow: true, admit: openGate().admit, extra: { beforeClaim: async () => true } });
  ok(c3.seen.length === 0 && moved.statements.join(" ") === "return", `…and past an open admit gate the same: the check ends the worker with nothing claimed (${moved.statements.join(" ")})`);
  const cut = () => Object.assign(new Error("connection closed"), { name: "PostgresError", errno: "08006" });
  const plainRefused = await drive(database([["a"]], { returnThrows: cut() }), { follow: true });
  const oneShotRefused = await drive(database([["a"]], { returnThrows: cut() }), { follow: false });
  const ownWords = await drive(database([["a"]], { returnThrows: cut() }), { follow: true, extra: { leaseReturn: { refusedLine: (w, m) => `  ${w}: its own words (${m})` } } });
  ok(plainRefused.errs.join() === `  ${plainRefused.workerId}: could not return its leases (connection closed); they expire within 900 s, or return when the database answers again`
     && oneShotRefused.errs.join() === `  ${oneShotRefused.workerId}: could not return its leases (connection closed); they expire within 900 s`
     && ownWords.errs.join() === `  ${ownWords.workerId}: its own words (connection closed)`,
     `a return of the leases the database refuses is said in the loop's words, a follower's naming the database's answer, or in the engine's own (${plainRefused.errs.join()} | ${ownWords.errs.join()})`);
  const loud = await drive(database([["a"]]), { follow: true, extra: { leaseReturn: { saysReturned: true } } });
  ok(loud.errs.join() === `  ${loud.workerId}: returned 2 unfinished row(s) to the pool`, `an engine that says every return says a follower's too (${loud.errs.join()})`);
  const kept = new Set<string>();
  const keptThrow = await drive(database([["a"]], { returnThrows: cut() }), { follow: true, active: kept, errThrows: /could not return its leases/ }).then(() => "none", (e: Error) => e.message);
  const left = new Set<string>();
  const leftThrow = await drive(database([["a"]], { returnThrows: cut() }), { follow: true, active: left, errThrows: /could not return its leases/, extra: { leaseReturn: { inactiveWhateverTheWriter: true } } }).then(() => "none", (e: Error) => e.message);
  ok(keptThrow === "the Writer threw" && kept.size === 1 && leftThrow === "the Writer threw" && left.size === 0,
     `a Writer that throws on the refusal's line is the caller's error either way; the worker stays in the pass's active set as the claim passes have it, and leaves it where the engine asks (${kept.size} kept, ${left.size} left)`);

  // The admit gate before each claim (SMD-3379 PR 1b): closed, a worker waits holding no claim, and a stop ends it there.
  const { liveGate } = await import("./lease.ts");
  const moment = () => new Promise((r) => setTimeout(r, 20));
  const door = liveGate();
  door.close();
  const gated = database([["a"]]);
  const waiting = drive(gated, { follow: true, admit: door.admit, gate: new AbortController().signal });
  await moment();
  const heldBack = gated.statements.join(" ") === "" && door.waiting === 1;
  door.open();
  const g = await waiting;
  ok(heldBack && g.seen.join(" ") === "a:a" && gated.statements.join(" ") === "claim claim return", `a worker at a closed admit gate waits there, nothing claimed, and claims once it opens (held back ${heldBack}; ${g.seen.join(" ")}; ${gated.statements.join(" ")})`);
  door.close();
  const passEnds = new AbortController();
  const ended = database([["a"]]);
  const endingAtGate = drive(ended, { follow: true, admit: door.admit, gate: passEnds.signal });
  await moment();
  passEnds.abort();
  const atGate = await endingAtGate;
  ok(atGate.seen.length === 0 && ended.statements.join(" ") === "return" && door.waiting === 0, `…and a stop while it waits ends the worker with no claim made (${ended.statements.join(" ")}; ${door.waiting} still waiting)`);

  // A claim the database refuses: a passing error costs the worker its poll; the end of the database's patience ends a follower.
  const passing = database([], { claimThrows: Object.assign(new Error("could not serialize access"), { name: "PostgresError", errno: "40001" }) });
  const pe = await drive(passing, { follow: true });
  ok(pe.seen.length === 0 && passing.statements.join(" ") === "claim return" && pe.errs.some((e) => /could not serialize access — this worker stops$/.test(e)), `a claim that meets a passing error stops this worker with the error said, its leases returned (${pe.errs.join(" | ")})`);
  const ending = database([], { claimThrows: Object.assign(new Error("permission denied for function claim_thoughts"), { name: "PostgresError", errno: "42501" }) });
  const thrown = await drive(ending, { follow: true }).then(() => "none", (e: Error) => e.message);
  const oneShot = await drive(database([], { claimThrows: Object.assign(new Error("permission denied for function claim_thoughts"), { name: "PostgresError", errno: "42501" }) }), { follow: false }).then((r) => r.errs.join(""), (e: Error) => `threw ${e.message}`);
  ok(thrown === "permission denied for function claim_thoughts" && ending.statements.join(" ") === "claim return" && oneShot.includes("permission denied for function claim_thoughts — this worker stops"),
     `a follower's claim refused for good throws the refusal for its caller, its leases returned first; a one-shot run's worker stops with it said (${thrown}; ${oneShot})`);
}

// ---------------------------------------------------------------------------
// db/claim-loop.ts's thoughtFault and recordFailedAndStop (SMD-4308): what a
// thought's streak does with an error, over a stand-in engine.
// ---------------------------------------------------------------------------
{
  const { thoughtFault, recordFailedAndStop } = await import("./claim-loop.ts");
  const { ProviderOutage, SUSPECT_WINDOW_MS, ALONE_OUTAGES } = await import("./worker-bootstrap.ts");
  type Host = import("./claim-loop.ts").FaultHost;
  type Probe = import("./worker-bootstrap.ts").Probe;
  type Act = import("./worker-bootstrap.ts").FollowerFault["act"];
  const pg = (errno: string, message = `database error ${errno}`) => Object.assign(new Error(message), { name: "PostgresError", errno });
  /** A stand-in engine: what it was told, and the state a test turns. */
  const engine = (o: { follow?: boolean; act?: Act; suspect?: boolean; probes?: Probe[]; probedOut?: boolean; released?: boolean | Error } = {}) => {
    const s = {
      errs: [] as string[], stopping: false, hardStopped: false, halt: new AbortController(), outage: new ProviderOutage(() => 0, SUSPECT_WINDOW_MS, true),
      reads: 0, probed: 0, providerStops: 0, failed: 0, lost: 0, fatal: null as string | null, refusedProbes: 0, outages: [] as boolean[], paused: 0, back: [] as string[], unrecorded: 0, statements: 0,
      onRead: () => {}, duringPause: () => {},
    };
    const probes = [...(o.probes ?? [])];
    const sql = (() => {
      s.statements++;
      return o.released instanceof Error ? Promise.reject(o.released) : Promise.resolve([{ ok: o.released ?? true }]);
    }) as unknown as import("bun").SQL;
    const host: Host = {
      sql, job: "test:job", follow: o.follow ?? true, err: (l) => s.errs.push(l), outage: s.outage, halt: () => s.halt,
      stopping: () => s.stopping, hardStopped: () => s.hardStopped, inCall: { get: () => undefined },
      read: () => { s.reads++; s.onRead(); return { act: o.act ?? "thought", suspect: o.suspect ?? false }; },
      probe: async () => { s.probed++; return probes.shift() ?? { state: "up" }; },
      ...(o.probedOut === undefined ? {} : { probedOut: () => o.probedOut as boolean }),
      onProbeRefused: () => { s.refusedProbes++; },
      onOutage: (_e, begins) => { s.outages.push(begins); },
      fatal: (_e, why) => { s.fatal = why; s.stopping = true; },
      onPaused: () => { s.paused++; s.duringPause(); },
      count: { providerStop: () => { s.providerStops++; }, failed: () => { s.failed++; }, lost: () => { s.lost++; } },
      pausesMs: [1, 1],
    };
    const fault = (e: unknown, attempt = 0, streak = { suspect: false }) =>
      thoughtFault(host, { id: "t1", workerId: "w1", attempt, streak, backFirst: async (id) => { s.back.push(id); } }, e).then((turn) => ({ turn, streak }));
    return { s, host, fault };
  };
  const said = (s: { errs: string[] }, re: RegExp) => s.errs.some((l) => re.test(l));

  // The database's errors come first, under --follow: gone, the worker stops; its end is thrown; its moment sends the thought back.
  const gone = engine();
  const g = await gone.fault(pg("57P01"));
  ok(g.turn.then === "stop" && gone.s.reads === 0 && said(gone.s, /^  w1: the database is not answering \(database error 57P01\) — this worker stops, recording nothing for t1$/),
     `thoughtFault: the database gone under a follower's thought stops the worker with nothing recorded, the provider's rules unread (${gone.s.errs.join(" | ")})`);
  const end = engine();
  const ended = await end.fault(pg("42501", "permission denied for table entities")).then(() => "none", (e: Error) => e.message);
  const moment = engine();
  const m = await moment.fault(pg("40P01", "deadlock detected\nDETAIL: more"));
  ok(ended === "permission denied for table entities" && end.s.reads === 0 && m.turn.then === "stop" && moment.s.reads === 0 && said(moment.s, /the write met the database's moment \(deadlock detected\) — t1 goes back to the pool unrecorded$/),
     `…the database's end is thrown for the follower to end on, and its moment sends the thought back unrecorded, its first line said (${ended}; ${moment.s.errs.join(" | ")})`);
  const oneShot = engine({ follow: false, act: "thought" });
  const os = await oneShot.fault(pg("57P01"));
  const hard = engine({ act: "thought" });
  hard.s.hardStopped = true;
  const hd = await hard.fault(pg("57014", "canceling statement due to user request")).then((r) => r.turn.then, () => "threw");
  ok(os.turn.then === "failed" && oneShot.s.reads === 1 && hd === "failed" && hard.s.reads === 1,
     `…a run without --follow reads no database error apart, and past the hard stop a cancelled statement is no end (${os.turn.then}, ${hd})`);

  // The thought's own, the request's, and the probe's three answers.
  const own = engine({ act: "thought" });
  const o1 = await own.fault(new Error("x".repeat(600)));
  ok(o1.turn.then === "failed" && o1.turn.error.length === 500 && !o1.turn.stopAfter && own.s.probed === 0 && own.s.errs.length === 0,
     `an error that is the thought's fails it with the error's first 500 characters, the worker going on (${o1.turn.then}, ${o1.turn.then === "failed" ? o1.turn.error.length : ""})`);
  const shape = engine({ act: "fatal" });
  const f1 = await shape.fault(new Error("400 response_format"));
  ok(f1.turn.then === "stop" && shape.s.fatal === "400 response_format" && said(shape.s, /^  w1: the provider refuses the request itself \(400 response_format\) — stopping every worker; nothing is marked failed$/),
     `a request the provider refuses stops every worker through the engine, what to fix kept, nothing failed (${shape.s.fatal})`);
  const answered = engine({ act: "probe", probes: [{ state: "up" }] });
  const a1 = await answered.fault(new Error("401"));
  ok(a1.turn.then === "failed" && a1.turn.error === "401 (a one-token call right after answered, so this thought's; --retry-failed revisits it)" && answered.s.probed === 1 && !a1.turn.stopAfter,
     `an error the probe decides, the probe answering: the thought's, and said so (${a1.turn.then === "failed" ? a1.turn.error : a1.turn.then})`);
  const refused = engine({ act: "probe", probes: [{ state: "refused", why: "no such key" }] });
  const r1 = await refused.fault(new Error("401"));
  ok(r1.turn.then === "stop" && refused.s.fatal === "a one-token call was refused (no such key), right after 401" && refused.s.refusedProbes === 1,
     `…the probe refused: the request's, the probe's refusal said beside the call's and the engine told whose it was (${refused.s.fatal})`);
  const unanswered = engine({ act: "probe", suspect: true, probes: [{ state: "out", why: "no answer" }] });
  const u1 = await unanswered.fault(new Error("deadline"));
  ok(u1.turn.then === "stop" && unanswered.s.outage.reason === "deadline" && unanswered.s.providerStops === 1 && unanswered.s.halt.signal.aborted && unanswered.s.outages.join() === "true" && unanswered.s.back.join() === "t1" && u1.streak.suspect
     && said(unanswered.s, /^  w1: the provider is not answering \(deadline\) — t1 goes back to the pool unrecorded, and the follower waits for the provider$/),
     `…the probe unanswered: an outage begins, counted, the pass halted, the engine told, and the suspect back at the pool's front (${unanswered.s.errs.join(" | ")})`);
  const notSuspect = engine({ act: "outage", suspect: false });
  const n1 = await notSuspect.fault(new Error("model not found"));
  ok(n1.turn.then === "stop" && notSuspect.s.providerStops === 1 && notSuspect.s.back.length === 0 && notSuspect.s.probed === 0, `an outage at once, on an error that says nothing of the thought, begins one with no suspect set forward and no probe (${notSuspect.s.back.length} set forward)`);
  const stoppingProbe = engine({ act: "probe" });
  stoppingProbe.s.stopping = true;
  const sp = await stoppingProbe.fault(new Error("401"));
  const joined = engine({ act: "probe", suspect: true });
  joined.s.outage.begin("another worker's");
  const j1 = await joined.fault(new Error("401"));
  ok(sp.turn.then === "stop" && stoppingProbe.s.probed === 0 && j1.turn.then === "stop" && joined.s.probed === 0 && joined.s.outages.join() === "false" && joined.s.providerStops === 1,
     `a stopping pass hands the thought back unprobed, and another worker's outage is joined unprobed, the engine told it began none (${joined.s.outages.join()})`);

  // The pauses: called again after each, an outage past them under --follow, the thought's failure without.
  const pausing = engine({ act: "pause", suspect: true });
  const p0 = await pausing.fault(new Error("503"), 0);
  ok(p0.turn.then === "again" && pausing.s.paused === 1 && p0.streak.suspect && said(pausing.s, /^  w1: provider unavailable \(503\); pausing 0\.001 s$/), `a failing provider is paused for and called again, the engine told the pause ended (${pausing.s.errs.join(" | ")})`);
  const past = await pausing.fault(new Error("503"), 2, p0.streak);
  const pastOneShot = engine({ follow: false, act: "pause" });
  const po = await pastOneShot.fault(new Error("503"), 2);
  ok(past.turn.then === "stop" && pausing.s.outage.reason === "503" && pausing.s.back.join() === "t1" && po.turn.then === "failed" && po.turn.error === "provider error after 2 retries: 503" && po.turn.stopAfter,
     `…past the pauses a follower begins an outage, and a one-shot run fails the thought and stops after it (${past.turn.then}; ${po.turn.then === "failed" ? po.turn.error : po.turn.then})`);
  const woken = engine({ act: "pause", suspect: true });
  woken.s.duringPause = () => { woken.s.stopping = true; };
  const w1 = await woken.fault(new Error("503"), 0);
  const halted = engine({ act: "pause", suspect: true });
  halted.s.duringPause = () => { halted.s.outage.begin("another worker's"); };
  const h1 = await halted.fault(new Error("503"), 0);
  const haltedNoSuspect = engine({ act: "pause", suspect: false });
  haltedNoSuspect.s.duringPause = () => { haltedNoSuspect.s.outage.begin("another worker's"); };
  const h2 = await haltedNoSuspect.fault(new Error("429"), 0);
  ok(w1.turn.then === "stop" && woken.s.back.length === 0 && h1.turn.then === "stop" && halted.s.back.join() === "t1" && said(halted.s, /t1 was pausing on the provider when it stopped answering — a suspect of the outage too, back in the pool unrecorded$/) && h2.turn.then === "stop" && haltedNoSuspect.s.back.length === 0,
     `a stop during a pause hands the thought back; another worker's outage during it makes a thought whose streak could be its own a suspect of that outage, set forward and said, and no other (${halted.s.errs.at(-1)})`);

  const stoppingPause = engine({ act: "pause", suspect: true });
  stoppingPause.s.stopping = true;
  stoppingPause.s.outage.begin("another worker's");
  const s1 = await stoppingPause.fault(new Error("503"), 0);
  const standing = engine({ act: "pause", suspect: true });
  standing.s.outage.begin("another worker's");
  const s2 = await standing.fault(new Error("503"), 0);
  ok(s1.turn.then === "stop" && stoppingPause.s.paused === 0 && stoppingPause.s.errs.length === 0 && stoppingPause.s.back.length === 0 && s2.turn.then === "stop" && standing.s.paused === 0 && standing.s.back.join() === "t1" && !said(standing.s, /; pausing /),
     `a transient error on a stopping pass is not paused for, and joins no outage; one met while another worker's outage stands is not paused for either, and joins it as its suspect (${stoppingPause.s.errs.length} line(s); ${standing.s.errs.join(" | ")})`);

  // A suspect retried alone that errs again (SMD-2641): blamed on a probe made at once.
  const alone = (o: Parameters<typeof engine>[0], before = 0) => {
    const e = engine({ act: "outage", suspect: true, ...o });
    e.s.outage.begin("the first outage", "t1");
    e.s.outage.end();
    for (let k = 0; k < before; k++) {
      e.s.outage.blame("t1", "alone again", false);
      e.s.outage.end();
    }
    return e;
  };
  const aloneUp = alone({ probes: [{ state: "up" }] });
  const au = await aloneUp.fault(new Error("500"));
  ok(au.turn.then === "failed" && au.turn.error === "provider error again with this thought alone in flight, and a one-token call right after answered, so this thought's: 500 (--retry-failed revisits it)" && !au.turn.stopAfter && aloneUp.s.outage.reason === null && aloneUp.s.providerStops === 0,
     `a suspect alone that errs again, the probe made at once answering: its own, no outage (${au.turn.then === "failed" ? au.turn.error : au.turn.then})`);
  const aloneOut = alone({ probes: [{ state: "out", why: "no answer" }] });
  const ao = await aloneOut.fault(new Error("500"));
  ok(ao.turn.then === "stop" && aloneOut.s.outage.reason === "500" && aloneOut.s.back.join() === "t1" && said(aloneOut.s, new RegExp(`t1 goes back to the pool unrecorded — alone in flight, the one-token call after it unanswered \\(1 of ${ALONE_OUTAGES} before it is recorded failed\\), and the follower waits for the provider$`)),
     `…the probe unanswered: an outage it was alone at, counted against it and said (${aloneOut.s.errs.join(" | ")})`);
  const aloneLast = alone({ probes: [{ state: "out", why: "no answer" }] }, ALONE_OUTAGES - 1);
  const al = await aloneLast.fault(new Error("500"));
  ok(al.turn.then === "failed" && al.turn.stopAfter && al.turn.error === `provider error again with this thought alone in flight at ${ALONE_OUTAGES} outages, the one-token call after each unanswered, so this thought's: 500 (--retry-failed revisits it)` && aloneLast.s.outage.reason === "500" && aloneLast.s.providerStops === 1 && aloneLast.s.halt.signal.aborted && aloneLast.s.back.length === 0,
     `…and at the ${ALONE_OUTAGES}rd such outage its own: failed, the outage begun with no suspect set forward, the worker stopping after it (${al.turn.then === "failed" ? al.turn.error : al.turn.then})`);
  const aloneRefused = alone({ probes: [{ state: "refused", why: "bad key" }] });
  const ar = await aloneRefused.fault(new Error("500"));
  const aloneProbed = alone({ probedOut: true });
  const ap = await aloneProbed.fault(new Error("500"));
  ok(ar.turn.then === "stop" && aloneRefused.s.fatal === "a one-token call was refused (bad key), right after 500" && aloneRefused.s.refusedProbes === 1 && aloneRefused.s.outage.reason === null && ap.turn.then === "stop" && aloneProbed.s.probed === 0 && aloneProbed.s.outage.reason === "500",
     `…the probe refused: the request's, no outage; and an engine whose own probe already found no answer is not probed twice (${aloneRefused.s.fatal}; ${aloneProbed.s.probed} probe(s))`);

  // The record of a failure the worker stops after.
  const record = async (o: Parameters<typeof engine>[0], turn: (s: ReturnType<typeof engine>["s"]) => void = () => {}) => {
    const e = engine(o);
    turn(e.s);
    e.s.outage.begin("an outage", "t1");
    e.s.outage.end();
    const hb = { held: new Set(["t1"]), lost: new Set<string>(), beats: 0, consecutiveErrors: 0, claimed: () => {}, stop: () => {} };
    await recordFailedAndStop(e.host, { id: "t1", workerId: "w1", hb, error: "provider error after 3 retries: 503", unrecorded: () => { e.s.unrecorded++; } });
    return { s: e.s, hb };
  };
  const rec = await record({ released: true });
  ok(rec.s.failed === 1 && rec.s.lost === 0 && !rec.hb.held.has("t1") && !rec.s.outage.blames("t1") && rec.s.errs.join(" | ") === "  w1: provider still failing — this worker stops after this thought; the next poll goes on |   t1: provider error after 3 retries: 503",
     `recordFailedAndStop records the failure, counts it, settles the suspect and says both lines (${rec.s.errs.join(" | ")})`);
  const notOurs = await record({ released: false, follow: false });
  ok(notOurs.s.failed === 0 && notOurs.s.lost === 1 && notOurs.s.outage.blames("t1") && notOurs.s.errs.length === 3 && /the claim was no longer this worker's at release; the failure below was not recorded$/.test(notOurs.s.errs[0]) && /re-run when it is back$/.test(notOurs.s.errs[1]),
     `…a claim no longer this worker's is counted lost, said, and the suspect kept; a one-shot run says to re-run (${notOurs.s.errs.join(" | ")})`);
  const beaten = await record({ released: false }, (s) => { s.hardStopped = true; });
  const cut = await record({ released: pg("57P01") });
  const refusedRecord = await record({ released: pg("23514", "check constraint") });
  ok(beaten.s.errs.length === 0 && beaten.s.lost === 0 && cut.hb.held.has("t1") && cut.s.unrecorded === 1 && cut.s.lost === 0 && cut.s.errs.length === 1 && /recording nothing for t1; it returns to the pool when the database answers$/.test(cut.s.errs[0])
     && refusedRecord.s.lost === 1 && /^  t1: could not record the failure \(check constraint\)$/.test(refusedRecord.s.errs[0]) && refusedRecord.s.unrecorded === 0,
     `…the hard stop's release beating it says nothing; the database gone keeps the row this worker's, the engine's count taken back; any other refusal is said and the row counted lost (${cut.s.errs.join(" | ")}; ${refusedRecord.s.errs[0]})`);
}

// ---------------------------------------------------------------------------
// db/claim-loop.ts's setBackAborted and releaseFinished (SMD-4308): a call
// its caller aborted, and a finished claim's release, over a stand-in engine.
// ---------------------------------------------------------------------------
{
  const { setBackAborted, releaseFinished } = await import("./claim-loop.ts");
  const { ProviderOutage, SUSPECT_WINDOW_MS } = await import("./worker-bootstrap.ts");
  const pg = (errno: string, message = `database error ${errno}`) => Object.assign(new Error(message), { name: "PostgresError", errno });
  /** A stand-in engine and database: `setBack` is what the set-back's UPDATE returns, `row` the claim's row a lost read finds, `exists` whether the thought is still there. */
  const engine = (o: { follow?: boolean; limit?: number; setBack?: boolean | Error; row?: string | null; exists?: boolean } = {}) => {
    const s = { errs: [] as string[], hardStopped: false, failed: 0, lost: 0, vanished: 0, progress: 0, statements: [] as string[], outage: new ProviderOutage(() => 0, SUSPECT_WINDOW_MS, true), taken: new Set(["t1", "t2"]) };
    const sql = ((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("UPDATE thought_work_claims")) {
        s.statements.push("set-back");
        return o.setBack instanceof Error ? Promise.reject(o.setBack) : Promise.resolve(o.setBack === false ? [] : [{ ok: 1 }]);
      }
      if (text.includes("SELECT EXISTS")) {
        s.statements.push("exists");
        return Promise.resolve([{ exists: o.exists ?? true }]);
      }
      s.statements.push("lost-read");
      return Promise.resolve(o.row == null ? [] : [{ status: o.row, worker_id: null }]);
    }) as unknown as import("bun").SQL;
    const host: import("./claim-loop.ts").ReleaseHost = {
      sql, job: "test:job", follow: o.follow ?? true, err: (l) => s.errs.push(l), hardStopped: () => s.hardStopped, outage: s.outage, limit: o.limit ?? 0, taken: s.taken,
      count: { failed: () => { s.failed++; }, lost: () => { s.lost++; }, vanished: () => { s.vanished++; } }, progress: () => { s.progress++; },
    };
    const hb = { held: new Set(["t1"]), lost: new Set<string>(), beats: 0, consecutiveErrors: 0, claimed: () => {}, stop: () => {} };
    return { s, host, hb, t: { id: "t1", workerId: "w1", hb } };
  };

  // A call the pass's caller aborted: the thought to the back of the queue.
  const back = engine({ limit: 5 });
  const b1 = await setBackAborted(back.host, back.t, "judge call");
  const noLimit = engine();
  await setBackAborted(noLimit.host, noLimit.t, "call");
  ok(JSON.stringify(b1) === "{}" && !back.hb.held.has("t1") && !back.s.taken.has("t1") && back.s.taken.has("t2") && back.s.statements.join() === "set-back" && back.s.errs.length === 0 && noLimit.s.taken.has("t1"),
     `setBackAborted sets the thought back, out of the heartbeat's set, and out of --limit's count where there is a limit (${JSON.stringify(b1)}; taken ${[...back.s.taken].join()}, without a limit ${[...noLimit.s.taken].join()})`);
  const reaped = engine({ limit: 5, setBack: false, row: "pending" });
  const b2 = await setBackAborted(reaped.host, reaped.t, "call");
  const deleted = engine({ setBack: false, row: null });
  const b3 = await setBackAborted(deleted.host, deleted.t, "call");
  ok(b2 !== "stop" && b2.gone === "lost" && reaped.s.taken.has("t1") && reaped.s.statements.join() === "set-back,lost-read" && reaped.s.errs.length === 1 && /^  t1: back in the pool/.test(reaped.s.errs[0]) && b3 !== "stop" && b3.gone === "deleted",
     `…a claim no longer this worker's is not set back: its row is read and said, and it is lost or deleted by what the row says, still in --limit's count (${JSON.stringify(b2)}, ${JSON.stringify(b3)}; ${reaped.s.errs[0]})`);
  const refusedBack = engine({ setBack: pg("57P01") });
  const b4 = await setBackAborted(refusedBack.host, refusedBack.t, "judge call");
  ok(b4 === "stop" && refusedBack.hb.held.has("t1") && refusedBack.s.errs.join() === "  w1: could not set t1 back in the queue after its judge call was aborted (database error 57P01) — this worker stops, returning it with its leases",
     `…and a set-back the database refuses stops the worker, the thought this worker's again, the engine's word for the call in the line (${refusedBack.s.errs.join()})`);

  // The release of a finished claim.
  const finish = async (o: Parameters<typeof engine>[0] & { release?: boolean | Error; failed?: string | null; hardStopped?: boolean }) => {
    const e = engine(o);
    e.s.hardStopped = o.hardStopped ?? false;
    e.hb.held.delete("t1");
    e.s.outage.begin("an outage", "t1");
    e.s.outage.end();
    let succeeded = 0;
    const answer = await releaseFinished(e.host, e.t, {
      release: () => (o.release instanceof Error ? Promise.reject(o.release) : Promise.resolve(o.release ?? true)),
      failed: o.failed ?? null, doing: "judged", lapsedWhy: "its lease lapsed", succeeded: () => { succeeded++; },
    });
    return { answer, succeeded, s: e.s, hb: e.hb };
  };
  const good = await finish({});
  const bad = await finish({ failed: "the judge refused it" });
  ok(good.answer === "next" && good.succeeded === 1 && good.s.failed === 0 && good.s.errs.length === 0 && good.s.progress === 1 && !good.s.outage.blames("t1") && good.s.statements.length === 0
     && bad.answer === "next" && bad.succeeded === 0 && bad.s.failed === 1 && bad.s.errs.join() === "  t1: the judge refused it" && bad.s.progress === 1 && !bad.s.outage.blames("t1"),
     `releaseFinished: a release that went through counts the thought the engine's way when it succeeded, failed and said when it failed, a suspect no longer either way, and the progress line told (${bad.s.errs.join()})`);
  const lapsed = await finish({ release: false, failed: "the judge refused it" });
  const lapsedGood = await finish({ release: false });
  ok(lapsed.answer === "next" && lapsed.s.lost === 1 && lapsed.s.failed === 0 && lapsed.s.progress === 1 && lapsed.s.outage.blames("t1") && lapsed.s.statements.join() === "exists"
     && lapsed.s.errs.join(" | ") === "  t1: the claim was no longer this worker's at release — its lease lapsed; the row is the pool's or another worker's now |   t1: the judge refused it (not recorded — the row was not this worker's)"
     && lapsedGood.s.errs.length === 1 && lapsedGood.succeeded === 0 && lapsedGood.s.lost === 1,
     `…a claim no longer this worker's at release is counted lost, with the engine's reasons, a failure said as not recorded, and the suspect kept (${lapsed.s.errs.join(" | ")})`);
  const goneNow = await finish({ release: false, exists: false });
  const beaten = await finish({ release: false, hardStopped: true });
  ok(goneNow.answer === "next" && goneNow.s.vanished === 1 && goneNow.s.lost === 0 && goneNow.s.progress === 0 && goneNow.s.errs.join() === "  t1: deleted while it was being judged" && beaten.answer === "stop" && beaten.s.errs.length === 0 && beaten.s.lost === 0,
     `…a thought deleted meanwhile is counted so and said in the engine's word; the hard stop's release beating this one stops the worker with nothing said (${goneNow.s.errs.join()}; ${beaten.answer})`);
  const cut = await finish({ release: pg("57P01") });
  const cutOneShot = await finish({ release: pg("57P01"), follow: false });
  const refusedRelease = await finish({ release: pg("42501", "permission denied for function release_thought") });
  ok(cut.answer === "stop" && cut.hb.held.has("t1") && cut.s.errs.join() === "  t1: could not release the claim (database error 57P01) — this worker stops" && cut.s.progress === 0
     && cutOneShot.answer === "stop" && !cutOneShot.hb.held.has("t1") && refusedRelease.answer === "stop" && !refusedRelease.hb.held.has("t1") && /could not release the claim \(permission denied for function release_thought\)/.test(refusedRelease.s.errs[0]),
     `…and a release the database refuses stops the worker with it said; under --follow with the database gone the thought is this worker's again, for the finally to return (${cut.s.errs.join()})`);
}

listener.stop(true);
report();
