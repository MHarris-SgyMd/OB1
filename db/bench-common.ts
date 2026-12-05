/**
 * bench-common.ts — the statistics and plan helpers the db/ benches share
 * (SMD-4748). Each bench once carried its own copies, and two had drifted:
 *
 * - bench-load.ts and bench-live.ts each exported a `percentile(sorted, p)`,
 *   one taking p as a fraction (0.99) and one as a percent (99). Importing the
 *   wrong one gave the maximum, or a value near the bottom, without a word.
 *   `nearestRank` takes a whole percent from 2 to 100 and refuses a fraction,
 *   and 1.
 * - The milliseconds formatter was written six times in two rounding rules.
 *   `fmtMs` keeps one decimal from 10 ms up, where three of the copies kept none.
 *
 * The median was written four times, and inline in five more places, and
 * `change`, `describePlan` and `indexScans` twice each, all copies alike.
 *
 * Every helper but `indexScans`, which reads a server's statistics, is a pure
 * function that test-schema.ts [73] drives.
 */
import type { SQL } from "bun";

/**
 * The nearest-rank percentile of an ascending list: the smallest value that at
 * least `pct` percent of the list is at or under. NaN for an empty list.
 *
 * `pct` is a whole percent from 2 to 100, and anything else is refused. That
 * refuses every fraction: 0.99 was bench-load.ts's unit for the 99th
 * percentile, and read as a percent it is the 1st, near the bottom (the minimum
 * for 101 values or fewer). It refuses 1 too: as a fraction 1 meant the
 * maximum, and as a percent it is the 1st percentile again. A whole percent
 * keeps the rank in integers, so no rank lands one off by a rounding error
 * (`0.07 * 100` is not 7).
 */
export function nearestRank(sorted: readonly number[], pct: number): number {
  if (!(Number.isInteger(pct) && pct >= 2 && pct <= 100)) throw new RangeError(`nearestRank takes a whole percent from 2 to 100, got ${pct}`);
  if (sorted.length === 0) return NaN;
  // With pct in 2..100 and n at least 1, the rank is 1 to n: no clamp is needed.
  return sorted[Math.ceil((pct * sorted.length) / 100) - 1];
}

/**
 * The median of a list in any order: the upper middle of an even count, so one
 * rank above `nearestRank(sorted, 50)` there. The list is not sorted in place.
 * Refused for an empty list: a bench whose median has no samples has lost its
 * measurement, and printing NaN as a timing would look like a result.
 */
export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new RangeError("median of no samples");
  return [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
}

/**
 * Milliseconds for a reader: two decimals while the figure reads under 10, one
 * from 10 ms up, and a negative figure (an overhead that came out below zero)
 * by its size, so -12.34 ms reads "-12.3 ms". The choice is made on the figure
 * rounded to two decimals, so 9.996 ms reads "10.0 ms" where every copy this
 * replaced printed "10.00 ms"; the one decimal is rounded from the figure
 * itself, so 10.249 ms reads "10.2 ms".
 */
export function fmtMs(ms: number): string {
  const two = ms.toFixed(2);
  return Math.abs(Number(two)) < 10 ? `${two} ms` : `${ms.toFixed(1)} ms`;
}

/**
 * Before and after as a ratio, with a dead band.
 *
 * Anything inside ±5% is reported as no change rather than as a number: at these
 * durations that band is measurement noise, and "1.03x faster" invites a reader
 * to believe a difference that a second run would reverse.
 */
export function change(before: number, after: number): string {
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= 0 || before <= 0) return "n/a";
  const r = before / after;
  if (r >= 1.05) return `${r.toFixed(1)}x faster`;
  if (r <= 0.95) return `${(1 / r).toFixed(1)}x slower`;
  return "no change";
}

/**
 * The node type that did the work in an EXPLAIN (FORMAT JSON) plan, which is
 * the answer to "did it use the index". The descent takes the first child with
 * a node type in it and stops at a Bitmap Heap Scan, Index Scan or Seq Scan;
 * with none on that path, the node it ends at names the plan. A single-table
 * probe, as the benches EXPLAIN, has the one path.
 */
export function describePlan(node: Record<string, unknown>): string {
  const t = String(node["Node Type"] ?? "?");
  if (t === "Bitmap Heap Scan" || t === "Index Scan" || t === "Seq Scan") return t;
  for (const k of (node.Plans ?? []) as Array<Record<string, unknown>>) {
    const d = describePlan(k);
    if (d !== "?") return d;
  }
  return t;
}

/**
 * idx_scan for one index, by name.
 *
 * Two calls, and both are load-bearing. A backend accumulates statistics locally
 * and flushes them to the shared collector at most once a second, so reading
 * immediately after a query returns the value from BEFORE it — the first version
 * of this function, in bench-keyword.ts, reported "index not used" at every
 * scale while the timings said 0.59 ms for a query a sequential scan does in
 * 267 ms. The measurement was wrong, not the function.
 * `pg_stat_force_next_flush()` (PG15+) pushes the pending counters out;
 * `pg_stat_clear_snapshot()` then discards this transaction's cached view of
 * them, which is separately necessary because within one transaction the stats
 * snapshot is stable by design.
 */
export async function indexScans(sql: SQL, index: string): Promise<number> {
  await sql`SELECT pg_stat_force_next_flush()`;
  await sql`SELECT pg_stat_clear_snapshot()`;
  const r = await sql`SELECT coalesce(sum(idx_scan), 0)::bigint AS n FROM pg_stat_user_indexes WHERE indexrelname = ${index}`;
  return Number(r[0].n);
}
