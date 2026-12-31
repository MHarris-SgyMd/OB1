/**
 * live-round.ts — a rework round run by hand (SMD-5327 PR 2d; docs/agent-runner.md, "Responding to review"):
 * `live-run.ts --ticket SMD-n --execute --rework` assembles a round from what it read and runs it under the bare
 * repository's lock, `run()` then `roundPush`, in one hold of that lock.
 *
 *   - `roundTakeOf` makes the round's take from the rework rule's (rework-reads.ts `readReworkTake`): the ticket as its
 *     brief carries it, the published run, the feedback and its window, the window's end agent-rework's add as the
 *     round was taken (precheck.ts `RoundLabels.reworkAt`, Linear's milliseconds, as an ISO time: "Decided by the
 *     maintainer, 2026-12-30 (PR 2d)", call 2), and when the round read the PR.
 *   - `roundClient` builds the GitHub App's client (github.ts `appClient`) over the very bare repository the run uses
 *     and git's own empty HOME: one client for the round's reads, its fetches and its push.
 *   - `roundWiring` builds what `run()` and `roundPush` are handed, the round's input (round-run.ts `RoundInput`) one
 *     object to both, and refuses an assembly round-run.ts `RoundDeps` warns of: the publish's wiring or the read token
 *     missing, a client with no `fetchMain` of its own, a git HOME that isn't an empty directory, a window's end that
 *     isn't agent-rework's add or is after the read.
 *   - `liveRound` asks the lock before `run()` and again before the push, and says what a person does by hand until
 *     SMD-5328 writes it (the label, the comments, and the claim's renewal, stamp or release), and where to read what
 *     that needs: the round's run directory and the claim's token file, the runner's brain key beside it (review passes
 *     3 and 4). A round that pushed has its PR comment written by the runner, masked and scanned as the PR body is, to
 *     an owner-only file in its run directory (`keepRoundComment`), for the person to post and then hide, so no round
 *     takes it as the maintainer's feedback (review pass 4, the maintainer's call 7 of "Decided by the maintainer,
 *     2026-12-30 (PR 2d)"); every other comment a to-do asks for on the PR is hidden the same way (`HIDE_PR_COMMENT`,
 *     review pass 5).
 *
 * A throw in `run()` or `roundPush` (a record unwritable, a full disk) is never caught here: nothing more is written,
 * `live-run.ts` exits 1, and step 0 settles the round at its next tick, as one that died at its step, counted toward
 * the cap once its worker session began (record.ts `readRounds`; the maintainer's call 3 of "Decided by the
 * maintainer, 2026-12-30 (PR 2d)"). One before the round's own record is made (`roundStart` refusing) starts no round,
 * and `live-run.ts` says so (review pass 1), or says one may have started where the run records can't be read to
 * tell (`roundBegan`, review pass 2). This module takes only types from live-run.ts, and none of its imports, followed
 * through, loads reconcile.ts, report.ts or dry-run.ts (type imports aside), so round-run.ts, round-push.ts and
 * rework-reads.ts keep their import rules with it.
 */

import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BriefTicket } from "./brief.ts";
import { brainReady, claimsDir, tokenFile } from "./claims.ts";
import { appClient, prReads, realGitSpawn, type GitSpawn, type RoundGitHub } from "./github.ts";
import type { ExecEnv } from "./live-run.ts";
import type { RoundLabels, RoundPair } from "./precheck.ts";
import { buildRoundComment } from "./publish.ts";
import { runDir, streamFile, writeNoFollow } from "./record.ts";
import type { ReworkTake } from "./rework-reads.ts";
import type { FeedbackItem, PublishedRun } from "./rework.ts";
import { windowStartOf, type MainRead, type RoundDeps, type RoundInput } from "./round-run.ts";
import { roundPush, type RoundPushDeps, type RoundPushEnd, type RoundPushInput } from "./round-push.ts";
import { run, type RoundResult, type RunInput, type RunResult } from "./run.ts";
import { hostPathList, maskTokens, oneLine, realOrNull } from "./text.ts";

/**
 * A round taken by hand: the ticket as the round's brief carries it (live-run.ts `ticketFor`), its published run, the
 * PR, the feedback the round is handed and its window, from where it starts (`since`, the rework rule's) to where it
 * ends (`windowEnd`, agent-rework's add), the labels it was taken with, and when the round read the PR (`readAt`).
 */
export type RoundTake = { ticket: BriefTicket; run: PublishedRun; pr: number; items: FeedbackItem[]; since: string; windowEnd: string; labels: RoundLabels; readAt: string };

/**
 * The round's take from the rework rule's: the window's end is agent-rework's add as the round was taken, the very
 * number step 8 and rework.ts `actsSinceAdd` read (`labels.reworkAt`), as an ISO time; `readAt` the caller's clock just
 * after the rule read the PR. The round's entry keeps both: the next window starts at `windowEnd` (SMD-5551), and step 0
 * starts a killed round's wait from `readAt`.
 */
export function roundTakeOf(take: Pick<ReworkTake, "run" | "pr" | "items" | "since" | "labels">, ticket: BriefTicket, readAt: string): RoundTake {
  return { ticket, run: take.run, pr: take.pr, items: take.items, since: take.since, windowEnd: new Date(take.labels.reworkAt).toISOString(), labels: take.labels, readAt };
}

/** The App's client as a round reads with it: the branch's read, the fetch of a commit, the push, and its own fetch of `main`, which its type leaves optional. */
export type RoundClient = Pick<RoundGitHub, "branchHead" | "fetchCommit" | "pushRound"> & { fetchMain?: () => Promise<MainRead> };

/** What a round reads of a run's environment (live-run.ts `ExecEnv`). */
export type RoundEnv = Pick<ExecEnv, "state" | "bareRepo" | "loaded" | "gitHome" | "gitRun" | "appGit"> & { io: Pick<ExecEnv["io"], "runnerDir" | "git"> };

/**
 * The GitHub App's client a round uses, or null without the publish's App or git's HOME: github.ts `appClient` over
 * the run's own bare repository (`env.bareRepo`) and git's empty HOME (`env.gitHome`), its git `realGitSpawn` pushing to
 * this repo on GitHub, unless the self-check points it at a local "GitHub" (`ExecEnv.appGit`).
 */
export function roundClient(env: RoundEnv): RoundClient | null {
  const setup = env.loaded.setup;
  if (!setup?.ok || env.gitHome === null) return null;
  return appClient({ app: setup.setup.app, pem: setup.setup.pem, fetch: env.loaded.safeFetch, git: env.appGit?.spawn ?? realGitSpawn, bareRepo: env.bareRepo, home: env.gitHome, ...(env.appGit ? { remote: env.appGit.remote } : {}) });
}

/**
 * What `roundWiring` takes besides the environment and the take: the run's input as a first run's is made (live-run.ts
 * `runInputFor`: the state, the ticket, the bot, the limits, the run's deps), the App's client (`roundClient`), the
 * runner's brain key file (live-run.ts names it, dry-run.ts `KEY_FILES`, which this module can't import), and the
 * seams a self-check stands in: step 8 (round-push.ts `RoundPushDeps.step8`), the waits and the clock.
 */
export type RoundSeams = { run: Omit<RunInput, "claimId" | "round">; client: RoundClient | null; brainKeyFile: string; step8?: RoundPushDeps["step8"]; sleep?: (ms: number) => Promise<void>; now?: () => Date };

/** What `liveRound` runs: `run()`'s input, `roundPush`'s input but what `run()` answers (its record, its number, its pushable result) and its deps, and the facts its to-do names. */
export type RoundWired = { runInput: RunInput; push: Omit<RoundPushInput, "dir" | "n" | "pushable">; pushDeps: RoundPushDeps; ticket: string; pr: number; claimId: string; pair: RoundPair; brainKeyFile: string };

/** Whether `path` is a directory, not a link, holding nothing; false where it can't be read. */
function emptyDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/**
 * The round's assembly (round-run.ts `RoundDeps` names what it must hold), pure but for a look at git's HOME:
 *   - `run()`'s input: the first run's (`seams.run`) with no claim of its own (the round's record keeps none: record.ts
 *     `RoundOf`), the run's bare repository, the round (round-run.ts `RoundInput`: the published run, its PR, branch,
 *     claim and the head the runner last pushed, the read's time, the window from `since` to `windowEnd`, the
 *     feedback), and its deps with `round` (the client's `branchHead`, `fetchCommit` and own `fetchMain`; round.ts's git
 *     `realGitSpawn`; git's HOME `env.gitHome`) and no `mainNow`, which a round never reads (run.ts `RunDeps.mainNow`);
 *   - `roundPush`'s input: the published run's record, PR, branch and claim, the ticket as the brief carried it, the
 *     labels as the round was taken, the very round object `run()` is handed, the App's login, the bare repository and
 *     the runner's directory; and its deps: step 8's readers (the read token's GitHub reads, github.ts `prReads`), the
 *     same client's push, branch read and `fetchMain`, the runner's git, the brain's readiness, the waits and the clock.
 * Refused, naming why: the publish's wiring missing (no App, no git for the reads, no client), no read token, a client
 * with no `fetchMain`, git's HOME missing or not an empty directory, a window's end that isn't agent-rework's add
 * (`labels.reworkAt`), or one after the round's read.
 */
export function roundWiring(env: RoundEnv, take: RoundTake, seams: RoundSeams): { ok: true; wired: RoundWired } | { ok: false; problem: string } {
  const refuse = (problem: string) => ({ ok: false as const, problem });
  const { cfg, setup, safeFetch, brainKey, githubToken, gql } = env.loaded;
  if (!setup?.ok || env.gitRun === null || seams.client === null) return refuse("a round needs the publish's wiring (the GitHub App, its key, and git for its reads), and it is missing");
  if (!githubToken) return refuse("a round needs the runner's read token (github.token), which reads its PR's feedback again before the push");
  const client = seams.client;
  const fetchMain = client.fetchMain;
  if (fetchMain === undefined) return refuse("the App's client has no fetchMain of its own, which keeps GitHub's main as the ref the round's gate proves it by");
  if (env.gitHome === null || !emptyDir(env.gitHome)) return refuse(`git's HOME for the round (${env.gitHome ?? "none"}) isn't an empty directory, so a file there could steer the App's git or the round's merge`);
  if (windowStartOf(take.windowEnd) !== take.labels.reworkAt) return refuse(`the round's window ends at ${take.windowEnd}, not at agent-rework's add as the round was taken`);
  if (!(windowStartOf(take.readAt) !== null && Date.parse(take.readAt) >= take.labels.reworkAt)) return refuse(`the round read its PR at ${take.readAt}, before agent-rework's add at ${take.windowEnd}: the clock may be behind Linear's`);
  const roundDeps: RoundDeps = { github: { branchHead: client.branchHead, fetchCommit: client.fetchCommit, fetchMain: () => fetchMain() }, gitSpawn: realGitSpawn, home: env.gitHome };
  const round: RoundInput = { published: take.run.run, pr: take.pr, branch: take.run.branch, claimId: take.run.claimId, startHead: take.run.pushedHead, readAt: take.readAt, since: take.since, windowEnd: take.windowEnd, items: take.items };
  const deps: RunInput["deps"] = { ...seams.run.deps, round: roundDeps };
  // A round never reads `mainNow` (run.ts): its commits are never put on main, as its push fast-forwards the PR's head.
  delete deps.mainNow;
  const runInput: RunInput = { ...seams.run, state: env.state, bareRepo: env.bareRepo, claimId: null, deps, round };
  const push: RoundWired["push"] = {
    published: { dir: runDir(env.state, take.run.run), pr: take.pr, branch: take.run.branch, claimId: take.run.claimId },
    briefed: { identifier: take.ticket.identifier, title: take.ticket.title, description: take.ticket.description },
    labels: take.labels,
    round,
    bot: setup.setup.app.botLogin,
    bareRepo: env.bareRepo,
    runnerDir: env.io.runnerDir,
  };
  const pushDeps: RoundPushDeps = {
    precheck: { run: env.gitRun, fetch: safeFetch, brainKey, githubToken, gql, cfg, ...prReads({ fetch: safeFetch, app: setup.setup.app, token: githubToken }) },
    ...(seams.step8 ? { step8: seams.step8 } : {}),
    github: { pushRound: client.pushRound, branchHead: client.branchHead, fetchMain: () => fetchMain() },
    git: env.io.git,
    brain: () => brainReady(safeFetch, cfg, brainKey),
    sleep: seams.sleep ?? ((ms) => Bun.sleep(ms)),
    now: seams.now ?? (() => new Date()),
  };
  return { ok: true, wired: { runInput, push, pushDeps, ticket: take.ticket.identifier, pr: take.pr, claimId: take.run.claimId, pair: take.labels.pair, brainKeyFile: seams.brainKeyFile } };
}

/** How a round run by hand went: refused (the lock not held), or ran, `run()`'s result, the push's end where it was pushed, and what a person does by hand. */
export type LiveRoundResult = { kind: "refused"; message: string } | { kind: "ran"; ran: RunResult; end: RoundPushEnd | null; todo: string[] };

/**
 * What every to-do that asks for a comment on the PR says after it (review passes 4 and 5): hide it once posted, since
 * rework-reads.ts `mapFeedback` drops a PR comment GitHub marks minimized (`isMinimized`) before any round's feedback is
 * read (rework.ts `feedbackFor`, and `takenFeedbackChanged` at the push), and one left showing under the maintainer's
 * login is the next round's feedback: a round that pushed starts the next window at its add, but one that ended short
 * or was handed over leaves the window where it was, so its comment falls inside the next.
 */
export const HIDE_PR_COMMENT = "then hide that PR comment on GitHub (its ··· menu, Hide, any reason, then Hide comment; hiding needs write access to the repository), so no round takes it as your feedback: a hidden PR comment is never a round's feedback (rework-reads.ts mapFeedback drops one GitHub marks minimized), and one left showing under your login is the next round's";

/** The label, comment and stamp a round that ends short, or no-ops, owes: off, why (the PR's comment hidden), waiting on the maintainer. */
const shortTodo = (w: RoundWired, n: number): string[] => [
  `take agent-rework off ${w.ticket} (and nothing else)`,
  `comment on ${w.ticket} and on PR #${w.pr} how round ${n} ended, in the runner's words above; ${HIDE_PR_COMMENT}`,
  `stamp the claim ${w.claimId} waiting on the maintainer, with the note "rework round ${n} on draft PR #${w.pr}"`,
];

/** The round's PR comment as the runner wrote it (`keepRoundComment`): its file, the sections the scanner withheld and whether the cap dropped the model sections, or why it couldn't be written. */
export type RoundComment = { ok: true; file: string; withheld: string[]; trimmed: boolean } | { ok: false; why: string };

/** Where a round keeps its PR comment, in its run directory, until SMD-5328 has the App post it. */
export const roundCommentFile = (dir: string): string => join(dir, "round-comment.md");

/**
 * A pushed round's PR comment, written by the runner for a person to post (review pass 4, the maintainer's call 7 of
 * "Decided by the maintainer, 2026-12-30 (PR 2d)", "Runner writes it; you hide it"): publish.ts `buildRoundComment`
 * over what run() handed the push (the review's answers, the open findings) and the worker's report as `run()` kept it
 * (`RoundResult.workerReport`: a taken resume's where one was taken, never a resume's words discarded), with the
 * round's run's secret scanner and this host's paths and names as the PR body has them (live.ts `preparePublish`), its
 * run directory shown as `<run>`. A section the scanner flags is withheld in the file, its text never written, and
 * named; past GitHub's cap the model sections are dropped whole for a line saying so (`trimmed`, review pass 5). Kept
 * owner-only (0600), never through a link (record.ts `writeNoFollow`, as the PR body is kept). Never throws: a comment
 * that can't be built or written is said, and nothing of the sessions' is to be posted.
 */
export function keepRoundComment(w: RoundWired, dir: string, round: RoundResult & { pushable: NonNullable<RoundResult["pushable"]> }): RoundComment {
  try {
    const deps = w.runInput.deps;
    const p = round.pushable;
    const built = buildRoundComment({ ticket: w.ticket, pr: w.pr, n: round.n, head: p.head, items: p.items, stray: p.stray, openFindings: p.openFindings, workerReport: round.workerReport, hostPaths: [...hostPathList([[dir, "<run>"]], realOrNull), ...deps.hostPaths], hostUser: deps.hostUser, hostNames: deps.hostNames }, deps.scanSecrets);
    const file = roundCommentFile(dir);
    writeNoFollow(file, built.text);
    return { ok: true, file, withheld: built.withheld, trimmed: built.trimmed };
  } catch (e) {
    return { ok: false, why: oneLine(maskTokens(String((e as Error)?.message ?? e)), 200) };
  }
}

/**
 * What a person does by hand for a round's end until SMD-5328 writes it (docs, "What a round leaves"): from the push's
 * end (`end`), or `run()`'s outcome where the round ended before its push. A list that asks for any write ends with
 * where to read what it needs (`roundWhere`): `dir` is the round's own run directory (review pass 3). A pushed round's
 * comment is the file the runner wrote (`comment`, review pass 4), and each to-do that asks for a comment on the PR
 * ends with `HIDE_PR_COMMENT` (review pass 5).
 */
export function roundTodo(w: RoundWired, n: number, end: RoundPushEnd | null, outcome: RunResult["outcome"], dir: string, comment: RoundComment | null = null): string[] {
  const todo = roundWrites(w, n, end, outcome, comment);
  return todo[0]?.startsWith("nothing") ? todo : [...todo, roundWhere(w, dir)];
}

/**
 * Where a person reads what a to-do needs (review passes 3 and 4): the round's run directory, its sessions' whole
 * streams named as model text never scanned for secrets, to read and not to paste (the comment to post is the file
 * `keepRoundComment` wrote); and the claim's token file (claims.ts `tokenFile`), with the runner's brain key file
 * beside it, since the brain takes the claim's renewal, stamp or release only with its token and under the key that
 * made it (any other key is refused, CLAIM_NOT_YOURS, an operator's forced release aside).
 */
export function roundWhere(w: RoundWired, dir: string): string {
  return `the round's run directory is ${dir} (its sessions' whole streams, ${streamFile(dir, "worker")} and ${streamFile(dir, "review")}, are model text the runner never scanned for secrets: read them, never paste from them); the claim's token is in ${tokenFile(claimsDir(w.push.runnerDir), w.claimId)}, and the brain takes the claim's renewal, stamp or release only with that token under the runner's own brain key, ${w.brainKeyFile} (any other key is refused, CLAIM_NOT_YOURS, an operator's forced release aside)`;
}

/** The writes a round's end owes, or "nothing" and why (`roundTodo`). */
function roundWrites(w: RoundWired, n: number, end: RoundPushEnd | null, outcome: RunResult["outcome"], comment: RoundComment | null): string[] {
  if (end === null) {
    if (outcome === "env-failure") return [`nothing: agent-rework stays on ${w.ticket}, and a round may be run again once what failed is mended`];
    return shortTodo(w, n);
  }
  if (end.claimLost) return ["nothing: the claim is no longer the runner's, and step 0 settles the published run at its next run (--execute), owing the claim's release, the label and the comment itself"];
  switch (end.kind) {
    case "pushed":
      return [
        w.pair === "handed-back" ? `on ${w.ticket}, in one write: take agent-rework and agent-handed-back off, and put agent-ready back on (the round pushed onto a CI failure's relabel)` : `take agent-rework off ${w.ticket}`,
        `${postComment(w, comment)}; and comment on ${w.ticket} with the PR's link and how the round ended`,
        `renew the claim ${w.claimId} for a week and stamp it waiting on the maintainer, with the note "rework round ${n} on draft PR #${w.pr}"`,
      ];
    case "short":
      return shortTodo(w, n);
    case "handed-over":
      return [
        `release the claim ${w.claimId}, saying why`,
        `relabel ${w.ticket} for a person: agent-rework and agent-ready off, agent-handed-back on, its state left as it is`,
        `comment on ${w.ticket} and on PR #${w.pr} why round ${n} was handed over; ${HIDE_PR_COMMENT}`,
      ];
    case "closed":
      return [`release the claim ${w.claimId}, saying why, and leave ${w.ticket} as the person left it`];
    default:
      return [`nothing: agent-rework stays on ${w.ticket}${end.pushed === "maybe" ? ", and step 0 settles whether the push landed from the PR at its next run (--execute)" : ""}; a round may be run again later`];
  }
}

/**
 * The pushed round's PR comment, by hand (review pass 4, the maintainer's call 7): the runner's file posted as a
 * conversation comment, never a review, then hidden on GitHub (`HIDE_PR_COMMENT` says why). A comment the runner
 * couldn't write: the runner's words above alone, nothing of the sessions'. A comment over GitHub's cap holds the
 * runner's facts and a line saying the model sections were omitted, nothing in a withheld section's place (review
 * pass 5).
 */
function postComment(w: RoundWired, comment: RoundComment | null): string {
  if (comment === null || !comment.ok) return `the round's comment wasn't written (${comment === null ? "no file was made" : comment.why}): comment on PR #${w.pr} how the round ended in the runner's words above alone, nothing of the sessions', and ${HIDE_PR_COMMENT}`;
  const named = comment.withheld.map((h) => `"${h}"`).join(", ");
  const said = comment.trimmed
    ? ` (its model sections were too large for a comment, so the file holds the runner's facts and a line saying they were omitted, none of their text${named ? `; the secret scanner had flagged its section(s) ${named}` : ""})`
    : named ? ` (the secret scanner withheld its section(s) ${named}: the file says so in their place, and holds none of their text)` : "";
  return `post the text of ${comment.file} as a comment on PR #${w.pr}, a conversation comment and not a review${said}, ${HIDE_PR_COMMENT}`;
}

/**
 * The round, run by hand under the bare repository's lock (`lock`, live-run.ts `lockBareRepo`): the lock asked first
 * (released: refused, nothing written), then `run()`; a round left pushable has the lock asked again (released
 * meanwhile: refused, nothing more written, the round left at its gate for step 0 to settle as one that died there,
 * counted, as round-run.ts says of a pushable round left unpushed), then `roundPush` with what `run()` answered, and
 * for a round that pushed with its claim still the runner's, its PR comment's file (`keepRoundComment`). Each end is
 * said through `out`, with what a person does by hand (`roundTodo`). A throw in either propagates: nothing more
 * is written, and step 0 settles the round. Nothing on live-run.ts's path lets the lock go between the two asks
 * (`reworkIn` releases it only once `runRework` returns, and the kernel drops it only with the process): the second
 * ask is kept for a later caller, and its refusal exits 2, as a refusal to push without the lock, though `run()` ran
 * (review pass 1).
 */
export async function liveRound(w: RoundWired, lock: { held: () => boolean }, out: (line: string) => void = () => {}): Promise<LiveRoundResult> {
  if (!lock.held()) return { kind: "refused", message: "the bare repository's lock isn't held, so the round doesn't start: nothing was written" };
  const ran = await run(w.runInput);
  const round = ran.round;
  if (round === undefined) throw new Error("run() answered no round for a round's input");
  if (round.pushable === null) {
    const todo = roundTodo(w, round.n, null, ran.outcome, ran.dir);
    out(`live-run: rework round ${round.n} on ${w.ticket} ended before its push, ${ran.outcome ?? "with no outcome"}: ${ran.record.notes.at(-1) ?? ""}`);
    out(`by hand until SMD-5328: ${todo.join("; ")}`);
    return { kind: "ran", ran, end: null, todo };
  }
  if (!lock.held()) return { kind: "refused", message: `the bare repository's lock was released after run() left rework round ${round.n} pushable, so it isn't pushed: nothing more was written, and step 0 settles it at its next tick as a round that died at its gate, counted. ${labelOffFirst(w.ticket)}` };
  const end = await roundPush({ ...w.push, dir: ran.dir, n: round.n, pushable: round.pushable }, w.pushDeps);
  // The comment's file, for a round that pushed and whose claim is still the runner's (a claim lost owes nothing by hand).
  const comment = end.kind === "pushed" && !end.claimLost ? keepRoundComment(w, ran.dir, { ...round, pushable: round.pushable }) : null;
  const todo = roundTodo(w, round.n, end, end.outcome, ran.dir, comment);
  out(`live-run: rework round ${round.n} on ${w.ticket}: ${end.kind}, outcome ${end.outcome}, push ${end.pushed ?? "not tried"}, label ${end.labelKept ? "kept" : "to come off"}. ${end.note}`);
  out(`by hand until SMD-5328: ${todo.join("; ")}`);
  return { kind: "ran", ran, end, todo };
}

/**
 * What a round that began, or may have, and stopped with nothing more written (a throw, or the lock let go before its
 * push) owes by hand before another is run (review pass 4): with agent-rework still on, the next run takes a second
 * round on the same feedback, since the round step 0 settles pushed nothing, and that round counts too, so the two
 * can use up `limits.reworkRounds`.
 */
export const labelOffFirst = (ticket: string): string => `Take agent-rework off ${ticket} before running another round: left on, the next run takes a second round on the same feedback, counted too, which can use up limits.reworkRounds`;

/** git spawned for the App's client, and the remote it pushes to: the self-check's local "GitHub" (`ExecEnv.appGit`). */
export type AppGit = { spawn: GitSpawn; remote: string };
