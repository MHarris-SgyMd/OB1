/**
 * config.d.mts — types for config.mjs.
 *
 * config.mjs is plain JavaScript on purpose: it is imported by `migrate.ts`
 * (Bun), by `preflight.ts` (Bun and Node), and read by shell tooling, so keeping
 * it dependency-free and un-compiled means there is exactly one definition of the
 * embedding contract and no build step between the runner and the server.
 *
 * The cost is that a TypeScript consumer sees `any`, which `tsc --noEmit` rejects
 * under `noImplicitAny`. This file is that missing half. CI's typecheck reads
 * this file, not config.mjs, so a name declared here and missing there passes
 * it — a static import of the name then fails when its module loads, a dynamic
 * one only when the value is used — and a declared type is never checked
 * against the code.
 */

/** Default model and width, shared with the server so the two cannot drift. */
export const DEFAULT_EMBEDDING_MODEL: string;
export const DEFAULT_EMBEDDING_DIM: number;
/** Provider base URL. Defaults to Ollama, matching the local model defaults. */
export const DEFAULT_LLM_BASE_URL: string;
export const LLM_BASE_URL: string;

/** Width of `thoughts.embedding`. From OB1_EMBEDDING_DIM. */
export const EMBEDDING_DIM: number;

/** Model that must produce exactly EMBEDDING_DIM numbers. */
export const EMBEDDING_MODEL: string;

/** Metadata-extraction model. No schema dependency; safe to change any time. */
export const DEFAULT_METADATA_MODEL: string;
export const METADATA_MODEL: string;

/** pgvector's HNSW ceiling. Above this the column works but no index can exist. */
export const MAX_HNSW_DIM: number;

/**
 * Native output width per model. Local entries are measured against a live
 * provider; hosted entries are marked in the source with how they are known.
 */
export const KNOWN_MODEL_DIMS: Record<string, number>;

/**
 * Tokens a provider embeds in one request before cutting the rest silently.
 * Measured (`prompt_eval_count`) local models only; a hosted model is absent
 * until measured, and keeps the fallback.
 */
export const KNOWN_MODEL_WINDOW: Record<string, number>;
/** Ollama's default batch, 2048: the window the shipped chunk limit was set under. */
export const DEFAULT_MODEL_WINDOW: number;
/** The longest capture a whole vector alone was measured to hold, 4096 estimated tokens: a derived rule windows above it. */
export const MAX_WHOLE_TOKENS: number;
/** Where a chunk limit came from: the variable, the model's window, or the fallback. */
export type ChunkTokensFrom = "OB1_CHUNK_TOKENS" | "window" | "default";
/**
 * How a model's captures are windowed: `threshold` (estimated tokens a capture is
 * windowed above) and `tokens` (the window size). Both OB1_CHUNK_TOKENS when a positive
 * number; else derived from KNOWN_MODEL_WINDOW at the shipped ratio, the size never
 * above `fallback` and the threshold never above MAX_WHOLE_TOKENS; else `fallback` for
 * both. `window` is the model's entry when it has one, whichever branch decided.
 */
export function resolveChunkTokens(
  raw: string | undefined,
  model: string,
  fallback: number
): { tokens: number; threshold: number; from: ChunkTokensFrom; window: number | undefined; capped: boolean };

/** Models whose cards claim Matryoshka training, so truncation is supported. */
export const MRL_MODELS: Set<string>;

/** Models whose cards were checked and make no Matryoshka claim. */
export const VERIFIED_NOT_MRL: Set<string>;

/**
 * Asymmetric query/document prompt templates keyed by model, with `{q}` and `{d}`
 * placeholders. Absent means send the text bare, which is right for most models.
 */
export const EMBEDDING_PROMPTS: Record<string, { query: string; document: string }>;

/** Apply a model's query/document template; returns `text` when it has none. */
export function applyEmbeddingPrompt(model: string, text: string, isQuery: boolean): string;

/**
 * Prompts that generate the blurb prepended to a chunk before embedding, with
 * `{document}` and `{chunk}` placeholders. `document` situates a whole document
 * in one call; `chunk` situates one window and costs a call per window.
 */
export const CHUNK_CONTEXT_PROMPTS: { document: string; chunk: string; chunkTight: string };

/**
 * Fill a CHUNK_CONTEXT_PROMPTS template in one pass, inserting the texts as
 * they are. A placeholder with no value supplied is left in place.
 */
export function applyChunkContextPrompt(template: string, fill: { document?: string; chunk?: string }): string;

/**
 * Whether a generated blurb is worth prepending: non-empty, and under 60% of the
 * length of what it situates. Shared with the benchmark so the two cannot decide
 * differently about the same blurb.
 */
export function usableChunkContext(context: string | null | undefined, chunk: string): boolean;

/** Join a blurb to its window. An empty context returns the window unchanged. */
export function composeChunkForEmbedding(context: string | null | undefined, chunk: string): string;

/**
 * Resolve whether to request truncation, given the raw env value (or undefined),
 * the configured width and the model. Explicit env wins; otherwise on only for a
 * known-MRL model configured below its known native width.
 */
export function resolveEmbeddingDimensions(
  raw: string | undefined,
  dim: number,
  model: string
): boolean;

/** Whether to send the OpenAI `dimensions` parameter. OB1_EMBEDDING_DIMENSIONS. */
export const EMBEDDING_DIMENSIONS: boolean;

/** EMBEDDING_MODEL, EMBEDDING_DIM and EMBEDDING_DIMENSIONS read from `record` by the same rules (SMD-2304). */
export function embeddingContract(record: Record<string, string | undefined>): { model: string; dim: number; truncate: boolean };

/** Whether migration 011 builds the trigram index. On by default since SMD-944. */
export const DEFAULT_TRGM_INDEX: boolean;
export const TRGM_INDEX: boolean;
/** Parse OB1_TRGM_INDEX; returns DEFAULT_TRGM_INDEX when unset or empty. */
export function resolveTrgmIndex(raw: string | undefined): boolean;
/** Parse OB1_BACKFILL_LIMIT: null when unset or empty, a whole number 1..2147483647 otherwise; throws naming the variable. */
export function resolveBackfillLimit(raw: string | undefined): number | null;

/**
 * Whether a capture generates a situating blurb per chunk before embedding it.
 * Off by default, and measured off — see the source, and evals/eval-contextual.ts.
 */
export const DEFAULT_CHUNK_CONTEXT: boolean;
export const CHUNK_CONTEXT: boolean;
/** Parse OB1_CHUNK_CONTEXT; returns DEFAULT_CHUNK_CONTEXT when unset or empty. */
export function resolveChunkContext(raw: string | undefined): boolean;

/** Values substituted into `{{...}}` in db/migrations/*.sql. */
export function migrationValues(overrides?: {
  dim?: number;
  model?: string;
  trgm?: boolean;
  chunkContext?: boolean;
  /** Rows migration 023's one call writes: NULL for every row waiting (the default), an integer for one batch. */
  backfillLimit?: number | null;
  routeEstimateMinPages?: number;
}): Record<string, string>;

/** Substitute a migration template; throws on an unknown `{{VARIABLE}}`. */
export function substituteMigration(
  sql: string,
  values: Record<string, string>,
  file?: string
): string;

/**
 * Fatal configuration problems. Callers exit non-zero on a non-empty result, so
 * anything survivable belongs in embeddingConfigWarnings instead.
 */
export function validateEmbeddingConfig(
  dim?: number,
  model?: string,
  truncate?: boolean
): string[];

/** Non-fatal smells: works, but retrieval will be worse than it needs to be. */
export function embeddingConfigWarnings(
  dim?: number,
  model?: string,
  truncate?: boolean
): string[];

/** SQL: whether public holds Daemonic Brain's `thoughts` (a table or a partitioned one), by pg_class — read as a column, `SELECT ${PUBLIC_THOUGHTS_EXISTS} AS present`. */
export const PUBLIC_THOUGHTS_EXISTS: string;
/** The lock timeout, in seconds, migrate.ts sets for its session and quotes in its messages; test-upgrade derives its expectations from it. */
export const LOCK_TIMEOUT_S: number;
/** What is wrong with a listing of migration files — a name not NNN_name.sql, or two sharing a number — or null; one rule for migrate.ts at load and the consistency checker on push. */
export function migrationNameProblem(names: string[]): string | null;

/** Numeric per-component version floor; "0.10.0" is at least 0.8.0 here, unlike as strings. */
export function versionAtLeast(version: string, major: number, minor?: number, patch?: number): boolean;

/** Every string value of `record` trimmed, everything else as it was — the one boundary rule for a server environment. */
export function trimmedEnv<T extends Record<string, unknown>>(record: T): T;

/** The pipeline tiers (SMD-1806) — the one source migration 045's CHECK and ingest-records.ts's TIERS mirror. */
export const PIPELINE_TIERS: readonly ["stable", "canary", "working"];

/** A problem string for an OB1_TIER that is neither unset nor exactly a PIPELINE_TIERS value, else null (SMD-1953). */
export function tierProblem(raw: string | undefined): string | null;

/** The compose service names a model endpoint may live at (`ollama`); preflight and check 14 read it. */
export const LOCAL_PROVIDER_SERVICES: readonly string[];

/** Is this hostname the local machine or its private network? Empty is not local. */
export function isLocalHostname(host: string, serviceNames?: string[]): boolean;

/** The session advisory lock a `migrate.ts` run takes before it writes anything (SMD-3379). */
export const MIGRATE_LOCK: string;
/** Who holds MIGRATE_LOCK in this database, read without taking it: `pid`, `backend_start`; `$1` is MIGRATE_LOCK. */
export const MIGRATE_LOCK_HOLDER_SQL: string;
/** The sleep scheduler's exit on a migration seen, which db/supervise.ts restarts at once (SMD-3379 PR 1c-1). */
export const MIGRATION_EXIT: 75;
/** The opt-in query log (migration 034, SMD-1295): the one spelling of its env flag, table/function names, tool sets, and retention window, shared by server, preflight and tests. */
export const QUERY_LOG: Readonly<{
  flag: "OB1_QUERY_LOG";
  on: "on";
  table: "query_log";
  prune: "prune_query_log";
  retentionEnv: "OB1_QUERY_LOG_RETENTION_DAYS";
  retentionDaysDefault: number;
  searchTools: readonly string[];
  actionTools: readonly string[];
}>;
/** True when a server env selects the query log on (Daemonic Brain's "on" idiom). */
export function queryLogEnabled(env: Record<string, string | undefined> | undefined | null): boolean;
/** prune_query_log's retention window in days, from OB1_QUERY_LOG_RETENTION_DAYS or the default. */
export function queryLogRetentionDays(env: Record<string, string | undefined> | undefined | null): number;
