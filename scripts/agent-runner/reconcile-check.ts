/**
 * reconcile-check.ts — the offline self-check of step 0's reconcile (reconcile.ts, SMD-4087 cut 3b-3a), with no key and
 * no network. CI runs it (`bun scripts/agent-runner/reconcile-check.ts --self-check`). It writes real run records and
 * token files in a temp state directory and drives the reconcile over a stubbed fetch (the brain check, the release),
 * a stubbed GraphQL client (the ticket's state and labels, the moves, the comment) and a stubbed process table. No
 * real signal is ever sent. A published run's PR (cut 3b-3b) is read from a stubbed GitHub: merged, closed, handed
 * over, still open (the renewal, and CI's result said once), and a run that stopped during its publish. A run's
 * report kept beside its record (SMD-4091 PR 2) has a section of its own: when it is written, and the read of GitHub for it.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir, hasToken, readToken, tokenState, writeToken } from "./claims.ts";
import type { Config, Fetch } from "./facts.ts";
import type { Gql, GqlResult } from "../../db/linear-api.ts";
import { classify, commentFor, dirKind, diedComment, endStrays, parsePs, PUBLISH_STALL_GAP_HOURS, PUBLISH_STALL_HOURS, PUBLISH_TRIES, FOLD_READ, MACHINE_LINES, REPORT_READ_HOURS, differLines, machineLines, reconcile as reconcileOnce, reconcileLines, removeWorkTrees, strayProcesses, type Proc, type ProcessDeps, type PublishedGitHub, type ReconcileDeps } from "./reconcile.ts";
import type { LivePublish } from "./live.ts";
import type { PublishInput, PublishResult } from "./publish.ts";
import { ticketNow } from "./board.ts";
import { loadPackagedForCheck, startedAgainWithFlags } from "./install.ts";
import { FOLD_MAX_EVENTS, besideClassify, impliedEvents, type Fold } from "./run-events.ts";
import { isPublished } from "./rework-reads.ts";
import { readReading } from "./reading.ts";
import { SESSION_UNENDED, clonePath, isFinished, prBodyFile, readRecord, recordFile, reportFile, reviewCheckout, readRounds, roundPushOf, runDir, runsDir, startRecord, updateRecord, type RunRecord } from "./record.ts";
import { keepReading, type ReportGitHub } from "./report.ts";

const READY = "label-ready";
const HANDED = "label-handed-back";
const CFG = { team: "SMD", repo: "owner/name", restUrl: "http://127.0.0.1:8010/api" } as unknown as Config;
const IN_PROGRESS = { name: "In Progress", type: "started" };
const CLAUDE = "/opt/claude/2.1.319/claude";

type FetchScenario = {
  brain?: "stable" | "down";
  /** Run when a release, or a renewal, reaches the brain, before its answer reaches the runner (review pass 3: a record write failing just then). */
  onRelease?: () => void;
  onRenew?: () => void;
  release?: "released" | "already" | "already-own" | "already-closed" | "ended" | "unattributed" | "unattributed-final" | "refused" | "notfound" | "error";
  /** The renewal's answer (cut 3b-3b): renewed, renewed on a closed ticket, revived with another claim made meanwhile or with those unreadable, ended (by board-sync on a closed ticket), the work claimed, the registry unable to attribute the key, a refusal of the key (CLAIM_NOT_YOURS), no such claim, or a broken transport. */
  renew?: "renewed" | "closed" | "revived" | "unreadable" | "ended" | "ended-closed" | "claimed" | "unattributed" | "refused" | "notfound" | "error";
  /** The ticket's claims, listed (cut 3b-3b review passes 1-5): the run's own and an older one, another made after the lease's end, a list that fails, the other behind a second page, another without the run's own, or the run's own released with its record's reason or another's. */
  list?: "own" | "other" | "fail" | "paged" | "noown" | "released-own" | "released-other";
};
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
    if (url.includes("/renew")) {
      seq.push("renew");
      s.onRenew?.();
      const r = s.renew ?? "renewed";
      const row = { id: "claim-1", issue: "SMD-9", piece: null, holder: "agent-runner", holderKind: "agent", label: "l", claimedAt: "t", renewedAt: "t", expiresAt: "2026-12-09T00:00:00.000Z", releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, state: "live" };
      if (r === "error") throw new Error("ETIMEDOUT");
      if (r === "refused") return resp(403, { code: "CLAIM_NOT_YOURS", message: "not your claim" });
      if (r === "notfound") return resp(404, { code: "CLAIM_NOT_FOUND", message: "no such claim" });
      if (r === "unattributed") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: true, message: "retry shortly" });
      if (r === "ended" || r === "ended-closed") return resp(409, { code: "CLAIM_RELEASED", ticketClosed: r === "ended-closed", message: "the claim has ended" });
      if (r === "claimed") return resp(409, { code: "WORK_CLAIMED", heldBy: [{ id: "claim-2", holder: "someone", holderKind: "agent", ownKey: false, expiresAt: "t" }], message: "held" });
      if (r === "closed") return resp(200, { claim: row, ticketClosed: { status: "Done", statusType: "completed" } });
      if (r === "revived") return resp(200, { claim: row, lapsed: { at: "t0", claimedSince: [{ id: "claim-2", holder: "someone", holderKind: "agent", ownKey: false, expiresAt: "t" }], moreSince: 0 } });
      if (r === "unreadable") return resp(200, { claim: row, lapsed: { at: "t0", claimedSince: null, moreSince: 0 } });
      return resp(200, { claim: row });
    }
    if (url.includes("/v1/claims?")) {
      seq.push("list");
      if (s.list === "fail") return resp(500, { message: "boom" });
      const c = (id: string, claimedAt: string, renewedAt: string | null) => ({ id, issue: "SMD-9", piece: null, holder: id === "claim-1" ? "agent-runner" : "someone", holderKind: "agent", label: "l", claimedAt, renewedAt, expiresAt: "2026-12-09T00:00:00Z", releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, state: "live" });
      // `released-own` / `released-other`: the runner's claim released, with the reason its record owes or another.
      if (s.list === "released-own" || s.list === "released-other") return resp(200, { claims: [{ ...c("claim-1", "2026-11-01T00:00:00Z", null), releasedAt: "2026-11-02T00:00:00Z", releasedBy: s.list === "released-own" ? "agent-runner" : "board-sync", releaseReason: s.list === "released-own" ? "agent-runner run x" : "SMD-9 closed: Done", state: "released" }], truncated: false, cursor: null });
      // `noown`: another claim, and not the runner's own (a listing that lost it).
      if (s.list === "noown") return resp(200, { claims: [c("claim-2", "2026-10-01T00:00:00Z", null)], truncated: false, cursor: null });
      // `paged`: the other claim on a second page, behind a cursor.
      if (s.list === "paged") return url.includes("after=") ? resp(200, { claims: [c("claim-2", "2026-11-20T00:00:00Z", null)], truncated: false, cursor: null }) : resp(200, { claims: [c("claim-1", "2026-11-01T00:00:00Z", null)], truncated: true, cursor: "next-page" });
      const claims = [c("claim-1", "2026-11-01T00:00:00Z", "2026-12-02T00:00:00Z"), ...(s.list === "other" ? [c("claim-2", "2026-11-20T00:00:00Z", null)] : [c("claim-0", "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z")])];
      return resp(200, { claims, truncated: false, cursor: null });
    }
    if (url.includes("/release")) {
      seq.push("release");
      s.onRelease?.();
      const r = s.release ?? "released";
      if (r === "error") throw new Error("ETIMEDOUT");
      if (r === "unattributed") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: true, message: "retry shortly" });
      if (r === "unattributed-final") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: false, message: "an operator must act" });
      if (r === "refused") return resp(403, { code: "CLAIM_NOT_YOURS", message: "not your claim" });
      if (r === "notfound") return resp(404, { code: "CLAIM_NOT_FOUND", message: "no such claim" });
      if (r === "ended") return resp(409, { code: "CLAIM_RELEASED", message: "the claim has ended" });
      // The brain's row for a claim already released names who released it and why: the runner's own reason when its
      // earlier release's answer was lost (`already-own`), board-sync's when the ticket closed (`already-closed`).
      const reason = (JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { reason?: string }).reason;
      const row = (why: string, by: string, kind: string) => ({ id: "claim-1", issue: "SMD-9", piece: null, holder: "agent-runner", holderKind: "agent", label: "l", claimedAt: "t", renewedAt: null, expiresAt: "t", releasedAt: "t", releasedBy: by, releasedByKind: kind, releaseReason: why, state: "released" });
      if (r === "already-own") return resp(200, { outcome: "already_released", claim: row(String(reason), "agent-runner", "agent"), message: r });
      if (r === "already-closed") return resp(200, { outcome: "already_released", claim: row("SMD-9 closed: Done", "board-sync", "operator"), message: r });
      return resp(200, { outcome: r === "already" ? "already_released" : "released", claim: null, message: r });
    }
    return resp(404, { message: `unrouted: ${url}` });
  };
  return { fetch, calls };
}

type GqlScenario = { state?: { name: string; type: string }; labels?: string[]; readFail?: "down" | "gone" | "renamed"; updateOk?: boolean; commentOk?: boolean; onUpdate?: () => void; assignee?: string | null; delegate?: string | null };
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
      const who = (name: string | null | undefined) => (name === undefined || name === null ? null : { id: `u-${name}`, name });
      return data({ issue: { identifier: variables.id, state: s.state ?? IN_PROGRESS, labelIds: s.labels ?? [READY, "other"], assignee: who(s.assignee), delegate: who(s.delegate) } });
    }
    // The assignee is answered only when the scenario names one (null for no one), as Linear answers board.ts's read.
    if (query.includes("issue(id")) return data({ issue: { id: "uuid-1", labelIds: s.labels ?? [READY, "other"], ...("assignee" in s ? { assignee: s.assignee ? { id: `u-${s.assignee}` } : null } : {}) } });
    if (query.includes("issueUpdate")) {
      s.onUpdate?.();
      const input = variables.input as { stateId?: string; labelIds?: string[]; assigneeId?: string | null };
      seq.push(`update:${input.stateId ?? "-"}:${input.labelIds ? "labels" : "-"}`);
      if ("assigneeId" in input) seq.push(`assignee:${input.assigneeId === null ? "none" : String(input.assigneeId)}`);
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

/** A GitHub stub for published runs (cut 3b-3b): the run's PR, its reviews, the App's PRs from its branch, CI, and the branch's deletion. */
type GhScenario = {
  pr?: "open" | "merged" | "closed" | "fail";
  /** The PR's state at each read in turn, after which `pr` (cut 3b-3b review pass 1: a PR merged between two reads). */
  prSeq?: ("open" | "merged" | "closed")[];
  /** The open PRs based on the branch, or a read that fails. */
  based?: readonly number[] | "fail";
  head?: string;
  by?: readonly string[];
  reviewsFail?: boolean;
  ci?: { finished: boolean; runs: number; failed: string[] } | "fail";
  prs?: readonly { number: number; url: string; createdAt: string | null }[] | "fail";
  del?: "deleted" | "gone" | "left" | "fail";
  /** The PR's commits (SMD-5327 PR 2a: a round's unsettled push), as their ids, or a read that fails; `more` when GitHub listed as many as it lists. */
  commits?: { shas: readonly string[]; more?: boolean } | "fail";
};
const PR_HEAD = "c".repeat(40);
function stubGh(s: GhScenario, seq: string[]): { gh: PublishedGitHub; deletes: { branch: string; expect: string }[] } {
  const deletes: { branch: string; expect: string }[] = [];
  const gh: PublishedGitHub = {
    pr: async (n) => {
      seq.push(`gh:pr ${n}`);
      const state = s.prSeq?.shift() ?? s.pr;
      return state === "fail" ? { ok: false, detail: "GitHub answered 502" } : { ok: true, state: state ?? "open", head: s.head ?? PR_HEAD };
    },
    basedOn: async () => {
      seq.push("gh:based");
      return s.based === "fail" ? { ok: false, detail: "GitHub answered 500" } : { ok: true, prs: [...(s.based ?? [])] };
    },
    prsFrom: async () => {
      seq.push("gh:prsFrom");
      return s.prs === "fail" ? { ok: false, detail: "GitHub answered 403 (rate limit)" } : { ok: true, prs: [...(s.prs ?? [])] };
    },
    commits: async () => {
      seq.push("gh:commits");
      return s.commits === "fail" ? { ok: false, detail: "GitHub answered 502" } : { ok: true, commits: (s.commits?.shas ?? [s.head ?? PR_HEAD]).map((sha) => ({ sha, parents: 1 })), more: s.commits?.more === true };
    },
    changesRequested: async () => {
      seq.push("gh:reviews");
      return s.reviewsFail ? { ok: false, detail: "GitHub answered 500" } : { ok: true, by: [...(s.by ?? [])] };
    },
    ci: async () => {
      seq.push("gh:ci");
      return s.ci === "fail" ? { ok: false, detail: "GitHub answered 500" } : { ok: true, ...(s.ci ?? { finished: false, runs: 1, failed: [] }) };
    },
    deleteBranch: async (branch, expect) => {
      seq.push("gh:delete");
      deletes.push({ branch, expect });
      const d = s.del ?? "deleted";
      if (d === "fail") return { ok: false, detail: "GitHub answered 502" };
      if (d === "left") return { ok: false, left: true, detail: `${branch} is at abc now: someone pushed to it` };
      return { ok: true, was: d };
    },
  };
  return { gh, deletes };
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
  // The machine loads only in a process started with the runner's flags: started without them, as CI starts it, this
  // check starts itself again with them, and gives that start's exit.
  const restarted = startedAgainWithFlags();
  if (restarted !== null) return restarted;
  // The run's machine, loaded as the runner loads a file that imports a package, for the fold step 0 makes beside
  // `classify`.
  const machine = await loadPackagedForCheck<{ project: Fold }>("run-machine.ts");
  /**
   * Every reconcile of this check is given the run's machine, and what it made of the records is kept: how many
   * reconciles, how many records folded, and each difference's line. The last row holds the
   * differences to the seven made on purpose. `reconcile` below is the counted one, which every row calls;
   * `reconcileOnce` is the function itself, for a row that makes a difference on purpose and must stay out of that
   * count (the section on the machine beside step 0 calls it, through `acted`).
   */
  const beside = { reconciles: 0, folded: 0, differ: [] as string[] };
  const reconcile = async (d: ReconcileDeps): Promise<Awaited<ReturnType<typeof reconcileOnce>>> => {
    const res = await reconcileOnce(d);
    beside.reconciles++;
    beside.folded += res.machine?.folded ?? 0;
    beside.differ.push(...differLines(res));
    return res;
  };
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
    // A run reaches its publish only after a gate that passed (run.ts): a record shaped at its publish gets that
    // verdict here, unless the shape gave one of its own, so the run's machine reads it as a record a run wrote.
    updateRecord(dir, (r) => { r.claimId = "claim-1"; shape(r); if (r.step === "publish" && r.gate === null) r.gate = { pass: true, failed: [], ciCheckFiles: [] }; });
    if (token) writeToken(claimsDir(runnerDir), { id: "claim-1", token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
    return { state, runnerDir, dir, run: rec.run };
  };
  const deps = (w: { state: string; runnerDir: string }, f: FetchScenario = {}, g: GqlScenario = {}, procs: Proc[] | { problem: string } = [], po: Parameters<typeof stubProcs>[1] = {}, gs: GhScenario | null = null) => {
    const seq: string[] = [];
    const sf = stubFetch(f, seq);
    const sg = stubGql(g, seq);
    const sp = stubProcs(procs, po);
    const sh = gs === null ? null : stubGh(gs, seq);
    const d: ReconcileDeps = { state: w.state, runnerDir: w.runnerDir, claude: CLAUDE, fetch: sf.fetch, brainKey: `bk${"0".repeat(60)}`, cfg: CFG, gql: sg.gql, readyLabelId: READY, handedBackLabelId: HANDED, processes: sp.p, now: () => new Date("2026-12-02T00:00:00Z"), ...(sh ? { github: sh.gh } : {}), ...(machine.ok ? { fold: machine.module.project } : {}) };
    return { d, seq, fetchCalls: sf.calls, gqlCalls: sg.calls, sent: sp.sent, deletes: sh?.deletes ?? [] };
  };
  /** The deps for a run that reached its publish step (published, stopped during it, or its publish owed): `deps` with an empty process table and a stubbed GitHub (its head `PR_HEAD` unless `gs` says another). */
  const pubDeps = (w: { state: string; runnerDir: string }, f: FetchScenario = {}, g: GqlScenario = {}, gs: GhScenario = {}) => deps(w, f, g, [], {}, gs);
  const commentBody = (calls: { query: string; variables: Record<string, unknown> }[]): string => String((calls.find((c) => c.query.includes("commentCreate"))?.variables.input as { body?: string } | undefined)?.body ?? "");
  const comments = (calls: { query: string }[]): number => calls.filter((c) => c.query.includes("commentCreate")).length;
  const updates = (seq: string[]): string[] => seq.filter((x) => x.startsWith("update:"));
  /** The lease a renewal asked for, read from its body; undefined with no renewal sent. */
  const renewLease = (calls: { url: string; body: string }[]): number | undefined => (JSON.parse(calls.find((c) => c.url.includes("/renew"))?.body ?? "{}") as { lease_seconds?: number }).lease_seconds;
  /** Every comment's body, in the order sent (`commentBody` is the first's). */
  const commentBodies = (calls: { query: string; variables: Record<string, unknown> }[]): string[] => calls.filter((c) => c.query.includes("commentCreate")).map((c) => String((c.variables.input as { body?: string }).body));
  const work = (r: RunRecord): void => { r.step = "work"; };
  const settled = (outcome: RunRecord["outcome"], owed: RunRecord["owed"] = [], more: (r: RunRecord) => void = () => {}) => (r: RunRecord): void => { r.step = "gate"; r.outcome = outcome; r.endedAt = "t"; r.owed = owed; more(r); };
  /** A settled run with its whole hand-back owed and no token file: a record from before the token was kept, or one a person deleted. */
  const legacy = () => world(settled("work-failure", [{ kind: "release", why: "r", at: "t", reason: "agent-runner run x" }, { kind: "move", why: "m", at: "t", to: "Backlog" }, { kind: "label", why: "l", at: "t" }, { kind: "comment", why: "c", at: "t" }]), false);

  try {
    await section("what a record is", () => {
      const base = readRecord(world(() => {}).dir);
      ok(classify({ ...base, pr: 12, outcome: null }, "file") === "published", "a PR and no outcome: published, its PR the next cut's to read");
      ok(classify({ ...base, outcome: null, step: "publish" }, "file") === "publishing", "no outcome, no PR, at its publish, its claim held: it stopped during its publish");
      ok(classify({ ...base, outcome: null }, "file") === "died" && classify({ ...base, outcome: null }, "odd") === "died", "no outcome, its claim held (a token file, or something odd at its path): it died");
      ok(classify({ ...base, outcome: "work-failure", owed: [] }, "file") === "stranded", "an outcome, nothing owed, but its claim held: stranded before its hand-back");
      ok(classify({ ...base, outcome: "work-failure", owed: [{ kind: "release", why: "x", at: "t" }] }, "file") === "owed", "an outcome with its release owed: owed");
      ok(classify({ ...base, outcome: "work-failure", owed: [] }, "none") === "finished", "an outcome, nothing owed, no claim held: finished");
      ok(classify({ ...base, outcome: "work-failure", claimEnd: "released", owed: [{ kind: "move", why: "m", at: "t", to: "Backlog" }] }, "file") === "owed", "a record that says how its claim ended, a token still beside it: owed, never taken for a hand-back not begun");
      ok(classify({ ...base, outcome: null, claimId: null }, "none") === "unclaimed", "no outcome and no claim: it stopped before it claimed");
      ok(classify({ ...base, outcome: null }, "none") === "released", "no outcome, its token gone: its claim was released");
      // A rework round's own record (SMD-5327 PR 2a): read as a round first, whatever else it holds; settled with
      // nothing owed, finished.
      const ROUND = { n: 1, published: "run-0", pr: 12, claimId: "claim-1", startHead: "c".repeat(40), main: null, merged: null };
      ok((["file", "none", "odd"] as const).every((t) => classify({ ...base, outcome: null, claimId: null, round: ROUND }, t) === "round" && classify({ ...base, outcome: null, pr: 12, round: ROUND }, t) === "round"), "a round's record with no outcome: a round, never published, died or released, whatever the token and even with a PR written in it");
      ok(classify({ ...base, outcome: "work-failure", claimId: null, round: ROUND }, "none") === "finished", "a round's record settled with nothing owed: finished");
      const nulled = { ...base, pr: 12, outcome: null, round: null as unknown as undefined };
      ok(classify(nulled, "file") === "published" && isPublished(nulled), "a `round` of null, as unset fields are written, is no round: a published run reads as one (review pass 3)");
      ok(classify({ ...base, outcome: "work-failure", owed: [], round: ROUND }, "file") === "finished", "a settled round's record naming a claim whose token is there: finished, never stranded, so no release of the published run's claim is owed (review pass 2)");
      // rework-reads.ts reads "published" without importing this file (an import cycle through report.ts): the two agree (SMD-5325).
      const shapes = [{ pr: 12, outcome: null }, { pr: null, outcome: null }, { pr: 12, outcome: "work-failure" }, { pr: null, outcome: "passed" }, { pr: 12, outcome: null, claimId: null }, { pr: 12, outcome: null, step: "publish" }, { pr: null, outcome: null, step: "publish" }, { pr: null, outcome: null, claimId: null, round: ROUND }, { pr: 12, outcome: null, round: ROUND }, { pr: null, outcome: "work-failure", claimId: null, round: ROUND }];
      ok(shapes.every((sh) => (["file", "none", "odd"] as const).every((t) => { const r = { ...base, ...sh } as typeof base; return isPublished(r) === (classify(r, t) === "published"); })), "rework-reads.ts isPublished answers as classify's published, whatever the token (SMD-5325)");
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
      // SMD-5000 PR 2a: `agent-ready` is not asked, so a ticket moved since, its label off, is still labelled for a
      // person (the move left alone), as board.ts handBack relabels.
      ok(t.seq.includes("update:-:labels") && !t.seq.some((s) => s.includes("st-bl")) && rec.outcome === "work-failure" && isFinished(rec) && rec.handed === "labelled", "moved since, unlabelled: no move, relabelled for a person, the record settled, and it keeps that it labelled the ticket alone");
      const body = commentBody(t.gqlCalls);
      ok(body.includes("labelled for a person") && !body.includes("back in Backlog"), "the comment says it labelled the ticket, never that it moved it");
      const unlabelled = world((r) => { r.step = "review"; });
      const t2 = deps(unlabelled, {}, { labels: ["other"] });
      await reconcile(t2.d);
      const body2 = commentBody(t2.gqlCalls);
      ok(t2.seq.includes("update:st-bl:labels") && readRecord(unlabelled.dir).handed === undefined && body2.includes("labelled for a person") && !body2.includes("its labels were left"), "still In Progress, not labelled agent-ready (a ticket taken on an approval alone, SMD-5000 PR 2a): moved and relabelled whole (a whole write keeps no handed), as the live hand-back does");
    });

    await section("what couldn't be done is owed, and the next tick does it: one comment in all", async () => {
      const w = world((r) => { r.step = "gate"; });
      const t1 = deps(w, { brain: "down" });
      await reconcile(t1.d);
      const rec1 = readRecord(w.dir);
      ok(rec1.outcome === "work-failure" && !isFinished(rec1) && hasToken(claimsDir(w.runnerDir), "claim-1"), "settled, its token kept, not finished");
      ok(["release", "move", "label", "comment"].every((k) => rec1.owed.some((o) => o.kind === k)) && rec1.owed.find((o) => o.kind === "release")?.reason?.includes("stopped without finishing") === true && rec1.owed.find((o) => o.kind === "move")?.to === "Backlog", "the release (with its reason), the move to Backlog, the relabel and the comment are owed");
      ok(t1.seq.filter((s) => s.startsWith("update")).length === 0 && comments(t1.gqlCalls) === 0, "while its release is owed, nothing is written to Linear: whether the claim is still the runner's to hand back is known only once it lands");
      const t2 = deps(w, {}, { updateOk: false });
      await reconcile(t2.d);
      const rec2 = readRecord(w.dir);
      ok(!hasToken(claimsDir(w.runnerDir), "claim-1") && rec2.owed.some((o) => o.kind === "move") && commentBody(t2.gqlCalls).includes("couldn't yet move the ticket to Backlog"), "once released, a Linear write that fails is owed, and the comment says so");
      const t3 = deps(w);
      await reconcile(t3.d);
      ok(isFinished(readRecord(w.dir)) && t3.seq.filter((s) => s.startsWith("update")).length === 1 && comments(t3.gqlCalls) === 0, "the next tick moves and relabels in one write, and comments no more: finished");
      const t4 = deps(w);
      await reconcile(t4.d);
      ok(t4.seq.length === 0, "a finished record is never touched again");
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
      ok(tokenState(claimsDir(linked.runnerDir), "claim-1") === "odd" && rl.reports[0].kind === "died" && readRecord(linked.dir).owed.some((o) => o.kind === "release") && !tl.seq.includes("release") && tl.seq.includes("update:st-bl:labels") && comments(tl.gqlCalls) === 1, "a link at the token's path is never taken for a released claim: its release owed until a person acts, nothing sent, and the run handed back meanwhile");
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

    await section("a claim already released: by the runner itself, its answer lost, the hand-back goes on; by board-sync, it is dropped", async () => {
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
      ok(readRecord(w.dir).outcome === null && hasToken(claimsDir(w.runnerDir), "claim-1") && t.seq.join() === "brain,renew" && res.reports[0].kind === "publishing", "without GitHub: nothing released, moved or said, its branch or PR may be on GitHub; its claim renewed meanwhile (cut 3b-3d review pass 1)");
      ok(readToken(claimsDir(w.runnerDir), "claim-1").lease_seconds === 86400, "a run with no PR keeps its day's lease: only an open PR's is raised to a week (cut 3b-3d review pass 3)");
      const pw = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "move", why: "x", at: "t", to: "In Progress" }, { kind: "comment", why: "x", at: "t", about: "pr-link" }]; });
      const pt = deps(pw, {}, { state: { name: "Backlog", type: "backlog" }, labels: [READY] });
      const pres = await reconcile(pt.d);
      ok(pt.seq.join() === "brain,renew" && comments(pt.gqlCalls) === 0 && readRecord(pw.dir).owed.length === 2 && pres.reports[0].kind === "published", "a published run without GitHub: its PR unread, so nothing is written to the ticket (not its move, not its link), its claim renewed meanwhile (cut 3b-3d review pass 1)");
      ok(readToken(claimsDir(pw.runnerDir), "claim-1").lease_seconds === 604800 && renewLease(pt.fetchCalls) === 604800, "and its token's day lease raised to a week, its PR being open, the renewal made with it (cut 3b-3d review pass 2)");
      const pc = world((r) => { r.step = "publish"; r.pr = 77; });
      await reconcile(deps(pc, { renew: "closed" }).d);
      ok(readRecord(pc.dir).claimLost?.why === "The ticket closed while its PR was open" && readRecord(pc.dir).claimLost?.closed === true, "a published run's claim lost to the ticket's closing, held without GitHub: said as closed while its PR was open (cut 3b-3d review pass 2)");
    });

    await section("a run settled before its hand-back began (its claim held, nothing owed): handed back as its outcome says", async () => {
      const failure = world(settled("work-failure"));
      const t = deps(failure);
      const res = await reconcile(t.d);
      ok(res.reports[0].kind === "stranded" && t.seq.join(",") === "brain,release,read,update:st-bl:labels,comment" && isFinished(readRecord(failure.dir)) && !hasToken(claimsDir(failure.runnerDir), "claim-1"), "a work failure: released, moved and relabelled in one write, commented, finished");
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
      const unclaimed = world((r) => { r.claimId = null; }, false);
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
      const toBacklog: RunRecord["owed"][number] = { kind: "move", why: "x", at: "t", to: "Backlog" };
      const relabel: RunRecord["owed"][number] = { kind: "label", why: "y", at: "t" };
      const moveBack = owing([toBacklog]);
      const t1 = deps(moveBack, {}, { state: { name: "Todo", type: "unstarted" } });
      await reconcile(t1.d);
      const r1 = readRecord(moveBack.dir);
      ok(isFinished(r1) && !t1.seq.some((s) => s.startsWith("update")) && r1.notes.some((x) => x.includes("dropped") && x.includes("Todo")), "a move to Backlog of a ticket no longer In Progress is dropped, said in the notes");
      const renamed = owing([toBacklog]);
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
      ok(isFinished(readRecord(label.dir)) && t2.seq.includes("update:-:labels"), "a relabel owed of a ticket not labelled agent-ready is made all the same (SMD-5000 PR 2a: the label is not asked)");
      const handedAlready = owing([{ kind: "label", why: "x", at: "t" }]);
      const t2h = deps(handedAlready, {}, { labels: [HANDED] });
      await reconcile(t2h.d);
      ok(isFinished(readRecord(handedAlready.dir)) && !t2h.seq.some((s) => s.startsWith("update")), "a relabel owed of a ticket already labelled for a person is done: no write");
      const both = owing([toBacklog, relabel]);
      const tb = deps(both);
      await reconcile(tb.d);
      ok(JSON.stringify(tb.seq.filter((s) => s.startsWith("update"))) === JSON.stringify(["update:st-bl:labels"]) && isFinished(readRecord(both.dir)), "an owed move and relabel are one write, so a part can't land without the other");
      const bothFails = owing([toBacklog, relabel]);
      await reconcile(deps(bothFails, {}, { updateOk: false }).d);
      ok(readRecord(bothFails.dir).owed.map((o) => o.kind).sort().join() === "label,move", "and one that fails keeps both owed");
      const readFails = owing([toBacklog]);
      await reconcile(deps(readFails, {}, { readFail: "down" }).d);
      ok(readRecord(readFails.dir).owed.length === 1, "a ticket that can't be read keeps the step owed");
      for (const how of ["gone", "renamed"] as const) {
        const g = owing([toBacklog, relabel]);
        const tg = deps(g, {}, { readFail: how });
        await reconcile(tg.d);
        const rg = readRecord(g.dir);
        ok(isFinished(rg) && rg.handed === "left" && !tg.seq.some((s) => s.startsWith("update")), `a ticket Linear has no more (${how === "gone" ? "deleted" : "moved to another team"}): its hand-back dropped, never retried forever`);
      }
      const typed = owing([toBacklog]);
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
      const pub = (labels: string[], state: { name: string; type: string }, more: Partial<GqlScenario> = {}) => {
        const w = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "move", why: "x", at: "t", to: "In Progress" }]; });
        return { w, t: pubDeps(w, {}, { state, labels, ...more }, { pr: "open" }) };
      };
      const a = pub([READY], { name: "Backlog", type: "backlog" });
      await reconcile(a.t.d);
      ok(a.t.seq.includes("update:st-ip:-") && readRecord(a.w.dir).owed.length === 0 && readRecord(a.w.dir).outcome === null, "in Backlog, still labelled agent-ready: moved to In Progress; the run stays open for its PR to be read");
      const u = pub([READY], { name: "Backlog", type: "backlog" }, { assignee: null });
      await reconcile(u.t.d);
      ok(u.t.seq.join().includes("update:st-ip:-,assignee:none"), "the owed move of a ticket assigned to no one sets its assignee to no one in the same write, so Linear's assignment of the mover doesn't hand the run over at the next tick (SMD-5173)");
      const b = pub([READY, HANDED], { name: "Backlog", type: "backlog" });
      await reconcile(b.t.d);
      ok(!b.t.seq.some((s) => s.startsWith("update")) && readRecord(b.w.dir).owed.length === 0, "labelled for a person since: dropped, so a person's hand-back isn't undone");
      const c = pub([READY], { name: "In Review", type: "started" });
      await reconcile(c.t.d);
      ok(!c.t.seq.some((s) => s.startsWith("update")), "started since: dropped");
      const dd = pub(["other"], { name: "Backlog", type: "backlog" });
      await reconcile(dd.t.d);
      ok(dd.t.seq.includes("update:st-ip:labels"), "not labelled agent-ready (a ticket taken on an approval alone, SMD-5000 PR 2a): moved to In Progress all the same, the label put on in the same write (review pass 2)");
    });

    await section("an owed comment, rebuilt from the record in the runner's words", async () => {
      const stoppedAtPrecheck = (r: RunRecord): void => { r.step = "publish"; r.stop = { step: "precheck", final: true, acted: true, pushed: false, unsent: false }; };
      const stoppedAtPush = (r: RunRecord): void => { r.step = "publish"; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: true }; };
      const over = world(settled("handed-over", [{ kind: "comment", why: "x", at: "t" }], stoppedAtPrecheck), false);
      const t = deps(over);
      await reconcile(t.d);
      const body = commentBody(t.gqlCalls);
      ok(isFinished(readRecord(over.dir)) && body.includes("passed the gate, but it was not published") && body.includes("changed since the run began") && body.includes("labelled the ticket for a person"), "a hand-over's comment says what stopped its publish, and that the ticket was relabelled");
      const overOwing = readRecord(world(settled("handed-over", [{ kind: "release", why: "x", at: "t" }], stoppedAtPrecheck), false).dir);
      ok(commentFor("/nonexistent", overOwing, "owner/name").includes("the release is owed, and retried"), "a hand-over's comment while its release is owed says so");
      const byWorkflow = readRecord(world(settled("work-failure", [{ kind: "comment", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "push", final: true, acted: false, pushed: false, unsent: false, workflow: true }; }), false).dir);
      const byOther = readRecord(world(settled("work-failure", [{ kind: "comment", why: "x", at: "t" }], (r) => { r.step = "publish"; r.stop = { step: "push", final: true, acted: false, pushed: false, unsent: false }; }), false).dir);
      ok(commentFor("/nonexistent", byWorkflow, "owner/name").includes("`main` changed a workflow file since the run's base") && !commentFor("/nonexistent", byOther, "owner/name").includes("workflow"), "a comment owed after GitHub refused the push for main's workflow change says so from the record's mark, and one without the mark doesn't (SMD-5306)");
      const stillOwed = world(settled("work-failure", [{ kind: "label", why: "x", at: "t" }, { kind: "comment", why: "x", at: "t" }], stoppedAtPush), false);
      const t2 = deps(stillOwed, {}, { updateOk: false });
      await reconcile(t2.d);
      const body2 = commentBody(t2.gqlCalls);
      ok(body2.includes("the push couldn't start, so nothing reached GitHub") && body2.includes("couldn't yet move the ticket to Backlog") && readRecord(stillOwed.dir).owed.map((o) => o.kind).join() === "label", "said after the relabel was tried, so it says the relabel is still owed when it is");
      const lands = world(settled("work-failure", [{ kind: "comment", why: "x", at: "t" }, { kind: "label", why: "x", at: "t" }], stoppedAtPush), false);
      const t2b = deps(lands);
      await reconcile(t2b.d);
      ok(t2b.seq.join(",") === "read,update:-:labels,comment" && commentBody(t2b.gqlCalls).includes("The ticket is labelled for a person.") && isFinished(readRecord(lands.dir)), "the relabel is retried before the comment, whatever order they were owed in, and the comment then says it landed");
      const moveOwed = world(settled("work-failure", [{ kind: "move", why: "x", at: "t", to: "Backlog" }, { kind: "comment", why: "x", at: "t" }]), false);
      const tmo = deps(moveOwed, {}, { updateOk: false });
      await reconcile(tmo.d);
      ok(commentBody(tmo.gqlCalls).includes("couldn't yet move the ticket to Backlog"), "an owed move alone says so too");
      const published = world((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "comment", why: "x", at: "t" }]; });
      const t3 = pubDeps(published, {}, {}, { pr: "open" });
      const res3 = await reconcile(t3.d);
      ok(commentBody(t3.gqlCalls).includes("[#77](https://github.com/owner/name/pull/77)") && readRecord(published.dir).outcome === null && res3.reports[0].kind === "published", "a published run's PR-link comment is retried; it stays open for its PR to be read");
      const pass = world(settled("passed", [{ kind: "comment", why: "x", at: "t" }]), false);
      const t4 = deps(pass);
      await reconcile(t4.d);
      ok(commentBody(t4.gqlCalls).includes("this run was not asked to publish"), "a pass's comment says it wasn't asked to publish");
      const died = readRecord(world((r) => { r.step = "review"; r.died = { step: "review", at: "t" }; r.outcome = "work-failure"; r.owed = [{ kind: "move", why: "x", at: "t", to: "Backlog" }]; }).dir);
      ok(commentFor("/nonexistent", died, "owner/name") === diedComment("/nonexistent", died) && diedComment("/nonexistent", died).includes("couldn't yet move the ticket to Backlog"), "a dead run's owed comment is its own, and says a hand-back still owed is owed");
      ok(diedComment("/nonexistent", { ...died, owed: [], handed: "left" }).includes("left it as it is"), "and one left as a person left it says so");
    });

    await section("a claim token no record names", async () => {
      /** A token file for `id`, its token `fill` repeated, on ticket SMD-12, which no record names. */
      const orphanToken = (runnerDir: string, id: string, fill: string): void => writeToken(claimsDir(runnerDir), { id, token: `wc_${fill.repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
      const w = world(settled("passed"), false);
      orphanToken(w.runnerDir, "orphan-1", "c");
      const t = deps(w);
      const res = await reconcile(t.d);
      ok(t.seq.join(",") === "brain,release,read,update:st-bl:-,comment" && !hasToken(claimsDir(w.runnerDir), "orphan-1") && res.reports.some((p) => p.kind === "orphan" && p.ticket === "SMD-12"), `its claim is released first, then its ticket, still In Progress, goes back to Backlog (its label kept) with a comment (${t.seq.join(",")})`);
      const back = world(settled("passed"), false);
      orphanToken(back.runnerDir, "orphan-2", "d");
      const tb = deps(back, {}, { state: { name: "Backlog", type: "backlog" } });
      await reconcile(tb.d);
      ok(tb.seq.join(",") === "brain,release,read" && comments(tb.gqlCalls) === 0, "one whose ticket isn't In Progress: released alone, nothing said");
      const flaky = world(settled("passed"), false);
      orphanToken(flaky.runnerDir, "orphan-8", "4");
      const tf1 = deps(flaky, {}, { updateOk: false });
      await reconcile(tf1.d);
      ok(hasToken(claimsDir(flaky.runnerDir), "orphan-8") && tf1.seq.includes("release"), "its release landed but Linear refused the move: the token is kept, so the move isn't lost");
      const tf2 = deps(flaky, { release: "already-own" });
      await reconcile(tf2.d);
      ok(!hasToken(claimsDir(flaky.runnerDir), "orphan-8") && tf2.seq.includes("update:st-bl:-") && comments(tf2.gqlCalls) === 1, "the next tick finds its own release landed, moves the ticket, says so once, and drops the token");
      const taken = world(settled("passed"), false);
      orphanToken(taken.runnerDir, "orphan-4", "f");
      const tt = deps(taken, { release: "ended" });
      await reconcile(tt.d);
      ok(tt.seq.join(",") === "brain,release" && !hasToken(claimsDir(taken.runnerDir), "orphan-4"), "one the brain had already ended (taken over, or its ticket closed): its token dropped, its ticket never touched");
      const orphanGone = world((r) => { r.outcome = "no-op"; r.endedAt = "t"; }, false);
      orphanToken(orphanGone.runnerDir, "claim-9", "c");
      const og = deps(orphanGone, { release: "notfound" });
      await reconcile(og.d);
      ok(tokenState(claimsDir(orphanGone.runnerDir), "claim-9") === "none" && updates(og.seq).join() === "update:st-bl:-" && commentBody(og.gqlCalls).includes("found the claim gone from the brain"), "an orphan token whose claim the brain has no more: let go as a released one is, its ticket moved back to Backlog and told");
      const strays = world(settled("passed"), false);
      orphanToken(strays.runnerDir, "orphan-5", "1");
      writeFileSync(join(runsDir(strays.state), ".DS_Store"), "x");
      mkdirSync(join(runsDir(strays.state), "run-no-record-yet"), { recursive: true });
      const ts = deps(strays);
      await reconcile(ts.d);
      ok(!hasToken(claimsDir(strays.runnerDir), "orphan-5"), "a stray file, or a run directory with no record yet, doesn't stop the sweep");
      const elsewhere = { state: join(root, "no-such-state"), runnerDir: join(root, "orphan-runner") };
      mkdirSync(elsewhere.runnerDir, { recursive: true, mode: 0o700 });
      orphanToken(elsewhere.runnerDir, "orphan-6", "2");
      const te = deps(elsewhere);
      await reconcile(te.d);
      ok(hasToken(claimsDir(elsewhere.runnerDir), "orphan-6") && te.seq.length === 0, "no runs directory at all (a runner whose records live elsewhere): no token is taken for an orphan");
      if (process.getuid?.() !== 0) {
        const locked = world(settled("passed"), false);
        orphanToken(locked.runnerDir, "orphan-7", "3");
        chmodSync(runsDir(locked.state), 0o000);
        const tlk = deps(locked);
        await reconcile(tlk.d);
        chmodSync(runsDir(locked.state), 0o700);
        ok(hasToken(claimsDir(locked.runnerDir), "orphan-7") && tlk.seq.length === 0, "a runs directory that can't be read: no token is taken for an orphan (a published run's claim among them)");
      }
      const blind = world(settled("passed"), false);
      orphanToken(blind.runnerDir, "orphan-3", "e");
      mkdirSync(join(runsDir(blind.state), "run-garbled"), { recursive: true });
      writeFileSync(recordFile(join(runsDir(blind.state), "run-garbled")), "{ not json");
      const tbl = deps(blind);
      await reconcile(tbl.d);
      ok(hasToken(claimsDir(blind.runnerDir), "orphan-3") && !tbl.seq.includes("release"), "while a record can't be read (it may name that claim), no token is taken for an orphan");
    });

    // Published runs (cut 3b-3b): a record whose draft PR was open, its claim's token at a week's lease.
    const H = PR_HEAD;
    /** The App's PR from a run's branch, opened after the run began. */
    const PR15 = { number: 15, url: "https://github.com/owner/name/pull/15", createdAt: "2099-01-01T00:00:00Z" };
    const pubWorld = (more: (r: RunRecord) => void = () => {}) => {
      const w = world((r) => { r.step = "publish"; r.pr = 12; r.head = H; more(r); });
      writeToken(claimsDir(w.runnerDir), { id: "claim-1", token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 604800 });
      return w;
    };
    const releaseReason = (calls: { url: string; body: string }[]): string => String((JSON.parse(calls.find((c) => c.url.includes("/release"))?.body ?? "{}") as { reason?: string }).reason ?? "");

    await section("a published run whose PR merged: released, its branch deleted, the ticket told, its state left to the maintainer", async () => {
      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "merged" });
      const res = await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "published" && rec.prEnd?.state === "merged" && rec.branchEnd === "deleted" && isFinished(rec), "settled published, its PR merged, its branch deleted, nothing owed");
      ok(releaseReason(x.fetchCalls).includes("PR #12 merged") && !hasToken(claimsDir(w.runnerDir), "claim-1"), "its claim released with the merged PR as the reason, its token deleted");
      ok(x.deletes.length === 1 && x.deletes[0].branch === "agent/smd-9-fix-it" && x.deletes[0].expect === H, "its branch deleted only while it is at the PR's head");
      ok(updates(x.seq).length === 0, "no Linear write: the ticket's state stays the maintainer's");
      const body = commentBody(x.gqlCalls);
      ok(comments(x.gqlCalls) === 1 && body.includes("PR #12](https://github.com/owner/name/pull/12) merged") && body.includes("is deleted") && body.includes("released its claim") && body.includes("Verify"), "one comment: merged, released, the branch deleted, the state left for its Verify");
      ok(x.seq.indexOf("gh:pr 12") < x.seq.indexOf("release") && x.seq.indexOf("release") < x.seq.indexOf("gh:delete") && x.seq.indexOf("gh:delete") < x.seq.indexOf("comment") && !x.seq.includes("renew"), "the PR read first, then the release, the branch, the comment; no renewal");
      ok(res.reports[0]?.kind === "published" && reconcileLines(res).some((l) => l.includes("PR #12 merged")), "the tick's log says so");
      const again = pubDeps(w, {}, {}, { pr: "merged" });
      await reconcile(again.d);
      ok(again.seq.length === 0, "the next tick has nothing to do");
    });

    await section("a merged PR whose ticket board-sync closed first: the hand-back stands (the PR read first)", async () => {
      const w = pubWorld();
      const x = pubDeps(w, { release: "already-closed" }, {}, { pr: "merged" });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(isFinished(rec) && !hasToken(claimsDir(w.runnerDir), "claim-1"), "settled, its token deleted: board-sync's release is the release done");
      ok(comments(x.gqlCalls) === 1 && x.deletes.length === 1, "the branch deleted and the ticket told all the same: the work merged");
    });

    await section("a published run whose PR was closed without merging: released, its branch deleted, the ticket handed back", async () => {
      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "closed" });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "published" && rec.prEnd?.state === "closed" && isFinished(rec), "settled, its PR closed, nothing owed");
      ok(releaseReason(x.fetchCalls).includes("closed without merging") && updates(x.seq).join() === "update:st-bl:labels", "released, and the ticket moved to Backlog and labelled for a person in one write");
      const body = commentBody(x.gqlCalls);
      ok(body.includes("closed without merging") && body.includes("back in Backlog, labelled for a person") && body.includes("is deleted"), "the comment says what landed");
      const closed = pubWorld();
      const y = pubDeps(closed, { release: "already-closed" }, {}, { pr: "closed" });
      await reconcile(y.d);
      ok(isFinished(readRecord(closed.dir)) && updates(y.seq).length === 0 && comments(y.gqlCalls) === 0 && y.deletes.length === 1, "its ticket closed by board-sync: the ticket left as it is, its branch deleted all the same");
    });

    await section("a closed PR's branch someone pushed to since is left; one GitHub couldn't delete is retried", async () => {
      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "merged", del: "left" });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.branchEnd === "left" && isFinished(rec) && rec.notes.some((n) => n.includes("someone pushed to it")) && commentBody(x.gqlCalls).includes("is left on GitHub") && commentBody(x.gqlCalls).includes("the run's record says which"), "left, for good, said in the record (why) and the comment");
      const v = pubWorld();
      const y = pubDeps(v, {}, {}, { pr: "merged", del: "fail" });
      await reconcile(y.d);
      const owed = readRecord(v.dir);
      ok(owed.owed.map((o) => o.kind).join() === "branch" && commentBody(y.gqlCalls).includes("Deleting its branch `agent/smd-9-fix-it` is owed"), "still owed after the comment, which says so");
      const z = pubDeps(v, {}, {}, { pr: "merged" });
      await reconcile(z.d);
      ok(isFinished(readRecord(v.dir)) && z.deletes.length === 1 && z.deletes[0].expect === H && comments(z.gqlCalls) === 0 && !z.seq.includes("gh:pr 12"), "the next tick deletes it, at the same commit, without reading the PR or commenting again");
      const noGh = pubWorld();
      await reconcile(pubDeps(noGh, {}, {}, { pr: "merged", del: "fail" }).d);
      const blind = deps(noGh);
      await reconcile(blind.d);
      ok(readRecord(noGh.dir).owed.some((o) => o.kind === "branch") && !blind.seq.some((s) => s.startsWith("gh:")), "with no GitHub that tick, the deletion stays owed");
    });

    await section("a published run handed to a person: changes asked for, or the ticket assigned or delegated", async () => {
      for (const [what, g, gs, to] of [
        ["changes asked for on the PR", {}, { by: ["bob"] }, "bob"],
        ["the ticket assigned", { assignee: "Ada Lovelace" }, {}, "Ada Lovelace"],
        ["the ticket delegated", { delegate: "Some Agent" }, {}, "Some Agent"],
      ] as const) {
        const w = pubWorld();
        const x = pubDeps(w, {}, g, { pr: "open", ...gs });
        await reconcile(x.d);
        const rec = readRecord(w.dir);
        ok(rec.outcome === "handed-over" && rec.prEnd?.state === "handed" && rec.prEnd.to === to && isFinished(rec), `${what}: settled handed-over, to ${to}`);
        ok(releaseReason(x.fetchCalls).includes(`handed to ${to}`) && !hasToken(claimsDir(w.runnerDir), "claim-1"), `${what}: its claim released with whom it went to, so the maintainer's sessions can claim the work`);
        ok(!x.seq.includes("renew") && updates(x.seq).length === 0 && comments(x.gqlCalls) === 0 && x.deletes.length === 0, `${what}: no renewal, no Linear write, no comment, the PR and its branch left`);
      }
    });

    await section("a published run whose PR is still open: its claim renewed with its token's lease", async () => {
      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "open" });
      await reconcile(x.d);
      ok(renewLease(x.fetchCalls) === 604800, "renewed with the token file's week");
      const rec = readRecord(w.dir);
      ok(rec.outcome === null && rec.pr === 12 && hasToken(claimsDir(w.runnerDir), "claim-1") && rec.owed.length === 0, "still published, its claim held");
      ok(x.seq.includes("gh:ci") && comments(x.gqlCalls) === 0 && rec.ci === undefined, "CI still running: nothing said yet");
      const down = pubWorld();
      const y = pubDeps(down, {}, { readFail: "down" }, { pr: "open", reviewsFail: true });
      const res = await reconcile(y.d);
      ok(y.seq.includes("renew") && readRecord(down.dir).outcome === null && reconcileLines(res).some((l) => l.includes("whether it was assigned is read again")), "its ticket and reviews unread: not taken for a hand-over, the claim renewed meanwhile");
      for (const [what, renewAs] of [["the brain unreachable", "error"], ["the key not yet attributed", "unattributed"]] as const) {
        const v = pubWorld();
        const z = pubDeps(v, { renew: renewAs }, {}, { pr: "open", ci: { finished: true, runs: 1, failed: [] } });
        const rz = await reconcile(z.d);
        ok(readRecord(v.dir).outcome === null && hasToken(claimsDir(v.runnerDir), "claim-1") && !z.seq.includes("gh:ci") && reconcileLines(rz).some((l) => l.includes("renewal owed")), `${what}: retried next tick, nothing settled, CI not read`);
      }
      const unread = pubWorld();
      const u = pubDeps(unread, {}, {}, { pr: "fail" });
      await reconcile(u.d);
      ok(u.seq.includes("renew") && readRecord(unread.dir).outcome === null && !u.seq.includes("gh:ci") && !u.seq.includes("gh:reviews"), "its PR unread: its claim renewed all the same (a GitHub outage mustn't let it lapse), nothing settled or read past it");
      const unreadTaken = pubWorld();
      const ut = pubDeps(unreadTaken, { renew: "ended" }, {}, { pr: "fail" });
      const rut = await reconcile(ut.d);
      ok(readRecord(unreadTaken.dir).outcome === null && hasToken(claimsDir(unreadTaken.runnerDir), "claim-1") && reconcileLines(rut).some((l) => l.includes("left until its PR can be read")), "its PR unread and its claim ended: nothing settled until the PR is read (it may have merged)");
    });

    await section("a renewal that says someone else may have worked on it: the runner's part stops, the ticket labelled for a person", async () => {
      for (const [what, renewAs, release] of [
        ["the claim ended (released, or taken over)", "ended", "ended"],
        ["board-sync ended it: the ticket closed while the PR was open", "ended-closed", "already-closed"],
        ["the work claimed by another", "claimed", "ended"],
        ["renewed, but the ticket closed", "closed", "released"],
        ["revived, another claim made meanwhile", "revived", "released"],
        ["revived, the claims meanwhile unreadable", "unreadable", "released"],
      ] as const) {
        const w = pubWorld();
        const x = pubDeps(w, { renew: renewAs, release }, {}, { pr: "open" });
        await reconcile(x.d);
        const rec = readRecord(w.dir);
        ok(rec.outcome === "handed-over" && rec.prEnd?.state === "taken" && isFinished(rec) && !hasToken(claimsDir(w.runnerDir), "claim-1"), `${what}: settled handed-over, its claim released or found ended, its token deleted`);
        ok(updates(x.seq).join() === "update:-:labels" && commentBody(x.gqlCalls).includes("while [PR #12]") && commentBody(x.gqlCalls).includes("the PR stays open") && x.deletes.length === 0 && !x.seq.includes("gh:ci"), `${what}: labelled for a person (its state left), one comment, the PR and branch left, CI not read`);
      }
      const nf = pubWorld();
      const nfx = pubDeps(nf, { renew: "notfound" }, {}, { pr: "open" });
      await reconcile(nfx.d);
      const rnf = readRecord(nf.dir);
      ok(rnf.prEnd?.state === "taken" && isFinished(rnf) && rnf.claimEnd === "gone" && !nfx.seq.includes("release") && !hasToken(claimsDir(nf.runnerDir), "claim-1") && updates(nfx.seq).join() === "update:-:labels", "the brain has no such claim: taken, its token deleted, no release sent, the ticket labelled for a person");
      const ny = pubWorld();
      const nyx = pubDeps(ny, { renew: "refused" }, {}, { pr: "open" });
      const rny = await reconcile(nyx.d);
      ok(readRecord(ny.dir).outcome === null && hasToken(claimsDir(ny.runnerDir), "claim-1") && updates(nyx.seq).length === 0 && comments(nyx.gqlCalls) === 0 && reconcileLines(rny).some((l) => l.includes("a person must mend")), "a refusal of the runner's own key (CLAIM_NOT_YOURS): retried and said, not taken for someone else's work");
      const gone = pubWorld();
      rmSync(join(claimsDir(gone.runnerDir), "claim-1.json"));
      const g = pubDeps(gone, {}, {}, { pr: "open" });
      await reconcile(g.d);
      ok(readRecord(gone.dir).prEnd?.state === "taken" && readRecord(gone.dir).claimEnd === "lost" && !g.seq.includes("renew") && !g.seq.includes("release"), "its token gone: it can't be renewed, so it is taken, no release owed, the claim said lost (not released)");
    });

    await section("CI on the head the runner pushed, said once: a failure labels the ticket for a person", async () => {
      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "open", ci: { finished: true, runs: 1, failed: [] } });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.ci?.head === H && rec.ci.failed.length === 0 && rec.outcome === null && rec.owed.length === 0, "recorded once said, the run still published");
      ok(comments(x.gqlCalls) === 1 && commentBody(x.gqlCalls).includes("CI passed on [PR #12]") && commentBody(x.gqlCalls).includes(H.slice(0, 12)) && updates(x.seq).length === 0, "a pass: one comment, no label");
      const again = pubDeps(w, {}, {}, { pr: "open", ci: { finished: true, runs: 1, failed: ["Brain Checks"] } });
      await reconcile(again.d);
      ok(again.seq.includes("renew") && !again.seq.includes("gh:ci") && comments(again.gqlCalls) === 0, "the next tick renews, and doesn't read or say CI again");
      const red = pubWorld();
      const y = pubDeps(red, {}, {}, { pr: "open", ci: { finished: true, runs: 2, failed: ["Brain Checks", "We`ird"] } });
      await reconcile(y.d);
      const body = commentBody(y.gqlCalls);
      ok(updates(y.seq).join() === "update:-:labels" && body.includes("CI failed") && body.includes("`Brain Checks`, `We'ird`") && body.includes("doesn't try again") && body.includes("labelled for a person"), "a failure: labelled for a person, the runs that didn't pass named, no retry");
      ok(readRecord(red.dir).outcome === null && hasToken(claimsDir(red.runnerDir), "claim-1"), "the claim stays held while the PR is open");
      const theirs = pubWorld();
      const z = pubDeps(theirs, {}, {}, { pr: "open", head: "e".repeat(40), ci: { finished: true, runs: 1, failed: [] } });
      await reconcile(z.d);
      ok(z.seq.includes("renew") && !z.seq.includes("gh:ci") && readRecord(theirs.dir).ci === undefined, "a head someone else pushed since: its CI isn't the runner's to say");
    });

    await section("a rework round that died: settled with nothing released and nothing published, its push then read from the PR (SMD-5327 PR 2a)", async () => {
      const X = "d".repeat(40);
      /** A published run with a round entry (`entry` over a started round with head X and no outcome of its push), and the round's own record, at `step` with a worker session when `worker`. */
      const roundWorld = (entry: Partial<NonNullable<RunRecord["rounds"]>[number]> = {}, o: { step?: RunRecord["step"]; worker?: boolean; published?: string; ticket?: string } = {}) => {
        const w = pubWorld((r) => { r.rounds = [{ n: 1, run: `${r.run}r1`, readAt: "2026-12-01T00:00:00.000Z", sessionStarted: false, pushedHead: X, ...entry }]; });
        const rr = startRecord(w.state, { run: `${w.run}r1`, ticket: o.ticket ?? "SMD-9", base: H, branch: "agent/smd-9-fix-it" });
        const rdir = runDir(w.state, rr.run);
        updateRecord(rdir, (r) => {
          r.step = o.step ?? "gate";
          r.round = { n: 1, published: o.published === "self" ? rr.run : (o.published ?? w.run), pr: 12, claimId: "claim-1", startHead: H, main: null, merged: null };
          if (o.worker !== false) r.sessions = [{ role: "worker", turns: 3, costUsd: 1, ended: "finished" }];
        });
        return { ...w, rdir };
      };
      const w = roundWorld();
      mkdirSync(clonePath(w.rdir), { recursive: true });
      const x = pubDeps(w, {}, {}, { pr: "open", head: X, ci: { finished: false, runs: 1, failed: [] } });
      const res = await reconcile(x.d);
      ok(!existsSync(clonePath(w.rdir)), "its clone is deleted, its leftovers known to be ended (review pass 1)");
      const round = readRecord(w.rdir);
      const pub = readRecord(w.dir);
      ok(round.outcome === "published" && round.died?.step === "gate" && round.owed.length === 0 && round.claimId === null && round.pr === null && round.notes.some((t) => t.includes("where it had settled work-failure")), "the round's own record settles found dead at its step, owing nothing: a work failure, made a round that pushed once its push is read as landed in the same tick (SMD-5327 PR 2c-3a review pass 1)");
      ok(!x.fetchCalls.some((c) => c.url.includes("/release")) && hasToken(claimsDir(w.runnerDir), "claim-1") && pub.outcome === null && pub.claimEnd === undefined, "nothing is released: the published run's record keeps the claim and its token, still published");
      ok(!x.seq.includes("gh:prsFrom") && comments(x.gqlCalls) === 0 && updates(x.seq).length === 0, "no publish is looked for or retried, and nothing is written to Linear");
      const e = pub.rounds?.[0];
      ok(e?.sessionStarted === true && e.pushed === "yes" && typeof e.endedAt === "string" && e.ended === "died at step gate", "its entry ends with its session counted; the head it wrote is the PR's head, so its push landed, read in the same tick");
      ok(res.reports.find((rp) => rp.run === `${w.run}r1`)?.kind === "round" && res.reports.find((rp) => rp.run === w.run)?.did.some((t) => t.includes("rework round 1's push landed")) === true, "the tick's log names the round, and the published run's settling of its push");
      const again = pubDeps(w, {}, {}, { pr: "open", head: X });
      await reconcile(again.d);
      ok(readRecord(w.rdir).outcome === "published" && readRecord(w.dir).rounds?.length === 1 && !again.fetchCalls.some((c) => c.url.includes("/release")), "the next tick finds the round finished: nothing written twice, nothing released");

      // Ended before its worker session: an environment failure, its entry not counted; a head never written stays no push.
      const early = roundWorld({ pushedHead: null }, { step: "prepare", worker: false });
      await reconcile(pubDeps(early, {}, {}, { pr: "open" }).d);
      const ee = readRecord(early.dir).rounds?.[0];
      ok(readRecord(early.rdir).outcome === "env-failure" && ee?.sessionStarted === false && ee.pushed === undefined && ee.ended === "died at step prepare", "a round dead before its worker session: an environment failure, its entry ended uncounted and with no push");
      // At step work, killed before its session's entry was written (run.ts sets the step before it builds the brief):
      // not begun, as the day's count reads it (review pass 1).
      const gap = roundWorld({ pushedHead: null }, { step: "work", worker: false });
      await reconcile(pubDeps(gap, {}, {}, { pr: "open" }).d);
      ok(readRecord(gap.rdir).outcome === "env-failure" && readRecord(gap.dir).rounds?.[0]?.sessionStarted === false, "a round at step work with no worker session written: an environment failure, uncounted, as the day counts it");
      // Killed between run.ts marking its entry started and writing its session's entry: the mark is cleared, as the
      // day's count reads the round (SMD-5327 PR 2c-1 review pass 1).
      const marked = roundWorld({ pushedHead: null, sessionStarted: true }, { step: "work", worker: false });
      await reconcile(pubDeps(marked, {}, {}, { pr: "open" }).d);
      ok(readRecord(marked.rdir).outcome === "env-failure" && readRecord(marked.dir).rounds?.[0]?.sessionStarted === false && readRecord(marked.dir).rounds?.[0]?.endedAt !== undefined, "a round killed after its entry was marked started but before its worker session's entry: an environment failure, its entry's mark cleared, uncounted (review pass 1)");
      // Its only worker session left unanswered by the API before its first tool call: no start (record.ts `roundWorkerBegan`).
      const outage = roundWorld({ pushedHead: null, sessionStarted: true }, { step: "work" });
      updateRecord(outage.rdir, (r) => { r.sessions = [{ role: "worker", turns: 0, costUsd: 0, ended: "api-error", unansweredBeforeCall: true }]; });
      await reconcile(pubDeps(outage, {}, {}, { pr: "open" }).d);
      ok(readRecord(outage.rdir).outcome === "env-failure" && readRecord(outage.dir).rounds?.[0]?.sessionStarted === false, "a round whose only worker session the API left unanswered before its first tool call: an environment failure, its entry uncounted (review pass 1)");
      // Stopped between run.ts ending its entry, with the outcome it meant, and writing its record's outcome: settled with
      // that outcome and the entry's words, its entry as run.ts left it, never as a round that died (review pass 2).
      const meant = async (what: string, outcome: "work-failure" | "env-failure" | "no-op" | "published" | "handed-over", step: RunRecord["step"], worker: boolean, more: Partial<NonNullable<RunRecord["rounds"]>[number]> = {}) => {
        const ended = `${what}, in run.ts's words`;
        const wm = roundWorld({ pushedHead: null, sessionStarted: worker, endedAt: "2026-12-01T03:00:00.000Z", ended, outcome, ...more }, { step, worker });
        await reconcile(pubDeps(wm, {}, {}, { pr: "open" }).d);
        const own = readRecord(wm.rdir);
        const e = readRecord(wm.dir).rounds?.[0];
        ok(own.outcome === outcome && own.died === undefined && own.endedAt === "2026-12-01T03:00:00.000Z" && own.workEndedAt === "2026-12-01T03:00:00.000Z" && own.notes.includes(ended) && e?.ended === ended && e.sessionStarted === worker && e.outcome === outcome && e.endedAt === "2026-12-01T03:00:00.000Z", `${what}, stopped before its record's outcome: settled ${outcome} as its entry says, its work ended then too, not found dead (${own.outcome}, died ${JSON.stringify(own.died)}, work ended ${own.workEndedAt})`);
      };
      await meant("a step 7 end for main unread", "env-failure", "gate", true, { step7End: true });
      await meant("a merge conflict", "work-failure", "prepare", false);
      await meant("a no-op", "no-op", "review", true);
      // A round's push (SMD-5327 PR 2c-3a, round-push.ts `roundPush`): its entry ended with the push's outcome in one
      // write, its record's outcome not yet written. Its head is the PR's, so the push read settles nothing over it.
      await meant("a push that landed", "published", "publish", true, { pushedHead: X, pushed: "yes" });
      await meant("a hand-over at step 8", "handed-over", "gate", true);
      // An entry naming no outcome a round can end with is read as none: the round settles as one that died.
      const odd2 = roundWorld({ pushedHead: null, sessionStarted: true, endedAt: "2026-12-01T03:00:00.000Z", ended: "x", outcome: "passed" }, { step: "gate" });
      await reconcile(pubDeps(odd2, {}, {}, { pr: "open" }).d);
      ok(readRecord(odd2.rdir).outcome === "work-failure" && readRecord(odd2.rdir).died?.step === "gate", "an ended entry naming an outcome no round ends with (`passed`) is no outcome: settled as a round that died");

      // Settled with steps still owed (no round writes any yet: they are SMD-5328's): left as they are, never retried
      // as a first run's (review pass 1).
      const owes = roundWorld();
      updateRecord(owes.rdir, (r) => { r.outcome = "work-failure"; r.endedAt = "2026-12-01T02:00:00.000Z"; r.owed = [{ kind: "comment", why: "say the round", at: "t" }, { kind: "label", why: "relabel", at: "t" }]; });
      const ox = pubDeps(owes, {}, {}, { pr: "open", head: X });
      const ores = await reconcile(ox.d);
      ok(readRecord(owes.rdir).owed.length === 2 && comments(ox.gqlCalls) === 0 && updates(ox.seq).length === 0 && ores.reports.find((rp) => rp.run === `${owes.run}r1`)?.kind === "round" && reconcileLines(ores).some((l) => l.includes("doesn't retry for a round yet")), "a settled round that owes steps: they are kept, nothing is written to Linear, and the log says they wait for SMD-5328");

      // Its processes not yet ended: left, as a first run's death is.
      const live = roundWorld();
      const lx = deps(live, {}, {}, { problem: "ps failed" }, {}, { pr: "open", head: X });
      await reconcile(lx.d);
      ok(readRecord(live.rdir).outcome === null && readRecord(live.dir).rounds?.[0]?.endedAt === undefined, "with its leftover processes unknown, the round is left for the next tick");

      // A published run's name that is a path, or a record of another ticket: nothing is written there.
      const odd = roundWorld({}, { published: "../x" });
      const oddRes = await reconcile(pubDeps(odd, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(odd.rdir).outcome === "work-failure" && readRecord(odd.rdir).notes.some((t) => t.includes("isn't named as a run")) && readRecord(odd.dir).rounds?.[0]?.endedAt === undefined && oddRes.reports.length > 0, "a published run named by a path: the round settles, and no other record is written");
      const self = roundWorld({}, { published: "self" });
      await reconcile(pubDeps(self, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(self.rdir).notes.some((t) => t.includes("isn't named as a run")) && !readRecord(self.rdir).notes.some((t) => t.includes("holds no open entry")), "a round naming its own record as the published run's: not taken as one (review pass 2)");
      // The published run's record can't be written: the round is left for the next tick, its entry not lost; no such
      // record at all: nothing to end, the round settles (review pass 3).
      if (process.getuid?.() !== 0) {
        const locked = roundWorld();
        chmodSync(locked.dir, 0o500);
        try {
          const lr = await reconcile(pubDeps(locked, {}, {}, { pr: "open", head: X }).d);
          ok(readRecord(locked.rdir).outcome === null && reconcileLines(lr).some((l) => l.includes("left for the next tick")), "its published run's record can't be written: the round is left for the next tick, said");
        } finally {
          chmodSync(locked.dir, 0o700);
        }
        await reconcile(pubDeps(locked, {}, {}, { pr: "open", head: X }).d);
        ok(readRecord(locked.rdir).outcome === "published" && readRecord(locked.dir).rounds?.[0]?.sessionStarted === true, "writable again: the next tick settles the round and ends its entry, a round that pushed, as its head is the PR's");
      }
      const torn = roundWorld();
      writeFileSync(recordFile(torn.dir), "{ torn", { mode: 0o600 });
      await reconcile(pubDeps(torn, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(torn.rdir).outcome === "work-failure" && readRecord(torn.rdir).notes.some((t) => t.includes("couldn't be read as one")), "its published run's record torn, which no retry mends: the round settles, said (review pass 4)");
      // Two entries of one number, from two runs: only the round's own is ended (review pass 4).
      const twin = roundWorld();
      updateRecord(twin.dir, (r) => { r.rounds = [...(r.rounds ?? []), { n: 1, run: "another-run", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: false, pushedHead: null }]; });
      await reconcile(pubDeps(twin, {}, {}, { pr: "open", head: X }).d);
      const tw = readRecord(twin.dir).rounds ?? [];
      ok(tw.find((e) => e.run === "another-run")?.endedAt === undefined && tw.find((e) => e.run === `${twin.run}r1`)?.endedAt !== undefined, "two entries of its number: only the one naming its run is ended");
      // A round's record naming the claim, its end recorded, a token beside it: the token is the published run's, kept
      // (review pass 6).
      const named = roundWorld();
      updateRecord(named.rdir, (r) => { r.outcome = "work-failure"; r.claimId = "claim-1"; r.claimEnd = "released"; });
      const nx = pubDeps(named, {}, {}, { pr: "open", head: X });
      await reconcile(nx.d);
      ok(hasToken(claimsDir(named.runnerDir), "claim-1") && readRecord(named.dir).outcome === null && comments(nx.gqlCalls) === 0, "a round's record naming the claim with its end: the published run's token kept, the run not taken");
      // A published name that is a link out of the runs: nothing written through it (review pass 6).
      const linked = roundWorld({}, { published: "linked-run" });
      symlinkSync(linked.dir, runDir(linked.state, "linked-run"));
      await reconcile(pubDeps(linked, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(linked.rdir).notes.some((t) => t.includes("no directory under the runs")) && readRecord(linked.dir).rounds?.[0]?.endedAt === undefined, "a published name that is a link: the round settles, nothing written through the link");
      // A look at the published directory that fails for a reason a later tick may mend says nothing of what is there:
      // the round waits for that tick, never settled as if no directory were there (the boyscout read).
      const failing = (code: string) => (): never => { throw Object.assign(new Error(code), { code }); };
      ok(typeof dirKind("x", failing("EACCES")) === "object" && dirKind("x", failing("ENOENT")) === "gone" && dirKind("x", failing("ELOOP")) === false && dirKind("x", () => ({ isDirectory: () => true })) === true, "the published directory's look: a failure that may mend is its own answer, apart from nothing there or no directory");
      const gone = roundWorld({}, { published: "run-none" });
      await reconcile(pubDeps(gone, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(gone.rdir).outcome === "work-failure" && readRecord(gone.rdir).notes.some((t) => t.includes("isn't there")), "no record by its published run's name: the round settles, nothing to end");
      // A round's record with a PR written in it and a publish owed is never taken for a published run's (review pass 3).
      const withPr = roundWorld();
      updateRecord(withPr.rdir, (r) => { r.pr = 12; r.owed = [{ kind: "publish", why: "p", at: "t" }]; });
      await reconcile(pubDeps(withPr, {}, {}, { pr: "open", head: X }).d);
      ok(!readRecord(withPr.rdir).notes.some((t) => t.includes("its owed publish is done")) && !readRecord(withPr.rdir).owed.some((o) => o.kind === "move"), "a round's record with a PR and a publish owed: not settled as a published run's, no move owed onto it");
      const other = roundWorld({}, { ticket: "SMD-10" });
      await reconcile(pubDeps(other, {}, {}, { pr: "open", head: X }).d);
      ok(readRecord(other.rdir).notes.some((t) => t.includes("is of SMD-9, not SMD-10")) && readRecord(other.dir).rounds?.[0]?.endedAt === undefined, "a published record of another ticket: no round entry ended there");
    });

    await section("a round's own record that can't be looked at, read or written for now, or made published before a stop: its push read again, its published run renewing meanwhile (SMD-5327 PR 2c-3a review pass 2)", async () => {
      const X = "d".repeat(40);
      /** A published run whose round 1 entry ended with its push `maybe` (round-push.ts `roundPush`'s branch unread), its round's own record settled an environment end; `own` shapes the round's record, `entry` the entry. */
      const roundWorld = (entry: Partial<NonNullable<RunRecord["rounds"]>[number]> = {}, own: (r: RunRecord) => void = () => {}) => {
        const w = pubWorld((r) => { r.rounds = [{ n: 1, run: `${r.run}r1`, readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "maybe", outcome: "env-failure", step8End: true, endedAt: "2026-12-01T01:00:00.000Z", ended: "unread", ...entry }]; });
        const rr = startRecord(w.state, { run: `${w.run}r1`, ticket: "SMD-9", base: H, branch: "agent/smd-9-fix-it" });
        const rdir = runDir(w.state, rr.run);
        updateRecord(rdir, (r) => {
          r.step = "publish";
          r.gate = { pass: true, failed: [], ciCheckFiles: [] };
          r.round = { n: 1, published: w.run, pr: 12, claimId: "claim-1", startHead: H, main: null, merged: null };
          r.sessions = [{ role: "worker", turns: 3, costUsd: 1, ended: "finished" }];
          r.outcome = "env-failure";
          r.endedAt = "2026-12-01T01:00:00.000Z";
          r.workEndedAt = "2026-12-01T00:30:00.000Z";
          own(r);
        });
        return { ...w, rdir };
      };
      const entryOf = (w: { dir: string }) => readRecord(w.dir).rounds?.[0];
      const renewed = (seq: string[]): boolean => seq.includes("renew");
      if (process.getuid?.() !== 0) {
        // The round's directory unreadable (EACCES), the PR open: the push left `maybe`, the claim renewed all the same.
        const a = roundWorld();
        chmodSync(a.rdir, 0o000);
        let ax;
        let ares;
        try {
          ax = pubDeps(a, {}, {}, { pr: "open", head: X });
          ares = await reconcile(ax.d);
        } finally {
          chmodSync(a.rdir, 0o700);
        }
        ok(entryOf(a)?.pushed === "maybe" && readRecord(a.rdir).outcome === "env-failure" && renewed(ax.seq) && reconcileLines(ares).some((l) => l.includes("couldn't be read (") && l.includes("settled again next tick")) && !reconcileLines(ares).some((l) => l.includes("stopped on an error")), "a round's own record unreadable for now, its PR open: its push left unsettled, said, the published run's claim renewed, never stopped on an error");
        const ax2 = pubDeps(a, {}, {}, { pr: "open", head: X });
        await reconcile(ax2.d);
        ok(entryOf(a)?.pushed === "yes" && readRecord(a.rdir).outcome === "published" && readReading(a.rdir)?.report.fate === "round pushed", "... and once it can be read: the push settled landed, the round made published, its report kept again");
        // The same, the PR merged within the wait: its end waits a tick; past the wait: settled published, released,
        // its branch deleted, the push left unknown.
        const b = roundWorld();
        chmodSync(b.rdir, 0o000);
        let bx;
        try {
          bx = pubDeps(b, {}, {}, { pr: "merged", head: X });
          await reconcile(bx.d);
        } finally {
          chmodSync(b.rdir, 0o700);
        }
        ok(readRecord(b.dir).outcome === null && entryOf(b)?.pushed === "maybe" && !bx.fetchCalls.some((c) => c.url.includes("/release")) && bx.deletes.length === 0, "unreadable for now, its PR merged within the wait: nothing settled or released, its end left for the next tick");
        const c = roundWorld({ endedAt: "2026-11-30T00:00:00.000Z" });
        chmodSync(c.rdir, 0o000);
        let cx;
        let cres;
        try {
          cx = pubDeps(c, {}, {}, { pr: "merged", head: X });
          cres = await reconcile(cx.d);
        } finally {
          chmodSync(c.rdir, 0o700);
        }
        ok(readRecord(c.dir).outcome === "published" && readRecord(c.dir).prEnd?.state === "merged" && cx.fetchCalls.some((q) => q.url.includes("/release")) && cx.deletes.length === 1, "unreadable, its PR merged past the wait: settled published, released, its branch deleted");
        // Past the wait, the PR showing the push landed: the entry written `yes` all the same, its outcome with it, and the
        // record saying why the round's own record wasn't made one that pushed (review pass 3).
        const cpub = readRecord(c.dir);
        ok(entryOf(c)?.pushed === "yes" && entryOf(c)?.outcome === "published" && readRounds(cpub).unsettled === null && readRounds(cpub).pushedHead === X && cpub.notes.some((t) => t.includes("own record couldn't be made a round that pushed (") && t.includes("the wait for it over")) && readRecord(c.rdir).outcome === "env-failure" && reconcileLines(cres).some((l) => l.includes("its entry written landed all the same")), `... its entry's push written landed as the PR shows, its outcome too, the rounds settled, the record saying its own record couldn't be made published and why, that record left as it was (review pass 3; ${entryOf(c)?.pushed}, ${readRecord(c.rdir).outcome})`);
        // Not landed, past the wait, its own record unreadable: the entry `no`, as before, nothing of its own record read.
        const cn = roundWorld({ endedAt: "2026-11-30T00:00:00.000Z" });
        chmodSync(cn.rdir, 0o000);
        try {
          await reconcile(pubDeps(cn, {}, {}, { pr: "merged", head: "f".repeat(40), commits: { shas: [H, "f".repeat(40)] } }).d);
        } finally {
          chmodSync(cn.rdir, 0o700);
        }
        ok(entryOf(cn)?.pushed === "no" && readRounds(readRecord(cn.dir)).unsettled === null && readRecord(cn.dir).outcome === "published" && readRecord(cn.rdir).outcome === "env-failure", `not landed, past the wait, its own record unreadable: the entry \`no\`, settled, its PR's end settled (${entryOf(cn)?.pushed})`);
        // The same past the wait with the PR still open: the entry written landed, the record saying why, the run going on.
        const co = roundWorld({ endedAt: "2026-11-30T00:00:00.000Z" });
        chmodSync(co.rdir, 0o000);
        let cox;
        try {
          cox = pubDeps(co, {}, {}, { pr: "open", head: X });
          await reconcile(cox.d);
        } finally {
          chmodSync(co.rdir, 0o700);
        }
        const copub = readRecord(co.dir);
        ok(entryOf(co)?.pushed === "yes" && entryOf(co)?.outcome === "published" && readRounds(copub).unsettled === null && copub.notes.some((t) => t.includes("own record couldn't be made a round that pushed (") && t.includes("the wait for it over")) && copub.outcome === null && renewed(cox.seq) && readRecord(co.rdir).outcome === "env-failure", `past the wait, its own record unreadable, its PR open: the entry written landed, the record saying why, the run open, its claim renewed (the tidy; ${entryOf(co)?.pushed}, ${copub.outcome})`);
        // Unknown past the wait (its commits unread): said once in the record, at the first tick and not again.
        const cu = roundWorld({ endedAt: "2026-11-30T00:00:00.000Z" });
        await reconcile(pubDeps(cu, {}, {}, { pr: "open", head: "f".repeat(40), commits: "fail" }).d);
        await reconcile(pubDeps(cu, {}, {}, { pr: "open", head: "f".repeat(40), commits: "fail" }).d);
        const unknownNotes = readRecord(cu.dir).notes.filter((t) => t.startsWith("step 0: whether rework round 1's push landed is left unknown"));
        ok(entryOf(cu)?.pushed === "maybe" && unknownNotes.length === 1 && unknownNotes[0].includes("couldn't be read (GitHub answered 502)"), `its commits unread past the wait: the push left unknown, said once in the record over two ticks (${unknownNotes.length})`);
        // The round's record readable but not writable: the same as unreadable.
        const d = roundWorld();
        chmodSync(d.rdir, 0o500);
        let dx;
        let dres;
        try {
          dx = pubDeps(d, {}, {}, { pr: "open", head: X });
          dres = await reconcile(dx.d);
        } finally {
          chmodSync(d.rdir, 0o700);
        }
        ok(entryOf(d)?.pushed === "maybe" && readRecord(d.rdir).outcome === "env-failure" && renewed(dx.seq) && reconcileLines(dres).some((l) => l.includes("couldn't be written (")) && !reconcileLines(dres).some((l) => l.includes("stopped on an error")), "a round's own record that can't be written for now: its push left unsettled, said, the claim renewed");
        // Its directory can't be looked at (the runs directory unsearchable as the push is settled, searchable again by
        // the ticket's read): the same.
        const e = roundWorld();
        const ex = pubDeps(e, {}, {}, { pr: "open", head: "f".repeat(40), commits: { shas: [H, X] } });
        const gh0 = ex.d.github!;
        ex.d.github = { ...gh0, commits: async (k) => { const got = await gh0.commits(k); chmodSync(runsDir(e.state), 0o600); return got; } };
        const gql0 = ex.d.gql;
        ex.d.gql = async (q, v) => { chmodSync(runsDir(e.state), 0o700); return gql0(q, v); };
        let eres;
        try {
          eres = await reconcile(ex.d);
        } finally {
          chmodSync(runsDir(e.state), 0o700);
        }
        ok(entryOf(e)?.pushed === "maybe" && readRecord(e.rdir).outcome === "env-failure" && renewed(ex.seq) && reconcileLines(eres).some((l) => l.includes("couldn't be looked at (")) && !reconcileLines(eres).some((l) => l.includes("stopped on an error")), "a round's own directory that can't be looked at for now: its push left unsettled, said, the claim renewed");
        // A stop between the round's record made published and its entry's push: the next tick keeps its report again.
        const f = roundWorld();
        await reconcile(pubDeps(f, {}, {}, { pr: "open", head: "f".repeat(40), commits: "fail" }).d);
        const staleFate = readReading(f.rdir)?.report.fate;
        chmodSync(f.dir, 0o500);
        try {
          await reconcile(pubDeps(f, {}, {}, { pr: "open", head: X }).d);
        } finally {
          chmodSync(f.dir, 0o700);
        }
        const stopped = readRecord(f.rdir).outcome === "published" && entryOf(f)?.pushed === "maybe";
        await reconcile(pubDeps(f, {}, {}, { pr: "open", head: X }).d);
        ok(staleFate === "round environment end" && stopped && entryOf(f)?.pushed === "yes" && readReading(f.rdir)?.report.fate === "round pushed", `stopped between its own record made published and its entry's push: the next tick settles the push and keeps its report again (${staleFate}, ${stopped}, ${readReading(f.rdir)?.report.fate})`);
      }
      // A round's own record that isn't this run's round: left as it is, said (one row per guard).
      for (const [what, shape] of [
        ["of another published run", (r: RunRecord) => { if (r.round) r.round.published = "run-elsewhere"; }],
        ["of another ticket", (r: RunRecord) => { r.ticket = "SMD-8"; }],
        ["of another round's number", (r: RunRecord) => { if (r.round) r.round.n = 2; }],
      ] as const) {
        const g = roundWorld({}, shape);
        const gres = await reconcile(pubDeps(g, {}, {}, { pr: "open", head: X }).d);
        ok(readRecord(g.rdir).outcome === "env-failure" && entryOf(g)?.pushed === "yes" && reconcileLines(gres).some((l) => l.includes("isn't this run's round 1")), `a round's own record ${what}, its push landed: left an environment end, said, the entry settled landed`);
      }
    });

    await section("a round's push that may or may not have landed is settled from the PR: its head, then its commits (SMD-5327 PR 2a)", async () => {
      const X = "d".repeat(40);
      const Y = "e".repeat(40);
      const maybe = (more: Partial<NonNullable<RunRecord["rounds"]>[number]> = {}) => pubWorld((r) => { r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "maybe", endedAt: "2026-12-01T01:00:00.000Z", ...more }]; });
      const settled = async (gs: GhScenario, more = {}) => {
        const w = maybe(more);
        const x = pubDeps(w, {}, {}, { pr: "open", ci: { finished: false, runs: 1, failed: [] }, ...gs });
        await reconcile(x.d);
        return { pushed: readRecord(w.dir).rounds?.[0]?.pushed, seq: x.seq };
      };
      const atHead = await settled({ head: X });
      ok(atHead.pushed === "yes" && !atHead.seq.includes("gh:commits"), "the round's head is the PR's head: landed, the PR's commits not read");
      ok((await settled({ head: Y, commits: { shas: [H, X, Y] } })).pushed === "yes", "someone pushed over it since: its head among the PR's commits, landed");
      ok((await settled({ head: H, commits: { shas: [H] } })).pushed === "no", "neither the head nor among the commits: it didn't land");
      ok((await settled({ head: H, commits: "fail" })).pushed === "maybe", "the commits can't be read: left a maybe, read again next tick");
      ok((await settled({ head: H, commits: { shas: [H], more: true } })).pushed === "maybe", "as many commits as GitHub lists, the head not among them: left a maybe");
      const unknownNote = (w: { dir: string }): string[] => readRecord(w.dir).notes.filter((t) => t.startsWith("step 0: whether rework round 1's push landed is left unknown"));
      const within = maybe();
      await reconcile(pubDeps(within, {}, {}, { pr: "open", head: H, commits: "fail" }).d);
      ok(readRecord(within.dir).rounds?.[0]?.pushed === "maybe" && unknownNote(within).length === 0, `the commits unread within the wait: no "left unknown" note, as it is read again (the tidy; ${unknownNote(within).length})`);
      const listed = maybe();
      await reconcile(pubDeps(listed, {}, {}, { pr: "open", head: H, commits: { shas: [H], more: true } }).d);
      ok(unknownNote(listed).length === 1 && unknownNote(listed)[0].endsWith("PR #12 has as many commits as GitHub lists"), `as many commits as GitHub lists: the push left unknown, said in the record (the tidy; ${unknownNote(listed).length})`);
      ok((await settled({ head: X }, { pushed: undefined, endedAt: undefined })).pushed === "yes", "a head written with no outcome and no end (killed mid-push) is settled the same way");
      ok((await settled({ pr: "merged", head: X })).pushed === "yes" && (await settled({ pr: "closed", head: H, commits: { shas: [H] } })).pushed === "no", "the PR merged or closed meanwhile: settled all the same, before its end is settled, landed or not (review pass 1)");
      // Merged with its commits unread: the PR's end waits a tick, since it is settled once and a read again may settle the
      // push; a list cut short won't read otherwise, so the end is settled and the push left unknown (review pass 2).
      const held = maybe();
      const hx = pubDeps(held, {}, {}, { pr: "merged", head: H, commits: "fail" });
      const hres = await reconcile(hx.d);
      const hrec = readRecord(held.dir);
      ok(hrec.outcome === null && hrec.rounds?.[0]?.pushed === "maybe" && !hx.fetchCalls.some((c) => c.url.includes("/release")) && comments(hx.gqlCalls) === 0 && reconcileLines(hres).some((l) => l.includes("its end waits for the next tick")), "merged, the commits unread: nothing settled, released or said, its end left for the next tick");
      const hy = pubDeps(held, {}, {}, { pr: "merged", head: H, commits: { shas: [H, X] } });
      await reconcile(hy.d);
      ok(readRecord(held.dir).rounds?.[0]?.pushed === "yes" && readRecord(held.dir).prEnd?.state === "merged", "the next tick reads the commits: the push settled, then the PR's end");
      // Every end waits on such a read, not only a merged or closed PR's: a hand-over, a claim taken, and a PR found merged
      // on the read again after a renewal on a closed ticket (review pass 3).
      for (const [what, f, g, gs] of [
        ["changes asked for", {}, {}, { by: ["maintainer"] }],
        ["the ticket assigned", {}, { assignee: "Someone" }, {}],
        ["the claim ended by board-sync", { renew: "ended" as const }, {}, {}],
        ["merged on the read again after a closed ticket's renewal", { renew: "closed" as const }, {}, { prSeq: ["open", "merged"] as ("open" | "merged")[] }],
        ["the brain having no such claim", { renew: "notfound" as const }, {}, {}],
      ] as const) {
        const v = maybe();
        const vx = pubDeps(v, f, g, { pr: "open", head: H, commits: "fail", ...gs });
        const vr = await reconcile(vx.d);
        const vrec = readRecord(v.dir);
        ok(vrec.outcome === null && vrec.rounds?.[0]?.pushed === "maybe" && !vx.fetchCalls.some((c) => c.url.includes("/release")) && comments(vx.gqlCalls) === 0 && updates(vx.seq).length === 0 && reconcileLines(vr).some((l) => l.includes("its end waits for the next tick")) && hasToken(claimsDir(v.runnerDir), "claim-1"), `${what}, the round's commits unread: its end waits a tick, nothing released or written, its token kept`);
      }
      const asked = maybe();
      await reconcile(pubDeps(asked, {}, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] }).d);
      await reconcile(pubDeps(asked, {}, {}, { pr: "open", head: H, commits: { shas: [H, X] }, by: ["maintainer"] }).d);
      ok(readRecord(asked.dir).rounds?.[0]?.pushed === "yes" && readRecord(asked.dir).prEnd?.state === "handed", "the next tick reads the commits: the push settled, then the hand-over");
      // The wait is bounded: a round that ended over a day ago holds its published run's end no longer (review pass 3).
      const stale = maybe({ endedAt: "2026-11-29T00:00:00.000Z" });
      const sr = await reconcile(pubDeps(stale, {}, {}, { pr: "merged", head: H, commits: "fail" }).d);
      ok(readRecord(stale.dir).prEnd?.state === "merged" && readRecord(stale.dir).rounds?.[0]?.pushed === "maybe" && reconcileLines(sr).some((l) => l.includes("left unknown")), "merged, the commits unread, the round ended over a day ago: the end settled, the push left unknown, said");
      // A round's entry its round's settle hasn't reached (its leftovers not ended, its record torn): a head written with no
      // end and its session not yet said started is still a push to read, its wait bounded from its read time and a run's
      // longest (review pass 4).
      const open = (readAt: string) => pubWorld((r) => { r.rounds = [{ n: 1, run: "rr", readAt, sessionStarted: false, pushedHead: X }]; });
      const atX = open("2026-12-01T23:00:00.000Z");
      await reconcile(pubDeps(atX, {}, {}, { pr: "merged", head: X }).d);
      ok(readRecord(atX.dir).rounds?.[0]?.pushed === "yes" && readRecord(atX.dir).prEnd?.state === "merged", "an entry not yet ended, its head written, its session not said started: its push read, landed, before the PR's end");
      const fresh = open("2026-12-01T23:00:00.000Z");
      const fr = await reconcile(pubDeps(fresh, {}, {}, { pr: "merged", head: H, commits: "fail" }).d);
      ok(readRecord(fresh.dir).outcome === null && reconcileLines(fr).some((l) => l.includes("its end waits for the next tick")), "such an entry with the commits unread, read an hour ago: the end waits, bounded from its read time");
      // Its head not among the commits yet: its round's leftovers may still push, so no "didn't land" while the wait lasts;
      // past it, didn't land (review pass 5).
      const notYet = open("2026-12-01T23:00:00.000Z");
      const ny = await reconcile(pubDeps(notYet, {}, {}, { pr: "open", head: H, commits: { shas: [H] } }).d);
      ok(readRecord(notYet.dir).rounds?.[0]?.pushed === undefined && reconcileLines(ny).some((l) => l.includes("isn't among") && l.includes("read again next tick")), "an entry not yet ended, its head not among the commits: not settled as no push while its wait lasts");
      const longGone = open("2026-11-28T00:00:00.000Z");
      await reconcile(pubDeps(longGone, {}, {}, { pr: "open", head: H, commits: { shas: [H] } }).d);
      ok(readRecord(longGone.dir).rounds?.[0]?.pushed === "no", "past its wait, the head not among the commits: it didn't land");
      // A merged or closed PR's commits are fixed: an entry not yet ended whose head isn't among them didn't land, at once
      // (review pass 6).
      const mergedNot = open("2026-12-01T23:00:00.000Z");
      await reconcile(pubDeps(mergedNot, {}, {}, { pr: "merged", head: H, commits: { shas: [H] } }).d);
      ok(readRecord(mergedNot.dir).rounds?.[0]?.pushed === "no" && readRecord(mergedNot.dir).prEnd?.state === "merged", "merged, an entry not yet ended whose head isn't among its commits: didn't land, and the end settled, with no wait");
      // A time ahead of the clock is out of the wait (review pass 6).
      const ahead = open("2027-03-01T00:00:00.000Z");
      await reconcile(pubDeps(ahead, {}, {}, { pr: "open", head: H, commits: { shas: [H] } }).d);
      ok(readRecord(ahead.dir).rounds?.[0]?.pushed === "no", "an entry read at a time ahead of the clock: out of the wait, its head not among the commits, didn't land");
      const aheadEnd = maybe({ endedAt: "2027-03-01T00:00:00.000Z" });
      await reconcile(pubDeps(aheadEnd, {}, {}, { pr: "merged", head: H, commits: "fail" }).d);
      ok(readRecord(aheadEnd.dir).prEnd?.state === "merged", "a round ended at a time ahead of the clock, its commits unread: no wait, the end settled");
      const old = open("2026-11-28T00:00:00.000Z");
      await reconcile(pubDeps(old, {}, {}, { pr: "merged", head: H, commits: "fail" }).d);
      ok(readRecord(old.dir).prEnd?.state === "merged" && roundPushOf(readRecord(old.dir).rounds![0]!) === "maybe", "read days ago: past the bound, the end settled, the push left unknown");
      // A hold on a hand-over renews the claim all the same, a day's token raised to a week (review pass 4).
      const dayToken = maybe();
      writeToken(claimsDir(dayToken.runnerDir), { id: "claim-1", token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
      const dx = pubDeps(dayToken, {}, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] });
      await reconcile(dx.d);
      ok(readRecord(dayToken.dir).outcome === null && renewLease(dx.fetchCalls) === 604800 && readToken(claimsDir(dayToken.runnerDir), "claim-1").lease_seconds === 604800, "a hand-over held for the push's read: the claim renewed for a week, its token's lease raised");
      // A held renewal's answer is read: a revival naming a claim made meanwhile is recorded, since that reply alone
      // names it, and no lease's end is written for it (review pass 5).
      const revived = maybe();
      const rx = pubDeps(revived, { renew: "revived" }, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] });
      await reconcile(rx.d);
      const rrec = readRecord(revived.dir);
      ok(rrec.outcome === null && typeof rrec.claimLost?.why === "string" && rrec.leaseEnd === undefined, "a held hand-over whose renewal revived the claim with another made meanwhile: the loss recorded, no lease's end written");
      await reconcile(pubDeps(revived, {}, {}, { pr: "open", head: H, commits: { shas: [H, X] } }).d);
      ok(readRecord(revived.dir).prEnd?.state === "taken", "the next tick, the hand-over gone and the commits read: the loss settles it as taken");
      // Within the lease as last known no lapse was possible: the new end is written; past it, none (review pass 6).
      const plain = maybe();
      updateRecord(plain.dir, (r) => { r.leaseEnd = "2026-12-05T00:00:00.000Z"; });
      await reconcile(pubDeps(plain, {}, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] }).d);
      ok(readRecord(plain.dir).leaseEnd !== "2026-12-05T00:00:00.000Z" && typeof readRecord(plain.dir).leaseEnd === "string", "a held renewal that lands within the lease as last known: its new end written");
      const lapsedHold = maybe();
      updateRecord(lapsedHold.dir, (r) => { r.leaseEnd = "2026-11-20T00:00:00.000Z"; });
      await reconcile(pubDeps(lapsedHold, {}, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] }).d);
      ok(readRecord(lapsedHold.dir).leaseEnd === "2026-11-20T00:00:00.000Z", "past the lease as last known: no end written, so the next tick still checks for a lapse");
      // The renewal's other answers while an end waits: a retry is said; a claim taken on the normal path is recorded too
      // (review pass 6).
      const una = maybe();
      const ur = await reconcile(pubDeps(una, { renew: "unattributed" }, {}, { pr: "open", head: H, commits: "fail", by: ["maintainer"] }).d);
      ok(reconcileLines(ur).some((l) => l.includes("its claim's renewal, while its end waits")), "a held renewal the registry can't attribute: said");
      const claimed = maybe();
      await reconcile(pubDeps(claimed, { renew: "claimed" }, {}, { pr: "open", head: H, commits: "fail" }).d);
      ok(readRecord(claimed.dir).outcome === null && typeof readRecord(claimed.dir).claimLost?.why === "string", "the normal renewal says the work is claimed while an end waits: the loss recorded for the next tick");
      const goneTicket = maybe();
      const gx = pubDeps(goneTicket, {}, { readFail: "gone" }, { pr: "open", head: H, commits: "fail" });
      await reconcile(gx.d);
      ok(readRecord(goneTicket.dir).outcome === null && gx.fetchCalls.some((c) => c.url.includes("/renew")), "the ticket gone from Linear, held for the push's read: renewed all the same");
      const cut = maybe();
      await reconcile(pubDeps(cut, {}, {}, { pr: "closed", head: H, commits: { shas: [H], more: true } }).d);
      ok(readRecord(cut.dir).prEnd?.state === "closed" && readRecord(cut.dir).rounds?.[0]?.pushed === "maybe", "closed, its commits cut short: the end settled, the push left unknown, since a read again would read the same");
      const pr = await settled({ pr: "fail" as const });
      ok(pr.pushed === "maybe" && !pr.seq.includes("gh:commits"), "the PR can't be read: nothing settled");
    });

    await section("CI is read and said on the head the runner last pushed, a round's once its push landed, once for each such head (SMD-5327 PR 2a)", async () => {
      const X = "d".repeat(40);
      const w = pubWorld((r) => { r.ci = { head: H, failed: [] }; r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "yes", endedAt: "2026-12-01T01:00:00.000Z" }]; });
      const x = pubDeps(w, {}, {}, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: ["Brain Checks"] } });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(x.seq.includes("gh:ci") && rec.ci?.head === X && rec.ci.failed.join() === "Brain Checks", "CI said on the first run's head before; the round's head is read and recorded");
      ok(comments(x.gqlCalls) === 1 && commentBody(x.gqlCalls).includes(X.slice(0, 12)) && updates(x.seq).join() === "update:-:labels", "its result commented, naming the round's head, and a failure labels the ticket for a person");
      ok(rec.firstCi?.head === H && rec.firstCi.failed.length === 0, "the first run's CI word is kept apart, for the report's first go (review pass 3)");
      const again = pubDeps(w, {}, {}, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: [] } });
      await reconcile(again.d);
      ok(!again.seq.includes("gh:ci") && comments(again.gqlCalls) === 0, "said once for that head");
      const open = pubWorld((r) => { r.ci = { head: H, failed: [] }; r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "maybe", endedAt: "2026-12-01T01:00:00.000Z" }]; });
      const y = pubDeps(open, {}, {}, { pr: "open", head: H, commits: "fail", ci: { finished: true, runs: 1, failed: [] } });
      const yr = await reconcile(y.d);
      ok(!y.seq.includes("gh:ci") && reconcileLines(yr).some((l) => l.includes("CI waits")), "a round's push unsettled: the head isn't known, so CI waits, saying so");
      // An earlier head's CI comment and relabel still owed (Linear refusing them), and CI then finishing on the round's head:
      // one comment and at most one relabel owed, and a pass drops the relabel owed for the earlier failure (review pass 1).
      const owedFrom = (label: "ci" | "other") => {
        return pubWorld((r) => {
          r.ci = { head: H, failed: ["Brain Checks"] };
          r.owed = [{ kind: "comment", why: "ci", at: "t1", about: "ci" }, label === "ci" ? { kind: "label", why: "CI failed", at: "t1", about: "ci" } : { kind: "label", why: "taken", at: "t1" }];
          r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "yes", endedAt: "2026-12-01T01:00:00.000Z" }];
        });
      };
      const passed = owedFrom("ci");
      await reconcile(pubDeps(passed, {}, { commentOk: false, updateOk: false }, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: [] } }).d);
      const po = readRecord(passed.dir).owed;
      ok(readRecord(passed.dir).ci?.head === X && po.filter((o) => o.kind === "comment" && o.about === "ci").length === 1 && !po.some((o) => o.kind === "label"), "CI passed on the round's head: one CI comment owed, and the relabel owed for the earlier head's failure dropped");
      const red2 = owedFrom("ci");
      await reconcile(pubDeps(red2, {}, { commentOk: false, updateOk: false }, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: ["Brain Checks"] } }).d);
      const ro = readRecord(red2.dir).owed;
      ok(ro.filter((o) => o.kind === "comment" && o.about === "ci").length === 1 && ro.filter((o) => o.kind === "label").length === 1, "CI failed on the round's head too: still one CI comment and one relabel owed");
      const fresh = pubWorld((r) => { r.ci = { head: H, failed: [] }; r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "yes", endedAt: "2026-12-01T01:00:00.000Z" }]; });
      await reconcile(pubDeps(fresh, {}, { commentOk: false, updateOk: false }, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: ["Brain Checks"] } }).d);
      ok(readRecord(fresh.dir).owed.some((o) => o.kind === "label" && o.about === "ci"), "the relabel step 0 owes for a CI failure is marked as CI's, so a later pass can drop it (review pass 2)");
      const otherLabel = owedFrom("other");
      await reconcile(pubDeps(otherLabel, {}, { commentOk: false, updateOk: false }, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: [] } }).d);
      ok(readRecord(otherLabel.dir).owed.some((o) => o.kind === "label" && o.why === "taken"), "a relabel owed for another reason stays, whatever CI says");
      const otherRed = owedFrom("other");
      await reconcile(pubDeps(otherRed, {}, { commentOk: false, updateOk: false }, { pr: "open", head: X, ci: { finished: true, runs: 1, failed: ["Brain Checks"] } }).d);
      ok(readRecord(otherRed.dir).owed.filter((o) => o.kind === "label").length === 1, "CI failing with a relabel owed for another reason: that relabel does it, no second owed (review pass 4)");
      const before = pubWorld((r) => { r.rounds = [{ n: 1, run: "rr", readAt: "2026-12-01T00:00:00.000Z", sessionStarted: true, pushedHead: X, pushed: "no", endedAt: "2026-12-01T01:00:00.000Z" }]; });
      const z = pubDeps(before, {}, {}, { pr: "open", head: H, ci: { finished: true, runs: 1, failed: [] } });
      await reconcile(z.d);
      ok(z.seq.includes("gh:ci") && readRecord(before.dir).ci?.head === H, "a round whose push didn't land leaves the head before it: CI on the first run's head");
    });

    await section("a run that stopped during its publish: the App's PR from its branch makes it published; none leaves it", async () => {
      const w = world((r) => { r.step = "publish"; r.head = H; });
      const x = pubDeps(w, {}, {}, { prs: [PR15], pr: "open" });
      const res = await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.pr === 15 && rec.outcome === null && rec.notes.some((n) => n.includes("PR #15")) && res.reports[0]?.kind === "published", "its PR found: published, said in its record");
      ok(readToken(claimsDir(w.runnerDir), "claim-1").lease_seconds === 604800 && renewLease(x.fetchCalls) === 604800, "its claim's lease a week, as the publish would have set it, and renewed so");
      ok(comments(x.gqlCalls) === 1 && commentBody(x.gqlCalls).includes("pull/15") && x.seq.indexOf("gh:pr 15") < x.seq.indexOf("comment"), "its PR read first, then its link said on the ticket");
      const owing = world((r) => { r.step = "publish"; r.head = H; r.owed = [{ kind: "comment", why: "link", at: "t" }]; });
      const ow = pubDeps(owing, {}, {}, { prs: [PR15], pr: "open" });
      await reconcile(ow.d);
      ok(readRecord(owing.dir).pr === 15 && readRecord(owing.dir).owed.length === 0 && comments(ow.gqlCalls) === 1, "a link the live run already owed isn't owed again: said once");
      for (const [what, prs] of [["no PR of the App's", []], ["the lookup failing", "fail"]] as const) {
        const v = world((r) => { r.step = "publish"; });
        const y = pubDeps(v, {}, {}, { prs });
        const ry = await reconcile(y.d);
        const left = readRecord(v.dir);
        ok(left.pr === null && left.outcome === null && hasToken(claimsDir(v.runnerDir), "claim-1") && y.seq.includes("renew") && !y.seq.includes("release") && comments(y.gqlCalls) === 0 && ry.reports[0]?.kind === "publishing", `${what}: left as it is, its claim held and renewed meanwhile`);
      }
      const tokenless = world((r) => { r.step = "publish"; r.head = H; }, false);
      const p = pubDeps(tokenless, {}, {}, { prs: [] });
      const rp = await reconcile(p.d);
      ok(p.seq.includes("gh:prsFrom") && rp.reports[0]?.kind === "publishing" && readRecord(tokenless.dir).outcome === null, "its token gone: GitHub read first, not settled blind");
    });

    await section("what the PR and the token say, not what the record last held", async () => {
      const w = pubWorld();
      const theirs = "e".repeat(40);
      const x = pubDeps(w, {}, {}, { pr: "closed", head: theirs });
      await reconcile(x.d);
      ok(x.deletes.length === 1 && x.deletes[0].expect === theirs, "a closed PR's branch is deleted at the PR's own head (a person pushed to it), not the head the runner pushed");
      const day = pubWorld();
      writeToken(claimsDir(day.runnerDir), { id: "claim-1", token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
      const y = pubDeps(day, {}, {}, { pr: "open" });
      await reconcile(y.d);
      ok(renewLease(y.fetchCalls) === 604800 && readToken(claimsDir(day.runnerDir), "claim-1").lease_seconds === 604800, "a token left at a day while its PR is open is raised to a week, and renewed so (no weekend lapse)");
      const two = world((r) => { r.step = "publish"; r.head = H; });
      const z = pubDeps(two, {}, {}, { prs: [{ number: 16, url: "https://github.com/owner/name/pull/16", createdAt: "2099-01-01T00:00:00Z" }, PR15], pr: "merged" });
      await reconcile(z.d);
      const rec = readRecord(two.dir);
      ok(rec.pr === 16 && z.seq.includes("gh:pr 16"), "of the App's PRs from the branch, the newest is the run's");
      const bodies = commentBodies(z.gqlCalls);
      ok(bodies.length === 1 && bodies[0].includes("pull/16") && bodies[0].includes("merged") && isFinished(rec) && rec.notes.some((n) => n.includes("link was dropped")), "an adopted PR already merged: one comment, that it merged (with its link); the owed link dropped, said in the record");
      const quiet = world((r) => { r.step = "publish"; r.head = H; });
      await reconcile(pubDeps(quiet, {}, { commentOk: false }, { prs: [PR15], pr: "merged", del: "gone" }).d);
      const both = readRecord(quiet.dir);
      ok(both.owed.map((o) => o.about).join() === "merged" && both.branchEnd === "deleted", "Linear refusing the comment leaves it owed; a branch GitHub had already deleted counts as deleted");
      const next = pubDeps(quiet);
      await reconcile(next.d);
      const said = commentBodies(next.gqlCalls);
      ok(said.length === 1 && said[0].includes("merged") && said[0].includes("is deleted") && isFinished(readRecord(quiet.dir)), "the next tick says it");
      const pair = pubWorld((r) => { r.outcome = "published"; r.prEnd = { state: "merged", at: "t" }; r.branchEnd = "deleted"; r.claimEnd = "released"; r.owed = [{ kind: "comment", why: "c", at: "t1", about: "ci" }, { kind: "comment", why: "m", at: "t2", about: "merged" }]; r.ci = { head: H, failed: [] }; });
      const tt = pubDeps(pair);
      await reconcile(tt.d);
      const twoSaid = commentBodies(tt.gqlCalls);
      ok(twoSaid.length === 2 && twoSaid[0].includes("CI passed") && twoSaid[1].includes("merged") && isFinished(readRecord(pair.dir)), "two comments owed: both said in one tick, in the order owed");
    });

    await section("an earlier run's PR from the same branch name is not this run's", async () => {
      for (const [what, createdAt] of [["opened before the run began", "2020-01-01T00:00:00Z"], ["with no time GitHub gave", null]] as const) {
        const w = world((r) => { r.step = "publish"; r.head = H; });
        const x = pubDeps(w, {}, {}, { prs: [{ number: 12, url: "https://github.com/owner/name/pull/12", createdAt }], pr: "closed" });
        await reconcile(x.d);
        const rec = readRecord(w.dir);
        ok(rec.pr === null && rec.outcome === null && hasToken(claimsDir(w.runnerDir), "claim-1") && comments(x.gqlCalls) === 0 && !x.seq.includes("gh:pr 12") && !x.seq.includes("release"), `a PR ${what}: not adopted, the run left for the owed-publish retry, its claim held`);
      }
    });

    await section("a closed PR's Linear writes wait for its release; its branch waits for a PR stacked on it", async () => {
      const w = pubWorld();
      const x = pubDeps(w, { brain: "down" }, {}, { pr: "closed" });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.outcome === "published" && x.deletes.length === 1 && updates(x.seq).length === 0 && comments(x.gqlCalls) === 0 && ["release", "move", "label", "comment"].every((k) => rec.owed.some((o) => o.kind === k)), "the brain down: its branch deleted, but no Linear write or comment while its release is owed");
      const y = pubDeps(w, { release: "already-closed" });
      await reconcile(y.d);
      ok(isFinished(readRecord(w.dir)) && updates(y.seq).length === 0 && comments(y.gqlCalls) === 0, "the release then finds board-sync had ended it (the ticket closed): the ticket left as it is");
      const v = pubWorld();
      const z = pubDeps(v, {}, {}, { pr: "merged", based: [77] });
      await reconcile(z.d);
      ok(z.deletes.length === 0 && readRecord(v.dir).owed.map((o) => o.kind).join() === "branch" && commentBody(z.gqlCalls).includes("Deleting its branch"), "an open PR based on its branch: the deletion waits, owed, and the comment says so");
      const z2 = pubDeps(v, {}, {}, { based: "fail" });
      await reconcile(z2.d);
      ok(z2.deletes.length === 0 && readRecord(v.dir).owed.length === 1, "a stacked-PR read that fails: still owed");
      const z3 = pubDeps(v, {}, {}, { based: [] });
      await reconcile(z3.d);
      ok(z3.deletes.length === 1 && isFinished(readRecord(v.dir)), "once none is based on it, it is deleted");
    });

    await section("what the comments say happened is what did", async () => {
      const w = pubWorld();
      const x = pubDeps(w, { release: "already-closed" }, {}, { pr: "merged" });
      await reconcile(x.d);
      ok(readRecord(w.dir).claimEnd === "ended" && commentBody(x.gqlCalls).includes("already been ended") && !commentBody(x.gqlCalls).includes("The runner released"), "a claim board-sync ended first: the merged comment says so, not that the runner released it");
      const v = pubWorld();
      const y = pubDeps(v, {}, {}, { pr: "merged" });
      await reconcile(y.d);
      ok(readRecord(v.dir).claimEnd === "released" && commentBody(y.gqlCalls).includes("The runner released its claim"), "the runner's own release: said so");
      const u = pubWorld();
      const z = pubDeps(u, { renew: "ended-closed", release: "already-closed" }, {}, { pr: "open" });
      await reconcile(z.d);
      const body = commentBody(z.gqlCalls);
      ok(body.includes("Board-sync released the claim because the ticket closed while its PR was open. The runner no longer renews its claim") && !/: [A-Za-z][^.]*: /.test(body.split("\n")[2] ?? ""), "the taken comment says why in one sentence");
    });

    await section("a release whose hand-back stands doesn't hold the Linear writes back while it is owed", async () => {
      const w = pubWorld();
      const x = pubDeps(w, { renew: "revived", release: "error" }, {}, { pr: "open" });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.owed.map((o) => o.kind).join() === "release" && updates(x.seq).join() === "update:-:labels" && comments(x.gqlCalls) === 1, "taken, its release failing: labelled and told all the same, the release alone left owed");
    });

    await section("a ticket that closed while its PR was open: the PR is read again first, so a merge isn't taken for a take-over", async () => {
      const w = pubWorld();
      const x = pubDeps(w, { renew: "closed", release: "already-closed" }, {}, { prSeq: ["open", "merged"] });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(rec.prEnd?.state === "merged" && rec.outcome === "published" && x.deletes.length === 1 && commentBody(x.gqlCalls).includes("merged"), "merged between the two reads: settled merged, its branch deleted");
      const v = pubWorld();
      const y = pubDeps(v, { renew: "closed" }, {}, { prSeq: ["open", "open"] });
      await reconcile(y.d);
      ok(readRecord(v.dir).prEnd?.state === "taken", "still open: taken");
    });

    await section("a move to In Progress the PR no longer wants is dropped; a ticket gone from Linear is let go", async () => {
      const stale = (more: (r: RunRecord) => void = () => {}) => pubWorld((r) => { r.owed = [{ kind: "move", why: "m", at: "t", to: "In Progress" }]; more(r); });
      const w = stale();
      const x = pubDeps(w, {}, { state: { name: "Todo", type: "unstarted" } }, { pr: "merged" });
      await reconcile(x.d);
      ok(!updates(x.seq).some((u) => u.startsWith("update:st-ip")) && readRecord(w.dir).notes.some((n) => n.includes("move of SMD-9 to In Progress was dropped")) && isFinished(readRecord(w.dir)), "merged: the owed move to In Progress dropped, said in the record");
      const v = stale();
      const y = pubDeps(v, {}, { state: { name: "Todo", type: "unstarted" }, assignee: "Ada" }, { pr: "open" });
      await reconcile(y.d);
      ok(!updates(y.seq).some((u) => u.startsWith("update:st-ip")) && readRecord(v.dir).prEnd?.state === "handed", "handed to a person: dropped too");
      const open = stale();
      const z = pubDeps(open, {}, { state: { name: "Todo", type: "unstarted" } }, { pr: "open" });
      await reconcile(z.d);
      ok(updates(z.seq).includes("update:st-ip:-"), "still open and held: the owed move to In Progress made");
      const gone = pubWorld();
      const g = pubDeps(gone, {}, { readFail: "gone" }, { pr: "open" });
      await reconcile(g.d);
      const rg = readRecord(gone.dir);
      ok(rg.prEnd?.state === "taken" && rg.prEnd.why?.includes("gone from Linear") && !g.seq.includes("renew") && g.seq.includes("release") && isFinished(rg), "its ticket gone from Linear: let go, its claim released, nothing renewed (the label and comment dropped with the ticket)");
    });

    await section("past the lease's end, a renewal that doesn't say it revived the claim has the ticket's claims listed (an earlier answer may be lost)", async () => {
      const lapsed = () => pubWorld((r) => { r.leaseEnd = "2026-11-15T00:00:00Z"; });
      const w = lapsed();
      const x = pubDeps(w, { list: "other" }, {}, { pr: "open", ci: { finished: true, runs: 1, failed: [] } });
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      ok(x.seq.includes("list") && rec.prEnd?.state === "taken" && rec.prEnd.why?.includes("another claim was made or renewed") && !x.seq.includes("gh:ci"), "another claim made since the lease's end: taken, CI not said");
      const v = lapsed();
      const y = pubDeps(v, { list: "own" }, {}, { pr: "open" });
      await reconcile(y.d);
      ok(y.seq.includes("list") && readRecord(v.dir).outcome === null && readRecord(v.dir).leaseEnd === "2026-12-09T00:00:00.000Z", "only its own, and older ones: held, the lease's new end recorded");
      const again = pubDeps(v, {}, {}, { pr: "open" });
      await reconcile(again.d);
      ok(!again.seq.includes("list"), "within the lease's end: no listing");
      const u = lapsed();
      const z = pubDeps(u, { list: "fail" }, {}, { pr: "open", ci: { finished: true, runs: 1, failed: [] } });
      const rz = await reconcile(z.d);
      ok(readRecord(u.dir).outcome === null && readRecord(u.dir).leaseEnd === "2026-11-15T00:00:00Z" && !z.seq.includes("gh:ci") && reconcileLines(rz).some((l) => l.includes("listed again next tick")), "a listing that fails: nothing settled or recorded, listed again next tick");
      const r2 = lapsed();
      const q = pubDeps(r2, { renew: "revived" }, {}, { pr: "open" });
      await reconcile(q.d);
      ok(!q.seq.includes("list") && readRecord(r2.dir).prEnd?.state === "taken", "a renewal that says it revived the claim, naming another: taken from the reply, no listing needed");
      const paged = lapsed();
      const pg = pubDeps(paged, { list: "paged" }, {}, { pr: "open" });
      await reconcile(pg.d);
      ok(pg.seq.filter((x) => x === "list").length === 2 && readRecord(paged.dir).prEnd?.state === "taken", "the listing is read to its last page: another claim behind the cursor counts");
    });

    await section("a release only a person can mend holds nothing back; one a retry may land does", async () => {
      for (const [what, release, gone] of [["the brain has no such claim", "notfound", true], ["the claim not the key's", "refused", false], ["an operator must act", "unattributed-final", false]] as const) {
        const w = world(work);
        const x = deps(w, { release });
        await reconcile(x.d);
        const rec = readRecord(w.dir);
        ok(updates(x.seq).join() === "update:st-bl:labels" && comments(x.gqlCalls) === 1 && hasToken(claimsDir(w.runnerDir), "claim-1") === !gone && rec.owed.some((o) => o.kind === "release") === !gone, `${what}: handed back all the same (moved, relabelled, commented); its release ${gone ? "dropped, nothing to release, its token deleted" : "owed until a person acts, its token kept"}`);
        if (gone) ok(rec.claimEnd === "gone" && isFinished(rec), `${what}: settled, said how the claim ended`);
        else {
          const y = deps(w, { release });
          await reconcile(y.d);
          ok(y.seq.includes("release") && updates(y.seq).length === 0 && comments(y.gqlCalls) === 0, `${what}: the next tick retries the release alone, nothing said again`);
        }
      }
      const closed = pubWorld();
      const z = pubDeps(closed, { release: "refused" }, {}, { pr: "closed" });
      await reconcile(z.d);
      ok(updates(z.seq).join() === "update:st-bl:labels" && commentBody(z.gqlCalls).includes("Releasing its claim is owed"), "a closed PR whose release is refused: handed back, the comment saying the release is owed");
    });

    await section("a claim known lost while its PR can't be read: nothing written to the ticket until it can", async () => {
      const w = pubWorld((r) => { r.owed = [{ kind: "move", why: "m", at: "t", to: "In Progress" }, { kind: "comment", why: "c", at: "t", about: "pr-link" }]; });
      const x = pubDeps(w, { renew: "ended" }, { state: { name: "Todo", type: "unstarted" } }, { pr: "fail" });
      const res = await reconcile(x.d);
      ok(updates(x.seq).length === 0 && comments(x.gqlCalls) === 0 && readRecord(w.dir).owed.length === 2 && reconcileLines(res).some((l) => l.includes("wait until its claim and PR can be read")), "its claim ended, its PR unread: its owed move and link held back");
      const v = pubWorld();
      const y = pubDeps(v, { renew: "closed" }, {}, { prSeq: ["open"], pr: "fail" });
      await reconcile(y.d);
      ok(readRecord(v.dir).outcome === null && updates(y.seq).length === 0 && comments(y.gqlCalls) === 0, "its ticket closed and its PR not read again: left until it can be, not taken");
    });

    await section("a closed PR's hand-back after the runner's own relabel (CI failed) says it whole", async () => {
      const w = pubWorld((r) => { r.ci = { head: H, failed: ["Brain Checks"] }; });
      const x = pubDeps(w, {}, { labels: [HANDED, "other"] }, { pr: "closed" });
      await reconcile(x.d);
      ok(updates(x.seq).join() === "update:st-bl:-" && commentBody(x.gqlCalls).includes("back in Backlog, labelled for a person") && readRecord(w.dir).handed === undefined, "moved to Backlog, the label already the runner's: the hand-back counts whole, not as someone's");
    });

    await section("the lapse bound with no lease's end known is a day from the run's start; with a start that can't be read, the runner's own claim's making, and with that unlisted too, every other claim counts", async () => {
      // This start is past a week as well as a day, so the case after it (two days after its start) is the one that holds the bound to a day.
      const never = pubWorld((r) => { r.startedAt = "2026-11-01T00:00:00Z"; });
      const n2 = pubDeps(never, { list: "other" }, {}, { pr: "open" });
      await reconcile(n2.d);
      ok(n2.seq.includes("list") && readRecord(never.dir).prEnd?.state === "taken", "a record with no lease's end known reads its start plus a day, and past that lists");
      const w = pubWorld((r) => { r.startedAt = "2026-11-30T00:00:00Z"; });
      const x = pubDeps(w, { list: "other" }, {}, { pr: "open" });
      await reconcile(x.d);
      ok(x.seq.includes("list") && readRecord(w.dir).outcome === null, "two days after its start, a week's token: listed (the week's renewal may never have landed); a claim made before that bound isn't counted");
      const odd = pubWorld((r) => { r.startedAt = "not a time"; });
      const y = pubDeps(odd, { list: "own" }, {}, { pr: "open" });
      await reconcile(y.d);
      ok(y.seq.includes("list") && readRecord(odd.dir).outcome === null, "a start that can't be read: listed all the same, the runner's own claim's making the bound, so an older claim isn't counted");
      const odd1 = pubWorld((r) => { r.startedAt = "not a time"; });
      const q = pubDeps(odd1, { list: "other" }, {}, { pr: "open" });
      await reconcile(q.d);
      ok(readRecord(odd1.dir).prEnd?.state === "taken", "a bound that can't be read: another claim made after the runner's own counts");
      const odd2 = pubWorld((r) => { r.startedAt = "not a time"; });
      await reconcile(pubDeps(odd2, { list: "noown" }, {}, { pr: "open" }).d);
      ok(readRecord(odd2.dir).prEnd?.state === "taken", "no bound, and the runner's own claim not in the listing: every other claim counts");
    });

    await section("the token is kept until the record says how the claim ended", async () => {
      if (process.getuid?.() === 0) {
        console.log("  - root ignores a directory's mode: these cases run as anyone else");
        return;
      }
      const w = world(work);
      const x = deps(w, { release: "ended", onRelease: () => chmodSync(w.dir, 0o500) });
      await reconcile(x.d);
      chmodSync(w.dir, 0o700);
      ok(hasToken(claimsDir(w.runnerDir), "claim-1") && updates(x.seq).length === 0, "the record write after an ended release failing: the token kept, nothing written to Linear");
      const y = deps(w, { release: "ended" });
      await reconcile(y.d);
      ok(updates(y.seq).length === 0 && comments(y.gqlCalls) === 0 && !hasToken(claimsDir(w.runnerDir), "claim-1") && readRecord(w.dir).claimEnd === "ended", "the next tick releases again, finds it ended, and leaves the ticket alone: never read as its own release landing");
      const v = pubWorld();
      const z = pubDeps(v, { renew: "notfound", onRenew: () => chmodSync(v.dir, 0o500) }, {}, { pr: "open" });
      await reconcile(z.d);
      chmodSync(v.dir, 0o700);
      ok(hasToken(claimsDir(v.runnerDir), "claim-1") && readRecord(v.dir).outcome === null, "a renewal answering no such claim, its settle's write failing: the token kept");
      const z2 = pubDeps(v, { renew: "notfound" }, {}, { pr: "open" });
      await reconcile(z2.d);
      ok(readRecord(v.dir).claimEnd === "gone" && !commentBody(z2.gqlCalls).includes("token for the claim is gone"), "the next tick settles it as gone, not as a lost token");
    });

    await section("a release only a person could mend, then ended: what landed stays, what was still owed is dropped", async () => {
      const w = world(work);
      const x = deps(w, { release: "refused" });
      await reconcile(x.d);
      ok(updates(x.seq).join() === "update:st-bl:labels" && comments(x.gqlCalls) === 1 && readRecord(w.dir).owed.map((o) => o.kind).join() === "release", "stuck: handed back, its release alone left owed");
      const y = deps(w, { release: "ended" });
      await reconcile(y.d);
      const rec = readRecord(w.dir);
      ok(isFinished(rec) && rec.claimEnd === "ended" && !rec.notes.some((n) => n.includes("hand-back was dropped")) && !hasToken(claimsDir(w.runnerDir), "claim-1"), "the operator's release: settled, its token deleted, no note claiming a hand-back was dropped");
      const down = world(work);
      await reconcile(deps(down, { release: "refused" }, { updateOk: false, commentOk: false }).d);
      ok(readRecord(down.dir).owed.map((o) => o.kind).sort().join() === "comment,label,move,release", "stuck with Linear down: the whole hand-back still owed");
      const taken = deps(down, { release: "ended" });
      await reconcile(taken.d);
      ok(updates(taken.seq).length === 0 && comments(taken.gqlCalls) === 0 && isFinished(readRecord(down.dir)) && readRecord(down.dir).notes.some((n) => n.includes("what was still owed of its hand-back was dropped")), "then ended (an operator, or a take-over: they can't be told apart): what was still owed is dropped, the ticket left as it is");
    });

    await section("a run stopped during its publish whose renewal says its claim is lost: recorded, renewed no more, and taken once its PR is found", async () => {
      const w = world((r) => { r.step = "publish"; r.head = H; });
      const x = pubDeps(w, { renew: "claimed" }, {}, { prs: [] });
      await reconcile(x.d);
      ok(readRecord(w.dir).claimLost?.why.includes("another claim now holds its work") === true && readRecord(w.dir).outcome === null, "recorded in the run's record");
      const y = pubDeps(w, {}, {}, { prs: [] });
      await reconcile(y.d);
      ok(!y.seq.includes("renew"), "renewed no more");
      const z = pubDeps(w, {}, {}, { prs: [PR15], pr: "open" });
      await reconcile(z.d);
      const rec = readRecord(w.dir);
      ok(rec.prEnd?.state === "taken" && rec.prEnd.why?.includes("another claim now holds its work") && !z.seq.includes("renew") && updates(z.seq).join() === "update:-:labels", "its PR found: taken, for that reason, without renewing");
    });

    await section("a merged PR whose token is gone, and a hand-over whose claim board-sync ended: said truly", async () => {
      const w = pubWorld();
      rmSync(join(claimsDir(w.runnerDir), "claim-1.json"));
      const x = pubDeps(w, {}, {}, { pr: "merged" });
      await reconcile(x.d);
      ok(readRecord(w.dir).claimEnd === "lost" && !x.seq.includes("release") && commentBody(x.gqlCalls).includes("token for its claim was gone") && !commentBody(x.gqlCalls).includes("The runner released"), "merged, its token gone: nothing sent to release, the comment saying the claim was lost, not released");
      const cl = pubWorld();
      rmSync(join(claimsDir(cl.runnerDir), "claim-1.json"));
      const cx = pubDeps(cl, {}, {}, { pr: "closed" });
      await reconcile(cx.d);
      ok(readRecord(cl.dir).claimEnd === "lost" && updates(cx.seq).length === 0 && cx.deletes.length === 1 && isFinished(readRecord(cl.dir)), "closed, its token gone: read as an ended claim, the ticket left as it is, its branch deleted");
      const v = pubWorld();
      const y = pubDeps(v, { release: "already-closed" }, { assignee: "Carol" }, { pr: "open" });
      await reconcile(y.d);
      ok(isFinished(readRecord(v.dir)) && readRecord(v.dir).claimEnd === "ended" && !readRecord(v.dir).notes.some((n) => n.includes("hand-back was dropped")), "handed over, its claim found ended: no note of a hand-back dropped where none was owed");
    });

    await section("a hand-over keeps an owed PR link; a hand-back that lands whole clears an earlier partial", async () => {
      const w = pubWorld((r) => { r.owed = [{ kind: "comment", why: "link", at: "t", about: "pr-link" }]; });
      const x = pubDeps(w, {}, { assignee: "Carol" }, { pr: "open" });
      await reconcile(x.d);
      ok(readRecord(w.dir).prEnd?.state === "handed" && comments(x.gqlCalls) === 1 && commentBody(x.gqlCalls).includes("pull/12") && isFinished(readRecord(w.dir)), "handed over with its link owed: the link said, not dropped");
      const v = pubWorld((r) => { r.handed = "left"; });
      const y = pubDeps(v, {}, {}, { pr: "closed" });
      await reconcile(y.d);
      ok(readRecord(v.dir).handed === undefined && commentBody(y.gqlCalls).includes("back in Backlog, labelled for a person"), "a closed PR's whole hand-back after a CI relabel the ticket had left: said whole");
    });

    await section("past the lease's end, nothing is written to the ticket until the check completes: the writes are held back by a listing or renewal that fails, the brain down or an unreadable token", async () => {
      const owing = (r: RunRecord) => { r.leaseEnd = "2026-11-15T00:00:00Z"; r.owed = [{ kind: "move", why: "m", at: "t", to: "In Progress" }, { kind: "comment", why: "c", at: "t", about: "pr-link" }]; };
      const w = pubWorld(owing);
      const x = pubDeps(w, { list: "fail" }, { state: { name: "Todo", type: "unstarted" } }, { pr: "open" });
      await reconcile(x.d);
      ok(updates(x.seq).length === 0 && comments(x.gqlCalls) === 0 && readRecord(w.dir).owed.length === 2, "a listing that fails: the owed move and link held back");
      const v = pubWorld(owing);
      const y = pubDeps(v, { renew: "error" }, { state: { name: "Todo", type: "unstarted" } }, { pr: "open" });
      await reconcile(y.d);
      ok(updates(y.seq).length === 0 && comments(y.gqlCalls) === 0, "a renewal that can't land: held back too");
      const owingLink = (r: RunRecord) => { r.leaseEnd = "2026-11-15T00:00:00Z"; r.owed = [{ kind: "comment", why: "c", at: "t", about: "pr-link" }]; };
      const down = pubWorld(owingLink);
      const bx = pubDeps(down, { brain: "down" }, {}, { pr: "open" });
      await reconcile(bx.d);
      ok(comments(bx.gqlCalls) === 0, "the brain down: held back");
      const garbled = pubWorld(owingLink);
      writeFileSync(join(claimsDir(garbled.runnerDir), "claim-1.json"), "not json", { mode: 0o600 });
      const tx = pubDeps(garbled, {}, {}, { pr: "open" });
      await reconcile(tx.d);
      ok(comments(tx.gqlCalls) === 0, "its token unreadable: held back");
      // The within-lease controls: no lease's end recorded, so the bound is the run's start (the real clock's) plus a day, after the tick's 2026-12-02.
      const link = (r: RunRecord) => { r.owed = [{ kind: "comment", why: "c", at: "t", about: "pr-link" }]; };
      const u = pubWorld(link);
      const z = pubDeps(u, { renew: "error" }, {}, { pr: "open" });
      await reconcile(z.d);
      ok(comments(z.gqlCalls) === 1, "within the lease, a renewal that can't land holds nothing back");
      const downInLease = pubWorld(link);
      const dx = pubDeps(downInLease, { brain: "down" }, {}, { pr: "open" });
      await reconcile(dx.d);
      ok(comments(dx.gqlCalls) === 1, "within the lease, the brain down holds nothing back");
    });

    await section("a token left after its record said how the claim ended; a token a person deleted", async () => {
      if (process.getuid?.() !== 0) {
        const w = world(work);
        const x = deps(w, { onRelease: () => chmodSync(claimsDir(w.runnerDir), 0o500) });
        await reconcile(x.d);
        chmodSync(claimsDir(w.runnerDir), 0o700);
        const mid = readRecord(w.dir);
        ok(mid.claimEnd === "released" && hasToken(claimsDir(w.runnerDir), "claim-1") && mid.owed.some((o) => o.kind === "move"), "its release recorded, but its token's delete failed: the token left, the hand-back still owed");
        const y = deps(w);
        const ry = await reconcile(y.d);
        ok(ry.reports[0]?.kind === "owed" && !y.seq.includes("release") && updates(y.seq).join() === "update:st-bl:labels" && comments(y.gqlCalls) === 1 && !hasToken(claimsDir(w.runnerDir), "claim-1") && isFinished(readRecord(w.dir)), "the next tick: not taken for a hand-back never begun; the leftover token deleted, the hand-back done once");
      } else console.log("  - root ignores a directory's mode: the case whose token's delete fails runs as anyone else");
      // Outside the root guard: this case sets no directory's mode, so it runs as root too.
      const leftover = world((r) => { r.outcome = "work-failure"; r.endedAt = "t"; r.claimEnd = "released"; r.owed = []; });
      const lr = await reconcile(deps(leftover).d);
      ok(!hasToken(claimsDir(leftover.runnerDir), "claim-1") && reconcileLines(lr).some((l) => l.includes("deleted a token left")), "a finished record with a token left beside it: the token deleted, and the tick says so");
      const v = legacy();
      const z = deps(v);
      await reconcile(z.d);
      const rv = readRecord(v.dir);
      ok(rv.claimEnd === "lost" && isFinished(rv) && updates(z.seq).length === 0 && comments(z.gqlCalls) === 0 && !z.seq.includes("release"), "a release owed whose token a person deleted: not read as its own release landing; the claim said lost, the ticket left as it is");
    });

    await section("a token gone with its release owed: the brain's row says whose end it was (records from before the token was kept)", async () => {
      const w = legacy();
      const x = deps(w, { list: "released-own" });
      await reconcile(x.d);
      ok(readRecord(w.dir).claimEnd === "released" && updates(x.seq).join() === "update:st-bl:labels" && comments(x.gqlCalls) === 1 && isFinished(readRecord(w.dir)), "released with the reason its record owes: the runner's own release, the hand-back done");
      const v = legacy();
      const y = deps(v, { list: "released-other" });
      await reconcile(y.d);
      ok(readRecord(v.dir).claimEnd === "ended" && updates(y.seq).length === 0 && comments(y.gqlCalls) === 0, "released some other way: an ended claim, the ticket left as it is");
      const u = legacy();
      const z = deps(u, { list: "fail" });
      await reconcile(z.d);
      ok(readRecord(u.dir).owed.some((o) => o.kind === "release") && updates(z.seq).length === 0 && comments(z.gqlCalls) === 0, "the claims unlisted: the release owed, retried, nothing written meanwhile");
    });

    await section("a read or write that throws while settling a published run holds the ticket's writes", async () => {
      if (process.getuid?.() === 0) {
        console.log("  - root ignores a directory's mode: this case runs as anyone else");
        return;
      }
      const w = pubWorld((r) => { r.owed = [{ kind: "comment", why: "c", at: "t", about: "pr-link" }]; });
      const x = pubDeps(w, { renew: "claimed", onRenew: () => chmodSync(w.dir, 0o500) }, {}, { pr: "open" });
      const res = await reconcile(x.d);
      chmodSync(w.dir, 0o700);
      ok(comments(x.gqlCalls) === 0 && updates(x.seq).length === 0 && reconcileLines(res).some((l) => l.includes("stopped on an error")), "the settle's write failing after a take-over: nothing written to the ticket");
    });

    await section("a claim recorded lost: not renewed while its PR is unread; a closed PR leaves its ticket alone", async () => {
      const lostRec = (r: RunRecord) => { r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; };
      const w = pubWorld(lostRec);
      const x = pubDeps(w, {}, {}, { pr: "fail" });
      await reconcile(x.d);
      ok(!x.seq.includes("renew") && readRecord(w.dir).outcome === null && comments(x.gqlCalls) === 0, "its PR unread: held, not renewed");
      const v = pubWorld(lostRec);
      const y = pubDeps(v, {}, {}, { pr: "closed" });
      await reconcile(y.d);
      const rv = readRecord(v.dir);
      ok(rv.prEnd?.state === "closed" && updates(y.seq).join() === "update:-:labels" && commentBody(y.gqlCalls).includes("closed without merging") && commentBody(y.gqlCalls).includes("no longer its own") && !commentBody(y.gqlCalls).includes("Someone moved") && isFinished(rv), "closed: its claim released and branch deleted, the ticket's state left but labelled for a person, the comment saying why truly");
    });

    // An owed publish retried (cut 3b-3c): a record stopped during its publish, its inputs kept, its PR body beside it.
    const owedWorld = (more: (r: RunRecord) => void = () => {}, body = true) => {
      const w = world((r) => {
        r.step = "publish";
        r.head = H;
        r.publishInput = { title: "Fix it", description: "the brief", leftIn: "In Progress", piece: null, leaseSeconds: 86400 };
        r.publishTries = 1;
        r.owed = [{ kind: "publish", why: "the push failed: 503", at: "t0" }];
        r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: false };
        r.pushed = "maybe";
        more(r);
      });
      if (body) writeFileSync(prBodyFile(w.dir), "the PR body, built once");
      return w;
    };
    const RES = (over: Partial<PublishResult>): PublishResult => ({ published: false, pushed: false, prNumber: null, prUrl: null, leaseRenewed: true, stamped: false, commented: false, owed: [], handToPerson: false, closed: false, acted: false, unsent: false, workflow: false, step: "push", reason: "stub", ...over });
    const OWED = (step: PublishResult["step"] = "push", over: Partial<PublishResult> = {}) => RES({ step, owed: [{ kind: "publish", why: `stopped at ${step}`, at: "t1" }], ...over });
    /**
     * A publish stub over a world: answers `res`, recording each input, what its check before publishing was given
     * (`pre`), and the try count, stop and push the record held when it was called. `writesPr`: it records its PR's
     * number in the record, as publish.ts does.
     */
    const stubPub = (w: { dir: string }, res: PublishResult | ((i: PublishInput) => PublishResult), writesPr = true) => {
      const calls: { input: PublishInput; triesThen: number | undefined; pre: unknown; stopThen?: RunRecord["stop"]; pushedThen?: RunRecord["pushed"] }[] = [];
      const pub: LivePublish = {
        github: { pushBranch: async () => ({ ok: true }), openDraftPr: async () => ({ ok: true, number: 1, url: "u" }) },
        precheck: async (i) => { calls[calls.length - 1].pre = i; return { ok: true }; },
        scanSecrets: () => [],
        botLogin: "ob1-agent-runner[bot]",
        baseBranch: "main",
        publish: async (input) => {
          const then = readRecord(w.dir);
          calls.push({ input, triesThen: then.publishTries, pre: null, stopThen: then.stop, pushedThen: then.pushed });
          await input.precheck();
          const out = typeof res === "function" ? res(input) : res;
          if (writesPr && out.published && out.prNumber !== null) updateRecord(input.dir, (r) => { r.pr = out.prNumber; });
          return out;
        },
      };
      return { pub, calls };
    };
    const withPub = (x: ReturnType<typeof deps>, pub: LivePublish) => { x.d.publish = pub; return x; };

    await section("an owed publish retried from its record: what the first try had, through the live run's publish (cut 3b-3c)", async () => {
      const w = owedWorld();
      const sp = stubPub(w, RES({ published: true, pushed: true, prNumber: 21, prUrl: "https://github.com/owner/name/pull/21", step: "done" }));
      const x = withPub(pubDeps(w, {}, {}, { prs: [] }), sp.pub);
      await reconcile(x.d);
      const c = sp.calls[0];
      ok(sp.calls.length === 1 && c.input.title === "[agent] Fix it (SMD-9)" && c.input.body === "the PR body, built once" && c.input.commit === H && c.input.branch === "agent/smd-9-fix-it" && c.input.leaseDaySeconds === 86400 && c.input.leaseWeekSeconds === 604800 && c.input.claimId === "claim-1" && c.input.token.startsWith("wc_"), "published with the title from the brief's text, the body kept beside the record, its gated commit, branch, claim and lease");
      const pre = c.pre as { briefed: { title: string; description: string }; leftIn: string; own: { head: string; since: string } };
      ok(pre.briefed.title === "Fix it" && pre.briefed.description === "the brief" && pre.leftIn === "In Progress" && pre.own.head === H && pre.own.since === readRecord(w.dir).startedAt, "its check before publishing bound to the brief's text, where the move left the ticket, and the run's own work and start");
      ok(c.triesThen === 2 && c.stopThen?.step === "push" && c.pushedThen === "maybe", "the try counted in the record before it was made, with a stop saying its push may have run (review pass 1)");
      const rec = readRecord(w.dir);
      ok(rec.pr === 21 && rec.outcome === null && !rec.owed.some((o) => o.kind === "publish") && rec.stop === undefined && rec.pushed === undefined && hasToken(claimsDir(w.runnerDir), "claim-1"), "published: its record names its PR, nothing owed of the publish, its claim held");
      ok(updates(x.seq).length === 0 && comments(x.gqlCalls) === 0, "nothing handed back");
      const next = pubDeps(w, {}, {}, { pr: "open" });
      await reconcile(next.d);
      ok(next.seq.includes("gh:pr 21"), "the next tick reads it as a published run");
      const pw = owedWorld((r) => { r.publishInput = { ...r.publishInput!, piece: "PR 2", leaseSeconds: 43200 }; });
      const pp = stubPub(pw, RES({ published: true, pushed: true, prNumber: 22, prUrl: "u", step: "done" }), false);
      await reconcile(withPub(pubDeps(pw, {}, {}, { prs: [] }), pp.pub).d);
      ok(pp.calls[0]?.input.piece === "PR 2" && pp.calls[0]?.input.leaseDaySeconds === 43200, "the claim's piece and lease the record kept");
      ok(readRecord(pw.dir).pr === 22, "its PR's number recorded though the publish's own write of it didn't land");
      ok(!readRecord(w.dir).owed.some((o) => o.kind === "move"), "its move at the claim landed: no move to In Progress owed");
      const link = { kind: "comment" as const, why: "comment PR #23's link on SMD-9", at: "t1", about: "pr-link" as const };
      const uw = owedWorld((r) => { r.publishInput = { ...r.publishInput!, leftIn: "unknown" }; r.owed.push(link); });
      await reconcile(withPub(pubDeps(uw, {}, {}, { prs: [] }), stubPub(uw, RES({ published: true, pushed: true, prNumber: 23, prUrl: "u", step: "done", owed: [link] }), false).pub).d);
      const ur = readRecord(uw.dir);
      ok(ur.publishMoved === true, "a published retry: the move said made or owed, once (review pass 4)");
      ok(ur.owed.some((o) => o.kind === "move" && o.to === "In Progress") && ur.owed.filter((o) => o.kind === "comment" && o.about === "pr-link").length === 1, "its move at the claim may not have landed: the move to In Progress owed, and the PR link's comment the publish owed kept once (review pass 1)");
      const twice = owedWorld((r) => { r.publishInput = { ...r.publishInput!, leftIn: "unknown" }; r.owed.push({ kind: "move", why: "m", at: "t", to: "In Progress" }); });
      await reconcile(withPub(pubDeps(twice, { brain: "stable" }, { updateOk: false }, { prs: [] }), stubPub(twice, RES({ published: true, pushed: true, prNumber: 26, prUrl: "u", step: "done" }), false).pub).d);
      ok(readRecord(twice.dir).owed.filter((o) => o.kind === "move" && o.to === "In Progress").length === 1, "a move to In Progress already owed is owed once (review pass 2)");
      const saidLink = owedWorld((r) => { r.owed.push(link); });
      await reconcile(withPub(pubDeps(saidLink, {}, {}, { prs: [] }), stubPub(saidLink, RES({ published: true, pushed: true, prNumber: 25, prUrl: "u", step: "done", commented: true }), false).pub).d);
      ok(!readRecord(saidLink.dir).owed.some((o) => o.kind === "comment" && o.about === "pr-link"), "the publish said its PR link: the link the record owed comes off (review pass 2)");
      const lw = owedWorld();
      await reconcile(withPub(pubDeps(lw, {}, {}, { prs: [] }), stubPub(lw, RES({ published: true, pushed: true, prNumber: 24, prUrl: "u", step: "done", owed: [{ ...link, why: "comment PR #24's link on SMD-9" }] }), false).pub).d);
      ok(readRecord(lw.dir).owed.some((o) => o.kind === "comment" && o.about === "pr-link"), "the PR link's comment the publish owed, its own record write failing: owed in the record (review pass 1)");
    });

    await section("an owed publish owed again is kept owed, counted once a try reaches its push, until the runner's cap, then handed back", async () => {
      const w = owedWorld((r) => { r.pushed = "yes"; r.stop = { step: "pr", final: false, acted: false, pushed: true, unsent: false }; });
      const sp = stubPub(w, OWED("precheck"));
      const ox = withPub(pubDeps(w, {}, {}, { prs: [] }), sp.pub);
      await reconcile(ox.d);
      ok(!ox.seq.includes("renew"), "a try that renewed: no second renewal (review pass 2)");
      const rec = readRecord(w.dir);
      ok(rec.outcome === null && rec.publishTries === 1 && rec.owed.filter((o) => o.kind === "publish").length === 1 && rec.owed.find((o) => o.kind === "publish")?.why === "stopped at precheck" && rec.stop?.step === "precheck" && hasToken(claimsDir(w.runnerDir), "claim-1"), "owed again at its check (an outage of a read): not counted (review pass 3), its owed step and its stop replaced, its claim held");
      ok(rec.pushed === "yes", "a push an earlier try landed stays said, though this try stopped before its push");
      ok(sp.calls[0]?.stopThen?.step === "pr" && sp.calls[0]?.stopThen?.pushed === true, "a push landed before: the counting's stop says its PR is unconfirmed, not that the push may have run (review pass 2)");
      const fresh = owedWorld((r) => { delete r.pushed; r.stop = { step: "renew", final: false, acted: false, pushed: false, unsent: false }; });
      await reconcile(withPub(pubDeps(fresh, {}, {}, { prs: [] }), stubPub(fresh, OWED("push")).pub).d);
      ok(readRecord(fresh.dir).pushed === "maybe", "a retry whose push may have landed says so in the record");
      const never = owedWorld((r) => { delete r.pushed; r.stop = { step: "precheck", final: false, acted: false, pushed: false, unsent: false }; });
      const nvx = pubDeps(never, {}, {}, { prs: [] });
      const nvp = stubPub(never, OWED("precheck", { leaseRenewed: false }));
      await reconcile(withPub(nvx, nvp.pub).d);
      ok(nvp.calls[0]?.stopThen?.step === "push" && nvp.calls[0]?.pushedThen === "maybe", "during the try, from a record that said no push, the counting's stop says its push may have run");
      ok(readRecord(never.dir).pushed === undefined && readRecord(never.dir).stop?.step === "precheck", "a retry that stopped before its push leaves no push said, the counting's stop replaced");
      ok(nvx.seq.includes("renew"), "a try that stopped before its renewal: the claim renewed meanwhile (review pass 1)");
      const dead = owedWorld((r) => { r.publishTries = PUBLISH_TRIES; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: false }; r.pushed = "maybe"; });
      const dx = pubDeps(dead, {}, {}, { prs: [] });
      await reconcile(withPub(dx, stubPub(dead, OWED()).pub).d);
      ok(readRecord(dead.dir).outcome === "work-failure" && commentBody(dx.gqlCalls).includes("may have reached GitHub"), "the runner stopped during the capped try: handed back saying the branch may have reached GitHub (review pass 1)");
      for (let k = 2; k < PUBLISH_TRIES; k++) await reconcile(withPub(pubDeps(w, {}, {}, { prs: [] }), stubPub(w, OWED("push")).pub).d);
      ok(readRecord(w.dir).publishTries === PUBLISH_TRIES - 1 && readRecord(w.dir).outcome === null, `still owed after ${PUBLISH_TRIES - 1} tries`);
      const lp = stubPub(w, OWED("push"));
      await reconcile(withPub(pubDeps(w, {}, {}, { prs: [] }), lp.pub).d);
      ok(lp.calls.length === 1 && readRecord(w.dir).outcome === null && readRecord(w.dir).publishTries === PUBLISH_TRIES && hasToken(claimsDir(w.runnerDir), "claim-1"), `the ${PUBLISH_TRIES}th try owed too: kept owed that tick, for GitHub to be read first (review pass 1)`);
      const last = pubDeps(w, {}, {}, { prs: [] });
      const after = stubPub(w, OWED("push"));
      await reconcile(withPub(last, after.pub).d);
      const done = readRecord(w.dir);
      ok(after.calls.length === 0 && last.seq.includes("gh:prsFrom") && done.outcome === "work-failure" && done.publishTries === PUBLISH_TRIES && !done.owed.some((o) => o.kind === "publish") && done.notes.some((n) => n.includes(`tried ${PUBLISH_TRIES} times`)), "the next tick reads GitHub, finds no PR, and hands it back as a work failure without another try, said in the record");
      ok(updates(last.seq).join() === "update:st-bl:labels" && commentBody(last.gqlCalls).includes("the runner's tries didn't get it done") && commentBody(last.gqlCalls).includes("was pushed to this repo") && !hasToken(claimsDir(w.runnerDir), "claim-1") && isFinished(done), "moved to Backlog and relabelled, the comment saying the tries ran out and the branch is on GitHub, the claim released");
      const lost = owedWorld((r) => { r.publishTries = PUBLISH_TRIES - 1; r.pushed = "yes"; });
      await reconcile(withPub(pubDeps(lost, {}, {}, { prs: [] }), stubPub(lost, OWED("pr", { pushed: true })).pub).d);
      const nx = pubDeps(lost, {}, {}, { prs: [{ number: 40, url: "https://github.com/owner/name/pull/40", createdAt: "2099-01-01T00:00:00Z" }], pr: "open" });
      await reconcile(withPub(nx, stubPub(lost, OWED()).pub).d);
      const lr = readRecord(lost.dir);
      ok(lr.pr === 40 && lr.outcome === null && !lr.owed.some((o) => o.kind === "publish") && updates(nx.seq).length === 0 && hasToken(claimsDir(lost.runnerDir), "claim-1"), "the capped try's PR, opened with its answer lost, is found next tick and adopted, not handed back while open (review pass 1)");
      const capped = owedWorld((r) => { r.publishTries = PUBLISH_TRIES; });
      const cp = stubPub(capped, OWED());
      await reconcile(withPub(pubDeps(capped, {}, {}, { prs: [] }), cp.pub).d);
      ok(cp.calls.length === 0 && readRecord(capped.dir).outcome === "work-failure", "a record already at the cap (its last try stopped the runner) is handed back without another try");
    });

    await section("an owed publish's retry that stops for good settles as the live run's would", async () => {
      for (const [what, res, outcome, update, commented] of [
        ["the ticket closed before it", RES({ step: "precheck", handToPerson: true, closed: true }), "no-op", "", false],
        ["someone's act (the ticket edited)", RES({ step: "precheck", handToPerson: true, acted: true }), "handed-over", "update:-:labels", true],
        ["a push GitHub refused", RES({ step: "push", handToPerson: true }), "work-failure", "update:st-bl:labels", true],
      ] as const) {
        if (what === "someone's act (the ticket edited)") {
          const clean = owedWorld((r) => { delete r.pushed; r.stop = { step: "precheck", final: false, acted: false, pushed: false, unsent: false }; });
          await reconcile(withPub(pubDeps(clean, {}, {}, { prs: [] }), stubPub(clean, res).pub).d);
          ok(readRecord(clean.dir).pushed === undefined, "a final stop before any push, from a record that said no push: no push said, the counting's stop replaced (review pass 1)");
        }
        const w = owedWorld();
        const x = withPub(pubDeps(w, {}, {}, { prs: [] }), stubPub(w, res).pub);
        await reconcile(x.d);
        const rec = readRecord(w.dir);
        ok(rec.outcome === outcome && isFinished(rec) && !hasToken(claimsDir(w.runnerDir), "claim-1") && updates(x.seq).join() === update && (comments(x.gqlCalls) === 1) === commented && rec.stop?.final === true, `${what}: settled ${outcome}, released${update ? ", " + update : ", the ticket left as it is"}${commented ? ", one comment" : ", no comment"}`);
        ok(rec.stop?.workflow === undefined, `${what}: its record's stop isn't marked a workflow's`);
      }
      // A retry GitHub refuses for a workflow `main` changed since the run's base (SMD-5306): main may move while the
      // publish is owed, so step 0's try says so as the live run's does.
      const w = owedWorld();
      const x = withPub(pubDeps(w, {}, {}, { prs: [] }), stubPub(w, RES({ step: "push", handToPerson: true, workflow: true })).pub);
      await reconcile(x.d);
      const rec = readRecord(w.dir);
      const words = "`main` changed a workflow file since the run's base";
      const released = String((JSON.parse(x.fetchCalls.find((c) => c.url.includes("/release"))?.body ?? "{}") as { reason?: string }).reason ?? "");
      ok(rec.outcome === "work-failure" && isFinished(rec) && rec.stop?.workflow === true && commentBody(x.gqlCalls).includes(words) && rec.notes.some((n) => n.includes(words)) && released.includes(words), "a retry GitHub refused for main's workflow change: handed back, its stop marked, its comment, note and release reason saying so");
    });

    await section("an owed publish not retried: a claim recorded lost, a body or commit gone, a token unread, the brain down, its PR found; and tries stopping before their push, until their stall's bound", async () => {
      const lost = owedWorld((r) => { r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; });
      const lp = stubPub(lost, OWED());
      const lx = withPub(pubDeps(lost, { release: "ended" }, {}, { prs: [] }), lp.pub);
      await reconcile(lx.d);
      ok(lp.calls.length === 0 && readRecord(lost.dir).outcome === "handed-over" && updates(lx.seq).join() === "update:-:labels" && comments(lx.gqlCalls) === 1, "a claim recorded lost: handed over without a try, labelled for a person and told, though its claim was found ended");
      const shut = owedWorld((r) => { r.claimLost = { at: "t", why: "The ticket closed before its PR was found", closed: true }; });
      const sx = withPub(pubDeps(shut, { release: "already-closed" }, {}, { prs: [] }), stubPub(shut, OWED()).pub);
      await reconcile(sx.d);
      ok(readRecord(shut.dir).outcome === "no-op" && updates(sx.seq).length === 0 && comments(sx.gqlCalls) === 0 && isFinished(readRecord(shut.dir)), "a claim lost to the ticket's closing: released, the ticket left as it is, no comment (review pass 1)");
      ok(releaseReason(sx.fetchCalls).includes("was closed, deleted or moved to another team before publishing"), "its release says the ticket closed (review pass 2)");
      const gone = owedWorld();
      rmSync(join(claimsDir(gone.runnerDir), "claim-1.json"));
      const gp = stubPub(gone, OWED());
      const gx = withPub(pubDeps(gone, {}, {}, { prs: [] }), gp.pub);
      await reconcile(gx.d);
      ok(gp.calls.length === 0 && readRecord(gone.dir).outcome === "handed-over" && !gx.seq.includes("release") && updates(gx.seq).join() === "update:-:labels" && comments(gx.gqlCalls) === 1, "its token gone: handed over, labelled and told, nothing released (review pass 1)");
      const gc = commentBody(gx.gqlCalls);
      ok(readRecord(gone.dir).claimEnd === "lost" && gc.includes("unless it is someone else's already") && gc.includes("token for its claim is gone") && !gc.includes("released its claim") && !gc.includes("another claim holds"), "its comment says the token was gone and the claim couldn't be released, and the record says the claim was lost (review pass 2)");
      for (const [what, more, body] of [["at the cap", (r: RunRecord) => { r.publishTries = PUBLISH_TRIES; }, true], ["its body gone too", () => {}, false]] as const) {
        const g2 = owedWorld(more, body);
        rmSync(join(claimsDir(g2.runnerDir), "claim-1.json"));
        const g2x = withPub(pubDeps(g2, {}, {}, { prs: [] }), stubPub(g2, OWED()).pub);
        await reconcile(g2x.d);
        ok(readRecord(g2.dir).outcome === "handed-over" && updates(g2x.seq).join() === "update:-:labels" && comments(g2x.gqlCalls) === 1, `its token gone, ${what}: handed over and told all the same (review pass 2)`);
      }
      for (const [what, more, body] of [["at the cap", (r: RunRecord) => { r.publishTries = PUBLISH_TRIES; }, true], ["its body gone", () => {}, false], ["its claim recorded lost to a take-over", (r: RunRecord) => { r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; }, true]] as const) {
        const cw = owedWorld(more, body);
        const cx = withPub(pubDeps(cw, {}, { state: { name: "Done", type: "completed" } }, { prs: [] }), stubPub(cw, OWED()).pub);
        await reconcile(cx.d);
        ok(readRecord(cw.dir).outcome === "no-op" && updates(cx.seq).length === 0 && comments(cx.gqlCalls) === 0 && releaseReason(cx.fetchCalls).includes("was closed, deleted or moved to another team before publishing"), `its ticket closed since, ${what}: released, the ticket left as it is, no comment, the release saying it closed (review pass 2)`);
      }
      const capUnread = owedWorld((r) => { r.publishTries = PUBLISH_TRIES; });
      const urx = withPub(pubDeps(capUnread, {}, { readFail: "down" }, { prs: [] }), stubPub(capUnread, OWED()).pub);
      await reconcile(urx.d);
      ok(readRecord(capUnread.dir).outcome === null && hasToken(claimsDir(capUnread.runnerDir), "claim-1"), "at the cap with its ticket unreadable: nothing settled, read again next tick (review pass 2)");
      ok(urx.seq.includes("renew"), "and its claim renewed meanwhile (review pass 3)");
      for (const [what, g] of [["canceled", { state: { name: "Canceled", type: "canceled" } }], ["a duplicate", { state: { name: "Duplicate", type: "duplicate" } }], ["gone from Linear", { readFail: "gone" as const }], ["moved to another team", { readFail: "renamed" as const }]] as const) {
        const cw = owedWorld((r) => { r.publishTries = PUBLISH_TRIES; });
        const cx = withPub(pubDeps(cw, {}, g, { prs: [] }), stubPub(cw, OWED()).pub);
        await reconcile(cx.d);
        ok(readRecord(cw.dir).outcome === "no-op" && updates(cx.seq).length === 0 && comments(cx.gqlCalls) === 0, `at the cap, its ticket ${what}: released and left, no Linear write (review pass 3)`);
      }
      const goneShut = owedWorld();
      rmSync(join(claimsDir(goneShut.runnerDir), "claim-1.json"));
      const gsx = withPub(pubDeps(goneShut, {}, { state: { name: "Done", type: "completed" } }, { prs: [] }), stubPub(goneShut, OWED()).pub);
      await reconcile(gsx.d);
      ok(readRecord(goneShut.dir).outcome === "no-op" && readRecord(goneShut.dir).stop?.lost === true && readRecord(goneShut.dir).claimEnd === "lost" && !gsx.fetchCalls.some((c) => c.url.includes("/claims")), "its token gone on a closed ticket: left, nothing released or listed, the claim said lost (review pass 3)");
      const capRel = owedWorld((r) => { r.publishTries = PUBLISH_TRIES; });
      const crx = withPub(pubDeps(capRel, {}, {}, { prs: [] }), stubPub(capRel, OWED()).pub);
      await reconcile(crx.d);
      ok(releaseReason(crx.fetchCalls).includes("the runner's tries didn't get it done"), "at the cap: its release says the runner's tries ran out (review pass 3)");
      const lostGone = owedWorld((r) => { r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; });
      rmSync(join(claimsDir(lostGone.runnerDir), "claim-1.json"));
      const lgx = withPub(pubDeps(lostGone, {}, {}, { prs: [] }), stubPub(lostGone, OWED()).pub);
      await reconcile(lgx.d);
      ok(readRecord(lostGone.dir).claimEnd === "lost" && readRecord(lostGone.dir).stop?.lost === true && !commentBody(lgx.gqlCalls).includes("released its claim") && commentBody(lgx.gqlCalls).includes("token"), "a claim recorded lost with its token gone: its comment says the token was gone, never that the claim was released (review pass 3)");
      const takenEnded = owedWorld((r) => { r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; });
      const tex = withPub(pubDeps(takenEnded, { release: "ended" }, {}, { prs: [] }), stubPub(takenEnded, OWED()).pub);
      await reconcile(tex.d);
      ok(readRecord(takenEnded.dir).claimEnd === "ended" && commentBody(tex.gqlCalls).includes("found its claim already ended") && !commentBody(tex.gqlCalls).includes("released its claim"), "a claim recorded lost, found ended at its release: its comment says it was already ended (review pass 3)");
      const outage = owedWorld();
      for (let k = 0; k < PUBLISH_TRIES + 2; k++) await reconcile(withPub(pubDeps(outage, {}, {}, { prs: [] }), stubPub(outage, OWED("precheck", { leaseRenewed: false })).pub).d);
      ok(readRecord(outage.dir).outcome === null && readRecord(outage.dir).publishTries === 1, "an outage of the check's reads over more ticks than the cap: no tries used, nothing handed back (review pass 3)");
      ok(readRecord(outage.dir).publishStalledSince === "2026-12-02T00:00:00.000Z", "its stall's start set at its first uncounted try (review pass 4)");
      const counted = owedWorld((r) => { r.publishStalledSince = "2026-12-01T00:00:00.000Z"; r.publishStalledLast = "2026-12-01T12:00:00.000Z"; });
      await reconcile(withPub(pubDeps(counted, {}, {}, { prs: [] }), stubPub(counted, OWED("pr", { pushed: true })).pub).d);
      ok(readRecord(counted.dir).publishTries === 2 && readRecord(counted.dir).publishStalledSince === undefined && readRecord(counted.dir).publishStalledLast === undefined, "a try that stopped at its draft PR: counted, its stall cleared (review passes 4, 5)");
      const NOW = Date.parse("2026-12-02T00:00:00Z");
      const ago = (h: number): string => new Date(NOW - h * 3600_000).toISOString();
      const stallWorld = (since: string, last: string | undefined, step = "precheck") => owedWorld((r) => { r.publishStalledSince = since; if (last !== undefined) r.publishStalledLast = last; r.stop = { step, final: false, acted: false, pushed: false, unsent: false }; });
      for (const [what, since, last, step, settled] of [
        ["stops spanning 47 hours", ago(47), ago(0), "precheck", false],
        [`stops spanning ${PUBLISH_STALL_HOURS} hours`, ago(PUBLISH_STALL_HOURS + 2), ago(2), "precheck", true],
        [`renewals spanning ${PUBLISH_STALL_HOURS} hours`, ago(PUBLISH_STALL_HOURS + 2), ago(2), "renew", true],
        ["one stop 66 hours ago, then no tick (a weekend)", ago(66), ago(66), "precheck", false],
        ["one stop with no last kept, long ago", ago(100), undefined, "precheck", false],
        ["a span past the bound, but the runner stopped during a counted try since", ago(PUBLISH_STALL_HOURS + 2), ago(2), "push", false],
        ["an unreadable start", "not a time", ago(2), "precheck", false],
      ] as const) {
        const st = stallWorld(since, last, step);
        const stp = stubPub(st, OWED("precheck", { leaseRenewed: false }));
        const stx = withPub(pubDeps(st, {}, {}, { prs: [] }), stp.pub);
        await reconcile(stx.d);
        if (settled) ok(stp.calls.length === 1 && readRecord(st.dir).outcome === "work-failure" && readRecord(st.dir).notes.some((n) => n.includes(`${PUBLISH_STALL_HOURS} hours`)) && commentBody(stx.gqlCalls).includes("the runner's tries didn't get it done") && releaseReason(stx.fetchCalls).includes("the runner's tries didn't get it done"), `${what}: tried once more, then, that try failing too, handed back, said why (review passes 4, 5, 7)`);
        else ok(stp.calls.length === 1 && readRecord(st.dir).outcome === null, `${what}: tried again (review pass 5)`);
      }
      const garbled = stallWorld("not a time", ago(2));
      await reconcile(withPub(pubDeps(garbled, {}, {}, { prs: [] }), stubPub(garbled, OWED("precheck", { leaseRenewed: false })).pub).d);
      ok(readRecord(garbled.dir).publishStalledSince === ago(0) && readRecord(garbled.dir).publishStalledLast === ago(0), "an unreadable start is started again at the next uncounted stop (review pass 5)");
      const ahead = stallWorld(new Date(NOW + 240 * 3600_000).toISOString(), undefined);
      await reconcile(withPub(pubDeps(ahead, {}, {}, { prs: [] }), stubPub(ahead, OWED("precheck", { leaseRenewed: false })).pub).d);
      ok(readRecord(ahead.dir).publishStalledSince === ago(0), "a start ahead of the clock (a clock stepped back) is started again (review pass 5)");
      const shutStall = stallWorld(ago(PUBLISH_STALL_HOURS + 2), ago(2));
      const ssx = withPub(pubDeps(shutStall, {}, { state: { name: "Done", type: "completed" } }, { prs: [] }), stubPub(shutStall, OWED("precheck", { leaseRenewed: false })).pub);
      await reconcile(ssx.d);
      ok(readRecord(shutStall.dir).outcome === "no-op" && updates(ssx.seq).length === 0 && comments(ssx.gqlCalls) === 0, "stalled past the bound on a ticket closed since: released and left, no Linear write (review passes 5, 7)");
      // Ticks with a clock that moves: the start is kept from the first stop, the last moves, a gap counts at most
      // PUBLISH_STALL_GAP_HOURS, and the run is handed back in the tick whose own failed try brings the stops it saw to
      // the bound (review passes 5, 6).
      const ticking = () => {
        const w = owedWorld((r) => { r.stop = { step: "precheck", final: false, acted: false, pushed: false, unsent: false }; });
        let lastTick: ReturnType<typeof deps> | null = null;
        const at = async (h: number) => {
          const mp = stubPub(w, OWED("precheck", { leaseRenewed: false }));
          const mx = withPub(pubDeps(w, {}, {}, { prs: [] }), mp.pub);
          mx.d.now = () => new Date(NOW + h * 3600_000);
          await reconcile(mx.d);
          lastTick = mx;
          return mp.calls.length;
        };
        return { w, at, lastRelease: () => releaseReason(lastTick?.fetchCalls ?? []) };
      };
      const every4 = ticking();
      let tried4 = 0;
      for (let h = 0; h < PUBLISH_STALL_HOURS; h += 4) tried4 += await every4.at(h);
      const r4 = readRecord(every4.w.dir);
      ok(tried4 === PUBLISH_STALL_HOURS / 4 && r4.outcome === null && r4.publishStalledSince === ago(0) && r4.publishStalledLast === new Date(NOW + (PUBLISH_STALL_HOURS - 4) * 3600_000).toISOString(), "ticks every 4 hours stopping at the check: each tried, the start kept from the first, the last moved (review passes 5, 6)");
      const last4 = await every4.at(PUBLISH_STALL_HOURS);
      ok(last4 === 1 && readRecord(every4.w.dir).outcome === "work-failure" && readRecord(every4.w.dir).notes.some((n) => n.includes(`${PUBLISH_STALL_HOURS} hours`)) && every4.lastRelease().includes("the runner's tries didn't get it done"), "the tick whose own failed try brings the stops it saw to the bound: tried, then handed back that tick (review pass 6)");
      const weekend = ticking();
      await weekend.at(0);
      await weekend.at(63);
      const wk = readRecord(weekend.w.dir);
      ok(wk.outcome === null && wk.publishStalledSince === new Date(NOW + (63 - PUBLISH_STALL_GAP_HOURS) * 3600_000).toISOString(), `a stop, a 63-hour weekend, a stop: the gap counts ${PUBLISH_STALL_GAP_HOURS} hours, its start moved on by the rest (review pass 6)`);
      ok(await weekend.at(63.25) === 1 && readRecord(weekend.w.dir).outcome === null, "and the next tick is tried, not handed back (review pass 6)");
      const sparse = ticking();
      let ticks = 0;
      for (let h = 0; readRecord(sparse.w.dir).outcome === null && ticks < 20; h += 20, ticks++) await sparse.at(h);
      ok(readRecord(sparse.w.dir).outcome === "work-failure" && ticks === PUBLISH_STALL_HOURS / PUBLISH_STALL_GAP_HOURS + 1, `ticks 20 hours apart: each gap counts ${PUBLISH_STALL_GAP_HOURS} hours, so the stall ends after ${PUBLISH_STALL_HOURS / PUBLISH_STALL_GAP_HOURS + 1} failed tries, not two (review pass 6)`);
      const diedTry = ticking();
      await diedTry.at(0);
      updateRecord(diedTry.w.dir, (r) => { r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: false }; r.pushed = "maybe"; });
      await diedTry.at(1);
      ok(readRecord(diedTry.w.dir).publishStalledSince === new Date(NOW + 3600_000).toISOString(), "a stop after a counted try the runner stopped during starts the stall again (review pass 6)");
      const shutOwed = stallWorld(ago(46), ago(2));
      const sox = withPub(pubDeps(shutOwed, { release: "unattributed" }, { state: { name: "Done", type: "completed" } }, { prs: [] }), stubPub(shutOwed, OWED("precheck", { leaseRenewed: false })).pub);
      sox.d.now = () => new Date(NOW + 2 * 3600_000);
      await reconcile(sox.d);
      ok(readRecord(shutOwed.dir).outcome === "no-op" && readRecord(shutOwed.dir).owed.some((o) => o.kind === "release") && !sox.seq.includes("renew"), "closed at the bound, its release owed: the claim it lets go of is not renewed after (review pass 7)");
      const diedPr = ticking();
      await diedPr.at(0);
      updateRecord(diedPr.w.dir, (r) => { r.stop = { step: "pr", final: false, acted: false, pushed: true, unsent: false }; r.pushed = "yes"; });
      await diedPr.at(1);
      ok(readRecord(diedPr.w.dir).publishStalledSince === new Date(NOW + 3600_000).toISOString(), "a stop after a counted try stopped at its draft PR starts the stall again too (review pass 7)");
      // A record past its bound whose settle didn't land (its ticket unreadable at that tick) is tried again first, and
      // handed back after that try only if it fails too (review pass 7).
      const pastOk = stallWorld(ago(PUBLISH_STALL_HOURS + 2), ago(2));
      const pop = stubPub(pastOk, RES({ published: true, pushed: true, prNumber: 41, prUrl: "u", step: "done" }), false);
      await reconcile(withPub(pubDeps(pastOk, {}, {}, { prs: [] }), pop.pub).d);
      ok(pop.calls.length === 1 && readRecord(pastOk.dir).pr === 41 && readRecord(pastOk.dir).outcome === null, "a record already past its bound, its next try publishing: published, not handed back untried (review pass 7)");
      const aheadLast = stallWorld(ago(10), new Date(NOW + 50 * 3600_000).toISOString());
      const alp = stubPub(aheadLast, OWED("precheck", { leaseRenewed: false }));
      await reconcile(withPub(pubDeps(aheadLast, {}, {}, { prs: [] }), alp.pub).d);
      ok(alp.calls.length === 1 && readRecord(aheadLast.dir).outcome === null, "a last stop ahead of the clock: no stall, tried (review pass 6)");
      for (const [what, g, outcome] of [["closed", { state: { name: "Done", type: "completed" } }, "no-op"], ["gone from Linear", { readFail: "gone" as const }, "no-op"], ["moved to another team", { readFail: "renamed" as const }, "no-op"], ["unreadable", { readFail: "down" as const }, null]] as const) {
        const nb = stallWorld(ago(46), ago(2));
        const nbp = stubPub(nb, OWED("precheck", { leaseRenewed: false }));
        const nbx = withPub(pubDeps(nb, {}, g, { prs: [] }), nbp.pub);
        nbx.d.now = () => new Date(NOW + 2 * 3600_000);
        await reconcile(nbx.d);
        ok(nbp.calls.length === 1 && readRecord(nb.dir).outcome === outcome && updates(nbx.seq).length === 0 && comments(nbx.gqlCalls) === 0 && nbx.seq.includes("renew") === (outcome === null), `its own failed try brings the stall to its bound, its ticket ${what}: ${outcome === null ? "left owed for the next tick, its claim renewed" : "released and left, its claim not renewed"}, no Linear write (review passes 6, 7)`);
      }
      const goneClaim = owedWorld((r) => { r.claimLost = { at: "t", why: "The brain has no such claim any more" }; });
      const gcx = withPub(pubDeps(goneClaim, { release: "notfound" }, {}, { prs: [] }), stubPub(goneClaim, OWED()).pub);
      await reconcile(gcx.d);
      ok(readRecord(goneClaim.dir).claimEnd === "gone" && commentBody(gcx.gqlCalls).includes("found no such claim in the brain") && !commentBody(gcx.gqlCalls).includes("released its claim"), "a claim the brain no longer has: its comment says so, never that the runner released it (review pass 4)");
      const renewOwed = owedWorld();
      await reconcile(withPub(pubDeps(renewOwed, {}, {}, { prs: [] }), stubPub(renewOwed, OWED("renew", { leaseRenewed: false })).pub).d);
      ok(readRecord(renewOwed.dir).publishTries === 1, "a renewal that didn't land: not counted (review pass 3)");
      const died = owedWorld((r) => { delete r.stop; delete r.pushed; r.claimLost = { at: "t", why: "The claim had lapsed, and another claim now holds its work" }; });
      const dix = withPub(pubDeps(died, { release: "released" }, {}, { prs: [] }), stubPub(died, OWED()).pub);
      await reconcile(dix.d);
      ok(readRecord(died.dir).pushed === "maybe" && commentBody(dix.gqlCalls).includes("may have reached this repo") && releaseReason(dix.fetchCalls).includes("may have reached GitHub"), "the live run's own try stopped the runner mid-publish (no stop recorded): said as maybe pushed (review pass 2)");
      const nobody = owedWorld(() => {}, false);
      const np = stubPub(nobody, OWED());
      await reconcile(withPub(pubDeps(nobody, {}, {}, { prs: [] }), np.pub).d);
      ok(np.calls.length === 0 && readRecord(nobody.dir).outcome === "work-failure" && readRecord(nobody.dir).notes.some((n) => n.includes("can't be retried")), "its PR body gone: handed back, said why");
      const once = world((r) => { r.step = "publish"; r.outcome = "work-failure"; r.endedAt = "t1"; r.publishTries = 1; r.stop = { step: "push", final: false, acted: false, pushed: false, unsent: false }; r.pushed = "maybe"; r.claimEnd = "released"; r.owed = [{ kind: "comment", why: "c", at: "t" }]; }, false);
      const onx = pubDeps(once, {}, {}, { prs: [] });
      await reconcile(onx.d);
      ok(comments(onx.gqlCalls) === 1 && commentBody(onx.gqlCalls).includes("it couldn't be done now") && !commentBody(onx.gqlCalls).includes("tries"), "a live hand-back's comment from before step 0 ran, retried: it couldn't be done now, not the runner's tries (review pass 2)");
      const headless = owedWorld((r) => { r.head = null; });
      const hp = stubPub(headless, OWED());
      await reconcile(withPub(pubDeps(headless, {}, {}, { prs: [] }), hp.pub).d);
      ok(hp.calls.length === 0 && readRecord(headless.dir).outcome === "work-failure" && readRecord(headless.dir).notes.some((n) => n.includes("names no commit")), "its commit gone from the record: handed back, not tried, said why");
      const other = owedWorld();
      const tokFile = join(claimsDir(other.runnerDir), "claim-1.json");
      writeFileSync(tokFile, JSON.stringify({ ...JSON.parse(readFileSync(tokFile, "utf8")), id: "claim-2" }), { mode: 0o600 });
      const otp = stubPub(other, OWED());
      await reconcile(withPub(pubDeps(other, {}, {}, { prs: [] }), otp.pub).d);
      ok(otp.calls.length === 0 && readRecord(other.dir).publishTries === 1, "its token file holding another claim's: not tried, not counted");
      const odd = owedWorld();
      writeFileSync(join(claimsDir(odd.runnerDir), "claim-1.json"), "not json", { mode: 0o600 });
      const op = stubPub(odd, OWED());
      await reconcile(withPub(pubDeps(odd, {}, {}, { prs: [] }), op.pub).d);
      ok(op.calls.length === 0 && readRecord(odd.dir).outcome === null && readRecord(odd.dir).publishTries === 1, "its token unreadable: not tried, nothing settled or counted");
      const down = owedWorld();
      const dp = stubPub(down, OWED());
      await reconcile(withPub(pubDeps(down, { brain: "down" }, {}, { prs: [] }), dp.pub).d);
      ok(dp.calls.length === 0 && readRecord(down.dir).publishTries === 1, "the brain down: not tried, not counted");
      const old = owedWorld((r) => { delete r.publishInput; });
      const oldp = stubPub(old, OWED());
      const ox = withPub(pubDeps(old, {}, {}, { prs: [] }), oldp.pub);
      await reconcile(ox.d);
      ok(oldp.calls.length === 0 && ox.seq.includes("renew") && readRecord(old.dir).outcome === null, "a record from before its inputs were kept: its claim renewed meanwhile, as before");
      const bare = owedWorld();
      const bx = pubDeps(bare, {}, {}, { prs: [] });
      await reconcile(bx.d);
      ok(bx.seq.includes("renew") && readRecord(bare.dir).publishTries === 1, "without the publish's wiring: its claim renewed meanwhile, not tried");
      const found = owedWorld();
      const fp = stubPub(found, OWED());
      await reconcile(withPub(pubDeps(found, {}, {}, { prs: [{ number: 30, url: "https://github.com/owner/name/pull/30", createdAt: "2099-01-01T00:00:00Z" }], pr: "open" }), fp.pub).d);
      ok(fp.calls.length === 0 && readRecord(found.dir).pr === 30 && !readRecord(found.dir).owed.some((o) => o.kind === "publish") && readRecord(found.dir).stop === undefined, "the App's PR from its branch found first: adopted, no retry, its owed publish dropped (review pass 1)");
      await reconcile(pubDeps(found, {}, {}, { pr: "merged" }).d);
      ok(isFinished(readRecord(found.dir)), "its PR merged next tick: the record finishes");
      ok(!readRecord(found.dir).owed.some((o) => o.kind === "move"), "adopted with its claim's move landed: no move owed");
      const fu = owedWorld((r) => { r.publishInput = { ...r.publishInput!, leftIn: "unknown" }; });
      const fux = withPub(pubDeps(fu, {}, { state: { name: "Backlog", type: "backlog" } }, { prs: [{ number: 32, url: "https://github.com/owner/name/pull/32", createdAt: "2099-01-01T00:00:00Z" }], pr: "open" }), stubPub(fu, OWED()).pub);
      await reconcile(fux.d);
      ok(readRecord(fu.dir).pushed === undefined && readRecord(fu.dir).pr === 32, "adopted: its pushed dropped with its stop");
      ok(readRecord(fu.dir).publishMoved === true, "adopted: the move said made or owed, once (review pass 4)");
      ok(fux.seq.includes("update:st-ip:-") && !readRecord(fu.dir).owed.some((o) => o.kind === "move"), "adopted with its claim's move maybe missed: the move to In Progress owed, and made (review pass 2)");
      const halfU = owedWorld((r) => { r.pr = 33; r.publishInput = { ...r.publishInput!, leftIn: "unknown" }; });
      const hux = pubDeps(halfU, {}, { state: { name: "Backlog", type: "backlog" } }, { pr: "open" });
      await reconcile(hux.d);
      ok(hux.seq.includes("update:st-ip:-"), "a recorded PR with its claim's move maybe missed: the move to In Progress owed, and made (review pass 2)");
      const liveHalf = owedWorld((r) => { r.pr = 34; r.owed = []; delete r.stop; delete r.pushed; r.publishInput = { ...r.publishInput!, leftIn: "unknown" }; });
      const lhx = pubDeps(liveHalf, {}, { state: { name: "Backlog", type: "backlog" } }, { pr: "open" });
      await reconcile(lhx.d);
      ok(lhx.seq.includes("update:st-ip:-") && readRecord(liveHalf.dir).publishMoved === true, "a PR the live try's publish.ts recorded before the live run settled: the move to In Progress owed and made, once (review pass 3)");
      const lhNext = pubDeps(liveHalf, {}, { state: { name: "Backlog", type: "backlog" } }, { pr: "open" });
      await reconcile(lhNext.d);
      ok(!lhNext.seq.includes("update:st-ip:-"), "the next tick doesn't owe it again (review pass 3)");
      const half = owedWorld((r) => { r.pr = 31; r.publishStalledSince = "2026-12-01T00:00:00.000Z"; r.publishStalledLast = "2026-12-01T06:00:00.000Z"; });
      const hx = pubDeps(half, {}, {}, { pr: "open" });
      await reconcile(hx.d);
      ok(!readRecord(half.dir).owed.some((o) => o.kind === "publish") && readRecord(half.dir).pushed === undefined && readRecord(half.dir).publishStalledSince === undefined && readRecord(half.dir).publishStalledLast === undefined && hx.seq.includes("gh:pr 31"), "a stop after publish.ts recorded its PR: the owed publish dropped, its stall cleared, the run read as published (review passes 1, 6)");
      const unread = owedWorld();
      const up = stubPub(unread, OWED());
      const ux = withPub(pubDeps(unread, {}, {}, { prs: "fail" }), up.pub);
      await reconcile(ux.d);
      ok(up.calls.length === 0 && ux.seq.includes("renew") && readRecord(unread.dir).publishTries === 1 && readRecord(unread.dir).outcome === null, "its branch's PRs unread: not retried or counted, its claim renewed meanwhile");
      const closing = owedWorld();
      await reconcile(withPub(pubDeps(closing, { renew: "closed" }, {}, { prs: "fail" }), stubPub(closing, OWED()).pub).d);
      ok(readRecord(closing.dir).claimLost?.closed === true, "a renewal meanwhile finding the ticket closed: its claim recorded lost to the closing (review pass 1)");
    });

    await section("step 0 keeps a run's report beside its record, a finished run's too when it is behind; GitHub is read for it when its PR has merged or closed, until it answers whole or a day has passed (SMD-4091 PR 2)", async () => {
      /**
       * The report's three reads of GitHub, each said in `seq` as it is asked. `fail` has the PR's read fail,
       * `commitsFail` its commits' and `ciFail` CI's; `state` is the state the PR's read gives (merged unless told).
       */
      const reads = (seq: string[], o: { fail?: boolean; commitsFail?: boolean; ciFail?: boolean; state?: "merged" | "closed" | "open" } = {}): ReportGitHub => ({
        pr: async (prN) => {
          seq.push(`report:pr ${prN}`);
          return o.fail ? { ok: false, detail: "GitHub answered 502 (PR #12)" } : { ok: true, state: o.state ?? "merged", head: H };
        },
        commits: async () => {
          seq.push("report:commits");
          return o.commitsFail ? { ok: false, detail: "GitHub answered 502 (commits)" } : { ok: true, commits: [{ sha: H, parents: 1 }], more: false };
        },
        ciFirst: async () => {
          seq.push("report:ci");
          return o.ciFail ? { ok: false, detail: "GitHub answered 502 (CI)" } : { ok: true, runs: 1, first: [{ name: "Brain Checks", result: "passed", rerun: false }], passingNow: true };
        },
      });
      const asked = (seq: string[]): string[] => seq.filter((s) => s.startsWith("report:"));
      const KEPT_SAID = "what GitHub says of PR #12 now is kept in its record, for its report";

      const w = pubWorld();
      const x = pubDeps(w, {}, {}, { pr: "merged" });
      const res = await reconcile({ ...x.d, reportReads: reads(x.seq) });
      const rec = readRecord(w.dir);
      const kept = readReading(w.dir);
      ok(asked(x.seq).join() === "report:pr 12,report:commits,report:ci" && x.seq.indexOf("report:pr 12") > x.seq.indexOf("comment"), "a PR found merged: GitHub is asked once each for the PR, its commits and CI's first go, after the tick's own steps for the run");
      ok(rec.kept?.pr.state === "merged" && rec.kept.pr.changes === "none" && rec.kept.ci?.result === "passed" && rec.kept.readAt === "2026-12-02T00:00:00.000Z" && isFinished(rec), "the record keeps what GitHub said, and is finished all the same");
      ok(kept !== null && kept.at === "step 0" && kept.github === true && kept.madeAt === "2026-12-02T00:00:00.000Z" && kept.report.run === w.run && kept.report.fate === "merged unchanged" && kept.report.ci?.result === "passed", "its report is kept beside it, made from that read at the tick's time");
      ok(res.reports[0]?.did.includes(KEPT_SAID) && reconcileLines(res).some((l) => l.includes(KEPT_SAID)), "the tick's log says the record keeps GitHub's word");
      const text = readFileSync(reportFile(w.dir), "utf8");
      const again = pubDeps(w, {}, {}, { pr: "merged" });
      await reconcile({ ...again.d, reportReads: reads(again.seq) });
      ok(again.seq.length === 0 && readFileSync(reportFile(w.dir), "utf8") === text, "the next tick, the record finished, reads nothing and writes nothing");

      const plain = pubWorld();
      const p = pubDeps(plain, {}, {}, { pr: "merged" });
      const pres = await reconcile(p.d);
      const pk = readReading(plain.dir);
      ok(pk !== null && pk.github === false && pk.report.fate === "merged, changes unread" && readRecord(plain.dir).kept === undefined && !pres.reports[0]?.did.some((d) => d.includes("report")), "with no reads for the report (a tick without them): the report is kept from the record alone, and nothing is said of it");

      const open = pubWorld();
      const o = pubDeps(open, {}, {}, { pr: "open" });
      await reconcile({ ...o.d, reportReads: reads(o.seq) });
      const openText = readFileSync(reportFile(open.dir), "utf8");
      ok(asked(o.seq).length === 0 && readReading(open.dir)?.report.fate === "PR open" && readRecord(open.dir).kept === undefined, "a PR still open: its report kept from the record, GitHub not read for it");
      const o2 = pubDeps(open, {}, {}, { pr: "open" });
      await reconcile({ ...o2.d, reportReads: reads(o2.seq), now: () => new Date("2026-12-02T00:15:00Z") });
      ok(o2.seq.includes("renew") && readFileSync(reportFile(open.dir), "utf8") === openText, "the next tick, which changes nothing of the run, rewrites nothing");

      const handed = pubWorld();
      const h = pubDeps(handed, {}, { assignee: "Ada Lovelace" }, { pr: "open" });
      await reconcile({ ...h.d, reportReads: reads(h.seq) });
      const hk = readReading(handed.dir);
      ok(asked(h.seq).length === 0 && readRecord(handed.dir).kept === undefined && hk?.report.pr?.letGo === "handed" && hk.github === false, "a PR the runner let go while it was open: its report says so, and GitHub is read for it by nothing");

      const took = pubWorld();
      const tk = pubDeps(took, { renew: "claimed" }, {}, { pr: "open" });
      await reconcile({ ...tk.d, reportReads: reads(tk.seq) });
      ok(readRecord(took.dir).prEnd?.state === "taken" && asked(tk.seq).length === 0 && readRecord(took.dir).kept === undefined && readReading(took.dir)?.report.pr?.letGo === "taken", "and so for a PR let go because its claim was taken");

      // A `kept` that is none the runner writes is read as none, and doesn't stop the read.
      const oddKept = pubWorld((r) => { (r as unknown as { kept: unknown }).kept = { pr: { state: "open" } }; });
      const ok1 = pubDeps(oddKept, {}, {}, { pr: "merged" });
      await reconcile({ ...ok1.d, reportReads: reads(ok1.seq) });
      ok(asked(ok1.seq).length === 3 && readRecord(oddKept.dir).kept?.pr.state === "merged" && readReading(oddKept.dir)?.report.fate === "merged unchanged", "a record whose `kept` is none the runner writes: GitHub is asked, and the record then keeps its word (review pass 1)");

      // Whatever step 0 did: a tick that stops on an error for the run still keeps its report.
      const threw = pubWorld();
      const th = pubDeps(threw, {}, {}, { pr: "open" });
      const thres = await reconcile({ ...th.d, github: { ...th.d.github!, pr: async () => { throw new Error("a bug in the reads"); } } });
      ok(thres.reports[0]?.did.some((x) => x.startsWith("stopped on an error")) === true && readReading(threw.dir)?.report.fate === "PR open" && readReading(threw.dir)?.at === "step 0", "a run step 0 stopped on an error for has its report kept all the same");

      const shut = pubWorld();
      const c = pubDeps(shut, {}, {}, { pr: "closed" });
      await reconcile({ ...c.d, reportReads: reads(c.seq, { state: "closed" }) });
      ok(asked(c.seq).length === 3 && readRecord(shut.dir).kept?.pr.state === "closed" && readReading(shut.dir)?.report.fate === "closed unmerged" && readReading(shut.dir)?.github === true, "a PR found closed without merging is read the same way, and kept as closed");

      // A read GitHub doesn't answer for is made again at the next tick, here with something else still owed for the run.
      const owing = pubWorld();
      const f1 = pubDeps(owing, {}, {}, { pr: "merged", del: "fail" });
      const r1 = await reconcile({ ...f1.d, reportReads: reads(f1.seq, { fail: true }) });
      ok(asked(f1.seq).join() === "report:pr 12" && readRecord(owing.dir).kept === undefined && !r1.reports[0]?.did.includes(KEPT_SAID) && readReading(owing.dir)?.report.unread.includes("GitHub answered 502 (PR #12)") === true && readReading(owing.dir)?.github === false, "a PR GitHub doesn't answer for when the report asks: nothing kept in the record, the report saying the read failed");
      const f2 = pubDeps(owing, {}, {}, { pr: "merged" });
      await reconcile({ ...f2.d, reportReads: reads(f2.seq) });
      ok(asked(f2.seq).length === 3 && readRecord(owing.dir).kept?.pr.state === "merged" && isFinished(readRecord(owing.dir)) && readReading(owing.dir)?.github === true && readReading(owing.dir)?.report.unread.length === 0, "the next tick, its branch's deletion still owed, asks again and keeps it");

      // The read is due by the PR's end, not by whether step 0 still handles the run (review pass 2): a run that finishes
      // in the tick its PR is found merged, as most do, is asked for again while GitHub hasn't answered.
      const AGAIN = `asked again at each tick until 2026-12-03T00:00:00.000Z, ${REPORT_READ_HOURS} hours after its PR was found ended`;
      const at = (minutes: number) => () => new Date(Date.parse("2026-12-02T00:00:00Z") + minutes * 60_000);
      const fin = pubWorld();
      const n1 = pubDeps(fin, {}, {}, { pr: "merged" });
      const nres = await reconcile({ ...n1.d, reportReads: reads(n1.seq, { commitsFail: true }) });
      ok(isFinished(readRecord(fin.dir)) && readRecord(fin.dir).kept === undefined && nres.reports[0]?.did.includes(`PR #12 was read for its report and GitHub didn't answer for it or for its commits, so its record keeps none of GitHub's word: ${AGAIN}`) === true && readReading(fin.dir)?.report.fate === "merged, changes unread", "a PR found merged whose commits GitHub doesn't answer for, its run finished in the same tick: nothing kept, and the tick's log says so and that it is asked again");
      const n2 = pubDeps(fin, {}, {}, { pr: "merged" });
      const nres2 = await reconcile({ ...n2.d, reportReads: reads(n2.seq), now: at(15) });
      ok(n2.seq.join() === "report:pr 12,report:commits,report:ci" && readRecord(fin.dir).kept?.pr.changes === "none" && nres2.reports[0]?.kind === "finished" && nres2.reports[0].did.join() === KEPT_SAID && readReading(fin.dir)?.report.fate === "merged unchanged" && readReading(fin.dir)?.github === true, "the next tick, the run finished and nothing else to do for it: GitHub is asked again, answers, and is kept; the log says so");
      const n3 = pubDeps(fin, {}, {}, { pr: "merged" });
      ok((await reconcile({ ...n3.d, reportReads: reads(n3.seq), now: at(30) })).reports.length === 0 && n3.seq.length === 0, "and then no more");

      const partly = pubWorld();
      const p1 = pubDeps(partly, {}, {}, { pr: "merged" });
      const pres1 = await reconcile({ ...p1.d, reportReads: reads(p1.seq, { ciFail: true }) });
      ok(readRecord(partly.dir).kept?.again === true && readRecord(partly.dir).kept?.ci === null && readReading(partly.dir)?.report.fate === "merged unchanged" && pres1.reports[0]?.did.includes(`what GitHub says of PR #12's changes is kept in its record, for its report; it didn't answer for CI: ${AGAIN}`) === true, "GitHub answering for all but CI: the changes kept, marked to be asked again, and said");
      const p2 = pubDeps(partly, {}, {}, { pr: "merged" });
      await reconcile({ ...p2.d, reportReads: reads(p2.seq), now: at(15) });
      ok(asked(p2.seq).length === 3 && readRecord(partly.dir).kept?.again === undefined && readRecord(partly.dir).kept?.ci?.result === "passed" && readReading(partly.dir)?.report.ci?.result === "passed", "asked again at the next tick, CI answering: kept whole");

      // The asking has an end: a day from the tick that found the PR ended, whatever GitHub goes on saying.
      for (const [what, o, said, requests] of [
        ["the PR itself never answered for", { fail: true }, "GitHub didn't answer for it or for its commits", 1],
        ["its commits never answered for", { commitsFail: true }, "GitHub didn't answer for it or for its commits", 3],
        ["CI never answered for", { ciFail: true }, "it didn't answer for CI", 3],
        ["the PR open again", { state: "open" }, "GitHub says it is open", 3],
      ] as const) {
        const never = pubWorld();
        const v0 = pubDeps(never, {}, {}, { pr: "merged" });
        const vres0 = await reconcile({ ...v0.d, reportReads: reads(v0.seq, o) });
        const v1 = pubDeps(never, {}, {}, { pr: "merged" });
        const vres1 = await reconcile({ ...v1.d, reportReads: reads(v1.seq, o), now: at(REPORT_READ_HOURS * 60 - 1) });
        const v2 = pubDeps(never, {}, {}, { pr: "merged" });
        const vres2 = await reconcile({ ...v2.d, reportReads: reads(v2.seq, o), now: at(REPORT_READ_HOURS * 60) });
        const v3 = pubDeps(never, {}, {}, { pr: "merged" });
        const vres3 = await reconcile({ ...v3.d, reportReads: reads(v3.seq, o), now: at(REPORT_READ_HOURS * 60 * 3) });
        const saidAt = (x: Awaited<ReturnType<typeof reconcile>>): boolean => x.reports[0]?.did.filter((line) => line.includes(said) && line.endsWith(AGAIN)).length === 1;
        ok(asked(v0.seq).length === requests && asked(v1.seq).length === requests && saidAt(vres0) && saidAt(vres1) && v2.seq.length === 0 && vres2.reports.length === 0 && v3.seq.length === 0 && vres3.reports.length === 0, `${what}: asked in the tick that found the PR ended and a minute short of ${REPORT_READ_HOURS} hours after, each read said in one line; not at ${REPORT_READ_HOURS} hours, nor two days on`);
      }

      // The line says what the record holds, not what the read gave: a part an earlier read answered stays.
      const flap = pubWorld();
      const fl0 = pubDeps(flap, {}, {}, { pr: "merged" });
      await reconcile({ ...fl0.d, reportReads: reads(fl0.seq, { ciFail: true }) });
      const fl1 = pubDeps(flap, {}, {}, { pr: "merged" });
      const flres = await reconcile({ ...fl1.d, reportReads: reads(fl1.seq, { commitsFail: true }), now: at(15) });
      ok(readRecord(flap.dir).kept?.again === true && readRecord(flap.dir).kept?.pr.changes === "none" && flres.reports[0]?.did.join() === `PR #12 was read for its report and GitHub didn't answer for it or for its commits, so its record keeps what an earlier read answered, and nothing of this one: ${AGAIN}`, "a read that answers nothing after one that answered in part: the part stays, and the line says the record keeps it (review pass 3)");

      // The day is counted from the tick that found the PR ended, by this Mac's clock; an end dated more than a minute ahead of the
      // clock is not due, though one up to a minute ahead still is.
      const ahead = pubWorld();
      const a0 = pubDeps(ahead, {}, {}, { pr: "merged" });
      await reconcile({ ...a0.d, reportReads: reads(a0.seq, { commitsFail: true }) });
      const a1 = pubDeps(ahead, {}, {}, { pr: "merged" });
      await reconcile({ ...a1.d, reportReads: reads(a1.seq, { commitsFail: true }), now: () => new Date(Date.parse("2026-12-02T00:00:00Z") - 61_000) });
      const a2 = pubDeps(ahead, {}, {}, { pr: "merged" });
      await reconcile({ ...a2.d, reportReads: reads(a2.seq, { commitsFail: true }), now: () => new Date(Date.parse("2026-12-02T00:00:00Z") - 59_000) });
      ok(readRecord(ahead.dir).prEnd?.at === "2026-12-02T00:00:00.000Z" && a1.seq.length === 0 && asked(a2.seq).length === 3, "a PR's end dated 61 seconds ahead of the clock (a clock stepped back) is not asked for; one 59 seconds ahead is, as just now (review pass 3)");

      const foreign = pubWorld((r) => { r.branch = "main"; });
      const fo = pubDeps(foreign, {}, {}, { pr: "merged" });
      const fores = await reconcile({ ...fo.d, reportReads: reads(fo.seq) });
      ok(readRecord(foreign.dir).prEnd?.state === "merged" && asked(fo.seq).length === 0 && !fores.reports[0]?.did.some((x) => x.includes("for its report")) && readReading(foreign.dir)?.report.unread.some((x) => x.includes("isn't one the runner makes")) === true, "a record whose branch is none the runner makes: nothing asked of GitHub for its report, and no read said (review pass 3)");

      // A finished run whose kept report gives its PR by the record's own word, though the record keeps GitHub's: the
      // file's one write failed in the tick that kept it. Made again, once.
      const behind = pubWorld();
      await keepReading({ state: behind.state, runnerDir: behind.runnerDir, dir: behind.dir, at: "end", gh: null, now: new Date("2026-12-01T23:00:00Z") });
      const asTheRunLeftIt = readFileSync(reportFile(behind.dir), "utf8");
      const b0 = pubDeps(behind, {}, {}, { pr: "merged" });
      await reconcile({ ...b0.d, reportReads: reads(b0.seq) });
      writeFileSync(reportFile(behind.dir), asTheRunLeftIt);
      const b1 = pubDeps(behind, {}, {}, { pr: "merged" });
      const bres = await reconcile({ ...b1.d, reportReads: reads(b1.seq), now: at(15) });
      const madeAgain = readReading(behind.dir);
      const b2 = pubDeps(behind, {}, {}, { pr: "merged" });
      await reconcile({ ...b2.d, reportReads: reads(b2.seq), now: at(30) });
      ok(JSON.parse(asTheRunLeftIt).report.fate === "PR open" && isFinished(readRecord(behind.dir)) && b1.seq.length === 0 && bres.reports.length === 0 && madeAgain?.report.fate === "merged unchanged" && madeAgain.report.pr?.from === "github" && madeAgain.madeAt === at(15)().toISOString() && readReading(behind.dir)?.madeAt === at(15)().toISOString(), "a finished run whose kept report still gives the PR as the run left it, the record keeping GitHub's word since: made again from the record, with nothing asked or said, and then left (review pass 3)");

      ok(REPORT_READ_HOURS === 24, "the asking lasts a day");

      // A finished run's kept report made before the run was judged for what is left beside it is made again once it is.
      const resting = world((r) => { settled("work-failure")(r); r.startedAt = "2026-12-01T23:00:00.000Z"; r.workEndedAt = "2026-12-01T23:59:00.000Z"; r.endedAt = "2026-12-01T23:59:00.000Z"; }, false);
      mkdirSync(clonePath(resting.dir), { recursive: true });
      await keepReading({ state: resting.state, runnerDir: resting.runnerDir, dir: resting.dir, at: "end", gh: null, now: new Date("2026-12-02T00:00:00Z") });
      const restingText = readFileSync(reportFile(resting.dir), "utf8");
      await reconcile({ ...deps(resting).d, now: at(15) });
      const stillResting = readFileSync(reportFile(resting.dir), "utf8") === restingText;
      const rres = await reconcile({ ...deps(resting).d, now: at(45) });
      ok(JSON.parse(restingText).report.settling === true && stillResting && readReading(resting.dir)?.report.settling === false && readReading(resting.dir)?.report.rules.some((x) => x.includes("work trees left behind")) === true && rres.reports.length === 0, "a finished run that ended with its clone left: its report, made while it was not yet judged, is left while that lasts and made again once it is judged, naming what was left (review pass 2)");
      await reconcile({ ...deps(resting).d, now: at(60) });
      ok(readReading(resting.dir)?.madeAt === at(45)().toISOString(), "and then left as it is");

      // What is at a finished run's report.json and is no kept report (a file cut short, or edited) is replaced.
      const cut = world(settled("passed"), false);
      await reconcile(deps(cut).d);
      writeFileSync(reportFile(cut.dir), readFileSync(reportFile(cut.dir), "utf8").slice(0, 40));
      const cres = await reconcile({ ...deps(cut).d, now: at(15) });
      ok(cres.reports.length === 0 && readReading(cut.dir)?.report.fate === "gate passed, not published" && readReading(cut.dir)?.madeAt === at(15)().toISOString(), "a finished run whose kept report was cut short: replaced at the next tick, with nothing said (review pass 3)");

      // A finished run with no kept report is given one once, and "once" is once it is written: one whose report can't
      // be written is tried, and said, at every tick.
      if (process.getuid?.() !== 0) {
        const locked = world(settled("passed"), false);
        chmodSync(locked.dir, 0o500);
        const l1 = await reconcile(deps(locked).d);
        const l2 = await reconcile({ ...deps(locked).d, now: at(15) });
        chmodSync(locked.dir, 0o700);
        ok([l1, l2].every((x) => x.reports.length === 1 && x.reports[0].kind === "finished" && x.reports[0].did.length === 1 && x.reports[0].did[0].startsWith("its report couldn't be kept beside its record (") && x.reports[0].did[0].includes("its directory") && !x.reports[0].did[0].includes(locked.dir)) && !existsSync(reportFile(locked.dir)), "a finished run with no kept report, in a directory that can't be written: tried at each tick, and said each time, the directory by no path");
      }

      // Once the record keeps GitHub's word, a run still handled is read no more.
      const keptOwing = pubWorld();
      const k1 = pubDeps(keptOwing, {}, {}, { pr: "merged", del: "fail" });
      await reconcile({ ...k1.d, reportReads: reads(k1.seq) });
      const k2 = pubDeps(keptOwing, {}, {}, { pr: "merged", del: "fail" });
      await reconcile({ ...k2.d, reportReads: reads(k2.seq) });
      ok(asked(k1.seq).length === 3 && readRecord(keptOwing.dir).kept !== undefined && k2.seq.includes("gh:delete") && asked(k2.seq).length === 0 && !isFinished(readRecord(keptOwing.dir)), "a run whose record already keeps GitHub's word, its branch's deletion still owed: handled again, and GitHub not asked again for its report");

      const dead = world(work);
      const dd = deps(dead);
      await reconcile({ ...dd.d, reportReads: reads(dd.seq) });
      ok(readReading(dead.dir)?.report.fate === "work failure" && readReading(dead.dir)?.at === "step 0" && asked(dd.seq).length === 0, "a run found dead and handed back: its report kept as step 0 left it, with no PR to read");

      const stuck = pubWorld();
      mkdirSync(join(reportFile(stuck.dir), "x"), { recursive: true });
      const s = pubDeps(stuck, {}, {}, { pr: "merged" });
      const sres = await reconcile(s.d);
      ok(isFinished(readRecord(stuck.dir)) && comments(s.gqlCalls) === 1 && sres.reports[0]?.did.some((d) => d.startsWith("its report couldn't be kept beside its record (")) === true && !sres.reports[0]?.did.some((d) => d.startsWith("stopped on an error")), "a report that can't be written is said in the tick's log, and changes nothing of what step 0 did");

      // A finished run is handled no further, but is not left with no report, or with one this tick made false (review pass 1).
      const done = world(settled("passed"), false);
      const dn = deps(done);
      const dres = await reconcile({ ...dn.d, reportReads: reads(dn.seq) });
      const doneText = existsSync(reportFile(done.dir)) ? readFileSync(reportFile(done.dir), "utf8") : "";
      ok(readReading(done.dir)?.at === "step 0" && readReading(done.dir)?.report.fate === "gate passed, not published" && dres.reports.length === 0 && dn.seq.length === 0, "a run finished before the tick, with no kept report (its own write at its end failed, or it ended before the runner kept one): it gets one, with nothing said or sent");
      updateRecord(done.dir, (r) => { r.claimEnd = "lost"; });
      await reconcile(deps(done).d);
      ok(doneText !== "" && readFileSync(reportFile(done.dir), "utf8") === doneText, "once: a finished run whose kept report is not behind is left as it is, though its record says more since (how its claim ended)");

      const old = world((r) => { settled("published")(r); r.step = "publish"; r.pr = 12; r.head = H; r.prEnd = { state: "merged", at: "2026-11-30T23:00:00.000Z" }; }, false);
      const od = pubDeps(old, {}, {}, { pr: "merged" });
      const ores = await reconcile({ ...od.d, reportReads: reads(od.seq) });
      ok(ores.reports.length === 0 && od.seq.length === 0 && readReading(old.dir)?.report.fate === "merged, changes unread" && readReading(old.dir)?.github === false && readRecord(old.dir).kept === undefined, "a finished run whose PR was found merged more than a day ago, before the runner kept GitHub's word: its report is made from the record alone, GitHub not read for it");
      const undated = world((r) => { settled("published")(r); r.step = "publish"; r.pr = 12; r.head = H; r.prEnd = { state: "merged", at: "t" }; }, false);
      const ud = pubDeps(undated, {}, {}, { pr: "merged" });
      await reconcile({ ...ud.d, reportReads: reads(ud.seq) });
      ok(ud.seq.length === 0 && existsSync(reportFile(undated.dir)), "nor for one whose record gives its PR's end no time that reads as one");

      // The report names a token only by a claim id shaped as the brain's are.
      const LEFT_CLAIM = "11111111-2222-4333-8444-555555555555";
      const left = world((r) => { settled("passed")(r); r.claimId = LEFT_CLAIM; r.claimEnd = "released"; r.startedAt = "2026-12-01T00:00:00.000Z"; r.workEndedAt = "2026-12-01T00:30:00.000Z"; }, false);
      writeToken(claimsDir(left.runnerDir), { id: LEFT_CLAIM, token: `wc_${"a".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
      await keepReading({ state: left.state, runnerDir: left.runnerDir, dir: left.dir, at: "end", gh: null, now: new Date("2026-12-02T00:00:00Z") });
      const rulesBefore = readReading(left.dir)?.report.rules ?? [];
      const lres = await reconcile(deps(left).d);
      ok(rulesBefore.length === 1 && rulesBefore[0].includes("token is still kept") && lres.reports[0]?.kind === "finished" && lres.reports[0].did.join() === "deleted a token left after its claim's end was recorded" && readReading(left.dir)?.report.rules.length === 0 && readReading(left.dir)?.at === "step 0", "a finished run whose leftover token this tick deleted: its kept report, which said the token was left, is made again and says so no more");
    });

    await section("ticketNow: whom a ticket is assigned or delegated to, as Linear names them", async () => {
      const asked: string[] = [];
      const gqlOf = (issue: Record<string, unknown>): Gql => (async <T>(query: string): Promise<GqlResult<T>> => { asked.push(query); return { data: { issue: { identifier: "SMD-9", state: IN_PROGRESS, labelIds: [], ...issue } } as T, errors: [] }; }) as Gql;
      const none = await ticketNow(gqlOf({ assignee: null, delegate: null }), "SMD-9");
      ok(none.ok && none.assignee === null && none.delegate === null, "unassigned and undelegated: neither");
      ok(/assignee \{ id name \}/.test(asked[0]) && /delegate \{ id name \}/.test(asked[0]), "the read asks for both, by id and name");
      const named = await ticketNow(gqlOf({ assignee: { id: "u1", name: `  Ada\n${"x".repeat(200)}` }, delegate: { id: "u2", name: "" } }), "SMD-9");
      ok(named.ok && named.assignee !== null && named.assignee.name !== null && named.assignee.name.length <= 80 && !named.assignee.name.includes("\n") && named.delegate !== null && named.delegate.name === null, "a name on one line, cut short; a blank one is no name, the delegate still there");
      const older = await ticketNow(gqlOf({}), "SMD-9");
      ok(older.ok && older.assignee === null && older.delegate === null, "an answer without the fields reads as neither");
    });

    await section("a published run's owed PR link, after its PR settled, is still its link", () => {
      const w = pubWorld((r) => { r.outcome = "published"; r.prEnd = { state: "merged", at: "t" }; r.branchEnd = "deleted"; });
      const rec = readRecord(w.dir);
      ok(commentFor(w.dir, rec, "owner/name").includes("pull/12") && commentFor(w.dir, rec, "owner/name", "pr-link").includes("pull/12"), "an owed comment with no kind, or the link's, says the PR's link");
      ok(commentFor(w.dir, rec, "owner/name", "merged").includes("merged"), "the merged one says merged");
    });

    await section("the run's machine beside step 0's reading: a difference is a line, and nothing acts on it (SMD-5374 PR 2)", async () => {
      ok(machine.ok, `run-machine.ts loads through loadPackaged, in a process started with the runner's flags${machine.ok ? "" : `: ${machine.problem}`}`);
      // What step 0 did with a record, whatever fold it was given: everything `did` holds, below.
      const acted = async (shape: (r: RunRecord) => void, fold: Fold | null, gs: GhScenario | null = {}) => {
        // The record's start is the one thing a world takes from the real clock: fixed here, so two worlds compare whole.
        const w = world((r) => { r.startedAt = "2026-12-01T00:00:00.000Z"; shape(r); });
        // With a GitHub unless the row gives none, so a branch deleted on a difference is among what is compared
        // (review pass 4: with none, `deletes` was always empty). The worlds hand step 0 no publish and no report's reads: an act through
        // either would not show here.
        const x = deps(w, {}, {}, [], {}, gs);
        if (fold === null) delete x.d.fold;
        else x.d.fold = fold;
        const res = await reconcileOnce(x.d);
        // Everything step 0 did and left: its calls in order, each request to the brain and to Linear with what it
        // sent, each signal it sent and each branch it deleted, its reports, what it said it couldn't read and what it
        // ended, and every file under the state directory and the runner's own by its name, its mode and what it holds
        // (review pass 2: the calls' names and two directories' names let a changed request, a changed token and a new
        // file by). The world's own names are put aside, so two worlds compare.
        const aside = (text: string): string => [w.run, w.state, w.runnerDir].reduce((t, own) => t.split(own).join("·"), text);
        const files = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).sort().map((n) => { const st = lstatSync(join(dir, n)); return `${n} ${st.mode.toString(8)} ${st.isFile() ? readFileSync(join(dir, n), "utf8") : ""}`; });
        return { w, res, did: aside(JSON.stringify([x.seq, x.fetchCalls, x.gqlCalls, x.sent, x.deletes, res.reports.map((p) => [p.kind, p.did, p.owed]), res.unreadable, res.ended, files(w.state), files(w.runnerDir)])) };
      };
      const real = machine.ok ? machine.module.project : null;
      const alone = await acted(work, null);
      ok(alone.res.machine === undefined && machineLines(alone.res).length === 0, "a reconcile given no fold: nothing of the machine in its result, and no line");
      if (real !== null) {
        const alike = await acted(work, real);
        ok(alike.res.machine?.folded === 1 && alike.res.machine.differ.length === 0 && JSON.stringify(machineLines(alike.res)) === JSON.stringify([`${FOLD_READ} 1 record(s), each as step 0 does`]) && alike.did === alone.did, "a record the machine reads as step 0 does: folded, the count its one line, with none of the machine's words, and step 0 does what it did with no fold");
        // A record no run writes: stopped during its publish with its link's comment owed and no PR (run-events.ts
        // IMPOSSIBLE_RECORDS; step 0 still guards for it).
        const odd = (r: RunRecord): void => { r.step = "publish"; r.owed = [{ kind: "comment", why: "link", at: "t" }]; };
        const refused = await acted(odd, real);
        const line = differLines(refused.res)[0] ?? "";
        ok(refused.res.machine?.differ.length === 1 && line === `${refused.w.run} (SMD-9): the run's machine doesn't take its record, which step 0 reads publishing: of the 9 event(s) the record implies, number 8 (step-owed) came while the run was publishing: a run that is publishing doesn't take it`, `a record the machine doesn't take: one line, by its run and its ticket, with step 0's kind, the event and the state (${line.slice(0, 200)})`);
        ok(refused.did === (await acted(odd, null)).did && JSON.stringify(machineLines(refused.res)) === JSON.stringify([`${FOLD_READ} 1 record(s), 1 of them otherwise than step 0 does`, ...differLines(refused.res)]) && !reconcileLines(refused.res).some((l) => l.includes("the run's machine")), "and step 0 does with it what it does with no fold; the count says one read otherwise, then the line, among none of step 0's lines");
        // A ticket of 2,500 characters: cut in the line, so the line's own words are never pushed off its end.
        const long = await acted((r) => { odd(r); r.ticket = "T".repeat(2500); }, real);
        ok(long.res.machine?.differ.length === 1 && differLines(long.res)[0].startsWith(`${long.w.run} (${"T".repeat(40)}): the run's machine doesn't take its record`), "a record with a very long ticket: the ticket is cut in the machine's line, and the line's own words follow it (review pass 1)");
        // The fold is given what `classify` was given: the record after step 0's mends before it reads a kind (an
        // owed publish beside its recorded PR taken off), and the token path as it is after them (a leftover token
        // deleted).
        let given: readonly { type: string; at?: string; kind?: string }[] = [];
        const capturing: Fold = (events) => { given = events as typeof given; return real(events); };
        await acted((r) => { r.step = "publish"; r.pr = 77; r.owed = [{ kind: "publish", why: "p", at: "t" }]; }, capturing);
        const mended = given;
        await acted((r) => { settled("work-failure")(r); r.claimEnd = "released"; }, capturing);
        ok(mended.some((e) => e.type === "pr-opened") && !mended.some((e) => e.type === "step-owed" && e.kind === "publish") && given.some((e) => e.type === "token-seen" && e.at === "none") && !given.some((e) => e.type === "token-seen" && e.at === "file"), "the fold is given the record and the token path as `classify` was: after an owed publish beside its PR is taken off, and after a leftover token is deleted (review pass 1)");
        // A run whose directory has a very long name: cut in the line too. A step no run writes, so the machine
        // doesn't take it.
        n++;
        const longNamed = { state: join(root, `s${n}`), runnerDir: join(root, `r${n}`) };
        mkdirSync(longNamed.runnerDir, { recursive: true, mode: 0o700 });
        const longRun = startRecord(longNamed.state, { run: "L".repeat(120), ticket: "SMD-9", base: "base0", branch: "agent/smd-9-fix-it" });
        updateRecord(runDir(longNamed.state, longRun.run), (r) => { r.step = "lock"; });
        const lx = deps(longNamed);
        const lres = await reconcileOnce(lx.d);
        ok(lres.machine?.differ.length === 1 && differLines(lres)[0].startsWith(`${"L".repeat(80)} (SMD-9): the run's machine doesn't take its record`), "a run with a very long name: the name is cut in the machine's line (review pass 2)");
        const finishedRec = world(settled("passed"), false);
        const fx = deps(finishedRec);
        const fres = await reconcileOnce(fx.d);
        ok(fres.reports.length === 0 && fres.machine?.folded === 1 && fres.machine.differ.length === 0, "a finished record, which step 0 handles no further, is folded all the same");
      }
      // Stand-ins for the fold: one that reads every record finished, and one that throws.
      const FINISHED: ReturnType<Fold> = { ok: true, state: { name: "finished", step: "work", outcome: "no-op", claim: null, token: "none", claimEnd: null, claimLost: false, pr: null, prEnd: null, owed: [], gate: null, workerSession: false, rework: null } };
      const other = await acted(work, () => FINISHED);
      ok(other.res.machine?.differ.length === 1 && differLines(other.res)[0].endsWith("the run's machine reads its record otherwise: finished, which is step 0's finished, where step 0 reads it died") && other.did === alone.did, "a fold that gives a state of another kind: said, with the state and both kinds, and step 0 goes by its own reading");
      const unborn = await acted(work, () => (FINISHED.ok ? { ok: true, state: { ...FINISHED.state, name: "new" } } : FINISHED));
      ok(unborn.res.machine?.differ.length === 1 && differLines(unborn.res)[0].endsWith("the run's machine reads its record otherwise: new, which is no kind of step 0's, where step 0 reads it died") && unborn.did === alone.did, "a fold that gives the state before any event, which reads as no kind: said so");
      // The same for every kind step 0 reads, in a world with a GitHub and in one with none, under a fold that gives
      // another state and under one that refuses. The rows above have a difference on a run that died and on one
      // stopped during its publish, each in a world with a GitHub, and on no other: an act on a difference of any
      // other kind, or where GitHub can't be read, passed them (the tidy's check reader, with six mutants).
      const NEW: Fold = () => (FINISHED.ok ? { ok: true, state: { ...FINISHED.state, name: "new" } } : FINISHED);
      const REFUSES: Fold = () => ({ ok: false, at: 0, event: "started", in: "new", why: "a stand-in that takes nothing" });
      const KINDS: [string, (r: RunRecord) => void][] = [
        ["died", work],
        ["publishing", (r) => { r.step = "publish"; r.owed = [{ kind: "comment", why: "link", at: "t" }]; }],
        ["published", (r) => { r.step = "publish"; r.pr = 77; }],
        ["unclaimed", (r) => { r.claimId = null; }],
        ["released", (r) => { r.step = "work"; r.claimEnd = "released"; }],
        ["stranded", settled("work-failure")],
        ["owed", settled("work-failure", [{ kind: "move", why: "m", at: "t", to: "Backlog" }], (r) => { r.claimEnd = "released"; })],
        ["finished", settled("work-failure", [], (r) => { r.claimEnd = "released"; })],
        ["round", (r) => { r.claimId = null; r.round = { n: 1, published: "run-0", pr: 12, claimId: "claim-1", startHead: PR_HEAD, main: null, merged: null }; }],
      ];
      for (const gs of [{}, null]) for (const [kind, shape] of KINDS) {
        const none = (await acted(shape, null, gs)).did;
        const [state, refusal] = [await acted(shape, NEW, gs), await acted(shape, REFUSES, gs)];
        ok(differLines(state.res).length === 1 && differLines(state.res)[0].endsWith(`where step 0 reads it ${kind}`) && differLines(refusal.res).length === 1 && differLines(refusal.res)[0].includes(`doesn't take its record, which step 0 reads ${kind}: `) && state.did === none && refusal.did === none, `a record step 0 reads ${kind}, in a world with ${gs ? "a" : "no"} GitHub: a fold that gives another state, and one that refuses, are each said, and step 0 does with the record what it does with no fold`);
      }
      // A thrown value no words can be made of: said so, and never thrown on into step 0's own catch.
      const wordless = await acted(work, () => { throw Object.create(null); });
      ok(wordless.res.machine?.differ.length === 1 && differLines(wordless.res)[0].endsWith("the run's machine couldn't fold its record, which step 0 reads died: a thrown value with no words of its own") && wordless.did === alone.did, "a fold that throws a value with no words of its own: said, and step 0 goes on (review pass 1)");
      // A record that implies more events than a fold is held to is not folded: at the bound it is, one past it not.
      {
        const big = readRecord(world(settled("passed"), false).dir);
        const session = (ended: boolean): RunRecord["sessions"][number] => ({ role: "worker", ...(ended ? {} : { ended: SESSION_UNENDED }) }) as RunRecord["sessions"][number];
        while (impliedEvents(big, "none").length + 2 <= FOLD_MAX_EVENTS) big.sessions.push(session(true));
        while (impliedEvents(big, "none").length < FOLD_MAX_EVENTS) big.sessions.push(session(false));
        let folds = 0;
        const counting: Fold = () => { folds++; return FINISHED; };
        const at = besideClassify(counting, big, "none", "finished");
        const atFolds = folds;
        big.sessions.push(session(false));
        const past = besideClassify(counting, big, "none", "finished");
        ok(FOLD_MAX_EVENTS === 2000 && impliedEvents(big, "none").length === FOLD_MAX_EVENTS + 1 && atFolds === 1 && at.differs === null && folds === 1 && past.state === null && past.differs === `the run's machine isn't asked of its record, which step 0 reads finished: the record implies ${FOLD_MAX_EVENTS + 1} events, and no more than ${FOLD_MAX_EVENTS} are folded`, `a record that implies ${FOLD_MAX_EVENTS} events is folded, and one that implies one more is said and not folded (review pass 1)`);
      }
      const thrown = await acted(work, () => { throw new Error(`the fold broke${"!".repeat(300)}\nits second line`); });
      ok(thrown.res.machine?.differ.length === 1 && differLines(thrown.res)[0].endsWith(`the run's machine couldn't fold its record, which step 0 reads died: the fold broke${"!".repeat(186)}`) && thrown.did === alone.did, "a fold that throws: said in one line, its words cut at 200, and step 0 goes on");
      const twoLines = await acted(work, () => { throw new Error("the fold broke\nits second line"); });
      ok(twoLines.res.machine?.differ.length === 1 && differLines(twoLines.res)[0].endsWith("the run's machine couldn't fold its record, which step 0 reads died: the fold broke"), "and of words on two lines, the first alone is said");
      let asked = 0;
      const shapeless = world(work);
      writeFileSync(recordFile(shapeless.dir), JSON.stringify({ run: shapeless.run, ticket: "SMD-9", outcome: null, claimId: "claim-1", pr: null, step: "work", sessions: [] }));
      const sx = deps(shapeless);
      sx.d.fold = () => { asked++; return FINISHED; };
      const sres = await reconcileOnce(sx.d);
      ok(asked === 0 && sres.machine?.folded === 0 && sres.unreadable.length === 1, "a record that isn't one the runner writes is never folded: `classify` would throw on it");
      const many = (k: number): string[] => machineLines({ reports: [], unreadable: [], ended: [], machine: { folded: k + 5, differ: Array.from({ length: k }, (_, i) => ({ run: `run-${i}`, ticket: "SMD-9", said: "the run's machine reads its record otherwise" })) } });
      ok(MACHINE_LINES === 10 && many(MACHINE_LINES).length === MACHINE_LINES + 1 && many(MACHINE_LINES + 3).length === MACHINE_LINES + 2 && many(MACHINE_LINES + 3)[MACHINE_LINES + 1] === "the run's machine reads 3 more record(s) otherwise than step 0 does: live-run.ts --states lists every one" && many(MACHINE_LINES + 3)[MACHINE_LINES].startsWith(`run-${MACHINE_LINES - 1} `), `the tick's log names the first ${MACHINE_LINES} records read otherwise, and counts the rest`);
      ok(many(3)[0] === `${FOLD_READ} 8 record(s), 3 of them otherwise than step 0 does` && many(0).join() === `${FOLD_READ} 5 record(s), each as step 0 does` && machineLines({ reports: [], unreadable: [], ended: [], machine: { folded: 0, differ: [] } }).join() === `${FOLD_READ} 0 record(s)` && !many(0)[0].includes("the run's machine") && !FOLD_READ.includes("machine"), "the count line comes first, at every reconcile with a fold: how many were folded, and how many read otherwise; it holds none of the machine's lines' words, so a search for those finds differences alone (review pass 1)");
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
      // The other three of the shape test's four: no sessions list, a ticket that is no text, and a step that is
      // none of the runner's.
      for (const [name, rec] of [["run-sessionless", { ticket: "SMD-9", owed: [] }], ["run-ticketless", { ticket: 9, owed: [], sessions: [] }], ["run-stepless", { ticket: "SMD-9", owed: [], sessions: [], step: "a newer runner's step" }]] as const) {
        mkdirSync(join(runsDir(w.state), name), { recursive: true });
        writeFileSync(recordFile(join(runsDir(w.state), name)), JSON.stringify({ run: name, outcome: "work-failure", claimId: "claim-1", pr: null, step: "work", ...rec }));
      }
      const res = await reconcile(t.d);
      ok(res.reports.length === 0 && t.seq.length === 0, "a finished record is skipped");
      ok(res.unreadable.some((u) => u.startsWith("run-sessionless")) && res.unreadable.some((u) => u.startsWith("run-ticketless")) && res.unreadable.some((u) => u.startsWith("run-stepless")) && res.unreadable.length === 5, "and so is one with no sessions list, one whose ticket is no text, and one at a step that is none of the runner's: five records unread, each said (SMD-5374 PR 2)");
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

  // Every reconcile above was given the run's machine. It reads each record this check makes as step 0 does, but the
  // few made on purpose as no run writes them, each for a guard of step 0's: counted here by the event the machine
  // refused, the state the run was in and the kind step 0 read, so a fixture that drifts from what a run writes fails
  // this row.
  //   - step-owed while publishing, read publishing, 4: a run stopped during its publish that owes its link's comment
  //     or its move with no PR recorded (the adopted PR's link owed once; a retried publish's link and move owed once);
  //   - settled while running, read owed, 1: a settled run that owes its publish, and a capture ("stays owed, for
  //     later cuts");
  //   - claim-recorded while round, read finished, 1: a round's own record that names a claim, never taken for the
  //     claim's holder;
  //   - step-owed while round, read round, 1: a round's own record with a PR written in it, and a publish owed.
  const NO_RUN_WRITES: Record<string, number> = { "step-owed while publishing, read publishing": 4, "settled while running, read owed": 1, "claim-recorded while round, read finished": 1, "step-owed while round, read round": 1 };
  const refusals = new Map<string, number>();
  for (const l of beside.differ) {
    const m = /which step 0 reads ([a-z]+): of the \d+ event\(s\) the record implies, number \d+ \(([a-z-]+)\) came while the run was ([a-z-]+): /.exec(l);
    const key = m ? `${m[2]} while ${m[3]}, read ${m[1]}` : l.slice(0, 160);
    refusals.set(key, (refusals.get(key) ?? 0) + 1);
  }
  const unlooked = [...refusals].filter(([k, c]) => NO_RUN_WRITES[k] !== c).map(([k, c]) => `${k}: ${c}, not ${NO_RUN_WRITES[k] ?? 0}`).concat(Object.keys(NO_RUN_WRITES).filter((k) => !refusals.has(k)).map((k) => `${k}: 0, not ${NO_RUN_WRITES[k]}`));
  ok(machine.ok && beside.reconciles >= 400 && beside.folded >= 400 && unlooked.length === 0, `over this check's ${beside.reconciles} reconciles the run's machine folded ${beside.folded} records beside step 0's reading, and read each as step 0 did but ${beside.differ.length} made here as no run writes them${unlooked.length ? `: ${unlooked.slice(0, 5).join("; ")}` : ""} (SMD-5374 PR 2)`);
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
