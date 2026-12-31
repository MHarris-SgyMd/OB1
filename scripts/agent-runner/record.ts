/**
 * record.ts — a run's record (SMD-4087 cut 2b; docs/agent-runner.md, "Secrets and records", "A run, step by step").
 * Each run has a directory under the runner's state (`runs/<run>/`) holding the run's facts as JSON (`record.json`),
 * the bundle and the diff, and in a `record/` directory beside them the session artefacts (settings, guard logs,
 * streams, written there by session.ts; live-run.ts sessionPaths). A session's command line names its settings there,
 * which is how step 0 finds a dead run's leftover sessions (reconcile.ts strayProcesses). The agent never writes the
 * record: it sits outside the clone, and the record file is written owner-only, never through a link, whole or not at
 * all (writeRecord). SMD-4091's report reads these records; step 0's reconcile reads the outcome and the steps owed.
 *
 * This module is the record's shape and its I/O. It starts no session and runs no git; cut 2b's run orchestration
 * (2b-2) and the gate (gate.ts) fill the fields.
 */

import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readNoFollow } from "./session.ts";
import type { Bound } from "./size.ts";

/**
 * The steps a run passes through, in order. Cut 2b reaches `gate`; the claim, publish and end are cuts 2c and 3.
 *
 * The run's machine reads these lists (run-events.ts, run-machine.ts; SMD-5374): the steps a run writes, the
 * outcomes below, the kinds of owed step, and how a claim and a PR ended. What a value added here and not there
 * meets, each tried (review passes 4 and 5 of SMD-5374 PR 2): a kind of owed step, or an end, fails the typecheck. A
 * step compiles, and run-machine-check.ts fails until it is placed among the steps a run writes or the ones none
 * does. Placing it is not all: one a run writes needs the machine's events and states to take it as well, and one
 * put between `prepare` and `publish` can't be left among those none writes, since every record past it implies a
 * step to it. While a step is among those none writes, the fold refuses each record at it, and step 0 says so at
 * every tick. An outcome compiles and the machine takes it as it takes any; run-machine-check.ts fails until the
 * design page's tables are made again.
 */
export const STEPS = ["lock", "gates", "select", "claim", "prepare", "work", "review", "gate", "publish", "end"] as const;
export type Step = (typeof STEPS)[number];

/**
 * How a run ended, or null while it runs. A work failure hands the ticket to a person; an environment failure keeps the
 * label (docs, "On a failure"). `passed`: the run passed its gate, was not asked to publish, and was handed back for a
 * person to publish from its bundle (cut 3b-3a; before it, such a record kept no outcome and never read finished).
 */
export const OUTCOMES = ["published", "work-failure", "env-failure", "handed-over", "no-op", "passed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A step a run couldn't finish now (a release while stable is down, a `CLAIM_UNATTRIBUTED`, a retryable renew before publishing): step 0 retries it each tick (cut 3). */
export type OwedStep = {
  kind: "release" | "comment" | "label" | "move" | "capture" | "publish" | "branch";
  why: string;
  at: string;
  /** For a `move`: the state it goes to (cut 3b-2b). */
  to?: "In Progress" | "Backlog";
  /** For a `release`: the reason to release with, whole (cut 3b-2b). */
  reason?: string;
  /**
   * For a `release`: the rest of the hand-back stands even if the brain had already ended the claim (cut 3b-3b). Set
   * when the hand-back was decided from what ended it (a merged PR's, or a claim taken while its PR was open), so
   * board-sync's or another holder's end of the claim is no reason to leave the ticket alone.
   */
  stands?: true;
  /** For a `branch`: the run's branch on GitHub is deleted only while it is still at this commit, the PR's head when it closed (cut 3b-3b). */
  sha?: string;
  /** For a `comment`: which comment it is (cut 3b-3b). A comment without it is the hand-back's, or, on a record from before cut 3b-3b, a published run's PR link. For a `label`, `ci` when it is owed for a CI failure, which a pass on a later head drops (SMD-5327 PR 2a review pass 1). */
  about?: CommentAbout;
};

/**
 * The comments a published run owes (cut 3b-3b): its PR's link, its PR merged, closed without merging, the claim taken
 * while its PR was open, and CI's result on the head the runner pushed.
 */
export type CommentAbout = "pr-link" | "merged" | "closed" | "taken" | "ci";

/** The gate's verdict, as the record keeps it: whether it passed and which checks failed (gate.ts computes it). */
export type GateSummary = { pass: boolean; failed: string[]; ciCheckFiles: string[] };

/** A session's reported cost and turns, by role, as the run counts them (docs, "Limits"). */
export type SessionCost = {
  role: "worker" | "review";
  turns: number | null;
  costUsd: number | null;
  ended: string;
  /**
   * Edits Claude Code refused before its hooks ran that the session tolerated (session.ts refusedBeforeHooks, at most
   * MAX_REFUSED), for a reader of the record (SMD-5017). An entry with none, or written before this field, has no
   * count.
   */
  refusedEdits?: number;
  /**
   * The Claude Code version and the model the session's start event named (session.ts `InitSummary`), shown as text and
   * capped (CLAUDE_CODE_CAP), so runs on different versions can be told apart (SMD-5250). Null for a session that never
   * started (no start event). A session whose start event named another version or model than the pinned ones was
   * ended at once, and its entry keeps what it named. An entry written before, or one whose end the run never recorded
   * (`SESSION_UNENDED`: still running, or the session's call threw), has no such field.
   */
  claudeCode?: { version: string; model: string } | null;
  /**
   * Set when the API didn't answer before the session made its first tool call (run.ts `sessionEnding`'s `api-error`,
   * `unanswered`, and no call): Anthropic not answering, before any work. A rework round whose worker sessions all
   * ended so counts neither toward its PR's cap nor against the day's runs (`roundWorkerBegan`; SMD-5327 PR 2c-1
   * review pass 1). Absent otherwise, and on an entry written before.
   */
  unansweredBeforeCall?: true;
};

/** The longest a version or a model the record keeps from a session's start event is shown, in characters. */
export const CLAUDE_CODE_CAP = 80;

/**
 * A review as the record keeps it (SMD-4091): `read` is how the first report read (`unfinished`: the review session did
 * not finish, so no report was read; `empty` and `unparsed`: run.ts `ReviewUnread`), and `resume` what became of the
 * worker's resume (run.ts `ResumeKind`).
 */
export type ReviewCounts = {
  read: "findings" | "none" | "unparsed" | "empty" | "unfinished";
  findings: number;
  addressed: number;
  added: number;
  open: number;
  resume: "none" | "taken" | "way-out" | "no-commit" | "not-taken";
};

/**
 * The `ended` of a session the run started but whose end it never recorded: run.ts writes the session so, with no cost
 * or turns, before it starts, and puts the session's own entry in its place once it ends. A record that still holds
 * one is of a run that stopped during that session, whose spend the record can't vouch for (gates.ts `runSpend`,
 * SMD-4087 cut 3c-1 review pass 3).
 */
export const SESSION_UNENDED = "unknown";

/**
 * One rework round of a published run, as the published run's record keeps it (`RunRecord.rounds`, SMD-5327). Each
 * round number is read once, from the list's last entry for it (review pass 3):
 *   - `n`, the round's number, a whole number from 1 (any other makes the rounds unreadable: `readRounds`);
 *   - `run`, the round's own run id, whose record says the rest;
 *   - `readAt`, when the round read its feedback from the PR: a read time, which step 0 starts a killed round's wait
 *     from (reconcile.ts `settleRoundPush`), never the window's bound;
 *   - `windowEnd`, where the round's feedback window ended: agent-rework's add as the round was taken (precheck.ts
 *     `RoundLabels.reworkAt`, Linear's milliseconds, as an ISO time), written beside `readAt` (SMD-5327 PR 2d; "Decided
 *     by the maintainer, 2026-12-30 (PR 2d)", call 2). The next round's window starts there (rework-reads.ts
 *     `publishedRun`'s `lastReadAt`), so feedback made after the add and before the round read the PR is the next
 *     round's (SMD-5551). Absent on an entry written before PR 2d, whose `readAt` stands in. Only a round whose push
 *     landed (`pushed` `yes`) moves the window, so feedback made after it is the next round's: a round that pushed
 *     nothing acted on nothing it read, and that feedback stays the next round's (SMD-5327 PR 1 review pass 2). The
 *     latest such round's time decides; one that doesn't parse holds the ticket rather than fall back to an earlier
 *     round's (review pass 3);
 *   - `sessionStarted`, whether its worker session started. Such a round counts toward `limits.reworkRounds`, and so
 *     does one that wrote a head to push, which only a worker's commits make (`readRounds`; SMD-5327 PR 2a review
 *     pass 4). A round that ended before its session (a conflict at the merge, a service not answering) doesn't, nor
 *     one whose worker session Anthropic left unanswered before its first tool call, which ends it with this cleared
 *     (`roundWorkerBegan`; SMD-5327 PR 2c-1 review pass 1);
 *   - `pushedHead`, the head the round would push to the PR, written before the push, or null while it has none;
 *   - `pushed`, what came of that push: `yes`, GitHub took it; `no`, it didn't land (GitHub refused it, or it never ran,
 *     `main`'s branch moved since); `maybe`, it ran and threw or failed in a way that leaves it unknown, until a read of
 *     the PR settles it (step 0: landed when its head is the PR's head or among its commits). Absent while the round
 *     hasn't pushed; absent with a `pushedHead` and no `endedAt`, the round stopped between writing its head and its
 *     push's outcome, so the push may have run, read as a `maybe` (review pass 3). Only a `yes` makes `pushedHead` the
 *     head the runner last pushed: the latest counted round's, by `n`, whose push is `yes`, else the record's `head`; a
 *     later `maybe` leaves that unknown (`readRounds`);
 *   - `endedAt` and `ended`, when the round ended and how, in the runner's words; absent while it runs;
 *   - `again`, set by the caller when it ends the round short because step 8 answered `again` (precheck.ts
 *     `RoundPrecheckAnswer`: agent-rework added again while the round worked, no other act found), as it writes
 *     `endedAt` (round-push.ts `roundPush` writes it, SMD-5327 PR 2c-3a, called by PR 2d's `live-run --rework`). Such a
 *     round counts not toward `limits.reworkRounds` (`readRounds`), though its session started: the
 *     maintainer's new add asks for a round of its own (the maintainer's call, 2026-12-18, SMD-5327 PR 2b review pass
 *     3). It still counts against the day's runs and spend, which read the round's own record (gates.ts `dayUse`). It
 *     ends before its push, so it writes no head; one that did is counted all the same, so its push is read. The next
 *     round's number must be past every entry's, counted or not, so this entry is never read in place of another's:
 *     `readRounds` `lastN`, not the count of rounds counted (rework.ts `PublishedRun.rounds`), which an `again` round
 *     leaves behind. run.ts `run` numbers its round so (round-run.ts `roundStart`; SMD-5327 PR 2b review pass 4);
 *   - `step7End`, set by run.ts when step 7 ends the round because `main` couldn't be read (the maintainer's second
 *     call, 2026-12-23: "yes, it should be exempt"), or was force-pushed off the `main` the round merged (the runner's
 *     default, the maintainer's to overrule; SMD-5327 PR 2c-1 review pass 4) (round-run.ts `mainAtStep7`), or kept
 *     changing its workflows past the merges step 7 makes (round-run.ts STEP7_MERGES; the maintainer's call,
 *     2026-12-28, "loop, bounded", the bound the runner's default), or kept moving past the reads step 7 makes
 *     (round-run.ts STEP7_READS; the runner's default, SMD-5327 PR 2c-2 review pass 2), as it writes `endedAt`. A
 *     workflow `main` changed once is merged in since PR 2c-2, where 2c-1 ended the round so. From PR 2c-3a, a push
 *     GitHub refuses for a workflow ends so too, its head written and its push `no` (`maybe` where an earlier try may
 *     have landed, round-push.ts `unlessLanded`), and so does `main` read again just before the push answering
 *     anything but carried on (round-push.ts `roundPush`; the maintainer's call, 2026-12-28, "Re-read main, refusal
 *     kept", and the runner's default of 2026-12-29). Read
 *     as `again` is (the maintainer's call, 2026-12-23: "treat it like an `again` round: not counted toward the cap,
 *     still counted against the day's runs and spend"; SMD-5327 PR 2c-1 review pass 3): the round ends after its worker
 *     session, through no act of the work's, and a later tick takes the label again, so two such ends would otherwise
 *     spend the cap with nothing pushed;
 *   - `step8End`, set by round-push.ts `roundPush` when the round ends before its push because step 8's reads, or the
 *     claim's renewal, kept failing past their tries, or the claim's token couldn't be read (SMD-5327 PR 2c-3a; the
 *     maintainer's calls, 2026-12-29, "Uncounted" and "3 tries, 30 s then 90 s"), and at its push for an outage: a push
 *     not sent past its tries, one not seen landed by the read after its last try, one left `maybe` with where the
 *     branch is unread (item 12 of 2026-12-29), as it writes `endedAt`; and, from PR 2c-3b, before the renewal when the
 *     PR's feedback read again kept failing past its tries, answered incomplete, with a time it can't place or with no
 *     maintainer login, or found the feedback the round took edited or withdrawn since the label's add, or an item in
 *     its window the round didn't take ("Decided by the maintainer, 2026-12-29", items 3 and 5, and 2026-12-30). Read as
 *     `step7End` is: counted toward no cap, still counted against the day's runs and spend, save a head whose push isn't
 *     `no` (`readRounds`). Only `true` marks it;
 *   - `acted` and `closed`, set by `roundPush` as it ends the round handed over (SMD-5327 PR 2c-3a review pass 3):
 *     `acted`, someone acted on the ticket or its work (step 8's acts, the push's, a claim lost), absent on step 8's
 *     read limits alone, nobody's act; `closed`, step 8 found the ticket closed, deleted or archived, which is to be left
 *     as the person left it. Kept on the entry so a stop before the round's own record is written leaves them for step
 *     0 and SMD-5328 to read. Neither counts or exempts a round. Only `true` marks either;
 *   - `outcome`, the outcome run.ts or round-push.ts is about to write into the round's own record, written with
 *     `endedAt` (round-run.ts `endRoundEntry`): a round stopped between the two writes is settled by step 0 with it and
 *     the entry's words (reconcile.ts `settleRound`, read through `roundEndOutcome`; SMD-5327 PR 2c-1 review pass 2).
 *     Absent on an entry step 0 ended, and on one written before.
 */
export type ReworkRound = { n: number; run: string; readAt: string; windowEnd?: string; sessionStarted: boolean; pushedHead: string | null; pushed?: "yes" | "maybe" | "no"; endedAt?: string; ended?: string; again?: true; step7End?: true; step8End?: true; acted?: true; closed?: true; outcome?: Outcome };

/**
 * The outcomes a round's run can end with (run.ts `run`'s `end` before its push; round-push.ts `roundPush` at and after
 * it, `published` and `handed-over` among them: SMD-5327 PR 2c-3a), and so the ones its entry's `outcome` may name.
 */
export const ROUND_END_OUTCOMES: readonly Outcome[] = ["work-failure", "env-failure", "no-op", "published", "handed-over"];

/** The outcome a round's ended entry names (`ReworkRound.outcome`), read from disk: one of ROUND_END_OUTCOMES, else null (none written, or anything else). */
export const roundEndOutcome = (x: ReworkRound): Outcome | null => (typeof x.outcome === "string" && ROUND_END_OUTCOMES.includes(x.outcome) ? x.outcome : null);

/**
 * What a rework round's own record says it is (`RunRecord.round`, SMD-5327 PR 2a): its number; the published run whose
 * PR it works (`published`, that run's id), the PR and the claim, both that run's; the PR's head it started from
 * (`startHead`); and `main` as GitHub had it when the round read it, with the merge of it the runner made (`merged`), each
 * null until the round has read or made it (none made when `main` was already in the head). `step7`, absent until step 7
 * merges a newer `main` into the gated head (round-run.ts `step7Merge`, SMD-5327 PR 2c-2), lists each such merge in
 * turn: that `main`, written before the merge is made, and the merge, null until it is made and held to the runner's.
 * `taken`, the digest of the feedback the round was handed and its window's start and, from PR 2d, its end (round-run.ts
 * `roundTakenDigest`, written by `roundStart`; SMD-5327 PR 2c-3b review pass 1), to which round-push.ts `roundPush`
 * holds what it is handed; absent on a round's record written before.
 *
 * A round's record keeps its own `pr` and `claimId` null: the published run's record holds both. `classify` and
 * `isPublished` read a round first, and step 0's delete of a token left beside a settled record and its orphan sweep's
 * named claims skip one (`isRound`, review pass 6); but live-run.ts `heldAfterStepZero` and live.ts `recordOfClaim`
 * find a record by its claim alone, and would take a round naming the claim for its holder (review pass 4).
 */
export type RoundOf = { n: number; published: string; pr: number; claimId: string; startHead: string; main: string | null; merged: string | null; step7?: { main: string; merged: string | null }[]; taken?: string };

/**
 * Whether a record is a rework round's own (`round` an object): every reader asks this one question, so a `round` of
 * null, as the record's other unset fields are written, is no round (SMD-5327 PR 2a review pass 3).
 */
export const isRound = (r: Pick<RunRecord, "round">): boolean => typeof r.round === "object" && r.round !== null && !Array.isArray(r.round);

/**
 * Whether a rework round's worker session began, as its PR's cap (`ReworkRound.sessionStarted`, written by run.ts and
 * step 0's `settleRound` from this) and the day's runs (gates.ts `dayUse`) count it: a worker session's entry in its own
 * record (run.ts writes it just before starting the session), one the API left unanswered before its first tool call
 * not among them (`SessionCost.unansweredBeforeCall`): that round ended before its work, as one ending at a conflict at
 * the merge does (SMD-5327 PR 2c-1 review pass 1).
 */
export const roundWorkerBegan = (r: Pick<RunRecord, "sessions">): boolean => r.sessions.some((s) => s.role === "worker" && s.unansweredBeforeCall !== true);

/** What came of a round's push (`ReworkRound.pushed`); a head written with no outcome and no end is a round stopped between writing its head and its push's outcome (killed), whose push may have run: a `maybe` (SMD-5327 PR 1 review pass 3). */
export const roundPushOf = (x: ReworkRound): ReworkRound["pushed"] => x.pushed ?? (typeof x.pushedHead === "string" && x.pushedHead !== "" && x.endedAt === undefined ? "maybe" : undefined);

/**
 * A published run's rounds as every reader takes them (rework-reads.ts `publishedRun`, reconcile.ts, report.ts; SMD-5327
 * PR 2a), so the three can't read the head the runner last pushed apart:
 *   - each round number once, from the list's last entry for it, the one written last (PR 1 review pass 3). `endedAt`
 *     can't order them, since a round still running, or killed, has none;
 *   - `counted`, those whose worker session started, or that wrote a head to push (only a worker's commits make one),
 *     latest first: only they count toward the cap. A round that ended `again` with no head written is not among them
 *     (`ReworkRound.again`, the maintainer's call, 2026-12-18), nor one step 7 ended for `main` unread, for a `main`
 *     force-pushed off the round's, or for a `main` that kept changing its workflows or kept moving
 *     (`ReworkRound.step7End`, the maintainer's calls, 2026-12-23 and 2026-12-28, and the defaults of review pass 4 and
 *     SMD-5327 PR 2c-2's review pass 2), nor one step 8 ended (`ReworkRound.step8End`, the maintainer's call,
 *     2026-12-29). A head written makes a round counted, so its push is read, save where its push is `no` and its entry
 *     is marked `step7End` or `step8End`: GitHub refused the push for a workflow, or the push was never sent, or was
 *     sent and never landed, past its tries, so nothing landed and nothing is left to read (SMD-5327 PR 2c-3a; item 18
 *     of the maintainer's calls of 2026-12-28, "uncounted", and the maintainer's call of 2026-12-29, review pass 1,
 *     "Uncounted");
 *   - the latest counted round whose push ran decides the head the runner last pushed: a `yes`, its `pushedHead`; a
 *     `maybe` may have landed or not, so the head is unknown (`unsettled`, that round's number) until step 0 settles it
 *     from the PR; a `no`, or no push, leaves the head before it, back to the record's own `head`. `pushedHead` is ""
 *     when unknown or never written;
 *   - `lastLanded`, the latest counted round whose push landed, whose window's end (`windowEnd`, else its read time)
 *     the feedback's window moves to;
 *   - `lastN`, the highest number any entry holds, counted or not (0 when none): the next round's number is past it,
 *     never `counted.length` + 1, since an `again` round is an entry not counted (SMD-5327 PR 2b review pass 4;
 *     round-run.ts `roundStart` numbers by it).
 * An entry that isn't an object, or whose `n` isn't a whole number from 1 within `Number.MAX_SAFE_INTEGER` (past it,
 * `n + 1` is `n`), makes the record's rounds unreadable, never skipped (review pass 12): nothing of them is read, so the
 * head the runner last pushed is unknown (`pushedHead` "", none unsettled) and every reader holds or waits as for a
 * record naming no head (rework.ts `reworkFirstReasons`, `lastPushedHead` null).
 */
export function readRounds(r: Pick<RunRecord, "rounds" | "head">): { counted: ReworkRound[]; unsettled: number | null; pushedHead: string; lastLanded: ReworkRound | undefined; lastN: number } {
  const byN = new Map<number, ReworkRound>();
  for (const x of Array.isArray(r.rounds) ? r.rounds : []) {
    if (typeof x !== "object" || x === null || !(Number.isSafeInteger(x.n) && x.n >= 1)) return { counted: [], unsettled: null, pushedHead: "", lastLanded: undefined, lastN: 0 };
    byN.set(x.n, x);
  }
  // A head written means the worker ran, whatever `sessionStarted` says (a round killed before its entry said so, or not
  // yet settled by step 0): counted, so its push is read (review pass 4).
  const wroteHead = (x: ReworkRound): boolean => typeof x.pushedHead === "string" && x.pushedHead !== "";
  // A round that ended `again` asked for a round of its own and counts not toward the cap, unless it wrote a head, whose
  // push must be read (SMD-5327 PR 2b review pass 3); a step 7 end likewise (`step7End`, PR 2c-1 review passes 3, 4), and
  // a step 8 end (`step8End`, PR 2c-3a). A head whose push is `no` on an entry marked `step7End` or `step8End` was
  // refused for a workflow, never sent, or sent and never landed: nothing to read, and uncounted (item 18 of the
  // maintainer's calls of 2026-12-28; their call of 2026-12-29, PR 2c-3a review pass 1).
  const exempt = (x: ReworkRound): boolean => x.again === true || x.step7End === true || x.step8End === true;
  const refusedExempt = (x: ReworkRound): boolean => x.pushed === "no" && (x.step7End === true || x.step8End === true);
  const counted = [...byN.values()].filter((x) => (x.sessionStarted === true && !exempt(x)) || (wroteHead(x) && !refusedExempt(x))).sort((a, b) => b.n - a.n);
  const lastPush = counted.find((x) => roundPushOf(x) === "yes" || roundPushOf(x) === "maybe");
  const unsettled = lastPush !== undefined && roundPushOf(lastPush) === "maybe" ? lastPush.n : null;
  const pushedHead = lastPush !== undefined && roundPushOf(lastPush) === "yes" ? (typeof lastPush.pushedHead === "string" ? lastPush.pushedHead : "") : unsettled === null && typeof r.head === "string" ? r.head : "";
  return { counted, unsettled, pushedHead, lastLanded: counted.find((x) => roundPushOf(x) === "yes"), lastN: Math.max(0, ...byN.keys()) };
}

/** The commit the runner last pushed to a published run's PR (`readRounds`), or null while a round's push is unsettled or the record names none: CI is read, and said, on this head alone. */
export function lastPushedHead(r: Pick<RunRecord, "rounds" | "head">): string | null {
  const read = readRounds(r);
  return read.unsettled === null && read.pushedHead !== "" ? read.pushedHead : null;
}

/**
 * A run's facts, the whole of `record.json`. The runner writes it; the agent can't. Every field a later cut needs is
 * here from the start, so the shape doesn't change under a running record: unset fields are null or empty until their
 * step sets them.
 */
export type RunRecord = {
  /** The run's id, the directory name: an ISO time with ':' and '.' replaced, so it sorts and is a safe path. */
  run: string;
  /** The ticket worked, e.g. "SMD-1234". */
  ticket: string;
  /** The base commit the clone starts at (origin/main's head at the tick). */
  base: string;
  /** The branch the session commits on, `agent/smd-<n>-<slug>`. */
  branch: string;
  /**
   * The commit the gate read, by id: the imported branch's (run.ts `resolveHead`), or a taken resume's; null until the
   * run reaches the gate. It is what publishing pushes (publish.ts `commit`). A record written before cut 3b-2a has no
   * such field: read it as null.
   */
  head?: string | null;
  /** The claim the run works under (run.ts records the one it is given), or null for a run made without one. */
  claimId: string | null;
  /** The draft PR's number once published (cut 3), else null. */
  pr: number | null;
  /**
   * Whether the run's branch reached GitHub with no draft PR from it confirmed, when its publish stopped (cut 3b-2b):
   * `yes`, the push landed; `maybe`, the push threw or failed in a way a retry could mend, once the push had run. Such
   * a branch blocks the ticket's next run until a person deletes it (a PR opened from it publishes the work, and leaves
   * it there), as the hand-back comment says; the record keeps it for whoever reads the run. A record without the field
   * never pushed (a push that never started among them, `stop.unsent`), or published (its `pr` set).
   */
  pushed?: "yes" | "maybe";
  /**
   * Where a publish that didn't open its PR stopped (cut 3b-2b, publish.ts `PublishResult`): its step, whether no retry
   * mends it (`final`), whether someone acted (`acted`), whether its push landed, and whether it stopped before the push
   * ran (`unsent`, so nothing reached GitHub; absent in a record from before it was kept). An owed comment is rebuilt
   * from it in the runner's own words (live.ts `stopWords`); `lost` when the runner's token for its claim was gone, so
   * it couldn't renew or release it (cut 3b-3c review pass 2); `workflow` when GitHub refused the push for a workflow
   * file the App may not write, which `main` changed since the run's base (SMD-5306). A record without the field never
   * stopped a publish.
   */
  stop?: { step: string; final: boolean; acted: boolean; pushed: boolean; unsent?: boolean; lost?: true; workflow?: true };
  /**
   * What became of the run's commits once `main` as GitHub had it after the gate held other workflow files than the gated
   * commit (SMD-5306, run.ts `ontoMain`). `onto` is that `main`, and `from` the commit the gate passed on the run's base.
   * The outcome is one of four:
   *   - `rebased`: the commits were put on `onto` and gated again, so `head` is the new commit, and the record's `head`
   *     and `gate` are its;
   *   - `conflict`: a commit conflicted, `at` naming it;
   *   - `gate-failed`: the new commit (`head`) failed the gate, `failed` naming the checks;
   *   - `failed`: git failed.
   * In the last three the branch stays at `from`, whose push GitHub refuses. A record without the field had no such
   * difference, or its run never read `main` (a run not asked to publish, or a `main` that couldn't be read, which a
   * note says).
   */
  rebase?: { onto: string; from: string; outcome: "rebased" | "conflict" | "gate-failed" | "failed"; head?: string; at?: string; failed?: string[] };
  /** The worker session's process group, for the signal handling and reconcile (step 0). Nothing writes it yet: step 0's reconcile finds a dead run's processes by its run directory instead (reconcile.ts `strayProcesses`). */
  pgid: number | null;
  /**
   * Set by step 0's reconcile (cut 3b-3a) when it found the run dead, its record still open: the step it had reached,
   * and when it was found. Its hand-back comment, retried if owed, is said from it. A record without the field was
   * never found dead.
   */
  died?: { step: Step; at: string };
  /**
   * What step 0's reconcile's guarded hand-back came to when the ticket allowed only part of it, or none (cut 3b-3a):
   * moved to Backlog alone (it was no longer labelled `agent-ready`), relabelled alone (it was no longer In Progress),
   * or left as a person left it. A retried comment says it (live.ts Relabelled). A record without the field had its
   * hand-back land whole, or still owes it.
   */
  handed?: "moved" | "labelled" | "left";
  /**
   * How a published run's PR ended for the runner, as step 0's reconcile read it (cut 3b-3b): merged, closed without
   * merging, handed to a person (`to`: who asked for changes, or whom the ticket was assigned or delegated to), or its
   * claim taken while the PR was open; `why`, in the runner's words, for a hand-over and a take-over. Its comment is said from it. A record without
   * the field had no PR, or its PR is still open.
   */
  prEnd?: { state: "merged" | "closed" | "handed" | "taken"; at: string; to?: string; why?: string };
  /** What became of a published run's branch on GitHub once its PR closed (cut 3b-3b): deleted (or already gone), or left because it had moved since. A record without the field hasn't settled it. */
  branchEnd?: "deleted" | "left";
  /** CI's result on the head the runner pushed, once it finished and was said on the ticket (cut 3b-3b): the head, and the names of its runs that didn't pass. Said once per head: a rework round's head, once its push landed, replaces it. */
  ci?: { head: string; failed: string[] };
  /** The first run's `ci`, kept here when a round's CI is said over it (SMD-5327 PR 2a review pass 3): the report's first go stands on it. Absent while `ci` is still the first run's, or none was said. */
  firstCi?: { head: string; failed: string[] };
  /**
   * A published run's rework rounds, oldest first (SMD-5327; docs/agent-runner.md, "Responding to review"), each also a
   * run with a record of its own, which is pruned after 90 days where this one is kept while its PR is open. The rework
   * rule reads them (rework-reads.ts `publishedRun`). A record without the field has had no round.
   */
  rounds?: ReworkRound[];
  /** On a rework round's own record, what round it is (`RoundOf`, SMD-5327 PR 2a); absent on every other run's. */
  round?: RoundOf;
  /**
   * When a published run's claim's lease ends, as the brain last said at a renewal step 0's reconcile read (cut 3b-3b
   * review pass 1). Past it, the claim may have lapsed, and a renewal that doesn't say it revived the claim (its reply
   * lost) has the ticket's claims listed for one made or renewed meanwhile (CLAUDE.md step 4). A record without the
   * field reads its run's start plus a day (step 8's lease), a bound the real end is never before.
   */
  leaseEnd?: string;
  /** How a settled run's claim came to end (cut 3b-3b review pass 1): the runner released it, the brain had already ended it (board-sync, an operator, a take-over), the brain had no such claim (review pass 2), or its token was gone so it couldn't be released (`lost`, review pass 3). A published run's comment says which. On any record it also means no claim is held: a token left beside it is deleted, and classify never reads it as held (review pass 4). */
  claimEnd?: "released" | "ended" | "gone" | "lost";
  /**
   * A renewal of a run that stopped during its publish said its claim is no longer the runner's (taken over, revived
   * with another claim made meanwhile, its ticket closed), in the runner's words (cut 3b-3b review pass 3): said once,
   * so kept here; the claim is renewed no more. `closed` when it was lost to the ticket's closing, so an owed publish's
   * retry leaves the ticket as the person left it (cut 3b-3c review pass 1). A record without the field never had one
   * say so.
   */
  claimLost?: { at: string; why: string; closed?: true };
  /**
   * What a publish needs that the run had only in memory (cut 3b-3c), written with its step `publish`, before the first
   * try: the brief's title and description (the ticket's own text, which the check before a publish holds the ticket to),
   * where the move to In Progress left the ticket, the claim's piece and its day's lease. The PR body, built from the
   * worker's report, the review's findings, the resume and the diff's stat, is kept beside the record whole
   * (`prBodyFile`): it fences model text, which the record never holds. Step 0 retries an owed publish from these. A
   * record without the field never began a publish, or began one before this cut.
   */
  publishInput?: { title: string; description: string; leftIn: "In Progress" | "unknown"; piece: string | null; leaseSeconds: number };
  /**
   * How many of the publish's tries reached their push, the live run's own first (cut 3b-3c): step 0 counts each retry
   * before it is made, uncounts one that stopped before its push (0 when the live run's own did), and stops at its cap
   * (reconcile.ts PUBLISH_TRIES). A record without the field tried once, if at all.
   */
  publishTries?: number;
  /**
   * The move to In Progress a published run needs, when the move at the claim may not have landed
   * (`publishInput.leftIn`), was made or owed (cut 3b-3c review pass 3): once, so a move that lands isn't owed again.
   */
  publishMoved?: true;
  /**
   * The start of the publish's stall: its tries stopping before their push (the check before publishing, or its
   * renewal, unreadable), uncounted (cut 3b-3c review pass 4). Set at the first such stop, moved on by the part of each
   * gap between stops past PUBLISH_STALL_GAP_HOURS, and started again after a counted try the runner stopped during
   * (review pass 6). `publishStalledLast` is the latest such stop (review pass 5). Both are cleared by a try that
   * reaches its push and by a PR found or recorded. A stop that brings the span to PUBLISH_STALL_HOURS hands the run
   * back in its own tick (reconcile.ts), so a lasting fault doesn't hold the ticket for good, while time with no tick
   * (a weekend, the Mac asleep) counts no more than PUBLISH_STALL_GAP_HOURS a gap.
   */
  publishStalledSince?: string;
  publishStalledLast?: string;
  /** The step the run last reached. */
  step: Step;
  /** How it ended, or null while it runs. */
  outcome: Outcome | null;
  /** Steps still owed, retried by step 0 (cut 3). A record is finished only when this is empty and the outcome is set. */
  owed: OwedStep[];
  startedAt: string;
  endedAt: string | null;
  /**
   * When the run's own work was over (SMD-4091, run.ts `finish`): its sessions, its gate and its container suites done,
   * however it ended. `endedAt` is when the record got its outcome, which for a published run is when its PR ended,
   * days on, and for a run step 0 settled is that tick's time; a report reads a run's time from this. Null from the
   * record's start until then, so a record still null is at work or stopped before its work was over; a record without
   * the field was made before it was kept.
   */
  workEndedAt?: string | null;
  /**
   * The install of the base's packages before the worker started (SMD-4973, packages.ts): whether it finished, the
   * directories installed, in order, and the one it failed in (null when it finished, or failed before any install:
   * the workflow unread, or a directory refused). The hand-back comment says it. A record without the field never
   * reached the install, or was made before it was built.
   */
  packages?: { ok: boolean; installed: string[]; failed: string | null };
  /**
   * The suites the runner ran itself after the gate, in containers with no network (SMD-4998, suites.ts): each suite's
   * path, whether it passed (null: no exit), its time and the runner's note on an ending not an exit; or why the step
   * didn't run. The outputs' tails go to the PR body, not here. A record without the field never passed the gate, or was
   * made before it was built; or, in a rework round, its head moved at step 7 (a merge of a newer `main`, or back to the
   * gated head), which clears the suites run on the head before, until they run on the new one (SMD-5327 PR 2c-2 review
   * pass 2), or puts them back where the merge's gate fails and the head goes back (review pass 3).
   */
  suites?: { kind: "ran"; results: { suite: string; ok: boolean | null; ms: number; note: string | null }[] } | { kind: "not-run"; why: string };
  /** Each session's turns and cost. */
  sessions: SessionCost[];
  /**
   * The ceilings the run's sessions were given (SMD-4963): the worker's and the review's `--max-budget-usd`, over both
   * their sessions, as config.json's `limits` set them when it started. The day's count reads a role the record can't
   * vouch for at these (gates.ts `runSpend`), and a report reads the run against its own limits after they change. A
   * record written before has none: it ran under the defaults, which stand in (gates.ts `UNRECORDED_CEILINGS`).
   */
  ceilings?: { workerUsd: number; reviewUsd: number };
  /**
   * What the run ran on (SMD-5250): the commit of the runner's own install, read when the run started (null when it
   * couldn't be read, which live-run.ts says in its output), and the pinned Claude Code version the run was started
   * with. The install moves with each runner change merged, so a change in how runs fare can be put down to the
   * runner's code or to Claude Code. A record written before has none.
   */
  runner?: { commit: string | null; pinned: string };
  /**
   * What the review came to, as counts (SMD-4091, run.ts): how its first report read, its findings, those its second
   * read found a taken resume addressed, the problems that read found new, everything listed open on the PR (the
   * findings not addressed, the new ones, and a report or line the runner couldn't read), and what became of the
   * resume. Counts and the runner's own words alone: a finding's text is model text, which the record never holds. A
   * record without the field never reached its review's end, or was made before this was kept.
   */
  review?: ReviewCounts;
  /**
   * The checks the worker ran, as counts (SMD-4091, run.ts `checksRan`): each `bun` or `bunx` call of the worker's and
   * of a taken resume's, by how it ended (`unended`: no result, the session ended first). Every one, not only the
   * CHECKS_CAP the PR body lists. A record without the field never reached its review's end, or was made before this
   * was kept.
   */
  checks?: { ran: number; passed: number; failed: number; unended: number };
  /**
   * What GitHub said of the run's PR when step 0 settled it as merged or closed (reconcile.ts, SMD-4091 PR 2): the
   * facts report.ts reads from GitHub, kept once they can no longer change by the runner's hand, so the run's kept
   * report and a report made with GitHub unread still give them. `ci` is GitHub's word of CI's first go then
   * (`unread` when CI wasn't asked for, the record naming no commit GitHub knows by id), or null when the word then
   * was the record's own (`ci`, above) or GitHub didn't answer for CI. In that last case `again` is set, and step 0
   * makes the read again while it is due, for a day from the tick that found the PR ended (reconcile.ts
   * `reportReadDue`). `unread` is what GitHub answered but couldn't tell, in the runner's words. All of it is as the
   * read made at `readAt` found it: a CI run still going then stays `unfinished` here. Absent until then; when GitHub
   * didn't answer for the PR or its commits within that day; and for a PR the runner let go while it was open, which
   * step 0 never reads for this.
   */
  kept?: { readAt: string; pr: { state: "merged" | "closed"; changes: "none" | "some" | "unread"; commitsAfter: number | null; mergesAfter: number | null }; ci: { result: string; failed: string[] } | null; unread: string[]; again?: true };
  /** The gate's verdict, once it has run. */
  gate: GateSummary | null;
  /**
   * The bound the worker's branch was over, when that ended the run before its review (size.ts, SMD-4635): a key of
   * BOUND_WORDS, which the hand-back comment names, with no text of the worker's. Never `unread`: a read that failed
   * records none (run.ts). A record written before has none: read it as null.
   */
  bound?: Bound | null;
  /**
   * A short free-text note per step, for the record's reader; never model text (that goes only to the PR body). A path a
   * commit holds may appear, shown printable (size.ts names the files over a bound): it is the commit's data, and the
   * hand-back comment never carries a note.
   */
  notes: string[];
};

/** Where the runner keeps its state by default; a test or probe passes another. */
export const DEFAULT_STATE = (home: string): string => join(home, ".local", "share", "open-brain", "agent-runner");
/** The runs live under `<state>/runs/`. */
export const runsDir = (state: string): string => join(state, "runs");
/** A run's own directory. */
export const runDir = (state: string, run: string): string => join(runsDir(state), run);

/** The paths inside a run's directory. The session's `record` directory is the run directory itself, so session.ts writes its settings, guard logs and streams here. */
export const recordFile = (dir: string): string => join(dir, "record.json");
export const clonePath = (dir: string): string => join(dir, "clone");
export const reviewCheckout = (dir: string): string => join(dir, "review");
/** The checkout of the gated commit the runner's container suites run in (SMD-4998, suites.ts): deleted with the clone. */
export const suitesCheckout = (dir: string): string => join(dir, "suites");
/** The install's own checkout, at the base (SMD-4998, suites.ts): only its node_modules leave it; deleted with the clone. */
export const suitesInstallCheckout = (dir: string): string => join(dir, "suites-install");
export const bundleFile = (dir: string): string => join(dir, "branch.bundle");
export const diffFile = (dir: string): string => join(dir, "diff.txt");
/** The PR body a publish built, kept for a retry (cut 3b-3c, `publishInput`): the runner's own, masked, scanned and fenced. */
export const prBodyFile = (dir: string): string => join(dir, "pr-body.md");
/** The run's kept report (reading.ts, SMD-4091 PR 2): what the runner knew of the run when it last wrote, as `report.ts` reads one. */
export const reportFile = (dir: string): string => join(dir, "report.json");
/** A session's whole output as Claude Code wrote it, kept by session.ts as it reads (`record/stream-<role>.jsonl`). */
export const streamFile = (dir: string, role: "worker" | "review"): string => join(dir, "record", `stream-${role}.jsonl`);

/** A run id from a time: the ISO string with ':' and '.' made '-', so it is a safe, sortable directory name. */
export const runId = (at: Date = new Date()): string => at.toISOString().replace(/[:.]/g, "-");

/** A slug from a ticket's title: lower-case words joined by '-', cut to 40 chars, so `agent/smd-<n>-<slug>` is a plain branch name. */
export function slugOf(title: string): string {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return s || "work";
}

/** The branch for a ticket and title: `agent/smd-<n>-<slug>`, lower-case, from the ticket's number and a slug. */
export function branchFor(ticket: string, title: string): string {
  const n = /(\d+)\s*$/.exec(ticket)?.[1] ?? "0";
  return `agent/smd-${n}-${slugOf(title)}`;
}

// Writing a file owner-only and reading one, never through a link, so nothing redirects the record: session.ts's
// (SMD-4325: the two were written out here as well), handed on to this module's importers.
export { readNoFollow, writeNoFollow } from "./session.ts";

/**
 * A fresh record for a run, with only what the first steps know, and the ceilings its sessions get and what it runs on
 * when given; the directory is made 0700. A rework round's record carries `round` in this first write (SMD-5327 PR
 * 2c-1): written later, a round stopped between the two writes would leave a record that reads as a first run's.
 */
export function startRecord(state: string, fields: { run: string; ticket: string; base: string; branch: string; ceilings?: { workerUsd: number; reviewUsd: number }; runner?: { commit: string | null; pinned: string }; round?: RoundOf }): RunRecord {
  const dir = runDir(state, fields.run);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record: RunRecord = {
    run: fields.run,
    ticket: fields.ticket,
    base: fields.base,
    branch: fields.branch,
    head: null,
    claimId: null,
    pr: null,
    pgid: null,
    step: "prepare",
    outcome: null,
    owed: [],
    startedAt: new Date().toISOString(),
    endedAt: null,
    workEndedAt: null,
    sessions: [],
    ...(fields.ceilings ? { ceilings: { workerUsd: fields.ceilings.workerUsd, reviewUsd: fields.ceilings.reviewUsd } } : {}),
    ...(fields.runner ? { runner: { commit: fields.runner.commit, pinned: fields.runner.pinned } } : {}),
    ...(fields.round ? { round: { ...fields.round } } : {}),
    gate: null,
    bound: null,
    notes: [],
  };
  writeRecord(dir, record);
  return record;
}

/**
 * Writes a value as JSON to a file of a run's directory, pretty and newline-terminated, owner-only and never through a
 * link, whole or not at all (cut 3b-3a review pass 2): the text goes to a temp file beside it, created new (never
 * through a link), written in full and synced, then renamed over the file. A runner that stops mid-write, or a disk
 * that fills, leaves the old file whole, never a torn one. The record is written so (`writeRecord`), and the run's
 * kept report (reading.ts, SMD-4091 PR 2).
 */
export function writeJsonWhole(dir: string, file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const text = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    for (let at = 0; at < text.length; ) at += writeSync(fd, text, at, text.length - at);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  // The rename itself is made durable: the directory synced, where the system allows it.
  try {
    const dfd = openSync(dir, constants.O_RDONLY);
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // A directory that can't be opened or synced here: the rename stands, as the system keeps it.
  }
}

/** Writes a record to its directory's `record.json`, whole or not at all (`writeJsonWhole`): step 0 never reads a torn one. */
export function writeRecord(dir: string, record: RunRecord): void {
  writeJsonWhole(dir, recordFile(dir), record);
}

/** Reads a run's record. Throws if it isn't there or isn't a record. */
export function readRecord(dir: string): RunRecord {
  const parsed: unknown = JSON.parse(readNoFollow(recordFile(dir)));
  if (typeof parsed !== "object" || parsed === null || typeof (parsed as RunRecord).run !== "string") throw new Error(`not a run record: ${recordFile(dir)}`);
  return parsed as RunRecord;
}

/** Applies a change to a record and writes it back, returning the new record. The one way a record is updated, so every write is whole and atomic. */
export function updateRecord(dir: string, change: (r: RunRecord) => void): RunRecord {
  const record = readRecord(dir);
  change(record);
  writeRecord(dir, record);
  return record;
}

/**
 * Every run directory under a state, newest first (the names sort by time). A record that won't parse is skipped, its
 * name returned for the caller to note. What isn't a run (a file such as `.DS_Store`, or a directory with no
 * `record.json`, as a run that stopped between making its directory and writing its first record leaves) is neither.
 * Only a path that isn't there is passed over: one that can't be read (permissions, an I/O error) is unreadable, never
 * taken for absent. `exists` is false when the runs directory isn't there or can't be read: a caller that acts on a
 * run's absence (step 0's orphan sweep) must not take either for an empty directory.
 */
export function listRuns(state: string): { runs: string[]; unreadable: string[]; exists: boolean } {
  let names: string[];
  try {
    names = readdirSync(runsDir(state)).sort().reverse();
  } catch {
    return { runs: [], unreadable: [], exists: false };
  }
  const runs: string[] = [];
  const unreadable: string[] = [];
  for (const name of names) {
    const dir = runDir(state, name);
    try {
      // A link is never a run: step 0 deletes a dead run's clone, and must not follow one out of `runs/`.
      if (!lstatSync(dir).isDirectory()) continue;
      lstatSync(recordFile(dir));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push(name);
      continue;
    }
    try {
      readRecord(dir);
      runs.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { runs, unreadable, exists: true };
}

/** A record is finished when it ended (an outcome is set) and nothing is owed; step 0 reconciles the rest (cut 3). */
export const isFinished = (r: RunRecord): boolean => r.outcome !== null && r.owed.length === 0;
