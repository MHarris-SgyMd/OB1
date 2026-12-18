/**
 * synth-corpus.ts — the seeded synthetic corpus the store harnesses measure on,
 * and the tier and arm shapes both corpora use (SMD-5388): seeded unit
 * vectors with selectivity tiers planted by share, as db/bench-hnsw.ts plants
 * them. store-scale.ts, store-composed.ts and store-readmodel.ts build it;
 * eval-corpus.ts builds the real corpus's tiers and arms on the same shapes.
 *
 * Kept apart from eval-corpus.ts because that module imports lib.ts, which
 * loads the `.env` files when it loads. store-scale.ts never read them, and
 * importing this module alone keeps it that way.
 */

import { seededRandom } from "../db/test-support.ts";
import type { Filter, Point } from "./store-backends.ts";

// ── tiers and arms ───────────────────────────────────────────────────────────

/** A selectivity tier: a tag planted on a seeded share of the rows. */
export type Tier = { key: string; share: number };

/** The synthetic corpus's tiers, mirroring db/bench-hnsw.ts: 50%, 10%, 1% and 0.1%. */
export const SYNTH_TIERS: Tier[] = [
  { key: "t50", share: 0.5 }, { key: "t10", share: 0.1 }, { key: "t1", share: 0.01 }, { key: "t01", share: 0.001 },
];

/** The tiers a row with seeded draw `r` carries: each tier whose share is above `r`. */
export function tiersAt(r: number, tiers: Tier[]): string[] {
  return tiers.filter((t) => r < t.share).map((t) => t.key);
}

/** A filter a harness scores, with the share of documents it keeps. */
export type FilterShare = { name: string; f: Filter; share: number };

/** The arm with no filter, which every harness scores first. */
export const UNFILTERED: FilterShare = { name: "unfiltered", f: null, share: 1 };

/** The synthetic corpus's arms: no filter, then each of SYNTH_TIERS at its planted share. */
export function synthArms(): FilterShare[] {
  return [UNFILTERED, ...SYNTH_TIERS.map((t) => ({ name: t.key, f: { key: "tiers" as const, value: t.key }, share: t.share }))];
}

// ── the synthetic corpus ─────────────────────────────────────────────────────

/**
 * The synthetic corpus's rows: `n` seeded unit vectors, row i as ref `r<i>`,
 * tiered by SYNTH_TIERS. Regenerable, so every store loads identical vectors.
 */
export function* synthPoints(n: number, dim: number, seed: number): Generator<Point> {
  const { rnd, unitVector } = seededRandom(seed);
  for (let i = 0; i < n; i++) {
    const r = rnd();
    yield { ref: `r${i}`, labels: [], tiers: tiersAt(r, SYNTH_TIERS), embedding: unitVector(dim) };
  }
}

/** `q` seeded unit query vectors. */
export function synthQueries(q: number, dim: number, seed: number): number[][] {
  const { unitVector } = seededRandom(seed);
  return Array.from({ length: q }, () => unitVector(dim));
}

/** A deterministic ~`bytes`-long payload for row `i` (prefixed so it doesn't dedup). */
export function synthContent(i: number, bytes: number): string {
  const filler = "lorem ipsum dolor sit amet consectetur adipiscing elit ";
  let s = `t${i} `;
  while (s.length < bytes) s += filler;
  return s.slice(0, bytes);
}
