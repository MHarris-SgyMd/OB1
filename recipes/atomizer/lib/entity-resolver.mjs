/**
 * entity-resolver.mjs — a Gmail thought's correspondents (its From, To and Cc) as the brain's entity mentions,
 * recorded through the REST core's record_thought_mentions (SMD-3339) under the source `gmail-header` (SMD-2140).
 *
 * The core keeps one entity per (type, name) and one row per (thought, entity), whichever source states it first;
 * this file decides only the set a thought's header states:
 *   - **By address** (the maintainer's decision, 2026-12-13): a correspondent is named by their email address,
 *     lower-cased, and by display name only when the header gives no address. An address keeps one person whole
 *     across spellings of their name ("Jane Doe", "Doe, Jane", "Jane Doe (Acme)") and keeps two namesakes apart, so
 *     a re-run states the same set and writes nothing. The core folds a name's `-`, `_`, `/`, `\` and `#` as it folds case, so
 *     two addresses that differ only by those are one entity (its rule, not this file's).
 *   - **One role each**, the first stated: From before To before Cc, as the core keeps one row per (thought, entity).
 *   - **Never the owner:** an address in SELF_EMAILS is left out, so the owner is not recorded as every mail's
 *     recipient.
 *   - **Only names the core takes:** a name with no letter (a display name of digits or punctuation) is left out, as
 *     is one longer than 200 characters or holding a control character or an unpaired surrogate: the core refuses
 *     each, and a refused name refuses the whole call.
 *   - **At most 200 a thought**, the core's limit for one call, in header order; the rest are counted as cut.
 *
 * A set is the whole of what the source states for the thought: recording a smaller set withdraws the rest.
 */

import { normalizeEmail, parseAddress, parseRfc2822Address } from "../../_shared/email-address.mjs";
import { value } from "./brain.mjs";

// The parsers live in recipes/_shared/email-address.mjs, shared with gmail-smart-pull (SMD-4723); re-exported here
// for this recipe's scripts, with loadEnv (lib/env.mjs).
export { normalizeEmail, parseAddress, parseRfc2822Address };
export { loadEnv } from "./env.mjs";

/** The source this recipe records under; the core keys a caller's statements `source:api:<source>`. */
export const SOURCE = "gmail-header";
export const KEY = `source:api:${SOURCE}`;
/** record_thought_mentions' bounds (server-portable/mentions.ts, MENTION_LIMITS). */
const MAX_MENTIONS = 200;
const MAX_NAME = 200;
const ROLES = ["author", "recipient", "cc"];

/**
 * A name the core takes: at least one letter, no longer than its bound, and none of the characters its mention input
 * refuses — a control character other than tab, line feed and carriage return, or a lone surrogate (review pass 1:
 * one such display name refused the thought's whole set).
 */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const takes = (name) => /\p{L}/u.test(name) && [...name].length <= MAX_NAME && !CONTROL.test(name) && name.isWellFormed();

/**
 * A thought's header as role → entries of `{ name, email }`: the structured `correspondents` field where the record
 * has one (gmail-smart-pull's newer packs), else its raw From, To and Cc strings, parsed.
 */
export function headerOf(gmail) {
  const c = gmail?.correspondents;
  if (c && typeof c === "object") {
    const list = (v) => (Array.isArray(v) ? v : []).map((e) => ({ name: typeof e?.name === "string" ? e.name : "", email: typeof e?.email === "string" ? e.email : "" }));
    return { author: list(c.author), recipient: list(c.recipients), cc: list(c.cc) };
  }
  const parsed = (raw) => parseRfc2822Address(typeof raw === "string" ? raw : "").map((p) => ({ name: p.displayName, email: p.email }));
  return { author: parsed(gmail?.from), recipient: parsed(gmail?.to), cc: parsed(gmail?.cc) };
}

/**
 * The set a thought's header states, in header order: `mentions` for record_thought_mentions, with what was left
 * out counted — the owner's addresses, names the core would refuse, and those past the 200.
 */
export function correspondentMentions(gmail, selfEmails = new Set()) {
  const header = headerOf(gmail);
  const seen = new Set();
  const mentions = [];
  const left = { self: 0, refused: 0, cut: 0 };
  for (const role of ROLES) {
    for (const { name, email } of header[role]) {
      const address = normalizeEmail(email);
      if (address && selfEmails.has(address)) { left.self++; continue; }
      // White space folded to one space: a display name's line break printed as a line of its own (review pass 3).
      const named = address || String(name ?? "").replace(/\s+/g, " ").trim();
      if (!named) continue;
      if (!takes(named)) { left.refused++; continue; }
      const k = named.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      if (mentions.length >= MAX_MENTIONS) { left.cut++; continue; }
      mentions.push({ name: named, type: "person", confidence: 1, role });
    }
  }
  return { mentions, left };
}

/**
 * Record a thought's correspondents: the core's answer — what it added, withdrew, re-stated, found held by another
 * source's row, made new, and the event it wrote (null when the set was already standing, a re-run).
 */
export async function recordCorrespondents(brain, thoughtId, mentions) {
  return value(brain, "record_thought_mentions", { id: thoughtId, source: SOURCE, mentions });
}

/** SELF_EMAILS (a comma list) as the set of the owner's addresses, lower-cased. */
export function selfEmailsOf(env) {
  return new Set((env.SELF_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}
