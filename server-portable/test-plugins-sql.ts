#!/usr/bin/env bun
/**
 * test-plugins-sql.ts — a plugin's tables against real Postgres (SMD-2310):
 * the migrator's plugin ledger (a dry run lists a plugin's migrations under
 * it and makes nothing; a run makes the plugin's role and schema and records
 * each file; a second run skips; an edited file is a drift; a name that is no
 * plugin is refused before anything runs; a plugin not named is left as it
 * is), the role's boundary (its migration and its handle reach its own schema
 * and are refused the core's tables), and the example plugin's operations
 * through both servers on one database — a note pinned to a captured thought
 * over REST and read back over MCP, behind each key's scope — and preflight's
 * row for the plugin's tables, and the migrator's lock over a plugin's
 * pending file and its hand-back (SMD-3379); and each plugin's own login
 * role (SMD-2756): SQL in one plugin that undoes its role cannot SET ROLE to
 * another's, and a brain migrated under the one shared login moves over.
 *
 *   ../db/with-postgres.sh bun test-plugins-sql.ts
 */

import { SQL } from "bun";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssert, dropSchema, requireDatabaseUrl, runScript, serveChild } from "../db/test-support.ts";
import { hashKey } from "./auth.ts";
import type { PluginSql } from "./plugin-sdk.ts";
import { migrationSha } from "../db/version.mjs";
import { EMBEDDING_DIM, EMBEDDING_MODEL, MIGRATE_LOCK } from "../db/config.mjs";
import { pluginForeignOwned, pluginLoginUrl } from "../db/plugin-logins.mjs";
import { mcpUnderTest, servedByMcpServer } from "./test-support.ts";

const URL_ = requireDatabaseUrl("test-plugins-sql.ts");

// The width and model db/config.mjs read when the static imports above loaded
// it — the migrator's and, pinned here, the servers' — so the schema and the
// stub's vectors agree.
process.env.OB1_EMBEDDING_DIM = String(EMBEDDING_DIM);
process.env.OB1_EMBEDDING_MODEL = EMBEDDING_MODEL;

const { assert, report } = createAssert();
const HERE = import.meta.dir;
const PLUGINS = join(HERE, "..", "plugins");
const NOTES_SHA = migrationSha(readFileSync(join(PLUGINS, "example", "migrations", "001_notes.sql"), "utf8"));
const DELIVERIES_SHA = migrationSha(readFileSync(join(PLUGINS, "example", "migrations", "002_deliveries.sql"), "utf8"));

const { run: migrate } = await import("../db/migrate.ts");
/** One migrator run, its lines kept: out and err, and the exit code. */
async function runMigrate(opts: { plugins?: string; dryRun?: boolean; reapply?: boolean; pluginsDir?: string; pluginPassword?: string }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await migrate({ url: URL_, pluginPassword: PLUGIN_PW, ...opts, writer: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const sql = new SQL({ url: URL_, max: 2 });
/** The secret each plugin's login password is derived from (OB1_PLUGIN_DB_PASSWORD): the migrator makes ob1_plugins_<name> with it, the servers log in with it. */
// URL-special characters, `%` among them: the secret never reaches a URL, its derived password does (SMD-2756).
const PLUGIN_PW = "smd2310 %41@:/#?&=pw";
/** A connection as the example's login role, as the servers' plugin pools and the migrator's plugin phase log in. */
const asLogin = new SQL({ url: pluginLoginUrl(URL_, "example", PLUGIN_PW), max: 1 });
/** This run's suffix for the roles and plugins [8]–[10] make: a role is the cluster's and outlives dropSchema, so a rerun against a kept cluster finds none of them (review pass 2). */
const RUN = Date.now().toString(36);
/** Roles this run made, dropped at the end with what they own. */
const madeRoles: string[] = [];
const one = async <T>(q: Promise<unknown>): Promise<T> => ((await q) as T[])[0];

await dropSchema(URL_);

console.log("\n[1] A dry run lists the plugin's migrations under their own ledger, and makes nothing");
{
  const r = await runMigrate({ plugins: "example", dryRun: true });
  assert(r.code === 0, `exit 0 (${r.code}: ${r.err.slice(0, 200)})`);
  assert(/\nplugins: example — ledger plugin_migrations/.test(r.out), "the plugins' section names its ledger");
  assert(/ {2}plugin example {2}\(schema plugin_example, role ob1_plugin_example, login ob1_plugins_example\)/.test(r.out), "the plugin, with its schema, its role and its login role");
  assert(r.out.includes("  →  role ob1_plugins_example  would be made (LOGIN, NOINHERIT; SET on ob1_plugin_example alone)"), "the login role it would make");
  assert(r.out.includes(`  →  001_notes.sql  would apply (${NOTES_SHA}) as ob1_plugin_example in plugin_example`) && r.out.includes(`  →  002_deliveries.sql  would apply (${DELIVERIES_SHA}) as ob1_plugin_example in plugin_example`), "its migrations, their shas, and the role and schema they would run as");
  assert(/\nplugins: would apply 2, skipped 0$/m.test(r.out), "the plugins' own summary");
  assert(/\nwould apply \d+, skipped 0\n/.test(`${r.out}\n`), "the core's summary line, as it always reads, before the plugins'");
  const made = await one<{ schema: boolean; ledger: boolean; login: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'plugin_example') AS schema, to_regclass('public.plugin_migrations') IS NOT NULL AS ledger, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_plugins_example') AS login`);
  assert(!made.schema && !made.ledger && !made.login, "nothing made: no schema, no ledger, no login role");
}

console.log("\n[2] A run makes the role and the schema, runs the file as the role, and records it in the plugin ledger alone");
{
  const r = await runMigrate({ plugins: "example" });
  assert(r.code === 0 && r.out.includes("  ✓  001_notes.sql  applied") && r.out.includes("  ✓  002_deliveries.sql  applied") && /plugins: applied 2, skipped 0/.test(r.out), `applied (${r.code}: ${r.err.slice(0, 300)})`);
  assert(r.out.includes("  ✓  role ob1_plugins_example  made (LOGIN, NOINHERIT; SET on ob1_plugin_example alone)"), "the run makes the plugin's own login role, and says so");
  const owner = await one<{ schema_owner: string; table_owner: string; role_login: boolean }>(sql`
    SELECT (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = 'plugin_example') AS schema_owner,
           (SELECT tableowner FROM pg_tables WHERE schemaname = 'plugin_example' AND tablename = 'notes') AS table_owner,
           (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'ob1_plugin_example') AS role_login`);
  assert(owner.schema_owner === "ob1_plugin_example" && owner.table_owner === "ob1_plugin_example", `the schema and its table are the plugin role's (${JSON.stringify(owner)})`);
  assert(owner.role_login === false, "the role cannot log in");
  const ledger = (await sql`SELECT plugin, name, sha256 FROM public.plugin_migrations ORDER BY name`) as { plugin: string; name: string; sha256: string }[];
  assert(JSON.stringify(ledger) === JSON.stringify([{ plugin: "example", name: "001_notes.sql", sha256: NOTES_SHA }, { plugin: "example", name: "002_deliveries.sql", sha256: DELIVERIES_SHA }]), `a ledger row a file, at its sha (${JSON.stringify(ledger)})`);
  const core = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '001_notes.sql'`);
  assert(core.n === 0, "the core's ledger records no plugin file");
  const again = await runMigrate({ plugins: "example" });
  assert(again.code === 0 && again.out.includes("  ·  001_notes.sql  already applied") && again.out.includes("  ·  002_deliveries.sql  already applied") && /plugins: applied 0, skipped 2/.test(again.out), "a second run skips them");
  const dry = await runMigrate({ plugins: "example", dryRun: true });
  assert(dry.code === 0 && /plugins: would apply 0, skipped 2/.test(dry.out), "and a dry run says so");
  const reapply = await runMigrate({ plugins: "example", reapply: true });
  assert(/plugins: example — not run under --reapply/.test(reapply.out), `--reapply leaves the plugins to a plain run, and says so (${reapply.code})`);
}

console.log("\n[3] The role's boundary: its own schema, and none of the core's tables — and undoing the role reaches none of them either");
{
  const login = await one<{ login: boolean; superuser: boolean; inherit: boolean; holds: string }>(sql`
    SELECT rolcanlogin AS login, rolsuper AS superuser, rolinherit AS inherit,
           (SELECT string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS holds
      FROM pg_roles r WHERE rolname = 'ob1_plugins_example'`);
  assert(login.login && !login.superuser && !login.inherit && login.holds === "ob1_plugin_example", `the run made ob1_plugins_example: LOGIN, no superuser, NOINHERIT, holding the example's role alone (${JSON.stringify(login)})`);
  const asRole = async (statement: string): Promise<string> => {
    try {
      await asLogin.begin(async (tx) => {
        await tx.unsafe("SET LOCAL ROLE ob1_plugin_example");
        await tx.unsafe("SET LOCAL search_path TO plugin_example, public");
        await tx.unsafe(statement);
        throw new Error("ROLLBACK-OK");
      });
      return "ran";
    } catch (e) {
      const m = (e as Error).message;
      return m === "ROLLBACK-OK" ? "ran" : m;
    }
  };
  assert((await asRole("INSERT INTO notes (thought_id, note, written_by) VALUES (gen_random_uuid(), 'x', 'k')")) === "ran", "it writes its own table, named bare");
  for (const statement of ["SELECT count(*) FROM thoughts", "SELECT count(*) FROM public.thought_audit", "INSERT INTO thoughts (content) VALUES ('x')", "SELECT count(*) FROM schema_migrations", "CREATE TABLE public.squat (x int)"]) {
    const said = await asRole(statement);
    assert(/permission denied/.test(said), `refused by Postgres: ${statement} (${said.slice(0, 80)})`);
  }
  // The SQL check 31 is meant to refuse, run anyway: it leaves the plugin's
  // role and lands on the login role, which holds nothing on the core.
  for (const escape of ["RESET ROLE; SELECT count(*) FROM thoughts", "SET ROLE NONE; SELECT count(*) FROM thoughts", "END; SELECT count(*) FROM thoughts", "SELECT set_config('role', 'none', true); SELECT count(*) FROM thoughts", "RESET ROLE; INSERT INTO thoughts (content) VALUES ('x')"]) {
    const said = await asRole(escape);
    assert(/permission denied/.test(said), `undoing the role reaches no core table: ${escape} (${said.slice(0, 80)})`);
  }
  const [{ who }] = (await asLogin`SELECT current_user AS who`) as { who: string }[];
  assert(who === "ob1_plugins_example", "and the connection it lands on is the plugin's own login role");
}

console.log("\n[4] A plugin migration that reaches for a core table fails, and records nothing; an edited file is a drift; a name that is no plugin is refused");
{
  const dir = mkdtempSync(join(tmpdir(), "smd2310-plugins-"));
  try {
    cpSync(join(PLUGINS, "example"), join(dir, "example"), { recursive: true });
    mkdirSync(join(dir, "nosy", "migrations"), { recursive: true });
    writeFileSync(join(dir, "nosy", "index.ts"), "export default {};\n");
    writeFileSync(join(dir, "nosy", "migrations", "001_peek.sql"), "CREATE TABLE IF NOT EXISTS peek AS SELECT id FROM thoughts;\n");
    let r = await runMigrate({ plugins: "nosy", pluginsDir: dir });
    assert(r.code === 1 && /✗ {2}nosy\/001_peek.sql {2}FAILED: .*permission denied/.test(r.err) && /runs as ob1_plugin_nosy on ob1_plugins_nosy, which hold its own schema alone/.test(r.err), `a migration reading a core table fails, and says why (${r.err.slice(0, 200)})`);
    const recorded = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.plugin_migrations WHERE plugin = 'nosy'`);
    assert(recorded.n === 0, "and nothing is recorded for it");
    writeFileSync(join(dir, "example", "migrations", "001_notes.sql"), `${readFileSync(join(dir, "example", "migrations", "001_notes.sql"), "utf8")}-- edited\n`);
    r = await runMigrate({ plugins: "example", pluginsDir: dir });
    assert(r.code === 1 && /⚠ {2}example\/001_notes.sql {2}ALREADY APPLIED BUT FILE CHANGED/.test(r.err) && /DRIFTED 1/.test(r.out), "an edited file is a drift: exit 1, named");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const before = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM schema_migrations`);
  for (const [label, plugins] of [["a name that is no plugin", "example,nope"], ["a name given twice", "example,example"], ["a name that is no plugin's shape", "../db"]] as const) {
    const r = await runMigrate({ plugins });
    assert(r.code === 2 && /OB1_PLUGINS names/.test(r.err), `${label} is refused, exit 2 (${r.code}: ${r.err.slice(0, 120)})`);
  }
  // No password: refused where a file would run, not where the plugins have nothing to do (a by-hand core run).
  const idleNoPassword = await runMigrate({ plugins: "example", pluginPassword: "" });
  assert(idleNoPassword.code === 0, `nothing of the plugins' pending and the login role made: no password asked (${idleNoPassword.code}: ${idleNoPassword.err.slice(0, 120)})`);
  const pendingDir = mkdtempSync(join(tmpdir(), "smd2310-plugins-"));
  try {
    mkdirSync(join(pendingDir, "pendingone", "migrations"), { recursive: true });
    writeFileSync(join(pendingDir, "pendingone", "index.ts"), "export default {};\n");
    writeFileSync(join(pendingDir, "pendingone", "migrations", "001_x.sql"), "CREATE TABLE IF NOT EXISTS x (id int);\n");
    const noPassword = await runMigrate({ plugins: "pendingone", pluginsDir: pendingDir, pluginPassword: "" });
    assert(noPassword.code === 2 && /OB1_PLUGIN_DB_PASSWORD is not set/.test(noPassword.err), `a pending plugin file and no login role password: refused before anything runs, exit 2 (${noPassword.code})`);
  } finally {
    rmSync(pendingDir, { recursive: true, force: true });
  }
  const after = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM schema_migrations`);
  assert(before.n === after.n, "and refused before anything ran");
}

console.log("\n[5] A plugin not named is left as it is: no line, its schema and rows kept");
{
  await sql`INSERT INTO plugin_example.notes (thought_id, note, written_by) VALUES (gen_random_uuid(), 'kept while off', 'suite')`;
  const r = await runMigrate({});
  assert(r.code === 0 && !/plugins:/.test(r.out), "a run with no plugin named says nothing of plugins");
  const kept = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM plugin_example.notes WHERE note = 'kept while off'`);
  const ledger = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.plugin_migrations WHERE plugin = 'example'`);
  assert(kept.n === 1 && ledger.n === 2, "its row, its table and its ledger rows are still there");
  await sql`DELETE FROM plugin_example.notes WHERE note = 'kept while off'`;
}

// ── Both servers, the example enabled, over this database ────────────────────
const STUB_BASE = "https://stub.invalid/v1";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(STUB_BASE)) {
    // [7b]'s lost hold (SMD-5501 review pass 1): a capture whose content holds [slow-5501] waits 3 s at the provider,
    // so its hold can be ended while it runs.
    if (String(init?.body ?? "").includes("[slow-5501]")) await Bun.sleep(3_000);
    if (url.endsWith("/embeddings")) {
      const v = new Array(EMBEDDING_DIM).fill(0);
      v[0] = 1;
      return Response.json({ data: [{ embedding: v }] });
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({ topics: ["stubbed"], type: "idea" }) } }] });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;
process.env.OB1_LLM_BASE_URL = STUB_BASE;
process.env.OB1_LLM_LOCAL = "1";
process.env.OPENROUTER_API_KEY = "stub";
delete process.env.OB1_STORE;
delete process.env.MCP_ACCESS_KEY;
process.env.DATABASE_URL = URL_;
process.env.OB1_PLUGINS = "example";
process.env.OB1_PLUGIN_DB_PASSWORD = PLUGIN_PW;
const HOOK_SECRET = "smd2310-hook-secret";
process.env.OB1_HOOKS = "example";
process.env.OB1_HOOK_SECRETS = `example=${HOOK_SECRET}`;
const KEYS = { writer: "writer-raw", reader: "reader-raw", hook: "hook-raw", runCaller: "run-caller-raw", runExample: "run-example-raw", runOther: "run-other-raw", runBare: "run-bare-raw", runGone: "run-gone-raw", coordinator: "coordinator-raw" } as const;
process.env.MCP_ACCESS_KEYS = [
  `writer:write:${hashKey(KEYS.writer)}`, `reader:read:${hashKey(KEYS.reader)}`, `hook:capture:${hashKey(KEYS.hook)}`,
  // [7b]'s runs (SMD-5501): a caller whose key is revoked mid-run, and four `run` keys: one for the example, one for
  // another plugin, one for none ([7b] sets their agents' plugins), and one the registry holds revoked.
  `run-caller:write:${hashKey(KEYS.runCaller)}`,
  `run-example:run:${hashKey(KEYS.runExample)}`, `run-other:run:${hashKey(KEYS.runOther)}`, `run-bare:run:${hashKey(KEYS.runBare)}`, `run-gone:run:${hashKey(KEYS.runGone)}`,
  // [7c]'s report of a run's end (SMD-5501 PR 2): the coordinator's own key.
  `coordinator:coordinate:${hashKey(KEYS.coordinator)}`,
].join(",");
// The MCP server over the REST core (SMD-2287 PR 4a).
const mcpServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (await mcpUnderTest()).fetch });
assert(servedByMcpServer(), "the server under test is the MCP server, the REST core behind it");
const apiServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (await import("./api.ts")).default.fetch });
const MCP = `http://127.0.0.1:${mcpServer.port}`;
const API = `http://127.0.0.1:${apiServer.port}`;
async function rest(method: string, path: string, body: unknown, key: string) {
  const r = await fetch(`${API}${path}`, { method, headers: { "x-brain-key": key, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
async function mcp(method: string, params: Record<string, unknown>, key: string) {
  const r = await fetch(MCP, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-brain-key": key }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const t = await r.text();
  return JSON.parse(t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6)) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean; tools?: { name: string }[]; content?: { text: string }[] }; error?: { message: string } };
}

console.log("\n[6] The example's operations through both servers: a note pinned over REST, read back over MCP, each behind its key's scope");
{
  const captured = await rest("POST", "/v1/thoughts", { content: "alpha: a thought to pin a note to" }, KEYS.writer);
  const thoughtId = String(captured.body.id);
  assert(captured.status === 201, `a thought to pin to (${captured.status} ${JSON.stringify(captured.body)})`);
  const added = await rest("POST", "/v1/plugins/example/notes", { thought_id: thoughtId, note: "  checked with the team  " }, KEYS.writer);
  const note = added.body.note as Record<string, unknown> | undefined;
  assert(added.status === 200 && note?.thought_id === thoughtId && note?.note === "checked with the team" && note?.written_by === "writer", `a write key pins a note, trimmed, written by its key (${JSON.stringify(added.body)})`);
  const row = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM plugin_example.notes WHERE thought_id = ${thoughtId}`);
  assert(row.n === 1, "the row is in the plugin's own table");
  const listed = await mcp("tools/call", { name: "example_list_notes", arguments: { thought_id: thoughtId } }, KEYS.reader);
  const notes = (listed.result?.structuredContent?.notes ?? []) as Record<string, unknown>[];
  assert(listed.result?.isError !== true && notes.length === 1 && notes[0].id === note?.id && notes[0].created_at === note?.created_at, `a read key reads it back over MCP, the same note (${JSON.stringify(listed).slice(0, 200)})`);
  const viaRest = await rest("GET", `/v1/plugins/example/notes?thought_id=${thoughtId}`, undefined, KEYS.reader);
  assert(JSON.stringify(viaRest.body) === JSON.stringify(listed.result?.structuredContent), "and the REST answer is the MCP structured content");
  const recent = await mcp("tools/call", { name: "example_recent", arguments: { limit: 3 } }, KEYS.reader);
  assert(((recent.result?.structuredContent?.thoughts ?? []) as { id: string }[]).some((t) => t.id === thoughtId), "example_recent finds the captured thought, through the core");
  const readerAdd = await rest("POST", "/v1/plugins/example/notes", { thought_id: thoughtId, note: "x" }, KEYS.reader);
  assert(readerAdd.status === 403 && readerAdd.body.needs === "write", "a read key cannot pin a note: 403 needs write");
  const hookTools = ((await mcp("tools/list", {}, KEYS.hook)).result?.tools ?? []).map((t) => t.name);
  assert(!hookTools.some((t) => t.startsWith("example_")), "a capture key sees no example tool");
  const nowhere = await rest("POST", "/v1/plugins/example/notes", { thought_id: "00000000-0000-4000-8000-000000000000", note: "x" }, KEYS.writer);
  assert(nowhere.status === 404 && nowhere.body.code === "NO_SUCH_THOUGHT", `a thought that is not there: 404 NO_SUCH_THOUGHT, nothing written (${JSON.stringify(nowhere.body)})`);
  const viaMcp = await mcp("tools/call", { name: "example_add_note", arguments: { thought_id: thoughtId, note: "second" } }, KEYS.writer);
  assert(viaMcp.result?.isError !== true && (viaMcp.result?.structuredContent?.note as Record<string, unknown>)?.written_by === "writer", "a write key pins one over MCP too");
}

console.log("\n[6b] The example's webhook through the REST core: a signed delivery captured as the hook's own caller; a stale one refused, and a resent id run once");
{
  const { hmacSha256Hex } = await import("./plugin-sdk.ts");
  /** A delivery as the example's sender signs it: the HMAC of "<timestamp>.<body>", the timestamp beside it (SMD-2755). */
  const deliver = (body: string, ts = Math.floor(Date.now() / 1000)) =>
    fetch(`${API}/hooks/example/capture`, { method: "POST", headers: { "content-type": "application/json", "x-example-timestamp": String(ts), "x-example-signature": hmacSha256Hex(HOOK_SECRET, `${ts}.${body}`) }, body });
  const body = JSON.stringify({ text: "smd2310: a capture through the example webhook" });
  const r = await deliver(body);
  const got = (await r.json()) as { id?: string };
  assert(r.status === 202 && typeof got.id === "string", `a signed delivery: 202 and the thought's id (${r.status} ${JSON.stringify(got)})`);
  const audit = await one<{ actor_name: string; trust: string; source: string }>(sql`
    SELECT a.actor_name, a.trust, t.metadata->>'source' AS source FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id
     WHERE a.thought_id = ${got.id ?? ""} ORDER BY a.seq LIMIT 1`);
  assert(audit?.actor_name === "hook:example" && audit.trust === "ingested" && audit.source === "example-hook", `its audit row names the hook as the writer, its trust ingested (${JSON.stringify(audit)})`);
  const unsigned = await fetch(`${API}/hooks/example/capture`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert(unsigned.status === 401, "an unsigned delivery: 401");
  const captures = async (text: string) => (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE t.content = ${text} AND a.actor_name = 'hook:example'`)).n;
  const staleText = `smd2755: stale ${RUN}`;
  const stale = await deliver(JSON.stringify({ text: staleText }), Math.floor(Date.now() / 1000) - 301);
  assert(stale.status === 401 && ((await stale.json()) as { code?: string }).code === "STALE_DELIVERY" && (await captures(staleText)) === 0, "a delivery signed 301 s ago: 401 STALE_DELIVERY, nothing captured");
  // The same delivery, its id and all, sent twice inside the tolerance.
  const onceText = `smd2755: once ${RUN}`;
  const once = JSON.stringify({ id: `evt-${RUN}`, text: onceText });
  const first = await deliver(once);
  const firstBody = (await first.json()) as { id?: string };
  const again = await deliver(once);
  const againBody = (await again.json()) as { id?: string; duplicate?: boolean };
  assert(first.status === 202 && typeof firstBody.id === "string", `the first: 202 and its thought (${first.status} ${JSON.stringify(firstBody)})`);
  assert(again.status === 200 && againBody.duplicate === true && againBody.id === firstBody.id, `the resend: 200, the same thought, marked a duplicate (${again.status} ${JSON.stringify(againBody)})`);
  const kept = await one<{ thought_id: string }>(sql`SELECT thought_id::text FROM plugin_example.deliveries WHERE id = ${`evt-${RUN}`}`);
  assert(kept?.thought_id === firstBody.id, "the delivery's id is kept in the plugin's own table, with its thought");
  // Kept the whole window: nine minutes on, a resend signed afresh is still the first's.
  await sql`UPDATE plugin_example.deliveries SET claimed_at = now() - interval '9 minutes' WHERE id = ${`evt-${RUN}`}`;
  const late = await deliver(once);
  const lateBody = (await late.json()) as { id?: string; duplicate?: boolean };
  assert(late.status === 200 && lateBody.duplicate === true && lateBody.id === firstBody.id, `nine minutes on, a resend is still the first's thought (${late.status} ${JSON.stringify(lateBody)})`);
  // A claim older than the window is pruned by the next delivery: a resend of the same bytes is stale by then, so the table keeps no more.
  await sql`UPDATE plugin_example.deliveries SET claimed_at = now() - interval '12 minutes' WHERE id = ${`evt-${RUN}`}`;
  const afterPrune = await deliver(JSON.stringify({ id: `evt-${RUN}-2`, text: `smd2755: later ${RUN}` }));
  const left = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM plugin_example.deliveries WHERE id = ${`evt-${RUN}`}`);
  assert(afterPrune.status === 202 && left.n === 0, `the next delivery prunes the old claim (${afterPrune.status}, ${left.n} left)`);
  // An unfinished claim — a server that stopped mid-capture — holds its id for its lease, then a retry takes it.
  const orphanText = `smd2755: orphan ${RUN}`;
  const orphan = JSON.stringify({ id: `evt-${RUN}-orphan`, text: orphanText });
  await sql`INSERT INTO plugin_example.deliveries (id, claimed_at) VALUES (${`evt-${RUN}-orphan`}, now() - interval '1 minute')`;
  const held = await deliver(orphan);
  assert(held.status === 409 && (await captures(orphanText)) === 0, `inside its lease: 409, nothing captured (${held.status})`);
  await sql`UPDATE plugin_example.deliveries SET claimed_at = now() - interval '4 minutes' WHERE id = ${`evt-${RUN}-orphan`}`;
  const taken = await deliver(orphan);
  const takenBody = (await taken.json()) as { id?: string };
  const recorded = await one<{ thought_id: string | null }>(sql`SELECT thought_id::text FROM plugin_example.deliveries WHERE id = ${`evt-${RUN}-orphan`}`);
  assert(taken.status === 202 && (await captures(orphanText)) === 1 && recorded?.thought_id === takenBody.id, `past it, the retry takes the claim and captures (${taken.status}, recorded ${recorded?.thought_id})`);
  const fresh = await one<{ fresh: boolean }>(sql`SELECT claimed_at > now() - interval '1 minute' AS fresh FROM plugin_example.deliveries WHERE id = ${`evt-${RUN}-orphan`}`);
  assert(fresh?.fresh === true, "the claim taken is dated afresh: its lease and its window start again");
  // The example's hook run over the plugin's real table, its core's capture
  // scripted: the claim's release and record as Postgres holds them, not as
  // test-plugins' stand-in table does.
  const { enabledHooks, loadPlugins, runHook } = await import("./core/plugins.ts");
  const { ok: coreOk, refuse: coreRefuse } = await import("./core/refusal.ts");
  const { SqlStore } = await import("./store-sql.ts");
  const store = new SqlStore(URL_, { max: 1, pluginPassword: PLUGIN_PW });
  const [hook] = enabledHooks(loadPlugins("example"), "example");
  const rowOf = async (id: string) => one<{ thought_id: string | null; claimed_at: string } | undefined>(sql`SELECT thought_id::text, claimed_at::text FROM plugin_example.deliveries WHERE id = ${id}`);
  /** One signed delivery of `id` through the hook, its capture `capture`, under a core whose captures may run `captureSeconds`: the answer, or the message it threw. */
  const viaHook = async (id: string, capture: () => Promise<unknown>, captureSeconds = 120) => {
    const scripted = new Proxy({}, { get: (_t, prop) => (prop === "pluginTx" ? store.pluginTx.bind(store) : prop === "captureSeconds" ? () => captureSeconds : capture) }) as never;
    const text = JSON.stringify({ id, text: `smd2755: ${id}` });
    const ts = Math.floor(Date.now() / 1000);
    try {
      return await runHook(hook, { core: scripted, secret: HOOK_SECRET }, {
        headers: { "x-example-timestamp": String(ts), "x-example-signature": hmacSha256Hex(HOOK_SECRET, `${ts}.${text}`) },
        query: {},
        body: new TextEncoder().encode(text),
        text,
      });
    } catch (e) {
      return (e as Error).message;
    }
  };
  try {
    // A capture that throws gives its claim back, matched to the microsecond, so the sender's retry runs.
    const failId = `evt-${RUN}-fail`;
    const thrown = await viaHook(failId, async () => { throw new Error("embedder down"); });
    assert(thrown === "embedder down" && (await rowOf(failId)) === undefined, `a capture that throws gives its claim back (${JSON.stringify(thrown)})`);
    // One that throws after a retry took its claim past the lease leaves the retry's claim alone.
    const takenId = `evt-${RUN}-taken`;
    const retaken = await viaHook(takenId, async () => {
      await sql`UPDATE plugin_example.deliveries SET claimed_at = now() + interval '1 second' WHERE id = ${takenId}`;
      throw new Error("timed out after the lease");
    });
    const left = await rowOf(takenId);
    assert(retaken === "timed out after the lease" && left !== undefined && left.thought_id === null, `a first attempt failing after a retry took its claim leaves the retry's claim standing (${JSON.stringify(left)})`);
    // A capture that outlived the prune is recorded all the same: the record is an upsert.
    const prunedId = `evt-${RUN}-pruned`;
    const thought = crypto.randomUUID();
    const answered = await viaHook(prunedId, async () => {
      await sql`DELETE FROM plugin_example.deliveries WHERE id = ${prunedId}`;
      return coreOk({ id: thought });
    });
    const recorded = await rowOf(prunedId);
    assert(typeof answered === "object" && answered.status === 202 && recorded?.thought_id === thought, `a capture whose claim was pruned meanwhile is recorded, and answered 202 (${JSON.stringify(answered)}, ${JSON.stringify(recorded)})`);
    // The lease follows the core's deadline (SMD-2768): at OB1_LLM_TIMEOUT=600
    // a claim four minutes old is a capture that may still be running.
    const slowId = `evt-${RUN}-slow`;
    const never = async () => { throw new Error("the capture ran"); };
    await sql`INSERT INTO plugin_example.deliveries (id, claimed_at) VALUES (${slowId}, now() - interval '4 minutes')`;
    const slowHeld = await viaHook(slowId, never, 600);
    assert(typeof slowHeld === "object" && slowHeld.status === 409, `a core whose captures may run 600 s: a claim four minutes old is 409, not taken (${JSON.stringify(slowHeld)})`);
    await sql`UPDATE plugin_example.deliveries SET claimed_at = now() - interval '661 seconds' WHERE id = ${slowId}`;
    const slowTaken = await viaHook(slowId, async () => coreOk({ id: thought }), 600);
    assert(typeof slowTaken === "object" && slowTaken.status === 202 && (await rowOf(slowId))?.thought_id === thought, `past its 660 s lease, taken (${JSON.stringify(slowTaken)})`);
    // A lease longer than the window: the prune keeps an unfinished claim
    // until its lease ends, and still drops a captured id at the window.
    const longId = `evt-${RUN}-long`;
    const doneId = `evt-${RUN}-done`;
    await sql`INSERT INTO plugin_example.deliveries (id, claimed_at) VALUES (${longId}, now() - interval '12 minutes')`;
    await sql`INSERT INTO plugin_example.deliveries (id, thought_id, claimed_at) VALUES (${doneId}, ${thought}, now() - interval '12 minutes')`;
    const longHeld = await viaHook(longId, never, 1200);
    const kept = await rowOf(longId);
    assert(typeof longHeld === "object" && longHeld.status === 409 && kept !== undefined && kept.thought_id === null && (await rowOf(doneId)) === undefined,
      `a core whose captures may run 1200 s: a claim twelve minutes old outlives the eleven-minute window, 409, while a captured id that old is pruned (${JSON.stringify(longHeld)}, ${JSON.stringify(kept)})`);
    // Scopes: two hooks' ids in the one table, each pruned by its own window.
    const { onceById } = await import("./plugin-sdk.ts");
    const handle = { db: { tx: <R>(fn: (q: PluginSql) => Promise<R>): Promise<R> => store.pluginTx("example", fn) }, captureSeconds: 120 };
    const forGood = `rw-${RUN}`;
    const shortLived = `ev-${RUN}`;
    await sql`INSERT INTO plugin_example.deliveries (id, thought_id, claimed_at) VALUES (${`readwise ${forGood}`}, ${thought}, now() - interval '12 minutes'), (${`events ${shortLived}`}, ${thought}, now() - interval '12 minutes')`;
    const once = (scope: string, id: string, keepSeconds: number) => onceById(handle, id, async () => ({ value: "ran", thoughtId: thought }), { keepSeconds, scope });
    const fresh = await once("events", `ev-${RUN}-new`, 660);
    const survivors = (await sql`SELECT id FROM plugin_example.deliveries WHERE id IN (${`readwise ${forGood}`}, ${`events ${shortLived}`})`).map((r: { id: string }) => r.id);
    assert("ran" in fresh && JSON.stringify(survivors) === JSON.stringify([`readwise ${forGood}`]), `a scope's claim prunes its own scope's old ids, not another's (${JSON.stringify(survivors)})`);
    const again = await once("readwise", forGood, Infinity);
    const elsewhere = await once("events", forGood, 660);
    assert("duplicate" in again && again.duplicate === thought && "ran" in elsewhere, `so a hook kept for good still knows its id twelve minutes on, and the same id under another scope is another delivery (${JSON.stringify(again)}, ${JSON.stringify(elsewhere)})`);
    // The index onceById's doc comment gives a plugin keeping one scope for
    // good beside one that prunes: the prune, as onceById sends it, reads it
    // past a kept scope's old rows rather than scanning them.
    const docIndex = /`(CREATE INDEX IF NOT EXISTS deliveries_by_scope ON deliveries [^`]+)`/.exec(readFileSync(new URL("./plugin-sdk.ts", import.meta.url), "utf8"))?.[1] ?? "";
    await sql.unsafe(docIndex.replace(" ON deliveries ", " ON plugin_example.deliveries "));
    await sql`INSERT INTO plugin_example.deliveries (id, thought_id, claimed_at) SELECT 'kept ' || ${RUN} || '-' || n, ${thought}, now() - interval '1 day' FROM generate_series(1, 5000) n`;
    await sql`ANALYZE plugin_example.deliveries`;
    let plan = "";
    const explaining = {
      db: {
        tx: <R>(fn: (q: PluginSql) => Promise<R>): Promise<R> => store.pluginTx("example", (q) => fn(((strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!strings[0].startsWith("DELETE FROM deliveries WHERE claimed_at")) return q(strings, ...values);
          // Frozen, as a template's are: pluginTx takes nothing else.
          // `raw` is not enumerable, as a template object's own is not: from Bun 1.5 the client refuses one whose `raw` is (SMD-5689).
          const explain = Object.freeze(Object.defineProperty(["EXPLAIN " + strings[0], ...strings.slice(1)], "raw", { value: Object.freeze(["EXPLAIN " + strings.raw[0], ...strings.raw.slice(1)]) }));
          return q(explain as unknown as TemplateStringsArray, ...values).then((rows) => { plan = rows.map((r) => String(Object.values(r)[0])).join("\n"); return []; });
        }) as PluginSql)),
      },
      captureSeconds: 120,
    };
    await onceById(explaining, `ev-${RUN}-plan`, async () => ({ value: 0, thoughtId: thought }), { keepSeconds: 660, scope: "events" });
    assert(/deliveries_by_scope/.test(plan) && /Index Cond: .*CASE/.test(plan), `the doc comment's index is the one the scoped prune reads (${plan.replace(/\s+/g, " ").slice(0, 160)})`);
    await sql`DELETE FROM plugin_example.deliveries WHERE id LIKE ${`kept ${RUN}-%`}`;
    await sql.unsafe("DROP INDEX plugin_example.deliveries_by_scope");
    // A deferred capture (SMD-2767): a hook of the example's plugin that
    // answers once its id is claimed and leaves the capture to ctx.defer, run
    // through runHook over the real table — recorded against its id as an
    // awaited one is, and given back when it throws, with one fault line.
    const tracked: Promise<unknown>[] = [];
    const deferredFaults: string[] = [];
    const laterHook = {
      plugin: "example", name: "later", path: "/hooks/example/later", description: "Answers before its capture.", calls: ["capture_thought" as const],
      handler: async (ctx: Parameters<typeof hook.handler>[0], req: { text: string }) => {
        const { id } = JSON.parse(req.text) as { id: string };
        const once = await onceById(ctx, id, async () => {
          const captured = await ctx.call("capture_thought", { content: `smd2767: ${id}`, source: "example-hook", trust: "ingested" });
          return { value: captured, thoughtId: captured.ok ? captured.value.id : null };
        }, { keepSeconds: 660, defer: true });
        if ("duplicate" in once) return { status: 200 as const, body: { id: once.duplicate, duplicate: true } };
        if ("inFlight" in once) return { status: 409 as const, body: { code: "IN_FLIGHT", retryable: true } };
        return { status: 202 as const, body: { accepted: true } };
      },
    };
    const deferredVia = (id: string, capture: () => Promise<unknown>) => {
      const scripted = new Proxy({}, { get: (_t, prop) => (prop === "pluginTx" ? store.pluginTx.bind(store) : prop === "captureSeconds" ? () => 120 : capture) }) as never;
      const text = JSON.stringify({ id });
      return runHook(laterHook, { core: scripted, secret: HOOK_SECRET, track: (run) => { const p = run(); tracked.push(p); return p; }, deferredFault: (m) => deferredFaults.push(m) }, { headers: {}, query: {}, body: new TextEncoder().encode(text), text });
    };
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const laterId = `evt-${RUN}-later`;
    // With a deadline: an answer that waited for the capture would wait on `held` for good.
    const first = await Promise.race([
      deferredVia(laterId, async () => { await held; return coreOk({ id: thought }); }),
      Bun.sleep(5000).then(() => { throw new Error("the deferred capture's answer waited for the capture"); }),
    ]);
    const claimRow = await rowOf(laterId);
    const meanwhile = await deferredVia(laterId, async () => coreOk({ id: thought }));
    assert(first.status === 202 && claimRow !== undefined && claimRow.thought_id === null && meanwhile.status === 409,
      `a deferred capture: 202 once its id is claimed, and a resend while it runs is 409 (${first.status}, ${JSON.stringify(claimRow)}, ${meanwhile.status})`);
    release();
    await Promise.all(tracked);
    const afterwards = await deferredVia(laterId, async () => coreOk({ id: thought }));
    assert((await rowOf(laterId))?.thought_id === thought && afterwards.status === 200 && (afterwards.body as { id?: string }).id === thought && deferredFaults.length === 0,
      `once it ends, it is recorded against its id as an awaited capture is, and a resend is that thought's duplicate (${JSON.stringify(afterwards)})`);
    const failingId = `evt-${RUN}-later-fails`;
    const failing = await deferredVia(failingId, async () => { throw new Error("embedder down"); });
    await Promise.all(tracked);
    assert(failing.status === 202 && (await rowOf(failingId)) === undefined && JSON.stringify(deferredFaults) === JSON.stringify([`delivery ${failingId} (its id given back): embedder down`]),
      `a deferred capture that throws: answered 202 all the same, its claim given back, one fault naming the delivery (${failing.status}, ${JSON.stringify(deferredFaults)})`);
    const refusedId = `evt-${RUN}-later-refused`;
    const refused = await deferredVia(refusedId, async () => coreRefuse({ code: "SUPERSEDES_UNJUDGED", retryable: true, cause: "registry_away" }));
    await Promise.all(tracked);
    assert(refused.status === 202 && (await rowOf(refusedId)) === undefined && deferredFaults.at(-1) === `delivery ${refusedId} (its id given back): no thought captured`,
      `a deferred capture the core refuses: its claim given back and a fault naming the delivery, not lost without a word (${JSON.stringify(deferredFaults.at(-1))})`);
    // A deferred capture whose model call waits for a slot of its background share past its lease (SMD-3379 PR 2b-2b,
    // the maintainer, 2026-11-08): its claim is renewed while it waits, so a resend is still told to retry, not run
    // again; once the slot is free it runs, and is recorded. A lease of 2 s and a wait of 5.
    {
      const { installBackgroundSlots } = await import("./slots.ts");
      const { asBackground, modelCall } = await import("./model-call.ts");
      const slots = installBackgroundSlots({ url: URL_!, raw: "chat=1", log: () => {} });
      const slotCall = (run: () => Promise<unknown>) => modelCall({ type: "chat", model: "lease-test", base: "http://127.0.0.1:9/v1", local: true, purpose: "test" }, run);
      let freeSlot: () => void = () => {};
      const slotFree = new Promise<void>((resolve) => { freeSlot = resolve; });
      let freeSlot2: () => void = () => {};
      const slotFree2 = new Promise<void>((resolve) => { freeSlot2 = resolve; });
      let holderRunning: () => void = () => {};
      const holderIn = new Promise<void>((resolve) => { holderRunning = resolve; });
      // Another background call holds the one slot until it is freed.
      const holder = asBackground(() => slotCall(async () => { holderRunning(); await slotFree; }));
      await holderIn;
      let runs = 0;
      const waitingHook = {
        ...laterHook, name: "waiting", path: "/hooks/example/waiting",
        handler: async (ctx: Parameters<typeof hook.handler>[0], req: { text: string }) => {
          const { id, lease, before } = JSON.parse(req.text) as { id: string; lease: number; before: number };
          const once = await onceById(ctx, id, async () => {
            runs += 1;
            // Work that takes most of the lease before the call that waits (review pass 1).
            if (before) await Bun.sleep(before);
            await slotCall(async () => undefined);
            const captured = await ctx.call("capture_thought", { content: `smd3379: ${id}`, source: "example-hook", trust: "ingested" });
            return { value: captured, thoughtId: captured.ok ? captured.value.id : null };
          }, { keepSeconds: 660, defer: true, leaseSeconds: lease });
          if ("duplicate" in once) return { status: 200 as const, body: { id: once.duplicate, duplicate: true } };
          if ("inFlight" in once) return { status: 409 as const, body: { code: "IN_FLIGHT", retryable: true } };
          return { status: 202 as const, body: { accepted: true } };
        },
      };
      const waitingVia = (id: string, lease = 2, before = 0) => {
        const scripted = new Proxy({}, { get: (_t, prop) => (prop === "pluginTx" ? store.pluginTx.bind(store) : prop === "captureSeconds" ? () => 120 : async () => coreOk({ id: thought })) }) as never;
        return runHook(waitingHook, { core: scripted, secret: HOOK_SECRET, track: (run) => { const p = run(); tracked.push(p); return p; }, deferredFault: (m) => deferredFaults.push(m) }, { headers: {}, query: {}, body: new TextEncoder().encode(JSON.stringify({ id, lease, before })), text: JSON.stringify({ id, lease, before }) });
      };
      const waitingId = `evt-${RUN}-waits-for-a-slot`;
      try {
        const firstWaiting = await waitingVia(waitingId);
        await Bun.sleep(5000);
        const resent = await waitingVia(waitingId);
        freeSlot();
        await holder;
        await Promise.all(tracked);
        assert(firstWaiting.status === 202 && resent.status === 409 && runs === 1 && (await rowOf(waitingId))?.thought_id === thought,
          `a deferred capture waiting for a slot 5 s past a 2 s lease keeps its claim: a resend is 409, the run made once, and recorded (${firstWaiting.status}, ${resent.status}, ${runs} run(s))`);
        // A wait that begins late in the lease is renewed as it begins (review pass 1: the first renewal came a third of
        // the lease after, past it): a 3 s lease, 2.7 s of work, then the wait; a resend at 3.3 s is 409.
        const holder2 = asBackground(() => slotCall(async () => { await slotFree2; }));
        await Bun.sleep(100);
        const lateId = `evt-${RUN}-waits-late`;
        const runsBefore = runs;
        const lateFirst = await waitingVia(lateId, 3, 2700);
        await Bun.sleep(3300);
        const lateResent = await waitingVia(lateId, 3, 2700);
        freeSlot2();
        await holder2;
        await Promise.all(tracked);
        assert(lateFirst.status === 202 && lateResent.status === 409 && runs === runsBefore + 1 && (await rowOf(lateId))?.thought_id === thought,
          `a wait that begins 2.7 s into a 3 s lease renews the claim as it begins: a resend at 3.3 s is 409, the run made once (${lateFirst.status}, ${lateResent.status}, ${runs - runsBefore} run(s))`);
      } finally {
        freeSlot();
        freeSlot2();
        await slots.uninstall();
      }
    }
    // A handler that fails after claiming with defer: its sender is told 500
    // and retries, so the claim is given back now, not left to the lease.
    const brokenHook = { ...laterHook, name: "broken", path: "/hooks/example/broken",
      handler: async (ctx: Parameters<typeof hook.handler>[0], req: { text: string }) => {
        await laterHook.handler(ctx, req);
        throw new Error("the handler's own fault, after its claim");
      } };
    const brokenId = `evt-${RUN}-later-broken`;
    const brokenText = JSON.stringify({ id: brokenId });
    const scriptedOk = new Proxy({}, { get: (_t, prop) => (prop === "pluginTx" ? store.pluginTx.bind(store) : prop === "captureSeconds" ? () => 120 : async () => coreOk({ id: thought })) }) as never;
    const brokenSaid = await runHook(brokenHook, { core: scriptedOk, secret: HOOK_SECRET, track: (run) => { const p = run(); tracked.push(p); return p; }, deferredFault: (m) => deferredFaults.push(m) },
      { headers: {}, query: {}, body: new TextEncoder().encode(brokenText), text: brokenText }).then(() => "", (e: Error) => e.message);
    // Retried the moment the 500 is in hand, nothing awaited between (review pass 3). That the discard ran before the 500 is the unit suite's to hold, whose discard is slow: here the release reaches the table first either way.
    const retried = await deferredVia(brokenId, async () => coreOk({ id: thought }));
    await Promise.all(tracked);
    assert(brokenSaid === "the handler's own fault, after its claim" && retried.status === 202 && (await rowOf(brokenId))?.thought_id === thought,
      `a handler that fails after a deferred claim gives the id back at once: the sender's retry of its 500 is claimed and captured, not told 409 until the lease (${retried.status})`);
  } finally {
    await store.close();
  }
}

console.log("\n[7] The plugin's handle: its own table, named bare; a core table refused by Postgres");
{
  const { SqlStore } = await import("./store-sql.ts");
  const store = new SqlStore(URL_, { max: 1, pluginPassword: PLUGIN_PW });
  try {
    const mine = await store.pluginTx("example", (q) => q<{ n: number }>`SELECT count(*)::int AS n FROM notes`);
    assert(mine[0].n >= 2, `its own table, named bare (${mine[0].n})`);
    let said = "";
    try { await store.pluginTx("example", (q) => q`SELECT count(*) FROM thoughts`); } catch (e) { said = (e as Error).message; }
    assert(/permission denied/.test(said), `a core table through the handle: refused by Postgres (${said.slice(0, 80)})`);
    said = "";
    try { await store.pluginTx("example", (q) => q`SELECT count(*) FROM public.thought_audit`); } catch (e) { said = (e as Error).message; }
    assert(/permission denied/.test(said), "a core table named with its schema: refused too");
    const value = await store.pluginTx("example", (q) => q<{ v: string }>`SELECT ${"x'); DROP TABLE notes; --"}::text AS v`);
    assert(value[0].v === "x'); DROP TABLE notes; --", "a value is a bound parameter, never SQL");
    said = "";
    try { await store.pluginTx("Example", async () => 1); } catch (e) { said = (e as Error).message; }
    assert(/is not a plugin name/.test(said), "a name that is no plugin's shape is refused before it reaches SQL");
    said = "";
    try { await store.pluginTx(`unmigrated${RUN}`, async () => 1); } catch (e) { said = (e as Error).message; }
    assert(said.startsWith(`plugin unmigrated${RUN} cannot log in as ob1_plugins_unmigrated${RUN}: ctx.db reaches the tables its migrations make`), `a plugin with no login role — no migrations, or none applied — is told so (${said.slice(0, 120)})`);
    // What a plugin's SQL leaves on its session — a temp table, which Postgres
    // searches before any schema, a session search_path — is on the plugin's
    // own connections: the core's queries, on a pool of one connection here,
    // never meet it.
    const before = await store.countThoughts();
    await store.pluginTx("example", (q) => q`CREATE TEMP TABLE thoughts AS SELECT generate_series(1, 50) AS id`);
    await store.pluginTx("example", (q) => q`SELECT set_config('search_path', 'plugin_example', false)`);
    assert((await store.countThoughts()) === before && before >= 1, `a temp table named thoughts and a session path, left by a plugin, do not reach the core's queries (${before} thoughts, as before)`);
    // The handle's own escape: undoing the plugin's role lands on its own login role, never on the server's role.
    said = "";
    try { await store.pluginTx("example", async (q) => { await q`RESET ROLE`; return q`SELECT count(*) FROM thoughts`; }); } catch (e) { said = (e as Error).message; }
    assert(/permission denied/.test(said), `a handler that resets the role still reaches no core table: its pool logs in as ob1_plugins_example (${said.slice(0, 80)})`);
    const [{ who }] = await store.pluginTx("example", async (q) => { await q`RESET ROLE`; return q<{ who: string }>`SELECT current_user AS who`; });
    assert(who === "ob1_plugins_example", `and the role it lands on is the plugin's own login role (${who})`);
    said = "";
    const built = "SELECT 1";
    try { await store.pluginTx("example", (q) => q(Object.assign([built], { raw: [built] }) as unknown as TemplateStringsArray)); } catch (e) { said = (e as Error).message; }
    assert(/is a tagged template/.test(said), "an array built at run time is refused: the handle takes a template's own strings");
  } finally {
    await store.close();
  }
}

console.log("\n[7b] Runs (SMD-5501): a run opened as its caller, its input fetched once per handle by its plugin's `run` key, and the pair acting as the caller within the run's bound; each refusal its own code, a call held against the close, and an audit row naming the caller, the key and the run");
{
  const { SqlStore } = await import("./store-sql.ts");
  const { openRun, runDigestOf, mintRunSecret } = await import("./core/runs.ts");
  const { hookPrincipal } = await import("./core/plugins.ts");
  const { plugins: enabledPlugins } = await import("./root.ts");
  const store = new SqlStore(URL_, { max: 2 });
  // The run listener (SMD-5670): the same app through its run door, as api.ts's run server serves it. Run calls are
  // made there; the main listener refuses them.
  const { app: restCore } = await import("./api.ts");
  const runListener = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req: Request) => restCore.fetch(req, { door: "run" }) });
  const RUN_API = `http://127.0.0.1:${runListener.port}`;
  try {
    type Answer = { status: number; body: Record<string, unknown> };
    const call = async (method: string, path: string, body: unknown, headers: Record<string, string>, base = RUN_API): Promise<Answer> => {
      const r = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    const pairOf = (key: string | null, run?: string): Record<string, string> => ({ ...(key ? { "x-brain-key": key } : {}), ...(run !== undefined ? { "x-brain-run": run } : {}) });
    const fetchInput = (key: string | null, handle: unknown) => call("POST", "/v1/run-input", { handle }, pairOf(key));
    const said = (a: Answer) => `${a.status} ${JSON.stringify(a.body).slice(0, 160)}`;

    // A key's agent is made at its first use, so each key below is used once first. The plugin a `run` key serves is
    // its agent's metadata (the maintainer's choice of 2026-12-24), which provisioning sets (SMD-5675) and this section
    // sets by hand. run-bare's names none.
    for (const k of [KEYS.runExample, KEYS.runOther, KEYS.runBare]) await fetchInput(k, "0".repeat(32));
    await sql`UPDATE ob1_agents SET metadata = metadata || '{"plugin": "example"}'::jsonb WHERE label = 'run-example'`;
    await sql`UPDATE ob1_agents SET metadata = metadata || '{"plugin": "other"}'::jsonb WHERE label = 'run-other'`;
    await rest("GET", "/v1/whoami", undefined, KEYS.runCaller);
    const agentOf = async (raw: string) => (await one<{ id: string } | undefined>(sql`SELECT canonical_agent_id::text AS id FROM ob1_agent_keys WHERE key_hash = ${hashKey(raw)}`))?.id;
    const writerAgent = await agentOf(KEYS.writer);
    const runKeyAgent = await agentOf(KEYS.runExample);
    const callerOf = (name: string, raw: string, scope: "read" | "write", agentId?: string) => ({ name, scope, keyHash: hashKey(raw), ...(agentId ? { agentId } : {}) });
    const open = (o: { caller: ReturnType<typeof callerOf> | ReturnType<typeof hookPrincipal>; declaration?: string; declarationKind?: "operation" | "hook"; class?: "live" | "background"; deadlineSeconds?: number; input?: unknown }) =>
      openRun(store, { plugins: enabledPlugins(), plugin: "example", declarationKind: o.declarationKind ?? "operation", declaration: o.declaration ?? "recent", class: o.class ?? "live", deadlineSeconds: o.deadlineSeconds ?? 60, input: o.input ?? { limit: 2 }, caller: o.caller });
    const rowOf = (runId: string) => one<{ bound: string; caller_name: string; fetched_at: string | null; state: string } | undefined>(sql`SELECT bound, caller_name, fetched_at, state FROM coordinator_runs WHERE id_sha256 = sha256(decode(${runId}, 'hex'))`);

    // The bound: a write key's run of a read operation is a read-scope run.
    const a = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const aRow = await rowOf(a.runId);
    assert(aRow?.bound === "read" && aRow.caller_name === "writer" && aRow.state === "open" && aRow.fetched_at === null, `a write key's run of a read operation opens bound read, as its caller, nothing fetched (${JSON.stringify(aRow)})`);
    assert(a.runDigest === runDigestOf(a.runId) && /^[0-9a-f]{64}$/.test(a.runDigest), "an opened run answers its digest beside its id, for the calls that name it without its secret");

    // The fetch: refused before it spends, then answered once.
    const noKey = await fetchInput(null, a.handle);
    const clientKey = await fetchInput(KEYS.writer, a.handle);
    assert(noKey.status === 401 && noKey.body.code === "UNAUTHORIZED" && noKey.body.credential === "run" && clientKey.status === 401 && clientKey.body.code === "UNAUTHORIZED",
      `a fetch with no key, or a caller's key, is refused: 401 UNAUTHORIZED, credential run (${said(noKey)}; ${said(clientKey)})`);
    const badBody = await call("POST", "/v1/run-input", { handle: a.handle.toUpperCase() }, pairOf(KEYS.runExample));
    const extra = await call("POST", "/v1/run-input", { handle: a.handle, run: "x" }, pairOf(KEYS.runExample));
    assert(badBody.status === 400 && badBody.body.code === "REFUSED_INPUT" && extra.status === 400 && extra.body.code === "REFUSED_INPUT", `a body that is not the handle alone is refused: 400 REFUSED_INPUT (${said(badBody)}; ${said(extra)})`);
    const other = await fetchInput(KEYS.runOther, a.handle);
    const bare = await fetchInput(KEYS.runBare, a.handle);
    assert(other.status === 403 && other.body.code === "RUN_WRONG_PLUGIN" && bare.status === 403 && bare.body.code === "RUN_KEY_NO_PLUGIN",
      `another plugin's run key is refused RUN_WRONG_PLUGIN, and one whose agent names no plugin RUN_KEY_NO_PLUGIN (${said(other)}; ${said(bare)})`);
    assert((await rowOf(a.runId))?.fetched_at === null, "and neither spent the handle: nothing fetched");
    const unknown = await fetchInput(KEYS.runExample, "f".repeat(32));
    assert(unknown.status === 404 && unknown.body.code === "NO_SUCH_HANDLE", `a handle no run holds: 404 NO_SUCH_HANDLE (${said(unknown)})`);
    const first = await fetchInput(KEYS.runExample, a.handle);
    assert(first.status === 200 && first.body.run === `${a.runId}.1` && JSON.stringify(first.body.input) === JSON.stringify({ limit: 2 }),
      `its plugin's run key fetches the input once, with the run's pair value: the id and execution 1 (${said(first)})`);
    assert((await rowOf(a.runId))?.fetched_at !== null, "and the run's row says a handle was spent");
    const again = await fetchInput(KEYS.runExample, a.handle);
    assert(again.status === 409 && again.body.code === "HANDLE_SPENT", `a second fetch with the spent handle: 409 HANDLE_SPENT (${said(again)})`);
    const pair = String(first.body.run);
    // Five fetches at once with one handle: one is answered, four are told it is spent (review pass 1).
    const raced = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const racing = await Promise.all(Array.from({ length: 5 }, () => fetchInput(KEYS.runExample, raced.handle)));
    assert(racing.filter((x) => x.status === 200).length === 1 && racing.filter((x) => x.status === 409 && x.body.code === "HANDLE_SPENT").length === 4,
      `five fetches at once with one handle: one answered, four HANDLE_SPENT (${racing.map((x) => x.status).join(", ")})`);
    // Any JSON value comes back as it went in: a string stays a string, an object an object, nested values and all.
    // A NUL and a lone surrogate among them, which jsonb refuses in a value (review pass 3): a handler takes them.
    const shapesIn: unknown[] = ["a string input", [1, "two", null], { nested: { a: [true, 1.5] }, text: "{\"not\": \"parsed\"}" }, { nul: "a\u0000b", lone: "\ud800 alone" }];
    const roundTrips: unknown[] = [];
    for (const input of shapesIn) {
      const r = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent), input });
      roundTrips.push((await fetchInput(KEYS.runExample, r.handle)).body.input);
    }
    // Compared with each object's keys sorted: jsonb keeps an object's keys in an order of its own.
    const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v;
    assert(JSON.stringify(canonical(roundTrips)) === JSON.stringify(canonical(shapesIn)), `each input comes back as the value it was (${JSON.stringify(roundTrips).slice(0, 200)})`);

    // The pair acts as the caller, within the bound and the declaration's calls.
    const listed = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, pair));
    assert(listed.status === 200 && Array.isArray(listed.body.thoughts), `the pair calls list_thoughts, which its declaration lists (${said(listed)})`);
    const undeclared = await call("GET", `/v1/thoughts/${"0".repeat(8)}-0000-4000-8000-000000000000`, undefined, pairOf(KEYS.runExample, pair));
    assert(undeclared.status === 403 && undeclared.body.code === "CALL_NOT_DECLARED" && undeclared.body.call === "fetch", `a call the declaration does not list is refused: 403 CALL_NOT_DECLARED (${said(undeclared)})`);
    const write = await call("POST", "/v1/thoughts", { content: "a write through a read run" }, pairOf(KEYS.runExample, pair));
    assert(write.status === 403 && write.body.code === "CALL_NOT_DECLARED", `a write made with the read-scope run is refused (${said(write)})`);
    const whoami = await call("GET", "/v1/whoami", undefined, pairOf(KEYS.runExample, pair));
    const pluginOp = await call("GET", "/v1/plugins/example/recent", undefined, pairOf(KEYS.runExample, pair));
    assert(whoami.status === 403 && whoami.body.code === "CALL_NOT_DECLARED" && pluginOp.status === 403 && pluginOp.body.code === "CALL_NOT_DECLARED",
      `a route that is no core operation refuses the pair: 403 CALL_NOT_DECLARED (${said(whoami)}; ${said(pluginOp)})`);

    // Each half alone, and a pair that names no run it may act as.
    const idAlone = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(null, pair));
    const idWithCaller = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.writer, pair));
    // The run key alone is no run call: the run listener refuses it as one (RUN_CALLS_ONLY), and the main listener
    // reads it as no caller, as a wrong key (SMD-5670).
    const keyAlone = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample));
    const keyAloneMain = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample), API);
    assert(idAlone.status === 401 && idAlone.body.code === "RUN_ID_ALONE" && idWithCaller.status === 401 && idWithCaller.body.code === "RUN_ID_ALONE"
      && keyAlone.status === 404 && keyAlone.body.code === "RUN_CALLS_ONLY" && keyAloneMain.status === 401 && keyAloneMain.body.code === "UNAUTHORIZED",
      `the run id alone, or beside a caller's key, is RUN_ID_ALONE; the run key alone is no run call: RUN_CALLS_ONLY on the run listener, UNAUTHORIZED on the main one (${said(idAlone)}; ${said(idWithCaller)}; ${said(keyAlone)}; ${said(keyAloneMain)})`);
    const onMain = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, pair), API);
    const fetchOnMain = await call("POST", "/v1/run-input", { handle: "0".repeat(32) }, pairOf(KEYS.runExample), API);
    assert(onMain.status === 403 && onMain.body.code === "RUN_LISTENER_ONLY" && fetchOnMain.status === 403 && fetchOnMain.body.code === "RUN_LISTENER_ONLY",
      `the main listener refuses a run's pair and a fetch, RUN_LISTENER_ONLY (${said(onMain)}; ${said(fetchOnMain)})`);
    const shapes = await Promise.all([a.runId, `${a.runId}.0`, `${a.runId.toUpperCase()}.1`, `${"e".repeat(32)}.1`].map((v) => call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, v))));
    assert(shapes.every((s) => s.status === 401 && s.body.code === "NO_SUCH_RUN"), `a value of another shape, or an id that names no run: 401 NO_SUCH_RUN (${shapes.map(said).join("; ")})`);
    const otherKey = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runOther, pair));
    const bareKey = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runBare, pair));
    assert(otherKey.status === 403 && otherKey.body.code === "RUN_WRONG_PLUGIN" && bareKey.status === 403 && bareKey.body.code === "RUN_KEY_NO_PLUGIN",
      `the run's id with another plugin's run key: RUN_WRONG_PLUGIN; with one naming none: RUN_KEY_NO_PLUGIN (${said(otherKey)}; ${said(bareKey)})`);
    const forwarded = await call("GET", "/v1/thoughts?limit=1", undefined, { ...pairOf(KEYS.runExample, pair), "x-brain-forwarder": "anything" });
    assert(forwarded.status === 401 && forwarded.body.code === "UNAUTHORIZED" && forwarded.body.credential === "forwarder", `a run's call is never forwarded: the forwarder slot beside it is refused (${said(forwarded)})`);
    const later = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, `${a.runId}.2`));
    assert(later.status === 401 && later.body.code === "RUN_SUPERSEDED", `an execution the run has not reached is refused RUN_SUPERSEDED (${said(later)})`);

    // A newer handle ends the earlier execution (the maintainer's choice of 2026-12-24): its pair is refused from then on.
    await sql`UPDATE coordinator_run_inputs SET handle_sha256 = sha256('\\x01'::bytea), handle_made_at = clock_timestamp(), handle_spent_at = NULL, handles_made = handles_made + 1
               WHERE run_sha256 = sha256(decode(${a.runId}, 'hex'))`;
    const superseded = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, pair));
    const second = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, `${a.runId}.2`));
    assert(superseded.status === 401 && superseded.body.code === "RUN_SUPERSEDED" && second.status === 200,
      `after a new handle, the first execution's pair is refused RUN_SUPERSEDED, and the second's acts (${said(superseded)}; ${said(second)})`);

    // A caller whose key is revoked mid-run: its run's next call and fetch are refused, read fresh, not from the cache.
    const runCaller = callerOf("run-caller", KEYS.runCaller, "write", await agentOf(KEYS.runCaller));
    const b = await open({ caller: runCaller });
    const b2 = await open({ caller: runCaller });
    const bPair = String((await fetchInput(KEYS.runExample, b.handle)).body.run);
    const before = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, bPair));
    await sql`UPDATE ob1_agent_keys SET revoked_at = now(), revoked_reason = 'SMD-5501 [7b]' WHERE key_hash = ${hashKey(KEYS.runCaller)}`;
    try {
      const after = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, bPair));
      const fetched = await fetchInput(KEYS.runExample, b2.handle);
      assert(before.status === 200 && after.status === 401 && after.body.code === "RUN_CALLER_REVOKED" && fetched.status === 401 && fetched.body.code === "RUN_CALLER_REVOKED",
        `a run acts until its caller is revoked, and its next call and fetch are refused RUN_CALLER_REVOKED (${said(before)}; ${said(after)}; ${said(fetched)})`);
      assert((await rowOf(b2.runId))?.fetched_at === null, "and the refused fetch spent nothing");
    } finally {
      await sql`UPDATE ob1_agent_keys SET revoked_at = NULL, revoked_reason = NULL WHERE key_hash = ${hashKey(KEYS.runCaller)}`;
    }

    // Past the deadline: its calls and its fetch are refused.
    const c = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent), deadlineSeconds: 1 });
    const c2 = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent), deadlineSeconds: 1 });
    const cPair = String((await fetchInput(KEYS.runExample, c.handle)).body.run);
    await Bun.sleep(1_200);
    const late = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, cPair));
    const lateFetch = await fetchInput(KEYS.runExample, c2.handle);
    assert(late.status === 401 && late.body.code === "RUN_PAST_DEADLINE" && lateFetch.status === 401 && lateFetch.body.code === "RUN_PAST_DEADLINE",
      `a run past its deadline: its call and its fetch are refused RUN_PAST_DEADLINE (${said(late)}; ${said(lateFetch)})`);

    // A declaration its plugin no longer has: the run calls nothing. openRun opens no such run (it reads the enabled
    // plugins' declarations), so the run is written to the store directly, as a plugin narrowed since would leave it.
    let unopened = "";
    try { await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent), declaration: "no_such_op" }); } catch (e) { unopened = (e as Error).message; }
    assert(/no enabled plugin declares/.test(unopened), `openRun opens no run of a declaration no enabled plugin has (${unopened.slice(0, 100)})`);
    const g = { runId: mintRunSecret(), handle: mintRunSecret() };
    await store.openRun({ ...g, caller: { name: "writer", scope: "write", keyHash: hashKey(KEYS.writer), agentId: writerAgent ?? null, actName: null, actAgentId: null }, plugin: "example", declarationKind: "operation", declaration: "no_such_op", bound: "read", class: "live", deadlineSeconds: 60, input: {} });
    const gone = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, String((await fetchInput(KEYS.runExample, g.handle)).body.run)));
    assert(gone.status === 403 && gone.body.code === "RUN_DECLARATION_GONE", `a run whose declaration the plugin no longer has: 403 RUN_DECLARATION_GONE (${said(gone)})`);

    // A key that does not cover the declaration opens no run, and nor does a run's own pair.
    let refusedOpen = "";
    try { await open({ caller: callerOf("reader", KEYS.reader, "read"), declaration: "add_note" }); } catch (e) { refusedOpen = (e as Error).message; }
    assert(/does not cover/.test(refusedOpen), `a read key's run of a write operation is not opened (${refusedOpen.slice(0, 100)})`);
    let nested = "";
    try { await open({ caller: { ...callerOf("writer", KEYS.writer, "write", writerAgent), run: "c".repeat(64) } }); } catch (e) { nested = (e as Error).message; }
    assert(/opens no run of its own/.test(nested), `a run's own pair opens no root run in its caller's name (${nested.slice(0, 100)})`);

    // The audit: a write through a run names the caller as subject, the run key as act, and the run's digest.
    const h = await open({ caller: hookPrincipal("example"), declarationKind: "hook", declaration: "capture", class: "background", input: { text: "x" } });
    const hPair = String((await fetchInput(KEYS.runExample, h.handle)).body.run);
    const captured = await call("POST", "/v1/thoughts", { content: "a capture through a hook's run" }, pairOf(KEYS.runExample, hPair));
    const audit = await one<{ actor_name: string; act: string | null; act_agent: string | null; run: string | null } | undefined>(sql`
      SELECT actor_name, actor_context->'act'->>'name' AS act, actor_context->'act'->>'agent_id' AS act_agent, actor_context->>'run' AS run
        FROM thought_audit WHERE thought_id = ${String(captured.body.id)}::uuid AND action = 'capture'`);
    assert(captured.status === 201 && audit?.actor_name === "hook:example" && audit.act === "run-example" && audit.act_agent === runKeyAgent && audit.run === runDigestOf(h.runId),
      `a capture through the hook's run is audited as the hook's caller, the run key as act and the run's digest as run (${said(captured)}; ${JSON.stringify(audit)})`);
    assert(audit?.run !== h.runId, "the audit row holds the digest, never the run's id");
    // Answered as its caller's own key would be (review pass 1): a capture-bound run is told what a capture key is
    // told, never the tags, the embedding call's reasons or the provider, which the forwarder alone is given whole.
    assert(!("tags" in captured.body) && !("embeddings" in captured.body) && "embeddingCall" in captured.body,
      `a capture through a capture-bound run is answered as a capture key's, trimmed (${Object.keys(captured.body).join(", ")})`);
    // What the example's hook handler captures, its run captures too. The example reserves no source (core/index.ts's
    // LABEL_FREE_PLUGINS), so test-rest [18] shows that its plugin rides with the call.
    const owned = await call("POST", "/v1/thoughts", { content: "a capture under the example hook's source", source: "example-hook", trust: "ingested" }, pairOf(KEYS.runExample, hPair));
    assert(owned.status === 201, `the hook's run captures as its handler does, under its source and trust (${said(owned)})`);

    // A run key the registry has revoked: refused REVOKED at a call and at a fetch, nothing spent (review pass 1).
    await sql`WITH a AS (INSERT INTO ob1_agents (label, metadata) VALUES ('run-gone', '{"plugin": "example"}'::jsonb) RETURNING canonical_agent_id)
              INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id, revoked_at, revoked_reason) SELECT ${hashKey(KEYS.runGone)}, canonical_agent_id, now(), 'SMD-5501 [7b]' FROM a`;
    const k = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const goneFetch = await fetchInput(KEYS.runGone, k.handle);
    const goneCall = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runGone, pair));
    assert(goneFetch.status === 401 && goneFetch.body.code === "REVOKED" && goneFetch.body.credential === "run" && goneCall.status === 401 && goneCall.body.code === "REVOKED" && goneCall.body.credential === "run",
      `a revoked run key is refused REVOKED, credential run, at the fetch and at a call (${said(goneFetch)}; ${said(goneCall)})`);
    assert((await rowOf(k.runId))?.fetched_at === null, "and its refused fetch spent nothing");

    // A caller the key list no longer stands by (review pass 1): a key not listed, or one listed below the run's bound.
    const ghost = await open({ caller: callerOf("ghost", "ghost-raw", "write") });
    const narrowed = await open({ caller: callerOf("reader", KEYS.reader, "write"), declaration: "add_note" });
    const ghostFetch = await fetchInput(KEYS.runExample, ghost.handle);
    const narrowedFetch = await fetchInput(KEYS.runExample, narrowed.handle);
    assert(ghostFetch.status === 401 && ghostFetch.body.code === "RUN_CALLER_REVOKED" && narrowedFetch.status === 401 && narrowedFetch.body.code === "RUN_CALLER_REVOKED",
      `a run whose caller's key is not listed, or listed below the run's bound, is refused RUN_CALLER_REVOKED (${said(ghostFetch)}; ${said(narrowedFetch)})`);
    assert((await rowOf(ghost.runId))?.fetched_at === null && (await rowOf(narrowed.runId))?.fetched_at === null, "and neither refused fetch spent its handle");

    // The run read again under the hold (review pass 1): a call that passed the first read while a close was being
    // written waits for that close at the hold, then reads the run closed, and writes nothing.
    const f = await open({ caller: hookPrincipal("example"), declarationKind: "hook", declaration: "capture", class: "background", input: {} });
    const fPair = String((await fetchInput(KEYS.runExample, f.handle)).body.run);
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    const closing = sql.begin(async (tx) => {
      await tx`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE id_sha256 = sha256(decode(${f.runId}, 'hex'))`;
      await closeGate;
    });
    // Waited on what the database says, not a fixed time (review pass 2): the close holds the run's row, and the call
    // has passed the first read and waits at the hold, before the close is let go.
    const seen = async (q: () => Promise<{ n: number }>, ms = 10_000) => {
      for (const until = Date.now() + ms; Date.now() < until; await Bun.sleep(25)) if ((await q()).n > 0) return true;
      return false;
    };
    const closeHeld = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE 'UPDATE coordinator_runs SET state%'`));
    const racingCall = call("POST", "/v1/thoughts", { content: "a capture racing its run's close" }, pairOf(KEYS.runExample, fPair));
    const waitedAtHold = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM coordinator_runs WHERE id_sha256%FOR SHARE'`));
    releaseClose();
    await closing;
    const racedCall = await racingCall;
    const racedRows = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM thoughts WHERE content = 'a capture racing its run''s close'`);
    assert(closeHeld && waitedAtHold && racedCall.status === 401 && racedCall.body.code === "NO_SUCH_RUN" && racedRows.n === 0,
      `a call that met its run's close at the hold (seen waiting there: ${waitedAtHold}) is refused NO_SUCH_RUN, and writes nothing (${said(racedCall)}; ${racedRows.n} row(s))`);

    // A call that waits at the hold while a newer handle is made (the writer holding the run's row, as PR 2's will)
    // reads the handle count after that commit, not before it (review pass 3), and is refused: its execution has ended.
    const v = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const vPair = String((await fetchInput(KEYS.runExample, v.handle)).body.run);
    let releaseBump!: () => void;
    const bumpGate = new Promise<void>((r) => { releaseBump = r; });
    const bumping = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM coordinator_run_inputs WHERE run_sha256 = sha256(decode(${v.runId}, 'hex')) FOR UPDATE`;
      await tx`SELECT 1 FROM coordinator_runs WHERE id_sha256 = sha256(decode(${v.runId}, 'hex')) FOR UPDATE`;
      await tx`UPDATE coordinator_run_inputs SET handle_sha256 = sha256('\\x02'::bytea), handle_made_at = clock_timestamp(), handle_spent_at = NULL, handles_made = handles_made + 1
                WHERE run_sha256 = sha256(decode(${v.runId}, 'hex'))`;
      await bumpGate;
    });
    const bumpHeld = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE 'UPDATE coordinator_run_inputs SET handle_sha256%'`));
    const staleCall = call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, vPair));
    const staleWaited = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM coordinator_runs WHERE id_sha256%FOR SHARE'`));
    releaseBump();
    await bumping;
    const stale = await staleCall;
    assert(bumpHeld && staleWaited && stale.status === 401 && stale.body.code === "RUN_SUPERSEDED",
      `a call that waited at the hold while a newer handle was made reads it there, and is refused RUN_SUPERSEDED (waited: ${staleWaited}; ${said(stale)})`);

    // A hold lost while its call runs (review pass 1): the call goes on and its write may land, so it is answered
    // RUN_HOLD_LOST, no retry. That the write lands is the limit a hold has, which the record says.
    const l = await open({ caller: hookPrincipal("example"), declarationKind: "hook", declaration: "capture", class: "background", input: {} });
    const lPair = String((await fetchInput(KEYS.runExample, l.handle)).body.run);
    const slow = call("POST", "/v1/thoughts", { content: "[slow-5501] a capture whose hold is lost" }, pairOf(KEYS.runExample, lPair));
    // The hold idle while its call waits on the stubbed provider, seen before it is ended (review pass 2).
    const holdIdle = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%FROM coordinator_runs r LEFT JOIN coordinator_run_inputs%'`));
    const ended = await one<{ n: number }>(sql`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%FROM coordinator_runs r LEFT JOIN coordinator_run_inputs%'`);
    const lost = await slow;
    const lostRows = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM thoughts WHERE content = '[slow-5501] a capture whose hold is lost'`);
    assert(holdIdle && ended.n === 1 && lost.status === 500 && lost.body.code === "RUN_HOLD_LOST" && lost.body.retryable === false,
      `a call whose hold's session ends under it is answered 500 RUN_HOLD_LOST, no retry (${ended.n} hold ended; ${said(lost)})`);
    assert(lostRows.n === 1, `…once the call has ended: its write landed, unheld, which is why no retry is offered (${lostRows.n} row(s))`);

    // The fetch's own refusals no other case reaches (review pass 2): a forwarder slot beside its key, a body past
    // 4 KiB, and a revoked run key read before the shape of what it sends.
    const fwdFetch = await call("POST", "/v1/run-input", { handle: "0".repeat(32) }, { ...pairOf(KEYS.runExample), "x-brain-forwarder": "anything" });
    const bigFetch = await call("POST", "/v1/run-input", { handle: "0".repeat(32), pad: "x".repeat(5_000) }, pairOf(KEYS.runExample));
    const goneMalformed = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runGone, "not a run's id"));
    assert(fwdFetch.status === 401 && fwdFetch.body.credential === "forwarder" && bigFetch.status === 413 && goneMalformed.status === 401 && goneMalformed.body.code === "REVOKED",
      `the fetch refuses a forwarder slot and a body past 4 KiB, and a revoked run key is told REVOKED whatever it sends beside it (${said(fwdFetch)}; ${said(bigFetch)}; ${said(goneMalformed)})`);

    // The hold on a pool of its own, and its idle timeout off (review pass 2), each on a store made here, so its
    // connections are new: a held call that reads through the store's own pool of one finishes, and a hold idle past
    // an idle_in_transaction_session_timeout (the database's here; a role's is read the same way) is not ended by it.
    const pooled = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const storeOfOne = new SqlStore(URL_, { max: 1 });
    let pooledRead = "";
    try {
      pooledRead = await Promise.race([
        storeOfOne.withRunHeld(pooled.runId, hashKey(KEYS.runExample), async () => ((await storeOfOne.runStanding(pooled.runId, hashKey(KEYS.runExample)))?.open ? "read" : "unread")),
        Bun.sleep(10_000).then(() => "waited past 10 s"),
      ]);
    } finally {
      // A hold on the store's own pool would leave its one connection held for good, and closing it would wait for
      // that: the case fails, rather than hang the suite, and leaves the deadlocked store to the process's exit.
      if (pooledRead === "read") await storeOfOne.close();
    }
    assert(pooledRead === "read", `a held call reads through the store's own pool of one: the hold is on a pool of its own (${pooledRead})`);
    // The hold's pool keeps to its size (review pass 3): three calls held at once on a store of one take turns.
    const turns = new SqlStore(URL_, { max: 1 });
    const turnsFrom = performance.now();
    try {
      await Promise.all([0, 1, 2].map(() => turns.withRunHeld(pooled.runId, hashKey(KEYS.runExample), async () => { await Bun.sleep(300); })));
    } finally {
      await turns.close();
    }
    const turnsMs = performance.now() - turnsFrom;
    assert(turnsMs >= 850, `three calls held at once on a store whose pool is one take turns, the hold's pool kept to its size (${Math.round(turnsMs)} ms)`);
    const [{ db }] = (await sql`SELECT current_database() AS db`) as { db: string }[];
    await sql.unsafe(`ALTER DATABASE "${db}" SET idle_in_transaction_session_timeout = '400ms'`);
    const idleStore = new SqlStore(URL_, { max: 1 });
    let idleHeld = "";
    try {
      await idleStore.withRunHeld(pooled.runId, hashKey(KEYS.runExample), async () => { await Bun.sleep(1_000); });
      idleHeld = "held";
    } catch (e) {
      idleHeld = (e as Error).message.slice(0, 120);
    } finally {
      await idleStore.close();
      await sql.unsafe(`ALTER DATABASE "${db}" RESET idle_in_transaction_session_timeout`);
    }
    assert(idleHeld === "held", `a hold idle for 1 s under a 400 ms idle_in_transaction_session_timeout is not ended by it (${idleHeld})`);

    // A closed run: its pair calls nothing, and an unspent handle no longer finds its input.
    const d = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const d2 = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const dPair = String((await fetchInput(KEYS.runExample, d.handle)).body.run);
    await sql`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE id_sha256 IN (sha256(decode(${d.runId}, 'hex')), sha256(decode(${d2.runId}, 'hex')))`;
    const closedCall = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, dPair));
    const closedFetch = await fetchInput(KEYS.runExample, d2.handle);
    assert(closedCall.status === 401 && closedCall.body.code === "NO_SUCH_RUN" && closedFetch.status === 404 && closedFetch.body.code === "NO_SUCH_HANDLE",
      `a closed run's pair is refused NO_SUCH_RUN, and its input is no longer served (${said(closedCall)}; ${said(closedFetch)})`);

    // The hold (row 16, nothing accepted commits after the close): a call holds the run's row, so a close waits for it,
    // while another call of the run is not held up by it.
    const e = await open({ caller: callerOf("writer", KEYS.writer, "write", writerAgent) });
    const ePair = String((await fetchInput(KEYS.runExample, e.handle)).body.run);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let heldSaw: string | null = null;
    const holding = store.withRunHeld(e.runId, hashKey(KEYS.runExample), async (standing) => { heldSaw = standing?.open ? "open" : "closed"; await gate; });
    await Bun.sleep(100);
    const beside = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, ePair));
    let closeWaited = "";
    try {
      await sql.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '300ms'`;
        await tx`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE id_sha256 = sha256(decode(${e.runId}, 'hex'))`;
      });
    } catch (err) { closeWaited = String((err as { errno?: string }).errno ?? (err as Error).message); }
    release();
    await holding;
    assert(heldSaw === "open" && beside.status === 200 && /55P03|lock timeout/.test(closeWaited), `a held call keeps a close waiting (${closeWaited}), and another call of the run goes on beside it (${said(beside)})`);
    await sql`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE id_sha256 = sha256(decode(${e.runId}, 'hex'))`;
    const afterClose = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, ePair));
    assert(afterClose.status === 401 && afterClose.body.code === "NO_SUCH_RUN", `once the hold ends the close lands, and the next call is refused (${said(afterClose)})`);

    console.log("\n[7c] Runs closed (SMD-5501 PR 2): a run closed by its outcome, once, after the calls held on it; a retry's handle ending the execution before it; the coordinator's report of an end; and the sweep closing what nothing else closed, at the deadline");
    const { closeRun, newRunHandle, recordRunEnd, RUN_SWEPT_CODE } = await import("./core/runs.ts");
    const { sweepRunsOnce, startRunSweep, runRetentionFrom } = await import("./core/run-sweep.ts");
    const writer = () => callerOf("writer", KEYS.writer, "write", writerAgent);
    type Full = { state: string; failure_code: string | null; failure_node: string | null; ended: boolean; inputs: number; handles: number | null };
    const full = async (runId: string): Promise<Full> => (await one<Full>(sql`
      SELECT r.state, r.failure_code, r.failure_node, r.ended_at IS NOT NULL AS ended,
             (SELECT count(*)::int FROM coordinator_run_inputs i WHERE i.run_sha256 = r.id_sha256) AS inputs,
             (SELECT i.handles_made FROM coordinator_run_inputs i WHERE i.run_sha256 = r.id_sha256) AS handles
        FROM coordinator_runs r WHERE r.id_sha256 = sha256(decode(${runId}, 'hex'))`));
    const clock = async () => (await one<{ t: string }>(sql`SELECT clock_timestamp()::text AS t`)).t;
    const thrown = async (f: () => Promise<unknown>) => { try { await f(); return ""; } catch (err) { return (err as Error).message || "threw"; } };
    const holdSeenIdle = () => seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%FROM coordinator_runs r LEFT JOIN coordinator_run_inputs%'`));
    const waitingForRun = () => seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM coordinator_runs WHERE id_sha256%FOR UPDATE'`));
    /** A call held on a run until `letGo`: the hold's transaction, idle, as a slow call's is. */
    const hold = async (runId: string) => {
      let letGo!: () => void;
      const gate = new Promise<void>((r) => { letGo = r; });
      const held = store.withRunHeld(runId, hashKey(KEYS.runExample), async () => { await gate; });
      const idle = await holdSeenIdle();
      return { idle, release: async () => { letGo(); await held; } };
    };

    // A close by its outcome: the state, the code, the node's name and the end; the input's row gone with it.
    const p1 = await open({ caller: writer() });
    const p1b = await open({ caller: writer() });
    const p1Pair = String((await fetchInput(KEYS.runExample, p1.handle)).body.run);
    const closed1 = await closeRun(store, runDigestOf(p1.runId), { state: "failed", code: "NODE_FAILED", node: "Fetch contact", ended: true });
    const row1 = await full(p1.runId);
    assert(closed1.status === "closed" && closed1.state === "failed" && closed1.fetched === true && row1.state === "failed" && row1.failure_code === "NODE_FAILED" && row1.failure_node === "Fetch contact" && row1.ended && row1.inputs === 0,
      `a run is closed by its outcome: its state, its code, the failing node's name and the end reported, and its input's row is gone (${JSON.stringify(closed1)}; ${JSON.stringify(row1)})`);
    const closed1b = await closeRun(store, runDigestOf(p1b.runId), { state: "succeeded" });
    const row1b = await full(p1b.runId);
    assert(closed1b.status === "closed" && closed1b.state === "succeeded" && closed1b.fetched === false && row1b.failure_code === null && !row1b.ended && row1b.inputs === 0, `a run that succeeded closes with no code and no end it was not told of (${JSON.stringify(closed1b)}; ${JSON.stringify(row1b)})`);
    const afterCloseCall = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, p1Pair));
    const afterCloseFetch = await fetchInput(KEYS.runExample, p1b.handle);
    assert(afterCloseCall.status === 401 && afterCloseCall.body.code === "NO_SUCH_RUN" && afterCloseFetch.status === 404 && afterCloseFetch.body.code === "NO_SUCH_HANDLE",
      `once closeRun closed it, a run's pair is refused NO_SUCH_RUN and its input is no longer served, an unspent handle's too (${said(afterCloseCall)}; ${said(afterCloseFetch)})`);
    const closedAgain = await closeRun(store, runDigestOf(p1.runId), { state: "succeeded" });
    const noRun = await closeRun(store, "0".repeat(64), { state: "succeeded" });
    assert(closedAgain.status === "already" && closedAgain.state === "failed" && (await full(p1.runId)).state === "failed" && noRun.status === "no_run",
      `a run closes once: a second close answers the state it holds and changes nothing; a digest that names no run is told so (${JSON.stringify(closedAgain)}; ${JSON.stringify(noRun)})`);

    // "Nothing ran" is the REST core's to know (row 16): unavailable where no handle was spent, outcome_unknown where one was.
    const u1 = await open({ caller: writer() });
    const u2 = await open({ caller: writer() });
    await fetchInput(KEYS.runExample, u2.handle);
    const cu1 = await closeRun(store, runDigestOf(u1.runId), { state: "unavailable", code: "COORDINATOR_AWAY" });
    const cu2 = await closeRun(store, runDigestOf(u2.runId), { state: "unavailable", code: "COORDINATOR_AWAY" });
    assert(cu1.status === "closed" && cu1.state === "unavailable" && !cu1.fetched && cu2.status === "closed" && cu2.state === "outcome_unknown" && cu2.fetched
      && (await full(u1.runId)).state === "unavailable" && (await full(u2.runId)).state === "outcome_unknown" && (await full(u2.runId)).failure_code === "COORDINATOR_AWAY",
      `a close asked unavailable closes so where no handle was spent, and outcome_unknown where one was: something ran (${JSON.stringify(cu1)}; ${JSON.stringify(cu2)})`);

    // An outcome 180's CHECKs would refuse is the caller's bug: thrown before the store is asked, the run left open.
    const v1 = await open({ caller: writer() });
    const dv = runDigestOf(v1.runId);
    // Counted at the store, since 180's CHECKs would throw for most of these too: the core's own check is what is held (review pass 1).
    let storeAsked = 0;
    const counted = new Proxy(store, { get: (t, prop) => (prop === "closeRun" ? (...a: Parameters<typeof store.closeRun>) => { storeAsked++; return t.closeRun(...a); } : Reflect.get(t, prop, t)) });
    const bugs = [
      await thrown(() => closeRun(counted, v1.runId, { state: "succeeded" })),
      await thrown(() => closeRun(counted, dv, { state: "succeeded", code: "NO_CODE_ON_SUCCESS" })),
      await thrown(() => closeRun(counted, dv, { state: "refused" })),
      await thrown(() => closeRun(counted, dv, { state: "succeeded", node: "A node" })),
      await thrown(() => closeRun(counted, dv, { state: "refused", code: "REFUSED", node: "A node" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", code: "lower_case" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", code: "X".repeat(65) })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: " padded " })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "two\nlines" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "n".repeat(129) })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "\ud800 alone" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "alone \udc00" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "next\u0085line" })),
      await thrown(() => closeRun(counted, dv, { state: "failed", node: "😀".repeat(129) })),
    ];
    assert(bugs.every((m) => m !== "") && storeAsked === 0 && (await full(v1.runId)).state === "open",
      `the run's id for its digest, a code on a success, a refusal without one, a node's name on a state that holds none, a code or a name out of shape: each thrown before the store is asked (asked ${storeAsked} time(s)), the run left open (${bugs.map((m) => (m === "" ? "NOT THROWN" : "thrown")).join(", ")})`);
    const noWait = await thrown(() => closeRun(counted, dv, { state: "succeeded" }, { waitMs: 0 }));
    assert(/at least 1 ms/.test(noWait) && storeAsked === 1 && (await full(v1.runId)).state === "open", `a wait of none is the store's to refuse, since 0 would wait without end (${noWait.slice(0, 80)})`);
    // 128 characters as Postgres counts them, each two UTF-16 units here.
    const longest = await closeRun(store, dv, { state: "failed", code: `A${"_B1".repeat(21)}`, node: "😀".repeat(128) });
    assert(longest.status === "closed" && (await full(v1.runId)).failure_node === "😀".repeat(128), `a code of 64 characters and a node's name of 128, counted as characters, are kept whole (${longest.status})`);

    // A close waits for the calls held on its run (row 16's third invariant), to its bound; closed_at is the time after that wait.
    const w1 = await open({ caller: writer() });
    await fetchInput(KEYS.runExample, w1.handle);
    const wHold = await hold(w1.runId);
    const shortClose = await closeRun(store, runDigestOf(w1.runId), { state: "succeeded" }, { waitMs: 300 });
    const wStill = await full(w1.runId);
    assert(wHold.idle && shortClose.status === "held" && wStill.state === "open" && wStill.inputs === 1, `a close whose run has a call held on it past the close's wait answers held, and changes nothing (${JSON.stringify(shortClose)}; ${JSON.stringify(wStill)})`);
    // The wait is the close's, for both of the run's rows together (review pass 1): a second close begun 150 ms after
    // the first waits behind it for the input's row, then has only what is left of its own 600 ms for the run's.
    const firstOfTwo = closeRun(store, runDigestOf(w1.runId), { state: "succeeded" }, { waitMs: 600 });
    await Bun.sleep(150);
    const secondFrom = performance.now();
    const secondOfTwo = await closeRun(store, runDigestOf(w1.runId), { state: "succeeded" }, { waitMs: 600 });
    const secondMs = performance.now() - secondFrom;
    assert((await firstOfTwo).status === "held" && secondOfTwo.status === "held" && secondMs >= 550 && secondMs < 850 && (await full(w1.runId)).state === "open",
      `a close that waits behind another for the input's row is held when its own wait is up, not a whole wait later (${Math.round(secondMs)} ms of 600)`);
    const longClose = closeRun(store, runDigestOf(w1.runId), { state: "succeeded" }, { waitMs: 20_000 });
    const closeSeenWaiting = await waitingForRun();
    const beforeRelease = await clock();
    await wHold.release();
    const longClosed = await longClose;
    const stampedAfter = (await one<{ after: boolean }>(sql`SELECT closed_at >= ${beforeRelease}::timestamptz AS after FROM coordinator_runs WHERE id_sha256 = sha256(decode(${w1.runId}, 'hex'))`)).after;
    assert(closeSeenWaiting && longClosed.status === "closed" && stampedAfter, `a close given longer waits for the held call (seen waiting: ${closeSeenWaiting}), then closes, its closed_at stamped after the wait, not as it began (${JSON.stringify(longClosed)}; after: ${stampedAfter})`);

    // The lock order (180's, review pass 1): a close takes the input's row before the run's, as a fetch's spend does, so
    // the two never wait on each other. Seen at the database: with the input's row held, the close waits on its own
    // lock of that row, not at the run's UPDATE, whose trigger would meet it second.
    const lo = await open({ caller: writer() });
    let letRow!: () => void;
    const rowGate = new Promise<void>((r) => { letRow = r; });
    const rowHeld = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM coordinator_run_inputs WHERE run_sha256 = sha256(decode(${lo.runId}, 'hex')) FOR UPDATE`;
      await rowGate;
    });
    const rowIdle = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE 'SELECT 1 FROM coordinator_run_inputs WHERE run_sha256 = sha256%'`));
    const loClose = closeRun(store, runDigestOf(lo.runId), { state: "succeeded" }, { waitMs: 20_000 });
    const waitsOnInput = await seen(() => one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM coordinator_run_inputs WHERE run_sha256 = decode%FOR UPDATE'`), 5_000);
    // …and has not taken the run's row yet (review pass 2: with the two locks swapped it would wait at the same statement, the run's row already its own).
    const runRowFree = await sql.begin(async (tx) => { await tx`SELECT 1 FROM coordinator_runs WHERE id_sha256 = sha256(decode(${lo.runId}, 'hex')) FOR UPDATE NOWAIT`; return true; }).catch(() => false);
    letRow();
    await rowHeld;
    const loClosed = await loClose;
    assert(rowIdle && waitsOnInput && runRowFree && loClosed.status === "closed", `a close takes the input's row first: with that row held it waits on its own lock of it (seen: ${waitsOnInput}), the run's row not yet taken (${runRowFree}), then closes (${loClosed.status})`);

    // A retry's handle (row 16's second invariant): it replaces the last, the count goes up, and the execution before it is over.
    const n1 = await open({ caller: writer(), input: { limit: 3 } });
    const n1Pair = String((await fetchInput(KEYS.runExample, n1.handle)).body.run);
    const whenSpent = await newRunHandle(store, runDigestOf(n1.runId), { whenSpent: "refuse" });
    assert(whenSpent.status === "spent" && (await full(n1.runId)).handles === 1, `asked to refuse a run whose handle was spent, no new handle is made: something ran (${JSON.stringify(whenSpent)})`);
    const made = await newRunHandle(store, runDigestOf(n1.runId), { whenSpent: "replace" });
    assert(made.status === "ok" && made.execution === 2 && made.spentBefore === true && /^[0-9a-f]{32}$/.test(made.handle) && made.handle !== n1.handle && (await full(n1.runId)).handles === 2,
      `a new handle is made for the run's second execution, and says the one it replaced was spent (${JSON.stringify({ ...made, handle: "…" })})`);
    const madeHandle = made.status === "ok" ? made.handle : "";
    const firstExecution = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, n1Pair));
    const refetched = await fetchInput(KEYS.runExample, madeHandle);
    const secondExecution = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, String(refetched.body.run)));
    assert(firstExecution.status === 401 && firstExecution.body.code === "RUN_SUPERSEDED" && refetched.status === 200 && refetched.body.run === `${n1.runId}.2` && JSON.stringify(refetched.body.input) === JSON.stringify({ limit: 3 }) && secondExecution.status === 200,
      `the first execution's pair is refused RUN_SUPERSEDED; the new handle fetches the same input once, as execution 2, whose pair acts (${said(firstExecution)}; ${said(refetched)}; ${said(secondExecution)})`);
    const n2 = await open({ caller: writer() });
    const unspent = await newRunHandle(store, runDigestOf(n2.runId), { whenSpent: "refuse" });
    const replacedFetch = await fetchInput(KEYS.runExample, n2.handle);
    assert(unspent.status === "ok" && unspent.execution === 2 && unspent.spentBefore === false && replacedFetch.status === 404 && replacedFetch.body.code === "NO_SUCH_HANDLE",
      `a handle never spent is replaced whatever was asked, and the replaced one finds nothing: a run has one live handle (${JSON.stringify({ ...unspent, handle: "…" })}; ${said(replacedFetch)})`);
    const onClosed = await newRunHandle(store, runDigestOf(p1.runId), { whenSpent: "replace" });
    const onLate = await newRunHandle(store, runDigestOf(c.runId), { whenSpent: "replace" });
    const onNone = await newRunHandle(store, "0".repeat(64), { whenSpent: "replace" });
    assert(onClosed.status === "closed" && onLate.status === "past_deadline" && onNone.status === "no_run", `no handle for a closed run, one past its deadline, or a digest that names none (${onClosed.status}, ${onLate.status}, ${onNone.status})`);
    // A handle spent and then replaced (review pass 1): the run's current handle is unspent, though a handle of it was
    // spent. "Refuse where spent" reads the current one, and "nothing ran" reads the run's whole life.
    const sr = await open({ caller: writer() });
    await fetchInput(KEYS.runExample, sr.handle);
    const srRetry = await newRunHandle(store, runDigestOf(sr.runId), { whenSpent: "replace" });
    const srAgain = await newRunHandle(store, runDigestOf(sr.runId), { whenSpent: "refuse" });
    const srClosed = await closeRun(store, runDigestOf(sr.runId), { state: "unavailable", code: "COORDINATOR_AWAY" });
    assert(srRetry.status === "ok" && srRetry.spentBefore === true && srAgain.status === "ok" && srAgain.execution === 3 && srAgain.spentBefore === false && srClosed.status === "closed" && srClosed.state === "outcome_unknown" && srClosed.fetched === true,
      `after a spent handle was replaced, a handle asked to refuse a spent one is made, saying the one it replaced was not spent, and the run still closes outcome_unknown: a handle of it was spent once (${srAgain.status}; ${JSON.stringify(srClosed)})`);
    // Making one waits for the calls of the execution it ends: once it answers, none is in flight.
    const x1 = await open({ caller: writer() });
    await fetchInput(KEYS.runExample, x1.handle);
    const xHold = await hold(x1.runId);
    const shortHandle = await newRunHandle(store, runDigestOf(x1.runId), { whenSpent: "replace", waitMs: 300 });
    assert(xHold.idle && shortHandle.status === "held" && (await full(x1.runId)).handles === 1, `a new handle is not made under a call of the execution it would end: held, the count as it was (${JSON.stringify(shortHandle)})`);
    const longHandle = newRunHandle(store, runDigestOf(x1.runId), { whenSpent: "replace", waitMs: 20_000 });
    const handleWaited = await waitingForRun();
    await xHold.release();
    const longMade = await longHandle;
    assert(handleWaited && longMade.status === "ok" && longMade.execution === 2, `…and given longer it waits for that call (seen waiting: ${handleWaited}), then makes the handle (${longMade.status})`);

    // The coordinator's report of an end: its key alone, the run by its digest. The REST core stays the one closer.
    const report = (key: string | null, body: unknown, extra: Record<string, string> = {}, base = API) => call("POST", "/v1/run-end", body, { ...(key ? { "x-brain-key": key } : {}), ...extra }, base);
    const g1 = await open({ caller: writer() });
    const g1Pair = String((await fetchInput(KEYS.runExample, g1.handle)).body.run);
    const dg = runDigestOf(g1.runId);
    const openReport = await report(KEYS.coordinator, { run: dg, node: "Step 2" });
    const g1Open = await full(g1.runId);
    const stillActs = await call("GET", "/v1/thoughts?limit=1", undefined, pairOf(KEYS.runExample, g1Pair));
    assert(openReport.status === 200 && openReport.body.state === "open" && openReport.body.closed === false && openReport.body.nodeRecorded === false && g1Open.state === "open" && g1Open.ended && g1Open.failure_node === null && stillActs.status === 200,
      `an end reported for an open run records when, and no more: the run stays open, its row holds no node's name, and its pair still acts (${said(openReport)}; ${JSON.stringify(g1Open)}; ${said(stillActs)})`);
    await closeRun(store, dg, { state: "failed", code: "NODE_FAILED" });
    const endedBefore = (await one<{ t: string }>(sql`SELECT ended_at::text AS t FROM coordinator_runs WHERE id_sha256 = sha256(decode(${g1.runId}, 'hex'))`)).t;
    const closedReport = await report(KEYS.coordinator, { run: dg, node: "Step 2" });
    const secondReport = await report(KEYS.coordinator, { run: dg, node: "Another node" });
    const g1Closed = await full(g1.runId);
    const endedForward = (await one<{ fwd: boolean }>(sql`SELECT ended_at > ${endedBefore}::timestamptz AS fwd FROM coordinator_runs WHERE id_sha256 = sha256(decode(${g1.runId}, 'hex'))`)).fwd;
    assert(closedReport.status === 200 && closedReport.body.state === "failed" && closedReport.body.closed === false && closedReport.body.nodeRecorded === true
      && secondReport.status === 200 && secondReport.body.nodeRecorded === false && g1Closed.state === "failed" && g1Closed.failure_code === "NODE_FAILED" && g1Closed.failure_node === "Step 2" && endedForward,
      `a report on a closed, failed run adds the node's name, once, and moves the end forward; a second one's name is not kept, and nothing else changes (${said(closedReport)}; ${said(secondReport)}; ${JSON.stringify(g1Closed)})`);
    const okReport = await report(KEYS.coordinator, { run: runDigestOf(p1b.runId), node: "Step 2" });
    const bareReport = await report(KEYS.coordinator, { run: runDigestOf(u2.runId) });
    assert(okReport.status === 200 && okReport.body.state === "succeeded" && okReport.body.nodeRecorded === false && (await full(p1b.runId)).failure_node === null && (await full(p1b.runId)).ended
      && bareReport.status === 200 && bareReport.body.state === "outcome_unknown" && bareReport.body.nodeRecorded === false && (await full(u2.runId)).ended,
      `a run that succeeded keeps no node's name, and a report that names none records the end alone (${said(okReport)}; ${said(bareReport)})`);
    const unknownNode = await report(KEYS.coordinator, { run: runDigestOf(u2.runId), node: "The node it stopped at" });
    assert(unknownNode.status === 200 && unknownNode.body.nodeRecorded === true && (await full(u2.runId)).failure_node === "The node it stopped at", `a run closed outcome_unknown keeps a node's name a later report gives, as a failed one does (${said(unknownNode)})`);
    // A report that finds its run open past the deadline closes it as the sweep would, the end in the close.
    const pd1 = await open({ caller: writer(), deadlineSeconds: 1 });
    const pd2 = await open({ caller: writer(), deadlineSeconds: 1 });
    await fetchInput(KEYS.runExample, pd1.handle);
    await Bun.sleep(1_200);
    const lateRan = await report(KEYS.coordinator, { run: runDigestOf(pd1.runId), node: "Last node" });
    const lateIdle = await report(KEYS.coordinator, { run: runDigestOf(pd2.runId), node: "Last node" });
    const pd1Row = await full(pd1.runId);
    const pd2Row = await full(pd2.runId);
    assert(lateRan.status === 200 && lateRan.body.state === "outcome_unknown" && lateRan.body.closed === true && lateRan.body.nodeRecorded === true
      && pd1Row.state === "outcome_unknown" && pd1Row.failure_code === RUN_SWEPT_CODE && pd1Row.failure_node === "Last node" && pd1Row.ended && pd1Row.inputs === 0,
      `an end reported for a run open past its deadline closes it: a handle was spent, so outcome_unknown, with the code, the node and the end (${said(lateRan)}; ${JSON.stringify(pd1Row)})`);
    assert(lateIdle.status === 200 && lateIdle.body.state === "unavailable" && lateIdle.body.closed === true && lateIdle.body.nodeRecorded === false
      && pd2Row.state === "unavailable" && pd2Row.failure_code === RUN_SWEPT_CODE && pd2Row.failure_node === null && pd2Row.ended && pd2Row.inputs === 0,
      `…and one whose handle was never spent closes unavailable, which holds no node's name (${said(lateIdle)}; ${JSON.stringify(pd2Row)})`);
    // Who may report, what a report is, and where.
    const q1 = await open({ caller: writer() });
    const dq = runDigestOf(q1.runId);
    const noCoordinator = await report(null, { run: dq });
    const callersKey = await report(KEYS.writer, { run: dq });
    const runsKey = await report(KEYS.runExample, { run: dq });
    assert([noCoordinator, callersKey, runsKey].every((r) => r.status === 401 && r.body.code === "UNAUTHORIZED" && r.body.credential === "coordinate"),
      `no key, a caller's key and a run key report nothing: 401 UNAUTHORIZED, credential coordinate (${said(noCoordinator)}; ${said(callersKey)}; ${said(runsKey)})`);
    const forwardedReport = await report(KEYS.coordinator, { run: dq }, { "x-brain-forwarder": "anything" });
    assert(forwardedReport.status === 401 && forwardedReport.body.credential === "forwarder", `a report is never forwarded: the forwarder slot beside it is refused (${said(forwardedReport)})`);
    const badBodies = await Promise.all([{ run: q1.runId }, { run: dq.toUpperCase() }, { run: dq, extra: 1 }, { node: "Step" }, { run: dq, node: " padded" }, { run: dq, node: "" }, { run: dq, node: "two\nlines" }, { run: dq, node: "n".repeat(129) }, { run: dq, node: "a\ud800" }, { run: dq, node: "\udc00b" }].map((b) => report(KEYS.coordinator, b)));
    const bigReport = await report(KEYS.coordinator, { run: dq, pad: "x".repeat(5_000) });
    assert(badBodies.every((r) => r.status === 400 && r.body.code === "REFUSED_INPUT") && bigReport.status === 413,
      `a body that is not a run's digest with at most a node's name is refused: the run's id, a field too many, a name out of shape (400 REFUSED_INPUT), a body past 4 KiB (413) (${badBodies.map((r) => r.status).join(", ")}; ${bigReport.status})`);
    const unknownRun = await report(KEYS.coordinator, { run: "0".repeat(64) });
    // The digest is of the id's 16 bytes: one taken over its 32 hex characters is well formed and names no run (review pass 3).
    const ofTheText = await report(KEYS.coordinator, { run: new Bun.CryptoHasher("sha256").update(q1.runId).digest("hex") });
    assert(unknownRun.status === 404 && unknownRun.body.code === "RUN_NOT_FOUND" && ofTheText.status === 404 && ofTheText.body.code === "RUN_NOT_FOUND" && q1.runDigest === dq,
      `a digest that names no run, the digest of a run's id as text among them: 404 RUN_NOT_FOUND (${said(unknownRun)}; ${said(ofTheText)})`);
    const throughApi = await report(KEYS.coordinator, { run: dq }, { "x-forwarded-prefix": "/api" });
    const onRunListener = await report(KEYS.coordinator, { run: dq }, {}, RUN_API);
    // With a run's id beside it too (review pass 1): the run door served any /v1/ path that carried one.
    const onRunListenerWithId = await report(KEYS.coordinator, { run: dq }, { "x-brain-run": `${q1.runId}.1` }, RUN_API);
    const onMainWithId = await report(KEYS.coordinator, { run: dq }, { "x-brain-run": `${q1.runId}.1` });
    assert(throughApi.status === 404 && throughApi.body.code === "NO_ROUTE" && onRunListener.status === 404 && onRunListener.body.code === "RUN_CALLS_ONLY"
      && onRunListenerWithId.status === 404 && onRunListenerWithId.body.code === "RUN_CALLS_ONLY" && onMainWithId.status === 403 && onMainWithId.body.code === "RUN_LISTENER_ONLY" && !(await full(q1.runId)).ended,
      `inside the stack only: a report that came through /api is no route, the run listener refuses it with a run's id beside it or without, the main listener refuses it with one, and none recorded anything (${said(throughApi)}; ${said(onRunListener)}; ${said(onRunListenerWithId)}; ${said(onMainWithId)})`);
    const qHold = await hold(q1.runId);
    const heldReport = await recordRunEnd(store, dq, { waitMs: 300 });
    await qHold.release();
    assert(qHold.idle && heldReport.status === "held" && !(await full(q1.runId)).ended, `a report whose run has a call held on it past the wait records nothing: held (${JSON.stringify(heldReport)})`);

    // The deadline passing between a transaction's read of the run and 180's guards, which read the clock again
    // (review pass 1). A trigger planted ahead of each guard waits at a gate this test holds, an advisory lock: a
    // new handle, a fetch and a reported end each read their run inside its deadline, are seen waiting at the gate
    // while it still is, and reach the guard only once the deadline has passed. Each is answered as a moment
    // later, never as a fault. (Review pass 2: a fixed sleep let a slow machine pass by the ordinary path, and the
    // role and the function had fixed names a killed run would leave for the next.)
    const GATE = 55_015_501;
    const gateFn = `smd5501_gate_${RUN}`;
    const slowRole = `smd5501_slow_${RUN}`;
    const lockRole = `smd5501_lock_${RUN}`;
    const slowPw = mintRunSecret();
    const gateKeeper = await sql.reserve();
    const atGate = (n: number, ms = 10_000) => seen(async () => ({ n: (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`)).n >= n ? 1 : 0 }), ms);
    let edgeHandle = "", slowWrite = "", ownTimeoutWrite = "", ownTimeoutWait = "", ownTimeoutMs = 0, ownLongerWait = "", ownLongerMs = 0, ownLockWait = "", ownLockMs = 0;
    let edgeFetch: Answer | undefined, edgeReport: Answer | undefined;
    let gatedInside = false, deadlinesPassed = false, gatedSlow = false;
    let slowRoleStore: InstanceType<typeof SqlStore> | undefined;
    let lockRoleStore: InstanceType<typeof SqlStore> | undefined;
    const edge = { h: await open({ caller: writer(), deadlineSeconds: 2 }), f: await open({ caller: writer(), deadlineSeconds: 2 }), r: await open({ caller: writer(), deadlineSeconds: 2 }), c: await open({ caller: writer() }), t: await open({ caller: writer() }), u: await open({ caller: writer() }) };
    const edgeIds = [edge.h, edge.f, edge.r].map((r) => runDigestOf(r.runId));
    const edgeAhead = async () => (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM coordinator_runs WHERE encode(id_sha256, 'hex') = ANY(${sql.array(edgeIds, "TEXT")}::text[]) AND deadline > clock_timestamp()`)).n;
    try {
      await sql.unsafe(`CREATE FUNCTION ${gateFn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${GATE}); RETURN NEW; END $$`);
      // Named to fire before the guards: a table's BEFORE triggers fire in name order.
      await sql.unsafe(`CREATE TRIGGER a_smd5501_gate BEFORE UPDATE ON coordinator_run_inputs FOR EACH ROW EXECUTE FUNCTION ${gateFn}()`);
      await sql.unsafe(`CREATE TRIGGER a_smd5501_gate BEFORE UPDATE ON coordinator_runs FOR EACH ROW EXECUTE FUNCTION ${gateFn}()`);
      // A role with a statement timeout of its own, 200 ms: nearer than a close's wait, and shorter than a write held at the gate.
      madeRoles.push(slowRole);
      await sql.unsafe(`CREATE ROLE ${slowRole} LOGIN SUPERUSER PASSWORD '${slowPw}'`);
      await sql.unsafe(`ALTER ROLE ${slowRole} SET statement_timeout = '200ms'`);
      slowRoleStore = new SqlStore(URL_.replace(/\/\/[^@]*@/, `//${slowRole}:${slowPw}@`), { max: 2 });
      // And one with a lock timeout of its own, 150 ms, and no statement timeout.
      madeRoles.push(lockRole);
      await sql.unsafe(`CREATE ROLE ${lockRole} LOGIN SUPERUSER PASSWORD '${slowPw}'`);
      await sql.unsafe(`ALTER ROLE ${lockRole} SET lock_timeout = '150ms'`);
      lockRoleStore = new SqlStore(URL_.replace(/\/\/[^@]*@/, `//${lockRole}:${slowPw}@`), { max: 2 });
      await gateKeeper`SELECT pg_advisory_lock(${GATE})`;
      const edgeCalls = Promise.all([
        newRunHandle(store, edgeIds[0], { whenSpent: "replace" }).then((made) => JSON.stringify(made), (err: Error) => `threw: ${err.message.slice(0, 120)}`),
        fetchInput(KEYS.runExample, edge.f.handle),
        report(KEYS.coordinator, { run: edgeIds[2] }),
      ]);
      // All three at the gate, their runs read, with every deadline still ahead: the guards are what will meet it.
      gatedInside = (await atGate(3)) && (await edgeAhead()) === 3;
      deadlinesPassed = await seen(async () => ({ n: (await edgeAhead()) === 0 ? 1 : 0 }), 10_000);
      await gateKeeper`SELECT pg_advisory_unlock(${GATE})`;
      [edgeHandle, edgeFetch, edgeReport] = await edgeCalls;
      // The wait bounds the locks, not the write under them: a close given 50 ms, its rows free, closes though its
      // write is held at the gate for 400. Beside it, a role's own statement timeout that ends the write, the locks
      // held, is a fault, thrown, never `held`.
      await gateKeeper`SELECT pg_advisory_lock(${GATE})`;
      const slowWriting = closeRun(store, runDigestOf(edge.c.runId), { state: "succeeded" }, { waitMs: 50 }).then((c) => c.status, (err: Error) => `threw: ${err.message.slice(0, 120)}`);
      const ownWriting = closeRun(slowRoleStore, runDigestOf(edge.t.runId), { state: "succeeded" }, { waitMs: 5_000 }).then((c) => c.status, (err: Error) => `threw: ${err.message.slice(0, 120)}`);
      gatedSlow = await atGate(1);
      await Bun.sleep(400);
      await gateKeeper`SELECT pg_advisory_unlock(${GATE})`;
      [slowWrite, ownTimeoutWrite] = [await slowWriting, await ownWriting];
      // …and where the role's own timeout is nearer than the close's wait, it ends the wait for a held run's rows as that wait would.
      const uHold = await hold(edge.u.runId);
      const ownFrom = performance.now();
      ownTimeoutWait = await closeRun(slowRoleStore, runDigestOf(edge.u.runId), { state: "succeeded" }, { waitMs: 5_000 }).then((c) => c.status, (err: Error) => `threw: ${err.message.slice(0, 120)}`);
      ownTimeoutMs = performance.now() - ownFrom;
      // A role's statement timeout longer than the close's wait does not stretch the wait (review pass 2): 40 ms asked, 200 its own.
      const longerFrom = performance.now();
      ownLongerWait = await closeRun(slowRoleStore, runDigestOf(edge.u.runId), { state: "succeeded" }, { waitMs: 40 }).then((c) => c.status, (err: Error) => `threw: ${err.message.slice(0, 120)}`);
      ownLongerMs = performance.now() - longerFrom;
      // A role's own lock timeout, nearer than the close's wait, ends the wait the same way: held, not thrown.
      const lockFrom = performance.now();
      ownLockWait = await closeRun(lockRoleStore, runDigestOf(edge.u.runId), { state: "succeeded" }, { waitMs: 5_000 }).then((c) => c.status, (err: Error) => `threw: ${err.message.slice(0, 120)}`);
      ownLockMs = performance.now() - lockFrom;
      await uHold.release();
    } finally {
      // Each on its own, so one that fails leaves the others done; the two roles go with madeRoles at the suite's end.
      await gateKeeper`SELECT pg_advisory_unlock_all()`.catch(() => {});
      gateKeeper.release();
      await slowRoleStore?.close().catch(() => {});
      await lockRoleStore?.close().catch(() => {});
      for (const drop of [`DROP TRIGGER IF EXISTS a_smd5501_gate ON coordinator_run_inputs`, `DROP TRIGGER IF EXISTS a_smd5501_gate ON coordinator_runs`, `DROP FUNCTION IF EXISTS ${gateFn}()`]) await sql.unsafe(drop).catch(() => {});
    }
    const edgeRows = { h: await full(edge.h.runId), f: await rowOf(edge.f.runId), r: await full(edge.r.runId) };
    assert(gatedInside && deadlinesPassed, `a new handle, a fetch and a reported end are each held at the gate with their run read inside its deadline, until the deadline has passed (at the gate inside the deadline: ${gatedInside}; deadlines passed before the gate opened: ${deadlinesPassed})`);
    assert(edgeHandle === JSON.stringify({ status: "past_deadline" }) && edgeRows.h.handles === 1 && edgeRows.h.state === "open",
      `a new handle whose write meets the deadline at the guard is answered past_deadline, none made, not thrown (${edgeHandle})`);
    assert(edgeFetch?.status === 401 && edgeFetch.body.code === "RUN_PAST_DEADLINE" && edgeRows.f?.fetched_at === null,
      `a fetch whose spend meets the deadline at the guard is refused RUN_PAST_DEADLINE, nothing spent, not a store's fault (${edgeFetch ? said(edgeFetch) : "no answer"})`);
    assert(edgeReport?.status === 200 && edgeReport.body.state === "unavailable" && edgeReport.body.closed === true && edgeRows.r.state === "unavailable" && edgeRows.r.failure_code === RUN_SWEPT_CODE && edgeRows.r.ended,
      `a reported end whose write meets the deadline at the guard is asked again, and closes the run with the end in the close (${edgeReport ? said(edgeReport) : "no answer"}; ${JSON.stringify(edgeRows.r)})`);
    assert(gatedSlow && slowWrite === "closed" && (await full(edge.c.runId)).state === "succeeded", `a close's wait is for its run's rows alone: one whose write is held past the wait still closes (${slowWrite})`);
    assert(/^threw: canceling statement due to statement timeout/.test(ownTimeoutWrite) && (await full(edge.t.runId)).state === "open",
      `a role's own statement timeout that cuts the close's write, its rows locked, is thrown as a fault, not answered held (${ownTimeoutWrite})`);
    assert(ownTimeoutWait === "held" && ownTimeoutMs < 2_000 && (await full(edge.u.runId)).state === "open", `a role's own statement timeout nearer than the close's wait ends the wait for a held run: held, after ${Math.round(ownTimeoutMs)} ms of a 5 s wait`);
    assert(ownLongerWait === "held" && ownLongerMs < 160, `a role's statement timeout longer than the close's wait leaves the wait the close's: held after ${Math.round(ownLongerMs)} ms of a 40 ms wait, the role's being 200`);
    assert(ownLockWait === "held" && ownLockMs < 2_000 && (await full(edge.u.runId)).state === "open", `a role's own lock timeout nearer than the close's wait ends the wait as held, not as a fault (${ownLockWait} after ${Math.round(ownLockMs)} ms of a 5 s wait)`);
    // A transaction's timeouts are its own (review pass 2): after closes that waited, timed out and committed, every
    // session of the closes' pool and the sweep's connection still has the role's statement timeout, none.
    const pools = store as unknown as { runEndSql: SQL | null; lockSql: SQL | null };
    // The closes' pool here; the sweep's connection is read with it after the sweep's own cases, below, once it is open.
    const leftSet = [...(pools.runEndSql ? await Promise.all([0, 1, 2, 3].map(() => pools.runEndSql!`SHOW statement_timeout`)) : []), ...(pools.lockSql ? [await pools.lockSql`SHOW statement_timeout`] : [])].map((rows) => String((rows as { statement_timeout: string }[])[0].statement_timeout));
    assert(leftSet.length >= 4 && leftSet.every((v) => v === "0"), `no connection is left with a wait's statement timeout once its transaction ends (${leftSet.join(", ")})`);

    // The sweep (row 16's fourth invariant). The runs this section left open are closed here by SQL, so the counts below are the sweep's own.
    await sql`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE state = 'open'`;
    const ctx = { store: async () => store } as unknown as Parameters<typeof sweepRunsOnce>[0];
    const s1 = await open({ caller: writer(), deadlineSeconds: 1 });
    const s2 = await open({ caller: writer(), deadlineSeconds: 1 });
    const s3 = await open({ caller: writer(), deadlineSeconds: 1 });
    const s4 = await open({ caller: writer(), deadlineSeconds: 3_600 });
    await fetchInput(KEYS.runExample, s2.handle);
    await fetchInput(KEYS.runExample, s3.handle);
    const early = await sweepRunsOnce(ctx);
    const notDue = await store.closeRun(runDigestOf(s1.runId), { state: "unavailable", failureCode: RUN_SWEPT_CODE, pastDeadline: true, waitMs: 250 });
    assert(!early.skipped && early.unavailable + early.outcomeUnknown + early.held + early.failed === 0 && notDue.status === "not_due" && (await full(s1.runId)).state === "open" && (await store.runsPastDeadline(10)).length === 0,
      `the sweep leaves a run inside its deadline open: it reads none, and its close of one is told not_due (${JSON.stringify(early)}; ${JSON.stringify(notDue)})`);
    await Bun.sleep(1_200);
    const dueNow = await store.runsPastDeadline(10);
    assert(JSON.stringify(dueNow) === JSON.stringify([s1, s2, s3].map((r) => runDigestOf(r.runId))) && (await store.runsPastDeadline(2)).length === 2,
      `past the deadline the sweep reads the open runs past it alone, oldest deadline first, as many as it asks for: not the closed, not the one inside its deadline (${dueNow.length} read)`);
    // Under another sweeper's leader lock a tick does nothing.
    const sweeper = await sql.reserve();
    let underLock;
    try {
      await sweeper`SELECT pg_advisory_lock(hashtext('ob1:run-sweep'))`;
      underLock = await sweepRunsOnce(ctx);
      await sweeper`SELECT pg_advisory_unlock(hashtext('ob1:run-sweep'))`;
    } finally {
      sweeper.release();
    }
    assert(underLock.skipped && underLock.unavailable + underLock.outcomeUnknown === 0 && (await full(s1.runId)).state === "open", `a tick while another sweeper holds the leader lock reads and closes nothing (${JSON.stringify(underLock)})`);
    const sHold = await hold(s3.runId);
    const swept = await sweepRunsOnce(ctx);
    const [r1, r2, r3, r4] = [await full(s1.runId), await full(s2.runId), await full(s3.runId), await full(s4.runId)];
    assert(sHold.idle && !swept.skipped && swept.unavailable === 1 && swept.outcomeUnknown === 1 && swept.held === 1 && swept.failed === 0 && swept.pruned === null && !swept.more && !swept.lockKept,
      `a tick past the deadline closes the two runs nothing closed and leaves the one a call is held on (${JSON.stringify(swept)})`);
    assert(r1.state === "unavailable" && r1.failure_code === RUN_SWEPT_CODE && r1.inputs === 0 && r2.state === "outcome_unknown" && r2.failure_code === RUN_SWEPT_CODE && r2.inputs === 0 && !r2.ended,
      `…unavailable where no handle was spent and outcome_unknown where one was, each with the sweep's code and its input's row gone (${JSON.stringify(r1)}; ${JSON.stringify(r2)})`);
    assert(r3.state === "open" && r3.inputs === 1 && r4.state === "open" && r4.inputs === 1, `…the held run still open with its input, and the run inside its deadline untouched (${r3.state}, ${r4.state})`);
    const beforeLetGo = await clock();
    await sHold.release();
    const sweptLate = await sweepRunsOnce(ctx);
    const lateStamp = (await one<{ after: boolean }>(sql`SELECT closed_at >= ${beforeLetGo}::timestamptz AS after FROM coordinator_runs WHERE id_sha256 = sha256(decode(${s3.runId}, 'hex'))`)).after;
    const sweptAgain = await sweepRunsOnce(ctx);
    assert(sweptLate.outcomeUnknown === 1 && sweptLate.unavailable === 0 && sweptLate.held === 0 && lateStamp && (await full(s3.runId)).state === "outcome_unknown"
      && sweptAgain.unavailable + sweptAgain.outcomeUnknown + sweptAgain.held === 0 && (await full(s4.runId)).state === "open",
      `once its call ends the next tick closes the held run, after the call, and the tick after that finds nothing to close (${JSON.stringify(sweptLate)}; ${JSON.stringify(sweptAgain)})`);
    // A server whose role was never given the runs' tables (a plain grant leaves the group out): its tick is idle,
    // and asks the database nothing it would refuse (review pass 3). So is one that only reads them (review pass 4:
    // a role that reads every table was swept as if it could close). Given what a close needs, it sweeps; and until
    // it may delete a run's row, it makes no deletion and says why, the database not asked.
    const plainRole = `smd5501_plain_${RUN}`;
    madeRoles.push(plainRole);
    await sql.unsafe(`CREATE ROLE ${plainRole} LOGIN PASSWORD '${slowPw}'`);
    const plainStore = new SqlStore(URL_.replace(/\/\/[^@]*@/, `//${plainRole}:${slowPw}@`), { max: 1 });
    try {
      const plainCtx = { store: async () => plainStore } as unknown as Parameters<typeof sweepRunsOnce>[0];
      const tickAs = (o?: { pruneDays: number }) => sweepRunsOnce(plainCtx, o).then((t) => JSON.stringify({ idle: t.idle, pruned: t.pruned, pruneError: t.pruneError, failed: t.failed }), (err: Error) => `threw: ${err.message.slice(0, 100)}`);
      const plainTick = await tickAs({ pruneDays: 7 });
      await sql.unsafe(`GRANT SELECT ON coordinator_runs, coordinator_run_inputs TO ${plainRole}`);
      const readOnlyTick = await tickAs({ pruneDays: 7 });
      // The read and the write of both, and not the input's deletion, which a close's trigger makes as the role: still no close it could make.
      await sql.unsafe(`GRANT UPDATE ON coordinator_runs, coordinator_run_inputs TO ${plainRole}`);
      const noInputDeleteTick = await tickAs({ pruneDays: 7 });
      await sql.unsafe(`GRANT DELETE ON coordinator_run_inputs TO ${plainRole}`);
      const closingTick = await tickAs({ pruneDays: 7 });
      await sql.unsafe(`GRANT DELETE ON coordinator_runs TO ${plainRole}`);
      const wholeTick = await tickAs({ pruneDays: 7 });
      // A database where one of the two tables is not there (review pass 4: met in fakes alone): idle as absent, nothing thrown.
      let absentTick = "";
      await sql.unsafe(`ALTER TABLE coordinator_run_inputs RENAME TO coordinator_run_inputs_away_5501`);
      try {
        absentTick = await tickAs({ pruneDays: 7 });
      } finally {
        await sql.unsafe(`ALTER TABLE coordinator_run_inputs_away_5501 RENAME TO coordinator_run_inputs`);
      }
      const idleTick = JSON.stringify({ idle: "ungranted", pruned: null, pruneError: null, failed: 0 });
      assert(plainTick === idleTick && readOnlyTick === idleTick && noInputDeleteTick === idleTick,
        `a role with no grant on the runs' tables, one that only reads them, and one that may not delete a run's input, each has an idle tick: nothing read, deleted or thrown (${plainTick}; ${readOnlyTick}; ${noInputDeleteTick})`);
      assert(closingTick === JSON.stringify({ idle: null, pruned: null, pruneError: "this server's database role lacks DELETE on coordinator_runs", failed: 0 }) && wholeTick === JSON.stringify({ idle: null, pruned: 0, pruneError: null, failed: 0 }),
        `given what a close needs, the role sweeps; until it may delete a run's row its tick makes no deletion and says why, nothing thrown; given that too, it deletes (${closingTick}; ${wholeTick})`);
      assert(absentTick === JSON.stringify({ idle: "absent", pruned: null, pruneError: null, failed: 0 }), `with one of the runs' two tables not there, the tick is idle as absent, whatever the role holds, and nothing is thrown (${absentTick})`);
    } finally {
      await plainStore.close().catch(() => {});
    }
    // Retention: a row closed longer ago than the setting's days is deleted; an open run's never, and none without the days.
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE coordinator_runs SET opened_at = opened_at - interval '7 days 12 hours', deadline = deadline - interval '7 days 12 hours', closed_at = closed_at - interval '7 days 12 hours' WHERE id_sha256 = sha256(decode(${s1.runId}, 'hex'))`;
      // And one half a day inside the 7 days, which a day too few would delete (review pass 2).
      await tx`UPDATE coordinator_runs SET opened_at = opened_at - interval '6 days 12 hours', deadline = deadline - interval '6 days 12 hours', fetched_at = fetched_at - interval '6 days 12 hours', closed_at = closed_at - interval '6 days 12 hours' WHERE id_sha256 = sha256(decode(${s3.runId}, 'hex'))`;
    });
    const count = async (runId: string) => (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM coordinator_runs WHERE id_sha256 = sha256(decode(${runId}, 'hex'))`)).n;
    const unpruned = await sweepRunsOnce(ctx);
    const keptAll = await count(s1.runId);
    const longer = await sweepRunsOnce(ctx, { pruneDays: 30 });
    const keptLonger = await count(s1.runId);
    const pruned = await sweepRunsOnce(ctx, { pruneDays: 7 });
    assert(unpruned.pruned === null && keptAll === 1 && longer.pruned === 0 && keptLonger === 1 && pruned.pruned === 1 && (await count(s1.runId)) === 0 && (await count(s3.runId)) === 1 && (await count(s2.runId)) === 1 && (await count(s4.runId)) === 1,
      `a tick given the days deletes the run closed seven and a half days ago under 7 days' retention and not under 30, keeps one closed six and a half days ago, one closed today and the open one, and a tick given none deletes nothing (${unpruned.pruned}, ${longer.pruned}, ${pruned.pruned})`);

    // Closes that wait on held runs keep their pool's two connections (review pass 1). Two wait at once; the sweep, on
    // its leader lock's connection, is not held back by them; a close queued behind them counts its time in the queue,
    // so one on a held run is told held soon after a connection is free, and one on a run nothing holds goes through.
    const due = await open({ caller: writer(), deadlineSeconds: 1 });
    const [pa, pb, pc] = [await open({ caller: writer() }), await open({ caller: writer() }), await open({ caller: writer() })];
    const [holdA, holdB] = [await hold(pa.runId), await hold(pb.runId)];
    await Bun.sleep(1_100);
    const twoFrom = performance.now();
    const closeA = closeRun(store, runDigestOf(pa.runId), { state: "succeeded" }, { waitMs: 1_500 });
    const closeB = closeRun(store, runDigestOf(pb.runId), { state: "succeeded" }, { waitMs: 1_500 });
    const bothWait = await seen(async () => ({ n: (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM coordinator_runs WHERE id_sha256%FOR UPDATE'`)).n >= 2 ? 1 : 0 }), 1_200);
    // Each asks a 600 ms wait, spent long before the two ahead give up their connections at 1,500 (review pass 2: with
    // the same wait as theirs the floor was never the value used). Counted from the call, the one on a held run is
    // told held about 100 ms after it gets a connection, the floor a lock is given; counted from there it would be 600.
    const queuedHeld = closeRun(store, runDigestOf(pa.runId), { state: "succeeded" }, { waitMs: 600 }).then((c) => ({ status: c.status, ms: performance.now() - twoFrom }));
    const queuedFree = closeRun(store, runDigestOf(pc.runId), { state: "succeeded" }, { waitMs: 600 }).then((c) => ({ status: c.status, ms: performance.now() - twoFrom }));
    // The mender's lock is asked for and let go on the connection the sweep works through (review pass 2): ten
    // times beside a tick that closes a run in a transaction there, then ten more ticks at once; each lock got is
    // let go, no tick fails, and the lock is free afterwards.
    const menderTurns = Promise.all(Array.from({ length: 10 }, async () => { const release = await store.mendLock(); return release ? await release() : null; }));
    const sweepFrom = performance.now();
    // The tick's deletion past retention is on the sweep's connection too: given the days, it waits behind no close.
    const besideWaiters = await sweepRunsOnce(ctx, { pruneDays: 3_650 });
    const sweepMs = performance.now() - sweepFrom;
    const [waitedA, waitedB, afterHeld, afterFree] = [await closeA, await closeB, await queuedHeld, await queuedFree];
    await holdA.release();
    await holdB.release();
    assert(bothWait && waitedA.status === "held" && waitedB.status === "held", `two closes wait on two held runs at once, each on a connection of the pool (both seen waiting: ${bothWait})`);
    // Ten more turns of the mender's lock begun with ten ticks, so the two are on the connection together (the tidy's
    // reader: the first ten turns had ended before the ten ticks began).
    const besideTicks = Promise.all(Array.from({ length: 10 }, async () => { const release = await store.mendLock(); return release ? await release() : null; }));
    const tickTurns = await Promise.all(Array.from({ length: 10 }, () => sweepRunsOnce(ctx).then((t) => (t.failed === 0 && !t.lockKept ? "ok" : JSON.stringify(t)), (err: Error) => `threw: ${err.message.slice(0, 80)}`)));
    const mended = [...await menderTurns, ...await besideTicks];
    const menderFree = await store.mendLock();
    const menderFreed = menderFree ? await menderFree() : false;
    assert(tickTurns.every((t) => t === "ok") && mended.every((r) => r === true || r === null) && mended.some((r) => r === true) && menderFreed,
      `the vector mender's lock and the sweep share one connection: ten turns of the lock beside a tick that closes a run, ten more beside ten ticks, every tick sound, each lock taken let go, and the lock free after (${tickTurns.filter((t) => t !== "ok").join("; ") || "ticks ok"}; ${JSON.stringify(mended)})`);
    assert(besideWaiters.unavailable === 1 && besideWaiters.pruned === 0 && sweepMs < 700 && (await full(due.runId)).state === "unavailable", `the sweep closes a run past its deadline and makes its deletion while both wait, on its leader lock's connection (${Math.round(sweepMs)} ms; ${JSON.stringify(besideWaiters)})`);
    assert(afterHeld.status === "held" && afterHeld.ms < 1_900 && afterFree.status === "closed" && afterFree.ms < 2_500 && (await full(pc.runId)).state === "succeeded",
      `a close queued behind them past its own wait still gets a floor for each lock, no more: on a held run it is told held once a connection is free (${Math.round(afterHeld.ms)} ms, the two ahead having waited 1,500), where no floor would leave it waiting for the holder; and on a run nothing holds it closes (${Math.round(afterFree.ms)} ms)`);
    const sessionsAfter = [...await Promise.all([0, 1, 2, 3].map(() => pools.runEndSql!`SHOW statement_timeout`)), await pools.lockSql!`SHOW statement_timeout`].map((rows) => String((rows as { statement_timeout: string }[])[0].statement_timeout));
    assert(sessionsAfter.every((v) => v === "0"), `after closes that timed out in the queue and the sweep's own closes, no session of the closes' pool or the sweep's connection keeps a wait's statement timeout (${sessionsAfter.join(", ")})`);

    // The real server: `bun api.ts` over this database sweeps by itself, soon after it starts, and reads the setting.
    const boot1 = await open({ caller: writer(), deadlineSeconds: 1 });
    const boot2 = await open({ caller: writer(), deadlineSeconds: 1 });
    await fetchInput(KEYS.runExample, boot2.handle);
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE coordinator_runs SET opened_at = opened_at - interval '5 days', deadline = deadline - interval '5 days', fetched_at = fetched_at - interval '5 days', closed_at = closed_at - interval '5 days' WHERE id_sha256 = sha256(decode(${s2.runId}, 'hex'))`;
      // And one half a day inside the 3 days the server is given.
      await tx`UPDATE coordinator_runs SET opened_at = opened_at - interval '2 days 12 hours', deadline = deadline - interval '2 days 12 hours', closed_at = closed_at - interval '2 days 12 hours' WHERE id_sha256 = sha256(decode(${pc.runId}, 'hex'))`;
    });
    await Bun.sleep(1_100);
    const served = await serveChild(HERE, "api.ts", {
      DATABASE_URL: URL_, MCP_ACCESS_KEYS: process.env.MCP_ACCESS_KEYS ?? "", OPENROUTER_API_KEY: "stub", OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_LLM_LOCAL: "1",
      OB1_EMBEDDING_DIM: String(EMBEDDING_DIM), OB1_EMBEDDING_MODEL: EMBEDDING_MODEL, OB1_VECTOR_MEND_INTERVAL: "off", OB1_PROVIDER_REPROBE_INTERVAL: "off", OB1_RUN_RETENTION_DAYS: " 3 ",
    });
    let servedOut = "";
    try {
      await seen(async () => ({ n: (await full(boot1.runId)).state !== "open" && (await full(boot2.runId)).state !== "open" && (await count(s2.runId)) === 0 && (await count(s3.runId)) === 0 ? 1 : 0 }), 20_000);
      // A stop says the closes of the tick in flight itself (review pass 4); the deletion's line is said only once the tick's lock is let go, a round trip
      // after its last write, so the tick is given that long before the stop (review pass 2: 3 of 14 stops within a millisecond of the write found no line yet).
      await Bun.sleep(300);
    } finally {
      servedOut = await served.stop();
      served.kill();
    }
    const [bootRow1, bootRow2] = [await full(boot1.runId), await full(boot2.runId)];
    assert(served.up && bootRow1.state === "unavailable" && bootRow1.failure_code === RUN_SWEPT_CODE && bootRow2.state === "outcome_unknown" && bootRow2.inputs === 0 && (await full(s4.runId)).state === "open"
      && (servedOut.match(/^run sweep: closed 2 runs past the deadline that nothing else had closed — 1 unavailable \(no handle was spent, so nothing ran\), 1 outcome_unknown \(a handle was spent\)/gm) ?? []).length === 1
      && servedOut.split("\n").filter((l) => l.startsWith("run sweep: closed")).length === 1,
      `a started api.ts closes the runs past their deadline by itself, and says so once, leaving the run inside its deadline (${JSON.stringify(bootRow1)}; ${JSON.stringify(bootRow2)}; ${servedOut.split("\n").filter((l) => l.startsWith("run sweep")).join(" | ").slice(0, 300) || servedOut.slice(-300)})`);
    assert((await count(s2.runId)) === 0 && (await count(s3.runId)) === 0 && (await count(pc.runId)) === 1 && (await count(due.runId)) === 1 && /^run sweep: deleted 2 run rows closed more than 3 days ago \(OB1_RUN_RETENTION_DAYS\)$/m.test(servedOut),
      `…and deletes the runs closed 5 and 6½ days ago under OB1_RUN_RETENTION_DAYS=3, read trimmed, keeping one closed 2½ days ago and one closed today (${servedOut.split("\n").filter((l) => /deleted/.test(l)).join(" | ") || "no line"})`);

    // A started api.ts stopped in the middle of a tick (review pass 3). The tick is made long in its middle, not
    // caught by a quick poll (review pass 4): of 150 runs past their deadline, in deadline's order, 50 are free, 10
    // have a call held on them, each costing the tick its 250 ms wait, and 90 are free. The stop is sent once the
    // first 50 are closed, so it lands in the held stretch. The server says those 50 at its stop, closes no
    // further run, and exits.
    const many = [];
    for (let i = 0; i < 150; i++) many.push(await open({ caller: writer(), deadlineSeconds: 4 }));
    const manyDigests = many.map((r) => runDigestOf(r.runId));
    const sweptOfMany = async () => (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM coordinator_runs WHERE encode(id_sha256, 'hex') = ANY(${sql.array(manyDigests, "TEXT")}::text[]) AND state <> 'open'`)).n;
    const holdStore = new SqlStore(URL_, { max: 12 });
    let letMany!: () => void;
    const manyGate = new Promise<void>((r) => { letMany = r; });
    const manyHolds = many.slice(50, 60).map((r) => holdStore.withRunHeld(r.runId, hashKey(KEYS.runExample), async () => { await manyGate; }));
    let midOut = "", closedAtStop = 0, heldSeen = false, midUp = false;
    try {
      heldSeen = await seen(async () => ({ n: (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%FROM coordinator_runs r LEFT JOIN coordinator_run_inputs%'`)).n >= 10 ? 1 : 0 }), 10_000);
      await seen(async () => ({ n: (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM coordinator_runs WHERE encode(id_sha256, 'hex') = ANY(${sql.array(manyDigests, "TEXT")}::text[]) AND deadline > clock_timestamp()`)).n === 0 ? 1 : 0 }), 15_000);
      const midTick = await serveChild(HERE, "api.ts", {
        DATABASE_URL: URL_, MCP_ACCESS_KEYS: process.env.MCP_ACCESS_KEYS ?? "", OPENROUTER_API_KEY: "stub", OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_LLM_LOCAL: "1",
        OB1_EMBEDDING_DIM: String(EMBEDDING_DIM), OB1_EMBEDDING_MODEL: EMBEDDING_MODEL, OB1_VECTOR_MEND_INTERVAL: "off", OB1_PROVIDER_REPROBE_INTERVAL: "off",
      });
      midUp = midTick.up;
      try {
        for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(10)) if ((closedAtStop = await sweptOfMany()) >= 50) break;
      } finally {
        midOut = await midTick.stop();
        midTick.kill();
      }
    } finally {
      letMany();
      await Promise.all(manyHolds).catch(() => {});
      await holdStore.close().catch(() => {});
    }
    const closedByIt = await sweptOfMany();
    const saidByIt = [...midOut.matchAll(/^run sweep: closed (\d+) runs? past the deadline/gm)].reduce((n, m) => n + Number(m[1]), 0);
    assert(midUp && heldSeen && closedAtStop === 50 && closedByIt === 50 && saidByIt === 50 && !/run sweep: .*could not be closed|run sweep: the tick failed/.test(midOut),
      `a started api.ts stopped in the held stretch of its tick has closed the 50 runs before it and no other, says the 50 as it stops, and says nothing of the store closing under it: ${saidByIt} said, ${closedByIt} of 150 rows closed (${closedAtStop} at the stop; ${midOut.split("\n").filter((l) => l.startsWith("run sweep")).join(" | ").slice(0, 200) || "no line"})`);
    await sql`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE state = 'open' AND encode(id_sha256, 'hex') = ANY(${sql.array(manyDigests, "TEXT")}::text[])`;

    // A setting the server cannot read, here one past the range, meant to keep rows longer: it deletes nothing, and
    // says so. It is never read as the default's 7 days, under which the first tick, two seconds in, would delete
    // the row aged 9 (review pass 3).
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE coordinator_runs SET opened_at = opened_at - interval '9 days', deadline = deadline - interval '9 days', closed_at = closed_at - interval '9 days' WHERE id_sha256 = sha256(decode(${due.runId}, 'hex'))`;
    });
    // A run past its deadline for it to close: the sign that its first tick, the one that would delete, has run (review pass 4).
    const unreadSign = await open({ caller: writer(), deadlineSeconds: 1 });
    await Bun.sleep(1_100);
    const unreadServed = await serveChild(HERE, "api.ts", {
      DATABASE_URL: URL_, MCP_ACCESS_KEYS: process.env.MCP_ACCESS_KEYS ?? "", OPENROUTER_API_KEY: "stub", OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_LLM_LOCAL: "1",
      OB1_EMBEDDING_DIM: String(EMBEDDING_DIM), OB1_EMBEDDING_MODEL: EMBEDDING_MODEL, OB1_VECTOR_MEND_INTERVAL: "off", OB1_PROVIDER_REPROBE_INTERVAL: "off", OB1_RUN_RETENTION_DAYS: "5000",
    });
    let unreadOut = "";
    try {
      await seen(async () => ({ n: (await full(unreadSign.runId)).state !== "open" ? 1 : 0 }), 20_000);
      // The tick's deletion follows its closes, and its lines its unlock: a moment for both.
      await Bun.sleep(400);
    } finally {
      unreadOut = await unreadServed.stop();
      unreadServed.kill();
    }
    assert(unreadServed.up && (await full(unreadSign.runId)).state === "unavailable" && /^run sweep: closed 1 run past the deadline/m.test(unreadOut) && (await count(due.runId)) === 1 && !/run sweep: deleted/.test(unreadOut) && /OB1_RUN_RETENTION_DAYS="5000" is not a whole number of days from 1 to 3650; no closed run's row is deleted until it is/.test(unreadOut),
      `a started api.ts given OB1_RUN_RETENTION_DAYS=5000 says it cannot read it, sweeps all the same (its first tick closed a run), and deletes nothing, the row closed 9 days ago kept (${unreadOut.split("\n").filter((l) => /RETENTION|run sweep/.test(l)).join(" | ").slice(0, 300) || "no line"})`);

    // The setting, and the loop over a fake store: what it says, when, and that it stops.
    const settings = ["", undefined, "30", " 14 ", "1", "3650", "0", "3651", "1.5", "abc", "-3"].map((raw) => runRetentionFrom(raw));
    assert(JSON.stringify(settings.map((x) => x.days)) === JSON.stringify([7, 7, 30, 14, 1, 3650, null, null, null, null, null]) && settings.slice(0, 6).every((x) => x.problem === null) && settings.slice(6).every((x) => /^OB1_RUN_RETENTION_DAYS=.* is not a whole number of days from 1 to 3650; no closed run's row is deleted until it is \(unset, they are kept 7 days\)$/.test(x.problem ?? "")),
      `OB1_RUN_RETENTION_DAYS reads whole days from 1 to 3650, 7 when unset; a value it cannot read gives no days, said, never the default's (${settings.map((x) => String(x.days)).join(", ")})`);
    {
      type Fake = { due: string[]; closes: Record<string, "closed-u" | "closed-k" | "held" | "throw">; throws: Error | null; prunes: number[]; released: boolean };
      const fake: Fake = { due: [], closes: {}, throws: null, prunes: [], released: true };
      const fakeStore = {
        kind: "fake",
        runsPastDeadline: async () => { if (fake.throws) throw fake.throws; return fake.due; },
        closeRun: async (digest: string, close: { state: string; failureCode?: string | null; pastDeadline?: boolean; waitMs: number }) => {
          const how = fake.closes[digest];
          if (!(close.state === "unavailable" && close.failureCode === RUN_SWEPT_CODE && close.pastDeadline === true && close.waitMs >= 1)) throw new Error("not the sweep's close");
          if (how === "throw") throw new Error("the guard refused it");
          if (how === "held") return { status: "held" };
          fake.due = fake.due.filter((d) => d !== digest);
          return { status: "closed", state: how === "closed-u" ? "unavailable" : "outcome_unknown", closedAt: "now", fetched: how !== "closed-u" };
        },
        pruneRuns: async (days: number) => { fake.prunes.push(days); return fake.prunes.length === 1 ? 4 : 0; },
        sweepLock: async () => async () => fake.released,
      };
      const lines: string[] = [];
      const fakeCtx = { store: async () => fakeStore } as unknown as Parameters<typeof startRunSweep>[0];
      const loop = startRunSweep(fakeCtx, { intervalS: 0.02, retentionDays: 3, firstDelayMs: 1, log: (l) => lines.push(l) });
      const ticksPast = async (n: number) => { for (const until = Date.now() + 5_000; loop.ticks() < n && Date.now() < until;) await Bun.sleep(5); };
      await ticksPast(3);
      assert(lines.length === 1 && /^run sweep: deleted 4 run rows closed more than 3 days ago \(OB1_RUN_RETENTION_DAYS\)$/.test(lines[0]) && JSON.stringify(fake.prunes) === "[3]",
        `the loop deletes past retention at its first tick, saying how many, and not again within the hour; a tick with nothing to close says nothing (${JSON.stringify(lines)}; prunes ${JSON.stringify(fake.prunes)})`);
      lines.length = 0;
      fake.closes = { a: "closed-u", b: "closed-k", c: "closed-k", d: "held", e: "throw" };
      fake.due = ["a", "b", "c", "d", "e"];
      await ticksPast(loop.ticks() + 4);
      assert(lines.length === 3 && /^run sweep: closed 3 runs past the deadline that nothing else had closed — 1 unavailable \(no handle was spent, so nothing ran\), 2 outcome_unknown \(a handle was spent\)/.test(lines[0])
        && /^run sweep: 1 run past the deadline has a call still in flight, begun before it; each is closed once its calls end$/.test(lines[1])
        && /^run sweep: 1 run past the deadline could not be closed, and is tried again at the next tick \(first: the guard refused it\)$/.test(lines[2]),
        `it says what a tick closed, that a run is held by a call, and that a close failed, each once while it lasts and never a run's digest (${JSON.stringify(lines)})`);
      // A held run that cleared and another held later: said again, since each is news.
      lines.length = 0;
      fake.due = ["e"];
      await ticksPast(loop.ticks() + 2);
      fake.due = ["d", "e"];
      await ticksPast(loop.ticks() + 2);
      assert(lines.length === 1 && /^run sweep: 1 run past the deadline has a call still in flight/.test(lines[0]), `runs held again after none were is said again, and a failure that goes on is not (${JSON.stringify(lines)})`);
      lines.length = 0;
      fake.released = false;
      await ticksPast(loop.ticks() + 3);
      assert(lines.length === 1 && /^run sweep: the leader lock was not let go by the session that took it/.test(lines[0]), `a lock not let go is said once (${JSON.stringify(lines)})`);
      lines.length = 0;
      fake.released = true;
      fake.throws = Object.assign(new Error("permission denied for table coordinator_runs"), { errno: "42501" });
      await ticksPast(loop.ticks() + 2);
      const atThrow = loop.ticks();
      await Bun.sleep(150);
      assert(lines.length === 1 && /^run sweep: the tick failed: permission denied for table coordinator_runs; tried again in \d+ s$/.test(lines[0]) && loop.ticks() - atThrow <= 3,
        `a tick whose read throws is said once, in the error's words, each failed tick doubling the wait (${JSON.stringify(lines)}; ${loop.ticks() - atThrow} tick(s) in 150 ms)`);
      // A tick that runs resets the wait: the loop is back at its interval.
      fake.throws = null;
      await ticksPast(loop.ticks() + 1);
      const atReset = loop.ticks();
      await Bun.sleep(200);
      assert(loop.ticks() - atReset >= 5, `once a tick runs again the wait is the interval again (${loop.ticks() - atReset} tick(s) in 200 ms at 20 ms)`);
      loop.stop();
      const atStop = loop.ticks();
      await Bun.sleep(150);
      assert(loop.ticks() === atStop, `a stopped loop ticks no more (${loop.ticks() - atStop} after the stop)`);
      // A stop while a tick is in flight, at its second close of three (review passes 3 and 4): the first close is
      // said at once, in the stop itself, since a started server exits in milliseconds and gives a tick 100 ms at most; the
      // close in hand ends and is said as the tick ends; no third is begun, nothing is deleted, the loop is settled
      // once the tick has ended, and no other tick follows.
      let letTick!: () => void;
      const tickGate = new Promise<void>((r) => { letTick = r; });
      let slowReads = 0, slowCloses = 0, slowPrunes = 0;
      const slowLines: string[] = [];
      const slowStore = { ...fakeStore, runsPastDeadline: async () => { slowReads++; return ["z1", "z2", "z3"]; }, closeRun: async () => { slowCloses++; if (slowCloses === 2) await tickGate; return { status: "closed", state: slowCloses === 1 ? "unavailable" : "outcome_unknown", closedAt: "now", fetched: slowCloses !== 1 }; }, pruneRuns: async () => { slowPrunes++; return 3; } };
      const slowLoop = startRunSweep({ store: async () => slowStore } as unknown as Parameters<typeof startRunSweep>[0], { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, log: (l) => slowLines.push(l) });
      for (const until = Date.now() + 5_000; slowCloses < 2 && Date.now() < until;) await Bun.sleep(5);
      const saidBeforeStop = slowLines.length;
      slowLoop.stop();
      const saidAtStop = slowLines.slice();
      const settling = slowLoop.settled().then(() => slowLines.length);
      const unsettled = await Promise.race([settling.then(() => "settled"), Bun.sleep(60).then(() => "still in flight")]);
      letTick();
      const linesAtSettle = await settling;
      await Bun.sleep(150);
      assert(saidBeforeStop === 0 && saidAtStop.length === 1 && /^run sweep: closed 1 run past the deadline that nothing else had closed — 1 unavailable .*, 0 outcome_unknown/.test(saidAtStop[0]),
        `a loop stopped while its tick is in flight says in the stop itself what the tick has closed so far (${JSON.stringify(saidAtStop.map((l) => l.slice(0, 60)))})`);
      assert(unsettled === "still in flight" && slowReads === 1 && slowCloses === 2 && slowPrunes === 0 && linesAtSettle === 2 && slowLines.length === 2 && /^run sweep: closed 1 run past the deadline that nothing else had closed — 0 unavailable .*, 1 outcome_unknown/.test(slowLines[1]),
        `…lets the close in hand end and says it, once, before the loop is settled, begins no other close and no deletion, and starts no other tick (${slowReads} read(s), ${slowCloses} close(s), ${slowPrunes} deletion(s); ${JSON.stringify(slowLines.map((l) => l.slice(0, 40)))})`);
      // A stop while the tick's deletion is in flight, its closes made (review pass 4: a started server left after a
      // second with 1,000 closes unsaid): the closes are said in the stop itself, and the deletion, if it ends in
      // time, as the tick ends.
      let letPrune!: () => void;
      const pruneGate = new Promise<void>((r) => { letPrune = r; });
      let pruneBegun = false;
      let delDue = ["y1", "y2"];
      const delLines: string[] = [];
      const delStore = { ...fakeStore, runsPastDeadline: async () => delDue, closeRun: async (digest: string) => { delDue = delDue.filter((d) => d !== digest); return { status: "closed", state: "outcome_unknown", closedAt: "now", fetched: true }; }, pruneRuns: async () => { pruneBegun = true; await pruneGate; return 5; } };
      const delLoop = startRunSweep({ store: async () => delStore } as unknown as Parameters<typeof startRunSweep>[0], { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, log: (l) => delLines.push(l) });
      for (const until = Date.now() + 5_000; !pruneBegun && Date.now() < until;) await Bun.sleep(5);
      const delBefore = delLines.length;
      delLoop.stop();
      const delAtStop = delLines.slice();
      letPrune();
      await delLoop.settled();
      assert(delBefore === 0 && delAtStop.length === 1 && /^run sweep: closed 2 runs past the deadline/.test(delAtStop[0]) && delLines.length === 2 && /^run sweep: deleted 5 run rows/.test(delLines[1]),
        `a loop stopped during its tick's deletion says the tick's closes in the stop itself, once, and the deletion as the tick ends (${JSON.stringify(delLines.map((l) => l.slice(0, 36)))})`);
      // A deletion past retention that fails is its own failure (review pass 1): the tick's closes are said, no tick
      // is held back, the failure is said once, and the deletion is tried again after its period, not at every tick.
      const fakeOf = (st: unknown) => ({ store: async () => st }) as unknown as Parameters<typeof startRunSweep>[0];
      let pruneCalls = 0;
      let pruneFails = true;
      let pruneDue = ["p1"];
      const pruneLines: string[] = [];
      const pruneStore = {
        ...fakeStore,
        runsPastDeadline: async () => pruneDue,
        closeRun: async () => { pruneDue = []; return { status: "closed", state: "outcome_unknown", closedAt: "now", fetched: true }; },
        pruneRuns: async () => { pruneCalls++; if (pruneFails) throw Object.assign(new Error("permission denied for table coordinator_runs"), { errno: "42501" }); return 2; },
      };
      const pruneFrom = performance.now();
      const pruneLoop = startRunSweep(fakeOf(pruneStore), { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, pruneEveryMs: 400, log: (l) => pruneLines.push(l) });
      for (const until = Date.now() + 5_000; pruneLoop.ticks() < 6 && Date.now() < until;) await Bun.sleep(5);
      const sixTicksMs = performance.now() - pruneFrom;
      assert(pruneCalls === 1 && sixTicksMs < 500 && pruneLines.length === 2 && /^run sweep: closed 1 run past the deadline/.test(pruneLines[0])
        && /^run sweep: the closed runs' rows past retention could not be deleted, and are tried again in 0 min \(permission denied for table coordinator_runs\)$/.test(pruneLines[1]),
        `a deletion that fails leaves the tick's closes said and the loop at its interval (6 ticks in ${Math.round(sixTicksMs)} ms), says so once, and is not tried again at each tick (${pruneCalls} call(s); ${JSON.stringify(pruneLines)})`);
      for (const until = Date.now() + 5_000; pruneCalls < 2 && Date.now() < until;) await Bun.sleep(5);
      const secondTryMs = performance.now() - pruneFrom;
      await Bun.sleep(60);
      assert(pruneCalls === 2 && secondTryMs >= 400 && pruneLines.length === 2, `…it is tried again once its period has passed, and no sooner, and a second failure in the same words is not said again (${pruneCalls} call(s), the second after ${Math.round(secondTryMs)} ms; ${pruneLines.length} line(s))`);
      pruneFails = false;
      for (const until = Date.now() + 5_000; pruneCalls < 3 && Date.now() < until;) await Bun.sleep(5);
      await Bun.sleep(60);
      pruneLoop.stop();
      assert(pruneCalls === 3 && pruneLines.length === 3 && /^run sweep: deleted 2 run rows closed more than 7 days ago/.test(pruneLines[2]), `…and once it goes through, the rows deleted are said (${pruneCalls} call(s); ${JSON.stringify(pruneLines.slice(2))})`);
      // The same failure after a deletion that went through is news again; and the line's wait is the deletion's period, in minutes (review pass 2).
      const againLines: string[] = [];
      let againCalls = 0;
      const againStore = { ...fakeStore, runsPastDeadline: async () => [], pruneRuns: async () => { againCalls++; if (againCalls === 2) return 0; throw new Error("the deletion failed"); } };
      const againLoop = startRunSweep(fakeOf(againStore), { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, pruneEveryMs: 150, log: (l) => againLines.push(l) });
      for (const until = Date.now() + 5_000; againCalls < 3 && Date.now() < until;) await Bun.sleep(5);
      await Bun.sleep(60);
      againLoop.stop();
      assert(againCalls === 3 && againLines.length === 2 && againLines.every((l) => /could not be deleted.*\(the deletion failed\)$/.test(l)), `a deletion that fails, goes through, and fails again in the same words is said both times (${againCalls} call(s); ${againLines.length} line(s))`);
      const hourLines: string[] = [];
      const hourLoop = startRunSweep(fakeOf({ ...fakeStore, runsPastDeadline: async () => [], pruneRuns: async () => { throw new Error("the deletion failed"); } }), { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, pruneEveryMs: 7_200_000, log: (l) => hourLines.push(l) });
      for (const until = Date.now() + 5_000; hourLoop.ticks() < 2 && Date.now() < until;) await Bun.sleep(5);
      hourLoop.stop();
      assert(hourLines.length === 1 && /are tried again in 120 min \(the deletion failed\)$/.test(hourLines[0]), `the failed deletion's line says its own period, not the tick's (${JSON.stringify(hourLines)})`);
      // A database with no runs table, or a role that lacks what closing a run needs on the runs' tables: idle, said
      // once in its own words, nothing read, looked at again at its own pace, and sweeping again, said, once the
      // tables can be swept (review pass 3).
      for (const [cause, words] of [["absent", /^run sweep: idle — this database lacks one or both of the runs' tables, coordinator_runs and coordinator_run_inputs \(migration 180 not applied\?\), so there is no run to close; looked at again every 5 min$/], ["ungranted", /^run sweep: idle — this server's database role lacks what closing a run needs on the runs' tables, so it closes none; a REST core that serves plugin workflows is granted the runs group \(cd db && bun migrate.ts .*--groups runs\); looked at again every 5 min$/]] as const) {
        const idleLines: string[] = [];
        let sweepable: "ok" | "absent" | "ungranted" = cause;
        let idleReads = 0, looks = 0;
        // No idleLookMs given: the five minutes the line says are the loop's own.
        const idleLoop = startRunSweep(fakeOf({ ...fakeStore, runsGrants: async () => { looks++; return { absent: sweepable === "absent", close: sweepable === "ok", prune: sweepable === "ok" }; }, runsPastDeadline: async () => { idleReads++; return []; }, pruneRuns: async () => 0 }), { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, log: (l) => idleLines.push(l) });
        for (const until = Date.now() + 5_000; idleLoop.ticks() < 1 && Date.now() < until;) await Bun.sleep(5);
        await Bun.sleep(150);
        idleLoop.stop();
        assert(idleLines.length === 1 && words.test(idleLines[0]) && idleReads === 0 && looks === 1 && idleLoop.ticks() === 1, `runs' tables that are ${cause} leave the loop idle: said once, nothing read, and not looked at again at each tick (${looks} look(s), ${idleReads} read(s); ${JSON.stringify(idleLines)})`);
        const backLines: string[] = [];
        sweepable = cause;
        const backLoop = startRunSweep(fakeOf({ ...fakeStore, runsGrants: async () => ({ absent: sweepable === "absent", close: sweepable === "ok", prune: sweepable === "ok" }), runsPastDeadline: async () => { idleReads++; return []; }, pruneRuns: async () => 0 }), { intervalS: 0.02, retentionDays: 7, firstDelayMs: 1, idleLookMs: 40, log: (l) => backLines.push(l) });
        for (const until = Date.now() + 5_000; backLoop.ticks() < 2 && Date.now() < until;) await Bun.sleep(5);
        sweepable = "ok";
        for (const until = Date.now() + 5_000; idleReads < 2 && Date.now() < until;) await Bun.sleep(5);
        backLoop.stop();
        assert(backLines.length === 2 && /^run sweep: the runs' tables can be swept now; runs past their deadline are closed from here on$/.test(backLines[1]) && idleReads >= 2, `…and once they can be swept the loop says so and sweeps (${JSON.stringify(backLines.map((l) => l.slice(0, 50)))}; ${idleReads} read(s))`);
      }
      // With no days (a setting that did not read) the loop deletes nothing, however long it runs.
      let noDaysPrunes = 0;
      const noDaysLoop = startRunSweep(fakeOf({ ...fakeStore, runsPastDeadline: async () => [], pruneRuns: async () => { noDaysPrunes++; return 9; } }), { intervalS: 0.02, retentionDays: null, firstDelayMs: 1, pruneEveryMs: 20, log: () => {} });
      for (const until = Date.now() + 5_000; noDaysLoop.ticks() < 5 && Date.now() < until;) await Bun.sleep(5);
      noDaysLoop.stop();
      assert(noDaysPrunes === 0, `a loop given no days deletes no closed run's row (${noDaysPrunes} deletion(s) in ${noDaysLoop.ticks()} ticks)`);
      // A release that throws has lost its session and the lock with it: the tick's counts are kept, and nothing is thrown.
      const lostLock = await sweepRunsOnce(fakeOf({ ...fakeStore, runsPastDeadline: async () => ["k1"], closeRun: async () => ({ status: "closed", state: "unavailable", closedAt: "now", fetched: false }), sweepLock: async () => async () => { throw new Error("the lock's connection closed"); } }));
      assert(lostLock.unavailable === 1 && lostLock.lockKept === false, `a tick whose lock's release throws keeps its counts and is not thrown (${JSON.stringify(lostLock)})`);
      // As many runs past the deadline as a tick reads and none of them closed: the loop keeps its interval, and does not spin.
      const stuck = Array.from({ length: 1_000 }, (_, i) => `h${i}`);
      const stuckLoop = startRunSweep(fakeOf({ ...fakeStore, runsPastDeadline: async () => stuck, closeRun: async () => ({ status: "held" }), pruneRuns: async () => 0 }), { intervalS: 3_600, retentionDays: 7, firstDelayMs: 1, log: () => {} });
      for (const until = Date.now() + 5_000; stuckLoop.ticks() < 1 && Date.now() < until;) await Bun.sleep(5);
      await Bun.sleep(150);
      stuckLoop.stop();
      assert(stuckLoop.ticks() === 1, `a full tick that closed nothing is not followed at once by another (${stuckLoop.ticks()} tick(s))`);
      // More past the deadline than a tick reads: the next comes at once, not an interval later.
      const many = Array.from({ length: 1_000 }, (_, i) => `m${i}`);
      const busy: Fake = { due: [...many, "tail"], closes: Object.fromEntries([...many, "tail"].map((d) => [d, "closed-k"])), throws: null, prunes: [], released: true };
      const busyStore = { ...fakeStore, runsPastDeadline: async (limit: number) => busy.due.slice(0, limit), closeRun: async (digest: string) => { busy.due = busy.due.filter((d) => d !== digest); return { status: "closed", state: "outcome_unknown", closedAt: "now", fetched: true }; }, pruneRuns: async () => 0 };
      const busyLines: string[] = [];
      const busyLoop = startRunSweep({ store: async () => busyStore } as unknown as Parameters<typeof startRunSweep>[0], { intervalS: 3_600, retentionDays: 7, firstDelayMs: 1, log: (l) => busyLines.push(l) });
      for (const until = Date.now() + 5_000; (busy.due.length > 0 || busyLoop.ticks() < 2) && Date.now() < until;) await Bun.sleep(5);
      busyLoop.stop();
      assert(busy.due.length === 0 && busyLoop.ticks() === 2, `a tick that closed as many runs as it reads is followed at once by the next, an hour's interval notwithstanding (${busy.due.length} left after ${busyLoop.ticks()} tick(s))`);
      // Each tick says its own closes: what one tick said is not counted against the next (review pass 4).
      assert(busyLines.length === 2 && /^run sweep: closed 1000 runs past the deadline/.test(busyLines[0]) && /^run sweep: closed 1 run past the deadline/.test(busyLines[1]), `…and each of the two ticks says what it closed, 1,000 and then 1 (${JSON.stringify(busyLines.map((l) => l.slice(0, 32)))})`);
    }
  } finally {
    runListener.stop(true);
    await store.close();
  }
}

console.log("\n[8] Preflight: the enabled plugin's tables in place; a migration the ledger lacks fails the row");
{
  const env = (plugins: string): Record<string, string> => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/_PROXY$/i.test(k)) clean[k] = v;
    return { ...clean, OB1_PLUGINS: plugins, OB1_PLUGIN_DB_PASSWORD: PLUGIN_PW, MCP_ACCESS_KEY: "x".repeat(64), MCP_ACCESS_KEYS: "", OB1_LLM_BASE_URL: `http://127.0.0.1:${localStub.port}/v1` };
  };
  const localStub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ object: "list", data: [] }) });
  const row = (out: string) => out.split("\n").find((l) => /^\s*[✓✗!·]\s+plugin tables\s/.test(l)) ?? "";
  let r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✓\s+plugin tables\s+example — each plugin's role, schema and migrations in place/.test(row(r.out)), `in place: ok (${row(r.out) || (r.out).slice(-300)})`);
  await sql`DELETE FROM public.plugin_migrations WHERE plugin = 'example'`;
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+example: 2 migration\(s\) not applied \(001_notes.sql, 002_deliveries.sql\)/.test(row(r.out)), `migrations the ledger lacks: fail, named (${row(r.out)})`);
  await sql`INSERT INTO public.plugin_migrations (plugin, name, sha256) VALUES ('example', '001_notes.sql', ${NOTES_SHA}), ('example', '002_deliveries.sql', ${DELIVERIES_SHA})`;
  // A table owned by another role (a restore with --no-owner, say) is one the plugin's role cannot reach.
  await sql`ALTER TABLE plugin_example.notes OWNER TO postgres`;
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+example: not owned by ob1_plugin_example: plugin_example\.notes \(postgres\) — a migrator run that names the plugin hands them back/.test(row(r.out)), `a table owned by another role: fail, named (${row(r.out)})`);
  await sql`ALTER TABLE plugin_example.notes OWNER TO ob1_plugin_example`;
  await sql`ALTER SCHEMA plugin_example OWNER TO postgres`;
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+example: not owned by ob1_plugin_example: schema plugin_example \(postgres\) — /.test(row(r.out)), `a schema owned by another role: fail, named (${row(r.out)})`);
  await sql`ALTER SCHEMA plugin_example OWNER TO ob1_plugin_example`;
  // The login role a member without the SET option (PG 16): MEMBER would
  // pass it, and every ctx.db call would fail at SET ROLE.
  await sql.unsafe("REVOKE ob1_plugin_example FROM ob1_plugins_example");
  await sql.unsafe("GRANT ob1_plugin_example TO ob1_plugins_example WITH SET FALSE, INHERIT FALSE");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+.*example: ob1_plugins_example cannot SET ROLE ob1_plugin_example/.test(row(r.out)), `the login role's membership without SET: fail, named (${row(r.out) || r.out.slice(-400)})`);
  await sql.unsafe("REVOKE ob1_plugin_example FROM ob1_plugins_example");
  await sql.unsafe("GRANT ob1_plugin_example TO ob1_plugins_example WITH SET TRUE, INHERIT FALSE");
  // The login role reaching a core table, or inheriting, or a password the server cannot log in with.
  await sql.unsafe("GRANT SELECT ON thoughts TO ob1_plugins_example");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+.*ob1_plugins_example holds privileges on relations not its plugin's \(public\.thoughts\)/.test(row(r.out)), `a core privilege on the login role: fail, named (${row(r.out)})`);
  await sql.unsafe("REVOKE SELECT ON thoughts FROM ob1_plugins_example");
  await sql.unsafe("ALTER ROLE ob1_plugins_example INHERIT");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+.*ob1_plugins_example inherits its roles' rights/.test(row(r.out)), `an inheriting login role: fail, named (${row(r.out)})`);
  await sql.unsafe("ALTER ROLE ob1_plugins_example NOINHERIT");
  // A membership has_table_privilege cannot see: SQL that undoes the plugin's role could SET ROLE to it.
  await sql.unsafe("GRANT pg_read_all_data TO ob1_plugins_example WITH INHERIT FALSE");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+.*ob1_plugins_example is a member of pg_read_all_data/.test(row(r.out)), `a membership past its plugin's role: fail, named (${row(r.out)})`);
  await sql.unsafe("REVOKE pg_read_all_data FROM ob1_plugins_example");
  // Another plugin's role, which SQL that undoes the example's role could SET ROLE to (SMD-2756), and another plugin's table granted to it.
  const peer = `ob1_plugin_peer${RUN}`;
  madeRoles.push(peer);
  await sql.unsafe(`CREATE ROLE ${peer} NOLOGIN`);
  await sql.unsafe(`GRANT ${peer} TO ob1_plugins_example WITH SET TRUE, INHERIT FALSE`);
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(new RegExp(`✗\\s+plugin tables\\s+.*ob1_plugins_example is a member of ${peer}: the plugin's SQL that undoes its role could SET ROLE there`).test(row(r.out)), `another plugin's role held by the login: fail, named (${row(r.out)})`);
  await sql.unsafe(`REVOKE ${peer} FROM ob1_plugins_example`);
  await sql.unsafe(`CREATE SCHEMA plugin_peer${RUN}; CREATE TABLE plugin_peer${RUN}.items (id int); GRANT USAGE ON SCHEMA plugin_peer${RUN} TO ob1_plugins_example; GRANT SELECT ON plugin_peer${RUN}.items TO ob1_plugins_example`);
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(new RegExp(`✗\\s+plugin tables\\s+.*ob1_plugins_example holds privileges on relations not its plugin's \\(plugin_peer${RUN}\\.items\\)`).test(row(r.out)), `another plugin's table granted to the login: fail, named (${row(r.out)})`);
  await sql.unsafe(`REVOKE ALL ON plugin_peer${RUN}.items FROM ob1_plugins_example; REVOKE ALL ON SCHEMA plugin_peer${RUN} FROM ob1_plugins_example; DROP TABLE plugin_peer${RUN}.items; DROP SCHEMA plugin_peer${RUN}`);
  // The shared login a brain migrated before SMD-2756 holds, while it holds a plugin's role.
  await sql.unsafe("CREATE ROLE ob1_plugins LOGIN NOINHERIT; GRANT ob1_plugin_example TO ob1_plugins WITH SET TRUE, INHERIT FALSE");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✗\s+plugin tables\s+the shared login role ob1_plugins still holds ob1_plugin_example: .* a plain migrator run retires it/.test(row(r.out)), `the shared login still holding a plugin's role: fail, named (${row(r.out)})`);
  await sql.unsafe("DROP ROLE ob1_plugins");
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: { ...env("example"), OB1_PLUGIN_DB_PASSWORD: "not-the-password" }, cwd: HERE });
  assert(/✗\s+plugin tables\s+.*cannot log in as ob1_plugins_example with the password derived from OB1_PLUGIN_DB_PASSWORD/.test(row(r.out)), `a secret the role's password was not derived from: fail, named (${row(r.out)})`);
  r = await runScript(["bun", join(HERE, "preflight.ts")], { env: env("example"), cwd: HERE });
  assert(/✓\s+plugin tables\s+example — each plugin's role, schema and migrations in place/.test(row(r.out)), `and every change put back, ok again (${row(r.out)})`);
  localStub.stop(true);
}

console.log("\n[9] A migrator that is no superuser, with CREATEROLE: it takes the SET membership PG 16 does not give it, and the plugin's schema is the plugin role's");
{
  const migrator = `smd2310_migrator_${RUN}`;
  const second = `second${RUN}`;
  madeRoles.push(migrator, `ob1_plugin_${second}`, `ob1_plugins_${second}`);
  const [{ db }] = (await sql`SELECT current_database() AS db`) as { db: string }[];
  await sql.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${migrator}') THEN CREATE ROLE ${migrator} LOGIN CREATEROLE PASSWORD 'smd2310-pw'; END IF; END $$`);
  await sql.unsafe(`GRANT CREATE ON DATABASE "${db}" TO ${migrator}`);
  await sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${migrator}`);
  await sql.unsafe(`GRANT SELECT ON schema_migrations TO ${migrator}`);
  await sql.unsafe(`GRANT SELECT, INSERT ON public.plugin_migrations TO ${migrator}`);
  const asMigrator = new URL(URL_);
  asMigrator.username = migrator;
  asMigrator.password = "smd2310-pw";
  const dir = mkdtempSync(join(tmpdir(), "smd2310-plugins-"));
  try {
    mkdirSync(join(dir, second, "migrations"), { recursive: true });
    writeFileSync(join(dir, second, "index.ts"), "export default {};\n");
    writeFileSync(join(dir, second, "migrations", "001_items.sql"), "CREATE TABLE IF NOT EXISTS items (id int PRIMARY KEY);\n");
    const out: string[] = [];
    const errs: string[] = [];
    const code = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, plugins: second, pluginsDir: dir, writer: { out: (l: string) => out.push(l), err: (l: string) => errs.push(l) } });
    assert(code === 0 && out.join("\n").includes("  ✓  001_items.sql  applied"), `applied as a CREATEROLE role (${code}: ${errs.join(" | ").slice(0, 300)})`);
    const owner = await one<{ schema_owner: string; table_owner: string }>(sql`
      SELECT (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = ${`plugin_${second}`}) AS schema_owner,
             (SELECT tableowner FROM pg_tables WHERE schemaname = ${`plugin_${second}`} AND tablename = 'items') AS table_owner`);
    assert(owner.schema_owner === `ob1_plugin_${second}` && owner.table_owner === `ob1_plugin_${second}`, `the schema and table are the plugin role's, not the migrator's (${JSON.stringify(owner)})`);
    const again = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, plugins: second, pluginsDir: dir, writer: { out: () => {}, err: () => {} } });
    assert(again === 0, "and a second run as that role is clean");
    // The shared login a superuser made and granted, retired by this migrator holding ADMIN on it alone (review pass 2):
    // the drop takes the grant with it, where a REVOKE … GRANTED BY postgres would need postgres's privileges.
    await sql.unsafe(`CREATE ROLE ob1_plugins LOGIN NOINHERIT; GRANT ob1_plugin_example TO ob1_plugins WITH SET TRUE, INHERIT FALSE; GRANT ob1_plugins TO ${migrator} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
    const retired = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, writer: { out: (l: string) => out.push(l), err: (l: string) => errs.push(l) } });
    const gone = await one<{ present: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_plugins') AS present`);
    assert(retired === 0 && !gone.present, `a CREATEROLE migrator with ADMIN on the shared login drops it, a superuser's grant and all (${retired}: ${errs.join(" | ").slice(-200)})`);
    // Something depending on it, and a plugin role this migrator holds no ADMIN on, granted by a superuser: neither the drop
    // nor the revoke is its to make. The run exits 1 naming what it needs, and the one transaction leaves the role as it was.
    await sql.unsafe(`CREATE ROLE ob1_plugins LOGIN NOINHERIT; GRANT ob1_plugin_example TO ob1_plugins WITH SET TRUE, INHERIT FALSE; GRANT ob1_plugins TO ${migrator} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE; GRANT SELECT ON plugin_example.notes TO ob1_plugins`);
    const stuckErr: string[] = [];
    const stuck = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, writer: { out: () => {}, err: (l: string) => stuckErr.push(l) } });
    const [{ superuser }] = (await sql`SELECT rolname AS superuser FROM pg_roles WHERE oid = 10`) as { superuser: string }[];
    const untouched = await one<{ can_login: boolean; holds: boolean }>(sql`
      SELECT rolcanlogin AS can_login, pg_has_role('ob1_plugins', 'ob1_plugin_example', 'MEMBER') AS holds FROM pg_roles WHERE rolname = 'ob1_plugins'`);
    assert(stuck === 1 && stuckErr.join("\n").includes(`hold ADMIN on ob1_plugins and on each plugin role it holds, and the privileges of each grant's grantor (${superuser})`) && stuckErr.join("\n").includes("privileges for table plugin_example.notes") && untouched.can_login && untouched.holds,
      `a role it may not drop holding a grant it may not revoke: exit 1, naming what it needs and what depends, the role left as it was (${stuck}, ${JSON.stringify(untouched)}: ${stuckErr.join(" | ").slice(0, 300)})`);
    await sql.unsafe("REVOKE SELECT ON plugin_example.notes FROM ob1_plugins; DROP ROLE ob1_plugins");
    // With everything in place and nothing pending, a run asks the migrator no privilege: CREATE on the database taken back, it is still clean.
    const [{ db: dbName }] = (await sql`SELECT current_database() AS db`) as { db: string }[];
    await sql.unsafe(`REVOKE CREATE ON DATABASE "${dbName}" FROM ${migrator}`);
    const idle = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, plugins: second, pluginsDir: dir, writer: { out: () => {}, err: () => {} } });
    assert(idle === 0, "a run with nothing to make or apply needs no CREATE on the database");
    // A plugin whose role another role made (postgres made ob1_plugin_example):
    // with nothing pending, the migrator is asked for no membership it cannot grant itself.
    const other = await migrate({ url: asMigrator.toString(), pluginPassword: PLUGIN_PW, plugins: "example", writer: { out: () => {}, err: (l: string) => errs.push(l) } });
    assert(other === 0, `a run naming a plugin whose role it cannot administer, nothing pending, is clean (${other}: ${errs.join(" | ").slice(-200)})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\n[10] A brain restored without the plugin's role: a run makes the role and hands it back its schema and all in it, though nothing is pending; one plugin file's temp table never meets the next plugin's");
{
  const dir = mkdtempSync(join(tmpdir(), "smd2310-plugins-"));
  try {
    const [restored, aa, bb] = [`restored${RUN}`, `aa${RUN}`, `bb${RUN}`];
    madeRoles.push(...[restored, aa, bb].flatMap((n) => [`ob1_plugin_${n}`, `ob1_plugins_${n}`]));
    for (const [name, body] of [[restored, "CREATE TABLE IF NOT EXISTS kept (id int);\n"], [aa, "CREATE TEMP TABLE shadow_me (x int);\n"], [bb, "CREATE TABLE IF NOT EXISTS shadow_me (x int);\nINSERT INTO shadow_me VALUES (1);\n"]] as const) {
      mkdirSync(join(dir, name, "migrations"), { recursive: true });
      writeFileSync(join(dir, name, "index.ts"), "export default {};\n");
      writeFileSync(join(dir, name, "migrations", "001_x.sql"), body);
    }
    // A dump restored into a cluster that never had the role: the schema, a
    // table with its serial, a view, a function and an enum, all the restoring
    // role's (the dump's ALTER … OWNER failed, or --no-owner skipped it), and
    // the ledger recording the file.
    const [rs, rr] = [`plugin_${restored}`, `ob1_plugin_${restored}`];
    await sql.unsafe(`CREATE SCHEMA ${rs}; CREATE TABLE ${rs}.kept (id serial PRIMARY KEY, mood text); CREATE VIEW ${rs}.kept_ids AS SELECT id FROM ${rs}.kept;
      CREATE FUNCTION ${rs}.kept_count() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM ${rs}.kept'; CREATE TYPE ${rs}.mood AS ENUM ('calm');
      INSERT INTO ${rs}.kept (mood) VALUES ('calm')`);
    await sql`INSERT INTO public.plugin_migrations (plugin, name, sha256) VALUES (${restored}, '001_x.sql', ${migrationSha("CREATE TABLE IF NOT EXISTS kept (id int);\n")})`;
    const r = await runMigrate({ plugins: `${restored},${aa},${bb}`, pluginsDir: dir });
    assert(r.code === 0, `exit 0 (${r.code}: ${r.err.slice(0, 200)})`);
    const made = await one<{ role: boolean; schema_owner: string }>(sql`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${rr}) AS role, (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = ${rs}) AS schema_owner`);
    assert(made.role && made.schema_owner === rr, `the role is made again and owns the restored schema (${JSON.stringify(made)})`);
    const left = await pluginForeignOwned(sql, rs, rr);
    assert(left.length === 0, `the table, its sequence, the view, the function and the type are the role's (${JSON.stringify(left)})`);
    assert(r.out.includes(`  ✓  schema ${rs} and 4 object(s) in it handed back to ${rr}`), `the run says what it handed back (${r.out.split("\n").filter((l) => l.includes(restored)).join(" | ")})`);
    // As the plugin's role, on the restored rows: read, write through the serial, the function.
    const asRole = await one<{ n: number; c: number }>(sql.begin(async (tx: SQL) => {
      await tx.unsafe(`SET LOCAL ROLE ${rr}`);
      await tx.unsafe(`INSERT INTO ${rs}.kept (mood) VALUES ('calm')`);
      return tx.unsafe(`SELECT (SELECT count(*)::int FROM ${rs}.kept_ids) AS n, ${rs}.kept_count()::int AS c`);
    }).catch((e: Error) => [{ n: -1, c: -1, error: e.message }]));
    assert(asRole.n === 2 && asRole.c === 2, `the plugin's role reaches its restored rows (${JSON.stringify(asRole)})`);
    const quiet = await runMigrate({ plugins: restored, pluginsDir: dir });
    assert(quiet.code === 0 && !quiet.out.includes("handed back"), "a second run finds nothing to hand back");
    const landed = await one<{ n: number }>(sql.unsafe(`SELECT count(*)::int AS n FROM "plugin_${bb}".shadow_me`));
    assert(landed.n === 1, `the next plugin's row lands in its own table, not the temp table the one before left (${landed.n})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\n[11] The migrator's lock (SMD-3379): a plugin file pending takes it, a hand-back with nothing pending takes it where it writes, and a run with nothing to write takes none; beside a held lock the first two are refused, naming the holder, and write nothing");
{
  const settled = await runMigrate({ plugins: "example" });
  assert(settled.code === 0, `the example plugin is in place (exit ${settled.code}: ${settled.err.slice(0, 200)})`);
  const holder = new SQL({ url: URL_, max: 1 });
  const hold = () => holder`SELECT pg_advisory_lock(hashtext(${MIGRATE_LOCK}))`;
  const letGo = () => holder`SELECT pg_advisory_unlock(hashtext(${MIGRATE_LOCK}))`;
  try {
    const [{ pid }] = (await holder`SELECT pg_backend_pid() AS pid`) as { pid: number }[];
    const refusedBy = (r: { code: number; err: string }) => r.code === 2 && r.err.includes(`backend ${pid}, connected `) && r.err.includes(` holds the ${MIGRATE_LOCK} advisory lock`) && r.err.includes(`SELECT pg_terminate_backend(${pid});`);
    await hold();
    const noop = await runMigrate({ plugins: "example" });
    assert(noop.code === 0 && !noop.out.includes("handed back"), `a run with the plugin in place and nothing pending takes no lock: it goes on beside a held one (exit ${noop.code})`);
    // A plugin file pending, its table gone with its ledger row, so a run of the file shows: refused before it runs, nothing written.
    const pend002 = () => sql.begin(async (tx: SQL) => { await tx.unsafe("DROP TABLE plugin_example.deliveries"); await tx`DELETE FROM public.plugin_migrations WHERE plugin = 'example' AND name = '002_deliveries.sql'`; });
    const deliveries = async () => !(await one<{ absent: boolean }>(sql`SELECT to_regclass('plugin_example.deliveries') IS NULL AS absent`)).absent;
    await pend002();
    const pending = await runMigrate({ plugins: "example" });
    const left = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.plugin_migrations WHERE plugin = 'example' AND name = '002_deliveries.sql'`);
    const ranAnyway = await deliveries();
    assert(refusedBy(pending) && left.n === 0 && !ranAnyway, `a plugin file pending beside a held lock: refused, exit 2, naming backend ${pid}, the file neither run nor recorded (exit ${pending.code}, ${left.n} row(s), table ${ranAnyway ? "made" : "absent"}: ${pending.err.slice(0, 200)})`);
    await letGo();
    const caught = await runMigrate({ plugins: "example" });
    assert(caught.code === 0 && caught.out.includes("  ✓  002_deliveries.sql  applied"), `…and once it is let go, the file applies (exit ${caught.code})`);
    // Another run applies the pending file and lets the lock go after this one read the plugin ledger, without the lock, and before it takes it
    // (review pass 2): this one reads the file's row again under the lock, and skips it, where it re-ran the file and failed on a duplicate key.
    await pend002();
    let other: { code: number; out: string } | null = null;
    const raced = await (async () => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await migrate({ url: URL_, pluginPassword: PLUGIN_PW, plugins: "example", writer: {
        out: (l: string) => {
          out.push(l);
          if (other === null && l.startsWith("  plugin example ")) {
            const child = Bun.spawnSync(["bun", join(HERE, "..", "db", "migrate.ts"), "--url", URL_], { cwd: join(HERE, "..", "db"), env: { ...process.env, OB1_ENV_FILES: "off", OB1_PLUGINS: "example", OB1_PLUGIN_DB_PASSWORD: PLUGIN_PW } as Record<string, string> });
            other = { code: child.exitCode ?? -1, out: `${child.stdout.toString()}${child.stderr.toString()}` };
          }
        },
        err: (l: string) => err.push(l),
      } });
      return { code, out: out.join("\n"), err: err.join("\n") };
    })();
    const otherRun = other as { code: number; out: string } | null;
    assert(otherRun !== null && otherRun.code === 0 && otherRun.out.includes("  ✓  002_deliveries.sql  applied") && raced.code === 0 && raced.out.includes("  ·  002_deliveries.sql  already applied") && !/FAILED/.test(raced.err) && (await deliveries()),
      `a run whose plugin ledger was read before another applied the file and let the lock go reads the file's row again under the lock and skips it (the other: exit ${otherRun?.code}; this one: exit ${raced.code}${raced.err ? `: ${raced.err.slice(0, 160)}` : ""})`);
    // A hand-back with nothing pending: the core and every file in place, the schema another's.
    await sql`ALTER SCHEMA plugin_example OWNER TO CURRENT_USER`;
    await hold();
    const handBack = await runMigrate({ plugins: "example" });
    const owner = await one<{ owner: string }>(sql`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'plugin_example'`);
    assert(refusedBy(handBack) && owner.owner !== "ob1_plugin_example" && !handBack.out.includes("handed back"), `a hand-back with nothing pending, beside a held lock: refused where it would write, exit 2, the schema left as it was (exit ${handBack.code}, owner ${owner.owner})`);
    await letGo();
    const handed = await runMigrate({ plugins: "example" });
    const after = await one<{ owner: string }>(sql`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'plugin_example'`);
    assert(handed.code === 0 && handed.out.includes("handed back to ob1_plugin_example") && after.owner === "ob1_plugin_example", `…and once it is let go, the schema is handed back (exit ${handed.code}, owner ${after.owner})`);
    // The login role's SET on the plugin's role taken away, as a restore without privileges does: the grant waits for the lock.
    await sql`REVOKE ob1_plugin_example FROM ob1_plugins_example`;
    const loginCan = async () => (await one<{ can: boolean }>(sql`SELECT pg_has_role('ob1_plugins_example', 'ob1_plugin_example', 'MEMBER') AS can`)).can;
    await hold();
    const regrant = await runMigrate({ plugins: "example" });
    const stillNot = !(await loginCan());
    await letGo();
    const regranted = await runMigrate({ plugins: "example" });
    assert(refusedBy(regrant) && stillNot && regranted.code === 0 && (await loginCan()), `the login role's grant, missing beside a held lock: refused, not granted; granted once it is let go (exit ${regrant.code}, then ${regranted.code})`);
    // The plugin ledger gone: it is made only under the lock.
    await sql`DROP TABLE public.plugin_migrations`;
    await hold();
    const noLedger = await runMigrate({ plugins: "example" });
    const absent = (await one<{ absent: boolean }>(sql`SELECT to_regclass('public.plugin_migrations') IS NULL AS absent`)).absent;
    await letGo();
    const remade = await runMigrate({ plugins: "example" });
    const rows = (await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.plugin_migrations WHERE plugin = 'example'`)).n;
    assert(refusedBy(noLedger) && absent && remade.code === 0 && rows === 2, `the plugin ledger missing beside a held lock: refused, not made; made and both files recorded once it is let go (exit ${noLedger.code}, then ${remade.code}, ${rows} row(s))`);
  } finally {
    await holder.close();
  }
}

console.log("\n[12] Two plugins, each on a login role of its own (SMD-2756): SQL in one that undoes its role cannot SET ROLE to the other's, nor reach its tables — through the handle, a raw login and a migration");
{
  const dir = mkdtempSync(join(tmpdir(), "smd2756-plugins-"));
  const { SqlStore } = await import("./store-sql.ts");
  const store = new SqlStore(URL_, { max: 1, pluginPassword: PLUGIN_PW });
  const [a, b] = [`left${RUN}`, `right${RUN}`];
  const [roleA, roleB] = [`ob1_plugin_${a}`, `ob1_plugin_${b}`];
  madeRoles.push(roleA, `ob1_plugins_${a}`, roleB, `ob1_plugins_${b}`);
  const asA = new SQL({ url: pluginLoginUrl(URL_, a, PLUGIN_PW), max: 1 });
  try {
    for (const name of [a, b]) {
      mkdirSync(join(dir, name, "migrations"), { recursive: true });
      writeFileSync(join(dir, name, "index.ts"), "export default {};\n");
      writeFileSync(join(dir, name, "migrations", "001_items.sql"), "CREATE TABLE IF NOT EXISTS items (id int);\nINSERT INTO items VALUES (1);\n");
    }
    const r = await runMigrate({ plugins: `${a},${b}`, pluginsDir: dir });
    assert(r.code === 0 && r.out.includes(`  ✓  role ob1_plugins_${a}  made`) && r.out.includes(`  ✓  role ob1_plugins_${b}  made`), `both plugins migrated, each with a login of its own (${r.code}: ${r.err.slice(0, 200)})`);
    const mine = await store.pluginTx(a, (q) => q<{ n: number }>`SELECT count(*)::int AS n FROM items`);
    assert(mine[0].n === 1, "plugin A reads its own table through its handle");
    // The ticket's Verify: A's SQL resets its role and sets B's.
    const refusedA = async (fn: (q: PluginSql) => Promise<unknown>): Promise<string> => {
      try {
        await store.pluginTx(a, fn);
        return "ran";
      } catch (e) {
        return (e as Error).message;
      }
    };
    let said = await refusedA(async (q) => { await q`RESET ROLE`; return q`SELECT set_config('role', ${roleB}, true)`; });
    assert(/permission denied to set role/.test(said), `A's handle: RESET ROLE, then B's role — refused by Postgres (${said.slice(0, 100)})`);
    said = await refusedA(async (q) => q`SELECT set_config('role', ${roleB}, true)`);
    assert(/permission denied to set role/.test(said), `A's handle: B's role without the reset — refused (${said.slice(0, 100)})`);
    // B's table by its whole name, through a query the handle's template cannot name an identifier in.
    said = await refusedA(async (q) => { await q`RESET ROLE`; return q`SELECT query_to_xml(${`SELECT count(*) FROM "plugin_${b}".items`}, false, false, '')`; });
    assert(/permission denied for schema/.test(said), `A's handle: RESET ROLE, then B's table — refused (${said.slice(0, 100)})`);
    // A raw connection as A's login, as a plugin's own pool is: the statement itself.
    said = await asA.unsafe(`SET ROLE ${roleB}`).then(() => "ran", (e: Error) => e.message);
    assert(/permission denied to set role/.test(said), `A's login: SET ROLE ${roleB} — refused (${said.slice(0, 100)})`);
    said = await asA.unsafe(`SELECT count(*) FROM "plugin_${b}".items`).then(() => "ran", (e: Error) => e.message);
    assert(/permission denied/.test(said), `A's login: B's table named with its schema — refused (${said.slice(0, 100)})`);
    // A's migration that does the same: it fails, and B's table is as it was.
    writeFileSync(join(dir, a, "migrations", "002_reach.sql"), `RESET ROLE;\nSET ROLE ${roleB};\nINSERT INTO "plugin_${b}".items VALUES (99);\n`);
    const reach = await runMigrate({ plugins: `${a},${b}`, pluginsDir: dir });
    const bRows = await one<{ n: number }>(sql.unsafe(`SELECT count(*)::int AS n FROM "plugin_${b}".items WHERE id = 99`));
    assert(reach.code === 1 && new RegExp(`✗ {2}${a}/002_reach\\.sql {2}FAILED: permission denied to set role`).test(reach.err) && bRows.n === 0, `A's migration that sets B's role fails, and B's table is untouched (${reach.code}: ${reach.err.slice(0, 200)})`);
  } finally {
    await asA.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\n[13] A brain migrated under the one shared login moves over (SMD-2756): a run makes the plugin's own login and retires ob1_plugins, its rows kept; a run naming no plugin retires it too; a role something depends on is kept, NOLOGIN; beside a held lock it is left as it was");
{
  const dir = mkdtempSync(join(tmpdir(), "smd2756-plugins-"));
  const moved = `moved${RUN}`;
  const [role, login] = [`ob1_plugin_${moved}`, `ob1_plugins_${moved}`];
  madeRoles.push(role, login);
  const { SqlStore } = await import("./store-sql.ts");
  const store = new SqlStore(URL_, { max: 1, pluginPassword: PLUGIN_PW });
  const shared = async () => one<{ present: boolean; can_login: boolean | null; holds: string | null }>(sql`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_plugins') AS present,
           (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'ob1_plugins') AS can_login,
           (SELECT string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
             WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'ob1_plugins')) AS holds`);
  /** The state a migrator before SMD-2756 left: the shared login, holding SET on the plugin's role and the example's, and no login of the plugin's own. */
  const asBefore = async (withOwnLogin: boolean) => {
    if (!withOwnLogin) await sql.unsafe(`DROP ROLE IF EXISTS ${login}`);
    await sql.unsafe(`CREATE ROLE ob1_plugins LOGIN NOINHERIT PASSWORD 'smd2756-old'`);
    await sql.unsafe(`GRANT ${role} TO ob1_plugins WITH SET TRUE, INHERIT FALSE; GRANT ob1_plugin_example TO ob1_plugins WITH SET TRUE, INHERIT FALSE`);
  };
  try {
    mkdirSync(join(dir, moved, "migrations"), { recursive: true });
    writeFileSync(join(dir, moved, "index.ts"), "export default {};\n");
    writeFileSync(join(dir, moved, "migrations", "001_kept.sql"), "CREATE TABLE IF NOT EXISTS kept (note text);\n");
    const first = await runMigrate({ plugins: moved, pluginsDir: dir });
    assert(first.code === 0, `the plugin migrated (${first.code}: ${first.err.slice(0, 200)})`);
    await sql.unsafe(`INSERT INTO "plugin_${moved}".kept VALUES ('written under the shared login')`);
    await asBefore(false);
    const dry = await runMigrate({ plugins: moved, pluginsDir: dir, dryRun: true });
    assert(dry.code === 0 && dry.out.includes(`  →  role ${login}  would be made`) && dry.out.includes("plugins: the shared login role ob1_plugins would be retired (SMD-2756)") && (await shared()).holds === `ob1_plugin_example,${role}`,
      `a dry run says it would make the login and retire the shared one, and changes nothing (${dry.code}: ${dry.err.slice(0, 160)})`);
    const run = await runMigrate({ plugins: moved, pluginsDir: dir });
    const after = await shared();
    const own = await one<{ holds: string | null }>(sql`SELECT (SELECT string_agg(g.rolname, ',') FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS holds FROM pg_roles r WHERE rolname = ${login}`);
    assert(run.code === 0 && run.out.includes(`  ✓  role ${login}  made`) && run.out.includes("plugins: retiring the shared login role ob1_plugins (SMD-2756)") && run.out.includes(`  ✓  ob1_plugins dropped, and with it its membership in ob1_plugin_example, ${role}`),
      `the run makes the plugin's login and retires the shared one, saying so (${run.code}: ${run.out.split("\n").filter((l) => /ob1_plugins/.test(l)).join(" | ")}${run.err.slice(0, 160)})`);
    assert(!after.present && own?.holds === role, `ob1_plugins is gone, and the plugin's login holds its role alone (${JSON.stringify(after)}, ${JSON.stringify(own)})`);
    const rows = await store.pluginTx(moved, (q) => q<{ note: string }>`SELECT note FROM kept`);
    assert(rows.length === 1 && rows[0].note === "written under the shared login", `the rows written before are read through the plugin's own login (${JSON.stringify(rows)})`);
    // A run that names no plugin retires it too: nothing logs in as it after the move.
    await asBefore(true);
    const bare = await runMigrate({});
    assert(bare.code === 0 && bare.out.includes("  ✓  ob1_plugins dropped") && !(await shared()).present, `a run naming no plugin retires it (${bare.code}: ${bare.err.slice(0, 160)})`);
    // Beside a held lock: refused where it would write, and left as it was.
    await asBefore(true);
    const holder = new SQL({ url: URL_, max: 1 });
    try {
      await holder`SELECT pg_advisory_lock(hashtext(${MIGRATE_LOCK}))`;
      const locked = await runMigrate({});
      const left = await shared();
      assert(locked.code === 2 && locked.err.includes(`holds the ${MIGRATE_LOCK} advisory lock`) && left.present && left.can_login === true && left.holds === `ob1_plugin_example,${role}`, `beside a held lock: exit 2, the shared login left as it was (${locked.code}, ${JSON.stringify(left)})`);
      await holder`SELECT pg_advisory_unlock(hashtext(${MIGRATE_LOCK}))`;
    } finally {
      await holder.close();
    }
    // A privilege granted to it holds the drop back: kept, NOLOGIN, holding no plugin role, and said.
    await sql.unsafe(`GRANT SELECT ON "plugin_${moved}".kept TO ob1_plugins`);
    const kept = await runMigrate({});
    const left = await shared();
    assert(kept.code === 0 && kept.out.includes(`  ·  ob1_plugins kept, NOLOGIN and holding no plugin role (ob1_plugin_example, ${role} revoked from it): it could not be dropped: `) && left.present && left.can_login === false && left.holds === null, `something depending on it: kept, NOLOGIN, holding no plugin role (${kept.code}, ${JSON.stringify(left)})`);
    // Kept, it needs nothing more: a later run says so in a line, and takes no lock (review pass 1: every run took it and wrote again).
    const again = new SQL({ url: URL_, max: 1 });
    try {
      await again`SELECT pg_advisory_lock(hashtext(${MIGRATE_LOCK}))`;
      const later = await runMigrate({});
      assert(later.code === 0 && later.out.includes("plugins: the shared login role ob1_plugins is kept from an earlier run, NOLOGIN and holding no plugin role") && !later.out.includes("retiring"),
        `a later run beside a held lock: exit 0, one line, no retirement attempted (${later.code}: ${later.err.slice(0, 160)})`);
    } finally {
      await again.close();
    }
    await sql.unsafe(`REVOKE SELECT ON "plugin_${moved}".kept FROM ob1_plugins; DROP ROLE ob1_plugins`);
    // A drop refused for anything but a dependency — a lock an open transaction holds on the role — fails the run and
    // changes nothing, so the next run drops it, rather than keeping a role nothing depends on (review pass 3).
    await asBefore(true);
    const locker = new SQL({ url: URL_, max: 1 });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const locking = locker.begin(async (tx: SQL) => { await tx.unsafe("COMMENT ON ROLE ob1_plugins IS 'held by an open transaction'"); locked(); await held; });
    try {
      // Waited for, not slept on: the drop must meet the lock, and a sleep races a slow runner (review pass 5).
      // Raced with the transaction itself, so a COMMENT that fails ends the wait rather than hanging it.
      await Promise.race([isLocked, locking]);
      const blocked = await runMigrate({});
      const still = await shared();
      assert(blocked.code === 1 && blocked.err.includes("  ✗  ob1_plugins could not be dropped: ") && still.present && still.can_login === true && still.holds === `ob1_plugin_example,${role}`,
        `a drop refused for a held lock: exit 1, the role as it was, not kept (${blocked.code}, ${JSON.stringify(still)}: ${blocked.err.slice(0, 200)})`);
    } finally {
      release();
      await locking;
      await locker.close();
    }
    const next = await runMigrate({});
    assert(next.code === 0 && next.out.includes("  ✓  ob1_plugins dropped") && !(await shared()).present, `and the next run drops it (${next.code}: ${next.err.slice(0, 160)})`);
    // A plugin role granted to it by another role, as a migrator that is no superuser grants it: on PG 16 a REVOKE
    // without GRANTED BY leaves that grant, so the run revokes each by its own grantor (review pass 1).
    const grantor = `smd2756_grantor_${RUN}`;
    madeRoles.push(grantor);
    await asBefore(true);
    await sql.unsafe(`CREATE ROLE ${grantor} NOLOGIN; GRANT ${role} TO ${grantor} WITH ADMIN TRUE`);
    await sql.begin(async (tx: SQL) => {
      await tx.unsafe(`SET LOCAL ROLE ${grantor}`);
      await tx.unsafe(`GRANT ${role} TO ob1_plugins WITH SET TRUE, INHERIT FALSE`);
    });
    const grants = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = 'ob1_plugins') AND roleid = (SELECT oid FROM pg_roles WHERE rolname = ${role})`);
    await sql.unsafe(`GRANT SELECT ON "plugin_${moved}".kept TO ob1_plugins`);
    const byOther = await runMigrate({});
    const afterOther = await shared();
    assert(grants.n === 2 && byOther.code === 0 && afterOther.present && afterOther.can_login === false && afterOther.holds === null,
      `two grants of the plugin's role, one by another grantor, both revoked before the role is kept (${grants.n} grant(s), exit ${byOther.code}, ${JSON.stringify(afterOther)}: ${byOther.err.slice(0, 200)})`);
    await sql.unsafe(`REVOKE SELECT ON "plugin_${moved}".kept FROM ob1_plugins; DROP ROLE ob1_plugins`);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// The roles this run made, with what they own, so a kept cluster is left as this run found it.
for (const role of madeRoles) {
  await sql.unsafe(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN EXECUTE 'DROP OWNED BY ${role} CASCADE'; EXECUTE 'DROP ROLE ${role}'; END IF; END $$`);
}

mcpServer.stop(true);
apiServer.stop(true);
await asLogin.close();
await sql.close();
report();
