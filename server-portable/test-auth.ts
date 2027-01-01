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

import { authenticate, bearerOf, hashKey, headerKeys, KEY_HEADERS, parseKeyRecords, canCapture, canRead, canWrite, presentedKeys, queryOf, secretMatches, CLIENT_SCOPES, isClientScope, SCOPES, SERVICE_SCOPES } from "./auth.ts";
import { actorPayload } from "./store.ts";
import { createAssert, RuntimeUrl } from "../db/test-support.ts";
import { mcpClient, serveMcp } from "./test-support.ts";
import { mayCall, visibleToolNames, READ_TOOL_NAMES, UNLOCKS, WRITE_TOOL_NAMES, type ToolName, type ToolScope } from "./tools.ts";
import { recordedScope } from "./agents.ts";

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
// The run path's two (SMD-5499), no caller's either: n8n's run key and the coordinator's.
const RUN_KEY = "u".repeat(64);
const COORDINATE_KEY = "o".repeat(64);
const KEYS = [
  `laptop:write:${hashKey(WRITE_KEY)}`,
  `chatgpt:read:${hashKey(READ_KEY)}`,
  `session-hook:capture:${hashKey(CAPTURE_KEY)}`,
  `mcp-forwarder:forward:${hashKey(FORWARD_KEY)}`,
  `n8n-run:run:${hashKey(RUN_KEY)}`,
  `coordinator:coordinate:${hashKey(COORDINATE_KEY)}`,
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
  assert(good.keys.length === 6, "…yielding all six keys");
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
  assert(parseKeyRecords(KEYS).problems.length === 0, "six names with distinct digests still parse cleanly");

  const raw = parseKeyRecords(`laptop:write:${WRITE_KEY}`);
  assert(raw.problems.length > 0, "a raw key in the hash position is rejected");
  assert(/Store the HASH, not the key/.test(raw.problems[0]), "…with an explanation");
  assert(/keygen\.ts/.test(raw.problems[0]), "…and the command to mint one properly");

  assert(parseKeyRecords("laptop:admin:" + hashKey("x")).problems.some((p) => /expected read, write, capture, forward, run, coordinate$/.test(p)),
    "an unknown scope is rejected, naming the six");
  assert(parseKeyRecords("laptop:admin:" + hashKey("x")).keys.length === 0, "…and yields no key");
  assert(parseKeyRecords("no-colons").problems.some((p) => /name:scope:sha256/.test(p)),
    "a malformed entry is rejected");
  assert(parseKeyRecords(`a:read:${hashKey("1")},a:write:${hashKey("2")}`).problems.some((p) => /more than once/.test(p)),
    "a duplicate key name is rejected");

  const commented = parseKeyRecords(`# a comment\n${KEYS}\n\n`);
  assert(commented.keys.length === 6 && commented.problems.length === 0,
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
  assert(SCOPES.every((s) => isClientScope(s) !== SERVICE_SCOPES.includes(s as never)) && CLIENT_SCOPES.every((s) => SCOPES.includes(s)) && SERVICE_SCOPES.every((s) => SCOPES.includes(s)),
    "every scope is a caller's or a service's, never both, and each list draws only on SCOPES");
  assert(SERVICE_SCOPES.join() === "forward,run,coordinate" && CLIENT_SCOPES.join() === "read,write,capture", "…the three services' scopes and the three callers'");
  const f = authenticate(FORWARD_KEY, cfg, { admit: ["forward"] });
  assert(f?.name === "mcp-forwarder" && f?.scope === "forward", "…and resolves to its principal only where forward is asked for by name");
  assert(authenticate(WRITE_KEY, cfg, { admit: ["forward"] }) === null, "a client's key is no forwarder: a write key is refused where only forward is admitted");
  // The run path's two keys (SMD-5499): no caller's, like a forwarder's, and no server admits either yet.
  for (const [what, raw] of [["run", RUN_KEY], ["coordinate", COORDINATE_KEY]] as const) {
    assert(authenticate(raw, cfg) === null, `a ${what} key is NO principal to the vendored servers`);
    assert(authenticate(raw, cfg, { admit: CLIENT_SCOPES }) === null, `…nor to the core servers, which admit every caller's scope and not ${what}`);
    assert(authenticate(raw, cfg, { admit: ["forward"] }) === null, `…nor in the forwarder slot: a ${what} key is no forwarder`);
    assert(authenticate(raw, cfg, { admit: [what] })?.scope === what, `…and resolves to its principal only where ${what} is asked for by name`);
  }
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
  // A tool's group is a caller's scope: tsc fails this file if a service's scope could name one (SMD-5499).
  // @ts-expect-error a run scope names no tool
  const notAGroup: ToolScope = "run";
  void notAGroup;
  // The registry is sent no scope for a service's key, a caller's as presented (agents.ts; test-agents runs it on Postgres).
  assert(SCOPES.every((scope) => recordedScope({ name: "k", scope, keyHash: "h" }) === (isClientScope(scope) ? scope : undefined)),
    `recordedScope: none for forward, run and coordinate, a caller's scope as presented (${SCOPES.map((scope) => `${scope}→${recordedScope({ name: "k", scope, keyHash: "h" }) ?? "none"}`).join(", ")})`);
  for (const scope of ["run", "coordinate"] as const) {
    const s = { name: `the-${scope}`, scope, keyHash: hashKey(scope) } as const;
    assert(!canWrite(s) && !canRead(s) && !canCapture(s) && visibleToolNames({ scope }).length === 0, `${scope} scope may not write, read or capture, and unlocks no tool — it is no caller's (SMD-5499)`);
  }
  // canRead, canCapture and canWrite restate the hierarchy for callers without a
  // tool name and for auth.ts's copies, which have no manifest: each agrees with
  // UNLOCKS, tools.ts's one statement of it, for every scope (SMD-1931).
  for (const scope of SCOPES) {
    const p = { name: "k", scope, keyHash: "h" } as const;
    assert(canRead(p) === UNLOCKS[scope].includes("read") && canCapture(p) === UNLOCKS[scope].includes("capture") && canWrite(p) === UNLOCKS[scope].includes("write"),
      `${scope}: canRead, canCapture and canWrite say what UNLOCKS.${scope} unlocks`);
  }
}

console.log("\n[4b] keygen.ts mints every scope, and says what each is for (SMD-5499)");
{
  const keygen = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, `${import.meta.dir}/keygen.ts`, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const notes: Record<string, RegExp> = {
    read: /Read-only:/, capture: /Capture-only:/, write: /Write scope:/, forward: /Forward: this key calls no tool/,
    run: /Run: this key calls no tool[\s\S]*one\s+key per plugin/, coordinate: /Coordinate: this key calls no tool/,
  };
  for (const scope of SCOPES) {
    const r = keygen("--name", `k-${scope}`, "--scope", scope);
    const line = r.out.match(new RegExp(`k-${scope}:${scope}:([0-9a-f]{64})`));
    const others = Object.entries(notes).filter(([s, re]) => s !== scope && re.test(r.out)).map(([s]) => s);
    assert(r.code === 0 && line !== null && notes[scope].test(r.out) && others.length === 0,
      `keygen --scope ${scope}: a ${scope} line for MCP_ACCESS_KEYS, and the ${scope} note, no other scope's (exit ${r.code}${others.length ? `; also ${others.join(", ")}` : ""})`);
    if (scope === "coordinate") assert(/No stack needs it until the REST core sends a dispatch \(SMD-5503\), and a\n  release before the run and coordinate scopes fails its preflight/.test(r.out) && /for a stack whose coordinator dispatches runs/.test(r.out) && /The REST core reads it at that report alone \(SMD-5501\)/.test(r.out) && /it reads this key, itself,\n  from OB1_COORDINATE_KEY/.test(r.out) && /list it only with the dispatch key/.test(r.out) && !/Nothing reads it yet/.test(r.out) && !/Add this line/.test(r.out),
      `keygen --scope ${scope} gives its line for a stack whose coordinator dispatches runs, says where the REST core reads it and where the coordinator reads the key itself, and says to list it only with the dispatch key, since a release before the scopes would not start with it; never "Add this line"`);
    // A run key is listed for a plugin whose workflows provisioning loads, and for no other (SMD-5501, SMD-5502).
    else if (scope === "run") assert(/List it only for a plugin whose n8n workflows provisioning loads/.test(r.out) && /OB1_RUN_KEYS as <plugin>=<key>/.test(r.out) && /take the line out before\s+rolling back/.test(r.out) && !/Add this line|Do not list it yet|once runs are built|Nothing reads it yet/.test(r.out), `keygen --scope run says when its line is listed, where its key goes, and to take the line out before a rollback past the scope; never "Add this line", nor that nothing reads it`);
    else assert(/Add this line to MCP_ACCESS_KEYS/.test(r.out), `keygen --scope ${scope} says to add its line`);
  }
  const usage = keygen();
  assert(usage.code === 2 && usage.err.includes(`--scope ${SCOPES.join("|")}`), `keygen with no name: its usage line lists every scope (${usage.err.split("\n")[0]})`);
  const unknown = keygen("--name", "x", "--scope", "admin");
  assert(unknown.code === 2 && unknown.err.includes(SCOPES.join(", ")), `keygen --scope admin is refused, naming every scope (${unknown.err.trim()})`);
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
process.env.OPENROUTER_API_KEY = "stub";
process.env.MCP_ACCESS_KEYS = KEYS;
delete process.env.MCP_ACCESS_KEY;

// The MCP server as a REST client, the REST core behind it in this process (SMD-2287).
const { server, base: BASE } = await serveMcp(assert);

// A client with no key of its own: each request names its key, and whether it rides in the header or the URL.
const mcp = mcpClient(BASE, "");
/** The key in the URL goes after a `/`, as a connector's URL carries it. */
const viaKey = (key: string, via: "header" | "query") => ({ key, via, path: via === "query" ? "/" : "" });
async function toolsFor(key: string, via: "header" | "query"): Promise<string[]> {
  return ((await mcp.rpc("tools/list", {}, viaKey(key, via))).result?.tools ?? []).map((x) => x.name).sort();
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
  const b = await mcp.rpc("tools/call", { name: "search_thoughts", arguments: { query: "anything" } }, { key: CAPTURE_KEY });
  const msg = String(b.error?.message ?? (b.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join(" "));
  assert(b.error !== undefined || b.result?.isError === true, "search_thoughts through a capture key is an error");
  assert(/not found|unknown tool/i.test(msg), `…saying the tool does not exist for this key (${msg.slice(0, 80)})`);
  assert(!/ECONNREFUSED|connection/i.test(msg), "…and not a store error: the refusal came before any dial");
}

console.log("\n[7c] A forwarder key alone is no caller: the MCP server refuses it as it refuses a wrong key, header or URL (SMD-2284)");
{
  for (const via of ["header", "query"] as const) {
    const b = await mcp.rpc("tools/list", {}, viaKey(FORWARD_KEY, via));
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
  const listed = await mcp.rpc("tools/list", {}, { key: FORWARD_KEY, headers: { "x-access-key": READ_KEY } });
  const tools = (listed.result?.tools ?? []).map((x) => x.name).sort();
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

console.log("\n[15] The suites' MCP client: an answer holding no MCP message throws naming its status, its URL and its body, not Bun's JSON parse error (SMD-5361)");
{
  // A stack broken under a suite answers as this stub does: a 500, as the REST core did when a suite replaced
  // MCP_ACCESS_KEYS after the server loaded and so lost the forwarder's key (SMD-4327 review pass 2), an empty body, or
  // an SSE line that is not JSON. Each read as "JSON Parse error: Unexpected EOF" at a line of test-support.ts, and
  // nothing more. The key rides in the URL, which the error prints without its query string.
  const answers: Record<string, [number, string]> = {
    "/text": [500, "Internal Server Error"],
    "/empty": [500, ""],
    "/nothing": [200, ""],
    "/garbled": [200, 'event: message\ndata: {"jsonrpc": "2.0", "id"\n\n'],
  };
  const LONG = `<html>${"x".repeat(5000)}</html>`;
  const broken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
    const path = new URL(req.url).pathname;
    const [status, body]: [number, string] = path === "/long" ? [502, LONG] : (answers[path] ?? [404, "no such path"]);
    return new Response(body, { status });
  } });
  const client = mcpClient(`http://127.0.0.1:${broken.port}`, READ_KEY);
  /** What a request threw: its message, or "no throw". */
  const thrown = async (go: () => Promise<unknown>): Promise<string> => {
    try { await go(); return "no throw"; } catch (e) { return String((e as Error)?.message ?? e); }
  };
  for (const [path, [status, body]] of Object.entries(answers)) {
    const got = await thrown(() => client.rpc("tools/list", {}, { path, via: "query" }));
    assert(got.includes(`HTTP ${status} from POST ${client.base}${path},`) && got.endsWith(`body ${JSON.stringify(body)}`),
      `HTTP ${status} with ${body ? `the body ${JSON.stringify(body.slice(0, 30))}` : "an empty body"} throws naming the status, the URL and the body (${got})`);
    assert(!got.includes(READ_KEY) && !got.includes("key="), `…and neither the key the URL carried nor its query string (${path})`);
  }
  const long = await thrown(() => client.rpc("tools/list", {}, { path: "/long", via: "query" }));
  assert(long.includes(`HTTP 502 from POST ${client.base}/long, body "<html>xxx`) && long.length < 1000 && !long.includes("</html>"),
    `a long body is quoted by its start alone (${long.length} characters: ${long.slice(0, 120)})`);
  const called = await thrown(() => client.call("search_thoughts", { query: "anything" }, { path: "/text", via: "query" }));
  assert(called.startsWith("no MCP message in the answer to tools/call: HTTP 500 from POST") && !called.includes(READ_KEY),
    `call(), through result(), throws the same, naming tools/call (${called})`);
  broken.stop(true);
}

server.stop();

report();
