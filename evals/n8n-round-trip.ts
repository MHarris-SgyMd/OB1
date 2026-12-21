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
 *                                [--n8n-started <ISO time>] [--n8n-healthy <ISO time>] [--settle-asked <seconds>]
 *                                [--run <what to call this run>]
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
 * The same text captured again adds no thought.
 *
 * --hop stands in for the coordinator's dispatch, which is not built: it POSTs what it is sent to the
 * workflow's trigger with the trigger key and hands back n8n's answer, and on /core it asks the REST core the
 * same question with no n8n between. It listens on 8099 and reads ROUND_TRIP_TRIGGER_KEY and
 * ROUND_TRIP_READ_KEY from its environment.
 *
 * --time is the caller. It times four shapes, each in a turn of its own: warmed first, then --calls one at a
 * time, then --calls with --at-a-time in flight:
 *   one       caller → hop → n8n: trigger → one brain call → answer
 *   two       caller → hop → n8n: trigger → two brain calls → answer
 *   core      caller → REST core
 *   hop-core  caller → hop → REST core
 * `two` stands in for a one-step workflow once a workflow run's input goes by reference (the maintainer's
 * decision of 2026-12-18): a fetch of the input, which is not built, then the step. An odd round times the four
 * in that order and an even round in the reverse, so with two rounds `one` is timed first and last and `two`
 * second and next to last: SMD-5496 saw a shape differ from itself by where in a run it was timed. (With three
 * rounds or more, `one` is timed back to back where an even round meets the next.) Every call is given two
 * minutes, so an n8n that takes calls and never answers ends as failed calls and not as a hang. --time reads
 * ROUND_TRIP_READ_KEY, and asks the REST core how many thoughts the brain holds (GET /v1/stats). It prints the
 * timings as JSON on stdout, every timed call's milliseconds among them, and a line a turn on stderr. It exits 1
 * if any call failed, a warming one too, or answered otherwise than with a list of thoughts: such a run is red,
 * and is counted for neither shape.
 *
 * What is timed is a stand-in for part of the path the bar is set for. That path, in the record
 * (docs/brain-coordinator.md), has the REST core check the caller, open a run, ask the coordinator, which admits
 * it, and check and close the run; here no run is opened or closed and nothing is admitted. The built path has
 * more to do, so a figure over the bar here is taken as over it there, and a figure under it here does not show
 * the built path under it. This kit reads the bar against the one-at-a-time p95, as SMD-5496 read it; the record does
 * not say one at a time. The record's step "fails above 100 ms", so a p95 of 100.0 is at the bar and not over it.
 *
 * A p95 here is by nearest rank over one turn's calls, each made when the last had ended: of 300 calls, the
 * 285th value. Beside it goes the 95% interval from the calls' ranks, with at most 2.5% left on each side: of
 * 300 sorted, the 277th value to the 293rd. That interval allows only for which calls were drawn, as if each
 * were independent of the last, which they are not. It says nothing of another turn, another run or another
 * runner, and the turns of one run have differed by far more than it. So a run is read by its turns side by
 * side, and no figure here pools them.
 *
 * --report prints a timings file as Markdown: what ran, a table, and for `one` and `two` each turn's
 * one-at-a-time p95 with its interval beside the 100 ms bar. A turn with a failed call or no p95 is marked and
 * not counted, and a run with a failed call is said to be red. The report says where each turn fell and decides
 * nothing about the bar.
 *
 * --self-check needs no stack: the percentiles and their interval, the two workflows' and the credentials'
 * shape, what the hop sends and hands back, what each shape dials, how an answer is judged, how a batch, a
 * shape's turn and the rounds count their calls and their failures, the shapes' order in a round, the report's
 * lines and the flags' refusals and defaults.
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

/**
 * The two credentials: the trigger's header, and the read key pinned to the REST core's host, as provisioning
 * requires of a brain key.
 */
const credentials = () => [
  { ...TRIGGER_CREDENTIAL, type: "httpHeaderAuth", data: { name: TRIGGER_HEADER, value: "${N8N_ROUND_TRIP_TRIGGER_KEY}" } },
  { ...READ_CREDENTIAL, brainScope: "read", type: "httpHeaderAuth", data: { name: "x-brain-key", value: "${N8N_ROUND_TRIP_READ_KEY}", allowedHttpRequestDomains: "domains", allowedDomains: "api" } },
];

/**
 * Saving off, per workflow: the two settings that row 14 of docs/brain-coordinator.md's decision table names, and
 * n8n's other two.
 */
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
  // Imported here and not at the top: --hop, --seed and --time run from this file alone, in a container that
  // has no other file of the repository.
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

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * What the hop answers a request with: n8n's or the REST core's own status and body handed back, 599 when neither
 * answered, 404 for another path.
 */
function hopAnswerer(o: { trigger: string; read: string; fetch: Fetch }): (req: Request) => Promise<Response> {
  const passOn = async (r: Response) => new Response(await r.text(), { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "text/plain" } });
  return async (req) => {
    const u = new URL(req.url);
    try {
      if (u.pathname === "/core") return await passOn(await o.fetch(`${CORE}${LIST}`, { headers: { "x-brain-key": o.read } }));
      if (u.pathname.startsWith("/relay/")) {
        const body = await req.text();
        return await passOn(await o.fetch(`${N8N}/webhook/${u.pathname.slice("/relay/".length)}`, { method: "POST", headers: { "content-type": "application/json", [TRIGGER_HEADER]: o.trigger }, body }));
      }
    } catch (e) {
      // 599 is no status n8n or the REST core gives, so the caller can tell the hop's own failure from theirs.
      return Response.json({ hop: "no answer", error: String((e as Error).message ?? e) }, { status: 599 });
    }
    return new Response("no such path", { status: 404 });
  };
}

function hop(): void {
  const trigger = process.env.ROUND_TRIP_TRIGGER_KEY ?? "";
  const read = process.env.ROUND_TRIP_READ_KEY ?? "";
  if (!trigger || !read) { console.error("--hop needs ROUND_TRIP_TRIGGER_KEY and ROUND_TRIP_READ_KEY in its environment"); process.exit(2); }
  // No hostname: Bun then listens on every interface, which the caller's container needs. An address spelled
  // here would be a second spelling of the hosts db/connect.ts names, and db/test-connect.ts reads this file.
  Bun.serve({ port: HOP_PORT, idleTimeout: 255, fetch: hopAnswerer({ trigger, read, fetch: (url, init) => fetch(url, init) }) });
  console.log(JSON.stringify({ hop: "up", port: HOP_PORT }));
}

// ── The caller ──────────────────────────────────────────────────────────────

const SHAPES = {
  one: "caller → hop → n8n: trigger → one brain call → answer",
  two: "caller → hop → n8n: trigger → two brain calls → answer",
  core: "caller → REST core",
  "hop-core": "caller → hop → REST core",
} as const;
type Shape = keyof typeof SHAPES;

/**
 * The shapes in the order a round times them: as listed in odd rounds, reversed in even ones. The two through
 * n8n come first, so over two rounds `one` is timed first and last and `two` second and next to last, with the
 * two that reach no n8n between: neither n8n shape is timed twice back to back.
 */
function orderOf(round: number): Shape[] {
  const names = Object.keys(SHAPES) as Shape[];
  return round % 2 === 1 ? names : names.reverse();
}

/** The p-th percentile by nearest rank: the smallest value with at least p% of the values at or under it. */
function percentile(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : NaN;
}

/**
 * The ranks, counted from 1, between which the p-th percentile of what the n values were drawn from lies with
 * at least 95% confidence, whatever the distribution, if the values are independent draws of it: the order
 * statistics' interval, from the binomial count of values under the percentile, with at most 2.5% left on each
 * side. `high` is null when no rank among the n is high enough, as with few values (under 72 for the 95th);
 * `low` is 1 when none is low enough, which then leaves more than 2.5% under it.
 */
function percentileRanks(n: number, p: number): { low: number; high: number | null } {
  const q = p / 100;
  // cdf[k] is the chance that at most k of the n values fall under the percentile.
  const cdf: number[] = [];
  let logP = n * Math.log(1 - q), sum = 0;
  for (let k = 0; k <= n; k++) {
    sum += Math.exp(logP);
    cdf.push(sum);
    logP += Math.log((n - k) / (k + 1)) + Math.log(q / (1 - q));
  }
  let low = 1;
  for (let k = 1; k <= n; k++) if (cdf[k - 1] <= 0.025) low = k;
  let high: number | null = null;
  for (let k = n; k >= 1; k--) if (cdf[k - 1] >= 0.975) high = k;
  return { low, high };
}

const tenth = (x: number) => Math.round(x * 10) / 10;
const hundredth = (x: number) => Math.round(x * 100) / 100;
type Summary = {
  n: number; p50: number; p95: number;
  /** The ends of p95's 95% interval; the upper is null when the calls are too few to bound it. */
  p95Low: number; p95High: number | null;
  p99: number; max: number; perSecond: number; failed: number; firstFailure: string | null;
  /**
   * Each answered call's milliseconds to a hundredth, in the order the calls ended. Every figure above but
   * `perSecond` and `failed` is taken from these, so each can be had again from the file; `perSecond` is from the
   * batch's own seconds, which are not kept.
   */
  samples: number[];
};
function summarise(ms: number[], wallMs: number, failures: string[]): Summary {
  const samples = ms.map(hundredth);
  const s = [...samples].sort((a, b) => a - b);
  const ranks = percentileRanks(s.length, 95);
  return {
    n: s.length, p50: tenth(percentile(s, 50)), p95: tenth(percentile(s, 95)),
    p95Low: tenth(s[ranks.low - 1] ?? NaN), p95High: ranks.high === null ? null : tenth(s[ranks.high - 1]),
    p99: tenth(percentile(s, 99)), max: tenth(s.at(-1) ?? NaN), perSecond: tenth((s.length / wallMs) * 1000), failed: failures.length, firstFailure: failures[0] ?? null,
    samples,
  };
}

/** What is wrong with an answer, or null: a call, warming or timed, must answer 2xx with a JSON list of thoughts. */
function judge(status: number, text: string): string | null {
  let body: { thoughts?: unknown } | null = null;
  try { body = JSON.parse(text); } catch { /* not JSON: a failure, said below */ }
  return status >= 200 && status < 300 && Array.isArray(body?.thoughts) ? null : `HTTP ${status}: ${text.slice(0, 160)}`;
}

type Call = () => Promise<{ status: number; text: string }>;

/**
 * `n` calls with `inFlight` of them open at a time, each timed from its start to its whole answer; a failed call
 * is counted and its time left out.
 */
async function batch(call: Call, n: number, inFlight: number): Promise<Summary> {
  const ms: number[] = [], bad: string[] = [];
  let next = 0;
  const once = async () => {
    const t = performance.now();
    try {
      const r = await call();
      const took = performance.now() - t;
      const wrong = judge(r.status, r.text);
      if (wrong) bad.push(wrong); else ms.push(took);
    } catch (e) { bad.push(`threw: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  };
  const t = performance.now();
  await Promise.all(Array.from({ length: inFlight }, async () => { while (next++ < n) await once(); }));
  return summarise(ms, performance.now() - t, bad);
}

type Timing = { round: number; shape: Shape; what: string; loadBefore: string; warmFailed: number; oneAtATime: Summary; atATime: Summary };

/** One shape's turn: warmed one at a time, then `calls` one at a time, then `calls` with `atATime` in flight. */
async function timeShape(call: Call, o: { warm: number; calls: number; atATime: number }, between: () => void = () => {}): Promise<{ warm: Summary; oneAtATime: Summary; atATime: Summary }> {
  const warm = await batch(call, o.warm, 1);
  between();
  const oneAtATime = await batch(call, o.calls, 1);
  const atATime = await batch(call, o.calls, o.atATime);
  return { warm, oneAtATime, atATime };
}

/** Every failed call of a run, the warming ones too: a run with any is red, and the caller exits 1 on it. */
const failuresIn = (timings: Timing[]) => timings.reduce((sum, x) => sum + x.warmFailed + x.oneAtATime.failed + x.atATime.failed, 0);

/** What each shape dials. The caller holds the read key and no trigger key: only the hop can start a workflow. */
function callsFor(o: { read: string; fetch: Fetch }): Record<Shape, Call> {
  const limit = () => AbortSignal.timeout(120_000);
  const whole = async (r: Promise<Response>) => { const got = await r; return { status: got.status, text: await got.text() }; };
  const relay = (path: string) => whole(o.fetch(`${HOP}/relay/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: limit() }));
  return {
    one: () => relay(WORKFLOWS.one.path),
    two: () => relay(WORKFLOWS.two.path),
    core: () => whole(o.fetch(`${CORE}${LIST}`, { headers: { "x-brain-key": o.read }, signal: limit() })),
    "hop-core": () => whole(o.fetch(`${HOP}/core`, { signal: limit() })),
  };
}

/**
 * The rounds: each shape's turn in its round's order, a `Timing` a turn, with the load read after the warming and
 * a line said a turn.
 */
async function runRounds(call: Record<Shape, Call>, o: { rounds: number; warm: number; calls: number; atATime: number }, load: () => string, say: (line: string) => void): Promise<Timing[]> {
  const timings: Timing[] = [];
  for (let round = 1; round <= o.rounds; round++) {
    for (const shape of orderOf(round)) {
      let loadBefore = "";
      const { warm, oneAtATime, atATime } = await timeShape(call[shape], o, () => { loadBefore = load(); });
      timings.push({ round, shape, what: SHAPES[shape], loadBefore, warmFailed: warm.failed, oneAtATime, atATime });
      const first = warm.firstFailure ?? oneAtATime.firstFailure ?? atATime.firstFailure;
      say(`round ${round} ${shape}: one at a time p50 ${oneAtATime.p50} p95 ${oneAtATime.p95} max ${oneAtATime.max} failed ${oneAtATime.failed}; ${o.atATime} at a time p50 ${atATime.p50} p95 ${atATime.p95} max ${atATime.max} failed ${atATime.failed} (${atATime.perSecond}/s); warming failed ${warm.failed}${first ? ` — first failure: ${first}` : ""}`);
    }
  }
  return timings;
}

type Timings = {
  ticket: "SMD-5545"; at: string; calls: number; warm: number; atATime: number; rounds: number;
  /** What the caller of --time called this run: on a runner, the run's address, attempt and commit. */
  run: string | null;
  /** The thoughts the brain held as the timing began, by the REST core's own count; null when that was not read. */
  thoughts: number | null;
  /** The machine as the caller's container saw it: on a runner the runner's own, under a VM the VM's. */
  runner: { cpus: number; cpuModel: string; memoryGb: number; loadAtStart: string; loadAtEnd: string };
  /** n8n's container's start, and when it was first seen healthy, as the caller of --time gave them. */
  n8nStarted: string | null; n8nHealthy: string | null;
  /** From each of those to the first call of the timing, in seconds. */
  secondsSinceN8nStarted: number | null; secondsSinceN8nHealthy: number | null;
  /** The wait asked for, from n8n healthy to the timing's start. */
  settleAsked: number | null;
  timings: Timing[];
};
type TimeOptions = { calls: number; warm: number; atATime: number; rounds: number; n8nStarted: string | null; n8nHealthy: string | null; settleAsked: number | null; run: string | null };

/** The seconds from each of n8n's two moments to the timing's start; null for one not given. */
function sinceN8n(startedMs: number, o: { n8nStarted: string | null; n8nHealthy: string | null }): { secondsSinceN8nStarted: number | null; secondsSinceN8nHealthy: number | null } {
  const since = (iso: string | null) => (iso ? Math.round((startedMs - Date.parse(iso)) / 1000) : null);
  return { secondsSinceN8nStarted: since(o.n8nStarted), secondsSinceN8nHealthy: since(o.n8nHealthy) };
}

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

async function time(o: TimeOptions): Promise<void> {
  const read = process.env.ROUND_TRIP_READ_KEY ?? "";
  if (!read) { console.error("--time needs ROUND_TRIP_READ_KEY in its environment"); process.exit(2); }
  let thoughts: number | null = null;
  try {
    const r = await fetch(`${CORE}/v1/stats`, { headers: { "x-brain-key": read }, signal: AbortSignal.timeout(120_000) });
    const total = (JSON.parse(await r.text()) as { total?: unknown }).total;
    if (r.ok && typeof total === "number") thoughts = total;
  } catch { /* left null: the report says it was not read */ }

  const started = Date.now();
  const out: Timings = {
    ticket: "SMD-5545", at: new Date(started).toISOString(), calls: o.calls, warm: o.warm, atATime: o.atATime, rounds: o.rounds, run: o.run, thoughts,
    runner: { cpus: cpus().length, cpuModel: cpus()[0]?.model ?? "not read", memoryGb: tenth(totalmem() / 2 ** 30), loadAtStart: loadAverage(), loadAtEnd: "" },
    n8nStarted: o.n8nStarted, n8nHealthy: o.n8nHealthy, ...sinceN8n(started, o), settleAsked: o.settleAsked,
    timings: [],
  };
  out.timings = await runRounds(callsFor({ read, fetch: (url, init) => fetch(url, init) }), o, loadAverage, (line) => console.error(line));
  out.runner.loadAtEnd = loadAverage();
  console.log(JSON.stringify(out));
  const failed = failuresIn(out.timings);
  if (failed) { console.error(`${failed} call(s) failed: this run is red, and is counted for neither shape`); process.exit(1); }
}

// ── The report ──────────────────────────────────────────────────────────────

/** A figure read back from JSON, where a number that was not one (a NaN) is null. */
const isFigure = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/**
 * Whether a shape's turn is a timing: every one of its calls answered, the warming ones and the ones in flight
 * together too, and a p95 to show.
 */
const isTiming = (x: Timing) => x.warmFailed === 0 && x.oneAtATime.failed === 0 && x.atATime.failed === 0 && isFigure(x.oneAtATime.p95);
/**
 * p95's interval as text. A file from before the interval was kept has none to give; a null upper end is one the
 * calls were too few to bound.
 */
const interval = (s: { p95Low?: number | null; p95High?: number | null }) => (!isFigure(s.p95Low) ? "not given" : `${s.p95Low} to ${isFigure(s.p95High) ? s.p95High : s.p95High === null ? "over the largest" : "not given"}`);

function report(t: Timings): string {
  const failures = failuresIn(t.timings);
  const cells = (x: Timing, s: Summary) => (isTiming(x) ? [s.n, s.p50, s.p95] : [s.n, "no timing", "no timing"]);
  const figure = (x: Timing, v: number) => (isTiming(x) ? v : "no timing");
  const n8n = [
    ...(t.n8nStarted ? [`its container started ${t.secondsSinceN8nStarted} s before the timing began`] : []),
    ...(t.n8nHealthy ? [`it was first seen healthy ${t.secondsSinceN8nHealthy} s before the timing began`] : []),
    ...(t.settleAsked == null ? [] : [`the wait asked for after healthy was ${t.settleAsked} s`]),
  ];
  const ranks = percentileRanks(t.calls, 95);
  const lines = [
    `### The n8n round trip (${t.ticket})`,
    "",
    ...(failures ? [`**${failures} call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below.`, ""] : []),
    ...(t.run ? [`- The run: ${t.run}.`] : []),
    `- Timed at ${t.at}: ${t.rounds} round(s), each shape warmed with ${t.warm} calls, then ${t.calls} one at a time, then ${t.calls} with ${t.atATime} in flight.`,
    `- The machine, as the caller's container saw it: ${t.runner.cpus} CPUs (${t.runner.cpuModel ?? "model not given"}), ${t.runner.memoryGb} GiB; load average ${t.runner.loadAtStart} at the start, ${t.runner.loadAtEnd} at the end.`,
    `- n8n: ${n8n.join("; ") || "nothing was given of its start"}.`,
    `- The brain: ${t.thoughts == null ? "its count of thoughts was not read" : `${t.thoughts} thoughts as the timing began`}.`,
    "",
    `| Round | Shape | One at a time: calls | p50 | p95 | p95's interval | max | ${t.atATime} at a time: calls | p50 | p95 | a second | Failed | Load before |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...t.timings.map((x) => `| ${x.round} | ${x.what} | ${cells(x, x.oneAtATime).join(" | ")} | ${isTiming(x) ? interval(x.oneAtATime) : "no timing"} | ${figure(x, x.oneAtATime.max)} | ${cells(x, x.atATime).join(" | ")} | ${figure(x, x.atATime.perSecond)} | ${x.warmFailed + x.oneAtATime.failed + x.atATime.failed} | ${x.loadBefore} |`),
    "",
    "A row is one shape's turn. Times are in milliseconds, to a tenth. \"Calls\" are the timed calls answered, and \"a second\" is how many were answered a second. \"Failed\" counts a turn's failed calls, the warming ones too, which no other column counts. \"Load before\" is the load average as a turn's timed calls began: the kernel refreshes it every five seconds, and after the first turn it holds this kit's own earlier calls.",
    "",
    `A p95 is by nearest rank over a turn's calls, each made when the last had ended. Its interval is from the calls' ranks (${ranks.high === null ? `from rank ${ranks.low} of ${t.calls} sorted, with too few calls to bound it above` : `ranks ${ranks.low} to ${ranks.high} of ${t.calls} sorted`}). It allows only for which calls were drawn, as if each were independent of the last, which they are not. It says nothing of another turn, another run or another runner.`,
    "",
    "What is timed stands in for part of the path the bar is set for: no run is opened or closed and nothing is admitted. That path has more to do, so a figure over the bar here is taken as over it there; a figure under it here does not show that path under it.",
    "",
  ];
  for (const shape of ["one", "two"] as const) {
    const all = t.timings.filter((x) => x.shape === shape);
    const good = all.filter(isTiming).map((x) => x.oneAtATime);
    const left = all.length - good.length;
    const atOrUnder = good.filter((s) => s.p95 <= BAR_MS).length;
    const known = good.filter((s) => isFigure(s.p95Low));
    const whollyAtOrUnder = known.filter((s) => isFigure(s.p95High) && s.p95High <= BAR_MS).length;
    const whollyOver = known.filter((s) => s.p95Low > BAR_MS).length;
    lines.push(
      `- **A workflow with ${shape === "one" ? "one brain call" : "two brain calls"} (\`${shape}\`), the caller's calls one at a time:** ` +
      (good.length === 0 ? `no turn of ${all.length} was a timing.` :
        `p95 ${good.map((s) => `${s.p95} (${interval(s)})`).join(", ")} ms over ${good.length} turn(s). At or under the ${BAR_MS} ms bar in ${atOrUnder}` +
        (known.length === good.length ? `; the whole interval at or under it in ${whollyAtOrUnder}, wholly over it in ${whollyOver}, across it in ${known.length - whollyAtOrUnder - whollyOver}.` : ".") +
        (left ? ` ${left} more turn(s) had a failed call or no p95 and ${left === 1 ? "is" : "are"} not counted.` : "")),
    );
  }
  return lines.join("\n") + "\n";
}

// ── The command line ────────────────────────────────────────────────────────

const USAGE = "usage: bun n8n-round-trip.ts --load --env-file <file> [--n8n <base URL>] | --hop | --seed --thoughts <N> | --time [--calls N] [--warm N] [--at-a-time N] [--rounds N] [--n8n-started <ISO time>] [--n8n-healthy <ISO time>] [--settle-asked <seconds>] [--run <text>] | --report <timings.json> | --self-check";
const MODES = ["--load", "--hop", "--seed", "--time", "--report", "--self-check"] as const;
const VALUE_FLAGS: Record<(typeof MODES)[number], string[]> = {
  "--load": ["--env-file", "--n8n"], "--hop": [], "--seed": ["--thoughts"], "--time": ["--calls", "--warm", "--at-a-time", "--rounds", "--n8n-started", "--n8n-healthy", "--settle-asked", "--run"], "--report": [], "--self-check": [],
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
  for (const name of ["--n8n-started", "--n8n-healthy"]) if (name in flags && Number.isNaN(Date.parse(flags[name]))) return { refused: `${name} must be a time, got "${flags[name]}"` };
  return { mode, flags, rest };
}

/** A count from a flag: whole, of six digits at most and at least `min`, or the reason it is refused. */
function count(flags: Record<string, string>, name: string, fallback: number, min: number): number | { refused: string } {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (!/^\d{1,6}$/.test(v) || Number(v) < min) return { refused: `${name} must be a whole number of at most six digits and at least ${min}, got "${v}"` };
  return Number(v);
}

/** --time's options from its flags, each count with its default, or the first refusal. */
function timeOptions(flags: Record<string, string>): TimeOptions | { refused: string } {
  const counts = { calls: count(flags, "--calls", 300, 1), warm: count(flags, "--warm", 30, 0), atATime: count(flags, "--at-a-time", 8, 1), rounds: count(flags, "--rounds", 2, 1), settleAsked: "--settle-asked" in flags ? count(flags, "--settle-asked", 0, 0) : null };
  for (const v of Object.values(counts)) if (v !== null && typeof v !== "number") return v;
  return { ...(counts as { calls: number; warm: number; atATime: number; rounds: number; settleAsked: number | null }), n8nStarted: flags["--n8n-started"] ?? null, n8nHealthy: flags["--n8n-healthy"] ?? null, run: flags["--run"] ?? null };
}

async function selfCheck(): Promise<void> {
  let failed = 0;
  const expect = (what: string, ok: boolean) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failed++; };
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const LIST_OF_NONE = '{"thoughts":[]}';

  // The percentiles and their interval.
  expect("p50, p95 and p99 of 1 to 100 are 50, 95 and 99, by nearest rank", percentile(hundred, 50) === 50 && percentile(hundred, 95) === 95 && percentile(hundred, 99) === 99);
  expect("p95 of twenty values is the nineteenth, of one value that value, of none not a number", percentile(hundred.slice(0, 20), 95) === 19 && percentile([7], 95) === 7 && Number.isNaN(percentile([], 95)));
  expect("a rank between two values takes the upper: of seven values p50 is the fourth and p95 the seventh", percentile(hundred.slice(0, 7), 50) === 4 && percentile(hundred.slice(0, 7), 95) === 7);
  const r300 = percentileRanks(300, 95), r100 = percentileRanks(100, 95), r20 = percentileRanks(20, 95);
  expect("p95's 95% interval runs from the 277th to the 293rd of 300 values, from the 559th to the 581st of 600, and from the 90th to the 100th of 100", r300.low === 277 && r300.high === 293 && percentileRanks(600, 95).low === 559 && percentileRanks(600, 95).high === 581 && r100.low === 90 && r100.high === 100);
  expect("twenty values are too few to bound p95 above, 72 are the fewest that do, and the median of 300 lies between the 133rd and the 168th", r20.high === null && r20.low === 17 && percentileRanks(71, 95).high === null && percentileRanks(72, 95).high === 72 && percentileRanks(300, 50).low === 133 && percentileRanks(300, 50).high === 168);
  const s = summarise([30.04, 10.06, 20.26, 40.44], 2000, ["HTTP 500: x"]);
  expect("a summary sorts, rounds to a tenth, counts the failures apart and gives the calls a second", s.n === 4 && s.p50 === 20.3 && s.p95 === 40.4 && s.max === 40.4 && s.perSecond === 2 && s.failed === 1 && s.firstFailure === "HTTP 500: x");
  const big = summarise(hundred.map((x) => 101 - x), 1000, []);
  expect("a summary's p50, p95, p99 and max are each their own value, with p95's interval beside it", big.p50 === 50 && big.p95 === 95 && big.p99 === 99 && big.max === 100 && big.p95Low === 90 && big.p95High === 100 && summarise([1, 2, 3], 1, []).p95High === null);
  expect("a summary keeps each call's milliseconds, in the order given, to a hundredth", s.samples.join() === "30.04,10.06,20.26,40.44" && summarise([1.005, 2.004], 1, []).samples[1] === 2);
  const again = summarise(s.samples, 2000, ["HTTP 500: x"]);
  expect("a summary's figures are had again from its own samples: 10.046 and 10.054 are kept as 10.05 and both read 10.1", again.p50 === s.p50 && again.p95 === s.p95 && again.max === s.max && summarise([10.046], 1, []).p50 === 10.1 && summarise([10.054], 1, []).p50 === 10.1 && summarise(summarise([10.046], 1, []).samples, 1, []).p50 === 10.1);

  // The workflows and their credentials.
  for (const stem of ["one", "two"] as const) {
    const w = workflow(stem) as { settings: Record<string, unknown>; nodes: any[]; connections: Record<string, any> };
    const [trigger, ...calls] = w.nodes;
    expect(`${stem}: the trigger is a Webhook that takes a POST with header auth and answers with the last node`, trigger.type === "n8n-nodes-base.webhook" && trigger.parameters.httpMethod === "POST" && trigger.parameters.authentication === "headerAuth" && trigger.parameters.responseMode === "lastNode" && trigger.parameters.path === WORKFLOWS[stem].path && trigger.credentials.httpHeaderAuth.id === TRIGGER_CREDENTIAL.id);
    expect(`${stem}: ${WORKFLOWS[stem].brainCalls} brain call(s), each a GET of the list call on the REST core with the read credential as a header`, calls.length === WORKFLOWS[stem].brainCalls && calls.every((n) => n.type === "n8n-nodes-base.httpRequest" && n.parameters.method === "GET" && n.parameters.url === "http://api:8000/v1/thoughts?limit=1" && n.parameters.authentication === "genericCredentialType" && n.parameters.genericAuthType === "httpHeaderAuth" && n.credentials.httpHeaderAuth.id === READ_CREDENTIAL.id));
    expect(`${stem}: the nodes are one chain from the trigger`, Object.keys(w.connections).length === w.nodes.length - 1 && w.nodes.slice(0, -1).every((n, i) => w.connections[n.name].main[0][0].node === w.nodes[i + 1].name));
    expect(`${stem}: all four saving settings are off`, w.settings.saveDataSuccessExecution === "none" && w.settings.saveDataErrorExecution === "none" && w.settings.saveManualExecutions === false && w.settings.saveExecutionProgress === false);
    expect(`${stem}: no node id is another's`, new Set(w.nodes.map((n) => n.id)).size === w.nodes.length);
  }
  expect("the two workflows share no node id and no path", new Set([...workflow("one").nodes, ...workflow("two").nodes].map((n) => n.id)).size === 5 && new Set(Object.values(WORKFLOWS).map((w) => w.path)).size === 2);
  const [trig, read] = credentials() as any[];
  expect("the trigger's credential is a header whose value the env file gives", trig.type === "httpHeaderAuth" && trig.data.name === TRIGGER_HEADER && trig.data.value === "${N8N_ROUND_TRIP_TRIGGER_KEY}" && !("brainScope" in trig));
  expect("the brain's credential is read scope and pinned to the REST core's host", read.brainScope === "read" && read.data.name === "x-brain-key" && read.data.value === "${N8N_ROUND_TRIP_READ_KEY}" && read.data.allowedHttpRequestDomains === "domains" && read.data.allowedDomains === "api");
  // The shipped provisioning's own rules on the brain's credential, with no n8n: the pin it requires of a brain
  // key, and its scope check against a key record.
  const { brainPinProblem, checkBrainKey } = await import(join(HERE, "../deploy/orchestration/provision.ts"));
  const { hashKey } = await import(join(HERE, "../server-portable/auth.ts"));
  const key = "k".repeat(64);
  const filled = { ...read, data: { ...read.data, value: key } };
  const accepts = (scope: string) => { try { checkBrainKey(filled, { MCP_ACCESS_KEYS: `round-trip:${scope}:${hashKey(key)}` }); return true; } catch { return false; } };
  expect("provisioning finds the brain credential pinned, and takes its key as a read key and not as a write key", brainPinProblem(filled) === undefined && accepts("read") && !accepts("write"));

  // The hop, with a stand-in for what it dials.
  const dialled: { url: string; init?: RequestInit }[] = [];
  let answer: () => Response = () => Response.json({ thoughts: [] });
  const answerer = hopAnswerer({ trigger: "the-trigger-key", read: "the-read-key", fetch: async (url, init) => { dialled.push({ url, init }); return answer(); } });
  const relayed = await answerer(new Request("http://hop/relay/round-trip-two", { method: "POST", body: '{"id":7}' }));
  const sent = dialled[0]?.init as { method?: string; headers?: Record<string, string>; body?: string } | undefined;
  expect("the hop POSTs what it is sent to the workflow's trigger on n8n, with the trigger key and never the read key", dialled.length === 1 && dialled[0].url === "http://n8n:5678/webhook/round-trip-two" && sent?.method === "POST" && sent.headers?.[TRIGGER_HEADER] === "the-trigger-key" && !JSON.stringify(sent.headers).includes("the-read-key") && sent.body === '{"id":7}' && relayed.status === 200 && (await relayed.text()) === LIST_OF_NONE);
  dialled.length = 0;
  await answerer(new Request("http://hop/core"));
  const asked = dialled[0]?.init as { method?: string; headers?: Record<string, string> } | undefined;
  expect("on /core the hop asks the REST core the list call with the read key and never the trigger key", dialled.length === 1 && dialled[0].url === "http://api:8000/v1/thoughts?limit=1" && asked?.method === undefined && asked?.headers?.["x-brain-key"] === "the-read-key" && !JSON.stringify(asked.headers).includes("the-trigger-key"));
  answer = () => new Response('{"message":"Error in workflow"}', { status: 500, headers: { "content-type": "application/json" } });
  const passed = await answerer(new Request("http://hop/relay/round-trip-one", { method: "POST", body: "{}" }));
  expect("the hop hands back n8n's own status and body for a failed run", passed.status === 500 && (await passed.text()) === '{"message":"Error in workflow"}');
  answer = () => { throw new Error("getaddrinfo ENOTFOUND n8n"); };
  const none = await answerer(new Request("http://hop/relay/round-trip-one", { method: "POST", body: "{}" }));
  dialled.length = 0;
  const stray = await answerer(new Request("http://hop/elsewhere"));
  expect("the hop answers 599 when nothing answered it, and 404 for another path without dialling", none.status === 599 && (await none.text()).includes("ENOTFOUND") && stray.status === 404 && dialled.length === 0);

  // What each shape dials.
  const dials: { url: string; init?: RequestInit }[] = [];
  const shapeCalls = callsFor({ read: "the-read-key", fetch: async (url, init) => { dials.push({ url, init }); return new Response(`{"thoughts":[],"from":"${url}"}`, { status: 207 }); } });
  const answers = [await shapeCalls.one(), await shapeCalls.two(), await shapeCalls.core(), await shapeCalls["hop-core"]()];
  const dial = (i: number) => dials[i]?.init as { method?: string; headers?: Record<string, string>; body?: string } | undefined;
  expect("each shape dials its own: one and two POST to the hop's relay for their own workflow, core GETs the REST core, hop-core GETs the hop", dials.map((d, i) => `${dial(i)?.method ?? "GET"} ${d.url}`).join() === "POST http://round-trip-hop:8099/relay/round-trip-one,POST http://round-trip-hop:8099/relay/round-trip-two,GET http://api:8000/v1/thoughts?limit=1,GET http://round-trip-hop:8099/core");
  expect("the caller sends its read key to the REST core alone, and holds no trigger key to send", dial(2)?.headers?.["x-brain-key"] === "the-read-key" && [0, 1, 3].every((i) => !JSON.stringify(dial(i)?.headers ?? {}).includes("the-read-key")) && dials.every((_, i) => !(TRIGGER_HEADER in (dial(i)?.headers ?? {}))) && dial(0)?.body === "{}");
  expect("a shape's call hands back the status and the whole body it was answered with", answers.every((a) => a.status === 207) && answers[1].text === '{"thoughts":[],"from":"http://round-trip-hop:8099/relay/round-trip-two"}' && answers[2].text.includes("api:8000"));

  // How an answer is judged, and how a batch counts.
  expect("a call, warming or timed, must answer 2xx with a JSON list of thoughts: an empty list is taken", judge(200, LIST_OF_NONE) === null && judge(201, '{"thoughts":[{"id":1}]}') === null);
  expect("a 200 with no list, with other JSON or with no JSON, and a list under a failed status, are each a failure, and a failed status is said with what answered", judge(200, '{"ok":true}') !== null && judge(200, '{"thoughts":"none"}') !== null && judge(200, "<html>") !== null && judge(304, LIST_OF_NONE) !== null && judge(199, LIST_OF_NONE) !== null && judge(500, LIST_OF_NONE) === "HTTP 500: {\"thoughts\":[]}" && judge(401, '{"code":"UNAUTHORIZED"}') === 'HTTP 401: {"code":"UNAUTHORIZED"}');
  let calls = 0, open = 0, most = 0;
  const inFlight: number[] = [];
  const fake = (n: number): Call => async () => {
    const mine = ++calls;
    most = Math.max(most, ++open);
    inFlight.push(open);
    await pause(2);
    open--;
    if (mine % n === 0) throw new Error("reset");
    return mine % n === 1 ? { status: 500, text: "boom" } : { status: 200, text: LIST_OF_NONE };
  };
  const b = await batch(fake(10), 40, 4);
  expect("a batch makes exactly its calls, with as many in flight as asked and no more", calls === 40 && most === 4 && b.n + b.failed === 40);
  expect("a batch counts a refused answer and a thrown call as failures and keeps their times out", b.failed === 8 && b.n === 32 && b.samples.length === 32 && (b.firstFailure === "HTTP 500: boom" || b.firstFailure === "threw: reset"));
  calls = 0; most = 0;
  const alone = await batch(fake(1000), 5, 1);
  expect("one at a time is one call in flight, each timed for at least as long as it took", calls === 5 && most === 1 && alone.failed === 1 && alone.samples.every((ms) => ms >= 1));
  const steady = await batch(async () => { await pause(5); return { status: 200, text: LIST_OF_NONE }; }, 20, 1);
  const wallMs = (steady.n / steady.perSecond) * 1000;
  // The median, not the largest: one stalled call on a busy machine must not fail the row. Eleven of twenty
  // calls made one after another cannot each take over a quarter of the whole unless each is timed from the
  // batch's start.
  expect("a call is timed from its own start and not the batch's, and the calls a second are the batch's own", steady.n === 20 && steady.p50 < 0.25 * wallMs && wallMs >= 80 && steady.perSecond > 0 && steady.perSecond <= 260);

  calls = 0; most = 0; inFlight.length = 0;
  let marked = -1;
  const turn = await timeShape(fake(7), { warm: 7, calls: 21, atATime: 3 }, () => { marked = calls; });
  expect("a shape's turn is its warming calls one at a time, then its calls one at a time, then as many again with the asked number in flight", calls === 49 && marked === 7 && inFlight.slice(0, 28).every((n) => n === 1) && Math.max(...inFlight.slice(28)) === 3 && most === 3 && turn.warm.n + turn.warm.failed === 7 && turn.oneAtATime.n + turn.oneAtATime.failed === 21 && turn.atATime.n + turn.atATime.failed === 21);
  const part = (f: number): Summary => ({ ...summarise([1], 1, []), failed: f });
  expect("a run's failed calls are every turn's, warming and eight at a time among them", failuresIn([{ round: 1, shape: "one", what: "", loadBefore: "", warmFailed: 1, oneAtATime: part(20), atATime: part(300) }, { round: 1, shape: "two", what: "", loadBefore: "", warmFailed: 0, oneAtATime: part(0), atATime: part(4000) }]) === 4321 && failuresIn([]) === 0);

  // The rounds, with a stand-in call a shape: two's first call fails, and core fails whenever another call is
  // open beside it.
  const dialledShapes: Shape[] = [];
  let openNow = 0;
  const standIn = (shape: Shape): Call => async () => {
    dialledShapes.push(shape);
    openNow++;
    await pause(1);
    const beside = openNow > 1;
    openNow--;
    if (shape === "two" && dialledShapes.filter((x) => x === "two").length === 1) return { status: 500, text: "the first warming call" };
    if (shape === "core" && beside) return { status: 503, text: "busy" };
    return { status: 200, text: LIST_OF_NONE };
  };
  const said: string[] = [];
  const rounds = await runRounds({ one: standIn("one"), two: standIn("two"), core: standIn("core"), "hop-core": standIn("hop-core") }, { rounds: 2, warm: 2, calls: 3, atATime: 3 }, () => `after ${dialledShapes.length} calls`, (line) => said.push(line));
  // Each turn is eight calls here (2 warming, 3, and 3 more), so the shape of every eighth call is the turn's.
  const turns = dialledShapes.filter((_, i) => i % 8 === 0);
  expect("the rounds give each shape a turn of its own in its round's order, eight turns of eight calls here", turns.join() === "one,two,core,hop-core,hop-core,core,two,one" && dialledShapes.length === 64 && dialledShapes.every((x, i) => x === turns[Math.floor(i / 8)]) && rounds.map((x) => `${x.round} ${x.shape}`).join() === "1 one,1 two,1 core,1 hop-core,2 hop-core,2 core,2 two,2 one" && rounds.every((x) => x.what === SHAPES[x.shape]));
  expect("a turn keeps its warming failures, its one-at-a-time batch and its in-flight batch each in its own place, and the load read after the warming", rounds[1].warmFailed === 1 && rounds[6].warmFailed === 0 && rounds[1].oneAtATime.failed === 0 && rounds[2].oneAtATime.failed === 0 && rounds[2].oneAtATime.n === 3 && rounds[2].atATime.failed >= 1 && rounds[2].atATime.n + rounds[2].atATime.failed === 3 && rounds[0].loadBefore === "after 2 calls" && rounds[1].loadBefore === "after 10 calls");
  expect("a line is said a turn, with its round, its shape, its failures and the first of them", said.length === 8 && said[1].startsWith("round 1 two: ") && said[1].includes("warming failed 1 — first failure: HTTP 500: the first warming call") && /; 3 at a time .* failed [123] \(/.test(said[2]) && said[2].includes("first failure: HTTP 503: busy") && !said[0].includes("first failure"));
  const startedMs = Date.parse("2026-12-19T00:03:00Z");
  const since = sinceN8n(startedMs, { n8nStarted: "2026-12-19T00:00:00.078136778Z", n8nHealthy: "2026-12-19T00:00:30Z" });
  expect("the seconds to the timing's start are counted from n8n's start and from its being healthy, each from its own moment, and not at all from one not given", since.secondsSinceN8nStarted === 180 && since.secondsSinceN8nHealthy === 150 && sinceN8n(startedMs, { n8nStarted: null, n8nHealthy: null }).secondsSinceN8nHealthy === null && sinceN8n(startedMs, { n8nStarted: null, n8nHealthy: "2026-12-19T00:02:00Z" }).secondsSinceN8nStarted === null);

  // The shapes' order in a round.
  expect("odd rounds time one, two, core, hop-core; even rounds the reverse", orderOf(1).join() === "one,two,core,hop-core" && orderOf(2).join() === "hop-core,core,two,one" && orderOf(3).join() === orderOf(1).join());
  const twoRounds = [...orderOf(1), ...orderOf(2)];
  expect("over two rounds neither n8n shape is timed twice back to back: one is first and last, two second and next to last", twoRounds.indexOf("one") === 0 && twoRounds.lastIndexOf("one") === 7 && twoRounds.indexOf("two") === 1 && twoRounds.lastIndexOf("two") === 6);

  // The report. A crafted run: 300 samples a batch, 284 of them 40 ms and 16 at the batch's p95.
  const sum = (p95: number, o: Partial<Summary> = {}): Summary => ({ n: 300, p50: 40, p95, p95Low: p95 - 5, p95High: p95 + 7, p99: p95 + 9, max: p95 + 20, perSecond: 20, failed: 0, firstFailure: null, samples: Array.from({ length: 300 }, (_, i) => (i < 284 ? 40 : p95)), ...o });
  const crafted: Timings = {
    ticket: "SMD-5545", at: "2026-12-19T00:00:00.000Z", calls: 300, warm: 30, atATime: 8, rounds: 2, run: "https://example.test/runs/1 (attempt 1)", thoughts: 50,
    runner: { cpus: 4, cpuModel: "A Test CPU", memoryGb: 15.6, loadAtStart: "0.5 0.4 0.3", loadAtEnd: "1.5 1.0 0.6" },
    n8nStarted: "2026-12-18T23:57:00.000Z", n8nHealthy: "2026-12-18T23:57:30.000Z", secondsSinceN8nStarted: 180, secondsSinceN8nHealthy: 150, settleAsked: 120,
    timings: [1, 2].flatMap((round) => orderOf(round).map((shape): Timing => ({ round, shape, what: SHAPES[shape], loadBefore: `0.${round} 0.4 0.3`, warmFailed: 0, oneAtATime: sum(shape === "two" ? (round === 1 ? 99.9 : 100) : 60), atATime: sum(300, { p50: 200, perSecond: 41.5 }) }))),
  };
  const withTwo = (f: (x: Timing) => Timing, base: Timings = crafted): Timings => ({ ...base, timings: base.timings.map((x) => (x.shape === "two" ? f(x) : x)) });
  const asRead = (t: Timings) => JSON.parse(JSON.stringify(t)) as Timings;
  const lineOf = (text: string, shape: "one" | "two") => text.split("\n").find((l) => l.includes(`(\`${shape}\`)`)) ?? "";
  const ONE = "- **A workflow with one brain call (`one`), the caller's calls one at a time:** ";
  const TWO = "- **A workflow with two brain calls (`two`), the caller's calls one at a time:** ";
  const text = report(crafted);
  expect("the report has a row a turn, in the order timed", text.split("\n").filter((l) => /^\| [12] \|/.test(l)).length === 8 && text.indexOf("| 1 | caller → hop → n8n: trigger → one brain call") < text.indexOf("| 1 | caller → REST core") && text.indexOf("| 2 | caller → REST core") < text.indexOf("| 2 | caller → hop → n8n: trigger → two brain calls"));
  expect("a row gives the calls answered, p50, p95, its interval and the max, then the calls, p50 and p95 with eight in flight, the calls a second, the failures and the load before", text.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | 300 | 40 | 99.9 | 94.9 to 106.9 | 119.9 | 300 | 200 | 300 | 41.5 | 0 | 0.1 0.4 0.3 |") && text.includes("| Round | Shape | One at a time: calls | p50 | p95 | p95's interval | max | 8 at a time: calls | p50 | p95 | a second | Failed | Load before |"));
  expect("the report is headed for what it is, on a runner or off one, and says what was timed: the rounds, the warming calls, the calls, and how many were in flight", text.startsWith("### The n8n round trip (SMD-5545)\n") && text.includes("- Timed at 2026-12-19T00:00:00.000Z: 2 round(s), each shape warmed with 30 calls, then 300 one at a time, then 300 with 8 in flight."));
  expect("the report says the run, the machine as the caller saw it with its CPU and its load at each end, n8n's start, when it was healthy, the wait asked for and the brain's thoughts", text.includes("- The run: https://example.test/runs/1 (attempt 1).") && text.includes("- The machine, as the caller's container saw it: 4 CPUs (A Test CPU), 15.6 GiB; load average 0.5 0.4 0.3 at the start, 1.5 1.0 0.6 at the end.") && text.includes("- n8n: its container started 180 s before the timing began; it was first seen healthy 150 s before the timing began; the wait asked for after healthy was 120 s.") && text.includes("- The brain: 50 thoughts as the timing began."));
  expect("the report says what a p95 and its interval are, by the ranks of this run's own count of calls, and what the interval does not say", text.includes("A p95 is by nearest rank over a turn's calls, each made when the last had ended. Its interval is from the calls' ranks (ranks 277 to 293 of 300 sorted). It allows only for which calls were drawn, as if each were independent of the last, which they are not. It says nothing of another turn, another run or another runner.") && report({ ...crafted, calls: 20 }).includes("(from rank 17 of 20 sorted, with too few calls to bound it above)") && report({ ...crafted, calls: 600 }).includes("(ranks 559 to 581 of 600 sorted)"));
  expect("the report says that what is timed stands in for part of the bar's path, and which way a figure can be read", text.includes("What is timed stands in for part of the path the bar is set for: no run is opened or closed and nothing is admitted. That path has more to do, so a figure over the bar here is taken as over it there; a figure under it here does not show that path under it."));
  expect("the report says what its columns count, the failures' column among them", text.includes("\"Failed\" counts a turn's failed calls, the warming ones too, which no other column counts.") && text.includes("after the first turn it holds this kit's own earlier calls."));
  const bare = report({ ...crafted, run: null, thoughts: null, n8nStarted: null, n8nHealthy: null, secondsSinceN8nStarted: null, secondsSinceN8nHealthy: null, settleAsked: null });
  expect("what a run was not given, the report says was not given, and leaves the rest out", bare.includes("its count of thoughts was not read") && bare.includes("- n8n: nothing was given of its start.") && !bare.includes("The run:") && !bare.includes("healthy"));
  expect("each of n8n's three facts stands by itself: a start with no healthy moment, healthy with no start given, and a wait alone", report({ ...crafted, n8nHealthy: null, secondsSinceN8nHealthy: null }).includes("- n8n: its container started 180 s before the timing began; the wait asked for after healthy was 120 s.") && report({ ...crafted, n8nStarted: null, secondsSinceN8nStarted: null }).includes("- n8n: it was first seen healthy 150 s before the timing began; the wait asked for after healthy was 120 s.") && report({ ...crafted, n8nStarted: null, n8nHealthy: null }).includes("- n8n: the wait asked for after healthy was 120 s."));
  expect("a wait of 0 and a brain of 0 thoughts are said, not left out", report({ ...crafted, settleAsked: 0, thoughts: 0 }).includes("the wait asked for after healthy was 0 s.") && report({ ...crafted, settleAsked: 0, thoughts: 0 }).includes("- The brain: 0 thoughts as the timing began."));
  expect("the report puts each turn's one-at-a-time p95 beside the bar, which a p95 of 100 is at and not over", lineOf(text, "one") === `${ONE}p95 60 (55 to 67), 60 (55 to 67) ms over 2 turn(s). At or under the 100 ms bar in 2; the whole interval at or under it in 2, wholly over it in 0, across it in 0.` && lineOf(text, "two") === `${TWO}p95 99.9 (94.9 to 106.9), 100 (95 to 107) ms over 2 turn(s). At or under the 100 ms bar in 2; the whole interval at or under it in 0, wholly over it in 0, across it in 2.`);
  expect("a p95 of 100.1 is over the bar", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: sum(100.1, { p95Low: 90, p95High: 120 }) }))), "two") === `${TWO}p95 100.1 (90 to 120), 100.1 (90 to 120) ms over 2 turn(s). At or under the 100 ms bar in 0; the whole interval at or under it in 0, wholly over it in 0, across it in 2.`);
  expect("an interval that ends on the bar is wholly at or under it; one that begins on it is across it; one that begins a tenth over is wholly over", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: 100 }) : sum(105, { p95Low: 100, p95High: 110 }) }))), "two").endsWith("At or under the 100 ms bar in 1; the whole interval at or under it in 1, wholly over it in 0, across it in 1.") && lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: 100.1 }) : sum(105, { p95Low: 100.1, p95High: 110 }) }))), "two").endsWith("At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 1, across it in 1."));
  expect("an interval whose upper end the calls were too few to bound is across the bar unless it begins over it", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: null }) : sum(120, { p95Low: 100.1, p95High: null }) }))), "two") === `${TWO}p95 90 (80 to over the largest), 120 (100.1 to over the largest) ms over 2 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 1, across it in 1.`);
  expect("the report is its heading, five facts, the table's two head lines and a row a turn, three paragraphs, and a line beside the bar for each n8n shape and no other", text.split("\n").filter((l) => l !== "").length === 21 && text.split("\n").filter((l) => l.startsWith("- **A workflow with ")).length === 2 && text.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- **")).length === 5);
  expect("no figure pools the turns, and nothing is said of how they compare", !text.includes("pooled") && !text.includes("overlap") && !text.includes("600 calls"));
  const three: Timings = { ...crafted, rounds: 3, timings: [...crafted.timings, ...crafted.timings.filter((x) => x.round === 1).map((x) => ({ ...x, round: 3 }))] };
  const oneRound = report({ ...crafted, rounds: 1, timings: crafted.timings.filter((x) => x.round === 1) });
  expect("one round is one turn a shape and three rounds are three", lineOf(oneRound, "two") === `${TWO}p95 99.9 (94.9 to 106.9) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1.` && lineOf(report(three), "two").includes("ms over 3 turn(s). At or under the 100 ms bar in 3;"));
  expect("with no failed call the report has no line about failures", !text.includes("failed, so") && !text.includes("no timing") && !text.includes("this run is red"));
  // A run with failed calls, as JSON gives it back: a p95 that was not a number is null. In round 1 none of
  // `two`'s one-at-a-time calls answered; in round 2 some did.
  const sad = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(NaN, { n: 0, p50: NaN, p95Low: NaN, p95High: null, max: NaN, failed: 300, samples: [] }) } : { ...x, warmFailed: 2, oneAtATime: sum(12, { n: 10, failed: 290 }), atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 5 }) }))));
  expect("a turn whose one-at-a-time calls all failed, or some of each kind did, is no timing: its row keeps the calls answered and the failures and marks the rest", sad.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | 0 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 300 | 0.1 0.4 0.3 |") && sad.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | 10 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 297 | 0.2 0.4 0.3 |") && lineOf(sad, "two") === `${TWO}no turn of 2 was a timing.`);
  expect("a run with a failed call opens by saying how many, the warming ones among them, and that it is red and counted for neither shape", sad.startsWith("### The n8n round trip (SMD-5545)\n\n**597 call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below.\n\n- The run: "));
  expect("the other shape's turns are still shown for what they are", lineOf(sad, "one") === lineOf(text, "one"));
  // One turn of a shape good and one failed: the good one alone is listed and counted.
  const mixed = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(12, { n: 10, p95Low: 5, p95High: 20, failed: 290 }) } : { ...x, oneAtATime: sum(120, { p95Low: 110, p95High: 130 }) }))));
  expect("a shape with one failed turn and one good turn lists and counts the good one alone, and says one is left out", lineOf(mixed, "two") === `${TWO}p95 120 (110 to 130) ms over 1 turn(s). At or under the 100 ms bar in 0; the whole interval at or under it in 0, wholly over it in 1, across it in 0. 1 more turn(s) had a failed call or no p95 and is not counted.`);
  // Only the warming calls failed, or only the calls in flight together: the turn's figures stand in the JSON,
  // and it is still no timing.
  const warmOnly = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, warmFailed: 3 } : x))));
  const flightOnly = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 1 }) } : x))));
  const lone = `${TWO}p95 99.9 (94.9 to 106.9) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 1 more turn(s) had a failed call or no p95 and is not counted.`;
  expect("a turn whose warming calls alone failed is no timing, and so is one whose calls in flight together alone failed", warmOnly.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 3 | 0.2 0.4 0.3 |") && lineOf(warmOnly, "two") === lone && warmOnly.includes("**3 call(s) failed, so this run is red") && flightOnly.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 1 | 0.2 0.4 0.3 |") && lineOf(flightOnly, "two") === lone && flightOnly.includes("**1 call(s) failed, so this run is red"));
  const oneLost = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, oneAtATime: sum(100, { n: 299, failed: 1 }) } : x))));
  expect("one failed call of a turn's one-at-a-time calls is enough: the turn is no timing", lineOf(oneLost, "two") === lone && oneLost.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | 299 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 1 | 0.2 0.4 0.3 |"));
  const coreLost = report(asRead({ ...crafted, timings: crafted.timings.map((x) => (x.shape === "core" && x.round === 1 ? { ...x, atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 2 }) } : x)) }));
  expect("a run is red for a failed call of a shape that reaches no n8n too: it opens by saying so, and the n8n shapes' lines are as they were", coreLost.startsWith("### The n8n round trip (SMD-5545)\n\n**2 call(s) failed, so this run is red: count it for neither shape.**") && coreLost.includes("| 1 | caller → REST core | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 2 | 0.1 0.4 0.3 |") && lineOf(coreLost, "one") === lineOf(text, "one") && lineOf(coreLost, "two") === lineOf(text, "two"));
  const empty = report(asRead(withTwo((x) => ({ ...x, oneAtATime: sum(NaN, { n: 0, samples: [] }) }))));
  expect("a batch with no p95 is no timing even with no failed call, and the run is not thereby red", lineOf(empty, "two") === `${TWO}no turn of 2 was a timing.` && !empty.includes("call(s) failed") && empty.includes("| 0 | no timing | no timing | no timing | no timing |"));
  const noP95 = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(NaN, { n: 0, samples: [] }) } : x))));
  expect("a turn with no p95 and no failed call is left out beside a good turn, and said", lineOf(noP95, "two") === `${TWO}p95 100 (95 to 107) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 1 more turn(s) had a failed call or no p95 and is not counted.` && !noP95.includes("call(s) failed"));
  const twoLeft = report(asRead(withTwo((x) => (x.round === 3 ? x : { ...x, warmFailed: 1 }), three)));
  expect("two turns left out are said in the plural", lineOf(twoLeft, "two").endsWith("ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 2 more turn(s) had a failed call or no p95 and are not counted."));
  // A file from before the samples, the interval and the newer facts were kept.
  const old = asRead(crafted) as any;
  for (const x of old.timings) for (const s of [x.oneAtATime, x.atATime]) { delete s.samples; delete s.p95Low; delete s.p95High; }
  delete old.runner.cpuModel; delete old.settleAsked; delete old.run; delete old.n8nHealthy; delete old.secondsSinceN8nHealthy;
  const aged = report(old as Timings);
  expect("an older file is read without a word it does not bear: no interval given or counted, no undefined", aged.includes("| 300 | 40 | 99.9 | not given | 119.9 |") && lineOf(aged, "two") === `${TWO}p95 99.9 (not given), 100 (not given) ms over 2 turn(s). At or under the 100 ms bar in 2.` && !aged.includes("undefined") && !aged.includes("over the largest") && !aged.includes("whole interval") && aged.includes("4 CPUs (model not given)") && !aged.includes("the wait asked for"));

  // The flags.
  const refused = (argv: string[]) => { const p = parseArgs(argv); return "refused" in p ? p.refused : ""; };
  expect("no mode, two modes, an unknown flag, a flag of another mode and a missing value are each refused", refused([]) === "no mode named" && refused(["--hop", "--time"]) === "one mode at a time, not --hop and --time" && refused(["--time", "--nope"]) !== "" && refused(["--hop", "--calls", "3"]) !== "" && refused(["--time", "--calls"]) !== "" && refused(["--time", "--calls", "--warm"]) !== "");
  expect("--load needs its env file, --seed its count, --report one file, and a flag given twice is refused", refused(["--load"]) !== "" && refused(["--seed"]) !== "" && refused(["--time", "--thoughts", "5"]) !== "" && refused(["--report"]) !== "" && refused(["--report", "a", "b"]) !== "" && refused(["--time", "--calls", "3", "--calls", "4"]) !== "" && refused(["--time", "stray"]) !== "");
  expect("a time that is no time is refused, for n8n's start and for when it was healthy", refused(["--time", "--n8n-started", "yesterday"]) === '--n8n-started must be a time, got "yesterday"' && refused(["--time", "--n8n-healthy", "soon"]) !== "" && refused(["--time", "--n8n-started", "2026-12-19T00:04:25.078136778Z", "--n8n-healthy", "2026-12-19T00:04:36Z"]) === "");
  expect("each mode's own arguments are not refused: a report's one file, a load's env file and n8n, a seed's count, a hop and a self-check alone", refused(["--report", "timings.json"]) === "" && refused(["--load", "--env-file", "x", "--n8n", "http://127.0.0.1:5678"]) === "" && refused(["--seed", "--thoughts", "5"]) === "" && refused(["--hop"]) === "" && refused(["--self-check"]) === "" && refused(["--time"]) === "");
  const good = parseArgs(["--time", "--calls", "5", "--warm", "1", "--at-a-time", "2", "--rounds", "3", "--n8n-started", "2026-12-19T00:04:25.078136778Z", "--n8n-healthy", "2026-12-19T00:04:36Z", "--settle-asked", "120", "--run", "a run"]);
  expect("each of --time's flags is taken by its name, as the script sends them, and reaches its own option", !("refused" in good) && good.mode === "--time" && JSON.stringify(timeOptions(good.flags)) === JSON.stringify({ calls: 5, warm: 1, atATime: 2, rounds: 3, settleAsked: 120, n8nStarted: "2026-12-19T00:04:25.078136778Z", n8nHealthy: "2026-12-19T00:04:36Z", run: "a run" }));
  const seven = count({ "--calls": "1000000" }, "--calls", 300, 1);
  expect("a count of seven digits is refused for what it is", typeof seven !== "number" && seven.refused === '--calls must be a whole number of at most six digits and at least 1, got "1000000"');
  const isRefused = (v: number | { refused: string }) => typeof v !== "number";
  expect("a count is whole and at least its least: 0 calls, -1, 1.5, a word and seven digits are refused, a wait of 0 is taken, a missing one is the default", isRefused(count({ "--calls": "0" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "-1" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "1.5" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "many" }, "--calls", 300, 1)) && isRefused(count({ "--calls": "1000000" }, "--calls", 300, 1)) && count({ "--settle-asked": "0" }, "--settle-asked", 0, 0) === 0 && count({}, "--calls", 300, 1) === 300 && count({ "--calls": "999999" }, "--calls", 300, 1) === 999999);
  expect("--time's defaults are 300 calls, 30 warming calls, 8 in flight and 2 rounds, with nothing said of n8n, the wait or the run", JSON.stringify(timeOptions({})) === JSON.stringify({ calls: 300, warm: 30, atATime: 8, rounds: 2, settleAsked: null, n8nStarted: null, n8nHealthy: null, run: null }));
  expect("each of --time's flags reaches its own option", JSON.stringify(timeOptions({ "--calls": "11", "--warm": "0", "--at-a-time": "3", "--rounds": "4", "--settle-asked": "0", "--n8n-started": "S", "--n8n-healthy": "H", "--run": "R" })) === JSON.stringify({ calls: 11, warm: 0, atATime: 3, rounds: 4, settleAsked: 0, n8nStarted: "S", n8nHealthy: "H", run: "R" }));
  const bad = (flags: Record<string, string>) => { const o = timeOptions(flags); return "refused" in o ? o.refused : ""; };
  expect("--time refuses no calls, nothing in flight, no rounds and a wait that is no number, each by its flag's name, and takes no warming calls", bad({ "--calls": "0" }).startsWith("--calls must be") && bad({ "--at-a-time": "0" }).startsWith("--at-a-time must be") && bad({ "--rounds": "0" }).startsWith("--rounds must be") && bad({ "--settle-asked": "soon" }).startsWith("--settle-asked must be") && bad({ "--warm": "0" }) === "");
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
  else if (mode === "--seed") {
    const thoughts = count(flags, "--thoughts", 0, 1);
    if (typeof thoughts !== "number") { console.error(`${thoughts.refused}\n${USAGE}`); process.exit(2); }
    await seed(thoughts);
  } else {
    const o = timeOptions(flags);
    if ("refused" in o) { console.error(`${o.refused}\n${USAGE}`); process.exit(2); }
    await time(o);
  }
}
