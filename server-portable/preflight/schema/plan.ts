/**
 * preflight/schema/plan.ts — the function signatures, transaction isolation, the filtered search, the planner's
 * memory, the walk, the chunk context column and the thought indexes (SMD-4720): rows of preflight's
 * direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over one connection
 * inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet reported warns
 * with the error, and each later one is skipped as not reached.
 */

import { REAPPLY_COMMAND, plan039, walkRemedy } from "../../../db/plan-config.mjs";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";
import { APPLY_046, APPLY_060, APPLY_073 } from "./shared.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["search signatures", "edit signature", "delete signature", "transaction isolation", "filtered search", "vector index memory", "filter bitmap memory", "candidate scan", "walk index", "chunk context", "trigram index", "thought indexes"];

/** Migration 014's exposure and remedy, once for the checks below. */
const EXPOSURE =
  "a filtered match_thoughts call — direct SQL or a community integration's metadata filter; the server's own search_thoughts sends no filter — silently returns fewer rows than match";

const APPLY_014 = "Apply the migrations through db/migrations/014_filtered_match_thoughts.sql.";

/**
 * 189 last defines search_thoughts_current's 8-argument body, on 077's (SMD-5728 PR 2): a remedy that applies 075 or 077
 * by hand puts a body back that ranks an ended fact as a current one. It needs 179's window columns and refuses without
 * them, so a brain from before 179 stops at 077 and gets it from the migrator.
 */
export const THEN_189 = " Then, where thoughts has valid_until (migration 179), db/migrations/189_ended_facts_rank_lower.sql, which last defines search_thoughts_current's 8-argument body.";

/**
 * 020 gave match_thoughts and search_thoughts_hybrid the forms the servers
 * call; 027 last defines search_thoughts_hybrid (the relative floor) and 074
 * match_thoughts (041's body — 039's half-precision walk over 038's gate, run
 * with jit off and its two planner paths pinned — with min_trust beside it,
 * under a seventh argument; SMD-1724). A remedy
 * that applied 020 alone would leave 020's hybrid body over 027's — the
 * stale-body state the ledger then cannot see — and, since 074, 020's
 * 6-argument match_thoughts beside 074's, every 6-argument call ambiguous; so
 * the signature remedies name all three, in order.
 */
const APPLY_020 = "Apply db/migrations/020_match_thoughts_recency.sql, then 027_search_thoughts_relative_floor.sql, 074_min_trust.sql, 075_min_trust_hybrid.sql and 077_references_settled.sql (075 and 074 the last definers of search_thoughts_hybrid and match_thoughts, 027's body the hybrid's)." + THEN_189;

const APPLY_074 = "Apply db/migrations/074_min_trust.sql.";

/**
 * The indexes on thoughts a read is planned around, by the migration that
 * builds each (SMD-3146): the definition pg_get_indexdef prints after the
 * index's name and table (UNIQUE kept: a unique index refuses writes another
 * takes, and the fingerprint's refuses a second row of one text), the
 * statement's tail that builds it, what reads slower without it, and — for a
 * migration that brings more than the index — the object of its schema the
 * reads are, so a brain whose ledger records the migration over a schema
 * without it is sent to the re-apply, never handed a CREATE that
 * names a column or function that is not there. The HNSW pair has the walk
 * index row and the trigram index its own; ob1_fp_backfill_idx serves only
 * 023's backfill.
 */
const THOUGHT_INDEXES: { name: string; migration: string; body: string; build: string; without: string; unique?: true; needs?: "fingerprint" | "derived_from" | "supersedes" | "ticket_head" | "trust_rank" }[] = [
  { name: "thoughts_created_at_idx", migration: "001", body: "USING btree (created_at DESC)", build: "(created_at DESC)", without: "list_thoughts' newest-first page can read and sort every thought" },
  { name: "thoughts_metadata_idx", migration: "001", body: "USING gin (metadata)", build: "USING gin (metadata)", without: "list_thoughts' filters and match_thoughts' narrow-filter branch (014) can scan every thought" },
  { name: "idx_thoughts_fingerprint", migration: "003", body: "UNIQUE USING btree (content_fingerprint) WHERE (content_fingerprint IS NOT NULL)", build: "(content_fingerprint) WHERE content_fingerprint IS NOT NULL", unique: true, without: "each capture's lookup of its own text scans every thought", needs: "fingerprint" },
  { name: "idx_thoughts_derived_from", migration: "025", body: "USING gin (derived_from)", build: "USING gin (derived_from)", without: "find_derivatives scans every thought", needs: "derived_from" },
  { name: "idx_thoughts_supersedes", migration: "025", body: "USING btree (supersedes) WHERE (supersedes IS NOT NULL)", build: "(supersedes) WHERE supersedes IS NOT NULL", without: "every search's superseded-by label and the node projection's triggers scan every thought", needs: "supersedes" },
  { name: "thoughts_issue_key_idx", migration: "068", body: "USING btree (((md5((metadata ->> 'issue'::text)))::uuid)) WHERE (metadata ? 'issue'::text)", build: "((md5(metadata->>'issue')::uuid)) WHERE metadata ? 'issue'", without: "ticket_status_inputs (each search whose hits name a ticket) and the node projection's triggers (each write of a ticket's row) read every ticket's rows, not the one ticket's", needs: "ticket_head" },
  { name: "thoughts_trust_rank_idx", migration: "074", body: "USING btree (ob1_trust_rank((metadata ->> 'trust'::text)))", build: "(ob1_trust_rank(metadata->>'trust'))", without: "match_thoughts' min_trust can scan every thought for its rank", needs: "trust_rank" },
  { name: "thoughts_vectorless_idx", migration: "100", body: "USING btree (id) WHERE (embedding IS NULL)", build: "(id) WHERE embedding IS NULL", without: "the vector mender's page (every tick, on each server) and brain_info's vectorless count can scan every thought" },
];

/** What each `needs` names, in a remedy. */
const NEEDS_WHAT = { fingerprint: "thoughts.content_fingerprint", derived_from: "thoughts.derived_from", supersedes: "thoughts.supersedes", ticket_head: "ob1_ticket_head", trust_rank: "ob1_trust_rank(text)" } as const;

/** Indexes on thoughts another row judges: the walk index row's two, the trigram index row's one. */
const OTHER_ROWS_INDEXES = ["thoughts_embedding_idx", "thoughts_embedding_halfvec_idx", "idx_thoughts_content_trgm"];

/** An index definition after its name and table — `UNIQUE ` kept in front; schema-qualified names (an off-path public) read as bare. */
const indexBody = (def: string): string => def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, "$1").replace(/\bpublic\./g, "");

/**
 * The sessions reindexing, altering or dropping each relation in this
 * database: a lock on it only those take (SHARE UPDATE EXCLUSIVE or ACCESS
 * EXCLUSIVE on an index; a reader takes ACCESS SHARE, a writer ROW
 * EXCLUSIVE) — each with the pids it waits on. Read once, joined by oid.
 * `table_runs`: the sessions running an index build or reindex while they
 * hold thoughts (a progress row whose pid holds or awaits SHARE UPDATE
 * EXCLUSIVE — a CONCURRENTLY one's — or SHARE — a plain CREATE INDEX's — on
 * the table; autovacuum's has no such row), which a REINDEX of any index on
 * thoughts would queue behind. A fresh CREATE INDEX CONCURRENTLY locks the
 * table, not its index, and the progress view shows a role without
 * pg_read_all_stats another backend's pid but not its target, so this is how
 * every role sees a build. A VACUUM or ANALYZE has no progress row here: a
 * REINDEX queues behind one unsaid. Catalog lookups by name only: the trigram index row
 * reads this too, and to_regclass('public.…') raises without USAGE on public.
 */
const BUSY_CTE = `WITH here AS (SELECT oid FROM pg_database WHERE datname = current_database()),
  thoughts_rel AS (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'thoughts'),
  running AS (
    SELECT relation AS rel, pid FROM pg_locks WHERE database = (SELECT oid FROM here) AND relation IS NOT NULL
       AND mode IN ('ShareUpdateExclusiveLock', 'AccessExclusiveLock') AND pid <> pg_backend_pid()),
  busy AS (SELECT rel, json_agg(json_build_object('pid', pid, 'by', pg_blocking_pids(pid)) ORDER BY pid) AS runs FROM running GROUP BY rel),
  table_runs AS (SELECT json_agg(json_build_object('pid', p.pid, 'by', pg_blocking_pids(p.pid)) ORDER BY p.pid) AS runs
                   FROM pg_stat_progress_create_index p
                  WHERE p.datid = (SELECT oid FROM here)
                    AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = p.pid AND l.relation = (SELECT oid FROM thoughts_rel) AND l.mode IN ('ShareUpdateExclusiveLock', 'ShareLock')))`;

/**
 * An INVALID index on thoughts with no operation of its own is held by
 * table_runs (a REINDEX of it would queue behind them): `runs` takes those,
 * and `on_table` says so — never for a valid index, or one on another table.
 */
const RUNS_COLUMNS = `COALESCE(b.runs, CASE WHEN i.indrelid = (SELECT oid FROM thoughts_rel) AND NOT i.indisvalid THEN (SELECT runs FROM table_runs) END) AS runs,
       b.runs IS NULL AND i.indrelid = (SELECT oid FROM thoughts_rel) AND NOT i.indisvalid AND (SELECT runs FROM table_runs) IS NOT NULL AS on_table`;

/** The duplicate fingerprints' remedy: the tool that lists them, and what to do. */
const RESOLVE_TWICE = "`cd db && bun reembed.ts --url … --status` lists up to ten groups a run, by id; keep one row of each and delete_thought the rest (its text stays in the audit row)";

// 075 also re-creates search_thoughts_current's 8-argument form; 077 defines
// its body again (SMD-2271) and 189 last (SMD-5728), so a hand apply of 075 is
// followed by both.
const APPLY_075 = "Apply db/migrations/075_min_trust_hybrid.sql, then 077_references_settled.sql." + THEN_189;

const APPLY_042 = "Apply db/migrations/042_thought_citations.sql.";

/** One overload of a core function as pg_proc gives it: its argument count, its signature and its body (SMD-5391). */
type ProcRow = { nargs: number; sig: string; src: string };

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "ident" | "ledger" | "ledgerPresent" | "ledgerRead" | "ledgerRemedy" | "ledgerUnread" | "whyUnread" | "writersRemedy">): Promise<void> {
  const { add, embDim } = ctx;
  const { sql, ident, ledger, ledgerPresent, ledgerRead, ledgerRemedy, ledgerUnread, whyUnread, writersRemedy } = s;
  /**
   * Migration 014: the metadata filter is applied inside the HNSW scan,
   * which is correct only when the scan is iterative — hnsw.iterative_scan
   * in force for the call, normally as the function's own SET clause,
   * possibly inherited from the database or role — AND only for 014's
   * body. 007's body applies the filter after its LIMIT, and no setting
   * repairs that. So the BODY is decided first — by the sentinel comment
   * `ob1:filter-inside-scan` in pg_proc.prosrc, which every CREATE OR
   * REPLACE rewrites, with a NULL-filter probe beside it that gets its
   * own verdict when it disagrees — then the setting, then the version — the
   * version only explains an absence or advises `ALTER EXTENSION vector
   * UPDATE` where the catalog record lags a working library.
   *
   * The lookup resolves the one signature the servers call, through
   * to_regprocedure, which is NULL rather than an error when the function
   * is not defined (an earlier draft matched by name and arity and read
   * the first of however many overloads existed). The migration ledger is
   * consulted to word the remedy: "apply 014" is a no-op when 014 is
   * recorded and a later redefinition dropped the clause.
   *
   * Everything here has its own error boundary. These catalog reads can
   * fail on a hardened server (pg_available_extensions is not always
   * readable), and a throw must not be reported as "atomic capture" or
   * take the checks after this one down with it.
   *
   * A WARNING throughout: without the setting the tool still answers,
   * with the recall it had before 014.
   */
  /**
   * The catalog rows the function checks read — every match_thoughts in
   * `public` with its arity and signature (the 6-argument form the
   * servers call since 020 first, so `mt[0]` is the one a call resolves
   * to when it exists; a lone earlier form otherwise, so the 014 and 019
   * checks can still describe a database that predates 020), every
   * search_thoughts_hybrid likewise, search_thoughts_keyword's row
   * estimate, and which of 014, 019 and 020 the ledger records — read
   * ONCE, so the checks judge the same definitions (second review pass
   * of 019). A failed read is re-thrown inside each check, whose catch
   * words it.
   */
  type Overload = { cfg: string; settings: Record<string, string>; src: string; rows: number; nargs: number; sig: string };
  // 039's walk: the statement's ORDER BY, not a word a comment could carry
  // (the walk index check, and the memory row's pairing, SMD-2871).
  const WALK_ORDERS_BY_CAST = /ORDER BY \w+\.embedding::halfvec\(\d+\) <=> query_embedding::halfvec\(\d+\)/;
  /**
   * Each table's two index names, shipped and staging, as 039's DO
   * block reads them (every index, valid or not), and the column's
   * width — the configured one where the catalog gives none. The walk
   * index check reads the shipped half; it and the memory row both hand
   * the pairs to plan039, so the two remedies name the same steps, a
   * table that is not there marked so that no statement names it
   * (SMD-2880).
   */
  const readPairs = async () => {
    const rows = (await sql`
            SELECT n.tbl, n.tbl || '_embedding_idx' AS name, to_regclass('public.' || n.tbl) IS NOT NULL AS present, pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid,
                   pg_get_indexdef(s.indexrelid) AS sdef, s.indisvalid AS svalid,
                   (SELECT a.atttypmod FROM pg_attribute a WHERE a.attrelid = to_regclass('public.thoughts') AND a.attname = 'embedding' AND NOT a.attisdropped)::int AS dim
              FROM (VALUES (1, 'thoughts'), (2, 'thought_chunks')) AS n(ord, tbl)
              LEFT JOIN pg_index i ON i.indexrelid = to_regclass('public.' || n.tbl || '_embedding_idx')
              LEFT JOIN pg_index s ON s.indexrelid = to_regclass('public.' || n.tbl || '_embedding_halfvec_idx')
             ORDER BY n.ord`) as { tbl: string; name: string; present: boolean; def: string | null; valid: boolean | null; sdef: string | null; svalid: boolean | null; dim: number | null }[];
    const width = Number(rows[0]?.dim);
    return {
      rows,
      pairs: rows.map((r) => ({ table: r.tbl, exists: r.present, shipped: r.def === null ? null : { def: r.def, valid: r.valid === true }, staging: r.sdef === null ? null : { def: r.sdef, valid: r.svalid === true } })),
      dim: width > 0 ? width : embDim,
    };
  };
  // What the ledger says of 039, in apply039's states: recorded; a later
  // file recorded without it (a row deleted or misspelt by hand, where a
  // plain run would apply 039 alone after 074 — review pass 2); read
  // and pending; no ledger, or one recording nothing (SMD-3325); locked (its read timed out, as a migration
  // holding it does — review pass 3); or unread, with whyUnread.
  const ledger039 = (): { state: "recorded" | "hole" | "pending" | "none" | "locked" | "unread"; why?: string } =>
    ledger.has("039") ? { state: "recorded" }
    : [...ledger].some((n) => n > "039") ? { state: "hole" }
    : ledgerRead && ledger.size === 0 ? { state: "none" }
    : ledgerRead ? { state: "pending" }
    : !ledgerPresent ? { state: "none" }
    : { state: ledgerUnread?.reason === "timeout" ? "locked" : "unread", why: whyUnread };
  let catalog: { mt: Overload[]; hy: ProcRow[]; kwRows: number | null; kwSig: string | null; ledger: Set<string> } | Error;
  try {
    const { parseSetConfig } = await import("../../../db/plan-config.mjs");
    const mtRows = await sql`
            SELECT p.proconfig AS cfg, p.prosrc AS src, p.prorows AS rows, p.pronargs AS nargs, p.oid::regprocedure::text AS sig
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'match_thoughts' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 7) DESC, (p.pronargs = 6) DESC, p.oid`;
    const hyRows = await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'search_thoughts_hybrid' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 7) DESC, p.oid`;
    // 074's five arguments (min_trust), else 012's four.
    const kw = await sql`SELECT p.prorows AS rows, p.oid::regprocedure::text AS sig FROM pg_proc p
                               WHERE p.oid = COALESCE(to_regprocedure('public.search_thoughts_keyword(text, integer, integer, jsonb, text)'),
                                                      to_regprocedure('public.search_thoughts_keyword(text, integer, integer, jsonb)'))`;
    catalog = {
      mt: mtRows.map((r: { cfg: string[] | null; src: string; rows: number; nargs: number; sig: string }) => ({ cfg: (r.cfg ?? []).join(","), settings: parseSetConfig(r.cfg) as Record<string, string>, src: String(r.src ?? ""), rows: Number(r.rows ?? 0), nargs: Number(r.nargs), sig: String(r.sig) })),
      hy: hyRows.map((r: ProcRow) => ({ nargs: Number(r.nargs), sig: String(r.sig), src: String(r.src ?? "") })),
      kwRows: kw.length ? Number(kw[0].rows) : null,
      kwSig: kw.length ? String(kw[0].sig) : null,
      ledger,
    };
  } catch (e) {
    catalog = e as Error;
  }

  /**
   * Migration 020 changed both search functions' signatures — two
   * defaulted parameters, recency_weight and half_life_days — by DROPPING
   * the earlier forms, and the store sends all the arguments. Two states
   * break every search and neither shows in the presence checks (search.ts's
   * keyword and hybrid search rows):
   *
   *   * the functions predate 020 (the ledger stops at 019, or a hand
   *     re-apply of 007/014/019 or 017 replaced them): the call the
   *     server makes has no function to resolve to;
   *   * an earlier form was re-created BESIDE 020's — the same hand
   *     re-apply on a database that had reached 020: 020's function still
   *     answers the server, but every 4-argument (5-) call — PostgREST
   *     callers by name, hand-written SQL, community integrations — is
   *     "function is not unique", the ambiguity 004's header names.
   *
   * A failure in both, as `hybrid search` is: the absence does not
   * degrade a tool, it breaks it. The remedy for the second is the DROP
   * 020 itself runs, named with the exact signature the catalog holds.
   */
  try {
    if (catalog instanceof Error) throw catalog;
    const { mt, hy } = catalog;
    if (!mt.length || !hy.length) {
      add("search signatures", "skip", "not checked — a search function is missing, and the checks above say which");
    } else {
      // 074 (SMD-1724) gave match_thoughts a seventh argument, min_trust,
      // by dropping 020's 6-argument form — 020's mechanism, one form
      // later. The servers send six, so 020's form alone still answers
      // every search (a warning: min_trust is not on this brain); both
      // forms at once make every 6-argument call ambiguous (the failure
      // below, with the DROP).
      const mtNew = mt.some((r) => r.nargs === 7 || r.nargs === 6);
      const mt020Only = !mt.some((r) => r.nargs === 7) && mt.some((r) => r.nargs === 6);
      // 075 gave the hybrid an 8-argument form BESIDE the 7-argument one
      // the servers call, every argument required, so the two never
      // make a call ambiguous: the pair is the shipped state; the 7
      // alone with 027's body a brain before 075 (a warning, as 074's);
      // the 7 alone as 075's wrapper (ob1:seven-calls-eight) an 8
      // dropped by hand, and the 8 alone a 7 dropped by hand — each a
      // failure, every search the servers send failing (first review
      // pass: the wrapper alone was a warning that every search
      // answers, read by count, and every search failed).
      const hyNew = hy.some((r) => r.nargs === 7);
      const hy8 = hy.some((r) => r.nargs === 8);
      const hyWrapperAlone = !hy8 && hy.some((r) => r.nargs === 7 && /ob1:seven-calls-eight/.test(r.src));
      // …and the pair with a 7 that is not the wrapper: an earlier file
      // (017, 020, 027) re-applied by hand over 075 put its own body
      // there, which the servers' 7-argument call then runs instead of
      // the 8's — 020's absolute floor, say (first review pass, run-it).
      const hyStale7 = hy8 && hy.some((r) => r.nargs === 7 && !/ob1:seven-calls-eight/.test(r.src));
      const mtKeep = mt.some((r) => r.nargs === 7) ? 7 : 6;
      const extra = [...mt.filter((r) => r.nargs !== mtKeep), ...hy.filter((r) => r.nargs !== 7 && r.nargs !== 8)].map((r) => r.sig);
      // 075 refuses without 074, so a brain needing both is told both,
      // in order (second review pass: 075 alone was named, and refused).
      const then075 = mt020Only ? "Apply db/migrations/074_min_trust.sql, then 075_min_trust_hybrid.sql and 077_references_settled.sql." + THEN_189 : APPLY_075;
      const behind = [
        ...(mt020Only ? ["match_thoughts' is 020's, from before migration 074"] : []),
        ...(hy8 ? [] : ["search_thoughts_hybrid has no 8-argument min_trust form, from before migration 075"]),
        ...(hyStale7 ? ["search_thoughts_hybrid's 7-argument form is not 075's — an earlier migration re-applied by hand over it — so the servers' call runs that body, not the 8-argument form's"] : []),
      ];
      if (mtNew && hyWrapperAlone && extra.length === 0) {
        add("search signatures", "fail",
            `${hy[0].sig} is 075's 7-argument search_thoughts_hybrid, which calls its 8-argument form, and that form is missing — dropped by hand? — so every search would fail`,
            `${then075} 075 re-creates the hybrid's 8-argument form beside the 7.`);
      } else if (mtNew && hyNew && extra.length === 0 && behind.length) {
        add("search signatures", "warn", `${mt[0].sig} and ${hy[0].sig}: the forms the servers call since migration 020, one of each — but ${behind.join("; and ")}: every search answers, and min_trust (SMD-1724) ${mt020Only ? "is not on this brain" : hy8 ? "is on the 8-argument form alone" : "does not reach the hybrid the search tools read"}`,
            mt020Only && hy8 && !hyStale7 ? APPLY_074 : then075);
      } else if (mtNew && hyNew && extra.length === 0) {
        add("search signatures", "ok", `${mt[0].sig} and ${hy[0].sig}: the forms the servers call since migrations 020 and 074, one of each, with min_trust's 8-argument hybrid beside them (075)`);
      } else if (mtNew && !hyNew && hy8 && extra.length === 0) {
        add("search signatures", "fail",
            `${hy.map((r) => r.sig).join(", ")}: the 7-argument search_thoughts_hybrid the servers call is missing beside 075's 8-argument form — dropped by hand? — so every search would fail`,
            `${then075} 075's CREATE OR REPLACE puts the hybrid's 7-argument form back, calling the 8.`);
      } else if (mtNew && hyNew) {
        add("search signatures", "fail",
            `beside the forms the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — an earlier migration re-applied by hand over 020 or 074 — so every call that sends fewer arguments than the form it stands beside, which is every PostgREST caller by name, every hand-written SELECT and the servers' six-argument match_thoughts call, fails with "function is not unique"`,
            `Drop the earlier form, as 020 and 074 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
      } else {
        const old = [...(mtNew ? [] : mt), ...(hyNew ? [] : hy.filter((r) => r.nargs !== 8))].map((r) => r.sig);
        add("search signatures", "fail",
            `${old.join(" and ")} ${old.length === 1 ? "is the form" : "are the forms"} from before migration 020; the server sends recency_weight and half_life_days, which only 020's forms take — so every search would fail`,
            APPLY_020);
      }
    }
  } catch (e) {
    add("search signatures", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
  }

  /**
   * Migrations 021 and 032 changed update_thought's signature the same
   * way — a defaulted parameter added (021 the model beside the vector,
   * 032 the provenance envelope), the earlier form dropped — and both
   * stores send all nine. The same two states break every edit and
   * neither shows in a presence check: the function predates 032 (the
   * call has no function to resolve to), or an old form was re-created
   * BESIDE 032's by a hand re-apply of 009/013/018/021 (032's answers
   * the server; every call with fewer arguments — a PostgREST caller by
   * name from before this change, hand-written SQL, community
   * integrations, reembed.ts's positional eight — is "function is not
   * unique").
   */
  try {
    const { UPDATE_THOUGHT_SIGNATURE } = await import("../../../db/plan-config.mjs");
    // The shipped arity, read from the signature the stores call rather
    // than spelled here — the next defaulted parameter moves one constant
    // (fifth review pass); the form one short of it is the one the
    // migration before the current one left.
    const ARITY = UPDATE_THOUGHT_SIGNATURE.split(",").length;
    const ut = (await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'update_thought' AND n.nspname = 'public'
            ORDER BY (p.pronargs = ${ARITY}) DESC, p.oid`) as ProcRow[];
    // 046 (SMD-1730) gave update_thought a tenth argument, the write
    // event, by dropping the 9-argument form — 032's mechanism, one form
    // later; what a 9-argument form alone means under THIS server is
    // said with the 10-argument case below.
    const current = ut.filter((r) => Number(r.nargs) === ARITY);
    const extra = ut.filter((r) => Number(r.nargs) !== ARITY).map((r) => r.sig);
    // 061 (SMD-1731) gave update_thought an eleventh argument, the
    // lineage envelope, by dropping the 10-argument form — 046's
    // mechanism, one form later. A 10-argument form ALONE is a brain at
    // 060, a 9-argument form alone a brain at 044 — and under THIS
    // server both are the pre-032 case, not 046's warning: the store
    // sends eleven positional arguments, which only 061's form takes, so
    // every edit fails there ("function does not exist"), as it did for
    // p_provenance before 032. A FAIL naming 061, whose DROP chain reaches both (cold
    // read, third review pass of SMD-1731: the arms said "every edit
    // resolves", true when the servers sent ten by name).
    const tenAlone = ut.length === 1 && Number(ut[0].nargs) === ARITY - 1;
    const nineAlone = ut.length === 1 && Number(ut[0].nargs) === ARITY - 2;
    if (!ut.length) {
      add("edit signature", "fail", "update_thought is missing — the update_thought tool and db/reembed.ts call it", ledgerRemedy("046", APPLY_046));
    } else if (current.length && extra.length === 0 && !/ob1:capture-appends-then-projects/.test(current[0].src)) {
      // 060's sentinel (SMD-2116): the body appends the edit as an event
      // and projects the row from it. An 11-argument body without it is
      // a hand edit of 061's body, since 061 carries 060's.
      add("edit signature", "warn",
          `${current[0].sig}: the form the servers and reembed.ts call since migration 061, alone, but its body is not 060's (edited by hand?): the row is written first and the trigger derives the event after it — the log describes the edit, it does not decide it (SMD-1997, step 2)`,
          writersRemedy(APPLY_073));
    } else if (current.length && extra.length === 0 && !/ob1:write-stamps-trust/.test(current[0].src)) {
      // 073's sentinel (SMD-1724): the body folds the patch's trust into
      // the event and stamps a new text with it. An 11-argument body
      // without it is 061's re-applied by hand, or a hand edit.
      add("edit signature", "warn",
          `${current[0].sig}: the form the servers and reembed.ts call since migration 061, alone, but its body is from before migration 073 (061 re-applied by hand?): the trust an edit declares never reaches the row, and a patch's metadata.trust above the key is dropped without being filed (SMD-1724)`,
          writersRemedy(APPLY_073));
    } else if (current.length && extra.length === 0) {
      add("edit signature", "ok", `${current[0].sig}: the form the servers and reembed.ts call since migration 061 (${UPDATE_THOUGHT_SIGNATURE}), alone, with 073's body (which 088, 099 and 148 carry) — the edit appended as an event first, the row projected from it (060), the windows' and the tags' lineage recorded with it (061), the declared trust stamped on a new text (073)`);
    } else if (current.length) {
      add("edit signature", "fail",
          `beside the form the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — an earlier migration re-applied by hand over 061 — so every call that sends fewer than eleven arguments to update_thought, which is every PostgREST caller by name, every hand-written SELECT and db/reembed.ts's positional call, fails with "function is not unique"`,
          `Drop the earlier form, as 046, 060 and 061 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
    } else if (tenAlone || nineAlone) {
      add("edit signature", "fail",
          `${ut[0].sig} is the form from before migration ${tenAlone ? "061 (046's, which 060 kept)" : "046"}; the servers send p_lineage (the windows' and the tags' recipes), which only 061's form takes — so every edit would fail, and db/reembed.ts, which resolves the body by ${UPDATE_THOUGHT_SIGNATURE}, refuses to run`,
          writersRemedy(`${APPLY_073} Its DROP chain reaches every older form and leaves the one the servers call.`, "Re-applied, 073's DROP chain (061's, carried) reaches every older form and leaves the one the servers call."));
    } else if (ut.some((r) => Number(r.nargs) === ARITY - 1) || ut.some((r) => Number(r.nargs) === ARITY - 2)) {
      // A 10- or 9-argument form among the leftovers and no 11: 046 or
      // 032 re-applied would drop the older forms and leave its own to be
      // named on the next start; 061's chain reaches all four (second
      // review pass of SMD-1730, one form later).
      add("edit signature", "fail",
          `${extra.join(" and ")} are forms from before migration 061 with none the servers call — every call with fewer than eleven arguments is "function is not unique"`,
          writersRemedy(`${APPLY_073} Its DROP chain reaches the 10-, 9-, 8- and 7-argument forms and leaves the one form.`, "Re-applied, 073's DROP chain (061's, carried) reaches the 10-, 9-, 8- and 7-argument forms and leaves the one form."));
    } else {
      // 061 is the remedy here too: its DROP chain reaches the 8- and
      // 7-argument forms and leaves the one form the servers call, where
      // 032's or 046's would leave its own form to be named on the next
      // start (run-it, third review pass of SMD-1730).
      add("edit signature", "fail",
          `${extra.join(" and ")} ${extra.length === 1 ? "is the form" : "are the forms"} from before migration 032; the server sends p_provenance, which only 032's form and its successors take — so every edit would fail, and db/reembed.ts refuses to run`,
          writersRemedy(`${APPLY_073} Its DROP chain reaches every older form and leaves the one the servers call.`, "Re-applied, 073's DROP chain (061's, carried) reaches every older form and leaves the one the servers call."));
    }
  } catch (e) {
    add("edit signature", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
  }

  /**
   * Migration 042 changed delete_thought the way 021 and 032 changed
   * update_thought: a defaulted third parameter (p_detach), the
   * two-argument form dropped, the store sending all three. The same
   * two states break every delete and neither shows in a presence
   * check: the function predates 042 (the call has no function to
   * resolve to — a server deployed ahead of the migration fails at the
   * first user delete, not at start), or the two-argument form was
   * re-created BESIDE 042's by a hand re-apply of 009 or 036 (every
   * two-argument caller — the vendored servers' rpc by name, hand SQL —
   * is "function is not unique").
   */
  try {
    const dt = (await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'delete_thought' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 3) DESC, p.oid`) as ProcRow[];
    const current = dt.filter((r) => Number(r.nargs) === 3);
    const extra = dt.filter((r) => Number(r.nargs) !== 3).map((r) => r.sig);
    // 042's file alone puts 042's body back over 060's (SMD-2116): the
    // remedies that name it name 060 after it.
    const THEN_060_DELETE = " Then apply db/migrations/060_append_then_project.sql — it last defines delete_thought (the tombstone appended first, the row projected away).";
    if (!dt.length) {
      add("delete signature", "fail", "delete_thought is missing — the delete_thought tool calls it", ledgerRemedy("042", `${APPLY_042}${THEN_060_DELETE}`));
    } else if (current.length && extra.length === 0 && !/ob1:capture-appends-then-projects/.test(current[0].src)) {
      add("delete signature", "warn",
          `${current[0].sig}: the form the servers call since migration 042, alone, but its body is from before migration 060 (migration 060 not yet applied, or 042 re-applied by hand): the row is deleted first and the trigger derives the tombstone after it — the log describes the delete, it does not decide it (SMD-1997, step 2)`,
          ledgerRemedy("060", APPLY_060));
    } else if (current.length && extra.length === 0) {
      add("delete signature", "ok", `${current[0].sig}: the form the servers call since migration 042, alone, with 060's body — the tombstone appended first, the row projected away`);
    } else if (current.length) {
      add("delete signature", "fail",
          `beside the form the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — 009 or 036 re-applied by hand over 042 — so every call that sends two arguments to delete_thought, which is every PostgREST caller by name from before this change and every hand-written SELECT, fails with "function is not unique"`,
          `Drop the earlier form, as 042 and 060 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
    } else {
      add("delete signature", "fail",
          `${extra.join(" and ")} ${extra.length === 1 ? "is the form" : "are the forms"} from before migration 042; the server sends p_detach, which only 042's form takes — so every delete would fail`,
          ledgerRemedy("042", `${APPLY_042}${THEN_060_DELETE}`));
    }
  } catch (e) {
    add("delete signature", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
  }

  /**
   * Every lock-order argument in Daemonic Brain — 018's fingerprint lock,
   * 033's one order for the writers, 036's delete, 042's citation guard
   * — holds under READ COMMITTED, Postgres's default: a writer that
   * waits on a row lock re-reads the row the lock won. A connection whose
   * default is REPEATABLE READ or SERIALIZABLE (a role or database
   * setting, a pooler) reads its transaction's snapshot instead, and
   * 042's guard then cannot see a citation committed after that
   * snapshot — its source goes from under it. Before 068 a warning, not a
   * refusal: the server still worked, the guarantees named did not (third
   * review pass, SMD-1712).
   */
  // Since 068 REPEATABLE READ is more than a lost guarantee: the node_state
  // projection's triggers refuse, under it, every write that moves a
  // ticket's key, status or watermark or a supersedes pointer — captures
  // naming supersedes, and deletes of ticket rows or of any superseded
  // thought (the cascade nulling pointers to it), among them — so it
  // fails, and the image's entrypoint does not start the server;
  // SERIALIZABLE keeps the projection exact only if every ticket writer
  // is serializable (SMD-2256, second review pass). Since 071 its gate
  // refuses, under it, a write of a source row and a status move between
  // a known and an unknown status_type too (SMD-2267). The fix names where
  // the setting comes from (third review pass: a role-in-database or a
  // connection-string setting outranks the ALTER ROLE it used to name).
  try {
    const [{ level, projection, gate, relink, source, db }] = (await sql`SELECT current_setting('default_transaction_isolation') AS level,
                                                            to_regprocedure('public.ob1_node_projection_sync()') IS NOT NULL AS projection,
                                                            to_regprocedure('public.ob1_source_gate_status()') IS NOT NULL AS gate,
                                                            to_regprocedure('public.thread_relink(text, boolean)') IS NOT NULL AS relink,
                                                            (SELECT source FROM pg_settings WHERE name = 'default_transaction_isolation') AS source,
                                                            quote_ident(current_database()) AS db`) as { level: string; projection: boolean; gate: boolean; relink: boolean; source: string; db: string }[];
    // Since 120 a subject's writer is READ COMMITTED alone: thread_relink refuses any other at the commit.
    const refusedSubjects = relink ? `; and 120's thread_relink refuses ${level}, so every subject written or closed is refused at its commit (the extraction pass records none, the subject sweep's runs fail)` : "";
    const fixIsolation = source === "database" ? `Set it back where it was changed, on the database: ALTER DATABASE ${db} SET default_transaction_isolation = 'read committed';`
      : source === "database user" ? `Set it back where it was changed, on this role in this database: ALTER ROLE ${ident} IN DATABASE ${db} SET default_transaction_isolation = 'read committed';`
      : source === "user" ? `Set it back where it was changed, on the role: ALTER ROLE ${ident} SET default_transaction_isolation = 'read committed';`
      : source === "client" ? "It comes from the connection: remove default_transaction_isolation from the connection string's options (or the pooler's startup parameters)."
      : source === "configuration file" ? "It comes from the server's configuration: set default_transaction_isolation = 'read committed' in postgresql.conf (or ALTER SYSTEM) and reload."
      : `Set the connection's default back: ALTER ROLE ${ident} SET default_transaction_isolation = 'read committed'; (or at the database or pooler where it was changed — pg_settings says the source is ${source}).`;
    if (/^read (committed|uncommitted)$/i.test(level)) {
      add("transaction isolation", "ok", `default_transaction_isolation is ${level} — the level the writers' lock order (018/033/036) and the citation guard (042) are argued under`);
    } else if (projection && /^repeatable read$/i.test(level)) {
      add("transaction isolation", "fail",
          `default_transaction_isolation is ${level}: migration 068's node_state projection refuses, under it, every write that moves a ticket's key, status or watermark or a supersedes pointer (captures naming supersedes, and deletes of ticket rows or of any superseded thought, included)${gate ? ", and 071's gate every insert of a source row or move of one to another thought or system, and every status move between a known and an unknown status_type" : ""}${refusedSubjects} — and the writers' lock order (018/033/036) and the citation guard (042) are argued under read committed`,
          fixIsolation);
    } else {
      add("transaction isolation", "warn",
          `default_transaction_isolation is ${level}: the writers' lock order (018/033/036) and the citation guard (042) are argued under read committed — under ${level} a transaction reads its own snapshot, so a citation committed after it began is invisible to a delete of its source${projection ? `; and 068's node_state projection stays exact only if every writer of ticket rows is serializable${gate ? ", and 071's gate only if every writer of source rows and statuses is" : ""}` : ""}${refusedSubjects}`,
          fixIsolation);
    }
  } catch (e) {
    add("transaction isolation", "warn", `could not verify: ${(e as Error).message}`);
  }

  try {
    const { versionAtLeast } = await import("../../../db/config.mjs");
    const { HNSW_BOUNDS, HNSW_SEEDS, HNSW_SEED_MAX_SCAN_TUPLES, HNSW_SEED_SCAN_MEM_MULTIPLIER, BOUNDS_IN_FORCE_SQL } = await import("../../../db/plan-config.mjs");
    if (catalog instanceof Error) throw catalog;
    const mt = catalog.mt;
    // The body's semantics are declared by a sentinel comment in the body
    // itself, `ob1:filter-inside-scan`, which 014 carries and any successor
    // that keeps the in-scan filter must carry forward. In prosrc, not in
    // COMMENT ON FUNCTION: a replace rewrites the source but preserves
    // the OID that pg_description is keyed on, so a marker there survived
    // a successor that forgot its own COMMENT (eighth review pass). And
    // because a sentinel is still a claim, the behaviour it stands for is
    // probed too when there is a row to probe with: 014 treats a NULL
    // filter as unfiltered; every earlier body returned nothing for it.
    const sentinel = /ob1:filter-inside-scan/.test(String(mt[0]?.src ?? ""));
    let probed: boolean | null = null;
    if (mt.length) {
      try {
        const probe = new Array(embDim).fill(0);
        probe[0] = 1;
        const vec = `[${probe.join(",")}]`;
        const any = await sql`SELECT count(*)::int AS c FROM match_thoughts(${vec}::vector, -1.0, 1, ${{}}::jsonb)`;
        if (Number(any[0]?.c ?? 0) > 0) {
          const nul = await sql`SELECT count(*)::int AS c FROM match_thoughts(${vec}::vector, -1.0, 1, NULL::jsonb)`;
          probed = Number(nul[0]?.c ?? 0) > 0;
        }
      } catch {
        probed = null; // a call that fails proves nothing about the body
      }
    }
    // The sentinel and the probe answer different questions: the sentinel
    // is the successor's declaration that the filter sits inside the
    // scan; the probe checks one behaviour of 014's body (NULL is
    // unfiltered) that a successor may legitimately change. A sentinel
    // with a failed probe therefore gets its own verdict below, not the
    // pre-014 remedy — which would re-run 014 over the successor.
    const bodyIs014 = sentinel;
    const probeDisagrees = sentinel && probed === false;
    const cfgText = String(mt[0]?.cfg ?? "");
    const declared = /(^|,)hnsw\.iterative_scan=(relaxed_order|strict_order)(,|$)/.exec(cfgText)?.[2];
    const inherited = String((await sql`SELECT current_setting('hnsw.iterative_scan', true) AS v`)[0]?.v ?? "off");
    const inForce = declared ?? (inherited === "relaxed_order" || inherited === "strict_order" ? inherited : undefined);
    const pgv = await sql`
            SELECT e.extversion, a.default_version
            FROM pg_extension e LEFT JOIN pg_available_extensions a ON a.name = e.extname
            WHERE e.extname = 'vector'`;
    const installed = pgv.length ? String(pgv[0].extversion) : null;
    const available = pgv.length && pgv[0].default_version != null ? String(pgv[0].default_version) : null;
    const installedOld = installed !== null && !versionAtLeast(installed, 0, 8);
    const libraryNew = available !== null && versionAtLeast(available, 0, 8);
    const ledgerHas014 = catalog.ledger.has("014");
    const bounds = Object.fromEntries(
      (await sql.unsafe(BOUNDS_IN_FORCE_SQL)).map((r: { name: string; value: string | null }) => [r.name, r.value])
    ) as Record<string, string | null>;
    const boundsText = `walk bounded at ${bounds["hnsw.max_scan_tuples"] ?? "default"} tuples, memory x${bounds["hnsw.scan_mem_multiplier"] ?? "default"}`;
    // Whether the bounds are SET for THIS connection — from anywhere it
    // resolves them: ALTER DATABASE, ALTER ROLE on the server's role,
    // ALTER SYSTEM, a parameter group — not whether they are large, and
    // not merely whether a database-level row exists. An operator who
    // lowered one on purpose is tuning; one who set it on the role
    // because the platform refuses ALTER DATABASE has set it for the
    // role that matters here. (The migrator asks a different question —
    // set for EVERY role — and so does not count a role-level value.)
    // pg_settings.source is 'default' only when nothing has. The probe
    // above loaded pgvector, so hnsw.* rows are present; if the probe did
    // not run, load it here.
    await sql`SELECT '[1]'::vector`;
    // sql.array, not a bare `${HNSW_BOUNDS}`: Bun sends a bare array as
    // comma-joined text and Postgres rejects it (eleventh review pass).
    const srcRows = await sql`
            SELECT name, source FROM pg_settings WHERE name = ANY(${sql.array(HNSW_BOUNDS, "TEXT")})`;
    const boundsUnset = srcRows.length < HNSW_BOUNDS.length || srcRows.some((r: { source: string }) => r.source === "default");
    const seedBounds =
      `Run as the database owner, in one session: SELECT '[1]'::vector; ${Object.entries(HNSW_SEEDS).map(([n, v]) => `ALTER DATABASE <db> SET ${n} = ${v};`).join(" ")}  then restart the servers (the MCP server and the REST core) so their pools reconnect.`;
    const putBack =
      `Put it back: SELECT '[1]'::vector; ALTER FUNCTION ${mt[0]?.sig ?? "match_thoughts"} SET hnsw.iterative_scan = relaxed_order;  — a redefinition that dropped this clause dropped 019's, 040's and 041's too (the candidate scan check below says) — and carry them into the migration that redefined it.`;
    const staleRecord = installedOld && libraryNew;

    if (mt.length === 0) {
      add("filtered search", "warn", "match_thoughts is not defined, so nothing here can be checked", "Apply the migrations.");
    } else if (probeDisagrees) {
      add("filtered search", "warn",
          `match_thoughts declares the in-scan filter (sentinel present) but returned nothing for a NULL filter, which 014's body treats as unfiltered — a later redefinition changed NULL handling. Not a recall defect by itself; verify the redefinition was intended${inForce ? "" : ", and note no iterative scan is in force for it"}`,
          "If the redefinition is deliberate, no action; if not, compare the installed body with db/migrations/014_filtered_match_thoughts.sql.");
    } else if (bodyIs014 && inForce) {
      const source = declared ? "its own SET clause" : "hnsw.iterative_scan inherited from the database or role";
      if (boundsUnset) {
        add("filtered search", "warn",
            `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}) but the walk's bounds are at pgvector's defaults, set nowhere this connection resolves them from (${boundsText}; 014 seeds ${HNSW_SEED_MAX_SCAN_TUPLES} tuples, memory x${HNSW_SEED_SCAN_MEM_MULTIPLIER}) — on a large table a broad filter's walk returns short. 014's DO block could not seed them: a non-owner role, a ledger recording 014 unrun, or a platform refusing ALTER DATABASE`,
            seedBounds);
      } else if (staleRecord) {
        add("filtered search", "warn",
            `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}; ${boundsText}) and works, but pg_extension records pgvector ${installed} while the server's library is ${available} — the extension was never updated after a binary upgrade`,
            "ALTER EXTENSION vector UPDATE;  (advisable, not required for 014 — it keeps the catalog honest for the next migration that checks it)");
      } else {
        add("filtered search", "ok",
            `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}; ${boundsText}; pgvector ${installed ?? "unknown"})`);
      }
    } else if (bodyIs014) {
      add("filtered search", "warn",
          `match_thoughts has 014's body but no iterative scan in force${ledgerHas014 ? " although migration 014 is recorded as applied" : ""} — a later redefinition dropped its SET clause — so ${EXPOSURE}`,
          putBack);
    } else if (installedOld && !libraryNew) {
      add("filtered search", "warn",
          `pgvector ${installed} predates iterative HNSW scans, so migration 014 cannot apply and ${EXPOSURE} — near zero for a filter matching under 1% of the corpus`,
          `Upgrade the server's pgvector to 0.8.0 or later (deploy/compose.yaml pins 0.8.6), then ${ledgerHas014 ? `re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — since a plain run skips a recorded file` : "apply db/migrations/014_filtered_match_thoughts.sql"}.`);
    } else {
      // The body predates 014. Say what IS on the function accurately: a
      // SET clause an operator added by hand is present and useless here.
      // Recorded without 014's body in place has two causes and the ledger
      // cannot tell them apart: a body put there from outside the
      // migrations (the guide's 007, re-applied by hand), or a later
      // redefinition. Name both (eleventh review pass).
      const dropped = ledgerHas014
        ? " although migration 014 is recorded as applied — a body put there from outside the migrations, or a later redefinition, replaced its body"
        : " — migration 014 is not applied";
      const setting = declared
        ? `carries hnsw.iterative_scan=${declared} as a SET clause, which cannot help this body, whose LIMIT sits before the filter`
        : inForce
          ? `inherits hnsw.iterative_scan=${inForce} from the database or role, which cannot help this body, whose LIMIT sits before the filter`
          : "does not carry hnsw.iterative_scan";
      const stale = staleRecord ? `; pg_extension records pgvector ${installed} while the server's library is ${available}, so run ALTER EXTENSION vector UPDATE first` : "";
      add("filtered search", "warn",
          `match_thoughts ${setting}, and its body predates 014${dropped}${stale} — so ${EXPOSURE}`,
          ledgerHas014
            ? `Re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — which restores the last definer's body (a plain run skips a recorded file), or carry the SET clause into the migration that redefined match_thoughts.`
            : APPLY_014);
    }
  } catch (e) {
    add("filtered search", "warn", `could not verify: ${(e as Error).message}`,
        "The catalog reads behind this check need SELECT on pg_proc, pg_extension and pg_available_extensions.");
  }

  /**
   * SMD-1499: the server sized for the table. `vector index memory`
   * warns (a managed platform may not let the operator change the
   * setting) when the valid HNSW indexes over thoughts and
   * thought_chunks outgrow shared_buffers — found by access method, so
   * 039's halfvec swap and any later rename read alike; an INVALID
   * index the planner ignores is not counted. Nor is a staging index
   * built by hand that 039 is about to adopt, in the state it adopts
   * from — db/plan-config.mjs's residentIndexes has the rule — and the
   * row says what it left out (SMD-2871). `filter bitmap memory` is
   * information only, until SMD-1464 settles the plan mode the expensive
   * bitmap depends on. db/plan-config.mjs's memorySizing holds the
   * arithmetic and memoryRows the wording.
   */
  try {
    const { memorySizing, memoryRows, residentIndexes } = await import("../../../db/plan-config.mjs");
    const indexes = (await sql`
            SELECT c.relname AS name, t.relname AS "table", pg_relation_size(i.indexrelid)::bigint AS bytes, pg_get_indexdef(i.indexrelid) AS def
              FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_am a ON a.oid = c.relam
             WHERE a.amname = 'hnsw' AND i.indisvalid AND i.indrelid IN (to_regclass('thoughts'), to_regclass('thought_chunks'))`)
      .map((r: { name: string; table: string; bytes: string | number; def: string }) => ({ name: String(r.name), table: String(r.table), bytes: Number(r.bytes), def: String(r.def) }));
    const [m] = await sql`
            SELECT
              (SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass('thoughts') AND attname = 'embedding' AND NOT attisdropped)::int AS dim,
              COALESCE(pg_relation_size(to_regclass('thoughts'), 'main'), 0)::bigint AS heap,
              current_setting('block_size')::int AS block,
              pg_size_bytes(current_setting('shared_buffers'))::bigint AS shared,
              pg_size_bytes(current_setting('work_mem'))::bigint AS work,
              to_regclass('thoughts') IS NOT NULL AS found`;
    if (!m.found) {
      // Sizes of nothing would read as fitting; say so instead.
      const why = "thoughts does not resolve on this connection (the schema row says why), so there is nothing to size";
      add("vector index memory", "skip", why);
      add("filter bitmap memory", "skip", why);
    } else {
      // Whether the body walks the vector column (before 039) or the
      // cast decides which of a pair is walked; unread, nothing is left out.
      const bodyCasts = catalog instanceof Error || !catalog.mt.length ? null : WALK_ORDERS_BY_CAST.test(catalog.mt[0].src);
      const s = memorySizing({
        ...residentIndexes({ indexes, dim: Number(m.dim), bodyCasts }),
        sharedBuffersBytes: Number(m.shared),
        heapBytes: Number(m.heap),
        blockSize: Number(m.block),
        workMemBytes: Number(m.work),
      });
      // The rows' wording is memoryRows', where test-schema holds every
      // branch. The pairs are read only for a staging index left out —
      // the one state its remedy has steps — and a failed read costs the
      // steps, never the size (review pass 2).
      let plan: ReturnType<typeof plan039> | undefined;
      if (s.resident.stagedCount > 0) {
        try { plan = plan039(await readPairs()); } catch { /* the steps go; the size stays */ }
      }
      for (const row of memoryRows(s, { ledger: ledger039(), plan })) add(row.name, row.status, row.detail, row.fix);
    }
  } catch (e) {
    // Both rows, so each direct check still prints exactly one.
    const why = `could not verify: ${(e as Error).message}`;
    const reads = "The reads behind these checks are pg_relation_size on thoughts, thought_chunks and their indexes, pg_index, pg_class, pg_am and pg_attribute, and the shared_buffers and work_mem settings.";
    add("vector index memory", "warn", why, reads);
    add("filter bitmap memory", "warn", why, reads);
  }

  /**
   * Migration 019: `SET enable_seqscan = off` on match_thoughts. At the
   * shipped width a vector is TOASTed and the planner's seq-scan estimate
   * never counts the detoast reads, so on brains up to some tens of
   * thousands of thoughts it chose a sequential scan of the chunk table
   * on every search and of both tables above the default count — five to
   * twenty times the buffers the index reads (019's header has the
   * table). The clause lives on the function and CREATE OR REPLACE drops
   * it silently, exactly as 014's does, so it is checked the same way and
   * by the same rule: the catalog says what the deployed function carries
   * (CI proves the plan; db/test-live.ts [5c]). The two row estimates 019
   * declares — match_thoughts ROWS 10, search_thoughts_keyword ROWS 25 —
   * are read beside it, since the same kind of redefinition resets each.
   * So is 040's `SET jit = off` (SMD-1624): without it a planner path an
   * operator disables at any level — enable_tidscan, enable_nestloop,
   * hashagg with sort — adds disable_cost to the gate's sample on
   * PostgreSQL 14–17 and the executor JIT-compiles it on every filtered
   * call, ~50 ms, with the plan, the rows and the ledger unchanged (040's
   * header has the table; 18 counts disabled nodes instead, and there
   * the clause guards the generic plan's flat estimate). And 041's two
   * pins (SMD-1677, SMD-1703): without `enable_nestloop = on` an
   * operator's `enable_nestloop = off` reaches every join in the call —
   * merge and hash joins over the whole table, 1.3–2.2 s a call at a
   * million rows, the unfiltered call included, the walk's rows changed;
   * without `enable_tidscan = on` PostgreSQL 18 under `enable_tidscan =
   * off` gives the gate's probe no TID Range path and scans the whole
   * heap eight times a call (041's header has the tables). A WARNING:
   * every search still answers, at the seq scan's, the compiler's or
   * the whole-table join's cost.
   */
  try {
    if (catalog instanceof Error) throw catalog;
    const { mt, kwRows, kwSig, ledger } = catalog;
    if (!mt.length) {
      add("candidate scan", "skip", "not checked — match_thoughts is not defined (filtered search says so)");
    } else {
      const seqOff = mt[0].settings["enable_seqscan"] === "off";
      const jitOff = mt[0].settings["jit"] === "off";
      // Each pin read on its own, so the warning names the one that is
      // missing — after the header's escape (`ALTER FUNCTION … RESET
      // enable_nestloop`) one is, and "both" would be false (review pass 1).
      const nestloopOn = mt[0].settings["enable_nestloop"] === "on";
      const tidscanOn = mt[0].settings["enable_tidscan"] === "on";
      const pinned = nestloopOn && tidscanOn;
      const rows = mt[0].rows;
      const kwOff = kwRows !== null && kwRows !== 25;
      const ledgerHas019 = ledger.has("019");
      const ledgerHas040 = ledger.has("040");
      const ledgerHas041 = ledger.has("041");
      // 074 last defines match_thoughts AND search_thoughts_keyword
      // (SMD-1724), each with its clauses and estimate: its file is the
      // remedy for both while the ledger does not record it.
      const ledgerHas074 = ledger.has("074");
      // Whether THIS server would compile at all: Supabase's images are
      // built without LLVM JIT and its upgrades set jit = off, so there a
      // missing clause costs nothing today and the warning says so.
      const [{ jitOn }] = await sql`SELECT pg_jit_available() AND current_setting('jit') = 'on' AS "jitOn"`;
      const today = jitOn ? "" : " (not on this server today: it has no JIT, or its own jit is off — Supabase ships both; the clause is for a server that compiles)";
      const missing019 = !seqOff || rows !== 10 || kwOff;
      const mtMissing = !seqOff || rows !== 10 || !jitOff || !pinned;
      // match_thoughts' five clauses and both row estimates are restored
      // by their LAST definer, 074, which defines search_thoughts_keyword
      // too (SMD-1724) — never by 019's file, whose CREATE is the forms
      // 020 and 074 dropped and would put a second overload beside each
      // shipped one (review pass 2 of SMD-1624) — named while the ledger
      // does not record 074, ALTERed once it does (a plain run skips a
      // recorded file).
      const mtAlter = mtMissing ? `ALTER FUNCTION ${mt[0].sig}${seqOff ? "" : " SET enable_seqscan = off"}${jitOff ? "" : " SET jit = off"}${nestloopOn ? "" : " SET enable_nestloop = on"}${tidscanOn ? "" : " SET enable_tidscan = on"}${rows !== 10 ? " ROWS 10" : ""};` : "";
      const kwAlter = kwOff ? `ALTER FUNCTION ${kwSig ?? "search_thoughts_keyword(text, int, int, jsonb, text)"} ROWS 25;` : "";
      const remedy = (mtMissing || kwOff) && !ledgerHas074
        ? `Apply db/migrations/074_min_trust.sql${!seqOff || rows !== 10 || kwOff ? " — the last definer of match_thoughts and search_thoughts_keyword, which carries 019's clauses and both estimates with its own (019's file alone would re-create the forms 020 and 074 dropped)" : ""}.`
        : `Put it back — after any re-apply of a migration body, since CREATE OR REPLACE resets these: SELECT '[1]'::vector; ${[mtAlter, kwAlter].filter(Boolean).join(" ")}  and carry them into the migration that redefined the function.`;
      const estimates = [
        ...(rows !== 10 ? [`match_thoughts' row estimate is ${rows} rather than 10`] : []),
        ...(kwOff ? [`search_thoughts_keyword's row estimate is ${kwRows} rather than 25`] : []),
      ];
      const jitNote = jitOff
        ? ""
        : `; and it does not carry jit = off${ledgerHas040 ? " although migration 040 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 040 is not applied"}, so a planner path disabled at any level (enable_tidscan, enable_nestloop, hashagg with sort) JIT-compiles the gate's sample on every filtered call, ~50 ms, on PostgreSQL 14–17 (on 18 the clause guards the generic plan's flat estimate; 040's header has the table)${today}`;
      const missingPins = [...(nestloopOn ? [] : ["enable_nestloop = on"]), ...(tidscanOn ? [] : ["enable_tidscan = on"])].join(" and ");
      // One pin gone of two can only be a RESET — a redefinition drops both —
      // so that sentence leads with it (review pass 2, cut for space).
      const pinLedger = ledgerHas041
        ? (nestloopOn || tidscanOn
          ? " although migration 041 is recorded as applied — an ALTER FUNCTION … RESET took it off (a redefinition would have dropped both)"
          : " although migration 041 is recorded as applied — a later redefinition dropped them, or an ALTER FUNCTION … RESET took them off")
        : " — migration 041 is not applied";
      const pinWhy = [
        ...(nestloopOn ? [] : ["an operator's enable_nestloop = off at any level reaches every join in the call — the parent lookups and the walk's chunk join become merge and hash joins over the whole table, 1.3–2.2 s a call at a million rows, the unfiltered call included, and the walk's rows change"]),
        ...(tidscanOn ? [] : ["on PostgreSQL 18 enable_tidscan = off leaves the gate's probe no TID Range path, so every filtered call scans the whole heap eight times"]),
      ].join(" — and ") + " (041's header has the tables)";
      const pinNote = pinned ? "" : `; and it does not carry ${missingPins}${pinLedger}, so ${pinWhy}`;
      if (!missing019 && jitOff && pinned) {
        add("candidate scan", "ok", "match_thoughts declares enable_seqscan = off and ROWS 10, search_thoughts_keyword ROWS 25 (019), match_thoughts jit = off (040) and enable_nestloop = on with enable_tidscan = on (041): the candidate scan takes the HNSW indexes at the shipped width, callers plan against real row counts, no statement of the body is JIT-compiled, and the call's joins and the gate's probe keep their paths whatever the session sets");
      } else if (!seqOff) {
        add("candidate scan", "warn",
            `match_thoughts does not carry enable_seqscan = off${ledgerHas019 ? " although migration 019 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 019 is not applied"}${estimates.length ? `, and ${estimates.join(", and ")}` : ""} — so at the shipped width the planner seq-scans the chunk table on every search and both tables above the default count, on brains up to some tens of thousands of thoughts (019's header has the numbers)${jitNote}${pinNote}`,
            remedy);
      } else if (estimates.length) {
        add("candidate scan", "warn",
            `match_thoughts carries enable_seqscan = off but ${estimates.join(", and ")}${ledgerHas019 ? " — a redefinition reset what 019 declared" : " — migration 019 is not applied"}; every query composing the function is planned against that count (017's header records what a 1,000-row estimate cost)${jitNote}${pinNote}`,
            remedy);
      } else if (!jitOff) {
        add("candidate scan", "warn",
            `match_thoughts carries enable_seqscan = off and both row estimates hold, but not jit = off${ledgerHas040 ? " although migration 040 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 040 is not applied"}: a planner path disabled at any level (enable_tidscan, enable_nestloop, hashagg with sort) JIT-compiles the gate's sample on every filtered call, ~50 ms, with the plan, the rows and the ledger unchanged, on PostgreSQL 14–17 (on 18 the clause guards the generic plan's flat estimate; 040's header has the table)${today}${pinNote}`,
            remedy);
      } else {
        add("candidate scan", "warn",
            `match_thoughts carries enable_seqscan = off, both row estimates hold and jit = off, but not ${missingPins}${pinLedger}: ${pinWhy}`,
            remedy);
      }
    }
    // Not defined: the check above already said so.
  } catch (e) {
    add("candidate scan", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
  }

  /**
   * Migration 039: match_thoughts' walk branches order by
   * `embedding::halfvec(D)`, and the two HNSW indexes are built over that
   * expression under 001's and 007's names. The planner matches the two
   * structurally, so they are one contract in two halves, and each half
   * can be moved by hand without the other: 037 or 020 re-applied over
   * 039 (a raw-column body over the halfvec index), 001's DDL re-run
   * after a drop (the cast body over a vector index), an interrupted
   * CREATE INDEX CONCURRENTLY left INVALID under the name. Each leaves
   * every unfiltered and broad-filter search a sequential scan of both
   * tables under `enable_seqscan = off` — exact, at 019's cost — and
   * nothing else reads as wrong: proconfig is intact, the ledger
   * records 039. Read from the catalog: the ORDER BY of the body (the
   * statement, not a word a comment could carry) and each index's
   * definition and validity. A WARNING, as 019's: searches answer.
   */
  try {
    if (catalog instanceof Error) throw catalog;
    const { mt, ledger } = catalog;
    if (!mt.length) {
      add("walk index", "skip", "not checked — match_thoughts is not defined (filtered search says so)");
    } else {
      const bodyCasts = WALK_ORDERS_BY_CAST.test(mt[0].src);
      const HALF = /USING hnsw \(\(\(embedding\)::(\w+\.)?halfvec\(\d+\)\) (\w+\.)?halfvec_cosine_ops\)$/;
      const { rows: idx, pairs, dim } = await readPairs();
      const problems: string[] = [];
      for (const r of idx) {
        if (r.def === null) problems.push(`${r.name} does not exist`);
        else if (r.valid === false) problems.push(`${r.name} is INVALID (an interrupted CREATE INDEX CONCURRENTLY), which the planner ignores`);
        else if (HALF.test(r.def) !== bodyCasts) problems.push(`${r.name} is over ${HALF.test(r.def) ? "embedding::halfvec" : /\(embedding vector_cosine_ops\)$/.test(r.def) ? "the vector column" : `another expression (${r.def.replace(/^.*USING /, "")})`}`);
      }
      const ledgerHas039 = ledger.has("039");
      if (!problems.length) {
        add("walk index", "ok", bodyCasts
          ? "match_thoughts orders its walk by embedding::halfvec and both HNSW indexes are over that expression (039)"
          : "match_thoughts orders its walk by the vector column and both HNSW indexes are over it (before 039)");
      } else {
        add("walk index", "warn",
            `match_thoughts orders its walk by ${bodyCasts ? "embedding::halfvec" : "the vector column"} but ${problems.join("; ")}${ledgerHas039 ? " — although migration 039 is recorded as applied: an earlier definer re-applied by hand, or an index rebuilt by hand" : ""} — the planner has no index path for the walk, so every unfiltered and broad-filter search sequentially scans both tables (exact; 019's latency back)`,
            walkRemedy({ ledger: ledger039(), plan: plan039({ pairs, dim }), bodyCasts }));
      }
    }
  } catch (e) {
    add("walk index", "warn", `could not verify: ${(e as Error).message}`, "The catalog reads behind this check need SELECT on pg_proc, pg_index, pg_class and pg_attribute.");
  }

  /**
   * Chunk context, checked in two directions because the flag and the
   * corpus can disagree in both.
   *
   * `OB1_CHUNK_CONTEXT` is read per capture, not at migration time, so a
   * server restarted with it on starts writing contextualized chunks
   * immediately. If migration 013 has not been applied, the column those
   * blurbs go into does not exist — and the chunk-writing functions from
   * 007 and 009 simply do not select the key, so every capture succeeds
   * while the context is dropped on the floor. The embedding includes the
   * blurb, the stored row does not record it, and nothing anywhere says
   * so. That is the one combination worth failing on.
   *
   * The other direction is a corpus holding both kinds of chunk, which is
   * legal, has no effect on any query, and is reported rather than
   * refused: it is what flipping the flag mid-life looks like, and the
   * only way to resolve it is a re-embed of the affected thoughts.
   */
  // Its own boundary (SMD-2062): thought_chunks read qualified raises for
  // a role with no USAGE on public, and a raise in this block with no
  // boundary of its own took every later check with it.
  try {
    const { CHUNK_CONTEXT: wantContext } = await import("../../../db/config.mjs");
    // pg_attribute, not information_schema, which hides the column from a
    // role with no privilege on the table and said "apply 013" (SMD-2238).
    const ctxCol = await sql`
            SELECT count(*)::int AS c FROM pg_attribute a
              JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
            WHERE n.nspname = 'public' AND r.relname = 'thought_chunks' AND a.attname = 'context' AND a.attnum > 0 AND NOT a.attisdropped`;
    const haveCtxCol = Number(ctxCol[0].c) >= 1;
    if (wantContext && !haveCtxCol) {
      add("chunk context", "fail",
          "OB1_CHUNK_CONTEXT is on but thought_chunks.context does not exist — the chunk writers from 007 and 009 do not select the key, so every blurb would reach the VECTOR and none would be recorded: captures would silently become contextualized with nothing able to tell them apart from bare ones afterwards",
          "Apply db/migrations/013_chunk_context.sql.");
    } else if (!haveCtxCol) {
      add("chunk context", "ok", "off (migration 013 not applied)");
    } else {
      /**
       * Counted from the rows rather than read from ob1_config, because the
       * config row records what was INTENDED at the last migration and the
       * rows record what actually happened. Only the second one can be wrong
       * in a way anybody cares about.
       */
      const split = await sql`
              SELECT count(*) FILTER (WHERE context IS NOT NULL)::int AS with_ctx,
                     count(*)::int AS total
              FROM public.thought_chunks`;
      const withCtx = Number(split[0].with_ctx);
      const total = Number(split[0].total);
      const bare = total - withCtx;
      if (total === 0) {
        add("chunk context", "ok", `${wantContext ? "on" : "off"}, no chunks stored yet`);
      } else if (withCtx > 0 && bare > 0) {
        add("chunk context", "warn",
            `${withCtx} of ${total} chunks carry a situating context and ${bare} do not — the corpus was captured under both settings, so those thoughts are not ranked on comparable vectors`,
            "Re-capture the affected thoughts under one setting, or leave it: the effect is a ranking inconsistency, not an error.");
      } else if (withCtx === total && !wantContext) {
        add("chunk context", "warn",
            `all ${total} chunks carry a context but OB1_CHUNK_CONTEXT is off — the next long capture will be inconsistent with everything already stored`,
            "Set OB1_CHUNK_CONTEXT=on, or re-capture the existing thoughts.");
      } else if (bare === total && wantContext) {
        add("chunk context", "warn",
            `OB1_CHUNK_CONTEXT is on but none of the ${total} stored chunks has one — everything captured so far predates the setting`,
            "Expected right after turning it on; new captures will differ from old ones until they are re-embedded.");
      } else {
        add("chunk context", "ok", wantContext ? `on, ${withCtx}/${total} chunks` : `off, ${total} bare chunks`);
      }
    }
  } catch (e) {
    add("chunk context", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_attribute and thought_chunks.");
  }

  /**
   * The trigram flag is read only when migration 011 applies. Migrations
   * run once, so someone who changes OB1_TRGM_INDEX against a database
   * that already has 011 in its ledger and re-runs the migrator gets a
   * clean "skipped, already applied" and no change to the index. That is a
   * silent no-op on an explicit instruction, which is exactly the kind of
   * quiet Daemonic Brain keeps removing — so the two are compared here.
   *
   * This matters more since SMD-944 flipped the default to on: every
   * deployment that applied 011 before then is in the mismatched state by
   * default, with a working `search_thoughts_keyword` that sequentially
   * scans. This check is the only thing that tells them.
   *
   * A warning either way, never a failure: the index changes how fast a
   * pattern match runs, never what it returns. Refusing to serve over it
   * would be absurd.
   */
  const { TRGM_INDEX: wantTrgm } = await import("../../../db/config.mjs");
  // Its validity too (SMD-3146): an INVALID index under the name — a
  // CONCURRENTLY build or drop that did not finish — is present to a
  // name lookup and ignored by the planner, and the CREATE … IF NOT
  // EXISTS below keeps it. Read by name from the catalog, which needs
  // no USAGE on public, in a boundary of its own: a raise here would
  // take every later check with it.
  try {
    const trgmIdx = (await sql.unsafe(`${BUSY_CTE}
            SELECT i.indisvalid AS valid, i.indisready AS ready, ${RUNS_COLUMNS}
              FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              LEFT JOIN busy b ON b.rel = c.oid
             WHERE n.nspname = 'public' AND c.relname = 'idx_thoughts_content_trgm' AND i.indrelid = (SELECT oid FROM thoughts_rel)`)) as { valid: boolean; ready: boolean; runs: { pid: number; by: number[] }[] | null }[];
    const haveTrgm = trgmIdx.length >= 1;
    if (wantTrgm && haveTrgm && !trgmIdx[0].valid && trgmIdx[0].runs) {
      const pids = trgmIdx[0].runs.map((r) => r.pid).join(", ");
      add("trigram index", "warn",
          `enabled, but idx_thoughts_content_trgm is INVALID while an index operation holding thoughts runs now (pid ${pids}), so search_thoughts_keyword sequentially scans meanwhile`,
          `Wait for pid ${pids} to finish, then run preflight again.`);
    } else if (wantTrgm && haveTrgm && !trgmIdx[0].valid) {
      add("trigram index", "warn",
          "enabled, but idx_thoughts_content_trgm is INVALID — a CONCURRENTLY build or drop that did not finish — which the planner ignores, so search_thoughts_keyword sequentially scans",
          "REINDEX INDEX CONCURRENTLY idx_thoughts_content_trgm;  (CREATE … IF NOT EXISTS keeps an INVALID one)");
    } else if (wantTrgm === haveTrgm) {
      add("trigram index", "ok", haveTrgm ? "enabled and present" : "disabled (OB1_TRGM_INDEX=off)");
    } else if (wantTrgm) {
      add("trigram index", "warn",
          "OB1_TRGM_INDEX is on but idx_thoughts_content_trgm does not exist — migration 011 already applied with it off, so the setting is doing nothing and search_thoughts_keyword sequentially scans",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_thoughts_content_trgm ON thoughts USING gin (content gin_trgm_ops);");
    } else {
      add("trigram index", "warn",
          trgmIdx[0].ready ? "idx_thoughts_content_trgm exists but OB1_TRGM_INDEX is off — every capture pays for an index this configuration says it does not want"
            : "idx_thoughts_content_trgm exists (INVALID, not kept up) but OB1_TRGM_INDEX is off — nothing reads it, and nothing will",
          "DROP INDEX CONCURRENTLY IF EXISTS idx_thoughts_content_trgm;  (or set OB1_TRGM_INDEX=on)");
    }
  } catch (e) {
    add("trigram index", "warn", `could not verify: ${(e as Error).message}`, "The catalog reads behind this check need SELECT on pg_index, pg_class, pg_locks and pg_stat_progress_create_index.");
  }

  /**
   * The indexes on thoughts the reads are planned around (SMD-3146): an
   * index the ledger records can still be gone — a CONCURRENTLY build
   * or drop that did not finish
   * (INVALID, which the planner ignores and an IF NOT EXISTS re-run
   * keeps), a drop or rename by hand — and then each read is slower,
   * answers right, and nothing says so. Looked up by name in thoughts'
   * schema, as 100 looks for its own. Whatever holds a name is judged;
   * a name nothing holds is not looked for when the ledger does not
   * record its migration (a plain run applies it — a hole too, which
   * the ledger row, reading the highest number, does not show) or, with
   * no ledger read, when its migration's schema is not here. An
   * INVALID index with a build, reindex or drop of it running, or a
   * session holding thoughts for one, is waited for, never REINDEXed
   * into the queue behind it (a missing or misshapen one gets its
   * statements, which queue behind any such session and then run); an
   * INVALID index on thoughts under another name is a REINDEX's copy
   * or a copy of one of these (dropped) or someone's index (rebuilt).
   * A WARNING: the brain answers, only slower.
   */
  try {
    const [{ present }] = (await sql`SELECT to_regclass('public.thoughts') IS NOT NULL AS present`) as { present: boolean }[];
    if (!present) {
      add("thought indexes", "skip", "not checked — public.thoughts is not there (the schema row says so)");
    } else {
      const [have] = (await sql`
              SELECT 'content_fingerprint' = ANY (a.cols) AS fingerprint, 'derived_from' = ANY (a.cols) AS derived_from, 'supersedes' = ANY (a.cols) AS supersedes,
                     to_regclass('public.ob1_ticket_head') IS NOT NULL AS ticket_head,
                     to_regprocedure('public.ob1_trust_rank(text)') IS NOT NULL AS trust_rank
                FROM (SELECT array_agg(attname::text) AS cols FROM pg_attribute WHERE attrelid = to_regclass('public.thoughts') AND attnum > 0 AND NOT attisdropped) a`) as Record<NonNullable<(typeof THOUGHT_INDEXES)[number]["needs"]>, boolean>[];
      type Run = { pid: number; by: number[] };
      // Constants only: the names below are this file's.
      const named = (await sql.unsafe(`${BUSY_CTE}
              SELECT c.relname AS name, c.relkind::text AS kind, i.indrelid = (SELECT oid FROM thoughts_rel) AS on_thoughts,
                     i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(c.oid) AS def, i.indrelid::regclass::text AS of_table, ${RUNS_COLUMNS}
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_index i ON i.indexrelid = c.oid LEFT JOIN busy b ON b.rel = c.oid
               WHERE n.nspname = 'public' AND c.relname IN (${THOUGHT_INDEXES.map((x) => `'${x.name}'`).join(", ")})`)) as { name: string; kind: string; on_thoughts: boolean | null; valid: boolean | null; ready: boolean | null; def: string | null; of_table: string | null; runs: Run[] | null; on_table: boolean | null }[];
      // Every index on thoughts: one of a shape under another name (the
      // reads take it, nothing need be built), and the INVALID ones.
      const onThoughts = (await sql.unsafe(`${BUSY_CTE}
              SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def, i.indisvalid AS valid, ${RUNS_COLUMNS}
                FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid LEFT JOIN busy b ON b.rel = c.oid
               WHERE i.indrelid = (SELECT oid FROM thoughts_rel)`)) as { name: string; def: string; valid: boolean; runs: Run[] | null; on_table: boolean }[];
      const ours = new Set([...THOUGHT_INDEXES.map((x) => x.name), ...OTHER_ROWS_INDEXES]);
      const problems: string[] = [];
      const waits: string[] = [];
      const steps: string[] = [];
      const older: string[] = [];
      const running: string[] = [];
      const judgedAfter: string[] = [];
      const unrecorded: typeof THOUGHT_INDEXES = [];
      const unledgered: typeof THOUGHT_INDEXES = [];
      const waited = new Set<number>();
      let checked = 0;
      let resolveFirst = false;
      let slower = false;
      const pids = (runs: Run[]) => runs.map((r) => r.pid).join(", ");
      // One wait per pid, with what that pid itself waits on — an idle
      // transaction's snapshot, which a CONCURRENTLY operation waits out.
      const wait = (runs: Run[]) => {
        for (const r of runs) {
          if (waited.has(r.pid)) continue;
          waited.add(r.pid);
          waits.push(`pid ${r.pid}${r.by.length ? ` (itself waiting on pid ${r.by.join(", ")} — as a superuser, a member of pg_read_all_stats or that session's own role, \`SELECT pid, state, xact_start FROM pg_stat_activity WHERE pid IN (${r.by.join(", ")})\` shows it; a session idle in a transaction keeps it waiting until that transaction ends)` : ""}`);
        }
      };
      // A free name to move something out of the way to.
      const movedName = async (name: string) => {
        const taken = new Set(((await sql`SELECT relname FROM pg_class WHERE relname LIKE ${`${name}_moved%`} UNION SELECT typname FROM pg_type WHERE typname LIKE ${`${name}_moved%`}`) as { relname: string }[]).map((r) => r.relname));
        let n = `${name}_moved`;
        for (let k = 2; taken.has(n); k++) n = `${name}_moved${k}`;
        return n;
      };
      for (const x of THOUGHT_INDEXES) {
        const at = named.find((r) => r.name === x.name);
        const isIndex = at !== undefined && (at.kind === "i" || at.kind === "I");
        const shaped = isIndex && at.on_thoughts === true && indexBody(at.def ?? "") === x.body;
        if (shaped && at.valid !== false) { checked++; continue; }
        const needsOk = !x.needs || have[x.needs];
        const recorded = ledgerRead && ledger.has(x.migration);
        // A twin: valid and of the shape under another name, or one
        // being built of it right now (waited for, then renamed in).
        const shapedHere = needsOk ? onThoughts.filter((o) => !ours.has(o.name) && indexBody(o.def) === x.body) : [];
        const twin = shapedHere.find((o) => o.valid) ?? shapedHere.find((o) => o.runs);
        const state = !at ? "missing"
          : !isIndex ? `a relation of kind ${at.kind}`
          : !at.on_thoughts ? `an index on ${at.of_table}`
          : shaped ? `INVALID — a CONCURRENTLY build or drop that did not finish${x.unique ? ", or a unique build that met two rows of one fingerprint" : ""} — which the planner ignores`
          : `of another shape (${at.def}${at.valid === false ? ", and INVALID" : ""})`;
        // The fingerprint's uniqueness: an INVALID index still ready
        // still refuses a second row; gone or not ready, captures and
        // edits still merge under the fingerprint lock, and only a
        // record ingest or a raw write can add one.
        const without = !x.unique ? x.without
          : shaped && at.ready ? `${x.without} (while ready it still refuses a second row of one text)`
          : `${x.without}, and a record ingest or a raw write can add a second row of one text (captures and edits still merge under the fingerprint lock)`;
        if (at?.runs) {
          problems.push(`${x.name} (${x.migration}) is ${state}, while ${at.on_table ? "a session holding thoughts runs an index build or reindex, which a REINDEX of it would queue behind," : "another session builds, reindexes, alters or drops it"} now (pid ${pids(at.runs)})${twin?.valid ? `, and ${twin.name}, of its shape, serves the reads meanwhile` : `, so ${without}`}`);
          wait(at.runs);
          if (!twin?.valid) slower = true;
          continue;
        }
        // Fingerprints held by more than one row — what fails a unique
        // build, a REINDEX, or the migration's own run — counted under a
        // short timeout (the index that would make it cheap is the one
        // not whole); unknown when it runs out.
        let twinsOfText: number | null = null;
        if (x.unique && needsOk && !at?.runs) {
          twinsOfText = await sql.begin(async (tx) => {
            await tx`SET LOCAL statement_timeout = '2s'`;
            const [{ n }] = (await tx`SELECT count(*)::int AS n FROM (SELECT 1 FROM thoughts WHERE content_fingerprint IS NOT NULL GROUP BY content_fingerprint HAVING count(*) > 1) d`) as { n: number }[];
            return n;
          }).catch(() => null);
        }
        const twiceHeld = twinsOfText ? `${twinsOfText} fingerprint${twinsOfText === 1 ? " is" : "s are"} held by more than one row, so a unique build or REINDEX of ${x.name}, or migration ${x.migration}'s own run, fails until each is held by one` : "";
        if (!at && !twin && ledgerRead && !recorded) {
          if (!twinsOfText) { unrecorded.push(x); continue; }
          problems.push(`${x.name} (${x.migration}) is missing and the ledger does not record ${x.migration}; ${twiceHeld}`);
          resolveFirst = true;
          continue;
        }
        if (!at && !needsOk && !ledgerRead) { unledgered.push(x); continue; }
        // What holds the name, cleared first: thoughts' own index
        // dropped; another table's index or a relation that is no index
        // someone else's, renamed out of the way.
        const clear = !at ? "" : isIndex && at.on_thoughts ? `\`DROP INDEX CONCURRENTLY ${x.name};\``
          : `\`ALTER ${at.kind === "c" ? "TYPE" : isIndex ? "INDEX" : "TABLE"} ${x.name} RENAME TO ${await movedName(x.name)};\``;
        if (!needsOk) {
          problems.push(`${x.name} (${x.migration}) is ${state}, and ${NEEDS_WHAT[x.needs!]}, which ${x.migration} also brings, is absent too — ${recorded ? `the ledger records ${x.migration} over a schema from before it` : `${x.migration} has not run here`}`);
          if (clear) steps.push(`${clear}${recorded ? "" : ` — then migration ${x.migration} builds the index`}`);
          if (recorded) older.push(x.migration);
          continue;
        }
        if (twin) {
          problems.push(twin.valid
            ? `${x.name} (${x.migration}) is ${state}, but ${twin.name} is of its shape — the reads take it; the name is what the migrations and this check look for`
            : `${x.name} (${x.migration}) is ${state}, but ${twin.name}, of its shape, is being built now — the reads take it once it is valid, so meanwhile ${without}`);
          if (!twin.valid) slower = true;
          if (twin.runs) wait(twin.runs);
          steps.push(`${clear ? `${clear} then ` : ""}\`ALTER INDEX ${twin.name} RENAME TO ${x.name};\``);
          continue;
        }
        slower = true;
        const create = `CREATE ${x.unique ? "UNIQUE " : ""}INDEX CONCURRENTLY ${x.name} ON thoughts ${x.build};`;
        if (twinsOfText) resolveFirst = true;
        const dupes = x.unique && twinsOfText === null ? ` (a unique build fails while two rows share a fingerprint: ${RESOLVE_TWICE})` : "";
        if (shaped) {
          problems.push(`${x.name} (${x.migration}) is ${state}, so ${without}`);
          steps.push(`\`REINDEX INDEX CONCURRENTLY ${x.name};\` (or \`DROP INDEX CONCURRENTLY ${x.name};\` then \`${create}\`)${dupes} — ${x.migration === "100" ? "100's file refuses an INVALID one, so a run of it stops there until this is done" : `re-applying ${x.migration} does not mend it: its IF NOT EXISTS keeps an INVALID one`}`);
        } else {
          problems.push(at && isIndex && at.on_thoughts
            ? `${x.name} (${x.migration}) is ${state}, which the reads may not take — without it, ${without}`
            : `${x.name} (${x.migration}) is ${state}, so ${without}`);
          steps.push(`${clear ? `${clear} then ` : ""}\`${create}\`${dupes}${!at && !ledgerRead && !x.needs && x.migration !== "001" ? ` (if migration ${x.migration} has not run here, apply it instead: it builds the index)` : ""}`);
        }
        if (twinsOfText) problems.push(twiceHeld);
      }
      // INVALID indexes under other names: one being reindexed or
      // dropped now (a lock on it) is said as running, not warned of (a
      // routine REINDEX of a valid index runs through one); one while a
      // session holds thoughts for an index build — the build's own
      // index, which locks only the table, or a stale one — is said to
      // be judged once that ends; a REINDEX's copy (its base beside it)
      // or a copy of one of the shapes above is dropped; anything else
      // is someone's index, rebuilt.
      for (const o of onThoughts) {
        if (o.valid || ours.has(o.name)) continue;
        if (o.runs) {
          if (o.runs.some((r) => !waited.has(r.pid))) (o.on_table ? judgedAfter : running).push(o.on_table ? o.name : `${o.name} (pid ${pids(o.runs)})`);
        } else if ((/_cc(new|old)\d*$/.test(o.name) && onThoughts.some((b) => b.name === o.name.replace(/_cc(new|old)\d*$/, ""))) || THOUGHT_INDEXES.some((x) => indexBody(o.def) === x.body)) {
          problems.push(`${o.name} is an INVALID copy on thoughts — what a REINDEX CONCURRENTLY, or a build under another name, that did not finish leaves — which no read takes, though while it is ready every write to thoughts still updates it`);
          steps.push(`\`DROP INDEX CONCURRENTLY ${o.name};\``);
        } else {
          problems.push(`${o.name} is INVALID — a CONCURRENTLY build, reindex or drop of it that did not finish — which the planner ignores, though while it is ready every write to thoughts still updates it`);
          steps.push(`\`REINDEX INDEX CONCURRENTLY ${o.name};\` (or, if it is not wanted, \`DROP INDEX CONCURRENTLY ${o.name};\`)`);
        }
      }
      const list = (xs: typeof THOUGHT_INDEXES) => xs.map((x) => `${x.name} (${x.migration})`).join(", ");
      const notes = [
        unrecorded.length ? `not looked for, the ledger not recording their migration (a plain migrate run applies it): ${list(unrecorded)}` : "",
        unledgered.length ? `not looked for, their migration's schema not here and no ledger read to say it ran: ${list(unledgered)}` : "",
        running.length ? `an index operation runs now on ${running.join(", ")}` : "",
        judgedAfter.length ? `judged once the session holding thoughts for an index build or reindex ends (pid ${pids(onThoughts.find((o) => o.on_table)!.runs!)}): ${judgedAfter.join(", ")}` : "",
      ].filter(Boolean).join("; ");
      if (!problems.length) {
        const all = checked ? `${checked === THOUGHT_INDEXES.length ? "all" : `${checked} of`} ${THOUGHT_INDEXES.length} indexes thoughts' reads are planned around are present, valid and of their migrations' shape` : "";
        add("thought indexes", "ok", [all, notes].filter(Boolean).join("; "));
      } else {
        const olderList = [...new Set(older)];
        add("thought indexes", "warn",
            `${slower ? "the reads answer right, only slower: " : ""}${problems.join("; ")}${notes ? `; ${notes}` : ""}`,
            [waits.length ? `First wait for ${waits.join("; and ")} to finish (a build or reindex shows in pg_stat_progress_create_index, a drop or ALTER only in pg_locks).` : "",
             resolveFirst ? `${waits.length ? "Then resolve" : "First resolve"} the fingerprints held twice: ${RESOLVE_TWICE}.` : "",
             steps.length ? `${waits.length || resolveFirst ? "Then run" : "Run"} in psql against the brain's database, as thoughts' owner, one statement at a time (CONCURRENTLY refuses a transaction block, and leaves writes to thoughts running): ${steps.map((st, k) => `${k + 1}) ${st}`).join(" ")}.` : "",
             olderList.length ? `The ledger records ${olderList.join(", ")} but the schema installed is from before ${olderList.length === 1 ? "it" : "them"} (removed from outside the migrations): re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — with the server and every worker stopped; a plain run skips a recorded file.` : "",
             waits.length ? "Then run preflight again: what was waited for has its own remedy once it ends." : ""].filter(Boolean).join(" "));
      }
    }
  } catch (e) {
    add("thought indexes", "warn", `could not verify: ${(e as Error).message}`, "The reads behind this check need USAGE on thoughts' schema and SELECT on pg_class, pg_index, pg_attribute, pg_locks and pg_stat_progress_create_index.");
  }
}
