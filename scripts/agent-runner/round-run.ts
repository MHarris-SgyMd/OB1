/**
 * round-run.ts — a rework round's own steps inside run.ts `run` (SMD-5327 PR 2c-1; docs/agent-runner.md, "Responding
 * to review"): where a round differs from a first run before its worker starts, and at step 7.
 *
 *   - `roundStart` reads the published run's record before anything is written: the round's number, past every
 *     entry's (record.ts `readRounds` `lastN`, an `again` entry among them), and the facts the caller gave held to it.
 *   - `addRoundEntry`, `markRoundSessionStarted` and `endRoundEntry` write the round's entry in the published run's
 *     record: added once the round's own record is made, its session marked started before the worker session starts,
 *     and ended, in the runner's words, by any end before the push.
 *   - `roundBase` makes the round's base before any session: the PR's head as GitHub has it, held to the head the
 *     runner last pushed; that commit fetched and held under the branch's ref, which the sweep keeps; `main` as GitHub
 *     has it, kept as its ref; `main` merged in (round.ts `mergeMain`); the bare branch set to the base; and the base
 *     held to the runner's merge (`checkRunnerMerge`), the check "The bounds and the gate" names, and to the gate's test
 *     of the merges above `main` (gate.ts `newerMainIn`), so a `main` rewritten under an earlier merge ends the round
 *     before any session.
 *   - `prepareRoundReviewCheckout` puts the review's checkout at the round's base, while the bare branch is there.
 *   - `mainAtStep7` reads `main` again once the gate has passed: workflows it changed since the round's merge, a `main`
 *     not read, or one force-pushed off the `main` the round merged, end the round short as an environment end, its
 *     label kept, counted toward no cap (the maintainer's calls, 2026-12-23; the force-pushed `main` a default, review
 *     pass 4), until PR 2c-2 merges that `main` in.
 *
 * Each end is the runner's words and an outcome of record.ts `OUTCOMES`; run.ts writes it. No fetch here runs beside
 * another into the bare repository: run.ts calls each in turn, and the bare repository's lock keeps other runs out
 * (github.ts `appClient`, the FETCH_HEAD rule). This module imports nothing that imports dry-run.ts, reconcile.ts or
 * report.ts, and round.ts, record.ts and rework-reads.ts never import it.
 */

import { lstatSync } from "node:fs";
import { refOf } from "./bundle.ts";
import { CLONE_MAIN } from "./clone.ts";
import { newerMainIn, type GitRun } from "./gate.ts";
import type { GitSpawn, RoundGitHub } from "./github.ts";
import { shownText } from "./guard.ts";
import { OBJECT_ID, workflowsEntry } from "./rebase.ts";
import { isRound, lastPushedHead, readRecord, readRounds, runDir, updateRecord, type Outcome, type ReworkRound, type RoundOf } from "./record.ts";
import type { FeedbackItem } from "./rework.ts";
import { checkRunnerMerge, mergeMain, mergeMessage, type Bot } from "./round.ts";
import { maskTokens, oneLine } from "./text.ts";

/**
 * What a rework round is given (run.ts `RunInput.round`): the published run whose PR it works, by its record's id, with
 * the PR, the branch, the claim and the head the runner last pushed as the rework rule read them from that record; when
 * the round read its feedback; and the feedback the label vouches for. `roundStart` holds each to the record. The claim
 * goes into the worker's brief alone: the round's own record keeps none (record.ts `RoundOf`).
 */
export type RoundInput = { published: string; pr: number; branch: string; claimId: string; startHead: string; readAt: string; items: FeedbackItem[] };

/** `main` as GitHub has it (github.ts `appClient` `fetchMain`): its commit, and whether it is kept as `refs/runner/github-main`. */
export type MainRead = { ok: true; sha: string; kept?: boolean; detail?: string } | { ok: false; detail: string };

/**
 * What a round reads of GitHub and how it runs round.ts's git (run.ts `RunDeps.round`): the App's read of the branch,
 * its fetch of a commit and of `main` (github.ts `appClient`), and round.ts's spawner with git's HOME. Nothing here
 * tests their assembly, which PR 2d's `live-run --rework` makes and must test through its own code, with one row running
 * a round end to end over it (SMD-5327 PR 2c-1 review pass 5): the App client's `bareRepo` the very path of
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
 * (record.ts `lastPushedHead`) the caller's `startHead`. The number is past every entry's, counted or not (`lastN`).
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
  const n = readRounds(pub).lastN + 1;
  return { n, publishedDir: dir, round: { n, published: ri.published, pr: ri.pr, claimId: ri.claimId, startHead: ri.startHead, main: null, merged: null } };
}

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
 * End the round's entry, if still open, with the time, the runner's words and the outcome its record is about to get
 * (record.ts `ReworkRound.outcome`), so step 0 settles a round stopped between this write and its record's with that
 * outcome, not one guessed from its sessions (reconcile.ts `settleRound`; SMD-5327 PR 2c-1 review pass 2).
 * `unstarted` clears its `sessionStarted`, for a worker session Anthropic left unanswered before its first tool call,
 * which counts the round toward no cap (record.ts `roundWorkerBegan`). `step7End` marks a round step 7 ended because
 * `main` changed a workflow, couldn't be read, or was force-pushed off the round's, which counts toward no cap either
 * (`ReworkRound.step7End`; the maintainer's calls, 2026-12-23, and review pass 4's default). Throws as updateRecord does.
 */
export function endRoundEntry(publishedDir: string, n: number, run: string, at: string, ended: string, o: { outcome: Outcome; unstarted?: boolean; step7End?: boolean }): void {
  updateRecord(publishedDir, (r) => {
    const x = entryOf(r.rounds, n, run);
    if (x === undefined || x.endedAt !== undefined) return;
    if (o.unstarted === true) x.sessionStarted = false;
    if (o.step7End === true) x.step7End = true;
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

/**
 * `main` read again once the round's gate passed (docs, "Step 7 in a round"): carried on (null, said in `note`) where it
 * is still the `main` the round merged (whether or not this read was kept: the runner's ref holds it since the base),
 * or where it holds that `main` and its workflow files are the gated head's; an environment end, the label kept, where
 * `main` couldn't be read, a newer one wasn't kept as the runner's ref, doesn't hold the `main` the round merged
 * (force-pushed off it: review pass 4), or couldn't be compared, or it changed a workflow since the round's merge,
 * whose push GitHub would refuse the App. That end, `main` not read, and a `main` force-pushed off the round's are
 * marked `step7End`, which run.ts writes into the round's entry so it counts toward no cap (record.ts
 * `ReworkRound.step7End`; the maintainer's calls, 2026-12-23; the force-pushed `main` the runner's default, the
 * maintainer's to overrule: this round pushed nothing, and the next starts on the new `main`). A newer `main` not
 * kept, or not compared (its ancestry read failing among them), counts as any environment end after the session does.
 * PR 2c-2 merges such a `main` in and gates the merge; until then the round ends here, and a later tick takes it
 * again. The round's commits are never put on that `main` (run.ts `ontoMain`): a round's push is a fast-forward of the
 * PR's head.
 */
export async function mainAtStep7(a: { bareRepo: string; head: string; roundMain: string; git: GitRun; deps: RoundDeps }): Promise<{ end: null; note: string } | { end: RoundEnd & { step7End?: true } }> {
  const env = (note: string) => ({ end: { outcome: "env-failure" as const, note } });
  // `main` unread is marked as a changed workflow is: counted toward no cap (the maintainer's call, 2026-12-23).
  const unread = (note: string) => ({ end: { outcome: "env-failure" as const, note: `${note}: the round ends, its label kept, for a later round, counted toward no cap`, step7End: true as const } });
  const read = await a.deps.github.fetchMain().catch((e: unknown): MainRead => ({ ok: false, detail: `the read threw: ${String((e as Error)?.message ?? e)}` }));
  if (!read.ok) return unread(`main as GitHub has it couldn't be read after the gate: ${trunc(read.detail)}`);
  if (!OBJECT_ID.test(read.sha)) return unread("main as GitHub has it was read as no commit id after the gate");
  // The same `main` first, before whether this read was kept (SMD-5327 PR 2c-1 review pass 3): the runner's ref already
  // holds it, kept at the round's base (`roundBase`), so a failed write of that ref now ends nothing.
  if (read.sha === a.roundMain) return { end: null, note: `main on GitHub is still ${read.sha.slice(0, 12)}, the main the round merged${read.kept === true ? "" : ", as the runner's ref already holds it"}` };
  if (read.kept !== true) return env(`main as GitHub has it after the gate, ${read.sha.slice(0, 12)}, wasn't kept as the runner's ref: ${trunc(read.detail ?? "no detail given")}`);
  // A newer `main` must hold the one the round merged (review pass 4): one force-pushed off it is no `main` this round's
  // push could follow, so the round ends, its label kept, and the next round merges the new `main` at its base.
  if (!OBJECT_ID.test(a.roundMain)) return env(`the main the round merged, ${JSON.stringify(trunc(a.roundMain, 80))}, is no commit id to compare main on GitHub with`);
  const holds = a.git(["-C", a.bareRepo, "merge-base", "--is-ancestor", a.roundMain, read.sha]);
  if (holds.code === 1) return { end: { outcome: "env-failure", note: `main on GitHub moved to ${read.sha.slice(0, 12)}, which doesn't hold ${a.roundMain.slice(0, 12)}, the main the round merged (force-pushed since?): the round ends, its label kept, for a later round on that main, counted toward no cap`, step7End: true } };
  if (holds.code !== 0) return env(`whether main on GitHub at ${read.sha.slice(0, 12)} holds ${a.roundMain.slice(0, 12)}, the main the round merged, couldn't be read: ${trunc(holds.stderr) || `exit ${holds.code}`}`);
  const mine = workflowsEntry(a.git, a.bareRepo, a.head);
  const theirs = workflowsEntry(a.git, a.bareRepo, read.sha);
  if ("problem" in mine || "problem" in theirs) return env(`main on GitHub at ${read.sha.slice(0, 12)} couldn't be compared with the gated head: ${trunc("problem" in mine ? mine.problem : "problem" in theirs ? theirs.problem : "")}`);
  if (mine.entry !== theirs.entry) return { end: { outcome: "env-failure", note: `main on GitHub moved to ${read.sha.slice(0, 12)} and changed a workflow file since the round merged ${a.roundMain.slice(0, 12)}, so GitHub would refuse the App's push: the round ends short, its label kept, for a later round, counted toward no cap`, step7End: true } };
  return { end: null, note: `main on GitHub moved to ${read.sha.slice(0, 12)}, with the gated head's workflow files` };
}
