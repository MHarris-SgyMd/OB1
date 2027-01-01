// What correcting a thought touches (SMD-3897 PR 2): migration 177's thought_impact as the store's value. The database
// walks and orders every row and decides every rule — which edges are followed, which records are read, what a version
// is, where a page ends — and this reader holds its jsonb to the shapes the server shows, an answer that is not one
// thrown by name, as support.ts's readers are: the server never passes on a word it was not told of. The cursor a
// caller sees is core/list-cursor.ts's, which binds 177's key to its walk (core/impact.ts).

import { isRecord } from "./is-record.ts";
import type { ThoughtProvenanceRead } from "./thought-provenance.ts";
import { PASS_KEY_CHARS } from "./pass-key.ts";
import { UUID_RE } from "./store.ts";

/** What depends on the thought: an open item raised from a thought walked, a thought resting on one, a judged relation or thread edge of the root, a lineage row's artifact. */
export const IMPACT_CLASSES = ["item", "thought", "relation", "artifact"] as const;
export type ImpactClass = (typeof IMPACT_CLASSES)[number];
/** Why the walk stopped short: none (it read everything it may), depth (a thought at max_depth has a dependent not walked), work (the work bound reached; rows may follow). */
export const IMPACT_CUTS = ["none", "depth", "work"] as const;
/** The record kinds a role that cannot read their table leaves out (177's `unread`). */
export const IMPACT_UNREAD = ["support", "citation", "relation", "lineage", "item"] as const;
/** An exact entry's version: it rests on the root at the fingerprint asked about (replaced), on the version its source holds now (current), or on an earlier one. */
export const IMPACT_VERSIONS = ["replaced", "current", "earlier"] as const;
/** An open item's statuses (117): the first two live. */
const ITEM_STATUSES = ["open", "proposed", "done", "dropped"] as const;
/** A word 177 names an edge, a kind or a status with: lower-case letters and underscores, as its key's shape holds `via`. */
const WORD = /^[a-z_]{1,64}$/;
/**
 * A fingerprint as the brain's writes store it (016): 64 hex digits. Neither the thought's stored key nor a support
 * entry's `source_fingerprint` is checked by the database past being non-empty text, so a write outside the brain's
 * functions may store any text: such a key reads null, as a pass that is no pass key does, rather than faulting the
 * whole report or passing free text on in the value (review passes 1 and 2). A key in capitals is hex, and kept.
 */
const FINGERPRINT = /^[0-9a-f]{64}$/i;
/**
 * 177's sort key, which its p_after takes: class, settled, depth, dependent, what it rests on, edge, record (or `-`) and
 * set, dot-joined. thought_impact refuses any other shape BAD_CURSOR; the core asks this first, so it never does.
 */
export const IMPACT_KEY = /^[1-4]\.[01]\.[0-9]{2}\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[a-z_]+\.([0-9a-f-]{36}|-)\.[0-9]{3}$/;

/** The walk's bounds as the schema takes them, and as 177 clamps them. */
export const IMPACT_DEPTH_DEFAULT = 5;
export const IMPACT_DEPTH_MAX = 10;
export const IMPACT_WORK_DEFAULT = 10000;
export const IMPACT_WORK_MAX = 10000;
/** Entries a page, as 177 clamps p_limit. */
export const IMPACT_LIMIT_DEFAULT = 100;
export const IMPACT_LIMIT_MAX = 500;

/**
 * One dependency: its class, the level it was found at, the dependent's id (an item's, a thought's, an artifact's) and
 * the thought it rests on, the edge (`via`: support, citation, derived_from or a lineage kind for a thought; origin for
 * an item; the word of a relation; the kind of an artifact), `relation` (a support entry's relation, a citation's
 * stance, an item's status, a relation's side: newer or older), the support set, whether it is exact (a record that
 * names a version), the fingerprint it names, that version's standing, the record it is read from, and for an artifact
 * whether its lineage row is legacy and the pass that produced it. Each null where its class has none.
 */
export type ImpactEntry = {
  class: ImpactClass; depth: number; id: string; restsOn: string; via: string; relation: string | null; set: number | null;
  exact: boolean; fingerprint: string | null; version: (typeof IMPACT_VERSIONS)[number] | null; recordId: string | null;
  legacy: boolean | null; producedBy: string | null;
};
/** The counts over every row of the walk, not the page's: rows, not distinct ids (a thought reached by two edges at its level counts twice). */
export type ImpactCounts = { items: number; liveItems: number; thoughts: number; relations: number; artifacts: number; legacy: number };
/**
 * thought_impact's answer. Found: the root's fingerprint now (null where its stored key is not 64 hex digits), the
 * version asked about (`replaced`, null for none), the bounds as clamped, whether the walk is complete (no cut and
 * nothing unread), its cut, the deepest level a thought was listed at, the thoughts walked, the rows in all and by
 * class, the kinds left unread, the page, and 177's key for the next (null on the last). Not found: an id that is no
 * thought, `forgotten` where the brain forgot it.
 */
export type ImpactRead =
  | {
    found: true; thoughtId: string; fingerprint: string | null; replaced: string | null; maxDepth: number; workCap: number;
    complete: boolean; cut: (typeof IMPACT_CUTS)[number]; reachedDepth: number; visited: number; rows: number;
    counts: ImpactCounts; unread: (typeof IMPACT_UNREAD)[number][]; entries: ImpactEntry[]; next: string | null;
    /** Each standing thought the page lists: its acquisition and upstream entries (SMD-3895 PR 3, migration 191), read in the same statement; null on a brain before 191. */
    provenance?: ThoughtProvenanceRead;
  }
  | { found: false; forgotten: boolean };

const fail = (what: string, why: string): never => { throw new Error(`thought_impact: ${what} ${why}`); };
const count = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : fail(what, "is no count"));
const oneOf = <T extends string>(v: unknown, words: readonly T[], what: string): T => ((words as readonly unknown[]).includes(v) ? v as T : fail(what, `is no word of ${words.join(", ")}`));
const uuid = (v: unknown, what: string): string => (typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : fail(what, "is no uuid"));
const maybe = <T>(v: unknown, read: (x: unknown) => T): T | null => (v === null || v === undefined ? null : read(v));
const word = (v: unknown, what: string): string => (typeof v === "string" && WORD.test(v) ? v : fail(what, "is no word"));
const fingerprint = (v: unknown, what: string): string | null => (typeof v === "string" ? (FINGERPRINT.test(v) ? v : null) : fail(what, "is no text"));
const flag = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : fail(what, "is no boolean"));

function entry(e: unknown, i: number): ImpactEntry {
  if (!isRecord(e)) return fail(`entry ${i}`, "is no object");
  const at = (k: string) => `entry ${i}'s ${k}`;
  const cls = oneOf(e.class, IMPACT_CLASSES, at("class"));
  const via = word(e.via, at("via"));
  // An item's relation is its status, read against 117's four; another class's is a word of its edge's.
  const relation = cls === "item" ? oneOf(e.relation, ITEM_STATUSES, at("relation")) : maybe(e.relation, (x) => word(x, at("relation")));
  const set = maybe(e.set, (x) => (Number.isSafeInteger(x) && (x as number) >= 1 ? x as number : fail(at("set"), "is no set number")));
  // The pass that wrote a lineage row: 061 holds it to non-empty text alone, so one a pass key's characters do not
  // spell is left out (null) rather than passed on raw in the value (review pass 1).
  const producedBy = maybe(e.produced_by, (x) => (typeof x === "string" ? (PASS_KEY_CHARS.test(x) ? x : null) : fail(at("produced_by"), "is no pass")));
  return {
    class: cls, depth: count(e.depth, at("depth")), id: uuid(e.id, at("id")), restsOn: uuid(e.rests_on, at("rests_on")), via, relation, set,
    exact: flag(e.exact, at("exact")), fingerprint: maybe(e.fingerprint, (x) => fingerprint(x, at("fingerprint"))),
    version: maybe(e.version, (x) => oneOf(x, IMPACT_VERSIONS, at("version"))), recordId: maybe(e.record_id, (x) => uuid(x, at("record_id"))),
    legacy: maybe(e.legacy, (x) => flag(x, at("legacy"))), producedBy,
  };
}

/** 177's answer read: NULL is no thought, `{forgotten: true}` a forgotten one; anything else not shaped as the report throws, BAD_CURSOR among it (the core asks the key's shape first). */
export function normaliseImpact(r: unknown): ImpactRead {
  if (r === null || r === undefined) return { found: false, forgotten: false };
  if (!isRecord(r)) return fail("its answer", "is no object");
  if (r.forgotten === true && Object.keys(r).length === 1) return { found: false, forgotten: true };
  if (r.ok === false) return fail("its answer", `is a refusal (${typeof r.error === "string" ? r.error.slice(0, 40) : "no code"})`);
  const c = isRecord(r.counts) ? r.counts : fail("its counts", "are no object");
  if (!Array.isArray(r.unread) || !Array.isArray(r.entries)) return fail("its answer", "has no unread or entries list");
  const next = maybe(r.next, (x) => (typeof x === "string" && IMPACT_KEY.test(x) ? x : fail("its next", "is no key")));
  return {
    found: true, thoughtId: uuid(r.thought_id, "its thought_id"), fingerprint: fingerprint(r.fingerprint, "its fingerprint"),
    replaced: maybe(r.replaced, (x) => fingerprint(x, "its replaced")),
    maxDepth: count(r.max_depth, "its max_depth"), workCap: count(r.work_cap, "its work_cap"), complete: flag(r.complete, "its complete"),
    cut: oneOf(r.cut, IMPACT_CUTS, "its cut"), reachedDepth: count(r.reached_depth, "its reached_depth"), visited: count(r.visited, "its visited"),
    rows: count(r.rows, "its rows"),
    counts: {
      items: count(c.items, "its items count"), liveItems: count(c.live_items, "its live_items count"), thoughts: count(c.thoughts, "its thoughts count"),
      relations: count(c.relations, "its relations count"), artifacts: count(c.artifacts, "its artifacts count"), legacy: count(c.legacy, "its legacy count"),
    },
    unread: r.unread.map((u, i) => oneOf(u, IMPACT_UNREAD, `its unread ${i}`)),
    entries: r.entries.map(entry),
    next,
  };
}
