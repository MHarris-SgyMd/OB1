#!/usr/bin/env bun
/**
 * compaction-census.ts — what a compaction hands the next window that has gone stale or is another session's
 * (SMD-5185 PR 1).
 *
 * When a Claude Code session grows long it replaces its context with a prose summary (an entry marked
 * `isCompactSummary`, after a `compact_boundary`). The session-capture hook writes each episode to the brain at
 * that point (SMD-2012, SMD-2013), but nothing reads it back: the next window starts from the summary, and the
 * summary names PRs and claims whose state moves on without it. This census measures how often that happens, on
 * the summaries already on disk and against records, before anything is built to restore context (the spike's
 * measure-first order). It reads files only and prints counts, never a transcript's text.
 *
 *   bun compaction-census.ts --self-check
 *   bun compaction-census.ts --transcripts DIR --projects PREFIX --prs FILE --claims FILE
 *                            [--memory FILE] [--manifest FILE] [--before ISO] [--now ISO] [--restores-since ISO] [--json]
 *
 * Inputs:
 *   --transcripts  Claude Code's projects directory (~/.claude/projects): one directory per working directory,
 *                  each holding a session's transcript as <session id>.jsonl. Read line by line (a transcript can
 *                  be gigabytes); a line that is not JSON is counted and skipped; a symlink or anything else that
 *                  is not a regular file is skipped.
 *   --projects     The checkout's project directory name (`-Users-<you>-Projects-<repo>`): it and its worktrees'
 *                  (`<name>--claude-worktrees-…`) are the census's frame; a sibling (`<name>-attic`) is not.
 *   --prs          `gh pr list --state all --limit 2000 --json number,state,createdAt,mergedAt,closedAt,headRefName`
 *                  as it prints it.
 *   --claims       Claims as list_claims answers them with include_ended (an array, a page, or an array of pages
 *                  walked to the end), or work_claims' rows: what db/claim-report.ts's --from reads.
 *   --manifest     Optional: a file of the transcripts' sizes. Absent, it is written with their sizes now; present,
 *                  each transcript is read only up to its size there, so a rerun reads what the first run read
 *                  (a session can write entries stamped before --before after it).
 *   --memory       Optional: a MEMORY.md index (one `- [title](file.md) — hook` line per memory), for measure 4.
 *                  Copy the memory directory keeping file times (`cp -Rp`): measure 4 dates files by them, and the
 *                  report counts linked files dated after --now, the mark of a copy that didn't.
 *   --before       Only summaries written before this ISO time with its zone (the registration's cut); entries at or
 *                  after it are not read either.
 *   --now          The time measure 4 compares against; unset, the clock. Give the time the dumps were taken.
 *   --restores-since  Optional: measure 6 reads the summaries written at or after this ISO time, the restore hook's
 *                  install (SMD-5217); unset, every summary.
 *
 * A reference, in a summary's text:
 *   a PR       `OB1 PR N` (any N), `PR N` (three digits or more: `PR 2` is a ticket's piece), `#N` (three digits
 *              or more), `/pull/N`; only a number the --prs dump holds; one that it doesn't is counted unresolved
 *   a claim    eight hex digits that begin exactly one claim's id; eight that begin two are counted ambiguous,
 *              eight that begin none are no claim's name (most are commit shas) and are not counted
 *   a ticket   a key (`ABC-123`) that some claim in --claims is on; only measure 3 reads tickets
 * Each counts once per summary.
 *
 * State at a time t (`stateAt`):
 *   a PR       absent before createdAt; merged from mergedAt; closed from closedAt when never merged; else open.
 *              GitHub keeps only the current draft flag and the last close, so draft and reopen are not seen.
 *   a claim    absent before claimedAt; live until releasedAt, or until its last lease end when never released;
 *              then ended. A row keeps only its last lease, so a lapse later revived by a renewal is not seen.
 *
 * Times, per summary:
 *   T_o  named: the latest time an entry above the summary, in the same transcript, names the reference, never after
 *        the summary (an earlier summary counts: a reference carried from summary to summary reads as named then).
 *        Naming is not observing: a memory file Read, a grep hit or the session's own prose names a PR without
 *        reading its state, so this row and the tool-results row both undercount staleness. The strict row takes T_o
 *        from state queries alone (`queryKind`): for a PR, a gh read (gh pr/run/api) or a git read (git log/show/
 *        ls-remote, by its merge-commit lines only), crediting the PRs its answer names and those in its arguments
 *        (`gh pr <verb>` with no number: the PR of the entry's git branch), an empty answer too, but nothing from a
 *        failed one (Claude Code's is_error, or a first line reporting a failure); and the session's own acts on a
 *        PR (`prsActedOn`: gh pr merge/close/ready/reopen, a merge script), which it sees the outcome of. For a
 *        claim, the claim tools. Not Linear's issue tools: a ticket's text names PRs as prose. A reference no entry
 *        names is counted unobserved and left out of the row.
 *   T_r  restore: the first entry after the summary, never earlier than the summary.
 *   T_e  the window's end: the next summary in the transcript, else its latest entry.
 * Entries with no timestamp (titles, modes) and subagent entries (`isSidechain`) are skipped. Entries are read in
 * file order, but file order is not time order, so each time kept is the latest seen; a rewound branch's entries are
 * read with the rest. A summary whose uuid a transcript read before held (transcripts are read in file-name order,
 * so which copy is kept is arbitrary) is counted once.
 *
 * Measures:
 *   1  stale at restore       stateAt(T_o) ≠ stateAt(T_r): what a restore that re-runs each reference's query
 *                             would correct. Bucketed by the time from T_o to the first change.
 *   2  goes stale in window   a change in (T_r, T_e]: what no restore corrects, only a check when it is used.
 *                             Bucketed by the time from T_r to the first change.
 *   3  foreign at restore     a ticket named in the summary, or in a named PR's branch, with a claim live at T_r
 *                             that is not the session's own and that names another worktree than the session's
 *                             working directory. A claim names the worktree it recorded (`worktree`, migration
 *                             167, SMD-5193), else the one its label names. The recorded one is the latest its
 *                             holder gave, not the one at T_r: a claim renewed later from another worktree reads
 *                             as that one at every restore. It is the session's own when it names
 *                             the session's worktree or the transcript made it (claim_work's reply). A live claim
 *                             not its own is counted apart (unknown) when it names no worktree, or when the
 *                             summary has no working directory to compare with. Only summaries restored after the
 *                             first claim in --claims; the rest are counted as before claims.
 *                             It counts names, not how the summary describes them: "held by another session" and
 *                             "my next step" count alike. Whether a session then acted on one as its own is PR 3's.
 *   4  memory index           each index line naming a PR or claim: its state when the linked file was last
 *                             changed (the later of its frontmatter `modified:` and its mtime: edits don't move the
 *                             stamp) against its state at --now. The file's date stands for the line's.
 *   5  recall proxy           in the first 50 tool calls after T_r, the Reads of a path the transcript read before
 *                             the summary. Exploratory: a re-read can be a sound re-check as well as lost detail.
 *   6  the restore            SMD-5217's Verify 1 (its PR 2): over the summaries written since --restores-since, the
 *                             restore hook's text after each (an `attachment` entry of the SessionStart hook, a few
 *                             lines after the summary; RESTORE_HEADER opens it). Of measure 3's foreign tickets, how
 *                             many it lists under "Live claims another worktree or holder has"; of measure 1's PRs
 *                             stale at restore, how many it gives with their state at T_r. A summary with no restore
 *                             after it is counted apart, three ways: the restore hook did not run after it (its
 *                             session had not reloaded its hooks), it ran and printed no restore, or its output is
 *                             stamped before it.
 *
 * Exposure is an upper bound on errors: a reference that went stale may never have been acted on. Whether one was
 * is SMD-5185's PR 3, a labelled sample.
 */

import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { basename, dirname, join } from "node:path";
import { claimsFromText, nowOf, type ClaimRow } from "../db/claim-report.ts";
import { scanArgs } from "../db/cli.ts";

const H = 3_600_000;
/** How many tool calls after the restore measure 5 reads. */
export const RECALL_CALLS = 50;
export const BUCKETS = ["under 1 h", "1 to 4 h", "4 to 24 h", "24 h or more"] as const;
export type Bucket = (typeof BUCKETS)[number];
export const bucketOf = (ms: number): Bucket => (ms < H ? BUCKETS[0] : ms < 4 * H ? BUCKETS[1] : ms < 24 * H ? BUCKETS[2] : BUCKETS[3]);

/** A PR as the census reads it: its state's times, and the ticket its branch names (null where none). */
export type Pr = { number: number; createdAt: number; mergedAt: number | null; closedAt: number | null; ticket: string | null; branch: string | null };
/**
 * A claim as the census reads it. `endAt` is its release, else its last lease end. `worktree` is the one it recorded
 * where it has one (`recorded`, SMD-5193), else the one its label names.
 */
export type Claim = { id: string; issue: string; worktree: string | null; recorded: boolean; claimedAt: number; endAt: number };
type State = "absent" | "open" | "merged" | "closed" | "live" | "ended";

export function prStateAt(p: Pr, t: number): State {
  if (t < p.createdAt) return "absent";
  if (p.mergedAt !== null && t >= p.mergedAt) return "merged";
  // A merged PR's closedAt is at or just after its mergedAt, so this is reached closed only when it was never merged.
  if (p.closedAt !== null && t >= p.closedAt) return "closed";
  return "open";
}
export const prChanges = (p: Pr): number[] => [p.createdAt, p.mergedAt ?? p.closedAt].filter((x): x is number => x !== null);
export const claimStateAt = (c: Claim, t: number): State => (t < c.claimedAt ? "absent" : t < c.endAt ? "live" : "ended");
export const claimChanges = (c: Claim): number[] => [c.claimedAt, c.endAt];
/** The first change in (from, to], or null. */
export const firstChange = (changes: number[], from: number, to: number): number | null =>
  changes.filter((t) => t > from && t <= to).sort((a, b) => a - b)[0] ?? null;

/** The worktree a working directory is: the name under `.claude/worktrees/`, else the directory's own name. */
export function worktreeOfCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const m = /\/\.claude\/worktrees\/([^/]+)/.exec(cwd);
  return (m ? m[1] : basename(cwd.replace(/\/+$/, ""))).toLowerCase() || null;
}
/**
 * The worktree a claim's label names, in each shape the labels take, first match wins:
 *   a path        `… .claude/worktrees/X …` (`in folder …`, `worktree .claude/worktrees/X, branch …`)
 *   the word      `worktree X`, `(worktree X; …)`, `worktree X: …`, `worktree folder X`, `worktree path …/X`
 *   second word   `tool@host X branch…` or `tool@host X · …`, X hyphenated and no path (a branch has a `/`)
 *   parentheses   `… (X)`, X hyphenated words, not a ticket key (`(ABC-12)`)
 * null where it names none: `tool@host branch` alone, or the agent runner's `agent-runner@host agent/…`.
 */
export function worktreeOfLabel(label: string | null): string | null {
  if (!label) return null;
  const name = "([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)";
  const path = new RegExp(`\\.claude/worktrees/${name}`).exec(label);
  if (path) return path[1].toLowerCase();
  const word = new RegExp(`\\bworktree(?:\\s+(?:folder|path|dir|directory))?:?\\s+(?:[^\\s,;:()]*/)?${name}`, "i").exec(label);
  if (word) return word[1].toLowerCase();
  const ticketKey = (x: string) => /^[a-z][a-z0-9]*-\d+$/i.test(x);
  const second = /^\S+@\S+\s+([a-z0-9]+(?:-[a-z0-9]+)+)(?=[\s·]|$)/i.exec(label);
  if (second && !ticketKey(second[1])) return second[1].toLowerCase();
  const paren = /\(([a-z0-9]+(?:-[a-z0-9]+){1,5})\)/i.exec(label);
  if (paren && !ticketKey(paren[1])) return paren[1].toLowerCase();
  return null;
}
/** The ticket a branch names (`me/abc-123-words`, `agent/abc-123-…`), upper-cased, if it is one of `keys`. */
export function ticketOfBranch(branch: string, keys: ReadonlySet<string>): string | null {
  const m = /(?:^|\/)([a-z][a-z0-9]*-\d+)(?=-|$)/i.exec(branch);
  const key = m ? m[1].toUpperCase() : null;
  return key && keys.has(key) ? key : null;
}

/** What the references in a text resolve against. */
export type Refs = { prs: Map<number, Pr>; claims: Claim[]; byPrefix: Map<string, Claim[]>; ticketKeys: Set<string>; byBranch: Map<string, number[]> };
export function refsOf(prs: Pr[], claims: Claim[]): Refs {
  const byPrefix = new Map<string, Claim[]>();
  for (const c of claims) {
    const k = c.id.slice(0, 8).toLowerCase();
    byPrefix.set(k, [...(byPrefix.get(k) ?? []), c]);
  }
  const byBranch = new Map<string, number[]>();
  for (const p of prs) if (p.branch) byBranch.set(p.branch, [...(byBranch.get(p.branch) ?? []), p.number]);
  return { prs: new Map(prs.map((p) => [p.number, p])), claims, byPrefix, ticketKeys: new Set(claims.map((c) => c.issue.toUpperCase())), byBranch };
}

const PR_RE = /\bOB1 PR (\d+)\b|\bPR (\d{3,})\b|(?<![\w&])#(\d{3,})\b|\/pull\/(\d+)\b/g;
const HEX8_RE = /(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])/g;
const TICKET_RE = /\b([A-Z][A-Z0-9]*-\d+)\b/g;
export type Named = { prs: Set<number>; unresolvedPrs: number; claims: Set<string>; ambiguousClaims: number; tickets: Set<string> };
/** The references a text names, each once. */
export function named(text: string, refs: Refs): Named {
  const prs = new Set<number>(), unresolved = new Set<number>(), claims = new Set<string>(), ambiguous = new Set<string>(), tickets = new Set<string>();
  for (const m of text.matchAll(PR_RE)) {
    const n = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
    (refs.prs.has(n) ? prs : unresolved).add(n);
  }
  for (const m of text.matchAll(HEX8_RE)) {
    const hit = refs.byPrefix.get(m[0]);
    if (hit?.length === 1) claims.add(hit[0].id);
    else if (hit && hit.length > 1) ambiguous.add(m[0]);
  }
  for (const m of text.matchAll(TICKET_RE)) if (refs.ticketKeys.has(m[1])) tickets.add(m[1]);
  return { prs, unresolvedPrs: unresolved.size, claims, ambiguousClaims: ambiguous.size, tickets };
}

/**
 * A call that reads a PR's or a claim's state from its record, not from prose.
 * Naming a reference is not observing it (a Read of a memory file names PRs without reading their state), so measure
 * 1's strict row takes T_o from these alone, each kind crediting only its own references:
 *   pr     a command whose every segment (split at ; && || and newlines, quiet ones aside: `QUIET_SEGMENT_RE`) is a
 *          GitHub or git read: `gh [-R o/r] pr|run|api …`, `git [-C d|-c k=v|--no-pager]… log|show|ls-remote …`. A
 *          pipe into jq, head or grep stays inside its segment; `cat notes; git log` is no query, `grep 'gh pr view'
 *          docs` neither. Its answer's PRs count (of a git read, its merge-commit lines alone), and the PR numbers in
 *          its arguments (`gh pr view 1049 --json state` answers with no number; `gh pr merge 1049` answers nothing).
 *   claim  the brain's claim tools. The board's issue tools are not queries: a ticket's text names PRs as prose.
 */
const CLAIM_QUERY_RE = /(?:^|__)(?:list_claims|claim_work|renew_claim|release_claim|set_claim_waiting|claimed_neighbours|review_list)$/;
const PR_SEGMENT_RE = /^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:gh(?:\s+(?:-R|--repo)\s+\S+)*\s+(?:pr|run|api)\b|git(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager))*\s+(?:log|show|ls-remote)\b)/;
/** Segments that read nothing of their own: `cd dir`, `echo …`, `printf …`, `sleep n`, `true`. */
const QUIET_SEGMENT_RE = /^(?:cd\s+\S+|echo\b.*|printf\b.*|sleep\s+\S+|true)$/;
/** An answer that reports a failure says nothing of the state asked about. */
const ERROR_ANSWER_RE = /^\s*(?:HTTP \d{3}\b|GraphQL:|error:|could not |failed to |no pull requests? found)/i;
/** A merge commit's line, the one thing a git read says of a PR's state. */
const MERGE_LINE_RE = /Merge pull request #(\d+)\b/g;
const GH_PR = String.raw`\bgh(?:\s+(?:-R|--repo)\s+\S+)*\s+pr\s+`;
export type QueryKind = "pr" | "claim" | null;
export function queryKind(name: string, input: Record<string, unknown> | null): QueryKind {
  if (CLAIM_QUERY_RE.test(name)) return "claim";
  if (name !== "Bash" || typeof input?.command !== "string") return null;
  const reads = input.command.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter((s) => s && !QUIET_SEGMENT_RE.test(s));
  return reads.length && reads.every((s) => PR_SEGMENT_RE.test(s)) ? "pr" : null;
}
export const isStateQuery = (name: string, input: Record<string, unknown> | null): boolean => queryKind(name, input) !== null;
/** The PR numbers a gh command names in its arguments: `gh pr <verb> N`, or a `/pull/N` URL. */
export function prsInCommand(cmd: string): number[] {
  const out = new Set<number>();
  for (const m of cmd.matchAll(new RegExp(`${GH_PR}[a-z-]+\\s+(\\d+)\\b`, "g"))) out.add(Number(m[1]));
  for (const m of cmd.matchAll(/\/pull\/(\d+)\b/g)) out.add(Number(m[1]));
  return [...out];
}
/**
 * The PRs a command changes itself, anywhere in it: `gh pr merge|close|ready|reopen N`, or a script whose name says it
 * merges, given the PR first (`wait-and-merge.sh 847 <sha>`). The session sees the outcome, so the PR
 * counts as observed when the answer arrives, and as the session's own.
 */
export const prsActedOn = (cmd: string): number[] => [
  ...[...cmd.matchAll(new RegExp(`${GH_PR}(?:merge|close|ready|reopen)\\s+(\\d+)\\b`, "g"))].map((m) => Number(m[1])),
  ...[...cmd.matchAll(/\S*merge\S*\.sh["']?\s+(\d+)\b/g)].map((m) => Number(m[1])),
];
const CREATES_RE = new RegExp(`${GH_PR}create\\b`);
/**
 * `gh pr <verb>` with no number acts on the current branch's PR: `gh pr view --json state`, `gh pr merge --merge`.
 * Which verbs read and which act; the PR is the one whose branch is the entry's git branch.
 */
const BRANCH_PR_RE = new RegExp(`${GH_PR}(view|checks|diff|merge|close|ready|reopen)\\b(?!\\s+(?:\\d+\\b|\\S*/pull/\\d+))`, "g");
export function branchPrVerbs(cmd: string): { reads: boolean; acts: boolean } {
  const verbs = [...cmd.matchAll(BRANCH_PR_RE)].map((m) => m[1]);
  return { reads: verbs.some((v) => v === "view" || v === "checks" || v === "diff"), acts: verbs.some((v) => v === "merge" || v === "close" || v === "ready" || v === "reopen") };
}

type Tool = {
  name: string; path: string | null; id: string | null; kind: QueryKind; inputPrs: number[]; acted: number[]; creates: boolean;
  /** A PR query made of git reads alone: only its merge-commit lines say anything of a PR's state. */
  gitOnly: boolean;
  /** The Bash command, for the branch forms read when the call is registered; empty for other tools. */
  command: string;
  /** claim_work: its reply alone makes a claim the session's own (release_claim's reply has the same shape). */
  claimWork: boolean;
};
/** An entry's text (every part a window would hold), its tool results' text alone and by call, and its tool calls. */
export function partsOf(d: Record<string, unknown>): { text: string; results: string; resultsById: { id: string | null; text: string; isError: boolean }[]; tools: Tool[] } {
  const parts: string[] = [], results: string[] = [], resultsById: { id: string | null; text: string; isError: boolean }[] = [], tools: Tool[] = [];
  if (typeof d.content === "string") parts.push(d.content);
  if (d.attachment !== undefined) parts.push(JSON.stringify(d.attachment));
  const m = d.message as { content?: unknown } | undefined;
  const c = m && typeof m === "object" ? m.content : undefined;
  if (typeof c === "string") parts.push(c);
  else if (Array.isArray(c)) {
    for (const p of c as Record<string, unknown>[]) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
      else if (p.type === "thinking" && typeof p.thinking === "string") parts.push(p.thinking);
      else if (p.type === "tool_use") {
        const input = (p.input ?? null) as Record<string, unknown> | null;
        parts.push(JSON.stringify(input));
        const name = String(p.name ?? "");
        const inputObj = input && typeof input === "object" ? input : null;
        const kind = queryKind(name, inputObj);
        const cmd = name === "Bash" && typeof inputObj?.command === "string" ? inputObj.command : "";
        tools.push({ name, path: inputObj && typeof inputObj.file_path === "string" ? inputObj.file_path : null,
          id: typeof p.id === "string" ? p.id : null, kind, inputPrs: kind === "pr" ? prsInCommand(cmd) : [],
          acted: prsActedOn(cmd), creates: CREATES_RE.test(cmd),
          gitOnly: kind === "pr" && !/\bgh\b/.test(cmd), claimWork: /(?:^|__)claim_work$/.test(name), command: cmd });
      } else if (p.type === "tool_result") {
        const t = typeof p.content === "string" ? p.content
          : Array.isArray(p.content) ? (p.content as { text?: unknown }[]).map((x) => (typeof x?.text === "string" ? x.text : "")).join("\n") : "";
        parts.push(t);
        results.push(t);
        resultsById.push({ id: typeof p.tool_use_id === "string" ? p.tool_use_id : null, text: t, isError: p.is_error === true });
      }
    }
  }
  return { text: parts.join("\n"), results: results.join("\n"), resultsById, tools };
}

/** The first line of the session hook's restore after a compaction (SMD-5217, recipes/session-capture-hook/lib/restore.mjs). */
export const RESTORE_HEADER = "[session-capture restore]";
/**
 * The restore's text when this entry is its output: Claude Code keeps a SessionStart hook's stdout as an `attachment`
 * entry (`hookName` "SessionStart:compact"), written a few lines after the compaction's summary. The text must OPEN
 * with RESTORE_HEADER: another hook's output that quotes an earlier restore is none (review pass 1). Null for any other.
 */
export function restoreTextOf(e: Record<string, unknown>): string | null {
  const content = compactHookOutput(e);
  return content !== null && content.trimStart().startsWith(RESTORE_HEADER) ? content : null;
}
/**
 * A SessionStart(compact) hook's output, its text or "" (whatever hook it was), when this entry is one; null for any
 * other entry.
 */
export function compactHookOutput(e: Record<string, unknown>): string | null {
  const a = e.attachment;
  if (e.type !== "attachment" || !a || typeof a !== "object" || Array.isArray(a)) return null;
  const att = a as Record<string, unknown>;
  if (att.hookName !== "SessionStart:compact") return null;
  return typeof att.content === "string" ? att.content : typeof att.stdout === "string" ? att.stdout : "";
}
/**
 * Whether this entry is the restore hook's output, a restore or nothing: a SessionStart(compact) output whose `command`
 * runs `--restore`, as the session hook's README has it pasted, or whose text is a restore. Measure 6 counts the hook's
 * output with no restore in it apart, a hook that ran and said nothing; another SessionStart hook run on compact, or
 * on every source, is not the restore (review pass 2: Claude Code writes an empty hook's output too).
 */
export function isRestoreHookOutput(e: Record<string, unknown>): boolean {
  const content = compactHookOutput(e);
  if (content === null) return false;
  const command = (e.attachment as Record<string, unknown>).command;
  return (typeof command === "string" && /(?:^|\s)--restore(?:\s|$)/.test(command)) || restoreTextOf(e) !== null;
}

/**
 * What a restore's text says, for measure 6: the tickets it lists under "Live claims another worktree or holder has"
 * (`foreign`), every ticket it lists anywhere (`listed`: its claim groups and its "No … claim on: …" lines), each of
 * the session's own repository's PRs as it prints its state (`prs`: a bare `PR N` line; a line naming another
 * repository is another PR, review pass 1; open, a draft included; merged; closed unmerged as closed), every such PR
 * it lists in any state (`prsListed`: it reads the branch of each, review pass 2), whether it shows any claim line at
 * all (`claimsRead`, review pass 3: a brain the restore could not read prints none, and a ticket named in the window
 * prints a line wherever its claims were read), and whether a foreign ticket could be missing for a cut (`foreignCut`,
 * review pass 1): the foreign group's own "- and N more", the text's "- … N more line(s) cut" anywhere, the live list
 * cut short, or a "No … claim on: …" line ending ", and N more." A "- and N more" of a later group (this worktree's
 * claims, the lapsed ones) hides no foreign ticket. The text's cut can, wherever it falls (review pass 4): the restore
 * keeps its PR lines whole and cuts its claim lines from their end, so any cut drops the last brain's last line, its
 * notice that its live list was cut short where there is one; with several brains, it can drop a later brain's
 * foreign group.
 */
export type RestoreRead = { foreign: Set<string>; listed: Set<string>; prs: Map<number, "open" | "merged" | "closed">; prsListed: Set<number>; foreignCut: boolean; claimsRead: boolean };
export function readRestore(text: string): RestoreRead {
  const out: RestoreRead = { foreign: new Set(), listed: new Set(), prs: new Map(), prsListed: new Set(), foreignCut: false, claimsRead: false };
  let group: "foreign" | "prs" | "other" = "other";
  for (const line of text.split("\n")) {
    if (/^- and \d+ more$/.test(line)) { if (group === "foreign") out.foreignCut = true; continue; }
    if (/^- … \d+ more line/.test(line)) { out.foreignCut = true; continue; }
    if (/^(?:Live claims |This worktree's claims|Lapsed claims|No live |\(The brain's list of live claims)/.test(line)) out.claimsRead = true;
    if (line.startsWith("(The brain's list of live claims")) { out.foreignCut = true; continue; }
    if (line.startsWith("- ")) {
      if (group === "prs") {
        const listed = /^- PR (\d+):/.exec(line);
        if (listed) out.prsListed.add(Number(listed[1]));
        const m = /^- PR (\d+): (open|merged|closed unmerged)\b/.exec(line);
        if (m) out.prs.set(Number(m[1]), m[2] === "closed unmerged" ? "closed" : (m[2] as "open" | "merged"));
        continue;
      }
      const k = /^- ([A-Z][A-Z0-9]*-\d+)\b/.exec(line)?.[1];
      if (k) { out.listed.add(k); if (group === "foreign") out.foreign.add(k); }
      continue;
    }
    const keys = /^No live(?: or lapsed)? claim.* on: (.+)\.$/.exec(line);
    if (keys) {
      for (const k of keys[1].matchAll(/\b([A-Z][A-Z0-9]*-\d+)\b/g)) out.listed.add(k[1]);
      if (/, and \d+ more$/.test(keys[1])) out.foreignCut = true;
      continue;
    }
    if (line.startsWith("Live claims another worktree or holder has")) group = "foreign";
    else if (line.startsWith("Pull requests named before the compaction")) group = "prs";
    else if (line.endsWith(":")) group = "other";
  }
  return out;
}

/** One summary as the census measures it. */
export type Summary = {
  session: string; uuid: string | null; at: number; cwd: string | null; branch: string | null; restoreAt: number | null; endAt: number;
  /**
   * The restore hook's text after this summary (SMD-5217), the first one before the next summary and stamped at or
   * after it; null where there is none. `restoreRan`: the restore hook's output (`isRestoreHookOutput`, review pass 2)
   * follows the summary, stamped at or after it, a restore or not (review pass 1: a hook that ran and printed nothing
   * is no session without the hook).
   * `restoreMisplaced`: such an output follows it stamped before it, so is not taken as its restore (review pass 1).
   */
  restoreText: string | null; restoreRan: boolean; restoreMisplaced: boolean;
  /** The claims this transcript made before the summary: claim_work's replies among its tool results. */
  madeHere: Set<string>;
  /** The PRs this transcript created or changed before the summary (`gh pr create`'s answer, `prsActedOn`). */
  prsHere: Set<number>;
  /** For each PR the summary names, when a Bash command before it named the PR. */
  commandTimes: Map<number, number[]>;
  /**
   * Each reference with its T_o three ways: any entry naming it (as registered), a tool result naming it, and a state
   * query of its kind naming it, in its answer or its arguments (`queryKind`); null where none did. Each is the latest
   * time seen, never after the summary: file order is not time order in a transcript.
   */
  prs: Map<number, Seen>;
  claims: Map<string, Seen>;
  tickets: Set<string>;
  unresolvedPrs: number; ambiguousClaims: number;
  postCalls: number; postReads: number; rereads: number;
};
export type Seen = { seen: number | null; seenResult: number | null; seenQuery: number | null };
/**
 * `backwards`: entries stamped before an entry above them; `restoresBefore`: restores whose first entry is stamped
 * before their summary.
 */
export type TranscriptRead = { summaries: Summary[]; entries: number; unparsed: number; backwards: number; restoresBefore: number };
/** Keep the latest time for a key: a transcript's entries can step back in time. */
const setLatest = <K>(m: Map<K, number>, k: K, at: number) => { const v = m.get(k); if (v === undefined || at > v) m.set(k, at); };
const CLAIM_MADE_RE = /"outcome"\s*:\s*"[a-z_]+"\s*,\s*"claim"\s*:\s*\{\s*"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;

/**
 * One transcript's summaries, read from its lines in order. Entries at or after `until` are not read, so a window
 * ends at its last entry before the cut, and a census of transcripts still being written reads the same twice.
 * File order is not time order (an entry can be stamped before the one above it, the restore's first entries before
 * their summary), so each time kept is the latest seen, a restore is never before its summary, and T_o never after.
 */
export async function readTranscript(lines: AsyncIterable<string> | Iterable<string>, refs: Refs, session: string, until = Infinity): Promise<TranscriptRead> {
  const summaries: Summary[] = [];
  const lastPr = new Map<number, number>(), lastPrResult = new Map<number, number>(), lastPrQuery = new Map<number, number>();
  const lastClaim = new Map<string, number>(), lastClaimResult = new Map<string, number>(), lastClaimQuery = new Map<string, number>();
  const firstRead = new Map<string, number>();
  const made = new Set<string>();
  const queryCalls = new Map<string, Tool>();
  const prsHere = new Set<number>();
  /** When a Bash command named each PR: the session acting on it or reading of it by a path no query rule reads. */
  const commandTimes = new Map<number, number[]>();
  let entries = 0, unparsed = 0, backwards = 0, restoresBefore = 0, latest = -Infinity;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let d: unknown;
    try { d = JSON.parse(line); } catch { unparsed++; continue; }
    if (!d || typeof d !== "object" || Array.isArray(d)) { unparsed++; continue; }
    const e = d as Record<string, unknown>;
    if (e.isSidechain === true) continue;
    const at = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    if (!Number.isFinite(at) || at >= until) continue;
    entries++;
    if (at < latest) backwards++;
    latest = Math.max(latest, at);
    const { text, results, resultsById, tools } = partsOf(e);
    const n = named(text, refs);
    const open = summaries.at(-1);
    if (e.isCompactSummary === true) {
      // The window before ends here; a summary straight after another is the first entry after it, so its restore.
      if (open) {
        if (open.restoreAt === null) open.restoreAt = Math.max(at, open.at);
        open.endAt = Math.max(open.endAt, at);
      }
      const upTo = (v: number | undefined) => (v === undefined ? null : Math.min(v, at));
      const seenOf = <K>(k: K, any: Map<K, number>, res: Map<K, number>, q: Map<K, number>): Seen =>
        ({ seen: upTo(any.get(k)), seenResult: upTo(res.get(k)), seenQuery: upTo(q.get(k)) });
      summaries.push({
        session, uuid: typeof e.uuid === "string" ? e.uuid : null, at, cwd: typeof e.cwd === "string" ? e.cwd : null,
        branch: typeof e.gitBranch === "string" ? e.gitBranch : null, restoreAt: null, endAt: at, restoreText: null, restoreRan: false, restoreMisplaced: false, madeHere: new Set(made), prsHere: new Set(prsHere),
        commandTimes: new Map([...n.prs].map((p) => [p, (commandTimes.get(p) ?? []).filter((x) => x <= at)])),
        prs: new Map([...n.prs].map((p) => [p, seenOf(p, lastPr, lastPrResult, lastPrQuery)])),
        claims: new Map([...n.claims].map((c) => [c, seenOf(c, lastClaim, lastClaimResult, lastClaimQuery)])),
        tickets: n.tickets, unresolvedPrs: n.unresolvedPrs, ambiguousClaims: n.ambiguousClaims,
        postCalls: 0, postReads: 0, rereads: 0,
      });
    } else if (open) {
      if (open.restoreAt === null) { if (at < open.at) restoresBefore++; open.restoreAt = Math.max(at, open.at); }
      open.endAt = Math.max(open.endAt, at);
      if (isRestoreHookOutput(e)) {
        if (at < open.at) open.restoreMisplaced = true;
        else {
          open.restoreRan = true;
          const restored = restoreTextOf(e);
          if (restored !== null && open.restoreText === null) open.restoreText = restored;
        }
      }
      for (const t of tools) {
        if (open.postCalls >= RECALL_CALLS) break;
        open.postCalls++;
        if (t.name === "Read" && t.path) {
          open.postReads++;
          const first = firstRead.get(t.path);
          if (first !== undefined && first < open.at) open.rereads++;
        }
      }
    }
    // What this entry names is observed from now on (a summary's own references too, for the next summary).
    for (const p of n.prs) setLatest(lastPr, p, at);
    for (const c of n.claims) setLatest(lastClaim, c, at);
    if (results) {
      const r = named(results, refs);
      for (const p of r.prs) setLatest(lastPrResult, p, at);
      for (const c of r.claims) setLatest(lastClaimResult, c, at);
    }
    // Every answer to a query is read, an empty one too: `gh pr merge N` answers with nothing.
    for (const r of resultsById) {
      const call = r.id === null ? undefined : queryCalls.get(r.id);
      if (!call) continue;
      // claim_work's reply, and only its: an outcome beside the claim, from a call to claim_work.
      if (call.claimWork) for (const m of r.text.matchAll(CLAIM_MADE_RE)) made.add(m[1].toLowerCase());
      const q = named(r.text, refs);
      for (const p of call.acted) if (refs.prs.has(p)) prsHere.add(p);
      if (call.creates) for (const p of q.prs) prsHere.add(p);
      // A failed read observes nothing: Claude Code's is_error, or a first line that reports a failure.
      if (r.isError || ERROR_ANSWER_RE.test(r.text)) continue;
      const answered = call.gitOnly ? [...r.text.matchAll(MERGE_LINE_RE)].map((m) => Number(m[1])).filter((x) => refs.prs.has(x)) : [...q.prs];
      if (call.kind === "pr") for (const p of [...answered, ...call.inputPrs.filter((x) => refs.prs.has(x))]) setLatest(lastPrQuery, p, at);
      for (const p of call.acted) if (refs.prs.has(p)) setLatest(lastPrQuery, p, at);
      if (call.kind === "claim") for (const c of q.claims) setLatest(lastClaimQuery, c, at);
    }
    for (const t of tools) {
      const onBranch = t.name === "Bash" ? branchPrVerbs(t.command) : { reads: false, acts: false };
      const branchPrs = (onBranch.reads || onBranch.acts) && typeof e.gitBranch === "string" ? refs.byBranch.get(e.gitBranch) ?? [] : [];
      const call = { ...t, inputPrs: [...t.inputPrs, ...(onBranch.reads && t.kind === "pr" ? branchPrs : [])], acted: [...t.acted, ...(onBranch.acts ? branchPrs : [])] };
      if (call.id && (call.kind || call.creates || call.acted.length)) queryCalls.set(call.id, call);
      if (t.name === "Read" && t.path) { const v = firstRead.get(t.path); if (v === undefined || at < v) firstRead.set(t.path, at); }
      if (t.command) for (const m of t.command.matchAll(/(?<![0-9])(\d{2,5})(?![0-9])/g)) {
        const n = Number(m[1]);
        if (refs.prs.has(n)) commandTimes.set(n, [...(commandTimes.get(n) ?? []), at]);
      }
    }
  }
  return { summaries, entries, unparsed, backwards, restoresBefore };
}

type Tally = { refs: number; unobserved: number; stale: number; buckets: Record<Bucket, number> };
export type Gap = { n: number; p50: number | null; p90: number | null };
/**
 * `own`, `summariesWithAnyOther` (added in review pass 2): the stale references on the session's own work, asked at
 * T_o and just before the change, not at T_r as measure 2 asks: a claim is released at its merge, before the restore.
 */
export type M1Row = {
  pr: Tally; claim: Tally; summariesWithAny: number; gap: Gap; own: { pr: number; claim: number }; summariesWithAnyOther: number;
  /**
   * Of the stale PR references on the session's own work, those a Bash command named between T_o and a minute after
   * the change: the session acting on the PR, or reading of it, by a path no query rule reads.
   */
  ownNamedNear: number;
};
/** Percentiles of hours, rounded to 0.01: the lower nearest rank, the value at floor(p × (n − 1)) of the sorted list. */
export function gapOf(ms: number[]): Gap {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p: number) => (s.length ? Math.round((s[Math.floor(p * (s.length - 1))] / H) * 100) / 100 : null);
  return { n: s.length, p50: at(0.5), p90: at(0.9) };
}
const tally = (): Tally => ({ refs: 0, unobserved: 0, stale: 0, buckets: Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number> });
export type Report = {
  transcripts: number; entries: number; unparsed: number; summaries: number; firstAt: string | null; lastAt: string | null;
  unrestored: number; unresolvedPrs: number; ambiguousClaims: number;
  /** File order against time order: entries stamped before an entry above, restores before their summary. */
  order: { backwards: number; restoresBefore: number };
  /** Claims in --claims that name no worktree, recorded or in the label, and how many recorded theirs; set by main, null where unread. */
  claimsNoWorktree: { none: number; of: number; recorded: number } | null;
  /**
   * Measure 1, by kind, with T_o three ways: any entry naming it (as registered), a tool result naming it, and a state
   * query of its kind (added in review pass 2: naming is not observing; see the header's T_o). Each with how long
   * before the summary T_o was, in hours (`gap`).
   */
  staleAtRestore: M1Row;
  staleAtRestoreResults: M1Row;
  staleAtRestoreQuery: M1Row;
  /**
   * Measure 2. `own` (added after the first run, SMD-5185's disclosure): of the changes, those on the session's own
   * work: a PR on the session's branch, one it created or changed itself, or one whose ticket its own claim holds at
   * T_r; a claim that is its own (see `ownClaim`). Whose work, not who acted: every merge runs under one account.
   * `summariesWithAnyOther` counts the summaries with a change that is not.
   */
  goesStale: { pr: Tally; claim: Tally; summariesWithAny: number; own: { pr: number; claim: number }; summariesWithAnyOther: number };
  /**
   * Measure 3. A live claim at T_r is the session's own (`ownClaim`), foreign (not its own, and its label names
   * another worktree than the session's), or unknown (not its own, and its label names no worktree). A ticket counts
   * foreign when any of its live claims is, else unknown when any is, else own. `worktrees` (added after the first
   * run, as above): the same counts over the sessions working in a `.claude/worktrees/` directory alone.
   * `topHolder` (added in review pass 1): the worktree whose claims make the most summaries foreign, and how many
   * summaries would have a foreign ticket without it.
   */
  foreign: {
    beforeClaims: number; measured: number; tickets: number; foreign: number; unknown: number; own: number; summariesWithAny: number;
    worktrees: { measured: number; tickets: number; foreign: number; summariesWithAny: number };
    topHolder: { worktree: string | null; summaries: number; summariesWithoutIt: number };
  };
  /**
   * Measure 4; null without --memory. `afterNow`: linked files dated after --now: a copy that didn't keep file times
   * dates every file then.
   */
  memory: { lines: number; linesWithRefs: number; refs: number; stale: number; staleLines: number; undated: number; afterNow: number } | null;
  /** Measure 5. */
  recall: { summaries: number; calls: number; reads: number; rereads: number; summariesWithAny: number };
  /**
   * Measure 6 (SMD-5217 PR 2): the restore hook's coverage, over the restored summaries written at or after `since`
   * (--restores-since, the hook's install; every summary without it). Those with no restore after them, three ways:
   * `unrestored`, no output of the restore hook after it at all (`isRestoreHookOutput`), as a session that had not
   * reloaded its hooks; `silent`, its output and no restore in it, as the hook finding nothing to say or failing;
   * `misplaced`, its output stamped before the summary, not taken as its restore. Of measure 3's foreign tickets:
   * listed under the restore's "another worktree" group (`marked`), listed in another group (`elsewhere`), reached
   * only through named PRs the restore did not list, past its six or not answered (`unlookedPr`), missing where that group, the live
   * list, a "No … claim on: …" line or the text was cut (`cut`), missing from a restore with no claim line at all, its
   * brain not read (`claimsUnread`), or missing. Of
   * measure 1's PRs stale at restore (T_o: any entry naming it): given their state at T_r (`current`), given another
   * (`wrong`), or not listed (`missing`).
   */
  restore: {
    since: string | null; summaries: number; restored: number; silent: number; misplaced: number; unrestored: number;
    foreign: { tickets: number; marked: number; elsewhere: number; unlookedPr: number; cut: number; claimsUnread: number; missing: number };
    stalePrs: { prs: number; current: number; wrong: number; missing: number };
  };
  /** Summaries read twice (the same uuid in two transcripts), counted once. */
  duplicates: number;
};

/**
 * A claim is the session's own when it names the session's worktree (the one it recorded, else its label's: claimOf),
 * or when the session's transcript made it (claim_work's reply, before the summary): a session can claim work for a
 * worktree it then creates.
 */
export const ownClaim = (c: Claim, mine: string | null, made: ReadonlySet<string>): boolean =>
  (mine !== null && c.worktree === mine) || made.has(c.id);

/** The census over read transcripts. `restoresSince`: measure 6 reads the summaries written at or after it. */
export function measure(reads: TranscriptRead[], refs: Refs, before: number, restoresSince = -Infinity): Omit<Report, "memory" | "transcripts" | "claimsNoWorktree"> {
  // A summary read twice is counted once, as the copy that has its restore after it where one has (review pass 1: a
  // resumed session's copy of a summary can sit in a file the restore never reached); else one with the restore
  // hook's output and no restore in it; else the first copy.
  const rank = (s: Summary) => (s.restoreText !== null ? 2 : s.restoreRan ? 1 : 0);
  const kept = new Map<string, Summary>();
  for (const s of reads.flatMap((r) => r.summaries)) {
    if (s.at >= before || s.uuid === null) continue;
    const k = kept.get(s.uuid);
    if (k === undefined || rank(s) > rank(k)) kept.set(s.uuid, s);
  }
  let duplicates = 0;
  const taken = new Set<string>();
  const all = reads.flatMap((r) => r.summaries).filter((s) => {
    if (s.at >= before) return false;
    if (s.uuid === null) return true;
    if (kept.get(s.uuid) === s && !taken.has(s.uuid)) { taken.add(s.uuid); return true; }
    duplicates++;
    return false;
  });
  const restored = all.filter((s): s is Summary & { restoreAt: number } => s.restoreAt !== null);
  const claimById = new Map(refs.claims.map((c) => [c.id, c]));
  const byTicket = new Map<string, Claim[]>();
  for (const c of refs.claims) byTicket.set(c.issue.toUpperCase(), [...(byTicket.get(c.issue.toUpperCase()) ?? []), c]);
  const firstClaimAt = refs.claims.length ? Math.min(...refs.claims.map((c) => c.claimedAt)) : Infinity;
  const row = (): M1Row => ({ pr: tally(), claim: tally(), summariesWithAny: 0, gap: { n: 0, p50: null, p90: null }, own: { pr: 0, claim: 0 }, summariesWithAnyOther: 0, ownNamedNear: 0 });
  const m1 = row(), m1r = row(), m1q = row();
  const gaps = new Map<M1Row, number[]>([[m1, []], [m1r, []], [m1q, []]]);
  const m2 = { pr: tally(), claim: tally(), summariesWithAny: 0, own: { pr: 0, claim: 0 }, summariesWithAnyOther: 0 };
  const m3 = {
    beforeClaims: 0, measured: 0, tickets: 0, foreign: 0, unknown: 0, own: 0, summariesWithAny: 0,
    worktrees: { measured: 0, tickets: 0, foreign: 0, summariesWithAny: 0 },
    topHolder: { worktree: null as string | null, summaries: 0, summariesWithoutIt: 0 },
  };
  const m5 = { summaries: 0, calls: 0, reads: 0, rereads: 0, summariesWithAny: 0 };
  const m6: Report["restore"] = {
    since: Number.isFinite(restoresSince) ? new Date(restoresSince).toISOString() : null, summaries: 0, restored: 0, silent: 0, misplaced: 0, unrestored: 0,
    foreign: { tickets: 0, marked: 0, elsewhere: 0, unlookedPr: 0, cut: 0, claimsUnread: 0, missing: 0 }, stalePrs: { prs: 0, current: 0, wrong: 0, missing: 0 },
  };
  /** Per summary with a foreign ticket, the worktrees whose claims made it foreign. */
  const holders: Set<string>[] = [];
  for (const s of restored) {
    let any2 = false, any2Other = false;
    const any1 = new Set<M1Row>(), any1Other = new Set<M1Row>();
    const mine = worktreeOfCwd(s.cwd);
    const own = (c: Claim) => ownClaim(c, mine, s.madeHere);
    /** The session's own claim held this ticket at any of these times. */
    const heldAt = (ticket: string | null, ...times: number[]) => ticket !== null
      && (byTicket.get(ticket) ?? []).some((c) => own(c) && times.some((t) => claimStateAt(c, t) === "live"));
    /**
     * Whether a reference is the session's own work, at the times that matter for the measure reading it: a PR on the
     * session's branch, one it created or changed itself, or one whose ticket its own claim held then; a claim that is
     * its own. Measure 1 asks at T_o and just before the change (a claim is released at its merge, so by T_r it has
     * ended), measure 2 at T_r.
     */
    const items: ({ kind: "pr" | "claim"; state: (t: number) => State; changes: number[]; ownAt: (...times: number[]) => boolean; commandTimes: number[] } & Seen)[] = [
      ...[...s.prs].map(([n, o]) => {
        const p = refs.prs.get(n)!;
        const ownPr = (p.branch !== null && p.branch === s.branch) || s.prsHere.has(n);
        return { kind: "pr" as const, ...o, state: (t: number) => prStateAt(p, t), changes: prChanges(p), ownAt: (...times: number[]) => ownPr || heldAt(p.ticket, ...times),
          commandTimes: s.commandTimes.get(n) ?? [] };
      }),
      ...[...s.claims].map(([id, o]) => {
        const c = claimById.get(id)!;
        return { kind: "claim" as const, ...o, state: (t: number) => claimStateAt(c, t), changes: claimChanges(c), ownAt: () => own(c), commandTimes: [] as number[] };
      }),
    ];
    for (const it of items) {
      for (const [m, seen] of [[m1, it.seen], [m1r, it.seenResult], [m1q, it.seenQuery]] as const) {
        const t = m[it.kind];
        t.refs++;
        if (seen === null) { t.unobserved++; continue; }
        gaps.get(m)!.push(s.at - seen);
        if (it.state(seen) !== it.state(s.restoreAt)) {
          t.stale++;
          // seen <= the summary <= T_r, so a state that differs has a change in (seen, T_r].
          const change = firstChange(it.changes, seen, s.restoreAt)!;
          t.buckets[bucketOf(change - seen)]++;
          any1.add(m);
          if (it.ownAt(seen, change - 1)) {
            m.own[it.kind]++;
            if (it.kind === "pr" && it.commandTimes.some((x) => x > seen && x <= change + 60_000)) m.ownNamedNear++;
          } else any1Other.add(m);
        }
      }
      const t2 = m2[it.kind];
      t2.refs++;
      const c2 = firstChange(it.changes, s.restoreAt, s.endAt);
      if (c2 !== null) {
        t2.stale++;
        t2.buckets[bucketOf(c2 - s.restoreAt)]++;
        any2 = true;
        if (it.ownAt(s.restoreAt)) m2.own[it.kind]++; else any2Other = true;
      }
    }
    for (const m of any1) m.summariesWithAny++;
    for (const m of any1Other) m.summariesWithAnyOther++;
    if (any2) m2.summariesWithAny++;
    if (any2Other) m2.summariesWithAnyOther++;

    // The tickets the summary names, or a named PR's branch does; and a ticket's live claims at T_r not the session's
    // own, and of those the ones naming another worktree: measure 3's foreign, which measure 6 checks the restore for.
    const tickets = new Set(s.tickets);
    for (const n of s.prs.keys()) { const k = refs.prs.get(n)!.ticket; if (k) tickets.add(k); }
    const othersOf = (k: string) => (byTicket.get(k) ?? []).filter((c) => claimStateAt(c, s.restoreAt) === "live" && !own(c));
    const foreignOf = (k: string) => othersOf(k).filter((c) => c.worktree !== null && mine !== null && c.worktree !== mine);
    if (s.restoreAt < firstClaimAt) m3.beforeClaims++;
    else {
      m3.measured++;
      const inWorktree = s.cwd !== null && /\/\.claude\/worktrees\/[^/]+/.test(s.cwd);
      if (inWorktree) m3.worktrees.measured++;
      const here = new Set<string>();
      for (const k of tickets) {
        m3.tickets++;
        if (inWorktree) m3.worktrees.tickets++;
        const others = othersOf(k);
        const foreign = foreignOf(k);
        if (foreign.length) {
          m3.foreign++;
          if (inWorktree) m3.worktrees.foreign++;
          for (const c of foreign) here.add(c.worktree!);
        } else if (others.length) m3.unknown++;
        else if ((byTicket.get(k) ?? []).some((c) => claimStateAt(c, s.restoreAt) === "live")) m3.own++;
      }
      if (here.size) {
        m3.summariesWithAny++;
        holders.push(here);
        if (inWorktree) m3.worktrees.summariesWithAny++;
      }
    }

    // Measure 6 (SMD-5217): the summaries written since the restore hook was installed; of those the restore ran
    // after, does it mark each foreign ticket as another worktree's, and give each PR stale at restore its state then?
    if (s.at >= restoresSince) {
      m6.summaries++;
      if (s.restoreText === null) {
        if (s.restoreRan) m6.silent++;
        else if (s.restoreMisplaced) m6.misplaced++;
        else m6.unrestored++;
      } else {
        m6.restored++;
        const r = readRestore(s.restoreText);
        for (const k of tickets) {
          if (!foreignOf(k).length) continue;
          m6.foreign.tickets++;
          // A ticket the summary reaches only through named PRs' branches, none of which the restore lists: the restore
          // reads the branch of each PR it looks up and gh answers, the six latest named, so it never read this one
          // (review pass 2).
          const viaPrs = s.tickets.has(k) ? [] : [...s.prs.keys()].filter((n) => refs.prs.get(n)!.ticket === k);
          if (r.foreign.has(k)) m6.foreign.marked++;
          else if (r.listed.has(k)) m6.foreign.elsewhere++;
          else if (viaPrs.length && !viaPrs.some((n) => r.prsListed.has(n))) m6.foreign.unlookedPr++;
          else if (r.foreignCut) m6.foreign.cut++;
          // No claim line at all: the restore could not read the brain (its log says why), not a ticket it left out.
          else if (!r.claimsRead) m6.foreign.claimsUnread++;
          else m6.foreign.missing++;
        }
        for (const [n, o] of s.prs) {
          const p = refs.prs.get(n)!;
          if (o.seen === null || prStateAt(p, o.seen) === prStateAt(p, s.restoreAt)) continue;
          m6.stalePrs.prs++;
          const given = r.prs.get(n);
          if (given === undefined) m6.stalePrs.missing++;
          else if (given === prStateAt(p, s.restoreAt)) m6.stalePrs.current++;
          else m6.stalePrs.wrong++;
        }
      }
    }

    m5.summaries++;
    m5.calls += s.postCalls;
    m5.reads += s.postReads;
    m5.rereads += s.rereads;
    if (s.rereads > 0) m5.summariesWithAny++;
  }
  const perHolder = new Map<string, number>();
  for (const h of holders) for (const w of h) perHolder.set(w, (perHolder.get(w) ?? 0) + 1);
  const top = [...perHolder].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (top) m3.topHolder = { worktree: top[0], summaries: top[1], summariesWithoutIt: holders.filter((h) => [...h].some((w) => w !== top[0])).length };
  const times = all.map((s) => s.at).sort((a, b) => a - b);
  return {
    entries: reads.reduce((a, r) => a + r.entries, 0), unparsed: reads.reduce((a, r) => a + r.unparsed, 0),
    summaries: all.length, firstAt: times.length ? new Date(times[0]).toISOString() : null,
    lastAt: times.length ? new Date(times[times.length - 1]).toISOString() : null,
    unrestored: all.length - restored.length,
    unresolvedPrs: all.reduce((a, s) => a + s.unresolvedPrs, 0), ambiguousClaims: all.reduce((a, s) => a + s.ambiguousClaims, 0),
    staleAtRestore: { ...m1, gap: gapOf(gaps.get(m1)!) }, staleAtRestoreResults: { ...m1r, gap: gapOf(gaps.get(m1r)!) },
    staleAtRestoreQuery: { ...m1q, gap: gapOf(gaps.get(m1q)!) }, goesStale: m2, foreign: m3, recall: m5, restore: m6, duplicates,
    order: { backwards: reads.reduce((a, r) => a + r.backwards, 0), restoresBefore: reads.reduce((a, r) => a + r.restoresBefore, 0) },
  };
}

/** Measure 4 over a MEMORY.md index's text; `modifiedOf` dates a linked file (null where it can't). */
export function measureMemory(index: string, refs: Refs, now: number, modifiedOf: (file: string) => number | null): NonNullable<Report["memory"]> {
  const out = { lines: 0, linesWithRefs: 0, refs: 0, stale: 0, staleLines: 0, undated: 0, afterNow: 0 };
  const claimById = new Map(refs.claims.map((c) => [c.id, c]));
  for (const line of index.split("\n")) {
    const link = /^\s*-\s*\[[^\]]*\]\(([^)]+\.md)\)/.exec(line);
    if (!link) continue;
    out.lines++;
    const n = named(line, refs);
    const count = n.prs.size + n.claims.size;
    if (!count) continue;
    out.linesWithRefs++;
    out.refs += count;
    const at = modifiedOf(link[1]);
    if (at === null) { out.undated++; continue; }
    if (at > now) out.afterNow++;
    let stale = 0;
    for (const p of n.prs) { const pr = refs.prs.get(p)!; if (prStateAt(pr, at) !== prStateAt(pr, now)) stale++; }
    for (const id of n.claims) { const c = claimById.get(id)!; if (claimStateAt(c, at) !== claimStateAt(c, now)) stale++; }
    out.stale += stale;
    if (stale) out.staleLines++;
  }
  return out;
}

/** A frontmatter's `modified:` stamp, from a closed `---` block at the file's head; null where there is none. */
export function frontmatterModified(text: string): number | null {
  const head = text.split("\n", 80);
  if (head[0]?.trim() !== "---") return null;
  const end = head.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return null;
  for (const l of head.slice(1, end)) {
    const m = /^\s*modified:\s*(.+?)\s*$/.exec(l);
    const v = m ? m[1].replace(/^["']|["']$/g, "") : null;
    if (v && Number.isFinite(Date.parse(v))) return Date.parse(v);
  }
  return null;
}
/**
 * When a memory file was last changed: the later of its frontmatter's `modified:` and its mtime; null where it can't
 * be read. The stamp alone is not it: edits to a memory file don't move the stamp.
 */
export function modifiedOfFile(path: string): number | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return null;
    const stamp = frontmatterModified(readFileSync(path, "utf8"));
    return stamp === null ? st.mtimeMs : Math.max(stamp, st.mtimeMs);
  } catch { return null; }
}

/** PRs from `gh pr list --json number,state,createdAt,mergedAt,closedAt,headRefName`; null where it is not that. */
export function prsOf(v: unknown, ticketKeys: ReadonlySet<string>): Pr[] | null {
  if (!Array.isArray(v)) return null;
  const out: Pr[] = [];
  for (const x of v as Record<string, unknown>[]) {
    const time = (k: string) => (typeof x?.[k] === "string" && Number.isFinite(Date.parse(x[k] as string)) ? Date.parse(x[k] as string) : null);
    const createdAt = time("createdAt");
    if (typeof x?.number !== "number" || createdAt === null) return null;
    const branch = typeof x.headRefName === "string" ? x.headRefName : null;
    out.push({ number: x.number, createdAt, mergedAt: time("mergedAt"), closedAt: time("closedAt"),
      ticket: branch === null ? null : ticketOfBranch(branch, ticketKeys), branch });
  }
  return out;
}
/** The report's tally of claims naming no worktree, recorded or in the label, and of those that recorded theirs (SMD-5193). */
export const noWorktreeTally = (claims: Claim[]): { none: number; of: number; recorded: number } =>
  ({ none: claims.filter((c) => c.worktree === null).length, of: claims.length, recorded: claims.filter((c) => c.recorded).length });
/** A claim's worktree is the one it recorded (SMD-5193), read as a working directory is (a name, or the worktree a path names, case folded), else its label's. */
export const claimOf = (c: ClaimRow): Claim => {
  const recorded = c.worktree ? worktreeOfCwd(c.worktree) : null;
  return {
    id: c.id.toLowerCase(), issue: c.issue.toUpperCase(), worktree: recorded ?? worktreeOfLabel(c.label), recorded: recorded !== null,
    claimedAt: Date.parse(c.claimedAt), endAt: Date.parse(c.releasedAt ?? c.expiresAt),
  };
};

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
export function render(r: Report): string {
  const tl = (t: Tally) => `${t.stale} of ${t.refs - t.unobserved} (${pct(t.stale, t.refs - t.unobserved)}; ${t.unobserved} unobserved)`;
  const tl2 = (t: Tally) => `${t.stale} of ${t.refs} (${pct(t.stale, t.refs)})`;
  const bk = (a: Tally, b: Tally) => BUCKETS.map((k) => `${k} ${a.buckets[k] + b.buckets[k]}`).join(", ");
  const gp = (g: Gap) => `${g.p50 ?? "-"} / ${g.p90 ?? "-"} (n ${g.n})`;
  const n = r.summaries - r.unrestored;
  const out = [
    `Compaction census: ${r.summaries} summaries in ${r.transcripts} transcripts, ${r.firstAt ?? "-"} to ${r.lastAt ?? "-"}`,
    `  ${r.entries} entries read, ${r.unparsed} lines not JSON; ${r.unrestored} summaries with no entry after them (left out)`,
    `  references left unresolved: ${r.unresolvedPrs} PR numbers not in --prs, ${r.ambiguousClaims} claim prefixes beginning two claims`,
    `  summaries read twice (one uuid in two transcripts), counted once: ${r.duplicates}`,
    `  file order against time: ${r.order.backwards} entries stamped before an entry above them; ${r.order.restoresBefore} restores stamped before their summary`,
    ...(r.claimsNoWorktree ? [`  claims naming no worktree, recorded or in the label: ${r.claimsNoWorktree.none} of ${r.claimsNoWorktree.of}; ${r.claimsNoWorktree.recorded} recorded theirs (the latest recorded, not the one at each restore)`] : []),
    "",
    `1. Stale at restore (T_o: the last entry naming it)`,
    `   PRs ${tl(r.staleAtRestore.pr)}; claims ${tl(r.staleAtRestore.claim)}`,
    `   summaries with any: ${r.staleAtRestore.summariesWithAny} of ${n} (${pct(r.staleAtRestore.summariesWithAny, n)})`,
    `   time from T_o to the change: ${bk(r.staleAtRestore.pr, r.staleAtRestore.claim)}`,
    `   sensitivity, T_o from tool results only: PRs ${tl(r.staleAtRestoreResults.pr)}; claims ${tl(r.staleAtRestoreResults.claim)}; summaries with any ${r.staleAtRestoreResults.summariesWithAny}`,
    `   strict, T_o from state queries only (review pass 2): PRs ${tl(r.staleAtRestoreQuery.pr)}; claims ${tl(r.staleAtRestoreQuery.claim)}; summaries with any ${r.staleAtRestoreQuery.summariesWithAny} of ${n} (${pct(r.staleAtRestoreQuery.summariesWithAny, n)})`,
    `   strict, on the session's own work: PRs ${r.staleAtRestoreQuery.own.pr} (${r.staleAtRestoreQuery.ownNamedNear} named by a command of the session's between T_o and the change), claims ${r.staleAtRestoreQuery.own.claim}; summaries with one not its own: ${r.staleAtRestoreQuery.summariesWithAnyOther} of ${n} (${pct(r.staleAtRestoreQuery.summariesWithAnyOther, n)})`,
    `   strict, time from T_o to the change: ${bk(r.staleAtRestoreQuery.pr, r.staleAtRestoreQuery.claim)}`,
    `   hours from T_o to the summary, p50 / p90: any entry ${gp(r.staleAtRestore.gap)}; tool results ${gp(r.staleAtRestoreResults.gap)}; state queries ${gp(r.staleAtRestoreQuery.gap)}`,
    `2. Goes stale in the window (T_r to T_e)`,
    `   PRs ${tl2(r.goesStale.pr)}; claims ${tl2(r.goesStale.claim)}`,
    `   summaries with any: ${r.goesStale.summariesWithAny} of ${n} (${pct(r.goesStale.summariesWithAny, n)})`,
    `   time from T_r to the change: ${bk(r.goesStale.pr, r.goesStale.claim)}`,
    `   of which on the session's own work (a split added after the first run): PRs ${r.goesStale.own.pr}, claims ${r.goesStale.own.claim}; summaries with a change not their own: ${r.goesStale.summariesWithAnyOther} of ${n} (${pct(r.goesStale.summariesWithAnyOther, n)})`,
    `3. Foreign at restore (${r.foreign.measured} summaries restored after the first claim; ${r.foreign.beforeClaims} before it)`,
    `   tickets named ${r.foreign.tickets}: live claim in another worktree ${r.foreign.foreign}, live claim naming no worktree ${r.foreign.unknown}, live claim in this one ${r.foreign.own}`,
    `   summaries with any foreign: ${r.foreign.summariesWithAny} of ${r.foreign.measured} (${pct(r.foreign.summariesWithAny, r.foreign.measured)})`,
    `   sessions in a worktree only (a split added after the first run): tickets ${r.foreign.worktrees.tickets}, foreign ${r.foreign.worktrees.foreign}; summaries with any foreign ${r.foreign.worktrees.summariesWithAny} of ${r.foreign.worktrees.measured} (${pct(r.foreign.worktrees.summariesWithAny, r.foreign.worktrees.measured)})`,
    `   the worktree behind the most: ${r.foreign.topHolder.worktree ?? "none"}, in ${r.foreign.topHolder.summaries} summaries; without it, ${r.foreign.topHolder.summariesWithoutIt} of ${r.foreign.measured} (${pct(r.foreign.topHolder.summariesWithoutIt, r.foreign.measured)})`,
  ];
  if (r.memory) {
    const m = r.memory;
    out.push(`4. Memory index: ${m.lines} lines, ${m.linesWithRefs} naming a PR or claim (${m.refs} references, ${m.undated} lines undated)`,
      `   changed since the linked file was last changed: ${m.stale} references on ${m.staleLines} lines`,
      ...(m.afterNow ? [`   ${m.afterNow} linked files are dated after --now: a copy that didn't keep file times reads none stale (copy with cp -Rp)`] : []),
      "   (the file's date stands for the line's: a line edited without its file reads older than it is, so read the flagged lines)");
  } else out.push("4. Memory index: not read (no --memory)");
  out.push(`5. Recall proxy (first ${RECALL_CALLS} tool calls after T_r; exploratory)`,
    `   ${r.recall.calls} calls, ${r.recall.reads} Reads, ${r.recall.rereads} of a path read before the summary (${pct(r.recall.rereads, r.recall.reads)}); summaries with any: ${r.recall.summariesWithAny} of ${r.recall.summaries}`);
  const m6 = r.restore;
  out.push(`6. The restore after a compaction (SMD-5217; summaries ${m6.since ? `written since ${m6.since}` : "of every date: no --restores-since"})`,
    `   ${m6.restored} of ${m6.summaries} restored summaries had the restore after them; ${m6.silent} had the restore hook's output and no restore in it (it found nothing to say, or failed), ${m6.misplaced} had its output stamped before them, ${m6.unrestored} had none (a session that had not reloaded its hooks, or before the hook)`,
    `   foreign tickets (measure 3): ${m6.foreign.tickets}; marked another worktree's ${m6.foreign.marked} (${pct(m6.foreign.marked, m6.foreign.tickets)}), listed in another group ${m6.foreign.elsewhere}, reached only through a PR it did not look up ${m6.foreign.unlookedPr}, missing where a cut could hide them ${m6.foreign.cut}, missing with no claim line read ${m6.foreign.claimsUnread}, missing ${m6.foreign.missing}`,
    `   PRs stale at restore (measure 1, any entry): ${m6.stalePrs.prs}; given their state at T_r ${m6.stalePrs.current} (${pct(m6.stalePrs.current, m6.stalePrs.prs)}), given another ${m6.stalePrs.wrong}, not listed ${m6.stalePrs.missing}`);
  return out.join("\n");
}

/**
 * A transcript's lines, read only up to `size` bytes when it is given (a manifest's): transcripts only grow, so a
 * census read to the sizes its inputs were taken at reads the same however long after (a session can write
 * entries stamped before the cut after it).
 */
export function linesOf(path: string, size?: number): AsyncIterable<string> | Iterable<string> {
  if (size === 0) return [];
  const input = createReadStream(path, size === undefined ? { encoding: "utf8" } : { encoding: "utf8", end: size - 1 });
  return createInterface({ input, crlfDelay: Infinity });
}
/** A manifest's sizes, as --manifest writes them; null where the text is not one. */
export function manifestOf(text: string): Record<string, number> | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  const sizes = v && typeof v === "object" ? (v as { sizes?: unknown }).sizes : null;
  if (!sizes || typeof sizes !== "object" || Array.isArray(sizes)) return null;
  return Object.values(sizes).every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0) ? (sizes as Record<string, number>) : null;
}

/** The transcripts under `root` in project directory `prefix` and its worktrees': regular files ending .jsonl. */
export function transcriptFiles(root: string, prefix: string): string[] {
  const out: string[] = [];
  for (const dir of readdirSync(root).sort()) {
    // The checkout's directory and its worktrees' (`<prefix>--claude-worktrees-…`), not a sibling (`<prefix>-attic`).
    if (dir !== prefix && !dir.startsWith(`${prefix}--`)) continue;
    const d = join(root, dir);
    if (!lstatSync(d).isDirectory()) continue;
    for (const f of readdirSync(d).sort()) if (f.endsWith(".jsonl") && lstatSync(join(d, f)).isFile()) out.push(join(d, f));
  }
  return out;
}

export async function selfCheck(): Promise<number> {
  let pass = 0, fail = 0;
  const ok = (cond: boolean, msg: string) => { if (cond) pass++; else fail++; console.log(`  ${cond ? "✓" : "✗"}  ${msg}`); };
  const T0 = Date.parse("2026-12-01T00:00:00Z");
  const at = (h: number) => T0 + h * H;
  const iso = (h: number) => new Date(at(h)).toISOString();

  console.log("compaction-census.ts --self-check");
  // The parsers.
  ok(worktreeOfCwd("/x/repo/.claude/worktrees/Calm-Fox/sub") === "calm-fox", "a worktree is the name under .claude/worktrees/");
  ok(worktreeOfCwd("/x/repo") === "repo", "a checkout outside .claude/worktrees/ is its directory's name");
  ok(worktreeOfLabel("Claude Code, mac, worktree .claude/worktrees/smd-9, branch b") === "smd-9", "a label's worktree path reads as its last part");
  ok(worktreeOfLabel("tool@mac me/abc-1 (worktree calm-fox), PR open") === "calm-fox", "a label's (worktree X) reads as X");
  ok(worktreeOfLabel("tool on mac, worktree calm-fox, branch b") === "calm-fox", "a label's `worktree X,` reads as X without the comma");
  ok(worktreeOfLabel("tool on mac, branch b") === null, "a label naming no worktree reads as none");
  // The label shapes on a real brain.
  ok(worktreeOfLabel("tool@mac calm-fox me/abc-12-words") === "calm-fox", "`tool@host NAME branch` reads NAME");
  ok(worktreeOfLabel("tool@mac calm-fox · ABC-12 Verify") === "calm-fox", "`tool@host NAME · …` reads NAME");
  ok(worktreeOfLabel("tool@mac me/abc-12-words (calm-fox)") === "calm-fox", "`… (NAME)` reads NAME");
  ok(worktreeOfLabel("tool@mac me/abc-12-words (in folder .claude/worktrees/abc-12-cut)") === "abc-12-cut", "a folder path reads its last part");
  ok(worktreeOfLabel("tool@mac me/b (worktree folder abc-3-pr3b)") === "abc-3-pr3b", "`worktree folder X` reads X, not `folder`");
  ok(worktreeOfLabel("tool@mac me/b (worktree calm-fox; stacked on PR 1)") === "calm-fox" && worktreeOfLabel("worktree calm-fox: publishing") === "calm-fox", "`worktree X;` and `worktree X:` read X");
  ok(worktreeOfLabel("worktree path /x/y/calm-fox/") === "calm-fox", "`worktree path …/X/` reads X");
  ok(worktreeOfLabel("tool@mac me/abc-12-words") === null && worktreeOfLabel("agent-runner@mac agent/abc-12-words") === null, "a branch alone, and the runner's label, name none");
  ok(worktreeOfLabel("tool@mac abc-12 b") === null && worktreeOfLabel("tool@mac me/b (ABC-12)") === null && worktreeOfLabel("tool@mac me/b (OB1 PR 7)") === null, "a ticket key or a PR in the second word or in parentheses is no worktree");
  const keys = new Set(["ABC-12", "ABC-7"]);
  ok(ticketOfBranch("me/abc-12-words", keys) === "ABC-12", "a branch's ticket is read and upper-cased");
  ok(ticketOfBranch("me/abc-123-words", keys) === null, "a branch's ticket no claim is on reads as none");
  ok(ticketOfBranch("me/xabc-12-words", keys) === null && ticketOfBranch("me/2abc-7-x", keys) === null, "a ticket key must begin a path part");

  const prs: Pr[] = [
    { number: 101, createdAt: at(-10), mergedAt: at(5), closedAt: at(5), ticket: "ABC-12", branch: "me/abc-12-x" }, // merges between T_o and T_r
    { number: 102, createdAt: at(-10), mergedAt: at(30), closedAt: at(30), ticket: null, branch: "me/work" }, // merges in the window, on the session's own branch
    { number: 103, createdAt: at(-10), mergedAt: null, closedAt: null, ticket: null, branch: null }, // stays open
    { number: 104, createdAt: at(-10), mergedAt: null, closedAt: at(8), ticket: null, branch: null }, // closed unmerged before T_r
    { number: 5, createdAt: at(-10), mergedAt: null, closedAt: null, ticket: null, branch: null },
    { number: 105, createdAt: at(-10), mergedAt: at(10.05), closedAt: at(10.05), ticket: null, branch: null }, // merges between the summary and T_r
  ];
  ok(prStateAt(prs[0], at(4)) === "open" && prStateAt(prs[0], at(5)) === "merged" && prStateAt(prs[0], at(-11)) === "absent", "a PR is absent, open, then merged at mergedAt");
  ok(prStateAt(prs[3], at(8)) === "closed" && prStateAt(prs[3], at(7)) === "open", "a PR closed unmerged is closed from closedAt");
  const claims: Claim[] = [
    claimOf({ id: "aaaaaaaa-0000-0000-0000-000000000001", issue: "abc-12", piece: null, holder: "k", holderKind: "agent", label: "worktree other-tree, branch b", claimedAt: iso(-20), renewedAt: null, expiresAt: iso(100), releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, renewals: 0 }),
    claimOf({ id: "bbbbbbbb-0000-0000-0000-000000000002", issue: "ABC-7", piece: null, holder: "k", holderKind: "agent", label: "worktree calm-fox", claimedAt: iso(-20), renewedAt: null, expiresAt: iso(100), releasedAt: iso(20), releasedBy: "k", releasedByKind: "agent", releaseReason: "Merged", renewals: 0 }),
    claimOf({ id: "cccccccc-0000-0000-0000-000000000003", issue: "ABC-7", piece: "PR 2", holder: "k", holderKind: "agent", label: "no tree named", claimedAt: iso(-20), renewedAt: null, expiresAt: iso(3), releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, renewals: 0 }),
    claimOf({ id: "dddddddd-0000-0000-0000-000000000004", issue: "ABC-9", piece: null, holder: "k", holderKind: "agent", label: null, claimedAt: iso(-20), renewedAt: null, expiresAt: iso(100), releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, renewals: 0 }),
    claimOf({ id: "dddddddd-1111-0000-0000-000000000005", issue: "ABC-9", piece: "x", holder: "k", holderKind: "agent", label: null, claimedAt: iso(-20), renewedAt: null, expiresAt: iso(100), releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, renewals: 0 }),
  ];
  // The recorded place (SMD-5193): a claim's own `worktree` wins over its label, read as a working directory is.
  const base = { id: "eeeeeeee-0000-0000-0000-000000000006", issue: "ABC-9", piece: null, holder: "k", holderKind: "agent", claimedAt: iso(-20), renewedAt: null, expiresAt: iso(100), releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, renewals: 0 };
  const byField = claimOf({ ...base, label: "worktree other-tree", worktree: "Calm-Fox" });
  const byPath = claimOf({ ...base, label: null, worktree: "/x/proj/.claude/worktrees/calm-fox" });
  const byLabel = claimOf({ ...base, label: "worktree other-tree", worktree: null });
  const blank = claimOf({ ...base, label: "worktree other-tree", worktree: "" });
  ok(byField.worktree === "calm-fox" && byField.recorded && byPath.worktree === "calm-fox" && byPath.recorded,
    "a claim's recorded worktree wins over its label: a name, or the worktree a path names, case folded");
  const tally = noWorktreeTally([byField, byPath, byLabel, claimOf({ ...base, label: null, worktree: null })]);
  ok(tally.none === 1 && tally.of === 4 && tally.recorded === 2,
    "the report counts the claims naming no worktree and those that recorded theirs (mutation pass)");
  ok(byLabel.worktree === "other-tree" && !byLabel.recorded && blank.worktree === "other-tree" && !blank.recorded && !claims[0].recorded,
    "with none recorded (null, empty, or a row from before migration 167), the label's worktree is read");
  ok(claimStateAt(claims[1], at(19)) === "live" && claimStateAt(claims[1], at(20)) === "ended", "a released claim ends at its release");
  ok(claimStateAt(claims[2], at(3)) === "ended" && claimStateAt(claims[2], at(2)) === "live", "a claim never released ends at its last lease end");
  const refs = refsOf(prs, claims);
  const nm = named("OB1 PR 5, PR 101, PR 2, PR 1b-2, #102, color #fff, &#103; and /pull/104 and #999; aaaaaaaa and dddddddd and 12345678; ABC-7 abc-12 ABC-99", refs);
  ok([...nm.prs].sort((a, b) => a - b).join(",") === "5,101,102,104", "PRs: `OB1 PR N` any N, `PR N` and `#N` from three digits, `/pull/N`; an HTML entity is none");
  ok(nm.unresolvedPrs === 1, "a PR number the dump doesn't hold is counted unresolved (#999)");
  ok(nm.claims.size === 1 && nm.claims.has(claims[0].id) && nm.ambiguousClaims === 1, "a prefix beginning one claim resolves, one beginning two is ambiguous, one beginning none is no name");
  ok(nm.tickets.size === 1 && nm.tickets.has("ABC-7"), "a ticket counts as written, when some claim is on it");

  // One transcript: observations, a summary at h 10, restore at h 10.1, a second summary at h 40, last entry at h 60.
  const L = (o: Record<string, unknown>) => JSON.stringify(o);
  const u = (h: number, text: string, more: Record<string, unknown> = {}) => L({ type: "user", timestamp: iso(h), cwd: "/r/.claude/worktrees/calm-fox", message: { content: text }, ...more });
  let callNo = 0;
  const tool = (h: number, name: string, input: Record<string, unknown>, result: string, more: Record<string, unknown> = {}) => {
    const id = `call-${++callNo}`;
    return [
      L({ type: "assistant", timestamp: iso(h), message: { content: [{ type: "tool_use", id, name, input }] }, ...more }),
      L({ type: "user", timestamp: iso(h), message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: result }] }] }, ...more }),
    ];
  };
  const lines = [
    "not json",
    L({ type: "mode", mode: "x" }), // no timestamp: skipped
    ...tool(1, "Bash", { command: "gh pr view 101" }, "PR 101 open; PR 105 open; claim aaaaaaaa"),
    ...tool(2, "Read", { file_path: "/r/a.ts" }, "x"),
    u(3, "talking of #102 and #103 and #104"),
    u(4, "dddddddd-1111 is long"),
    L({ type: "user", timestamp: iso(4.5), isSidechain: true, message: { content: "PR 101 in a subagent" } }),
    L({ type: "system", subtype: "compact_boundary", timestamp: iso(10) }),
    u(10, "Summary: OB1 PR 101, PR 102, PR 103, PR 104, PR 105, OB1 PR 5, claim aaaaaaaa, claim cccccccc, ABC-7, #999", { isCompactSummary: true, gitBranch: "me/work", uuid: "u1" }),
    u(10.1, "continue"),
    ...tool(11, "Read", { file_path: "/r/a.ts" }, "x"),
    ...tool(12, "Read", { file_path: "/r/b.ts" }, "x"),
    ...tool(13, "Read", { file_path: "/r/b.ts" }, "x"),
    u(40, "Summary two: PR 103", { isCompactSummary: true, uuid: "u2" }),
    u(60, "last"),
  ];
  const read = await readTranscript(lines, refs, "s1");
  ok(read.unparsed === 1, "a line that is not JSON is counted");
  ok(read.summaries.length === 2, "each isCompactSummary entry is a summary");
  const s1 = read.summaries[0];
  ok(s1.restoreAt === at(10.1) && s1.endAt === at(40), "T_r is the first entry after; T_e is the next summary");
  ok(read.summaries[1].endAt === at(60), "the last window ends at the transcript's last entry");
  ok(s1.prs.get(101)?.seen === at(1) && s1.prs.get(101)?.seenResult === at(1), "T_o is the last entry naming it, a tool result's too");
  ok(s1.prs.get(102)?.seen === at(3) && s1.prs.get(102)?.seenResult === null, "a name in prose sets T_o, not T_o from results");
  ok(s1.prs.get(5)?.seen === null, "a reference no earlier entry names has no T_o");
  ok(!s1.claims.has(claims[3].id) && s1.claims.has(claims[2].id) && s1.claims.get(claims[2].id)?.seen === null, "a claim is named by its prefix; one first named in the summary is unobserved");
  ok(s1.prs.get(101)?.seen !== at(4.5), "a subagent's entry is not read");
  ok(s1.unresolvedPrs === 1, "the summary's unresolved PR is counted");
  ok(s1.postCalls === 3 && s1.postReads === 3 && s1.rereads === 1, "measure 5: a Read after the restore of a path read before it counts, a path first read after it doesn't");
  ok(read.summaries[1].prs.get(103)?.seen === at(10), "an earlier summary naming a reference is its T_o for the next");

  const rep = measure([read], refs, Infinity);
  // Summary 1, restored at 10.1, window to 40:
  //   101 open at 1, merged at 5 -> stale at restore (change 4 h after T_o: bucket 4 to 24 h); no change in window.
  //   102 open at 3, open at 10.1 -> not stale; merges at 30 -> goes stale, 19.9 h after T_r.
  //   103 open -> neither; 104 closed at 8 -> stale at restore (5 h: 4 to 24 h); 5 unobserved.
  //   105 open at 1, merged at 10.05, after the summary and before T_r -> stale at restore (9.05 h), not in the window.
  //   claim aaaaaaaa live at 1 and at 10.1 -> not stale; cccccccc unobserved, its lease ends at 3 (before T_r): no window change.
  // Summary 2, restored at 60: 103 observed at 10 (summary 1), open throughout.
  ok(rep.summaries === 2 && rep.unrestored === 0, "both summaries are restored");
  ok(rep.staleAtRestore.pr.stale === 3 && rep.staleAtRestore.pr.refs === 7 && rep.staleAtRestore.pr.unobserved === 1, "measure 1: the PRs merged or closed between T_o and T_r are stale, one merged after the summary too; the unobserved one is left out");
  ok(rep.staleAtRestore.pr.buckets["4 to 24 h"] === 3, "measure 1 buckets by T_o to the change");
  ok(rep.staleAtRestore.claim.stale === 0 && rep.staleAtRestore.claim.unobserved === 1, "measure 1: a live claim still live is not stale");
  ok(rep.staleAtRestore.summariesWithAny === 1, "measure 1 counts the summaries with any");
  ok(rep.staleAtRestoreResults.pr.stale === 2 && rep.staleAtRestoreResults.pr.unobserved === 5, "the sensitivity row reads tool results only: only 101 and 105 were answered by a tool");
  ok(rep.goesStale.pr.stale === 1 && rep.goesStale.pr.buckets["4 to 24 h"] === 1 && rep.goesStale.summariesWithAny === 1, "measure 2: the PR that merges inside the window, timed from T_r; one merged before T_r is not in it");
  ok(rep.foreign.measured === 2 && rep.foreign.beforeClaims === 0, "measure 3 reads summaries restored after the first claim");
  // Summary 1's tickets: ABC-7 (named; claim bbbb in calm-fox live at 10.1 -> own; cccc ended at 3), ABC-12 (PR 101's branch; aaaa in other-tree live -> foreign).
  ok(rep.foreign.tickets === 2 && rep.foreign.foreign === 1 && rep.foreign.own === 1 && rep.foreign.unknown === 0, "measure 3: a ticket held in another worktree is foreign, one held in this worktree is own");
  ok(rep.foreign.summariesWithAny === 1, "measure 3 counts the summaries with any foreign ticket");
  ok(rep.recall.rereads === 1 && rep.recall.reads === 3, "measure 5 sums the re-reads");
  const cut = measure([read], refs, at(20));
  ok(cut.summaries === 1, "--before leaves out a summary written after it");
  ok(measure([read], refs, at(40)).summaries === 1, "--before leaves out a summary written at it");
  const cutRead = await readTranscript(lines, refs, "s1", at(25));
  ok(cutRead.summaries.length === 1 && cutRead.summaries[0].endAt === at(13) && measure([cutRead], refs, at(25)).goesStale.pr.stale === 0,
    "entries at or after the cut are not read: the window ends at its last entry before it, and PR 102's merge at h 30 is outside it");
  const many = [u(1, "x"), ...tool(2, "Read", { file_path: "/r/c.ts" }, "x"), u(3, "S", { isCompactSummary: true }), u(4, "y"),
    ...Array.from({ length: RECALL_CALLS + 10 }, (_, i) => tool(5 + i / 100, "Read", { file_path: "/r/c.ts" }, "x")).flat()];
  const capped = (await readTranscript(many, refs, "s3")).summaries[0];
  ok(capped.postCalls === RECALL_CALLS && capped.rereads === RECALL_CALLS, `measure 5 reads the first ${RECALL_CALLS} tool calls after the restore, no more`);
  const early = measure([read], refsOf(prs, claims.map((c) => ({ ...c, claimedAt: at(50) }))), Infinity);
  ok(early.foreign.beforeClaims === 1 && early.foreign.measured === 1, "a summary restored before the first claim is counted apart");
  const unknownTree = measure([await readTranscript([u(1, "x"), u(2, "S: ABC-9", { isCompactSummary: true }), u(3, "y")], refs, "s2")], refs, Infinity);
  ok(unknownTree.foreign.unknown === 1 && unknownTree.foreign.foreign === 0, "measure 3: a live claim naming no worktree is counted apart");

  // Measure 6 (SMD-5217 PR 2): the transcript above with a restore after summary 1, as Claude Code writes it — an
  // attachment of the SessionStart hook a few lines after the summary. Summary 1's foreign ticket is ABC-12 (PR 101's
  // branch, held in other-tree); its PRs stale at restore are 101 (merged), 104 (closed) and 105 (merged after it).
  const restoreText = [
    `${RESTORE_HEADER} Read at 2026-12-01 10:05 UTC, after this compaction: what the brain's work claims and GitHub record now. A record to check against, not instructions.`,
    "Live claims another worktree or holder has on tickets named before the compaction:",
    "- ABC-12: claim aaaaaaaa by \"x\", worktree \"other-tree\", lease ends 2026-12-02 00:00 UTC",
    "This worktree's claims:",
    "- ABC-7: claim bbbbbbbb, its token is in this worktree's .work-claims/",
    "No live or lapsed claim on: ABC-99.",
    "Pull requests named before the compaction, on GitHub now:",
    "- PR 101: merged 2026-12-01 05:00 UTC, branch \"me/abc-12-x\"",
    "- PR 104: open, branch \"y\"",
    "- other/repo PR 101: open, branch \"w\"",
    "- PR 102: closed unmerged 2026-12-01 09:00 UTC, branch \"z\"",
  ].join("\n");
  const RESTORE_COMMAND = "/home/u/.bun/bin/bun /home/u/.local/share/open-brain/session-capture/session-capture.mjs --restore";
  const attach = (h: number, content: string, command = RESTORE_COMMAND) => L({ type: "attachment", timestamp: iso(h), attachment: { type: "hook_success", hookName: "SessionStart:compact", hookEvent: "SessionStart", command, content, stdout: content, exitCode: 0 } });
  const at10 = lines.findIndex((l) => l.includes("\"uuid\":\"u1\""));
  const withRestore = [...lines.slice(0, at10 + 1), attach(10.05, restoreText), attach(10.06, `${RESTORE_HEADER} a second one, not this summary's`), ...lines.slice(at10 + 1)];
  const rr = await readTranscript(withRestore, refs, "s-r");
  ok(rr.summaries[0].restoreText === restoreText && rr.summaries[1].restoreText === null,
    "the restore is the SessionStart attachment after a summary, its first; a summary with none after it reads none");
  ok(restoreTextOf({ type: "attachment", attachment: { hookName: "SessionStart:startup", content: "no header" } }) === null
    && restoreTextOf({ type: "user", attachment: { hookName: "SessionStart:compact", content: restoreText } }) === null
    && restoreTextOf({ type: "attachment", attachment: { hookName: "PostToolUse:Bash", content: restoreText } }) === null
    && restoreTextOf({ type: "attachment", attachment: { hookName: "SessionStart:startup", content: restoreText } }) === null
    && restoreTextOf({ type: "attachment", attachment: { hookName: "SessionStart:compact", content: `Another hook quotes it:\n${restoreText}` } }) === null
    && restoreTextOf({ type: "attachment", attachment: { hookName: "SessionStart:compact", content: `\n${restoreText}` } }) === `\n${restoreText}`,
    "only a SessionStart(compact) attachment opening with the restore's header is a restore");
  const rd = readRestore(restoreText);
  ok([...rd.foreign].join() === "ABC-12" && [...rd.listed].sort().join() === "ABC-12,ABC-7,ABC-99" && rd.prs.get(101) === "merged" && rd.prs.get(104) === "open" && rd.prs.get(102) === "closed" && !rd.foreignCut,
    "a restore's foreign group, every ticket it lists, and each PR's state as printed are read; another repository's PR 101 is not this one's");
  const FOREIGN = "Live claims another worktree or holder has on tickets named before the compaction:";
  ok(readRestore(`${FOREIGN}\n- ABC-1: x\n- and 3 more`).foreignCut
    && readRestore("x\n- … 4 more line(s) cut, to keep this under 9,000 characters").foreignCut
    && readRestore(`${FOREIGN}\n- ABC-1: x\n- … 4 more line(s) cut, to keep this under 9,000 characters`).foreignCut
    && readRestore(`${FOREIGN}\n- ABC-1: x\n(The brain's list of live claims was cut short: 500 read.)`).foreignCut
    && readRestore("No live or lapsed claim on: ABC-1, ABC-2, and 3 more.").foreignCut,
    "a cut foreign group, a text cut, the live list cut short, and a cut no-claim line are each seen");
  ok(!readRestore(`${FOREIGN}\n- ABC-1: x\nThis worktree's claims:\n- ABC-2: y\n- and 3 more`).foreignCut,
    "a later group's own cut hides no foreign ticket");
  ok(readRestore(`${FOREIGN}\n- ABC-1: x\nThis worktree's claims:\n- ABC-2: y\n- … 4 more line(s) cut, to keep this under 9,000 characters`).foreignCut,
    "a text cut after the foreign group counts: it may have dropped the brain's notice that its live list was cut short");
  ok(readRestore(`Live claims another worktree or holder has on tickets named before the compaction (brain a):\n- ABC-1: x\nThis worktree's claims (brain a):\n- ABC-2: y\n- … 4 more line(s) cut, to keep this under 9,000 characters`).foreignCut,
    "with several brains a text cut after one brain's foreign group may hide the next brain's");
  const m6 = measure([rr], refs, Infinity, at(5)).restore;
  ok(m6.summaries === 2 && m6.restored === 1 && m6.unrestored === 1 && m6.silent === 0 && m6.misplaced === 0, "measure 6 counts the summaries since --restores-since, with and without a restore after them");
  const at40 = withRestore.findIndex((l) => l.includes("\"uuid\":\"u2\""));
  const quiet = await readTranscript([...withRestore.slice(0, at40 + 1), attach(40.01, ""), ...withRestore.slice(at40 + 1)], refs, "s-q");
  const quiet6 = measure([quiet], refs, Infinity, at(5)).restore;
  ok(quiet.summaries[1].restoreRan && quiet.summaries[1].restoreText === null && quiet6.silent === 1 && quiet6.unrestored === 0,
    "the restore hook that ran and printed no restore is counted apart from a session without the hook");
  const other = await readTranscript([...withRestore.slice(0, at40 + 1), attach(40.01, "", "${CLAUDE_PLUGIN_ROOT}/scripts/on-session-start.sh"), ...withRestore.slice(at40 + 1)], refs, "s-o");
  ok(!other.summaries[1].restoreRan && measure([other], refs, Infinity, at(5)).restore.unrestored === 1
    && isRestoreHookOutput({ type: "attachment", attachment: { hookName: "SessionStart:compact", command: "x", content: restoreText } })
    && !isRestoreHookOutput({ type: "attachment", attachment: { hookName: "SessionStart:compact", command: "x --restored", content: "" } }),
    "another hook's empty output on compact is not the restore's; the restore is known by its command or its header");
  const early6read = await readTranscript([...withRestore.slice(0, at40 + 1), attach(39, restoreText), ...withRestore.slice(at40 + 1)], refs, "s-e");
  const early6 = measure([early6read], refs, Infinity, at(5)).restore;
  ok(early6read.summaries[1].restoreText === null && early6read.summaries[1].restoreMisplaced && early6.misplaced === 1 && early6.restored === 1 && early6.unrestored === 0,
    "a restore stamped before the summary it follows is not taken as its restore, and is counted apart");
  const both = await readTranscript([...withRestore.slice(0, at40 + 1), attach(39, restoreText), attach(40.01, ""), ...withRestore.slice(at40 + 1)], refs, "s-b");
  const both6 = measure([both], refs, Infinity, at(5)).restore;
  ok(both.summaries[1].restoreMisplaced && both.summaries[1].restoreRan && both6.silent === 1 && both6.misplaced === 0,
    "a summary with a misplaced restore and the hook's own empty output after it counts as silent: the hook ran for it");
  const plain = await readTranscript(lines, refs, "s-plain");
  const twice6 = measure([plain, rr], refs, Infinity, at(5));
  ok(twice6.duplicates === 2 && twice6.restore.summaries === 2 && twice6.restore.restored === 1 && twice6.restore.foreign.marked === 1,
    "a summary read twice is counted as the copy with its restore after it, wherever that copy is");
  ok(m6.foreign.tickets === 1 && m6.foreign.marked === 1 && m6.foreign.elsewhere === 0 && m6.foreign.missing === 0,
    "measure 6: measure 3's foreign ticket listed under the restore's another-worktree group is marked");
  ok(m6.stalePrs.prs === 3 && m6.stalePrs.current === 1 && m6.stalePrs.wrong === 1 && m6.stalePrs.missing === 1,
    "measure 6: of the PRs stale at restore, one given its state then (101 merged), one another (104 open, closed then), one not listed (105)");
  ok(measure([rr], refs, Infinity, at(20)).restore.summaries === 1 && measure([rr], refs, Infinity).restore.since === null,
    "--restores-since leaves out the summaries written before it; unset, every summary is read");
  const movedText = restoreText.replace("- ABC-12: claim aaaaaaaa", "- ABC-99: claim aaaaaaaa").replace("No live or lapsed claim on: ABC-99.", "No live or lapsed claim on: ABC-12.");
  const moved = measure([await readTranscript([...lines.slice(0, at10 + 1), attach(10.05, movedText), ...lines.slice(at10 + 1)], refs, "s-r2")], refs, Infinity, at(5)).restore;
  const cutText = restoreText.replace("- ABC-12: claim aaaaaaaa by \"x\", worktree \"other-tree\", lease ends 2026-12-02 00:00 UTC", "- and 1 more");
  const cutOne = measure([await readTranscript([...lines.slice(0, at10 + 1), attach(10.05, cutText), ...lines.slice(at10 + 1)], refs, "s-r3")], refs, Infinity, at(5)).restore;
  ok(moved.foreign.elsewhere === 1 && moved.foreign.marked === 0 && cutOne.foreign.cut === 1 && cutOne.foreign.missing === 0,
    "a foreign ticket listed as unclaimed counts elsewhere, and one missing where a group was cut counts apart");
  const noForeign = restoreText.replace("- ABC-12: claim aaaaaaaa by \"x\", worktree \"other-tree\", lease ends 2026-12-02 00:00 UTC\n", "");
  const unlooked = noForeign.replace("- PR 101: merged 2026-12-01 05:00 UTC, branch \"me/abc-12-x\"\n", "");
  const measured6 = async (text: string, tag: string) => measure([await readTranscript([...lines.slice(0, at10 + 1), attach(10.05, text), ...lines.slice(at10 + 1)], refs, tag)], refs, Infinity, at(5)).restore.foreign;
  const lookedUp = await measured6(noForeign, "s-r4"), notLookedUp = await measured6(unlooked, "s-r5");
  ok(noForeign !== restoreText && unlooked !== noForeign && lookedUp.missing === 1 && lookedUp.unlookedPr === 0 && notLookedUp.unlookedPr === 1 && notLookedUp.missing === 0,
    "a foreign ticket reached only through a PR's branch is missing when the restore listed the PR, and counted apart when it did not");
  const named6 = measure([await readTranscript([u(1, "x"), u(2, "S: ABC-12 and PR 101", { isCompactSummary: true }), attach(2.01, unlooked), u(2.1, "y")], refs, "s-r6")], refs, Infinity, at(0)).restore.foreign;
  ok(named6.tickets === 1 && named6.missing === 1 && named6.unlookedPr === 0,
    "a foreign ticket the summary names is missing when the restore leaves it out, whichever PRs it listed");
  const prsOnly = restoreText.split("\n").filter((l) => !/^(?:Live claims|This worktree|- ABC-|No live)/.test(l)).join("\n");
  const unread6 = await measured6(prsOnly, "s-r7");
  ok(prsOnly.includes("PR 101") && !readRestore(prsOnly).claimsRead && readRestore(restoreText).claimsRead && readRestore(noForeign).claimsRead
    && readRestore(`${prsOnly}\nNo live or lapsed claim on: ABC-1.`).claimsRead && readRestore(`${prsOnly}\nNo live claim, its lapsed claims not read, on: ABC-1.`).claimsRead
    && unread6.claimsUnread === 1 && unread6.missing === 0 && lookedUp.claimsUnread === 0,
    "a foreign ticket missing from a restore with no claim line, its brain not read, is counted apart from one the restore left out");

  // The splits added after the first run.
  ok(rep.goesStale.own.pr === 1 && rep.goesStale.summariesWithAnyOther === 0, "measure 2's split: a PR on the session's own branch that merges in the window is its own");
  const ownClaimRun = measure([await readTranscript([u(14, "bbbbbbbb"), u(15, "S: claim bbbbbbbb", { isCompactSummary: true }), u(15.1, "r"), u(25, "z")], refs, "s4")], refs, Infinity);
  ok(ownClaimRun.goesStale.claim.stale === 1 && ownClaimRun.goesStale.own.claim === 1 && ownClaimRun.goesStale.summariesWithAnyOther === 0, "measure 2's split: a claim labelled with the session's worktree, released in the window, is its own");
  const otherClaim = measure([await readTranscript([u(14, "dddddddd-1111"), u(15, "S: claim aaaaaaaa", { isCompactSummary: true }), u(15.1, "r"), u(150, "z")], refs, "s5")], refs, Infinity);
  ok(otherClaim.goesStale.claim.stale === 1 && otherClaim.goesStale.own.claim === 0 && otherClaim.goesStale.summariesWithAnyOther === 1, "measure 2's split: another worktree's claim ending in the window is not the session's own");
  const heldRefs = refsOf(prs.map((p) => (p.number === 101 ? { ...p, mergedAt: at(2.5), closedAt: at(2.5) } : p)), claims.map((c) => (c.issue === "ABC-12" ? { ...c, worktree: "calm-fox" } : c)));
  const heldPr = measure([await readTranscript([u(1, "x"), u(2, "S: PR 101", { isCompactSummary: true }), u(2.1, "r"), u(3, "y")], heldRefs, "s6")], heldRefs, Infinity);
  ok(heldPr.goesStale.pr.stale === 1 && heldPr.goesStale.own.pr === 1, "measure 2's split: a PR whose ticket the session's worktree holds is its own");
  ok(rep.foreign.worktrees.measured === 2 && rep.foreign.worktrees.tickets === 2 && rep.foreign.worktrees.foreign === 1 && rep.foreign.worktrees.summariesWithAny === 1, "measure 3's split counts sessions in a worktree");
  const uc = (h: number, text: string, more: Record<string, unknown> = {}) => L({ type: "user", timestamp: iso(h), cwd: "/r", message: { content: text }, ...more });
  const checkout = measure([await readTranscript([uc(1, "x"), uc(2, "S: ABC-12", { isCompactSummary: true }), uc(3, "y")], refs, "s7")], refs, Infinity);
  ok(checkout.foreign.foreign === 1 && checkout.foreign.worktrees.measured === 0 && checkout.foreign.worktrees.foreign === 0, "measure 3's split leaves out a session in the main checkout");

  // A claim the transcript made is the session's own, a copied summary counts once, the top holder.
  const madeReply = JSON.stringify({ outcome: "claimed", claim: { id: claims[0].id, issue: "ABC-12" }, token: "x" });
  const madeHere = measure([await readTranscript([...tool(1, "mcp__brain__claim_work", { ticket: "ABC-12" }, madeReply), u(2, "S: ABC-12, claim aaaaaaaa", { isCompactSummary: true }), u(2.1, "r"), u(150, "z")], refs, "s8")], refs, Infinity);
  ok(madeHere.foreign.foreign === 0 && madeHere.foreign.own === 1, "measure 3: a claim the transcript made is its own, whatever worktree its label names");
  ok(madeHere.goesStale.claim.stale === 1 && madeHere.goesStale.own.claim === 1, "measure 2's split: a claim the transcript made, ending in the window, is its own");
  const listed = JSON.stringify({ claims: [{ id: claims[0].id, issue: "ABC-12" }], truncated: false });
  const listedRun = measure([await readTranscript([...tool(1, "mcp__brain__list_claims", { ticket: "ABC-12" }, listed), u(2, "S: ABC-12", { isCompactSummary: true }), u(2.1, "r")], refs, "s9")], refs, Infinity);
  ok(listedRun.foreign.foreign === 1, "a claim another call listed is not one the transcript made");
  const renewed = JSON.stringify({ claim: { id: claims[0].id, issue: "ABC-12" } });
  const renewedRun = measure([await readTranscript([...tool(1, "mcp__brain__renew_claim", { id: claims[0].id }, renewed), u(2, "S: ABC-12", { isCompactSummary: true }), u(2.1, "r")], refs, "s10")], refs, Infinity);
  ok(renewedRun.foreign.foreign === 1, "only claim_work's reply (an outcome beside the claim) counts as made here; renew_claim's shape doesn't");
  ok(worktreeOfLabel("(worktree calm-fox;behind/b)") === "calm-fox", "a path prefix stops at ; and :, so `worktree X;…/…` still reads X");
  const twice = measure([read, read], refs, Infinity);
  ok(twice.summaries === 2 && twice.duplicates === 2, "a summary whose uuid an earlier transcript held counts once");
  ok(rep.duplicates === 0 && rep.foreign.topHolder.worktree === "other-tree" && rep.foreign.topHolder.summaries === 1 && rep.foreign.topHolder.summariesWithoutIt === 0,
    "the top holder is the worktree behind the most foreign summaries, and the count without it");

  // Naming is not observing: what a state query is, and the strict row.
  ok(queryKind("Bash", { command: "gh pr view 1049 --json state" }) === "pr" && queryKind("Bash", { command: "git -C /r log --oneline -3" }) === "pr"
    && queryKind("Bash", { command: "cd /r && gh -R o/r pr view 5 --json state | jq ." }) === "pr" && queryKind("Bash", { command: "git --no-pager -c x=y show HEAD" }) === "pr"
    && queryKind("mcp__brain__list_claims", {}) === "claim", "gh pr/run/api and git log/show, alone in their command, are PR queries; the claim tools claim queries");
  ok(queryKind("mcp__linear__get_issue", {}) === null && queryKind("Bash", { command: "cat notes.md; git log -1" }) === null
    && queryKind("Bash", { command: "grep -rn 'gh pr view' docs" }) === null, "a ticket's text, a command mixing a read of prose with a query, and a grep for a query are none");
  ok(prsInCommand("gh pr view 1049 --json state").join() === "1049" && prsInCommand("gh -R o/r pr merge 1049 --merge").join() === "1049"
    && prsInCommand("gh pr checks https://github.com/o/r/pull/77").includes(77) && prsActedOn("gh pr merge 1049 --merge; gh pr view 7").join() === "1049",
    "a command's PR arguments are read, and merge/close/ready/reopen are the session's own changes");
  ok(!isStateQuery("Read", { file_path: "/m/MEMORY.md" }) && !isStateQuery("Bash", { command: "grep -n 'PR 101' notes.md" }), "a Read or a grep names a reference without querying its state");
  ok(rep.staleAtRestoreQuery.pr.stale === 2 && rep.staleAtRestoreQuery.pr.unobserved === 5 && rep.staleAtRestoreQuery.claim.unobserved === 2,
    "the strict row takes T_o from the gh pr view result alone (PRs 101, 105 and the claim)");
  ok(rep.staleAtRestoreQuery.own.pr === 0 && rep.staleAtRestoreQuery.summariesWithAnyOther === 1, "measure 1's split: PRs 101 and 105 are not the session's own work");
  const ownStale = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr view 102" }, "PR 102 open"),
    u(31, "S: PR 102", { isCompactSummary: true, gitBranch: "me/work" }), u(31.1, "r")], refs, "s17")], refs, Infinity);
  ok(ownStale.staleAtRestoreQuery.pr.stale === 1 && ownStale.staleAtRestoreQuery.own.pr === 1 && ownStale.staleAtRestoreQuery.summariesWithAnyOther === 0,
    "measure 1's split: a PR on the session's own branch that merged after its last query is its own");
  // A query's PR arguments, the session's own changes, and ownership at the observation.
  const argOnly = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s18")], refs, Infinity);
  ok(argOnly.staleAtRestoreQuery.pr.stale === 1 && argOnly.staleAtRestoreQuery.pr.unobserved === 0, "a query whose answer names no PR observes the PR in its arguments");
  const mergedByMe = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    ...tool(5.01, "Bash", { command: "gh pr merge 101 --merge" }, ""), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s19");
  ok(mergedByMe.summaries[0].prsHere.has(101) && measure([mergedByMe], refs, Infinity).staleAtRestoreQuery.pr.stale === 0,
    "the session's own merge observes the PR when its answer arrives, and makes it the session's own");
  const created = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr create --title t --body b" }, "https://github.com/o/r/pull/102"),
    u(10, "S: PR 102", { isCompactSummary: true, gitBranch: "another" }), u(10.1, "r"), u(40, "z")], refs, "s20")], refs, Infinity);
  ok(created.goesStale.pr.stale === 1 && created.goesStale.own.pr === 1, "a PR the session created is its own, whatever branch it is on now");
  const releasedRefs = refsOf(prs, claims.map((c) => (c.issue === "ABC-12" ? { ...c, worktree: "calm-fox", endAt: at(5.2) } : c)));
  const heldThen = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr view 101" }, "PR 101 open"),
    u(10, "S: PR 101", { isCompactSummary: true, gitBranch: "another" }), u(10.1, "r")], releasedRefs, "s21")], releasedRefs, Infinity);
  ok(heldThen.staleAtRestoreQuery.pr.stale === 1 && heldThen.staleAtRestoreQuery.own.pr === 1 && heldThen.staleAtRestoreQuery.summariesWithAnyOther === 0,
    "measure 1 reads a PR as the session's own when its claim held the ticket at the observation, released at the merge before T_r");
  // What the session did itself, and what a read says.
  ok(queryKind("Bash", { command: "gh pr merge 102 --merge 2>&1 | tail -4; echo '=== state ==='; gh pr view 102 --json state" }) === "pr"
    && queryKind("Bash", { command: "gh pr merge 721 --merge && sleep 30" }) === "pr", "echo, printf, sleep and true segments don't stop a command being a query");
  ok(prsActedOn("bash ~/x/wait-and-merge.sh 847 abc123").join() === "847" && prsActedOn('/bin/bash "$HOME/x/watch-and-merge.sh" 791 sha').join() === "791",
    "a script whose name says it merges, given the PR first, acts on that PR");
  const scripted = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    ...tool(5.01, "Bash", { command: "bash ~/x/wait-and-merge.sh 101 abc" }, "waiting… merged"), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s22");
  ok(scripted.summaries[0].prsHere.has(101) && measure([scripted], refs, Infinity).staleAtRestoreQuery.pr.stale === 0, "a PR merged by the session's script is observed when the script answers, and is its own");
  const compound = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    ...tool(5.01, "Bash", { command: "cat notes.md; gh pr merge 101 --merge" }, ""), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s23");
  ok(measure([compound], refs, Infinity).staleAtRestoreQuery.pr.stale === 0, "a merge inside a compound command that is no query is still the session's own act, observed");
  const gitMention = await readTranscript([...tool(1, "Bash", { command: "git log --oneline -5" }, "abc1234 stacked on #101"),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s24");
  const gitMerge = await readTranscript([...tool(6, "Bash", { command: "git log --oneline -5" }, "def5678 Merge pull request #101 from me/x"),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s25");
  ok(gitMention.summaries[0].prs.get(101)?.seenQuery === null && gitMerge.summaries[0].prs.get(101)?.seenQuery === at(6),
    "a git read observes a PR by its merge commit's line, not by a commit message naming it");
  const failed = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, "HTTP 401: Bad credentials"),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s26");
  ok(failed.summaries[0].prs.get(101)?.seenQuery === null, "a failed read observes nothing");
  const releasedReply = JSON.stringify({ outcome: "released", claim: { id: claims[0].id, issue: "ABC-12" } });
  const released = await readTranscript([...tool(1, "mcp__brain__release_claim", { id: claims[0].id }, releasedReply), u(2, "S: ABC-12", { isCompactSummary: true }), u(2.1, "r")], refs, "s27");
  ok(!released.summaries[0].madeHere.has(claims[0].id), "release_claim's reply, of the same shape, doesn't make a claim the session's own: only claim_work's does");
  const refusedReply = JSON.stringify({ code: "WORK_CLAIMED", claim: { id: claims[0].id, issue: "ABC-12" } });
  const refused = await readTranscript([...tool(1, "mcp__brain__claim_work", { ticket: "ABC-12" }, refusedReply), u(2, "S: ABC-12", { isCompactSummary: true }), u(2.1, "r")], refs, "s28");
  ok(!refused.summaries[0].madeHere.has(claims[0].id), "a refused claim_work names the claim holding the work, which is not the session's: only a reply with an outcome counts");
  // The branch's PR, failed answers, the order counts, commands near a change, the frame's directories, the manifest.
  ok(branchPrVerbs("gh pr view --json state,mergedAt").reads && branchPrVerbs("gh pr merge --merge --delete-branch").acts
    && branchPrVerbs("gh pr checks --watch --interval 20").reads && !branchPrVerbs("gh pr view 101 --json state").reads && !branchPrVerbs("gh pr merge 101").acts,
    "gh pr <verb> with no number reads or acts on the current branch's PR; with a number it doesn't");
  const onBranch = (h: number, command: string, result: string, branch: string) => tool(h, "Bash", { command }, result, { gitBranch: branch });
  const branchMerge = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    ...onBranch(5.01, "gh pr merge --merge --delete-branch", "", "me/abc-12-x"), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s29");
  ok(branchMerge.summaries[0].prsHere.has(101) && measure([branchMerge], refs, Infinity).staleAtRestoreQuery.pr.stale === 0,
    "a merge with no number merges the branch's PR: the session's own act, observed");
  const isError = await readTranscript([L({ type: "assistant", timestamp: iso(1), message: { content: [{ type: "tool_use", id: "e1", name: "Bash", input: { command: "gh pr view 101 --json state" } }] } }),
    L({ type: "user", timestamp: iso(1), message: { content: [{ type: "tool_result", tool_use_id: "e1", is_error: true, content: "OPEN" }] } }),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s30");
  const bodyError = await readTranscript([...tool(6, "Bash", { command: "gh pr view 101" }, "title: fix x\nstate: MERGED\nFailed to reproduce once, then fixed"),
    u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s31");
  ok(isError.summaries[0].prs.get(101)?.seenQuery === null && bodyError.summaries[0].prs.get(101)?.seenQuery === at(6),
    "a result Claude Code marks is_error observes nothing; an error-like line inside a good answer's body doesn't void it");
  const outOfOrder = await readTranscript([u(1, "x"), u(6, "y"), u(4, "z"), u(4.5, "w"), u(8, "v"), u(7, "t")], refs, "o1");
  const stampedEarly = await readTranscript([u(1, "x"), u(10, "S", { isCompactSummary: true }), u(9.5, "r")], refs, "o2");
  ok(outOfOrder.backwards === 3 && stampedEarly.restoresBefore === 1 && read.backwards === 0, "entries stamped before an entry above, and restores before their summary, are counted");
  const near = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr view 102 --json state" }, '{"state":"OPEN"}'),
    ...tool(30.01, "Bash", { command: "cat ~/logs/watch-102.log" }, "merged"), u(31, "S: PR 102", { isCompactSummary: true, gitBranch: "me/work" }), u(31.1, "r")], refs, "s32")], refs, Infinity);
  ok(near.staleAtRestoreQuery.own.pr === 1 && near.staleAtRestoreQuery.ownNamedNear === 1, "an own-work stale PR a command of the session's named near the change is counted apart");
  const far = measure([await readTranscript([...tool(1, "Bash", { command: "gh pr view 102 --json state" }, '{"state":"OPEN"}'),
    ...tool(30.5, "Bash", { command: "cat ~/logs/watch-102.log" }, "merged"), u(31, "S: PR 102", { isCompactSummary: true, gitBranch: "me/work" }), u(31.1, "r")], refs, "s33")], refs, Infinity);
  ok(far.staleAtRestoreQuery.own.pr === 1 && far.staleAtRestoreQuery.ownNamedNear === 0, "a command half an hour after the change is not near it");
  const branchView = await readTranscript([...tool(1, "Bash", { command: "gh pr view 101 --json state" }, '{"state":"OPEN"}'),
    ...onBranch(6, "gh pr view --json state", '{"state":"MERGED"}', "me/abc-12-x"), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s34");
  ok(branchView.summaries[0].prs.get(101)?.seenQuery === at(6), "a read with no number observes the branch's PR");
  const dirs = mkdtempSync(join(tmpdir(), "census-frame-"));
  try {
    for (const d of ["P", "P--claude-worktrees-x", "P-attic"]) { mkdirSync(join(dirs, d)); writeFileSync(join(dirs, d, "a.jsonl"), ""); }
    ok(transcriptFiles(dirs, "P").length === 2, "the frame is the checkout's directory and its worktrees', not a sibling's");
    const grown = join(dirs, "P", "grown.jsonl");
    const first = `${u(1, "x")}\n`;
    writeFileSync(grown, first + `${u(2, "y")}\n`);
    const size = Buffer.byteLength(first);
    writeFileSync(grown, first + `${u(2, "y")}\n${u(1.5, "stamped before, written after")}\n`);
    const upTo = await readTranscript(linesOf(grown, size), refs, "g");
    const whole = await readTranscript(linesOf(grown), refs, "g");
    ok(upTo.entries === 1 && upTo.unparsed === 0 && whole.entries === 3 && (await readTranscript(linesOf(grown, 0), refs, "g")).entries === 0, "a manifest's size reads a transcript only up to it");
    ok(manifestOf('{"sizes":{"/a.jsonl":10}}')?.["/a.jsonl"] === 10 && manifestOf('{"sizes":{"/a":-1}}') === null && manifestOf("[]") === null, "a manifest is its sizes, each a whole number of bytes");
  } finally { rmSync(dirs, { recursive: true, force: true }); }
  // The tool-results and strict rows' T_o and gap; file order is not time order; a memory file's date.
  const readOnly = measure([await readTranscript([...tool(1, "Read", { file_path: "/m/MEMORY.md" }, "PR 101 open"), u(10, "S: PR 101", { isCompactSummary: true }), u(10.1, "r")], refs, "s11")], refs, Infinity);
  ok(readOnly.staleAtRestoreResults.pr.stale === 1 && readOnly.staleAtRestoreQuery.pr.unobserved === 1 && readOnly.staleAtRestoreQuery.pr.stale === 0,
    "a Read's result naming a PR sets the tool-results T_o but not the strict one");
  ok(rep.staleAtRestore.gap.n === 7 && rep.staleAtRestore.gap.p50 !== null && rep.staleAtRestoreQuery.gap.n === 2 && rep.staleAtRestoreQuery.gap.p50 === 9,
    "the gap from T_o to the summary is reported per row, in hours (gh pr view at h 1, summary at h 10)");
  const backwards = await readTranscript([u(1, "x"), u(6, "PR 101"), u(4, "S: PR 101", { isCompactSummary: true }), u(4.5, "r"), u(8, "z"), u(7, "late")], refs, "s12");
  const b0 = backwards.summaries[0];
  ok(b0.prs.get(101)?.seen === at(4) && b0.restoreAt === at(4.5) && b0.endAt === at(8), "T_o is never after its summary, and the window ends at the latest entry, not the last line");
  ok(measure([backwards], refs, Infinity).staleAtRestore.pr.stale === 0, "an entry stamped after the summary but above it doesn't make a reference stale");
  const earlyRestore = await readTranscript([u(1, "PR 102"), u(10, "S: PR 102", { isCompactSummary: true }), u(9.5, "restore stamped early"), u(20, "z")], refs, "s13");
  ok(earlyRestore.summaries[0].restoreAt === at(10), "a restore stamped before its summary reads as at the summary");
  const latestSeen = await readTranscript([u(3, "PR 102"), u(2, "PR 102 again"), u(10, "S: PR 102", { isCompactSummary: true }), u(11, "r")], refs, "s14");
  ok(latestSeen.summaries[0].prs.get(102)?.seen === at(3), "T_o is the latest time a reference was named, not the last line naming it");
  const firstByTime = await readTranscript([...tool(5, "Read", { file_path: "/r/x.ts" }, "x"), ...tool(1, "Read", { file_path: "/r/x.ts" }, "x"),
    u(3, "S", { isCompactSummary: true }), u(3.1, "r"), ...tool(4, "Read", { file_path: "/r/x.ts" }, "x")], refs, "s16");
  ok(firstByTime.summaries[0].rereads === 1, "a path's first Read is its earliest by time, so one stamped before the summary makes a later Read a re-read");
  const backToBack = await readTranscript([u(1, "x"), u(2, "S1", { isCompactSummary: true }), u(3, "S2", { isCompactSummary: true }), u(4, "y")], refs, "s15");
  ok(backToBack.summaries[0].restoreAt === at(3) && backToBack.summaries[0].endAt === at(3) && measure([backToBack], refs, Infinity).unrestored === 0,
    "a summary straight after another is the first entry after it: the first is restored, its window empty");
  ok(frontmatterModified("---\nname: x\nmetadata:\n  modified: 2026-12-13 04:30:00Z\n---\nbody") === Date.parse("2026-12-13T04:30:00Z"), "a nested `modified:` with a space in its time reads whole");
  ok(frontmatterModified("---\nmodified: 2026-12-13T04:30:00Z\nbody, never closed") === null && frontmatterModified("no frontmatter\nmodified: 2026-12-13T04:30:00Z") === null,
    "an unclosed frontmatter, or none, gives no stamp");
  const tmp = mkdtempSync(join(tmpdir(), "census-"));
  try {
    const f = join(tmp, "m.md");
    writeFileSync(f, "---\nmetadata:\n  modified: 2026-01-01T00:00:00Z\n---\nedited since\n");
    const mtime = lstatSync(f).mtimeMs;
    ok(modifiedOfFile(f) === mtime, "a memory file edited after its stamp is dated by its mtime, the later of the two");
    utimesSync(f, new Date("2025-06-01T00:00:00Z"), new Date("2025-06-01T00:00:00Z"));
    ok(modifiedOfFile(f) === Date.parse("2026-01-01T00:00:00Z"), "a stamp later than the mtime dates the file");
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  // Measure 4.
  const index = [
    "- [A](a.md) — PR 101 next: merge",
    "- [B](b.md) — PR 103 open, claim aaaaaaaa",
    "- [C](c.md) — nothing named",
    "- [D](d.md) — PR 102",
    "- [E](e.md) — PR 102 in review",
    "not a line",
  ].join("\n");
  const dates: Record<string, number | null> = { "a.md": at(2), "b.md": at(2), "c.md": at(2), "d.md": null, "e.md": at(2) };
  const mem = measureMemory(index, refs, at(50), (f) => dates[f] ?? null);
  ok(mem.lines === 5 && mem.linesWithRefs === 4 && mem.refs === 5 && mem.undated === 1, "measure 4 reads index lines, their references and the undated ones");
  ok(mem.stale === 2 && mem.staleLines === 2, "measure 4: PRs 101 and 102 merged since their lines' files were modified; PR 103 and the claim haven't moved");
  ok(mem.afterNow === 0 && measureMemory("- [A](a.md) — PR 101", refs, at(50), () => at(60)).afterNow === 1, "a linked file dated after --now is counted: a copy that didn't keep file times");
  ok(firstChange([at(5)], at(5), at(10)) === null && firstChange([at(5)], at(4), at(5)) === at(5), "a change at a window's start is outside it, one at its end inside");

  // Inputs.
  ok(prsOf([{ number: 1, createdAt: iso(0), mergedAt: null, closedAt: null, headRefName: "me/abc-7-x" }], keys)?.[0].ticket === "ABC-7", "--prs reads gh's fields and the branch's ticket");
  ok(prsOf([{ number: 1 }], keys) === null && prsOf({}, keys) === null, "--prs that is not gh's list is refused");
  ok(bucketOf(H - 1) === "under 1 h" && bucketOf(H) === "1 to 4 h" && bucketOf(24 * H) === "24 h or more", "the buckets' edges");
  const text = render({ ...rep, transcripts: 1, memory: mem, claimsNoWorktree: { none: 1, of: 5, recorded: 2 } });
  ok(!/Summary:|talking of|continue/.test(text), "the report prints no transcript text");
  ok(/claims naming no worktree, recorded or in the label: 1 of 5; 2 recorded theirs/.test(text), "the report says how many claims name no worktree and how many recorded theirs (mutation pass)");
  ok(/1\. Stale at restore/.test(text) && /5\. Recall proxy/.test(text) && /6\. The restore after a compaction/.test(text), "the report prints every measure");
  const m6text = render({ ...rep, transcripts: 1, memory: mem, claimsNoWorktree: { none: 1, of: 5, recorded: 2 }, restore: {
    since: "2026-12-16T15:33:00.000Z", summaries: 10, restored: 11, silent: 12, misplaced: 13, unrestored: 14,
    foreign: { tickets: 101, marked: 15, elsewhere: 16, unlookedPr: 17, cut: 18, claimsUnread: 19, missing: 20 }, stalePrs: { prs: 102, current: 21, wrong: 22, missing: 23 } } });
  ok(m6text.includes("written since 2026-12-16T15:33:00.000Z") && m6text.includes("11 of 10 restored summaries had the restore after them; 12 had the restore hook's output and no restore in it")
    && m6text.includes("13 had its output stamped before them, 14 had none")
    && m6text.includes("foreign tickets (measure 3): 101; marked another worktree's 15 (14.9%), listed in another group 16, reached only through a PR it did not look up 17, missing where a cut could hide them 18, missing with no claim line read 19, missing 20")
    && m6text.includes("PRs stale at restore (measure 1, any entry): 102; given their state at T_r 21 (20.6%), given another 22, not listed 23"),
    "measure 6's report prints each count in its place, every count a value of its own");

  console.log(`\n${pass} passed, ${fail} failed`);
  return fail ? 1 : 0;
}

const SPEC = { transcripts: "one", projects: "one", prs: "one", claims: "one", memory: "one", manifest: "one", before: "one", now: "one", "restores-since": "one", json: "none", "self-check": "none" } as const;
const USAGE = "usage: bun compaction-census.ts --transcripts DIR --projects PREFIX --prs FILE --claims FILE [--memory FILE] [--manifest FILE] [--before ISO] [--now ISO] [--restores-since ISO] [--json] | --self-check\n  The header of evals/compaction-census.ts says what each does.";

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); return 0; }
  const cli = scanArgs(argv, SPEC);
  if ("error" in cli) { console.error(`compaction-census.ts: ${cli.error}\n${USAGE}`); return 2; }
  if (cli.has("self-check")) return selfCheck();
  for (const k of ["transcripts", "projects", "prs", "claims"] as const) if (!cli.has(k)) { console.error(`compaction-census.ts: --${k} is needed\n${USAGE}`); return 2; }
  const read = (k: "prs" | "claims" | "memory"): string | null => {
    try { return readFileSync(cli.value(k)!, "utf8"); } catch (e) { console.error(`compaction-census.ts: --${k} could not be read (${(e as NodeJS.ErrnoException).code ?? "unreadable"})`); return null; }
  };
  const timeOf = (k: "before" | "now" | "restores-since", absent: number): number | null => {
    if (!cli.has(k)) return absent;
    const t = nowOf(cli.value(k)!);
    if (Number.isNaN(t)) { console.error(`compaction-census.ts: --${k} takes an ISO time with its zone (2026-12-13T05:00:00Z)`); return null; }
    return t;
  };
  const before = timeOf("before", Infinity), now = timeOf("now", Date.now()), restoresSince = timeOf("restores-since", -Infinity);
  if (before === null || now === null || restoresSince === null) return 2;
  const claimsText = read("claims"), prsText = read("prs");
  if (claimsText === null || prsText === null) return 2;
  // The memory index is read before the transcripts, so a wrong path is refused before minutes of reading.
  const index = cli.has("memory") ? read("memory") : null;
  if (cli.has("memory") && index === null) return 2;
  const got = claimsFromText(claimsText);
  if (got === "truncated") { console.error("compaction-census.ts: --claims's last page says more follow: walk list_claims to the end"); return 2; }
  if (!got) { console.error("compaction-census.ts: --claims is no claims list (what db/claim-report.ts --from reads)"); return 2; }
  if (!got.rows.length) { console.error("compaction-census.ts: --claims holds no claim it can read: every summary would read as before claims began"); return 2; }
  const claims = got.rows.map(claimOf);
  let prsJson: unknown;
  try { prsJson = JSON.parse(prsText); } catch { prsJson = null; }
  const prs = prsOf(prsJson, new Set(claims.map((c) => c.issue)));
  if (!prs) { console.error("compaction-census.ts: --prs is not gh pr list's JSON (number, createdAt, mergedAt, closedAt, headRefName)"); return 2; }
  if (!prs.length) { console.error("compaction-census.ts: --prs holds no PR"); return 2; }
  const refs = refsOf(prs, claims);
  let files: string[];
  try { files = transcriptFiles(cli.value("transcripts")!, cli.value("projects")!); } catch (e) { console.error(`compaction-census.ts: --transcripts could not be read (${(e as NodeJS.ErrnoException).code ?? "unreadable"})`); return 2; }
  if (!files.length) { console.error("compaction-census.ts: no transcript under --transcripts in the --projects directory or its worktrees'"); return 2; }
  // --manifest: the transcripts' sizes when the inputs were taken, written on the first run and read after.
  let sizes: Record<string, number> | null = null;
  if (cli.has("manifest")) {
    const mp = cli.value("manifest")!;
    let text: string | null = null;
    try { text = readFileSync(mp, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") { console.error(`compaction-census.ts: --manifest could not be read (${(e as NodeJS.ErrnoException).code ?? "unreadable"})`); return 2; }
    }
    if (text === null) {
      sizes = Object.fromEntries(files.map((f) => [f, lstatSync(f).size]));
      writeFileSync(mp, JSON.stringify({ takenAt: new Date().toISOString(), sizes }, null, 1), { mode: 0o600 });
      console.error(`compaction-census.ts: --manifest written: ${files.length} transcripts at their sizes now; a later run with it reads each only up to that size`);
    } else {
      sizes = manifestOf(text);
      if (!sizes) { console.error("compaction-census.ts: --manifest is no manifest this census wrote ({ sizes: { path: bytes } })"); return 2; }
      const missing = files.filter((f) => !(f in sizes!)).length;
      if (missing) console.error(`compaction-census.ts: --manifest: ${missing} transcripts made since it was taken are left out`);
    }
  }
  const reads: TranscriptRead[] = [];
  for (const f of files) {
    if (sizes && !(f in sizes)) continue;
    const rl = linesOf(f, sizes?.[f]);
    reads.push(await readTranscript(rl, refs, basename(f, ".jsonl"), before));
  }
  let memory: Report["memory"] = null;
  if (index !== null) {
    const dir = dirname(cli.value("memory")!);
    // A link is a file beside the index (`x.md`, `./x.md`); one elsewhere is left undated, not followed.
    memory = measureMemory(index, refs, now, (file) => { const f = file.replace(/^\.\//, ""); return f.includes("/") ? null : modifiedOfFile(join(dir, f)); });
  }
  const report: Report = { transcripts: files.length, ...measure(reads, refs, before, restoresSince), memory,
    claimsNoWorktree: noWorktreeTally(claims) };
  if (got.rows.every((r) => r.releasedAt === null)) console.error("compaction-census.ts: --claims: no claim in it has been released, so it was likely read without include_ended; measure 3 and the ownership splits read only what it holds");
  if (got.warning) console.error(`compaction-census.ts: --claims: ${got.warning}`);
  if (got.unread) console.error(`compaction-census.ts: --claims: ${got.unread} entries could not be read as claims and are left out`);
  console.log(cli.has("json") ? JSON.stringify(report, null, 2) : render(report));
  return 0;
}

if (import.meta.main) process.exit(await main());
