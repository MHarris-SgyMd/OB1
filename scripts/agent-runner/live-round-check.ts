/**
 * live-round-check.ts — the offline self-check of a rework round run by hand (live-round.ts, `live-run.ts --rework`;
 * SMD-5327 PR 2d): the round's assembly (`roundWiring`) and its run under the bare repository's lock (`liveRound`),
 * end to end over github.ts's own App client against a local "GitHub" (round-fixture.ts, shared with
 * round-push-check.ts), with the sessions, the installs, the suites, commitlint and step 8 stood in; each item of the
 * assembly's checklist (round-run.ts `RoundDeps`) refused or shown to matter; the window's end the round records
 * (agent-rework's add) and the next window starting there (SMD-5551); live-run.ts `heldAfterStepZero` with a round's
 * own published run and claim; and a throw left to step 0, nothing more written. No key, no network. CI runs it.
 *
 *   bun scripts/agent-runner/live-round-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gql } from "../../db/linear-api.ts";
import { claimsDir, writeToken } from "./claims.ts";
import type { Config, Fetch, Runner } from "./facts.ts";
import { appClient } from "./github.ts";
import { heldAfterStepZero, lockBareRepo, runRework, type ExecEnv } from "./live-run.ts";
import { liveRound, roundClient, roundTakeOf, roundTodo, roundWiring, type RoundClient, type RoundEnv, type RoundTake } from "./live-round.ts";
import type { InstallRun } from "./packages.ts";
import type { RoundLabels } from "./precheck.ts";
import { listRuns, readRecord, recordFile, runDir, startRecord, updateRecord } from "./record.ts";
import { GRAPHQL_URL, publishedRun } from "./rework-reads.ts";
import { feedbackFor, type FeedbackItem, type PrFeedback, type PublishedRun, type ReworkRules } from "./rework.ts";
import { APP, BOT, BOT_LOGIN, BRAIN, BRANCH, CLAIM, gqlAnswer, json, LABELS, LIMITS, LOGIN, outcome, PUBLISHED, READ_TOKEN, REWORK_AT, roundFixture, SINCE, TAKEN, TICKET, WINDOW_END, WORKED, type World } from "./round-fixture.ts";
import type { RoundPushEnd } from "./round-push.ts";
import type { RunDeps, RunInput, RunSession, SessionRequest } from "./run.ts";
import { suitePath } from "./suites.ts";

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
      const wired = roundWiring(env, take, { run: firstOf(w, depsOf(w, seen)), client: clientOf(env, w, seen), step8: async () => ({ ok: true }), sleep: async () => {} });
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
      ok(result.todo.some((t) => t.includes("take agent-rework off SMD-9")) && result.todo.some((t) => t.includes(`rework round 1 on draft PR #12`)) && said.some((l) => l.startsWith("by hand until SMD-5328:")), "it says what a person writes by hand until SMD-5328: the label, the comments, the claim's stamp");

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
        const r = roundWiring(env, take, { run: firstOf(w, depsOf(w, [])), client });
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
      const withMain = roundWiring(env, takeOf(w), { run: firstOf(w, depsOf(w, [], { mainNow: async () => ({ ok: false, detail: "never read" }) })), client });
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
      const wired = roundWiring(env, takeOf(w), { run: firstOf(w, depsOf(w, [])), client: elsewhere, step8: async () => ({ ok: true }), sleep: async () => {} });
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
      const sw = roundWiring(venv, takeOf(v), { run: firstOf(v, depsOf(v, [])), client: stub, step8: async () => ({ ok: true }), sleep: async () => {} });
      const vlock = lockBareRepo(v.bare);
      if (!sw.ok || !vlock.ok) throw new Error("no wiring or no lock");
      const sr = await liveRound(sw.wired, vlock);
      vlock.release();
      const noRef = git(["-C", v.bare, "rev-parse", "--verify", "--quiet", "refs/runner/github-main"]).code !== 0;
      ok(sr.kind === "ran" && sr.end === null && sr.ran.outcome === "env-failure" && noRef && branchAt(v.gh) === v.startHead, `a stand-in fetchMain that keeps no ref: the round dies before any session, no refs/runner/github-main, nothing pushed (${sr.kind === "ran" ? `${sr.ran.outcome}: ${sr.ran.record.notes.at(-1)?.slice(0, 100)}` : sr.message})`);
      // The client's own, over the same moved main: the round merges it and pushes, the ref kept.
      const u = fx.fresh();
      const main2 = fx.moveMain(u, { "moved.txt": "main moved\n" });
      const uenv = envOf(u);
      const uw = roundWiring(uenv, takeOf(u), { run: firstOf(u, depsOf(u, [])), client: roundClient(uenv), step8: async () => ({ ok: true }), sleep: async () => {} });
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
      const wired = roundWiring(env, takeOf(w), { run: firstOf(w, depsOf(w, [])), client: roundClient(env), step8: async () => ({ ok: true }), sleep: async () => {} });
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
      const vw = roundWiring(venv, takeOf(v), { run: firstOf(v, depsOf(v, [])), client: roundClient(venv), step8: async () => ({ ok: true }), sleep: async () => {} });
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
      const wired = roundWiring(env, takeOf(w), { run: firstOf(w, depsOf(w, [])), client: roundClient(env), step8, sleep: async () => {} });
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
    });

    await section("what a person does by hand until SMD-5328 (roundTodo)", () => {
      const w = fx.fresh();
      const env = envOf(w);
      const wired = roundWiring(env, takeOf(w), { run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      const handed = roundWiring(env, takeOf(w, { labels: { ...TAKEN_LABELS, pair: "handed-back" } }), { run: firstOf(w, depsOf(w, [])), client: roundClient(env) });
      if (!wired.ok || !handed.ok) throw new Error("no wiring");
      const end = (kind: RoundPushEnd["kind"], more: Partial<RoundPushEnd> = {}): RoundPushEnd => ({ kind, outcome: "published", labelKept: false, pushed: null, acted: false, closed: false, claimLost: false, note: "", ...more });
      ok(roundTodo(handed.wired, 1, end("pushed"), "published")[0]?.includes("put agent-ready back on") && !roundTodo(wired.wired, 1, end("pushed"), "published")[0]?.includes("agent-ready"), "a push onto a CI failure's relabel puts agent-ready back; one onto agent-ready takes agent-rework off alone");
      ok(roundTodo(wired.wired, 2, end("short", { outcome: "work-failure" }), "work-failure").some((t) => t.includes("waiting on the maintainer") && t.includes("rework round 2")), "a round that ends short: label off, comments, the claim stamped waiting on the maintainer");
      ok(roundTodo(wired.wired, 1, end("handed-over", { claimLost: true, outcome: "handed-over" }), "handed-over")[0]?.startsWith("nothing: the claim is no longer the runner's"), "a claim lost: nothing by hand, step 0's to settle");
      ok(roundTodo(wired.wired, 1, end("step8End", { labelKept: true, outcome: "env-failure" }), "env-failure")[0]?.includes("agent-rework stays on") && roundTodo(wired.wired, 1, null, "env-failure")[0]?.includes("agent-rework stays on"), "an end that keeps the label, at the push or before it: nothing to write");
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
