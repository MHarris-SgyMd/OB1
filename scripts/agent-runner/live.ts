/**
 * live.ts — the live run (SMD-4087 cut 2c-3; docs/agent-runner.md, "A run, step by step" steps 3-4 and the hand-back,
 * decision 12). It wraps cut 2b's local run (run.ts) with the outward steps the earlier cuts built but did not yet call:
 * the real claim (claims.ts) before the run, the ticket's move to In Progress at the claim and back to Backlog on the
 * hand-back (board.ts), the hand-back's Linear comment, and the claim's release.
 *
 * A run asked to publish (cut 3b-2b, `LivePublish`) that passes the gate publishes it (publish.ts, steps 8-9): the
 * reads before a publish, the confirming renewal, the push of the gated commit and the draft PR. A published run keeps
 * its claim, at a week's lease, and its ticket In Progress, for step 0's reconcile (cut 3b-3b). A ticket closed before
 * its publish has its claim released and is left as the person left it. A final stop at the check or the renewal that
 * is someone's act (the ticket moved, assigned, blocked, relabelled or edited; another claim, branch or PR on its work;
 * the claim ended) is handed over: the claim released with a comment, the ticket relabelled for a person, its state
 * left as it is. Once step 0 runs (`stepZero`), a publish a retry may mend is left owed, its claim held, for step 0 to
 * retry from the run's record (cut 3b-3c); any other publish short of a PR is handed back as a work failure. Each says
 * what stopped it in the runner's own words (the publish's own reason can carry other
 * people's text, so it goes to the run's record alone).
 *
 * Every run not published, closed or handed over — a pass not asked to publish included — ends with the claim
 * released and the ticket back in Backlog, so nothing is left held (each hand-back written ahead into the run's record,
 * so a stop partway, or a record that can't be written, leaves the rest to step 0's reconcile); a run that kept the worker's bundle has its branch
 * in the runner's bare repository, and the hand-back comment names it only then (SMD-4516). A pass or a work failure
 * relabels the ticket for a person; only an environment failure keeps the `agent-ready` label, so a later tick can
 * retry.
 *
 * It takes the claim client, the Linear client, run() and the publish through injected deps, as run.ts takes its
 * sessions, so the self-check (live-check.ts) drives the whole wiring offline: a stubbed fetch for claims.ts, a stubbed
 * GraphQL client for board.ts, a stub run() that returns each outcome, and a stub publish that answers each way. The
 * real publish wiring (the App's client, the reads before a publish) is live-run.ts's `--publish` (cut 3b-2b-2).
 */

import { brainReady, claimsDir, claimWork, deleteToken, releaseClaim, releaseOf, writeToken, type ClaimReply, type HeldBy } from "./claims.ts";
import { comment, handBack, IN_PROGRESS, moveToInProgress } from "./board.ts";
import { readClaims, readNeighbours, type Config, type Fetch } from "./facts.ts";
import { narrowNeighbours } from "./near.ts";
import { ownClaimsFrom } from "./near-records.ts";
import { neighbourVerdict } from "./select.ts";
import { briefNeighbours } from "./brief.ts";
import type { ScanSecrets } from "./gate.ts";
import type { Gql } from "../../db/linear-api.ts";
import { existsSync } from "node:fs";
import type { Briefed, LeftIn, OwnWork, PrecheckAnswer } from "./precheck.ts";
import { buildPrBody, prTitle, publish, unreviewedLine, type GitHubClient, type PublishDeps, type PublishInput, type PublishResult } from "./publish.ts";
import { bundleFile, diffFile, listRuns, prBodyFile, readRecord, runDir, updateRecord, writeNoFollow, type OwedStep, type Outcome, type RunRecord } from "./record.ts";
import { keepReading } from "./report.ts";
import { BOUND_WORDS } from "./size.ts";
import { shownText } from "./guard.ts";
import type { RunInput, RunResult } from "./run.ts";
import { hostPathList, maskTokens, realOrNull } from "./text.ts";

/** What the live run takes from its environment, so the self-check can stand in for all of it. */
export type LiveDeps = {
  /** The hermetic fetch claims.ts uses (SAFE_REQUEST): the brain check, the claim, the release, and a publish's renewal. */
  fetch: Fetch;
  /** The Linear client board.ts uses: the In Progress / Backlog moves, the hand-back comment, and a publish's PR-link comment. */
  gql: Gql;
  /** The runner's agent-kind brain key. */
  brainKey: string;
  /** The runner's own directory; the claim's token is kept under `<runnerDir>/claims/` (claims.ts). */
  runnerDir: string;
  /** The `agent-ready` and `agent-handed-back` label ids, resolved by the caller from `readBoard` (facts.ts). */
  readyLabelId: string;
  handedBackLabelId: string;
  /** cut 2b's whole local run (run.ts `run`), injected so the self-check stubs it; the wiring around it is this cut. */
  run: (input: RunInput) => Promise<RunResult>;
  /** The publish wiring (cut 3b-2b), given only to a run asked to publish (live-run.ts `--publish`). Without it a run that passes the gate is handed back with its branch unpushed, as before. */
  publish?: LivePublish;
  /**
   * Step 0's reconcile runs at every tick: live-run.ts sets it, running step 0 before each --execute's run (cut 3b-3d).
   * A publish a retry may mend is then left owed, its claim held, for step 0 to retry (cut 3b-3c). Without it, nothing
   * would retry it, so it is handed back as before (review pass 1).
   */
  stepZero?: boolean;
};

/** What a run asked to publish takes besides the live run's own deps (cut 3b-2b; docs steps 8-9). */
export type LivePublish = {
  /** The GitHub App's client (github.ts `appClient`): the push and the draft PR. The claim client, Linear and the runner's directory are the live run's own. */
  github: GitHubClient;
  /** publish.ts `publish`, unless the self-check stands in for it; called with the live run's own claim, Linear and directory. */
  publish?: (input: PublishInput, deps: PublishDeps) => Promise<PublishResult>;
  /** The reads before a publish (precheck.ts `prePublishCheck`), bound to its readers. */
  precheck: (input: { briefed: Briefed; leftIn: LeftIn; own: OwnWork }) => Promise<PrecheckAnswer>;
  /** The secret scanner the PR body's model text passes, the session hook's as the gate's. */
  scanSecrets: ScanSecrets;
  /** The App's bot login (`<slug>[bot]`), so "nobody's work" counts the run's own PR as its own. */
  botLogin: string;
  /** The PR's base branch. */
  baseBranch: string;
};

/** The claim's lease once its PR is open (CLAUDE.md step 5): a week, so it holds while the PR waits for review. */
export const LEASE_WEEK = 604800;
/** The brain refuses a release reason longer than 500 characters; the runner's own stay under it. */
export const REASON_MAX = 480;

/** The live run's input: the claim's facts, and everything run() needs but the claim id (filled once the claim is made). */
export type LiveInput = {
  piece?: string;
  leaseSeconds: number;
  claimLabel: string;
  /** The branch the run makes, sent as the claim's place (SMD-5193); left out, the claim carries none. */
  claimBranch?: string;
  runInput: Omit<RunInput, "claimId">;
  cfg: Config;
  deps: LiveDeps;
};

/** How far the live run got, and what it left owed for step 0 to retry (docs, "A step that can't be done now"). */
export type LiveResult = {
  /** `brain`: stable wasn't ready, no claim made. `claim`: not claimed (held or refused), nothing moved. `closed`: the ticket was closed, claimed then released without running. `neighbour`: the read after the claim held the ticket (SMD-5137 PR 3b: a live claim next door, or the ticket no longer known), claimed then released without running, nothing moved. `ran`: run() ran and the ticket was handed back (or, closed before its publish or handed over at it, left as it is). `published`: the run's draft PR is open and its claim held. `owed`: its publish stopped in a way a retry may mend, left owed for step 0 with its claim held (cut 3b-3c). */
  stage: "brain" | "claim" | "closed" | "neighbour" | "ran" | "published" | "owed";
  claimId: string | null;
  outcome: Outcome | null;
  ran: boolean;
  /** The hand-back's Linear write landed: the Backlog move and relabel, the env failure's state move, or a hand-over's relabel. */
  handedBack: boolean;
  commented: boolean;
  /** `held`: the run published, and its claim holds for the open PR (at a week's lease). */
  released: "released" | "owed" | "held" | "n/a";
  /** The draft PR's URL, once published. */
  prUrl: string | null;
  /** Steps that couldn't be done now (the hand-back move, the comment, the release; for a published run, its PR-link comment or a move to In Progress): step 0 retries each; a release left owed keeps its token. A run asked to publish owes them in its record too. */
  owed: string[];
  /** People-facing notes that are NOT retried — a failed move to In Progress, which a hand-back to Backlog supersedes, and a closed or handed-over run leaves to the person. A published run tries the move again and owes it instead. */
  notes: string[];
  detail: string;
  /**
   * At stage `claim`, whose claim was in the way (SMD-4087 cut 3c-2a): `other-key`, another key's live claim
   * (WORK_CLAIMED), so the schedule's tick goes on to its next candidate; `own-key`, a claim of the runner's own key,
   * an orphan of an earlier run step 0 missed, for a person; `none`, a refusal or failure that was no claim in the way,
   * or a WORK_CLAIMED naming no holder it can read. Unset at every other stage.
   */
  claimBlock?: "other-key" | "own-key" | "none";
  /**
   * Set when the run ended because the install of the base's packages failed (SMD-4973), in the runner's words: the
   * tick counts it as an outage, so a failure that recurs at every run (a lockfile out of step on `main`, a workflow form
   * the runner refuses), which keeps the ticket's label, turns the kill switch on at its third tick in a row rather than
   * taking the ticket again at every tick. Unset otherwise.
   */
  installFailed?: string;
};

/** The runner's words for a run that ended because the install of the base's packages failed (record.ts `packages`), or undefined. */
export function installFailedOf(result: Pick<RunResult, "outcome" | "record">): string | undefined {
  const pk = result.record.packages;
  if (result.outcome !== "env-failure" || pk === undefined || pk.ok) return undefined;
  return pk.failed !== null ? `the install of the base's packages stopped at ${pk.failed}` : "the base's packages couldn't be installed (the runner couldn't tell which directories to install, or refused one)";
}

/**
 * Whose claim was in the way, from the reply to a claim the live run couldn't make: the runner's own key's (any entry
 * the brain marks its own, named or not), another key's, or none. A WORK_CLAIMED naming no holder it can read is
 * none: whose it is can't be told, so the tick doesn't go on as if it were another key's (cut 3c-2a review passes 1
 * to 3).
 */
export function claimBlockOf(reply: ClaimReply): "other-key" | "own-key" | "none" {
  if (reply.kind !== "work-claimed") return "none";
  if (reply.heldBy.some((h) => h.ownKey)) return "own-key";
  return namedHolders(reply.heldBy).length ? "other-key" : "none";
}

/**
 * The holders a WORK_CLAIMED names: claims.ts parses an entry it can't read as an empty holder (no holder, no id),
 * which names no one (cut 3c-2a review pass 2).
 */
const namedHolders = (heldBy: HeldBy[]): HeldBy[] => heldBy.filter((h) => h.holder !== "" || h.id !== "");

/** A short word for a claim reply the live run couldn't claim through, never a token. */
function claimWhy(reply: ClaimReply): string {
  if (reply.kind === "work-claimed") return `held by ${namedHolders(reply.heldBy).map((h) => `${h.holder || h.id}${h.ownKey ? " (your own key)" : ""}`).join(", ") || "another claim"}`;
  if (reply.kind === "ended") return `the claim has ended${reply.ticketClosed ? " (the ticket closed)" : ""}`;
  if (reply.kind === "unattributed") return reply.retryable ? "the registry can't attribute the key yet (retry)" : "the registry can't attribute the key (an operator must act)";
  if (reply.kind === "refused") return `${reply.code}: ${reply.detail}`;
  if (reply.kind === "error") return reply.detail;
  return reply.kind;
}

/**
 * Whether the run kept the worker's bundle beside its record. run.ts keeps it only once its import into the bare
 * repository landed, so a kept bundle shows the branch is there (SMD-4516). No kept bundle shows less: a run that
 * ended at prepare, on a worker session that did not finish, or on a bundle it refused imported nothing, but one
 * whose copy failed after the import left a branch and no bundle. So without one the runner says only that nothing
 * was kept to publish from, never that nothing was imported.
 */
export const bundleKept = (result: Pick<RunResult, "dir">): boolean => existsSync(bundleFile(result.dir));

/**
 * A clean, value-safe hand-back comment from the run's own computed fields — never the sessions' model text, and never
 * a publish's own reason, which can carry other people's text (docs, "What the runner publishes", 3b-2b). `unpublished`
 * is a run asked to publish whose publish stopped short of a PR, said in the runner's words; `relabelled`, what the
 * hand-back's Linear write came to (Relabelled), so the comment says the ticket is labelled for a person only when it is.
 */
export function handbackComment(result: Pick<RunResult, "record" | "outcome" | "dir">, unpublished: Unpublished | null = null, relabelled: Relabelled = true): string {
  const r = result.record;
  const head = result.outcome === null ? (unpublished !== null ? "passed the gate, not published" : "passed the gate") : result.outcome === "env-failure" ? "an environment failure" : "a work failure";
  // A run asked to publish ends at the publish, though the record read here is the one run() returned at the gate.
  const lines = [`**Agent runner — ${head}.**`, "", `Run \`${r.run}\`, ended at step \`${unpublished !== null ? "publish" : r.step}\`.`];
  // The base's packages (SMD-4973), in the runner's words: the directories, as the base's workflow names them, never
  // Bun's own output, which the record's note keeps.
  const pk = r.packages;
  const dirs = (ds: string[]) => ds.map((d) => `\`${shownText(d, 80)}\``).join(", ");
  if (pk?.ok) lines.push(`Packages: installed in ${dirs(pk.installed)}, from the base's lockfiles.`);
  else if (pk) lines.push(`Packages: ${pk.failed !== null ? `the install stopped at \`${shownText(pk.failed, 80)}\` (it failed, or the prepare phase's time ran out)` : "the runner couldn't tell which directories to install, or refused one"}${pk.installed.length > 0 ? `, after ${dirs(pk.installed)}` : ""}; the run's record says why.`);
  if (r.gate) lines.push(r.gate.pass ? "Gate: passed, no check failed." : `Gate: failed — ${r.gate.failed.join(", ") || "see the record"}.`);
  // `main` changed a workflow file and the commits couldn't be put on it (SMD-5306), in the runner's words: the commit
  // by its short id, the checks by their names, never the note's git words.
  const rb = r.rebase;
  if (rb && rb.outcome !== "rebased") {
    const why = rb.outcome === "conflict"
      ? `the commit \`${shownText(String(rb.at ?? "").slice(0, 12), 12)}\` conflicts with it`
      : rb.outcome === "gate-failed"
        ? `the branch's commits, put on it, failed the gate (${Array.isArray(rb.failed) && rb.failed.length > 0 ? rb.failed.map((f) => shownText(String(f), 80)).join(", ") : "see the record"})`
        : "the runner couldn't put the branch's commits on it (the run's record says why)";
    lines.push(`Main: \`main\` changed a workflow file since the run's base, and ${why}, so the branch was left on its base.`);
  }
  // A run ended over a bound before its review: the bound in the runner's own words, never the note's file names
  // (SMD-4635).
  if (r.bound) lines.push(`Bounds: the worker's branch was over the runner's bounds — ${Object.hasOwn(BOUND_WORDS, r.bound) ? BOUND_WORDS[r.bound] : "see the record"}.`);
  const sessions = r.sessions
    .map((s) => `${s.role} ${s.turns ?? "?"} turns${s.costUsd !== null ? ` $${s.costUsd.toFixed(2)}` : ""}${s.ended !== "result" ? ` (ended ${s.ended})` : ""}`)
    .join("; ");
  if (sessions) lines.push(`Sessions: ${sessions}.`);
  // Say only what the run left (SMD-4516): the branch where the kept bundle shows it, else that nothing was kept.
  const kept = `The bundle${existsSync(diffFile(result.dir)) ? " and diff are" : " is"} kept with the run's record.`;
  if (unpublished?.pushed === "yes") {
    // A branch is pushed only when the publish stopped at its draft PR, and there the runner can't tell whether GitHub
    // opened one: an answer lost after GitHub opened it, or an open PR from the branch that isn't the App's.
    lines.push(`Branch \`${r.branch}\` was pushed to this repo, but the runner couldn't confirm a draft PR from it: look for an open PR from it first. If there is none, open one to publish its work; the ticket can be run again only once the branch is deleted. ${kept}`);
  } else if (unpublished?.pushed === "maybe") {
    lines.push(`Branch \`${r.branch}\` may have reached this repo: the push didn't finish. If it is there, open a draft PR from it to publish its work; the ticket can be run again only once the branch is deleted. ${kept}`);
  } else if (bundleKept(result)) {
    lines.push(`Branch \`${r.branch}\` is in the runner's bare repository; it was not pushed. ${kept}`);
  } else {
    lines.push("The run kept nothing to publish from: it ended before the worker's commits were kept beside its record. The run's record says where it stopped.");
  }
  // A run goes on to the gate when its review did not finish (run.ts): say so in the words the PR body uses.
  const unreviewed = unreviewedLine(r.sessions);
  if (unreviewed !== null) lines.push(unreviewed);
  lines.push(
    result.outcome === null && unpublished?.over
      ? `The run passed the gate, but it was not published: ${unpublished.words}. A person or another holder has acted on the ticket since the run began, so the runner ${unpublished.released === "lost" ? "let go of its claim (its token was gone, so it couldn't release it: the claim ends when its lease does, unless it is someone else's already)" : unpublished.released === "gone" ? "found no such claim in the brain to release" : unpublished.released === "ended" ? "found its claim already ended (by board-sync, an operator, or a take-over)" : unpublished.released ? "released its claim" : "let go of its claim (the release is owed, and retried)"}, ${relabelled === true ? "labelled the ticket for a person" : relabelled === false ? "is to label the ticket for a person (that is owed, and retried)" : "left its labels as they were set"}, and left its state as it is.`
      : result.outcome === null && unpublished !== null
      ? `The run passed the gate, but it was not published: ${unpublished.words}. ${labelSentence(relabelled)}`
      : result.outcome === null
      ? "The run passed the gate — handed over for you to publish from the bundle (this run was not asked to publish)."
      : result.outcome === "env-failure"
        ? pk !== undefined && !pk.ok
          ? "The base's packages couldn't be installed before the work started; the ticket is left for a later run, its approval standing."
          : "An environment step did not answer before the work started; the ticket is left for a later run, its approval standing."
        : `The work could not be completed. ${labelSentence(relabelled)}`,
  );
  return maskTokens(lines.join("\n"));
}

/** Said when a hand-back's Linear write didn't land, so the comment never says the ticket was relabelled when it wasn't. */
const NOT_RELABELLED = "The runner couldn't yet move the ticket to Backlog and label it for a person: that is owed, and retried.";

/**
 * What a hand-back's Linear write came to, for its comment: landed whole (`true`), owed (`false`), or, when step 0's
 * reconcile guarded it by the ticket as a person left it (cut 3b-3a), moved to Backlog alone (`moved`: in a record
 * written before SMD-5000 PR 2a, when it was no longer labelled `agent-ready`), relabelled alone (`labelled`: it was no longer In Progress), or left as it was (`left`).
 */
export type Relabelled = boolean | "moved" | "labelled" | "left";

/** The comment's sentence for what the hand-back's Linear write came to (Relabelled). */
export function labelSentence(r: Relabelled): string {
  if (r === true) return "The ticket is labelled for a person.";
  if (r === false) return NOT_RELABELLED;
  if (r === "moved") return "The ticket is back in Backlog; its labels were left as someone set them.";
  if (r === "labelled") return "The ticket is labelled for a person; its state was left as someone set it.";
  return "Someone moved or relabelled the ticket since, so the runner left it as it is.";
}

/** Settle the release: a released claim's token is deleted; anything else keeps the token and is said owed in the live result. */
function settleRelease(reply: ClaimReply, runnerDir: string, claimId: string, owed: string[]): "released" | "owed" {
  if (reply.kind === "released") {
    deleteToken(claimsDir(runnerDir), claimId);
    return "released";
  }
  owed.push(`release claim ${claimId}: ${claimWhy(reply)}`);
  return "owed";
}

/**
 * A release made before running (a closed ticket, a claim next door), settled as settleRelease does, with a note where
 * the brain had already ended the claim some other way (an operator, board-sync as the ticket closed: claims.ts
 * releaseOf). The brain's release answers such a claim already_released, which settleRelease already counts released;
 * the note is what this adds (review pass 3: pass 2 took it for a 409 the release never sends, CLAIM_RELEASED being
 * renew's and the waiting stamp's alone, migration 115).
 */
function settleBeforeRun(reply: ClaimReply, reason: string, runnerDir: string, claimId: string, owed: string[], notes: string[]): "released" | "owed" {
  if (releaseOf(reply, reason) === "ended") {
    deleteToken(claimsDir(runnerDir), claimId);
    notes.push(`claim ${claimId} had already been ended when the runner released it`);
    return "released";
  }
  return settleRelease(reply, runnerDir, claimId, owed);
}

/**
 * One live run: the brain check, the claim, the move to In Progress, the local run, then, for a run asked to publish
 * that passed the gate, the publish, which ends the run once published or closed; else the hand-back — the release,
 * the ticket to Backlog (relabelled for a person unless the environment failed; a hand-over relabelled alone, its state
 * left), and the comment. A Linear move that fails is recorded owed, not fatal; a release that can't land keeps the
 * token for step 0. Never throws.
 *
 * Then a run that ran has its report kept beside its record (reading.ts, SMD-4091 PR 2): the record as the run left
 * it, with GitHub unread. A report that can't be kept is a note, and changes nothing of how the run ended.
 */
export async function liveRun(input: LiveInput): Promise<LiveResult> {
  // The run's directory, learnt from the run itself; a run that threw gave none, and its record is found by its claim.
  let dir: string | null = null;
  const run: LiveDeps["run"] = async (ri) => {
    const res = await input.deps.run(ri);
    dir = res.dir;
    return res;
  };
  const result = await liveRunInner({ ...input, deps: { ...input.deps, run } });
  if (!result.ran) return result;
  try {
    const at = dir ?? (result.claimId === null ? null : recordOfClaim(input.runInput.state, result.claimId));
    if (at !== null) await keepReading({ state: input.runInput.state, runnerDir: input.deps.runnerDir, dir: at, at: "end", gh: null, now: new Date() });
  } catch (e) {
    // Shown printable: the words may be a parser's, quoting a byte of a record it couldn't read.
    result.notes.push(`the run's report couldn't be kept beside its record: ${shownText(maskTokens(String((e as Error)?.message ?? e)), 200)}`);
  }
  return result;
}

async function liveRunInner(input: LiveInput): Promise<LiveResult> {
  const d = input.deps;
  const ident = input.runInput.ticket.identifier;
  const owed: string[] = [];
  const notes: string[] = [];

  // Step 3 — stable must answer and be stable before a claim (claims.ts). Brain down: no claim, no move; a later tick retries (the label is untouched).
  const ready = await brainReady(d.fetch, input.cfg, d.brainKey);
  if (!ready.ok) {
    return { stage: "brain", claimId: null, outcome: "env-failure", ran: false, handedBack: false, commented: false, released: "n/a", owed, notes, prUrl: null, detail: `stable not ready: ${ready.detail}` };
  }

  // Step 3 — claim before the branch. Not claimed (held, refused, error): stop, having moved nothing.
  const claim = await claimWork(d.fetch, ready.base, d.brainKey, { ticket: ident, ...(input.piece === undefined ? {} : { piece: input.piece }), lease_seconds: input.leaseSeconds, label: input.claimLabel, ...(input.claimBranch === undefined ? {} : { branch: input.claimBranch }) });
  if (claim.kind !== "claimed") {
    return { stage: "claim", claimId: null, outcome: null, ran: false, handedBack: false, commented: false, released: "n/a", owed, notes, prUrl: null, detail: `not claimed: ${claimWhy(claim)}`, claimBlock: claimBlockOf(claim) };
  }
  const claimId = claim.claim.id;
  const token = claim.token;
  writeToken(claimsDir(d.runnerDir), { id: claimId, token, ticket: ident, piece: input.piece ?? null, lease_seconds: input.leaseSeconds });

  // A ticket the brain already records closed still minted a token (claims.ts): release it at once, never run (docs step 3).
  if (claim.ticketClosed) {
    const closedReason = `${ident} is ${claim.ticketClosed.statusType}; claimed and released without running`;
    const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason: closedReason });
    const released = settleBeforeRun(rel, closedReason, d.runnerDir, claimId, owed, notes);
    return { stage: "closed", claimId, outcome: null, ran: false, handedBack: false, commented: false, released, owed, notes, prUrl: null, detail: `ticket closed (${claim.ticketClosed.statusType})` };
  }

  // SMD-5137 PR 3b: the neighbours read again, now the claim holds the ticket. The selection read them before, and a
  // claim next door may have landed since: another session's, or another key's on the candidate the tick tried first.
  // One holding the ticket (a live claim next door, or the ticket no longer known) releases the claim before anything
  // moves, and the tick goes on to its next candidate; the rest go into the worker's brief. A check that can't run holds
  // nothing, as at the selection, and the run's notes and the brief say so.
  const nearRead = (await readNeighbours(d.fetch, input.cfg, d.brainKey, [ident])).get(ident) ?? { notRun: "the neighbours were not read" };
  // As at the selection (SMD-5415, near.ts): a live claim reached through a settled ticket, or the runner's own on a
  // published run, holds nothing; the brief names both.
  const isOwn = await ownClaimsFrom({ state: input.runInput.state, runnerDir: d.runnerDir }, [nearRead], (keys) => readClaims(d.fetch, input.cfg, d.brainKey, keys));
  const near = neighbourVerdict(narrowNeighbours(nearRead, isOwn));
  // A check that couldn't run is the run's note, as at the selection (review pass 1: the brief alone said it).
  notes.push(...near.notes);
  if (near.reasons.length > 0) {
    const nearReason = `${ident}'s neighbours, read again after the claim, hold it (a claim next door, or the ticket not known); claimed and released without running`;
    const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason: nearReason });
    const released = settleBeforeRun(rel, nearReason, d.runnerDir, claimId, owed, notes);
    return { stage: "neighbour", claimId, outcome: null, ran: false, handedBack: false, commented: false, released, owed, notes, prUrl: null, detail: `the read after the claim: ${near.reasons.join("; ")}` };
  }

  // Step 4 — move to In Progress. Best-effort and people-facing: the claim, not the state, holds the work. A failure
  // here is noted, never owed: a hand-back moves the ticket to Backlog anyway, a closed or handed-over run leaves it to
  // the person (step 0 must not re-move such a ticket to In Progress), and a published run tries the move again then.
  const toProgress = await moveToInProgress(d.gql, input.cfg, ident, d.readyLabelId);
  if (!toProgress.ok) notes.push(`couldn't move ${ident} to In Progress (people-facing only): ${toProgress.detail}`);

  // Steps 4-10 — the whole local run on the real claim. run() records failures as outcomes and doesn't throw but for a
  // catastrophic I/O error (its record unwritable); catch that too, so the claim is never left orphaned (SMD-4087's
  // Verify): hand back as a work failure and release.
  let result: RunResult;
  try {
    result = await d.run({ ...input.runInput, claimId, neighbours: briefNeighbours(nearRead, isOwn) });
  } catch (e) {
    const why = maskTokens(String((e as Error)?.message ?? e)).slice(0, 200);
    const reason = `agent-runner errored before finishing: ${why}`;
    const body = (relabelled: boolean): string => `**Agent runner — the run errored before it finished.** ${why}. ${labelSentence(relabelled)} No branch was published.`;
    // Written ahead into the run's record when it can be found and written (cut 3b-3a review pass 2), so step 0 neither
    // hands it back again nor says it stopped; else done from memory, what didn't land said in the result alone.
    const dir = recordOfClaim(input.runInput.state, claimId);
    const ahead = handBackAhead(claimId, ident, "work", reason);
    if (dir !== null && settle(dir, (r) => { r.outcome = "work-failure"; r.endedAt = new Date().toISOString(); r.owed.push(...ahead); r.notes.push(`the run errored: ${why}`); })) {
      const done = await doHandBack(d, ready.base, input.cfg, dir, claimId, token, ident, "work", ahead, body, owed);
      return { stage: "ran", claimId, outcome: "work-failure", ran: true, handedBack: done.handedBack, commented: done.commented, released: done.released, owed, notes, prUrl: null, detail: `run errored: ${why}` };
    }
    const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason });
    // Read as every release is (claims.ts releaseOf): a claim the brain had already ended some other way (board-sync
    // after the ticket closed, an operator, a take-over) leaves the ticket as it is.
    if (releaseOf(rel, reason) === "ended") {
      deleteToken(claimsDir(d.runnerDir), claimId);
      owed.push(`the claim had already been ended, so ${ident} is left as it is`);
      return { stage: "ran", claimId, outcome: "work-failure", ran: true, handedBack: false, commented: false, released: "released", owed, notes, prUrl: null, detail: `run errored: ${why}` };
    }
    const released = settleRelease(rel, d.runnerDir, claimId, owed);
    const back = await handBack(d.gql, input.cfg, { identifier: ident, kind: "work", readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
    if (!back.ok) owed.push(`hand ${ident} back (work): ${back.detail}`);
    const cm = await comment(d.gql, ident, body(back.ok));
    if (!cm.ok) owed.push(`comment on ${ident}: ${cm.detail}`);
    return { stage: "ran", claimId, outcome: "work-failure", ran: true, handedBack: back.ok, commented: cm.ok, released, owed, notes, prUrl: null, detail: `run errored: ${why}` };
  }

  // Steps 8-9 — a run asked to publish, that passed the gate: the reads before a publish, the confirming renewal, the
  // push of the gated commit and the draft PR (publish.ts). A published run keeps its claim, now at a week's lease, and
  // its ticket In Progress, its record open for step 0's reconcile. A ticket closed before its publish is left as the
  // person left it. A publish a retry may mend is left owed, its claim held, for step 0 to retry from the record, once
  // step 0 runs (`stepZero`, cut 3b-3c). Anything else short of a PR is handed back below, what stopped it said in the
  // runner's own words:
  // the publish's `reason` can carry other people's text (a claim label, a branch name), so it goes to the run's record
  // alone (docs, 3b-2b). A final stop that is someone's act (`acted`) is handed over: relabelled for a person, its state
  // left as that person or holder left it; any other is handed back to Backlog.
  let unpublished: Unpublished | null = null;
  let stoppedRes: PublishResult | null = null;
  const pub = d.publish;
  // Its step says so before anything goes to GitHub: a runner that stops during the publish leaves a record step 0
  // knows not to hand back blind, since its branch or PR may be there (cut 3b-3a review pass 1). With it, in the same
  // write, what a retry needs that the run has only in memory, the PR body kept beside the record first (cut 3b-3c). A
  // record that can't say so publishes nothing: the pass is handed back below instead. A body that can't be built is
  // the runner's own error, said so, with nothing sent.
  const prep = pub && result.outcome === null && result.publishable !== null ? preparePublish(pub, input, result, toProgress.ok) : null;
  if (prep && !prep.ok) {
    stoppedRes = { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: true, closed: false, acted: false, unsent: false, workflow: false, step: "error", reason: prep.reason };
    unpublished = { words: stopWords(stoppedRes), pushed: "no", over: false, released: false };
    note(result.dir, `publish: ${maskTokens(prep.reason).slice(0, 2000)}`);
  }
  // A body that can't be kept beside the record stops the publish as the runner's own error, nothing sent (review pass 1).
  const bodyKept = pub && prep?.ok ? keepBody(result.dir, prep.body) : false;
  if (pub && prep?.ok && !bodyKept) {
    stoppedRes = { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: true, closed: false, acted: false, unsent: false, workflow: false, step: "error", reason: "the PR body couldn't be kept beside the run's record" };
    unpublished = { words: stopWords(stoppedRes), pushed: "no", over: false, released: false };
    note(result.dir, `publish: ${stoppedRes.reason}`);
  }
  if (pub && prep?.ok && bodyKept && settle(result.dir, (r) => { r.step = "publish"; r.publishInput = prep.input; r.publishTries = 1; })) {
    const res = await publishWith(pub, d, ready.base, { dir: result.dir, ticket: ident, claimId, token, branch: result.record.branch, head: result.publishable!.head, startedAt: result.record.startedAt, input: prep.input, body: prep.body });
    note(result.dir, `publish: ${maskTokens(res.reason).slice(0, 2000)}`);
    if (res.published) {
      const recordOwed: OwedStep[] = [...res.owed];
      // The ticket stays In Progress while its PR is open, so a move that didn't land at the claim is tried again now,
      // and owed if it fails again: on this path no hand-back to Backlog supersedes it.
      if (!toProgress.ok) {
        const again = await moveToInProgress(d.gql, input.cfg, ident, d.readyLabelId);
        if (again.ok) notes.splice(0, notes.length, ...notes.filter((n) => !n.startsWith(`couldn't move ${ident} to In Progress`)));
        else recordOwed.push(owedStep("move", `move ${ident} to In Progress: ${again.detail}`, { to: "In Progress" }));
      }
      owed.push(...recordOwed.map((o) => `${o.kind}: ${o.why}`));
      // The outcome stays unset: the run isn't settled until step 0's reconcile reads its PR (a record with an outcome
      // and nothing owed is finished, and a finished record is never reconciled). The PR's number is written too, if
      // publish.ts's own write of it failed (else step 0 would find the PR again and owe its link once more). publish.ts
      // owes the link's comment in the record itself, so it isn't owed twice; once said, its owing comes off, though
      // publish.ts's own removal didn't land (review pass 3).
      const isLink = (o: OwedStep): boolean => o.kind === "comment" && o.about === "pr-link";
      settle(result.dir, (r) => {
        if (r.pr === null && res.prNumber !== null) r.pr = res.prNumber;
        // The move to In Progress is made or owed here, once: step 0 owes it only for a record this write never reached
        // (cut 3b-3c review pass 3).
        r.publishMoved = true;
        if (res.commented) r.owed = r.owed.filter((o) => !isLink(o));
        r.owed.push(...recordOwed.filter((o) => !(isLink(o) && r.owed.some(isLink))));
      });
      return { stage: "published", claimId, outcome: "published", ran: true, handedBack: false, commented: res.commented, released: "held", owed, notes, prUrl: res.prUrl, detail: `published: draft PR #${res.prNumber}` };
    }
    if (res.handToPerson && res.closed) {
      // Closed or deleted before its publish, at the check or the renewal, both before the push: nothing was pushed,
      // and the ticket is the person's as they left it. No Linear write; the claim alone is released.
      // Written ahead, as every hand-back is (cut 3b-3a review pass 2): the outcome and the release owed first.
      const closedReason = cut(`agent-runner: ${ident} was closed or deleted before publishing (run ${result.record.run}); nothing was pushed, and the ticket is left as it was`);
      const ahead = handBackAhead(claimId, ident, null, closedReason, false);
      if (!settleEnd(result.dir, "no-op", ahead, res)) {
        owed.push(`the run's record couldn't be written, so its claim wasn't released now: it is left held for step 0`);
        return { stage: "ran", claimId, outcome: "no-op", ran: true, handedBack: false, commented: false, released: "owed", owed, notes, prUrl: null, detail: "not published: the ticket was closed before publishing; the run's record couldn't be written" };
      }
      const done = await doHandBack(d, ready.base, input.cfg, result.dir, claimId, token, ident, null, ahead, null, owed);
      return { stage: "ran", claimId, outcome: "no-op", ran: true, handedBack: false, commented: false, released: done.released, owed, notes, prUrl: null, detail: "not published: the ticket was closed before publishing" };
    }
    const pushed: Unpublished["pushed"] = res.pushed ? "yes" : res.step === "push" && !res.handToPerson && !res.unsent ? "maybe" : "no";
    // A publish a retry may mend (its result owes a `publish`, nobody's act) is left owed once step 0 runs (`stepZero`,
    // cut 3b-3c): its claim held at the day's lease the renewal set, its ticket In Progress, its record open with what
    // stopped it, for step 0 to retry from the record, up to a cap. A record that can't be written then is handed back
    // below instead.
    if (d.stepZero && !res.handToPerson && res.owed.some((o) => o.kind === "publish")) {
      const kept = settle(result.dir, (r) => {
        r.owed.push(...res.owed);
        r.stop = { step: res.step, final: false, acted: false, pushed: res.pushed, unsent: res.unsent };
        if (pushed !== "no") r.pushed = pushed;
        // A try that stopped before its push is uncounted, as step 0's are, its stall's start and last stop kept
        // (review passes 4, 5).
        if (res.step === "precheck" || res.step === "renew") {
          r.publishTries = 0;
          r.publishStalledSince = r.publishStalledLast = new Date().toISOString();
        }
      });
      if (kept) {
        owed.push(...res.owed.map((o) => `${o.kind}: ${o.why}`));
        return { stage: "owed", claimId, outcome: null, ran: true, handedBack: false, commented: false, released: "held", owed, notes, prUrl: null, detail: `publish owed at its ${res.step} step, for step 0 to retry, its claim held` };
      }
    }
    // Any other publish short of a PR, final, or owed with its record unwritable, is handed back as a work failure, never
    // an environment failure: with the label kept, a lasting outage would rerun the ticket at every tick (docs, 3b-2b). A
    // push that landed, or one that may have (it threw, or failed in a way a retry could mend, once the push had run), is
    // said so: its branch blocks the ticket's next run until a person deletes it (a PR from it publishes the work, and
    // leaves it there). A push that stopped before it ran (`unsent`: no token, or the bare repository's config unread)
    // reached nothing.
    unpublished = { words: stopWords(res), pushed, over: res.handToPerson && res.acted, released: false };
    stoppedRes = res;
    settle(result.dir, (r) => { if (pushed !== "no") r.pushed = pushed; });
  }

  // The hand-back (docs, "On a failure"): release the claim first, so it is never held longer than it must be
  // (SMD-4087's "never an orphaned claim"), then the Linear write and the comment. Env failure keeps the label and moves
  // the state alone; a pass or a work failure moves to Backlog and relabels for a person; a hand-over relabels alone.
  // Each takes `agent-ready` off but the env failure's, so no tick takes the ticket again. No re-select race: the ticket
  // stays In Progress until the Linear write, and runs are serial (decision 7).
  const where = unpublished?.pushed === "yes"
    ? `branch ${result.record.branch} pushed to GitHub, a draft PR from it unconfirmed`
    : unpublished?.pushed === "maybe"
      ? `branch ${result.record.branch} may have reached GitHub, no draft PR opened`
      : bundleKept(result) ? `branch ${result.record.branch} in the bare repository, not pushed` : "nothing kept to publish from";
  const said = unpublished !== null ? `passed the gate but was not published (${unpublished.words})` : (result.outcome ?? "passed the gate");
  const reason = cut(`agent-runner ${said} — run ${result.record.run}, ${where}${unpublished?.over ? "; its state is left as it is" : ""}`);
  const kind: "work" | "env" | "label" = result.outcome === "env-failure" ? "env" : unpublished?.over ? "label" : "work";
  const outcome: Outcome = unpublished !== null ? (unpublished.over ? "handed-over" : "work-failure") : (result.outcome ?? "passed");
  // Written ahead (cut 3b-3a review passes 1 and 2): the whole hand-back is owed in the run's record, with its outcome,
  // before any of it is tried, and each step comes off as it lands. A runner that stops partway (a crash, a sleep, a
  // reboot) leaves exactly what is still owed, so step 0 finishes the hand-back. A step that lands just before a stop
  // may be tried once more (a second comment, at worst). A record that can't be written gets none of it now: the claim
  // stays held, its token kept, and step 0 hands the run back once it can write.
  const ahead = handBackAhead(claimId, ident, kind, reason);
  const wrote = unpublished !== null || result.outcome === null ? settleEnd(result.dir, outcome, ahead, stoppedRes, unpublished !== null) : settle(result.dir, (r) => { r.owed.push(...ahead); });
  if (!wrote) {
    owed.push(`the run's record couldn't be written, so nothing was handed back now: its claim is left held for step 0`);
    return { stage: "ran", claimId, outcome, ran: true, handedBack: false, commented: false, released: "owed", owed, notes, prUrl: null, detail: "the run's record couldn't be written", ...installField(result) };
  }
  const done = await doHandBack(d, ready.base, input.cfg, result.dir, claimId, token, ident, kind, ahead, (relabelled, released) => {
    if (unpublished !== null) unpublished.released = released;
    return handbackComment(result, unpublished, relabelled);
  }, owed);
  return { stage: "ran", claimId, outcome, ran: true, handedBack: done.handedBack, commented: done.commented, released: done.released, owed, notes, prUrl: null, detail: unpublished !== null ? `not published: ${unpublished.words}` : `ran: ${result.outcome ?? "gate passed"}`, ...installField(result) };
}

/** `installFailed` for a LiveResult, when the run's install failed. */
const installField = (result: Pick<RunResult, "outcome" | "record">): { installFailed?: string } => {
  const why = installFailedOf(result);
  return why === undefined ? {} : { installFailed: why };
};

/** The directory of the run record that names `claimId`, or null when none can be read. */
function recordOfClaim(state: string, claimId: string): string | null {
  for (const run of listRuns(state).runs) {
    try {
      if (readRecord(runDir(state, run)).claimId === claimId) return runDir(state, run);
    } catch {
      // Not this one.
    }
  }
  return null;
}

/** A hand-back's steps, written ahead into the run's record: the release with its reason, the Linear write by kind (a move and a relabel, a move alone, a relabel alone), and the comment. */
function handBackAhead(claimId: string, ident: string, kind: "work" | "env" | "label" | null, reason: string, withComment = true): OwedStep[] {
  return [
    owedStep("release", `release claim ${claimId}`, { reason }),
    ...(kind === "work" || kind === "env" ? [owedStep("move", `hand ${ident} back (${kind})`, { to: "Backlog" })] : []),
    ...(kind === "work" || kind === "label" ? [owedStep("label", `hand ${ident} back (${kind}): relabel for a person`)] : []),
    ...(withComment ? [owedStep("comment", `comment on ${ident}`)] : []),
  ];
}

/**
 * Do a hand-back whose steps are written ahead (handBackAhead) in the record at `dir`: the release first, then the
 * Linear write, then the comment, each taken off the record as it lands, so a stop between two leaves exactly the rest
 * owed (a move and a relabel come off in one write, as they land in one). `body` says the comment, told whether the
 * Linear write landed and whether the claim was released. What didn't land is said in `owed` for the live result, and
 * stays owed in the record. A claim the brain had already ended some other way (board-sync after its ticket closed, an
 * operator, a take-over: claims.ts releaseOf) takes the rest of the hand-back with it, the ticket left as it is.
 */
async function doHandBack(d: LiveDeps, base: string, cfg: Config, dir: string, claimId: string, token: string, ident: string, kind: "work" | "env" | "label" | null, ahead: OwedStep[], body: ((relabelled: boolean, released: boolean) => string) | null, owed: string[]): Promise<{ released: "released" | "owed"; handedBack: boolean; commented: boolean }> {
  const landed = (ks: OwedStep["kind"][], also: (r: RunRecord) => void = () => {}): boolean =>
    settle(dir, (r) => {
      r.owed = r.owed.filter((o) => !(ks.includes(o.kind) && ahead.some((a) => a.kind === o.kind && a.why === o.why && a.at === o.at)));
      also(r);
    });
  const step = ahead.find((a) => a.kind === "release");
  const reason = step?.reason ?? `agent-runner run on ${ident}`;
  const rel = await releaseClaim(d.fetch, base, d.brainKey, { id: claimId, token, reason });
  const whose = releaseOf(rel, reason);
  // The token is deleted only once the record says how the claim ended (cut 3b-3b review pass 4, as step 0's own
  // releases): deleted first, a record write that failed would read in step 0 as the runner's release landing.
  if (whose === "ended") {
    const wrote = landed(["release", "move", "label", "comment"], (r) => {
      r.claimEnd = "ended";
      r.notes.push(`the claim had already been ended (board-sync after ${ident} closed, an operator, or a take-over), so the hand-back was dropped: the ticket is left as it is`);
    });
    if (wrote) deleteToken(claimsDir(d.runnerDir), claimId);
    owed.push(`the claim had already been ended, so ${ident} is left as it is`);
    return { released: "released", handedBack: false, commented: false };
  }
  const released: "released" | "owed" = whose === "released" ? "released" : "owed";
  if (released === "released") {
    if (landed(["release"], (r) => { r.claimEnd = "released"; })) deleteToken(claimsDir(d.runnerDir), claimId);
  } else owed.push(`release claim ${claimId}: ${claimWhy(rel)}`);
  let back: { ok: boolean } = { ok: true };
  if (kind !== null) {
    const b = await handBack(d.gql, cfg, { identifier: ident, kind, readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
    back = b;
    if (b.ok) landed(["move", "label"]);
    else owed.push(`hand ${ident} back (${kind}): ${b.detail}`);
  }
  let commented = false;
  if (body !== null) {
    const cm = await comment(d.gql, ident, body(back.ok, released === "released"));
    commented = cm.ok;
    if (cm.ok) landed(["comment"]);
    else owed.push(`comment on ${ident}: ${cm.detail}`);
  }
  return { released, handedBack: kind !== null && back.ok, commented };
}

/**
 * A publish that stopped short of a PR, in the runner's words: whether its branch reached GitHub by then (`yes`; `maybe`
 * when the push threw or failed in a way a retry could mend, once the push had run; `no`, a push refused for good or
 * one that never started, `unsent`), whether the run was handed over (`over`: a person or another holder acted, so the
 * ticket is relabelled for a person and its state left as it is) rather than handed back to Backlog, and whether its
 * claim's release landed before the comment was written.
 *
 * `released`: the claim released (true), its release owed (false), not releasable, its token gone (`lost`, cut 3b-3c
 * review pass 2), found already ended by someone else (`ended`, review pass 3), or not in the brain (`gone`, review
 * pass 4).
 */
export type Unpublished = { words: string; pushed: "yes" | "maybe" | "no"; over: boolean; released: boolean | "lost" | "ended" | "gone" };

/** An owed step for the run's record, its words masked of tokens and cut short; a move's target, a release's reason and whether its hand-back stands, a branch's commit and a comment's kind kept whole beside them. */
export function owedStep(kind: OwedStep["kind"], why: string, extra: Pick<OwedStep, "to" | "reason" | "stands" | "sha" | "about"> = {}): OwedStep {
  return { kind, why: maskTokens(why).slice(0, 300), at: new Date().toISOString(), ...extra };
}

/**
 * Settle a run's record as ended, with what is still owed: finished only once nothing is (record.ts isFinished). The
 * stop that ended a publish is kept (`stop`): an owed comment is rebuilt from it in the runner's words, never from the
 * publish's own reason.
 */
function settleEnd(dir: string, outcome: Outcome, owedSteps: OwedStep[], res: PublishResult | null = null, published = true): boolean {
  return settle(dir, (r) => {
    // A pass not asked to publish ends at its gate, where run() left its step.
    if (published) r.step = "publish";
    r.outcome = outcome;
    r.endedAt = new Date().toISOString();
    r.owed.push(...owedSteps);
    if (res !== null) r.stop = { step: res.step, final: res.handToPerson, acted: res.acted, pushed: res.pushed, unsent: res.unsent, ...(res.workflow ? { workflow: true as const } : {}) };
  });
}

/** A release reason cut to the brain's bound (release_claim refuses past 500 characters), on code points. */
export const cut = (s: string): string => {
  const cps = [...s];
  return cps.length > REASON_MAX ? `${cps.slice(0, REASON_MAX - 1).join("")}…` : s;
};

/** Add a note to the run's record; a record that can't be written loses the note, never the run's outcome. */
function note(dir: string, text: string): void {
  try {
    updateRecord(dir, (r) => { r.notes.push(text); });
  } catch {
    // The record is the run's own; the live result still says what happened.
  }
}

/** Change the run's record, true once it is written; a record that can't be written is left for step 0's reconcile. */
function settle(dir: string, f: Parameters<typeof updateRecord>[1]): boolean {
  try {
    updateRecord(dir, f);
    return true;
  } catch {
    // As note(): the caller that writes ahead reads the false, and leaves the effects to step 0.
    return false;
  }
}

/**
 * What stopped a publish, in the runner's own words: where it stopped (`step`), whether a retry could have mended it,
 * at a final stop at the check or the renewal, whether it was someone's act (`acted`), and, at a final stop at the
 * push, whether GitHub refused a workflow change `main` made since the run's base (`workflow`, SMD-5306).
 */
export function stopWords(res: PublishResult, triesRanOut = false): string {
  const final = res.handToPerson;
  // A stop a retry may mend reaches a hand-back once step 0's tries ran out or its stall reached its bound
  // (`triesRanOut`, cut 3b-3c); before step 0 runs, or with its record unwritable, after the one try (review pass 2).
  const later = triesRanOut ? "the runner's tries didn't get it done, so the ticket comes back to a person" : "it couldn't be done now, so the ticket comes back to a person";
  switch (res.step) {
    case "error":
      return "the publish stopped on an error in the runner";
    case "precheck":
      return final ? (res.acted ? "a check before publishing found the ticket or its work changed since the run began" : "a check before publishing couldn't confirm the ticket as the run left it (a limit or a read of the runner's)") : `the checks before publishing couldn't be read: ${later}`;
    case "renew":
      return final ? (res.acted ? "another claim holds the work, or the claim was ended, before publishing" : "the claim's renewal before publishing didn't confirm it: the brain refused it, or couldn't say who claimed the work meanwhile") : `the claim's renewal before publishing didn't land: ${later}`;
    case "push":
      // GitHub reads a new branch against `main` as it is now, so a workflow `main` changed since the run's base reads
      // as the branch's change, which the App may not make (SMD-5306). Nothing reached GitHub.
      if (final && res.workflow) return "GitHub refused the push: `main` changed a workflow file since the run's base, which the runner's App may not write. A person can publish the branch with `main` merged in";
      if (final) return "the push was refused (by GitHub, or by the runner's own checks)";
      // Stopped before the push ran (no token, the bare repository's config unread): nothing can have reached GitHub.
      return res.unsent ? `the push couldn't start, so nothing reached GitHub: ${later}` : `the push didn't complete, and may have reached GitHub: ${later}`;
    case "pr":
      return final ? "the branch was pushed, but the draft PR was refused" : `the branch was pushed, but the draft PR couldn't be confirmed: ${later}`;
    case "done":
      return "the publish stopped after its PR opened";
  }
}

/** What a publish needs that the run has only in memory (cut 3b-3c), kept in its record (`publishInput`), and its PR body. */
type Prepared = { ok: true; body: string; input: NonNullable<RunRecord["publishInput"]> } | { ok: false; reason: string };

/**
 * Build a passed run's PR body and what a retry of its publish needs (cut 3b-3c): the brief's title and description,
 * where the move to In Progress left the ticket, the claim's piece and its day's lease. The body is built once, here,
 * and kept beside the record, so a retry publishes what this run built. Never throws: a body that can't be built is a
 * reason.
 */
function preparePublish(pub: LivePublish, input: LiveInput, result: RunResult, movedToProgress: boolean): Prepared {
  const p = result.publishable!;
  const r = result.record;
  const t = input.runInput.ticket;
  try {
    const body = buildPrBody({
      ticket: t.identifier, branch: r.branch, base: p.base, runBase: p.base !== r.base ? r.base : null, diffStat: p.diffStat,
      gate: r.gate ?? { pass: true, failed: [], ciCheckFiles: [] }, sessions: r.sessions,
      workerReport: p.workerReport, resume: p.resume, resumeReport: p.resumeReport, addressed: p.addressed, openFindings: p.openFindings,
      installed: p.installed, checks: p.checks, checksOmitted: p.checksOmitted, suites: p.suites, reviewUnread: p.reviewUnread,
      hostPaths: [...hostPathList([[result.dir, "<run>"]], realOrNull), ...input.runInput.deps.hostPaths],
      hostUser: input.runInput.deps.hostUser, hostNames: input.runInput.deps.hostNames,
    }, pub.scanSecrets);
    const leftIn: LeftIn = movedToProgress ? IN_PROGRESS.name : "unknown";
    return { ok: true, body, input: { title: t.title, description: t.description, leftIn, piece: input.piece ?? null, leaseSeconds: input.leaseSeconds } };
  } catch (e) {
    return { ok: false, reason: `building the PR body threw: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}` };
  }
}

/** Keep a run's PR body beside its record, never through a link; false when it can't be written. */
function keepBody(dir: string, body: string): boolean {
  try {
    writeNoFollow(prBodyFile(dir), body);
    return true;
  } catch {
    return false;
  }
}

/** What a publish takes from the run (cut 3b-3c): its record's facts, its claim's token, what it kept to publish, and its PR body. */
export type PublishArgs = { dir: string; ticket: string; claimId: string; token: string; branch: string; head: string; startedAt: string; input: NonNullable<RunRecord["publishInput"]>; body: string };

/**
 * Publish a passed run (docs steps 8-9) through publish.ts, with the check before a publish bound to the brief's text,
 * where the move left the ticket and the run's own work (its claim, branch, commit, PR and start). The live run's first
 * try and step 0's retries (reconcile.ts) both publish through it, from the same inputs. Never throws: a throw in the
 * wiring is the runner's own error (`step` `error`), handed to a person.
 */
export async function publishWith(pub: LivePublish, d: Pick<LiveDeps, "fetch" | "gql" | "brainKey" | "runnerDir">, base: string, a: PublishArgs): Promise<PublishResult> {
  try {
    const own: OwnWork = { claimId: a.claimId, branch: a.branch, head: a.head, bot: pub.botLogin, since: a.startedAt, dir: a.dir };
    const briefed: Briefed = { identifier: a.ticket, title: a.input.title, description: a.input.description };
    const deps: PublishDeps = { github: pub.github, fetch: d.fetch, base, brainKey: d.brainKey, runnerDir: d.runnerDir, gql: d.gql };
    return await (pub.publish ?? publish)({
      dir: a.dir, ticket: a.ticket, claimId: a.claimId, token: a.token, piece: a.input.piece,
      leaseDaySeconds: a.input.leaseSeconds, leaseWeekSeconds: LEASE_WEEK,
      branch: a.branch, commit: a.head, baseBranch: pub.baseBranch,
      title: prTitle(a.ticket, a.input.title), body: a.body,
      precheck: () => pub.precheck({ briefed, leftIn: a.input.leftIn, own }),
    }, deps);
  } catch (e) {
    return { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: true, closed: false, acted: false, unsent: false, workflow: false, step: "error", reason: `the publish threw: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}` };
  }
}
