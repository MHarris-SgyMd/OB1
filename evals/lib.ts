/**
 * lib.ts — the embedding call every harness was reimplementing, and drifting on.
 *
 * Four harnesses had their own `embed`, and by the time anyone looked they were
 * sending three DIFFERENT query instructions:
 *
 *   eval-real.ts      "Given a search query, retrieve the issue that matches it"
 *   eval-retrieval.ts "Given a search query, retrieve the note that answers it"
 *   eval-longctx.ts   "Given a question, retrieve the note that answers it"
 *
 * None of which was what the server sends. That is not cosmetic — the same model
 * scores 0.938 prompted and 0.860 bare on the retrieval corpus, so the instruction
 * text is a bigger lever than most of the models being compared. Numbers produced
 * under three different prompts were never comparable to each other, and none of
 * them measured production.
 *
 * The templates now come from `db/config.mjs`, the table the SERVER uses, so a
 * benchmark cannot flatter a model the server prompts differently.
 */

import { applyEmbeddingPrompt } from "../db/config.mjs";
import { loadEnv } from "./env.ts";

/**
 * Fill in credentials from a gitignored .env before reading any of them, so a
 * hosted-provider run needs no key typed into the shell. A variable already in
 * the environment wins; see env.ts.
 *
 * Called here rather than in each eval script because every one of them imports
 * this module, and a second place to configure the same key is how the two
 * disagree later — the defect Daemonic Brain keeps finding.
 */
loadEnv();

// The eval names first, then the server's own (OB1_LLM_BASE_URL / OB1_LLM_API_KEY,
// the names deploy/.env documents), so a harness that also makes chat calls
// through server-portable/embed.ts's resolver reaches one host with one key
// whichever set the operator configured.
export const EVAL_BASE =
  process.env.OB1_EVAL_BASE ?? process.env.OLLAMA_BASE ?? process.env.OB1_LLM_BASE_URL ?? "http://127.0.0.1:11434/v1";

const KEY = process.env.OB1_EVAL_KEY ?? process.env.OB1_LLM_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "";
export const EVAL_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}),
};

export type Spec = {
  /** Model name as the provider knows it, suffixes stripped. */
  name: string;
  /** Requested output width, for Matryoshka truncation. */
  dims?: number;
  /** `auto` uses the server's table; `bare` sends nothing; `gemma` is a one-off. */
  mode: "auto" | "bare" | "gemma";
};

/**
 * `model[!bare|!gemma][@dims]`.
 *
 * `!bare` forces prompting off, which is how the cost of omitting it was measured.
 * `!gemma` applies EmbeddingGemma's documented format, which is deliberately NOT
 * in the server's table — it is worth +0.002, so the server does not send it, and
 * the flag exists only so that fact stays reproducible.
 * `!instruct` is accepted and ignored: prompting is now the default for any model
 * the server prompts, so the flag is redundant rather than wrong.
 */
export function parseSpec(model: string): Spec {
  const [head, dimsRaw] = model.split("@");
  const mode: Spec["mode"] = head.endsWith("!bare")
    ? "bare"
    : head.endsWith("!gemma")
      ? "gemma"
      : "auto";
  return {
    name: head.replace(/!(instruct|gemma|bare)$/, ""),
    dims: dimsRaw ? Number(dimsRaw) : undefined,
    mode,
  };
}

/** Apply whichever prompt the spec calls for. Documents and queries differ. */
export function applyPrompt(spec: Spec, input: string, isQuery: boolean): string {
  if (spec.mode === "bare") return input;
  if (spec.mode === "gemma") {
    return isQuery ? `task: search result | query: ${input}` : `title: none | text: ${input}`;
  }
  return applyEmbeddingPrompt(spec.name, input, isQuery);
}

/** One embedding. `isQuery` selects the query template over the document one. */
export async function embed(model: string, input: string, isQuery = false): Promise<number[]> {
  const spec = parseSpec(model);
  const r = await fetch(`${EVAL_BASE}/embeddings`, {
    method: "POST",
    headers: EVAL_HEADERS,
    body: JSON.stringify({
      model: spec.name,
      input: applyPrompt(spec, input, isQuery),
      ...(spec.dims ? { dimensions: spec.dims } : {}),
    }),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 100)}`);
  return ((await r.json()) as { data: [{ embedding: number[] }] }).data[0].embedding;
}

/**
 * Cosine similarity. Written out rather than normalised-then-dotted because the
 * harnesses compare raw provider output, and not every provider returns unit
 * vectors — Ollama does not normalise after Matryoshka truncation.
 */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * The median, the two middles averaged for an even count. Here beside cosine
 * because the harnesses keep re-writing it (eval-graphrag.ts has one that takes
 * the upper middle); a rate reported from a sample should use one definition.
 */
export function median(xs: readonly number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** An item of the Linear corpus build-linear-corpus.ts writes: its id, title, text and labels, and no comments (SMD-5391). */
export type CorpusItem = { id: string; title: string; text: string; labels: string[] };

/** A LongMemEval turn, as longmemeval_s.json holds it (SMD-5391). */
export type LmeTurn = { role: string; content: string };
/**
 * A LongMemEval question, as longmemeval_s.json holds it: the record each harness that reads the file casts it to,
 * one shape rather than one per harness (SMD-5391). A harness reads the fields it needs.
 */
export type LmeQuestion = {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date: string;
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: LmeTurn[][];
  answer_session_ids: string[];
};

/**
 * fixtures/longdoc-grades.json, as the harnesses that score against it read it: each graded mention's thought and
 * entity, its adjudicated validity, and its type's index. finalize-grades.ts writes it, each grader's call beside (SMD-5391).
 */
export type LongdocGrades = { mentions: { thought: string; entity: string; valid: 0 | 1; type: number }[] };
