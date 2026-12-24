/**
 * reading.ts — the shape of a run's report as it is kept beside its record, and what is read for it besides the
 * record (SMD-4091 PR 2; docs/agent-runner.md, step 10 and "Secrets and records"). report.ts makes a report of a run
 * whenever it is asked, from the record and GitHub as they are then. The runner keeps one in the run's own directory
 * too, `runs/<run>/report.json` (report.ts `keepReading`): what it knew of the run when it last wrote.
 *
 *   - `Reading` is the file: report.ts's own report of the run, key for key, when it was made and at which moment.
 *   - `usageOf` adds what no record holds: the token counts of each `result` event in the sessions' kept output, as
 *     Claude Code wrote them, with nothing added up.
 *   - `readReading` reads the file back, and `shownReading` gives what of it the report command prints.
 *
 * The file holds computed fields and the runner's own words, as a record does: no finding's text, no command, no model
 * output. `findingsText` names the kept file that has the review's words: the review's own output. Nothing here
 * leaves the Mac: capturing a run's report on stable is SMD-5297's.
 *
 * This module takes no value from report.ts, which imports it: the two load in either order.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { shownText } from "./guard.ts";
import { reportFile, streamFile } from "./record.ts";
import type { Report } from "./report.ts";

/** The sessions whose output a run keeps (session.ts: `record/stream-<role>.jsonl`). */
const ROLES = ["worker", "review"] as const;

type Counts = { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null };

/**
 * One `result` event of a session's kept output: what Claude Code says the session used. `usage` is the event's own
 * `usage` object and `models` its `modelUsage`, each count null where the event gives none. Claude Code's
 * documentation says a resumed session's cost and per-model counts include what the session spent before the resume,
 * and that `usage` counts the call's own main loop alone. For cost the runner already counts so (run.ts
 * `recordSession` subtracts the first run's); for the token counts it is not measured on the runner's pinned version,
 * so nothing here is summed: a worker that was resumed, and a review that read twice, each have two entries, given as
 * they stand. A session that ended with no result event has none.
 */
export type Usage = {
  role: (typeof ROLES)[number];
  /** Which `result` event of that role's output this is, from 1: a resume appends a second to the same file. */
  nth: number;
  costUsd: number | null;
  turns: number | null;
  usage: Counts;
  models: (Counts & { model: string; costUsd: number | null })[];
};

/** Said in every kept report beside its counts, so the file reads by itself. */
export const USAGE_NOTE = "Each entry is one result event of a session's kept output, as Claude Code wrote it, by role and in order: an entry with nth 2 is the worker's resume or the review's second read. Nothing is added up. A second entry's cost is the session's total since its first run, which the run's own cost (costUsd in its report) already allows for. Claude Code's documentation says the per-model counts are totals in the same way; for the token counts that is not measured on this runner's pinned version. A session that ended with no result event has no entry.";

/**
 * The file a review's findings are kept in as the review wrote them, by its name from the run's directory: the review
 * session's own output. A published run's `pr-body.md` is not it (review pass 1): the body gives the findings as
 * published, each masked and cut, withheld when the secret scan flags one, and left out whole when the body is too
 * large for GitHub.
 */
export const FINDINGS_FILE = "record/stream-review.jsonl";

/** One reading of a run: report.ts's report of it, when it was made and at which moment, and whether GitHub was read for it. */
export type Reading = {
  v: 1;
  madeAt: string;
  /** `end`: the live run, as it ended (live.ts). `step 0`: a tick's reconcile, after it handled the run, or for a finished run whose report it makes again (reconcile.ts `keepReport`). */
  at: "end" | "step 0";
  /** Whether GitHub was read for this reading and gave the PR. False does not mean the report holds none of GitHub's words: those of a PR that merged or closed are kept in the record (`kept`) and read from there. */
  github: boolean;
  report: Report;
  usage: Usage[];
  /** What of the sessions' kept output couldn't be read for `usage`, in the runner's words. */
  usageUnread: string[];
  usageNote: string;
  /** The file beside the record that holds the review's findings as the review wrote them (`FINDINGS_FILE`), when it is there; null for a run whose review kept no output. */
  findingsText: typeof FINDINGS_FILE | null;
};

/** The most of one session's kept output that is read for its `result` events: past it the file is named as unread. */
export const STREAM_MAX_BYTES = 64 * 1024 * 1024;
/** The most `result` events taken from one role's output, and the most models from one event: a run has at most two of the first and one or two of the second. */
export const EVENTS_MAX = 20;
export const MODELS_MAX = 10;
/** The most of a kept report that is read back. */
const READING_MAX_BYTES = 8 * 1024 * 1024;

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/** A string from disk, or none: anything else is no word (String() of an object can throw). */
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const object = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** A regular file's text, read through no link and without waiting on what is no file; `unread` says why not, null when it just isn't there. */
function regularText(path: string, maxBytes: number): { text: string } | { unread: string | null } {
  let fd: number;
  try {
    // A name that is a pipe or a link is never opened to read: a pipe would hold the reader (SMD-5238).
    if (!lstatSync(path).isFile()) return { unread: "is not a regular file" };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return { unread: (e as NodeJS.ErrnoException)?.code === "ENOENT" ? null : "couldn't be opened" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { unread: "is not a regular file" };
    if (st.size > maxBytes) return { unread: `is over ${Math.floor(maxBytes / (1024 * 1024))} MB` };
    return { text: readFileSync(fd, "utf8") };
  } catch {
    return { unread: "couldn't be read" };
  } finally {
    closeSync(fd);
  }
}

/**
 * The `result` events of a run's kept output, by role and in order (`Usage`). session.ts appends each line of a
 * session's output to its role's file before it reads it, and a resumed session appends to the same file, so a file
 * may hold two. The files are read as they are, with no change to session.ts. A file that isn't there gives nothing
 * and is no fault: the session never started.
 */
export function usageOf(dir: string, maxBytes: number = STREAM_MAX_BYTES): { usage: Usage[]; unread: string[] } {
  const usage: Usage[] = [];
  const unread: string[] = [];
  for (const role of ROLES) {
    const got = regularText(streamFile(dir, role), maxBytes);
    if ("unread" in got) {
      if (got.unread !== null) unread.push(`record/stream-${role}.jsonl ${got.unread}`);
      continue;
    }
    let nth = 0;
    let more = 0;
    for (let from = 0; from < got.text.length; ) {
      const nl = got.text.indexOf("\n", from);
      const end = nl < 0 ? got.text.length : nl;
      const line = got.text.slice(from, end);
      from = end + 1;
      // Cheap before the parse: a session's output is mostly long lines that are no result.
      if (!line.includes('"result"')) continue;
      let ev: Record<string, unknown>;
      try {
        ev = object(JSON.parse(line));
      } catch {
        continue;
      }
      if (ev.type !== "result") continue;
      if (++nth > EVENTS_MAX) {
        more++;
        continue;
      }
      const u = object(ev.usage);
      const models = Object.entries(object(ev.modelUsage)).slice(0, MODELS_MAX).map(([model, v]) => {
        const m = object(v);
        return { model: shownText(model, 80), inputTokens: count(m.inputTokens), outputTokens: count(m.outputTokens), cacheReadTokens: count(m.cacheReadInputTokens), cacheWriteTokens: count(m.cacheCreationInputTokens), costUsd: count(m.costUSD) };
      });
      usage.push({ role, nth, costUsd: count(ev.total_cost_usd), turns: count(ev.num_turns), usage: { inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens), cacheReadTokens: count(u.cache_read_input_tokens), cacheWriteTokens: count(u.cache_creation_input_tokens) }, models });
    }
    if (more > 0) unread.push(`record/stream-${role}.jsonl has ${more} result event(s) past the first ${EVENTS_MAX}, not listed`);
  }
  return { usage, unread };
}

/** Where the review's findings are kept as the review wrote them, by name from the run's directory (`Reading.findingsText`). */
export function findingsTextOf(dir: string): Reading["findingsText"] {
  const isFile = (p: string): boolean => {
    try {
      return lstatSync(p).isFile();
    } catch {
      return false;
    }
  };
  return isFile(streamFile(dir, "review")) ? FINDINGS_FILE : null;
}

/**
 * The reading kept beside a record, as it was written; null when none is there or it isn't one the runner writes. For
 * telling whether a new reading says more (`sameSaid`) and whether a finished run's kept one is behind (reconcile.ts
 * `finishedReportBehind`), never for printing: `shownReading` is for that.
 */
export function readReading(dir: string): Reading | null {
  const got = regularText(reportFile(dir), READING_MAX_BYTES);
  if ("unread" in got) return null;
  try {
    const v = JSON.parse(got.text) as Reading;
    return typeof v === "object" && v !== null && v.v === 1 && typeof v.report === "object" && v.report !== null && Array.isArray(v.usage) && Array.isArray(v.usageUnread) ? v : null;
  } catch {
    return null;
  }
}

/** Whether two readings say the same of the run, whenever each was made, at whichever moment, with GitHub read or not. */
export const sameSaid = (a: Reading, b: Reading): boolean => {
  const said = (x: Reading): string => JSON.stringify([x.report, x.usage, x.usageUnread, x.findingsText]);
  return said(a) === said(b);
};

/** What the report command gives of a kept reading: when and how it was made, the usage, and where the findings' text is. Its report is not repeated: the command makes its own. */
export type ShownReading = Pick<Reading, "madeAt" | "at" | "github" | "usage" | "usageUnread" | "findingsText">;

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The kept reading of the run at `dir` for printing, or null when there is none. A kept report is JSON from disk, so
 * each field is taken only in the shape the runner writes it, and each string shown printable on one line: nothing a
 * file holds can write to the terminal.
 */
export function shownReading(dir: string): ShownReading | null {
  const v = readReading(dir);
  if (v === null) return null;
  const counts = (c: unknown): Counts => {
    const o = object(c);
    return { inputTokens: count(o.inputTokens), outputTokens: count(o.outputTokens), cacheReadTokens: count(o.cacheReadTokens), cacheWriteTokens: count(o.cacheWriteTokens) };
  };
  const usage = v.usage.slice(0, ROLES.length * EVENTS_MAX).flatMap((x): Usage[] => {
    const e = object(x);
    const role = ROLES.find((r) => r === e.role);
    if (role === undefined) return [];
    const models = (Array.isArray(e.models) ? e.models : []).slice(0, MODELS_MAX).map((m) => ({ model: shownText(text(object(m).model), 80), ...counts(m), costUsd: count(object(m).costUsd) }));
    return [{ role, nth: count(e.nth) ?? 0, costUsd: count(e.costUsd), turns: count(e.turns), usage: counts(e.usage), models }];
  });
  return {
    madeAt: typeof v.madeAt === "string" && ISO_Z.test(v.madeAt) ? v.madeAt : "",
    at: v.at === "end" ? "end" : "step 0",
    github: v.github === true,
    usage,
    usageUnread: v.usageUnread.filter((x): x is string => typeof x === "string").slice(0, 10).map((x) => shownText(x, 200)),
    findingsText: v.findingsText === FINDINGS_FILE ? FINDINGS_FILE : null,
  };
}
