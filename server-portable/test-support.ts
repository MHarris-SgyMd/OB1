/**
 * test-support.ts — driving the server over MCP, once instead of a copy in each suite.
 *
 * Five files carried a near-identical JSON-RPC client: build the envelope, POST
 * it, cope with the response arriving either as JSON or as an SSE `data:` line,
 * unwrap `result.content`, and turn `isError` into a throw. Small enough to copy
 * and just subtle enough to copy wrong — the SSE fallback in particular, which is
 * easy to omit and only fails on transports that use it.
 */

import { resetSchema } from "../db/test-support.ts";

/** A server a suite drives: its fetch, as Bun.serve takes it, and the MCP server's tool calls running and keepalive timing. */
export type ServerUnderTest = {
  fetch: (req: Request) => Response | Promise<Response>;
  toolCallsRunning: () => number;
  useKeepaliveTiming: (next: { intervalMs: number; maxMs: number }) => { intervalMs: number; maxMs: number };
};

/** The forward-scope key mcp-server/stack.ts adds to MCP_ACCESS_KEYS: the carrier (`act`) on every write through it. */
export const SUITE_CARRIER = "mcp-server-suite";

/**
 * Whether the server mcpUnderTest() loaded is the MCP server, read from what
 * its stack leaves behind (its carrier in MCP_ACCESS_KEYS): a suite asserts
 * it, so a loader that stops loading the stack fails the run (SMD-2287 PR 3b
 * review pass 1 found such a switch running index.ts twice).
 */
export function servedByMcpServer(): boolean {
  return (process.env.MCP_ACCESS_KEYS ?? "").split(",").some((entry) => entry.startsWith(`${SUITE_CARRIER}:`));
}

/**
 * The MCP server a suite drives (SMD-2287): the MCP server as a client of the
 * REST core, with the REST core behind it in the same process
 * (mcp-server/stack.ts). Call it after the suite has set its environment. The
 * stack's path is read at run time, so this file's typecheck does not reach
 * mcp-server's packages, which its own directory installs.
 */
export async function mcpUnderTest(): Promise<ServerUnderTest> {
  const stack = "../mcp-server/stack.ts";
  return (await import(stack)).default as ServerUnderTest;
}

/**
 * The JSON-RPC message of an MCP answer's text, unparsed: the body itself when it starts with `{`, else its first
 * SSE `data:` line without the prefix, or "" when it has neither. StreamableHTTP may answer either way, and a suite
 * must not care which the transport chose. A batch's array, or JSON after white space, reads as "": a suite that
 * sends a batch reads its answer itself, as test-server's mcpBody does.
 */
export function mcpLine(text: string): string {
  return text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
}

/** A JSON-RPC answer as the suites read it: an error, or a result carrying a tool call's reply or a tool list. */
export type McpEnvelope = {
  error?: { code?: number; message?: string; data?: unknown };
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, any>;
    tools?: ({ name: string } & Record<string, any>)[];
    [field: string]: unknown;
  };
  [field: string]: unknown;
};

/** The message mcpLine() finds, parsed. Throws where there is none, as a JSON.parse of "" does. */
export const mcpMessage = (text: string): McpEnvelope => JSON.parse(mcpLine(text)) as McpEnvelope;

/** A tool call's reply: its text content joined by newlines, whether it is a tool error, and its structured content. */
export type McpReply = { text: string; isError: boolean; sc: Record<string, any> | undefined };

/** An envelope's tool reply. A JSON-RPC error carries none: its text is empty and it is no tool error. */
export const replyOf = (body: McpEnvelope): McpReply => ({
  text: (body.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
  isError: body.result?.isError === true,
  sc: body.result?.structuredContent,
});

/**
 * How one request differs from the client's own: another key, or none (`""`); the key carried in the `x-brain-key`
 * header (the default), as `?key=` on the URL (as given, not encoded) or as a Bearer token; a path after the base;
 * and headers of the request's own. Those are set after `Content-Type` and `Accept`, so a name spelled as theirs
 * replaces them, and before the key's header, which replaces one named `x-brain-key` or `authorization`. A name
 * in other letters is another entry, and fetch sends both values joined: name the key's header in lower case.
 */
export type McpSend = { key?: string; via?: "header" | "query" | "bearer"; path?: string; headers?: Record<string, string> };

export type McpClient = {
  /** Call a tool and return its joined text content. Throws where `result` does, and on a tool error. */
  call: (name: string, args?: Record<string, unknown>, send?: McpSend) => Promise<string>;
  /**
   * Call a tool and return its whole reply, a tool error included. Throws on a JSON-RPC error, and on an answer
   * holding no message, as `rpc` does.
   */
  result: (name: string, args?: Record<string, unknown>, send?: McpSend) => Promise<McpReply>;
  /**
   * Issue a raw JSON-RPC method and return its answer, a JSON-RPC error included: for `tools/list`, the handshake,
   * and a call whose error a suite reads as an answer. Throws on an answer holding no message (mcpLine() finds none,
   * or what it finds is not JSON), naming the method, the HTTP status, the URL without its query string, which can
   * hold a key, and the start of the body (SMD-5361).
   */
  rpc: (method: string, params?: Record<string, unknown>, send?: McpSend) => Promise<McpEnvelope>;
  readonly base: string;
};

/** How much of an answer's body an error for an answer holding no MCP message quotes, in characters. */
const NO_MESSAGE_BODY = 200;

/**
 * `key` goes in the `x-brain-key` header rather than the query string unless a request says otherwise. Both work,
 * but a header keeps the credential out of anything that logs a URL — which is the habit the suites should
 * demonstrate. A `key` of `""` sends none, for a client whose every request names its own.
 */
export function mcpClient(base: string, key: string): McpClient {
  let id = 1;

  async function rpc(method: string, params: Record<string, unknown> = {}, send: McpSend = {}): Promise<McpEnvelope> {
    const as = send.key ?? key;
    const via = send.via ?? "header";
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...send.headers };
    if (as && via === "header") headers["x-brain-key"] = as;
    if (as && via === "bearer") headers.authorization = `Bearer ${as}`;
    const path = send.path ?? "";
    const query = as && via === "query" ? `${(base + path).includes("?") ? "&" : "?"}key=${as}` : "";
    const url = base + path + query;
    const r = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
    });
    const text = await r.text();
    try {
      return mcpMessage(text);
    } catch (cause) {
      // A broken stack answers a 401, a 500 or an empty body, and Bun's own "JSON Parse error: Unexpected EOF" says none
      // of it (SMD-5361). The URL goes without its query string, which can hold a key.
      const start = text.length > NO_MESSAGE_BODY ? `${JSON.stringify(text.slice(0, NO_MESSAGE_BODY))}…` : JSON.stringify(text);
      throw new Error(`no MCP message in the answer to ${method}: HTTP ${r.status} from POST ${url.split(/[?#]/)[0]}, body ${start}`, { cause });
    }
  }

  async function result(name: string, args: Record<string, unknown> = {}, send: McpSend = {}): Promise<McpReply> {
    const body = await rpc("tools/call", { name, arguments: args }, send);
    if (body.error) throw new Error(`JSON-RPC error: ${JSON.stringify(body.error)}`);
    return replyOf(body);
  }

  async function call(name: string, args: Record<string, unknown> = {}, send: McpSend = {}): Promise<string> {
    const reply = await result(name, args, send);
    if (reply.isError) throw new Error(`tool error: ${reply.text}`);
    return reply.text;
  }

  return { call, result, rpc, base };
}

/**
 * A port that refuses, for a stub that must refuse until it binds or a database that refuses: free when picked, and
 * below the kernels' default ranges for port 0 (Linux 32768–60999, macOS 49152–65535), so no server bound at port 0,
 * a child at PORT 0 included, can be handed it once it is freed (SMD-3296). Free when bound on 127.0.0.1, which
 * every child dials, and on 0.0.0.0: on macOS a 127.0.0.1 bind sits beside another process's 0.0.0.0 or :: listener,
 * and a 0.0.0.0 bind beside a 127.0.0.1 one, either of which would then answer for the port. On Linux either bind
 * alone sees all three. Here, not in db/test-support.ts: db/'s TypeScript spells no loopback host of its own but
 * connect.ts's (test-connect), and these are bind addresses for the suites' own servers.
 */
export function quietPort(): number {
  for (let tries = 0; tries < 100; tries++) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    try {
      for (const hostname of ["127.0.0.1", "0.0.0.0"]) Bun.serve({ port, hostname, fetch: () => new Response(null) }).stop(true);
      return port;
    } catch {}
  }
  throw new Error("no free port between 20000 and 30000 in 100 tries");
}

/**
 * A row of migration 163's listing as the store's reader takes it (normalisePart), and the four ids such rows name:
 * a pending part whose older thought holds the statement, each context reaching its text's edge. One fixture for
 * test-server [38], which holds its columns to the listing's own, for [40], the operator GUI's reader of the same
 * row, and for dashboard/test-parts-page.ts, which renders that page (SMD-4446 PR 3d-1 review pass 2: [40] carried
 * a copy, character for character, that nothing held to the columns).
 */
export const PART_ROW_IDS = { O: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", N: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", P: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", W: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } as const;
export const partListingRow = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const { O, N, P } = PART_ROW_IDS;
  return {
    id: P, status: "pending", holder: "older", statement: "We ship the exporter by Friday", shown_by: "the exporter shipped on Thursday", word: "implements", word_group: "done_or_settled",
    reason: "the plan was carried out", judge_key: "consolidate:h2o+writer@p4d6", judged_at: "2026-11-27T07:30:00.000Z", reviewed_at: null, review_note: null,
    reviewed_by: null, reviewed_by_agent: false, reviewed_by_kind: null, reviewed_by_kind_now: null,
    older_id: O, older_created_at: "2026-11-20T10:00:00.000Z", older_head: "Plan for the exporter. We ship the exporter by Friday.", older_head_more: false, older_edited: false, older_trust: null, older_superseded_by: null,
    newer_id: N, newer_created_at: "2026-11-24T10:00:00.000Z", newer_head: "Status on Monday: the exporter shipped on Thursday, a day early.", newer_head_more: false, newer_edited: false, newer_trust: "operator", newer_superseded_by: null,
    statement_in_text: true, statement_before: "Plan for the exporter. ", statement_after: ".", statement_more_before: false, statement_more_after: false,
    shown_by_in_text: true, shown_by_before: "Status on Monday: ", shown_by_after: ", a day early.", shown_by_more_before: false, shown_by_more_after: false,
    whole_id: null, whole_status: null, whole_verdict: null, whole_superseding_id: null, whole_by_pass: null, whole_note: null, page_key: "[]", remaining: 1, ...over,
  };
};

// ── The brain a suite boots: a stub provider, and the MCP server against it (SMD-4327) ───────────────────────────────
// Each database suite typed this scaffold again: the stub, the environment, the schema reset, then the server loaded,
// held to be the MCP server and served. When the egress gate landed (SMD-1903), OB1_LLM_LOCAL was added suite by
// suite, and CI caught the suite that was missed: here it is set once.

/** A server Bun.serve started. */
export type Served = ReturnType<typeof Bun.serve>;

/** A vector of `dim` zeros with a 1 at `axis`, wrapped at `dim`: a stub's embedding, one axis for each text. */
export function oneHot(dim: number, axis: number): number[] {
  const v = new Array<number>(dim).fill(0);
  v[axis % dim] = 1;
  return v;
}

/**
 * The sentinel family's axis: the index of the first of `sentinels`, in their order, that a text holds, in any
 * letters' case, or one past the last for a text holding none. A text embeds onto its sentinel's axis, so a query for
 * that sentinel ranks it first, and only when the sentinel was in the text that was embedded. Sentinels are given in
 * lower case. Texts holding no sentinel share one axis, so they match each other fully. A search whose embedding got
 * no answer (an outage, as embed.ts's providerDown reads one: core/reads.ts's answerWithoutVector) still finds a
 * sentinel by its words; one the provider or the egress gate refused is refused. So a row meant to read the vectors
 * reads a hit's similarity, not only that it was found.
 */
export const axisFor = (sentinels: readonly string[]) => (text: string): number => {
  const i = sentinels.findIndex((s) => text.toLowerCase().includes(s));
  return i >= 0 ? i : sentinels.length;
};

/**
 * One request to a stub, as a suite's own answer reads it: its path, its body parsed (`{}` for none), its text, and
 * the request itself.
 */
export type StubRequest = { path: string; body: Record<string, any>; raw: string; request: Request };

export type StubOptions = {
  /** The embedding's width. */
  dim: number;
  /** The axis a text's embedding takes: by default its length, wrapped at `dim`. */
  axis?: (input: string) => number;
  /**
   * The metadata a chat call answers with, as JSON in the message's content, `{ topics: ["stubbed"], type: "idea" }`
   * by default: a function is read at each call.
   */
  metadata?: Record<string, unknown> | (() => Record<string, unknown>);
  /**
   * The suite's own answer, asked first: a Response ends the request, and none leaves it to the stub. Where it
   * throws, a stub on a port answers 500 and a stub on the fetch path throws from fetch, as a refused connection does.
   */
  answer?: (asked: StubRequest) => Response | undefined | Promise<Response | undefined>;
};

/**
 * A stub provider's answer to one request. The suite's own answer is asked first. Then a GET (a server's re-probe of
 * `/models`, SMD-2890) is answered with an empty list, `/embeddings` with `oneHot` at the text's axis, and anything
 * else as a chat call answering with the metadata. The body is parsed before the suite's answer is asked, so one that
 * is not JSON throws as a throwing `answer` does (every provider call the server makes sends JSON).
 */
export function stubAnswer(opts: StubOptions): (request: Request) => Promise<Response> {
  const axis = opts.axis ?? ((input: string) => input.length);
  return async (request) => {
    const path = new URL(request.url).pathname;
    const raw = await request.text();
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
    const own = await opts.answer?.({ path, body, raw, request });
    if (own) return own;
    if (request.method === "GET") return Response.json({ object: "list", data: [] });
    if (path.endsWith("/embeddings")) return Response.json({ data: [{ embedding: oneHot(opts.dim, axis(String(body.input ?? ""))) }], model: body.model });
    const metadata = typeof opts.metadata === "function" ? opts.metadata() : (opts.metadata ?? { topics: ["stubbed"], type: "idea" });
    return Response.json({ choices: [{ message: { content: JSON.stringify(metadata) } }] });
  };
}

/** A stub provider on a port of its own on 127.0.0.1, and the base its clients are given (`…/v1`). */
export function stubProvider(opts: StubOptions): { server: Served; base: string } {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: stubAnswer(opts) });
  return { server, base: `http://127.0.0.1:${server.port}/v1` };
}

/**
 * A stub provider on the fetch path instead of a port, for a suite whose provider is a host it names (`base`, given to
 * bootBrain as its `provider` too): a request for `base` or a path under it is answered as stubAnswer answers, and any
 * other goes out, the suite's own requests to the server among them. Returns the fetch it replaced, for the suite to
 * call directly and to put back at its end.
 */
export function stubFetch(base: string, opts: StubOptions): typeof fetch {
  const real = globalThis.fetch;
  const answer = stubAnswer(opts);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const under = url === base || url.startsWith(base.endsWith("/") ? base : `${base}/`);
    return under ? answer(new Request(input, init)) : real(input, init);
  }) as typeof fetch;
  return real;
}

/** The MCP server under test, served, and its base URL. */
export type Booted = { worker: ServerUnderTest; server: Served; base: string };

/**
 * The MCP server under test, loaded once the suite has set its environment (mcpUnderTest), held to be the MCP server
 * (one row of the suite's own), and listening on 127.0.0.1 at a port of its own (SMD-3323), whatever its export says.
 * Served with every other field its export declares, so what the export says about the runtime, and what it leaves
 * at the default, is what a suite measures (test-server's [17]).
 */
export async function serveMcp(assert: (cond: unknown, label: string) => void): Promise<Booted> {
  const worker = await mcpUnderTest();
  assert(servedByMcpServer(), "the server under test is the MCP server, the REST core behind it");
  const server = Bun.serve({ ...worker, port: 0, hostname: "127.0.0.1" });
  return { worker, server, base: `http://127.0.0.1:${server.port ?? 0}` };
}

export type BootOptions = {
  /** DATABASE_URL: its schema is reset first, at `dim` and `model`. */
  url: string;
  /** OB1_EMBEDDING_DIM, and the schema's width. */
  dim: number;
  /** OB1_EMBEDDING_MODEL, and the schema's model. */
  model: string;
  /** OB1_LLM_BASE_URL: the stub's base, to which the server adds `/embeddings`, `/chat/completions` and `/models`. */
  provider: string;
  /**
   * The suite's own variables, set after the common ones: a value replaces one of theirs, and undefined deletes it.
   * A width or a URL replaced here no longer matches the schema bootBrain reset. Keys go here, as
   * `MCP_ACCESS_KEYS` (`name:scope:${hashKey(raw)}`, auth.ts's hashKey) or `MCP_ACCESS_KEY`.
   */
  env?: Record<string, string | undefined>;
};

/** Whether bootBrain has run in this process. */
let brainBooted = false;

/**
 * The brain a database suite drives: its schema reset, its environment set, and the MCP server served over it, with
 * a client for each key. The common environment: the SQL store at `url`, the stub as the provider, declared local to
 * the egress gate (SMD-1903: the stub is on this box, and the gate reads the flag, never the address; without it the
 * default, deny, refuses every call to it, the case test-egress.ts holds), the two models and the width, and no
 * OpenRouter credential. Every other variable of the process reaches the server as it stands: a suite that needs one
 * unset deletes it in `env` (test-egress's list). Set everything through `env`. The server reads most of its
 * environment once, at its first request (root.ts's initEnv), so most knobs changed after that are ignored without a
 * word (root.ts's Env doc names the few read where they are used). Nor may `MCP_ACCESS_KEYS` be replaced after this
 * returns: loading the server added the stack's own key to it (servedByMcpServer). Once a process: a second call
 * would reset the schema under the server already running, so it throws.
 */
export async function bootBrain(assert: (cond: unknown, label: string) => void, opts: BootOptions): Promise<Booted & { client: (key: string) => McpClient }> {
  if (brainBooted) throw new Error("bootBrain runs once a process: the server is loaded once, and a second reset would clear the schema under it");
  brainBooted = true;
  await resetSchema(opts.url, { dim: opts.dim, model: opts.model });
  const env: Record<string, string | undefined> = {
    OB1_STORE: "sql",
    DATABASE_URL: opts.url,
    OB1_LLM_BASE_URL: opts.provider,
    OB1_LLM_LOCAL: "1",
    OB1_EMBEDDING_MODEL: opts.model,
    OB1_EMBEDDING_DIM: String(opts.dim),
    OB1_METADATA_MODEL: "stub-meta",
    OPENROUTER_API_KEY: undefined,
    ...opts.env,
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const booted = await serveMcp(assert);
  return { ...booted, client: (key: string) => mcpClient(booted.base, key) };
}
