/**
 * extract-status.ts — where extract-entities.ts's pass stands (SMD-4313): the
 * pool's counts and the graph's, the rows extracted in part, the windows kept
 * on a claim that did not finish, the rows a run or a --switch-key returns to
 * the pool, and printStatus, which is --status and --dry-run.
 *
 * It is the engine's status half, moved into a module of its own so that the
 * operator's reads and the run's loop no longer share one closure. The run
 * calls most of it too. It does not call printStatus, printKept or countRows,
 * and it reaches prefixOnlyRow only through printPartials. It calls the rest
 * at its start (--switch-key's return, and the --retry-partial or
 * --retry-left-out statement), at each pass (the counts, and at the first
 * pass the return of the rows another key read since), and in its summary.
 *
 * Each function that reads the run takes the run's StatusContext, which
 * extractWith builds once its job and windowing are settled, and takes
 * anything else it reads as arguments. No function keeps state between
 * calls, and importing the module does nothing.
 *
 * The server image (server-portable/Dockerfile) copies it beside
 * extract-entities.ts, which the coordinator runs as its extract pass and
 * its sleep pass imports; db/test-coordinator.ts holds that copy list to the
 * passes' import graph.
 */

import type { SQL } from "bun";
import type { EmbedConfig } from "../server-portable/embed.ts";
import { MALFORMED_WINDOWS_MARK, OVER_BOUND_MARK, PARTIAL_CAVEAT_PREFIX, type ExtractWindowing } from "../server-portable/entities.ts";
import { describeHolder, leaseHolders } from "./lease.ts";
import type { Writer } from "./cli.ts";
import { printFailures } from "./claim-loop.ts";
import { REQUEUE_SET_SQL } from "./pass-keys.mjs";

/**
 * What the status half reads of a run: its connection, its job (the
 * extraction key whose rows it counts), the writer it prints through, the
 * configuration it runs under, and the windowing a kept window is matched
 * against.
 */
export type StatusContext = { sql: SQL; job: string; out: Writer["out"]; err: Writer["err"]; cfg: EmbedConfig; windowing: ExtractWindowing };

/**
 * A succeeded row extracted in part: 028's caveat rule, the caveat this
 * worker writes for it — over a prefix (SMD-2240), or with windows left out
 * as malformed (SMD-2260), or both. One predicate for the counts, the lists
 * and --retry-partial, so they cannot disagree about which rows are partial.
 */
export const partialRow = ({ sql }: StatusContext) => sql`status = 'succeeded' AND last_error IS NOT NULL AND starts_with(last_error, ${PARTIAL_CAVEAT_PREFIX})`;
/**
 * Of the partial rows, those with windows left out as malformed — a row that
 * is also a prefix included, since a model or budget change is what retries
 * it — and those extracted over a prefix only: the two kinds, apart.
 */
export const leftOutRow = (ctx: StatusContext) => ctx.sql`${partialRow(ctx)} AND strpos(last_error, ${MALFORMED_WINDOWS_MARK}) > 0`;
export const prefixOnlyRow = (ctx: StatusContext) => ctx.sql`${partialRow(ctx)} AND strpos(last_error, ${MALFORMED_WINDOWS_MARK}) = 0`;

/**
 * `partial` is a subset of `succeeded`: the rows extracted in part; `leftOut`
 * is the subset of those with windows left out as malformed, and `leftOutOver`
 * the subset of THOSE over the bound too — a retry reads them to the bound.
 */
export type Counts = { pending: number; claimed: number; succeeded: number; partial: number; leftOut: number; leftOutOver: number; failed: number; unpooled: number; thoughts: number };
export async function counts(ctx: StatusContext): Promise<Counts> {
  const { sql, job: JOB } = ctx;
  const rows = (await sql`
    SELECT status, count(*)::int AS c, count(*) FILTER (WHERE ${partialRow(ctx)})::int AS partial, count(*) FILTER (WHERE ${leftOutRow(ctx)})::int AS left_out,
           count(*) FILTER (WHERE ${leftOutRow(ctx)} AND strpos(last_error, ${OVER_BOUND_MARK}) > 0)::int AS left_out_over
    FROM thought_work_claims WHERE work_type = ${JOB} GROUP BY status`) as { status: string; c: number; partial: number; left_out: number; left_out_over: number }[];
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.c)]));
  const partial = rows.reduce((n, r) => n + Number(r.partial), 0);
  const leftOut = rows.reduce((n, r) => n + Number(r.left_out), 0);
  const leftOutOver = rows.reduce((n, r) => n + Number(r.left_out_over), 0);
  const [{ unpooled, thoughts }] = await sql`
    SELECT count(*)::int AS thoughts,
           count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${JOB}))::int AS unpooled
    FROM thoughts t`;
  return { pending: by.pending ?? 0, claimed: by.claimed ?? 0, succeeded: by.succeeded ?? 0, partial, leftOut, leftOutOver, failed: by.failed ?? 0, unpooled: Number(unpooled), thoughts: Number(thoughts) };
}

/**
 * A finished row of this job (`c`) whose thought another extraction key's
 * POOL read after it (SMD-2607): that key's finished claim row for the
 * thought is the later one. Every run returns these to the pool at its
 * first pass, so a brain whose key was moved back with nothing returned (a
 * switch before this rule, or the record set by hand) is mended by its
 * next run. A row read again finishes last, so it is not returned twice.
 *
 * The claim row is the only sign (SMD-4579). The other key's lineage on the
 * thought's entities was a second one, and it is true as well of a thought
 * another model was run over on purpose, with no pool: both dogfood brains
 * held 22 the 27B had read once, in September, which an unattended run
 * would have read again under the recorded key. A reading written outside
 * the pools is the operator's, and stands until a --switch-key asks for
 * the brain under this key (unvouched, below). What that gives up: a
 * thought the other key's pool read and that was then edited, its row
 * there pending again, on a brain moved back before SMD-2607 — returned by
 * no run, and by any switch made since.
 */
export const readSince = ({ sql }: StatusContext) => sql`c.status = 'succeeded' AND EXISTS (
  SELECT 1 FROM thought_work_claims o
   WHERE o.thought_id = c.thought_id AND o.work_type <> c.work_type AND starts_with(o.work_type, 'extract:')
     AND o.status = 'succeeded' AND o.finished_at > c.finished_at)`;
/**
 * The rows a switch to this key returns as it records it (SMD-2607), the
 * ones it cannot show are this key's reading of the text their thought
 * holds: the failed ones and the leases expired with no live holder, as
 * reembed.ts's model change returns its own; the finished ones another key
 * read since; and the finished ones with no lineage row of this key at the
 * thought's fingerprint. 016's trigger pools an edit under the recorded key
 * alone, so a thought edited while another key was recorded kept its row
 * here, and a reading that named nothing left no lineage row to compare;
 * nor has a thought whose entities another key wrote outside its pool one
 * of this key's, so a switch returns it too (SMD-4579). A finished row its
 * lineage vouches for is left: a trial of another model over a few
 * thoughts does not send the rest again.
 */
export const unvouched = (ctx: StatusContext) => ctx.sql`c.status = 'failed' OR (c.status = 'claimed' AND c.ttl_expires_at < now()) OR (${readSince(ctx)})
  OR (c.status = 'succeeded' AND NOT EXISTS (
    SELECT 1 FROM derivations d JOIN thoughts t ON t.id = d.artifact_id
     WHERE d.artifact_kind = 'entities' AND d.artifact_id = c.thought_id AND d.produced_by = c.work_type
       AND d.input_fingerprints[1] = COALESCE(t.content_fingerprint, content_fingerprint_of(t.content))))`;
/** unvouched's four kinds in words, for the three lines that count them. */
export const UNVOUCHED_WORDS = "failed, lapsed, read by another key since, or not shown to be its reading of the text the thought holds";
export const countRows = async ({ sql, job: JOB }: StatusContext, where: ReturnType<typeof readSince>): Promise<number> =>
  Number((await sql`SELECT count(*)::int AS n FROM thought_work_claims c WHERE c.work_type = ${JOB} AND (${where})`)[0].n);
/**
 * Return this job's rows a predicate selects to the pool, as if never
 * tried; how many. `behind`: dated now, not where each was first pooled, so
 * a run's own mending waits behind the captures already pending (review
 * pass 2) — the word reembed-status.ts's requeue uses.
 */
export const returnRows = async ({ job: JOB }: StatusContext, tx: SQL, where: ReturnType<typeof readSince>, behind = false): Promise<number> =>
  Number((await tx`
    WITH back AS (
      UPDATE thought_work_claims c SET ${tx.unsafe(REQUEUE_SET_SQL)}${behind ? tx`, enqueued_at = GREATEST(enqueued_at, now())` : tx``}
       WHERE c.work_type = ${JOB} AND (${where}) RETURNING 1)
    SELECT count(*)::int AS n FROM back`)[0].n);

/** The two kinds of partial row in words, a kind with no rows omitted, and how many of the second are over the bound too: "1 over a prefix only, 2 with windows left out as malformed, 1 of those also over the bound". */
export function partialKinds(partial: number, leftOut: number, leftOutOver = 0): string {
  return [
    partial - leftOut ? `${partial - leftOut} over a prefix only` : "",
    leftOut ? `${leftOut} with windows left out as malformed` : "",
    leftOutOver ? `${leftOutOver} of those also over the bound` : "",
  ].filter(Boolean).join(", ");
}

export function printCounts({ out }: StatusContext, c: Counts, label: string): void {
  out(
    `  ${label}: ${c.thoughts} thoughts — ${c.succeeded} extracted${c.partial ? ` (${partialKinds(c.partial, c.leftOut, c.leftOutOver)})` : ""}, ${c.failed} failed, ` +
      `${c.claimed} in flight, ${c.pending} pending, ${c.unpooled} not yet in the pool`
  );
}

export async function printGraph({ sql, out }: StatusContext): Promise<void> {
  const [g] = await sql`
    SELECT (SELECT count(*)::int FROM ob1_entities) AS entities,
           (SELECT count(*)::int FROM thought_entities) AS mentions,
           (SELECT count(*)::int FROM ob1_entity_edges) AS edges,
           (SELECT count(DISTINCT thought_id)::int FROM thought_entities) AS thoughts_with_entities`;
  const byType = (await sql`SELECT entity_type, count(*)::int AS c FROM ob1_entities GROUP BY entity_type ORDER BY c DESC`) as { entity_type: string; c: number }[];
  out(
    `  graph: ${g.entities} entities (${byType.map((t) => `${t.c} ${t.entity_type}`).join(", ") || "none"}), ` +
      `${g.mentions} mentions across ${g.thoughts_with_entities} thoughts, ${g.edges} edges`
  );
}

/** The rows extracted in part, each with its caveat, one list per kind — succeeded, so on stdout, not among the failures. */
export async function printPartials(ctx: StatusContext, c: Counts, limit = 10): Promise<void> {
  const { sql, job: JOB, out, cfg } = ctx;
  const prefixOnly = c.partial - c.leftOut;
  if (prefixOnly > 0) {
    const rows = (await sql`
      SELECT thought_id, last_error FROM thought_work_claims
      WHERE work_type = ${JOB} AND ${prefixOnlyRow(ctx)} ORDER BY finished_at DESC LIMIT ${limit}`) as { thought_id: string; last_error: string }[];
    // Each caveat names the bound its row was read under; the bound in force may
    // already be wider, so the advice names it rather than saying "raise" (review pass 1).
    out(`  extracted over a prefix only (${Math.min(prefixOnly, limit)} of ${prefixOnly}) — the rest of each is not in the graph; --retry-partial re-extracts them over at most ${cfg.extractMaxWindows} windows (OB1_EXTRACT_MAX_WINDOWS${cfg.extractMaxWindowsFrom === "default" ? " unset" : ""}), more than a row read under a smaller bound got; raise it for more:`);
    for (const r of rows) out(`    ${r.thought_id}  ${r.last_error}`);
  }
  if (c.leftOut > 0) {
    const rows = (await sql`
      SELECT thought_id, last_error FROM thought_work_claims
      WHERE work_type = ${JOB} AND ${leftOutRow(ctx)} ORDER BY finished_at DESC LIMIT ${limit}`) as { thought_id: string; last_error: string }[];
    // Closer to a failure than a prefix is: the bound decided a prefix, the
    // model's answers decided these (SMD-2260).
    // The model is the lever, and a changed OB1_METADATA_MODEL is another
    // key: --job keeps the retry on this pool's rows (review pass 2 — the
    // advice without it was refused, or with --switch-key found no rows).
    // --limit holds the larger model to these rows: the workers claim pending
    // rows by enqueued_at, and a returned row keeps its own, so a pending row
    // older than it is claimed in its place (review passes 3 and 4) — and a
    // worker of this pool running beside it takes returned rows as they land.
    const backlog = c.pending ? `; ${c.pending} pending row(s) of this pool may be claimed by that model in place of some of these — drain them first` : "";
    out(`  extracted with windows left out (${Math.min(c.leftOut, limit)} of ${c.leftOut}) — the model's answers for them were ${MALFORMED_WINDOWS_MARK}, and their text is not in the graph; --retry-left-out re-extracts them, and another model kept to this pool may be worth trying (OB1_METADATA_MODEL=<model> … --job ${JOB} --retry-left-out --limit ${c.leftOut}, no other worker of this pool running${backlog}); each over the bound is read to the bound in force, OB1_EXTRACT_MAX_WINDOWS (${cfg.extractMaxWindows}):`);
    for (const r of rows) out(`    ${r.thought_id}  ${r.last_error}`);
  }
}

/**
 * The thoughts with windows kept from a claim that did not finish, or with
 * stops counted (093, SMD-2694) — pending, in flight or failed, the newest
 * first, each row of the text and windowing in force (one of earlier text is
 * replaced at the next claim, review pass 1) — each with how many windows
 * are kept and how many stops took it, the latest of them in a row with
 * none gained, and how many of the sleep scheduler's own cuts (101,
 * SMD-3060; none before it). Nothing on a brain before 093, or under a role
 * that cannot read it.
 */
export async function printKept({ sql, job: JOB, out, windowing: WINDOWING }: StatusContext, limit = 10): Promise<void> {
  let rows: { thought_id: string; status: string; windows: number | null; kept: number; stops: number; stalled: number; cuts: number; total: number }[];
  try {
    // A brain before 101 has no cuts to read: none said. Probed as the read
    // below resolves the table, unqualified (review pass 3).
    const [{ cuts }] = (await sql`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('extraction_progress') AND attname = 'cuts' AND NOT attisdropped) AS cuts`) as { cuts: boolean }[];
    rows = (await sql`
      SELECT e.thought_id, c.status, e.windows, (SELECT count(*)::int FROM jsonb_object_keys(e.parts)) AS kept, e.stops, CASE WHEN e.gained > 0 THEN 0 ELSE e.stalled END AS stalled,
             ${cuts ? sql`e.cuts` : sql`0`} AS cuts, count(*) OVER ()::int AS total
        FROM extraction_progress e JOIN thought_work_claims c USING (thought_id, work_type) JOIN thoughts t ON t.id = e.thought_id
       WHERE e.work_type = ${JOB} AND c.status IN ('pending', 'claimed', 'failed') AND e.windowing = ${JSON.stringify(WINDOWING)}
         AND e.fingerprint = COALESCE(t.content_fingerprint, content_fingerprint_of(t.content))
       ORDER BY e.updated_at DESC LIMIT ${limit}`) as typeof rows;
  } catch (e) {
    const code = (e as { errno?: string; code?: string }).errno ?? (e as { code?: string }).code;
    if (code === "42P01" || code === "42501") return;
    throw e;
  }
  if (rows.length === 0) return;
  out(`  windows kept, or stops or the scheduler's cuts counted, on a claim that did not finish (${rows.length} of ${rows[0].total}) — the next claim of the same text sends only the windows still to do (SMD-2694):`);
  for (const r of rows) {
    const kept = r.kept ? `${r.kept}${r.windows ? ` of ${r.windows}` : ""} window(s) kept` : "no window kept";
    out(`    ${r.thought_id}  ${r.status}, ${kept}, ${r.stops} stop(s)${r.stalled ? `, the last ${r.stalled} with none gained` : ""}${r.cuts ? `, and ${r.cuts} cut(s) of the scheduler's own` : ""}`);
  }
}

/**
 * What --status and --dry-run read of the run beyond its context: the key
 * ob1_config records, which of the two was asked, and the options a dry run's
 * "would" line names.
 */
export type StatusRun = { recordedKey: string | undefined; statusOnly: boolean; dryRun: boolean; retryFailed: boolean; retryPartial: boolean; retryLeftOut: boolean; limit: number; workers: number; ttl: number; heartbeat: number };

/**
 * --status or --dry-run: the pool's counts, the lease holders, the graph,
 * the rows extracted in part, the failed rows and the windows kept. --status
 * also says how many rows a run would return to the pool, and a dry run ends
 * with what a run would do. It reads and prints, writes nothing to the
 * database, and returns the run's exit code, 0.
 */
export async function printStatus(ctx: StatusContext, run: StatusRun): Promise<number> {
  const { sql, job: JOB, out, err, cfg } = ctx;
  const { recordedKey, statusOnly: STATUS_ONLY, dryRun: DRY_RUN, retryFailed: RETRY_FAILED, retryPartial: RETRY_PARTIAL, retryLeftOut: RETRY_LEFT_OUT, limit: LIMIT, workers: WORKERS, ttl: TTL, heartbeat: HEARTBEAT } = run;
  const c = await counts(ctx);
  // What a run would return to the pool (SMD-2607): under another key than the recorded one, the switch's rows; under the recorded one, the rows another key's pool read since.
  const switching = !!recordedKey && recordedKey !== JOB;
  const toReturn = await countRows(ctx, switching ? unvouched(ctx) : readSince(ctx));
  printCounts(ctx, c, STATUS_ONLY ? "status" : "before");
  if (STATUS_ONLY && toReturn > 0) {
    out(switching
      ? `  the brain used ${JOB} before: a --switch-key run returns ${toReturn} of its row(s) to the pool — ${UNVOUCHED_WORDS}`
      : `  ${toReturn} finished row(s) are of thoughts another extraction key's pool read since: the next run returns them to the pool`);
  }
  if (c.claimed > 0) for (const h of await leaseHolders(sql, JOB)) out(describeHolder(h, JOB));
  await printGraph(ctx);
  if (c.partial > 0) await printPartials(ctx, c);
  if (c.failed > 0) {
    err(`  failed rows (${Math.min(c.failed, 10)} of ${c.failed}):`);
    await printFailures(sql, JOB, err);
  }
  await printKept(ctx);
  if (DRY_RUN) {
    // A partial row is a finished one, so it can be among the rows a run returns by itself too: then the sum is an upper bound, and the line says so (review pass 2).
    const retriedPartial = RETRY_PARTIAL ? c.partial : RETRY_LEFT_OUT ? c.leftOut : 0;
    const todo = c.pending + c.unpooled + toReturn + (RETRY_FAILED && !switching ? c.failed : 0) + retriedPartial;
    const atMost = toReturn > 0 && retriedPartial > 0 ? "at most " : "";
    out(
      `\n  would: ${recordedKey === JOB ? "" : `record ${JOB} in ob1_config so new captures enqueue; `}` +
        `${toReturn > 0 ? (switching ? `return ${toReturn} of this key's row(s) from an earlier use to the pool (${UNVOUCHED_WORDS}); ` : `return ${toReturn} finished row(s) another extraction key's pool read since to the pool; `) : ""}` +
        `${RETRY_FAILED && !switching ? `return ${c.failed} failed rows to the pool; ` : ""}` +
        `${RETRY_PARTIAL ? `return ${c.partial} row(s) extracted in part to the pool${c.partial ? ` (${partialKinds(c.partial, c.leftOut, c.leftOutOver)})` : ""}; ` : RETRY_LEFT_OUT ? `return ${c.leftOut} row(s) with windows left out to the pool${c.leftOut ? ` (${partialKinds(c.leftOut, c.leftOut, c.leftOutOver)})` : ""}; ` : ""}` +
        `add ${c.unpooled} thoughts to the pool; send ${atMost}${LIMIT ? Math.min(LIMIT, todo) : todo} thought(s) to ${cfg.metadataModel} ` +
        `with ${WORKERS} worker(s), ${TTL} s leases renewed every ${HEARTBEAT} s. Nothing was written.`
    );
  }
  return 0;
}
