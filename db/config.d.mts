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

/**
 * Served context of the chat models the extraction pass runs on (SMD-1879).
 * Measured local models only; a hosted model is absent until measured.
 */
export const KNOWN_CHAT_MODEL_WINDOW: Record<string, number>;
/** The extraction prompt's rules and delimiter with an empty thought, 398 tokens. */
export const EXTRACT_PROMPT_TOKENS: number;
/** Answer tokens budgeted per estimated input token, 3 (the 7B's 95th percentile was 1.6; the 27B answers short dense notes at 3.5–9.4×). */
export const EXTRACT_OUTPUT_RATIO: number;
/** Added to every output budget, 1,536: a short thought dense with names draws a long answer whatever its length. */
export const EXTRACT_OUTPUT_FLOOR: number;
/** Tokens reserved for what a window carries beside its text: the part marker and, when on, the header. */
export const EXTRACT_MARKER_TOKENS: number;
/** `max_tokens` for an extraction call over this many estimated tokens of thought text. */
export function extractOutputBudget(inputTokens: number): number;
/** The most thought text one call carries in a served context of `window` tokens, with the rules, the marker and its answer budget beside it. */
export function extractWindowThatFits(window: number): number;
/** The served context a window of `tokens` needs — the inverse of extractWindowThatFits. */
export function extractContextNeeded(tokens: number): number;
/** Whether an extraction window after the first carries the thought's opening line; decided by measurement. */
export const EXTRACT_WINDOW_HEADER: boolean;
/** Whether a budgeted extraction call that ran to its budget is retried once with a frequency penalty; decided by measurement. */
export const EXTRACT_RETRY_RUNAWAY: boolean;
/** Whether a budgeted extraction call's answer is streamed and aborted before its budget: at RUNAWAY_REPEATS copies of one item (SMD-1960), or once it ends in TOKEN_REPEATS copies of one unit (SMD-2449). */
export const EXTRACT_STREAM_ABORT: boolean;
/** Where an extraction window came from: the variable, the model's served context, or the fallback. */
export type ExtractWindowFrom = "OB1_EXTRACT_CHUNK_TOKENS" | "window" | "default";
/**
 * Estimated tokens of thought text per extraction call: OB1_EXTRACT_CHUNK_TOKENS when a
 * positive number; else what a KNOWN_CHAT_MODEL_WINDOW model's context holds beside the
 * rules and an answer at the output ratio, never above `fallback`; else `fallback`.
 * `capped` says the context would have allowed more than the fallback.
 */
export function resolveExtractWindow(
  raw: string | undefined,
  model: string,
  fallback: number
): { tokens: number; from: ExtractWindowFrom; window: number | undefined; capped: boolean; unfit: boolean };
/** The smallest window a served context is derived into, 64; a context that holds less gets the default and `unfit`. */
export const EXTRACT_MIN_WINDOW_TOKENS: number;
/** The most windows one thought is extracted in by default, 24; over it the thought is extracted over its first windows, succeeded with a caveat (SMD-2240). */
export const EXTRACT_MAX_WINDOWS: number;
/** The share of a run's extraction answers, one a window, past which malformed ones read as the model at fault, a fifth (SMD-2266). */
export const EXTRACT_MALFORMED_ALARM_SHARE: number;
/** The fewest answers a run judges that share over, 48. */
export const EXTRACT_MALFORMED_ALARM_MIN: number;
/** Whether `malformed` of a run's `answers` are more than EXTRACT_MALFORMED_ALARM_SHARE of at least EXTRACT_MALFORMED_ALARM_MIN. */
export function malformedAlarm(answers: number, malformed: number): boolean;
/** The command that starts a long-running worker again, from its heartbeat's worker and job (SMD-2261). */
export function restartCommand(worker: "board-sync" | "extract" | "consolidate" | "sleep" | "reembed" | "retag", job: string | null): string;
/** What mends the start refusal that ended the sleep scheduler, by its kind; "" for one not of the list (SMD-2752). `worker`, the follower's, where its remedy differs (a re-embed follower's embedding endpoint, SMD-2679; a re-tag follower's key and model, retag.ts's to switch, SMD-2298). */
export function startRefusalRemedy(kind: string, worker?: string): string;
/** OB1_EXTRACT_MAX_WINDOWS when a positive safe integer once floored, else EXTRACT_MAX_WINDOWS; `from` says which. */
export function resolveExtractMaxWindows(raw: string | undefined): { windows: number; from: "OB1_EXTRACT_MAX_WINDOWS" | "default" };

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
/** A plugin's name: lower-case words joined by single hyphens (SMD-2310). */
export const PLUGIN_NAME_RE: RegExp;
/** A plugin's own Postgres schema, the role that owns it and the login role its SQL runs on: `plugin_<name>`, `ob1_plugin_<name>`, `ob1_plugins_<name>`, hyphens read as underscores (SMD-2310, SMD-2756). */
export function pluginIdents(name: string): { schema: string; role: string; login: string };
/** The one login role every plugin's SQL ran on before SMD-2756, SET on every plugin role: the migrator retires it. */
export const SHARED_PLUGIN_LOGIN: string;
/** A plugin's login password: the hex HMAC-SHA256 of its login role's name under OB1_PLUGIN_DB_PASSWORD (SMD-2756). */
export function pluginLoginPassword(secret: string, name: string): string;
/** `url` as the plugin's login role with its derived password, every other part kept. */
export function pluginLoginUrl(url: string, name: string, secret: string): string;
/** What in a plugin's schema its role does not own — relations, routines, types — each with the ALTER keyword that hands it back and its owner; none for a missing role (SMD-2310). */
export function pluginForeignOwned(sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>, schema: string, role: string): Promise<{ kind: string; ident: string; owner: string }[]>;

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

/**
 * One object's requirement in ROLE_GRANTS: the privileges a group needs on it,
 * and what introduced the need — a migration number, or for the `community`
 * group the schemas/ file. Exactly one of `table`, `view`, `sequence` or
 * `function` is set; a function is named with its argument types (SMD-1796).
 */
export type RoleGrant = { table?: string; view?: string; sequence?: string; function?: string; privileges: readonly string[]; since: string };
/** The groups ROLE_GRANTS is keyed by. */
export type RoleGrantGroup = "capture" | "server" | "worker" | "extraction" | "structure" | "querylog" | "jobs" | "pages" | "claims" | "closedclaims" | "priority" | "items" | "deliverables" | "support" | "community" | "recipes";
/**
 * Privileges Daemonic Brain's SECURITY INVOKER functions need to run as their
 * caller, grouped by the role that needs each group — tables for the
 * migrations' own groups; tables, sequences and functions for the community
 * schemas'. The single spelling read by preflight's `write privileges` check,
 * `migrate.ts --grant`, and db/README.md.
 */
export const ROLE_GRANTS: Readonly<Record<RoleGrantGroup, readonly RoleGrant[]>>;
/** The advisory lock every `migrate.ts --grant` and `db/login-role.ts` take (SMD-2289). */
export const GRANT_LOCK: string;
/** The session advisory lock a `migrate.ts` run takes before it writes anything (SMD-3379). */
export const MIGRATE_LOCK: string;
/** Who holds MIGRATE_LOCK in this database, read without taking it: `pid`, `backend_start`; `$1` is MIGRATE_LOCK. */
export const MIGRATE_LOCK_HOLDER_SQL: string;
/** The sleep scheduler's exit on a migration seen, which db/supervise.ts restarts at once (SMD-3379 PR 1c-1). */
export const MIGRATION_EXIT: 75;
/** The order groups are issued and documented in; a plain `migrate.ts --grant <role>` issues them all. */
export const ROLE_GRANT_GROUPS: readonly RoleGrantGroup[];
/** Groups a release removed, each with why: `migrate.ts --groups` refuses one by name (`sleep`, SMD-3315). */
export const RETIRED_GRANT_GROUPS: Readonly<Record<string, string>>;
/** The (table, privilege) pairs the core capture/edit/search path needs unconditionally — preflight's refusal set. */
export const CAPTURE_WRITES: readonly { table: string; privilege: string; since: string }[];
/** The (table, privilege) pairs 016's enqueue trigger adds to the capture path while ob1_config.entity_extraction_key is set, and 113's while ob1_config.subject_pool_key names a pool — thought_work_claims SELECT/INSERT/UPDATE, upserted as the caller (INSERT … ON CONFLICT DO UPDATE reads the conflict). */
export const EXTRACTION_TRIGGER_WRITES: readonly { table: string; privilege: string; since: string }[];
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
/** A ROLE_GRANTS row's object — its kind and name (a function's name carries its argument types). */
export type GrantObject = { kind: "table" | "view" | "sequence" | "function"; name: string };
export function grantObjectOf(row: RoleGrant): GrantObject;
/** Every object named across the given groups (default: all), in group/list order, de-duplicated by name. */
export function grantedObjects(groups?: readonly string[]): GrantObject[];
/** Every table named across the given groups (default: all), in group/list order, de-duplicated. */
export function grantedTables(groups?: readonly string[]): string[];
/** Every view named across the given groups (default: all), in order, de-duplicated. */
export function grantedViews(groups?: readonly string[]): string[];
/** Every sequence named across the given groups (default: all), in order, de-duplicated. */
export function grantedSequences(groups?: readonly string[]): string[];
/** Every function (with argument types) named across the given groups (default: all), in order, de-duplicated. */
export function grantedFunctions(groups?: readonly string[]): string[];
/** One SELECT returning { kind, name, present } for each object, in order — to_regclass for tables and sequences, to_regprocedure for functions; runs under Bun's SQL and the schema suite's brain alike. */
export function grantPresenceSql(objects: readonly GrantObject[]): string;
/** GRANT statements giving `role` the privileges the given groups need; `present` (object names) skips absent objects; the role is quoted. */
export function grantStatements(role: string, opts?: { groups?: readonly string[]; present?: Set<string> | null }): string[];
/** The groups' rows merged per object, privileges in a stable order — the one list grantStatements issues and grantVerifySql checks. */
export function mergedGrants(groups?: readonly string[], present?: Set<string> | null): { kind: GrantObject["kind"]; name: string; privileges: string[] }[];
/** Every ROLE_GRANTS row in group/list order, NOT merged by name — check-consistency's per-group privilege comparison reads it (SMD-1471). */
export function grantRows(groups?: readonly RoleGrantGroup[]): { group: RoleGrantGroup; kind: GrantObject["kind"]; name: string; privileges: string[] }[];
/** One SELECT returning { kind, name, privilege, held } for USAGE on schema public and every privilege in `merged` — what a GRANT by a grantor without grant option silently fails to give (SMD-1796). */
export function grantVerifySql(role: string, merged: readonly { kind: string; name: string; privileges: readonly string[] }[]): string;
