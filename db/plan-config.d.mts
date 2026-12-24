/**
 * plan-config.d.mts — types for plan-config.mjs.
 *
 * plan-config.mjs is plain JavaScript because it moved out of config.mjs
 * unchanged (SMD-4745). A TypeScript consumer would see `any`, which
 * `tsc --noEmit` rejects under `noImplicitAny`; this file is the missing half.
 * CI's typecheck reads this file, not plan-config.mjs, so a name declared here
 * and missing there passes it — a static import of the name then fails when
 * its module loads, a dynamic one only when the value is used — and a declared
 * type is never checked against the code.
 */

/** The migrator's re-run, as every remedy that names it prints it. */
export const REAPPLY_COMMAND: string;

/** What migration 014 seeds as the HNSW walk's bounds, by setting name; tuned with ALTER DATABASE, not here. */
export const HNSW_SEEDS: Readonly<Record<string, number>>;
export const HNSW_SEED_MAX_SCAN_TUPLES: number;
export const HNSW_SEED_SCAN_MEM_MULTIPLIER: number;
/** The bound names, in remedy order. Bind into Bun.sql with sql.array(HNSW_BOUNDS, "TEXT"). */
export const HNSW_BOUNDS: string[];
/** A name (a database's, a schema's, a tablespace's) as an SQL identifier, always quoted. */
export function quoteIdent(name: unknown): string;
/** A search_path setting's schemas, in order, as Postgres resolves them; `serverVersionNum` is `server_version_num` (17 counts a vertical tab as whitespace); `keepEmpty` keeps a `""` entry (temp_tablespaces' default tablespace). */
export function searchPathSchemas(setting: string, serverVersionNum: number, keepEmpty?: boolean): string[];
/** Set the transaction's search_path to itself without the temp schema (dropped by parsed name, each name quoted), LOCAL; returns the path it read. */
export function setPathWithoutTemp(tx: import("bun").SQL): Promise<string>;
/** Put public first on the session's search_path (session scope, this run alone), or say why not: this migrator's ledger in another schema on the path and no brain (that ledger with thoughts) in public, or public missing or without USAGE. `was` is the replaced path, null where public was first; `viaUser`, the other schema is the role's own, reached through "$user". */
export function pinPublicFirst(sql: import("bun").SQL): Promise<
  | { refused: null; was: string | null }
  | { refused: "ledger"; schema: string; viaUser: boolean }
  | { refused: "public"; missing: boolean; role: string; owner: string }
>;
/** `SELECT name, value` of each bound as this session sees it (value NULL when pgvector is not loaded). */
export const BOUNDS_IN_FORCE_SQL: string;
/** Bytes one exact heap page costs a TID bitmap (PostgreSQL 16 tidbitmap.c); past work_mem / this, a bitmap goes lossy. */
export const BITMAP_BYTES_PER_PAGE: number;
/** The least share of heap pages a GIN-routed filter at 037's gate boundary touches, where the gate runs (1 - 1/e, a floor: the boundary rises on heaps under 10 x v_exact pages and at larger match counts). */
export const BITMAP_PAGE_SHARE_GATED: number;
/** SMD-2871: the valid HNSW indexes' bytes a vector search walks, a staging index 039 is about to adopt (body ordering by the vector column, the vector index under the shipped name, the staging index of 039's shape at `dim`) apart. `bodyCasts` null when match_thoughts could not be read. */
export function residentIndexes(input: { indexes: { name: string; table: string; bytes: number; def: string }[]; dim: number; bodyCasts: boolean | null }): { hnswBytes: number; stagedBytes: number; stagedCount: number; stagedTables: string[] };
/** SMD-1499: the HNSW indexes against shared_buffers (a warning, with a recommendation; a staging index 039 is about to adopt is passed apart, as stagedBytes and stagedTables — residentIndexes — SMD-2871), and the bitmaps a filter may build against work_mem (information: the boundary filter's on the GIN route, and a generic-plan walk's over the whole heap). Sizes in bytes. */
export function memorySizing(input: { hnswBytes: number; stagedBytes?: number; stagedTables?: string[]; sharedBuffersBytes: number; heapBytes: number; blockSize: number; workMemBytes: number }): {
  resident: { fits: boolean; needBytes: number; stagedBytes: number; stagedCount: number; stagedTables: string[]; haveBytes: number; recommend: string };
  bitmap: { fits: boolean; heapPages: number; gated: boolean; bitmapPages: number; needBytes: number; wholeHeapBytes: number; haveBytes: number };
};
/** A byte count for a preflight line: kB, MB, or GB to one decimal. */
export function bytesText(bytes: number): string;
/** SMD-2880: what the ledger says of 039, for a remedy: read and recording neither 039 nor a later file, none, recording 039, recording a later file without it, unreadable (`why`), or locked (`why`). */
export type Ledger039 = { state: "pending" | "none" | "recorded" | "hole" | "unread" | "locked"; why?: string };
/** SMD-2871, SMD-2880: how a remedy has 039 applied, by the ledger's state: a plain run (pending, none), the re-apply (recorded, hole, unread), or preflight again once a locked ledger is released. */
export function apply039(ledger?: Ledger039): string;
/** One table's two indexes as plan039 reads them: pg_get_indexdef and indisvalid, or null where the name is free; `exists: false` for a table that is not there. */
export type IndexPair = { table: string; shipped: { def: string; valid: boolean } | null; staging: { def: string; valid: boolean } | null; exists?: boolean };
/** SMD-2880: what 039's swap does on each table that exists, decided as its DO block decides, and the statements to run before it at `dim`: `first` on any brain, `large` on a table past a million vectors, `steps` the text, grouped by table and numbered ("" when none); `swaps`, the tables where 039 swaps a staging index in. */
export function plan039(input: { pairs: IndexPair[]; dim: number }): { steps: string; swaps: number; first: string[]; large: string[] };
/** SMD-2880: the walk index row's remedy — plan039's steps, then apply039; a locked ledger waited out; no re-apply where the steps leave 039 nothing under a casting body. */
export function walkRemedy(input: { ledger: Ledger039; plan: { steps: string; swaps: number; first: string[]; large: string[] }; bodyCasts?: boolean }): string;
/** Preflight's two SMD-1499 rows from memorySizing's result: `vector index memory` (ok, or warn with the size and the way back) and `filter bitmap memory` (always ok, information only). `ledger` and `plan`, plan039's, give 039's remedy (SMD-2880). */
export function memoryRows(s: ReturnType<typeof memorySizing>, opts?: { ledger?: Ledger039; plan?: { steps: string; swaps: number } }): { name: string; status: "ok" | "warn"; detail: string; fix?: string }[];
/** match_thoughts clamps match_count to this inside the function (014). */
export const MATCH_COUNT_CEILING: number;
/** 037's gate on match_thoughts' routing count: the heap pages it samples, and the heap size in pages under which it does not sample. */
export const ROUTE_SAMPLE_PAGES: number;
export const ROUTE_ESTIMATE_MIN_PAGES: number;
/** match_thoughts' signature, as regprocedure text (074: seven arguments; the servers send six and min_trust defaults). */
export const MATCH_THOUGHTS_SIGNATURE: string;
/** 020's form, the one 074 replaced (SMD-1724). */
export const MATCH_THOUGHTS_SIGNATURE_6: string;
/** search_thoughts_keyword since 074: 012's four arguments and p_min_trust. */
export const SEARCH_THOUGHTS_KEYWORD_SIGNATURE: string;
/** The signature the servers call, as regprocedure text (020: seven arguments). */
export const SEARCH_THOUGHTS_HYBRID_SIGNATURE: string;
/** The signature search_thoughts' prefer_current calls, as regprocedure text (059: the hybrid's seven arguments). */
export const SEARCH_THOUGHTS_CURRENT_SIGNATURE: string;
/** The 7-argument forms the servers call, beside 075's 8-argument ones (SMD-1724). */
export const SEARCH_THOUGHTS_HYBRID_SIGNATURE_7: string;
export const SEARCH_THOUGHTS_CURRENT_SIGNATURE_7: string;
/** The signature the servers and reembed.ts call, as regprocedure text (061: eleven arguments, the lineage envelope last). */
export const UPDATE_THOUGHT_SIGNATURE: string;
/** 032's nine-argument form, the one 046 replaced (SMD-1730). */
export const UPDATE_THOUGHT_SIGNATURE_9: string;
/** 046's ten-argument form, the one 061 replaced (SMD-1731). */
export const UPDATE_THOUGHT_SIGNATURE_10: string;
/** The 4- and 5-argument search forms 020 dropped and the 7- and 8-argument update_thought 021 and 032 dropped; a schema reset drops them too. */
export const SUPERSEDED_SIGNATURES: readonly string[];
/** `s` with each SQL comment, string literal (plain, E'…') and dollar-quoted body blanked — a literal left as `''` — in one left-to-right pass; quoted identifiers kept. Length and newlines kept (SMD-3302, SMD-3330). */
export function sqlMasked(s: string): string;
/** Function name → the migration file that last defines it, from the migrations as [name, text] pairs, read off sqlMasked (SMD-1250, SMD-3330). */
export function ownedFunctionsIn(files: Iterable<readonly [string, string]>): Map<string, string>;
/** The CREATE/DROP/ALTER FUNCTION|PROCEDURE|ROUTINE or COMMENT ON shapes naming `fn` at the start of a line, quoted or schema-qualified or not, the name on the next line allowed — a multiline regex for a whole text (SMD-1250). */
export function coreFunctionStatement(fn: string): RegExp;
/** thoughts column → the migration file that last writes its COMMENT (SMD-1250). */
export function ownedColumnCommentsIn(files: Iterable<readonly [string, string]>): Map<string, string>;
/** The COMMENT ON COLUMN thoughts.`col` shape at the start of a line, for a whole text (SMD-1250). */
export function coreColumnCommentStatement(col: string): RegExp;
/** The clause 005 added to the 2-argument upsert_thought and no earlier body has: preflight's recogniser for the shipped body. */
export const UPSERT_TWO_ARG_SHIPPED_RE: RegExp;
/** The clause 025 added to the 3-argument upsert_thought and 022's body lacks: preflight's recogniser for the shipped body. */
export const UPSERT_THREE_ARG_SHIPPED_RE: RegExp;
/** 015's release_thought and release_claims_for_worker clear the lease; upstream's bodies under the same signatures do not. */
export const RELEASE_SHIPPED_RE: RegExp;
/** 024's thought_stats_summary guards the topics array by type; the recipe body it came from does not. */
export const THOUGHT_STATS_SHIPPED_RE: RegExp;
/** pg_settings.source values that reach every role: server configuration or the database. */
export const SHARED_SETTING_SOURCES: string[];
/** SELECT of the current database's pg_db_role_setting row as `cfg` (setconfig). */
export const DB_LEVEL_SETTINGS_SQL: string;
/** `["a=1"]` → `{a: "1"}`. */
export function parseSetConfig(cfg: string[] | null | undefined): Record<string, string>;
/**
 * If the bare `vector` type does not resolve but pgvector is installed in some
 * schema, append that schema to this session's search_path and return it;
 * otherwise a no-op returning null. Session scope only — no ALTER DATABASE/ROLE.
 */
export function alignVectorSearchPath(sql: import("bun").SQL): Promise<string | null>;
