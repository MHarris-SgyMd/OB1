/**
 * tick-check.ts — the offline self-check of cut 3c-2b (SMD-4087): the schedule's tick (tick.ts), driven end to end
 * over stubs: Linear, the brain's REST core and GitHub through a stub fetch, git through a stub runner and spawn,
 * caffeinate stood in for, and `runTaken` stood in for, so no case reaches a session, a claim or a macOS-only binary.
 * The state and runner directories are temp ones of its own. No key, no network, no signal.
 *
 *   bun scripts/agent-runner/tick-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir, writeToken } from "./claims.ts";
import { sha256Text, type Config, type Fetch } from "./facts.ts";
import { MIRROR_TICKETS, mirrorLabels, mirrorPlan, type MirrorInput } from "./mirror.ts";
import { LABELLED_QUERY } from "./facts.ts";
import type { Ticket, TicketApproval } from "./select.ts";
import type { Gql } from "../../db/linear-api.ts";
import { START_FLAGS, startFlagsProblem } from "./dry-run.ts";
import { startedAgainWithFlags } from "./install.ts";
import { KILL_SWITCH, OUTAGES_FILE, OUTAGE_TICKS, lockTick, readOutages } from "./gates.ts";
import { lockBareRepo, type ExecEnv, type Taken, type runTaken } from "./live-run.ts";
import type { LiveResult } from "./live.ts";
import { FOLD_READ, type ProcessDeps } from "./reconcile.ts";
import type { GitRun } from "./gate.ts";
import { runDir, startRecord, updateRecord } from "./record.ts";
import { candidatesOf, selectionDeps, tick, type TickIo } from "./tick.ts";

const MAINTAINER = "84f71912-b718-4b55-83a8-2df54580172c";
const REST = "http://127.0.0.1:1/api";
const PINNED = ["--claude", "/bin/sh", "--sha256", "a".repeat(64), "--version", "2.1.329"];
/** Monday 2026-12-07, 12:00 Central: inside the hours. */
const NOON = new Date("2026-12-07T18:00:00.000Z");
/** Sunday 2026-12-06, 22:00 Central: outside the hours. */
const NIGHT = new Date("2026-12-07T04:00:00.000Z");
/** GitHub's answer once its rate limit is spent: a 403 with none remaining. */
const SPENT = { status: 403, headers: { "x-ratelimit-remaining": "0" } };
const T0 = "2026-11-01T00:00:00.000Z";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>;

/** A labelled ticket as the board query answers it, the maintainer's own add of the label its history. */
const issue = (identifier: string, createdAt = T0) => ({
  identifier, title: `Fix ${identifier}`, description: "", priority: 2, createdAt, state: { name: "Backlog", type: "backlog" }, assignee: null, delegate: null, labelIds: ["L-ready"],
  inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] },
  history: { pageInfo: { hasNextPage: false }, nodes: [{ createdAt, updatedAt: createdAt, actorId: MAINTAINER, botActor: null, addedLabelIds: ["L-ready"], updatedDescription: false, toTitle: null }] },
});

/** A stub git for the bare repository: ensureBareRepo runs with no real git. */
const bareGit: GitRun = (args) => {
  if (args.includes("for-each-ref")) return { code: 0, stdout: "refs/heads/main\n", stderr: "" };
  // No symbolic ref at a kept name (SMD-5327 PR 2b review pass 8).
  if (args.includes("symbolic-ref") && args.includes("-q")) return { code: 1, stdout: "", stderr: "" };
  if (args.includes("--get")) return { code: 1, stdout: "", stderr: "" };
  if (args.includes("rev-parse")) return { code: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
  if (args.includes("config")) return { code: 0, stdout: "local\tcore.bare\n", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

const NO_PROCS: ProcessDeps = { list: () => [], kill: () => { throw new Error("no signal in the self-check"); }, sleep: async () => {}, self: { pid: 1, pgid: 1 } };

/**
 * What a stub `runTaken` answers for a ticket: the stage a run reached (with the claim in its way, if any), a refusal
 * (about the ticket or the run; Linear's rate limit, or its answer, said apart), or a throw.
 */
type Answer = { stage: LiveResult["stage"]; block?: LiveResult["claimBlock"]; installFailed?: string; detail?: string; released?: LiveResult["released"]; owed?: string[] } | { refused: 1 | 2; scope?: "ticket" | "run"; limited?: boolean; answered?: boolean } | { throws: string };
const result = (a: { stage: LiveResult["stage"]; block?: LiveResult["claimBlock"]; installFailed?: string; detail?: string; released?: LiveResult["released"]; owed?: string[] }): LiveResult => ({
  stage: a.stage, claimId: null, outcome: null, ran: a.stage === "ran", handedBack: false, commented: false, released: a.released ?? "n/a", owed: a.owed ?? [], notes: [], prUrl: null, detail: a.detail !== undefined ? a.detail : a.block || a.stage === "closed" || a.stage === "brain" ? `not claimed: held, the key lin_api_${"k".repeat(40)} in its words` : "done", ...(a.block ? { claimBlock: a.block } : {}), ...(a.installFailed ? { installFailed: a.installFailed, outcome: "env-failure" as const } : {}),
});
/** The tickets that reached `runTaken`, in order. */
const ranIds = (d: { ran: { id: string }[] }): string => d.ran.map((r) => r.id).join(", ");

export async function selfCheck(): Promise<number> {
  // Step 0 loads the run's machine, which loads only in a process started with the runner's flags: started without
  // them, as CI starts it, this check starts itself again with them, and gives that start's exit.
  const restarted = startedAgainWithFlags();
  if (restarted !== null) return restarted;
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

  const root = mkdtempSync(join(tmpdir(), "tick-check-"));
  let n = 0;
  /** A fresh runner directory (0700, its config and keys 0600) and state directory. */
  const dirs = (extra: Record<string, unknown> = {}): { runner: string; state: string } => {
    n++;
    const runner = join(root, `runner-${n}`);
    const state = join(root, `state-${n}`);
    mkdirSync(runner, { mode: 0o700 });
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(join(runner, "brain.key"), `${"ab".repeat(32)}\n`, { mode: 0o600 });
    writeFileSync(join(runner, "linear.key"), `lin_api_${"k".repeat(40)}\n`, { mode: 0o600 });
    writeFileSync(join(runner, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: MAINTAINER, mainCheckout: "/nonexistent", restUrl: REST, ...extra }), { mode: 0o600 });
    return { runner, state };
  };

  type Drive = {
    /** A stand-in for the run's machine, where a case gives one; else step 0 loads the real one. */
    loadMachine?: TickIo["loadMachine"];
    // The start: its arguments and Bun's flags, the runner and state directories (fresh ones when not given), the
    // clock, and whether caffeinate is there.
    argv?: string[];
    execArgv?: string[];
    runner?: string;
    state?: string;
    now?: Date;
    caffeinate?: boolean;
    // The brain: its tier, and its claims route missing (a 404).
    brain?: string;
    claimsMissing?: boolean;
    // The brain's approvals (SMD-5000 PR 2a): an operator's of every ticket on the boards, unless its route is missing
    // (a brain before PR 1b: 404 NO_ROUTE).
    approvalsMissing?: boolean;
    // Tickets on the boards the brain holds no approval for (SMD-5000 PR 2b: the mirror takes their label off), and the
    // labelled tickets' read failing.
    unapproved?: string[];
    labelledFails?: boolean;
    // SMD-5415: the brain's claimed_neighbours answers, by ticket (a ticket not given is unrouted; with `near` given,
    // /v1/brain says board-sync is current, so the read runs), and its claims answers, by ticket (none when not given).
    near?: Record<string, unknown[]>;
    claimsOf?: Record<string, unknown[]>;
    // The team holding the agent-rework label too (SMD-5325), with an In Progress ticket under it on any rework board read.
    reworkLabel?: boolean;
    // Linear's board: its labelled tickets, or each read's, the last repeated (the tick's before step 0, then the
    // selection's). Every board read failing (a 503), rate-limited (a 429), or answered though not as asked (a 401, a
    // GraphQL error, no initiative of the configured name).
    tickets?: ReturnType<typeof issue>[];
    boards?: ReturnType<typeof issue>[][];
    linearDown?: boolean;
    linearLimited?: boolean;
    linearAnswers?: "401" | "graphql" | "none" | "odd";
    // GitHub's check (this repo's own page): a 500 (every other GitHub read failing with it), a throw whose words
    // carry the brain key, or a status of its own (and headers). `seenInit` keeps what each request but the brain's
    // carried, by URL.
    githubFails?: boolean;
    githubThrows?: boolean;
    githubStatus?: { status: number; headers?: Record<string, string> };
    seenInit?: Map<string, RequestInit | undefined>;
    // The selection's own reads failing: the open-PR list on GitHub, the main checkout's git. ls-remote's listing, and
    // its failing from the nth call on (with a publish: the selection's call, then the ticket's), GitHub not answering
    // it or, with `lsRefused`, refusing it (no credentials).
    prsFail?: boolean;
    checkoutFails?: boolean;
    lsRemote?: string;
    lsFailsFrom?: number;
    lsRefused?: boolean;
    // A ticket's own read, as takeTicket makes it: throwing, rate-limited (a 429), refused (a 401), something done
    // when it is made (a person acting during the tick), a ticket whose brief doesn't read (a character that doesn't
    // show in its title), or one answered in a shape the runner's reading of it fails on (a number for its description).
    issueThrows?: boolean;
    issueOdd?: boolean;
    issueLimited?: boolean;
    issueRefused?: boolean;
    onIssueRead?: () => void;
    unbriefable?: string;
    // The team's Linear rules, read before the claim with a publish: rate-limited (a 429), refused (a 401), or moving
    // a ticket when its PR opens.
    rulesLimited?: boolean;
    rulesRefused?: boolean;
    moveRule?: boolean;
    // The bare repository: its fetch failing (ensureBareRepo refusing), or its sweep's `symbolic-ref -q` read failing
    // (`"symref"`, SMD-5327 PR 2b review pass 9), and its lock tried by each stub runTaken call, whether it was
    // refused kept here.
    bareFails?: boolean | "symref";
    bareLockSeen?: boolean[];
    // What the stub runTaken answers, by ticket (a run that ran when not given).
    answers?: Record<string, Answer>;
  };
  /**
   * What step 0 said of the run's machine over every tick `drive` makes: how often the fold's count, and each line
   * with the machine's own words. The last row reads it.
   */
  const foldSaid = { zeros: 0, counts: 0, machine: [] as string[] };
  /** One tick over stubs: what it said, what it asked, what it spawned, and which tickets reached runTaken. */
  const drive = async (o: Drive = {}) => {
    const d = o.runner && o.state ? { runner: o.runner, state: o.state } : dirs();
    const out: string[] = [];
    const err: string[] = [];
    const sent: string[] = [];
    const queries: string[] = [];
    const spawned: { cmd: string[]; home: string }[] = [];
    const awakeCalls: string[][] = [];
    let awakeKills = 0;
    const ran: { id: string; env: ExecEnv; taken: Taken }[] = [];
    const tickets = o.tickets ?? [issue("SMD-9"), issue("SMD-10", "2026-11-02T00:00:00.000Z")];
    let boardReads = 0;
    let lsCalls = 0;
    const stub: typeof runTaken = async (env, taken) => {
      ran.push({ id: taken.built.identifier, env, taken });
      const a = o.answers?.[taken.built.identifier] ?? { stage: "ran" };
      if (o.bareLockSeen) {
        const l = lockBareRepo(join(d.state, "repo.git"));
        o.bareLockSeen.push(!l.ok);
        if (l.ok) l.release();
      }
      if ("throws" in a) throw new Error(a.throws);
      if ("refused" in a) return { kind: "refused", code: a.refused, message: `refused ${taken.built.identifier}`, scope: a.scope ?? "run", ...(a.limited ? { limited: true } : {}), ...(a.answered ? { answered: true } : {}) };
      return { kind: "ran", result: result(a) };
    };
    const io: TickIo = {
      argv: o.argv ?? PINNED, env: {}, runnerDir: d.runner, stateDir: d.state, execArgv: o.execArgv ?? [...START_FLAGS], cwd: root, processes: NO_PROCS,
      now: () => o.now ?? NOON, pid: 4242,
      awakeSpawn: (cmd) => { awakeCalls.push(cmd); return { kill: () => { awakeKills++; } }; },
      caffeinateExists: () => o.caffeinate ?? true,
      runTaken: stub,
      ...(o.loadMachine ? { loadMachine: o.loadMachine } : {}),
      fetch: async (u, init) => {
        sent.push(u);
        if (u === `${REST}/v1/brain`) return json({ tier: o.brain ?? "stable", ...(o.near ? { database: { workers: { heartbeats: [{ worker: "board-sync", stale: false, ended: false, outcome: "ok" }] } } } : {}) });
        if (u === `${REST}/v1/whoami`) return json({ agentId: "runner-agent" });
        // One ticket's approvals, as the mirror reads them again before it takes a label off: none for an unapproved one.
        if (u.startsWith(`${REST}/v1/approvals?ticket=`)) return json({ ticket: decodeURIComponent(u.split("ticket=")[1]), copy: null, approvals: [], historyTruncated: false, closedMore: 0 });
        if (u === `${REST}/v1/approvals`) {
          if (o.approvalsMissing) return json({ code: "NO_ROUTE" }, 404);
          const ids = [...new Set([...tickets, ...(o.boards ?? []).flat()].map((t) => t.identifier))].filter((id) => !o.unapproved?.includes(id));
          return json({ ticket: null, approvals: ids.map((id, i) => ({ id: `ap-${i}`, seq: i + 1, ticket: id, titleSha256: sha256Text(`Fix ${id}`), descriptionSha256: sha256Text(""), linearUpdatedAt: T0, policy: null, reasons: null, decider: { name: "maintainer-operator", agentId: "op", kind: "operator", declared: false }, approvedAt: T0, closedAt: null, live: true, notLive: null })), truncated: false, nextBeforeSeq: null });
        }
        const nearOf = u.startsWith(`${REST}/v1/claims/neighbours?ticket=`) ? decodeURIComponent(u.slice(`${REST}/v1/claims/neighbours?ticket=`.length)) : null;
        if (nearOf !== null && o.near?.[nearOf]) return json({ ticket: nearOf, known: true, neighbours: o.near[nearOf], waitingRead: true });
        if (u.startsWith(`${REST}/v1/claims?`)) {
          if (o.claimsMissing) return json({ message: "no route" }, 404);
          const t = new URL(u).searchParams.get("ticket") ?? "";
          return json({ claims: o.claimsOf?.[t] ?? [], truncated: false });
        }
        o.seenInit?.set(u, init);
        if (u === "https://api.github.com/repos/MHarris-SgyMd/OB1") {
          if (o.githubThrows) throw new Error(`ECONNREFUSED ${"ab".repeat(32)}`);
          if (o.githubStatus) return new Response("{}", { status: o.githubStatus.status, headers: o.githubStatus.headers ?? {} });
          return o.githubFails ? json({ message: "down" }, 500) : json({ full_name: "MHarris-SgyMd/OB1" });
        }
        if (u.startsWith("https://api.github.com/")) return o.githubFails || o.prsFail ? json({ message: "down" }, 500) : json([]);
        if (u !== "https://api.linear.app/graphql") return json({ message: "unrouted" }, 404);
        const body = JSON.parse(String(init?.body)) as { query: string; variables?: { id?: string; label?: string } };
        const q = body.query;
        // A board read under agent-rework is the rework board (BOARD_QUERY with that label, SMD-5325 review pass 5).
        queries.push(body.variables?.label === "agent-rework" ? `rework board: ${q}` : q);
        if (q.includes("initiatives(") && o.linearLimited) return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
        if (q.includes("initiatives(")) {
          if (o.linearDown) return new Response(`Service Unavailable, key lin_api_${"k".repeat(40)}`, { status: 503, statusText: "Service Unavailable" });
          if (o.linearAnswers === "401") return new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });
          if (o.linearAnswers === "graphql") return json({ errors: [{ message: "Field 'initiatives' is not defined" }] });
          if (o.linearAnswers === "none") return json({ data: { initiatives: { nodes: [] } } });
          if (o.linearAnswers === "odd") return json({ data: { initiatives: null } });
          return json({ data: { initiatives: { nodes: [{ id: "i", name: "I" }] } } });
        }
        if (q === LABELLED_QUERY && o.labelledFails) return json({ errors: [{ message: "labelled read refused" }] });
        if (q.includes("issueLabels")) return json({ data: { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }, ...(o.reworkLabel ? [{ id: "L-rework", name: "agent-rework" }] : [])] } } });
        if (body.variables?.label === "agent-rework") return json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...issue("SMD-50"), state: { name: "In Progress", type: "started" }, labelIds: ["L-ready", "L-rework"] }] } } });
        if (q.includes("gitAutomationStates") && o.rulesLimited) return new Response("{}", { status: 429 });
        if (q.includes("gitAutomationStates") && o.rulesRefused) return new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });
        if (q.includes("gitAutomationStates")) return json({ data: { teams: { nodes: [{ key: "SMD", gitAutomationStates: { nodes: o.moveRule ? [{ event: "draft", state: { name: "In Review", type: "started" }, targetBranch: null }] : [], pageInfo: { hasNextPage: false } } }] } } });
        if (q.includes("issue(id:")) {
          if (o.issueThrows) throw new Error(`ECONNRESET lin_api_${"k".repeat(40)}`);
          if (o.issueLimited) return new Response("{}", { status: 429 });
          if (o.issueRefused) return new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });
          o.onIssueRead?.();
          const id = body.variables?.id ?? "";
          return json({ data: { issue: { identifier: id, title: id === o.unbriefable ? "Fix​it" : `Fix ${id}`, description: o.issueOdd ? 5 : "## Verify\n- it works" } } });
        }
        const nodes = o.boards ? o.boards[Math.min(boardReads, o.boards.length - 1)] : tickets;
        boardReads++;
        return json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
      },
      git: o.bareFails === "symref" ? (args) => (args.includes("symbolic-ref") && args.includes("-q") ? { code: 128, stdout: "", stderr: "symref boom" } : bareGit(args)) : o.bareFails ? (args) => (args.includes("fetch") ? { code: 1, stdout: "", stderr: "fetch boom" } : bareGit(args)) : bareGit,
      spawnImpl: (cmd, opts) => {
        spawned.push({ cmd, home: opts.env.HOME });
        const checkout = cmd.includes("for-each-ref") && o.checkoutFails;
        const lsNo = cmd.includes("ls-remote") ? lsCalls++ : -1;
        const lsFails = lsNo >= 0 && o.lsFailsFrom !== undefined && lsNo >= o.lsFailsFrom;
        const failing = checkout || lsFails;
        return { stdout: stream(cmd.includes("ls-remote") && !lsFails ? (o.lsRemote ?? "") : ""), stderr: stream(checkout ? `fatal: not a git repository ${"ab".repeat(32)}` : lsFails ? (o.lsRefused ? "fatal: Authentication failed for 'https://github.com/MHarris-SgyMd/OB1.git/'" : "fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': Could not resolve host: github.com") : ""), exited: Promise.resolve(failing ? 128 : 0), kill() {} };
      },
      out: (m) => out.push(m), err: (m) => err.push(m),
    };
    const code = await tick(io);
    // Each count line of step 0's, and every line of a tick's output that names the run's machine, over every tick
    // of this check, for its last row.
    foldSaid.zeros += out.filter((m) => m.startsWith("step 0: ")).length;
    for (const l of out.join("\n").split("\n")) {
      if (l.startsWith(`step 0: ${FOLD_READ} `)) foldSaid.counts++;
      else if (l.includes("the run's machine")) foldSaid.machine.push(l);
    }
    return { code, out: out.join("\n"), err: err.join("\n"), sent, queries, spawned, ran, awakeCalls, awakeKills, ...d };
  };

  try {
    await section("candidatesOf: the ticket taken, then each skipped for that alone", () => {
      const v = (identifier: string, take: boolean, reasons: string[]) => ({ identifier, title: "", take, reasons });
      ok(JSON.stringify(candidatesOf({ taken: "SMD-1", verdicts: [v("SMD-1", true, []), v("SMD-2", false, ["a run takes one ticket, and SMD-1 comes first"]), v("SMD-3", false, ["blocked by SMD-4", "a run takes one ticket, and SMD-1 comes first"]), v("SMD-5", false, ["not labelled"]), v("SMD-6", false, ["a run takes one ticket, and SMD-1 comes first"])] })) === JSON.stringify(["SMD-1", "SMD-2", "SMD-6"]), "the taken one, then those whose one reason is that it comes first, in order; one with another reason too, or another alone, is no candidate");
      ok(candidatesOf({ taken: null, verdicts: [v("SMD-2", false, ["a run takes one ticket, and SMD-1 comes first"])] }).length === 0, "nothing taken: no candidate");
      // SMD-5325: a rework verdict sits apart, in `rework`, which candidatesOf never reads (no tick takes one until SMD-5328).
      const withRework = { taken: null, verdicts: [v("SMD-2", false, ["blocked by SMD-4"])], rework: { tickets: 1, note: null, taken: "SMD-7", verdicts: [{ identifier: "SMD-7", title: "", take: true, reasons: [], notes: [], pr: 70, feedback: { comments: 1, reviews: 0, lines: 0 } }] } };
      ok(candidatesOf(withRework).length === 0 && JSON.stringify(candidatesOf({ ...withRework, taken: "SMD-1", verdicts: [v("SMD-1", true, [])] })) === JSON.stringify(["SMD-1"]), "a rework take is no candidate, and adds none: candidatesOf reads the agent-ready verdicts alone (SMD-5325)");
      const sel = selectionDeps({ gql: async () => ({ data: null, errors: [] }), run: async () => ({ code: 0, stdout: "", stderr: "" }), fetch: async () => new Response("{}"), brainKey: "bk", githubToken: null, state: "/s", runnerDir: "/r" });
      ok(sel.own?.state === "/s" && sel.own?.runnerDir === "/r" && sel.keys.brain === "bk" && sel.keys.github === null && sel.rework === undefined, "selectionDeps gives the selection the runner's records (SMD-5415) and no rework reads");
    });

    await section("the neighbour rule's reach in a tick (SMD-5415): the runner's own claim next door holds nothing, given its records", async () => {
      // SMD-9's one neighbour, a link away, holds a live claim by the runner's holder. With no published run of the
      // runner's on it, the claim holds SMD-9; with one whose token is kept and whose claim it is, the tick takes SMD-9
      // and its log notes the claim passed over. Only a tick that hands the selection its records (review pass 4) does.
      const near = { "SMD-9": [{ key: "SMD-90", relation: "relates_to", via: null, claims: [{ holder: "agent-runner", piece: null, label: "x", state: "live", expiresAt: "2026-12-14T00:00:00.000Z", waiting: null }] }] };
      const claimsOf = { "SMD-90": [{ id: "c-SMD-90", issue: "SMD-90", piece: null, holder: "agent-runner", label: "x", state: "live", expiresAt: "2026-12-14T00:00:00.000Z" }] };
      const held = await drive({ tickets: [issue("SMD-9")], near, claimsOf });
      // The control: the same neighbour, its claim lapsed, leaves SMD-9 to take, so the claim's being live is what held it
      // (the tidy's reader: the row checked only that nothing ran). Lapsed, not none: the narrowing drops a neighbour left
      // with no claim, so the rule would never see it.
      const clear = await drive({ tickets: [issue("SMD-9")], near: { "SMD-9": [{ ...near["SMD-9"][0], claims: [{ ...near["SMD-9"][0].claims[0], state: "lapsed" }] }] }, claimsOf });
      ok(held.code === 0 && held.ran.length === 0 && held.out.includes("no run: no ticket to take") && clear.ran.map((r) => r.id).join() === "SMD-9", `no published run of the runner's: the live claim a link away holds SMD-9, which the same claim lapsed doesn't (${held.out.split("\n").filter((l) => l.includes("no run")).join(" | ")})`);
      const d = dirs();
      startRecord(d.state, { run: "R90", ticket: "SMD-90", base: "b".repeat(40), branch: "agent/smd-90-x" });
      updateRecord(runDir(d.state, "R90"), (r) => Object.assign(r, { head: "a".repeat(40), claimId: "c-SMD-90", pr: 390, step: "publish", gate: { pass: true, failed: [], ciCheckFiles: [] }, startedAt: "2026-12-05T12:00:00.000Z" }));
      writeToken(claimsDir(d.runner), { id: "c-SMD-90", token: "wc_x", ticket: "SMD-90", piece: null, lease_seconds: 604800 });
      const own = await drive({ ...d, tickets: [issue("SMD-9")], near, claimsOf });
      ok(own.code === 0 && own.ran.map((r) => r.id).join() === "SMD-9" && own.out.includes("note on SMD-9, a live claim next door holds nothing (SMD-5415): SMD-90 (related to it): the runner's own claim, on a PR it published"), `its own published run's claim, its token kept: the tick takes SMD-9 and logs the claim passed over (${own.out.split("\n").filter((l) => l.includes("no run") || l.includes("note on")).join(" | ")})`);
    });

    await section("a start refused before anything is held", async () => {
      const noPin = await drive({ argv: [] });
      ok(noPin.code === 2 && noPin.err.includes("needs --claude") && noPin.sent.length === 0, "no pinned Claude Code: refused, nothing asked");
      const badSha = await drive({ argv: ["--claude", "/bin/sh", "--sha256", "ABC", "--version", "1"] });
      ok(badSha.code === 2 && badSha.err.includes("64 hex"), "a malformed hash: refused");
      const unknown = await drive({ argv: [...PINNED, "--ticket", "SMD-9"] });
      ok(unknown.code === 2 && unknown.err.includes("unknown option --ticket"), "a ticket of its own choosing is no tick option: refused");
      const older = await drive({ argv: [...PINNED, "--publish"], execArgv: ["--no-env-file", "--config=/dev/null"] });
      ok(older.code === 2 && older.err.endsWith(`${startFlagsProblem(["--no-env-file", "--config=/dev/null"])}. If the launchd job started it, this reads the job and says how to write it again: bun ${START_FLAGS.join(" ")} ${join(import.meta.dir, "setup.ts")} verify`) && older.sent.length === 0 && older.awakeCalls.length === 0, "started as a launchd job written before --no-install joined the flags starts it: refused in the words every command gives (guard.ts startFlagsProblem), nothing asked and the machine not kept awake, with the command of this install that reads the job, as that command is started (SMD-5376)");
      for (const flag of START_FLAGS) {
        const without = await drive({ execArgv: START_FLAGS.filter((f) => f !== flag) });
        ok(without.code === 2 && without.err.includes(`(this start had no ${flag})`) && without.sent.length === 0, `started with every flag but ${flag}: refused, naming it, nothing asked`);
      }
      const noClaude = await drive({ argv: ["--claude", join(root, "no-such-claude"), "--sha256", "a".repeat(64), "--version", "1"] });
      ok(noClaude.code === 2 && noClaude.err.includes("doesn't resolve to a file") && noClaude.sent.length === 0 && noClaude.awakeCalls.length === 0, "a --claude that doesn't resolve: refused before any lock or request");
      const help = await drive({ argv: ["--help"] });
      ok(help.code === 0 && help.out.includes("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/tick.ts --claude"), "--help says how to start it, with the three flags");
      const { runner, state } = dirs({ restUrl: "" });
      const noRest = await drive({ runner, state });
      ok(noRest.code === 2 && noRest.err.includes("restUrl") && noRest.sent.length === 0, "a config with no restUrl: refused before any request (loadRunner)");
    });

    await section("step 0: the tick lock, caffeinate, the bare repository's lock, the brain", async () => {
      const { runner, state } = dirs();
      const held = lockTick(state, NOON, 1);
      const lockHeld = await drive({ runner, state });
      if (held.ok) held.release();
      ok(lockHeld.code === 0 && lockHeld.out.includes("is held") && lockHeld.sent.length === 0 && lockHeld.awakeCalls.length === 0, "another tick holds the lock: this one ends quietly, before caffeinate or any request");
      const bare = lockBareRepo(join(state, "repo.git"));
      const bareHeld = await drive({ runner, state });
      if (bare.ok) bare.release();
      ok(bareHeld.code === 0 && bareHeld.out.includes("this tick ends") && bareHeld.sent.length === 0, "a run started by hand holds the bare repository: the tick ends quietly, before any request");
      const { runner: rb, state: sb } = dirs();
      mkdirSync(join(sb, "tick.lock"));
      const broken = await drive({ runner: rb, state: sb });
      ok(broken.code === 1 && broken.err.includes("tick.lock") && broken.sent.length === 0, "a tick lock that can't be taken at all (a directory at its path): exit 1, a person's, not a quiet end (review pass 1)");
      const { runner: rb2, state: sb2 } = dirs();
      mkdirSync(join(sb2, "repo.git.lock"));
      const brokenBare = await drive({ runner: rb2, state: sb2 });
      ok(brokenBare.code === 1 && brokenBare.err.includes("repo.git.lock") && brokenBare.sent.length === 0, "and so is a bare repository's lock that can't be taken at all");
      const noBare = await drive({ bareFails: true });
      ok(noBare.code === 1 && noBare.out.includes("step 0: no open run records") && noBare.err.includes("step 0 ran, but no run starts") && noBare.err.includes("fetch boom") && noBare.ran.length === 0, "a bare repository that can't be readied: step 0 still renews and releases, then exit 1, said (review pass 1)");
      const symBare = await drive({ bareFails: "symref" });
      ok(symBare.code === 1 && symBare.err.includes("reading whether the bare repo's refs/heads/main is a symbolic ref failed: symref boom") && symBare.ran.length === 0, "a sweep whose symbolic-ref read fails: exit 1, said, and no run (SMD-5327 PR 2b review pass 9)");
      const canary = await drive({ brain: "canary" });
      ok(canary.code === 0 && canary.out.includes("the brain isn't ready") && !canary.out.includes("step 0:") && !canary.sent.some((u) => u.startsWith("https://api.github.com/")) && canary.ran.length === 0, "a brain not stable's: the tick ends quietly, no step 0, no selection, no run");
      const fine = await drive();
      ok(JSON.stringify(fine.awakeCalls) === JSON.stringify([["/usr/bin/caffeinate", "-i", "-w", "4242"]]) && fine.awakeKills === 1, "caffeinate held for the tick's pid, and let go when it ends");
      ok(fine.out.includes("step 0: no open run records"), "step 0 runs and says what it found");
      // The run's machine beside step 0 (SMD-5374 PR 2): loaded once a tick, the fold's count said at every tick that
      // loaded it, the machine's own words only where the two differ.
      ok(!fine.out.includes("the run's machine") && fine.out.includes(`step 0: no open run records\nstep 0: ${FOLD_READ} 0 record(s)\n`), "the run's machine loads, and the tick's log says the fold ran, on no record here, in a line with none of the machine's words");
      const unloaded = await drive({ loadMachine: async () => ({ ok: false, problem: "its packages don't hold (a stand-in)" }) });
      ok(unloaded.code === fine.code && unloaded.ran.length === fine.ran.length && unloaded.out.includes("step 0: no open run records\nstep 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: its packages don't hold (a stand-in)"), "a machine that can't be loaded: said after step 0's own line, and the tick goes on as it would have");
      const thrown = await drive({ loadMachine: async () => { throw new Error(`the load broke${"!".repeat(400)}\nits second line`); } });
      ok(thrown.code === fine.code && thrown.ran.length === fine.ran.length && thrown.out.includes(`step 0: no open run records\nstep 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: loading it threw: the load broke${"!".repeat(286)}\n`), "a load that throws: said in one line, its words cut at 300, and the tick goes on as it would have");
      const twoLines = await drive({ loadMachine: async () => { throw new Error("the load broke\nits second line"); } });
      ok(twoLines.out.includes("step 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: loading it threw: the load broke\n"), "and of words on two lines, the first alone is said");
      const wordless = await drive({ loadMachine: async () => { throw Object.create(null); } });
      ok(wordless.code === fine.code && wordless.ran.length === fine.ran.length && wordless.out.includes("step 0: no open run records\nstep 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: loading it threw: a thrown value with no words of its own\n"), "a load that throws a value with no words of its own: said, and the tick goes on, where making words of it would have thrown out of step 0 (review pass 2)");
      let loads = 0;
      const counted: TickIo["loadMachine"] = async () => { loads++; return { ok: false, problem: "counted (a stand-in)" }; };
      await drive({ loadMachine: counted });
      const inATick = loads;
      await drive({ loadMachine: counted, brain: "canary" });
      ok(inATick === 1 && loads === 1, `the machine is asked for once a tick, and not at all by a tick whose brain isn't ready (${inATick}, then ${loads - inATick})`);
      const sd = dirs();
      startRecord(sd.state, { run: "S70", ticket: "SMD-70", base: "b".repeat(40), branch: "agent/smd-70-x" });
      // A step no run writes: step 0 settles the record as one that never claimed, and the machine doesn't take it.
      updateRecord(runDir(sd.state, "S70"), (r) => Object.assign(r, { step: "lock", startedAt: "2026-12-05T12:00:00.000Z" }));
      const strange = await drive({ ...sd });
      const own = strange.out.indexOf("step 0: S70 (SMD-70, unclaimed): ");
      ok(own >= 0 && strange.out.indexOf(`\nstep 0: ${FOLD_READ} 1 record(s), 1 of them otherwise than step 0 does\nstep 0: S70 (SMD-70): the run's machine doesn't take its record, which step 0 reads unclaimed: `) > own && strange.code === fine.code && strange.ran.length === fine.ran.length, "a record the run's machine doesn't take: after step 0's own line for it, the count and then the machine's line, and the tick goes on as it would have");
      const again = lockTick(state, NOON, 1);
      ok(again.ok, "the tick lock is free once the tick ends");
      if (again.ok) again.release();
    });

    await section("step 1: the gates, after step 0, refusing quietly", async () => {
      const { runner, state } = dirs();
      writeFileSync(join(runner, KILL_SWITCH), "paused", { mode: 0o600 });
      const off = await drive({ runner, state });
      ok(off.code === 0 && off.out.includes("no run: kill switch: the kill switch is on: paused") && off.out.includes("step 0:") && off.ran.length === 0, "the kill switch: step 0 still runs, then no run, said");
      ok(!off.sent.some((u) => u.startsWith("https://api.github.com/")), "and the selection isn't read");
      const night = await drive({ now: NIGHT });
      ok(night.code === 0 && night.out.includes("no run: hours:") && night.ran.length === 0, "outside the hours: no run, said");
      ok(!night.out.includes("hours: runs start on"), "hours the config doesn't set: the tick says none in force");
      // The tick reads config.json's hours (SMD-4962), before it starts and again before the claim: Monday 2026-12-07,
      // 21:00 Central, out by the default and in with a last start of 22:00.
      const EVENING = new Date("2026-12-08T03:00:00.000Z");
      const shut = await drive({ now: EVENING });
      const { runner: rw, state: sw } = dirs({ hours: { to: "22:00" } });
      const open = await drive({ runner: rw, state: sw, now: EVENING });
      const noon = await drive({});
      ok(shut.out.includes("no run: hours: it is outside 09:00 to 16:00 Central") && shut.ran.length === 0 && open.code === noon.code && open.ran.length === noon.ran.length && noon.ran.length > 0 && open.out.includes("hours: runs start on weekdays, 09:00 to 22:00 Central (set in config.json)"), "21:00 on a weekday: no run by the default, and a run with hours to 22:00 in config.json, which the tick says");
      const { runner: rb, state: sb } = dirs({ hours: { to: "25:00" } });
      const refused = await drive({ runner: rb, state: sb });
      ok(refused.code === 2 && refused.err.includes("hours.to") && refused.ran.length === 0, "hours the runner refuses stop the tick at its start, naming the setting");
      const threeRuns = (state: string): void => {
        for (const run of ["r1", "r2", "r3"]) {
          mkdirSync(join(state, "runs", run), { recursive: true, mode: 0o700 });
          writeFileSync(join(state, "runs", run, "record.json"), JSON.stringify({ run, ticket: "SMD-1", base: "b", branch: "x", head: null, claimId: null, pr: null, pgid: null, step: "gate", outcome: "work-failure", owed: [], startedAt: "2026-12-07T15:00:00.000Z", endedAt: "t", sessions: [], gate: null, bound: null, notes: [] }), { mode: 0o600 });
        }
      };
      const { runner: rc, state: sc } = dirs();
      threeRuns(sc);
      const capped = await drive({ runner: rc, state: sc });
      ok(capped.code === 0 && capped.out.includes("no run: day:") && capped.out.includes("3 run(s) started on 2026-12-07") && capped.ran.length === 0, "three runs already started today: no run, said");
      // The tick reads config.json's limits (SMD-4963): the same three runs under four a day leave room for a fourth.
      const { runner: r4, state: s4 } = dirs({ limits: { runsPerDay: 4 } });
      threeRuns(s4);
      const roomy = await drive({ runner: r4, state: s4 });
      ok(!roomy.out.includes("no run: day:") && roomy.out.includes("candidates:"), "four runs a day in config.json: the day gate opens on three, and the tick goes on to its candidates (SMD-4963)");
      ok(!roomy.out.includes("high limit:") && !capped.out.includes("high limit:"), "limits under ten times their defaults: the tick says no high limit");
      // A limit ten times its default or more: the tick, which spends unattended, says it in launchd's log (review pass 2).
      const { runner: rh, state: sh } = dirs({ limits: { usdPerDay: 400 } });
      const loud = await drive({ runner: rh, state: sh });
      ok(loud.out.includes("high limit: limits.usdPerDay is $400, ten times its default ($40) or more") && loud.out.includes("candidates:"), "$400 a day, one zero too many: the tick logs it, and goes on under it");
      const { runner: r2, state: s2 } = dirs({ limits: { runsPerDay: 2 } });
      threeRuns(s2);
      const tight = await drive({ runner: r2, state: s2 });
      ok(tight.code === 0 && tight.out.includes("no run: day:") && tight.out.includes("the day's cap is 2") && tight.ran.length === 0, "two a day in config.json: no run, said with its own cap (SMD-4963)");
      const sleepy = await drive({ caffeinate: false });
      ok(sleepy.code === 0 && sleepy.out.includes("no run: there is no /usr/bin/caffeinate") && sleepy.out.includes("step 0:") && sleepy.ran.length === 0, "no caffeinate: step 0 runs, but no run starts");
    });

    await section("a run whose install of the base's packages failed counts as an outage: three in a row turn the kill switch on (SMD-4973)", async () => {
      const { runner, state } = dirs();
      const failing = { "SMD-9": { stage: "ran" as const, installFailed: "the install of the base's packages stopped at db" } };
      const first = await drive({ runner, state, answers: failing });
      ok(first.code === 0 && first.ran.length === 1 && first.out.includes("an outage, 1 in a row: SMD-9: the install of the base's packages stopped at db"), "the first: the run ran, and its failed install is counted, said with where it stopped");
      ok(readOutages(state).outages.count === 1, "the count kept in outages.json");
      const second = await drive({ runner, state, answers: failing });
      ok(second.out.includes("an outage, 2 in a row") && !existsSync(join(runner, KILL_SWITCH)), "the second: counted, the switch still off");
      const third = await drive({ runner, state, answers: failing });
      ok(third.out.includes("an outage, 3 in a row") && third.out.includes("The kill switch is now on") && existsSync(join(runner, KILL_SWITCH)) && readFileSync(join(runner, KILL_SWITCH), "utf8").includes("SMD-9: the install of the base's packages stopped at db"), "the third in a row turns the kill switch on, its reason naming the ticket and where the install stopped");
      const after = await drive({ runner, state, answers: failing });
      ok(after.ran.length === 0 && after.out.includes("no run: kill switch:"), "and no ticket is taken again until a person clears it");
      const fresh = dirs();
      await drive({ runner: fresh.runner, state: fresh.state, answers: failing });
      await drive({ runner: fresh.runner, state: fresh.state, answers: failing });
      const fine = await drive({ runner: fresh.runner, state: fresh.state });
      ok(fine.ran.length === 1 && !existsSync(join(fresh.state, OUTAGES_FILE)) && !existsSync(join(fresh.runner, KILL_SWITCH)), "a run whose install didn't fail breaks the row: the count is cleared");
    });

    await section("outages: GitHub or Linear not answering, the gates open, counted; three turning the kill switch on", async () => {
      const { runner, state } = dirs();
      const first = await drive({ runner, state, githubFails: true });
      ok(first.code === 0 && first.out.includes("an outage, 1 in a row: GitHub answered 500") && first.ran.length === 0, "GitHub not answering, after the gates: an outage, counted");
      ok(readOutages(state).outages.count === 1, "the count kept in outages.json");
      const linear = await drive({ runner, state, linearDown: true });
      ok(linear.code === 0 && linear.out.includes("an outage, 2 in a row: the board read failed (Linear didn't answer)") && linear.out.includes("step 0 can't run") && !linear.out.includes("step 0:"), "Linear not answering the board read, the gates open: an outage, counted, though step 0 can't run (review pass 2: a lasting Linear failure counts)");
      ok(!linear.out.includes("lin_api_") && !JSON.stringify(readOutages(state).outages).includes("lin_api_"), "a key in Linear's words is masked, in the tick's lines and in outages.json (review pass 1)");
      const third = await drive({ runner, state, githubFails: true });
      ok(third.out.includes("an outage, 3 in a row") && third.out.includes("The kill switch is now on") && existsSync(join(runner, KILL_SWITCH)), "the third in a row turns the kill switch on, said");
      rmSync(join(runner, KILL_SWITCH));
      // The switch off again, an outage starts the count afresh (the trip cleared it), for the next tick to clear.
      await drive({ runner, state, githubFails: true });
      const answered = await drive({ runner, state });
      ok(answered.code === 0 && !existsSync(join(state, OUTAGES_FILE)) && answered.ran.length === 1, "a tick whose GitHub and Linear answer clears the count, and runs");
      ok(OUTAGE_TICKS === 3, "three, as gates.ts counts them");
      // What GitHub down is: a 5xx, a 408, or no answer at all (review pass 4).
      const downDirs = dirs();
      const down = await drive({ ...downDirs, githubStatus: { status: 502 } });
      ok(down.code === 0 && readOutages(downDirs.state).outages.count === 1, "GitHub answering 502: down, an outage, counted");
      const timedOut = await drive({ ...downDirs, githubStatus: { status: 408 } });
      ok(timedOut.code === 0 && readOutages(downDirs.state).outages.count === 2, "GitHub answering 408: down, counted (review pass 4)");
      const thrownDirs = dirs();
      const thrown = await drive({ ...thrownDirs, githubThrows: true });
      ok(thrown.out.includes("an outage, 1 in a row: GitHub didn't answer") && !thrown.out.includes("ab".repeat(32)) && !JSON.stringify(readOutages(thrownDirs.state).outages).includes("ab".repeat(32)), "GitHub's check throwing: an outage, a key in its words masked in the lines and the count");
      // Every tick past the tick lock that doesn't end in an outage breaks the row (review pass 3).
      for (const [what, breaker] of [["a brain not ready", { brain: "canary" }], ["a bare repository that can't be readied", { bareFails: true }], ["a rate limit", { githubStatus: SPENT }], ["a gate refused with Linear down", { linearDown: true, now: NIGHT }]] as const) {
        const { runner: rr, state: sr } = dirs();
        await drive({ runner: rr, state: sr, githubFails: true });
        await drive({ runner: rr, state: sr, githubFails: true });
        await drive({ runner: rr, state: sr, ...breaker });
        const after = await drive({ runner: rr, state: sr, githubFails: true });
        ok(after.out.includes("an outage, 1 in a row") && !existsSync(join(rr, KILL_SWITCH)), `${what} between outages breaks the row: the next counts one, never three`);
      }
      const { runner: rd, state: sd } = dirs();
      mkdirSync(join(sd, OUTAGES_FILE));
      const dirCount = await drive({ runner: rd, state: sd });
      ok(dirCount.out.includes("couldn't be cleared"), "a count that can't be cleared is said");
      const dirOutage = await drive({ runner: rd, state: sd, githubFails: true });
      ok(dirOutage.out.includes("no plain file") && dirOutage.out.includes("The kill switch is now on"), "and an outage with a count that can't be kept says why, and turns the switch on (gates.ts)");
    });

    await section("not outages: a closed gate, the selection's own reads, GitHub or Linear answering though not as asked (review passes 1 to 4)", async () => {
      const { runner, state } = dirs();
      const early = await drive({ runner, state, linearDown: true, now: NIGHT });
      ok(early.code === 0 && early.out.includes("step 0 can't run, so this tick ends") && !existsSync(join(state, OUTAGES_FILE)), "Linear failing the board read with the gates closed (the hours): the tick ends quietly, nothing counted");
      ok(!early.out.includes("lin_api_"), "its words masked");
      await drive({ runner, state, githubFails: true });
      await drive({ runner, state, githubFails: true });
      const night = await drive({ runner, state, githubFails: true, now: NIGHT });
      ok(night.out.includes("no run: hours:") && !existsSync(join(state, OUTAGES_FILE)), "a tick a gate refuses breaks the row: two outages before it, and the count is cleared, so a weekend between never makes three (review pass 2)");
      // The selection's own reads, made once GitHub and Linear have answered.
      await drive({ runner, state, githubFails: true });
      await drive({ runner, state, githubFails: true });
      const checkout = await drive({ runner, state, checkoutFails: true });
      ok(checkout.code === 1 && checkout.err.includes("the selection failed, GitHub and Linear having answered") && checkout.err.includes("not a git repository") && !existsSync(join(state, OUTAGES_FILE)), "the main checkout's git failing the selection: exit 1, said, not an outage (and GitHub and Linear having answered, the count cleared)");
      ok(!checkout.err.includes("ab".repeat(32)) && checkout.err.includes("<a key>"), "a key in its words masked");
      const prs = await drive({ runner, state, prsFail: true });
      ok(prs.code === 1 && prs.err.includes("the selection failed") && !existsSync(join(state, OUTAGES_FILE)), "a selection read failing after GitHub's own check answered: exit 1, said, not counted");
      const blind = await drive({ runner, state, claimsMissing: true });
      ok(blind.code === 0 && blind.out.includes("no run: claims can't be read") && !existsSync(join(state, OUTAGES_FILE)), "the brain's claims unreadable: no run, said, not counted");
      const unapproved = await drive({ runner, state, approvalsMissing: true });
      ok(unapproved.code === 0 && unapproved.out.includes("no run: approvals can't be read") && unapproved.out.includes("no ticket_approvals route") && unapproved.ran.length === 0 && !unapproved.queries.some((q) => q.includes("number: { in: $numbers }")) && !existsSync(join(state, OUTAGES_FILE)), "a brain with no approvals route (before SMD-5000 PR 1b): no ticket read, no run, said, not counted");
      // GitHub's rate limit, or its refusal: a person's, exit 1.
      const { runner: rl, state: sl } = dirs();
      const limited = await drive({ runner: rl, state: sl, githubStatus: SPENT });
      ok(limited.code === 1 && limited.err.includes("its rate limit is spent") && !existsSync(join(sl, OUTAGES_FILE)), "GitHub's rate limit spent: exit 1, said, never an outage (review pass 2)");
      for (const [what, status, headers] of [["401 (a refused token)", 401, {}], ["404 (no such repository)", 404, {}], ["403 with retry-after (a secondary limit)", 403, { "retry-after": "60" }], ["429", 429, {}]] as const) {
        const refusedGh = await drive({ runner: rl, state: sl, githubStatus: { status, headers } });
        const saysLimit = status === 429 || "retry-after" in headers;
        ok(refusedGh.code === 1 && !existsSync(join(sl, OUTAGES_FILE)) && refusedGh.err.includes("its rate limit is spent") === saysLimit && refusedGh.err.includes("GitHub refused") === !saysLimit, `GitHub answering ${what}: exit 1, said as ${saysLimit ? "its rate limit" : "a refusal"}, never an outage (review pass 3)`);
      }
      const moved = await drive({ runner: rl, state: sl, githubStatus: { status: 301, headers: { location: "https://api.github.com/x" } } });
      ok(moved.code === 1 && moved.err.includes("GitHub refused") && !existsSync(join(sl, OUTAGES_FILE)), "GitHub answering 301 (no redirect followed): refused, exit 1, never an outage");
      // Linear's rate limit, or its refusal: at the board read, at a ticket's own read, at a ticket read again.
      const linearLimited = await drive({ runner: rl, state: sl, linearLimited: true });
      ok(linearLimited.code === 1 && linearLimited.err.includes("the board read failed (Linear's rate limit is spent)") && !existsSync(join(sl, OUTAGES_FILE)), "Linear's rate limit at the board read: exit 1, never an outage");
      for (const [what, answer] of [["a 401 (a revoked key)", "401"], ["a GraphQL error", "graphql"], ["no initiative of the configured name", "none"]] as const) {
        const refusedLinear = await drive({ runner: rl, state: sl, linearAnswers: answer });
        ok(refusedLinear.code === 1 && refusedLinear.err.includes("the board read failed (Linear refused it)") && !existsSync(join(sl, OUTAGES_FILE)), `Linear answering the board read with ${what}: refused, exit 1, never an outage, as GitHub's refusals (review pass 4)`);
      }
      // A failure thrown once Linear has answered, by the runner's own reading of the answer, is no outage either: only
      // what Linear's request threw is Linear not answering (review pass 5).
      const oddBoard = await drive({ runner: rl, state: sl, linearAnswers: "odd" });
      ok(oddBoard.code === 1 && oddBoard.err.includes("the board read failed (not Linear's failure)") && !existsSync(join(sl, OUTAGES_FILE)), "a board answered in a shape the runner's reading fails on: exit 1, never an outage (review pass 5)");
      const oddIssue = await drive({ runner: rl, state: sl, issueOdd: true });
      ok(oddIssue.code === 1 && oddIssue.ran.length === 0 && oddIssue.err.includes("(not Linear's failure)") && !existsSync(join(sl, OUTAGES_FILE)), "a ticket answered in a shape the runner's reading fails on: exit 1, never an outage (review pass 5)");
      const issueRefused = await drive({ runner: rl, state: sl, issueRefused: true });
      ok(issueRefused.code === 1 && issueRefused.ran.length === 0 && issueRefused.err.includes("Linear refused it") && !existsSync(join(sl, OUTAGES_FILE)), "Linear refusing a ticket's own read: exit 1, never an outage (review pass 4)");
      const unreadAnswered = await drive({ runner: rl, state: sl, answers: { "SMD-9": { refused: 1, scope: "ticket", answered: true } } });
      ok(unreadAnswered.code === 1 && !existsSync(join(sl, OUTAGES_FILE)), "Linear refusing to read a ticket again (step 0 reported an earlier run): exit 1, never an outage");
      const issueLimited = await drive({ runner: rl, state: sl, issueLimited: true });
      ok(issueLimited.code === 1 && issueLimited.ran.length === 0 && !existsSync(join(sl, OUTAGES_FILE)), "Linear's rate limit on a ticket's own read: exit 1, never an outage");
      const noAwake = dirs();
      const sleepyDown = await drive({ ...noAwake, caffeinate: false, linearDown: true });
      ok(sleepyDown.code === 0 && !existsSync(join(noAwake.state, OUTAGES_FILE)), "no caffeinate (a gate) with Linear down: nothing counted, the tick's reads not counting");
    });

    await section("the read token: every GitHub read made with it, and one that can't be read said (review passes 2, 3)", async () => {
      const { runner, state } = dirs();
      writeFileSync(join(runner, "github.token"), "not a token\n", { mode: 0o600 });
      const badToken = await drive({ runner, state });
      ok(badToken.code === 0 && badToken.ran.length === 1 && badToken.out.includes("the read token can't be read, so GitHub is read without it"), "a read token that can't be read: said, and a tick not asked to publish goes on without it (review pass 3)");
      writeFileSync(join(runner, "github.token"), `ghp_${"t".repeat(36)}\n`, { mode: 0o600 });
      const seenInit = new Map<string, RequestInit | undefined>();
      await drive({ runner, state, seenInit });
      const auth = (seenInit.get("https://api.github.com/repos/MHarris-SgyMd/OB1")?.headers as Record<string, string> | undefined)?.Authorization;
      ok(auth === `Bearer ghp_${"t".repeat(36)}`, "a tick not asked to publish reads GitHub with the read token all the same, raising its limit (review pass 2)");
    });

    await section("step 2: the selection, and nothing to take", async () => {
      const none = await drive({ tickets: [] });
      ok(none.code === 0 && none.out.includes("no run: no ticket to take") && none.ran.length === 0, "no labelled ticket: no run, said");
      const blind = await drive({ claimsMissing: true });
      ok(blind.code === 0 && blind.out.includes("no run: claims can't be read") && blind.ran.length === 0, "claims that can't be read: no run, said (the selection takes nothing)");
      const two = await drive();
      ok(two.out.includes("candidates: SMD-9, SMD-10"), "the candidates said, in the selection's order");
      // SMD-5325: no tick takes a rework ticket until SMD-5328, so a tick reads nothing of rework.
      const rework = await drive({ reworkLabel: true });
      ok(rework.out.includes("candidates: SMD-9, SMD-10") && JSON.stringify(rework.ran.map((r) => r.id)) === JSON.stringify(two.ran.map((r) => r.id)) && rework.code === two.code && !rework.out.includes("SMD-50") && !rework.queries.some((q) => q.startsWith("rework board: ")) && !rework.sent.includes("https://api.github.com/graphql") && !rework.sent.some((u) => u.includes("SMD-50")), "a rework ticket on the board changes nothing the tick reads or runs: it reads no rework board and no PR's feedback (SMD-5325)");
      ok(two.out.includes("note on SMD-9, the neighbour check did not run: the brain's answer carries no worker heartbeats") && two.out.includes("note on SMD-10, the neighbour check did not run:"), "a candidate's note is said in the log: a neighbour check that couldn't run is never silent in an unattended run (SMD-5137 review pass 1)");
    });

    await section("step 3: one run a tick, another key's claim sending it to the next candidate", async () => {
      const first = await drive();
      ok(first.code === 0 && ranIds(first) === "SMD-9" && first.out.includes("SMD-9: ran"), "the first candidate runs, and the tick ends: one run a tick");
      ok(first.ran[0].taken.mode === "execute" && first.ran[0].env.board.tickets.length === 2, "the run is handed a ticket taken to execute, over the board read after step 0");
      const other = await drive({ answers: { "SMD-9": { stage: "claim", block: "other-key" } } });
      ok(other.code === 0 && ranIds(other) === "SMD-9, SMD-10" && other.out.includes("another key's claim is in the way") && other.out.includes("on to the next candidate"), "another key's claim on the first: the next candidate runs");
      ok(!other.out.includes("lin_api_") && other.out.includes("<a key>"), "the claim's words said with a key masked");
      const { runner: ro, state: so } = dirs();
      const own = await drive({ runner: ro, state: so, answers: { "SMD-9": { stage: "claim", block: "own-key" } } });
      ok(own.code === 1 && own.ran.length === 1 && own.err.includes("a claim of the runner's own key on SMD-9 is in the way") && own.err.includes("The kill switch is now on"), "one of its own key's: the tick stops, exit 1, no next candidate");
      ok(existsSync(join(ro, KILL_SWITCH)), "and the kill switch is written with why, a mark a person must clear (review pass 1)");
      ok(!own.err.includes("lin_api_") && !readFileSync(join(ro, KILL_SWITCH), "utf8").includes("lin_api_"), "its words, and the kill switch's reason, with a key masked");
      const { runner: rk, state: sk } = dirs();
      const switched = await drive({ runner: rk, state: sk, onIssueRead: () => writeFileSync(join(rk, KILL_SWITCH), "stop now", { mode: 0o600 }) });
      ok(switched.code === 0 && switched.ran.length === 0 && switched.out.includes("no run: kill switch: the kill switch is on: stop now"), "the kill switch written during the tick's reads stops the claim: the gates are read again just before it (review pass 2)");
      const blocked = await drive({ answers: { "SMD-9": { stage: "claim", block: "none" } } });
      ok(blocked.code === 1 && blocked.ran.length === 1, "a claim that failed with none in the way: the tick ends, as the live run's exit says");
      const both = await drive({ answers: { "SMD-9": { stage: "claim", block: "other-key" }, "SMD-10": { stage: "claim", block: "other-key" } } });
      ok(both.code === 0 && both.ran.length === 2 && both.out.includes("no run: every candidate was refused before its claim, held by another key's claim, closed, or released for its neighbours"), "every candidate another key's: no run, said");
      const seen: boolean[] = [];
      await drive({ bareLockSeen: seen });
      ok(seen.length === 1 && seen[0] === true, "the bare repository's lock is held while the run runs: a run started by hand is refused it (review pass 1)");
      const refused = await drive({ answers: { "SMD-9": { refused: 2 } } });
      ok(refused.code === 2 && refused.ran.length === 1 && refused.out.includes("refused SMD-9: no run this tick"), "a run refused on its own checks (the key, the stamp): the tick ends with its code, no next candidate");
      const ticketOnly = await drive({ answers: { "SMD-9": { refused: 2, scope: "ticket" } } });
      ok(ticketOnly.code === 0 && ranIds(ticketOnly) === "SMD-9, SMD-10" && ticketOnly.out.includes("refused SMD-9: on to the next candidate"), "a refusal about the ticket alone (held by an earlier run): the next candidate runs (review pass 1)");
      const { runner: r1, state: s1 } = dirs();
      const unread = await drive({ runner: r1, state: s1, answers: { "SMD-9": { refused: 1, scope: "ticket" } } });
      ok(unread.code === 0 && unread.ran.length === 1 && readOutages(s1).outages.count === 1, "a ticket that can't be read again (Linear not answering): an outage, counted");
      const { runner: rq, state: sq } = dirs();
      const unreadLimited = await drive({ runner: rq, state: sq, answers: { "SMD-9": { refused: 1, scope: "ticket", limited: true } } });
      ok(unreadLimited.code === 1 && !existsSync(join(sq, OUTAGES_FILE)), "a ticket Linear's rate limit keeps from being read again: exit 1, never an outage (review pass 3)");
      const closed = await drive({ answers: { "SMD-9": { stage: "closed", released: "released" } } });
      ok(closed.code === 0 && ranIds(closed) === "SMD-9, SMD-10" && closed.out.includes("closed on the brain"), "a claim released at once because the brain records the ticket closed: back to the next candidate (docs, step 3)");
      const closedOwed = await drive({ answers: { "SMD-9": { stage: "closed", released: "owed", owed: ["release claim c9: the brain didn't answer"] } } });
      ok(closedOwed.code === 0 && ranIds(closedOwed) === "SMD-9" && closedOwed.out.includes("its release owed (release claim c9: the brain didn't answer): this tick ends"), "a closed ticket whose release is left owed ends the tick too: its live claim would release a next candidate next door (SMD-5137 PR 3b review pass 2)");
      const nextDoor = await drive({ answers: { "SMD-9": { stage: "neighbour", released: "released", detail: "the read after the claim: a live claim on its neighbour SMD-11 (related to it) by codex, until t" } } });
      ok(nextDoor.code === 0 && ranIds(nextDoor) === "SMD-9, SMD-10" && nextDoor.out.includes("SMD-9: the read after the claim: a live claim on its neighbour SMD-11") && nextDoor.out.includes("released, on to the next candidate"), "a claim released because the read after it found a live claim next door: back to the next candidate, as for a closed ticket (SMD-5137 PR 3b)");
      const owedNextDoor = await drive({ answers: { "SMD-9": { stage: "neighbour", released: "owed", owed: ["release claim c9: the brain didn't answer"], detail: "the read after the claim: a live claim on its neighbour SMD-11 (related to it) by codex, until t" } } });
      ok(owedNextDoor.code === 0 && ranIds(owedNextDoor) === "SMD-9" && owedNextDoor.out.includes("its release is owed (release claim c9: the brain didn't answer): this tick ends") && !owedNextDoor.out.includes("released, on to the next candidate"), "a release left owed ends the tick: the runner's own claim, still live, would hold a next candidate next door to it (review pass 1)");
      ok(!closed.out.includes("lin_api_"), "its words with a key masked");
      const brainDown = await drive({ answers: { "SMD-9": { stage: "brain" } } });
      ok(brainDown.code === 0 && brainDown.ran.length === 1 && brainDown.out.includes("this tick ends") && !brainDown.out.includes("lin_api_"), "the brain down at the claim: the tick ends quietly, as at step 0, its words masked");
      const threw = await drive({ answers: { "SMD-9": { throws: `boom lin_api_${"k".repeat(40)}` } } });
      ok(threw.code === 1 && threw.err.includes("the run threw: boom") && !threw.err.includes("lin_api_"), "a run that throws: exit 1, said, masked, never a bare stack trace (review pass 1)");
      const { runner: r2, state: s2 } = dirs();
      const takeThrows = await drive({ runner: r2, state: s2, issueThrows: true });
      ok(takeThrows.code === 0 && takeThrows.ran.length === 0 && readOutages(s2).outages.count === 1 && !takeThrows.out.includes("lin_api_"), "Linear failing outright on a ticket's own read: an outage, counted, masked");
      const unbriefable = await drive({ unbriefable: "SMD-9" });
      ok(unbriefable.code === 0 && ranIds(unbriefable) === "SMD-10" && unbriefable.out.includes("SMD-9:") && unbriefable.out.includes("can't be briefed"), "a candidate takeTicket refuses (a brief that doesn't read): said, and the next candidate runs");
      // A ticket labelled after the tick's first board read, before step 0's end: taken from the board read after it.
      // The read before step 0 resolves the labels alone: it reads no ticket (SMD-5000 PR 2a: the approved tickets are
      // the selection's to read), so the board a tick's candidates come from is the selection's, its one read of them.
      const later = await drive({ boards: [[issue("SMD-9"), issue("SMD-10", "2026-11-02T00:00:00.000Z")]], answers: { "SMD-9": { stage: "claim", block: "other-key" } } });
      const ticketReads = later.queries.filter((q) => q.includes("number: { in: $numbers }")).length;
      ok(ranIds(later) === "SMD-9, SMD-10" && !later.out.includes("is not on the board") && ticketReads === 1, `the candidates are taken from the selection's own board read, the tick's one read of its tickets (${ticketReads})`);
    });

    await section("a publishing tick: one git home, made before step 0, for the reads and the push", async () => {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
      /** A runner configured to publish, the App's key beside its other secrets. */
      const publishing = (): { runner: string; state: string } => {
        const d = dirs({ githubAppId: "1", githubAppInstallationId: "2", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "3" });
        writeFileSync(join(d.runner, "github-app.pem"), pem, { mode: 0o600 });
        return d;
      };
      const argv = [...PINNED, "--publish"];
      const { runner, state } = publishing();
      const pub = await drive({ runner, state, argv });
      ok(pub.code === 0 && pub.out.includes("publishing") && !pub.out.includes("wiring is missing") && pub.ran.length === 1, "step 0 runs with the publish's wiring, and the run is handed it");
      const homes = [...new Set(pub.spawned.map((s) => s.home))];
      ok(homes.length === 1 && pub.ran[0].env.gitHome === homes[0] && pub.ran[0].env.publish !== undefined && pub.ran[0].taken.publishReads, "one git HOME: the selection's reads, the ticket's reads before the claim, and the env's (the push's)");
      ok(pub.spawned.filter((s) => s.cmd.includes("ls-remote")).length === 2, "ls-remote twice: the selection's, then the ticket's reads before the claim");
      ok(!existsSync(homes[0]), "the git HOME is removed when the tick ends");
      const onGitHub = await drive({ runner, state, argv, lsRemote: `${"c".repeat(40)}\trefs/heads/agent/smd-9-fix-smd-9\n` });
      ok(JSON.stringify(onGitHub.ran.map((r) => r.id)) === JSON.stringify(["SMD-10"]) && onGitHub.out.includes("candidates: SMD-10"), "a ticket whose branch is already on GitHub is no candidate: the selection skips it as work in hand, and the next runs");
      // A branch named `agent` mentions no ticket, so the selection passes both; it is in the way of every run branch.
      const inTheWay = await drive({ runner, state, argv, lsRemote: `${"c".repeat(40)}\trefs/heads/agent\n` });
      ok(inTheWay.code === 1 && inTheWay.ran.length === 0 && inTheWay.err.includes("is in the way of") && inTheWay.err.includes("none will until that is put right") && !inTheWay.out.includes("SMD-10:"), "a branch in the way of every run branch: the tick ends at the first, exit 1, for a person, no other candidate tried (review pass 2)");
      const rulesLimited = await drive({ runner, state, argv, rulesLimited: true });
      ok(rulesLimited.code === 1 && rulesLimited.ran.length === 0 && !existsSync(join(state, OUTAGES_FILE)), "Linear's rate limit on the team's rules, a read before the claim: exit 1, never an outage (review pass 3)");
      const rulesRefused = await drive({ runner, state, argv, rulesRefused: true });
      ok(rulesRefused.code === 1 && rulesRefused.ran.length === 0 && !existsSync(join(state, OUTAGES_FILE)), "Linear refusing the team's rules: exit 1, never an outage (review pass 4)");
      writeFileSync(join(runner, "github.token"), "not a token\n", { mode: 0o600 });
      const badPubToken = await drive({ runner, state, argv });
      rmSync(join(runner, "github.token"));
      ok(badPubToken.code === 2 && badPubToken.ran.length === 0, "a publishing tick whose read token can't be read is refused, as --execute --publish is");
      const rule = await drive({ runner, state, argv, moveRule: true });
      ok(rule.code === 1 && rule.ran.length === 0 && rule.err.includes("draft → In Review"), "a team rule that moves a ticket when its PR opens: every run would meet it, so exit 1, for a person");
      const { runner: rTrip, state: sTrip } = publishing();
      for (let i = 0; i < 3; i++) await drive({ runner: rTrip, state: sTrip, argv, lsFailsFrom: 1 });
      ok(existsSync(join(rTrip, KILL_SWITCH)) && !existsSync(join(sTrip, OUTAGES_FILE)), "three ticks whose reads before the claim fail make three in a row, and turn the kill switch on: step 3's outages are no longer cleared by step 1's answers (review pass 2)");
      const { runner: rRefused, state: sRefused } = publishing();
      const lsRefused = await drive({ runner: rRefused, state: sRefused, argv, lsFailsFrom: 1, lsRefused: true });
      ok(lsRefused.code === 1 && lsRefused.ran.length === 0 && !existsSync(join(sRefused, OUTAGES_FILE)) && lsRefused.err.includes("Authentication failed"), "GitHub refusing a read before the claim (no credentials): exit 1, never an outage (review pass 5)");
      const { runner: rRead, state: sRead } = publishing();
      const readFailed = await drive({ runner: rRead, state: sRead, argv, lsFailsFrom: 1 });
      ok(readFailed.code === 0 && readFailed.ran.length === 0 && readOutages(sRead).outages.count === 1 && readFailed.out.includes("a read before the claim failed"), "a read before the claim failing (GitHub not answering, the gates open): an outage, counted (review pass 1)");
    });

    await section("the approvals mirrored onto agent-ready (SMD-5000 PR 2b, mirror.ts)", async () => {
      const CFG_M = { team: "SMD", initiative: "I", restUrl: "http://brain.invalid/api" } as unknown as Config;
      const ticketOf = (id: string, over: Partial<Ticket> = {}): Ticket => ({
        identifier: id, title: `Fix ${id}`, titleSha256: sha256Text(`Fix ${id}`), descriptionSha256: sha256Text(""), priority: 2, createdAt: T0,
        stateType: "backlog", stateName: "Backlog", assigneeId: null, delegateId: null, labelIds: [], history: [], historyComplete: false, blockers: [], blockersComplete: true, ...over,
      });
      const row = (id: string, over: Record<string, unknown> = {}) => ({
        id: `ap-${id}`, seq: 1, ticket: id, titleSha256: sha256Text(`Fix ${id}`), descriptionSha256: sha256Text(""), linearUpdatedAt: T0, policy: null, reasons: null,
        decider: { name: "maintainer-operator", agentId: "op", kind: "operator", declared: false }, approvedAt: T0, closedAt: null, live: true, notLive: null, matchesCopy: true, ...over,
      });
      const approvalOfRow = (id: string): TicketApproval => ({ id: `ap-${id}`, seq: 1, ticket: id, titleSha256: sha256Text(`Fix ${id}`), descriptionSha256: sha256Text(""), linearUpdatedAt: T0, policy: null, reasons: null, decider: { name: "maintainer-operator", agentId: "op", kind: "operator" }, approvedAt: T0, live: true, notLive: null, matchesCopy: true });
      /** A Linear stub: the board's labels and rows by number, each issue's uuid and labels, and the label writes it was sent. */
      const world = (issues: Record<string, { labelIds: string[]; state?: { name: string; type: string } }>, o: { updateFails?: boolean; approvalsOf?: Record<string, unknown[] | "fail"> } = {}) => {
        const writes: { id: string; labelIds: string[] }[] = [];
        const gql = (async (q: string, v: Record<string, unknown> = {}) => {
          if (q.includes("initiatives(")) return { data: { initiatives: { nodes: [{ id: "i", name: "I" }] } }, errors: [] };
          if (q.includes("issueLabels")) return { data: { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }] } }, errors: [] };
          if (q.includes("issueUpdate")) {
            if (o.updateFails) return { data: { issueUpdate: { success: false } }, errors: [] };
            writes.push({ id: String(v.id), labelIds: (v.input as { labelIds: string[] }).labelIds });
            return { data: { issueUpdate: { success: true } }, errors: [] };
          }
          if (q.includes("issue(id:")) {
            const id = String(v.id);
            return { data: { issue: issues[id] ? { id: `uuid-${id}`, labelIds: issues[id].labelIds, assignee: null } : null }, errors: [] };
          }
          // The ready board by number (APPROVED_QUERY): the tickets of those numbers this stub holds.
          const numbers = (v.numbers as number[] | undefined) ?? [];
          const nodes = Object.entries(issues).filter(([id]) => numbers.includes(Number(id.split("-")[1]))).map(([id, x]) => ({
            identifier: id, title: `Fix ${id}`, description: "", priority: 2, createdAt: T0, state: x.state ?? { name: "Backlog", type: "backlog" }, assignee: null, delegate: null, labelIds: x.labelIds,
            inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] },
          }));
          return { data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } }, errors: [] };
        }) as unknown as Gql;
        const asked: string[] = [];
        const fetchM: Fetch = async (u) => {
          const t = decodeURIComponent(u.split("ticket=")[1] ?? "");
          asked.push(t);
          const a = o.approvalsOf?.[t] ?? [];
          return a === "fail" ? json({}, 500) : json({ ticket: t, copy: null, approvals: a, historyTruncated: false, closedMore: 0 });
        };
        return { gql, fetchM, writes, asked };
      };
      const input = (tickets: Ticket[], approved: string[], labelled: string[]): MirrorInput => ({
        board: { readyLabelId: "L-ready", handedBackLabelId: "L-back", tickets, initiativeId: "i" },
        verdicts: tickets.map((t) => ({ identifier: t.identifier, title: t.title, take: false, reasons: [], approval: approved.includes(t.identifier) ? approvalOfRow(t.identifier) : null })),
        labelled,
        approvals: { read: { ownAgentId: "runner", tickets: approved, of: (id) => (approved.includes(id) ? [approvalOfRow(id)] : []) }, lastRun: () => null },
      });

      // The plan: Backlog, approved, unlabelled, not handed back, alone get the label; the labelled list is to come off.
      const plan = mirrorPlan(input([ticketOf("SMD-1"), ticketOf("SMD-2", { labelIds: ["L-ready"] }), ticketOf("SMD-3", { stateType: "started", stateName: "In Progress" }), ticketOf("SMD-4", { labelIds: ["L-back"] }), ticketOf("SMD-5")], ["SMD-1", "SMD-2", "SMD-3", "SMD-4"], ["SMD-7"]));
      ok(plan.add.map((a) => a.identifier).join() === "SMD-1" && plan.add[0].by === "maintainer-operator" && plan.remove.join() === "SMD-7", "the plan labels a Backlog ticket whose approval counts and isn't labelled; not one labelled already, In Progress (the runner's or a person's), handed back, or with no approval counting; and unlabels the labelled Backlog tickets no approval counts for");
      ok(mirrorPlan({ ...input([], [], []), labelled: undefined }).remove.length === 0, "with no labelled list read, nothing is unlabelled");

      // Applied: SMD-1 labelled; SMD-7, read again with no approval, unlabelled; SMD-8, read again with one that counts,
      // kept; SMD-9, handed back on its own read, kept; SMD-10's approvals unreadable on its own read, kept and said.
      const w = world({ "SMD-1": { labelIds: ["other"] }, "SMD-7": { labelIds: ["L-ready", "other"] }, "SMD-8": { labelIds: ["L-ready"] }, "SMD-9": { labelIds: ["L-ready", "L-back"] }, "SMD-10": { labelIds: ["L-ready"] } }, { approvalsOf: { "SMD-8": [row("SMD-8"), row("SMD-8", { id: "old", closedAt: T0 })], "SMD-10": "fail" } });
      const lines = await mirrorLabels(input([ticketOf("SMD-1")], ["SMD-1"], ["SMD-7", "SMD-8", "SMD-9", "SMD-10"]), { gql: w.gql, fetch: w.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(JSON.stringify(w.writes) === JSON.stringify([{ id: "uuid-SMD-1", labelIds: ["other", "L-ready"] }, { id: "uuid-SMD-7", labelIds: ["other"] }]), `the label put on SMD-1 and taken off SMD-7, each one write of its whole set (${JSON.stringify(w.writes)})`);
      ok(lines.some((l) => l === "mirror: agent-ready put on SMD-1 (approved by maintainer-operator)") && lines.some((l) => l.startsWith("mirror: agent-ready taken off SMD-7 (no approval the runner counts: no approval in the brain")), "each write said, the removal with why no approval counts");
      ok(w.asked.join() === "SMD-7,SMD-8,SMD-10" && !w.writes.some((x) => x.id === "uuid-SMD-8") && !lines.some((l) => l.includes("SMD-8")), "a ticket whose own approvals read again give one that counts keeps its label (the listing missed it), the closed one beside it not read as open; a ticket handed back on its own read isn't asked of the brain");
      ok(lines.some((l) => l.startsWith("mirror: SMD-10's approvals couldn't be read again, its label left")) && !w.writes.some((x) => x.id === "uuid-SMD-10"), "approvals unreadable on a ticket's own read leave its label, said");

      const failing = world({ "SMD-1": { labelIds: [] } }, { updateFails: true });
      const failLines = await mirrorLabels(input([ticketOf("SMD-1")], ["SMD-1"], []), { gql: failing.gql, fetch: failing.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(failLines.length === 1 && failLines[0].startsWith("mirror: agent-ready not put on SMD-1"), "a write Linear refuses is said, never thrown");

      const many = Array.from({ length: 12 }, (_, i) => ticketOf(`SMD-${i + 1}`));
      const big = world(Object.fromEntries(many.map((t) => [t.identifier, { labelIds: [] }])));
      const bigLines = await mirrorLabels(input(many, many.map((t) => t.identifier), []), { gql: big.gql, fetch: big.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(big.writes.length === MIRROR_TICKETS && bigLines.at(-1) === `mirror: ${MIRROR_TICKETS} tickets this tick; 2 more wait for the next`, `${MIRROR_TICKETS} tickets a tick at most, the rest said to wait (${big.writes.length})`);

      // Review pass 1: the budget counts the tickets a removal reads again, whether it writes or not.
      const kept = Array.from({ length: 12 }, (_, i) => `SMD-${i + 101}`);
      const keptWorld = world(Object.fromEntries(kept.map((id) => [id, { labelIds: ["L-ready"] }])), { approvalsOf: Object.fromEntries(kept.map((id) => [id, [row(id)]])) });
      const keptLines = await mirrorLabels(input([], [], kept), { gql: keptWorld.gql, fetch: keptWorld.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(keptWorld.asked.length === MIRROR_TICKETS && keptWorld.writes.length === 0 && keptLines.at(-1) === `mirror: ${MIRROR_TICKETS} tickets this tick; 2 more wait for the next`, `a removal's reads count against the budget, written or not (${keptWorld.asked.length} read again)`);
      // The first failure ends the mirror for the tick: Linear under strain is not asked again by it.
      const strained = world({ "SMD-1": { labelIds: [] }, "SMD-2": { labelIds: [] } }, { updateFails: true });
      const strainedLines = await mirrorLabels(input([ticketOf("SMD-1"), ticketOf("SMD-2")], ["SMD-1", "SMD-2"], ["SMD-7"]), { gql: strained.gql, fetch: strained.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(strainedLines.length === 1 && strainedLines[0].endsWith("the mirror stops for this tick") && strained.asked.length === 0, "the first write that fails ends the mirror for the tick: nothing after it is read or written");
      // Run records that can't say: no removal planned or read, the label left (an approval held, not withdrawn).
      const blind = input([], [], ["SMD-7"]);
      const blindInput: MirrorInput = { ...blind, approvals: { ...blind.approvals, lastRun: () => ({ unreadable: "the run record x can't be read" }) } };
      const blindWorld = world({ "SMD-7": { labelIds: ["L-ready"] } });
      const blindLines = await mirrorLabels(blindInput, { gql: blindWorld.gql, fetch: blindWorld.fetchM, brainKey: "bk", cfg: CFG_M });
      ok(mirrorPlan(blindInput).remove.length === 0 && blindLines.length === 0 && blindWorld.asked.length === 0 && blindWorld.writes.length === 0, "a ticket whose run records can't say keeps its label: no approval counting then says nothing of its approval (review pass 1)");
      // Review pass 2: a ticket the runner holds keeps its label, its draft PR open or its run not ended; one whose run
      // ended, its PR's end read, is the mirror's again.
      const held = (last: ReturnType<MirrorInput["approvals"]["lastRun"]>): MirrorInput => ({ ...blind, approvals: { ...blind.approvals, lastRun: () => last } });
      ok(mirrorPlan(held({ run: "r", startedAt: T0, outcome: null, endsAt: null })).remove.length === 0 && mirrorPlan(held({ run: "r", startedAt: T0, outcome: null, endsAt: T0 })).remove.length === 0 && mirrorPlan(held({ run: "r", startedAt: T0, outcome: "published", endsAt: "2026-11-05T00:00:00.000Z" })).remove.join() === "SMD-7" && mirrorPlan(held(null)).remove.join() === "SMD-7", "a ticket whose draft PR is open, or whose run hasn't ended, keeps its label; one whose run ended, or with none, is planned (review pass 2)");

      // A whole tick runs it: a ticket approved and unlabelled gets the mirror's line in the log, and the run goes on.
      const unlabelled = { ...issue("SMD-9"), labelIds: [] as string[] };
      const t = await drive({ tickets: [unlabelled] });
      ok(t.out.includes("mirror: agent-ready") && t.out.includes("SMD-9") && t.ran.length === 1, "a tick mirrors before its run, says so, and goes on to the run");
      // A labelled Backlog ticket with no approval: the tick reads the labelled list, reads the ticket again, and tries to
      // take the label off (the stub's Linear holds no uuid for it, so the write is said refused).
      const stale = await drive({ tickets: [issue("SMD-9"), issue("SMD-11")], unapproved: ["SMD-11"] });
      ok(stale.out.includes("SMD-11") && stale.out.includes("mirror: agent-ready not taken off SMD-11"), "a tick reads the labelled tickets, and goes to take the label off one with no approval (review: a mutant dropping the tick's labelled list survived)");
      // Review pass 1: the mirror comes before the claims check and the candidates, and a labelled read that fails is a
      // note, the selection and the run going on.
      const ordered = await drive({ tickets: [unlabelled] });
      ok(ordered.out.indexOf("mirror: agent-ready") >= 0 && ordered.out.indexOf("mirror: agent-ready") < ordered.out.indexOf("candidates:"), "the mirror runs before the candidates are said and the run starts");
      const claimless = await drive({ tickets: [unlabelled], claimsMissing: true });
      ok(claimless.out.includes("mirror: agent-ready") && claimless.out.includes("no run: claims can't be read") && claimless.out.indexOf("mirror: agent-ready") < claimless.out.indexOf("no run: claims"), "with claims unreadable the mirror still runs, before the tick ends for them");
      const noList = await drive({ tickets: [unlabelled], labelledFails: true });
      ok(noList.out.includes("mirror: the labelled tickets couldn't be read") && noList.out.includes("so no label is taken off this tick") && noList.ran.length === 1 && noList.code === 0, "a labelled read that fails is said, and the selection and the run go on (review pass 1: it failed the tick's whole selection)");
    });

    await section("everything held is let go", async () => {
      const { runner, state } = dirs();
      // A temp directory of these cases' own, so a git HOME left behind is seen whatever other processes do (review
      // pass 1).
      const ownTmp = join(root, "tmp");
      mkdirSync(ownTmp, { mode: 0o700 });
      const savedTmp = process.env.TMPDIR;
      process.env.TMPDIR = ownTmp;
      try {
        await drive({ runner, state });
        await drive({ runner, state, answers: { "SMD-9": { stage: "claim", block: "own-key" } } });
        await drive({ runner, state, answers: { "SMD-9": { throws: "boom" } } });
        await drive({ runner, state, githubFails: true });
      } finally {
        if (savedTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp;
      }
      ok(tmpdir() !== ownTmp && readdirSync(ownTmp).length === 0, "no git HOME is left in the temp directory, whichever way a tick ends (a run, a stop for a person, a throw, an outage)");
      const tickFree = lockTick(state, NOON, 1);
      const bareFree = lockBareRepo(join(state, "repo.git"));
      ok(tickFree.ok && bareFree.ok, "both locks are free after a tick that stopped for a person");
      if (tickFree.ok) tickFree.release();
      if (bareFree.ok) bareFree.release();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // The records this check's ticks make are ones the run's machine takes: over every tick above, the only lines of
  // the machine's are the ones made on purpose (S70's, and the stand-ins for a machine that isn't loaded). A fixture
  // that drifts from what a run writes fails this row (review pass 1: no row held it).
  const unlooked = foldSaid.machine.filter((l) => !l.startsWith("step 0: S70 (SMD-70): the run's machine doesn't take its record") && !l.startsWith("step 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: "));
  // Step 0 prints once, in one call: each such call holds the count, or says the machine isn't loaded. A floor
  // alone let a step 0 that loaded the machine and said no count by (the tidy's check reader, with a mutant).
  const unloaded = foldSaid.machine.filter((l) => l.startsWith("step 0: the run's machine isn't loaded this tick")).length;
  ok(foldSaid.counts >= 50 && foldSaid.counts + unloaded === foldSaid.zeros && foldSaid.machine.length === 6 && unlooked.length === 0, `over this check's ticks step 0 printed ${foldSaid.zeros} times, the fold's count was said ${foldSaid.counts} times and that the machine isn't loaded ${unloaded}, and the run's machine had ${foldSaid.machine.length} lines, where the rows above make 6 on purpose (S70's, and five stand-ins for a machine that isn't loaded: a row that adds one sets this number)${unlooked.length ? `: not made on purpose, ${unlooked.slice(0, 3).join(" | ").slice(0, 400)}` : ""} (SMD-5374 PR 2)`);
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/tick-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
