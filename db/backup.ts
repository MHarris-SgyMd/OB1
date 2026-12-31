#!/usr/bin/env bun
/**
 * backup.ts — the brain's thoughts and its entity graph as JSON files, one per
 * table, read from one snapshot (SMD-3318).
 *
 *   bun db/backup.ts --url postgres://… --out /srv/brain-backups   # <out>/<table>-YYYY-MM-DD.json
 *   bun db/backup.ts --url …                                       # ./backup, under the working directory
 *   bun db/backup.ts --url … --out … --statement-timeout 600       # a longer per-statement bound; 0 for none
 *
 * This is the `db/` home for what `recipes/brain-backup/backup-brain.mjs` did
 * through the SQL shim (SMD-2144), retired with SMD-3216. The files
 * keep that recipe's shape — a JSON array of rows per table, named
 * `<table>-<UTC date>.json` — and its tables:
 *
 *   thoughts, ob1_entities, thought_entities, ob1_entity_edges   always (migrations 001 and 016)
 *   entities, edges                                               when present (schemas/entity-extraction)
 *   ingestion_jobs, ingestion_items                               when present (the retired smart-ingest schema's, in public)
 *   thought_upstreams                                             when present (migration 190), filtered (below)
 *
 * A core table missing is a brain not migrated, and the run fails (exit 1). A
 * companion is exported only when a table of its name is there with the key
 * its schema gives it; anything else of that name — a view, a sequence,
 * another tool's table — is named and passed over. The smart-ingest plugin's
 * tables (schema plugin_smart_ingest) are a plugin's, not exported. The recipe
 * read `entities` and `edges` in place of `ob1_entities` and
 * `ob1_entity_edges`, which it did not know; it skipped any table that was not
 * there.
 *
 * ── What a run guarantees ───────────────────────────────────────────────────
 * The database the URL names. The run refuses (exit 2) when the connection
 * reached another — PGDATABASE beats the URL's database in Bun's client — and
 * its first line names the database it reads.
 *
 * One snapshot. Every table is read in one REPEATABLE READ, READ ONLY
 * transaction, so the files agree with each other — a mention never names a
 * thought the thoughts file lacks — and a run never writes. Its first
 * statement takes ACCESS SHARE on every table it will read, before the
 * snapshot, as pg_dump does: a TRUNCATE, DROP or rename waits for the run
 * rather than landing under it (and a run waits, to its statement bound, for
 * one already holding a table). A role with SELECT on the tables is enough
 * (and on thought_forgotten and thought_sources, which thought_upstreams'
 * filter reads).
 * The snapshot holds back vacuum's horizon for the run's length, as pg_dump's
 * does.
 *
 * Postgres's own JSON. Each row is `to_jsonb(row)`, written as Postgres
 * renders it: timestamps keep their microseconds and offset, numerics are JSON
 * numbers with their digits, a vector is its text form — what
 * `jsonb_populate_record(NULL::<table>, row)` reads back into the same values
 * (db/test-live.ts [50] holds the round trip). The recipe's rows went through
 * JavaScript, which cut timestamps to milliseconds and wrote numerics as
 * strings.
 *
 * Every row once. Pages (100 rows for thoughts, 1,000 for the others) follow
 * the table's primary key (keyset, not OFFSET), and each table's rows written
 * are compared with its count(*) in the same snapshot; a difference fails the
 * run.
 *
 * Nothing in place until the reads are done. Each table is written to a file
 * of this run's own (`<file>.<run id>.tmp`, the id the pid and a random part,
 * created new: an existing path there, a symlink included, fails the run
 * rather than being written through), and renamed into place only once every
 * table is written and counted. A run that fails before that point renames
 * nothing and removes its own files, so an earlier backup of the same date
 * stands; it exits 1 with the reason (the table it was reading, when it was
 * reading one). The directory is made, when absent, only once the tables are
 * locked, and is left made. A rename that fails after that point is said,
 * naming the files already replaced; the rest of the run's files are removed.
 * SIGINT, SIGTERM and SIGHUP remove them too (exit 130, 143, 129); a run
 * killed outright (SIGKILL, the OOM killer) leaves them, each a whole table, to
 * be removed by hand. A signal that lands after the renames exits with its
 * code over a backup in place. A companion an earlier run wrote the same date
 * and this one did not (since dropped) keeps its file, which the run names.
 *
 * A thought's upstream entries (SMD-3895 PR 3), less every import entry naming a
 * source a forget recorded that no source row holds again (191's
 * ob1_upstream_forgotten_ref; the maintainer, 2026-12-30): a forgotten
 * source's identity survives in plain text on other thoughts' entries
 * (SMD-5766), and the backup does not carry it further. The filter is in the
 * page query and in the count, and the run says how many rows it left out. A
 * brain with the table and without 191 has no filter, so the table is passed
 * over, named. The filter runs as the caller, so the run's role needs SELECT
 * on thought_forgotten and thought_sources too, which the lock takes with the
 * rest; a role short of any of the three fails the run before it locks or
 * writes anything, naming the whole GRANT (the maintainer, 2026-12-31: a
 * backup without the table is not whole). Not left out: an entry whose ref differs from the
 * forgotten source's in letter case (another identity, as 053 keys it), an
 * entry of another kind naming it (a url, a thought entry naming a forgotten
 * thought's id: the maintainer, 2026-12-31), and a source whose thought was
 * deleted before its forget (139's ledger keeps no source for it). An entry's
 * `verified` status in the file is the brain's reading when the backup ran,
 * no proof of anything: there is no restore, and a load of the file writes
 * whatever status it holds.
 *
 * Loading the files back into a brain is not a restore: the rows pass through
 * its triggers, so each thought gets a new capture event dated at the load and
 * loses its actor marks, and what the export leaves out (thought_chunks, the
 * lineage rows, the audit log, the companions' sequences) is not there.
 * pg_dump brings a brain back.
 *
 * ── What it is not ──────────────────────────────────────────────────────────
 * Not the whole brain: thought_audit, the sources, facets, claims, relations,
 * the plugins' schemas and the rest are not here. `pg_dump` is the whole-brain
 * backup (recipes/brain-backup/README.md says how).
 *
 * statement_timeout is 60 s a statement by default (--statement-timeout; the
 * recipe's FETCH_TIMEOUT_MS was its per-page bound): a page past it fails the
 * run, and the server cancels the query. The count(*)s run unbounded — on a
 * large brain a count is longer than a page — and the bound the session had is
 * put back after each. client_connection_check_interval (10 s, set where the
 * server's platform has it) has the server cancel a statement whose client has
 * gone, so a stopped run's statement does not hold its snapshot to the end.
 *
 * ── Size and time ───────────────────────────────────────────────────────────
 * A page of thoughts is 100 rows, of the other tables 1,000, each written with
 * one write; the run holds about three times a page's JSON (a thoughts page of
 * 1 MB rows: about 300 MB). Thoughts are read in key order, at random through
 * the heap: measured on a scratch brain at about 6.5 minutes and 18 GB of
 * files a million thoughts with their graph, so hours at 100 million and days
 * at a billion, the locks and the snapshot held throughout. A large brain's
 * backup is pg_dump.
 *
 * Not during an upgrade. A migration that alters a table the run reads
 * (thoughts, most often) asks for ACCESS EXCLUSIVE, waits behind the run's
 * lock, and every read and write of that table waits behind it until the
 * migrator's 10 s lock timeout, when the upgrade fails (exit 1; run it again
 * once the backup is done). pg_dump does the same. One run at a time in a
 * process: the pending files and RUN_ID are the module's.
 */

import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type { SQL } from "bun";
import { commandLine, consoleWriter, type Writer } from "./cli.ts";
import { closeThenExit, databaseUrl, errorReason, openSql, reachedDatabaseRefusal } from "./connect.ts";

/** A table the backup writes, its primary key in order (the keyset's columns), its page, and whether a brain may lack it. */
export interface BackupTable {
  readonly name: string;
  readonly key: readonly string[];
  /** Rows per page; PAGE_SIZE when not given. Thoughts are large: a page is held in memory whole. */
  readonly pageSize?: number;
  readonly optional?: true;
  /** Rows left out: a predicate over `r`, the row, in both the page query and the count. This file's constants, never input. */
  readonly where?: string;
  /** A function the filter calls (its regprocedure): a brain without it has the table passed over, named. */
  readonly needs?: string;
  /** Why rows are left out, as the run says it. */
  readonly leftOutWhy?: string;
  /** The other tables the filter reads: locked with the table, and a role that cannot read one fails the run at once, naming the grant. */
  readonly filterReads?: readonly string[];
}

/** The tables, in the order they are read and summarised. */
export const BACKUP_TABLES: readonly BackupTable[] = [
  { name: "thoughts", key: ["id"], pageSize: 100 },
  { name: "ob1_entities", key: ["id"] },
  { name: "thought_entities", key: ["thought_id", "entity_id"] },
  { name: "ob1_entity_edges", key: ["thought_id", "from_entity_id", "to_entity_id", "relation"] },
  { name: "entities", key: ["id"], optional: true },
  { name: "edges", key: ["id"], optional: true },
  { name: "ingestion_jobs", key: ["id"], optional: true },
  { name: "ingestion_items", key: ["id"], optional: true },
  {
    name: "thought_upstreams", key: ["id"], optional: true,
    where: "NOT (r.kind = 'import' AND ob1_upstream_forgotten_ref(r.ref))", needs: "ob1_upstream_forgotten_ref(text)",
    leftOutWhy: "import entries naming a forgotten source", filterReads: ["thought_forgotten", "thought_sources"],
  },
];

/** Rows per page. */
const PAGE_SIZE = 1000;

/** The per-statement bound by default, in seconds. */
const STATEMENT_TIMEOUT_S = 60;

export interface BackupOptions {
  /**
   * A client on the brain, of one connection (the CLI's): the run's session setting
   * (client_connection_check_interval) and its checks go on it before the transaction, and stay on it after.
   */
  sql: SQL;
  /** The directory the files go to; made if absent. */
  out: string;
  /** The URL the client was opened on: the run refuses when the connection reached another database. */
  url?: string;
  /** The UTC date in the file names; today's by default. */
  date?: string;
  /** Rows per page for every table, over each table's own (the live suite pages small to cross a page). */
  pageSize?: number;
  writer?: Writer;
  /** Awaited after each table is written and counted, inside the snapshot, with the run's transaction: the live suite's door to act between tables ([50]). */
  afterTable?: (t: TableResult, tx: SQL) => Promise<void>;
}

/** One table's outcome: written (rows, bytes, the page queries it took), or a companion not exported and why. */
export interface TableResult {
  table: string;
  rows: number;
  bytes: number;
  pages: number;
  file: string;
  /** A companion passed over: "absent", or what stands under its name instead. */
  skipped?: string;
  /** Rows the table's filter left out (thought_upstreams'), counted in the same snapshot. */
  leftOut?: number;
}

/**
 * Why a companion `t` is not exported, or null when it is: absent, or a
 * relation of its name that is not a table with exactly `t.key` as its
 * primary key. Resolved as the page query's unqualified name is.
 */
async function companionProblem(tx: SQL, t: BackupTable): Promise<string | null> {
  const [row] = (await tx.unsafe(
    `SELECT c.relkind::text AS kind, n.nspname AS schema,
            (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM pg_index i
               CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
              WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass($1)`, [t.name])) as { kind: string; schema: string; pk: string[] | null }[];
  if (!row) return "absent";
  const kinds: Record<string, string> = { v: "a view", m: "a materialized view", S: "a sequence", i: "an index", f: "a foreign table", c: "a composite type" };
  if (row.kind !== "r" && row.kind !== "p") return `${kinds[row.kind] ?? `a relation of kind ${row.kind}`} (${row.schema}.${t.name})`;
  if ((row.pk ?? []).join(",") !== t.key.join(",")) return `a table of another shape (${row.schema}.${t.name}, primary key ${row.pk ? `(${row.pk.join(", ")})` : "none"}, not (${t.key.join(", ")}))`;
  if (t.needs !== undefined) {
    const [{ fn }] = (await tx.unsafe("SELECT to_regprocedure($1) IS NOT NULL AS fn", [t.needs])) as { fn: boolean }[];
    if (!fn) return `${NO_FILTER}${t.needs}`;
  }
  return null;
}

/** A table passed over because its filter's function is missing: the reason starts so, then names the function. */
const NO_FILTER = "no filter: ";
/** A passed-over table's reason as the run says it. */
const passedOver = (problem: string) => problem.startsWith(NO_FILTER)
  ? `not exported — its filter needs ${problem.slice(NO_FILTER.length)}, which this brain lacks (migration 191 adds it)`
  : `not exported — ${problem} stands under the name`;

/** This run's part of its files' names: the pid alone repeats (pid 1 in every container), so a random part beside it. */
export const RUN_ID = `${process.pid}.${randomBytes(4).toString("hex")}`;

/** The client_connection_check_interval a run sets on its session first, where the server's platform has it. */
const CONNECTION_CHECK = "10s";

/** This process's files not yet renamed into place: removed on a failed run and on SIGINT, SIGTERM and SIGHUP. */
export const pendingFiles = new Set<string>();

/** Remove every pending file; what cannot be removed is left. */
function removePending(): void {
  for (const f of pendingFiles) {
    try { unlinkSync(f); } catch { /* gone already */ }
    pendingFiles.delete(f);
  }
}

/** SIGINT, SIGTERM and SIGHUP remove this process's pending files, then exit 130, 143 and 129. */
export function installSignalCleanup(): void {
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.on(sig, () => {
      removePending();
      process.exit(code);
    });
  }
}

/** `n` bytes for people. */
function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * The page query for `t`: the next `limit` rows after the key `$1…$n` (none on
 * the first page), each as Postgres's JSON text beside its key columns as text.
 * The names are this file's constants, never input.
 */
function pageQuery(t: BackupTable, first: boolean): string {
  const cols = t.key.map((c) => `r.${c}`).join(", ");
  const keys = t.key.map((c, i) => `r.${c}::text AS k${i}`).join(", ");
  const conds = [...(first ? [] : [`(${cols}) > (${t.key.map((_, i) => `$${i + 1}`).join(", ")})`]), ...(t.where ? [`(${t.where})`] : [])];
  const limit = `$${first ? 1 : t.key.length + 1}`;
  return `SELECT to_jsonb(r)::text AS j, ${keys} FROM ${t.name} r${conds.length ? ` WHERE ${conds.join(" AND ")}` : ""} ORDER BY ${cols} LIMIT ${limit}`;
}

/** Write table `t` to `path`, created new, page by page; returns the rows and the page queries. Throws with the file left to the caller. */
async function writeTable(tx: SQL, t: BackupTable, path: string, pageSize: number): Promise<{ rows: number; pages: number }> {
  // "wx": O_CREAT|O_EXCL — never an existing file's mode, never through a symlink.
  const fd = openSync(path, "wx", 0o600);
  pendingFiles.add(path);
  let rows = 0, pages = 0;
  try {
    writeSync(fd, "[");
    let after: string[] | null = null;
    for (;;) {
      const page = (await tx.unsafe(pageQuery(t, after === null), after === null ? [pageSize] : [...after, pageSize])) as Record<string, string>[];
      pages++;
      if (page.length > 0) {
        writeSync(fd, `${rows === 0 ? "\n" : ",\n"}${page.map((r) => r.j).join(",\n")}`);
        rows += page.length;
      }
      if (page.length < pageSize) break;
      const last = page[page.length - 1];
      after = t.key.map((_, i) => last[`k${i}`]);
    }
    writeSync(fd, rows === 0 ? "]\n" : "\n]\n");
  } finally {
    closeSync(fd);
  }
  return { rows, pages };
}

/**
 * The backup: every table of BACKUP_TABLES the brain has, from one snapshot,
 * written and counted, then renamed into place. Returns the exit code: 0
 * written, 1 not (or not all renamed: said), 2 the connection reached another
 * database than `url` names.
 */
export async function run(opts: BackupOptions): Promise<number> {
  const w = opts.writer ?? consoleWriter;
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const out = resolve(opts.out);
  const results: TableResult[] = [];
  try {
    // A server whose platform cannot watch the socket refuses the setting (and would refuse it in a startup packet,
    // the connection with it): set here, best effort, before the snapshot. The one connection a CLI run holds keeps it.
    await opts.sql.unsafe(`SET client_connection_check_interval = '${CONNECTION_CHECK}'`).catch(() => {});
    // Before the transaction, so that its first statement can lock: the database reached, and which companions are
    // tables to export.
    const [{ db }] = (await opts.sql.unsafe("SELECT pg_catalog.current_database() AS db")) as { db: string }[];
    if (opts.url !== undefined) {
      const refusal = await reachedDatabaseRefusal(opts.sql, opts.url);
      if (refusal !== null) throw Object.assign(new Error(refusal), { refused: true });
    }
    const found = new Map<string, string | null>();
    for (const t of BACKUP_TABLES) if (t.optional) found.set(t.name, await companionProblem(opts.sql, t));
    // A filtered table the brain has whose tables the role cannot all read fails the run here, before any lock or file,
    // naming the whole grant, the role quoted so the line runs as printed (the maintainer, 2026-12-31: a backup without
    // the table is not whole, and the lock's refusal names one table a run). The lock below takes its filter's tables
    // too; a grant revoked between this check and the lock is the lock's refusal, naming one table.
    for (const t of BACKUP_TABLES) {
      if (!t.filterReads || found.get(t.name) !== null) continue;
      const all = [t.name, ...t.filterReads];
      const [{ who, unread }] = (await opts.sql.unsafe(
        `SELECT quote_ident(current_user) AS who, ARRAY(SELECT x FROM unnest($1::text[]) x WHERE NOT has_table_privilege(x, 'SELECT')) AS unread`, [all])) as { who: string; unread: string[] }[];
      if (unread.length) throw new Error(`${t.name}: the role ${who} cannot read ${unread.join(", ")}, which exporting it needs — GRANT SELECT ON ${all.join(", ")} TO ${who}; a backup without the table is not whole`);
    }
    const exported = BACKUP_TABLES.filter((t) => !t.optional || found.get(t.name) === null);
    const toLock = [...exported.map((t) => t.name), ...exported.flatMap((t) => t.filterReads ?? [])];
    await opts.sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (txn) => {
      const tx = txn as unknown as SQL;
      // pg_dump's lock: ACCESS SHARE on every table to export, taken before the snapshot (a REPEATABLE READ
      // transaction's snapshot is its first query's; LOCK is none), so no TRUNCATE, DROP, rename or other change of
      // shape lands between the snapshot and a table's read. A missing core table fails here (42P01).
      try {
        await tx.unsafe(`LOCK TABLE ${toLock.join(", ")} IN ACCESS SHARE MODE`);
      } catch (e) {
        throw new Error(`locking ${toLock.join(", ")}: ${errorReason(e)}`);
      }
      mkdirSync(out, { recursive: true, mode: 0o700 });
      // The bound the session carries (the CLI's --statement-timeout), put back after each unbounded count.
      const [{ bound }] = (await tx.unsafe("SELECT pg_catalog.current_setting('statement_timeout') AS bound")) as { bound: string }[];
      w.out(`Brain backup — ${date}, database ${db}, to ${out}`);
      for (const t of BACKUP_TABLES) {
        const file = join(out, `${t.name}-${date}.json`);
        try {
          if (t.optional) {
            // Locked as found, or absent then and passed over now: read again under the lock, in the snapshot.
            const problem = found.get(t.name) === null ? await companionProblem(tx, t) : found.get(t.name)!;
            if (problem !== null) {
              results.push({ table: t.name, rows: 0, bytes: 0, pages: 0, file, skipped: problem });
              w.out(`  ${t.name}: ${problem === "absent" ? "not on this brain" : passedOver(problem)}`);
              continue;
            }
          }
          const tmp = `${file}.${RUN_ID}.tmp`;
          const { rows, pages } = await writeTable(tx, t, tmp, opts.pageSize ?? t.pageSize ?? PAGE_SIZE);
          // The count reads the whole table: unbounded, then the session's bound back.
          await tx.unsafe("SET LOCAL statement_timeout = 0");
          // A filtered table counts the rows it keeps and those it leaves out, by the same predicate, read once a row.
          const [{ n, left }] = (await tx.unsafe(t.where
            ? `SELECT count(*) FILTER (WHERE k)::bigint::text AS n, count(*) FILTER (WHERE NOT k)::bigint::text AS left FROM (SELECT (${t.where}) AS k FROM ${t.name} r) q`
            : `SELECT count(*)::bigint::text AS n, NULL AS left FROM ${t.name}`)) as { n: string; left: string | null }[];
          await tx.unsafe("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [bound]);
          if (String(rows) !== n) throw new Error(`wrote ${rows} row(s) of ${n} — the pages missed or repeated rows`);
          const result: TableResult = { table: t.name, rows, bytes: statSync(tmp).size, pages, file, ...(left !== null ? { leftOut: Number(left) } : {}) };
          results.push(result);
          w.out(`  ${t.name}: ${rows} row(s)${result.leftOut ? `, ${result.leftOut} left out (${t.leftOutWhy})` : ""}`);
          await opts.afterTable?.(result, tx);
        } catch (e) {
          throw new Error(`${t.name}: ${errorReason(e)}`);
        }
      }
    });
  } catch (e) {
    removePending();
    if ((e as { refused?: boolean }).refused) {
      w.err(`backup refused — ${(e as Error).message}.`);
      return 2;
    }
    w.err(`backup FAILED — ${errorReason(e)}. No file was renamed into place, and this run's own files are removed.`);
    return 1;
  }
  const written = results.filter((r) => r.skipped === undefined);
  const replaced: string[] = [];
  for (const r of written) {
    const tmp = `${r.file}.${RUN_ID}.tmp`;
    try {
      renameSync(tmp, r.file);
      pendingFiles.delete(tmp);
      replaced.push(r.file);
    } catch (e) {
      removePending();
      w.err(`backup FAILED renaming ${r.file} into place: ${errorReason(e)}. ${replaced.length === 0 ? "No file was replaced" : `Already replaced: ${replaced.join(", ")}`}; this run's other files are removed.`);
      return 1;
    }
  }
  const width = Math.max(...results.map((r) => r.table.length), 5) + 2;
  w.out("");
  w.out(`${"Table".padEnd(width)}${"Rows".padStart(10)}${"Size".padStart(11)}`);
  for (const r of written) w.out(`${r.table.padEnd(width)}${String(r.rows).padStart(10)}${humanSize(r.bytes).padStart(11)}`);
  w.out(`${"Total".padEnd(width)}${String(written.reduce((s, r) => s + r.rows, 0)).padStart(10)}${humanSize(written.reduce((s, r) => s + r.bytes, 0)).padStart(11)}`);
  const absent = results.filter((r) => r.skipped === "absent").map((r) => r.table);
  const passed = results.filter((r) => r.skipped !== undefined && r.skipped !== "absent" && !r.skipped.startsWith(NO_FILTER)).map((r) => r.table);
  const unfiltered = results.filter((r) => r.skipped?.startsWith(NO_FILTER)).map((r) => r.table);
  w.out(`Done: ${written.length} table(s) from one snapshot, in ${out}.${absent.length ? ` Not on this brain: ${absent.join(", ")}.` : ""}${passed.length ? ` Passed over, another relation under the name: ${passed.join(", ")}.` : ""}${unfiltered.length ? ` Passed over, no filter on this brain: ${unfiltered.join(", ")}.` : ""}`);
  // A companion this run did not write, whose file of this date an earlier run did: not this snapshot's, and not
  // removed (it is the earlier run's backup), but said.
  const stale = results.filter((r) => r.skipped !== undefined && existsSync(r.file)).map((r) => r.file);
  if (stale.length) w.out(`An earlier run's file of this date stands beside these, from another snapshot: ${stale.join(", ")}.`);
  return 0;
}

// ── CLI ───────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const cli = commandLine(
    "backup.ts",
    { url: "one", out: "one", "statement-timeout": "one" },
    { hints: { url: "<postgres://…>", out: "<directory> (./backup, under the working directory)", "statement-timeout": `<seconds> (${STATEMENT_TIMEOUT_S}; 0: none)` } },
  );
  const url = databaseUrl(cli.value("url"));
  const timeout = cli.int("statement-timeout", { absent: STATEMENT_TIMEOUT_S, min: 0, max: 2147483 });
  const out = cli.value("out") ?? "backup";
  // A stop mid-run takes this run's unfinished files with it.
  installSignalCleanup();
  const sql = openSql(url, { max: 1, session: { statement_timeout: `${timeout}s` } });
  await closeThenExit(sql, async () => {
    return run({ sql, out, url });
  });
}
