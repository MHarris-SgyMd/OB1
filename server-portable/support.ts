// Support records (SMD-3896 PR 2): migration 173's answers as the store's values. The database decides every rule — a
// record's shape, a source that is missing or has moved, the thought's own version, which sets stand — and these
// readers hold its jsonb to the shapes the server shows, an answer that is not one refused by name, as validity.ts's
// are: the server never passes on a word it was not told of. docs/support-records.md is the design record.
//
// Three answers: record_support's (the `support` argument of capture_thought and update_thought, a write in its own
// transaction after the thought's), support_of's (the thought_support read) and support_dependents' rows (the
// thought_dependents read). Each is put in the API's names, camelCase; a record's ids stay as the database wrote them.

import type { ThoughtProvenanceRead } from "./thought-provenance.ts";
import { isoTimestamp } from "./store.ts";
import { isRecord } from "./is-record.ts";
import { missingFunction, sqlState } from "./sqlstate.ts";

/** How a source bears on the thought it supports (173's validator). */
export const SUPPORT_RELATIONS = ["supports", "assumes", "summarises", "contradicts", "derived_from"] as const;
type SupportRelation = (typeof SUPPORT_RELATIONS)[number];
/** Whether a record names all its thought's sources (complete) or may not (unknown). */
export const SUPPORT_COVERAGE = ["complete", "unknown"] as const;
/** The most entries a record holds, and the highest set number (173's validator). */
export const SUPPORT_ENTRIES_MAX = 200;
/**
 * How many dependents thought_dependents gives by default, and at most: one under support_dependents' own clamp (2000),
 * so the row past the page that says whether more stand is always one the brain gives (review pass 1).
 */
export const DEPENDENTS_DEFAULT = 500;
export const DEPENDENTS_MAX = 1999;

/** A record's state as support_of reads it: a record supported, unsupported or none; a derived_from reading unknown; nothing recorded none. */
const SUPPORT_STATES = ["supported", "unsupported", "none", "unknown"] as const;
/** A source's state: standing, moved and superseded_here count; superseded, forgotten and gone fall. */
const SOURCE_STATES = ["standing", "moved", "superseded_here", "superseded", "forgotten", "gone"] as const;
/** The source states that fall: a set holding one no longer stands. */
export const FALLEN_SOURCE_STATES: ReadonlySet<string> = new Set<SourceState>(["superseded", "forgotten", "gone"]);
/** Where a thought's support is read from: its record, its derived_from, or neither. */
const SUPPORT_ORIGINS = ["support", "derived_from", "none"] as const;
type SupportState = (typeof SUPPORT_STATES)[number];
type SourceState = (typeof SOURCE_STATES)[number];
type SupportOrigin = (typeof SUPPORT_ORIGINS)[number];

/** The record a caller sends, as record_support takes it: the `support` argument's shape (core/schemas.ts holds it). */
export type SupportRecordInput = {
  entries: { source_id: string; source_fingerprint?: string; relation: SupportRelation; set?: number | null }[];
  coverage: (typeof SUPPORT_COVERAGE)[number];
  fingerprint?: string;
  recipe?: { model: string; prompt_version: string };
};

/** A source in a set that fell at once: its state, and for a superseded one the thought 068's projection names as its successor. */
type FallenSource = { sourceId: string; sourceState: SourceState; supersededBy?: string };
/**
 * record_support's answer. Written: the record's facet, the one it replaced (null for a first record), its entries and
 * sets as stored. Unchanged: the same record stands, nothing written. Either way the record's state as support_of reads
 * it at once, the sources in a set that fell, and whether the thought's text moved while the record was written.
 * Refused: 173's code and what it named, or the server's UNAVAILABLE where the write gave no answer this server reads;
 * the thought standing as it was. `leftAsItIs` is the server's, never 173's: a writer that writes only where no record
 * stands (capture_deliverable's on a deliverable it did not capture fresh, SMD-3896 PR 3 review pass 1) found one and
 * wrote nothing, the standing record read back, which may not be the one it would have written.
 */
export type SupportWrite =
  | { ok: true; unchanged: false; facetId: string; replacedFacetId: string | null; entries: number; sets: number; state: SupportState; fallen: FallenSource[]; thoughtMoved: boolean }
  | { ok: true; unchanged: true; leftAsItIs?: true; facetId: string; state: SupportState; fallen: FallenSource[]; thoughtMoved: boolean }
  | { ok: false; error: "BAD_RECORD"; reason: string }
  | { ok: false; error: "SELF_REFERENCE" | "THOUGHT_NOT_FOUND" | "CONCURRENT_RECORD" }
  | { ok: false; error: "FORGOTTEN"; forgottenAt: string | null }
  | { ok: false; error: "THOUGHT_MOVED"; fingerprint: string; now: string }
  | { ok: false; error: "SOURCE_NOT_FOUND"; sources: { sourceId: string; forgotten: boolean }[] }
  | { ok: false; error: "SOURCE_MOVED"; sources: { sourceId: string; fingerprint: string; now: string }[] }
  /**
   * The server's, not 173's (review pass 1): the write gave no answer this server reads. The thought's own write
   * stands; `reason` says why as one of the server's words (SupportFault), never the database's text. Retryable for
   * store_fault alone (review pass 2): the other three stay until an operator acts, and the record sent again meanwhile
   * fails the same way. `readFailed` is the server's too, capture_deliverable's alone (SMD-3896 PR 3 review pass 3):
   * its read of the record standing raised, so no write was tried.
   */
  | { ok: false; error: "UNAVAILABLE"; retryable: boolean; reason: SupportFault; readFailed?: true };

/**
 * Why a support write raised, as a word a value carries (render.ts's guard keeps a token and nulls a sentence; the
 * reply's text says each in words): an answer of a shape this server does not read, a brain with no record_support
 * (before 173), a role without the support grant group, or any other fault of the store's, its log saying which.
 */
export type SupportFault = "answer_unread" | "no_record_support" | "no_support_grant" | "store_fault";

/**
 * Why a support write raised, as the server's word for it: never the database's text, which may quote the record.
 * capture_deliverable reads the standing record before it writes one (SMD-3896 PR 3 review pass 2), so a brain with no
 * support_of is read as one with no record_support: 173 is not applied; and a support_of answer this server does not
 * read is answer_unread, as record_support's is (review pass 3: read as a store's fault, it was called retryable and
 * failed the same way every time).
 */
function supportFault(e: unknown): SupportFault {
  if (/^(record_support|support_of) answered/.test(String((e as Error)?.message ?? ""))) return "answer_unread";
  if (missingFunction(e, "record_support") || missingFunction(e, "support_of")) return "no_record_support";
  if (sqlState(e) === "42501") return "no_support_grant";
  return "store_fault";
}

/**
 * A support write that raised beside a write that landed, as the value UNAVAILABLE (review pass 1): its reason a word
 * of the server's, retryable for a store's fault alone (review pass 2). The server's writeSupport and the db/ workers'
 * writes (SMD-3896 PR 3) turn a raise into this; each says the error itself in its own log. `read` is
 * capture_deliverable's read of the standing record raising, no write tried (review pass 3): the value says
 * `readFailed`, so its words say a read failed.
 */
export function supportUnavailable(e: unknown, read = false): Extract<SupportWrite, { error: "UNAVAILABLE" }> {
  const reason = supportFault(e);
  return { ok: false, error: "UNAVAILABLE", retryable: reason === "store_fault", reason, ...(read ? { readFailed: true as const } : {}) };
}

/** Who wrote a record, as record_support stamped it from the key (a raw writer's is what it said: each field held to its type). */
type SupportWriter = { name?: string; agentId?: string; kind?: string; trust?: string; scope?: string };
/** One entry of a thought's support as support_of reads it: the source, how it bears, its set (null: in none) and its state now. */
type SupportEntry = { sourceId: string; relation: SupportRelation; set: number | null; sourceState: SourceState };
/** thought_support's value: a thought's support one level deep, or that it is no thought (forgotten, where the ledger says so). */
export type SupportRead =
  | {
      found: true; thoughtId: string; origin: SupportOrigin; state: SupportState; coverage: (typeof SUPPORT_COVERAGE)[number];
      /** The thought's text has moved since its record was written; null without a record. */
      thoughtMoved: boolean | null;
      entries: SupportEntry[];
      sets: { set: number; standing: boolean; entries: number }[];
      /** The record's facet, its writer, recipe and time: null without a record. */
      facetId: string | null; writer: SupportWriter | null; recipe: { model: string; promptVersion: string } | null; writtenAt: string | null;
      /**
       * Each standing source's acquisition and upstream entries (SMD-3895 PR 3, migration 191), read in the same
       * statement; null on a brain before 191. Only on the thought_support read (supportOf with `provenance`).
       */
      provenance?: ThoughtProvenanceRead;
    }
  | { found: false; forgotten?: true };
/** One thought resting on a source, as support_dependents reads it: through its record (with the relation and set) or its derived_from. */
export type SupportDependent = { thoughtId: string; origin: "support" | "derived_from"; relation: SupportRelation; set: number | null; facetId: string | null };

const obj = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const word = <T extends string>(words: readonly T[], v: unknown): T | undefined => (typeof v === "string" && (words as readonly string[]).includes(v) ? (v as T) : undefined);
const whole = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function fallenOf(v: unknown, what: string): FallenSource[] {
  if (!Array.isArray(v)) throw new Error(`${what} answered no fallen list this server reads`);
  return v.map((f) => {
    const o = obj(f);
    const state = word(SOURCE_STATES, o?.source_state);
    if (!o || typeof o.source_id !== "string" || !state || (o.superseded_by != null && typeof o.superseded_by !== "string")) throw new Error(`${what} answered a fallen source this server cannot read`);
    return { sourceId: o.source_id, sourceState: state, ...(typeof o.superseded_by === "string" ? { supersededBy: o.superseded_by } : {}) };
  });
}

/** 173's record_support answer as a SupportWrite; a shape or a word it does not name throws, naming the call and nothing of the record. */
export function normaliseSupportWrite(r: unknown, what: string): SupportWrite {
  const o = obj(r);
  if (!o) throw new Error(`${what} answered no envelope this server reads`);
  if (o.ok === true) {
    const state = word(SUPPORT_STATES, o.state);
    if (typeof o.id !== "string" || !state || state === "unknown" || typeof o.thought_moved !== "boolean") throw new Error(`${what} answered a record this server cannot read`);
    const fallen = fallenOf(o.fallen, what);
    if (o.unchanged === true) return { ok: true, unchanged: true, facetId: o.id, state, fallen, thoughtMoved: o.thought_moved };
    const entries = whole(o.entries), sets = whole(o.sets);
    if (entries === undefined || sets === undefined || (o.replaced != null && typeof o.replaced !== "string")) throw new Error(`${what} answered a record this server cannot read`);
    return { ok: true, unchanged: false, facetId: o.id, replacedFacetId: text(o.replaced) ?? null, entries, sets, state, fallen, thoughtMoved: o.thought_moved };
  }
  if (o.ok !== false) throw new Error(`${what} answered no envelope this server reads`);
  switch (o.error) {
    case "BAD_RECORD": if (typeof o.reason === "string") return { ok: false, error: "BAD_RECORD", reason: o.reason }; break;
    case "SELF_REFERENCE": case "THOUGHT_NOT_FOUND": case "CONCURRENT_RECORD": return { ok: false, error: o.error };
    case "FORGOTTEN": return { ok: false, error: "FORGOTTEN", forgottenAt: o.forgotten_at == null ? null : isoTimestamp(o.forgotten_at) };
    case "THOUGHT_MOVED": if (typeof o.fingerprint === "string" && typeof o.now === "string") return { ok: false, error: "THOUGHT_MOVED", fingerprint: o.fingerprint, now: o.now }; break;
    case "SOURCE_NOT_FOUND": {
      const sources = Array.isArray(o.sources) ? o.sources.map(obj) : undefined;
      if (sources?.length && sources.every((s) => s && typeof s.source_id === "string" && typeof s.forgotten === "boolean")) {
        return { ok: false, error: "SOURCE_NOT_FOUND", sources: sources.map((s) => ({ sourceId: s!.source_id as string, forgotten: s!.forgotten as boolean })) };
      }
      break;
    }
    case "SOURCE_MOVED": {
      const sources = Array.isArray(o.sources) ? o.sources.map(obj) : undefined;
      if (sources?.length && sources.every((s) => s && typeof s.source_id === "string" && typeof s.fingerprint === "string" && typeof s.now === "string")) {
        return { ok: false, error: "SOURCE_MOVED", sources: sources.map((s) => ({ sourceId: s!.source_id as string, fingerprint: s!.fingerprint as string, now: s!.now as string })) };
      }
      break;
    }
  }
  throw new Error(`${what} answered a refusal this server does not read`);
}

/**
 * A support write as a db/ worker's log line says it (SMD-3896 PR 3): written (replacing a record or not) or unchanged,
 * with the state it reads; or not written, with record_support's code, and a shape's rule beside BAD_RECORD or the
 * sources beside SOURCE_NOT_FOUND and SOURCE_MOVED. A reply's words are render.ts's. A `leftAsItIs` answer is
 * capture_deliverable's alone, which no db/ writer gets, so it is not said here (review pass 2).
 */
export function supportSaid(s: SupportWrite): string {
  if (s.ok) {
    const fallen = s.fallen.length ? `, ${s.fallen.length} of its sources fallen already` : "";
    return `${s.unchanged ? "unchanged" : s.replacedFacetId ? `written, replacing ${s.replacedFacetId}` : "written"} (${s.facetId}); it reads ${s.state}${fallen}${s.thoughtMoved ? "; the thought's text moved while it was written" : ""}`;
  }
  const detail = s.error === "BAD_RECORD" ? `: ${s.reason}` : s.error === "SOURCE_NOT_FOUND" || s.error === "SOURCE_MOVED" ? `: ${s.sources.map((x) => x.sourceId).join(", ")}` : s.error === "UNAVAILABLE" ? `: ${s.reason}` : "";
  return `not written (${s.error}${detail})`;
}

/**
 * A support write as a db/ worker's tally counts it (SMD-3896 PR 3): `written`, `unchanged`, `refused <code>`
 * (record_support's refusal, the record's own) or `not written <reason>` (a raise, UNAVAILABLE's reason). Board-sync's
 * pass report and the importer's run count by it alike.
 */
export function supportCounted(s: SupportWrite): string {
  return s.ok ? (s.unchanged ? "unchanged" : "written") : s.error === "UNAVAILABLE" ? `not written ${s.reason}` : `refused ${s.error}`;
}

/** A record's writer, each field kept where it is a string: a raw writer's object is what it said (173's header). */
function writerOf(v: unknown): SupportWriter | null {
  const o = obj(v);
  if (!o) return null;
  const pick = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  const w = { name: pick("name"), agentId: pick("agent_id"), kind: pick("kind"), trust: pick("trust"), scope: pick("scope") };
  return Object.fromEntries(Object.entries(w).filter(([, x]) => x !== undefined)) as SupportWriter;
}

/** 173's support_of answer as a SupportRead: NULL is no thought, {forgotten: true} one forgotten; a word it does not name throws. */
export function normaliseSupportOf(r: unknown, what: string): SupportRead {
  if (r === null || r === undefined) return { found: false };
  const o = obj(r);
  if (o && o.forgotten === true && Object.keys(o).length === 1) return { found: false, forgotten: true };
  const origin = word(SUPPORT_ORIGINS, o?.origin), state = word(SUPPORT_STATES, o?.state), coverage = word(SUPPORT_COVERAGE, o?.coverage);
  if (!o || typeof o.thought_id !== "string" || !origin || !state || !coverage || !Array.isArray(o.entries) || !Array.isArray(o.sets)
      || (o.thought_moved !== null && typeof o.thought_moved !== "boolean") || (o.facet_id !== null && typeof o.facet_id !== "string")) {
    throw new Error(`${what} answered a support this server cannot read`);
  }
  const entries = o.entries.map((e) => {
    const x = obj(e);
    const relation = word(SUPPORT_RELATIONS, x?.relation), sourceState = word(SOURCE_STATES, x?.source_state);
    if (!x || typeof x.source_id !== "string" || !relation || !sourceState || (x.set !== null && whole(x.set) === undefined)) throw new Error(`${what} answered an entry this server cannot read`);
    return { sourceId: x.source_id, relation, set: x.set === null ? null : whole(x.set)!, sourceState };
  });
  const sets = o.sets.map((s) => {
    const x = obj(s);
    const set = whole(x?.set), n = whole(x?.entries);
    if (!x || set === undefined || n === undefined || typeof x.standing !== "boolean") throw new Error(`${what} answered a set this server cannot read`);
    return { set, standing: x.standing, entries: n };
  });
  const recipe = obj(o.recipe);
  return {
    found: true, thoughtId: o.thought_id, origin, state, coverage, thoughtMoved: o.thought_moved as boolean | null, entries, sets,
    facetId: o.facet_id as string | null, writer: writerOf(o.writer),
    recipe: recipe && typeof recipe.model === "string" && typeof recipe.prompt_version === "string" ? { model: recipe.model, promptVersion: recipe.prompt_version } : null,
    writtenAt: o.written_at == null ? null : isoTimestamp(o.written_at),
  };
}

/** One of 173's support_dependents rows as a SupportDependent; a word it does not name throws. */
export function normaliseSupportDependent(r: Record<string, unknown>, what: string): SupportDependent {
  const relation = word(SUPPORT_RELATIONS, r.relation), origin = word(["support", "derived_from"] as const, r.origin);
  const set = r.set_no == null ? null : whole(Number(r.set_no));
  if (typeof r.thought_id !== "string" || !relation || !origin || set === undefined || (r.facet_id != null && typeof r.facet_id !== "string")) throw new Error(`${what} answered a dependent this server cannot read`);
  return { thoughtId: r.thought_id, origin, relation, set, facetId: (r.facet_id as string | null) ?? null };
}
