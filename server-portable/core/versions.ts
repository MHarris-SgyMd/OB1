// The version on each hit (SMD-3900 PR 2): search_thoughts', list_thoughts' and fetch's results each carry the version
// they were read at, so a client can hold it and give it to revalidate before a consequential step (PR 1). A version is
// what revalidate compares, read as 165's thought_validity reads it: the content fingerprint (the stored key, else the
// text's) and the seq of the newest event in the thought's audit log. One read for a page, after the page's own, and
// only for a row whose text and metadata are still the page's (store.ts's thoughtVersions): a row moved between the
// two reads carries none, so no client holds a version newer than what it read. plan_context's hits carry none
// (SMD-5233), nor do search_thoughts_keyword's: the maintainer named these three reads (2026-12-18).
//
// Best-effort, as the other labels are: a read that fails gives every result `version: null`, and the log says why,
// once a reason until a read succeeds. It labels and never ranks.

import { labelReadAgain, labelUnreadOnce, type ThoughtStore, type VersionAsk } from "../store.ts";
import { faultCode, faultMessage } from "../sqlstate.ts";

/**
 * A result's version: its fingerprint, its newest audit seq (null where its log holds no event, and where the log
 * could not be read), and `auditUnread`, true where the log could not be read, so the seq says nothing and a client
 * gives revalidate the fingerprint alone.
 */
export type HitVersion = { fingerprint: string; seq: number | null; auditUnread: boolean };
/** The log's key for a failed version read: once a reason (store.ts's labelUnreadOnce). */
export const VERSION_LABEL = "version";

/**
 * Per row asked, its version where the read gave one; null when the read failed. A row absent from a read that did
 * not fail moved, or went, between the page's read and this one.
 */
export async function versionsOf(store: Pick<ThoughtStore, "thoughtVersions">, rows: readonly VersionAsk[]): Promise<Record<string, HitVersion> | null> {
  if (rows.length === 0) return {};
  try {
    const { versions, auditUnread } = await store.thoughtVersions(rows);
    labelReadAgain(VERSION_LABEL);
    return Object.fromEntries(Object.entries(versions).map(([id, v]) => [id, { fingerprint: v.fingerprint, seq: v.seq, auditUnread }]));
  } catch (e) {
    const code = faultCode(e), message = faultMessage(e);
    if (labelUnreadOnce(VERSION_LABEL, `${code}: ${message.slice(0, 80)}`)) console.error(`version: the versions read failed (${code}): ${message.slice(0, 200)}; results carry version: null`);
    return null;
  }
}

/** A result's `version`: null where the read failed, or where the row moved or went between the two reads. */
export const versionLabel = (all: Record<string, HitVersion> | null, id: string): { version: HitVersion | null } =>
  ({ version: all?.[id.toLowerCase()] ?? null });
