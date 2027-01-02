// The derivation read (SMD-3895 PR 3): migration 191's thought_provenance as the store's value. It is read in the
// statement that reads support_of (its entries' sources) or thought_impact (its page's thought rows), so each answer and
// its provenance read one snapshot, and thought_support and thought_impact carry it as `provenance`. The database
// decides every rule — which acquisition is a thought's (the newest declared, flagged when a later event changed the
// text: the maintainer, 2026-12-30), which entries are listed and marked, how many — and this reader holds its jsonb to
// the shapes the server shows, an answer that is not one thrown by name, as upstreams.ts's readers are.

import { isRecord } from "./is-record.ts";
import { missingFunction } from "./sqlstate.ts";
import { isoTimestamp, UUID_RE } from "./store.ts";
import { normaliseUpstreamEntry, type UpstreamEntry } from "./upstreams.ts";

/** How a thought's content was obtained (188's words). */
const ACQUISITIONS = ["observed", "reported", "copied", "inferred", "unknown"] as const;

/**
 * One thought's provenance. `acquisition`: the one its newest audit event declared, when, and whether a later event
 * changed its text (the word may then describe an earlier text); null where no event declared one. `upstreams`: its open
 * entries and those marked unavailable, in the order written, the first 20 (null where the server's role cannot read
 * thought_upstreams), and `moreUpstreams` how many past them (null likewise).
 */
export type ThoughtProvenance = {
  acquisition: { word: (typeof ACQUISITIONS)[number]; declaredAt: string; textChangedSince: boolean } | null;
  upstreams: UpstreamEntry[] | null;
  moreUpstreams: number | null;
};
/**
 * thought_provenance's answer: each standing thought asked about, by id (one that is no standing thought has no key;
 * past the first 1000 in the order asked none, `moreThoughts` counting them: review pass 2),
 * and whether the server's role read the upstream entries (SELECT on thought_upstreams, and on thought_sources and
 * thought_forgotten, which the marks read) and the acquisitions (thought_audit): a role that cannot read one gets it
 * null for every thought, not a refusal. Null on a read where the brain has no migration 191.
 */
export type ThoughtProvenanceRead = { upstreamsRead: boolean; acquisitionRead: boolean; moreThoughts: number; thoughts: Record<string, ThoughtProvenance> } | null;

const fail = (what: string, why: string): never => { throw new Error(`${what} answered ${why}`); };

/** 191's answer read; a shape or a word it does not name throws, naming the call. */
export function normaliseThoughtProvenance(r: unknown, what: string): Exclude<ThoughtProvenanceRead, null> {
  if (!isRecord(r) || typeof r.upstreams_read !== "boolean" || typeof r.acquisition_read !== "boolean" || !isRecord(r.thoughts)
      || !Number.isSafeInteger(r.more_thoughts) || (r.more_thoughts as number) < 0) return fail(what, "no provenance this server reads");
  const read = r.upstreams_read, acqRead = r.acquisition_read;
  const thoughts: Record<string, ThoughtProvenance> = {};
  for (const [id, v] of Object.entries(r.thoughts)) {
    if (!UUID_RE.test(id) || !isRecord(v)) return fail(what, "a thought's provenance this server cannot read");
    const a = v.acquisition;
    let acquisition: ThoughtProvenance["acquisition"] = null;
    if (a !== null && !acqRead) return fail(what, "an acquisition at odds with its acquisition_read");
    if (a !== null) {
      if (!isRecord(a) || !(ACQUISITIONS as readonly unknown[]).includes(a.word) || a.declared_at == null || typeof a.text_changed_since !== "boolean") return fail(what, "an acquisition this server cannot read");
      acquisition = { word: a.word as (typeof ACQUISITIONS)[number], declaredAt: isoTimestamp(a.declared_at), textChangedSince: a.text_changed_since };
    }
    // Entries and their count are both there or both null, as the role's grant reads them.
    const upstreams = v.upstreams === null ? null : Array.isArray(v.upstreams) ? v.upstreams.map((e) => normaliseUpstreamEntry(e, what)) : fail(what, "no entry list this server reads");
    const more = v.more_upstreams === null ? null : Number.isSafeInteger(v.more_upstreams) && (v.more_upstreams as number) >= 0 ? v.more_upstreams as number : fail(what, "no count this server reads");
    if ((upstreams === null) !== !read || (more === null) !== !read) return fail(what, "entries at odds with its upstreams_read");
    thoughts[id.toLowerCase()] = { acquisition, upstreams, moreUpstreams: more };
  }
  return { upstreamsRead: read, acquisitionRead: acqRead, moreThoughts: r.more_thoughts as number, thoughts };
}

/**
 * Whether a read raised because the brain has no thought_provenance (before 191), or not the helper it calls (a 191
 * applied in part, which preflight's derivation read row fails): the read is then made without it.
 */
export const noThoughtProvenance = (e: unknown): boolean => missingFunction(e, "thought_provenance") || missingFunction(e, "ob1_thought_acquisition");
