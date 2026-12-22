// The version on each hit (SMD-3900 PR 2): search_thoughts', list_thoughts' and fetch's results each carry the version
// they were read at, so a client can hold it and give it to revalidate before a consequential step (PR 1). A version is
// what revalidate compares, read as 165's thought_validity reads it: the content fingerprint (the stored key, else the
// text's) and the seq of the newest event in the thought's audit log. One read for a page, after the page's own, and
// only for a row whose text and metadata are still the page's (store.ts's thoughtVersions): a row whose text or
// metadata moved between the two reads carries none, so no client holds a version of a text or metadata it did not
// read. A row written between them and back, or by an event that moves neither, carries the newer seq: still the
// version of what the page shows (review pass 1). A row whose metadata holds a number JavaScript cannot hold exactly
// (an integer past 2^53, a decimal past a double's precision, one past its range) reads as moved at every read, and
// carries none; so does a stored key that is not 64 hex digits, which only a write outside the brain's functions leaves
// and revalidate would refuse, the whole call with it (review pass 1: REST handed it out as it was). plan_context's
// hits carry none (SMD-5233), nor do search's and search_thoughts_keyword's: the maintainer named these three reads
// (2026-12-18).
//
// Best-effort, as the other labels are: a read that fails gives every result `version: null`, and the log says why,
// once a reason until a read succeeds. It labels and never ranks.

import { labelReadAgain, labelUnreadOnce, type ThoughtStore, type VersionAsk } from "../store.ts";
import { faultCode, faultMessage } from "../sqlstate.ts";

/**
 * A result's version: its fingerprint, its newest audit seq (null where its log holds no event, and where the log
 * could not be read), and `auditUnread`, true where the log could not be read, so the seq says nothing: given whole,
 * revalidate compares the fingerprint alone.
 */
export type HitVersion = { fingerprint: string; seq: number | null; auditUnread: boolean };
/** The log's key for a failed version read: once a reason (store.ts's labelUnreadOnce). */
export const VERSION_LABEL = "version";
/** A fingerprint revalidate takes: 64 hex digits, in either case (its input lower-cases them). */
const FINGERPRINT_SHAPE = /^[0-9a-f]{64}$/i;

/**
 * Per row asked, its version where the read gave one; null when the read failed. A row absent from a read that did
 * not fail moved, or went, between the page's read and this one, or holds a key of no fingerprint's shape.
 */
export async function versionsOf(store: Pick<ThoughtStore, "thoughtVersions">, rows: readonly VersionAsk[]): Promise<Record<string, HitVersion> | null> {
  if (rows.length === 0) return {};
  try {
    const { versions, auditUnread } = await store.thoughtVersions(rows);
    labelReadAgain(VERSION_LABEL);
    return Object.fromEntries(Object.entries(versions).filter(([, v]) => FINGERPRINT_SHAPE.test(v.fingerprint)).map(([id, v]) => [id, { fingerprint: v.fingerprint, seq: v.seq, auditUnread }]));
  } catch (e) {
    const code = faultCode(e), message = faultMessage(e);
    if (labelUnreadOnce(VERSION_LABEL, `${code}: ${message.slice(0, 80)}`)) console.error(`version: the versions read failed (${code}): ${message.slice(0, 200)}; results carry version: null`);
    return null;
  }
}

/** A result's `version`: null where the read failed, the row moved or went between the two reads, or its key is no fingerprint. */
export const versionLabel = (all: Record<string, HitVersion> | null, id: string): { version: HitVersion | null } =>
  ({ version: all?.[id.toLowerCase()] ?? null });
