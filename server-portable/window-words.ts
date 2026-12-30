// What a thought's valid window says at an instant (SMD-2011), in one place for every surface that marks it: the MCP
// text's `⚠ Expired` lines, the title marks of `fetch` and `search`, plan_context's hits, and the operator GUI's pages
// (SMD-5728). It imports nothing at run time: the GUI's build copies it by name (Dockerfile's dashboard-build stage,
// held by test-server [36h]).

import type { ThoughtWindow } from "./store.ts";

/**
 * Whether a window's end has come: a time at or before now; `infinity`, never; `-infinity`, always. A time the guard
 * admits that JavaScript cannot read (a five-digit year unsigned, an hours-only offset) is not ended (SMD-2011 PR 2a's
 * review pass 2: it read as ended, so a far end printed Expired).
 */
export const windowEnded = (until: string, now: number): boolean => {
  if (until === "-infinity") return true;
  const at = Date.parse(until);
  return until !== "infinity" && !Number.isNaN(at) && at <= now;
};

/** Whether a window's stated start is still ahead of the clock. */
export const startsLater = (w: ThoughtWindow, now: number): boolean => w.fromStated === true && w.from !== null && !windowEnded(w.from, now);

/** What a window says that a reader should be told: that it ended, that an end is still to come, or that a stated start is. */
export type WindowMark = { word: "expired" | "valid until" | "valid from"; at: string; until?: string };

/**
 * The mark of a window at `now`; null for one that began and is open, which says nothing. A start still to come is said
 * first, with the end where there is one: a fact superseded before it began ends where it starts, and holds at no time
 * (review pass 1: the end was dropped, so such a fact read as one that will hold).
 */
export function windowMark(w: ThoughtWindow, now: number = Date.now()): WindowMark | null {
  if (startsLater(w, now)) return { word: "valid from", at: w.from!, ...(w.until === null ? {} : { until: w.until }) };
  if (w.until === null) return null;
  return { word: windowEnded(w.until, now) ? "expired" : "valid until", at: w.until };
}
