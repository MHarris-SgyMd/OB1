/**
 * Lineage recipes (SMD-1731, migration 061): what each producer declares about
 * how it made a derived artifact, written to `derivations` in the transaction
 * that writes the artifact.
 *
 * The database holds the rule — `ob1_record_derivation` refuses a recipe
 * without a boolean `deterministic`, and each producer function (the write
 * functions, record_thought_entities, record_supersession_proposal) records
 * its row beside its rows — and this module holds the SHAPE each producer
 * sends, in one place, so the server's capture, the board sync, the re-embed
 * and the two workers cannot spell a recipe differently:
 *
 *   - chunks: the window split's parameters and the blurb model (013), the
 *     one recipe the row store never saw (docs/event-log-as-truth.md, the
 *     projections table: "no recipe of their own");
 *   - metadata: the tag extractor's model, prompt version and prompt hash —
 *     the fifth producer, which recorded nothing (SMD-1254's subject);
 *   - entities: the extractor's model, prompt version and hash, the windows
 *     sent and what was cut — the `--dump` record's fields, in the table;
 *   - proposal: the judge's model, prompt version and hash, the candidate
 *     parameters the pair was found under;
 *   - subject (111): the rule that read a thought's own subject, or the
 *     judge model's question and the subject it answered;
 *   - a structured pass (`source:<system>`): deterministic, the system.
 *
 * `deterministic` is what rebuild_derived (migration 063, SMD-1732) reads: a
 * recipe that re-runs to the same rows (a split, a vector at a fixed model, a
 * parse of a source's own structure) against one a model answers anew. The
 * vector's own recipe — model and width — is the row trigger's, read from the
 * row, and has no builder here.
 *
 * A prompt is hashed, not copied: `prompt_hash` names the exact text a
 * version number only claims to, so a prompt edited under the same version
 * still reads as a different recipe.
 */
import { createHash } from "node:crypto";
import { CHUNK_CONTEXT_PROMPTS } from "../db/config.mjs";
import { CONSOLIDATE_KEY_PREFIX } from "../db/pass-keys.mjs";
import type { EmbedConfig, EmbeddedCapture } from "./embed.ts";
import { ENTITY_EXTRACTION_PROMPT, ENTITY_PROMPT_VERSION, type Extraction } from "./entities.ts";
import { CONSOLIDATE_PROMPT, CONSOLIDATE_PROMPT_VERSION, CONTENT_LIMIT_CHARS } from "./consolidate.ts";
import { DECIDE_PROMPT, DECIDE_VERSION } from "./consolidate-decide.ts";
import { METADATA_PROMPT, METADATA_PROMPT_VERSION, TAG_KEYS } from "./metadata.ts";
import { SUBJECT_PROMPT_VERSION, SUBJECT_RULE_VERSIONS, subjectPrompt } from "./subject.ts";

/** A recipe as `derivations.recipe` holds it: `deterministic` required, the rest the producer's. */
export type Recipe = { deterministic: boolean } & Record<string, unknown>;

/**
 * The lineage envelope a capture or an edit carries — `p_payload.lineage` on
 * upsert_thought, `p_lineage` on update_thought: the recipes of the windows
 * and the tags the write carries. A key absent is "no such derivation":
 * a capture that made no windows, tags a caller sent.
 */
export type Lineage = { chunks?: Recipe; metadata?: Recipe };

/** `sha256:<hex>` of a prompt's text — the form every recipe's `prompt_hash` takes. */
export function promptHash(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** How chunk.ts counts tokens (no tokeniser, by design — chunk.ts's header): named on the recipe so a rebuild knows what "1200 tokens" measured. */
export const CHUNK_ESTIMATOR = "max(chars/4, words*1.3)";

/**
 * How chunk.ts splits what no natural boundary fits, named on the recipe so a
 * window set cut under one rule can be told from one cut under another. Until
 * SMD-1974 a run with no whitespace was one window however long; since, it is
 * cut by characters at the estimate's ratio, and a piece closes before the word
 * that would pass the size. A recipe without the key was written before.
 */
export const CHUNK_SPLIT = "paragraphs, sentences, words, then characters for a run over the size";

/**
 * The window set's recipe: the split's parameters as the embedder resolved
 * them, the model the windows were embedded at, and — when 013's blurbs ran —
 * the blurb model and its prompt's hash. Deterministic while no window
 * carries a blurb: the split is arithmetic, a blurb is a model's answer.
 * `undefined` when the capture made no windows (no artifact, no row).
 */
export function chunkRecipe(cfg: Pick<EmbedConfig, "chunkTokens" | "chunkOverlap" | "chunkThreshold" | "chunkTokensFrom" | "chunkContext" | "metadataModel">, embedded: Pick<EmbeddedCapture, "model" | "chunks">): Recipe | undefined {
  if (!embedded.chunks.length) return undefined;
  const blurbs = embedded.chunks.filter((c) => typeof c.context === "string" && c.context.length > 0).length;
  return {
    deterministic: blurbs === 0,
    model: embedded.model,
    params: { tokens: cfg.chunkTokens, overlap: cfg.chunkOverlap, threshold: cfg.chunkThreshold, tokens_from: cfg.chunkTokensFrom, estimator: CHUNK_ESTIMATOR, split: CHUNK_SPLIT },
    ...(cfg.chunkContext ? { blurb_model: cfg.metadataModel, prompt_hash: promptHash(CHUNK_CONTEXT_PROMPTS.chunk), blurbs } : {}),
  };
}

/**
 * The tags' recipe when the extractor produced them: its model, the prompt's
 * version and hash, the temperature. `undefined` when it did not — the
 * extraction failed or was refused (`metadata_extraction_failed` on the tags)
 * or the answer carries none of the extractor's keys — since a row for tags
 * no model wrote would be a lie.
 */
export function metadataRecipe(cfg: Pick<EmbedConfig, "metadataModel" | "metadataTemperature">, tags: Record<string, unknown> | undefined): Recipe | undefined {
  // The marker's VALUE, not its presence: tagsOverExisting writes
  // `metadata_extraction_failed: null` onto a successful answer to clear an
  // earlier marker, and a presence test read that as a failure — the board
  // sync's ticket-edit path recorded no tags' lineage at all (cold read,
  // second review pass). A string marker (a reason) is a failure still.
  if (!tags || tags.metadata_extraction_failed != null) return undefined;
  if (!TAG_KEYS.some((k) => k in tags)) return undefined;
  return { deterministic: false, model: cfg.metadataModel, prompt_version: METADATA_PROMPT_VERSION, prompt_hash: promptHash(METADATA_PROMPT), temperature: cfg.metadataTemperature };
}

/**
 * The envelope for a capture or an edit that embedded and tagged: the windows'
 * recipe when there are windows, the tags' when the extractor wrote them.
 * `undefined` when neither — the caller sends no envelope at all.
 */
export function captureLineage(cfg: EmbedConfig, embedded: Pick<EmbeddedCapture, "model" | "chunks"> | undefined, tags: Record<string, unknown> | undefined): Lineage | undefined {
  const chunks = embedded ? chunkRecipe(cfg, embedded) : undefined;
  const metadata = metadataRecipe(cfg, tags);
  if (!chunks && !metadata) return undefined;
  return { ...(chunks ? { chunks } : {}), ...(metadata ? { metadata } : {}) };
}

/**
 * The extraction's recipe: the model, the prompt's version and hash, how many
 * windows were sent and — for a bounded thought — what was cut (SMD-2240),
 * whether a runaway was retried, aborted or escalated to a larger model
 * (SMD-2000). The per-window answers stay in
 * the worker's `--dump`; their count rides here.
 */
export function entityRecipe(cfg: Pick<EmbedConfig, "metadataModel">, extraction: Pick<Extraction, "windows" | "coverage" | "retried" | "escalated" | "abortedMs" | "parts">): Recipe {
  return {
    deterministic: false,
    // The model the pass ran under; `escalated` names the one that actually
    // answered when a runaway was remade on OB1_EXTRACT_ESCALATE_MODEL
    // (SMD-2000) — entities.ts's own derivation record, carried here (cold
    // read, first review pass: the row named the model that was abandoned).
    model: cfg.metadataModel,
    ...(extraction.escalated ? { escalated: extraction.escalated } : {}),
    prompt_version: ENTITY_PROMPT_VERSION,
    prompt_hash: promptHash(ENTITY_EXTRACTION_PROMPT),
    windows: extraction.windows,
    ...(extraction.coverage ? { coverage: extraction.coverage } : {}),
    ...(extraction.retried ? { retried: true } : {}),
    ...(extraction.abortedMs !== undefined ? { aborted_ms: extraction.abortedMs } : {}),
    ...(extraction.parts ? { parts: extraction.parts.length } : {}),
  };
}

/**
 * A thought's own subject's recipe (111, SMD-3306): a rule's, deterministic,
 * naming the rule and its version, and for the header rule the capture hook's
 * word it read (`tickets_from`, SMD-3306 PR 7a-3b-2); or the judge model's,
 * naming the model, the question's version and hash, the temperature, the
 * reasoning it was asked with (subject.ts's subjectReasoning: on, off or an
 * effort) and the subjects it answered, which the keys were read from
 * (subject.ts's askOwnSubject and subjectKey, its guard reading the thought's
 * text at the fingerprint the lineage names), so a changed reading can be
 * checked against what the model said. Since question version 3 (SMD-3306 PR
 * 7a-3b-2) they are `answers`, a list in the model's order, its null and empty
 * ones left out; version 2's one was `answer`. Each subject of a set has its
 * own lineage row, each with the whole recipe; 130 keeps a set by key, so the
 * model's order, most-worked first, is the recipe's alone.
 */
export function subjectRecipe(found: { by: "metadata" | "first_line"; from?: string } | { by: "model"; model: string; temperature: number; reasoning: string; answers: string[] }): Recipe {
  if (found.by !== "model") return { deterministic: true, rule: found.by, rule_version: SUBJECT_RULE_VERSIONS[found.by], ...(found.from ? { tickets_from: found.from } : {}) };
  return { deterministic: false, model: found.model, prompt_version: SUBJECT_PROMPT_VERSION, prompt_hash: promptHash(subjectPrompt()), temperature: found.temperature, reasoning: found.reasoning, answers: found.answers };
}

/** A structured pass's recipe (053): the source's own structure parsed, no model — deterministic. */
export function structuredRecipe(system: string): Recipe {
  return { deterministic: true, system, key: `source:${system}` };
}

/**
 * The proposal's recipe: the judge's model, the prompt's version and hash,
 * and the candidate parameters the pair was found under — the similarity the
 * walk measured, the neighbourhood size and floor, the text bound the judge
 * read within. Since p4 (SMD-1873), what the judge said beside the verdict
 * 029 records — its own verdict word, where the confidence came from, and
 * whether its quote was found — when the caller has a judgement. In decide
 * mode (SMD-3115) `model` is the writer, `decider` the tier's model, and the
 * hash is decide mode's prompt, read with prompt 4's rendering of the pair.
 */
export function proposalRecipe(cfg: Pick<EmbedConfig, "judgeModel"> & Partial<Pick<EmbedConfig, "decider">>, found: { similarity: number; candidates: number; minSimilarity: number }, judged?: Record<string, unknown>): Recipe {
  return {
    deterministic: false,
    model: cfg.judgeModel,
    ...(cfg.decider ? { decider: cfg.decider, decide_version: DECIDE_VERSION } : {}),
    prompt_version: CONSOLIDATE_PROMPT_VERSION,
    prompt_hash: promptHash(cfg.decider ? DECIDE_PROMPT : CONSOLIDATE_PROMPT),
    key_prefix: CONSOLIDATE_KEY_PREFIX,
    similarity: found.similarity,
    candidates: found.candidates,
    min_similarity: found.minSimilarity,
    content_limit_chars: CONTENT_LIMIT_CHARS,
    ...(judged ? { judged } : {}),
  };
}
