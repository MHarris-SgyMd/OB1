// A `since` as the brain's reads take it (SMD-1296; SMD-2280 PR 2b), and the time update_thought's if_unchanged_since
// is (SMD-2534): a module of its own that imports no package, so a db/ script — db/tier.ts's --since — reads a start
// by the brain's rule without reaching zod through core/reads.ts (test-server holds every db/ and evals/ file that
// imports server-portable/ to no package).

import { UUID_RE } from "../store.ts";

/**
 * A read's `since` (SMD-1296; list_logged_searches and db/tier.ts take its
 * time arm, SMD-2280 PR 2b): a uuid is a cursor — the audit row a previous
 * change-feed page ended with — and anything else must read as an ISO-8601
 * time (a date at least, so a bare number is not a year), normalised so the
 * reply echoes one spelling. Neither is `{ refused }`, the trimmed text, before
 * any call; empty is no start.
 */
export function parseSince(raw: string | undefined): { since: string | null; after: string | null } | { refused: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { since: null, after: null };
  if (UUID_RE.test(v)) return { since: null, after: v.toLowerCase() };
  const since = isoTime(v, true);
  return since === null ? { refused: v } : { since, after: null };
}

/**
 * A time as a write states it for a thought's valid window (SMD-2011 PR 3): what isoTime reads (an instant with its
 * zone, or a day, its UTC midnight), or a local time followed by an IANA region (`2026-03-01T10:00 Europe/London`),
 * whose clock Postgres reads in that region. `time` is what the write sends; `at`, its instant in ms, null for a
 * region's, which only Postgres resolves (an hour a clock change skips is read an hour on, one it repeats as the later).
 * Both forms are kept to the millisecond, so two ends are compared at one precision (review pass 1). Null for anything
 * else. The region is one Intl knows and holds a `/`: a bare abbreviation (EST, IST) names several zones or none and is
 * refused, the ones Intl takes as names among them.
 */
export function statedTime(raw: string): { time: string; at: number | null } | null {
  const iso = isoTime(raw, true);
  if (iso !== null) return { time: iso, at: Date.parse(iso) };
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)\s+([A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/.exec(raw.trim());
  // The day and the clock held by isoTime's rule, read as if in UTC: no 30 February, no 25:00. Not the first or the
  // last day of the years it takes: a region's clock there can be an instant outside them (review pass 1).
  if (!m || isoTime(`${m[1]}T${m[2]}Z`, true) === null || m[1] === "0001-01-01" || m[1] === "9999-12-31") return null;
  try { new Intl.DateTimeFormat("en", { timeZone: m[3] }); } catch { return null; }
  return { time: `${m[1]} ${m[2].replace(/(\.\d{3})\d+$/, "$1")} ${m[3]}`, at: null };
}

/**
 * A time as the brain reads one, as `toISOString` prints it, or null: the time
 * arm of a `since`, and update_thought's `if_unchanged_since` (SMD-2534), which
 * takes no date alone (`dateAlone` false) — an updated_at is an instant. What
 * comes back is a time timestamptz's cast reads, whatever offset was given.
 * White space around it is no part of it, as the cast read it before.
 */
export function isoTime(raw: string, dateAlone: boolean): string | null {
  const v = raw.trim();
  // A date, or a date with a clock that names its zone — a clock with no Z or
  // offset would be read in the server's zone (13:00Z for 08:00 on a Chicago
  // laptop, 08:00Z in the container). Any ISO-8601 fraction (Python's
  // isoformat gives six digits) and an hour-only offset (psql prints `+00`)
  // are normalised to what Date parses: a T, three fraction digits, a colon in
  // the offset — completed only when the shape has one, since a bare date's
  // own `-01` is a day, not a zone.
  const shape = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?))?$/i.exec(v);
  if (!shape || (!dateAlone && shape[2] === undefined)) return null;
  // Upper-cased: the shape is matched case-blind, and a lowercase t or z is
  // ISO-8601 to JSC (Bun) but not to every Date parser the server runs on.
  let iso = v.toUpperCase().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  if (shape[2] && !/^z$/i.test(shape[2])) iso = iso.replace(/([+-]\d{2})(\d{2})$/, "$1:$2").replace(/([+-]\d{2})$/, "$1:00");
  const d = new Date(iso);
  // The date part round-trips on its own, whatever the clock or zone beside it
  // (2026-02-30 would otherwise slide to March, at any hour), and the year
  // stays where timestamptz has room: a late time with an offset rolls past
  // 9999, an early one below 1, and either would come back as Postgres's raw
  // error (review passes 1–3).
  const day = new Date(`${shape[1]}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== shape[1]) return null;
  if (d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999) return null;
  return d.toISOString();
}
