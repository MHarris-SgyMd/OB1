/**
 * suite-database.ts — the database the schema suite and the replay gate open (SMD-5549).
 *
 * Both ran on PGlite until SMD-5549: PostgreSQL 17.5 compiled to WASM, in-process. The stack runs
 * pgvector/pgvector:0.8.6-pg16, PostgreSQL 16.15, so a migration that needs 17 passed both, and PGlite's own faults
 * (a WASM out-of-bounds on the windowed capture, a MERGE that drops its own UPDATE rows from the transition table, a
 * millisecond clock) moved coverage out of them. PR 1 ran both suites on PostgreSQL 16 beside PGlite, and every row
 * agreed but one, which PGlite could not meet; PR 2 took PGlite out (the maintainer's call, 2026-12-21). They run on
 * the server at DATABASE_URL alone: a throwaway one, such as db/with-postgres.sh starts, which a run without one is
 * told how to start.
 *
 * Each brain is a database of its own on that server, created when it is opened and dropped when it is closed,
 * reached through one node-postgres connection, so a brain is one session, as a PGlite was: a `SET` holds for the
 * queries after it, and a transaction is that connection's. A brain's surface is the one the sections were written
 * against, PGlite's (Brain, Results and Transaction below are its shapes), so no section changed when it went.
 * node-postgres, not Bun's client, because its parameters are PGlite's: text the server reads by the parameter's
 * type, so a string bound to `$1::jsonb` is the object it spells and a JS array bound to `$1::text[]` is that array.
 * Bun's client binds the first as a JSON string and refuses the second (measured on 1.4.3), and the suites hold more
 * than 700 such parameters. What Bun's binding does to a write is db/test-live.ts's to hold. So this is the one db/
 * module with a client that is not connect.ts's openSql; the URL is still connect.ts's to read (databaseUrlIfAny),
 * and never printed.
 *
 * What a row comes back as is PGlite's, read off its parser table (types.ts in PGlite 0.3.10): text,
 * varchar and bpchar as strings; int2, int4, oid, float4 and float8 as numbers; int8 as a number while it is a safe
 * integer, else a bigint; json and jsonb parsed; bool as a boolean; date, timestamp and timestamptz as
 * `new Date(text)`; bytea as a Uint8Array; an array of any type that exists when the brain opens as an array of its
 * elements, each parsed as above; everything else (numeric, interval, uuid, vector, a type a migration creates, an
 * array of one) as the server's text. node-postgres's own parsers (an interval as an object, a date at local
 * midnight) are not used. An array holding a NULL reads `null`, where PGlite's parser read the word.
 *
 * What is sent is node-postgres's: each parameter as text, an array as an array literal (so not to a json
 * parameter, which PGlite sent as JSON), a Date in UTC (as PGlite's `toISOString()`, set below). query() always takes
 * the extended protocol, as PGlite's did, so the server refuses several statements in one before it runs any
 * (node-postgres would send one with no parameters as a simple query, which runs and commits each, review pass 2);
 * exec() sends a simple query, and runs several.
 *
 * Roles are the server's, not a database's. No migration creates one; a brain's sections create and drop them, the
 * grant groups among them. The guard below finds no role but the URL's user and the server's own `pg_` roles when the
 * run starts, so closing the last brain open drops every other role, then checks none is left (exit 2 if one is, or
 * if a DROP ROLE fails): each part starts from the roles a fresh server has, and the next run on the server finds it
 * fresh. No DROP ROLE meets a grant: by then every brain's database is gone, and with them the grants. A second
 * brain a part opens beside its own (part 1's [40], part 2's [50]) shares the part's roles. A run that dies before
 * its end (an uncaught throw, a kill) leaves its brains and the roles it made, and the next run on that server is
 * refused while a role is left: start a fresh one, or drop them (review pass 1). One that dies before it made a role
 * leaves only its brains' databases, which the guard lets pass and nothing drops: a kept server gathers them until
 * someone does (review pass 3). Two runs at once on one server are not supported: each would drop the other's roles;
 * CI and ci-parity give each its own.
 *
 * The server must be a fresh throwaway, such as with-postgres.sh and CI's containers start, read before a run creates
 * anything: connect.ts's rule, before connecting, for a command that drops a schema (resetRefusal: a loopback host,
 * or the operator's flag; its after-connecting half is not run, the reads below standing for it); no
 * database but the URL's own, the templates, `postgres` and brains this file named; no relation of its own in the
 * URL's database; and no role but the user the URL names and the server's own `pg_` roles. A brain's stack publishes
 * its Postgres on 127.0.0.1 with one database (compose.host-ports.yaml), which the first two pass; its tables and its
 * groups fail the last two (review pass 1). A server a run left roles on is refused too: start a fresh one.
 */

import pg from "pg";
import { parse as parseArray } from "postgres-array";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { databaseUrlIfAny, resetRefusal } from "./connect.ts";

// A Date parameter as UTC, as PGlite's serializer sent it (`toISOString()`), not node-postgres's local time with its
// offset: a `timestamp` or `date` parameter would otherwise read the Mac's clock zone and CI's UTC apart.
pg.defaults.parseInputDatesAsUTC = true;

/** A row as a section types it; every column the server's, parsed as the module's header says. */
type Row = { [key: string]: any };
/** What a statement answers: PGlite's Results, the shape the sections read. */
export type Results<T = Row> = { rows: T[]; affectedRows?: number; fields: { name: string; dataTypeID: number }[] };
/** What a transaction's callback is handed: PGlite's Transaction, without what no section calls. */
export interface Transaction {
  query<T>(query: string, params?: any[]): Promise<Results<T>>;
  exec(query: string): Promise<Array<Results>>;
  rollback(): Promise<void>;
  readonly closed: boolean;
}
/** What a section calls on its brain: PGlite's surface, without what no section calls. */
export interface Brain {
  query<T>(query: string, params?: any[]): Promise<Results<T>>;
  exec(query: string): Promise<Array<Results>>;
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** What a run's log says it ran on, the server's version read when the first brain opened. */
export function engineName(): string {
  return `the PostgreSQL server at DATABASE_URL${serverVersion ? ` (${serverVersion})` : ""}`;
}

/** A brain: an empty database on the server, with the extensions the migrations create available. */
export async function openBrain(): Promise<Brain> {
  return await serverBrain();
}

// ── The server ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The brains' databases are named this, then the process id and a count, so a run's leftovers are named as its. */
const BRAIN_PREFIX = "ob1_schema_brain_";
/** The databases a fresh server has besides the URL's own: the two templates and `postgres`. */
const FRESH_DATABASES = new Set(["template0", "template1", "postgres"]);

type Admin = { client: pg.Client; url: string; open: number };
let admin: Promise<Admin> | null = null;
let made = 0;
/** The server's version, read when the first brain opens, for engineName. */
let serverVersion = "";

const quoteIdent = (s: string): string => `"${s.replaceAll('"', '""')}"`;

function stop(why: string): never {
  console.error(`suite-database.ts: ${why}`);
  process.exit(2);
}

/** The repository's root, from this file's place in db/. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * The command that runs this process's suite on a fresh server of its own, from the repository's root: the suite
 * named as Bun ran it (test-schema.ts, a part, test-replay.ts), so a pasted hint runs what was asked (review pass 3).
 */
function freshServerHint(): string {
  return `from the repository's root: db/with-postgres.sh bun ${relative(ROOT, Bun.main)}`;
}
/** Up to three names, and an ellipsis only when there are more. */
const someOf = (names: string[]): string => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`;

/** The connection that creates and drops the brains, opened once, after the server is found to be a throwaway. */
function adminConnection(): Promise<Admin> {
  admin ??= (async () => {
    const url = databaseUrlIfAny() ?? stop(`the suite runs on the server at DATABASE_URL, which is not set or does not parse (nothing of it is printed). To start one for the run, ${freshServerHint()}`);
    const refusal = resetRefusal(url);
    if (refusal !== null) stop(`DATABASE_URL is not a throwaway server, and this run creates and drops databases and roles there: ${refusal}`);
    const client = new pg.Client({ connectionString: url });
    client.on("error", (e) => stop(`the connection that creates the brains failed: ${e.message}`));
    try {
      await client.connect();
    } catch (e) {
      stop(`the server at DATABASE_URL could not be reached (${(e as Error).message}); nothing of the URL is printed`);
    }
    // The catalog's names and operators only: a search path the URL's options or PGOPTIONS set could put a schema's
    // `<>` or LIKE ahead of pg_catalog's and blind every read below (review pass 4). Its names are qualified too.
    await client.query("SET search_path = pg_catalog");
    const own = (await client.query<{ d: string }>(`SELECT pg_catalog.current_database() AS d`)).rows[0].d;
    const others = (await client.query<{ datname: string }>(`SELECT datname FROM pg_catalog.pg_database ORDER BY datname`)).rows
      .map((r) => r.datname).filter((d) => !FRESH_DATABASES.has(d) && d !== own && !d.startsWith(BRAIN_PREFIX));
    if (others.length) stop(`the server at DATABASE_URL holds other databases (${someOf(others)}): this run creates and drops databases and roles, so it runs only on a fresh server of its own. To start one, ${freshServerHint()}`);
    const relations = (await client.query<{ n: string }>(`
      SELECT c.relname AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY 1 LIMIT 4`)).rows.map((r) => r.n);
    if (relations.length) stop(`the database DATABASE_URL names holds relations of its own (${someOf(relations)}): this run creates and drops databases and roles on its server, so it runs only on a fresh server of its own. To start one, ${freshServerHint()}`);
    const roles = await madeRoles(client);
    if (roles.length) stop(`the server at DATABASE_URL holds roles besides its user (${someOf(roles)}): a brain's, a run's left behind, or a URL whose user is not the server's first, and this run drops every such role at its end, so it runs only on a fresh server of its own, as the superuser it was made with. To start one, ${freshServerHint()}; a server a run of this file left them on is fresh again once each is dropped (DROP ROLE), with every ${BRAIN_PREFIX}* database before it`);
    serverVersion = `PostgreSQL ${(await client.query<{ v: string }>(`SELECT pg_catalog.current_setting('server_version') AS v`)).rows[0].v.split(" ")[0]}`;
    return { client, url, open: 0 };
  })();
  return admin;
}

/** The roles a fresh server does not have: every role but the URL's user and the server's own `pg_` roles. */
const MADE_ROLES = `SELECT rolname AS r FROM pg_catalog.pg_roles WHERE rolname <> CURRENT_USER AND rolname NOT LIKE 'pg\\_%' ORDER BY 1`;
async function madeRoles(client: pg.Client): Promise<string[]> {
  return (await client.query<{ r: string }>(MADE_ROLES)).rows.map((x) => x.r);
}

/** A value as the server's text: PGlite's for text, varchar and bpchar, and for every type it has no parser for. */
const asText = (s: string): string => s;

/**
 * PGlite's parsers, by type oid (the module's header lists them). An array type is added per brain, from the server's
 * catalog when the brain opens, as PGlite reads its array types once when it starts.
 */
function scalarParsers(): Map<number, (text: string) => unknown> {
  const parsers = new Map<number, (text: string) => unknown>();
  const set = (oids: number[], parse: (text: string) => unknown) => { for (const oid of oids) parsers.set(oid, parse); };
  set([25, 1043, 1042], asText);
  set([21, 23, 26, 700, 701], (s) => +s);
  set([20], (s) => { const n = BigInt(s); return n < Number.MIN_SAFE_INTEGER || n > Number.MAX_SAFE_INTEGER ? n : Number(n); });
  set([114, 3802], (s) => JSON.parse(s));
  set([16], (s) => s === "t");
  set([1082, 1114, 1184], (s) => new Date(s));
  set([17], (s) => { const hex = s.slice(2); return Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.substring(i * 2, i * 2 + 2), 16)); });
  return parsers;
}

/**
 * The rows a command touched, as PGlite counts them: those of an INSERT, UPDATE, DELETE, MERGE or COPY, and 0 for any
 * other command, a SELECT's rows and a CREATE TABLE … AS among them (node-postgres reads the count off every tag).
 */
const touched = (r: pg.QueryResult): number => (["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"].includes(r.command) ? (r.rowCount ?? 0) : 0);

/** node-postgres's result as PGlite's Results: its rows, its fields' names and types, and the rows it touched. */
function results(r: pg.QueryResult, affectedRows = touched(r)): Results<never> {
  return {
    rows: r.rows as never[],
    fields: (r.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
    affectedRows,
  };
}

async function serverBrain(): Promise<Brain> {
  const a = await adminConnection();
  const name = `${BRAIN_PREFIX}${process.pid}_${++made}`;
  await a.client.query(`CREATE DATABASE ${quoteIdent(name)}`);
  a.open++;
  const url = new URL(a.url);
  url.pathname = `/${name}`;
  const parsers = scalarParsers();
  const client = new pg.Client({
    connectionString: url.toString(),
    types: { getTypeParser: ((oid: number) => parsers.get(oid) ?? asText) as never },
  });
  client.on("error", (e) => stop(`brain ${name}'s connection failed: ${e.message}`));
  try {
    await client.connect();
  } catch (e) {
    stop(`brain ${name} could not be reached (${(e as Error).message}); nothing of the URL is printed`);
  }
  const arrays = await client.query<{ oid: number; typarray: number }>(`
    SELECT b.oid::int AS oid, b.typarray::int AS typarray
    FROM pg_catalog.pg_type a JOIN pg_catalog.pg_type b ON b.oid = a.typelem
    WHERE a.typcategory = 'A'
    GROUP BY b.oid, b.typarray`);
  for (const { oid, typarray } of arrays.rows) {
    parsers.set(typarray, (s) => parseArray(s, (e) => (parsers.get(oid) ?? asText)(e)));
  }

  let closed = false;
  // One thing at a time on the brain's connection, as PGlite runs its queries (review pass 4): its two locks, one a
  // transaction holds for its whole callback and every query outside one takes too, and one each statement takes,
  // inside a transaction or not. Two queries a section starts together (Promise.all) run one after the other, where
  // node-postgres would queue them on the connection itself, a use it warns pg@9 removes. And a query outside an open
  // transaction waits for it to end, as on PGlite, rather than running inside it.
  const lock = () => {
    let turn: Promise<unknown> = Promise.resolve();
    return <T>(work: () => Promise<T>): Promise<T> => {
      const run = turn.then(work, work);
      turn = run.catch(() => undefined);
      return run;
    };
  };
  const inTransaction = lock(), perStatement = lock();
  // The extended protocol always, as PGlite's query takes: the server parses the text as one statement before it runs
  // anything, and refuses several. Without `queryMode` node-postgres sends a query with no parameters as a simple
  // query, which runs and commits each statement in it (review pass 2). @types/pg 8.23.1 does not declare the key.
  const query = (sql: string, params?: unknown[]) => perStatement(async () =>
    results(await client.query({ text: sql, values: params ?? [], queryMode: "extended" } as pg.QueryConfig)));
  const exec = (sql: string) => perStatement(async () => {
    // One statement's result comes back alone, several as a list; PGlite's exec answers a list either way, each
    // result's count the running total of the rows touched so far in the call.
    const r = (await client.query(sql)) as pg.QueryResult | pg.QueryResult[];
    let total = 0;
    return (Array.isArray(r) ? r : [r]).map((x) => results(x, (total += touched(x))));
  });
  const command = (sql: string) => perStatement(() => client.query(sql));
  const brain = {
    query: (sql: string, params?: unknown[]) => inTransaction(() => query(sql, params)),
    exec: (sql: string) => inTransaction(() => exec(sql)),
    transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      // PGlite's: BEGIN, the callback, then COMMIT unless the callback rolled back, and ROLLBACK when it throws.
      return inTransaction(async () => {
        await command("BEGIN");
        let ended = false;
        const open = () => { if (ended) throw new Error("Transaction is closed"); };
        const tx = {
          query: async (sql: string, params?: unknown[]) => (open(), await query(sql, params)),
          exec: async (sql: string) => (open(), await exec(sql)),
          rollback: async () => { open(); await command("ROLLBACK"); ended = true; },
          get closed() { return ended; },
        } as unknown as Transaction;
        try {
          const out = await callback(tx);
          if (!ended) { ended = true; await command("COMMIT"); }
          return out;
        } catch (e) {
          if (!ended) { ended = true; await command("ROLLBACK"); }
          throw e;
        }
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.end();
      await a.client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      if (--a.open === 0) {
        // Every role the run made: every brain's database is gone, and with it their grants. Then none may be left.
        // Each is named in the log, so a role someone else made on the server mid-run, which this drops with the
        // run's own, is not dropped unsaid (review pass 4); two runs at once on one server are not supported.
        const roles = await madeRoles(a.client);
        if (roles.length) console.log(`  (the run's roles dropped: ${roles.join(", ")})`);
        for (const role of roles) {
          try {
            await a.client.query(`DROP ROLE IF EXISTS ${quoteIdent(role)}`);
          } catch (e) {
            stop(`the run's role ${role} could not be dropped at its end (${(e as Error).message}): the next run on this server would be refused`);
          }
        }
        const left = await madeRoles(a.client);
        if (left.length) stop(`the run's roles are not all gone at its end (${left.join(", ")}): the next run on this server would be refused`);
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
