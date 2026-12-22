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
 *   bun n8n-round-trip.ts --workflow-runs <timings.json>     (n8n's event log on stdin)
 *   bun n8n-round-trip.ts --report <timings.json>...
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
 * minutes, so an n8n that takes calls and never answers ends as failed calls and not as a hang; and a turn whose
 * warming calls have all failed ends there, its timed calls not made (SMD-5639). --time reads
 * ROUND_TRIP_READ_KEY, and asks the REST core how many thoughts the brain holds (GET /v1/stats). It prints the
 * timings as JSON on stdout, every timed call's milliseconds among them, with the time each turn began and each
 * batch's own clock, and a line a turn on stderr. It exits 1 if any call failed, a warming one too, or answered
 * otherwise than with a list of thoughts: such a run is red, and is counted for neither shape.
 *
 * What is timed is a stand-in for part of the path the bar is set for. That path, in the record
 * (docs/brain-coordinator.md), has the REST core check the caller, open a run, ask the coordinator, which admits
 * it, and check and close the run; here no run is opened or closed and nothing is admitted. The built path has
 * more to do, so a figure over the bar here is taken as over it there, and a figure under it here does not show
 * the built path under it. This kit reads the bar against the one-at-a-time p95, as SMD-5496 read it; the record does
 * not say one at a time. The record's step, as decided on 2026-10-28, "fails above 100 ms", so a p95 of 100.0 is at
 * the bar and not over it. Since 2026-12-21 that step (SMD-5507's, not built) is to fail on the workflow's own run,
 * from its start to its end, and to report the whole round trip against the 100 ms without failing on it (the
 * record's answer 11). The whole round trip is what --time times. The workflow's own run is what
 * --workflow-runs reads, from n8n's event log: that it is read there is this kit's author's reading, as the
 * record marks it, and not a word of the maintainer's. No figure is set for it, and this kit holds neither to
 * anything.
 *
 * --workflow-runs (SMD-5639) runs beside the stack after the timing. It takes n8n's event log on stdin, every
 * file of it, and prints the timings file again with n8n's own time for each n8n batch's workflow runs: from the
 * event that the workflow started to the event that it ended, in whole milliseconds as n8n stamps them. A batch's
 * workflow runs are its workflow's, by name, that started inside the batch's own clock, at or after its start
 * and before its end. That rests on the caller's container and n8n's reading one clock, as containers on one
 * host do, and nothing here can check it. The runs so found must be as many as the batch's calls, none with two
 * starts, two ends, two names or two workflow ids in the log, each ended in success and none before its start,
 * or the batch is marked not read, with why: no figure is made from a part of them. That check is a count: it
 * cannot tell a run of the batch's own from another that started inside the same clock. A batch is not read
 * either when it had a failed call or no call, when the timings hold no clock for it, when no line of the log
 * reached the kit, or when two workflows under the name ran inside its clock; and a turn that ended after its
 * warming calls has no batch to read. Nothing of the log is kept but the executions' ids, the workflows' names
 * and ids, each run's two stamps with the kind of its end, and the earliest and latest stamp of any line. Of
 * them only the milliseconds between are printed, with three counts (the log's lines, the lines not read, the
 * two workflows' runs) and, for a batch whose count does not match, the log's earliest and latest stamps: a
 * payload can hold a run's data. It exits 1 when a batch of a turn that was a timing was not read, the timings
 * printed all the same; a timings file that is not there or is no JSON throws, which is 1 too with nothing
 * printed. It refuses, with nothing printed and exit 2, a timings file none of whose turns reaches one of the
 * two workflows.
 * The event log is n8n's own file and no published contract; this reads it as n8n 2.40.6 writes it. n8n starts a
 * new file at 10,240 KB and keeps three earlier ones beside it (its defaults and its rotation, read in that
 * image and not tried): about 40 MB, some 9,000 workflow runs of these workflows, where a run at the defaults
 * makes 2,520. A run of many more calls loses its first turns' events; a batch whose count does not match says
 * the times the log's lines run between, beside its own clock's.
 *
 * A p95 here is by nearest rank over one turn's calls, each made when the last had ended: of 300 calls, the
 * 285th value. Beside it goes the 95% interval from the calls' ranks, with at most 2.5% left on each side: of
 * 300 sorted, the 277th value to the 293rd. That interval allows only for which calls were drawn, as if each
 * were independent of the last, which they are not. It says nothing of another turn, another run or another
 * runner, and the turns of one run have differed by far more than it. So a run is read by its turns side by
 * side, and no figure here pools them.
 *
 * --report prints a timings file as Markdown: what ran, a table, a second table with the workflow runs' own
 * time beside the whole call's where the event log was read, a line for each batch of a timing that was not
 * read, with why, and for `one` and `two` each turn's one-at-a-time p95 with its interval beside the 100 ms bar.
 * A turn with a failed call or no p95 is marked and not counted, and a run with a failed call is said to be red.
 * The report says where each turn fell and decides nothing about the bar. Given several files it lays them side
 * by side instead: what each run says of itself, then four tables with a column for each run's round (the whole
 * call and the workflow run, each one at a time and in flight), and for `one` and `two` in how many of the runs
 * every turn was at or under the bar.
 *
 * --self-check needs no stack: the percentiles and their interval, the two workflows' and the credentials'
 * shape, what the hop sends and hands back, what each shape dials, how an answer is judged, how a batch, a
 * shape's turn and the rounds count their calls and their failures, a batch's clock and a turn's early end, the
 * shapes' order in a round, how the event log is read and a batch's workflow runs are found or refused, that
 * the reader's two functions alone are exported, what --workflow-runs and --report hand the command line to
 * print, say and exit with, the report's lines, the runs side by side, and the flags' refusals and defaults.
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

const WORKFLOWS = {
  one: { path: "round-trip-one", brainCalls: 1, name: "Round trip: one brain call" },
  two: { path: "round-trip-two", brainCalls: 2, name: "Round trip: two brain calls" },
} as const;

/** One workflow: the trigger, then `brainCalls` HTTP Request nodes in a chain, the last one's output the answer. */
function workflow(stem: keyof typeof WORKFLOWS) {
  const { path, brainCalls, name } = WORKFLOWS[stem];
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
  return { name, settings: SAVING_OFF, nodes, connections };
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
  /**
   * The caller's clock, in milliseconds since 1970, as the batch's first call began and after its last ended.
   * n8n's own stamps of a workflow run are held against these; a file from before they were kept has none.
   */
  from?: number; to?: number;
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
  const from = Date.now(), t = performance.now();
  await Promise.all(Array.from({ length: inFlight }, async () => { while (next++ < n) await once(); }));
  return { ...summarise(ms, performance.now() - t, bad), from, to: Date.now() };
}

type Timing = {
  round: number; shape: Shape; what: string; loadBefore: string; warmFailed: number; oneAtATime: Summary; atATime: Summary;
  /** When the turn's first warming call began, by the caller's clock; a file from before it was kept has none. */
  began?: string;
  /** True when every warming call failed, so that the turn's timed calls were not made. */
  endedEarly?: boolean;
  /**
   * n8n's own time for each batch's workflow runs, for a shape that reaches n8n, once --workflow-runs has read
   * them, or why a batch's were not read.
   */
  workflowRuns?: { oneAtATime: WorkflowRuns; atATime: WorkflowRuns };
};

/**
 * One shape's turn: warmed one at a time, then `calls` one at a time, then `calls` with `atATime` in flight. When
 * every warming call has failed the turn ends there and its timed calls are not made: what answered no warming
 * call would be asked `calls` twice more, each call given two minutes.
 */
async function timeShape(call: Call, o: { warm: number; calls: number; atATime: number }, between: () => void = () => {}): Promise<{ warm: Summary; oneAtATime: Summary; atATime: Summary; endedEarly: boolean }> {
  const warm = await batch(call, o.warm, 1);
  between();
  if (o.warm > 0 && warm.failed === o.warm) return { warm, oneAtATime: summarise([], 0, []), atATime: summarise([], 0, []), endedEarly: true };
  const oneAtATime = await batch(call, o.calls, 1);
  const atATime = await batch(call, o.calls, o.atATime);
  return { warm, oneAtATime, atATime, endedEarly: false };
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
 * The rounds: each shape's turn in its round's order, a `Timing` a turn, with the time its warming began, the
 * load read after the warming and a line said a turn.
 */
async function runRounds(call: Record<Shape, Call>, o: { rounds: number; warm: number; calls: number; atATime: number }, load: () => string, say: (line: string) => void, clock: () => string = () => new Date().toISOString()): Promise<Timing[]> {
  const timings: Timing[] = [];
  for (let round = 1; round <= o.rounds; round++) {
    for (const shape of orderOf(round)) {
      let loadBefore = "";
      const began = clock();
      const { warm, oneAtATime, atATime, endedEarly } = await timeShape(call[shape], o, () => { loadBefore = load(); });
      timings.push({ round, shape, what: SHAPES[shape], began, loadBefore, warmFailed: warm.failed, oneAtATime, atATime, ...(endedEarly ? { endedEarly } : {}) });
      const first = warm.firstFailure ?? oneAtATime.firstFailure ?? atATime.firstFailure;
      say(endedEarly
        ? `round ${round} ${shape}: ended after its warming calls, all ${warm.failed} of which failed, its timed calls not made — first failure: ${first}`
        : `round ${round} ${shape}: one at a time p50 ${oneAtATime.p50} p95 ${oneAtATime.p95} max ${oneAtATime.max} failed ${oneAtATime.failed}; ${o.atATime} at a time p50 ${atATime.p50} p95 ${atATime.p95} max ${atATime.max} failed ${atATime.failed} (${atATime.perSecond}/s); warming failed ${warm.failed}${first ? ` — first failure: ${first}` : ""}`);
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
  /**
   * What --workflow-runs read of n8n's event log: its lines, the ones it could not read, and the workflow runs
   * of the two timed workflows. A file the log was not read for has none.
   */
  eventLog?: { lines: number; unread: number; workflowRuns: number };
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

// ── n8n's own time for a workflow run ───────────────────────────────────────

/**
 * One workflow run as n8n's event log has it: the execution's id; every workflow name and workflow id its lines
 * give it, in order of spelling; and the stamps, in milliseconds since 1970, of its `n8n.workflow.started` event
 * and of its end event, with which kind that was (`success`, `failed`, `crashed`, `cancelled`). n8n writes one
 * start, one end, one name and one workflow id for a run. `odd` is true of a run the log gives two of any: such a
 * run is not read, and nor is the batch whose clock holds it. Of two starts or of two ends the earlier stamp is
 * the one kept here, and the start says only which batch's clock that is: no figure is made by choosing between
 * the two. Nothing else of the log is kept: a payload can hold a run's data.
 */
export type LoggedRun = { id: string; workflows: string[]; workflowIds: string[]; started: number | null; ended: number | null; end: string | null; odd: boolean };
export type EventLog = {
  /**
   * The log's lines; the ones that could not be read (no JSON, no time, or a workflow's start or end that names
   * no execution); and the earliest and the latest stamp of any line.
   */
  lines: number; unread: number; first: number | null; last: number | null;
  runs: LoggedRun[];
};

/**
 * n8n's event log, read for the workflow runs' starts and ends: every line a JSON event with a stamp, a name and
 * a payload. A run's start is its `n8n.workflow.started` event and never its first event, an audit line stamped
 * before the start by no fixed amount: from nothing to over 200 ms in SMD-5545's second diagnostic. A line that
 * cannot be read is counted and never shown, and no line makes the reading throw: a field is taken only when it
 * is text or a number. The log is n8n's own file and no published contract: this reads it as n8n 2.40.6 writes it.
 *
 * What is read of a run does not turn on the order of the lines, which is the order `cat` gave a rotated log's
 * files in. Each run's lines are gathered whole before anything is said of it: its starts and its ends are
 * counted, its names and workflow ids are kept as sets, and of two stamps the earlier is the one kept (of two
 * ends on one stamp, the kind first in spelling). The list of runs alone follows the text, in the order each
 * run's first start or end comes in it: `workflowRunsOf` puts what it takes of it in the order the runs started.
 */
export function readEventLog(text: string): EventLog {
  const byId = new Map<string, LoggedRun & { starts: number; ends: number }>();
  let lines = 0, unread = 0, first: number | null = null, last: number | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    lines++;
    let e: { ts?: unknown; eventName?: unknown; payload?: unknown } | null = null;
    try { e = JSON.parse(line); } catch { /* counted below */ }
    const at = e && typeof e === "object" && typeof e.ts === "string" ? Date.parse(e.ts) : NaN;
    if (!Number.isFinite(at)) { unread++; continue; }
    if (first === null || at < first) first = at;
    if (last === null || at > last) last = at;
    // Every field is taken only as text or a number: any other value is left where it is and never turned to text.
    const kind = typeof e!.eventName === "string" ? /^n8n\.workflow\.(started|success|failed|crashed|cancelled)$/.exec(e!.eventName)?.[1] : undefined;
    if (!kind) continue;
    const payload = (e!.payload !== null && typeof e!.payload === "object" ? e!.payload : {}) as { executionId?: unknown; workflowName?: unknown; workflowId?: unknown };
    const said = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
    const id = said(payload.executionId);
    // A workflow's start or end that names no execution is a line this cannot use: counted with the unread.
    if (!id) { unread++; continue; }
    let run = byId.get(id);
    if (!run) byId.set(id, run = { id, workflows: [], workflowIds: [], started: null, ended: null, end: null, odd: false, starts: 0, ends: 0 });
    const name = said(payload.workflowName), workflowId = said(payload.workflowId);
    if (name && !run.workflows.includes(name)) run.workflows.push(name);
    if (workflowId && !run.workflowIds.includes(workflowId)) run.workflowIds.push(workflowId);
    if (kind === "started") {
      run.starts++;
      if (run.started === null || at < run.started) run.started = at;
    } else {
      run.ends++;
      if (run.ended === null || at < run.ended || (at === run.ended && kind < run.end!)) { run.ended = at; run.end = kind; }
    }
  }
  const runs = [...byId.values()].map(({ starts, ends, ...run }): LoggedRun => ({ ...run, workflows: run.workflows.sort(), workflowIds: run.workflowIds.sort(), odd: starts > 1 || ends > 1 || run.workflows.length > 1 || run.workflowIds.length > 1 }));
  return { lines, unread, first, last, runs };
}

/**
 * n8n's own time for one batch's workflow runs, start to end in whole milliseconds as n8n stamps them, or why it
 * was not read.
 */
export type WorkflowRuns = { n: number; p50: number; p95: number; max: number; samples: number[] } | { notRead: string };

/**
 * What is read of a batch to find its workflow runs: how many of its calls answered and how many failed, and its
 * clock. A `Summary` has them; a caller that is not this kit's `--time` needs nothing more.
 */
export type BatchClock = { n: number; failed: number; from?: number; to?: number };

/**
 * The workflow runs of one batch: the runs given the workflow's name whose start is inside the batch's own
 * clock, at or after its `from` and before its `to`. A call holds its workflow run from before the run's start to
 * after its end, so on one clock a batch's runs start inside its clock. `to` is read after the last answer, a
 * whole workflow run and its answer's way back after the last start, so no run of the batch starts on it; the
 * next batch's clock can begin on that same millisecond, and a run stamped there is the next batch's. They must
 * be as many as the batch's calls, none odd, each ended in success and none before its own start, or the batch is
 * not read: no figure is made from a part of them. Nor is a batch read that had a failed call or no call, whose
 * clock the timings do not hold, whose log had no line, or inside whose clock two workflow ids ran under the
 * name. Of several reasons one is said, in the order the checks below come in.
 *
 * A count that does not match is said with the times the log's lines run between and the clock's own two ends,
 * and no cause is made out for it: evals/README.md says how those four times are read.
 *
 * This and `readEventLog` are the only two functions exported here, with the types they take and give, for the
 * step SMD-5507 builds: they take any workflow's name and any batch's clock, where `--workflow-runs` and the
 * report know this kit's two workflows and its turns alone.
 *
 * What this rests on, and cannot see: that the caller's container and n8n's read one clock, as two containers
 * on one host do. The check is a count, and a turn's batches follow one another with no pause: a one-at-a-time
 * clock can end on the millisecond the in-flight clock begins. What keeps a neighbour's run out is the room at a
 * clock's edges, some milliseconds (evals/README.md has it measured). Were the clocks apart by more, a batch
 * could take a neighbour's run at one edge and lose its own at the other, and where the count still matched it
 * would be read.
 */
export function workflowRunsOf(log: EventLog, workflow: string, batch: BatchClock): WorkflowRuns {
  if (batch.failed > 0) return { notRead: "the batch had a failed call" };
  if (typeof batch.from !== "number" || typeof batch.to !== "number") return { notRead: "the timings hold no clock for the batch" };
  if (log.lines === 0) return { notRead: "n8n's event log had no line: it was not there, or could not be read from n8n's container" };
  const { from, to } = batch;
  const runs = log.runs.filter((r) => r.workflows.includes(workflow) && r.started !== null && r.started >= from && r.started < to);
  if (runs.some((r) => r.odd)) return { notRead: "a workflow run of the batch has two starts, two ends, two names or two workflow ids in the log" };
  // Two workflows under the name, both run inside this clock: which one a call reached cannot be told. A run of
  // another id under the name at another time, a workflow deleted and made again, is not this batch's concern.
  if (new Set(runs.flatMap((r) => r.workflowIds)).size > 1) return { notRead: "more than one workflow under the name ran inside the batch's clock" };
  if (runs.length !== batch.n) {
    const time = (ms: number) => new Date(ms).toISOString();
    const span = log.first === null || log.last === null ? "no line of the log has a time" : `the log's lines run from ${time(log.first)} to ${time(log.last)}`;
    return { notRead: `${runs.length} workflow run(s) started inside the batch's clock, for ${batch.n} call(s); ${span}, and the batch's clock from ${time(from)} to ${time(to)}` };
  }
  const unended = runs.filter((r) => r.end !== "success").length;
  if (unended) return { notRead: `${unended} of the batch's workflow runs did not end in success by the log` };
  if (runs.some((r) => r.ended! < r.started!)) return { notRead: "a workflow run of the batch ended before it started by the log's stamps" };
  if (runs.length === 0) return { notRead: "the batch had no call" };
  const samples = runs.sort((a, b) => a.started! - b.started! || Number(a.id) - Number(b.id)).map((r) => r.ended! - r.started!);
  const s = [...samples].sort((a, b) => a - b);
  return { n: s.length, p50: percentile(s, 50), p95: percentile(s, 95), max: s[s.length - 1], samples };
}

/** The name of the workflow a shape reaches, or null: the others, and any this kit has none of, reach no n8n. */
const workflowOf = (shape: Shape): string | null => (Object.hasOwn(WORKFLOWS, shape) ? WORKFLOWS[shape as keyof typeof WORKFLOWS].name : null);

/**
 * Why a timings file's workflow runs cannot be read at all, or null: this reads the two timing workflows' runs,
 * by their names, and a file no turn of which reaches either would pass with nothing read and nothing said.
 */
const unreadable = (t: Timings): string | null => (Array.isArray(t?.timings) && t.timings.some((x) => x && workflowOf(x.shape)) ? null : `no turn of the timings file reaches a workflow this kit times (${Object.values(WORKFLOWS).map((w) => `"${w.name}"`).join(", ")}): its workflow runs are not read`);

/**
 * The timings with n8n's own time beside each n8n turn's two batches, and what was read of the log. `missing`
 * counts the batches of turns that were timings and whose workflow runs were not read.
 */
function withWorkflowRuns(t: Timings, log: EventLog): { timings: Timings; missing: number } {
  let missing = 0;
  const names = Object.values(WORKFLOWS).map((w) => w.name as string);
  const timings = t.timings.map((x) => {
    const workflow = workflowOf(x.shape);
    if (!workflow) return x;
    const unmade: WorkflowRuns = { notRead: "the turn ended after its warming calls, so the batch was not made" };
    const workflowRuns = x.endedEarly ? { oneAtATime: unmade, atATime: unmade } : { oneAtATime: workflowRunsOf(log, workflow, x.oneAtATime), atATime: workflowRunsOf(log, workflow, x.atATime) };
    if (isTiming(x)) missing += [workflowRuns.oneAtATime, workflowRuns.atATime].filter((w) => "notRead" in w).length;
    return { ...x, workflowRuns };
  });
  return { timings: { ...t, eventLog: { lines: log.lines, unread: log.unread, workflowRuns: log.runs.filter((r) => r.workflows.some((w) => names.includes(w))).length }, timings }, missing };
}

/**
 * What `--workflow-runs` does with a timings file's text and the log's: what it prints, what it says beside, and
 * its exit. A file no turn of which reaches a timed workflow is refused with nothing printed (2). The timings are
 * printed again whole with their workflow runs, and the exit is 1 when a batch of a turn that was a timing was
 * not read. What is said is counts, and nothing of the log.
 */
function workflowRunsCommand(timedText: string, logText: string): { stdout: string; stderr: string; code: number } {
  const timed = JSON.parse(timedText) as Timings;
  const refusal = unreadable(timed);
  if (refusal) return { stdout: "", stderr: refusal, code: 2 };
  const { timings, missing } = withWorkflowRuns(timed, readEventLog(logText));
  return {
    stdout: JSON.stringify(timings),
    stderr: `n8n's event log: ${timings.eventLog?.lines} line(s), ${timings.eventLog?.unread} of them not read, ${timings.eventLog?.workflowRuns} workflow run(s) of the two workflows; ${missing} batch(es) of the turns that were timings not read`,
    code: missing ? 1 : 0,
  };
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
const interval = (s: { p95Low?: number | null; p95High?: number | null }) => (!isFigure(s.p95Low) ? "not given" : `${ms(s.p95Low)} to ${isFigure(s.p95High) ? ms(s.p95High) : s.p95High === null ? "over the largest" : "not given"}`);
/**
 * A caller's figure as the report prints it, to a tenth: 60.0 and not 60. A figure that is no number, as a NaN
 * read back from JSON is, is said and not thrown on.
 */
const ms = (v: number | null) => (isFigure(v) ? v.toFixed(1) : "not a number");
/** A batch's workflow runs as cells, n8n's whole milliseconds as they are: p50, p95 and the longest. */
const ownCells = (w: WorkflowRuns | undefined): (number | string)[] => (!w || "notRead" in w ? ["not read", "not read", "not read"] : [w.p50, w.p95, w.max]);

function report(t: Timings): string {
  const failures = failuresIn(t.timings);
  const early = t.timings.filter((x) => x.endedEarly).length;
  const cells = (x: Timing, s: Summary) => (isTiming(x) ? [s.n, ms(s.p50), ms(s.p95)] : [s.n, "no timing", "no timing"]);
  const figure = (x: Timing, v: number) => (isTiming(x) ? ms(v) : "no timing");
  const began = (x: Timing) => (x.began && !Number.isNaN(Date.parse(x.began)) ? `+${Math.round((Date.parse(x.began) - Date.parse(t.at)) / 1000)} s` : "not given");
  const n8n = [
    ...(t.n8nStarted ? [`its container started ${t.secondsSinceN8nStarted} s before the timing began`] : []),
    ...(t.n8nHealthy ? [`it was first seen healthy ${t.secondsSinceN8nHealthy} s before the timing began`] : []),
    ...(t.settleAsked == null ? [] : [`the wait asked for after healthy was ${t.settleAsked} s`]),
  ];
  const ranks = percentileRanks(t.calls, 95);
  const lines = [
    `### The n8n round trip (${t.ticket})`,
    "",
    ...(failures ? [`**${failures} call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below.${early ? ` ${early} turn(s) ended after the warming calls, every one of which had failed: the timed calls of ${early === 1 ? "that turn" : "those turns"} were not made.` : ""}`, ""] : []),
    ...(t.run ? [`- The run: ${t.run}.`] : []),
    `- Timed at ${t.at}: ${t.rounds} round(s), each shape warmed with ${t.warm} calls, then ${t.calls} one at a time, then ${t.calls} with ${t.atATime} in flight.`,
    `- The machine, as the caller's container saw it: ${t.runner.cpus} CPUs (${t.runner.cpuModel ?? "model not given"}), ${t.runner.memoryGb} GiB; load average ${t.runner.loadAtStart} at the start, ${t.runner.loadAtEnd} at the end.`,
    `- n8n: ${n8n.join("; ") || "nothing was given of its start"}.`,
    `- The brain: ${t.thoughts == null ? "its count of thoughts was not read" : `${t.thoughts} thoughts as the timing began`}.`,
    "",
    `| Round | Shape | Began | One at a time: calls | p50 | p95 | p95's interval | max | ${t.atATime} at a time: calls | p50 | p95 | a second | Failed | Load before |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...t.timings.map((x) => `| ${x.round} | ${x.what} | ${began(x)} | ${cells(x, x.oneAtATime).join(" | ")} | ${isTiming(x) ? interval(x.oneAtATime) : "no timing"} | ${figure(x, x.oneAtATime.max)} | ${cells(x, x.atATime).join(" | ")} | ${figure(x, x.atATime.perSecond)} | ${x.warmFailed + x.oneAtATime.failed + x.atATime.failed} | ${x.loadBefore} |`),
    "",
    "A row is one shape's turn. \"Began\" is when its first warming call was made, in seconds after the timing began. Times are in milliseconds, to a tenth. \"Calls\" are the timed calls answered, and \"a second\" is how many were answered a second. \"Failed\" counts a turn's failed calls, the warming ones too, which no other column counts. \"Load before\" is the load average as a turn's timed calls began: the kernel refreshes it every five seconds, and after the first turn it holds this kit's own earlier calls.",
    "",
    `The one-at-a-time p95 is by nearest rank over a turn's one-at-a-time calls, each made when the last had ended. Its interval is from the calls' ranks (${ranks.high === null ? `from rank ${ranks.low} of ${t.calls} sorted, with too few calls to bound it above` : `ranks ${ranks.low} to ${ranks.high} of ${t.calls} sorted`}). It allows only for which calls were drawn, as if each were independent of the last, which they are not. It says nothing of another turn, another run or another runner. The p95 with ${t.atATime} in flight is by nearest rank too, over calls made ${t.atATime} at a time, and is given no interval.`,
    "",
    "What is timed stands in for part of the path the bar is set for: no run is opened or closed and nothing is admitted. That path has more to do, so a figure over the bar here is taken as over it there; a figure under it here does not show that path under it.",
    "",
  ];
  // n8n's own time for the workflow runs, beside the whole call's: a row for each turn that reaches n8n.
  const n8nTurns = t.timings.filter((x) => workflowOf(x.shape));
  if (!t.eventLog) lines.push("n8n's event log was not read for this file, so it has the whole call's time and not the workflow run's.", "");
  else {
    // A turn that is no timing is marked so in every cell, the workflow run's too, as the first table and the
    // tables side by side mark it, and is not listed among the batches not read.
    const cellsOf = (x: Timing) => (isTiming(x)
      ? [ms(x.oneAtATime.p50), ms(x.oneAtATime.p95), ...ownCells(x.workflowRuns?.oneAtATime), ms(x.atATime.p50), ms(x.atATime.p95), ...ownCells(x.workflowRuns?.atATime)]
      : Array.from({ length: 10 }, () => "no timing"));
    lines.push(
      `| Round | Shape | One at a time, the whole call: p50 | p95 | the workflow run: p50 | p95 | max | ${t.atATime} at a time, the whole call: p50 | p95 | the workflow run: p50 | p95 | max |`,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...n8nTurns.map((x) => `| ${x.round} | \`${x.shape}\` | ${cellsOf(x).join(" | ")} |`),
      "",
      `A workflow run's time is n8n's own, by its event log: from the event that the workflow started to the event that it ended, in whole milliseconds as n8n stamps them. It is part of the whole call, which the caller times. A batch's workflow runs are the ones that started inside the batch's own clock, which is the caller's and is taken to be n8n's too, the two being containers on one host. They are read only when they are as many as the batch's calls and each ended in success. No figure is set for the workflow run, and this report holds it to none. The event log is no published contract of n8n's: ${t.eventLog.lines === 0 ? "no line of it reached the kit for this run" : `it was read as this run's n8n writes it (${t.eventLog.lines} line(s), ${t.eventLog.unread} of them not read; ${t.eventLog.workflowRuns} workflow run(s) of the two workflows)`}.`,
      "",
    );
    const unread = n8nTurns.filter(isTiming).flatMap((x) => ([["one at a time", x.workflowRuns?.oneAtATime], [`${t.atATime} at a time`, x.workflowRuns?.atATime]] as const).flatMap(([which, w]) => (!w || "notRead" in w ? [`- Round ${x.round} \`${x.shape}\`, ${which}: the workflow runs were not read: ${w ? w.notRead : "the file has none for it"}.`] : [])));
    if (unread.length) lines.push(...unread, "");
  }
  for (const shape of ["one", "two"] as const) {
    const all = t.timings.filter((x) => x.shape === shape);
    const good = all.filter(isTiming).map((x) => x.oneAtATime);
    const own = all.filter(isTiming).map((x) => x.workflowRuns?.oneAtATime);
    const left = all.length - good.length;
    const atOrUnder = good.filter((s) => s.p95 <= BAR_MS).length;
    const known = good.filter((s) => isFigure(s.p95Low));
    const whollyAtOrUnder = known.filter((s) => isFigure(s.p95High) && s.p95High <= BAR_MS).length;
    const whollyOver = known.filter((s) => s.p95Low > BAR_MS).length;
    lines.push(
      `- **A workflow with ${shape === "one" ? "one brain call" : "two brain calls"} (\`${shape}\`), the caller's calls one at a time, standing in for part of the bar's path:** ` +
      (good.length === 0 ? `no turn of ${all.length} was a timing.` :
        `the whole call's p95 ${good.map((s) => `${ms(s.p95)} (${interval(s)})`).join(", ")} ms over ${good.length} turn(s). At or under the ${BAR_MS} ms bar in ${atOrUnder}` +
        (known.length === good.length ? `; the whole interval at or under it in ${whollyAtOrUnder}, wholly over it in ${whollyOver}, across it in ${known.length - whollyAtOrUnder - whollyOver}.` : ".") +
        (left ? ` ${left} more turn(s) had a failed call or no p95 and ${left === 1 ? "is" : "are"} not counted.` : "") +
        " A turn at or under the bar here does not show the built path under it." +
        (t.eventLog ? ` The workflow run's own p95 in ${good.length === 1 ? "that turn" : "those turns"}, in ms by n8n's event log: ${own.map((w) => ownCells(w)[1]).join(", ")}.` : "")),
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Several timings files side by side, in the order given: what each run says of itself, then four tables (the
 * whole call and the workflow run, each one at a time and in flight), each with a column for each run's round, a
 * turn's cell found by its round and shape and never by a file's row order, which an even round reverses. A shape
 * is counted at or under the bar in a run only when the run has no failed call and every one of the shape's turns
 * is a timing with a p95 at or under it (evals/README.md's rule).
 */
function sideBySide(runs: Timings[]): string {
  const head = (first: string, cell: (t: Timings, i: number) => string | number) => `| ${first} | ${runs.map(cell).join(" | ")} |`;
  const columns = runs.flatMap((t, i) => [...new Set(t.timings.map((x) => x.round))].sort((a, b) => a - b).map((round) => ({ t, round, name: `Run ${i + 1}, round ${round}` })));
  const table = (shapes: Shape[], cell: (t: Timings, x: Timing) => string) => [
    `| Shape | ${columns.map((c) => c.name).join(" | ")} |`,
    `| --- | ${columns.map(() => "---").join(" | ")} |`,
    ...shapes.map((shape) => `| \`${shape}\` | ${columns.map((c) => { const x = c.t.timings.find((y) => y.round === c.round && y.shape === shape); return !x ? "not there" : !isTiming(x) ? "no timing" : cell(c.t, x); }).join(" | ")} |`),
    "",
  ];
  const all = Object.keys(SHAPES) as Shape[], n8n = all.filter((s) => workflowOf(s));
  const inFlight = [...new Set(runs.map((t) => t.atATime))];
  const own = (w: WorkflowRuns | undefined) => (!w || "notRead" in w ? "not read" : `${w.p50} / ${w.p95} / ${w.max}`);
  const lines = [
    `### The n8n round trip, ${runs.length} runs side by side (${runs[0]?.ticket ?? "SMD-5545"})`,
    "",
    head("", (_, i) => `Run ${i + 1}`),
    head("---", () => "---"),
    head("The run", (t) => t.run ?? "not given"),
    head("Timed at", (t) => t.at),
    head("The machine, as the caller's container saw it", (t) => `${t.runner.cpus} CPUs (${t.runner.cpuModel ?? "model not given"}), ${t.runner.memoryGb} GiB`),
    head("Load average at the start, and at the end", (t) => `${t.runner.loadAtStart}, ${t.runner.loadAtEnd}`),
    head("n8n's container started, and was first seen healthy, before the timing", (t) => `${t.secondsSinceN8nStarted == null ? "not given" : `${t.secondsSinceN8nStarted} s`}, ${t.secondsSinceN8nHealthy == null ? "not given" : `${t.secondsSinceN8nHealthy} s`}`),
    head("The wait asked for after healthy", (t) => (t.settleAsked == null ? "not given" : `${t.settleAsked} s`)),
    head("The brain's thoughts", (t) => t.thoughts ?? "not read"),
    head("A turn's calls: warming, one at a time, in flight together", (t) => `${t.warm}, ${t.calls}, ${t.calls} with ${t.atATime} in flight`),
    head("Failed calls, the warming ones too", (t) => failuresIn(t.timings)),
    "",
    "One at a time, the whole call: p50 / p95 (p95's interval), in milliseconds.",
    "",
    ...table(all, (_, x) => `${ms(x.oneAtATime.p50)} / ${ms(x.oneAtATime.p95)} (${interval(x.oneAtATime)})`),
    `With ${inFlight.length === 1 ? inFlight[0] : "each run's own number"} in flight, the whole call: p50 / p95, in milliseconds.`,
    "",
    ...table(all, (_, x) => `${ms(x.atATime.p50)} / ${ms(x.atATime.p95)}`),
    "One at a time, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds as n8n stamps them.",
    "",
    ...table(n8n, (t, x) => (t.eventLog ? own(x.workflowRuns?.oneAtATime) : "log not read")),
    `With ${inFlight.length === 1 ? inFlight[0] : "each run's own number"} in flight, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds.`,
    "",
    ...table(n8n, (t, x) => (t.eventLog ? own(x.workflowRuns?.atATime) : "log not read")),
    "A column is one run's round, and a cell one shape's turn in it: \"no timing\" is a turn with a failed call or no p95, \"not there\" a turn the file does not have, \"not read\" a batch whose workflow runs the kit could not read (that run's own report says why), and \"log not read\" a file n8n's event log was not read for. What is timed stands in for part of the path the bar is set for, so a count at or under the bar here does not show the built path under it.",
    "",
  ];
  const red = runs.filter((t) => failuresIn(t.timings) > 0).length;
  for (const shape of n8n) {
    const held = runs.filter((t) => failuresIn(t.timings) === 0).filter((t) => { const turns = t.timings.filter((x) => x.shape === shape); return turns.length > 0 && turns.every((x) => isTiming(x) && x.oneAtATime.p95 <= BAR_MS); }).length;
    lines.push(`- **\`${shape}\`, the whole call one at a time:** at or under the ${BAR_MS} ms bar at p95 in every turn in ${held} of the ${runs.length - red} run(s) with no failed call${red ? `; ${red} more run(s) had a failed call and ${red === 1 ? "is" : "are"} counted for neither shape` : ""}.`);
  }
  return lines.join("\n") + "\n";
}

/** What `--report` prints: one file's report, or several files side by side. */
const reportCommand = (files: Timings[]): string => (files.length === 1 ? report(files[0]) : sideBySide(files));

// ── The command line ────────────────────────────────────────────────────────

const USAGE = "usage: bun n8n-round-trip.ts --load --env-file <file> [--n8n <base URL>] | --hop | --seed --thoughts <N> | --time [--calls N] [--warm N] [--at-a-time N] [--rounds N] [--n8n-started <ISO time>] [--n8n-healthy <ISO time>] [--settle-asked <seconds>] [--run <text>] | --workflow-runs <timings.json> (n8n's event log on stdin) | --report <timings.json>... | --self-check";
const MODES = ["--load", "--hop", "--seed", "--time", "--workflow-runs", "--report", "--self-check"] as const;
const VALUE_FLAGS: Record<(typeof MODES)[number], string[]> = {
  "--load": ["--env-file", "--n8n"], "--hop": [], "--seed": ["--thoughts"], "--time": ["--calls", "--warm", "--at-a-time", "--rounds", "--n8n-started", "--n8n-healthy", "--settle-asked", "--run"], "--workflow-runs": [], "--report": [], "--self-check": [],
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
  if (mode === "--report") { if (rest.length === 0) return { refused: "--report takes a timings file, or several to lay side by side" }; }
  else if (mode === "--workflow-runs") { if (rest.length !== 1) return { refused: "--workflow-runs takes one timings file" }; }
  else if (rest.length) return { refused: `${mode} takes no ${rest[0]}` };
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
  expect("a turn's three batches each have a clock of their own, one after another: the warming calls', then the one-at-a-time calls', then the calls' in flight", [turn.warm, turn.oneAtATime, turn.atATime].every((b) => typeof b.from === "number" && typeof b.to === "number" && b.from < b.to) && turn.warm.to! <= turn.oneAtATime.from! && turn.oneAtATime.to! <= turn.atATime.from!);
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
    timings: [1, 2].flatMap((round) => orderOf(round).map((shape, k): Timing => ({ round, shape, what: SHAPES[shape], began: new Date(Date.parse("2026-12-19T00:00:00.000Z") + ((round - 1) * 4 + k) * 41_400).toISOString(), loadBefore: `0.${round} 0.4 0.3`, warmFailed: 0, oneAtATime: sum(shape === "two" ? (round === 1 ? 99.9 : 100) : 60), atATime: sum(300, { p50: 200, perSecond: 41.5 }) }))),
  };
  const withTwo = (f: (x: Timing) => Timing, base: Timings = crafted): Timings => ({ ...base, timings: base.timings.map((x) => (x.shape === "two" ? f(x) : x)) });
  const asRead = (t: Timings) => JSON.parse(JSON.stringify(t)) as Timings;
  const lineOf = (text: string, shape: "one" | "two") => text.split("\n").find((l) => l.includes(`(\`${shape}\`)`)) ?? "";
  const ONE = "- **A workflow with one brain call (`one`), the caller's calls one at a time, standing in for part of the bar's path:** ";
  const TWO = "- **A workflow with two brain calls (`two`), the caller's calls one at a time, standing in for part of the bar's path:** ";
  const CAVEAT = " A turn at or under the bar here does not show the built path under it.";
  const text = report(crafted);
  expect("the report has a row a turn, in the order timed", text.split("\n").filter((l) => /^\| [12] \|/.test(l)).length === 8 && text.indexOf("| 1 | caller → hop → n8n: trigger → one brain call") < text.indexOf("| 1 | caller → REST core") && text.indexOf("| 2 | caller → REST core") < text.indexOf("| 2 | caller → hop → n8n: trigger → two brain calls"));
  expect("a row gives when the turn began, the calls answered, p50, p95, its interval and the max, each time to a tenth, then the calls, p50 and p95 with eight in flight, the calls a second, the failures and the load before", text.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | +41 s | 300 | 40.0 | 99.9 | 94.9 to 106.9 | 119.9 | 300 | 200.0 | 300.0 | 41.5 | 0 | 0.1 0.4 0.3 |") && text.includes("| Round | Shape | Began | One at a time: calls | p50 | p95 | p95's interval | max | 8 at a time: calls | p50 | p95 | a second | Failed | Load before |"));
  expect("the report is headed for what it is, on a runner or off one, and says what was timed: the rounds, the warming calls, the calls, and how many were in flight", text.startsWith("### The n8n round trip (SMD-5545)\n") && text.includes("- Timed at 2026-12-19T00:00:00.000Z: 2 round(s), each shape warmed with 30 calls, then 300 one at a time, then 300 with 8 in flight."));
  expect("the report says the run, the machine as the caller saw it with its CPU and its load at each end, n8n's start, when it was healthy, the wait asked for and the brain's thoughts", text.includes("- The run: https://example.test/runs/1 (attempt 1).") && text.includes("- The machine, as the caller's container saw it: 4 CPUs (A Test CPU), 15.6 GiB; load average 0.5 0.4 0.3 at the start, 1.5 1.0 0.6 at the end.") && text.includes("- n8n: its container started 180 s before the timing began; it was first seen healthy 150 s before the timing began; the wait asked for after healthy was 120 s.") && text.includes("- The brain: 50 thoughts as the timing began."));
  expect("the report says what the one-at-a-time p95 and its interval are, and of the p95 in flight only that it has none, by the ranks of this run's own count of calls, and what the interval does not say", text.includes("The one-at-a-time p95 is by nearest rank over a turn's one-at-a-time calls, each made when the last had ended. Its interval is from the calls' ranks (ranks 277 to 293 of 300 sorted). It allows only for which calls were drawn, as if each were independent of the last, which they are not. It says nothing of another turn, another run or another runner. The p95 with 8 in flight is by nearest rank too, over calls made 8 at a time, and is given no interval.") && !text.includes("A p95 is by nearest rank") && report({ ...crafted, calls: 20 }).includes("(from rank 17 of 20 sorted, with too few calls to bound it above)") && report({ ...crafted, calls: 600 }).includes("(ranks 559 to 581 of 600 sorted)"));
  expect("the report says that what is timed stands in for part of the bar's path, and which way a figure can be read", text.includes("What is timed stands in for part of the path the bar is set for: no run is opened or closed and nothing is admitted. That path has more to do, so a figure over the bar here is taken as over it there; a figure under it here does not show that path under it."));
  expect("the report says what its columns count, the failures' column and when a turn began among them", text.includes("\"Began\" is when its first warming call was made, in seconds after the timing began.") && text.includes("\"Failed\" counts a turn's failed calls, the warming ones too, which no other column counts.") && text.includes("after the first turn it holds this kit's own earlier calls."));
  const bare = report({ ...crafted, run: null, thoughts: null, n8nStarted: null, n8nHealthy: null, secondsSinceN8nStarted: null, secondsSinceN8nHealthy: null, settleAsked: null });
  expect("what a run was not given, the report says was not given, and leaves the rest out", bare.includes("its count of thoughts was not read") && bare.includes("- n8n: nothing was given of its start.") && !bare.includes("The run:") && !bare.includes("healthy"));
  expect("each of n8n's three facts stands by itself: a start with no healthy moment, healthy with no start given, and a wait alone", report({ ...crafted, n8nHealthy: null, secondsSinceN8nHealthy: null }).includes("- n8n: its container started 180 s before the timing began; the wait asked for after healthy was 120 s.") && report({ ...crafted, n8nStarted: null, secondsSinceN8nStarted: null }).includes("- n8n: it was first seen healthy 150 s before the timing began; the wait asked for after healthy was 120 s.") && report({ ...crafted, n8nStarted: null, n8nHealthy: null }).includes("- n8n: the wait asked for after healthy was 120 s."));
  expect("a wait of 0 and a brain of 0 thoughts are said, not left out", report({ ...crafted, settleAsked: 0, thoughts: 0 }).includes("the wait asked for after healthy was 0 s.") && report({ ...crafted, settleAsked: 0, thoughts: 0 }).includes("- The brain: 0 thoughts as the timing began."));
  expect("the report puts each turn's one-at-a-time p95 beside the bar, which a p95 of 100.0 is at and not over, with the stand-in said inside the line", lineOf(text, "one") === `${ONE}the whole call's p95 60.0 (55.0 to 67.0), 60.0 (55.0 to 67.0) ms over 2 turn(s). At or under the 100 ms bar in 2; the whole interval at or under it in 2, wholly over it in 0, across it in 0.${CAVEAT}` && lineOf(text, "two") === `${TWO}the whole call's p95 99.9 (94.9 to 106.9), 100.0 (95.0 to 107.0) ms over 2 turn(s). At or under the 100 ms bar in 2; the whole interval at or under it in 0, wholly over it in 0, across it in 2.${CAVEAT}`);
  expect("a p95 of 100.1 is over the bar", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: sum(100.1, { p95Low: 90, p95High: 120 }) }))), "two") === `${TWO}the whole call's p95 100.1 (90.0 to 120.0), 100.1 (90.0 to 120.0) ms over 2 turn(s). At or under the 100 ms bar in 0; the whole interval at or under it in 0, wholly over it in 0, across it in 2.${CAVEAT}`);
  expect("an interval that ends on the bar is wholly at or under it; one that begins on it is across it; one that begins a tenth over is wholly over", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: 100 }) : sum(105, { p95Low: 100, p95High: 110 }) }))), "two").endsWith(`At or under the 100 ms bar in 1; the whole interval at or under it in 1, wholly over it in 0, across it in 1.${CAVEAT}`) && lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: 100.1 }) : sum(105, { p95Low: 100.1, p95High: 110 }) }))), "two").endsWith(`At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 1, across it in 1.${CAVEAT}`));
  expect("an interval whose upper end the calls were too few to bound is across the bar unless it begins over it", lineOf(report(withTwo((x) => ({ ...x, oneAtATime: x.round === 1 ? sum(90, { p95Low: 80, p95High: null }) : sum(120, { p95Low: 100.1, p95High: null }) }))), "two") === `${TWO}the whole call's p95 90.0 (80.0 to over the largest), 120.0 (100.1 to over the largest) ms over 2 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 1, across it in 1.${CAVEAT}`);
  expect("the report is its heading, five facts, the table's two head lines and a row a turn, three paragraphs and a line that n8n's log was not read, and a line beside the bar for each n8n shape and no other", text.split("\n").filter((l) => l !== "").length === 22 && text.split("\n").filter((l) => l.startsWith("- **A workflow with ")).length === 2 && text.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- **")).length === 5);
  expect("no figure pools the turns, and nothing is said of how they compare", !text.includes("pooled") && !text.includes("overlap") && !text.includes("600 calls"));
  const three: Timings = { ...crafted, rounds: 3, timings: [...crafted.timings, ...crafted.timings.filter((x) => x.round === 1).map((x) => ({ ...x, round: 3 }))] };
  const oneRound = report({ ...crafted, rounds: 1, timings: crafted.timings.filter((x) => x.round === 1) });
  expect("one round is one turn a shape and three rounds are three", lineOf(oneRound, "two") === `${TWO}the whole call's p95 99.9 (94.9 to 106.9) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1.${CAVEAT}` && lineOf(report(three), "two").includes("ms over 3 turn(s). At or under the 100 ms bar in 3;"));
  expect("with no failed call the report has no line about failures", !text.includes("failed, so") && !text.includes("no timing") && !text.includes("this run is red"));
  // A run with failed calls, as JSON gives it back: a p95 that was not a number is null. In round 1 none of
  // `two`'s one-at-a-time calls answered; in round 2 some did.
  const sad = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(NaN, { n: 0, p50: NaN, p95Low: NaN, p95High: null, max: NaN, failed: 300, samples: [] }) } : { ...x, warmFailed: 2, oneAtATime: sum(12, { n: 10, failed: 290 }), atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 5 }) }))));
  expect("a turn whose one-at-a-time calls all failed, or some of each kind did, is no timing: its row keeps the calls answered and the failures and marks the rest", sad.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | +41 s | 0 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 300 | 0.1 0.4 0.3 |") && sad.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | +248 s | 10 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 297 | 0.2 0.4 0.3 |") && lineOf(sad, "two") === `${TWO}no turn of 2 was a timing.`);
  expect("a run with a failed call opens by saying how many, the warming ones among them, and that it is red and counted for neither shape", sad.startsWith("### The n8n round trip (SMD-5545)\n\n**597 call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below.\n\n- The run: "));
  expect("the other shape's turns are still shown for what they are", lineOf(sad, "one") === lineOf(text, "one"));
  // One turn of a shape good and one failed: the good one alone is listed and counted.
  const mixed = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(12, { n: 10, p95Low: 5, p95High: 20, failed: 290 }) } : { ...x, oneAtATime: sum(120, { p95Low: 110, p95High: 130 }) }))));
  expect("a shape with one failed turn and one good turn lists and counts the good one alone, and says one is left out", lineOf(mixed, "two") === `${TWO}the whole call's p95 120.0 (110.0 to 130.0) ms over 1 turn(s). At or under the 100 ms bar in 0; the whole interval at or under it in 0, wholly over it in 1, across it in 0. 1 more turn(s) had a failed call or no p95 and is not counted.${CAVEAT}`);
  // Only the warming calls failed, or only the calls in flight together: the turn's figures stand in the JSON,
  // and it is still no timing.
  const warmOnly = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, warmFailed: 3 } : x))));
  const flightOnly = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 1 }) } : x))));
  const lone = `${TWO}the whole call's p95 99.9 (94.9 to 106.9) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 1 more turn(s) had a failed call or no p95 and is not counted.${CAVEAT}`;
  expect("a turn whose warming calls alone failed is no timing, and so is one whose calls in flight together alone failed", warmOnly.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | +248 s | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 3 | 0.2 0.4 0.3 |") && lineOf(warmOnly, "two") === lone && warmOnly.includes("**3 call(s) failed, so this run is red") && flightOnly.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | +248 s | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 1 | 0.2 0.4 0.3 |") && lineOf(flightOnly, "two") === lone && flightOnly.includes("**1 call(s) failed, so this run is red"));
  const oneLost = report(asRead(withTwo((x) => (x.round === 2 ? { ...x, oneAtATime: sum(100, { n: 299, failed: 1 }) } : x))));
  expect("one failed call of a turn's one-at-a-time calls is enough: the turn is no timing", lineOf(oneLost, "two") === lone && oneLost.includes("| 2 | caller → hop → n8n: trigger → two brain calls → answer | +248 s | 299 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 1 | 0.2 0.4 0.3 |"));
  const coreLost = report(asRead({ ...crafted, timings: crafted.timings.map((x) => (x.shape === "core" && x.round === 1 ? { ...x, atATime: sum(300, { p50: 200, perSecond: 41.5, failed: 2 }) } : x)) }));
  expect("a run is red for a failed call of a shape that reaches no n8n too: it opens by saying so, and the n8n shapes' lines are as they were", coreLost.startsWith("### The n8n round trip (SMD-5545)\n\n**2 call(s) failed, so this run is red: count it for neither shape.**") && coreLost.includes("| 1 | caller → REST core | +83 s | 300 | no timing | no timing | no timing | no timing | 300 | no timing | no timing | no timing | 2 | 0.1 0.4 0.3 |") && lineOf(coreLost, "one") === lineOf(text, "one") && lineOf(coreLost, "two") === lineOf(text, "two"));
  const empty = report(asRead(withTwo((x) => ({ ...x, oneAtATime: sum(NaN, { n: 0, samples: [] }) }))));
  expect("a batch with no p95 is no timing even with no failed call, and the run is not thereby red", lineOf(empty, "two") === `${TWO}no turn of 2 was a timing.` && !empty.includes("call(s) failed") && empty.includes("| 0 | no timing | no timing | no timing | no timing |"));
  const noP95 = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(NaN, { n: 0, samples: [] }) } : x))));
  expect("a turn with no p95 and no failed call is left out beside a good turn, and said", lineOf(noP95, "two") === `${TWO}the whole call's p95 100.0 (95.0 to 107.0) ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 1 more turn(s) had a failed call or no p95 and is not counted.${CAVEAT}` && !noP95.includes("call(s) failed"));
  const twoLeft = report(asRead(withTwo((x) => (x.round === 3 ? x : { ...x, warmFailed: 1 }), three)));
  expect("two turns left out are said in the plural", lineOf(twoLeft, "two").endsWith(`ms over 1 turn(s). At or under the 100 ms bar in 1; the whole interval at or under it in 0, wholly over it in 0, across it in 1. 2 more turn(s) had a failed call or no p95 and are not counted.${CAVEAT}`));
  // A file from before the samples, the interval and the newer facts were kept.
  const old = asRead(crafted) as any;
  for (const x of old.timings) { delete x.began; for (const s of [x.oneAtATime, x.atATime]) { delete s.samples; delete s.p95Low; delete s.p95High; } }
  delete old.runner.cpuModel; delete old.settleAsked; delete old.run; delete old.n8nHealthy; delete old.secondsSinceN8nHealthy;
  const aged = report(old as Timings);
  expect("an older file is read without a word it does not bear: no time a turn began, no interval given or counted, no undefined", aged.includes("| not given | 300 | 40.0 | 99.9 | not given | 119.9 |") && lineOf(aged, "two") === `${TWO}the whole call's p95 99.9 (not given), 100.0 (not given) ms over 2 turn(s). At or under the 100 ms bar in 2.${CAVEAT}` && !aged.includes("undefined") && !aged.includes("over the largest") && !aged.includes("whole interval") && aged.includes("4 CPUs (model not given)") && !aged.includes("the wait asked for"));

  // A batch's own clock, a turn's early end and a turn's own time (SMD-5639).
  const firstCallAt: number[] = [];
  const timedFrom = Date.now();
  const clocked = await batch(async () => { firstCallAt.push(Date.now()); await pause(3); return { status: 200, text: LIST_OF_NONE }; }, 3, 1);
  expect("a batch keeps its own clock: read before its first call and after its last, on the clock n8n stamps by", typeof clocked.from === "number" && typeof clocked.to === "number" && clocked.from >= timedFrom && clocked.from <= firstCallAt[0] && clocked.to >= firstCallAt[2] + 2 && clocked.to - clocked.from >= 6 && clocked.to <= Date.now());
  const lastEnds: number[] = [];
  let laneCall = 0;
  const inFlightClock = await batch(async () => { await pause(laneCall++ === 0 ? 2 : 12); lastEnds.push(Date.now()); return { status: 200, text: LIST_OF_NONE }; }, 4, 2);
  expect("with calls in flight a batch's clock ends after the last of them has, not when one of the two in flight has no more to make", lastEnds.length === 4 && typeof inFlightClock.to === "number" && inFlightClock.to >= Math.max(...lastEnds) && inFlightClock.from! <= Math.min(...lastEnds));
  const down: Call = async () => ({ status: 503, text: "down" });
  const up: Call = async () => ({ status: 200, text: LIST_OF_NONE });
  let made = 0;
  const counted = (call: Call): Call => async () => { made++; return call(); };
  let loadReadAt = -1;
  const dead = await timeShape(counted(down), { warm: 3, calls: 5, atATime: 2 }, () => { loadReadAt = made; });
  expect("a turn whose warming calls all failed ends there: no timed call is made, the load is still read, and its batches are empty with no failure of their own", made === 3 && loadReadAt === 3 && dead.endedEarly && dead.warm.failed === 3 && dead.oneAtATime.n === 0 && dead.oneAtATime.failed === 0 && dead.atATime.n === 0 && dead.atATime.failed === 0 && Number.isNaN(dead.oneAtATime.p95) && dead.oneAtATime.samples.length === 0);
  made = 0;
  const limping = await timeShape(counted(async () => (made === 2 ? up() : down())), { warm: 3, calls: 2, atATime: 2 });
  const unwarmed = await timeShape(counted(down), { warm: 0, calls: 2, atATime: 1 });
  expect("one warming call answered is enough for the turn to go on, and a turn asked for no warming calls is timed whatever answers", !limping.endedEarly && limping.warm.failed === 2 && limping.oneAtATime.failed === 2 && limping.atATime.failed === 2 && !unwarmed.endedEarly && unwarmed.oneAtATime.failed === 2 && unwarmed.atATime.failed === 2 && made === 7 + 4);
  made = 0;
  const oneWarming = await timeShape(counted(down), { warm: 1, calls: 2, atATime: 1 });
  expect("a turn asked for one warming call, which fails, ends there too", oneWarming.endedEarly && made === 1);
  const earlySaid: string[] = [];
  let tick = 0, coreCalls = 0, dialledSoFar = 0;
  const tallied = (call: Call): Call => async () => { dialledSoFar++; return call(); };
  const early = await runRounds({ one: tallied(up), two: tallied(up), core: tallied(async () => { coreCalls++; return down(); }), "hop-core": tallied(up) }, { rounds: 1, warm: 2, calls: 3, atATime: 3 }, () => "", (line) => earlySaid.push(line), () => `t${++tick} after ${dialledSoFar}`);
  expect("each turn has the time its warming began, read once a turn and before its first call: after no call, then after each earlier turn's eight, or the two of a turn that ended early", early.map((x) => x.began).join() === "t1 after 0,t2 after 8,t3 after 16,t4 after 18" && tick === 4);
  const byTheMachine = await runRounds({ one: up, two: up, core: up, "hop-core": up }, { rounds: 1, warm: 0, calls: 1, atATime: 1 }, () => "", () => {});
  expect("with no clock given, a turn's time is the machine's own, written as a time that reads back", byTheMachine.length === 4 && byTheMachine.every((x) => typeof x.began === "string" && x.began.endsWith("Z") && Math.abs(Date.parse(x.began) - Date.now()) < 60_000));
  expect("a turn that ended early is marked, said for what it is with its first failure, and is the run's only failed calls; no other turn is marked", early[2].shape === "core" && early[2].endedEarly === true && coreCalls === 2 && early.filter((x) => "endedEarly" in x).length === 1 && earlySaid[2] === "round 1 core: ended after its warming calls, all 2 of which failed, its timed calls not made — first failure: HTTP 503: down" && earlySaid[1].startsWith("round 1 two: one at a time p50 ") && failuresIn(early) === 2);

  // n8n's event log, crafted in the form n8n 2.40.6 writes: here four lines for a workflow run that ended (the
  // audit line before its start, its start, a node's start and its end), and its neighbours.
  const T0 = Date.parse("2026-12-19T00:00:00.000Z");
  const WF_IDS = { one: "wfOne000000000001", two: "wfTwo000000000002" };
  const stampOf = (at: number) => new Date(T0 + at).toISOString().replace("Z", "+00:00");
  const event = (eventName: string, at: number, payload: Record<string, unknown>) => JSON.stringify({ __type: "$$EventMessageWorkflow", id: "0d5f", ts: stampOf(at), eventName, message: eventName, payload });
  const of = (stem: "one" | "two", executionId: string | number) => ({ executionId, workflowId: WF_IDS[stem], workflowName: WORKFLOWS[stem].name });
  const runLines = (stem: "one" | "two", id: string | number, at: number, took: number | null, end = "success") => [
    event("n8n.audit.workflow.executed", at - 3, { ...of(stem, id), source: "webhook", secret: "sk-planted-in-a-payload" }),
    event("n8n.workflow.started", at, { ...of(stem, id), isManual: false, mode: "webhook" }),
    event("n8n.node.started", at + 1, { ...of(stem, id), nodeName: "List 1 sk-planted-in-a-node", nodeType: "n8n-nodes-base.httpRequest" }),
    ...(took === null ? [] : [event(`n8n.workflow.${end}`, at + took, { ...of(stem, id), success: end === "success" })]),
  ];
  const confirmLine = JSON.stringify({ __type: "$$EventMessageConfirm", confirm: "0d5f", ts: stampOf(-500), source: { id: "sk-planted-in-a-confirm" } });
  const windowLines = [
    confirmLine,
    ...runLines("one", 1, 999, 8), ...runLines("one", 2, 1000, 9), ...runLines("one", 3, 1300, 12), ...runLines("two", 4, 1500, 77),
    ...runLines("one", 5, 1600, 10), ...runLines("one", 6, 2000, 40), ...runLines("one", 7, 2001, 8),
    ...runLines("one", "10", 3500, 7), ...runLines("one", "9", 3500, 5), ...runLines("one", "8", 3600, 6),
  ];
  // As `cat` gives a rotated log: a later file before an earlier one, cut inside run 3, so its end comes before its
  // start in the text; with lines that are no event between.
  const logged = readEventLog([...windowLines.slice(11), "not an event { sk-planted-in-a-bad-line", "", '{"eventName":"n8n.workflow.started","payload":{"executionId":"77"}}', "null", '{"ts":"yesterday","eventName":"n8n.workflow.started","payload":{"executionId":"78"}}', event("n8n.workflow.started", 10, { workflowName: WORKFLOWS.one.name }), ...windowLines.slice(0, 11)].join("\n") + "\n");
  const byIdOrder = (log: EventLog) => JSON.stringify([...log.runs].sort((a, b) => Number(a.id) - Number(b.id)));
  const run2 = logged.runs.find((r) => r.id === "2"), run3 = logged.runs.find((r) => r.id === "3"), run4 = logged.runs.find((r) => r.id === "4");
  expect("the event log is read a line an event: a workflow run's start is its started event and not the audit line before it, its end its end event", logged.runs.length === 10 && run2?.started === T0 + 1000 && run2.ended === T0 + 1009 && run2.end === "success" && run2.workflows.join() === "Round trip: one brain call" && run2.workflowIds.join() === WF_IDS.one && run4?.workflows.join() === "Round trip: two brain calls" && run4.ended === T0 + 1577);
  expect("the order its files come in changes nothing: a run whose end comes before its start in the text is read whole, and the runs are the same as from the log in its own order", run3?.started === T0 + 1300 && run3.ended === T0 + 1312 && run3.end === "success" && byIdOrder(logged) === byIdOrder(readEventLog(windowLines.join("\n"))) && byIdOrder(logged) === byIdOrder(readEventLog([...windowLines].reverse().join("\n"))));
  expect("a line that is no JSON, or has no time, or starts a workflow run and names no execution, is counted and not read; a blank line is not a line; the log's first stamp is its earliest line's, a confirm's too, and its last its latest", logged.lines === windowLines.length + 5 && logged.unread === 5 && logged.first === T0 - 500 && logged.last === T0 + 3606 && !logged.runs.some((r) => r.id === "77" || r.id === "78"));
  expect("nothing of the log is kept but ids, the workflows' names and times: no payload's other value, no node's name, no unread line", !JSON.stringify(logged).includes("sk-planted") && Object.keys(run2 ?? {}).sort().join() === "end,ended,id,odd,started,workflowIds,workflows" && logged.runs.every((r) => !r.odd));
  const kindLines = [
    ...runLines("one", 1, 0, 5, "failed"), ...runLines("one", 2, 10, 5, "crashed"), ...runLines("one", 3, 20, 5, "cancelled"), ...runLines("one", 4, 30, null), event("n8n.workflow.custom.note", 31, of("one", 4)),
    ...runLines("one", 5, 40, 5), event("n8n.workflow.failed", 99, of("one", 5)), event("n8n.workflow.started", 98, of("one", 5)),
    event("n8n.workflow.success", 50, { workflowName: "no execution" }), event("n8n.workflow.started", 51, { executionId: "" }),
    event("my.n8n.workflow.success", 35, of("one", 4)), event("n8n.workflow.successful", 36, of("one", 4)), event("n8n-workflow.success", 37, of("one", 4)), event("n8n.workflowXsuccess", 38, of("one", 4)), event("N8N.WORKFLOW.SUCCESS", 39, of("one", 4)),
    ...runLines("one", 6, 60, null), event("n8n.workflow.success", 66, of("one", "6")),
  ];
  const kinds = readEventLog(kindLines.join("\n"));
  const endings = (log: EventLog) => [...log.runs].sort((a, b) => Number(a.id) - Number(b.id)).map((r) => `${r.id} ${r.end} ${r.ended === null ? "none" : r.ended - T0}`).join();
  expect("a workflow run's end is said for what it was and a run with no end event has none; an event whose name only holds, begins or resembles a workflow event's is none; an id given as a number and as text is one run; and a start or end that names no execution is counted unread", endings(kinds) === "1 failed 5,2 crashed 15,3 cancelled 25,4 null none,5 success 45,6 success 66" && kinds.runs.length === 6 && kinds.unread === 2);
  expect("a run the log gives two starts or two ends is marked odd and no other run is, whichever order the text has them in", kinds.runs.filter((r) => r.odd).map((r) => r.id).join() === "5" && readEventLog([...kindLines].reverse().join("\n")).runs.filter((r) => r.odd).map((r) => r.id).join() === "5");
  expect("of two starts or two ends the earlier of each is the one kept, with its own kind, whichever comes first in the text", kinds.runs.find((r) => r.id === "5")?.started === T0 + 40 && endings(readEventLog([...kindLines].reverse().join("\n"))) === endings(kinds) && readEventLog([...kindLines].reverse().join("\n")).runs.find((r) => r.id === "5")?.started === T0 + 40 && readEventLog([event("n8n.workflow.started", 98, of("one", 5)), event("n8n.workflow.started", 40, of("one", 5))].join("\n")).runs[0].started === T0 + 40);
  // Fields of every other kind where text is looked for: none may throw, and none may be turned to text and kept.
  const odd = [
    JSON.stringify({ ts: stampOf(1), eventName: { toString: null }, payload: of("one", 1) }),
    JSON.stringify({ ts: stampOf(2), eventName: ["n8n.workflow.started"], payload: of("one", 2) }),
    JSON.stringify({ ts: stampOf(3), eventName: "n8n.workflow.started", payload: { executionId: { sk: "sk-planted-in-an-id" }, workflowName: "x" } }),
    JSON.stringify({ ts: stampOf(4), eventName: "n8n.workflow.started", payload: { executionId: 7, workflowName: { sk: "sk-planted-in-a-name" }, workflowId: ["sk-planted-in-a-workflow-id"] } }),
    JSON.stringify({ ts: stampOf(5), eventName: "n8n.workflow.started", payload: "sk-planted-as-a-payload" }),
    JSON.stringify({ ts: stampOf(6), eventName: "n8n.workflow.started", payload: null }),
    JSON.stringify({ ts: { sk: "sk-planted-in-a-stamp" }, eventName: "n8n.workflow.started", payload: of("one", 8) }),
    '{"ts":"' + stampOf(7) + '","eventName":"n8n.workflow.started","payload":{"executionId":9,"workflowName":{"toString":null,"valueOf":null},"__proto__":{"executionId":10}}}',
    "[1,2,3]", "7", '"text"', "true",
    JSON.stringify({ ts: stampOf(8), eventName: "n8n.workflow.started", payload: { executionId: true, workflowName: true } }),
    JSON.stringify({ ts: stampOf(9), eventName: "n8n.workflow.success" }),
  ];
  // A reading that throws is a failed row here, not a self-check that stops.
  const oddLog = (() => { try { return readEventLog(odd.join("\n")); } catch { return { lines: -1, unread: -1, first: null, last: null, runs: [] } as EventLog; } })();
  expect("a field that is neither text nor a number is not read and not kept, be it an object, a list, a boolean, nothing or no payload at all, and no line stops the reading", oddLog.lines === 14 && oddLog.unread === 10 && oddLog.runs.map((r) => `${r.id}:${r.workflows.join()}:${r.workflowIds.join()}`).join() === "7::,9::" && !JSON.stringify(oddLog).includes("sk-planted") && oddLog.first === T0 + 1);
  expect("each workflow carries its own name, the one its runs are found by, and the two names differ", workflow("one").name === WORKFLOWS.one.name && workflow("two").name === WORKFLOWS.two.name && new Set<string>(Object.values(WORKFLOWS).map((w) => w.name)).size === 2);

  // Any order of a log's lines reads the same. Every oddity above in one log, with five lines more (a second name
  // for run 3, two ends of two kinds on one stamp, a run named by its end alone), in forty orders drawn by a fixed
  // sequence: the runs as kept, their odd marks, the two counts and the log's earliest and latest stamps are each
  // time those of the lines as listed.
  const everyLine = [...windowLines, ...kindLines, ...odd, event("n8n.workflow.started", 1250, { executionId: 3, workflowName: WORKFLOWS.two.name }), event("n8n.workflow.success", 7000, of("one", 70)), event("n8n.workflow.failed", 7000, of("one", 70)), event("n8n.workflow.started", 4000, { executionId: 50 }), event("n8n.workflow.success", 4005, of("two", 50))];
  let seed = 5639;
  const shuffled = () => { const lines = [...everyLine]; for (let i = lines.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) % 2147483648; const j = seed % (i + 1); [lines[i], lines[j]] = [lines[j], lines[i]]; } return lines; };
  const asKept = (log: EventLog) => JSON.stringify({ lines: log.lines, unread: log.unread, first: log.first, last: log.last, runs: [...log.runs].sort((a, b) => (a.id < b.id ? -1 : 1)) });
  const inOrder = asKept(readEventLog(everyLine.join("\n")));
  const orders = Array.from({ length: 40 }, () => shuffled());
  expect("what is read of a log does not turn on the order of its lines: forty orders of one log that holds every oddity here give the same runs, the same odd marks and the same counts, and its odd runs are the nine it was given", orders.every((lines) => asKept(readEventLog(lines.join("\n"))) === inOrder) && new Set(orders.map((lines) => lines.join("\n"))).size === 40 && readEventLog(everyLine.join("\n")).runs.filter((r) => r.odd).map((r) => r.id).sort().join() === "1,2,3,4,5,6,7,70,9");
  // A batch's clock runs from its `from` to just before its `to`: here from +1000 to just before +2001.
  const windowed = (o: Partial<Summary>): Summary => ({ ...summarise([1], 1, []), n: 4, from: T0 + 1000, to: T0 + 2001, ...o });
  const why = (w: WorkflowRuns) => ("notRead" in w ? w.notRead : "read");
  // A reading that throws is a failed row here, not a self-check that stops.
  const tryWhy = (make: () => WorkflowRuns) => { try { return why(make()); } catch { return "the reading threw"; } };
  // A count that does not match, as it is said: the count, then the times the log's lines run between (as
  // milliseconds after the fixtures' first moment here), then the clock's own two ends.
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const short = (found: number, n: number, first: number, last: number, from = 1000, to = 2001) => `${found} workflow run(s) started inside the batch's clock, for ${n} call(s); the log's lines run from ${at(first)} to ${at(last)}, and the batch's clock from ${at(from)} to ${at(to)}`;
  const inWindow = workflowRunsOf(logged, WORKFLOWS.one.name, windowed({}));
  expect("a batch's workflow runs are its workflow's that started inside its clock, on its first millisecond and on the last before its end: neither the run a millisecond before the clock, the one on the clock's end, nor another workflow's", !("notRead" in inWindow) && inWindow.n === 4 && inWindow.samples.join() === "9,12,10,40" && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ to: T0 + 2000 }))).startsWith("3 workflow run(s) started inside the batch's clock, for 4 call(s); ") && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 5, from: T0 + 999 }))) === "read" && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 5, to: T0 + 2002 }))) === "read");
  expect("their p50, p95 and longest are by nearest rank over n8n's whole milliseconds, with each run's time kept in the order they started and not their ids', a tie by the execution's number", !("notRead" in inWindow) && inWindow.p50 === 10 && inWindow.p95 === 40 && inWindow.max === 40 && JSON.stringify(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 3, from: T0 + 3000, to: T0 + 4000 }))) === '{"n":3,"p50":6,"p95":7,"max":7,"samples":[5,7,6]}');
  const twenty = workflowRunsOf(readEventLog(Array.from({ length: 20 }, (_, k) => runLines("two", k + 1, 1000 + k * 40, 20 - k)).flat().join("\n")), WORKFLOWS.two.name, windowed({ n: 20 }));
  expect("of twenty workflow runs p50 is the tenth, p95 the nineteenth and the longest the twentieth", JSON.stringify({ ...twenty, samples: [] }) === '{"n":20,"p50":10,"p95":19,"max":20,"samples":[]}' && !("notRead" in twenty) && twenty.samples[0] === 20 && twenty.samples[19] === 1);
  expect("a batch is not read, and why is said, when its runs are not as many as its calls, when it had a failed call, when the timings hold no clock for it, and when it had no call", why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 5 }))) === short(4, 5, -500, 3606) && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 3 }))) === short(4, 3, -500, 3606) && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ failed: 1 }))) === "the batch had a failed call" && tryWhy(() => workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ from: undefined }))) === "the timings hold no clock for the batch" && tryWhy(() => workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ to: undefined }))) === "the timings hold no clock for the batch" && why(workflowRunsOf(logged, WORKFLOWS.one.name, windowed({ n: 0, from: T0 + 5000, to: T0 + 6000 }))) === "the batch had no call");
  const NO_LINE = "n8n's event log had no line: it was not there, or could not be read from n8n's container";
  expect("a log with no line at all is said to be that; a log of lines that are no event, or of other events alone, is a count that does not match", why(workflowRunsOf(readEventLog(""), WORKFLOWS.one.name, windowed({}))) === NO_LINE && why(workflowRunsOf(readEventLog("\n\n"), WORKFLOWS.one.name, windowed({}))) === NO_LINE && why(workflowRunsOf(readEventLog(confirmLine), WORKFLOWS.one.name, windowed({}))) === short(0, 4, -500, -500) && why(workflowRunsOf(readEventLog("junk\nmore junk"), WORKFLOWS.one.name, windowed({}))) === `0 workflow run(s) started inside the batch's clock, for 4 call(s); no line of the log has a time, and the batch's clock from ${at(1000)} to ${at(2001)}`);
  expect("of several reasons the first is said: a failed call before a missing clock, a missing clock before an empty log, an odd run before a second workflow under the name, and a run that failed before one stamped backwards", why(workflowRunsOf(readEventLog([...runLines("one", 1, 1200, 9), event("n8n.workflow.started", 1250, of("one", 1)), event("n8n.workflow.started", 1300, { executionId: 2, workflowId: "another", workflowName: WORKFLOWS.one.name }), event("n8n.workflow.success", 1310, { executionId: 2, workflowId: "another", workflowName: WORKFLOWS.one.name })].join("\n")), WORKFLOWS.one.name, windowed({ n: 2 }))) === "a workflow run of the batch has two starts, two ends, two names or two workflow ids in the log" && why(workflowRunsOf(readEventLog([...runLines("one", 1, 1200, 9, "failed"), ...runLines("one", 2, 1300, -10)].join("\n")), WORKFLOWS.one.name, windowed({ n: 2 }))) === "1 of the batch's workflow runs did not end in success by the log" && why(workflowRunsOf(readEventLog(""), WORKFLOWS.one.name, windowed({ failed: 1, from: undefined }))) === "the batch had a failed call" && why(workflowRunsOf(readEventLog(""), WORKFLOWS.one.name, windowed({ from: undefined }))) === "the timings hold no clock for the batch");
  const rotated = readEventLog([...runLines("one", 5, 1600, 10), ...runLines("one", 6, 2000, 40)].join("\n"));
  expect("a count that does not match is said with the times the log's lines run between and the clock's own two ends, a count too long as one too short, and no cause is made out for it", why(workflowRunsOf(rotated, WORKFLOWS.one.name, windowed({}))) === "2 workflow run(s) started inside the batch's clock, for 4 call(s); the log's lines run from 2026-12-19T00:00:01.597Z to 2026-12-19T00:00:02.040Z, and the batch's clock from 2026-12-19T00:00:01.000Z to 2026-12-19T00:00:02.001Z" && why(workflowRunsOf(rotated, WORKFLOWS.one.name, windowed({ n: 1 }))) === short(2, 1, 1597, 2040) && why(workflowRunsOf(rotated, WORKFLOWS.one.name, windowed({ n: 3, from: T0 + 500, to: T0 + 9000 }))) === short(2, 3, 1597, 2040, 500, 9000) && rotated.first === T0 + 1597 && rotated.last === T0 + 2040 && !/gone|cut short|too soon|may /.test(why(workflowRunsOf(rotated, WORKFLOWS.one.name, windowed({})))));
  const unendedLog = readEventLog([...runLines("one", 1, 1000, 9), ...runLines("one", 2, 1300, 9, "failed"), ...runLines("one", 3, 1600, null), ...runLines("one", 4, 1900, 9)].join("\n"));
  const twins = readEventLog([...runLines("one", 1, 1000, 9), event("n8n.workflow.started", 1300, { executionId: 2, workflowId: "another", workflowName: WORKFLOWS.one.name }), event("n8n.workflow.success", 1310, { executionId: 2, workflowId: "another", workflowName: WORKFLOWS.one.name })].join("\n"));
  const backwards = readEventLog([...runLines("one", 1, 1000, 9), ...runLines("one", 2, 1300, -10)].join("\n"));
  const ODD = "a workflow run of the batch has two starts, two ends, two names or two workflow ids in the log";
  const zeroLong = readEventLog([...runLines("one", 1, 1000, 0), ...runLines("one", 2, 1300, -1)].join("\n"));
  const twoStarts = [...runLines("one", 1, 1200, 9), event("n8n.workflow.started", 1500, of("one", 1)), ...runLines("one", 2, 1700, 9)];
  const twoEndsOnOneStamp = [...runLines("one", 1, 1200, 9), event("n8n.workflow.failed", 1209, of("one", 1))];
  const laterEnd = [...runLines("one", 1, 1200, 9), event("n8n.workflow.failed", 1900, of("one", 1))];
  const acrossBatches = readEventLog([...runLines("one", 1, 1200, 9), event("n8n.workflow.started", 3200, of("one", 1)), ...runLines("one", 2, 3300, 9)].join("\n"));
  const bothWays = (lines: string[], batch: Summary) => [lines, [...lines].reverse()].map((l) => why(workflowRunsOf(readEventLog(l.join("\n")), WORKFLOWS.one.name, batch))).join(" | ");
  const twoStartsOnOneStamp = [...runLines("one", 1, 1200, 9), event("n8n.workflow.started", 1200, of("one", 1))];
  const twoSuccesses = [...runLines("one", 1, 1200, 9), event("n8n.workflow.success", 1250, of("one", 1))];
  expect("a batch that holds a run with two starts or two ends is not read, whichever order the text has them in: starts or ends on one stamp too, and two ends of one kind; no figure is made by choosing one", bothWays(twoStartsOnOneStamp, windowed({ n: 1 })) === `${ODD} | ${ODD}` && bothWays(twoSuccesses, windowed({ n: 1 })) === `${ODD} | ${ODD}` && bothWays(twoStarts, windowed({ n: 5 })) === `${ODD} | ${ODD}` && bothWays(twoStarts, windowed({ n: 2 })) === `${ODD} | ${ODD}` && bothWays(twoEndsOnOneStamp, windowed({ n: 1 })) === `${ODD} | ${ODD}` && bothWays(laterEnd, windowed({ n: 1 })) === `${ODD} | ${ODD}` && why(workflowRunsOf(acrossBatches, WORKFLOWS.one.name, windowed({ n: 1 }))) === ODD && why(workflowRunsOf(acrossBatches, WORKFLOWS.one.name, windowed({ n: 2, from: T0 + 3000, to: T0 + 4000 }))).startsWith("1 workflow run(s) started inside the batch's clock, for 2 call(s)"));
  const named = (id: number, at: number, startName: string | undefined, endName: string | undefined) => [event("n8n.workflow.started", at, { executionId: id, workflowId: startName ? WF_IDS.one : undefined, workflowName: startName }), event("n8n.workflow.success", at + 9, { executionId: id, workflowId: endName ? WF_IDS.one : undefined, workflowName: endName })];
  expect("a run's name is taken from whichever of its lines has it, whatever order they come in; a run whose lines carry two names counts for each of them and is read for neither, whichever comes first, beside a whole run too; and so with two workflow ids", bothWays(named(1, 1200, undefined, WORKFLOWS.one.name), windowed({ n: 1 })) === "read | read" && bothWays(named(1, 1200, WORKFLOWS.one.name, undefined), windowed({ n: 1 })) === "read | read" && bothWays(named(1, 1200, WORKFLOWS.one.name, WORKFLOWS.one.name), windowed({ n: 1 })) === "read | read" && bothWays([...runLines("one", 1, 1200, 9), ...named(2, 1400, WORKFLOWS.one.name, undefined)], windowed({ n: 2 })) === "read | read" && bothWays([...runLines("one", 1, 1200, 9), event("n8n.workflow.started", 1400, { executionId: 2, workflowName: WORKFLOWS.one.name }), event("n8n.workflow.success", 1409, { executionId: 2, workflowName: WORKFLOWS.one.name })], windowed({ n: 2 })) === "read | read" && bothWays(named(1, 1200, WORKFLOWS.one.name, WORKFLOWS.two.name), windowed({ n: 1 })) === `${ODD} | ${ODD}` && bothWays(named(1, 1200, WORKFLOWS.two.name, WORKFLOWS.one.name), windowed({ n: 1 })) === `${ODD} | ${ODD}` && bothWays([...runLines("one", 1, 1200, 9), ...named(2, 1400, WORKFLOWS.one.name, WORKFLOWS.two.name)], windowed({ n: 1 })) === `${ODD} | ${ODD}` && why(workflowRunsOf(readEventLog(named(1, 1200, WORKFLOWS.one.name, WORKFLOWS.two.name).join("\n")), WORKFLOWS.two.name, windowed({ n: 1 }))) === ODD && readEventLog([event("n8n.workflow.started", 1200, of("one", 1)), event("n8n.workflow.success", 1209, { executionId: 1, workflowId: "another", workflowName: WORKFLOWS.one.name })].join("\n")).runs[0].odd && !readEventLog([event("n8n.workflow.started", 1200, of("one", 1)), event("n8n.workflow.success", 1209, of("one", 1))].join("\n")).runs[0].odd);
  expect("a run of no length is read as one of 0 ms, and a run stamped as ended a millisecond before it started is refused", why(workflowRunsOf(zeroLong, WORKFLOWS.one.name, windowed({ n: 1, to: T0 + 1200 }))) === "read" && JSON.stringify(workflowRunsOf(zeroLong, WORKFLOWS.one.name, windowed({ n: 1, to: T0 + 1200 }))) === '{"n":1,"p50":0,"p95":0,"max":0,"samples":[0]}' && why(workflowRunsOf(zeroLong, WORKFLOWS.one.name, windowed({ n: 2 }))) === "a workflow run of the batch ended before it started by the log's stamps");
  expect("no figure is made from a part of a batch: one run that failed, or two that failed or have no end, leave it not read, and so does a run stamped as ended before it started", why(workflowRunsOf(unendedLog, WORKFLOWS.one.name, windowed({}))) === "2 of the batch's workflow runs did not end in success by the log" && why(workflowRunsOf(unendedLog, WORKFLOWS.one.name, windowed({ n: 5 }))) === short(4, 5, 997, 1909) && why(workflowRunsOf(readEventLog([...runLines("one", 1, 1000, 9), ...runLines("one", 2, 1300, 9, "failed")].join("\n")), WORKFLOWS.one.name, windowed({ n: 2 }))) === "1 of the batch's workflow runs did not end in success by the log" && why(workflowRunsOf(backwards, WORKFLOWS.one.name, windowed({ n: 2 }))) === "a workflow run of the batch ended before it started by the log's stamps" && why(workflowRunsOf(backwards, WORKFLOWS.one.name, windowed({ n: 1, to: T0 + 1200 }))) === "read");
  expect("two workflows under the name that both ran inside a batch's clock leave it not read, whatever its count; one that ran after the clock, or before it, does not", why(workflowRunsOf(twins, WORKFLOWS.one.name, windowed({ n: 2 }))) === "more than one workflow under the name ran inside the batch's clock" && why(workflowRunsOf(twins, WORKFLOWS.one.name, windowed({ n: 1 }))) === "more than one workflow under the name ran inside the batch's clock" && why(workflowRunsOf(twins, WORKFLOWS.one.name, windowed({ n: 1, to: T0 + 1200 }))) === "read" && why(workflowRunsOf(twins, WORKFLOWS.one.name, windowed({ n: 1, from: T0 + 1200 }))) === "read" && why(workflowRunsOf(twins, WORKFLOWS.two.name, windowed({ n: 0 }))) === "the batch had no call");

  // The timings with their workflow runs: twenty calls a batch, each turn ten seconds after the last. A batch's
  // twenty times are all different, so that its p50, its p95 and its longest are three values: for `one` 1 to 20
  // ms (10, 19, 20), for `two` twice that (20, 38, 40), and in flight 30 to 49 ms (39, 48, 49). The runs in
  // flight start in the reverse of their ids' order, as runs in flight may.
  const TIMES = { one: Array.from({ length: 20 }, (_, k) => ((k * 7) % 20) + 1), two: Array.from({ length: 20 }, (_, k) => 2 * (((k * 7) % 20) + 1)) };
  const IN_FLIGHT = Array.from({ length: 20 }, (_, k) => 30 + ((k * 3) % 20));
  const small: Timings = { ...crafted, calls: 20, timings: crafted.timings.map((x, i) => ({ ...x, oneAtATime: { ...x.oneAtATime, n: 20, from: T0 + i * 10_000 + 1000, to: T0 + i * 10_000 + 2000 }, atATime: { ...x.atATime, n: 20, from: T0 + i * 10_000 + 3000, to: T0 + i * 10_000 + 4000 } })) };
  let execution = 0;
  const turnLines = (x: Timing, i: number) => (x.shape === "one" || x.shape === "two" ? [
    ...[100, 500].flatMap((at) => runLines(x.shape as "one" | "two", ++execution, i * 10_000 + at, 50)),
    ...TIMES[x.shape].flatMap((took, k) => runLines(x.shape as "one" | "two", ++execution, i * 10_000 + 1000 + k * 50, took)),
    ...IN_FLIGHT.flatMap((took, k) => runLines(x.shape as "one" | "two", ++execution, i * 10_000 + 3000 + (19 - k) * 10, took)),
  ] : []);
  const smallLines = small.timings.map(turnLines);
  // Beside them: another workflow's run, a line that is no event, and a run of each timed workflow that has only
  // its start or only its end, long after the last turn.
  const beside = [event("n8n.workflow.started", 1500, { executionId: 9001, workflowId: "wfOther", workflowName: "Another workflow" }), event("n8n.workflow.success", 1510, { executionId: 9001, workflowId: "wfOther", workflowName: "Another workflow" }), "not an event", ...runLines("one", 8001, 500_000, null), event("n8n.workflow.success", 500_100, of("two", 8002))];
  const whole = withWorkflowRuns(small, readEventLog([...smallLines.flat(), ...beside].join("\n")));
  const turnOf = (t: Timings, round: number, shape: Shape) => t.timings.find((x) => x.round === round && x.shape === shape)!;
  const flightSeen = [...IN_FLIGHT].reverse();
  expect("each n8n turn gets its two batches' workflow runs, the warming runs in neither, and a turn that reaches no n8n gets none", whole.missing === 0 && JSON.stringify(turnOf(whole.timings, 1, "one").workflowRuns) === JSON.stringify({ oneAtATime: { n: 20, p50: 10, p95: 19, max: 20, samples: TIMES.one }, atATime: { n: 20, p50: 39, p95: 48, max: 49, samples: flightSeen } }) && JSON.stringify(turnOf(whole.timings, 2, "two").workflowRuns?.oneAtATime) === JSON.stringify({ n: 20, p50: 20, p95: 38, max: 40, samples: TIMES.two }) && !("workflowRuns" in turnOf(whole.timings, 1, "core")) && !("workflowRuns" in turnOf(whole.timings, 2, "hop-core")));
  expect("what was read of the log is kept as counts: its lines, the ones not read, and the two workflows' runs, one known by its start or its end alone among them, and no other workflow's", JSON.stringify(whole.timings.eventLog) === '{"lines":679,"unread":1,"workflowRuns":170}' && whole.timings.timings.length === 8 && whole.timings.run === small.run);
  expect("a turn keeps everything else it had: the time it began, its two batches, its load", whole.timings.timings.every((x, i) => x.began === small.timings[i].began && x.loadBefore === small.timings[i].loadBefore && x.oneAtATime === small.timings[i].oneAtATime && x.atATime === small.timings[i].atATime && x.warmFailed === 0) && report(whole.timings).includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | +41 s | 20 | 40.0 | 99.9 |"));
  // Round 2's `two` is the seventh turn timed: its second one-at-a-time run's lines are taken out.
  const gap = smallLines.map((lines, i) => (i === 6 ? [...lines.slice(0, 12), ...lines.slice(16)] : lines)).flat().join("\n");
  const holed = withWorkflowRuns(small, readEventLog(gap));
  const holedRed = withWorkflowRuns(withTwo((x) => (x.round === 2 ? { ...x, warmFailed: 1 } : x), small), readEventLog(gap));
  const holedNoP95 = withWorkflowRuns(withTwo((x) => (x.round === 2 ? { ...x, oneAtATime: { ...x.oneAtATime, p95: NaN } } : x), small), readEventLog(gap));
  const NINETEEN = "19 workflow run(s) started inside the batch's clock, for 20 call(s)";
  expect("a batch not read is counted missing when its turn was a timing, and not when the turn had a failed call or no p95", holed.missing === 1 && why(turnOf(holed.timings, 2, "two").workflowRuns!.oneAtATime).startsWith(`${NINETEEN}; the log's lines run from `) && why(turnOf(holed.timings, 2, "two").workflowRuns!.atATime) === "read" && holedRed.missing === 0 && why(turnOf(holedRed.timings, 2, "two").workflowRuns!.oneAtATime).startsWith(`${NINETEEN}; the log's lines run from `) && holedNoP95.missing === 0);
  // Round 1's `one` is the first turn timed: the last-made run of its batch in flight is taken out. And round 1's
  // `two`, the second: a run of each of its batches.
  const flightGap = withWorkflowRuns(small, readEventLog(smallLines.map((lines, i) => (i === 0 ? lines.slice(0, -4) : lines)).flat().join("\n")));
  const bothGap = withWorkflowRuns(small, readEventLog(smallLines.map((lines, i) => (i === 1 ? [...lines.slice(0, 12), ...lines.slice(16, -4)] : lines)).flat().join("\n")));
  expect("a batch in flight that was not read is counted missing as a one-at-a-time batch is, and a turn's two batches count two", flightGap.missing === 1 && why(turnOf(flightGap.timings, 1, "one").workflowRuns!.atATime).startsWith(`${NINETEEN}; the log's lines run from `) && why(turnOf(flightGap.timings, 1, "one").workflowRuns!.oneAtATime) === "read" && bothGap.missing === 2);
  expect("beside the bar the workflow runs listed are those of the turns that were timings, as the whole call's are", lineOf(report(holedRed.timings), "two").endsWith("1 more turn(s) had a failed call or no p95 and is not counted. A turn at or under the bar here does not show the built path under it. The workflow run's own p95 in that turn, in ms by n8n's event log: 38."));
  const readText = report(whole.timings);
  expect("with the log read, the report has a row for each n8n turn and no other, the whole call's p50 and p95 beside the workflow run's p50, p95 and longest, each its own figure, one at a time and in flight", readText.includes("| Round | Shape | One at a time, the whole call: p50 | p95 | the workflow run: p50 | p95 | max | 8 at a time, the whole call: p50 | p95 | the workflow run: p50 | p95 | max |") && readText.includes("the workflow run: p50 | p95 | max |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| 1 | `one` | 40.0 | 60.0 | 10 | 19 | 20 | 200.0 | 300.0 | 39 | 48 | 49 |\n") && readText.includes("| 2 | `two` | 40.0 | 100.0 | 20 | 38 | 40 | 200.0 | 300.0 | 39 | 48 | 49 |") && readText.split("\n").filter((l) => /^\| [12] \| `/.test(l)).length === 4 && !readText.includes("was not read") && !readText.includes("were not read"));
  const PARAGRAPH = "A workflow run's time is n8n's own, by its event log: from the event that the workflow started to the event that it ended, in whole milliseconds as n8n stamps them. It is part of the whole call, which the caller times. A batch's workflow runs are the ones that started inside the batch's own clock, which is the caller's and is taken to be n8n's too, the two being containers on one host. They are read only when they are as many as the batch's calls and each ended in success. No figure is set for the workflow run, and this report holds it to none. The event log is no published contract of n8n's: ";
  expect("the report says what a workflow run's time is, whose clock a batch's runs are found by, that no figure is set for it, that the log is no contract of n8n's, and what was read of it", readText.includes(`${PARAGRAPH}it was read as this run's n8n writes it (679 line(s), 1 of them not read; 170 workflow run(s) of the two workflows).`));
  const emptyText = report(withWorkflowRuns(small, readEventLog("")).timings);
  expect("a log of which no line reached the kit is said to be that, and every batch says so; a log of one line that is no event is said to have been read, with its counts", emptyText.includes(`${PARAGRAPH}no line of it reached the kit for this run.`) && !emptyText.includes("it was read as") && emptyText.split("\n").filter((l) => l.endsWith(`the workflow runs were not read: ${NO_LINE}.`)).length === 8 && withWorkflowRuns(small, readEventLog("")).missing === 8 && report(withWorkflowRuns(small, readEventLog("not an event")).timings).includes(`${PARAGRAPH}it was read as this run's n8n writes it (1 line(s), 1 of them not read; 0 workflow run(s) of the two workflows).`));
  expect("each line beside the bar ends with the workflow run's own p95 of its turns, and not its longest", lineOf(readText, "one").endsWith(`${CAVEAT} The workflow run's own p95 in those turns, in ms by n8n's event log: 19, 19.`) && lineOf(readText, "two").endsWith(`${CAVEAT} The workflow run's own p95 in those turns, in ms by n8n's event log: 38, 38.`) && lineOf(report({ ...whole.timings, rounds: 1, timings: whole.timings.timings.filter((x) => x.round === 1) }), "one").endsWith("The workflow run's own p95 in that turn, in ms by n8n's event log: 19."));
  const holedText = report(holed.timings), flightGapText = report(flightGap.timings);
  expect("a batch whose workflow runs were not read is marked in its row and beside the bar, and why is said in a line of its own, for a batch in flight too", holedText.includes("| 2 | `two` | 40.0 | 100.0 | not read | not read | not read | 200.0 | 300.0 | 39 | 48 | 49 |") && lineOf(holedText, "two").endsWith("in ms by n8n's event log: 38, not read.") && holedText.includes(`- Round 2 \`two\`, one at a time: the workflow runs were not read: ${NINETEEN}; the log's lines run from `) && holedText.split("\n").filter((l) => l.includes("were not read")).length === 1 && flightGapText.includes("| 1 | `one` | 40.0 | 60.0 | 10 | 19 | 20 | 200.0 | 300.0 | not read | not read | not read |") && flightGapText.includes(`- Round 1 \`one\`, 8 at a time: the workflow runs were not read: ${NINETEEN}; the log's lines run from `) && flightGapText.split("\n").filter((l) => l.includes("were not read")).length === 1 && lineOf(flightGapText, "one").endsWith("in ms by n8n's event log: 19, 19."));
  const holedRedText = report(holedRed.timings);
  expect("a turn that is no timing is marked so in every cell of the second table, the workflow run's too, and is not listed among the batches not read", holedRedText.split("\n").includes("| 2 | `two` | no timing | no timing | no timing | no timing | no timing | no timing | no timing | no timing | no timing | no timing |") && holedRedText.includes("| 1 | `two` | 40.0 | 99.9 | 20 | 38 | 40 | 200.0 | 300.0 | 39 | 48 | 49 |") && !holedRedText.includes("were not read"));
  // A report that throws is a failed row here, not a self-check that stops.
  const tried = (make: () => string) => { try { return make(); } catch { return "the report threw"; } };
  const unkept = tried(() => report({ ...crafted, eventLog: { lines: 5, unread: 0, workflowRuns: 0 } }));
  expect("a file that says the log was read and has no workflow runs for a turn shows them not read, and says the file has none", unkept.includes("| 1 | `one` | 40.0 | 60.0 | not read | not read | not read | 200.0 | 300.0 | not read | not read | not read |") && unkept.split("\n").filter((l) => l.endsWith("the workflow runs were not read: the file has none for it.")).length === 8 && lineOf(unkept, "two").endsWith("in ms by n8n's event log: not read, not read."));
  expect("a file the log was not read for says so in a line, and has no row and no word of a workflow run's time", text.includes("n8n's event log was not read for this file, so it has the whole call's time and not the workflow run's.") && !text.includes("the workflow run:") && !text.includes("The workflow run's own p95") && !readText.includes("n8n's event log was not read"));
  expect("the first table prints every time to a tenth, a whole number too, and says a figure that is no number and a start that is no time for what they are", text.includes("| 1 | caller → REST core | +83 s | 300 | 40.0 | 60.0 | 55.0 to 67.0 | 80.0 | 300 | 200.0 | 300.0 | 41.5 | 0 | 0.1 0.4 0.3 |") && tried(() => report(withTwo((x) => (x.round === 1 ? { ...x, began: "soon", oneAtATime: { ...x.oneAtATime, max: null as unknown as number } } : x)))).includes("answer | not given | 300 | 40.0 | 99.9 | 94.9 to 106.9 | not a number | 300 | 200.0 | 300.0 | 41.5 | 0 | 0.1 0.4 0.3 |"));
  const noCalls: Summary = sum(NaN, { n: 0, p50: NaN, p95Low: NaN, p95High: null, max: NaN, samples: [] });
  const oneEarly = report(asRead(withTwo((x) => (x.round === 1 ? { ...x, warmFailed: 30, endedEarly: true, oneAtATime: noCalls, atATime: noCalls } : x))));
  const twoEarly = report(asRead(withTwo((x) => ({ ...x, warmFailed: 30, endedEarly: true, oneAtATime: noCalls, atATime: noCalls }))));
  expect("a turn that ended after its warming calls is said where the report opens, one turn or more, and its row is no timing with its failed calls", oneEarly.startsWith("### The n8n round trip (SMD-5545)\n\n**30 call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below. 1 turn(s) ended after the warming calls, every one of which had failed: the timed calls of that turn were not made.\n") && twoEarly.includes("**60 call(s) failed, so this run is red: count it for neither shape.** A turn with a failed call, a warming one too, is no timing and is marked below. 2 turn(s) ended after the warming calls, every one of which had failed: the timed calls of those turns were not made.") && oneEarly.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | +41 s | 0 | no timing | no timing | no timing | no timing | 0 | no timing | no timing | no timing | 30 | 0.1 0.4 0.3 |") && !sad.includes("ended after the warming calls"));
  const earlyRuns = withWorkflowRuns(withTwo((x) => (x.round === 1 ? { ...x, warmFailed: 30, endedEarly: true, oneAtATime: noCalls, atATime: noCalls } : x), small), readEventLog(smallLines.flat().join("\n")));
  expect("a turn that ended early has no batch to read, which is said for what it is and is not counted missing, and it is still marked as ended early", earlyRuns.missing === 0 && why(turnOf(earlyRuns.timings, 1, "two").workflowRuns!.oneAtATime) === "the turn ended after its warming calls, so the batch was not made" && why(turnOf(earlyRuns.timings, 1, "two").workflowRuns!.atATime) === "the turn ended after its warming calls, so the batch was not made" && why(turnOf(earlyRuns.timings, 2, "two").workflowRuns!.oneAtATime) === "read" && turnOf(earlyRuns.timings, 1, "two").endedEarly === true && turnOf(earlyRuns.timings, 1, "two").warmFailed === 30);

  expect("a timings file no turn of which reaches a timed workflow has a refusal, with the names looked for: no turn, no file, shapes of other names, a shape named as something every object has; and a file with such a turn anywhere has none", unreadable(small) === null && unreadable(crafted) === null && unreadable({ ...crafted, timings: crafted.timings.filter((x) => x.shape === "core" || x.shape === "hop-core") }) === 'no turn of the timings file reaches a workflow this kit times ("Round trip: one brain call", "Round trip: two brain calls"): its workflow runs are not read' && unreadable({ ...crafted, timings: crafted.timings.map((x) => ({ ...x, shape: "example" as Shape })) }) !== null && unreadable({ ...crafted, timings: [] }) !== null && unreadable({} as Timings) !== null && unreadable(null as unknown as Timings) !== null && unreadable({ ...crafted, timings: [turnOf(crafted, 1, "core"), turnOf(crafted, 1, "two")] }) === null && unreadable({ ...crafted, timings: crafted.timings.map((x) => ({ ...x, shape: "constructor" as Shape })) }) !== null && unreadable({ ...crafted, timings: crafted.timings.map((x) => ({ ...x, shape: "toString" as Shape })) }) !== null);

  // The reader as another step would use it: a workflow of another name, and a batch that is four fields. That
  // the two functions are exported is read from this file's own text: a file cannot import itself while it runs.
  const exported = [...readFileSync(fileURLToPath(import.meta.url), "utf8").matchAll(/^export\b(?: (?:async )?(function|const|class|let|var|type|interface|enum) (\w+))?/gm)].map((m) => (m[2] ? `${m[1] === "function" ? "function" : m[1] === "type" ? "type" : "other"} ${m[2]}` : "an export of another form"));
  const exampleLines = [0, 1, 2].flatMap((k) => [event("n8n.workflow.started", 1100 + k * 100, { executionId: k + 1, workflowId: "wfExample", workflowName: "Example: one step" }), event("n8n.workflow.success", 1100 + k * 100 + 5 + k, { executionId: k + 1, workflowId: "wfExample", workflowName: "Example: one step" })]);
  expect("the reader's two functions are exported for another step, with the four types they take and give, and nothing else of the kit is, by any form of export; it reads a workflow of any name for a batch given as its count, its failures and its clock", exported.sort().join() === "function readEventLog,function workflowRunsOf,type BatchClock,type EventLog,type LoggedRun,type WorkflowRuns" && JSON.stringify(workflowRunsOf(readEventLog(exampleLines.join("\n")), "Example: one step", { n: 3, failed: 0, from: T0 + 1000, to: T0 + 2000 })) ==='{"n":3,"p50":6,"p95":7,"max":7,"samples":[5,6,7]}' && why(workflowRunsOf(readEventLog(exampleLines.join("\n")), WORKFLOWS.one.name, { n: 3, failed: 0, from: T0 + 1000, to: T0 + 2000 })).startsWith("0 workflow run(s)"));

  // The two commands' bodies, which the command line only prints and exits by.
  const wholeLog = [...smallLines.flat(), ...beside].join("\n");
  const ran = workflowRunsCommand(JSON.stringify(small), wholeLog);
  expect("--workflow-runs prints the timings again whole with their workflow runs, says the log's counts beside, and exits 0 when every batch of a timing was read", ran.code === 0 && ran.stdout === JSON.stringify(whole.timings) && ran.stderr === "n8n's event log: 679 line(s), 1 of them not read, 170 workflow run(s) of the two workflows; 0 batch(es) of the turns that were timings not read" && (JSON.parse(ran.stdout) as Timings).timings.length === 8);
  const ranHoled = workflowRunsCommand(JSON.stringify(small), gap), ranEmpty = workflowRunsCommand(JSON.stringify(small), "");
  expect("it exits 1 when a batch of a timing was not read, the timings still printed whole and the count said; with no log at all that is every batch", ranHoled.code === 1 && ranHoled.stdout === JSON.stringify(holed.timings) && ranHoled.stderr.endsWith("; 1 batch(es) of the turns that were timings not read") && ranEmpty.code === 1 && ranEmpty.stderr === "n8n's event log: 0 line(s), 0 of them not read, 0 workflow run(s) of the two workflows; 8 batch(es) of the turns that were timings not read" && (JSON.parse(ranEmpty.stdout) as Timings).eventLog?.lines === 0);
  const ranUnknown = workflowRunsCommand(JSON.stringify({ ...crafted, timings: crafted.timings.map((x) => ({ ...x, shape: "example" })) }), wholeLog);
  expect("it refuses a timings file no turn of which reaches a timed workflow: nothing printed, the reason said, exit 2", ranUnknown.code === 2 && ranUnknown.stdout === "" && ranUnknown.stderr.startsWith("no turn of the timings file reaches a workflow this kit times"));
  expect("what it prints and says holds no payload and no workflow id: of the log there are milliseconds and counts and, where a batch's count does not match, the stamps of the log's earliest and latest lines; and a file that has workflow runs already has them read again", !ran.stdout.includes("sk-planted") && !ran.stderr.includes("sk-planted") && !ran.stdout.includes("wfOne") && wholeLog.includes("sk-planted") && gap.includes("sk-planted") && !ranHoled.stdout.includes("sk-planted") && !ranHoled.stderr.includes("sk-planted") && !ranHoled.stdout.includes("wfOne") && /the log's lines run from 2026-12-19T00:00:00\.\d{3}Z to 2026-12-19T00:\d\d:\d\d\.\d{3}Z, and the batch's clock from /.test(ranHoled.stdout) && !/the log's lines run from/.test(ran.stdout) && workflowRunsCommand(JSON.stringify(holed.timings), wholeLog).stdout === JSON.stringify(whole.timings));
  expect("--report prints one file's report, and several files side by side", reportCommand([crafted]) === report(crafted) && reportCommand([crafted, small]) === sideBySide([crafted, small]) && reportCommand([crafted, small, crafted]) === sideBySide([crafted, small, crafted]) && reportCommand([crafted]) !== reportCommand([crafted, crafted]));

  // Several runs side by side: the first with its workflow runs read, the second without, the third red.
  const redRun = asRead(withTwo((x) => (x.round === 2 ? { ...x, warmFailed: 3 } : x)));
  const side = sideBySide([whole.timings, { ...crafted, run: null }, redRun]);
  const rowOf = (t: string, first: string) => t.split("\n").filter((l) => l.startsWith(`| ${first} |`));
  expect("side by side, each run says what it was in a column of its own, in the order given", side.startsWith("### The n8n round trip, 3 runs side by side (SMD-5545)\n\n|  | Run 1 | Run 2 | Run 3 |\n| --- | --- | --- | --- |\n| The run | https://example.test/runs/1 (attempt 1) | not given | https://example.test/runs/1 (attempt 1) |\n| Timed at | 2026-12-19T00:00:00.000Z | 2026-12-19T00:00:00.000Z | 2026-12-19T00:00:00.000Z |\n| The machine, as the caller's container saw it | 4 CPUs (A Test CPU), 15.6 GiB |") && side.includes("| n8n's container started, and was first seen healthy, before the timing | 180 s, 150 s | 180 s, 150 s | 180 s, 150 s |") && side.includes("| A turn's calls: warming, one at a time, in flight together | 30, 20, 20 with 8 in flight | 30, 300, 300 with 8 in flight | 30, 300, 300 with 8 in flight |") && side.includes("| Failed calls, the warming ones too | 0 | 0 | 3 |") && side.includes("| The wait asked for after healthy | 120 s | 120 s | 120 s |") && side.includes("| The brain's thoughts | 50 | 50 | 50 |") && side.includes("| Load average at the start, and at the end | 0.5 0.4 0.3, 1.5 1.0 0.6 |"));
  const sparse = tried(() => sideBySide([old as Timings, { ...crafted, thoughts: null, n8nStarted: null, secondsSinceN8nStarted: null }]));
  expect("what a run does not say of itself, side by side says is not given: an older file's CPU, healthy moment and wait, a brain not counted, a start not given", sparse.includes("| The machine, as the caller's container saw it | 4 CPUs (model not given), 15.6 GiB | 4 CPUs (A Test CPU), 15.6 GiB |") && sparse.includes("| n8n's container started, and was first seen healthy, before the timing | 180 s, not given | not given, 150 s |") && sparse.includes("| The wait asked for after healthy | not given | 120 s |") && sparse.includes("| The brain's thoughts | 50 | not read |") && sparse.includes("| The run | not given | https://example.test/runs/1 (attempt 1) |") && sideBySide([{ ...crafted, settleAsked: 0, thoughts: 0 }, crafted]).includes("| The wait asked for after healthy | 0 s | 120 s |") && sideBySide([{ ...crafted, settleAsked: 0, thoughts: 0 }, crafted]).includes("| The brain's thoughts | 0 | 50 |") && !sparse.includes("undefined") && !sparse.includes("null"));
  expect("each table has a column for each run's round and a row a shape, a turn's cell found by its round and shape; a turn with a failed call is no timing", rowOf(side, "Shape").length === 4 && rowOf(side, "Shape")[0] === "| Shape | Run 1, round 1 | Run 1, round 2 | Run 2, round 1 | Run 2, round 2 | Run 3, round 1 | Run 3, round 2 |" && rowOf(side, "`two`")[0] === "| `two` | 40.0 / 99.9 (94.9 to 106.9) | 40.0 / 100.0 (95.0 to 107.0) | 40.0 / 99.9 (94.9 to 106.9) | 40.0 / 100.0 (95.0 to 107.0) | 40.0 / 99.9 (94.9 to 106.9) | no timing |" && rowOf(side, "`core`")[0] === "| `core` | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) |" && rowOf(side, "`two`")[1] === "| `two` | 200.0 / 300.0 | 200.0 / 300.0 | 200.0 / 300.0 | 200.0 / 300.0 | 200.0 / 300.0 | no timing |" && rowOf(side, "`hop-core`").length === 2);
  expect("the workflow runs' two tables, one at a time and in flight, have the two n8n shapes alone: p50, p95 and the longest, each its own figure, where the log was read, and that it was not where it was not", rowOf(side, "`one`").length === 4 && rowOf(side, "`core`").length === 2 && rowOf(side, "`one`")[2] === "| `one` | 10 / 19 / 20 | 10 / 19 / 20 | log not read | log not read | log not read | log not read |" && rowOf(side, "`two`")[2] === "| `two` | 20 / 38 / 40 | 20 / 38 / 40 | log not read | log not read | log not read | no timing |" && rowOf(side, "`one`")[3] === "| `one` | 39 / 48 / 49 | 39 / 48 / 49 | log not read | log not read | log not read | log not read |" && rowOf(side, "`two`")[3] === "| `two` | 39 / 48 / 49 | 39 / 48 / 49 | log not read | log not read | log not read | no timing |");
  expect("side by side a batch not read is said not read in its own table alone, a turn with a failed call is no timing in every table, and a turn with no workflow runs kept is not read", rowOf(sideBySide([flightGap.timings, crafted]), "`one`")[3].startsWith("| `one` | not read | 39 / 48 / 49 | log not read |") && rowOf(sideBySide([flightGap.timings, crafted]), "`one`")[2].startsWith("| `one` | 10 / 19 / 20 | 10 / 19 / 20 |") && rowOf(sideBySide([holed.timings, crafted]), "`two`")[2].startsWith("| `two` | 20 / 38 / 40 | not read | log not read |") && rowOf(sideBySide([holedRed.timings, crafted]), "`two`")[2].startsWith("| `two` | 20 / 38 / 40 | no timing | log not read |") && rowOf(sideBySide([holedRed.timings, crafted]), "`two`")[3].startsWith("| `two` | 39 / 48 / 49 | no timing | log not read |") && (rowOf(tried(() => sideBySide([{ ...crafted, eventLog: { lines: 5, unread: 0, workflowRuns: 0 } }, crafted])), "`one`")[2] ?? "").startsWith("| `one` | not read | not read | log not read |"));
  const overOnce = withTwo((x) => (x.round === 2 ? { ...x, oneAtATime: sum(100.1) } : x));
  const counts = (t: string) => t.split("\n").filter((l) => l.startsWith("- **`")).join("\n");
  expect("a shape is counted at or under the bar in a run only when every one of its turns is, and a run with a failed call is counted for neither shape and said", counts(side) === "- **`one`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 2 of the 2 run(s) with no failed call; 1 more run(s) had a failed call and is counted for neither shape.\n- **`two`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 2 of the 2 run(s) with no failed call; 1 more run(s) had a failed call and is counted for neither shape." && counts(sideBySide([crafted, overOnce])) === "- **`one`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 2 of the 2 run(s) with no failed call.\n- **`two`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 1 of the 2 run(s) with no failed call." && counts(sideBySide([redRun, redRun])).includes("in 0 of the 0 run(s) with no failed call; 2 more run(s) had a failed call and are counted for neither shape."));
  const lacksP95 = asRead(withTwo((x) => (x.round === 1 ? { ...x, oneAtATime: sum(NaN, { n: 0, samples: [] }) } : x)));
  const oneFailedCall = asRead(withTwo((x) => (x.round === 2 ? { ...x, warmFailed: 1 } : x)));
  const noTwo: Timings = { ...crafted, timings: crafted.timings.filter((x) => x.shape !== "two") };
  const ONE_OF_TWO = "- **`one`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 2 of the 2 run(s) with no failed call.\n- **`two`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 1 of the 2 run(s) with no failed call.";
  expect("a run with no failed call is not counted at or under for a shape one of whose turns has no p95, nor for a shape it has no turn of; and one failed call is enough for a run to be counted for neither", counts(sideBySide([crafted, lacksP95])) === ONE_OF_TWO && rowOf(sideBySide([crafted, lacksP95]), "`two`")[0].endsWith("| no timing | 40.0 / 100.0 (95.0 to 107.0) |") && counts(sideBySide([crafted, noTwo])) === ONE_OF_TWO && rowOf(sideBySide([crafted, noTwo]), "`two`")[0].endsWith("| not there | not there |") && counts(sideBySide([crafted, oneFailedCall])).startsWith("- **`one`, the whole call one at a time:** at or under the 100 ms bar at p95 in every turn in 1 of the 1 run(s) with no failed call; 1 more run(s) had a failed call and is counted for neither shape."));
  const reversed: Timings = { ...crafted, timings: [...crafted.timings].reverse() };
  const lacking: Timings = { ...crafted, atATime: 4, rounds: 3, timings: [...crafted.timings.filter((x) => !(x.round === 2 && x.shape === "core")), { ...turnOf(crafted, 1, "one"), round: 3 }] };
  const uneven = sideBySide([crafted, lacking]);
  expect("a file's row order changes nothing; a turn a file lacks is said not to be there, a run with a third round has a third column, and runs with other numbers in flight are headed so", sideBySide([crafted, reversed]) === sideBySide([crafted, crafted]) && rowOf(uneven, "Shape")[0] === "| Shape | Run 1, round 1 | Run 1, round 2 | Run 2, round 1 | Run 2, round 2 | Run 2, round 3 |" && rowOf(uneven, "`core`")[0] === "| `core` | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | 40.0 / 60.0 (55.0 to 67.0) | not there | not there |" && rowOf(uneven, "`one`")[0].endsWith("| 40.0 / 60.0 (55.0 to 67.0) |") && uneven.includes("With each run's own number in flight, the whole call: p50 / p95, in milliseconds.") && side.includes("With 8 in flight, the whole call: p50 / p95, in milliseconds.") && uneven.includes("| A turn's calls: warming, one at a time, in flight together | 30, 300, 300 with 8 in flight | 30, 300, 300 with 4 in flight |"));
  expect("side by side says how a cell is read and that the stand-in shows nothing of the built path, and pools no turn", side.includes("A column is one run's round, and a cell one shape's turn in it: \"no timing\" is a turn with a failed call or no p95, \"not there\" a turn the file does not have, \"not read\" a batch whose workflow runs the kit could not read (that run's own report says why), and \"log not read\" a file n8n's event log was not read for. What is timed stands in for part of the path the bar is set for, so a count at or under the bar here does not show the built path under it.") && side.includes("One at a time, the whole call: p50 / p95 (p95's interval), in milliseconds.") && side.includes("One at a time, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds as n8n stamps them.") && side.includes("With 8 in flight, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds.") && uneven.includes("With each run's own number in flight, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds.") && !side.includes("pooled"));

  // Clauses a tidy reader's mutants showed held by no row (SMD-5639), each because every fixture above agreed on
  // the value: an end that is neither success nor failed, a run's own facts side by side, a number in flight that
  // is not 8, a timing that began before its first turn, and which of two ends on one stamp is kept.
  expect("a batch that holds a run that crashed or was cancelled is not read: each run must have ended in success", ["crashed", "cancelled"].every((end) => why(workflowRunsOf(readEventLog([...runLines("one", 1, 1000, 9), ...runLines("one", 2, 1300, 9, end)].join("\n")), WORKFLOWS.one.name, windowed({ n: 2 }))) === "1 of the batch's workflow runs did not end in success by the log"));
  const bothWaysEnd = (lines: string[]) => [lines, [...lines].reverse()].map((l) => readEventLog(l.join("\n")).runs[0].end).join(" | ");
  expect("of two ends on one stamp the kind first in spelling is the one kept, whichever comes first in the text", bothWaysEnd([event("n8n.workflow.started", 6990, of("one", 70)), event("n8n.workflow.success", 7000, of("one", 70)), event("n8n.workflow.failed", 7000, of("one", 70))]) === "failed | failed");
  expect("the report's second table, and its line for a batch in flight that was not read, say the run's own number in flight", report({ ...whole.timings, atATime: 4 }).includes("| max | 4 at a time, the whole call: p50 | p95 | the workflow run: p50 | p95 | max |") && report({ ...flightGap.timings, atATime: 4 }).includes("- Round 1 `one`, 4 at a time: the workflow runs were not read: "));
  const startedEarlier = report({ ...crafted, at: "2026-12-18T23:59:50.000Z" });
  expect("a turn's start is counted from when the timing began, and not from the first turn's start", startedEarlier.includes("| 1 | caller → hop → n8n: trigger → one brain call → answer | +10 s |") && startedEarlier.includes("| 1 | caller → hop → n8n: trigger → two brain calls → answer | +51 s |"));
  const other: Timings = { ...crafted, at: "2026-12-20T00:00:00.000Z", warm: 10, runner: { ...crafted.runner, cpus: 2, memoryGb: 7.8, loadAtStart: "2.5 2.4 2.3", loadAtEnd: "3.5 3.0 2.6" }, secondsSinceN8nStarted: 240, secondsSinceN8nHealthy: 200 };
  const apart = sideBySide([crafted, other]);
  expect("side by side, a run's time, load, machine, warming calls and n8n's seconds are its own and not the first run's, and the heading counts the runs given", apart.startsWith("### The n8n round trip, 2 runs side by side (SMD-5545)\n") && apart.includes("| Timed at | 2026-12-19T00:00:00.000Z | 2026-12-20T00:00:00.000Z |") && apart.includes("| Load average at the start, and at the end | 0.5 0.4 0.3, 1.5 1.0 0.6 | 2.5 2.4 2.3, 3.5 3.0 2.6 |") && apart.includes("| The machine, as the caller's container saw it | 4 CPUs (A Test CPU), 15.6 GiB | 2 CPUs (A Test CPU), 7.8 GiB |") && apart.includes("| A turn's calls: warming, one at a time, in flight together | 30, 300, 300 with 8 in flight | 10, 300, 300 with 8 in flight |") && apart.includes("| n8n's container started, and was first seen healthy, before the timing | 180 s, 150 s | 240 s, 200 s |"));
  const fours = sideBySide([lacking, lacking]);
  expect("runs that all had one number in flight are headed with that number, whatever it is, over the whole call's table and over the workflow run's", fours.includes("With 4 in flight, the whole call: p50 / p95, in milliseconds.") && fours.includes("With 4 in flight, the workflow run by n8n's event log: p50 / p95 / the longest, in whole milliseconds."));

  // The flags.
  const refused = (argv: string[]) => { const p = parseArgs(argv); return "refused" in p ? p.refused : ""; };
  expect("no mode, two modes, an unknown flag, a flag of another mode and a missing value are each refused", refused([]) === "no mode named" && refused(["--hop", "--time"]) === "one mode at a time, not --hop and --time" && refused(["--time", "--nope"]) !== "" && refused(["--hop", "--calls", "3"]) !== "" && refused(["--time", "--calls"]) !== "" && refused(["--time", "--calls", "--warm"]) !== "");
  expect("--load needs its env file, --seed its count, --report a file at least, --workflow-runs one file and no more, and a flag given twice is refused", refused(["--load"]) !== "" && refused(["--seed"]) !== "" && refused(["--time", "--thoughts", "5"]) !== "" && refused(["--report"]) === "--report takes a timings file, or several to lay side by side" && refused(["--workflow-runs"]) === "--workflow-runs takes one timings file" && refused(["--workflow-runs", "a", "b"]) === "--workflow-runs takes one timings file" && refused(["--workflow-runs", "a", "--calls", "3"]) === "--workflow-runs takes no --calls" && refused(["--report", "a", "--run", "x"]) === "--report takes no --run" && refused(["--hop", "stray"]) === "--hop takes no stray" && refused(["--time", "--calls", "3", "--calls", "4"]) !== "" && refused(["--time", "stray"]) !== "");
  expect("a time that is no time is refused, for n8n's start and for when it was healthy", refused(["--time", "--n8n-started", "yesterday"]) === '--n8n-started must be a time, got "yesterday"' && refused(["--time", "--n8n-healthy", "soon"]) !== "" && refused(["--time", "--n8n-started", "2026-12-19T00:04:25.078136778Z", "--n8n-healthy", "2026-12-19T00:04:36Z"]) === "");
  expect("each mode's own arguments are not refused: a report's one file or several, the one file whose workflow runs are read, a load's env file and n8n, a seed's count, a hop and a self-check alone", refused(["--report", "timings.json"]) === "" && refused(["--report", "a.json", "b.json", "c.json"]) === "" && refused(["--workflow-runs", "timings.json"]) === "" && refused(["--load", "--env-file", "x", "--n8n", "http://127.0.0.1:5678"]) === "" && refused(["--seed", "--thoughts", "5"]) === "" && refused(["--hop"]) === "" && refused(["--self-check"]) === "" && refused(["--time"]) === "");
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
  expect("the usage line names every mode", MODES.every((m) => USAGE.includes(` ${m}`)));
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
  else if (mode === "--report") process.stdout.write(reportCommand(rest.map((file) => JSON.parse(readFileSync(file, "utf8")) as Timings)));
  else if (mode === "--workflow-runs") {
    // The log comes on stdin and goes no further: what is printed is the timings, with each batch's workflow
    // runs as milliseconds, three counts of the log and, where a batch's count does not match, the log's
    // earliest and latest stamps.
    const { stdout, stderr, code } = workflowRunsCommand(readFileSync(rest[0], "utf8"), await Bun.stdin.text());
    if (stdout) console.log(stdout);
    console.error(stderr);
    if (code) process.exit(code);
  } else if (mode === "--seed") {
    const thoughts = count(flags, "--thoughts", 0, 1);
    if (typeof thoughts !== "number") { console.error(`${thoughts.refused}\n${USAGE}`); process.exit(2); }
    await seed(thoughts);
  } else {
    const o = timeOptions(flags);
    if ("refused" in o) { console.error(`${o.refused}\n${USAGE}`); process.exit(2); }
    await time(o);
  }
}
