/**
 * near.ts — which claims next door hold a fresh run (SMD-5415; docs/agent-runner.md, "Choosing a ticket").
 *
 * The brain's neighbour read (facts.ts `readNeighbours`, the `claimed_neighbours` route) answers every ticket one link
 * away and every one two links away through a settled ticket, with their claims. The maintainer decided on 2026-12-18
 * that two kinds of live claim there hold nothing for a fresh run:
 *   - one reached through a settled ticket: two links through settled work is weak evidence that code next door is
 *     changing, and a settled ticket that many relate to made each a neighbour of all the others;
 *   - the runner's own, on a published run whose claim's token it keeps: its draft PR waits for review, no run
 *     changes its code but a rework round on it (SMD-5327), and the runner was held behind itself. A round works
 *     under that same claim, and the runner's lock runs one run or round at a time, so no fresh run is beside a round
 *     at work: this stays unchanged for rounds (the maintainer's default, 2026-12-22).
 * Both stay in the worker's brief, as work next door (brief.ts `briefNeighbours`).
 *
 * The narrowing filters the read before select.ts's rule sees it, as the rework rule's does (rework.ts `runnersOwn`),
 * so select.ts, a probed file, is unchanged. The selection (dry-run.ts `dryRun`, which the tick runs) and the run's
 * read after its claim (live.ts) apply it alike.
 *
 * The runner's own claim is told from its records, by the run's claim id, where the rework rule matches the holder and
 * asks GitHub: the neighbour, one link away, has exactly one published run whose claim's token the runner keeps, and
 * that ticket's claims include the run's claim, live, on the whole ticket, by the holder the neighbour read names. Its
 * PR is not asked of GitHub: a fresh run beside a PR merged or closed and not yet settled meets code that no longer
 * changes either, and the tick's step 0 settles those before its selection.
 */

import type { ClaimsRead, NeighbourClaim, NeighboursRead } from "./select.ts";

/** A neighbour's published run as the narrowing reads it: its claim's id, and whether the runner keeps its token. */
export type OwnRun = { claimId: string; tokenKept: boolean };

/** Tells whether a live claim on a neighbour is the runner's own on a published run (`ownClaims`). */
export type IsOwn = (key: string, claim: NeighbourClaim) => boolean;

/** Why a live claim next door holds nothing for a fresh run, or null when it holds the ticket. */
export function passedOver(via: boolean, own: boolean): "settled" | "own" | null {
  // Through a settled ticket first: the dry run's one `isOwn` answers for every candidate's read, so a ticket a link
  // from one candidate and two from another is said the same way there as in the run's read after its claim (review
  // pass 4).
  if (via) return "settled";
  if (own) return "own";
  return null;
}

/**
 * The read with the live claims that hold nothing taken out (SMD-5415): those on a neighbour reached through a settled
 * ticket, and the runner's own (`isOwn`). A neighbour left with no claim is dropped. A lapsed claim, or one in a state
 * the rule doesn't know, stays, as select.ts's rule reads them. A read that did not run passes as it came.
 */
export function narrowNeighbours(read: NeighboursRead, isOwn: IsOwn): NeighboursRead {
  if ("notRun" in read) return read;
  const neighbours = read.neighbours
    .map((n) => ({ ...n, claims: n.claims.filter((c) => !(c.state === "live" && passedOver(n.via !== null, isOwn(n.key, c)) !== null)) }))
    .filter((n) => n.claims.length > 0);
  return { known: read.known, neighbours };
}

/**
 * Which live whole-ticket claims next door are the runner's own (`IsOwn`), from its published runs (`ownRuns`: the
 * runs a ticket has, or `unreadable`) and a claims read of the neighbours one link away that might hold one
 * (`readClaims`, asked only of those). A neighbour whose runs or claims can't be read has no claim of the runner's: its
 * claims hold, as before SMD-5415.
 */
export async function ownClaims(
  reads: NeighboursRead[],
  ownRuns: (key: string) => OwnRun[] | { unreadable: string },
  readClaims: (keys: string[]) => Promise<Map<string, ClaimsRead>>,
): Promise<IsOwn> {
  const runOf = (key: string): OwnRun | null => {
    const runs = ownRuns(key);
    return !("unreadable" in runs) && runs.length === 1 && runs[0].tokenKept ? runs[0] : null;
  };
  const keys = new Set<string>();
  for (const read of reads) {
    if ("notRun" in read) continue;
    for (const n of read.neighbours) if (n.via === null && n.claims.some((c) => c.state === "live" && c.piece === null) && runOf(n.key) !== null) keys.add(n.key);
  }
  if (keys.size === 0) return () => false;
  const claims = await readClaims([...keys]);
  return (key, c) => {
    if (c.state !== "live" || c.piece !== null) return false;
    const run = runOf(key);
    const read = claims.get(key);
    if (run === null || read === undefined || "unreadable" in read) return false;
    // An element that isn't an object (the brain's answer is JSON: facts.ts checks the list, not each claim) is no
    // claim of the runner's, so nothing here throws after a run's claim (review pass 3).
    return read.claims.some((x) => x !== null && typeof x === "object" && x.id === run.claimId && x.state === "live" && x.piece === null && x.holder === c.holder);
  };
}

