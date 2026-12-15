/**
 * test-support.ts — driving the server over MCP, once instead of a copy in each suite.
 *
 * Five files carried a near-identical JSON-RPC client: build the envelope, POST
 * it, cope with the response arriving either as JSON or as an SSE `data:` line,
 * unwrap `result.content`, and turn `isError` into a throw. Small enough to copy
 * and just subtle enough to copy wrong — the SSE fallback in particular, which is
 * easy to omit and only fails on transports that use it.
 */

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
   * holding no message.
   */
  result: (name: string, args?: Record<string, unknown>, send?: McpSend) => Promise<McpReply>;
  /**
   * Issue a raw JSON-RPC method and return its answer, a JSON-RPC error included: for `tools/list`, the handshake,
   * and a call whose error a suite reads as an answer. Throws on an answer holding no message.
   */
  rpc: (method: string, params?: Record<string, unknown>, send?: McpSend) => Promise<McpEnvelope>;
  readonly base: string;
};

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
    const r = await fetch(base + path + query, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
    });
    return mcpMessage(await r.text());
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
