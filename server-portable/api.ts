// The REST core (SMD-2284): one internal HTTP process that answers JSON for
// every operation the MCP tools expose, over the same core and the same
// process root as the MCP server (root.ts). Its routes, its authorization and
// its OpenAPI document are rest/'s; this file builds the core under its own
// door and serves it. Run as `bun api.ts` — the stack's `api` service,
// reached as api.ob1.internal on the mesh, and at /api only where the operator
// names deploy/compose.api-public.yaml.

import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { agents, closeStore, db, env, hooks, initEnv, plugins, serveHere } from "./root.ts";
import { listenHostFrom, routable } from "./auth.ts";
import { createCore, installBackgroundSlots, mendIntervalFrom, reprobeIntervalFrom, runRetentionFrom } from "./core/index.ts";
import { createCallCount, drainBoundFrom, drainOnSignal, isStoppable, type Stoppable } from "./shutdown.ts";
import { markRunningLost } from "./jobs.ts";
import { createRestApp } from "./rest/app.ts";
import { remoteChecker, tokenSettings, type TokenCheck } from "./oauth-token.ts";
import { runListenFrom } from "./run-listener.ts";
import { cutOpenRequests, cutTelemetry, flushTelemetry, markTelemetry, startTelemetry } from "./telemetry.ts";

/** How long a stop gives the run sweep's close in hand to end and be said, in milliseconds, before the store is closed under it. */
const RUN_STOP_MOMENT_MS = 100;

/**
 * The door a write through this server names in its actor (`via`), which
 * migration 046 stamps as thought_audit.origin (SMD-1730): a write made here
 * reads as the REST core's, beside the MCP server's `open-brain`.
 */
export const API_DOOR = "open-brain-api";
/** The door of the MCP server server-portable/index.ts was (SMD-2287 PR 6b retired it): its writes' origin, and its jobs' door, which this server's start-up reconciles. */
export const RETIRED_MCP_DOOR = "open-brain";

const core = createCore({ env, store: db, door: API_DOOR });

/**
 * The token check for the stack's settings (oauth-token.ts, SMD-2286): null
 * unless configured, and one check — one cached key set — per issuer and
 * audience, so a request costs a read of the key set only when its cache says.
 */
let remoteCheck: { at: string; check: TokenCheck } | null = null;
function tokens(): TokenCheck | null {
  const settings = tokenSettings(env());
  if (!settings) return null;
  const at = `${settings.issuer} ${settings.audience}`;
  if (remoteCheck?.at !== at) remoteCheck = { at, check: remoteChecker(settings) };
  return remoteCheck.check;
}

/** The calls running — each request and each detached job run — counted for the stop (SMD-2250). */
const calls = createCallCount();

/**
 * The REST app over this core: its request lines to `log` where given, else
 * the request log (telemetry.ts). mcp-server/stack.ts gives one, so in a
 * suite the REST core's lines are apart from the MCP server's in front of it,
 * as two processes' are (SMD-2287 PR 4b). `tokenCheck` stands in for the
 * authorization server's key set on the mesh, for a suite that signs its own
 * tokens (test-rest-sql.ts, SMD-2286); a deploy gives none.
 */
export function restApp(log?: (line: string) => void, tokenCheck?: () => TokenCheck | null) {
  return createRestApp({
    core,
    init: () => initEnv(),
    keys: () => ({ MCP_ACCESS_KEYS: env().MCP_ACCESS_KEYS, MCP_ACCESS_KEY: env().MCP_ACCESS_KEY }),
    tokens: tokenCheck ?? tokens,
    resolve: (principal) => agents().resolve(db(), principal),
    revoked: (keyHashes) => agents().revoked(db(), keyHashes),
    orders: (names) => core.latestListenOrders(names),
    track: calls.track,
    plugins,
    hooks,
    ...(log ? { log } : {}),
  });
}
export const app = restApp();

// Stopping on SIGTERM, what is in flight finished (SMD-2250), as the MCP
// server stops: only when this module is Bun's entry, never in a suite that
// imports it.
const SERVES_ON_BUN = typeof Bun !== "undefined" && import.meta.main === true;
let bunServer: Stoppable | undefined;
/** The run listener, where OB1_RUN_LISTEN_HOST asks for one (SMD-5670): started below, beside the main server. */
let runServer: Stoppable | undefined;
/** This host's addresses, each interface's. */
const ADDRESSES = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address));
// Every address, or the one OB1_LISTEN_HOST names (SMD-3323): one that is no
// IP address, a link-local IPv6 one, or none this host has, stops the server
// before it starts, in words, as the MCP server's settings do.
const listen = listenHostFrom(process.env.OB1_LISTEN_HOST, ADDRESSES);
if (SERVES_ON_BUN && listen.problem) {
  console.error(listen.problem);
  process.exit(2);
}
// The run listener (SMD-5670; run-listener.ts): run calls are n8n's alone, served on this second listener, bound to the
// REST core's own address on the `runs` network, which compose names in OB1_RUN_LISTEN_HOST. A value that will not
// serve stops the server before it starts, in words, as OB1_LISTEN_HOST's does.
const runListen = SERVES_ON_BUN
  ? await runListenFrom(process.env.OB1_RUN_LISTEN_HOST, process.env.OB1_RUN_PORT, async (name) => (await lookup(name, { all: true })).map((a) => a.address), Object.entries(networkInterfaces()).flatMap(([iface, list]) => (list ?? []).map((a) => ({ address: a.address, iface }))), Number(process.env.PORT || 8000))
  : null;
if (runListen && "problem" in runListen) {
  console.error(runListen.problem);
  process.exit(2);
}
/** What the stop stops: the main server and, where it listens, the run listener, as one. */
function serving(): Stoppable | undefined {
  const all = [bunServer, runServer].filter((s): s is Stoppable => s !== undefined);
  if (all.length < 2) return all[0];
  return {
    stop: async (closeActive?: boolean) => {
      await Promise.all(all.map((s) => s.stop(closeActive)));
    },
    get pendingRequests() {
      return all.reduce((n, s) => n + s.pendingRequests, 0);
    },
  };
}
if (SERVES_ON_BUN) {
  // The store's first build wires the durable job store for this server: its
  // jobs carry its door, and its start-up reconcile marks lost those a prior
  // process left live, and those of `open-brain`, the MCP server index.ts was
  // until SMD-2287 PR 6b retired it (migration 078).
  serveHere(API_DOOR, [RETIRED_MCP_DOOR]);
  // Spans to a collector, where one is named (OTEL_EXPORTER_OTLP_ENDPOINT, SMD-1849 PR 2b).
  void startTelemetry(API_DOOR);
  const grace = drainBoundFrom(process.env.OB1_STOP_GRACE);
  if (grace.problem) console.warn(grace.problem);
  // Background calls — the mender's, the reprobe's, a detached job's, a webhook's deferred work — held to
  // their share, beside the brain's other processes' (SMD-3379 PR 2b-1): a local model server's by default (PR 2b-2b),
  // OB1_BACKGROUND_SLOTS' own; none under `off`, or with no database to keep the share in. Before the mender and the reprobe start: the reprobe probes at once (review pass 5).
  // With OB1_SLOT_RELAY_KEY, every model call is asked of the host's broker through the coordinator first (PR 3b-2).
  const slots = process.env.DATABASE_URL ? installBackgroundSlots({ url: process.env.DATABASE_URL, raw: process.env.OB1_BACKGROUND_SLOTS, modelSlots: process.env.OB1_MODEL_SLOTS, relaySocket: true }) : null;
  // The vector mender (SMD-2889), as the MCP server starts one: a tick acts
  // only under the store's leader lock, so the two servers' menders take
  // turns, and this one goes on mending once the MCP endpoint is
  // mcp-server/'s, which holds no store (SMD-2287).
  const mend = mendIntervalFrom(process.env.OB1_VECTOR_MEND_INTERVAL);
  if (mend.problem) console.warn(mend.problem);
  const mender = mend.intervalS > 0 ? core.startVectorMender({ intervalS: mend.intervalS }) : undefined;
  // The run sweep (SMD-5501 PR 2; docs/brain-coordinator.md, row 16): every run closes, and its input's row goes,
  // whatever was lost. This server opens each run, so it is the one that closes those nothing else closed, at their
  // deadline, and deletes the closed runs' rows past OB1_RUN_RETENTION_DAYS. Under a leader lock of its own, so of
  // several REST cores over one database one sweeps at a time. With no database there is no run to sweep.
  const retention = runRetentionFrom(process.env.OB1_RUN_RETENTION_DAYS);
  if (retention.problem) console.warn(retention.problem);
  // A setting that did not read gives no days: the sweep closes runs all the same, and deletes none.
  const runSweeper = process.env.DATABASE_URL ? core.startRunSweep({ retentionDays: retention.days }) : undefined;
  // The provider's state (SMD-2890): for a local provider, a probe at once, so
  // a server started with its provider down says so on its keyed /health and
  // brain_info, then one each interval while it does not answer (none after
  // the first with the knob off; a hosted one is not probed) — the server
  // serving degraded meanwhile (preflight lets it start), leaving it when one
  // answers. startProviderReprobe says how each outage is probed.
  const reprobe = reprobeIntervalFrom(process.env.OB1_PROVIDER_REPROBE_INTERVAL);
  if (reprobe.problem) console.warn(reprobe.problem);
  const reprober = core.startProviderReprobe(reprobe.intervalS);
  drainOnSignal({
    drainBoundMs: grace.drainBoundMs,
    graceMs: grace.graceS * 1000,
    server: serving,
    calls,
    // The run sweep has said, at its stop (endOpen, below, which runs first), what its tick in flight had closed
    // (SMD-5501 PR 2). The one close it has in hand is given a moment to end and be said, a tenth of a second of this
    // close's own bound (shutdown.ts: 250 ms at the least), and then the store is closed whatever the tick is at.
    close: async () => {
      await Promise.race([runSweeper?.settled() ?? Promise.resolve(), Bun.sleep(RUN_STOP_MOMENT_MS)]);
      return closeStore();
    },
    // The telemetry still batched goes beside the pool's close, under a bound of its own, said on its own; cut short,
    // what each signal still held is said by count (SMD-2902).
    mark: markTelemetry,
    flush: flushTelemetry,
    unsent: cutTelemetry,
    // A record the runtime no longer counts but that is still open ends before that flush, on every path (PR 2c review pass 3).
    // The mender and the run sweep stop beside it, before the pool closes: no further row starts, and no further close.
    endOpen: () => {
      mender?.stop();
      runSweeper?.stop();
      reprober.stop();
      void slots?.uninstall();
      cutOpenRequests();
    },
    onCut: () => {
      // Every request still in flight gets its line — `cut`, or `abandoned`
      // for a client already gone — before the process exits — the middleware would write it after the handler, and
      // the exit comes first (SMD-1849).
      cutOpenRequests();
      const lost = markRunningLost();
      if (lost > 0) console.warn(`stop cut ${lost} running job${lost === 1 ? "" : "s"}: marked lost (SMD-2273)`);
    },
  });
}

/** The server's idle timeout, in seconds: Bun's ceiling. */
export const IDLE_TIMEOUT_S = 255;

// Started here, below IDLE_TIMEOUT_S, which it shares with the main server. Each request goes to the same app through
// the run door (rest/app.ts), which serves run calls alone; the main server's door refuses them.
if (runListen && "host" in runListen) {
  runServer = Bun.serve({
    hostname: runListen.host,
    port: runListen.port,
    idleTimeout: IDLE_TIMEOUT_S,
    fetch: (req: Request) => calls.track(() => app.fetch(routable(req), { door: "run" })),
  });
  console.log(`the run listener serves run calls alone on the runs network's address, port ${runListen.port} (SMD-5670)`);
}

export default {
  // An empty PORT is unset, not port 0 (SMD-1799).
  port: Number(process.env.PORT || 8000),
  ...(listen.hostname ? { hostname: listen.hostname } : {}),
  // Bun's longest idle timeout, 255 s, not its 10 s default: on Bun 1.4.3 the
  // default cuts a GET whose handler has not answered yet — measured, a
  // 14-second GET reset at 12 s while a POST ran to its end — and the MCP
  // server's whoami, fetch, stats and job polls are GETs that a locked
  // table holds longer (SMD-2287 PR 3a review pass 3). A dead keep-alive
  // socket on the stack's internal network is held up to that long.
  idleTimeout: IDLE_TIMEOUT_S,

  fetch: (req: Request, server?: unknown) => {
    if (SERVES_ON_BUN && !bunServer && isStoppable(server)) bunServer = server;
    // A request whose URL will not parse, rebuilt so it is routed and refused, not a 500 (SMD-2535).
    return calls.track(() => app.fetch(routable(req)));
  },
};
