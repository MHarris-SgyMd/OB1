/**
 * config.mjs — the embedding contract, in one place.
 *
 * The vector column's width and the model that fills it must agree, and neither
 * can be changed later without re-embedding every row. Declaring both here — and
 * recording the choice in the database — means a mismatch is caught at deploy
 * rather than discovered as bad search results.
 *
 * Both are read from the environment so they can be chosen ONCE, before there is
 * any data. After the first captures, changing them means a schema migration plus
 * a full re-embed.
 */

import { createHmac } from "node:crypto";
import { CLAIM_EVIDENCE_ROWS_SQL, DECIDE_KEY_TAIL_SQL, poolModelFor, REEMBED_KEY_MODEL_SQL_RE } from "./pass-keys.mjs";
import { HNSW_SEED_MAX_SCAN_TUPLES, HNSW_SEED_SCAN_MEM_MULTIPLIER, MATCH_COUNT_CEILING, quoteIdent, ROUTE_ESTIMATE_MIN_PAGES, ROUTE_SAMPLE_PAGES, SHARED_SETTING_SOURCES } from "./plan-config.mjs";

/**
 * The same rule for a whole environment record: every string value trimmed,
 * everything else as it was. server-portable/root.ts applies it once in
 * initEnv and preflight.ts once to process.env, so a quoted `"sk-abc "` in
 * deploy/.env is the key and not the key plus a space — for all nineteen
 * declared knobs at once, not one reader at a time (SMD-1843, eighth pass).
 * "" stays "": every reader already treats it as unset.
 *
 * @param {Record<string, unknown>} record
 * @returns {Record<string, unknown>}
 */
export function trimmedEnv(record) {
  const out = {};
  for (const [k, v] of Object.entries(record)) out[k] = typeof v === "string" ? v.trim() : v;
  return out;
}

/**
 * The pipeline tiers (SMD-1806): the three brains one corpus is read through.
 * Migration 045's `query_log.tier` CHECK and db/ingest-records.ts's `TIERS`
 * mirror this — it is the one source the server (initEnv) and preflight validate
 * OB1_TIER against, so a wrong value is caught at one place, not four.
 */
export const PIPELINE_TIERS = Object.freeze(["stable", "canary", "working"]);

/**
 * Validate an OB1_TIER value, returning a problem string or null when it is fine:
 * unset/empty (a plain brain) or exactly one of PIPELINE_TIERS. Fail-fast and
 * exact — "Stable" or "prod" is a problem, NOT silently lowercased. The reason it
 * cannot be lenient: a tier that fails migration 045's CHECK makes the best-effort
 * query_log write throw, the write swallows it, and every query_log row is
 * silently dropped — emptying SMD-1806's canary replay (SMD-1953). The env is
 * already trimmed (trimmedEnv), so this does not re-trim: a value with surrounding
 * space reaching here is itself the problem.
 * @param {string | undefined} raw
 * @returns {string | null}
 */
export function tierProblem(raw) {
  if (raw === undefined || raw === "") return null;
  if (PIPELINE_TIERS.includes(raw)) return null;
  return `OB1_TIER is ${JSON.stringify(raw)}, which is not a pipeline tier — set it to one of ${PIPELINE_TIERS.join(", ")}, or leave it unset for a plain brain. An unrecognised tier fails migration 045's query_log.tier CHECK, and because the log write is best-effort every query_log row is then silently dropped (SMD-1953).`;
}

/**
 * One variable from an environment record by this module's rule: trimmed, an
 * empty value unset. ENV reads process.env through it, and embeddingContract a
 * caller's record.
 *
 * An empty variable means unset, not "", and whitespace around a value is not
 * part of it — the server trims its own reads the same way (embed.ts stringOr),
 * so a quoted `"qwen3-embedding:4b "` in deploy/.env is one model name to the
 * migrator that records it and the server that checks the record (SMD-1843).
 *
 * `??` only catches undefined, so `OB1_EMBEDDING_DIM=` — trivially produced by a
 * blank line in a .env file or a compose `${VAR}` that resolves to nothing — gave
 * `Number("") === 0` and a config refused as "must be a positive integer, got 0".
 * server-portable/index.ts (retired in SMD-2287 PR 6b) already treated empty as
 * unset because it tested truthiness, so the two disagreed about the same
 * environment: the server would run at the default width while the migration
 * runner refused to start.
 *
 * @param {Record<string, string | undefined>} record
 * @param {string} key
 * @returns {string | undefined}
 */
function envValue(record, key) {
  const v = record[key];
  const t = typeof v === "string" ? v.trim() : v;
  return t === "" ? undefined : t;
}

/**
 * The environment, each variable read through envValue when it is asked for.
 * The constants below read it once, at import; migrationValues reads
 * OB1_BACKFILL_LIMIT at each call. The server reads its own live configuration
 * through its lazy `env()`.
 */
const ENV = new Proxy(/** @type {Record<string, string|undefined>} */ ({}), {
  get: (_t, k) => envValue(process.env, /** @type {string} */ (k)),
});

/**
 * Defaults, exported so server-portable/embed.ts uses these exact values rather
 * than its own copy. They drifted before; one definition cannot.
 *
 * `qwen3-embedding:4b` at 1024 dimensions is the best configuration measured on
 * real data — **0.903 MRR against `embeddinggemma`'s 0.873** over 441 Linear
 * issues with full descriptions and comment threads — and the only local model
 * that embeds a long capture whole. It is 2560 dimensions natively, so it relies
 * on Matryoshka truncation to fit under pgvector's 2000-dimension HNSW ceiling.
 *
 * Those numbers replace an earlier 0.933/0.914 measured over 97 issues that had
 * been silently truncated to ~500 characters at ingestion. The ranking survived
 * the correction, which is what matters for this default.
 *
 * The margin did not grow, and an earlier version of this comment said it had.
 * Eighteen of the 441 documents are under 120 characters — three of them are 3,
 * 15 and 21 characters — and a body that short cannot encode its own title, so
 * those queries are unanswerable by construction. Excluding them (423 documents)
 * gives 0.914 against 0.894: a gap of 0.020, statistically indistinguishable from
 * the 0.019 measured on the truncated corpus. The apparent doubling to 0.030 was
 * an artifact of degenerate rows, which `embeddinggemma` happened to handle worse.
 *
 * So the "embeds a long capture whole" advantage remains an argument from
 * architecture, NOT something these measurements demonstrate.
 *
 * The cost did not survive intact. It is 2.5 GB, and the latency multiple is
 * **about 5x, not the 3x recorded here before**: 109.6s against 22.4s to embed
 * the same 441 documents. The old figure was measured on 500-character stubs, and
 * the penalty grows with document length. See evals/README.md; SETUP.md lists the
 * cheaper alternatives.
 */
export const DEFAULT_EMBEDDING_MODEL = "qwen3-embedding:4b";
export const DEFAULT_EMBEDDING_DIM = 1024;

/**
 * Ollama, because the model defaults are local. These three move together or not
 * at all: pointing local model names at OpenRouter produces a 404 per capture, and
 * the embedding one is fatal rather than degraded. Overriding the provider means
 * overriding the models too, which SETUP.md says and
 * scripts/check-consistency.ts enforces.
 */
export const DEFAULT_LLM_BASE_URL = "http://127.0.0.1:11434/v1";

/** Width of the `thoughts.embedding` column. */
export const EMBEDDING_DIM = Number(ENV.OB1_EMBEDDING_DIM ?? DEFAULT_EMBEDDING_DIM);

/** The model that must produce exactly EMBEDDING_DIM numbers. */
export const EMBEDDING_MODEL = ENV.OB1_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;

/**
 * Metadata extraction. No schema dependency, so safe to change at any time.
 *
 * Paired with DEFAULT_EMBEDDING_MODEL deliberately. Once the embedding default
 * became local, leaving this hosted made the shipped pair incoherent: pointed at
 * Ollama, every capture logged a 404 for `openai/gpt-4o-mini` and stored a thought
 * with no topics, people or type. The server degrades rather than failing, so it
 * was quiet — which is exactly the kind of quiet Daemonic Brain keeps removing.
 *
 * NOT the top scorer, and the asymmetry with the embedding default is deliberate.
 * qwen3.8:27b is the only model to score a perfect 84/84, at 3.5s per capture and
 * 18 GB. qwen2.5:7b scores 81/84 at 1.4s and 4.7 GB, with the same zero structural
 * failures — the missing three points are field-level accuracy, not invented
 * people or empty topics.
 *
 * Why pay for the best embedding model but not the best extraction model:
 *
 *   The embedding choice is PERMANENT. Its width is baked into the column, so
 *   changing it means a migration and re-embedding every row. This one has no
 *   schema dependency and can be swapped between two captures, so overpaying up
 *   front buys much less.
 *
 *   Retrieval is the product. A weak embedding means a thought cannot be found;
 *   weak extraction means list_thoughts filters and thought_stats tallies are a
 *   little worse.
 *
 *   18 GB resident is the cost that disqualified the rerank tier (see
 *   evals/README.md). Defaulting to it here would take the shipped footprint from
 *   7.2 GB to 20.5 GB for three points on a secondary signal.
 *
 * Set OB1_METADATA_MODEL=qwen3.8:27b if you want the perfect score and can afford
 * the memory; nothing needs re-embedding when you change your mind.
 */
export const DEFAULT_METADATA_MODEL = "qwen2.5:7b";
export const METADATA_MODEL = ENV.OB1_METADATA_MODEL ?? DEFAULT_METADATA_MODEL;
// Trailing slashes off, and a value that was slashes alone is unset — the rule
// server-portable/embed.ts's baseUrlOr applies (SMD-1843).
export const LLM_BASE_URL = (ENV.OB1_LLM_BASE_URL ?? DEFAULT_LLM_BASE_URL).replace(/\/+$/, "") || DEFAULT_LLM_BASE_URL.replace(/\/+$/, "");

/** Widths pgvector supports for an HNSW index. Beyond this, indexing fails. */
export const MAX_HNSW_DIM = 2000;

/**
 * Known model widths, so an obvious mismatch is caught without a network call.
 *
 * Native output width per model, used to catch a configuration mistake before it
 * becomes a schema you cannot change.
 *
 * Provenance matters here, because a WRONG entry is worse than a missing one — it
 * produces a confident error against a correct config. Every local entry below was
 * verified against a live Ollama by requesting an embedding and counting the
 * numbers. Hosted entries are marked with how they are known; two earlier entries
 * (`voyage/voyage-3`, `mistral/mistral-embed`) were removed because those model IDs
 * do not exist on OpenRouter at all — checked against its public model list, which
 * needs no key: `curl https://openrouter.ai/api/v1/embeddings/models`.
 */
export const KNOWN_MODEL_DIMS = {
  // ── Hosted, from provider documentation. Not verified here: no key. ─────────
  "openai/text-embedding-3-small": 1536,
  "openai/text-embedding-3-large": 3072,   // exceeds MAX_HNSW_DIM — truncate or no index
  "openai/text-embedding-ada-002": 1536,
  "mistralai/mistral-embed-2312": 1024,    // width stated in OpenRouter's own listing

  // ── Hosted, but the same open weights measured locally below, so the width
  //    carries over. IDs confirmed against OpenRouter's public listing. ────────
  "qwen/qwen3-embedding-4b": 2560,
  "qwen/qwen3-embedding-8b": 4096,
  "baai/bge-m3": 1024,

  // ── Local via Ollama. Every width below was MEASURED, not read off a card,
  //    and the retrieval scores behind the recommendations are in evals/. ──────
  embeddinggemma: 768,
  "nomic-embed-text": 768,
  "nomic-embed-text-v2-moe": 768,
  "bge-m3": 1024,
  "bge-large": 1024,
  "snowflake-arctic-embed2": 1024,
  "mxbai-embed-large": 1024,
  "granite-embedding": 384,
  "all-minilm": 384,
  "qwen3-embedding:0.6b": 1024,
  "qwen3-embedding:4b": 2560,              // exceeds MAX_HNSW_DIM — needs truncation
  "qwen3-embedding:8b": 4096,              // likewise
};

/**
 * Tokens a provider embeds in one request before cutting the rest silently —
 * the window the chunk limit is derived from (SMD-1305).
 *
 * Measured, not read off a card, because the card is wrong in both directions
 * (evals/README.md, "Ollama caps embeddings at 2048 tokens by default"):
 * Ollama's default batch cuts `bge-m3` at 2048 although it advertises 8192, and
 * `qwen3-embedding` embeds 18,919 tokens whole — the longest LongMemEval
 * session, `prompt_eval_count` checked — although its manifest sets no batch at
 * all. Each local entry is what `/api/embed` reported as `prompt_eval_count`
 * for a document longer than it, or the served context where a document that
 * long went through whole. A model rebuilt past its default with a Modelfile
 * (`PARAMETER num_batch 8192`) has another name and is not here: set
 * OB1_CHUNK_TOKENS for it, or add the entry once it is measured. Hosted models
 * are deliberately absent (first review pass): a provider's document states
 * the MODEL's maximum input, not what the serving provider behind an
 * OpenRouter route admits, and Daemonic Brain has no key to measure with. A
 * WRONG entry here truncates windows silently, which is the failure the windows
 * exist to prevent, so a model that is not measured is not listed — it keeps
 * the fallback, which is exactly what it had.
 */
export const KNOWN_MODEL_WINDOW = {
  // ── Local via Ollama, at each model's default parameters. ───────────────────
  embeddinggemma: 2048,                    // prompt_eval_count 2048 on a 4K and on an 8K document
  "nomic-embed-text": 2048,                // card says 8192; served at 2048, at chance on a 4K document
  "bge-m3": 2048,                          // card says 8192; the default batch cuts at 2048
  "snowflake-arctic-embed2": 2048,         // likewise
  "granite-embedding": 512,                // prompt_eval_count 512 — a 1200-token window was cut here
  "qwen3-embedding:0.6b": 32768,           // served context; 18,919 tokens embedded whole
  "qwen3-embedding:4b": 40960,             // served context; 18,919 tokens embedded whole
};

/**
 * Ollama's default batch: the window the shipped chunk limit was set under.
 * The limit-to-window ratio it fixes (1200 of 2048) is the headroom the
 * tokenless estimate in server-portable/chunk.ts needs, and a known model's
 * threshold — and, for a smaller window, its window size — is derived at the
 * same ratio of its own window.
 */
export const DEFAULT_MODEL_WINDOW = 2048;

/**
 * The longest capture a whole vector alone was measured to hold, in chunk.ts's
 * estimated tokens: the length a derived rule windows above, whatever the
 * window. The estimate under-counts scripts without spaces (evals/README.md,
 * the caveats; SMD-1314), so in real tokens the cap sits higher there. Measured on LongMemEval-S under both qwen3-embedding models
 * (evals/README.md, SMD-1305): with the whole vector alone, strict recall held
 * within half a point of best-of-whole-and-windows for every question whose
 * longest gold session was under 4096 estimated tokens, and fell 1.8 (4b) and
 * 3.6 (0.6b) points above it. So a model with a 40,960-token window embeds a
 * 3,000-token capture whole and still windows a 5,000-token one — at 1200 a
 * window, the shipped size, because 4096-token windows over those same
 * sessions were measured to buy nothing (88.7% strict recall@5 with them or
 * without) where 1200-token ones bought 0.9 points.
 */
export const MAX_WHOLE_TOKENS = 4096;

/**
 * How a model's captures are windowed: `threshold`, the estimated length a
 * capture is windowed above, and `tokens`, the size of each window. Both are
 * OB1_CHUNK_TOKENS when it is set to a positive number, as before SMD-1305.
 * Otherwise a model in KNOWN_MODEL_WINDOW derives them from its window at the
 * shipped ratio (1200 of 2048): the window size never above `fallback`, the
 * threshold never above MAX_WHOLE_TOKENS — so a 2048-token model gets 1200 and
 * 1200 as it always did, a 512-token model gets 300 and 300 where 1200 cut its
 * windows, and the default model windows above 4096 at 1200. A model the table
 * does not know gets `fallback` for both (server-portable/chunk.ts's
 * DEFAULT_MAX_TOKENS, passed in because this file cannot import it under
 * Node). One rule for the server, reembed.ts and preflight, which names the
 * source it reports; `capped` says the threshold stopped at MAX_WHOLE_TOKENS.
 *
 * Empty, non-numeric and non-positive mean unset, as every numeric variable
 * server-portable/embed.ts reads (deploy/compose.yaml forwards `${VAR:-}`).
 */
export function resolveChunkTokens(raw, model, fallback) {
  const n = raw ? Number(raw) : NaN;
  // Exact name first; then the name without its Ollama tag (`granite-embedding:278m`
  // → `granite-embedding`), because a miss here is not harmless as it is for
  // KNOWN_MODEL_DIMS: a 512-token model that misses the table keeps 1200-token
  // windows and has them cut silently. A tag that names a different window is a
  // different entry (`qwen3-embedding:0.6b`, `:4b`); a base that is not listed
  // stays unlisted (second review pass).
  const window = KNOWN_MODEL_WINDOW[model] ?? KNOWN_MODEL_WINDOW[model.replace(/:[^:]*$/, "")];
  if (Number.isFinite(n) && n > 0) return { tokens: n, threshold: n, from: "OB1_CHUNK_TOKENS", window, capped: false };
  if (window === undefined) return { tokens: fallback, threshold: fallback, from: "default", window, capped: false };
  const atRatio = Math.floor((window * fallback) / DEFAULT_MODEL_WINDOW);
  return { tokens: Math.min(atRatio, fallback), threshold: Math.min(atRatio, MAX_WHOLE_TOKENS), from: "window", window, capped: atRatio > MAX_WHOLE_TOKENS };
}

/**
 * Served context of the CHAT models the extraction pass runs on, in tokens —
 * the window `resolveExtractWindow` sizes an extraction call to (SMD-1879).
 * Not KNOWN_MODEL_WINDOW: that table is what an EMBEDDING model embeds in one
 * request, and the extraction and embedding models differ, so the limit is a
 * property of the metadata model, not of the pipeline. Measured, as that table
 * is: each local entry is the context Ollama reports serving the model at
 * (`/api/ps` context_length) at its default parameters, confirmed by a prompt
 * longer than the previous default going through whole (`usage.prompt_tokens`
 * 14,432 for `qwen2.5:7b`, Ollama 0.33) — a card's trained length says what
 * the weights can do, not what the server admits, and an older Ollama served
 * every model at 2,048 by default. A model rebuilt with a Modelfile has
 * another name and is not here: set OB1_EXTRACT_CHUNK_TOKENS for it. Hosted
 * models are absent until measured, for the reason KNOWN_MODEL_WINDOW gives.
 */
export const KNOWN_CHAT_MODEL_WINDOW = {
  // ── Local via Ollama 0.33, at each model's default parameters. ─────────────
  "qwen2.5:7b": 32768,                     // /api/ps context_length; a 14,432-token prompt evaluated whole
  "qwen3.8:27b": 262144,                   // /api/ps context_length while extracting the p2 residue (SMD-1879)
};

/**
 * What an extraction call costs beyond the thought's text, and what its answer
 * may cost, so a window fits a served context with room for both (SMD-1879).
 *
 * EXTRACT_PROMPT_TOKENS is the rules and the delimiter with an empty thought,
 * as the qwen2.5 tokeniser counts them (`usage.prompt_tokens` 398). The answer
 * grows with the text, but not only with the text: on the maintainer's own
 * brain, 262 thoughts `qwen2.5:7b` extracted averaged 0.48 answer tokens per
 * estimated input token (25 tokens per entity or edge row, compact JSON) with
 * a 95th percentile of 1.6 — and `qwen3.8:27b`, asked the same of four short,
 * dense notes it then extracted correctly, answered at 3.5 to 9.4 times the
 * input (659 tokens for a 70-token note, 2,301 for a 525-token one), in
 * pretty-printed JSON 1.6× the compact size. A budget of twice the text plus
 * 256 — the first cut, sized to the 7B — cut every one of those answers and
 * read them as runaways. So the budget is three times the text plus a floor
 * of 1,536: over every legitimate answer measured on both models, and still a
 * bound — a runaway on the 7B ends at it in a minute or so rather than at the
 * context's end and the worker's timeout (evals/README.md, "Entity extraction
 * in windows", the second model).
 */
export const EXTRACT_PROMPT_TOKENS = 398;
export const EXTRACT_OUTPUT_RATIO = 3;
export const EXTRACT_OUTPUT_FLOOR = 1536;
/** What a window carries inside the delimiter besides the text: the `[Part i of n …]` marker (~12 tokens) and, with EXTRACT_WINDOW_HEADER on, the note's first 200 characters (~50) — reserved whether or not the header is on, so the arithmetic holds for both (third review pass). */
export const EXTRACT_MARKER_TOKENS = 80;

/**
 * The most thought text one extraction call can carry in a served context of
 * `window` tokens with everything the call requests beside it: the rules, the
 * part marker, and the answer budget for that much text —
 * `(window − rules − marker − floor) / (1 + ratio)`. One function for the
 * resolver, preflight's warning and its "fewer than N tokens" hint (first
 * review pass: the three had the arithmetic each, and all three omitted the
 * floor and the marker, so the value preflight recommended requested
 * window + 280 tokens of a `window`-token context).
 */
export function extractWindowThatFits(window) {
  return Math.floor((window - EXTRACT_PROMPT_TOKENS - EXTRACT_MARKER_TOKENS - EXTRACT_OUTPUT_FLOOR) / (1 + EXTRACT_OUTPUT_RATIO));
}

/** The served context a window of `tokens` needs: the inverse of extractWindowThatFits. */
export function extractContextNeeded(tokens) {
  return EXTRACT_PROMPT_TOKENS + EXTRACT_MARKER_TOKENS + EXTRACT_OUTPUT_FLOOR + tokens * (1 + EXTRACT_OUTPUT_RATIO);
}

/**
 * Whether a window after a thought's first carries the thought's opening line
 * (server-portable/entities.ts, documentHeader): the contextual-retrieval
 * pattern SMD-951 measured mixed for embeddings, applied to extraction where
 * the loss it addresses is a relation whose subject a later window names only
 * as "the project". Decided by measurement — evals/README.md, "Entity
 * extraction in windows" — not by intuition, and not a knob: one rule for the
 * worker and the eval, so the graph a pass writes is the one the eval scored.
 */
export const EXTRACT_WINDOW_HEADER = false;

/**
 * Whether an extraction call that ran to its answer budget is made once more
 * with a frequency penalty (server-portable/entities.ts, RUNAWAY_PENALTY).
 * The runaways measured for SMD-1879 are repetition; the penalty taxes it, and
 * it is the one lever that reached the thoughts a single call could not
 * finish at any window: on the 32 stragglers, one call extracted 2, windows
 * of 1200 tokens 10, of 600 tokens 13, and one call with this retry 27 —
 * at the cost of a thinner answer on the retried call (the penalty taxes
 * the JSON's repeated keys too; evals/README.md has the counts). On, and not
 * a knob, for the reason the header is not: the eval scored this shape.
 */
export const EXTRACT_RETRY_RUNAWAY = true;

/**
 * Whether an extraction call's answer is streamed and aborted the moment it
 * is a runaway — RUNAWAY_REPEATS copies of one item (server-portable/entities.ts,
 * RunawayDetector; SMD-1960), or an answer ending in TOKEN_REPEATS copies of
 * one unit (repeatedTail; SMD-2449) — rather than read whole once it has run
 * to its budget. The budget stays the bound and this is the early exit: a call
 * aborted so is a runaway, and is retried as a cut one is. On, and not a knob,
 * as the retry is not: measured in evals/README.md.
 */
export const EXTRACT_STREAM_ABORT = true;

/** `max_tokens` for an extraction call over `inputTokens` estimated tokens of thought text. */
export function extractOutputBudget(inputTokens) {
  return Math.ceil(inputTokens * EXTRACT_OUTPUT_RATIO) + EXTRACT_OUTPUT_FLOOR;
}

/** The smallest window a served context is derived into; below it the context cannot hold an extraction call at all. */
export const EXTRACT_MIN_WINDOW_TOKENS = 64;

/**
 * The most windows one thought is extracted in, by default — the per-thought
 * cost bound the 8,000-character cut used to be (fifth review pass of
 * SMD-1879). At the default window that is ~29,000 estimated tokens, ~115,000
 * characters. It was sized as four times the longest thought on the
 * maintainer's brain, and a thought over it was recorded failed with the count;
 * ingested documents broke the sizing (8 of 53 thoughts on one pass, 26 to 74
 * windows), so a thought over it is now extracted over its first windows and
 * recorded succeeded with a caveat naming the coverage (SMD-2240,
 * server-portable/entities.ts). OB1_EXTRACT_MAX_WINDOWS overrides it
 * (resolveExtractMaxWindows).
 */
export const EXTRACT_MAX_WINDOWS = 24;

/**
 * When a run's malformed answers say the model, not the documents, is at fault
 * (SMD-2266): more than EXTRACT_MALFORMED_ALARM_SHARE of at least
 * EXTRACT_MALFORMED_ALARM_MIN answers — one per window sent, a one-window
 * thought's one included — were not JSON of the expected shape. A windowed
 * thought with any window parsed is recorded succeeded (SMD-2260), so the
 * extraction worker watches the run's share instead, says so on stderr and
 * exits 3. A fifth sits between the stable brain's reference-list papers as
 * qwen2.5:7b reads them (9–11%) and the wrong model's windowed answers (28%); the
 * floor keeps a lone paper at the default bound, or a few short thoughts, from
 * reading as a broken model. The measurements, and why no per-thought floor,
 * are in db/README.md.
 */
export const EXTRACT_MALFORMED_ALARM_SHARE = 1 / 5;
export const EXTRACT_MALFORMED_ALARM_MIN = 48;

/** Whether `malformed` of a run's `answers` pass the alarm above. */
export function malformedAlarm(answers, malformed) {
  return answers >= EXTRACT_MALFORMED_ALARM_MIN && malformed / answers > EXTRACT_MALFORMED_ALARM_SHARE;
}

/**
 * The coordinator recreated with `pass` named, as restartCommand gives it: the
 * parenthesis left open for what follows. Recreated, not `up -d` alone, which
 * leaves a running coordinator — and its passes — as they are; with no deps,
 * as the follower's own restart was, so the migrator is not run again.
 */
function coordinatorUp(pass) {
  return `podman compose -f deploy/compose.yaml up -d --no-deps --force-recreate coordinator, with ${pass} in deploy/.env's OB1_PASSES and the -f files and -p the stack was started with (docker compose alike`;
}

/**
 * The command that starts a long-running worker again, as preflight's workers
 * row names it when the worker's heartbeat goes stale (SMD-2261,
 * db/pass-stamp.ts). Built from the worker and its job alone — a heartbeat
 * key's bounded alphabet — never from a command line, which can carry a URL
 * with its password. In a stack the coordinator runs board-sync, the claim
 * workers and the sleep scheduler, the passes deploy/.env's OB1_PASSES names
 * (db/coordinator.ts, SMD-3476), and a recreate starts each again, whether
 * it ran or not; a checkout's command follows for a follower run by hand,
 * the one that can carry a custom --job. Consolidation takes no --job: its
 * key follows the judge model or, in decide mode, the decider and its
 * writer, so the job is named beside it.
 */
export function restartCommand(worker, job) {
  if (worker === "sleep") return `${coordinatorUp("sleep")}; its settings are OB1_SLEEP_CAPTURE, OB1_SLEEP_ABORT_AFTER, OB1_SLEEP_REEMBED_SHARE, OB1_SLEEP_MAX_WAIT, OB1_SLEEP_RESCAN, OB1_SLEEP_POLL, OB1_SLEEP_WORKERS, OB1_SLEEP_STATEMENT_TIMEOUT, OB1_SLEEP_WORK_MEM and OB1_SLEEP_MAINTENANCE_WORK_MEM there); from a checkout, cd db && bun sleep.ts --url $DATABASE_URL --follow, with each as its flag`;
  if (worker === "board-sync") return `${coordinatorUp("board-sync")}; from a checkout, cd db && OB1_PASSES=board-sync bun coordinator.ts, or one pass: bun sync-linear.ts --url $DATABASE_URL)`;
  // Named beside sleep, workers is left out (planPasses): the advice says so.
  const service = `${coordinatorUp("workers and not sleep")}); from a checkout, `;
  // No compose service runs a re-embed follower: the sleep scheduler does (SMD-2679 PR 4b).
  // The model's own key is what a follower without --job takes, and pinning it
  // would be refused once the model is switched (review pass 1); a backfill
  // key is given as it was.
  if (worker === "reembed") return `cd db && bun reembed.ts --url $DATABASE_URL --follow${job && poolModelFor(job) === null ? ` --job ${job}` : ""}`;
  // No compose service runs a re-tag follower (SMD-2298 PR 4a-2): its key follows OB1_METADATA_MODEL and the prompt
  // version, so the job is named beside it, never pinned (a writing run under another recipe is refused).
  if (worker === "retag") return `cd db && bun retag.ts --url $DATABASE_URL --follow${job ? ` (its job, ${job}, follows OB1_METADATA_MODEL and the prompt version)` : ""}`;
  if (worker === "extract") return `${service}cd db && bun extract-entities.ts --url $DATABASE_URL --follow${job ? ` --job ${job} (drop --job when OB1_METADATA_MODEL or the prompt version has changed since)` : ""}`;
  // A decide-mode job names a decider and a writer: started without OB1_CONSOLIDATE_DECIDER the follower runs judge
  // mode, under another key (SMD-4446 PR 2b-2, review pass 5: the words gave the judge's knobs for every job).
  const follows = job && new RegExp(DECIDE_KEY_TAIL_SQL).test(job)
    ? "follows OB1_CONSOLIDATE_DECIDER and its writer, OB1_JUDGE_MODEL, else OB1_METADATA_MODEL: without the decider's knob it runs judge mode, under another key"
    : "follows OB1_JUDGE_MODEL, else OB1_METADATA_MODEL";
  return `${service}cd db && bun consolidate.ts --url $DATABASE_URL --follow${job ? ` (its job, ${job}, ${follows})` : ""}`;
}

/**
 * What mends the start refusal that ended the sleep scheduler, or that
 * db/supervise.ts's guard holds a coordinator's pass on (SMD-3214), by its kind
 * (db/worker-bootstrap.ts's StartRefusal), "" for one not of the list. The
 * scheduler's own line adds it where a pass's words mislead — the key's name
 * a --switch-key sleep.ts does not take, a revoked key's no way back — and
 * preflight's `sleep` row gives it for every kind, where "start it again"
 * would only refuse again (SMD-2752). `worker`, the follower's, where a
 * kind's remedy is another for it: a re-embed follower's model and provider
 * are the embedding endpoint's (SMD-2679), and a re-tag follower's key and
 * model are retag.ts's to switch (SMD-2298).
 */
export function startRefusalRemedy(kind, worker) {
  if (worker === "reembed" && kind === "model") return "pull the embedding model its log names (OB1_EMBEDDING_MODEL), or set OB1_EMBEDDING_MODEL to one the provider serves — the model ob1_config records, since a follower never switches it";
  // A re-tag follower's key and model are OB1_METADATA_MODEL's and the tree's tag prompt version, retag.ts's to switch:
  // not the extraction key's words, which the switch below gave it (SMD-2298 PR 4a-2 review pass 1).
  if (worker === "retag" && kind === "key") return "the re-tag key is retag.ts's to switch: cd db && bun retag.ts --url $DATABASE_URL --switch-key records the key this server's OB1_METADATA_MODEL and tag prompt version make, and re-tags the corpus under it (a --dry-run first says how many); or, where only the model differs, set OB1_METADATA_MODEL back to the recorded key's model";
  if (worker === "retag" && kind === "model") return "pull the model its log names (OB1_METADATA_MODEL), or set OB1_METADATA_MODEL to one the provider serves — the model names the re-tag key, so another one there is the key's switch too (cd db && bun retag.ts --url $DATABASE_URL --switch-key)";
  if (worker === "reembed" && kind === "provider") return "the provider refused the embedding request: check the embedding endpoint's key and base URL (OB1_LLM_API_KEY and OB1_LLM_BASE_URL), the account's credit where it answered 402, and, where its log names a field the request sends (dimensions), OB1_EMBEDDING_DIMENSIONS or OB1_EMBEDDING_MODEL";
  switch (kind) {
    // The subject sweep's beside the extraction pass's: the sleep row carries the kind alone (SMD-3306 PR 6b-1's review
    // pass 1), its switch run in the stack (review pass 2, walkthrough: from a checkout, the egress gate's default
    // deny), after up -d coordinator for a change to deploy/.env (review pass 3, walkthrough: compose run reads
    // deploy/.env afresh, a running coordinator keeps its own).
    case "key": return "the extraction key is extract-entities.ts's to switch (bun db/extract-entities.ts --switch-key, deploy/README.md's \"Changing the model\"), or, where only the model differs and not the prompt version, set OB1_METADATA_MODEL back to the recorded key's model; a subject pool another run named is the sweep's to switch, which pools again, in the stack (podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --switch-key --limit 1, with the -f files and -p the stack was started with, docker compose alike, after up -d coordinator for a change to deploy/.env; the scheduler's runs take the rest), or set OB1_SUBJECT_REASONING back to the named pool's in deploy/.env and recreate the coordinator (up -d coordinator) — the log names which";
    case "identity": return "an unset OB1_WORKER_KEY needs a key minted (cd server-portable && bun keygen.ts --name workers --scope capture): its line in MCP_ACCESS_KEYS, the raw key in OB1_WORKER_KEY, then recreate the coordinator (up -d coordinator); OB1_WORKER_KEY set without MCP_ACCESS_KEYS needs both, as the server has them; a revoked or unlisted worker key, or a service's (forward, run or coordinate scope), needs a new one (cd server-portable && bun keygen.ts --name <worker> --scope capture): its hash in MCP_ACCESS_KEYS, the raw key in OB1_WORKER_KEY, then recreate the coordinator (up -d coordinator)";
    case "model": return "pull the model its log names, or set OB1_JUDGE_MODEL or OB1_EXTRACT_ESCALATE_MODEL to one the provider serves — OB1_METADATA_MODEL names the extraction key, so another one there is the key's switch too (bun db/extract-entities.ts --switch-key)";
    case "provider": return "the provider refused the chat request: check the chat endpoint's key and base URL (OB1_CHAT_API_KEY and OB1_CHAT_BASE_URL, else OB1_LLM_API_KEY and OB1_LLM_BASE_URL), and the account's credit where it answered 402";
    case "tables": return "apply the migrations as the tables' owner (cd db && bun migrate.ts --url <the owner's url>); or, the subject sweep's, grant the roles its log names what it names — its own the door's and the pool's grants, and before the first pool is named each capturing role the claims' (cd db && bun migrate.ts --url <the owner's url> --grant <role> --groups …)";
    case "egress": return "the egress policy refuses every call the pass would make (OB1_EGRESS_* in deploy/.env; this preflight's egress rows say why)";
    case "lookup": return "the worker key's lookup did not name the key, and the egress policy admits that actor alone: its log says why the lookup failed (too many connections, a lock)";
    case "usage": return "a setting its log names is not one the service takes — decimal digits, in its range (the coordinator's guard, board-sync's interval or findings cap) — so set it in deploy/.env, then recreate the coordinator (up -d coordinator); or a pass refused the options the scheduler gave it, which no setting mends: report that, with the log";
    case "linear-key": return "LINEAR_API_KEY is not set: create a personal API key at https://linear.app/settings/api (read-only use), set it in deploy/.env, then recreate the coordinator (up -d coordinator)";
    case "model-switch": return "OB1_EMBEDDING_MODEL names a model other than the one ob1_config records, and a re-embed follower never switches it: set OB1_EMBEDDING_MODEL back to the recorded model, or switch by hand (OB1_EMBEDDING_MODEL=<model> bun db/reembed.ts --url … --switch-model) and start the follower configured for the new one";
    case "board": return "OB1_LINEAR_INITIATIVE (unset: \"Open Brain\") must name exactly one Linear initiative, with between 1 and 50 projects — its log says which it found; set it in deploy/.env, then recreate the coordinator (up -d coordinator)";
    default: return "";
  }
}

/**
 * The window count one thought is extracted in at most: OB1_EXTRACT_MAX_WINDOWS
 * when it is a positive safe integer once floored, else EXTRACT_MAX_WINDOWS.
 * It sets the text bound a run chunk.ts cannot split meets too, so widening
 * it widens both. Empty, non-numeric and non-positive mean unset, as for every
 * numeric variable server-portable/embed.ts reads, and so does a number past
 * the safe integers, which that rule alone would admit. `from` says which,
 * for the banner and preflight.
 */
export function resolveExtractMaxWindows(raw) {
  // Floored before the positivity test, resolveExtractWindow's rule: 0.5 is unset, not a cap of 0.
  const n = raw ? Math.floor(Number(raw)) : NaN;
  // A safe integer, not merely finite: 1e308 windows made the text bound
  // Infinity and the banner print "past Infinity estimated tokens" (review pass 2).
  if (Number.isSafeInteger(n) && n > 0) return { windows: n, from: "OB1_EXTRACT_MAX_WINDOWS" };
  return { windows: EXTRACT_MAX_WINDOWS, from: "default" };
}

/**
 * How many estimated tokens of thought text one extraction call carries, for
 * the metadata model (SMD-1879): OB1_EXTRACT_CHUNK_TOKENS when it is set to a
 * positive number; otherwise, for a model in KNOWN_CHAT_MODEL_WINDOW, what its
 * served context holds beside the rules, the part marker and an answer at the
 * output ratio (extractWindowThatFits) — never above `fallback`, the window
 * measured to extract reliably (chunk.ts's DEFAULT_EXTRACT_WINDOW_TOKENS,
 * passed in because this file cannot import it under Node); a model the table
 * does not know gets `fallback`. So a 32,768-token model derives the fallback
 * (its context would hold 7,688 and the cap holds it to what the model was
 * measured to finish), a 4,096-token one 520, where the fallback's text plus
 * its answer would not fit, and a 2,048-token one holds no window at all
 * (`unfit`: the rules, the reserve and the answer floor leave 34 tokens). One
 * rule for the worker, the evals and preflight, which names the source it
 * reports; `capped` says the context would have allowed more. Not the
 * embedding rule (resolveChunkTokens): the two models differ, and so do the two
 * costs — an embedding has no answer to budget for.
 *
 * Empty, non-numeric and non-positive mean unset, as every numeric variable
 * server-portable/embed.ts reads (deploy/compose.yaml forwards `${VAR:-}`).
 */
export function resolveExtractWindow(raw, model, fallback) {
  // Floored BEFORE the positivity test (fifth review pass): 0.5 passed `n > 0`
  // and floored to a 0-token window, one call per word.
  const n = raw ? Math.floor(Number(raw)) : NaN;
  // Exact name, then the name without its Ollama tag — resolveChunkTokens's rule.
  const window = KNOWN_CHAT_MODEL_WINDOW[model] ?? KNOWN_CHAT_MODEL_WINDOW[model.replace(/:[^:]*$/, "")];
  if (Number.isFinite(n) && n > 0) return { tokens: n, from: "OB1_EXTRACT_CHUNK_TOKENS", window, capped: false, unfit: false };
  if (window === undefined) return { tokens: fallback, from: "default", window, capped: false, unfit: false };
  const fits = extractWindowThatFits(window);
  // A context that holds less than EXTRACT_MIN_WINDOW_TOKENS of text beside
  // the rules and an answer cannot be windowed into — a 1-token window would
  // be one call per word (second review pass: the floor was Math.max(1, …)).
  // The default is returned with `unfit` set, and preflight warns.
  if (fits < EXTRACT_MIN_WINDOW_TOKENS) return { tokens: fallback, from: "default", window, capped: false, unfit: true };
  return { tokens: Math.min(fits, fallback), from: "window", window, capped: fits > fallback, unfit: false };
}

/**
 * Models trained with Matryoshka Representation Learning, which concentrates
 * meaning in the leading dimensions so a prefix of the vector is still a good
 * vector. Truncating one of these is a supported operation; truncating anything
 * else is just throwing away numbers.
 *
 * This matters because **providers truncate for every model regardless** — asking
 * a non-MRL model for 256 dimensions returns 256 numbers and no warning.
 *
 * Membership is taken from each model's own card, not inferred from the family or
 * the vendor, because inferring it got four of these wrong. Measured on 97 real
 * documents, at a matched 4x reduction to 256 dimensions:
 *
 *   mxbai-embed-large        MRL      −0.011 MRR
 *   snowflake-arctic-embed2  MRL      −0.020      (its card claims <3%; it held)
 *   bge-m3                   not MRL  −0.042
 *
 * Two to four times the loss for the model not trained for it, at the same cut.
 * `granite-embedding` loses 0.018 at only a 1.5x cut, which is worse than
 * `mxbai-embed-large` manages at 4x.
 */
export const MRL_MODELS = new Set([
  // OpenAI documents a `dimensions` parameter for both.
  "openai/text-embedding-3-small",
  "openai/text-embedding-3-large",
  // Card: "supports user-defined output dimensions ranging from 32 to N", and the
  // comparison table marks MRL support for every Qwen3-Embedding variant.
  "qwen3-embedding:0.6b",
  "qwen3-embedding:4b",
  "qwen3-embedding:8b",
  "qwen/qwen3-embedding-4b",
  "qwen/qwen3-embedding-8b",
  // Card: MRL truncation to 512, 256 or 128 after re-normalisation.
  "embeddinggemma",
  // Card: "utilizes Matryoshka Representation Learning" — 768 to 512/256/128/64.
  "nomic-embed-text",
  // Card: "Trained with Matryoshka Embeddings" — 768 down to 256.
  "nomic-embed-text-v2-moe",
  // Card: "The model supports both approaches!" (MRL and binary quantization).
  "mxbai-embed-large",
  // Card: MRL at 256 dimensions, "less than 3% degradation in quality".
  "snowflake-arctic-embed2",
]);

/**
 * Checked against their cards and found to make NO Matryoshka claim, so the
 * warning is correct for these. Recorded so the next person need not re-check.
 */
export const VERIFIED_NOT_MRL = new Set([
  "bge-m3", "bge-large", "granite-embedding", "all-minilm",
]);

/**
 * Asymmetric prompt templates, from each model's own card.
 *
 * Several embedding models are trained to see a query and a document differently,
 * and sending both bare is not a small loss. Measured on 97 real issues,
 * `qwen3-embedding:4b` at 1024 dimensions scores **0.933 MRR with its query
 * instruction and 0.860 without** — worse, unprompted, than `embeddinggemma`'s
 * 0.914. That is the difference between the best model tested and a regression, so
 * the templates are part of the model's identity here rather than an option.
 *
 * Those three figures come from the truncated 97-issue corpus and, unlike the
 * head-to-head above, have NOT been re-measured on the rebuilt one. They are kept
 * because the gap is far too large to be an artifact of document length, but the
 * absolute values belong to the old corpus and should be re-run before they are
 * quoted as current.
 *
 * `{q}` and `{d}` are replaced with the query and the document. A model absent
 * from this table is sent bare, which is correct for most of them:
 * `embeddinggemma` gains only 0.002 from its documented format, and applying
 * nomic's `search_query:`/`search_document:` prefixes measurably HURT retrieval in
 * Daemonic Brain's benchmarks, so neither is listed.
 *
 * Changing a template silently invalidates every stored vector, exactly like
 * changing the model. Keying off the model name rather than a free-form setting
 * means the existing model-change detection in preflight already covers it.
 */
export const EMBEDDING_PROMPTS = {
  "qwen3-embedding:0.6b": {
    query: "Instruct: Given a search query, retrieve the note that answers it\nQuery: {q}",
    document: "{d}",
  },
  "qwen3-embedding:4b": {
    query: "Instruct: Given a search query, retrieve the note that answers it\nQuery: {q}",
    document: "{d}",
  },
  "qwen3-embedding:8b": {
    query: "Instruct: Given a search query, retrieve the note that answers it\nQuery: {q}",
    document: "{d}",
  },
};

/**
 * Apply a model's query/document template. Lives beside the table it reads so the
 * server and the benchmark cannot diverge on HOW a template is applied, having
 * already diverged once on WHICH template to use.
 *
 * Returns the text unchanged for a model with no entry, which is correct for most
 * of them and is why the caller does not need to check first.
 */
export function applyEmbeddingPrompt(model, text, isQuery) {
  const tpl = EMBEDDING_PROMPTS[model];
  if (!tpl) return text;
  // A replacer FUNCTION, not the string: String.replace reads `$&`, `$'`, `` $` ``
  // and `$$` in a string replacement as substitution patterns, so a note with a
  // price written `$$5` embedded as `$5`, and a query containing `$&` became
  // the template's own placeholder. The function form inserts the text as it is.
  return isQuery ? tpl.query.replace("{q}", () => text) : tpl.document.replace("{d}", () => text);
}

/**
 * Contextual retrieval — the blurb prepended to a chunk before it is embedded.
 *
 * A window of a long capture is embedded on its own, so it carries none of the
 * document's framing: "we went with the second option" embeds into roughly the
 * wrong neighbourhood because nothing in those words says which decision. The
 * technique (Anthropic, September 2024) is to generate a short situating
 * sentence and put it in front of the window before embedding.
 *
 * `{document}` and `{chunk}` are substituted. Both templates are here rather
 * than in the server because `evals/eval-contextual.ts` measures the same text
 * the server would embed, and a benchmark that prompts differently from
 * production measures nothing about production — the exact defect lib.ts was
 * written to end for the embedding templates.
 *
 * The instruction to answer with the context and nothing else is load-bearing.
 * Without it a 7B model returns "Certainly! Here is the context:" and that
 * preamble is embedded along with everything else, in every chunk, pulling every
 * window in the corpus very slightly toward each other.
 */
export const CHUNK_CONTEXT_PROMPTS = {
  /** One call per document; the same blurb goes in front of every window. */
  document:
    "<document>\n{document}\n</document>\n\n" +
    "Write one short sentence describing what this document is about, so that an " +
    "excerpt from it can be understood without the rest. Answer with the sentence " +
    "and nothing else.",
  /** One call per window — more expensive, and what Anthropic actually measured. */
  chunk:
    "<document>\n{document}\n</document>\n\n" +
    "Here is a chunk we want to situate within the whole document:\n\n" +
    "<chunk>\n{chunk}\n</chunk>\n\n" +
    "Give a short succinct context to situate this chunk within the overall document " +
    "for the purposes of improving search retrieval of the chunk. Answer with the " +
    "succinct context and nothing else.",
  /**
   * The same request with the two failure modes of the one above closed off.
   *
   * "Short succinct" is not a length, and a 7B model reads it as a paragraph:
   * qwen2.5:7b returned a median of 388 characters, every one of them opening
   * with "This chunk outlines" or "This chunk discusses". Both halves of that
   * hurt. The length dilutes the window it is supposed to situate, and the
   * shared opening is identical text prepended to every chunk in the corpus,
   * which pulls all of them toward each other and costs exactly the
   * discrimination the blurb was added to buy.
   *
   * A word budget and a banned opener are the whole difference.
   */
  chunkTight:
    "<document>\n{document}\n</document>\n\n" +
    "Here is an excerpt from that document:\n\n" +
    "<chunk>\n{chunk}\n</chunk>\n\n" +
    "In at most 20 words, name what this excerpt is about: the system, feature or " +
    "decision it concerns. Do not begin with \"This\". Do not describe the excerpt " +
    "or the document. Answer with the phrase and nothing else.",
};

/**
 * Fill a CHUNK_CONTEXT_PROMPTS template with the document and, for the
 * per-window templates, the window.
 *
 * One pass, with a function, for the same reason applyEmbeddingPrompt uses one:
 * a string replacement reads `$&`, `$'` and `$$` in the document as
 * substitution patterns, and two chained replaces would drop the window into a
 * document that itself contains the literal `{chunk}` and leave the real
 * placeholder unfilled. Shared by server-portable/embed.ts and
 * evals/eval-contextual.ts so the harness measures the prompt the server sends;
 * the eval kept its own chained replaces after the server's were fixed, which
 * is the defect this file exists to prevent.
 */
export function applyChunkContextPrompt(template, fill) {
  return template.replace(/\{document\}|\{chunk\}/g, (m) => {
    const v = m === "{document}" ? fill.document : fill.chunk;
    return v === undefined ? m : v;
  });
}

/**
 * Whether a generated blurb is worth prepending.
 *
 * Here rather than in the server for the same reason as the composition rule
 * below: `evals/eval-contextual.ts` decides which blurbs a run would actually
 * embed, and if it applied a looser rule than production it would be measuring
 * text the server would have thrown away. The threshold was written twice
 * before this function existed, which is the defect this file exists to prevent.
 *
 * A blurb at or over 60% of the length of what it situates is not context, it is
 * a second copy: it roughly doubles the embedded text and dilutes the window
 * with a paraphrase of itself. The measured harm from contextualization already
 * tracks blurb length — see DEFAULT_CHUNK_CONTEXT — so the long ones are exactly
 * the ones worth refusing.
 *
 * Dilution is not the worst of it. Windows are sized to leave headroom under the
 * provider's batch, and a blurb of comparable length spends that headroom: with
 * this rule removed, `server-portable/test-chunk-context.ts` [5] stops failing
 * an assertion and starts failing the CAPTURE, because the composed text no
 * longer fits. A rule that looks like quality control is also the thing keeping
 * a runaway blurb from making a long thought unstorable.
 */
export function usableChunkContext(context, chunk) {
  const ctx = (context ?? "").trim();
  return ctx.length > 0 && ctx.length < chunk.length * 0.6;
}

/**
 * How a blurb and a window become the text that gets embedded.
 *
 * One line, and it still belongs here. The server composes it at capture, the
 * benchmark composes it to measure, and a backfill would compose it again; if
 * any of the three used a different separator the vectors would not be
 * comparable and nothing would say so. Daemonic Brain's recurring defect is a
 * value defined twice.
 *
 * An empty or missing context returns the window unchanged, which is what makes
 * a failed blurb degrade to today's behaviour rather than embedding a stray
 * separator.
 */
export function composeChunkForEmbedding(context, chunk) {
  const ctx = (context ?? "").trim();
  return ctx ? `${ctx}\n\n${chunk}` : chunk;
}

/**
 * Whether to ask the provider to shorten the vector, via the OpenAI `dimensions`
 * parameter. Off by default: a silently shortened vector from a model that was not
 * trained for it is precisely the kind of quiet quality loss Daemonic Brain tries
 * to make loud.
 *
 * Turn it on to use a model whose native width exceeds pgvector's 2000-dimension
 * HNSW ceiling. `qwen3-embedding:4b` is 2560 natively and unindexable, but scored
 * the best result measured on real data at 1024 — better than any model that fits
 * natively. That is what this flag is for.
 *
 * Resolve the truncation decision. A FUNCTION rather than only the constant
 * below, because the server (server-portable/root.ts) reads its environment
 * lazily — it cannot use a value computed at module load. Both it and
 * preflight.ts call this, so the rule exists once.
 *
 * Getting that wrong is not theoretical: the auto-enable below was added here
 * while index.ts and preflight.ts kept their own copy of the old regex, and the
 * container crashlooped on a default configuration that was in fact valid.
 */
export function resolveEmbeddingDimensions(raw, dim, model) {
  raw = typeof raw === "string" ? raw.trim() : raw; // one decision for a padded value, wherever it is read (SMD-1843)
  if (raw !== undefined && raw !== "") return /^(1|on|true|yes)$/i.test(raw);
  const native = KNOWN_MODEL_DIMS[model];
  return MRL_MODELS.has(model) && native !== undefined && dim < native;
}

export const EMBEDDING_DIMENSIONS = resolveEmbeddingDimensions(
  ENV.OB1_EMBEDDING_DIMENSIONS,
  EMBEDDING_DIM,
  EMBEDDING_MODEL
);

/**
 * EMBEDDING_MODEL, EMBEDDING_DIM and EMBEDDING_DIMENSIONS read from any
 * environment record by the same rules (each value trimmed, an empty one
 * unset), where the constants read the environment this module was imported
 * under. db/reembed.ts's run() reads a caller's `env` through this, so its key,
 * its checks and its vectors all name one model (SMD-2304). Over process.env it
 * returns the constants; db/test-engines.ts holds the two together.
 *
 * @param {Record<string, string | undefined>} record
 * @returns {{ model: string, dim: number, truncate: boolean }}
 */
export function embeddingContract(record) {
  const model = envValue(record, "OB1_EMBEDDING_MODEL") ?? DEFAULT_EMBEDDING_MODEL;
  const dim = Number(envValue(record, "OB1_EMBEDDING_DIM") ?? DEFAULT_EMBEDDING_DIM);
  return { model, dim, truncate: resolveEmbeddingDimensions(envValue(record, "OB1_EMBEDDING_DIMENSIONS"), dim, model) };
}

/**
 * Whether migration 011 builds the trigram index on `thoughts.content`.
 *
 * ON by default as of SMD-944, and it was off before that. The reason for off
 * was narrow and specific: no query in core issued an ILIKE against
 * `thoughts.content`, so the index was unreachable and every capture paid for
 * it anyway. Migration 012 adds `search_thoughts_keyword`, which is exactly that
 * query, so the one argument for off no longer holds and the default flips with
 * it.
 *
 * The costs did not change, and they are still real. Measured on
 * Daemonic Brain's own corpus (db/bench-trgm.ts): the index does nothing below
 * ~10,000 rows — the planner correctly declines it — nothing at any scale for a
 * common word, and nothing for a pattern under three characters. It costs
 * roughly +70 to +95 microseconds on every capture, and about as much storage
 * as the table itself.
 *
 * So a stock deployment below ~10,000 thoughts now pays that write cost for no
 * read benefit. That is the unflattering half, and it is the reason this stayed
 * a flag rather than becoming unconditional: `OB1_TRGM_INDEX=off` before the
 * first migration run restores the previous behaviour exactly, and keyword
 * search still returns the right rows without it — by sequential scan, which at
 * that size is what the planner would have chosen regardless.
 *
 * Above the crossover the trade is not close: 267 ms versus 0.20 ms for a rare
 * term at 100,000 rows.
 */
export const DEFAULT_TRGM_INDEX = true;

/**
 * Parse OB1_TRGM_INDEX. Same accepted spellings as OB1_EMBEDDING_DIMENSIONS.
 *
 * Note what flipping the default did to a typo: anything unrecognised is false,
 * so `OB1_TRGM_INDEX=onn` now turns the index OFF, where before it landed on the
 * default and was invisible. That is not silent — preflight compares the setting
 * against pg_indexes on every boot and warns — but it is worth knowing that an
 * unrecognised value is a decision here, not a fallback to the default.
 */
export function resolveTrgmIndex(raw) {
  raw = typeof raw === "string" ? raw.trim() : raw; // one decision for a padded value, wherever it is read (SMD-1843)
  if (raw === undefined || raw === "") return DEFAULT_TRGM_INDEX;
  return /^(1|on|true|yes)$/i.test(raw);
}

export const TRGM_INDEX = resolveTrgmIndex(ENV.OB1_TRGM_INDEX);

/**
 * How many rows migration 023's fingerprint backfill writes in the migrator's
 * one call: unset, every row waiting (the default — one transaction, one
 * lock); an integer, one batch of that many, for a brain with millions of
 * legacy rows that finishes the rest by hand with the same function. Read by
 * the migrator only, from its environment at that invocation — a `.env` beside
 * it counts, so it does not belong in one — where a role-level setting would
 * have batched every later run of every brain under that role, and a typo in
 * it would have failed 023 with a message naming neither the setting nor the
 * fix. Throws on a bad value; the migrator, not a server, is what calls it.
 */
export function resolveBackfillLimit(raw) {
  if (raw === undefined || raw === "") return null;
  // int4, as the function's parameter is: a larger literal would be typed
  // bigint and match no overload, failing 023 with a message naming neither.
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2147483647) {
    throw new Error(`OB1_BACKFILL_LIMIT must be a whole number of rows, at least 1 and at most 2147483647, or unset for every row (got ${JSON.stringify(raw)})`);
  }
  return Number(raw);
}
// No module-scope constant: this module is imported by the servers, preflight
// and reembed.ts, none of which run a migration, and a value only the migrator
// reads must not be able to stop them at import. migrationValues() resolves it
// where the migrator (and the schema tests) ask for the template's values.

/**
 * Whether a capture generates a situating blurb for each of its chunks.
 *
 * OFF, and measured off rather than assumed off. `evals/eval-contextual.ts`
 * scores it over 37 queries that name a document's subject and ask for a detail
 * that lives in exactly one window — the query the technique exists for, and one
 * that title-as-query benchmarks cannot pose. Against the bare windows the
 * server stores today, on the configured default model:
 *
 *   arm                                    MRR      helped   hurt
 *   bare windows (before change 27)        0.904         —      —
 *   whole content + windows (TODAY)        0.935         3      0
 *   a blurb per window                     0.826         1      8
 *   a 20-word blurb per window             0.847         0      5
 *   one blurb per document                 0.759         1     13
 *
 * Helped/hurt are against the baseline row. Against what the server actually
 * stores today the gap is wider still: 0.935 to 0.867 for the best contextual
 * arm, because keeping the whole-content vector helped the same queries a blurb
 * was supposed to.
 *
 * The mechanism is dilution, not a bad blurb: the same harness measures the
 * cosine between each query and the exact window it was written against, and
 * prepending context moves that window AWAY from its own query — by 0.034 with
 * a full blurb (lower on 32 of 37) and 0.014 with a 20-word one (27 of 37). The
 * loss tracks blurb length, which is why `chunkTight` exists and why it is less
 * bad rather than good.
 *
 * It is a flag rather than deleted code because the sign is a property of the
 * MODEL, not of the technique. The same harness on `embeddinggemma` — 768
 * dimensions against 1024, and a real 2048-token ceiling — reverses it: a blurb
 * per window scores +0.041 there, helping 5 queries and hurting 4. A weaker
 * window vector has more to gain from the extra subject signal than it loses to
 * dilution. Anyone running a smaller embedding model, or capturing transcripts
 * rather than issue threads, should measure before accepting this default.
 *
 * Turning it on costs one LLM call per chunk at capture — 1.2 to 2.2 seconds
 * each at `qwen2.5:7b` locally across four runs, on the 3.4% of captures long
 * enough to chunk. Quoted as a range because it is one: a single figure here
 * would invite someone to treat run-to-run variance as a regression.
 */
export const DEFAULT_CHUNK_CONTEXT = false;

/**
 * Parse OB1_CHUNK_CONTEXT. Same accepted spellings as the other flags.
 *
 * Unlike OB1_TRGM_INDEX this is read per capture rather than once at migration
 * time, so flipping it mid-life leaves a corpus where some chunks carry context
 * and some do not. That state is legal, silent in every query, and detectable:
 * `thought_chunks.context` is NULL for a bare chunk, and preflight counts both.
 */
export function resolveChunkContext(raw) {
  raw = typeof raw === "string" ? raw.trim() : raw; // one decision for a padded value, wherever it is read (SMD-1843)
  if (raw === undefined || raw === "") return DEFAULT_CHUNK_CONTEXT;
  return /^(1|on|true|yes)$/i.test(raw);
}

export const CHUNK_CONTEXT = resolveChunkContext(ENV.OB1_CHUNK_CONTEXT);

/**
 * The values substituted into `{{...}}` in db/migrations/*.sql.
 *
 * Here rather than in the runner because there are three callers — migrate.ts,
 * db/test-support.ts and db/test-schema/support.ts — and until this existed each kept its
 * own pair of hardcoded `.replace()` calls. Two of them would have silently
 * ignored a new variable: a `{{TRGM_INDEX}}` nobody substitutes is not an error
 * in a `.replace()` chain, it is a literal left in the SQL. Daemonic Brain's
 * recurring defect is a value defined twice, and adding a third variable to three
 * copies is how that happens again.
 *
 * @param {{ dim?: number, model?: string, trgm?: boolean, chunkContext?: boolean, backfillLimit?: number | null, routeEstimateMinPages?: number }} overrides
 */
export function migrationValues(overrides = {}) {
  return {
    EMBEDDING_DIM: String(overrides.dim ?? EMBEDDING_DIM),
    EMBEDDING_MODEL: overrides.model ?? EMBEDDING_MODEL,
    TRGM_INDEX: String(overrides.trgm ?? TRGM_INDEX),
    CHUNK_CONTEXT: String(overrides.chunkContext ?? CHUNK_CONTEXT),
    // 023's one call: NULL is every row waiting; an integer, one batch.
    BACKFILL_LIMIT: String((overrides.backfillLimit === undefined ? resolveBackfillLimit(ENV.OB1_BACKFILL_LIMIT) : overrides.backfillLimit) ?? "NULL"),
    // 030 reads the claim rows an evidence backfill may trust, and the key
    // grammar for its early return; one spelling of each, substituted into the
    // file (SMD-1193). The caveat prefix rides inside the rows.
    REEMBED_KEY_MODEL_RE: REEMBED_KEY_MODEL_SQL_RE,
    CLAIM_EVIDENCE_ROWS: CLAIM_EVIDENCE_ROWS_SQL,
    // Not operator configuration — ALTER DATABASE owns that — but the one
    // definition of what 014 seeds, so the SQL, the migrator's remedy,
    // preflight's report and the schema test cannot disagree about it.
    HNSW_SEED_MAX_SCAN_TUPLES: String(HNSW_SEED_MAX_SCAN_TUPLES),
    HNSW_SEED_SCAN_MEM_MULTIPLIER: String(HNSW_SEED_SCAN_MEM_MULTIPLIER),
    MATCH_COUNT_CEILING: String(MATCH_COUNT_CEILING),
    // 037's gate on the routing count: the pages it samples, and the heap size
    // under which it does not sample at all. The floor is the one value a
    // suite overrides — to 0, so a table of a few thousand rows reaches the
    // gate (test-schema [8e], test-live [5d]); the shipped default otherwise.
    ROUTE_SAMPLE_PAGES: String(ROUTE_SAMPLE_PAGES),
    ROUTE_ESTIMATE_MIN_PAGES: String(overrides.routeEstimateMinPages ?? ROUTE_ESTIMATE_MIN_PAGES),
    SHARED_SETTING_SOURCES: SHARED_SETTING_SOURCES.map((s) => `'${s}'`).join(", "),
  };
}

/**
 * Substitute a migration template. Throws on an unknown variable rather than
 * leaving it in place, so a typo fails loudly at apply time instead of reaching
 * Postgres as a syntax error with no clue where it came from.
 */
export function substituteMigration(sql, values, file = "a migration") {
  return sql.replace(/\{\{([A-Z_]+)\}\}/g, (_m, key) => {
    const value = values[key];
    if (value === undefined) throw new Error(`${file}: unknown template variable {{${key}}}`);
    return value;
  });
}

export function validateEmbeddingConfig(dim = EMBEDDING_DIM, model = EMBEDDING_MODEL, truncate = EMBEDDING_DIMENSIONS) {
  const problems = [];
  if (!Number.isInteger(dim) || dim < 1) {
    problems.push(`OB1_EMBEDDING_DIM must be a positive integer, got "${dim}"`);
  }
  if (dim > MAX_HNSW_DIM) {
    problems.push(
      `OB1_EMBEDDING_DIM=${dim} exceeds pgvector's HNSW limit of ${MAX_HNSW_DIM}. ` +
        `The column would work but the index could not be built, so every search becomes a full scan. ` +
        `If the model supports Matryoshka truncation, set OB1_EMBEDDING_DIM to 1024 or 1536 and ` +
        `OB1_EMBEDDING_DIMENSIONS=on to request a narrower vector that can be indexed.`
    );
  }
  const known = KNOWN_MODEL_DIMS[model];
  if (known !== undefined && known !== dim) {
    if (!truncate) {
      problems.push(
        `OB1_EMBEDDING_MODEL="${model}" returns ${known} dimensions but OB1_EMBEDDING_DIM=${dim}. ` +
          `Set the dimension to ${known}, choose a model that matches, or — if ${dim} < ${known} and ` +
          `the model supports Matryoshka truncation — set OB1_EMBEDDING_DIMENSIONS=on to request ` +
          `${dim} from the provider.`
      );
    } else if (dim > known) {
      problems.push(
        `OB1_EMBEDDING_DIMENSIONS=on cannot widen a vector: OB1_EMBEDDING_MODEL="${model}" returns ` +
          `${known} dimensions and OB1_EMBEDDING_DIM=${dim} is larger. Truncation only shortens.`
      );
    }
    // Truncating a non-MRL model is not fatal — it works, it is just quietly
    // worse — so it is reported by embeddingConfigWarnings() rather than here.
  }
  return problems;
}

/**
 * Non-fatal configuration smells. Separate from validateEmbeddingConfig because
 * callers exit non-zero on anything that function returns, and "this will work but
 * retrieval will be worse" must not block a migration. Preflight surfaces these.
 */
export function embeddingConfigWarnings(dim = EMBEDDING_DIM, model = EMBEDDING_MODEL, truncate = EMBEDDING_DIMENSIONS) {
  const warnings = [];
  const known = KNOWN_MODEL_DIMS[model];
  if (truncate && known !== undefined && dim < known && !MRL_MODELS.has(model)) {
    warnings.push(
      `"${model}" is not known to be trained for Matryoshka truncation, but ` +
        `OB1_EMBEDDING_DIMENSIONS=on will shorten it from ${known} to ${dim}. Providers do this ` +
        `silently and retrieval quality drops — measured at roughly twice the loss of an MRL ` +
        `model on the same corpus. Benchmark it on your own notes: see evals/README.md.`
    );
  }
  if (truncate && known === undefined) {
    warnings.push(
      `OB1_EMBEDDING_DIMENSIONS=on but "${model}" has no known native width, so the request ` +
        `cannot be sanity-checked. If the provider ignores the parameter the server will refuse ` +
        `the mismatched vector at capture time rather than storing a bad one.`
    );
  }
  return warnings;
}

/**
 * Whether Daemonic Brain's schema is in public: migration 001's `thoughts`, a
 * table or a partitioned one, by pg_class so a role's search_path does not hide
 * it. An SQL expression, read as a column (`SELECT ${PUBLIC_THOUGHTS_EXISTS} AS
 * present`) by migrate.ts's refusal of a plain run over a schema with no
 * ledger and preflight's ledger row, so the two judge one database alike
 * (SMD-3425).
 */
export const PUBLIC_THOUGHTS_EXISTS =
  "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'thoughts' AND c.relkind IN ('r', 'p'))";

/**
 * The lock timeout, in seconds, migrate.ts sets for its session — every
 * transaction it opens, the checks' reads before a re-run, the ledger reads —
 * and quotes in every message of its own that names it; db/test-upgrade.ts
 * derives its expectations from it. Ten seconds: long enough for a live
 * server's statements to finish, short enough that an idle transaction holding
 * thoughts fails the run rather than freezing it and every reader behind 001's
 * ACCESS EXCLUSIVE. A session setting overrides a role's or provider's default
 * for the migrator alone; 023's call sets its own, locally, for its
 * transaction. db/README.md spells the number in prose. Ten, and only ten:
 * 023's hashed body sets 10 s with set_config(…, true) — transaction-local,
 * and under --reapply the transaction is the whole run — so from 023 on the
 * bound is 023's whatever this says; another value here would be false for
 * the re-run's tail.
 */
export const LOCK_TIMEOUT_S = 10;

/**
 * What is wrong with a listing of migration files, or null: a .sql not named
 * NNN_name.sql (the number is a file's identity and its order — `021.sql` or
 * `021-fix.sql` would sort before `021_…` and run at its number), or two files
 * sharing a number (two branches each adding "the next number" is how it
 * happens; Daemonic Brain has renumbered twice; SMD-1421). One rule, read by
 * migrate.ts at load — every operator's run and every compose start — and by
 * scripts/check-consistency.ts on every push, where the collision is
 * made. Only .sql files are judged.
 * @param {string[]} names
 * @returns {string | null}
 */
export function migrationNameProblem(names) {
  const sorted = names.filter((n) => n.endsWith(".sql")).sort();
  const odd = sorted.find((n) => !/^\d{3}_.+\.sql$/.test(n));
  if (odd) return `${odd} is not a migration name: NNN_name.sql, three digits and an underscore — the number is the file's identity and its order`;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].slice(0, 3) === sorted[i - 1].slice(0, 3)) {
      return `two migrations share the number ${sorted[i].slice(0, 3)}: ${sorted[i - 1]}, ${sorted[i]} — the number is the file's identity and its order; renumber one`;
    }
  }
  return null;
}

/**
 * A plugin's name (SMD-2310): lower-case words joined by single hyphens, at
 * most 32 characters — server-portable/core/plugins.ts holds a manifest to it,
 * and the migrator holds OB1_PLUGINS to it before a name reaches an identifier.
 */
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * A plugin's own Postgres schema, the role that owns it, and the login role
 * its SQL runs on (SMD-2310, SMD-2756): its name, hyphens read as
 * underscores. The migrator makes all three and runs the plugin's migrations
 * on the login, as the role, in the schema; the server's handle
 * (store-sql.ts's pluginTx) does the same, so the plugin's tables are the
 * role's and the core's are not.
 *
 * The login (`ob1_plugins_<name>`: LOGIN, NOINHERIT, no superuser) holds SET
 * on its own plugin's role and nothing else, so SQL that undoes the role
 * lands where Postgres refuses it the core's tables and every other plugin's
 * (SMD-2756). Its password is pluginLoginPassword's.
 * @param {string} name
 * @returns {{ schema: string, role: string, login: string }}
 */
export function pluginIdents(name) {
  const snake = name.replace(/-/g, "_");
  return { schema: `plugin_${snake}`, role: `ob1_plugin_${snake}`, login: `ob1_plugins_${snake}` };
}

/**
 * The one login role every plugin's SQL ran on before SMD-2756, holding SET
 * on every plugin's role: from it, SQL that undid one plugin's role could SET
 * ROLE to another's. A plain migrator run retires it (its plugin roles
 * revoked, then dropped), and preflight fails a brain where it still holds
 * one.
 */
export const SHARED_PLUGIN_LOGIN = "ob1_plugins";

/**
 * A plugin's login password (SMD-2756): the HMAC-SHA256 of its login role's
 * name under the operator's one secret, OB1_PLUGIN_DB_PASSWORD, in hex. One
 * secret in deploy/.env gives every plugin a password of its own, and none of
 * them gives another, or the secret. The secret is trimmed here, as the
 * server trims every value it reads (trimmedEnv, SMD-1843): the migrator,
 * deploy/canary.sh and CI read it untrimmed, and a quoted `"…secret "` would
 * otherwise make every login under a password the servers never derive.
 * @param {string} secret
 * @param {string} name
 * @returns {string}
 */
export function pluginLoginPassword(secret, name) {
  return createHmac("sha256", secret.trim()).update(pluginIdents(name).login).digest("hex");
}

/**
 * The connection string for a plugin's login role: `url` with its user and
 * password replaced, every other part kept. Throws on a URL that names no
 * host — a socket URL (`postgres:///db?host=/run/postgresql`) — where the URL
 * parser ignores a user set on it, and the connection would fall back to the
 * server's own role (PR 3 review pass 2): plugin SQL never runs as that.
 * @param {string} url
 * @param {string} name the plugin's
 * @param {string} secret OB1_PLUGIN_DB_PASSWORD, its password derived from it
 * @returns {string}
 */
export function pluginLoginUrl(url, name, secret) {
  const { login } = pluginIdents(name);
  const u = new URL(url);
  u.username = login;
  u.password = pluginLoginPassword(secret, name);
  if (u.username !== login) throw new Error(`the database URL names no host, so a plugin's connection cannot log in as ${login}: give DATABASE_URL a host (a socket directory as ?host= keeps a host in the URL's own part)`);
  return u.toString();
}

/**
 * What in a plugin's schema its role does not own (SMD-2310), each with the
 * ALTER … OWNER TO keyword that hands it back and its owner: a relation, a
 * routine or a type a brain restored without the role left the restoring
 * role's — a dump's ALTER … OWNER fails where the role is missing, and
 * `--no-owner` skips it. An index follows its table, and a sequence a column
 * owns (serial, identity) its table, so neither is listed. One query for the
 * migrator, which hands each back, and preflight, which names them. None for a
 * role that does not exist.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>} sql
 * @param {string} schema
 * @param {string} role
 * @returns {Promise<{ kind: string, ident: string, owner: string }[]>}
 */
export async function pluginForeignOwned(sql, schema, role) {
  return /** @type {{ kind: string, ident: string, owner: string }[]} */ (await sql`
    SELECT kind, ident, pg_get_userbyid(owner) AS owner FROM (
      SELECT CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE'
                            WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END AS kind,
             format('%I.%I', n.nspname, c.relname) AS ident, c.relowner AS owner, 0 AS ord
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
         AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')))
      UNION ALL
      SELECT CASE p.prokind WHEN 'a' THEN 'AGGREGATE' ELSE 'ROUTINE' END, p.oid::regprocedure::text, p.proowner, 1
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${schema}
      UNION ALL
      SELECT 'TYPE', format('%I.%I', n.nspname, t.typname), t.typowner, 2
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = ${schema} AND t.typtype IN ('e', 'd', 'r')
    ) o
    WHERE o.owner <> (SELECT oid FROM pg_roles WHERE rolname = ${role})
    ORDER BY ord, ident`);
}

/**
 * Version floor for "major.minor[.patch]" strings such as pg_extension's
 * extversion. Compared numerically per component — as strings, "0.10.0" sorts
 * before "0.8.0" — and defined once so preflight.ts and the live suite cannot
 * disagree about the same value.
 *
 * @param {string} version
 * @param {number} major
 * @param {number} [minor]
 * @param {number} [patch]
 * @returns {boolean}
 */
export function versionAtLeast(version, major, minor = 0, patch = 0) {
  const [a = 0, b = 0, c = 0] = String(version)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  if (a !== major) return a > major;
  if (b !== minor) return b > minor;
  return c >= patch;
}

/**
 * The compose service names a model endpoint may live at — the `ollama`
 * service deploy/compose.yaml's `local-models` profile adds. preflight
 * passes these to isLocalHostname (a service name is local: the compose
 * network), and check 14 of scripts/check-consistency.ts holds
 * compose.yaml's OB1_LLM_BASE_URL fallback to one of them — so the address
 * the file defaults to is one the container will call local (SMD-1843).
 */
export const LOCAL_PROVIDER_SERVICES = Object.freeze(["ollama"]);

/**
 * Is this hostname the local machine or the private network it sits on?
 * Used by preflight alone (does a model endpoint need a credential?). It is
 * deliberately NOT the test scaffolding's "may this database be dropped"
 * test: that one is loopback-only (db/test-support.ts assertThrowawayDatabase),
 * because a LAN-hosted stack holding a real brain is a documented deployment
 * and "local enough to skip a credential" is a different question from "safe
 * to drop". An earlier draft shared this predicate for both and widened the
 * drop guard to every private network (sixth review pass); do not re-share
 * it. Compose service names and the container-to-host aliases count; an EMPTY
 * host does not — a URL with no host resolves through PGHOST, which is
 * whatever the shell says it is.
 *
 * @param {string} host  as `new URL(...).hostname` reports it — IPv6 keeps its brackets
 * @param {string[]} [serviceNames]  compose service names to accept, e.g. ["postgres"]
 * @returns {boolean}
 */
export function isLocalHostname(host, serviceNames = []) {
  const h = String(host).toLowerCase();
  if (h === "") return false;
  return (
    h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h === "0.0.0.0" ||
    h === "host.docker.internal" || h === "host.containers.internal" ||
    serviceNames.includes(h) ||
    /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/**
 * The table privileges Daemonic Brain's SECURITY INVOKER functions need to run
 * as their caller. Every function 010/012/015 declares is SECURITY INVOKER, so
 * the writes they make — chunk rows, audit rows, work claims, entity rows — run
 * as the connecting role, not the definer, and reach beyond `thoughts`
 * since 007. Upstream never hit this: Supabase's `service_role` holds default
 * privileges on the public schema. A self-hosted role set up from the guide's
 * `GRANT … ON thoughts` alone can capture nothing — its first windowed capture
 * fails on `thought_chunks`, and the audit trigger fails on `thought_audit`.
 *
 * One list, grouped by the role that needs each group, each row naming the
 * migration that introduced the requirement. This is the single spelling:
 * preflight's `write privileges` check reads CAPTURE_WRITES, `migrate.ts
 * --grant` issues every group but the opt-in ones through grantStatements(), and db/README.md's
 * "Grants for a capturing role" is rendered from the same groups — a
 * check-consistency check asserts the README names each table.
 *
 * Privileges are the DML a group's functions actually run, no more: SELECT where
 * a function reads, and only the write verbs its statements use.
 */
export const ROLE_GRANTS = Object.freeze({
  // The server's own connection. Every item is unconditional on the core path —
  // a windowed capture, an edit with content, a search, a delete — so a role
  // missing any of these fails a capture outright, and preflight refuses it.
  capture: Object.freeze([
    Object.freeze({ table: "thoughts",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "001" }),
    Object.freeze({ table: "thought_chunks", privileges: Object.freeze(["SELECT", "INSERT", "DELETE"]),           since: "007" }),
    // 055's ob1_append_thought_event reads the audit row it inserts (INSERT
    // ... RETURNING needs SELECT on the returned column) on every write, so
    // SELECT has been a hard capture privilege since 055 — this list had no
    // row for it from 055 to 058, and a role granted then could not write at
    // all (run-it, SMD-2116's fourth review pass); since 060 the audit
    // trigger's check and the projector read the event too. INSERT alone
    // before 055 (008).
    Object.freeze({ table: "thought_audit",  privileges: Object.freeze(["SELECT", "INSERT"]),                      since: "008" }),
    // 042's guard runs as the caller on EVERY delete of a thought: it reads the
    // citations that name the row and, detaching, writes them. A role without
    // these cannot delete any thought, cited or not.
    Object.freeze({ table: "thought_facets", privileges: Object.freeze(["SELECT", "UPDATE"]),                     since: "042" }),
    // 153's subject-key repository (SMD-3887): 153's record_thought_subjects,
    // run as the caller, reads the operator's setting to scope a bare pr: or
    // version: key it writes, and the thread read resolves a bare key by it
    // (SMD-3887 PR 3b-1). Read only; the setter's writes are the structure
    // group's.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]),                        since: "153" }),
    // 179's queue trigger (SMD-2011) runs as the caller on every write that
    // sets, moves or clears a supersedes pointer, and on a delete of a row
    // holding one or named by one: it inserts the thought whose window may
    // move. A write that moves no window returns before the INSERT, so a role
    // without it still captures and edits, and those writes alone fail. 179
    // carries it to every role inserting into thoughts. INSERT alone: the
    // pass, not the writer, reads and deletes.
    Object.freeze({ table: "ob1_window_queue", privileges: Object.freeze(["INSERT"]),                             since: "179" }),
    // 046's audit trigger runs as the caller on EVERY write that carries an
    // actor: it reads the key's kind from ob1_agents (by id, else by name). A
    // role without SELECT there fails every capture, edit and delete inside the
    // trigger — so SELECT is hard here, while the writes resolve_agent makes
    // stay soft, in `server` below (SMD-1730, first review pass).
    Object.freeze({ table: "ob1_agents",     privileges: Object.freeze(["SELECT"]),                               since: "046" }),
    // 060's snapshot trigger runs as the caller on EVERY write of a vector,
    // a label or a key: it upserts the row's vector under its key. A role
    // without these fails every capture that carries a vector inside the
    // trigger — so the writes are hard here (SMD-2116).
    Object.freeze({ table: "ob1_embedding_snapshot", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "060" }),
    // 061's lineage rows are written as the caller on EVERY capture and edit:
    // the vector trigger upserts (and, a vector cleared, deletes) the vector's
    // row; the write functions upsert the windows' and the tags' rows and
    // delete a replaced set's. A role without these fails EVERY capture and
    // every content edit inside the trigger — a vectorless capture too, since
    // the trigger drops the vector's row when none is carried; a tags-only
    // edit that moves no vector touches the table only under the extractor's
    // recipe (run-it, third review pass; fourth) — so all four are hard here
    // (SMD-1731). The workers' passes write through the same table, and
    // --grant issues every group but the opt-in ones.
    Object.freeze({ table: "derivations",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "061" }),
    // 068's triggers run as the caller on every write of a row carrying an
    // issue key or a supersedes pointer, and reconcile the node_state
    // projection; node_lifecycle() and node_state() read it. A role without
    // these cannot write a ticket row or a pointer, nor read a lifecycle
    // (SMD-2256).
    Object.freeze({ table: "ob1_ticket_head",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "068" }),
    Object.freeze({ table: "ob1_superseded_by", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "068" }),
    // 071's triggers run as the caller on every write of a source row (a
    // delete of a thought that has one included, through the cascade) and on
    // every status move between a known and an unknown status_type, and keep
    // node_state's gate; node_dependencies()' gates and the dependency
    // columns read it. A role without these cannot make those writes nor
    // read those columns; a delete of an unsourced thought, an edit that
    // moves no status and a re-record that changes only the canonical need
    // none of it (SMD-2267).
    Object.freeze({ table: "ob1_source_gate",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "071" }),
    // 139's refusal on thoughts reads the ledger of forgotten texts on every
    // capture and every edit of a text (SMD-1723): after 139 a role without
    // it cannot write a thought at all, the ledger empty or not.
    Object.freeze({ table: "thought_forgotten", privileges: Object.freeze(["SELECT"]), since: "139" }),
  ]),
  // The server's soft extras, beyond the hard capture set: preflight reads its
  // own `ob1_config` as this role, and `resolve_agent` (010, SECURITY INVOKER)
  // attributes a write when a key is presented — and it UPSERTs both agent
  // tables (last_used_at, and registering an agent/key), so SELECT alone leaves
  // it raising. Since 054 a known key's lookup writes only when stale or on a
  // scope change, so a missing UPDATE can show up minutes after a start that
  // looked fine (a registration still needs it at once). A capture tolerates
  // all of this (SELECT on ob1_agents excepted, which 046's trigger made hard
  // — above): the resolve step is caught
  // (agents.ts) and attribution degrades, and preflight only warns on the
  // config read. Documented and granted, not enforced — but granted with the
  // writes `resolve_agent` actually makes, so attribution works when it lands.
  server: Object.freeze([
    Object.freeze({ table: "ob1_config",     privileges: Object.freeze(["SELECT"]),                    since: "006" }),
    Object.freeze({ table: "ob1_agents",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "010" }),
    Object.freeze({ table: "ob1_agent_keys", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "010" }),
    // capture_thought reads a target's capture row when a capture-only key names
    // `supersedes` (SMD-1298): that key may replace only what it wrote. Soft as
    // the rest of this group — a role without it is refused THAT pointer, with
    // this grant named, and captures on (second review pass: the capture group
    // holds INSERT alone, and the read failed under the documented role).
    Object.freeze({ table: "thought_audit",  privileges: Object.freeze(["SELECT"]),                    since: "008" }),
    // search_thoughts' opt-in prefer_current calls 059's search_thoughts_current,
    // which reads 058's node_state(), which reads the source rows (SMD-2255).
    // Soft as the rest of this group — without it that search is refused with
    // this grant named, and every other search runs.
    Object.freeze({ table: "thought_sources", privileges: Object.freeze(["SELECT"]),                   since: "053" }),
    // brain_info (and so keyed /health and GET /v1/brain) counts the proposal
    // queue, list_supersession_proposals lists it, and preflight's proposals
    // row reads it, all as the server's role (SMD-2680); and
    // review_supersession_proposal decides one (SMD-3338) through 029's
    // SECURITY INVOKER review function, which updates the row as the caller.
    // Soft as the rest of this group — without SELECT brain_info reports the
    // queue unread, preflight's proposals row names this grant and the listing
    // tool is refused; without UPDATE a decision is refused, the MCP reply
    // naming this grant (REST's FAILED carries Postgres's words); a capture and
    // every other read go on. Recording a proposal
    // stays the worker group's (INSERT).
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "029" }),
    // A settled part (SMD-4446) is listed and decided as a proposal is, by
    // 151's SECURITY INVOKER review_settled_part, which updates the row as
    // the caller. The server reads the table for these, listed and not counted
    // (the count fell out of step with the list twice): list_settled_parts,
    // through 163's listing, which runs as the caller and reads thoughts, the
    // proposals and ob1_agents too (SMD-4446 PR 3a-2); the brain's record, which counts the
    // queue for brain_info, keyed /health and preflight's settled parts row
    // (PR 3a-3); fetch and the search and list pages, through 164's read of the
    // accepted parts standing on a thought, which runs as the caller and reads
    // thoughts too (PR 3c);
    // preflight's lineage census and its proposals row; and
    // thought_validity, which takes a part's lineage row by its part (154)
    // and marks a thought with its accepted parts through 164's read (165,
    // PR 3c-3). The decision is review_settled_part's (SMD-4446 PR 3b-2,
    // through 171's function, which runs as the caller), and 151 carries this
    // grant to the roles that hold the proposals' (SELECT and UPDATE both) so
    // it needs no grant of its own. An accept reads both thoughts' texts, which is
    // the capture group's SELECT on `thoughts`: with this group alone a
    // reject is made and an accept refused there. Recording a part stays the
    // worker group's (INSERT, DELETE).
    Object.freeze({ table: "settled_parts",          privileges: Object.freeze(["SELECT", "UPDATE"]), since: "151" }),
    // brain_info reads what became of the findings board-sync posted to the
    // board (SMD-2682). Soft as the rest: without it the Findings row says
    // the table is not readable by this role, and nothing else changes.
    Object.freeze({ table: "board_findings_posted", privileges: Object.freeze(["SELECT"]),           since: "087" }),
    // An operator's orders that end one caller's listen streams (160, SMD-4493):
    // `POST /v1/callers/standing` reads each name's latest order at every pass
    // of an MCP server, and `end_listen_streams` writes one through
    // order_listen_streams_end, which runs as the caller and reads the table
    // too. Soft as the rest: without SELECT the pass is answered with no order
    // and the REST core says so in a line, and the operation faults; without
    // INSERT the operation faults, and its hint names this grant. 160 carries
    // SELECT to a role that reads ob1_agent_keys already, and INSERT to one
    // that inserts there.
    Object.freeze({ table: "listen_stream_orders", privileges: Object.freeze(["SELECT", "INSERT"]), since: "160" }),
    // forget_thought (SMD-1723) runs as its owner since 144, which revoked it
    // from PUBLIC: EXECUTE is all a role needs to forget, and the stores it
    // reaches stay the owner's. Soft as the rest of this group — without it
    // the operation is refused with this grant named, and preflight's
    // `forget definer` row says so; every other write goes on. 144 carries
    // it from 139's function to the wrapper; a role granted before 144
    // needs `--grant` again.
    Object.freeze({ function: "forget_thought(uuid, jsonb, boolean)", privileges: Object.freeze(["EXECUTE"]),  since: "144" }),
    // Preflight's `forgotten` row reads every store forget_thought reaches through 144's ob1_forget_leftovers, which
    // runs as its owner too: the query log, the priority and item tables need no read grant of this role's. Soft:
    // without it the row says it could not verify.
    Object.freeze({ function: "ob1_forget_leftovers()", privileges: Object.freeze(["EXECUTE"]),  since: "144" }),
  ]),
  // A worker role — reembed.ts, consolidate.ts, extract-entities.ts — claims and
  // releases work, upserts its job key into `ob1_config` (reembed's
  // --switch-model, extract's key), and, for consolidate.ts, records and
  // resolves proposals in `supersession_proposals` (029's SECURITY INVOKER
  // record/accept functions run as the caller). Its judged relations (084)
  // are written with the structure group's INSERT on `thought_facets` and the
  // capture group's UPDATE and derivations writes; a role without the
  // structure group stores none, and the pass says so.
  worker: Object.freeze([
    Object.freeze({ table: "thought_work_claims",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "015" }),
    // SELECT too: reembed reads the model and its job keys before it writes them, which the server group's SELECT used to cover — and a role given the worker group for that alone would take the server group's key writes with it (SMD-2289 review pass 1).
    Object.freeze({ table: "ob1_config",             privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),           since: "006" }),
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),          since: "029" }),
    // The pass's settled parts (SMD-4446; consolidate.ts writes them since
    // decide version 6): 151's record_settled_part and review_settled_part run as the
    // caller, as 029's do, and rebuild_derived sets a part stale as it does
    // a proposal. DELETE, which the proposals' row above lacks: a part's row
    // is one judgement, so the write deletes an undecided row that is stale
    // or pending at other texts and records the new judgement as another
    // row, where 063 rewrites a stale proposal in place.
    Object.freeze({ table: "settled_parts",          privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "151" }),
    // 179's window pass (SMD-2011), which db/sleep.ts runs: ob1_close_windows
    // takes queued rows FOR UPDATE SKIP LOCKED (a row lock needs UPDATE) and
    // deletes them, and queues a thought again when another transaction holds
    // its row. Its event and projection are the capture group's writes. 179
    // carries these to every role deleting work claims.
    Object.freeze({ table: "ob1_window_queue",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "179" }),
    // 063's rebuild_derived (SMD-1732), run by db/rebuild.ts or by SMD-1723's
    // forget: the forget arm removes the snapshot rows at a leaving thought's
    // fingerprints — the one DELETE on 060's table, and this file's arm of the
    // forgetting rule. In the worker group, not capture, so no server role
    // granted before 063 fails preflight's write privileges over it; SMD-1723
    // decides the capture group when forget lands on the server.
    Object.freeze({ table: "ob1_embedding_snapshot", privileges: Object.freeze(["DELETE"]),                              since: "063" }),
    // The migrator's own ledger, which reembed reads on every start to name
    // the migration a brain is missing: without it every pass under a
    // --grant role stopped at "permission denied for table
    // schema_migrations" (SMD-2289, measured as the orchestration runner's
    // role). The ledger is the migrator's, there before 001.
    Object.freeze({ table: "schema_migrations",      privileges: Object.freeze(["SELECT"]),                              since: "001" }),
  ]),
  // The entity-extraction worker, additionally, writes the entity graph — and
  // so does a structured pass (`source:` mentions). UPDATE on the mention and
  // edge rows was missing until SMD-2216: 016's merge_entities re-points
  // mentions with one, and since 053 record_thought_entities UPSERTs both
  // tables (INSERT … ON CONFLICT DO UPDATE, the structured-wins rule), which
  // Postgres checks UPDATE for each time the statement runs, conflict or none
  // — so every call failed under a --grant role — and 056's
  // apply_entity_type_gate() re-points mentions as merge_entities does when a
  // retype merges. `since` dates each row by its table's first requirement
  // (016); the edges' UPDATE is 053's.
  extraction: Object.freeze([
    Object.freeze({ table: "ob1_entities",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    Object.freeze({ table: "thought_entities", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    Object.freeze({ table: "ob1_entity_edges", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    // A long thought's answered windows, kept across a claim that does not
    // finish (093, SMD-2694): read at a claim, written per window and per hard
    // stop through 093's functions (an upsert, so UPDATE too), deleted at a
    // succeeded release. Without it the worker keeps nothing and says so once.
    Object.freeze({ table: "extraction_progress", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "093" }),
    // An entity's priority statements, closed when the pass prunes it (136,
    // SMD-3711): the delete trigger runs as this role, closing each open
    // statement on a deleted entity and re-projecting it. 116's guard lets the
    // role close a statement, never write or reopen one. Without these the
    // trigger skips, and the statements stay open for
    // ob1_close_orphan_priorities(). The SELECT also lets the role's prunes
    // spare an entity with an open statement (141, SMD-4241); without it they
    // prune as before.
    Object.freeze({ table: "priority_assertions", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "136" }),
    Object.freeze({ table: "priority_current",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "136" }),
  ]),
  // A structured pass — sync-linear.ts, the ingest adapters' structure step
  // (ingest-structure.ts) — additionally records the thought's source row and
  // its links (053): record_thought_source upserts `thought_sources` and, on a
  // take, deletes the old holder's row and closes its links; record_source_links
  // inserts `link` facets (capture's SELECT, UPDATE on thought_facets cover the
  // reads and the closing). It records its mentions through
  // record_thought_entities, so it needs `extraction` as well (SMD-2216).
  // graph-centrality.ts's dependency read (--startable, --decay-blocked) is
  // 058's node_state(), which reads `thought_sources` too, so a reader running
  // it needs SELECT on it — this group's, or the server group's since 059
  // (SMD-2255); its default modes read node_lifecycle() — `thoughts` and,
  // since 068, `ob1_ticket_head`, both the capture group's (SMD-2074,
  // SMD-2256).
  structure: Object.freeze([
    Object.freeze({ table: "thought_sources", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "053" }),
    Object.freeze({ table: "thought_facets",  privileges: Object.freeze(["INSERT"]),                               since: "053" }),
    // 153's subject-key repository (SMD-3887): a subject writer reads the
    // operator's setting to scope its keys (record_thought_subjects since 153,
    // for the sweep and every subject pass), and the operator's setter writes
    // it and maps the standing keys, as a writer of subjects.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),  since: "153" }),
    // board-sync's findings step (SMD-2681, db/board-findings.ts) records what
    // it posted: read for the cap and "not posted again", inserted after Linear
    // answers. Never updated or deleted — a failed post rolls the claim back.
    Object.freeze({ table: "board_findings_posted", privileges: Object.freeze(["SELECT", "INSERT"]),             since: "087" }),
    // …and reads the proposal queue it posts from (review pass 2: through the
    // server group it also took UPDATE on ob1_agent_keys, for one SELECT).
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT"]),                     since: "029" }),
  ]),
  // The opt-in query log (034, SMD-1295): the server writes one row per search
  // and one per follow-up touch, but ONLY when OB1_QUERY_LOG=on. INSERT is all
  // the server does; prune_query_log runs as the owner. Granted so a self-hosted
  // role can turn the flag on and have it work — but off by default and not read
  // by preflight (it cannot see a server env flag), so unlike the capture set a
  // role missing this INSERT is not refused, only reported by the `query log`
  // check as "log off; grant needed if you enable it".
  querylog: Object.freeze([
    Object.freeze({ table: "query_log", privileges: Object.freeze(["INSERT"]), since: "034" }),
  ]),
  // The durable async job registry (069, SMD-2318): the server writes a row per
  // long-running job as the in-memory registry moves it along (INSERT on start,
  // UPDATE on each state change, SELECT for the poll's read-back), and the owner
  // or a scheduler prunes terminal rows with prune_jobs (DELETE). Like the query
  // log, the surface degrades without it — no durable store means the async job
  // handles fall back to the in-memory registry (SMD-2273), so a role missing
  // this grant is not refused, only less durable. The dogfood server connects as
  // owner and is unaffected.
  jobs: Object.freeze([
    Object.freeze({ table: "jobs", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "069" }),
  ]),
  // The page store (064, SMD-1812): a page is a thought (its id, its render as
  // the content — written through the capture group's functions, so a role
  // that writes pages holds `capture` too), and the sections, their pending
  // drafts and their revisions are these three tables, written only through
  // upsert_page, write_page_section, accept_page_section and
  // release_page_section, reject_page_section, lock_page_section, delete_page_section
  // (SECURITY INVOKER, PUBLIC's EXECUTE as every core function but 118's release, 144's two and 166's two). No DELETE
  // on pages (a page goes with its thought's delete, the capture group's) or
  // on the revisions (they go with their section's cascade, which runs as the
  // tables' owner); DELETE on page_sections, since delete_page_section deletes
  // the row as the caller. The revisions take INSERT alone, and a trigger
  // refuses UPDATE, a DELETE while the section stands, and TRUNCATE, for the
  // owner too. The identity column needs no sequence grant (test-schema [59]
  // measures it).
  pages: Object.freeze([
    Object.freeze({ table: "pages",                  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "064" }),
    Object.freeze({ table: "page_sections",          privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "064" }),
    Object.freeze({ table: "page_section_revisions", privileges: Object.freeze(["SELECT", "INSERT"]),           since: "064" }),
  ]),
  // Work claims (115, SMD-3597): who holds a ticket, or one piece of it, under
  // a lease. Written only through claim_work, renew_work_claim and
  // release_work_claim (SECURITY INVOKER, PUBLIC's EXECUTE), read through
  // list_work_claims. No DELETE: an ended claim stays as history. The holder's
  // kind is read from ob1_agents, the capture group's SELECT. Soft: a role
  // without it is refused the claim calls, naming the table, and every read's
  // claimed label (SMD-3599) says its claims could not be read; nothing else.
  // The per-holder cap (140, SMD-3606): claim_work reads work_claim_cap_settings
  // on every new claim (SELECT), and set_work_claim_cap writes it (INSERT,
  // UPDATE), the trigger holding the write to an operator key by its agent id —
  // as the priority group holds priority_weight_settings (132).
  // Whose move a claim is (158, SMD-4596): set_work_claim_waiting adds a stamp
  // to work_claim_waits (INSERT) and ob1_work_claim_waiting reads the newest
  // (SELECT). No UPDATE or DELETE: a stamp is history, and the trigger refuses
  // both for the owner too.
  // Ticket approvals (174, SMD-5000): approve_ticket adds an approval and closes
  // the decider's open one (INSERT, UPDATE: the trigger refuses any change but
  // a window's close), withdraw_ticket_approval closes them (UPDATE), and
  // ticket_approvals reads them (SELECT). approval_deciders is SELECT alone, so
  // no server role can name a decider: declare_approval_decider is the
  // operator's, by psql. The copy is read from thought_sources and a key's
  // revocation from ob1_agent_keys, the server group's SELECTs.
  // Ticket text provenance (176, SMD-5001): record_ticket_text adds a record
  // and closes the writer's open one of the same text (INSERT, UPDATE: the
  // trigger refuses any change but a window's close), withdraw_ticket_text
  // closes one (UPDATE), and ticket_text_provenance, approve_ticket and
  // ticket_approvals read them (SELECT). A cited thought's trust is read from
  // thoughts, the server group's SELECT.
  claims: Object.freeze([
    Object.freeze({ table: "work_claims", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "115" }),
    Object.freeze({ table: "work_claim_cap_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "140" }),
    Object.freeze({ table: "work_claim_waits", privileges: Object.freeze(["SELECT", "INSERT"]), since: "158" }),
    Object.freeze({ table: "ticket_approvals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "174" }),
    Object.freeze({ table: "approval_deciders", privileges: Object.freeze(["SELECT"]), since: "174" }),
    Object.freeze({ table: "ticket_text_provenance", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "176" }),
  ]),
  // A closed ticket's claims (118, SMD-3600): board-sync's role ends every
  // unreleased claim on a ticket the brain records as settled, through
  // release_closed_ticket_claims — a core function whose EXECUTE is not
  // PUBLIC's. It reads ob1_ticket_head, thoughts and ob1_agents, the capture
  // group's SELECTs. Soft: board-sync without it says so once per run and the
  // claims stay until their holders release them.
  closedclaims: Object.freeze([
    Object.freeze({ function: "release_closed_ticket_claims(text, boolean, jsonb)", privileges: Object.freeze(["EXECUTE"]), since: "118" }),
    Object.freeze({ table: "work_claims", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "118" }),
  ]),
  // Priority assertions (116, SMD-3663): who said an item matters, how much,
  // by when. Written only through assert_priority and clear_priority
  // (SECURITY INVOKER, PUBLIC's EXECUTE), read through priority_of and
  // priority_history. No DELETE on the assertions: a trigger refuses it and
  // every UPDATE but closing a window. The projection is replaced and
  // removed. priority_sources is SELECT alone, so no server role can
  // declare a source: declare_priority_source is the operator's, as
  // set_agent_kind. SELECT on ob1_entities too, which only the extraction
  // group grants otherwise: assert_priority checks an entity exists. (A
  // thought and a ticket's head are the capture group's.) SELECT on
  // open_items and open_item_events since 117: assert_priority checks an
  // open item exists, and whether a capture-only key opened it. Since 132
  // (SMD-4193 PR 2), the operator's weights: every effective priority reads
  // the standing row of priority_weight_settings, and set_priority_weights
  // ends it and writes the next (INSERT and UPDATE; its trigger refuses a
  // DELETE, and the function admits an operator key alone). SELECT on
  // thought_sources since 133 (SMD-4127): a ticket and its own rows are one
  // item to the writers and the reads, so every call on a thought or a ticket
  // asks which ticket's row a thought is; 133 grants it to the roles holding
  // the group already. Since 142 (SMD-3671), priority_findings: the review's
  // scan writes, moots and prunes findings and an operator's decision updates one;
  // 142 grants it to the roles holding the group already. Soft: a role without the group is refused the
  // priority calls, naming the table, and nothing else.
  priority: Object.freeze([
    Object.freeze({ table: "priority_assertions", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "116" }),
    Object.freeze({ table: "priority_current",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "116" }),
    Object.freeze({ table: "priority_sources",    privileges: Object.freeze(["SELECT"]), since: "116" }),
    Object.freeze({ table: "priority_weight_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "132" }),
    // The priority review's findings (142, SMD-3671): the scan writes and moots them, an operator's decision updates one.
    Object.freeze({ table: "priority_findings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "142" }),
    Object.freeze({ table: "ob1_entities",        privileges: Object.freeze(["SELECT"]), since: "016" }),
    Object.freeze({ table: "open_items",          privileges: Object.freeze(["SELECT"]), since: "117" }),
    Object.freeze({ table: "open_item_events",    privileges: Object.freeze(["SELECT"]), since: "117" }),
    Object.freeze({ table: "thought_sources",     privileges: Object.freeze(["SELECT"]), since: "053" }),
  ]),
  // Open items (117, SMD-3665): a to-do, a commitment or a plugin's task, its
  // status and its history. Written only through open_item, update_item,
  // set_item_status, propose_item_close and decide_item_close (SECURITY
  // INVOKER, PUBLIC's EXECUTE), read through open_item_history. No UPDATE or
  // DELETE on the events: a trigger refuses them. The projection is replaced,
  // and a rebuild removes a row no event made. A proposal is updated only to
  // be decided, once. A thought's existence and capturer are the capture
  // group's. Soft: a role without the group is refused the item calls,
  // naming the table, and nothing else.
  items: Object.freeze([
    Object.freeze({ table: "open_item_events",          privileges: Object.freeze(["SELECT", "INSERT"]), since: "117" }),
    Object.freeze({ table: "open_items",                privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "117" }),
    Object.freeze({ table: "open_item_close_proposals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "117" }),
  ]),
  // Deliverables (134, SMD-1715): a unit of agent output tied to a spec, with a
  // checkpoint and a status. Written only through record_deliverable and
  // verify_deliverable (SECURITY INVOKER, PUBLIC's EXECUTE), read through
  // deliverable_history. No UPDATE or DELETE on the events: a trigger refuses
  // them. The `deliverable` facet is their projection, written and replaced,
  // so INSERT on thought_facets, which only the structure group grants
  // otherwise; Postgres grants it per table, so a role holding this group
  // writes any facet kind, as one holding structure does. A thought's
  // existence, its KEY SHARE locks and its author (thought_audit) are the
  // capture group's SELECT and UPDATE. Soft: a role without the group is
  // refused the deliverable calls, naming the table, and nothing else.
  deliverables: Object.freeze([
    Object.freeze({ table: "deliverable_events", privileges: Object.freeze(["SELECT", "INSERT"]), since: "134" }),
    // The trigger draws each event's seq under the deliverable's lock, by nextval, which an identity's implicit draw
    // does not need (review pass 2).
    Object.freeze({ sequence: "deliverable_events_seq_seq", privileges: Object.freeze(["USAGE"]), since: "134" }),
    Object.freeze({ table: "thought_facets",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "042" }),
    // 153 (SMD-3887) carries SELECT on the subject-key repository to every role reading or writing thought_facets, this
    // group's among them, so a role provisioned from this list holds what one carried at the upgrade does (review pass 2).
    // Its INSERT and UPDATE are the structure group's alone: a deliverables writer never sets the repository.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]), since: "153" }),
  ]),
  // Support records (173, SMD-3896): what a derived thought rests on, how each
  // source bears on it and which sets of them suffice. Written through
  // record_support, read through support_of, support_dependents and the
  // thought_support_entries view (SECURITY INVOKER, PUBLIC's EXECUTE). The
  // record is a `support` facet, closed, written and named when a new one
  // replaces it: SELECT, INSERT and UPDATE on thought_facets, the INSERT only
  // the structure and deliverables groups grant otherwise (Postgres grants it
  // per table, so a role holding this group writes any facet kind, as one
  // holding either of those does). The read's states: SELECT on
  // ob1_superseded_by and thought_forgotten, which the capture group holds too,
  // listed so the group stands beside capture or not. A view needs its own
  // SELECT. A thought's existence and its KEY SHARE locks are the capture
  // group's. The server calls these since SMD-3896 PR 2 (the `support`
  // argument, thought_support and thought_dependents), and preflight's
  // `support` row checks the group. Soft: a role holding capture without it
  // (and neither structure nor deliverables, whose INSERT covers the record's
  // write) fails update_thought's support alone, naming the table; a capture's
  // or an edit's record is not written, the thought standing (its reply's
  // support UNAVAILABLE); nothing else fails, the two reads answering, as
  // capture holds every table they read. The db/ writers of SMD-3896 PR 3:
  // board-sync's and the importer's roles hold structure, so they need it not;
  // bio-profile's role does, unless it holds structure or deliverables.
  support: Object.freeze([
    Object.freeze({ table: "thought_facets",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "042" }),
    // 153 (SMD-3887) carries SELECT on the subject-key repository to every role reading or writing thought_facets.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]), since: "153" }),
    Object.freeze({ table: "ob1_superseded_by", privileges: Object.freeze(["SELECT"]), since: "068" }),
    Object.freeze({ table: "thought_forgotten", privileges: Object.freeze(["SELECT"]), since: "139" }),
    Object.freeze({ view: "thought_support_entries", privileges: Object.freeze(["SELECT"]), since: "173" }),
  ]),
  // The community schemas under schemas/ (SMD-1796), applied by hand beside the
  // migrations. Upstream's files granted these to Supabase's `service_role`
  // (and enabled RLS with a policy for it) — a role that does not exist on plain
  // Postgres, so the first GRANT stopped each file there. Those statements are
  // gone from the files; this group is what replaces them, so the one grant
  // path knows the community tables too. `since` names the file, not a
  // migration. The privileges are the ones upstream gave its service role
  // (GRANT ALL read as the four DML verbs; append-only tables keep SELECT,
  // INSERT), plus the two things Supabase's default privileges hid: a
  // BIGSERIAL column needs USAGE on its sequence (an identity column does not —
  // test-schema [40] measures both), and a function REVOKEd FROM PUBLIC needs
  // an EXECUTE. Functions upstream left executable by PUBLIC are not listed:
  // EXECUTE is PUBLIC's by default. thought-work-claims adds nothing a grant
  // could cover (015 already created what it creates); thought-audit's table is
  // 008's, listed here for the SELECT upstream gave beside `capture`'s INSERT.
  // Presence is per object, not per file: the two rows whose tables a
  // migration also creates (thought_audit, thought_entities) are therefore
  // issued on every migrated brain, community schema applied or not — so the
  // audit row adds only the SELECT upstream gave (the operator reading its own
  // audit log; nothing under schemas/ reads the table — the first review pass
  // caught the claim that author-session-id's readers do: they read `thoughts`),
  // and the mention row is kept to exactly what `extraction` already grants, so
  // the merge widens nothing. A `view` row is a SELECT on a view: GRANT and
  // to_regclass take a view as a table, but DROP TABLE does not, so it is its
  // own kind and grantedTables() leaves it out (test-support's drop list).
  community: Object.freeze([
    // schemas/thought-audit (008's table, and author-session-id.sql's view over `thoughts` — a view needs its own SELECT)
    Object.freeze({ table: "thought_audit", privileges: Object.freeze(["SELECT", "INSERT"]), since: "schemas/thought-audit" }),
    Object.freeze({ view: "thought_provenance", privileges: Object.freeze(["SELECT"]), since: "schemas/thought-audit" }),
    // schemas/per-agent-identity (the SECURITY DEFINER lookup is REVOKEd FROM PUBLIC)
    Object.freeze({ table: "openbrain_agents",  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/per-agent-identity" }),
    Object.freeze({ table: "agent_memory_keys", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/per-agent-identity" }),
    Object.freeze({ function: "lookup_agent_memory_key(text)", privileges: Object.freeze(["EXECUTE"]), since: "schemas/per-agent-identity" }),
    // schemas/entity-extraction (upstream's `entities`/`edges`, not 016's ob1_* tables; three bigserial ids;
    // `thought_entities` is the one name the two share — on a migrated brain the file's IF NOT EXISTS
    // leaves 016's table, so this row is `extraction`'s privileges exactly — a row issued on every
    // migrated brain must not widen what 016's own group grants; since SMD-2216 gave `extraction` UPDATE,
    // that is also upstream's GRANT ALL)
    Object.freeze({ table: "entities",                privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "edges",                   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "thought_entities",        privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "entity_extraction_queue", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "consolidation_log",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "entities_id_seq",          privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "edges_id_seq",             privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "consolidation_log_id_seq", privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    // schemas/typed-reasoning-edges (bigserial id; the upsert RPC is REVOKEd FROM PUBLIC)
    Object.freeze({ table: "thought_edges", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/typed-reasoning-edges" }),
    Object.freeze({ sequence: "thought_edges_id_seq", privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/typed-reasoning-edges" }),
    Object.freeze({ function: "thought_edges_upsert(uuid, uuid, text, numeric, integer, text, timestamptz, timestamptz, jsonb)", privileges: Object.freeze(["EXECUTE"]), since: "schemas/typed-reasoning-edges" }),
    // schemas/crm-person-tiers
    Object.freeze({ table: "crm_persons",         privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/crm-person-tiers" }),
    Object.freeze({ table: "crm_person_mentions", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/crm-person-tiers" }),
    // schemas/readwise-books (upstream granted the table nothing — its integration wrote it through Supabase's default privileges)
    Object.freeze({ table: "readwise_books", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/readwise-books" }),
    // schemas/provenance-chains and its two merges retired with their recipe: migration 025 owns derivation (SMD-2142).
  ]),
  // The recipe SQL files a brain applies as a schema — five files creating
  // tables or views, applied by hand as each README says (SMD-1810; the list
  // is test-support's CONTRIB_SCHEMA_FILES). Upstream granted most of these
  // TO service_role (lint-sweep's views nothing) and ENABLEd RLS on most with
  // policies on auth.uid(); all cut. No function is REVOKEd FROM PUBLIC (none
  // is SECURITY DEFINER, and there is no PostgREST here to expose one), so
  // EXECUTE stays PUBLIC's and no function row is needed. ob-graph,
  // repo-learning-coach and work-operating-model-activation retired (SMD-2920,
  // SMD-2923); adaptive-capture-classification's four tables went with its
  // move to the adaptive-capture plugin, whose tables are its own (SMD-3320).
  // Every id is a uuid or text: no sequence rows. The privileges are
  // upstream's own for its roles.
  recipes: Object.freeze([
    // recipes/brain-health-monitoring/ops-views.sql (seven views; the last two exist only where schemas/entity-extraction is applied, and are skipped until then; the ingestion summary retired with schemas/smart-ingest, SMD-2690)
    Object.freeze({ view: "ops_source_volume_24h",       privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_recent_thoughts",         privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_enrichment_gaps",         privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_type_distribution",       privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_sensitivity_distribution", privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_stalled_entity_queue",    privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_graph_coverage",          privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    // recipes/chatgpt-conversation-import (user_id a plain nullable uuid now; upstream's referenced auth.users)
    Object.freeze({ table: "chatgpt_conversations", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/chatgpt-conversation-import" }),
    // recipes/life-engine
    Object.freeze({ table: "life_engine_habits",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_habit_log", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_checkins",  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_briefings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_evolution", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_state",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    // recipes/lint-sweep/views.sql (seven read-only views over thoughts; the last two are guarded — on content_fingerprint and thought_entities, both the migrations' — so all seven exist on a migrated brain)
    Object.freeze({ view: "lint_orphans_by_tag",           privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_over_tagged",              privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_empty_content",            privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_very_long",                privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_low_signal",               privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_exact_duplicates",         privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_high_importance_isolated", privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    // recipes/world-model-diagnostic-activation/schema-v2-draft.sql (a draft its README's V1 does not apply; listed so applying it is one --grant away)
    Object.freeze({ table: "world_model_assessments",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/world-model-diagnostic-activation" }),
    Object.freeze({ table: "world_model_boundary_flows", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/world-model-diagnostic-activation" }),
  ]),
});

/** The advisory lock (`pg_advisory_xact_lock(hashtext(GRANT_LOCK))`) every `migrate.ts --grant` and `db/login-role.ts` take, so two at once in one database queue rather than deadlock or collide on "tuple concurrently updated" over the same catalog rows (SMD-2289). */
export const GRANT_LOCK = "ob1:grants";
/**
 * The session advisory lock (`pg_try_advisory_lock(hashtext(MIGRATE_LOCK))`) a
 * `migrate.ts` run takes before it writes anything — a pending file, a plugin's
 * file, role, schema, ledger or hand-back, 096's re-run, or `--reapply` — and
 * holds until it returns; never for `--dry-run`, `--grant` or a run with nothing
 * to write. A second run meanwhile is refused by name, where before it raced the
 * first on the ledger's rows and the catalog's; the sleep scheduler reads it
 * to stop its passes (SMD-3379 PR 1c-1). A signal, not a barrier: migrate
 * waits for nothing else to stop.
 */
export const MIGRATE_LOCK = "ob1:migrate";
/**
 * Who holds MIGRATE_LOCK in this database, read without taking it (a probe
 * that took it would refuse a run arriving meanwhile): `pid` and
 * `backend_start`, none when it is free. `$1` is MIGRATE_LOCK. A bigint key is
 * pg_locks' `classid` (its high 32 bits, so 4294967295 where hashtext's int4
 * is negative and sign-extends) and `objid` (its low 32), with `objsubid` 1.
 */
export const MIGRATE_LOCK_HOLDER_SQL = `
  SELECT l.pid, a.backend_start
    FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid,
         (SELECT hashtext($1)::bigint AS k) key
   WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
     AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND l.classid = ((key.k >> 32) & 4294967295)::oid AND l.objid = (key.k & 4294967295)::oid`;
/**
 * The exit status the sleep scheduler ends with when it sees a migration —
 * MIGRATE_LOCK held at two polls, or the ledger moved since its start —
 * and db/supervise.ts runs it again at once, no wait and no try counted:
 * the next process waits the migration out and takes its start's reads again
 * on the schema it left (SMD-3379 PR 1c-1). EX_TEMPFAIL, sysexits.h's "try
 * again".
 */
export const MIGRATION_EXIT = 75;
/** The order groups are issued and documented in; a plain `migrate.ts --grant <role>` issues them all. */
export const ROLE_GRANT_GROUPS = Object.freeze(["capture", "server", "worker", "extraction", "structure", "querylog", "jobs", "pages", "claims", "closedclaims", "priority", "items", "deliverables", "support", "community", "recipes"]);
/**
 * Groups a release removed, each with why: `migrate.ts --groups` refuses one by
 * name rather than as an unknown word. `sleep` was the sleep scheduler's read
 * of query_log (SMD-2678), retired in 2.0.0 with the search's wake (SMD-3315).
 * `extensions` granted the tables of the learning path's extension schemas,
 * retired in 2.0.0 when the six became plugins (SMD-2311).
 */
export const RETIRED_GRANT_GROUPS = Object.freeze({
  sleep: "retired in 2.0.0: a search no longer wakes the sleep scheduler, which reads no query_log (SMD-3315)",
  extensions: "retired in 2.0.0: the six extensions are plugins, each with its tables in its own schema under its own role, which --grant never touches (SMD-2311)",
});

/**
 * The (table, privilege) pairs the core capture/edit/search path needs
 * unconditionally — preflight's `write privileges` refusal set. Flattened from
 * ROLE_GRANTS.capture so the check and the docs cannot disagree.
 */
export const CAPTURE_WRITES = Object.freeze(
  ROLE_GRANTS.capture.flatMap((g) =>
    g.privileges.map((p) => Object.freeze({ table: g.table, privilege: p, since: g.since }))),
);

/**
 * The (table, privilege) pairs 016's entity-extraction enqueue trigger adds to
 * the capture path — but only while `ob1_config.entity_extraction_key` is set.
 * That trigger fires `AFTER INSERT OR UPDATE OF content ON thoughts`, runs as the
 * calling role (SECURITY INVOKER), and upserts a `thought_work_claims` row
 * (`INSERT … ON CONFLICT DO UPDATE`, which reads the conflict and sets seven
 * columns) — so once extraction is enabled, every capture and content-edit
 * needs SELECT, INSERT and UPDATE there, even for a role that never runs a
 * worker (SMD-3306 PR 5, review pass 2: INSERT and UPDATE alone were
 * refused). 113's subject-pool trigger (SMD-3306) adds the same pairs while
 * `ob1_config.subject_pool_key` names a pool. Preflight folds these into the
 * `write privileges` check exactly while either key is set; a brain that sets
 * neither never needs them. `thought_work_claims` is 015's; the requirement is
 * 016's trigger and 113's.
 */
export const EXTRACTION_TRIGGER_WRITES = Object.freeze([
  Object.freeze({ table: "thought_work_claims", privilege: "SELECT", since: "016" }),
  Object.freeze({ table: "thought_work_claims", privilege: "INSERT", since: "016" }),
  Object.freeze({ table: "thought_work_claims", privilege: "UPDATE", since: "016" }),
]);

/**
 * The opt-in query log (migration 034, SMD-1295) — the one spelling the server,
 * preflight and the tests share. `flag`/`on` is the env switch and its "on"
 * value (Daemonic Brain's on/off idiom); `table` and `prune` are the objects 034
 * creates; `tools` lists the handlers that write each kind of row; `retentionEnv`
 * and `retentionDaysDefault` are prune_query_log's window. Off by default:
 * absent or any value other than `on` leaves the server writing nothing.
 */
export const QUERY_LOG = Object.freeze({
  flag: "OB1_QUERY_LOG",
  on: "on",
  table: "query_log",
  prune: "prune_query_log",
  retentionEnv: "OB1_QUERY_LOG_RETENTION_DAYS",
  retentionDaysDefault: 30,
  // The tools whose calls produce each kind of row, for the doc/tests to read.
  searchTools: Object.freeze(["search", "search_thoughts"]),
  actionTools: Object.freeze(["fetch", "update_thought", "delete_thought"]),
});

/** True when a server env selects the query log on (Daemonic Brain's "on" idiom). */
export function queryLogEnabled(env) {
  return (env?.[QUERY_LOG.flag] ?? "").toString().trim().toLowerCase() === QUERY_LOG.on;
}

/** prune_query_log's retention window in days, from the env or the default. */
export function queryLogRetentionDays(env) {
  const raw = env?.[QUERY_LOG.retentionEnv];
  if (raw === undefined || raw === null || `${raw}`.trim() === "") return QUERY_LOG.retentionDaysDefault;
  const n = Number.parseInt(`${raw}`.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : QUERY_LOG.retentionDaysDefault;
}

/**
 * A ROLE_GRANTS row's object: the one of `table`, `view`, `sequence` or
 * `function` it names, with its kind. A function is named with its argument
 * types, as GRANT and to_regprocedure take it (SMD-1796).
 */
export function grantObjectOf(row) {
  if (row.table) return { kind: "table", name: row.table };
  if (row.view) return { kind: "view", name: row.view };
  if (row.sequence) return { kind: "sequence", name: row.sequence };
  if (row.function) return { kind: "function", name: row.function };
  throw new Error(`ROLE_GRANTS row names no table, view, sequence or function: ${JSON.stringify(row)}`);
}
/** Every object named across the given groups (default: all), in group/list order, de-duplicated by name: [{ kind, name }]. */
export function grantedObjects(groups = ROLE_GRANT_GROUPS) {
  const seen = new Set();
  const out = [];
  for (const g of groups) for (const row of ROLE_GRANTS[g] ?? []) { const o = grantObjectOf(row); if (!seen.has(o.name)) { seen.add(o.name); out.push(o); } }
  return out;
}
/**
 * Every ROLE_GRANTS row, in group/list order, NOT de-duplicated:
 * `{ group, kind, name, privileges }`. Where grantedObjects() merges by name to
 * answer "is this object documented at all", this keeps an object's rows apart,
 * because db/README.md documents privileges per group and an object can appear
 * in more than one with a different set (`ob1_config`: SELECT in `server`,
 * SELECT/INSERT/UPDATE in `worker`; `thought_audit`: INSERT in `capture`, SELECT in
 * `server`, SELECT and INSERT in `community`). check-consistency's privilege comparison reads it
 * (SMD-1471).
 */
export function grantRows(groups = ROLE_GRANT_GROUPS) {
  const out = [];
  for (const g of groups) for (const row of ROLE_GRANTS[g] ?? []) {
    const o = grantObjectOf(row);
    out.push({ group: g, kind: o.kind, name: o.name, privileges: [...row.privileges] });
  }
  return out;
}
/** Every table named across the given groups (default: all), in group/list order, de-duplicated. */
export function grantedTables(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "table").map((o) => o.name);
}
/** Every view named across the given groups (default: all), in order, de-duplicated. */
export function grantedViews(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "view").map((o) => o.name);
}
/** Every sequence named across the given groups (default: all), in order, de-duplicated. */
export function grantedSequences(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "sequence").map((o) => o.name);
}
/** Every function (with argument types) named across the given groups (default: all), in order, de-duplicated. */
export function grantedFunctions(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "function").map((o) => o.name);
}
/**
 * One statement telling which of `objects` (grantedObjects()' shape) exist in
 * `public`, as rows { kind, name, present } in the order given — tables and
 * sequences through to_regclass, functions through to_regprocedure (which takes
 * the argument types as the row spells them). The same text runs under Bun's
 * SQL (`migrate.ts --grant`) and test-schema [40]'s brain, so the two cannot
 * disagree on what "present" means. Names are config's own literals, quoted as
 * SQL strings all the same.
 */
export function grantPresenceSql(objects) {
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  if (objects.length === 0) return `SELECT NULL::text AS kind, NULL::text AS name, false AS present WHERE false`;
  const values = objects.map((o, i) => `(${i}, ${lit(o.kind)}, ${lit(o.name)})`).join(", ");
  return `SELECT kind, name,
       CASE WHEN kind = 'function' THEN to_regprocedure('public.' || name) IS NOT NULL
            ELSE to_regclass('public.' || name) IS NOT NULL END AS present
  FROM (VALUES ${values}) AS v(ord, kind, name) ORDER BY ord`;
}
/**
 * GRANT statements giving `role` exactly the privileges the given groups need
 * (default: ROLE_GRANT_GROUPS, what a plain `migrate.ts --grant` issues).
 * Pass `present` (a
 * Set of object names that exist — tables, views, sequences and functions alike, the
 * names as the rows spell them) to skip what a partially-migrated database or an
 * unapplied community schema lacks; omit it to emit everything. The role is
 * quoted; the schema USAGE grant is the caller's to add (a schema, not a
 * table). One GRANT per object, its privileges combined, in group/list order.
 */
export function grantStatements(role, { groups = ROLE_GRANT_GROUPS, present = null } = {}) {
  const ident = quoteIdent(role);
  const out = [];
  for (const { kind, name, privileges } of mergedGrants(groups, present)) {
    const privs = privileges.join(", ");
    // A view is granted as a table is (GRANT takes either without a keyword); a
    // sequence's name is a plain identifier; a function's carries its argument
    // list, which GRANT ... ON FUNCTION takes as written.
    out.push(kind === "table" || kind === "view" ? `GRANT ${privs} ON ${name} TO ${ident};` : `GRANT ${privs} ON ${kind.toUpperCase()} ${name} TO ${ident};`);
  }
  return out;
}
/**
 * The groups' rows merged per object — [{ kind, name, privileges }] in
 * group/list order, privileges in a stable order. An object can appear in
 * more than one group with different privileges (ob1_config: SELECT in
 * `server`, SELECT/INSERT/UPDATE in `worker`; thought_audit: INSERT in `capture`,
 * SELECT and INSERT in `community`), so the role gets one GRANT combining
 * them. `present` (object names) drops what a database lacks. Shared by
 * grantStatements and grantVerifySql so what is granted and what is checked
 * are one list (SMD-1796, third review pass).
 */
export function mergedGrants(groups = ROLE_GRANT_GROUPS, present = null) {
  const ORDER = ["USAGE", "SELECT", "INSERT", "UPDATE", "DELETE", "EXECUTE"];
  const byName = new Map();
  for (const g of groups) {
    for (const row of ROLE_GRANTS[g] ?? []) {
      const o = grantObjectOf(row);
      if (present && !present.has(o.name)) continue;
      const entry = byName.get(o.name) ?? { kind: o.kind, set: new Set() };
      for (const p of row.privileges) entry.set.add(p);
      byName.set(o.name, entry);
    }
  }
  return [...byName].map(([name, { kind, set }]) => ({ kind, name, privileges: ORDER.filter((p) => set.has(p)) }));
}
/**
 * One statement asking whether `role` now holds every privilege in `merged`
 * (mergedGrants()' shape), plus USAGE on schema public: rows { kind, name,
 * privilege, held } in order. Why it exists: a GRANT issued by a role that
 * holds the privilege itself but not WITH GRANT OPTION — the server's own
 * role, say, set up by an earlier --grant and now used to grant a worker —
 * does not fail; Postgres answers `WARNING: no privileges were granted` and
 * the statement succeeds having done nothing, a notice the driver does not
 * surface. Only a grantor with no privilege at all gets 42501. So `--grant`
 * runs this after its GRANTs, in the same transaction, and rolls back naming
 * what was not granted (SMD-1796, third review pass — measured in PGlite: a
 * role with SELECT alone "grants" INSERT to another and has_table_privilege
 * says false). has_table_privilege takes a view as a table; a function is
 * named with its argument types, as the row spells them.
 */
export function grantVerifySql(role, merged) {
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const rows = [{ kind: "schema", name: "public", privilege: "USAGE" }];
  for (const { kind, name, privileges } of merged) for (const privilege of privileges) rows.push({ kind, name, privilege });
  const values = rows.map((r, i) => `(${i}, ${lit(r.kind)}, ${lit(r.name)}, ${lit(r.privilege)})`).join(", ");
  return `SELECT kind, name, privilege,
       CASE kind
         WHEN 'schema'   THEN has_schema_privilege(${lit(role)}, name, privilege)
         WHEN 'sequence' THEN has_sequence_privilege(${lit(role)}, 'public.' || name, privilege)
         WHEN 'function' THEN has_function_privilege(${lit(role)}, 'public.' || name, privilege)
         ELSE                 has_table_privilege(${lit(role)}, 'public.' || name, privilege)
       END AS held
  FROM (VALUES ${values}) AS v(ord, kind, name, privilege) ORDER BY ord`;
}
