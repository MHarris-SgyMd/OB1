/**
 * thoughts.ts — the vocabulary and presentation rules for a captured thought.
 *
 * Extracted from index.ts for testability, not tidiness. These are pure decisions
 * with real edge cases — an alias table, an 80-character truncation, a trailing
 * slash — and index.ts exports nothing but its fetch handler, so exercising any of
 * them meant booting a server, stubbing a model provider and driving a capture over
 * JSON-RPC, once per case. That is a heavy way to assert that `action_item` maps to
 * `task`, and heavy enough that nobody did: none of this had a direct test.
 *
 * `thoughtUrl` takes its base as an argument rather than reading the environment,
 * which is what lets this file be tested without one.
 */

import { isoDay } from "./store.ts";
import { oneLine } from "./one-line.ts";

/**
 * The `type` field is a closed set, but only the prompt says so — nothing enforced
 * it, so a model free to invent one did. Observed for real: llama3.2 returned
 * "action_item" for a reminder.
 *
 * Unenforced, that fragments the taxonomy silently. `list_thoughts` filtering on
 * `type=task` misses the row, and `thought_stats` accumulates a long tail of
 * one-off types that look like categories but are model noise. A smaller local
 * model drifts more than a hosted one, which makes this matter more now that the
 * local path is supported.
 *
 * Unknown values are coerced to `observation` — the same neutral default the
 * failure path uses — and the model's original answer is kept in `type_raw` so
 * drift is visible rather than discarded.
 */
export const THOUGHT_TYPES = ["observation", "task", "idea", "reference", "person_note"] as const;

export const TYPE_ALIASES: Record<string, (typeof THOUGHT_TYPES)[number]> = {
  action_item: "task",
  action: "task",
  todo: "task",
  note: "observation",
  fact: "reference",
  person: "person_note",
  contact: "person_note",
};

/**
 * The capture's type `raw` names by its rule — case, spaces and hyphens
 * folded, then an alias resolved — or null when it names none (not a string,
 * blank, or no type or alias). `aliased` says the name was an alias, whose
 * words the capture keeps in `type_raw`. One rule for the capture
 * (normaliseType) and db/backfill-metadata.ts.
 */
export function canonicalType(raw: unknown): { type: (typeof THOUGHT_TYPES)[number]; aliased: boolean } | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const exact = THOUGHT_TYPES.find((t) => t === key);
  if (exact) return { type: exact, aliased: false };
  // Own keys alone: `constructor` or `__proto__` is not an alias.
  return Object.hasOwn(TYPE_ALIASES, key) ? { type: TYPE_ALIASES[key], aliased: true } : null;
}

export function normaliseType(raw: unknown): { type: string; raw?: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { type: "observation" };
  const named = canonicalType(raw);
  if (named) return named.aliased ? { type: named.type, raw: raw.trim() } : { type: named.type };
  console.warn(`extractMetadata: model returned type "${raw}", which is not one of ${THOUGHT_TYPES.join(", ")}; recorded as observation`);
  return { type: "observation", raw: raw.trim() };
}

/**
 * Render a stored `created_at` (store.ts `isoTimestamp`) for a human, or null
 * when there is no date to show. SMD-1328: `created_at` is `string | null` — a
 * SQL NULL is `null` (never the fabricated epoch `new Date(null)` gave), and an
 * infinite or BC/extended-year value with no ISO form arrives as Postgres's own
 * text. `new Date()` renders both the sentinels and null as "Invalid Date" or
 * "1/1/1970", so nothing in the tools should call it on a raw column again:
 *   - null / undefined → null (the caller shows the date as absent);
 *   - a parseable timestamp → its day in UTC, `YYYY-MM-DD` (store.ts `isoDay`);
 *   - anything else (infinity, -infinity, a no-ISO-form date) → its own text.
 * SMD-5309: the day was the locale date, in the server's zone (`12/14/2026`,
 * `12/15/2026` under Pacific/Auckland for the same instant), so one reply gave
 * a day beside a full ISO time that could name another date, and the CLI
 * (db/consolidate-review.ts `day`, through `isoDay`) printed the same row as
 * `2026-12-14`. Now both print the date part of the instant's ISO form.
 */
export function displayDate(v: string | null | undefined): string | null {
  // "" is unreachable from a timestamptz column, but returning null for it keeps
  // the caller's two idioms — `?? "Daemonic Brain"/"undated"` and
  // `captured ? … : []` — consistent, since "" is falsy but not nullish.
  if (v == null || v === "") return null;
  return isoDay(v);
}

/**
 * A thought's title: its day and the first 80 characters of its text on one line, through the replies' cleaner
 * (one-line.ts's oneLine), so a title drops what a model reads and a person never sees, as every other quoted text
 * does (SMD-5789: search's and fetch's titles, and the related thoughts', the settled parts' and the work threads'
 * on fetch, are the value as JSON and never met the cleaner). fetch's `text` is the thought as written.
 */
export function thoughtTitle(content: string, createdAt?: string | null): string {
  const firstLine = oneLine(content).slice(0, 80);
  const datePrefix = displayDate(createdAt) ?? "Daemonic Brain";
  return firstLine ? `${datePrefix} - ${firstLine}` : `${datePrefix} thought`;
}

export function thoughtUrl(base: string, id: string): string {
  return `${base.replace(/\/$/, "")}/${id}`;
}
