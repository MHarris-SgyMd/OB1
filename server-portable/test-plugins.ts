#!/usr/bin/env bun
/**
 * test-plugins.ts — plugins in the brain's contract, without a database
 * (SMD-2310): the manifests the tree holds and the ones it must refuse,
 * OB1_PLUGINS read into the enabled set, and an enabled plugin's operation as
 * both servers serve it — a REST route behind the scope gate over a stub core,
 * an OpenAPI entry with its output schema, a whoami entry, an MCP tool a key
 * sees only where its scope reaches — and a disabled one in none of them.
 * ctx.call reaches a core operation as the caller, within its operation's
 * bound (SMD-5498).
 *
 *   bun test-plugins.ts
 */

import { createHash } from "node:crypto";
import { createAssert } from "../db/test-support.ts";
import { hashKey, type Principal } from "./auth.ts";
import { unlocks, visibleToolNames } from "./tools.ts";
import { contextFor, enabledHooks, hookPrincipal, hookSecrets, loadPlugins, manifestProblems, pluginNames, pluginProblem, runHook, runOperation, toolNameOf } from "./core/plugins.ts";
import { hmacSha256Hex, isDeliveryId, onceById, verifyTimestamped, type HookRequest, type Once, type OnceDeferred, type OnceOptions, type PluginSql } from "./plugin-sdk.ts";
import { createCore, type Core } from "./core/index.ts";
import { ok as coreOk, refuse as coreRefuse } from "./core/refusal.ts";
import type { AgentOutcome } from "./agents.ts";
import { createRestApp } from "./rest/app.ts";
import { asLive, currentCallClass, setModelCallHook } from "./model-call.ts";
import { MODEL_LIMITS, pluginChat, type ModelAnswer } from "./core/model.ts";
import { resolveEmbedConfig } from "./embed.ts";
import { refusesEverything, resolveEgressPolicy } from "./egress.ts";
import { mcpUnderTest, servedByMcpServer } from "./test-support.ts";
import { definePlugin, ok, operation, refuse, z, type PluginContext, type PluginManifest } from "./plugin-sdk.ts";
import { PLUGINS } from "../plugins/registry.ts";
import { DECLARATIONS_FILE, DEFAULT_DEADLINE_S, declarationProblems, declaredWorkflows, RUN_DEADLINE_MAX_S, unmatchedWorkflows } from "./plugin-workflows.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginLoginPassword, pluginLoginUrl } from "../db/plugin-logins.mjs";

const { assert, report } = createAssert();

// The MCP server reads its environment once, at its first request: the
// example plugin enabled and three keys, one per client scope, before it is
// imported ([7]). No store: nothing below reaches one through it.
delete process.env.OB1_STORE;
delete process.env.DATABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.MCP_ACCESS_KEY;
process.env.OPENROUTER_API_KEY = "stub-openrouter";
process.env.OB1_PLUGINS = "example";
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");
process.env.MCP_ACCESS_KEYS = `r:read:${sha("read-raw")},w:write:${sha("write-raw")},c:capture:${sha("cap-raw")}`;

/** The example's tools a key of `scope` reaches: its manifest through the gate — what whoami and tools/list add to the core's. */
const exampleTools = (scope: "read" | "write" | "capture") => loadPlugins("example")[0].operations.filter((o) => unlocks({ scope }, o.scope)).map((o) => o.tool).sort();

/** A manifest with one operation, `fields` over a sound one. */
const withOp = (name: string, key: string, fields: Record<string, unknown> = {}): PluginManifest =>
  definePlugin({
    name,
    title: "T",
    description: "D",
    operations: { [key]: { title: "t", description: "d", scope: "read", method: "GET", path: `/${key.replace(/_/g, "-")}`, input: {}, output: {}, handler: async () => ok({}), ...fields } as never },
  });

console.log("\n[1] Manifests: the tree's are sound, and a malformed one is refused, naming what is wrong");
{
  assert(manifestProblems(PLUGINS).length === 0, `every plugin in plugins/registry.ts is sound (${manifestProblems(PLUGINS).join("; ")})`);
  assert(PLUGINS.some((p) => p.name === "example"), "the example plugin is in the registry");
  const cases: [string, PluginManifest[], RegExp][] = [
    ["a name with an upper-case letter", [withOp("Crm", "list")], /lower-case words joined by single hyphens/],
    ["a name with an underscore", [withOp("meal_plan", "list")], /lower-case words joined by single hyphens/],
    ["a name over 32 characters", [withOp("a".repeat(33), "list")], /at most 32/],
    ["two plugins of one name", [withOp("crm", "list"), withOp("crm", "add")], /two plugins share the name/],
    ["an operation key with a hyphen", [withOp("crm", "add-contact")], /lower-case words joined by single underscores/],
    ["a tool name the core holds", [withOp("list", "thoughts")], /list_thoughts is the core's/],
    ["two plugins one tool name", [withOp("a-b", "c"), withOp("a", "b_c")], /a_b_c is plugin "a-b"'s/],
    ["a scope no key has", [withOp("crm", "list", { scope: "forward" })], /scope "forward" is not read, capture or write/],
    ["a run key's scope", [withOp("crm", "list", { scope: "run" })], /scope "run" is not read, capture or write/],
    ["a coordinate key's scope", [withOp("crm", "list", { scope: "coordinate" })], /scope "coordinate" is not read, capture or write/],
    ["a method no route takes", [withOp("crm", "list", { method: "PUT" })], /method "PUT"/],
    ["a path with a dot", [withOp("crm", "list", { path: "/a.b" })], /path "\/a.b"/],
    ["a path with no leading slash", [withOp("crm", "list", { path: "list" })], /path "list"/],
    ["a path field no input names", [withOp("crm", "get", { path: "/items/{id}" })], /\{id\} is no input field/],
    ["no operations", [definePlugin({ name: "crm", title: "T", description: "D", operations: {} })], /no operations/],
    ["no title", [withOp("crm", "list", { title: " " })], /a title and a description are required/],
    ["no handler", [withOp("crm", "list", { handler: undefined })], /no handler/],
    ["a page path with a field", [{ ...withOp("crm", "list"), gui: { pages: [{ path: "/items/{id}", label: "Items" }] } }], /a page's path is segments of lower-case words and hyphens/],
    ["two pages on one path", [{ ...withOp("crm", "list"), gui: { pages: [{ path: "/items", label: "A" }, { path: "/items", label: "B" }] } }], /two pages share the path/],
    ["a page label of two lines", [{ ...withOp("crm", "list"), gui: { pages: [{ path: "/items", label: "Items\nSecond" }] } }], /a label is one line of at most 40 characters/],
    ["a page label over 40 characters", [{ ...withOp("crm", "list"), gui: { pages: [{ path: "/items", label: "x".repeat(41) }] } }], /a label is one line of at most 40 characters/],
    ["a page that is no object", [{ ...withOp("crm", "list"), gui: { pages: [null as never] } }], /a page is \{ path, label \}/],
    ["a hook named with a slash", [{ ...withOp("crm", "list"), hooks: { "a/b": { description: "d", handler: async () => ({ status: 200 }) } } }], /a hook's name is lower-case words joined by single hyphens/],
    ["a hook with no handler", [{ ...withOp("crm", "list"), hooks: { inbound: { description: "d" } as never } }], /hook "inbound": no handler/],
    ["a hook with no description", [{ ...withOp("crm", "list"), hooks: { inbound: { description: " ", handler: async () => ({ status: 200 }) } } }], /hook "inbound": a description is required/],
    // Declared calls (SMD-5498): core operations alone, each once, each within the declarer's own scope.
    ["a call that is no core operation", [withOp("crm", "list", { calls: ["drop_everything"] as never })], /calls names "drop_everything", which is no core operation/],
    ["a call named twice", [withOp("crm", "list", { scope: "read", calls: ["fetch", "fetch"] })], /calls names fetch twice/],
    ["a read operation calling a capture", [withOp("crm", "list", { scope: "read", calls: ["capture_thought"] })], /calls capture_thought, which needs capture scope, past its own read scope/],
    ["a capture operation calling a read", [withOp("crm", "list", { scope: "capture", calls: ["fetch"] })], /calls fetch, which needs read scope, past its own capture scope/],
    ["calls that are no list", [withOp("crm", "list", { calls: "fetch" as never })], /calls is a list of core operations/],
    ["a hook calling a read", [{ ...withOp("crm", "list"), hooks: { inbound: { description: "d", calls: ["search_thoughts"], handler: async () => ({ status: 200 }) } } }], /hook "inbound": calls search_thoughts, which needs read scope, past its own capture scope/],
  ];
  for (const [label, manifests, want] of cases) {
    const problems = manifestProblems(manifests).join("; ");
    assert(want.test(problems), `${label} is refused (${problems || "no problem found"})`);
  }
  const twoRoutes = definePlugin({ name: "crm", title: "T", description: "D", operations: {
    a: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/{x}", input: { x: z.string() }, output: {}, handler: async () => ok({}) }),
    b: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/{y}", input: { y: z.string() }, output: {}, handler: async () => ok({}) }),
  } });
  assert(/its route GET \/items\/\{y\} matches a request operation "a"'s does/.test(manifestProblems([twoRoutes]).join()), "two operations on one method and path shape are refused");
  const shadowed = definePlugin({ name: "crm", title: "T", description: "D", operations: {
    by_id: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/{id}", input: { id: z.string() }, output: {}, handler: async () => ok({}) }),
    latest: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/latest", input: {}, output: {}, handler: async () => ok({}) }),
    other_method: operation({ title: "t", description: "d", scope: "write", method: "POST", path: "/items/latest", input: {}, output: {}, handler: async () => ok({}) }),
    deeper: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/latest/old", input: {}, output: {}, handler: async () => ok({}) }),
  } });
  const shadow = manifestProblems([shadowed]);
  assert(shadow.length === 1 && /"latest".*GET \/items\/latest matches a request operation "by_id"'s does/.test(shadow[0]), `a static segment a {field} would hide is refused, and only that: another method or depth is its own route (${shadow.join("; ")})`);
  const staticFirst = definePlugin({ name: "crm", title: "T", description: "D", operations: {
    latest: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/latest", input: {}, output: {}, handler: async () => ok({}) }),
    by_id: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/items/{id}", input: { id: z.string() }, output: {}, handler: async () => ok({}) }),
  } });
  assert(/"by_id".*matches a request operation "latest"'s does/.test(manifestProblems([staticFirst]).join()), "the same overlap declared the other way round is refused too: the static route first would hide the field's 'latest'");
  assert(/its path names \{id\} twice/.test(manifestProblems([withOp("crm", "get", { path: "/x/{id}/{id}", input: { id: z.string() } })]).join()), "a path naming one field twice is refused");
  assert(/\{id\} is optional or defaulted/.test(manifestProblems([withOp("crm", "get", { path: "/items/{id}", input: { id: z.string().optional() } })]).join()), "an optional path field is refused: MCP could call without it");
  assert(/\{id\} is optional or defaulted/.test(manifestProblems([withOp("crm", "get", { path: "/items/{id}", input: { id: z.string().default("x") } })]).join()), "a defaulted path field is refused too");
  assert(/is over 64 characters/.test(manifestProblems([withOp("a".repeat(32), "b".repeat(32))]).join()) && manifestProblems([withOp("a".repeat(31), "b".repeat(32))]).length === 0, "a tool name over 64 characters is refused, and one of 64 is sound");
  const numberPath = withOp("crm", "get", { path: "/items/{n}", input: { n: z.number().int() } });
  assert(/its path's \{n\} is not a string field/.test(manifestProblems([numberPath]).join()), "a path field that is not a string is refused: a segment is text, and REST could never reach it");
  const transformed = withOp("crm", "len", { output: { len: z.string().transform((s) => s.length) } });
  assert(/its output schema transforms/.test(manifestProblems([transformed]).join()), "an output schema that transforms is refused: MCP holds the answer to it again");
  assert(manifestProblems([withOp("crm", "get", { path: "/items/{id}", input: { id: z.string().uuid() }, output: { at: z.string().default("now") } })]).length === 0, "a string path field with a format, and an output default, are sound");
  // Review pass 1 of SMD-2287 PR 4a: what the MCP server, calling the REST core, would answer otherwise than index.ts.
  const plusOne = withOp("crm", "bump", { method: "POST", input: { n: z.number().transform((x) => x + 1), at: z.preprocess((v) => v, z.string()) } });
  assert(manifestProblems([plusOne]).length === 0, `an input that transforms is sound: the MCP server sends what its client sent, parsed once by the REST core (review pass 2) (${manifestProblems([plusOne]).join()})`);
  assert(/its input schema cannot be stated as JSON Schema/.test(manifestProblems([withOp("crm", "when", { method: "POST", input: { at: z.date() } })]).join()), "an input JSON Schema cannot state (a date) is refused, as tools/list states it");
  for (const [label, input, want] of [
    ["a nullable number", { n: z.number().nullable().optional() }, /its query field n is not text, a number or a boolean/],
    ["a union", { u: z.union([z.number(), z.string()]) }, /its query field u is not text, a number or a boolean/],
    ["an object", { o: z.object({ a: z.string() }) }, /its query field o is not text, a number or a boolean/],
    ["a list of numbers", { ids: z.array(z.number()).default([]) }, /its query field ids is a list of other than text/],
    ["a list of text with no default", { tags: z.array(z.string()).optional() }, /its query field tags is a list whose absence is not \[\] as \[\] is/],
    ["a name no query carries", { "a b": z.string() }, /its input field "a b" is no name a query string carries/],
  ] as const) {
    assert(want.test(manifestProblems([withOp("crm", "find", { input })]).join()), `a GET's ${label} is refused: a query string cannot carry it as given (${manifestProblems([withOp("crm", "find", { input })]).join() || "none"})`);
  }
  assert(manifestProblems([withOp("crm", "find", { method: "DELETE", input: { n: z.number().nullable() } })]).some((p) => /query field n/.test(p)), "…a DELETE's too");
  // Review pass 3: a URL field that takes a value of another type would get it back as another value.
  for (const [label, input, want] of [
    ["a coerce", { on: z.coerce.boolean() }, /its query field on has a coerce/],
    ["a catch", { n: z.number().catch(-1) }, /its query field n has a catch/],
    ["a list of text items that catch", { tags: z.array(z.string().catch("x")).default([]) }, /its query field tags has a catch/],
    // Review pass 4: steps a sample of values missed, and a transform that gives absent and [] apart.
    ["a preprocess keyed on one value", { on: z.preprocess((v) => (v === 1 ? true : v), z.boolean()) }, /its query field on has a preprocess/],
    ["a preprocess keyed on a decimal's text", { n: z.preprocess((v) => (typeof v === "string" && /^\d+\.\d{2}$/.test(v) ? Math.round(parseFloat(v) * 100) : v), z.number().int()) }, /its query field n has a preprocess/],
    ["a list of text items that preprocess", { tags: z.array(z.preprocess((v) => v ?? "none", z.string())).default([]) }, /its query field tags has a preprocess/],
    ["a list whose transform runs past its default", { tags: z.array(z.string()).transform((a) => (a.length ? a : ["all"])).default([]) }, /its query field tags is a list whose absence is not \[\] as \[\] is/],
  ] as const) {
    assert(want.test(manifestProblems([withOp("crm", "find", { input })]).join()), `a GET's ${label} is refused: it takes another type, which the query string would carry as another value (${manifestProblems([withOp("crm", "find", { input })]).join() || "none"})`);
  }
  assert(/its path's \{id\} has a preprocess/.test(manifestProblems([withOp("crm", "get", { path: "/items/{id}", input: { id: z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string()) } })]).join()), "a path field with a preprocess is refused: it takes a value of any type");
  const throwsOnAbsent = withOp("crm", "get", { path: "/items/{id}", input: { id: z.preprocess((v) => (v as string).trim(), z.string().min(1)) } });
  assert(/its path's \{id\} has a preprocess/.test(manifestProblems([throwsOnAbsent]).join()), "a step that throws on the load's own probe is refused in words, never a throw out of the check (review pass 4)");
  assert(manifestProblems([withOp("crm", "find", { input: { on: z.stringbool().default(false), q: z.string().trim().toLowerCase(), at: z.iso.datetime().optional() } })]).length === 0, "a GET's stringbool (a codec on text), trim and an ISO datetime: sound");
  assert(manifestProblems([withOp("crm", "put", { method: "POST", input: { on: z.coerce.boolean(), n: z.number().catch(-1), s: z.preprocess((v) => String(v), z.string()) } })]).length === 0, "the same steps in a POST's body, which JSON carries as given: sound");
  const queryable = withOp("crm", "find", { input: { q: z.string().trim(), n: z.number().int().optional(), on: z.boolean().default(false), kind: z.enum(["a", "b"]), tags: z.array(z.string()).default([]) } });
  assert(manifestProblems([queryable]).length === 0, `a GET's text, number, boolean, enum and defaulted list of text are sound, and an idempotent trim (${manifestProblems([queryable]).join()})`);
  assert(manifestProblems([withOp("crm", "put", { method: "POST", input: { n: z.number().nullable(), ids: z.array(z.number()), o: z.object({ a: z.string() }) } })]).length === 0, "a POST's body carries a nullable, a list of numbers and an object as JSON: sound");
  assert(toolNameOf("meal-planning", "add_recipe") === "meal_planning_add_recipe", "a tool name reads the plugin's hyphens as underscores");
}

console.log("\n[2] OB1_PLUGINS: the enabled set, in the tree's order; a name that is no plugin, or one named twice, refuses to start");
{
  assert(loadPlugins(undefined).length === 0 && loadPlugins("").length === 0 && loadPlugins(" , ").length === 0, "unset, empty or blank: none");
  assert(pluginNames(" example , ,") .join() === "example", "names are trimmed and blanks dropped");
  const [ex] = loadPlugins("example");
  const op = ex.operations[0];
  assert(ex.name === "example" && op.tool === "example_recent" && op.path === "/v1/plugins/example/recent" && op.scope === "read" && op.method === "GET", `the example's operation: ${op.tool} at ${op.method} ${op.path}, scope ${op.scope}`);
  assert(op.annotations.readOnlyHint === true, "a read operation is annotated read-only");
  assert(exampleTools("read").join() === "example_list_notes,example_recent" && exampleTools("write").join() === "example_add_note,example_list_notes,example_recent" && exampleTools("capture").length === 0,
    `the example's tools by scope: a read key its two reads, a write key all three, a capture key none (${exampleTools("read")} / ${exampleTools("write")} / ${exampleTools("capture")})`);
  assert(ex.operations.find((o) => o.key === "add_note")?.annotations.readOnlyHint === undefined, "a write operation carries no read-only hint");
  let thrown = "";
  try { loadPlugins("example,crm"); } catch (e) { thrown = (e as Error).message; }
  assert(thrown === `OB1_PLUGINS names "crm", which is no plugin in this build (known: ${PLUGINS.map((p) => p.name).join(", ")})`, `a name that is no plugin throws, naming it and the known ones, the registry's (${thrown})`);
  thrown = "";
  try { loadPlugins("example,example"); } catch (e) { thrown = (e as Error).message; }
  assert(/names "example" twice/.test(thrown), `a name given twice throws (${thrown})`);
  thrown = "";
  try { loadPlugins("", [withOp("Bad", "x")]); } catch (e) { thrown = (e as Error).message; }
  assert(/a plugin manifest is malformed/.test(thrown), "a malformed manifest in the tree throws even when no plugin is enabled");
  assert(pluginProblem("nope") !== null && pluginProblem("example") === null && pluginProblem(undefined) === null, "pluginProblem: the throw as a sentence, null when sound");
  // A plugin's login role's URL (SMD-2756): its user the plugin's own login, its password the HMAC of
  // that login's name under the secret, and a URL with no host refused — the parser ignores a user set
  // on one, and the connection would be the server's own role.
  const secret = "a%41b@c:d/e#f?g&h=i";
  const login = new URL(pluginLoginUrl("postgres://postgres:x@db:5432/openbrain?sslmode=disable", "my-plugin", secret));
  const derived = new Bun.CryptoHasher("sha256", secret).update("ob1_plugins_my_plugin").digest("hex");
  assert(login.username === "ob1_plugins_my_plugin" && login.password === derived && pluginLoginPassword(secret, "my-plugin") === derived && login.host === "db:5432" && login.search === "?sslmode=disable",
    "the login URL: the user the plugin's own login, the password the HMAC of its name under the secret, the rest kept");
  const other = new URL(pluginLoginUrl("postgres://postgres:x@db:5432/openbrain", "other", secret));
  assert(other.username === "ob1_plugins_other" && other.password !== login.password && /^[0-9a-f]{64}$/.test(other.password) && pluginLoginPassword(`${secret}x`, "my-plugin") !== derived,
    "another plugin's login has a password of its own, and another secret gives another password");
  // Trimmed, as the server's trimmedEnv reads it: the migrator and canary.sh read the variable untrimmed (review pass 4).
  assert(pluginLoginPassword(` ${secret}\t\n`, "my-plugin") === derived && pluginLoginPassword(`${secret} `, "my-plugin") === pluginLoginPassword(secret, "my-plugin"),
    "whitespace around the secret derives the same password, so a quoted value with a stray space still matches the servers'");
  let noHost = "";
  try { pluginLoginUrl("postgres:///brain?host=/var/run/postgresql", "p", "s"); } catch (e) { noHost = (e as Error).message; }
  assert(/names no host/.test(noHost), `a URL with no host is refused, not left as the server's own login (${noHost})`);
  // That refusal is a plugin transaction's, not the store's start: a server on
  // such a URL with the password set still starts and serves the core.
  const { SqlStore } = await import("./store-sql.ts");
  let store: InstanceType<typeof SqlStore> | null = null;
  let built = "";
  try { store = new SqlStore("postgres:///brain?host=/var/run/postgresql", { pluginPassword: "p" }); } catch (e) { built = (e as Error).message; }
  let txSaid = "";
  if (store) await store.pluginTx("example", async () => 1).catch((e: Error) => { txSaid = e.message; });
  assert(store !== null && built === "" && /names no host/.test(txSaid), `the store builds; the plugin's transaction is refused, naming why (${built || txSaid})`);
  await store?.close();
}

// ── A stub core: each operation answers what the case below asks of it ──────
const calls: { name: string; principal: Principal; input: unknown }[] = [];
let answer: () => Promise<unknown> = async () => coreOk({ thoughts: [] });
const core = new Proxy({}, {
  get: (_t, prop) => async (principal: Principal, input: unknown) => {
    calls.push({ name: String(prop), principal, input });
    return answer();
  },
}) as unknown as Core;
const identity: AgentOutcome = { status: "ok", agentId: "agent-1" };
const lines: string[] = [];
const appWith = (raw: string | undefined, registry: readonly PluginManifest[] = PLUGINS) =>
  createRestApp({
    core,
    init: () => {},
    keys: () => ({ MCP_ACCESS_KEYS: `r:read:${hashKey("read-raw")},w:write:${hashKey("write-raw")},c:capture:${hashKey("cap-raw")},f:forward:${hashKey("fwd-raw")},u:run:${hashKey("run-raw")},o:coordinate:${hashKey("coord-raw")}` }),
    resolve: async () => identity,
    track: (run) => run(),
    log: (l) => lines.push(l),
    plugins: () => loadPlugins(raw, registry),
  });
const enabled = appWith("example");
const disabled = appWith(undefined);
const hit = (app: ReturnType<typeof appWith>, path: string, init: RequestInit & { key?: string } = {}) =>
  app.fetch(new Request(`http://api${path}`, { ...init, headers: { ...(init.key ? { "x-brain-key": init.key } : {}), ...(init.body ? { "content-type": "application/json" } : {}) } }));
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> });

console.log("\n[3] Enabled, the operation is in whoami for the scopes that reach it and in the OpenAPI document; disabled, in neither");
{
  for (const [key, scope, sees] of [["read-raw", "read", true], ["write-raw", "write", true], ["cap-raw", "capture", false]] as const) {
    const on = await json(await hit(enabled, "/v1/whoami", { key }));
    const ops = on.body.operations as string[];
    assert(ops.includes("example_recent") === sees, `a ${scope} key's whoami ${sees ? "lists" : "does not list"} example_recent`);
    const want = [...visibleToolNames({ scope }), ...exampleTools(scope)].sort();
    assert(JSON.stringify(ops) === JSON.stringify(want), `a ${scope} key's whoami is the core's operations and the plugin's it may call, sorted`);
    const off = await json(await hit(disabled, "/v1/whoami", { key }));
    assert(!(off.body.operations as string[]).includes("example_recent"), `disabled, a ${scope} key's whoami does not list it`);
  }
  type Doc = { paths: Record<string, Record<string, Record<string, unknown>>> };
  const on = (await (await hit(enabled, "/openapi.json")).json()) as Doc;
  const entry = on.paths["/v1/plugins/example/recent"]?.get as Record<string, unknown> | undefined;
  assert(entry?.operationId === "example_recent" && entry["x-ob1-scope"] === "read" && entry["x-ob1-plugin"] === "example", "enabled, the document lists the operation with its scope and plugin");
  assert(JSON.stringify(entry?.tags) === '["plugin:example"]', "under its plugin's tag");
  const params = (entry?.parameters ?? []) as { name: string; in: string; required: boolean }[];
  assert(params.length === 1 && params[0].name === "limit" && params[0].in === "query" && params[0].required === false, "its input as query parameters, a defaulted one not required");
  const success = ((entry?.responses as Record<string, { content?: { "application/json": { schema: { properties?: Record<string, unknown>; required?: string[] } } } }>)["200"]);
  const schema = success?.content?.["application/json"].schema;
  assert(schema?.properties && "thoughts" in schema.properties && JSON.stringify(schema.required) === '["thoughts"]', "its success is described by the output schema the manifest declares");
  const answers = Object.keys(entry?.responses as object).sort().join();
  assert(answers === "200,400,401,403,404,405,409,422,500,503", `its answers: the success, the caller's standing, its input, the plugin's refusals, a fault — no 501 (${answers})`);
  const off = (await (await hit(disabled, "/openapi.json")).json()) as Doc;
  assert(!Object.keys(off.paths).some((p) => p.startsWith("/v1/plugins/")), "disabled, the document has no plugin path");
  const ids = Object.values(on.paths).flatMap((m) => Object.values(m).map((o) => o.operationId));
  assert(new Set(ids).size === ids.length, "operationIds stay unique with a plugin's beside the core's");
  assert(on.paths["/v1/plugins"]?.get?.operationId === "plugins", "the document lists the plugin registry");
  // The GUI's nav registry: an enabled plugin, its pages, the operations of it the key may call.
  type Listed = { plugins: { name: string; title: string; pages: { path: string; label: string }[]; operations: string[] }[] };
  for (const [key, scope] of [["read-raw", "read"], ["write-raw", "write"]] as const) {
    const listed = (await (await hit(enabled, "/v1/plugins", { key })).json()) as Listed;
    const ex = listed.plugins.find((pl) => pl.name === "example");
    assert(listed.plugins.length === 1 && ex?.title === "Example plugin" && JSON.stringify(ex.pages) === '[{"path":"/notes","label":"Notes"}]', `a ${scope} key reads the enabled plugin and its nav page`);
    assert(JSON.stringify([...(ex?.operations ?? [])].sort()) === JSON.stringify(exampleTools(scope)), `with the operations of it a ${scope} key may call (${ex?.operations.join(", ") || "none"})`);
  }
  const forCapture = (await (await hit(enabled, "/v1/plugins", { key: "cap-raw" })).json()) as Listed;
  assert(forCapture.plugins.length === 0, "a capture key, which can call none of the example's operations, is listed no plugin: no nav entry to nothing it can use");
  const offList = (await (await hit(disabled, "/v1/plugins", { key: "read-raw" })).json()) as Listed;
  assert(offList.plugins.length === 0, "disabled, the registry lists nothing: the GUI's nav shows no page of it");
  assert((await hit(enabled, "/v1/plugins")).status === 401, "the registry needs a key");
  const post = await hit(enabled, "/v1/plugins", { key: "read-raw", method: "POST", body: "{}" });
  assert(post.status === 405 && /GET/.test(post.headers.get("allow") ?? ""), "a POST to the registry is a 405 naming GET");
}

console.log("\n[4] The operation over REST: the gate, the input held to its schema, the answer held to its output; disabled, no route");
{
  calls.length = 0;
  answer = async () => coreOk({ thoughts: [{ id: "t1", content: "secret words", metadata: { type: "idea" }, created_at: "2026-10-08T00:00:00.000Z", supersededBy: null }] });
  let r = await json(await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw" }));
  assert(r.status === 200 && JSON.stringify(r.body) === '{"thoughts":[{"id":"t1","type":"idea","created_at":"2026-10-08T00:00:00.000Z"}]}', `a read key → 200 and the value its output schema holds, no content (${JSON.stringify(r.body)})`);
  assert(calls.length === 1 && calls[0].name === "listThoughts" && calls[0].principal.name === "r" && (calls[0].input as { limit: number }).limit === 5, "it ran list_thoughts as the caller, with the schema's default limit");
  const line = JSON.parse(lines.at(-1) ?? "{}");
  assert(line.door === "api" && line.route === "/v1/plugins/example/recent" && line.tool === "example_recent" && line.agent === "r" && line.status === 200, `one request line, naming the operation's route and its tool (${lines.at(-1)})`);
  calls.length = 0;
  r = await json(await hit(enabled, "/v1/plugins/example/recent?limit=3", { key: "write-raw" }));
  assert(r.status === 200 && (calls[0].input as { limit: number }).limit === 3, "a write key → 200, a query field read as its number");
  calls.length = 0;
  r = await json(await hit(enabled, "/v1/plugins/example/recent", { key: "cap-raw" }));
  assert(r.status === 403 && r.body.code === "FORBIDDEN" && r.body.needs === "read" && calls.length === 0, `a capture key → 403 FORBIDDEN needs read, and nothing runs (${r.status} ${JSON.stringify(r.body)})`);
  r = await json(await hit(enabled, "/v1/plugins/example/recent"));
  assert(r.status === 401 && r.body.code === "UNAUTHORIZED", "no key → 401");
  // A service's key is no caller's at a plugin's route either: a forwarder's (SMD-2284), the coordinator's, which
  // nothing reads yet (SMD-5499), and a run key, read only beside a run's id (SMD-5501).
  for (const key of ["fwd-raw", "run-raw", "coord-raw"]) {
    r = await json(await hit(enabled, "/v1/plugins/example/recent", { key }));
    assert(r.status === 401 && r.body.code === "UNAUTHORIZED" && calls.length === 0, `${key} alone → 401, and nothing runs (${r.status} ${JSON.stringify(r.body)})`);
  }
  r = await json(await hit(enabled, "/v1/plugins/example/recent?limit=50", { key: "read-raw" }));
  assert(r.status === 400 && r.body.code === "REFUSED_INPUT" && calls.length === 0, `a limit past its schema → 400 REFUSED_INPUT (${JSON.stringify(r.body)})`);
  r = await json(await hit(enabled, "/v1/plugins/example/recent?colour=red", { key: "read-raw" }));
  assert(r.status === 400 && r.body.code === "REFUSED_INPUT", "a field the schema does not name → 400");
  r = await json(await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw", method: "POST", body: "{}" }));
  assert(r.status === 405 && r.body.code === "METHOD_NOT_ALLOWED", `a POST to a GET operation → 405 (${r.status})`);
  const head = await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw", method: "HEAD" });
  assert(head.status === 200 && (await head.text()) === "" && calls.length === 0, "a HEAD → 200, no body, and nothing runs");
  answer = async () => coreRefuse({ code: "REFUSED_SINCE", retryable: false, since: "x" } as never);
  r = await json(await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw" }));
  assert(r.status === 422 && r.body.code === "CORE_REFUSED" && r.body.retryable === false && /list_thoughts refused: REFUSED_SINCE/.test(String(r.body.message)), `the plugin's refusal → its status and code (${JSON.stringify(r.body)})`);
  const refusedLine = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  answer = async () => { throw new Error("the store is down"); };
  r = await json(await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw" }));
  assert(r.status === 500 && r.body.code === "FAILED" && r.body.message === "the store is down", `a fault → 500 FAILED with its message (${JSON.stringify(r.body)})`);
  const faultedLine = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert(refusedLine.status === 422 && refusedLine.code === "CORE_REFUSED" && faultedLine.status === 500 && faultedLine.code === "FAILED",
    `the plugin's refusal and its fault: each code on its line, set where it is answered (SMD-1849 PR 2c review pass 1) (${JSON.stringify([refusedLine, faultedLine])})`);
  answer = async () => coreOk({ thoughts: [] });
  r = await json(await hit(enabled, "/v1/plugins/example/nothing", { key: "read-raw" }));
  assert(r.status === 404 && r.body.code === "NO_ROUTE", "an operation the plugin does not have → 404 NO_ROUTE");
  r = await json(await hit(disabled, "/v1/plugins/example/recent", { key: "read-raw" }));
  assert(r.status === 404 && r.body.code === "NO_ROUTE", "disabled → 404 NO_ROUTE");
}

// A plugin of the suite's own, beside the example: a path field, a write
// operation that calls a core write, an answer its schema refuses and a
// refusal no client could read.
let handed: unknown = null;
const probe = definePlugin({
  name: "probe-kit",
  title: "Probe",
  description: "The suite's own plugin.",
  operations: {
    item: operation({
      title: "An item", description: "Echoes its path field.", scope: "read", method: "GET", path: "/items/{item_id}",
      input: { item_id: z.string(), verbose: z.boolean().default(false) }, output: { item_id: z.string(), verbose: z.boolean() },
      async handler(_ctx, input) { handed = input; return input.item_id === "gone" ? refuse(404, "ITEM_GONE", { item_id: input.item_id }) : ok(input); },
    }),
    // A read operation that tries a capture it does not declare (SMD-5498): refused for every key.
    note: operation({
      title: "Note", description: "Captures through the core.", scope: "read", method: "POST", path: "/notes",
      input: { text: z.string() }, output: { outcome: z.string() },
      async handler(ctx, { text }) {
        const r = await ctx.call("capture_thought", { content: text });
        return ok({ outcome: r.ok ? "captured" : r.refusal.code });
      },
    }),
    // A capture operation that declares its capture: served, within the capture scope whatever key called it.
    capture_note: operation({
      title: "Capture a note", description: "Captures through the core, declared.", scope: "capture", method: "POST", path: "/captured-notes",
      calls: ["capture_thought"],
      input: { text: z.string() }, output: { outcome: z.string() },
      async handler(ctx, { text }) {
        const r = await ctx.call("capture_thought", { content: text });
        return ok({ outcome: r.ok ? "captured" : r.refusal.code });
      },
    }),
    bad_input: operation({
      title: "Bad input", description: "Calls the core with input its schema refuses.", scope: "read", method: "POST", path: "/bad-input",
      calls: ["fetch"],
      input: {}, output: { outcome: z.string() },
      async handler(ctx) {
        const r = await ctx.call("fetch", { id: 7 } as never);
        return ok({ outcome: r.ok ? "fetched" : r.refusal.code });
      },
    }),
    wrong_shape: operation({
      title: "Wrong shape", description: "Answers what its schema refuses.", scope: "write", method: "POST", path: "/wrong-shape",
      input: {}, output: { count: z.number() },
      async handler() { return ok({ count: "three" } as never); },
    }),
    bad_refusal: operation({
      title: "Bad refusal", description: "Refuses with a status no client reads as one.", scope: "write", method: "POST", path: "/bad-refusal",
      input: {}, output: {},
      async handler() { return refuse(500 as never, "lower case"); },
    }),
    busy: operation({
      title: "Busy", description: "Refuses, claiming a retry would help.", scope: "read", method: "POST", path: "/busy",
      input: {}, output: {},
      async handler() { return refuse(409, "TRY_AGAIN", { retryable: true, message: "later" }); },
    }),
    outage: operation({
      title: "Outage", description: "Refuses 503: a service it needs did not answer (SMD-1992).", scope: "read", method: "POST", path: "/outage",
      input: {}, output: {},
      async handler() { return refuse(503, "PROVIDER_UNAVAILABLE", { retryable: false, base: "http://provider.invalid/v1" }); },
    }),
  },
});

console.log("\n[5] ctx.call: a core operation as the caller within the operation's bound — the calls it declares, the caller's scope intersected with the operation's (SMD-5498) — and the operation's schema");
{
  const ops = loadPlugins("probe-kit", [...PLUGINS, probe])[0].operations;
  const note = ops.find((o) => o.key === "note")!;
  const reader: Principal = { name: "r", scope: "read" } as Principal;
  const writer: Principal = { name: "w", scope: "write" } as Principal;
  calls.length = 0;
  let out = await runOperation(note, { core, principal: reader }, { text: "hello" });
  assert(out.ok && out.value.outcome === "CALL_NOT_DECLARED" && calls.length === 0, `a read key cannot capture through a read operation that declares no capture: CALL_NOT_DECLARED, and the core never ran (${JSON.stringify(out)})`);
  answer = async () => coreOk({ id: "n1" });
  out = await runOperation(note, { core, principal: writer }, { text: "hello" });
  assert(out.ok && out.value.outcome === "CALL_NOT_DECLARED" && calls.length === 0, `nor can a write key: the operation declares no capture, whatever key calls it (${JSON.stringify(out)})`);
  const captureNote = ops.find((o) => o.key === "capture_note")!;
  out = await runOperation(captureNote, { core, principal: writer }, { text: "hello" });
  const seen = calls[0]?.principal as Principal | undefined;
  assert(out.ok && out.value.outcome === "captured" && calls.length === 1 && calls[0].name === "capture" && seen?.name === "w" && seen.scope === "capture",
    `a write key captures through a capture operation that declares it: the core sees the caller's name with the bound's capture scope, not the key's write (${JSON.stringify(seen)})`);
  assert((calls[0].input as Record<string, unknown>).content === "hello", "the core got the plugin's input");
  calls.length = 0;
  out = await runOperation(captureNote, { core, principal: reader }, { text: "hello" });
  assert(out.ok && out.value.outcome === "FORBIDDEN" && calls.length === 0, `a read key, which the route refuses before any handler, has no bound in a capture operation: FORBIDDEN, the core never ran (${JSON.stringify(out)})`);
  // A declaration past its own scope (the load refuses one in a manifest; a bound narrowed further, as a child run's would
  // be, reaches it). Asserted below, with the bare hook's call.
  const past = await contextFor("probe-kit", { core, principal: writer }, { scope: "read", calls: ["capture_thought"] }).call("capture_thought", { content: "x" });
  // ctx.bound says the bound: a write key in a read operation gets read and the declared calls; no bound where the key does not cover it.
  const boundOfWrite = contextFor("probe-kit", { core, principal: writer }, { scope: "read", calls: ["fetch"] }).bound;
  const boundOfNone = contextFor("probe-kit", { core, principal: reader }, { scope: "capture", calls: ["capture_thought"] }).bound;
  assert(JSON.stringify(boundOfWrite) === JSON.stringify({ scope: "read", calls: ["fetch"] }) && boundOfNone === null,
    `ctx.bound: a write key in a read operation is bound read with its declared calls; a read key in a capture operation has none (${JSON.stringify([boundOfWrite, boundOfNone])})`);
  // A context kept past its request (module state, a timer) calls nothing: runOperation closes it as the handler settles.
  let kept: PluginContext | null = null;
  const keeper = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { keep: operation({ title: "t", description: "d", scope: "capture", method: "POST", path: "/keep", calls: ["capture_thought"], input: {}, output: {}, async handler(ctx) { kept = ctx; return ok({}); } }) } });
  await runOperation(loadPlugins("probe-kit", [keeper])[0].operations[0], { core, principal: writer }, {});
  // Answered, never thrown: a rejection from a timer would go unhandled and stop the server (SMD-5498 PR 1 review pass 2).
  const lateAnswer = async (ctx: PluginContext | null) => { try { return JSON.stringify(await ctx?.call("capture_thought", { content: "after the request" })); } catch (e) { return `threw: ${(e as Error).message}`; } };
  const late = await lateAnswer(kept);
  // And when the handler throws after keeping it: closed all the same.
  kept = null;
  const thrower = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { keep: operation({ title: "t", description: "d", scope: "capture", method: "POST", path: "/keep", calls: ["capture_thought"], input: {}, output: {}, async handler(ctx) { kept = ctx; throw new Error("the handler failed"); } }) } });
  try { await runOperation(loadPlugins("probe-kit", [thrower])[0].operations[0], { core, principal: writer }, {}); } catch { /* the handler's fault, thrown on */ }
  const lateAfterThrow = await lateAnswer(kept);
  const closedAnswer = JSON.stringify({ ok: false, refusal: { code: "CONTEXT_CLOSED", retryable: false, call: "capture_thought" } });
  assert(late === closedAnswer && lateAfterThrow === closedAnswer && calls.length === 0,
    `a context kept past its request, its handler answered or thrown, is refused CONTEXT_CLOSED at its next ctx.call, never thrown, and the core never runs (${late} | ${lateAfterThrow})`);
  // A loaded hook that declares none, run as the REST core runs it: its declaration, not every call, reaches its ctx.call.
  const quietHook = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: {}, async handler() { return ok({}); } }) },
    hooks: { inbound: { description: "d", async handler(ctx) { const r = await ctx.call("capture_thought", { content: "a delivery" }); return { status: 200 as const, body: { code: r.ok ? "captured" : r.refusal.code } }; } } } });
  const hooked = await runHook(loadPlugins("probe-kit", [quietHook])[0].hooks[0], { core, secret: "s" }, { headers: {}, query: {}, body: new Uint8Array(), text: "" });
  assert(hooked.status === 200 && (hooked.body as { code?: string } | undefined)?.code === "CALL_NOT_DECLARED" && calls.length === 0,
    `a loaded hook that lists no calls, run through runHook, is refused its capture CALL_NOT_DECLARED, the core never ran (${JSON.stringify(hooked.body)})`);
  // The bare hook: a hook's principal through contextFor alone, declaring no calls.
  const bareHook = await contextFor("probe-kit", { core, principal: hookPrincipal("probe-kit") }, { scope: "capture", calls: [] }).call("capture_thought", { content: "x" });
  assert(!past.ok && past.refusal.code === "FORBIDDEN" && (past.refusal as { needs?: string }).needs === "capture" && !bareHook.ok && bareHook.refusal.code === "CALL_NOT_DECLARED" && calls.length === 0,
    `a call a read bound lists past its scope: FORBIDDEN, needs capture; a hook's undeclared capture: CALL_NOT_DECLARED; the core never ran (${JSON.stringify([past, bareHook])})`);
  calls.length = 0;
  out = await runOperation(ops.find((o) => o.key === "bad_input")!, { core, principal: writer }, {});
  assert(out.ok && out.value.outcome === "REFUSED_INPUT" && calls.length === 0, "input the core's schema refuses: REFUSED_INPUT, and the core never ran");
  let thrown = "";
  try { await runOperation(ops.find((o) => o.key === "wrong_shape")!, { core, principal: writer }, {}); } catch (e) { thrown = (e as Error).message; }
  assert(/probe_kit_wrong_shape answered a value its output schema refuses: count/.test(thrown), `an answer its output schema refuses is the plugin's fault, thrown (${thrown})`);
  // A step the load check cannot see — a pipe after a transform, a
  // preprocess that is not idempotent — changes the answer past its schema;
  // the MCP SDK would refuse what REST answered, so neither answers it.
  for (const [label, output, value] of [
    ["a transform piped into a typed schema", { v: z.string().transform((s) => s.length).pipe(z.number()) }, { v: "abc" }],
    ["a preprocess that is not idempotent", { v: z.preprocess((x) => `${String(x)}!`, z.string().max(3)) }, { v: "ab" }],
  ] as const) {
    const changing = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: output as never, async handler() { return ok(value as never); } }) } });
    thrown = "";
    try { await runOperation(loadPlugins("probe-kit", [changing])[0].operations[0], { core, principal: reader }, {}); } catch (e) { thrown = (e as Error).message; }
    assert(/changes into one it refuses/.test(thrown), `${label}: the held answer, held again, is refused — a fault on both transports (${thrown || "answered"})`);
  }
  thrown = "";
  try { await runOperation(ops.find((o) => o.key === "bad_refusal")!, { core, principal: writer }, {}); } catch (e) { thrown = (e as Error).message; }
  assert(/refused with status 500 and code "lower case"/.test(thrown), `a refusal at no refusal status, or with no code, is the plugin's fault (${thrown})`);
  // Each half of that rule alone: a refusal status with a bad code, and a good code at a status no refusal has.
  for (const [status, code] of [[500, "VALID_CODE"], [502, "VALID_CODE"], [404, "lower case"]] as const) {
    thrown = "";
    const oneOff = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "write", method: "POST", path: "/x", input: {}, output: {}, async handler() { return refuse(status as never, code); } }) } });
    try { await runOperation(loadPlugins("probe-kit", [oneOff])[0].operations[0], { core, principal: writer }, {}); } catch (e) { thrown = (e as Error).message; }
    assert(thrown.includes(`refused with status ${status} and code "${code}"`), `a refusal at ${status} with code ${JSON.stringify(code)} is the plugin's fault (${thrown || "answered"})`);
  }
  thrown = "";
  const ctxProbe = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "write", method: "POST", path: "/x", input: {}, output: {}, async handler(ctx) { await ctx.call("drop_everything" as never, {} as never); return ok({}); } }) } });
  try { await runOperation(loadPlugins("probe-kit", [ctxProbe])[0].operations[0], { core, principal: writer }, {}); } catch (e) { thrown = (e as Error).message; }
  assert(/"drop_everything" is no core operation/.test(thrown), "a name no core operation has is refused, not dispatched");
}

console.log("\n[6] Over REST: a path field decoded and held to the schema, a body read by its schema, a fault and a refusal as JSON");
{
  const app = appWith("probe-kit", [...PLUGINS, probe]);
  let r = await json(await hit(app, "/v1/plugins/probe-kit/items/a%20b?verbose=true", { key: "read-raw" }));
  assert(r.status === 200 && r.body.item_id === "a b" && r.body.verbose === true && (handed as { item_id: string }).item_id === "a b", `a path field decoded, a query boolean read (${JSON.stringify(r.body)})`);
  const itemLine = JSON.parse(lines.at(-1) ?? "{}");
  assert(itemLine.route === "/v1/plugins/probe-kit/items/:item_id" && itemLine.tool === "probe_kit_item", `the line names the route's template, its field spelled as a core route's, never the path given (${lines.at(-1)})`);
  r = await json(await hit(app, "/v1/plugins/probe-kit/items/%E0", { key: "read-raw" }));
  assert(r.status === 400 && r.body.code === "REFUSED_INPUT", "a path segment that does not decode → 400");
  r = await json(await hit(app, "/v1/plugins/probe-kit/items/x?item_id=y", { key: "read-raw" }));
  assert(r.status === 400 && /comes from the path/.test(JSON.stringify(r.body)), "a path field sent in the query → 400");
  r = await json(await hit(app, "/v1/plugins/probe-kit/items/gone", { key: "read-raw" }));
  assert(r.status === 404 && r.body.code === "ITEM_GONE" && r.body.item_id === "gone" && r.body.retryable === false && !("status" in r.body), `the plugin's refusal → its status, code and facts, not its status field (${JSON.stringify(r.body)})`);
  r = await json(await hit(app, "/v1/plugins/probe-kit/notes", { key: "read-raw", method: "POST", body: JSON.stringify({ text: "x", extra: 1 }) }));
  assert(r.status === 400 && r.body.code === "REFUSED_INPUT", "a body field the schema does not name → 400");
  r = await json(await hit(app, "/v1/plugins/probe-kit/wrong-shape", { key: "write-raw", method: "POST" }));
  assert(r.status === 500 && r.body.code === "FAILED" && /output schema refuses/.test(String(r.body.message)), "an answer its schema refuses → 500 FAILED");
  r = await json(await hit(app, "/v1/plugins/probe-kit/wrong-shape", { key: "read-raw", method: "POST" }));
  assert(r.status === 403 && r.body.needs === "write", "a write operation refuses a read key: 403 needs write");
  r = await json(await hit(app, "/v1/plugins/probe-kit/busy", { key: "read-raw", method: "POST" }));
  assert(r.status === 409 && r.body.code === "TRY_AGAIN" && r.body.retryable === false && r.body.message === "later", `a refusal at 400–422 is never retryable, whatever the plugin's facts say (${JSON.stringify(r.body)})`);
  const outage = await hit(app, "/v1/plugins/probe-kit/outage", { key: "read-raw", method: "POST" });
  const busyAgain = await hit(app, "/v1/plugins/probe-kit/busy", { key: "read-raw", method: "POST" });
  r = await json(outage);
  assert(r.status === 503 && r.body.code === "PROVIDER_UNAVAILABLE" && r.body.retryable === true && r.body.base === "http://provider.invalid/v1" && !("status" in r.body),
    `a 503 is the plugin's one retryable refusal, whatever its facts say, its facts beside it (${JSON.stringify(r.body)})`);
  assert(/^[1-9][0-9]*$/.test(outage.headers.get("retry-after") ?? "") && busyAgain.headers.get("retry-after") === null,
    `…sent with Retry-After, as the OpenAPI document's 503 says; a 409 with none (${outage.headers.get("retry-after")}, ${busyAgain.headers.get("retry-after")})`);
  lines.length = 0;
  await hit(app, "/v1/plugins/probe-kit/nothing-here", { key: "read-raw" });
  const unrouted = JSON.parse(lines.at(-1) ?? "{}");
  assert(unrouted.status === 404 && !("route" in unrouted) && !("tool" in unrouted), `a plugin path no operation takes logs as any unrouted request, not the wildcard (${lines.at(-1)})`);
}

console.log("\n[7] The MCP server: an enabled plugin's operation is a tool for the keys whose scope reaches it");
{
  // The MCP server over the REST core (SMD-2287 PR 4a).
  const worker = await mcpUnderTest();
  assert(servedByMcpServer(), "the server under test is the MCP server, the REST core behind it");
  const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const rpc = async (key: string, method: string, params: Record<string, unknown>) => {
    const r = await worker.fetch(new Request("http://mcp/mcp", { method: "POST", headers: { ...H, "x-brain-key": key }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    const text = await r.text();
    const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "null";
    return JSON.parse(line) as { result?: Record<string, unknown>; error?: { message: string } };
  };
  type Tool = { name: string; outputSchema?: { properties?: Record<string, unknown> }; annotations?: { readOnlyHint?: boolean } };
  for (const [key, scope, sees] of [["read-raw", "read", true], ["write-raw", "write", true], ["cap-raw", "capture", false]] as const) {
    const tools = ((await rpc(key, "tools/list", {})).result?.tools ?? []) as Tool[];
    const names = tools.map((t) => t.name).sort();
    const want = [...visibleToolNames({ scope }), ...exampleTools(scope)].sort();
    assert(JSON.stringify(names) === JSON.stringify(want), `a ${scope} key's tools/list is the core's and ${sees ? "example_recent" : "no plugin tool"} (${names.filter((n) => n.startsWith("example")).join() || "none"})`);
    if (sees) {
      const tool = tools.find((t) => t.name === "example_recent")!;
      assert(tool.outputSchema?.properties && "thoughts" in tool.outputSchema.properties && tool.annotations?.readOnlyHint === true, "with its output schema and the read-only hint");
    }
  }
  const call = await rpc("cap-raw", "tools/call", { name: "example_recent", arguments: {} });
  const refused = JSON.stringify(call);
  assert(/example_recent/.test(refused) && (call.error !== undefined || (call.result as { isError?: boolean })?.isError === true), `a capture key calling it is refused: the tool is not its (${refused.slice(0, 160)})`);
  // A read key's call reaches the operation, and its ctx.call reaches the
  // core: with no store configured, the core's own fault comes back as the
  // tool's error — the operation ran, through the server's registration.
  const ran = (await rpc("read-raw", "tools/call", { name: "example_recent", arguments: { limit: 2 } })).result as { isError?: boolean; content?: { text: string }[] } | undefined;
  assert(ran?.isError === true && /^Error: .*DATABASE_URL/.test(ran.content?.[0]?.text ?? ""), `a read key's call runs the operation through to the core, whose fault is the tool's error (${ran?.content?.[0]?.text?.slice(0, 120)})`);
  // What the operation threw is on its call's span by its kind alone (SMD-1849 PR 2c review pass 1).
  {
    const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const { setUpTelemetry } = await import("./otel-setup.ts");
    const exporter = new InMemorySpanExporter();
    const tracing = setUpTelemetry("open-brain-test", { exporter });
    let events: unknown;
    try {
      await rpc("read-raw", "tools/call", { name: "example_recent", arguments: { limit: 2 } });
      events = exporter.getFinishedSpans().find((sp) => sp.name === "execute_tool example_recent")?.events.map((e) => [e.name, Object.keys(e.attributes ?? {})]);
    } finally {
      await tracing.shutdown();
    }
    assert(JSON.stringify(events) === JSON.stringify([["exception", ["exception.type"]]]) || JSON.stringify(events) === JSON.stringify([["exception", ["exception.type", "ob1.fault.code"]]]),
      `a plugin tool's fault on its call's span: an exception event, its kind and at most a code (${JSON.stringify(events)})`);
  }
  // Its line says how the call ended, as a core tool's does (SMD-1849 PR 2b: a plugin call told its request nothing, so the line read `unrun`).
  const { useRequestLog } = await import("./telemetry.ts");
  const said: string[] = [];
  const before = useRequestLog((l) => said.push(l));
  try {
    await rpc("read-raw", "tools/call", { name: "example_recent", arguments: { limit: 2 } });
    await Bun.sleep(30);
  } finally {
    useRequestLog(before);
  }
  const lines = said.map((l) => JSON.parse(l) as Record<string, unknown>);
  const line = lines[0] ?? {};
  assert(said.length === 1 && line.tool === "example_recent" && line.outcome === "error" && line.code === "FAILED", `a plugin tool's call is on its line as it ended: \`error\` FAILED, not \`unrun\` (${said.join(" / ")})`);
  const bad = await rpc("read-raw", "tools/call", { name: "example_recent", arguments: { limit: 50 } });
  assert(JSON.stringify(bad).includes("limit") && (bad.error !== undefined || (bad.result as { isError?: boolean })?.isError === true), "an argument past its schema is refused before the operation runs");
}

console.log("\n[9] The MCP reply: the value as JSON text and as structured content the SDK holds to the output schema; a refusal its code and facts");
{
  const { renderPlugin } = await import("./render.ts");
  const okReply = renderPlugin({ ok: true, value: { item_id: "a", verbose: false } });
  assert(okReply.isError === undefined && okReply.content[0].text === '{"item_id":"a","verbose":false}' && JSON.stringify(okReply.structuredContent) === '{"item_id":"a","verbose":false}', "a success: the value's JSON, and the value as structured content");
  const no = renderPlugin({ ok: false, refusal: { status: 404, code: "ITEM_GONE", retryable: false, message: "gone", item_id: "a" } });
  assert(no.isError === true && no.content[0].text === "Refused: ITEM_GONE — gone" && JSON.stringify(no.structuredContent) === '{"code":"ITEM_GONE","retryable":false,"message":"gone","item_id":"a","text":"Refused: ITEM_GONE — gone"}', `a refusal: its code and message in the text, its facts beside it, no status (${JSON.stringify(no.structuredContent)})`);
  const later = renderPlugin({ ok: false, refusal: { status: 503, code: "PROVIDER_UNAVAILABLE", retryable: true, base: "http://provider.invalid/v1" } });
  assert(later.isError === true && later.content[0].text === "Refused: PROVIDER_UNAVAILABLE" && (later.structuredContent as { retryable?: unknown }).retryable === true && !("status" in (later.structuredContent as object)),
    `a 503 refusal on MCP: retryable, as on REST, its status not beside it (${JSON.stringify(later.structuredContent)})`);
  // The SDK's own check, as index.ts registers a tool: the answer runOperation
  // held to the output schema passes the SDK's second hold, a default filled.
  const { McpServer, WebStandardStreamableHTTPServerTransport } = await import("@modelcontextprotocol/server");
  const defaulted = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: {
    stamp: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/stamp", input: {}, output: { at: z.string().default("never"), n: z.number() }, async handler() { return ok({ n: 1 }); } }),
  } });
  const [op] = loadPlugins("probe-kit", [defaulted])[0].operations;
  // A server and a stateless transport for each request, as mcp-server/app.ts builds them: since SDK 2.3.0 a
  // stateless transport serves one request and a server one connection (SMD-4342).
  const transportFor = async () => {
    const server = new McpServer({ name: "probe", version: "1" });
    (server.registerTool as unknown as (n: string, s: unknown, h: (i: unknown) => Promise<unknown>) => unknown)(op.tool, { title: op.title, description: op.description, annotations: op.annotations, inputSchema: op.input, outputSchema: op.output },
      async (input) => renderPlugin(await runOperation(op, { core, principal: { name: "r", scope: "read" } as Principal }, input)));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport;
  };
  const send = async (id: number, method: string, params: unknown) => (await (await (await transportFor()).handleRequest(new Request("http://probe/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }))).json()) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  await send(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } });
  const stamped = await send(1, "tools/call", { name: "probe_kit_stamp", arguments: {} });
  assert(stamped.result?.isError !== true && JSON.stringify(stamped.result?.structuredContent) === '{"at":"never","n":1}', `the SDK takes the held answer, its default filled (${JSON.stringify(stamped.result)})`);
}

console.log("\n[10] Each server refuses to start on a name in OB1_PLUGINS that is no plugin");
// The MCP server's entry (SMD-2287 PR 6a, where index.ts was; it needs its forward key to get that far) and the REST core's.
for (const [entry, dir] of [["mcp-server/index.ts", `${import.meta.dir}/../mcp-server`], ["api.ts", import.meta.dir]]) {
  const p = Bun.spawnSync(["bun", "--no-env-file", entry.split("/").at(-1)!], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_PLUGINS: "example,nope", OB1_FORWARDER_KEY: "f".repeat(64) }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  const said = p.stderr.toString() + p.stdout.toString();
  assert(p.exitCode !== 0 && p.exitCode !== null && /"nope", which is no plugin/.test(said), `${entry} exits at its start, naming the name (exit ${p.exitCode}: ${said.match(/OB1_PLUGINS[^\n]*/)?.[0] ?? said.slice(0, 120)})`);
}

console.log("\n[8] Preflight: a name in OB1_PLUGINS that is no plugin fails the gate; a sound one is reported");
{
  const run = (plugins: string) => {
    const p = Bun.spawnSync(["bun", "--no-env-file", "preflight.ts", "--json"], { cwd: import.meta.dir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OB1_PLUGINS: plugins }, stdout: "pipe", stderr: "pipe" });
    const rows = JSON.parse(p.stdout.toString() || "{}") as { checks?: { name: string; status: string; detail: string }[] } | { name: string; status: string; detail: string }[];
    const list = Array.isArray(rows) ? rows : rows.checks ?? [];
    return { exit: p.exitCode, row: list.find((c) => c.name === "plugins") };
  };
  const bad = run("example,nope");
  assert(bad.exit !== 0 && bad.row?.status === "fail" && /"nope", which is no plugin/.test(bad.row.detail), `an unknown name fails the plugins row (${JSON.stringify(bad.row)})`);
  const hooksRow = (env: Record<string, string>) => {
    const p = Bun.spawnSync(["bun", "--no-env-file", "preflight.ts", "--json"], { cwd: import.meta.dir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
    const parsed = JSON.parse(p.stdout.toString() || "{}") as { checks?: { name: string; status: string; detail: string }[] } | { name: string; status: string; detail: string }[];
    return (Array.isArray(parsed) ? parsed : parsed.checks ?? []).find((c) => c.name === "plugin webhooks");
  };
  const noPlugin = hooksRow({ OB1_PLUGINS: "example", OB1_HOOKS: "crm" });
  assert(noPlugin?.status === "fail" && /"crm", which is no enabled plugin with a webhook/.test(noPlugin.detail), `OB1_HOOKS naming no enabled plugin with a webhook fails the plugin webhooks row (${JSON.stringify(noPlugin)})`);
  const noSecret = hooksRow({ OB1_PLUGINS: "example", OB1_HOOKS: "example" });
  assert(noSecret?.status === "warn" && /no secret for example/.test(noSecret.detail), `a served plugin with no secret warns (${JSON.stringify(noSecret)})`);
  const served = hooksRow({ OB1_PLUGINS: "example", OB1_HOOKS: "example", OB1_HOOK_SECRETS: "example=abc" });
  assert(served?.status === "ok" && !served.detail.includes("abc"), `a served plugin with its secret: ok, and the secret never printed (${JSON.stringify(served)})`);
  const good = run("example");
  assert(good.row?.status === "ok" && /example — enabled/.test(good.row.detail), `a sound name is reported enabled (${JSON.stringify(good.row)})`);
}

console.log("\n[11] Webhooks: served only for a plugin OB1_HOOKS names, POST alone, the body bounded, the handler's verification and its capture as the hook's own caller");
{
  // Which hooks are served, and their secrets.
  const enabledEx = loadPlugins("example");
  assert(enabledHooks(enabledEx, undefined).length === 0, "OB1_HOOKS unset: no webhook served");
  assert(JSON.stringify(enabledHooks(enabledEx, "example").map((h) => h.path)) === '["/hooks/example/capture"]', "OB1_HOOKS=example: the example's capture hook, at /hooks/example/capture");
  let thrown = "";
  try { enabledHooks(enabledEx, "crm"); } catch (e) { thrown = (e as Error).message; }
  assert(/OB1_HOOKS names "crm", which is no enabled plugin with a webhook/.test(thrown), `a name that is no enabled plugin is refused (${thrown})`);
  thrown = "";
  try { enabledHooks(loadPlugins(undefined), "example"); } catch (e) { thrown = (e as Error).message; }
  assert(/no enabled plugin/.test(thrown), "a plugin in OB1_HOOKS but not OB1_PLUGINS is refused: no webhook without its plugin");
  const parsed = hookSecrets("example=abc=def  other=x");
  assert(parsed.problem === null && parsed.secrets.get("example") === "abc=def" && parsed.secrets.get("other") === "x", "OB1_HOOK_SECRETS: plugin=secret pairs by spaces, the first = the separator");
  assert(/entry 2 is not plugin=secret/.test(hookSecrets("example=a nosecret").problem ?? "") && /twice/.test(hookSecrets("a=1 a=2").problem ?? ""), "a pair with no = and a name given twice are refused, by position and not by text");
  assert(!(hookSecrets("example=topsecret oops").problem ?? "").includes("topsecret"), "a refusal never prints a secret");

  // Over REST.
  const SECRET = "hook-secret-0123";
  const faults: string[] = [];
  const hookApp = (hooksRaw: string | undefined, secretsRaw: string | undefined, withCore: Core = core) => createRestApp({
    core: withCore, init: () => {}, keys: () => ({ MCP_ACCESS_KEYS: `r:read:${hashKey("read-raw")}` }), resolve: async () => identity, track: (run) => run(), log: (l) => lines.push(l), faultLog: (l) => faults.push(l),
    plugins: () => loadPlugins("example"),
    hooks: () => ({ hooks: enabledHooks(loadPlugins("example"), hooksRaw), secrets: hookSecrets(secretsRaw).secrets }),
  });
  const on = hookApp("example", `example=${SECRET}`);
  const deliver = (app: ReturnType<typeof hookApp>, body: string, headers: Record<string, string> = {}, path = "/hooks/example/capture", method = "POST") =>
    app.fetch(new Request(`http://api${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : body }));
  const body = JSON.stringify({ text: "a thought from a webhook" });
  /** The example's signature: over "<timestamp>.<body>", the timestamp beside it (SMD-2755). */
  const sign = (data: string | Uint8Array, ts = Math.floor(Date.now() / 1000), key = SECRET) => ({
    "x-example-timestamp": String(ts),
    "x-example-signature": hmacSha256Hex(key, new Uint8Array([...new TextEncoder().encode(`${ts}.`), ...(typeof data === "string" ? new TextEncoder().encode(data) : data)])),
  });
  const signed = sign(body);
  calls.length = 0;
  answer = async () => coreOk({ id: "t-hook" });
  let r = await deliver(on, body, signed);
  const got = (await r.json()) as Record<string, unknown>;
  assert(r.status === 202 && got.id === "t-hook", `a signed delivery: 202 and the thought's id (${r.status} ${JSON.stringify(got)})`);
  const capture = calls.find((c) => c.name === "capture");
  assert(capture?.principal.name === "hook:example" && capture.principal.scope === "capture" && (capture.input as { trust?: string; source?: string }).trust === "ingested" && (capture.input as { source?: string }).source === "example-hook", `it captured through the core as hook:example, capture scope, trust ingested (${JSON.stringify(capture?.principal)})`);
  const hookLine = JSON.parse(lines.at(-1) ?? "{}");
  assert(hookLine.method === "POST" && hookLine.route === "/hooks/example/capture" && hookLine.status === 202 && !("agent" in hookLine), `one request line, naming the hook's route, no key's name (${lines.at(-1)})`);
  // Through compose.api-public.yaml's /api, which strips its prefix and says so: no route, the handler never runs.
  calls.length = 0;
  r = await deliver(on, body, { ...signed, "x-forwarded-prefix": "/api" });
  assert(r.status === 404 && calls.length === 0, "a delivery that came through /api (X-Forwarded-Prefix): 404, the handler never ran — /api does not open /hooks");
  calls.length = 0;
  const code = async (res: Response) => ((await res.json()) as { code?: string }).code;
  r = await deliver(on, body, sign(body, undefined, "another"));
  assert(r.status === 401 && (await code(r)) === "BAD_SIGNATURE" && calls.length === 0, "a delivery signed with another secret: 401 BAD_SIGNATURE, and the core never ran");
  r = await deliver(on, body);
  assert(r.status === 401 && (await code(r)) === "NO_TIMESTAMP", "an unsigned delivery: 401");
  // Replays (SMD-2755): a recorded delivery verifies for the tolerance alone.
  const now = Math.floor(Date.now() / 1000);
  r = await deliver(on, body, sign(body, now - 301));
  assert(r.status === 401 && (await code(r)) === "STALE_DELIVERY" && calls.length === 0, "a delivery signed 301 s ago: 401 STALE_DELIVERY, and the core never ran");
  r = await deliver(on, body, sign(body, now + 310));
  assert(r.status === 401 && (await code(r)) === "STALE_DELIVERY" && calls.length === 0, "one dated 310 s ahead: 401 STALE_DELIVERY too (the 301 s edges are [12]'s, on a clock of its own)");
  r = await deliver(on, body, { ...sign(body, now - 301), "x-example-timestamp": String(now) });
  assert(r.status === 401 && (await code(r)) === "BAD_SIGNATURE" && calls.length === 0, "a stale delivery with its timestamp made fresh: 401 BAD_SIGNATURE — the time is signed");
  r = await deliver(on, body, { "x-example-signature": hmacSha256Hex(SECRET, body) });
  assert(r.status === 401 && (await code(r)) === "NO_TIMESTAMP" && calls.length === 0, "a sender that signs the body alone, as before SMD-2755, sends no timestamp: 401 NO_TIMESTAMP");
  r = await deliver(on, body, { "x-example-timestamp": String(now), "x-example-signature": hmacSha256Hex(SECRET, body) });
  assert(r.status === 401 && (await code(r)) === "BAD_SIGNATURE" && calls.length === 0, "a signature over the body alone, a timestamp beside it: 401 BAD_SIGNATURE — the time is not in what was signed");
  r = await deliver(on, "{not json", sign("{not json"));
  assert(r.status === 400, "a signed body that is not JSON: 400");
  const nul = JSON.stringify({ text: "a NUL \u0000 here", id: "evt-nul" });
  r = await deliver(on, nul, sign(nul));
  assert(r.status === 400 && (await code(r)) === "BAD_TEXT" && calls.length === 0, "text with a NUL, which Postgres will not store: 400 BAD_TEXT, before any claim or model call");
  for (const id of [7, "", "x".repeat(201), "a\u0000b", "\ud800", "has space", "é"]) {
    const withId = JSON.stringify({ text: "t", id });
    r = await deliver(on, withId, sign(withId));
    assert(r.status === 400 && (await code(r)) === "BAD_ID" && calls.length === 0, `a delivery id that is not 1 to 200 printable ASCII characters (${JSON.stringify(id).slice(0, 12)}): 400 BAD_ID, before any claim or capture`);
  }
  calls.length = 0;
  r = await deliver(hookApp("example", undefined), body, signed);
  assert(r.status === 503 && ((await r.json()) as { code?: string }).code === "HOOK_NOT_CONFIGURED" && calls.length === 0, "no secret for the plugin: the REST core refuses, 503, and the handler never runs");
  const unconfiguredLine = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert(unconfiguredLine.status === 503 && unconfiguredLine.code === "HOOK_NOT_CONFIGURED", `…its code on its line (SMD-1849 PR 2c review pass 1) (${lines.at(-1)})`);
  r = await deliver(hookApp(undefined, `example=${SECRET}`), body, signed);
  assert(r.status === 404 && calls.length === 0, "OB1_HOOKS unset: the webhook is no route, whatever is sent");
  r = await deliver(on, body, signed, "/hooks/example/nothing");
  assert(r.status === 404, "a hook the plugin does not have: 404");
  r = await deliver(on, body, {}, "/hooks/example/capture", "GET");
  assert(r.status === 405 && r.headers.get("allow") === "POST", "a GET of a webhook: 405, Allow POST");
  const big = JSON.stringify({ text: "x".repeat(1024 * 1024) });
  r = await deliver(on, big, sign(big));
  assert(r.status === 413 && calls.length === 0, "a body over 1 MiB: 413, before the handler reads it");
  const tooLargeLine = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  // A body whose sender is gone mid-read: 400, its code on the line too.
  const broken = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{\"text\":")); controller.error(new Error("the sender went away")); } });
  const brokenAnswer = await on.fetch(new Request("http://api/hooks/example/capture", { method: "POST", body: broken, headers: { "x-example-signature": "x" }, duplex: "half" } as RequestInit));
  const brokenLine = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert(tooLargeLine.status === 413 && tooLargeLine.code === "TOO_LARGE" && brokenAnswer.status === 400 && brokenLine.status === 400 && brokenLine.code === "REFUSED_INPUT",
    `a body over the limit and one cut off mid-read: TOO_LARGE and REFUSED_INPUT on their lines (SMD-1849 PR 2c review pass 1) (${JSON.stringify([tooLargeLine, brokenLine])})`);
  answer = async () => coreRefuse({ code: "REFUSED", retryable: false, reason: "x" } as never);
  r = await deliver(on, body, signed);
  assert(r.status === 422 && ((await r.json()) as { refused?: string }).refused === "REFUSED", "the core refusing the capture: the plugin's 422, naming the core's code");
  const handlerLine = JSON.parse(lines.at(-1) ?? "{}");
  assert(handlerLine.status === 422 && handlerLine.code === "CORE_REFUSED" && handlerLine.outcome === "refused", `a handler's own refusal: its code on the line, read from the JSON it answered (SMD-1849 PR 2c) (${lines.at(-1)})`);
  // The brain's embedding provider refusing the call (SMD-2892), any status: a 503 EMBEDDING_PROVIDER_REFUSED the sender
  // sends again once an operator mends it — a 422 from the provider too (the maintainer's call, 2026-11-12).
  for (const status of [401, 422] as const) {
    answer = async () => coreRefuse({ code: "EMBEDDING_PROVIDER_ERROR", retryable: false, reason: `provider_${status}`, detail: `it answered ${status}`, status, setting: "OB1_LLM_BASE_URL" } as never);
    r = await deliver(on, body, signed);
    const said = (await r.json()) as { code?: string; refused?: string };
    assert(r.status === 503 && said.code === "EMBEDDING_PROVIDER_REFUSED" && said.refused === "EMBEDDING_PROVIDER_ERROR", `the embedding provider answering ${status}: the example hook's 503 EMBEDDING_PROVIDER_REFUSED (${r.status} ${JSON.stringify(said)})`);
  }
  answer = async () => { throw new Error("store down at secret-host:5432"); };
  lines.length = 0;
  r = await deliver(on, body, signed);
  const fault = (await r.json()) as Record<string, unknown>;
  assert(r.status === 500 && fault.code === "FAILED" && !JSON.stringify(fault).includes("secret-host"), `a fault: 500 FAILED, and nothing of why to the anonymous sender (${JSON.stringify(fault)})`);
  assert(faults.length === 1 && faults[0] === "api hook /hooks/example/capture fault: store down at secret-host:5432", `the message goes to the fault log, one line (${JSON.stringify(faults)})`);
  const faultLine = JSON.parse(lines.at(-1) ?? "{}");
  assert(faultLine.status === 500 && faultLine.code === "FAILED" && !lines.some((l) => l.includes("secret-host")), `the request line says the 500 and FAILED, never the message (${lines.at(-1)})`);
  // A throw whose message is no string still has its fault line, and the sender is told FAILED alone (SMD-1849 PR 2c review pass 3).
  answer = async () => { throw { message: 42 }; };
  r = await deliver(on, body, signed);
  const oddFault = (await r.json()) as Record<string, unknown>;
  assert(r.status === 500 && JSON.stringify(oddFault) === JSON.stringify({ code: "FAILED", retryable: false }) && faults.at(-1) === "api hook /hooks/example/capture fault: 42",
    `a throw whose message is a number: FAILED alone to the sender, its fault line all the same (${JSON.stringify(oddFault)}; ${faults.at(-1)})`);
  // Its request's span has the throw's kind and code, never its message (SMD-1849 PR 2c): a webhook has no tool span of its own.
  {
    const { SpanKind } = await import("@opentelemetry/api");
    const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const { setUpTelemetry } = await import("./otel-setup.ts");
    const exporter = new InMemorySpanExporter();
    const tracing = setUpTelemetry("open-brain-api-test", { exporter });
    let spans: ReturnType<typeof exporter.getFinishedSpans> = [];
    try {
      answer = async () => { throw Object.assign(new TypeError("store down at secret-host:5432"), { code: "ECONNRESET" }); };
      await (await deliver(on, body, signed)).text();
      spans = exporter.getFinishedSpans();
    } finally {
      await tracing.shutdown();
    }
    const hookSpan = spans.find((sp) => sp.kind === SpanKind.SERVER);
    const events = hookSpan?.events ?? [];
    assert(hookSpan?.name === "POST /hooks/example/capture" && hookSpan.attributes["error.type"] === "FAILED" && events.length === 1 && events[0].name === "exception"
      && JSON.stringify(events[0].attributes) === JSON.stringify({ "exception.type": "TypeError", "ob1.fault.code": "ECONNRESET" }) && !JSON.stringify(spans.map((sp) => [sp.attributes, sp.events])).includes("secret-host"),
      `a webhook's fault on its request's span: the throw's kind and code, FAILED, nothing of the message (${JSON.stringify(spans.map((sp) => [sp.name, sp.events]))})`);
  }
  // Past the anonymous budget, a delivery whose signature the plugin verified still sends its span; one it refused does not (SMD-1849 PR 3a review pass 3, SMD-4083).
  {
    const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const { setUpTelemetry } = await import("./otel-setup.ts");
    const { ANONYMOUS_PER_MINUTE, flushTelemetry, startTelemetry, stopTelemetry, useBudgetClock } = await import("./telemetry.ts");
    const exporter = new InMemorySpanExporter();
    const savedEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const realClock = useBudgetClock(() => 60_000 * 1_000);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector.invalid:4318";
    const statuses: unknown[] = [];
    try {
      await startTelemetry("probe", () => {}, async () => ({ setUpTelemetry: () => setUpTelemetry("open-brain-api-test", { exporter }) }));
      answer = async () => coreOk({ id: "t-hook" });
      for (let i = 0; i < ANONYMOUS_PER_MINUTE + 1; i++) await (await deliver(on, body, {})).text();
      await (await deliver(on, body, sign(body))).text();
      await flushTelemetry();
      statuses.push(...exporter.getFinishedSpans().filter((sp) => sp.name === "POST /hooks/example/capture").map((sp) => sp.attributes["http.response.status_code"]));
    } finally {
      await stopTelemetry();
      useBudgetClock(realClock);
      if (savedEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = savedEndpoint;
    }
    assert(statuses.length === ANONYMOUS_PER_MINUTE + 1 && statuses.slice(0, -1).every((st) => typeof st === "number" && st >= 400) && statuses.at(-1) === 202,
      `past the minute's ${ANONYMOUS_PER_MINUTE}, the unsigned delivery the plugin refused sends no span, the signed one it accepted does (${JSON.stringify([statuses.length, statuses.at(-1)])})`);
  }
  // The answer's `verified`, not its status, keeps a delivery off the anonymous budget (SMD-4083): readwise's 200 to an
  // empty body (Readwise's Test Endpoint, which anyone can post) is held to it, a delivery carrying its secret is not;
  // a probe's 2xx that says nothing of its sender is held, its verified 400 is not.
  {
    const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
    const { InMemoryLogRecordExporter } = await import("@opentelemetry/sdk-logs");
    const { setUpTelemetry } = await import("./otel-setup.ts");
    const { ANONYMOUS_PER_MINUTE, flushTelemetry, startTelemetry, stopTelemetry, useBudgetClock } = await import("./telemetry.ts");
    const READWISE = "readwise-hook-secret-4083";
    const probe = definePlugin({ name: "probe-verified", title: "P", description: "D",
      operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: {}, handler: async () => ok({}) }) },
      hooks: {
        silent: { description: "Answers 202, saying nothing of its sender.", handler: async () => ({ status: 202, body: { accepted: true } }) },
        unverified: { description: "Answers 200, its sender not verified.", handler: async () => ({ status: 200, verified: false }) },
        vouched: { description: "Answers 400, its sender verified.", handler: async () => ({ status: 400, body: { code: "BAD_FIELD", retryable: false }, verified: true }) },
        odd: { description: "Answers a verified that is no boolean.", handler: async () => ({ status: 202, verified: "yes" as never }) },
      } });
    const registry = [...PLUGINS, probe];
    const names = "readwise,probe-verified";
    const verifiedFaults: string[] = [];
    const verifiedApp = createRestApp({ core, init: () => {}, keys: () => ({}), resolve: async () => identity, track: (run) => run(), log: () => {}, faultLog: (l) => verifiedFaults.push(l),
      plugins: () => loadPlugins(names, registry),
      hooks: () => ({ hooks: enabledHooks(loadPlugins(names, registry), names), secrets: new Map([["readwise", READWISE], ["probe-verified", "s"]]) }) });
    const post = async (path: string, text: string) => {
      const res = await verifiedApp.fetch(new Request(`http://api${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: text }));
      return { status: res.status, body: (res.status === 204 ? {} : await res.json()) as Record<string, unknown> };
    };
    // runHook hands the flag on as a boolean: left out or false is false, and a value of another type is the plugin's fault.
    const hooks = enabledHooks(loadPlugins(names, registry), names);
    const delivery = (text: string): HookRequest => ({ headers: {}, query: {}, body: new TextEncoder().encode(text), text });
    const run = (path: string, text = "{}") => runHook(hooks.find((h) => h.path === path)!, { core, secret: path.startsWith("/hooks/readwise/") ? READWISE : "s" }, delivery(text));
    const replies = [await run("/hooks/readwise/highlight", ""), await run("/hooks/readwise/highlight", JSON.stringify({ secret: READWISE, event_type: "readwise.highlight.updated" })),
      await run("/hooks/readwise/highlight", JSON.stringify({ secret: "another", event_type: "readwise.highlight.updated" })),
      await run("/hooks/probe-verified/silent"), await run("/hooks/probe-verified/unverified"), await run("/hooks/probe-verified/vouched")];
    assert(JSON.stringify(replies.map((r) => [r.status, r.verified])) === "[[200,false],[200,true],[401,false],[202,false],[200,false],[400,true]]",
      `runHook's reply carries the handler's verified, apart from its status: readwise's empty body 200 unverified, its secret-carrying ignored event 200 verified, a wrong secret 401 unverified; a probe's flagless 202 unverified, its verified 400 verified (${JSON.stringify(replies.map((r) => [r.status, r.verified]))})`);
    let oddThrown = "";
    try { await run("/hooks/probe-verified/odd"); } catch (e) { oddThrown = (e as Error).message; }
    assert(oddThrown === "/hooks/probe-verified/odd answered verified string: a webhook's verified is true, false or left out", `a verified that is no boolean is the plugin's fault, thrown (${oddThrown})`);
    const exporter = new InMemorySpanExporter();
    const logs = new InMemoryLogRecordExporter();
    const savedEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const realClock = useBudgetClock(() => 60_000 * 1_000);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector.invalid:4318";
    const sent = (path: string) => exporter.getFinishedSpans().filter((sp) => sp.name === `POST ${path}`).map((sp) => sp.attributes["http.response.status_code"]);
    const tests: number[] = [];
    const ignored: number[] = [];
    let wrongSecret = 0;
    let probes: number[] = [];
    let odd = 0;
    let readwiseSpans: unknown[] = [];
    let probeSpans: unknown[] = [];
    let records = 0;
    try {
      await startTelemetry("probe", () => {}, async () => ({ setUpTelemetry: () => setUpTelemetry("open-brain-api-test", { exporter, logs }) }));
      // More than a minute's budget of empty bodies, each answered 200 as Readwise's Test Endpoint needs.
      for (let i = 0; i < ANONYMOUS_PER_MINUTE + 5; i++) {
        const r = await post("/hooks/readwise/highlight", "");
        if (r.status === 200 && r.body.test === true) tests.push(r.status);
      }
      // Past the budget: deliveries carrying the secret, an event type it ignores, answered 200 and verified.
      for (let i = 0; i < 3; i++) {
        const r = await post("/hooks/readwise/highlight", JSON.stringify({ secret: READWISE, event_type: "readwise.highlight.updated" }));
        if (r.status === 200 && r.body.ignored === true) ignored.push(r.status);
      }
      wrongSecret = (await post("/hooks/readwise/highlight", JSON.stringify({ secret: "another", event_type: "readwise.highlight.updated" }))).status;
      probes = [(await post("/hooks/probe-verified/silent", "{}")).status, (await post("/hooks/probe-verified/unverified", "{}")).status, (await post("/hooks/probe-verified/vouched", "{}")).status];
      odd = (await post("/hooks/probe-verified/odd", "{}")).status;
      await flushTelemetry();
      readwiseSpans = sent("/hooks/readwise/highlight");
      probeSpans = [...sent("/hooks/probe-verified/silent"), ...sent("/hooks/probe-verified/unverified"), ...sent("/hooks/probe-verified/vouched"), ...sent("/hooks/probe-verified/odd")];
      records = logs.getFinishedLogRecords().length;
    } finally {
      await stopTelemetry();
      useBudgetClock(realClock);
      if (savedEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = savedEndpoint;
    }
    assert(tests.length === ANONYMOUS_PER_MINUTE + 5 && ignored.length === 3 && wrongSecret === 401 && JSON.stringify(probes) === "[202,200,400]" && odd === 500
      && JSON.stringify(verifiedFaults) === JSON.stringify(["api hook /hooks/probe-verified/odd fault: /hooks/probe-verified/odd answered verified string: a webhook's verified is true, false or left out"]),
      `the answers as before: ${ANONYMOUS_PER_MINUTE + 5} empty bodies 200 {test: true}, the secret's ignored events 200, a wrong secret 401; the probes 202, 200 and 400, and a verified that is no boolean FAILED, its fault line naming it (${JSON.stringify([tests.length, ignored.length, wrongSecret, probes, odd, verifiedFaults])})`);
    assert(readwiseSpans.length === ANONYMOUS_PER_MINUTE + 3 && readwiseSpans.every((st) => st === 200),
      `${ANONYMOUS_PER_MINUTE + 5} empty bodies to /hooks/readwise/highlight in a minute: held to the anonymous budget, ${ANONYMOUS_PER_MINUTE} sent; the 3 deliveries carrying the secret after it are not held, and the wrong secret's 401 is (${JSON.stringify([readwiseSpans.length, [...new Set(readwiseSpans)]])})`);
    assert(JSON.stringify(probeSpans) === "[400]" && records === ANONYMOUS_PER_MINUTE + 4,
      `past the budget, the flag decides, not the status: a 2xx that says nothing of its sender, or says unverified, sends no span; a verified 400 does; a log record for each sent span alone (${JSON.stringify([probeSpans, records])})`);
  }
  // A chunked body with no length, past the limit: cut as it arrives, never read whole.
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024).fill(32);
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; if (pulled > 64) controller.close(); else controller.enqueue(chunk); } });
  calls.length = 0;
  r = await on.fetch(new Request("http://api/hooks/example/capture", { method: "POST", body: stream, headers: { "x-example-signature": "x" }, duplex: "half" } as RequestInit));
  assert(r.status === 413 && pulled <= 20 && calls.length === 0, `a chunked body past 1 MiB: 413, cut after ${pulled} of 64 chunks, and the handler never ran`);
  // The bytes as sent: a BOM-prefixed body the sender signed verifies.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(body)]);
  answer = async () => coreOk({ id: "t-bom" });
  r = await on.fetch(new Request("http://api/hooks/example/capture", { method: "POST", body: bom, headers: { "content-type": "application/json", ...sign(bom) } }));
  assert(r.status === 202, `a body signed over its bytes, BOM and all, verifies (${r.status})`);
  // A delivery's id (SMD-2755), over a stand-in for the example's deliveries
  // table (test-plugins-sql runs the real one): claimed before the capture,
  // given back when the capture fails so the sender's retry runs; a resend of
  // a captured one runs nothing, and of one still running is told to retry.
  /** A thought id the stub core answers: a uuid, as onceById records. */
  const thought = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const claims = new Map<string, string | null>();
  /** Unfinished claims past their lease, which the next claim of the id takes. */
  const lapsed = new Set<string>();
  /** Each claim's claimed_at, as the claim returns it and the release matches it. */
  const claimedAt = new Map<string, string>();
  let tick = 0;
  let recordFails = false;
  /** The seconds the last prune and claim were bound: the window and the lease (SMD-2768). */
  let pruneBound: unknown[] = [];
  let leaseBound: unknown;
  const standIn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    const id = values[0] as string;
    if (q.startsWith("DELETE FROM deliveries WHERE claimed_at <")) return Promise.resolve((pruneBound = values, []));
    if (q.startsWith("INSERT INTO deliveries (id) VALUES (?) ON CONFLICT (id) DO UPDATE SET claimed_at = now() WHERE deliveries.thought_id IS NULL AND")) {
      leaseBound = values[1];
      if (!claims.has(id) || (claims.get(id) === null && lapsed.delete(id))) {
        const at = `t${++tick}`;
        return Promise.resolve((claims.set(id, null), claimedAt.set(id, at), [{ claimed: at }]));
      }
      return Promise.resolve([]);
    }
    if (q.startsWith("SELECT thought_id FROM deliveries WHERE id =")) return Promise.resolve(claims.has(id) ? [{ thought_id: claims.get(id) }] : []);
    if (q.startsWith("DELETE FROM deliveries WHERE id = ? AND thought_id IS NULL AND claimed_at = ?::timestamptz")) return Promise.resolve((claims.get(id) === null && claimedAt.get(id) === values[1] && claims.delete(id), []));
    if (q.startsWith("INSERT INTO deliveries (id, thought_id) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET thought_id =")) {
      if (recordFails) return Promise.reject(new Error("connection reset"));
      return Promise.resolve((claims.set(id, values[1] as string), []));
    }
    throw new Error(`the stand-in table has no answer for: ${q}`);
  };
  const tableCore = new Proxy({}, { get: (_t, prop) => (prop === "pluginTx" ? async (_p: string, fn: (sql: typeof standIn) => Promise<unknown>) => fn(standIn) : prop === "captureSeconds" ? () => 300 : (core as unknown as Record<string | symbol, unknown>)[prop]) }) as unknown as Core;
  const withIds = hookApp("example", `example=${SECRET}`, tableCore);
  const send = (id: string) => { const b = JSON.stringify({ id, text: `delivery ${id}` }); return deliver(withIds, b, sign(b)); };
  const captures = () => calls.filter((c) => c.name === "capture").length;
  calls.length = 0;
  answer = async () => coreOk({ id: thought(1) });
  r = await send("evt-1");
  assert(r.status === 202 && ((await r.json()) as { id?: string }).id === thought(1) && claims.get("evt-1") === thought(1), "a delivery with an id: 202, its id kept with its thought");
  assert(JSON.stringify(pruneBound) === '[660,360,""]' && leaseBound === 360, `its window eleven minutes, its lease the core's capture deadline (300 s here) and a minute, through the REST app (${JSON.stringify(pruneBound)}, ${leaseBound})`);
  r = await send("evt-1");
  const dup = (await r.json()) as { id?: string; duplicate?: boolean };
  assert(r.status === 200 && dup.id === thought(1) && dup.duplicate === true && captures() === 1, `the same delivery again: 200, the same thought, a duplicate — and capture ran once (${r.status} ${JSON.stringify(dup)}, ${captures()} captures)`);
  answer = async () => coreRefuse({ code: "REFUSED", retryable: false, reason: "x" } as never);
  r = await send("evt-2");
  assert(r.status === 422 && !claims.has("evt-2"), "a capture the core refuses gives its claim back");
  answer = async () => { throw new Error("embedder down"); };
  r = await send("evt-3");
  assert(r.status === 500 && !claims.has("evt-3"), "a capture that throws gives its claim back too");
  answer = async () => coreOk({ id: thought(2) });
  calls.length = 0;
  r = await send("evt-2");
  const retried = r.status;
  r = await send("evt-3");
  assert(retried === 202 && r.status === 202 && captures() === 2, `so the sender's retries run, and capture (${retried}, ${r.status}, ${captures()} captures)`);
  claims.set("evt-4", null);
  calls.length = 0;
  r = await send("evt-4");
  const busy = (await r.json()) as { code?: string; retryable?: boolean };
  assert(r.status === 409 && busy.code === "IN_FLIGHT" && busy.retryable === true && captures() === 0, `a delivery whose first is still running: 409 IN_FLIGHT, retryable, nothing run (${r.status} ${JSON.stringify(busy)})`);
  lapsed.add("evt-4");
  r = await send("evt-4");
  assert(r.status === 202 && captures() === 1 && claims.get("evt-4") === thought(2), `one whose claim outlived its lease — the server stopped mid-capture — is taken and captured (${r.status}, ${captures()} captures)`);
  recordFails = true;
  r = await send("evt-5");
  recordFails = false;
  assert(r.status === 202 && ((await r.json()) as { id?: string }).id === thought(2), `a capture whose record fails is still the sender's 202: the thought is there (${r.status})`);
  // A first attempt that outlives its lease and then fails gives back its own claim, not the retry's that took it.
  let failFirst: (e: Error) => void = () => {};
  answer = () => new Promise((_ok, fail) => { failFirst = fail; });
  const slow = send("evt-7");
  /** Waits for the stand-in to reach a state, and fails rather than hangs if the handler never gets there. */
  const until = async (what: string, done: () => boolean) => {
    for (let i = 0; !done(); i++) {
      if (i > 2000) throw new Error(`evt-7: ${what} never happened`);
      await Bun.sleep(1);
    }
  };
  await until("the first claim", () => claims.get("evt-7") === null);
  lapsed.add("evt-7");
  let finishRetry: (v: unknown) => void = () => {};
  answer = () => new Promise((ok) => { finishRetry = ok; });
  const retry = send("evt-7");
  await until("the retry's claim", () => !lapsed.has("evt-7"));
  failFirst(new Error("embedder timed out"));
  /** An answer awaited with a deadline, so a regression fails the suite rather than hanging it. */
  const within = (what: string, answer: Response | Promise<Response>) =>
    Promise.race([answer, Bun.sleep(5000).then(() => { throw new Error(`evt-7: ${what} never answered`); })]);
  r = await within("the first attempt", slow);
  assert(r.status === 500 && claims.has("evt-7") && claims.get("evt-7") === null, `the first attempt's late failure leaves the retry's claim standing (${r.status})`);
  finishRetry(coreOk({ id: thought(3) }));
  r = await within("the retry", retry);
  assert(r.status === 202 && claims.get("evt-7") === thought(3), `and the retry records its thought (${r.status})`);
  answer = async () => coreRefuse({ code: "SUPERSEDES_UNJUDGED", retryable: true, cause: "registry_away" });
  r = await send("evt-6");
  const later = (await r.json()) as { code?: string; retryable?: boolean; refused?: string };
  assert(r.status === 503 && later.retryable === true && later.refused === "SUPERSEDES_UNJUDGED" && !claims.has("evt-6"), `a refusal the core says is retryable: 503, retryable, the claim given back (${r.status} ${JSON.stringify(later)})`);
  answer = async () => coreOk({ thoughts: [] });
  // A handler's answer the REST core will not pass on.
  const odd = definePlugin({ name: "probe-kit", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: {}, handler: async () => ok({}) }) },
    hooks: { teapot: { description: "Answers a status no sender reads.", handler: async () => ({ status: 418 as never }) }, list: { description: "Answers an array.", handler: async () => ({ status: 200, body: [] as never }) } } });
  const oddApp = createRestApp({ core, init: () => {}, keys: () => ({}), resolve: async () => identity, track: (run) => run(), log: () => {},
    plugins: () => loadPlugins("probe-kit", [odd]), hooks: () => ({ hooks: enabledHooks(loadPlugins("probe-kit", [odd]), "probe-kit"), secrets: new Map([["probe-kit", "s"]]) }) });
  r = await oddApp.fetch(new Request("http://api/hooks/probe-kit/teapot", { method: "POST", body: "{}" }));
  assert(r.status === 500, "a hook answering a status no sender reads is the plugin's fault: 500");
  r = await oddApp.fetch(new Request("http://api/hooks/probe-kit/list", { method: "POST", body: "{}" }));
  assert(r.status === 500, "a hook answering a body that is no JSON object: 500");
}

console.log("\n[12] verifyTimestamped: the HMAC over prefix, timestamp, separator and body; a time outside the tolerance refused, and only once signed (SMD-2755)");
{
  const KEY = "8f42a73054b1749f8f58848be5e6502c";
  const at = 1_700_000_000;
  const req = (headers: Record<string, string>, text = '{"token":"x"}'): HookRequest => ({ headers, query: {}, body: new TextEncoder().encode(text), text });
  // Slack's documented example: v0=HMAC(secret, "v0:<ts>:<body>").
  const slack = { signatureHeader: "X-Slack-Signature", timestampHeader: "X-Slack-Request-Timestamp", prefix: "v0:", separator: ":", signaturePrefix: "v0=" };
  const slackBody = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
  const slackSent = req({ "x-slack-request-timestamp": "1531420618", "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503" }, slackBody);
  const slackAt = 1531420618 * 1000;
  const SLACK_DOC_SECRET = "8f742231b10e8888abcd99yyyzzz85a5"; // Slack's "Verifying requests from Slack" example, public
  assert(JSON.stringify(verifyTimestamped(slackSent, SLACK_DOC_SECRET, slack, slackAt)) === '{"ok":true,"timestamp":1531420618}', "Slack's documented signed request verifies in Slack's form, the header names in any case");
  assert(verifyTimestamped(slackSent, SLACK_DOC_SECRET, { ...slack, separator: "." }, slackAt).ok === false, "and not with another separator");
  assert(verifyTimestamped(slackSent, SLACK_DOC_SECRET, { ...slack, prefix: "" }, slackAt).ok === false, "nor without the v0: prefix");
  const v = (headers: Record<string, string>, now = at * 1000, tolerance?: number) => verifyTimestamped(req(headers), KEY, { signatureHeader: "x-sig", timestampHeader: "x-ts", ...(tolerance ? { toleranceSeconds: tolerance } : {}) }, now);
  const sig = (ts: string, text = '{"token":"x"}') => hmacSha256Hex(KEY, `${ts}.${text}`);
  assert(v({ "x-ts": String(at), "x-sig": sig(String(at)) }).ok, "the plain form: HMAC of <ts>.<body>, hex");
  assert(v({ "x-ts": String(at), "x-sig": sig(String(at)).toUpperCase() }).ok, "upper-case hex is the same signature");
  const reason = (x: ReturnType<typeof v>) => (x.ok ? "ok" : x.code);
  assert(reason(v({ "x-sig": sig(String(at)) })) === "NO_TIMESTAMP", "no timestamp: NO_TIMESTAMP");
  for (const ts of ["", "17e8", "-1", " 1700000000", "1700000000.5", "1".repeat(13)]) assert(reason(v({ "x-ts": ts, "x-sig": sig(ts) })) === "NO_TIMESTAMP", `a timestamp that is not Unix seconds, ${JSON.stringify(ts)}: NO_TIMESTAMP, though signed`);
  assert(reason(v({ "x-ts": String(at) })) === "BAD_SIGNATURE", "no signature: BAD_SIGNATURE");
  assert(reason(v({ "x-ts": String(at), "x-sig": sig(String(at + 1)) })) === "BAD_SIGNATURE", "a signature over another time: BAD_SIGNATURE");
  assert(reason(v({ "x-ts": String(at), "x-sig": sig(String(at), '{"token":"y"}') })) === "BAD_SIGNATURE", "a signature over another body: BAD_SIGNATURE");
  assert(reason(v({ "x-ts": String(at), "x-sig": `v0=${sig(String(at))}` })) === "BAD_SIGNATURE", "a prefix the scheme does not name: BAD_SIGNATURE");
  const old = String(at - 300);
  const soon = String(at + 300);
  assert(v({ "x-ts": old, "x-sig": sig(old) }).ok && v({ "x-ts": soon, "x-sig": sig(soon) }).ok, "300 s old, or 300 s ahead, the default tolerance: verified");
  const older = String(at - 301);
  assert(reason(v({ "x-ts": older, "x-sig": sig(older) })) === "STALE_DELIVERY", "301 s old: STALE_DELIVERY");
  const ahead = String(at + 301);
  assert(reason(v({ "x-ts": ahead, "x-sig": sig(ahead) })) === "STALE_DELIVERY", "301 s ahead of the clock: STALE_DELIVERY");
  assert(reason(v({ "x-ts": older, "x-sig": sig(older, "other") })) === "BAD_SIGNATURE", "a stale time on a delivery the secret did not sign: BAD_SIGNATURE, never STALE — the sender learns nothing of the clock");
  assert(v({ "x-ts": older, "x-sig": sig(older) }, at * 1000, 400).ok && reason(v({ "x-ts": String(at - 61), "x-sig": sig(String(at - 61)) }, at * 1000, 60)) === "STALE_DELIVERY", "the tolerance is the scheme's to set");
  let thrown = "";
  try { v({ "x-ts": String(at), "x-sig": sig(String(at)) }, at * 1000, -5); } catch (e) { thrown = (e as Error).message; }
  assert(/toleranceSeconds -5 is not a positive number/.test(thrown), "a tolerance that is no positive number is the plugin's fault: thrown");
}

console.log("\n[13] onceById: its lease the core's own capture deadline and a minute, so a raised OB1_LLM_TIMEOUT lengthens it; what it binds, gives back and refuses (SMD-2768)");
{
  /** captureSeconds as a core over `env` reads it: no store, which the deadline never asks for. */
  const deadline = (env: Record<string, string>) => createCore({ env: () => env as never, store: () => Promise.reject(new Error("no store")), door: "test" }).captureSeconds();
  assert(deadline({}) === 120, `by default one round of model calls at OB1_LLM_TIMEOUT's 120 s (${deadline({})})`);
  assert(deadline({ OB1_LLM_TIMEOUT: "600" }) === 600, `OB1_LLM_TIMEOUT=600: 600 s (${deadline({ OB1_LLM_TIMEOUT: "600" })})`);
  assert(deadline({ OB1_LLM_TIMEOUT: "600", OB1_CHUNK_CONTEXT: "on" }) === 1200, "with OB1_CHUNK_CONTEXT on, two rounds: a long text's windows are blurbed, then embedded");
  assert(deadline({ OB1_LLM_TIMEOUT: "10", OB1_JEV_BASE_URL: "http://jev:8080" }) === 31, "the genre tier's deadline, 30 s and 1 s for its one decision, when it is the longer");
  assert(deadline({ OB1_LLM_TIMEOUT: "10", OB1_CHUNK_CONTEXT: "on", OB1_JEV_BASE_URL: "http://jev:8080" }) === 31, "and with chunk context on, still the longer of the two: the tier runs beside both rounds, once");
  /** A handle that records each statement's bound values, and answers a claim with `claimed`. */
  const bound: { q: string; values: unknown[] }[] = [];
  let claimed: { claimed: string }[] = [{ claimed: "2026-10-09 20:00:00.123456+00" }];
  let reclaimed = false;
  const record = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    bound.push({ q, values });
    // A release finds its claim (RETURNING id) unless `reclaimed` says another took it.
    return Promise.resolve(q.includes("RETURNING claimed_at") ? claimed : q.startsWith("SELECT thought_id") ? [{ thought_id: null }] : q.startsWith("DELETE FROM deliveries WHERE id =") && !reclaimed ? [{ id: values[0] }] : []);
  }) as unknown as PluginSql;
  const db = { tx: <T>(fn: (sql: PluginSql) => Promise<T>) => fn(record) };
  const T1 = "00000000-0000-4000-8000-000000000001";
  const leaseOf = () => bound.find((b) => b.q.startsWith("INSERT INTO deliveries (id) VALUES"))?.values[1];
  const done = await onceById({ db, captureSeconds: deadline({ OB1_LLM_TIMEOUT: "600" }) }, "evt-1", async () => ({ value: "v", thoughtId: T1 }), { keepSeconds: 660 });
  assert(JSON.stringify(done) === '{"ran":"v"}' && leaseOf() === 660 && JSON.stringify(bound[0].values) === '[660,660,""]', `with OB1_LLM_TIMEOUT=600, the lease is 660 s, longer than one capture's model calls, and the prune keeps a claim that long (${leaseOf()}, ${JSON.stringify(bound[0].values)})`);
  assert(bound.at(-1)?.q.startsWith("INSERT INTO deliveries (id, thought_id)") === true && JSON.stringify(bound.at(-1)?.values) === `["evt-1","${T1}"]`, "the run's thought is recorded against its id");
  bound.length = 0;
  await onceById({ db, captureSeconds: 120.3 }, "evt-2", async () => ({ value: "v", thoughtId: null }), { keepSeconds: 660 });
  assert(leaseOf() === 181, `a fractional deadline is rounded up, whole seconds bound (${leaseOf()})`);
  assert(bound.at(-1)?.q.startsWith("DELETE FROM deliveries WHERE id = ? AND thought_id IS NULL AND claimed_at = ?::timestamptz") === true && JSON.stringify(bound.at(-1)?.values) === '["evt-2","2026-10-09 20:00:00.123456+00"]', "a run that hands back no thought gives back its own claim, by the claimed_at text the claim returned");
  bound.length = 0;
  await onceById({ db, captureSeconds: 120 }, "evt-3", async () => ({ value: "v", thoughtId: T1 }), { keepSeconds: 660, leaseSeconds: 30 });
  assert(leaseOf() === 30, "a lease the plugin names is its own");
  bound.length = 0;
  await onceById({ db, captureSeconds: 120 }, "evt-6", async () => ({ value: "v", thoughtId: T1 }), { keepSeconds: Infinity });
  assert(!bound.some((b) => b.q.startsWith("DELETE FROM deliveries WHERE claimed_at")) && leaseOf() === 180, "keepSeconds Infinity, for a sender that signs no time: nothing pruned, the lease as ever");
  bound.length = 0;
  let notUuid = "";
  try { await onceById({ db, captureSeconds: 120 }, "evt-7", async () => ({ value: "v", thoughtId: "U024BE7LH-1531420618" }), { keepSeconds: 660 }); } catch (e) { notUuid = (e as Error).message; }
  assert(/a uuid, or null/.test(notUuid) && !bound.some((b) => b.q.startsWith("DELETE FROM deliveries WHERE id = ?") || b.q.startsWith("INSERT INTO deliveries (id, thought_id)")),
    `a run that hands back no thought id of the core's (a sender's own id) is thrown, nothing recorded, and its claim kept: a resend is 409 until the lease, not run again (${notUuid})`);
  bound.length = 0;
  await onceById({ db, captureSeconds: 120 }, "Ev0123", async () => ({ value: "v", thoughtId: T1 }), { keepSeconds: 660, scope: "events" });
  const scoped = bound.find((b) => b.q.startsWith("DELETE FROM deliveries WHERE claimed_at"))?.values;
  assert(JSON.stringify(scoped) === '[660,180,"events"]' && bound.slice(1).every((b) => b.values[0] === "events Ev0123"),
    `a scope: its ids kept as "<scope> <id>", and its prune held to its own scope (${JSON.stringify(scoped)}, ${JSON.stringify(bound.slice(1).map((b) => b.values[0]))})`);
  claimed = [];
  const busy = await onceById({ db, captureSeconds: 120 }, "evt-4", async () => { throw new Error("never run"); }, { keepSeconds: 660 });
  assert(JSON.stringify(busy) === '{"inFlight":true}', `an id claimed and not yet captured: in flight, the run not called (${JSON.stringify(busy)})`);
  const refusedWith = async (id: string, captureSeconds: number, options: OnceOptions) => {
    try {
      // Untyped: these are the calls a plugin's types would refuse, made to see what onceById does with them.
      await (onceById as (...args: unknown[]) => Promise<unknown>)({ db, captureSeconds }, id, async () => ({ value: 0, thoughtId: null }), options);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  bound.length = 0;
  assert(/an id is 1 to 200/.test(await refusedWith("a b", 120, { keepSeconds: 660 })), "an id isDeliveryId refuses is the plugin's fault: thrown");
  assert(/keepSeconds 0 is not a number/.test(await refusedWith("evt-5", 120, { keepSeconds: 0 })) && /keepSeconds NaN is not a number/.test(await refusedWith("evt-5", 120, { keepSeconds: NaN }))
    && /leaseSeconds NaN is not a number/.test(await refusedWith("evt-5", NaN, { keepSeconds: 660 })) && /leaseSeconds 0 is not a number/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, leaseSeconds: 0 }))
    && /leaseSeconds Infinity is not a number/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, leaseSeconds: Infinity })),
    "a window that is no positive number or Infinity, or a lease that is no positive number, the plugin's own or the default: thrown");
  assert(/keepSeconds 660 is not a number/.test(await refusedWith("evt-5", 120, { keepSeconds: "660" as never })) && /keepSeconds 10000000000 is not/.test(await refusedWith("evt-5", 120, { keepSeconds: 1e10 }))
    && /leaseSeconds 10000000000 is not/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, leaseSeconds: 1e10 })) && /leaseSeconds 9999999940 is not/.test(await refusedWith("evt-5", 9999999880, { keepSeconds: 660 })),
    "a window or lease that is no number, or past 10^9 s (Postgres's timestamps overflow on every claim at about 2 × 10^11): thrown");
  assert(/scope "Events" is not/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, scope: "Events" })) && /scope "a b" is not/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, scope: "a b" }))
    && /scope "x{33}" is not/.test(await refusedWith("evt-5", 120, { keepSeconds: 660, scope: "x".repeat(33) })) && /an id is 1 to 200/.test(await refusedWith("", 120, { keepSeconds: 660, scope: "events" })),
    "a scope that is not lower-case words and hyphens of at most 32 characters, or an empty id under one: thrown");
  assert(bound.length === 0, `and each before any claim: no statement run (${bound.length})`);
  assert(isDeliveryId("evt-1") && isDeliveryId("~".repeat(200)) && ![undefined, 5, "", "a b", "caf\u00e9", "\ud800", "x".repeat(201)].some((v) => isDeliveryId(v)), "isDeliveryId: 1 to 200 characters from ! to ~");
  assert(isDeliveryId("x".repeat(193), "events") && !isDeliveryId("x".repeat(194), "events") && !isDeliveryId("", "events"), "under a scope, an id leaves room for it and its space; an empty one is still refused");
  // With defer (SMD-2767): the claim made and answered now, the run, its record and its release left to ctx.defer.
  const left: (() => Promise<unknown>)[] = [];
  const discards: (() => Promise<unknown>)[] = [];
  const deferring = { db, captureSeconds: 120, defer: (work: () => Promise<unknown>, discarded?: () => Promise<unknown>) => { left.push(work); if (discarded) discards.push(discarded); } };
  claimed = [{ claimed: "2026-10-09 21:00:00.5+00" }];
  bound.length = 0;
  let runs = 0;
  const now = await onceById(deferring, "evt-8", async () => ({ value: ++runs, thoughtId: T1 }), { keepSeconds: 660, defer: true });
  assert(JSON.stringify(now) === '{"deferred":true}' && runs === 0 && left.length === 1 && !bound.some((b) => b.q.startsWith("INSERT INTO deliveries (id, thought_id)")),
    `with defer: answered deferred once the id is claimed, the run not yet started and nothing recorded (${JSON.stringify(now)}, ${runs} runs)`);
  await left[0]();
  assert(runs === 1 && bound.at(-1)?.q.startsWith("INSERT INTO deliveries (id, thought_id)") === true, "the deferred run records its thought against the id, as an awaited one does");
  bound.length = 0;
  await onceById(deferring, "evt-9", async () => { throw new Error("embedder down"); }, { keepSeconds: 660, defer: true });
  const deferredThrow = await left[1]().then(() => "", (e: Error) => e.message);
  assert(deferredThrow === "delivery evt-9 (its id given back): embedder down" && bound.at(-1)?.q.startsWith("DELETE FROM deliveries WHERE id = ?") === true, `a deferred run that throws gives its claim back and throws on, for ctx.defer to log (${deferredThrow})`);
  claimed = [];
  const busyDeferred = await onceById(deferring, "evt-10", async () => ({ value: 0, thoughtId: T1 }), { keepSeconds: 660, defer: true });
  assert(JSON.stringify(busyDeferred) === '{"inFlight":true}' && left.length === 2, "an id still running is in flight with defer too, and nothing is deferred");
  bound.length = 0;
  const noDefer = await refusedWith("evt-11", 120, { keepSeconds: 660, defer: true } as never);
  assert(/defer needs the hook's ctx.defer/.test(noDefer) && bound.length === 0, `defer with no ctx.defer to hand: thrown before any claim (${noDefer})`);
  // Its sender has its answer, so what a retry would have mended is a fault to tell, naming the delivery.
  claimed = [{ claimed: "2026-10-09 21:00:01+00" }];
  bound.length = 0;
  await onceById(deferring, "evt-12", async () => ({ value: "refused", thoughtId: null }), { keepSeconds: 660, defer: true, scope: "events" });
  const nothing = await left.at(-1)!().then(() => "", (e: Error) => e.message);
  bound.length = 0;
  await discards.at(-1)!();
  const discardBound = bound.map((b) => b.q);
  assert(discardBound.length === 1 && discardBound[0].startsWith("DELETE FROM deliveries WHERE id = ? AND thought_id IS NULL AND claimed_at = ?::timestamptz"),
    `with defer, onceById hands ctx.defer a discard that gives its own claim back, for a handler that fails after claiming (${JSON.stringify(discardBound)})`);
  assert(nothing === "delivery events evt-12 (its id given back): no thought captured" && bound.at(-1)?.q.startsWith("DELETE FROM deliveries WHERE id = ?") === true,
    `a deferred run that hands back no thought (a refusal of the core's) gives its claim back and is a fault naming the delivery, not a silent loss (${nothing})`);
  bound.length = 0;
  await onceById(deferring, "evt-13", async () => ({ value: 0, thoughtId: "U024BE7LH" }), { keepSeconds: 660, defer: true });
  const notUuidDeferred = await left.at(-1)!().then(() => "", (e: Error) => e.message);
  assert(/^delivery evt-13 \(its id kept to lapse at the lease\): onceById: a run's thoughtId is the core's thought id/.test(notUuidDeferred) && !bound.some((b) => b.q.startsWith("DELETE FROM deliveries WHERE id = ?") || b.q.startsWith("INSERT INTO deliveries (id, thought_id)")),
    `a deferred thoughtId that is no uuid: a fault naming the delivery, its claim kept and nothing recorded (${notUuidDeferred})`);
  // A long id named short, leaving the fault line to the fault; a release that fails says so rather than claim it gave the id back.
  const failingRelease = { tx: <R>(fn: (sql: PluginSql) => Promise<R>) => fn(((strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.join("?").startsWith("DELETE FROM deliveries WHERE id =") ? Promise.reject(new Error("connection reset")) : (record as unknown as (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>)(strings, ...values)) as unknown as PluginSql) };
  const longId = "L".repeat(167);
  await onceById({ db: failingRelease, captureSeconds: 120, defer: deferring.defer }, longId, async () => ({ value: 0, thoughtId: null }), { keepSeconds: 660, defer: true, scope: "s".repeat(32) });
  const lapsed = await left.at(-1)!().then(() => "", (e: Error) => e.message);
  assert(lapsed === `delivery ${`${"s".repeat(32)} ${longId}`.slice(0, 61)}... (its id left to lapse at the lease): no thought captured`,
    `a 200-character key is named in 64, and a release that failed is told as one (${lapsed.length} characters: ${lapsed.slice(-60)})`);
  // A discard whose release fails says so, for the handler's fault line to have its claim's fate beside it.
  await onceById({ db: failingRelease, captureSeconds: 120, defer: deferring.defer }, "evt-14", async () => ({ value: 0, thoughtId: T1 }), { keepSeconds: 660, defer: true });
  const stuck = await discards.at(-1)!().then(() => "", (e: Error) => e.message);
  // A release whose DELETE finds no claim of its own — a retry took it past the lease, or the prune — says so, not "given back".
  reclaimed = true;
  await onceById(deferring, "evt-15", async () => { throw new Error("outlived its lease"); }, { keepSeconds: 660, defer: true });
  const taken = await left.at(-1)!().then(() => "", (e: Error) => e.message);
  reclaimed = false;
  assert(taken === "delivery evt-15 (its id already re-claimed or pruned): outlived its lease", `a release that found no claim of its own is not told as given back (${taken})`);
  assert(stuck === "delivery evt-14 (its id left to lapse at the lease): its handler failed after the claim, and the claim could not be given back", `a discard whose release fails is a fault naming the delivery (${stuck})`);
  // The types a plugin meets, held by tsc: never called.
  const typed = async (flag: boolean) => {
    const later: OnceDeferred = await onceById(deferring, "t", async () => ({ value: 1, thoughtId: null }), { keepSeconds: 1, defer: true });
    const now: Once<number> = await onceById({ db, captureSeconds: 1 }, "t", async () => ({ value: 1, thoughtId: null }), { keepSeconds: 1 });
    const either: Once<number> | OnceDeferred = await onceById(deferring, "t", async () => ({ value: 1, thoughtId: null }), { keepSeconds: 1, defer: flag });
    // @ts-expect-error: defer needs a ctx with defer
    await onceById({ db, captureSeconds: 1 }, "t", async () => ({ value: 1, thoughtId: null }), { keepSeconds: 1, defer: true });
    return [later, now, either];
  };
  void typed;
}

console.log("\n[14] ctx.defer: a hook answers before its work ends; the work counted for the stop, and its failure one fault line, never a stopped server (SMD-2767)");
{
  const tracked: Promise<unknown>[] = [];
  const faults: string[] = [];
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let ran = 0;
  let spun = 0;
  let undone = 0;
  let nestedRan = 0;
  let lateTried = false;
  /** The model-call class each part ran under (SMD-3379 PR 2a). */
  const classes: string[] = [];
  const probe = definePlugin({ name: "probe-defer", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: {}, handler: async () => ok({}) }) },
    hooks: {
      later: { description: "Answers at once, its work failing afterwards.", handler: async (ctx) => { ctx.defer(async () => { await gate; ran++; throw new Error("embedder\n  timed out"); }); return { status: 202, body: { accepted: true } }; } },
      sync: { description: "Defers work that throws before its first await.", handler: async (ctx) => { ctx.defer((() => { throw new Error("at once"); }) as never); return { status: 202 }; } },
      fine: { description: "Defers work that succeeds.", handler: async (ctx) => { ctx.defer(async () => { ran++; }); return { status: 202 }; } },
      promise: { description: "Hands defer a promise, not a function.", handler: async (ctx) => { ctx.defer(Promise.resolve() as never); return { status: 202 }; } },
      spin: { description: "Defers work that does its part before any await.", handler: async (ctx) => { ctx.defer(async () => { spun++; }); return { status: 202 }; } },
      broken: { description: "Defers work, then fails.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }); throw new Error("the handler's own fault"); } },
      teapot: { description: "Defers work, then answers what is refused.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }); return { status: 418 as never }; } },
      long: { description: "Defers work whose failure says too much.", handler: async (ctx) => { ctx.defer(async () => { throw new Error("x".repeat(1000)); }); return { status: 202 }; } },
      undone: { description: "Defers work with a discard, then fails.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }, async () => { undone++; }); throw new Error("after the claim"); } },
      bigint: { description: "Defers work, then answers a body JSON cannot write.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }, async () => { undone++; }); return { status: 202, body: { n: 1n } as never }; } },
      late: { description: "Fails, leaving a timer that defers.", handler: async (ctx) => { setTimeout(() => { lateTried = true; ctx.defer(async () => { ran += 100; }, async () => { undone++; }); }, 5); throw new Error("before the timer"); } },
      nested: { description: "Defers work that defers more.", handler: async (ctx) => { ctx.defer(async () => { ctx.defer(async () => { nestedRan++; }); }); return { status: 202 }; } },
      sloppy: { description: "Defers with a discard that is slow and one that fails, then fails.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }, async () => { await Bun.sleep(50); undone++; }); ctx.defer(async () => { ran += 100; }, async () => { throw new Error("could not undo"); }); throw new Error("after both"); } },
      stringy: { description: "Answers an object whose toJSON is a string.", handler: async (ctx) => { ctx.defer(async () => { ran += 100; }); return { status: 202, body: { toJSON: () => "a string" } as never }; } },
      shifty: { description: "Answers an object read differently twice.", handler: async () => { let reads = 0; return { get status() { return reads++ ? 418 : 202; }, body: { get x() { if (reads++ > 1) throw new Error("read again"); return 1; } } } as never; } },
      odd: { description: "Defers work that fails with a message that is no string.", handler: async (ctx) => { ctx.defer(async () => { throw Object.assign(new Error(), { message: 42 }); }); return { status: 202 }; } },
      classed: { description: "Records the model-call class its handler and its deferred work run under.", handler: async (ctx) => { classes.push(`handler ${currentCallClass()}`); ctx.defer(async () => { classes.push(`work ${currentCallClass()}`); }); return { status: 202 }; } },
      unclassed: { description: "Records the class its discard runs under, then fails.", handler: async (ctx) => { ctx.defer(async () => { classes.push("work ran"); }, async () => { classes.push(`discard ${currentCallClass()}`); }); throw new Error("after the claim"); } },
      "late-classed": { description: "Fails, leaving a timer that defers with a discard recording its class.", handler: async (ctx) => { setTimeout(() => { ctx.defer(async () => { classes.push("work ran"); }, async () => { classes.push(`late discard ${currentCallClass()}`); }); }, 5); throw new Error("before the timer"); } },
    } });
  const deferApp = createRestApp({ core, init: () => {}, keys: () => ({}), resolve: async () => identity, log: () => {}, faultLog: (l) => faults.push(l),
    track: (run) => { const p = run(); tracked.push(p); return p; },
    plugins: () => loadPlugins("probe-defer", [probe]), hooks: () => ({ hooks: enabledHooks(loadPlugins("probe-defer", [probe]), "probe-defer"), secrets: new Map([["probe-defer", "s"]]) }) });
  const post = (hook: string) => deferApp.fetch(new Request(`http://api/hooks/probe-defer/${hook}`, { method: "POST", body: "{}" }));
  /** An answer awaited with a deadline, so a runtime that waited for deferred work fails the suite rather than hanging it. */
  const within = (answer: Response | Promise<Response>) => Promise.race([answer, Bun.sleep(5000).then((): never => { throw new Error("the hook's answer waited for its deferred work"); })]);
  let r = await within(post("later"));
  assert(r.status === 202 && ran === 0 && faults.length === 0 && tracked.length === 1, `answered 202 before its deferred work ran, the work counted by the stop's tracker (${r.status}, ${tracked.length} tracked)`);
  open();
  await Promise.all(tracked);
  assert(ran === 1 && JSON.stringify(faults) === '["api hook /hooks/probe-defer/later deferred fault: embedder timed out"]', `the work's failure: one fault line, bounded and on one line (${JSON.stringify(faults)})`);
  r = await post("later");
  await Promise.all(tracked);
  assert(r.status === 202 && ran === 2 && faults.length === 2, `and the server answers on: the failure stopped nothing (${r.status}, ${faults.length} faults)`);
  r = await post("sync");
  await Promise.all(tracked);
  assert(r.status === 202 && faults.at(-1) === "api hook /hooks/probe-defer/sync deferred fault: at once", `work that throws before its first await is caught all the same (${faults.at(-1)})`);
  r = await post("fine");
  await Promise.all(tracked);
  assert(r.status === 202 && ran === 3 && faults.length === 3, "work that succeeds writes no line");
  r = await post("spin");
  const spunAtAnswer = spun;
  await Promise.all(tracked);
  assert(r.status === 202 && spunAtAnswer === 0 && spun === 1, `deferred work starts after the answer, not before it: none of it, not even what precedes its first await, ran by the time the 202 was in hand (${spunAtAnswer} then ${spun})`);
  const ranBefore = ran;
  const trackedBefore = tracked.length;
  r = await post("broken");
  const brokenStatus = r.status;
  r = await post("teapot");
  await Promise.all(tracked);
  assert(brokenStatus === 500 && r.status === 500 && ran === ranBefore && tracked.length === trackedBefore,
    `a handler that throws, or answers what is refused, after deferring work: 500, and none of the work starts, so a retry of the 500 does not run it twice (${brokenStatus}, ${r.status}, ran ${ran - ranBefore})`);
  const ranAtUndo = ran;
  r = await post("undone");
  await Promise.all(tracked);
  assert(r.status === 500 && ran === ranAtUndo && undone === 1, `a handler that fails after deferring: its discard runs instead of its work (${r.status}, undone ${undone})`);
  r = await post("bigint");
  await Promise.all(tracked);
  const bigintBody = (await r.json()) as { code?: string; message?: string };
  assert(r.status === 500 && bigintBody.code === "FAILED" && bigintBody.message === undefined && ran === ranAtUndo && undone === 2 && /\/hooks\/probe-defer\/bigint fault: .*BigInt/.test(faults.at(-1) ?? ""),
    `a body JSON cannot write is the hook's fault before its work starts: FAILED with nothing of why, a fault line, the discard run and not the work (${JSON.stringify(bigintBody)}, ${faults.at(-1)})`);
  const trackedAtNest = tracked.length;
  r = await post("nested");
  await Promise.all(tracked);
  await Promise.all(tracked);
  assert(r.status === 202 && nestedRan === 1 && tracked.length === trackedAtNest + 2, `work that defers more: the second runs too, counted by the tracker (${nestedRan}, ${tracked.length - trackedAtNest} tracked)`);
  const undoneBefore = undone;
  r = await post("sloppy");
  const undoneAtFailure = undone;
  await Promise.all(tracked);
  assert(r.status === 500 && undoneAtFailure === undoneBefore + 1 && faults.at(-2) === "api hook /hooks/probe-defer/sloppy deferred fault: discard: could not undo" && faults.at(-1) === "api hook /hooks/probe-defer/sloppy fault: after both",
    `a failed handler's discards run before its 500 is in hand — their lines before its own — and a discard's failure is told as a discard's (${undoneAtFailure - undoneBefore}, ${JSON.stringify(faults.slice(-2))})`);
  // A delivery is a request, its handler's model calls live; work deferred past the answer is background, as a job's
  // body is — nobody waits on it — and a discard, which runs before the 500, stays the request's (SMD-3379 PR 2a).
  r = await post("classed");
  await Promise.all(tracked);
  const classedStatus = r.status;
  r = await post("unclassed");
  await Promise.all(tracked);
  r = await post("late-classed");
  const lateStatus = r.status;
  await Bun.sleep(50);
  await Promise.all(tracked);
  assert(classedStatus === 202 && lateStatus === 500 && JSON.stringify(classes) === JSON.stringify(["handler live", "work background", "discard live", "late discard background"]),
    `a hook's handler and its discard run live, inside the delivery's request; its deferred work background, and a discard deferred after the handler failed (${JSON.stringify(classes)})`);
  const ranAtStringy = ran;
  r = await post("stringy");
  await Promise.all(tracked);
  assert(r.status === 500 && ran === ranAtStringy && /stringy fault: .*not a JSON object/.test(faults.at(-1) ?? ""), `a body whose JSON is no object (a toJSON answering a string) is refused as written, before its work starts (${r.status}, ${faults.at(-1)})`);
  r = await post("shifty");
  const shiftyBody = await r.text();
  assert(r.status === 202 && shiftyBody === '{"x":1}', `the answer written is the one runHook checked, its status and body read once (${r.status} ${shiftyBody})`);
  const undoneBeforeLate = undone;
  r = await post("late");
  await Bun.sleep(30);
  await Promise.all(tracked);
  assert(r.status === 500 && lateTried && ran === ranAtUndo && undone === undoneBeforeLate + 1, `a deferral from a timer a failed handler left: its discard, never its work (ran ${ran - ranAtUndo}, undone ${undone})`);
  r = await post("long");
  await Promise.all(tracked);
  const longLine = faults.at(-1) ?? "";
  assert(r.status === 202 && longLine === `api hook /hooks/probe-defer/long deferred fault: ${"x".repeat(300)}`, `a deferred fault's message is cut at 300 characters (${longLine.length} characters in the line)`);
  r = await post("odd");
  await Promise.all(tracked);
  assert(faults.at(-1) === "api hook /hooks/probe-defer/odd deferred fault: 42", `a failure whose message is no string still gets its line (${faults.at(-1)})`);
  r = await post("promise");
  assert(r.status === 500 && /ctx\.defer takes functions/.test(faults.at(-1) ?? ""), `a promise handed to defer, already running outside the tracker, is the plugin's fault: 500 (${faults.at(-1)})`);
}

console.log("\n[15] A plugin operation over REST has its span under its request's, as a core route's does (SMD-1849 PR 2b review pass 2)");
{
  const { SpanKind } = await import("@opentelemetry/api");
  const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
  const { setUpTelemetry } = await import("./otel-setup.ts");
  const exporter = new InMemorySpanExporter();
  const tracing = setUpTelemetry("open-brain-api-test", { exporter });
  try {
    answer = async () => coreOk({ thoughts: [] });
    await (await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw" })).text();
    answer = async () => coreRefuse({ code: "REFUSED_SINCE", retryable: false, since: "x" } as never);
    await (await hit(enabled, "/v1/plugins/example/recent", { key: "read-raw" })).text();
    const spans = exporter.getFinishedSpans();
    const requests = spans.filter((sp) => sp.kind === SpanKind.SERVER);
    const ops = spans.filter((sp) => sp.name === "execute_tool example_recent");
    const under = ops.every((op, i) => op.parentSpanContext?.spanId === requests[i]?.spanContext().spanId);
    assert(requests.length === 2 && requests[0]?.name === "GET /v1/plugins/example/recent" && ops.length === 2 && under
      && ops[0]?.attributes["ob1.outcome"] === "ok" && ops[1]?.attributes["ob1.outcome"] === "refused" && ops[1]?.attributes["ob1.code"] === "CORE_REFUSED",
      `each call's operation span under its request's: \`ok\`, then \`refused\` with the plugin's code (${JSON.stringify(spans.map((sp) => [sp.name, sp.attributes["ob1.outcome"], sp.attributes["ob1.code"]]))})`);
  } finally {
    answer = async () => coreOk({ thoughts: [] });
    await tracing.shutdown();
  }
}

console.log("\n[16] A webhook's deferred work starts a trace of its own, linked to its delivery's request, as a job's body does (SMD-1849 PR 2d review pass 1)");
{
  const { SpanKind, SpanStatusCode } = await import("@opentelemetry/api");
  const { InMemorySpanExporter } = await import("@opentelemetry/sdk-trace-base");
  const { setUpTelemetry } = await import("./otel-setup.ts");
  const exporter = new InMemorySpanExporter();
  const tracing = setUpTelemetry("open-brain-api-test", { exporter });
  const tracked: Promise<unknown>[] = [];
  const probe = definePlugin({ name: "probe-trace", title: "P", description: "D", operations: { x: operation({ title: "t", description: "d", scope: "read", method: "GET", path: "/x", input: {}, output: {}, handler: async () => ok({}) }) },
    hooks: {
      fine: { description: "Defers work that succeeds.", handler: async (ctx) => { ctx.defer(async () => {}); return { status: 202 }; } },
      fails: { description: "Defers work that throws.", handler: async (ctx) => { ctx.defer(async () => { throw new TypeError("planted-defer-text"); }); return { status: 202 }; } },
      undone: { description: "Defers work with a discard, then fails.", handler: async (ctx) => { ctx.defer(async () => {}, async () => {}); throw new Error("after the claim"); } },
    } });
  const traceApp = createRestApp({ core, init: () => {}, keys: () => ({}), resolve: async () => identity, log: () => {}, faultLog: () => {},
    track: (run) => { const p = run(); tracked.push(p); return p; },
    plugins: () => loadPlugins("probe-trace", [probe]), hooks: () => ({ hooks: enabledHooks(loadPlugins("probe-trace", [probe]), "probe-trace"), secrets: new Map([["probe-trace", "s"]]) }) });
  try {
    for (const hook of ["fine", "fails", "undone"]) {
      await (await traceApp.fetch(new Request(`http://api/hooks/probe-trace/${hook}`, { method: "POST", body: "{}" }))).text();
      await Promise.all(tracked);
    }
    const spans = exporter.getFinishedSpans();
    const requests = spans.filter((sp) => sp.kind === SpanKind.SERVER);
    const deferred = spans.filter((sp) => sp.name === "defer probe-trace");
    // Work runs after its answer: a root of its own, linked. A discard runs before its delivery's 500: its request's child (review pass 4).
    const discard = deferred[2];
    assert(requests.length === 3 && deferred.length === 3
      && deferred.slice(0, 2).every((d, i) => d.parentSpanContext === undefined && d.spanContext().traceId !== requests[i]?.spanContext().traceId && d.links[0]?.context.spanId === requests[i]?.spanContext().spanId)
      && discard?.parentSpanContext?.spanId === requests[2]?.spanContext().spanId && discard?.spanContext().traceId === requests[2]?.spanContext().traceId && discard?.links.length === 0
      && deferred.map((d) => [d.attributes["ob1.defer"], d.attributes["ob1.outcome"]]).join(";") === "work,ok;work,error;discard,ok" && deferred.every((d) => d.attributes["ob1.plugin"] === "probe-trace")
      && deferred[1].attributes["error.type"] === "TypeError" && deferred[1].status.code === SpanStatusCode.ERROR && !JSON.stringify(spans.map((sp) => sp.events)).includes("planted-defer-text"),
      `deferred work a root span linked to its delivery's request, a discard its failed delivery's child; each with its plugin and what it was, a throw by its kind (${JSON.stringify(deferred.map((d) => [d.attributes, d.links.length]))})`);
  } finally {
    await tracing.shutdown();
  }
}

console.log("\n[17] ctx.model: a handler's model call through the brain's provider path, its egress gate and the caller's key, each refusal typed (SMD-2690 PR 3a)");
{
  // A stub provider on loopback; whether it is local is declared, never read off the address (embed.ts).
  const bodies: Record<string, any>[] = [];
  let answer: (body: Record<string, any>) => Response = () => Response.json({ model: "stub-model", choices: [{ message: { content: "the answer" } }] });
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (r) => {
      const body = (await r.json()) as Record<string, any>;
      bodies.push(body);
      return answer(body);
    },
  });
  const base = `http://127.0.0.1:${provider.port}/v1`;
  const cfgOf = (env: Record<string, string>) => resolveEmbedConfig({ OB1_LLM_BASE_URL: base, OB1_METADATA_MODEL: "classifier-model", OB1_LLM_TIMEOUT: "2", ...env });
  const local = cfgOf({ OB1_LLM_LOCAL: "1" });
  const who = { actor: "writer", plugin: "smart-ingest" };
  try {
    const seamCalls: { type: string; model: string | undefined; purpose: string; cls: string }[] = [];
    const prevHook = setModelCallHook(async (call, run) => {
      seamCalls.push({ type: call.type, model: call.model, purpose: call.purpose, cls: call.cls });
      return run();
    });
    let plain: ModelAnswer;
    try {
      // Under a request (a REST or MCP call of the operation), as the servers run a handler: the call takes its class.
      plain = await asLive(() => pluginChat(local, who, { system: "Be brief.", user: "Say something." }));
    } finally {
      setModelCallHook(prevHook);
    }
    const sent = bodies.at(-1);
    const thinking = await pluginChat(cfgOf({ OB1_LLM_LOCAL: "1", OB1_METADATA_REASONING: "low" }), who, { user: "Think." });
    const sentThinking = bodies.at(-1);
    assert(plain.ok && plain.value.text === "the answer" && plain.value.model === "stub-model" && plain.value.json === undefined
      && JSON.stringify(seamCalls) === JSON.stringify([{ type: "chat", model: "classifier-model", purpose: "plugin", cls: "live" }])
      && sent?.reasoning_effort === "none" && thinking.ok && sentThinking?.reasoning_effort === "low"
      && sent?.model === "classifier-model" && sent?.temperature === local.metadataTemperature && sent?.response_format === undefined && sent?.max_tokens === undefined
      && JSON.stringify(sent?.messages) === JSON.stringify([{ role: "system", content: "Be brief." }, { role: "user", content: "Say something." }]),
      `a call asks the brain's classifier model on its chat endpoint, the system and user texts as its messages, at the classifier's temperature and reasoning (OB1_METADATA_REASONING), through the model-call seam as a live call of purpose plugin; no response_format or max_tokens unasked, and the answer names the model that answered (${JSON.stringify(plain)}; ${JSON.stringify(seamCalls)}; ${JSON.stringify(sent)})`);

    answer = () => Response.json({ choices: [{ message: { content: "```json\n{\"thoughts\": [1, 2]}\n```" } }] });
    const asJson = await pluginChat(local, who, { user: "Extract.", json: true, temperature: 0.2, max_tokens: 512 });
    const sentJson = bodies.at(-1);
    assert(asJson.ok && JSON.stringify(asJson.value.json) === JSON.stringify({ thoughts: [1, 2] }) && asJson.value.model === "classifier-model"
      && sentJson?.response_format?.type === "json_object" && sentJson?.temperature === 0.2 && sentJson?.max_tokens === 512
      && JSON.stringify(sentJson?.messages) === JSON.stringify([{ role: "user", content: "Extract." }]),
      `json asks for a JSON object and answers the object parsed, its code fence let go; temperature and max_tokens sent as given; no system, no system message; the classifier named when the answer names no model (${JSON.stringify(asJson)}; ${JSON.stringify(sentJson)})`);

    answer = () => Response.json({ choices: [{ message: { content: "{\"thoughts\": [" }, finish_reason: "length" }] });
    const cutOff = await pluginChat(local, who, { user: "Extract.", json: true, max_tokens: 16 });
    answer = () => Response.json({ choices: [{ message: { content: [{ type: "text", text: "{\"a\": " }, { type: "text", text: "1}" }] }, finish_reason: "stop" }] });
    const parts = await pluginChat(local, who, { user: "Extract.", json: true });
    assert(!cutOff.ok && cutOff.refusal.code === "NOT_JSON" && cutOff.refusal.finish_reason === "length" && /cut off at max_tokens/.test(cutOff.refusal.detail)
      && parts.ok && JSON.stringify(parts.value.json) === JSON.stringify({ a: 1 }) && parts.value.finish_reason === "stop",
      `an answer cut off at max_tokens says so (finish_reason length); content as text parts is joined, its finish_reason passed on (${JSON.stringify(cutOff)}; ${JSON.stringify(parts)})`);
    answer = () => Response.json({ choices: [{ message: { content: "[1, 2]" } }] });
    const notObject = await pluginChat(local, who, { user: "Extract.", json: true });
    answer = () => Response.json({ choices: [{ message: { content: "not json at all" } }] });
    const notJson = await pluginChat(local, who, { user: "Extract.", json: true });
    assert(!notObject.ok && notObject.refusal.code === "NOT_JSON" && !notJson.ok && notJson.refusal.code === "NOT_JSON" && notJson.refusal.retryable === false,
      `json asked and the answer is no JSON object (an array, prose): NOT_JSON, not retryable (${JSON.stringify(notObject)}; ${JSON.stringify(notJson)})`);

    // The gate: a chat endpoint not declared local, under deny with no term, sends nothing; a plugin: term, and no other, lets it out.
    answer = () => Response.json({ choices: [{ message: { content: "let out" } }] });
    const before = bodies.length;
    const kept = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny" }), who, { user: "private text" });
    const keptSent = bodies.length - before;
    const byPlugin = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "plugin:smart-ingest" }), who, { user: "private text" });
    // The caller's key and a marker the text carries release its captures, never a plugin's call: its text is whatever the plugin read.
    const byActor = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "actor:writer" }), who, { user: "private text" });
    const byMarker = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "marker:#public" }), who, { user: "one #public row among others" });
    const otherPlugin = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "plugin:agent-memory" }), who, { user: "private text" });
    // A source: term is a row's own label (the passes'): it never names a plugin's call, so it cannot let one out.
    const bySourceName = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "source:smart-ingest" }), who, { user: "private text" });
    // An allow marker in the plugin's own system prompt lets nothing out. A deny marker reads the system prompt too, where keeping the call in fails safe: brain text put there is still held back.
    const allowedBySystem = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "marker:#public" }), who, { system: "Answer #public questions.", user: "private text" });
    const denyMarker = cfgOf({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "marker:do-not-send" });
    const markedUser = await pluginChat(denyMarker, who, { system: "plain", user: "do-not-send this" });
    const beforeSystem = bodies.length;
    const markedSystem = await pluginChat(denyMarker, who, { system: "do-not-send", user: "plain" });
    const markedSystemSent = bodies.length - beforeSystem;
    const unmarked = await pluginChat(denyMarker, who, { system: "plain", user: "plain" });
    // Only allow reads deny terms (not deny, not off), and a declared-local endpoint is never judged: the system text is read in none.
    const underDeny = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "plugin:smart-ingest", OB1_EGRESS_DENY: "marker:do-not-send" }), who, { system: "do-not-send", user: "plain" });
    const underOff = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "off", OB1_EGRESS_DENY: "marker:do-not-send" }), who, { system: "do-not-send", user: "plain" });
    const onLocal = await pluginChat(cfgOf({ OB1_LLM_LOCAL: "1", OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "marker:do-not-send" }), who, { system: "do-not-send", user: "plain" });
    // The embeddings endpoint declared local and the chat endpoint not: the chat endpoint's declaration is the one read.
    const beforeSplit = bodies.length;
    const splitChat = await pluginChat(resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: base, OB1_CHAT_API_KEY: "k", OB1_LLM_TIMEOUT: "2", OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "marker:do-not-send" }), who, { system: "do-not-send", user: "plain" });
    const splitSent = bodies.length - beforeSplit;
    // A key's or a plugin's deny term is named as itself, though the call has a system prompt.
    const deniedPlugin = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "plugin:smart-ingest" }), who, { system: "Extract thoughts.", user: "plain" });
    const deniedActor = await pluginChat(cfgOf({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "actor:writer" }), who, { system: "Extract thoughts.", user: "plain" });
    assert(!kept.ok && kept.refusal.code === "REFUSED_EGRESS" && kept.refusal.retryable === false && kept.refusal.to === `127.0.0.1:${provider.port}` && /no OB1_EGRESS_ALLOW term matches this plugin/.test(kept.refusal.reason) && !kept.refusal.reason.includes(base) && keptSent === 0
      && byPlugin.ok && [byActor, byMarker].every((b) => !b.ok && b.refusal.code === "REFUSED_EGRESS" && /only a plugin: term releases a plugin's call/.test((b.refusal as { reason: string }).reason)) && !otherPlugin.ok && otherPlugin.refusal.code === "REFUSED_EGRESS" && !bySourceName.ok && bySourceName.refusal.code === "REFUSED_EGRESS"
      && !markedUser.ok && markedUser.refusal.code === "REFUSED_EGRESS" && !allowedBySystem.ok && allowedBySystem.refusal.code === "REFUSED_EGRESS"
      && !markedSystem.ok && markedSystem.refusal.code === "REFUSED_EGRESS" && /OB1_EGRESS_DENY marker:do-not-send matches this plugin's system text/.test(markedSystem.refusal.reason) && markedSystemSent === 0 && unmarked.ok && underDeny.ok && underOff.ok && onLocal.ok
      && !splitChat.ok && splitChat.refusal.code === "REFUSED_EGRESS" && splitSent === 0
      && [deniedPlugin, deniedActor].every((d) => !d.ok && d.refusal.code === "REFUSED_EGRESS" && !/system text/.test((d.refusal as { reason: string }).reason))
      && !deniedPlugin.ok && /plugin:smart-ingest/.test((deniedPlugin.refusal as { reason: string }).reason) && !deniedActor.ok && /actor:writer/.test((deniedActor.refusal as { reason: string }).reason),
      `the egress gate judges the call before it is made: refused under deny with no term (nothing sent, the refusal naming the host, not the base), let out by its plugin:<name> alone, kept in by the caller's actor: term, a marker: term, another plugin's term or a source: term of its name; a deny marker in the user text holds it; an allow marker in the system prompt lets nothing out, a deny marker there holds it (under allow, to a chat endpoint not declared local, whatever the embeddings one is); a key's or plugin's deny term named as itself, never the system text (${JSON.stringify(kept)}; ${JSON.stringify(byActor)}; ${JSON.stringify(splitChat)}; ${JSON.stringify(deniedPlugin)}; ${JSON.stringify(deniedActor)}; ${JSON.stringify(bySourceName)}; ${JSON.stringify(markedSystem)}; ${JSON.stringify(allowedBySystem)})`);
    // Every other caller of the blanket check carries a key and a row's units, never a plugin: a plugin: term opens none of them.
    const pluginTermOnly = resolveEgressPolicy({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "plugin:smart-ingest" });
    const blanket = refusesEverything({ base, local: false }, pluginTermOnly);
    assert(typeof blanket === "string" && /names a unit this caller never carries/.test(blanket) && !/plugin,|, plugin\)/.test(blanket.split("it carries")[1] ?? ""),
      `a plugin: term alone leaves a keyed pass's blanket check refusing, the units it carries named without plugin (${blanket})`);

    // The provider: not answering is retryable; refusing is not.
    const failed = async (respond: (body: Record<string, any>) => Response) => {
      answer = respond;
      return pluginChat(local, who, { user: "Extract." });
    };
    const down503 = await failed(() => new Response("busy", { status: 503 }));
    const down429 = await failed(() => new Response("slow down", { status: 429 }));
    const timedOut = await failed(() => new Response(new ReadableStream({ start() {} })));
    const said: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
    let refused400: ModelAnswer;
    try {
      refused400 = await failed(() => new Response("model classifier-model not found", { status: 400 }));
    } finally {
      console.error = realError;
    }
    const notJsonBody = await failed(() => new Response("<html>oops</html>", { status: 200 }));
    const noMessage = await failed(() => Response.json({ choices: [] }));
    const spent = await failed(() => Response.json({ choices: [{ message: { content: null }, finish_reason: "length" }] }));
    assert(!down503.ok && down503.refusal.code === "PROVIDER_UNAVAILABLE" && down503.refusal.retryable === true && down503.refusal.reason === "provider_503"
      && !down429.ok && down429.refusal.code === "PROVIDER_UNAVAILABLE" && down429.refusal.reason === "provider_429"
      && !timedOut.ok && timedOut.refusal.code === "PROVIDER_UNAVAILABLE" && timedOut.refusal.reason === "provider_timeout"
      && !refused400.ok && refused400.refusal.code === "PROVIDER_REFUSED" && refused400.refusal.retryable === false && refused400.refusal.status === 400
      && refused400.refusal.provider === "model classifier-model not found" && said.some((l) => l.includes("ctx.model (plugin smart-ingest)") && l.includes("model classifier-model not found"))
      && !notJsonBody.ok && notJsonBody.refusal.code === "PROVIDER_REFUSED" && notJsonBody.refusal.detail === "its answer is not JSON"
      && !noMessage.ok && noMessage.refusal.code === "PROVIDER_REFUSED" && noMessage.refusal.detail === "its answer holds no message"
      && !spent.ok && spent.refusal.code === "PROVIDER_REFUSED" && spent.refusal.detail === "it spent max_tokens before any answer" && spent.refusal.finish_reason === "length",
      `a provider that does not answer (503, 429, the deadline) is PROVIDER_UNAVAILABLE, retryable; one that refuses (400, its words in the refusal and the log), answers no JSON or no message (max_tokens spent said) is PROVIDER_REFUSED (${JSON.stringify([down503, down429, timedOut, refused400, notJsonBody, noMessage, spent])})`);

    // An answer with no message is logged too, its finish_reason named; a fault that is no provider's (the
    // runtime's, a seam's) is thrown, not dressed as a refusal.
    const saidEmpty: string[] = [];
    console.error = (...a: unknown[]) => { saidEmpty.push(a.map(String).join(" ")); };
    try {
      await failed(() => Response.json({ choices: [{ message: {}, finish_reason: "content_filter" }] }));
    } finally {
      console.error = realError;
    }
    const prevFault = setModelCallHook(async () => { throw new TypeError("planted seam fault"); });
    let fault: unknown;
    try {
      await failed(() => Response.json({ choices: [{ message: { content: "unreached" } }] }));
    } catch (e) {
      fault = e;
    } finally {
      setModelCallHook(prevFault);
    }
    assert(saidEmpty.some((l) => l.includes("ctx.model (plugin smart-ingest)") && l.includes("answered no message (finish_reason content_filter)"))
      && fault instanceof TypeError && fault.message === "planted seam fault",
      `no message is logged with its finish_reason; a fault no provider made is thrown as it was (${JSON.stringify(saidEmpty)}; ${String(fault)})`);

    // The bounds are inclusive, and a temperature of 0 is sent as 0, not the classifier's; a message of no text parts is no message.
    answer = () => Response.json({ choices: [{ message: { content: "ok" } }] });
    const lowEdge = await pluginChat(local, who, { user: "x", temperature: 2, max_tokens: 1 });
    const sentLowEdge = bodies.at(-1);
    answer = () => Response.json({ choices: [{ message: { content: [] } }] });
    const noParts = await pluginChat(local, who, { user: "x" });
    answer = () => Response.json({ choices: [{ message: { content: "ok" } }] });
    assert(lowEdge.ok && sentLowEdge?.temperature === 2 && sentLowEdge?.max_tokens === 1 && !noParts.ok && noParts.refusal.code === "PROVIDER_REFUSED" && noParts.refusal.detail === "its answer holds no message",
      `temperature 2 and max_tokens 1 are within bounds; a message of no text parts is no message (${JSON.stringify(lowEdge)}; ${JSON.stringify(noParts)})`);
    const atLimit = await pluginChat(cfgOf({ OB1_LLM_LOCAL: "1", OB1_METADATA_TEMPERATURE: "0.7" }), who, { user: "x".repeat(MODEL_LIMITS.text), system: "y".repeat(MODEL_LIMITS.text), max_tokens: MODEL_LIMITS.maxTokens, temperature: 0 });
    const sentAtLimit = bodies.at(-1);
    assert(atLimit.ok && sentAtLimit?.max_tokens === MODEL_LIMITS.maxTokens && sentAtLimit?.temperature === 0 && sentAtLimit?.messages?.[1]?.content.length === MODEL_LIMITS.text,
      `a text of ${MODEL_LIMITS.text} characters and max_tokens ${MODEL_LIMITS.maxTokens} are within bounds; temperature 0 is sent as 0, not the classifier's 0.7 (${JSON.stringify(atLimit)}; temperature ${sentAtLimit?.temperature})`);

    // The core's method, as plugins.ts calls it: the stack's own config, the caller passed through whole.
    const realCore = createCore({
      env: () => ({ OB1_LLM_BASE_URL: base, OB1_METADATA_MODEL: "classifier-model", OB1_LLM_TIMEOUT: "2", OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "plugin:smart-ingest" }) as never,
      store: () => Promise.reject(new Error("no store")),
      door: "test",
    });
    const viaCore = await realCore.pluginChat(who, { user: "x" });
    const sentViaCore = bodies.at(-1);
    const swapped = await realCore.pluginChat({ actor: "smart-ingest", plugin: "writer" }, { user: "x" });
    assert(viaCore.ok && sentViaCore?.model === "classifier-model" && !swapped.ok && swapped.refusal.code === "REFUSED_EGRESS",
      `the core's pluginChat reads the stack's config and judges the plugin it is given, not the actor (${JSON.stringify(viaCore)}; ${JSON.stringify(swapped)})`);
  } finally {
    provider.stop(true);
  }

  // A chat endpoint of its own: the call goes there, and `to` names it.
  {
    const chatOnly = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("busy", { status: 503 }) });
    try {
      const own = await pluginChat(resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_CHAT_BASE_URL: `http://127.0.0.1:${chatOnly.port}/v1`, OB1_LLM_LOCAL: "1", OB1_CHAT_LOCAL: "1", OB1_LLM_TIMEOUT: "2" }), who, { user: "x" });
      assert(!own.ok && own.refusal.code === "PROVIDER_UNAVAILABLE" && own.refusal.to === `127.0.0.1:${chatOnly.port}`,
        `with OB1_CHAT_BASE_URL the call goes to the chat endpoint, and a refusal names its host (${JSON.stringify(own)})`);
    } finally {
      chatOnly.stop(true);
    }
  }

  // No provider at all: a refused connection is an outage, retryable.
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const closedBase = `http://127.0.0.1:${closed.port}/v1`;
  closed.stop(true);
  // A throw here would be the runtime's error passed through: caught, so it fails this row and not the suite.
  const unreachable = await pluginChat(resolveEmbedConfig({ OB1_LLM_BASE_URL: closedBase, OB1_LLM_LOCAL: "1", OB1_LLM_TIMEOUT: "2" }), who, { user: "Extract." })
    .catch((e: unknown): ModelAnswer => ({ ok: false, refusal: { code: "REFUSED_INPUT", retryable: false, message: `thrown: ${String(e)}` } }));
  assert(!unreachable.ok && unreachable.refusal.code === "PROVIDER_UNAVAILABLE" && unreachable.refusal.reason === "provider_unreachable",
    `a provider no connection reaches is PROVIDER_UNAVAILABLE (${JSON.stringify(unreachable)})`);

  // The request held to its bounds before anything is sent.
  const bounds = await Promise.all([
    { user: "" },
    { user: "x".repeat(MODEL_LIMITS.text + 1) },
    { user: "ok", system: "y".repeat(MODEL_LIMITS.text + 1) },
    { user: "ok", temperature: 3 },
    { user: "ok", temperature: -1 },
    { user: "ok", system: 5 as unknown as string },
    { user: "ok", max_tokens: 0 },
    { user: "ok", max_tokens: MODEL_LIMITS.maxTokens + 1 },
    { user: "ok", json: "yes" as unknown as boolean },
  ].map((req) => pluginChat(resolveEmbedConfig({ OB1_LLM_BASE_URL: closedBase, OB1_LLM_LOCAL: "1" }), who, req)));
  assert(bounds.every((b) => !b.ok && b.refusal.code === "REFUSED_INPUT" && b.refusal.retryable === false),
    `a request outside its bounds (no text, a text or system past ${MODEL_LIMITS.text} characters, a system that is no string, a temperature outside 0 to 2, max_tokens outside 1 to ${MODEL_LIMITS.maxTokens}, json not a boolean) is REFUSED_INPUT, nothing sent (${JSON.stringify(bounds.map((b) => (b.ok ? "ok" : b.refusal.code)))})`);

  // The handler's context reaches it as the caller, for its plugin.
  const seen: unknown[][] = [];
  const stubCore = { pluginChat: async (...args: unknown[]) => { seen.push(args); return { ok: true, value: { text: "t", model: "m" } }; } } as unknown as Core;
  const op = loadPlugins("example").flatMap((m) => m.operations)[0]!;
  const ctxModel = await (async () => {
    let got: unknown;
    const probe = { ...op, handler: async (ctx: { model: { chat(req: unknown): Promise<unknown> } }) => { got = await ctx.model.chat({ user: "hi", json: true }); return ok({}); } };
    await runOperation(probe as never, { core: stubCore, principal: { name: "reader", scope: "read" } as Principal }, {}).catch(() => undefined);
    return got;
  })();
  assert(JSON.stringify(seen) === JSON.stringify([[{ actor: "reader", plugin: "example" }, { user: "hi", json: true }]]) && (ctxModel as { ok?: boolean })?.ok === true,
    `ctx.model.chat is the core's call for the handler's plugin, made as the caller's key (${JSON.stringify(seen)})`);
}

console.log("\n[18] A workflow as an operation's implementation (SMD-5503): its declaration, in the manifest and in the file it is read from");
{
  const flowOp = (fields: Record<string, unknown> = {}) => ({ title: "t", description: "d", scope: "write", method: "POST", path: "/x", input: { text: z.string() }, output: { id: z.string() }, workflow: "do-it", ...fields }) as never;
  const flowPlugin = (workflows: unknown, operations: Record<string, never> = { x: flowOp() }) => definePlugin({ name: "flow-kit", title: "T", description: "D", operations, workflows: workflows as never });
  assert(manifestProblems([flowPlugin({ "do-it": {} })]).length === 0, `an operation may name a declared workflow in place of a handler (${manifestProblems([flowPlugin({ "do-it": {} })]).join("; ")})`);
  const cases: [string, PluginManifest, RegExp][] = [
    ["a workflow the manifest does not declare", flowPlugin(undefined), /names workflow "do-it", which its manifest's workflows does not declare/],
    ["a name every object has", flowPlugin({ "do-it": {} }, { x: flowOp(), y: flowOp({ path: "/y", workflow: "constructor" }) }), /names workflow "constructor", which its manifest's workflows does not declare/],
    ["a handler beside the workflow", flowPlugin({ "do-it": {} }, { x: flowOp({ handler: async () => ok({ id: "a" }) }) }), /both a handler and a workflow/],
    ["one workflow for two operations", flowPlugin({ "do-it": {} }, { x: flowOp(), y: flowOp({ path: "/y" }) }), /"y": names workflow "do-it", which operation "x" names already/],
    ["a declared workflow no operation names", flowPlugin({ "do-it": {}, spare: {} }), /workflow "spare": no operation names it/],
    ["idempotentHint beside a workflow", flowPlugin({ "do-it": {} }, { x: flowOp({ annotations: { idempotentHint: true } }) }), /states idempotentHint, which a workflow operation takes from its workflow's idempotent/],
    ["a name no file could have", flowPlugin({ Do_It: {} }), /workflow "Do_It": a workflow's name is its file's/],
  ];
  for (const [label, manifest, want] of cases) assert(want.test(manifestProblems([manifest]).join("; ")), `${label} is refused (${manifestProblems([manifest]).join("; ") || "no problem found"})`);
  const bad: [string, unknown, RegExp][] = [
    ["a list", [], /is not an object of declarations/], ["null", null, /is not an object of declarations/], ["a declaration that is text", { a: "x" }, /a declaration is \{/],
    ["a field it does not have", { a: { credentials: [] } }, /declares "credentials"/], ["a deadline of none", { a: { deadlineSeconds: 0 } }, /its deadlineSeconds/],
    ["a part of a second", { a: { deadlineSeconds: 1.5 } }, /its deadlineSeconds/], ["a deadline past a day", { a: { deadlineSeconds: RUN_DEADLINE_MAX_S + 1 } }, /its deadlineSeconds/],
    ["a deadline as text", { a: { deadlineSeconds: "30" } }, /its deadlineSeconds/], ["idempotent as text", { a: { idempotent: "true" } }, /its idempotent is not true or false/],
  ];
  for (const [label, value, want] of bad) assert(want.test(declarationProblems(value).join("; ")), `as a workflows block, ${label} is refused (${declarationProblems(value).join("; ") || "no problem found"})`);
  assert(declarationProblems({ a: { deadlineSeconds: RUN_DEADLINE_MAX_S, idempotent: false }, "b-2": { deadlineSeconds: 1 } }).length === 0 && declarationProblems(undefined).length === 0, "a deadline of one second and of a day are sound, and so is no block");

  // Loaded: the defaults filled in, the trigger's path from the names, the hint from the declaration.
  const load = (d: unknown) => loadPlugins("flow-kit", [flowPlugin({ "do-it": d })])[0].operations[0];
  assert(JSON.stringify(load({}).workflow) === JSON.stringify({ name: "do-it", path: "flow-kit/do-it", deadlineSeconds: DEFAULT_DEADLINE_S, idempotent: false }) && load({}).handler === undefined && load({}).annotations.idempotentHint === undefined, `loaded, a workflow has its trigger's path and the defaults (${JSON.stringify(load({}).workflow)})`);
  assert(load({ deadlineSeconds: 5, idempotent: true }).workflow?.deadlineSeconds === 5 && load({ idempotent: true }).annotations.idempotentHint === true, "its own deadline is kept, and idempotent becomes the client's idempotentHint");
  // Called: nothing starts one yet, so nothing runs, and the caller is told so.
  const called = await runOperation(load({}), { core: {} as Core, principal: { name: "w", scope: "write" } as Principal }, { text: "a" });
  assert(!called.ok && called.refusal.code === "UNAVAILABLE" && called.refusal.status === 503 && called.refusal.retryable === true, `a call of it is UNAVAILABLE, retryable (${JSON.stringify(called)})`);

  // The file, as check 31 and provisioning read it.
  const file = declaredWorkflows('{ "do-it": { "deadlineSeconds": 5, "idempotent": true }, "bad": { "deadlineSeconds": 0 } }');
  assert(Bun.deepEquals(file.workflows, { "do-it": { deadlineSeconds: 5, idempotent: true } }, true) && file.names?.join() === "do-it,bad" && file.problems.length === 1 && /"bad"/.test(file.problems[0]), `an unsound declaration is said, and takes nothing from a sound one beside it (${JSON.stringify(file)})`);
  for (const [label, text, want] of [["text that is not JSON", "{ a: {} }", /^is not JSON/], ["a list", "[]", /is not an object of declarations/], ["nothing", "", /^is not JSON/]] as const) {
    const read = declaredWorkflows(text);
    assert(want.test(read.problems.join()) && read.names === null && unmatchedWorkflows("crm", read, ["a.json"]).length === 0, `a file of ${label} is refused, and calls no workflow undeclared (${JSON.stringify(read)})`);
  }
  assert(Bun.deepEquals(declaredWorkflows(null), { workflows: {}, names: [], problems: [] }, true), "no file declares nothing");
  // Each manifest in the tree holds its file's declarations, no more and no other: what the servers serve is what was checked.
  for (const m of PLUGINS) {
    const at = join(import.meta.dir, "..", "plugins", m.name, DECLARATIONS_FILE);
    const read = declaredWorkflows(existsSync(at) ? readFileSync(at, "utf8") : null);
    assert(read.problems.length === 0 && Bun.deepEquals(read.workflows, m.workflows ?? {}, true), `plugins/${m.name}: its manifest's workflows are its ${DECLARATIONS_FILE}'s (${JSON.stringify(read)})`);
  }
  const unmatched = (text: string | null, files: string[]) => unmatchedWorkflows("crm", declaredWorkflows(text), files).map((u) => `${u.file}: ${u.what}`);
  assert(unmatched('{ "a": {} }', ["a.json"]).length === 0 && unmatched(null, []).length === 0, "a file for each declaration is a match");
  assert(/^b\.json: is not declared: plugins\/crm\/workflows\.json has no "b"/.test(unmatched('{ "a": {} }', ["a.json", "b.json"]).join()) && /^null: declares workflow "a", which has no file/.test(unmatched('{ "a": {} }', []).join()), "a file not declared, and a declaration with no file, are each said");
  assert(unmatched('{ "a": { "deadlineSeconds": 0 } }', ["a.json"]).length === 0, "a file whose declaration is unsound is not called undeclared");
}

report();
