/**
 * pass-keys.d.mts — types for pass-keys.mjs.
 *
 * pass-keys.mjs is plain JavaScript because it moved out of config.mjs
 * unchanged (SMD-4745). A TypeScript consumer would see `any`, which
 * `tsc --noEmit` rejects under `noImplicitAny`; this file is the missing half.
 * CI's typecheck reads this file, not pass-keys.mjs, so a name declared here
 * and missing there passes it — a static import of the name then fails when
 * its module loads, a dynamic one only when the value is used — and a declared
 * type is never checked against the code.
 */

/** A bulk pass's counts in one phrase — printed by db/reembed.ts, embedded by preflight (SMD-1024). */
export type PassCounts = { thoughts: number; succeeded: number; fellBack: number; accepted: number; failed: number; claimed: number; pending: number; unpooled: number };
export function formatPassCounts(c: PassCounts): string;
/** The shared rule for "this pass has not finished": a row is pending, leased or failed. */
export function passUnfinished(c: Pick<PassCounts, "pending" | "claimed" | "failed">): boolean;
/** How preflight attributes a claim-table key to reembed.ts. */
export const REEMBED_KEY_PREFIX: "reembed:";
/** `reembed:<model>@<dim>` — the default key of a pass to a model at a width. */
export function reembedKey(model: string, dim: number): string;
/** `reembed:<model>@<dim>[:suffix]` → the model and width it names; null for any other shape. */
export function parseReembedKey(key: string): { model: string; dim: number } | null;
/** The model a pass under `key` pools against — its own key's model — or null for a backfill key, which pools every thought (021). */
export function poolModelFor(key: string): string | null;
/** How preflight attributes a claim-table key to db/consolidate.ts (029): `consolidate:<model>@p<version>`. */
export const CONSOLIDATE_KEY_PREFIX: "consolidate:";
/** A decide-mode pass key's ending (SMD-3115), `@p<prompt version>d<decide version>`, as a regular expression SQL's reads too. */
export const DECIDE_KEY_TAIL_SQL: string;
/** A re-tag pool key's prefix (SMD-2298): `retag:<metadata model>@p<prompt version>`. */
export const RETAG_KEY_PREFIX: "retag:";
/** `retag:<model>@p<promptVersion>` — db/retag.ts's pool for the tags' extractor at a prompt version. */
export function retagKey(model: string, promptVersion: number): string;
/** `retag:<model>@p<version>` → the model and prompt version it names; null for any other shape. */
export function parseRetagKey(key: string): { model: string; promptVersion: number } | null;
/** The ways out of the sleep scheduler's re-tag hold (`key`), for its log and preflight's sleep row alike: `named` recorded, `model` and `version` this configuration's; `quote` makes a model one shell word, `show` makes the recorded key and the model printable (SMD-2298 PR 4b-4). */
export function retagHoldWays(named: string, model: string, version: number, quote: (s: string) => string, show?: (s: string) => string): string;
/** The LEFT JOIN of thought `t`'s tags row `d` (artifact_kind and produced_by `metadata`). */
export const RETAG_TAGS_ROW_SQL: string;
/** Whether thought `t`, beside its tags row `d`, is in the re-tag backlog: db/retag.ts's pool and preflight's count. */
export const RETAG_DUE_SQL: string;
/** The backlog by kind (missing, marked, stale, recipe, fallback) and against key $1's claim rows (unpooled, due): one row. */
export const RETAG_BACKLOG_SQL: string;
/** ob1_config.retag_key, NULL where unset or blank: the tags' target recipe. */
export const RETAG_RECORDED_KEY_SQL: string;
/** The retag: key tags row `d`'s recipe makes; NULL where it names no model or prompt version. */
export const RETAG_RECIPE_KEY_SQL: string;
/** As RETAG_BACKLOG_SQL with key $1 the target too: what a run recording $1 finds behind it, counted before it records. */
export const RETAG_BACKLOG_AS_KEY_SQL: string;
/** `SELECT embedding_model AS model, count(*) AS c` over the rows with a vector, grouped (021). */
export const CORPUS_BY_MODEL_SQL: string;
/** Those rows read against one model: at it, unlabelled, and the other models with counts. */
export function summariseCorpusByModel(
  rows: { model: string | null; c: number }[],
  atModel: string,
  acceptedRows?: { model: string | null; accepted: number }[],
): { at: number; unlabelled: number; others: { model: string; c: number; accepted: number }[]; otherCount: number; acceptedCount: number; unaccepted: number };
/** The caveat `reembed.ts --accept-failed` writes on a failed row it marks succeeded (SMD-1067); both readers recognise an accepted row by it. */
export const ACCEPTED_CAVEAT_PREFIX: string;
/** The subject pool's keys begin so (subjectPoolKey; migration 113). */
export const SUBJECT_POOL_PREFIX: string;
/** The hang's mark the subject sweep writes in a hung thought's pending claim (its last_error; SMD-3306 PR 6b-1). */
export const HUNG_MARK: string;
/** Per embedding_model, the rows with a vector whose thought has a standing accepted row under $1, the model's own key exactly; $2 is ACCEPTED_CAVEAT_PREFIX. Needs 015. */
export const ACCEPTED_BY_MODEL_SQL: string;
/** 021's claim-key grammar as a Postgres regex (the model up to the last "@"), and the model's OWN key — the canonical spelling, no suffix. */
export const REEMBED_KEY_MODEL_SQL_RE: string;
export const REEMBED_OWN_KEY_SQL_RE: string;
/** Whether claim row `c` is the operator's acceptance — the predicate CLAIM_EVIDENCE_ROWS_SQL carries and migrate.ts shadows 021's backfill by (SMD-1421). */
export const ACCEPTED_CLAIM_SQL: string;
/** Every succeeded claim row under a key naming a model, with model, own_key, accepted and its timestamps — what 030 reads. Substituted into 030: changing it is a data migration. Needs 015. */
export const CLAIM_EVIDENCE_ROWS_SQL: string;
/** The SET list that returns a claim row to its pool — reembed-status.ts's requeue() and extract-status.ts's returnRows() read it. */
export const REQUEUE_SET_SQL: string;
