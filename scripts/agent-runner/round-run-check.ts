/**
 * round-run-check.ts — the offline self-check of a rework round in run.ts `run` (SMD-5327 PR 2c-1; docs/agent-runner.md,
 * "Responding to review"): steps 4 to 7 of a round, end to end, on real git. "GitHub" is a local bare repository holding
 * `main` and the PR's branch, read and fetched through the round's seam (run.ts `RunDeps.round`, round-run.ts
 * `RoundDeps`) as github.ts `appClient` does; the runner's bare repository is another, its `main` behind GitHub's; the
 * published run's record is made in a state directory. The worker and review sessions are stubs, the worker's
 * committing on the real clone and writing a real bundle, as run-check.ts's do, so the round's base, its merge, the
 * clone, the import, the gate and the step 7 read of `main` all run against real objects. No key, no network. CI
 * runs it.
 *
 * Its own file, not rows in run-check.ts: a round's harness (GitHub's repository, the published record, the seam's
 * reads and their counts) shares nothing with a first run's beyond the session stubs, and run-check.ts is near 3,000
 * lines.
 *
 *   bun scripts/agent-runner/round-run-check.ts --self-check
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BriefTicket } from "./brief.ts";
import { refOf } from "./bundle.ts";
import { fixtureGit } from "./fixture-git.ts";
import { fragmentFor, newerMainIn } from "./gate.ts";
import { dayUse } from "./gates.ts";
import { realGitSpawn, type GitSpawn } from "./github.ts";
import { RUNNER_MADE, SWEEP_PENDING, sweepBareRepo } from "./live-run.ts";
import { WORKFLOW, type InstallRun } from "./packages.ts";
import { readRecord, readRounds, runDir, runsDir, startRecord, updateRecord, type ReworkRound, type RunRecord } from "./record.ts";
import { reportOf } from "./report.ts";
import type { FeedbackItem } from "./rework.ts";
import { addRoundEntry, mainAtStep7, roundTakenDigest, STEP7_MERGES, STEP7_READS, windowStartOf, type MainRead, type RoundDeps } from "./round-run.ts";
import { mergeMessage } from "./round.ts";
import { run, type RunDeps, type RunLimits, type RunResult, type RunSession, type SessionRequest } from "./run.ts";
import type { SessionOutcome } from "./session.ts";
import { COMMITS_CAP, LISTING_CAP } from "./size.ts";
import { suitePath } from "./suites.ts";

const TICKET: BriefTicket = { identifier: "SMD-9", title: "Fix the thing", description: "change the thing", verify: ["the thing changed"], named: [] };
const BRANCH = "agent/smd-9-fix-the-thing";
const PUBLISHED = "2026-12-20T10-00-00-000Z";
const CLAIM = "11111111-2222-3333-4444-555555555555";
const BOT = { name: "Agent Bot", email: "bot@runner" };
/** Where the round's window ends: agent-rework's add, 12:00 on 12-21, after the feedback (10:00) and before the read (SMD-5327 PR 2d). */
const WINDOW_END = "2026-12-21T12:00:00.000Z";
/** A worker report that addresses the Verify item, so only the check under test fails in the gate. */
const WORKED = "Work done. I changed the thing, and the thing changed as the Verify item asks. Checks passed.";
const LIMITS: RunLimits = { workerBudgetUsd: 10, reviewBudgetUsd: 3, resumeMinUsd: 1, secondReviewMinUsd: 1, prepareMs: 60_000, suitesMs: 47_000, workerMs: 1000, reviewMs: 60_000, resumeMs: 1000, secondReviewMinMs: 20_000, maxTurns: 200 };

/** A feedback item as the rework reads give one: the maintainer's comment, its HTML as GitHub renders it. */
const item = (text: string, more: Partial<FeedbackItem> = {}): FeedbackItem => ({ kind: "comment", author: "maintainer", at: "2026-12-21T10:00:00Z", editedAt: null, body: text, html: `<p dir="auto">${text}</p>`, reviewState: null, ...more });
const ITEMS = [item("Rename the helper."), item("Add a test for the bound."), item("Say why in the record.")];

/** A SessionOutcome that finished, with its report, cost and session id. */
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
  const fixture = mkdtempSync(join(tmpdir(), "obr-round-run-"));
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
    const INSTALL_SEED: Record<string, string> = {
      [WORKFLOW]: "jobs:\n  checks:\n    steps:\n      - name: Install the package's pinned packages\n        working-directory: pkg\n        run: bun install --frozen-lockfile\n",
      "pkg/package.json": "{}\n",
      "pkg/bun.lock": "{}\n",
    };

    type World = { gh: string; bare: string; main0: string; main1: string; startHead: string; state: string; pubDir: string };
    /**
     * GitHub's repository: `main` at main0, the PR's branch one commit over it (the first run's, its change record among
     * it, and `startSeed`), and `main` moved on to main1 (`mainSeed`; null leaves it at main0). The runner's bare
     * repository holds main0 as `main`, and the branch unless `bareHasBranch` is false. The published run's record names
     * the PR, the claim and the head, with `rounds`.
     */
    const world = (o: { startSeed?: Record<string, string>; mainSeed?: Record<string, string> | null; bareHasBranch?: boolean; rounds?: ReworkRound[] } = {}): World => {
      const id = `w${seq++}`;
      const gh = join(fixture, `${id}-gh.git`);
      sh(["init", "-q", "--bare", gh]);
      const work = join(fixture, `${id}-work`);
      sh(["clone", "-q", gh, work]);
      write(work, { "README.md": "base\n", ...INSTALL_SEED });
      sh(["-C", work, "add", "-A"]);
      sh(["-C", work, "commit", "-q", "-m", "base"]);
      sh(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
      const main0 = sh(["-C", work, "rev-parse", "HEAD"]);
      sh(["-C", work, "switch", "-q", "-c", BRANCH]);
      write(work, { "f.txt": "the first run's\n", "changes/smd-9.md": RECORD, ...o.startSeed });
      sh(["-C", work, "add", "-A"]);
      sh(["-C", work, "commit", "-q", "-m", "[core] the first run (SMD-9)"]);
      sh(["-C", work, "push", "-q", "origin", BRANCH]);
      const startHead = sh(["-C", work, "rev-parse", "HEAD"]);
      let main1 = main0;
      if (o.mainSeed !== null) {
        sh(["-C", work, "switch", "-q", "--detach", main0]);
        write(work, { "m.txt": "main moved\n", ...o.mainSeed });
        sh(["-C", work, "add", "-A"]);
        sh(["-C", work, "commit", "-q", "-m", "main moves"]);
        sh(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
        main1 = sh(["-C", work, "rev-parse", "HEAD"]);
      }
      rmSync(work, { recursive: true, force: true });
      const bare = join(fixture, `${id}.git`);
      sh(["init", "-q", "--bare", bare]);
      sh(["-C", bare, "fetch", "-q", "--no-tags", gh, `${main0}:refs/heads/main`]);
      if (o.bareHasBranch !== false) sh(["-C", bare, "fetch", "-q", "--no-tags", gh, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]);
      writeFileSync(join(bare, RUNNER_MADE), "made or swept by the agent runner (SMD-4574)\n");
      const state = mkdtempSync(join(fixture, `${id}-state-`));
      startRecord(state, { run: PUBLISHED, ticket: TICKET.identifier, base: main0, branch: BRANCH });
      const pubDir = runDir(state, PUBLISHED);
      updateRecord(pubDir, (r) => {
        r.claimId = CLAIM;
        r.pr = 12;
        r.head = startHead;
        r.step = "publish";
        if (o.rounds) r.rounds = o.rounds;
      });
      return { gh, bare, main0, main1, startHead, state, pubDir };
    };

    /** Push a commit onto GitHub's `main` (its files over main1), as a merge elsewhere does while a round works. */
    const moveMain = (w: World, files: Record<string, string>): string => {
      const work = join(fixture, `w${seq++}-move`);
      sh(["clone", "-q", "--branch", "main", w.gh, work]);
      write(work, files);
      sh(["-C", work, "add", "-A"]);
      sh(["-C", work, "commit", "-q", "-m", "main moves again"]);
      sh(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
      const at = sh(["-C", work, "rev-parse", "HEAD"]);
      rmSync(work, { recursive: true, force: true });
      return at;
    };

    type Ctx = { root: string; bundlePath: string; w: World };
    /** A worker that commits `files` on the clone's branch, as the bot (the clone's identity), and writes its bundle. */
    const commits = (files: Record<string, string>, remove: string[] = []) => ({ root, bundlePath }: Ctx): void => {
      write(root, files);
      for (const p of remove) sh(["-C", root, "rm", "-q", p]);
      sh(["-C", root, "add", "-A"]);
      sh(["-C", root, "commit", "-q", "-m", "[core] rework the thing (SMD-9)"]);
      sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]);
    };
    const ADDRESSED = commits({ "f.txt": "the thing changed\n" });
    const RESUMED = commits({ "g.txt": "the findings addressed\n" });

    type Opts = {
      w?: World;
      items?: FeedbackItem[];
      worker?: (ctx: Ctx) => void;
      workerReport?: string;
      /** The resumed worker's report, where it differs from the first session's. */
      resumeReport?: string;
      /** The worker's first session's outcome, made over the one the stub gives (an API error, say). */
      workerOut?: (out: SessionOutcome) => SessionOutcome;
      resume?: (ctx: Ctx) => void;
      /** The review's first report, given its answer code; by default every item addressed. */
      review?: (code: string) => string;
      /** The review's first read stopped by its turn limit, its report as `review` gives it. */
      reviewLimit?: boolean;
      /** The review's second read, given its code and brief; by default every F addressed. */
      second?: (code: string, prompt: string) => string;
      branchHead?: RoundDeps["github"]["branchHead"];
      fetchCommit?: RoundDeps["github"]["fetchCommit"];
      /** Each read of `main` in turn: a value stands in for the read; undefined reads GitHub's repository. */
      mainReads?: (((w: World) => MainRead) | undefined)[];
      /** Called as each read of `main` starts, with its number from 1. */
      beforeMain?: (call: number, w: World) => void;
      wrapSpawn?: (g: GitSpawn) => GitSpawn;
      /** The run's own git, wrapped: a git that fails or lies on some reads (review pass 4). */
      gitWrap?: (g: typeof git) => typeof git;
      /** The gate's commitlint, given each message; by default every message passes. */
      commitlint?: (message: string) => { ok: boolean; problems: string[] };
      /** Read during the worker session, with the published run's record as it is then. */
      duringWorker?: (pub: RunRecord, ctx: Ctx) => void;
      /** The run's own `RunInput.claimId`, which a round's record must never keep. */
      claimId?: string | null;
      startHead?: string;
      /** The round's feedback window's start (`RoundInput.since`), where it differs from the PR's opening. */
      since?: string;
      /** The round's read time (`RoundInput.readAt`), where it differs from 10:00 on 12-22. */
      readAt?: string;
      /** Where the round's window ends (`RoundInput.windowEnd`, agent-rework's add), where it differs from 12:00 on 12-21 (SMD-5327 PR 2d). */
      windowEnd?: string;
      noRound?: boolean;
      /** Called as each suites run starts, with its number from 1 and the commit it runs on. */
      onSuites?: (n: number, head: string) => void;
    };

    const scenario = async (o: Opts = {}) => {
      const w = o.w ?? world();
      const items = o.items ?? ITEMS;
      const log: string[] = [];
      let mains = 0;
      const github: RoundDeps["github"] = {
        async branchHead(branch) {
          log.push("branchHead");
          if (o.branchHead) return o.branchHead(branch);
          const r = git(["-C", w.gh, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
          return { ok: true, sha: r.code === 0 ? r.stdout.trim() : null };
        },
        async fetchCommit(sha) {
          log.push("fetchCommit");
          if (o.fetchCommit) return o.fetchCommit(sha);
          const r = git(["-C", w.bare, "fetch", "-q", "--no-tags", w.gh, sha]);
          if (r.code !== 0) return { ok: false, detail: r.stderr };
          const at = git(["-C", w.bare, "rev-parse", "FETCH_HEAD"]).stdout.trim();
          return at === sha ? { ok: true } : { ok: false, final: true, detail: `the fetch of ${sha.slice(0, 12)} left FETCH_HEAD at ${at.slice(0, 12)}, another commit` };
        },
        async fetchMain() {
          const call = ++mains;
          log.push(`fetchMain${call}`);
          o.beforeMain?.(call, w);
          const forced = o.mainReads?.[call - 1];
          if (forced) return forced(w);
          const r = git(["-C", w.bare, "fetch", "-q", "--no-tags", w.gh, "refs/heads/main"]);
          if (r.code !== 0) return { ok: false, detail: r.stderr };
          const sha = git(["-C", w.bare, "rev-parse", "FETCH_HEAD"]).stdout.trim();
          const kept = git(["-C", w.bare, "update-ref", "--no-deref", "refs/runner/github-main", sha]);
          return { ok: true, sha, kept: kept.code === 0 };
        },
      };
      const home = mkdtempSync(join(fixture, "home-"));
      const workerTmp = mkdtempSync(join(fixture, "wtmp-"));
      const bundlePath = join(workerTmp, "branch.bundle");
      const installs: { head: string; npmrc: boolean }[] = [];
      const suitesOn: string[] = [];
      const workerPrompts: string[] = [];
      const reviewPrompts: string[] = [];
      const reviewAt: { head: string; holdsWorker: boolean; worker: string }[] = [];
      const sessions: string[] = [];
      let mainNowCalls = 0;
      const install: InstallRun = async (d) => {
        const root = dirname(d);
        installs.push({ head: git(["-C", root, "rev-parse", "HEAD"]).stdout.trim(), npmrc: existsSync(join(root, ".npmrc")) });
        return { code: 0, timedOut: false, output: "1 package installed" };
      };
      const runWorker: RunSession = async (req: SessionRequest) => {
        sessions.push(req.resume ? "resume" : "worker");
        workerPrompts.push(req.prompt);
        const ctx = { root: req.root, bundlePath, w };
        o.duringWorker?.(readRecord(w.pubDir), ctx);
        (req.resume ? o.resume ?? RESUMED : o.worker ?? ADDRESSED)(ctx);
        const out = outcome((req.resume ? o.resumeReport : undefined) ?? o.workerReport ?? WORKED, "worker-1", req.resume ? 3 : 2);
        return !req.resume && o.workerOut ? o.workerOut(out) : out;
      };
      const runReview: RunSession = async (req: SessionRequest) => {
        sessions.push(req.resume ? "second" : "review");
        reviewPrompts.push(req.prompt);
        const code = /answer code for this read is (R[0-9a-f]{10})\b/.exec(req.prompt)?.[1] ?? "(no code)";
        if (req.resume === undefined) {
          // Read now, while the checkout is there: the worker's head is the bare branch's, imported before the review.
          const worker = git(["-C", w.bare, "rev-parse", refOf(BRANCH)]).stdout.trim();
          reviewAt.push({ head: git(["-C", req.root, "rev-parse", "HEAD"]).stdout.trim(), holdsWorker: git(["-C", req.root, "cat-file", "-e", `${worker}^{commit}`]).code === 0, worker });
          const said = outcome(o.review ? o.review(code) : items.map((_, i) => `${code} R${i + 1}: addressed`).join("\n"), "review-1", 0.5);
          return o.reviewLimit && said.result ? { ...said, result: { ...said.result, subtype: "error_max_turns", isError: true } } : said;
        }
        const all = [...req.prompt.matchAll(/^F(\d+)\. /gm)].map((m) => `${code} F${m[1]}: addressed`).join("\n");
        return outcome(o.second ? o.second(code, req.prompt) : all, "review-1", 0.8);
      };
      const suitesSeam: RunDeps["suites"] = async (req) => {
        mkdirSync(join(req.checkout, "server-portable"), { recursive: true });
        mkdirSync(req.installCheckout, { recursive: true });
        log.push(`suites at ${req.base}`);
        suitesOn.push(req.head);
        o.onSuites?.(suitesOn.length, req.head);
        return { kind: "ran", results: req.suites.map((x) => ({ suite: suitePath(x), ok: true, ms: 1, note: null, tail: "PASS" })) };
      };
      const deps: RunDeps = {
        git: o.gitWrap ? o.gitWrap(git) : git,
        install,
        suites: suitesSeam,
        runWorker,
        runReview,
        workerTmp,
        commitlint: o.commitlint ?? (() => ({ ok: true, problems: [] })),
        scanSecrets: () => [],
        hostPaths: [],
        hostUser: null,
        hostNames: [],
        // A first run's read of `main` (SMD-5306): a round must never call it (`ontoMain`).
        mainNow: async () => {
          mainNowCalls++;
          return { ok: false, detail: "a round never reads main this way" };
        },
        round: { github, gitSpawn: o.wrapSpawn ? o.wrapSpawn(realGitSpawn) : realGitSpawn, home },
        now: () => new Date(),
      };
      const result: RunResult = await run({
        state: w.state,
        ticket: TICKET,
        base: w.main0,
        claimId: o.claimId === undefined ? "the run's own claim, which a round's record never keeps" : o.claimId,
        bareRepo: w.bare,
        bot: BOT,
        sizeCapBytes: 1_000_000,
        limits: LIMITS,
        deps,
        ...(o.noRound ? {} : { round: { published: PUBLISHED, pr: 12, branch: BRANCH, claimId: CLAIM, startHead: o.startHead ?? w.startHead, readAt: o.readAt ?? "2026-12-22T10:00:00.000Z", since: o.since ?? "2026-12-20T10:00:00.000Z", windowEnd: o.windowEnd ?? WINDOW_END, items } }),
      });
      const pub = readRecord(w.pubDir);
      const entry = (pub.rounds ?? []).at(-1);
      return { w, result, record: result.record, pub, entry, log, installs, suitesOn, workerPrompts, reviewPrompts, reviewAt, sessions, mainNowCalls: () => mainNowCalls };
    };
    const note = (r: RunRecord, s: string): boolean => r.notes.some((n) => n.includes(s));
    const fate = (r: RunRecord): string => reportOf(r, { trees: [], token: "none" }, null, new Date()).fate;
    const descends = (w: World, from: string, to: string): boolean => git(["-C", w.bare, "merge-base", "--is-ancestor", from, to]).code === 0;
    /**
     * The day's runs as gates.ts `dayUse` counts them, read at the earliest given record's own start (review pass 5). A
     * record's `startedAt` is the real clock (record.ts `startRecord`), not `RunDeps.now`, so a clock read here could
     * fall on the Central day after a record made just before midnight. Read at the earliest start, each later record
     * counts as that day's too (`dayUse` counts a start later than its `now`), so the rows read the same whenever run.
     */
    const dayAt = (state: string, ...recs: RunRecord[]) => dayUse(state, new Date(Math.min(...recs.map((r) => Date.parse(r.startedAt)))));

    await section("a round that passes: its record, its entry, its base, its clone, its review and its gate (SMD-5327 PR 2c-1)", async () => {
      let seen: ReworkRound | undefined;
      const s = await scenario({ duringWorker: (pub) => { seen = (pub.rounds ?? []).at(-1); } });
      const own = s.record;
      const merged = own.round?.merged ?? "";
      ok(s.result.outcome === null && s.result.gatePassed && s.result.publishable === null && s.result.round?.pushable !== null && s.result.round?.pushable !== undefined, `the round passes its gate and hands a pushable result, never a first run's publishable (${s.result.outcome}, ${own.notes.at(-1)})`);
      ok(own.round?.n === 1 && own.round.published === PUBLISHED && own.round.pr === 12 && own.round.claimId === CLAIM && own.round.startHead === s.w.startHead && own.round.main === s.w.main1 && own.pr === null && own.claimId === null, "its own record is the round's: round 1 of the published run on PR 12 from the head the runner last pushed, `main` as read; its own pr and claimId null, the run's claimId given notwithstanding");
      ok(seen?.n === 1 && seen.run === own.run && seen.sessionStarted === true && seen.pushedHead === null && seen.readAt === "2026-12-22T10:00:00.000Z" && seen.endedAt === undefined, "the worker, during its session, sees its round's entry in the published run's record already marked started, its read time the round's, no head and no end");
      ok(s.entry?.run === own.run && s.entry.endedAt === undefined && s.entry.sessionStarted === true && own.outcome === null && own.step === "gate", "a round that passed leaves its entry open and its record at the gate with no outcome, for its push (PR 2c-3)");
      ok(merged !== "" && own.base === merged && git(["-C", s.w.bare, "rev-parse", `${merged}^1`]).stdout.trim() === s.w.startHead && git(["-C", s.w.bare, "rev-parse", `${merged}^2`]).stdout.trim() === s.w.main1, "the round's base is the merge of GitHub's main into the PR's head, the head its first parent and main its second, the record's base");
      const p = s.result.round?.pushable;
      ok(p !== null && p !== undefined && p.startHead === s.w.startHead && p.ciBase === s.w.main1 && p.base === merged && descends(s.w, s.w.startHead, p.head) && descends(s.w, merged, p.head), "the pushable head descends from the head the round started from and from its base: no commit put on main (no `ontoMain`)");
      ok(s.mainNowCalls() === 0 && s.log.join() === `branchHead,fetchCommit,fetchMain1,fetchMain2,suites at ${s.w.main1},fetchMain3` && s.result.round?.pushable?.step7Merge === null && s.record.round?.step7 === undefined, `GitHub read in order, main three times (the base, then step 7 before the suites and after them: SMD-5327 PR 2c-2 review pass 1), a first run's read of main never; the suites install at the main the round merged; no step 7 merge (${s.log.join()})`);
      ok(s.installs.length === 1 && s.installs[0].head === s.w.main1 && s.reviewAt[0]?.head === merged && s.reviewAt[0].holdsWorker === false, "the install ran in the clone at the main the round merged (GitHub's, not the bare repository's lagging one: review pass 3); the review's checkout is at the round's base, holding none of the worker's commits");
      ok(p !== undefined && p !== null && p.items.length === 3 && p.items.every((x) => x.addressed && x.answered) && p.stray.length === 0 && p.resume === "none" && own.review?.read === "none", "every item answered addressed: no finding, no resume, the items so in the result");
      ok(s.workerPrompts[0]?.includes("# This round: rework on draft PR #12") && s.workerPrompts[0].includes(`work under claim ${CLAIM}`) && s.workerPrompts[0].includes(`It is checked out at ${merged} on the branch ${BRANCH}`) && s.reviewPrompts[0]?.includes("You are a review session for a rework round"), "the worker's brief is the round's, at its base, under the published run's claim; the review's is the round's");
      ok(fate(own) === "round pushable", `its report's fate: round pushable (${fate(own)})`);
    });

    await section("the round's number is past every entry's, an `again` round's among them", async () => {
      const again: ReworkRound = { n: 1, run: "2026-12-21T10-00-00-000Z", readAt: "2026-12-21T09:00:00.000Z", sessionStarted: true, pushedHead: null, endedAt: "2026-12-21T11:00:00.000Z", ended: "agent-rework added again", again: true };
      // Caught here, so a number taken wrongly fails this row, not the section (review pass 1's mutant run).
      let threw = "";
      const s = await scenario({ w: world({ rounds: [again] }) }).catch((e: unknown) => { threw = String((e as Error)?.message ?? e); return undefined; });
      ok(s !== undefined && s.record.round?.n === 2 && s.entry?.n === 2 && s.pub.rounds?.length === 2 && s.pub.rounds[0].again === true, `an \`again\` round 1, counted toward no cap, still takes its number: this round is 2 (${s?.record.round?.n ?? threw.slice(0, 120)})`);
      ok(s?.workerPrompts[0]?.includes("This is rework round 2."), "and its brief says round 2");
    });

    await section("the round's own record holds `round` from its first write; a start that doesn't match the published record writes nothing", async () => {
      const w = world();
      chmodSync(w.pubDir, 0o500);
      let threw = "";
      try {
        await scenario({ w });
      } catch (e) {
        threw = String((e as Error)?.message ?? e);
      } finally {
        chmodSync(w.pubDir, 0o700);
      }
      const own = readdirSync(runsDir(w.state)).filter((n) => n !== PUBLISHED);
      const rec = own.length === 1 ? readRecord(runDir(w.state, own[0])) : null;
      ok(threw !== "" && rec !== null && rec.round?.n === 1 && rec.round.startHead === w.startHead && rec.pr === null && rec.claimId === null && rec.step === "prepare" && rec.notes.length === 0, `the entry's write failing, the run throws with its own record as first written: it already says it is round 1, with no PR or claim of its own (${threw.slice(0, 80)})`);
      const v = world();
      let refused = "";
      try {
        await scenario({ w: v, startHead: v.main0 });
      } catch (e) {
        refused = String((e as Error)?.message ?? e);
      }
      ok(refused.includes("the head the runner last pushed is") && readdirSync(runsDir(v.state)).join() === PUBLISHED && readRecord(v.pubDir).rounds === undefined, "a head that isn't the one the runner last pushed throws before any write: no record of the round, no entry");
      const open: ReworkRound = { n: 1, run: "2026-12-21T10-00-00-000Z", readAt: "2026-12-21T09:00:00.000Z", sessionStarted: true, pushedHead: null };
      const u = world({ rounds: [open] });
      let held = "";
      try {
        await scenario({ w: u });
      } catch (e) {
        held = String((e as Error)?.message ?? e);
      }
      ok(held.includes("its round 1 hasn't ended") && readdirSync(runsDir(u.state)).join() === PUBLISHED && readRecord(u.pubDir).rounds?.length === 1, "an earlier round's entry still open (one step 0 hasn't settled) throws before any write");
      // SMD-5327 PR 2c-3b: the feedback's window's start, which roundPush compares the same window by.
      // SMD-5327 PR 2d: and its end, agent-rework's add, after the start and no later than the read; a window of no
      // length, or one ending after the read, can be no window.
      for (const [what, o, says] of [
        ["a window's start that isn't a time", { since: "not a time" }, "which isn't a time"],
        ["a window's start after the round's read", { since: "2026-12-22T10:00:00.001Z" }, "not before its end"],
        ["a window's start at its end, a window of no length", { since: WINDOW_END }, "not before its end"],
        ["a window's end that isn't a time", { windowEnd: "not a time" }, "ends at not a time, which isn't a time"],
        ["a window's end after the round's read", { windowEnd: "2026-12-22T10:00:00.001Z" }, "after the round's read"],
      ] as const) {
        const x = world();
        let threw = "";
        try {
          await scenario({ w: x, ...o });
        } catch (e) {
          threw = String((e as Error)?.message ?? e);
        }
        ok(threw.includes(says) && readdirSync(runsDir(x.state)).join() === PUBLISHED && readRecord(x.pubDir).rounds === undefined, `${what}: refused before any write, no record of the round, no entry (${threw.slice(0, 120)})`);
      }
      // Review pass 2: a read time that isn't a time is said as that, not as a start after it.
      const noRead = world();
      let noReadThrew = "";
      await scenario({ w: noRead, readAt: "not a time" }).catch((e: unknown) => { noReadThrew = String((e as Error)?.message ?? e); });
      ok(noReadThrew.includes("the round's read is at not a time, which isn't a time") && !noReadThrew.includes("after the round's read") && readdirSync(runsDir(noRead.state)).join() === PUBLISHED && readRecord(noRead.pubDir).rounds === undefined, `a read time that isn't a time: refused before any write, saying so (${noReadThrew.slice(0, 120)})`);
      // The boundaries (SMD-5327 PR 2d, replacing 2c-3b's window starting at the read, which a window ending at an add
      // after its start can't be): a start a millisecond before the end, and an end at the read itself, are taken.
      let atReadThrew = "";
      const atRead = await scenario({ since: "2026-12-22T09:59:59.999Z", windowEnd: "2026-12-22T10:00:00.000Z" }).catch((e: unknown) => { atReadThrew = String((e as Error)?.message ?? e); return undefined; });
      ok(atRead?.record.round?.n === 1, `a window a millisecond long, ending at the round's read itself, is taken (the boundaries; ${atRead?.record.round?.n ?? atReadThrew.slice(0, 120)})`);
      ok(atRead?.entry?.windowEnd === "2026-12-22T10:00:00.000Z" && atRead.entry.readAt === "2026-12-22T10:00:00.000Z", `the round's entry keeps where its window ended, beside its read time (${atRead?.entry?.windowEnd}, ${atRead?.entry?.readAt})`);
      // SMD-5327 PR 2c-3b review pass 1: the digest the push holds what it is handed to, over the window's start, its end (PR 2d) and the feedback.
      const taken = atRead?.record.round?.taken;
      const dg = (since: string, windowEnd: string, items: typeof ITEMS) => roundTakenDigest({ since, windowEnd, items });
      ok(typeof taken === "string" && taken === dg("2026-12-22T09:59:59.999Z", "2026-12-22T10:00:00.000Z", ITEMS) && taken !== dg("2026-12-20T10:00:00.000Z", "2026-12-22T10:00:00.000Z", ITEMS) && taken !== dg("2026-12-22T09:59:59.999Z", "2026-12-22T10:00:00.000Z", ITEMS.slice(1)) && /^[0-9a-f]{64}$/.test(taken), `the round's own record keeps the digest of its window's start and its feedback (\`taken\`), which another start or other feedback changes (${taken})`);
      ok(taken !== dg("2026-12-22T09:59:59.999Z", WINDOW_END, ITEMS), "another window's end changes the digest too (SMD-5327 PR 2d)");
      ok(windowStartOf("2026-12-20T10:00:00Z") === Date.parse("2026-12-20T10:00:00Z") && windowStartOf("not a time") === null && windowStartOf(7) === null && windowStartOf(null) === null, "a window's start is read by one rule, the push's too (`windowStartOf`): a string naming a time, else none");
      const notString = world();
      let notStringThrew = "";
      await scenario({ w: notString, since: 1_766_224_800_000 as unknown as string }).catch((e: unknown) => { notStringThrew = String((e as Error)?.message ?? e); });
      ok(notStringThrew.includes("which isn't a time") && readRecord(notString.pubDir).rounds === undefined, `a window's start that is a number, not a string: refused before any write (${notStringThrew.slice(0, 120)})`);
    });

    await section("a published record the round wasn't taken on throws before any write, naming what differs (review pass 1)", async () => {
      const refused = async (what: string, plant: (r: RunRecord) => void, says: string): Promise<void> => {
        const v = world();
        updateRecord(v.pubDir, plant);
        const before = JSON.stringify(readRecord(v.pubDir).rounds);
        let threw = "";
        try {
          await scenario({ w: v });
        } catch (e) {
          threw = String((e as Error)?.message ?? e);
        }
        ok(threw.includes(says) && readdirSync(runsDir(v.state)).join() === PUBLISHED && JSON.stringify(readRecord(v.pubDir).rounds) === before, `${what}: refused before any write, no record of the round, no entry (${threw.slice(0, 120)})`);
      };
      await refused("the record a round's own", (r) => { r.round = { n: 1, published: "2026-12-19T10-00-00-000Z", pr: 12, claimId: CLAIM, startHead: r.head ?? "", main: null, merged: null }; }, "that record is a round's own");
      await refused("of another ticket", (r) => { r.ticket = "SMD-8"; }, "that record is of SMD-8, not SMD-9");
      await refused("settled", (r) => { r.outcome = "work-failure"; }, "that record is settled (work-failure)");
      await refused("naming another PR", (r) => { r.pr = 13; }, "that record names PR 13, not 12");
      await refused("naming another branch", (r) => { r.branch = "agent/smd-9-another"; }, "that record names the branch agent/smd-9-another");
      await refused("naming another claim", (r) => { r.claimId = "99999999-2222-3333-4444-555555555555"; }, "that record names another claim");
      await refused("its rounds unreadable", (r) => { r.rounds = [{ n: 0, run: "x", readAt: "2026-12-21T09:00:00.000Z", sessionStarted: false, pushedHead: null, endedAt: "2026-12-21T10:00:00.000Z" }]; }, "its rounds can't be read");
      const w = world({ rounds: [{ n: 1, run: "2026-12-21T10-00-00-000Z", readAt: "2026-12-21T09:00:00.000Z", sessionStarted: true, pushedHead: null, endedAt: "2026-12-21T11:00:00.000Z" }] });
      let moved = "";
      try {
        addRoundEntry(w.pubDir, { n: 1, run: "2026-12-22T10-00-00-000Z", readAt: "2026-12-22T10:00:00.000Z", sessionStarted: false, pushedHead: null });
      } catch (e) {
        moved = String((e as Error)?.message ?? e);
      }
      ok(moved.includes("the record's rounds moved to 1") && readRecord(w.pubDir).rounds?.length === 1, `an entry whose number another took meanwhile is refused, nothing added (${moved.slice(0, 100)})`);
    });

    await section("ends before any session: each writes its entry's end, then its record's outcome; none starts a session", async () => {
      const moved = world();
      sh(["-C", moved.gh, "update-ref", `refs/heads/${BRANCH}`, moved.main1]);
      const pushed = await scenario({ w: moved });
      ok(pushed.result.outcome === "work-failure" && pushed.log.join() === "branchHead" && pushed.sessions.length === 0 && note(pushed.record, "someone pushed to it"), `the PR's branch at another commit on GitHub: ended short before any fetch or session (${pushed.log.join()})`);
      ok(pushed.entry?.endedAt !== undefined && pushed.entry.ended?.includes("someone pushed to it") && pushed.entry.sessionStarted === false && pushed.record.endedAt !== null, "its entry ended in the runner's words, its session never started; its record has its end");
      ok(fate(pushed.record) === "round ended short", `its report's fate: round ended short (${fate(pushed.record)})`);
      const unread = await scenario({ branchHead: async () => ({ ok: false, detail: "GitHub didn't answer" }) });
      ok(unread.result.outcome === "env-failure" && unread.entry?.sessionStarted === false && unread.entry.endedAt !== undefined && fate(unread.record) === "round environment end", "the branch's read failing: an environment end, its entry ended unstarted; its report's fate: round environment end");
      const notKept = await scenario({ mainReads: [(w) => ({ ok: true, sha: w.main1, kept: false, detail: "a stale lock" })] });
      ok(notKept.result.outcome === "env-failure" && notKept.sessions.length === 0 && notKept.record.round?.main === null && notKept.record.round.merged === null && note(notKept.record, "wasn't kept as the runner's ref") && notKept.entry?.endedAt !== undefined && notKept.entry.outcome === "env-failure" && notKept.entry.ended?.includes("wasn't kept as the runner's ref") && notKept.record.endedAt !== null, "main read but not kept as the runner's ref: an environment end before the merge, its main unwritten; its entry ended with that outcome in the runner's words, its record has its end (review pass 5)");
      const failedMain = await scenario({ mainReads: [() => ({ ok: false, detail: "GitHub didn't answer" })] });
      ok(failedMain.result.outcome === "env-failure" && failedMain.sessions.length === 0 && failedMain.entry?.endedAt !== undefined && failedMain.entry.outcome === "env-failure" && failedMain.entry.ended?.includes("couldn't be read") && failedMain.record.endedAt !== null, "main not read: an environment end, its entry ended with that outcome in the runner's words, its record has its end (review pass 5)");
      const conflict = await scenario({ w: world({ mainSeed: { "f.txt": "main's own line\n" } }) });
      ok(conflict.result.outcome === "work-failure" && conflict.sessions.length === 0 && note(conflict.record, "conflicts with the PR's head") && note(conflict.record, "f.txt") && conflict.record.round?.main === conflict.w.main1 && conflict.record.round.merged === null && conflict.entry?.outcome === "work-failure", "a merge that conflicts ends short before any session, naming the path; main written, no merge; its entry names the outcome (review pass 2)");
      let guardThrew = "";
      const refusedItem = await scenario({ items: [ITEMS[0], item("See the image.", { html: null })] }).catch((e: unknown) => { guardThrew = String((e as Error)?.message ?? e); return undefined; });
      ok(refusedItem !== undefined && refusedItem.result.outcome === "work-failure" && refusedItem.log.length === 0 && refusedItem.sessions.length === 0 && note(refusedItem.record, "the maintainer's feedback R2 has no HTML"), `an item the brief refuses ends the round before anything is fetched and before any session, naming it (the guard)${guardThrew ? `: it threw (${guardThrew.slice(0, 120)})` : ""}`);
    });

    await section("the head's fetch and the branch's move: a fetch failing for good ends short; the move is made only from the head (review pass 1)", async () => {
      // Each in github.ts `appClient`'s own shape and words (review pass 5): its final cases are FETCH_HEAD left at another
      // commit and a bare repository's config tampered with; a commit GitHub doesn't hold is git's exit, a retry.
      for (const [what, said] of [
        ["FETCH_HEAD left at another commit", (sha: string) => `the fetch of ${sha.slice(0, 12)} left FETCH_HEAD at ${"e".repeat(12)}, another commit`],
        ["a bare repository's config tampered with", () => "refusing to fetch from a bare repository whose config sets core.fsmonitor: the runner writes no such key, so it was tampered with"],
      ] as [string, (sha: string) => string][]) {
        const final = await scenario({ fetchCommit: async (sha) => ({ ok: false, final: true, detail: said(sha) }) });
        ok(final.result.outcome === "work-failure" && final.sessions.length === 0 && note(final.record, "couldn't be fetched") && note(final.record, said(final.w.startHead)) && final.entry?.endedAt !== undefined, `a fetch of the head that fails for good (${what}): ended short before any session`);
      }
      const passing = await scenario({ fetchCommit: async (sha) => ({ ok: false, detail: `git fetch of ${sha.slice(0, 12)} exited 128: fatal: remote error: upload-pack: not our ref ${sha}` }) });
      ok(passing.result.outcome === "env-failure" && passing.sessions.length === 0 && note(passing.record, "couldn't be fetched") && note(passing.record, "not our ref"), "one that may mend, a commit GitHub doesn't hold among them (git's fetch exiting non-zero): an environment end");
      let other = "";
      const raced = await scenario({
        beforeMain: (call, w) => {
          if (call !== 1) return;
          // Something else moves the bare branch between the head's hold and the move to the merge.
          other = w.main0;
          sh(["-C", w.bare, "update-ref", "--no-deref", refOf(BRANCH), w.main0]);
        },
      });
      const at = git(["-C", raced.w.bare, "rev-parse", refOf(BRANCH)]).stdout.trim();
      ok(raced.result.outcome === "env-failure" && raced.sessions.length === 0 && note(raced.record, "couldn't be moved to the round's merge") && at === other, `the bare branch moved meanwhile: the move to the merge refused (compare and swap on the head), an environment end, the branch left where it was moved (${raced.record.notes.at(-1)?.slice(0, 100)})`);
    });

    await section("Anthropic not answering before the worker's first tool call counts the round neither toward the cap nor against the day's runs (review pass 1)", async () => {
      const outage = (calls: SessionOutcome["calls"]) => (out: SessionOutcome): SessionOutcome => ({ ...out, report: "API Error: 529 overloaded", calls, result: out.result && { ...out.result, isError: true, terminalReason: "api_error", apiErrorStatus: 529, totalCostUsd: 0 } });
      const w = world();
      const first = await scenario({ w, worker: () => {}, workerOut: outage([]) });
      const second = await scenario({ w, worker: () => {}, workerOut: outage([]) });
      const pub = readRecord(w.pubDir);
      ok(first.result.outcome === "env-failure" && second.result.outcome === "env-failure" && second.record.round?.n === 2 && note(second.record, "before its first tool call"), "two rounds the API left unanswered before any tool call: environment ends, the second round 2");
      ok(pub.rounds?.length === 2 && pub.rounds.every((x) => x.sessionStarted === false && x.endedAt !== undefined) && readRounds(pub).counted.length === 0, "their entries ended, neither marked started: no round counted toward the PR's cap");
      const day = dayAt(w.state, first.record, second.record);
      ok(day.ok && !day.use.runs.includes(first.record.run) && !day.use.runs.includes(second.record.run) && first.record.sessions[0]?.unansweredBeforeCall === true, `nor against the day's runs, their sessions so marked (${day.ok ? day.use.runs.join() : day.problem})`);
      const called = await scenario({ w, worker: () => {}, workerOut: outage([{ id: "t0", name: "Bash", input: {} }]) });
      const after = readRecord(w.pubDir);
      const day2 = dayAt(w.state, first.record, second.record, called.record);
      ok(called.result.outcome === "work-failure" && after.rounds?.at(-1)?.sessionStarted === true && readRounds(after).counted.length === 1 && day2.ok && day2.use.runs.includes(called.record.run), "a worker that made a call, then the API failed: a work failure, counted toward the cap and the day's runs");
    });

    await section("the round's base is held: the PR's head under its ref through a sweep, and the merge checked again as the clone takes it", async () => {
      const w = world({ bareHasBranch: false });
      const swept = await scenario({
        w,
        beforeMain: (call) => {
          if (call !== 1) return;
          writeFileSync(join(w.bare, SWEEP_PENDING), "a sweep\n");
          // Ten seconds on, so the sweep's prune takes objects written now too.
          const r = sweepBareRepo(git, w.bare, true, Date.now() + 10_000);
          if (!r.ok) throw new Error(`the sweep failed: ${r.problem}`);
        },
      });
      ok(swept.result.round?.pushable && git(["-C", w.bare, "cat-file", "-e", `${w.startHead}^{commit}`]).code === 0, `a sweep between the head's fetch and the merge keeps the head (held as ${refOf(BRANCH)}): the round goes on (${swept.result.outcome}, ${swept.record.notes.at(-1)?.slice(0, 120)})`);
      let reads = 0;
      const forged = await scenario({
        wrapSpawn: (g) => async (argv, env) => {
          const out = await g(argv, env);
          const at = argv.indexOf("cat-file");
          if (at >= 0 && argv[at + 1] === "commit" && ++reads === 2) return { ...out, stdout: out.stdout.replace("\nauthor ", "\ngpgsig forged\nauthor ") };
          return out;
        },
      });
      ok(reads === 2 && forged.result.outcome === "work-failure" && forged.sessions.length === 0 && note(forged.record, "is not the runner's merge"), "the base, read as the clone takes it, held to the runner's merge: one that isn't (a signature in its header) ends short before any session");
    });

    await section("the clone installs from main's tree alone, then takes the base", async () => {
      const s = await scenario({ w: world({ startSeed: { ".npmrc": "registry=https://registry.invalid/\n" } }), duringWorker: (_pub, ctx) => { if (!existsSync(join(ctx.root, ".npmrc"))) throw new Error("the worker's clone isn't at the round's base"); } });
      ok(s.installs.length === 1 && s.installs[0].npmrc === false && s.installs[0].head === s.w.main1 && s.result.round?.pushable, "an `.npmrc` on the PR's branch: unseen by the install, at the main the round merged; the worker's clone holds it, at the round's base");
      // The bare repository's main lags GitHub's (the checkout's origin/main), and GitHub's changed a lockfile and added
      // an install directory: the prepare installs at the main the round merged, as the suites do (review pass 3).
      const lagging = world({ mainSeed: { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}      - name: Install the second package\n        working-directory: pkg2\n        run: bun install --frozen-lockfile\n`, "pkg/bun.lock": "{ \"lockfileVersion\": 1 }\n", "pkg2/package.json": "{}\n", "pkg2/bun.lock": "{}\n" } });
      const lag = await scenario({ w: lagging });
      const bareMain = git(["-C", lagging.bare, "rev-parse", "refs/heads/main"]).stdout.trim();
      ok(bareMain === lagging.main0 && lag.installs.length === 2 && lag.installs.every((x) => x.head === lagging.main1) && JSON.stringify(lag.record.packages?.installed) === JSON.stringify(["pkg", "pkg2"]) && lag.log.includes(`suites at ${lagging.main1}`) && lag.result.round?.pushable, `the bare repository's main behind GitHub's: the prepare installs at the main the round merged, both directories it names, as the suites install there (${JSON.stringify(lag.record.packages?.installed)}, ${lag.result.outcome}, ${lag.record.notes.at(-1)?.slice(0, 100)})`);
    });

    await section("the review: no answer code resumes nothing; open, unanswered and new resume once, the second read labelled F", async () => {
      const none = await scenario({ review: () => "I could not review this." });
      ok(none.sessions.join() === "worker,review" && none.record.review?.read === "unparsed" && none.record.review.open >= 3 && note(none.record, "every feedback item is listed open, unanswered") && none.result.round?.pushable?.resume === "none", `a report with no line its code starts: the worker not resumed, every item listed open (${none.sessions.join()})`);
      const limited = await scenario({ reviewLimit: true, review: (c) => ITEMS.map((_, i) => `${c} R${i + 1}: addressed`).join("\n") });
      ok(limited.sessions.join() === "worker,review" && limited.record.review?.read === "unfinished" && limited.result.round?.pushable?.items.every((x) => !x.answered), "a review its limit stopped: its coded lines read as no answer, every item unanswered, the worker not resumed");
      const empty = await scenario({ review: () => "" });
      ok(empty.sessions.join() === "worker,review" && empty.record.review?.read === "empty", "an empty report: likewise, recorded empty");
      const mixed = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: open — the bound has no test\n${c} new: the helper's caller still uses the old name\n${c} R7: addressed` });
      const resume = mixed.workerPrompts[1] ?? "";
      const second = mixed.reviewPrompts[1] ?? "";
      ok(mixed.sessions.join() === "worker,review,resume,second", `open, unanswered and new: the worker resumed once, the review read again once (${mixed.sessions.join()})`);
      ok(resume.includes("R2 (the maintainer's comment): Add a test for the bound. — the review's answer: open — the bound has no test") && resume.includes("R3 (the maintainer's comment): Say why in the record. — the review left it unanswered") && resume.includes("a new problem the review found: the helper's caller still uses the old name") && !resume.includes("Rename the helper."), "the resume's findings: R2 open with the review's words, R3 unanswered, the new problem; R1, addressed, not among them");
      ok(/^F1\. R2 /m.test(second) && /^F2\. R3 /m.test(second) && /^F3\. a new problem/m.test(second) && !/^R\d+\. /m.test(second), "the second read is labelled F1 to F3, over the findings, never R");
      // One answer in form is enough to read the report (run.ts `formed`): the boundary, not only many (the tidy).
      const single = await scenario({ review: (c) => `${c} R2: open — the bound has no test` });
      ok(single.sessions.join() === "worker,review,resume,second" && single.record.review?.read === "findings" && single.result.round?.pushable?.resume === "taken", `a report with a single answer in form: read, the worker resumed once (${single.sessions.join()}, ${single.record.review?.read})`);
      const p = mixed.result.round?.pushable;
      ok(p?.resume === "taken" && p.items[0].addressed && p.items[1].answered && p.items[1].answer.includes("no test") && !p.items[2].answered && p.stray.join() === "R7: addressed" && mixed.record.review?.findings === 3 && note(mixed.record, "1 answer(s) past the last item kept apart"), "the result keeps each item's first answer, the answer past the last item apart (stray), resuming nothing; the record counts three findings");
      ok(p !== undefined && p !== null && p.items.every((x) => x.addressed && x.second === "") && p.openFindings.length === 0 && p.addressed.length === 3, "the second read addressing every finding: each item addressed in the result, as `addressed` and `openFindings` have it (review pass 1)");
      const half = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: open — the bound has no test\n${c} new: the helper's caller still uses the old name`, second: (c) => `${c} F1: open — still no test of the bound\n${c} F2: addressed\n${c} F3: addressed` });
      const h = half.result.round?.pushable;
      ok(h?.resume === "taken" && h.items[0].addressed && !h.items[1].addressed && h.items[1].answer.includes("the bound has no test") && h.items[1].second.includes("still no test of the bound") && h.items[2].addressed && h.items[2].second === "" && h.openFindings.length === 1 && h.openFindings[0].includes("R2") && h.addressed.length === 2, `the second read leaving one item open: that item open with both reads' words, the rest addressed, as \`openFindings\` (one, R2) and \`addressed\` (two) say (${h?.openFindings.length})`);
      // A coded report with no line in the form (review pass 1): read as unparsed, its text listed open, no resume.
      for (const [what, said] of [["the way out after the code", "I could not review this: the diff is empty."], ["`no findings`, a first run's form", "no findings"]] as const) {
        const coded = await scenario({ review: (c) => `${c} ${said}` });
        const cp = coded.result.round?.pushable;
        ok(coded.sessions.join() === "worker,review" && coded.record.review?.read === "unparsed" && note(coded.record, "answer no item within the list") && cp?.resume === "none" && cp.items.every((x) => !x.answered && !x.addressed) && cp.openFindings.some((f) => f.includes("couldn't read as findings") && f.includes(said)), `a coded report in neither form (${what}): unparsed, its text listed open, every item open, the worker not resumed (${coded.sessions.join()})`);
      }
      const beside = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: addressed\n${c} R3: addressed\n${c} I also read the tests.` });
      const bp = beside.result.round?.pushable;
      ok(beside.sessions.join() === "worker,review" && beside.record.review?.read === "none" && bp?.items.every((x) => x.addressed) && bp.openFindings.join() === "A line of the review's report the runner couldn't read as a finding: I also read the tests." && note(beside.record, "neither an answer to an item nor a new problem"), "a coded line in neither form beside answers: kept, listed open, resuming nothing");
      const mid = await scenario({ review: (c) => `I read it; my code was ${c} R1: addressed` });
      ok(mid.record.review?.read === "unparsed" && note(mid.record, "has no line starting with the read's code") && mid.sessions.join() === "worker,review", "a code mid-sentence is no code: the report has no line its code starts");
      // Coded lines that answer no item and name no problem are no report in the form (review pass 2): unparsed, its
      // text listed open, no resume; an answer past the last item is still kept apart.
      for (const [what, said, stray] of [["an answer past the last item alone", "R9: addressed", "R9: addressed"], ["`new: none` alone", "new: none", ""], ["an empty `new:` alone", "new:", ""]] as const) {
        const lone = await scenario({ review: (c) => `${c} ${said}` });
        const lp = lone.result.round?.pushable;
        ok(lone.sessions.join() === "worker,review" && lone.record.review?.read === "unparsed" && lp?.resume === "none" && lp.items.every((x) => !x.answered) && lp.openFindings.some((f) => f.includes("couldn't read as findings")) && lp.stray.join() === stray, `a coded report of ${what}: unparsed, its text and every item listed open, the worker not resumed, stray ${stray ? "kept" : "empty"} (review pass 2; ${lone.sessions.join()}, ${lone.record.review?.read})`);
      }
      // A `new:` line is no answer to an item, whatever it says (review pass 4): `new: none identified`, past
      // NOTHING_NEW, or a real problem alone is unparsed, its text listed open; beside answers, a problem is a finding.
      const noneSaid = await scenario({ review: (c) => `${c} new: none identified` });
      const np = noneSaid.result.round?.pushable;
      ok(noneSaid.sessions.join() === "worker,review" && noneSaid.record.review?.read === "unparsed" && np?.resume === "none" && np.items.every((x) => !x.answered) && np.openFindings.some((f) => f.includes("couldn't read as findings") && f.includes("none identified")), `a coded report of \`new: none identified\` alone: unparsed, its text and every item listed open, the worker not resumed (review pass 4; ${noneSaid.sessions.join()}, ${noneSaid.record.review?.read})`);
      const onlyNew = await scenario({ review: (c) => `${c} new: the helper leaks a handle` });
      const op = onlyNew.result.round?.pushable;
      ok(onlyNew.sessions.join() === "worker,review" && onlyNew.record.review?.read === "unparsed" && op?.resume === "none" && op.items.every((x) => !x.answered) && op.openFindings.some((f) => f.includes("couldn't read as findings") && f.includes("the helper leaks a handle")) && note(onlyNew.record, "answer no item within the list"), `a coded report of a real \`new:\` problem alone: unparsed, the problem listed open in its text, the worker not resumed (review pass 4; ${onlyNew.sessions.join()}, ${onlyNew.record.review?.read})`);
      const withNew = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: addressed\n${c} R3: addressed\n${c} new: the helper leaks a handle` });
      const wp = withNew.result.round?.pushable;
      ok(withNew.sessions.join() === "worker,review,resume,second" && withNew.record.review?.read === "findings" && withNew.record.review.findings === 1 && wp?.resume === "taken" && wp.items.every((x) => x.addressed) && /^F1\. a new problem the review found: the helper leaks a handle/m.test(withNew.reviewPrompts[1] ?? ""), `answers beside a \`new:\` problem: in form, the problem the one finding, the worker resumed on it (review pass 4; ${withNew.sessions.join()}, ${withNew.record.review?.read})`);
      // The second read's coded line in neither form is listed open, as the first read's are (review pass 2).
      const said2 = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: open — the bound has no test\n${c} R3: addressed`, second: (c) => `${c} F1: addressed\n${c} the tests still fail on CI` });
      const s2 = said2.result.round?.pushable;
      ok(s2?.resume === "taken" && s2.items.every((x) => x.addressed) && s2.openFindings.join() === "A line of the review's second read the runner couldn't read as an answer: the tests still fail on CI" && said2.record.review?.open === 1 && note(said2.record, "1 line(s) starting with its code in neither form"), `a second read's coded line in neither form beside its answers: the resume taken, the line listed open, not lost (review pass 2; ${JSON.stringify(s2?.openFindings)})`);
      // After a taken resume the round gives one report, the gated work's (review pass 3).
      const resumed = await scenario({ review: (c) => `${c} R1: addressed\n${c} R2: open — the bound has no test\n${c} R3: addressed`, workerReport: WORKED, resumeReport: `${WORKED} The bound's test added.` });
      ok(resumed.result.round?.pushable?.resume === "taken" && resumed.result.round.workerReport === `${WORKED} The bound's test added.` && resumed.result.round.pushable.workerReport === resumed.result.round.workerReport, `a taken resume: the round's report is the resumed worker's, as its pushable's is (${resumed.result.round?.workerReport?.slice(-30)})`);
    });

    await section("the worker's commits: a rewritten history refused at the import; none made, or none changing the base's tree (a taken resume's too), is a no-op", async () => {
      const rewrite = await scenario({
        worker: ({ root, bundlePath }) => {
          sh(["-C", root, "reset", "-q", "--hard", "HEAD~1"]);
          write(root, { "f.txt": "rewritten\n" });
          sh(["-C", root, "commit", "-q", "-am", "[core] rewrite (SMD-9)"]);
          sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]);
        },
      });
      ok(rewrite.result.outcome === "work-failure" && rewrite.record.step === "review" && rewrite.sessions.join() === "worker" && note(rewrite.record, "the worker's bundle: git fetch from the bundle failed") && rewrite.entry?.sessionStarted === true && rewrite.entry.endedAt !== undefined, "a worker that dropped the round's base from its branch: refused at the import (no `+`), before any review; its entry ended, its session counted");
      const idle = await scenario({ worker: ({ root, bundlePath }) => { sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]); }, workerReport: "Nothing to change: each item is already done." });
      ok(idle.result.outcome === "no-op" && idle.result.round?.workerReport === "Nothing to change: each item is already done." && idle.sessions.join() === "worker" && fate(idle.record) === "round no-op" && idle.entry?.outcome === "no-op", "a worker with no commit over the base: a no-op, its words kept for the comment, its entry naming the outcome; its report's fate: round no-op");
      // Commits that change nothing of the base's tree are no change (review pass 2): an empty commit, a commit and its revert.
      const empty = await scenario({ worker: ({ root, bundlePath }) => { sh(["-C", root, "commit", "-q", "--allow-empty", "-m", "[core] nothing (SMD-9)"]); sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]); } });
      ok(empty.result.outcome === "no-op" && empty.sessions.join() === "worker" && note(empty.record, "its commits change nothing"), `a worker's empty commit: a no-op, never reviewed or gated (review pass 2; ${empty.result.outcome}, ${empty.record.notes.at(-1)?.slice(0, 80)})`);
      const reverted = await scenario({
        worker: ({ root, bundlePath }) => {
          write(root, { "f.txt": "the thing changed\n" });
          sh(["-C", root, "commit", "-q", "-am", "[core] change (SMD-9)"]);
          sh(["-C", root, "revert", "--no-edit", "HEAD"]);
          sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]);
        },
      });
      ok(reverted.result.outcome === "no-op" && reverted.sessions.join() === "worker" && note(reverted.record, "its commits change nothing"), `a worker's commit and its revert: a no-op (review pass 2; ${reverted.result.outcome})`);
      // A taken resume that reverts the work leaves the head at the base's tree: a no-op too, never gated (review pass 4).
      const undone = await scenario({
        review: (c) => `${c} R1: addressed\n${c} R2: open — the bound has no test\n${c} R3: addressed`,
        resume: ({ root, bundlePath }) => { sh(["-C", root, "revert", "--no-edit", "HEAD"]); sh(["-C", root, "bundle", "create", "-q", bundlePath, BRANCH]); },
        resumeReport: "Reverted: the change broke the bound.",
      });
      ok(undone.result.outcome === "no-op" && undone.sessions.join() === "worker,review,resume,second" && undone.record.step === "review" && undone.record.gate === null && undone.result.round?.pushable === null && undone.result.round.workerReport === "Reverted: the change broke the bound." && note(undone.record, "the resumed worker made no change to the round's base's tree (its commits change nothing)") && undone.entry?.outcome === "no-op" && fate(undone.record) === "round no-op", `a taken resume that reverts the work: a no-op, never gated, the resumed worker's words the round's report (review pass 4; ${undone.result.outcome}, ${undone.sessions.join()}, ${undone.record.notes.at(-1)?.slice(0, 80)})`);
      const wayOut = await scenario({ worker: () => {}, workerReport: "The feedback asks for a new dependency." });
      ok(wayOut.result.outcome === "work-failure" && wayOut.result.round?.workerReport === "The feedback asks for a new dependency." && note(wayOut.record, "the worker's bundle"), "a worker that took the way out (no bundle): ended short, its words kept");
    });

    await section("the gate reads the change record against main: kept passes, deleted fails", async () => {
      const deleted = await scenario({ worker: commits({ "f.txt": "the thing changed\n" }, ["changes/smd-9.md"]) });
      ok(deleted.result.outcome === "work-failure" && deleted.record.gate?.failed.includes(fragmentFor("SMD-9").check) && fate(deleted.record) === "round ended short", `a round that deletes the first run's change record fails the gate on it (${deleted.record.gate?.failed.join(", ")})`);
      const kept = await scenario({});
      ok(kept.record.gate?.pass === true && !kept.workerPrompts[0]?.includes("adds or edits"), "one that leaves it as the first run wrote it passes: the record is read on the branch's net change against main, and the round's brief carries its own record rule, not a first run's");
    });

    await section("step 7: main read again before the suites and after them; main unread, or main force-pushed off the round's, end the round, its label kept; no commit put on main", async () => {
      const same = await scenario({ beforeMain: (call, w) => { if (call === 2) moveMain(w, { "n.txt": "more of main\n" }); } });
      ok(same.result.round?.pushable && note(same.record, "with the workflow files of the head to push") && same.mainNowCalls() === 0 && descends(same.w, same.w.startHead, same.result.round.pushable.head) && same.result.round.pushable.step7Merge === null && same.result.round.pushable.ciBase === same.w.main1, "main moved with the round's workflows: the round goes on, no merge at step 7, its head a fast-forward of the start head");
      let newer = "";
      const unkept = await scenario({ beforeMain: (call, w) => { if (call === 2) newer = moveMain(w, { "n.txt": "more of main\n" }); }, mainReads: [undefined, () => ({ ok: true, sha: newer, kept: false, detail: "a stale lock" })] });
      ok(unkept.result.outcome === "env-failure" && unkept.record.step === "gate" && note(unkept.record, "wasn't kept as the runner's ref"), "a newer main read after the gate but not kept as the runner's ref: an environment end");
      // A read that says nothing of `kept` is no kept read (`MainRead.kept` is optional): the same end (the tidy).
      let newer3 = "";
      const silent = await scenario({ beforeMain: (call, w) => { if (call === 2) newer3 = moveMain(w, { "n.txt": "yet more of main\n" }); }, mainReads: [undefined, () => ({ ok: true, sha: newer3 })] });
      ok(silent.result.outcome === "env-failure" && silent.record.step === "gate" && note(silent.record, "wasn't kept as the runner's ref"), `a newer main read after the gate with no word of its ref kept: an environment end (${silent.result.outcome})`);
      const unkeptPub = readRecord(unkept.w.pubDir);
      ok(unkeptPub.rounds?.at(-1)?.step7End === undefined && readRounds(unkeptPub).counted.length === 1, `…and counted toward the PR's cap, as any end after the worker's session is: only main unread, a main force-pushed off the round's, or one that kept changing its workflows is exempt (${readRounds(unkeptPub).counted.length} counted)`);
      // Main unread at step 7, or read as no commit id: counted toward no cap, as 2c-1 counted a changed workflow (the
      // maintainer's second call, 2026-12-23; since 2c-2 a changed workflow is merged).
      for (const [what, read] of [["couldn't be read", () => ({ ok: false, detail: "GitHub didn't answer" })], ["read as no commit id", () => ({ ok: true, sha: "not-a-commit", kept: true })]] as [string, () => MainRead][]) {
        const un = await scenario({ mainReads: [undefined, read] });
        const unPub = readRecord(un.w.pubDir);
        const x = unPub.rounds?.at(-1);
        ok(un.result.outcome === "env-failure" && un.record.step === "gate" && x?.step7End === true && x.sessionStarted === true && x.outcome === "env-failure" && readRounds(unPub).counted.length === 0 && note(un.record, "counted toward no cap"), `main ${what} at step 7: an environment end, its entry marked step7End, counted toward no cap (${un.result.outcome}, ${readRounds(unPub).counted.length} counted)`);
      }
      // A newer main force-pushed off the one the round merged, its workflows unchanged: an environment end marked
      // step7End, counted toward no cap (review pass 4, the runner's default); the ancestry read failing: counted.
      const forced = await scenario({ beforeMain: (call, w) => {
        if (call !== 2) return;
        const work = join(fixture, `w${seq++}-forced`);
        sh(["clone", "-q", w.gh, work]);
        sh(["-C", work, "switch", "-q", "--detach", w.main0]);
        write(work, { "n.txt": "main as rewritten\n" });
        sh(["-C", work, "add", "-A"]);
        sh(["-C", work, "commit", "-q", "-m", "main rewritten"]);
        sh(["-C", work, "push", "-q", "-f", "origin", "HEAD:refs/heads/main"]);
        rmSync(work, { recursive: true, force: true });
      } });
      const forcedPub = readRecord(forced.w.pubDir);
      const fx = forcedPub.rounds?.at(-1);
      ok(forced.result.outcome === "env-failure" && forced.result.round?.pushable === null && forced.record.step === "gate" && forced.record.gate?.pass === true && note(forced.record, `which doesn't hold ${forced.w.main1.slice(0, 12)}, the main the round merged`) && fx?.step7End === true && fx.sessionStarted === true && fx.outcome === "env-failure" && readRounds(forcedPub).counted.length === 0 && !forced.log.some((x) => x.startsWith("suites")), `main force-pushed off the round's main between the gate and step 7, its workflows unchanged: an environment end, its entry marked step7End, counted toward no cap, before any suites (review pass 4; SMD-5327 PR 2c-2 review pass 1 reads main before them; ${forced.result.outcome}, ${readRounds(forcedPub).counted.length} counted)`);
      const wa = world();
      let moved = "";
      const ancestryFails = await scenario({
        w: wa,
        beforeMain: (call, w) => { if (call === 2) moved = moveMain(w, { "n.txt": "more of main\n" }); },
        gitWrap: (g) => (args, opts) => (args.includes("--is-ancestor") && args.at(-2) === wa.main1 && args.at(-1) === moved ? { code: 128, stdout: "", stderr: "fatal: unable to read object", overflow: false, stdoutBytes: 0, boundBytes: opts?.maxBytes } : g(args, opts)),
      });
      const afPub = readRecord(wa.pubDir);
      ok(ancestryFails.result.outcome === "env-failure" && ancestryFails.record.step === "gate" && note(ancestryFails.record, "fatal: unable to read object") && afPub.rounds?.at(-1)?.step7End === undefined && readRounds(afPub).counted.length === 1, `a git that fails the ancestry read of a newer main at step 7: an environment end, counted toward the cap as a failed compare is (review pass 4; ${ancestryFails.result.outcome}, ${readRounds(afPub).counted.length} counted)`);
      // The guard on the main the round merged, which roundBase never lets be anything but a commit id (it holds `main`'s
      // read to one first): called directly, so a value that could read as an option never reaches git (review pass 5).
      const asked: string[][] = [];
      const bad = await mainAtStep7({
        bareRepo: fixture,
        head: "a".repeat(40),
        roundMain: "--output=/dev/null",
        git: (args) => { asked.push(args); return { code: 0, stdout: "", stderr: "" }; },
        deps: { github: { branchHead: async () => ({ ok: false, detail: "unused" }), fetchCommit: async () => ({ ok: false, detail: "unused" }), fetchMain: async () => ({ ok: true, sha: "b".repeat(40), kept: true }) }, gitSpawn: realGitSpawn, home: fixture },
      });
      ok(bad.end !== null && bad.end.outcome === "env-failure" && bad.end.note.includes("is no commit id to compare main on GitHub with") && bad.end.step7End === undefined && asked.length === 0, `a main the round merged that is no commit id: an environment end, counted, git never run (review pass 5; ${bad.end?.note.slice(0, 120)}, ${asked.length} git call(s))`);
      // The same main, its ref's write failing: the ref already holds it since the base, so the round goes on (review pass 3).
      const same2 = await scenario({ mainReads: [undefined, (w) => ({ ok: true, sha: w.main1, kept: false, detail: "a stale lock" })] });
      ok(same2.result.round?.pushable && same2.result.outcome === null && note(same2.record, "as the runner's ref already holds it"), `the main the round merged, read again but not kept: the round goes on (review pass 3; ${same2.result.outcome}, ${same2.record.notes.at(-1)?.slice(0, 100)})`);
      // Two step 7 ends for main unread on one PR: neither counts toward its cap, both against the day (the maintainer's
      // calls, 2026-12-23; review pass 3). Two workflow ends until SMD-5327 PR 2c-2, which merges such a main.
      const w2 = world();
      const unreadAt7 = { mainReads: [undefined, () => ({ ok: false as const, detail: "GitHub didn't answer" })] };
      const one = await scenario({ w: w2, ...unreadAt7 });
      const two = await scenario({ w: w2, ...unreadAt7 });
      const pub2 = readRecord(w2.pubDir);
      const day = dayAt(w2.state, one.record, two.record);
      ok(one.result.outcome === "env-failure" && two.result.outcome === "env-failure" && two.record.round?.n === 2 && pub2.rounds?.length === 2 && pub2.rounds.every((x) => x.step7End === true && x.sessionStarted === true && x.outcome === "env-failure") && readRounds(pub2).counted.length === 0 && readRounds(pub2).lastN === 2, `two rounds step 7 ended for main unread: both entries marked so, neither counted toward the PR's cap, the next round numbered past them (${readRounds(pub2).counted.length} counted)`);
      ok(day.ok && day.use.runs.includes(one.record.run) && day.use.runs.includes(two.record.run), `both still count against the day's runs (${day.ok ? day.use.runs.length : day.problem})`);
    });

    await section("step 7 merges a newer main that changed a workflow into the gated head, gates it told of it, and reads main again after the suites (SMD-5327 PR 2c-2)", async () => {
      /** A main that changed a workflow (the `k`th change), with a file of its own beside. */
      const wfChange = (w: World, k: number): string => moveMain(w, { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}# changed ${k}\n`, [`main-${k}.txt`]: `main's change ${k}\n` });
      const parentsOf = (w: World, c: string): string[] => git(["-C", w.bare, "rev-list", "--parents", "-n", "1", c]).stdout.trim().split(" ").slice(1);
      const branchAt = (w: World): string => git(["-C", w.bare, "rev-parse", refOf(BRANCH)]).stdout.trim();
      const wfOf = (w: World, c: string): string => git(["-C", w.bare, "rev-parse", `${c}:.github/workflows`]).stdout.trim();
      const counted = (w: World): number => readRounds(readRecord(w.pubDir)).counted.length;
      /** The round's own record as it stands, read while the round runs. */
      const ownNow = (w: World): RunRecord | undefined => readdirSync(runsDir(w.state)).filter((x) => x !== PUBLISHED).map((x) => readRecord(runDir(w.state, x))).at(0);
      let n1 = "";
      const wm = world();
      let atMerge: unknown = "unread";
      // Main changes a workflow during the worker session, so the first read after the gate finds it, before any suites.
      const merged = await scenario({
        w: wm,
        beforeMain: (call, w) => { if (call === 2) n1 = wfChange(w, 1); },
        // The step 7 merge's commit-tree: the record already names its main, with no merge yet (before the merge is made).
        wrapSpawn: (g) => async (argv, env) => {
          if (argv.includes("commit-tree") && argv.some((x) => x.includes("at step 7"))) atMerge = ownNow(wm)?.round?.step7;
          return g(argv, env);
        },
      });
      const p = merged.result.round?.pushable;
      // The gated head: the worker's commit, the bare branch's at the review.
      const gatedHead = merged.reviewAt[0]?.worker ?? "";
      const own = merged.record;
      ok(merged.result.outcome === null && p !== null && p !== undefined && p.step7Merge !== null && p.step7Merge.main === n1 && p.step7Merge.commit === p.head && p.ciBase === n1 && p.base === own.round?.merged && JSON.stringify(parentsOf(merged.w, p.head)) === JSON.stringify([gatedHead, n1]), `a newer main that changed a workflow: merged into the gated head at step 7, the round pushable on the merge, its parents the gated head then that main, its ciBase that main, its base the round's (${merged.result.outcome}, ${own.notes.at(-1)?.slice(0, 120)})`);
      ok(gatedHead !== "" && note(own, `step 7 merged main ${n1} into the gated head ${gatedHead} as ${p?.head}`) && p !== null && p !== undefined && own.head === p.head && branchAt(merged.w) === p.head && JSON.stringify(own.round?.step7) === JSON.stringify([{ main: n1, merged: p.head }]) && own.gate?.pass === true && merged.entry?.step7End === undefined && merged.entry?.endedAt === undefined && fate(own) === "round pushable", "the record names the merge as its head and in `round.step7` with its main, the gate passed on it, the bare branch at it; its entry open, no step7End; its fate round pushable");
      ok(p !== null && p !== undefined && merged.log.join() === `branchHead,fetchCommit,fetchMain1,fetchMain2,suites at ${n1},fetchMain3` && JSON.stringify(merged.suitesOn) === JSON.stringify([p.head]), `main read once the gate passed, before any suites: the suites ran once, on the merge at the newer main, main read again after them (review pass 1, "Read before and after"; ${merged.log.join()})`);
      ok(JSON.stringify(atMerge) === JSON.stringify([{ main: n1, merged: null }]), `the newer main is written into the round's record before step 7's merge is made, with no merge yet (${JSON.stringify(atMerge)})`);
      ok(note(own, `main on GitHub is still ${n1.slice(0, 12)}, the main step 7 merged`), "the last read finds main still the one step 7 merged, which carries the round on");
      ok(p !== null && p !== undefined && wfOf(merged.w, p.head) === wfOf(merged.w, n1) && descends(merged.w, merged.w.startHead, p.head) && newerMainIn(git, merged.w.bare, p.head, n1) === null, "the merge holds the newer main's workflows, is a fast-forward of the head the round started from, and its history sits on that main as the gate reads it (newerMainIn)");
      const statOf = (from: string, to: string) => git(["-C", merged.w.bare, "diff", "--stat=200", "--no-renames", "--no-ext-diff", "--no-textconv", from, to]).stdout;
      ok(p !== null && p !== undefined && p.diffStat !== "" && p.diffStat === statOf(own.round?.merged ?? "", gatedHead) && p.diffStat.includes("f.txt") && !p.diffStat.includes("main-1.txt") && !p.diffStat.includes(".github"), `the PR comment's diff stat is git's of the round's base to the gated head, the worker's change alone, none of main's files (${p?.diffStat.trim().split("\n").join(" | ")})`);
      const msg = git(["-C", merged.w.bare, "cat-file", "commit", p?.head ?? ""]).stdout;
      ok(msg.slice(msg.indexOf("\n\n") + 2) === mergeMessage(gatedHead, n1, "SMD-9", 1, "step7") && msg.includes(`at step 7 (SMD-9)`), "the merge's message is step 7's own wording, byte for byte");
      // The sweep keeps the merge and its main: the branch's ref names it (live-run.ts BARE_REFS_KEPT).
      writeFileSync(join(merged.w.bare, SWEEP_PENDING), "a sweep\n");
      const swept = sweepBareRepo(git, merged.w.bare, true, Date.now() + 10_000);
      ok(swept.ok && p !== null && p !== undefined && branchAt(merged.w) === p.head && git(["-C", merged.w.bare, "cat-file", "-e", `${p.head}^{commit}`]).code === 0 && git(["-C", merged.w.bare, "cat-file", "-e", `${n1}^{commit}`]).code === 0, `a sweep after the round keeps step 7's merge and its main (${swept.ok ? "swept" : swept.problem})`);

      // A conflict at step 7 ends the round short, counted (the maintainer's call, 2026-12-28, "ends short").
      const clash = await scenario({ beforeMain: (call, w) => { if (call === 2) moveMain(w, { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}# changed\n`, "f.txt": "main's own f\n" }); } });
      ok(clash.result.outcome === "work-failure" && clash.record.step === "gate" && note(clash.record, "conflicts at step 7 with the gated head") && note(clash.record, "f.txt") && clash.entry?.step7End === undefined && counted(clash.w) === 1 && clash.record.round?.step7?.length === 1 && clash.record.round.step7[0].merged === null && branchAt(clash.w) === clash.record.head && fate(clash.record) === "round ended short", `a newer main that conflicts with the gated head: ended short at step 7, naming the path, counted, its main written with no merge, the branch at the gated head (${clash.result.outcome}, ${clash.record.notes.at(-1)?.slice(0, 120)})`);
      // The merge read back as the clone would take it, held to the runner's: one that isn't (a signature) ends short.
      let reads = 0;
      const forged = await scenario({
        beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); },
        wrapSpawn: (g) => async (argv, env) => {
          const out = await g(argv, env);
          const at = argv.indexOf("cat-file");
          if (at >= 0 && argv[at + 1] === "commit" && ++reads === 4) return { ...out, stdout: out.stdout.replace("\nauthor ", "\ngpgsig forged\nauthor ") };
          return out;
        },
      });
      ok(reads >= 4 && forged.result.outcome === "work-failure" && note(forged.record, "is not the runner's step 7 merge") && forged.entry?.step7End === undefined && counted(forged.w) === 1 && forged.result.round?.pushable === null, `step 7's merge read back not as the runner's (a signature in its header): ended short, counted (${forged.result.outcome}, ${forged.record.notes.at(-1)?.slice(0, 120)})`);
      // The bare branch moved off the gated head meanwhile: the move to the merge refused, an environment end, counted.
      const raced = await scenario({ beforeMain: (call, w) => { if (call !== 2) return; wfChange(w, 1); sh(["-C", w.bare, "update-ref", "--no-deref", refOf(BRANCH), w.main0]); } });
      ok(raced.result.outcome === "env-failure" && note(raced.record, "couldn't be moved from") && raced.entry?.step7End === undefined && counted(raced.w) === 1 && branchAt(raced.w) === raced.w.main0, `the bare branch moved before step 7's merge: its move refused (compare and swap on the gated head), an environment end, counted (${raced.record.notes.at(-1)?.slice(0, 120)})`);
      // The merge failing in git: an environment end, counted.
      const broken = await scenario({
        beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); },
        wrapSpawn: (g) => async (argv, env) => (argv.includes("commit-tree") && argv.some((x) => x.includes("at step 7")) ? { code: 128, stdout: "", stderr: "fatal: the object store broke" } : g(argv, env)),
      });
      ok(broken.result.outcome === "env-failure" && note(broken.record, "couldn't be merged into the gated head at step 7") && note(broken.record, "the object store broke") && broken.entry?.step7End === undefined && counted(broken.w) === 1, `step 7's merge failing in git: an environment end, counted (${broken.record.notes.at(-1)?.slice(0, 120)})`);
      // The second gate failing (commitlint refusing the merge's message, as a stand-in): the branch and the record's head
      // back at the gated head, a work failure, its gate the failed one (the maintainer's call, 2026-12-28).
      const refused = await scenario({ beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); }, commitlint: (m) => (m.includes("at step 7") ? { ok: false, problems: ["refused"] } : { ok: true, problems: [] }) });
      const firstHead = refused.record.round?.step7?.[0]?.merged ?? "";
      ok(refused.result.outcome === "work-failure" && refused.record.step === "gate" && refused.record.gate?.pass === false && refused.record.gate.failed.join() === "commit messages pass commitlint" && note(refused.record, "failed the gate: commit messages pass commitlint") && firstHead !== "" && refused.record.head !== firstHead && branchAt(refused.w) === refused.record.head && parentsOf(refused.w, firstHead)[0] === refused.record.head && counted(refused.w) === 1 && refused.entry?.step7End === undefined && fate(refused.record) === "round ended short", `step 7's merge failing the gate: ended short, counted, the branch and the record's head back at the gated head (${refused.result.outcome}, ${refused.record.notes.at(-1)?.slice(0, 140)})`);
      // Main moving on after step 7's merge with the merge's workflows: no second merge, the merge pushed on its main.
      let moved1 = "";
      const calm = await scenario({ beforeMain: (call, w) => { if (call === 2) moved1 = wfChange(w, 1); if (call === 3) moveMain(w, { "later.txt": "main moves on, its workflows kept\n" }); } });
      const cp = calm.result.round?.pushable;
      ok(cp !== null && cp !== undefined && cp.step7Merge?.main === moved1 && cp.ciBase === moved1 && calm.record.round?.step7?.length === 1 && note(calm.record, "with the workflow files of the head to push") && calm.log.at(-1) === "fetchMain3", `main moving on after step 7's merge with that merge's workflows: compared with the merge, no second merge (${calm.log.join()})`);
      // The merge's workflows read back as other than main's (a git that lies on that read): an environment end, counted.
      let trees = 0;
      const unlike = await scenario({
        beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); },
        gitWrap: (g) => (args, opts) => {
          const r = g(args, opts);
          return args.includes("ls-tree") && args.at(-1) === ".github/workflows" && ++trees === 3 ? { ...r, stdout: r.stdout.replace(/ [0-9a-f]{40}\t/, ` ${"e".repeat(40)}\t`) } : r;
        },
      });
      ok(trees >= 3 && unlike.result.outcome === "env-failure" && note(unlike.record, "doesn't hold main") && unlike.entry?.step7End === undefined && counted(unlike.w) === 1, `step 7's merge read back with workflows not main's: an environment end, counted (${unlike.result.outcome}, ${unlike.record.notes.at(-1)?.slice(0, 120)})`);
      // Main changing its workflows again while the merge is gated and the suites run: merged again, on the newest main.
      const mains: string[] = [];
      const again = await scenario({ beforeMain: (call, w) => { if (call === 2 || call === 3) mains.push(wfChange(w, call)); } });
      const ap = again.result.round?.pushable;
      const gatedAgain = again.reviewAt[0]?.worker ?? "";
      ok(again.result.outcome === null && ap !== null && ap !== undefined && ap.step7Merge?.main === mains[1] && ap.ciBase === mains[1] && JSON.stringify(parentsOf(again.w, ap.head)) === JSON.stringify([gatedAgain, mains[1]]) && JSON.stringify(again.record.round?.step7?.map((x) => x.main)) === JSON.stringify(mains) && again.record.round?.step7?.every((x) => x.merged !== null) && again.log.filter((x) => x.startsWith("suites")).join() === mains.map((m) => `suites at ${m}`).join() && again.log.at(-1) === "fetchMain4", `main changing its workflows again after step 7's merge: merged again into the gated head, pushable on the newest main, the suites run on each merge, main read last (${again.log.join()})`);
      // A change past STEP7_MERGES merges: an environment end marked step7End, counted toward no cap. Main stops changing
      // after the read that passes the bound, so a round with no bound ends pushable rather than looping (review pass 1).
      const restless = await scenario({ beforeMain: (call, w) => { if (call >= 2 && call <= STEP7_MERGES + 2) wfChange(w, call); } });
      ok(restless.result.outcome === "env-failure" && restless.record.step === "gate" && restless.entry?.step7End === true && counted(restless.w) === 0 && note(restless.record, "main kept changing its workflows") && restless.record.round?.step7?.length === STEP7_MERGES && restless.log.filter((x) => x.startsWith("fetchMain")).length === STEP7_MERGES + 2 && fate(restless.record) === "round environment end", `main changing its workflows a ${STEP7_MERGES + 1}th time: an environment end, its entry marked step7End, counted toward no cap, after ${STEP7_MERGES} merges (${restless.result.outcome}, ${restless.record.notes.at(-1)?.slice(0, 120)})`);

      // The second gate failing on the loop's second pass: the branch and the record's head back at the first merge, the
      // commit it was at, never the gated head (review pass 1, reviewer B's probe D).
      const twoMains: string[] = [];
      let onFirstMerge: RunRecord["suites"];
      const secondGate = await scenario({ beforeMain: (call, w) => { if (call === 3) onFirstMerge = ownNow(w)?.suites; if (call === 2 || call === 3) twoMains.push(wfChange(w, call)); }, commitlint: (m) => (twoMains[1] !== undefined && m.includes(`main ${twoMains[1].slice(0, 9)}`) ? { ok: false, problems: ["refused"] } : { ok: true, problems: [] }) });
      const gM1 = secondGate.record.round?.step7?.[0]?.merged ?? "";
      const gM2 = secondGate.record.round?.step7?.[1]?.merged ?? "";
      ok(secondGate.result.outcome === "work-failure" && gM1 !== "" && gM2 !== "" && secondGate.record.head === gM1 && branchAt(secondGate.w) === gM1 && secondGate.record.gate?.pass === false && note(secondGate.record, `step 7's merge ${gM2.slice(0, 12)} of main ${twoMains[1]?.slice(0, 12)} failed the gate: commit messages pass commitlint; the round ends short, ${refOf(BRANCH)} back at ${gM1.slice(0, 12)}`) && fate(secondGate.record) === "round ended short" && counted(secondGate.w) === 1, `the second step 7 merge failing its gate: a work failure, the branch and the record's head back at the first merge, the commit before it (${secondGate.result.outcome}, ${secondGate.record.notes.at(-1)?.slice(0, 160)})`);

      // Main force-pushed off the main step 7 merged, still holding the round's (review pass 1, the maintainer's call
      // "Start again from the gated head"): a newer main like any other, merged into the gated head where its workflows
      // differ from the gated head's; the head pushed holds no main GitHub's doesn't (reviewer B's probe A).
      const forceMain = (w: World, onto: string, files: Record<string, string> | null): string => {
        const work = join(fixture, `w${seq++}-forced`);
        sh(["clone", "-q", w.gh, work]);
        sh(["-C", work, "switch", "-q", "--detach", onto]);
        if (files) {
          write(work, files);
          sh(["-C", work, "add", "-A"]);
          sh(["-C", work, "commit", "-q", "-m", "main rewritten"]);
        }
        sh(["-C", work, "push", "-q", "-f", "origin", "HEAD:refs/heads/main"]);
        const at = sh(["-C", work, "rev-parse", "HEAD"]);
        rmSync(work, { recursive: true, force: true });
        return at;
      };
      const wa = world();
      let fN1 = "";
      let fN2 = "";
      const offN1 = await scenario({ w: wa, beforeMain: (call, w) => { if (call === 2) fN1 = wfChange(w, 1); if (call === 3) fN2 = forceMain(w, w.main1, { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}# changed 1\n`, "other.txt": "main as rewritten\n" }); } });
      const ofp = offN1.result.round?.pushable;
      const offGated = offN1.reviewAt[0]?.worker ?? "";
      ok(offN1.result.outcome === null && ofp !== null && ofp !== undefined && JSON.stringify(parentsOf(wa, ofp.head)) === JSON.stringify([offGated, fN2]) && ofp.ciBase === fN2 && ofp.step7Merge?.main === fN2 && !descends(wa, fN1, ofp.head) && offN1.record.round?.step7?.length === 2 && note(offN1.record, `which doesn't hold ${fN1.slice(0, 12)}, the main step 7 merged, so step 7 starts again from the gated head`) && offN1.log.filter((x) => x.startsWith("suites")).join() === `suites at ${fN1},suites at ${fN2}` && offN1.log.at(-1) === "fetchMain4", `main force-pushed off step 7's merged main, its workflows that main's: step 7 starts again from the gated head and merges the new main into it, the head pushed holding no main GitHub's lost (${offN1.result.outcome}, ${offN1.log.join()})`);
      // The next round over that push: its base and its gate read it as the runner's history (reviewer B's A-next).
      if (ofp) {
        sh(["-C", wa.bare, "push", "-q", wa.gh, `${ofp.head}:refs/heads/${BRANCH}`]);
        updateRecord(wa.pubDir, (r) => {
          const x = r.rounds?.at(-1);
          if (x) Object.assign(x, { pushedHead: ofp.head, pushed: "yes", endedAt: "2026-12-22T12:00:00.000Z", ended: "pushed" });
        });
      }
      const offNext = await scenario({ w: wa, startHead: ofp?.head, worker: commits({ "f.txt": "the thing changed again\n" }) });
      ok(ofp !== null && ofp !== undefined && offNext.result.outcome === null && offNext.record.round?.n === 2 && offNext.record.round.main === fN2 && offNext.record.round.merged === null && offNext.record.base === ofp.head && offNext.record.gate?.pass === true, `the next round over that push: its base the pushed merge (the new main already in it), its gate passes (${offNext.result.outcome}, ${offNext.record.notes.at(-1)?.slice(0, 140)})`);
      // The same with the new main's workflows other than the first's: merged into the gated head alike (probe A2).
      let gN2 = "";
      const offOther = await scenario({ beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); if (call === 3) gN2 = forceMain(w, w.main1, { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}# changed 9\n` }); } });
      const oop = offOther.result.round?.pushable;
      ok(offOther.result.outcome === null && oop !== null && oop !== undefined && JSON.stringify(parentsOf(offOther.w, oop.head)) === JSON.stringify([offOther.reviewAt[0]?.worker, gN2]) && oop.ciBase === gN2 && descends(offOther.w, offOther.w.startHead, oop.head), `main force-pushed off step 7's merged main with other workflows: merged into the gated head alike (${offOther.result.outcome})`);

      // Main reset back to the round's own main after step 7's merge: the gated head pushed itself, its suites run on it,
      // the bare branch and the record's head and gate back at it (reviewer B's probe C), counting no merge.
      const reset = await scenario({ beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); if (call === 3) forceMain(w, w.main1, null); } });
      const rp = reset.result.round?.pushable;
      const resetGated = reset.reviewAt[0]?.worker ?? "";
      const resetM1 = reset.record.round?.step7?.[0]?.merged ?? "";
      ok(reset.result.outcome === null && rp !== null && rp !== undefined && resetGated !== "" && rp.head === resetGated && rp.step7Merge === null && rp.ciBase === reset.w.main1 && branchAt(reset.w) === resetGated && reset.record.head === resetGated && reset.record.gate?.pass === true && JSON.stringify(reset.record.gate.failed) === "[]" && resetM1 !== "" && note(reset.record, `step 7 starts again from the gated head ${resetGated}, its merge ${resetM1} no longer to push`) && reset.log.filter((x) => x.startsWith("suites")).at(-1) === `suites at ${reset.w.main1}` && reset.suitesOn.at(-1) === resetGated && reset.log.at(-1) === "fetchMain4" && rp.diffStat === git(["-C", reset.w.bare, "diff", "--stat=200", "--no-renames", "--no-ext-diff", "--no-textconv", reset.record.round?.merged ?? "", resetGated]).stdout, `main reset back to the round's main after step 7's merge: the gated head pushable itself, no step 7 merge, its ciBase the round's main, the branch and the record back at it, the suites run on it last (${reset.result.outcome}, ${reset.log.join()})`);
      // Going back counts no merge: one merge before it and STEP7_MERGES - 1 after it before the bound ends the round.
      const backThenRestless = await scenario({ beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); if (call === 3) forceMain(w, w.main1, null); if (call >= 4 && call <= STEP7_MERGES + 3) wfChange(w, call); } });
      ok(backThenRestless.result.outcome === "env-failure" && backThenRestless.entry?.step7End === true && note(backThenRestless.record, "main kept changing its workflows") && backThenRestless.record.round?.step7?.length === STEP7_MERGES && backThenRestless.log.filter((x) => x.startsWith("fetchMain")).length === STEP7_MERGES + 3, `going back to the gated head counts no merge: ${STEP7_MERGES} merges in all, one before it, before the bound ends the round (${backThenRestless.log.filter((x) => x.startsWith("fetchMain")).length} reads of main, ${backThenRestless.record.round?.step7?.length} merges)`);
      // A commit and main the suites ran on are not run again: back at the gated head, its suites are the ones it had.
      const reused = await scenario({ beforeMain: (call, w) => { if (call === 3) wfChange(w, 1); if (call === 4) forceMain(w, w.main1, null); } });
      const ru = reused.result.round?.pushable;
      ok(reused.result.outcome === null && ru !== null && ru !== undefined && ru.head === reused.reviewAt[0]?.worker && reused.log.filter((x) => x.startsWith("suites")).length === 2 && reused.suitesOn.filter((h) => h === ru.head).length === 1 && reused.log.at(-1) === "fetchMain5", `the gated head's suites, run before a merge it went back from, are not run again (${reused.log.join()})`);
      // The move back refused (the branch moved meanwhile): an environment end, counted.
      const isMerge = (w: World, c: string): boolean => parentsOf(w, c).length === 2;
      const wb = world();
      const backRefused = await scenario({
        w: wb,
        beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); if (call === 3) forceMain(w, w.main1, null); },
        gitWrap: (g) => (args, opts) => (args.includes("update-ref") && args.length >= 6 && /^[0-9a-f]{40}$/.test(args.at(-1) ?? "") && isMerge(wb, args.at(-1) ?? "") && !isMerge(wb, args.at(-2) ?? "") ? { code: 1, stdout: "", stderr: "fatal: cannot lock ref: is at another commit", overflow: false, stdoutBytes: 0, boundBytes: opts?.maxBytes } : g(args, opts)),
      });
      ok(backRefused.result.outcome === "env-failure" && note(backRefused.record, "couldn't be moved back from step 7's merge") && backRefused.entry?.step7End === undefined && counted(backRefused.w) === 1 && backRefused.result.round?.pushable === null, `the bare branch's move back to the gated head refused: an environment end, counted (${backRefused.record.notes.at(-1)?.slice(0, 140)})`);

      // Review pass 2. The suites recorded are the head's: a move of the head at step 7 clears them in the same write, so a
      // round stopped during the next run shows no suites for its new head (reviewer B's probe STALE).
      const ws = world();
      let atSecond: RunRecord | undefined;
      const stale = await scenario({ w: ws, beforeMain: (call, w) => { if (call === 2 || call === 3) wfChange(w, call); }, onSuites: (n) => { if (n === 2) atSecond = ownNow(ws); } });
      const staleM2 = stale.record.round?.step7?.[1]?.merged ?? "";
      ok(stale.result.outcome === null && staleM2 !== "" && stale.suitesOn[1] === staleM2 && atSecond?.head === staleM2 && atSecond.suites === undefined && stale.record.suites?.kind === "ran", `as the second suites run starts, on step 7's second merge, the record names that merge as its head and holds no suites, the first merge's cleared; the run's own recorded after (${atSecond?.head?.slice(0, 12)}, ${JSON.stringify(atSecond?.suites)?.slice(0, 60)})`);
      let atBack: RunRecord | undefined;
      const wsb = world();
      const staleBack = await scenario({ w: wsb, beforeMain: (call, w) => { if (call === 2) wfChange(w, 1); if (call === 3) forceMain(w, w.main1, null); }, onSuites: (n) => { if (n === 2) atBack = ownNow(wsb); } });
      ok(staleBack.result.outcome === null && atBack?.head === staleBack.reviewAt[0]?.worker && atBack.suites === undefined, `back at the gated head, its suites starting: the record names it and holds no suites, the merge's cleared (${atBack?.head?.slice(0, 12)}, ${JSON.stringify(atBack?.suites)?.slice(0, 60)})`);
      // The second gate failing: the head back at the commit before the merge, with the suites recorded on that commit
      // before the merge cleared them, which ran on it; none where none ran (review pass 3, reviewer A).
      ok(refused.suitesOn.length === 0 && refused.record.suites === undefined, `a first merge's failed gate, made before any suites: the record back at the gated head holds no suites, as none ran (${JSON.stringify(refused.record.suites)?.slice(0, 60)})`);
      ok(onFirstMerge?.kind === "ran" && onFirstMerge.results.length > 0 && JSON.stringify(secondGate.suitesOn) === JSON.stringify([gM1]) && JSON.stringify(secondGate.record.suites) === JSON.stringify(onFirstMerge), `a second merge's failed gate: the record back at the first merge holds the suites run on it, the only ones run, put back after the merge cleared them (${JSON.stringify(secondGate.record.suites)?.slice(0, 60)})`);

      // Back to the gated head with teeth (review pass 2, reviewer B): the newer main also changes the CI-check set (a
      // check of its own importing README.md, which the worker edits), so the merge's gate names a CI-check file the
      // first gate doesn't, and has two checks of its own more. Back at the gated head, the record's gate and the count
      // the run says it passed are the first gate's.
      const teethWorker = commits({ "f.txt": "the thing changed\n", "README.md": "base\nthe worker's line\n" });
      const plainTeeth = await scenario({ worker: teethWorker });
      const firstCount = /the gate passed \((\d+) checks\)/.exec(plainTeeth.record.notes.at(-1) ?? "")?.[1] ?? "";
      let mergeGate: unknown = null;
      const wt = world();
      const teeth = await scenario({
        w: wt,
        worker: teethWorker,
        beforeMain: (call, w) => { if (call === 2) moveMain(w, { [WORKFLOW]: `${INSTALL_SEED[WORKFLOW]}# changed 1\n`, "scripts/check-readme.ts": 'import "../README.md";\n' }); if (call === 3) forceMain(w, w.main1, null); },
        onSuites: (n) => { if (n === 1) mergeGate = ownNow(wt)?.gate; },
      });
      const tp = teeth.result.round?.pushable;
      ok(firstCount !== "" && JSON.stringify(plainTeeth.record.gate) === JSON.stringify({ pass: true, failed: [], ciCheckFiles: [] }) && JSON.stringify(mergeGate) === JSON.stringify({ pass: true, failed: [], ciCheckFiles: ["README.md"] }) && note(teeth.record, `step 7 merged main`) && note(teeth.record, `(${Number(firstCount) + 2} checks)`), `the merge's gate differs from the first gate: it names README.md as a CI-check file, and passed ${Number(firstCount) + 2} checks to the first gate's ${firstCount} (${JSON.stringify(mergeGate)})`);
      ok(teeth.result.outcome === null && tp !== null && tp !== undefined && tp.head === teeth.reviewAt[0]?.worker && tp.step7Merge === null && JSON.stringify(teeth.record.gate) === JSON.stringify(plainTeeth.record.gate) && teeth.record.notes.at(-1) === `the gate passed (${firstCount} checks) on ${tp.head}; the branch is in the bare repository.`, `back at the gated head: the record's gate is the first gate's, its CI-check files none, and the run says it passed the first gate's ${firstCount} checks (${JSON.stringify(teeth.record.gate)}, ${teeth.record.notes.at(-1)?.slice(0, 40)})`);
      // The same main merged, gone back from, then merged again: a new merge, its suites run again, as the memo reads a
      // commit and its main together, never the main alone (reviewer B's probe REMERGE). The merge is made a second on,
      // so its commit is another, not the first's again.
      let rN1 = "";
      const remerge = await scenario({ beforeMain: (call, w) => { if (call === 2) rN1 = wfChange(w, 1); if (call === 3) forceMain(w, w.main1, null); if (call === 4) { Bun.sleepSync(1100); forceMain(w, rN1, null); } } });
      const rs = remerge.record.round?.step7 ?? [];
      const rmp = remerge.result.round?.pushable;
      ok(remerge.result.outcome === null && rmp !== null && rmp !== undefined && rs.length === 2 && rs.every((x) => x.main === rN1) && rs[0]?.merged !== rs[1]?.merged && rmp.head === rs[1]?.merged && remerge.log.filter((x) => x.startsWith("suites")).length === 3 && JSON.stringify(remerge.suitesOn) === JSON.stringify([rs[0]?.merged, remerge.reviewAt[0]?.worker, rs[1]?.merged]), `main merged, reset, then that main again: a second merge, another commit, the suites run on each merge and the gated head, three runs (${remerge.log.join()})`);
      // Probe F as a row (the maintainer's call, 2026-12-28, review pass 2, "Merge again"): main moves to N2, which holds
      // N1 but puts the workflows back to the gated head's: step 7 merges N2 into the gated head again, not pushing the
      // gated head, so the branch pushed holds the newest main.
      let fN1b = "";
      let fN2b = "";
      const pf = await scenario({ beforeMain: (call, w) => { if (call === 2) fN1b = wfChange(w, 1); if (call === 3) fN2b = moveMain(w, { [WORKFLOW]: INSTALL_SEED[WORKFLOW], "revert.txt": "the workflow put back\n" }); } });
      const pfp = pf.result.round?.pushable;
      const pfH = pf.reviewAt[0]?.worker ?? "";
      ok(pf.result.outcome === null && pfp !== null && pfp !== undefined && pfH !== "" && descends(pf.w, fN1b, fN2b) && wfOf(pf.w, fN2b) === wfOf(pf.w, pfH) && JSON.stringify(parentsOf(pf.w, pfp.head)) === JSON.stringify([pfH, fN2b]) && pfp.step7Merge?.main === fN2b && pfp.ciBase === fN2b && JSON.stringify(pf.record.round?.step7?.map((x) => x.main)) === JSON.stringify([fN1b, fN2b]) && pf.log.filter((x) => x.startsWith("suites")).join() === `suites at ${fN1b},suites at ${fN2b}`, `main moving to N2, holding N1, its workflows back to the gated head's: a second merge, of N2 into the gated head, pushable on it (the maintainer's call "Merge again"; ${pf.log.join()})`);
      // The most reads of main a round makes, STEP7_READS: one before any suites, then three merges each gone back from,
      // then the last, which leaves the gated head as it is; the round pushable (review pass 2: a read past them ends it).
      const most = await scenario({ beforeMain: (call, w) => { if (call >= 3 && call <= 8) { if (call % 2 === 1) wfChange(w, call); else forceMain(w, w.main1, null); } } });
      ok(STEP7_READS === 2 * STEP7_MERGES + 2 && most.result.outcome === null && most.result.round?.pushable?.head === most.reviewAt[0]?.worker && most.record.round?.step7?.length === STEP7_MERGES && most.log.filter((x) => x.startsWith("fetchMain")).length === STEP7_READS + 1 && most.log.filter((x) => x.startsWith("suites")).length === STEP7_MERGES + 1, `${STEP7_READS} reads of main at step 7, ${STEP7_MERGES} merges each gone back from: the round pushable on the gated head, the suites run ${STEP7_MERGES + 1} times (${most.result.outcome}, ${most.log.filter((x) => x.startsWith("fetchMain")).length} reads in all, the base's among them)`);

      // Round 2 over a pushed step 7 merge: its base and its gate read the merge as the runner's history.
      const w = world();
      let m1 = "";
      const first = await scenario({ w, beforeMain: (call, x) => { if (call === 2) m1 = wfChange(x, 1); } });
      const pushedHead = first.result.round?.pushable?.head ?? "";
      sh(["-C", w.bare, "push", "-q", w.gh, `${pushedHead}:refs/heads/${BRANCH}`]);
      updateRecord(w.pubDir, (r) => {
        const x = r.rounds?.at(-1);
        if (x) Object.assign(x, { pushedHead, pushed: "yes", endedAt: "2026-12-22T12:00:00.000Z", ended: "pushed" });
      });
      const second = await scenario({ w, startHead: pushedHead, worker: commits({ "f.txt": "the thing changed again\n" }) });
      ok(pushedHead !== "" && second.result.outcome === null && second.result.round?.pushable !== null && second.record.round?.n === 2 && second.record.round.main === m1 && second.record.round.merged === null && second.record.base === pushedHead && second.record.gate?.pass === true, `round 2 over round 1's pushed step 7 merge: its base the pushed merge (main already in it), its gate passes (${second.result.outcome}, ${second.record.notes.at(-1)?.slice(0, 120)})`);
      const m2 = moveMain(w, { "n2.txt": "main moves on\n" });
      updateRecord(w.pubDir, (r) => {
        const x = r.rounds?.at(-1);
        if (x) Object.assign(x, { pushedHead: second.result.round?.pushable?.head, pushed: "yes", endedAt: "2026-12-22T13:00:00.000Z", ended: "pushed" });
      });
      sh(["-C", w.bare, "push", "-q", w.gh, `${second.result.round?.pushable?.head}:refs/heads/${BRANCH}`]);
      const third = await scenario({ w, startHead: second.result.round?.pushable?.head, worker: commits({ "f.txt": "the thing changed a third time\n" }) });
      ok(third.result.outcome === null && third.record.round?.main === m2 && typeof third.record.round.merged === "string" && third.record.gate?.pass === true, `round 3, main moved on since: main merged at its base over both rounds' history, its gate passes (${third.result.outcome}, ${third.record.notes.at(-1)?.slice(0, 120)})`);
    });

    await section("a main rewritten under an earlier round's merge ends the round before any session (review pass 3), as does any other history the test refuses or can't read (review passes 4 and 5)", async () => {
      const w = world({ mainSeed: null });
      const work = join(fixture, `w${seq++}-rewrite`);
      sh(["clone", "-q", w.gh, work]);
      sh(["-C", work, "switch", "-q", "--detach", w.main0]);
      write(work, { "o.txt": "a main later force-pushed away\n" });
      sh(["-C", work, "add", "-A"]);
      sh(["-C", work, "commit", "-q", "-m", "main, later rewritten"]);
      const oldMain = sh(["-C", work, "rev-parse", "HEAD"]);
      sh(["-C", work, "switch", "-q", BRANCH]);
      sh(["-C", work, "merge", "-q", "--no-ff", "--no-edit", oldMain]);
      sh(["-C", work, "push", "-q", "origin", BRANCH]);
      const head = sh(["-C", work, "rev-parse", "HEAD"]);
      sh(["-C", work, "switch", "-q", "--detach", w.main0]);
      write(work, { "n.txt": "main as rewritten\n" });
      sh(["-C", work, "add", "-A"]);
      sh(["-C", work, "commit", "-q", "-m", "main rewritten"]);
      sh(["-C", work, "push", "-q", "--force", "origin", "HEAD:refs/heads/main"]);
      rmSync(work, { recursive: true, force: true });
      updateRecord(w.pubDir, (r) => { r.head = head; });
      const s = await scenario({ w, startHead: head });
      ok(s.result.outcome === "work-failure" && s.sessions.length === 0 && note(s.record, "doesn't sit on main") && note(s.record, `brings in ${oldMain.slice(0, 11)}`) && s.entry?.sessionStarted === false, `the PR's head holds a merge of a main GitHub's main no longer holds: ended short before any session, naming that merge's main (${s.result.outcome}, ${s.record.notes.at(-1)?.slice(0, 160)})`);
      // The same test where the head already holds GitHub's main, so the round makes no merge (review pass 4: the
      // no-merge path): the head merged the old main, then the rewritten one.
      const w2 = world({ mainSeed: null });
      const work2 = join(fixture, `w${seq++}-rewrite2`);
      sh(["clone", "-q", w2.gh, work2]);
      sh(["-C", work2, "switch", "-q", "--detach", w2.main0]);
      write(work2, { "o.txt": "a main later force-pushed away\n" });
      sh(["-C", work2, "add", "-A"]);
      sh(["-C", work2, "commit", "-q", "-m", "main, later rewritten"]);
      const oldMain2 = sh(["-C", work2, "rev-parse", "HEAD"]);
      sh(["-C", work2, "switch", "-q", "--detach", w2.main0]);
      write(work2, { "n.txt": "main as rewritten\n" });
      sh(["-C", work2, "add", "-A"]);
      sh(["-C", work2, "commit", "-q", "-m", "main rewritten"]);
      const newMain2 = sh(["-C", work2, "rev-parse", "HEAD"]);
      sh(["-C", work2, "push", "-q", "--force", "origin", "HEAD:refs/heads/main"]);
      sh(["-C", work2, "switch", "-q", BRANCH]);
      sh(["-C", work2, "merge", "-q", "--no-ff", "--no-edit", oldMain2]);
      sh(["-C", work2, "merge", "-q", "--no-ff", "--no-edit", newMain2]);
      sh(["-C", work2, "push", "-q", "origin", BRANCH]);
      const head2 = sh(["-C", work2, "rev-parse", "HEAD"]);
      rmSync(work2, { recursive: true, force: true });
      updateRecord(w2.pubDir, (r) => { r.head = head2; });
      const s2 = await scenario({ w: w2, startHead: head2 });
      ok(s2.result.outcome === "work-failure" && s2.sessions.length === 0 && s2.record.round?.merged === null && s2.record.round.main === newMain2 && note(s2.record, "doesn't sit on main") && note(s2.record, `brings in ${oldMain2.slice(0, 11)}`), `the same with no merge to make (the head holds GitHub's main): ended short before any session (review pass 4; ${s2.result.outcome}, ${s2.sessions.join()}, ${s2.record.notes.at(-1)?.slice(0, 120)})`);
      // A read of git failing in that test is the environment's, not the work's (review pass 4): before any session.
      const listFails = await scenario({ gitWrap: (g) => (args, opts) => (args.includes("rev-list") && args.includes("--merges") ? { code: 128, stdout: "", stderr: "fatal: unable to read object (transient)", overflow: false, stdoutBytes: 0, boundBytes: opts?.maxBytes } : g(args, opts)) });
      ok(listFails.result.outcome === "env-failure" && listFails.sessions.length === 0 && listFails.entry?.sessionStarted === false && listFails.entry.outcome === "env-failure" && note(listFails.record, "couldn't be read: the merges in the branch's history above main") && fate(listFails.record) === "round environment end", `a git whose listing of the merges above main exits 128: an environment end before any session, the label kept (review pass 4; ${listFails.result.outcome}, ${listFails.record.notes.at(-1)?.slice(0, 140)})`);
      // The test's other sortings at the base (review pass 5), each with its own row: what reading again won't change
      // (three parents or more, more merges than COMMITS_CAP) ends short; a read cut, garbled or failing is an
      // environment end. The listing is the round's own, lied about where git can't be made to give it.
      const listing = (change: (r: ReturnType<typeof git>) => ReturnType<typeof git>) => (g: typeof git): typeof git => (args, opts) => {
        const r = g(args, opts);
        return args.includes("rev-list") && args.includes("--merges") ? change(r) : r;
      };
      const before = (x: Awaited<ReturnType<typeof scenario>>, outcome: string, says: string): boolean => x.result.outcome === outcome && x.sessions.length === 0 && x.entry?.sessionStarted === false && x.entry.outcome === outcome && note(x.record, says);
      const cut = await scenario({ gitWrap: listing((r) => ({ ...r, overflow: true, stdoutBytes: LISTING_CAP + 1 })) });
      ok(before(cut, "env-failure", `the listing ran past ${LISTING_CAP} bytes, so it was cut`), `a listing of the merges above main cut past its bytes: an environment end before any session (review pass 5; ${cut.result.outcome}, ${cut.record.notes.at(-1)?.slice(0, 140)})`);
      const garbled = await scenario({ gitWrap: listing((r) => ({ ...r, stdout: `not a commit line\n${r.stdout}` })) });
      ok(before(garbled, "env-failure", "a line the gate couldn't read (not a commit line)"), `a listing line the gate can't read: an environment end before any session (review pass 5; ${garbled.result.outcome}, ${garbled.record.notes.at(-1)?.slice(0, 140)})`);
      const many = await scenario({ gitWrap: listing((r) => ({ ...r, stdout: Array.from({ length: COMMITS_CAP + 1 }, (_, k) => `${k.toString(16).padStart(40, "c")} ${"a".repeat(40)} ${"b".repeat(40)}`).join("\n") + "\n" })) });
      ok(before(many, "work-failure", `more than ${COMMITS_CAP}, past what the gate reads`), `more than ${COMMITS_CAP} merges above main: ended short before any session (review pass 5; ${many.result.outcome}, ${many.record.notes.at(-1)?.slice(0, 140)})`);
      const wi = world();
      const ancestry = await scenario({ w: wi, gitWrap: (g) => (args, opts) => (args.includes("--is-ancestor") && args.at(-2) === wi.main1 && args.at(-1) === wi.main1 ? { code: 128, stdout: "", stderr: "fatal: unable to read object (transient)", overflow: false, stdoutBytes: 0, boundBytes: opts?.maxBytes } : g(args, opts)) });
      ok(before(ancestry, "env-failure", `whether main ${wi.main1.slice(0, 11)}`) && note(ancestry.record, "holds what the merge") && note(ancestry.record, "unable to read object (transient)"), `the ancestry read of the round's merge's main exiting 128 at the base: an environment end before any session (review pass 5; ${ancestry.result.outcome}, ${ancestry.record.notes.at(-1)?.slice(0, 140)})`);
      // A real octopus on the PR's branch: the round's merge of main above it reads clean, the octopus not.
      const w3 = world();
      const work3 = join(fixture, `w${seq++}-octopus`);
      sh(["clone", "-q", "--branch", BRANCH, w3.gh, work3]);
      for (const side of ["side-a", "side-b"]) {
        sh(["-C", work3, "switch", "-q", "-c", side, BRANCH]);
        write(work3, { [`${side}.txt`]: `${side}\n` });
        sh(["-C", work3, "add", "-A"]);
        sh(["-C", work3, "commit", "-q", "-m", side]);
      }
      sh(["-C", work3, "switch", "-q", BRANCH]);
      sh(["-C", work3, "merge", "-q", "--no-ff", "--no-edit", "side-a", "side-b"]);
      sh(["-C", work3, "push", "-q", "origin", BRANCH]);
      const head3 = sh(["-C", work3, "rev-parse", "HEAD"]);
      const parents3 = sh(["-C", work3, "rev-list", "--parents", "-n", "1", head3]).split(" ").length - 1;
      rmSync(work3, { recursive: true, force: true });
      updateRecord(w3.pubDir, (r) => { r.head = head3; });
      const octopus = await scenario({ w: w3, startHead: head3 });
      ok(parents3 === 3 && before(octopus, "work-failure", `the merge ${head3.slice(0, 11)}`) && note(octopus.record, "has 3 parents, where the runner's merges have two") && typeof octopus.record.round?.merged === "string", `a merge of three parents in the PR's history above main: ended short before any session, after the round's own merge (review pass 5; ${octopus.result.outcome}, ${octopus.record.notes.at(-1)?.slice(0, 140)})`);
    });

    await section("a first run is unchanged: no round, no entry, no round read", async () => {
      const s = await scenario({ noRound: true, claimId: "CLAIM-FIRST", worker: commits({ "f.txt": "the thing changed\n", "changes/smd-9.md": RECORD }) });
      ok(s.record.round === undefined && s.record.claimId === "CLAIM-FIRST" && s.result.round === undefined && s.log.filter((x) => !x.startsWith("suites")).length === 0 && s.pub.rounds === undefined && s.mainNowCalls() === 1, `a run with no round: its record names its claim, keeps no round, adds no entry, reads none of the round's seam, and reads main as a first run does (${s.result.outcome}, ${s.log.join()})`);
    });

  } catch (e) {
    // The sections catch their own throws: this is the fixtures' setup, which runs outside any.
    failed++;
    console.log(`  ✗ the fixtures' setup threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 400)})`);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/round-run-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
