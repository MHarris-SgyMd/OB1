/**
 * round-push-check.ts — the offline self-check of a rework round's step 8 and leased push (round-push.ts `roundPush`,
 * SMD-5327 PR 2c-3a; docs/agent-runner.md, "Responding to review", "Before the push" and "The push"): each end, what it
 * writes into the round's entry and its own record, how the rounds then count, and the tries between, on real git.
 * "GitHub" is a local bare repository holding `main` and the PR's branch; the runner's bare repository holds the
 * round's head; the published run's record and the round's own are made in a state directory as run.ts `run` leaves a
 * round that passed its gate. Step 8 and the brain are stood in for, and GitHub is either stood in for, end by end, or
 * github.ts's own `appClient` pushing into the local "GitHub" (its token requests answered here). One row runs
 * run.ts `run` for a round and then `roundPush` over that client; some run step 0 (reconcile.ts `reconcile`) over what a
 * round leaves, its PR read from the local "GitHub" (SMD-5327 PR 2c-3a review pass 1). GitHub's GraphQL API, which the
 * read of the PR's feedback before the renewal asks (SMD-5327 PR 2c-3b), answers by default with the PR open and the
 * very feedback the round took. No key, no network. CI runs it.
 *
 *   bun scripts/agent-runner/round-push-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BriefTicket } from "./brief.ts";
import { refOf } from "./bundle.ts";
import { claimsDir, LAPSED_OTHERS, writeToken } from "./claims.ts";
import type { Fetch } from "./facts.ts";
import { fixtureGit } from "./fixture-git.ts";
import type { GitRun } from "./gate.ts";
import { loadPackagedForCheck, startedAgainWithFlags } from "./install.ts";
import { appClient, TOKEN_PERMISSIONS, type GitSpawn, type RoundGitHub } from "./github.ts";
import { RUNNER_MADE } from "./live-run.ts";
import { WORKFLOW, type InstallRun } from "./packages.ts";
import type { RoundLabels, RoundPrecheckAnswer, RoundPrecheckDeps } from "./precheck.ts";
import { classify, reconcile, type ReconcileDeps } from "./reconcile.ts";
import { readReading } from "./reading.ts";
import { readRecord, readRounds, recordFile, runDir, startRecord, updateRecord, type ReworkRound, type RunRecord } from "./record.ts";
import { reportOf, RUN_MAX_MIN } from "./report.ts";
import { ROUND_PUSH_WAITS_MIN, ROUND_RETRIED_STEPS, ROUND_TRIES, ROUND_WAITS_MS, roundPush, type RoundPushDeps, type RoundPushEnd } from "./round-push.ts";
import { GRAPHQL_URL } from "./rework-reads.ts";
import type { FeedbackItem } from "./rework.ts";
import { roundTakenDigest, writeRoundHead, type MainRead } from "./round-run.ts";
import { besideClassify, type Fold } from "./run-events.ts";
import { run, type RunDeps, type RunLimits, type RunSession, type SessionRequest } from "./run.ts";
import type { SessionOutcome } from "./session.ts";
import { suitePath } from "./suites.ts";

const TICKET: BriefTicket = { identifier: "SMD-9", title: "Fix the thing", description: "change the thing", verify: ["the thing changed"], named: [] };
const BRANCH = "agent/smd-9-fix-the-thing";
const PUBLISHED = "2026-12-20T10-00-00-000Z";
const ROUND = "2026-12-22T10-00-00-000Z";
const CLAIM = "11111111-2222-3333-4444-555555555555";
const BOT = { name: "Agent Bot", email: "bot@runner" };
const BOT_LOGIN = "ob1-agent-runner[bot]";
/** agent-rework added at 12:00 on 12-21, after agent-ready (12-20 09:00), as the round was taken. */
const REWORK_AT = Date.parse("2026-12-21T12:00:00.000Z");
const LABELS: RoundLabels = { pair: "ready", reworkAt: REWORK_AT, pairAt: Date.parse("2026-12-20T09:00:00.000Z"), reworkWrittenAt: REWORK_AT, pairWrittenAt: Date.parse("2026-12-20T09:00:00.000Z") };
const LOGIN = "MHarris-SgyMd";
/** The feedback the round took: one comment of the maintainer's, after the PR opened (12-20 10:00) and before the add. */
const TAKEN: FeedbackItem[] = [{ kind: "comment", author: LOGIN, at: "2026-12-21T10:00:00Z", editedAt: null, body: "Rename the helper.", html: `<p dir="auto">Rename the helper.</p>`, reviewState: null }];
/** The window's start the round was handed: the PR's opening, no round having landed yet. */
const SINCE = "2026-12-20T10:00:00.000Z";
const READ_TOKEN = `ghp_${"R3adT0k3n".repeat(4)}`;
const conn = (nodes: unknown[], more = false) => ({ pageInfo: { hasNextPage: more }, nodes });
/** A comment as GitHub's GraphQL API answers one, the maintainer's at 10:00 on 12-21 unless `more` says otherwise. */
const gqlComment = (body: string, more: Record<string, unknown> = {}) => ({ author: { __typename: "User", login: LOGIN }, createdAt: "2026-12-21T10:00:00Z", lastEditedAt: null, isMinimized: false, body, bodyHTML: `<p dir="auto">${body}</p>`, ...more });
/** A review with no body and no line comments, the maintainer's unless `more` says otherwise. */
const gqlReview = (state: string, submittedAt: string | null, more: Record<string, unknown> = {}) => ({ author: { __typename: "User", login: LOGIN }, state, submittedAt, lastEditedAt: null, isMinimized: false, body: "", bodyHTML: "", comments: conn([]), ...more });
/** A close or reopen at `at`, by someone. */
const gqlEvent = (kind: "closed" | "reopened", at: string) => ({ __typename: kind === "closed" ? "ClosedEvent" : "ReopenedEvent", createdAt: at, actor: { __typename: "User", login: "someone" } });
/** PR 12 as GitHub's GraphQL API answers FEEDBACK_QUERY: open, the App's, opened at SINCE, with the feedback the round took and no close or reopen, unless `o` says otherwise. */
const gqlAnswer = (o: { number?: number; state?: string; createdAt?: string; comments?: unknown[]; reviews?: unknown[]; events?: unknown[]; more?: boolean } = {}) => ({
  data: { repository: { pullRequest: { number: o.number ?? 12, state: o.state ?? "OPEN", createdAt: o.createdAt ?? SINCE, headRefName: BRANCH, headRefOid: "a".repeat(40), author: { __typename: "Bot", login: "ob1-agent-runner" }, timelineItems: { nodes: o.events ?? [] }, comments: conn(o.comments ?? [gqlComment("Rename the helper.")], o.more === true), reviewThreads: conn([]), reviews: conn(o.reviews ?? []) } } },
});
const BRAIN = "http://brain.test";
const WEEK = 604_800;
const APP = { appId: "123456", installationId: "7890", repo: "MHarris-SgyMd/OB1", botLogin: BOT_LOGIN };
const GH_TOKEN = `ghs_${"T0k3nR0und".repeat(4)}`;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const WORKED = "Work done. I changed the thing, and the thing changed as the Verify item asks. Checks passed.";
const LIMITS: RunLimits = { workerBudgetUsd: 10, reviewBudgetUsd: 3, resumeMinUsd: 1, secondReviewMinUsd: 1, prepareMs: 60_000, suitesMs: 47_000, workerMs: 1000, reviewMs: 60_000, resumeMs: 1000, secondReviewMinMs: 20_000, maxTurns: 200 };

/** A SessionOutcome that finished, with its report and cost. */
function outcome(report: string, sessionId: string, cost = 1): SessionOutcome {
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

export async function selfCheck(): Promise<number> {
  // The run's machine loads only in a process started with the runner's flags: started without them, as CI starts it,
  // this check starts itself again with them (install.ts `startedAgainWithFlags`), so the last row folds every record
  // a round's push leaves as step 0 folds it.
  const restarted = startedAgainWithFlags();
  if (restarted !== null) return restarted;
  const machine = await loadPackagedForCheck<{ project: Fold }>("run-machine.ts");
  const folded = { records: 0, differ: [] as string[] };
  const foldBeside = (r: RunRecord, token: "file" | "none"): void => {
    if (!machine.ok) return;
    folded.records++;
    const b = besideClassify(machine.module.project, r, token, classify(r, token));
    if (b.differs !== null) folded.differ.push(`${r.run}: ${b.differs}`);
  };
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, body: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 400)})`);
    }
  };

  const GIT = fixtureGit();
  const fixture = mkdtempSync(join(tmpdir(), "obr-round-push-"));
  const PEM = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey.trim();
  let seq = 0;
  try {
    writeFileSync(join(fixture, "gitconfig"), `[user]\n\tname = Seed\n\temail = seed@x\n[init]\n\tdefaultBranch = main\n`);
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

    type World = { gh: string; bare: string; main0: string; startHead: string; head: string; state: string; pubDir: string; dir: string; runnerDir: string; off: string };
    /**
     * GitHub's repository: `main` at main0 (its workflow among it), the PR's branch one commit over it (the first run's,
     * startHead). The runner's bare repository holds main0, `refs/runner/github-main` at it, and the branch at the
     * round's head, a commit over startHead; and `off`, a commit over main0 that doesn't descend from startHead. The
     * published run's record names the PR, the claim and startHead, its round 1 entry open; the round's own record is at
     * its gate, passed, its head the round's; the claim's token in the runner's directory, a week's lease.
     */
    const world = (o: { rounds?: ReworkRound[]; token?: boolean } = {}): World => {
      const id = `w${seq++}`;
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
      const startHead = sh(["-C", work, "rev-parse", "HEAD"]);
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
      startRecord(state, { run: PUBLISHED, ticket: TICKET.identifier, base: main0, branch: BRANCH });
      const pubDir = runDir(state, PUBLISHED);
      updateRecord(pubDir, (r) => {
        r.claimId = CLAIM;
        r.pr = 12;
        r.head = startHead;
        r.step = "publish";
        r.gate = { pass: true, failed: [], ciCheckFiles: [] };
        r.sessions = [{ role: "worker", turns: 2, costUsd: 1, ended: "result" }, { role: "review", turns: 2, costUsd: 0.5, ended: "result" }];
        r.rounds = [...(o.rounds ?? []), { n: (o.rounds?.length ?? 0) + 1, run: ROUND, readAt: "2026-12-22T09:00:00.000Z", sessionStarted: true, pushedHead: null }];
      });
      const n = (o.rounds?.length ?? 0) + 1;
      startRecord(state, { run: ROUND, ticket: TICKET.identifier, base: main0, branch: BRANCH, round: { n, published: PUBLISHED, pr: 12, claimId: CLAIM, startHead, main: main0, merged: null, taken: roundTakenDigest(SINCE, TAKEN) } });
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
      const work = join(fixture, `w${seq++}-move`);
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
    const realClient = (w: World, spawn: GitSpawn = localGit) => appClient({ app: APP, pem: PEM, fetch: appFetch(w), git: spawn, bareRepo: w.bare, home: mkdtempSync(join(fixture, "ghhome-")), remote: w.gh, now: () => Date.parse("2026-11-24T12:00:00Z") });

    type Renew = (call: number) => Response | Promise<Response>;
    const RENEWED: Renew = () => json({ claim: { id: CLAIM, issue: TICKET.identifier, expiresAt: "2027-01-05T00:00:00.000Z" } });
    type Opts = {
      w?: World;
      step8?: (call: number) => RoundPrecheckAnswer | Promise<RoundPrecheckAnswer>;
      renew?: Renew;
      brain?: (call: number) => { ok: true; base: string } | { ok: false; detail: string };
      fetchMain?: (w: World) => () => Promise<MainRead>;
      push?: (call: number, w: World) => ReturnType<RoundGitHub["pushRound"]>;
      branchHead?: (call: number, w: World) => ReturnType<RoundGitHub["branchHead"]>;
      /** github.ts's own client for the push and the branch's read, its git spawned through this. */
      real?: GitSpawn | true;
      /** The clock, given how many times it was read. */
      now?: (call: number) => Date;
      /** Step 7's merge, as run() hands it back (none where absent). */
      step7Merge?: { commit: string; main: string } | null;
      /** The brain's answer to a list of the ticket's claims, given how many times it was asked. */
      list?: (call: number) => Response | Promise<Response>;
      /** The runner's git, for `mainAtStep7`'s reads (the fixture's where absent). */
      git?: GitRun;
      /** The runner's brain key (one where absent). */
      brainKey?: string;
      /** What `roundPush` is given, where it differs from the world's. */
      input?: { n?: number; head?: string; startHead?: string; branch?: string };
      /** GitHub's GraphQL answer to the read of the PR's feedback, given how many times it was asked (`gqlAnswer()` where absent). */
      feedback?: (call: number) => Response | Promise<Response>;
      /** The config's maintainerGithubLogin (LOGIN where absent). */
      login?: string | null;
      /** The feedback the round took and its window's start (TAKEN and SINCE where absent). */
      round?: { since?: string; items?: FeedbackItem[] };
      /** The read token (READ_TOKEN where absent). */
      githubToken?: string | null;
      /** The App's login `roundPush` is given (BOT_LOGIN where absent), and the config's App slug ("ob1-agent-runner" where absent). */
      bot?: string | null;
      slug?: string | null;
      /** The labels as the round took them (LABELS where absent). */
      labels?: RoundLabels;
    };
    const scenario = async (o: Opts = {}) => {
      const w = o.w ?? world();
      const log: string[] = [];
      const sleeps: number[] = [];
      const renewBodies: unknown[] = [];
      let step8s = 0;
      let renews = 0;
      let brains = 0;
      let pushes = 0;
      let reads = 0;
      let lists = 0;
      let feedbacks = 0;
      let clock = 0;
      const brainFetch: Fetch = async (url, init = {}) => {
        if ((init.method ?? "GET") === "POST" && url === `${BRAIN}/v1/claims/${CLAIM}/renew`) {
          renewBodies.push(typeof init.body === "string" ? JSON.parse(init.body) : null);
          log.push("renew");
          return (o.renew ?? RENEWED)(++renews);
        }
        if ((init.method ?? "GET") === "GET" && url.startsWith(`${BRAIN}/v1/claims?ticket=${TICKET.identifier}&include_ended=true`)) {
          log.push("list");
          return (o.list ?? (() => json({ claims: [], truncated: false })))(++lists);
        }
        if ((init.method ?? "GET") === "POST" && url === GRAPHQL_URL) {
          log.push("feedback");
          return (o.feedback ?? (() => json(gqlAnswer())))(++feedbacks);
        }
        return json({ message: "unrouted" }, 404);
      };
      const real = o.real === undefined ? null : realClient(w, o.real === true ? localGit : o.real);
      const precheck = { fetch: brainFetch, brainKey: o.brainKey ?? "obk_runner_key", githubToken: o.githubToken === undefined ? READ_TOKEN : o.githubToken, cfg: { repo: APP.repo, maintainerGithubLogin: o.login === undefined ? LOGIN : o.login, githubAppSlug: o.slug === undefined ? "ob1-agent-runner" : o.slug } } as unknown as RoundPrecheckDeps;
      const deps: RoundPushDeps = {
        precheck,
        step8: async () => {
          log.push("step8");
          return (o.step8 ?? (() => ({ ok: true })))(++step8s);
        },
        github: {
          fetchMain: async () => {
            log.push("fetchMain");
            return (o.fetchMain ?? ((x: World) => async (): Promise<MainRead> => ({ ok: true, sha: x.main0, kept: true })))(w)();
          },
          pushRound: async (a) => {
            log.push("pushRound");
            pushes++;
            if (o.push) return o.push(pushes, w);
            if (real) return real.pushRound(a);
            return { ok: true };
          },
          branchHead: async (b) => {
            log.push("branchHead");
            reads++;
            if (o.branchHead) return o.branchHead(reads, w);
            if (real) return real.branchHead(b);
            return { ok: true, sha: branchAt(w.gh) };
          },
        },
        git: o.git ?? git,
        brain: async () => {
          log.push("brain");
          return (o.brain ?? (() => ({ ok: true as const, base: BRAIN })))(++brains);
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: () => (o.now ? o.now(++clock) : new Date("2026-12-22T12:00:00.000Z")),
      };
      let end: RoundPushEnd | null = null;
      let threw = "";
      const files = (): string => [w.pubDir, w.dir].map((d) => readFileSync(recordFile(d), "utf8")).join("\n");
      const before = files();
      const i = o.input ?? {};
      try {
        end = await roundPush({ dir: w.dir, n: i.n ?? readRecord(w.dir).round?.n ?? 1, pushable: { head: i.head ?? w.head, startHead: i.startHead ?? w.startHead, ciBase: w.main0, step7Merge: o.step7Merge ?? null }, published: { dir: w.pubDir, pr: 12, branch: i.branch ?? BRANCH, claimId: CLAIM }, briefed: { identifier: TICKET.identifier, title: TICKET.title, description: TICKET.description }, labels: o.labels ?? LABELS, round: { since: o.round?.since ?? SINCE, items: o.round?.items ?? TAKEN }, bot: o.bot === undefined ? BOT_LOGIN : o.bot, bareRepo: w.bare, runnerDir: w.runnerDir }, deps);
      } catch (e) {
        threw = String((e as Error)?.message ?? e);
      }
      const untouched = files() === before;
      const pub = readRecord(w.pubDir);
      const entry = (pub.rounds ?? []).at(-1);
      foldBeside(pub, "file");
      foldBeside(readRecord(w.dir), "none");
      return { w, end, threw, pub, entry, own: readRecord(w.dir), log, sleeps, renewBodies, untouched, calls: () => ({ step8s, renews, brains, pushes, reads, lists, feedbacks }) };
    };
    const fate = (r: RunRecord): string => reportOf(r, { trees: [], token: "none" }, null, new Date()).fate;
    const counted = (pub: RunRecord): number[] => readRounds(pub).counted.map((x) => x.n);
    const pushedNothing = (s: Awaited<ReturnType<typeof scenario>>): boolean => s.calls().pushes === 0 && branchAt(s.w.gh) === s.w.startHead && (s.entry?.pushedHead ?? null) === null && s.entry?.pushed === undefined;
    /** A person's push onto GitHub's branch, a commit over where it is: its commit. */
    const personPush = (w: World): string => {
      const mover = join(fixture, `w${seq++}-mover`);
      sh(["clone", "-q", "--branch", BRANCH, w.gh, mover]);
      write(mover, { "p.txt": `a person's ${seq}\n` });
      sh(["-C", mover, "add", "-A"]);
      sh(["-C", mover, "commit", "-q", "-m", "a person's push"]);
      sh(["-C", mover, "push", "-q", "origin", BRANCH]);
      const at = sh(["-C", mover, "rev-parse", "HEAD"]);
      rmSync(mover, { recursive: true, force: true });
      return at;
    };
    /** git's porcelain for a push GitHub answered with a failure that may pass, whatever it did. */
    const PASSING_OUT = { code: 1, stdout: `!\tX:refs/heads/${BRANCH}\t[remote failure] (remote failed to report status)\nDone\n`, stderr: "" };
    /**
     * Step 0 over a world, as a tick runs it (reconcile.ts `reconcile`, its processes all ended): the brain renews and
     * lists none, Linear holds the ticket as a round leaves it, and GitHub's PR is open, its head the local "GitHub"'s
     * branch and its commits those on it over `main`. The records it leaves are folded through the run's machine too.
     */
    const stepZero = async (w: World): Promise<string[]> => {
      const brainAt: Fetch = async (url) => {
        if (url === `${BRAIN}/v1/brain`) return json({ tier: "stable" });
        if (url === `${BRAIN}/v1/claims/${CLAIM}/renew`) return RENEWED(1);
        if (url.startsWith(`${BRAIN}/v1/claims?`)) return json({ claims: [], truncated: false });
        return json({ message: "unrouted" }, 404);
      };
      const gql = async (query: string, variables: Record<string, unknown> = {}) => {
        const data = (v: unknown) => ({ data: v, errors: [] });
        if (query.includes("workflowStates")) return data({ workflowStates: { nodes: [{ id: "st-ip", name: "In Progress", type: "started" }].filter((x) => x.name === variables.name) } });
        if (query.includes("state {")) return data({ issue: { identifier: variables.id, state: { name: "In Progress", type: "started" }, labelIds: ["label-ready"], assignee: null, delegate: null } });
        if (query.includes("issue(id")) return data({ issue: { id: "uuid-1", labelIds: ["label-ready"] } });
        return { data: null, errors: [{ message: "unrouted" }] };
      };
      const commits = () => {
        const r = git(["-C", w.gh, "rev-list", "--reverse", `${w.main0}..refs/heads/${BRANCH}`]);
        return r.code === 0 ? { ok: true, commits: r.stdout.split("\n").filter(Boolean).map((sha) => ({ sha, parents: 1 })), more: false } : { ok: false, detail: r.stderr };
      };
      const github = {
        pr: async () => ({ ok: true, state: "open", head: branchAt(w.gh) ?? w.startHead }),
        basedOn: async () => ({ ok: true, prs: [] }),
        prsFrom: async () => ({ ok: true, prs: [] }),
        commits: async () => commits(),
        changesRequested: async () => ({ ok: true, by: [] }),
        ci: async () => ({ ok: true, finished: false, runs: 1, failed: [] }),
        deleteBranch: async () => ({ ok: true, was: "deleted" }),
      };
      const processes = { list: () => [], kill: () => {}, sleep: async () => {}, self: { pid: 100, pgid: 100 } };
      const res = await reconcile({ state: w.state, runnerDir: w.runnerDir, claude: "/opt/claude/x/claude", fetch: brainAt, brainKey: "obk_runner_key", cfg: { team: "SMD", repo: APP.repo, restUrl: BRAIN }, gql, readyLabelId: "label-ready", handedBackLabelId: "label-hb", processes, github, removeWorkTrees: () => null, now: () => new Date("2026-12-22T12:30:00.000Z") } as unknown as ReconcileDeps);
      foldBeside(readRecord(w.pubDir), "file");
      foldBeside(readRecord(w.dir), "none");
      return res.reports.flatMap((x) => x.did);
    };

    await section("the constants: three tries, 30 s then 90 s apart, and a run's longest counting the waits (the maintainer's call, 2026-12-29)", () => {
      ok(ROUND_TRIES === 3 && JSON.stringify(ROUND_WAITS_MS) === "[30000,90000]" && ROUND_RETRIED_STEPS === 4 && ROUND_PUSH_WAITS_MIN === 8 && RUN_MAX_MIN === 131, `3 tries, 30 s then 90 s; eight minutes of waits for step 8, the feedback's read (SMD-5327 PR 2c-3b), the renewal and the push; RUN_MAX_MIN 131 (${ROUND_TRIES}, ${JSON.stringify(ROUND_WAITS_MS)}, ${ROUND_RETRIED_STEPS}, ${ROUND_PUSH_WAITS_MIN}, ${RUN_MAX_MIN})`);
    });

    await section("a round that pushes: its entry and its record, the push leased on the head it started from", async () => {
      const s = await scenario({ real: true });
      ok(s.end?.kind === "pushed" && s.end.outcome === "published" && s.end.pushed === "yes" && s.end.labelKept === false && branchAt(s.w.gh) === s.w.head, `the push landed on GitHub as a fast-forward of the PR's head (${s.end?.kind}, ${s.end?.note ?? s.threw})`);
      ok(s.entry?.pushedHead === s.w.head && s.entry.pushed === "yes" && s.entry.outcome === "published" && s.entry.endedAt === "2026-12-22T12:00:00.000Z" && typeof s.entry.ended === "string" && s.entry.again === undefined && s.entry.step7End === undefined && s.entry.step8End === undefined, "its entry: its head, its push `yes`, its outcome, its end and words");
      ok(s.own.outcome === "published" && s.own.step === "publish" && s.own.endedAt === "2026-12-22T12:00:00.000Z" && fate(s.own) === "round pushed", `its own record: \`published\` at \`publish\`, fate round pushed (${fate(s.own)})`);
      const read = readRounds(s.pub);
      ok(read.pushedHead === s.w.head && read.unsettled === null && read.lastLanded?.n === 1 && JSON.stringify(counted(s.pub)) === "[1]", "the rounds read: its head the one the runner last pushed, the round counted and landed");
      ok(s.log.join() === "step8,feedback,brain,renew,fetchMain,pushRound" && s.sleeps.length === 0 && s.own.notes.some((x) => x.includes("nothing changed since agent-rework's add")), `step 8, the feedback read again, the renewal, main, then the push, in that order, with no wait (${s.log.join()})`);
      ok(JSON.stringify(s.renewBodies[0]) === JSON.stringify({ token: "wc_round_token", lease_seconds: WEEK, branch: BRANCH }), `the claim renewed with the published run's token and its stored lease, and its branch (${JSON.stringify(s.renewBodies[0])})`);
    });

    await section("step 8's answers (precheck.ts `preRoundPushCheck`)", async () => {
      const again = await scenario({ step8: () => ({ ok: false, reason: "agent-rework was added again since the round was taken", again: true }) });
      ok(again.end?.kind === "again" && again.end.outcome === "env-failure" && again.end.labelKept === true && again.end.pushed === null, `\`again\`: an environment end, the label kept (${again.end?.kind}, ${again.end?.note ?? again.threw})`);
      ok(again.entry?.again === true && again.entry.endedAt !== undefined && again.entry.outcome === "env-failure" && again.entry.pushedHead === null && again.entry.pushed === undefined && again.entry.step8End === undefined, "its entry marked `again`, ended env-failure, with no head written and no push");
      ok(pushedNothing(again) && again.calls().renews === 0 && again.own.outcome === "env-failure" && again.own.step === "gate" && JSON.stringify(counted(again.pub)) === "[]", "nothing renewed or pushed, its record at its gate, and the round counted toward no cap");
      const acted = await scenario({ step8: () => ({ ok: false, reason: "assigned to someone", acted: true }) });
      ok(acted.end?.kind === "handed-over" && acted.end.outcome === "handed-over" && acted.end.labelKept === false && pushedNothing(acted) && acted.calls().renews === 0 && acted.entry?.outcome === "handed-over" && acted.own.outcome === "handed-over" && fate(acted.own) === "round handed over" && JSON.stringify(counted(acted.pub)) === "[1]", `\`acted\`: handed over, nothing renewed or pushed, counted; fate round handed over (${acted.end?.kind}, ${fate(acted.own)})`);
      const closed = await scenario({ step8: () => ({ ok: false, reason: "SMD-9 was closed (Done)", closed: true }) });
      ok(closed.end?.kind === "closed" && closed.end.outcome === "handed-over" && closed.end.labelKept === true && pushedNothing(closed) && closed.calls().renews === 0, `\`closed\`: handed over, the ticket left as it is, nothing pushed (${closed.end?.kind})`);
      const limit = await scenario({ step8: () => ({ ok: false, reason: "it has more relations than the runner reads" }) });
      ok(limit.end?.kind === "handed-over" && pushedNothing(limit), "any other reason (a read limit alone): handed over, as a first run's step 8 hands it");
    });

    await section("step 8 tried again while it throws: 3 tries, 30 s then 90 s apart, then an environment end marked step8End", async () => {
      const flaky = await scenario({ step8: (k) => { if (k < 3) throw new Error(`Linear didn't answer (${k})`); return { ok: true }; }, real: true });
      ok(flaky.end?.kind === "pushed" && flaky.calls().step8s === 3 && JSON.stringify(flaky.sleeps) === "[30000,90000]" && branchAt(flaky.w.gh) === flaky.w.head, `failing twice then passing: three tries, waits of 30 s then 90 s, the push lands (${flaky.calls().step8s} tries, ${JSON.stringify(flaky.sleeps)})`);
      const down = await scenario({ step8: (k) => { throw new Error(`the brain's claims couldn't be read (${k})`); } });
      ok(down.end?.kind === "step8End" && down.end.outcome === "env-failure" && down.end.labelKept === true && down.calls().step8s === 3 && JSON.stringify(down.sleeps) === "[30000,90000]", `failing every time: three tries, then an environment end, the label kept (${down.calls().step8s} tries, ${JSON.stringify(down.sleeps)})`);
      ok(down.entry?.step8End === true && down.entry.outcome === "env-failure" && down.entry.endedAt !== undefined && pushedNothing(down) && down.calls().renews === 0 && JSON.stringify(counted(down.pub)) === "[]" && down.end?.note.includes("3 tries") === true, "its entry marked step8End, nothing renewed or pushed, counted toward no cap (the maintainer's call, 2026-12-29, \"Uncounted\")");
    });

    await section("the PR's feedback read again before the renewal: each end (SMD-5327 PR 2c-3b; the maintainer's calls, 2026-12-30)", async () => {
      const after = "2026-12-21T12:30:00Z";
      const answer = (o: Parameters<typeof gqlAnswer>[0]) => () => json(gqlAnswer(o));
      for (const state of ["CLOSED", "MERGED"]) {
        const c = await scenario({ feedback: answer({ state }) });
        ok(c.end?.kind === "handed-over" && c.end.outcome === "handed-over" && c.end.labelKept === false && c.end.acted === true && c.entry?.acted === true && c.entry.step8End === undefined && pushedNothing(c) && c.calls().renews === 0 && JSON.stringify(counted(c.pub)) === "[1]" && c.end.note.includes(`its PR #12 was ${state.toLowerCase()}`) && fate(c.own) === "round handed over", `the PR ${state.toLowerCase()} since step 8: handed over, an act, the label off, nothing renewed or pushed, counted (${c.end?.kind}, ${c.end?.note.slice(0, 120) ?? c.threw})`);
      }
      const reopened = await scenario({ feedback: answer({ events: [gqlEvent("closed", after), gqlEvent("reopened", "2026-12-21T12:31:00Z")] }) });
      ok(reopened.end?.kind === "short" && reopened.end.outcome === "work-failure" && reopened.end.labelKept === false && reopened.end.acted === false && reopened.entry?.step8End === undefined && reopened.entry?.acted === undefined && pushedNothing(reopened) && reopened.calls().renews === 0 && JSON.stringify(counted(reopened.pub)) === "[1]" && fate(reopened.own) === "round ended short" && reopened.end.note.includes("closed or reopened since agent-rework's add"), `closed and reopened since the add: ends short, the label off, nothing renewed or pushed, counted (\"Ends short, counted\"; ${reopened.end?.kind}, ${reopened.end?.note.slice(0, 120) ?? reopened.threw})`);
      const approved = await scenario({ feedback: answer({ reviews: [gqlReview("APPROVED", after)] }) });
      ok(approved.end?.kind === "short" && approved.end.outcome === "work-failure" && approved.end.labelKept === false && pushedNothing(approved) && approved.calls().renews === 0 && JSON.stringify(counted(approved.pub)) === "[1]" && approved.end.note.includes("approved by the maintainer since agent-rework's add"), `approved by the maintainer since the add: ends short, counted (${approved.end?.kind}, ${approved.end?.note.slice(0, 120) ?? approved.threw})`);
      const stranger = await scenario({ feedback: answer({ reviews: [gqlReview("APPROVED", after, { author: { __typename: "User", login: "a-stranger" } })] }), real: true });
      ok(stranger.end?.kind === "pushed", `a stranger's approval since the add: ignored, the push lands (${stranger.end?.kind})`);
      const both = await scenario({ feedback: answer({ reviews: [gqlReview("APPROVED", after)], comments: [gqlComment("Rename the helper, and the file.", { lastEditedAt: after })] }) });
      ok(both.end?.kind === "short" && both.entry?.step8End === undefined, `approved and the feedback edited, both since the add: the act decides, short, not step8End (${both.end?.kind})`);
      const closedToo = await scenario({ feedback: answer({ state: "CLOSED", events: [gqlEvent("closed", after)] }) });
      ok(closedToo.end?.kind === "handed-over" && closedToo.end.acted === true, `closed since the add and closed now: handed over as merged or closed is, before the close is read as an act since the add (${closedToo.end?.kind})`);
      const edited = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper, and the file.", { lastEditedAt: after })] }) });
      ok(edited.end?.kind === "step8End" && edited.end.outcome === "env-failure" && edited.end.labelKept === true && edited.entry?.step8End === true && pushedNothing(edited) && edited.calls().renews === 0 && JSON.stringify(counted(edited.pub)) === "[]" && fate(edited.own) === "round environment end" && edited.end.note.includes("1 of the 1 piece(s) the round took edited or withdrawn"), `the feedback the round took edited since: an end marked step8End, the label kept, nothing renewed or pushed, counted toward no cap (${edited.end?.kind}, ${edited.end?.note.slice(0, 140) ?? edited.threw})`);
      const withdrawn = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper.", { isMinimized: true })] }) });
      ok(withdrawn.end?.kind === "step8End" && withdrawn.entry?.step8End === true && pushedNothing(withdrawn), `the feedback the round took hidden since: step8End (${withdrawn.end?.kind})`);
      const restored = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper."), gqlComment("And the tests.", { createdAt: "2026-12-21T11:00:00Z" })] }) });
      ok(restored.end?.kind === "step8End" && restored.end.note.includes("in its window the round didn't take"), `an item in the window the round didn't take: step8End (${restored.end?.note.slice(0, 140)})`);
      const newer = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper."), gqlComment("One more thing.", { createdAt: after })] }), real: true });
      ok(newer.end?.kind === "pushed" && branchAt(newer.w.gh) === newer.w.head, `new feedback made after the add: ignored, the push lands (\"Ignore it\"; ${newer.end?.kind})`);
      const flaky = await scenario({ feedback: (k) => (k < 3 ? json({ message: "down" }, 502) : json(gqlAnswer())), real: true });
      ok(flaky.end?.kind === "pushed" && flaky.calls().feedbacks === 3 && JSON.stringify(flaky.sleeps) === "[30000,90000]", `unread twice, then read: three tries, 30 s then 90 s, the push lands (${flaky.calls().feedbacks}, ${JSON.stringify(flaky.sleeps)})`);
      const down = await scenario({ feedback: () => json({ message: "down" }, 502) });
      ok(down.end?.kind === "step8End" && down.end.labelKept === true && down.entry?.step8End === true && down.calls().feedbacks === 3 && JSON.stringify(down.sleeps) === "[30000,90000]" && down.calls().renews === 0 && pushedNothing(down) && JSON.stringify(counted(down.pub)) === "[]" && down.end.note.includes("3 tries"), `unread three times: an end marked step8End, no renewal, counted toward no cap (${down.end?.kind}, ${down.calls().feedbacks})`);
      for (const [what, o, says] of [
        ["more feedback than the read takes", { feedback: answer({ more: true }) }, "more feedback than the read takes"],
        ["no maintainerGithubLogin", { login: null }, "names no maintainerGithubLogin"],
        ["a close at a time that can't be read", { feedback: answer({ events: [gqlEvent("closed", "not a time")] }) }, "a close or reopen of its PR #12 holds a time"],
        ["an item of the maintainer's at a time that can't be read", { feedback: answer({ comments: [gqlComment("Rename the helper.", { lastEditedAt: "then" })] }) }, "the maintainer's feedback holds a time"],
        ["an answer of another PR", { feedback: answer({ number: 13 }) }, "answered PR 13 for PR 12"],
        ["a window's start that isn't a time", { round: { since: "not a time" } }, "isn't a time"],
      ] as const) {
        const x = await scenario(o as Opts);
        ok(x.end?.kind === "step8End" && x.entry?.step8End === true && x.end.labelKept === true && x.calls().feedbacks === 1 && x.sleeps.length === 0 && x.calls().renews === 0 && pushedNothing(x) && x.end.note.includes(says), `${what}: an end marked step8End, saying so, not read again, nothing renewed or pushed (${x.end?.kind}, ${x.calls().feedbacks}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
      }
    });

    await section("an act in agent-rework's add's own second can't be placed: GitHub's whole seconds against Linear's milliseconds (SMD-5327 PR 2c-3b review pass 1)", async () => {
      const answer = (o: Parameters<typeof gqlAnswer>[0]) => () => json(gqlAnswer(o));
      // The add is at 12:00:00.000; GitHub writes an act anywhere in 12:00:00.000 to .999 as 12:00:00Z.
      for (const [what, o] of [
        ["an approval by the maintainer", { reviews: [gqlReview("APPROVED", "2026-12-21T12:00:00Z")] }],
        ["a reopen", { events: [gqlEvent("reopened", "2026-12-21T12:00:00Z")] }],
      ] as [string, Parameters<typeof gqlAnswer>[0]][]) {
        const x = await scenario({ feedback: answer(o) });
        ok(x.end?.kind === "step8End" && x.end.outcome === "env-failure" && x.end.labelKept === true && x.entry?.step8End === true && x.calls().feedbacks === 1 && x.sleeps.length === 0 && x.calls().renews === 0 && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[]" && x.end.note.includes("in the same second as agent-rework's add (2026-12-21T12:00:00.000Z)"), `${what} in the add's own second: an end marked step8End, the label kept, counted toward no cap, not read again (${x.end?.kind}, ${x.end?.note.slice(0, 160) ?? x.threw})`);
      }
      for (const [what, o] of [
        ["an approval by the maintainer", { reviews: [gqlReview("APPROVED", "2026-12-21T12:00:01Z")] }],
        ["a reopen", { events: [gqlEvent("reopened", "2026-12-21T12:00:01Z")] }],
      ] as [string, Parameters<typeof gqlAnswer>[0]][]) {
        const x = await scenario({ feedback: answer(o) });
        ok(x.end?.kind === "short" && x.end.outcome === "work-failure" && x.end.labelKept === false && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[1]", `${what} one second after the add's second: an act, the round ends short, counted (${x.end?.kind}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
      }
      for (const [what, o] of [
        ["an approval by the maintainer", { reviews: [gqlReview("APPROVED", "2026-12-21T11:59:59Z")] }],
        ["a close and reopen", { events: [gqlEvent("closed", "2026-12-21T11:59:58Z"), gqlEvent("reopened", "2026-12-21T11:59:59Z")] }],
      ] as [string, Parameters<typeof gqlAnswer>[0]][]) {
        const x = await scenario({ feedback: answer(o), real: true });
        ok(x.end?.kind === "pushed" && branchAt(x.w.gh) === x.w.head, `${what} one second before the add's second: before the add, ignored, the push lands (${x.end?.kind}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
      }
    });

    await section("the seam's order: a certain act before any doubt, then a read incomplete, then the login's check (SMD-5327 PR 2c-3b review passes 1 and 2)", async () => {
      const answer = (o: Parameters<typeof gqlAnswer>[0]) => () => json(gqlAnswer(o));
      const after = "2026-12-21T12:30:00Z";
      // Review pass 2 (the maintainer's call of 2026-12-30, "Clear act wins"): an act placed after the add for certain
      // ends the round short, counted, though the read is incomplete, as pass 1 had it end marked step8End.
      for (const [what, o] of [
        ["an approval by the maintainer since the add", { reviews: [gqlReview("APPROVED", after)], more: true }],
        ["a close and reopen since the add", { events: [gqlEvent("closed", after), gqlEvent("reopened", "2026-12-21T12:31:00Z")], more: true }],
      ] as [string, Parameters<typeof gqlAnswer>[0]][]) {
        const x = await scenario({ feedback: answer(o) });
        ok(x.end?.kind === "short" && x.end.outcome === "work-failure" && x.end.labelKept === false && x.entry?.step8End === undefined && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[1]" && x.end.note.includes("since agent-rework's add"), `${what}, the read incomplete: the act is certain, so the round ends short, counted ("Clear act wins"; ${x.end?.kind}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
      }
      const closedNoLogin = await scenario({ login: null, feedback: answer({ events: [gqlEvent("closed", after), gqlEvent("reopened", "2026-12-21T12:31:00Z")] }) });
      ok(closedNoLogin.end?.kind === "short" && closedNoLogin.end.labelKept === false && JSON.stringify(counted(closedNoLogin.pub)) === "[1]" && closedNoLogin.end.note.includes("closed or reopened since agent-rework's add"), `a close and reopen since the add, no maintainerGithubLogin: the act needs no login, short, counted (${closedNoLogin.end?.kind}, ${closedNoLogin.end?.note.slice(0, 120) ?? closedNoLogin.threw})`);
      const approvedNoLogin = await scenario({ login: null, feedback: answer({ reviews: [gqlReview("APPROVED", after)] }) });
      ok(approvedNoLogin.end?.kind === "step8End" && approvedNoLogin.entry?.step8End === true && approvedNoLogin.end.note.includes("names no maintainerGithubLogin"), `an approval since the add, no maintainerGithubLogin: no approval can be told the maintainer's, no act is certain, so the login's check ends it marked step8End (${approvedNoLogin.end?.kind}, ${approvedNoLogin.end?.note.slice(0, 120) ?? approvedNoLogin.threw})`);
    });

    await section("a certain act wins over every doubt; with none, each doubt ends the round marked step8End (SMD-5327 PR 2c-3b review pass 2, the maintainer's call of 2026-12-30, \"Clear act wins\")", async () => {
      const after = "2026-12-21T12:30:00Z";
      const inSecond = "2026-12-21T12:00:00Z";
      const reopen = [gqlEvent("closed", after), gqlEvent("reopened", "2026-12-21T12:31:00Z")];
      const approval = gqlReview("APPROVED", after);
      // Each doubt as scenario options, given the act's part of the answer (`a`: events and reviews) to add it to.
      type Part = { events?: unknown[]; reviews?: unknown[] };
      const doubts: [string, (a: Part) => Opts, string][] = [
        ["the read incomplete", (a) => ({ feedback: () => json(gqlAnswer({ ...a, more: true })) }), "more feedback than the read takes"],
        ["a close in the add's own second", (a) => ({ feedback: () => json(gqlAnswer({ ...a, events: [gqlEvent("closed", inSecond), ...(a.events ?? [])] })) }), "was closed at 2026-12-21T12:00:00Z, in the same second as agent-rework's add"],
        ["a close at a time that can't be read", (a) => ({ feedback: () => json(gqlAnswer({ ...a, events: [gqlEvent("closed", "not a time"), ...(a.events ?? [])] })) }), "a close or reopen of its PR #12 holds a time the read can't place"],
        ["an approval in the add's own second", (a) => ({ feedback: () => json(gqlAnswer({ ...a, reviews: [gqlReview("APPROVED", inSecond), ...(a.reviews ?? [])] })) }), "an approval of its PR #12 by the maintainer was made at 2026-12-21T12:00:00Z, in the same second"],
        ["an approval at a time that can't be read", (a) => ({ feedback: () => json(gqlAnswer({ ...a, reviews: [gqlReview("APPROVED", "then"), ...(a.reviews ?? [])] })) }), "an approval of its PR #12 by the maintainer holds a time the read can't place"],
        ["a window's start and feedback not the round's (the digest differs)", (a) => ({ feedback: () => json(gqlAnswer(a)), round: { since: "2026-12-20T11:00:00.000Z" } }), "isn't what the round started with"],
        ["a window's start that isn't a time", (a) => ({ feedback: () => json(gqlAnswer(a)), round: { since: "not a time" } }), "isn't a time"],
        ["an item made in the add's own second", (a) => ({ feedback: () => json(gqlAnswer({ ...a, comments: [gqlComment("Rename the helper."), gqlComment("At the add.", { createdAt: inSecond })] })) }), "made or edited in the same second as agent-rework's add"],
        ["an item's time that can't be read", (a) => ({ feedback: () => json(gqlAnswer({ ...a, comments: [gqlComment("Rename the helper.", { lastEditedAt: "then" })] })) }), "the maintainer's feedback holds a time"],
      ];
      for (const [act, part] of [["a close and reopen since the add", { events: reopen }], ["an approval by the maintainer since the add", { reviews: [approval] }]] as [string, Part][]) {
        for (const [doubt, opts] of doubts) {
          const x = await scenario(opts(part));
          ok(x.end?.kind === "short" && x.end.outcome === "work-failure" && x.end.labelKept === false && x.entry?.step8End === undefined && pushedNothing(x) && x.calls().renews === 0 && JSON.stringify(counted(x.pub)) === "[1]" && x.end.note.includes("since agent-rework's add"), `${act}, and ${doubt}: the act wins, short, counted (${x.end?.kind}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
        }
      }
      // No maintainer login: only a close or reopen can be certain, and it wins too.
      const noLogin = await scenario({ login: null, feedback: () => json(gqlAnswer({ events: reopen })) });
      ok(noLogin.end?.kind === "short" && JSON.stringify(counted(noLogin.pub)) === "[1]", `a close and reopen since the add, and no maintainerGithubLogin: the act wins, short, counted (${noLogin.end?.kind})`);
      // No certain act: each doubt alone ends the round marked step8End, uncounted, saying which.
      for (const [doubt, opts, says] of [...doubts, ["no maintainerGithubLogin, an approval since the add", () => ({ login: null, feedback: () => json(gqlAnswer({ reviews: [approval] })) }), "names no maintainerGithubLogin"]] as [string, (a: Part) => Opts, string][]) {
        const x = await scenario(opts({}));
        ok(x.end?.kind === "step8End" && x.end.outcome === "env-failure" && x.end.labelKept === true && x.entry?.step8End === true && pushedNothing(x) && x.calls().renews === 0 && JSON.stringify(counted(x.pub)) === "[]" && x.end.note.includes(says), `${doubt}, no certain act: an end marked step8End, uncounted, saying so (${x.end?.kind}, ${x.end?.note.slice(0, 140) ?? x.threw})`);
      }
    });

    await section("an item made, or edited, in a bound's own second ends the round marked step8End (SMD-5327 PR 2c-3b review pass 2, the maintainer's call of 2026-12-30, \"Fix it here\")", async () => {
      const answer = (o: Parameters<typeof gqlAnswer>[0]) => () => json(gqlAnswer(o));
      const AT_ADD = "made or edited in the same second as agent-rework's add (2026-12-21T12:00:00.000Z)";
      for (const [what, comments, says] of [
        ["an item of the maintainer's made in the add's own second", [gqlComment("Rename the helper."), gqlComment("At the add.", { createdAt: "2026-12-21T12:00:00Z" })], AT_ADD],
        ["the item the round took, edited in the add's own second", [gqlComment("Rename the helper.", { lastEditedAt: "2026-12-21T12:00:00Z" })], AT_ADD],
      ] as [string, unknown[], string][]) {
        const x = await scenario({ feedback: answer({ comments }) });
        ok(x.end?.kind === "step8End" && x.end.outcome === "env-failure" && x.end.labelKept === true && x.entry?.step8End === true && x.calls().feedbacks === 1 && x.sleeps.length === 0 && x.calls().renews === 0 && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[]" && x.end.note.includes(says), `${what}: an end marked step8End, the label kept, uncounted, not read again, its side of the bound unknown (${x.end?.kind}, ${x.end?.note.slice(0, 160) ?? x.threw})`);
      }
      const nextSecond = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper."), gqlComment("A second after.", { createdAt: "2026-12-21T12:00:01Z" })] }), real: true });
      ok(nextSecond.end?.kind === "pushed" && branchAt(nextSecond.w.gh) === nextSecond.w.head, `an item a second after the add's second: outside the window, ignored, the push lands (${nextSecond.end?.kind}, ${nextSecond.end?.note.slice(0, 120) ?? nextSecond.threw})`);
      const beforeStart = await scenario({ feedback: answer({ comments: [gqlComment("Rename the helper."), gqlComment("Before the start.", { createdAt: "2026-12-20T09:59:59Z" })] }), real: true });
      ok(beforeStart.end?.kind === "pushed", `an item a second before the window's start's second, the PR's opening (no PR holds one): outside the window, ignored, the push lands (${beforeStart.end?.kind})`);
      // After review pass 2: a window starting at the PR's opening holds nothing in its second, since nothing on a PR comes
      // before it opens; a later read's start keeps its second's doubt. The round took the item in that second each time.
      const atStart: FeedbackItem = { ...TAKEN[0], at: "2026-12-20T10:00:00Z", body: "At the start.", html: `<p dir="auto">At the start.</p>` };
      const tookIt = async (opened: string, real?: true) => {
        const w = world();
        updateRecord(w.dir, (r) => {
          if (r.round) r.round.taken = roundTakenDigest(SINCE, [...TAKEN, atStart]);
        });
        return await scenario({ w, round: { items: [...TAKEN, atStart] }, feedback: answer({ createdAt: opened, comments: [gqlComment("Rename the helper."), gqlComment("At the start.", { createdAt: "2026-12-20T10:00:00Z" })] }), real });
      };
      const opening = await tookIt(SINCE, true);
      ok(opening.end?.kind === "pushed" && branchAt(opening.w.gh) === opening.w.head && opening.entry?.step8End === undefined, `an item in the PR's opening second, the window starting at the opening, the round having taken it: in the window, nothing changed, the push lands (${opening.end?.kind}, ${opening.end?.note.slice(0, 120) ?? opening.threw})`);
      const laterRead = await tookIt("2026-12-19T10:00:00.000Z");
      ok(laterRead.end?.kind === "step8End" && laterRead.end.labelKept === true && laterRead.entry?.step8End === true && pushedNothing(laterRead) && laterRead.calls().renews === 0 && JSON.stringify(counted(laterRead.pub)) === "[]" && laterRead.end.note.includes("made in the same second as the window's start (2026-12-20T10:00:00.000Z)"), `the same item, the window starting at a later read in its second (the PR opened a day before): an end marked step8End, uncounted, its side of the start unknown (${laterRead.end?.kind}, ${laterRead.end?.note.slice(0, 160) ?? laterRead.threw})`);
    });

    await section("the push reads the acts and the window against agent-rework's add itself, never its entry's latest write (SMD-5327 PR 2c-3b review pass 2)", async () => {
      // The add at 12:00, its entry written again at 12:10 (Linear folding a later change in): the push reads 12:00.
      const folded: RoundLabels = { ...LABELS, reworkWrittenAt: Date.parse("2026-12-21T12:10:00.000Z") };
      const between = "2026-12-21T12:05:00Z";
      const approved = await scenario({ labels: folded, feedback: () => json(gqlAnswer({ reviews: [gqlReview("APPROVED", between)] })) });
      ok(approved.end?.kind === "short" && JSON.stringify(counted(approved.pub)) === "[1]" && approved.end.note.includes(`approved by the maintainer since agent-rework's add (at ${between})`), `an approval after the add and before its entry's latest write: an act since the add, short (${approved.end?.kind}, ${approved.end?.note.slice(0, 120) ?? approved.threw})`);
      const newer = await scenario({ labels: folded, feedback: () => json(gqlAnswer({ comments: [gqlComment("Rename the helper."), gqlComment("Between.", { createdAt: between })] })), real: true });
      ok(newer.end?.kind === "pushed" && branchAt(newer.w.gh) === newer.w.head, `an item made after the add and before its entry's latest write: outside the window, which ends at the add, the push lands (${newer.end?.kind}, ${newer.end?.note.slice(0, 120) ?? newer.threw})`);
    });

    await section("the round handed to the push held to the digest its record keeps (round-run.ts `roundTakenDigest`; SMD-5327 PR 2c-3b review pass 1)", async () => {
      const HANDED = "isn't what the round started with";
      // Each mismatch is one the window's compare alone passes: the item still in a later window's start, an HTML GitHub may render anew.
      for (const [what, round] of [
        ["another window's start", { since: "2026-12-20T11:00:00.000Z" }],
        ["the feedback's HTML other than the round took", { items: [{ ...TAKEN[0], html: "<p>Rename the helper, rendered anew.</p>" }] }],
        ["one item fewer", { items: [] }],
      ] as [string, { since?: string; items?: FeedbackItem[] }][]) {
        const x = await scenario({ round });
        ok(x.end?.kind === "step8End" && x.end.labelKept === true && x.entry?.step8End === true && x.calls().renews === 0 && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[]" && x.end.note.includes(HANDED), `${what} handed to the push: an end marked step8End, uncounted, nothing renewed or pushed (${x.end?.kind}, ${x.end?.note.slice(0, 140) ?? x.threw})`);
      }
      // The same feedback in a new object, its keys in another order: the digest reads canonical JSON.
      const reordered = TAKEN.map((i) => Object.fromEntries(Object.entries(i).reverse()) as FeedbackItem);
      const matching = await scenario({ round: { since: SINCE, items: reordered }, real: true });
      ok(Object.keys(reordered[0])[0] !== Object.keys(TAKEN[0])[0] && matching.end?.kind === "pushed" && branchAt(matching.w.gh) === matching.w.head, `the same window's start and feedback, its keys in another order: the digests agree, the push lands (${matching.end?.kind}, ${matching.end?.note.slice(0, 120) ?? matching.threw})`);
      // Review pass 2: a key whose value is undefined is no key in JSON, so the digest drops it.
      const unsetItems: FeedbackItem[] = [{ ...TAKEN[0], path: undefined }];
      const unset = await scenario({ round: { since: SINCE, items: unsetItems }, real: true });
      ok("path" in unsetItems[0] && unset.end?.kind === "pushed" && branchAt(unset.w.gh) === unset.w.head, `the same feedback with a key set to undefined: the digests agree, the push lands (${unset.end?.kind}, ${unset.end?.note.slice(0, 120) ?? unset.threw})`);
      const w = world();
      updateRecord(w.dir, (r) => {
        if (r.round) delete r.round.taken;
      });
      const none = await scenario({ w });
      ok(none.end?.kind === "step8End" && none.end.note.includes(HANDED), `a round's record keeping no digest: step8End (${none.end?.kind})`);
    });

    await section("no read token: the feedback's read ends the round at once, with no try and no wait (SMD-5327 PR 2c-3b review pass 1)", async () => {
      const x = await scenario({ githubToken: null });
      ok(x.end?.kind === "step8End" && x.end.outcome === "env-failure" && x.end.labelKept === true && x.entry?.step8End === true && x.calls().feedbacks === 0 && x.sleeps.length === 0 && x.calls().renews === 0 && pushedNothing(x) && JSON.stringify(counted(x.pub)) === "[]" && x.end.note.includes("no read token"), `an end marked step8End, uncounted, no read sent and no wait (${x.end?.kind}, ${x.calls().feedbacks}, ${JSON.stringify(x.sleeps)}, ${x.end?.note.slice(0, 120) ?? x.threw})`);
    });

    await section("the App's logins at the push: `input.bot`'s, the config slug's, or none (SMD-5327 PR 2c-3b review pass 1)", async () => {
      const after = "2026-12-21T12:30:00Z";
      // GitHub's GraphQL API names a Bot by its slug alone; the feedback read adds `[bot]` (rework-reads.ts `loginOf`).
      const byApp = (slug: string) => () => json(gqlAnswer({ reviews: [gqlReview("APPROVED", after, { author: { __typename: "Bot", login: slug } })] }));
      // The maintainer's login configured as one of the App's by mistake: the App's approval is never the maintainer's,
      // so no act; the window, the App's own left out, then lacks what the round took.
      const viaInput = await scenario({ bot: "runner-a[bot]", slug: "runner-b", login: "runner-a[bot]", feedback: byApp("runner-a") });
      ok(viaInput.end?.kind === "step8End" && !viaInput.end.note.includes("approved"), `the App's approval under the login \`roundPush\` is given (\`input.bot\`), configured as the maintainer's: no act (${viaInput.end?.kind}, ${viaInput.end?.note.slice(0, 120) ?? viaInput.threw})`);
      const viaSlug = await scenario({ bot: "runner-a[bot]", slug: "runner-b", login: "runner-b[bot]", feedback: byApp("runner-b") });
      ok(viaSlug.end?.kind === "step8End" && !viaSlug.end.note.includes("approved"), `the App's approval under its config slug's login (\`<slug>[bot]\`), configured as the maintainer's: no act (${viaSlug.end?.kind}, ${viaSlug.end?.note.slice(0, 120) ?? viaSlug.threw})`);
      const noneApproved = await scenario({ bot: null, slug: null, feedback: () => json(gqlAnswer({ reviews: [gqlReview("APPROVED", after)] })) });
      ok(noneApproved.end?.kind === "short" && noneApproved.end.note.includes("approved by the maintainer"), `no App login known (no \`input.bot\`, no slug): the maintainer's approval since the add still ends the round short (${noneApproved.end?.kind}, ${noneApproved.end?.note.slice(0, 120) ?? noneApproved.threw})`);
      const noneSame = await scenario({ bot: null, slug: null, real: true });
      ok(noneSame.end?.kind === "pushed", `no App login known, the feedback unchanged: the push lands (${noneSame.end?.kind}, ${noneSame.end?.note.slice(0, 120) ?? noneSame.threw})`);
    });

    await section("the claim's renewal before the push", async () => {
      const taken = await scenario({ renew: () => json({ code: "CLAIM_RELEASED", message: "released", ticketClosed: false }, 409) });
      ok(taken.end?.kind === "handed-over" && taken.end.outcome === "handed-over" && pushedNothing(taken) && taken.pub.claimLost?.why === "The claim was released by someone else, or taken over after it lapsed" && taken.pub.claimLost.closed === undefined, `a claim no longer the runner's: claimLost written into the published run's record, as step 0 writes one, and handed over, nothing pushed (${taken.end?.kind}, ${JSON.stringify(taken.pub.claimLost)})`);
      const closed = await scenario({ renew: () => json({ claim: { id: CLAIM, issue: TICKET.identifier }, ticketClosed: { status: "Done", statusType: "completed" } }) });
      ok(closed.end?.kind === "handed-over" && closed.pub.claimLost?.closed === true && pushedNothing(closed), "renewed but its ticket closed: claimLost marked closed, handed over");
      const flaky = await scenario({ renew: (k) => (k < 3 ? json({ code: "CLAIM_UNATTRIBUTED", message: "not yet", retryable: true }, 503) : RENEWED(k)), real: true });
      ok(flaky.end?.kind === "pushed" && flaky.calls().renews === 3 && JSON.stringify(flaky.sleeps) === "[30000,90000]", `a renewal to try again twice, then held: renewed on the third, the push lands (${flaky.calls().renews}, ${JSON.stringify(flaky.sleeps)})`);
      const down = await scenario({ brain: () => ({ ok: false, detail: "the brain at http://brain.test didn't answer" }) });
      ok(down.end?.kind === "step8End" && down.calls().brains === 3 && down.calls().renews === 0 && down.entry?.step8End === true && pushedNothing(down) && JSON.stringify(counted(down.pub)) === "[]" && down.pub.claimLost === undefined, `a brain not ready three times: an environment end marked step8End, nothing pushed, counted toward no cap (${down.end?.kind}, ${down.calls().brains})`);
      const gone = await scenario({ w: world({ token: false }) });
      ok(gone.end?.kind === "handed-over" && gone.calls().renews === 0 && pushedNothing(gone), `the claim's token gone: handed over, nothing renewed or pushed (${gone.end?.kind})`);
    });

    await section("main read again just before the push (the maintainer's call, 2026-12-28, item 18)", async () => {
      const w = world();
      moveMain(w, { [WORKFLOW]: "jobs:\n  checks:\n    steps: []\n" });
      const changed = await scenario({ w, fetchMain: fetchMainOf, real: true });
      ok(changed.end?.kind === "step7End" && changed.end.outcome === "env-failure" && changed.end.labelKept === true && pushedNothing(changed) && changed.entry?.step7End === true && changed.own.step === "gate" && JSON.stringify(counted(changed.pub)) === "[]", `a main that changed a workflow since step 7: an environment end marked step7End, nothing pushed, counted toward no cap (${changed.end?.kind}, ${changed.end?.note ?? changed.threw})`);
      const w2 = world();
      moveMain(w2, { "docs.txt": "no workflow\n" });
      const moved = await scenario({ w: w2, fetchMain: fetchMainOf, real: true });
      ok(moved.end?.kind === "pushed" && branchAt(moved.w.gh) === moved.w.head && moved.own.notes.some((x) => x.includes("with the workflow files of the head to push")), `a main moved with the head's workflows: carried on, the push lands (${moved.end?.kind})`);
      const unread = await scenario({ fetchMain: () => async () => ({ ok: false, detail: "GitHub didn't answer" }) });
      ok(unread.end?.kind === "step7End" && unread.entry?.step7End === true && pushedNothing(unread), "main unread: an environment end marked step7End, nothing pushed");
      const unkept = await scenario({ fetchMain: (x) => async () => ({ ok: true, sha: x.off, kept: false, detail: "a stale lock" }) });
      ok(unkept.end?.kind === "step7End" && unkept.entry?.step7End === true && pushedNothing(unkept), "a newer main not kept as the runner's ref: an end marked step7End all the same (any end, the runner's default, 2026-12-29)");
    });

    await section("the write order: the head on disk before git runs; the push's outcome and the end in one write", async () => {
      let seen: { pushedHead: string | null; pushed: string | undefined; endedAt: string | undefined; step: string } | null = null;
      let w: World | null = null;
      const watch: GitSpawn = async (argv, env) => {
        if (argv.includes("push") && w !== null) {
          const pub = readRecord(w.pubDir);
          const x = (pub.rounds ?? []).at(-1);
          seen = { pushedHead: x?.pushedHead ?? null, pushed: x?.pushed, endedAt: x?.endedAt, step: readRecord(w.dir).step };
        }
        return localGit(argv, env);
      };
      w = world();
      const s = await scenario({ w, real: watch });
      const at = seen as { pushedHead: string | null; pushed: string | undefined; endedAt: string | undefined; step: string } | null;
      ok(s.end?.kind === "pushed" && at !== null && at.pushedHead === s.w.head && at.pushed === undefined && at.endedAt === undefined && at.step === "publish", `as git pushes, the entry holds the head with no push's outcome and no end, the record at \`publish\` (${JSON.stringify(at)})`);
      // The clock read for the end throws: a stop after the push and before its end is written.
      let pushedYet = false;
      const stop = await scenario({ push: async (_k, x) => { land(x); pushedYet = true; return { ok: true }; }, now: () => { if (pushedYet) throw new Error("stopped"); return new Date("2026-12-22T12:00:00.000Z"); } });
      ok(stop.threw.includes("stopped") && branchAt(stop.w.gh) === stop.w.head && stop.entry?.pushedHead === stop.w.head && stop.entry.pushed === undefined && stop.entry.endedAt === undefined && readRounds(stop.pub).unsettled === 1 && stop.own.outcome === null, `stopped after the push and before its end: the entry holds the head alone, read as a push to settle (a \`maybe\`), never an outcome without an end (${stop.threw.slice(0, 60)}, ${JSON.stringify(stop.entry)})`);
    });

    await section("how each push ends (docs, \"The push\")", async () => {
      const workflow = await scenario({ push: async () => ({ ok: false, final: true, workflow: true, detail: "GitHub refused the push: [remote rejected] (refusing to allow a GitHub App to create or update workflow)" }) });
      ok(workflow.end?.kind === "step7End" && workflow.end.outcome === "env-failure" && workflow.end.labelKept === true && workflow.end.pushed === "no" && workflow.entry?.pushedHead === workflow.w.head && workflow.entry.pushed === "no" && workflow.entry.step7End === true && workflow.calls().pushes === 1, `refused for a workflow: no, an environment end marked step7End, the label kept (${workflow.end?.kind})`);
      ok(JSON.stringify(counted(workflow.pub)) === "[]" && readRounds(workflow.pub).pushedHead === workflow.w.startHead && readRounds(workflow.pub).unsettled === null, "and counted toward no cap, its head written notwithstanding; the head the runner last pushed still the one it started from (item 18, \"uncounted\")");
      const offHead = world();
      updateRecord(offHead.dir, (r) => { r.head = offHead.off; });
      const notDescending = await scenario({ w: { ...offHead, head: offHead.off }, real: true });
      ok(notDescending.end?.kind === "short" && notDescending.end.outcome === "work-failure" && notDescending.end.labelKept === false && notDescending.entry?.pushed === "no" && branchAt(notDescending.w.gh) === notDescending.w.startHead && fate(notDescending.own) === "round ended short", `a head off the one the round started from: refused before it was sent, the round ends short (${notDescending.end?.kind}, ${notDescending.end?.note.slice(0, 100) ?? notDescending.threw})`);
      const tw = world();
      sh(["-C", tw.bare, "config", "http.proxy", "http://evil.example:1"]);
      const tampered = await scenario({ w: tw, real: true });
      ok(tampered.end?.kind === "short" && tampered.end.pushed === "no" && branchAt(tw.gh) === tw.startHead, `a bare repository whose config was tampered with: short (${tampered.end?.kind})`);
      const sw = world();
      const mover = join(fixture, `w${seq++}-mover`);
      sh(["clone", "-q", "--branch", BRANCH, sw.gh, mover]);
      write(mover, { "p.txt": "a person's\n" });
      sh(["-C", mover, "add", "-A"]);
      sh(["-C", mover, "commit", "-q", "-m", "a person's push"]);
      sh(["-C", mover, "push", "-q", "origin", BRANCH]);
      const theirs = sh(["-C", mover, "rev-parse", "HEAD"]);
      const stale = await scenario({ w: sw, real: true });
      ok(stale.end?.kind === "handed-over" && stale.end.pushed === "no" && stale.entry?.pushed === "no" && branchAt(sw.gh) === theirs && stale.end.note.includes("moved or gone"), `the lease found the branch moved: handed over, the other push kept (${stale.end?.kind}, ${stale.end?.note.slice(0, 80)})`);
      const ruleset = await scenario({ push: async () => ({ ok: false, final: true, detail: "GitHub refused the push of x: [remote rejected] (push declined due to repository rule violations)" }) });
      ok(ruleset.end?.kind === "handed-over" && ruleset.end.pushed === "no" && ruleset.end.note.includes("GitHub refused the push") && ruleset.calls().pushes === 1, "another refusal of GitHub's: no, handed over");
      const forced = await scenario({ push: async () => ({ ok: false, final: true, overwritten: true, detail: "a forced update" }) });
      ok(forced.end?.kind === "handed-over" && forced.end.pushed === "yes" && forced.entry?.pushed === "yes" && forced.calls().pushes === 1, "a forced update: yes, handed over");
      const unsent = await scenario({ push: async (k) => (k < 3 ? { ok: false, unsent: true, detail: `no token (${k})` } : { ok: true }) });
      ok(unsent.end?.kind === "pushed" && unsent.calls().pushes === 3 && JSON.stringify(unsent.sleeps) === "[30000,90000]", `not sent twice, then sent: pushed on the third try, 30 s then 90 s (${unsent.calls().pushes}, ${JSON.stringify(unsent.sleeps)})`);
      const neverSent = await scenario({ push: async (k) => ({ ok: false, unsent: true, detail: `no token (${k})` }) });
      ok(neverSent.end?.kind === "env" && neverSent.end.outcome === "env-failure" && neverSent.end.labelKept === true && neverSent.end.pushed === "no" && neverSent.calls().pushes === 3 && neverSent.entry?.step8End === true && neverSent.entry.pushedHead === neverSent.w.head && JSON.stringify(counted(neverSent.pub)) === "[]", `never sent: three tries, then no, an environment end marked step8End, counted toward no cap (the maintainer's call, 2026-12-29, review pass 1, "Uncounted"; ${neverSent.end?.kind}, ${neverSent.calls().pushes}, ${JSON.stringify(counted(neverSent.pub))})`);
    });

    await section("a push not known to have landed: settled by where the branch is, never pushed again over its own", async () => {
      const passing = { ok: false as const, final: false, detail: "the push failed of x: [remote failure] (remote failed to report status)" };
      const landed = await scenario({ push: async (_k, w) => { land(w); return passing; } });
      ok(landed.end?.kind === "pushed" && landed.end.pushed === "yes" && landed.calls().pushes === 1 && landed.calls().reads === 1 && landed.sleeps.length === 0, `the branch at the round's head: yes, published, with no retry over its own landed push (${landed.end?.kind}, ${landed.calls().pushes} push(es))`);
      const again = await scenario({ push: async (k, w) => { if (k === 2) { land(w); return { ok: true }; } return passing; } });
      ok(again.end?.kind === "pushed" && again.calls().pushes === 2 && JSON.stringify(again.sleeps) === "[30000]", `the branch still at the head it started from: pushed again, landing (${again.calls().pushes}, ${JSON.stringify(again.sleeps)})`);
      const stuck = await scenario({ push: async () => passing });
      ok(stuck.end?.kind === "env" && stuck.end.pushed === "maybe" && stuck.calls().pushes === 3 && stuck.calls().reads === 3 && stuck.entry?.pushed === "maybe" && stuck.entry.step8End === true && readRounds(stuck.pub).unsettled === 1, `still there as read right after each of three tries: \`maybe\`, the last try's push perhaps landing after its read, an environment end marked step8End, for step 0 to settle (review pass 3; ${stuck.end?.kind}, ${stuck.end?.pushed}, ${stuck.calls().pushes})`);
      ok(stuck.end?.labelKept === true, `... its label kept, the last try's \`maybe\` end (the tidy; ${stuck.end?.labelKept})`);
      await stepZero(stuck.w);
      ok(readRecord(stuck.w.pubDir).rounds?.at(-1)?.pushed === "no" && JSON.stringify(counted(readRecord(stuck.w.pubDir))) === "[]" && readRecord(stuck.w.dir).outcome === "env-failure", `... step 0 then reads the PR: not landed, no, counted toward no cap (item 12), the round an environment end (${readRecord(stuck.w.pubDir).rounds?.at(-1)?.pushed})`);
      const someone = await scenario({ push: async (_k, w) => { sh(["-C", w.gh, "update-ref", `refs/heads/${BRANCH}`, w.main0]); return passing; } });
      ok(someone.end?.kind === "handed-over" && someone.end.pushed === "maybe" && someone.entry?.pushed === "maybe" && someone.entry.step8End === undefined && someone.calls().pushes === 1 && readRounds(someone.pub).unsettled === 1, "at another commit: left `maybe`, handed over, for step 0 to settle from the PR (review pass 1)");
      const deleted = await scenario({ push: async (k, w) => { if (k === 1) sh(["-C", w.gh, "update-ref", "-d", `refs/heads/${BRANCH}`]); return passing; } });
      ok(deleted.end?.kind === "handed-over" && deleted.end.pushed === "maybe" && deleted.entry?.pushed === "maybe" && deleted.calls().pushes === 1 && deleted.end.note.includes("is gone"), `the branch gone: left \`maybe\`, handed over, never pushed again (the tidy; ${deleted.end?.kind}, ${deleted.end?.pushed}, ${deleted.calls().pushes})`);
      const unread = await scenario({ push: async () => passing, branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
      ok(unread.end?.kind === "env" && unread.end.pushed === "maybe" && unread.entry?.pushed === "maybe" && unread.entry.step8End === true && unread.entry.endedAt !== undefined && readRounds(unread.pub).unsettled === 1 && JSON.stringify(counted(unread.pub)) === "[1]" && unread.calls().pushes === 1, `where the branch is unread: left \`maybe\`, an environment end marked step8End, counted while unsettled, for step 0 to settle from the PR (${unread.end?.kind})`);
      ok(unread.end?.labelKept === true, `... its label kept, the branch-unread \`maybe\` end (the tidy; ${unread.end?.labelKept})`);
      const threw = await scenario({ push: async () => { throw new Error("socket closed"); } });
      ok(threw.end?.kind === "env" && threw.end.pushed === "maybe" && threw.calls().reads === 3, `a push that threw is read as one not known to have landed (${threw.end?.kind}, ${threw.end?.pushed}, ${threw.calls().reads} reads)`);
    });

    await section("the records as every reader takes them (record.ts `readRounds`)", async () => {
      const base: ReworkRound = { n: 1, run: "r1", readAt: "2026-12-22T09:00:00.000Z", sessionStarted: true, pushedHead: "a".repeat(40), endedAt: "2026-12-22T10:00:00.000Z" };
      const of = (x: Partial<ReworkRound>) => readRounds({ head: "b".repeat(40), rounds: [{ ...base, ...x }] });
      ok(of({ pushed: "no", step7End: true }).counted.length === 0 && of({ pushed: "no", step8End: true }).counted.length === 0 && of({ pushed: "no" }).counted.length === 1, "a head whose push is `no` on an entry marked step7End (refused for a workflow) or step8End (never sent, or sent and never landed) counts toward no cap; one `no` unmarked counts");
      ok(of({ pushed: "maybe", step7End: true }).unsettled === 1 && of({ pushed: "yes", step7End: true }).pushedHead === "a".repeat(40), "a head so marked whose push may have landed, or did, is still read (its push not `no`)");
      ok(of({ pushedHead: null, pushed: undefined, step8End: true }).counted.length === 0 && of({ pushedHead: null, pushed: undefined }).counted.length === 1, "a step8End round with no head counts toward no cap, as an `again` or step7End one; one unmarked counts");
      const closed = await scenario({ step8: () => ({ ok: false, reason: "SMD-9 was closed (Done)", closed: true }) });
      ok(of({ pushedHead: null, pushed: undefined, closed: true }).counted.length === 1 && closed.entry?.closed === true && JSON.stringify(counted(closed.pub)) === "[1]", `a \`closed\` round (step 8 found the ticket closed) counts toward the cap, as \`RoundPushEnd\` says (the tidy; ${JSON.stringify(counted(closed.pub))})`);
    });

    await section("a round whose records aren't run()'s pushable round: refused, nothing written", async () => {
      const w = world();
      updateRecord(w.dir, (r) => { r.step = "review"; r.gate = null; });
      const s = await scenario({ w });
      ok(s.threw.includes("isn't at a gate that passed") && s.log.length === 0 && s.entry?.endedAt === undefined && s.own.outcome === null, `a record not at its gate: refused before any read or write (${s.threw.slice(0, 100)})`);
      const w2 = world();
      updateRecord(w2.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.pushedHead = "c".repeat(40); });
      const t = await scenario({ w: w2 });
      ok(t.threw.includes("holds a head or a push already") && t.log.length === 0, "an entry holding a head already: refused, so a push is never made twice");
      // round-run.ts `writeRoundHead` itself: a round writes its head once.
      const w3 = world();
      writeRoundHead(w3.pubDir, 1, ROUND, w3.head);
      let twice = "";
      try {
        writeRoundHead(w3.pubDir, 1, ROUND, w3.off);
      } catch (e) {
        twice = String((e as Error)?.message ?? e);
      }
      ok(twice.includes("holds a push already") && readRecord(w3.pubDir).rounds?.at(-1)?.pushedHead === w3.head, `writeRoundHead writes a round's head once: a second write throws, the first kept (${twice.slice(0, 80)})`);
    });

    await section("review pass 1: a round's own outcome ends as its push did, once step 0 settles it (reconcile.ts `settleRound`, `settleRoundPush`)", async () => {
      // Stopped after its head was written, and after its step to publish too, its push landing or not (reviewer A's crash states).
      for (const [where, toPublish] of [["after its head was written", false], ["after its step to publish", true]] as const) {
        for (const landedThere of [true, false]) {
          const w = world();
          writeRoundHead(w.pubDir, 1, ROUND, w.head);
          if (toPublish) updateRecord(w.dir, (r) => { r.step = "publish"; });
          if (landedThere) land(w);
          await stepZero(w);
          const own = readRecord(w.dir);
          const pub = readRecord(w.pubDir);
          const e = pub.rounds?.at(-1);
          ok(landedThere ? own.outcome === "published" && fate(own) === "round pushed" && own.died !== undefined && e?.pushed === "yes" && readRounds(pub).pushedHead === w.head : own.outcome === "work-failure" && fate(own) === "round ended short" && e?.pushed === "no" && readRounds(pub).pushedHead === w.startHead, `stopped ${where}, its push ${landedThere ? "landed: a round that pushed, fate round pushed" : "not landed: a work failure, fate round ended short"} (${own.outcome}, ${fate(own)}, ${e?.pushed})`);
          ok(JSON.stringify(counted(pub)) === "[1]", `... and counted, as a round that died after its head is (${JSON.stringify(counted(pub))})`);
        }
      }
      // roundPush's own `maybe` (where the branch is unread), its push landing or not.
      const passing = { ok: false as const, final: false, detail: "the push failed of x: [remote failure] (remote failed to report status)" };
      for (const landedThere of [true, false]) {
        const s = await scenario({ push: async (_k, w) => { if (landedThere) land(w); return passing; }, branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
        const said = await stepZero(s.w);
        const own = readRecord(s.w.dir);
        const pub = readRecord(s.w.pubDir);
        const e = pub.rounds?.at(-1);
        ok(landedThere ? own.outcome === "published" && fate(own) === "round pushed" && readReading(s.w.dir)?.report.fate === "round pushed" && e?.pushed === "yes" && e.outcome === "published" && JSON.stringify(counted(pub)) === "[1]" && said.some((t) => t.includes("own record made published")) : own.outcome === "env-failure" && fate(own) === "round environment end" && e?.pushed === "no" && e.step8End === true && e.outcome === "env-failure" && JSON.stringify(counted(pub)) === "[]", `its push left \`maybe\` by roundPush, step 0 finding it ${landedThere ? "landed: the record made published, its kept report and its entry too, counted" : "not landed: an environment end, counted toward no cap (the maintainer's call, 2026-12-29, review pass 1)"} (${own.outcome}, ${e?.pushed}, ${e?.outcome}, ${JSON.stringify(counted(pub))})`);
      }
      // Stopped between that `maybe` entry's end and the round's own outcome: settled by the entry, then by the push.
      for (const landedThere of [true, false]) {
        const s = await scenario({ push: async (_k, w) => { if (landedThere) land(w); return passing; }, branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
        updateRecord(s.w.dir, (r) => { r.outcome = null; r.endedAt = null; });
        await stepZero(s.w);
        const own = readRecord(s.w.dir);
        ok(own.outcome === (landedThere ? "published" : "env-failure") && own.died === undefined, `stopped between its \`maybe\` entry's end and its own outcome, its push ${landedThere ? "landed: published" : "not landed: an environment end"} (${own.outcome})`);
      }
      // A push step 0 found landed before the round settled (its entry `yes` already, the round's leftovers not ended then).
      const early = world();
      writeRoundHead(early.pubDir, 1, ROUND, early.head);
      land(early);
      updateRecord(early.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.pushed = "yes"; });
      await stepZero(early);
      ok(readRecord(early.dir).outcome === "published" && readRecord(early.pubDir).rounds?.at(-1)?.pushed === "yes", `a round found dead whose entry already holds its push landed: settled a round that pushed (${readRecord(early.dir).outcome})`);
      const earlyEnded = await scenario({ push: async (_k, w) => { land(w); return passing; }, branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
      updateRecord(earlyEnded.w.dir, (r) => { r.outcome = null; r.endedAt = null; });
      updateRecord(earlyEnded.w.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.pushed = "yes"; });
      await stepZero(earlyEnded.w);
      ok(readRecord(earlyEnded.w.dir).outcome === "published", `a round stopped before its own outcome, its \`maybe\` entry since settled landed: settled published, not the entry's environment end (${readRecord(earlyEnded.w.dir).outcome})`);
    });

    await section("review pass 1: a push that may have landed under someone else's is left `maybe`, handed over, for step 0 to settle", async () => {
      // Landed, answered with a failure that may pass, then a person pushed over it before the branch was read (reviewer B's "landed-then-person").
      const w = world();
      let theirs = "";
      const lp = await scenario({ w, real: async (a, e) => { const r = await localGit(a, e); if (a.includes("push")) { theirs = personPush(w); return PASSING_OUT; } return r; } });
      ok(lp.end?.kind === "handed-over" && lp.end.pushed === "maybe" && lp.entry?.pushed === "maybe" && branchAt(w.gh) === theirs && readRounds(lp.pub).unsettled === 1, `landed, then a person pushed over it: \`maybe\`, handed over (${lp.end?.kind}, ${lp.end?.pushed}, ${lp.end?.note.slice(0, 80) ?? lp.threw})`);
      await stepZero(w);
      const e = readRecord(w.pubDir).rounds?.at(-1);
      ok(e?.pushed === "yes" && readRecord(w.dir).outcome === "handed-over" && JSON.stringify(counted(readRecord(w.pubDir))) === "[1]", `step 0 finds the round's head among the PR's commits: landed, the round still handed over, counted (${e?.pushed}, ${readRecord(w.dir).outcome})`);
      // A try sent and not known to have landed, the branch then at the head it started from; a person pushes before the
      // next try, whose lease finds the branch moved (reviewer B's "toctou-retry").
      const t = world();
      let k = 0;
      const tt = await scenario({ w: t, real: async (a, e2) => { if (a.includes("push")) { k++; if (k === 1) return PASSING_OUT; personPush(t); } return localGit(a, e2); } });
      ok(tt.end?.kind === "handed-over" && tt.end.pushed === "maybe" && tt.entry?.pushed === "maybe" && tt.calls().pushes === 2 && tt.end.note.includes("moved or gone"), `a stale lease after a try that may have landed: \`maybe\`, handed over (${tt.end?.kind}, ${tt.end?.pushed}, ${tt.calls().pushes})`);
      await stepZero(t);
      ok(readRecord(t.pubDir).rounds?.at(-1)?.pushed === "no" && readRecord(t.dir).outcome === "handed-over", `step 0 finds the round's head not among the PR's commits: not landed, the round handed over (${readRecord(t.pubDir).rounds?.at(-1)?.pushed})`);
      // A stale lease with no try sent before is the other push's: no (as before).
      const sw = world();
      personPush(sw);
      const st = await scenario({ w: sw, real: true });
      ok(st.end?.kind === "handed-over" && st.end.pushed === "no", "a stale lease on the first try: no, handed over");
    });

    await section("review pass 1: main read again after step 7 merged a newer main (item 18's `back`, and the `merged` it is read against)", async () => {
      // Step 7 merged M1; main since reset back to the round's own main: `back`, an end marked step7End, no push.
      const wb = world();
      const m1 = moveMain(wb, { "docs.txt": "step 7's main\n" });
      sh(["-C", wb.bare, "fetch", "-q", "--no-tags", wb.gh, `${m1}:refs/heads/m1`]);
      sh(["-C", wb.gh, "update-ref", "refs/heads/main", wb.main0]);
      const back = await scenario({ w: wb, fetchMain: fetchMainOf, step7Merge: { commit: wb.head, main: m1 }, real: true });
      ok(back.end?.kind === "step7End" && back.end.outcome === "env-failure" && back.end.labelKept === true && pushedNothing(back) && back.entry?.step7End === true && back.end.note.includes("with no merge"), `main reset back to the round's own main after step 7 merged another: an end marked step7End, nothing pushed (${back.end?.kind}, ${back.end?.note.slice(0, 160) ?? back.threw})`);
      // Main still at the M1 step 7 merged, which changed a workflow: carried on, pushed.
      const wm = world();
      const m1w = moveMain(wm, { [WORKFLOW]: "jobs:\n  checks:\n    steps: []\n" });
      const kept = await scenario({ w: wm, fetchMain: fetchMainOf, step7Merge: { commit: wm.head, main: m1w }, real: true });
      ok(kept.end?.kind === "pushed" && branchAt(wm.gh) === wm.head && kept.own.notes.some((x) => x.includes("the main step 7 merged")), `main still at the main step 7 merged: carried on, the push lands (${kept.end?.kind}, ${kept.end?.note.slice(0, 120) ?? kept.threw})`);
    });

    await section("review pass 1: each precondition refuses, nothing read or written", async () => {
      const refused = async (what: string, words: string, setup: (w: World) => void, input: Opts["input"] = {}) => {
        const w = world();
        setup(w);
        const s = await scenario({ w, input });
        ok(s.threw.includes(words) && s.log.length === 0 && s.untouched && s.calls().pushes === 0, `${what}: refused before any read or write (${s.threw.slice(0, 110) || "no refusal"})`);
      };
      await refused("a head that is no full commit id", "no full commit id", () => {}, { head: "not-a-commit" });
      await refused("a head it started from that is no full commit id", "no full commit id", () => {}, { startHead: "abc" });
      await refused("a branch the runner doesn't push", "is no branch the runner pushes", (w) => { updateRecord(w.pubDir, (r) => { r.branch = "feature/x"; }); }, { branch: "feature/x" });
      await refused("a record that is no round's", "its record is no round's", (w) => { updateRecord(w.dir, (r) => { (r as { round: unknown }).round = []; }); });
      await refused("a record of another round's number", "its record is round 2's", (w) => { updateRecord(w.dir, (r) => { if (r.round) r.round.n = 2; }); }, { n: 1 });
      await refused("a record of another published run", "its record is of the published run", (w) => { updateRecord(w.dir, (r) => { if (r.round) r.round.published = "2026-12-19T10-00-00-000Z"; }); });
      await refused("a record that started from another head", "its record started from another head", (w) => { updateRecord(w.dir, (r) => { if (r.round) r.round.startHead = w.off; }); });
      await refused("a gate that failed", "isn't at a gate that passed", (w) => { updateRecord(w.dir, (r) => { r.gate = { pass: false, failed: ["x"], ciCheckFiles: [] }; }); });
      await refused("a record whose head is another", "its record's head is", (w) => { updateRecord(w.dir, (r) => { r.head = w.off; }); });
      await refused("a published run of another PR", "names another PR, branch or claim", (w) => { updateRecord(w.pubDir, (r) => { r.pr = 13; }); });
      await refused("a published run of another branch", "names another PR, branch or claim", (w) => { updateRecord(w.pubDir, (r) => { r.branch = "agent/smd-9-another"; }); });
      await refused("a published run of another claim", "names another PR, branch or claim", (w) => { updateRecord(w.pubDir, (r) => { r.claimId = "99999999-2222-3333-4444-555555555555"; }); });
      await refused("an entry not there", "its entry isn't in the published run's record", (w) => { updateRecord(w.pubDir, (r) => { r.rounds = []; }); });
      await refused("an entry already ended", "its entry has ended", (w) => { updateRecord(w.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.endedAt = "2026-12-22T11:30:00.000Z"; }); });
      // Review pass 2: one row for each clause the rows above left to another.
      await refused("a record already settled, at its gate that passed", "isn't at a gate that passed", (w) => { updateRecord(w.dir, (r) => { r.outcome = "env-failure"; r.endedAt = "2026-12-22T11:30:00.000Z"; }); });
      await refused("a record whose gate passed, at its push's step already (a push begun before a stop)", "isn't at a gate that passed", (w) => { updateRecord(w.dir, (r) => { r.step = "publish"; }); });
      await refused("an entry whose push is said already, with no head or end", "holds a head or a push already", (w) => { updateRecord(w.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.pushed = "no"; }); });
      await refused("an entry of its number but another run's", "its entry isn't in the published run's record", (w) => { updateRecord(w.pubDir, (r) => { const x = r.rounds?.at(-1); if (x) x.run = "2026-12-21T10-00-00-000Z"; }); });
    });

    await section("review pass 2: a try sent and not known to have landed, then tries never sent: where the branch is read once more, never `no` unread", async () => {
      const passing = { ok: false as const, final: false, detail: "the push failed of x: [remote failure] (remote failed to report status)" };
      const unsent = { ok: false as const, unsent: true as const, detail: "no token could be minted" };
      // Reviewer B's P1: the first try sent, the branch then still at the head it started from; that push lands late,
      // during two tries never sent.
      const late = await scenario({ push: async (k, w) => { if (k === 1) return passing; if (k === 2) land(w); return unsent; }, branchHead: async (k, w) => ({ ok: true, sha: k === 1 ? w.startHead : (branchAt(w.gh) ?? "") }) });
      ok(late.end?.kind === "pushed" && late.end.outcome === "published" && late.entry?.pushed === "yes" && late.own.outcome === "published" && late.calls().pushes === 3 && late.calls().reads === 2 && JSON.stringify(counted(late.pub)) === "[1]", `landed late, the tries after never sent: the branch read once more, at the round's head, yes and published (${late.end?.kind}, ${late.end?.pushed}, ${late.calls().reads})`);
      const still = await scenario({ push: async (k) => (k === 1 ? passing : unsent), branchHead: async (_k, w) => ({ ok: true, sha: w.startHead }) });
      ok(still.end?.kind === "env" && still.entry?.pushed === "no" && still.entry.step8End === true && still.calls().reads === 2 && still.end.note.includes("the tries after couldn't be sent") && JSON.stringify(counted(still.pub)) === "[]", `not landed, the tries after never sent: read once more, still at the head it started from, no, an end marked step8End (${still.end?.kind}, ${still.calls().reads})`);
      const unread = await scenario({ push: async (k) => (k === 1 ? passing : unsent), branchHead: async (k, w) => (k === 1 ? { ok: true, sha: w.startHead } : { ok: false, detail: "GitHub didn't answer" }) });
      ok(unread.end?.kind === "env" && unread.entry?.pushed === "maybe" && unread.entry.step8End === true && readRounds(unread.pub).unsettled === 1, `the branch unread on that last read: \`maybe\`, for step 0 to settle (${unread.end?.kind}, ${unread.entry?.pushed})`);
      const moved = await scenario({ push: async (k) => (k === 1 ? passing : unsent), branchHead: async (k, w) => ({ ok: true, sha: k === 1 ? w.startHead : w.off }) });
      ok(moved.end?.kind === "handed-over" && moved.entry?.pushed === "maybe", `the branch moved elsewhere by that last read: \`maybe\`, handed over (${moved.end?.kind}, ${moved.entry?.pushed})`);
      // Never sent at all: no read of the branch.
      const never = await scenario({ push: async () => unsent });
      ok(never.end?.kind === "env" && never.entry?.pushed === "no" && never.calls().reads === 0, `never sent: no read of the branch, no (${never.end?.kind}, ${never.calls().reads})`);
    });

    await section("review pass 1: the claim's renewal and its token, each way it can end", async () => {
      // A claim lost: written with the entry's end in one write, at one clock read (a second would throw, a stop), so no
      // stop leaves one without the other.
      const one = await scenario({ renew: () => json({ code: "CLAIM_RELEASED", message: "released", ticketClosed: false }, 409), now: (k) => { if (k > 1) throw new Error("stopped"); return new Date("2026-12-22T12:00:00.000Z"); } });
      ok(one.threw === "" && one.pub.claimLost !== undefined && one.entry?.endedAt !== undefined && one.pub.claimLost.at === one.entry.endedAt, `claimLost and the entry's end in one write, at one time (${one.threw || "no stop"}, ${one.pub.claimLost?.at}, ${one.entry?.endedAt})`);
      // An earlier claimLost is kept.
      const ew = world();
      updateRecord(ew.pubDir, (r) => { r.claimLost = { at: "2026-12-21T00:00:00.000Z", why: "an earlier loss" }; });
      const earlier = await scenario({ w: ew, renew: () => json({ code: "CLAIM_RELEASED", message: "released", ticketClosed: false }, 409) });
      ok(earlier.end?.kind === "handed-over" && earlier.pub.claimLost?.why === "an earlier loss" && earlier.pub.claimLost.at === "2026-12-21T00:00:00.000Z", `an earlier claimLost kept, as step 0 keeps one (${JSON.stringify(earlier.pub.claimLost)})`);
      // The token: one that isn't a token, a directory in its place, one of another claim.
      const garbage = world();
      writeFileSync(join(claimsDir(garbage.runnerDir), `${CLAIM}.json`), "not a token\n", { mode: 0o600 });
      const g = await scenario({ w: garbage });
      ok(g.end?.kind === "step8End" && g.end.labelKept === true && g.entry?.step8End === true && g.calls().renews === 0 && pushedNothing(g) && JSON.stringify(counted(g.pub)) === "[]", `a token file that can't be read: an end marked step8End, not handed over (${g.end?.kind})`);
      const odd = world();
      rmSync(join(claimsDir(odd.runnerDir), `${CLAIM}.json`));
      mkdirSync(join(claimsDir(odd.runnerDir), `${CLAIM}.json`));
      const od = await scenario({ w: odd });
      ok(od.end?.kind === "step8End" && od.calls().renews === 0 && pushedNothing(od), `a directory in the token's place: an end marked step8End (${od.end?.kind})`);
      const other = world();
      const OTHER = "99999999-2222-3333-4444-555555555555";
      writeToken(claimsDir(other.runnerDir), { id: OTHER, token: "wc_other_token", ticket: TICKET.identifier, piece: null, lease_seconds: WEEK });
      renameSync(join(claimsDir(other.runnerDir), `${OTHER}.json`), join(claimsDir(other.runnerDir), `${CLAIM}.json`));
      const ot = await scenario({ w: other });
      ok(ot.end?.kind === "step8End" && ot.calls().renews === 0 && pushedNothing(ot) && ot.end.note.includes(OTHER), `a token of another claim in its place: never sent, an end marked step8End (${ot.end?.kind})`);
      // No brain key: tried, then step8End, nothing sent.
      const nokey = await scenario({ brainKey: "" });
      ok(nokey.end?.kind === "step8End" && nokey.calls().renews === 0 && nokey.calls().brains === 3 && pushedNothing(nokey), `no brain key: three tries, nothing sent, an end marked step8End (${nokey.end?.kind}, ${nokey.calls().renews})`);
    });

    await section("review pass 1: a claim that may have lapsed is listed before the push (as step 0 lists it)", async () => {
      const row = (id: string, claimedAt: string, renewedAt: string | null = null) => ({ id, issue: TICKET.identifier, piece: null, holder: "x", holderKind: "agent", label: "l", claimedAt, renewedAt, expiresAt: "2027-01-05T00:00:00.000Z", releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, state: "live" });
      const OTHER = "99999999-2222-3333-4444-555555555555";
      // The runner's own claim, renewed by the very renewal before the list, as a real list holds it.
      const mine = row(CLAIM, "2026-12-20T10:00:00.000Z", "2026-12-22T12:00:00.000Z");
      const leased = (end: string | undefined, more: (r: RunRecord) => void = () => {}): World => {
        const w = world();
        updateRecord(w.pubDir, (r) => { r.leaseEnd = end; more(r); });
        return w;
      };
      const lostOnce: Renew = (k) => { if (k === 1) throw new Error("socket hang up"); return RENEWED(k); };
      // A try whose answer was lost, within the lease's end: no lapse was possible, so nothing is listed, and a sibling
      // piece's claim renewed meanwhile hands nothing over (review pass 2: before, it read as a lapse).
      const lost = await scenario({ w: leased("2026-12-27T12:00:00.000Z"), renew: lostOnce, list: () => json({ claims: [mine, row(OTHER, "2026-12-18T00:00:00.000Z", "2026-12-22T09:00:00.000Z")], truncated: false }) });
      ok(lost.end?.kind === "pushed" && lost.calls().renews === 2 && lost.calls().lists === 0 && lost.pub.claimLost === undefined, `a renewal whose answer was lost within the lease's end, a sibling claim renewed meanwhile: nothing listed, nothing handed over, the push goes on (review pass 2; ${lost.end?.kind}, ${lost.calls().lists})`);
      // The same past the lease's end, another claim made since it: handed over.
      const lostPast = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), renew: lostOnce, list: () => json({ claims: [mine, row(OTHER, "2026-12-22T09:00:00.000Z")], truncated: false }) });
      ok(lostPast.end?.kind === "handed-over" && lostPast.pub.claimLost?.why === LAPSED_OTHERS && lostPast.calls().renews === 2 && lostPast.calls().lists === 1 && pushedNothing(lostPast), `a renewal whose answer was lost past the lease's end, another claim made since it: listed, handed over, nothing pushed (${lostPast.end?.kind}, ${lostPast.calls().lists})`);
      // Past the lease's end as the published run's record knows it: listed.
      const lapsed = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), list: () => json({ claims: [mine, row(OTHER, "2026-12-19T00:00:00.000Z", "2026-12-22T06:00:00.000Z")], truncated: false }) });
      ok(lapsed.end?.kind === "handed-over" && lapsed.pub.claimLost?.why === LAPSED_OTHERS && lapsed.calls().lists === 1 && pushedNothing(lapsed), `past the lease's end, another claim renewed since it: handed over (${lapsed.end?.kind})`);
      const older = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), list: () => json({ claims: [mine, row(OTHER, "2026-12-19T00:00:00.000Z", "2026-12-21T06:00:00.000Z")], truncated: false }) });
      ok(older.end?.kind === "pushed" && older.calls().lists === 1, `past the lease's end, the other claim older than it, the runner's own renewed just now: the push goes on (${older.end?.kind})`);
      const atBound = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), list: () => json({ claims: [mine, row(OTHER, "2026-12-19T00:00:00.000Z", "2026-12-22T00:00:00.000Z")], truncated: false }) });
      ok(atBound.end?.kind === "pushed" && atBound.calls().lists === 1, `past the lease's end, the other claim renewed at that end exactly, not since: the push goes on (${atBound.end?.kind})`);
      // A bound that can't be read (no lease's end, a start that isn't a time): listed, since the runner's own claim was
      // made; without the runner's own in the list, every other counts.
      const noBound = (): World => leased(undefined, (r) => { r.startedAt = "not a time"; });
      const nbSince = await scenario({ w: noBound(), list: () => json({ claims: [mine, row(OTHER, "2026-12-21T00:00:00.000Z")], truncated: false }) });
      ok(nbSince.end?.kind === "handed-over" && nbSince.pub.claimLost?.why === LAPSED_OTHERS && nbSince.calls().lists === 1, `no bound that reads, another claim made after the runner's own: listed, handed over (${nbSince.end?.kind}, ${nbSince.calls().lists})`);
      const nbOlder = await scenario({ w: noBound(), list: () => json({ claims: [mine, row(OTHER, "2026-12-19T00:00:00.000Z")], truncated: false }) });
      ok(nbOlder.end?.kind === "pushed" && nbOlder.calls().lists === 1, `no bound that reads, the other claim made before the runner's own and never renewed: the push goes on (${nbOlder.end?.kind})`);
      const nbNoOwn = await scenario({ w: noBound(), list: () => json({ claims: [row(OTHER, "2026-12-19T00:00:00.000Z")], truncated: false }) });
      ok(nbNoOwn.end?.kind === "handed-over" && nbNoOwn.calls().lists === 1, `no bound that reads and the runner's own not listed: every other claim counts, handed over (${nbNoOwn.end?.kind})`);
      // A renewal that revived the claim and named no claim made meanwhile: its answer is the brain's own word, nothing listed.
      const revived = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), renew: () => json({ claim: { id: CLAIM, issue: TICKET.identifier, expiresAt: "2027-01-05T00:00:00.000Z" }, lapsed: { at: "2026-12-22T00:00:00.000Z", claimedSince: [], moreSince: 0 } }), list: () => json({ claims: [mine, row(OTHER, "2026-12-22T09:00:00.000Z")], truncated: false }) });
      ok(revived.end?.kind === "pushed" && revived.calls().lists === 0, `past the lease's end, a renewal that revived the claim naming none made meanwhile: nothing listed, the push goes on (${revived.end?.kind}, ${revived.calls().lists})`);
      // At the lease's end exactly: no list.
      const at = world();
      updateRecord(at.pubDir, (r) => { r.leaseEnd = "2026-12-22T12:00:00.000Z"; });
      const atEnd = await scenario({ w: at });
      ok(atEnd.end?.kind === "pushed" && atEnd.calls().lists === 0, `at the lease's end, not past it: no list (${atEnd.calls().lists})`);
      // The list unread every time: tried as the renewal is, then an end marked step8End.
      const unlisted = await scenario({ w: leased("2026-12-22T00:00:00.000Z"), list: () => json({ message: "down" }, 503) });
      ok(unlisted.end?.kind === "step8End" && unlisted.end.labelKept === true && unlisted.calls().lists === 3 && JSON.stringify(unlisted.sleeps) === "[30000,90000]" && pushedNothing(unlisted) && unlisted.pub.claimLost === undefined && JSON.stringify(counted(unlisted.pub)) === "[]", `the claims unlisted three times: an end marked step8End, nothing pushed (${unlisted.end?.kind}, ${unlisted.calls().lists})`);
    });

    await section("review pass 3: a claim lost is step 0's hand-over, settled once at its next tick (`RoundPushEnd.claimLost`)", async () => {
      // Reviewer B's p3: the renewal answers CLAIM_RELEASED.
      const lost = await scenario({ renew: () => json({ code: "CLAIM_RELEASED", message: "released", ticketClosed: false }, 409) });
      ok(lost.end?.kind === "handed-over" && lost.end.claimLost === true && lost.end.acted === true && lost.end.closed === false && lost.entry?.acted === true && lost.pub.claimLost !== undefined, `the renewal saying the claim was released: \`claimLost\` true, an act (${JSON.stringify(lost.end && { claimLost: lost.end.claimLost, acted: lost.end.acted })})`);
      const first = await stepZero(lost.w);
      const settled = readRecord(lost.w.pubDir);
      const second = await stepZero(lost.w);
      const after = readRecord(lost.w.pubDir);
      const settles = [...first, ...second].filter((l) => l.includes("settled handed-over"));
      ok(settled.outcome === "handed-over" && settled.prEnd?.state === "taken" && after.endedAt === settled.endedAt && settles.length === 1, `step 0's next tick settles the published run taken, once over two ticks, owing the release, the label and the comment itself (${settled.outcome}, ${settled.prEnd?.state}, ${settles.length})`);
      const gone = await scenario({ w: world({ token: false }) });
      ok(gone.end?.claimLost === true && gone.end.acted === true && gone.pub.claimLost === undefined, `the claim's token gone: \`claimLost\` true, nothing written into the published run's record (${gone.end?.claimLost})`);
      await stepZero(gone.w);
      ok(readRecord(gone.w.pubDir).outcome === "handed-over" && readRecord(gone.w.pubDir).prEnd?.state === "taken", `... step 0 settles it taken at its next tick (${readRecord(gone.w.pubDir).prEnd?.state})`);
      const acted = await scenario({ step8: () => ({ ok: false, reason: "assigned to someone", acted: true }) });
      ok(acted.end?.claimLost === false && (await scenario({ real: true })).end?.claimLost === false, "step 8's act, and a push that landed: `claimLost` false");
    });

    await section("review pass 3: step 8's `closed` and `acted` kept in the entry; its read limits said as nobody's act", async () => {
      const closed = await scenario({ step8: () => ({ ok: false, reason: "SMD-9 was closed (Done)", closed: true }) });
      ok(closed.end?.closed === true && closed.end.acted === false && closed.entry?.closed === true && closed.entry.acted === undefined && closed.entry.outcome === "handed-over", `\`closed\`: the end and the entry marked closed, not \`acted\` (${JSON.stringify(closed.entry && { closed: closed.entry.closed, acted: closed.entry.acted })})`);
      // A stop between the entry's end and the round's own record (that record unwritable): step 0 settles it from the
      // entry, the ticket's closing said.
      const cw = world();
      chmodSync(cw.dir, 0o500);
      let stopped: Awaited<ReturnType<typeof scenario>> | null = null;
      try {
        stopped = await scenario({ w: cw, step8: () => ({ ok: false, reason: "SMD-9 was closed (Done)", closed: true }) });
      } finally {
        chmodSync(cw.dir, 0o700);
      }
      ok(process.getuid?.() === 0 || (stopped?.threw !== "" && stopped?.entry?.closed === true && readRecord(cw.dir).outcome === null), `stopped before the round's own record: the entry ended, marked closed, its record without an outcome (${stopped?.threw.slice(0, 60)})`);
      await stepZero(cw);
      ok(process.getuid?.() === 0 || (readRecord(cw.dir).outcome === "handed-over" && readRecord(cw.dir).notes.some((t) => t.includes("its ticket was found closed, deleted or archived, to be left as the person left it"))), `... step 0 settles the round from its entry, handed over, the closing said (${readRecord(cw.dir).outcome})`);
      // The same stop on an act: step 0 settles it, the closing not said.
      const aw = world();
      chmodSync(aw.dir, 0o500);
      try {
        await scenario({ w: aw, step8: () => ({ ok: false, reason: "assigned to someone", acted: true }) });
      } finally {
        chmodSync(aw.dir, 0o700);
      }
      await stepZero(aw);
      ok(process.getuid?.() === 0 || (readRecord(aw.dir).outcome === "handed-over" && readRecord(aw.dir).notes.some((t) => t.includes("its own record was never settled")) && !readRecord(aw.dir).notes.some((t) => t.includes("found closed"))), `... an act stopped so: settled from its entry, no closing said (${readRecord(aw.dir).outcome})`);
      const acted = await scenario({ step8: () => ({ ok: false, reason: "assigned to someone", acted: true }) });
      ok(acted.end?.acted === true && acted.end.closed === false && acted.entry?.acted === true && acted.entry.closed === undefined && acted.end.note.startsWith("step 8: assigned to someone"), `\`acted\`: the end and the entry marked acted (${acted.end?.acted}, ${acted.entry?.acted})`);
      // Reviewer B's p2: read limits alone (neither `acted` nor `closed`).
      const limit = await scenario({ step8: () => ({ ok: false, reason: "not nobody's work: its claim list was cut at 100" }) });
      ok(limit.end?.kind === "handed-over" && limit.end.outcome === "handed-over" && limit.end.acted === false && limit.end.closed === false && limit.entry?.acted === undefined && limit.entry?.closed === undefined && limit.end.note.includes("couldn't confirm the ticket as the round left it") && limit.end.note.includes("nobody's act") && limit.end.note.includes("as a first run's publish hands back the same answer") && pushedNothing(limit), `read limits alone: handed over, \`acted\` false, said as nobody's act (${limit.end?.note.slice(0, 120)})`);
    });

    await section("review pass 3: an end that would leave the push `no` after a try sent reads where the branch is first", async () => {
      const passing = { ok: false as const, final: false, detail: "the push failed of x: [remote failure] (timed out)" };
      const tampered = { ok: false as const, final: true as const, unsent: true as const, detail: "refusing to push from a bare repository whose config sets core.sshCommand: tampered" };
      const locked = { ok: false as const, final: true as const, detail: "GitHub refused the push of x: [remote rejected] (cannot lock ref)" };
      const wf = { ok: false as const, final: true as const, workflow: true as const, detail: "[remote rejected] (refusing to allow a GitHub App to create or update workflow)" };
      const startThen = (then: (w: World) => Awaited<ReturnType<RoundGitHub["branchHead"]>>) => async (k: number, w: World): ReturnType<RoundGitHub["branchHead"]> => (k === 1 ? { ok: true, sha: w.startHead } : then(w));
      // Reviewer A's probe: try 1 sent, then lands late; try 2 refused for a tampered config.
      const ta = await scenario({ push: async (k, w) => { if (k === 1) return passing; land(w); return tampered; }, branchHead: startThen((w) => ({ ok: true, sha: branchAt(w.gh) })) });
      ok(ta.end?.kind === "pushed" && ta.end.outcome === "published" && ta.entry?.pushed === "yes" && ta.own.outcome === "published" && ta.calls().reads === 2 && ta.end.note.includes("tampered") && JSON.stringify(counted(ta.pub)) === "[1]", `a tampered config after a try sent that landed late: the branch read, at the round's head, pushed (${ta.end?.kind}, ${ta.entry?.pushed}, ${ta.calls().reads})`);
      const tu = await scenario({ push: async (k) => (k === 1 ? passing : tampered), branchHead: startThen(() => ({ ok: false, detail: "GitHub didn't answer" })) });
      ok(tu.end?.kind === "short" && tu.end.outcome === "work-failure" && tu.entry?.pushed === "maybe" && readRounds(tu.pub).unsettled === 1 && tu.end.labelKept === false, `... the branch unread: short, its push \`maybe\` for step 0 (${tu.end?.kind}, ${tu.entry?.pushed})`);
      const ts = await scenario({ push: async (k) => (k === 1 ? passing : tampered), branchHead: async (_k, w) => ({ ok: true, sha: w.startHead }) });
      ok(ts.end?.kind === "short" && ts.entry?.pushed === "no" && ts.calls().reads === 2 && ts.end.note.includes("still at"), `... still at the head it started from: short, no (${ts.end?.kind}, ${ts.entry?.pushed})`);
      const tn = await scenario({ push: async () => tampered });
      ok(tn.end?.kind === "short" && tn.entry?.pushed === "no" && tn.calls().reads === 0, "a tampered config with no try sent before: short, no, the branch unread");
      // Reviewer B's: [remote failure], then GitHub refusing for its lock on the ref, the first push having landed.
      const lk = await scenario({ push: async (k, w) => { if (k === 1) return passing; land(w); return locked; }, branchHead: startThen((w) => ({ ok: true, sha: branchAt(w.gh) })) });
      ok(lk.end?.kind === "handed-over" && lk.end.pushed === "yes" && lk.entry?.pushed === "yes" && lk.end.acted === true && lk.end.note.includes("so the round's push landed"), `[remote failure] then \`cannot lock ref\`, the first push landed: handed over, \`pushed\` yes, the hand-over kept (${lk.end?.kind}, ${lk.end?.pushed})`);
      const lo = await scenario({ push: async (k) => (k === 1 ? passing : locked), branchHead: startThen((w) => ({ ok: true, sha: w.off })) });
      ok(lo.end?.kind === "handed-over" && lo.entry?.pushed === "maybe" && readRounds(lo.pub).unsettled === 1, `... the branch elsewhere: handed over, \`maybe\` (${lo.entry?.pushed})`);
      const lg = await scenario({ push: async (k) => (k === 1 ? passing : locked), branchHead: startThen(() => ({ ok: true, sha: null })) });
      ok(lg.end?.kind === "handed-over" && lg.end.pushed === "maybe" && lg.entry?.pushed === "maybe" && readRounds(lg.pub).unsettled === 1 && lg.end.note.includes("is gone"), `... the branch gone: handed over, \`maybe\`, never \`no\` (the tidy; ${lg.entry?.pushed})`);
      const ls = await scenario({ push: async (k) => (k === 1 ? passing : locked), branchHead: async (_k, w) => ({ ok: true, sha: w.startHead }) });
      ok(ls.end?.kind === "handed-over" && ls.entry?.pushed === "no" && ls.calls().reads === 2, `... still at the head it started from: handed over, no (${ls.entry?.pushed})`);
      // A stale lease after a try sent, the branch at the round's head: that try's push landed late, the hand-over kept.
      const staleOut = { ok: false as const, final: true as const, stale: true as const, detail: "the push was rejected of x: [rejected] (stale info)" };
      const sl = await scenario({ push: async (k, w) => { if (k === 1) return passing; land(w); return staleOut; }, branchHead: startThen((w) => ({ ok: true, sha: branchAt(w.gh) })) });
      ok(sl.end?.kind === "handed-over" && sl.entry?.pushed === "yes" && sl.end.note.includes("moved or gone") && sl.end.note.includes("so the round's push landed"), `a stale lease after a try sent, the branch at the round's head: handed over, \`pushed\` yes (${sl.end?.kind}, ${sl.entry?.pushed})`);
      // A workflow refusal after a try sent: landed, pushed; unread, step7End kept, `maybe`.
      const wl = await scenario({ push: async (k, w) => { if (k === 1) return passing; land(w); return wf; }, branchHead: startThen((w) => ({ ok: true, sha: branchAt(w.gh) })) });
      ok(wl.end?.kind === "pushed" && wl.entry?.pushed === "yes" && wl.entry.step7End === undefined, `a workflow refusal after a try sent that landed: pushed (${wl.end?.kind})`);
      const wu = await scenario({ push: async (k) => (k === 1 ? passing : wf), branchHead: startThen(() => ({ ok: false, detail: "GitHub didn't answer" })) });
      ok(wu.end?.kind === "step7End" && wu.end.labelKept === true && wu.entry?.pushed === "maybe" && wu.entry.step7End === true && JSON.stringify(counted(wu.pub)) === "[1]", `... the branch unread: step7End, the label kept, \`maybe\`, counted while unsettled (${wu.end?.kind}, ${wu.entry?.pushed})`);
    });

    await section("review pass 1: main's read throwing, and the descent check's git failing", async () => {
      // mainAtStep7 throwing (its git): an end, never a push.
      const throwing: GitRun = (args) => { if (args.includes("merge-base")) throw new Error("git died"); return git(args); };
      const mt = await scenario({ git: throwing, fetchMain: (x) => async () => ({ ok: true, sha: x.off, kept: true }) });
      ok(mt.end?.kind === "step7End" && mt.calls().pushes === 0 && pushedNothing(mt) && mt.end.note.includes("git died"), `main's read again throwing: an end marked step7End, nothing pushed (${mt.end?.kind}, ${mt.end?.note.slice(0, 100) ?? mt.threw})`);
      // github.ts `pushRound`'s descent check: git failing (exit 128), not refusing: not sent, tried, then the outage end.
      const g128: GitSpawn = async (argv, env) => (argv.includes("merge-base") ? { code: 128, stdout: "", stderr: "fatal: bad object" } : localGit(argv, env));
      const d = await scenario({ real: g128 });
      ok(d.end?.kind === "env" && d.end.pushed === "no" && d.calls().pushes === 3 && d.entry?.step8End === true && d.end.labelKept === true && JSON.stringify(counted(d.pub)) === "[]", `the descent check's git exiting 128: not sent, three tries, an end marked step8End, never short (${d.end?.kind}, ${d.end?.note.slice(0, 100) ?? d.threw})`);
    });

    await section("end to end: run() for a round, then roundPush, over github.ts's own App client against a local GitHub", async () => {
      // GitHub: main and the PR's branch; the runner's bare repository: main alone and the branch, as live-run.ts leaves it.
      const id = `w${seq++}`;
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
      const startHead = sh(["-C", work, "rev-parse", "HEAD"]);
      rmSync(work, { recursive: true, force: true });
      const bare = join(fixture, `${id}.git`);
      sh(["init", "-q", "--bare", bare]);
      sh(["-C", bare, "fetch", "-q", "--no-tags", gh, `${main0}:refs/heads/main`, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]);
      writeFileSync(join(bare, RUNNER_MADE), "made or swept by the agent runner (SMD-4574)\n");
      const state = mkdtempSync(join(fixture, `${id}-state-`));
      startRecord(state, { run: PUBLISHED, ticket: TICKET.identifier, base: main0, branch: BRANCH });
      const pubDir = runDir(state, PUBLISHED);
      updateRecord(pubDir, (r) => {
        r.claimId = CLAIM;
        r.pr = 12;
        r.head = startHead;
        r.step = "publish";
        r.gate = { pass: true, failed: [], ciCheckFiles: [] };
      });
      const runnerDir = mkdtempSync(join(fixture, `${id}-runner-`));
      writeToken(claimsDir(runnerDir), { id: CLAIM, token: "wc_round_token", ticket: TICKET.identifier, piece: null, lease_seconds: WEEK });
      const w: World = { gh, bare, main0, startHead, head: "", state, pubDir, dir: "", runnerDir, off: "" };
      const client = realClient(w);
      const clientMain = client.fetchMain;
      if (clientMain === undefined) throw new Error("the App client reads no main");
      const github = { branchHead: client.branchHead, fetchCommit: client.fetchCommit, pushRound: client.pushRound, fetchMain: () => clientMain() };
      const home = mkdtempSync(join(fixture, "home-"));
      const workerTmp = mkdtempSync(join(fixture, "wtmp-"));
      const bundlePath = join(workerTmp, "branch.bundle");
      const install: InstallRun = async () => ({ code: 0, timedOut: false, output: "1 package installed" });
      const runWorker: RunSession = async (req: SessionRequest) => {
        write(req.root, { "f.txt": "the thing changed\n" });
        sh(["-C", req.root, "add", "-A"]);
        sh(["-C", req.root, "commit", "-q", "-m", "[core] rework the thing (SMD-9)"]);
        sh(["-C", req.root, "bundle", "create", "-q", bundlePath, BRANCH]);
        return outcome(WORKED, "worker-1", 2);
      };
      const runReview: RunSession = async (req: SessionRequest) => {
        const code = /answer code for this read is (R[0-9a-f]{10})\b/.exec(req.prompt)?.[1] ?? "(no code)";
        return outcome(`${code} R1: addressed`, "review-1", 0.5);
      };
      const deps: RunDeps = {
        git,
        install,
        suites: async (req) => {
          mkdirSync(join(req.checkout, "server-portable"), { recursive: true });
          mkdirSync(req.installCheckout, { recursive: true });
          return { kind: "ran", results: req.suites.map((x) => ({ suite: suitePath(x), ok: true, ms: 1, note: null, tail: "PASS" })) };
        },
        runWorker,
        runReview,
        workerTmp,
        commitlint: () => ({ ok: true, problems: [] }),
        scanSecrets: () => [],
        hostPaths: [],
        hostUser: null,
        hostNames: [],
        mainNow: async () => ({ ok: false, detail: "a round never reads main this way" }),
        round: { github, gitSpawn: localGit, home },
        now: () => new Date(),
      };
      // The very object run() is given goes to roundPush too (PR 2d's assembly; SMD-5327 PR 2c-3b).
      const roundInput = { published: PUBLISHED, pr: 12, branch: BRANCH, claimId: CLAIM, startHead, readAt: "2026-12-22T10:00:00.000Z", since: SINCE, items: TAKEN };
      const ran = await run({ state, ticket: TICKET, base: main0, claimId: null, bareRepo: bare, bot: BOT, sizeCapBytes: 1_000_000, limits: LIMITS, deps, round: roundInput });
      const p = ran.round?.pushable;
      ok(ran.outcome === null && p !== null && p !== undefined, `run() leaves the round pushable (${ran.outcome}, ${ran.record.notes.at(-1)?.slice(0, 120)})`);
      if (p === null || p === undefined || ran.round === undefined) return;
      const end = await roundPush({ dir: ran.dir, n: ran.round.n, pushable: p, published: { dir: pubDir, pr: 12, branch: BRANCH, claimId: CLAIM }, briefed: { identifier: TICKET.identifier, title: TICKET.title, description: TICKET.description }, labels: LABELS, round: roundInput, bot: BOT_LOGIN, bareRepo: bare, runnerDir }, {
        precheck: { fetch: async (url: string) => (url === `${BRAIN}/v1/claims/${CLAIM}/renew` ? RENEWED(1) : url === GRAPHQL_URL ? json(gqlAnswer()) : json({}, 404)), brainKey: "obk_runner_key", githubToken: READ_TOKEN, cfg: { repo: APP.repo, maintainerGithubLogin: LOGIN, githubAppSlug: "ob1-agent-runner" } } as unknown as RoundPrecheckDeps,
        step8: async () => ({ ok: true }),
        github,
        git,
        brain: async () => ({ ok: true, base: BRAIN }),
        sleep: async () => {},
        now: () => new Date(),
      });
      const pub = readRecord(pubDir);
      const own = readRecord(ran.dir);
      ok(end.kind === "pushed" && end.outcome === "published" && branchAt(gh) === p.head && git(["-C", gh, "merge-base", "--is-ancestor", startHead, p.head]).code === 0, `the round's head on GitHub's branch, a fast-forward of the PR's head (${end.kind}, ${end.note.slice(0, 120)})`);
      ok(pub.rounds?.at(-1)?.pushed === "yes" && pub.rounds.at(-1)?.pushedHead === p.head && readRounds(pub).pushedHead === p.head && own.outcome === "published" && fate(own) === "round pushed", "its entry pushed `yes` at its head, the runner's last push; its record published, fate round pushed");
    });
    await section("the run's machine takes every record a round's push leaves, as step 0 folds it (run-events.ts `besideClassify`)", () => {
      ok(machine.ok && folded.records > 60 && folded.differ.length === 0, `${folded.records} records folded, the published run's and the round's own, after every end above, none read otherwise${machine.ok ? "" : `: the machine didn't load (${machine.problem})`}${folded.differ.length ? `; ${folded.differ.slice(0, 2).join("; ").slice(0, 400)}` : ""}`);
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/round-push-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
