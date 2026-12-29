/**
 * round-push-check.ts — the offline self-check of a rework round's step 8 and leased push (round-push.ts `roundPush`,
 * SMD-5327 PR 2c-3a; docs/agent-runner.md, "Responding to review", "Before the push" and "The push"): each end, what it
 * writes into the round's entry and its own record, how the rounds then count, and the tries between, on real git.
 * "GitHub" is a local bare repository holding `main` and the PR's branch; the runner's bare repository holds the
 * round's head; the published run's record and the round's own are made in a state directory as run.ts `run` leaves a
 * round that passed its gate. Step 8 and the brain are stood in for, and GitHub is either stood in for, end by end, or
 * github.ts's own `appClient` pushing into the local "GitHub" (its token requests answered here). One row runs
 * run.ts `run` for a round and then `roundPush` over that client. No key, no network. CI runs it.
 *
 *   bun scripts/agent-runner/round-push-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BriefTicket } from "./brief.ts";
import { refOf } from "./bundle.ts";
import { claimsDir, writeToken } from "./claims.ts";
import type { Fetch } from "./facts.ts";
import { fixtureGit } from "./fixture-git.ts";
import { loadPackagedForCheck, startedAgainWithFlags } from "./install.ts";
import { appClient, TOKEN_PERMISSIONS, type GitSpawn, type RoundGitHub } from "./github.ts";
import { RUNNER_MADE } from "./live-run.ts";
import { WORKFLOW, type InstallRun } from "./packages.ts";
import type { RoundLabels, RoundPrecheckAnswer, RoundPrecheckDeps } from "./precheck.ts";
import { classify } from "./reconcile.ts";
import { readRecord, readRounds, runDir, startRecord, updateRecord, type ReworkRound, type RunRecord } from "./record.ts";
import { reportOf, RUN_MAX_MIN } from "./report.ts";
import { ROUND_PUSH_WAITS_MIN, ROUND_TRIES, ROUND_WAITS_MS, roundPush, type RoundPushDeps, type RoundPushEnd } from "./round-push.ts";
import { writeRoundHead, type MainRead } from "./round-run.ts";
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
const LABELS: RoundLabels = { pair: "ready", reworkAt: 1, pairAt: 0, reworkWrittenAt: 1, pairWrittenAt: 0 };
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
      startRecord(state, { run: ROUND, ticket: TICKET.identifier, base: main0, branch: BRANCH, round: { n, published: PUBLISHED, pr: 12, claimId: CLAIM, startHead, main: main0, merged: null } });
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
      let clock = 0;
      const brainFetch: Fetch = async (url, init = {}) => {
        if ((init.method ?? "GET") === "POST" && url === `${BRAIN}/v1/claims/${CLAIM}/renew`) {
          renewBodies.push(typeof init.body === "string" ? JSON.parse(init.body) : null);
          log.push("renew");
          return (o.renew ?? RENEWED)(++renews);
        }
        return json({ message: "unrouted" }, 404);
      };
      const real = o.real === undefined ? null : realClient(w, o.real === true ? localGit : o.real);
      const precheck = { fetch: brainFetch, brainKey: "obk_runner_key" } as unknown as RoundPrecheckDeps;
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
        git,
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
      try {
        end = await roundPush({ dir: w.dir, n: readRecord(w.dir).round?.n ?? 1, pushable: { head: w.head, startHead: w.startHead, ciBase: w.main0, step7Merge: null }, published: { dir: w.pubDir, pr: 12, branch: BRANCH, claimId: CLAIM }, briefed: { identifier: TICKET.identifier, title: TICKET.title, description: TICKET.description }, labels: LABELS, bot: BOT_LOGIN, bareRepo: w.bare, runnerDir: w.runnerDir }, deps);
      } catch (e) {
        threw = String((e as Error)?.message ?? e);
      }
      const pub = readRecord(w.pubDir);
      const entry = (pub.rounds ?? []).at(-1);
      foldBeside(pub, "file");
      foldBeside(readRecord(w.dir), "none");
      return { w, end, threw, pub, entry, own: readRecord(w.dir), log, sleeps, renewBodies, calls: () => ({ step8s, renews, brains, pushes, reads }) };
    };
    const fate = (r: RunRecord): string => reportOf(r, { trees: [], token: "none" }, null, new Date()).fate;
    const counted = (pub: RunRecord): number[] => readRounds(pub).counted.map((x) => x.n);
    const pushedNothing = (s: Awaited<ReturnType<typeof scenario>>): boolean => s.calls().pushes === 0 && branchAt(s.w.gh) === s.w.startHead && (s.entry?.pushedHead ?? null) === null && s.entry?.pushed === undefined;

    await section("the constants: three tries, 30 s then 90 s apart, and a run's longest counting the waits (the maintainer's call, 2026-12-29)", () => {
      ok(ROUND_TRIES === 3 && JSON.stringify(ROUND_WAITS_MS) === "[30000,90000]" && ROUND_PUSH_WAITS_MIN === 6 && RUN_MAX_MIN === 129, `3 tries, 30 s then 90 s; six minutes of waits for step 8, the renewal and the push; RUN_MAX_MIN 129 (${ROUND_TRIES}, ${JSON.stringify(ROUND_WAITS_MS)}, ${ROUND_PUSH_WAITS_MIN}, ${RUN_MAX_MIN})`);
    });

    await section("a round that pushes: its entry and its record, the push leased on the head it started from", async () => {
      const s = await scenario({ real: true });
      ok(s.end?.kind === "pushed" && s.end.outcome === "published" && s.end.pushed === "yes" && s.end.labelKept === false && branchAt(s.w.gh) === s.w.head, `the push landed on GitHub as a fast-forward of the PR's head (${s.end?.kind}, ${s.end?.note ?? s.threw})`);
      ok(s.entry?.pushedHead === s.w.head && s.entry.pushed === "yes" && s.entry.outcome === "published" && s.entry.endedAt === "2026-12-22T12:00:00.000Z" && typeof s.entry.ended === "string" && s.entry.again === undefined && s.entry.step7End === undefined && s.entry.step8End === undefined, "its entry: its head, its push `yes`, its outcome, its end and words");
      ok(s.own.outcome === "published" && s.own.step === "publish" && s.own.endedAt === "2026-12-22T12:00:00.000Z" && fate(s.own) === "round pushed", `its own record: \`published\` at \`publish\`, fate round pushed (${fate(s.own)})`);
      const read = readRounds(s.pub);
      ok(read.pushedHead === s.w.head && read.unsettled === null && read.lastLanded?.n === 1 && JSON.stringify(counted(s.pub)) === "[1]", "the rounds read: its head the one the runner last pushed, the round counted and landed");
      ok(s.log.join() === "step8,brain,renew,fetchMain,pushRound" && s.sleeps.length === 0, `step 8, the renewal, main, then the push, in that order, with no wait (${s.log.join()})`);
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
      const stop = await scenario({ real: true, now: () => { throw new Error("stopped"); } });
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
      ok(unsent.end?.kind === "pushed" && unsent.calls().pushes === 3 && JSON.stringify(unsent.sleeps) === "[30000,90000]", `not sent twice, then sent: pushed again, three tries in all, 30 s then 90 s (${unsent.calls().pushes}, ${JSON.stringify(unsent.sleeps)})`);
      const neverSent = await scenario({ push: async (k) => ({ ok: false, unsent: true, detail: `no token (${k})` }) });
      ok(neverSent.end?.kind === "env" && neverSent.end.outcome === "env-failure" && neverSent.end.labelKept === true && neverSent.end.pushed === "no" && neverSent.calls().pushes === 3 && JSON.stringify(counted(neverSent.pub)) === "[1]", `never sent: three tries, then no, an environment end, counted (${neverSent.end?.kind}, ${neverSent.calls().pushes})`);
    });

    await section("a push not known to have landed: settled by where the branch is, never pushed again over its own", async () => {
      const passing = { ok: false as const, final: false, detail: "the push failed of x: [remote failure] (remote failed to report status)" };
      const landed = await scenario({ push: async (_k, w) => { land(w); return passing; } });
      ok(landed.end?.kind === "pushed" && landed.end.pushed === "yes" && landed.calls().pushes === 1 && landed.calls().reads === 1 && landed.sleeps.length === 0, `the branch at the round's head: yes, published, with no retry over its own landed push (${landed.end?.kind}, ${landed.calls().pushes} push(es))`);
      const again = await scenario({ push: async (k, w) => { if (k === 2) { land(w); return { ok: true }; } return passing; } });
      ok(again.end?.kind === "pushed" && again.calls().pushes === 2 && JSON.stringify(again.sleeps) === "[30000]", `the branch still at the head it started from: pushed again, landing (${again.calls().pushes}, ${JSON.stringify(again.sleeps)})`);
      const stuck = await scenario({ push: async () => passing });
      ok(stuck.end?.kind === "env" && stuck.end.pushed === "no" && stuck.calls().pushes === 3 && stuck.entry?.pushed === "no", `still there after three tries: no, an environment end (${stuck.end?.kind}, ${stuck.calls().pushes})`);
      const someone = await scenario({ push: async (_k, w) => { sh(["-C", w.gh, "update-ref", `refs/heads/${BRANCH}`, w.main0]); return passing; } });
      ok(someone.end?.kind === "handed-over" && someone.end.pushed === "no" && someone.calls().pushes === 1, "at another commit: no, handed over");
      const unread = await scenario({ push: async () => passing, branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
      ok(unread.end?.kind === "env" && unread.end.pushed === "maybe" && unread.entry?.pushed === "maybe" && unread.entry.endedAt !== undefined && readRounds(unread.pub).unsettled === 1 && unread.calls().pushes === 1, `where the branch is unread: left \`maybe\`, an environment end, for step 0 to settle from the PR (${unread.end?.kind})`);
      const threw = await scenario({ push: async () => { throw new Error("socket closed"); } });
      ok(threw.end?.kind === "env" && threw.end.pushed === "no" && threw.calls().reads === 3, `a push that threw is read as one not known to have landed (${threw.end?.kind}, ${threw.calls().reads} reads)`);
    });

    await section("the records as every reader takes them (record.ts `readRounds`)", async () => {
      const base: ReworkRound = { n: 1, run: "r1", readAt: "2026-12-22T09:00:00.000Z", sessionStarted: true, pushedHead: "a".repeat(40), endedAt: "2026-12-22T10:00:00.000Z" };
      const of = (x: Partial<ReworkRound>) => readRounds({ head: "b".repeat(40), rounds: [{ ...base, ...x }] });
      ok(of({ pushed: "no", step7End: true }).counted.length === 0 && of({ pushed: "no", step8End: true }).counted.length === 0 && of({ pushed: "no" }).counted.length === 1, "a head refused for a workflow (`no`, marked step7End or step8End) counts toward no cap; one refused otherwise counts");
      ok(of({ pushed: "maybe", step7End: true }).unsettled === 1 && of({ pushed: "yes", step7End: true }).pushedHead === "a".repeat(40), "a head so marked whose push may have landed, or did, is still read (its push not `no`)");
      ok(of({ pushedHead: null, pushed: undefined, step8End: true }).counted.length === 0 && of({ pushedHead: null, pushed: undefined }).counted.length === 1, "a step8End round with no head counts toward no cap, as an `again` or step7End one doesn't");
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
      const items = [{ kind: "comment" as const, author: "maintainer", at: "2026-12-21T10:00:00Z", editedAt: null, body: "Rename the helper.", html: `<p dir="auto">Rename the helper.</p>`, reviewState: null }];
      const ran = await run({ state, ticket: TICKET, base: main0, claimId: null, bareRepo: bare, bot: BOT, sizeCapBytes: 1_000_000, limits: LIMITS, deps, round: { published: PUBLISHED, pr: 12, branch: BRANCH, claimId: CLAIM, startHead, readAt: "2026-12-22T10:00:00.000Z", items } });
      const p = ran.round?.pushable;
      ok(ran.outcome === null && p !== null && p !== undefined, `run() leaves the round pushable (${ran.outcome}, ${ran.record.notes.at(-1)?.slice(0, 120)})`);
      if (p === null || p === undefined || ran.round === undefined) return;
      const end = await roundPush({ dir: ran.dir, n: ran.round.n, pushable: p, published: { dir: pubDir, pr: 12, branch: BRANCH, claimId: CLAIM }, briefed: { identifier: TICKET.identifier, title: TICKET.title, description: TICKET.description }, labels: LABELS, bot: BOT_LOGIN, bareRepo: bare, runnerDir }, {
        precheck: { fetch: async (url: string) => (url === `${BRAIN}/v1/claims/${CLAIM}/renew` ? RENEWED(1) : json({}, 404)), brainKey: "obk_runner_key" } as unknown as RoundPrecheckDeps,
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
