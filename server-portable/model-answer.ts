// Reading a model's JSON answer (SMD-4333): the small readers each model-calling module carried a copy of — the
// answer's text off a chat completion, the code fence a model wraps it in let go, the object in it read leniently,
// and a confidence held from 0 to 1. A leaf that imports nothing, so any module may take it. Each parser keeps its
// own vocabulary checks. core/model.ts keeps its own, stricter object reader (jsonObjectOf, no words around the
// object), since it is what a plugin's ctx.model accepts.

/**
 * A chat completion as the callers here read it: the first choice's message and why it stopped. `Extra` is what a
 * caller reads of a choice besides (the judge's logprobs).
 */
export type ChatCompletion<Extra extends object = Record<never, never>> = {
  choices?: ({ message?: { content?: string | null }; finish_reason?: string } & Extra)[];
};

/** The first choice's message content, as the provider sent it: each caller keeps its own guard (`typeof` or `?? ""`). */
export function answerText(d: ChatCompletion | null | undefined): string | null | undefined {
  return d?.choices?.[0]?.message?.content;
}

/** An answer without the markdown fence a chat model may wrap it in: trimmed, then an opening ``` or ```json and a closing ``` let go. */
export function stripFences(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\n?\s*```$/, "");
}

/** A confidence the model gave, from 0 to 1 in hundredths: a number, or a string read as one; 0.5 for anything else. */
export function clampConfidence(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, Math.round(n * 100) / 100));
}

/** A JSON answer's object, read leniently: plain, fenced, or with words around it. */
export function jsonObject(raw: string): Record<string, unknown> | null {
  const take = (s: string) => { try { const o = JSON.parse(s) as unknown; return o && typeof o === "object" ? (o as Record<string, unknown>) : null; } catch { return null; } };
  const t = raw.trim();
  return take(t) ?? (t.indexOf("{") >= 0 && t.lastIndexOf("}") > t.indexOf("{") ? take(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) : null);
}
