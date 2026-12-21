#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * tick.ts — the schedule's tick (SMD-4087 cut 3c-2b; docs, "A run, step by step"): what launchd starts (cut 3c-3), one
 * tick end to end, over live-run.ts's shared pieces (cut 3c-2a) and gates.ts (cut 3c-1).
 *
 *   0. The tick lock (one tick at a time), `caffeinate` held to the end, and the bare repository's lock, held through
 *      the run: a run started by hand holds it too, so the gates are read under it. The board, the brain, step 0 once.
 *   1. The gates: the kill switch, the hours, the day's runs and spend (local reads, made before step 0 so the tick
 *      knows whether its reads count) and `caffeinate`, then GitHub answering. A refusal ends the tick quietly, said
 *      in one line.
 *   2. The selection (dry-run.ts's rule): the ticket taken, and after it each that passes every check but comes later.
 *   3. The run on the first candidate. Another key's claim in the way, a closed ticket's or a refusal about the ticket
 *      alone sends the tick to the next candidate; a refusal every run would meet ends it, and a claim of the runner's
 *      own key stops it for a person. One run a tick.
 *
 * Outages: with the gates open, GitHub or Linear not answering at a read the tick makes for itself (the board, GitHub's
 * page, a read before the claim, a ticket read again) is an outage, counted, three in a row turning the kill switch on
 * (gates.ts), and so is a run that ended because the install of the base's packages failed (SMD-4973, live.ts
 * `installFailed`); the selection's own reads, made just after both answered, are not counted. Every tick past the tick
 * lock that doesn't end in one breaks the row: the count is cleared when it ends. A rate limit, an answer that refuses
 * (GitHub's or Linear's), or a failure that isn't the service's (thrown once Linear had answered) is no outage.
 *
 * Every line it says starts with the time and `tick:`, for launchd's log; the pieces say their own (`step 0:`,
 * `live-run:`). Exit 0 for every ending the design makes quiet (the lock held, the brain not ready, a gate refused, an
 * outage, nothing to take, a run that ran), 1 for a failure a person should look at, 2 for a refused start or a run
 * refused on its own checks.
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/tick.ts --claude <path> --sha256 <hex> --version <x.y.z> [--publish]
 *   bun scripts/agent-runner/tick.ts --self-check     # the tick on stubs, offline
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_DIR, START_FLAGS, dryRun, spawner, startFlagsProblem, type Deps, type DryRun, type SpawnImpl } from "./dry-run.ts";
import { SAFE_REQUEST, TIME_LIMITS, readBoard, type Config, type Fetch, type Runner } from "./facts.ts";
import { isRateLimited, type Gql } from "../../db/linear-api.ts";
import { takenFirst } from "./select.ts";
import { mirrorLabels } from "./mirror.ts";
import { linearDown, linearRefused } from "./board.ts";
import { STATE_DIR, ensureBareRepo, execEnv, exitOf, gitRunner, loadRunner, lockBareRepo, parseArgs, runTaken, stepZero, takeTicket, type Board, type Io } from "./live-run.ts";
import { checkGates, clearOutages, holdAwake, limitsWarnings, lockTick, noteOutage, writeKillSwitch, type AwakeSpawn } from "./gates.ts";

/** What the tick takes from its process beyond live-run's `Io`: the clock, its pid, caffeinate's spawn, and `runTaken` (stood in for by the self-check, which never reaches a session). */
export type TickIo = Io & {
  now?: () => Date;
  pid?: number;
  awakeSpawn?: AwakeSpawn;
  caffeinateExists?: (path: string) => boolean;
  runTaken?: typeof runTaken;
};

const TICK_OPTIONS: Record<string, "value" | "flag"> = { "--claude": "value", "--sha256": "value", "--version": "value", "--publish": "flag", "--self-check": "flag", "--help": "flag" };
const USAGE = "bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/tick.ts --claude <path> --sha256 <hex> --version <x.y.z> [--publish]";

/** The tick's clock: the self-check's when it gives one. */
const clockOf = (io: TickIo): Date => (io.now ? io.now() : new Date());
/** One of the tick's lines, for launchd's log: the time, then `tick:`. */
const lineOf = (io: TickIo, m: string): string => `${clockOf(io).toISOString()} tick: ${m}`;

/**
 * The selection's deps (dry-run.ts `dryRun`) as the tick gives them: its readers and keys, and the runner's records, so
 * its own claims next door hold nothing (SMD-5415, near.ts), and the labelled tickets, which the mirror takes the label
 * off when no approval counts (SMD-5000 PR 2b, mirror.ts).
 */
export function selectionDeps(a: { gql: Deps["gql"]; run: Runner; fetch: Fetch; brainKey: string | null; githubToken: string | null; state: string; runnerDir: string }): Deps {
  return { gql: a.gql, run: a.run, fetch: a.fetch, keys: { brain: a.brainKey, github: a.githubToken }, own: { state: a.state, runnerDir: a.runnerDir }, listLabelled: true };
}

/**
 * The tick's candidates, in order: the ticket the selection takes, then each skipped for that alone (select.ts
 * `takenFirst`): every other check passed. None when nothing is taken.
 */
export function candidatesOf(picked: Pick<DryRun, "taken" | "verdicts">): string[] {
  if (picked.taken === null) return [];
  const queued = takenFirst(picked.taken);
  return picked.verdicts.filter((v) => v.take || (v.reasons.length === 1 && v.reasons[0] === queued)).map((v) => v.identifier);
}

/** How the tick ended for the outage count: whether it counted an outage, and the state directory the count is kept in (set once the tick lock is held). */
type Row = { counted: boolean; state: string | null };

/** One tick, from its arguments to an exit code. Every lock and process it took is let go, and every directory it made removed, when it returns. */
export async function tick(io: TickIo): Promise<number> {
  const made: string[] = [];
  const releases: (() => void)[] = [];
  const row: Row = { counted: false, state: null };
  try {
    return await tickIn(io, made, releases, row);
  } finally {
    // The row of outages breaks at every tick past the tick lock that didn't end in one (review passes 2, 3).
    if (row.state !== null && !row.counted) {
      const problem = clearOutages(row.state);
      if (problem) io.out(lineOf(io, problem));
    }
    for (const release of releases.reverse()) {
      try {
        release();
      } catch {
        // Let go of the rest all the same.
      }
    }
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  }
}

/** tick's body; `made` collects the directories it makes, `releases` what it holds, and `row` how it ended for the outage count, for tick to undo and settle. */
async function tickIn(io: TickIo, made: string[], releases: (() => void)[], row: Row): Promise<number> {
  const at = (): Date => clockOf(io);
  const say = (m: string): void => io.out(lineOf(io, m));
  const refuse = (m: string): number => { io.err(lineOf(io, m)); return 2; };
  const fail = (m: string): number => { io.err(lineOf(io, m)); return 1; };
  const opts = parseArgs(io.argv, TICK_OPTIONS);
  if ("error" in opts) return refuse(String(opts.error));
  if (opts["--self-check"]) return (await import("./tick-check.ts")).selfCheck();
  if (opts["--help"]) { io.out(USAGE); return 0; }
  const flags = startFlagsProblem(io.execArgv);
  if (flags) return refuse(`${flags}. If the launchd job started it, this reads the job and says how to write it again: bun ${START_FLAGS.join(" ")} ${join(import.meta.dir, "setup.ts")} verify`);
  const claudeOpt = opts["--claude"], sha256 = opts["--sha256"], version = opts["--version"];
  if (typeof claudeOpt !== "string" || typeof sha256 !== "string" || typeof version !== "string") return refuse("a tick needs --claude <path> --sha256 <hex> --version <x.y.z> (the pinned Claude Code)");
  if (!/^[0-9a-f]{64}$/.test(sha256)) return refuse("--sha256 must be 64 hex characters");
  const publishing = opts["--publish"] === true;

  // The read token raises GitHub's limit for every read a tick makes, published or not (review pass 2); without a
  // publish, one that can't be read is said and the tick goes on without it (review pass 3).
  const load = loadRunner(io, publishing, publishing ? true : "lenient");
  if (!load.ok) return refuse(load.problem);
  const loaded = load.loaded;
  const { cfg, gql, mask, setup, safeFetch, brainKey, githubToken } = loaded;
  const state = io.stateDir ?? STATE_DIR;
  const bareRepo = join(state, "repo.git");
  const pid = io.pid ?? process.pid;
  let claudePath: string;
  try { claudePath = realpathSync(claudeOpt); } catch { return refuse(`--claude ${claudeOpt} doesn't resolve to a file`); }

  // Step 0: the tick lock, caffeinate, the bare repository's lock, the brain, the reconcile. A lock another process
  // holds ends the tick quietly; one that can't be taken at all (a broken lock file) is a person's (review pass 1).
  const tickLock = lockTick(state, at(), pid);
  if (!tickLock.ok) {
    if (!tickLock.held) return fail(tickLock.problem);
    say(tickLock.problem);
    return 0;
  }
  releases.push(tickLock.release);
  row.state = state;
  say(`started (pid ${pid}${publishing ? ", publishing" : ""})`);
  if (loaded.githubTokenProblem) say(`the read token can't be read, so GitHub is read without it: ${mask(loaded.githubTokenProblem)}`);
  // A limit ten times its default or more is used, and said in launchd's log at every tick: the tick spends unattended,
  // and verify and --plan warn only whoever runs them (review pass 2).
  for (const w of limitsWarnings(cfg.limits)) say(`high limit: ${w}`);
  // A tick that can't hold the Mac awake still reconciles; it starts no run (step 1, below).
  const awake = holdAwake(pid, io.awakeSpawn, io.caffeinateExists);
  if (awake.ok) releases.push(awake.release);
  const bareLock = lockBareRepo(bareRepo);
  if (!bareLock.ok) {
    if (!bareLock.held) return fail(mask(bareLock.problem));
    say(`${bareLock.problem}: this tick ends`);
    return 0;
  }
  releases.push(bareLock.release);
  // A bare repository that can't be readied still lets step 0 renew and release; the tick ends after it (review pass 1).
  const bare = ensureBareRepo(io.git, bareRepo, cfg.mainCheckout, true);
  if (bare.ok && bare.swept) say(`${bare.swept} stray ref(s) deleted from ${bareRepo}, and the objects only they reached pruned (SMD-4574)`);
  // One empty HOME for git, under the OS's temp directory: the selection's reads, and with a publish its reads before
  // the claim and its push, made before step 0, which is handed the publish's wiring.
  const home = mkdtempSync(join(tmpdir(), "agent-runner-git-"));
  made.push(home);
  const gitRun = spawner(home, io.spawnImpl);

  // Step 1's gates are local reads: read now, so the tick knows whether its reads count toward an outage. A tick the
  // gates refuse, or one that can't hold the Mac awake, reconciles all the same and counts no outage: it breaks the row
  // (review passes 2, 3).
  // The limits are the config's, read at this tick (SMD-4963): a change to config.json holds from the next tick on.
  const limits = cfg.limits;
  const gates = checkGates({ runnerDir: io.runnerDir, state, now: at(), limits });
  const counting = gates.open && awake.ok;
  // An outage (GitHub or Linear not answering, the gates open): counted, three in a row turning the kill switch on.
  const outage = (why: string): number => {
    row.counted = true;
    const noted = noteOutage(state, io.runnerDir, why, at());
    say(`an outage, ${noted.count} in a row: ${why}${noted.tripped ? ". The kill switch is now on" : ""}`);
    for (const p of noted.problems) say(p);
    return 0;
  };
  // A read of GitHub or Linear that failed: a rate limit, or the service answering though not as asked, is a person's
  // (exit 1, said; review passes 2 to 4); not answering is an outage when the gates are open, else only said, exit 0.
  const unanswered = (why: string, answered: boolean): number => (answered ? fail(why) : counting ? outage(why) : (say(why), 0));

  // Linear's board, for the labels step 0 writes. Unread, step 0 can't run (review pass 2: a lasting Linear failure is
  // counted here, the gates open).
  const firstBoard = await readTheBoard(gql, cfg, mask);
  if ("why" in firstBoard) return unanswered(`${firstBoard.why}: step 0 can't run, so this tick ends`, firstBoard.answered);
  const env = await execEnv({ io, state, bareRepo, base: bare.ok ? bare.base : "", loaded, board: firstBoard.board, claudePath, sha256, version, gitHome: setup?.ok ? home : null, gitRun: setup?.ok ? gitRun : null });
  const zero = await stepZero(env);
  if (!zero.ok) { say(zero.message); return 0; }
  if (!bare.ok) return fail(`step 0 ran, but no run starts: ${mask(bare.problem)}`);

  // Step 1: the gates (read above), then GitHub answering; Linear answered the board read.
  if (!gates.open) { say(`no run: ${gates.gate}: ${gates.why}`); return 0; }
  if (!awake.ok) { say(`no run: ${awake.problem}`); return 0; }
  const github = await githubAnswers(safeFetch, cfg, githubToken);
  // Down (no answer, a 408, a 5xx) is GitHub not answering; a rate limit, or another refusal (a bad token, no such
  // repository), is GitHub answering, a person's (review pass 3).
  if (!github.ok) return unanswered(mask(github.why), github.kind !== "down");

  // Step 2: the selection. GitHub and Linear have just answered, so a read that fails now is something else (the brain,
  // the main checkout's git): a person's to look at, never counted as an outage (review pass 1).
  let picked: DryRun;
  try {
    picked = await dryRun(cfg, selectionDeps({ gql, run: gitRun, fetch: safeFetch, brainKey, githubToken, state, runnerDir: io.runnerDir }));
  } catch (e) {
    return fail(`the selection failed, GitHub and Linear having answered: ${mask((e as Error).message)}`);
  }
  if (picked.approvalsNote) { say(`no run: approvals can't be read: ${mask(picked.approvalsNote)}`); return 0; }
  // The approvals mirrored onto agent-ready (SMD-5000 PR 2b), before any run: each line said, a failure left for the next
  // tick, never this tick's end.
  if (picked.labelledNote) say(`mirror: ${mask(picked.labelledNote)}, so no label is taken off this tick`);
  for (const line of await mirrorLabels(picked, { gql, fetch: safeFetch, brainKey, cfg })) say(mask(line));
  if (picked.claimsNote) { say(`no run: claims can't be read: ${mask(picked.claimsNote)}`); return 0; }
  const candidates = candidatesOf(picked);
  if (candidates.length === 0) { say(`no run: no ticket to take (${picked.tickets} open ticket(s) with an open approval)`); return 0; }
  say(`candidates: ${candidates.join(", ")}`);
  // A check that couldn't run holds nothing, so the log is where an unattended run says so (SMD-5137 review pass 1).
  for (const v of picked.verdicts) if (candidates.includes(v.identifier)) for (const note of v.notes ?? []) say(`note on ${v.identifier}, ${mask(note)}`);

  // Step 3: the run, on the first candidate that goes on. The tickets are taken from the selection's own board read,
  // after step 0, so the verdicts and the take agree.
  const run = env.gitRun;
  const runEnv = { ...env, board: picked.board };
  for (const id of candidates) {
    let took: Awaited<ReturnType<typeof takeTicket>>;
    try {
      took = await takeTicket({ loaded, board: picked.board, approvals: picked.approvals, makeGitRun: run ? () => run : null }, id, "execute");
    } catch (e) {
      return unanswered(`taking ${id} failed (${linearWords(e)}): ${mask((e as Error).message)}`, !linearDown(e));
    }
    if (!took.ok) {
      // A read before the claim that failed: GitHub or Linear not answering is counted (review pass 1); Linear's rate
      // limit or refusal is a person's (review passes 3, 4).
      if (took.code === 1) return unanswered(`${id}: ${took.message}`, took.limited === true || took.answered === true);
      // One every run would meet (the team's Linear rules, a branch in the way of every run branch, no git) ends the
      // tick for a person; one about this ticket sends it on (review pass 2).
      if (took.scope === "run") return fail(`${id}: ${took.message}: no run this tick, and none will until that is put right`);
      say(`${id}: ${took.message}`);
      continue;
    }
    // The gates again, just before the claim: the kill switch written, or the hours passed, during the reads (review
    // pass 2).
    const again = checkGates({ runnerDir: io.runnerDir, state, now: at(), limits });
    if (!again.open) { say(`no run: ${again.gate}: ${again.why}`); return 0; }
    let ran: Awaited<ReturnType<typeof runTaken>>;
    try {
      ran = await (io.runTaken ?? runTaken)(runEnv, took.taken, zero.zero);
    } catch (e) {
      return fail(`${id}: the run threw: ${mask((e as Error).message)}`);
    }
    if (ran.kind === "refused") {
      if (ran.code === 1) return unanswered(`${id}: ${ran.message}`, ran.limited === true || ran.answered === true);
      // A refusal about this ticket alone sends the tick on; one about the run (the key, the stamp, a claim token that
      // can't be read) ends it, since every candidate would meet it (review passes 1, 2).
      if (ran.scope === "ticket") { say(`${id}: ${ran.message}: on to the next candidate`); continue; }
      say(`${id}: ${ran.message}: no run this tick`);
      return ran.code;
    }
    const result = ran.result;
    if (result.stage === "claim" && result.claimBlock === "other-key") { say(`${id}: another key's claim is in the way (${mask(result.detail)}): on to the next candidate`); continue; }
    if (result.stage === "claim" && result.claimBlock === "own-key") {
      // An orphan of the runner's own key: stop, and hand both to a person (docs, step 3). The kill switch makes it a
      // mark a person must clear, not a line in a log no one reads (review pass 1).
      const why = `a claim of the runner's own key on ${id} is in the way (${mask(result.detail)}), an orphan of an earlier run step 0 missed: release it, or settle its run, then remove this file`;
      const sw = writeKillSwitch(io.runnerDir, why, at());
      const said = "written" in sw ? (sw.written ? ". The kill switch is now on" : ". The kill switch was already on") + (sw.problem ? `, though its reason couldn't be written: ${sw.problem}` : "") : `; and the kill switch couldn't be written: ${sw.problem}`;
      return fail(`${id}: ${why}${said}`);
    }
    // Claimed and released at once because the brain records the ticket closed: back to the selection's next (docs, step 3).
    // A release left owed leaves the runner's own claim live on the ticket, which the read after a next candidate's claim
    // would find next door and release that one for (SMD-5137 PR 3b review pass 2): the tick ends, and step 0 settles it.
    if (result.stage === "closed") {
      if (result.released !== "released") { say(`${id}: closed on the brain (${mask(result.detail)}), its release owed (${mask(result.owed.join("; "))}): this tick ends`); return 0; }
      say(`${id}: closed on the brain (${mask(result.detail)}): on to the next candidate`);
      continue;
    }
    // A claim next door since the selection (SMD-5137 PR 3b): claimed and released without running, nothing moved. A
    // release left owed ends the tick, as for a closed ticket above (review pass 1).
    if (result.stage === "neighbour") {
      if (result.released !== "released") { say(`${id}: ${mask(result.detail)}: its release is owed (${mask(result.owed.join("; "))}): this tick ends`); return 0; }
      say(`${id}: ${mask(result.detail)}: released, on to the next candidate`);
      continue;
    }
    // The brain went down between step 0 and the claim: as a brain not ready at step 0, the tick ends quietly.
    if (result.stage === "brain") { say(`${id}: ${mask(result.detail)}: this tick ends`); return 0; }
    say(`${id}: ${result.stage}`);
    // A run whose install of the base's packages failed (SMD-4973) counts as an outage: one that recurs keeps the
    // ticket's label, so it would be taken, claimed, commented on and released again at every tick; three in a row turn
    // the kill switch on, with each one's reason, and any other tick breaks the row.
    if (result.installFailed !== undefined && counting) return outage(`${id}: ${result.installFailed}`);
    return exitOf(result.stage);
  }
  say("no run: every candidate was refused before its claim, held by another key's claim, closed, or released for its neighbours");
  return 0;
}

/**
 * How a failed Linear read is said: rate-limited, not answering (board.ts `linearDown`, the one outage), refused
 * (answered, though not as asked), or a failure that isn't Linear's (thrown once Linear had answered: review pass 5).
 */
const linearWords = (e: unknown): string => (isRateLimited(e) ? "Linear's rate limit is spent" : linearDown(e) ? "Linear didn't answer" : linearRefused(e) ? "Linear refused it" : "not Linear's failure");

/** Linear's board, or why it couldn't be read (masked) and whether it failed other than by Linear not answering (no outage). */
async function readTheBoard(gql: Gql, cfg: Config, mask: (t: string) => string): Promise<{ board: Board } | { why: string; answered: boolean }> {
  try {
    return { board: await readBoard(gql, cfg) };
  } catch (e) {
    return { why: `the board read failed (${linearWords(e)}): ${mask((e as Error).message)}`, answered: !linearDown(e) };
  }
}

/**
 * Whether GitHub answers: this repo's own page, read as the selection reads GitHub (no redirect followed, the read
 * token when there is one). Step 1's check (docs, "A run, step by step"). Not answering (`down`: no answer, a 408 or a
 * 5xx) is an outage; a rate limit (`limited`: a 429, or a 403 with none remaining or a `retry-after`) and any other
 * refusal (`refused`: a bad token, no such repository) are GitHub answering, a person's (review passes 2, 3).
 */
export async function githubAnswers(fetchImpl: Fetch, cfg: Config, token: string | null): Promise<{ ok: true } | { ok: false; why: string; kind: "down" | "limited" | "refused" }> {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}`, {
      ...SAFE_REQUEST,
      headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-runner-tick", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(TIME_LIMITS.request),
    });
    if (res.ok) return { ok: true };
    if (res.status === 408 || res.status >= 500) return { ok: false, why: `GitHub answered ${res.status} for ${cfg.repo}`, kind: "down" };
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")));
    if (limited) return { ok: false, why: `GitHub answered ${res.status} for ${cfg.repo}: its rate limit is spent${token ? "" : " (a read token in the runner's github.token raises it)"}`, kind: "limited" };
    return { ok: false, why: `GitHub refused ${cfg.repo} (${res.status}): ${res.status === 401 ? "the read token in the runner's github.token is refused" : "check the config's repo and the read token"}`, kind: "refused" };
  } catch (e) {
    return { ok: false, why: `GitHub didn't answer: ${(e as Error).message}`, kind: "down" };
  }
}

if (import.meta.main) {
  const { stdout, stderr } = process;
  process.exit(await tick({
    argv: process.argv.slice(2),
    env: process.env,
    runnerDir: RUNNER_DIR,
    execArgv: process.execArgv,
    cwd: process.cwd(),
    fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
    git: gitRunner(homedir()),
    spawnImpl: Bun.spawn as unknown as SpawnImpl,
    out: (s) => stdout.write(`${s}\n`),
    err: (s) => stderr.write(`${s}\n`),
  }));
}
