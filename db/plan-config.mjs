/**
 * plan-config.mjs — what the database is set up and checked by: the HNSW
 * walk's seeded bounds, the search path, memory sizing, the core functions'
 * signatures, and the database-level settings.
 *
 * The bounds migration 014 seeds and the reads of them; the search path a
 * session runs on; the HNSW indexes and filter bitmaps against the memory they
 * need, and 039's remedies, with the migrator's re-run they print
 * (REAPPLY_COMMAND); match_thoughts' ceiling and 037's routing gate; the core
 * functions' signatures, the SQL readers that find which migration last
 * defines a function or a column comment, and the recognisers of a shipped
 * body; and the settings that reach every role and the database's row of them.
 *
 * Moved out of config.mjs (SMD-4745), which imports six of these names back
 * for migrationValues; grants.mjs imports quoteIdent for grantStatements.
 * plan-config.mjs imports nothing. Every image that copies config.mjs copies
 * it beside it: the server's (server-portable/Dockerfile), the migrator's
 * (db/Dockerfile) and the orchestration runner's
 * (deploy/orchestration/runner.Dockerfile).
 */

/**
 * The migrator's re-run, as every remedy that names it prints it — reembed.ts's
 * 021 refusal, preflight's ledger-aware remedies. One spelling (the fourth
 * review pass of SMD-1193 counted seven). Migration 030's own HINT spells it
 * with `<url>` instead, ASCII-only, for Bun's sake.
 */
export const REAPPLY_COMMAND = "cd db && bun migrate.ts --url … --reapply";

/**
 * What migration 014 seeds as the HNSW walk's bounds at database level, and
 * what preflight and the migrator quote when they are missing. These are the
 * measured defaults (014's header); they are NOT an operator setting — an
 * operator tunes with `ALTER DATABASE … SET`, which 014 never overwrites — so
 * there is no environment variable behind them. One definition, because the
 * eighth review pass found the pair written as literals in seven places.
 */
export const HNSW_SEEDS = Object.freeze({
  "hnsw.max_scan_tuples": 100000,
  "hnsw.scan_mem_multiplier": 8,
});
export const HNSW_SEED_MAX_SCAN_TUPLES = HNSW_SEEDS["hnsw.max_scan_tuples"];
export const HNSW_SEED_SCAN_MEM_MULTIPLIER = HNSW_SEEDS["hnsw.scan_mem_multiplier"];
/**
 * The bound names, in the order the remedies print them. Every place that
 * reads, resets or asserts the bounds goes through this list (preflight,
 * dropSchema, the bench, the live and schema tests, the eval), so a third
 * bound added here is checked, reset and reported everywhere at once; the
 * migrator reads the names a migration actually seeds from that migration's
 * own text. Binding this array into Bun.sql needs `sql.array(HNSW_BOUNDS,
 * "TEXT")` — a bare `${HNSW_BOUNDS}` is sent as comma-joined text, which
 * Postgres rejects as a malformed array literal (eleventh review pass).
 */
export const HNSW_BOUNDS = Object.keys(HNSW_SEEDS);

/** A name as an SQL identifier, always quoted — a database's (`open-brain` and `OpenBrain` both need the quotes), a schema's or a tablespace's. */
export function quoteIdent(name) {
  return name == null ? "<database>" : `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * A search_path setting's schemas, in order, as Postgres resolves them — its
 * SplitIdentifierString (SMD-2242, fuzzed against Postgres there). Here, not in
 * server-portable/search-path.ts, which re-exports it: the migrator's image
 * copies db/ files alone, and the migrator (the path it gives 021's
 * transaction) and tier.ts (a list setting a refresh copies) read a path as
 * preflight does (SMD-2247).
 *
 * `current_setting('search_path')` is the session's own text, from the role,
 * the database or the connection. `SET` and `ALTER ROLE … SET` store it
 * re-quoted, but a connection string's `options`, `set_config` and `SET …
 * FROM CURRENT` store it as written, so it is parsed, never echoed. Names are
 * separated by commas; whitespace around each, as scanner_isspace sees it —
 * space, tab, newline, carriage return and form feed, and from PostgreSQL 17
 * vertical tab, nothing outside ASCII, so JavaScript's trim() is wrong here;
 * a quoted name kept as written, `""` inside it a quote; an unquoted name
 * folded A–Z only, as downcase_identifier does in a UTF-8 database. The empty
 * name a `''` path reads back as is dropped — it names no schema — unless
 * `keepEmpty`: in temp_tablespaces, the other quoted list setting Postgres reads this way,
 * `""` is the database's default tablespace, a member of the list. Settings
 * Postgres rejects (`a,,b`, `a b`, an unterminated quote) never reach here: its
 * check hook refuses them on every route. `serverVersionNum` is the server's
 * `server_version_num`.
 */
export function searchPathSchemas(setting, serverVersionNum, keepEmpty = false) {
  const isSpace = (c) =>
    c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || (c === "\v" && serverVersionNum >= 170000);
  const names = [];
  let i = 0;
  while (i < setting.length) {
    while (isSpace(setting[i])) i++;
    let name = "";
    if (setting[i] === '"') {
      for (i++; i < setting.length; i++) {
        if (setting[i] !== '"') name += setting[i];
        else if (setting[i + 1] === '"') { name += '"'; i++; }
        else { i++; break; }
      }
    } else {
      while (i < setting.length && setting[i] !== "," && !isSpace(setting[i])) name += setting[i++];
      name = name.replace(/[A-Z]+/g, (m) => m.toLowerCase());
    }
    while (i < setting.length && setting[i] !== ",") i++;
    i++;
    if (name !== "" || keepEmpty) names.push(name);
  }
  return names;
}

/**
 * The setting without the temp schema, as a search_path value: each name
 * quoted, `pg_temp` dropped by its parsed name — Postgres's own test, so an
 * unquoted `PG_TEMP` and a quoted `"pg_temp"` go and a quoted `"PG_TEMP"`, a
 * schema of that name, stays. `"$user"` quoted is still the role's schema. ""
 * when nothing is left, which set_config takes as the empty path.
 */
function searchPathWithoutTemp(setting, serverVersionNum) {
  return searchPathSchemas(setting, serverVersionNum).filter((s) => s !== "pg_temp").map(quoteIdent).join(", ");
}

/**
 * Set the transaction's search_path to itself without the temp schema: what
 * migrate.ts gives 021's transaction, so that a temp view shadows the claim
 * table (applyShadowed, SMD-1421). The path is read as Postgres reads it,
 * under the server's version (SMD-2247), and set LOCAL, so it ends with the
 * transaction. Returns the path it read. Here rather than in the migrator so
 * that the step itself, not a copy of it, is what db/test-search-path [7] runs
 * against Postgres. Bun.sql only (a tagged-template client), inside a
 * transaction.
 */
export async function setPathWithoutTemp(tx) {
  const [{ path, version }] = await tx`SELECT current_setting('search_path') AS path, current_setting('server_version_num')::int AS version`;
  await tx`SELECT set_config('search_path', ${searchPathWithoutTemp(path, version)}, true)`;
  return path;
}

/**
 * Put public first on the migrating session's search_path, before the
 * migrator creates or reads anything unqualified (SMD-2247). Every migration
 * and the ledger are unqualified, so they land in the first schema on the path
 * and find the first table of a name: with another schema first — the
 * default path's "$user" when a schema is named for the role, a connection
 * string's options=, a role's setting — the build went there, or found
 * another tool's `thoughts` and failed on it, and with no schema on the path
 * at all the ledger's CREATE failed with 3F000. The brain lives in public,
 * where preflight looks, so public goes first and the rest of
 * the path follows in its order, read as Postgres reads it: an extension's
 * schema on it (Supabase's `extensions`) still resolves. Session scope
 * (`set_config(…, false)`), as alignVectorSearchPath's is: it holds for each
 * migration's transaction on this connection, and for this run alone — the
 * server's connection keeps its own path, which preflight's `schema` row
 * judges.
 *
 * Judged first, before the path is touched: `{ refused: "ledger", schema }`
 * where a schema on the path other than public holds this migrator's ledger —
 * `schema_migrations` of its shape, with `name` and `sha256` — and public
 * holds no brain: that ledger and `thoughts` beside it. An empty ledger
 * alone in public, which a first run failed at 001 leaves (and --dry-run did
 * until SMD-2291), is no brain. `viaUser` is true where the schema is the role's own and
 * the path names it as `"$user"`, which the operator does not see spelled. Building on would start a second brain in public. Every schema
 * the path resolves to (current_schemas: those this role may use) is read,
 * not the first ledger a name resolves to, so another tool's
 * `schema_migrations` (Rails', Ecto's: a `version`, no `sha256`) neither
 * hides a brain behind it nor counts as one. This holds where public is
 * first too: a brain behind an empty public refuses.
 *
 * Then, where public is not already the first schema Postgres searches, the
 * path is set, and re-read: `{ refused: "public", missing, role, owner }`
 * where public is still not first — there is no schema public, or this role
 * has no USAGE on it, which Postgres takes as off the path. The path has
 * been set by then, and resolves as before; the migrator exits on the
 * refusal. Otherwise
 * `{ refused: null, was }`: `was` is the path it replaced, or null where
 * public was already first. Catalog reads by pg_class and pg_attribute,
 * which need no privilege on the schema. Bun.sql only (a tagged-template
 * client).
 */
export async function pinPublicFirst(sql) {
  const [state] = await sql`
    SELECT current_setting('search_path') AS path,
           current_setting('server_version_num')::int AS version,
           current_schemas(false)::text[] AS schemas,
           current_user AS "user"`;
  /** This migrator's ledger in `schema`: `schema_migrations` with its two columns. */
  const holdsBrain = async (schema) =>
    (await sql`
      SELECT (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = ${schema} AND c.relname = 'schema_migrations' AND a.attname IN ('name', 'sha256')
                 AND a.attnum > 0 AND NOT a.attisdropped) = 2 AS brain`)[0].brain;
  const publicThoughts = (await sql`SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                                     WHERE n.nspname = 'public' AND c.relname = 'thoughts') AS present`)[0].present;
  if (!(publicThoughts && (await holdsBrain("public")))) {
    for (const schema of state.schemas) {
      if (schema !== "public" && (await holdsBrain(schema))) {
        const viaUser = schema === state.user && searchPathSchemas(state.path, state.version).includes("$user");
        return { refused: "ledger", schema, viaUser };
      }
    }
  }
  if (state.schemas[0] === "public") return { refused: null, was: null };
  const rest = searchPathSchemas(state.path, state.version).filter((s) => s !== "public");
  await sql`SELECT set_config('search_path', ${["public", ...rest].map(quoteIdent).join(", ")}, false)`;
  const [after] = await sql`
    SELECT (current_schemas(false))[1] AS first, to_regnamespace('public') IS NULL AS missing, quote_ident(current_user) AS role,
           (SELECT quote_ident(pg_get_userbyid(datdba)) FROM pg_database WHERE datname = current_database()) AS owner`;
  if (after.first !== "public") return { refused: "public", missing: after.missing, role: after.role, owner: after.owner };
  return { refused: null, was: state.path };
}

/**
 * The bounds as this session sees them: `current_setting` per name, NULL for
 * a placeholder pgvector has not defined yet. One SQL text, with the names
 * inlined as literals (they are this module's constants, not input), so a
 * caller on any client — Bun.sql, the schema suite's brain — can run it with `unsafe`/`query`.
 */
export const BOUNDS_IN_FORCE_SQL =
  `SELECT n AS name, current_setting(n, true) AS value FROM unnest(ARRAY[${HNSW_BOUNDS.map((n) => `'${n}'`).join(", ")}]) AS n`;

/**
 * Bytes one exact page costs a TID bitmap, on a 64-bit server with 8 kB
 * blocks: PostgreSQL 16's tidbitmap.c sizes a PagetableEntry at 48 bytes
 * (block number, flags and five 64-bit words for up to 291 tuples) and
 * tbm_calculate_entries divides work_mem by that plus two pointers. A bitmap
 * over more heap pages than work_mem / 64 goes lossy: the overflow is kept per
 * page, not per row, and every lossy page is rechecked row by row. Another
 * block size or a 32-bit build costs another figure; test-live [40] measures
 * it on the server it runs against.
 */
export const BITMAP_BYTES_PER_PAGE = 64;

/**
 * The least share of heap pages a GIN-routed filter at 037's gate boundary
 * touches, on a heap large enough for the gate. The gate (074) sends a filter
 * to the HNSW walk only when its ROUTE_SAMPLE_PAGES-page sample, drawn again
 * on every call, holds at least 8 hits on at least 3 pages AND puts the filter
 * at ten times v_exact (max(16 x match_count, 1000)). On a heap of 10 x
 * v_exact pages or more the first test binds, and a filter averaging about one
 * match a page takes the GIN route on about half its calls; on a smaller gated
 * heap the third test binds, and the boundary rises to 10 x v_exact / pages
 * matches a page (about 1.2 at the default count on 8,192 pages, more at
 * larger counts). A filter at one match a page, placed at random, touches
 * 1 - 1/e of the pages, so this is a floor. Below the gate's
 * ROUTE_ESTIMATE_MIN_PAGES every filter takes the GIN route, so there it is
 * the whole heap.
 */
export const BITMAP_PAGE_SHARE_GATED = 1 - Math.exp(-1);

/**
 * The valid HNSW indexes over thoughts and thought_chunks a vector search
 * walks (SMD-2871), from preflight's catalog read: each index's name, table,
 * bytes and pg_get_indexdef, the embedding column's width, and whether
 * match_thoughts' body orders its walk by embedding::halfvec (null when it
 * could not be read). 039's header has an operator on a large brain build
 * `<table>_embedding_halfvec_idx` by hand, CONCURRENTLY, and then run 039,
 * which adopts it under the shipped name and drops the vector index there
 * (001's on thoughts, 007's on thought_chunks). In that window both are
 * valid and the walk uses one, so the staging index is left out — but only
 * in the state 039 adopts from and the walk reads: a body ordering by the
 * vector column, an HNSW vector_cosine_ops index over the column under the
 * shipped name, and the staging index of 039's own shape at the column's
 * width. Anywhere else 039 would refuse the staging index (another shape),
 * skip it (the shipped index already 039's), the body walks the staging
 * index itself (it casts), or the walk has no vector index to use now (the
 * shipped name missing, INVALID, partial or another operator class) and the
 * staging index is what 039 puts under the name; so it is counted like any
 * other index. What 039 would build, and what to run before it, is
 * plan039's (SMD-2880).
 */
export function residentIndexes({ indexes, dim, bodyCasts }) {
  const VECTOR = /USING hnsw \(embedding (\w+\.)?vector_cosine_ops\)( WITH \([^)]*\))?$/;
  const HALF = new RegExp(`USING hnsw \\(\\(\\(embedding\\)::(\\w+\\.)?halfvec\\(${dim}\\)\\) (\\w+\\.)?halfvec_cosine_ops\\)$`);
  const staged = bodyCasts === false
    ? indexes.filter((s) => s.name === `${s.table}_embedding_halfvec_idx` && HALF.test(s.def)
        && indexes.some((x) => x.table === s.table && x.name === `${s.table}_embedding_idx` && VECTOR.test(x.def)))
    : [];
  const sum = (xs) => xs.reduce((t, x) => t + x.bytes, 0);
  return { hnswBytes: sum(indexes) - sum(staged), stagedBytes: sum(staged), stagedCount: staged.length, stagedTables: staged.map((s) => s.table) };
}

/**
 * Sizing the server for the table (SMD-1499).
 *
 * - Resident, the warning: the HNSW indexes over thoughts and thought_chunks
 *   are walked on every vector search, and the lever an operator sets is
 *   shared_buffers. The OS page cache serves a walk too, but not as well: on
 *   the ten-million-row bench corpus, with the indexes read into the page
 *   cache before every run, ten connections got about a third of the
 *   throughput they got with the indexes in shared_buffers (SMD-1499's
 *   record). The recommendation is the indexes' size rounded up to 64 MB.
 *   A staging index 039 is about to adopt (residentIndexes says which) is
 *   not in hnswBytes but in stagedBytes and stagedTables: the walk uses the
 *   vector index under the shipped name until 039 swaps the staging one in
 *   (SMD-2871).
 * - Bitmap, information only: a filter's matches are collected one entry per
 *   heap page (BITMAP_BYTES_PER_PAGE). On the custom plans match_thoughts
 *   runs, the bitmap a GIN-routed filter builds is the routing count's, under
 *   `LIMIT v_exact + 1`, so a lossy one rechecks pages only until it has its
 *   rows — little. The bitmap that costs when lossy is a generic-plan GIN
 *   walk's, over every page with a match (up to the whole heap), and whether
 *   match_thoughts takes a generic plan is SMD-1464's to settle; a larger
 *   work_mem moved those plans both ways at ten million rows. So preflight
 *   reports both sizes against work_mem and recommends nothing.
 *
 * Pure: preflight reads the numbers and prints what this returns, and the
 * schema suite holds the arithmetic. Sizes in bytes.
 */
export function memorySizing({ hnswBytes, stagedBytes = 0, stagedTables = [], sharedBuffersBytes, heapBytes, blockSize, workMemBytes }) {
  const MB = 1048576;
  const upTo = (bytes, step) => Math.max(step, Math.ceil(bytes / (step * MB)) * step);
  const heapPages = Math.ceil(heapBytes / blockSize);
  const gated = heapPages >= ROUTE_ESTIMATE_MIN_PAGES;
  const bitmapPages = gated ? Math.ceil(heapPages * BITMAP_PAGE_SHARE_GATED) : heapPages;
  const bitmapBytes = bitmapPages * BITMAP_BYTES_PER_PAGE;
  return {
    resident: { fits: hnswBytes <= sharedBuffersBytes, needBytes: hnswBytes, stagedBytes, stagedCount: stagedTables.length, stagedTables, haveBytes: sharedBuffersBytes, recommend: `${upTo(hnswBytes, 64)}MB` },
    bitmap: { fits: bitmapBytes <= workMemBytes, heapPages, gated, bitmapPages, needBytes: bitmapBytes, wholeHeapBytes: heapPages * BITMAP_BYTES_PER_PAGE, haveBytes: workMemBytes },
  };
}

/** A byte count as a reader wants it in a preflight line: kB under a megabyte, MB under a gigabyte, then GB to one decimal — rounded up, so a size just past a setting never reads as equal to it. */
export function bytesText(bytes) {
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} kB`;
  if (bytes < 1073741824) return `${Math.ceil(bytes / 1048576)} MB`;
  return `${(Math.ceil((bytes * 10) / 1073741824) / 10).toFixed(1)} GB`;
}

/**
 * How a remedy has migration 039 applied, by what the ledger says of it
 * (SMD-2871, SMD-2880), `ledger.state` one of:
 * - "pending": the ledger is read and records neither 039 nor a later file
 *   — a plain migrator run applies the pending files, 039 among them;
 * - "none": no ledger, or one recording nothing — the re-apply, which runs
 *   every file in one transaction after its checks and records them (a plain
 *   run is refused there, SMD-3425);
 * - "recorded": it records 039 — the re-apply, since a plain run skips it;
 * - "hole": it records a later file without 039 (a row removed or misspelt
 *   by hand) — the re-apply, since a plain run would apply 039 alone after
 *   074 and leave two match_thoughts forms, every shorter call then "not
 *   unique";
 * - "unread": it could not be read (`ledger.why` says why, in preflight's
 *   words for ledgerRemedy) — the re-apply, which applies 039 either way;
 * - "locked": its read timed out — a migration or a long transaction holds
 *   it, perhaps 039 itself, so nothing is run: preflight again once released.
 * Never the file by hand: 039 and 074 after it are templates only the
 * migrator fills in. The commands are spelt as REAPPLY_COMMAND spells the
 * re-apply.
 */
export function apply039(ledger = { state: "pending" }) {
  const reapply = `stop the server and every worker, run \`${REAPPLY_COMMAND}\` (it re-runs every migration in one transaction, so 074, the last definer of match_thoughts, runs again after 039), then start them again`;
  switch (ledger.state) {
    case "recorded": return `Re-apply the recorded migrations: ${reapply}.`;
    case "hole": return `The ledger records later migrations but not 039 (a row removed or misspelt by hand), and a plain run would apply 039 alone after 074, leaving two match_thoughts forms: re-apply the recorded migrations instead: ${reapply}.`;
    case "unread": return `Whether 039 is recorded is unknown (${ledger.why ?? "this role cannot read schema_migrations"}), so re-apply the recorded migrations, which applies 039 either way: ${reapply}.`;
    case "locked": return `The ledger is locked (${ledger.why ?? "its read timed out"}): a migration or a long transaction holds it, perhaps 039 itself. Run preflight again once it is released; it will then say how to apply 039.`;
    case "none": return `The ledger records nothing, or there is none, so re-apply the migrations: ${reapply}; with nothing recorded it applies every file, 039 among them, and records each.`;
    default: return "Apply the pending migrations, 039 among them: `cd db && bun migrate.ts --url …`.";
  }
}

/**
 * What migration 039's index swap will do on each table, decided as its DO
 * block decides (SMD-2880), and what an operator runs before it, as
 * statements to paste — 039's header spells them with `{{EMBEDDING_DIM}}`,
 * which only the migrator fills in. `pairs` is one entry a table: the
 * index under the shipped name and the one under the staging name, each
 * `{ def, valid }` (pg_get_indexdef, indisvalid) or null, and `exists:
 * false` for a table that is not there (no statement names it). Per table:
 * - the shipped name holding 039's shape at `dim`: 039 skips the table;
 * - a valid halfvec index of another shape there: 039 stops on it, so it is
 *   replaced first — the staging index built (or one of 039's shape kept),
 *   and once that build has finished, the shipped one dropped and the
 *   staging one renamed onto the name;
 * - a valid staging index of another shape: 039 stops on it, so it is
 *   dropped first;
 * - a free shipped name: filled first, by renaming a staging index of 039's
 *   shape onto it or building one under it CONCURRENTLY (an INVALID staging
 *   index dropped before) — a re-apply, the one run a schema with no ledger
 *   takes (SMD-3425), re-runs 001's and 007's CREATE INDEX ahead of 039 and would build a
 *   vector index there inside its transaction, then 039 its own;
 * - beside anything else under the name, 039 swaps the staging index in:
 *   adopting one of its shape, or building one inside its transaction,
 *   holding writers — on a table past a million vectors built first,
 *   CONCURRENTLY, after an INVALID staging index is dropped.
 * The first steps are needed on any brain, the builds only on a large
 * table. `steps` is the text, grouped by table, each with its reason and the
 * statements numbered ("" when nothing is to run first); `first` and `large`
 * the statements; `swaps` the tables where 039 swaps a staging index in.
 */
export function plan039({ pairs, dim }) {
  const HALF = new RegExp(`USING hnsw \\(\\(\\(embedding\\)::(\\w+\\.)?halfvec\\(${dim}\\)\\) (\\w+\\.)?halfvec_cosine_ops\\)$`);
  const exact = (x) => x?.valid === true && HALF.test(x.def);
  const groups = [];
  let swaps = 0;
  for (const { table: t, shipped, staging, exists } of pairs) {
    const ship = `${t}_embedding_idx`;
    const stage = `${t}_embedding_halfvec_idx`;
    const create = (name) => `CREATE INDEX CONCURRENTLY ${name} ON ${t} USING hnsw ((embedding::halfvec(${dim})) halfvec_cosine_ops);`;
    if (exists === false || exact(shipped)) continue;
    const g = { table: t, first: [], large: [], why: [], whyLarge: "" };
    groups.push(g);
    if (shipped?.valid === true && shipped.def.includes("halfvec")) {
      g.why.push(`${ship} is a halfvec index of another shape, which 039 stops on: replacing it drops its own settings`);
      if (!exact(staging)) g.first.push(...(staging ? [`DROP INDEX CONCURRENTLY ${stage};`] : []), create(stage), { built: true });
      g.first.push(`DROP INDEX CONCURRENTLY ${ship};`, `ALTER INDEX ${stage} RENAME TO ${ship};`);
      continue;
    }
    if (staging?.valid === true && !exact(staging)) { g.why.push(`${stage} is of another shape, which 039 stops on`); g.first.push(`DROP INDEX CONCURRENTLY ${stage};`); }
    if (!shipped) {
      if (exact(staging)) { g.why.push(`${ship} is missing and ${stage}, of 039's shape, is built`); g.first.push(`ALTER INDEX ${stage} RENAME TO ${ship};`); }
      else {
        g.why.push(`${ship} is missing, and a re-apply would build a vector index there first (001's or 007's CREATE INDEX), then 039 its own`);
        g.first.push(...(staging?.valid === false ? [`DROP INDEX CONCURRENTLY ${stage};`] : []), create(ship));
      }
      continue;
    }
    swaps++;
    if (exact(staging)) continue;
    g.whyLarge = staging?.valid === false ? `${stage} is INVALID (an interrupted build), and 039 would build it again inside its transaction` : `039 would build ${stage} inside its transaction`;
    if (staging?.valid === false) g.large.push(`DROP INDEX CONCURRENTLY ${stage};`);
    g.large.push(create(stage));
  }
  // Numbered across the remedy; a { built } marker is a wait before the next statement.
  let n = 0;
  const render = (xs) => xs.map((x, i) => (typeof x !== "string" ? "" : `${i === 0 ? "" : " "}${++n}) ${typeof xs[i - 1] === "object" ? "once that build has finished without error (an interrupted one leaves the index INVALID), " : ""}\`${x}\``)).join("");
  const strings = (xs) => xs.filter((x) => typeof x === "string");
  const first = groups.flatMap((g) => strings(g.first));
  const large = groups.flatMap((g) => g.large);
  const creates = [...first, ...large].filter((x) => x.startsWith("CREATE")).length;
  const builds = large.filter((x) => x.startsWith("CREATE")).length;
  if (!first.length && !large.length) return { steps: "", swaps, first, large };
  const intro = "Run these in psql against the brain's database, as the tables' owner (the role the migrator connects as), one statement at a time (CONCURRENTLY refuses a transaction block). "
    + (creates ? "Before each CREATE INDEX, size the memory in that session: about 2.5 KB a vector in the table (`SELECT count(embedding) FROM <table>`), as `SET maintenance_work_mem = '<size>';`. " : "");
  const anyBrain = groups.filter((g) => g.first.length).map((g) => `on ${g.table} (${g.why.join(", and ")}): ${render(g.first)}`);
  const largeTables = groups.filter((g) => g.large.length).map((g) => `on ${g.table} (${g.whyLarge}): ${render(g.large)}`);
  const steps = intro
    + (anyBrain.length ? `On any brain, first — ${anyBrain.join("; ")}. ` : "")
    + (largeTables.length ? `${anyBrain.length ? "Then, where" : "Where"} the table holds more than a million vectors — ${largeTables.join("; ")}; on a smaller table the migrator builds ${builds > 1 ? "them" : "it"} inside its transaction, holding writers, in the migrating role's maintenance_work_mem (\`ALTER ROLE <role> SET maintenance_work_mem = '<size>'\`, RESET after). ` : "");
  return { steps, swaps, first, large };
}

/**
 * The walk index row's remedy (SMD-2880): plan039's steps, then 039 applied
 * the way the ledger calls for. A locked ledger is waited out, steps and
 * all: 039 may be what holds it. Where the body already casts and the steps
 * leave 039's shape under every name, 039 has nothing left to do, so no
 * stop of the server is asked for. Pure text, so the schema suite holds
 * every branch's wording.
 */
export function walkRemedy({ ledger, plan, bodyCasts = false }) {
  if (ledger?.state === "locked") return apply039(ledger);
  if (bodyCasts && plan.swaps === 0 && plan.large.length === 0 && plan.first.length > 0) return `${plan.steps}Then run preflight again: with the body casting and 039's shape under every name, 039 has nothing left to do.`;
  return `${plan.steps}${apply039(ledger)}`;
}

/**
 * Preflight's two SMD-1499 rows from memorySizing's result: their status,
 * detail and remedy, as text, so test-schema holds every branch's wording —
 * the resident warning's included, which no live test can reach (a pool
 * cannot be lowered for one database). `vector index memory` is a warning
 * (a managed platform may not let the operator change the setting), with the
 * size to set and the way back if postgres then will not start; `filter
 * bitmap memory` is information only, always ok, and recommends nothing.
 * `ledger` picks how a remedy has 039 applied (SMD-2871, SMD-2880:
 * apply039's states), and `plan`, plan039's result, the steps before it and
 * how many staging indexes it swaps in — the walk index row's own.
 */
export function memoryRows(s, { ledger = { state: "pending" }, plan = { steps: "", swaps: 0 } } = {}) {
  const r = s.resident;
  const b = s.bitmap;
  const n = (x) => x.toLocaleString("en-US");
  // SMD-2871: said whenever one was left out, by name, so the size is never read as every index there is.
  const names = (tables, suffix) => tables.map((t) => `${t}${suffix}`).join(" and ");
  const many = r.stagedCount > 1;
  const staged = r.stagedCount === 0 ? "" : `. Not counted: ${names(r.stagedTables, "_embedding_halfvec_idx")} (${bytesText(r.stagedBytes)}), ${many ? "staging indexes" : "a staging index"} 039 will adopt; match_thoughts still orders its walk by the vector column, so searches use ${names(r.stagedTables, "_embedding_idx")} until 039 swaps ${many ? "the staging indexes" : "the staging index"} in. Run preflight again after 039`;
  // The warning's remedy has 039 applied before sizing, the way the walk
  // index row does: plan039's steps first, then the migrator, as the ledger
  // calls for.
  const swapped = Math.max(plan.swaps, r.stagedCount) === 1 ? "the staging index" : "the staging indexes";
  const lead = r.stagedCount > 0 ? `039 is about to swap ${swapped} in, which changes the size, so apply it before sizing. ${ledger.state === "locked" ? "" : plan.steps}${apply039(ledger)} Size only if a fresh run after 039 still warns (the size below is for the indexes as they stand). ` : "";
  const resident = r.needBytes === 0
    ? { name: "vector index memory", status: "ok", detail: "no valid HNSW index on thoughts or thought_chunks, so nothing for shared_buffers to hold (the walk index check says whether one is missing)" }
    : r.fits
    ? { name: "vector index memory", status: "ok", detail: `the HNSW indexes (${bytesText(r.needBytes)}) fit shared_buffers (${bytesText(r.haveBytes)})${staged}` }
    : {
        name: "vector index memory",
        status: "warn",
        detail: `the HNSW indexes over thoughts and thought_chunks are ${bytesText(r.needBytes)} and shared_buffers is ${bytesText(r.haveBytes)}: a vector search walks an index the buffer pool cannot hold. The OS page cache serves the walk, but not as well — at ten million rows, with the indexes read into the page cache, ten concurrent searches got about a third of the throughput they got with the indexes in shared_buffers (SMD-1499)${staged}`,
        fix: `${lead}Where the host has that much memory free beyond the servers: as a superuser, ALTER SYSTEM SET shared_buffers = '${r.recommend}'; then restart postgres (on the compose stack \`compose restart postgres\`; the setting is kept in the data directory), or set it in the platform's parameter group; more for the hot heap if there is room. If postgres then will not start (the host could not give it the memory), take the line back out of the data directory and start it again: \`compose run --rm --no-deps --entrypoint sh postgres -c "sed -i '/^shared_buffers/d' \\$PGDATA/postgresql.auto.conf"\`, then \`compose start postgres\`.`,
      };
  let detail;
  if (b.heapPages === 0) {
    detail = "the thoughts heap is empty, so no filter builds a bitmap";
  } else {
    const route = b.gated
      ? `a filter at 037's gate boundary (about one match a heap page on a large heap; more on one under ten times v_exact pages, or at a larger match count) touches at least ${n(b.bitmapPages)} of the thoughts heap's ${n(b.heapPages)} pages`
      : `on a heap under ${n(ROUTE_ESTIMATE_MIN_PAGES)} pages every filter takes the GIN route, the broadest touching ${b.heapPages === 1 ? "its one page" : `up to all ${n(b.heapPages)} of its pages`}`;
    const routeBitmap = b.fits
      ? `its routing count's bitmap (${bytesText(b.needBytes)}) fits work_mem (${bytesText(b.haveBytes)})`
      : `its routing count's bitmap (${bytesText(b.needBytes)}) passes work_mem (${bytesText(b.haveBytes)}) and goes lossy, which costs little: under LIMIT v_exact + 1 it rechecks pages only until it has its rows`;
    const wholeFits = b.wholeHeapBytes <= b.haveBytes;
    const generic = b.gated
      ? `; a generic-plan GIN walk's bitmap can cover the whole heap (${bytesText(b.wholeHeapBytes)}, ${wholeFits ? "within" : "past"} work_mem)`
      : "";
    detail = `${route}: ${routeBitmap}${generic}`;
  }
  const bitmap = {
    name: "filter bitmap memory",
    status: "ok",
    detail: `${detail}. Information only: whether match_thoughts takes a generic plan is SMD-1464's to settle, and at ten million rows a larger work_mem moved those plans both ways, so nothing here recommends raising it`,
  };
  return [resident, bitmap];
}

/**
 * match_thoughts clamps match_count to this INSIDE the function (migration
 * 014, templated as {{MATCH_COUNT_CEILING}}). 500 was set to cover every
 * caller the repo had: enhanced-mcp asked for up to 500 under a date filter
 * and rest-api up to 200, both retired since (SMD-1931), and agent-memory-api
 * up to 200, the agent-memory plugin since SMD-2690, which asks search_thoughts
 * for at most 100. The bound is kept for direct SQL and community callers, as
 * the bench measures it. The servers' own search_thoughts tools
 * clamp their `limit` to 100 separately — a tool-level choice about what to
 * hand a model, not this cost bound. The bench measures asked-500.
 */
export const MATCH_COUNT_CEILING = 500;

/**
 * The gate on match_thoughts' routing count (migration 037, SMD-1463). Every
 * filtered call used to open with the capped GIN collection — `SELECT id …
 * WHERE metadata @> filter … LIMIT v_exact + 1` — and GIN builds its whole
 * bitmap before the LIMIT can stop anything, so that statement cost the
 * number of MATCHING rows (~50 ns each: 25–27 ms at 50% of a million rows, 240
 * at 50% of ten million) before the walk began. 037 samples the heap first —
 * ROUTE_SAMPLE_PAGES pages, read since 038 as eight TID range probes — eight
 * page reads whatever the heap holds, ~0.05 ms with one row a page and ~0.3
 * at the shipped width (037's TABLESAMPLE SYSTEM decided page by page
 * over the whole heap and cost ~2 ns a heap page besides, a millisecond at
 * ten million rows; 038's header, SMD-1526) — and skips the collection when
 * the sample says the filter is
 * far too broad for the exact branch. The sample runs only on a heap of at
 * least ROUTE_ESTIMATE_MIN_PAGES pages (64 MB; some 160,000 rows at the
 * bench's width, fewer with long content): under that the whole bitmap costs
 * a few milliseconds at worst and the sample would be paid on every filtered
 * call for nothing. Both are templated into the file so the header, the bench
 * and the tests cannot disagree about them; a suite lowers the floor to reach
 * the gate on a small table (SchemaOptions.routeEstimateMinPages). Not an
 * operator knob — the exact branch's threshold and the walk's bounds are the
 * tuning surface, and the gate's job is to leave them alone.
 */
export const ROUTE_SAMPLE_PAGES = 8;
export const ROUTE_ESTIMATE_MIN_PAGES = 8192;

/**
 * The two search functions' signatures, as regprocedure text — the forms the
 * servers call. Migration 020 (SMD-945) gave both two defaulted parameters,
 * `recency_weight` and `half_life_days`, by DROPPING the earlier form first: a
 * 6-argument match_thoughts beside the 4-argument one makes every 4-argument
 * call fail with "function is not unique", the ambiguity 004's header names
 * for upsert_thought. Written once here because a dozen places resolve a
 * function by signature — `dropSchema`, extractBody, preflight's catalog
 * reads, the test fixtures' ALTER FUNCTION — and a stale copy in any of them
 * goes on resolving a function that no longer exists. `float` and `int` are the
 * aliases regprocedure accepts; `vector` needs no typmod (not part of the
 * signature).
 */
export const MATCH_THOUGHTS_SIGNATURE = "match_thoughts(vector, float, int, jsonb, float, float, text)";
/**
 * 020's form, the one 074 (SMD-1724) replaced with a seventh, defaulted
 * `min_trust`: what a brain at 073 still carries, what preflight probes for to
 * name 074 as the missing file.
 */
export const MATCH_THOUGHTS_SIGNATURE_6 = "match_thoughts(vector, float, int, jsonb, float, float)";
/** search_thoughts_keyword since 074: 012's four arguments and `p_min_trust`. */
export const SEARCH_THOUGHTS_KEYWORD_SIGNATURE = "search_thoughts_keyword(text, int, int, jsonb, text)";
/**
 * 075 (SMD-1724): an 8-argument form of each with `min_trust` and every
 * argument required, BESIDE the 7-argument form the servers call (which
 * passes no min_trust) — not a defaulted eighth with the shorter form
 * dropped, which 059's LANGUAGE sql body would make ambiguous on --reapply.
 * Both are shipped; the constants name the 8-argument bodies, the _7 the
 * forms the stores call.
 */
export const SEARCH_THOUGHTS_HYBRID_SIGNATURE = "search_thoughts_hybrid(vector, text, float, int, jsonb, float, float, text)";
export const SEARCH_THOUGHTS_CURRENT_SIGNATURE = "search_thoughts_current(vector, text, float, int, jsonb, float, float, text)";
export const SEARCH_THOUGHTS_HYBRID_SIGNATURE_7 = "search_thoughts_hybrid(vector, text, float, int, jsonb, float, float)";
export const SEARCH_THOUGHTS_CURRENT_SIGNATURE_7 = "search_thoughts_current(vector, text, float, int, jsonb, float, float)";
/**
 * update_thought's signature since migration 061 (SMD-1731): an eleventh,
 * defaulted parameter, `p_lineage`, the lineage envelope {chunks, metadata}
 * naming the recipes of the windows and the tags an edit carries — after
 * 046's tenth, `p_event`, the write event {stance, cites, valid_from,
 * valid_until, trust, actor_kind} the append stamps on the row, 032's ninth,
 * `p_provenance`, the envelope that sets or clears `supersedes` and
 * `derived_from`, and 021's eighth, `p_embedding_model`, the model that
 * produced the vector being written. Each dropped the form before it first,
 * for the reason above: CREATE OR REPLACE with a new parameter leaves the old
 * form beside it, and every call with fewer arguments is then "function is
 * not unique". reembed.ts resolves the body it will call by this text (for
 * 018's sentinel), and preflight's `edit signature` check reads the forms
 * beside it.
 */
export const UPDATE_THOUGHT_SIGNATURE = "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)";
/**
 * 046's form, the one 061 replaced: what a brain at 060 still carries, what
 * reembed.ts and preflight probe for to name 061 as the missing file.
 */
export const UPDATE_THOUGHT_SIGNATURE_10 = "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb)";
/**
 * 032's form, the one 046 replaced: what a brain at 044 still carries, what
 * reembed.ts probes for to name 046 as the missing file, and what a test that
 * stops at 032 or 033 reads. One spelling (sixth review pass: three). Every
 * type in both signatures is unparameterised — preflight's `edit signature`
 * counts the commas for the arity, and a `vector(1024)` or `numeric(10,2)`
 * here would count one too many.
 */
export const UPDATE_THOUGHT_SIGNATURE_9 = "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb)";
/**
 * The forms 020, 021, 032, 046, 061 and 074 dropped. Still owned: a bench's
 * "before" arm re-applies 014 or 017, and a test re-applies 012, 018, 019,
 * 021, 032, 033, 041, 046, 055 or 060, re-creating them, so a schema reset
 * must drop them too.
 */
export const SUPERSEDED_SIGNATURES = Object.freeze([
  "match_thoughts(vector, float, int, jsonb)",
  MATCH_THOUGHTS_SIGNATURE_6,
  "search_thoughts_keyword(text, int, int, jsonb)",
  "search_thoughts_hybrid(vector, text, float, int, jsonb)",
  "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb)",
  "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text)",
  UPDATE_THOUGHT_SIGNATURE_9,
  UPDATE_THOUGHT_SIGNATURE_10,
]);

/** A character that can open a SQL comment (`--`, `/*`), literal (`'`, `$tag$`) or quoted name: sqlMasked copies the text between them whole. */
const SQL_SPECIAL = /[-\/'"$]/g;
/**
 * `s` with each SQL comment, string literal (plain, E'…') and dollar-quoted
 * body blanked — a literal left as `''` — in ONE left-to-right pass, so
 * whichever opens first wins: a `$tag$` inside a comment or a literal opens no
 * body, and a `--` or slash-star inside a literal or a body opens no comment.
 * A body is blanked whole: a CREATE inside a DO block or a function is not one
 * of the file's statements. Quoted identifiers are kept, and so are the length
 * and the newlines, so an offset or a line in the result is one in the source.
 * Stripped in three passes instead — bodies, then block comments, then line
 * comments — the `$touch$` in a comment of migration 108 opened a body that
 * ran to the next `$touch$`, 104 lines on, and hid 108's CREATE of
 * ob1_rebuild_source_gate_for_types from check 7 (SMD-3330); check 41's own
 * copy had the same flaw (SMD-3302). Read by ownedFunctionsIn,
 * ownedColumnCommentsIn and check 41's names.
 */
export function sqlMasked(s) {
  const blank = (x) => x.replace(/[^\n]/g, " ");
  let out = "", i = 0;
  while (i < s.length) {
    const c = s[i], d = s[i + 1];
    let stop = -1, literal = false;
    if (c === "-" && d === "-") { const e = s.indexOf("\n", i); stop = e < 0 ? s.length : e; }
    else if (c === "/" && d === "*") {
      let depth = 0, j = i;
      for (; j < s.length; j++) {
        if (s[j] === "/" && s[j + 1] === "*") { depth++; j++; }
        else if (s[j] === "*" && s[j + 1] === "/") { j++; if (--depth === 0) { j++; break; } }
      }
      stop = Math.min(j, s.length);
    } else if (c === "'") {
      const escapes = /[Ee]/.test(s[i - 1] ?? "") && !/[\w$]/.test(s[i - 2] ?? "");
      let j = i + 1;
      for (; j < s.length; j++) {
        if (escapes && s[j] === "\\") { j++; continue; }
        if (s[j] === "'") { if (s[j + 1] === "'") { j++; continue; } break; }
      }
      stop = Math.min(j + 1, s.length); literal = true;
    } else if (c === '"') { const e = s.indexOf('"', i + 1); out += s.slice(i, e < 0 ? s.length : e + 1); i = e < 0 ? s.length : e + 1; continue; }
    else if (c === "$" && !/[\w$]/.test(s[i - 1] ?? "")) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(s.slice(i, i + 64))?.[0];
      if (tag) { const e = s.indexOf(tag, i + tag.length); stop = e < 0 ? s.length : e + tag.length; literal = true; }
    }
    if (stop < 0) {
      // Up to the next character that can open a comment, literal or quote, in one copy.
      SQL_SPECIAL.lastIndex = i + 1;
      const next = SQL_SPECIAL.exec(s)?.index ?? s.length;
      out += s.slice(i, next); i = next; continue;
    }
    const body = blank(s.slice(i, stop));
    out += literal && body.length >= 2 ? "''" + body.slice(2) : body;
    i = stop;
  }
  return out;
}

/**
 * The functions the core migrations define, each with the file that last
 * defines it (SMD-1250). `files` is the migrations as [name, text] pairs in
 * apply order — read by the caller, since the server imports this module
 * and it reads no file. A statement at the start of a line, read off
 * sqlMasked's one left-to-right pass, so a header quoting one is not it
 * (test-schema [10]'s rule), a CREATE inside a body (a DO block's) is not a
 * definition, and a `$tag$` in a comment hides nothing after it (SMD-3330).
 * Read from the files, never typed: a list would lag the next migration.
 * scripts/check-consistency.ts check 7 fails a vendored file that redefines
 * or drops one of these; test-schema [31] holds the set to what preflight's
 * remedies name.
 */
export function ownedFunctionsIn(files) {
  const owned = new Map();
  for (const [name, text] of files) {
    for (const m of sqlMasked(text).matchAll(/^\s*CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gim)) owned.set(m[1].toLowerCase(), name);
  }
  return owned;
}

/**
 * The statement shapes that redefine, remove or re-comment the function `fn`,
 * at the start of a line (a blockquote prefix allowed, a `--` comment not),
 * any case, the name bare or schema-qualified, quoted or not — the quoting a
 * Supabase dashboard export or `supabase db diff` emits (first review pass) —
 * and the name on the line after the keyword (fourth pass), which is why the
 * regex is multiline and tested against a whole text, not a line. PROCEDURE
 * and ROUTINE too: a procedure shares pg_proc's namespace with a function of
 * the same name and argument types. check 7 tests every vendored file against
 * this; test-schema [31] tests the fixed enhanced-thoughts file against it.
 */
export const coreFunctionStatement = (fn) =>
  new RegExp(String.raw`^[ \t]*(?:>[ \t]*)*(?:(?:CREATE(?:\s+OR\s+REPLACE)?|DROP|ALTER)\s+(?:FUNCTION|PROCEDURE|ROUTINE)|COMMENT\s+ON\s+(?:FUNCTION|PROCEDURE|ROUTINE))\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"?public"?\.)?"?${fn}"?\s*(?:\(|;|\bIS\b|$)`, "im");

/**
 * The columns of `thoughts` whose COMMENT a core migration writes, each with
 * the file that last writes it (SMD-1250, fourth review pass). 021 and 025
 * put a data contract in a column comment (the SMD-1052 rule), and upstream's
 * provenance-chains schema carried a `COMMENT ON COLUMN thoughts.derived_from`
 * that would have overwritten 025's — the one thing that file did do
 * silently, its function bodies having failed on the return type. Same
 * reading as ownedFunctionsIn: sqlMasked's one pass, start of line.
 */
export function ownedColumnCommentsIn(files) {
  const owned = new Map();
  for (const [name, text] of files) {
    for (const m of sqlMasked(text).matchAll(/^\s*COMMENT\s+ON\s+COLUMN\s+(?:public\.)?thoughts\.([a-z_][a-z0-9_]*)\s+IS\b/gim)) owned.set(m[1].toLowerCase(), name);
  }
  return owned;
}
/** The statement that re-comments `thoughts.col`, at the start of a line, any case, quoted or schema-qualified or not. */
export const coreColumnCommentStatement = (col) =>
  new RegExp(String.raw`^[ \t]*(?:>[ \t]*)*COMMENT\s+ON\s+COLUMN\s+(?:"?public"?\.)?"?thoughts"?\."?${col}"?\s*(?:\bIS\b|$)`, "im");

/**
 * How preflight recognises the shipped upsert_thought bodies where no sentinel
 * declares them (SMD-1250). A CREATE OR REPLACE from outside the migrations —
 * a vendored schema, the getting-started guide pasted again, an earlier
 * migration re-applied by hand — replaces a body without an error when the
 * signature matches, and 005 predates the sentinel convention while 025 kept
 * 022's sentinel rather than adding one. Each regex is the one clause that
 * migration added and no earlier body has: 005 refuses a non-object payload;
 * 025 writes the provenance envelope. test-schema [31] holds each against the
 * body it names and against the body before it. 033 declares itself with a
 * sentinel of its own, `ob1:capture-takes-fingerprint-lock`, and 035 — the
 * last definer of both forms — with `ob1:re-capture-writes-no-provenance` in
 * the 3-argument body; both read inline as 022's is. The two regexes still
 * tell which earlier body an unlocked one is.
 */
export const UPSERT_TWO_ARG_SHIPPED_RE = /jsonb_typeof\(p_payload\)\s*<>\s*'object'/;
export const UPSERT_THREE_ARG_SHIPPED_RE = /p_payload\s*->\s*'derived_from'/;
/**
 * Two more, from the fourth review pass, which installed upstream's files on
 * a real brain: 015's release_thought and release_claims_for_worker clear the
 * lease (`ttl_expires_at = NULL`) as 015's CHECK requires — upstream's
 * release_thought leaves it set, so every worker release fails the
 * constraint, and its release_claims_for_worker deletes the rows instead;
 * 024's thought_stats_summary unnests topics only when they are an array —
 * the recipe's body it came from raises on a null element.
 */
export const RELEASE_SHIPPED_RE = /ttl_expires_at\s*=\s*NULL/;
export const THOUGHT_STATS_SHIPPED_RE = /jsonb_typeof\(metadata\s*->\s*'topics'\)/;

/**
 * `pg_settings.source` values under which a setting reaches EVERY role in the
 * database — the server's configuration (postgresql.conf and ALTER SYSTEM both
 * report 'configuration file'; a managed parameter group, the command line,
 * the environment likewise server-wide) or the database itself. 'global' and
 * 'override' are internal sources kept for completeness. A role-level value
 * ('user', 'database user') reaches one role, and a session value nobody else;
 * neither is a reason for 014 to skip seeding the database-level default,
 * which sits BELOW a role's value in precedence and ABOVE the server's — so
 * seeding over a role-level value undoes nothing, and seeding over ALTER
 * SYSTEM would silently undo it (tenth review pass). One limit: the migrating
 * session sees server configuration as of its connect, so an ALTER SYSTEM that
 * has not been reloaded looks unset and is seeded over; reload before
 * migrating (deploy/.env.example says so).
 */
export const SHARED_SETTING_SOURCES = ["environment variable", "configuration file", "command line", "global", "override", "database"];

/**
 * The database-level settings row for the current database, as `setconfig`
 * (`name=value` strings). One text because the tenth review pass found it
 * written five times in three idioms. Parse with parseSetConfig.
 */
export const DB_LEVEL_SETTINGS_SQL =
  "SELECT s.setconfig AS cfg FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase WHERE d.datname = pg_catalog.current_database() AND s.setrole = 0";

/** `["a=1","b=x"]` → `{a: "1", b: "x"}`; a value may itself contain `=`. */
export function parseSetConfig(cfg) {
  const out = {};
  for (const kv of cfg ?? []) {
    const eq = kv.indexOf("=");
    if (eq > 0) out[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return out;
}

/**
 * Make the bare `vector` type resolve for THIS session, when pgvector is
 * installed into a schema that is not on the connection's search_path.
 *
 * `CREATE EXTENSION IF NOT EXISTS vector` finds an extension already installed
 * elsewhere and does nothing, and then `vector(N)` and `vector_cosine_ops` do
 * not resolve — the `type "vector" does not exist` error on a database that
 * demonstrably has pgvector (Supabase's `extensions` schema, and several managed
 * providers, ship it this way; upstream #319). The migration chain is ours, so
 * the fix is: resolve the extension's schema and append it to the session's
 * search_path, once, before any migration runs. One place covers every
 * migration, where schema-qualifying spreads across 001, 002, 014, 019, 020,
 * 021 and every future one and fails the same way at the first missed site.
 *
 * This changes only the calling SESSION (`set_config(..., false)` is session
 * scope and survives into each later transaction on the same connection); it
 * does not `ALTER DATABASE` or `ALTER ROLE`, so it leaves no persistent change
 * on the caller's database — the running server's own connection is a separate
 * session, and preflight's `vector extension` check is what names the persistent
 * fix (ALTER ROLE / ALTER DATABASE) for that. Appending a schema at the END of
 * the path can only make more names resolve, never shadow one that already did.
 *
 * A no-op in the normal case: on a database where `vector` already resolves the
 * query returns no row, and where pgvector is not installed at all it also
 * returns none (migration 001 then creates it into the first schema on the
 * path). Returns the schema it added, or null.
 *
 * Bun.sql only (a tagged-template client); the schema suite's brains, which
 * create pgvector in `public` through the migrations, do not need this.
 */
export async function alignVectorSearchPath(sql) {
  const rows = await sql`
    SELECT n.nspname AS schema
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = 'vector' AND to_regtype('vector') IS NULL`;
  const schema = rows[0]?.schema ?? null;
  if (schema) {
    await sql`SELECT set_config('search_path', current_setting('search_path') || ', ' || quote_ident(${schema}), false)`;
  }
  return schema;
}
