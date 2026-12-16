/**
 * eval-corpus.ts — the two corpora the retrieval harnesses measure on, read and
 * built in one place (SMD-5388):
 *
 *   the real corpus  the Linear issues build-linear-corpus.ts writes, each
 *                    embedded whole, by window and by title, through a cache
 *                    keyed by the model and the text's SHA-256. eval-filtered.ts,
 *                    store-compare.ts, store-composed.ts and store-readmodel.ts
 *                    read it.
 *   the synthetic    seeded unit vectors with selectivity tiers planted by share,
 *   corpus           as db/bench-hnsw.ts plants them. store-scale.ts,
 *                    store-composed.ts and store-readmodel.ts build it.
 *
 * Each harness used to carry its own copy of this code. A fix made in one of them
 * left the others measuring the old path, and a comparison across them then
 * compared different code without saying so.
 *
 * ── Data handling ────────────────────────────────────────────────────────────
 * The real corpus is internal engineering data. It is read from outside the
 * repository and goes only to a local Ollama. The embedding cache written beside
 * it is as sensitive as it is, so corpusPaths() refuses to put either inside the
 * repository.
 */

import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkContent, DEFAULT_MAX_TOKENS } from "../server-portable/chunk.ts";
import { DEFAULT_EMBEDDING_MODEL } from "../db/config.mjs";
import { seededRandom } from "../db/test-support.ts";
import { embed, parseSpec } from "./lib.ts";
import { DEFAULT_CORPUS, type CorpusItem } from "./linear-corpus.ts";
import type { Filter, Point } from "./store-backends.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ── reading ──────────────────────────────────────────────────────────────────

/** A JSON file that could not be read: missing, or present and broken. */
type ReadRefusal = { ok: false; error: string; missing: boolean };

/**
 * Read and parse a JSON file, telling a missing file apart from a broken one.
 * "Cannot read the corpus, build it" is the wrong advice for a corpus that
 * exists and was truncated by a build that died mid-write; that needs the parse
 * error, not a hint to run the builder again.
 */
async function readJson<T>(path: string): Promise<{ ok: true; value: T } | ReadRefusal> {
  const file = Bun.file(path);
  if (!(await file.exists())) return { ok: false, missing: true, error: "no such file" };
  try {
    return { ok: true, value: JSON.parse(await file.text()) as T };
  } catch (e) {
    return { ok: false, missing: false, error: (e as Error).message };
  }
}

/** Where the real corpus and its embedding cache live, and the model that embeds it. */
export type CorpusPaths = { corpus: string; model: string; cache: string };

/**
 * The real corpus's paths and model, from OB1_EVAL_CORPUS, OB1_EVAL_EMBED and
 * OB1_EVAL_EMBED_CACHE. Exits 2 when the corpus or the cache would sit inside
 * the repository.
 */
export function corpusPaths(): CorpusPaths {
  const paths = {
    corpus: process.env.OB1_EVAL_CORPUS ?? DEFAULT_CORPUS,
    model: process.env.OB1_EVAL_EMBED ?? `${DEFAULT_EMBEDDING_MODEL}@1024`,
    cache: process.env.OB1_EVAL_EMBED_CACHE ?? "/tmp/ob1-filtered-embed-cache.json",
  };
  for (const [what, p] of [["corpus", paths.corpus], ["embedding cache", paths.cache]] as const) {
    if (resolve(p).startsWith(REPO_ROOT + "/")) {
      console.error(`Refusing to use ${what === "corpus" ? "a" : "an"} ${what} inside the repository: ${p}. Keep it in /tmp.`);
      process.exit(2);
    }
  }
  return paths;
}

/** The real corpus's items. Exits 2 when the file is missing or does not parse. */
async function readCorpus(path: string): Promise<CorpusItem[]> {
  const corpus = await readJson<CorpusItem[]>(path);
  if (!corpus.ok) {
    if (corpus.missing) console.error(`No corpus at ${path}. Build it with \`bun build-linear-corpus.ts\` (output stays in /tmp).`);
    else console.error(`The corpus at ${path} exists but does not parse: ${corpus.error}\nRebuild it rather than trusting a partial file.`);
    process.exit(2);
  }
  return corpus.value;
}

// ── embedding, cached ────────────────────────────────────────────────────────

/** The model's embeddings, through the cache file: `vec` embeds, `save` writes the file. */
type EmbedCache = { dim: number; vec(text: string, isQuery?: boolean): Promise<number[]>; save(): Promise<void> };

/**
 * Open the embedding cache for a model. Exits 2 when the file exists and does
 * not parse, rather than overwrite it.
 *
 * `save` writes once, and only when an embedding was added. A periodic rewrite
 * of the whole cache on the embedding path costs O(n^2) bytes and, being
 * non-atomic, can leave a truncated file that the next run would mistake for an
 * empty one.
 */
async function embedCache(model: string, path: string): Promise<EmbedCache> {
  const spec = parseSpec(model);
  const cached = await readJson<Record<string, number[]>>(path);
  if (!cached.ok && !cached.missing) {
    console.error(`The embedding cache at ${path} exists but does not parse: ${cached.error}`);
    console.error("Refusing to overwrite it. Move it aside (or delete it) and run again.");
    process.exit(2);
  }
  const cache: Record<string, number[]> = cached.ok ? cached.value : {};
  let dirty = false;
  return {
    dim: spec.dims ?? Number(process.env.OB1_EMBEDDING_DIM ?? 1024),
    async vec(text, isQuery = false) {
      const key = `${model}|${isQuery ? "q" : "d"}|${createHash("sha256").update(text).digest("hex")}`;
      if (cache[key]) return cache[key];
      const v = await embed(model, text, isQuery);
      cache[key] = v;
      dirty = true;
      return v;
    },
    async save() {
      if (dirty) await Bun.write(path, JSON.stringify(cache));
    },
  };
}

/** A corpus item with its vectors: the whole text, each window, and its title embedded as a query. */
export type EmbeddedItem = CorpusItem & { windowText: string[]; whole: number[]; windows: number[][]; query: number[] };

/**
 * Embed every item the way the server stores a thought: the whole content, plus
 * a vector per window of chunkContent's, and the title as a query. Prints
 * `  embedding N documents with MODEL (cached)` and a dot per 50 items, then
 * saves the cache; the caller ends the line.
 */
async function embedItems(items: CorpusItem[], model: string, cache: EmbedCache): Promise<EmbeddedItem[]> {
  process.stdout.write(`  embedding ${items.length} documents with ${model} (cached)`);
  const out: EmbeddedItem[] = [];
  for (const it of items) {
    const windowText = chunkContent(it.text, { maxTokens: DEFAULT_MAX_TOKENS }).map((c) => c.content);
    out.push({
      ...it,
      windowText,
      whole: await cache.vec(it.text),
      windows: await Promise.all(windowText.map((w) => cache.vec(w))),
      query: await cache.vec(it.title, true),
    });
    if (out.length % 50 === 0) process.stdout.write(".");
  }
  await cache.save();
  return out;
}

/**
 * The real corpus at `paths`, read and embedded: readCorpus, then embedCache,
 * then embedItems, so it prints embedItems' progress and the caller ends the
 * line. `dim` is the model's dimension.
 */
export async function embedRealCorpus(paths: CorpusPaths): Promise<{ docs: EmbeddedItem[]; dim: number }> {
  const items = await readCorpus(paths.corpus);
  const cache = await embedCache(paths.model, paths.cache);
  return { docs: await embedItems(items, paths.model, cache), dim: cache.dim };
}

// ── tiers, arms and samples ──────────────────────────────────────────────────

/** A selectivity tier: a tag planted on a seeded share of the rows. */
export type Tier = { key: string; share: number };

/** The real corpus's synthetic tiers, beside its real labels: 10%, 2% and 0.7%. */
export const REAL_TIERS: Tier[] = [{ key: "t10", share: 0.1 }, { key: "t2", share: 0.02 }, { key: "t07", share: 0.007 }];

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

/** The real labels the harnesses filter on, at four selectivities (~36%, ~14%, ~4.5%, ~2.7%). */
const REAL_LABELS = ["api", "web", "portal", "design"];

/** The real corpus's filters: its four labels, then REAL_TIERS, each with the share of `docs` it keeps. */
export function realFilters(docs: { labels: string[]; tiers: string[] }[]): FilterShare[] {
  const out: FilterShare[] = [];
  for (const l of REAL_LABELS) {
    const n = docs.filter((d) => d.labels.includes(l)).length;
    out.push({ name: l, f: { key: "labels", value: l }, share: n / docs.length });
  }
  for (const t of REAL_TIERS.map((x) => x.key)) {
    const n = docs.filter((d) => d.tiers.includes(t)).length;
    out.push({ name: t, f: { key: "tiers", value: t }, share: n / docs.length });
  }
  return out;
}

/** The arm with no filter, which every harness scores first. */
export const UNFILTERED: FilterShare = { name: "unfiltered", f: null, share: 1 };

/** The synthetic corpus's arms: no filter, then each of SYNTH_TIERS at its planted share. */
export function synthArms(): FilterShare[] {
  return [UNFILTERED, ...SYNTH_TIERS.map((t) => ({ name: t.key, f: { key: "tiers" as const, value: t.key }, share: t.share }))];
}

/** A deterministic, evenly spaced sample of `n` of `xs`; `n` of 0 means all of them. */
export function sample<T>(xs: T[], n: number): T[] {
  if (!n || xs.length <= n) return xs;
  const step = xs.length / n;
  return Array.from({ length: n }, (_, i) => xs[Math.floor(i * step)]);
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
