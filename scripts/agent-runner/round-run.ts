/**
 * round-run.ts — a rework round's own steps inside run.ts `run` (SMD-5327 PRs 2c-1 and 2c-2; docs/agent-runner.md,
 * "Responding to review"): where a round differs from a first run before its worker starts, and at step 7.
 *
 *   - `roundStart` reads the published run's record before anything is written: the round's number, past every
 *     entry's (record.ts `readRounds` `lastN`, an `again` entry among them), and the facts the caller gave held to it.
 *   - `addRoundEntry`, `markRoundSessionStarted`, `writeRoundHead` and `endRoundEntry` write the round's entry in the
 *     published run's record: added once the round's own record is made, its session marked started before the worker
 *     session starts, its head written before the push (round-push.ts `roundPush`, SMD-5327 PR 2c-3a), and ended, in
 *     the runner's words, by any end before the push, and by the push's end with what came of it.
 *   - `roundBase` makes the round's base before any session: the PR's head as GitHub has it, held to the head the
 *     runner last pushed; that commit fetched and held under the branch's ref, which the sweep keeps; `main` as GitHub
 *     has it, kept as its ref; `main` merged in (round.ts `mergeMain`); the bare branch set to the base; and the base
 *     held to the runner's merge (`checkRunnerMerge`), the check "The bounds and the gate" names, and to the gate's test
 *     of the merges above `main` (gate.ts `newerMainIn`), so a `main` rewritten under an earlier merge ends the round
 *     before any session.
 *   - `prepareRoundReviewCheckout` puts the review's checkout at the round's base, while the bare branch is there.
 *   - `mainAtStep7` reads `main` again at step 7, once the gate has passed (before any suites) and after each run of
 *     them: a `main` not read, or one force-pushed off the `main` the round merged, ends the round as an environment
 *     end, its label kept, counted toward no cap (the maintainer's calls, 2026-12-23; the force-pushed `main` a default,
 *     review pass 4); one whose workflows differ from those of the commit it would follow is for `step7Merge`; one that
 *     doesn't hold the `main` step 7 merged starts step 7 again from the gated head (SMD-5327 PR 2c-2 review pass 1).
 *   - `step7Merge` merges that `main` into the gated head (SMD-5327 PR 2c-2), moves the bare branch to the merge, holds
 *     it to the runner's merge and gates it, told of it. run.ts runs the suites on the commit to push and reads `main`
 *     again, up to STEP7_MERGES merges.
 *
 * Each end is the runner's words and an outcome of record.ts `OUTCOMES`; run.ts writes it. No fetch here runs beside
 * another into the bare repository: run.ts calls each in turn, and the bare repository's lock keeps other runs out
 * (github.ts `appClient`, the FETCH_HEAD rule). This module imports nothing that imports dry-run.ts, reconcile.ts or
 * report.ts, and round.ts, record.ts and rework-reads.ts never import it.
 */

import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { refOf } from "./bundle.ts";
import { CLONE_MAIN } from "./clone.ts";
import { newerMainIn, type GitRun } from "./gate.ts";
import type { GitSpawn, RoundGitHub } from "./github.ts";
import { shownText } from "./guard.ts";
import { OBJECT_ID, workflowsEntry } from "./rebase.ts";
import { isRound, lastPushedHead, readRecord, readRounds, runDir, updateRecord, type GateSummary, type Outcome, type ReworkRound, type RoundOf, type RunRecord } from "./record.ts";
import type { FeedbackItem } from "./rework.ts";
import { checkRunnerMerge, mergeMain, mergeMessage, type Bot } from "./round.ts";
import { maskTokens, oneLine } from "./text.ts";

/**
 * What a rework round is given (run.ts `RunInput.round`): the published run whose PR it works, by its record's id, with
 * the PR, the branch, the claim and the head the runner last pushed as the rework rule read them from that record; when
 * the round read its feedback from the PR (`readAt`, a read time, which run() writes into the round's entry and step 0
 * starts a killed round's wait from); the feedback the label vouches for; and its window: where it starts (`since`,
 * rework.ts `reworkReasons`'s: the last landed round's `windowEnd`, else its read time, or the PR's opening; SMD-5327 PR
 * 2c-3b) and where it ends (`windowEnd`, agent-rework's add as the round was taken, precheck.ts `RoundLabels.reworkAt`
 * as an ISO time; SMD-5327 PR 2d, "Decided by the maintainer, 2026-12-30 (PR 2d)", call 2, which replaced recording
 * the add as `readAt`). run() writes `windowEnd` into the round's entry beside `readAt`, so the next round's window
 * starts at this round's add (SMD-5551); round-push.ts `roundPush`, handed the same object, compares the same window by
 * them (live-round.ts builds both from one take). `roundStart` holds each to the record, the window's bounds to times
 * that make a window (`since` before `windowEnd`, `windowEnd` no later than `readAt`), and keeps the digest of `since`,
 * `windowEnd` and `items` in the round's own record, to which the push holds what it is handed (`roundTakenDigest`;
 * review pass 1). The claim goes into the worker's brief alone: the round's own record keeps none (record.ts
 * `RoundOf`).
 */
export type RoundInput = { published: string; pr: number; branch: string; claimId: string; startHead: string; readAt: string; since: string; windowEnd: string; items: FeedbackItem[] };

/** `main` as GitHub has it (github.ts `appClient` `fetchMain`): its commit, and whether it is kept as `refs/runner/github-main`. */
export type MainRead = { ok: true; sha: string; kept?: boolean; detail?: string } | { ok: false; detail: string };

/**
 * What a round reads of GitHub and how it runs round.ts's git (run.ts `RunDeps.round`): the App's read of the branch,
 * its fetch of a commit and of `main` (github.ts `appClient`), and round.ts's spawner with git's HOME. Nothing here
 * tests their assembly: PR 2d's `live-run --rework` makes it (live-round.ts `roundWiring`, which `live-round-check.ts`
 * runs a round end to end over; SMD-5327 PR 2c-1 review pass 5): the App client's `bareRepo` the very path of
 * `RunInput.bareRepo` (else every round is an environment end that keeps its label and counts toward no cap, retried
 * each tick, silently), `home` an empty git HOME, `github.fetchMain` the client's own (optional on its type), and the
 * bare repository's lock held across `ensureBareRepo`, `run()` and the push.
 */
export type RoundDeps = {
  github: Pick<RoundGitHub, "branchHead" | "fetchCommit"> & { fetchMain: () => Promise<MainRead> };
  gitSpawn: GitSpawn;
  home: string;
};

/** How a round ends before its push: one of the outcomes a run's record keeps, and the runner's words. */
export type RoundEnd = { outcome: Outcome; note: string };

/** A published run's id as record.ts `runId` makes one: one directory under `runs/`, never a path out of it. */
const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A clean one-line fragment of git's or an error's output, for a note. */
const trunc = (s: string, n = 200): string => oneLine(maskTokens(s ?? ""), n);

/**
 * The round's number and the published run's directory, read before anything of the round is written. The published
 * run's record must be a directory under the runs, no round's own, of this ticket, still open, naming the PR, the
 * branch and the claim the caller gave, its rounds readable with none still open, and its head the runner last pushed
 * (record.ts `lastPushedHead`) the caller's `startHead`, and the feedback's window one that can hold feedback: its
 * start (`since`) and end (`windowEnd`) times (`windowStartOf`), the start before the end, the end no later than the
 * round's read (`readAt`, a time too: review pass 2; SMD-5327 PR 2d). The number is past every entry's, counted or not
 * (`lastN`). The round it returns keeps the digest of the feedback and the window's bounds it was handed
 * (`roundTakenDigest`).
 * Throws, naming what differs, where any of it fails: the rework rule read the same record to take the ticket, so a
 * difference is a caller's or the record's, and nothing is written for it.
 */
export function roundStart(state: string, ticket: string, ri: RoundInput): { n: number; publishedDir: string; round: RoundOf } {
  const refuse = (why: string): never => {
    throw new Error(`a rework round can't start on ${ri.published}: ${why}`);
  };
  if (!RUN_NAME.test(ri.published)) refuse("its published run isn't named as a run");
  const dir = runDir(state, ri.published);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) refuse("its published run's record is no directory under the runs");
  const pub = readRecord(dir);
  if (isRound(pub)) refuse("that record is a round's own");
  if (pub.ticket !== ticket) refuse(`that record is of ${shownText(pub.ticket, 40)}, not ${ticket}`);
  if (pub.outcome !== null) refuse(`that record is settled (${shownText(pub.outcome, 40)})`);
  if (pub.pr !== ri.pr) refuse(`that record names PR ${shownText(pub.pr, 20)}, not ${ri.pr}`);
  if (pub.branch !== ri.branch) refuse(`that record names the branch ${shownText(pub.branch, 80)}, not ${ri.branch}`);
  if (pub.claimId !== ri.claimId) refuse("that record names another claim");
  const entries = Array.isArray(pub.rounds) ? pub.rounds : [];
  if (entries.some((x) => typeof x !== "object" || x === null || !(Number.isSafeInteger(x.n) && x.n >= 1))) refuse("its rounds can't be read");
  const open = entries.find((x) => x.endedAt === undefined);
  if (open !== undefined) refuse(`its round ${open.n} hasn't ended`);
  const last = lastPushedHead(pub);
  if (last !== ri.startHead) refuse(`the head the runner last pushed is ${last === null ? "unknown" : last.slice(0, 12)}, not ${shownText(ri.startHead, 12)}`);
  if (!OBJECT_ID.test(ri.startHead)) refuse("the head it starts from is no full commit id");
  // The window, read as the rework rule read it (SMD-5327 PR 2c-3b): its start a time, whose read's own time must be
  // one, or no start can be held to it (review pass 2); and from PR 2d its end, agent-rework's add, a time after the
  // start (a window of no length holds nothing) and no later than the read, which comes after the add it read up to.
  const since = windowStartOf(ri.since);
  const windowEnd = windowStartOf(ri.windowEnd);
  const readAt = typeof ri.readAt === "string" ? Date.parse(ri.readAt) : Number.NaN;
  if (since === null) refuse(`its feedback's window starts at ${shownText(ri.since, 40)}, which isn't a time`);
  else if (!Number.isFinite(readAt)) refuse(`the round's read is at ${shownText(ri.readAt, 40)}, which isn't a time`);
  else if (windowEnd === null) refuse(`its feedback's window ends at ${shownText(ri.windowEnd, 40)}, which isn't a time`);
  else if (!(since < windowEnd)) refuse(`its feedback's window starts at ${shownText(ri.since, 40)}, not before its end at ${shownText(ri.windowEnd, 40)}, so it can hold no feedback`);
  else if (!(windowEnd <= readAt)) refuse(`its feedback's window ends at ${shownText(ri.windowEnd, 40)}, after the round's read at ${shownText(ri.readAt, 40)}`);
  const n = readRounds(pub).lastN + 1;
  return { n, publishedDir: dir, round: { n, published: ri.published, pr: ri.pr, claimId: ri.claimId, startHead: ri.startHead, main: null, merged: null, taken: roundTakenDigest(ri) } };
}

/**
 * A feedback window's start or end as a round is handed it (`RoundInput.since`, `RoundInput.windowEnd`), in ms; null
 * where it is no string naming a time. `roundStart` and round-push.ts `roundPush` read both by this one rule (SMD-5327
 * PR 2c-3b review pass 1; PR 2d).
 */
export function windowStartOf(since: unknown): number | null {
  if (typeof since !== "string") return null;
  const t = Date.parse(since);
  return Number.isFinite(t) ? t : null;
}

/** A value's JSON with every object's keys sorted, at any depth: equal values give one text, whatever their keys' order. */
const canonicalJson = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
};

/**
 * The digest of the feedback a round was handed and its window's bounds (`RoundInput.items`, `RoundInput.since`,
 * `RoundInput.windowEnd`): a sha256 over their canonical JSON. `roundStart` keeps it in the round's own record
 * (record.ts `RoundOf.taken`), and round-push.ts `roundPush` holds the `round` it is handed to it before comparing the
 * window read again, so a caller handing the push other feedback, or another start or end, than run() was given ends
 * the round there (SMD-5327 PR 2c-3b review pass 1). The end is in it from PR 2d: the push compares the window up to
 * agent-rework's add it is handed, and holds that add to the end the round started with.
 */
export const roundTakenDigest = (r: Pick<RoundInput, "since" | "windowEnd" | "items">): string => createHash("sha256").update(canonicalJson({ since: r.since, windowEnd: r.windowEnd, items: r.items }), "utf8").digest("hex");

/** Add the round's entry to its published run's record, its number still past every entry's. Throws as updateRecord does, or when another entry took the number meanwhile. */
export function addRoundEntry(publishedDir: string, entry: ReworkRound): void {
  updateRecord(publishedDir, (r) => {
    if (readRounds(r).lastN + 1 !== entry.n) throw new Error(`rework round ${entry.n}'s entry can't be added: the record's rounds moved to ${readRounds(r).lastN}`);
    r.rounds = [...(Array.isArray(r.rounds) ? r.rounds : []), entry];
  });
}

/** The round's own entry (its number and run), the latest written; undefined when there is none. */
const entryOf = (rounds: ReworkRound[] | undefined, n: number, run: string): ReworkRound | undefined => (Array.isArray(rounds) ? rounds : []).filter((x) => typeof x === "object" && x !== null && x.n === n && x.run === run).at(-1);

/** Mark the round's entry as its worker session started, before it starts (record.ts `ReworkRound.sessionStarted`). Throws as updateRecord does, or when the entry is gone. */
export function markRoundSessionStarted(publishedDir: string, n: number, run: string): void {
  updateRecord(publishedDir, (r) => {
    const x = entryOf(r.rounds, n, run);
    if (x === undefined) throw new Error(`rework round ${n}'s entry is gone from its published run's record`);
    x.sessionStarted = true;
  });
}

/**
 * Write the head the round would push into its entry, with no outcome of the push, before any git runs for it
 * (record.ts `ReworkRound.pushedHead`; docs, "The push"; SMD-5327 PR 2c-3a): a round stopped after this write reads as a
 * push that may have run (`roundPushOf`, a `maybe`) until step 0 reads the PR. Throws as updateRecord does, or when the
 * entry is gone, already ended, or holds a head or a push's outcome already: a round writes its head once.
 */
export function writeRoundHead(publishedDir: string, n: number, run: string, head: string): void {
  updateRecord(publishedDir, (r) => {
    const x = entryOf(r.rounds, n, run);
    if (x === undefined) throw new Error(`rework round ${n}'s entry is gone from its published run's record`);
    if (x.endedAt !== undefined || x.pushed !== undefined || (typeof x.pushedHead === "string" && x.pushedHead !== "")) throw new Error(`rework round ${n}'s entry has ended or holds a push already, so its head isn't written again`);
    x.pushedHead = head;
  });
}

/**
 * End the round's entry, if still open, with the time, the runner's words and the outcome its record is about to get
 * (record.ts `ReworkRound.outcome`), so step 0 settles a round stopped between this write and its record's with that
 * outcome, not one guessed from its sessions (reconcile.ts `settleRound`; SMD-5327 PR 2c-1 review pass 2).
 * `unstarted` clears its `sessionStarted`, for a worker session Anthropic left unanswered before its first tool call,
 * which counts the round toward no cap (record.ts `roundWorkerBegan`). `step7End` marks a round step 7 ended because
 * `main` couldn't be read, was force-pushed off the round's, kept changing its workflows past STEP7_MERGES merges, or
 * kept moving past STEP7_READS reads, which counts toward no cap either (`ReworkRound.step7End`; the maintainer's calls,
 * 2026-12-23 and 2026-12-28, and the defaults of review pass 4 and SMD-5327 PR 2c-2's review pass 2). From SMD-5327 PR
 * 2c-3a (round-push.ts `roundPush`): `again` marks a round step 8 ended `again` (`ReworkRound.again`); `step8End` one
 * step 8's reads or the claim's renewal ended, past their tries, or the claim's token unreadable, or the push's outages
 * (not sent past its tries, not seen landed after its last, `maybe` with the branch unread; `ReworkRound.step8End`),
 * or, from PR 2c-3b, the PR's feedback read again failing or changed since the label's add, each counted toward no cap; `acted` and `closed`, a hand-over that is someone's act and step 8's `closed` end
 * (`ReworkRound.acted`, `ReworkRound.closed`; review pass 3);
 * `pushed`, what came of the push, written in this same write, so the push's outcome and the round's end are one;
 * `claimLost`, a claim the renewal before the push found no longer the runner's, written into the published run's
 * record in this same write too (kept where one is already there, as step 0 keeps one), so no stop leaves the claim
 * lost with the round's entry open, or the entry ended with the claim not said lost (SMD-5327 PR 2c-3a review pass 1).
 * Throws as updateRecord does.
 */
export function endRoundEntry(publishedDir: string, n: number, run: string, at: string, ended: string, o: { outcome: Outcome; unstarted?: boolean; step7End?: boolean; again?: boolean; step8End?: boolean; acted?: boolean; closed?: boolean; pushed?: "yes" | "maybe" | "no"; claimLost?: { why: string; closed?: true; note: string } }): void {
  updateRecord(publishedDir, (r) => {
    if (o.claimLost !== undefined) {
      const lost = o.claimLost;
      r.claimLost ??= { at, why: lost.why, ...(lost.closed ? { closed: true as const } : {}) };
      r.notes.push(lost.note);
    }
    const x = entryOf(r.rounds, n, run);
    if (x === undefined || x.endedAt !== undefined) return;
    if (o.unstarted === true) x.sessionStarted = false;
    if (o.step7End === true) x.step7End = true;
    if (o.again === true) x.again = true;
    if (o.step8End === true) x.step8End = true;
    if (o.acted === true) x.acted = true;
    if (o.closed === true) x.closed = true;
    if (o.pushed !== undefined) x.pushed = o.pushed;
    x.endedAt = at;
    x.ended = oneLine(ended, 300);
    x.outcome = o.outcome;
  });
}

/** The commit a full ref name resolves to, by id; null when it resolves to none. */
function commitAt(git: GitRun, repo: string, ref: string): string | null {
  const r = git(["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const id = r.stdout.trim();
  return r.code === 0 && OBJECT_ID.test(id) ? id : null;
}

/** What `roundBase` makes: the round's base, `main` as it read it, and whether the base is a merge of it it made. */
export type RoundBase = { base: string; main: string; merged: boolean };

/**
 * The round's base, before any session (docs, "The base"), its `main` and merge written into the round's own record
 * (`dir`) as each is read or made; or how the round ends:
 *   1. the PR's branch as GitHub has it (`branchHead`) must be the head the runner last pushed, before any fetch: a read
 *      that failed is an environment end; the branch gone, or at another commit, ends the round short;
 *   2. that commit fetched (`fetchCommit`, which writes no ref), then held as `refs/heads/<branch>`, a ref the sweep
 *      keeps (live-run.ts BARE_REFS_KEPT), so no sweep drops it before the merge: a fetch that fails for good (`final`:
 *      FETCH_HEAD left at another commit, or a bare repository whose config was tampered with) ends the round short;
 *      any other, GitHub saying it has no such commit among them (git's fetch exiting non-zero, which a retry may
 *      mend), is an environment end, as is a hold that fails;
 *   3. `main` as GitHub has it (`fetchMain`): a read that failed, or one not kept as `refs/runner/github-main`, which the
 *      gate proves the round's `main` by, is an environment end;
 *   4. `main` merged into the head (round.ts `mergeMain`): a conflict ends the round short, naming its paths;
 *   5. the bare branch moved from the head to the merge, only while it is still at the head;
 *   6. the merge held to `checkRunnerMerge` again, as the commit the clone will take: one that isn't the runner's ends
 *      the round short;
 *   7. the base held to the gate's own test of the merges above `main` (gate.ts `newerMainIn`): an earlier round's
 *      merge in the PR's history whose `main` the round's `main` doesn't hold (a `main` force-pushed since that merge)
 *      ends the round short, before any session, where the gate would fail it after both (SMD-5327 PR 2c-1 review
 *      pass 3): a person mends the branch. A read of git that fails there is an environment end (review pass 4).
 *      Made with no merge too, the head already holding `main`.
 */
export async function roundBase(a: { dir: string; bareRepo: string; branch: string; startHead: string; ticket: string; n: number; bot: Bot; git: GitRun; deps: RoundDeps }): Promise<RoundBase | RoundEnd> {
  const { dir, bareRepo, branch, startHead, ticket, n, bot, git, deps } = a;
  const env = (note: string): RoundEnd => ({ outcome: "env-failure", note });
  const short = (note: string): RoundEnd => ({ outcome: "work-failure", note });
  const at = await deps.github.branchHead(branch).catch((e: unknown) => ({ ok: false as const, detail: `the read threw: ${String((e as Error)?.message ?? e)}` }));
  if (!at.ok) return env(`where ${branch} is on GitHub couldn't be read: ${trunc(at.detail)}`);
  if (at.sha === null) return short(`${branch} is gone from GitHub, so the PR has no head to build on`);
  if (at.sha !== startHead) return short(`${branch} is at ${shownText(at.sha, 12)} on GitHub, not ${startHead.slice(0, 12)}, the head the runner last pushed: someone pushed to it`);
  const fetched = await deps.github.fetchCommit(startHead).catch((e: unknown) => ({ ok: false as const, detail: `the fetch threw: ${String((e as Error)?.message ?? e)}` }));
  if (!fetched.ok) return ("final" in fetched && fetched.final ? short : env)(`the PR's head ${startHead.slice(0, 12)} couldn't be fetched: ${trunc(fetched.detail)}`);
  // Held under the branch's own ref at once: fetchCommit writes none, and the sweep removes what no kept ref reaches.
  const held = git(["-C", bareRepo, "update-ref", "--no-deref", refOf(branch), startHead]);
  if (held.code !== 0) return env(`the PR's head couldn't be held as ${refOf(branch)}: ${trunc(held.stderr)}`);
  const read = await deps.github.fetchMain().catch((e: unknown): MainRead => ({ ok: false, detail: `the read threw: ${String((e as Error)?.message ?? e)}` }));
  if (!read.ok) return env(`main as GitHub has it couldn't be read: ${trunc(read.detail)}`);
  if (!OBJECT_ID.test(read.sha)) return env("main as GitHub has it was read as no commit id");
  if (read.kept !== true) return env(`main as GitHub has it, ${read.sha.slice(0, 12)}, wasn't kept as the runner's ref, so the gate couldn't prove it: ${trunc(read.detail ?? "no detail given")}`);
  const main = read.sha;
  updateRecord(dir, (r) => { if (r.round) r.round.main = main; });
  const made = await mergeMain(deps.gitSpawn, bareRepo, deps.home, { head: startHead, main, bot, ticket, round: n });
  if ("conflict" in made) {
    const paths = made.conflict.slice(0, 10).map((p) => shownText(p, 120));
    return short(`main ${main.slice(0, 12)} conflicts with the PR's head ${startHead.slice(0, 12)} in ${made.conflict.length} path(s): ${paths.join(", ")}${made.conflict.length > 10 ? ", …" : ""}`);
  }
  if ("error" in made) return env(`main couldn't be merged into the PR's head: ${trunc(made.error)}`);
  const base = made.base;
  updateRecord(dir, (r) => {
    if (r.round) r.round.merged = made.merged ? base : null;
    r.base = base;
  });
  // The gate's own test of the merges above `main`, run before any session (item 7 above): a history it refuses ends
  // the round short; a read of it that failed is an environment end (review pass 4).
  const rewritten = (): RoundEnd | null => {
    const newer = newerMainIn(git, bareRepo, base, main);
    if (newer === null) return null;
    if (newer.kind === "unread") return env(`whether the PR's history sits on main ${main.slice(0, 12)} as the gate reads it couldn't be read: ${trunc(newer.why, 300)}`);
    return short(`the PR's history doesn't sit on main ${main.slice(0, 12)} as the gate reads it, so the gate would fail the round after both sessions (main rewritten under an earlier merge?): ${trunc(newer.why, 300)}; a person mends the branch`);
  };
  if (!made.merged) return rewritten() ?? { base, main, merged: false };
  // Moved only while the branch is still at the head, plainly, as every ref the runner sets.
  const set = git(["-C", bareRepo, "update-ref", "--no-deref", refOf(branch), base, startHead]);
  if (set.code !== 0) return env(`${refOf(branch)} couldn't be moved to the round's merge ${base.slice(0, 12)}: ${trunc(set.stderr)}`);
  // The commit the clone takes, held to the runner's merge as "The bounds and the gate" says it is: mergeMain held its
  // own commit to the same before answering, so this reads the branch's commit by its ref, as the clone will.
  const onBranch = commitAt(git, bareRepo, refOf(branch));
  if (onBranch !== base) return env(`${refOf(branch)} is at ${onBranch === null ? "no commit" : onBranch.slice(0, 12)} after its move, not the round's merge ${base.slice(0, 12)}`);
  const problems = await checkRunnerMerge(deps.gitSpawn, bareRepo, deps.home, onBranch, { head: startHead, main, bot, message: mergeMessage(startHead, main, ticket, n) });
  if (problems.length > 0) return short(`the round's base ${base.slice(0, 12)} is not the runner's merge of main into the PR's head: ${trunc(problems.join("; "), 300)}`);
  return rewritten() ?? { base, main, merged: true };
}

/**
 * The review's checkout at the round's base (docs, "The review"): `main` of the bare repository through git's transport
 * (clone.ts CLONE_MAIN), as a first run's is, then the PR's branch fetched from the bare repository, as clone.ts
 * `prepareRoundClone` fetches it, and the checkout detached at the base. Made while the bare branch is at the base, so
 * the checkout holds no commit of the worker's. It never commits, so it needs no branch or identity.
 */
export function prepareRoundReviewCheckout(git: GitRun, bareRepo: string, branch: string, base: string, dest: string): { ok: boolean; problem: string | null } {
  const steps: [string, string[]][] = [
    ["git clone", [...CLONE_MAIN, bareRepo, dest]],
    [`fetch of ${branch}`, ["-C", dest, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", bareRepo, `${refOf(branch)}:refs/remotes/origin/${branch}`]],
    ["switch --detach to the round's base", ["-C", dest, "switch", "--quiet", "--detach", base]],
  ];
  for (const [what, args] of steps) {
    const r = git(args);
    if (r.code !== 0) return { ok: false, problem: `${what} failed: ${trunc(r.stderr)}` };
  }
  const head = git(["-C", dest, "rev-parse", "--verify", "HEAD"]).stdout.trim();
  return head === base ? { ok: true, problem: null } : { ok: false, problem: `the review's checkout is at ${shownText(head, 12) || "nothing"}, not the round's base ${base.slice(0, 12)}` };
}

/** The most merges of a newer `main` step 7 makes in one round (`step7Merge`): a change past them ends it (run.ts `run`; the runner's bound, the maintainer's call "loop, bounded", 2026-12-28). */
export const STEP7_MERGES = 3;
/**
 * The most reads of `main` step 7 makes in one round (run.ts `run`; SMD-5327 PR 2c-2 review pass 2): one before any
 * suites, then one after the suites of each commit to push in turn (run, or kept from a run before): the gated head,
 * each merge, and the gated head again after each move back to it (which only follows a merge): 2·STEP7_MERGES + 2,
 * the most a round reaches. A read past them ends the round as
 * `main` kept moving, so a loop that lost its other ends still stops.
 */
export const STEP7_READS = 2 * STEP7_MERGES + 2;

/**
 * `main` read at step 7 (docs, "Step 7 in a round"): once the gate has passed, before any suites, and again after each
 * run of them (the maintainer's call, 2026-12-28, review pass 1: "Read before and after"). `gated` is the commit the
 * first gate passed (the gated head); `head` is the commit the round would push now, the gated head or step 7's latest
 * merge of a newer `main` into it; `merged` is the `main` that commit holds last (the round's own `roundMain`, or that
 * merge's). The answer:
 *   - carried on (no `merge`, no `back`, said in `note`) where `main` is still `merged` (whether or not this read was
 *     kept: the runner's ref holds it since the base or the merge), or where it holds `merged` and its workflow files
 *     are `head`'s;
 *   - `merge`, that `main`, where it holds `roundMain`, was kept as the runner's ref, and its workflows differ from the
 *     commit it would follow, whose push GitHub would refuse the App (`step7Merge` merges it into the gated head; the
 *     maintainer's call, 2026-12-28: merge "only if workflows differ"). That commit is `head` where `main` holds
 *     `merged`, else the gated head: a `main` that holds `roundMain` but not `merged` (force-pushed off step 7's
 *     merged `main`, or reset back to `roundMain`) starts step 7 again from the gated head, a newer `main` like any
 *     other (the maintainer's call, 2026-12-28, review pass 1: "Start again from the gated head");
 *   - `back`, starting again so, where that `main`'s workflows are the gated head's: the gated head is the commit to
 *     push, with no merge (`roundMain` reset among these).
 * An environment end, the label kept, where `main` couldn't be read, a newer one wasn't kept as the runner's ref,
 * doesn't hold `roundMain` (force-pushed off it: review pass 4), or couldn't be compared (an ancestry read failing
 * among them). `main` not read and a `main` force-pushed off the round's are marked `step7End`, which run.ts writes
 * into the round's entry so it counts toward no cap (record.ts `ReworkRound.step7End`; the maintainer's call,
 * 2026-12-23; the force-pushed `main` the runner's default, the maintainer's to overrule: this round pushed nothing,
 * and the next starts on the new `main`). A newer `main` not kept, or not compared, counts as any environment end
 * after the session does. round-push.ts `roundPush` calls it once more, just before the push (the maintainer's call,
 * 2026-12-28, item 18), where anything but carried on ends the round before its push. The round's commits are never
 * put on that `main` (run.ts `ontoMain`): a round's push is a fast-forward of the PR's head.
 */
export async function mainAtStep7(a: { bareRepo: string; gated?: string; head: string; roundMain: string; merged?: string; git: GitRun; deps: RoundDeps | { github: Pick<RoundDeps["github"], "fetchMain"> } }): Promise<{ end: null; note: string; merge?: string; back?: true } | { end: RoundEnd & { step7End?: true } }> {
  const env = (note: string) => ({ end: { outcome: "env-failure" as const, note } });
  const last = a.merged ?? a.roundMain;
  const gated = a.gated ?? a.head;
  // `main` unread is counted toward no cap (the maintainer's call, 2026-12-23).
  const unread = (note: string) => ({ end: { outcome: "env-failure" as const, note: `${note}: the round ends, its label kept, for a later round, counted toward no cap`, step7End: true as const } });
  const read = await a.deps.github.fetchMain().catch((e: unknown): MainRead => ({ ok: false, detail: `the read threw: ${String((e as Error)?.message ?? e)}` }));
  if (!read.ok) return unread(`main as GitHub has it couldn't be read after the gate: ${trunc(read.detail)}`);
  if (!OBJECT_ID.test(read.sha)) return unread("main as GitHub has it was read as no commit id after the gate");
  // The same `main` first, before whether this read was kept (SMD-5327 PR 2c-1 review pass 3): the runner's ref already
  // holds it, kept at the round's base (`roundBase`) or at step 7's merge, so a failed write of that ref now ends nothing.
  if (read.sha === last) return { end: null, note: `main on GitHub is still ${read.sha.slice(0, 12)}, the main ${last === a.roundMain ? "the round merged" : "step 7 merged"}${read.kept === true ? "" : ", as the runner's ref already holds it"}` };
  if (read.kept !== true) return env(`main as GitHub has it after the gate, ${read.sha.slice(0, 12)}, wasn't kept as the runner's ref: ${trunc(read.detail ?? "no detail given")}`);
  // A newer `main` must hold the one the round merged (review pass 4): one force-pushed off it is no `main` this round's
  // push could follow, so the round ends, its label kept, and the next round merges the new `main` at its base.
  if (!OBJECT_ID.test(a.roundMain)) return env(`the main the round merged, ${JSON.stringify(trunc(a.roundMain, 80))}, is no commit id to compare main on GitHub with`);
  const holds = a.git(["-C", a.bareRepo, "merge-base", "--is-ancestor", a.roundMain, read.sha]);
  if (holds.code === 1) return { end: { outcome: "env-failure", note: `main on GitHub moved to ${read.sha.slice(0, 12)}, which doesn't hold ${a.roundMain.slice(0, 12)}, the main the round merged (force-pushed since?): the round ends, its label kept, for a later round on that main, counted toward no cap`, step7End: true } };
  if (holds.code !== 0) return env(`whether main on GitHub at ${read.sha.slice(0, 12)} holds ${a.roundMain.slice(0, 12)}, the main the round merged, couldn't be read: ${trunc(holds.stderr) || `exit ${holds.code}`}`);
  // One that holds `roundMain` but not the `main` step 7 merged (force-pushed off it, or reset back to `roundMain`):
  // step 7 starts again from the gated head, whose `main` it holds (review pass 1, "Start again from the gated head").
  let again = false;
  if (last !== a.roundMain) {
    if (!OBJECT_ID.test(last)) return env(`the main step 7 merged, ${JSON.stringify(trunc(last, 80))}, is no commit id to compare main on GitHub with`);
    const holdsLast = a.git(["-C", a.bareRepo, "merge-base", "--is-ancestor", last, read.sha]);
    if (holdsLast.code === 1) again = true;
    else if (holdsLast.code !== 0) return env(`whether main on GitHub at ${read.sha.slice(0, 12)} holds ${last.slice(0, 12)}, the main step 7 merged, couldn't be read: ${trunc(holdsLast.stderr) || `exit ${holdsLast.code}`}`);
  }
  const from = again ? gated : a.head;
  const mine = workflowsEntry(a.git, a.bareRepo, from);
  const theirs = workflowsEntry(a.git, a.bareRepo, read.sha);
  if ("problem" in mine || "problem" in theirs) return env(`main on GitHub at ${read.sha.slice(0, 12)} couldn't be compared with the ${again ? "gated head" : "head to push"}: ${trunc("problem" in mine ? mine.problem : "problem" in theirs ? theirs.problem : "")}`);
  const off = again ? `, which doesn't hold ${last.slice(0, 12)}, the main step 7 merged, so step 7 starts again from the gated head ${gated.slice(0, 12)}` : "";
  if (mine.entry !== theirs.entry) return { end: null, note: again ? `main on GitHub moved to ${read.sha.slice(0, 12)}${off}, whose workflow files differ from it, so GitHub would refuse the App's push: step 7 merges it` : `main on GitHub moved to ${read.sha.slice(0, 12)} and changed a workflow file since ${last.slice(0, 12)}, so GitHub would refuse the App's push: step 7 merges it`, merge: read.sha };
  if (again) return { end: null, note: `main on GitHub moved to ${read.sha.slice(0, 12)}${off}, whose workflow files it holds: the gated head is the head to push, with no merge`, back: true };
  return { end: null, note: `main on GitHub moved to ${read.sha.slice(0, 12)}, with the workflow files of the head to push` };
}

/** What `step7Merge` made: the merge, now the bare branch's commit and the record's head, which the gate passed; `checks`, how many checks that gate ran. */
export type Step7Merged = { merge: string; checks: number };

/**
 * Step 7's merge of a newer `main` into the round's gated head (docs, "Step 7 in a round"; SMD-5327 PR 2c-2, the
 * maintainer's call of 2026-12-22, item 2), where `mainAtStep7` answered `merge`; or how the round ends:
 *   1. that `main` written into the round's own record (`RoundOf.step7`) before the merge is made;
 *   2. it merged into `head`, the commit the first gate passed (round.ts `mergeMain`, at `step7`, its message
 *      `mergeMessage`'s step 7 words): a conflict ends the round short, naming its paths (the maintainer's call,
 *      2026-12-28, "ends short"); a git failure, or no merge made (that `main` already in the gated head, which
 *      `mainAtStep7` answers as `back`, never `merge`, where its workflows are the gated head's), is an environment end,
 *      counted;
 *   3. the bare branch moved from `from` (the gated head, or an earlier step 7 merge) to the merge, only while it is
 *      still there: refused, an environment end, counted;
 *   4. the branch's commit read back and held to round.ts `checkRunnerMerge`, its parents `head` then that `main`, its
 *      message the step 7 words: any other ends the round short; and its workflows `main`'s, else an environment end;
 *   5. the merge written into the record (`RoundOf.step7`, the record's `head`) before the gate reads it, as `ontoMain`
 *      does for a first run, the suites recorded on `from` cleared in that write (review pass 2: none ran on the merge
 *      yet, run.ts records them once they do);
 *   6. the gate over the round's base and the merge (`gateAt`, run.ts, told of that merge and reading against that
 *      `main`, its tree remade there too): one it fails moves the branch and the record's head back to `from` and ends
 *      the round as a work failure (the maintainer's call, 2026-12-28, "work failure"), its gate the record's. So the
 *      record then holds `from` as its head, the suites recorded on it before step 5 cleared them (review pass 3: they
 *      ran on `from`; none, where none had), and the failed gate of the merge, which `RoundOf.step7` names (its last
 *      entry's `merged`), not of its head.
 * The merge is not reviewed again: it brings in `main` alone, which `checkRunnerMerge` and the gate's tree check prove.
 */
export async function step7Merge(a: { dir: string; bareRepo: string; branch: string; head: string; from: string; main: string; ticket: string; n: number; bot: Bot; git: GitRun; deps: RoundDeps; gateAt: (merge: string, main: string) => { summary: GateSummary; checks: number } }): Promise<Step7Merged | RoundEnd> {
  const { dir, bareRepo, branch, head, from, main, ticket, n, bot, git, deps } = a;
  const env = (note: string): RoundEnd => ({ outcome: "env-failure", note });
  const short = (note: string): RoundEnd => ({ outcome: "work-failure", note });
  const ref = refOf(branch);
  updateRecord(dir, (r) => { if (r.round) r.round.step7 = [...(Array.isArray(r.round.step7) ? r.round.step7 : []), { main, merged: null }]; });
  const made = await mergeMain(deps.gitSpawn, bareRepo, deps.home, { head, main, bot, ticket, round: n, at: "step7" });
  if ("conflict" in made) {
    const paths = made.conflict.slice(0, 10).map((p) => shownText(p, 120));
    return short(`main ${main.slice(0, 12)} conflicts at step 7 with the gated head ${head.slice(0, 12)} in ${made.conflict.length} path(s): ${paths.join(", ")}${made.conflict.length > 10 ? ", …" : ""}`);
  }
  if ("error" in made) return env(`main ${main.slice(0, 12)} couldn't be merged into the gated head at step 7: ${trunc(made.error)}`);
  if (!made.merged) return env(`main ${main.slice(0, 12)} is already in the gated head ${head.slice(0, 12)}, so step 7 made no merge of it, yet its workflows differ`);
  const merge = made.base;
  const set = git(["-C", bareRepo, "update-ref", "--no-deref", ref, merge, from]);
  if (set.code !== 0) return env(`${ref} couldn't be moved from ${from.slice(0, 12)} to step 7's merge ${merge.slice(0, 12)}: ${trunc(set.stderr)}`);
  const onBranch = commitAt(git, bareRepo, ref);
  if (onBranch === null) return env(`${ref} names no commit after its move to step 7's merge ${merge.slice(0, 12)}`);
  const problems = await checkRunnerMerge(deps.gitSpawn, bareRepo, deps.home, onBranch, { head, main, bot, message: mergeMessage(head, main, ticket, n, "step7") });
  if (problems.length > 0) return short(`${ref} at ${onBranch.slice(0, 12)} is not the runner's step 7 merge of main ${main.slice(0, 12)} into the gated head ${head.slice(0, 12)}: ${trunc(problems.join("; "), 300)}`);
  // checkRunnerMerge proved its tree merge-tree's: a workflow of the merge's not `main`'s would be pushed as the App's.
  const ours = workflowsEntry(git, bareRepo, onBranch);
  const theirs = workflowsEntry(git, bareRepo, main);
  if ("problem" in ours || "problem" in theirs || ours.entry !== theirs.entry) return env(`step 7's merge ${onBranch.slice(0, 12)} doesn't hold main ${main.slice(0, 12)}'s workflow files: ${trunc("problem" in ours ? ours.problem : "problem" in theirs ? theirs.problem : "they differ")}`);
  // The suites recorded ran on `from`: none yet on the merge (review pass 2, reviewer B's probe STALE). Kept, to be put
  // back should the head go back to `from` (review pass 3, reviewer A).
  let fromSuites: RunRecord["suites"];
  updateRecord(dir, (r) => {
    const last = r.round?.step7?.at(-1);
    if (last !== undefined) last.merged = onBranch;
    r.head = onBranch;
    fromSuites = r.suites;
    delete r.suites;
  });
  const g = a.gateAt(onBranch, main);
  if (!g.summary.pass) {
    const back = git(["-C", bareRepo, "update-ref", "--no-deref", ref, from, onBranch]);
    updateRecord(dir, (r) => {
      r.head = from;
      r.gate = g.summary;
      if (fromSuites !== undefined) r.suites = fromSuites;
    });
    return short(`step 7's merge ${onBranch.slice(0, 12)} of main ${main.slice(0, 12)} failed the gate: ${g.summary.failed.join(", ")}; the round ends short${back.code === 0 ? `, ${ref} back at ${from.slice(0, 12)}` : `, and ${ref} couldn't be moved back to ${from.slice(0, 12)} (${trunc(back.stderr)}), so it names the merge`}`);
  }
  updateRecord(dir, (r) => { r.gate = g.summary; });
  return { merge: onBranch, checks: g.checks };
}
