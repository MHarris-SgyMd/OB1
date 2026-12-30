/**
 * chunk.ts — split a long capture into overlapping windows that each embed whole.
 *
 * The problem this solves is measured in evals/README.md: an embedding provider
 * embeds one request in one batch, and Ollama's default batch is 2048 tokens. A
 * longer capture is silently cut, so its second half is absent from the vector and
 * `search_thoughts` cannot find the note by anything said there. The text is
 * stored fine; only its searchability is lost.
 *
 * Two things this deliberately does NOT do:
 *
 *   NO TOKENISER. Pulling one in would tie the server to a specific model family
 *   and add a dependency for an estimate. The
 *   estimate below is intentionally pessimistic instead — over-estimating tokens
 *   produces smaller chunks, which is the safe direction to be wrong in.
 *
 *   NO CHUNKING OF SHORT CONTENT. Nearly every thought is short — both corpora
 *   measured in evals/ average under 500 tokens — and splitting those would double
 *   the storage and the write latency to solve a problem they do not have. Content
 *   that fits in one window returns no chunks at all.
 */

/**
 * Pessimistic token estimate. English prose runs about 4 characters or 1.3 tokens
 * per word; code, URLs and non-Latin scripts run denser. Taking the larger of the
 * two estimates errs toward smaller chunks, and a chunk that is smaller than it
 * needed to be costs a little recall, where one that is larger than the batch is
 * silently truncated — the exact failure being fixed.
 */
export function estimateTokens(text: string): number {
  const chars = text.length / 4;
  const words = (text.trim().match(/\S+/g)?.length ?? 0) * 1.3;
  return Math.ceil(Math.max(chars, words));
}

export type ChunkOptions = {
  /**
   * Target tokens per chunk. The default leaves real headroom under Ollama's
   * 2048-token batch, because the estimate above is an estimate: a chunk that
   * overshoots is truncated silently, which is the bug, not a degradation.
   * Retrieval was also measured perfect at 2000 tokens and at chance by 4000, so
   * there is nothing to gain from crowding the ceiling.
   *
   * The server passes what db/config.mjs's `resolveChunkTokens` derives for the
   * configured model (SMD-1305): this size, never above the default below —
   * 4096-token windows were measured to buy nothing where 1200-token ones
   * bought recall — and a `threshold` that may be higher. The default is what
   * a model the table does not know gets, and what a 2048-token model derives.
   */
  maxTokens?: number;
  /**
   * Estimated tokens a capture is windowed above. Defaults to maxTokens, the
   * shipped rule: anything that does not fit one window is windowed. A model
   * measured to embed more than a window whole is given a higher one
   * (SMD-1305): the default model's captures are windowed above 4096 estimated
   * tokens, at 1200 a window, so a 3,000-token capture is one vector and a
   * 5,000-token one is a vector and its windows.
   */
  threshold?: number;
  /**
   * Overlap between consecutive chunks. A sentence that straddles a boundary
   * otherwise appears in neither chunk with its context intact, and the
   * conclusion of a long note is exactly the kind of sentence that lands near
   * one.
   */
  overlapTokens?: number;
};

/** 1200 of Ollama's 2048-token batch; a model with a smaller known window derives its own at this ratio, a larger one keeps this size and raises the threshold. */
export const DEFAULT_MAX_TOKENS = 1200;
export const DEFAULT_OVERLAP_TOKENS = 150;

/**
 * The entity-extraction window (SMD-1879): estimated tokens of thought text
 * per extraction call for a metadata model whose served context
 * db/extract-config.mjs's KNOWN_CHAT_MODEL_WINDOW does not list, and the most a
 * listed model derives. Passed to `resolveExtractWindow` as the fallback
 * because db/extract-config.mjs cannot import a .ts file under Node; here
 * rather than in entities.ts because embed.ts resolves the configuration and
 * entities.ts reads it — a constant both import lives in the module neither
 * depends on. The value is measured on the maintainer's brain: evals/README.md,
 * "Entity extraction in windows".
 */
export const DEFAULT_EXTRACT_WINDOW_TOKENS = 1200;
/** Overlap between consecutive extraction windows, at this file's ratio (150 of 1200) of the window. */
export const EXTRACT_OVERLAP_RATIO = DEFAULT_OVERLAP_TOKENS / DEFAULT_MAX_TOKENS;

/**
 * Split on the largest natural boundary that fits: paragraphs first, then
 * sentences, then whitespace, then — for a run with no whitespace over the
 * size, and only for it — characters (packWords, SMD-1974). Splitting
 * mid-sentence produces windows that embed to something meaning neither half,
 * so it is the last resort rather than the default.
 *
 * The boundary is the caller's limit, not the default. Until SMD-1305 this read
 * DEFAULT_MAX_TOKENS whatever `maxTokens` was, which was invisible at 1200 and
 * wrong either side of it: under a smaller limit a paragraph between the two
 * passed here whole and was cut at words by the post-condition below, where
 * sentences would have done; under a larger one every paragraph over 1200 was
 * cut into sentences the assembly then had to re-join.
 */
function segments(text: string, maxTokens: number): string[] {
  const paras = text.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  const out: string[] = [];
  for (const para of paras) {
    if (estimateTokens(para) <= maxTokens) { out.push(para.trim()); continue; }
    // Keep the terminator with the sentence it ends.
    const sentences = para.match(/[^.!?]+[.!?]+[\s"')\]]*|[^.!?]+$/g) ?? [para];
    for (const s of sentences) {
      if (estimateTokens(s) <= maxTokens) { out.push(s.trim()); continue; }
      // A single sentence over the limit — unpunctuated prose, a pasted table, a
      // minified blob. Fall back to words so it is still bounded.
      out.push(...packWords(s, maxTokens));
    }
  }
  return out.filter((s) => s.length > 0);
}

/**
 * Pack the words of `text` into pieces of at most `maxTokens` estimated
 * tokens, joined by single spaces. A piece closes before the word that would
 * take it past the size, so no piece passes it by the word that filled it.
 *
 * A word over the size on its own is a run with no whitespace in it — base64,
 * a minified file, a list of URLs with no spaces, unspaced CJK prose — and is
 * cut by characters (`cutRun`). Until SMD-1974 such a run was one "word" to
 * every stage here and came back as one window however long: a 40,000-character
 * blob was one window of 10,000 estimated tokens, embedded cut silently at the
 * provider's batch and sent to an extraction model past its context.
 *
 * The estimate of a piece is kept as two sums, not re-measured per word: a
 * word holds no whitespace, so estimateTokens of the joined piece is exactly
 * max(characters / 4, words × 1.3), and a long unpunctuated sentence costs one
 * pass, not one per word.
 */
function packWords(text: string, maxTokens: number): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let chars = 0;
  const close = (): void => {
    if (buf.length) out.push(buf.join(" "));
    buf = [];
    chars = 0;
  };
  for (const w of text.split(/\s+/)) {
    if (!w) continue;
    if (estimateTokens(w) > maxTokens) {
      close();
      out.push(...cutRun(w, maxTokens));
      continue;
    }
    const nextChars = chars + (buf.length ? 1 : 0) + w.length;
    if (buf.length && Math.ceil(Math.max(nextChars / 4, (buf.length + 1) * 1.3)) > maxTokens) close();
    chars += (buf.length ? 1 : 0) + w.length;
    buf.push(w);
  }
  close();
  return out;
}

/**
 * Cut a run with no whitespace into pieces of at most `maxTokens` estimated
 * tokens: four characters a token, estimateTokens' character term, which is
 * the whole estimate of a run of two tokens or more. A piece never ends
 * between the halves of a surrogate pair — a lone half is not text a strict
 * provider accepts — so a piece that would end on a high half ends one unit
 * short and the pair opens the next. Every piece but the last is the size or a
 * unit under it, and the pieces rejoin to the run.
 */
function cutRun(run: string, maxTokens: number): string[] {
  const size = Math.max(1, Math.floor(maxTokens * 4));
  const out: string[] = [];
  let at = 0;
  while (at < run.length) {
    let end = Math.min(run.length, at + size);
    if (end < run.length && isHighSurrogate(run.charCodeAt(end - 1)) && isLowSurrogate(run.charCodeAt(end))) {
      // A piece of one unit that is a high half takes its pair: it must advance.
      end = end - 1 > at ? end - 1 : end + 1;
    }
    out.push(run.slice(at, end));
    at = end;
  }
  return out;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export type Chunk = { index: number; content: string };

/**
 * Returns [] when the content is at or under the threshold — one window, unless
 * the caller raised it — and the caller then stores a single whole-content
 * embedding exactly as before, with no chunk rows written.
 */
export function chunkContent(content: string, opts: ChunkOptions = {}): Chunk[] {
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlapTokens = Math.min(opts.overlapTokens ?? DEFAULT_OVERLAP_TOKENS, Math.floor(maxTokens / 2));

  if (estimateTokens(content) <= (opts.threshold ?? maxTokens)) return [];

  const segs = segments(content, maxTokens);
  const chunks: string[] = [];
  let buf: string[] = [];

  const flush = (): void => {
    if (!buf.length) return;
    chunks.push(buf.join(" "));
    // Carry the tail of this chunk into the next one, so a boundary-straddling
    // sentence survives in at least one window with its neighbours.
    const carry: string[] = [];
    for (let i = buf.length - 1; i >= 0; i--) {
      carry.unshift(buf[i]);
      if (estimateTokens(carry.join(" ")) >= overlapTokens) break;
    }
    // Never carry the whole chunk — that would not advance and would loop.
    buf = carry.length < buf.length ? carry : [];
  };

  for (const seg of segs) {
    const candidate = buf.length ? `${buf.join(" ")} ${seg}` : seg;
    if (buf.length && estimateTokens(candidate) > maxTokens) flush();
    buf.push(seg);
    // A segment that alone exceeds the limit cannot be helped by flushing again.
    if (estimateTokens(buf.join(" ")) >= maxTokens) flush();
  }
  if (buf.length) chunks.push(buf.join(" "));

  // No de-duplication here, deliberately. An earlier version dropped a chunk
  // identical to its predecessor as a guard against the carry failing to advance,
  // and silently lost 1846 of 3000 words on repetitive input, where adjacent
  // windows legitimately match. Advancement is already guaranteed structurally:
  // flush() only ever assigns a strictly shorter buffer or an empty one, and each
  // iteration consumes exactly one segment.
  //
  // The size bound, however, is enforced rather than assumed. Carrying an overlap
  // into a buffer that then takes another segment can overshoot: across 400
  // randomised documents the assembly above produced a chunk of 1730 tokens
  // against a 1200 target — 84% of Ollama's batch, close enough that a denser
  // tokeniser would reintroduce the silent truncation this file exists to prevent.
  // A post-condition costs one pass and makes the guarantee unconditional.
  // It packs with the same word packer as segments(), so it holds for a run
  // with no whitespace too (SMD-1974): every window returned is at or under
  // maxTokens, whatever the text.
  return chunks
    .flatMap((chunk) => (estimateTokens(chunk) <= maxTokens ? [chunk] : packWords(chunk, maxTokens)))
    .map((content, index) => ({ index, content }));
}
