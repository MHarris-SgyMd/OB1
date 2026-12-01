/**
 * sensitivity.mjs — the brain's own sensitivity patterns, read for the pack.
 *
 * Each pack record is tiered by the brain's own rules, plus the recipe's two
 * contact markers (below): this imports sensitivityOf from db/sensitivity.ts,
 * so a rule the core gains reaches the pack. The core is TypeScript, so the
 * recipe runs under Bun, from a checkout of the repository: copied out alone,
 * the import fails (SMD-4721; before, a private list here had drifted from the
 * core and let provider keys through).
 *
 * Tiers:
 *   - restricted: the core's verdict, exactly — national ids, passports, bank
 *     and card numbers, passwords and PINs, provider keys and tokens, private
 *     keys, raw hex keys. `reasons` holds the label of the first rule found.
 *   - personal: the core's personal rules (medication, health measurements,
 *     diagnoses, financial detail), plus two of the recipe's own: an email
 *     address and a phone number. Contact details are this recipe's own data,
 *     and the core does not mark them.
 *   - standard: everything else.
 *
 * The pack only tags; your ingest pipeline decides the routing (README §
 * "Sensitivity routing"). To tune the rules, change the core's
 * (db/sensitivity.ts), which the brain's own backfill reads too, or the two
 * contact rules below.
 */

import { sensitivityOf, sensitivityText } from "../../../../db/sensitivity.ts";

/** The recipe's own personal markers, beside the core's: contact details. */
export const CONTACT_PATTERNS = [
  { reason: "email", regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { reason: "phone", regex: /\b(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/ },
];

/**
 * Classify a text as 'restricted', 'personal' or 'standard', with the reasons
 * that set it: the core's first restricted label alone, else the core's
 * personal labels and then the contact markers the text holds.
 */
export function detectSensitivity(text) {
  const payload = text || "";
  const core = sensitivityOf(payload);
  if (core.tier === "restricted") return { tier: "restricted", reasons: core.labels };
  const folded = sensitivityText(payload);
  const reasons = [...core.labels, ...CONTACT_PATTERNS.filter((c) => c.regex.test(folded)).map((c) => c.reason)];
  return reasons.length > 0 ? { tier: "personal", reasons } : { tier: "standard", reasons: [] };
}
