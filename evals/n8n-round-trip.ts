/**
 * n8n-round-trip.ts — SMD-5545: the round trip through n8n, timed on the stack's own network.
 *
 * docs/brain-coordinator.md sets a bar for step 2 of its "Order": a one-step workflow's round trip under 100 ms
 * at p95. SMD-5496 timed it on one Mac with scripts kept outside the repository. This is the smallest part of
 * them that times the shapes below, kept here so a GitHub-hosted runner can run it
 * (.github/workflows/n8n-round-trip.yml, started by hand; .github/ci/n8n-round-trip.sh drives it).
 *
 *   bun n8n-round-trip.ts --load --env-file <file> [--n8n <base URL>]
 *   bun n8n-round-trip.ts --hop
 *   bun n8n-round-trip.ts --seed --thoughts <N>
 *   bun n8n-round-trip.ts --time [--calls 300] [--warm 30] [--at-a-time 8] [--rounds 2]
 *                                [--n8n-started <ISO time>] [--settled <seconds>]
 *   bun n8n-round-trip.ts --report <timings.json>
 *   bun n8n-round-trip.ts --self-check
 *
 * --load runs beside the stack, on its host. It writes one credential file and two workflow files to a
 * directory of its own under the system's temporary one, loads them into the stack's n8n through
 * deploy/orchestration/provision.ts, as a plugin's workflows would be loaded, and removes the directory. The
 * env file must set N8N_ROUND_TRIP_TRIGGER_KEY (any secret of the caller's) and N8N_ROUND_TRIP_READ_KEY (a
 * read-scope key that MCP_ACCESS_KEYS records), beside what `provision.ts --init` writes. Each workflow is a
 * Webhook trigger with header auth that answers with its last node, then HTTP Request nodes that each list one
 * thought from the REST core (GET /v1/thoughts?limit=1) with the read key. All four of n8n's saving settings
 * are off in each workflow's own settings, as SMD-5496's were.
 *
 * --hop, --seed and --time run in containers on the stack's `egress` network, from this file alone: none
 * imports anything of the repository's, so the file can be mounted by itself into any image that has Bun.
 *
 * --seed captures N numbered thoughts through the REST core with ROUND_TRIP_SEED_KEY (a capture-scope key), so
 * the list call has rows to read. It is a step of its own so that the wait before the timing comes after it.
 *
 * --hop stands in for the coordinator's dispatch, which is not built: it POSTs what it is sent to the
 * workflow's trigger with the trigger key and hands back n8n's answer, and on /core it asks the REST core the
 * same question with no n8n between. It listens on 8099 and reads ROUND_TRIP_TRIGGER_KEY and
 * ROUND_TRIP_READ_KEY from its environment.
 *
 * --time is the caller. It times four shapes, each warmed first, then --calls one at a time, then --calls
 * with --at-a-time in flight:
 *   core      caller → REST core
 *   hop-core  caller → hop → REST core
 *   one       caller → hop → n8n: trigger → one brain call → answer
 *   two       caller → hop → n8n: trigger → two brain calls → answer
 * `two` is a one-step workflow once a run's input goes by reference (the maintainer's decision of 2026-12-18):
 * a fetch of the input, then the step. A round times the four in that order and the next round in the reverse,
 * since SMD-5496 saw a shape differ from itself by where in a run it was timed. It reads ROUND_TRIP_READ_KEY,
 * and asks the REST core how many thoughts the brain holds (GET /v1/stats). It prints the timings as JSON on
 * stdout and a line a timing on stderr, and exits 1 if any timed call failed or answered otherwise than with
 * a list of thoughts: a figure beside failures is no timing.
 *
 * --report prints a timings file as Markdown: what ran, a table, and for `one` and `two` each one-at-a-time
 * p95 beside the 100 ms. It says which side of the bar each timing fell and decides nothing about the bar.
 *
 * --self-check needs no stack: the percentiles, the two workflows' and the credentials' shape, the order of
 * the rounds, the report's lines and the flags' refusals.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The hosts are the compose network's own names; the hop's is the alias its container is given. */
const CORE = "http://api:8000";
const N8N = "http://n8n:5678";
const HOP = "http://round-trip-hop:8099";
const HOP_PORT = 8099;
/** The brain call every shape makes: one thought listed, which reads Postgres. */
const LIST = "/v1/thoughts?limit=1";
const TRIGGER_HEADER = "x-round-trip-trigger";
/** The bar docs/brain-coordinator.md sets, in milliseconds at p95. The report prints it; nothing here enforces it. */
const BAR_MS = 100;

// ── The workflows and their credentials ─────────────────────────────────────

const TRIGGER_CREDENTIAL = { id: "ob1RoundTripTrig", name: "Round trip trigger key" };
const READ_CREDENTIAL = { id: "ob1RoundTripRead", name: "Round trip brain read key" };

/** The two credentials: the trigger's header, and the read key pinned to the REST core's host, as provisioning requires of a brain key. */
const credentials = () => [
  { ...TRIGGER_CREDENTIAL, type: "httpHeaderAuth", data: { name: TRIGGER_HEADER, value: "${N8N_ROUND_TRIP_TRIGGER_KEY}" } },
  { ...READ_CREDENTIAL, brainScope: "read", type: "httpHeaderAuth", data: { name: "x-brain-key", value: "${N8N_ROUND_TRIP_READ_KEY}", allowedHttpRequestDomains: "domains", allowedDomains: "api" } },
];

/** Saving off, per workflow: the two settings row 14 of the record names, and n8n's other two. */
const SAVING_OFF = { executionOrder: "v1", saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false };

const WORKFLOWS = { one: { path: "round-trip-one", brainCalls: 1 }, two: { path: "round-trip-two", brainCalls: 2 } } as const;

/** One workflow: the trigger, then `brainCalls` HTTP Request nodes in a chain, the last one's output the answer. */
function workflow(stem: keyof typeof WORKFLOWS) {
  const { path, brainCalls } = WORKFLOWS[stem];
  const serial = stem === "one" ? 1 : 2;
  const uid = (k: number) => `5545${String(serial).padStart(4, "0")}-${String(k).padStart(4, "0")}-4e4c-8f20-000000000001`;
  const nodes: (Record<string, unknown> & { name: string })[] = [{
    id: uid(1), name: "Trigger", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [0, 0], webhookId: uid(9),
    parameters: { httpMethod: "POST", path, authentication: "headerAuth", responseMode: "lastNode", options: {} },
    credentials: { httpHeaderAuth: TRIGGER_CREDENTIAL },
  }];
  for (let k = 1; k <= brainCalls; k++) {
    nodes.push({
      id: uid(k + 1), name: `List ${k}`, type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [220 * k, 0],
      parameters: { method: "GET", url: `${CORE}${LIST}`, authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth", options: { timeout: 30000 } },
      credentials: { httpHeaderAuth: READ_CREDENTIAL },
    });
  }
  const connections = Object.fromEntries(nodes.slice(0, -1).map((n, i) => [n.name, { main: [[{ node: nodes[i + 1].name, type: "main", index: 0 }]] }]));
  return { name: `Round trip: ${brainCalls === 1 ? "one brain call" : "two brain calls"}`, settings: SAVING_OFF, nodes, connections };
}

async function load(envFile: string, n8nBase: string | undefined): Promise<void> {
  // Imported here and not at the top: --hop and --time run from this file alone, in a container that has no
  // other file of the repository.
  const { provision, waitReady } = await import(join(HERE, "../deploy/orchestration/provision.ts"));
  const { parseEnv } = await import(join(HERE, "../db/env.ts"));
  const env = parseEnv(readFileSync(envFile, "utf8")) as Record<string, string>;
  for (const k of ["N8N_ROUND_TRIP_TRIGGER_KEY", "N8N_ROUND_TRIP_READ_KEY"]) if (!env[k]) throw new Error(`${envFile} does not set ${k}`);
  const base = n8nBase ?? `http://127.0.0.1:${env.N8N_PORT || "5678"}`;
  const dir = mkdtempSync(join(tmpdir(), "ob1-round-trip-"));
  try {
    const credentialFile = join(dir, "credentials.json");
    writeFileSync(credentialFile, JSON.stringify(credentials(), null, 2) + "\n");
    const files = (Object.keys(WORKFLOWS) as (keyof typeof WORKFLOWS)[]).map((stem) => {
      const file = join(dir, `${WORKFLOWS[stem].path}.json`);
      writeFileSync(file, JSON.stringify(workflow(stem), null, 2) + "\n");
      return file;
    });
    await waitReady(base);
    const { steps } = await provision({ base, env, envFile, credentials: [credentialFile], workflows: files });
    console.log(steps.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── The hop ─────────────────────────────────────────────────────────────────

function hop(): void {
  const trigger = process.env.ROUND_TRIP_TRIGGER_KEY ?? "";
  const read = process.env.ROUND_TRIP_READ_KEY ?? "";
  if (!trigger || !read) { console.error("--hop needs ROUND_TRIP_TRIGGER_KEY and ROUND_TRIP_READ_KEY in its environment"); process.exit(2); }
  const passOn = async (r: Response) => new Response(await r.text(), { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "text/plain" } });
  Bun.serve({
    port: HOP_PORT,
    hostname: "0.0.0.0",
    idleTimeout: 255,
    async fetch(req) {
      const u = new URL(req.url);
      try {
        if (u.pathname === "/core") return await passOn(await fetch(`${CORE}${LIST}`, { headers: { "x-brain-key": read } }));
        if (u.pathname.startsWith("/relay/")) {
          const body = await req.text();
          return await passOn(await fetch(`${N8N}/webhook/${u.pathname.slice("/relay/".length)}`, { method: "POST", headers: { "content-type": "application/json", [TRIGGER_HEADER]: trigger }, body }));
        }
      } catch (e) {
        // 599 is no status n8n or the REST core gives, so the caller can tell the hop's own failure from theirs.
        return Response.json({ hop: "no answer", error: String((e as Error).message ?? e) }, { status: 599 });
      }
      return new Response("no such path", { status: 404 });
    },
  });
  console.log(JSON.stringify({ hop: "up", port: HOP_PORT }));
}

// ── The caller ──────────────────────────────────────────────────────────────

const SHAPES = {
  core: "caller → REST core",
  "hop-core": "caller → hop → REST core",
  one: "caller → hop → n8n: trigger → one brain call → answer",
  two: "caller → hop → n8n: trigger → two brain calls → answer",
} as const;
type Shape = keyof typeof SHAPES;

/** The shapes in the order a round times them: as listed in odd rounds, reversed in even ones. */
function orderOf(round: number): Shape[] {
  const names = Object.keys(SHAPES) as Shape[];
  return round % 2 === 1 ? names : names.reverse();
}

/** The p-th percentile by nearest rank: the smallest value with at least p% of the values at or under it. */
function percentile(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : NaN;
}
const tenth = (x: number) => Math.round(x * 10) / 10;
type Summary = { n: number; p50: number; p95: number; p99: number; max: number; perSecond: number; failed: number; firstFailure: string | null };
function summarise(ms: number[], wallMs: number, failures: string[]): Summary {
  const s = [...ms].sort((a, b) => a - b);
  return { n: s.length, p50: tenth(percentile(s, 50)), p95: tenth(percentile(s, 95)), p99: tenth(percentile(s, 99)), max: tenth(s.at(-1) ?? NaN), perSecond: tenth((s.length / wallMs) * 1000), failed: failures.length, firstFailure: failures[0] ?? null };
}

type Timing = { round: number; shape: Shape; what: string; loadBefore: string; warmFailed: number; oneAtATime: Summary; atATime: Summary };
type Timings = {
  ticket: "SMD-5545"; at: string; calls: number; warm: number; atATime: number; rounds: number;
  /** The thoughts the brain held as the timing began, by the REST core's own count; null when that was not read. */
  thoughts: number | null;
  runner: { cpus: number; memoryGb: number; loadAtStart: string; loadAtEnd: string };
  n8nStarted: string | null; secondsSinceN8nStarted: number | null; settledSeconds: number | null;
  timings: Timing[];
};

const loadAverage = () => { try { return readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" "); } catch { return "not read"; } };

async function seed(thoughts: number): Promise<void> {
  const key = process.env.ROUND_TRIP_SEED_KEY ?? "";
  if (!key) { console.error("--seed needs ROUND_TRIP_SEED_KEY in its environment"); process.exit(2); }
  for (let i = 1; i <= thoughts; i++) {
    const r = await fetch(`${CORE}/v1/thoughts`, { method: "POST", headers: { "content-type": "application/json", "x-brain-key": key }, body: JSON.stringify({ content: `Round trip seed ${i} of ${thoughts}: a thought for the timing's list call to find, numbered so that no two are alike.` }), signal: AbortSignal.timeout(120_000) });
    const text = await r.text();
    if (!r.ok) { console.error(`seeding failed at thought ${i}: HTTP ${r.status}: ${text.slice(0, 200)}`); process.exit(1); }
  }
  console.log(`seeded ${thoughts} thoughts`);
}

async function time(o: { calls: number; warm: number; atATime: number; rounds: number; n8nStarted: string | null; settled: number | null }): Promise<void> {
  const read = process.env.ROUND_TRIP_READ_KEY ?? "";
  if (!read) { console.error("--time needs ROUND_TRIP_READ_KEY in its environment"); process.exit(2); }
  const limit = () => AbortSignal.timeout(120_000);
  const relay = (path: string) => fetch(`${HOP}/relay/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: limit() });
  const call: Record<Shape, () => Promise<Response>> = {
    core: () => fetch(`${CORE}${LIST}`, { headers: { "x-brain-key": read }, signal: limit() }),
    "hop-core": () => fetch(`${HOP}/core`, { signal: limit() }),
    one: () => relay(WORKFLOWS.one.path),
    two: () => relay(WORKFLOWS.two.path),
  };
  const once = async (shape: Shape): Promise<{ ms: number; bad: string | null }> => {
    const t = performance.now();
    try {
      const r = await call[shape]();
      const text = await r.text();
      const ms = performance.now() - t;
      let body: { thoughts?: unknown } | null = null;
      try { body = JSON.parse(text); } catch { /* not JSON: a failure, said below */ }
      return { ms, bad: r.ok && Array.isArray(body?.thoughts) ? null : `HTTP ${r.status}: ${text.slice(0, 160)}` };
    } catch (e) { return { ms: performance.now() - t, bad: `threw: ${String((e as Error).message ?? e).slice(0, 160)}` }; }
  };
  const batch = async (shape: Shape, n: number, inFlight: number): Promise<Summary> => {
    const ms: number[] = [], bad: string[] = [];
    let next = 0;
    const t = performance.now();
    await Promise.all(Array.from({ length: inFlight }, async () => { while (next++ < n) { const r = await once(shape); if (r.bad) bad.push(r.bad); else ms.push(r.ms); } }));
    return summarise(ms, performance.now() - t, bad);
  };

  let thoughts: number | null = null;
  try {
    const r = await fetch(`${CORE}/v1/stats`, { headers: { "x-brain-key": read }, signal: limit() });
    const total = (JSON.parse(await r.text()) as { total?: unknown }).total;
    if (r.ok && typeof total === "number") thoughts = total;
  } catch { /* left null: the report says it was not read */ }

  const started = Date.now();
  const out: Timings = {
    ticket: "SMD-5545", at: new Date(started).toISOString(), calls: o.calls, warm: o.warm, atATime: o.atATime, rounds: o.rounds, thoughts,
    runner: { cpus: cpus().length, memoryGb: tenth(totalmem() / 2 ** 30), loadAtStart: loadAverage(), loadAtEnd: "" },
    n8nStarted: o.n8nStarted, secondsSinceN8nStarted: o.n8nStarted ? Math.round((started - Date.parse(o.n8nStarted)) / 1000) : null, settledSeconds: o.settled,
    timings: [],
  };
  let failed = 0;
  for (let round = 1; round <= o.rounds; round++) {
    for (const shape of orderOf(round)) {
      const warm = await batch(shape, o.warm, 1);
      const loadBefore = loadAverage();
      const oneAtATime = await batch(shape, o.calls, 1);
      const atATime = await batch(shape, o.calls, o.atATime);
      out.timings.push({ round, shape, what: SHAPES[shape], loadBefore, warmFailed: warm.failed, oneAtATime, atATime });
      failed += oneAtATime.failed + atATime.failed;
      console.error(`round ${round} ${shape}: one at a time p50 ${oneAtATime.p50} p95 ${oneAtATime.p95} max ${oneAtATime.max} failed ${oneAtATime.failed}; ${o.atATime} at a time p50 ${atATime.p50} p95 ${atATime.p95} max ${atATime.max} failed ${atATime.failed} (${atATime.perSecond}/s)${oneAtATime.firstFailure ?? atATime.firstFailure ? ` — first failure: ${oneAtATime.firstFailure ?? atATime.firstFailure}` : ""}`);
    }
  }
  out.runner.loadAtEnd = loadAverage();
  console.log(JSON.stringify(out, null, 2));
  if (failed) { console.error(`${failed} timed call(s) failed: the figures above are no timing`); process.exit(1); }
}

// ── The report ──────────────────────────────────────────────────────────────

function report(t: Timings): string {
  const lines = [
    `### The n8n round trip on this runner (${t.ticket})`,
    "",
    `- Timed at ${t.at}: ${t.rounds} round(s), each shape warmed with ${t.warm} calls, then ${t.calls} one at a time, then ${t.calls} with ${t.atATime} in flight.`,
    `- The runner: ${t.runner.cpus} CPUs, ${t.runner.memoryGb} GB; load average ${t.runner.loadAtStart} at the start, ${t.runner.loadAtEnd} at the end.`,
    `- n8n: ${t.n8nStarted ? `started ${t.n8nStarted}, ${t.secondsSinceN8nStarted} s before the timing began` : "its start was not given"}${t.settledSeconds === null ? "" : `; the wait after it was healthy was ${t.settledSeconds} s`}.`,
    `- The brain: ${t.thoughts === null ? "its count of thoughts was not read" : `${t.thoughts} thoughts as the timing began`}.`,
    "",
    `| Round | Shape | One at a time: p50 | p95 | max | ${t.atATime} at a time: p50 | p95 | a second | Failed |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...t.timings.map((x) => `| ${x.round} | ${x.what} | ${x.oneAtATime.p50} | ${x.oneAtATime.p95} | ${x.oneAtATime.max} | ${x.atATime.p50} | ${x.atATime.p95} | ${x.atATime.perSecond} | ${x.oneAtATime.failed + x.atATime.failed} |`),
    "",
    "Times are in milliseconds. \"A second\" is the calls answered a second.",
    "",
  ];
  for (const shape of ["one", "two"] as const) {
    const p95s = t.timings.filter((x) => x.shape === shape).map((x) => x.oneAtATime.p95);
    const under = p95s.filter((p) => p < BAR_MS).length;
    lines.push(`- **${shape === "one" ? "One brain call" : "Two brain calls"}, one at a time:** p95 ${p95s.join(", ")} ms. Under the ${BAR_MS} ms bar in ${under} of ${p95s.length} timing(s).`);
  }
  return lines.join("\n") + "\n";
}

// ── The command line ────────────────────────────────────────────────────────

const USAGE = "usage: bun n8n-round-trip.ts --load --env-file <file> [--n8n <base URL>] | --hop | --seed --thoughts <N> | --time [--calls N] [--warm N] [--at-a-time N] [--rounds N] [--n8n-started <ISO time>] [--settled <seconds>] | --report <timings.json> | --self-check";
const MODES = ["--load", "--hop", "--seed", "--time", "--report", "--self-check"] as const;
const VALUE_FLAGS: Record<(typeof MODES)[number], string[]> = {
  "--load": ["--env-file", "--n8n"], "--hop": [], "--seed": ["--thoughts"], "--time": ["--calls", "--warm", "--at-a-time", "--rounds", "--n8n-started", "--settled"], "--report": [], "--self-check": [],
};

/** The mode and its flags' values, or the reason the arguments are refused. */
function parseArgs(argv: string[]): { mode: (typeof MODES)[number]; flags: Record<string, string>; rest: string[] } | { refused: string } {
  const modes = argv.filter((a) => (MODES as readonly string[]).includes(a));
  if (modes.length !== 1) return { refused: modes.length ? `one mode at a time, not ${modes.join(" and ")}` : "no mode named" };
  const mode = modes[0] as (typeof MODES)[number];
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === mode) continue;
    if (VALUE_FLAGS[mode].includes(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { refused: `${a} needs a value` };
      if (a in flags) return { refused: `${a} is given twice` };
      flags[a] = v;
    } else if (a.startsWith("--")) return { refused: `${mode} takes no ${a}` };
    else rest.push(a);
  }
  if (rest.length !== (mode === "--report" ? 1 : 0)) return { refused: mode === "--report" ? "--report takes one timings file" : `${mode} takes no ${rest[0]}` };
  if (mode === "--load" && !flags["--env-file"]) return { refused: "--load needs --env-file" };
  if (mode === "--seed" && !flags["--thoughts"]) return { refused: "--seed needs --thoughts" };
  return { mode, flags, rest };
}

/** A count from a flag: whole, at least `min`, or the reason it is refused. */
function count(flags: Record<string, string>, name: string, fallback: number, min: number): number | { refused: string } {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (!/^\d{1,6}$/.test(v) || Number(v) < min) return { refused: `${name} must be a whole number of at least ${min}, got "${v}"` };
  return Number(v);
}

async function selfCheck(): Promise<void> {
  let failed = 0;
  const expect = (what: string, ok: boolean) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failed++; };
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  expect("p50, p95 and p99 of 1 to 100 are 50, 95 and 99, by nearest rank", percentile(hundred, 50) === 50 && percentile(hundred, 95) === 95 && percentile(hundred, 99) === 99);
  expect("p95 of twenty values is the nineteenth, of one value that value, of none not a number", percentile(hundred.slice(0, 20), 95) === 19 && percentile([7], 95) === 7 && Number.isNaN(percentile([], 95)));
  expect("a rank between two values takes the upper: of seven values p50 is the fourth and p95 the seventh", percentile(hundred.slice(0, 7), 50) === 4 && percentile(hundred.slice(0, 7), 95) === 7);
  const s = summarise([30, 10, 20, 40], 2000, ["HTTP 500: x"]);
  expect("a summary sorts, rounds to a tenth, counts the failures apart and gives the calls a second", s.n === 4 && s.p50 === 20 && s.max === 40 && s.perSecond === 2 && s.failed === 1 && s.firstFailure === "HTTP 500: x");
  for (const stem of ["one", "two"] as const) {
    const w = workflow(stem) as { settings: Record<string, unknown>; nodes: any[]; connections: Record<string, any> };
    const [trigger, ...calls] = w.nodes;
    expect(`${stem}: the trigger is a Webhook with header auth that answers with the last node`, trigger.type === "n8n-nodes-base.webhook" && trigger.parameters.authentication === "headerAuth" && trigger.parameters.responseMode === "lastNode" && trigger.parameters.path === WORKFLOWS[stem].path && trigger.credentials.httpHeaderAuth.id === TRIGGER_CREDENTIAL.id);
    expect(`${stem}: ${WORKFLOWS[stem].brainCalls} brain call(s), each the list call on the REST core with the read credential`, calls.length === WORKFLOWS[stem].brainCalls && calls.every((n) => n.type === "n8n-nodes-base.httpRequest" && n.parameters.url === "http://api:8000/v1/thoughts?limit=1" && n.credentials.httpHeaderAuth.id === READ_CREDENTIAL.id));
    expect(`${stem}: the nodes are one chain from the trigger`, Object.keys(w.connections).length === w.nodes.length - 1 && w.nodes.slice(0, -1).every((n, i) => w.connections[n.name].main[0][0].node === w.nodes[i + 1].name));
    expect(`${stem}: all four saving settings are off`, w.settings.saveDataSuccessExecution === "none" && w.settings.saveDataErrorExecution === "none" && w.settings.saveManualExecutions === false && w.settings.saveExecutionProgress === false);
    expect(`${stem}: no node id is another's`, new Set(w.nodes.map((n) => n.id)).size === w.nodes.length);
  }
  expect("the two workflows share no node id and no path", new Set([...workflow("one").nodes, ...workflow("two").nodes].map((n) => n.id)).size === 5 && new Set(Object.values(WORKFLOWS).map((w) => w.path)).size === 2);
  const [trig, read] = credentials() as any[];
  expect("the trigger's credential is a header whose value the env file gives", trig.type === "httpHeaderAuth" && trig.data.name === TRIGGER_HEADER && trig.data.value === "${N8N_ROUND_TRIP_TRIGGER_KEY}" && !("brainScope" in trig));
  expect("the brain's credential is read scope and pinned to the REST core's host", read.brainScope === "read" && read.data.name === "x-brain-key" && read.data.value === "${N8N_ROUND_TRIP_READ_KEY}" && read.data.allowedHttpRequestDomains === "domains" && read.data.allowedDomains === "api");
  // The shipped provisioning's own rules on these two, with no n8n: the pin it requires of a brain key, and its scope check against a key record.
  const { brainPinProblem, checkBrainKey } = await import(join(HERE, "../deploy/orchestration/provision.ts"));
  const { hashKey } = await import(join(HERE, "../server-portable/auth.ts"));
  const key = "k".repeat(64);
  const filled = { ...read, data: { ...read.data, value: key } };
  const accepts = (scope: string) => { try { checkBrainKey(filled, { MCP_ACCESS_KEYS: `round-trip:${scope}:${hashKey(key)}` }); return true; } catch { return false; } };
  expect("provisioning finds the brain credential pinned, and takes its key as a read key and not as a write key", brainPinProblem(filled) === undefined && accepts("read") && !accepts("write"));
  expect("odd rounds time core, hop-core, one, two; even rounds the reverse", orderOf(1).join() === "core,hop-core,one,two" && orderOf(2).join() === "two,one,hop-core,core" && orderOf(3).join() === orderOf(1).join());
  const sum = (p95: number, failedCalls = 0): Summary => ({ n: 300, p50: 40, p95, p99: p95 + 1, max: p95 + 2, perSecond: 20, failed: failedCalls, firstFailure: null });
  const crafted: Timings = {
    ticket: "SMD-5545", at: "2026-12-19T00:00:00.000Z", calls: 300, warm: 30, atATime: 8, rounds: 2, thoughts: 50,
    runner: { cpus: 4, memoryGb: 15.6, loadAtStart: "0.5 0.4 0.3", loadAtEnd: "1.5 1.0 0.6" }, n8nStarted: "2026-12-18T23:57:00.000Z", secondsSinceN8nStarted: 180, settledSeconds: 120,
    timings: [1, 2].flatMap((round) => orderOf(round).map((shape): Timing => ({ round, shape, what: SHAPES[shape], loadBefore: "0.5 0.4 0.3", warmFailed: 0, oneAtATime: sum(shape === "two" ? (round === 1 ? 99.9 : 100) : 60), atATime: sum(300) }))),
  };
  const text = report(crafted);
  expect("the report has a row a timing, in the order timed", text.split("\n").filter((l) => /^\| [12] \|/.test(l)).length === 8 && text.indexOf("| 2 | caller → hop → n8n: trigger → two brain calls") < text.indexOf("| 2 | caller → REST core"));
  expect("the report says the runner, n8n's start and the wait", text.includes("4 CPUs, 15.6 GB") && text.includes("180 s before the timing began") && text.includes("was healthy was 120 s") && text.includes("50 thoughts as the timing began") && report({ ...crafted, thoughts: null, n8nStarted: null, secondsSinceN8nStarted: null, settledSeconds: null }).includes("its count of thoughts was not read"));
  expect("the report puts each one-at-a-time p95 beside the bar: 99.9 is under it and 100 is not", text.includes("**One brain call, one at a time:** p95 60, 60 ms. Under the 100 ms bar in 2 of 2 timing(s).") && text.includes("**Two brain calls, one at a time:** p95 99.9, 100 ms. Under the 100 ms bar in 1 of 2 timing(s)."));
  const refused = (argv: string[]) => { const p = parseArgs(argv); return "refused" in p ? p.refused : ""; };
  expect("no mode, two modes, an unknown flag, a flag of another mode and a missing value are each refused", refused([]) === "no mode named" && refused(["--hop", "--time"]) === "one mode at a time, not --hop and --time" && refused(["--time", "--nope"]) !== "" && refused(["--hop", "--calls", "3"]) !== "" && refused(["--time", "--calls"]) !== "" && refused(["--time", "--calls", "--warm"]) !== "");
  expect("--load needs its env file, --seed its count, --report one file, and a flag given twice is refused", refused(["--load"]) !== "" && refused(["--seed"]) !== "" && refused(["--time", "--thoughts", "5"]) !== "" && refused(["--report"]) !== "" && refused(["--report", "a", "b"]) !== "" && refused(["--time", "--calls", "3", "--calls", "4"]) !== "" && refused(["--time", "stray"]) !== "");
  const good = parseArgs(["--time", "--calls", "5", "--at-a-time", "2"]);
  expect("a mode's own flags are taken", !("refused" in good) && good.mode === "--time" && good.flags["--calls"] === "5" && good.flags["--at-a-time"] === "2");
  const isRefused = (v: number | { refused: string }) => typeof v !== "number";
  expect("a count is whole and at least its least: 0 calls, -1, 1.5, a word and seven digits are refused, a wait of 0 is taken, a missing one is the default", isRefused(count({ "--calls": "0" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "-1" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "1.5" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "many" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "1000000" }, "--calls", 300, 1)) && count({ "--settled": "0" }, "--settled", 0, 0) === 0 && count({}, "--calls", 300, 1) === 300);
  console.log(failed ? `${failed} check(s) failed` : "self-check passed");
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2));
  if ("refused" in parsed) { console.error(`${parsed.refused}\n${USAGE}`); process.exit(2); }
  const { mode, flags, rest } = parsed;
  if (mode === "--self-check") await selfCheck();
  else if (mode === "--hop") hop();
  else if (mode === "--load") await load(flags["--env-file"], flags["--n8n"]);
  else if (mode === "--report") process.stdout.write(report(JSON.parse(readFileSync(rest[0], "utf8")) as Timings));
  else {
    const n = (name: string, fallback: number, min: number) => { const v = count(flags, name, fallback, min); if (typeof v !== "number") { console.error(`${v.refused}\n${USAGE}`); process.exit(2); } return v; };
    if (mode === "--seed") { await seed(n("--thoughts", 0, 1)); process.exit(0); }
    const startedAt = flags["--n8n-started"] ?? null;
    if (startedAt !== null && Number.isNaN(Date.parse(startedAt))) { console.error(`--n8n-started must be a time, got "${startedAt}"\n${USAGE}`); process.exit(2); }
    const settled = "--settled" in flags ? n("--settled", 0, 0) : null;
    await time({ calls: n("--calls", 300, 1), warm: n("--warm", 30, 0), atATime: n("--at-a-time", 8, 1), rounds: n("--rounds", 2, 1), n8nStarted: startedAt, settled });
  }
}
