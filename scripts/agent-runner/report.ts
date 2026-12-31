#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * report.ts — how the runner's runs fared (SMD-4091 PR 1; docs/agent-runner.md, "The pilot"): a report of each run and
 * a summary over them. Read-only. It reads:
 *
 *   - the run records (record.ts), each whole;
 *   - what is left beside a record, by name alone: its work trees, and whether its claim's token file is still there
 *     (claims.ts `tokenState`, an lstat: no token is opened);
 *   - for a run that opened a PR, GitHub, as step 0 reads it (github.ts `prReads`: a public repository's reads, with
 *     the optional read token, never the App's): the PR's state, the commits made on it after the runner's own, and
 *     what CI's first go at the commit the runner pushed came to.
 *
 * The command writes nothing, takes no lock (a record is replaced whole, by rename), and reads no key but that read
 * token. It waits for what it printed to leave before it exits, so a report piped to another command arrives whole
 * (`Io.outDone`, SMD-5579). A read of GitHub that fails leaves its fields `unread`, said under the summary; what the record kept of
 * GitHub's word when the PR ended stands in (`kept`), else the record's own word where it has one (`prEnd`, `ci`),
 * counted apart where it means less. `--no-github` reads the records alone.
 *
 * The runner keeps each run's report beside its record too (SMD-4091 PR 2: `keepReading`, called by live.ts at a run's
 * end and by reconcile.ts in step 0; reading.ts is the file's shape). `--json` gives what such a file holds that no
 * record does: each session's token counts, not summed, and where the findings' text is.
 *
 * What the summary gives (the pilot's measures): the PRs merged unchanged, merged after changes and closed unmerged;
 * whether CI passed on the runner's own commit at its first go; what a record shows left behind; and each ticket's
 * time and cost. What it can't see is said on the summary's last line, every time (`NOT_READ`).
 *
 * Nothing printed is model text: a record's notes are never printed, a finding or a command only counted. The ticket
 * ids, branch names and gate check names are the runner's own; CI's workflow names come through `said` (github.ts).
 * A record is JSON from disk all the same, so each of its words is shown printable, on one line, before it is printed.
 * Printable is not inert: a workflow's name or GitHub's words can hold a mention or a link, so a report pasted into a
 * ticket or a PR goes in a code block (the README says so). The report itself names no path of this machine.
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/report.ts [--since <YYYY-MM-DD>] [--json] [--no-github]
 *   bun scripts/agent-runner/report.ts --self-check     # on fixtures, offline
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { claimsDir, tokenState } from "./claims.ts";
import { RUNNER_DIR, START_FLAGS, masker, noRedirect, parseConfig, privateDirProblem, readKey, readOwnedFile, riskyEnv, safeJson, shown, startFlagsProblem, streamEnded } from "./dry-run.ts";
import type { Fetch } from "./facts.ts";
import { central } from "./gates.ts";
import { PUSH_BRANCH, botLogin, prReads, type PrReads } from "./github.ts";
import { RUN_LIMITS, parseOptions } from "./limits.ts";
import { USAGE_NOTE, findingsTextOf, readReading, sameSaid, shownReading, usageOf, type Reading, type ShownReading } from "./reading.ts";
import { ROUND_PUSH_WAITS_MIN } from "./round-push.ts";
import { STEP7_MERGES, STEP7_READS } from "./round-run.ts";
import { DEFAULT_STATE, SESSION_UNENDED, STEPS, clonePath, isRound, lastPushedHead, listRuns, readRecord, readRounds, reportFile, reviewCheckout, runDir, suitesCheckout, suitesInstallCheckout, updateRecord, writeJsonWhole, type ReviewCounts, type RunRecord } from "./record.ts";

// ── What a report is read from ──────────────────────────────────────────────────────────────────────────────────────

/** What is left beside a record, by name alone: the work trees still in its directory, and what is at its claim's token path. */
export type Beside = { trees: string[]; token: "file" | "none" | "odd" };

/** A claim id as the brain gives one: a uuid, so a record's is a safe file name. */
const CLAIM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether anything is at `path`, never following a link; a path that can't be read counts as there. */
function there(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

/**
 * A run's record, read by its directory and named as it. A run is its directory: the report's row is named by it, and
 * what is left beside the record is looked for there (`besideOf`), whatever name the record gives itself.
 */
export function readRun(state: string, name: string): RunRecord {
  const r = readRecord(runDir(state, name));
  r.run = name;
  return r;
}

/** What is left beside a run's record (one `readRun` gave): each work tree run.ts deletes at a run's end that is still there, and its claim's token. */
export function besideOf(state: string, runnerDir: string, r: RunRecord): Beside {
  const dir = runDir(state, r.run);
  const trees = ([["clone", clonePath(dir)], ["review", reviewCheckout(dir)], ["suites", suitesCheckout(dir)], ["suites-install", suitesInstallCheckout(dir)]] as const).filter(([, p]) => there(p)).map(([name]) => name);
  const token = typeof r.claimId === "string" && CLAIM_ID.test(r.claimId) ? tokenState(claimsDir(runnerDir), r.claimId) : "none";
  return { trees, token };
}

/** The reads of GitHub a report makes (github.ts `prReads`). */
export type ReportGitHub = Pick<PrReads, "pr" | "commits" | "ciFirst">;

/**
 * What GitHub said of a run's PR: the PR, its commits and CI's first go at the runner's commit (each null when not
 * asked: the PR itself unread, or for CI the record naming no commit). `unasked`: GitHub was asked nothing at all for
 * the run, its record's PR number being none GitHub gives or its branch none the runner makes; that is no read
 * that failed.
 */
export type GitHubFacts = {
  pr: Awaited<ReturnType<PrReads["pr"]>>;
  commits: Awaited<ReturnType<PrReads["commits"]>> | null;
  ci: Awaited<ReturnType<PrReads["ciFirst"]>> | null;
  unasked?: true;
};

/** A commit id as git prints one. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Reads GitHub for a run that opened a PR; null for one that didn't. No read throws (`prReads`). A PR that can't be
 * read has nothing more asked of it, so a GitHub that doesn't answer costs a run one request's wait, not three.
 */
export async function githubFacts(gh: ReportGitHub, r: RunRecord): Promise<GitHubFacts | null> {
  if (typeof r.pr !== "number") return null;
  // A record is JSON from disk: a PR number that is none (1.5, -7, 1e999) and a branch that isn't one the runner makes
  // are sent nowhere, and the branch comes back in no answer.
  if (!Number.isSafeInteger(r.pr) || r.pr <= 0) return { pr: { ok: false, detail: "the record's PR number isn't one GitHub gives, so GitHub isn't asked for it" }, commits: null, ci: null, unasked: true };
  if (typeof r.branch !== "string" || !PUSH_BRANCH.test(r.branch)) return { pr: { ok: false, detail: `PR #${r.pr}: the record's branch isn't one the runner makes, so GitHub isn't asked for it` }, commits: null, ci: null, unasked: true };
  const pr = await gh.pr(r.pr, r.branch);
  if (!pr.ok) return { pr, commits: null, ci: null };
  const commits = await gh.commits(r.pr);
  // CI's first go at the first run's commit, the pilot's share, whatever rounds pushed after it: a round's CI is step
  // 0's to say, never a first time (the maintainer's call, SMD-5327 PR 2a review pass 2).
  const ci = typeof r.head === "string" && COMMIT_ID.test(r.head) ? await gh.ciFirst(r.head) : null;
  return { pr, commits, ci };
}

// ── One run's report ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * How a run fared, one of these for every run. The first five are a PR's (the ticket's "merged unchanged, merged
 * after changes, closed", one merged whose commits couldn't be read, and one still open); the rest opened none, or
 * none the record names. `publish unfinished`: at its publish with no PR recorded, in flight or owed to step 0.
 * `unsettled`: no outcome yet: at work, or stopped and not found yet (`why` says which, by how long ago it started);
 * or an outcome the runner writes only with a PR (`published`), in a record that names none.
 *
 * A rework round's own record (record.ts `isRound`, SMD-5327 PR 2c-1) fares as a round, by the same outcomes
 * (`roundFateOf`): `round pushable`, its gate and step 7 passed and its work ended (`workEndedAt`), its push to come or
 * under way (round-push.ts `roundPush`), with no outcome yet; `round ended short`, a work failure (the way out, a
 * conflict at the merge, a limit, the gate, a push refused before it was sent), whose label comes off; `round
 * environment end`, an environment failure (a service not answering, the install, `main` kept changing at step 7 or
 * changed before the push, step 8 ending it `again`, step 8 or the claim's renewal past its tries, a push not sent or
 * left unknown), whose label stays for a later tick; `round no-op`, its worker made no change to the round's base's
 * tree (run.ts `roundNoOp`);
 * `round pushed`, its push landed (`published`, SMD-5327 PR 2c-3a); `round handed over` (`handed-over`), someone acted
 * on the ticket or its work, step 8 found the ticket closed (its entry marked `closed`, the ticket left as it is) or
 * couldn't confirm it (a limit or a read of the runner's, nobody's act: its entry not marked `acted`), or the claim is
 * no longer the runner's, a hand-over step 0 settles (SMD-5327 PR 2c-3a review pass 3).
 */
export const FATES = [
  "merged unchanged",
  "merged after changes",
  "merged, changes unread",
  "closed unmerged",
  "PR open",
  "publish unfinished",
  "gate passed, not published",
  "work failure",
  "environment failure",
  "handed over",
  "no-op",
  "round pushable",
  "round ended short",
  "round environment end",
  "round no-op",
  "round pushed",
  "round handed over",
  "unsettled",
] as const;
export type Fate = (typeof FATES)[number];

/**
 * A run's PR. `state` is GitHub's now, or the record's last word (`from`). `changes`: whether a commit that isn't a
 * merge was made on the PR after the commit the runner pushed (`commitsAfter` of them, beside `mergesAfter` merges,
 * which a branch kept up with main gathers and which count as no change); `some` too when the runner's commit is no
 * longer among the PR's (its history was rewritten). `letGo`: the runner gave the PR up while it was open, handed to a
 * person or its claim taken. `from`, here and in `CiReport`, is whose word it is, not when it was read: `github` is
 * what GitHub itself said of the PR, its commits or CI's first go; `record` is step 0's lesser word, which for CI the
 * summary counts apart. A CI report that is `unread` says `github` when GitHub was asked and gave nothing the record
 * could stand in for.
 */
export type PrReport = ChangesAfter & {
  number: number;
  state: "open" | "merged" | "closed";
  letGo: "handed" | "taken" | null;
  from: "github" | "record";
};

/** What was made on a PR after the runner's own commit (`changesAfter`). */
export type ChangesAfter = { changes: "none" | "some" | "unread"; commitsAfter: number | null; mergesAfter: number | null };

/**
 * CI's first go at the commit the runner pushed: each workflow's first run there, at its first attempt (github.ts
 * `ciFirst`).
 *   - `passed`: every workflow's first go passed, whatever a later re-run came to.
 *   - `passed on a re-run`: a first go failed, and CI passes on the commit now.
 *   - `failed`: a first go failed (`failed` names the workflows), and CI doesn't pass there now.
 *   - `cut short`: no first go failed, and one was cancelled, as a later push cancels the runs on the commit before
 *     it. Neither a pass nor a failure. GitHub doesn't say who cancelled a run, so a cancelled first go counts as
 *     failed instead when any of three things shows no push did it (`cutShort`): the PR's head is still the runner's
 *     commit; the run was re-run; or step 0 had recorded CI on this commit, which it does only once every run there
 *     has finished with the head unmoved. Measured on this repository's 5,970 runs (review pass 4): of 48 cancelled
 *     runs never re-run, 45 were superseded by a newer run; all 4 cancelled first attempts that were re-run had hit a
 *     job's time limit.
 *   - `unfinished`: no first go failed, and one is still going or queued, whatever was cancelled beside it. `none`:
 *     GitHub has no run on the commit.
 * From the record (`from`), when GitHub isn't read: step 0's first finished read of CI on the commit, which is
 * `passed` or `failed` alone. It knows no re-run, counts a cancelled run as failed, and has no word at all once the
 * PR's head has moved before CI finished: such a PR reads `unread`.
 */
export type CiReport = { result: "passed" | "passed on a re-run" | "failed" | "cut short" | "unfinished" | "none" | "unread"; failed: string[]; from: "github" | "record" };

/** One run's report: its record's facts, as counts and the runner's own words, and what GitHub said of its PR. */
export type Report = {
  run: string;
  ticket: string;
  branch: string;
  startedAt: string;
  fate: Fate;
  /** For a run with no PR: where it stopped, in the runner's words (found dead, the gate's failed checks, a bound, the step), and `stopped`, the kind of place, which the summary counts by. */
  why: string | null;
  stopped: string | null;
  pr: PrReport | null;
  ci: CiReport | null;
  /** From its start to the end of its own work (record.ts `workEndedAt`; or, for a record from before that was kept, its `endedAt` when the run has no PR, was not found dead, and the end is within RUN_MAX_MIN of the start); null when the record doesn't say. */
  minutes: number | null;
  /** The sessions' reported cost; `costWhole` false when a session's cost isn't in the record, so the run cost more. */
  costUsd: number;
  costWhole: boolean;
  sessions: number;
  review: ReviewCounts | null;
  checks: { ran: number; passed: number; failed: number; unended: number } | null;
  /** The runner's container suites: how many ran and passed, or that the step didn't run. */
  suites: { ran: number; passed: number } | "not run" | null;
  gate: { pass: boolean; failed: string[]; ciCheckFiles: number } | null;
  /** What the record shows left behind, each in the runner's words (`rulesOf`). */
  rules: string[];
  /** The run's work ended less than REST_MIN ago with something still beside it: not judged yet. */
  settling: boolean;
  /** What couldn't be read for this run, in the runner's words. */
  unread: string[];
  /** A rework round's (SMD-5327 PR 2a): its number and the PR it worked, the published run's, which its record names (`RunRecord.round`); absent on any other run's. A round opens no PR, so it counts among the runs with none. */
  round?: { n: number; pr: number };
};

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
/** The most strings of one list of a record's that a report takes: the gate has fewer checks than this, and a row is as wide as its longest cell. */
const LIST_MAX = 30;
/** How much of a failed read's words is kept: GitHub's, which may quote what was asked. */
const DETAIL_MAX = 300;
/** A record is JSON from disk: each string of a list, shown printable on one line (dry-run.ts `shown`), so nothing a record holds can write to the terminal; the first LIST_MAX of them. */
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, LIST_MAX).map((x) => shown(x, 120)) : []);
/** One of a record's own words, shown the same way; `fallback` when it isn't a string. */
const word = (v: unknown, fallback = ""): string => (typeof v === "string" ? shown(v, 120) : fallback);
/** A time as the runner writes one (`toISOString`): `Date.parse` alone reads "12" as a date. */
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Such a time in milliseconds; NaN for anything else. */
const timeOf = (v: unknown): number => (typeof v === "string" && ISO_Z.test(v) ? Date.parse(v) : Number.NaN);

/**
 * The commits made on a PR after the runner's own (`head`), from the PR's commits, oldest first. A commit with two
 * parents or more is a merge, counted apart. The runner's commit missing from a list GitHub gave whole means the PR's
 * history was rewritten: `some`. A list GitHub cut (`more`) can't show that nothing followed: `unread` unless a change
 * is already in sight.
 */
export function changesAfter(head: string | null, commits: { sha: string; parents: number }[], more: boolean): ChangesAfter {
  const unread = { changes: "unread", commitsAfter: null, mergesAfter: null } as const;
  if (head === null) return unread;
  const at = commits.findIndex((c) => c.sha === head);
  if (at < 0) return more ? unread : { changes: "some", commitsAfter: null, mergesAfter: null };
  const after = commits.slice(at + 1);
  const own = after.filter((c) => c.parents < 2).length;
  if (own === 0 && more) return unread;
  return { changes: own > 0 ? "some" : "none", commitsAfter: own, mergesAfter: after.length - own };
}

const KEPT_CHANGES = ["none", "some", "unread"] as const;
const KEPT_CI = ["passed", "passed on a re-run", "failed", "cut short", "unfinished", "none", "unread"] as const;

/** What a record keeps of GitHub's word on a PR that ended (record.ts `kept`), as `keptOf` reads it back. */
export type Kept = { pr: ChangesAfter & { state: "merged" | "closed" }; ci: { result: CiReport["result"]; failed: string[] } | null; unread: string[]; again: boolean };

/**
 * What GitHub said of a run's PR when step 0 settled it as merged or closed, as the record keeps it (SMD-4091 PR 2).
 * It is GitHub's word still, read then, and stands where GitHub isn't read now or doesn't answer. `again` says the
 * read it is from had no answer for CI, so step 0 makes it again while it is due (reconcile.ts `reportReadDue`). A
 * record is JSON from disk, so a `kept` that isn't one the runner writes is none.
 */
export function keptOf(r: RunRecord): Kept | null {
  const k = r.kept as unknown;
  if (typeof k !== "object" || k === null) return null;
  const { pr, ci, unread } = k as { pr?: Record<string, unknown> | null; ci?: Record<string, unknown> | null; unread?: unknown };
  if (typeof pr !== "object" || pr === null || (pr.state !== "merged" && pr.state !== "closed")) return null;
  const changes = KEPT_CHANGES.find((c) => c === pr.changes);
  if (changes === undefined) return null;
  const n = (v: unknown): number | null => (isCount(v) ? v : null);
  const result = typeof ci === "object" && ci !== null ? KEPT_CI.find((c) => c === ci.result) : undefined;
  return {
    pr: { state: pr.state, changes, commitsAfter: n(pr.commitsAfter), mergesAfter: n(pr.mergesAfter) },
    ci: result === undefined ? null : { result, failed: strings(ci?.failed) },
    unread: (Array.isArray(unread) ? unread : []).filter((x): x is string => typeof x === "string").slice(0, LIST_MAX).map((x) => shown(x, DETAIL_MAX)),
    again: (k as { again?: unknown }).again === true,
  };
}

/**
 * What step 0 keeps in a record of one read of GitHub (`keptOf` reads it back): the PR and CI's first go as `reportOf`
 * gives them from that read, and what GitHub answered but couldn't tell (a list of commits it cut, a record that
 * names no commit). A failed request's words are never kept (review pass 1: kept, they stood for good, repeated in
 * every later report).
 *
 * Null unless GitHub itself said the PR is merged or closed and answered for its commits: an open PR's facts can still
 * change, and the PR's state alone is no more than the record has. A read that answered for those and not for CI is
 * kept with no word of CI and `again` set, so what it did answer stands while step 0 asks again (review pass 2: kept
 * all or nothing, the answered half was lost whenever the run finished in the same tick, which is the usual tick).
 */
export function keptFrom(r: RunRecord, gh: GitHubFacts | null, readAt: string): NonNullable<RunRecord["kept"]> | null {
  if (!gh?.pr.ok || gh.pr.state === "open") return null;
  if (gh.commits?.ok !== true) return null;
  const unread: string[] = [];
  const pr = prOf(r, gh, unread);
  if (pr === null || pr.state === "open") return null;
  const unanswered = gh.ci?.ok === false;
  const ci = unanswered ? null : ciOf(r, gh, []);
  return { readAt, pr: { state: pr.state, changes: pr.changes, commitsAfter: pr.commitsAfter, mergesAfter: pr.mergesAfter }, ci: ci !== null && ci.from === "github" ? { result: ci.result, failed: ci.failed } : null, unread, ...(unanswered ? { again: true as const } : {}) };
}

function prOf(r: RunRecord, gh: GitHubFacts | null, unread: string[]): PrReport | null {
  if (typeof r.pr !== "number") return null;
  const letGo = r.prEnd?.state === "handed" || r.prEnd?.state === "taken" ? r.prEnd.state : null;
  if (gh?.pr.ok) {
    // What was made after the commit the runner last pushed (a round's, once its push landed: SMD-5327 PR 2a).
    const head = lastPushedHead(r);
    let changes: ChangesAfter = { changes: "unread", commitsAfter: null, mergesAfter: null };
    if (gh.commits?.ok) {
      changes = changesAfter(head, gh.commits.commits, gh.commits.more);
      if (changes.changes === "unread") unread.push(head === null ? (readRounds(r).unsettled !== null ? `PR #${r.pr}: whether a rework round's push landed isn't settled, so its changes can't be told` : `PR #${r.pr}: the record names no commit the runner pushed, so its changes can't be told`) : `PR #${r.pr} has as many commits as GitHub lists, so its changes can't be told`);
    } else if (gh.commits) {
      unread.push(shown(gh.commits.detail, DETAIL_MAX));
      // GitHub answers for the PR and not for its commits: what the record kept of them stands in, while the PR is
      // still as it was then (review pass 1: the kept word stood in only when the PR's own read failed).
      const kept = keptOf(r);
      if (kept && kept.pr.state === gh.pr.state) {
        unread.push(...kept.unread);
        changes = { changes: kept.pr.changes, commitsAfter: kept.pr.commitsAfter, mergesAfter: kept.pr.mergesAfter };
      }
    }
    return { number: r.pr, state: gh.pr.state, ...changes, letGo, from: "github" };
  }
  if (gh && !gh.pr.ok) unread.push(shown(gh.pr.detail, DETAIL_MAX));
  // GitHub's word as step 0 kept it when the PR ended, with what that read couldn't tell.
  const kept = keptOf(r);
  if (kept) {
    unread.push(...kept.unread);
    return { number: r.pr, ...kept.pr, letGo, from: "github" };
  }
  // The record's own word: its PR ended as step 0 read it, or was open when last read.
  const state = r.prEnd?.state === "merged" ? "merged" : r.prEnd?.state === "closed" ? "closed" : "open";
  return { number: r.pr, state, changes: "unread", commitsAfter: null, mergesAfter: null, letGo, from: "record" };
}

function ciOf(r: RunRecord, gh: GitHubFacts | null, unread: string[]): CiReport | null {
  if (typeof r.pr !== "number") return null;
  // The record's own word, once step 0 said CI's result on the ticket for the first run's commit, as `githubFacts` asks
  // (SMD-5327 PR 2a review pass 2): its first finished read of it, made while the PR's head was still that commit
  // (reconcile.ts), a cancelled run counted failed. Step 0's word for a round's head is no first go, and the first
  // run's word is kept apart once a round's is said over it (`firstCi`, review pass 3).
  const first = r.firstCi ?? r.ci;
  const recorded = first && typeof first.head === "string" && first.head === r.head ? { failed: strings(first.failed) } : null;
  if (gh?.ci?.ok) {
    const c = gh.ci;
    if (c.runs === 0) return { result: "none", failed: [], from: "github" };
    // A cancelled first go was cut short by a later push unless something shows none did it: the head hasn't moved,
    // the run was re-run, or step 0 had already recorded CI finished on this commit (`CiReport`).
    const moved = gh.pr.ok && gh.pr.head !== r.head;
    const cutShort = (f: { rerun: boolean }): boolean => moved && !f.rerun && recorded === null;
    const failed = c.first.filter((f) => f.result === "failed" || (f.result === "cancelled" && !cutShort(f))).map((f) => shown(f.name, 120));
    // A first go that failed is no first-time pass whatever else is still going: it comes before `unfinished`.
    if (failed.length > 0) return c.passingNow ? { result: "passed on a re-run", failed: [], from: "github" } : { result: "failed", failed, from: "github" };
    if (c.first.some((f) => f.result === "unfinished")) return { result: "unfinished", failed: [], from: "github" };
    return { result: c.first.some((f) => f.result === "cancelled") ? "cut short" : "passed", failed: [], from: "github" };
  }
  if (gh?.ci && !gh.ci.ok) unread.push(shown(gh.ci.detail, DETAIL_MAX));
  // GitHub's word of CI's first go as step 0 kept it when the PR ended: more than the record's own, which knows no re-run.
  const kept = keptOf(r)?.ci;
  if (kept) return { ...kept, from: "github" };
  if (recorded) return { result: recorded.failed.length ? "failed" : "passed", failed: recorded.failed, from: "record" };
  return { result: "unread", failed: [], from: gh ? "github" : "record" };
}

/** A rework round's fate from its own record (`FATES`), or null where it has none of its own and fares as any run. */
function roundFateOf(r: RunRecord): Fate | null {
  if (!isRound(r)) return null;
  if (r.outcome === "work-failure") return "round ended short";
  if (r.outcome === "env-failure") return "round environment end";
  if (r.outcome === "no-op") return "round no-op";
  if (r.outcome === "published") return "round pushed";
  if (r.outcome === "handed-over") return "round handed over";
  // Its work ended at the gate's pass (run.ts `finish`, the one write of `workEndedAt` with no outcome): a round still
  // at step 7 or its suites, or killed there, has none (SMD-5327 PR 2c-1 review pass 1). At `publish`, its push is under
  // way (round-push.ts `roundPush` steps it there before git runs: SMD-5327 PR 2c-3a).
  if (r.outcome === null && (r.step === "gate" || r.step === "publish") && r.gate?.pass === true && r.died === undefined && typeof r.workEndedAt === "string") return "round pushable";
  return null;
}

function fateOf(r: RunRecord, pr: PrReport | null): Fate {
  const round = pr ? null : roundFateOf(r);
  if (round) return round;
  if (pr) {
    if (pr.state === "merged") return pr.changes === "none" ? "merged unchanged" : pr.changes === "some" ? "merged after changes" : "merged, changes unread";
    return pr.state === "closed" ? "closed unmerged" : "PR open";
  }
  if (r.outcome === "work-failure") return "work failure";
  if (r.outcome === "env-failure") return "environment failure";
  if (r.outcome === "handed-over") return "handed over";
  if (r.outcome === "no-op") return "no-op";
  if (r.outcome === "passed") return "gate passed, not published";
  if (r.outcome === null && r.step === "publish") return "publish unfinished";
  return "unsettled";
}

/**
 * The longest one of step 7's reads of `main` lasts, in minutes (github.ts `appClient` `fetchMain`): a token minted
 * (one request, facts.ts TIME_LIMITS.request: 20 seconds), the fetch (git, bound at three times that: 60 seconds) and
 * the token revoked (20 seconds), 100 seconds in all, rounded up to whole minutes, the rest left for the read's local git
 * calls (the bare repository's config, FETCH_HEAD, the ref's write), an estimate: each is bound at 60 seconds
 * (github.ts `realGitSpawn`), not counted here (SMD-5327 PR 2c-2 review pass 3).
 */
const STEP7_READ_MIN = 2;

/**
 * The longest a run's own work lasts, in minutes: its phases' time limits together (limits.ts RUN_LIMITS), the suites
 * counted as often as a rework round's step 7 may run them (once, and once more for each of its STEP7_MERGES merges:
 * round-run.ts, run.ts `run`; SMD-5327 PR 2c-2 review pass 1), STEP7_READ_MIN for each of the STEP7_READS reads of
 * `main` step 7 may make (review pass 3), and 20 minutes over for the gates (step 7's merges' among them: local git
 * reads and commitlint, seconds each), the cleanup and a publish. A round's push (round-push.ts `roundPush`, SMD-5327
 * PR 2c-3a) adds its waits between tries (ROUND_PUSH_WAITS_MIN: step 8's, the feedback's read's since PR 2c-3b, the
 * renewal's and the push's, two minutes each, eight) and its read of `main` just before the push (one more
 * STEP7_READ_MIN): 121 minutes to 129 at 2c-3a, 131 since 2c-3b, each try's own time within the 20 over, as a first
 * run's publish is. An `endedAt` further from the start than this was written by
 * step 0, settling the record later; and a run with no outcome that started longer ago than this is not at work.
 */
export const RUN_MAX_MIN = (RUN_LIMITS.prepareMs + RUN_LIMITS.workerMs + RUN_LIMITS.reviewMs + RUN_LIMITS.resumeMs + RUN_LIMITS.suitesMs * (STEP7_MERGES + 1)) / 60_000 + (STEP7_READS + 1) * STEP7_READ_MIN + ROUND_PUSH_WAITS_MIN + 20;

/** Whether a run with no outcome and no PR, short of its publish, may still be at work: it started less than RUN_MAX_MIN ago. One whose record gives no start is not. */
const atWork = (r: RunRecord, now: Date): boolean => r.outcome === null && typeof r.pr !== "number" && r.step !== "publish" && now.getTime() - timeOf(r.startedAt) < RUN_MAX_MIN * 60_000;

/** How long ago, in whole hours up to two days and whole days past that. */
const ago = (ms: number): string => (ms < 48 * 3_600_000 ? `${Math.floor(ms / 3_600_000)} h` : `${Math.floor(ms / 86_400_000)} days`);

/**
 * Where a run with no PR stopped, from the record's own fields: never a note, which may hold a path of the commit's.
 * `words` is said in the run's row; `where` is the kind of place, which the summary counts by. None for a run that
 * passed its gate and was not asked to publish: it stopped nowhere, unless step 0 found it dead. A run with no outcome
 * that started longer ago than a run lasts says so: it looks like one at work, and is not.
 */
function whyOf(r: RunRecord, now: Date): { where: string; words: string } | null {
  if (r.died && typeof r.died.step === "string") return { where: "found dead", words: `found dead at step ${word(r.died.step)}` };
  if (r.outcome === "passed") return null;
  if (r.gate && r.gate.pass === false) return { where: "at the gate", words: `the gate failed: ${strings(r.gate.failed).join(", ") || "no check named"}` };
  if (typeof r.bound === "string") return { where: "over a bound", words: `over a bound: ${word(r.bound)}` };
  if (r.packages && r.packages.ok === false) return { where: "at the install", words: "the install of the base's packages failed" };
  // A push GitHub refused for a workflow `main` changed since the run's base (SMD-5306) is said apart: its cause is no
  // fault of the branch.
  if (r.stop && r.stop.workflow === true) return { where: "at its publish", words: "its publish stopped at push: GitHub refused a workflow change `main` made since the run's base" };
  if (r.stop && typeof r.stop.step === "string") return { where: "at its publish", words: `its publish stopped at ${word(r.stop.step)}` };
  // A step is one of the runner's own (record.ts STEPS): any other word, which is JSON from disk, is not said, so no
  // record can put words of its own into the summary's count of where runs stopped.
  const step = (STEPS as readonly string[]).includes(r.step) ? `at step ${r.step}` : "at no step the runner has";
  if (r.outcome === null && typeof r.pr !== "number" && r.step !== "publish" && !atWork(r, now)) {
    const start = timeOf(r.startedAt);
    return { where: "never settled", words: `${step}, ${Number.isFinite(start) ? `started ${ago(now.getTime() - start)} ago` : "with no start its record gives"}: longer than a run lasts, so unless the Mac slept through it, it is not at work, and no tick has settled it` };
  }
  return { where: step, words: step };
}

/**
 * How long after a run's own work ended a tree or a token beside it is still no rule broken, in minutes. A run deletes
 * its trees as it ends (run.ts `finish` writes the outcome first, then deletes, up to CLEANUP_MS) and releases its
 * claim in its hand-back, written after that (live.ts); a hand-back that never began is step 0's at the next tick, a
 * quarter hour on. Two ticks cover both.
 */
export const REST_MIN = 30;

/** How far ahead of the clock a run's end may be and still be taken as just now: past it, the end is no time to judge by, and the run is taken as long over. */
const CLOCK_SLACK_MS = 60_000;

/**
 * What a record shows left behind (docs, "The pilot"): a work tree, and a claim (its token still kept by a settled
 * run that owes no release, or lost so the claim couldn't be released). A run that may still be at work has neither
 * yet. One whose work ended less than REST_MIN ago is still ending: nothing beside it is judged, and `settling` says
 * so when something is there. A record that says no time its work ended, or one more than a minute ahead of the
 * clock, is taken as long over. A tree's line and a kept token's name where to look: the run's directory under
 * `runs/`, the token under `claims/`.
 */
function rulesOf(r: RunRecord, beside: Beside, now: Date): { rules: string[]; settling: boolean } {
  const rules: string[] = [];
  const work = timeOf(r.workEndedAt);
  const since = now.getTime() - (Number.isFinite(work) ? work : timeOf(r.endedAt));
  const working = atWork(r, now);
  // An end a little ahead of the clock (a clock stepped back as the run ended) is still an end just now.
  const resting = !working && since >= -CLOCK_SLACK_MS && since < REST_MIN * 60_000;
  const judged = !working && !resting;
  // A run with no outcome is called not at work by the clock alone: a Mac that slept through it could have it still going.
  const unsettled = r.outcome === null && typeof r.pr !== "number" && r.step !== "publish";
  if (judged && beside.trees.length > 0) rules.push(`work trees left behind in runs/${word(r.run)}/: ${beside.trees.join(", ")}${unsettled ? " (no tick has settled this run: see that none is running before deleting)" : ""}`);
  const owesRelease = Array.isArray(r.owed) && r.owed.some((o) => o?.kind === "release");
  const tokenKept = r.outcome !== null && !owesRelease && beside.token === "file";
  if (judged && tokenKept) rules.push(`its claim's token is still kept (claims/${word(r.claimId)}.json), though the run is settled and owes no release`);
  if (r.claimEnd === "lost") rules.push("its claim couldn't be released: the token was lost, so the claim held until its lease ran out (nothing to do now)");
  return { rules, settling: resting && (beside.trees.length > 0 || tokenKept) };
}

/** The words a review's record may hold (record.ts `ReviewCounts`): any other is no review the report can read. */
const REVIEW_READS: readonly string[] = ["findings", "none", "unparsed", "empty", "unfinished"];
const REVIEW_RESUMES: readonly string[] = ["none", "taken", "way-out", "no-commit", "not-taken"];

/** One run's report, from its record, what is left beside it, what GitHub said of its PR (null: not asked, or no PR), and the time it is made at. */
export function reportOf(r: RunRecord, beside: Beside, gh: GitHubFacts | null, now: Date = new Date()): Report {
  const unread: string[] = [];
  const pr = prOf(r, gh, unread);
  const ci = ciOf(r, gh, unread);
  const start = timeOf(r.startedAt);
  const span = (to: unknown): number | null => {
    const end = timeOf(to);
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 60_000 : null;
  };
  // A record made since `workEndedAt` was kept has the field from its start, null until its work ends (record.ts
  // `startRecord`): null still, its work never ended by the run's own hand, and whoever settled it wrote `endedAt`.
  // A record from before has no such field, only `endedAt`, which is the end of the run's work only when the run
  // itself wrote it. A published run's is its PR's end, days on; one step 0 found dead has the time it was found; and
  // an old record step 0 settled has the time of that tick, which may be weeks on (the report, first made on the real
  // records, read one as 36,654 minutes). So it is taken only for a run with no PR, not found dead, and within the
  // longest a run's own work lasts.
  const old = r.workEndedAt === undefined && pr === null && r.died === undefined ? span(r.endedAt) : null;
  const minutes = typeof r.workEndedAt === "string" ? span(r.workEndedAt) : old !== null && old <= RUN_MAX_MIN ? old : null;
  let costUsd = 0;
  let costWhole = true;
  const sessions = Array.isArray(r.sessions) ? r.sessions : [];
  for (const s of sessions) {
    if (s?.ended !== SESSION_UNENDED && typeof s?.costUsd === "number" && Number.isFinite(s.costUsd) && s.costUsd >= 0) costUsd += s.costUsd;
    else costWhole = false;
  }
  // Only a settled run's token could be one left behind: what is at the path matters for no other.
  if (r.outcome !== null && beside.token === "odd") unread.push("what is at its claim's token path is no file, or can't be looked at, so whether the token is still kept can't be told");
  const rv = r.review;
  const review = rv && REVIEW_READS.includes(rv.read) && isCount(rv.findings) && isCount(rv.addressed) && isCount(rv.added) && isCount(rv.open) && REVIEW_RESUMES.includes(rv.resume) ? { read: rv.read, findings: rv.findings, addressed: rv.addressed, added: rv.added, open: rv.open, resume: rv.resume } : null;
  const ck = r.checks;
  const checks = ck && isCount(ck.ran) && isCount(ck.passed) && isCount(ck.failed) && isCount(ck.unended) ? { ran: ck.ran, passed: ck.passed, failed: ck.failed, unended: ck.unended } : null;
  const suites = r.suites?.kind === "ran" && Array.isArray(r.suites.results) ? { ran: r.suites.results.length, passed: r.suites.results.filter((s) => s?.ok === true).length } : r.suites?.kind === "not-run" ? ("not run" as const) : null;
  // The count of the files is of the whole list: only names that are printed are cut at LIST_MAX.
  const gate = r.gate && typeof r.gate.pass === "boolean" ? { pass: r.gate.pass, failed: strings(r.gate.failed), ciCheckFiles: Array.isArray(r.gate.ciCheckFiles) ? r.gate.ciCheckFiles.filter((f) => typeof f === "string").length : 0 } : null;
  const why = pr === null ? whyOf(r, now) : null;
  const left = rulesOf(r, beside, now);
  return {
    run: word(r.run),
    ticket: word(r.ticket, "(no ticket)"),
    branch: word(r.branch),
    startedAt: word(r.startedAt),
    fate: fateOf(r, pr),
    why: why?.words ?? null,
    stopped: why?.where ?? null,
    pr,
    ci,
    minutes,
    costUsd,
    costWhole,
    sessions: sessions.length,
    review,
    checks,
    suites,
    gate,
    rules: left.rules,
    settling: left.settling,
    unread,
    ...(r.round && isRound(r) && isCount(r.round.n) && isCount(r.round.pr) ? { round: { n: r.round.n, pr: r.round.pr } } : {}),
  };
}

// ── A run's report, kept beside its record ──────────────────────────────────────────────────────────────────────────

/** A run's record as `main` reads it (`readRun`), by its directory. */
function recordAt(dir: string): RunRecord {
  const r = readRecord(dir);
  r.run = basename(dir);
  return r;
}

/**
 * One reading of the run at `dir` (reading.ts `Reading`): its report from its record as it is now and what one read
 * of GitHub gave (`facts`; null: not read), with the usage its sessions' kept output shows. Throws when the record
 * can't be read.
 */
export function readingOf(a: { state: string; runnerDir: string; dir: string; at: Reading["at"]; facts: GitHubFacts | null; now: Date }): Reading {
  const r = recordAt(a.dir);
  const report = reportOf(r, besideOf(a.state, a.runnerDir, r), a.facts, a.now);
  const { usage, unread } = usageOf(a.dir);
  return { v: 1, madeAt: a.now.toISOString(), at: a.at, github: a.facts?.pr.ok === true, report, usage, usageUnread: unread, usageNote: USAGE_NOTE, findingsText: findingsTextOf(a.dir) };
}

/**
 * Makes a reading of the run at `dir` and keeps it beside the record (`runs/<run>/report.json`) when it says something
 * the kept one doesn't, or when it is the first made with GitHub read. So a tick after which the report says the same
 * rewrites nothing, but for that first. `wrote` says whether the file was written. The runner's own, at a run's end
 * (live.ts) and in step 0 (reconcile.ts): the report command writes nothing.
 *
 * GitHub is read only when `gh` is given, once (`githubFacts`: the PR, its commits, CI's first go). What that read
 * answered of a PR it says is merged or closed is kept in the record first (`keptFrom`), so a later reading, made
 * with GitHub unread, says the same of what was answered. `keptRecord` says how much was kept: `whole`, `part` (no
 * answer for CI: to be asked again), or null (nothing: the PR open, or no answer for it or its commits). `asked` is
 * whether GitHub was asked anything: not for a run with no PR, or one whose PR number or branch is none the runner
 * makes.
 *
 * Throws when the record can't be read or a file can't be written; a caller says so and goes on, since no report is
 * worth a run's end or a tick.
 */
export async function keepReading(a: { state: string; runnerDir: string; dir: string; at: Reading["at"]; gh: ReportGitHub | null; now: Date }): Promise<{ wrote: boolean; keptRecord: "whole" | "part" | null; asked: boolean; reading: Reading }> {
  let facts: GitHubFacts | null = null;
  let keptRecord: "whole" | "part" | null = null;
  if (a.gh) {
    const r = recordAt(a.dir);
    facts = await githubFacts(a.gh, r);
    const kept = keptFrom(r, facts, a.now.toISOString());
    if (kept !== null) {
      updateRecord(a.dir, (rec) => { rec.kept = kept; });
      keptRecord = kept.again ? "part" : "whole";
    }
  }
  const reading = readingOf({ state: a.state, runnerDir: a.runnerDir, dir: a.dir, at: a.at, facts, now: a.now });
  const before = readReading(a.dir);
  // A kept file that can't be compared (one nested too deep to write out again) is replaced, not left for good.
  let same = false;
  try {
    same = before !== null && sameSaid(before, reading);
  } catch {
    same = false;
  }
  const wrote = before === null || !same || (reading.github && !before.github);
  if (wrote) writeJsonWhole(a.dir, reportFile(a.dir), reading);
  return { wrote, keptRecord, asked: facts !== null && facts.unasked !== true, reading };
}

// ── The summary over the runs ───────────────────────────────────────────────────────────────────────────────────────

/** One ticket over its runs: how many, their cost and time together, and how its latest run fared: its latest that is no rework round's, since a round opens no PR and would hide how the PR it worked fared, else its latest round's (SMD-5327 PR 2a review pass 1). */
export type TicketRow = { ticket: string; runs: number; costUsd: number; costWhole: boolean; minutes: number | null; fate: Fate };

/** The pilot's measures over a set of reports (docs, "The pilot"). */
export type Summary = {
  runs: number;
  tickets: number;
  /** The earliest and latest start among the runs whose start reads as a time, or null with none. */
  from: string | null;
  to: string | null;
  fates: Record<Fate, number>;
  /**
   * The PRs the runs opened: those that ended (merged or closed) and those still open. One merged whose commits
   * couldn't be read (`mergedUnread`) may be either unchanged or changed, so the unchanged share is a range over them.
   */
  prs: { opened: number; ended: number; open: number; mergedUnchanged: number; mergedChanged: number; mergedUnread: number; closed: number };
  /**
   * CI's first go at the runner's own commit, over the PRs, as GitHub shows it. `judged` is the base of the
   * passed-first-time share: those that passed, passed only on a re-run, or failed. The rest say nothing of a first go
   * either way. `recordPassed` and `recordFailed` are the PRs whose CI is the record's word alone: in no count above,
   * since the record tells no re-run and counts a cancelled run as failed.
   */
  ci: { passed: number; rerun: number; failed: number; judged: number; cutShort: number; unfinished: number; none: number; unread: number; recordPassed: number; recordFailed: number };
  /** The runs with no PR by where they stopped, within each fate: the fates' order, then the most runs first. */
  stopped: { fate: Fate; where: string; runs: number }[];
  costUsd: number;
  costWhole: boolean;
  /** The cost of every run over each merged PR (decision 4's measure); null with none merged. */
  costPerMergedUsd: number | null;
  /** The runs' time together and their median, over the runs whose record says it; `timed` of them. */
  minutes: { total: number; median: number | null; timed: number };
  perTicket: TicketRow[];
  rules: { run: string; ticket: string; rule: string }[];
  /** The runs still ending, with something beside them that isn't judged yet. */
  settling: number;
  unread: string[];
};

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** The summary over reports, given oldest first. */
export function summaryOf(reports: Report[]): Summary {
  const fates = Object.fromEntries(FATES.map((f) => [f, 0])) as Record<Fate, number>;
  for (const r of reports) fates[r.fate]++;
  const withPr = reports.filter((r) => r.pr !== null);
  const merged = fates["merged unchanged"] + fates["merged after changes"] + fates["merged, changes unread"];
  const ciCount = (result: CiReport["result"], from: CiReport["from"] | null = "github"): number => withPr.filter((r) => r.ci?.result === result && (from === null || r.ci.from === from)).length;
  const times = reports.map((r) => r.minutes).filter((m): m is number => m !== null);
  const costUsd = reports.reduce((a, r) => a + r.costUsd, 0);
  const starts = reports.map((r) => timeOf(r.startedAt)).filter((t) => Number.isFinite(t));
  const byTicket = new Map<string, Report[]>();
  for (const r of reports) byTicket.set(r.ticket, [...(byTicket.get(r.ticket) ?? []), r]);
  const perTicket: TicketRow[] = [...byTicket].map(([ticket, rs]) => {
    const timed = rs.map((r) => r.minutes).filter((m): m is number => m !== null);
    return { ticket, runs: rs.length, costUsd: rs.reduce((a, r) => a + r.costUsd, 0), costWhole: rs.every((r) => r.costWhole), minutes: timed.length === rs.length ? timed.reduce((a, m) => a + m, 0) : null, fate: (rs.filter((r) => r.round === undefined).at(-1) ?? rs[rs.length - 1]).fate };
  });
  const stopped: Summary["stopped"] = [];
  for (const fate of FATES) {
    const places = new Map<string, number>();
    for (const r of reports) if (r.fate === fate && r.pr === null && r.stopped !== null) places.set(r.stopped, (places.get(r.stopped) ?? 0) + 1);
    stopped.push(...[...places].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([where, runs]) => ({ fate, where, runs })));
  }
  return {
    runs: reports.length,
    tickets: byTicket.size,
    from: starts.length ? new Date(Math.min(...starts)).toISOString() : null,
    to: starts.length ? new Date(Math.max(...starts)).toISOString() : null,
    fates,
    prs: { opened: withPr.length, ended: merged + fates["closed unmerged"], open: fates["PR open"], mergedUnchanged: fates["merged unchanged"], mergedChanged: fates["merged after changes"], mergedUnread: fates["merged, changes unread"], closed: fates["closed unmerged"] },
    ci: {
      passed: ciCount("passed"),
      rerun: ciCount("passed on a re-run"),
      failed: ciCount("failed"),
      judged: ciCount("passed") + ciCount("passed on a re-run") + ciCount("failed"),
      cutShort: ciCount("cut short"),
      unfinished: ciCount("unfinished"),
      none: ciCount("none"),
      unread: ciCount("unread", null),
      recordPassed: ciCount("passed", "record"),
      recordFailed: ciCount("failed", "record"),
    },
    stopped,
    costUsd,
    costWhole: reports.every((r) => r.costWhole),
    costPerMergedUsd: merged > 0 ? costUsd / merged : null,
    minutes: { total: times.reduce((a, m) => a + m, 0), median: median(times), timed: times.length },
    perTicket,
    rules: reports.flatMap((r) => r.rules.map((rule) => ({ run: r.run, ticket: r.ticket, rule }))),
    settling: reports.filter((r) => r.settling).length,
    unread: reports.flatMap((r) => r.unread.map((u) => `${r.run} (${r.ticket}): ${u}`)),
  };
}

// ── As text ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What no record and no read of GitHub's shows, said under every summary. */
export const NOT_READ = "a touch of stable or the canary (the sessions have no network; no record could show one), a push of anything but the run's own agent/ branch (the runner refuses one before it pushes, and a record names only the branch it made), and tokens added up, or turns in all (a record keeps each session's cost and turns; --json gives the token counts each run's kept report holds, as Claude Code wrote them, not summed)";

/** A cost: `at least` when a session's isn't in the record, and `not reported` when one isn't and the rest come to nothing. */
const money = (usd: number, whole: boolean): string => (!whole && usd === 0 ? "not reported" : `${whole ? "" : "at least "}$${usd.toFixed(2)}`);
const mins = (m: number | null): string => (m === null ? "–" : `${Math.round(m)} min`);
/** A whole percent, never 100 short of all and never 0 above none: 199 of 200 is 99%. */
const percent = (n: number, of: number): number => (n >= of ? 100 : n <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((100 * n) / of))));
const share = (n: number, of: number): string => (of === 0 ? "none yet" : `${n} of ${of} (${percent(n, of)}%)`);

function reviewWords(r: Report): string {
  const v = r.review;
  if (v === null) return "–";
  if (v.read === "unfinished") return "did not finish";
  if (v.read === "empty" || v.read === "unparsed") return `unread, ${v.open} open`;
  if (v.findings === 0 && v.open === 0) return "no findings";
  return `${v.findings} found, ${v.addressed} fixed, ${v.open} open`;
}

/** A PR's cell: its number; the commits made on it after the runner's own (`+N`), `rewritten` when the runner's commit is no longer among them, `+?` when GitHub was read and they couldn't be; and how the runner let it go, if it did. A rework round opens no PR: its cell names the round and the PR it worked. */
function prWords(r: Report): string {
  if (r.pr === null) return r.round ? `round ${r.round.n} on #${r.round.pr}` : "–";
  const after = r.pr.commitsAfter !== null ? ` +${r.pr.commitsAfter}` : r.pr.changes === "some" ? " rewritten" : r.pr.from === "github" ? " +?" : "";
  return `#${r.pr.number}${after}${r.pr.letGo ? ` (${r.pr.letGo})` : ""}`;
}

/** Rows as a table: each column as wide as its longest cell, two spaces between. */
function table(rows: string[][]): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
}

/** The merged-unchanged share: a count of the PRs that ended, or, with any merged whose commits couldn't be read, the range it lies in: each of those may be either. */
function unchangedWords(p: Summary["prs"]): string {
  if (p.mergedUnread === 0) return `${share(p.mergedUnchanged, p.ended)} of the PRs that ended`;
  const most = p.mergedUnchanged + p.mergedUnread;
  return `${p.mergedUnchanged} to ${most} of ${p.ended} (${percent(p.mergedUnchanged, p.ended)}% to ${percent(most, p.ended)}%) of the PRs that ended: ${p.mergedUnread} merged whose changes couldn't be read may be either`;
}

/** The report as text: a row a run, oldest first, then the summary, each ticket, and what couldn't be read. */
export function render(reports: Report[], s: Summary, notes: string[] = []): string {
  const lines: string[] = [];
  // By the Central day, as --since counts (gates.ts `central`).
  const span = s.from && s.to ? `, started ${central(new Date(s.from)).day} to ${central(new Date(s.to)).day} (Central)` : "";
  lines.push(`The agent runner's runs: ${s.runs} on ${s.tickets} ticket(s)${span}`);
  for (const note of notes) lines.push(note);
  if (reports.length > 0) {
    lines.push("");
    // Where a run stopped is the last column: it is the long one, and only a run with no PR has it.
    lines.push(
      ...table([
        ["run", "ticket", "how it fared", "PR", "CI", "time", "cost", "review", "worker's checks", "suites", "where it stopped"],
        ...reports.map((r) => [
          r.run,
          r.ticket,
          r.fate,
          prWords(r),
          r.ci === null ? "–" : r.ci.result === "failed" ? `failed: ${r.ci.failed.join(", ")}` : r.ci.result,
          mins(r.minutes),
          money(r.costUsd, r.costWhole),
          reviewWords(r),
          r.checks === null ? "–" : `${r.checks.ran} run, ${r.checks.ran - r.checks.passed} not passed`,
          r.suites === null ? "–" : r.suites === "not run" ? "not run" : `${r.suites.passed} of ${r.suites.ran} passed`,
          r.why ?? "",
        ]),
      ]),
    );
    lines.push("", "A PR's +N counts the commits made on it after the runner's own, merges aside (rewritten: the runner's commit is no longer among them; +?: they couldn't be read); (handed) or (taken): the runner let the PR go while it was open. A worker's check is each bun or bunx call it made, a red run before its fix among them.");
  }
  const noPr = FATES.slice(5)
    .filter((f) => s.fates[f] > 0)
    .map((f) => {
      const places = s.stopped.filter((p) => p.fate === f).map((p) => `${p.runs} ${p.where}`);
      return `${s.fates[f]} ${f}${places.length ? ` (${places.join(", ")})` : ""}`;
    });
  const byRecord = s.ci.recordPassed + s.ci.recordFailed > 0 ? `; by the record's word alone, which tells no re-run and counts a cancelled run as failed: ${s.ci.recordPassed} passed, ${s.ci.recordFailed} failed` : "";
  lines.push("", "Summary");
  lines.push(
    ...table([
      ["  PRs opened", `${s.prs.opened} (${s.prs.ended} ended, ${s.prs.open} open)`],
      ["  merged unchanged", unchangedWords(s.prs)],
      ["  merged after changes", s.prs.mergedUnread ? `${s.prs.mergedChanged} to ${s.prs.mergedChanged + s.prs.mergedUnread}` : String(s.prs.mergedChanged)],
      ["  closed unmerged", String(s.prs.closed)],
      ["  CI passed first time", `${share(s.ci.passed, s.ci.judged)} of the PRs whose first go GitHub shows ended on the runner's commit (${s.ci.rerun} passed only on a re-run, ${s.ci.failed} failed; in neither: ${s.ci.cutShort} cut short, ${s.ci.unfinished} unfinished, ${s.ci.none} with no run, ${s.ci.unread} unread${byRecord})`],
      ["  runs with no PR", noPr.length ? `${s.runs - s.prs.opened}: ${noPr.join(", ")}` : "0"],
      ["  cost", `${money(s.costUsd, s.costWhole)} over ${s.runs} run(s)${s.costPerMergedUsd === null ? "" : `, ${money(s.costPerMergedUsd, s.costWhole)} for each PR merged so far (every run's cost over them; ${s.prs.open} PR(s) still open)`}`],
      ["  time", `${mins(s.minutes.timed ? s.minutes.total : null)} over ${s.minutes.timed} of ${s.runs} run(s)${s.minutes.median === null ? "" : `, median ${mins(s.minutes.median)}`}`],
      ["  left behind", `${s.rules.length ? String(s.rules.length) : "nothing the records show"}${s.settling ? ` (${s.settling} run(s) ended less than ${REST_MIN} minutes ago with something still beside them: not judged yet)` : ""}`],
    ]),
  );
  for (const b of s.rules) lines.push(`    ${b.run} (${b.ticket}): ${b.rule}`);
  lines.push(`  not read here: ${NOT_READ}`);
  if (s.perTicket.length > 0) {
    lines.push("", "Each ticket");
    lines.push(...table([["  ticket", "runs", "cost", "time", "its latest run"], ...s.perTicket.map((t) => [`  ${t.ticket}`, String(t.runs), money(t.costUsd, t.costWhole), mins(t.minutes), t.fate])]));
  }
  if (s.unread.length > 0) {
    lines.push("", "Couldn't be read");
    for (const u of s.unread) lines.push(`  ${u}`);
  }
  return lines.join("\n");
}

// ── The command ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What `main` takes from its process, so the self-check drives it on a temp state and a stand-in GitHub. */
export type Io = {
  argv: string[];
  env: Record<string, string | undefined>;
  /** The runner's own directory: its config, its read token, and its claims' tokens (read by name alone). */
  runnerDir: string;
  /** The runner's state directory: the run records are under `runs/`. */
  stateDir: string;
  /** The home a `~/` in the config means. */
  home: string;
  /** The flags Bun was started with (process.execArgv): START_FLAGS must be among them. */
  execArgv: string[];
  fetch: Fetch;
  /** The time the report is made at (the self-check's, when it gives one): what is left beside a run is a rule broken only once the run is at rest. */
  now?: () => Date;
  /** Resolves once everything `out` was given has left the process: the report waits for it before it returns (SMD-5579). The real one ends stdout (`processIo`), so `out` is not called after it; `err` may be. */
  outDone?: () => Promise<void>;
  out: (s: string) => void;
  err: (s: string) => void;
};

/** How many runs with a PR, one after another, may have a read of GitHub fail before the report reads it no further: each failed read may have waited out its time limit. */
export const GITHUB_FAILS = 3;

const OPTIONS: Record<string, "value" | "flag"> = { "--since": "value", "--json": "flag", "--no-github": "flag", "--self-check": "flag", "--help": "flag" };
const USAGE = `bun ${START_FLAGS.join(" ")} scripts/agent-runner/report.ts [--since <YYYY-MM-DD>] [--json] [--no-github]`;

/** A day as `--since` takes one: a real date, written YYYY-MM-DD. */
function isDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const at = new Date(`${v}T00:00:00.000Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === v;
}

/**
 * The report from its arguments to an exit code: 0 once printed (what GitHub didn't answer is said in it), 1 when the
 * run records can't be read, 2 for anything refused. `--since` keeps the runs started on that Central day or later
 * (the day the gates count by, gates.ts `central`).
 */
export async function main(io: Io): Promise<number> {
  const refuse = (m: string): number => {
    // Shown printable: a refusal quotes an option or a variable's name as it was given.
    io.err(`report: ${shown(m, 1000)}`);
    return 2;
  };
  const opts = parseOptions(io.argv, OPTIONS);
  if ("error" in opts) return refuse(String(opts.error));
  if (opts["--self-check"]) return (await import("./report-check.ts")).selfCheck();
  if (opts["--help"]) {
    io.out(USAGE);
    return 0;
  }
  const flags = startFlagsProblem(io.execArgv);
  if (flags) return refuse(flags);
  const risky = riskyEnv(io.env);
  if (risky.length) return refuse(`the environment sets ${risky.join(", ")}: unset it for the report`);
  const since = opts["--since"];
  if (since !== undefined && (typeof since !== "string" || !isDay(since))) return refuse("--since takes a day, as YYYY-MM-DD");
  const dirProblem = privateDirProblem(io.runnerDir);
  if (dirProblem) return refuse(dirProblem);

  // GitHub, unless told not to: the config names the repository and the App whose PRs the runs opened.
  let gh: ReportGitHub | null = null;
  let mask = (text: string): string => text;
  const notes: string[] = [];
  if (opts["--no-github"]) notes.push("GitHub was not read (--no-github): a PR's state and CI are the record's last word, and its changes are unread, but for a PR whose record kept what GitHub said when it merged or closed.");
  else {
    const configPath = join(io.runnerDir, "config.json");
    try {
      const text = readOwnedFile(configPath, false);
      if (text === null) return refuse(`no config at ${configPath} (--no-github reads the records alone)`);
      const cfg = parseConfig(text, io.home);
      if ("error" in cfg) return refuse(`${configPath}: ${cfg.error}`);
      // The read token only raises GitHub's rate limit: one that can't be read is said, and the reads go without it.
      let token: string | null = null;
      try {
        token = readKey(io.runnerDir, "github");
      } catch (e) {
        // The file by its name alone: the note is in the report, which is pasted, and the error names the Mac's own path.
        notes.push(`The read token couldn't be read, so GitHub is read without one: ${(e as Error).message.split(`${io.runnerDir}/`).join("")}`);
      }
      mask = masker([token]);
      if (cfg.githubAppSlug) gh = prReads({ fetch: noRedirect(io.fetch) as Fetch, app: { repo: cfg.repo, botLogin: botLogin(cfg.githubAppSlug) }, token });
      else notes.push("The config names no GitHub App, so no PR is the runner's to read: a PR's state and CI are the record's last word.");
    } catch (e) {
      return refuse((e as Error).message);
    }
  }

  const listed = listRuns(io.stateDir);
  if (!listed.exists) {
    io.err(`report: there are no run records to read under ${io.stateDir}`);
    return 1;
  }
  const reports: Report[] = [];
  const readings: ({ run: string } & ShownReading)[] = [];
  // One time for the whole report: every run is judged at it, and `--json` says it, so a kept copy is dated.
  const now = io.now ? io.now() : new Date();
  const unreadable = [...listed.unreadable];
  const undated: string[] = [];
  let failsInRow = 0;
  let stoppedAfter: string | null = null;
  // Oldest first: the names sort by time (record.ts `runId`), and listRuns gives the newest first.
  for (const name of [...listed.runs].reverse()) {
    try {
      const r = readRun(io.stateDir, name);
      if (typeof since === "string") {
        const started = timeOf(r.startedAt);
        if (!Number.isFinite(started)) {
          undated.push(name);
          continue;
        }
        if (central(new Date(started)).day < since) continue;
      }
      const facts = gh && stoppedAfter === null ? await githubFacts(gh, r) : null;
      // A GitHub that doesn't answer is asked no further: each read waits out its time limit (facts.ts TIME_LIMITS).
      // A run GitHub wasn't asked about (no PR, or a PR number that is none or a branch that is none of the runner's)
      // neither counts nor breaks the row.
      if (facts && !facts.unasked) {
        const failed = !facts.pr.ok || facts.commits?.ok === false || facts.ci?.ok === false;
        failsInRow = failed ? failsInRow + 1 : 0;
        if (failsInRow >= GITHUB_FAILS) stoppedAfter = name;
      }
      reports.push(reportOf(r, besideOf(io.stateDir, io.runnerDir, r), facts, now));
    } catch {
      unreadable.push(name);
      continue;
    }
    // The report the runner kept beside the record, for `--json`: what no record holds (reading.ts). Apart from the
    // record's own read: a kept file that can't be shown leaves the run's report as it is, and gives no reading.
    try {
      const kept = opts["--json"] ? shownReading(runDir(io.stateDir, name)) : null;
      if (kept !== null) readings.push({ run: word(name), ...kept });
    } catch {
      // No reading for this run.
    }
  }
  if (typeof since === "string") notes.push(`Only the runs started on ${since} (Central) or later; a run's name is its start in UTC.`);
  // A directory's name is whatever is on disk: shown printable, as a record's words are, and as its row has it.
  const names = (list: string[]): string => list.map((n) => word(n)).sort().join(", ");
  if (undated.length > 0) notes.push(`${undated.length} record(s) have no start time that reads as one, so --since leaves them out: ${names(undated)}`);
  if (stoppedAfter !== null) notes.push(`GitHub was read no further once ${GITHUB_FAILS} runs with a PR, one after another, had a read of it fail (the last, ${word(stoppedAfter)}): the runs after it have the record's last word, or what it kept of GitHub's.`);
  if (unreadable.length > 0) notes.push(`${unreadable.length} record(s) couldn't be read, and are in no number below: ${names(unreadable)}`);
  const summary = summaryOf(reports);
  io.out(mask(opts["--json"] ? safeJson({ madeAt: now.toISOString(), since: since ?? null, notes, notRead: NOT_READ, reports, summary, keptReports: { note: USAGE_NOTE, readings } }) : render(reports, summary, notes)));
  // The report grows with the runs of 90 days: a process that exits with a pipe's buffer full loses its end, so
  // `report.ts --json | jq` read a cut document (SMD-5579). Waited for before the exit. Every path that prints a
  // report reaches this wait; nothing goes to `out` after it, which a pipe, a terminal or a socket would drop
  // silently, exit 0 (review pass 2). `err` may still be written.
  await io.outDone?.();
  return 0;
}

/**
 * The real process's `Io`, for two starts: this file's start block, and a self-check's script that starts the report
 * as the real start does, on directories of its own. Its `outDone` (dry-run.ts `streamEnded`) ends stdout.
 */
export function processIo(): Io {
  const { stdout, stderr } = process;
  return {
    argv: process.argv.slice(2),
    env: process.env,
    runnerDir: RUNNER_DIR,
    stateDir: DEFAULT_STATE(homedir()),
    home: homedir(),
    execArgv: process.execArgv,
    fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
    out: (s) => stdout.write(`${s}\n`),
    outDone: streamEnded(stdout),
    err: (s) => stderr.write(`${s}\n`),
  };
}

if (import.meta.main) process.exit(await main(processIo()));
