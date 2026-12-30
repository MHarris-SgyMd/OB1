/**
 * reembed-status.ts — where reembed.ts's pass stands, and the operator's
 * verbs over it (SMD-4313): the pool's rules and counts, the corpus by model,
 * the caveats, the duplicate groups and the failed rows; --retire,
 * --accept-failed, and printStatus, which is --status and --dry-run.
 *
 * It is the engine's status half, moved into a module of its own so that the
 * operator's verbs and the run's loop no longer share one closure. The run
 * calls much of it too. It builds its pool rules with poolRules. At each pool
 * it returns rows through requeue and the predicates: the data rule's at
 * every pool, the start-over's and the --retry-* flags' at the first alone.
 * At its start it reads the counts, the corpus by model and the unlabelled
 * rows it pools. At its end it reads the counts again, and its summary prints
 * them with the corpus, the failed rows, the caveats, the duplicate groups
 * and preflight's note. When it finds nothing to do, it prints the failed
 * rows and preflight's note. reembedBacklog, which the sleep scheduler reads,
 * builds its pool rules with poolRules too.
 *
 * Each function that reads the run takes its StatusContext, which reembedWith
 * builds once the key's target and the record are read. Anything else a
 * function reads comes as an argument: what a verb was asked, and what the
 * start read for it (the column's width, the refusals, the run's check of the
 * caller's signal). retryFailed and retryFallbacks are arguments too, since
 * the run settles retryFailed again at its first pool. poolRules and
 * stoppedBefore take no context. No function keeps state between calls, and
 * importing the module does nothing.
 *
 * Where a comment here says "see the header", or names a section ("Changing
 * model", "The head window, recorded", "Saying I know" and the others), it
 * means reembed.ts's header, which explains the pass this module reports on.
 *
 * The server image (server-portable/Dockerfile) and the import runner's image
 * (deploy/orchestration/runner.Dockerfile) copy it beside reembed.ts.
 * db/test-coordinator.ts holds the server image's copy list to the passes'
 * import graph, and the checker's check 63 holds the runner image's list to
 * the files its build step resolves.
 */

import type { SQL } from "bun";
import type { EmbedConfig } from "../server-portable/embed.ts";
import { shellWord } from "../server-portable/brain-info.ts";
import { UUID_RE } from "../server-portable/store.ts";
import {
  ACCEPTED_BY_MODEL_SQL,
  REQUEUE_SET_SQL,
  ACCEPTED_CAVEAT_PREFIX,
  CORPUS_BY_MODEL_SQL,
  formatPassCounts,
  parseReembedKey,
  type PassCounts,
  passUnfinished,
  REEMBED_KEY_PREFIX,
  reembedKey,
  summariseCorpusByModel,
} from "./pass-keys.mjs";
import { describeHolder, leaseHolders } from "./lease.ts";
import type { Writer } from "./cli.ts";
import { printFailures } from "./claim-loop.ts";

/**
 * The pool's rules over the thoughts and one job's claim rows — what is not at
 * the key's target, what a pool is built from, the data rule and the
 * operator's standing acceptances — run()'s, and reembedBacklog's for the
 * sleep scheduler (SMD-2679 PR 4b), so the two read one definition. `target`
 * is the key's model; `backfill`, a key that names none.
 */
export function poolRules(sql: SQL, target: string, backfill: boolean) {
  /**
   * "Not at the target": the row has no vector, or its label differs from the
   * target, NULL (unknown) included — see "The row says which model it is at"
   * in the header. One definition for the pool, the data rule and the counts.
   */
  const notAtTarget = () => sql`(embedding IS NULL OR embedding_model IS DISTINCT FROM ${target})`;
  /** What the pool is built from: every thought for a backfill, the rows not at the target otherwise. */
  const poolable = () => (backfill ? sql`true` : notAtTarget());

  /**
   * The data rule — a succeeded row under this job whose thought is not at the
   * target. Returned to the pool on every run: the row says done, the thought
   * says otherwise. Failed rows are left to --retry-failed. A row succeeded with
   * a caveat is at the target unless its thought has since moved, in which case
   * this rule takes it and --retry-fallbacks has nothing left to return — the
   * run requeues in that order, and --dry-run counts the caveats it would still
   * find (caveatsAtTarget) rather than every caveat.
   */
  /**
   * Under a backfill key an UNLABELLED thought is left to its finished row: 021
   * could label nothing from a key naming no model, so after upgrading every
   * such row is NULL, and treating NULL as "moved" there would return the whole
   * corpus on the first run (third review pass). A backfill's reason is not the
   * model; only a label that names another model, or no vector, says its
   * finished row is wrong. Under the model's own key NULL is not at the target —
   * 021 labelled what it had evidence for, and what is left has none.
   */
  const doneButNotAtTarget = () =>
    // An ACCEPTED row is left, under either key shape, by the same bound: the
    // operator's word holds while nothing has written the thought since the
    // failed attempt read it (updated_at <= claimed_at; finished_at for a row
    // never claimed); an edit is a new question — "Saying I know".
    sql`status = 'succeeded' AND EXISTS (
          SELECT 1 FROM thoughts x WHERE x.id = thought_id
            AND NOT ((${accepted()}) AND ${standingBound()})
            AND ${backfill
              ? // The trust is bounded by 021's own evidence rule: a finished row
                // vouches for an unlabelled thought only while nothing has written
                // the row since — a NULL beside a row written since is a later
                // foreign write, not a pre-021 pass (fifth review pass).
                sql`(x.embedding IS NULL
                     OR (x.embedding_model IS NOT NULL AND x.embedding_model <> ${target})
                     OR (x.embedding_model IS NULL AND x.updated_at > finished_at))`
              : // notAtTarget()'s columns are unqualified, and name x's here: the
                // claim row has none of them.
                notAtTarget()})`;
  /**
   * An accepted row — see "Saying I know": a succeeded row whose caveat is the
   * operator's. Recognised by the prefix pass-keys.mjs spells once for both tools.
   */
  const accepted = () => sql`status = 'succeeded' AND last_error IS NOT NULL AND starts_with(last_error, ${ACCEPTED_CAVEAT_PREFIX})`;
  /**
   * The bound an acceptance stands within: the thought `x` written no later
   * than the claim row's attempt read it. Named for a thought aliased x beside
   * an unaliased claim row, which is how every reader here joins the two;
   * pass-keys.mjs spells it once more for preflight and the corpus query, where
   * the aliases differ. See "Saying I know".
   */
  const standingBound = () => sql`COALESCE(x.updated_at, x.created_at) <= COALESCE(claimed_at, finished_at, '-infinity'::timestamptz)`;
  /**
   * …and STANDING: nothing has written the thought since the failed attempt
   * read it — claimed_at, not the release's finished_at, which an edit during a
   * slow refusal would have hidden behind (second review pass); a hand-written
   * row with neither timestamp is never standing rather than NULL, which no
   * reader would have counted and the data rule would never have returned
   * (third review pass). The counts use
   * this form, so they cannot call a row accepted that the data rule and
   * preflight no longer treat as such (first review pass).
   * `last_error IS NOT NULL` above is not decoration: starts_with(NULL, …) is
   * NULL, and a NOT around it inside the data rule turned every ordinary
   * succeeded row's predicate NULL — false — for a row whose thought moved
   * before its claim was released (first review pass).
   */
  const standingAcceptance = () =>
    sql`${accepted()} AND EXISTS (SELECT 1 FROM thoughts x WHERE x.id = thought_id AND ${standingBound()})`;

  return { notAtTarget, poolable, doneButNotAtTarget, accepted, standingBound, standingAcceptance };
}

/** poolRules' predicates, as the context hands them to the status half. */
export type PoolRules = ReturnType<typeof poolRules>;

/**
 * What the status half reads of a run. reembedWith builds it once, and
 * nothing changes it after. It holds the connection, the job, the writer's
 * out and err, the embedding configuration, the key's target, whether it is a
 * backfill key, whether the schema labels rows (021), whether preflight sees
 * the key, the pool's rules, and what ob1_config recorded when the start read
 * it. It also holds three of the start's verdicts: whether the model changed,
 * whether the run records the model, and the refusal that a --job naming
 * another model or another width gets.
 */
export type StatusContext = {
  sql: SQL;
  job: string;
  out: Writer["out"];
  err: Writer["err"];
  embedConfig: EmbedConfig;
  target: string;
  backfill: boolean;
  hasLabel: boolean;
  preflightSees: boolean;
  rules: PoolRules;
  recorded: Record<string, string>;
  modelChange: boolean;
  recordModel: boolean;
  refusalJob: string | null;
};

/** What run() says when a caller's signal stopped --retire or --accept-failed before its write: neither has a pass. */
export const stoppedBefore = (flag: string): string => `\n  stopped before ${flag} wrote anything: the caller's signal was aborted`;

/**
 * The caveat rule as a predicate — see "The head window, recorded" in the
 * header. One definition for the count, the list and --retry-fallbacks, so the
 * three cannot disagree about which rows carry a caveat.
 */
export const withCaveat = ({ sql }: StatusContext) => sql`status = 'succeeded' AND last_error IS NOT NULL`;

/**
 * The rows a model change returns to the pool — see "Changing model" in the
 * header: every terminal row, and every lease expired with no live holder,
 * under this job. One definition for --dry-run's count and the run's UPDATE.
 */
export const staleUnderThisJob = ({ sql, backfill: BACKFILL }: StatusContext) =>
  BACKFILL
    ? sql`status IN ('succeeded', 'failed') OR (status = 'claimed' AND ttl_expires_at < now())`
    : sql`status = 'failed' OR (status = 'claimed' AND ttl_expires_at < now())`;

/** The rows succeeded with a caveat that the data rule leaves: what --retry-fallbacks would still return (a dry run's count). */
export const caveatsAtTarget = (ctx: StatusContext) => ctx.sql`${withCaveat(ctx)} AND NOT (${ctx.rules.doneButNotAtTarget()})`;

/**
 * Return this job's rows a predicate selects to the pool as if never tried:
 * pending, nothing known about them, attempt count reset, no lease — the next
 * worker writes what it finds. A terminal row's error or caveat goes with its
 * status; the last holder's name stays for diagnosis. An expired lease whose
 * holder is in fact still alive releases into a row that is no longer its own,
 * hears false, and says so — the path an expired lease always had. Returns how
 * many, for the caller to print once the transaction it ran in has committed.
 * `behind`: dated now, not where it was first pooled — behind the suspects an
 * isolated drain retries at the pool's front (SMD-2641 PR 2, review pass 1:
 * a succeeded row moved back kept its old date, stood ahead of them, and its
 * claim ended the isolation before they were retried).
 */
export async function requeue({ job: JOB }: StatusContext, tx: SQL, where: ReturnType<typeof withCaveat>, behind = false): Promise<number> {
  const [{ n }] = await tx`
    WITH retried AS (
      UPDATE thought_work_claims
         SET ${tx.unsafe(REQUEUE_SET_SQL)}${behind ? tx`, enqueued_at = GREATEST(enqueued_at, now())` : tx``}
       WHERE work_type = ${JOB} AND (${where}) RETURNING 1)
    SELECT count(*)::int AS n FROM retried`;
  return Number(n);
}

export async function counts(ctx: StatusContext): Promise<PassCounts> {
  const { sql, job: JOB, hasLabel: HAS_LABEL } = ctx;
  const { poolable, standingAcceptance } = ctx.rules;
  // One statement, so the caveat count is a subset of the succeeded count it
  // qualifies — --status is asked while workers release rows.
  const rows = (await sql`
    SELECT status, count(*)::int AS c, count(*) FILTER (WHERE last_error IS NOT NULL)::int AS noted,
           count(*) FILTER (WHERE ${standingAcceptance()})::int AS accepted
    FROM thought_work_claims WHERE work_type = ${JOB} GROUP BY status`) as { status: string; c: number; noted: number; accepted: number }[];
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.c)]));
  const done = rows.find((r) => r.status === "succeeded");
  const fellBack = Number(done?.noted ?? 0);
  // "Not yet in the pool" is what a run would add: with 021's column and the
  // model's own key, the thoughts not at the target with no row under the key;
  // under a backfill key, or before 021, every thought with no row.
  const [{ unpooled, thoughts }] = await sql`
    SELECT count(*)::int AS thoughts,
           count(*) FILTER (WHERE ${HAS_LABEL ? poolable() : sql`true`} AND NOT EXISTS (
             SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${JOB}))::int AS unpooled
    FROM thoughts t`;
  return {
    pending: by.pending ?? 0,
    claimed: by.claimed ?? 0,
    succeeded: by.succeeded ?? 0,
    fellBack: Number(fellBack),
    accepted: Number(done?.accepted ?? 0),
    failed: by.failed ?? 0,
    unpooled: Number(unpooled),
    thoughts: Number(thoughts),
  };
}

export function printCounts({ out }: StatusContext, c: PassCounts, label: string): void {
  out(`  ${label}: ${formatPassCounts(c)}`);
}

/**
 * The corpus by the model its vectors carry (021) — the fact preflight's
 * `vector models` check reads, printed where the claim counts are so an
 * operator sees the rows and the record of the pass side by side. Rows with no
 * vector are counted apart: they are not at any model and the pass gives them
 * one. A vector at another model whose thought the operator accepted, and has
 * not written since, is detail — "Saying I know" — and `unaccepted` is what a
 * warning counts. Before 021 there is nothing to read, and the line says so.
 */
export async function printCorpusByModel(ctx: StatusContext, against: string = ctx.target): Promise<{ unaccepted: number; noneAt: boolean }> {
  const { sql, out, embedConfig, hasLabel: HAS_LABEL } = ctx;
  if (!HAS_LABEL) {
    out("  corpus:    the rows carry no model (migration 021 not applied)");
    return { unaccepted: 0, noneAt: false };
  }
  // The queries and the arithmetic are pass-keys.mjs's, shared with preflight.
  // Against the target the counts are judged against — the key's model where
  // it names one (--status for a foreign key), this shell's otherwise.
  const rows = (await sql.unsafe(CORPUS_BY_MODEL_SQL)) as { model: string | null; c: number }[];
  // Acceptances under the target's OWN key, asked only when there is a vector
  // at another model to explain — the scan joins the corpus to the claims.
  const acceptedRows = rows.some((r) => r.model !== null && r.model !== against)
    ? (await sql.unsafe(ACCEPTED_BY_MODEL_SQL, [reembedKey(against, embedConfig.embeddingDim), ACCEPTED_CAVEAT_PREFIX])) as { model: string | null; accepted: number }[]
    : [];
  const { at, unlabelled, others, otherCount, acceptedCount, unaccepted } = summariseCorpusByModel(rows, against, acceptedRows);
  const [{ n: noVector }] = await sql`SELECT count(*)::int AS n FROM thoughts WHERE embedding IS NULL`;
  out(
    `  corpus:    ${at} at ${against}` +
      (others.length
        ? `, ${otherCount} at another model (${others.map((r) => `${r.model}: ${r.c}`).join(", ")})` +
          (acceptedCount ? `, ${acceptedCount} of them accepted by the operator` : "")
        : "") +
      (unlabelled ? `, ${unlabelled} unlabelled (model unknown)` : "") +
      (Number(noVector) ? `, ${noVector} without a vector` : "")
  );
  // Preflight's other warning: NO vector known to be at the model — every
  // vector unlabelled, or accepted at another model (second review pass).
  return { unaccepted, noneAt: unaccepted === 0 && at === 0 && unlabelled + otherCount > 0 };
}

/**
 * The unlabelled rows this run pools — no evidence of their model, so the
 * pass is what labels them, and on a brain that never ran a pass through 015
 * that is the whole corpus. Said before the workers start so the cost is not a
 * surprise. Once the start transaction has built the pool the count is read
 * from it (the pending rows); before it (--dry-run) it is what the start would
 * pool, by the start's own predicates — a thought with no row that the pool
 * takes, or a row one of the requeue rules returns (second and fourth review
 * passes: two hand-inverted copies of those rules each counted rows the run
 * never touched).
 */
export async function unlabelledPooled(ctx: StatusContext, pooled: boolean, { retryFailed, retryFallbacks }: { retryFailed: boolean; retryFallbacks: boolean }): Promise<number> {
  const { sql, job: JOB, hasLabel: HAS_LABEL, recordModel } = ctx;
  const { poolable, doneButNotAtTarget } = ctx.rules;
  if (!HAS_LABEL) return 0;
  const [{ n }] = await sql`
    SELECT count(*)::int AS n FROM thoughts t
    WHERE t.embedding IS NOT NULL AND t.embedding_model IS NULL
      AND ${pooled
        ? sql`EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${JOB} AND c.status = 'pending')`
        : sql`((${poolable()} AND NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${JOB}))
               OR EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${JOB}
                          AND (c.status = 'pending'
                               OR (${doneButNotAtTarget()})
                               OR (${recordModel} AND (${staleUnderThisJob(ctx)}))
                               OR (${retryFailed} AND c.status = 'failed')
                               OR (${retryFallbacks} AND (${withCaveat(ctx)})))))`}`;
  return Number(n);
}

/** Whether the rows here are judged against the model preflight judges by — the record, as it stands (after this run recorded it, or as found). */
export const judgedAsPreflight = ({ target: TARGET, embedConfig, recorded }: StatusContext, afterRecord: boolean) => TARGET === (afterRecord ? embedConfig.embeddingModel : recorded.embedding_model);

/**
 * What preflight will say until the pass finishes — the same rule and the
 * same phrase (pass-keys.mjs) for the claim counts, so an operator reading
 * either sees one account — and, since 021, what its `vector models` line
 * will say about the rows: vectors at another model are a warning there
 * whether or not any claim row remembers them — except those the operator
 * accepted, which are detail there as here — and a corpus with NO vector
 * known to be at the model, accepted or unlabelled as its vectors may be, is
 * a warning there too (second review pass: the first note alone missed it).
 * Preflight judges the rows against the RECORDED model, this tool against its
 * own, so the second note is given only when the two agree AS THEY STAND —
 * after a run that recorded the model they do, whatever they did before it
 * (second review pass); when they do not, preflight's embedding-contract line
 * already says so. Printed under --status and at the end of a run; a
 * --dry-run describes a run, not the state, and says nothing here.
 */
export function printPreflightNote({ job: JOB, err, target: TARGET, preflightSees: PREFLIGHT_SEES }: StatusContext, c: PassCounts, corpus: { unaccepted: number; noneAt: boolean }, recordAgrees: boolean): void {
  if (passUnfinished(c)) {
    if (PREFLIGHT_SEES) err(`  preflight will warn until this finishes: ${JOB} — ${formatPassCounts(c)}`);
    else err(`  unfinished, and preflight cannot see this key: ${JOB} — ${formatPassCounts(c)}`);
  }
  if (corpus.unaccepted > 0 && recordAgrees) err(`  preflight will warn until they are re-embedded: ${corpus.unaccepted} vector(s) at another model (its vector models check)`);
  if (corpus.noneAt && recordAgrees) err(`  preflight will warn: no vector is known to be at ${TARGET} — accepted or unlabelled rows are all it has (its vector models check)`);
}

/**
 * The succeeded rows that carry a caveat. Listed from the record, not from a
 * counter, so --status and the end of a run agree whichever process did the
 * work. The wording is the rule's, not one caveat's: two are written today —
 * the head window, and a failure the operator accepted — and the count and
 * the list are true of any caveat a later worker records; each row's text
 * says which it is.
 */
export async function printFallbacks(ctx: StatusContext, total: number, limit = 10): Promise<void> {
  const { sql, job: JOB, err } = ctx;
  const rows = (await sql`
    SELECT thought_id, last_error FROM thought_work_claims
    WHERE work_type = ${JOB} AND ${withCaveat(ctx)}
    ORDER BY finished_at DESC LIMIT ${limit}`) as { thought_id: string; last_error: string }[];
  err(
    `\n  ${total} succeeded row(s) carry a caveat (${Math.min(total, limit)} of ${total} listed): the write stands, and the caveat is what the\n` +
      `  worker could not do — a long thought the provider refused to embed whole, stored with its head window's vector as a capture\n` +
      `  would have stored it; or a failure the operator accepted with --accept-failed, the row keeping the vector it had. --retry-fallbacks\n` +
      `  returns them to the pool once the cause — the provider, its input limit, or the refusal — has changed.`
  );
  for (const r of rows) err(`    ${r.thought_id}  ${r.last_error}`);
}

/**
 * Groups of thoughts that normalise to one text: pairs from before migration
 * 003's fingerprint, or a load that bypassed upsert_thought. One query over
 * the corpus that hashes only the rows whose fingerprint column is NULL and
 * groups them with the fingerprinted rows through the column — so it finds
 * NULL/NULL pairs before a pass and NULL/fingerprinted pairs after, and costs
 * little once a pass has fingerprinted the corpus. It runs under --status,
 * which is asked repeatedly during a pass, so it must stay cheap: hashing
 * every row's text would catch a row whose column carries a STALE key as well,
 * but that row is reported by the pass itself (fingerprint_held_by) when it
 * blocks another row, and nothing here needs to find it twice. Prints nothing
 * when there are none. Needs 016's content_fingerprint_of; on an older schema
 * it says so and returns.
 */
export async function printDuplicateGroups({ sql, err }: StatusContext, limit = 10): Promise<number> {
  const [{ present }] = await sql`SELECT to_regprocedure('content_fingerprint_of(text)') IS NOT NULL AS present`;
  if (!present) {
    err("  (the duplicate report needs migration 016's content_fingerprint_of — not applied here)");
    return 0;
  }
  // The groups first, hashing only the NULL rows; then the mark, hashing only
  // the rows IN a group — a holder whose own text does not hash to its key
  // holds it under OTHER text (018's fingerprint_held_by), and is grouped
  // here with the NULL row it blocks, not with a twin.
  const rows = (await sql`
    WITH g AS (
      SELECT count(*) OVER ()::int AS total, array_agg(id ORDER BY created_at, id) AS ids, min(created_at) AS first
      FROM thoughts
      GROUP BY COALESCE(content_fingerprint, content_fingerprint_of(content))
      HAVING count(*) > 1
      ORDER BY min(created_at)
      LIMIT ${limit})
    SELECT g.total,
           array_agg(t.id::text || CASE WHEN t.content_fingerprint IS NULL THEN ''
                                        WHEN t.content_fingerprint = content_fingerprint_of(t.content) THEN ' (holds the key)'
                                        ELSE ' (holds the key under OTHER text — stale)' END ORDER BY u.ord) AS ids
    FROM g CROSS JOIN LATERAL unnest(g.ids) WITH ORDINALITY AS u(id, ord)
    JOIN thoughts t ON t.id = u.id
    GROUP BY g.total, g.first, g.ids
    ORDER BY g.first`) as { total: number; ids: string[] }[];
  if (!rows.length) return 0;
  const total = Number(rows[0].total);
  err(
    `\n  ${total} group(s) of thoughts share one normalised text — pairs from before migration 003's fingerprint, or a load that\n` +
      `  bypassed upsert_thought. Every row in a group is re-embedded; the one marked holds the key, so a later capture of that\n` +
      `  text merges into it and not into the others (none marked: backfill_content_fingerprints() gives it to the oldest; a pass\n` +
      `  gives it to whichever row it re-embeds first). Whether twins should be one thought is the operator's call — delete_thought\n` +
      `  on an unmarked twin keeps its text in the audit row. A holder marked STALE is not a twin: its key describes text it no\n` +
      `  longer holds, and the unmarked row(s) beside it carry that text — re-save the holder's own text through update_thought\n` +
      `  to free the key, then backfill_content_fingerprints() gives it to the oldest of them; whether several of them are twins\n` +
      `  of each other is the operator's call, as above. ${total > limit ? `First ${limit}:` : ""}`
  );
  for (const r of rows) err(`    ${r.ids.join("  =  ")}`);
  return total;
}

/** The failed rows (claim-loop.ts's printFailures), then what this shell can do about them. */
export async function failuresAndHint({ sql, job: JOB, err, refusalJob, modelChange }: StatusContext): Promise<void> {
  // The hint names what THIS shell can do: acceptance is refused under a
  // model change and under a key naming another model (third review pass).
  if (await printFailures(sql, JOB, err)) {
    if (refusalJob) err(`    a pass to another model: once the revert stands, --retire ${JOB} removes its record; its failed rows are not this shell's to accept`);
    else if (modelChange) err(`    a row the provider refuses permanently: --accept-failed <thought-id…> once the switch is recorded (--switch-model) — it keeps its vector, and the row says so`);
    else err(`    a row the provider refuses permanently, that no retry will change: --accept-failed <thought-id…> — it keeps its vector, and the row says so`);
  }
}

/** What --retire reads beyond the context: the key it was given, the embedding column's width, --dry-run, and the run's check of the caller's signal. */
export type RetireRun = { key: string | undefined; col: { width: unknown }; dryRun: boolean; stoppedEarly: (line?: string) => boolean };

/**
 * --retire <key>: remove the record of a pass the record has moved on from,
 * after its refusals (another tool's key, the current model's, no rows, a
 * live lease, the record moved meanwhile); under --dry-run, say what it would
 * remove. Returns the run's exit code.
 */
export async function retire(ctx: StatusContext, run: RetireRun): Promise<number> {
  const { sql, out, err, embedConfig, recorded } = ctx;
  const { key: RETIRE_KEY, col, dryRun: DRY_RUN, stoppedEarly } = run;
  const key = RETIRE_KEY!;
  const named = parseReembedKey(key);
  // Every call is returned: the refusal is run()'s code (test-engines holds that).
  const refuse = (why: string): number => {
    err(`\n  Refusing --retire ${key}: ${why} Nothing was written.`);
    return 2;
  };
  if (!key.startsWith(REEMBED_KEY_PREFIX)) return refuse(`its key does not start with ${REEMBED_KEY_PREFIX}, so it is another tool's pass, not this one's.`);
  // The current model at the current width — a suffix or not — is a pass that
  // can be finished, or whose failed rows can be accepted: the recorded model,
  // and this shell's when nothing is recorded (a record deleted by hand around
  // a running pass must not make that pass retireable — first review pass);
  // the recorded width, and the column's when none is recorded (a hand-applied
  // schema; preflight resolves the width the same way, so the two agree on
  // which keys are superseded — first review pass).
  const currentModel = recorded.embedding_model ?? embedConfig.embeddingModel;
  // The column is the width authority — see the header (third review pass).
  const currentDim = Number(col.width);
  const isCurrent = (model: string) => named !== null && named.model === model && named.dim === currentDim;
  const refuseCurrent = (model: string, how: string) =>
    refuse(
      `it names the ${how} model (${model} @ ${currentDim}), so its pass can be finished —\n` +
        `  cd db && OB1_EMBEDDING_MODEL=${shellWord(model)} bun reembed.ts --url … --job ${shellWord(key)} — or its failed rows accepted with --accept-failed.\n` +
        `  --retire is for a pass the record has moved on from.`
    );
  if (isCurrent(currentModel)) return refuseCurrent(currentModel, recorded.embedding_model === undefined ? "configured" : "recorded");
  // The lease check and the DELETE in one transaction, the key's rows locked:
  // claim_thoughts skips locked rows, so a claim cannot be taken between the
  // two and lost under the DELETE. The DELETE takes exactly the rows locked,
  // and the record's row is read FOR UPDATE here: a --switch-model back to
  // this key's model — its record and its pool in one transaction — either
  // committed first and is seen, or waits on the row until this commits (second
  // review pass read it plainly, and a switch that locked none of the key's
  // rows could commit unseen in between — third).
  if (!DRY_RUN && stoppedEarly(stoppedBefore("--retire"))) return 130;
  const outcome = await sql.begin(async (tx: SQL) => {
    const rows = (await tx`
      SELECT thought_id::text AS id, status, (status = 'claimed' AND ttl_expires_at >= now()) AS live
      FROM thought_work_claims WHERE work_type = ${key} FOR UPDATE`) as { id: string; status: string; live: boolean }[];
    const [nowRecorded] = (await tx`SELECT value FROM ob1_config WHERE key = 'embedding_model' FOR UPDATE`) as { value: string }[];
    const byStatus = [...rows.reduce((m, r) => m.set(r.status, (m.get(r.status) ?? 0) + 1), new Map<string, number>())]
      .sort(([a], [b]) => a.localeCompare(b)).map(([s, c]) => `${c} ${s}`).join(", ");
    const live = rows.filter((r) => r.live).length;
    const movedTo = nowRecorded !== undefined && nowRecorded.value !== recorded.embedding_model && isCurrent(nowRecorded.value) ? nowRecorded.value : null;
    const wrote = rows.some((r) => r.status === "succeeded");
    if (rows.length === 0 || live > 0 || movedTo !== null || DRY_RUN) return { total: rows.length, live, byStatus, movedTo, wrote };
    // Qualified by the key and bounded to the rows locked, the one DELETE this
    // tool makes: the record of a pass the record has moved on from, as 015's
    // fourth principle allows.
    const removed = (await tx`DELETE FROM thought_work_claims WHERE work_type = ${key} AND thought_id = ANY(${sql.array(rows.map((r) => r.id), "TEXT")}::uuid[]) RETURNING 1`) as unknown[];
    return { total: removed.length, live, byStatus, movedTo, wrote };
  });
  if (outcome.total === 0) return refuse("no rows are recorded under that key — nothing to retire (a typo in the key is the likelier cause; --status --job <key> shows what a key holds).");
  if (outcome.live > 0) return refuse(`${outcome.live} row(s) under it are leased right now — a pass under this key is running; stop it first, or wait for the leases to expire.`);
  if (outcome.movedTo !== null) return refuseCurrent(outcome.movedTo, "recorded — the record moved to it while this ran —");
  if (DRY_RUN) {
    out(`\n  would: retire ${key} — remove its ${outcome.total} row(s) (${outcome.byStatus}). Nothing was written.`);
  } else {
    out(`\n  retired ${key}: ${outcome.total} row(s) removed (${outcome.byStatus}).`);
    // Judged against the CURRENT model, not this shell's — the shell that ran
    // the abandoned switch is still configured for the model it abandoned
    // (third review pass) — and worded by what the pass did.
    out(
      outcome.wrote && named !== null
        ? `  The vectors that pass wrote are still at ${named.model}; preflight's vector models check reports them until they are re-embedded:`
        : "  That pass wrote no vector; the record of it is gone and the corpus stands as it was:"
    );
    await printCorpusByModel(ctx, currentModel);
  }
  return 0;
}

/** What --accept-failed reads beyond the context: the ids it was given, --all, the schema's refusal, --dry-run, and the run's check of the caller's signal. */
export type AcceptRun = { ids: readonly string[]; all: boolean; refusalSchema: string | null; dryRun: boolean; stoppedEarly: (line?: string) => boolean };

/**
 * --accept-failed <thought-id…> or --all: mark failed rows succeeded with the
 * operator's caveat, each keeping the vector it has, after its refusals; under
 * --dry-run, say which it would accept. Returns the run's exit code.
 */
export async function acceptFailed(ctx: StatusContext, run: AcceptRun): Promise<number> {
  const { sql, job: JOB, out, err, embedConfig, target: TARGET, recorded, modelChange, refusalJob } = ctx;
  const { standingBound } = ctx.rules;
  const { ids: ACCEPT_IDS, all: ACCEPT_ALL, refusalSchema, dryRun: DRY_RUN, stoppedEarly } = run;
  const refuse = (why: string): number => {
    err(`\n  Refusing --accept-failed: ${why} Nothing was written.`);
    return 2;
  };
  if (refusalJob) return refuse(refusalJob.trim());
  // 021 whole, as a run needs it: acceptance is read against the label, and
  // 021's evidence backfill — which the remedy for an older body re-runs —
  // would read an accepted row as proof the thought is AT the key's model; see
  // "Saying I know" (first and second review passes).
  if (refusalSchema) {
    return refuse(
      `${refusalSchema.trim()}\n` +
        `  --accept-failed needs the same: acceptance is read against the label, and 021's backfill reads a succeeded row — an accepted\n` +
        `  one included — as proof the thought is at the key's model.`
    );
  }
  // Ids AFTER --all are the scanner's to refuse (it takes nothing); this is the list before it.
  if (ACCEPT_ALL && ACCEPT_IDS.length > 0) {
    return refuse(`--all takes no ids beside it — name the rows, or accept every failed row under ${JOB} with --all alone.`);
  }
  if (modelChange) {
    return refuse(
      `ob1_config records ${recorded.embedding_model} and this shell is configured for ${embedConfig.embeddingModel}, so the failed rows under\n` +
        `  ${JOB} belong to a pass that has not recorded itself. Run it — --switch-model — and accept what it leaves; or, if\n` +
        `  ${embedConfig.embeddingModel} is simply set wrong in this shell, fix it instead.`
    );
  }
  // With whether the thought has a vector to keep: one with none is invisible
  // to semantic search, and an accepted row would be the last thing to say so
  // (second review pass) — refused by id, passed over and said under --all.
  // …and whether the thought was written since the attempt read it while not
  // at the target — an acceptance every reader would treat as void from the
  // start, and the next run would spend (third review pass); a thought at the
  // target needs no reader to leave it, so the worker's own head-window write
  // does not count against it.
  const failedRows = (await sql`
    SELECT thought_id::text AS id, last_error, (x.embedding IS NULL) AS vectorless,
           (x.embedding IS NOT NULL AND x.embedding_model IS DISTINCT FROM ${TARGET} AND NOT (${standingBound()})) AS edited_since
    FROM thought_work_claims
    JOIN thoughts x ON x.id = thought_id
    WHERE work_type = ${JOB} AND status = 'failed' ORDER BY finished_at DESC`) as { id: string; last_error: string | null; vectorless: boolean; edited_since: boolean }[];
  const describe = (r: { id: string; last_error: string | null; vectorless?: boolean; edited_since?: boolean }) =>
    `    ${r.id}  ${r.vectorless ? "(no vector) " : r.edited_since ? "(written since the attempt) " : ""}${r.last_error ?? "(no error recorded)"}`;
  if (!ACCEPT_ALL && ACCEPT_IDS.length === 0) {
    return refuse(
      `it needs the rows to accept, by id — --accept-failed <thought-id…> — or --all for every failed row under ${JOB}, said explicitly\n` +
        `  since a provider outage accepted that way hides itself. ${failedRows.length} failed row(s) under ${JOB}${failedRows.length ? ":\n" : "."}` +
        failedRows.slice(0, 20).map(describe).join("\n")
    );
  }
  // The stores' rule (store.ts), so the CLI refuses exactly the ids they answer null for.
  const bad = ACCEPT_IDS.filter((id) => !UUID_RE.test(id));
  // Counted, not repeated: a value --accept-failed takes may be a URL given without --url (cli.ts's rule).
  if (bad.length) return refuse(`${bad.length} of the ${ACCEPT_IDS.length} value(s) after --accept-failed ${bad.length === 1 ? "is" : "are"} not a thought id (a UUID).`);
  const failedIds = new Set(failedRows.map((r) => r.id));
  const asked = [...new Set(ACCEPT_IDS.map((id) => id.toLowerCase()))];
  const notFailed = asked.filter((id) => !failedIds.has(id));
  if (notFailed.length) {
    const states = (await sql`
      SELECT thought_id::text AS id, status FROM thought_work_claims
      WHERE work_type = ${JOB} AND thought_id = ANY(${sql.array(notFailed, "TEXT")}::uuid[])`) as { id: string; status: string }[];
    const stateOf = new Map(states.map((r) => [r.id, r.status]));
    return refuse(
      `not a failed row under ${JOB}: ${notFailed.map((id) => `${id} (${stateOf.get(id) ?? "no row"})`).join(", ")}. Only a failed row can be\n` +
        `  accepted — a pending or leased one has not been tried, a succeeded one needs nothing.`
    );
  }
  const vectorless = failedRows.filter((r) => r.vectorless);
  const noVector = asked.filter((id) => vectorless.some((r) => r.id === id));
  if (noVector.length) {
    return refuse(
      `no vector to keep: ${noVector.join(", ")}. Acceptance keeps the vector a row has; a thought with none is invisible to semantic\n` +
        `  search, and an accepted row would be the last thing to say so. Delete the thought, or fix its text and --retry-failed.`
    );
  }
  const editedSince = failedRows.filter((r) => r.edited_since);
  const edited = asked.filter((id) => editedSince.some((r) => r.id === id));
  if (edited.length) {
    return refuse(
      `written since the attempt read it: ${edited.join(", ")}. The content the provider refused is not the content the row has now, and\n` +
        `  the acceptance would be void as written — every reader applies that bound, and the next run would return the row with it gone.\n` +
        `  --retry-failed tries the new content; accept what still fails.`
    );
  }
  const passedOver = ACCEPT_ALL ? failedRows.filter((r) => r.vectorless || r.edited_since) : [];
  const ids = ACCEPT_ALL ? failedRows.filter((r) => !r.vectorless && !r.edited_since).map((r) => r.id) : asked;
  if (ids.length === 0) return refuse(`no failed rows under ${JOB}${passedOver.length ? ` to accept as they are (${passedOver.length} passed over, listed by --status)` : ""} — nothing to accept.`);
  const idSet = new Set(ids);
  const chosen = failedRows.filter((r) => idSet.has(r.id));
  const sayPassedOver = () => {
    if (!passedOver.length) return;
    err(
      `  ${passedOver.length} failed row(s) were not accepted — a thought with no vector has nothing to keep, and nothing would say afterwards that it is invisible\n` +
        `  to search (delete it, or fix its text and --retry-failed); one written since the attempt read it has content the provider never saw (--retry-failed\n` +
        `  tries it; accept what still fails):`
    );
    for (const r of passedOver) err(describe(r));
  };
  if (DRY_RUN) {
    out(`\n  would: accept ${chosen.length} failed row(s) under ${JOB} — each becomes succeeded with the caveat "${ACCEPTED_CAVEAT_PREFIX}<the failure>", keeping the vector it has:`);
    for (const r of chosen) out(describe(r));
    sayPassedOver();
    out("  Nothing was written.");
    return 0;
  }
  // The row's timestamps stay the failure's — the bound is claimed_at (see the
  // header). 015 stamps finished_at on every failed row, released or reaped;
  // the COALESCE covers a hand-written one.
  // What is printed is what was written: a row another process returned to the
  // pool between the list above and this statement is not accepted, and is not
  // listed as if it were (first review pass).
  if (stoppedEarly(stoppedBefore("--accept-failed"))) return 130;
  const written = (await sql`
    UPDATE thought_work_claims
       SET status = 'succeeded', finished_at = COALESCE(finished_at, now()),
           last_error = ${ACCEPTED_CAVEAT_PREFIX} || COALESCE(last_error, '(no error recorded)')
     WHERE work_type = ${JOB} AND status = 'failed' AND thought_id = ANY(${sql.array(ids, "TEXT")}::uuid[])
     RETURNING thought_id::text AS id, last_error`) as { id: string; last_error: string }[];
  out(
    `\n  ${written.length} failed row(s) accepted under ${JOB}${ACCEPT_ALL ? " (--all: a provider outage accepted this way hides itself; --status lists the caveats)" : ""}` +
      ` — each keeps the vector it has, and its row says so:`
  );
  for (const r of written) out(`    ${r.id}  ${r.last_error}`);
  if (written.length < chosen.length) err(`  ${chosen.length - written.length} of the rows named left 'failed' meanwhile — returned to the pool by another process — and were not accepted.`);
  sayPassedOver();
  out("  --retry-fallbacks returns them to the pool on the day the cause changes; an edit to the thought reopens it by itself.");
  const c = await counts(ctx);
  printCounts(ctx, c, "status");
  const corpus = await printCorpusByModel(ctx);
  printPreflightNote(ctx, c, corpus, judgedAsPreflight(ctx, false));
  return 0;
}

/**
 * What --status and --dry-run read beyond the context: which was asked, what
 * a run would refuse on, and the options a dry run's "would" line names.
 * retryFailed is the start's value: --retry-failed, unless the run records the model.
 */
export type StatusRun = {
  statusOnly: boolean;
  dryRun: boolean;
  refusalForRun: string | null;
  switchModel: boolean;
  follow: number;
  retryFailed: boolean;
  retryFallbacks: boolean;
  workers: number;
  batch: number;
  ttl: number;
  heartbeat: number;
};

/**
 * --status, or --dry-run: the pool's counts, the corpus by model, preflight's
 * note and what a run would refuse on (--status), the lease holders, the
 * failed rows, the caveats and the duplicate groups. A dry run then says what
 * a run would do, or refuse. It reads and prints, writes nothing to the database,
 * and returns the run's exit code: 0, or 2 when a dry run says a run would
 * refuse.
 */
export async function printStatus(ctx: StatusContext, run: StatusRun): Promise<number> {
  const { sql, job: JOB, out, err, embedConfig, backfill: BACKFILL, recordModel, modelChange } = ctx;
  const { doneButNotAtTarget } = ctx.rules;
  const { statusOnly: STATUS_ONLY, dryRun: DRY_RUN, refusalForRun, switchModel: SWITCH_MODEL, follow: FOLLOW, retryFailed, retryFallbacks, workers: WORKERS, batch: BATCH, ttl: TTL, heartbeat: HEARTBEAT } = run;
  const c = await counts(ctx);
  printCounts(ctx, c, STATUS_ONLY ? "status" : "before");
  const corpus = await printCorpusByModel(ctx);
  if (STATUS_ONLY) printPreflightNote(ctx, c, corpus, judgedAsPreflight(ctx, false));
  // What a run would refuse on, said here too: --status is the mode the
  // operator reads first, and the 021 remedy is the migrator's (SMD-1193). The
  // same three a run judges; not beside --dry-run, whose "would: refuse" line
  // below is the same text.
  if (STATUS_ONLY && !DRY_RUN && refusalForRun) err(`\n  a run would refuse:${refusalForRun}`);
  if (c.claimed > 0) for (const h of await leaseHolders(sql, JOB)) out(describeHolder(h, JOB));
  if (c.failed > 0) {
    err(`  failed rows (${Math.min(c.failed, 10)} of ${c.failed}):`);
    await failuresAndHint(ctx);
  }
  if (c.fellBack > 0) await printFallbacks(ctx, c.fellBack);
  await printDuplicateGroups(ctx);
  if (DRY_RUN) {
    if (refusalForRun) {
      err(`\n  would: refuse.${refusalForRun}`);
      return 2;
    }
    // Recording the model starts this pass over (see the header) — the failed
    // rows and the expired leases count towards the run, and --retry-failed
    // adds nothing; the data rule's rows count on every run, and the caveats
    // --retry-fallbacks would return are those the data rule leaves.
    const countWhere = async (where: ReturnType<typeof withCaveat>) =>
      Number((await sql`SELECT count(*)::int AS n FROM thought_work_claims WHERE work_type = ${JOB} AND (${where})`)[0].n);
    const restart = recordModel ? await countWhere(staleUnderThisJob(ctx)) : 0;
    // The rows the start-over takes first are not the data rule's to count
    // again (under a backfill key the start-over takes every terminal row).
    const notAt = recordModel
      ? await countWhere(sql`(${doneButNotAtTarget()}) AND NOT (${staleUnderThisJob(ctx)})`)
      : await countWhere(doneButNotAtTarget());
    const fallbacks = retryFallbacks
      ? await countWhere(recordModel ? sql`(${caveatsAtTarget(ctx)}) AND NOT (${staleUnderThisJob(ctx)})` : caveatsAtTarget(ctx))
      : 0;
    const unlabelled = await unlabelledPooled(ctx, false, { retryFailed, retryFallbacks });
    // Said as what a run WITH the flag would do when the flag is missing: the
    // run itself refuses, and this line must not read as its plan.
    out(
      `\n  would: ${modelChange && !SWITCH_MODEL ? (FOLLOW ? "refuse — a follower never switches the model (model-switch); a run by hand with --switch-model would: " : "refuse without --switch-model; with it: ") : ""}` +
        `${recordModel ? `record ${embedConfig.embeddingModel} in ob1_config; ` : ""}` +
        `${restart ? `start this pass over (${restart} ${BACKFILL ? "terminal" : "failed"} row(s) or expired lease(s) from before the change return to the pool); ` : ""}` +
        `${notAt ? `return ${notAt} succeeded row(s) whose thought is not at ${embedConfig.embeddingModel} to the pool; ` : ""}` +
        `${retryFailed ? `return ${c.failed} failed rows to the pool; ` : ""}` +
        `${retryFallbacks ? `return ${fallbacks} rows succeeded with a caveat to the pool; ` : ""}` +
        `add ${c.unpooled} thoughts to the pool; run ${WORKERS} worker(s), ${BATCH} per claim, ${TTL} s leases renewed every ${HEARTBEAT} s, ` +
        `over ${c.pending + c.unpooled + restart + notAt + (retryFailed ? c.failed : 0) + fallbacks} rows` +
        `${unlabelled ? ` — ${unlabelled} of them unlabelled (nothing vouches for their model; re-embedding is what labels them)` : ""}. Nothing was written.`
    );
  }
  return 0;
}
