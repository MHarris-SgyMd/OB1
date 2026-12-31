/**
 * metadata.ts — the tags a capture gets: one chat call over the thought's text,
 * shared by the server's capture path and the tools that write a thought
 * without going through the server (db/sync-linear.ts, SMD-1954).
 *
 * Extracted from index.ts so a second writer does not carry a second copy of
 * the prompt, the fallback vocabulary and the refusal marker — the value
 * defined twice Daemonic Brain keeps finding. The function is pure over its
 * arguments: the text, whose it is (the egress subject, SMD-1903) and the
 * resolved configuration, so it can be called from a process with no server
 * environment accessor. index.ts passes `embedConfig()`; a worker passes the
 * config it resolved once at start-up, as db/reembed.ts does for the embedder.
 *
 * What it returns is what upsert_thought merges into `metadata`: people,
 * action_items, dates_mentioned, topics, type (coerced to THOUGHT_TYPES —
 * thoughts.ts — with the model's raw answer kept in type_raw), or
 * `metadata_extraction_failed` naming why none were made: alone for an outage
 * or a refusal (metadataUnavailable, metadataRefused), beside placeholder tags
 * for any other failure (SMD-2888).
 */

import { providerCall, providerDown, ProviderError, type EmbedConfig } from "./embed.ts";
import type { EgressSubject } from "./egress.ts";
import { normaliseType } from "./thoughts.ts";
import { gatePeople } from "./entity-gate.ts";
import { isRecord } from "./is-record.ts";
import { answerText, type ChatCompletion } from "./model-answer.ts";

/**
 * What a capture records when the egress gate did not let its text reach the
 * chat endpoint (SMD-1903): the reason under the key the other failures use,
 * and NO topics and NO type — the call never happened, so it produced none,
 * and "observation" or the "uncategorized" placeholder would be a tag set
 * dressed as an extraction. Nothing here but the marker, also because
 * upsert_thought MERGES a write key's re-capture's metadata over the row's
 * (035; a capture-only key's merges nothing since 080, SMD-2539): a
 * placeholder topic would have replaced an existing thought's real tags on
 * every re-capture under a refusing policy (first review pass). The capture
 * path writes this without calling extractMetadata; extractMetadata returns
 * it too should a refusal reach providerCall, so no path fabricates a tag set.
 */
export function metadataRefused(): Record<string, unknown> {
  return { metadata_extraction_failed: "egress_denied" };
}

/**
 * What a capture records when the chat provider did not answer (SMD-2888):
 * providerDown's word under the same key, and — as for a refusal above — no
 * topics and no type. An outage produced no tags, and with one provider for
 * both calls it is the common case of a provider down: a write key's
 * re-capture of a tagged thought during it would otherwise merge placeholder
 * tags over the real ones (SMD-2888 review pass 1). Placeholders stay for a
 * fault that is the request's or the model's (a 4xx, a body that is not JSON,
 * an answer with no content), as before.
 */
export function metadataUnavailable(reason: string): Record<string, unknown> {
  return { metadata_extraction_failed: reason };
}

/** The keys extractMetadata writes — the tag set a capture gets, `type_raw` (the model's uncoerced type) among them. */
export const TAG_KEYS = ["people", "action_items", "dates_mentioned", "topics", "type", "type_raw"] as const;

/** The tag keys whose value is a list: a full answer that leaves one out clears it to [], not null, so a reader's jsonb_array_length or _elements meets a list (SMD-2298 PR 1b review pass 2). */
const LIST_TAG_KEYS: ReadonlySet<string> = new Set(["people", "action_items", "dates_mentioned", "topics"]);

/**
 * The extractor's system prompt, a named constant so its version and hash can
 * ride the tags' lineage row (SMD-1731, migration 061): `prompt_version` is
 * bumped by hand when the prompt's meaning moves, `prompt_hash` names the
 * exact text whatever the version says. Version 1 is the prompt as it stood
 * from the first capture through migration 060.
 */
export const METADATA_PROMPT_VERSION = 1;
export const METADATA_PROMPT = `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`;

/**
 * What an answer writes over an EXISTING row's tags, `held` being the row's
 * metadata. A capture has no previous tags, so the answer alone is right
 * there; an edit has the previous text's people, topics and action items on
 * the row, and a shallow merge would leave them standing as the new text's.
 *
 * A full answer is the text's whole tag set, key by key: its value where it
 * gives one; where it leaves out a key the row holds, the key cleared — a list
 * to [] (LIST_TAG_KEYS: a reader's jsonb_array_length refuses JSON null), the
 * type keys to null — so a person no longer named, a list the model dropped or
 * a `type_raw` from an earlier alias does not stand beside the new text's tags
 * under a tags row recorded at the new text (SMD-4503); a key the row does not
 * hold is not written; and a stale marker nulled, or fresh tags would stand
 * under one. A refusal or a fallback — an answer whose
 * `metadata_extraction_failed` is a reason — nulls every tag key it does not
 * set, or the old tags would stand under a marker that says no extraction
 * happened (the tag set dressed as an extraction the marker exists to
 * prevent). The marker's value is read, not its presence, as metadataRecipe
 * reads it (lineage.ts): a full answer carrying the cleared marker is a full
 * answer still.
 *
 * What it returns is the tags as the row should hold them, not the patch: the
 * caller sends what differs from `held`, reading null and absent as one, so a
 * re-tag that came out the same sends nothing. Both writers that tag a row
 * over its old tags use it: board-sync's edit (db/sync-linear.ts, SMD-1954)
 * for refusals, fallbacks and full answers alike, the re-tag worker
 * (db/retag.ts, SMD-2298) for full answers alone, since it writes nothing for
 * the others.
 */
export function tagsOverExisting(answer: Record<string, unknown>, held: Record<string, unknown>): Record<string, unknown> {
  if (answer.metadata_extraction_failed != null) return { ...Object.fromEntries(TAG_KEYS.filter((k) => !(k in answer)).map((k) => [k, null])), ...answer };
  const cleared = TAG_KEYS.filter((k) => !(k in answer) && k in held).map((k) => [k, LIST_TAG_KEYS.has(k) ? [] : null]);
  return { metadata_extraction_failed: null, ...Object.fromEntries(cleared), ...answer };
}

/**
 * The tags' call. `signal`, a caller's (db/retag.ts's call in hand, SMD-2298 PR 4a-1): aborted, the call is, and its
 * error is thrown, never read as tags — it is no ProviderError, which the catch below reads.
 */
export async function extractMetadata(text: string, subject: EgressSubject, cfg: EmbedConfig, signal?: AbortSignal): Promise<Record<string, unknown>> {
  // The original swallowed every failure into the fallback below: an auth error,
  // a rate limit, or a 500 from OpenRouter all produced a thought tagged
  // "uncategorized" and a success message to the user, with no way to tell a
  // genuinely uncategorisable thought from a broken API key. Capture must still
  // succeed — the content matters more than the tags — but the degradation is
  // now recorded on the thought and surfaced in the confirmation.
  const fallback = (reason: string): Record<string, unknown> => ({
    topics: ["uncategorized"],
    type: "observation",
    metadata_extraction_failed: reason,
  });

  // Through the one provider call embed.ts owns, so this is bounded like the
  // embedding calls and by the same setting: a capture awaits this and the
  // embedding together, so a chat call that never returned held the capture —
  // and discarded the embedding that had finished — for as long as the
  // platform allowed. A timeout is one more recorded way the tags can be
  // missing, told apart from a refused status and from a body that is not JSON.
  let d: ChatCompletion;
  try {
    d = await providerCall(cfg, "/chat/completions", {
      model: cfg.metadataModel,
      response_format: { type: "json_object" },
      // Structured extraction has one right answer, so sampling only adds
      // variance. No temperature was sent before, which meant the provider
      // default — 0.8 on Ollama. Measured over three runs of evals/: at the
      // default, scores ranged 79/84 to 82/84 and the same capture could gain or
      // lose a field between runs; at 0 the result was identical every time and
      // above the sampled mean. Determinism also makes a bad capture
      // reproducible, which matters more than the point of score.
      temperature: cfg.metadataTemperature,
      ...cfg.metadataReasoning,
      messages: [
        { role: "system", content: METADATA_PROMPT },
        { role: "user", content: text },
      ],
    }, subject, signal);
  } catch (e) {
    if (e instanceof ProviderError) {
      console.error(`extractMetadata: ${e.message}`);
      if (e.kind === "egress") return metadataRefused();
      // An outage (the deadline, a 5xx, 408 or 429) records the marker alone
      // (metadataUnavailable); a 4xx or a body that is not JSON keeps the
      // placeholders.
      const down = providerDown(e);
      if (down) return metadataUnavailable(down.reason);
      return fallback(e.kind === "http" ? `provider_${e.status}` : "invalid_response_body");
    }
    // The runtime's own error (a refused connection, an unresolved name) is
    // thrown as before: board-sync fails the item and retries it on its next
    // pass. The capture path catches it itself (core/writes.ts, SMD-2888).
    throw e;
  }

  const content = answerText(d);
  if (typeof content !== "string") {
    console.error("extractMetadata: provider response had no message content");
    return fallback("no_message_content");
  }

  try {
    const parsed = JSON.parse(content);
    if (!isRecord(parsed)) {
      console.error("extractMetadata: model returned JSON that is not an object");
      return fallback("unexpected_json_shape");
    }

    // The answer's tag keys and nothing else (SMD-2510): capture spreads this
    // over the row's metadata, so a key the model was steered into adding
    // would be written as the server's — `metadata_extraction_failed`, which
    // the capture's reply prints, among them. `type_raw` is set below, from
    // the type, never taken from the answer.
    const answer = parsed as Record<string, unknown>;
    const out: Record<string, unknown> = Object.fromEntries(
      TAG_KEYS.filter((k) => k !== "type_raw" && k in answer).map((k) => [k, answer[k]]),
    );
    // The entity graph's name gate (SMD-1935): a package, a ticket id or a
    // number is never a person, here as at record_thought_entities.
    if ("people" in out) out.people = gatePeople(out.people);
    const { type, raw } = normaliseType(out.type);
    out.type = type;
    if (raw) out.type_raw = raw;
    return out;
  } catch {
    console.error("extractMetadata: model content was not valid JSON");
    return fallback("unparseable_model_output");
  }
}
