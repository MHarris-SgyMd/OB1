#!/usr/bin/env bun
/**
 * test-auth.ts — scoped, hashed, named access keys, against the real server.
 *
 * The claim being tested is specific: a read-only key cannot write, and cannot
 * even see the tool that writes. That is the whole point of scoping here, because
 * `?key=` remains supported — Claude Desktop connectors are URL-only — so a key
 * embedded in a URL will end up in access logs and browser history. Scopes are
 * what make that survivable.
 *
 * Run: bun test-auth.ts   (no database needed — the store is dialled at a port
 *                           nothing listens on and refused at once; [11] says why)
 */

import { authenticate, bearerOf, hashKey, headerKeys, KEY_HEADERS, parseKeyRecords, canCapture, canRead, canWrite, presentedKeys, queryOf, secretMatches, CLIENT_SCOPES, SCOPES } from "./auth.ts";
import { actorPayload } from "./store.ts";
import { createAssert, RuntimeUrl } from "../db/test-support.ts";
import { mcpUnderTest, servedByMcpServer } from "./test-support.ts";
import { mayCall, visibleToolNames, READ_TOOL_NAMES, UNLOCKS, WRITE_TOOL_NAMES, type ToolName } from "./tools.ts";

const { assert, report } = createAssert();

// The mutating tools, named here independently of the manifest — a rename in
// both the manifest (tools.ts) and the server is still caught — but typed as
// ToolName, so a typo in this list is a compile error, not a runtime surprise
// (SMD-1805).
const MUTATING = ["capture_thought", "update_thought", "delete_thought", "reset_capture_stamp", "append_thought_evidence", "record_thought_mentions", "retry_failed", "release_stale_leases"] as const satisfies readonly ToolName[];


const WRITE_KEY = "w".repeat(64);
const READ_KEY = "r".repeat(64);
// The capture-only scope (SMD-1298): the key a session-end hook holds.
const CAPTURE_KEY = "c".repeat(64);
// The forwarder (SMD-2284): no caller's, the MCP server's own key when it forwards a client's.
const FORWARD_KEY = "f".repeat(64);
const KEYS = [
  `laptop:write:${hashKey(WRITE_KEY)}`,
  `chatgpt:read:${hashKey(READ_KEY)}`,
  `session-hook:capture:${hashKey(CAPTURE_KEY)}`,
  `mcp-forwarder:forward:${hashKey(FORWARD_KEY)}`,
].join(",");

console.log("[1] Keys are stored as hashes, never as keys");
{
  assert(!KEYS.includes(WRITE_KEY), "the write key does not appear in the config value");
  assert(!KEYS.includes(READ_KEY), "the read key does not appear in the config value");
  assert(/^[0-9a-f]{64}$/.test(hashKey(WRITE_KEY)), "hashKey produces a SHA-256 hex digest");
  assert(hashKey(WRITE_KEY) !== hashKey(READ_KEY), "distinct keys hash distinctly");

  // Migration 010 identifies an agent by digest, so the principal has to carry
  // one — and it must be the DIGEST. Returning the presented key here would put
  // a live credential into ob1_agent_keys, the one thing that table must never
  // hold.
  const p = authenticate(WRITE_KEY, { MCP_ACCESS_KEYS: KEYS });
  assert(p?.keyHash === hashKey(WRITE_KEY), "the principal carries the digest of the presented key");
  assert(p?.keyHash !== WRITE_KEY, "…which is not the key itself");
}

console.log("\n[2] Parsing rejects a config that stores raw keys");
{
  const good = parseKeyRecords(KEYS);
  assert(good.problems.length === 0, "a well-formed config parses cleanly");
  assert(good.keys.length === 4, "…yielding all four keys");
  assert(good.keys.map((k) => k.scope).sort().join() === [...SCOPES].sort().join(), "…one of each scope the module names");

  /**
   * One raw key registered under two names.
   *
   * Dead config before migration 010 — authenticate() returns the first match
   * and the second entry never fires. Once a digest identifies an agent it is a
   * genuine ambiguity: two names claim one identity, and resolve_agent() would
   * rename the same agent back and forth depending on which client spoke last.
   */
  const shared = hashKey("s".repeat(64));
  const dup = parseKeyRecords(`laptop:write:${shared},phone:read:${shared}`);
  assert(dup.problems.length > 0, "two names sharing one digest is rejected");
  assert(/share one digest/.test(dup.problems[0] ?? ""), "…saying what the collision is");
  assert(/keygen\.ts/.test(dup.problems[0] ?? ""), "…and how to mint a separate key");
  // The mirror: it must be the SHARED digest that trips this, not merely having
  // two keys. A check that rejected every multi-key config would also pass above.
  assert(parseKeyRecords(KEYS).problems.length === 0, "four names with distinct digests still parse cleanly");

  const raw = parseKeyRecords(`laptop:write:${WRITE_KEY}`);
  assert(raw.problems.length > 0, "a raw key in the hash position is rejected");
  assert(/Store the HASH, not the key/.test(raw.problems[0]), "…with an explanation");
  assert(/keygen\.ts/.test(raw.problems[0]), "…and the command to mint one properly");

  assert(parseKeyRecords("laptop:admin:" + hashKey("x")).problems.some((p) => /expected read, write, capture or forward/.test(p)),
    "an unknown scope is rejected, naming the four");
  assert(parseKeyRecords("laptop:admin:" + hashKey("x")).keys.length === 0, "…and yields no key");
  assert(parseKeyRecords("no-colons").problems.some((p) => /name:scope:sha256/.test(p)),
    "a malformed entry is rejected");
  assert(parseKeyRecords(`a:read:${hashKey("1")},a:write:${hashKey("2")}`).problems.some((p) => /more than once/.test(p)),
    "a duplicate key name is rejected");

  const commented = parseKeyRecords(`# a comment\n${KEYS}\n\n`);
  assert(commented.keys.length === 4 && commented.problems.length === 0,
    "comments and blank lines are ignored, so the value can be readable");
}

console.log("\n[3] Authentication resolves a principal, or nothing");
{
  const cfg = { MCP_ACCESS_KEYS: KEYS };
  const w = authenticate(WRITE_KEY, cfg);
  assert(w?.name === "laptop" && w?.scope === "write", "the write key resolves to its principal");
  const r = authenticate(READ_KEY, cfg);
  assert(r?.name === "chatgpt" && r?.scope === "read", "the read key resolves to its principal");
  // Admission (first review pass): a consumer that names no scopes — every
  // vendored server, whose read tools are registered for any principal — does
  // not see a capture key at all; the core servers name CLIENT_SCOPES and do.
  assert(authenticate(CAPTURE_KEY, cfg) === null, "a capture key is NO principal to a consumer that does not admit the scope — the vendored servers");
  const c = authenticate(CAPTURE_KEY, cfg, { admit: CLIENT_SCOPES });
  assert(c?.name === "session-hook" && c?.scope === "capture", "…and resolves to its principal for one that admits every caller's scope — the core servers");
  // A forwarder (SMD-2284) is no caller anywhere: the vendored servers do not
  // admit it, nor do the core servers; only a reader asking for `forward` alone
  // — the REST core's forwarder slot — sees it.
  assert(authenticate(FORWARD_KEY, cfg) === null, "a forwarder key is NO principal to the vendored servers");
  assert(authenticate(FORWARD_KEY, cfg, { admit: CLIENT_SCOPES }) === null, "…nor to the core servers, which admit every caller's scope and not forward");
  assert(!CLIENT_SCOPES.includes("forward") && SCOPES.includes("forward") && CLIENT_SCOPES.every((x) => SCOPES.includes(x)), "CLIENT_SCOPES is every scope but forward");
  const f = authenticate(FORWARD_KEY, cfg, { admit: ["forward"] });
  assert(f?.name === "mcp-forwarder" && f?.scope === "forward", "…and resolves to its principal only where forward is asked for by name");
  assert(authenticate(WRITE_KEY, cfg, { admit: ["forward"] }) === null, "a client's key is no forwarder: a write key is refused where only forward is admitted");
  assert(authenticate(WRITE_KEY, cfg, { admit: ["read"] }) === null && authenticate(READ_KEY, cfg, { admit: ["read"] })?.scope === "read",
    "admission is by scope, not by kind of key: a write key is refused where only read is admitted");
  assert(authenticate("old-style-key", { MCP_ACCESS_KEY: "old-style-key" }, { admit: ["read", "capture"] }) === null,
    "the legacy single key is write scope, and refused where write is not admitted");

  assert(authenticate("wrong", cfg) === null, "an unknown key resolves to null");
  assert(authenticate("", cfg) === null, "an empty key resolves to null");
  assert(authenticate(null, cfg) === null, "a missing key resolves to null");
  assert(authenticate(hashKey(WRITE_KEY), cfg) === null,
    "presenting the HASH does not authenticate — a leaked config is not a credential");
}

console.log("\n[4] Scopes");
{
  const w = { name: "laptop", scope: "write", keyHash: hashKey(WRITE_KEY) } as const;
  const r = { name: "chatgpt", scope: "read", keyHash: hashKey(READ_KEY) } as const;
  const c = { name: "session-hook", scope: "capture", keyHash: hashKey(CAPTURE_KEY) } as const;
  assert(canWrite(w), "write scope may write");
  assert(!canWrite(r), "read scope may not write");
  assert(!canWrite(c), "capture scope may not write — it adds, and touches nothing that exists (SMD-1298)");
  assert(canRead(w) && canRead(r), "write and read scopes may read");
  assert(!canRead(c), "capture scope may not read");
  assert(canCapture(w) && canCapture(c), "write and capture scopes may capture");
  assert(!canCapture(r), "read scope may not capture");
  const f = { name: "mcp-forwarder", scope: "forward", keyHash: hashKey(FORWARD_KEY) } as const;
  assert(!canWrite(f) && !canRead(f) && !canCapture(f), "forward scope may not write, read or capture — it is no caller's (SMD-2284)");
  assert(visibleToolNames({ scope: "forward" }).length === 0, "…and unlocks no tool");
  // canRead, canCapture and canWrite restate the hierarchy for callers without a
  // tool name and for auth.ts's copies, which have no manifest: each agrees with
  // UNLOCKS, tools.ts's one statement of it, for every scope (SMD-1931).
  for (const scope of SCOPES) {
    const p = { name: "k", scope, keyHash: "h" } as const;
    assert(canRead(p) === UNLOCKS[scope].includes("read") && canCapture(p) === UNLOCKS[scope].includes("capture") && canWrite(p) === UNLOCKS[scope].includes("write"),
      `${scope}: canRead, canCapture and canWrite say what UNLOCKS.${scope} unlocks`);
  }
}

console.log("\n[5] Independent revocation");
{
  const remaining = [`chatgpt:read:${hashKey(READ_KEY)}`].join(",");
  assert(authenticate(WRITE_KEY, { MCP_ACCESS_KEYS: remaining }) === null, "the removed key stops working");
  assert(authenticate(READ_KEY, { MCP_ACCESS_KEYS: remaining })?.name === "chatgpt", "…and the other keeps working");
}

console.log("\n[6] The legacy single key still works, with write scope");
{
  const legacy = { MCP_ACCESS_KEY: "old-style-key" };
  const p = authenticate("old-style-key", legacy);
  assert(p?.scope === "write", "a bare MCP_ACCESS_KEY authenticates as write");
  assert(p?.name === "MCP_ACCESS_KEY", "…named so logs show which form was used");
  assert(authenticate("nope", legacy) === null, "a wrong legacy key is rejected");

  const both = { MCP_ACCESS_KEYS: KEYS, MCP_ACCESS_KEY: "old-style-key" };
  assert(authenticate(READ_KEY, both)?.scope === "read", "both forms can be configured at once");
  assert(authenticate("old-style-key", both)?.scope === "write", "…and both authenticate");
}

// ── The tool surface actually changes with scope ─────────────────────────────

// The default store (sql, change 97) against a port nothing listens on: the
// connection is refused at once, and [11] asserts that a registry the store
// cannot reach denies nobody service. Before change 97 this ran the PostgREST
// store against a stub host for the same reason.
delete process.env.OB1_STORE;
process.env.DATABASE_URL = "postgres://ob1:x@127.0.0.1:1/ob1";
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
process.env.OPENROUTER_API_KEY = "stub";
process.env.MCP_ACCESS_KEYS = KEYS;
delete process.env.MCP_ACCESS_KEY;

// The MCP server as a REST client, the REST core behind it in this process (SMD-2287).
const worker = await mcpUnderTest();
assert(servedByMcpServer(), "the server under test is the MCP server, the REST core behind it");
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: worker.fetch });
const BASE = `http://127.0.0.1:${server.port ?? 0}`;

async function toolsFor(key: string, via: "header" | "query"): Promise<string[]> {
  const url = via === "query" ? `${BASE}/?key=${key}` : BASE;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (via === "header") headers["x-brain-key"] = key;
  const r = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const t = await r.text();
  const line = t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  const b = JSON.parse(line);
  return ((b.result?.tools ?? []) as { name: string }[]).map((x) => x.name).sort();
}

console.log("\n[7] A read-only key cannot see the tool that writes");
{
  // Counts derive from the manifest for each scope (SMD-1805); the mutating
  // tools are checked by the independent, typed MUTATING list above — the count
  // alone would pass if one write tool were swapped for another.
  const write = await toolsFor(WRITE_KEY, "header");
  assert(write.length === visibleToolNames({ scope: "write" }).length, `write scope sees every tool (${write.length})`);
  for (const t of MUTATING) assert(write.includes(t), `…including "${t}"`);

  const read = await toolsFor(READ_KEY, "header");
  assert(read.length === visibleToolNames({ scope: "read" }).length, `read scope sees only the read tools (${read.length})`);
  for (const t of MUTATING) assert(!read.includes(t), `"${t}" is absent from a read key, not merely refused`);
  for (const t of READ_TOOL_NAMES) {
    assert(read.includes(t), `read scope keeps "${t}"`);
  }

  // The capture-only key (SMD-1298): one tool, and every other absent — the
  // reads as much as the two other writers. Named against the manifest AND
  // against the literal, as the write surface is above: the manifest alone
  // would pass if CAPTURE_TOOL_NAMES grew a read tool by mistake.
  const capture = await toolsFor(CAPTURE_KEY, "header");
  assert(capture.join() === [...visibleToolNames({ scope: "capture" })].sort().join(),
    `capture scope sees exactly the manifest's capture surface (${capture.join(", ")})`);
  assert(visibleToolNames({ scope: "write" }).join() === [...new Set([...READ_TOOL_NAMES, ...visibleToolNames({ scope: "capture" }), ...WRITE_TOOL_NAMES])].sort().join(),
    "the write surface is the union of the three groups the manifest names");
  // capture_thought, and the priority writers a capture-only key reaches for a thought it captured (decision 10, SMD-3664).
  assert(capture.join() === "capture_thought,clear_priority,decide_item_close,open_item,propose_item_close,set_item_status,set_priority,update_item", `…which is capture_thought, the priority writers and the open-item writers alone (${capture.join(", ")})`);
  for (const t of READ_TOOL_NAMES) assert(!capture.includes(t), `"${t}" is absent from a capture key — it cannot read the brain`);
  for (const t of MUTATING.filter((t) => t !== "capture_thought")) assert(!capture.includes(t), `"${t}" is absent from a capture key`);
}

console.log("\n[7b] A capture key calling a read tool is told the tool does not exist, before any store is reached");
{
  // Absent, not refused: the SDK answers an unknown tool with a JSON-RPC error
  // (or an isError result, depending on the version), and nothing here dials
  // the database — the port nothing listens on would refuse it at once, and
  // that refusal is a different message (see [11]).
  const r = await fetch(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-brain-key": CAPTURE_KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search_thoughts", arguments: { query: "anything" } } }),
  });
  const t = await r.text();
  const line = t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  const b = JSON.parse(line);
  const msg = String(b.error?.message ?? (b.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join(" "));
  assert(b.error !== undefined || b.result?.isError === true, "search_thoughts through a capture key is an error");
  assert(/not found|unknown tool/i.test(msg), `…saying the tool does not exist for this key (${msg.slice(0, 80)})`);
  assert(!/ECONNREFUSED|connection/i.test(msg), "…and not a store error: the refusal came before any dial");
}

console.log("\n[7c] A forwarder key alone is no caller: the MCP server refuses it as it refuses a wrong key, header or URL (SMD-2284)");
{
  for (const via of ["header", "query"] as const) {
    const r = await fetch(via === "query" ? `${BASE}/?key=${FORWARD_KEY}` : BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(via === "header" ? { "x-brain-key": FORWARD_KEY } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }),
    });
    const t = await r.text();
    const line = t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
    const b = JSON.parse(line);
    assert(b?.error?.code === -32001 && b?.result === undefined, `a forwarder key in the ${via === "header" ? "header" : "URL"} is refused with -32001, as an unknown key is — no tool list at all (${JSON.stringify(b).slice(0, 80)})`);
  }
}

console.log("\n[8] Scope applies through the ?key= URL form too");
{
  // This is the form that ends up in logs and browser history, so it is the one
  // that most needs to be limitable.
  const read = await toolsFor(READ_KEY, "query");
  assert(read.length === visibleToolNames({ scope: "read" }).length && MUTATING.every((t) => !read.includes(t)),
    "a read-only key in the URL is scoped too — no mutating tool");
  const write = await toolsFor(WRITE_KEY, "query");
  assert(MUTATING.every((t) => write.includes(t)), "a write key in the URL still sees the mutating tools");
  const capture = await toolsFor(CAPTURE_KEY, "query");
  assert(capture.join() === "capture_thought,clear_priority,decide_item_close,open_item,propose_item_close,set_item_status,set_priority,update_item", "a capture key in the URL sees capture_thought, the priority writers and the open-item writers alone");
}

console.log("\n[8b] GET /health says what the brain is to a key that may read it, and `ok` to any other (SMD-2041)");
{
  // The record is the brain_info tool's, so it goes where that tool goes: a
  // read or a write key. A capture-only key cannot see brain_info and gets the
  // literal, as a missing or wrong key does. The store here is refused at once
  // (the port nothing listens on), so the JSON carries database.error — the
  // body's shape is test-server's; this is who gets it.
  const health = async (key: string | null, via: "header" | "query" = "header") => {
    const r = await fetch(via === "query" && key ? `${BASE}/health?key=${key}` : `${BASE}/health`, { headers: via === "header" && key ? { "x-brain-key": key } : {} });
    return { status: r.status, body: await r.text() };
  };
  for (const [label, key, via] of [["read", READ_KEY, "header"], ["write", WRITE_KEY, "header"], ["read, in the URL", READ_KEY, "query"]] as const) {
    const r = await health(key, via);
    let version: unknown;
    try { version = JSON.parse(r.body).version; } catch { /* not JSON */ }
    assert(r.status === 200 && typeof version === "string", `a ${label} key gets the record as JSON (${r.body.slice(0, 50)})`);
  }
  for (const [label, key, via] of [["capture", CAPTURE_KEY, "header"], ["capture, in the URL", CAPTURE_KEY, "query"], ["forwarder", FORWARD_KEY, "header"], ["wrong", "not-a-key", "header"], ["missing", null, "header"]] as const) {
    const r = await health(key, via);
    assert(r.status === 200 && r.body === "ok", `a ${label} key gets \`ok\` and nothing else (${JSON.stringify(r.body.slice(0, 40))})`);
  }
}

console.log("\n[8c] A forwarder key beside a client's key is passed over at every route the MCP server answers — the client's key is the caller (SMD-2284)");
{
  // presentedKeys() tries x-brain-key before x-access-key, so the forwarder is
  // tried first: a route admitting it would take it for the caller and answer
  // as a key that may do nothing (`ok`, or no tools). Each of index.ts's five
  // authenticateRequest sites, held by the answer the client's key gets alone.
  const send = (path: string, method: string, headers: Record<string, string>) => fetch(`${BASE}${path}`, { method, headers });
  const shape = async (r: Response) => ({ status: r.status, type: r.headers.get("content-type") ?? "", body: await r.text() });
  const JOB = "00000000-0000-4000-8000-000000000000";
  for (const [path, method, client] of [["/health", "GET", READ_KEY], ["/worker-status", "GET", READ_KEY], ["/worker-retry-failed", "POST", WRITE_KEY], [`/jobs/${JOB}`, "GET", READ_KEY]] as const) {
    const alone = await shape(await send(path, method, { "x-access-key": client }));
    const beside = await shape(await send(path, method, { "x-brain-key": FORWARD_KEY, "x-access-key": client }));
    assert(alone.body !== "ok" && beside.status === alone.status && beside.type === alone.type && beside.body !== "ok",
      `${method} ${path}: a forwarder before the client's key answers as the client's key alone (${alone.status} ${alone.type.split(";")[0]}; beside ${beside.status} ${JSON.stringify(beside.body.slice(0, 40))})`);
  }
  const r = await fetch(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-brain-key": FORWARD_KEY, "x-access-key": READ_KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
  });
  const t = await r.text();
  const line = t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  const tools = ((JSON.parse(line).result?.tools ?? []) as { name: string }[]).map((x) => x.name).sort();
  assert(tools.join() === [...visibleToolNames({ scope: "read" })].sort().join(), `the MCP endpoint: a forwarder before a read key lists the read tools (${tools.length})`);
}

console.log("\n[8d] Each keyed HTTP mirror admits exactly the keys its tool's manifest scope admits (SMD-1931)");
{
  // The mirrors ask mayCall for the tool they mirror, as the MCP registration
  // and the REST core do: a key the tool's group refuses is shown `ok` and
  // nothing else, a key it admits gets an answer of the mirror's own.
  const JOB = "00000000-0000-4000-8000-000000000000";
  const MIRRORS = [["/health", "GET", "brain_info"], ["/worker-status", "GET", "worker_status"], ["/worker-retry-failed", "POST", "retry_failed"], ["/worker-release-leases", "POST", "release_stale_leases"], ["/worker-run", "POST", "run_worker"], [`/jobs/${JOB}`, "GET", "job_status"]] as const;
  for (const [path, method, tool] of MIRRORS) {
    for (const [scope, key] of [["read", READ_KEY], ["capture", CAPTURE_KEY], ["write", WRITE_KEY]] as const) {
      const r = await fetch(`${BASE}${path}`, { method, headers: { "x-brain-key": key, "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      const shown = (await r.text()) === "ok";
      assert(shown === !mayCall({ scope }, tool), `${method} ${path}: a ${scope} key is ${mayCall({ scope }, tool) ? "answered" : "shown only ok"}, as ${tool}'s scope says`);
    }
  }
}

console.log("\n[9] Rejection still uses the JSON-RPC envelope");
{
  const r = await fetch(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-brain-key": "not-a-key" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
  });
  assert(r.status === 200, "wrong key → HTTP 200, not 401");
  const b = await r.json();
  assert(b?.error?.code === -32001, "…carrying -32001");
  assert(b?.id === 7, "…and echoing the id");
  assert(!JSON.stringify(b).includes("laptop"), "the response does not disclose configured key names");
}

console.log("\n[10] The audit actor is serialised in the shape the trigger reads");
{
  /**
   * The trigger reads `actor->>'agent_id'`; the TypeScript field is `agentId`.
   * Passing the object through unchanged type-checks, runs without error, and
   * writes NULL into canonical_agent_id on every row — a failure nobody sees
   * until they query the column. This is the translation that prevents it.
   */
  const full = actorPayload({ name: "laptop", via: "open-brain", agentId: "abc-123" });
  assert(full?.agent_id === "abc-123", "agentId is emitted as agent_id");
  assert(!("agentId" in (full ?? {})), "…and the camelCase form is not also present");
  assert(full?.name === "laptop" && full?.via === "open-brain", "name and via — the door, 046's origin column — pass through");
  assert(!("source" in (full ?? {})), "…and no source: the trigger reads the row's own metadata.source since 046, so the server names none (SMD-1730)");

  // Absent, not null: the trigger's `actor - 'agent_id'` strips a missing key
  // cleanly, while an explicit null would land in actor_context as noise.
  const bare = actorPayload({ name: "laptop" });
  assert(!("agent_id" in (bare ?? {})), "no agent id means no agent_id key at all");
  assert(actorPayload(undefined) === null, "no actor at all serialises to null");
  // A forwarded write's carrier (SMD-2284): `act`, its id spelt as the trigger reads ids.
  const carried = actorPayload({ name: "hook", via: "open-brain-api", act: { name: "mcp-forwarder", agentId: "fwd-1" } });
  assert(JSON.stringify(carried?.act) === JSON.stringify({ name: "mcp-forwarder", agent_id: "fwd-1" }) && carried?.name === "hook", `act passes through with agent_id, the actor still the client's key (${JSON.stringify(carried)})`);
  const carriedBare = actorPayload({ name: "hook", act: { name: "mcp-forwarder" } });
  assert(JSON.stringify(carriedBare?.act) === JSON.stringify({ name: "mcp-forwarder" }) && !("act" in (bare ?? {})), "…an act with no id carries no agent_id key, and no act means no act key");
}

console.log("\n[11] An unreachable agent registry does not deny service");
{
  /**
   * Every request above ran the default store against DATABASE_URL at
   * 127.0.0.1:1, a port nothing listens on, so resolve_agent could never be called. Asserting it explicitly rather than
   * leaving it implied: a resolver that threw, or that treated a failed lookup
   * as a revocation, would have made all of [7] and [8] fail — but only this
   * line says that outcome was the point rather than a coincidence.
   */
  const tools = await toolsFor(WRITE_KEY, "header");
  assert(tools.includes("capture_thought"),
         "the full tool surface is served with no registry reachable");
}

console.log("\n[12] secretMatches — a secret the caller echoes, compared digest to digest");
{
  assert(secretMatches("s3cret", "s3cret"), "the same secret matches");
  assert(!secretMatches("s3cre", "s3cret") && !secretMatches("s3cret!", "s3cret"), "a prefix or an extension does not");
  assert(!secretMatches("S3CRET", "s3cret"), "case matters");
  assert(!secretMatches("", ""), "two empty strings are not a match");
  assert(!secretMatches(null, "s3cret") && !secretMatches("s3cret", undefined), "empty on either side is a refusal");
  assert(!secretMatches("undefined", undefined) && !secretMatches("null", null), "the literal spellings of nothing do not match nothing");
  assert(!secretMatches(hashKey("s3cret"), "s3cret"), "the digest is not the secret");
  assert(!secretMatches(12345, "12345") && !secretMatches({ secret: "s3cret" }, "s3cret"), "a value that is not a string is refused, not hashed");
}

console.log("\n[13] The ?key= form is read from the query alone, so a URL that will not parse is no 500 (SMD-2535)");
{
  // A URL that parses: the same parameters as its searchParams, in order.
  const parsable = [
    "http://h/mcp", "http://h/mcp?", "http://h/mcp?key=k", "http://h/?a=1&key=k&key=j", "http://h/mcp?key=a%20b+c",
    "http://h/mcp?key=%zz", "http://h/mcp?key=é&x=%E2%9C%93", "http://h/mcp?key=k#frag", "http://h/mcp#?key=k",
    "http://h/mcp?key=k?x=1", "http://h/mcp??key=k", "http://h/mcp???key=k", "http://h/a/b?key=&k2", "https://u:p@h:8443/mcp?key=k;x", "http://h/mcp?key='\"<>`",
  ];
  for (const u of parsable) {
    assert(queryOf(u).toString() === new URL(u).searchParams.toString(), `${u}: queryOf reads what searchParams does (${queryOf(u)} vs ${new URL(u).searchParams})`);
  }
  // A URL that will not: the query all the same, and no throw.
  for (const [u, key] of [["http://x:99999/mcp?key=k", "k"], ["http://[::1/mcp?key=k", "k"], ["http://brain.example.test:abc/mcp?key=k", "k"],
    ["/mcp?key=k", "k"], ["/mcp", null], ["http://::1:8000/mcp?key=k#x", "k"], ["/mcp#?key=k", null]] as const) {
    assert(queryOf(u).get("key") === key, `${u}: ?key= is ${JSON.stringify(key)}`);
  }
  // A throw is a failed row, not a crashed suite.
  const keysOf = (req: Request) => { try { return presentedKeys(req).join(); } catch (e) { return `threw ${(e as Error).message}`; } };
  const keys = keysOf(new RuntimeUrl("http://x:99999/mcp?key=from-url", { headers: { "x-brain-key": "from-header", authorization: "Bearer from-bearer" } }));
  assert(keys === "from-header,from-url,from-bearer", `presentedKeys under a Host the URL parser refuses: every form, in order (${keys})`);
  const none = keysOf(new RuntimeUrl("/mcp"));
  assert(none === "", `presentedKeys of a bare request target with no key: none, not a throw (${none})`);
}

console.log("\n[14] One reader of the key forms for both servers: KEY_HEADERS, bearerOf, headerKeys and presentedKeys (SMD-4736)");
{
  const at = (headers: Record<string, string>, url = "http://h/mcp") => new Request(url, { headers });
  assert(KEY_HEADERS.join() === "x-brain-key,x-access-key", `KEY_HEADERS: x-brain-key, then x-access-key (${KEY_HEADERS.join()})`);
  // The Bearer scheme in any case, one token, and nothing else.
  const bearers: [string | undefined, string | undefined][] = [
    ["Bearer abc", "abc"], ["bearer abc", "abc"], ["BEARER abc", "abc"], ["Bearer   abc", "abc"],
    ["Bearer\tabc", "abc"], ["Bearer a b", undefined], ["Bearer", undefined], ["Bearerabc", undefined], ["Basic abc", undefined],
    ["xBearer abc", undefined], [undefined, undefined],
  ];
  for (const [header, want] of bearers) {
    const got = bearerOf(at(header === undefined ? {} : { authorization: header }));
    assert(got === want, `bearerOf(${JSON.stringify(header)}) is ${JSON.stringify(want)} (${JSON.stringify(got)})`);
  }
  // Every form at once: the headers in KEY_HEADERS' order whatever order they were set in, then ?key= (presentedKeys alone), then the token.
  const all = at({ authorization: "Bearer t", "x-access-key": "a", "x-brain-key": "b" }, "http://h/mcp?key=q");
  assert(headerKeys(all).join() === "b,a,t", `headerKeys: x-brain-key, x-access-key, the bearer token, never ?key= (${headerKeys(all).join()})`);
  assert(presentedKeys(all).join() === "b,a,q,t", `presentedKeys: x-brain-key, x-access-key, ?key=, the bearer token (${presentedKeys(all).join()})`);
  // An empty form is no key; one key in every form is one key.
  const empty = at({ "x-brain-key": "", "x-access-key": "" }, "http://h/mcp?key=");
  assert(headerKeys(empty).length === 0 && presentedKeys(empty).length === 0, `empty headers and an empty ?key= are no key (${JSON.stringify([headerKeys(empty), presentedKeys(empty)])})`);
  const same = at({ "x-brain-key": "k", "x-access-key": "k", authorization: "Bearer k" }, "http://h/mcp?key=k");
  assert(headerKeys(same).join() === "k" && presentedKeys(same).join() === "k", `one key in every form is read once (${JSON.stringify([headerKeys(same), presentedKeys(same)])})`);
}

server.stop();

report();
