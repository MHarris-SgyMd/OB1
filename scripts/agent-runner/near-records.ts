/**
 * near-records.ts — the runner's own claims next door, told from its records (SMD-5415): near.ts's `ownClaims` over
 * the published runs `rework-reads.ts` reads. Apart from near.ts, which brief.ts imports: this module reaches the
 * records' readers, and through them modules that import brief.ts, so near.ts importing it would close a cycle.
 */

import { ownClaims, type IsOwn, type OwnRun } from "./near.ts";
import { publishedRun, readPublished } from "./rework-reads.ts";
import type { ClaimsRead, NeighboursRead } from "./select.ts";

/**
 * `ownClaims` over the runner's own records: its published runs in `<state>/runs/`, each with whether its claim's token
 * is kept in `runnerDir`'s claims directory (rework-reads.ts `readPublished`, as the rework reads read them). A
 * neighbour whose record can't be read, or every neighbour when the runs directory can't be, has no claim of the
 * runner's. `readClaims` answers `unreadable` as a whole when the brain can't be read: then no claim is the runner's.
 */
export async function ownClaimsFrom(
  where: { state: string; runnerDir: string },
  reads: NeighboursRead[],
  readClaims: (keys: string[]) => Promise<Map<string, ClaimsRead> | { unreadable: string }>,
): Promise<IsOwn> {
  // Read the records only when a neighbour one link away holds a live claim on its whole ticket: only such a claim
  // needs telling as the runner's own (one through a settled ticket holds nothing whoever holds it), and most ticks
  // have none. A records read that throws is unreadable: no claim is the runner's, and its claims hold as before.
  const anyLive = reads.some((r) => !("notRun" in r) && r.neighbours.some((n) => n.via === null && n.claims.some((c) => c.state === "live" && c.piece === null)));
  if (!anyLive) return () => false;
  let records: ReturnType<typeof readPublished>;
  try {
    records = readPublished(where.state, where.runnerDir);
  } catch (e) {
    records = { unreadable: `the runner's records couldn't be read: ${String((e as Error)?.message ?? e)}` };
  }
  const byTicket = new Map<string, OwnRun[]>();
  if (!("unreadable" in records)) {
    for (const { record, token } of records.runs) {
      const run = publishedRun(record, token, null);
      byTicket.set(record.ticket, [...(byTicket.get(record.ticket) ?? []), { claimId: run.claimId, tokenKept: run.tokenKept }]);
    }
  }
  const runs = (key: string): OwnRun[] | { unreadable: string } => {
    if ("unreadable" in records) return { unreadable: records.unreadable };
    const why = records.held.get(key);
    return why !== undefined ? { unreadable: why } : (byTicket.get(key) ?? []);
  };
  // A claims read that throws (the brain timed out or refused the connection) is unreadable too: no claim is the
  // runner's, so each holds as before, and neither the selection nor the run's read after its claim throws (review
  // pass 1: liveRun never throws, and readNeighbours never fails the selection).
  return ownClaims(reads, runs, async (keys) => {
    try {
      const got = await readClaims(keys);
      return "unreadable" in got ? new Map() : got;
    } catch {
      return new Map();
    }
  });
}
