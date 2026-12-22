/**
 * extract-config.d.mts — types for extract-config.mjs.
 *
 * extract-config.mjs is plain JavaScript, like the config.mjs it moved out of
 * (SMD-4745). A TypeScript consumer would see `any`, which `tsc --noEmit`
 * rejects under `noImplicitAny`; this file is the missing half. CI's typecheck
 * reads this file, not extract-config.mjs, so a name declared here and
 * missing there passes it — a static import of the name then fails when its
 * module loads, a dynamic one only when the value is used — and a declared type
 * is never checked against the code.
 */

/**
 * Served context of the chat models the extraction pass runs on (SMD-1879).
 * Measured local models only; a hosted model is absent until measured.
 */
export const KNOWN_CHAT_MODEL_WINDOW: Record<string, number>;
/** The extraction prompt's rules and delimiter with an empty thought, 398 tokens. */
export const EXTRACT_PROMPT_TOKENS: number;
/** Answer tokens budgeted per estimated input token, 3 (the 7B's 95th percentile was 1.6; the 27B answers short dense notes at 3.5–9.4×). */
export const EXTRACT_OUTPUT_RATIO: number;
/** Added to every output budget, 1,536: a short thought dense with names draws a long answer whatever its length. */
export const EXTRACT_OUTPUT_FLOOR: number;
/** Tokens reserved for what a window carries beside its text: the part marker and, when on, the header. */
export const EXTRACT_MARKER_TOKENS: number;
/** `max_tokens` for an extraction call over this many estimated tokens of thought text. */
export function extractOutputBudget(inputTokens: number): number;
/** The most thought text one call carries in a served context of `window` tokens, with the rules, the marker and its answer budget beside it. */
export function extractWindowThatFits(window: number): number;
/** The served context a window of `tokens` needs — the inverse of extractWindowThatFits. */
export function extractContextNeeded(tokens: number): number;
/** Whether an extraction window after the first carries the thought's opening line; decided by measurement. */
export const EXTRACT_WINDOW_HEADER: boolean;
/** Whether a budgeted extraction call that ran to its budget is retried once with a frequency penalty; decided by measurement. */
export const EXTRACT_RETRY_RUNAWAY: boolean;
/** Whether a budgeted extraction call's answer is streamed and aborted before its budget: at RUNAWAY_REPEATS copies of one item (SMD-1960), or once it ends in TOKEN_REPEATS copies of one unit (SMD-2449). */
export const EXTRACT_STREAM_ABORT: boolean;
/** Where an extraction window came from: the variable, the model's served context, or the fallback. */
export type ExtractWindowFrom = "OB1_EXTRACT_CHUNK_TOKENS" | "window" | "default";
/**
 * Estimated tokens of thought text per extraction call: OB1_EXTRACT_CHUNK_TOKENS when a
 * positive number; else what a KNOWN_CHAT_MODEL_WINDOW model's context holds beside the
 * rules and an answer at the output ratio, never above `fallback`; else `fallback`.
 * `capped` says the context would have allowed more than the fallback.
 */
export function resolveExtractWindow(
  raw: string | undefined,
  model: string,
  fallback: number
): { tokens: number; from: ExtractWindowFrom; window: number | undefined; capped: boolean; unfit: boolean };
/** The smallest window a served context is derived into, 64; a context that holds less gets the default and `unfit`. */
export const EXTRACT_MIN_WINDOW_TOKENS: number;
/** The most windows one thought is extracted in by default, 24; over it the thought is extracted over its first windows, succeeded with a caveat (SMD-2240). */
export const EXTRACT_MAX_WINDOWS: number;
/** The share of a run's extraction answers, one a window, past which malformed ones read as the model at fault, a fifth (SMD-2266). */
export const EXTRACT_MALFORMED_ALARM_SHARE: number;
/** The fewest answers a run judges that share over, 48. */
export const EXTRACT_MALFORMED_ALARM_MIN: number;
/** Whether `malformed` of a run's `answers` are more than EXTRACT_MALFORMED_ALARM_SHARE of at least EXTRACT_MALFORMED_ALARM_MIN. */
export function malformedAlarm(answers: number, malformed: number): boolean;
/** OB1_EXTRACT_MAX_WINDOWS when a positive safe integer once floored, else EXTRACT_MAX_WINDOWS; `from` says which. */
export function resolveExtractMaxWindows(raw: string | undefined): { windows: number; from: "OB1_EXTRACT_MAX_WINDOWS" | "default" };
