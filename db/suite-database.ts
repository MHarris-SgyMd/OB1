/**
 * suite-database.ts — the database the schema suite and the replay gate open (SMD-5549).
 *
 * Both ran on PGlite alone: PostgreSQL 17.5 compiled to WASM, in-process. The stack runs
 * pgvector/pgvector:0.8.6-pg16, PostgreSQL 16.15, so a migration that needs 17 passed both, and PGlite's own faults
 * (a WASM out-of-bounds on the windowed capture, a MERGE that drops its own UPDATE rows from the transition table, a
 * millisecond clock) moved coverage out of them. OB1_SCHEMA_ENGINE picks the engine:
 *
 *   unset, or `pglite`   PGlite, in-process, as before.
 *   `postgres`           the server at DATABASE_URL: a throwaway one, such as db/with-postgres.sh starts.
 *
 * On `postgres` each brain is a database of its own on that server, created when it is opened and dropped when it is
 * closed, reached through one node-postgres connection, so a brain is one session, as PGlite's is: a `SET` holds for
 * the queries after it, and a transaction is that connection's. node-postgres, not Bun's client, because its parameters are
 * PGlite's: text the server reads by the parameter's type, so a string bound to `$1::jsonb` is the object it spells
 * and a JS array bound to `$1::text[]` is that array. Bun's client binds the first as a JSON string and refuses the
 * second (measured on 1.4.3), and the suites hold a thousand such calls. What Bun's binding does to a write is
 * db/test-live.ts's to hold. So this is the one db/ module with a client that is not connect.ts's openSql; the URL is
 * still connect.ts's to read (databaseUrlIfAny), and never printed.
 *
 * What a row comes back as is PGlite's, read off its parser table (types.ts in @electric-sql/pglite 0.3.10): text,
 * varchar and bpchar as strings; int2, int4, oid, float4 and float8 as numbers; int8 as a number while it is a safe
 * integer, else a bigint; json and jsonb parsed; bool as a boolean; date, timestamp and timestamptz as `new Date(text)`;
 * bytea as a Uint8Array; an array of any type that exists when the brain opens as an array of its elements, each
 * parsed as above; everything else (numeric, interval, uuid, vector, a type a migration creates, an array of one) as
 * the server's text. node-postgres's own parsers (an interval as an object, a date at local midnight) are not used.
 *
 * Roles are the server's, not a database's. A brain's sections create and drop roles, and a migration creates the
 * groups, so the roles a run finds when its first brain opens are read once, and closing the last brain open drops
 * every role made since: each part starts from the roles the server started with, as each PGlite does.
 *
 * The server must be a throwaway: connect.ts's rule for a command that drops a schema (a loopback host, a throwaway
 * name, or the operator's flag), and a server holding no database but the URL's own, the templates, `postgres` and
 * the brains this file names. A run on anything else stops before it creates one.
 */

import { PGlite, type Results, type Transaction } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
// Migration 011 does CREATE EXTENSION pg_trgm. PGlite ships contrib extensions as separate bundles that have to be
// handed in at construction — without this the migration does not merely skip the index, it raises.
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import pg from "pg";
import { parse as parseArray } from "postgres-array";
import { databaseUrlIfAny, resetRefusal } from "./connect.ts";

/** What a section calls on its brain: PGlite's surface, which the `postgres` engine answers as PGlite does. */
export type Brain = Pick<PGlite, "query" | "exec" | "transaction" | "close">;
export type { Results, Transaction };

/** The engine OB1_SCHEMA_ENGINE names; anything else stops the run (exit 2), so a typo never falls back to PGlite. */
export const ENGINE: "pglite" | "postgres" = (() => {
  const raw = (process.env.OB1_SCHEMA_ENGINE ?? "").trim();
  if (raw === "" || raw === "pglite") return "pglite";
  if (raw === "postgres") return "postgres";
  console.error(`OB1_SCHEMA_ENGINE=${JSON.stringify(raw)} names no engine: unset or "pglite" for PGlite, "postgres" for the server at DATABASE_URL`);
  process.exit(2);
})();

/** What a run's log says it ran on: printed at a suite's start, so a log shows which engine its counts are from. */
export function engineName(): string {
  return ENGINE === "pglite" ? "PGlite (PostgreSQL 17.5 in WASM)" : "the PostgreSQL server at DATABASE_URL";
}

/**
 * A run's variant on the Test-counts page (SMD-3614): PGlite's as it was, the server's with `postgres` after it, so the
 * two engines' runs of one suite in one job are two rows, not one line the page reads as a repeat.
 */
export function engineVariant(variant?: string): string | undefined {
  if (ENGINE === "pglite") return variant;
  return variant === undefined ? "postgres" : `${variant}, postgres`;
}

/**
 * A brain: an empty database with the extensions the migrations create available. PGlite's is a new instance; the
 * server's is a new database there.
 */
export async function openBrain(): Promise<Brain> {
  if (ENGINE === "pglite") return new PGlite({ extensions: { vector, pg_trgm } });
  return await serverBrain();
}

// ── The server ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The brains' databases are named this, then the process id and a count, so a run's leftovers are named as its. */
const BRAIN_PREFIX = "ob1_schema_brain_";
const TEMPLATES = new Set(["template0", "template1", "postgres"]);

type Admin = { client: pg.Client; url: string; roles: Set<string> | null; open: number };
let admin: Promise<Admin> | null = null;
let made = 0;

const quoteIdent = (s: string): string => `"${s.replaceAll('"', '""')}"`;

function stop(why: string): never {
  console.error(`suite-database.ts: ${why}`);
  process.exit(2);
}

/** The connection that creates and drops the brains, opened once, after the server is found to be a throwaway. */
function adminConnection(): Promise<Admin> {
  admin ??= (async () => {
    const url = databaseUrlIfAny() ?? stop("OB1_SCHEMA_ENGINE=postgres runs on the server at DATABASE_URL, which is not set or does not parse (nothing of it is printed). Try: ./with-postgres.sh env OB1_SCHEMA_ENGINE=postgres bun test-schema.ts");
    const refusal = resetRefusal(url);
    if (refusal !== null) stop(`DATABASE_URL is not a throwaway server, and this run creates and drops databases and roles there: ${refusal}`);
    const client = new pg.Client({ connectionString: url });
    client.on("error", (e) => stop(`the connection that creates the brains failed: ${e.message}`));
    await client.connect();
    const own = new URL(url).pathname.slice(1);
    const others = (await client.query<{ datname: string }>(`SELECT datname FROM pg_database ORDER BY datname`)).rows
      .map((r) => r.datname).filter((d) => !TEMPLATES.has(d) && d !== own && !d.startsWith(BRAIN_PREFIX));
    if (others.length) stop(`the server at DATABASE_URL holds other databases (${others.join(", ")}): this run creates and drops databases and roles, so it runs only on a server of its own`);
    return { client, url, roles: null, open: 0 };
  })();
  return admin;
}

/** The server's roles, by name. */
async function rolesOf(client: pg.Client): Promise<Set<string>> {
  return new Set((await client.query<{ rolname: string }>(`SELECT rolname FROM pg_roles`)).rows.map((r) => r.rolname));
}

/**
 * PGlite's parsers, by type oid (the module's header lists them). An array type is added per brain, from the server's
 * catalog when the brain opens, as PGlite reads its array types once when it starts.
 */
function scalarParsers(): Map<number, (text: string) => unknown> {
  const parsers = new Map<number, (text: string) => unknown>();
  const set = (oids: number[], parse: (text: string) => unknown) => { for (const oid of oids) parsers.set(oid, parse); };
  set([25, 1043, 1042], (s) => s);
  set([21, 23, 26, 700, 701], (s) => +s);
  set([20], (s) => { const n = BigInt(s); return n < Number.MIN_SAFE_INTEGER || n > Number.MAX_SAFE_INTEGER ? n : Number(n); });
  set([114, 3802], (s) => JSON.parse(s));
  set([16], (s) => s === "t");
  set([1082, 1114, 1184], (s) => new Date(s));
  set([17], (s) => { const hex = s.slice(2); return Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.substring(i * 2, i * 2 + 2), 16)); });
  return parsers;
}

/** A row's shape as PGlite's Results gives it, from node-postgres's result. */
function results(r: pg.QueryResult): Results<never> {
  return {
    rows: r.rows as never[],
    fields: (r.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
    // PGlite counts the rows an INSERT, UPDATE, DELETE, MERGE, COPY or SELECT … INTO touched, and 0 for any other
    // command; node-postgres reads the count off every command tag, so a SELECT's would be its rows.
    affectedRows: ["INSERT", "UPDATE", "DELETE", "MERGE", "COPY", "SELECT INTO"].includes(r.command) ? (r.rowCount ?? 0) : 0,
  } as Results<never>;
}

async function serverBrain(): Promise<Brain> {
  const a = await adminConnection();
  if (a.open === 0) a.roles = await rolesOf(a.client);
  const name = `${BRAIN_PREFIX}${process.pid}_${++made}`;
  await a.client.query(`CREATE DATABASE ${quoteIdent(name)}`);
  a.open++;
  const url = new URL(a.url);
  url.pathname = `/${name}`;
  const parsers = scalarParsers();
  const client = new pg.Client({
    connectionString: url.toString(),
    types: { getTypeParser: ((oid: number) => parsers.get(oid) ?? ((s: string) => s)) as never },
  });
  client.on("error", (e) => stop(`brain ${name}'s connection failed: ${e.message}`));
  await client.connect();
  const arrays = await client.query<{ oid: number; typarray: number }>(`
    SELECT b.oid::int AS oid, b.typarray::int AS typarray
    FROM pg_catalog.pg_type a JOIN pg_catalog.pg_type b ON b.oid = a.typelem
    WHERE a.typcategory = 'A'
    GROUP BY b.oid, b.typarray`);
  for (const { oid, typarray } of arrays.rows) {
    parsers.set(typarray, (s) => parseArray(s, (e) => (parsers.get(oid) ?? ((x: string) => x))(e)));
  }

  let closed = false;
  const query = async (sql: string, params?: unknown[]) => results(await client.query(sql, params as unknown[] | undefined));
  const exec = async (sql: string) => {
    // One statement's result comes back alone, several as a list; PGlite's exec answers a list either way.
    const r = (await client.query(sql)) as pg.QueryResult | pg.QueryResult[];
    return (Array.isArray(r) ? r : [r]).map(results);
  };
  const brain = {
    query,
    exec,
    async transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      // PGlite's: BEGIN, the callback, then COMMIT unless the callback rolled back, and ROLLBACK when it throws.
      await client.query("BEGIN");
      let ended = false;
      const open = () => { if (ended) throw new Error("Transaction is closed"); };
      const tx = {
        query: async (sql: string, params?: unknown[]) => (open(), await query(sql, params)),
        exec: async (sql: string) => (open(), await exec(sql)),
        rollback: async () => { open(); await client.query("ROLLBACK"); ended = true; },
        get closed() { return ended; },
      } as unknown as Transaction;
      try {
        const out = await callback(tx);
        if (!ended) { ended = true; await client.query("COMMIT"); }
        return out;
      } catch (e) {
        if (!ended) { ended = true; await client.query("ROLLBACK"); }
        throw e;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.end();
      await a.client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      if (--a.open === 0 && a.roles !== null) {
        // The roles made since the first brain opened, dropped with their grants on the server's other databases.
        for (const role of [...(await rolesOf(a.client))].filter((r) => !a.roles!.has(r)).sort()) {
          await a.client.query(`DROP ROLE IF EXISTS ${quoteIdent(role)}`);
        }
      }
    },
  };
  return brain as unknown as Brain;
}

/** Close the connection that creates the brains, once a run's last brain is closed, so the process can end. */
export async function closeEngine(): Promise<void> {
  if (admin === null) return;
  const a = await admin;
  admin = null;
  await a.client.end();
}
