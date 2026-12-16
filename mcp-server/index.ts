// The MCP server's entry (SMD-2287): `bun index.ts` serves app.ts on PORT —
// as mcp.ob1.internal on the stack's mesh and at /mcp through the proxy, as
// compose.yaml's `mcp` service (PR 5b; server-portable's is routed nowhere, and nothing in the stack calls it).
// It calls the REST core at OB1_REST_URL with OB1_FORWARDER_KEY — a
// forward-scope key MCP_ACCESS_KEYS holds (`bun keygen.ts --name <name> --scope forward`) —
// beside each caller's key, and reads OB1_PLUGINS as the REST core does, for
// the enabled plugins' tools. It reads no store and holds no key list: what a
// key may do is the REST core's to say. Its spans, metrics and log records go
// where OTEL_EXPORTER_OTLP_ENDPOINT says, as `open-brain-mcp` (SMD-1849, PR 4c),
// and each call on the REST core carries its span's traceparent. On a stack
// configured with the authorization server (COMPOSE_PROFILES names auth, with
// a sound OB1_PUBLIC_ORIGIN) it trades each OAuth token at the hop as the
// `mcp` client, its secret OB1_AUTH_SECRET_MCP (exchange.ts, SMD-2286).

import { networkInterfaces } from "node:os";
import { createRestClient, DEFAULT_REST_URL } from "../rest-client/index.ts";
import { loadPlugins, type LoadedPlugin } from "../server-portable/core/plugins.ts";
import { listenHostFrom, routable } from "../server-portable/auth.ts";
import { createCallCount, drainBoundFrom, drainOnSignal, isStoppable, type Stoppable } from "../server-portable/shutdown.ts";
import { cutOpenRequests, cutTelemetry, flushTelemetry, knowTools, markTelemetry, outgoingTraceparent, sayListenPass, startTelemetry } from "../server-portable/telemetry.ts";
import { observeListenGranted, observeListenGrants, observeListenPass, observeListenStreams } from "../server-portable/tracing.ts";
import { createMcpApp, edgeFrom, REST_TIMEOUT_MS } from "./app.ts";
import { createListenStreams } from "./listen-streams.ts";
import { createListenPass } from "./listen-pass.ts";
import { createExchanger, exchangeSettings } from "./exchange.ts";
import { createGrantsAsker } from "./ended-grants.ts";
import { originProblem } from "../server-portable/oauth-edge.ts";

/**
 * The service its signals are named for, unless OTEL_SERVICE_NAME says: apart
 * from the REST core's `open-brain-api`, and from `open-brain`, server-portable's
 * index.ts's, which ran beside it until SMD-2287 PR 6b retired it.
 */
export const SERVICE_NAME = "open-brain-mcp";

const env = process.env;
const forwarderKey = env.OB1_FORWARDER_KEY?.trim();
if (import.meta.main && !forwarderKey) {
  console.error("OB1_FORWARDER_KEY is not set: the MCP server forwards each caller's key to the REST core beside a forward-scope key of its own (`cd server-portable && bun keygen.ts --name <name> --scope forward`, its hash in MCP_ACCESS_KEYS).");
  process.exit(2);
}

// Every address, or the one OB1_LISTEN_HOST names, as the REST core's (SMD-3323).
const listen = listenHostFrom(env.OB1_LISTEN_HOST, Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address)));
if (import.meta.main && listen.problem) {
  console.error(listen.problem);
  process.exit(2);
}

const baseUrl = env.OB1_REST_URL?.trim() || DEFAULT_REST_URL;
function restClient() {
  try {
    return createRestClient({ baseUrl, forwarderKey: forwarderKey || undefined, timeoutMs: REST_TIMEOUT_MS, headers: outgoingTraceparent });
  } catch (err) {
    if (!import.meta.main) throw err;
    console.error(`OB1_REST_URL or OB1_FORWARDER_KEY will not serve: ${(err as Error).message}`);
    process.exit(2);
  }
}
const rest = restClient();

// The enabled plugins (SMD-2310), as the REST core reads OB1_PLUGINS: their operations' schemas and routes, read at
// the start so a name that is no plugin stops the server there — exit 2 in words, where the REST core stops on its throw.
function enabledPlugins(): LoadedPlugin[] {
  try {
    return loadPlugins(env.OB1_PLUGINS);
  } catch (err) {
    if (!import.meta.main) throw err;
    console.error(`OB1_PLUGINS will not serve: ${(err as Error).message}`);
    process.exit(2);
  }
}
const plugins = enabledPlugins();
// Their tools named on a line and a span here, as root.ts names them for the REST core (PR 4c: in a
// process of its own a plugin tool's line read `?`, the suites' REST core in process having named it for this one).
knowTools(plugins.flatMap((p) => p.operations.map((op) => op.tool)));
/** The tool calls running, counted for the stop (SMD-2250), as server-portable's index.ts counted its own: a call whose client left still runs to its end. */
const toolCalls = createCallCount();
/**
 * The stop's word. `cut`: set when it cuts what is still in flight, so a request it ends then is `cut`, not
 * `abandoned`. `drainEnded`: set when its drain has ended, by a stop that closes listen streams itself (SMD-4347):
 * the app then serves nothing that arrives.
 */
const stop = { cut: false, drainEnded: false };
const edge = edgeFrom({ COMPOSE_PROFILES: env.COMPOSE_PROFILES, OB1_PUBLIC_ORIGIN: env.OB1_PUBLIC_ORIGIN });
// The token exchange (SMD-2286): on a configured stack with the `mcp` client's secret; without the secret a token is
// no caller (refused as before), said once at the start rather than on every OAuth client's request.
const exchange = exchangeSettings(edge.origin, env.OB1_AUTH_SECRET_MCP);
if (import.meta.main && edge.origin && !exchange) console.warn("OB1_AUTH_SECRET_MCP is not set: this configured stack's OAuth tokens are refused here (the `mcp` client's secret, from deploy/.env, which deploy/auth/provision.ts --init writes).");
// The secret given where nothing trades: the stack is not configured or its origin unsound, said once, since tokens
// are then no caller and the start was otherwise silent (review pass 3: an operator setting only the secret saw nothing).
if (import.meta.main && !edge.origin && env.OB1_AUTH_SECRET_MCP?.trim()) {
  console.warn(`OB1_AUTH_SECRET_MCP is set, but no OAuth token is traded: ${edge.configured ? originProblem(env.OB1_PUBLIC_ORIGIN) : "COMPOSE_PROFILES does not name auth"} (set COMPOSE_PROFILES and OB1_PUBLIC_ORIGIN as the REST core has them).`);
}
const exchanger = exchange ? createExchanger(exchange) : null;
/** The listen streams this server holds open, where it holds any (listen-streams.ts, SMD-4347): they keep their own record, the app holds them, and the stop closes them. */
const listenStreams = createListenStreams();
/**
 * The pass (listen-pass.ts, SMD-4493): once a minute, while a stream is held, the REST core is asked whether each
 * caller that holds one still stands, and the streams of those that do not are ended; the same answer gives each
 * name's latest order of an operator's, and the streams that name opened before it are ended, once for each order;
 * left without an answer, it asks on until it has one, a stream held or not. Made only where the server holds
 * streams; its timer keeps no process alive, and is stopped as the stop's drain ends. Each of its lines goes to
 * stderr, and as a log record where log records are sent.
 *
 * Where this server trades OAuth tokens the pass has a second question, of the authorization server (decision 5):
 * which of the grants that held streams name are on its list of ended grants. It asks as the client it trades as,
 * ends a listed grant's streams, and has the app refuse a listen under one. And it ends a stream opened under a
 * token that named no grant once that token has lapsed, where the exchanger has since traded one that names a grant.
 */
const listenPass = listenStreams.hold
  ? createListenPass({
      streams: listenStreams, rest, stopped: () => stop.drainEnded, warn: (line, said) => { console.warn(line); sayListenPass(line, said); },
      ...(exchange && exchanger ? { grants: createGrantsAsker(exchange), grantedAt: () => exchanger.granted() } : {}),
    })
  : null;
const app = createMcpApp({ rest, plugins: () => plugins, toolCalls, stop, restUrl: baseUrl.replace(/\/\/[^/@]*@/, "//…@"), edge: () => edge, exchanger: () => exchanger, listen: listenStreams });

let bunServer: Stoppable | undefined;
if (import.meta.main) {
  // Spans to a collector, where one is named (OTEL_EXPORTER_OTLP_ENDPOINT), as server-portable's index.ts's were (PR 4c).
  // …and, on a server that holds listen streams, a count of how many are open (SMD-4458), asked for once the SDK is
  // set up: before that the API's meter provider is its no-op, and a count made on it is never sent. A server that
  // holds none sends no such series.
  // Once the stop's drain has ended it reads 0. The stop is then about to close every stream, after its flush where
  // the drain finished, and the flush reads the count a last time: left at the streams still open, that would be the
  // last point of a series that never reports again, and a panel that sums the servers would count those streams
  // beside the next server's until the old series went stale (review pass 1).
  void startTelemetry(SERVICE_NAME).then((set) => {
    if (set && listenStreams.hold && !observeListenStreams(() => (stop.drainEnded ? 0 : listenStreams.count))) console.warn("telemetry: the count of open listen streams (ob1.mcp.listen_streams) could not be made, and is not sent (SMD-4458)");
    // …and how long its pass has had no answer (SMD-4493), which keyed /health cannot show while the REST core is away.
    // From the end of the stop's drain it reads 0, as the count does: no pass is made after it.
    if (set && listenPass && !observeListenPass(() => (stop.drainEnded ? 0 : listenPass.unansweredS()))) console.warn("telemetry: how long the listen pass has had no answer (ob1.mcp.listen_pass.unanswered) could not be made, and is not sent (SMD-4493)");
    // …and how long its second question, to the authorization server, has had no answer (SMD-5037): on a server
    // whose pass has that question, and 0 from the end of the stop's drain as the two above are.
    if (set && listenPass?.asksGrants && !observeListenGrants(() => (stop.drainEnded ? 0 : listenPass.grantsUnansweredS()))) console.warn("telemetry: how long the listen pass's second question has had no answer (ob1.mcp.listen_pass.grants_unanswered) could not be made, and is not sent (SMD-5037)");
    // …and, beside it, how many held streams name a grant (SMD-5037): the ones kept while that question has no
    // answer. On the same servers, and 0 from the end of the stop's drain as the count of all the streams is.
    if (set && listenPass?.asksGrants && !observeListenGranted(() => (stop.drainEnded ? 0 : listenStreams.granted()))) console.warn("telemetry: the count of open listen streams that name a grant (ob1.mcp.listen_streams.granted) could not be made, and is not sent (SMD-5037)");
  });
  listenPass?.start();
  const grace = drainBoundFrom(env.OB1_STOP_GRACE);
  if (grace.problem) console.warn(grace.problem);
  // As server-portable's index.ts stopped, and the REST core stops (SMD-2250): the server's own requests in flight, and the tool calls a request no longer counts
  // (a client gone mid-call). No store to close here — the REST core holds it — so the stop says no pool was opened.
  drainOnSignal({
    drainBoundMs: grace.drainBoundMs,
    graceMs: grace.graceS * 1000,
    server: () => bunServer,
    calls: toolCalls,
    close: async () => false,
    // The listen streams are not waited on: the stop closes them itself, each with its closing frame, after the
    // flush, or at its cut. Given only where the server holds any, so a server that holds none stops as it always has.
    // As the drain ends, each stream still open has its end recorded, as the stop's (SMD-4459): then, and not at its
    // close, so that the flush sends it.
    ...(listenStreams.hold ? { heldCount: () => listenStreams.count, closeHeld: () => listenStreams.close(), onDrainEnd: () => { stop.drainEnded = true; listenPass?.stop(); listenStreams.stopped(); } } : {}),
    // The telemetry still batched goes under a bound of its own, said on its own; cut short, what each signal still
    // held is said by count (as the REST core's, SMD-2902).
    mark: markTelemetry,
    flush: flushTelemetry,
    unsent: cutTelemetry,
    // A record still open — a mirror whose client left while it waits — ends before the exit, on every path (as the REST core's).
    endOpen: cutOpenRequests,
    onCut: () => {
      // Every request still in flight gets its line, `cut`, before the process exits (SMD-1849).
      stop.cut = true;
      cutOpenRequests();
    },
  });
}

/** The server's idle timeout, in seconds: Bun's ceiling, as the REST core's (server-portable/api.ts says why). */
export const IDLE_TIMEOUT_S = 255;

export default {
  // An empty PORT is unset, not port 0 (SMD-1799).
  port: Number(env.PORT || 8000),
  ...(listen.hostname ? { hostname: listen.hostname } : {}),
  // Its job polls and mirrors are GETs that wait on the REST core: Bun's 10 s default cuts such a GET (review pass 3).
  idleTimeout: IDLE_TIMEOUT_S,
  fetch: (req: Request, server?: unknown) => {
    if (import.meta.main && !bunServer && isStoppable(server)) bunServer = server;
    // A request whose URL will not parse, rebuilt so it is routed and refused, not a 500 (SMD-2535).
    return app.fetch(routable(req));
  },
};
