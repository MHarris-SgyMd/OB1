/**
 * pass-keys.mjs — the bulk passes' keys, and the SQL their readers share.
 *
 * A bulk pass pools thoughts in thought_work_claims under a key. Four of the
 * prefixes are constants here: re-embed's `reembed:`, consolidation's
 * `consolidate:`, re-tag's `retag:` and the subject sweep's `subjects:`;
 * extraction's `extract:` is server-portable/entities.ts's. Re-embed's and
 * re-tag's keys are built and read back here too, with the regular expressions
 * SQL reads re-embed's by; consolidation's and the subject pool's are built
 * beside their passes, and only decide mode's ending is here as well. Beside
 * them: the re-tag backlog, the corpus by model, the operator's accepted
 * failures, the evidence rows migration 030 reads, the requeue's SET list, the
 * subject sweep's hang mark, and the counts a pass reports. Which characters a
 * door takes in a key is server-portable/pass-key.ts's rule.
 *
 * Moved out of config.mjs (SMD-4745), which imports two of these names back
 * for migrationValues; pass-remedies.mjs imports three for restartCommand.
 * pass-keys.mjs imports nothing. Every image that copies config.mjs copies
 * pass-keys.mjs beside it: the server's (server-portable/Dockerfile), the
 * migrator's (db/Dockerfile) and the orchestration runner's
 * (deploy/orchestration/runner.Dockerfile).
 */

/**
 * A bulk pass's counts, in one phrase — the one db/reembed.ts prints under
 * --status and at the end of a run, and the one
 * server-portable/preflight/schema/passes.ts embeds when it reports a re-embed
 * pass unfinished. Defined once so the two cannot describe the same claim rows
 * in two vocabularies (SMD-1024).
 *
 * A row the operator accepted (SMD-1067) is a succeeded row with a caveat,
 * and is counted inside that parenthesis so the two numbers cannot disagree —
 * counted while the acceptance STANDS (nothing has written the thought since),
 * the same bound the data rule and preflight's `vector models` apply, so one
 * report cannot call a row accepted on its counts line and not two lines
 * later (first review pass).
 *
 * @param {{thoughts:number, succeeded:number, fellBack:number, accepted:number, failed:number, claimed:number, pending:number, unpooled:number}} c
 * @returns {string}
 */
export function formatPassCounts(c) {
  return (
    `${c.thoughts} thoughts — ${c.succeeded} succeeded${c.fellBack ? ` (${c.fellBack} with a caveat${c.accepted ? `, ${c.accepted} accepted by the operator` : ""})` : ""}, ${c.failed} failed, ` +
    `${c.claimed} in flight, ${c.pending} pending, ${c.unpooled} not yet in the pool`
  );
}

/**
 * The rule preflight and reembed.ts share for "this pass has not finished": a
 * row under the key is still pending, still leased, or failed. Succeeded rows
 * that carry a caveat are finished (SMD-1021); thoughts with no row under the
 * key are not a signal by themselves — after a completed model switch every
 * new capture is one — and are reported as detail while a pass is unfinished.
 *
 * @param {{pending:number, claimed:number, failed:number}} c
 * @returns {boolean}
 */
export function passUnfinished(c) {
  return c.pending + c.claimed + c.failed > 0;
}

/**
 * The shape of a re-embed job key, built and read here and nowhere else:
 * `reembed:<model>@<dim>`, optionally `:<suffix>` for a backfill under the
 * same model. The prefix is how preflight attributes a claim-table key to
 * reembed.ts; the model part may itself contain ":" (qwen3-embedding:4b), so
 * the width is read from the LAST "@", and a suffix may not contain "@" — a
 * key that does is of another shape and names no model. reembed.ts refuses a
 * --job whose named model or width is not the configured one (the run would
 * write one model's vectors under another's key); preflight tells a pass to a
 * model that is no longer the recorded one from a backfill (SMD-1024).
 */
export const REEMBED_KEY_PREFIX = "reembed:";

/**
 * @param {string} model
 * @param {number} dim
 * @returns {string}
 */
export function reembedKey(model, dim) {
  return `${REEMBED_KEY_PREFIX}${model}@${dim}`;
}

/**
 * The same grammar for SQL that reads claim rows, as Postgres regexes: the
 * model up to the LAST "@" of `reembed:<model>@<dim>[:suffix]`, and the width
 * after it. Byte for byte 021's — `[0-9]+`, a leading zero included — because
 * 021's hashed backfill decides which rows ARE evidence, and a reader with a
 * narrower grammar would let 021 label from a row it never saw (the fourth
 * review pass tightened this to a canonical width and the fifth found exactly
 * that hole). "The model's own key" is the canonical spelling, as poolModelFor
 * has it — a width without a leading zero and no suffix — as a regex, never a
 * cast of the width (a hand-written width past bigint raised out of 030 and
 * the migrator; the sixth review pass), so `reembed:m@08` names a model on
 * both sides and is nobody's own key on both. 030 takes the first as a
 * template value ({{REEMBED_KEY_MODEL_RE}}) and the rows below as another;
 * migrate.ts shadows the claim table for 021's backfill with a view that
 * carries no row ACCEPTED_CLAIM_SQL names (SMD-1193, SMD-1421).
 *
 * These, and ACCEPTED_CAVEAT_PREFIX, are substituted into migration 030 —
 * whose file the migrator hashes as a TEMPLATE. Changing any of them changes
 * what 030 does on every brain where it is still pending, and what every
 * --reapply does, with no drift signal: that is a data migration, and gets a
 * new file. db/test-schema.ts pins the literals.
 */
export const REEMBED_KEY_MODEL_SQL_RE = "^reembed:(.+)@[0-9]+(?::[^@]*)?$";
export const REEMBED_OWN_KEY_SQL_RE = "^reembed:.+@(0|[1-9][0-9]*)$";

/**
 * @param {string} key
 * @returns {{model: string, dim: number} | null}
 */
export function parseReembedKey(key) {
  if (!key.startsWith(REEMBED_KEY_PREFIX)) return null;
  // `\d+`, as 021's `[0-9]+` reads it: a key names a model whatever its
  // width's spelling, so `--job reembed:other@01024` is still refused as a
  // pass to another model and `--retire` still knows the current one. Whether
  // the key is the model's OWN is poolModelFor's canonical comparison.
  const m = /^(.+)@(\d+)(?::[^@]*)?$/.exec(key.slice(REEMBED_KEY_PREFIX.length));
  return m ? { model: m[1], dim: Number(m[2]) } : null;
}

/**
 * How a pass under `key` builds its pool (migration 021): a model's OWN key —
 * exactly `reembed:<model>@<dim>`, nothing after — pools the thoughts not at
 * that model (no vector, or another or no label), and this returns the model;
 * any other key (a suffix, or no model named) is a backfill whose reason is
 * not the model, pools every thought, and this returns null. Read by
 * reembed.ts for its pool and by preflight for "not yet in the pool", so the
 * two cannot count one key two ways (second review pass of SMD-1068).
 *
 * @param {string} key
 * @returns {string | null}
 */
export function poolModelFor(key) {
  const named = parseReembedKey(key);
  return named !== null && key === reembedKey(named.model, named.dim) ? named.model : null;
}

/**
 * The shape of a consolidation pass key (migration 029, SMD-1294):
 * `consolidate:<model>@p<prompt version>`, built by
 * server-portable/consolidate.ts's consolidateKey() and read back by its
 * parseConsolidateKey(). The prefix lives here so preflight can attribute a
 * claim-table key to db/consolidate.ts the way REEMBED_KEY_PREFIX attributes
 * one to reembed.ts, without importing the prompt module.
 */
export const CONSOLIDATE_KEY_PREFIX = "consolidate:";

/**
 * …and the ending of decide mode's (SMD-3115):
 * `consolidate:<decider>+<writer>@p<prompt version>d<decide version>`, built by
 * server-portable/consolidate-decide.ts's decideKey(). As a regular expression
 * that SQL's reads too: the one spelling for a read that knows no key, for
 * isDecideKey (server-portable/consolidate.ts) and for pass-remedies.mjs's
 * restartCommand, which names the knobs a follower of such a job needs.
 */
export const DECIDE_KEY_TAIL_SQL = "@p[0-9]+d[0-9]+$";

/**
 * The shape of a re-tag pool key (SMD-2298): `retag:<metadata model>@p<prompt
 * version>`, the tags' extractor's model and server-portable/metadata.ts's
 * METADATA_PROMPT_VERSION, so a change of either is a new pool, as
 * `extract:` and `consolidate:` are. Built and read here: the version is the
 * caller's argument, not a copy of the constant, so this plain-JS module
 * imports no prompt module and cannot drift from it. The model may itself
 * contain ":" or "@" (qwen3:8b), so the version is read after the LAST "@p".
 * db/retag.ts records its key in ob1_config.retag_key.
 */
export const RETAG_KEY_PREFIX = "retag:";

/**
 * @param {string} model
 * @param {number} promptVersion
 * @returns {string}
 */
export function retagKey(model, promptVersion) {
  return `${RETAG_KEY_PREFIX}${model}@p${promptVersion}`;
}

/**
 * @param {string} key
 * @returns {{model: string, promptVersion: number} | null}
 */
export function parseRetagKey(key) {
  if (!key.startsWith(RETAG_KEY_PREFIX)) return null;
  const m = /^(.+)@p(0|[1-9][0-9]*)$/.exec(key.slice(RETAG_KEY_PREFIX.length));
  return m ? { model: m[1], promptVersion: Number(m[2]) } : null;
}

/**
 * The ways out of the sleep scheduler's re-tag hold (`key`): ob1_config.retag_key
 * records `named`, where this configuration tags under `model` at the tree's
 * prompt `version` (SMD-2298 PR 4b-3, review passes 1 and 5). Defined once, so
 * the scheduler's log line and preflight's sleep row say one thing (PR 4b-4).
 * A key a newer tree recorded is that tree's to run: a switch here would take
 * the corpus back. Otherwise the switch, under this configuration's model named
 * so a shell's other OB1_METADATA_MODEL records no third key, from a checkout
 * at the stack's release; and the recorded key kept only where this tree could
 * run it — another model at this version — its model set back for api and the
 * coordinator both, as the api tags each capture under it too. `quote` makes a
 * model one shell word; `show` makes the recorded key and the model printable.
 *
 * @param {string} named
 * @param {string} model
 * @param {number} version
 * @param {(s: string) => string} quote
 * @param {(s: string) => string} [show]
 * @returns {string}
 */
export function retagHoldWays(named, model, version, quote, show = (s) => s) {
  const shown = show(named);
  const rec = parseRetagKey(named);
  if (rec !== null && rec.promptVersion > version) {
    return `${shown} was recorded by a tree whose tag prompt is version ${rec.promptVersion}, newer than this tree's: run this stack from that tree's release, whose scheduler re-tags under it — a --switch-key here would take the corpus back to version ${version}.`;
  }
  const keep = rec !== null && rec.promptVersion === version
    ? `; to keep ${shown}, set OB1_METADATA_MODEL back to ${quote(rec.model)} in deploy/.env and recreate api and the coordinator (up -d api coordinator) — the api tags each capture under it too, or every capture lands behind the recorded key`
    : rec !== null ? ` — ${shown}'s tag prompt, version ${rec.promptVersion}, is older than this tree's, which no setting here runs under` : ` — ${shown} is no key db/retag.ts makes (retag:<model>@p<version>), which no run is under`;
  return `To re-tag the corpus under ${retagKey(model, version)}, run cd db && OB1_METADATA_MODEL=${quote(model)} bun retag.ts --url $DATABASE_URL --switch-key --limit 1 from a checkout at this stack's release, the scheduler's runs taking the rest — its --dry-run first counts what is behind it, one call to ${show(model)} a thought${keep}.`;
}

/**
 * The re-tag backlog (SMD-2298), defined once: db/retag.ts pools by it and
 * preflight's `retag pass` row counts by it, so the two cannot disagree on
 * what is behind its tags (PR 3a: the predicate had lived in the worker
 * alone). Plain SQL over a thought `t` and its tags row `d`, unqualified as
 * the pass rows' reads are.
 *
 * RETAG_TAGS_ROW_SQL joins the row: artifact_kind and produced_by `metadata`,
 * one row by 061's unique key. RETAG_DUE_SQL is the backlog: the row marked
 * (063's stale_since), or at a fingerprint other than the thought's text, or
 * made under a recipe other than the recorded key's; tagged (`type` or
 * `topics`) with no row and no failure marker, preflight's lineage row's
 * "tags with no tag lineage"; or a capture that fell back
 * (metadata_extraction_failed set, the egress refusal's marker included).
 *
 * The recipe (PR 3b, decided 2026-11-22: every run, as re-embed's model is):
 * ob1_config.retag_key names the tags' target, model and prompt version, and
 * a row whose recipe makes another key — an older model's, an earlier prompt
 * version's, one a caller recorded with no model — is behind it. A writing run
 * records its key before it pools, so the target is the run's own; a brain
 * with no key recorded has no target, and no row is behind by its recipe.
 */
export const RETAG_TAGS_ROW_SQL =
  "LEFT JOIN derivations d ON d.artifact_kind = 'metadata' AND d.artifact_id = t.id AND d.produced_by = 'metadata'";
/** The recorded key, NULL where unset or blank (db/retag.ts's and 150's reading). */
export const RETAG_RECORDED_KEY_SQL = "(SELECT NULLIF(value, '') FROM ob1_config WHERE key = 'retag_key')";
/** The key tags row `d`'s recipe makes, retagKey's shape; NULL where the recipe names no model or prompt version. */
export const RETAG_RECIPE_KEY_SQL = `('${RETAG_KEY_PREFIX}' || (d.recipe->>'model') || '@p' || (d.recipe->>'prompt_version'))`;
/** The row stands under a recipe other than `target`'s, an SQL text expression (NULL: no target, and no row is). */
const retagOtherRecipeSql = (target) => `(d.id IS NOT NULL AND ${target} IS NOT NULL AND ${RETAG_RECIPE_KEY_SQL} IS DISTINCT FROM ${target})`;
const retagDueSql = (target) =>
  "(d.stale_since IS NOT NULL" +
  " OR (d.id IS NOT NULL AND d.input_fingerprints[1] IS DISTINCT FROM COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)))" +
  ` OR ${retagOtherRecipeSql(target)}` +
  " OR (d.id IS NULL AND COALESCE(t.metadata ? 'type' OR t.metadata ? 'topics', false) AND t.metadata->>'metadata_extraction_failed' IS NULL)" +
  " OR t.metadata->>'metadata_extraction_failed' IS NOT NULL)";
export const RETAG_DUE_SQL = retagDueSql(RETAG_RECORDED_KEY_SQL);

const retagBacklogSql = (target) =>
  "WITH b AS (" +
  " SELECT t.id, CASE WHEN d.stale_since IS NOT NULL THEN 'marked'" +
  " WHEN d.id IS NOT NULL AND d.input_fingerprints[1] IS DISTINCT FROM COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) THEN 'stale'" +
  ` WHEN ${retagOtherRecipeSql(target)} THEN 'recipe'` +
  " WHEN t.metadata->>'metadata_extraction_failed' IS NOT NULL THEN 'fallback' ELSE 'missing' END AS why" +
  ` FROM thoughts t ${RETAG_TAGS_ROW_SQL} WHERE ${retagDueSql(target)})` +
  " SELECT count(*) FILTER (WHERE why = 'missing')::int AS missing, count(*) FILTER (WHERE why = 'marked')::int AS marked," +
  " count(*) FILTER (WHERE why = 'stale')::int AS stale, count(*) FILTER (WHERE why = 'recipe')::int AS recipe," +
  " count(*) FILTER (WHERE why = 'fallback')::int AS fallback," +
  " count(*) FILTER (WHERE c.thought_id IS NULL)::int AS unpooled, count(*) FILTER (WHERE c.status = 'succeeded')::int AS due" +
  " FROM b LEFT JOIN thought_work_claims c ON c.thought_id = b.id AND c.work_type = $1";

/**
 * The backlog counted for the pool keyed $1: by kind, the first that applies,
 * the row's side first (marked, stale, recipe, fallback, missing), and
 * against the key's claim rows — `unpooled` with none under it, `due`
 * re-tagged once (succeeded) and in the backlog again, which a run puts back.
 * The target is the recorded key. One row; run with
 * `unsafe(RETAG_BACKLOG_SQL, [key])`.
 */
export const RETAG_BACKLOG_SQL = retagBacklogSql(RETAG_RECORDED_KEY_SQL);
/**
 * The same, with key $1 the target as well: the backlog a run that records $1
 * finds — a first run, or a --switch-key — counted before it records, as it
 * will count (PR 3b review pass 2: an upper bound and the recorded key's
 * counts had stood in for it). `unsafe(RETAG_BACKLOG_AS_KEY_SQL, [key])`.
 */
export const RETAG_BACKLOG_AS_KEY_SQL = retagBacklogSql("$1::text");

/**
 * The corpus by the model its vectors carry (migration 021): one row per
 * label, NULL for unknown, vectorless rows left out — what preflight's
 * `vector models` check and reembed.ts's corpus line both read. Plain SQL with
 * no parameters, so either client runs it with `unsafe`.
 */
export const CORPUS_BY_MODEL_SQL =
  "SELECT embedding_model AS model, count(*)::int AS c FROM thoughts WHERE embedding IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1";

/**
 * Those rows read against one model: how many are at it, how many carry no
 * label, and the other models with their counts. One reduction for both
 * tools, so they cannot describe one corpus two ways (SMD-1068's review
 * passes found the query and this arithmetic written twice).
 *
 * The third argument is ACCEPTED_BY_MODEL_SQL's rows, when the caller has
 * them: `unaccepted` is what a warning counts, the rest is detail (SMD-1067).
 *
 * @param {{model: string | null, c: number}[]} rows
 * @param {string} atModel
 * @param {{model: string | null, accepted: number}[]} [acceptedRows]
 * @returns {{at: number, unlabelled: number, others: {model: string, c: number, accepted: number}[], otherCount: number, acceptedCount: number, unaccepted: number}}
 */
export function summariseCorpusByModel(rows, atModel, acceptedRows = []) {
  const at = Number(rows.find((r) => r.model === atModel)?.c ?? 0);
  const unlabelled = Number(rows.find((r) => r.model === null)?.c ?? 0);
  const acceptedFor = (model) => Number(acceptedRows.find((r) => r.model === model)?.accepted ?? 0);
  const others = rows
    .filter((r) => r.model !== null && r.model !== atModel)
    .map((r) => ({ model: /** @type {string} */ (r.model), c: Number(r.c), accepted: acceptedFor(r.model) }));
  const otherCount = others.reduce((a, r) => a + r.c, 0);
  const acceptedCount = others.reduce((a, r) => a + r.accepted, 0);
  return { at, unlabelled, others, otherCount, acceptedCount, unaccepted: otherCount - acceptedCount };
}

/**
 * The caveat an accepted failure carries (SMD-1067). A row the provider
 * refuses permanently — a content filter that rejects one thought on every
 * attempt — has no partial result to store and no retry that will change it;
 * `reembed.ts --accept-failed` marks it succeeded with this prefix and the
 * failure after it, under SMD-1021's rule that a succeeded row's last_error is
 * what the worker could not do — here, what the operator has accepted it will
 * not do. Both readers recognise an accepted row by this prefix: reembed.ts's
 * data rule leaves it in place, and preflight's `vector models` counts its
 * vector as detail rather than as a warning — each only while nothing has
 * written the thought since (`updated_at <= claimed_at` — the moment the
 * attempt read the content; finished_at for a row never claimed — the shape of
 * 021's own evidence rule): an edit is a new question. `--retry-fallbacks`
 * returns it like any caveat, which spends the acceptance.
 */
export const ACCEPTED_CAVEAT_PREFIX = "kept the vector it had; accepted by the operator: ";

/**
 * The subject pool's keys begin so (server-portable/subject.ts's subjectPoolKey,
 * migration 113's ob1_config.subject_pool_key), beside extraction's `extract:`
 * and re-embed's `reembed:` (SMD-3306).
 */
export const SUBJECT_POOL_PREFIX = "subjects:";

/**
 * The hang's mark a following subject sweep writes in a hung thought's pending
 * claim, its last_error, the hang's words after it (db/subject-sweep.ts's rule;
 * SMD-3306 PR 6b-1): a third meaning of that column, beside a failure's and a
 * succeeded row's caveat, on a subject pool's pending or claimed row alone.
 * Here, not in the sweep, so the store's retry clears it too.
 */
export const HUNG_MARK = "hung the provider once: ";

/**
 * The accepted vectors by label, for the same reduction: per embedding_model,
 * how many rows with a vector have an accepted row — standing: nothing has
 * written the thought since the attempt READ it, claimed_at (015 keeps it on
 * the row after release; finished_at stands in for a row never claimed, and a
 * hand-written row with neither is never standing — -infinity, so no reader
 * evaluates NULL and leaves it stuck between them) — under $1, the OWN key of
 * the model the corpus is judged against (`reembedKey(model, dim)`, exactly).
 * The own key only: a backfill key's failure is about the backfill, and its
 * acceptance tells the backfill; whether the VECTOR is at the model is the own
 * pass's question, and that pass pools the thought by its label whatever
 * another key accepted — so an acceptance under `reembed:B@d:ctx` counted here
 * would have silenced this check while the own key's pass re-failed the same
 * thought on every run (first review pass). And judged against C, an acceptance
 * under B's key says nothing: C's own pass asks the thought again. Parameters:
 * $1 the key, $2 ACCEPTED_CAVEAT_PREFIX. Needs thought_work_claims (015) — run
 * it only where that exists, and only when a vector at another model was found.
 */
export const ACCEPTED_BY_MODEL_SQL =
  "SELECT t.embedding_model AS model, count(*)::int AS accepted FROM thoughts t " +
  "WHERE t.embedding IS NOT NULL AND EXISTS (" +
  "SELECT 1 FROM thought_work_claims k WHERE k.thought_id = t.id AND k.work_type = $1 " +
  "AND k.status = 'succeeded' AND k.last_error IS NOT NULL AND starts_with(k.last_error, $2) " +
  "AND COALESCE(t.updated_at, t.created_at) <= COALESCE(k.claimed_at, k.finished_at, '-infinity'::timestamptz)) GROUP BY 1";

/**
 * What returning a claim row to its pool sets — reembed-status.ts's requeue() for
 * --retry-fallbacks and --retry-failed, and extract-status.ts's returnRows().
 * One spelling (the seventh review pass of SMD-1193 counted four; the statement
 * migrate.ts printed as a way back went with SMD-1421, and nothing prints it
 * now). claimed_at stays: 030's bound is the enqueue, and readers of an
 * acceptance read the claim — neither is this row's to move.
 */
export const REQUEUE_SET_SQL = "status = 'pending', last_error = NULL, finished_at = NULL, attempt_count = 0, ttl_expires_at = NULL";

/**
 * Whether claim row `c` is the operator's acceptance of a failure — the caveat
 * prefix on last_error (starts_with(NULL, …) is NULL, and NOT NULL is not
 * true, so the IS NOT NULL is load-bearing). Spelled once for the evidence
 * rows below and for the view of the claim table migrate.ts shadows 021's
 * backfill with (SMD-1421). Inlined into 030 through the rows: changing it is
 * a data migration.
 */
export const ACCEPTED_CLAIM_SQL = `(c.last_error IS NOT NULL AND starts_with(c.last_error, '${ACCEPTED_CAVEAT_PREFIX}'))`;

/**
 * The claim rows an evidence backfill reads (SMD-1193): every succeeded row
 * under a key naming a model, with the model, whether the key is the model's
 * OWN (no suffix), whether the row is the operator's acceptance, its three
 * timestamps. No window column: a window function inside the shared subquery
 * made it a barrier the planner could not push `accepted AND own_key` through,
 * so 030's first statement evaluated the regexes over every succeeded row (55×
 * slower at 100k rows, measured in the sixth review pass); a reader that wants
 * "latest" wraps this text. Spelled once: migration 030 takes it as the
 * template value {{CLAIM_EVIDENCE_ROWS}}; migrate.ts reads ACCEPTED_CLAIM_SQL
 * above, the one predicate these rows carry, for the view of the claim table
 * it shadows 021's backfill with, so what 030 excludes and what 021 never
 * sees are decided by one text. The caveat prefix is inlined as a literal, so
 * it may hold no quote — asserted below.
 */
export const CLAIM_EVIDENCE_ROWS_SQL =
  "SELECT c.thought_id, c.work_type, c.enqueued_at, c.claimed_at, c.finished_at, " +
  `substring(c.work_type FROM '${REEMBED_KEY_MODEL_SQL_RE}') AS model, ` +
  `c.work_type ~ '${REEMBED_OWN_KEY_SQL_RE}' AS own_key, ` +
  `${ACCEPTED_CLAIM_SQL} AS accepted ` +
  `FROM thought_work_claims c WHERE c.status = 'succeeded' AND c.finished_at IS NOT NULL AND c.work_type ~ '${REEMBED_KEY_MODEL_SQL_RE}'`;
if (ACCEPTED_CAVEAT_PREFIX.includes("'")) throw new Error("ACCEPTED_CAVEAT_PREFIX is inlined into SQL as a literal and may not contain a quote");
