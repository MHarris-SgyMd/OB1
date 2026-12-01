/**
 * reconcile-check.ts — the offline self-check of step 0's reconcile (reconcile.ts, SMD-4087 cut 3b-3a), with no key and
 * no network. CI runs it (`bun scripts/agent-runner/reconcile-check.ts --self-check`). It writes real run records and
 * token files in a temp state directory and drives the reconcile over a stubbed fetch (the brain check, the release),
 * a stubbed GraphQL client (the ticket's state and labels, the moves, the comment) and a stubbed process table.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir, hasToken, writeToken } from "./claims.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql, GqlResult } from "../../db/linear-api.ts";
import { classify, commentFor, diedComment, endStrays, parsePs, reconcile, reconcileLines, removeWorkTrees, strayProcesses, type Proc, type ProcessDeps, type ReconcileDeps } from "./reconcile.ts";
import { clonePath, isFinished, readRecord, recordFile, reviewCheckout, runDir, runsDir, startRecord, updateRecord, type RunRecord } from "./record.ts";

const READY = "label-ready";
const HANDED = "label-handed-back";
const CFG = { team: "SMD", repo: "owner/name", restUrl: "http://127.0.0.1:8010/api" } as unknown as Config;
const IN_PROGRESS = { name: "In Progress", type: "started" };

type FetchScenario = { brain?: "stable" | "down"; release?: "released" | "already" | "ended" | "unattributed" | "error" };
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
      return resp(200, { outcome: r === "already" ? "already_released" : "released", claim: null, message: r });
    }
    return resp(404, { message: `unrouted: ${url}` });
  };
  return { fetch, calls };
}

type GqlScenario = { state?: { name: string; type: string }; labels?: string[]; readFail?: boolean; updateOk?: boolean; commentOk?: boolean };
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
      if (s.readFail) return { data: null, errors: [{ message: "Linear is down" }] };
      return data({ issue: { identifier: variables.id, state: s.state ?? IN_PROGRESS, labelIds: s.labels ?? [READY, "other"] } });
    }
    if (query.includes("issue(id")) return data({ issue: { id: "uuid-1", labelIds: s.labels ?? [READY, "other"] } });
    if (query.includes("issueUpdate")) {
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

/** A process table stub: `procs` as listed, a group or pid "alive" until it has had `diesOn` (SIGTERM, or only SIGKILL). */
function stubProcs(procs: Proc[] | { problem: string }, diesOn: "SIGTERM" | "SIGKILL" = "SIGTERM"): { p: ProcessDeps; sent: string[] } {
  const sent: string[] = [];
  const dead = new Set<number>();
  const p: ProcessDeps = {
    list: () => procs,
    kill: (pid, signal) => {
      if (signal === 0) {
        if (dead.has(pid)) throw new Error("ESRCH");
        return;
      }
      sent.push(`${signal} ${pid}`);
      if (signal === diesOn || signal === "SIGKILL") dead.add(pid);
    },
    sleep: async () => {},
    self: { pid: 100, pgid: 100 },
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
  const deps = (w: { state: string; runnerDir: string }, f: FetchScenario = {}, g: GqlScenario = {}, procs: Proc[] | { problem: string } = []) => {
    const seq: string[] = [];
    const sf = stubFetch(f, seq);
    const sg = stubGql(g, seq);
    const sp = stubProcs(procs);
    const d: ReconcileDeps = { state: w.state, runnerDir: w.runnerDir, fetch: sf.fetch, brainKey: `bk${"0".repeat(60)}`, cfg: CFG, gql: sg.gql, readyLabelId: READY, handedBackLabelId: HANDED, processes: sp.p, now: () => new Date("2026-12-02T00:00:00Z") };
    return { d, seq, fetchCalls: sf.calls, gqlCalls: sg.calls, sent: sp.sent };
  };
  const commentBody = (calls: { query: string; variables: Record<string, unknown> }[]): string => String((calls.find((c) => c.query.includes("commentCreate"))?.variables.input as { body?: string } | undefined)?.body ?? "");

  try {
    await section("what an open record is", () => {
      const base = readRecord(world(() => {}).dir);
      ok(classify({ ...base, pr: 12, outcome: null }, true) === "published", "a PR and no outcome: published, its PR the next cut's to read");
      ok(classify({ ...base, outcome: "work-failure", owed: [{ kind: "comment", why: "x", at: "t" }] }, true) === "owed", "an outcome with steps owed: owed");
      ok(classify({ ...base, outcome: null, claimId: null }, false) === "unclaimed", "no outcome and no claim: it stopped before it claimed");
      ok(classify({ ...base, outcome: null }, true) === "died", "no outcome, its claim's token kept: it died holding its claim");
      ok(classify({ ...base, outcome: null }, false) === "released", "no outcome, its token gone: its claim was released, so its hand-back had begun");
    });

    await section("the leftover sessions of dead runs, found by their run directory", () => {
      const runs = "/state/runs";
      const procs: Proc[] = [
        { pid: 500, pgid: 500, command: "/claude/bin --settings /state/runs/r1/record/worker.settings.json -p x" },
        { pid: 501, pgid: 500, command: "bash -c sleep 9" },
        { pid: 600, pgid: 77, command: "/claude/bin --settings /state/runs/r2/record/review.settings.json" },
        { pid: 700, pgid: 700, command: "less /state/runs/r1/record/record.json" },
        { pid: 800, pgid: 800, command: "/claude/bin --settings /other/runs/r9/record/w.json" },
        { pid: 100, pgid: 100, command: "bun live-run.ts --settings /state/runs/self" },
      ];
      const s = strayProcesses(procs, runs, { pid: 100, pgid: 100 });
      ok(JSON.stringify(s.groups) === "[500]", "a session leading its own group is ended as a group (its children with it)");
      ok(JSON.stringify(s.pids) === "[600]", "a session that isn't its group's leader is ended alone, never its group");
      ok(!s.groups.includes(700) && !s.pids.includes(700), "a process that only names a record (a person reading it) is never a target: it carries no --settings");
      ok(!s.groups.includes(800) && !s.pids.includes(800) && !s.groups.includes(100) && !s.pids.includes(100), "another state's runs, and the runner itself, never are");
      const notLeader = strayProcesses([{ pid: 101, pgid: 90, command: "bun x --settings /state/runs/r1/record/w.json" }], runs, { pid: 101, pgid: 90 });
      ok(notLeader.pids.length === 0 && notLeader.groups.length === 0, "the runner itself is never a target, even where it leads no group");
      ok(JSON.stringify(parsePs("  500   500 /claude --settings x\nnot a line\n 7 7 sh\n")) === JSON.stringify([{ pid: 500, pgid: 500, command: "/claude --settings x" }, { pid: 7, pgid: 7, command: "sh" }]), "ps's listing is read line by line, a line it can't read skipped");
    });

    await section("ending them: SIGTERM, a grace period, then SIGKILL for what's still there", async () => {
      const procs: Proc[] = [{ pid: 500, pgid: 500, command: "c --settings /s/runs/r1/record/w.json" }];
      const t = stubProcs(procs, "SIGTERM");
      const r = await endStrays(t.p, "/s/runs");
      ok(JSON.stringify(t.sent) === JSON.stringify(["SIGTERM -500"]) && JSON.stringify(r.ended) === JSON.stringify(["group 500"]), "a group that ends on SIGTERM gets nothing more");
      const k = stubProcs(procs, "SIGKILL");
      await endStrays(k.p, "/s/runs");
      ok(JSON.stringify(k.sent) === JSON.stringify(["SIGTERM -500", "SIGKILL -500"]), "one still there after the grace period is killed");
      const bad = await endStrays(stubProcs({ problem: "ps exited 1" }).p, "/s/runs");
      ok(bad.problem === "ps exited 1" && bad.ended.length === 0, "a process table that can't be read is a problem, and nothing is signalled");
    });

    await section("a run that died holding its claim, its worker started: handed back as a work failure", async () => {
      const w = world((r) => { r.step = "work"; r.sessions = [{ role: "worker", turns: 3, costUsd: 1, ended: "result" }]; });
      mkdirSync(clonePath(w.dir), { recursive: true });
      mkdirSync(reviewCheckout(w.dir), { recursive: true });
      const t = deps(w, {}, {}, [{ pid: 500, pgid: 500, command: `c --settings ${runsDir(w.state)}/${w.run}/record/w.json` }]);
      const res = await reconcile(t.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "work-failure" && rec.endedAt !== null && rec.died?.step === "work" && isFinished(rec), "settled a work failure, the step it reached kept, finished");
      ok(!existsSync(clonePath(w.dir)) && !existsSync(reviewCheckout(w.dir)), "its clone and review checkout are deleted");
      ok(!hasToken(claimsDir(w.runnerDir), "claim-1") && t.fetchCalls.some((c) => c.url.includes("/release") && c.body.includes("stopped without finishing")), "its claim released, saying why, and its token deleted");
      ok(t.seq.join(",") === "brain,release,read,update:st-bl:labels,comment", `release first, then one Linear write moving to Backlog and relabelling, then the comment (${t.seq.join(",")})`);
      const body = commentBody(t.gqlCalls);
      ok(body.includes("stopped without finishing") && body.includes("step `work`") && body.includes("labelled for a person"), "the comment says it stopped at its step, and the ticket is labelled for a person");
      ok(t.sent.includes("SIGTERM -500") && res.ended.includes("group 500"), "its leftover session was ended first");
      ok(res.reports.length === 1 && res.reports[0].kind === "died" && res.reports[0].owed === 0, "reported as died, nothing owed");
    });

    await section("a clone that can't be deleted doesn't keep a dead run open", async () => {
      const w = world((r) => { r.step = "work"; });
      const t = deps(w);
      t.d.removeWorkTrees = () => "its clone couldn't be deleted (EPERM), so it is left in the run's directory";
      const res = await reconcile(t.d);
      ok(isFinished(readRecord(w.dir)) && res.reports[0].did.some((x) => x.includes("couldn't be deleted")), "the run is handed back and settled all the same, the clone left and said so");
    });

    await section("removeWorkTrees clears a user flag the agent set, then deletes (macOS)", () => {
      if (process.platform !== "darwin") {
        console.log("  - not macOS: the flags are macOS's, so this is run there");
        return;
      }
      const dir = join(root, "flagged-run");
      const locked = join(clonePath(dir), "sub", "locked.txt");
      mkdirSync(join(clonePath(dir), "sub"), { recursive: true });
      writeFileSync(locked, "x");
      Bun.spawnSync(["/usr/bin/chflags", "uchg", locked]);
      const problem = removeWorkTrees(dir);
      ok(problem === null && !existsSync(clonePath(dir)), `a clone holding an immutable file is deleted once its flags are cleared${problem ? `: ${problem}` : ""}`);
    });

    await section("a run that died before its worker started: an environment failure, its label kept", async () => {
      const w = world((r) => { r.step = "prepare"; });
      const t = deps(w);
      await reconcile(t.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "env-failure" && isFinished(rec), "settled an environment failure");
      ok(t.seq.includes("update:st-bl:-"), "moved to Backlog only, no relabel");
      ok(commentBody(t.gqlCalls).includes("the label is kept"), "the comment says the label is kept for a later run");
    });

    await section("a dead run whose ticket a person moved since: left as they left it", async () => {
      const w = world((r) => { r.step = "review"; });
      const t = deps(w, {}, { state: { name: "Todo", type: "unstarted" }, labels: ["other"] });
      const res = await reconcile(t.d);
      const rec = readRecord(w.dir);
      ok(!t.seq.some((s) => s.startsWith("update")) && rec.outcome === "work-failure" && isFinished(rec), "no Linear write, the record settled all the same");
      ok(res.reports[0].did.some((x) => x.includes("left SMD-9 as it is")), "and the report says it left the ticket as it was");
      const body = commentBody(t.gqlCalls);
      ok(body.includes("left it as it is") && !body.includes("labelled for a person") && rec.died?.left === true, "the comment says so, never that the ticket is labelled for a person, and the record keeps it for an owed comment");
    });

    await section("what couldn't be done is owed, and the next tick does it", async () => {
      const w = world((r) => { r.step = "gate"; r.sessions = [{ role: "worker", turns: 1, costUsd: 1, ended: "result" }]; });
      const t1 = deps(w, { brain: "down" }, { updateOk: false });
      await reconcile(t1.d);
      const rec1 = readRecord(w.dir);
      ok(rec1.outcome === "work-failure" && !isFinished(rec1) && hasToken(claimsDir(w.runnerDir), "claim-1"), "settled, its token kept, not finished");
      ok(["release", "move", "label"].every((k) => rec1.owed.some((o) => o.kind === k)) && rec1.owed.find((o) => o.kind === "release")?.reason?.includes("stopped without finishing") === true && rec1.owed.find((o) => o.kind === "move")?.to === "Backlog", "the release (with its reason), the move to Backlog and the relabel are owed");
      ok(commentBody(t1.gqlCalls).includes("couldn't yet move the ticket to Backlog"), "the comment says the hand-back is owed, not done");
      const t2 = deps(w);
      await reconcile(t2.d);
      const rec2 = readRecord(w.dir);
      ok(isFinished(rec2) && !hasToken(claimsDir(w.runnerDir), "claim-1") && t2.seq.filter((s) => s.startsWith("update")).length === 2 && !t2.seq.includes("comment"), "the next tick releases, moves and relabels, and comments no more: finished");
      const t3 = deps(w);
      await reconcile(t3.d);
      ok(t3.seq.length === 0, "a finished record is never touched again");
    });

    await section("the claim's release, each answer", async () => {
      for (const [answer, gone] of [["already", true], ["ended", true], ["unattributed", false], ["error", false]] as const) {
        const w = world((r) => { r.step = "work"; });
        await reconcile(deps(w, { release: answer }).d);
        const rec = readRecord(w.dir);
        ok(hasToken(claimsDir(w.runnerDir), "claim-1") === !gone && rec.owed.some((o) => o.kind === "release") === !gone, `${answer}: ${gone ? "the claim is done with, its token deleted" : "the release is owed, the token kept"}`);
      }
    });

    await section("a record with no outcome but no claim to hand back", async () => {
      const unclaimed = world((r) => { r.claimId = null; r.step = "claim"; }, false);
      const t = deps(unclaimed);
      await reconcile(t.d);
      const rec = readRecord(unclaimed.dir);
      ok(rec.outcome === "no-op" && isFinished(rec) && t.seq.length === 0, "it stopped before claiming: settled no-op, nothing asked of the brain or Linear");
      const released = world((r) => { r.step = "gate"; r.gate = { pass: true, failed: [], ciCheckFiles: [] }; }, false);
      const t2 = deps(released);
      await reconcile(t2.d);
      const rec2 = readRecord(released.dir);
      ok(rec2.outcome === "passed" && isFinished(rec2) && t2.seq.length === 0 && rec2.notes.some((x) => x.includes("hand-back had begun")), "its claim already released (a pass from before this cut): settled passed, with no write to Linear again");
      const failedGate = world((r) => { r.step = "gate"; r.gate = { pass: false, failed: ["x"], ciCheckFiles: [] }; }, false);
      await reconcile(deps(failedGate).d);
      ok(readRecord(failedGate.dir).outcome === "work-failure", "one that hadn't passed its gate settles a work failure");
    });

    await section("owed steps of a settled run, each guarded by the ticket as it is now", async () => {
      const owing = (owed: RunRecord["owed"], shape: (r: RunRecord) => void = () => {}) => world((r) => { r.step = "publish"; r.outcome = "work-failure"; r.endedAt = "t"; r.owed = owed; shape(r); }, false);
      const moveBack = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      const t1 = deps(moveBack, {}, { state: { name: "Todo", type: "unstarted" } });
      await reconcile(t1.d);
      const r1 = readRecord(moveBack.dir);
      ok(isFinished(r1) && !t1.seq.some((s) => s.startsWith("update")) && r1.notes.some((x) => x.includes("dropped") && x.includes("Todo")), "a move to Backlog of a ticket no longer In Progress is dropped, said in the notes");
      const moveBack2 = owing([{ kind: "move", why: "x", at: "t" }]);
      const t1b = deps(moveBack2);
      await reconcile(t1b.d);
      ok(isFinished(readRecord(moveBack2.dir)) && t1b.seq.includes("update:st-bl:-"), "one still In Progress is moved (a move kept with no target is one to Backlog)");
      const label = owing([{ kind: "label", why: "x", at: "t" }]);
      const t2 = deps(label, {}, { labels: ["other"] });
      await reconcile(t2.d);
      ok(isFinished(readRecord(label.dir)) && !t2.seq.some((s) => s.startsWith("update")), "a relabel of a ticket no longer labelled agent-ready is dropped");
      const label2 = owing([{ kind: "label", why: "x", at: "t" }]);
      const t2b = deps(label2);
      await reconcile(t2b.d);
      ok(isFinished(readRecord(label2.dir)) && t2b.seq.includes("update:-:labels"), "one still labelled is relabelled, its state untouched");
      const readFails = owing([{ kind: "move", why: "x", at: "t", to: "Backlog" }]);
      await reconcile(deps(readFails, {}, { readFail: true }).d);
      ok(readRecord(readFails.dir).owed.length === 1, "a ticket that can't be read keeps the step owed");
      const later = owing([{ kind: "publish", why: "x", at: "t" }, { kind: "capture", why: "y", at: "t" }]);
      const t3 = deps(later);
      await reconcile(t3.d);
      ok(readRecord(later.dir).owed.map((o) => o.kind).join() === "publish,capture" && t3.seq.length === 0, "an owed publish or capture stays owed, for later cuts");
    });

    await section("an owed comment, rebuilt from the record in the runner's words", async () => {
      const over = world((r) => { r.step = "publish"; r.outcome = "handed-over"; r.endedAt = "t"; r.stop = { step: "precheck", final: true, acted: true, pushed: false, unsent: false }; r.owed = [{ kind: "comment", why: "x", at: "t" }]; }, false);
      const t = deps(over);
      await reconcile(t.d);
      const body = commentBody(t.gqlCalls);
      ok(isFinished(readRecord(over.dir)) && body.includes("passed the gate, but it was not published") && body.includes("changed since the run began") && body.includes("labelled the ticket for a person"), "a hand-over's comment says what stopped its publish, and that the ticket was relabelled");
      const stillOwed = world((r) => { r.step = "publish"; r.outcome = "work-failure"; r.endedAt = "t"; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: true }; r.owed = [{ kind: "label", why: "x", at: "t" }, { kind: "comment", why: "x", at: "t" }]; }, false);
      const t2 = deps(stillOwed, {}, { updateOk: false });
      await reconcile(t2.d);
      const body2 = commentBody(t2.gqlCalls);
      ok(body2.includes("the push couldn't start, so nothing reached GitHub") && body2.includes("couldn't yet move the ticket to Backlog") && readRecord(stillOwed.dir).owed.map((o) => o.kind).join() === "label", "said after the relabel was tried, so it says the relabel is still owed when it is");
      const lands = world((r) => { r.step = "publish"; r.outcome = "work-failure"; r.endedAt = "t"; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: true }; r.owed = [{ kind: "comment", why: "x", at: "t" }, { kind: "label", why: "x", at: "t" }]; }, false);
      const t2b = deps(lands);
      await reconcile(t2b.d);
      const body2b = commentBody(t2b.gqlCalls);
      ok(t2b.seq.join(",") === "read,update:-:labels,comment" && body2b.includes("The ticket is labelled for a person.") && !body2b.includes("couldn't yet") && isFinished(readRecord(lands.dir)), "the relabel is retried before the comment, whatever order they were owed in, and the comment then says it landed");
      const published = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "comment", why: "x", at: "t" }, { kind: "move", why: "x", at: "t", to: "In Progress" }]; });
      const t3 = deps(published, {}, { state: { name: "Backlog", type: "backlog" } });
      const res3 = await reconcile(t3.d);
      const r3 = readRecord(published.dir);
      ok(commentBody(t3.gqlCalls).includes("[#77](https://github.com/owner/name/pull/77)") && t3.seq.includes("update:st-ip:-") && r3.owed.length === 0 && r3.outcome === null && res3.reports[0].kind === "published", "a published run's PR-link comment and its move to In Progress are retried; it stays open for its PR to be read");
      const passed = world((r) => { r.step = "gate"; r.outcome = "passed"; r.endedAt = "t"; r.owed = [{ kind: "comment", why: "x", at: "t" }]; }, false);
      const t4 = deps(passed);
      await reconcile(t4.d);
      ok(commentBody(t4.gqlCalls).includes("this run was not asked to publish"), "a pass's comment says it wasn't asked to publish");
      const died = readRecord(world((r) => { r.step = "publish"; r.died = { step: "publish", at: "t" }; r.outcome = "work-failure"; }).dir);
      const said = commentFor("/nonexistent", died, "owner/name");
      ok(said.includes("may have pushed branch `agent/smd-9-fix-it`") && said === diedComment("/nonexistent", died, "done") && commentFor("/nonexistent", { ...died, died: { step: "publish", at: "t", left: true } }, "owner/name").includes("left it as it is"), "a dead run's owed comment is its own, and one that died at its publish says its branch may be on GitHub");
    });

    await section("what is read and what is skipped", async () => {
      const w = world((r) => { r.outcome = "passed"; r.endedAt = "t"; }, false);
      const t = deps(w);
      const bad = join(runsDir(w.state), "run-garbled");
      mkdirSync(bad, { recursive: true });
      writeFileSync(recordFile(bad), "{ not json");
      const res = await reconcile(t.d);
      ok(res.reports.length === 0 && t.seq.length === 0, "a finished record is skipped");
      ok(res.unreadable.some((u) => u.startsWith("run-garbled")), "a record that can't be read is reported, not fatal");
      const lines = reconcileLines({ reports: [{ run: "r", ticket: "SMD-9", kind: "died", did: ["released its claim"], owed: 1 }], unreadable: ["x: bad"], ended: ["group 5"] });
      ok(lines.join("\n") === "ended a leftover session: group 5\na run record couldn't be read: x: bad\nr (SMD-9, died): released its claim; 1 step(s) still owed", "the tick's log lines");
    });
  } finally {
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
