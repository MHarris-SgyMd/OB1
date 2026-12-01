/**
 * reconcile.ts — step 0's reconcile of the runner's own open runs (SMD-4087 cut 3b-3a; docs/agent-runner.md,
 * "Reconciling open runs" and "On a failure"). Every tick, under the lock and before any new run, the runner reads
 * every run record that isn't finished (record.ts isFinished) and settles what it can:
 *
 *   - a run that died (a crash, a sleep, a reboot) still holds its claim, its token kept: its session's processes are
 *     ended, its clone deleted, and it is handed back, as a work failure once its worker had started, else as an
 *     environment failure;
 *   - a run that died before its claim is settled with nothing to hand back, and one whose claim was released but
 *     whose record never settled had begun its hand-back: it is settled without writing to Linear again;
 *   - the steps a run owes (a release, a move, a relabel, a comment) are retried, each guarded so a late retry never
 *     undoes what a person did meanwhile.
 *
 * A published run's PR (cut 3b-3b) and an owed publish (cut 3b-3c) are later cuts': here a published run has only its
 * owed release, move and comment retried, and an owed publish or capture stays owed. It takes the claim client, Linear
 * and the process table through injected deps, so its self-check (reconcile-check.ts) drives it offline. Never throws.
 */

import { existsSync } from "node:fs";
import { brainReady, claimsDir, deleteToken, hasToken, readToken, releaseClaim, type ClaimReply } from "./claims.ts";
import { comment, handBack, IN_PROGRESS, moveToInProgress, ticketNow } from "./board.ts";
import { cut, handbackComment, owedStep, stopWords, type Unpublished } from "./live.ts";
import { prLinkComment, type PublishResult } from "./publish.ts";
import { bundleFile, clonePath, isFinished, listRuns, readRecord, reviewCheckout, runDir, runsDir, STEPS, updateRecord, type Outcome, type OwedStep, type RunRecord } from "./record.ts";
import { cleanup } from "./run.ts";
import { maskTokens } from "./text.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql } from "../../db/linear-api.ts";

/** One process as `ps -axo pid=,pgid=,command=` lists it. */
export type Proc = { pid: number; pgid: number; command: string };

/** The process table and signals, injected so the self-check stands in for them. */
export type ProcessDeps = {
  /** Every process, or a problem when the table can't be read. */
  list: () => Proc[] | { problem: string };
  /** Send a signal to a pid, or to a group as a negative pid; throws as process.kill does. */
  kill: (pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => void;
  sleep: (ms: number) => Promise<void>;
  /** This process's own pid and group, never signalled. */
  self: { pid: number; pgid: number };
};

/** What the reconcile takes from its environment. */
export type ReconcileDeps = {
  /** The runner's state directory: the run records are under `runs/`. */
  state: string;
  /** The runner's own directory: the claim tokens are under `claims/`. */
  runnerDir: string;
  fetch: Fetch;
  brainKey: string;
  cfg: Config;
  gql: Gql;
  readyLabelId: string;
  handedBackLabelId: string;
  processes: ProcessDeps;
  /** Delete a run's clone and review checkout, or say why it couldn't (`removeWorkTrees` unless the self-check stands in). */
  removeWorkTrees?: (dir: string) => string | null;
  now?: () => Date;
};

/**
 * Delete a dead run's clone and review checkout (run.ts cleanup). The agent may have set a user flag (`uchg`, `uappnd`)
 * on a file there, which `rm` can't pass: then the flags are cleared (macOS's `chflags -R`) and the delete tried once
 * more. A problem, not a throw, if it still can't: the run is settled all the same, its clone left and said so.
 */
export function removeWorkTrees(dir: string): string | null {
  try {
    cleanup(dir);
    return null;
  } catch (first) {
    for (const p of [clonePath(dir), reviewCheckout(dir)]) {
      if (!existsSync(p)) continue;
      try {
        Bun.spawnSync(["/usr/bin/chflags", "-R", "nouchg,nouappnd", p], { stdout: "ignore", stderr: "ignore" });
      } catch {
        // No chflags (not macOS): the retry below says what's left.
      }
    }
    try {
      cleanup(dir);
      return null;
    } catch {
      return `its clone couldn't be deleted (${maskTokens(String((first as Error)?.message ?? first)).slice(0, 160)}), so it is left in the run's directory`;
    }
  }
}

/**
 * What an open record is, read from its own fields and whether its claim's token is still kept:
 *   - `published`: its draft PR is open (`pr` set, no outcome): cut 3b-3b reads the PR;
 *   - `died`: it ended without settling, its claim still held;
 *   - `unclaimed`: it ended without settling before it claimed anything;
 *   - `released`: it ended without settling, but its claim was released, so its hand-back had begun;
 *   - `owed`: it settled with steps still owed.
 */
export type Kind = "published" | "died" | "unclaimed" | "released" | "owed";

/** An open record's kind (see Kind). A record is open while it has no outcome, or steps owed (record.ts isFinished). */
export function classify(r: RunRecord, tokenKept: boolean): Kind {
  if (r.pr !== null && r.outcome === null) return "published";
  if (r.outcome !== null) return "owed";
  if (r.claimId === null) return "unclaimed";
  return tokenKept ? "died" : "released";
}

/** What the reconcile did with one run, in the runner's words, for the tick's log. */
export type RunReport = { run: string; ticket: string; kind: Kind; did: string[]; owed: number };

/** The whole reconcile: each open run's report, the records that couldn't be read, and the processes it ended. */
export type ReconcileResult = { reports: RunReport[]; unreadable: string[]; ended: string[] };

/**
 * The sessions of dead runs still running: processes whose command line carries `--settings` and a path under the
 * runner's `runs/` directory, as every session's does (profile.ts: its settings live in the run's record directory).
 * Under the lock no run is live, so any such process is a leftover. A session starts detached, leading its own process
 * group (session.ts), so a leader's whole group is ended; any other match alone. A process the agent detached past
 * `setsid` carries neither, and isn't found here.
 */
export function strayProcesses(procs: Proc[], runs: string, self: { pid: number; pgid: number }): { groups: number[]; pids: number[] } {
  const prefix = `${runs.replace(/\/+$/, "")}/`;
  const matched = procs.filter((p) => p.command.includes("--settings") && p.command.includes(prefix) && p.pid !== self.pid && p.pid > 1);
  const groups = [...new Set(matched.filter((p) => p.pid === p.pgid && p.pgid !== self.pgid).map((p) => p.pgid))];
  const pids = matched.filter((p) => !groups.includes(p.pgid) && p.pgid !== p.pid).map((p) => p.pid);
  return { groups, pids };
}

/** Parse `ps -axo pid=,pgid=,command=`: a line it can't read is skipped. */
export function parsePs(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3] });
  }
  return procs;
}

/** The real process table and signals (macOS's `ps`). */
export const REAL_PROCESSES = (): ProcessDeps => {
  const ps = Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(process.pid)], { stdout: "pipe", stderr: "pipe" });
  const pgid = Number(ps.stdout.toString().trim());
  return {
    list: () => {
      const r = Bun.spawnSync(["/bin/ps", "-axo", "pid=,pgid=,command="], { stdout: "pipe", stderr: "pipe" });
      return r.exitCode === 0 ? parsePs(r.stdout.toString()) : { problem: `ps exited ${r.exitCode}: ${r.stderr.toString().trim().slice(0, 200)}` };
    },
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    self: { pid: process.pid, pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : process.pid },
  };
};

/** How long the leftovers get to end on SIGTERM before SIGKILL, and how often they're looked at meanwhile. */
const TERM_GRACE_MS = 5000;
const TERM_POLL_MS = 250;

/** End the leftover sessions (strayProcesses): SIGTERM, a grace period, then SIGKILL for what is still there. Returns what it ended, or a problem. */
export async function endStrays(p: ProcessDeps, runs: string): Promise<{ ended: string[]; problem: string | null }> {
  const procs = p.list();
  if ("problem" in procs) return { ended: [], problem: procs.problem };
  const { groups, pids } = strayProcesses(procs, runs, p.self);
  const targets = [...groups.map((g) => -g), ...pids];
  if (targets.length === 0) return { ended: [], problem: null };
  const alive = (t: number): boolean => {
    try {
      p.kill(t, 0);
      return true;
    } catch {
      return false;
    }
  };
  const send = (t: number, s: "SIGTERM" | "SIGKILL"): void => {
    try {
      p.kill(t, s);
    } catch {
      // Gone already.
    }
  };
  for (const t of targets) send(t, "SIGTERM");
  for (let waited = 0; waited < TERM_GRACE_MS && targets.some(alive); waited += TERM_POLL_MS) await p.sleep(TERM_POLL_MS);
  for (const t of targets.filter(alive)) send(t, "SIGKILL");
  return { ended: targets.map((t) => (t < 0 ? `group ${-t}` : `pid ${t}`)), problem: null };
}

/**
 * The comment a run owes, rebuilt from its record in the runner's own words, never model text and never a publish's
 * own reason: a dead run's (`died`), a published run's PR link, or the hand-back's (live.ts handbackComment), its
 * stopped publish said from `stop`. Whether the ticket was relabelled is read from what is still owed.
 */
export function commentFor(dir: string, r: RunRecord, repo: string): string {
  const relabelled = !r.owed.some((o) => o.kind === "label" || (o.kind === "move" && o.to !== "In Progress"));
  if (r.died) return diedComment(dir, r, r.died.left ? "left" : relabelled ? "done" : "owed");
  if (r.pr !== null && r.outcome === null) return prLinkComment(r.ticket, { number: r.pr, url: `https://github.com/${repo}/pull/${r.pr}` });
  const unpublished: Unpublished | null = r.stop
    ? {
        words: stopWords({ ...STOPPED, step: r.stop.step as PublishResult["step"], handToPerson: r.stop.final, acted: r.stop.acted, pushed: r.stop.pushed, unsent: r.stop.unsent === true }),
        pushed: r.pushed ?? "no",
        over: r.outcome === "handed-over",
        released: !r.owed.some((o) => o.kind === "release"),
      }
    : null;
  // live.ts says a stopped publish, and a pass, from a run whose own outcome was none.
  const outcome = r.stop || r.outcome === "passed" ? null : r.outcome;
  return handbackComment({ record: r, outcome, dir }, unpublished, relabelled);
}

/** A PublishResult's fields that stopWords doesn't read, for one rebuilt from a record's `stop`. */
const STOPPED: PublishResult = { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: false, closed: false, acted: false, unsent: false, step: "precheck", reason: "" };

/**
 * A dead run's hand-back comment: the step it reached, what it left, and what became of the ticket: handed back
 * (`done`), its hand-back owed (`owed`), or left as a person left it since (`left`).
 */
export function diedComment(dir: string, r: RunRecord, handed: "done" | "owed" | "left"): string {
  const step = r.died?.step ?? r.step;
  const worker = workerStarted(r);
  const lines = [
    `**Agent runner — the run stopped without finishing.**`,
    "",
    `Run \`${r.run}\` last reached step \`${step}\`. The runner stopped (a crash, a sleep or a reboot) before it could hand the ticket back; a later tick found the run open and handed it back.`,
  ];
  if (step === "publish") lines.push(`Its publish may have pushed branch \`${r.branch}\`: if it is on GitHub, look for a draft PR from it; the ticket can be run again only once the branch is deleted.`);
  else if (existsSync(bundleFile(dir))) lines.push(`Branch \`${r.branch}\` is in the runner's bare repository, not pushed; the bundle is kept with the run's record.`);
  else lines.push("The run kept nothing to publish from.");
  if (handed === "left") lines.push("Someone moved or relabelled the ticket since, so the runner left it as it is.");
  else if (handed === "owed") lines.push(worker ? "The runner couldn't yet move the ticket to Backlog and label it for a person: that is owed, and retried." : "The runner couldn't yet move the ticket to Backlog: that is owed, and retried. Its work hadn't started, so the label is kept and a later run can take it.");
  else lines.push(worker ? "The ticket is labelled for a person." : "Its work hadn't started, so the label is kept and a later run can take it.");
  return maskTokens(lines.join("\n"));
}

/** Whether a run's worker session had started (its step reached `work`, set before the session starts): a work failure if so, else an environment failure (docs, "On a failure"). */
export const workerStarted = (r: RunRecord): boolean => STEPS.indexOf(r.step) >= STEPS.indexOf("work");

/** The step 0 reconcile: every open record, each settled or retried as far as it can be now. Never throws. */
export async function reconcile(d: ReconcileDeps): Promise<ReconcileResult> {
  const now = d.now ?? (() => new Date());
  const runs = runsDir(d.state);
  const stray = await endStrays(d.processes, runs);
  const ended = stray.problem ? [`the process table couldn't be read: ${stray.problem}`] : stray.ended;
  const listed = listRuns(d.state);
  const reports: RunReport[] = [];
  const unreadable = [...listed.unreadable];
  // The brain is asked once, and only when a release is due.
  let base: { ok: true; base: string } | { ok: false; detail: string } | null = null;
  const brain = async (): Promise<{ ok: true; base: string } | { ok: false; detail: string }> => (base ??= await brainReady(d.fetch, d.cfg, d.brainKey));

  for (const run of listed.runs) {
    const dir = runDir(d.state, run);
    let r: RunRecord;
    try {
      r = readRecord(dir);
    } catch (e) {
      unreadable.push(`${run}: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}`);
      continue;
    }
    if (isFinished(r)) continue;
    const kind = classify(r, r.claimId !== null && hasToken(claimsDir(d.runnerDir), r.claimId));
    const did: string[] = [];
    try {
      if (kind === "died" || kind === "unclaimed" || kind === "released") {
        const left = (d.removeWorkTrees ?? removeWorkTrees)(dir);
        if (left !== null) did.push(left);
      }
      if (kind === "died") await handBackDied(d, dir, r, brain, now, did);
      else if (kind === "unclaimed" || kind === "released") settleQuietly(dir, r, kind, now, did);
      else await retryOwed(d, dir, r, brain, did);
    } catch (e) {
      did.push(`stopped on an error: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}`);
    }
    let left = r.owed.length;
    try {
      left = readRecord(dir).owed.length;
    } catch {
      // Reported as it stood.
    }
    reports.push({ run, ticket: r.ticket, kind, did, owed: left });
  }
  return { reports, unreadable, ended };
}

/** A run that ended without settling before its claim, or after its claim was released: settled with no write to Linear (the hand-back had begun, or there was nothing to hand back). */
function settleQuietly(dir: string, r: RunRecord, kind: "unclaimed" | "released", now: () => Date, did: string[]): void {
  const outcome: Outcome = kind === "unclaimed" ? "no-op" : r.gate?.pass ? "passed" : "work-failure";
  updateRecord(dir, (rec) => {
    rec.outcome = outcome;
    rec.endedAt = now().toISOString();
    rec.notes.push(kind === "unclaimed" ? "step 0: the run stopped before it claimed anything; nothing to hand back" : "step 0: the run's claim was released but its record never settled, so its hand-back had begun; settled without writing to Linear again");
  });
  did.push(`settled ${outcome}${kind === "released" ? " (its claim was already released)" : " (it had claimed nothing)"}`);
}

/**
 * Hand back a run that died holding its claim: its clone deleted, the claim released, the ticket moved and relabelled
 * as a work failure once its worker had started (else an environment failure, the label kept), each Linear write
 * guarded by the ticket as it is now, and a comment. What didn't land is owed in the record, settled now.
 */
async function handBackDied(d: ReconcileDeps, dir: string, r: RunRecord, brain: () => Promise<{ ok: true; base: string } | { ok: false; detail: string }>, now: () => Date, did: string[]): Promise<void> {
  const worker = workerStarted(r);
  const owed: OwedStep[] = [];
  const reason = cut(`agent-runner run ${r.run} stopped without finishing (at step ${r.step}); a later tick found it open and handed it back`);
  const released = await release(d, r, reason, brain, did);
  if (!released) owed.push(owedStep("release", `release claim ${r.claimId}`, { reason }));
  const wrote = await guardedHandBack(d, r.ticket, worker ? "work" : "env", did);
  owed.push(...wrote.owed);
  const died = { step: r.step, at: now().toISOString(), ...(wrote.left ? { left: true } : {}) };
  const cm = await comment(d.gql, r.ticket, diedComment(dir, { ...r, died }, wrote.left ? "left" : wrote.owed.length ? "owed" : "done"));
  if (cm.ok) did.push("commented");
  else owed.push(owedStep("comment", `comment on ${r.ticket}: ${cm.detail}`));
  updateRecord(dir, (rec) => {
    rec.outcome = worker ? "work-failure" : "env-failure";
    rec.endedAt = now().toISOString();
    rec.died = died;
    rec.owed.push(...owed);
  });
  did.push(`handed back as ${worker ? "a work failure" : "an environment failure"} (it stopped at ${r.step})`);
}

/** Release a run's claim with its token file, the token deleted once the release lands (or the claim had already ended). True when the claim is released. */
async function release(d: ReconcileDeps, r: RunRecord, reason: string, brain: () => Promise<{ ok: true; base: string } | { ok: false; detail: string }>, did: string[]): Promise<boolean> {
  if (r.claimId === null) return true;
  const dir = claimsDir(d.runnerDir);
  if (!hasToken(dir, r.claimId)) {
    did.push("its claim's token is gone, so its release had landed");
    return true;
  }
  const b = await brain();
  if (!b.ok) {
    did.push(`release owed: the brain isn't ready (${b.detail})`);
    return false;
  }
  let token: string;
  try {
    token = readToken(dir, r.claimId).token;
  } catch (e) {
    did.push(`release owed: its token can't be read (${maskTokens(String((e as Error)?.message ?? e)).slice(0, 120)})`);
    return false;
  }
  const reply: ClaimReply = await releaseClaim(d.fetch, b.base, d.brainKey, { id: r.claimId, token, reason });
  // An ended claim (released by board-sync or an operator, or taken over after it lapsed) needs no release.
  if (reply.kind === "released" || reply.kind === "ended") {
    deleteToken(dir, r.claimId);
    did.push(reply.kind === "ended" || reply.alreadyEnded ? "its claim had already ended" : "released its claim");
    return true;
  }
  did.push(`release owed: ${reply.kind === "unattributed" ? (reply.retryable ? "the registry can't attribute the key yet" : "an operator must act (the registry can't attribute the key)") : "detail" in reply ? maskTokens(reply.detail).slice(0, 160) : reply.kind}`);
  return false;
}

/**
 * A hand-back's Linear write, guarded by the ticket as it is now: the move to Backlog only while it is still In
 * Progress, where the run left it, and the relabel (`work`) only while it is still labelled `agent-ready`. A ticket a
 * person moved or relabelled since is left as they left it. What couldn't be written is owed.
 */
async function guardedHandBack(d: ReconcileDeps, ticket: string, kind: "work" | "env", did: string[]): Promise<{ owed: OwedStep[]; left: boolean }> {
  const t = await ticketNow(d.gql, ticket);
  if (!t.ok) {
    did.push(`hand-back owed: ${t.detail}`);
    return { left: false, owed: [owedStep("move", `hand ${ticket} back (${kind}): ${t.detail}`, { to: "Backlog" }), ...(kind === "work" ? [owedStep("label", `hand ${ticket} back (${kind}): relabel for a person: ${t.detail}`)] : [])] };
  }
  const move = t.state.name === IN_PROGRESS.name && t.state.type === IN_PROGRESS.type;
  const relabel = kind === "work" && t.labelIds.includes(d.readyLabelId);
  const write = move && relabel ? "work" : move ? "env" : relabel ? "label" : null;
  if (write === null) {
    did.push(`left ${ticket} as it is (${t.state.name}${kind === "work" ? ", not labelled agent-ready" : ""}): someone moved it since`);
    return { owed: [], left: true };
  }
  const back = await handBack(d.gql, d.cfg, { identifier: ticket, kind: write, readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
  if (back.ok) {
    did.push(write === "work" ? "moved to Backlog and labelled for a person" : write === "env" ? "moved to Backlog" : "labelled for a person");
    return { owed: [], left: false };
  }
  did.push(`hand-back owed: ${back.detail}`);
  return { left: false, owed: [...(move ? [owedStep("move", `hand ${ticket} back (${kind}): ${back.detail}`, { to: "Backlog" })] : []), ...(relabel ? [owedStep("label", `hand ${ticket} back (${kind}): relabel for a person: ${back.detail}`)] : [])] };
}

/** The order owed steps are retried in: the release first, as a hand-back does, then the Linear writes, the comment last so it says what landed. */
const RETRY_ORDER: OwedStep["kind"][] = ["release", "move", "label", "comment"];

/**
 * Retry a settled run's owed steps, or a published run's (its PR is cut 3b-3b's): a release with its own reason; a
 * move to Backlog while the ticket is still In Progress, and one to In Progress while it hasn't started; a relabel
 * while it is still labelled `agent-ready`; a comment, rebuilt from the record. A step the ticket's state makes moot is
 * dropped, said in the record's notes. An owed publish or capture stays owed for a later cut.
 */
async function retryOwed(d: ReconcileDeps, dir: string, r: RunRecord, brain: () => Promise<{ ok: true; base: string } | { ok: false; detail: string }>, did: string[]): Promise<void> {
  const keep: OwedStep[] = r.owed.filter((o) => !RETRY_ORDER.includes(o.kind));
  const notes: string[] = [];
  const steps = RETRY_ORDER.flatMap((k) => r.owed.filter((o) => o.kind === k));
  for (const o of steps) {
    if (o.kind === "release") {
      if (!(await release(d, r, o.reason ?? cut(`agent-runner run ${r.run}: ${r.outcome ?? "open"}`), brain, did))) keep.push(o);
      continue;
    }
    if (o.kind === "comment") {
      // Said with what is still owed by now, so it says a relabel landed only when it did.
      const cm = await comment(d.gql, r.ticket, commentFor(dir, { ...r, owed: [...keep, ...steps.slice(steps.indexOf(o) + 1)] }, d.cfg.repo));
      if (cm.ok) did.push("commented");
      else keep.push(o);
      continue;
    }
    const t = await ticketNow(d.gql, r.ticket);
    if (!t.ok) {
      did.push(`${o.kind} owed: ${t.detail}`);
      keep.push(o);
      continue;
    }
    if (o.kind === "label") {
      if (!t.labelIds.includes(d.readyLabelId)) {
        notes.push(`step 0: the owed relabel of ${r.ticket} was dropped: it is no longer labelled agent-ready`);
        did.push("dropped the relabel: no longer labelled agent-ready");
        continue;
      }
      const back = await handBack(d.gql, d.cfg, { identifier: r.ticket, kind: "label", readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
      if (back.ok) did.push("labelled for a person");
      else keep.push(o);
      continue;
    }
    // A move: to In Progress for a published run whose move at the claim failed, else to Backlog (a record from before
    // the target was kept says none: a hand-back's).
    const toProgress = o.to === "In Progress";
    const due = toProgress ? t.state.type === "backlog" || t.state.type === "unstarted" || t.state.type === "triage" : t.state.name === IN_PROGRESS.name && t.state.type === IN_PROGRESS.type;
    if (!due) {
      notes.push(`step 0: the owed move of ${r.ticket} to ${toProgress ? "In Progress" : "Backlog"} was dropped: it is ${t.state.name} now`);
      did.push(`dropped the move: ${r.ticket} is ${t.state.name} now`);
      continue;
    }
    const moved = toProgress ? await moveToInProgress(d.gql, d.cfg, r.ticket) : await handBack(d.gql, d.cfg, { identifier: r.ticket, kind: "env", readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
    if (moved.ok) did.push(`moved to ${toProgress ? "In Progress" : "Backlog"}`);
    else keep.push(o);
  }
  updateRecord(dir, (rec) => {
    rec.owed = keep;
    rec.notes.push(...notes);
  });
}

/** The tick log's lines for a reconcile, the runner's own words. */
export function reconcileLines(res: ReconcileResult): string[] {
  return [
    ...res.ended.map((e) => `ended a leftover session: ${e}`),
    ...res.unreadable.map((u) => `a run record couldn't be read: ${u}`),
    ...res.reports.map((p) => `${p.run} (${p.ticket}, ${p.kind}): ${p.did.join("; ") || "nothing to do now"}${p.owed ? `; ${p.owed} step(s) still owed` : ""}`),
  ];
}
