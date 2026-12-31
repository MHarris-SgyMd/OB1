#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * live-run.ts — the real-deps executor (SMD-4087 cut 2c-3): the thing that actually runs `liveRun` (live.ts) on one
 * ticket, with the real clients the earlier cuts built against stubs. It is the capstone of cut 2c — selection and the
 * claim (cut 1 / 2c-1), the Linear moves (2c-2), the local run (2b) and the live wiring (2c-3) brought together behind
 * the runner's own keys, the pinned Claude Code and a real model.
 *
 * Two modes, so the money path is never the default:
 *   --plan     load the config and keys, take the ticket (its full fields fetched from Linear and checked), fetch main
 *              into the runner's bare repository, and print what a run WOULD do. No session, no claim, no Linear write, no
 *              spend. That fetch, under the lock, is its one write there: it makes no bare repository and sweeps none, and
 *              stops when one is missing or a sweep is due (--execute and `setup.ts checkout` make and sweep it).
 *   --execute  the real run. Step 0 first (cut 3b-3d): under the lock, once the brain answers as stable's, the runner's
 *              own open runs reconciled (reconcile.ts), and a ticket an earlier run still holds after it refused. Then
 *              `liveRun` claims on stable over REST, moves the ticket to In Progress, runs the worker and review sessions
 *              on the pinned Claude Code, gates the result, releases the claim and hands the ticket back.
 *              It spends (up to the run's two ceilings, $13 by default) and writes to stable and Linear. It pushes
 *              nothing and opens no PR without --publish.
 *   --publish  with --execute (cut 3b-2b-2): a run that passes the gate is published (live.ts, publish.ts): the reads
 *              before a publish, the confirming renewal, the push of the gated commit as the GitHub App and its draft
 *              PR, the claim then held at a week's lease. It needs the App named whole in the config, its bot user's id
 *              among it, and its key, one that signs as GitHub takes it (`publishSetup`). Before the claim it refuses
 *              a ticket whose run branch is already on GitHub, or meets a branch there in its way, and a team whose
 *              Linear git automation moves a ticket off In Progress when its PR opens, or has a rule for `main` it
 *              can't read. With --plan, it says what those reads found, each refusal a NO line.
 *   --rework   with --plan or --execute, one of them named (SMD-5327 PR 2d): a rework round on the named ticket, run by
 *              hand (live-round.ts). It brings the App's wiring and the read token with it, so --publish beside it is
 *              refused. The named ticket is judged by the full rework rule alone, never ranked (rework-reads.ts
 *              `readReworkTake`), and is never taken by its approval: agent-rework is the maintainer's word. --plan
 *              --rework reads only, runs no step 0, and prints what the round would take. --execute --rework runs step
 *              0 under the lock, reads the round, and runs it: `run()` then `roundPush`, in one hold of the lock, the
 *              sessions' CLAUDE.md read from local main as a first run's, no gate asked; then it says what a person
 *              writes by hand until SMD-5328 does (the label, the comments, and the claim's renewal, stamp or
 *              release), and where to read what that needs: the round's run directory, and the claim's token file
 *              beside the runner's brain key, the one key the brain takes them under. A round that pushed has its PR
 *              comment written by the runner, masked and scanned as a PR body is, to round-comment.md in its run
 *              directory, to post and then hide on GitHub, so no round takes it as the maintainer's feedback (every
 *              other comment its to-do asks for on the PR is hidden too); its sessions' streams are never scanned,
 *              and never pasted. Its step 0 is a publishing tick's, the App's wiring loaded: it may retry another
 *              ticket's owed publish and open that ticket's draft PR, as the next tick would anyway, which a plain
 *              --execute without --publish doesn't do.
 *              Its exits: 0 once the round ran, whatever its end, or a plan was printed; 1 for a read that failed (the
 *              fetch of main into the bare repository among them), step 0 that couldn't start, or a throw, after
 *              which nothing more is written: step 0 settles a round that began at its next tick, one that threw
 *              before its record was made started none ("No round was started"), and where the run records can't
 *              be read to tell, it says a round may have started; 2 for a refusal. A throw once the round began or
 *              may have, and the lock found released before the push, each say to take agent-rework off before
 *              another round, which would take the same feedback, counted again.
 *
 * And a look that is no run (SMD-5374 PR 2):
 *   --states   every run record on disk, as step 0 reads it (reconcile.ts `classify`) and as the run's machine does
 *              (run-machine.ts), a record the two read differently marked NO and one that can't be read UNREAD. It
 *              takes no ticket and no other option, reads no key and no config, makes no request, takes no lock and
 *              writes nothing.
 *
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --ticket SMD-NNNN \
 *     --claude <path> --sha256 <hex> --version <x.y.z> [--plan | --execute] [--publish]
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --ticket SMD-NNNN \
 *     --claude <path> --sha256 <hex> --version <x.y.z> (--plan | --execute) --rework
 *   bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --states
 *   bun scripts/agent-runner/live-run.ts --self-check     # the executor's logic on fixtures and stubs, offline
 *
 * It reuses dry-run.ts's loaders (the config, the keys, the hermetic fetch, the Linear client) and facts.ts's hermetic
 * git, so the one thing new here is the glue: the ticket's full fields from Linear, the bare repository, and (in the
 * execute layer) the real RunDeps and LiveDeps, and with --publish the App's client (github.ts) and the reads before a
 * publish (precheck.ts). A run not asked to publish keeps its branch in the bare repository for the maintainer. Its
 * sessions commit as the App's bot user once the config names the App (`runBot`).
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { KEY_FILES, RUNNER_DIR, approvalLine, masker, noRedirect, parseConfig, privateDirProblem, readKey, readOwnedFile, riskyEnv, spawner, startFlagsProblem, streamEnded, type SpawnImpl } from "./dry-run.ts";
import { GIT_SAFE, TIME_LIMITS, gitEnv, readBoard, type Board, type Config, type Fetch, type Runner } from "./facts.ts";
import { isRateLimited, linearClient, strict, type Gql } from "../../db/linear-api.ts";
import { ticketProblem, type BriefTicket } from "./brief.ts";
import { SETTLED_STATE_TYPES, TICKET_ID, approvalVerdict, type ApprovalFacts, type Ticket, type TicketApproval } from "./select.ts";
import { readApprovalFacts } from "./approvals.ts";
import { branchFor, listRuns, readRecord, runDir, runsDir } from "./record.ts";
import { hoursText, isDefaultHours, isDefaultLimits, limitsText, limitsWarnings, usd } from "./gates.ts";
import { RUN_LIMITS, parseOptions, runLimitsOf } from "./limits.ts";
import { run, type RunDeps, type RunInput, type RunSession, type SessionRequest } from "./run.ts";
import { liveRun, type LiveDeps, type LivePublish, type LiveResult } from "./live.ts";
import { APP_KEY_FILE, GITHUB_MAIN_REF, PEM_SHAPE, appClient, canSign, botIdentity, botLogin, prReads, realGitSpawn, repoConfigProblems, type App } from "./github.ts";
import { REAL_PROCESSES, classify, isRunnerRecord, machineLines, reconcile, reconcileLines, type Kind, type ProcessDeps, type ReconcileDeps, type ReconcileResult } from "./reconcile.ts";
import { besideClassify, thrownWords, type Fold } from "./run-events.ts";
import { brainReady, claimsDir, listTokens, tokenState } from "./claims.ts";
import { IN_PROGRESS, linearDown, markedLinear, ticketNow } from "./board.ts";
import { prePublishCheck, readWorkFacts, type PrecheckDeps } from "./precheck.ts";
import { readReworkTake } from "./rework-reads.ts";
import { labelOffFirst, liveRound, roundClient, roundTakeOf, roundWiring, type AppGit, type LiveRoundResult, type RoundTake } from "./live-round.ts";
import { shownText } from "./guard.ts";
import { OBJECT_ID } from "./rebase.ts";
import { REAL_DEPS, claudeMdImport, markerAt, runSession, writeNoFollow, type Pinned } from "./session.ts";
import { profileHashes, settingsText, type SessionLimits, type SessionPaths } from "./profile.ts";
import { CLAUDE_DIR, hostNow, loadPackaged, packagesLine, runPackagesProblem, stampReport } from "./install.ts";
import { pruneUnreached, unreachedObjects } from "./prune.ts";
import { lockFile } from "./lock.ts";
import { CACHE_DIR, HOME_DIR, bunInstaller } from "./packages.ts";
import { LINUX_CACHE_DIR, PODMAN_PATHS, SUITES, findPodman, podmanProblem, podmanRunner, runSuites } from "./suites.ts";
import { PROBES, STAMP_FILE, developerGit, hostStamp, stampProblem } from "./probes.ts";
import type { Commitlint, GitRun, ScanSecrets } from "./gate.ts";
import { hostNameSpellings, hostPathList, realOrNull, type HostPath } from "./text.ts";

/** The commit identity a run's sessions use while the config names no GitHub App, or not its bot user's id: a placeholder, under which nothing could be published as the App's. */
export const PLACEHOLDER_BOT = { name: "Agent Runner", email: "agent-runner@runner.invalid" } as const;

/**
 * The commit identity a run's sessions use, and the gate requires of every commit: the App's bot user once the config
 * names the App (github.ts `botIdentity`), so the commits it pushes show as the App's own, else the placeholder.
 */
export function runBot(cfg: Config): { name: string; email: string; app: boolean } {
  if (cfg.githubAppSlug && cfg.githubAppBotUserId) return { ...botIdentity(cfg.githubAppSlug, cfg.githubAppBotUserId), app: true };
  return { ...PLACEHOLDER_BOT, app: false };
}

// ── What `--publish` needs, read before the claim (cut 3b-2b-2) ───────────────────────────────────────────────

/** The branch a published run's draft PR goes into, and the one Linear's git automation is read for. */
export const PUBLISH_BASE = "main";

/**
 * The claim's own facts in what `runTaken` hands `liveRun`: a day's lease, the label naming the runner, its user and the
 * branch, and the branch again as the claim's place (SMD-5193). Its own function so the self-check can test what a run claims with (review pass 7).
 */
export const claimFactsFor = (user: string, branch: string): { leaseSeconds: number; claimLabel: string; claimBranch: string } =>
  ({ leaseSeconds: 86400, claimLabel: `agent-runner@${user} ${branch}`, claimBranch: branch });

/**
 * A live run's outcome as `--execute` says it: a stage that ran nothing (not claimed, a closed ticket, a claim next
 * door) is "not run", never the gate's pass (SMD-5137 PR 3b review passes 2 and 3).
 */
export const outcomeWords = (r: Pick<LiveResult, "stage" | "outcome">): string => r.outcome ?? (r.stage === "claim" || r.stage === "closed" || r.stage === "neighbour" ? "not run" : "gate passed");

/**
 * `--execute`'s exit code by how far the live run got: 0 once it ran (handed back, closed, published, or its publish
 * owed for step 0 to retry, its claim held, cut 3b-3c), 1 when it stopped at the brain or the claim.
 */
export const exitOf = (stage: LiveResult["stage"]): number => stage === "ran" || stage === "closed" || stage === "neighbour" || stage === "published" || stage === "owed" ? 0 : 1;

/** The App as the publish uses it: its ids, this repo, its bot's login, and its key. */
export type PublishSetup = { app: App & { botLogin: string }; pem: string };

/**
 * What `--publish` takes from the config and the runner's directory: the App named whole, with its bot user's id
 * (`runBot`: a session that commits under the placeholder is never published as the App's), and the App's key as
 * `setup.ts install github-app` writes it. A problem names what is missing; the key's text is never in it.
 */
export function publishSetup(cfg: Config, runnerDir: string): { ok: true; setup: PublishSetup } | { ok: false; problem: string } {
  if (!cfg.githubAppId || !cfg.githubAppInstallationId || !cfg.githubAppSlug) return { ok: false, problem: "--publish needs the GitHub App, and the config names none (githubAppId, githubAppInstallationId, githubAppSlug: SMD-4089)" };
  if (!runBot(cfg).app) return { ok: false, problem: `--publish needs githubAppBotUserId in the config: without it the sessions commit as a placeholder, which is never published as ${botLogin(cfg.githubAppSlug)}'s (setup.ts check-github-app names the id)` };
  const keyPath = join(runnerDir, APP_KEY_FILE);
  let pem: string | null;
  try {
    pem = readOwnedFile(keyPath, true);
  } catch (e) {
    return { ok: false, problem: (e as Error).message };
  }
  if (pem === null) return { ok: false, problem: `--publish needs the App's key at ${keyPath} (setup.ts install github-app)` };
  const key = pem.trim();
  if (!PEM_SHAPE.test(key)) return { ok: false, problem: `${keyPath} isn't a PEM private key as install writes one: install it again (setup.ts install github-app)` };
  // A key that can't sign GitHub's way (RSA, 2048 bits or more) would be found only at the push, after the whole run:
  // `install github-app`'s own check, here, locally, sending nothing.
  if (!canSign(key)) return { ok: false, problem: `${keyPath} can't sign the App's token request as GitHub takes it (an RSA key of 2048 bits or more): install it again (setup.ts install github-app)` };
  return { ok: true, setup: { app: { appId: cfg.githubAppId, installationId: cfg.githubAppInstallationId, repo: cfg.repo, botLogin: botLogin(cfg.githubAppSlug) }, pem: key } };
}

/**
 * git's words, or the spawner's kill at its time limit (143), for GitHub not answering: no address, no connection, a
 * timeout, a connection cut short, a 408 or a 5xx. Any other failure (no credentials, a 401 or 403, no such
 * repository) is GitHub answering (SMD-4087 cut 3c-2b review pass 5).
 */
const GIT_NO_ANSWER = /Could not resolve (?:host|proxy)|Failed to connect|Couldn't connect|Connection (?:timed out|refused|reset)|Operation timed out|timed out after|The requested URL returned error: (?:408|5\d\d)|RPC failed|early EOF|unexpected disconnect|Empty reply from server|Recv failure|SSL_ERROR_SYSCALL|gnutls_handshake|TLS connect error/i;
export function gitDown(r: { code: number; stderr: string }): boolean {
  return r.code === 143 || GIT_NO_ANSWER.test(r.stderr);
}

/**
 * The branch on this repo on GitHub that a push of `branch` would meet, or null when there is none: `branch` itself,
 * or one git can't hold beside it (`agent` beside `agent/smd-9-x`, or `agent/smd-9-x/y`), listed with `ls-remote` run
 * from outside any repository, as facts.ts `readBranches` runs it. A run's branch is fixed by its ticket's id and title
 * (`branchFor`), so one already there (an earlier run's, left after its PR closed) can't be fast-forwarded, and one in
 * its way can't be pushed beside: either way the push would be refused only after the whole run. Throws when the read
 * fails, its `down` set when GitHub didn't answer (`gitDown`).
 */
export async function remoteBranch(run: Runner, repo: string, branch: string): Promise<{ name: string; sha: string } | null> {
  const r = await run(["git", ...GIT_SAFE, "ls-remote", "--heads", `https://github.com/${repo}.git`], { cwd: "/" });
  if (r.code !== 0) throw Object.assign(new Error(`git ls-remote exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`), { down: gitDown(r) });
  // Read line by line, not by facts.ts's parser, which refuses the whole listing for one line it can't read: one branch
  // with an odd name anywhere in the repository would then stop every publish. A line is `<id>\t<ref>`, cut at its
  // tab and only its line end trimmed, so a name that differs from the run's only in trailing white space isn't it.
  const heads = "refs/heads/";
  for (const line of r.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    const ref = tab < 0 ? "" : line.slice(tab + 1).replace(/\r$/, "");
    if (!ref.startsWith(heads)) continue;
    const name = ref.slice(heads.length);
    const sha = line.slice(0, tab);
    if (name === branch || name.startsWith(`${branch}/`) || branch.startsWith(`${name}/`)) return { name, sha: /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : "an unread commit" };
  }
  return null;
}

/**
 * The publish a run asked to publish is handed (live.ts `LivePublish`): the App's client, pushing from `bareRepo` with
 * git's HOME at `home` (an empty directory), and the reads before a publish (precheck.ts) over `reads`, the selection's
 * own readers.
 */
export function livePublishFor(setup: PublishSetup, reads: PrecheckDeps, bareRepo: string, home: string, scanSecrets: ScanSecrets): LivePublish {
  return {
    github: appClient({ app: setup.app, pem: setup.pem, fetch: reads.fetch, git: realGitSpawn, bareRepo, home }),
    precheck: (input) => prePublishCheck(input, reads),
    scanSecrets, botLogin: setup.app.botLogin, baseBranch: PUBLISH_BASE,
  };
}

/** What step 0 is handed for a publish (cut 3b-3d): the App, the publish's own wiring, the read token, and where the App's git runs. */
export type StepZeroPublish = { setup: PublishSetup; live: LivePublish; githubToken: string | null; bareRepo: string; home: string };

/**
 * What step 0's reconcile is handed by --execute (cut 3b-3d; docs, "Reconciling open runs"):
 *   - the run records under `state`, and the claim tokens under `runnerDir`;
 *   - the pinned Claude Code's paths, one of which a leftover session's command line starts with (stepZeroClaudes);
 *   - the run's own brain and Linear readers, the board's two labels, and the process table;
 *   - the run's machine's fold, when the tick could load it (SMD-5374 PR 2): step 0 reads each record by it too.
 * With a publish, also GitHub's reads of a published run (github.ts `prReads`, with the read token or none, never the
 * App's), the App's branch deletion (`appClient`, from the bare repository as the push is), and the publish's own
 * wiring, for an owed publish's retry. Without one, a run that published, or stopped during its publish, is held, its
 * claim renewed and nothing written to its ticket, until a tick that reads GitHub (reconcile.ts, review pass 1).
 */
export function stepZeroDeps(a: { state: string; runnerDir: string; claude: string | string[]; fetch: Fetch; brainKey: string; cfg: Config; gql: Gql; readyLabelId: string; handedBackLabelId: string; processes: ProcessDeps; publish?: StepZeroPublish; fold?: Fold }): ReconcileDeps {
  const deps: ReconcileDeps = {
    state: a.state, runnerDir: a.runnerDir, claude: a.claude, fetch: a.fetch, brainKey: a.brainKey, cfg: a.cfg, gql: a.gql,
    readyLabelId: a.readyLabelId, handedBackLabelId: a.handedBackLabelId, processes: a.processes,
    ...(a.fold ? { fold: a.fold } : {}),
  };
  if (!a.publish) return deps;
  const { setup, live, githubToken, bareRepo, home } = a.publish;
  const app = appClient({ app: setup.app, pem: setup.pem, fetch: a.fetch, git: realGitSpawn, bareRepo, home });
  const reads = prReads({ fetch: a.fetch, app: setup.app, token: githubToken });
  // The same reads serve the report kept beside a run whose PR a tick finds merged or closed (SMD-4091 PR 2).
  return { ...deps, github: { ...reads, deleteBranch: app.deleteBranch }, reportReads: reads, publish: live };
}

/**
 * The Claude Code paths step 0 finds a leftover session by (cut 3b-3d review pass 1): this run's, and every pinned copy
 * under the state directory (install.ts `copyClaude`'s `<state>/claude/<version>`), so a run that died under an earlier
 * pin has its sessions ended before it is handed back. A directory that can't be read adds none.
 */
export function stepZeroClaudes(state: string, claude: string): string[] {
  const dir = join(state, CLAUDE_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // no pinned copies there
  }
  const copies = names.map((n) => join(dir, n)).filter((p) => {
    try {
      return lstatSync(p).isFile();
    } catch {
      return false;
    }
  });
  return [claude, ...copies.filter((p) => p !== claude)];
}

/** What an earlier run still owes that holds its ticket (SMD-4087 cut 3b-3d review passes 3, 4): an owed comment or branch deletion holds nothing. */
const HOLDING_STEPS = new Set(["release", "move", "label", "publish"]);

/**
 * Why `id` is held after step 0, by what the runner keeps rather than by the ticket (cut 3b-3d review passes 1 to 4), or
 * null: a claim token file that can't be read (whose claim it keeps can't be told), or the claims directory itself; a
 * claim token on `id`; a record of `id` still keeping its claim's token file, or still owing a release, a move, a relabel
 * or a publish; or an earlier run of `id` step 0 reported published, publishing or released, left that tick. What is
 * left (any other unfinished run of `id` step 0 reported) is the ticket's own read again, in main.
 *
 * `own`, for a rework round (SMD-5327 PR 2d; `runRework`): the published run the round works (`own.run`) and its claim
 * (`own.claimId`), which a round renews and works under, so they hold nothing of their own: the token whose id is
 * `own.claimId`, that record's keeping of its claim's token, and step 0's `published` report of that run. That record
 * still holds where it owes a release, a move, a relabel or a publish, and step 0's `publishing` or `released` report of
 * it, and every other token, record and report, hold as for a first run. With no `own`, unchanged.
 */
export function heldAfterStepZero(state: string, runnerDir: string, id: string, zero: ReconcileResult, own?: { run: string; claimId: string }): string | null {
  const dir = claimsDir(runnerDir);
  const tokens = listTokens(dir);
  if (tokens.unreadable.length) return `a claim token file in ${dir} can't be read (${tokens.unreadable.map((u) => shownText(u, 80)).join(", ")}), so whose claim it keeps can't be told: no run goes on until it is removed (or the directory made readable)`;
  const held = tokens.tokens.filter((t) => t.ticket === id && !(own !== undefined && t.id === own.claimId));
  if (held.length) return `the runner still keeps a claim token on ${id} from an earlier run (${held.map((t) => `claim ${shownText(t.id, 40)}`).join(", ")}): this run doesn't go on it while that token is there. Step 0 releases or deletes it at a tick that can (one with --publish, for a run that published), or a person releases the claim and removes the token`;
  for (const run of listRuns(state).runs) {
    let r: ReturnType<typeof readRecord>;
    try {
      r = readRecord(runDir(state, run));
    } catch {
      continue; // a record step 0 can't read: its token is counted above
    }
    if (r.ticket !== id) continue;
    const keeps = r.claimId !== null && tokenState(dir, r.claimId) !== "none" && !(own !== undefined && run === own.run);
    const owes = [...new Set((Array.isArray(r.owed) ? r.owed : []).map((o) => o.kind).filter((k) => HOLDING_STEPS.has(k)))];
    if (keeps || owes.length) return `an earlier run of ${id} (${shownText(run, 60)}) still ${keeps ? "keeps its claim's token file" : `owes ${owes.join(", ")}`}: this run doesn't go on it until step 0 settles that`;
  }
  const fresh = zero.reports.filter((p) => p.ticket === id && (p.kind === "published" || p.kind === "publishing" || p.kind === "released") && !(own !== undefined && p.run === own.run && p.kind === "published"));
  if (fresh.length) return `step 0 reported an earlier run of ${id} that ${fresh.map((p) => `${p.kind === "released" ? "ended without the runner holding its claim's token" : p.kind} (${shownText(p.run, 60)})`).join("; ")}: this run doesn't go on it this tick`;
  return null;
}

/** The live run's deps from --execute: told that step 0 runs before every --execute's run (cut 3b-3d), so a publish a retry may mend is left owed for it (live.ts `stepZero`). */
export function liveDepsFor(d: Omit<LiveDeps, "stepZero">): LiveDeps {
  return { ...d, stepZero: true };
}

/**
 * The run records and claim tokens step 0 would reconcile, for --plan (cut 3b-3d): what can't be read first (a record,
 * by reconcile's own test of its shape, or a claim token file), then each open record (not finished, or still holding
 * its claim's token) by its run, its ticket and its kind (reconcile.ts `classify`), then each claim token no record
 * names. Read-only: the records and token files are read, each record's token path looked at, and nothing written.
 */
export function openRunLines(state: string, runnerDir: string): string[] {
  const listed = listRuns(state);
  const dir = claimsDir(runnerDir);
  const tokens = listTokens(dir);
  const open: string[] = [...listed.unreadable.map((u) => `${shownText(u, 120)} (can't be read)`), ...tokens.unreadable.map((u) => `${shownText(u, 120)} (a claim token that can't be read: --execute refuses every run while it is there)`)];
  const named = new Set<string>();
  for (const run of listed.runs) {
    try {
      const r = readRecord(runDir(state, run));
      if (!isRunnerRecord(r)) throw new Error("not a record the runner writes");
      if (r.claimId !== null) named.add(r.claimId);
      const kept = r.claimId === null ? "none" : tokenState(dir, r.claimId);
      const kind = classify(r, kept);
      if (kind !== "finished") open.push(`${shownText(run, 60)} (${shownText(String(r.ticket), 20)}, ${kind})`);
      else if (kept !== "none") open.push(`${shownText(run, 60)} (${shownText(String(r.ticket), 20)}, finished, its leftover claim token for step 0 to delete)`);
    } catch {
      open.unshift(`${shownText(run, 60)} (its record can't be read)`);
    }
  }
  // Step 0 releases no claim token no record names while a record can't be read, nor while there is no runs directory
  // (review passes 1 to 3).
  const held = !listed.exists || listed.unreadable.length > 0 || open.some((l) => l.endsWith("(its record can't be read)"));
  for (const t of tokens.tokens.filter((t) => !named.has(t.id))) {
    open.push(`a claim token no record names (${shownText(String(t.ticket), 20)}, claim ${shownText(t.id, 40)}${held ? `; held: step 0 releases none while ${listed.exists ? "a record can't be read" : "there is no runs directory"}` : ""})`);
  }
  if (open.length === 0) return [listed.exists ? "  step 0:   no open run records" : "  step 0:   no run records yet"];
  return [`  step 0:   ${open.length} open run record(s) or token(s), which --execute reconciles before its run: ${open.slice(0, 10).join(", ")}${open.length > 10 ? ", …" : ""}`];
}

/**
 * Every run on disk as step 0 reads it and as the run's machine does, for --states (SMD-5374 PR 2): a line for each
 * record, by its run, its ticket, its kind (reconcile.ts `classify`) and the state the machine's fold gives
 * (run-events.ts `besideClassify`, with `fold` the loaded machine's), finished ones too; a record the machine reads
 * otherwise is marked NO, with the difference as a tick's log would say it, and one that can't be read is marked
 * UNREAD, with why: one record.ts `listRuns` couldn't open or found no record in (it gives no reason, so the line
 * says both), one that fails step 0's own test of a record's shape, and one `classify` throws on (review pass 1:
 * that one ended the whole look). Then the counts: by kind, how many differ, how many were unread. A runs directory
 * that is there and can't be read is one unread, never taken for none. Read-only: the records are read, each
 * record's token path looked at, and nothing written. A record's words are shown printable and cut. No key is read,
 * so none is masked: a key in a run's name would be printed, as far as the name's cut.
 */
function stateLines(state: string, runnerDir: string, fold: Fold): { lines: string[]; differ: number; unread: number } {
  const listed = listRuns(state);
  if (!listed.exists) {
    // listRuns says the same of a directory that isn't there and one that can't be read: only the first is no records.
    let there = true;
    try {
      lstatSync(runsDir(state));
    } catch (e) {
      there = (e as { code?: unknown } | null)?.code !== "ENOENT";
    }
    return there ? { lines: ["what is at the runs directory's path can't be read as a directory, so no run record was read"], differ: 0, unread: 1 } : { lines: ["no run records yet: there is no runs directory"], differ: 0, unread: 0 };
  }
  const dir = claimsDir(runnerDir);
  // listRuns gives no reason: a run's record couldn't be opened (a mode, a link, a directory in its place), or what it
  // holds is no record (not JSON, or JSON that names no run).
  const lines: string[] = listed.unreadable.map((name) => `  UNREAD — ${shownText(name, 120)}: its record can't be opened, or holds no record`);
  const kinds = new Map<Kind, number>();
  let unread = listed.unreadable.length;
  let read = 0;
  let differ = 0;
  for (const run of listed.runs) {
    try {
      const r = readRecord(runDir(state, run));
      if (!isRunnerRecord(r)) throw new Error("it isn't a record the runner writes");
      const token = r.claimId === null ? "none" : tokenState(dir, r.claimId);
      const kind = classify(r, token);
      const beside = besideClassify(fold, r, token, kind);
      const name = `${shownText(run, 60)} (${shownText(r.ticket, 20)})`;
      read++;
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      if (beside.differs === null) lines.push(`  ${name}: step 0 reads it ${kind}, the run's machine ${beside.state}`);
      else {
        differ++;
        lines.push(`  NO — ${name}: ${shownText(beside.differs, 2000)}`);
      }
    } catch (e) {
      unread++;
      lines.push(`  UNREAD — ${shownText(run, 60)}: ${shownText(thrownWords(e, 200), 200)}`);
    }
  }
  const byKind = [...kinds].sort((a, b) => a[0].localeCompare(b[0])).map(([k, n]) => `${n} ${k}`).join(", ");
  lines.push(read === 0 ? "No run record was read." : `${read} run record(s), by step 0's reading: ${byKind}.`);
  if (read > 0) lines.push(differ === 0 ? "The run's machine reads each of them as step 0 does." : `The run's machine reads ${differ} of them otherwise than step 0 does, each marked NO above, and ${read - differ} as step 0 does.`);
  if (unread > 0) lines.push(`${unread} record(s) couldn't be read, each marked UNREAD above, and are in no count: this look is of fewer runs than are on disk.`);
  lines.push("--states only: the records were read and each claim's token path looked at; no key was read, no request made, no lock taken and nothing written.");
  return { lines, differ, unread };
}

/**
 * The run's machine as step 0 and --states take it: its fold, by the module's own type. Only the type is named
 * here: the file imports a package, and is loaded through install.ts `loadPackaged` alone.
 */
export type RunMachine = Pick<typeof import("./run-machine.ts"), "project">;

/**
 * The run's machine, loaded for step 0's fold and for --states: install.ts `loadPackaged` of run-machine.ts from the
 * checkout this file is in, which checks the install's packages first when that checkout is `state`'s install; or
 * the self-check's stand-in (`Io.loadMachine`). Never throws: a load that does is a problem too, so no tick stops
 * for a machine nothing acts on.
 */
async function loadMachine(io: Io, state: string): Promise<{ ok: true; module: RunMachine } | { ok: false; problem: string }> {
  try {
    return await (io.loadMachine ?? (() => loadPackaged<RunMachine>(io.git, state, installDir(), "run-machine.ts")))();
  } catch (e) {
    return { ok: false, problem: `loading it threw: ${thrownWords(e, 300)}` };
  }
}

/**
 * --states (SMD-5374 PR 2): every run on disk, as step 0 reads it and as the run's machine does (`stateLines`), for
 * a person to run. It reads no key and no config, makes no request, takes no lock (a record is replaced whole, by
 * rename) and writes nothing; of the runner's own directory it looks only at whether each claim's token file is
 * there. It loads a package's code, so the environment is held to what a run's is. 0 when every record on disk
 * was read and the machine reads each as step 0 does; 1 when it reads one otherwise, when a record or the runs
 * directory couldn't be read, or when the machine can't be loaded; 2 for a refused start. What it printed is waited
 * for before it returns (`Io.outDone`): the list grows with the records, and a process that exits with a pipe's
 * buffer full loses the list's end, where the counts are (review pass 1).
 */
async function statesLook(io: Io, state: string): Promise<number> {
  const refuse = (m: string): number => { io.err(`live-run: ${m}`); return 2; };
  const risky = riskyEnv(io.env);
  if (risky.length) return refuse(`the environment sets ${risky.join(", ")}: unset it for --states`);
  const machine = await loadMachine(io, state);
  if (!machine.ok) {
    io.err(`live-run: the run's machine can't be loaded, so there is nothing to hold step 0's reading to: ${shownText(machine.problem, 2000)}`);
    return 1;
  }
  const look = stateLines(state, io.runnerDir, machine.module.project);
  io.out(look.lines.join("\n"));
  // Nothing goes to `out` after this: a pipe, a terminal or a socket would drop it silently, exit 0 (SMD-5579
  // review pass 2).
  await io.outDone?.();
  return look.differ > 0 || look.unread > 0 ? 1 : 0;
}

/**
 * A publish's reads before the claim: the run's branch on GitHub (`remoteBranch`) and the team's Linear rules for a PR
 * that opens (`automationMoves`). `refused` says why a run would be refused (the run's branch already there, or a branch
 * in its way; a rule that moves the ticket off In Progress, or one the runner can't read); `lines` are --plan's;
 * `wide` when the refusal is one every run would meet. `failed` when a read fails: `limited` for Linear's rate limit,
 * `answered` unless GitHub or Linear didn't answer (`gitDown`, board.ts `linearDown`).
 */
export async function readsBeforeClaim(run: Runner, gql: Gql, cfg: Config, branch: string, app: PublishSetup["app"]): Promise<{ refused: string[]; lines: string[]; wide: boolean } | { failed: string; limited: boolean; answered: boolean }> {
  let onGitHub: { name: string; sha: string } | null;
  let rules: AutomationRule[];
  try {
    onGitHub = await remoteBranch(run, cfg.repo, branch);
  } catch (e) {
    // GitHub refusing (no credentials, no such repository), or git failing to start, is no outage to the schedule's
    // tick (cut 3c-2b review pass 5).
    return { failed: String((e as Error)?.message ?? e), limited: false, answered: (e as { down?: unknown } | null)?.down !== true };
  }
  try {
    rules = await readAutomation(gql, cfg.team);
  } catch (e) {
    // Only Linear not answering (board.ts `linearDown`) is an outage to the schedule's tick: its rate limit, a refusal,
    // or rules that can't be read are not (cut 3c-2b review passes 3 to 5).
    return { failed: String((e as Error)?.message ?? e), limited: isRateLimited(e), answered: !linearDown(e) };
  }
  // Not "open a PR from it": that would leave the branch there, and every later run refused alike.
  const branchSaid = onGitHub === null ? null : onGitHub.name === branch
    ? `${branch} is already on GitHub (at ${shownText(onGitHub.sha, 70)}): an earlier run's, which this run's push couldn't fast-forward. Once its work is done with, delete it`
    : `${shownText(onGitHub.name, 120)} on GitHub (at ${shownText(onGitHub.sha, 70)}) is in the way of ${branch}: git can't hold both. Once its work is done with, delete it`;
  const linear = automationMoves(rules, PUBLISH_BASE);
  const movesSaid = linear.moves.length ? `the ${cfg.team} team's Linear git automation moves a ticket when its PR opens (${linear.moves.join(", ")}), so the runner's own draft PR would move its ticket, and a retried publish's check would take that for a person's act. Set those rules to In Progress, or to no state for ${PUBLISH_BASE} (the team's settings, Workflows & automations)` : null;
  const linearSaid = [movesSaid, linear.problem].filter((x): x is string => x !== null).join("; and ") || null;
  return {
    // A refusal every run would meet: the team's rules, or a branch whose name is a path above every run branch
    // (`agent`), not one of this ticket's own (the schedule's tick ends on these, cut 3c-2b review pass 2).
    wide: linearSaid !== null || (onGitHub !== null && branch.startsWith(`${onGitHub.name}/`)),
    refused: [branchSaid, linearSaid].filter((x): x is string => x !== null),
    lines: [
      `  publish:  a draft PR into ${PUBLISH_BASE} as ${app.botLogin} (App ${app.appId}, installation ${app.installationId}), once the gate passes`,
      `  remote:   ${branchSaid === null ? `${branch} is not on GitHub, and nothing there is in its way` : `NO — ${branchSaid}`}`,
      `  linear:   ${linearSaid === null ? `no rule of the ${cfg.team} team moves a ticket off In Progress when its PR opens` : `NO — ${linearSaid}`}`,
    ],
  };
}

/** One of a team's Linear git automation rules (`Team.gitAutomationStates`): a PR event, the state it moves a linked ticket to (null: no move), and the PR base branches it is limited to (null: the team's default for the event). */
export type AutomationRule = { event: string; state: { name: string; type: string } | null; targetBranch: { branchPattern: string; isRegex: boolean } | null };

/**
 * The events that fire as the runner's draft PR opens: `draft` (Linear: "a PR has been opened as draft") and `start`
 * ("a PR has been opened"). The others don't: `review` fires "when a review has been requested", and the runner
 * requests none (GitHub asks no code owner to review a draft); `mergeable` "when a PR is ready to be merged", which a
 * draft isn't; `merge` at the merge.
 */
export const PR_OPEN_EVENTS = ["draft", "start"] as const;

const GIT_AUTOMATION_QUERY = `query($key: String!) { teams(filter: { key: { eq: $key } }, first: 2) { nodes { key gitAutomationStates(first: 100) { nodes { event state { name type } targetBranch { branchPattern isRegex } } pageInfo { hasNextPage } } } } }`;

/** The team's git automation rules, read with the runner's Linear key. Throws when they can't be read whole. */
export async function readAutomation(gql: Gql, teamKey: string): Promise<AutomationRule[]> {
  type Answer = { teams: { nodes: { key: string; gitAutomationStates: { nodes: AutomationRule[]; pageInfo: { hasNextPage: boolean } } }[] } };
  const data = await strict<Answer>(gql, GIT_AUTOMATION_QUERY, { key: teamKey });
  const teams = data.teams.nodes.filter((t) => t.key === teamKey);
  if (teams.length !== 1) throw new Error(`Linear answered ${teams.length} teams keyed ${teamKey}`);
  if (teams[0].gitAutomationStates.pageInfo.hasNextPage) throw new Error(`team ${teamKey} has more git automation rules than the runner reads`);
  return teams[0].gitAutomationStates.nodes;
}

/**
 * Where the team's rules move a ticket when its PR into `base` opens, other than to In Progress (which leaves the
 * runner's ticket where it is): `draft → In Review`, one per move. A rule limited to branches matching `base` overrides
 * the team's default for its event, as Linear applies them; a regular expression the runner can't read as RE2 is a
 * problem, since it can't tell whether it applies. Linear links the runner's PR to its ticket, since the branch
 * and the title both carry the ticket's id; its personal automation (assign the ticket to the PR's author) is a
 * member's own, and the App's bot is no member.
 */
export function automationMoves(rules: AutomationRule[], base: string): { moves: string[]; problem: string | null } {
  // Every rule is read, so every move and every pattern it can't read is said at once, not one per try.
  const moves: string[] = [];
  const problems: string[] = [];
  for (const event of PR_OPEN_EVENTS) {
    const ofEvent = rules.filter((r) => r.event === event);
    const matching: AutomationRule[] = [];
    for (const r of ofEvent) {
      if (!r.targetBranch) continue;
      const pattern = r.targetBranch.branchPattern;
      if (!r.targetBranch.isRegex) {
        if (pattern === base) matching.push(r);
        continue;
      }
      let re: RegExp;
      try {
        // RE2 reads a `]` straight after `[` or `[^` as a literal in the class; JavaScript reads `[]` as an empty class
        // and `[^]` as any character. Either could flip whether the rule applies, so neither is read.
        if (classReadApart(pattern)) throw new Error("a class RE2 and JavaScript read apart");
        // Linear's patterns are RE2. With the `u` flag, JavaScript refuses the RE2 it would otherwise read as something
        // else (`\z`, `\Q…\E`, `[[:alpha:]]`, `\pL`): read silently, a rule that applies to main would look as if it didn't.
        re = new RegExp(pattern, "u");
      } catch {
        problems.push(`a ${event} rule is limited to the branches matching "${shownText(pattern, 80)}", which the runner can't read as RE2, so it can't tell whether it applies to ${base}`);
        continue;
      }
      if (re.test(base)) matching.push(r);
    }
    // A rule it couldn't read may be the one that overrides the default, so the default is said only beside it.
    const applied = matching.length ? matching : ofEvent.filter((r) => !r.targetBranch);
    for (const r of applied) {
      if (r.state && !(r.state.name === IN_PROGRESS.name && r.state.type === IN_PROGRESS.type)) moves.push(`${event} → ${shownText(r.state.name, 60)}`);
    }
  }
  return { moves, problem: problems.length ? problems.join("; ") : null };
}

/**
 * Whether a pattern opens a class with `[]` or `[^]`, which RE2 and JavaScript read apart (RE2: the `]` is a literal in
 * the class; JavaScript: an empty class, or any character). Read as the pattern's own syntax: an escaped `[` opens
 * nothing, and inside a class a `[` is a literal, so `[\[]` and `[^\[]` are read alike by both.
 */
export function classReadApart(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { i++; continue; }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c !== "[") continue;
    const rest = pattern.slice(i + 1);
    if (rest.startsWith("]") || rest.startsWith("^]")) return true;
    // A `^` after it is in the class, and closes nothing.
    inClass = true;
  }
  return false;
}

/** The runner's state, outside every checkout: the bare repository it clones per run, and the run records (docs, "Records"). */
export const STATE_DIR = join(homedir(), ".local", "share", "open-brain", "agent-runner");
/** The runner's own bare repository — the main checkout's `origin/main`, fetched each run, and the run branches it imports (decision 8; ensureBareRepo). */
export const BARE_REPO = join(STATE_DIR, "repo.git");

/**
 * git args for the runner's own LOCAL operations: no credential helper, no background gc or auto maintenance (an
 * auto-gc mid-run races the review checkout's clone — run.ts; one after the install's fetch would race its tidy's prune
 * — SMD-4513 review pass 2), no hook files and no fsmonitor command (a hook planted in the bare repository would run,
 * as the runner's user, at its fetches and imports — SMD-4087 cut 3b-1 review pass 5). Config-based hooks
 * (git 2.54's `hook.<name>.*`) aren't turned off by `core.hooksPath`: `ensureBareRepo` refuses a bare repository whose
 * config holds any key outside github.ts's allowlist before it fetches, so none can be there (review pass 6). Every
 * repo the runner's own git touches is local — the main checkout, its own bare repo, the per-run clone — never a
 * remote, so the file transport stays at git's default. facts.ts's GIT_SAFE (https only, no redirect) is for git's
 * talk with GitHub (the dry run's `ls-remote`, github.ts's push), and would wrongly refuse a local clone. No global
 * attributes file either (`core.attributesFile`, which git reads from `~/.config/git/attributes` with no config at all;
 * gitEnv's GIT_ATTR_NOSYSTEM turns off the system one): this git runs under the runner user's HOME, so the gate's
 * remake of step 7's merge (which sets a HOME of its own as well: gate.ts `remadeTree`) merges as run()'s merge does,
 * under an empty one (SMD-5327 PR 2c-2 review pass 2).
 */
export const LOCAL_GIT = ["-c", "credential.helper=", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"] as const;

/**
 * git for the runner's own steps (the bare repo, the clone, the install), hermetic (gitEnv: no maintainer config, no
 * prompt) and local-only (LOCAL_GIT). A call's own `env` is added over gitEnv's for that call alone (gate.ts `GitRun`).
 */
export function gitRunner(home: string): GitRun {
  const base = gitEnv(home);
  return (args: string[], opts?: { maxBytes?: number; env?: Record<string, string> }) => {
    const env = opts?.env === undefined ? base : { ...base, ...opts.env };
    // A bound below a byte is none to Bun (a maxBuffer of 0 reads all), so it is refused, git never started.
    if (opts?.maxBytes !== undefined && !(opts.maxBytes >= 1)) return { code: -1, stdout: "", stderr: `a bound of ${opts.maxBytes} bytes is no bound`, overflow: true, stdoutBytes: 0 };
    // maxBuffer: Bun stops git once an output passes it (SIGTERM), holding at most a pipe's read past it.
    const r = Bun.spawnSync(["/usr/bin/git", ...LOCAL_GIT, ...args], { env, stdout: "pipe", stderr: "pipe", ...(opts?.maxBytes === undefined ? {} : { maxBuffer: opts.maxBytes }) });
    return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), overflow: r.exitedDueToMaxBuffer === true, stdoutBytes: r.stdout.length, boundBytes: opts?.maxBytes };
  };
}

/**
 * The refs the runner's bare repository may hold: `main`, the run branches it imports (record.ts branchFor's `agent/`
 * prefix), and `main` as GitHub had it when the runner last fetched it (github.ts GITHUB_MAIN_REF, written by
 * `appClient` `fetchMain`; SMD-5327 PR 2b review pass 6), which a round's gate proves its `main` by. Any other is
 * deleted at each run (sweepBareRepo).
 */
export const BARE_REFS_KEPT = /^refs\/(heads\/(main|agent\/.+)|runner\/github-main)$/;

/**
 * The fixed names BARE_REFS_KEPT keeps, each asked with `symbolic-ref -q` at a sweep (sweepBareRepo): `for-each-ref`
 * lists no symbolic ref whose target is missing, so one there would never be listed, nor deleted (SMD-5327 PR 2b
 * review pass 8).
 */
export const BARE_NAMES_KEPT = ["refs/heads/main", GITHUB_MAIN_REF] as const;

/** The refs a `git for-each-ref` listing (STRAY_FORMAT) names: a ref name holds no white space, so a line is a name, then, for a symbolic ref, the ref it names. */
export const STRAY_FORMAT = "--format=%(refname) %(symref)";
const refsOf = (listing: string): { name: string; symref: string }[] =>
  listing.split("\n").filter((l) => l.trim() !== "").map((l) => {
    const at = l.indexOf(" ");
    return at < 0 ? { name: l, symref: "" } : { name: l.slice(0, at), symref: l.slice(at + 1).trim() };
  });

/**
 * The refs in a `git for-each-ref` listing (STRAY_FORMAT) that the bare repository may not hold: a name BARE_REFS_KEPT
 * doesn't keep, and a symbolic ref at a name it keeps, which the runner never writes and which would steer a read of
 * that name to the ref it names (SMD-5327 PR 2b review pass 7; gate.ts `againstMain` refuses one too).
 */
export function strayRefs(listing: string): string[] {
  return refsOf(listing).filter((r) => r.symref !== "" || !BARE_REFS_KEPT.test(r.name)).map((r) => r.name);
}

/** The file in the bare repository that says a sweep began and has not finished: the next run finishes it, refs deleted or not (sweepBareRepo). */
export const SWEEP_PENDING = "ob1-sweep-pending";
/**
 * The file in the bare repository that says the runner made it, written by ensureBareRepo's `init` and at the end of
 * the first sweep of a repository made by `clone --bare` before SMD-4574. Without it, every ref is a stray (sweepBareRepo).
 */
export const RUNNER_MADE = "ob1-runner-made";
const RUNNER_MADE_TEXT = "made or swept by the agent runner (SMD-4574)\n";

/**
 * One runner process at a time in the bare repository. `--execute` holds it for its whole run, the schedule's tick
 * (tick.ts) for its whole tick, `--plan` while it reads and fetches, and `setup.ts checkout` for its sweep and install. So a sweep's `.keep` removal and prune never meet an
 * import, a fetch, a clone or another sweep in flight. The kernel holds it (lock.ts `lockFile`): an exclusive flock on
 * `repo.git.lock` beside the repository, which the kernel drops when its process ends, however it ends, so no lock
 * outlives its holder and none is taken over on a pid's word. The file holds the holder's pid for the refusal's words
 * alone. Refused at once when held (`held`), or when the file can't be locked at all (not `held`: a person's to mend);
 * `release` is safe to call twice. A lock taken answers `held()` true until its `release` (SMD-5327 PR 2d): a round run
 * by hand asks it before `run()` and again before its push (live-round.ts `liveRound`).
 */
export function lockBareRepo(bareRepo: string): { ok: true; release: () => void; held: () => boolean } | { ok: false; problem: string; held: boolean } {
  const path = `${bareRepo}.lock`;
  const lock = lockFile(path, `${process.pid}\n`);
  if (lock.ok) {
    let released = false;
    return {
      ok: true,
      release: () => {
        released = true;
        lock.release();
      },
      held: () => !released,
    };
  }
  if (!lock.held) return { ok: false, problem: lock.problem, held: false };
  const holder = (lock.holder ?? "").trim();
  // flock answers -1 for any failure, not only a lock held elsewhere: a pid in the file says whose it is likely to be,
  // and the words leave room for a filesystem that refused the call.
  const who = /^\d+$/.test(holder) ? ` (pid ${holder}, the last to take it)` : "";
  return { ok: false, problem: `${path} could not be locked: another runner process${who} is likely using the bare repository, so try again when it ends; if none is running, the filesystem may not support flock`, held: true };
}

/**
 * Delete every ref of the bare repository but `main`, the runner's own `agent/` branches and GitHub's `main` as the
 * runner last fetched it (BARE_REFS_KEPT), and a symbolic ref at any of those names (strayRefs, review pass 7), and
 * one at `main` or GitHub's `main` even when its target is missing (BARE_NAMES_KEPT, asked by name, review pass 8;
 * `for-each-ref` lists no such ref, so one under `agent/` stays), then the objects only the deleted refs reached.
 * Anything else that wrote a ref (a `refs/replace/` or a note) goes the same way. A bare repository made before
 * SMD-4574 was a `clone --bare` of the main checkout, holding its every branch, the maintainer's unpushed work among
 * them, and its tags. Such a repository, told by the RUNNER_MADE file it lacks, keeps no ref at all: its `main` was
 * the checkout's local main, which may have carried unpushed commits, and an `agent/` branch there may be the
 * checkout's. The fetch after the sweep makes `main` again from the checkout's `origin/main` (a run's bundle is kept
 * beside its record), and its `remote.origin` is removed, so no fetch there can bring the checkout's branches back.
 *
 * A marker (RUNNER_MADE, SWEEP_PENDING) that is there but no plain file (a link, a directory) is refused first, before
 * any ref is read: the runner writes its markers as plain files alone (SMD-4773).
 *
 * With nothing to delete, no sweep pending and RUNNER_MADE there, it reads and does nothing else. Otherwise, with `apply`
 * false (`--plan`) it refuses, naming what a sweep would delete, and writes nothing. With `apply` it writes SWEEP_PENDING
 * first, deletes the refs, points HEAD at main, expires every reflog, removes any `.keep` file (a kept pack is never
 * pruned) and the commit-graph and multi-pack-index caches, and prunes what is older than the sweep's start second
 * (prune.ts pruneUnreached). Then it checks: no stray ref, and no object left that no ref reaches
 * (`fsck --unreachable`, prune.ts unreachedObjects), before it writes RUNNER_MADE and removes SWEEP_PENDING. A run
 * that fails or is stopped partway leaves SWEEP_PENDING, and the next run finishes the sweep. The caller holds
 * lockBareRepo. The per-run clones take `main` alone through git's transport whatever is here (clone.ts CLONE_MAIN).
 * `now` is the sweep's start (a test gives its own). Returns how many refs it deleted, or a problem.
 */
export function sweepBareRepo(git: GitRun, bareRepo: string, apply = true, now = Date.now()): { ok: true; deleted: number } | { ok: false; problem: string } {
  const started = now;
  // The markers are read with their links not followed: the runner writes them as plain files alone, so anything else
  // there (a link that would count as the marker, a directory) was put there by someone else, and is refused (SMD-4773).
  const pending = join(bareRepo, SWEEP_PENDING);
  const madeAt = markerAt(join(bareRepo, RUNNER_MADE));
  const pendingAt = markerAt(pending);
  const odd = [madeAt === "other" ? RUNNER_MADE : "", pendingAt === "other" ? SWEEP_PENDING : ""].filter(Boolean);
  if (odd.length) return { ok: false, problem: `the bare repo's ${odd.join(" and ")} is not a plain file: the runner writes its markers as plain files alone, so it was tampered with` };
  const made = madeAt === "file" ? "runner" : "clone";
  const strays = (): string[] | string => {
    const refs = git(["-C", bareRepo, "for-each-ref", STRAY_FORMAT]);
    if (refs.code !== 0) return `listing the bare repo's refs failed: ${refs.stderr.trim()}`;
    const listed = made === "clone" ? refsOf(refs.stdout).map((r) => r.name) : strayRefs(refs.stdout);
    // for-each-ref skips a symbolic ref whose target is missing, so each fixed name kept is asked directly (review
    // pass 8): exit 0 is a symbolic ref, a stray; 1 is none (a plain ref, or no ref at all); anything else is a read
    // that failed.
    for (const name of BARE_NAMES_KEPT) {
      const sym = git(["-C", bareRepo, "symbolic-ref", "-q", name]);
      if (sym.code === 0 && !listed.includes(name)) listed.push(name);
      else if (sym.code !== 0 && sym.code !== 1) return `reading whether the bare repo's ${name} is a symbolic ref failed: ${sym.stderr.trim() || `exit ${sym.code}`}`;
    }
    return listed;
  };
  const found = strays();
  if (typeof found === "string") return { ok: false, problem: found };
  if (found.length === 0 && made === "runner" && pendingAt === "none") return { ok: true, deleted: 0 };
  if (!apply) {
    const why = [found.length ? `${found.length} stray ref(s), ${found.slice(0, 3).join(", ")}${found.length > 3 ? ", …" : ""}` : "", made === "clone" ? "made by clone --bare before SMD-4574" : "", pendingAt === "file" ? "a sweep left unfinished" : ""].filter(Boolean).join("; ");
    return { ok: false, problem: `the bare repo needs a sweep (${why}). --plan changes nothing: \`setup.ts checkout\` or --execute sweeps it` };
  }
  const marked = writeMark(pending, `a sweep began at ${new Date(started).toISOString()}; the next run finishes it\n`);
  if (marked) return { ok: false, problem: marked };
  for (const ref of found) {
    // --no-deref: a symbolic ref (a clone's refs/remotes/origin/HEAD) is itself deleted, not the ref it names.
    const d = git(["-C", bareRepo, "update-ref", "--no-deref", "-d", ref]);
    if (d.code !== 0) return { ok: false, problem: `deleting ${ref} from the bare repo failed: ${d.stderr.trim()}` };
  }
  const origin = git(["-C", bareRepo, "config", "--get", "remote.origin.url"]);
  if (origin.code === 0) {
    const r = git(["-C", bareRepo, "config", "--remove-section", "remote.origin"]);
    if (r.code !== 0) return { ok: false, problem: `removing the bare repo's remote failed: ${r.stderr.trim()}` };
  } else if (origin.code !== 1) return { ok: false, problem: `reading the bare repo's remote failed: ${origin.stderr.trim()}` };
  const head = git(["-C", bareRepo, "symbolic-ref", "HEAD", "refs/heads/main"]);
  if (head.code !== 0) return { ok: false, problem: `pointing the bare repo's HEAD at main failed: ${head.stderr.trim()}` };
  const pruned = pruneUnreached(git, bareRepo, join(bareRepo, "objects"), started, "the bare repo");
  if (pruned) return { ok: false, problem: pruned };
  const left = strays();
  if (typeof left === "string") return { ok: false, problem: left };
  if (left.length) return { ok: false, problem: `the bare repo still holds ${left.slice(0, 5).join(", ")} after the sweep` };
  const loose = unreachedObjects(git, bareRepo, "the bare repo");
  if (typeof loose === "string") return { ok: false, problem: loose };
  if (loose.length) return { ok: false, problem: `the bare repo still holds ${loose.length} object(s) no ref reaches after the sweep (${loose.slice(0, 3).join("; ")}): another git process may be writing there; the next run tries again` };
  const mine = writeMark(join(bareRepo, RUNNER_MADE), RUNNER_MADE_TEXT);
  if (mine) return { ok: false, problem: mine };
  rmSync(pending, { force: true });
  return { ok: true, deleted: found.length };
}

/** Write one of the bare repository's marker files, owner-only and never through a link (SMD-4743); a problem, not a throw, if it can't be written. */
function writeMark(path: string, text: string): string | null {
  try {
    writeNoFollow(path, text);
    return null;
  } catch (e) {
    return `writing ${path} failed: ${(e as Error).message}`;
  }
}

/**
 * Provision the runner's bare repository and read the base the run builds on. First run: an empty bare repository,
 * HEAD at main, marked RUNNER_MADE. Every run: refuse a bare repository whose config holds a key outside github.ts's
 * allowlist, delete any ref but those BARE_REFS_KEPT names (sweepBareRepo), then fetch the checkout's `origin/main`
 * into `main` (a local path, no network), so the base is its current `origin/main` and no other branch of the checkout
 * comes in. With `sweep` false, as `--plan` calls it, it makes no bare repository and sweeps none: it refuses instead,
 * so its one write is the fetch. The caller holds lockBareRepo. Returns the base commit and how many refs the sweep
 * deleted, or a problem (one after a sweep says what the sweep deleted).
 */
export function ensureBareRepo(git: GitRun, bareRepo: string, mainCheckout: string, sweep = true): { ok: true; base: string; swept: number } | { ok: false; problem: string } {
  if (!existsSync(join(bareRepo, "HEAD"))) {
    if (!sweep) return { ok: false, problem: `there is no bare repo at ${bareRepo} yet. --plan makes none: \`setup.ts checkout\` or --execute makes it` };
    mkdirSync(bareRepo, { recursive: true, mode: 0o700 });
    // Not `clone --bare`, which brings every branch and tag of the checkout (SMD-4574): the fetch below brings main alone.
    const made = git(["init", "--bare", "--quiet", "--initial-branch=main", bareRepo]);
    if (made.code !== 0) return { ok: false, problem: `making the bare repo at ${bareRepo} failed: ${made.stderr.trim()}` };
    const mine = writeMark(join(bareRepo, RUNNER_MADE), RUNNER_MADE_TEXT);
    if (mine) return { ok: false, problem: mine };
  }
  // The bare repository's config, every scope, against the allowlist the push reads it by (github.ts): a config-based hook,
  // an fsmonitor or a proxy planted there would otherwise run or apply at the sweep and the fetch below, and the bundle
  // import after them.
  const keys = git(["-C", bareRepo, "config", "--show-scope", "--name-only", "--list"]);
  if (keys.code !== 0) return { ok: false, problem: `reading the bare repo's config failed: ${keys.stderr.trim()}` };
  const risky = repoConfigProblems(keys.stdout);
  if (risky.length) return { ok: false, problem: `the bare repo's config sets ${risky.slice(0, 5).join(", ")}: the runner writes no such key, so it was tampered with` };
  const swept = sweepBareRepo(git, bareRepo, sweep);
  if (!swept.ok) return swept;
  // Fetch the checkout's origin/main into the bare repo's own main, so the base is the maintainer's current origin/main.
  const fetched = git(["-C", bareRepo, "fetch", "--quiet", "--no-tags", mainCheckout, "refs/remotes/origin/main:refs/heads/main"]);
  // A problem after a sweep says what the sweep did, since its deletions are not undone.
  const after = swept.deleted ? ` (before this, the sweep deleted ${swept.deleted} stray ref(s) and pruned the objects only they reached)` : "";
  // --quiet leaves a refused update without a word: the usual one is a main here that the checkout's origin/main is not ahead of.
  if (fetched.code !== 0) return { ok: false, problem: `fetch main into the bare repo failed: ${fetched.stderr.trim() || `git said nothing (exit ${fetched.code}); ${bareRepo}'s main may not be an ancestor of ${mainCheckout}'s origin/main`}${after}` };
  const rev = git(["-C", bareRepo, "rev-parse", "main"]);
  if (rev.code !== 0 || !/^[0-9a-f]{40}$/.test(rev.stdout.trim())) return { ok: false, problem: `the bare repo has no main to build on: ${rev.stderr.trim()}${after}` };
  return { ok: true, base: rev.stdout.trim(), swept: swept.deleted };
}

/** A Linear description's "Verify" section, one item per entry. The repo's tickets write Problem / Work / Verify; the Verify items are the bullets or numbered lines under the Verify heading, up to the next heading. Empty when there is none. */
export function parseVerify(description: string): string[] {
  const lines = description.split("\n");
  const start = lines.findIndex((l) => /^\s{0,3}#{1,6}\s+verify\b/i.test(l) || /^\s*\*{0,2}verify\*{0,2}\s*:?\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const items: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) break; // the next heading ends the section
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(line);
    if (m) items.push(m[1].trim());
  }
  return items;
}

/**
 * The other ticket ids a description names, by id only, deduped and without the ticket's own id. Restricted to the
 * ticket's own team key (the runner works one team), so a token shaped like a team key but no ticket — `UTF-8`,
 * `SHA-256`, `ISO-8601` — is not taken for one. A cross-team mention is not captured; the brief lists these as context,
 * not vouched for, so precision matters more than catching every reference.
 */
export function parseNamed(description: string, ownId: string): string[] {
  const teamKey = ownId.split("-")[0];
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(teamKey)) return []; // a plain team key, safe to put in the RegExp
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of description.matchAll(new RegExp(`\\b${teamKey}-\\d+\\b`, "g"))) {
    const id = m[0];
    if (id === ownId || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** One ticket's full fields from Linear, for the brief: the id and title from the board row, the description fetched, and Verify and the named ids parsed from it. */
const TICKET_QUERY = `query($id: String!) { issue(id: $id) { identifier title description } }`;

/**
 * Build the BriefTicket for `identifier`: fetch its description (the board row carries only the title), parse Verify and
 * the named ids, and check the whole with `ticketProblem` (a malformed id or a character that doesn't show is refused
 * before any of it reaches a session, as the runner's design requires). Returns the ticket or a problem, `failed` where
 * Linear answered with errors (a read that failed, not a text refused: `takeRound` answers code 1 on it).
 */
export async function ticketFor(gql: Gql, row: Ticket): Promise<{ ok: true; ticket: BriefTicket } | { ok: false; problem: string; failed?: true }> {
  const r = await gql<{ issue: { identifier: string; title: string; description: string | null } | null }>(TICKET_QUERY, { id: row.identifier });
  if (r.errors.length) return { ok: false, problem: `Linear errored reading ${row.identifier}: ${r.errors.map((e) => e.message).join("; ")}`, failed: true };
  const issue = r.data?.issue;
  if (!issue) return { ok: false, problem: `Linear has no issue ${row.identifier}` };
  const description = issue.description ?? "";
  const ticket: BriefTicket = { identifier: issue.identifier, title: issue.title, description, verify: parseVerify(description), named: parseNamed(description, issue.identifier) };
  const problem = ticketProblem(ticket);
  if (problem) return { ok: false, problem: `${row.identifier} can't be briefed: ${problem}` };
  return { ok: true, ticket };
}

/** The install: the checkout this script lives in (its guard.ts runs the sessions' hook, its profile templates configure them). A real deploy keeps it at ~/.local/share/open-brain/agent-runner/install; for a hand-run it is the working tree. */
export function installDir(): string {
  return realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
}

/**
 * The install's commit (SMD-5250): the commit `install` is checked out at, for a run's record and --plan's line; or
 * why it couldn't be read. A hand-run's install is a working tree, whose changes of its own the commit doesn't name.
 */
export function installCommit(git: GitRun, install: string): { commit: string } | { commit: null; problem: string } {
  const r = git(["-C", install, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  const commit = r.stdout.trim();
  if (r.code === 0 && OBJECT_ID.test(commit)) return { commit };
  return { commit: null, problem: `the install's commit couldn't be read in ${shownText(install)} (${r.code === 0 ? `git answered ${shownText(commit, 80)}` : shownText(r.stderr.trim() || `exit ${r.code}`, 160)})` };
}

/**
 * What a run runs on, for its record (SMD-5250, record.ts `runner`): the install's commit (`installCommit`) and the
 * pinned version, with `said`, the line --execute prints when the commit can't be read (null when it was read). The run
 * goes on either way, its record keeping the commit as null. --plan's `runner:` line is built from the same.
 */
export function runnerFor(git: GitRun, install: string, pinned: string): { runner: { commit: string | null; pinned: string }; problem: string | null; said: string | null } {
  const at = installCommit(git, install);
  if (at.commit !== null) return { runner: { commit: at.commit, pinned }, problem: null, said: null };
  return { runner: { commit: null, pinned }, problem: at.problem, said: `live-run: ${at.problem}: the run's record keeps it as null` };
}

// ── The execute layer: the real RunDeps/LiveDeps and the run ──────────────────────────────────────────────

// A run's limits are limits.ts's (SMD-4091 PR 2): report.ts needs them, and can't import this entry script once live.ts
// and reconcile.ts import report.ts. Handed on here under their old names.
export { RUN_LIMITS, runLimitsOf };

/**
 * What `runTaken` hands `liveRun` to run (its claim id `liveRun`'s to add): the ticket, the base, the bot, the gate's
 * size cap and the limits the config sets (SMD-4963). Apart, so the self-check reads what a run is given without a
 * probe stamp to reach it.
 */
export function runInputFor(a: { state: string; ticket: BriefTicket; base: string; bareRepo: string; bot: { name: string; email: string }; cfg: Config; deps: RunDeps; runner: { commit: string | null; pinned: string } }): Omit<RunInput, "claimId"> {
  // `runner` is required here, though optional in RunInput: a live run always records what it ran on (SMD-5250).
  return { state: a.state, ticket: a.ticket, base: a.base, bareRepo: a.bareRepo, bot: { name: a.bot.name, email: a.bot.email }, sizeCapBytes: SIZE_CAP, limits: runLimitsOf(a.cfg.limits), deps: a.deps, runner: { commit: a.runner.commit, pinned: a.runner.pinned } };
}
/**
 * The sessions' model and effort (decision 4: claude-opus-5-5 at xhigh). run.ts sets each session's budget and its turns
 * (RUN_LIMITS `maxTurns`), so the turns a worker's brief names are the ones it is started with (SMD-5313).
 */
const SESSION_LIMITS: Omit<SessionLimits, "maxBudgetUsd" | "maxTurns"> = { model: "claude-opus-5-5", effort: "xhigh" };

/**
 * A session's limits as it is started: the model and effort, and the budget and the turns its request carries, which a
 * worker's brief names (SMD-5313).
 */
export function sessionLimitsFor(req: Pick<SessionRequest, "maxBudgetUsd" | "maxTurns">): SessionLimits {
  return { ...SESSION_LIMITS, maxBudgetUsd: req.maxBudgetUsd, maxTurns: req.maxTurns };
}
/** The gate's diff size cap, in bytes (run-check uses the same). */
const SIZE_CAP = 1_000_000;

const randomHex = (n: number): string => randomBytes(n).toString("hex");
/** A short temp directory (`/private/tmp/obr-<hex>`, profile.ts CHILD_TMP_MAX), for a session or a scratch. */
function shortTmp(): string {
  const dir = `/private/tmp/obr-${randomHex(4)}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Parse @commitlint/cli's result: exit 0 is a pass; otherwise each ✖ line (but the "found N problems" summary) is a problem. */
export function parseCommitlint(exitCode: number, output: string): { ok: boolean; problems: string[] } {
  if (exitCode === 0) return { ok: true, problems: [] };
  const problems = output.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("✖") && !/found \d+ problem/i.test(l)).map((l) => l.replace(/^✖\s*/, "").trim()).filter(Boolean);
  return { ok: false, problems: problems.length ? problems : [`commitlint exited ${exitCode}`] };
}

/** The gate's commitlint: the house grammar via @commitlint/cli, from the install's config, in a private bunx cache (the ajv-cache gotcha — the shared cache can lose a dependency). One message at a time, on a temp file. */
function commitlintFor(install: string): Commitlint {
  const config = join(install, "scripts", "commitlint.config.ts");
  const bunDir = dirname(process.execPath);
  const env = { PATH: `${bunDir}:/usr/bin:/bin`, HOME: homedir(), BUN_INSTALL_CACHE_DIR: join(homedir(), ".cache", "ob1-commitlint-run") };
  return (message: string) => {
    const dir = shortTmp();
    try {
      const file = join(dir, "msg");
      writeFileSync(file, message);
      const r = Bun.spawnSync([join(bunDir, "bunx"), "--bun", "@commitlint/cli@19.6.1", "--config", config, "--edit", file], { cwd: install, env, stdout: "pipe", stderr: "pipe" });
      return parseCommitlint(r.exitCode ?? -1, `${r.stdout.toString()}\n${r.stderr.toString()}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Everything a run's sessions take from the run, closed over by the runWorker/runReview seams. */
export type ExecCtx = {
  install: string; bun: string; devGit: string; runnerGit: GitRun; pinned: Pinned;
  gitConfig: string; keyFile: string; home: string; user: string; uid: number;
  bareRepo: string; base: string; workerTmp: string; reviewTmp: string;
  /** The package cache the clone's installs share (packages.ts CACHE_DIR), and the empty home they run with (HOME_DIR), under the state directory. */
  installCache: string;
  installHome: string;
  /** The containers' Linux package cache (suites.ts LINUX_CACHE_DIR), under the state directory (SMD-4998). */
  suitesCache: string;
  /** This host's own paths (hostPathsFor, SMD-5199), for the gate and the PR body. */
  hostPaths: HostPath[];
  /** This host's names (hostNamesOf, SMD-5270), for the gate and the PR body. */
  hostNames: string[];
};

/** Temp directories every user's programs share: no path of this host's alone, and a line naming one is no leak. */
const SHARED_TMP = new Set(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);

/**
 * This host's own paths, each with the placeholder the PR body shows for it (SMD-5199): the home, the runner's state
 * and config directories, the install, the main checkout, the bare repository, the run's temp directories and the
 * user's temp directory (`tmpdir()`, unless it is a shared one, SHARED_TMP), each in every spelling text.ts
 * hostPathList gives: as given, as its real path, without `/private/`, escaped as JSON, and as Claude Code's
 * directory name. The run's directory is added where it is known (run.ts, live.ts).
 */
export function hostPathsFor(a: { home: string; state: string; runnerDir: string; install: string; mainCheckout: string; bareRepo: string; tmps: string[]; tmpdir: string }, real: (p: string) => string | null = realOrNull): HostPath[] {
  const userTmp = SHARED_TMP.has(a.tmpdir.replace(/\/+$/, "")) || SHARED_TMP.has((real(a.tmpdir) ?? "").replace(/\/+$/, "")) ? [] : [[a.tmpdir, "<tmpdir>"] as HostPath];
  return hostPathList([
    [a.home, "~"], [a.state, "<state>"], [a.runnerDir, "<config>"], [a.install, "<install>"], [a.mainCheckout, "<main-checkout>"],
    [a.bareRepo, "<repository>"], ...a.tmps.map((t): HostPath => [t, "<tmp>"]), ...userTmp,
  ], real);
}

/** What `scutil --get <key>` answers, or null where it doesn't: not macOS, no such name set, or no answer within 5 s. */
function scutilName(key: string): string | null {
  try {
    const r = Bun.spawnSync(["/usr/sbin/scutil", "--get", key], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, stdout: "pipe", stderr: "ignore", timeout: 5000, killSignal: "SIGKILL" });
    return r.exitCode === 0 ? r.stdout.toString() : null;
  } catch {
    return null;
  }
}

/**
 * This host's names as tools print them (SMD-5270), which macOS builds from its owner's full name: `os.hostname()`
 * (what `uname -a` and `hostname` print), the computer name and the local host name (scutil's), in text.ts
 * hostNameSpellings's spellings. Read once a run, into its ExecCtx. Exported for the self-check, which gives its own reads.
 */
export function hostNamesOf(read: { hostname: () => string; scutil: (key: string) => string | null } = { hostname, scutil: scutilName }): string[] {
  return hostNameSpellings([read.hostname(), read.scutil("ComputerName"), read.scutil("LocalHostName")]);
}

/** The run's config directory holds the base commit's CLAUDE.md, loaded as the session's user memory (profile.ts decision 3). Written once per run, from the bare repo; an empty file if the base has none. */
export function ensureConfigDir(ctx: Pick<ExecCtx, "runnerGit" | "bareRepo" | "base">, configDir: string): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const claude = join(configDir, "CLAUDE.md");
  if (existsSync(claude)) return;
  const show = ctx.runnerGit(["-C", ctx.bareRepo, "show", `${ctx.base}:CLAUDE.md`]);
  // Never through a link (a dangling one reads as absent to existsSync, so it reaches this write), with the mode
  // writeFileSync gave, under the umask (SMD-4773).
  writeNoFollow(claude, show.code === 0 ? show.stdout : "", 0o666);
}

/**
 * Why the base's CLAUDE.md can't be the sessions' user memory, or null: it imports a file, which the launcher refuses
 * (session.ts configDirProblem, SMD-5562), or git can't say whether the base holds one. Read before the claim, so such
 * a CLAUDE.md on main refuses the run, about the run, rather than each ticket the tick takes failing its worker session
 * as a work failure. A base with no CLAUDE.md is none: ensureConfigDir writes an empty one.
 */
export function baseClaudeProblem(git: GitRun, bareRepo: string, base: string): string | null {
  // ls-tree tells a base without the file (no output) from one git can't read (an error); `cat-file -e` fails alike for both.
  const has = git(["-C", bareRepo, "ls-tree", "--name-only", base, "--", "CLAUDE.md"]);
  if (has.code !== 0) return `git can't list the base ${shownText(base, 40)} (${shownText(has.stderr.trim(), 160)}), so whether it holds a CLAUDE.md the sessions would load is unknown`;
  if (has.stdout.trim() === "") return null;
  const show = git(["-C", bareRepo, "show", `${base}:CLAUDE.md`]);
  if (show.code !== 0) return `git can't show the base's CLAUDE.md (${shownText(show.stderr.trim(), 160)}), which the sessions load as their user memory`;
  const imported = claudeMdImport(show.stdout);
  return imported === null ? null : `main's CLAUDE.md at ${base.slice(0, 9)} imports @${shownText(imported, 80)}: every session would read that file and send it to the model, so the launcher refuses the sessions and no ticket is taken until main's CLAUDE.md drops it`;
}

/**
 * The bot identity the sessions commit with (GIT_CONFIG_GLOBAL): a fixed file in the state directory, rewritten each
 * run never through a link (SMD-4773), readable by the sessions' git (0644). Its path, or a problem, not a throw.
 */
export function writeBotConfig(state: string, bot: { name: string; email: string }): { path: string } | { problem: string } {
  const path = join(state, "bot.gitconfig");
  try {
    writeNoFollow(path, `[user]\n\tname = ${bot.name}\n\temail = ${bot.email}\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n`, 0o644);
    return { path };
  } catch (e) {
    return { problem: `writing ${path} failed: ${(e as Error).message}` };
  }
}

/** The session's paths for a run step. The record and config are SUBDIRS of the run directory (`dirname(root)`), siblings of the clone — not the run directory itself, which holds the clone and would fail profile.ts's pathsProblem (the root must be apart from the record). run.ts clones to `<dir>/clone` and checks the review out at `<dir>/review`. */
export function sessionPaths(ctx: ExecCtx, root: string, role: "worker" | "review"): SessionPaths {
  const dir = dirname(root);
  return {
    install: ctx.install, bun: ctx.bun, git: ctx.devGit, root,
    tmp: role === "worker" ? ctx.workerTmp : ctx.reviewTmp,
    record: join(dir, "record"), configDir: join(dir, "config"),
    keyFile: ctx.keyFile, gitConfig: ctx.gitConfig, home: ctx.home, nodeDir: join(dir, "node"),
  };
}

/** One session seam (run.ts's runWorker/runReview): build the SessionSpec (via sessionPaths), make its record and config directories, and run it on the pinned Claude Code. */
function makeRunSession(ctx: ExecCtx, role: "worker" | "review"): RunSession {
  return async (req: SessionRequest) => {
    const paths = sessionPaths(ctx, req.root, role);
    mkdirSync(paths.record, { recursive: true, mode: 0o700 });
    ensureConfigDir(ctx, paths.configDir);
    const limits = sessionLimitsFor(req);
    return runSession({
      role, paths, limits, pinned: ctx.pinned, prompt: req.prompt,
      settings: settingsText(role, paths), timeLimitMs: req.timeLimitMs,
      user: ctx.user, uid: ctx.uid, ...(req.resume === undefined ? {} : { resume: req.resume }),
    }, REAL_DEPS);
  };
}

/** Assemble the real RunDeps for a run: the runner's own git for the bare repo, the two session seams, the worker's temp directory, the house commitlint, the session hook's secret scanner, this host's paths, names and user name, and the clock. Exported for the self-check, which reads what it hands on; it starts nothing. */
export function runDepsFor(ctx: ExecCtx, scanSecrets: ScanSecrets): RunDeps {
  return {
    git: ctx.runnerGit,
    install: bunInstaller(ctx.bun, ctx.installHome, ctx.installCache),
    suites: suitesRunner(ctx),
    runWorker: makeRunSession(ctx, "worker"),
    runReview: makeRunSession(ctx, "review"),
    workerTmp: ctx.workerTmp,
    commitlint: commitlintFor(ctx.install),
    scanSecrets,
    hostPaths: ctx.hostPaths,
    hostUser: ctx.user,
    hostNames: ctx.hostNames,
    now: () => new Date(),
  };
}

/** The run's deps with `mainNow` (SMD-5306), the App client's fetch of `main`, when the run publishes through a client that has one; else as they were. Exported for the self-check. */
export function withMainNow(deps: RunDeps, publish: LivePublish | undefined): RunDeps {
  const fetchMain = publish?.github.fetchMain;
  return fetchMain ? { ...deps, mainNow: () => fetchMain() } : deps;
}

/**
 * The container suites' seam (SMD-4998): podman found and answering, else said as not run (no machine up is no failure
 * of the run), then suites.ts `runSuites` with the runner's git, podman, the Linux cache and a name of the run's own.
 */
function suitesRunner(ctx: ExecCtx): RunDeps["suites"] {
  return async (req) => {
    const podman = findPodman();
    if (podman === null) return { kind: "not-run", why: `there is no podman at ${PODMAN_PATHS.join(", ")}` };
    const problem = podmanProblem(podman, ctx.home, undefined, req.hostUser, req.hostNames);
    if (problem) return { kind: "not-run", why: problem };
    return runSuites({ ...req, git: ctx.runnerGit, container: podmanRunner(podman, ctx.home), cacheDir: ctx.suitesCache, now: () => new Date(), name: `obr-suites-${randomHex(4)}`, home: ctx.home });
  };
}

/** The plan's word on the container suites (SMD-4998): podman there and answering, or what isn't. */
function suitesPlanLine(): string {
  const podman = findPodman();
  if (podman === null) return `not run — no podman at ${PODMAN_PATHS.join(", ")}: every PR body would say the container suites didn't run (this blocks nothing)`;
  const problem = podmanProblem(podman, homedir());
  return problem === null ? `podman at ${podman}, answering: all ${SUITES.length} container suites run after the gate` : `not run — ${problem} (this blocks nothing)`;
}

/** `--name value` or `--name=value`; a flag takes none; anything not in `known` is refused (tick.ts passes its own). Mirrors probes.ts/dry-run.ts. */
const KNOWN: Record<string, "value" | "flag"> = { "--ticket": "value", "--claude": "value", "--sha256": "value", "--version": "value", "--plan": "flag", "--execute": "flag", "--publish": "flag", "--rework": "flag", "--states": "flag", "--self-check": "flag", "--help": "flag" };
export function parseArgs(argv: string[], known: Record<string, "value" | "flag"> = KNOWN): Record<string, string | true> | { error: string } {
  return parseOptions(argv, known);
}

/** What `main` takes from its process, so a test drives it on stubs. The Linear client is built inside `main` from the key it reads, over this `fetch` (as dry-run.ts does), so a test stubs `fetch`, not the client. */
export type Io = {
  argv: string[];
  env: Record<string, string | undefined>;
  runnerDir: string;
  execArgv: string[];
  cwd: string;
  fetch: Fetch;
  git: GitRun;
  /** Bun.spawn's shape (dry-run.ts): the reads of GitHub and the main checkout a publish makes, before the claim and before the push. */
  spawnImpl: SpawnImpl;
  /** The runner's state directory, STATE_DIR (the bare repository, the probe stamp, the run records) unless the self-check gives its own. */
  stateDir?: string;
  /** The process table step 0 ends a dead run's leftovers through (reconcile.ts REAL_PROCESSES unless the self-check gives its own; cut 3b-3d). */
  processes?: ProcessDeps;
  /** The plan's word on the container suites (suitesPlanLine, which asks podman, unless the self-check gives its own; SMD-4998). */
  suitesPlan?: () => string;
  /** The run's machine, for step 0's fold and for --states (`loadMachine`: install.ts loadPackaged of run-machine.ts, unless the self-check gives its own; SMD-5374 PR 2). */
  loadMachine?: () => Promise<{ ok: true; module: RunMachine } | { ok: false; problem: string }>;
  /** Resolves once everything `out` was given has left the process: --states and --plan wait for it before the exit (a pipe's buffer; review pass 1, SMD-5579). The real one ends stdout (`processIo`), so `out` is not called after it; `err` may be. */
  outDone?: () => Promise<void>;
  /**
   * A rework round's stand-ins, only the self-check's (live-round-check.ts; SMD-5327 PR 2d review pass 1), so a round
   * runs through `--execute --rework`'s own path offline: the App client's git and the remote it pushes to
   * (`ExecEnv.appGit`), the sessions' setup and deps (`ExecEnv.roundSessions`), a look at the bare repository's lock
   * once taken (`locked`), the waits between a round's tries (`ExecEnv.roundSleep`), and a look at git's HOME once
   * made (`home`, review pass 4). `processIo` gives none.
   */
  round?: RoundStandIns;
  out: (s: string) => void;
  err: (s: string) => void;
};

/** What `Io.round` stands in for a rework round run by hand (SMD-5327 PR 2d review pass 1): the self-check's alone. */
export type RoundStandIns = { appGit: AppGit; sessions: NonNullable<ExecEnv["roundSessions"]>; sleep?: ExecEnv["roundSleep"]; locked?: (lock: { release: () => void; held: () => boolean }) => void; home?: (dir: string) => void };

/**
 * The executor from its arguments to an exit code. The checks are dry-run.ts's (Bun's start, the risky environment, the
 * runner's private directory, the config and the keys), then the ticket is taken and the bare repo provisioned. --plan
 * prints and stops; --execute (its pinned Claude Code's flags checked before any request) runs step 0 under the lock
 * once the brain answers as stable's (exit 1 when it doesn't), refuses a ticket an earlier run still holds after it
 * (`heldAfterStepZero`) or that, read again once step 0 reported an earlier run of it, is closed, for a person, or
 * assigned or delegated (exit 1 when it can't be read; whether it is approved was asked before, SMD-5000 PR 2a), checks the probe stamp, assembles
 * the real deps, and runs liveRun. With --publish, the App
 * (`publishSetup`) is checked with the config, and before the claim the run's branch is looked for on GitHub and the
 * team's Linear git automation read: the run's branch already there or a branch in its way, a rule that moves a ticket
 * off In Progress when its PR opens, or one it can't read, refuses --execute, every reason at once, and is a NO line in
 * the plan. 0 on a plan or a run that started, 1 on a read failure or a run that couldn't start, 2 for anything refused.
 * --states is apart from all of that (`statesLook`, with its own exits): it is read after --self-check, --help and
 * Bun's start, and before the config, the keys and the ticket. --rework (SMD-5327 PR 2d) parts from the rest once the
 * config, the keys (its read token among them) and the board are read (`reworkIn`, with its own exits).
 * Every temporary directory it made is removed when it returns.
 */
export async function main(io: Io): Promise<number> {
  const made: string[] = [];
  try {
    return await mainIn(io, made);
  } finally {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  }
}

/** main's body; `made` collects the temporary directories it makes, for main to remove. */
async function mainIn(io: Io, made: string[]): Promise<number> {
  const refuse = (m: string): number => { io.err(`live-run: ${m}`); return 2; };
  const state = io.stateDir ?? STATE_DIR;
  const bareRepo = join(state, "repo.git");
  const opts = parseArgs(io.argv);
  if ("error" in opts) return refuse(String(opts.error));
  if (opts["--self-check"]) return (await import("./live-run-check.ts")).selfCheck();
  if (opts["--help"]) {
    io.out("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --ticket SMD-NNNN --claude <path> --sha256 <hex> --version <x.y.z> [--plan | --execute] [--publish]\nbun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --ticket SMD-NNNN --claude <path> --sha256 <hex> --version <x.y.z> (--plan | --execute) --rework\n  (--execute --rework runs step 0 as a publishing tick's: it may retry another ticket's owed publish and open that ticket's draft PR)\nbun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --states");
    return 0;
  }
  const flags = startFlagsProblem(io.execArgv);
  if (flags) return refuse(flags);
  // --states is a look of its own, at the records alone: it takes no ticket, and no option of a run.
  if (opts["--states"]) {
    const others = Object.keys(opts).filter((k) => k !== "--states");
    if (others.length) return refuse(`--states takes no other option (${others.join(", ")} given): it lists every run record as step 0 and the run's machine read it, and starts nothing`);
    return statesLook(io, state);
  }
  if (opts["--plan"] && opts["--execute"]) return refuse("--plan and --execute are exclusive");
  const mode = opts["--execute"] ? "execute" : "plan";
  const publishing = opts["--publish"] === true;
  // A rework round run by hand (SMD-5327 PR 2d): it brings the App's wiring and the read token with it, and pushes to
  // its PR, never a new one, so --publish beside it is refused; and it names its mode, since its look and its run differ.
  const reworking = opts["--rework"] === true;
  if (reworking && publishing) return refuse("--publish isn't taken beside --rework: a round brings the App's wiring and the read token with it, and pushes to its published run's PR, never a new one");
  if (reworking && !opts["--plan"] && !opts["--execute"]) return refuse("--rework needs --plan (a read-only look at the round, no step 0) or --execute (step 0, then the round)");
  // --execute's pinned Claude Code, as given: checked before any request (the file, the key and the stamp come later).
  const claudeOpt = opts["--claude"], sha256 = opts["--sha256"], version = opts["--version"];
  const pinnedNeeded = "--execute needs --claude <path> --sha256 <hex> --version <x.y.z> (the pinned Claude Code)";
  if (mode === "execute") {
    if (typeof claudeOpt !== "string" || typeof sha256 !== "string" || typeof version !== "string") return refuse(pinnedNeeded);
    if (!/^[0-9a-f]{64}$/.test(sha256)) return refuse("--sha256 must be 64 hex characters");
  }
  const ticketId = opts["--ticket"];
  if (typeof ticketId !== "string") return refuse("--ticket SMD-NNNN is required (a team key and a number)");
  if (!TICKET_ID.test(ticketId)) return refuse(`--ticket ${ticketId} is not a team key and a number`);

  const load = loadRunner(io, publishing || reworking);
  if (!load.ok) return refuse(load.problem);
  const loaded = load.loaded;
  const { cfg, setup, gql, mask } = loaded;
  if (reworking && !loaded.githubToken) return refuse(`--rework needs the runner's read token at ${join(io.runnerDir, KEY_FILES.github)}: a round reads its PR's feedback through GitHub's GraphQL API, which needs one`);

  // The ticket's row, read whether it is approved or not, so a plan says why not; then the approvals (SMD-5000 PR 2a).
  // Approvals that can't be read refuse an execute in takeTicket, and a plan says so.
  let board: Board;
  try {
    board = await readBoard(gql, cfg, [ticketId]);
  } catch (e) {
    io.err(`live-run: reading the board failed: ${mask((e as Error).message)}`);
    return 1;
  }
  if (reworking) return reworkIn(io, made, { state, bareRepo, loaded, board, mode, ticketId, claude: { path: claudeOpt, sha256, version } });
  const approvals = await readApprovalFacts(loaded.safeFetch, cfg, loaded.brainKey, state);

  // git runs with an empty HOME of its own (gitEnv), the push's too: made only once a publish's reads before the claim
  // are reached, under the OS's temp directory, as dry-run.ts makes its own (git needs no short path, and shortTmp's
  // `/private/tmp` is macOS's alone).
  // Kept in an object, so what the closure sets is what is read after it (a narrowed `let` would read as null).
  const git: { home: string | null; run: Runner | null } = { home: null, run: null };
  const makeGitRun = (): Runner => {
    const home = mkdtempSync(join(tmpdir(), "agent-runner-git-"));
    made.push(home);
    git.home = home;
    git.run = spawner(home, io.spawnImpl);
    return git.run;
  };
  const took = await takeTicket({ loaded, board, approvals, makeGitRun: setup?.ok ? makeGitRun : null }, ticketId, mode);
  if (!took.ok) { io.err(`live-run: ${took.message}`); return took.code; }
  const { built, branch, approved, publishLines } = took.taken;

  // The plan's podman question (up to 30 s when its machine hangs) is asked before the bare repository's lock is taken.
  const suitesLine = mode === "plan" ? (io.suitesPlan ?? suitesPlanLine)() : "";

  // Both modes hold the bare repository from here to their end (lockBareRepo): --execute for its whole run, --plan
  // while it reads and fetches. Released when main returns, or by --plan before it waits for its output (SMD-5579);
  // the kernel drops it if the process ends first.
  const held = holdBare(io, bareRepo, cfg.mainCheckout, mode, mask);
  if (!held.ok) {
    // A plan stopped at the fetch still says what its publish reads found.
    if (held.code === 1 && mode === "plan" && publishLines.length) io.out(mask(publishLines.join("\n")));
    io.err(`live-run: ${held.message}`);
    return held.code;
  }
  const { lock, bare } = held;
  try {

    if (mode === "plan") {
      const t = built;
      const bot = runBot(cfg);
      io.out(mask([
        `A run would take ${t.identifier} — "${t.title}"`,
        `  approval: ${approved.approval ? approvalLine(approved.approval) : `NO — ${approved.reasons.join("; ")}`}`,
        `  branch:   ${branch}`,
        `  base:     ${bare.base} (the main checkout's origin/main, fetched into ${bareRepo})`,
        `  bot:      ${bot.name} <${bot.email}>${bot.app ? " (the GitHub App's bot user)" : cfg.githubAppSlug ? " (placeholder: the config gives no githubAppBotUserId)" : " (placeholder: the config names no GitHub App)"}`,
        `  Verify:   ${t.verify.length} item(s)${t.verify.length ? `\n${t.verify.map((v, i) => `    ${i + 1}. ${v}`).join("\n")}` : ""}`,
        `  names:    ${t.named.length ? t.named.join(", ") : "(none)"}`,
        `  stable:   ${cfg.restUrl}`,
        // The spending limits a run and the day are held to, config.json's when it sets them (SMD-4963).
        `  limits:   ${limitsText(cfg.limits)}${isDefaultLimits(cfg.limits) ? " (the defaults)" : " (set in config.json)"}`,
        // A limit at ten times its default or more is used, and said here before a run is tried
        // (gates.ts limitsWarnings).
        ...limitsWarnings(cfg.limits).map((w) => `  limits:   high: ${w}`),
        // The hours the schedule's ticks start a run in (SMD-4962). A run started by hand asks no gate, these among them.
        `  hours:    a tick starts one on ${hoursText(cfg.hours)}${isDefaultHours(cfg.hours) ? " (the default)" : " (set in config.json)"}`,
        ...(await runsOnLines(io, state, bareRepo, bare.base, typeof version === "string" ? version : "", suitesLine, "a run's")),
        ...publishLines,
        ...openRunLines(state, io.runnerDir),
        "",
        `--plan only: no session, no claim, no Linear write, no spend, no sweep (the bare repo's one write is the fetch of main). --execute claims, runs the sessions (~${usd(cfg.limits.workerUsd + cfg.limits.reviewUsd)}) and hands back; ${publishing ? (publishLines.some((l) => l.includes(" NO — ")) ? "with --publish, it would be refused until what is marked NO above is put right." : "with --publish, a run that passes the gate pushes its branch and opens a draft PR instead, keeping its claim.") : "no PR (--publish publishes)."}`,
      ].join("\n")));
      // The plan prints the ticket's Verify items and named ids whole, and neither their count nor their length has
      // a bound: its output is waited for before the exit (SMD-5579). (Its open runs are one line of ten at most.)
      // The bare repository is let go first (a release is safe twice), so a reader that never reads holds the
      // plan's exit, not a tick's run. Nothing goes to `out` after the wait: a pipe, a terminal or a socket would
      // drop it silently, exit 0 (review pass 2).
      lock.release();
      await io.outDone?.();
      return 0;
    }

    // --execute: the real run (the ticket is approved, checked above), only with the pinned Claude Code (its flags
    // checked before any request; checked again here for their types).
    if (typeof claudeOpt !== "string" || typeof sha256 !== "string" || typeof version !== "string") return refuse(pinnedNeeded);
    let claudePath: string;
    try { claudePath = realpathSync(claudeOpt); } catch { return refuse(`--claude ${claudeOpt} doesn't resolve to a file`); }
    const env = await execEnv({ io, state, bareRepo, base: bare.base, loaded, board, claudePath, sha256, version, gitHome: git.home, gitRun: git.run });

    // Step 0 (cut 3b-3d), then this run, on the ticket taken above.
    const zero = await stepZero(env);
    if (!zero.ok) { io.err(`live-run: ${zero.message}`); return 1; }
    const ran = await runTaken(env, took.taken, zero.zero);
    if (ran.kind === "refused") { io.err(`live-run: ${ran.message}`); return ran.code; }
    return exitOf(ran.result.stage);
  } finally {
    lock.release();
  }
}

/**
 * The bare repository held (`lockBareRepo`) and `ensureBareRepo` run, for --plan (no sweep, nothing made) or
 * --execute, the sweep said at once: --execute's later checks (the flags, the key, the probe stamp) may refuse, and the
 * sweep is not undone. A lock refused is code 2; a repository that can't be made, swept or fetched code 1, the lock let
 * go. The caller releases the lock it is handed.
 */
function holdBare(io: Io, bareRepo: string, mainCheckout: string, mode: "plan" | "execute", mask: (t: string) => string): { ok: true; lock: { release: () => void; held: () => boolean }; bare: { base: string; swept: number } } | { ok: false; code: 1 | 2; message: string } {
  const lock = lockBareRepo(bareRepo);
  if (!lock.ok) return { ok: false, code: 2, message: lock.problem };
  const bare = ensureBareRepo(io.git, bareRepo, mainCheckout, mode === "execute");
  if (!bare.ok) {
    lock.release();
    return { ok: false, code: 1, message: mask(bare.problem) };
  }
  if (bare.swept) io.out(`live-run: ${bare.swept} stray ref(s) deleted from ${bareRepo}, and the objects only they reached pruned (SMD-4574)`);
  return { ok: true, lock, bare };
}

/**
 * --plan's lines on what a run, or a round (SMD-5327 PR 2d), runs on: the install's commit and the pinned version, as
 * its record keeps them (SMD-5250; `whose` names the record); what the probe stamp makes of its binary, its install and
 * the host (SMD-4491); the install's packages; main's CLAUDE.md, which an execute reads before its sessions (SMD-5562
 * review pass 2); and the container suites (`suites`, the podman line), which every gated run runs: a podman missing
 * or down is said here, before a PR body says it.
 */
async function runsOnLines(io: Io, state: string, bareRepo: string, base: string, version: string, suites: string, whose: string): Promise<string[]> {
  const runsOn = runnerFor(io.git, installDir(), version);
  return [
    `  runner:   ${runsOn.problem !== null ? `${runsOn.problem}, so ${whose} record would keep it as null` : `the install at ${runsOn.runner.commit}`}; Claude Code ${version ? `${shownText(version, 40)} pinned (--version)` : "pinned: no --version given (the stamp's is below)"}`,
    ...stampReport(state, installDir(), await hostNow()).lines.map((l) => `  stamp:    ${l.ok ? "" : "NO — "}${l.text}`),
    ((held) => `  packages: ${held.ok ? "" : "NO — "}${held.text}`)(packagesLine(io.git, state, installDir())),
    ((said) => `  CLAUDE.md: ${said === null ? "imports no file: the sessions may load it" : `NO — ${said}`}`)(baseClaudeProblem(io.git, bareRepo, base)),
    `  suites:   ${suites}`,
  ];
}

// ── The execute path, shared with the schedule's tick (cut 3c-2a) ───────────────────────────────────────────────

/** The board as readBoard answers it (facts.ts `Board`), for the modules that take it from here. */
export type { Board };

/** What a run loads before any request: the config, the keys, the App when it publishes, and the readers over them. */
export type Loaded = {
  cfg: Config;
  brainKey: string;
  githubToken: string | null;
  /** Why the read token couldn't be read, when it was read leniently (the schedule's tick without a publish); else null. */
  githubTokenProblem: string | null;
  setup: { ok: true; setup: PublishSetup } | null;
  safeFetch: Fetch;
  gql: Gql;
  /** Masks every value the keys could take: a read's answer or a reader's error must never carry a key (dry-run.ts). */
  mask: (text: string) => string;
};

/**
 * The checks before any request, dry-run.ts's: the risky environment, the runner's private directory, the config and
 * the keys, the REST URL, and with a publish the App (`publishSetup`). A problem is a refusal's words. The optional read
 * token raises GitHub's limit: `--execute` reads it only to publish (`readGithubToken` true), and a token that can't be
 * read refuses; the schedule's tick reads it on every tick, leniently without a publish ("lenient": one that can't be
 * read is said in `githubTokenProblem`, and the tick goes on without it, cut 3c-2b review pass 3).
 */
export function loadRunner(io: Pick<Io, "env" | "runnerDir" | "fetch">, publishing: boolean, readGithubToken: boolean | "lenient" = publishing): { ok: true; loaded: Loaded } | { ok: false; problem: string } {
  const risky = riskyEnv(io.env);
  if (risky.length) return { ok: false, problem: `the environment sets ${risky.join(", ")}: unset it for the run` };
  const dirProblem = privateDirProblem(io.runnerDir);
  if (dirProblem) return { ok: false, problem: dirProblem };
  const configPath = join(io.runnerDir, "config.json");
  let cfg: Config;
  let brainKey: string | null;
  let linearKey: string | null;
  let githubToken: string | null = null;
  let githubTokenProblem: string | null = null;
  try {
    const text = readOwnedFile(configPath, false);
    if (text === null) return { ok: false, problem: `no config at ${configPath}` };
    const parsed = parseConfig(text, homedir());
    if ("error" in parsed) return { ok: false, problem: `${configPath}: ${parsed.error}` };
    cfg = parsed;
    brainKey = readKey(io.runnerDir, "brain");
    linearKey = readKey(io.runnerDir, "linear");
    if (readGithubToken === "lenient") {
      // A read token the tick doesn't need: one that can't be read is kept for the tick to say, and it goes on without it.
      try {
        githubToken = readKey(io.runnerDir, "github");
      } catch (e) {
        githubTokenProblem = (e as Error).message;
      }
    } else githubToken = readGithubToken ? readKey(io.runnerDir, "github") : null;
  } catch (e) {
    return { ok: false, problem: (e as Error).message };
  }
  if (!cfg.restUrl) return { ok: false, problem: "config has no restUrl: stable's /api must be reachable for a claim" };
  if (!brainKey) return { ok: false, problem: `there is no brain key at ${join(io.runnerDir, KEY_FILES.brain)}` };
  if (!linearKey) return { ok: false, problem: `there is no Linear key at ${join(io.runnerDir, KEY_FILES.linear)}` };
  const setup = publishing ? publishSetup(cfg, io.runnerDir) : null;
  if (setup && !setup.ok) return { ok: false, problem: setup.problem };
  const safeFetch = noRedirect(io.fetch);
  const gql = markedLinear(linearClient(linearKey, safeFetch, { timeoutMs: TIME_LIMITS.linear }));
  return { ok: true, loaded: { cfg, brainKey, githubToken, githubTokenProblem, setup, safeFetch, gql, mask: masker([linearKey, brainKey, githubToken]) } };
}

/**
 * A ticket taken for a run: its brief, its branch, the approval it passed on or why none counts (SMD-5000 PR 2a), --plan's lines for a publish's
 * reads before the claim, the mode it was taken in, and whether a publish's reads were made and found nothing in its
 * way. `runTaken` runs only a ticket taken to execute, and with a publish only one whose reads were made (review
 * pass 1).
 */
export type Taken = { built: BriefTicket; branch: string; approved: { reasons: string[]; approval: TicketApproval | null }; publishLines: string[]; mode: "plan" | "execute"; publishReads: boolean };

/**
 * Takes `ticketId` from the board: it must be on it, pass the approval check to execute (select.ts `approvalVerdict`, over
 * the approvals the caller read), and its full fields must brief
 * cleanly (`ticketFor`). With a publish, it makes the reads before the claim (`readsBeforeClaim`) over the git
 * `makeGitRun` makes, called only once they are reached, so a ticket refused before them makes no git home. To execute,
 * what those reads find in the way is refused, every reason at once, and so is a publish with no git to read with; to
 * plan, each is a NO line. A refusal is code 2, and a read that fails code 1, saying whether Linear's rate limit
 * (`limited`) or Linear refusing (`answered`) failed it. Each says its `scope`: this ticket alone, or the run (what
 * every run would meet: the team's rules, a branch in the way of every run branch, no git).
 */
export async function takeTicket(a: { loaded: Loaded; board: Board; approvals: ApprovalFacts; makeGitRun: (() => Runner) | null }, ticketId: string, mode: "plan" | "execute"): Promise<{ ok: true; taken: Taken } | { ok: false; code: 1 | 2; message: string; scope: "ticket" | "run"; limited?: boolean; answered?: boolean }> {
  const { cfg, gql, mask, setup } = a.loaded;
  const row = a.board.tickets.find((t) => t.identifier === ticketId);
  if (!row) return { ok: false, code: 2, message: `${ticketId} is not on the board (team ${cfg.team}, initiative, open states). Only an open ticket of the board can be taken.`, scope: "ticket" };
  const approved = approvalVerdict(row, a.approvals);
  // Approvals that can't be read are a read that failed, as Linear's are (code 1), and about every run, not this ticket.
  if (mode === "execute" && "unreadable" in a.approvals.read) return { ok: false, code: 1, message: `the approvals can't be read: ${a.approvals.read.unreadable}`, scope: "run" };
  if (mode === "execute" && approved.approval === null) return { ok: false, code: 2, message: `${ticketId} has no approval the runner counts, so it isn't taken: ${approved.reasons.join("; ")}`, scope: "ticket" };
  const built = await ticketFor(gql, row);
  if (!built.ok) return { ok: false, code: 2, message: mask(built.problem), scope: "ticket" };
  const branch = branchFor(built.ticket.identifier, built.ticket.title);
  const publishLines: string[] = [];
  let publishReads = false;
  if (setup?.ok) {
    if (a.makeGitRun === null) {
      if (mode === "execute") return { ok: false, code: 2, message: "a publish needs git to make its reads before the claim, and none was given", scope: "run" };
      publishLines.push("  publish:  NO — no git was given to make a publish's reads before the claim");
    } else {
      const before = await readsBeforeClaim(a.makeGitRun(), gql, cfg, branch, setup.setup.app);
      if ("failed" in before) {
        if (mode === "execute") return { ok: false, code: 1, message: `a read before the claim failed: ${mask(before.failed)}`, scope: "run", limited: before.limited, answered: before.answered };
        publishLines.push(`  publish:  NO — a read before the claim failed: ${before.failed}`);
      } else {
        if (mode === "execute" && before.refused.length) return { ok: false, code: 2, message: mask(before.refused.join("; and ")), scope: before.wide ? "run" : "ticket" };
        publishLines.push(...before.lines);
        publishReads = before.refused.length === 0;
      }
    }
  }
  return { ok: true, taken: { built: built.ticket, branch, approved, publishLines, mode, publishReads } };
}

/**
 * A run's environment once the bare repository is held and the pinned Claude Code resolved: what step 0 and the run
 * share.
 */
export type ExecEnv = {
  io: Io;
  state: string;
  bareRepo: string;
  /** The base commit, `main` as ensureBareRepo fetched it. */
  base: string;
  loaded: Loaded;
  board: Board;
  claudePath: string;
  sha256: string;
  version: string;
  scanSecrets: ScanSecrets;
  /** The publish's wiring (cut 3b-2b-2), only with a publish. */
  publish?: LivePublish;
  /** git's empty HOME for the publish, only with a publish. */
  gitHome: string | null;
  /**
   * git over that HOME, only with a publish. The tick makes both before step 0, which needs the publish's wiring,
   * and hands this to `takeTicket` (with `const run = env.gitRun`, `makeGitRun: run ? () => run : null`), so its reads
   * and the push are one git.
   */
  gitRun: Runner | null;
  /** The checkout the run starts from: installDir(), unless a self-check gives a fixture's. */
  install?: string;
  /**
   * git for a rework round's App client and the remote it pushes to (live-round.ts `roundClient`): only the self-check
   * gives one, a local "GitHub"; otherwise the client spawns git itself (github.ts `realGitSpawn`) and pushes to this
   * repo on GitHub (SMD-5327 PR 2d).
   */
  appGit?: AppGit;
  /**
   * In place of `sessionSetup` and `runDepsFor` for a rework round (`runRework`; SMD-5327 PR 2d review pass 1): only the
   * self-check gives one (`Io.round`), its sessions, installs and suites stood in. Otherwise `roundSessions` makes them.
   */
  roundSessions?: (env: ExecEnv) => Promise<RoundSessions | { ok: false; message: string }>;
  /** The waits between a round's tries before its push (round-push.ts `RoundPushDeps.sleep`): only the self-check gives one (`Io.round`), so a try that fails costs it no real minutes. */
  roundSleep?: (ms: number) => Promise<void>;
};

/** What a round's sessions run with (`runRework`): the run's deps, the bot they commit as, what the run runs on (and what is said of it), and `done`, which removes what was made for them. */
export type RoundSessions = { ok: true; deps: RunDeps; bot: { name: string; email: string }; runner: { commit: string | null; pinned: string }; said: string | null; done: () => void };

/**
 * The run's environment: the hook's secret scanner, which the gate and the PR body read, and with a publish its wiring
 * (the App's client, pushing from the bare repository with git's own empty HOME, and the reads before a publish over
 * the selection's readers). Built before step 0, which is handed the publish's wiring for an owed publish's retry.
 */
export async function execEnv(a: Omit<ExecEnv, "scanSecrets" | "publish">): Promise<ExecEnv> {
  // @ts-expect-error — session-capture.mjs is plain JavaScript with no type declarations; its scanForSecrets shape is asserted here.
  const hook = (await import("../../recipes/session-capture-hook/session-capture.mjs")) as { scanForSecrets: (t: string) => { reason: string }[] };
  const scanSecrets: ScanSecrets = (text) => hook.scanForSecrets(text).map((f) => f.reason);
  const { setup, safeFetch, brainKey, githubToken, gql, cfg } = a.loaded;
  const publish = setup?.ok && a.gitHome !== null && a.gitRun !== null ? livePublishFor(setup.setup, { run: a.gitRun, fetch: safeFetch, brainKey, githubToken, gql, cfg }, a.bareRepo, a.gitHome, scanSecrets) : undefined;
  return { ...a, scanSecrets, ...(publish ? { publish } : {}) };
}

/**
 * Step 0 (cut 3b-3d; docs, "A run, step by step"): under the lock, once `GET /v1/brain` answers as stable's, the
 * runner's own open runs reconciled, before any run's own checks and its claim. Each run it settles or leaves owed is
 * said, shown printable (a run's directory, a record's ticket and Linear's state names reach these lines). A brain
 * that isn't ready starts neither step 0 nor a run, and neither does a publishing run without the publish's wiring.
 * The run's machine is loaded once, before the reconcile, and reads each record beside it (SMD-5374 PR 2): its
 * lines come after step 0's own (reconcile.ts `machineLines`), and one that can't be loaded is a line and no more.
 */
export async function stepZero(env: ExecEnv): Promise<{ ok: true; zero: ReconcileResult } | { ok: false; message: string }> {
  const { io, state, bareRepo, loaded, board, claudePath, publish, gitHome } = env;
  const { cfg, brainKey, githubToken, setup, safeFetch, gql, mask } = loaded;
  // A publishing run's step 0 needs the publish's wiring to retry an owed publish and settle a published run: without
  // it those would be held, unsaid, at every tick (review pass 2).
  if (setup?.ok && !publish) return { ok: false, message: "the run is asked to publish, and the publish's wiring is missing (execEnv was given no git home), so step 0 would hold every published run: neither step 0 nor a run starts" };
  const ready = await brainReady(safeFetch, cfg, brainKey);
  if (!ready.ok) return { ok: false, message: `the brain isn't ready, so neither step 0 nor a run starts: ${mask(ready.detail)}` };
  const zeroPublish: StepZeroPublish | undefined = publish && setup?.ok && gitHome !== null ? { setup: setup.setup, live: publish, githubToken, bareRepo, home: gitHome } : undefined;
  // The run's machine, asked for once a tick: step 0 folds each record it reads beside its own reading, and says how
  // many it folded, then the differences. One that can't be loaded (the install's packages don't hold) is said too,
  // and step 0 goes on alone.
  const machine = await loadMachine(io, state);
  const zero = await reconcile(stepZeroDeps({
    state, runnerDir: io.runnerDir, claude: stepZeroClaudes(state, claudePath), fetch: safeFetch, brainKey, cfg, gql,
    readyLabelId: board.readyLabelId, handedBackLabelId: board.handedBackLabelId, processes: io.processes ?? REAL_PROCESSES(),
    ...(zeroPublish ? { publish: zeroPublish } : {}),
    ...(machine.ok ? { fold: machine.module.project } : {}),
  }));
  // Step 0's own lines first, as they always were; the machine's after them, so no line of step 0's own is moved or
  // left out for one of them. The machine's lines are handed the mask as well: they cut a run's name and its ticket,
  // and a key that was cut is no key to the mask of the whole (reconcile.ts `differLines`).
  const zeroLines = reconcileLines(zero);
  const beside = machine.ok ? machineLines(zero, mask) : [`the run's machine isn't loaded this tick, so step 0 reads each record alone: ${machine.problem}`];
  io.out(mask([...(zeroLines.length ? zeroLines : ["no open run records"]), ...beside].map((l) => `step 0: ${shownText(l, 2000)}`).join("\n")));
  return { ok: true, zero };
}

/**
 * The run on a taken ticket, after step 0. It runs only a ticket taken to execute, and with a publish only one whose
 * reads before the claim were made and whose wiring is there. It goes on only if nothing of an earlier run holds the
 * ticket (`heldAfterStepZero`, cut 3b-3d review passes 1 to 4), and, when step 0 reported any other unfinished run of
 * it, if the ticket, read again (its board read is from before step 0), is still open, not for a person, and assigned
 * and delegated to no one (its approval held to that run by takeTicket, SMD-5000 PR 2a): an owed comment or branch deletion alone holds nothing, once a person
 * has put the ticket back. Then the Anthropic key and the developer git, the probe stamp (layer 5: a real session
 * starts only under a stamp that covers this Claude Code, host and install), the bot identity, and `liveRun`. A
 * refusal is code 2, or code 1 when the ticket can't be read again (`limited` or `answered` when Linear's rate limit or
 * its refusal kept it unread), and says its `scope`; a run says how it went.
 */
export async function runTaken(env: ExecEnv, taken: Taken, zero: ReconcileResult): Promise<{ kind: "refused"; code: 1 | 2; message: string; scope: "ticket" | "run"; limited?: boolean; answered?: boolean } | { kind: "ran"; result: LiveResult }> {
  const { io, state, bareRepo, base, loaded, board, scanSecrets, publish } = env;
  const { cfg, brainKey, safeFetch, gql, mask } = loaded;
  // `scope` says whether a refusal is about this ticket alone (another candidate may go on) or about the run itself
  // (the key, the stamp, the pieces: every candidate would meet it). The tick reads it (cut 3c-2b review pass 1).
  const refuse = (message: string, scope: "ticket" | "run" = "run") => ({ kind: "refused" as const, code: 2 as const, message, scope });
  const { built, branch } = taken;
  const id = built.identifier;
  // What takeTicket and execEnv vouch for, checked here, since a caller other than main (the tick) builds them apart.
  if (taken.mode !== "execute") return refuse(`${id} was taken to plan, not to execute: no run on it`);
  if (loaded.setup?.ok && !publish) return refuse("the run is asked to publish, and the publish's wiring is missing (execEnv was given no git home)");
  if (publish && !taken.publishReads) return refuse(`a publish's reads before the claim weren't made for ${id}, or found something in its way: no run on it`);
  const heldBy = heldAfterStepZero(state, io.runnerDir, id, zero);
  // A claim token that can't be read holds every run, not this ticket alone (cut 3c-2b review pass 2).
  if (heldBy) return refuse(heldBy, listTokens(claimsDir(io.runnerDir)).unreadable.length ? "run" : "ticket");
  const mine = zero.reports.filter((p) => p.ticket === id && p.kind !== "finished");
  if (mine.length) {
    const again = await ticketNow(gql, id);
    // Gone (deleted, moved to another team) is Linear's answer, about this ticket alone; a rate limit or Linear refusing
    // is said apart (cut 3c-2b review passes 3, 4).
    if (!again.ok && again.gone) return refuse(`step 0 reported an earlier run of ${id}, and ${id} is gone from Linear now (${mask(again.detail)}): this run doesn't go on it`, "ticket");
    if (!again.ok) return { kind: "refused", code: 1, message: `step 0 reported an earlier run of ${id}, and ${id} couldn't be read again after it (${mask(again.detail)}): no run this tick`, scope: "ticket", ...(again.limited ? { limited: true } : {}), ...(again.answered ? { answered: true } : {}) };
    // Whether it is still approved is not asked again here: takeTicket held it to the approval check with the earlier run
    // in the records, which counts while unended (approvals.ts lastRuns), so an approval older than that run let nothing
    // through (SMD-5000 PR 2a).
    const why = SETTLED_STATE_TYPES.includes(again.state.type) ? `it is ${shownText(again.state.name, 40)} now` : again.labelIds.includes(board.handedBackLabelId) ? "it is labelled for a person" : again.assignee || again.delegate ? "it is assigned or delegated to someone now" : null;
    if (why) return refuse(`step 0 reported an earlier run of ${id} (${mine.map((p) => `${shownText(p.run, 60)}, ${p.kind}`).join("; ")}), and ${why}: this run doesn't go on it`, "ticket");
  }

  const pre = await sessionSetup(env);
  if (!pre.ok) return refuse(pre.message);
  const { ctx, bot, runsOn } = pre;
  // A run asked to publish reads `main` as GitHub has it once its gate passes, through the App (SMD-5306): its commits
  // are put on it when its workflow files differ from the gated commit's, which GitHub would otherwise refuse to push.
  const deps = withMainNow(runDepsFor(ctx, scanSecrets), publish);
  if (runsOn.said !== null) io.out(mask(runsOn.said));
  const runInput = runInputFor({ state, ticket: built, base, bareRepo, bot, cfg, deps, runner: runsOn.runner });
  const liveDeps = liveDepsFor({ fetch: safeFetch, gql, brainKey, runnerDir: io.runnerDir, readyLabelId: board.readyLabelId, handedBackLabelId: board.handedBackLabelId, run, ...(publish ? { publish } : {}) });

  io.out(mask(`live-run: executing ${id} on ${branch}, base ${base}. Claiming on ${cfg.restUrl}, then the worker and review sessions (up to ~${usd(cfg.limits.workerUsd + cfg.limits.reviewUsd)}). ${publish ? `A run that passes the gate is published: its branch pushed and a draft PR opened into ${PUBLISH_BASE}.` : "No PR: --publish publishes."}`));
  let result: LiveResult;
  try {
    result = await liveRun({ ...claimFactsFor(ctx.user, branch), runInput, cfg, deps: liveDeps });
  } finally {
    rmSync(ctx.workerTmp, { recursive: true, force: true });
    rmSync(ctx.reviewTmp, { recursive: true, force: true });
  }
  io.out(mask(`live-run: ${result.stage} — outcome ${outcomeWords(result)}, claim ${result.claimId ?? "none"}, released ${result.released}, handed-back ${result.handedBack}, commented ${result.commented}. ${result.detail}`));
  if (result.owed.length) io.out(mask(`owed (step 0 would retry): ${result.owed.join("; ")}`));
  if (result.notes.length) io.out(mask(`notes: ${result.notes.join("; ")}`));
  if (result.prUrl !== null) io.out(mask(`draft PR: ${result.prUrl}`));
  return { kind: "ran", result };
}

/**
 * The checks and the context every session-running path shares (`runTaken`, `runRework`): the Anthropic key, owner-only;
 * the install's packages (install.ts `runPackagesProblem`); main's CLAUDE.md, the sessions' user memory, read from the
 * bare repository's `main` as a first run reads it (`baseClaudeProblem`); the developer git; the probe stamp (layer 5:
 * a real session starts only under a stamp that covers this Claude Code, host and install); the bot identity written;
 * then the run's two temp directories and its ExecCtx, and what it runs on (`runnerFor`). The caller removes
 * `ctx.workerTmp` and `ctx.reviewTmp` when it is done. A problem is a refusal's words.
 */
async function sessionSetup(env: ExecEnv): Promise<{ ok: true; ctx: ExecCtx; bot: ReturnType<typeof runBot>; runsOn: ReturnType<typeof runnerFor> } | { ok: false; message: string }> {
  const { io, state, bareRepo, base, loaded, claudePath, sha256, version } = env;
  const { cfg } = loaded;
  const no = (message: string) => ({ ok: false as const, message });
  const keyFile = join(io.runnerDir, "anthropic.key");
  let keyMode: number;
  try { keyMode = statSync(keyFile).mode; } catch { return no(`no Anthropic key at ${keyFile}`); }
  if ((keyMode & 0o077) !== 0) return no(`the Anthropic key must be owner-only (chmod 600): ${keyFile}`);
  // The install's run-time packages (SMD-5376): a run from the install starts only when git finds nothing under its
  // scripts/ other than committed, and its packages are the record's of what `setup.ts checkout` put. From another
  // checkout no record covers what it holds, and the stamp below says whether a run may start there at all
  // (install.ts runPackagesProblem). Read through the runner's git and from files, before the checks below that are
  // macOS's, so the self-check reaches it on Linux too.
  const install = env.install ?? installDir();
  const packagesProb = runPackagesProblem(io.git, state, install);
  if (packagesProb) return no(`the install's packages don't hold: ${packagesProb}`);
  // Main's CLAUDE.md, the sessions' user memory (SMD-5562): one that imports a file refuses the run itself, before
  // the claim. Read through the runner's git, before the checks below that are macOS's, so the self-check reaches it.
  const claudeProb = baseClaudeProblem(io.git, bareRepo, base);
  if (claudeProb) return no(claudeProb);
  const devGit = developerGit();
  if (devGit === null) return no("no git in the active developer directory (xcode-select -p)");

  // Any change to a profile file (probes.ts included) voids the stamp, so the maintainer re-runs the mock probes.
  const pinned: Pinned = { path: claudePath, sha256, version };
  let stamp: unknown;
  try { stamp = JSON.parse(readFileSync(join(state, STAMP_FILE), "utf8")); }
  catch { return no(`no probe stamp at ${join(state, STAMP_FILE)}: run the mock probes on this Claude Code first (bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/probes.ts --claude ${claudePath} --sha256 ${sha256} --version ${version})`); }
  const stampProb = stampProblem(stamp, pinned, await hostStamp(process.execPath, devGit), install, profileHashes(install), PROBES.map((p) => p.name));
  if (stampProb) return no(`the probe stamp doesn't cover this run: ${stampProb}`);

  // The bot identity the sessions commit with (GIT_CONFIG_GLOBAL); prepareClone also sets the clone's own.
  const bot = runBot(cfg);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const botConfig = writeBotConfig(state, bot);
  if ("problem" in botConfig) return no(botConfig.problem);

  const workerTmp = shortTmp();
  const reviewTmp = shortTmp();
  const ctx: ExecCtx = {
    install, bun: process.execPath, devGit, runnerGit: io.git,
    pinned, gitConfig: botConfig.path, keyFile, home: homedir(),
    user: userInfo().username, uid: process.getuid?.() ?? 0,
    bareRepo, base, workerTmp, reviewTmp, installCache: join(state, CACHE_DIR), installHome: join(state, HOME_DIR), suitesCache: join(state, LINUX_CACHE_DIR),
    hostPaths: hostPathsFor({ home: homedir(), state, runnerDir: io.runnerDir, install, mainCheckout: cfg.mainCheckout, bareRepo, tmps: [workerTmp, reviewTmp], tmpdir: tmpdir() }),
    hostNames: hostNamesOf(),
  };
  // What the run runs on, for its record (SMD-5250): an install whose commit can't be read runs all the same, said by the caller.
  return { ok: true, ctx, bot, runsOn: runnerFor(io.git, install, version) };
}

// ── A rework round run by hand (SMD-5327 PR 2d) ───────────────────────────────────────────────────────────────

/**
 * The round's reads (SMD-5327 PR 2d), made under the lock and, for --execute, after step 0, which may settle the
 * published run (a push not known to have landed, a claim lost): "nobody's work" for the named ticket (precheck.ts
 * `readWorkFacts`, the selection's reads, the ticket its one candidate), then the full rework rule over that ticket
 * alone (rework-reads.ts `readReworkTake`), then its full fields for the brief (`ticketFor`), and the round's take
 * (live-round.ts `roundTakeOf`), its read time the clock just after the rule read the PR. A refusal is code 2, a read
 * that failed code 1: one that throws among them, and Linear erroring on the ticket's text (review pass 1).
 */
export async function takeRound(a: { loaded: Loaded; board: Board; gitRun: Runner; state: string; runnerDir: string }, ticketId: string): Promise<{ ok: true; take: RoundTake; feedback: { comments: number; reviews: number; lines: number } } | { ok: false; code: 1 | 2; message: string }> {
  const { cfg, gql, safeFetch, brainKey, githubToken, mask } = a.loaded;
  let work: Awaited<ReturnType<typeof readWorkFacts>>;
  try {
    work = await readWorkFacts(cfg, { run: a.gitRun, fetch: safeFetch, brainKey, githubToken }, [ticketId]);
  } catch (e) {
    return { ok: false, code: 1, message: `reading the work on ${ticketId} failed: ${mask(String((e as Error)?.message ?? e))}` };
  }
  const sel = { readyLabelId: a.board.readyLabelId, handedBackLabelId: a.board.handedBackLabelId, initiativeId: a.board.initiativeId, work: work.facts, candidates: [ticketId], claimsNote: work.claimsNote };
  // A read that throws, the rule's or the ticket's text, is a read that failed, said masked (review pass 1): never an
  // unhandled rejection with no line of the runner's.
  const failed = (what: string, e: unknown) => ({ ok: false as const, code: 1 as const, message: `${what} failed: ${mask(String((e as Error)?.message ?? e))}` });
  let took: Awaited<ReturnType<typeof readReworkTake>>;
  try {
    took = await readReworkTake(cfg, { gql, fetch: safeFetch, keys: { brain: brainKey, github: githubToken }, state: a.state, runnerDir: a.runnerDir }, sel, ticketId);
  } catch (e) {
    return failed(`reading the round on ${ticketId}`, e);
  }
  const readAt = new Date().toISOString();
  if (!took.ok) return { ok: false, code: took.code, message: mask(took.message) };
  let built: Awaited<ReturnType<typeof ticketFor>>;
  try {
    built = await ticketFor(gql, took.take.row);
  } catch (e) {
    return failed(`reading ${ticketId}'s text for the brief`, e);
  }
  // Linear erroring is a read that failed (`failed`), a text the brief refuses a refusal.
  if (!built.ok) return { ok: false, code: built.failed ? 1 : 2, message: mask(built.problem) };
  return { ok: true, take: roundTakeOf(took.take, built.ticket, readAt), feedback: took.take.feedback };
}

/** --plan --rework's lines (SMD-5327 PR 2d): what the round would take and work on, read only. */
export function roundPlanLines(take: RoundTake, feedback: { comments: number; reviews: number; lines: number }, cfg: Config): string[] {
  const r = take.run;
  const n = (r.lastN ?? 0) + 1;
  return [
    `A rework round would take ${take.ticket.identifier} — "${take.ticket.title}"`,
    `  PR:       #${take.pr} from ${r.branch}, its published run ${r.run}, claim ${r.claimId}, at ${r.pushedHead} (the head the runner last pushed)`,
    `  round:    ${n}; ${r.rounds} of the ${cfg.limits.reworkRounds} limits.reworkRounds allows counted so far`,
    `  labels:   ${take.labels.pair === "ready" ? "agent-rework, with agent-ready as its publish left it" : "agent-rework, with agent-handed-back from step 0's relabel for a CI failure (a round that pushes puts agent-ready back)"}`,
    `  window:   after ${take.since} (${r.lastReadAt === null ? "the PR's opening" : "the last landed round's window's end"}), up to agent-rework's add at ${take.windowEnd}`,
    `  feedback: ${take.items.length} piece(s): ${feedback.comments} comment(s), ${feedback.reviews} review(s), ${feedback.lines} line comment(s)`,
  ];
}

/**
 * The run directories under `state`, a record read (`runs`) or not (`unreadable`), or null where they can't be told:
 * `runs/` not listed, which record.ts `listRuns` answers as none (`exists` false), never a throw (EACCES, EMFILE, EIO),
 * or a throw all the same (review pass 2).
 */
function runsNow(state: string): { runs: string[]; unreadable: string[] } | null {
  try {
    const l = listRuns(state);
    return l.exists ? { runs: l.runs, unreadable: l.unreadable } : null;
  } catch {
    return null;
  }
}

/**
 * Whether a throw in `runRework` came after the round's own record was made, from the run records before it and after:
 * `yes` where a record not there before reads; `unknown` where either list can't be told, or a directory not there
 * before holds a record that can't be read (a round's, perhaps); `no` otherwise (review pass 2).
 */
function roundBegan(before: { runs: string[]; unreadable: string[] } | null, after: { runs: string[]; unreadable: string[] } | null): "yes" | "unknown" | "no" {
  if (before === null || after === null) return "unknown";
  const was = new Set([...before.runs, ...before.unreadable]);
  if (after.runs.some((r) => !was.has(r))) return "yes";
  return after.unreadable.some((r) => !was.has(r)) ? "unknown" : "no";
}

/**
 * --rework (SMD-5327 PR 2d): the read token is checked by `mainIn`; then git's empty HOME for the App and the reads, the
 * bare repository's lock, `ensureBareRepo` (--plan sweeps nothing), and for --execute the run's environment and step 0;
 * then the round's reads (`takeRound`). --plan prints what the round would take (`roundPlanLines`) with a first run's
 * lines on what it runs on, and exits 0; --execute runs the round (`runRework`). Its step 0 is a publishing tick's, the
 * App's wiring loaded: it may retry another ticket's owed publish and open that ticket's draft PR, as the next tick
 * would anyway, where a plain --execute without --publish holds it ("Decided by the maintainer, 2026-12-30 (PR 2d)",
 * call 6). 0 once the round ran (whatever its end) or a plan was printed; 1 for a read that failed (the fetch of
 * `main` into the bare repository among them), step 0 that couldn't start, or a throw (nothing more written: step 0
 * settles a round that began; one that threw before its record was made started none, review pass 1; and where the
 * run records can't be read to tell, one may have, review pass 2); 2 for a refusal.
 */
async function reworkIn(io: Io, made: string[], a: { state: string; bareRepo: string; loaded: Loaded; board: Board; mode: "plan" | "execute"; ticketId: string; claude: { path: string | true | undefined; sha256: string | true | undefined; version: string | true | undefined } }): Promise<number> {
  const refuse = (m: string): number => { io.err(`live-run: ${m}`); return 2; };
  const { state, bareRepo, loaded, board, mode, ticketId } = a;
  const { cfg, mask } = loaded;
  // git runs with an empty HOME of its own, the App's too, as a publish's does (`mainIn`).
  const home = mkdtempSync(join(tmpdir(), "agent-runner-git-"));
  made.push(home);
  // Said to the self-check as made, so a HOME no git ran with (the lock refused, the fetch failed) is seen removed too.
  io.round?.home?.(home);
  const gitRun = spawner(home, io.spawnImpl);
  const podman = mode === "plan" ? (io.suitesPlan ?? suitesPlanLine)() : "";
  const held = holdBare(io, bareRepo, cfg.mainCheckout, mode, mask);
  if (!held.ok) { io.err(`live-run: ${held.message}`); return held.code; }
  const { lock, bare } = held;
  // The self-check's stand-ins (`Io.round`): never given outside it.
  const seams = io.round;
  seams?.locked?.(lock);
  try {
    let env: ExecEnv | null = null;
    let zero: ReconcileResult | null = null;
    if (mode === "execute") {
      const { path: claudeOpt, sha256, version } = a.claude;
      if (typeof claudeOpt !== "string" || typeof sha256 !== "string" || typeof version !== "string") return refuse("--execute needs --claude <path> --sha256 <hex> --version <x.y.z> (the pinned Claude Code)");
      let claudePath: string;
      try { claudePath = realpathSync(claudeOpt); } catch { return refuse(`--claude ${claudeOpt} doesn't resolve to a file`); }
      env = await execEnv({ io, state, bareRepo, base: bare.base, loaded, board, claudePath, sha256, version, gitHome: home, gitRun, ...(seams ? { appGit: seams.appGit, roundSessions: seams.sessions, ...(seams.sleep ? { roundSleep: seams.sleep } : {}) } : {}) });
      const z = await stepZero(env);
      if (!z.ok) { io.err(`live-run: ${z.message}`); return 1; }
      zero = z.zero;
    }
    const took = await takeRound({ loaded, board, gitRun, state, runnerDir: io.runnerDir }, ticketId);
    if (!took.ok) { io.err(`live-run: ${took.message}`); return took.code; }
    if (mode === "plan" || env === null || zero === null) {
      const bot = runBot(cfg);
      io.out(mask([
        ...roundPlanLines(took.take, took.feedback, cfg),
        `  base:     ${bare.base} (the main checkout's origin/main, in ${bareRepo}: the sessions' CLAUDE.md is read from it; the round's own base is the PR's head with GitHub's main merged in)`,
        `  bot:      ${bot.name} <${bot.email}>${bot.app ? " (the GitHub App's bot user)" : ""}`,
        `  stable:   ${cfg.restUrl}`,
        `  limits:   ${limitsText(cfg.limits)}${isDefaultLimits(cfg.limits) ? " (the defaults)" : " (set in config.json)"}`,
        ...(await runsOnLines(io, state, bareRepo, bare.base, typeof a.claude.version === "string" ? a.claude.version : "", podman, "the round's")),
        ...openRunLines(state, io.runnerDir),
        "",
        `--plan --rework only: no step 0, no session, no claim renewal, no push, no Linear write, no spend; the bare repo's one write is the fetch of main. --execute --rework runs step 0, then this round under the lock (~${usd(cfg.limits.workerUsd + cfg.limits.reviewUsd)}), pushes to PR #${took.take.pr} when it passes, and says what a person writes by hand until SMD-5328 (the label, the comments, and the claim's renewal, stamp or release).`,
        // Call 6 of "Decided by the maintainer, 2026-12-30 (PR 2d)": said before it is run.
        "Its step 0 is a publishing tick's (the App's wiring is loaded): it may retry another ticket's owed publish and open that ticket's draft PR, as the next tick would anyway, which a plain --execute without --publish doesn't do.",
      ].join("\n")));
      lock.release();
      await io.outDone?.();
      return 0;
    }
    let ran: Awaited<ReturnType<typeof runRework>>;
    // The run records before the round, so a throw is told apart (review pass 1): one before the round's own record was
    // made (`roundStart` refusing, the session checks) started no round, and one where they can't be told may have
    // (`roundBegan`, review pass 2).
    const before = runsNow(state);
    try {
      ran = await runRework(env, took.take, zero, lock);
    } catch (e) {
      // Never an end written here (the maintainer's call 3 of 2026-12-30, PR 2d): step 0 settles the round.
      const began = roundBegan(before, runsNow(state));
      // A round that began, or may have, is settled by step 0 as one that pushed nothing: its feedback is the next
      // round's, so the label comes off first (review pass 4).
      const said = {
        yes: `Nothing more was written: step 0 settles the round at its next tick, as one that died at its step (counted once its worker session began). ${labelOffFirst(ticketId)}`,
        unknown: `The run records can't be read to tell whether the round's record was made, so a round may have started: step 0 settles it at its next tick, as one that died at its step (counted once its worker session began), and finds none if none started. ${labelOffFirst(ticketId)}`,
        no: "No round was started: its record was never made, so nothing was written for it and nothing counts; a round may be run again once what threw is mended",
      }[began];
      io.err(`live-run: the rework round threw: ${mask(thrownWords(e, 600))}. ${said}`);
      return 1;
    }
    if (ran.kind === "refused") { io.err(`live-run: ${ran.message}`); return ran.code; }
    return 0;
  } finally {
    lock.release();
  }
}

/**
 * A rework round on a taken ticket, after step 0 (SMD-5327 PR 2d), under the bare repository's lock: the lock asked
 * first; then nothing of an earlier run may hold the ticket but the published run the round works and its claim
 * (`heldAfterStepZero` with `own`); the checks every session-running path makes (`sessionSetup`: the Anthropic key, the
 * packages, main's CLAUDE.md as a first run reads it, the developer git, the probe stamp, the bot); the run's deps as a
 * first run's (`runDepsFor`, no `mainNow`); the round's wiring (live-round.ts `roundWiring`, over `roundClient`); and the
 * round (`liveRound`). The sessions' setup and deps are `roundSessions`'s, or the self-check's stand-in
 * (`ExecEnv.roundSessions`). No gate is read: a round run by hand asks none, as a first run by hand asks none. A
 * refusal is code 2; a round that ran says how it went. A throw propagates, nothing caught or written.
 */
export async function runRework(env: ExecEnv, take: RoundTake, zero: ReconcileResult, lock: { held: () => boolean }): Promise<{ kind: "refused"; code: 1 | 2; message: string } | { kind: "ran"; result: Extract<LiveRoundResult, { kind: "ran" }> }> {
  const { io, state, base, bareRepo, loaded } = env;
  const { cfg, mask } = loaded;
  const refuse = (message: string) => ({ kind: "refused" as const, code: 2 as const, message });
  if (!lock.held()) return refuse("the bare repository's lock isn't held, so no round starts");
  const id = take.ticket.identifier;
  const heldBy = heldAfterStepZero(state, io.runnerDir, id, zero, { run: take.run.run, claimId: take.run.claimId });
  if (heldBy) return refuse(heldBy);
  const pre = await (env.roundSessions ?? roundSessions)(env);
  if (!pre.ok) return refuse(pre.message);
  try {
    if (pre.said !== null) io.out(mask(pre.said));
    const first = runInputFor({ state, ticket: take.ticket, base, bareRepo, bot: pre.bot, cfg, deps: pre.deps, runner: pre.runner });
    const wired = roundWiring(env, take, { run: first, client: roundClient(env), brainKeyFile: join(io.runnerDir, KEY_FILES.brain), ...(env.roundSleep ? { sleep: env.roundSleep } : {}) });
    if (!wired.ok) return refuse(wired.problem);
    io.out(mask(`live-run: rework round on ${id}: PR #${take.pr} on ${take.run.branch}, from ${take.run.pushedHead}, ${take.items.length} piece(s) of feedback after ${take.since} up to agent-rework's add at ${take.windowEnd}. The worker and review sessions (up to ~${usd(cfg.limits.workerUsd + cfg.limits.reviewUsd)}), then the push, under the claim ${take.run.claimId}.`));
    const result = await liveRound(wired.wired, lock, (l) => io.out(mask(l)));
    if (result.kind === "refused") return refuse(result.message);
    return { kind: "ran", result };
  } finally {
    pre.done();
  }
}

/**
 * A round's sessions as `runRework` runs them where the self-check stands in none (`ExecEnv.roundSessions`): a first
 * run's checks and context (`sessionSetup`), and its deps (`runDepsFor`), `done` removing the two temp directories,
 * which a throw making the deps removes too. `setup` is `sessionSetup` but in the self-check, whose stand-in makes the
 * context past the macOS checks, so a row sees `done` remove what was made (review pass 2).
 */
export async function roundSessions(env: ExecEnv, setup: (env: ExecEnv) => ReturnType<typeof sessionSetup> = sessionSetup): Promise<RoundSessions | { ok: false; message: string }> {
  const pre = await setup(env);
  if (!pre.ok) return pre;
  const { ctx, bot, runsOn } = pre;
  const done = (): void => {
    rmSync(ctx.workerTmp, { recursive: true, force: true });
    rmSync(ctx.reviewTmp, { recursive: true, force: true });
  };
  try {
    return { ok: true, deps: runDepsFor(ctx, env.scanSecrets), bot, runner: runsOn.runner, said: runsOn.said, done };
  } catch (e) {
    done();
    throw e;
  }
}

/**
 * The real process's `Io`, for three starts: this file's start block, tick.ts's, and a self-check's script that starts
 * the look as the real start does, on directories of its own (review pass 2: no row held that the real start waits
 * for its output). Its `outDone` (dry-run.ts `streamEnded`) ends stdout; only --states and --plan call it, each as its
 * last word, so a tick's stdout is never ended.
 */
export function processIo(): Io {
  const { stdout, stderr } = process;
  return {
    argv: process.argv.slice(2),
    env: process.env,
    runnerDir: RUNNER_DIR,
    execArgv: process.execArgv,
    cwd: process.cwd(),
    fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
    git: gitRunner(homedir()),
    spawnImpl: Bun.spawn as unknown as SpawnImpl,
    out: (s) => stdout.write(`${s}\n`),
    outDone: streamEnded(stdout),
    err: (s) => stderr.write(`${s}\n`),
  };
}

if (import.meta.main) process.exit(await main(processIo()));
