/**
 * live-round-check.ts — the offline self-check of a rework round run by hand (live-round.ts, `live-run.ts --rework`;
 * SMD-5327 PR 2d): the round's assembly (`roundWiring`) and its run under the bare repository's lock (`liveRound`),
 * end to end over github.ts's own App client against a local "GitHub" (round-fixture.ts, shared with
 * round-push-check.ts), with the sessions, the installs, the suites, commitlint and step 8 stood in; each item of the
 * assembly's checklist (round-run.ts `RoundDeps`) refused or shown to matter; the window's end the round records
 * (agent-rework's add) and the next window starting there (SMD-5551); live-run.ts `heldAfterStepZero` with a round's
 * own published run and claim; a throw left to step 0, nothing more written; live-run.ts's own `main` with
 * `--execute --rework`, `--plan --rework` and `--help`, and its exits; the round's PR comment the runner writes
 * (`keepRoundComment`); and what a person does by hand (`roundTodo`). No key, no network. CI runs it.
 *
 *   bun scripts/agent-runner/live-round-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Gql } from "../../db/linear-api.ts";
import { claimsDir, tokenFile, writeToken } from "./claims.ts";
import type { Config, Fetch, Runner } from "./facts.ts";
import { START_FLAGS } from "./dry-run.ts";
import { DEFAULT_LIMITS } from "./gates.ts";
import { APP_KEY_FILE, appClient } from "./github.ts";
import { heldAfterStepZero, lockBareRepo, main, roundPlanLines, roundSessions, runRework, sessionPaths, type ExecCtx, type ExecEnv, type Io } from "./live-run.ts";
import { HIDE_PR_COMMENT, keepRoundComment, liveRound, roundClient, roundCommentFile, roundTakeOf, roundTodo, roundWiring, type LiveRoundResult, type RoundClient, type RoundEnv, type RoundTake } from "./live-round.ts";
import type { InstallRun } from "./packages.ts";
import type { RoundLabels } from "./precheck.ts";
import { listRuns, readRecord, recordFile, runDir, runsDir, startRecord, updateRecord } from "./record.ts";
import type { ProcessDeps } from "./reconcile.ts";
import { GRAPHQL_URL, mapFeedback, publishedRun, readReworkTake } from "./rework-reads.ts";
import { feedbackFor, type FeedbackItem, type PrFeedback, type PublishedRun, type ReworkRules } from "./rework.ts";
import { APP, BOT, BOT_LOGIN, BRAIN, BRANCH, CLAIM, GH_TOKEN, gqlAnswer, gqlComment, json, LABELS, LIMITS, LOGIN, outcome, PUBLISHED, READ_TOKEN, REWORK_AT, roundFixture, SINCE, TAKEN, TICKET, WINDOW_END, WORKED, type World } from "./round-fixture.ts";
import type { RoundPushEnd } from "./round-push.ts";
import { roundStart } from "./round-run.ts";
import type { RunDeps, RunInput, RunSession, SessionRequest } from "./run.ts";
import { suitePath } from "./suites.ts";

/** A round's run directory, as a to-do names it (roundTodo). */
const RDIR = "/runner/state/runs/2026-12-22T10-00-01-000Z";
/** What a round that began owes before another is run (live-round.ts `labelOffFirst`, review pass 4). */
const LABEL_OFF = "Take agent-rework off SMD-9 before running another round: left on, the next run takes a second round on the same feedback, counted too, which can use up limits.reworkRounds";
/** The runner's brain key file, as live-run.ts names it to roundWiring (a to-do names it). */
const KEY_AT = "/runner/dir/brain.key";
/** When the round read its PR: a day after agent-rework's add. */
const READ_AT = "2026-12-22T10:00:00.000Z";
/** The labels as the round was taken, the add's entry written again 90 s after the add (so a window's end taken from that write is told apart). */
const TAKEN_LABELS: RoundLabels = { ...LABELS, reworkWrittenAt: REWORK_AT + 90_000 };
const CFG = { repo: APP.repo, maintainerGithubLogin: LOGIN, githubAppSlug: "ob1-agent-runner", restUrl: BRAIN, maintainerLinearId: "maintainer", team: "SMD" } as unknown as Config;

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

  const fixture = mkdtempSync(join(tmpdir(), "obr-live-round-"));
  const PEM = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey.trim();
  try {
    const fx = roundFixture(fixture, PEM);
    const { git, sh, write, branchAt } = fx;

    /** The brain (ready, the claim renewed, no other claim), GitHub's GraphQL API (the PR open, the feedback the round took), then the App's token and branch reads. */
    const fetchOf = (w: World): Fetch => async (url, init = {}) => {
      if (url === `${BRAIN}/v1/brain`) return json({ tier: "stable" });
      if (url === `${BRAIN}/v1/claims/${CLAIM}/renew`) return json({ claim: { id: CLAIM, issue: TICKET.identifier, expiresAt: "2027-01-05T00:00:00.000Z" } });
      if (url.startsWith(`${BRAIN}/v1/claims?`)) return json({ claims: [], truncated: false });
      if (url === GRAPHQL_URL) return json(gqlAnswer());
      return fx.appFetch(w)(url, init);
    };
    const noGitReads: Runner = async () => ({ code: 1, stdout: "", stderr: "no git reads in the self-check" });
    /** The run's environment as live-run.ts `execEnv` makes it for a round, its App's git the local "GitHub"'s. */
    const envOf = (w: World, o: { home?: string | null; token?: string | null; setup?: boolean; gitRun?: boolean } = {}): RoundEnv => ({
      state: w.state,
      bareRepo: w.bare,
      loaded: {
        cfg: CFG, brainKey: "obk_runner_key", githubToken: o.token === undefined ? READ_TOKEN : o.token, githubTokenProblem: null,
        setup: o.setup === false ? null : { ok: true, setup: { app: APP, pem: PEM } },
        safeFetch: fetchOf(w), gql: (async () => ({ data: null, errors: [{ message: "no Linear in the self-check" }] })) as unknown as Gql, mask: (t) => t,
      },
      gitHome: o.home === undefined ? mkdtempSync(join(fixture, "githome-")) : o.home,
      gitRun: o.gitRun === false ? null : noGitReads,
      appGit: { spawn: fx.localGit, remote: w.gh },
      io: { runnerDir: w.runnerDir, git },
    });
    /** The published run as the rework rule reads it from a fresh world's record. */
    const pubRunOf = (w: World): PublishedRun => ({ run: PUBLISHED, pr: 12, branch: BRANCH, pushedHead: w.startHead, claimId: CLAIM, tokenKept: true, rounds: 0, lastReadAt: null, ciFailed: false, relabelOwed: false, prOpen: true });
    const takeOf = (w: World, more: Partial<RoundTake> = {}): RoundTake => ({ ...roundTakeOf({ run: pubRunOf(w), pr: 12, items: TAKEN, since: SINCE, labels: TAKEN_LABELS }, TICKET, READ_AT), ...more });
    /** What a lock taken here holds: each stand-in that tries the bare repository's lock says what it found. */
    const lockSeen = (bare: string): string => {
      const l = lockBareRepo(bare);
      if (l.ok) {
        l.release();
        return "free";
      }
      return l.held ? "held" : "unlockable";
    };
    /** The run's deps, stood in as round-push-check.ts's end-to-end row stands them in; the worker tries the lock. */
    const depsOf = (w: World, seen: string[], more: Partial<RunDeps> = {}): RunDeps => {
      const workerTmp = mkdtempSync(join(fixture, "wtmp-"));
      const bundlePath = join(workerTmp, "branch.bundle");
      const install: InstallRun = async () => ({ code: 0, timedOut: false, output: "1 package installed" });
      const runWorker: RunSession = async (req: SessionRequest) => {
        seen.push(`worker:${lockSeen(w.bare)}`);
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
      return {
        git, install,
        suites: async (req) => {
          mkdirSync(join(req.checkout, "server-portable"), { recursive: true });
          mkdirSync(req.installCheckout, { recursive: true });
          return { kind: "ran", results: req.suites.map((x) => ({ suite: suitePath(x), ok: true, ms: 1, note: null, tail: "PASS" })) };
        },
        runWorker, runReview, workerTmp,
        commitlint: () => ({ ok: true, problems: [] }),
        scanSecrets: () => [], hostPaths: [], hostUser: null, hostNames: [],
        now: () => new Date(),
        ...more,
      };
    };
    const firstOf = (w: World, deps: RunDeps): Omit<RunInput, "claimId" | "round"> => ({ state: w.state, ticket: TICKET, base: w.main0, bareRepo: w.bare, bot: BOT, sizeCapBytes: 1_000_000, limits: LIMITS, deps });
    /** The App's client over `w`, its push trying the lock first. */
    const clientOf = (env: RoundEnv, w: World, seen: string[]): RoundClient => {
      const real = roundClient(env);
      if (real === null) throw new Error("no App client for the world");
      return { ...real, pushRound: async (a) => { seen.push(`push:${lockSeen(w.bare)}`); return real.pushRound(a); } };
    };
    const files = (w: World): string => listRuns(w.state).runs.map((r) => readFileSync(recordFile(runDir(w.state, r)), "utf8")).join("\n");

    await section("end to end: roundWiring and liveRound under the bare repository's lock, over github.ts's own App client against a local GitHub", async () => {
      const w = fx.fresh();
      const env = envOf(w);
      const seen: string[] = [];
      const take = takeOf(w);
      const wired = roundWiring(env, take, { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, seen)), client: clientOf(env, w, seen), step8: async () => ({ ok: true }), sleep: async () => {} });
      ok(wired.ok, `the round is wired (${wired.ok ? "" : wired.problem})`);
      if (!wired.ok) return;
      const r = wired.wired.runInput;
      ok(r.claimId === null && r.bareRepo === w.bare && r.state === w.state && r.deps.mainNow === undefined && r.deps.round?.home === env.gitHome && wired.wired.push.round === r.round && wired.wired.push.bareRepo === w.bare && wired.wired.push.published.dir === runDir(w.state, PUBLISHED), "run() is handed no claim of its own, the run's bare repository, no mainNow, git's HOME the environment's, and the very round object roundPush is");
      const lock = lockBareRepo(w.bare);
      if (!lock.ok) throw new Error(lock.problem);
      const said: string[] = [];
      const result = await liveRound(wired.wired, lock, (l) => said.push(l));
      lock.release();
      ok(result.kind === "ran" && result.end?.kind === "pushed" && result.end.outcome === "published", `the round pushed (${result.kind === "ran" ? `${result.end?.kind}, ${result.end?.note.slice(0, 120) ?? result.ran.record.notes.at(-1)}` : result.message})`);
      if (result.kind !== "ran" || result.end === null) return;
      const head = result.ran.round?.pushable?.head ?? "";
      ok(head !== "" && branchAt(w.gh) === head && head !== w.startHead && git(["-C", w.gh, "merge-base", "--is-ancestor", w.startHead, head]).code === 0, "GitHub's branch is at the round's head, a fast-forward of the PR's head");
      const pub = readRecord(w.pubDir);
      const entry = pub.rounds?.at(-1);
      ok(entry?.pushed === "yes" && entry.pushedHead === head && entry.outcome === "published", "its entry: pushed `yes` at its head, published");
      ok(entry?.windowEnd === WINDOW_END && entry.windowEnd === new Date(REWORK_AT).toISOString(), `its entry's window ends at agent-rework's add, exactly (${entry?.windowEnd})`);
      ok(entry?.readAt === READ_AT, `its entry's read time is when the round read the PR, not the add (${entry?.readAt})`);
      const own = readRecord(result.ran.dir);
      ok(own.pr === null && own.claimId === null && own.round?.published === PUBLISHED && own.outcome === "published", "the round's own record carries no PR and no claim (the published run's holds both), and ended published");
      ok(seen.join() === "worker:held,push:held", `the stand-in worker and the App's push each found the bare repository's lock held (${seen.join()})`);
      const kept = git(["-C", w.bare, "rev-parse", "--verify", "--quiet", "refs/runner/github-main"]).stdout.trim();
      ok(kept === w.main0, "the client's own fetchMain kept GitHub's main as the runner's ref in the run's bare repository");
      ok(result.todo.some((t) => t.includes("take agent-rework off SMD-9")) && result.todo.some((t) => t.includes(`rework round 1 on draft PR #12`)) && said.some((l) => l.startsWith("by hand until SMD-5328:")), "it says what a person writes by hand until SMD-5328: the label and the claim's stamp");

      // The window gap (SMD-5551): feedback made after round 1's add and before it read the PR is round 2's.
      const next = publishedRun(pub, "file", true);
      ok(next.lastReadAt === WINDOW_END, `the next window starts at round 1's add, never at its read (${next.lastReadAt})`);
      const RULES: ReworkRules = { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back", maintainerId: "maintainer", maintainerLogin: LOGIN, botLogins: [BOT_LOGIN], rounds: 2, runnerHolder: null };
      const fbItem = (at: string, body: string): FeedbackItem => ({ kind: "comment", author: LOGIN, at, editedAt: null, body, html: `<p dir="auto">${body}</p>`, reviewState: null });
      const gap = fbItem("2026-12-22T09:00:00Z", "Also cover the empty case.");
      const pr = (items: FeedbackItem[]): PrFeedback => ({ number: 12, author: BOT_LOGIN, head: BRANCH, headSha: head, open: true, state: "OPEN", createdAt: SINCE, items, events: [], complete: true });
      const add2 = Date.parse("2026-12-23T12:00:00.000Z");
      const round2 = feedbackFor(pr([...TAKEN, gap]), RULES, Date.parse(next.lastReadAt ?? ""), add2);
      ok(round2.reasons.length === 0 && round2.items.length === 1 && round2.items[0]?.body === gap.body, `feedback made between round 1's add and its read is round 2's, and round 1's own isn't (${round2.items.map((i) => i.body).join(" | ")}${round2.reasons.join("; ")})`);
      // An item in round 1's add's own second: held at round 1, and held at round 2, never silently taken by either.
      const inSecond = fbItem("2026-12-21T12:00:00Z", "Made in the add's second.");
      const atRound1 = feedbackFor(pr([...TAKEN, inSecond]), RULES, Date.parse(SINCE), REWORK_AT);
      const atRound2 = feedbackFor(pr([...TAKEN, inSecond, gap]), RULES, Date.parse(next.lastReadAt ?? ""), add2);
      ok(atRound1.items.length === 0 && atRound1.reasons.some((x) => x.includes("same second as agent-rework's add")) && atRound2.items.length === 0 && atRound2.reasons.some((x) => x.includes("same second as the window's start")), "an item in round 1's add's own second holds the ticket at round 1's add and at round 2's start, taken by neither");
    });

    await section("the window's end is agent-rework's add as the round was taken (roundTakeOf; the maintainer's call 2 of 2026-12-30, PR 2d)", () => {
      const w = { startHead: "a".repeat(40) } as World;
      const t = takeOf(w);
      ok(t.windowEnd === new Date(TAKEN_LABELS.reworkAt).toISOString() && t.windowEnd !== t.since && t.windowEnd !== new Date(TAKEN_LABELS.reworkWrittenAt).toISOString() && t.windowEnd !== t.readAt && t.readAt === READ_AT, `the add's time, not the window's start, the add entry's latest write or the read (${t.windowEnd})`);
    });

    await section("each item of the assembly's checklist (round-run.ts `RoundDeps`), refused or shown to matter", async () => {
      const w = fx.fresh();
      const refusedFor = (env: RoundEnv, take: RoundTake, client: RoundClient | null, says: string): void => {
        const r = roundWiring(env, take, { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client });
        ok(!r.ok && r.problem.includes(says), `${says}: refused (${r.ok ? "wired" : r.problem.slice(0, 120)})`);
      };
      const env = envOf(w);
      const client = roundClient(env);
      refusedFor(envOf(w, { setup: false }), takeOf(w), client, "publish's wiring");
      refusedFor(envOf(w, { gitRun: false }), takeOf(w), client, "publish's wiring");
      refusedFor(env, takeOf(w), null, "publish's wiring");
      refusedFor(envOf(w, { token: null }), takeOf(w), client, "read token");
      const noMain = { ...client } as RoundClient;
      delete noMain.fetchMain;
      refusedFor(env, takeOf(w), noMain, "no fetchMain of its own");
      refusedFor(envOf(w, { home: null }), takeOf(w), client, "isn't an empty directory");
      const full = mkdtempSync(join(fixture, "githome-full-"));
      writeFileSync(join(full, ".gitconfig"), "[url \"https://elsewhere.example/\"]\n\tinsteadOf = https://github.com/\n");
      refusedFor(envOf(w, { home: full }), takeOf(w), client, "isn't an empty directory");
      const linked = join(fixture, "githome-link");
      symlinkSync(mkdtempSync(join(fixture, "githome-target-")), linked);
      refusedFor(envOf(w, { home: linked }), takeOf(w), client, "isn't an empty directory");
      refusedFor(env, takeOf(w, { windowEnd: SINCE }), client, "not at agent-rework's add");
      refusedFor(env, takeOf(w, { windowEnd: new Date(TAKEN_LABELS.reworkWrittenAt).toISOString() }), client, "not at agent-rework's add");
      refusedFor(env, takeOf(w, { windowEnd: READ_AT }), client, "not at agent-rework's add");
      refusedFor(env, takeOf(w, { readAt: "2026-12-21T11:59:59.999Z" }), client, "before agent-rework's add");
      const withMain = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [], { mainNow: async () => ({ ok: false, detail: "never read" }) })), client });
      ok(withMain.ok && withMain.wired.runInput.deps.mainNow === undefined && withMain.wired.runInput.deps.round !== undefined, "run deps handed a mainNow lose it: a round never reads main that way (run.ts `RunDeps.mainNow`)");
      ok(withMain.ok && withMain.wired.runInput.deps.round?.home === env.gitHome && withMain.wired.runInput.deps.round.home !== process.env.HOME, "round.ts's git runs with the environment's empty HOME, never the user's");
    });

    await section("a client over another bare repository, or with a fetchMain not its own, dies: no push", async () => {
      // The client's bare repository another path than the run's: the round never pushes.
      const w = fx.fresh();
      const env = envOf(w);
      const other = join(fixture, `${fx.nextId()}-other.git`);
      sh(["init", "-q", "--bare", other]);
      const elsewhere = appClient({ app: APP, pem: PEM, fetch: fetchOf(w), git: fx.localGit, bareRepo: other, home: mkdtempSync(join(fixture, "ghhome-")), remote: w.gh });
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: elsewhere, step8: async () => ({ ok: true }), sleep: async () => {} });
      const lock = lockBareRepo(w.bare);
      if (!wired.ok || !lock.ok) throw new Error("no wiring or no lock");
      const r = await liveRound(wired.wired, lock);
      lock.release();
      ok(r.kind === "ran" && r.end?.kind !== "pushed" && branchAt(w.gh) === w.startHead, `a client on another bare repository: the round ends unpushed, GitHub's branch where it was (${r.kind === "ran" ? (r.end?.kind ?? r.ran.outcome) : r.message})`);
      // GitHub's main moved: a fetchMain that says it kept main without fetching it leaves no main to merge.
      const v = fx.fresh();
      const main1 = fx.moveMain(v, { "moved.txt": "main moved\n" });
      const venv = envOf(v);
      const real = roundClient(venv);
      if (real === null) throw new Error("no client");
      const stub: RoundClient = { ...real, fetchMain: async () => ({ ok: true, sha: main1, kept: true }) };
      const sw = roundWiring(venv, takeOf(v), { brainKeyFile: KEY_AT, run: firstOf(v, depsOf(v, [])), client: stub, step8: async () => ({ ok: true }), sleep: async () => {} });
      const vlock = lockBareRepo(v.bare);
      if (!sw.ok || !vlock.ok) throw new Error("no wiring or no lock");
      const sr = await liveRound(sw.wired, vlock);
      vlock.release();
      const noRef = git(["-C", v.bare, "rev-parse", "--verify", "--quiet", "refs/runner/github-main"]).code !== 0;
      ok(sr.kind === "ran" && !existsSync(roundCommentFile(sr.ran.dir)), "no comment file for an environment end before the push");
      ok(sr.kind === "ran" && sr.end === null && sr.ran.outcome === "env-failure" && noRef && branchAt(v.gh) === v.startHead, `a stand-in fetchMain that keeps no ref: the round dies before any session, no refs/runner/github-main, nothing pushed (${sr.kind === "ran" ? `${sr.ran.outcome}: ${sr.ran.record.notes.at(-1)?.slice(0, 100)}` : sr.message})`);
      // The client's own, over the same moved main: the round merges it and pushes, the ref kept.
      const u = fx.fresh();
      const main2 = fx.moveMain(u, { "moved.txt": "main moved\n" });
      const uenv = envOf(u);
      const uw = roundWiring(uenv, takeOf(u), { brainKeyFile: KEY_AT, run: firstOf(u, depsOf(u, [])), client: roundClient(uenv), step8: async () => ({ ok: true }), sleep: async () => {} });
      const ulock = lockBareRepo(u.bare);
      if (!uw.ok || !ulock.ok) throw new Error("no wiring or no lock");
      const ur = await liveRound(uw.wired, ulock);
      ulock.release();
      const ref = git(["-C", u.bare, "rev-parse", "--verify", "--quiet", "refs/runner/github-main"]).stdout.trim();
      ok(ur.kind === "ran" && ur.end?.kind === "pushed" && ref === main2 && git(["-C", u.gh, "merge-base", "--is-ancestor", main2, branchAt(u.gh) ?? ""]).code === 0, `the client's own fetchMain over the same moved main: the round merges it, pushes, and the ref holds it (${ur.kind === "ran" ? (ur.end?.kind ?? ur.ran.outcome) : ur.message})`);
    });

    await section("the bare repository's lock: asked before run() and again before the push", async () => {
      const w = fx.fresh();
      const env = envOf(w);
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env), step8: async () => ({ ok: true }), sleep: async () => {} });
      if (!wired.ok) throw new Error(wired.problem);
      const lock = lockBareRepo(w.bare);
      if (!lock.ok) throw new Error(lock.problem);
      lock.release();
      ok(!lock.held(), "a lock released answers held() false");
      const before = files(w);
      const r = await liveRound(wired.wired, lock);
      ok(r.kind === "refused" && listRuns(w.state).runs.join() === PUBLISHED && files(w) === before, `a released lock: refused, nothing written (${r.kind === "refused" ? r.message.slice(0, 80) : "it ran"})`);
      const v = fx.fresh();
      const venv = envOf(v);
      const vw = roundWiring(venv, takeOf(v), { brainKeyFile: KEY_AT, run: firstOf(v, depsOf(v, [])), client: roundClient(venv), step8: async () => ({ ok: true }), sleep: async () => {} });
      if (!vw.ok) throw new Error(vw.problem);
      let asks = 0;
      const vr = await liveRound(vw.wired, { held: () => asks++ === 0 });
      const ventry = readRecord(v.pubDir).rounds?.at(-1);
      const vown = listRuns(v.state).runs.filter((x) => x !== PUBLISHED).map((x) => readRecord(runDir(v.state, x)));
      ok(vr.kind === "refused" && vr.message.includes("released after run()") && asks === 2 && ventry !== undefined && ventry.endedAt === undefined && ventry.pushedHead === null && vown.length === 1 && vown[0]?.outcome === null && vown[0]?.step === "gate" && branchAt(v.gh) === v.startHead, "released between run() and the push: refused, the round left at its gate with its entry open and nothing pushed, for step 0 to settle");
    });

    await section("a throw in the round propagates, nothing more written: step 0 settles it (the maintainer's call 3 of 2026-12-30, PR 2d)", async () => {
      const w = fx.fresh();
      const env = envOf(w);
      let locked = "";
      // Step 8 stands in, making the round's own record unwritable before roundPush's next write (a full disk, say).
      const step8 = async () => {
        const mine = listRuns(w.state).runs.find((x) => x !== PUBLISHED) ?? "";
        locked = runDir(w.state, mine);
        chmodSync(locked, 0o500);
        return { ok: true as const };
      };
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env), step8, sleep: async () => {} });
      const lock = lockBareRepo(w.bare);
      if (!wired.ok || !lock.ok) throw new Error("no wiring or no lock");
      let threw = "";
      try {
        await liveRound(wired.wired, lock);
      } catch (e) {
        threw = String((e as Error)?.message ?? e);
      } finally {
        lock.release();
        if (locked) chmodSync(locked, 0o700);
      }
      const entry = readRecord(w.pubDir).rounds?.at(-1);
      const own = readRecord(locked);
      ok(threw !== "" && entry !== undefined && entry.endedAt === undefined && entry.pushedHead === null && entry.outcome === undefined && own.outcome === null && own.step === "gate" && branchAt(w.gh) === w.startHead, `the throw reaches the caller; no end written to the entry or the round's record, nothing pushed (${threw.slice(0, 100)})`);
    });

    await section("heldAfterStepZero with the round's own published run and claim (live-run.ts, SMD-5327 PR 2d)", async () => {
      const w = fx.fresh();
      const own = { run: PUBLISHED, claimId: CLAIM };
      const none = { reports: [], unreadable: [], ended: [] };
      const reported = (run: string, kind: string) => ({ reports: [{ run, ticket: "SMD-9", kind: kind as never, did: ["x"], owed: 0 }], unreadable: [], ended: [] });
      ok(heldAfterStepZero(w.state, w.runnerDir, "SMD-9", none) !== null, "with no own run, the published run's token holds the ticket, as for a first run");
      ok(heldAfterStepZero(w.state, w.runnerDir, "SMD-9", none, own) === null, "the round's own token and its published record keeping it hold nothing");
      ok(heldAfterStepZero(w.state, w.runnerDir, "SMD-9", reported(PUBLISHED, "published"), own) === null, "step 0's `published` report of the round's own run holds nothing");
      for (const kind of ["publishing", "released"]) ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", reported(PUBLISHED, kind), own) ?? "").includes("this tick"), `step 0's \`${kind}\` report of the round's own run still holds it`);
      ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", reported("2026-12-18T10-00-00-000Z", "published"), own) ?? "").includes("this tick"), "step 0's `published` report of another run of the ticket still holds it");
      ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", reported(PUBLISHED, "published")) ?? "") !== "", "with no own run, a `published` report holds it, as before");
      // Another token on the ticket, of another claim: held.
      const OTHER = "99999999-2222-3333-4444-555555555555";
      writeToken(claimsDir(w.runnerDir), { id: OTHER, token: "wc_other", ticket: "SMD-9", piece: null, lease_seconds: 86400 });
      ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", none, own) ?? "").includes(`claim ${OTHER}`), "another claim's token on the ticket still holds it");
      rmSync(join(claimsDir(w.runnerDir), `${OTHER}.json`), { force: true });
      // Another record of the ticket keeping its claim's token (filed under another ticket, so only the record holds).
      const THIRD = "88888888-2222-3333-4444-555555555555";
      startRecord(w.state, { run: "2026-12-18T10-00-00-000Z", ticket: "SMD-9", base: w.main0, branch: BRANCH });
      updateRecord(runDir(w.state, "2026-12-18T10-00-00-000Z"), (r) => { r.claimId = THIRD; });
      writeToken(claimsDir(w.runnerDir), { id: THIRD, token: "wc_third", ticket: "SMD-8", piece: null, lease_seconds: 86400 });
      ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", none, own) ?? "").includes("2026-12-18T10-00-00-000Z"), "another record of the ticket still keeping its claim's token holds it");
      rmSync(join(claimsDir(w.runnerDir), `${THIRD}.json`), { force: true });
      updateRecord(runDir(w.state, "2026-12-18T10-00-00-000Z"), (r) => { r.outcome = "work-failure"; r.claimId = null; });
      // runRework hands its own run and claim to the check, and asks the lock first: past both, a runner directory with
      // no Anthropic key is the next refusal.
      const env = { ...envOf(w), io: { runnerDir: w.runnerDir, git, out: () => {}, err: () => {} }, base: w.main0, scanSecrets: () => [] } as unknown as ExecEnv;
      const past = await runRework(env, takeOf(w), none, { held: () => true });
      ok(past.kind === "refused" && past.message.includes("no Anthropic key"), `runRework sets the round's own run and claim aside, then goes on to the session checks (${past.kind === "refused" ? past.message.slice(0, 100) : "it ran"})`);
      const unheld = await runRework(env, takeOf(w), none, { held: () => false });
      ok(unheld.kind === "refused" && unheld.message.includes("lock isn't held"), "runRework with the lock not held: refused before anything");
      // The round's own published record owing a release: held.
      updateRecord(w.pubDir, (r) => { r.owed = [{ kind: "release", reason: "x" } as never]; });
      ok((heldAfterStepZero(w.state, w.runnerDir, "SMD-9", none, own) ?? "").includes("owes release"), "the round's own published record owing a release still holds it");
      let sessions = 0;
      const owing = await runRework({ ...env, roundSessions: async () => { sessions++; return { ok: false, message: "no session in the self-check" }; } }, takeOf(w), none, { held: () => true });
      ok(owing.kind === "refused" && owing.code === 2 && owing.message.includes("owes release") && sessions === 0, `runRework refuses a ticket heldAfterStepZero holds, before any session's setup (review pass 1; ${owing.kind === "refused" ? owing.message.slice(0, 100) : "it ran"})`);
    });

    // ── Through live-run.ts's own --execute --rework (review pass 1, the maintainer's call 5 of "Decided by the
    // maintainer, 2026-12-30 (PR 2d)", "Add the row"): `main` from its arguments, the real config, keys and App key, the
    // real lock, step 0, the round's reads, `runRework`, `roundWiring`'s own step 8 and readers, the App's client over
    // the local "GitHub"; the brain, Linear and GitHub's APIs answered by stand-in reads, the sessions by `Io.round`.
    const REST = "http://127.0.0.1:1/api";
    const MAINT = "84f71912-b718-4b55-83a8-2df54580172c";
    const BRAIN_KEY = "ab".repeat(32);
    const LINEAR_KEY = `lin_api_${"k".repeat(40)}`;
    const DESC = "## Problem\nchange the thing\n## Verify\n- the thing changed";
    const NO_PROCS: ProcessDeps = { list: () => [], kill: () => { throw new Error("no signal in the self-check"); }, sleep: async () => {}, self: { pid: 1, pgid: 1 } };
    const PINNED = ["--claude", join(fixture, "claude"), "--sha256", "a".repeat(64), "--version", "2.1.319"];
    writeFileSync(join(fixture, "claude"), "#!/bin/sh\n", { mode: 0o700 });
    const added = (at: string, label: string) => ({ createdAt: at, updatedAt: at, actorId: MAINT, botActor: null, addedLabelIds: [label], updatedDescription: false, toTitle: null });
    /** SMD-9 as Linear's boards read it: In Progress, agent-ready added on 12-20, then agent-rework by the maintainer at REWORK_AT. */
    const issueNode = { identifier: TICKET.identifier, title: TICKET.title, description: DESC, priority: 3, createdAt: "2026-12-01T00:00:00.000Z", state: { name: "In Progress", type: "started" }, assignee: null, delegate: null, labelIds: ["L-ready", "L-rework"], inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] }, history: { pageInfo: { hasNextPage: false }, nodes: [added("2026-12-20T09:00:00.000Z", "L-ready"), added(WINDOW_END, "L-rework")] } };
    /** Linear's answer to a query: the initiative, the three labels, the ticket's text and state, and the boards' one ticket. */
    const linearData = (q: string): unknown => {
      if (q.includes("initiatives(")) return { initiatives: { nodes: [{ id: "i", name: "I" }] } };
      if (q.includes("issueLabels")) return { issueLabels: { pageInfo: { hasNextPage: false }, nodes: [{ id: "L-ready", name: "agent-ready", team: { key: "SMD" } }, { id: "L-back", name: "agent-handed-back", team: { key: "SMD" } }, { id: "L-rework", name: "agent-rework", team: { key: "SMD" } }] } };
      if (q.includes("issue(id:")) return { issue: { identifier: TICKET.identifier, title: TICKET.title, description: DESC, state: issueNode.state, labelIds: issueNode.labelIds, assignee: null, delegate: null, trashed: false, archivedAt: null } };
      return { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issueNode] } };
    };
    const linearGql = (async (q: string) => ({ data: linearData(q), errors: [] })) as unknown as Gql;
    const CLAIM_ROW = { id: CLAIM, issue: TICKET.identifier, piece: null, holder: "agent-runner", holderKind: "agent", label: `agent-runner@mac ${BRANCH}`, state: "live", expiresAt: "2027-01-06T00:00:00.000Z" };
    type Drive = { code: number; out: string; err: string; sent: string[]; seen: string[]; homes: string[]; appHomes: string[]; madeHomes: string[]; homesLeft: string[]; sessions: number; queries: string[]; tmps: string[] };
    type DriveOpts = { argv?: string[]; tier?: () => string; onWorker?: (w: World) => void; onFeedback?: (n: number, w: World) => void; ticketText?: "errors" | "fails" | "hidden"; claimLabel?: string; prsAll?: "throws"; sessions?: (w: World) => void; outDone?: (w: World) => Promise<void>; locked?: (l: { release: () => void; held: () => boolean }) => void; before?: (w: World) => void; lockHeld?: boolean; reworkLabels?: "more"; mainGone?: boolean };
    /** Every git HOME a drive saw, and those left once its main returned (review pass 3). */
    const drivenHomes: string[] = [];
    const leftHomes: string[] = [];
    /** A session stand-in that writes its stream where session.ts writes one (live-run.ts `sessionPaths`, `record/stream-<role>.jsonl` beside its root), its report the last result event's `result`. */
    const streamed = (role: "worker" | "review", session: RunSession): RunSession => async (req) => {
      const at = sessionPaths({} as ExecCtx, req.root, role).record;
      mkdirSync(at, { recursive: true });
      const got = await session(req);
      appendFileSync(join(at, `stream-${role}.jsonl`), `${JSON.stringify({ type: "result", result: got.report })}\n`);
      return got;
    };
    /** One run of live-run.ts's `main` on a fresh world, its bare repository where live-run keeps it. */
    const drive = async (o: DriveOpts = {}): Promise<Drive & { w: World }> => {
      const w = fx.fresh({ inState: true });
      const mc = join(fixture, `${fx.nextId()}-main`);
      sh(["clone", "-q", w.gh, mc]);
      // The main checkout with no origin/main, so ensureBareRepo's fetch of it fails (review pass 4).
      if (o.mainGone) sh(["-C", mc, "update-ref", "-d", "refs/remotes/origin/main"]);
      const r = w.runnerDir;
      writeFileSync(join(r, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: MAINT, mainCheckout: mc, restUrl: REST, repo: APP.repo, githubAppId: APP.appId, githubAppInstallationId: APP.installationId, githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "362792923", maintainerGithubLogin: LOGIN }), { mode: 0o600 });
      writeFileSync(join(r, "brain.key"), `${BRAIN_KEY}\n`, { mode: 0o600 });
      writeFileSync(join(r, "linear.key"), `${LINEAR_KEY}\n`, { mode: 0o600 });
      writeFileSync(join(r, "github.token"), `${READ_TOKEN}\n`, { mode: 0o600 });
      writeFileSync(join(r, APP_KEY_FILE), `${PEM}\n`, { mode: 0o600 });
      const d: Drive = { code: -1, out: "", err: "", sent: [], seen: [], homes: [], appHomes: [], madeHomes: [], homesLeft: [], sessions: 0, queries: [], tmps: [] };
      const outs: string[] = [];
      const errs: string[] = [];
      let graphql = 0;
      const stream = (t: string): ReadableStream<Uint8Array> => new Response(t).body as ReadableStream<Uint8Array>;
      const pr = () => ({ number: 12, state: "open", merged: false, merged_at: null, title: "[core] Fix the thing (SMD-9)", body: "", html_url: "https://github.com/MHarris-SgyMd/OB1/pull/12", head: { sha: w.startHead, ref: BRANCH, repo: { full_name: APP.repo } }, base: { ref: "main" }, user: { login: BOT_LOGIN }, created_at: SINCE });
      const repoApi = `https://api.github.com/repos/${APP.repo}/`;
      const io: Io = {
        argv: o.argv ?? ["--ticket", "SMD-9", "--execute", "--rework", ...PINNED], env: {}, runnerDir: r, execArgv: [...START_FLAGS], cwd: fixture, stateDir: w.state, processes: NO_PROCS,
        suitesPlan: () => "the self-check's stand-in: no podman asked",
        loadMachine: async () => ({ ok: false, problem: "the self-check loads no machine" }),
        git: (args, opts) => git(args, { ...opts, env: { GIT_CONFIG_GLOBAL: "/dev/null", ...opts?.env } }),
        fetch: async (url, init = {}) => {
          d.sent.push(`${init.method ?? "GET"} ${url.replace(/\?.*/, "")}`);
          const auth = new Headers(init.headers).get("authorization");
          if (url === `${REST}/v1/brain`) return json({ tier: o.tier ? o.tier() : "stable" });
          if (url === `${REST}/v1/claims/${CLAIM}/renew`) return json({ claim: CLAIM_ROW });
          if (url.startsWith(`${REST}/v1/claims/neighbours?`)) return json({ known: true, neighbours: [] });
          if (url.startsWith(`${REST}/v1/claims?`)) return json({ claims: [{ ...CLAIM_ROW, ...(o.claimLabel === undefined ? {} : { label: o.claimLabel }) }], truncated: false });
          if (url === "https://api.linear.app/graphql") {
            const q = String(JSON.parse(String(init.body)).query);
            d.queries.push(q);
            // The agent-rework label's own read (facts.ts `readReworkBoard`): Linear saying it has more than it answered.
            if (o.reworkLabels === "more" && q.includes("issueLabels(first: 50, filter: { name: { eq: $name } })")) return json({ data: { issueLabels: { pageInfo: { hasNextPage: true }, nodes: [{ id: "L-rework", name: "agent-rework", team: { key: "SMD" } }] } } });
            if (q.includes("issue(id:") && q.includes("title description }")) {
              if (o.ticketText === "errors") return json({ data: { issue: null }, errors: [{ message: "not authorized" }] });
              if (o.ticketText === "fails") return json({ message: `the key ${BRAIN_KEY} was refused` }, 500);
              if (o.ticketText === "hidden") return json({ data: { issue: { identifier: TICKET.identifier, title: `${TICKET.title}\u200b`, description: DESC } } });
            }
            return json({ data: linearData(q) });
          }
          // GitHub's API, read with the runner's read token alone: any other is refused, as GitHub refuses a bad one.
          if (url === GRAPHQL_URL || url.startsWith(`${repoApi}pulls`) || url.startsWith(`${repoApi}actions`)) {
            if (auth !== `Bearer ${READ_TOKEN}`) return json({ message: "Bad credentials" }, 401);
            if (url === GRAPHQL_URL) {
              graphql++;
              o.onFeedback?.(graphql, w);
              const a = gqlAnswer() as { data: { repository: { pullRequest: { headRefOid: string } } } };
              a.data.repository.pullRequest.headRefOid = w.startHead;
              return json(a);
            }
            const path = url.slice(repoApi.length);
            if (path.startsWith("pulls?state=open")) return json([pr()]);
            if (path.startsWith("pulls?state=all")) {
              if (o.prsAll === "throws") throw new Error(`the connection was reset reading ${path.slice(0, 40)} with ${BRAIN_KEY}`);
              return json([pr()]);
            }
            if (/^pulls\/12\/reviews\b/.test(path)) return json([]);
            if (/^pulls\/12\/commits\b/.test(path)) return json([{ sha: w.startHead, parents: [{ sha: w.main0 }] }]);
            if (path === "pulls/12") return json(pr());
            if (path.startsWith("actions/runs?")) return json({ total_count: 0, workflow_runs: [] });
            return json({ message: "the stand-in doesn't know this path" }, 404);
          }
          return fx.appFetch(w)(url, init);
        },
        spawnImpl: (cmd, opts) => {
          d.homes.push(opts.env.HOME ?? "");
          const a = cmd.join(" ");
          const out = a.includes("ls-remote") ? `${w.main0}\trefs/heads/main\n${o.prsAll === "throws" ? "" : `${branchAt(w.gh)}\trefs/heads/${BRANCH}\n`}` : a.includes("for-each-ref") ? `${w.main0} main\n` : a.includes("worktree list") ? `worktree ${mc}\nHEAD ${w.main0}\nbranch refs/heads/main\n` : null;
          return { stdout: stream(out ?? ""), stderr: stream(out === null ? "the stand-in runs no such git" : ""), exited: Promise.resolve(out === null ? 1 : 0), kill() {} };
        },
        round: {
          appGit: {
            spawn: async (argv, env) => {
              d.appHomes.push(env.HOME ?? "");
              if (argv.includes("push")) d.seen.push(`push:${lockSeen(w.bare)}`);
              return fx.localGit(argv, env);
            },
            remote: w.gh,
          },
          sessions: async () => {
            d.sessions++;
            o.sessions?.(w);
            const deps = depsOf(w, d.seen);
            const worker = deps.runWorker;
            // A temp directory made for the sessions, as `roundSessions` makes two, which `done` removes.
            const tmp = mkdtempSync(join(fixture, "sessions-tmp-"));
            d.tmps.push(tmp);
            return { ok: true, deps: { ...deps, runWorker: streamed("worker", async (req) => { d.sent.push("WORKER"); o.onWorker?.(w); return worker(req); }), runReview: streamed("review", deps.runReview) }, bot: BOT, runner: { commit: null, pinned: "2.1.319" }, said: null, done: () => rmSync(tmp, { recursive: true, force: true }) };
          },
          sleep: async () => {},
          // git's HOME as reworkIn makes it, so one no git ran with (the lock refused, the fetch failed) is seen too (review pass 4).
          home: (h) => d.madeHomes.push(h),
          ...(o.locked ? { locked: o.locked } : {}),
        },
        ...(o.outDone ? { outDone: () => (o.outDone as (w: World) => Promise<void>)(w) } : {}),
        out: (m) => outs.push(m),
        err: (m) => errs.push(m),
      };
      o.before?.(w);
      // The bare repository's lock held by another, as a runner process would hold it (review pass 3).
      const other = o.lockHeld ? lockBareRepo(w.bare) : null;
      if (other !== null && !other.ok) throw new Error(other.problem);
      // A rejection is caught here, so a row reads it: main must never reject, and its code -2 says it did.
      try {
        d.code = await main(io);
      } catch (e) {
        d.code = -2;
        errs.push(`main rejected: ${String((e as Error)?.message ?? e)}`);
      } finally {
        other?.release();
      }
      // Each git HOME main made (live-run.ts `reworkIn`'s, a first run's) is removed when it returns (review pass 3).
      const homes = [...new Set([...d.homes, ...d.appHomes, ...d.madeHomes])].filter((h) => h !== "");
      d.homesLeft = homes.filter((h) => existsSync(h));
      drivenHomes.push(...homes);
      leftHomes.push(...d.homesLeft);
      d.out = outs.join("\n");
      d.err = errs.join("\n");
      return { ...d, w };
    };

    await section("through live-run.ts's own --execute --rework: main, the real lock, step 0, the round's reads, runRework and roundWiring's own step 8 (review pass 1, call 5)", async () => {
      const d = await drive();
      const w = d.w;
      const head = branchAt(w.gh) ?? "";
      ok(d.code === 0 && head !== w.startHead && git(["-C", w.gh, "merge-base", "--is-ancestor", w.startHead, head]).code === 0, `exit 0, and GitHub's branch moved to the round's head, a fast-forward of the PR's (${d.code}; ${d.err.slice(0, 300)}${d.out.split("\n").filter((l) => l.startsWith("live-run: rework round 1")).join(" ").slice(0, 300)})`);
      const entry = readRecord(w.pubDir).rounds?.at(-1);
      ok(entry?.pushed === "yes" && entry.pushedHead === head && entry.outcome === "published" && entry.windowEnd === WINDOW_END && Date.parse(entry.readAt) > REWORK_AT, `its entry: pushed \`yes\` at that head, its window ending at agent-rework's add, read after it (${JSON.stringify(entry ?? null).slice(0, 200)})`);
      const lines = d.out.split("\n");
      const zeroAt = lines.findIndex((l) => l.startsWith("step 0: "));
      const roundAt = lines.findIndex((l) => l.startsWith("live-run: rework round on SMD-9"));
      ok(zeroAt >= 0 && roundAt > zeroAt && lines.some((l) => l.startsWith("step 0: ") && l.includes(PUBLISHED)), `step 0 ran first, over the published run, then the round (${lines.filter((l) => l.startsWith("step 0: ")).join(" | ").slice(0, 200)})`);
      ok(d.seen.join() === "worker:held,push:held", `the stand-in worker and the App's push each found the bare repository's lock held, the lock main took (${d.seen.join()})`);
      const worked = d.sent.indexOf("WORKER");
      const after = d.sent.slice(worked);
      ok(worked >= 0 && after.some((s) => s.endsWith("/pulls/12/reviews")) && after.some((s) => s.endsWith("/pulls/12")) && after.filter((s) => s === `POST ${GRAPHQL_URL}`).length === 1 && after.some((s) => s.startsWith(`POST ${REST}/v1/claims/${CLAIM}/renew`)), `after the worker, step 8's own reads (the PR, its reviews), the feedback read again with the read token, and the claim's renewal (${after.join(", ").slice(0, 300)})`);
      ok(d.homes.length > 0 && d.homes.every((h) => h === d.homes[0]) && d.appHomes.length > 0 && d.appHomes.every((h) => h === d.homes[0]) && d.homes[0] !== homedir(), `the App client's git runs with the very empty HOME main made for git's reads, never the user's (${[...new Set([...d.homes, ...d.appHomes])].join(", ")})`);
      ok(d.sessions === 1 && !d.queries.some((q) => /^\s*mutation\b/.test(q)) && !d.sent.some((s) => s.includes("/release")) && d.out.includes("by hand until SMD-5328:") && d.out.includes("take agent-rework off SMD-9"), "one session setup, no Linear write and no claim released: what a person writes by hand is printed instead");
      ok(![BRAIN_KEY, LINEAR_KEY, READ_TOKEN, GH_TOKEN].some((k) => d.out.includes(k) || d.err.includes(k)), "no key in anything it said");
      ok(d.tmps.length === 1 && !existsSync(d.tmps[0] ?? ""), "the sessions' temp directory is removed once the round ends (runRework's `done`, review pass 2)");
      // Where the to-do says to read what it needs, each path there once the round ran (review passes 3 and 4).
      const todoLine = lines.find((l) => l.startsWith("by hand until SMD-5328:")) ?? "";
      const ownRun = listRuns(w.state).runs.find((x) => x !== PUBLISHED) ?? "(none)";
      const at = (re: RegExp): string => re.exec(todoLine)?.[1] ?? "(not said)";
      const where = { dir: at(/run directory is (\S+) \(/), worker: at(/whole streams, (\S+) and /), review: at(/whole streams, \S+ and (\S+), are model text/), token: at(/token is in (\S+),/), key: at(/brain key, (\S+) \(/), comment: at(/post the text of (\S+) as a comment/) };
      ok(where.dir === runDir(w.state, ownRun) && Object.values(where).every((p) => existsSync(p)) && readFileSync(where.worker, "utf8").includes('"type":"result"') && readFileSync(where.review, "utf8").includes('"type":"result"') && where.token === join(claimsDir(w.runnerDir), `${CLAIM}.json`) && where.key === join(w.runnerDir, "brain.key"), `the to-do names the round's own run directory, the sessions' streams where they wrote them, the claim's token file and the runner's brain key file, each there (review passes 3 and 4; ${JSON.stringify(where).slice(0, 300)})`);
      ok(todoLine.includes("never scanned for secrets") && todoLine.includes("never paste from them") && !todoLine.includes('"result" of the last line') && todoLine.includes("CLAIM_NOT_YOURS"), "the streams are named as model text never scanned, to read and never paste, never as where the report or the answers are read from; the brain takes the claim's writes under the runner's key alone (review pass 4)");
      // The round's comment, written by the runner (review pass 4, call 7): owner-only, in the round's run directory, the
      // worker's report and the review's answer, and posted then hidden, so the next round never takes it as feedback.
      const text = existsSync(where.comment) ? readFileSync(where.comment, "utf8") : "";
      ok(where.comment === roundCommentFile(runDir(w.state, ownRun)) && existsSync(where.comment) && (statSync(where.comment).mode & 0o777) === 0o600 && text.includes(WORKED) && text.includes("R1 (addressed)") && text.includes(`pushed ${head}`), `the runner wrote the round's comment, 0600, in its run directory: the head pushed, the review's answer to R1 and the worker's report (${text.slice(0, 160)})`);
      ok(todoLine.includes(`post the text of ${where.comment} as a comment on PR #12`) && todoLine.includes("then hide that PR comment on GitHub") && todoLine.includes("mapFeedback"), "the to-do says to post that file's text on the PR, then hide the comment, naming why a hidden one is no round's feedback");
      // The comment walked through the next round's read (rework-reads.ts mapFeedback, rework.ts feedbackFor): posted under
      // the maintainer's login after round 1's add and hidden, it is no feedback; left showing, it is the next round's.
      const posted = (hidden: boolean) => mapFeedback(gqlAnswer({ comments: [gqlComment("Rename the helper."), gqlComment(text, { createdAt: "2026-12-22T11:00:00Z", isMinimized: hidden })] }));
      const NEXT_RULES: ReworkRules = { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back", maintainerId: MAINT, maintainerLogin: LOGIN, botLogins: [BOT_LOGIN], rounds: 2, runnerHolder: null };
      const nextOf = (hidden: boolean) => {
        const f = posted(hidden);
        return "unread" in f ? null : feedbackFor(f, NEXT_RULES, Date.parse(entry?.windowEnd ?? ""), Date.parse("2026-12-23T12:00:00.000Z"));
      };
      const hid = nextOf(true);
      const shown = nextOf(false);
      ok(hid !== null && hid.items.length === 0 && hid.reasons.some((x) => x.startsWith("no feedback from the maintainer")) && shown !== null && shown.items.length === 1 && shown.items[0]?.body === text, `the comment posted and hidden is no round's feedback; left showing, the next round takes it as the maintainer's (${hid?.reasons.join("; ").slice(0, 120)} | ${shown?.items.length})`);
      ok(d.out.includes("rework round 1 on SMD-9: pushed, outcome published, push yes, label to come off."), `the push's line says the label is to come off (W16; ${lines.filter((l) => l.startsWith("live-run: rework round 1")).join(" ").slice(0, 200)})`);
      ok(d.homes.length > 0 && d.homesLeft.length === 0, `the git HOME main made for the round is removed when it returns (reworkIn's \`made\`, review pass 3; left: ${d.homesLeft.join(", ")})`);
    });

    await section("the round's comment, written by the runner: masked, scanned, the worker's report run() kept (review pass 4, call 7)", async () => {
      const TOKEN = `wc_${"0123456789abcdef".repeat(4)}`;
      const DISCARDED = "A resume's words, its changes discarded.";
      /** A round whose worker reports `report`, its stream then given a later result event, as a resume not taken writes one. */
      const commented = async (report: string, scan: (t: string) => string[], stray = "") => {
        const w = fx.fresh();
        const env = envOf(w);
        const base = depsOf(w, [], { scanSecrets: scan });
        // The review answering R1, and with `stray` an answer past the last item, which the gate never reads.
        const review = base.runReview;
        if (stray !== "") base.runReview = async (req) => {
          const got = await review(req);
          const code = /answer code for this read is (R[0-9a-f]{10})\b/.exec(req.prompt)?.[1] ?? "(no code)";
          return { ...got, report: `${got.report}\n${code} R2: ${stray}` };
        };
        const worker = streamed("worker", async (req) => ({ ...(await base.runWorker(req)), report }));
        const runWorker: RunSession = async (req) => {
          const got = await worker(req);
          appendFileSync(join(sessionPaths({} as ExecCtx, req.root, "worker").record, "stream-worker.jsonl"), `${JSON.stringify({ type: "result", result: DISCARDED })}\n`);
          return got;
        };
        const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, { ...base, runWorker, runReview: streamed("review", base.runReview) }), client: roundClient(env), step8: async () => ({ ok: true }), sleep: async () => {} });
        const lock = lockBareRepo(w.bare);
        if (!wired.ok || !lock.ok) throw new Error("no wiring or no lock");
        const r = await liveRound(wired.wired, lock);
        lock.release();
        if (r.kind !== "ran") throw new Error(r.message);
        const file = roundCommentFile(r.ran.dir);
        return { r, file, text: existsSync(file) ? readFileSync(file, "utf8") : "", mode: existsSync(file) ? statSync(file).mode & 0o777 : -1 };
      };
      const plain = await commented(`${WORKED} The claim's ${TOKEN} was in my notes.`, () => []);
      ok(plain.r.end?.kind === "pushed" && plain.text.includes(WORKED) && plain.mode === 0o600, `a round that pushed: the comment's file written, owner-only (0600), with the worker's report (${plain.r.end?.kind}; mode ${plain.mode.toString(8)})`);
      ok(!plain.text.includes(TOKEN) && plain.text.includes("wc_…"), "the worker's report masked as the PR body's is: the claim token never written");
      ok(!plain.text.includes(DISCARDED) && plain.r.ran.round?.workerReport?.startsWith(WORKED), "the report is the one run() kept for the work pushed (RoundResult.workerReport), never the stream's last result event");
      ok(plain.r.todo[1]?.includes(`post the text of ${plain.file} as a comment on PR #12`) && plain.r.todo[1].includes("then hide that PR comment"), "and the to-do says to post that file's text, then hide it");
      // The review's answers are never gated (the gate scans the worker's report, its commits and their messages): a
      // secret in one is the comment's scan's to withhold.
      const secret = await commented(WORKED, (t) => (t.includes("PLANTED-SECRET") ? ["a planted secret"] : []), "the PLANTED-SECRET is in this answer");
      ok(secret.r.end?.kind === "pushed" && secret.text !== "" && !secret.text.includes("PLANTED-SECRET") && secret.text.includes("Withheld: the secret scanner flagged this text") && secret.text.includes(WORKED), `an answer the round's scanner flags: its section withheld in the file, none of its text written, the rest shown (${secret.r.end?.kind}: ${secret.text.slice(0, 200)})`);
      ok(secret.r.todo[1]?.includes(`the secret scanner withheld its section(s) "The review's answers to the feedback"`), `and the to-do says the scanner withheld it (${secret.r.todo[1]?.slice(0, 200)})`);
      // Too large for a comment (a long report and a long answer past the last item): the file holds the facts and says
      // the model sections were omitted, and the to-do says so, never a withheld section "in their place" (review pass 5).
      const big = await commented(`${WORKED} ${"r".repeat(40_000)}`, () => [], "s".repeat(40_000));
      ok(big.r.end?.kind === "pushed" && big.text.includes("### Model output omitted") && !big.text.includes("r".repeat(100)) && big.r.todo[1]?.includes("its model sections were too large for a comment") && !big.r.todo[1].includes("in their place"), `a comment over GitHub's cap: the file's model sections omitted, and the to-do says so (review pass 5; ${big.r.end?.kind}: ${big.r.todo[1]?.slice(0, 200)})`);
      // keepRoundComment on its own (the boyscout's mutants): a round that pushed, its worker's report `report`, the
      // comment kept in `dir` with the round's scanner `scan`.
      const keptIn = (dir: string, report: string, scan: (t: string) => string[] = () => []) => {
        const w = fx.fresh();
        const env = envOf(w);
        const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [], { scanSecrets: scan })), client: roundClient(env) });
        if (!wired.ok) throw new Error(wired.problem);
        const round = { n: 1, workerReport: report, pushable: { head: "c".repeat(40), items: [], stray: [], openFindings: [] } } as unknown as Parameters<typeof keepRoundComment>[2];
        return { wired: wired.wired, kept: keepRoundComment(wired.wired, dir, round) };
      };
      // The run directory shows as <run>, by the path it was given and by its real path (text.ts hostPathList's twin): a
      // run directory reached through a link, the worker's report naming it by both.
      const realRun = join(fixture, "comment-run-real");
      mkdirSync(realRun);
      const linkRun = join(fixture, "comment-run-link");
      symlinkSync(realRun, linkRun);
      const realSpelt = realpathSync(realRun);
      const mapped = keptIn(linkRun, `${WORKED} Edited ${linkRun}/clone/a.ts and ${realSpelt}/clone/b.ts.`).kept;
      const mappedText = mapped.ok ? readFileSync(mapped.file, "utf8") : "";
      ok(mapped.ok && mappedText.includes("Edited <run>/clone/a.ts and <run>/clone/b.ts.") && !mappedText.includes(linkRun) && !mappedText.includes(realSpelt), `the round's run directory shows as <run> in the comment, by its given path and its real one, never either path (${mapped.ok ? mappedText.slice(-160) : mapped.why})`);
      // Why a comment wasn't kept is one line, capped (text.ts oneLine): a scanner's error of several lines, long.
      const unkept = keptIn(join(fixture, "comment-run-unkept"), WORKED, () => {
        throw new Error(`the scanner died:\n${"x".repeat(300)}\nits second line`);
      });
      const unkeptWhy = unkept.kept.ok ? "" : unkept.kept.why;
      const unkeptTodo = roundTodo(unkept.wired, 1, { kind: "pushed", outcome: "published", labelKept: false, pushed: null, acted: false, closed: false, claimLost: false, note: "" }, "published", RDIR, unkept.kept)[1] ?? "";
      ok(unkeptWhy.startsWith("the scanner died: xxx") && !unkeptWhy.includes("\n") && unkeptWhy.length === 200 && unkeptWhy.endsWith("…") && unkeptTodo.includes(`the round's comment wasn't written (${unkeptWhy})`) && !unkeptTodo.includes("\n"), `why the comment wasn't kept is one line of 200 at most, and so is the to-do saying it (${unkeptWhy.length}: ${unkeptWhy.slice(0, 80)})`);
    });

    await section("live-run.ts's --rework exits, through main (review pass 1)", async () => {
      let lock: { release: () => void; held: () => boolean } | null = null;
      const released = await drive({ locked: (l) => { lock = l; }, onWorker: () => lock?.release() });
      ok(released.code === 2 && released.err.includes("released after run()") && branchAt(released.w.gh) === released.w.startHead && !released.seen.some((s) => s.startsWith("push:")), `the very lock main took, let go while the worker runs: refused before the push, exit 2, nothing pushed (${released.code}: ${released.err.slice(0, 160)})`);
      ok(released.err.includes(LABEL_OFF), `and it says to take agent-rework off before another round, as the round ran (review pass 4; ${released.err.slice(-220)})`);
      const down = await drive({ tier: () => "canary" });
      ok(down.code === 1 && down.err.includes("the brain isn't ready") && down.sessions === 0 && !down.out.split("\n").some((l) => l.startsWith("step 0: ")), `step 0 that can't start (the brain not stable): exit 1, no round read or run (${down.code}: ${down.err.slice(0, 120)})`);
      let locked = "";
      const threw = await drive({
        onFeedback: (n, w) => {
          // The read again before the push: the round's own record made unwritable, as a full disk would.
          if (n !== 2) return;
          locked = runDir(w.state, listRuns(w.state).runs.find((x) => x !== PUBLISHED) ?? "");
          chmodSync(locked, 0o500);
        },
      });
      if (locked) chmodSync(locked, 0o700);
      ok(threw.code === 1 && threw.err.includes("the rework round threw") && threw.err.includes("step 0 settles the round at its next tick") && !threw.err.includes("No round was started") && branchAt(threw.w.gh) === threw.w.startHead, `a throw once the round began: exit 1, said, step 0 to settle it, nothing pushed (${threw.code}: ${threw.err.slice(0, 200)})`);
      ok(threw.tmps.length === 1 && !existsSync(threw.tmps[0] ?? ""), "and the sessions' temp directory is removed all the same (runRework's `done`, review pass 2)");
      ok(threw.err.includes(LABEL_OFF), `and it says to take agent-rework off before another round, which would take the same feedback, counted (review pass 4; ${threw.err.slice(-220)})`);
      // An earlier round's entry found open as the round starts (round-run.ts `roundStart` refusing before any write).
      const unstarted = await drive({ sessions: (w) => updateRecord(w.pubDir, (rec) => { rec.rounds = [{ n: 1, run: "2026-12-21T10-00-00-000Z", readAt: "2026-12-21T13:00:00.000Z", sessionStarted: false, pushedHead: null }]; }) });
      ok(unstarted.code === 1 && unstarted.err.includes("hasn't ended") && unstarted.err.includes("No round was started") && !unstarted.err.includes("step 0 settles the round") && !unstarted.err.includes("Take agent-rework off") && listRuns(unstarted.w.state).runs.join() === PUBLISHED, `a throw before the round's record was made: exit 1, saying no round was started, and none was (${unstarted.err.slice(0, 220)})`);
      // An earlier round's entry found open, and `runs/` then made unlistable (read refused, write and search kept), as
      // EACCES, EMFILE or EIO would: listRuns answers none, never a throw, so whether the round began can't be told.
      const earlierOpen = (w: World) => updateRecord(w.pubDir, (rec) => { rec.rounds = [{ n: 1, run: "2026-12-21T10-00-00-000Z", readAt: "2026-12-21T13:00:00.000Z", sessionStarted: false, pushedHead: null }]; });
      let unlisted = "";
      let blind: Drive;
      try {
        blind = await drive({ sessions: (w) => { earlierOpen(w); unlisted = runsDir(w.state); chmodSync(unlisted, 0o300); } });
      } finally {
        if (unlisted) chmodSync(unlisted, 0o700);
      }
      ok(blind.code === 1 && blind.err.includes("the rework round threw") && blind.err.includes("a round may have started") && !blind.err.includes("No round was started") && blind.err.includes(LABEL_OFF), `runs/ that can't be listed after the throw: exit 1, a round may have started, never "no round was started", and agent-rework to come off first (review passes 2 and 4; ${blind.err.slice(0, 220)})`);
      // A run directory not there before whose record can't be read, a round's perhaps: may have started.
      const NEW_RUN = "2026-12-30T00-00-00-000Z";
      const halfMade = await drive({ sessions: (w) => { earlierOpen(w); mkdirSync(runDir(w.state, NEW_RUN), { recursive: true }); writeFileSync(recordFile(runDir(w.state, NEW_RUN)), "{"); } });
      ok(halfMade.code === 1 && listRuns(halfMade.w.state).unreadable.includes(NEW_RUN) && halfMade.err.includes("a round may have started") && !halfMade.err.includes("No round was started"), `a new run directory whose record can't be read: exit 1, a round may have started (review pass 2; ${halfMade.err.slice(0, 220)})`);
      // A run directory whose record can't be read, there before the round (made once the rule read the PR, so the
      // rule's reads never see it), then a throw before the round's record is made: no round was started (review pass 3).
      const OLD_BAD = "2026-12-29T00-00-00-000Z";
      const preUnread = await drive({ onFeedback: (n, w) => { if (n !== 1) return; mkdirSync(runDir(w.state, OLD_BAD), { recursive: true }); writeFileSync(recordFile(runDir(w.state, OLD_BAD)), "{"); }, sessions: earlierOpen });
      ok(preUnread.code === 1 && listRuns(preUnread.w.state).unreadable.includes(OLD_BAD) && preUnread.err.includes("No round was started") && !preUnread.err.includes("may have started"), `a run directory that can't be read, there before the round, and a throw before its record: no round was started (review pass 3; ${preUnread.code}: ${preUnread.err.slice(0, 220)})`);
      // The round's reads answering a read that failed: the published run's branch, which neither GitHub's branch list
      // nor the claim's label now names, is looked up by the rule itself, and its fetch throws with a key in its words.
      const unread = await drive({ claimLabel: "agent-runner@mac", prsAll: "throws" });
      ok(unread.code === 1 && unread.err.includes("the rework reads for SMD-9 failed") && unread.err.includes("<a key>") && !unread.err.includes(BRAIN_KEY) && unread.sessions === 0, `readReworkTake answering a read that failed: exit 1, said with the key masked, no session (review pass 2; ${unread.code}: ${unread.err.slice(0, 200)})`);
      // A throw in the round with a key in its words (the session checks throwing): said masked.
      const keyThrow = await drive({ sessions: () => { throw new Error(`the disk is full near ${BRAIN_KEY}`); } });
      ok(keyThrow.code === 1 && keyThrow.err.includes("the rework round threw: the disk is full near <a key>") && !keyThrow.err.includes(BRAIN_KEY), `a throw with a key in its words: exit 1, the key masked (review pass 2; ${keyThrow.err.slice(0, 160)})`);
      // A ticket's text the brief refuses (a character that doesn't show): a refusal, exit 2.
      const hidden = await drive({ ticketText: "hidden" });
      ok(hidden.code === 2 && hidden.err.includes("SMD-9 can't be briefed") && hidden.sessions === 0, `a ticket's text the brief refuses: exit 2, not a read that failed (review pass 2; ${hidden.code}: ${hidden.err.slice(0, 160)})`);
      const errored = await drive({ ticketText: "errors" });
      ok(errored.code === 1 && errored.err.includes("Linear errored reading SMD-9") && errored.sessions === 0, `Linear erroring on the ticket's text: a read that failed, exit 1, not a refusal (${errored.code}: ${errored.err.slice(0, 120)})`);
      const failed = await drive({ ticketText: "fails" });
      ok(failed.code === 1 && failed.err.startsWith("live-run: reading SMD-9's text for the brief failed") && !failed.err.includes(BRAIN_KEY) && failed.err.includes("<a key>") && failed.sessions === 0, `the ticket's text read throwing: said by the runner, masked, exit 1, never an unhandled rejection (${failed.code}: ${failed.err.slice(0, 160)})`);
      // The bare repository's lock held by another runner process: refused, exit 2, for a round and for a first run,
      // which both take it through `holdBare` (review pass 3).
      const busy = await drive({ lockHeld: true });
      ok(busy.code === 2 && busy.err.includes("could not be locked") && busy.sessions === 0 && !busy.out.split("\n").some((l) => l.startsWith("step 0: ")), `the lock held by another: --execute --rework refused, exit 2, no step 0 and no session (review pass 3; ${busy.code}: ${busy.err.slice(0, 160)})`);
      ok(busy.madeHomes.length === 1 && busy.homesLeft.length === 0, `and the git HOME reworkIn made, which no git ran with, is removed (review pass 4; made ${busy.madeHomes.length}, left ${busy.homesLeft.join(", ")})`);
      // The main checkout's origin/main gone, so the fetch into the bare repository fails: a read that failed, exit 1.
      const noMain = await drive({ mainGone: true });
      ok(noMain.code === 1 && noMain.err.includes("origin/main") && noMain.sessions === 0 && noMain.madeHomes.length === 1 && noMain.homesLeft.length === 0, `the fetch of main failing: exit 1, no session, and the git HOME reworkIn made removed (review pass 4; ${noMain.code}: ${noMain.err.slice(0, 160)}; left ${noMain.homesLeft.join(", ")})`);
      const busyFirst = await drive({ lockHeld: true, argv: ["--ticket", "SMD-9", "--plan", ...PINNED] });
      ok(busyFirst.code === 2 && busyFirst.err.includes("could not be locked"), `the lock held by another: a first run's --plan refused, exit 2 (review pass 3; ${busyFirst.code}: ${busyFirst.err.slice(0, 160)})`);
      // Step 0 reporting an earlier run of the ticket it settled (a run whose claim was released before its record said
      // how it ended): the round doesn't go on this tick, exit 2 (live-run.ts `heldAfterStepZero` with step 0's report).
      const OLDER = "2026-12-18T10-00-00-000Z";
      const reported = await drive({ before: (w) => { startRecord(w.state, { run: OLDER, ticket: "SMD-9", base: w.main0, branch: BRANCH }); updateRecord(runDir(w.state, OLDER), (r) => { r.claimId = "77777777-2222-3333-4444-555555555555"; }); } });
      ok(reported.code === 2 && reported.err.includes("step 0 reported an earlier run of SMD-9") && reported.err.includes(OLDER) && reported.sessions === 0 && branchAt(reported.w.gh) === reported.w.startHead, `step 0 reporting a run of the ticket released: the round refused, exit 2, no session, nothing pushed (review pass 3; ${reported.code}: ${reported.err.slice(0, 200)})`);
      // The agent-rework label that can't be read whole (Linear has more of the name than it answered): a read that
      // failed, exit 1 (rework-reads.ts `readReworkTake`).
      const labelMore = await drive({ reworkLabels: "more" });
      ok(labelMore.code === 1 && labelMore.err.includes("the agent-rework label can't be read") && labelMore.sessions === 0, `the agent-rework label that can't be read: exit 1, no session (review pass 3; ${labelMore.code}: ${labelMore.err.slice(0, 160)})`);
      let tier = "stable";
      const brainGone = await drive({ tier: () => tier, onFeedback: (n) => { if (n === 2) tier = "canary"; } });
      ok(brainGone.out.includes("rework round 1 on SMD-9: step8End, outcome env-failure, push not tried, label kept."), `a round ended marked step8End: its line says the label is kept (W16; ${brainGone.out.split("\n").filter((l) => l.startsWith("live-run: rework round 1")).join(" ").slice(0, 200)})`);
      const goneRun = listRuns(brainGone.w.state).runs.find((x) => x !== PUBLISHED) ?? "";
      ok(goneRun !== "" && existsSync(runDir(brainGone.w.state, goneRun)) && !existsSync(roundCommentFile(runDir(brainGone.w.state, goneRun))), `and no comment file in its run directory: a round that didn't push leaves none (review pass 5; ${goneRun})`);
      ok(brainGone.code === 0 && branchAt(brainGone.w.gh) === brainGone.w.startHead && readRecord(brainGone.w.pubDir).rounds?.at(-1)?.step8End === true && !brainGone.sent.slice(brainGone.sent.lastIndexOf(`POST ${GRAPHQL_URL}`)).some((s) => s.includes("/renew")), `the brain no longer stable at the renewal: the round ends marked step8End, not renewed and not pushed, exit 0 (${brainGone.code}: ${brainGone.out.split("\n").filter((l) => l.startsWith("live-run: rework round 1")).join(" ").slice(0, 200)})`);
    });

    await section("the round's comment that can't be written, and an end that writes none (keepRoundComment, review pass 5)", async () => {
      const TOKEN = `wc_${"fedcba9876543210".repeat(4)}`;
      /** A round through liveRound, `before` run at step 8 (stood in) with the round's own run directory; a rejection caught, so a row reads it. */
      const roundOf = async (before: (dir: string, w: World) => void, scan: (t: string) => string[] = () => []) => {
        const w = fx.fresh();
        const env = envOf(w);
        const step8 = async () => {
          before(runDir(w.state, listRuns(w.state).runs.find((x) => x !== PUBLISHED) ?? ""), w);
          return { ok: true as const };
        };
        const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [], { scanSecrets: scan })), client: roundClient(env), step8, sleep: async () => {} });
        const lock = lockBareRepo(w.bare);
        if (!wired.ok || !lock.ok) throw new Error("no wiring or no lock");
        let r: LiveRoundResult | null = null;
        let threw = "";
        try {
          r = await liveRound(wired.wired, lock);
        } catch (e) {
          threw = String((e as Error)?.message ?? e);
        } finally {
          lock.release();
        }
        return { w, r: r?.kind === "ran" ? r : null, threw };
      };
      // A link at the comment's path (record.ts `writeNoFollow`): never followed, the file it points at untouched.
      const target = join(fixture, "comment-link-target.txt");
      writeFileSync(target, "KEEP\n");
      const linked = await roundOf((dir) => symlinkSync(target, roundCommentFile(dir)));
      const lt = linked.r?.todo[1] ?? "";
      ok(linked.threw === "" && linked.r?.end?.kind === "pushed" && readFileSync(target, "utf8") === "KEEP\n" && lstatSync(roundCommentFile(linked.r.ran.dir)).isSymbolicLink() && lt.includes("the round's comment wasn't written (") && !lt.includes("post the text of"), `a link at the comment's path: not followed, the file it names untouched, and the to-do says the comment wasn't written (${linked.threw || lt.slice(0, 200)})`);
      // A comment that can't be built, the round's scanner throwing on the review's answers with a token in its words.
      const masked = await roundOf(() => {}, (t) => {
        if (t.includes("R1 (")) throw new Error(`the scanner died near ${TOKEN}`);
        return [];
      });
      const mt = masked.r?.todo[1] ?? "";
      ok(masked.threw === "" && masked.r?.end?.kind === "pushed" && mt.includes("the round's comment wasn't written (the scanner died near wc_") && !mt.includes(TOKEN) && !existsSync(roundCommentFile(masked.r.ran.dir)), `why the comment wasn't written is masked: no token in the to-do (${masked.threw || mt.slice(0, 200)})`);
      // The claim lost at the push (its token gone): nothing by hand, and no comment's file.
      const lost = await roundOf((_dir, w) => rmSync(tokenFile(claimsDir(w.runnerDir), CLAIM)));
      ok(lost.threw === "" && lost.r?.end?.kind === "handed-over" && lost.r.end.claimLost && !existsSync(roundCommentFile(lost.r.ran.dir)) && lost.r.todo[0]?.startsWith("nothing: the claim is no longer the runner's"), `a claim lost: no comment's file written, nothing by hand (${lost.threw || lost.r?.end?.kind})`);
      // Through main: the comment's path a directory, so its write fails after the push landed. The round ran: exit 0,
      // never "the rework round threw", and the to-do says the comment wasn't written (keepRoundComment never throws).
      const dirAt = await drive({ onFeedback: (n, w) => { if (n === 2) mkdirSync(roundCommentFile(runDir(w.state, listRuns(w.state).runs.find((x) => x !== PUBLISHED) ?? ""))); } });
      const dl = dirAt.out.split("\n").find((l) => l.startsWith("by hand until SMD-5328:")) ?? "";
      ok(dirAt.code === 0 && branchAt(dirAt.w.gh) !== dirAt.w.startHead && !dirAt.err.includes("the rework round threw") && !dirAt.err.includes("Take agent-rework off") && dl.includes("the round's comment wasn't written (") && dl.includes(HIDE_PR_COMMENT), `the comment's write failing after the push: exit 0, pushed, no throw, the to-do saying so (${dirAt.code}: ${dirAt.err.slice(0, 160)}${dl.slice(0, 200)})`);
    });

    await section("--help names --rework and says its step 0 is a publishing tick's (call 6, review pass 2)", async () => {
      const help = await drive({ argv: ["--help"] });
      ok(help.code === 0 && help.out.includes("(--plan | --execute) --rework") && help.out.includes("--execute --rework runs step 0 as a publishing tick's: it may retry another ticket's owed publish and open that ticket's draft PR"), `--help: exit 0, the --rework line and call 6's sentence (${help.code}: ${help.out.slice(0, 120)})`);
    });

    await section("roundWiring's own waits and clock where no seam stands them in (review pass 2)", async () => {
      const w = fx.fresh();
      const env = envOf(w);
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      if (!wired.ok) throw new Error(wired.problem);
      const t0 = performance.now();
      await wired.wired.pushDeps.sleep(40);
      const slept = performance.now() - t0;
      ok(slept >= 35, `the push's waits are real ones: a 40 ms wait took ${Math.round(slept)} ms`);
      const drift = Math.abs(wired.wired.pushDeps.now().getTime() - Date.now());
      ok(drift < 5_000, `the push's clock is the real one (${drift} ms off Date.now())`);
    });

    await section("roundSessions's temp directories, removed by its `done` and by runRework on each way out (review pass 2)", async () => {
      const w = fx.fresh();
      // sessionSetup stood in past its macOS checks: the context a first run's would make, its two temp directories real.
      let made: string[] = [];
      const ctxOf = (tmps: string[], throwing = false): ExecCtx => {
        const ctx = { install: fixture, bun: process.execPath, devGit: "/usr/bin/git", runnerGit: git, pinned: { path: join(fixture, "claude"), sha256: "a".repeat(64), version: "2.1.319" }, gitConfig: join(fixture, "gitconfig"), keyFile: join(fixture, "anthropic.key"), home: fixture, user: "runner", uid: 501, bareRepo: w.bare, base: w.main0, workerTmp: tmps[0] ?? "", reviewTmp: tmps[1] ?? "", installCache: join(fixture, "cache"), installHome: join(fixture, "ihome"), suitesCache: join(fixture, "scache"), hostPaths: [], hostNames: [] } as unknown as ExecCtx;
        if (throwing) Object.defineProperty(ctx, "runnerGit", { get: () => { throw new Error("the deps couldn't be made"); } });
        return ctx;
      };
      const setupOf = (throwing = false) => async () => {
        made = [mkdtempSync(join(fixture, "wtmp-real-")), mkdtempSync(join(fixture, "rtmp-real-"))];
        return { ok: true as const, ctx: ctxOf(made, throwing), bot: { ...BOT, app: true }, runsOn: { runner: RUNS_ON, problem: null, said: SAID } };
      };
      const RUNS_ON = { commit: "c".repeat(40), pinned: "2.1.319" };
      const SAID = "the self-check's word on what the round runs on";
      // The environment's secret scanner, finding a planted secret, so a scanner swapped for one finding none is told.
      const planted = (t: string): string[] => (t.includes("PLANTED-SECRET") ? ["a planted secret"] : []);
      const base = envOf(w);
      const env = { ...base, loaded: { ...base.loaded, cfg: { ...CFG, limits: { ...DEFAULT_LIMITS } } }, io: { runnerDir: w.runnerDir, git, out: () => {}, err: () => {} }, base: w.main0, scanSecrets: planted } as unknown as ExecEnv;
      const s = await roundSessions(env, setupOf());
      const both = [...made];
      ok(s.ok && both.length === 2 && both.every((d) => existsSync(d)), "roundSessions makes the run's deps over the context's two temp directories");
      ok(s.ok && s.deps.scanSecrets === env.scanSecrets && s.deps.scanSecrets("a PLANTED-SECRET here").length === 1 && s.runner === RUNS_ON && s.said === SAID, `its deps carry the environment's secret scanner (a planted secret found), and it hands on what the run runs on and what is said of it (review pass 3; ${s.ok ? `${s.deps.scanSecrets("a PLANTED-SECRET here").length}, ${JSON.stringify(s.runner)}, ${s.said}` : s.message})`);
      if (s.ok) s.done();
      ok(both.every((d) => !existsSync(d)), "its `done` removes both");
      let threw = "";
      try {
        await roundSessions(env, setupOf(true));
      } catch (e) {
        threw = String((e as Error)?.message ?? e);
      }
      ok(threw.includes("the deps couldn't be made") && made.length === 2 && made.every((d) => !existsSync(d)), `a throw making the deps: both removed, the throw passed on (${threw})`);
      // runRework with the real roundSessions, refused after it (roundWiring refusing a read before the add): removed.
      const refused = await runRework({ ...env, roundSessions: (e) => roundSessions(e, setupOf()) }, takeOf(w, { readAt: "2026-12-21T11:59:59.999Z" }), { reports: [], unreadable: [], ended: [] }, { held: () => true });
      ok(refused.kind === "refused" && refused.message.includes("before agent-rework's add") && made.length === 2 && made.every((d) => !existsSync(d)), `runRework refused after the sessions' setup: both temp directories removed (${refused.kind === "refused" ? refused.message.slice(0, 100) : "it ran"})`);
    });

    await section("--plan --rework through main: the round's reads with no step 0, the lock let go before the wait for its output (SMD-5579, review pass 1)", async () => {
      const waited: string[] = [];
      const planned = await drive({ argv: ["--ticket", "SMD-9", "--plan", "--rework"], outDone: async (w) => { waited.push(lockSeen(w.bare)); } });
      ok(planned.code === 0 && planned.out.includes(`A rework round would take SMD-9 — "${TICKET.title}"`) && planned.out.includes(`up to agent-rework's add at ${WINDOW_END}`) && !planned.out.split("\n").some((l) => l.startsWith("step 0: ")) && planned.sessions === 0 && !planned.sent.some((s) => s.includes("/renew")), `exit 0, the plan printed from the round's real reads, no step 0, no session, no renewal (${planned.code}: ${planned.err.slice(0, 160)})`);
      ok(planned.out.includes("Its step 0 is a publishing tick's") && planned.out.includes("open that ticket's draft PR"), "it says --execute --rework's step 0 is a publishing tick's, which may open another ticket's draft PR (call 6)");
      ok(waited.join() === "free", `the bare repository is let go before the wait for the plan's output (${waited.join()})`);
      const planLines = planned.out.split("\n");
      ok(planLines.some((l) => l.startsWith("  stamp:    ")), `it prints the probe stamp's line(s), which the real round's prerequisites read (W31; ${planLines.filter((l) => l.includes("stamp")).join(" | ").slice(0, 160)})`);
      ok(planLines.includes(`  PR:       #12 from ${BRANCH}, its published run ${PUBLISHED}, claim ${CLAIM}, at ${planned.w.startHead} (the head the runner last pushed)`), `the PR line: its number, branch, published run, claim and the head last pushed (W26; ${planLines.find((l) => l.startsWith("  PR:")) ?? "none"})`);
      ok(planLines.includes("  feedback: 1 piece(s): 1 comment(s), 0 review(s), 0 line comment(s)"), `the feedback's total and its kinds (W27; ${planLines.find((l) => l.startsWith("  feedback:")) ?? "none"})`);
    });

    await section("--plan --rework's round number is past every entry's, counted or not (roundPlanLines, RP2)", () => {
      const w = { startHead: "a".repeat(40) } as World;
      const t = takeOf(w);
      const planCfg = { ...CFG, limits: { ...DEFAULT_LIMITS, reworkRounds: 2 } } as Config;
      const line = (rounds: number, lastN: number | undefined) => roundPlanLines({ ...t, run: { ...t.run, rounds, ...(lastN === undefined ? {} : { lastN }) } }, { comments: 1, reviews: 0, lines: 0 }, planCfg).find((l) => l.startsWith("  round:")) ?? "";
      ok(line(0, 1) === "  round:    2; 0 of the 2 limits.reworkRounds allows counted so far", `an earlier round that never started its worker (none counted, entry 1): round 2 (${line(0, 1)})`);
      ok(line(0, undefined) === "  round:    1; 0 of the 2 limits.reworkRounds allows counted so far", `no entry: round 1 (${line(0, undefined)})`);
    });

    await section("every git HOME a drive's main made or ran git with is removed when it returns, across the drives above: exit 0, 1 and 2, the lock refused and the fetch failed among them (reworkIn's `made`, review passes 3 and 4)", () => {
      ok(drivenHomes.length >= 10 && leftHomes.length === 0, `${drivenHomes.length} git HOME(s) seen across the drives, ${leftHomes.length} left (${leftHomes.slice(0, 3).join(", ")})`);
    });

    await section("a read of the rework rule's that throws is a read that failed, code 1 (rework-reads.ts `readReworkTake`, review pass 1)", async () => {
      // The published run's branch, which no branch, worktree or claim label of the selection's names, is looked up by the
      // rule itself, and GitHub answers 500: `readBranchPrs` throws.
      const w = fx.fresh();
      const rcfg = { ...CFG, maintainerLinearId: MAINT, maintainerGithubLogin: LOGIN, limits: { reworkRounds: 2 } } as unknown as Config;
      const sel = { readyLabelId: "L-ready", handedBackLabelId: "L-back", initiativeId: "i", candidates: ["SMD-9"], claimsNote: null, work: { branches: [], worktrees: [], openPrs: [], trustedAuthors: [LOGIN, BOT_LOGIN], claims: () => ({ claims: [{ ...CLAIM_ROW, label: "agent-runner@mac" }], truncated: false }), prsOfBranch: () => undefined } };
      const asked: string[] = [];
      const fetch500: Fetch = async (url) => (asked.push(url), url.startsWith(`https://api.github.com/repos/${APP.repo}/pulls?state=all`) ? json({ message: "boom" }, 500) : json({ message: "unrouted" }, 404));
      let got: Awaited<ReturnType<typeof readReworkTake>> | { threw: string };
      try {
        got = await readReworkTake(rcfg, { gql: linearGql, fetch: fetch500, keys: { brain: BRAIN_KEY, github: READ_TOKEN }, state: w.state, runnerDir: w.runnerDir }, sel, "SMD-9");
      } catch (e) {
        got = { threw: String((e as Error)?.message ?? e) };
      }
      ok("ok" in got && !got.ok && got.code === 1 && got.message.includes("the rework reads for SMD-9 failed") && got.message.includes("answered 500") && asked.some((u) => u.includes(encodeURIComponent(BRANCH))), `answered, never thrown: code 1, naming the read (${JSON.stringify(got).slice(0, 200)})`);
    });

    await section("roundWiring and roundStart at the boundary: a read at agent-rework's add itself (review pass 1)", () => {
      const w = fx.fresh();
      const env = envOf(w);
      const atAdd = roundWiring(env, takeOf(w, { readAt: WINDOW_END }), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      ok(atAdd.ok, `a read at the add's own millisecond is wired (${atAdd.ok ? "" : atAdd.problem})`);
      let started = "";
      try {
        started = String(roundStart(w.state, TICKET.identifier, { published: PUBLISHED, pr: 12, branch: BRANCH, claimId: CLAIM, startHead: w.startHead, readAt: WINDOW_END, since: SINCE, windowEnd: WINDOW_END, items: TAKEN }).n);
      } catch (e) {
        started = `threw: ${(e as Error).message}`;
      }
      ok(started === "1", `and roundStart takes a window ending at the read itself (${started})`);
    });

    await section("a round that ends before its push for its work: the label off, by hand (liveRound hands roundTodo run()'s outcome, review pass 1)", async () => {
      const w = fx.fresh();
      const env = envOf(w);
      // The worker's commit fails commitlint, so the gate fails: a work failure.
      const failing = depsOf(w, [], { commitlint: () => ({ ok: false, problems: ["the subject isn't the house grammar"] }) });
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, failing), client: roundClient(env), step8: async () => ({ ok: true }), sleep: async () => {} });
      const lock = lockBareRepo(w.bare);
      if (!wired.ok || !lock.ok) throw new Error("no wiring or no lock");
      const said: string[] = [];
      const r = await liveRound(wired.wired, lock, (l) => said.push(l));
      lock.release();
      ok(r.kind === "ran" && !existsSync(roundCommentFile(r.ran.dir)), "no comment file for a round that didn't push: its comments are the runner's words alone");
      ok(r.kind === "ran" && r.end === null && r.ran.outcome === "work-failure" && r.todo[0]?.includes("take agent-rework off SMD-9") && r.todo.some((t) => t.includes("waiting on the maintainer")) && !r.todo.some((t) => t.includes("stays on")) && said.some((l) => l.includes("ended before its push, work-failure")), `the gate failed (commitlint): a work failure before the push, its to-do the label off and the stamp, never the label kept (${r.kind === "ran" ? `${r.ran.outcome}: ${r.todo.join(" | ").slice(0, 160)}` : r.message})`);
    });

    await section("what a person does by hand until SMD-5328 (roundTodo)", () => {
      const w = fx.fresh();
      const env = envOf(w);
      const wired = roundWiring(env, takeOf(w), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      const handed = roundWiring(env, takeOf(w, { labels: { ...TAKEN_LABELS, pair: "handed-back" } }), { brainKeyFile: KEY_AT, run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      if (!wired.ok || !handed.ok) throw new Error("no wiring");
      const end = (kind: RoundPushEnd["kind"], more: Partial<RoundPushEnd> = {}): RoundPushEnd => ({ kind, outcome: "published", labelKept: false, pushed: null, acted: false, closed: false, claimLost: false, note: "", ...more });
      // Where a to-do that asks for a write says to read what it needs, its last item (review pass 3).
      const whereOf = (todo: string[]): string => (todo.length > 1 ? (todo.at(-1) ?? "") : "");
      const tokenAt = join(claimsDir(w.runnerDir), `${CLAIM}.json`);
      const names = (t: string): boolean => t.includes(`run directory is ${RDIR} (`) && t.includes(`${RDIR}/record/stream-worker.jsonl and ${RDIR}/record/stream-review.jsonl, are model text the runner never scanned for secrets`) && t.includes(`token is in ${tokenAt},`) && t.includes(`runner's own brain key, ${KEY_AT} (`) && t.includes("CLAIM_NOT_YOURS");
      const writing = [roundTodo(wired.wired, 1, end("pushed"), "published", RDIR), roundTodo(wired.wired, 1, end("short", { outcome: "work-failure" }), "work-failure", RDIR), roundTodo(wired.wired, 1, null, "work-failure", RDIR), roundTodo(wired.wired, 1, end("handed-over", { outcome: "handed-over" }), "handed-over", RDIR), roundTodo(wired.wired, 1, end("closed", { outcome: "handed-over", closed: true }), "handed-over", RDIR)];
      ok(writing.every((t) => names(whereOf(t))), `each to-do asking for a write ends saying where to read what it needs: the round's run directory, its streams as model text never scanned, the claim's token file and the runner's brain key file (review passes 3 and 4; ${whereOf(writing[0] ?? []).slice(0, 160)})`);
      // The pushed round's comment is the runner's file, posted then hidden (review pass 4, call 7).
      const FILE = `${RDIR}/round-comment.md`;
      const posted = roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: true, file: FILE, withheld: [], trimmed: false })[1] ?? "";
      ok(posted.includes(`post the text of ${FILE} as a comment on PR #12, a conversation comment and not a review, then hide that PR comment on GitHub`) && posted.includes("no round takes it as your feedback") && !posted.includes("withheld"), `a pushed round: post the runner's file on the PR, then hide it (${posted.slice(0, 200)})`);
      const scanned = roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: true, file: FILE, withheld: ["Worker report"], trimmed: false })[1] ?? "";
      ok(scanned.includes('the secret scanner withheld its section(s) "Worker report": the file says so in their place') && scanned.includes("then hide that PR comment"), `a section the scanner withheld is said (${scanned.slice(0, 200)})`);
      // A comment over GitHub's cap holds the facts and a line saying the model sections were omitted: nothing is in a
      // withheld section's place, and the to-do says so (review pass 5).
      const trimmed = roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: true, file: FILE, withheld: ["Worker report"], trimmed: true })[1] ?? "";
      const trimmedClean = roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: true, file: FILE, withheld: [], trimmed: true })[1] ?? "";
      ok(trimmed.includes("its model sections were too large for a comment, so the file holds the runner's facts and a line saying they were omitted, none of their text") && trimmed.includes('the secret scanner had flagged its section(s) "Worker report"') && !trimmed.includes("in their place") && trimmedClean.includes("too large for a comment") && !trimmedClean.includes("secret scanner") && trimmed.includes("then hide that PR comment"), `a comment the cap trimmed: said as the facts and a line saying the model sections were omitted, never a withheld section "in their place" (review pass 5; ${trimmed.slice(0, 260)})`);
      // Every to-do that asks for a comment on the PR says to hide it (review pass 5): a round that ended short (at the push
      // or before it) or was handed over leaves the next round's window where it was, so its comment would be feedback.
      const asksPr = (t: string): boolean => /(?:comment on SMD-9 and on PR #12|comment on PR #12|as a comment on PR #12)/.test(t);
      const prAsks = {
        short: roundTodo(wired.wired, 1, end("short", { outcome: "work-failure" }), "work-failure", RDIR),
        beforePush: roundTodo(wired.wired, 1, null, "work-failure", RDIR),
        handedOver: roundTodo(wired.wired, 1, end("handed-over", { outcome: "handed-over" }), "handed-over", RDIR),
        noFile: roundTodo(wired.wired, 1, end("pushed"), "published", RDIR),
        unwritten: roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: false, why: "EISDIR" }),
        posted: roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: true, file: FILE, withheld: [], trimmed: false }),
      };
      const unhidden = Object.entries(prAsks).filter(([, t]) => !t.some(asksPr) || !t.filter(asksPr).every((x) => x.includes(HIDE_PR_COMMENT))).map(([k]) => k);
      ok(unhidden.length === 0, `each to-do asking for a comment on the PR (short, before the push, handed over, a pushed round's with no file, one unwritten and one written) says to hide it (review pass 5; not: ${unhidden.join(", ")})`);
      ok(prAsks.short[1]?.endsWith(`how round 1 ended, in the runner's words above; ${HIDE_PR_COMMENT}`) && prAsks.beforePush[1]?.endsWith(HIDE_PR_COMMENT), "a round that ended short, at the push or before it: its comment on the PR, then hide it (review pass 5)");
      ok(prAsks.handedOver[2]?.endsWith(`why round 1 was handed over; ${HIDE_PR_COMMENT}`), "a round handed over: its comment on the PR, then hide it (review pass 5)");
      ok(HIDE_PR_COMMENT.startsWith("then hide that PR comment on GitHub (its ··· menu, Hide, any reason, then Hide comment; hiding needs write access to the repository)") && HIDE_PR_COMMENT.endsWith("so no round takes it as your feedback: a hidden PR comment is never a round's feedback (rework-reads.ts mapFeedback drops one GitHub marks minimized), and one left showing under your login is the next round's"), "the to-do says how to hide it: the comment's ··· menu, Hide, any reason, Hide comment, with write access; and why: a hidden PR comment is never a round's feedback, and one left showing under your login is the next round's (review pass 5)");
      ok((prAsks.noFile[1] ?? "").includes("the round's comment wasn't written (no file was made): comment on PR #12 how the round ended in the runner's words above alone"), `a pushed round handed no comment: said as no file made, the runner's words alone (review pass 5; ${(prAsks.noFile[1] ?? "").slice(0, 160)})`);
      const unwritten = roundTodo(wired.wired, 1, end("pushed"), "published", RDIR, { ok: false, why: "ENOSPC: no space left on device" })[1] ?? "";
      ok(unwritten.includes("the round's comment wasn't written (ENOSPC: no space left on device)") && unwritten.includes("nothing of the sessions'") && !unwritten.includes("post the text of"), `a comment the runner couldn't write: the runner's words alone (${unwritten.slice(0, 200)})`);
      const nothing = [roundTodo(wired.wired, 1, null, "env-failure", RDIR), roundTodo(wired.wired, 1, end("handed-over", { claimLost: true, outcome: "handed-over" }), "handed-over", RDIR)];
      ok(nothing.every((t) => t.length === 1 && t[0]?.startsWith("nothing")), "a to-do of nothing says nothing of where to read");
      ok(roundTodo(handed.wired, 1, end("pushed"), "published", RDIR)[0]?.includes("put agent-ready back on") && !roundTodo(wired.wired, 1, end("pushed"), "published", RDIR)[0]?.includes("agent-ready"), "a push onto a CI failure's relabel puts agent-ready back; one onto agent-ready takes agent-rework off alone");
      ok(roundTodo(wired.wired, 2, end("short", { outcome: "work-failure" }), "work-failure", RDIR).some((t) => t.includes("waiting on the maintainer") && t.includes("rework round 2")), "a round that ends short: the claim stamped waiting on the maintainer, its note naming the round");
      ok(roundTodo(wired.wired, 1, end("handed-over", { claimLost: true, outcome: "handed-over" }), "handed-over", RDIR)[0]?.startsWith("nothing: the claim is no longer the runner's"), "a claim lost: nothing by hand, step 0's to settle");
      ok(roundTodo(wired.wired, 1, end("step8End", { labelKept: true, outcome: "env-failure" }), "env-failure", RDIR)[0]?.includes("agent-rework stays on") && roundTodo(wired.wired, 1, null, "env-failure", RDIR)[0]?.includes("agent-rework stays on"), "an end that keeps the label, at the push or before it: nothing to write");
      ok(roundTodo(wired.wired, 1, null, "work-failure", RDIR)[0]?.includes("take agent-rework off SMD-9") && roundTodo(wired.wired, 1, null, "work-failure", RDIR).length === 4, "a work failure before the push (the gate, a conflict): the label off, the comments, the stamp, never the label kept (review pass 1)");
      const closed = roundTodo(wired.wired, 1, end("closed", { outcome: "handed-over", closed: true }), "handed-over", RDIR);
      ok(closed.length === 2 && closed[0]?.includes(`release the claim ${CLAIM}`) && closed[0].includes("leave SMD-9 as the person left it"), "a ticket closed under the round: the claim released, the ticket left as the person left it (review pass 1)");
      const over = roundTodo(wired.wired, 2, end("handed-over", { outcome: "handed-over" }), "handed-over", RDIR);
      ok(over.length === 4 && over[0]?.includes(`release the claim ${CLAIM}`) && over[1]?.includes("agent-handed-back on") && over[2]?.includes("why round 2 was handed over"), "handed over with the claim still the runner's: released, relabelled for a person, the comments (review pass 1)");
      const maybe = roundTodo(wired.wired, 1, end("env", { outcome: "env-failure", labelKept: true, pushed: "maybe" }), "env-failure", RDIR);
      const notTried = roundTodo(wired.wired, 1, end("env", { outcome: "env-failure", labelKept: true, pushed: "no" }), "env-failure", RDIR);
      ok(maybe[0]?.includes("step 0 settles whether the push landed") && !notTried[0]?.includes("step 0 settles whether"), "a push left maybe: the label kept, step 0 to settle whether it landed; a push not sent says nothing of it (review pass 1)");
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
    console.error("usage: bun scripts/agent-runner/live-round-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
