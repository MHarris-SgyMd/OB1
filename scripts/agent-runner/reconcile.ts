/**
 * reconcile.ts — step 0's reconcile of the runner's own open runs (SMD-4087 cut 3b-3a; docs/agent-runner.md,
 * "Reconciling open runs" and "On a failure"). Every tick, under the lock and before any new run, the runner reads
 * every run record that isn't finished (record.ts isFinished), and every record whose claim's token is still kept, and
 * settles what it can:
 *
 *   - a run that died (a crash, a sleep, a reboot) still holds its claim: its session's leftover processes are ended,
 *     its clone deleted, and it is handed back, as a pass if it stopped after passing its gate, a work failure once its
 *     worker had started, else as an environment failure. A run settled before its hand-back began (its token kept, no
 *     release owed) is handed back the same way, as its outcome says;
 *   - a published run's PR is read (cut 3b-3b): merged, its claim is released, its branch deleted and the ticket told;
 *     closed without merging, the same, and the ticket handed back; handed to a person (changes asked for, or the
 *     ticket assigned or delegated), its claim released; still open, its claim renewed, and CI's result on the head
 *     the runner last pushed said once for that head; a claim taken meanwhile stops the runner's part, the ticket
 *     labelled for a person;
 *   - a rework round that died (SMD-5327 PR 2a) settles with nothing released, its entry in its published run's
 *     record ended, and that run's read of the PR settles whether the round's push landed;
 *   - a run that stopped during its publish has its PR looked for on GitHub, and is published once the App's PR from
 *     its branch is found; without one its owed publish is retried from its record (cut 3b-3c), up to PUBLISH_TRIES
 *     tries that reach their push and, of tries stopping before it, stops spanning PUBLISH_STALL_HOURS (each gap
 *     between them counting at most PUBLISH_STALL_GAP_HOURS), then handed back as a stopped publish;
 *   - a run whose record never named its claim is settled with nothing to hand back (its claim's token is then an
 *     orphan's, below), and a record whose claim was released but which never said how it ended is settled with
 *     nothing written to Linear;
 *   - the steps a run owes (a release, the hand-back's Linear write, a published run's move to In Progress, a closed
 *     PR's branch deletion, the comments) are retried, each guarded so a late retry never undoes what a person did
 *     meanwhile;
 *   - a claim's token that no record names (a runner that stopped between its claim and its record) is released, the
 *     ticket moved back to Backlog if it is still In Progress, the token kept until that move is settled.
 *
 * A dead run's hand-back is written into its record ahead, with its outcome, before any of it is tried, as live.ts
 * writes its own, and so is what a published run's PR settles it to: a stop partway leaves exactly what is still owed.
 * An owed publish is retried through the live run's own publish (live.ts publishWith). It takes the claim client,
 * GitHub, Linear and the process table through injected deps, so its self-check (reconcile-check.ts) drives it
 * offline. Never throws.
 *
 * Beside its own reading of a record (`classify`), step 0 has the run's machine read it too, when the tick could
 * load it, and says where the two differ (SMD-5374 PR 2; `ReconcileDeps.fold`, `machineLines`). Nothing above acts
 * on that. The machine reads every record step 0 can read, the finished ones among them, which the settling above
 * passes over.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { brainReady, claimsDir, deleteToken, hasToken, lapseBound, LAPSED_OTHERS, listClaims, listTokens, mayHaveLapsed as mayLapse, othersSinceLapse, readToken, releaseClaim, releaseOf, renewalOf, renewClaim, tokenState, writeToken, type ClaimReply } from "./claims.ts";
import { BACKLOG, comment, handBack, IN_PROGRESS, moveToInProgress, ticketNow } from "./board.ts";
import { SETTLED_STATE_TYPES } from "./select.ts";
import { cut, handbackComment, labelSentence, LEASE_WEEK, owedStep, publishWith, stopWords, type LivePublish, type Relabelled, type Unpublished } from "./live.ts";
import { prLinkComment, type PublishResult } from "./publish.ts";
import { bundleFile, isFinished, isRound, lastPushedHead, listRuns, prBodyFile, readNoFollow, readRecord, readRounds, roundEndOutcome, roundWorkerBegan, runDir, runsDir, STEPS, updateRecord, type CommentAbout, type Outcome, type OwedStep, type ReworkRound, type RunRecord } from "./record.ts";
import { readReading } from "./reading.ts";
import { keepReading, keptOf, RUN_MAX_MIN, type ReportGitHub } from "./report.ts";
import { removeWorkTrees } from "./run.ts";
import { besideClassify, type Fold } from "./run-events.ts";
import { maskTokens, oneLine } from "./text.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql } from "../../db/linear-api.ts";

/** Moved to run.ts, which deletes a run's trees at its end too (SMD-4998); step 0 and its self-check use it from here. */
export { removeWorkTrees };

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

/**
 * What step 0's reconcile asks of GitHub for a published run (cut 3b-3b), injected so the self-check stands in for it;
 * the real ones are github.ts's `prReads` (public reads, never with the App's token) and `appClient`'s `deleteBranch`.
 * None may throw or return a token.
 */
export type PublishedGitHub = {
  /** The run's PR as GitHub has it now, when it is this repo's PR from the run's branch, opened by the App: open, merged or closed, and its head commit. */
  pr: (n: number, branch: string) => Promise<{ ok: true; state: "open" | "merged" | "closed"; head: string } | { ok: false; detail: string }>;
  /** The App's PRs from the run's branch, in any state, the newest first, each with when GitHub says it was opened (a run that stopped during its publish). */
  prsFrom: (branch: string) => Promise<{ ok: true; prs: { number: number; url: string; createdAt: string | null }[] } | { ok: false; detail: string }>;
  /** The numbers of the open PRs whose base is the branch (a PR stacked on the run's): its deletion would close them. */
  basedOn: (branch: string) => Promise<{ ok: true; prs: number[] } | { ok: false; detail: string }>;
  /** Who asks for changes on the PR, by each reviewer's latest verdict, the App's own never counted. */
  changesRequested: (n: number) => Promise<{ ok: true; by: string[] } | { ok: false; detail: string }>;
  /** The PR's commits, oldest first (github.ts `prReads`): a round's push that may or may not have landed is settled by whether its head is among them (SMD-5327 PR 2a). */
  commits: (n: number) => Promise<{ ok: true; commits: { sha: string; parents: number }[]; more: boolean } | { ok: false; detail: string }>;
  /** CI's runs on a commit: whether there are some and all have finished, and the names of those that didn't pass. */
  ci: (sha: string) => Promise<{ ok: true; finished: boolean; runs: number; failed: string[] } | { ok: false; detail: string }>;
  /** Delete the run's branch on GitHub while it is still at `expect`: deleted, or already gone; `left` when no retry mends it (it is elsewhere now, or GitHub refuses the delete), so it stays, for good. */
  deleteBranch: (branch: string, expect: string) => Promise<{ ok: true; was: "deleted" | "gone" } | { ok: false; detail: string; left?: true }>;
};

/** What the reconcile takes from its environment. */
export type ReconcileDeps = {
  /** The runner's state directory: the run records are under `runs/`. */
  state: string;
  /** The runner's own directory: the claim tokens are under `claims/`. */
  runnerDir: string;
  /**
   * The pinned Claude Code's paths, as sessions were started with them: a leftover session's command line starts with
   * one. Every pinned copy, not only this tick's, so a run that died under an earlier pin has its sessions found
   * (cut 3b-3d review pass 1).
   */
  claude: string | string[];
  fetch: Fetch;
  brainKey: string;
  cfg: Config;
  gql: Gql;
  readyLabelId: string;
  handedBackLabelId: string;
  processes: ProcessDeps;
  /**
   * GitHub, for published runs (cut 3b-3b). Without it a published run, and one that stopped during its publish, is
   * held: its claim renewed, nothing written to its ticket, until a tick that reads GitHub (cut 3b-3d review pass 1).
   */
  github?: PublishedGitHub;
  /**
   * The reads a run's report makes of its PR (report.ts `githubFacts`: the PR, its commits, CI's first go), for the
   * report kept beside a record whose PR step 0 found merged or closed, while that read is due (`reportReadDue`;
   * SMD-4091 PR 2). Without them the kept report is made from the record alone.
   */
  reportReads?: ReportGitHub;
  /** Delete a run's clone, review checkout and the suites' two checkouts, or say why it couldn't (`removeWorkTrees` unless the self-check stands in). */
  removeWorkTrees?: (dir: string) => string | null;
  /**
   * The publish's own wiring, the live run's (live.ts LivePublish: the App's client, the check before a publish bound to
   * its readers, the bot's login, the base branch), for an owed publish's retry (cut 3b-3c). Without it a run whose
   * publish is owed has only its claim renewed.
   */
  publish?: LivePublish;
  /**
   * The fold of the run's machine (run-machine.ts `project`), when the tick could load it (install.ts
   * `loadPackaged`): each record step 0 reads is folded beside `classify`, and the tick's log says how many were
   * folded, then the differences (`machineLines`). Nothing acts on it. Without it step 0 reads each record alone, as
   * it always did (SMD-5374 PR 2).
   */
  fold?: Fold;
  now?: () => Date;
};

/**
 * What a record is, read from its own fields and from what is at its claim's token path (claims.ts tokenState):
 *   - `published`: its draft PR was open when last read (`pr` set, no outcome): the PR is read again;
 *   - `publishing`: it stopped during its publish (step `publish`, no outcome, no PR), its token there or not: its
 *     branch or PR may be on GitHub, so GitHub is read before anything else;
 *   - `died`: it stopped without settling, its claim held;
 *   - `stranded`: it settled, but stopped before its hand-back began: its claim held, no release owed;
 *   - `unclaimed`: it stopped without settling before it claimed anything;
 *   - `released`: it stopped without settling, its claim released (a record from before the hand-back was written
 *     ahead);
 *   - `owed`: it settled with steps still owed;
 *   - `finished`: nothing to do;
 *   - `round`: a rework round's own record (`round`, SMD-5327 PR 2a), read as one first, whatever else it holds (its
 *     claim and its PR are the published run's): with no outcome, it stopped without settling, as step 0 runs before
 *     any run; or it settled with steps still owed, left for SMD-5328: step 0 never retries them as a first run's. A
 *     round settled with nothing owed is `finished`.
 */
export type Kind = "published" | "publishing" | "died" | "stranded" | "unclaimed" | "released" | "owed" | "finished" | "round";

/** A record's kind (see Kind), with `token` what is at its claim's token path (`none` for a record with no claim). */
export function classify(r: RunRecord, token: "file" | "none" | "odd"): Kind {
  // A round's record is never read as a first run's: settled with nothing owed it is finished, whatever claim or token
  // it names, so no release of the published run's claim is ever owed for it (SMD-5327 PR 2a review pass 2).
  if (isRound(r)) return r.outcome === null || (Array.isArray(r.owed) && r.owed.length > 0) ? "round" : "finished";
  // A record that says how its claim ended (`claimEnd`) holds it no more, whatever token is left: deleting it may have
  // failed after the write that said so (cut 3b-3b review pass 4).
  const held = r.claimId !== null && token !== "none" && r.claimEnd === undefined;
  if (r.pr !== null && r.outcome === null) return "published";
  if (r.outcome !== null) {
    if (held && r.pr === null && !r.owed.some((o) => o.kind === "release")) return "stranded";
    return isFinished(r) ? "finished" : "owed";
  }
  if (r.claimId === null) return "unclaimed";
  // A run stopped during its publish has GitHub read first, its token there or not: its PR may be open (review pass 5).
  if (r.step === "publish") return "publishing";
  if (!held) return "released";
  return "died";
}

/** What the reconcile did with one run, in the runner's words, for the tick's log. */
export type RunReport = { run: string; ticket: string; kind: Kind | "orphan"; did: string[]; owed: number };

/**
 * The whole reconcile: each run's report, the records that couldn't be read, and the processes it ended or couldn't.
 * With a fold (`ReconcileDeps.fold`), `machine` is how many records were folded beside `classify`, and each one the
 * run's machine read otherwise, by its run, its ticket and the difference (run-events.ts `besideClassify`). The run's
 * name and the ticket are kept whole here, as the record's own words: `differLines` masks and cuts them.
 */
export type ReconcileResult = { reports: RunReport[]; unreadable: string[]; ended: string[]; machine?: { folded: number; differ: { run: string; ticket: string; said: string }[] } };

/**
 * Whether a record that parsed is one the runner writes, as far as step 0 needs before it reads one: `classify`
 * throws on a record with no `owed` list. --plan's lines and `live-run.ts --states` make the same test.
 */
export const isRunnerRecord = (r: RunRecord): boolean => Array.isArray(r.owed) && Array.isArray(r.sessions) && typeof r.ticket === "string" && (STEPS as readonly string[]).includes(r.step);

/** A thrown value's message, masked of tokens and cut at `n` characters. */
const errLine = (e: unknown, n: number): string => maskTokens(String((e as Error)?.message ?? e)).slice(0, n);

/** A string as a RegExp's literal text. */
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The leftover processes of dead runs: each session (its command line starts with the pinned Claude Code and carries
 * `--settings` with a path in a run's record directory under the runner's `runs/`, as every session's does), and every
 * process descended from one, its tool commands among them (Claude Code runs each in a process group of its own).
 * Under the lock no run is live, so any such process is a leftover. A process leading its own group is ended with its
 * group; any other outside those groups alone. The runner itself, its own group, pid 0 and 1 are never targets. A
 * process the agent detached past `setsid` and whose parent has exited (reparented to launchd) isn't found here.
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

/** A PublishResult's fields that stopWords doesn't read, for one rebuilt from a record's `stop`. */
const STOPPED: PublishResult = { published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: false, closed: false, acted: false, unsent: false, workflow: false, step: "precheck", reason: "" };

/**
 * What the record says its hand-back's Linear write came to, for a comment (live.ts Relabelled): owed while a move or
 * relabel is still owed, else what step 0's reconcile wrote (`handed`), else landed whole (the live run's own).
 */
function relabelledOf(r: RunRecord): Relabelled {
  if (r.owed.some((o) => o.kind === "label" || (o.kind === "move" && o.to !== "In Progress"))) return false;
  return r.handed ?? true;
}

/** Why an owed publish was handed over with its claim's token gone (cut 3b-3c review pass 2), in the runner's words. */
const TOKEN_GONE = "the runner's token for its claim is gone, so it couldn't renew or release the claim";

/**
 * The comment a run owes, rebuilt from its record in the runner's own words, never model text and never a publish's
 * own reason: a dead run's (`died`), a published run's (its PR link, or what became of its PR: `about`, cut 3b-3b), or
 * the hand-back's (live.ts handbackComment), its stopped publish said from `stop`.
 */
export function commentFor(dir: string, r: RunRecord, repo: string, about?: CommentAbout): string {
  if (r.died) return diedComment(dir, r);
  if (r.pr !== null && about !== undefined && about !== "pr-link") return publishedComment(r, repo, about);
  // A comment a published run owes with no kind is its PR link: a record from before cut 3b-3b named no kinds.
  if (r.pr !== null) return prLinkComment(r.ticket, { number: r.pr, url: `https://github.com/${repo}/pull/${r.pr}` });
  const unpublished: Unpublished | null = r.stop
    ? {
        words: r.stop.lost ? TOKEN_GONE : stopWords({ ...STOPPED, step: r.stop.step as PublishResult["step"], handToPerson: r.stop.final, acted: r.stop.acted, pushed: r.stop.pushed, unsent: r.stop.unsent === true, workflow: r.stop.workflow === true }, (r.publishTries ?? 0) >= PUBLISH_TRIES || r.publishStalledSince !== undefined),
        pushed: r.pushed ?? "no",
        over: r.outcome === "handed-over",
        // How the claim ended, as its release found it (review passes 3, 4): a token gone, someone else's end, or no
        // such claim in the brain.
        released: r.claimEnd === "lost" ? "lost" : r.claimEnd === "ended" ? "ended" : r.claimEnd === "gone" ? "gone" : !r.owed.some((o) => o.kind === "release"),
      }
    : null;
  // live.ts says a stopped publish, and a pass, from a run whose own outcome was none.
  const outcome = r.stop || r.outcome === "passed" ? null : r.outcome;
  return handbackComment({ record: r, outcome, dir }, unpublished, relabelledOf(r));
}

/**
 * What a relabel alone came to, for a published run's comment (a claim taken while its PR was open, CI failing): owed,
 * left as someone set it, or done.
 */
function labelledSentence(r: RunRecord): string {
  if (r.owed.some((o) => o.kind === "label")) return "Labelling the ticket for a person is owed, and retried.";
  return r.handed === "left" ? "Someone moved or relabelled the ticket since, so the runner left it as it is." : "The ticket is labelled for a person.";
}

/** A closed PR's hand-back while its move and relabel are still owed. */
const NOT_HANDED = "Moving the ticket back to Backlog and labelling it for a person is owed, and retried.";

/**
 * A published run's comment on what became of its PR (cut 3b-3b), in the runner's words: merged, closed without
 * merging, its claim taken while the PR was open, or CI's result on the head the runner pushed. Each says what landed
 * (the release, the branch's deletion, the Linear write) and what is still owed.
 */
export function publishedComment(r: RunRecord, repo: string, about: Exclude<CommentAbout, "pr-link">): string {
  const link = `[PR #${r.pr}](https://github.com/${repo}/pull/${r.pr})`;
  const released = r.owed.some((o) => o.kind === "release") ? "Releasing its claim is owed, and retried." : r.claimEnd === "ended" ? "Its claim had already been ended (by board-sync once the ticket closed, an operator, or a take-over after it lapsed)." : r.claimEnd === "gone" ? "The brain had no such claim to release." : r.claimEnd === "lost" ? "The runner's token for its claim was gone, so it couldn't release it: the claim ends when its lease does, unless it is someone else's already." : "The runner released its claim.";
  const branch = r.branchEnd === "deleted" ? `Its branch \`${r.branch}\` is deleted.` : r.branchEnd === "left" ? `Its branch \`${r.branch}\` is left on GitHub: it moved after the PR closed, or GitHub wouldn't delete it (the run's record says which).` : `Deleting its branch \`${r.branch}\` is owed, and retried.`;
  let lines: string[];
  if (about === "merged") {
    lines = [`**Agent runner — ${link} merged.**`, "", `${released} ${branch} The ticket's state is left to the maintainer: its Verify may still need a live check.`];
  } else if (about === "closed" && r.claimLost) {
    const why = r.claimLost.why.replace(/[.\s]+$/, "");
    lines = [`**Agent runner — ${link} was closed without merging.**`, "", `${released} ${branch} ${why}, so the runner's claim was no longer its own: it left the ticket's state as it is. ${labelledSentence(r)}`];
  } else if (about === "closed") {
    const handed = relabelledOf(r);
    const ticket = handed === true ? "The ticket is back in Backlog, labelled for a person." : handed === false ? NOT_HANDED : labelSentence(handed);
    lines = [`**Agent runner — ${link} was closed without merging.**`, "", `${released} ${branch} ${ticket}`];
  } else if (about === "taken") {
    const why = (r.prEnd?.why ?? "The claim ended").replace(/[.\s]+$/, "");
    lines = [`**Agent runner — the runner stopped working on this ticket while ${link} was open.**`, "", `${why.charAt(0).toUpperCase()}${why.slice(1)}. The runner no longer renews its claim; the PR stays open. ${labelledSentence(r)}`];
  } else {
    const head = (r.ci?.head ?? r.head ?? "").slice(0, 12);
    const failed = r.ci?.failed ?? [];
    lines = failed.length === 0
      ? [`**Agent runner — CI passed on ${link}, at the head the runner pushed (\`${head}\`).**`]
      : [`**Agent runner — CI failed on ${link}, at the head the runner pushed (\`${head}\`).**`, "", `Not passed: ${failed.slice(0, 10).map((f) => `\`${f.replace(/`/g, "'")}\``).join(", ")}${failed.length > 10 ? `, and ${failed.length - 10} more` : ""}. The runner doesn't try again. ${labelledSentence(r)}`];
  }
  return maskTokens(lines.join("\n"));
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
function handBackSteps(r: RunRecord, kind: "work" | "env" | "label" | null, reason: string, withComment: boolean, stands = false): OwedStep[] {
  return [
    ...(r.claimId === null ? [] : [owedStep("release", `release claim ${r.claimId}`, stands ? { reason, stands: true } : { reason })]),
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
  const claudes = [d.claude].flat().flatMap((c) => [c, real(c)]);
  const stray = await endStrays(d.processes, [runs, real(runs)], claudes);
  const ended = stray.problem ? [`the process table couldn't be read (${stray.problem}): no dead run is handed back this tick`] : [...stray.ended, ...stray.refused.map((t) => `${t} refused every signal`)];
  // A dead run's clone is deleted and its claim released only once its leftovers are known to be ended.
  const clear = stray.problem === null && stray.refused.length === 0;
  const listed = listRuns(d.state);
  const reports: RunReport[] = [];
  const unreadable = [...listed.unreadable];
  const named = new Set<string>();
  const machine: NonNullable<ReconcileResult["machine"]> = { folded: 0, differ: [] };
  // The brain is asked once, and only when a release is due.
  let base: Awaited<ReturnType<Brain>> | null = null;
  const brain: Brain = async () => (base ??= await brainReady(d.fetch, d.cfg, d.brainKey));
  const tokens = claimsDir(d.runnerDir);

  for (const run of listed.runs) {
    const dir = runDir(d.state, run);
    const did: string[] = [];
    let kind: Kind = "finished";
    let r: RunRecord;
    try {
      r = readRecord(dir);
      if (!isRunnerRecord(r)) throw new Error("its record isn't one the runner writes");
    } catch (e) {
      unreadable.push(`${run}: ${errLine(e, 200)}`);
      continue;
    }
    // A round's record names no claim of its own (`RoundOf`): one that does is never taken for the claim's holder, here
    // or in the token delete below (SMD-5327 PR 2a review pass 6).
    if (r.claimId !== null && !isRound(r)) named.add(r.claimId);
    try {
      // A token left behind after its record said how the claim ended (its delete failed, or a stop): deleted now, a
      // delete that fails again said and left for the next tick, never stopping the run's own steps (review pass 5).
      if (!isRound(r) && r.claimId !== null && r.claimEnd !== undefined && hasToken(tokens, r.claimId)) {
        try {
          deleteToken(tokens, r.claimId);
          did.push("deleted a token left after its claim's end was recorded");
        } catch (e) {
          did.push(`a token left after its claim's end was recorded couldn't be deleted (${errLine(e, 120)})`);
        }
      }
      // An owed publish whose PR is recorded is done: publish.ts writes the PR's number, and a stop before the retry's
      // own write left the publish owed beside it (review pass 1). Left, it would keep the record from finishing. A PR
      // recorded before the live run's own settle owes the move to In Progress that settle would have made (pass 3).
      if (!isRound(r) && r.pr !== null && r.outcome === null && (r.owed.some((o) => o.kind === "publish") || owesMove(r))) {
        const n = r.pr;
        const owedPublish = r.owed.some((o) => o.kind === "publish");
        updateRecord(dir, (rec) => {
          rec.owed = rec.owed.filter((o) => o.kind !== "publish");
          delete rec.stop;
          delete rec.pushed;
          delete rec.publishStalledSince;
          delete rec.publishStalledLast;
          oweMove(rec);
          rec.notes.push(owedPublish ? `step 0: its PR #${n} is recorded, so its owed publish is done` : `step 0: its PR #${n} is recorded, and the move to In Progress its claim's may have missed is owed`);
        });
        r = readRecord(dir);
        did.push(owedPublish ? `its owed publish is done: its PR #${n} is recorded` : `its PR #${n} is recorded: the move to In Progress owed`);
      }
      const token = r.claimId === null ? "none" : tokenState(tokens, r.claimId);
      kind = classify(r, token);
      // The run's machine beside that reading, of the record and the token `classify` was given: a difference is
      // said, and nothing below reads it (SMD-5374 PR 2). The fold is made here alone, where `classify` is: after
      // the two mends above, which `classify` reads too, and not after what step 0 writes below, which no `classify`
      // reads until the next tick's, with that tick's fold beside it.
      if (d.fold) {
        machine.folded++;
        const beside = besideClassify(d.fold, r, token, kind);
        if (beside.differs !== null) machine.differ.push({ run, ticket: r.ticket, said: beside.differs });
      }
      if (kind === "finished") {
        // A finished run is handled no further, but its kept report is made again when this tick did something
        // beside it (a leftover token deleted: kept as it was, the report went on saying the token was left; review
        // pass 1), and when it is behind its record or the clock (`finishedReportBehind`).
        if (did.length > 0 || finishedReportBehind(d, dir, r, now())) await keepReport(d, dir, now, did);
        if (did.length) reports.push({ run, ticket: r.ticket, kind, did, owed: 0 });
        continue;
      }
      const unsettled = kind === "died" || kind === "unclaimed" || kind === "released" || (kind === "round" && r.outcome === null);
      if (unsettled && !clear) {
        did.push("left for the next tick: its leftover processes couldn't be ended");
      } else if ((kind === "publishing" || kind === "published") && !d.github) {
        // Without GitHub's reads, what became of its publish or its PR can't be read: held, its claim renewed, nothing
        // written to the ticket, until a tick that reads GitHub (cut 3b-3d review pass 1).
        did.push(kind === "publishing" ? "it stopped during its publish, so its branch or PR may be on GitHub: left until GitHub can be read, its claim held meanwhile" : "its PR can't be read without GitHub: left until it can be, its claim held meanwhile");
        await keepHeld(d, dir, r, brain, now, did);
      } else if (kind === "publishing") {
        {
          const found = await adopt(d, dir, r, did);
          if (found === "adopted") {
            kind = "published";
            await publishedRun(d, dir, readRecord(dir), brain, now, did);
          } else if (found === "none" && d.publish && r.publishInput) await retryPublish(d, dir, r, brain, now, did);
          // A lookup that failed retries nothing: a PR it couldn't see may be there, and a try would be counted for it.
          else await keepHeld(d, dir, r, brain, now, did);
        }
      } else if (kind === "published" && d.github) {
        // Its PR read first (docs): what it owed before (its PR link, its move to In Progress) is retried after, so a
        // PR that merged or was handed over meanwhile drops a move it no longer wants.
        await publishedRun(d, dir, r, brain, now, did);
      } else if (kind === "round" && r.outcome !== null) {
        // A round's owed steps (its comment, its label write, its stamp) are SMD-5328's to retry: a first run's retries
        // would write to the ticket as a hand-back does (SMD-5327 PR 2a review pass 1).
        did.push(`rework round ${r.round?.n ?? "?"} owes ${r.owed.length} step(s), which step 0 doesn't retry for a round yet (SMD-5328): left as they are`);
      } else if (kind === "round") {
        const left = (d.removeWorkTrees ?? removeWorkTrees)(dir);
        if (left !== null) did.push(left);
        settleRound(d.state, dir, r, now, did);
      } else {
        if (unsettled) {
          const left = (d.removeWorkTrees ?? removeWorkTrees)(dir);
          if (left !== null) did.push(left);
        }
        settle(dir, r, kind, now, did);
        await retryOwed(d, dir, readRecord(dir), brain, did);
      }
    } catch (e) {
      did.push(`stopped on an error: ${errLine(e, 200)}`);
    }
    await keepReport(d, dir, now, did);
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
  return { reports, unreadable, ended, ...(d.fold ? { machine } : {}) };
}

/** How long after it found a PR ended step 0 goes on asking GitHub for the run's report, when GitHub hasn't answered whole. */
export const REPORT_READ_HOURS = 24;
/** How far ahead of the clock a PR's recorded end may be and still count as just now (report.ts allows a run's end the same). */
const REPORT_CLOCK_SLACK_MS = 60_000;

/**
 * Whether a finished run's kept report is behind, and so made again, by looks that cost no more than a small file's
 * read each tick:
 *   - it has none, or what is there is no kept report (a file cut short or edited): its own write at its end failed,
 *     or it ended before the install held this (review pass 1). Tried at each tick until one is written;
 *   - GitHub's word of its PR is still due (`reportReadDue`): a run that finishes in the tick its PR is found merged,
 *     as most do (review pass 2);
 *   - it was made while the run was not yet judged for what is left beside it (`settling`): only the clock ends that,
 *     and the report then names what was left (review pass 2);
 *   - it gives the PR by the record's own word though the record keeps GitHub's (`kept`): the report's write failed,
 *     once, in the tick that kept that word, and nothing else would ever make the report again (review pass 3).
 * Each of the last two ends itself once the report is written. A report made by a read GitHub never answered whole
 * while it was due is left as that read made it, its failure's words in it: the docs say so.
 */
function finishedReportBehind(d: ReconcileDeps, dir: string, r: RunRecord, now: Date): boolean {
  if (reportReadDue(d, r, now)) return true;
  const report = readReading(dir)?.report;
  if (report === undefined) return true;
  return report.settling === true || (report.pr?.from === "record" && keptOf(r) !== null);
}

/**
 * Whether GitHub is to be read for a run's report this tick (SMD-4091 PR 2): its PR ended merged or closed, as step 0
 * recorded it; the record doesn't yet keep GitHub's whole word of it (`kept`, as report.ts reads it: none, or one whose
 * read had no answer for CI); and step 0 recorded the end less than REPORT_READ_HOURS ago. That time is the clock's
 * at the tick that found the PR ended (`prEnd.at`), not GitHub's: a PR that merged while the Mac was off is read for
 * a day from when it is found. So the read is made in that tick and, while GitHub doesn't answer, at each tick of the
 * day after, whether or not anything else is owed for the run (review pass 2: tied to the run still being handled, a
 * failed read was never made again for a run that finished in the same tick, and was made without end for one that
 * kept owing); then no more, and the report made on demand reads GitHub itself. A PR the runner let go while it was
 * open is never read here, nor one whose end the record doesn't date, nor one dated more than a minute ahead of the
 * clock, as a clock stepped back leaves it (review pass 3: such a one stayed under a day old, and was asked for, until
 * its date and a day).
 */
export function reportReadDue(d: ReconcileDeps, r: RunRecord, now: Date): boolean {
  if (!d.reportReads || (r.prEnd?.state !== "merged" && r.prEnd?.state !== "closed")) return false;
  const kept = keptOf(r);
  if (kept !== null && !kept.again) return false;
  const since = now.getTime() - Date.parse(r.prEnd.at);
  return Number.isFinite(since) && since >= -REPORT_CLOCK_SLACK_MS && since < REPORT_READ_HOURS * 3_600_000;
}

/**
 * Keeps the report of a run beside its record (reading.ts, SMD-4091 PR 2), written only when it says something the
 * kept one doesn't. GitHub is read for it when that is due (`reportReadDue`), and what it answered is kept in the
 * record (`kept`); each such read that asked GitHub anything is said in the tick's log, with what it kept and what
 * the record then holds. Never throws: a report that can't be kept is said, and changes nothing of what step 0 did.
 */
async function keepReport(d: ReconcileDeps, dir: string, now: () => Date, did: string[]): Promise<void> {
  try {
    const r = readRecord(dir);
    const at = now();
    const gh = reportReadDue(d, r, at) ? (d.reportReads ?? null) : null;
    const res = await keepReading({ state: d.state, runnerDir: d.runnerDir, dir, at: "step 0", gh, now: at });
    // Nothing asked: not due, or a record whose PR number or branch is none of the runner's, which GitHub is never
    // asked for (report.ts `githubFacts`).
    if (gh === null || !res.asked) return;
    // The end of the asking by its time, so the last such line in a log read later shows whether it has passed.
    const again = `asked again at each tick until ${new Date(Date.parse(r.prEnd?.at ?? "") + REPORT_READ_HOURS * 3_600_000).toISOString()}, ${REPORT_READ_HOURS} hours after its PR was found ended`;
    if (res.keptRecord === "whole") did.push(`what GitHub says of PR #${r.pr} now is kept in its record, for its report`);
    else if (res.keptRecord === "part") did.push(`what GitHub says of PR #${r.pr}'s changes is kept in its record, for its report; it didn't answer for CI: ${again}`);
    else {
      // What the record holds now, not what this read gave: an earlier read's part stays (review pass 3: the line said
      // the record kept none of GitHub's word while it held the changes).
      const holds = keptOf(readRecord(dir)) !== null ? "what an earlier read answered, and nothing of this one" : "none of GitHub's word";
      did.push(`PR #${r.pr} was read for its report and ${res.reading.github && res.reading.report.pr?.state === "open" ? "GitHub says it is open" : "GitHub didn't answer for it or for its commits"}, so its record keeps ${holds}: ${again}`);
    }
  } catch (e) {
    // The run's directory is said by no path: a path is long enough to cut the file's name off the line.
    did.push(`its report couldn't be kept beside its record (${errLine(e, 400).split(dir).join("its directory").slice(0, 160)})`);
  }
}

/**
 * Write ahead what a run's kind settles it to, before any of its hand-back is tried: a dead run's outcome (a pass if it
 * stopped after passing its gate, a work failure once its worker had started, else an environment failure), its end
 * time and the step it reached (`died`), and its hand-back owed; a stranded run's hand-back, by its outcome; a run that
 * stopped before its claim, settled `no-op`; a record whose claim was released, settled with nothing owed, so nothing is
 * written to Linear. An owed or published run is already settled.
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
 * The outcome a rework round's own record ends with once its push is settled (SMD-5327 PR 2c-3a review pass 1; docs,
 * "A round that died"): a round whose push landed (`pushed` yes) is a round that pushed, `published`, where it had
 * ended a work or an environment failure (it died after writing its head, or round-push.ts `roundPush` left its push
 * `maybe`); a hand-over stays one (a forced update, or someone's push over the round's). Any other outcome stands: a
 * push that didn't land leaves a round that died a work failure and an outage an environment end.
 */
export const roundOutcomeOfPush = (x: Pick<ReworkRound, "pushed">, outcome: Outcome): Outcome => (x.pushed === "yes" && (outcome === "work-failure" || outcome === "env-failure") ? "published" : outcome);

/** A published run's name as a round's record may give it: one directory under `runs/`, as record.ts `runId` makes one, never a path out of it. */
const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * A rework round that stopped without settling (SMD-5327 PR 2a; docs, "Responding to review", "A round that died"),
 * once its leftover processes are ended and its clone deleted. Its own record settles as a first run's death does, a
 * work failure once its worker session began (its session's entry written, record.ts `roundWorkerBegan`) and an
 * environment failure before, but owes nothing and releases nothing: the published run's record goes on holding the
 * claim, and the PR is still the work. In that record the round's entry ends too, marked started as its worker session
 * began, whatever the entry said before (run.ts marks it before the session starts), and a head it wrote with no
 * outcome of its push is a `maybe`, which that record's read of the PR settles (`settleRoundPush`), this tick or the
 * next (step 0 reads the newest records first, so a round before its published run). A published record that can't be
 * read or written for a reason that may mend by a later tick (`MENDS`) leaves the round for that tick; one not named as
 * a run, not a directory, not there, or of another ticket ends no entry, said. What a round that pushed owes (its
 * comment, its label write, its stamp) is SMD-5328's.
 *
 * A round run.ts ended, stopped between its entry's end and its record's outcome, didn't die: its entry, ended, names
 * the outcome run.ts meant (`ReworkRound.outcome`, read through `roundEndOutcome`), and that outcome and the entry's
 * words settle its record, its entry left as run.ts wrote it (SMD-5327 PR 2c-1 review pass 2). The outcome from its
 * sessions would be wrong there: a workflow `main` changed at step 7 is an environment end after the worker's session,
 * a conflict at the merge a work failure before it, a worker that changed nothing a no-op. An entry marked `closed`
 * (round-push.ts: step 8 found the ticket closed) says so in that record's note too, the ticket to be left as the
 * person left it (SMD-5327 PR 2c-3a review pass 3).
 *
 * Either way, a push its entry already holds as landed (`pushed` yes, settled by the published run's read of its PR
 * before the round settled) makes it a round that pushed (`roundOutcomeOfPush`); one settled later is written into its
 * record by that read (`settleRoundPush`; SMD-5327 PR 2c-3a review pass 1).
 */
function settleRound(state: string, dir: string, r: RunRecord, now: () => Date, did: string[]): void {
  const at = now().toISOString();
  // Its worker session began when run.ts wrote the session's entry, just before starting it, as the day's count reads
  // it (gates.ts `dayUse`); not by its step, which run.ts sets to `work` before it builds the brief (review pass 1). A
  // session Anthropic left unanswered before its first tool call is no start (record.ts `roundWorkerBegan`, PR 2c-1
  // review pass 1).
  const started = roundWorkerBegan(r);
  const outcome: Outcome = started ? "work-failure" : "env-failure";
  const round = r.round as NonNullable<RunRecord["round"]>;
  const ended = `died at step ${r.step}`;
  // The published run's record, by the name the round's record gives it: a run id, never this record's own, and one
  // whose ticket is the round's. Anything else is written nowhere, and said.
  let entry = "";
  // Set where run.ts ended the round's entry with the outcome it meant (above).
  let taken: { outcome: Outcome; words: string; endedAt: string; closed: boolean } | null = null;
  // Set where its entry already holds its push as landed: a round that pushed, not one that ended short.
  let landed = false;
  const named = typeof round.published === "string" && RUN_NAME.test(round.published) && round.published !== r.run ? runDir(state, round.published) : null;
  // A directory, never a link out of `runs/`, as listRuns reads one (review pass 6).
  const kind = named === null ? null : dirKind(named);
  // A look that failed for a reason a later tick may mend leaves the round for that tick, as a failed write does below.
  if (kind !== null && typeof kind === "object") {
    did.push(`rework round ${round.n}: its published run's record ${round.published} couldn't be looked at (${kind.mends}): left for the next tick`);
    return;
  }
  const published = named !== null && kind !== false ? named : null;
  if (named !== null && kind === false) entry = `its published run's record ${round.published} is no directory under the runs (a link, or another file), so no round entry was ended`;
  else if (published === null) entry = "its published run's record isn't named as a run, so no round entry was ended";
  else {
    try {
      const pub = readRecord(published);
      // The round's own latest entry, ended by run.ts with the outcome it meant: that end settles the record.
      const own = (Array.isArray(pub.rounds) ? pub.rounds : []).filter((x) => typeof x === "object" && x !== null && x.n === round.n && x.run === r.run).at(-1);
      const ownMeant = own !== undefined && own.endedAt !== undefined ? roundEndOutcome(own) : null;
      const meant = own !== undefined && ownMeant !== null ? roundOutcomeOfPush(own, ownMeant) : null;
      if (pub.ticket !== r.ticket) entry = `its published run's record ${round.published} is of ${shownTicket(pub.ticket)}, not ${r.ticket}, so no round entry was ended`;
      else if (own !== undefined && meant !== null) {
        taken = { outcome: meant, words: typeof own.ended === "string" ? oneLine(own.ended, 300) : "", endedAt: typeof own.endedAt === "string" && !Number.isNaN(Date.parse(own.endedAt)) ? own.endedAt : at, closed: own.closed === true };
      } else {
        let found = false;
        updateRecord(published, (rec) => {
          landed = false;
          const mine = (Array.isArray(rec.rounds) ? rec.rounds : []).filter((x) => typeof x === "object" && x !== null && x.n === round.n && x.run === r.run);
          const x = mine.at(-1);
          if (x === undefined || x.endedAt !== undefined) return;
          found = true;
          // Set either way: run.ts marks the entry started before it starts the session, so a round that stopped
          // between the two, or whose session Anthropic left unanswered, has it marked with no session begun (PR 2c-1
          // review pass 1).
          x.sessionStarted = started;
          if (typeof x.pushedHead === "string" && x.pushedHead !== "" && x.pushed === undefined) x.pushed = "maybe";
          landed = x.pushed === "yes";
          x.endedAt = at;
          x.ended = ended;
          rec.notes.push(`step 0: rework round ${round.n} (${r.run}) ${ended}${x.pushed === "maybe" ? "; whether its push landed is read from the PR" : ""}`);
        });
        entry = found ? `its entry in ${round.published}'s record ended` : `${round.published}'s record holds no open entry for it`;
      }
    } catch (e) {
      // A failure that may mend by a later tick (`MENDS`) leaves the round for that tick, its entry's session and push
      // not lost (review passes 3 and 4).
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== undefined && MENDS.has(code)) {
        did.push(`rework round ${round.n}: its published run's record ${round.published} couldn't be read or written (${errLine(e, 120)}): left for the next tick`);
        return;
      }
      // Not there, not a record (torn, or no run's), or a path no retry mends: nothing to end, said (review pass 4).
      entry = code === "ENOENT" ? `its published run's record ${round.published} isn't there, so no round entry was ended` : `its published run's record ${round.published} couldn't be read as one (${errLine(e, 120)}), so no round entry was ended`;
    }
  }
  if (taken !== null) {
    const t = taken;
    updateRecord(dir, (rec) => {
      rec.outcome = t.outcome;
      rec.endedAt = t.endedAt;
      rec.workEndedAt = t.endedAt;
      if (t.words !== "") rec.notes.push(t.words);
      rec.notes.push(`step 0: rework round ${round.n} had ended (${t.outcome}), its entry in ${round.published}'s record says, but its own record was never settled: settled with that outcome, nothing released${t.closed ? "; its ticket was found closed, deleted or archived, to be left as the person left it" : ""}`);
    });
    did.push(`rework round ${round.n} settled ${t.outcome}, as its entry says run.ts ended it (its own record never got the outcome), nothing released`);
    return;
  }
  const settled: Outcome = landed ? "published" : outcome;
  updateRecord(dir, (rec) => {
    rec.outcome = settled;
    rec.endedAt = at;
    rec.died = { step: r.step, at };
    rec.notes.push(`step 0: rework round ${round.n} stopped without finishing (at step ${r.step}); nothing released, the published run's record keeps the claim; ${entry}${landed ? "; its push landed, as the PR showed, so it is a round that pushed" : ""}`);
  });
  did.push(`rework round ${round.n} settled ${settled} (it stopped at ${r.step}${landed ? ", its push landed" : ""}), nothing released; ${entry}`);
}

/** The failures of a record's read or write that may mend by a later tick: permissions, a read-only or full disk, the system's limits, I/O, a network mount's. */
const MENDS = new Set(["EACCES", "EPERM", "EROFS", "EIO", "ENOSPC", "EDQUOT", "EMFILE", "ENFILE", "EAGAIN", "EBUSY", "ESTALE", "ETIMEDOUT"]);

/**
 * What is at a published run's directory, looked at without following a link, as listRuns looks (review pass 6): a
 * directory (`true`); nothing (`gone`); something else, a link or a file (`false`); or a look that failed for a reason a
 * later tick may mend (`MENDS`), which says nothing of what is there (`{ mends }`, the boyscout read).
 */
export function dirKind(p: string, look: (p: string) => { isDirectory(): boolean } = lstatSync): boolean | "gone" | { mends: string } {
  try {
    return look(p).isDirectory();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return "gone";
    return code !== undefined && MENDS.has(code) ? { mends: code } : false;
  }
}

/** A ticket id from a record read from disk, shown as text. */
const shownTicket = (t: unknown): string => (typeof t === "string" ? t.slice(0, 20) : "another ticket");

/** What a release came to (`release`). */
type Released = "released" | "ended" | "gone" | "lost" | "owed" | "stuck";

/**
 * Release a claim with its token file, which the caller deletes once its record says how the claim ended (review pass
 * 3): this never deletes it.
 * `released`: it landed now, or had before (the brain's row carries this very reason); `ended`: the brain had ended it
 * already (taken over after it lapsed, or released because its ticket closed), so the work may be someone else's now;
 * `gone`: the brain has no such claim, so there is nothing to release; `lost`: its token is gone and the brain still
 * holds the claim (a person's delete), so it can't be released and may be someone else's: read as `ended` (review
 * passes 4 and 5); `owed`: not now, and a retry may land it (the brain down, the registry not yet able to attribute the
 * key, the ticket's claims unlisted); `stuck`: not until a person acts (a refusal no retry mends, a token that can't be
 * read), so it stays owed, retried each tick, but holds nothing else back (review pass 2).
 */
async function release(d: ReconcileDeps, claimId: string, ticket: string, reason: string, brain: Brain, did: string[]): Promise<Released> {
  const dir = claimsDir(d.runnerDir);
  // A token gone while its release is still owed: a person's delete, or a record from before the runner kept a token
  // until its record said how the claim ended (its own release landed, the record not told). The brain's row on the
  // ticket says which (review pass 5).
  if (tokenState(dir, claimId) === "none") {
    const b = await brain();
    if (!b.ok) {
      did.push(`release owed: its token is gone, and the brain isn't ready to say how its claim stands (${b.detail})`);
      return "owed";
    }
    const listed = await listClaims(d.fetch, b.base, d.brainKey, ticket);
    if (!listed.ok) {
      did.push(`release owed: its token is gone, and the ticket's claims couldn't be listed (${listed.detail})`);
      return "owed";
    }
    const row = listed.claims.find((c) => c.id === claimId);
    if (row && row.releasedAt !== null) {
      const own = row.releaseReason === reason;
      did.push(own ? "its token is gone: its earlier release had landed" : "its token is gone, and its claim had already been ended (by board-sync, an operator or a take-over)");
      return own ? "released" : "ended";
    }
    if (!row) {
      did.push("its token is gone, and the brain has no such claim on the ticket");
      return "gone";
    }
    did.push("its claim's token is gone (deleted by a person) and the brain still holds the claim, so the runner can't release it");
    return "lost";
  }
  let token: string;
  try {
    const stored = readToken(dir, claimId);
    if (stored.id !== claimId) throw new Error(`it holds claim ${stored.id}'s token`);
    token = stored.token;
  } catch (e) {
    did.push(`release owed until a person acts: its token can't be read (${errLine(e, 120)})`);
    return "stuck";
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
    did.push(whose === "ended" ? "its claim had already been ended (by board-sync, an operator or a take-over)" : reply.kind === "released" && reply.alreadyEnded ? "its claim's earlier release had landed" : "released its claim");
    return whose;
  }
  if (reply.kind === "refused" && reply.code === "CLAIM_NOT_FOUND") {
    did.push("the brain has no such claim, so there was nothing to release");
    return "gone";
  }
  if (reply.kind === "refused" || (reply.kind === "unattributed" && !reply.retryable)) {
    did.push(`release owed until a person acts: ${reply.kind === "unattributed" ? "an operator must act (the registry can't attribute the key)" : `the brain refused it (${reply.code})`}`);
    return "stuck";
  }
  did.push(`release owed: ${reply.kind === "unattributed" ? "the registry can't attribute the key yet" : "detail" in reply ? maskTokens(reply.detail).slice(0, 160) : reply.kind}`);
  return "owed";
}

/**
 * The hand-back's Linear write, guarded by the ticket as it is now, as one write: the move to Backlog only while it is
 * still In Progress, where the run left it, and the relabel only while it is not handed back already (`agent-ready`
 * is not asked since SMD-5000 PR 2a: a ticket is taken on an approval, labelled or not, as board.ts `handBack`
 * relabels). A ticket a person moved since is left as they left it; one Linear has no more (deleted, or moved to another team)
 * drops both. Returns what it came to (null while it is still owed), and a note for a write it dropped.
 */
async function handBackWrite(d: ReconcileDeps, ticket: string, move: boolean, label: boolean, did: string[]): Promise<{ came: Relabelled | null; note: string | null; already?: true }> {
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
  const agentReady = t.labelIds.includes(d.readyLabelId);
  const inBacklog = t.state.name === BACKLOG.name && t.state.type === BACKLOG.type;
  const relabelled = t.labelIds.includes(d.handedBackLabelId) && !agentReady;
  if ((move || label) && (!move || inBacklog) && (!label || relabelled)) {
    did.push(`${ticket} is already handed back`);
    return { came: true, note: null, already: true };
  }
  const moveDue = move && t.state.name === IN_PROGRESS.name && t.state.type === IN_PROGRESS.type;
  const labelDue = label && !relabelled;
  const write = moveDue && labelDue ? "work" : moveDue ? "env" : labelDue ? "label" : null;
  if (write === null) {
    const where = `${t.state.name}${relabelled ? ", labelled for a person" : ""}`;
    did.push(`left ${ticket} as it is (${where}): not where a hand-back would move it from`);
    return { came: "left", note: `step 0: the owed hand-back of ${ticket} was dropped: it is ${where}` };
  }
  const back = await handBack(d.gql, d.cfg, { identifier: ticket, kind: write, readyLabelId: d.readyLabelId, handedBackLabelId: d.handedBackLabelId });
  if (!back.ok) {
    did.push(`hand-back owed: ${back.detail}`);
    return { came: null, note: null };
  }
  did.push(write === "work" ? "moved to Backlog and labelled for a person" : write === "env" ? "moved to Backlog" : "labelled for a person");
  // A whole write is `true`; a part of it, what the ticket allowed. A part already where the hand-back puts it (the
  // runner's own earlier relabel, a CI failure's say) counts as done, not as a person's.
  const came: Relabelled = write === "work" || (write === "env" && (!label || relabelled)) || (write === "label" && (!move || inBacklog)) ? true : write === "env" ? "moved" : "labelled";
  return { came, note: null };
}

/**
 * Retry a run's owed steps: the release (its own reason), the hand-back's Linear write (a move to Backlog and a relabel,
 * as one guarded write), a move to In Progress while the ticket hasn't started and is not for a person (a published
 * run's; `agent-ready` put on in the same write, not asked, SMD-5000 PR 2a), the deletion of a closed PR's branch while it is where the PR left it (cut
 * 3b-3b), and the comments last, each rebuilt from the record so it says what landed. A step the ticket's state makes
 * moot is dropped, said in the record's notes. An owed publish is retried apart (retryPublish, cut 3b-3c). Each step's
 * result is written to the record as it lands. The Linear writes and comments wait while a release a retry may land is
 * owed (its hand-back not standing), or while the caller can't yet tell the claim is the runner's (`hold`).
 */
async function retryOwed(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, did: string[], hold = false): Promise<void> {
  const drop = (pred: (o: OwedStep) => boolean, extra: (rec: RunRecord) => void = () => {}): RunRecord => updateRecord(dir, (rec) => { rec.owed = rec.owed.filter((o) => !pred(o)); extra(rec); });
  const rel = r.owed.find((x) => x.kind === "release");
  let pending = false;
  if (rel) {
    // The token is kept until the record says how the claim ended (review pass 3): deleted first, a record write that
    // failed would read next tick as the runner's own release landing, and hand back a ticket someone else holds.
    const got: Released = r.claimId === null ? "released" : await release(d, r.claimId, r.ticket, rel.reason ?? cut(`agent-runner run ${r.run}: ${r.outcome ?? "open"}`), brain, did);
    const id = r.claimId;
    if (got !== "owed" && got !== "stuck") {
      r = drop((x) => x.kind === "release", (rec) => { rec.claimEnd = got; });
      if (id !== null) deleteToken(claimsDir(d.runnerDir), id);
    }
    pending = got === "owed" && !rel.stands;
    // The brain had ended the claim: the work may be someone else's now (taken over after the claim lapsed), or its
    // ticket closed. What is still owed of its hand-back is dropped, what had landed stays (after a stuck release, an
    // operator's end and a take-over can't be told apart), unless the hand-back was decided from what ended it (a
    // merged PR's, which board-sync may close the ticket after; a claim taken while its PR was open: `stands`). A closed
    // PR's branch is deleted all the same.
    if ((got === "ended" || got === "lost") && !rel.stands && r.owed.some((o) => o.kind === "move" || o.kind === "label" || o.kind === "comment")) {
      const ticket = r.ticket;
      const why = got === "lost" ? "its claim's token was gone, so the runner couldn't tell the claim was still its own" : `${ticket}'s claim had already been ended (board-sync after the ticket closed, an operator, or a take-over)`;
      r = drop((o) => o.kind === "move" || o.kind === "label" || o.kind === "comment", (rec) => { rec.notes.push(`step 0: ${why}, so what was still owed of its hand-back was dropped: the ticket is left as it is`); });
      did.push("its hand-back dropped: the ticket is left as it is");
    }
  }
  // A release a retry may land, whose hand-back doesn't stand, holds the Linear writes back: whether the claim is still
  // the runner's to hand back (and not board-sync's, an operator's or another holder's) is known only once it lands (cut
  // 3b-3b review pass 1). One only a person can mend (a refusal, a token that can't be read) holds nothing back: the
  // guarded writes go on, as they always did (review pass 2). `hold`: the caller can't yet tell the claim is still the
  // runner's (its PR unread with the claim lost, or past the lease's end with the check unfinished). A branch's
  // deletion, GitHub's, goes on either way.
  const waiting = pending || hold;
  if (waiting && r.owed.some((o) => o.kind === "move" || o.kind === "label" || o.kind === "comment")) did.push(hold ? "its Linear writes wait until its claim and PR can be read" : "its Linear writes wait for its claim's release");
  const move = !waiting && r.owed.some((o) => o.kind === "move" && o.to !== "In Progress");
  const label = !waiting && r.owed.some((o) => o.kind === "label");
  if (move || label) {
    const w = await handBackWrite(d, r.ticket, move, label, did);
    if (w.came !== null) {
      const came = w.came;
      r = drop((o) => o.kind === "label" || (o.kind === "move" && o.to !== "In Progress"), (rec) => {
        if (came === "moved" || came === "labelled" || came === "left") rec.handed = came;
        else delete rec.handed;
        if (w.note) rec.notes.push(w.note);
      });
    }
  }
  if (!waiting && r.owed.some((o) => o.kind === "move" && o.to === "In Progress")) {
    const t = await ticketNow(d.gql, r.ticket);
    if (!t.ok && !t.gone) did.push(`move owed: ${t.detail}`);
    else {
      // `agent-ready` is not asked (SMD-5000 PR 2a): a ticket is taken on an approval in the brain, labelled or not.
      const due = t.ok && (t.state.type === "backlog" || t.state.type === "unstarted" || t.state.type === "triage") && !t.labelIds.includes(d.handedBackLabelId);
      const ticket = r.ticket;
      if (!due) {
        const why = t.ok ? `${ticket} is ${t.state.name}, as someone left it` : t.detail;
        did.push(`dropped the move to In Progress: ${why}`);
        r = drop((o) => o.kind === "move" && o.to === "In Progress", (rec) => { rec.notes.push(`step 0: the owed move of ${ticket} to In Progress was dropped: ${why}`); });
      } else {
        const moved = await moveToInProgress(d.gql, d.cfg, ticket, d.readyLabelId);
        if (moved.ok) {
          did.push("moved to In Progress");
          r = drop((o) => o.kind === "move" && o.to === "In Progress");
        } else did.push(`move owed: ${moved.detail}`);
      }
    }
  }
  for (const o of r.owed.filter((x) => x.kind === "branch")) {
    if (!d.github) {
      did.push("deleting its branch owed: GitHub isn't read this tick");
      break;
    }
    if (typeof o.sha !== "string") {
      r = drop((x) => x.kind === "branch" && x.at === o.at && x.why === o.why, (rec) => { rec.branchEnd = "left"; rec.notes.push("step 0: the owed deletion of the run's branch named no commit, so the branch is left"); });
      continue;
    }
    // A PR stacked on the branch (its base) would be closed by its deletion: the deletion waits while one is open.
    const stacked = await d.github.basedOn(r.branch);
    if (!stacked.ok || stacked.prs.length > 0) {
      did.push(`deleting its branch owed: ${stacked.ok ? `an open PR is based on it (#${stacked.prs.slice(0, 3).join(", #")})` : stacked.detail}`);
      continue;
    }
    const del = await d.github.deleteBranch(r.branch, o.sha);
    const same = (x: OwedStep): boolean => x.kind === "branch" && x.sha === o.sha && x.at === o.at;
    if (del.ok) {
      did.push(del.was === "deleted" ? `deleted ${r.branch} on GitHub` : `${r.branch} was already gone from GitHub`);
      r = drop(same, (rec) => { rec.branchEnd = "deleted"; });
    } else if (del.left) {
      const note = `step 0: the run's branch was left on GitHub: ${del.detail}`;
      did.push(`left ${r.branch} on GitHub: ${del.detail}`);
      r = drop(same, (rec) => { rec.branchEnd = "left"; rec.notes.push(note); });
    } else did.push(`deleting its branch owed: ${del.detail}`);
  }
  // Each owed comment in the order it was owed, each said by its kind; one that lands comes off before the next is sent.
  for (const o of waiting ? [] : r.owed.filter((x) => x.kind === "comment")) {
    const same = (x: OwedStep): boolean => x.kind === "comment" && x.about === o.about && x.at === o.at && x.why === o.why;
    const cm = await comment(d.gql, r.ticket, commentFor(dir, r, d.cfg.repo, o.about));
    if (cm.ok) {
      did.push(o.about && o.about !== "pr-link" ? `commented (${o.about})` : "commented");
      r = drop(same);
      continue;
    }
    // A ticket Linear has no more takes no comment, now or later.
    const t = await ticketNow(d.gql, r.ticket);
    if (!t.ok && t.gone) {
      const ticket = r.ticket;
      did.push(`dropped the comment: ${t.detail}`);
      drop((x) => x.kind === "comment", (rec) => { rec.notes.push(`step 0: the owed comment on ${ticket} was dropped: ${t.detail}`); });
    } else did.push(`comment owed: ${cm.detail}`);
    break;
  }
}

/**
 * A run that stopped during its publish (cut 3b-3b): the App's PR from its branch, opened since the run began, is the
 * run's, so the run is published, as its publish would have left it: the PR's number recorded and its link owed on the
 * ticket (its claim's lease raised to a week by the published run's renewal, as every open PR's is). An earlier run's
 * PR from the same branch name (its branch deleted once its PR closed, so a later run of the ticket could push there
 * again) was opened before this run began, and is not this run's. `adopted` when it was; `none` when GitHub has none,
 * the owed publish then retried (retryPublish, cut 3b-3c); `unread` when the lookup failed, its claim then held and
 * nothing retried, since a PR the lookup couldn't see may be there.
 */
async function adopt(d: ReconcileDeps, dir: string, r: RunRecord, did: string[]): Promise<"adopted" | "none" | "unread"> {
  const found = await d.github!.prsFrom(r.branch);
  if (!found.ok) {
    did.push(`it stopped during its publish, and its branch's PRs couldn't be read (${found.detail}): tried again next tick`);
    return "unread";
  }
  const began = Date.parse(r.startedAt);
  const pr = found.prs.find((p) => p.createdAt !== null && Number.isFinite(began) && Date.parse(p.createdAt) >= began);
  if (!pr) {
    did.push("it stopped during its publish, and GitHub has no PR of the App's from its branch opened since the run began: its publish is owed");
    return "none";
  }
  updateRecord(dir, (rec) => {
    rec.pr = pr.number;
    // Its publish is done: an owed one left beside it would keep the record from ever finishing (review pass 1).
    rec.owed = rec.owed.filter((o) => o.kind !== "publish");
    delete rec.stop;
    delete rec.pushed;
    delete rec.publishStalledSince;
    delete rec.publishStalledLast;
    // The ticket stays In Progress while its PR is open, so a move the claim's may have missed is owed (review pass 2).
    oweMove(rec);
    rec.notes.push(`step 0: the run stopped during its publish; GitHub had the App's PR #${pr.number} from its branch, opened since the run began, so the run is published`);
    // Not twice: the live run may have owed it already (its publish's record write failed, its comment too).
    if (!rec.owed.some((o) => o.kind === "comment" && (o.about === undefined || o.about === "pr-link"))) rec.owed.push(owedStep("comment", `comment PR #${pr.number}'s link on ${r.ticket}`, { about: "pr-link" }));
  });
  did.push(`it stopped during its publish, but GitHub has the App's PR #${pr.number} from its branch: published`);
  return "adopted";
}

/**
 * Whether a published run owes the move to In Progress: the move at the claim may not have landed
 * (`publishInput.leftIn`), and none was made or owed since (`publishMoved`; cut 3b-3c review passes 2, 3). The ticket
 * is kept In Progress while its PR is open. A PR that merges first drops the move (cut 3b-3b's settle), so a ticket
 * whose claim's move never landed can still be left in Backlog: a follow-up, SMD-4843.
 */
function owesMove(r: RunRecord): boolean {
  return r.publishInput !== undefined && r.publishInput.leftIn !== "In Progress" && r.publishMoved !== true && !r.owed.some((o) => o.kind === "move" && o.to === "In Progress");
}

/** Owe the move to In Progress, once, if the run owes it (owesMove). */
function oweMove(rec: RunRecord): void {
  if (owesMove(rec)) rec.owed.push(moveStep(rec.ticket));
  if (rec.publishInput !== undefined && rec.publishInput.leftIn !== "In Progress") rec.publishMoved = true;
}

const moveStep = (ticket: string): OwedStep => owedStep("move", `move ${ticket} to In Progress: its move at the claim may not have landed`, { to: "In Progress" });

/** How many of a publish's tries may reach their push, the live run's own first (cut 3b-3c): past it, the run is handed back as a stopped publish is. */
export const PUBLISH_TRIES = 5;

/**
 * How long a publish's tries may keep stopping before their push, uncounted (the check before publishing, or its
 * renewal, unreadable), before step 0 hands the run back as it does at the cap (cut 3b-3c review pass 4): an outage
 * uses up no tries, but a lasting fault (a check that throws every time) doesn't hold the ticket for good. It is
 * measured over the stops the runner saw, first to last (`publishStalledSince` to `publishStalledLast`, review pass 5).
 */
export const PUBLISH_STALL_HOURS = 48;

/**
 * The most a gap between two uncounted stops counts toward the stall (cut 3b-3c review pass 6): a weekend or a night
 * with the Mac asleep, followed by a stop, counts this much and no more, so time with no tick is not taken for a fault.
 */
export const PUBLISH_STALL_GAP_HOURS = 6;

/** Where a publish stopped, as the record keeps it (`stop`), and whether its branch reached GitHub (`pushed`), from a result and the record's `pushed` before it (`was`). */
function stopOf(res: Pick<PublishResult, "step" | "handToPerson" | "acted" | "pushed" | "unsent"> & Partial<Pick<PublishResult, "workflow">>, was: RunRecord["pushed"]): { stop: NonNullable<RunRecord["stop"]>; pushed: RunRecord["pushed"] } {
  const now: RunRecord["pushed"] = res.pushed ? "yes" : res.step === "push" && !res.handToPerson && !res.unsent ? "maybe" : undefined;
  // A push an earlier try landed, or may have, stays so: a later try that stopped before its push says nothing of it.
  const pushed = now === "yes" || was === "yes" ? "yes" : now ?? was;
  return { stop: { step: res.step, final: res.handToPerson, acted: res.acted, pushed: res.pushed, unsent: res.unsent, ...(res.workflow ? { workflow: true as const } : {}) }, pushed };
}

/**
 * Retry a run's owed publish from its record (cut 3b-3c), once its PR isn't on GitHub (adopt read that first): the
 * brief's text, where the move left the ticket, the claim's piece and lease, the PR body kept beside the record, and
 * the run's own branch, commit, claim and start, through the live run's own publish (live.ts publishWith). The try is
 * counted in the record before it is made, with a stop that says its push may have run, so a stop during it still
 * counts it and the hand-back after it doesn't say nothing was pushed (review pass 1). Then it settles as the live
 * run's would:
 *   - published: its record names its PR, owing what the publish owed and, if the move to In Progress may not have
 *     landed, that move; the next tick reads it as a published run's;
 *   - owed again (a retry may mend it): left owed, what stopped it kept, its claim renewed if the try didn't renew it.
 *     Once the tries run out (PUBLISH_TRIES), the next tick hands it back as a stopped publish, its comment saying the
 *     runner's tries didn't get it done, once GitHub has been read for a PR the last try opened (review pass 1). A try
 *     that stopped before its push is uncounted; once such stops span PUBLISH_STALL_HOURS, the run is handed back the
 *     same way in that try's own tick, its ticket read first (review passes 4 to 7);
 *   - the ticket closed before it: its claim released, the ticket left as the person left it (`no-op`);
 *   - someone's act stopped it: handed over, relabelled for a person, its state left (`handed-over`);
 *   - any other final stop: handed back to Backlog, relabelled for a person (`work-failure`).
 * A claim a renewal said was lost (`claimLost`) is handed over without a try, or, lost to the ticket's closing, released
 * with the ticket left as it is. A claim whose token is gone is handed over, nothing released, whatever else stopped it.
 * A record whose commit or PR body is gone can't be published, and is handed back. Those settles and the cap's make no
 * check before publishing, so the ticket is read first: closed, gone or moved since, it is settled as closed and left
 * as it is (its claim released unless its token is gone); not readable, it waits a tick, its claim held (review
 * passes 2, 3). What a settle owes is written ahead, then done as any owed step is.
 */
async function retryPublish(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, now: () => Date, did: string[]): Promise<void> {
  const pub = d.publish!;
  const input = r.publishInput!;
  const tries = r.publishTries ?? 1;
  const tokens = claimsDir(d.runnerDir);
  // Where the record stood before this tick's try. A record stopped during its publish with no stop at all is the live
  // run's own try, ended by the runner stopping mid-publish, so its push may have run (review pass 2).
  const prior: RunRecord["pushed"] = r.pushed ?? (r.stop === undefined ? "maybe" : undefined);
  const where = (pushed: RunRecord["pushed"]): string => pushed === "yes" ? `branch ${r.branch} pushed to GitHub, a draft PR from it unconfirmed` : pushed === "maybe" ? `branch ${r.branch} may have reached GitHub, no draft PR opened` : `branch ${r.branch} in the bare repository, not pushed`;
  type Stopped = Pick<PublishResult, "step" | "handToPerson" | "acted" | "pushed" | "unsent" | "closed"> & Partial<Pick<PublishResult, "workflow">>;
  // `lost`: the claim's token is gone, so nothing is released, and its record says how the claim ended (review pass 2).
  // `ranOut`: the stall reached its bound, said as the runner's tries having run out.
  const settleStop = async (res: Stopped, why: string, lost = false, ranOut = false): Promise<void> => {
    const { stop, pushed } = stopOf(res, prior);
    const outcome: Outcome = res.closed ? "no-op" : res.handToPerson && res.acted ? "handed-over" : "work-failure";
    const kind = res.closed ? null : outcome === "handed-over" ? "label" : "work";
    const words = lost ? TOKEN_GONE : stopWords({ published: false, pushed: res.pushed, prNumber: null, prUrl: null, leaseRenewed: false, stamped: false, commented: false, owed: [], handToPerson: res.handToPerson, closed: res.closed, acted: res.acted, unsent: res.unsent, workflow: res.workflow === true, step: res.step, reason: "" }, tries >= PUBLISH_TRIES || ranOut);
    // A closed ticket's release says so, as the live run's does (review pass 2).
    const reason = res.closed
      ? cut(`agent-runner: ${r.ticket} was closed, deleted or moved to another team before publishing (run ${r.run}); ${where(pushed)}, and the ticket is left as it was`)
      : cut(`agent-runner passed the gate but was not published (${words}) — run ${r.run}, ${where(pushed)}${outcome === "handed-over" ? "; its state is left as it is" : ""}`);
    const at = now().toISOString();
    updateRecord(dir, (rec) => {
      rec.outcome = outcome;
      rec.endedAt = at;
      rec.stop = lost ? { ...stop, lost: true } : stop;
      if (pushed === undefined) delete rec.pushed;
      else rec.pushed = pushed;
      if (lost) rec.claimEnd = "lost";
      rec.owed = rec.owed.filter((o) => o.kind !== "publish");
      // A claim recorded lost stands its hand-back: an end of it found at the release is no reason to leave the ticket.
      const steps = handBackSteps(r, kind, reason, !res.closed, r.claimLost !== undefined);
      rec.owed.push(...(lost ? steps.filter((o) => o.kind !== "release") : steps));
      rec.notes.push(`step 0: ${why}`);
    });
    did.push(`${why}: settled ${outcome}`);
    await retryOwed(d, dir, readRecord(dir), brain, did);
  };
  const closedStop = (): Stopped => ({ step: "precheck", handToPerson: true, acted: false, pushed: prior === "yes", unsent: false, closed: true });

  // Lost to the ticket's closing: released, the ticket left as the person left it, as a closed publish is (review pass 1).
  if (r.claimLost?.closed) return settleStop(closedStop(), `its claim was recorded lost (${r.claimLost.why}), so its publish isn't retried`);
  const tokenGone = r.claimId !== null && tokenState(tokens, r.claimId) === "none";
  let body: string | null = null;
  let bodyWhy = "";
  try {
    if (!r.head || !r.claimId) throw new Error("its record names no commit or claim");
    body = readNoFollow(prBodyFile(dir));
  } catch (e) {
    bodyWhy = errLine(e, 160);
  }
  // The settles below make no check before publishing, so the ticket is read first: one closed, gone or moved since is
  // settled as closed and left as it is, as a closed check's is, never relabelled or told (review pass 2).
  if (r.claimLost || tokenGone || tries >= PUBLISH_TRIES || body === null) {
    const t = await ticketNow(d.gql, r.ticket);
    if (!t.ok && !t.gone) {
      did.push(`its publish is owed, but its ticket couldn't be read (${t.detail}): settled next tick`);
      // Held meanwhile, as while its PR can't be read (review pass 3): keepHeld renews nothing recorded lost or unreadable,
      // and a token gone has nothing to renew with (review pass 4).
      if (!tokenGone) await keepHeld(d, dir, r, brain, now, did);
      return;
    }
    if (!t.ok || SETTLED_STATE_TYPES.includes(t.state.type)) return settleStop(closedStop(), `its ticket is ${t.ok ? `closed (${t.state.name})` : "gone from Linear, or moved to another team"}, so its publish isn't retried`, tokenGone);
  }
  // A token gone (a person deleted it) can never renew or release the claim: handed over, nothing released, as a
  // published run's is (review pass 1), whatever else stopped it (review passes 2, 3). The claim stays held until its
  // lease ends.
  if (tokenGone) return settleStop({ step: "renew", handToPerson: true, acted: true, pushed: prior === "yes", unsent: false, closed: false }, "the runner's token for its claim is gone, so it can't renew or release it", true);
  if (r.claimLost) return settleStop({ step: "renew", handToPerson: true, acted: true, pushed: prior === "yes", unsent: false, closed: false }, `its claim was recorded lost (${r.claimLost.why}), so its publish isn't retried`);
  const last = r.stop ?? { step: "push", final: false, acted: false, pushed: prior === "yes", unsent: false };
  if (tries >= PUBLISH_TRIES) return settleStop({ step: last.step as PublishResult["step"], handToPerson: false, acted: false, pushed: last.pushed, unsent: last.unsent === true, closed: false }, `its publish was tried ${tries} times, the runner's cap, without a PR`);
  if (body === null || !r.head || !r.claimId) return settleStop({ step: "error", handToPerson: true, acted: false, pushed: prior === "yes", unsent: false, closed: false }, `its publish can't be retried: ${bodyWhy}`);
  let token: string;
  try {
    const stored = readToken(tokens, r.claimId);
    if (stored.id !== r.claimId) throw new Error(`it holds claim ${stored.id}'s token`);
    token = stored.token;
  } catch (e) {
    did.push(`its publish is owed, but its token can't be read (${errLine(e, 120)}): not retried this tick`);
    return;
  }
  const b = await brain();
  if (!b.ok) {
    did.push(`its publish is owed, but the brain isn't ready (${b.detail}): not retried this tick`);
    return;
  }
  // Counted before it is made, with a stop saying its push may have run (or, a push landed before, that its PR is
  // unconfirmed): a stop during the try still counts it, so a try that stops the runner every time ends, and a hand-back
  // after it says the branch may be on GitHub (review passes 1, 2).
  updateRecord(dir, (rec) => {
    rec.publishTries = tries + 1;
    rec.stop = rec.pushed === "yes" ? { step: "pr", final: false, acted: false, pushed: true, unsent: false } : { step: "push", final: false, acted: false, pushed: false, unsent: false };
    if (rec.pushed !== "yes") rec.pushed = "maybe";
  });
  const res = await publishWith(pub, d, b.base, { dir, ticket: r.ticket, claimId: r.claimId, token, branch: r.branch, head: r.head, startedAt: r.startedAt, input, body });
  const try_ = `try ${tries + 1} of ${PUBLISH_TRIES}`;
  if (res.published) {
    const n = res.prNumber;
    // What the publish owed (its PR link's comment, if publish.ts's own write of it failed), and the move to In
    // Progress if it may not have landed: the ticket stays In Progress while its PR is open, as the live run's published
    // path does (review pass 1).
    const isLink = (o: OwedStep): boolean => o.kind === "comment" && o.about === "pr-link";
    const more: OwedStep[] = res.owed.filter((o) => o.kind !== "publish");
    updateRecord(dir, (rec) => {
      if (rec.pr === null && n !== null) rec.pr = n;
      rec.owed = rec.owed.filter((o) => o.kind !== "publish");
      if (res.commented) rec.owed = rec.owed.filter((o) => !isLink(o));
      rec.owed.push(...more.filter((o) => !(isLink(o) && rec.owed.some(isLink))));
      oweMove(rec);
      delete rec.stop;
      delete rec.pushed;
      delete rec.publishStalledSince;
      delete rec.publishStalledLast;
      rec.notes.push(`step 0: its owed publish opened draft PR #${n} (${try_})`);
    });
    did.push(`its owed publish opened draft PR #${n} (${try_}): published`);
    return;
  }
  if (!res.handToPerson && res.owed.some((o) => o.kind === "publish")) {
    // Kept owed even at the cap: the next tick reads GitHub first (adopt), so a PR this try opened, its answer lost, is
    // the run's, and only then does the cap hand it back (review pass 1).
    // A try that stopped before its push (the check before publishing, or the renewal, unreadable) is not counted: an
    // outage of a read uses up no tries, as a brain not ready doesn't (review pass 3). The count stood during the
    // try, so one that stops the runner still counts.
    const counted = res.step === "push" || res.step === "pr";
    const { stop, pushed } = stopOf(res, prior);
    updateRecord(dir, (rec) => {
      if (!counted) {
        rec.publishTries = tries;
        // Its start kept from the first stop. One unreadable or ahead of the clock (a clock stepped back) starts now, and
        // so does one across a counted try the runner stopped during (its push may have run; review pass 6). A gap since
        // the last stop counts at most PUBLISH_STALL_GAP_HOURS: the start moves on by the rest (review pass 6).
        const at = now().getTime();
        const since = Date.parse(rec.publishStalledSince ?? "");
        const prevLast = Date.parse(rec.publishStalledLast ?? rec.publishStalledSince ?? "");
        if (!Number.isFinite(since) || since > at || r.stop?.step === "push" || r.stop?.step === "pr") rec.publishStalledSince = new Date(at).toISOString();
        else if (Number.isFinite(prevLast) && at - prevLast > PUBLISH_STALL_GAP_HOURS * 3600_000) rec.publishStalledSince = new Date(since + (at - prevLast - PUBLISH_STALL_GAP_HOURS * 3600_000)).toISOString();
        rec.publishStalledLast = new Date(at).toISOString();
      } else {
        delete rec.publishStalledSince;
        delete rec.publishStalledLast;
      }
      rec.owed = [...rec.owed.filter((o) => o.kind !== "publish"), ...res.owed.filter((o) => o.kind === "publish")];
      rec.stop = stop;
      if (pushed === undefined) delete rec.pushed;
      else rec.pushed = pushed;
    });
    did.push(`its publish is owed again (${try_}${counted ? "" : ", not counted"}), stopped at its ${res.step} step${counted && tries + 1 >= PUBLISH_TRIES ? ", the runner's cap: handed back next tick, once GitHub is read for its PR" : ""}`);
    // The stall spans the uncounted stops the runner saw, first to last, never the time since (review pass 5), a gap
    // between two counting at most PUBLISH_STALL_GAP_HOURS (review pass 6). A stop that brings it to its bound hands the
    // run back in its own tick, after its failed try, its ticket read first (review pass 6). It is checked only here,
    // never before a try: a record past its bound whose settle didn't land (its ticket unreadable, the runner stopped)
    // is tried again first, and handed back after that try if it fails too (review pass 7).
    const after = readRecord(dir);
    const span = Date.parse(after.publishStalledLast ?? "") - Date.parse(after.publishStalledSince ?? "");
    if (!counted && Number.isFinite(span) && span >= PUBLISH_STALL_HOURS * 3600_000) {
      const t = await ticketNow(d.gql, r.ticket);
      if (t.ok && !SETTLED_STATE_TYPES.includes(t.state.type)) return settleStop({ ...res, closed: false }, `its publish's tries kept stopping before their push across ${PUBLISH_STALL_HOURS} hours or more, the runner's bound, without a PR`, false, true);
      if (t.ok || t.gone) return settleStop(closedStop(), `its ticket is ${t.ok ? `closed (${t.state.name})` : "gone from Linear, or moved to another team"}, so its publish isn't retried`);
      did.push(`its publish's stall reached its bound, but its ticket couldn't be read (${t.detail}): tried again next tick, and handed back if that try fails too`);
    }
    // A try that stopped before its renewal (the check before publishing threw) renewed nothing: the claim is held as
    // it is while the publish can't be retried (review pass 1).
    if (!res.leaseRenewed) await keepHeld(d, dir, readRecord(dir), brain, now, did);
    return;
  }
  return settleStop(res, `its owed publish stopped (${try_}): ${res.closed ? "the ticket was closed, deleted or moved before publishing" : stopWords(res)}`);
}

/**
 * Renew a run's claim while what became of its publish can't yet be read (its PR not found, or the lookup failing): its
 * claim is held meanwhile, as a published run's is through a GitHub outage, so it doesn't lapse a day after step 8
 * (cut 3b-3b review pass 2). A renewal saying the claim is no longer the runner's (taken over, revived with another
 * claim made meanwhile, its ticket closed) is kept in the record (`claimLost`), and the claim renewed no more: the
 * owed publish's retry (cut 3b-3c) hands the run over on it, and the published-run read takes it if its PR turns up
 * (review pass 3). It holds, too, a run whose publish can't be retried (no publish wiring, or a record from before
 * what a retry needs was kept), and, for retryPublish, one whose ticket can't be read before a settle and one whose
 * try renewed nothing (cut 3b-3c).
 */
async function keepHeld(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, now: () => Date, did: string[]): Promise<void> {
  if (r.claimId === null) return;
  if (r.claimLost) {
    did.push(`its claim is no longer the runner's to hold (${r.claimLost.why}): not renewed, left until ${r.pr !== null ? "its PR is read" : "its publish is retried or its PR found"}`);
    return;
  }
  let stored;
  try {
    stored = readToken(claimsDir(d.runnerDir), r.claimId);
    if (stored.id !== r.claimId) throw new Error(`it holds claim ${stored.id}'s token`);
  } catch (e) {
    did.push(`its claim couldn't be renewed: its token can't be read (${errLine(e, 120)})`);
    return;
  }
  // A published run's PR is open, so its lease is a week, as the published-run read raises it (cut 3b-3d review pass
  // 2): a token left at a day would lapse over a weekend with no tick (the schedule runs on weekdays).
  if (r.pr !== null && stored.lease_seconds < LEASE_WEEK) {
    try {
      writeToken(claimsDir(d.runnerDir), { ...stored, lease_seconds: LEASE_WEEK });
      stored = { ...stored, lease_seconds: LEASE_WEEK };
    } catch {
      // Renewed with the day's, and raised again next tick.
    }
  }
  const b = await brain();
  if (!b.ok) {
    did.push(`its claim couldn't be renewed: the brain isn't ready (${b.detail})`);
    return;
  }
  const v = renewalOf(await renewClaim(d.fetch, b.base, d.brainKey, { id: r.claimId, token: stored.token, lease_seconds: stored.lease_seconds }));
  if ("taken" in v) {
    // Its answer is said once (a revival names the claims made meanwhile only in that reply): kept in the record, and
    // the claim renewed no more, so the owed publish's retry (cut 3b-3c), or its PR if one turns up, reads it (review
    // pass 3).
    const why = v.closed ? (r.pr !== null ? "The ticket closed while its PR was open" : "The ticket closed before its PR was found") : v.taken;
    // Lost to the ticket's closing is kept so (`closed`): the retry then leaves the ticket as the person left it (review
    // pass 1).
    updateRecord(dir, (rec) => { rec.claimLost = { at: now().toISOString(), why, ...(v.closed ? { closed: true as const } : {}) }; rec.notes.push(`step 0: ${why}; its claim is renewed no more`); });
    did.push(`${why}: recorded, its claim renewed no more`);
    return;
  }
  did.push(v.held ? "renewed its claim meanwhile" : `its claim's renewal: ${v.retry}`);
}

/**
 * A published run whose PR was open when last read (cut 3b-3b, docs "Reconciling open runs"). The PR is read first, so
 * a PR merged just before board-sync closed its ticket is done, not closed under it:
 *   - merged: settled `published`; its claim released, its branch deleted, a comment; the ticket's state stays the
 *     maintainer's;
 *   - closed without merging: the same, and the ticket moved back to Backlog and labelled for a person;
 *   - handed to a person (someone asks for changes, or the ticket is assigned or delegated): settled `handed-over`, its
 *     claim released with whom it went to, so the maintainer's own sessions can claim the work; the PR stays;
 *   - still open: its claim renewed with its token's lease, raised to a week if it was left at a day. A renewal that
 *     says the claim is no longer the runner's to hold settles it `handed-over` (`taken`): the claim released, found
 *     ended, or gone (none owed), the ticket labelled for a person, and a comment; so does a ticket gone from Linear, a
 *     token gone, or a claim a renewal while its PR wasn't found recorded lost (`claimLost`). Past the lease's end the
 *     claim may have lapsed: a renewal that doesn't say it revived it (an earlier reply lost) has the ticket's claims
 *     listed for one made or renewed meanwhile (CLAUDE.md step 4). Once held, CI's result on the head the runner last
 *     pushed (a rework round's, once its push landed) is said on the ticket once it has finished, once for each such
 *     head; a failure labels the ticket for a person too, and the runner doesn't try again.
 * A rework round's push not known to have landed is settled from the PR before any end is (`settleRoundPush`, SMD-5327
 * PR 2a); while a read again may yet settle it, every end waits for the next tick (`settleAs`).
 * What a settle owes is written ahead, then done, with what the run owed before, as any owed step is. A PR that can't
 * be read still has its claim renewed (a lapse over a GitHub outage would lose it), unless it was recorded lost, but
 * nothing settled. While whether the claim is still the runner's can't be told, or a read or write threw, nothing is
 * written to the ticket (`hold`).
 */
async function publishedRun(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, now: () => Date, did: string[]): Promise<void> {
  let hold = false;
  try {
    hold = (await readAndSettle(d, dir, r, brain, now, did)) === "hold";
  } catch (e) {
    // A read or a write that threw: whether the claim is still the runner's isn't known, so nothing is written to the
    // ticket this tick (review pass 5).
    hold = true;
    throw e;
  } finally {
    await retryOwed(d, dir, readRecord(dir), brain, did, hold);
  }
}

/**
 * A rework round's push that may or may not have landed (record.ts `readRounds` `unsettled`: a `maybe`, or a head
 * written with no outcome and no end), settled from the PR as GitHub has it now, open, merged or closed (SMD-5327
 * PR 2a): landed when the round's head is the PR's head, or among the PR's commits (someone pushed over it since); not
 * landed when it is neither. Two reads settle nothing yet and are made again next tick (`retry`): a list of the PR's
 * commits that couldn't be read (review pass 2), and an open PR's that lacks the head of a round not yet ended, whose
 * leftovers may still push (review passes 5 and 6). Each waits a bounded time (`within`): past it, a read that failed
 * leaves the push unknown, and a head still missing didn't land. A list as long as GitHub lists settles nothing
 * either, said, but holds no end. While the push is unsettled the rework rule holds the ticket. A push that landed
 * makes the round one that pushed, its own record first (`roundPushed`) and its entry's outcome with the push's write,
 * where either had ended a work or an environment failure (`roundOutcomeOfPush`; SMD-5327 PR 2c-3a review pass 1); an
 * own record that can't be looked at, read or written for now leaves the push unsettled, read again within the same
 * wait as a list unread (review pass 2); past that wait, the entry's push is written landed all the same and the
 * record says why the round's own record wasn't made one that pushed, and a push left unknown for good (unread past
 * the wait, or a list as long as GitHub lists) is said once in the record (review pass 3). Returns the record as it
 * stands after, and the round's own directory where its record reads a round that pushed (`round`), for its report
 * to be kept again.
 */
async function settleRoundPush(gh: PublishedGitHub, state: string, dir: string, r: RunRecord, pr: { head: string; open: boolean }, now: Date, did: string[]): Promise<{ record: RunRecord; retry: boolean; round?: string }> {
  const prHead = pr.head;
  const n = readRounds(r).unsettled;
  if (n === null) return { record: r, retry: false };
  const x = (r.rounds ?? []).filter((y) => typeof y === "object" && y !== null && y.n === n).at(-1);
  const head = typeof x?.pushedHead === "string" ? x.pushedHead : "";
  // How long a read again is waited for: a day from the round's end, past which the published run's end is held for it
  // no longer and the push is left unknown (review pass 3); for an entry its round's settle hasn't reached (its
  // leftovers not ended, its record torn), from its read time and a run's longest (review pass 4).
  const endedAt = Date.parse(x?.endedAt ?? "");
  const anchor = Number.isFinite(endedAt) ? endedAt : Date.parse(x?.readAt ?? "");
  const ended = Number.isFinite(endedAt) ? endedAt : anchor + RUN_MAX_MIN * 60_000;
  // A time the record holds ahead of the clock (a clock stepped back, a record written wrong) is out of the wait, as
  // `reportReadDue` reads one, or the wait would last until the clock caught up (review pass 6).
  const within = Number.isFinite(ended) && now.getTime() - anchor >= -REPORT_CLOCK_SLACK_MS && now.getTime() - ended < REPORT_READ_HOURS * 3600_000;
  let landed: "yes" | "no" | null = null;
  let retry = false;
  // Why the push is left unknown for good, where it is (review pass 3).
  let unknownWhy = "";
  if (head !== "" && head === prHead) landed = "yes";
  else if (head !== "") {
    const c = await gh.commits(r.pr as number);
    if (!c.ok) {
      retry = within;
      did.push(`whether rework round ${n}'s push landed couldn't be read (${c.detail}): ${retry ? "read again next tick" : `left unknown, the round having ended over ${REPORT_READ_HOURS} hours ago, or at no time that reads`}`);
      if (!retry) unknownWhy = `PR #${r.pr}'s commits couldn't be read (${oneLine(c.detail, 160)}), the round having ended over ${REPORT_READ_HOURS} hours ago, or at no time that reads`;
    }
    else if (c.commits.some((k) => k.sha === head)) landed = "yes";
    else if (c.more) {
      did.push(`whether rework round ${n}'s push landed can't be told: PR #${r.pr} has as many commits as GitHub lists`);
      unknownWhy = `PR #${r.pr} has as many commits as GitHub lists`;
    }
    // An entry not yet ended may belong to a round whose leftovers still run, its push yet to land: not taken as no
    // push while the wait lasts (review pass 5), unless the PR merged or closed, its commits fixed (review pass 6).
    else if (x?.endedAt === undefined && within && pr.open) {
      retry = true;
      did.push(`rework round ${n}'s head isn't among PR #${r.pr}'s commits yet, and the round hasn't settled: read again next tick`);
    } else landed = "no";
  } else landed = "no";
  if (landed === null) {
    // Left unknown for good (the list as long as GitHub lists, or unread past the wait): said once in the record too,
    // so a reader of it alone knows why the push stays `maybe` (SMD-5327 PR 2c-3a review pass 3).
    const unknown = `step 0: whether rework round ${n}'s push landed is left unknown`;
    if (unknownWhy !== "" && !(Array.isArray(r.notes) && r.notes.some((t) => typeof t === "string" && t.startsWith(unknown)))) {
      updateRecord(dir, (rec) => { rec.notes.push(`${unknown}: ${unknownWhy}`); });
      return { record: readRecord(dir), retry };
    }
    return { record: r, retry };
  }
  const got = landed;
  // The round's own record before the entry's push, so a stop between leaves the push to settle again next tick; one
  // that can't be written yet leaves the push unsettled, read again next tick as a list unread is (review pass 2).
  // Past the wait, the entry's push is written all the same, as the PR shows it, and the record says the round's own
  // record couldn't be made one that pushed, and why: the published run's end settles then, and would leave it unknown
  // for good (review pass 3).
  const round = got === "yes" && x !== undefined ? roundPushed(state, r, x, did) : null;
  const mends = round !== null && typeof round === "object" ? round.mends : null;
  if (mends !== null && within) {
    did.push(`rework round ${n}'s push landed, as its PR shows, but ${mends}: settled again next tick`);
    return { record: r, retry: true };
  }
  updateRecord(dir, (rec) => {
    const y = (rec.rounds ?? []).filter((z) => typeof z === "object" && z !== null && z.n === n).at(-1);
    if (y === undefined) return;
    y.pushed = got;
    const meant = roundEndOutcome(y);
    if (meant !== null) y.outcome = roundOutcomeOfPush(y, meant);
    rec.notes.push(`step 0: rework round ${n}'s push ${got === "yes" ? "landed" : "didn't land"}, as PR #${rec.pr} shows`);
    if (mends !== null) rec.notes.push(`step 0: rework round ${n}'s own record couldn't be made a round that pushed (${mends}), the wait for it over (the round having ended over ${REPORT_READ_HOURS} hours ago, or at no time that reads): left as it was, its entry's push written landed`);
  });
  if (mends !== null) did.push(`rework round ${n}'s push landed, as its PR shows, but ${mends}: its entry written landed all the same, the round having ended over ${REPORT_READ_HOURS} hours ago, or at no time that reads, its own record left as it was`);
  did.push(`rework round ${n}'s push ${got === "yes" ? "landed" : "didn't land"}, as its PR shows`);
  return { record: readRecord(dir), retry: false, ...(typeof round === "string" ? { round } : {}) };
}

/**
 * A rework round's own record made a round that pushed, once its published run's read of the PR found its push landed
 * (`settleRoundPush`; SMD-5327 PR 2c-3a review pass 1): only one already settled a work or an environment failure
 * (`roundOutcomeOfPush`: it died after writing its head, or round-push.ts `roundPush` left its push `maybe`), found
 * by its entry's run name as `settleRound` finds the published run's. One not yet settled is left to `settleRound`,
 * which reads the entry's push, unsaid; one not named as a run, not there, not a record, or not this run's round is
 * left as it is, said. Returns the round's directory where its record now reads a round that pushed, `published`,
 * whether this call wrote it or an earlier one did before a stop (its report then kept again: review pass 2); and a
 * look, a read or a write that fails for a reason a later tick may mend (`MENDS`; any write) as `mends`, so the push
 * is settled again then while its published run goes on renewing (review pass 2).
 */
function roundPushed(state: string, r: RunRecord, x: ReworkRound, did: string[]): string | null | { mends: string } {
  const name = x.run;
  if (typeof name !== "string" || !RUN_NAME.test(name) || name === r.run) {
    did.push(`rework round ${x.n}'s own record isn't named as a run, so it wasn't made a round that pushed`);
    return null;
  }
  const roundDir = runDir(state, name);
  const kind = dirKind(roundDir);
  if (typeof kind === "object") return { mends: `its own record couldn't be looked at (${kind.mends})` };
  if (kind !== true) {
    did.push(`rework round ${x.n}'s own record ${name} is ${kind === "gone" ? "not there" : "no directory under the runs"}, so it wasn't made a round that pushed`);
    return null;
  }
  let own: RunRecord;
  try {
    own = readRecord(roundDir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== undefined && MENDS.has(code)) return { mends: `its own record couldn't be read (${errLine(e, 120)})` };
    did.push(`rework round ${x.n}'s own record ${name} couldn't be read as one (${errLine(e, 120)}), so it wasn't made a round that pushed`);
    return null;
  }
  if (own.outcome === null) return null;
  if (!isRound(own) || own.ticket !== r.ticket || own.round?.published !== r.run || own.round.n !== x.n) {
    did.push(`rework round ${x.n}'s own record ${name} isn't this run's round ${x.n}, so it wasn't made a round that pushed`);
    return null;
  }
  const was = own.outcome;
  const to = roundOutcomeOfPush({ pushed: "yes" }, was);
  if (to === was) return to === "published" ? roundDir : null;
  try {
    updateRecord(roundDir, (rec) => {
      rec.outcome = to;
      rec.notes.push(`step 0: rework round ${x.n}'s push landed, as PR #${r.pr} shows, so it is a round that pushed (${to}), where it had settled ${was}`);
    });
  } catch (e) {
    return { mends: `its own record couldn't be written (${errLine(e, 120)})` };
  }
  did.push(`rework round ${x.n}'s own record made ${to}, its push having landed (it had settled ${was})`);
  return roundDir;
}

/** Read and settle a published run; `hold` when whether its claim is still the runner's isn't yet known (its claim lost with its PR unread, or past the lease's end with the check unfinished), or while a rework round's push waits on a read again (`settleAs`), so nothing is written to its ticket yet. */
async function readAndSettle(d: ReconcileDeps, dir: string, r: RunRecord, brain: Brain, now: () => Date, did: string[]): Promise<"hold" | void> {
  const gh = d.github!;
  const n = r.pr as number;
  const at = now().toISOString();
  const tokens = claimsDir(d.runnerDir);
  // A token gone (a person's delete; the runner deletes one only once its record says how the claim ended) can't
  // release anything: the record says the claim was lost (review pass 3).
  const tokenGone = r.claimId !== null && tokenState(tokens, r.claimId) === "none";
  // A gone token still owes the release: retried, release() reads the brain's row, which says whether it was the
  // runner's own release, someone else's end, no such claim, or still held (`lost`, an ended claim's way), as when the
  // token goes after the settle (review passes 4, 5).
  const owedRelease = (reason: string, stands: boolean): OwedStep[] => (r.claimId === null ? [] : [owedStep("release", `release claim ${r.claimId}`, stands ? { reason: cut(reason), stands: true } : { reason: cut(reason) })]);
  // Set once the PR is read (SMD-5327 PR 2a): a round's push not known to have landed, whose read again may yet settle
  // it (review pass 2).
  let pushWait = false;
  // A settle writes ahead its outcome, how the PR ended and what it owes; a move to In Progress still owed is wanted no
  // more, the PR no longer the runner's open one. Every end of a published run is settled here, once, after which the
  // record is read no more: while a round's push may yet be settled by a read again, any end (merged, closed, handed
  // over, taken) waits for the next tick, nothing settled meanwhile (`hold`; review passes 2 and 3).
  const settleAs = (outcome: Outcome, prEnd: NonNullable<RunRecord["prEnd"]>, steps: OwedStep[], said: string, also: (rec: RunRecord) => void = () => {}): "hold" | void => {
    if (pushWait) {
      did.push(`whether a rework round's push landed isn't settled yet, so its end waits for the next tick (${said})`);
      return "hold";
    }
    updateRecord(dir, (rec) => {
      // What the open PR owed is wanted no more: its move to In Progress, and its link's comment when the settle's own
      // comment carries the link (review pass 2); a hand-over, which says nothing, keeps its link owed (review pass 3).
      const why = `its PR ${prEnd.state === "merged" ? "merged" : prEnd.state === "closed" ? "closed" : "is no longer the runner's to hold"}`;
      const isLink = (o: OwedStep): boolean => prEnd.state !== "handed" && o.kind === "comment" && (o.about === undefined || o.about === "pr-link");
      const staleMove = rec.owed.some((o) => o.kind === "move" && o.to === "In Progress");
      const staleLink = rec.owed.some(isLink);
      rec.owed = rec.owed.filter((o) => !(o.kind === "move" && o.to === "In Progress") && !isLink(o));
      if (tokenGone) rec.claimEnd = "lost";
      if (staleMove) rec.notes.push(`step 0: the owed move of ${r.ticket} to In Progress was dropped: ${why}`);
      if (staleLink) rec.notes.push(`step 0: the owed comment of PR #${n}'s link was dropped: ${why}, and its own comment links it`);
      rec.outcome = outcome;
      rec.endedAt = at;
      rec.prEnd = prEnd;
      rec.owed.push(...steps);
      also(rec);
    });
    did.push(said);
  };
  const closedPr = (state: "merged" | "closed", head: string): "hold" | void => {
    const merged = state === "merged";
    // A claim a renewal said was lost (claimLost), or whose token is gone: the ticket may be someone else's now, so a
    // closed PR doesn't move it; it is labelled for a person, as a taken open PR's is (review passes 4, 5).
    const leave = !merged && (r.claimLost !== undefined || tokenGone);
    return settleAs("published", { state, at }, [
      // A merged PR's hand-back stands even if board-sync closed the ticket and ended the claim first.
      ...owedRelease(`agent-runner run ${r.run}: PR #${n} ${merged ? "merged" : "closed without merging"}`, merged),
      owedStep("branch", `delete ${r.branch} on GitHub`, { sha: head }),
      ...(merged ? [] : leave ? [owedStep("label", `label ${r.ticket} for a person (PR #${n} closed, its claim no longer the runner's)`)] : [owedStep("move", `hand ${r.ticket} back (PR #${n} closed)`, { to: "Backlog" }), owedStep("label", `hand ${r.ticket} back (PR #${n} closed): relabel for a person`)]),
      owedStep("comment", `comment on ${r.ticket}: PR #${n} ${state}`, { about: state }),
    ], merged ? `PR #${n} merged: settled published` : leave ? `PR #${n} was closed without merging: settled published, its ticket's state left (its claim no longer the runner's)` : `PR #${n} was closed without merging: settled published, and handed back`);
  };
  const taken = (why: string, noRelease = false, claimEnd?: "gone"): "hold" | void =>
    settleAs("handed-over", { state: "taken", at, why }, [
      // The claim ended, or holds work someone else may have built on: released, or found ended, its token then
      // deleted; the label and the comment stand either way. A claim the runner can't release (its token gone, or the
      // brain has no such claim) owes none.
      ...(noRelease ? [] : owedRelease(`agent-runner run ${r.run}: stopped while PR #${n} was open: ${why}`, true)),
      owedStep("label", `label ${r.ticket} for a person: ${why}`),
      owedStep("comment", `comment on ${r.ticket}: the runner stopped while PR #${n} was open`, { about: "taken" }),
    ], `${why}: settled handed-over, the ticket labelled for a person`, (rec) => { if (claimEnd) rec.claimEnd = claimEnd; });

  // A claim no longer the runner's, found while its end waits: recorded once, as `keepHeld` records one, since a revival
  // names the claims made meanwhile in that reply alone; the next tick's `claimLost` reads it (SMD-5327 PR 2a review
  // passes 5 and 6).
  const loseClaim = (why: string, closed: boolean): void => {
    updateRecord(dir, (rec) => {
      rec.claimLost ??= { at, why, ...(closed ? { closed: true as const } : {}) };
      rec.notes.push(`step 0: ${why}; its claim is renewed no more`);
    });
    did.push(`${why}: recorded, its claim renewed no more`);
  };
  // Past the lease's end as last known, the claim may have lapsed. Never known, the bound is the run's start plus a day
  // (claims.ts `lapseBound`, as a round reads it before its push). A bound that can't be read lists all the same.
  const bound = lapseBound(r);
  const mayHaveLapsed = mayLapse(bound, now().getTime());
  // An end held for a round's push read while the PR is open (a hand-over, a ticket gone): the claim is renewed all the
  // same, its token's lease raised to a week, so the hold never lapses it (PR 2a review pass 4). Its answer is read as
  // `keepHeld` reads one, a claim no longer the runner's recorded (`loseClaim`, review pass 5).
  const holdRenewed = async (): Promise<"hold"> => {
    if (r.claimId === null || tokenGone) return "hold";
    try {
      let stored = readToken(tokens, r.claimId);
      if (stored.id !== r.claimId) return "hold";
      if (stored.lease_seconds < LEASE_WEEK) {
        writeToken(tokens, { ...stored, lease_seconds: LEASE_WEEK });
        stored = { ...stored, lease_seconds: LEASE_WEEK };
      }
      const b = await brain();
      if (!b.ok) return "hold";
      const reply = await renewClaim(d.fetch, b.base, d.brainKey, { id: r.claimId, token: stored.token, lease_seconds: stored.lease_seconds });
      const v = renewalOf(reply);
      if ("taken" in v) loseClaim(v.taken, v.closed === true);
      else if (v.held) {
        // Within the lease as last known no lapse was possible, so its new end is written; past it, never, so the next
        // tick still lists the ticket's claims (review passes 5 and 6).
        if (!mayHaveLapsed && reply.kind === "renewed" && Number.isFinite(Date.parse(reply.claim.expiresAt))) {
          const end = reply.claim.expiresAt;
          updateRecord(dir, (rec) => { rec.leaseEnd = end; });
        }
        did.push("renewed its claim while its end waits");
      } else did.push(`its claim's renewal, while its end waits: ${v.retry}`);
    } catch {
      // Renewed again next tick.
    }
    return "hold";
  };

  const pr = await gh.pr(n, r.branch);
  // A round's push not known to have landed is settled first, from the PR's head and commits as they stand, merged or
  // closed too: a settle of the PR's end comes once, and would leave it unknown for good (PR 2a review pass 1).
  const pushRead = pr.ok ? await settleRoundPush(gh, d.state, dir, r, { head: pr.head, open: pr.state === "open" }, now(), did) : null;
  if (pushRead) r = pushRead.record;
  // A round made one that pushed has its report kept again, as its own tick came first (review pass 1).
  if (pushRead?.round !== undefined) await keepReport(d, pushRead.round, now, did);
  // While a read again may settle it (`retry`), any end waits a tick (`settleAs`). A list cut short, or a read failing
  // past its bound (`settleRoundPush`), won't read otherwise next time: the end settles, the push left unknown, said.
  pushWait = pushRead?.retry === true;
  if (pr.ok && pr.state !== "open") return closedPr(pr.state, pr.head);
  if (!pr.ok) did.push(`its PR couldn't be read (${pr.detail}): read again next tick, its claim renewed meanwhile`);

  // A claim a renewal while its PR wasn't found said was no longer the runner's (keepHeld): taken, now its PR is read,
  // and not renewed while it can't be (review pass 4).
  if (r.claimLost) {
    if (!pr.ok) {
      did.push(`${r.claimLost.why}: left until its PR can be read, its claim renewed no more`);
      return "hold";
    }
    return taken(r.claimLost.why);
  }

  if (pr.ok) {
    // Handed to a person: someone asks for changes, or the ticket is assigned or delegated (the runner takes only
    // tickets assigned to no one). A read that fails can't say so: the claim is renewed meanwhile, holding it being safe.
    const t = await ticketNow(d.gql, r.ticket);
    const reviews = await gh.changesRequested(n);
    const handed = reviews.ok && reviews.by.length > 0
      ? { to: reviews.by.slice(0, 3).join(", "), why: `asked for changes on PR #${n}` }
      : t.ok && t.assignee ? { to: t.assignee.name ?? "someone", why: "the ticket was assigned to them" }
      : t.ok && t.delegate ? { to: t.delegate.name ?? "an agent", why: "the ticket was delegated to them" }
      : null;
    if (handed) {
      const h = settleAs("handed-over", { state: "handed", at, to: handed.to, why: handed.why }, owedRelease(`agent-runner run ${r.run}: handed to ${handed.to} (${handed.why}); PR #${n} stays open`, false), `handed to ${handed.to} (${handed.why}): settled handed-over, its claim released`);
      return h === "hold" ? holdRenewed() : h;
    }
    // A ticket Linear has no more (deleted, or moved to another team): nothing to work under, so the runner lets go.
    if (!t.ok && t.gone) {
      const h = taken(`The ticket is gone from Linear (${t.detail})`);
      return h === "hold" ? holdRenewed() : h;
    }
    if (!t.ok) did.push(`its ticket couldn't be read (${t.detail}), so whether it was assigned is read again next tick`);
    if (!reviews.ok) did.push(`its PR's reviews couldn't be read (${reviews.detail}): read again next tick`);
  }

  // Renew with the token's own lease (a week once the PR opened), and read the reply as step 8 does.
  if (r.claimId === null) return;
  // Past the lease's end as last known (`bound`, above), the claim may have lapsed: until the check completes, nothing is
  // written to the ticket (`hold`), on every way it can stop short (cut 3b-3b review pass 4).
  const holdIfLapsed = (): "hold" | void => (mayHaveLapsed ? "hold" : undefined);
  if (tokenGone) {
    if (!pr.ok) return holdIfLapsed();
    return taken("The runner's token for the claim is gone, so it can't renew or release it: the claim stays held until its lease ends", true);
  }
  let stored;
  try {
    stored = readToken(tokens, r.claimId);
    if (stored.id !== r.claimId) throw new Error(`it holds claim ${stored.id}'s token`);
  } catch (e) {
    did.push(`renewal owed: its token can't be read (${errLine(e, 120)})`);
    return holdIfLapsed();
  }
  // A PR is open, so the claim's lease is a week (CLAUDE.md step 5): a token left at a day (publish.ts's write of it
  // failed) is raised, or the claim would lapse over every weekend (review pass 2).
  if (stored.lease_seconds < LEASE_WEEK) {
    try {
      writeToken(tokens, { ...stored, lease_seconds: LEASE_WEEK });
      stored = { ...stored, lease_seconds: LEASE_WEEK };
    } catch {
      // Renewed with the day's, and raised again next tick.
    }
  }
  const b = await brain();
  if (!b.ok) {
    did.push(`renewal owed: the brain isn't ready (${b.detail})`);
    return holdIfLapsed();
  }
  const reply = await renewClaim(d.fetch, b.base, d.brainKey, { id: r.claimId, token: stored.token, lease_seconds: stored.lease_seconds });
  const v = renewalOf(reply);
  if ("taken" in v) {
    // Not settled on a PR unread: a PR merged just before its ticket closed is done, not taken. Read again next tick,
    // nothing written to the ticket meanwhile (`hold`).
    if (!pr.ok) {
      did.push(`${v.taken}: left until its PR can be read`);
      return "hold";
    }
    if (v.closed) {
      const again = await gh.pr(n, r.branch);
      if (!again.ok) {
        did.push(`${v.taken}, and its PR couldn't be read again (${again.detail}): left until it can be`);
        return "hold";
      }
      if (again.state !== "open") return closedPr(again.state, again.head);
    }
    // The token deleted only once the record says the claim is gone, in the settle's own write (review passes 3, 4).
    if (taken(v.taken, v.gone === true, v.gone ? "gone" : undefined) === "hold") {
      loseClaim(v.taken, v.closed === true);
      return "hold";
    }
    if (v.gone) deleteToken(tokens, r.claimId);
    return;
  }
  if ("retry" in v) {
    did.push(`renewal owed: ${v.retry}`);
    // Past the lease's end, the claim may be someone else's: nothing written to its ticket until a renewal says (review
    // pass 3).
    return holdIfLapsed();
  }
  // A renewal that revived a lapsed claim says so; one past the lease's end that doesn't may follow a reviving renewal
  // whose answer was lost, which alone named the claims made meanwhile: they are listed (CLAUDE.md step 4).
  if (mayHaveLapsed && reply.kind === "renewed" && reply.revived === null) {
    const listed = await listClaims(d.fetch, b.base, d.brainKey, r.ticket);
    if (!listed.ok) {
      // Its CI and its lease's end wait too, and nothing is written to its ticket, until a listing lands (review pass 3).
      did.push(`its claim may have lapsed, and the ticket's claims couldn't be listed (${listed.detail}): listed again next tick, nothing written meanwhile`);
      return "hold";
    }
    // With no bound that can be read, the runner's own claim's making is the bound, from the same listing; without
    // that either, every other claim counts (review passes 3, 4; claims.ts `othersSinceLapse`, as a round reads them).
    const others = othersSinceLapse(listed.claims, r.claimId, bound);
    if (others.length > 0) {
      if (!pr.ok) {
        did.push(`${LAPSED_OTHERS}: left until its PR can be read`);
        return "hold";
      }
      if (taken(LAPSED_OTHERS) === "hold") {
        loseClaim(LAPSED_OTHERS, false);
        return "hold";
      }
      return;
    }
  }
  const leaseEnd = reply.kind === "renewed" && Number.isFinite(Date.parse(reply.claim.expiresAt)) ? reply.claim.expiresAt : null;
  if (leaseEnd !== null) updateRecord(dir, (rec) => { rec.leaseEnd = leaseEnd; });
  did.push(pr.ok ? `PR #${n} is open: renewed its claim` : "renewed its claim");
  if (!pr.ok) return;

  // CI on the head the runner last pushed (record.ts `lastPushedHead`: a round's, once its push landed), said once for
  // each such head (SMD-5327 PR 2a). A head someone else pushed since is theirs to watch; while a round's push is
  // unsettled, the head isn't known, and CI waits.
  const last = lastPushedHead(r);
  if (last === null) {
    if (readRounds(r).unsettled !== null) did.push("whether a rework round's push landed isn't settled, so CI waits");
    return;
  }
  if (r.ci?.head === last) return;
  if (pr.head !== last) {
    did.push(`PR #${n}'s head is no longer the one the runner pushed, so its CI isn't said`);
    return;
  }
  const ci = await gh.ci(last);
  if (!ci.ok) {
    did.push(`CI couldn't be read (${ci.detail}): read again next tick`);
    return;
  }
  if (!ci.finished) {
    did.push(ci.runs === 0 ? "CI hasn't started on its head" : "CI is still running on its head");
    return;
  }
  const head = last;
  updateRecord(dir, (rec) => {
    // The first run's CI word is kept when a round's is said over it: the pilot's first go reads it (review pass 3).
    if (typeof rec.ci?.head === "string" && rec.ci.head === rec.head && head !== rec.head && rec.firstCi === undefined) rec.firstCi = rec.ci;
    rec.ci = { head, failed: ci.failed };
    // One CI comment owed at a time: one still owed for an earlier head says this head's, as it reads `ci` when sent.
    if (!rec.owed.some((o) => o.kind === "comment" && o.about === "ci")) rec.owed.push(owedStep("comment", `comment CI's result on ${r.ticket}`, { about: "ci" }));
    // A failure labels the ticket for a person, once (a label already owed does it). A pass on a later head drops the
    // label still owed for an earlier head's failure, never another reason's (review pass 1).
    const ciLabel = (o: OwedStep): boolean => o.kind === "label" && o.about === "ci";
    if (ci.failed.length && !rec.owed.some((o) => o.kind === "label")) rec.owed.push(owedStep("label", `label ${r.ticket} for a person: CI failed`, { about: "ci" }));
    if (!ci.failed.length && rec.owed.some(ciLabel)) {
      rec.owed = rec.owed.filter((o) => !ciLabel(o));
      rec.notes.push(`step 0: CI passed on ${head.slice(0, 12)}, so the label still owed for an earlier head's CI failure was dropped`);
    }
  });
  did.push(ci.failed.length ? `CI failed on its head (${ci.failed.length} not passed)` : "CI passed on its head");
}

/**
 * The claim tokens no run record names: a runner that stopped between its claim and its record, or after a claim on a
 * closed ticket whose release didn't land. Each claim is released first; only once the release is the runner's own, or
 * the brain has no such claim, does its ticket, moved to In Progress at the claim and never worked, go back to Backlog if it is still In Progress, its
 * label kept, with a comment only if that move lands. The token is kept until that move is settled, so a release or a
 * move that fails is tried again next tick.
 */
async function orphans(d: ReconcileDeps, dir: string, named: Set<string>, brain: Brain): Promise<RunReport[]> {
  const reports: RunReport[] = [];
  for (const t of listTokens(dir).tokens) {
    if (named.has(t.id)) continue;
    const did: string[] = [];
    try {
      // A claim the brain had already ended (taken over, or its ticket closed) never has its ticket touched. One whose
      // move a Linear outage left owed is released again next tick, and answers as the runner's own, by its reason.
      const got = await release(d, t.id, t.ticket, cut(`agent-runner: a claim on ${t.ticket} that no run record names (the runner stopped before its run began); released by a later tick`), brain, did);
      if (got === "ended") deleteToken(dir, t.id);
      // A claim the brain has no more is let go as a released one is: its ticket moved back too (review pass 3).
      if (got === "released" || got === "gone") {
        const w = await handBackWrite(d, t.ticket, true, false, did);
        if (w.came === null) {
          reports.push({ run: `claim ${t.id}`, ticket: t.ticket, kind: "orphan", did: [...did, "its token kept: the move is tried again next tick"], owed: 1 });
          continue;
        }
        deleteToken(dir, t.id);
        if (w.came === true && !w.already) {
          const cm = await comment(d.gql, t.ticket, `**Agent runner — a claim without a run.**\n\nThe runner claimed ${t.ticket} and stopped before its run began (a crash, a sleep or a reboot). A later tick ${got === "gone" ? "found the claim gone from the brain" : "released the claim"} and moved the ticket back to Backlog, its label kept so a later run can take it.`);
          did.push(cm.ok ? "commented" : `comment not sent: ${cm.detail}`);
        }
      }
    } catch (e) {
      did.push(`stopped on an error: ${errLine(e, 200)}`);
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

/** How many of the records the run's machine read otherwise a tick's log names one by one: the rest are counted. */
export const MACHINE_LINES = 10;

/**
 * Each record the run's machine read otherwise, as a line: its run, its ticket, and the difference. The run's name
 * and the ticket are a record's own words, so each is cut, and words of a record never push the line's own off its
 * end (review pass 1). Each is masked first, by `mask`, the tick's own: cut first, a key in a name could lose its end
 * to the cut and so be no key to the mask, its first characters printed (review pass 3).
 */
export function differLines(res: ReconcileResult, mask: (text: string) => string = (text) => text): string[] {
  return (res.machine?.differ ?? []).map((x) => `${mask(x.run).slice(0, 80)} (${mask(x.ticket).slice(0, 40)}): ${x.said}`);
}

/** How the count line of `machineLines` begins: the words to search a log for to see that a tick folded its records. */
export const FOLD_READ = "the fold beside it read";

/**
 * The tick log's lines for what the run's machine made of the records beside step 0 (SMD-5374 PR 2). None when the
 * reconcile was given no fold. Else the count first, at every tick: how many records were folded, and that each read
 * as step 0 reads it, or how many did not. It begins `FOLD_READ` and holds no other line's words, so a log shows
 * that its ticks folded (review pass 1: with no such line, a tick that agreed and a tick with no machine printed the
 * same). Then one line for each record read otherwise, the first `MACHINE_LINES` of them, and how many more there
 * are (`differLines`, with the tick's `mask`). Each of those holds the words "the run's machine", so one search of
 * a week's log finds them all. A finished record is read at every tick, so its line is said at every tick.
 */
export function machineLines(res: ReconcileResult, mask: (text: string) => string = (text) => text): string[] {
  if (!res.machine) return [];
  const { folded } = res.machine;
  const differ = differLines(res, mask);
  const more = differ.length - MACHINE_LINES;
  const count = differ.length === 0 ? `${FOLD_READ} ${folded} record(s)${folded > 0 ? ", each as step 0 does" : ""}` : `${FOLD_READ} ${folded} record(s), ${differ.length} of them otherwise than step 0 does`;
  return [count, ...differ.slice(0, MACHINE_LINES), ...(more > 0 ? [`the run's machine reads ${more} more record(s) otherwise than step 0 does: live-run.ts --states lists every one`] : [])];
}
