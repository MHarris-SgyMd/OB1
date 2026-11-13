/**
 * inferred-priority-v2.ts — the rules of SMD-4226 PR 2's measurement: does prompt v2
 * (server-portable/priority-infer.ts, SMD-4226 PR 1) agree with what the operator reads in the same text, on a
 * fresh draw?
 *
 * SMD-3670 PR 2 measured prompt v1 under the registration in inferred-priority.ts, and failed. This is the second
 * registration. It changes the frame, the conventions and the draw, adds a pilot round before the pin, and keeps
 * SMD-3670's score, verdict and bar: those live in inferred-priority.ts's registered section, which that file's own
 * hash pins, so neither registration can move under the other unseen. The part of this file from "The registration"
 * to "End of the registered section" is hashed (registrationHashV2) and pinned in eval-inferred-priority.ts.
 *
 * The maintainer's choices (2026-11-13, on SMD-4226):
 *   - the frame is stable's captures read by write path, less every text already read (SMD-3670's 120 frozen items,
 *     which PR 1's guards were tuned on, and its 60-item probe) and every pilot item; long texts stay in;
 *   - a due call counts as read on any day the label lists, as before, with the figure bounded at 2 days beside it;
 *   - a pilot of 10 items, both raters, gated at κ ≥ 0.6 on each half before the full sheet;
 *   - 60 calls and 60 others; the bar unchanged.
 * Stable holds no personal notes, so this measures the inference on agent prose alone (SMD-4226, Work 4).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CEILING, registeredSection, type Call, type Label } from "./inferred-priority.ts";

// ── The registration ──────────────────────────────────────────────────────────

/** sha256's first 16 hex digits. */
export const digest16 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * The population: every thought capture wrote that nothing supersedes, one JSON line each. Capture's extraction tags
 * every row it writes, with its topics or with `metadata_extraction_failed`; a row upserted by an importer under an
 * agent-classified key (db/ingest-records.ts) carries neither, so the frame is the write path, not the key's kind
 * (SMD-3670's frame took 20 such rows). A capture made with extraction switched off would be left out too; stable's
 * is on. The run reads this, less SEEN. Each line carries `frame: FRAME_MARK`, a digest of this SQL's own form, so a
 * texts file pulled with another measurement's SQL, or another draft of this one, is refused rather than run (review
 * passes 1 and 2).
 */
const CAPTURES_SQL_FORM = `SELECT json_build_object('id', t.id, 'at', t.created_at, 'writer', coalesce(t.metadata->>'actor_name', 'unknown'), 'text', t.content, 'frame', '{FRAME}',
       'ancestors', (SELECT coalesce(json_agg(a.id), '[]'::json) FROM (
         WITH RECURSIVE a(id, depth) AS (
           SELECT t.supersedes, 1 WHERE t.supersedes IS NOT NULL
           UNION ALL
           SELECT p.supersedes, a.depth + 1 FROM a JOIN thoughts p ON p.id = a.id WHERE p.supersedes IS NOT NULL AND a.depth < 1000
         ) SELECT id FROM a) a))::text
  FROM thoughts t
 WHERE t.metadata->>'actor_kind' = 'agent'
   AND (t.metadata ? 'topics' OR t.metadata ? 'metadata_extraction_failed')
   AND NOT EXISTS (SELECT 1 FROM thoughts s WHERE s.supersedes = t.id)
 ORDER BY t.id`;
export const FRAME_MARK = `capture-path:${digest16(CAPTURES_SQL_FORM)}`;
export const CAPTURES_SQL_V2 = CAPTURES_SQL_FORM.replace("{FRAME}", FRAME_MARK);

/**
 * The texts already read before this registration (SEEN), left out of the frame: the ids of SMD-3670's fixture
 * (fixtures/inferred-priority.json, the 120 PR 1's guards were tuned on) and of its probe
 * (fixtures/inferred-priority-seen.json, 60 read unlabelled), sorted and joined by newlines, sha256's first 16 digits.
 * A row that supersedes one of them, at any remove, is left out too (seenOrAfter): a session summary's later
 * checkpoint repeats its earlier text (review pass 3; on stable, 2026-11-13, one current row).
 */
export const SEEN_DIGEST = "2f1be5475d703cc4";

/** Whether a population row is a seen text or descends from one through `supersedes`. */
export const seenOrAfter = (t: { id: string; ancestors?: readonly string[] }, seen: ReadonlySet<string>): boolean =>
  seen.has(t.id) || (t.ancestors ?? []).some((a) => seen.has(a));

/**
 * The pilot: before the pin, each round draws PILOT.calls of the calls and PILOT.others of the rest from the run,
 * less SEEN and every earlier round's items, by pilotSeed (the round's number alone, so neither the operator nor the
 * conventions' wording chooses the items). The draw is recorded, and its sheet printed only once that record is
 * committed, so nobody sees a round's items before its draw is in the history (review passes 4 and 6). Labels are the
 * raters' own until the freeze, and κ can be computed from them at any time, so no code stops a rater revising them
 * before it. The second rater labels apart, and both label a round blind, from a sheet that names the
 * conventions' digest it printed; it is frozen under that digest alone. A drawn round left unlabelled when the
 * conventions are amended is abandoned, and its items stay out of every later draw. The full sheet waits for a round
 * that passes pilotGate under the conventions as they then stand. A round that fails or is abandoned is followed by
 * amended conventions, a digest no failed or abandoned round has had, so a pass can't be drawn by chance from noisy
 * 10-item κ (the maintainer, 2026-11-13). Whether an amendment is substantive is the reviewer's to read in the diff:
 * the digest tells only that the text moved. Every pilot item is left out of the main draw, with its successors.
 */
export const PILOT = { calls: 5, others: 5, seed: "smd-4226-pr2-pilot", kappaMin: 0.6 } as const;

/** A pilot round's seed: PILOT's and the round's number. Every draw takes a new number, an abandoned one included. */
export const pilotSeed = (round: number): string => `${PILOT.seed}:${round}`;

/**
 * Every pilot round's items, sorted and joined by newlines, sha256's first 16 digits: set at the pin from
 * fixtures/inferred-priority-v2-pilot.json, so the main draw's frame is fixed with the registration. Null before.
 */
export const PILOT_DIGEST: string | null = null;

/**
 * The run the measurement reads, set at the pin from the run file the pilot was drawn from: its inference source (the
 * runner's inferHash), its model (`model@base t=… r=…`, the reasoning setting included), and its digest (runDigest:
 * every line's id, call and text). Every step after the pin reads only that run, by its digest, so neither the guards
 * nor the model, nor a second run of the same two, can be tuned or chosen on the labelled sample (review passes 3, 5).
 * The fixture records the source, and the verdict gates only while the tree's inference is that source. Null before.
 */
export const PINNED_RUN: { source: string; model: string; digest: string } | null = null;

/**
 * A run file's digest: each line's id, call (level, due, by rule) and text digest, sorted by id, joined by newlines,
 * sha256's first 16 digits. Two runs that read any text differently, or read different texts, differ.
 */
export const runDigest = (lines: readonly { id: string; call: Call; text_digest?: string }[]): string =>
  digest16([...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((l) => `${l.id}\t${l.call.level}\t${l.call.due}\t${l.call.byRule}\t${l.text_digest ?? "-"}`).join("\n"));

/** The draw: this many of each stratum from the run, less SEEN and the pilot's items, by a hash of the seed and the id. */
export const DRAW_V2 = { calls: 60, others: 60, seed: "smd-4226-pr2" } as const;

/**
 * The report also counts the due calls that match a label listing at most this many days, over every due call, with
 * no bar: a match on a longer list counts as none there. SMD-3670 counted 5 of its 8 due matches on lists of 2 to 11
 * days (4 of them of 4 or more), where any day was likely to match.
 */
export const DUE_LIST_BOUND = 2;

/**
 * The conventions both raters label by, printed at the head of the sheet. SMD-3670's, with three amendments its raters
 * split on or its probe showed: a ticket's own record (convention 2, where level κ fell to 0.173), a finding's
 * severity (3), and floors, windows and past days (7).
 */
export const CONVENTIONS_V2: readonly string[] = [
  "LEVEL is how much the text says its own work matters, in its writer's voice: one of none (it says the work does not matter), low, medium, high, urgent, critical; or - when the text states no level.",
  "A label quoted beside a ticket, an item or a source (\"next: SMD-2627 (Medium)\", \"High priority on the board\") is a citation, not a stated level: the item carries its own. But a text that IS one ticket's own record (an export of that ticket: its key and title, then its fields) states its own \"Priority:\" field as its level; a label it quotes for another ticket is still a citation.",
  "Text that discusses priority as a subject (a scale, a rule, a weight, an eval's gold) states no level by doing so. Nor does a finding's severity (a review's P1, a \"high-severity\" bug): it is the finding's, not how much the text's own work matters.",
  "Emphasis of a need (\"this must land before the release\", \"blocking\") is a level only where it says how much the work matters: urgent or critical words, \"important\", \"no rush\", \"low priority\". A deadline alone is not a level.",
  "DUE is the last day the text sets for work it asks to be done, as YYYY-MM-DD; or - when it sets none. \"by Friday\" is that Friday; \"before Friday\" is the day before it; a time of day is dropped to its day.",
  "A relative day counts from the capture day shown (UTC), the day the inference counts from: \"tomorrow\" on a text captured Tuesday is Wednesday, whatever day the text's events happened.",
  "Not deadlines: a lease, claim, cache or token expiry; a date something happened or was measured; a release or event date the text does not ask work to meet; a date inside quoted material; the earliest day something can happen (\"not before Monday\", \"can't start until the 3rd\", \"at the earliest\"); a window to watch or soak; a day before the capture day.",
  "A text that states several levels or deadlines (for different work) lists each, comma-separated: a call matching any one of them counts as read.",
];

/** The conventions' digest, as a pilot round records it: sha256 over them joined by newlines, its first 16 digits. */
export const conventionsDigest = (c: readonly string[] = CONVENTIONS_V2): string => digest16(c.join("\n"));

/** The digest of a set of ids: sorted, joined by newlines. */
export const idsDigest = (ids: Iterable<string>): string => digest16([...new Set(ids)].sort().join("\n"));

/**
 * Whether a pilot round lets the full sheet go out: Cohen's κ between the raters on each half, on these categories (a
 * label's lowest level after the ceiling, or none; whether it states a due day at all), each at least PILOT.kappaMin.
 * κ is undefined only when both raters put every item in one and the same category, which is full agreement, and
 * passes. The κ and its categories are written out here, not borrowed from SMD-3670's file, where they sit outside its
 * registered section, so the gate can't move unseen (review pass 1).
 */
export function pilotGate(gold: readonly Label[], second: readonly Label[]): { level: number | null; due: number | null; passes: boolean } {
  const levelOf = (l: Label) => (l.levels.length === 0 ? "-" : String(Math.min(Math.min(...l.levels), CEILING)));
  const dueOf = (l: Label) => (l.dues.length === 0 ? "-" : "due");
  // κ = (n·A − S) / (n² − S) in integers (A the items agreed on, S the sum over categories of the two raters' counts'
  // product), so it reads the same in any order of items and the gate compares exactly: in floats a κ of exactly 0.6
  // could fall below it (review pass 3).
  const kappaOf = (a: readonly string[], b: readonly string[]): { num: number; den: number } => {
    if (a.length !== b.length || a.length === 0) throw new Error("pilotGate: two ratings of the same, non-empty items");
    const n = a.length, cats = [...new Set([...a, ...b])];
    const agreed = a.filter((x, i) => x === b[i]).length;
    const S = cats.reduce((sum, c) => sum + a.filter((x) => x === c).length * b.filter((x) => x === c).length, 0);
    return { num: n * agreed - S, den: n * n - S };
  };
  const minPerMille = Math.round(PILOT.kappaMin * 1000);
  const holds = (k: { num: number; den: number }) => k.den === 0 || k.num * 1000 >= minPerMille * k.den;
  const value = (k: { num: number; den: number }) => (k.den === 0 ? null : k.num / k.den);
  const lk = kappaOf(gold.map(levelOf), second.map(levelOf)), dk = kappaOf(gold.map(dueOf), second.map(dueOf));
  return { level: value(lk), due: value(dk), passes: holds(lk) && holds(dk) };
}

/** Whether a call's due day is one the rater read, on a label listing at most DUE_LIST_BOUND days. Reported, no bar. */
export const dueReadBounded = (c: Call, l: Label): boolean => c.due !== null && l.dues.length <= DUE_LIST_BOUND && l.dues.includes(c.due);

// ── End of the registered section ────────────────────────────────────────────

/** The line a pilot or main sheet, and its reply file, carry naming the conventions' digest they printed. */
export const conventionsStamp = (digest: string = conventionsDigest()): string => `conventions: ${digest}`;
/**
 * The conventions' digest a filled sheet or reply file names in its head (before its first item), or null when it names
 * none or several. An item's text may quote such a line; only the head is the file's own (review pass 2).
 */
export function conventionsIn(text: string): string | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((l) => /^=== item \d{3} · /.test(l) || /^\d{3} [0-9a-f]{8}-/.test(l));
  const head = lines.slice(0, first < 0 ? lines.length : first);
  const found = head.flatMap((l) => /^(?:# )?conventions: ([0-9a-f]{16})$/.exec(l)?.[1] ?? []);
  return new Set(found).size === 1 ? found[0] : null;
}

let sectionCache: string | null = null;
/** This registration's hash: the first 16 hex digits of sha256 over this file's registered section, verbatim. */
export function registrationHashV2(text?: string): string {
  const section = text === undefined ? (sectionCache ??= registeredSection(readFileSync(fileURLToPath(import.meta.url), "utf8"))) : registeredSection(text);
  return digest16(section);
}

/**
 * One pilot round as recorded: drawn (its items by stratum, the conventions' digest it was drawn under, as 16 numbers:
 * check-consistency 9 takes no other string, and its run's source, model digest and run digest), then once frozen
 * its raters' labels, both κ and the gate. Ids and numbers only.
 */
export type PilotRound = {
  round: number;
  conventions: number[];
  strata: { call: string[]; other: string[] };
  /** The inference source of the run the round was drawn from (12 numbers), checked at the pin against PINNED_RUN. */
  infer_source?: number[];
  /** The digest of that run's model string (16 numbers), checked at the pin against PINNED_RUN. */
  infer_model?: number[];
  /** That run's runDigest (16 numbers): every round is drawn from one run, the one the pin names. */
  run_digest?: number[];
  items?: Record<string, { gold: Label; second: Label }>;
  kappa_level?: number | null;
  kappa_due?: number | null;
  passes?: boolean;
};
export type PilotFixture = { generated: string; note: string; rounds: PilotRound[] };

/** Whether a round has been frozen (labelled). */
export const frozen = (r: PilotRound): boolean => r.items !== undefined;
/**
 * The conventions no round may be drawn under again: those of each round that failed, and of each drawn round left
 * unlabelled (abandoned) other than an open last round under `current`.
 */
export function barredConventions(p: PilotFixture | null, current: string): Map<string, number> {
  const barred = new Map<string, number>();
  for (const [i, r] of (p?.rounds ?? []).entries()) {
    const c = fromDigits(r.conventions), last = i === p!.rounds.length - 1;
    if ((frozen(r) && r.passes === false) || (!frozen(r) && !(last && c === current))) if (!barred.has(c)) barred.set(c, r.round);
  }
  return barred;
}

/** A hash's 16 hex digits as numbers, and back. */
export const toDigits = (hash: string): number[] => [...hash].map((c) => parseInt(c, 16));
export const fromDigits = (d: readonly number[]): string => d.map((x) => x.toString(16)).join("");

/** Every item any pilot round drew. */
export const pilotIds = (p: PilotFixture | null): string[] => (p ? p.rounds.flatMap((r) => [...r.strata.call, ...r.strata.other]) : []);

/**
 * What is wrong with a pilot record: rounds out of order, an item drawn twice, no item, a round drawn from another run
 * than round 1's, a frozen round whose labels are not its strata's or whose recorded κ or gate is not what its labels
 * give, or a round drawn under conventions an earlier round failed or was abandoned under.
 */
export function pilotProblems(p: PilotFixture): string[] {
  const problems: string[] = [], seen = new Set<string>();
  p.rounds.forEach((r, i) => {
    const where = `round ${r.round}`;
    if (r.round !== i + 1) problems.push(`${where} is listed ${i + 1}th`);
    const ids = [...r.strata.call, ...r.strata.other];
    if (ids.length === 0) problems.push(`${where}: no item`);
    for (const id of ids) {
      if (seen.has(id)) problems.push(`${where}: ${id.slice(0, 8)} drawn twice`);
      seen.add(id);
    }
    if (i > 0 && (r.run_digest ?? []).join() !== (p.rounds[0].run_digest ?? []).join()) problems.push(`${where}: drawn from another run than round 1's`);
    const c = r.conventions.join();
    const before = p.rounds.slice(0, i).find((b) => b.conventions.join() === c && (!frozen(b) || b.passes === false));
    if (before) problems.push(`${where}: drawn under the conventions round ${before.round} ${frozen(before) ? "failed" : "was abandoned"} under`);
    if (!frozen(r) || ids.length === 0) return;
    const items = r.items!;
    if (ids.length !== Object.keys(items).length || ids.some((id) => !(id in items))) { problems.push(`${where}: its items are not its strata's`); return; }
    const g = pilotGate(ids.map((id) => items[id].gold), ids.map((id) => items[id].second));
    if (g.level !== r.kappa_level || g.due !== r.kappa_due || g.passes !== r.passes) problems.push(`${where}: its recorded κ or gate is not what its labels give`);
  });
  return problems;
}
