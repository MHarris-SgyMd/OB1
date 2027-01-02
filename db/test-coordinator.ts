#!/usr/bin/env bun
/**
 * test-coordinator.ts — the coordinator's first form (db/coordinator.ts,
 * SMD-3476), hermetic: no Postgres, no model, no network.
 *
 * What OB1_PASSES runs (sleep winning over workers, a name that is no pass
 * left out, none named none run); each child's settings (its own, the shared
 * ones, never another's or the coordinator's); each child's command line, as
 * its compose service ran it; and compose.yaml's coordinator handed every
 * setting some child owns, with none it does not account for.
 *
 * As root — CI runs it in the coordinator's own container — the planted
 * pair: two children run by coordinate() as their own users, one holding a
 * secret in its environment, the other trying to read it through
 * /proc/<pid>/environ. It must be refused, while the coordinator reads it
 * (so the pid read is the right one). Run as anyone else, that part says it
 * did not run, and `--require-root` makes that a failure.
 */

import { chmodSync, existsSync, lchownSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILDREN, COORDINATOR_OWN, OWNED, PASSES, childEnv, childHome, coordinate as startCoordinator, coordinatorValue, planPasses, relayMark, relaySettings, runOnce, type Child } from "./coordinator.ts";
import type { Relay, RelayPort } from "./slot-relay.ts";
import { hashKey, parseRegistry, startBroker } from "../deploy/federated/broker.ts";
import { rowWriter } from "./pass-stamp.ts";
import { relayKeyProblem } from "../server-portable/slots.ts";
import { supervise } from "./supervise.ts";
import { createAssert, stopOnCut, type BooleanAssert } from "./test-support.ts";

const { assert, report, cut } = createAssert();
/**
 * Every coordinator the suite runs in its own process, and the directories it makes, held until they end: a run cut
 * by a signal or a throw sends each coordinator its stop, which signals the scripts it planted (three of them run
 * until a SIGTERM), and removes the directories (SMD-5490).
 */
const atCut = stopOnCut(cut);
const coordinate = (opts: Parameters<typeof startCoordinator>[0]) => atCut.supervisor(startCoordinator(opts));
const ok: BooleanAssert = assert;

const names = (raw: string | undefined) => planPasses(raw).children.map((c) => c.name).join(",");

// ---------------------------------------------------------------------------
// planPasses — what OB1_PASSES runs.
// ---------------------------------------------------------------------------
{
  ok(names("sleep,board-sync") === "board-sync,sleep", `sleep and board-sync, board-sync first (${names("sleep,board-sync")})`);
  ok(names("workers") === "extract,consolidate", `workers is the two followers (${names("workers")})`);
  ok(names(" board-sync  workers ,") === "board-sync,extract,consolidate", "commas or spaces, either, around the names");
  ok(names("sleep sleep") === "sleep", "a name twice runs once");
  const both = planPasses("workers,sleep");
  ok(both.children.map((c) => c.name).join(",") === "sleep" && both.lines.length === 1 && /names both sleep and workers, which never run together — sleep runs/.test(both.lines[0]),
    `sleep and workers named together: sleep runs, the followers do not, and the log says so (${both.lines.join(" | ")})`);
  const odd = planPasses("sleep,extract");
  ok(odd.children.map((c) => c.name).join(",") === "sleep" && odd.lines.some((l) => /names 'extract', which is no pass \(sleep, workers, board-sync\) — it is left out, the rest run/.test(l)),
    `a name that is no pass is left out and said, the rest run (${odd.lines.join(" | ")})`);
  for (const raw of [undefined, "", " , "]) {
    const none = planPasses(raw);
    ok(none.children.length === 0 && none.lines.length === 1 && /names no pass, so none runs/.test(none.lines[0]), `nothing named (${JSON.stringify(raw)}): none runs, and the log says how to name them`);
  }
  ok(planPasses("sleep").lines.length === 0, "a list that holds only passes says nothing of it");
  const stale = planPasses("", "auth, sleep,board-sync");
  ok(stale.lines.some((l) => /^coordinator: COMPOSE_PROFILES names sleep and board-sync, a profile no longer \(SMD-3476\) — it starts nothing; the coordinator runs what OB1_PASSES names, so name them there/.test(l)) && planPasses("sleep", "auth,observability").lines.length === 0,
    `a COMPOSE_PROFILES still naming a retired profile is said, a live profile not (${stale.lines.join(" | ")})`);
  ok(JSON.stringify(PASSES) === JSON.stringify(["sleep", "workers", "board-sync"]), "the three passes");
}

// ---------------------------------------------------------------------------
// childEnv — each child's own settings and the shared ones, never another's.
// ---------------------------------------------------------------------------
{
  const env = {
    PATH: "/usr/bin", DATABASE_URL: "postgres://x", OB1_LLM_BASE_URL: "http://m", OB1_EXTRACT_CHUNK_TOKENS: "900",
    MCP_ACCESS_KEYS: "keys", OB1_WORKER_KEY: "wk", LINEAR_API_KEY: "lin", LINEAR_COMMENT_API_KEY: "linc", OB1_BOARD_SYNC_INTERVAL: "300",
    OB1_SLEEP_CAPTURE: "60", OB1_SLEEP_DUMP_DIR: "/d", OB1_EXTRACT_FOLLOW: "30", OB1_CONSOLIDATE_WORKERS: "2",
    OB1_PASSES: "sleep", PORT: "", UNSET: undefined,
    OB1_SLOT_BROKER_URL: "ws://host.containers.internal:8095/v1/slots", OB1_SLOT_BROKER_KEY: "slot_brain", OB1_SLOT_RELAY_KEY: "relay-key-of-this-brain",
  };
  const of = (name: keyof typeof CHILDREN) => childEnv(CHILDREN[name], env);
  const board = of("board-sync");
  ok(board.LINEAR_API_KEY === "lin" && board.LINEAR_COMMENT_API_KEY === "linc" && board.OB1_BOARD_SYNC_INTERVAL === "300"
      && !("OB1_WORKER_KEY" in board) && !("MCP_ACCESS_KEYS" in board) && !("OB1_SLEEP_CAPTURE" in board) && !("OB1_EXTRACT_FOLLOW" in board),
    `board-sync: its Linear keys, never the worker key, the key list or another pass's settings (${Object.keys(board).sort().join(",")})`);
  const sleep = of("sleep");
  ok(sleep.OB1_WORKER_KEY === "wk" && sleep.MCP_ACCESS_KEYS === "keys" && sleep.OB1_SLEEP_CAPTURE === "60" && sleep.OB1_SLEEP_DUMP_DIR === "/d"
      && !("LINEAR_API_KEY" in sleep) && !("LINEAR_COMMENT_API_KEY" in sleep) && !("OB1_EXTRACT_FOLLOW" in sleep) && !("OB1_CONSOLIDATE_WORKERS" in sleep),
    `sleep: the worker key, the key list and its own settings, never Linear's or the followers' (${Object.keys(sleep).sort().join(",")})`);
  const extract = of("extract");
  ok(extract.OB1_EXTRACT_FOLLOW === "30" && extract.OB1_WORKER_KEY === "wk" && !("OB1_CONSOLIDATE_WORKERS" in extract) && !("OB1_SLEEP_CAPTURE" in extract) && !("LINEAR_API_KEY" in extract),
    "extract: its own two settings and the worker's, never consolidate's, sleep's or Linear's");
  for (const name of Object.keys(CHILDREN) as (keyof typeof CHILDREN)[]) {
    const e = of(name);
    ok(e.PATH === "/usr/bin" && e.DATABASE_URL === "postgres://x" && e.OB1_LLM_BASE_URL === "http://m" && e.OB1_EXTRACT_CHUNK_TOKENS === "900",
      `${name}: the shared settings, OB1_EXTRACT_CHUNK_TOKENS among them (the server's, though it starts like extract's own)`);
    ok(!("OB1_PASSES" in e) && !("PORT" in e) && !("UNSET" in e) && !("OB1_SLOT_BROKER_URL" in e) && !("OB1_SLOT_BROKER_KEY" in e) && !("OB1_SLOT_RELAY" in e) && !("OB1_SLOT_RELAY_KEY" in e),
      `${name}: never the coordinator's own settings — the slot broker's URL and key (SMD-3379 PR 3b-1) and the api's key to its relay (PR 3b-2) among them — nor an unset one`);
  }
  ok(childEnv(CHILDREN.sleep, env, { HOME: "/tmp/ob1-sleep-x" }).HOME === "/tmp/ob1-sleep-x" && childHome(CHILDREN.sleep) === "/tmp/ob1-sleep-", "a HOME of its own, given, beneath its prefix");
  const uids = Object.values(CHILDREN).map((c) => c.uid);
  ok(new Set(uids).size === uids.length && uids.every((u) => u > 1001 && u < 65534), `a uid each, none the CI runner's 1001 nor nobody's (${uids.join(",")})`);
}

// ---------------------------------------------------------------------------
// The command lines — the ones the four services ran.
// ---------------------------------------------------------------------------
{
  const args = (name: keyof typeof CHILDREN, env: Record<string, string> = {}) => CHILDREN[name].args(env).join(" ");
  ok(args("board-sync") === "--trigger --interval 300" && args("board-sync", { OB1_BOARD_SYNC_INTERVAL: " 60 " }) === "--trigger --interval 60" && args("board-sync", { OB1_BOARD_SYNC_INTERVAL: "5" }) === "--trigger --interval 5",
    `board-sync: --trigger, its interval handed in as --interval, trimmed — one the tool does not take its own to refuse (${args("board-sync")})`);
  const every = CHILDREN["board-sync"].every!;
  ok(every({}) === 300_000 && every({ OB1_BOARD_SYNC_INTERVAL: " 60 " }) === 60_000 && every({ OB1_BOARD_SYNC_INTERVAL: "1209600" }) === 1_209_600_000 && every({ OB1_BOARD_SYNC_INTERVAL: "2147483" }) === 2_147_483_000 && CHILDREN["board-sync"].digits.length === 0 && CHILDREN.sleep.every === undefined,
    `board-sync's trigger every OB1_BOARD_SYNC_INTERVAL seconds (300 unset), up to setInterval's bound; the followers sent none (${every({})}, ${every({ OB1_BOARD_SYNC_INTERVAL: " 60 " })})`);
  // A value the tool refuses runs no clock: past setInterval's bound one would fire every millisecond, under a second it would land before the tool's handler.
  const refusedClock = ["2147484", "99999999", "5", "0.5", "-1", "0x10", "1e3", "x"].filter((v) => every({ OB1_BOARD_SYNC_INTERVAL: v }) !== undefined);
  ok(refusedClock.length === 0, `an interval the tool refuses (past setInterval's bound, under 10 s, not whole seconds) runs no clock (ran one: ${refusedClock.join(", ") || "none"})`);
  ok(args("extract") === "--follow --workers 1" && args("extract", { OB1_EXTRACT_FOLLOW: "30", OB1_EXTRACT_WORKERS: "2" }) === "--follow 30 --workers 2",
    "extract: --follow with its seconds only when set, one worker unless set");
  ok(args("consolidate") === "--follow --workers 1" && args("consolidate", { OB1_CONSOLIDATE_FOLLOW: "45" }) === "--follow 45 --workers 1", "consolidate: the same");
  ok(args("sleep") === "--follow --capture 20 --abort-after 60 --reembed-share 120 --max-wait 60 --rescan 3600 --poll 5 --workers 1 --statement-timeout 300 --work-mem 4 --maintenance-work-mem 64"
      && args("sleep", { OB1_SLEEP_CAPTURE: "45" }).includes("--capture 45") && CHILDREN.sleep.digits.includes("OB1_SLEEP_CAPTURE")
      && args("sleep", { OB1_SLEEP_ABORT_AFTER: "90" }).includes("--abort-after 90") && CHILDREN.sleep.digits.includes("OB1_SLEEP_ABORT_AFTER")
      && args("sleep", { OB1_SLEEP_REEMBED_SHARE: "0" }).includes("--reembed-share 0") && CHILDREN.sleep.digits.includes("OB1_SLEEP_REEMBED_SHARE")
      && args("sleep", { OB1_SLEEP_MAX_WAIT: "120" }).includes("--max-wait 120") && CHILDREN.sleep.digits.includes("OB1_SLEEP_MAX_WAIT")
      && args("sleep", { OB1_SLEEP_RESCAN: "600" }).includes("--rescan 600") && CHILDREN.sleep.digits.includes("OB1_SLEEP_RESCAN")
      && !args("sleep", { OB1_SLEEP_QUIET: "300", OB1_SLEEP_BUDGET: "60" }).includes("--quiet") && !args("sleep", { OB1_SLEEP_BUDGET: "60" }).includes("--budget"),
    `sleep: the service's defaults (${args("sleep")})`);
  const dumped = CHILDREN.sleep.args({ OB1_SLEEP_DUMP_DIR: "/var/lib/ob1/no such dir", OB1_SLEEP_STATEMENT_TIMEOUT: "0" });
  ok(dumped.slice(-2).join("|") === "--dump-dir|/var/lib/ob1/no such dir" && dumped[dumped.indexOf("--statement-timeout") + 1] === "0",
    "sleep: --dump-dir only when set, the path one argument with its space; a 0 kept, not the default");
  // Re-tag's opt-out (SMD-2298 PR 4b-3): handed as it is, sleep the judge of the word; unset or blank, no flag, re-tag on.
  const retagOff = CHILDREN.sleep.args({ OB1_SLEEP_RETAG: "off" });
  ok(retagOff.slice(-2).join("|") === "--retag|off" && CHILDREN.sleep.args({ OB1_SLEEP_RETAG: "maybe" }).slice(-2).join("|") === "--retag|maybe"
      && !args("sleep").includes("--retag") && !args("sleep", { OB1_SLEEP_RETAG: "" }).includes("--retag") && CHILDREN.sleep.own.includes("OB1_SLEEP_RETAG") && !CHILDREN.sleep.digits.includes("OB1_SLEEP_RETAG" as never),
    `sleep: OB1_SLEEP_RETAG handed as --retag, a word sleep refuses unless on or off; unset or blank, none (${retagOff.join(" ")})`);
  ok(CHILDREN.sleep.requireKey && CHILDREN.extract.requireKey && CHILDREN.consolidate.requireKey && !CHILDREN["board-sync"].requireKey,
    "the key guard on the three that name themselves by OB1_WORKER_KEY, not on board-sync");
  ok(CHILDREN.sleep.digits.length === 10 && CHILDREN.extract.digits.join() === "OB1_EXTRACT_FOLLOW,OB1_EXTRACT_WORKERS", "every number setting guarded digits only");
}

// ---------------------------------------------------------------------------
// A child that cannot be started — a path that is not there, as a uid the
// runtime does not map would be — is said and tried again on the clock; the
// supervisor never throws, so the coordinator never exits into a crash loop.
// ---------------------------------------------------------------------------
{
  const said: string[] = [];
  const s = supervise({ worker: "board-sync", cmd: ["/nonexistent/ob1-no-such-binary"], sql: null, waits: { first: 60_000, max: 60_000, reset: 60_000 }, writer: { out: (l) => said.push(l), err: (l) => said.push(l) } });
  for (let i = 0; i < 50 && !said.some((l) => /exited 127/.test(l)); i++) await Bun.sleep(20);
  let settled: number | string = "pending";
  void s.done.then((c) => { settled = c; }, (e) => { settled = `threw: ${(e as Error).message}`; });
  await Bun.sleep(50);
  const pending = settled;
  s.stop("SIGTERM");
  const code = await Promise.race([s.done.catch((e) => `threw: ${(e as Error).message}`), Bun.sleep(1000).then(() => "hung")]);
  ok(said.some((l) => /^supervise: board-sync could not be started \(/.test(l)) && said.some((l) => /^supervise: board-sync exited 127 after \d+ s; it runs again at /.test(l)) && pending === "pending" && code === 0,
    `a child that cannot be started is said, held for its next try, and a stop ends it with 0 — never a throw (${said.join(" | ").slice(0, 200)}; then ${String(pending)}, ${String(code)})`);
}

// ---------------------------------------------------------------------------
// The CLI: no argument but `run <pass> [args…]`, which runs that pass's script
// once with those args and exits with its code; anything else is usage (2).
// ---------------------------------------------------------------------------
{
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "coordinator.ts"), ...args], { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
  const usage = cli("--passes", "sleep");
  const unknown = cli("run", "reembed");
  const help = cli("run", "sleep", "--help");
  const oneTrigger = cli("run", "board-sync", "--trigger");
  ok(usage.exitCode === 2 && /takes no arguments — OB1_PASSES names the passes it runs/.test(usage.stderr.toString()) && unknown.exitCode === 2,
    `an argument other than run, or run of no pass, is usage (2) (${usage.exitCode}, ${unknown.exitCode})`);
  ok(oneTrigger.exitCode === 2 && /run board-sync takes no --trigger: that is the coordinator's own mode/.test(oneTrigger.stderr.toString()),
    `run board-sync --trigger is refused: the trigger's clock is the coordinator's alone (${oneTrigger.exitCode})`);
  ok(help.exitCode === 0 && /^usage: bun db\/sleep\.ts/m.test(help.stdout.toString() + help.stderr.toString()),
    `run sleep --help runs the scheduler's own script with those args, and exits with its code (${help.exitCode})`);
}

// ---------------------------------------------------------------------------
// compose.yaml's coordinator: every setting some child owns handed in, and
// none it does not account for — the server's anchor, a child's, its own.
// ---------------------------------------------------------------------------
const composePath = join(import.meta.dir, "../deploy/compose.yaml");
// In the coordinator's container only db/ and server-portable/ are mounted: there, --require-root runs the planted pair alone.
if (!existsSync(composePath)) {
  ok(process.argv.includes("--require-root"), `${composePath} is where a checkout has it`);
} else {
  const compose = Bun.YAML.parse(readFileSync(composePath, "utf8")) as {
    services: Record<string, { environment?: Record<string, unknown>; command?: string[]; profiles?: string[]; "x-env"?: Record<string, unknown> }>;
  };
  const server = Object.keys(compose.services.api["x-env"] ?? {});
  const coordinator = compose.services.coordinator;
  const keys = Object.keys(coordinator?.environment ?? {});
  const unaccounted = keys.filter((k) => !server.includes(k) && !OWNED.has(k) && !COORDINATOR_OWN.includes(k));
  const missing = [...OWNED, "OB1_PASSES"].filter((k) => !keys.includes(k));
  ok(server.length > 20 && keys.length > server.length, `the server's anchor read (${server.length} settings), the coordinator's environment holding it and more (${keys.length})`);
  ok(unaccounted.length === 0, `every setting the coordinator is handed is the server's, a child's or its own (unaccounted: ${unaccounted.join(", ") || "none"})`);
  ok(missing.length === 0, `every setting a child owns is handed to the coordinator (missing: ${missing.join(", ") || "none"})`);
  ok(JSON.stringify(coordinator?.command) === JSON.stringify(["db/coordinator.ts"]) && coordinator?.profiles === undefined, "its command is the coordinator, and it is a default service");

  // The image carries what the passes and the servers import: every db/ module in
  // their graph is a top-level file .dockerignore lets into the server image's
  // context and its Dockerfile copies by name — and it copies no db/ script
  // beyond them. The servers' entries reach db/ too: the plugin SDK reads
  // db/sensitivity.ts (SMD-4721). Not dashboard/serve.ts: it imports the GUI's
  // build output, which a checkout lacks until the image builds it, so bun build
  // cannot read its graph here; it imports nothing of db/.
  const out = atCut.dir(mkdtempSync(join(tmpdir(), "ob1-coordinator-graph-")));
  try {
    const servers = ["../server-portable/api.ts", "../server-portable/preflight.ts", "../mcp-server/index.ts"];
    const entries = ["coordinator.ts", ...new Set(Object.values(CHILDREN).map((c) => c.script)), ...servers].map((f) => join(import.meta.dir, f));
    const built = Bun.spawnSync([process.execPath, "build", ...entries, "--target", "bun", "--packages", "external", "--outdir", out, `--metafile=${join(out, "meta.json")}`], { cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe" });
    const inputs = built.exitCode === 0 ? Object.keys(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).inputs as Record<string, unknown>) : [];
    const dbFiles = inputs.filter((f) => f.startsWith("db/"));
    const rules = readFileSync(join(import.meta.dir, "../.dockerignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.*/)?").replace(/\*/g, "[^/]*")}$`);
    const kept = (file: string) => rules.reduce((keep, rule) => (rule.startsWith("!") ? (glob(rule.slice(1)).test(file) ? true : keep) : glob(rule).test(file) ? false : keep), true);
    const dockerfile = readFileSync(join(import.meta.dir, "../server-portable/Dockerfile"), "utf8");
    // Every db/ file a COPY into /app/db/ names, continuation lines joined.
    const copied = new Set(dockerfile.replace(/\\\n\s*/g, " ").split("\n").filter((l) => /^COPY .* \/app\/db\/$/.test(l)).flatMap((l) => l.split(/\s+/).slice(1, -1)));
    const missing = dbFiles.filter((f) => f.split("/").length !== 2 || !kept(f) || !copied.has(f));
    const extra = [...copied].filter((f) => f.endsWith(".ts") && !dbFiles.includes(f));
    ok(built.exitCode === 0 && dbFiles.length >= 15 && dbFiles.includes("db/sleep.ts") && dbFiles.includes("db/supervise.ts") && dbFiles.includes("db/sensitivity.ts"), `the passes' and the servers' import graph read (${dbFiles.length} db/ modules${built.exitCode === 0 ? "" : `; bun build: ${built.stderr.toString().slice(0, 200)}`})`);
    ok(missing.length === 0, `every db/ module the passes and the servers import reaches the server image: .dockerignore lets it in and the Dockerfile copies it (missing: ${missing.join(", ") || "none"})`);
    ok(extra.length === 0 && copied.has("db/config.mjs"), `…and the image copies no db/ script the passes and the servers do not import (extra: ${extra.join(", ") || "none"})`);
    ok(!kept("db/test-coordinator.ts") && !kept("db/test-live.ts"), "…and the suites stay out of it (the guard's teeth: the rules do exclude)");
    // deploy/ too (SMD-5504): the coordinator's dispatch lints and reads a plugin's workflow files by the workflow
    // rules' own functions, so that module is in the graph, and the image copies it to where the import resolves.
    const deployFiles = inputs.filter((f) => f.startsWith("deploy/"));
    const lines = dockerfile.replace(/\\\n\s*/g, " ").split("\n");
    const copiedTo = (f: string) => lines.some((l) => l.startsWith("COPY ") && l.split(/\s+/).slice(1, -1).includes(f) && l.split(/\s+/).at(-1) === `/app/${f.slice(0, f.lastIndexOf("/") + 1)}`);
    const unshipped = deployFiles.filter((f) => !kept(f) || !copiedTo(f));
    ok(deployFiles.includes("deploy/orchestration/workflow-rules.ts") && unshipped.length === 0, `every deploy/ module the coordinator and the servers import reaches the image, at its own path (${deployFiles.join(", ")}; missing: ${unshipped.join(", ") || "none"})`);
  } finally {
    atCut.removeDir(out);
  }
  ok(!["sleep", "extract", "consolidate", "board-sync"].some((s) => s in compose.services), "the four services it replaced are gone");
}

// ---------------------------------------------------------------------------
// The slot relay (SMD-3379 PR 3b-1): its settings read, and each child started
// with a channel to it and told so, only where there is one.
// ---------------------------------------------------------------------------
{
  const url = "ws://host.containers.internal:8095/v1/slots";
  ok(relaySettings({}) === null && relaySettings({ OB1_SLOT_BROKER_URL: " ", OB1_SLOT_BROKER_KEY: "" }) === null, "no broker settings: no relay, and nothing said");
  const both = relaySettings({ OB1_SLOT_BROKER_URL: ` ${url} `, OB1_SLOT_BROKER_KEY: " slot_k " });
  ok(!!both && "url" in both && both.url === url && both.key === "slot_k", `both set: the URL and key, trimmed (${JSON.stringify(both)})`);
  const halves = [relaySettings({ OB1_SLOT_BROKER_URL: url }), relaySettings({ OB1_SLOT_BROKER_KEY: "slot_k" })];
  ok(halves.every((h) => !!h && "problem" in h && /is unset beside/.test(h.problem)) && /OB1_SLOT_BROKER_KEY is unset/.test((halves[0] as { problem: string }).problem),
    `one without the other: said, naming the one unset, and no relay (${JSON.stringify(halves)})`);
  ok(["http://host:8095/v1/slots", "not a url"].every((u) => { const r = relaySettings({ OB1_SLOT_BROKER_URL: u, OB1_SLOT_BROKER_KEY: "k" }); return !!r && "problem" in r && /no ws:\/\/ or wss:\/\//.test(r.problem); })
      && (() => { const r = relaySettings({ OB1_SLOT_BROKER_URL: "wss://broker.example/v1/slots", OB1_SLOT_BROKER_KEY: "k" }); return !!r && "url" in r; })(),
    "a URL that is no ws:// or wss:// one is said; wss is taken");

  const dir = atCut.dir(mkdtempSync(join(tmpdir(), "ob1-coordinator-relay-")));
  const probe = join(dir, "probe.ts");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PROBE_OUT, JSON.stringify({ relay: process.env.OB1_SLOT_RELAY ?? null, channel: typeof process.send, key: "OB1_SLOT_BROKER_KEY" in process.env }));\nif (typeof process.send === "function") process.send({ slot: "ask", id: "p1", base: "http://h:1/v1", model: "m", cls: "background" });\nsetInterval(() => {}, 1000);\nprocess.on("SIGTERM", () => process.exit(0));\n`);
  const runWith = async (relay: Relay | null, out: string) => {
    const frames: unknown[] = [];
    let attached = 0, detached = 0;
    const c = coordinate({
      env: { PATH: process.env.PATH ?? "", PROBE_OUT: out, OB1_SLOT_BROKER_URL: url, OB1_SLOT_BROKER_KEY: "slot_k" }, sql: null, asOwnUsers: false,
      children: [{ ...CHILDREN["board-sync"], script: probe, args: () => [] }], writer: { out: () => {}, err: () => {} },
      relay: relay ? { ...relay, port: () => ({ onMessage: (m) => frames.push(m), attach: () => { attached++; }, detach: () => { detached++; } }) } : null,
    });
    for (let i = 0; i < 100 && !existsSync(out); i++) await Bun.sleep(50);
    for (let i = 0; i < 40 && relay && frames.length === 0; i++) await Bun.sleep(50);
    c.stop("SIGTERM");
    await Promise.race([c.done, Bun.sleep(5000)]);
    return { seen: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null, frames, attached, detached };
  };
  const fake: Relay = { port: () => ({ onMessage: () => {}, attach: () => {}, detach: () => {} }) as RelayPort, state: () => ({ broker: "up", boot: null, since: 0, asks: 0, parked: 0, grants: 0, own: 0 }), stop: async () => {} };
  const withRelay = await runWith(fake, join(dir, "with.json"));
  ok(withRelay.seen?.relay === "ipc" && withRelay.seen?.channel === "function" && withRelay.seen?.key === false,
    `under a relay, a child is told OB1_SLOT_RELAY=ipc and has a channel — never the broker's key (${JSON.stringify(withRelay.seen)})`);
  ok(withRelay.frames.length === 1 && (withRelay.frames[0] as { id?: string }).id === "p1" && withRelay.attached === 1 && withRelay.detached === 1,
    `its frames reach the relay's port, attached at its start and detached at its end (${withRelay.frames.length} frame, ${withRelay.attached}/${withRelay.detached})`);
  const without = await runWith(null, join(dir, "without.json"));
  ok(without.seen?.relay === null && without.seen?.channel === "undefined", `without one, no flag and no channel (${JSON.stringify(without.seen)})`);

  // The relay the coordinator opens itself, from its environment, to a real broker: the planted child's ask counted there.
  const reg = parseRegistry(`broker:\n  warm_s: 0\nservers:\n  o:\n    bases: [http://h:1/v1]\n    slots: 1\n    reserve: 0\nbrains:\n  b:\n    key: "${hashKey("slot_k")}"\n`).registry!;
  const broker = startBroker(reg, { port: 0, log: () => {} });
  try {
    const out = join(dir, "real.json");
    const c = coordinate({
      env: { PATH: process.env.PATH ?? "", PROBE_OUT: out, OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${broker.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k" }, sql: null, asOwnUsers: false,
      children: [{ ...CHILDREN["board-sync"], script: probe, args: () => [] }], writer: { out: () => {}, err: () => {} },
    });
    let counted = false;
    for (let i = 0; i < 100 && !counted; i++) { await Bun.sleep(50); counted = broker.snapshot()["o/m"]?.background === 1; }
    c.stop("SIGTERM");
    await Promise.race([c.done, Bun.sleep(5000)]);
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await Bun.sleep(50); gone = !("o/m" in broker.snapshot()); }
    ok(counted && gone, `the coordinator opens the relay from OB1_SLOT_BROKER_URL and _KEY: its pass's ask is granted at the broker, and given back when the pass ends (${counted}, ${gone})`);

    // The api's listener (SMD-3379 PR 3b-2): OB1_SLOT_RELAY_KEY beside the broker's settings, and the coordinator takes
    // the api's socket — with no pass to run, too.
    const key = "relay-key-of-this-brain-0123";
    const lines: string[] = [];
    const api = coordinate({
      env: { PATH: process.env.PATH ?? "", OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${broker.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k", OB1_SLOT_RELAY_KEY: ` ${key} ` }, sql: null, asOwnUsers: false,
      children: [], writer: { out: () => {}, err: (l) => lines.push(l) }, relayPort: 0,
    });
    const port = Number(/on :(\d+)\/v1\/relay \(OB1_SLOT_RELAY_KEY\)/.exec(lines.join("\n"))?.[1] ?? 0);
    ok(port > 0 && !lines.some((l) => /the passes ask/.test(l)), `with the key, it listens for the api and says where; with no pass, says nothing of passes (${lines.join(" | ")})`);
    const heard: { slot?: string; id?: string }[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/relay`, { headers: { "x-brain-key": key } } as unknown as string[]);
    ws.onmessage = (ev) => heard.push(JSON.parse(String(ev.data)));
    let opened = false;
    ws.onopen = () => { opened = true; ws.send(JSON.stringify({ slot: "ask", id: "a1", base: "http://h:1/v1", model: "m", cls: "background" })); };
    let granted = false;
    for (let i = 0; i < 100 && !granted; i++) { await Bun.sleep(50); granted = heard.some((m) => m.slot === "go" && m.id === "a1") && broker.snapshot()["o/m"]?.background === 1; }
    ws.close();
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await Bun.sleep(50); back = !("o/m" in broker.snapshot()); }
    ok(opened && granted && back, `an api socket's ask, with the key, is granted at the broker through it, and given back at the socket's close (${opened}, ${granted}, ${back})`);
    api.stop("SIGTERM");
    ok(await Promise.race([api.done.then(() => true), Bun.sleep(5000).then(() => false)]), "and it stops with no pass to wait for");
  } finally { await broker.stop(); }
  // Listening, its relay's first hello holds `synced` until the api's socket is back and its calls named (review pass 1
  // of 3b-2): a stand-in broker records what the coordinator's relay sends.
  {
    const ops: { op: string; conn: number }[] = [];
    let conns = 0;
    const fakeBroker = Bun.serve<{ n: number }, never>({
      port: 0, hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req, { data: { n: ++conns } }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open(ws) { ws.send(JSON.stringify({ op: "hello", brain: "b", boot: "x", idle_s: 10, max_waiting: 1024, servers: [{ bases: ["http://h:1/v1"] }] })); },
        message(ws, m) { const f = JSON.parse(String(m)); ops.push({ op: f.op, conn: ws.data.n }); if (f.op === "ping") ws.send(JSON.stringify({ op: "pong", id: f.id })); },
        close(ws) { ops.push({ op: "closed", conn: ws.data.n }); },
      },
    });
    const key = "relay-key-of-this-brain-0123";
    const lines: string[] = [];
    const c = coordinate({
      env: { PATH: process.env.PATH ?? "", OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${fakeBroker.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k", OB1_SLOT_RELAY_KEY: key }, sql: null, asOwnUsers: false,
      children: [], writer: { out: () => {}, err: (l) => lines.push(l) }, relayPort: 0,
    });
    const port = Number(/on :(\d+)\/v1\/relay/.exec(lines.join("\n"))?.[1] ?? 0);
    await Bun.sleep(1000);
    const before = ops.filter((o) => o.op === "synced").length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/relay`, { headers: { "x-brain-key": key } } as unknown as string[]);
    let openedAt = 0;
    ws.onopen = () => { openedAt = performance.now(); ws.send(JSON.stringify({ slot: "running", id: "r1", base: "http://h:1/v1", model: "m", cls: "background" })); };
    for (let i = 0; i < 40 && openedAt === 0; i++) await Bun.sleep(25);
    // Open, its call sent, but not yet its `named`: still held (review pass 4 of 3b-2: a timer after the open, not its word).
    await Bun.sleep(400);
    const beforeNamed = ops.filter((o) => o.op === "synced").length;
    ws.send(JSON.stringify({ slot: "named", id: "" }));
    for (let i = 0; i < 20 && !ops.some((o) => o.op === "synced"); i++) await Bun.sleep(25);
    const held = ops.findIndex((o) => o.op === "held"), synced = ops.findIndex((o) => o.op === "synced");
    ok(before === 0 && beforeNamed === 0 && openedAt > 0 && held >= 0 && synced > held,
      `listening, the first hello's synced waits for the api's socket and its named, after its calls' held (${before} before, ${beforeNamed} before named; ${ops.map((o) => o.op).join(", ")})`);
    ws.close();
    c.stop("SIGTERM");
    await Promise.race([c.done, Bun.sleep(5000)]);
    // Its port taken and no pass to run, it does not listen after all, and closes its relay: none held to the broker for no one (review pass 5 of 3b-2).
    ops.length = 0;
    const firstConns = conns;
    const taken = Bun.serve({ port: 0, fetch: () => new Response("") });
    const lines2: string[] = [];
    const c2 = coordinate({
      env: { PATH: process.env.PATH ?? "", OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${fakeBroker.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k", OB1_SLOT_RELAY_KEY: key }, sql: null, asOwnUsers: false,
      children: [], writer: { out: () => {}, err: (l) => lines2.push(l) }, relayPort: taken.port as number,
    });
    // None of its own left open: never dialled, or closed (the relay stopped before or after its dial).
    await Bun.sleep(1000);
    const openOwn = conns - firstConns - ops.filter((o) => o.op === "closed" && o.conn > firstConns).length;
    ok(lines2.some((l) => /could not listen on/.test(l)) && openOwn === 0, `its port taken and no pass to run, it says so and holds no relay to the broker for no one (review pass 5 of 3b-2) (${lines2.filter((l) => /listen/.test(l)).join(" | ")}; ${conns - firstConns} dialled, ${openOwn} open)`);
    c2.stop("SIGTERM");
    await Promise.race([c2.done, Bun.sleep(5000)]);
    // With a pass to run, the relay stays for it, and its held synced goes at once: no api is coming (review pass 2 of 3b-2).
    const before3 = conns;
    const c3 = coordinate({
      env: { PATH: process.env.PATH ?? "", PROBE_OUT: join(dir, "taken.json"), OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${fakeBroker.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k", OB1_SLOT_RELAY_KEY: key }, sql: null, asOwnUsers: false,
      children: [{ ...CHILDREN["board-sync"], script: probe, args: () => [] }], writer: { out: () => {}, err: () => {} }, relayPort: taken.port as number,
    });
    for (let i = 0; i < 30 && !ops.some((o) => o.op === "synced" && o.conn > before3); i++) await Bun.sleep(50);
    ok(ops.some((o) => o.op === "synced" && o.conn > before3), "its port taken but a pass to run: the relay kept for the pass, its synced not held for an api");
    c3.stop("SIGTERM");
    await Promise.race([c3.done, Bun.sleep(5000)]);
    void taken.stop(true);
    void fakeBroker.stop(true);
  }
  // Its row: the relay's mark, its age counted back from the stamp, the api's sockets where it listens.
  const mark = (relay?: { broker: "up" | "down"; since: number; sockets?: number } | null) =>
    JSON.stringify(coordinatorValue({ id: "i", host: "h", passes: [], children: [], keys: new Map(), states: new Map(), now: 10_000, everyS: 60, relay }).relay ?? null);
  ok(mark({ broker: "up", since: 4_000, sockets: 2 }) === '{"broker":"up","for_s":6,"sockets":2}' && mark({ broker: "down", since: 9_400 }) === '{"broker":"down","for_s":1}' && mark(null) === "null" && mark() === "null",
    `the row carries the relay's mark where there is one: its state's seconds, the api's sockets where it listens (${mark({ broker: "up", since: 4_000, sockets: 2 })}, ${mark({ broker: "down", since: 9_400 })})`);
  const st = { broker: "down" as const, boot: null, since: 7, asks: 0, parked: 0, grants: 0, own: 0 };
  const relayOf = { port: () => ({}) as RelayPort, state: () => st, stop: async () => {} } as Relay;
  ok(JSON.stringify(relayMark(relayOf, { port: 1, sockets: () => 3, stop() {} })) === '{"broker":"down","since":7,"sockets":3}' && JSON.stringify(relayMark(relayOf, null)) === '{"broker":"down","since":7}' && relayMark(null, null) === null,
    "the mark is read from the relay's state, with the listener's sockets where it listens, and none without a relay");
  // The key's rule (review pass 5 of 3b-2): 16 characters or more, each printable ASCII — a header goes out as UTF-8 and
  // is read as Latin-1, so two equal keys of another character never match.
  ok(relayKeyProblem("relay-key-of-this-brain-0123") === null && /shorter than 16/.test(relayKeyProblem("short-key") ?? "")
      && /not printable ASCII/.test(relayKeyProblem("clé-de-relais-0123456789") ?? "") && /not printable ASCII/.test(relayKeyProblem("relay key of this brain 01") ?? ""),
    "a relay key: 16 printable ASCII characters or more; a short one, or one with a space or a character outside ASCII, refused by name");
  // Its row's writes coalesced: changes while a write waits its turn are that write's (review pass 5 of 3b-2).
  {
    let writes = 0, n = 0;
    const w = rowWriter({ value: () => n, everyS: 3600, timeoutMs: 5000, failed: () => {}, write: async () => { writes++; await Bun.sleep(100); return true; } });
    for (let i = 0; i < 50; i++) { n = i; w.changed(); await Bun.sleep(2); }
    await w.end();
    ok(writes <= 4, `fifty changes in a tenth of a second while writes take as long: a few writes, not fifty (${writes})`);
  }
  // Listening, with OB1_LISTEN_HOST: on that address.
  {
    const lines: string[] = [];
    const reg2 = parseRegistry(`broker:\n  warm_s: 0\nservers:\n  o:\n    bases: [http://h:1/v1]\n    slots: 1\n    reserve: 0\nbrains:\n  b:\n    key: "${hashKey("slot_k")}"\n`).registry!;
    const br = startBroker(reg2, { port: 0, log: () => {} });
    const c = coordinate({ env: { PATH: process.env.PATH ?? "", OB1_SLOT_BROKER_URL: `ws://127.0.0.1:${br.port}/v1/slots`, OB1_SLOT_BROKER_KEY: "slot_k", OB1_SLOT_RELAY_KEY: "relay-key-of-this-brain-0123", OB1_LISTEN_HOST: "127.0.0.1" }, sql: null, asOwnUsers: false, children: [], writer: { out: () => {}, err: (l) => lines.push(l) }, relayPort: 0 });
    const lport = Number(/on :(\d+)\/v1\/relay/.exec(lines.join("\n"))?.[1] ?? 0);
    const r = await fetch(`http://127.0.0.1:${lport}/v1/relay`).then((x) => x.status).catch(() => 0);
    ok(lport > 0 && r === 401, `with OB1_LISTEN_HOST, the listener answers there (${lport}, ${r})`);
    c.stop("SIGTERM");
    await Promise.race([c.done, Bun.sleep(5000)]);
    await br.stop();
  }
  // The key, but no broker named, or too short: said, and not listened for.
  for (const [what, env, said] of [
    ["no broker", { OB1_SLOT_RELAY_KEY: "relay-key-of-this-brain-0123" }, /OB1_SLOT_RELAY_KEY is set, but no broker is named here/],
    ["a short key", { OB1_SLOT_RELAY_KEY: "short", OB1_SLOT_BROKER_URL: "ws://127.0.0.1:1/v1/slots", OB1_SLOT_BROKER_KEY: "slot_k" }, /shorter than 16 characters — not listening/],
    ["a key outside ASCII", { OB1_SLOT_RELAY_KEY: "clé-de-relais-0123456789", OB1_SLOT_BROKER_URL: "ws://127.0.0.1:1/v1/slots", OB1_SLOT_BROKER_KEY: "slot_k" }, /not printable ASCII.* — not listening/],
  ] as const) {
    const lines: string[] = [];
    const c = coordinate({ env: { PATH: process.env.PATH ?? "", ...env }, sql: null, asOwnUsers: false, children: [], writer: { out: () => {}, err: (l) => lines.push(l) }, relayPort: 0 });
    c.stop("SIGTERM");
    await Promise.race([c.done, Bun.sleep(5000)]);
    ok(lines.some((l) => said.test(l)) && !lines.some((l) => /\/v1\/relay \(OB1_SLOT_RELAY_KEY\)/.test(l)), `${what}: said, and nothing listens (${lines.join(" | ")})`);
  }
  atCut.removeDir(dir);
}

// ---------------------------------------------------------------------------
// As root: the planted pair. One child holds a secret; the other, its own
// user, cannot read it from /proc; the coordinator can.
// ---------------------------------------------------------------------------
const root = process.getuid?.() === 0;
if (!root) {
  console.log("  (the planted /proc check runs as root only — CI runs this file in the coordinator's container)");
  ok(!process.argv.includes("--require-root"), "--require-root: the planted /proc check must run here, as root");
} else {
  /** The pair, run by coordinate(): the holder's pid, uid and HOME, and what the reader got from the holder's environ. */
  // A dump directory beneath /var/lib/ob1/ holding a dump and a link to a root-owned file, as a compromised sleep could plant.
  const dumps = `/var/lib/ob1/test-coordinator-${process.pid}`;
  const target = join(tmpdir(), `ob1-coordinator-target-${process.pid}`);
  mkdirSync(dumps, { recursive: true });
  writeFileSync(join(dumps, "a.jsonl"), "{}\n");
  writeFileSync(target, "root's\n");
  symlinkSync(target, join(dumps, "link"));
  const plant = async (asOwnUsers: boolean) => {
    const dir = atCut.dir(mkdtempSync(join(tmpdir(), "ob1-coordinator-")));
    chmodSync(dir, 0o777);
    const holder = join(dir, "holder.ts");
    const reader = join(dir, "reader.ts");
    const pidFile = join(dir, "holder.pid");
    const outFile = join(dir, "reader.out");
    writeFileSync(holder, `import { readFileSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, uid: process.getuid(), home: process.env.HOME, secret: "LINEAR_API_KEY" in process.env, groups: readFileSync("/proc/self/status", "utf8").match(/^Groups:(.*)$/m)?.[1].trim() ?? null }));\nsetInterval(() => {}, 1000);\nprocess.on("SIGTERM", () => process.exit(0));\n`);
    writeFileSync(reader, `import { existsSync, readFileSync, writeFileSync } from "node:fs";\nwhile (!existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(20);\nconst { pid } = JSON.parse(readFileSync(${JSON.stringify(pidFile)}, "utf8"));\nlet got;\ntry { got = readFileSync("/proc/" + pid + "/environ", "utf8").includes("LINEAR_API_KEY=planted-secret") ? "the secret" : "read, no secret"; } catch (e) { got = e.code; }\nwriteFileSync(${JSON.stringify(outFile)}, JSON.stringify({ got, uid: process.getuid(), secret: "LINEAR_API_KEY" in process.env }));\nsetInterval(() => {}, 1000);\nprocess.on("SIGTERM", () => process.exit(0));\n`);
    chmodSync(holder, 0o644);
    chmodSync(reader, 0o644);
    const planted: Child[] = [
      { ...CHILDREN["board-sync"], script: holder, args: () => [] },
      { ...CHILDREN.sleep, script: reader, args: () => [], requireKey: false, digits: [] },
    ];
    const said: string[] = [];
    const c = coordinate({ env: { ...process.env, LINEAR_API_KEY: "planted-secret", OB1_PASSES: "", OB1_SLEEP_DUMP_DIR: dumps }, sql: null, asOwnUsers, children: planted, writer: { out: (l) => said.push(l), err: (l) => said.push(l) } });
    try {
      for (let i = 0; i < 200 && !existsSync(outFile); i++) await Bun.sleep(50);
      const h = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, "utf8")) : null;
      const r = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : null;
      // World-readable: the holder's own uid as the kernel has it, so the pid is the right one.
      const status = h ? readFileSync(`/proc/${h.pid}/status`, "utf8").match(/^Uid:\s+(\d+)/m)?.[1] : undefined;
      return { h, r, said, status };
    } finally {
      c.stop("SIGTERM");
      await Promise.race([c.done, Bun.sleep(5000)]);
      atCut.removeDir(dir);
    }
  };
  // A directory at the path a HOME once had, made ahead by another user, open to all: never a pass's HOME.
  const planted = "/tmp/ob1-board-sync";
  mkdirSync(planted, { recursive: true });
  chmodSync(planted, 0o777);
  // A HOME an earlier start left — the child's, 0700, holding a file of its own — removed at the next start.
  const old = "/tmp/ob1-board-sync-oldhom";
  mkdirSync(join(old, "inner"), { recursive: true, mode: 0o700 });
  writeFileSync(join(old, "inner", "cache"), "x");
  // Made 0700 by mkdir; root, with no capability to chmod what is not its own, hands it over last.
  for (const at of [join(old, "inner", "cache"), join(old, "inner"), old]) lchownSync(at, CHILDREN["board-sync"].uid, CHILDREN["board-sync"].uid);
  const own = await plant(true);
  ok(!existsSync(old), `a HOME an earlier start left is removed at the next, though its uid's and 0700 (${old} ${existsSync(old) ? "still there" : "gone"})`);
  ok(own.h?.uid === CHILDREN["board-sync"].uid && own.status === String(CHILDREN["board-sync"].uid) && own.r?.uid === CHILDREN.sleep.uid,
    `each child runs as its own user (holder ${own.h?.uid}, the kernel's ${own.status}; reader ${own.r?.uid})`);
  const homeAt = own.h?.home ? statSync(own.h.home) : null;
  ok(/^\/tmp\/ob1-board-sync-\w{6}$/.test(own.h?.home ?? "") && homeAt?.uid === CHILDREN["board-sync"].uid && (homeAt.mode & 0o777) === 0o700 && own.h?.secret === true && own.r?.secret === false,
    `each its own HOME, made afresh — its uid's, 0700, never the directory planted at ${planted} — the secret in the holder's settings and not the reader's (${own.h?.home}, ${homeAt?.uid}, ${homeAt ? (homeAt.mode & 0o777).toString(8) : "none"})`);
  rmSync(planted, { recursive: true, force: true });
  ok(own.h?.groups === "", `no supplementary group kept from root (Groups: '${own.h?.groups}')`);
  ok(statSync(dumps).uid === CHILDREN.sleep.uid && statSync(join(dumps, "a.jsonl")).uid === CHILDREN.sleep.uid && statSync(target).uid === 0,
    `the dump directory and its dump are sleep's, and a link in it is not followed — its target stays root's (dir ${statSync(dumps).uid}, dump ${statSync(join(dumps, "a.jsonl")).uid}, target ${statSync(target).uid})`);
  ok(own.r?.got === "EACCES", `the reader cannot read the holder's /proc/<pid>/environ (got ${own.r?.got ?? "no answer"})`);
  ok(own.said.some((l) => /^coordinator: runs board-sync \(uid 1101\) and sleep \(uid 1104\)$/.test(l)), `the log says who runs as whom (${own.said.find((l) => l.startsWith("coordinator: runs"))})`);
  // A one-off as root runs as the pass's own user, with its settings alone.
  const probeDir = atCut.dir(mkdtempSync(join(tmpdir(), "ob1-coordinator-once-")));
  chmodSync(probeDir, 0o777);
  const probe = join(probeDir, "probe.ts");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(probeDir, "seen.json"))}, JSON.stringify({ uid: process.getuid(), args: process.argv.slice(2), linear: "LINEAR_API_KEY" in process.env, worker: process.env.OB1_WORKER_KEY ?? null, home: process.env.HOME }));\nprocess.exit(3);\n`);
  chmodSync(probe, 0o644);
  const onceCode = await runOnce({ ...CHILDREN.extract, script: probe }, ["--status"], { env: { ...process.env, LINEAR_API_KEY: "planted-secret", OB1_WORKER_KEY: "given-for-this-run" } });
  const seen = existsSync(join(probeDir, "seen.json")) ? JSON.parse(readFileSync(join(probeDir, "seen.json"), "utf8")) : null;
  ok(typeof seen?.home === "string" && !existsSync(seen.home), `a one-off's HOME goes when it ends (${seen?.home})`);
  // A sleep one-off: --dump-dir=DIR handed over when DIR is directly in /var/lib/ob1, a nested one never (its parent could be a child's link).
  const direct = `/var/lib/ob1/test-once-${process.pid}`;
  const nested = join(direct, "nested");
  mkdirSync(nested, { recursive: true });
  const noop = join(tmpdir(), `ob1-coordinator-noop-${process.pid}.ts`);
  writeFileSync(noop, "process.exit(0);\n");
  chmodSync(noop, 0o644);
  await runOnce({ ...CHILDREN.sleep, script: noop }, [`--dump-dir=${direct}`], { env: { PATH: process.env.PATH ?? "" } });
  await runOnce({ ...CHILDREN.sleep, script: noop }, [`--dump-dir=${nested}`], { env: { PATH: process.env.PATH ?? "" } });
  rmSync(noop, { force: true });
  ok(statSync(direct).uid === CHILDREN.sleep.uid && statSync(nested).uid === 0,
    `a sleep one-off's --dump-dir=DIR is handed over directly in /var/lib/ob1, a nested one never (direct ${statSync(direct).uid}, nested ${statSync(nested).uid})`);
  lchownSync(direct, 0, 0);
  rmSync(direct, { recursive: true, force: true });
  atCut.removeDir(probeDir);
  ok(onceCode === 3 && seen?.uid === CHILDREN.extract.uid && JSON.stringify(seen?.args) === JSON.stringify(["--status"]) && seen?.linear === false && seen?.worker === "given-for-this-run" && /^\/tmp\/ob1-extract-\w{6}$/.test(seen?.home ?? ""),
    `a one-off runs as the pass's user, with its args and its settings alone — the worker key given it, no Linear key — and exits with its code (${onceCode}, ${JSON.stringify(seen)})`);

  // The mechanism dropped — both as this process's user — and the same reader gets the secret: the refusal above is the users', not /proc's.
  const shared = await plant(false);
  // Root here may not delete in a directory it handed away (no CAP_DAC_OVERRIDE): taken back first.
  lchownSync(dumps, 0, 0);
  rmSync(dumps, { recursive: true, force: true });
  rmSync(target, { force: true });
  ok(shared.h?.uid === 0 && shared.r?.uid === 0 && shared.r?.got === "the secret",
    `without users of their own the reader reads the holder's secret, so the refusal is the users' doing (got ${shared.r?.got ?? "no answer"})`);
}

report();
