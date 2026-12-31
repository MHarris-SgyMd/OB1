/**
 * run.ts — the run orchestrator (SMD-4087 cut 2b-2b-2; docs/agent-runner.md, "A run, step by step" steps 4-7 and 10).
 * It ties the pieces the earlier cuts built into one local run on the record: the per-run clone (clone.ts), the worker's
 * brief (brief.ts), the worker session, the bundle's verify and import (bundle.ts), the diff, the review session, the
 * one resume and the review's second read of it (SMD-4573), the gate (gate.ts), and after it the container suites
 * (suites.ts, SMD-4998) — recording each step as it goes (record.ts).
 *
 * It drives the sessions through a narrow seam (`runWorker`/`runReview`): the caller turns each SessionRequest into a
 * SessionSpec (paths, settings, the pinned binary, the stand-in Messages API) and calls cut 2a's `runSession`, and the
 * self-check stubs the pair. So run.ts holds the orchestration — the order, the bundle gate, the resume decision, the
 * recording, the failure paths and the cleanup — and nothing of the profile's layout, which cut 2a already proves.
 *
 * The run stops after the gate and its container suites: the claim, the Linear moves and the hand-back are live.ts's
 * (cut 2c), the push and the PR publish.ts's (cut 3). A run that passes the gate leaves its branch in the runner's bare
 * repository and its record at step "gate" with the verdict, the suites' endings and no outcome — publishing is what's
 * left. A run that fails records "work-failure"
 * or "env-failure" as the design's hand-back says, and only records it.
 *
 * A session finished only if its result is a plain success (`sessionEnding`, SMD-4490): Claude Code ends a session it
 * could not finish with a result too, and that result's text is the API's or Claude Code's, never a report.
 */

import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { lstatSync, renameSync, rmSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { buildBrief, buildResumeBrief, buildReviewBrief, buildRoundBrief, buildRoundReviewBrief, buildSecondReviewBrief, feedbackModelText, feedbackProblem, ticketProblem, type BriefNeighbours, type BriefTicket } from "./brief.ts";
import { copyBundleIn, importBundle, refOf, verifyBundle } from "./bundle.ts";
import { CLONE_MAIN, prepareClone, prepareRoundClone, takeRoundBase } from "./clone.ts";
import { preparePackages, type InstallRun } from "./packages.ts";
import { SUITES, installsFor, type Suite, type SuitesOutcome } from "./suites.ts";
import { HOST_PATH_CHECK, gate, type Commitlint, type GitRun, type ScanSecrets } from "./gate.ts";
import { branchFor, bundleFile, clonePath, CLAUDE_CODE_CAP, diffFile, reviewCheckout, runDir, suitesCheckout, suitesInstallCheckout, runId, SESSION_UNENDED, startRecord, updateRecord, writeNoFollow, type GateSummary, type Outcome, type ReviewCounts, type RunRecord, type SessionCost, type Step } from "./record.ts";
import { shownText } from "./guard.ts";
import type { SessionOutcome } from "./session.ts";
import { hostPathList, maskTokens, oneLine, realOrNull, scrubHost, scrubNames, scrubPaths, type HostPath } from "./text.ts";
import { BOUND_WORDS, boundedDiff, sizeProblem, type SizeRefusal } from "./size.ts";
import { OBJECT_ID, rebaseOnto, workflowsEntry } from "./rebase.ts";
import type { FeedbackItem } from "./rework.ts";
import { addRoundEntry, endRoundEntry, mainAtStep7, markRoundSessionStarted, prepareRoundReviewCheckout, roundBase, roundStart, STEP7_MERGES, STEP7_READS, step7Merge, type RoundDeps, type RoundInput } from "./round-run.ts";

/** One session run, as the orchestrator asks for it. The caller turns this into a SessionSpec and calls session.ts's `runSession`; the self-check stubs it. */
export type SessionRequest = {
  /** The session's working directory: the clone (worker) or the review checkout (review). */
  root: string;
  /** The brief, delivered on the session's stdin. */
  prompt: string;
  /** `--max-budget-usd` for this session. */
  maxBudgetUsd: number;
  /** The session's time limit, in milliseconds. */
  timeLimitMs: number;
  /** `--max-turns` for this session (RunLimits `maxTurns`), which a worker's brief names (SMD-5313). */
  maxTurns: number;
  /** The session id to resume — the worker's for its resume, the review's for its second read (SMD-4573) — else undefined. */
  resume?: string;
};

export type RunSession = (req: SessionRequest) => Promise<SessionOutcome>;

/** What the orchestrator takes from its environment, so the self-check can stand in for all of it. */
export type RunDeps = {
  /** git, run with the runner's own config and environment: the clone, the bundle import and the diff. */
  git: GitRun;
  /** One install of the base's packages in a directory of the clone (packages.ts `bunInstaller`); a test stands in. */
  install: InstallRun;
  /**
   * The runner's own suites after the gate (suites.ts `runSuites`, SMD-4998): the two checkouts to make (the install's
   * at the base, the suites' at the gated commit), the suites and the directories to install, and the step's deadline.
   * The real one finds podman and its cache; a test stands in.
   */
  suites: (req: SuitesRequest) => Promise<SuitesOutcome>;
  /** Runs a worker session — the first run, or the resume when `req.resume` is set. */
  runWorker: RunSession;
  /** Runs a review session — its first read, or its second (SMD-4573) when `req.resume` is set. */
  runReview: RunSession;
  /**
   * The worker session's temp directory, where its bundle goes: the brief names a path under it and `verifyBundle` reads
   * it. The runner makes it short (profile.ts); the resume writes to the same path. A test stands in.
   */
  workerTmp: string;
  /** commitlint, for the gate (run from the runner's install with origin/main's config). */
  commitlint: Commitlint;
  /** The secret scanner, for the gate (the session hook's own, `scanForSecrets`). */
  scanSecrets: ScanSecrets;
  /**
   * This host's own paths, each with its placeholder (SMD-5199; live-run.ts `hostPathsFor`): the gate refuses a commit
   * whose message or added lines hold one, and the PR body shows each as its placeholder. The run's directory is added
   * as `<run>`: by run() for the gate, by live.ts for the body.
   */
  hostPaths: HostPath[];
  /**
   * The runner's own user name (SMD-5247; live-run.ts `ExecCtx.user`), which the PR body shows as `<user>`: run()
   * replaces it in the review's words and hands it to the suites step, and live.ts hands it to the body (publish.ts).
   * Not the gate's: the base already holds the name in a test label and a handle, so the gate would fail an edit to
   * those lines. Null when none is known.
   */
  hostUser: string | null;
  /**
   * This host's names (SMD-5270; live-run.ts `ExecCtx.hostNames`, text.ts hostNameSpellings), which the PR body shows
   * as `<host>`: handed on where hostUser is, and replaced before it. The gate's too, unlike the user name: it refuses a
   * commit whose message or added lines hold one the base doesn't (gate.ts checkHostPaths). None, and no name is
   * replaced or looked for.
   */
  hostNames: string[];
  /**
   * `main` as GitHub has it now, fetched into the bare repository and kept there as github.ts GITHUB_MAIN_REF alone
   * (SMD-5306, SMD-5327 PR 2b review pass 6; github.ts `fetchMain`): read once the gate has passed, so a commit whose
   * workflow files differ from `main`'s is put on `main`
   * and gated again (`ontoMain`) before the suites run and the publish pushes it. Given only to a run asked to publish
   * (live-run.ts); without it the gated commit is published as it is. `kept: false` (the ref's write failed; review
   * pass 7) changes nothing here but a note in the record naming its detail (review pass 8): step 7 reads the commit as
   * it did before the ref.
   */
  mainNow?: () => Promise<{ ok: true; sha: string; kept?: boolean; detail?: string } | { ok: false; detail: string }>;
  /**
   * What a rework round reads of GitHub and how it runs round.ts's git (round-run.ts `RoundDeps`, SMD-5327 PR 2c-1):
   * given to a run with `RunInput.round` alone, which it needs. A round never reads `mainNow`: its commits are never put
   * on `main` (`ontoMain`), as its push is a fast-forward of the PR's head.
   */
  round?: RoundDeps;
  /** The clock, for the run id and the record's timestamps; the self-check pins it. */
  now: () => Date;
};

/** The per-run limits the orchestrator applies (docs, "Limits"). */
export type RunLimits = {
  /** The worker's whole budget, over its first run and the resume together ($10). */
  workerBudgetUsd: number;
  /** The review's whole budget, over its first read and the second, which reads the resume's changes (SMD-4573) ($3). */
  reviewBudgetUsd: number;
  /** The least of the worker's budget that must be left for the resume to run; below it the findings are listed open ($1). */
  resumeMinUsd: number;
  /** The least of the review's budget that must be left for its second read; below it the worker is not resumed, and the findings are listed open ($1). */
  secondReviewMinUsd: number;
  /** The prepare phase's time, the clone and the installs together (5 minutes, docs "Limits"): the installs stop at it. */
  prepareMs: number;
  /** The runner's container suites after the gate (5 minutes, docs "Limits"; SMD-4998). */
  suitesMs: number;
  workerMs: number;
  /** The review's time, over both its reads. */
  reviewMs: number;
  resumeMs: number;
  /** The least of the review's time that must be left for its second read, as secondReviewMinUsd is of its budget (5 minutes). */
  secondReviewMinMs: number;
  /** Each session's turns (`--max-turns`, 200), the worker's briefs naming it (SMD-5313). */
  maxTurns: number;
};

/** The run's fixed facts: the ticket, the base, and the identities and limits the sessions and the gate need. */
export type RunInput = {
  /** The runner's state directory; the run's own directory is made under it (record.ts). */
  state: string;
  ticket: BriefTicket;
  /** origin/main's head at the tick: the base the clone starts at and the gate measures against. */
  base: string;
  /** The claim the run works under, or null in cut 2b (no claim). It appears in the worker's brief; null reads there as a local run. */
  claimId: string | null;
  /** The work next door, from the live run's read after its claim (SMD-5137 PR 3b), for the worker's brief; absent, it says nothing. */
  neighbours?: BriefNeighbours;
  /** The runner's bare repository: cloned for the worker, imported into, and read by the gate. */
  bareRepo: string;
  /** The bot the session's commits must be by (the clone's identity and the gate's branch check). */
  bot: { name: string; email: string };
  /** The gate's diff size cap, in bytes. */
  sizeCapBytes: number;
  limits: RunLimits;
  deps: RunDeps;
  /** What the run runs on, for its record (record.ts `runner`, SMD-5250): the install's commit (null: unread) and the pinned Claude Code version. Absent, the record keeps none. */
  runner?: { commit: string | null; pinned: string };
  /**
   * A rework round's own (SMD-5327 PR 2c-1; docs/agent-runner.md, "Responding to review"): the published run whose PR
   * it works and the feedback it is handed (round-run.ts `RoundInput`), with `deps.round`. Absent, the run is a first
   * run, exactly as before. A round's base is made from the PR's head and `main` as GitHub has them, so `base` is unread;
   * and its claim is the published run's, which the brief names and the round's record never keeps, so `claimId` is
   * unread too.
   */
  round?: RoundInput;
};

/**
 * How the one resume ended, for the PR body's line (publish.ts): `none`, no resume ran; `taken`, its commit is the one
 * gated; `way-out`, it took the way out and wrote no bundle; `no-commit`, it made no new commit; `not-taken`, its
 * changes weren't taken (its session didn't finish, its bundle was unusable or over the bounds, or the review's second
 * read couldn't read it). In every case but `taken`, the commit gated is the reviewed one.
 */
export type ResumeKind = "none" | "taken" | "way-out" | "no-commit" | "not-taken";

/**
 * What a run that passed the gate hands to the publish step (publish.ts, wired by cut 3b-2b): the commit the gate read,
 * which is what gets pushed, the runner's own facts the PR body states (the diff's stat, how the resume ended), and the
 * model text it fences (the worker's report, the resume's words, and the review's findings).
 */
export type Publishable = {
  /** The commit the gate passed (record.ts `head`): the imported branch's (`resolveHead`), or a taken resume's, or those commits put on `main` (SMD-5306, `ontoMain`). */
  head: string;
  /** The base the commit was gated against: the run's own, or `main` as GitHub had it when the commits were put on it (SMD-5306). The PR body names it. */
  base: string;
  /** The worker's report on the commit gated: the resumed run's when its commit was taken (the first run's if it said nothing), else the first run's, whose commit is the one gated. */
  workerReport: string;
  /** How the one resume ended (`none` when none ran). */
  resume: ResumeKind;
  /** The resumed worker's own words when it took the way out or made no new commit, so the PR shows why it left the findings; null otherwise, or when it said nothing. */
  resumeReport: string | null;
  /** `git diff --stat` of the commit gated over the base, as the runner took it (its file names are the branch's): empty if it couldn't be taken. */
  diffStat: string;
  /**
   * The findings listed open in the PR body: the review's own that the second read didn't read as addressed (all of
   * them, as the first report gave them, when no resume was taken), each with the second read's answer when the resume
   * was taken, then the second read's new problems.
   */
  openFindings: string[];
  /**
   * The review's findings its second read found a taken resume addressed (SMD-4573): the review session itself,
   * resumed, read the resume's changes against them. The PR body lists them as the review read them, beside the
   * resume's report (publish.ts buildPrBody).
   */
  addressed: string[];
  /** The directories whose base packages the runner installed before the worker started (packages.ts), in order. */
  installed: string[];
  /** The checks the worker ran in its sandbox, first run then resume, as the runner read them from its calls (checksRan): the latest CHECKS_CAP. */
  checks: CheckRun[];
  /** How many earlier checks the cap left out, which the PR body says. */
  checksOmitted: number;
  /** Whether the runner couldn't read the review's first report (SMD-5130): empty, or in neither form; null when it read it, or the review didn't finish. The PR body says it in the runner's words. */
  reviewUnread: ReviewUnread;
  /** The suites the runner ran itself after the gate, in containers with no network (SMD-4998). */
  suites: SuitesOutcome;
};

/** A first report the run couldn't read (SMD-5130): `empty`, or `unparsed` (no line in the form its brief asks for); null when it read it. */
export type ReviewUnread = "empty" | "unparsed" | null;

/** What a run asks of the container suites' seam (RunDeps `suites`). */
export type SuitesRequest = { checkout: string; installCheckout: string; bareRepo: string; branch: string; base: string; head: string; suites: Suite[]; installs: string[]; deadline: number; runDir: string; hostUser: string | null; hostNames: string[] };

/**
 * The runner's container suites for a gated commit (SMD-4998): every listed suite (suites.ts SUITES), whatever the
 * branch changed, run through the seam within `suitesMs`. The gate has refused any change to a package file, so the
 * install is the base's. A seam that throws is said as not run: the step never stops a publish.
 */
async function containerSuites(dir: string, base: string, head: string, branch: string, input: RunInput, deps: RunDeps): Promise<SuitesOutcome> {
  // The reason goes into the public PR body: the host's paths, its names and the user name in an error's words are
  // placeholders, put in before the cut (SMD-5247 review pass 2, SMD-5270).
  const scrub = (t: string): string => scrubNames(scrubPaths(t, [[dir, "<run>"], [input.bareRepo, "<repository>"], [homedir(), "~"]]), deps.hostUser, deps.hostNames);
  try {
    return await deps.suites({ checkout: suitesCheckout(dir), installCheckout: suitesInstallCheckout(dir), bareRepo: input.bareRepo, branch, base, head, suites: SUITES, installs: installsFor(SUITES), deadline: deps.now().getTime() + input.limits.suitesMs, runDir: dir, hostUser: deps.hostUser, hostNames: deps.hostNames });
  } catch (e) {
    return { kind: "not-run", why: `the step failed: ${trunc(scrub(String((e as Error)?.message ?? e)))}` };
  }
}

/** The file, in the run's directory, that holds a commit's message while `ontoMain` makes its copy on `main` (removed after). */
export const REBASE_MESSAGE = "rebase-message.txt";

/** What `ontoMain` takes: the run's directory, repository, base, gated commit, branch and bot; git; the read of `main`; and the gate, over a base and a commit. */
export type OntoMainArgs = {
  dir: string;
  bareRepo: string;
  base: string;
  head: string;
  branch: string;
  bot: { name: string; email: string };
  git: GitRun;
  mainNow: NonNullable<RunDeps["mainNow"]>;
  gateAt: (base: string, head: string) => { summary: GateSummary; checks: number };
};

/**
 * Put the gated commits on `main` as GitHub has it now, where its workflow files differ from the gated commit's
 * (SMD-5306; docs, step 7). GitHub reads a new branch against `main` as it is now, so a workflow `main` changed after the
 * run's base reads as the branch's change, which the runner's App may not make, and the push is refused. The gate
 * refuses any `.github/` path on the branch, so such a difference is always `main`'s.
 *
 * Read `main` (`mainNow`), compare `.github/workflows` at it and at the gated commit (rebase.ts `workflowsEntry`), and,
 * where they differ, put the commits on it (`rebaseOnto`), point the branch there while it is still at the gated commit,
 * and gate the new commit with `main` as its base. Returns the new commit, its base and its gate's number of checks, its
 * record's `head`, `gate` and `rebase` written. Anything short of that returns null and keeps the commit the gate passed,
 * on the run's base, its branch where it was: a `main` that couldn't be read or compared, or whose workflows are the
 * commit's, is a note; a conflict, a git failure or a gate the new commit fails is the record's `rebase` too, and GitHub
 * will refuse that commit's push (live.ts says why). Never throws for `mainNow`'s sake.
 */
export async function ontoMain(a: OntoMainArgs): Promise<{ base: string; head: string; checks: number } | null> {
  const note = (text: string): void => { updateRecord(a.dir, (r) => { r.notes.push(text); }); };
  let read: Awaited<ReturnType<OntoMainArgs["mainNow"]>>;
  try {
    read = await a.mainNow();
  } catch (e) {
    read = { ok: false, detail: `the read threw: ${String((e as Error)?.message ?? e)}` };
  }
  if (!read.ok) {
    note(`main as GitHub has it couldn't be read, so the gated commit is kept on the run's base: ${trunc(maskTokens(read.detail))}`);
    return null;
  }
  // Read but not kept as its ref (github.ts fetchMain's `kept: false`): this step goes on as before the ref, and a person
  // reads why in the record, since a round's gate proves its main by that ref (SMD-5327 PR 2b review pass 8).
  if (read.kept === false) note(`main as GitHub has it was read but not kept in the bare repository, which this run doesn't need and a rework round's gate does: ${trunc(maskTokens(read.detail ?? "no detail given"))}`);
  const onto = read.sha;
  if (!OBJECT_ID.test(onto)) {
    note(`main as GitHub has it was read as no commit id, so the gated commit is kept on the run's base`);
    return null;
  }
  if (onto === a.base) return null;
  const from = a.head;
  const mine = workflowsEntry(a.git, a.bareRepo, from);
  const theirs = workflowsEntry(a.git, a.bareRepo, onto);
  if ("problem" in mine || "problem" in theirs) {
    const problem = "problem" in mine ? mine.problem : "problem" in theirs ? theirs.problem : "";
    note(`main on GitHub at ${onto} couldn't be compared with the gated commit, so the gated commit is kept on the run's base: ${trunc(problem)}`);
    return null;
  }
  if (mine.entry === theirs.entry) {
    note(`main on GitHub is at ${onto}, with the gated commit's workflow files, so the gated commit is kept on the run's base`);
    return null;
  }
  const changed = `main on GitHub at ${onto} changed a workflow file since the run's base`;
  const rb = rebaseOnto(a.git, a.bareRepo, { base: a.base, head: from, onto, bot: a.bot, scratch: join(a.dir, REBASE_MESSAGE) });
  if (!rb.ok) {
    updateRecord(a.dir, (r) => {
      r.rebase = rb.conflict !== null ? { onto, from, outcome: "conflict", at: rb.conflict } : { onto, from, outcome: "failed" };
      r.notes.push(`${changed}, but the gated commits couldn't be put on it (${trunc(rb.problem)}): the gated commit is kept, and GitHub will refuse its push`);
    });
    return null;
  }
  // The branch moves to the new commit only while it is still at the gated one, plainly, as every ref the runner sets.
  const ref = refOf(a.branch);
  const set = a.git(["-C", a.bareRepo, "update-ref", "--no-deref", ref, rb.head, from]);
  if (set.code !== 0) {
    updateRecord(a.dir, (r) => {
      r.rebase = { onto, from, outcome: "failed", head: rb.head };
      r.notes.push(`${changed}; the commits were put on it as ${rb.head}, but ${ref} couldn't be moved there (${trunc(set.stderr)}): the gated commit is kept, and GitHub will refuse its push`);
    });
    return null;
  }
  // The record names the commit the gate reads before it reads it, as for the first gate.
  updateRecord(a.dir, (r) => { r.head = rb.head; });
  const g = a.gateAt(onto, rb.head);
  if (!g.summary.pass) {
    const back = a.git(["-C", a.bareRepo, "update-ref", "--no-deref", ref, from, rb.head]);
    updateRecord(a.dir, (r) => {
      r.head = from;
      r.rebase = { onto, from, outcome: "gate-failed", head: rb.head, failed: g.summary.failed };
      r.notes.push(`${changed}; the commits put on it as ${rb.head} failed the gate (${g.summary.failed.join(", ")}): the gated commit is kept, and GitHub will refuse its push${back.code === 0 ? "" : `; ${ref} couldn't be moved back to it (${trunc(back.stderr)}), so it names ${rb.head}`}`);
    });
    return null;
  }
  updateRecord(a.dir, (r) => {
    r.gate = g.summary;
    r.rebase = { onto, from, outcome: "rebased", head: rb.head };
    r.notes.push(`${changed}: the gated commits were put on it as ${rb.head}, and the gate passed on them (${g.checks} checks)`);
  });
  return { base: onto, head: rb.head, checks: g.checks };
}

/**
 * One check the worker ran: a Bash call of `bun` or `bunx` (a typecheck, a suite, a self-check, or any script), as the
 * worker gave it (model text), the directory it ran in relative to the clone (`.` for its root; OUTSIDE_CLONE or
 * UNKNOWN_DIR when its `cd` calls left it elsewhere, or where the runner can't tell), and how it ended: passed (its
 * result not an error), not passed (an error: a non-zero exit, or the guard's refusal), or null (no result: the session
 * ended first). `resumed` marks the resume's own.
 */
export type CheckRun = { command: string; dir: string; ok: boolean | null; resumed: boolean };

/** The most checks a run hands on, the latest kept: a worker that loops on a suite doesn't fill the PR body, nor push out the checks of the commit published. */
export const CHECKS_CAP = 50;
/** A check's directory when the worker's `cd` left the clone (its temp directory, say). */
export const OUTSIDE_CLONE = "(outside the clone)";
/** A check's directory when the runner can't tell it (`cd ~`, `cd -`, a variable). */
export const UNKNOWN_DIR = "(unknown)";
/** A Bash call counted as a check: `bun` or `bunx` as its first word. */
const CHECK_COMMAND = /^(?:bunx|bun)(?:\s|$)/;
/** `cd` and one argument, quoted or not, as the guard takes it. */
const CD_COMMAND = /^cd\s+(?:'([^']*)'|"([^"]*)"|(\S+))$/;

/**
 * The checks a worker session ran, in order: each Bash call whose command starts with `bun` or `bunx`, in the
 * directory its `cd` calls left it in. A `cd` counts only when its result was no error; one to a place the runner
 * can't resolve (`~`, `-`, a variable) leaves the directory unknown, and one out of the clone is said as such. Each
 * session starts at the clone's root. Claude Code 2.1.329 refuses a `cd` out of the clone with an error (measured), so
 * OUTSIDE_CLONE is a guard rather than a label met. The runner reads the calls and their results, never the worker's
 * report.
 */
export function checksRan(out: SessionOutcome, root: string, resumed: boolean): CheckRun[] {
  const top = resolve(root);
  let cwd: string | null = top;
  const runs: CheckRun[] = [];
  const shown = (at: string | null): string => (at === null ? UNKNOWN_DIR : at === top ? "." : at.startsWith(`${top}/`) ? relative(top, at) : OUTSIDE_CLONE);
  for (const call of out.calls) {
    if (call.name !== "Bash") continue;
    const input = call.input as { command?: unknown } | null;
    const command = typeof input?.command === "string" ? input.command.trim() : "";
    const res = out.results.find((r) => r.id === call.id);
    const cd = CD_COMMAND.exec(command);
    if (cd) {
      if (res === undefined || res.isError) continue;
      const arg = cd[1] ?? cd[2] ?? cd[3] ?? "";
      const unresolvable: boolean = arg === "" || arg === "-" || arg.startsWith("~") || arg.includes("$") || (cwd === null && !arg.startsWith("/"));
      cwd = unresolvable ? null : resolve(cwd ?? "/", arg);
      continue;
    }
    if (CHECK_COMMAND.test(command)) runs.push({ command, dir: shown(cwd), ok: res === undefined ? null : !res.isError, resumed });
  }
  return runs;
}

/** How the run ended: the outcome (null = it reached and passed the gate, publishing left to the caller), the gate's pass, the record, the run's directory, and on a pass what publishing needs. */
export type RunResult = {
  outcome: Outcome | null;
  gatePassed: boolean;
  record: RunRecord;
  dir: string;
  /** Set only when a first run's gate passed: a round is never published as one. */
  publishable: Publishable | null;
  /** A rework round's (SMD-5327 PR 2c-1): absent on a first run's. */
  round?: RoundResult;
};

/**
 * How a rework round's run() ended: its number; what its push needs when its gate passed and `main` let it through
 * (`pushable`, else null, the round having ended with its outcome); and the worker's report once its worker session
 * finished, for the round's comment (SMD-5328), else null: the resumed worker's where its resume was taken, as the gated
 * work's (`RoundPushable.workerReport`; SMD-5327 PR 2c-1 review pass 3). A worker that changed nothing (`no-op`) keeps
 * its report so. A `pushable` round must be pushed (round-push.ts `roundPush`, SMD-5327 PR 2c-3a) before the runner's
 * lock is released: step 0 of the next tick settles a round left at its gate with no outcome as one that died there,
 * counted, its work lost.
 */
export type RoundResult = { n: number; pushable: RoundPushable | null; workerReport: string | null };

/**
 * What a round that passed its gate hands to the push (round-push.ts `roundPush`, SMD-5327 PR 2c-3a): as a first run's
 * publish takes, `base` being the round's base the gate read the worker's commits over, and `head` a fast-forward of
 * `startHead`, the head the round started from, which the push's lease names; `head` is the gated head, or step 7's
 * merge of a newer `main` into it, whose own parents are the gated head and that `main` (`step7Merge`, its commit and
 * that `main`, null when the head pushed holds none, as where step 7 made none or started again from the gated head;
 * SMD-5327 PR 2c-2); `ciBase`, the `main` the head holds last (the round's, or step 7's), which the gate read the
 * change record and the CI-check set against and the suites installed at; `diffStat`, the worker's change over the base
 * alone, never what step 7's merge brings in, which is `main`'s; each feedback item as the review answered
 * it (`items`, R1 first), its answers past the last item apart (`stray`, never a finding that resumed the worker,
 * kept too from a report read as unparsed). The review's new problems are among `openFindings`, and so are either
 * read's coded lines in neither form and a report read as unparsed. Model text all of it but the ids and `diffStat`,
 * for the PR comment alone. It is pushed in the tick that made it (`RoundResult`).
 *
 * An item's `addressed` is the last read's word on it, as `addressed` and `openFindings` give it: the first read's
 * (label R), or, for an item that read left open or unanswered when the resume was taken, the second read's (label F,
 * over `roundResumeFindings`' list). `answered` and `answer` are the first read's; `second` is the second read's words
 * of an item it left open, else "" (SMD-5327 PR 2c-1 review pass 1).
 */
export type RoundPushable = Publishable & { startHead: string; ciBase: string; step7Merge: { commit: string; main: string } | null; items: { addressed: boolean; answered: boolean; answer: string; second: string }[]; stray: string[] };

/** A commit id as git prints one (a tree's too): 40 hex digits, or 64 in a SHA-256 repository. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The commit a full ref name resolves to, by id; null when it resolves to none. */
function commitAt(git: GitRun, bareRepo: string, ref: string): string | null {
  const r = git(["-C", bareRepo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const id = r.stdout.trim();
  return r.code === 0 && COMMIT_ID.test(id) ? id : null;
}

/**
 * The commit the imported branch holds, read once by its full ref name (`refs/heads/<branch>`), so no tag or other ref
 * of the same short name stands in for it. The run diffs, reviews and gates this id, or a taken resume's (takeResume),
 * not the name: whatever the ref holds later, what is pushed is what was checked. Null when the ref doesn't resolve to
 * a commit.
 */
export function resolveHead(git: GitRun, bareRepo: string, branch: string): string | null {
  return commitAt(git, bareRepo, refOf(branch));
}

/**
 * What the review's first read said (`parseFindings`): its findings; that it found none; or a report in neither form
 * the brief asks for, which the run can't read as either (SMD-5130). Beside findings or "no findings", the lines that
 * started with the code but were neither are kept in `unread`.
 */
export type ReviewReading =
  | { kind: "findings"; findings: string[]; saidNone: boolean; unread: string[] }
  | { kind: "none"; unread: string[] }
  | { kind: "unparsed" };

/**
 * The review's first report (brief.ts buildReviewBrief), read in the form its brief asks for (SMD-5130). The run reads
 * only lines that start with this read's code (`code`, made after the worker ended, so nothing in the diff can hold
 * it), after markup alone, as `parseSecondReview` does; every other line is ignored, so a prose verdict and the bullets
 * of what was checked are never taken for findings, as they were in the pilot's first two runs.
 * - `<code> finding: what is wrong, and where` is one finding; one with no text, or saying there is none, is no line.
 * - `<code> no findings`, its markup and full stop aside, says it found none.
 * A colon after the code is taken (`<code>: finding: …`), and a table cell's closing bar is no part of a finding.
 * A report with a finding line has those findings, a "no findings" line beside them notwithstanding (`saidNone`, for
 * the record): a finding is never dropped on the review's word. One with a "no findings" line alone found none. One
 * with neither is `unparsed`: no finding is taken from it and the worker is not resumed, and the run lists its text
 * open for a person instead. Beside findings or "no findings", a line that starts with the code but is neither
 * (`<code> Finding 1: …`) is kept in `unread`, which the run lists open, so nothing the review marked is lost
 * (review pass 1); it resumes nothing.
 */
export function parseFindings(report: string, code: string): ReviewReading {
  if (code === "") return { kind: "unparsed" };
  const findings: string[] = [];
  const unread: string[] = [];
  let saidNone = false;
  for (const raw of report.split(LINE_END)) {
    const line = raw.replace(FORMAT_CHARS, "").trimEnd();
    const at = line.indexOf(code);
    const lead = line.slice(0, at);
    if (at < 0 || !CODE_LEAD.test(lead)) continue;
    const opened = openedWith(lead);
    // A colon straight after the code, as a model may write it (`<code>: finding: …`), is no part of the line.
    const rest = line.slice(at + code.length);
    const after = rest.startsWith(":") ? ` ${rest.slice(1)}` : rest;
    // A table cell's line (`| <code> finding: x |`) closes with its bar, which no finding holds.
    const bare = lead.includes("|") ? after.replace(/\s*\|\s*$/, "") : after;
    const f = FINDING_TAIL.exec(bare);
    if (f !== null) {
      // `**finding:** text` closes its label's markup after the colon: that run goes, and markup in the text stays.
      const said = unwrapped(opened, f[1]!).replace(/^[*_]+\s+/, "");
      const trimmed = trimMarkup(said);
      if (trimmed !== "" && !NOTHING_NEW.test(trimmed)) findings.push(said);
      continue;
    }
    if (BARE_NO_FINDINGS.test(bareOf(bare))) {
      saidNone = true;
      continue;
    }
    const said = unwrapped(opened, bare);
    if (trimMarkup(said) !== "") unread.push(said);
  }
  if (findings.length > 0) return { kind: "findings", findings, saidNone, unread };
  return saidNone ? { kind: "none", unread } : { kind: "unparsed" };
}

/** Whether to resume the worker, and with what budget: only with findings to address and at least `resumeMinUsd` of the worker's budget left after its first run (docs, "Limits"). */
export function resumeDecision(findings: string[], firstRunCostUsd: number | null, limits: RunLimits): { resume: boolean; budgetUsd: number; leftover: number } {
  const spent = typeof firstRunCostUsd === "number" && firstRunCostUsd >= 0 ? firstRunCostUsd : limits.workerBudgetUsd;
  const leftover = Math.max(0, limits.workerBudgetUsd - spent);
  return { resume: findings.length > 0 && leftover >= limits.resumeMinUsd, budgetUsd: leftover, leftover };
}

/**
 * Whether the review has room for its second read, and with what budget and time: what its first read left of
 * `reviewBudgetUsd` and `reviewMs`, each at least its minimum (docs, "Limits"). An unreported cost counts as the whole
 * budget spent, as the worker's does. The worker is resumed only when this is ok, so no resume's changes go unread.
 */
export function secondReviewRoom(firstReadCostUsd: number | null, firstReadMs: number, limits: RunLimits): { ok: boolean; budgetUsd: number; timeMs: number; why: string } {
  const spent = typeof firstReadCostUsd === "number" && firstReadCostUsd >= 0 ? firstReadCostUsd : limits.reviewBudgetUsd;
  const budgetUsd = Math.max(0, limits.reviewBudgetUsd - spent);
  const timeMs = Math.max(0, limits.reviewMs - Math.max(0, firstReadMs));
  const ok = budgetUsd >= limits.secondReviewMinUsd && timeMs >= limits.secondReviewMinMs;
  const secs = (ms: number) => `${Math.floor(ms / 1000)} s`;
  return { ok, budgetUsd, timeMs, why: `the review has $${budgetUsd.toFixed(2)} and ${secs(timeMs)} left, and its second read needs $${limits.secondReviewMinUsd.toFixed(2)} and ${secs(limits.secondReviewMinMs)}` };
}

/** Where a report's lines end: a newline, a carriage return or both, a vertical tab, a form feed, and NEL and the Unicode line and paragraph separators. */
const LINE_END = new RegExp(`\r\n|[\n\r\v\f${String.fromCharCode(0x85, 0x2028, 0x2029)}]`);
/** Characters that don't show (zero-width spaces, direction marks and the like): taken out before a line is read. */
const FORMAT_CHARS = /\p{Cf}/gu;
/**
 * What may come before the code on a line the run reads: spaces, quote and list markers (a numbered one too), a
 * heading or table mark, and bold, italics or backticks. Letters and digits may not, so the code is never read out of
 * another word. Single-character classes, so nothing backtracks past linear time.
 */
const CODE_LEAD = /^[\s>*_`#|+\-]*(?:\d{1,4}[.)][\s*_`]*)?$/;
/**
 * What follows the code on an answer: the label (`F` and its number, or a rework round's `R` and its number, SMD-5327
 * PR 2b), markdown allowed around it, a colon and the answer. One label alone, so an answer by another is no answer.
 */
const ANSWER_TAILS: Record<AnswerLabel, RegExp> = {
  F: /^[*_`]*\s+[*_`]*F(\d{1,4})[*_`]*\s*:(.*)$/i,
  R: /^[*_`]*\s+[*_`]*R(\d{1,4})[*_`]*\s*:(.*)$/i,
};
/** The labels an answer is read by: a first run's findings (`F`), a rework round's feedback items (`R`). */
export type AnswerLabel = "F" | "R";
/** What follows the code on a new problem: `new`, markdown allowed around it, a colon and the problem. */
const NEW_TAIL = /^[*_`]*\s+[*_`]*new[*_`]*\s*:(.*)$/i;
/** What follows the code on a first read's finding: `finding`, markdown allowed around it, a colon and the finding (SMD-5130). */
const FINDING_TAIL = /^[*_`]*\s+[*_`]*finding[*_`]*\s*:(.*)$/i;
/** A first read's line saying it found none, once its markup and trailing punctuation are off (bareOf). */
const BARE_NO_FINDINGS = /^no findings$/i;
/** The one answer that counts a finding as addressed, once its markup and trailing punctuation are off (bareOf). */
const BARE_ADDRESSED = /^addressed$/i;
/** A new problem's text saying there is none: it lists nothing. */
const NOTHING_NEW = /^(none( found| new)?|\(none\)|n\/a|nothing( new| found| else)?|no (new |other |further )?(problems|issues|findings|concerns)( (were )?(found|introduced))?|[-–—])\.?$/i;

/** Take spaces, tabs, `*`, `_`, backticks and table bars off both ends, by a scan rather than a pattern. */
function trimMarkup(s: string): string {
  const strip = (c: string) => c === " " || c === "\t" || c === "*" || c === "_" || c === "`" || c === "|";
  let a = 0;
  let b = s.length;
  while (a < b && strip(s[a]!)) a++;
  while (b > a && strip(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** An answer with its markup and any trailing full stops or exclamation marks off, by a scan: `**addressed**.` gives `addressed`. */
function bareOf(s: string): string {
  let t = trimMarkup(s);
  let b = t.length;
  while (b > 0 && (t[b - 1] === "." || t[b - 1] === "!")) b--;
  return trimMarkup(t.slice(0, b));
}

/**
 * The text after a colon, without the markup its line opened with: `**<code> F1:** text` and `**<code> F1: text**`
 * both give `text`. Markup the line didn't open with (`2 ** 10`, `*args`) stays.
 */
function unwrapped(opened: string, rest: string): string {
  let t = rest.trim();
  if (opened !== "" && t.startsWith(opened)) t = t.slice(opened.length);
  else if (opened !== "" && t.endsWith(opened)) t = t.slice(0, t.length - opened.length);
  return t.trim();
}

/** The trailing run of `*`, `_` and backticks of a line's lead: the markup the line opened with. */
function openedWith(lead: string): string {
  let a = lead.length;
  while (a > 0 && "*_`".includes(lead[a - 1]!)) a--;
  return lead.slice(a);
}

/**
 * The second review's report (brief.ts buildSecondReviewBrief), read for the gate and the PR body. The run reads only
 * lines that start with this read's code (`code`, made after the resumed worker ended, so nothing it wrote can hold
 * it), after markup alone; every other line is ignored, however it is quoted or fenced, so no quoted text can answer,
 * be listed, or hide a line that is read. Characters that don't show are taken out first.
 * - `<code> F<n>: ...` answers finding n. It counts as addressed only when an answer is a bare `addressed` and no
 *   other answer to it says otherwise; any other answer ("open — why", "not a finding", "addressed, but ...") leaves
 *   it open, and `answers` keeps the words, so a person reading the PR sees what the read said of it.
 * - `answered` says which findings had any answer: the run takes the resume only when every finding has one.
 * - `<code> new: ...` lists a new problem (`added`), but for an empty one or one saying there is none. An answer to a
 *   label past the last finding is listed as one too (`F<n>: ...`), so nothing the read says of the changes is lost.
 * - `label` is the one answers are read by: `F` for a first run's findings, `R` for a rework round's feedback items
 *   (SMD-5327 PR 2b, brief.ts buildRoundReviewBrief). A line answering by the other label is no answer. With `R`, an
 *   answer to an item past the last one is not listed as a new problem: it answers feedback the maintainer never
 *   gave, so it must not resume the worker (`roundResumeFindings`; review pass 1). New problems come by `new:`.
 * - `stray` keeps those answers past the last item, `R<n>: ...` each, so the round's record and its PR comment can show
 *   what the review said of them (`RoundPushable`, SMD-5327 PR 2c-1, for SMD-5328's comment; review pass 2);
 *   `roundResumeFindings` doesn't read it. With `F` it is always empty, its answers past the last finding being in
 *   `added` as before.
 * - `formed` counts the answers with words to a label within the list, and nothing else (SMD-5327 PR 2c-1 review
 *   pass 4): an answer past the last label (kept in `stray` or `added` as above) and every `<code> new:` line are read
 *   but not counted, a problem it names still listed in `added`. A report of those alone answers no item, whether its
 *   `new:` lines say there is none (`new: none`, or its kin past `NOTHING_NEW`: `new: none identified`, `new: nothing
 *   to report`) or name a real problem (review passes 2 and 4). `NOTHING_NEW` is not widened for them: a real
 *   problem may start `nothing handles…`. `unread` keeps the other lines that start with the code, their text not
 *   empty, as `parseFindings` keeps its own. A rework round reads a report with none `formed` as unparsed, and lists
 *   `unread` open beside a report that has some (review pass 1); a first run's second read uses neither, its resume
 *   taken only when every finding is answered.
 */
export function parseSecondReview(report: string, count: number, code: string, label: AnswerLabel = "F"): { addressed: boolean[]; answered: boolean[]; answers: string[]; added: string[]; stray: string[]; formed: number; unread: string[] } {
  const yes = new Set<number>();
  const no = new Set<number>();
  const answers: string[][] = Array.from({ length: count }, () => []);
  const added: string[] = [];
  const stray: string[] = [];
  const unread: string[] = [];
  let formed = 0;
  if (code === "") return { addressed: [], answered: [], answers: [], added: [], stray: [], formed: 0, unread: [] };
  for (const raw of report.split(LINE_END)) {
    const line = raw.replace(FORMAT_CHARS, "").trimEnd();
    const at = line.indexOf(code);
    if (at < 0 || !CODE_LEAD.test(line.slice(0, at))) continue;
    const opened = openedWith(line.slice(0, at));
    const after = line.slice(at + code.length);
    const t = ANSWER_TAILS[label].exec(after);
    const n = t ? Number(t[1]) : 0;
    if (t && n >= 1) {
      const answer = unwrapped(opened, t[2]!);
      const bare = bareOf(answer);
      if (bare === "") continue;
      if (n > count) {
        (label === "F" ? added : stray).push(`${label}${n}: ${answer}`);
        continue;
      }
      formed++;
      if (BARE_ADDRESSED.test(bare)) yes.add(n);
      else {
        no.add(n);
        answers[n - 1]!.push(answer);
      }
      continue;
    }
    const m = NEW_TAIL.exec(after);
    if (m !== null) {
      const said = unwrapped(opened, m[1]!);
      const trimmed = trimMarkup(said);
      if (trimmed !== "" && !NOTHING_NEW.test(trimmed)) added.push(said);
      continue;
    }
    // In neither form: kept as `parseFindings` keeps such a line, a colon after the code and a table cell's bar off.
    const rest = after.startsWith(":") ? ` ${after.slice(1)}` : after;
    const said = unwrapped(opened, line.slice(0, at).includes("|") ? rest.replace(/\s*\|\s*$/, "") : rest);
    if (trimMarkup(said) !== "") unread.push(said);
  }
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  return {
    addressed: numbers.map((n) => yes.has(n) && !no.has(n)),
    answered: numbers.map((n) => yes.has(n) || no.has(n)),
    answers: answers.map((r) => r.join("; ")),
    added,
    stray,
    formed,
    unread,
  };
}

/**
 * The findings a rework round's review leaves for the worker's one resume (SMD-5327 PR 2b; the maintainer's call,
 * 2026-12-17): each feedback item the review answered open, or left unanswered, with the maintainer's words and the
 * review's, and each new problem it listed. `parsed` is `parseSecondReview` of the review's report, read with the label
 * `R` over `items`. One finding a line (the resume brief lists them so, and the second read labels them F1, F2 …), so an
 * item's text is folded onto one line. The text is the one the brief carries (brief.ts `feedbackModelText`, built from
 * GitHub's `bodyHTML`; SMD-5327 PR 2b-2), never the Markdown: brief.ts `feedbackProblem` has refused an item it can't
 * build. None when every item was addressed and nothing new was found.
 *
 * The caller first checks the review produced a report: a line its answer code starts that is in the form
 * (`parseSecondReview` `formed`; SMD-5327 PR 2c-1 review pass 1). A review that took its way out, or wrote no report,
 * or wrote coded lines in neither form (`<code> no findings`), or only answers past the last item or `new:` lines
 * (review passes 2 and 4), reads here as every item unanswered and would resume the worker on all of them, where a
 * first run sends a review with no report to a person (review pass 1).
 */
export function roundResumeFindings(parsed: ReturnType<typeof parseSecondReview>, items: FeedbackItem[]): string[] {
  const line = (t: string): string => t.replace(/\s+/g, " ").trim();
  // The file as GitHub gives it, never changed (review pass 9): feedbackProblem has refused one with a line break.
  const where = (item: FeedbackItem): string => (item.kind === "line" ? ` on ${item.path ?? "a file not given"}${typeof item.line === "number" ? ` line ${item.line}` : ""}` : "");
  const open = items.flatMap((item, i) => {
    if (parsed.addressed[i] === true) return [];
    const said = parsed.answered[i] === true ? `the review's answer: ${line(parsed.answers[i] ?? "")}` : "the review left it unanswered";
    return [`R${i + 1} (the maintainer's ${item.kind === "comment" ? "comment" : item.kind === "review" ? "review" : "line comment"}${where(item)}): ${line(feedbackModelText(item))} — ${said}`];
  });
  return [...open, ...parsed.added.map((a) => `a new problem the review found: ${line(a)}`)];
}

/** A fresh answer code for one second read: `R` and ten hex digits, made by the runner after the resumed worker ended. */
export function answerCode(): string {
  return `R${randomBytes(5).toString("hex")}`;
}

/**
 * Whether a report holds a line its read's answer code starts, as `parseSecondReview` reads lines (characters that don't
 * show taken out, markup before the code allowed). A rework round's review with none wrote no report in its form (it
 * took its way out, or said nothing): `parseSecondReview` would read every item as unanswered and resume the worker on
 * all of them, where a first run sends a review with no report to a person (SMD-5327 PR 2b review pass 1). Its items
 * are listed open instead, and the worker is not resumed. A report with such lines is read so too when none of them is
 * an answer in the form (`parseSecondReview` `formed`, SMD-5327 PR 2c-1): this test tells the two apart in the record's
 * note alone.
 */
export function reportHasCode(report: string, code: string): boolean {
  if (code === "") return false;
  return report.split(LINE_END).some((raw) => {
    const line = raw.replace(FORMAT_CHARS, "").trimEnd();
    const at = line.indexOf(code);
    return at >= 0 && CODE_LEAD.test(line.slice(0, at));
  });
}

/**
 * How a session ended, as the run acts on it (SMD-4490). Claude Code ends a session it could not finish with a result
 * too, so a result alone is not a session that finished:
 *   - "finished": a result of subtype `success` with `is_error` false. Its text alone is a report;
 *   - "no-result": the session ended some other way (session.ts's `ended`);
 *   - "api-error": the result's terminal reason is `api_error`. Its subtype is `success` and its text is the API's
 *     error, which read as a report until now. `unanswered` says whether the API failed to answer (no status, a
 *     refused key: 401 or 403, a timeout: 408, a rate limit: 429, or a server error: 500 and up) or answered and
 *     refused this request (any other status, such as a 400 for a brief too large), which no later run mends;
 *   - "limit": the turn or the budget limit stopped it (`error_max_turns`, `error_max_budget_usd`);
 *   - "error-result": any other result that is not a plain success. Unknown shapes land here, never in "finished".
 */
export type Ending = { kind: "finished" | "no-result" | "limit" | "error-result"; why: string } | { kind: "api-error"; why: string; unanswered: boolean };

const LIMIT_SUBTYPES = new Map([["error_max_turns", "turn"], ["error_max_budget_usd", "budget"]]);

/** Whether an API error's status is the API not answering, which a later run may find mended: none at all, 401, 403, 408, 429, or 500 and up. A status that is not a whole number in HTTP's range is not one the runner knows, so it is not. */
function apiUnanswered(status: unknown): boolean {
  if (status === null || status === undefined) return true;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return false;
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}

/** Reads a session's ending from its outcome. `why` is the runner's own words, the result's subtype and the API's status, never the result's text. */
export function sessionEnding(out: SessionOutcome): Ending {
  if (out.ended !== "result") return { kind: "no-result", why: `ended ${out.ended}: ${trunc(out.why)}` };
  const r = out.result;
  if (r === null) return { kind: "error-result", why: "ended with a result the runner kept nothing of" };
  if (r.subtype === "success" && r.isError === false) return { kind: "finished", why: "" };
  if (r.terminalReason === "api_error") {
    const status = r.apiErrorStatus === null || r.apiErrorStatus === undefined ? "no status" : `status ${shownText(String(r.apiErrorStatus), 20)}`;
    return { kind: "api-error", why: `ended on an API error (${status})`, unanswered: apiUnanswered(r.apiErrorStatus) };
  }
  const limit = typeof r.subtype === "string" ? LIMIT_SUBTYPES.get(r.subtype) : undefined;
  if (limit !== undefined) return { kind: "limit", why: `was stopped by its ${limit} limit (${r.subtype})` };
  return { kind: "error-result", why: `ended with an error result (subtype ${shownText(String(r.subtype), 80)}, is_error ${shownText(String(r.isError), 20)})` };
}

/** A reported figure as a number, or null: the result summary's fields are untyped (unknown) off the stream. */
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** A clean one-line fragment of git's or an error's output, for a note. */
const trunc = (s: string, n = 200): string => oneLine(s ?? "", n);

/**
 * How long deleting a run's work trees may take, every pass together. A tree planted deep (2,046 levels, as deep as a
 * container's `mkdir` and `cd` went; a rename goes deeper) took Bun's rmSync 283 s on this Mac (measured, SMD-4998): a
 * run's end, or step 0's tick, would stall that long, the bare repository's lock held. `/bin/rm` is no better bounded,
 * so the bound is the fix.
 */
export const CLEANUP_MS = 120_000;

/**
 * A command a cleanup runs, killed at its bound; whether it exited 0, else how it ended. Its output is not read: a tree
 * of unreadable directories makes a line of it per directory, each naming its whole path, without bound.
 */
function bounded(cmd: string[], timeoutMs: number, cwd?: string): string | null {
  try {
    const r = Bun.spawnSync(cmd, { cwd, stdout: "ignore", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" });
    if (r.exitCode === 0) return null;
    return r.exitCode === null ? `didn't finish within ${Math.round(timeoutMs / 1000)} s` : `exited ${r.exitCode}`;
  } catch (e) {
    return oneLine(String((e as Error)?.message ?? e), 200);
  }
}

/**
 * A path's lstat: undefined when it isn't there, null when it is but can't be read. An ACL can deny even the owner
 * lstat (`deny readsecurity` on the entry, shown, SMD-4998), and lstat then throws EACCES whatever `throwIfNoEntry` says.
 */
function lstatOf(p: string): import("node:fs").Stats | undefined | null {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch {
    return null;
  }
}

/** The work trees a cleanup deletes, by name: the clone, the review checkout and the suites' two checkouts. */
const workTrees = (dir: string): string[] => [clonePath(dir), reviewCheckout(dir), suitesCheckout(dir), suitesInstallCheckout(dir)];

/**
 * Delete the clone, the review checkout and the suites' two checkouts (docs step 10), each tried (`rm -rf` goes on past
 * one it can't delete), within `timeoutMs`; the bundle, the diff, the transcripts, the logs and the record stay. Throws
 * when any is left, read after the delete: `rm` exits 0 and says nothing over a tree whose paths outgrow about 60 KB
 * (measured, SMD-4998), the tree still there. It crosses no mount point (`-x`, GNU's `--one-file-system`), so a disk or
 * a share mounted in a tree is neither emptied nor waited on. Step 0's reconcile calls it for a run that died before it
 * could (reconcile.ts).
 */
export function cleanup(dir: string, timeoutMs: number = CLEANUP_MS): void {
  const ended = bounded(["/bin/rm", "-rf", process.platform === "darwin" ? "-x" : "--one-file-system", "--", ...workTrees(dir)], timeoutMs);
  const left = workTrees(dir).filter((t) => lstatOf(t) !== undefined).map((t) => basename(t));
  if (ended !== null || left.length > 0) throw new Error(`the delete ${ended ?? "exited 0"}${left.length ? `, ${left.join(", ")} left` : ""}`);
}

/**
 * The entries of `p` each pass of the cleanup's fallback acts on, as `find`'s arguments: only those that need it, so a
 * pass starts a process for those alone. Run in every directory holding an entry, as `-execdir` must, a round took
 * about 260 s over 20,000 directories; selected, about 3 s (measured, SMD-4998). Locks and ACLs only on directories and
 * entries with one link, so a file with a second link (perhaps outside) is left as it is; access given back to
 * directories alone. `p` is a name in the directory find runs in (its `-execdir` runs a starting point's command in
 * find's own directory: given an absolute path, a tree's root was acted on as `./<name>` in the runner's working
 * directory). A starting directory find can't read it acts on nothing in, so removeWorkTrees opens each root itself
 * first.
 */
export function fallbackSelections(p: string): { unflagged: string[]; unacled: string[]; opened: string[] } {
  const single = ["(", "-type", "d", "-o", "-links", "1", ")"];
  return {
    unflagged: ["/usr/bin/find", p, "-xdev", ...single, "-flags", "+uchg,uappnd"],
    unacled: ["/usr/bin/find", p, "-xdev", ...single, "-acl"],
    opened: ["/usr/bin/find", p, "-xdev", "-type", "d", "!", "-perm", "-700"],
  };
}

/** At most this many rounds of giving access back, each reaching one level further into nested locks (SMD-4998). */
export const CLEANUP_ROUNDS = 8;

/**
 * Delete a run's clone, review checkout and suites' checkouts (cleanup): at a run's end, and for a dead run in step 0's
 * reconcile. The agent, or the install's container, may have set a user flag (`uchg`, `uappnd`) or an ACL, or left a
 * directory it can't be written in or searched, which `rm` can't pass: then, in rounds, the flags are cleared and the
 * ACLs removed on directories and on entries with one link, and access given back to directories alone (`chmod u+rwx`,
 * a directory before its contents), and the delete tried again. A round reaches one level further into directories
 * locked inside locked ones; at most `CLEANUP_ROUNDS`. Nothing reaches outside: no walk follows a link; a file with a
 * second link (perhaps outside) is left as it is; each command runs from the entry's own directory on `./name`
 * (`-execdir`, find run in the run's directory on the tree's name), with `-h` on macOS, so a directory swapped for a
 * symbolic link meanwhile is acted on as the link, not followed (the runner runs on macOS; GNU chmod before coreutils
 * 9.5 has no `-h`, and the self-check runs on Linux too). Every pass shares the one bound, `timeoutMs`: a first delete
 * that takes it all leaves the tree. A problem, not a throw, if it still can't: the run is settled all the same, the
 * tree left and said so.
 */
export function removeWorkTrees(dir: string, timeoutMs: number = CLEANUP_MS): string | null {
  // Never a throw: at a run's end one would lose a run the gate passed before its publish, and step 0 would stop on it
  // at every tick, never settling it.
  try {
    return removeWorkTreesOrThrow(dir, timeoutMs);
  } catch (e) {
    return `a work tree (its clone, the review's or the suites' checkout) couldn't be deleted (${oneLine(maskTokens(String((e as Error)?.message ?? e)), 160)}), so it is left in the run's directory`;
  }
}

function removeWorkTreesOrThrow(dir: string, timeoutMs: number): string | null {
  const end = Date.now() + timeoutMs;
  const rest = (): number => Math.max(1, end - Date.now());
  const h = process.platform === "darwin" ? ["-h"] : [];
  let last: unknown;
  try {
    cleanup(dir, rest());
    return null;
  } catch (first) {
    last = first;
    for (let round = 0; round < CLEANUP_ROUNDS && Date.now() < end; round++) {
      for (const p of workTrees(dir)) {
        const st = lstatOf(p);
        if (st === undefined) continue;
        const name = `./${basename(p)}`;
        // The tree's root first, by name from the run's directory: find reports a starting directory it can't read as
        // an error and acts on nothing in it, so a root closed or locked was never opened. Only a directory (no link),
        // or on macOS one lstat can't read (an ACL denying it), each command with `-h`, so a link is acted on as itself.
        if (st === null ? h.length > 0 : st.isDirectory()) {
          const root = process.platform === "darwin" ? [["/usr/bin/chflags", ...h, "nouchg,nouappnd", name], ["/bin/chmod", ...h, "-N", name], ["/bin/chmod", ...h, "u+rwx", name]] : [["/bin/chmod", "u+rwx", name]];
          for (const cmd of root) bounded(cmd, rest(), dir);
        }
        const sel = fallbackSelections(basename(p));
        // Flags and `chmod -N` are macOS's: on Linux, where only the self-check runs this, access is given back alone.
        // Each entry as `./name`, one at a time: a bare name could read as an option, and macOS's chmod takes a `--`
        // after its mode as a file, so an entry named `--` there, perhaps a hard link to a file outside, was changed too.
        const unflagged = [...sel.unflagged, "-execdir", "/usr/bin/chflags", ...h, "nouchg,nouappnd", "./{}", ";"];
        const unacled = [...sel.unacled, "-execdir", "/bin/chmod", ...h, "-N", "./{}", ";"];
        const opened = [...sel.opened, "-execdir", "/bin/chmod", ...h, "u+rwx", "./{}", ";"];
        for (const cmd of process.platform === "darwin" ? [unflagged, unacled, opened] : [opened]) bounded(cmd, rest(), dir);
      }
      try {
        cleanup(dir, rest());
        return null;
      } catch (e) {
        last = e; // Another round, while there's time; the note says what the latest delete left.
      }
    }
    return `a work tree (its clone, the review's or the suites' checkout) couldn't be deleted (${maskTokens(String((last as Error)?.message ?? last)).slice(0, 160)}), so it is left in the run's directory`;
  }
}

/**
 * The Claude Code version and the model a session's start event named, as its record entry keeps them (record.ts
 * `claudeCode`, SMD-5250): each shown as text, capped, a value that isn't a string written as JSON (a missing one as
 * `undefined`). Null when the session never started (no start event).
 */
export function claudeCodeOf(init: SessionOutcome["init"]): { version: string; model: string } | null {
  if (init === null) return null;
  const text = (v: unknown): string => shownText(typeof v === "string" ? v : JSON.stringify(v) ?? String(v), CLAUDE_CODE_CAP);
  return { version: text(init.version), model: text(init.model) };
}

/**
 * Writes a session of `role` as started (record.ts `SESSION_UNENDED`) before it starts, so a run that stops during it
 * leaves a record saying so: the day's spend then counts its role at no less than its ceiling (gates.ts `runSpend`).
 * Throws as updateRecord does, and then the session never starts.
 */
function startSession(dir: string, role: "worker" | "review"): void {
  updateRecord(dir, (r) => { r.sessions.push({ role, turns: null, costUsd: null, ended: SESSION_UNENDED }); });
}

/**
 * Record a session's cost and turns. A resumed session (the worker's resume, the review's second read) reports its cost
 * cumulatively since its first run (docs, "Limits"), so `priorCostUsd` is subtracted to record only this session's own
 * increment. A cost that isn't a finite figure, or a resume's below its first run's, is recorded as not reported, so
 * the day's spend counts its role at its ceiling rather than at a figure the record can't vouch for (SMD-4087 cut 3c-1
 * review pass 4). The entry takes the place of the one `startSession` wrote for it.
 */
function recordSession(dir: string, role: "worker" | "review", out: SessionOutcome, priorCostUsd: number | null): Ending {
  const raw = typeof out.result?.totalCostUsd === "number" && Number.isFinite(out.result.totalCostUsd) ? out.result.totalCostUsd : null;
  const costUsd = raw === null ? null : priorCostUsd === null ? raw : Number.isFinite(priorCostUsd) && raw >= priorCostUsd ? raw - priorCostUsd : null;
  const turns = typeof out.result?.numTurns === "number" ? out.result.numTurns : null;
  const ending = sessionEnding(out);
  // A result that is not a plain success is recorded by its kind, so the hand-back comment and the PR body, which
  // name any ending but "result", name this one too.
  const ended = ending.kind === "finished" || ending.kind === "no-result" ? out.ended : ending.kind;
  updateRecord(dir, (r) => {
    const entry: SessionCost = { role, turns, costUsd, ended };
    if (out.refused.length) entry.refusedEdits = out.refused.length;
    entry.claudeCode = claudeCodeOf(out.init);
    // Anthropic not answering before any tool call: a round's session so ended doesn't count it (record.ts
    // `roundWorkerBegan`; SMD-5327 PR 2c-1 review pass 1).
    if (ending.kind === "api-error" && ending.unanswered && out.calls.length === 0) entry.unansweredBeforeCall = true;
    let started = r.sessions.length - 1;
    while (started >= 0 && !(r.sessions[started].role === role && r.sessions[started].ended === SESSION_UNENDED)) started--;
    if (started >= 0) r.sessions[started] = entry;
    else r.sessions.push(entry);
  });
  return ending;
}

/** Take out a staged copy a failed step left; one that can't be taken out is left for copyBundleIn's next copy. */
function discard(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Left in place: copyBundleIn takes it out before its next copy.
  }
}

/**
 * Copy the session's bundle into the run's directory once (copyBundleIn), verify that copy, import its one ref into the
 * bare repository, and keep it beside the record (docs step 6/10) only once imported, so what is kept is what was
 * imported. Returns the first failure, or ok.
 */
function verifyImportKeep(dir: string, bundlePath: string, bareRepo: string, branch: string, git: GitRun): { ok: boolean; problem: string | null } {
  const kept = bundleFile(dir);
  const staged = `${kept}.incoming`;
  const copied = copyBundleIn(bundlePath, staged);
  if (!copied.ok) return copied;
  const v = verifyBundle({ bundlePath: staged, bareRepo, branch, git });
  const imp = v.ok ? importBundle({ bundlePath: staged, bareRepo, branch, git }) : v;
  if (!imp.ok) {
    discard(staged);
    return imp;
  }
  try {
    renameSync(staged, kept);
  } catch (e) {
    discard(staged);
    return { ok: false, problem: `the bundle couldn't be kept: ${trunc((e as Error)?.message ?? String(e))}` };
  }
  return { ok: true, problem: null };
}

/** Where a resume's bundle is imported: the branch itself is never written by the resume. */
const RESUME_REF = "refs/runner/resume";

/**
 * Whether the resume's commit can be taken, its commit, its staged bundle and its net diff over the base; else why not,
 * and how the resume ended (`kind`): it took the way out (wrote no bundle), made no new commit, or its changes weren't
 * taken. A takeable commit is taken only once the second review has read it (keepResumeBundle).
 */
type ResumeTake = { takeable: true; head: string; staged: string; diff: string } | { takeable: false; why: string; kind: Exclude<ResumeKind, "none" | "taken"> };

/**
 * Read the resumed worker's bundle, or say why its commit can't be taken. Its bundle is copied into the run's directory
 * once (copyBundleIn), and that copy is verified as the first bundle's was, then imported with fsck into a staging ref
 * (RESUME_REF), never the branch. Its commit can be taken only when it is new, builds on the reviewed one, and its
 * branch stays within the runner's bounds with its diff under the size cap (size.ts, SMD-4635): the copy
 * is then left staged, for keepResumeBundle to rename over the first run's kept bundle once the second review has read
 * it, or for the run to discard; otherwise the copy is taken out here. Nothing here writes the branch: the run sets it
 * to whichever commit it gates. The staging ref is dropped on every path.
 */
function takeResume(o: { dir: string; bundlePath: string; bareRepo: string; branch: string; base: string; head: string; sizeCapBytes: number; git: GitRun }): ResumeTake {
  const { dir, bundlePath, bareRepo, branch, base, head, sizeCapBytes, git } = o;
  const unusable = (why: string): ResumeTake => ({ takeable: false, why: `the resume's bundle was unusable (${trunc(why)})`, kind: "not-taken" });
  // A resumed worker that wrote no bundle took the way out: said so, not as a bad bundle. The run keeps the reviewed
  // commit and lists the findings open, and a publish shows the worker's reason beside them (the maintainer's
  // decision for cut 3b-2b, 2026-11-30: publish when there is a reviewed commit).
  try {
    lstatSync(bundlePath);
  } catch {
    return { takeable: false, why: "the resumed worker wrote no bundle (it took the way out)", kind: "way-out" };
  }
  const staged = `${bundleFile(dir)}.resume`;
  const copied = copyBundleIn(bundlePath, staged);
  if (!copied.ok) return unusable(copied.problem ?? "");
  let takeable = false;
  const drop = () => git(["-C", bareRepo, "update-ref", "-d", "--no-deref", RESUME_REF]);
  try {
    const v = verifyBundle({ bundlePath: staged, bareRepo, branch, git });
    if (!v.ok) return unusable(v.problem ?? "");
    drop();
    const fetched = git(["-C", bareRepo, "-c", "fetch.fsckObjects=true", "fetch", "--no-tags", staged, `+${refOf(branch)}:${RESUME_REF}`]);
    if (fetched.code !== 0) return unusable(`git fetch from the bundle failed: ${fetched.stderr}`);
    const resumed = commitAt(git, bareRepo, RESUME_REF);
    if (resumed === null) return unusable("its ref doesn't resolve to a commit");
    if (resumed === head) return { takeable: false, why: "the resumed worker made no new commit", kind: "no-commit" };
    if (git(["-C", bareRepo, "merge-base", "--is-ancestor", head, resumed]).code !== 0) return unusable("its commit doesn't build on the reviewed one");
    // A refusal said as what it is, not as an unusable bundle (the bundle verified and imported), and not cut short:
    // the problem's own length is bounded (size.ts: at most five paths, each shown printable). A read that failed is
    // the runner's, not a bound the branch is over.
    const notTaken = (r: SizeRefusal): ResumeTake => ({
      takeable: false,
      why: r.bound === "unread" ? `the resume's branch couldn't be read (${r.problem})` : `the resume's branch is over the runner's bounds (${BOUND_WORDS[r.bound]}: ${r.problem})`,
      kind: "not-taken",
    });
    // Before anything of it is read whole, as the first run's: a resume over the bounds is not takeable, so neither the
    // review's second read nor the gate reads it.
    const big = sizeProblem(git, bareRepo, base, resumed);
    if (big) return notTaken(big);
    const diff = boundedDiff(git, bareRepo, base, resumed, sizeCapBytes);
    if (!diff.ok) return notTaken(diff);
    takeable = true;
    return { takeable: true, head: resumed, staged, diff: diff.text };
  } finally {
    drop();
    if (!takeable) discard(staged);
  }
}

/**
 * Keep a taken resume's staged bundle: rename it over the first run's kept bundle, so what is kept is what the run
 * gates. Called only once the second review has read the resume's changes. On a failure the staged copy is discarded,
 * and the first run's bundle stays kept beside the reviewed commit.
 */
function keepResumeBundle(dir: string, staged: string): { ok: boolean; problem: string | null } {
  try {
    renameSync(staged, bundleFile(dir));
    return { ok: true, problem: null };
  } catch (e) {
    discard(staged);
    return { ok: false, problem: trunc(`${(e as Error)?.message ?? e}`) };
  }
}

/** Write the diff beside the record, owner-only and never through a link. */
function writeDiff(dir: string, text: string): void {
  writeNoFollow(diffFile(dir), text);
}

/**
 * A clean checkout of the base commit for the review session: a clone of the bare repository's `main` alone, as the
 * worker's is (clone.ts CLONE_MAIN), detached at the base. It never commits, so it needs no branch or identity (unlike
 * the worker's clone). It writes nothing but through git.
 */
export function prepareReviewCheckout(git: GitRun, bareRepo: string, base: string, dest: string): { ok: boolean; problem: string | null } {
  const clone = git([...CLONE_MAIN, bareRepo, dest]);
  if (clone.code !== 0) return { ok: false, problem: `git clone failed: ${trunc(clone.stderr)}` };
  const sw = git(["-C", dest, "switch", "--quiet", "--detach", base]);
  if (sw.code !== 0) return { ok: false, problem: `switch --detach to the base failed: ${trunc(sw.stderr)}` };
  return { ok: true, problem: null };
}

/**
 * One whole local run (cut 2b): prepare, work, review (verify/import, diff, review session, the one resume and the
 * review's second read of it) and gate, on the record. A session, git or bundle failure is recorded as an outcome and
 * the clone and review checkout cleaned up, never thrown; only a catastrophic I/O error (the record itself unwritable)
 * propagates, leaving a run that step 0's reconcile recovers (cut 3). Returns how it ended.
 *
 * With `input.round`, a rework round (SMD-5327 PR 2c-1; docs/agent-runner.md, "Responding to review"): its own record,
 * `round` in its first write, then its entry in the published run's record (round-run.ts `roundStart`, which throws
 * before any write where the published run's record isn't the one the round was taken on); the ticket and the feedback
 * held to their briefs before anything is fetched; the base made from the PR's head and `main` as GitHub has them
 * (round-run.ts `roundBase`); the clone at the `main` the round merged for the install, then at the base, and the
 * review's checkout at the base; the round's brief; the worker's commits imported over the base, which the bare branch
 * keeps so a rewritten history is refused, a head with the base's tree a no-op (`roundNoOp`, read again after a taken
 * resume); the review answering each item, whose open ones and new problems resume the worker once; the gate over the
 * base with `main` as `ciBase`; then step 7 (SMD-5327 PR 2c-2): `main` read again (round-run.ts `mainAtStep7`) before
 * the suites and after them, which ends the round where it couldn't be read or was force-pushed off the round's, and
 * where it changed a workflow is merged into the gated head (`step7Merge`), that merge gated, the suites run on it and
 * `main` read again, at most STEP7_MERGES times; a `main` off the one step 7 merged starts step 7 again from the gated
 * head (review pass 1).
 * Every end writes the entry's end, then the record's outcome. One that passes returns `round.pushable`, its entry
 * open, for its push (round-push.ts `roundPush`). It writes no label, comment or stamp (SMD-5328). The caller (PR 2d)
 * calls that push in the same tick, under the same hold of the runner's lock: a pushable round left unpushed when the
 * lock is released reads to the next tick's step 0 as a round that died at its gate, settled a work failure and
 * counted, its work lost (reconcile.ts `settleRound`; SMD-5327 PR 2c-1 review pass 3).
 */
export async function run(input: RunInput): Promise<RunResult> {
  const { state, ticket, bareRepo, bot, sizeCapBytes, limits, deps } = input;
  const { git } = deps;
  const ri = input.round;
  if (ri !== undefined && deps.round === undefined) throw new Error("a rework round needs its GitHub reads (RunDeps.round)");
  // A round reads its published run's record before anything is written (round-run.ts `roundStart`).
  const begun = ri === undefined ? null : roundStart(state, ticket.identifier, ri);
  // A round's base is made later, from the PR's head; until then its record names the head it starts from.
  let base = ri === undefined ? input.base : ri.startHead;
  const branch = ri === undefined ? branchFor(ticket.identifier, ticket.title) : ri.branch;
  const runName = runId(deps.now());
  // The ceilings its sessions get, kept so the day's count and a report read the run by its own limits (SMD-4963).
  // And what it runs on, so runs on another install or Claude Code can be told apart (SMD-5250).
  startRecord(state, { run: runName, ticket: ticket.identifier, base, branch, ceilings: { workerUsd: limits.workerBudgetUsd, reviewUsd: limits.reviewBudgetUsd }, ...(input.runner ? { runner: input.runner } : {}), ...(begun ? { round: begun.round } : {}) });
  const dir = runDir(state, runName);
  // The claim the run works under, so a later step (a retried publish, step 0's reconcile) finds it from the record. A
  // round's record keeps none: the published run's holds it (record.ts `RoundOf`).
  if (input.claimId !== null && begun === null) updateRecord(dir, (r) => { r.claimId = input.claimId; });
  // The round's entry in the published run's record, once its own record says what it is (record.ts `ReworkRound`):
  // its read time, and where its window ended (agent-rework's add), where the next round's window starts (SMD-5327 PR 2d).
  if (begun !== null && ri !== undefined) addRoundEntry(begun.publishedDir, { n: begun.n, run: runName, readAt: ri.readAt, windowEnd: ri.windowEnd, sessionStarted: false, pushedHead: null });
  // The worker's report, once its session finished, for a round's result (`RoundResult.workerReport`).
  let roundReport: string | null = null;

  /** Set the terminal state, delete the clone, the review checkout and the suites' two checkouts (removeWorkTrees: one it can't is left and said in a note), and return. endedAt is set only with an outcome: a gate pass leaves the run open for publishing. */
  const finish = (step: Step, outcome: Outcome | null, note: string, gatePassed: boolean): RunResult => {
    const record = updateRecord(dir, (r) => {
      r.step = step;
      r.outcome = outcome;
      const at = deps.now().toISOString();
      if (outcome !== null) r.endedAt = at;
      // The run's own work ends here whatever follows (a publish, and its PR's end days on): a report's time (SMD-4091).
      r.workEndedAt = at;
      if (note) r.notes.push(note);
    });
    // A tree left behind (a directory the agent or the install locked) is said, not thrown: the run's outcome stands.
    const left = removeWorkTrees(dir);
    return { outcome, gatePassed, record: left === null ? record : updateRecord(dir, (r) => { r.notes.push(left); }), dir, publishable: null };
  };
  /**
   * End the run with an outcome: a first run's `finish`; a round's ends its entry in the published run's record first,
   * in the runner's words and with the outcome, then its own record, as step 0 ends a round that died (reconcile.ts
   * `settleRound`), so a round stopped between the two leaves its entry ended and its record for step 0 to settle, by
   * the outcome the entry names (`ReworkRound.outcome`; SMD-5327 PR 2c-1 review pass 2). `unstarted` clears the
   * entry's `sessionStarted`, for a worker session Anthropic left unanswered before its first tool call: such a round
   * counts neither toward the PR's cap nor, by its session's entry, against the day's runs (record.ts
   * `roundWorkerBegan`; review pass 1). `step7End` marks the entry of a round step 7 ended because `main` couldn't be
   * read, was force-pushed off the `main` the round merged, kept changing its workflows past STEP7_MERGES merges, or
   * kept moving past STEP7_READS reads, which counts toward no cap, as an `again` round doesn't (`ReworkRound.step7End`;
   * the maintainer's calls, 2026-12-23 and 2026-12-28, and the defaults of review pass 4 and PR 2c-2's review pass 2).
   */
  const end = (step: Step, outcome: Outcome, note: string, opts: { unstarted?: boolean; step7End?: boolean } = {}): RunResult => {
    if (begun === null) return finish(step, outcome, note, false);
    endRoundEntry(begun.publishedDir, begun.n, runName, deps.now().toISOString(), note, { outcome, ...opts });
    return { ...finish(step, outcome, note, false), round: { n: begun.n, pushable: null, workerReport: roundReport } };
  };

  // The ticket must be briefable: a malformed id or a character that doesn't show is a work failure before any session (brief.ts).
  const tp = ticketProblem(ticket);
  if (tp) return end("prepare", "work-failure", `the ticket can't be briefed: ${tp}`);
  // A round's feedback, likewise, before anything is fetched: the rework rule refuses such a ticket at selection, so
  // this guards the brief (brief.ts `feedbackProblem`).
  const fp = ri === undefined ? null : feedbackProblem(ri.items);
  if (fp) return end("prepare", "work-failure", `the feedback can't be briefed: ${fp}`);

  // Step 4 — prepare: clone the bare repository at the base on the run's branch, as the bot, then install the base's
  // packages in each directory CI installs, while the clone is still the base (SMD-4973). Both within the prepare
  // phase's time; a failure of either is the environment's, before any session.
  updateRecord(dir, (r) => { r.step = "prepare"; });
  // A round's base (round-run.ts `roundBase`): the PR's head as GitHub has it, the runner's last push, with `main` as
  // GitHub has it merged in, the bare branch at it; `main` is the gate's `ciBase`. Before the clone, as any end of it
  // is before any session.
  let roundMain = "";
  if (begun !== null && deps.round !== undefined && ri !== undefined) {
    const made = await roundBase({ dir, bareRepo, branch, startHead: ri.startHead, ticket: ticket.identifier, n: begun.n, bot, git, deps: deps.round });
    if ("outcome" in made) return end("prepare", made.outcome, made.note);
    base = made.base;
    roundMain = made.main;
    updateRecord(dir, (r) => { r.notes.push(made.merged ? `the round's base is ${made.base}, main ${made.main} merged into the PR's head ${ri.startHead}` : `the round's base is the PR's head ${made.base}, which holds main ${made.main}`); });
  }
  const prepareDeadline = deps.now().getTime() + limits.prepareMs;
  const clone = clonePath(dir);
  // A round's clone is made at the `main` the round merged, by its id, its branch fetched, so the install below reads
  // that `main`'s tree alone, never a file on the branch, nor the bare repository's `main`, which can lag GitHub's
  // (clone.ts `prepareRoundClone`; SMD-5327 PR 2c-1 review pass 3); it takes the round's base after.
  const cr = begun === null ? prepareClone({ bareRepo, base, branch, dest: clone, bot, git }) : prepareRoundClone({ bareRepo, branch, dest: clone, git, main: roundMain });
  if (!cr.ok) return end("prepare", "env-failure", `prepare failed: ${cr.problem}`);
  const pk = await preparePackages(clone, prepareDeadline, deps.now, deps.install);
  updateRecord(dir, (r) => { r.packages = { ok: pk.ok, installed: pk.installed, failed: pk.ok ? null : pk.failed }; });
  if (!pk.ok) return end("prepare", "env-failure", `prepare failed: ${pk.problem}`);
  const installed = pk.installed;
  if (begun !== null) {
    const taken = takeRoundBase({ clone, branch, base, bot, git });
    if (!taken.ok) return end("prepare", "env-failure", `prepare failed: ${taken.problem}`);
    // The review's checkout at the round's base, while the bare branch is there, so it holds none of the worker's commits.
    const rrc = prepareRoundReviewCheckout(git, bareRepo, branch, base, reviewCheckout(dir));
    if (!rrc.ok) return end("prepare", "env-failure", `the review checkout failed: ${rrc.problem}`);
  }

  // Step 5 — work: the worker session in the clone, with the brief. Its bundle goes to the worker's temp directory.
  updateRecord(dir, (r) => { r.step = "work"; });
  const bundlePath = join(deps.workerTmp, "branch.bundle");
  // The worker's checkpoint after each commit (SMD-5313): beside the done bundle, never in its place, so a way out
  // (no done bundle) still reads as one.
  const checkpointPath = join(deps.workerTmp, "checkpoint.bundle");
  const claimForBrief = ri !== undefined ? ri.claimId : input.claimId ?? "(none yet — a local run; the claim is cut 2c)";
  // The worker's limits, built once: its brief names them and its session is started with them (SMD-5313).
  const workerLimits = { timeMs: limits.workerMs, turns: limits.maxTurns, budgetUsd: limits.workerBudgetUsd };
  const briefInput = { ticket, clonePath: clone, branch, base, claimId: claimForBrief, bundlePath, installed, ...(input.neighbours ? { neighbours: input.neighbours } : {}), pacing: { limits: workerLimits, checkpointPath } };
  const workerBrief = begun !== null && ri !== undefined ? buildRoundBrief({ ...briefInput, round: { n: begun.n, pr: ri.pr, items: ri.items } }) : buildBrief(briefInput);
  // A round's entry says its worker session started before it starts (record.ts `ReworkRound.sessionStarted`): from
  // here the round counts toward the PR's cap.
  if (begun !== null) markRoundSessionStarted(begun.publishedDir, begun.n, runName);
  startSession(dir, "worker");
  const w = await deps.runWorker({ root: clone, prompt: workerBrief, maxBudgetUsd: workerLimits.budgetUsd, timeLimitMs: workerLimits.timeMs, maxTurns: workerLimits.turns });
  const wEnd = recordSession(dir, "worker", w, null);
  if (wEnd.kind === "finished") roundReport = w.report;
  // The API not answering before the worker made any tool call is the environment's: Anthropic did not answer before
  // the work started (docs, "On a failure"), so the label is kept for a later run. An API error that refused this
  // request (a 400, say) would be refused again each run, so it goes to a person. Once the worker has made a call, any
  // ending but a plain success is a work failure, a limit included: the clone may hold part of the work.
  if (wEnd.kind === "api-error" && wEnd.unanswered && w.calls.length === 0) return end("work", "env-failure", `the worker session ${wEnd.why} before its first tool call`, { unstarted: true });
  if (wEnd.kind === "api-error" && w.calls.length === 0) return end("work", "work-failure", `the worker session ${wEnd.why} before its first tool call: the API refused the request, which a later run would send again`);
  if (wEnd.kind === "api-error") return end("work", "work-failure", `the worker session ${wEnd.why} after ${w.calls.length} tool call(s)`);
  if (wEnd.kind !== "finished") return end("work", "work-failure", `the worker session ${wEnd.why}`);

  // Step 6 — review: verify and import the worker's bundle, take the diff, run the review, then, if there is room,
  // resume the worker once and the review to read what it changed.
  updateRecord(dir, (r) => { r.step = "review"; });
  // Keep git from launching background maintenance on the bare repo: an auto-gc or `git maintenance run --auto` after the
  // import's fetch would repack objects while the review checkout's clone reads them, failing it intermittently
  // (the bare repo is persistent and crosses the thresholds as runs accumulate). Clear any ref this
  // ticket's branch left from an earlier run too (the branch name is deterministic), so this run's bundle imports cleanly
  // rather than as a non-fast-forward of the stale branch; the earlier run's bundle is kept, so nothing is lost, and the
  // resume's import is a fast-forward.
  git(["-C", bareRepo, "config", "gc.auto", "0"]);
  git(["-C", bareRepo, "config", "maintenance.auto", "false"]);
  // --no-deref: a ref left as a symbolic ref to `main` (no session can write the bare repository; a crash or a bug could
  // leave one) would otherwise delete `main`, and the import write through to it. A round's branch stays at its base:
  // the import's refspec has no `+`, so a worker that rewrote the base's history is refused there.
  if (begun === null) git(["-C", bareRepo, "update-ref", "-d", "--no-deref", refOf(branch)]);
  const imported = verifyImportKeep(dir, bundlePath, bareRepo, branch, git);
  // A missing or bad bundle ends the run (a way-out worker writes none). The note carries only the runner's own words:
  // the worker's report is model text, which the record keeps in the session's stream, never in a note (record.ts).
  if (!imported.ok) return end("review", "work-failure", `the worker's bundle: ${imported.problem}`);
  // From here the run reads the commit the import left, by its id (resolveHead): the diff, the review, the gate and the
  // push all see the same objects, whatever the ref holds later.
  let head = resolveHead(git, bareRepo, branch);
  if (head === null) return end("review", "work-failure", `the imported branch ${refOf(branch)} doesn't resolve to a commit`);
  // A round whose worker changed nothing of its base's tree has nothing to push: a no-op, the worker's words kept for
  // the round's comment (`RoundResult.workerReport`). Read by the trees, never by the commits (SMD-5327 PR 2c-1 review
  // pass 2): an empty commit, or a commit and its revert, is a head past the base with no change, which the gate would
  // pass, its change-record check reading the net change against `main`, where the first run's fragment stands. Read
  // on the first session's head, and again on a taken resume's (review pass 4): a resume that undoes the work is a
  // no-op too, its words the round's report.
  const roundNoOp = (at: string, by: string): RunResult | null => {
    if (begun === null) return null;
    const treeOf = (commit: string): string | null => {
      const r = git(["-C", bareRepo, "rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{tree}`]);
      const id = r.stdout.trim();
      return r.code === 0 && COMMIT_ID.test(id) ? id : null;
    };
    const baseTree = treeOf(base);
    const atTree = treeOf(at);
    if (baseTree === null || atTree === null) return end("review", "work-failure", `${baseTree === null ? `the round's base ${base}` : `${by}'s head ${at}`}: its tree couldn't be read, so whether the worker changed anything can't be told`);
    if (baseTree === atTree) return end("review", "no-op", `${by} made no change to the round's base's tree (${at === base ? "no commit over it" : "its commits change nothing"})`);
    return null;
  };
  const firstNoOp = roundNoOp(head, "the worker");
  if (firstNoOp !== null) return firstNoOp;
  // Before any diff is taken, written or reviewed: a bundle is compressed, so its size says little about what its
  // branch expands to, and every later read (the diff, the review's brief, the gate) holds what it reads whole
  // (SMD-4635). The bound is recorded by its key, which the hand-back names in the runner's words; the note has the
  // problem in full.
  const big = sizeProblem(git, bareRepo, base, head);
  const diff1 = big === null ? boundedDiff(git, bareRepo, base, head, sizeCapBytes) : { ok: false as const, ...big };
  if (!diff1.ok) {
    const bound = diff1.bound;
    // A read that failed is the runner's, not a bound the branch is over: said as such, and no bound recorded.
    if (bound === "unread") return end("review", "work-failure", `the worker's branch couldn't be read: ${diff1.problem}`);
    updateRecord(dir, (r) => { r.bound = bound; });
    return end("review", "work-failure", `the worker's branch is over the runner's bounds (${BOUND_WORDS[bound]}): ${diff1.problem}`);
  }
  writeDiff(dir, diff1.text);

  const review = reviewCheckout(dir);
  // A round's checkout was made at its base in the prepare step (round-run.ts `prepareRoundReviewCheckout`).
  const rc = begun === null ? prepareReviewCheckout(git, bareRepo, base, review) : { ok: true, problem: null };
  if (!rc.ok) return end("review", "work-failure", `the review checkout failed: ${rc.problem}`);
  // The first read's answer code (SMD-5130), made now, after the worker ended: nothing in its diff can hold it, so no
  // line of the diff the review quotes can be read as a finding or as "no findings".
  const reviewCode = answerCode();
  const reviewBrief = ri !== undefined ? buildRoundReviewBrief({ ticket, diff: diff1.text, reviewCheckout: review, code: reviewCode, items: ri.items }) : buildReviewBrief({ ticket, diff: diff1.text, reviewCheckout: review, code: reviewCode });
  const reviewStarted = deps.now().getTime();
  startSession(dir, "review");
  const rev = await deps.runReview({ root: review, prompt: reviewBrief, maxBudgetUsd: limits.reviewBudgetUsd, timeLimitMs: limits.reviewMs, maxTurns: limits.maxTurns });
  const firstReadMs = deps.now().getTime() - reviewStarted;
  const revEnd = recordSession(dir, "review", rev, null);
  // Only a review that finished has findings. An error result's text is the API's or Claude Code's, not the review's
  // (SMD-4490): parsed, "Invalid API key" would be one finding, the worker resumed to address it.
  const reviewed = revEnd.kind === "finished";
  const reading: ReviewReading | null = reviewed && ri === undefined ? parseFindings(rev.report, reviewCode) : null;
  // A round's review answers each feedback item by the label R (SMD-5327 PR 2b): only a report with a line its code
  // starts (`reportHasCode`), one at least of them an answer with words to an item within the list (`formed`; PR 2c-1
  // review passes 1, 2 and 4: a `new:` line alone, whatever it says, is no answer), is read so. Its findings are the
  // items it answered open or left unanswered, and its new problems (`roundResumeFindings`); with no such report, every
  // item, unanswered, listed open, resuming nothing.
  const coded = ri !== undefined && reviewed && reportHasCode(rev.report, reviewCode);
  const roundParse = coded && ri !== undefined ? parseSecondReview(rev.report, ri.items.length, reviewCode, "R") : null;
  const inForm = roundParse !== null && roundParse.formed > 0;
  const roundRead = ri === undefined ? null : inForm && roundParse !== null ? roundParse : parseSecondReview("", ri.items.length, reviewCode, "R");
  const findings = ri !== undefined && roundRead !== null ? roundResumeFindings(roundRead, ri.items) : reading?.kind === "findings" ? reading.findings : [];
  // Whether the findings may resume the worker: a first run's always; a round's only from a report in its form.
  const mayResume = ri === undefined || inForm;
  // A report in neither form (SMD-5130) gives no findings and resumes nothing: its text is listed open on the PR for a
  // person, as the review's own words, since the run can't tell its findings from its prose.
  const unparsed = reading?.kind === "unparsed" || (ri !== undefined && reviewed && !inForm) ? rev.report.trim() : null;
  // Lines that started with the code beside findings or "no findings" (a round's: beside answers or new problems) but
  // were neither: listed open, resuming nothing.
  const unreadLines = reading !== null && reading.kind !== "unparsed" ? reading.unread : inForm && roundParse !== null ? roundParse.unread : [];
  // What the PR body says of a review it couldn't read, in the runner's own words (review pass 1): an empty report, or
  // one in neither form. The listed text alone can be withheld or cut from the body, so it can't be the only sign.
  const reviewUnread: ReviewUnread = unparsed === null ? null : unparsed === "" ? "empty" : "unparsed";
  if (ri !== undefined) {
    const open = `every feedback item is listed open, unanswered, and the worker is not resumed`;
    if (!reviewed) updateRecord(dir, (r) => { r.notes.push(`the review did not finish (the review session ${revEnd.why}); ${open}`); });
    else if (reviewUnread === "empty") updateRecord(dir, (r) => { r.notes.push(`review: its report was empty, so it is recorded unparsed: ${open}`); });
    else if (reviewUnread === "unparsed" && !coded) updateRecord(dir, (r) => { r.notes.push(`review: its report has no line starting with the read's code, so it is recorded unparsed: ${open}, and its text is listed open for a person`); });
    else if (reviewUnread === "unparsed") updateRecord(dir, (r) => { r.notes.push(`review: its report's lines starting with the read's code answer no item within the list, so it is recorded unparsed: ${open}, and its text is listed open for a person`); });
    else if (roundRead !== null) {
      const said = roundRead;
      updateRecord(dir, (r) => { r.notes.push(`review: ${said.addressed.filter(Boolean).length} of ${ri.items.length} feedback item(s) addressed, ${said.answered.filter((a, i) => a && !said.addressed[i]).length} open, ${said.answered.filter((a) => !a).length} unanswered, ${said.added.length} new problem(s)${said.stray.length ? `; ${said.stray.length} answer(s) past the last item kept apart, resuming nothing` : ""}`); });
    }
  } else if (!reviewed) updateRecord(dir, (r) => { r.notes.push(`the review did not finish (the review session ${revEnd.why}); no findings taken, the worker is not resumed`); });
  else if (reviewUnread === "empty") updateRecord(dir, (r) => { r.notes.push("review: its report was empty, so it is recorded unparsed: no findings taken, the worker is not resumed"); });
  else if (reviewUnread === "unparsed") updateRecord(dir, (r) => { r.notes.push(`review: its report has no line in the form its brief asks for (a finding or "no findings" after the read's code), so it is recorded unparsed: no findings taken, the worker is not resumed, and its text is listed open for a person`); });
  else if (reading?.kind === "findings" && reading.saidNone) updateRecord(dir, (r) => { r.notes.push(`review: its report says "no findings" beside ${findings.length} finding line(s); the findings are taken`); });
  if (unreadLines.length > 0) updateRecord(dir, (r) => { r.notes.push(`review: ${unreadLines.length} line(s) of its report start with the read's code but are neither ${ri !== undefined ? "an answer to an item nor a new problem" : `a finding nor "no findings"`}; they are listed open, and resume nothing`); });

  // The one resume (docs step 6): with findings, at least resumeMinUsd of the worker's budget left, and room for the
  // review's second read, resume the worker to address them. The review session, resumed, then reads the resume's own
  // changes against its findings (SMD-4573): only the findings it reads as addressed count as fixed for the gate and
  // are handed on as addressed; the rest, and any it finds new, are listed open, in the gate now and the PR body later.
  // A resume is not taken unless its second read finished and answered every finding; one that addressed none is
  // taken all the same (maintainer, 2026-11-30), its findings open with the read's answers.
  let workerReport = w.report;
  const checks = checksRan(w, clone, false);
  let resumeKind: ResumeKind = "none";
  let resumeReport: string | null = null;
  let addressed: boolean[] = findings.map(() => false);
  let answers: string[] = findings.map(() => "");
  let added: string[] = [];
  let secondUnread: string[] = [];
  const decision = resumeDecision(mayResume ? findings : [], num(w.result?.totalCostUsd), limits);
  const sessionId = w.init && typeof w.init.sessionId === "string" ? w.init.sessionId : null;
  const reviewSessionId = rev.init && typeof rev.init.sessionId === "string" ? rev.init.sessionId : null;
  const room = secondReviewRoom(num(rev.result?.totalCostUsd), firstReadMs, limits);
  const unread = reviewSessionId === null ? "the review session gave no id to resume it by" : room.ok ? null : room.why;
  if (decision.resume && sessionId !== null && reviewSessionId !== null && unread === null) {
    updateRecord(dir, (r) => { r.notes.push(`review: ${findings.length} finding(s); resuming the worker to address them ($${decision.budgetUsd.toFixed(2)} left)`); });
    const resumeLimits = { timeMs: limits.resumeMs, turns: limits.maxTurns, budgetUsd: decision.budgetUsd };
    const resumeBrief = buildResumeBrief({ findings, branch, bundlePath, limits: resumeLimits, checkpointPath });
    // Clear the first run's bundle so the resume must write a fresh one: a resume that writes none (e.g. it takes the
    // way out) is then said to have written none (takeResume), instead of the stale bundle being read as a resume that
    // made no new commit.
    rmSync(bundlePath, { force: true });
    startSession(dir, "worker");
    const r2 = await deps.runWorker({ root: clone, prompt: resumeBrief, maxBudgetUsd: resumeLimits.budgetUsd, timeLimitMs: resumeLimits.timeMs, maxTurns: resumeLimits.turns, resume: sessionId });
    const r2End = recordSession(dir, "worker", r2, num(w.result?.totalCostUsd));
    const take: ResumeTake = r2End.kind === "finished" ? takeResume({ dir, bundlePath, bareRepo, branch, base, head, sizeCapBytes, git }) : { takeable: false, why: `the resumed worker ${r2End.why}`, kind: "not-taken" };
    if (take.takeable) {
      // The second read (SMD-4573): the review session, resumed, reads the resume's own changes, the diff of its commit
      // over the reviewed one, against its findings. A resume that read doesn't finish, or that leaves a finding
      // without an answer (an empty report, the way out, answers the run can't read), is not taken: its staged bundle
      // is discarded, and the reviewed commit and its bundle stay.
      // Read up to the size cap, as every diff the run takes (size.ts boundedDiff, SMD-4635).
      const own = boundedDiff(git, bareRepo, head, take.head, sizeCapBytes);
      let refused: string | null = own.ok ? null : `the resume's changes couldn't be diffed for the review's second read (${own.problem})`;
      let second: ReturnType<typeof parseSecondReview> | null = null;
      if (refused === null) {
        updateRecord(dir, (r) => { r.notes.push(`the resume made ${take.head}; resuming the review to read its changes ($${room.budgetUsd.toFixed(2)} left)`); });
        // The answer code is made now, after the resumed worker ended: nothing it wrote can hold it.
        const code = answerCode();
        startSession(dir, "review");
        const rev2 = await deps.runReview({ root: review, prompt: buildSecondReviewBrief({ findings, diff: own.ok ? own.text : "", code }), maxBudgetUsd: room.budgetUsd, timeLimitMs: room.timeMs, maxTurns: limits.maxTurns, resume: reviewSessionId });
        const rev2End = recordSession(dir, "review", rev2, num(rev.result?.totalCostUsd));
        if (rev2End.kind !== "finished") refused = `the review's second read did not finish (the review session ${rev2End.why})`;
        else {
          second = parseSecondReview(rev2.report, findings.length, code);
          const answered = second.answered.filter(Boolean).length;
          if (answered < findings.length) refused = `the review's second read answered ${answered} of ${findings.length} finding(s), so it is taken as not having read the resume's changes`;
        }
      }
      if (refused === null) {
        const keep = keepResumeBundle(dir, take.staged);
        if (!keep.ok) refused = `the resume's bundle couldn't be kept beside the record (${keep.problem})`;
      } else {
        discard(take.staged);
      }
      if (refused === null && second !== null) {
        head = take.head;
        resumeKind = "taken";
        workerReport = r2.report || w.report;
        // The round's result gives one report, the gated work's (review pass 3).
        if (begun !== null) roundReport = workerReport;
        // The resume's checks ran on the commit published; one not taken ran on changes the PR doesn't hold.
        checks.push(...checksRan(r2, clone, true));
        ({ addressed, answers, added } = second);
        // A round's second read keeps its coded lines in neither form, listed open as the first read's are (SMD-5327
        // PR 2c-1 review pass 2); a first run's is taken on its answers alone, as before.
        if (ri !== undefined) secondUnread = second.unread;
        // Its net diff, taken within the bounds before the resume was takeable (takeResume).
        writeDiff(dir, take.diff);
        const taken = head;
        const read = `the review's second read: ${addressed.filter(Boolean).length} of ${findings.length} finding(s) addressed, ${added.length} new${secondUnread.length ? `, ${secondUnread.length} line(s) starting with its code in neither form, listed open` : ""}`;
        updateRecord(dir, (r) => { r.notes.push(`the resume was taken: ${taken}; ${read}`); });
      } else {
        const why = refused;
        resumeKind = "not-taken";
        updateRecord(dir, (r) => { r.notes.push(`${why}; keeping the pre-resume commit, findings listed open`); });
      }
    } else {
      // The reviewed commit stays, and the first run's report with it, since that is the commit gated. A resume that
      // took the way out or made no new commit keeps its words apart: they say why it left the findings.
      resumeKind = take.kind;
      if ((take.kind === "way-out" || take.kind === "no-commit") && r2.report.trim() !== "") resumeReport = r2.report;
      updateRecord(dir, (r) => { r.notes.push(`${take.why}; keeping the pre-resume commit, findings listed open`); });
    }
  } else if (decision.resume && sessionId === null) {
    updateRecord(dir, (r) => { r.notes.push(`review: ${findings.length} finding(s) listed open (the worker's session gave no id to resume it by)`); });
  } else if (decision.resume) {
    // No resume whose changes no review could read: the findings go to a person instead (SMD-4573).
    updateRecord(dir, (r) => { r.notes.push(`review: ${findings.length} finding(s) listed open, the worker not resumed: no second read could follow (${unread})`); });
  } else if (findings.length > 0 && mayResume) {
    updateRecord(dir, (r) => { r.notes.push(`review: ${findings.length} finding(s) listed open (no budget to resume: $${decision.leftover.toFixed(2)} left)`); });
  } else if (reading?.kind === "none") {
    updateRecord(dir, (r) => { r.notes.push("review: no findings"); });
  }
  // The review's own findings, each addressed only as its second read said, an open one with that read's answer
  // (`not a finding` included, so a person sees it); then the second read's new ones, open; and an unparsed report's
  // text, and any coded line in neither form, open, so a person reads what the review said (SMD-5130). The review's
  // words have this host's paths, its names and the user name replaced here, before the runner's own words frame them:
  // a name that is one of those words (`review`, `runner`) would garble the framing, so the PR body gives these the
  // paths alone (SMD-5247 review pass 4, SMD-5270).
  const bodyPaths = [...hostPathList([[dir, "<run>"]], realOrNull), ...deps.hostPaths];
  const theirs = (t: string): string => scrubNames(scrubHost(t, bodyPaths), deps.hostUser, deps.hostNames);
  const reviewFindings = [
    ...findings.map((summary, i) => ({ summary: !addressed[i] && answers[i] ? `${theirs(summary)} (the review's second read answered: ${theirs(answers[i])})` : theirs(summary), fixed: addressed[i] === true })),
    ...added.map((summary) => ({ summary: theirs(summary), fixed: false })),
    ...(unparsed !== null && unparsed !== "" ? [{ summary: `The review's report, which the runner couldn't read as findings (no line in the form its brief asks for):\n${theirs(unparsed)}`, fixed: false }] : []),
    ...unreadLines.map((line) => ({ summary: `A line of the review's report the runner couldn't read as a finding: ${theirs(line)}`, fixed: false })),
    ...secondUnread.map((line) => ({ summary: `A line of the review's second read the runner couldn't read as an answer: ${theirs(line)}`, fixed: false })),
  ];
  // The review and the worker's checks as counts, for a report of the run (SMD-4091): kept before the gate, so a run the
  // gate fails has them too. No text of a finding or a command: both are model text.
  const reviewCounts: ReviewCounts = {
    read: !reviewed ? "unfinished" : reviewUnread ?? (ri !== undefined ? (findings.length > 0 ? "findings" : "none") : reading?.kind === "findings" ? "findings" : "none"),
    findings: findings.length,
    addressed: addressed.filter(Boolean).length,
    added: added.length,
    open: reviewFindings.filter((f) => !f.fixed).length,
    resume: resumeKind,
  };
  const checkCounts = { ran: checks.length, passed: checks.filter((c) => c.ok === true).length, failed: checks.filter((c) => c.ok === false).length, unended: checks.filter((c) => c.ok === null).length };
  updateRecord(dir, (r) => { r.review = reviewCounts; r.checks = checkCounts; });
  // A taken resume's head read as the first session's was (review pass 4): one that undoes the work leaves nothing to push.
  if (resumeKind === "taken") {
    const resumedNoOp = roundNoOp(head, "the resumed worker");
    if (resumedNoOp !== null) return resumedNoOp;
  }
  // The branch in the bare repository, which the hand-back names, is the commit the gate reads: set here, once, as a
  // plain ref, never through a symbolic ref (no session can write the bare repository; a crash or a bug could leave one).
  const set = git(["-C", bareRepo, "update-ref", "--no-deref", refOf(branch), head]);
  // Nothing is gated or handed on from a branch the hand-back would name wrongly. Any failure once the worker session has
  // started is a work failure (docs, "On a failure"): an environment failure keeps the label, and a write that fails
  // every run would then take the ticket, and spend a run on it, at every tick.
  if (set.code !== 0) return end("review", "work-failure", `${refOf(branch)} couldn't be set to the commit to gate (${trunc(set.stderr)})`);

  // Step 7 — gate: on the imported commit, with the runner's own tools; nothing in it comes from the branch. The commit
  // is recorded before the gate reads it, so a record at step gate always names what was gated.
  const firstGated = head;
  updateRecord(dir, (r) => { r.step = "gate"; r.head = firstGated; });
  // The gate on a commit over a base: the run's own first, and again on the commits put on `main` (SMD-5306), or on a
  // round's step 7 merge of a newer `main` (`step7`, SMD-5327 PR 2c-2), which it is told of and reads against.
  const gateAt = (onBase: string, commit: string, step7?: { head: string; main: string }) => gate({
    bareRepo,
    base: onBase,
    branch: commit,
    bot,
    ticket: { identifier: ticket.identifier, verify: ticket.verify },
    workerReport,
    reviewFindings,
    sizeCapBytes,
    hostPaths: bodyPaths,
    hostNames: deps.hostNames,
    // A round's change record and CI-check set are read against the `main` it merged (SMD-5327 PR 2b, gate.ts `ciBase`),
    // or the one step 7 merged.
    ...(begun !== null ? { ciBase: step7?.main ?? roundMain } : {}),
    ...(step7 !== undefined ? { runnerMerge: { commit, head: step7.head, main: step7.main } } : {}),
    deps: { git, commitlint: deps.commitlint, scanSecrets: deps.scanSecrets },
  });
  const summaryOf = (g: ReturnType<typeof gate>): GateSummary => ({ pass: g.pass, failed: g.checks.filter((c) => !c.pass).map((c) => c.name), ciCheckFiles: g.ciCheckFiles });
  const result = gateAt(base, firstGated);
  const summary = summaryOf(result);
  // Where a host path or name was found, for the person the run goes to (SMD-5199, SMD-5270): the commit, and its
  // message or the file of the added line, with the path's placeholder or `<host>`, never the path or the name.
  const pathsFound = result.checks.find((c) => c.name === HOST_PATH_CHECK && !c.pass);
  updateRecord(dir, (r) => { r.gate = summary; if (pathsFound) r.notes.push(`the gate found this host's paths or names: ${pathsFound.detail}`); });
  if (!result.pass) return end("gate", "work-failure", `the gate failed: ${summary.failed.join(", ")}`);

  const recordSuites = (suites: SuitesOutcome): void => {
    updateRecord(dir, (r) => { r.suites = suites.kind === "ran" ? { kind: "ran", results: suites.results.map(({ suite, ok, ms, note }) => ({ suite, ok, ms, note })) } : suites; });
  };
  let gated = firstGated;
  let gatedBase = base;
  let passedChecks = result.checks.length;
  let suites: SuitesOutcome;
  // A round's `main` as the commit to push holds it last: the one it merged, or step 7's (SMD-5327 PR 2c-2).
  let atMain = roundMain;
  let step7: { commit: string; main: string } | null = null;
  if (begun !== null && deps.round !== undefined) {
    // Step 7 in a round (SMD-5327 PR 2c-2): `main` read again once the gate has passed, before any suites, and after
    // each run of them (round-run.ts `mainAtStep7`; the maintainer's call, 2026-12-28, review pass 1: "Read before and
    // after"), so a round whose `main` changed during the worker session runs no suites on a head it then replaces.
    // Where `main` changed a workflow, it is merged into the gated head (`step7Merge`) and that merge gated; where it
    // no longer holds the `main` step 7 merged but holds the round's, step 7 starts again from the gated head (review
    // pass 1, "Start again from the gated head"): merged so, or the gated head itself pushed, the bare branch and the
    // record's head and gate back at it. The suites run on the commit to push, installed at the `main` it holds last
    // (clone.ts `prepareRoundClone` reads the same `main`, so no networked install reads the branch's files), once for
    // each commit and `main` (a commit and `main` they ran on before are not run again), then `main` is read again,
    // until it leaves that commit as it is: so the commit pushed holds the workflows of the `main` last read, after its
    // suites (the maintainer's call, 2026-12-28, "loop, bounded"). A change past STEP7_MERGES merges ends the round, its
    // label kept, counted toward no cap; going back to the gated head counts no merge, and follows one, so the suites
    // run at most STEP7_MERGES + 1 times (report.ts RUN_MAX_MIN). `main` is read at most STEP7_READS times, the most
    // those ends allow, which RUN_MAX_MIN counts too (review pass 3); a read past them ends the round as one past the
    // merges does (review pass 2). Its commits are never put on `main` (`ontoMain`): its push is a fast-forward of the
    // PR's head.
    const ran = new Map<string, SuitesOutcome>();
    let merges = 0;
    let reads = 0;
    for (;;) {
      if (reads === STEP7_READS) return end("gate", "env-failure", `main on GitHub was read ${STEP7_READS} times at step 7 and kept moving: the round ends, its label kept, for a later round, counted toward no cap`, { step7End: true });
      reads++;
      const now7 = await mainAtStep7({ bareRepo, gated: firstGated, head: gated, roundMain, merged: atMain, git, deps: deps.round });
      if (now7.end !== null) return end("gate", now7.end.outcome, now7.end.note, { step7End: now7.end.step7End === true });
      const said = now7.note;
      updateRecord(dir, (r) => { r.notes.push(said); });
      if (now7.merge !== undefined) {
        if (merges === STEP7_MERGES) return end("gate", "env-failure", `main on GitHub changed its workflows again after step 7 merged main ${STEP7_MERGES} times: main kept changing its workflows, so the round ends, its label kept, for a later round, counted toward no cap`, { step7End: true });
        const newer = now7.merge;
        const m = await step7Merge({ dir, bareRepo, branch, head: firstGated, from: gated, main: newer, ticket: ticket.identifier, n: begun.n, bot, git, deps: deps.round, gateAt: (merge, onMain) => { const g = gateAt(base, merge, { head: firstGated, main: onMain }); return { summary: summaryOf(g), checks: g.checks.length }; } });
        if ("outcome" in m) return end("gate", m.outcome, m.note);
        merges++;
        updateRecord(dir, (r) => { r.notes.push(`step 7 merged main ${newer} into the gated head ${firstGated} as ${m.merge}, and the gate passed on it (${m.checks} checks)`); });
        gated = m.merge;
        atMain = newer;
        passedChecks = m.checks;
        step7 = { commit: m.merge, main: newer };
      } else if (now7.back === true && gated !== firstGated) {
        // Back to the gated head, which the first gate passed against the round's `main`: the bare branch moved only
        // from the merge it names, the record's head and gate the first gate's again.
        const ref = refOf(branch);
        const moved = git(["-C", bareRepo, "update-ref", "--no-deref", ref, firstGated, gated]);
        if (moved.code !== 0) return end("gate", "env-failure", `${ref} couldn't be moved back from step 7's merge ${gated.slice(0, 12)} to the gated head ${firstGated.slice(0, 12)}: ${trunc(moved.stderr)}`);
        const from = gated;
        updateRecord(dir, (r) => {
          r.head = firstGated;
          r.gate = summary;
          // The suites recorded ran on the merge: the gated head's are recorded below (review pass 2).
          delete r.suites;
          r.notes.push(`step 7 starts again from the gated head ${firstGated}, its merge ${from} no longer to push: the gated head is the head to push, on the round's main ${roundMain}`);
        });
        gated = firstGated;
        atMain = roundMain;
        passedChecks = result.checks.length;
        step7 = null;
      } else {
        const had = ran.get(`${gated} ${atMain}`);
        if (had !== undefined) {
          suites = had;
          break;
        }
      }
      const at = `${gated} ${atMain}`;
      suites = ran.get(at) ?? (await containerSuites(dir, atMain, gated, branch, input, deps));
      ran.set(at, suites);
      recordSuites(suites);
    }
  } else {
    // `main` as GitHub has it now (SMD-5306): where its workflow files differ from the gated commit's, GitHub would refuse
    // the push, so the commits are put on it and gated again, before the suites, which then run on what is published.
    // Anything short of that keeps the commit the gate passed, on the run's base.
    const moved = deps.mainNow ? await ontoMain({ dir, bareRepo, base, head: firstGated, branch, bot, git, mainNow: deps.mainNow, gateAt: (b, h) => { const g = gateAt(b, h); return { summary: summaryOf(g), checks: g.checks.length }; } }) : null;
    gated = moved?.head ?? firstGated;
    gatedBase = moved?.base ?? base;
    passedChecks = moved?.checks ?? result.checks.length;
    // The runner's own suites (SMD-4998): those the worker's sandbox can't run (a stub server on 127.0.0.1), in
    // containers with no network, on the gated commit. Their results go into the PR body; none of them stops the publish.
    suites = await containerSuites(dir, gatedBase, gated, branch, input, deps);
    recordSuites(suites);
  }

  // The gate passed. The run stops here: the commit is in the bare repository on the branch, and publishing it (→
  // "published") is the caller's (live.ts).
  const passed = finish("gate", null, `the gate passed (${passedChecks} checks) on ${gated}; the branch is in the bare repository.`, true);
  // The diff's stat for the PR body, taken with the runner's own git as every diff is (no external diff, no textconv,
  // renames read as a delete and an add, as the gate reads them). The commit is within the runner's bounds by now, so
  // its stat is too. A stat that can't be taken leaves the body without one, which is no reason to stop a publish.
  // A round's is the worker's change over its base, never step 7's merge, whose change is `main`'s (SMD-5327 PR 2c-2).
  const stat = git(["-C", bareRepo, "diff", "--stat=200", "--no-renames", "--no-ext-diff", "--no-textconv", gatedBase, step7 === null ? gated : firstGated]);
  const diffStat = stat.code === 0 ? stat.stdout : "";
  const publishable: Publishable = {
    head: gated,
    base: gatedBase,
    workerReport,
    resume: resumeKind,
    resumeReport,
    diffStat,
    openFindings: reviewFindings.filter((f) => !f.fixed).map((f) => f.summary),
    addressed: findings.filter((_, i) => addressed[i]).map(theirs),
    installed,
    checks: checks.slice(-CHECKS_CAP),
    checksOmitted: Math.max(0, checks.length - CHECKS_CAP),
    reviewUnread,
    suites,
  };
  // A round's result is for its push (round-push.ts `roundPush`), its entry left open: never a first run's publish.
  if (begun !== null && ri !== undefined && roundRead !== null) {
    // Each item the first read left open or unanswered is a finding, in item order, before the new problems
    // (`roundResumeFindings`): its finding's number is how many such items come before it. The second read's word on
    // that finding, where the resume was taken, is the item's last (review pass 1); `addressed` and `answers` are the
    // first read's defaults otherwise, false and "".
    let k = 0;
    const items = ri.items.map((_, i) => {
      const first = { addressed: roundRead.addressed[i] === true, answered: roundRead.answered[i] === true, answer: theirs(roundRead.answers[i] ?? "") };
      if (first.addressed) return { ...first, second: "" };
      const f = k++;
      return { ...first, addressed: addressed[f] === true, second: addressed[f] === true ? "" : theirs(answers[f] ?? "") };
    });
    // Answers past the last item are kept from a coded report read as unparsed too (review pass 2): they answer no item.
    const pushable: RoundPushable = { ...publishable, startHead: ri.startHead, ciBase: atMain, step7Merge: step7, items, stray: (roundParse ?? roundRead).stray.map(theirs) };
    return { ...passed, round: { n: begun.n, pushable, workerReport: roundReport } };
  }
  return { ...passed, publishable };
}
