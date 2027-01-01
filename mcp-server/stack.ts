// The MCP server with the REST core behind it, in one process, for a suite
// (SMD-2287): server-portable's suites that drive an MCP server drive this
// one (server-portable/test-support.ts mcpUnderTest; since PR 6a, never
// index.ts), so their assertions hold the MCP server as a REST client to what
// server-portable answers. Import it after the suite has set its
// environment: it adds a forwarder key of its own to MCP_ACCESS_KEYS — a
// forward-scope key, which is no caller's — before the REST core reads it.
//
// Its app is built as the entry's is (index.ts), listen streams and all (SMD-5491): a registry made as the entry makes
// its own, so it declares `tools.listChanged` as the entry does (test-server's [7a] holds the two equal), holds a
// listen a suite opens, and has keyed /health say so; and the listen pass made as the entry makes it, for what keyed
// /health says of the pass (test-server's [11b] holds that view to the entry's). What the entry has and this has not:
// - what the entry does only when it is run (`import.meta.main`): its telemetry's start and counts, the pass's timer,
//   and the stop on a signal. This module is imported, never run, as the entry is by a suite that imports it, which
//   starts none of them either. So no pass runs here unasked, and no signal closes the streams.
// - the stop's word (`stop`), which only that stop sets: without it the app never reads a cut or a drain's end, as
//   the entry's reads none until a signal.
// - the token exchange: no `mcp` client's secret is given here, so a token is no caller, as on an entry started
//   without OB1_AUTH_SECRET_MCP, and the pass has no second question, to the authorization server.
// - the REST core's URL in its fault lines, and OB1_LISTEN_HOST and PORT: the REST core is in this process, and a
//   suite serves this app where it chooses (test-support.ts's serveMcp).
// - the entry's `idleTimeout` (IDLE_TIMEOUT_S, Bun's ceiling of 255 s): this export declares none, so serveMcp serves
//   it at Bun's default of 10 s, on purpose. test-server's [17] measures that the keepalive carries a tool call past
//   that default, which a raised timeout would hide; test-mcp holds the entry's 255. A listen stream is not kept by
//   that keepalive but by the SDK's own, every 15 s (app.ts), so one opened here could be cut after 8 to 12 s of
//   silence. No suite opens one here: the listen rows are test-mcp's, over apps of its own and the entry.

import { randomBytes } from "node:crypto";
import { hashKey, routable } from "../server-portable/auth.ts";
import { createRestClient } from "../rest-client/index.ts";
import { outgoingTraceparent, sayListenPass } from "../server-portable/telemetry.ts";
import { SUITE_CARRIER } from "../server-portable/test-support.ts";
import { createMcpApp, edgeFrom, REST_TIMEOUT_MS } from "./app.ts";
import { createListenStreams } from "./listen-streams.ts";
import { createListenPass } from "./listen-pass.ts";
import { SSE_KEEPALIVE_MAX_MS, SSE_KEEPALIVE_MS } from "../server-portable/sse.ts";
import { plugins } from "../server-portable/root.ts";
import { createCallCount } from "../server-portable/shutdown.ts";

const forwarderKey = randomBytes(32).toString("hex");
process.env.MCP_ACCESS_KEYS = [process.env.MCP_ACCESS_KEYS, `${SUITE_CARRIER}:forward:${hashKey(forwarderKey)}`].filter(Boolean).join(",");

// The REST core in process, its request lines kept apart from the MCP server's — two processes' lines are — so a
// suite's request log holds the MCP server's alone, as server-portable's holds index.ts's (SMD-2287 PR 4b).
const restCore = (await import("../server-portable/api.ts")).restApp(() => {});
const rest = createRestClient({
  baseUrl: "http://api.ob1.internal",
  fetch: (req) => Promise.resolve(restCore.fetch(routable(req))),
  forwarderKey,
  timeoutMs: REST_TIMEOUT_MS,
  // The calling span's traceparent, as the entry sends it (PR 4c): the REST core continues it for its forwarder.
  headers: outgoingTraceparent,
});
// The plugins the REST core in process runs (root.ts's, read once), so this server's tools are its operations'.
// Its tool calls counted, as the entry counts them for its stop, and read by a suite as index.ts's are (toolCallsRunning).
const toolCalls = createCallCount();
// The keepalive's timing, read by each request: sse.ts's defaults, until a suite stalls a call in a fraction of a second (useKeepaliveTiming).
const keepalive = { intervalMs: SSE_KEEPALIVE_MS, maxMs: SSE_KEEPALIVE_MAX_MS };
// The listen streams, made as the entry makes its own (SMD-5491): by the entry's word and bounds, no argument given.
const listen = createListenStreams();
// The pass over them, made as the entry makes it where it holds streams: that gives the streams what keyed /health
// says of the pass. Its timer is not started, as the entry's is not where the entry is imported and not run.
if (listen.hold) createListenPass({ streams: listen, rest, stopped: () => false, warn: (line, said) => { console.warn(line); sayListenPass(line, said); } });
const app = createMcpApp({ rest, plugins, toolCalls, keepalive, edge: () => edgeFrom({ COMPOSE_PROFILES: process.env.COMPOSE_PROFILES, OB1_PUBLIC_ORIGIN: process.env.OB1_PUBLIC_ORIGIN }), listen });

export default {
  // A request whose URL will not parse, rebuilt so it is routed and refused, not a 500 (SMD-2535).
  fetch: (req: Request) => app.fetch(routable(req)),
  /** The tool calls running, as index.ts's toolCallsRunning says its own. */
  toolCallsRunning: (): number => toolCalls.running,
  /** Sets the keepalive's timing for the calls that follow, returning the one it replaced, as index.ts's useKeepaliveTiming. */
  useKeepaliveTiming: (next: { intervalMs: number; maxMs: number }) => {
    const previous = { ...keepalive };
    Object.assign(keepalive, next);
    return previous;
  },
};
