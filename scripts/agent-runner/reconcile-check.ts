/**
 * reconcile-check.ts — the offline self-check of step 0's reconcile (reconcile.ts, SMD-4087 cut 3b-3a), with no key and
 * no network. CI runs it (`bun scripts/agent-runner/reconcile-check.ts --self-check`). It writes real run records and
 * token files in a temp state directory and drives the reconcile over a stubbed fetch (the brain check, the release),
 * a stubbed GraphQL client (the ticket's state and labels, the moves, the comment) and a stubbed process table. No
 * real signal is ever sent.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir, hasToken, tokenState, writeToken } from "./claims.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql, GqlResult } from "../../db/linear-api.ts";
import { classify, commentFor, diedComment, endStrays, parsePs, reconcile, reconcileLines, removeWorkTrees, strayProcesses, type Proc, type ProcessDeps, type ReconcileDeps } from "./reconcile.ts";
import { clonePath, isFinished, readRecord, recordFile, reviewCheckout, runDir, runsDir, startRecord, updateRecord, type RunRecord } from "./record.ts";

const READY = "label-ready";
const HANDED = "label-handed-back";
const CFG = { team: "SMD", repo: "owner/name", restUrl: "http://127.0.0.1:8010/api" } as unknown as Config;
const IN_PROGRESS = { name: "In Progress", type: "started" };
const CLAUDE = "/opt/claude/2.1.319/claude";

type FetchScenario = { brain?: "stable" | "down"; release?: "released" | "already" | "already-own" | "already-closed" | "ended" | "unattributed" | "error" };
function stubFetch(s: FetchScenario, seq: string[]): { fetch: Fetch; calls: { url: string; body: string }[] } {
  const calls: { url: string; body: string }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    const resp = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/v1/brain")) {
      seq.push("brain");
      if (s.brain === "down") throw new Error("ECONNREFUSED");
      return resp(200, { tier: "stable" });
    }
    if (url.includes("/release")) {
      seq.push("release");
      const r = s.release ?? "released";
      if (r === "error") throw new Error("ETIMEDOUT");
      if (r === "unattributed") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: true, message: "retry shortly" });
      if (r === "ended") return resp(409, { code: "CLAIM_RELEASED", message: "the claim has ended" });
      // The brain's row for a claim already released names who released it and why: the runner's own reason when its
      // earlier release's answer was lost (`already-own`), board-sync's when the ticket closed (`already-closed`).
      const reason = (JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { reason?: string }).reason;
      const row = (why: string) => ({ id: "claim-1", issue: "SMD-9", piece: null, holder: "agent-runner", holderKind: "agent", label: "l", claimedAt: "t", renewedAt: null, expiresAt: "t", releasedAt: "t", releasedBy: "x", releasedByKind: "agent", releaseReason: why, state: "released" });
      if (r === "already-own") return resp(200, { outcome: "already_released", claim: row(String(reason)), message: r });
      if (r === "already-closed") return resp(200, { outcome: "already_released", claim: row("SMD-9 closed: Done"), message: r });
      return resp(200, { outcome: r === "already" ? "already_released" : "released", claim: null, message: r });
    }
    return resp(404, { message: `unrouted: ${url}` });
  };
  return { fetch, calls };
}

type GqlScenario = { state?: { name: string; type: string }; labels?: string[]; readFail?: "down" | "gone" | "renamed"; updateOk?: boolean; commentOk?: boolean; onUpdate?: () => void };
function stubGql(s: GqlScenario, seq: string[]): { gql: Gql; calls: { query: string; variables: Record<string, unknown> }[] } {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const gql: Gql = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<GqlResult<T>> => {
    calls.push({ query, variables });
    const data = (v: unknown): GqlResult<T> => ({ data: v as T, errors: [] });
    if (query.includes("workflowStates")) {
      const nodes = [{ id: "st-ip", name: "In Progress", type: "started" }, { id: "st-bl", name: "Backlog", type: "backlog" }].filter((n) => n.name === variables.name);
      return data({ workflowStates: { nodes } });
    }
    if (query.includes("state {")) {
      seq.push("read");
      if (s.readFail === "down") return { data: null, errors: [{ message: "Linear is down" }] };
      if (s.readFail === "gone") return { data: null, errors: [{ message: "Entity not found: Issue" }] };
      if (s.readFail === "renamed") return data({ issue: { identifier: "ENG-4", state: IN_PROGRESS, labelIds: [READY] } });
      return data({ issue: { identifier: variables.id, state: s.state ?? IN_PROGRESS, labelIds: s.labels ?? [READY, "other"] } });
    }
    if (query.includes("issue(id")) return data({ issue: { id: "uuid-1", labelIds: s.labels ?? [READY, "other"] } });
    if (query.includes("issueUpdate")) {
      s.onUpdate?.();
      const input = variables.input as { stateId?: string; labelIds?: string[] };
      seq.push(`update:${input.stateId ?? "-"}:${input.labelIds ? "labels" : "-"}`);
      return data({ issueUpdate: { success: s.updateOk ?? true } });
    }
    if (query.includes("commentCreate")) {
      seq.push("comment");
      return data({ commentCreate: { success: s.commentOk ?? true } });
    }
    return { data: null, errors: [{ message: `unrouted: ${query.slice(0, 40)}` }] };
  };
  return { gql, calls };
}

/** A process table stub: `procs` as listed; a target "alive" until it has taken `diesOn` (or SIGKILL); `refuse` refuses every signal. */
function stubProcs(procs: Proc[] | { problem: string }, o: { diesOn?: "SIGTERM" | "SIGKILL"; refuse?: boolean; self?: { pid: number; pgid: number } } = {}): { p: ProcessDeps; sent: string[] } {
  const sent: string[] = [];
  const dead = new Set<number>();
  const p: ProcessDeps = {
    list: () => procs,
    kill: (pid, signal) => {
      if (signal === 0) {
        if (dead.has(pid)) throw new Error("ESRCH");
        return;
      }
      if (o.refuse) throw new Error("EPERM");
      sent.push(`${signal} ${pid}`);
      if (signal === (o.diesOn ?? "SIGTERM") || signal === "SIGKILL") dead.add(pid);
    },
    sleep: async () => {},
    self: o.self ?? { pid: 100, pgid: 100 },
  };
  return { p, sent };
}

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, body: () => Promise<void> | void): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  const root = mkdtempSync(join(tmpdir(), "obr-reconcile-"));
  let n = 0;
  /** A fresh state and runner directory, and a record in it shaped by `shape`; `token` keeps the claim's token file. */
  const world = (shape: (r: RunRecord) => void, token = true): { state: string; runnerDir: string; dir: string; run: string } => {
    n++;
    const state = join(root, `s${n}`);
    const runnerDir = join(root, `r${n}`);
    mkdirSync(runnerDir, { recursive: true, mode: 0o700 });
    const rec = startRecord(state, { run: `run-${n}`, ticket: "SMD-9", base: "base0", branch: "agent/smd-9-fix-it" });
    const dir = runDir(state, rec.run);
    updateRecord(dir, (r) => { r.claimId = "claim-1"; shape(r); });
    if (token) writeToken(claimsDir(runnerDir), { id: "claim-1", token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
    return { state, runnerDir, dir, run: rec.run };
  };
  const deps = (w: { state: string; runnerDir: string }, f: FetchScenario = {}, g: GqlScenario = {}, procs: Proc[] | { problem: string } = [], po: Parameters<typeof stubProcs>[1] = {}) => {
    const seq: string[] = [];
    const sf = stubFetch(f, seq);
    const sg = stubGql(g, seq);
    const sp = stubProcs(procs, po);
    const d: ReconcileDeps = { state: w.state, runnerDir: w.runnerDir, claude: CLAUDE, fetch: sf.fetch, brainKey: `bk${"0".repeat(60)}`, cfg: CFG, gql: sg.gql, readyLabelId: READY, handedBackLabelId: HANDED, processes: sp.p, now: () => new Date("2026-12-02T00:00:00Z") };
    return { d, seq, fetchCalls: sf.calls, gqlCalls: sg.calls, sent: sp.sent };
  };
  const commentBody = (calls: { query: string; variables: Record<string, unknown> }[]): string => String((calls.find((c) => c.query.includes("commentCreate"))?.variables.input as { body?: string } | undefined)?.body ?? "");
  const comments = (calls: { query: string }[]): number => calls.filter((c) => c.query.includes("commentCreate")).length;
  const work = (r: RunRecord): void => { r.step = "work"; };
  const settled = (outcome: RunRecord["outcome"], owed: RunRecord["owed"] = [], more: (r: RunRecord) => void = () => {}) => (r: RunRecord): void => { r.step = "gate"; r.outcome = outcome; r.endedAt = "t"; r.owed = owed; more(r); };

  try {
    await section("what a record is", () => {
      const base = readRecord(world(() => {}).dir);
      ok(classify({ ...base, pr: 12, outcome: null }, "file") === "published", "a PR and no outcome: published, its PR the next cut's to read");
      ok(classify({ ...base, outcome: null, step: "publish" }, "file") === "publishing", "no outcome, no PR, at its publish, its claim held: it stopped during its publish");
      ok(classify({ ...base, outcome: null }, "file") === "died" && classify({ ...base, outcome: null }, "odd") === "died", "no outcome, its claim held (a token file, or something odd at its path): it died");
      ok(classify({ ...base, outcome: "work-failure", owed: [] }, "file") === "stranded", "an outcome, nothing owed, but its claim held: stranded before its hand-back");
      ok(classify({ ...base, outcome: "work-failure", owed: [{ kind: "release", why: "x", at: "t" }] }, "file") === "owed", "an outcome with its release owed: owed");
      ok(classify({ ...base, outcome: "work-failure", owed: [] }, "none") === "finished", "an outcome, nothing owed, no claim held: finished");
      ok(classify({ ...base, outcome: null, claimId: null }, "none") === "unclaimed", "no outcome and no claim: it stopped before it claimed");
      ok(classify({ ...base, outcome: null }, "none") === "released", "no outcome, its token gone: its claim was released");
    });

    await section("the leftover processes of dead runs: sessions by their command line, and what they started", () => {
      const runs = "/state/runs";
      const sess = (path = "/state/runs/r1/record/worker.settings.json"): string => `${CLAUDE} -p brief --settings ${path} --setting-sources user`;
      const procs: Proc[] = [
        { pid: 500, ppid: 1, pgid: 500, command: sess() },
        { pid: 501, ppid: 500, pgid: 500, command: "node helper" },
        { pid: 502, ppid: 500, pgid: 502, command: "/bin/zsh -c npm test" },
        { pid: 503, ppid: 502, pgid: 502, command: "npm test" },
        { pid: 504, ppid: 500, pgid: 77, command: "odd child" },
        { pid: 600, ppid: 1, pgid: 600, command: "less /state/runs/r1/record/record.json" },
        { pid: 601, ppid: 1, pgid: 601, command: "Editor --settings-sync /state/runs/r1/record.json" },
        { pid: 602, ppid: 1, pgid: 602, command: `${CLAUDE} --settings /Users/me/.claude/mine.json -p summarise /state/runs/r1/record/x` },
        { pid: 603, ppid: 1, pgid: 603, command: `/bin/zsh -c ${CLAUDE} -p x --settings /state/runs/r1/record/w.json` },
        { pid: 700, ppid: 1, pgid: 700, command: sess("/state/runs2/r1/record/w.json") },
        { pid: 701, ppid: 1, pgid: 701, command: "/other/claude -p x --settings /state/runs/r1/record/w.json" },
        { pid: 100, ppid: 1, pgid: 100, command: sess() },
        { pid: 1, ppid: 0, pgid: 1, command: sess() },
      ];
      const s = strayProcesses(procs, runs, CLAUDE, { pid: 100, pgid: 100 });
      ok(JSON.stringify([...s.groups].sort()) === "[500,502]", "a session's group, and the group a tool command it started leads (Claude Code gives each its own), are ended");
      ok(JSON.stringify(s.pids) === "[504]", "a descendant leading no group and outside the session's is ended alone");
      ok(![600, 601, 602, 603, 700, 701].some((p) => s.groups.includes(p) || s.pids.includes(p)), "a process reading a record, a --settings-sync, a person's own session naming a record, a shell wrapping a session, another state's runs and another Claude Code are never targets");
      ok(!s.groups.includes(100) && !s.groups.includes(1) && !s.pids.includes(1), "nor the runner itself, nor pid 1");
      const notLeader = strayProcesses([{ pid: 101, ppid: 1, pgid: 90, command: sess() }, { pid: 90, ppid: 1, pgid: 90, command: "x" }], runs, CLAUDE, { pid: 101, pgid: 90 });
      ok(notLeader.pids.length === 0 && notLeader.groups.length === 0, "the runner itself is never a target, even where it leads no group, nor its group");
      const childInSelf = strayProcesses([{ pid: 500, ppid: 1, pgid: 500, command: sess() }, { pid: 90, ppid: 500, pgid: 90, command: "x" }], runs, CLAUDE, { pid: 7, pgid: 90 });
      ok(!childInSelf.groups.includes(90) && childInSelf.groups.includes(500), "a descendant leading the runner's own group is never ended as a group");
      const real = join(root, "pin-real-claude");
      writeFileSync(real, "x");
      const link = join(root, "pin-link-claude");
      symlinkSync(real, link);
      const viaReal = strayProcesses([{ pid: 900, ppid: 1, pgid: 900, command: `${realpathSync(real)} --settings /state/runs/r1/record/w.json` }], runs, [link, realpathSync(link)], { pid: 100, pgid: 100 });
      ok(JSON.stringify(viaReal.groups) === "[900]", "a pin given as a link matches a session started by its real path, when both forms are given");
      ok(JSON.stringify(parsePs("  500   1  500 /claude --settings x\nnot a line\n 7 1 7 sh\n")) === JSON.stringify([{ pid: 500, ppid: 1, pgid: 500, command: "/claude --settings x" }, { pid: 7, ppid: 1, pgid: 7, command: "sh" }]), "ps's listing is read line by line, a line it can't read skipped");
    });

    await section("ending them: SIGTERM, a grace period, then SIGKILL for what's still there", async () => {
      const procs: Proc[] = [{ pid: 500, ppid: 1, pgid: 500, command: `${CLAUDE} --settings /s/runs/r1/record/w.json` }];
      const t = stubProcs(procs, { diesOn: "SIGTERM" });
      const r = await endStrays(t.p, "/s/runs", CLAUDE);
      ok(JSON.stringify(t.sent) === JSON.stringify(["SIGTERM -500"]) && JSON.stringify(r.ended) === JSON.stringify(["group 500"]), "a group that ends on SIGTERM gets nothing more");
      const k = stubProcs(procs, { diesOn: "SIGKILL" });
      await endStrays(k.p, "/s/runs", CLAUDE);
      ok(JSON.stringify(k.sent) === JSON.stringify(["SIGTERM -500", "SIGKILL -500"]), "one still there after the grace period is killed");
      const refused = await endStrays(stubProcs(procs, { refuse: true }).p, "/s/runs", CLAUDE);
      ok(refused.ended.length === 0 && JSON.stringify(refused.refused) === JSON.stringify(["group 500"]), "one that refuses every signal is said refused, never ended");
      const gone: ProcessDeps = { ...stubProcs(procs).p, kill: (pid, signal) => { if (signal === 0) throw new Error("ESRCH"); throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); } };
      const g = await endStrays(gone, "/s/runs", CLAUDE);
      ok(JSON.stringify(g.ended) === JSON.stringify(["group 500"]) && g.refused.length === 0, "one gone between the listing and the signal is ended, not refused (it holds no tick up)");
      const bad = await endStrays(stubProcs({ problem: "ps exited 1" }).p, "/s/runs", CLAUDE);
      ok(bad.problem === "ps exited 1" && bad.ended.length === 0, "a process table that can't be read is a problem, and nothing is signalled");
    });

    await section("a run that died holding its claim, its worker started: written ahead, then handed back as a work failure", async () => {
      const w = world(work);
      mkdirSync(clonePath(w.dir), { recursive: true });
      mkdirSync(reviewCheckout(w.dir), { recursive: true });
      let atFirstWrite: RunRecord | null = null;
      const t = deps(w, {}, { onUpdate: () => { atFirstWrite ??= readRecord(w.dir); } }, [{ pid: 500, ppid: 1, pgid: 500, command: `${CLAUDE} --settings ${runsDir(w.state)}/${w.run}/record/w.json` }]);
      const res = await reconcile(t.d);
      const rec = readRecord(w.dir);
      const first = atFirstWrite as RunRecord | null;
      ok(first !== null && first.outcome === "work-failure" && ["move", "label", "comment"].every((k) => first.owed.some((o) => o.kind === k)), "before its first Linear write, the record already holds its outcome and the hand-back owed");
      ok(rec.outcome === "work-failure" && rec.endedAt !== null && rec.died?.step === "work" && isFinished(rec), "settled a work failure, the step it reached kept, finished");
      ok(!existsSync(clonePath(w.dir)) && !existsSync(reviewCheckout(w.dir)), "its clone and review checkout are deleted");
      ok(!hasToken(claimsDir(w.runnerDir), "claim-1") && t.fetchCalls.some((c) => c.url.includes("/release") && c.body.includes("stopped without finishing")), "its claim released, saying why, and its token deleted");
      ok(t.seq.join(",") === "brain,release,read,update:st-bl:labels,comment", `release first, then one Linear write moving to Backlog and relabelling, then the comment (${t.seq.join(",")})`);
      const body = commentBody(t.gqlCalls);
      ok(body.includes("stopped without finishing") && body.includes("step `work`") && body.includes("The ticket is labelled for a person."), "the comment says it stopped at its step, and the ticket is labelled for a person");
      ok(t.sent.includes("SIGTERM -500") && res.ended.includes("group 500"), "its leftover session was ended first");
      ok(res.reports.length === 1 && res.reports[0].kind === "died" && res.reports[0].owed === 0, "reported as died, nothing owed");
    });

    await section("a pin given as a link still finds a session started by its real path", async () => {
      const w = world(work);
      const realPin = join(root, "pin2-real");
      writeFileSync(realPin, "x");
      const linkPin = join(root, "pin2-link");
      symlinkSync(realPin, linkPin);
      const t = deps(w, {}, {}, [{ pid: 910, ppid: 1, pgid: 910, command: `${realpathSync(realPin)} --settings ${realpathSync(runsDir(w.state))}/${w.run}/record/w.json` }]);
      t.d.claude = linkPin;
      await reconcile(t.d);
      ok(t.sent.includes("SIGTERM -910"), "the reconcile matches both forms of the pin and of the runs directory");
    });

    await section("a run that died before its worker started: an environment failure, its label kept", async () => {
      const w = world((r) => { r.step = "prepare"; });
      const t = deps(w);
      await reconcile(t.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "env-failure" && isFinished(rec), "settled an environment failure");
      ok(t.seq.includes("update:st-bl:-") && !t.seq.some((s) => s.endsWith(":labels")), "moved to Backlog only, no relabel");
      ok(commentBody(t.gqlCalls).includes("its label kept so a later run can take it"), "the comment says the label is kept for a later run");
    });

    await section("a dead run whose ticket a person moved or relabelled since: the comment says what was done", async () => {
      const moved = world((r) => { r.step = "review"; });
      const t = deps(moved, {}, { state: { name: "Todo", type: "unstarted" }, labels: ["other"] });
      await reconcile(t.d);
      const rec = readRecord(moved.dir);
      ok(!t.seq.some((s) => s.startsWith("update")) && rec.outcome === "work-failure" && isFinished(rec) && rec.handed === "left", "moved and relabelled since: no Linear write, the record settled, and it keeps that it left the ticket");
      const body = commentBody(t.gqlCalls);
      ok(body.includes("left it as it is") && !body.includes("labelled for a person"), "the comment says it left the ticket as it is, never that it labelled it");
      const unlabelled = world((r) => { r.step = "review"; });
      const t2 = deps(unlabelled, {}, { labels: ["other"] });
      await reconcile(t2.d);
      const body2 = commentBody(t2.gqlCalls);
      ok(t2.seq.includes("update:st-bl:-") && readRecord(unlabelled.dir).handed === "moved" && body2.includes("back in Backlog; its labels were left") && !body2.includes("labelled for a person"), "still In Progress but no longer labelled agent-ready: moved alone, and the comment says its labels were left");
    });

    await section("what couldn't be done is owed, and the next tick does it: one comment in all", async () => {
      const w = world((r) => { r.step = "gate"; });
      const t1 = deps(w, { brain: "down" }, { updateOk: false });
      await reconcile(t1.d);
      const rec1 = readRecord(w.dir);
      ok(rec1.outcome === "work-failure" && !isFinished(rec1) && hasToken(claimsDir(w.runnerDir), "claim-1"), "settled, its token kept, not finished");
      ok(["release", "move", "label"].every((k) => rec1.owed.some((o) => o.kind === k)) && rec1.owed.find((o) => o.kind === "release")?.reason?.includes("stopped without finishing") === true && rec1.owed.find((o) => o.kind === "move")?.to === "Backlog", "the release (with its reason), the move to Backlog and the relabel are owed");
      ok(commentBody(t1.gqlCalls).includes("couldn't yet move the ticket to Backlog"), "the comment says the hand-back is owed, not done");
      const t2 = deps(w);
      await reconcile(t2.d);
      const rec2 = readRecord(w.dir);
      ok(isFinished(rec2) && !hasToken(claimsDir(w.runnerDir), "claim-1") && t2.seq.filter((s) => s.startsWith("update")).length === 1 && comments(t2.gqlCalls) === 0, "the next tick releases, and moves and relabels in one write, and comments no more: finished");
      const t3 = deps(w);
      await reconcile(t3.d);
      ok(t3.seq.length === 0, "a finished record is never touched again");
    });

    await section("the claim's release, each answer, and a token that can't be trusted", async () => {
      for (const [answer, gone] of [["already", true], ["ended", true], ["unattributed", false], ["error", false]] as const) {
        const w = world(work);
        await reconcile(deps(w, { release: answer }).d);
        const rec = readRecord(w.dir);
        ok(hasToken(claimsDir(w.runnerDir), "claim-1") === !gone && rec.owed.some((o) => o.kind === "release") === !gone, `${answer}: ${gone ? "the claim is done with, its token deleted" : "the release is owed, the token kept"}`);
      }
      const linked = world(work, false);
      mkdirSync(claimsDir(linked.runnerDir), { recursive: true, mode: 0o700 });
      writeFileSync(join(linked.runnerDir, "elsewhere.json"), "{}");
      symlinkSync(join(linked.runnerDir, "elsewhere.json"), join(claimsDir(linked.runnerDir), "claim-1.json"));
      const tl = deps(linked);
      const rl = await reconcile(tl.d);
      ok(tokenState(claimsDir(linked.runnerDir), "claim-1") === "odd" && rl.reports[0].kind === "died" && readRecord(linked.dir).owed.some((o) => o.kind === "release") && !tl.seq.includes("release"), "a link at the token's path is never taken for a released claim: the run is handed back, its release owed, nothing sent");
      const other = world(work, false);
      mkdirSync(claimsDir(other.runnerDir), { recursive: true, mode: 0o700 });
      writeFileSync(join(claimsDir(other.runnerDir), "claim-1.json"), JSON.stringify({ id: "claim-2", token: `wc_${"b".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 }), { mode: 0o600 });
      const to = deps(other);
      await reconcile(to.d);
      ok(!to.seq.includes("release") && readRecord(other.dir).owed.some((o) => o.kind === "release"), "a token file holding another claim's token is never sent: the release stays owed");
    });

    await section("a claim the brain had already ended: the work may be someone else's, so its ticket is left alone", async () => {
      const w = world(work);
      const t = deps(w, { release: "ended" });
      const res = await reconcile(t.d);
      const rec = readRecord(w.dir);
      ok(t.seq.join(",") === "brain,release" && isFinished(rec) && !hasToken(claimsDir(w.runnerDir), "claim-1") && rec.notes.some((x) => x.includes("already been ended")) && res.reports[0].did.some((x) => x.includes("left as it is")), "a dead run whose claim was taken over (or whose ticket closed): no move, relabel or comment, and the record says why");
      const owing = world(settled("work-failure", [{ kind: "release", why: "x", at: "t", reason: "r" }, { kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }, { kind: "comment", why: "z", at: "t" }]));
      const to = deps(owing, { release: "ended" });
      await reconcile(to.d);
      ok(to.seq.join(",") === "brain,release" && isFinished(readRecord(owing.dir)), "an owed hand-back after an ended claim: dropped too");
    });

    await section("the runner's own earlier release, its answer lost, is its own: the hand-back goes on", async () => {
      const w = world(work);
      const t = deps(w, { release: "already-own" });
      await reconcile(t.d);
      ok(t.seq.join(",") === "brain,release,read,update:st-bl:labels,comment" && isFinished(readRecord(w.dir)) && !hasToken(claimsDir(w.runnerDir), "claim-1"), "already released with the runner's own reason: its release had landed, and the ticket is moved, relabelled and commented");
      const owing = world(settled("work-failure", [{ kind: "release", why: "x", at: "t", reason: "the run's own reason" }, { kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }, { kind: "comment", why: "z", at: "t" }]));
      const to = deps(owing, { release: "already-own" });
      await reconcile(to.d);
      ok(to.seq.includes("update:st-bl:labels") && to.seq.includes("comment") && isFinished(readRecord(owing.dir)), "an owed hand-back whose release had landed before a stop: finished, not dropped");
      const closed = world(work);
      const tc = deps(closed, { release: "already-closed" });
      await reconcile(tc.d);
      ok(tc.seq.join(",") === "brain,release" && isFinished(readRecord(closed.dir)), "already released by board-sync (the ticket closed): the hand-back dropped");
    });

    await section("a ticket already where the hand-back puts it: the runner's own write landed before a stop", async () => {
      const w = world(settled("work-failure", [{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }, { kind: "comment", why: "z", at: "t" }]), false);
      const t = deps(w, {}, { state: { name: "Backlog", type: "backlog" }, labels: [HANDED, "other"] });
      await reconcile(t.d);
      const rec = readRecord(w.dir);
      const body = commentBody(t.gqlCalls);
      ok(!t.seq.some((x) => x.startsWith("update")) && rec.handed === undefined && body.includes("The ticket is labelled for a person.") && !body.includes("Someone moved"), "no write, and the comment says it is handed back, never that a person moved it");
    });

    await section("while leftovers can't be ended, no dead run is handed back", async () => {
      const w = world(work);
      mkdirSync(clonePath(w.dir), { recursive: true });
      const t = deps(w, {}, {}, { problem: "ps exited 1" });
      const res = await reconcile(t.d);
      ok(readRecord(w.dir).outcome === null && existsSync(clonePath(w.dir)) && hasToken(claimsDir(w.runnerDir), "claim-1") && t.seq.length === 0 && res.ended[0].includes("couldn't be read"), "the process table unread: the dead run is left whole (clone, claim, record) for the next tick");
      const r2 = world(work);
      const t2 = deps(r2, {}, {}, [{ pid: 500, ppid: 1, pgid: 500, command: `${CLAUDE} --settings ${runsDir(r2.state)}/x/record/w.json` }], { refuse: true });
      await reconcile(t2.d);
      ok(readRecord(r2.dir).outcome === null && t2.seq.length === 0, "a leftover that refused every signal: likewise");
      const owing = world(settled("work-failure", [{ kind: "comment", why: "x", at: "t" }]), false);
      const t3 = deps(owing, {}, {}, { problem: "ps exited 1" });
      await reconcile(t3.d);
      ok(isFinished(readRecord(owing.dir)) && t3.seq.includes("comment"), "a settled run's owed steps are retried all the same");
    });

    await section("a run that died after passing its gate is handed back as a pass", async () => {
      const w = world((r) => { r.step = "gate"; r.gate = { pass: true, failed: [], ciCheckFiles: [] }; });
      const t = deps(w);
      await reconcile(t.d);
      ok(readRecord(w.dir).outcome === "passed" && t.seq.includes("update:st-bl:labels"), "settled passed, handed back for a person to publish from its bundle");
    });

    await section("a run that stopped during its publish is left for the published-run reconcile", async () => {
      const w = world((r) => { r.step = "publish"; });
      const t = deps(w);
      const res = await reconcile(t.d);
      ok(readRecord(w.dir).outcome === null && hasToken(claimsDir(w.runnerDir), "claim-1") && t.seq.length === 0 && res.reports[0].kind === "publishing", "nothing released, moved or said: its branch or PR may be on GitHub");
    });

    await section("a run settled before its hand-back began (its claim held, nothing owed): handed back as its outcome says", async () => {
      const failed = world(settled("work-failure"));
      const t = deps(failed);
      const res = await reconcile(t.d);
      ok(res.reports[0].kind === "stranded" && t.seq.join(",") === "brain,release,read,update:st-bl:labels,comment" && isFinished(readRecord(failed.dir)) && !hasToken(claimsDir(failed.runnerDir), "claim-1"), "a work failure: released, moved and relabelled in one write, commented, finished");
      ok(commentBody(t.gqlCalls).includes("The work could not be completed. The ticket is labelled for a person."), "its comment is the hand-back's own");
      const env = world(settled("env-failure"));
      const te = deps(env);
      await reconcile(te.d);
      ok(te.seq.includes("update:st-bl:-") && !te.seq.some((s) => s.endsWith(":labels")), "an environment failure: moved alone");
      const over = world(settled("handed-over"));
      const tov = deps(over);
      await reconcile(tov.d);
      ok(tov.seq.includes("update:-:labels"), "a hand-over: relabelled alone, its state left");
      const noop = world(settled("no-op"));
      const tn = deps(noop);
      await reconcile(tn.d);
      ok(tn.seq.join(",") === "brain,release" && isFinished(readRecord(noop.dir)), "a no-op (a closed ticket): released alone, nothing written to Linear");
    });

    await section("a record with no outcome but no claim to hand back", async () => {
      const unclaimed = world((r) => { r.claimId = null; r.step = "claim"; }, false);
      const t = deps(unclaimed);
      await reconcile(t.d);
      const rec = readRecord(unclaimed.dir);
      ok(rec.outcome === "no-op" && isFinished(rec) && t.seq.length === 0, "it stopped before claiming: settled no-op, nothing asked of the brain or Linear");
      const done = world((r) => { r.step = "gate"; r.gate = { pass: true, failed: [], ciCheckFiles: [] }; }, false);
      const t2 = deps(done, {}, { state: { name: "Backlog", type: "backlog" }, labels: [HANDED] });
      await reconcile(t2.d);
      const rec2 = readRecord(done.dir);
      ok(rec2.outcome === "passed" && isFinished(rec2) && !t2.seq.some((s) => s.startsWith("update")) && comments(t2.gqlCalls) === 0, "its claim already released and its ticket handed back (a pass from before this cut): settled passed, no write to Linear");
      const stuck = world((r) => { r.step = "review"; }, false);
      const t3 = deps(stuck);
      await reconcile(t3.d);
      ok(!t3.seq.some((x) => x.startsWith("update")) && comments(t3.gqlCalls) === 0 && isFinished(readRecord(stuck.dir)) && readRecord(stuck.dir).notes.some((x) => x.includes("can't be told")), "its claim released, how it ended unknown (a hand-over, a closed ticket and a failure look alike): settled with nothing written to Linear, said in its notes");
      const failedGate = world((r) => { r.step = "gate"; r.gate = { pass: false, failed: ["x"], ciCheckFiles: [] }; }, false);
      await reconcile(deps(failedGate, {}, { state: { name: "Backlog", type: "backlog" } }).d);
      ok(readRecord(failedGate.dir).outcome === "work-failure", "one that hadn't passed its gate settles a work failure");
    });

    await section("owed steps of a settled run, each guarded by the ticket as it is now", async () => {
      const owing = (owed: RunRecord["owed"]) => world(settled("work-failure", owed), false);
      const moveBack = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      const t1 = deps(moveBack, {}, { state: { name: "Todo", type: "unstarted" } });
      await reconcile(t1.d);
      const r1 = readRecord(moveBack.dir);
      ok(isFinished(r1) && !t1.seq.some((s) => s.startsWith("update")) && r1.notes.some((x) => x.includes("dropped") && x.includes("Todo")), "a move to Backlog of a ticket no longer In Progress is dropped, said in the notes");
      const renamed = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      const tr = deps(renamed, {}, { state: { name: "Doing", type: "started" } });
      await reconcile(tr.d);
      ok(!tr.seq.some((s) => s.startsWith("update")), "a started state of another name isn't In Progress: no move");
      const moveBack2 = owing([{ kind: "move", why: "x", at: "t" }]);
      const t1b = deps(moveBack2);
      await reconcile(t1b.d);
      ok(isFinished(readRecord(moveBack2.dir)) && t1b.seq.includes("update:st-bl:-"), "one still In Progress is moved (a move kept with no target is one to Backlog)");
      const label = owing([{ kind: "label", why: "x", at: "t" }]);
      const t2 = deps(label, {}, { labels: ["other"] });
      await reconcile(t2.d);
      ok(isFinished(readRecord(label.dir)) && !t2.seq.some((s) => s.startsWith("update")), "a relabel of a ticket no longer labelled agent-ready is dropped");
      const both = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }]);
      const tb = deps(both);
      await reconcile(tb.d);
      ok(JSON.stringify(tb.seq.filter((s) => s.startsWith("update"))) === JSON.stringify(["update:st-bl:labels"]) && isFinished(readRecord(both.dir)), "an owed move and relabel are one write, so a part can't land without the other");
      const bothFails = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }]);
      await reconcile(deps(bothFails, {}, { updateOk: false }).d);
      ok(readRecord(bothFails.dir).owed.map((o) => o.kind).sort().join() === "label,move", "and one that fails keeps both owed");
      const readFails = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      await reconcile(deps(readFails, {}, { readFail: "down" }).d);
      ok(readRecord(readFails.dir).owed.length === 1, "a ticket that can't be read keeps the step owed");
      for (const how of ["gone", "renamed"] as const) {
        const g = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "label", why: "y", at: "t" }]);
        const tg = deps(g, {}, { readFail: how });
        await reconcile(tg.d);
        const rg = readRecord(g.dir);
        ok(isFinished(rg) && rg.handed === "left" && !tg.seq.some((s) => s.startsWith("update")), `a ticket Linear has no more (${how === "gone" ? "deleted" : "moved to another team"}): its hand-back dropped, never retried forever`);
      }
      const typed = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      const tty = deps(typed, {}, { state: { name: "In Progress", type: "unstarted" } });
      await reconcile(tty.d);
      ok(!tty.seq.some((x) => x.startsWith("update")), "a state named In Progress of another type isn't the runner's In Progress: no move");
      const noToken = owing([{ kind: "release", why: "x", at: "t", reason: "r" }]);
      const tnt = deps(noToken);
      await reconcile(tnt.d);
      ok(isFinished(readRecord(noToken.dir)) && !tnt.seq.includes("release"), "an owed release whose token is gone had landed: dropped, nothing sent");
      const goneComment = owing([{ kind: "comment", why: "x", at: "t" }]);
      const tgc = deps(goneComment, {}, { commentOk: false, readFail: "gone" });
      await reconcile(tgc.d);
      const rgc = readRecord(goneComment.dir);
      ok(isFinished(rgc) && rgc.notes.some((x) => x.includes("owed comment") && x.includes("dropped")), "an owed comment on a ticket Linear has no more: dropped, never retried forever");
      const later = owing([{ kind: "publish", why: "x", at: "t" }, { kind: "capture", why: "y", at: "t" }]);
      const t3 = deps(later);
      await reconcile(t3.d);
      ok(readRecord(later.dir).owed.map((o) => o.kind).join() === "publish,capture" && t3.seq.length === 0, "an owed publish or capture stays owed, for later cuts");
      const reasoned = world(settled("work-failure", [{ kind: "release", why: "x", at: "t", reason: "the reason the run kept" }]));
      const trs = deps(reasoned);
      await reconcile(trs.d);
      ok(trs.fetchCalls.some((c) => c.url.includes("/release") && c.body.includes("the reason the run kept")), "an owed release goes with the reason its run kept");
    });

    await section("a published run's owed move to In Progress, guarded", async () => {
      const pub = (labels: string[], state: { name: string; type: string }) => {
        const w = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "move", why: "x", at: "t", to: "In Progress" }]; });
        return { w, t: deps(w, {}, { state, labels }) };
      };
      const a = pub([READY], { name: "Backlog", type: "backlog" });
      await reconcile(a.t.d);
      ok(a.t.seq.includes("update:st-ip:-") && readRecord(a.w.dir).owed.length === 0 && readRecord(a.w.dir).outcome === null, "in Backlog, still labelled agent-ready: moved to In Progress; the run stays open for its PR to be read");
      const b = pub([READY, HANDED], { name: "Backlog", type: "backlog" });
      await reconcile(b.t.d);
      ok(!b.t.seq.some((s) => s.startsWith("update")) && readRecord(b.w.dir).owed.length === 0, "labelled for a person since: dropped, so a person's hand-back isn't undone");
      const c = pub([READY], { name: "In Review", type: "started" });
      await reconcile(c.t.d);
      ok(!c.t.seq.some((s) => s.startsWith("update")), "started since: dropped");
      const dd = pub(["other"], { name: "Backlog", type: "backlog" });
      await reconcile(dd.t.d);
      ok(!dd.t.seq.some((s) => s.startsWith("update")), "no longer labelled agent-ready: dropped");
    });

    await section("an owed comment, rebuilt from the record in the runner's words", async () => {
      const over = world(settled("handed-over", [{ kind: "comment", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "precheck", final: true, acted: true, pushed: false, unsent: false }; }), false);
      const t = deps(over);
      await reconcile(t.d);
      const body = commentBody(t.gqlCalls);
      ok(isFinished(readRecord(over.dir)) && body.includes("passed the gate, but it was not published") && body.includes("changed since the run began") && body.includes("labelled the ticket for a person"), "a hand-over's comment says what stopped its publish, and that the ticket was relabelled");
      const overOwing = readRecord(world(settled("handed-over", [{ kind: "release", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "precheck", final: true, acted: true, pushed: false, unsent: false }; }), false).dir);
      ok(commentFor("/nonexistent", overOwing, "owner/name").includes("the release is owed, and retried"), "a hand-over's comment while its release is owed says so");
      const stillOwed = world(settled("work-failure", [{ kind: "label", why: "x", at: "t" }, { kind: "comment", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: true }; }), false);
      const t2 = deps(stillOwed, {}, { updateOk: false });
      await reconcile(t2.d);
      const body2 = commentBody(t2.gqlCalls);
      ok(body2.includes("the push couldn't start, so nothing reached GitHub") && body2.includes("couldn't yet move the ticket to Backlog") && readRecord(stillOwed.dir).owed.map((o) => o.kind).join() === "label", "said after the relabel was tried, so it says the relabel is still owed when it is");
      const lands = world(settled("work-failure", [{ kind: "comment", why: "x", at: "t" }, { kind: "label", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: true }; }), false);
      const t2b = deps(lands);
      await reconcile(t2b.d);
      ok(t2b.seq.join(",") === "read,update:-:labels,comment" && commentBody(t2b.gqlCalls).includes("The ticket is labelled for a person.") && isFinished(readRecord(lands.dir)), "the relabel is retried before the comment, whatever order they were owed in, and the comment then says it landed");
      const moveOwed = world(settled("work-failure", [{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "comment", why: "x", at: "t" }]), false);
      const tmo = deps(moveOwed, {}, { updateOk: false });
      await reconcile(tmo.d);
      ok(commentBody(tmo.gqlCalls).includes("couldn't yet move the ticket to Backlog"), "an owed move alone says so too");
      const published = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "comment", why: "x", at: "t" }]; });
      const t3 = deps(published);
      const res3 = await reconcile(t3.d);
      ok(commentBody(t3.gqlCalls).includes("[#77](https://github.com/owner/name/pull/77)") && readRecord(published.dir).outcome === null && res3.reports[0].kind === "published", "a published run's PR-link comment is retried; it stays open for its PR to be read");
      const passed = world(settled("passed", [{ kind: "comment", why: "x", at: "t" }]), false);
      const t4 = deps(passed);
      await reconcile(t4.d);
      ok(commentBody(t4.gqlCalls).includes("this run was not asked to publish"), "a pass's comment says it wasn't asked to publish");
      const died = readRecord(world((r) => { r.step = "review"; r.died = { step: "review", at: "t" }; r.outcome = "work-failure"; r.owed = [{ kind: "move", why: "x", at: "t", to: "Backlog" }]; }).dir);
      ok(commentFor("/nonexistent", died, "owner/name") === diedComment("/nonexistent", died) && diedComment("/nonexistent", died).includes("couldn't yet move the ticket to Backlog"), "a dead run's owed comment is its own, and says a hand-back still owed is owed");
      ok(diedComment("/nonexistent", { ...died, owed: [], handed: "left" }).includes("left it as it is"), "and one left as a person left it says so");
    });

    await section("a claim token no record names", async () => {
      const w = world(settled("passed"), false);
      writeToken(claimsDir(w.runnerDir), { id: "orphan-1", token: `wc_${"c".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const t = deps(w);
      const res = await reconcile(t.d);
      ok(t.seq.join(",") === "brain,release,read,update:st-bl:-,comment" && !hasToken(claimsDir(w.runnerDir), "orphan-1") && res.reports.some((p) => p.kind === "orphan" && p.ticket === "SMD-12"), `its claim is released first, then its ticket, still In Progress, goes back to Backlog (its label kept) with a comment (${t.seq.join(",")})`);
      const back = world(settled("passed"), false);
      writeToken(claimsDir(back.runnerDir), { id: "orphan-2", token: `wc_${"d".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const tb = deps(back, {}, { state: { name: "Backlog", type: "backlog" } });
      await reconcile(tb.d);
      ok(tb.seq.join(",") === "brain,release,read" && comments(tb.gqlCalls) === 0, "one whose ticket isn't In Progress: released alone, nothing said");
      const flaky = world(settled("passed"), false);
      writeToken(claimsDir(flaky.runnerDir), { id: "orphan-8", token: `wc_${"4".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const tf1 = deps(flaky, {}, { updateOk: false });
      await reconcile(tf1.d);
      ok(hasToken(claimsDir(flaky.runnerDir), "orphan-8") && tf1.seq.includes("release"), "its release landed but Linear refused the move: the token is kept, so the move isn't lost");
      const tf2 = deps(flaky, { release: "already-own" });
      await reconcile(tf2.d);
      ok(!hasToken(claimsDir(flaky.runnerDir), "orphan-8") && tf2.seq.includes("update:st-bl:-") && comments(tf2.gqlCalls) === 1, "the next tick finds its own release landed, moves the ticket, says so once, and drops the token");
      const taken = world(settled("passed"), false);
      writeToken(claimsDir(taken.runnerDir), { id: "orphan-4", token: `wc_${"f".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const tt = deps(taken, { release: "ended" });
      await reconcile(tt.d);
      ok(tt.seq.join(",") === "brain,release" && !hasToken(claimsDir(taken.runnerDir), "orphan-4"), "one the brain had already ended (taken over, or its ticket closed): its token dropped, its ticket never touched");
      const strays = world(settled("passed"), false);
      writeToken(claimsDir(strays.runnerDir), { id: "orphan-5", token: `wc_${"1".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      writeFileSync(join(runsDir(strays.state), ".DS_Store"), "x");
      mkdirSync(join(runsDir(strays.state), "run-no-record-yet"), { recursive: true });
      const ts = deps(strays);
      await reconcile(ts.d);
      ok(!hasToken(claimsDir(strays.runnerDir), "orphan-5"), "a stray file, or a run directory with no record yet, doesn't stop the sweep");
      const elsewhere = { state: join(root, "no-such-state"), runnerDir: join(root, "orphan-runner") };
      mkdirSync(elsewhere.runnerDir, { recursive: true, mode: 0o700 });
      writeToken(claimsDir(elsewhere.runnerDir), { id: "orphan-6", token: `wc_${"2".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const te = deps(elsewhere);
      await reconcile(te.d);
      ok(hasToken(claimsDir(elsewhere.runnerDir), "orphan-6") && te.seq.length === 0, "no runs directory at all (a runner whose records live elsewhere): no token is taken for an orphan");
      if (process.getuid?.() !== 0) {
        const locked = world(settled("passed"), false);
        writeToken(claimsDir(locked.runnerDir), { id: "orphan-7", token: `wc_${"3".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
        chmodSync(runsDir(locked.state), 0o000);
        const tlk = deps(locked);
        await reconcile(tlk.d);
        chmodSync(runsDir(locked.state), 0o700);
        ok(hasToken(claimsDir(locked.runnerDir), "orphan-7") && tlk.seq.length === 0, "a runs directory that can't be read: no token is taken for an orphan (a published run's claim among them)");
      }
      const blind = world(settled("passed"), false);
      writeToken(claimsDir(blind.runnerDir), { id: "orphan-3", token: `wc_${"e".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      mkdirSync(join(runsDir(blind.state), "run-garbled"), { recursive: true });
      writeFileSync(recordFile(join(runsDir(blind.state), "run-garbled")), "{ not json");
      const tbl = deps(blind);
      await reconcile(tbl.d);
      ok(hasToken(claimsDir(blind.runnerDir), "orphan-3") && !tbl.seq.includes("release"), "while a record can't be read (it may name that claim), no token is taken for an orphan");
    });

    await section("what is read and what is skipped; it never throws", async () => {
      const w = world(settled("passed"), false);
      const t = deps(w);
      const bad = join(runsDir(w.state), "run-garbled");
      mkdirSync(bad, { recursive: true });
      writeFileSync(recordFile(bad), "{ not json");
      const odd = join(runsDir(w.state), "run-odd");
      mkdirSync(odd, { recursive: true });
      writeFileSync(recordFile(odd), JSON.stringify({ run: "run-odd", ticket: "SMD-9", outcome: "work-failure", claimId: "claim-1", pr: null, step: "work", sessions: [] }));
      const res = await reconcile(t.d);
      ok(res.reports.length === 0 && t.seq.length === 0, "a finished record is skipped");
      ok(res.unreadable.some((u) => u.startsWith("run-garbled")) && res.unreadable.some((u) => u.startsWith("run-odd")), "a record that can't be read, or isn't one the runner writes (no owed list), is reported, not fatal");
      const lines = reconcileLines({ reports: [{ run: "r", ticket: "SMD-9", kind: "died", did: ["released its claim"], owed: 1 }], unreadable: ["x: bad"], ended: ["group 5"] });
      ok(lines.join("\n") === "a leftover session: group 5\na run record couldn't be read: x: bad\nr (SMD-9, died): released its claim; 1 step(s) still owed", "the tick's log lines");
    });

    await section("a clone that can't be deleted doesn't keep a dead run open; one that can be, is", async () => {
      const w = world(work);
      const t = deps(w);
      t.d.removeWorkTrees = () => "its clone couldn't be deleted (EPERM), so it is left in the run's directory";
      const res = await reconcile(t.d);
      ok(isFinished(readRecord(w.dir)) && res.reports[0].did.some((x) => x.includes("couldn't be deleted")), "the run is handed back and settled all the same, the clone left and said so");
      const ro = join(root, "readonly-run");
      mkdirSync(join(clonePath(ro), "locked"), { recursive: true });
      writeFileSync(join(clonePath(ro), "locked", "f.txt"), "x");
      chmodSync(join(clonePath(ro), "locked"), 0o555);
      const problem = removeWorkTrees(ro);
      ok(problem === null && !existsSync(clonePath(ro)), `a clone holding a directory it can't write in is deleted once write access is given back${problem ? `: ${problem}` : ""}`);
      if (process.platform === "darwin") {
        const dir = join(root, "flagged-run");
        const locked = join(clonePath(dir), "sub", "locked.txt");
        const append = join(clonePath(dir), "sub", "append.txt");
        mkdirSync(join(clonePath(dir), "sub"), { recursive: true });
        writeFileSync(locked, "x");
        writeFileSync(append, "y");
        Bun.spawnSync(["/usr/bin/chflags", "uchg", locked]);
        Bun.spawnSync(["/usr/bin/chflags", "uappnd", append]);
        const p2 = removeWorkTrees(dir);
        ok(p2 === null && !existsSync(clonePath(dir)), `a clone holding an immutable file and an append-only one is deleted once their flags are cleared (macOS)${p2 ? `: ${p2}` : ""}`);
      } else console.log("  - the user flags are macOS's: that case runs there");
    });
  } finally {
    Bun.spawnSync(["/bin/chmod", "-R", "u+w", root]);
    if (process.platform === "darwin") Bun.spawnSync(["/usr/bin/chflags", "-R", "nouchg,nouappnd", root]);
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? "FAILED" : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/reconcile-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
