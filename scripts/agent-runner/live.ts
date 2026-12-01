/**
 * live.ts — the live run (SMD-4087 cut 2c-3; docs/agent-runner.md, "A run, step by step" steps 3-4 and the hand-back,
 * decision 12). It wraps cut 2b's local run (run.ts) with the outward steps the earlier cuts built but did not yet call:
 * the real claim (claims.ts) before the run, the ticket's move to In Progress at the claim and back to Backlog on the
 * hand-back (board.ts), the hand-back's Linear comment, and the claim's release.
 *
 * A run asked to publish (cut 3b-2b, `LivePublish`) that passes the gate publishes it (publish.ts, steps 8-9): the
 * reads before a publish, the confirming renewal, the push of the gated commit and the draft PR. A published run keeps
 * its claim, at a week's lease, and its ticket In Progress, for step 0's reconcile (cut 3b-3). A ticket closed before
 * its publish has its claim released and is left as the person left it. A publish that stops short of a PR, owed or
 * final, is handed back as a work failure until cut 3b-3 retries an owed one, what stopped it said in the runner's own
 * words (the publish's own reason can carry other people's text, so it goes to the run's record alone).
 *
 * Every other run — a pass not asked to publish included — ends with the claim released and the ticket back in
 * Backlog, so nothing is left held; a run that kept the worker's bundle has its branch in the runner's bare repository,
 * and the hand-back comment names it only then (SMD-4516). A pass or a work failure relabels the ticket for a person;
 * only an environment failure keeps the `agent-ready` label, so a later tick can retry.
 *
 * It takes the claim client, the Linear client, run() and the publish through injected deps, as run.ts takes its
 * sessions, so the self-check (live-check.ts) drives the whole wiring offline: a stubbed fetch for claims.ts, a stubbed
 * GraphQL client for board.ts, a stub run() that returns each outcome, and a stub publish that answers each way. The
 * real publish wiring (the App's client, the reads before a publish) is live-run.ts's `--publish` (cut 3b-2b-2).
 */

import { brainReady, claimsDir, claimWork, deleteToken, releaseClaim, writeToken, type ClaimReply } from "./claims.ts";
import { comment, handBack, IN_PROGRESS, moveToInProgress } from "./board.ts";
import type { Config, Fetch } from "./facts.ts";
import type { ScanSecrets } from "./gate.ts";
import type { Gql } from "../../db/linear-api.ts";
import { existsSync } from "node:fs";
import type { Briefed, LeftIn, OwnWork } from "./precheck.ts";
import { buildPrBody, prTitle, unreviewedLine, type PublishInput, type PublishResult } from "./publish.ts";
import { bundleFile, diffFile, updateRecord, type Outcome } from "./record.ts";
import { BOUND_WORDS } from "./size.ts";
import type { RunInput, RunResult } from "./run.ts";
import { maskTokens } from "./text.ts";

/** What the live run takes from its environment, so the self-check can stand in for all of it. */
export type LiveDeps = {
  /** The hermetic fetch claims.ts uses (SAFE_REQUEST): the brain check, the claim and the release. */
  fetch: Fetch;
  /** The Linear client board.ts uses: the In Progress / Backlog moves and the hand-back comment. */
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
};

/** What a run asked to publish takes besides the live run's own deps (cut 3b-2b; docs steps 8-9). */
export type LivePublish = {
  /** publish.ts `publish` over the App's client, the claim client and Linear, injected so the self-check stubs it. */
  publish: (input: PublishInput) => Promise<PublishResult>;
  /** The reads before a publish (precheck.ts `prePublishCheck`), bound to its readers. */
  precheck: (input: { briefed: Briefed; leftIn: LeftIn; own: OwnWork }) => Promise<{ ok: true } | { ok: false; reason: string; closed?: true }>;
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
  runInput: Omit<RunInput, "claimId">;
  cfg: Config;
  deps: LiveDeps;
};

/** How far the live run got, and what it left owed for step 0 to retry (docs, "A step that can't be done now"). */
export type LiveResult = {
  /** `brain`: stable wasn't ready, no claim made. `claim`: not claimed (held or refused), nothing moved. `closed`: the ticket was closed, claimed then released without running. `ran`: run() ran and the ticket was handed back (or, closed before its publish, left as the person left it). `published`: the run's draft PR is open and its claim held. */
  stage: "brain" | "claim" | "closed" | "ran" | "published";
  claimId: string | null;
  outcome: Outcome | null;
  ran: boolean;
  handedBack: boolean;
  commented: boolean;
  /** `held`: the run published, and its claim holds for the open PR (at a week's lease). */
  released: "released" | "owed" | "held" | "n/a";
  /** The draft PR's URL, once published. */
  prUrl: string | null;
  /** Steps that couldn't be done now (the hand-back move, the comment, the release): step 0 retries each; a release left owed keeps its token. */
  owed: string[];
  /** People-facing notes that are NOT retried — a failed move to In Progress, which the hand-back to Backlog supersedes. */
  notes: string[];
  detail: string;
};

/** A short word for a claim reply the live run couldn't claim through, never a token. */
function claimWhy(reply: ClaimReply): string {
  if (reply.kind === "work-claimed") return `held by ${reply.heldBy.map((h) => `${h.holder}${h.ownKey ? " (your own key)" : ""}`).join(", ") || "another claim"}`;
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
export const bundleKept = (result: RunResult): boolean => existsSync(bundleFile(result.dir));

/**
 * A clean, value-safe hand-back comment from the run's own computed fields — never the sessions' model text, and never
 * a publish's own reason, which can carry other people's text (docs, "What the runner publishes", 3b-2b). `unpublished`
 * is a run asked to publish whose publish stopped short of a PR, said in the runner's words.
 */
export function handbackComment(result: RunResult, unpublished: Unpublished | null = null): string {
  const r = result.record;
  const head = result.outcome === null ? (unpublished !== null ? "passed the gate, not published" : "passed the gate") : result.outcome === "env-failure" ? "an environment failure" : "a work failure";
  const lines = [`**Agent runner — ${head}.**`, "", `Run \`${r.run}\`, ended at step \`${r.step}\`.`];
  if (r.gate) lines.push(r.gate.pass ? "Gate: passed, no check failed." : `Gate: failed — ${r.gate.failed.join(", ") || "see the record"}.`);
  // A run ended over a bound before its review: the bound in the runner's own words, never the note's file names
  // (SMD-4635).
  if (r.bound) lines.push(`Bounds: the worker's branch was over the runner's bounds — ${Object.hasOwn(BOUND_WORDS, r.bound) ? BOUND_WORDS[r.bound] : "see the record"}.`);
  const sessions = r.sessions
    .map((s) => `${s.role} ${s.turns ?? "?"} turns${s.costUsd !== null ? ` $${s.costUsd.toFixed(2)}` : ""}${s.ended !== "result" ? ` (ended ${s.ended})` : ""}`)
    .join("; ");
  if (sessions) lines.push(`Sessions: ${sessions}.`);
  // Say only what the run left (SMD-4516): the branch where the kept bundle shows it, else that nothing was kept.
  const kept = `The bundle${existsSync(diffFile(result.dir)) ? " and diff are" : " is"} kept with the run's record.`;
  if (unpublished?.pushed) {
    lines.push(`Branch \`${r.branch}\` was pushed to this repo, but no draft PR was opened from it. ${kept}`);
  } else if (bundleKept(result)) {
    lines.push(`Branch \`${r.branch}\` is in the runner's bare repository; it was not pushed. ${kept}`);
  } else {
    lines.push("The run kept nothing to publish from: it ended before the worker's commits were kept beside its record. The run's record says where it stopped.");
  }
  // A run goes on to the gate when its review did not finish (run.ts): say so in the words the PR body uses.
  const unreviewed = unreviewedLine(r.sessions);
  if (unreviewed !== null) lines.push(unreviewed);
  lines.push(
    result.outcome === null && unpublished !== null
      ? `The run passed the gate, but it was not published: ${unpublished.words}. The ticket is labelled for a person.`
      : result.outcome === null
      ? "The run passed the gate — handed over for you to publish from the bundle (this run was not asked to publish)."
      : result.outcome === "env-failure"
        ? "An environment step did not answer before the work started; the label is kept so a later run can take it."
        : "The work could not be completed; the ticket is labelled for a person.",
  );
  return maskTokens(lines.join("\n"));
}

/** Settle the release: a released claim's token is deleted; anything else keeps the token and is recorded owed for step 0. */
function settleRelease(reply: ClaimReply, runnerDir: string, claimId: string, owed: string[]): "released" | "owed" {
  if (reply.kind === "released") {
    deleteToken(claimsDir(runnerDir), claimId);
    return "released";
  }
  owed.push(`release claim ${claimId}: ${claimWhy(reply)}`);
  return "owed";
}

/**
 * One live run: the brain check, the claim, the move to In Progress, the local run, then the hand-back — the ticket to
 * Backlog (relabelled for a person unless the environment failed), the comment, and the release. A Linear move that
 * fails is recorded owed, not fatal; a release that can't land keeps the token for step 0. Never throws.
 */
export async function liveRun(input: LiveInput): Promise<LiveResult> {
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
  const claim = await claimWork(d.fetch, ready.base, d.brainKey, { ticket: ident, ...(input.piece === undefined ? {} : { piece: input.piece }), lease_seconds: input.leaseSeconds, label: input.claimLabel });
  if (claim.kind !== "claimed") {
    return { stage: "claim", claimId: null, outcome: null, ran: false, handedBack: false, commented: false, released: "n/a", owed, notes, prUrl: null, detail: `not claimed: ${claimWhy(claim)}` };
  }
  const claimId = claim.claim.id;
  const token = claim.token;
  writeToken(claimsDir(d.runnerDir), { id: claimId, token, ticket: ident, piece: input.piece ?? null, lease_seconds: input.leaseSeconds });

  // A ticket the brain already records closed still minted a token (claims.ts): release it at once, never run (docs step 3).
  if (claim.ticketClosed) {
    const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason: `${ident} is ${claim.ticketClosed.statusType}; claimed and released without running` });
    const released = settleRelease(rel, d.runnerDir, claimId, owed);
    return { stage: "closed", claimId, outcome: null, ran: false, handedBack: false, commented: false, released, owed, notes, prUrl: null, detail: `ticket closed (${claim.ticketClosed.statusType})` };
  }

  // Step 4 — move to In Progress. Best-effort and people-facing: the claim, not the state, holds the work, and the run
  // ends by moving the ticket to Backlog anyway — so a failure here is noted, never owed (step 0 must not re-move a
  // handed-back ticket to In Progress).
  const toProgress = await moveToInProgress(d.gql, input.cfg, ident);
  if (!toProgress.ok) notes.push(`couldn't move ${ident} to In Progress (people-facing only): ${toProgress.detail}`);

  // Steps 4-10 — the whole local run on the real claim. run() records failures as outcomes and doesn't throw but for a
  // catastrophic I/O error (its record unwritable); catch that too, so the claim is never left orphaned (SMD-4087's
  // Verify) before cut 3's reconcile exists — hand back as a work failure and release.
  let result: RunResult;
  try {
    result = await d.run({ ...input.runInput, claimId });
  } catch (e) {
    const why = maskTokens(String((e as Error)?.message ?? e)).slice(0, 200);
    const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason: `agent-runner errored before finishing: ${why}` });
    const released = settleRelease(rel, d.runnerDir, claimId, owed);
    const back = await handBack(d.gql, input.cfg, { identifier: ident, kind: "work", readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
    if (!back.ok) owed.push(`hand ${ident} back (work): ${back.detail}`);
    const cm = await comment(d.gql, ident, `**Agent runner — the run errored before it finished.** ${why}. The ticket is labelled for a person; no branch was published.`);
    if (!cm.ok) owed.push(`comment on ${ident}: ${cm.detail}`);
    return { stage: "ran", claimId, outcome: "work-failure", ran: true, handedBack: back.ok, commented: cm.ok, released, owed, notes, prUrl: null, detail: `run errored: ${why}` };
  }

  // Steps 8-9 — a run asked to publish, that passed the gate: the reads before a publish, the confirming renewal, the
  // push of the gated commit and the draft PR (publish.ts). A published run keeps its claim, now at a week's lease, and
  // its ticket In Progress. A ticket closed before its publish is left as the person left it. Anything else short of a
  // PR is handed back below as a work failure, what stopped it said in the runner's own words: the publish's `reason`
  // can carry other people's text (a claim label, a branch name), so it goes to the run's record alone (docs, 3b-2b).
  let unpublished: Unpublished | null = null;
  const pub = d.publish;
  if (pub && result.outcome === null && result.publishable !== null) {
    const res = await publishPassed(pub, input, result, claimId, token, toProgress.ok);
    note(result.dir, `publish: ${maskTokens(res.reason).slice(0, 2000)}`);
    if (res.published) {
      owed.push(...res.owed.map((o) => `${o.kind}: ${o.why}`));
      settle(result.dir, (r) => { r.outcome = "published"; r.owed.push(...res.owed); });
      return { stage: "published", claimId, outcome: "published", ran: true, handedBack: false, commented: res.commented, released: "held", owed, notes, prUrl: res.prUrl, detail: `published: draft PR #${res.prNumber}` };
    }
    if (res.handToPerson && res.closed) {
      // Closed or deleted before its publish, at the check or the renewal, both before the push: nothing was pushed,
      // and the ticket is the person's as they left it. No Linear write; the claim alone is released.
      const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason: cut(`agent-runner: ${ident} was closed before publishing (run ${result.record.run}); nothing was pushed, and the ticket is left as it was`) });
      const released = settleRelease(rel, d.runnerDir, claimId, owed);
      settle(result.dir, (r) => { r.outcome = "no-op"; r.endedAt = new Date().toISOString(); });
      return { stage: "ran", claimId, outcome: "no-op", ran: true, handedBack: false, commented: false, released, owed, notes, prUrl: null, detail: "not published: the ticket was closed before publishing" };
    }
    // Until cut 3b-3 retries an owed publish, an owed one is handed back as a work failure too, never an environment
    // failure: with the label kept, a lasting outage would rerun the ticket at every tick (docs, 3b-2b).
    unpublished = { words: stopWords(res), pushed: res.pushed };
    settle(result.dir, (r) => { r.outcome = "work-failure"; r.endedAt = new Date().toISOString(); });
  }

  // The hand-back (docs, "On a failure"): release the claim first, so it is never held longer than it must be
  // (SMD-4087's "never an orphaned claim"), then move the ticket to Backlog and comment. Env failure keeps the label; a
  // pass or a work failure relabels for a person. No re-select race: the ticket stays In Progress until the atomic
  // Backlog+relabel move, and runs are serial (decision 7).
  const where = unpublished?.pushed
    ? `branch ${result.record.branch} pushed to GitHub, no draft PR opened`
    : bundleKept(result) ? `branch ${result.record.branch} in the bare repository, not pushed` : "nothing kept to publish from";
  const said = unpublished !== null ? `passed the gate but was not published (${unpublished.words})` : (result.outcome ?? "passed the gate");
  const reason = cut(`agent-runner ${said} — run ${result.record.run}, ${where}`);
  const rel = await releaseClaim(d.fetch, ready.base, d.brainKey, { id: claimId, token, reason });
  const released = settleRelease(rel, d.runnerDir, claimId, owed);

  const kind: "work" | "env" = result.outcome === "env-failure" ? "env" : "work";
  const back = await handBack(d.gql, input.cfg, { identifier: ident, kind, readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
  if (!back.ok) owed.push(`hand ${ident} back (${kind}): ${back.detail}`);
  const commented = await comment(d.gql, ident, handbackComment(result, unpublished));
  if (!commented.ok) owed.push(`comment on ${ident}: ${commented.detail}`);

  const outcome: Outcome | null = unpublished !== null ? "work-failure" : result.outcome;
  return { stage: "ran", claimId, outcome, ran: true, handedBack: back.ok, commented: commented.ok, released, owed, notes, prUrl: null, detail: unpublished !== null ? `not published: ${unpublished.words}` : `ran: ${result.outcome ?? "gate passed"}` };
}

/** A publish that stopped short of a PR, in the runner's words, and whether its branch was pushed by then. */
export type Unpublished = { words: string; pushed: boolean };

/** A release reason or note cut to the brain's bound (release_claim refuses past 500 characters), on code points. */
const cut = (s: string): string => {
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

/** Set the run's record to how the publish settled it; a record that can't be written is left for step 0's reconcile. */
function settle(dir: string, f: Parameters<typeof updateRecord>[1]): void {
  try {
    updateRecord(dir, f);
  } catch {
    // As note().
  }
}

/** What stopped a publish, in the runner's own words: where it stopped (`step`), and whether a retry could have mended it. */
export function stopWords(res: PublishResult): string {
  const final = res.handToPerson;
  const later = "it couldn't be done now; until cut 3b-3 retries a publish, the ticket comes back to a person";
  switch (res.step) {
    case "precheck":
      return final ? "a check before publishing found the ticket or its work changed since the run began" : `the checks before publishing couldn't be read: ${later}`;
    case "renew":
      return final ? "the claim couldn't be confirmed before publishing" : `the claim's renewal before publishing didn't land: ${later}`;
    case "push":
      return final ? "GitHub refused the push" : `the push didn't complete: ${later}`;
    case "pr":
      return final ? "the branch was pushed, but GitHub refused the draft PR" : `the branch was pushed, but the draft PR couldn't be opened: ${later}`;
    case "done":
      return "the publish stopped after its PR opened";
  }
}

/**
 * Publish a run that passed the gate (docs steps 8-9): the PR title from the ticket's own text, the body from the run's
 * computed fields and its fenced, scanned model text, and the reads before a publish bound to what the run left (where
 * its move left the ticket, and its own claim, branch, commit and PR, so a retry doesn't find itself). publish.ts never
 * throws; the body is pure string work, so a throw is a bug, said as a publish that stopped and handed to a person.
 */
async function publishPassed(pub: LivePublish, input: LiveInput, result: RunResult, claimId: string, token: string, movedToProgress: boolean): Promise<PublishResult> {
  const p = result.publishable!;
  const r = result.record;
  const t = input.runInput.ticket;
  try {
    const body = buildPrBody({
      ticket: t.identifier, branch: r.branch, base: r.base, diffStat: p.diffStat,
      gate: r.gate ?? { pass: true, failed: [], ciCheckFiles: [] }, sessions: r.sessions,
      workerReport: p.workerReport, resume: p.resume, resumeReport: p.resumeReport, addressed: p.addressed, openFindings: p.openFindings,
    }, pub.scanSecrets);
    const own: OwnWork = { claimId, branch: r.branch, head: p.head, bot: pub.botLogin, since: r.startedAt };
    const leftIn: LeftIn = movedToProgress ? IN_PROGRESS.name : "unknown";
    const briefed: Briefed = { identifier: t.identifier, title: t.title, description: t.description };
    return await pub.publish({
      dir: result.dir, ticket: t.identifier, claimId, token, piece: input.piece ?? null,
      leaseDaySeconds: input.leaseSeconds, leaseWeekSeconds: LEASE_WEEK,
      branch: r.branch, commit: p.head, baseBranch: pub.baseBranch,
      title: prTitle(t.identifier, t.title), body,
      precheck: () => pub.precheck({ briefed, leftIn, own }),
    });
  } catch (e) {
    return { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, commented: false, owed: [], handToPerson: true, closed: false, step: "precheck", reason: `the publish threw: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}` };
  }
}
