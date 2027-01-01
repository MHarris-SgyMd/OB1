/**
 * round-fixture.ts — the local "GitHub" a rework round's self-checks push to, shared by round-push-check.ts (SMD-5327
 * PR 2c-3a) and live-round-check.ts (PR 2d), so neither copies it: a bare repository holding `main` and the PR's
 * branch, the runner's bare repository beside it, the published run's record and the round's own in a state
 * directory, the claim's token in a runner's directory, and github.ts's own `appClient` pushing into the local
 * "GitHub", its token requests answered here. Test code: no key, no network; only the self-checks import it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BriefTicket } from "./brief.ts";
import { refOf } from "./bundle.ts";
import { claimsDir, writeToken } from "./claims.ts";
import type { Fetch } from "./facts.ts";
import { fixtureGit } from "./fixture-git.ts";
import { appClient, TOKEN_PERMISSIONS, type GitSpawn } from "./github.ts";
import { RUNNER_MADE } from "./live-run.ts";
import { WORKFLOW } from "./packages.ts";
import type { RoundLabels } from "./precheck.ts";
import { runDir, startRecord, updateRecord, type ReworkRound, type RunRecord } from "./record.ts";
import type { FeedbackItem } from "./rework.ts";
import { roundTakenDigest, type MainRead } from "./round-run.ts";
import type { RunLimits } from "./run.ts";
import type { SessionOutcome } from "./session.ts";

export const TICKET: BriefTicket = { identifier: "SMD-9", title: "Fix the thing", description: "change the thing", verify: ["the thing changed"], named: [] };
export const BRANCH = "agent/smd-9-fix-the-thing";
export const PUBLISHED = "2026-12-20T10-00-00-000Z";
export const ROUND = "2026-12-22T10-00-00-000Z";
export const CLAIM = "11111111-2222-3333-4444-555555555555";
export const BOT = { name: "Agent Bot", email: "bot@runner" };
export const BOT_LOGIN = "ob1-agent-runner[bot]";
/** agent-rework added at 12:00 on 12-21, after agent-ready (12-20 09:00), as the round was taken. */
export const REWORK_AT = Date.parse("2026-12-21T12:00:00.000Z");
export const LABELS: RoundLabels = { pair: "ready", reworkAt: REWORK_AT, pairAt: Date.parse("2026-12-20T09:00:00.000Z"), reworkWrittenAt: REWORK_AT, pairWrittenAt: Date.parse("2026-12-20T09:00:00.000Z") };
export const LOGIN = "MHarris-SgyMd";
/** The feedback the round took: one comment of the maintainer's, after the PR opened (12-20 10:00) and before the add. */
export const TAKEN: FeedbackItem[] = [{ kind: "comment", author: LOGIN, at: "2026-12-21T10:00:00Z", editedAt: null, body: "Rename the helper.", html: `<p dir="auto">Rename the helper.</p>`, reviewState: null }];
/** The window's start the round was handed: the PR's opening, no round having landed yet. */
export const SINCE = "2026-12-20T10:00:00.000Z";
/** Where the round's window ends: agent-rework's add as the round was taken, as an ISO time (SMD-5327 PR 2d). */
export const WINDOW_END = new Date(REWORK_AT).toISOString();
export const READ_TOKEN = `ghp_${"R3adT0k3n".repeat(4)}`;
export const conn = (nodes: unknown[], more = false) => ({ pageInfo: { hasNextPage: more }, nodes });
/** A comment as GitHub's GraphQL API answers one, the maintainer's at 10:00 on 12-21 unless `more` says otherwise. */
export const gqlComment = (body: string, more: Record<string, unknown> = {}) => ({ author: { __typename: "User", login: LOGIN }, createdAt: "2026-12-21T10:00:00Z", lastEditedAt: null, isMinimized: false, body, bodyHTML: `<p dir="auto">${body}</p>`, ...more });
/** A review with no body and no line comments, the maintainer's unless `more` says otherwise. */
export const gqlReview = (state: string, submittedAt: string | null, more: Record<string, unknown> = {}) => ({ author: { __typename: "User", login: LOGIN }, state, submittedAt, lastEditedAt: null, isMinimized: false, body: "", bodyHTML: "", comments: conn([]), ...more });
/** A close or reopen at `at`, by someone. */
export const gqlEvent = (kind: "closed" | "reopened", at: string) => ({ __typename: kind === "closed" ? "ClosedEvent" : "ReopenedEvent", createdAt: at, actor: { __typename: "User", login: "someone" } });
/** PR 12 as GitHub's GraphQL API answers FEEDBACK_QUERY: open, the App's, opened at SINCE, with the feedback the round took and no close or reopen, unless `o` says otherwise. */
export const gqlAnswer = (o: { number?: number; state?: string; createdAt?: string; comments?: unknown[]; reviews?: unknown[]; events?: unknown[]; more?: boolean } = {}) => ({
  data: { repository: { pullRequest: { number: o.number ?? 12, state: o.state ?? "OPEN", createdAt: o.createdAt ?? SINCE, headRefName: BRANCH, headRefOid: "a".repeat(40), author: { __typename: "Bot", login: "ob1-agent-runner" }, timelineItems: { nodes: o.events ?? [] }, comments: conn(o.comments ?? [gqlComment("Rename the helper.")], o.more === true), reviewThreads: conn([]), reviews: conn(o.reviews ?? []) } } },
});
export const BRAIN = "http://brain.test";
export const WEEK = 604_800;
export const APP = { appId: "123456", installationId: "7890", repo: "MHarris-SgyMd/OB1", botLogin: BOT_LOGIN };
export const GH_TOKEN = `ghs_${"T0k3nR0und".repeat(4)}`;
export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const WORKED = "Work done. I changed the thing, and the thing changed as the Verify item asks. Checks passed.";
export const LIMITS: RunLimits = { workerBudgetUsd: 10, reviewBudgetUsd: 3, resumeMinUsd: 1, secondReviewMinUsd: 1, prepareMs: 60_000, suitesMs: 47_000, workerMs: 1000, reviewMs: 60_000, resumeMs: 1000, secondReviewMinMs: 20_000, maxTurns: 200 };

/** A SessionOutcome that finished, with its report and cost. */
export function outcome(report: string, sessionId: string, cost = 1): SessionOutcome {
  return {
    ended: "result",
    why: "its result: success",
    init: { version: "v", permissionMode: "dontAsk", apiKeySource: "apiKeyHelper", tools: [], mcpServers: [], model: "m", cwd: "/", sessionId, skills: [], slashCommands: [], agents: [] },
    result: { subtype: "success", isError: false, numTurns: 2, totalCostUsd: cost, permissionDenials: [], terminalReason: null, apiErrorStatus: undefined },
    report,
    exitCode: 0,
    signal: null,
    calls: [{ id: "t0", name: "Bash", input: {} }],
    results: [],
    refused: [],
    stderr: "",
  };
}

/**
 * The local "GitHub" and its helpers, in `fixture` (a directory the caller makes and removes, holding its gitconfig),
 * the App's key `pem`: git and its throwing form (`sh`), files written (`write`), the App's git (`localGit`), a world
 * (`world`: GitHub, the runner's bare repository, the records and the token, as run() leaves a round that passed its
 * gate), a fresh one before any round (`fresh`), and reads and moves of it.
 */
export function roundFixture(fixture: string, pem: string) {
  const GIT = fixtureGit();
  writeFileSync(join(fixture, "gitconfig"), `[user]\n\tname = Seed\n\temail = seed@x\n[init]\n\tdefaultBranch = main\n`);
  let seq = 0;
  /** A name no other world in this fixture has. */
  const nextId = (): string => `w${seq++}`;
  const git = (args: string[], opts?: { maxBytes?: number; env?: Record<string, string> }) => {
    const r = Bun.spawnSync([GIT, ...args], { env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", ...opts?.env }, stdout: "pipe", stderr: "pipe", ...(opts?.maxBytes === undefined ? {} : { maxBuffer: opts.maxBytes }) });
    return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), overflow: r.exitedDueToMaxBuffer === true, stdoutBytes: r.stdout.length, boundBytes: opts?.maxBytes };
  };
  const sh = (args: string[]): string => {
    const r = git(args);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (root: string, files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
  };
  const RECORD = "---\ntype: fixed\nbump: patch\ntickets: [SMD-9]\nmigrations: []\n---\n\n## Changelog\n\nThe thing changed (SMD-9).\n\n## Record\n\nThe thing changed (SMD-9)\n";
  const SEED: Record<string, string> = {
    [WORKFLOW]: "jobs:\n  checks:\n    steps:\n      - name: Install the package's pinned packages\n        working-directory: pkg\n        run: bun install --frozen-lockfile\n",
    "pkg/package.json": "{}\n",
    "pkg/bun.lock": "{}\n",
  };
  /** The App's git, as appClient spawns it, the local "GitHub" a file path git is let read. */
  const localGit: GitSpawn = async (argv, env) => {
    const p = Bun.spawn([GIT, "-c", "protocol.file.allow=always", ...argv], { cwd: "/", env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: (await p.exited) ?? -1, stdout, stderr };
  };

  /**
   * GitHub's repository (`gh`) with `main` at main0 (its workflow among it) and the PR's branch one commit over it, the
   * first run's (startHead), and the working clone that made them (`work`), left on the branch for the caller to go
   * on in and remove.
   */
  const firstRun = (id: string): { gh: string; work: string; main0: string; startHead: string } => {
    const gh = join(fixture, `${id}-gh.git`);
    sh(["init", "-q", "--bare", gh]);
    const work = join(fixture, `${id}-work`);
    sh(["clone", "-q", gh, work]);
    write(work, { "README.md": "base\n", ...SEED });
    sh(["-C", work, "add", "-A"]);
    sh(["-C", work, "commit", "-q", "-m", "base"]);
    sh(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
    const main0 = sh(["-C", work, "rev-parse", "HEAD"]);
    sh(["-C", work, "switch", "-q", "-c", BRANCH]);
    write(work, { "f.txt": "the first run's\n", "changes/smd-9.md": RECORD });
    sh(["-C", work, "add", "-A"]);
    sh(["-C", work, "commit", "-q", "-m", "[core] the first run (SMD-9)"]);
    sh(["-C", work, "push", "-q", "origin", BRANCH]);
    return { gh, work, main0, startHead: sh(["-C", work, "rev-parse", "HEAD"]) };
  };
  /** The published run's record in `state`: PR 12, the claim, startHead its head, published; `more` sets the rest. */
  const publishedOf = (state: string, main0: string, startHead: string, more: (r: RunRecord) => void): string => {
    startRecord(state, { run: PUBLISHED, ticket: TICKET.identifier, base: main0, branch: BRANCH });
    const pubDir = runDir(state, PUBLISHED);
    updateRecord(pubDir, (r) => {
      r.claimId = CLAIM;
      r.pr = 12;
      r.head = startHead;
      r.step = "publish";
      r.gate = { pass: true, failed: [], ciCheckFiles: [] };
      more(r);
    });
    return pubDir;
  };
  /**
   * GitHub's repository: `main` at main0 (its workflow among it), the PR's branch one commit over it (the first run's,
   * startHead). The runner's bare repository holds main0, `refs/runner/github-main` at it, and the branch at the
   * round's head, a commit over startHead; and `off`, a commit over main0 that doesn't descend from startHead. The
   * published run's record names the PR, the claim and startHead, its round 1 entry open; the round's own record is at
   * its gate, passed, its head the round's; the claim's token in the runner's directory, a week's lease.
   */
  const world = (o: { rounds?: ReworkRound[]; token?: boolean } = {}): World => {
    const id = nextId();
    const { gh, work, main0, startHead } = firstRun(id);
    write(work, { "f.txt": "the round's\n" });
    sh(["-C", work, "commit", "-q", "-a", "-m", "[core] the round (SMD-9)"]);
    const head = sh(["-C", work, "rev-parse", "HEAD"]);
    sh(["-C", work, "switch", "-q", "--detach", main0]);
    write(work, { "off.txt": "off\n" });
    sh(["-C", work, "add", "-A"]);
    sh(["-C", work, "commit", "-q", "-m", "off the PR's head"]);
    const off = sh(["-C", work, "rev-parse", "HEAD"]);
    const bare = join(fixture, `${id}.git`);
    sh(["init", "-q", "--bare", bare]);
    sh(["-C", bare, "fetch", "-q", "--no-tags", work, `${main0}:refs/heads/main`, `${head}:${refOf(BRANCH)}`, `${off}:refs/heads/off`]);
    sh(["-C", bare, "update-ref", "refs/runner/github-main", main0]);
    sh(["-C", bare, "update-ref", "-d", "refs/heads/off"]);
    writeFileSync(join(bare, RUNNER_MADE), "made or swept by the agent runner (SMD-4574)\n");
    rmSync(work, { recursive: true, force: true });
    const state = mkdtempSync(join(fixture, `${id}-state-`));
    const pubDir = publishedOf(state, main0, startHead, (r) => {
      r.sessions = [{ role: "worker", turns: 2, costUsd: 1, ended: "result" }, { role: "review", turns: 2, costUsd: 0.5, ended: "result" }];
      r.rounds = [...(o.rounds ?? []), { n: (o.rounds?.length ?? 0) + 1, run: ROUND, readAt: "2026-12-22T09:00:00.000Z", windowEnd: WINDOW_END, sessionStarted: true, pushedHead: null }];
    });
    const n = (o.rounds?.length ?? 0) + 1;
    startRecord(state, { run: ROUND, ticket: TICKET.identifier, base: main0, branch: BRANCH, round: { n, published: PUBLISHED, pr: 12, claimId: CLAIM, startHead, main: main0, merged: null, taken: roundTakenDigest({ since: SINCE, windowEnd: WINDOW_END, items: TAKEN }) } });
    const dir = runDir(state, ROUND);
    updateRecord(dir, (r) => {
      r.step = "gate";
      r.head = head;
      r.gate = { pass: true, failed: [], ciCheckFiles: [] };
      r.workEndedAt = "2026-12-22T11:00:00.000Z";
      r.sessions = [{ role: "worker", turns: 2, costUsd: 1, ended: "result" }];
    });
    const runnerDir = mkdtempSync(join(fixture, `${id}-runner-`));
    if (o.token !== false) writeToken(claimsDir(runnerDir), { id: CLAIM, token: "wc_round_token", ticket: TICKET.identifier, piece: null, lease_seconds: WEEK });
    return { gh, bare, main0, startHead, head, state, pubDir, dir, runnerDir, off };
  };
  const branchAt = (repo: string): string | null => {
    const r = git(["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  /** Push a commit onto GitHub's `main` (`files` over its tip), as a merge elsewhere does while a round works. */
  const moveMain = (w: World, files: Record<string, string>): string => {
    const work = join(fixture, `${nextId()}-move`);
    sh(["clone", "-q", "--branch", "main", w.gh, work]);
    write(work, files);
    sh(["-C", work, "add", "-A"]);
    sh(["-C", work, "commit", "-q", "-m", "main moves"]);
    sh(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
    const at = sh(["-C", work, "rev-parse", "HEAD"]);
    rmSync(work, { recursive: true, force: true });
    return at;
  };
  /** The round's head put on GitHub's branch, as a push that landed puts it. */
  const land = (w: World): void => {
    sh(["-C", w.gh, "fetch", "-q", "--no-tags", w.bare, `${w.head}:refs/heads/${BRANCH}`]);
  };
  /** GitHub's `main` fetched into the bare repository and kept as the runner's ref, as appClient `fetchMain` does. */
  const fetchMainOf = (w: World) => async (): Promise<MainRead> => {
    const r = git(["-C", w.bare, "fetch", "-q", "--no-tags", w.gh, "refs/heads/main"]);
    if (r.code !== 0) return { ok: false, detail: r.stderr };
    const sha = git(["-C", w.bare, "rev-parse", "FETCH_HEAD"]).stdout.trim();
    const kept = git(["-C", w.bare, "update-ref", "--no-deref", "refs/runner/github-main", sha]);
    return { ok: true, sha, kept: kept.code === 0 };
  };
  /** The token requests github.ts makes, answered; and a read of where a branch is, from the local "GitHub". */
  const appFetch = (w: World): Fetch => async (url, init = {}) => {
    const m = init.method ?? "GET";
    if (m === "POST" && url === `https://api.github.com/app/installations/${APP.installationId}/access_tokens`) return json({ token: GH_TOKEN, expires_at: "2026-11-24T13:00:00Z", permissions: { ...TOKEN_PERMISSIONS, metadata: "read" }, repository_selection: "selected", repositories: [{ full_name: APP.repo }] }, 201);
    if (m === "DELETE" && url === "https://api.github.com/installation/token") return new Response(null, { status: 204 });
    const pre = `https://api.github.com/repos/${APP.repo}/git/ref/heads/`;
    if (m === "GET" && url.startsWith(pre)) {
      const b = url.slice(pre.length);
      const r = git(["-C", w.gh, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`]);
      return r.code === 0 ? json({ ref: `refs/heads/${b}`, object: { sha: r.stdout.trim(), type: "commit" } }) : json({ message: "Not Found" }, 404);
    }
    return json({ message: "unrouted" }, 404);
  };
  /** github.ts's own App client over the local "GitHub", its git spawned through `spawn` (to read what it runs). */
  const realClient = (w: World, spawn: GitSpawn = localGit) => appClient({ app: APP, pem, fetch: appFetch(w), git: spawn, bareRepo: w.bare, home: mkdtempSync(join(fixture, "ghhome-")), remote: w.gh, now: () => Date.parse("2026-11-24T12:00:00Z") });
  /**
   * GitHub with `main` and the PR's branch, the first run's commit on it (`startHead`); the runner's bare repository
   * with `main` alone and the branch, as live-run.ts leaves it; the published run's record naming the PR, the claim and
   * that head, with no round yet; the claim's token in a runner's directory. No round's own record. With `inState`, the
   * bare repository is the state directory's `repo.git`, where live-run.ts keeps it, for live-round-check.ts's rows
   * that drive live-run.ts `main`.
   */
  const fresh = (o: { inState?: boolean } = {}): World => {
    const id = nextId();
    const { gh, work, main0, startHead } = firstRun(id);
    rmSync(work, { recursive: true, force: true });
    const state = mkdtempSync(join(fixture, `${id}-state-`));
    const bare = o.inState ? join(state, "repo.git") : join(fixture, `${id}.git`);
    sh(["init", "-q", "--bare", bare]);
    sh(["-C", bare, "fetch", "-q", "--no-tags", gh, `${main0}:refs/heads/main`, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]);
    writeFileSync(join(bare, RUNNER_MADE), "made or swept by the agent runner (SMD-4574)\n");
    const pubDir = publishedOf(state, main0, startHead, () => {});
    const runnerDir = mkdtempSync(join(fixture, `${id}-runner-`));
    writeToken(claimsDir(runnerDir), { id: CLAIM, token: "wc_round_token", ticket: TICKET.identifier, piece: null, lease_seconds: WEEK });
    return { gh, bare, main0, startHead, head: "", state, pubDir, dir: "", runnerDir, off: "" };
  };
  return { GIT, git, sh, write, nextId, RECORD, SEED, localGit, world, fresh, branchAt, moveMain, land, fetchMainOf, appFetch, realClient };
}

/** A world of the fixture's (`roundFixture` `world`, `fresh`). */
export type World = { gh: string; bare: string; main0: string; startHead: string; head: string; state: string; pubDir: string; dir: string; runnerDir: string; off: string };
