// The texts a capture proposes as open items (SMD-3665 PR 3a), read from a thought's extracted action items:
// one module, so that what a capture opens (core/writes.ts, proposeActionItems) and what a measurement lists as a
// thought's to-dos (evals/item-closes.ts, SMD-3665 PR 4) are one rule and cannot drift apart.

/** At most this many items are proposed from one capture: an extraction listing more is reading a list, not to-dos. */
export const MAX_PROPOSED_PER_CAPTURE = 20;

/** An action item as 117 will read it (115's ob1_work_claim_text: control characters made spaces, the soft hyphen,
 * zero-width space, word joiner and byte-order mark deleted, white space collapsed, trimmed). */
const CLEANED_AWAY = new RegExp(`[${String.fromCharCode(0xad, 0x200b, 0x2060, 0xfeff)}]`, "g");
export const cleanedAsItem = (s: string): string => s.replace(/\p{Cc}/gu, " ").replace(CLEANED_AWAY, "").replace(/\s+/gu, " ").trim();

/**
 * A thought's `metadata.action_items` as the item texts a capture proposes: one per distinct string as 117 reads it
 * (cleaned, case aside: its identity), non-blank and within its 1000 characters, at most MAX_PROPOSED_PER_CAPTURE,
 * in the order listed. Anything that is not a list gives none.
 */
export function actionItemTexts(raw: unknown): string[] {
  const texts: string[] = [];
  if (!Array.isArray(raw)) return texts;
  const seen = new Set<string>();
  for (const t of raw) {
    if (typeof t !== "string" || t.length > 4000) continue;
    const text = cleanedAsItem(t), key = text.toLowerCase();
    if (!text || text.length > 1000 || seen.has(key)) continue;
    seen.add(key);
    texts.push(text);
    if (texts.length === MAX_PROPOSED_PER_CAPTURE) break;
  }
  return texts;
}
