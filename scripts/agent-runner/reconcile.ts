/**
 * reconcile.ts — step 0's reconcile of the runner's own open runs (SMD-4087 cut 3b-3a; docs/agent-runner.md,
 * "Reconciling open runs" and "On a failure"). Every tick, under the lock and before any new run, the runner reads
 * every run record that isn't finished (record.ts isFinished), and every record whose claim's token is still kept, and
 * settles what it can:
 *
 *   - a run that died (a crash, a sleep, a reboot) still holds its claim: its session's leftover processes are ended,
 *     its clone deleted, and it is handed back, as a work failure once its worker had started, else as an environment
 *     failure. A run settled before its hand-back began (its token kept, no release owed) is handed back the same way,
 *     as its outcome says;
 *   - a run that stopped during its publish is left for the published-run reconcile (cut 3b-3b): its branch or PR may
 *     be on GitHub;
 *   - a run whose record never named its claim is settled with nothing to hand back (its claim's token is then an
 *     orphan's, below), and a record whose claim was released but which never said how it ended is settled with
 *     nothing written to Linear;
 *   - the steps a run owes (a release, the hand-back's Linear write, a comment) are retried, each guarded so a late
 *     retry never undoes what a person did meanwhile;
 *   - a claim's token that no record names (a runner that stopped between its claim and its record) is released, the
 *     ticket moved back to Backlog if it is still In Progress, the token kept until that move is settled.
 *
 * A dead run's hand-back is written into its record ahead, with its outcome, before any of it is tried, as live.ts
 * writes its own: a stop partway leaves exactly what is still owed. A published run's PR (cut 3b-3b) and an owed
 * publish (cut 3b-3c) are later cuts': a published run has only its owed release, move and comment retried, and an
 * owed publish or capture stays owed. It takes the claim client, Linear and the process table through injected deps,
 * so its self-check (reconcile-check.ts) drives it offline. Never throws.
 */

import { existsSync, realpathSync } from "node:fs";
import { brainReady, claimsDir, deleteToken, listTokens, readToken, releaseClaim, releaseOf, tokenState, type ClaimReply } from "./claims.ts";
import { BACKLOG, comment, handBack, IN_PROGRESS, moveToInProgress, ticketNow } from "./board.ts";
import { cut, handbackComment, labelSentence, owedStep, stopWords, type Relabelled, type Unpublished } from "./live.ts";
import { prLinkComment, type PublishResult } from "./publish.ts";
import { bundleFile, clonePath, isFinished, listRuns, readRecord, reviewCheckout, runDir, runsDir, STEPS, updateRecord, type Outcome, type OwedStep, type RunRecord } from "./record.ts";
import { cleanup } from "./run.ts";
import { maskTokens } from "./text.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql } from "../../db/linear-api.ts";

/** One process as `ps -axo pid=,ppid=,pgid=,command=` lists it. */
export type Proc = { pid: number; ppid: number; pgid: number; command: string };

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
  /** The pinned Claude Code's path, as the sessions were started with it: a leftover session's command line starts with it. */
  claude: string;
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
 * What a record is, read from its own fields and from what is at its claim's token path (claims.ts tokenState):
 *   - `published`: its draft PR is open (`pr` set, no outcome): cut 3b-3b reads the PR;
 *   - `publishing`: it stopped during its publish (step `publish`, no outcome, no PR), its claim held: its branch or PR
 *     may be on GitHub, so cut 3b-3b reads GitHub before anything is handed back;
 *   - `died`: it stopped without settling, its claim held;
 *   - `stranded`: it settled, but stopped before its hand-back began: its claim held, no release owed;
 *   - `unclaimed`: it stopped without settling before it claimed anything;
 *   - `released`: it stopped without settling, its claim released (a record from before the hand-back was written
 *     ahead);
 *   - `owed`: it settled with steps still owed;
 *   - `finished`: nothing to do.
 */
export type Kind = "published" | "publishing" | "died" | "stranded" | "unclaimed" | "released" | "owed" | "finished";

/** A record's kind (see Kind), with `token` what is at its claim's token path (`none` for a record with no claim). */
export function classify(r: RunRecord, token: "file" | "none" | "odd"): Kind {
  const held = r.claimId !== null && token !== "none";
  if (r.pr !== null && r.outcome === null) return "published";
  if (r.outcome !== null) {
    if (held && r.pr === null && !r.owed.some((o) => o.kind === "release")) return "stranded";
    return isFinished(r) ? "finished" : "owed";
  }
  if (r.claimId === null) return "unclaimed";
  if (!held) return "released";
  return r.step === "publish" ? "publishing" : "died";
}

/** What the reconcile did with one run, in the runner's words, for the tick's log. */
export type RunReport = { run: string; ticket: string; kind: Kind | "orphan"; did: string[]; owed: number };

/** The whole reconcile: each run's report, the records that couldn't be read, and the processes it ended or couldn't. */
export type ReconcileResult = { reports: RunReport[]; unreadable: string[]; ended: string[] };

/** A string as a RegExp's literal text. */
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The leftover processes of dead runs: each session (its command line starts with the pinned Claude Code and carries
 * `--settings` with a path in a run's record directory under the runner's `runs/`, as every session's does), and every
 * process descended from one, its tool commands among them (Claude Code runs each in a process group of its own).
 * Under the lock no run is live, so any such process is a leftover. A process leading its own group is ended with its
 * group; any other alone. The runner itself, pid 0 and 1 are never targets. A process the agent detached past `setsid`
 * and whose parent has exited (reparented to launchd) isn't found here.
 */
export function strayProcesses(procs: Proc[], runs: string | string[], claude: string | string[], self: { pid: number; pgid: number }): { groups: number[]; pids: number[] } {
  const any = (xs: string | string[]): string => `(?:${[...new Set([xs].flat())].map(literal).join("|")})`;
  const session = new RegExp(`^${any(claude)}(?: .*)? --settings ${any([runs].flat().map((r) => r.replace(/\/+$/, "")))}/[^/ ]+/record/`);
  // Never a target, and never walked from or into: pid 0 and 1 (every orphan is 1's child) and the runner itself.
  const out = (p: Proc): boolean => p.pid <= 1 || p.pid === self.pid;
  const sessions = procs.filter((p) => !out(p) && session.test(p.command));
  const children = new Map<number, Proc[]>();
  for (const p of procs) {
    const kids = children.get(p.ppid);
    if (kids) kids.push(p);
    else children.set(p.ppid, [p]);
  }
  const found = new Map<number, Proc>();
  const walk = (p: Proc): void => {
    if (found.has(p.pid) || out(p)) return;
    found.set(p.pid, p);
    for (const c of children.get(p.pid) ?? []) walk(c);
  };
  for (const s of sessions) walk(s);
  const all = [...found.values()];
  const groups = [...new Set(all.filter((p) => p.pid === p.pgid && p.pgid !== self.pgid).map((p) => p.pgid))];
  const pids = all.filter((p) => !groups.includes(p.pgid) && p.pid !== p.pgid).map((p) => p.pid);
  return { groups, pids };
}

/** Parse `ps -axo pid=,ppid=,pgid=,command=`: a line it can't read is skipped. */
export function parsePs(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] });
  }
  return procs;
}

/** The real process table and signals (macOS's `ps`). */
export const REAL_PROCESSES = (): ProcessDeps => {
  const ps = Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(process.pid)], { stdout: "pipe", stderr: "pipe" });
  const pgid = Number(ps.stdout.toString().trim());
  return {
    list: () => {
      const r = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid=,command="], { stdout: "pipe", stderr: "pipe" });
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

/**
 * End the leftover processes (strayProcesses): SIGTERM, a grace period, then SIGKILL for what is still there. Returns
 * what it ended, what refused every signal, and a problem when the process table can't be read (then nothing is
 * signalled).
 */
export async function endStrays(p: ProcessDeps, runs: string | string[], claude: string | string[]): Promise<{ ended: string[]; refused: string[]; problem: string | null }> {
  const procs = p.list();
  if ("problem" in procs) return { ended: [], refused: [], problem: procs.problem };
  const { groups, pids } = strayProcesses(procs, runs, claude, p.self);
  const targets = [...groups.map((g) => -g), ...pids];
  const accepted = new Set<number>();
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
      accepted.add(t);
    } catch (e) {
      // Gone already (between the listing and the signal): ended all the same. Anything else (not ours to signal) is
      // said refused below.
      const err = e as NodeJS.ErrnoException;
      if (err?.code === "ESRCH" || /\bESRCH\b/.test(String(err?.message ?? ""))) accepted.add(t);
    }
  };
  for (const t of targets) send(t, "SIGTERM");
  for (let waited = 0; waited < TERM_GRACE_MS && targets.some(alive); waited += TERM_POLL_MS) await p.sleep(TERM_POLL_MS);
  for (const t of targets.filter(alive)) send(t, "SIGKILL");
  const said = (t: number): string => (t < 0 ? `group ${-t}` : `pid ${t}`);
  return { ended: targets.filter((t) => accepted.has(t)).map(said), refused: targets.filter((t) => !accepted.has(t)).map(said), problem: null };
}

/**
 * Delete a dead run's clone and review checkout (run.ts cleanup). The agent may have set a user flag (`uchg`, `uappnd`)
 * on a file there, or left a directory it can't be written in, which `rm` can't pass: then the flags are cleared
 * (macOS's `chflags -R`) and write access given back (`chmod -R u+w`), neither following a link, and the delete tried
 * once more. A problem, not a throw, if it still can't: the run is settled all the same, its clone left and said so.
 */
export function removeWorkTrees(dir: string): string | null {
  try {
    cleanup(dir);
    return null;
  } catch (first) {
    for (const p of [clonePath(dir), reviewCheckout(dir)]) {
      if (!existsSync(p)) continue;
      for (const cmd of [["/usr/bin/chflags", "-R", "nouchg,nouappnd", p], ["/bin/chmod", "-R", "u+w", p]]) {
        try {
          Bun.spawnSync(cmd, { stdout: "ignore", stderr: "ignore" });
        } catch {
          // Not there (chflags is macOS's): the retry below says what's left.
        }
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

/** A PublishResult's fields that stopWords doesn't read, for one rebuilt from a record's `stop`. */
const STOPPED: PublishResult = { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: false, closed: false, acted: false, unsent: false, step: "precheck", reason: "" };

/**
 * What the record says its hand-back's Linear write came to, for a comment (live.ts Relabelled): owed while a move or
 * relabel is still owed, else what step 0's reconcile wrote (`handed`), else landed whole (the live run's own).
 */
function relabelledOf(r: RunRecord): Relabelled {
  if (r.owed.some((o) => o.kind === "label" || (o.kind === "move" && o.to !== "In Progress"))) return false;
  return r.handed ?? true;
}

/**
 * The comment a run owes, rebuilt from its record in the runner's own words, never model text and never a publish's
 * own reason: a dead run's (`died`), a published run's PR link, or the hand-back's (live.ts handbackComment), its
 * stopped publish said from `stop`.
 */
export function commentFor(dir: string, r: RunRecord, repo: string): string {
  if (r.died) return diedComment(dir, r);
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
  return handbackComment({ record: r, outcome, dir }, unpublished, relabelledOf(r));
}

/** A dead run's hand-back comment: the step it reached, what it left, and what became of the ticket (relabelledOf). */
export function diedComment(dir: string, r: RunRecord): string {
  const step = r.died?.step ?? r.step;
  const env = r.outcome === "env-failure";
  const lines = [
    `**Agent runner — the run stopped without finishing.**`,
    "",
    `Run \`${r.run}\` last reached step \`${step}\`. The runner stopped (a crash, a sleep or a reboot) before it could hand the ticket back, and a later tick found the run open.`,
    existsSync(bundleFile(dir)) ? `Branch \`${r.branch}\` is in the runner's bare repository, not pushed; the bundle is kept with the run's record.` : "The run kept nothing to publish from.",
  ];
  const handed = relabelledOf(r);
  if (env && handed === true) lines.push("Its work hadn't started: the ticket is back in Backlog, its label kept so a later run can take it.");
  else if (env && handed === false) lines.push("Its work hadn't started, so the label is kept; the runner couldn't yet move the ticket to Backlog: that is owed, and retried.");
  else lines.push(labelSentence(handed));
  return maskTokens(lines.join("\n"));
}

/** Whether a run's worker session had started (its step reached `work`, set before the session starts): a work failure if so, else an environment failure (docs, "On a failure"). */
export const workerStarted = (r: RunRecord): boolean => STEPS.indexOf(r.step) >= STEPS.indexOf("work");

/** The hand-back's Linear write by outcome: a work failure, a pass or a stopped publish moves and relabels; an environment failure moves; a hand-over relabels; a no-op writes nothing. */
function handBackKind(o: Outcome): "work" | "env" | "label" | null {
  return o === "env-failure" ? "env" : o === "handed-over" ? "label" : o === "no-op" ? null : "work";
}

/** The steps a hand-back owes, written ahead (as live.ts writes its own): the release, the Linear write by kind, the comment. */
function handBackSteps(r: RunRecord, kind: "work" | "env" | "label" | null, reason: string, withComment: boolean): OwedStep[] {
  return [
    ...(r.claimId === null ? [] : [owedStep("release", `release claim ${r.claimId}`, { reason })]),
    ...(kind === "work" || kind === "env" ? [owedStep("move", `hand ${r.ticket} back (${kind})`, { to: "Backlog" })] : []),
    ...(kind === "work" || kind === "label" ? [owedStep("label", `hand ${r.ticket} back (${kind}): relabel for a person`)] : []),
    ...(withComment ? [owedStep("comment", `comment on ${r.ticket}`)] : []),
  ];
}

type Brain = () => Promise<{ ok: true; base: string } | { ok: false; detail: string }>;

/** The step 0 reconcile: every record that isn't finished or still holds a claim, then every claim token no record names. Never throws. */
export async function reconcile(d: ReconcileDeps): Promise<ReconcileResult> {
  const now = d.now ?? (() => new Date());
  const runs = runsDir(d.state);
  // The paths as given and as the system resolves them (a link in the Claude Code pin, `/var` being `/private/var`): a
  // session's command line carries whichever it was started with.
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const stray = await endStrays(d.processes, [runs, real(runs)], [d.claude, real(d.claude)]);
  const ended = stray.problem ? [`the process table couldn't be read (${stray.problem}): no dead run is handed back this tick`] : [...stray.ended, ...stray.refused.map((t) => `${t} refused every signal`)];
  // A dead run's clone is deleted and its claim released only once its leftovers are known to be ended.
  const clear = stray.problem === null && stray.refused.length === 0;
  const listed = listRuns(d.state);
  const reports: RunReport[] = [];
  const unreadable = [...listed.unreadable];
  const named = new Set<string>();
  // The brain is asked once, and only when a release is due.
  let base: { ok: true; base: string } | { ok: false; detail: string } | null = null;
  const brain: Brain = async () => (base ??= await brainReady(d.fetch, d.cfg, d.brainKey));
  const tokens = claimsDir(d.runnerDir);

  for (const run of listed.runs) {
    const dir = runDir(d.state, run);
    const did: string[] = [];
    let kind: Kind = "finished";
    let r: RunRecord;
    try {
      r = readRecord(dir);
      if (!Array.isArray(r.owed) || !Array.isArray(r.sessions) || typeof r.ticket !== "string" || !(STEPS as readonly string[]).includes(r.step)) throw new Error("its record isn't one the runner writes");
    } catch (e) {
      unreadable.push(`${run}: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}`);
      continue;
    }
    if (r.claimId !== null) named.add(r.claimId);
    try {
      kind = classify(r, r.claimId === null ? "none" : tokenState(tokens, r.claimId));
      if (kind === "finished") continue;
      if ((kind === "died" || kind === "unclaimed" || kind === "released") && !clear) {
        did.push("left for the next tick: its leftover processes couldn't be ended");
      } else if (kind === "publishing") {
        did.push("it stopped during its publish, so its branch or PR may be on GitHub: left for the published-run reconcile");
      } else {
        if (kind === "died" || kind === "unclaimed" || kind === "released") {
          const left = (d.removeWorkTrees ?? removeWorkTrees)(dir);
          if (left !== null) did.push(left);
        }
        settle(dir, r, kind, now, did);
        await retryOwed(d, dir, readRecord(dir), brain, did);
      }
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

  // A record that can't be read may name a claim (a published run's), so no token is taken for an orphan while one is,
  // nor while the runs directory itself can't be read or isn't there (a runner whose records live elsewhere).
  if (clear && listed.exists && unreadable.length === 0) reports.push(...(await orphans(d, tokens, named, brain)));
  return { reports, unreadable, ended };
}

/**
 * Write ahead what a run's kind settles it to, before any of its hand-back is tried: a dead run's outcome (a work failure
 * once its worker had started, else an environment failure), its end time and the step it reached (`died`), and its
 * hand-back owed; a stranded run's hand-back, by its outcome; a run that stopped before its claim, settled `no-op`; a
 * record whose claim was released, settled with its guarded Linear write owed and no comment (one may have been sent).
 * An owed or published run is already settled.
 */
function settle(dir: string, r: RunRecord, kind: Kind, now: () => Date, did: string[]): void {
  if (kind === "died") {
    // A run that stopped after passing its gate is handed back as a pass is (to publish from its bundle).
    const outcome: Outcome = r.gate?.pass && r.step === "gate" ? "passed" : workerStarted(r) ? "work-failure" : "env-failure";
    const reason = cut(`agent-runner run ${r.run} stopped without finishing (at step ${r.step}); a later tick found it open and handed it back`);
    updateRecord(dir, (rec) => {
      rec.outcome = outcome;
      rec.endedAt = now().toISOString();
      rec.died = { step: r.step, at: now().toISOString() };
      rec.owed.push(...handBackSteps(r, handBackKind(outcome), reason, true));
    });
    did.push(`settled ${outcome} (it stopped at ${r.step})`);
  } else if (kind === "stranded") {
    const o = r.outcome as Outcome;
    const reason = cut(`agent-runner run ${r.run} ended ${o} but stopped before its hand-back; a later tick handed it back`);
    updateRecord(dir, (rec) => { rec.owed.push(...handBackSteps(r, handBackKind(o), reason, handBackKind(o) !== null)); });
    did.push(`its hand-back hadn't begun (${o}): owed now`);
  } else if (kind === "unclaimed") {
    updateRecord(dir, (rec) => {
      rec.outcome = "no-op";
      rec.endedAt = now().toISOString();
      rec.notes.push("step 0: the run stopped before it claimed anything; nothing to hand back");
    });
    did.push("settled no-op (it had claimed nothing)");
  } else if (kind === "released") {
    // Its claim was released, but its record never said how the run ended (one from before the hand-back was written
    // ahead, or whose record write failed): a work failure, a pass, a hand-over or a closed ticket can't be told apart,
    // so nothing is written to Linear. The tick's log says so; the ticket may want a person's look.
    const outcome: Outcome = r.gate?.pass && r.step === "gate" && !r.stop ? "passed" : "work-failure";
    updateRecord(dir, (rec) => {
      rec.outcome = outcome;
      rec.endedAt = now().toISOString();
      rec.notes.push("step 0: the run's claim was released but its record never settled, so how it ended can't be told: nothing was written to Linear");
    });
    did.push(`settled ${outcome} (its claim was already released): nothing written to Linear, so ${r.ticket} may want a person's look`);
  }
}

/**
 * Release a claim with its token file, the token deleted once the release lands or the claim had already ended.
 * `released`: it landed now, or had before (its token gone); `ended`: the brain had ended it already (taken over after
 * it lapsed, or released because its ticket closed), so the work may be someone else's now; `owed`: not now.
 */
async function release(d: ReconcileDeps, claimId: string, reason: string, brain: Brain, did: string[], keepToken = false): Promise<"released" | "ended" | "owed"> {
  const dir = claimsDir(d.runnerDir);
  if (tokenState(dir, claimId) === "none") {
    did.push("its claim's token is gone, so its release had landed");
    return "released";
  }
  let token: string;
  try {
    const stored = readToken(dir, claimId);
    if (stored.id !== claimId) throw new Error(`it holds claim ${stored.id}'s token`);
    token = stored.token;
  } catch (e) {
    did.push(`release owed: its token can't be read (${maskTokens(String((e as Error)?.message ?? e)).slice(0, 120)})`);
    return "owed";
  }
  const b = await brain();
  if (!b.ok) {
    did.push(`release owed: the brain isn't ready (${b.detail})`);
    return "owed";
  }
  const reply: ClaimReply = await releaseClaim(d.fetch, b.base, d.brainKey, { id: claimId, token, reason });
  // An ended claim (released by board-sync or an operator, or taken over after it lapsed) needs no release.
  // Whose end it was (claims.ts releaseOf): the runner's own earlier release, its answer lost, comes back as already
  // released with this very reason, and is its own; any other already-ended claim may be someone else's now.
  const whose = releaseOf(reply, reason);
  if (whose !== null) {
    if (!keepToken) deleteToken(dir, claimId);
    did.push(whose === "ended" ? "its claim had already been ended (by board-sync, an operator or a take-over)" : reply.kind === "released" && reply.alreadyEnded ? "its claim's earlier release had landed" : "released its claim");
    return whose;
  }
  did.push(`release owed: ${reply.kind === "unattributed" ? (reply.retryable ? "the registry can't attribute the key yet" : "an operator must act (the registry can't attribute the key)") : "detail" in reply ? maskTokens(reply.detail).slice(0, 160) : reply.kind}`);
  return "owed";
}

/**
 * The hand-back's Linear write, guarded by the ticket as it is now, as one write: the move to Backlog only while it is
 * still In Progress, where the run left it, and the relabel only while it is still labelled `agent-ready`. A ticket a
 * person moved or relabelled since is left as they left it; one Linear has no more (deleted, or moved to another team)
 * drops both. Returns what it came to (null while it is still owed), and a note for a write it dropped.
 */
async function handBackWrite(d: ReconcileDeps, ticket: string, move: boolean, label: boolean, did: string[]): Promise<{ came: Relabelled | null; note: string | null }> {
  const t = await ticketNow(d.gql, ticket);
  if (!t.ok) {
    if (t.gone) {
      did.push(`dropped the hand-back: ${t.detail}`);
      return { came: "left", note: `step 0: the owed hand-back of ${ticket} was dropped: ${t.detail}` };
    }
    did.push(`hand-back owed: ${t.detail}`);
    return { came: null, note: null };
  }
  // Already where the hand-back puts it (in Backlog; labelled for a person, `agent-ready` off): the runner's own write
  // landed just before a stop, its record not yet told. Done, not a person's act.
  const inBacklog = t.state.name === BACKLOG.name && t.state.type === BACKLOG.type;
  const relabelled = t.labelIds.includes(d.handedBackLabelId) && !t.labelIds.includes(d.readyLabelId);
  if ((move || label) && (!move || inBacklog) && (!label || relabelled)) {
    did.push(`${ticket} is already handed back`);
    return { came: true, note: null };
  }
  const moveDue = move && t.state.name === IN_PROGRESS.name && t.state.type === IN_PROGRESS.type;
  const labelDue = label && t.labelIds.includes(d.readyLabelId);
  const write = moveDue && labelDue ? "work" : moveDue ? "env" : labelDue ? "label" : null;
  if (write === null) {
    did.push(`left ${ticket} as it is (${t.state.name}, ${t.labelIds.includes(d.readyLabelId) ? "labelled" : "not labelled"} agent-ready): not where a hand-back would move it from`);
    return { came: "left", note: `step 0: the owed hand-back of ${ticket} was dropped: it is ${t.state.name}, ${t.labelIds.includes(d.readyLabelId) ? "labelled" : "not labelled"} agent-ready` };
  }
  const back = await handBack(d.gql, d.cfg, { identifier: ticket, kind: write, readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
  if (!back.ok) {
    did.push(`hand-back owed: ${back.detail}`);
    return { came: null, note: null };
  }
  did.push(write === "work" ? "moved to Backlog and labelled for a person" : write === "env" ? "moved to Backlog" : "labelled for a person");
  // A whole write is `true`; a part of it, what the ticket allowed.
  const came: Relabelled = write === "work" || (write === "env" && !label) || (write === "label" && !move) ? true : write === "env" ? "moved" : "labelled";
  return { came, note: null };
}

/**
 * Retry a run's owed steps: the release (its own reason), the hand-back's Linear write (a move to Backlog and a relabel,
 * as one guarded write), a move to In Progress while the ticket hasn't started and is still labelled `agent-ready` and
 * not for a person (a published run's), and the comment last, rebuilt from the record so it says what landed. A step
 * the ticket's state makes moot is dropped, said in the record's notes. An owed publish or capture stays owed for a
 * later cut. Each step's result is written to the record as it lands.
 */
async function retryOwed(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, did: string[]): Promise<void> {
  const drop = (pred: (o: OwedStep) => boolean, extra: (rec: RunRecord) => void = () => {}): RunRecord => updateRecord(dir, (rec) => { rec.owed = rec.owed.filter((o) => !pred(o)); extra(rec); });
  const rel = r.owed.find((x) => x.kind === "release");
  if (rel) {
    const got = r.claimId === null ? "released" : await release(d, r.claimId, rel.reason ?? cut(`agent-runner run ${r.run}: ${r.outcome ?? "open"}`), brain, did);
    if (got !== "owed") r = drop((x) => x.kind === "release");
    // The brain had ended the claim: the work may be someone else's now (taken over after the claim lapsed), or its
    // ticket closed. Nothing more is written to its ticket.
    if (got === "ended") {
      const ticket = r.ticket;
      r = drop((o) => o.kind === "move" || o.kind === "label" || o.kind === "comment", (rec) => { rec.notes.push(`step 0: ${ticket}'s claim had already been ended (board-sync after the ticket closed, an operator, or a take-over), so its hand-back was dropped: the ticket is left as it is`); });
      did.push("its hand-back dropped: the ticket is left as it is");
    }
  }
  const move = r.owed.some((o) => o.kind === "move" && o.to !== "In Progress");
  const label = r.owed.some((o) => o.kind === "label");
  if (move || label) {
    const w = await handBackWrite(d, r.ticket, move, label, did);
    if (w.came !== null) {
      const came = w.came;
      r = drop((o) => o.kind === "label" || (o.kind === "move" && o.to !== "In Progress"), (rec) => {
        if (came === "moved" || came === "labelled" || came === "left") rec.handed = came;
        if (w.note) rec.notes.push(w.note);
      });
    }
  }
  if (r.owed.some((o) => o.kind === "move" && o.to === "In Progress")) {
    const t = await ticketNow(d.gql, r.ticket);
    if (!t.ok && !t.gone) did.push(`move owed: ${t.detail}`);
    else {
      const due = t.ok && (t.state.type === "backlog" || t.state.type === "unstarted" || t.state.type === "triage") && t.labelIds.includes(d.readyLabelId) && !t.labelIds.includes(d.handedBackLabelId);
      const ticket = r.ticket;
      if (!due) {
        const why = t.ok ? `${ticket} is ${t.state.name}, as someone left it` : t.detail;
        did.push(`dropped the move to In Progress: ${why}`);
        r = drop((o) => o.kind === "move" && o.to === "In Progress", (rec) => { rec.notes.push(`step 0: the owed move of ${ticket} to In Progress was dropped: ${why}`); });
      } else {
        const moved = await moveToInProgress(d.gql, d.cfg, ticket);
        if (moved.ok) {
          did.push("moved to In Progress");
          r = drop((o) => o.kind === "move" && o.to === "In Progress");
        } else did.push(`move owed: ${moved.detail}`);
      }
    }
  }
  if (r.owed.some((o) => o.kind === "comment")) {
    const cm = await comment(d.gql, r.ticket, commentFor(dir, r, d.cfg.repo));
    if (cm.ok) {
      did.push("commented");
      drop((o) => o.kind === "comment");
    } else {
      // A ticket Linear has no more takes no comment, now or later.
      const t = await ticketNow(d.gql, r.ticket);
      if (!t.ok && t.gone) {
        const ticket = r.ticket;
        did.push(`dropped the comment: ${t.detail}`);
        drop((o) => o.kind === "comment", (rec) => { rec.notes.push(`step 0: the owed comment on ${ticket} was dropped: ${t.detail}`); });
      } else did.push(`comment owed: ${cm.detail}`);
    }
  }
}

/**
 * The claim tokens no run record names: a runner that stopped between its claim and its record, or after a claim on a
 * closed ticket whose release didn't land. Each ticket, moved to In Progress at the claim and never worked, goes back
 * to Backlog if it is still In Progress, its label kept, with a comment only if that move lands; then the claim is
 * released. A release that fails keeps the token, so the next tick tries again, and finds the move already made.
 */
async function orphans(d: ReconcileDeps, dir: string, named: Set<string>, brain: Brain): Promise<RunReport[]> {
  const reports: RunReport[] = [];
  for (const t of listTokens(dir).tokens) {
    if (named.has(t.id)) continue;
    const did: string[] = [];
    try {
      // Released first: its ticket is touched only once the claim was the runner's to release, never one the brain
      // had already ended (taken over, or its ticket closed).
      // The token is kept until the ticket's move is settled, so a Linear outage after the release is tried again next
      // tick (its release then answers as the runner's own, by its reason).
      const got = await release(d, t.id, cut(`agent-runner: a claim on ${t.ticket} that no run record names (the runner stopped before its run began); released by a later tick`), brain, did, true);
      if (got === "ended") deleteToken(dir, t.id);
      if (got === "released") {
        const w = await handBackWrite(d, t.ticket, true, false, did);
        if (w.came === null) {
          reports.push({ run: `claim ${t.id}`, ticket: t.ticket, kind: "orphan", did: [...did, "its token kept: the move is tried again next tick"], owed: 1 });
          continue;
        }
        deleteToken(dir, t.id);
        if (w.came === true && !did.some((x) => x.endsWith("is already handed back"))) {
          const cm = await comment(d.gql, t.ticket, `**Agent runner — a claim without a run.**\n\nThe runner claimed ${t.ticket} and stopped before its run began (a crash, a sleep or a reboot). A later tick released the claim and moved the ticket back to Backlog, its label kept so a later run can take it.`);
          did.push(cm.ok ? "commented" : `comment not sent: ${cm.detail}`);
        }
      }
    } catch (e) {
      did.push(`stopped on an error: ${maskTokens(String((e as Error)?.message ?? e)).slice(0, 200)}`);
    }
    reports.push({ run: `claim ${t.id}`, ticket: t.ticket, kind: "orphan", did, owed: 0 });
  }
  return reports;
}

/** The tick log's lines for a reconcile, the runner's own words. */
export function reconcileLines(res: ReconcileResult): string[] {
  return [
    ...res.ended.map((e) => `a leftover session: ${e}`),
    ...res.unreadable.map((u) => `a run record couldn't be read: ${u}`),
    ...res.reports.map((p) => `${p.run} (${p.ticket}, ${p.kind}): ${p.did.join("; ") || "nothing to do now"}${p.owed ? `; ${p.owed} step(s) still owed` : ""}`),
  ];
}
