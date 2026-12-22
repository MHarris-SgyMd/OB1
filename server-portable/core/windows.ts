// The valid window on each result (SMD-2011 PR 2a): search_thoughts', search_thoughts_keyword's, list_thoughts' and
// fetch's results each carry `window`, {from, until, closedBy}, as migration 183's ob1_windows_of reads it, the rule
// thought_validity writes out too (test-schema [166] holds the two to one answer). `from` is the thought's
// valid_from, else its created_at (Work 6's default, said where the window is read); `until` is when it stopped
// holding, null while open; `closedBy` is the earliest-starting thought whose supersedes names it, the one the close
// was taken from (179's ob1_window_close_of), not 068's newest, which `supersededBy` names. The default read labels a
// closed window and keeps the thought (SMD-2011, decided 2026-10-13); PR 2b's valid_now and valid_at filter by it on
// request.
//
// The window is sleep's window pass's (179): it closes at the pass after a pointer moves, so a thought superseded
// since the last pass reads `supersededBy` with an open window until the next, and one whose pointer was cleared
// reads a closed window with no `closedBy`.
//
// Best-effort, as the other labels are: a read that fails (a brain before 183 among them) gives every result
// `window: null`, and the log says why, once a reason until a read succeeds. It labels and never ranks.

import { labelReadAgain, labelUnreadOnce, type ThoughtStore, type ThoughtWindow } from "../store.ts";
import { faultCode, faultMessage } from "../sqlstate.ts";

/** The log's key for a failed window read: once a reason (store.ts's labelUnreadOnce). */
export const WINDOW_LABEL = "window";

/** Per id asked, lower-cased, its window; null when the read failed. A thought absent from a read that did not fail went. */
export async function windowsOf(store: Pick<ThoughtStore, "windowsAmong">, rows: readonly { id: string }[]): Promise<Record<string, ThoughtWindow> | null> {
  if (rows.length === 0) return {};
  try {
    const windows = await store.windowsAmong(rows.map((r) => r.id));
    labelReadAgain(WINDOW_LABEL);
    return windows;
  } catch (e) {
    const code = faultCode(e), message = faultMessage(e);
    if (labelUnreadOnce(WINDOW_LABEL, `${code}: ${message.slice(0, 80)}`)) console.error(`window: the valid window read failed (${code}): ${message.slice(0, 200)}; results carry window: null`);
    return null;
  }
}

/** A result's `window`: null where the read failed or the thought went between the two reads. */
export const windowLabel = (all: Record<string, ThoughtWindow> | null, id: string): { window: ThoughtWindow | null } =>
  ({ window: all?.[id.toLowerCase()] ?? null });
