/**
 * publish-check.ts — the offline self-check of cut 3a's publish step (publish.ts), with no token and no network. CI runs
 * it (`bun scripts/agent-runner/publish-check.ts --self-check`). It drives both pieces:
 *
 *   - `buildPrBody` / `fenceFor`: the facts section carries the run's computed fields; model text (the worker report,
 *     the open findings) sits in a code block whose fence is longer than any run of backticks inside it, so a report
 *     that itself holds a fence can't break out; a section the scanner flags is withheld, not shown; a claim token in
 *     the text is masked; and a body that would pass GitHub's cap drops the model sections whole, never mid-fence.
 *   - `renewVerdict` / `publish`: the step-8 renewal maps every reply to publish / owed / hand-to-a-person; the sequence
 *     confirms the claim (day lease), pushes the gated commit, opens the draft PR from the pushed branch, records its
 *     number, sets the week lease, and comments — and each failure (a throwing precheck or GitHub client, a renew that
 *     can't land, a push or PR failure, a failing week renewal, a failed comment) comes back as the right result, never
 *     thrown. A push or PR refusal the client calls final hands the ticket to a person, with nothing owed.
 *   - the stamp (SMD-4596): once the PR is open and the week's lease set, the claim is stamped waiting on the maintainer,
 *     once, with the key in a header and the draft named in the note; a stamp refused, a brain with no such route and a
 *     network failure each leave the publish as it was and are one line in the record, the token never.
 *
 *   bun scripts/agent-runner/publish-check.ts --self-check
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir, readToken, type ClaimReply } from "./claims.ts";
import type { Fetch } from "./facts.ts";
import type { Gql, GqlResult } from "../../db/linear-api.ts";
import { buildPrBody, buildRoundComment, fenceFor, prLinkComment, prTitle, publish, renewVerdict, resumeLine, stampLine, stampNote, BODY_CAP, SUITE_TAILS_CAP, TITLE_CAP, type GitHubClient, type PrBodyInput, type PublishDeps, type PublishInput, type RoundCommentInput } from "./publish.ts";
import { runDir, startRecord, readRecord, type GateSummary, type SessionCost } from "./record.ts";
import { PLACEHOLDERS, USER_MIN, hostNameIn, hostNameSpellings, hostPathList, hostPathsIn, scrubHost, scrubHostName, scrubNames, scrubUser, type HostPath } from "./text.ts";
import { OUTSIDE_CLONE } from "./run.ts";

const DAY = 86_400;
const WEEK = 604_800;
/** A counter for unique run directory names across the publish scenarios (no clock collisions). */
let runSeq = 0;
const CLEAN_GATE: GateSummary = { pass: true, failed: [], ciCheckFiles: [] };
const SESSIONS: SessionCost[] = [
  { role: "worker", turns: 42, costUsd: 1.84, ended: "result" },
  { role: "review", turns: 9, costUsd: 0.43, ended: "result" },
];

/** The host's paths a body's input names (SMD-5179, SMD-5199), as live.ts gives them: the run's directory, the home, the worker's temp directory. */
const FAKE_HOME = "/Users/maintainer-5199";
const FAKE_RUN = `${FAKE_HOME}/.local/share/open-brain/agent-runner/runs/2026-12-13T05-33-01-817Z`;
const FAKE_TMP = "/private/tmp/obr-9b299e5d";
const HOST_PATHS: HostPath[] = [[FAKE_RUN, "<run>"], [FAKE_HOME, "~"], [FAKE_TMP, "<tmp>"], [FAKE_TMP.slice("/private".length), "<tmp>"]];
/** The runner's user name a body's input names (SMD-5247): the fake home's own. */
const FAKE_USER = "maintainer-5199";
/** A made-up host's names a body's input names (SMD-5270), as live-run.ts hostNamesOf gives them: never this machine's own. */
const FAKE_HOST = "Example-MacBook-Pro.local";
const FAKE_COMPUTER = "Example\u2019s MacBook Pro";
const HOST_NAMES = hostNameSpellings([FAKE_HOST, FAKE_COMPUTER, "Example-MacBook-Pro"]);
/** Whether a text holds any piece of the fake host's names: its own word, in any case. */
const holdsHost = (t: string): boolean => /example/i.test(t);

/** A PrBodyInput with the given model text, the rest fixed. */
function body(over: Partial<PrBodyInput>): PrBodyInput {
  return {
    ticket: "SMD-1234",
    branch: "agent/smd-1234-fix-the-thing",
    base: "abc1234",
    runBase: null,
    diffStat: " foo.ts | 2 +-\n bar.ts | 1 +\n 2 files changed",
    gate: CLEAN_GATE,
    sessions: SESSIONS,
    workerReport: "Did the work. Verify: the grep finds only marked lines.",
    resume: "none",
    resumeReport: null,
    addressed: [],
    openFindings: [],
    installed: ["scripts", "server-portable"],
    checks: [],
    checksOmitted: 0,
    reviewUnread: null,
    suites: { kind: "not-run", why: "podman isn't there" },
    hostPaths: HOST_PATHS,
    hostUser: FAKE_USER,
    hostNames: HOST_NAMES,
    ...over,
  };
}

/** A scanner that flags any text containing the marker, else clean. */
const scanFor = (marker: string): ((t: string) => string[]) => (t) => (t.includes(marker) ? [`matched ${marker}`] : []);
const clean = (): string[] => [];

/** A claim row the stub renews return. */
const CLAIM_ROW = { id: "claim-1", issue: "SMD-1234", piece: null, holder: "agent-runner", holderKind: "agent", label: "l", claimedAt: "t", renewedAt: "t2", expiresAt: "t3", releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, state: "live" };

/**
 * A stubbed fetch for claims.ts's renew, by scenario. The scenario applies to the step-8 (first) renewal — the gating
 * one; the step-9 (week) renewal, reached only after a clean step 8, is always clean.
 */
type RenewScenario = "clean" | "closed" | "taken-over" | "unattributed-retry" | "unattributed-final" | "error" | "week-error";
/** How the stub answers the stamp (`POST …/waiting`): as the REST core does for each case, or a transport failure. */
type StampScenario = "stamped" | "unchanged" | "released" | "not-yours" | "unattributed" | "no-route" | "other-404" | "fault" | "odd-200" | "network" | "echo";
type StampCall = { url: string; method: string; key: string | null; body: Record<string, unknown> };
function stubFetch(s: RenewScenario, seq: string[] = [], stamp: StampScenario = "stamped"): { fetch: Fetch; calls: string[]; leases: number[]; branches: (string | undefined)[]; stamps: StampCall[] } {
  const calls: string[] = [];
  const leases: number[] = [];
  const branches: (string | undefined)[] = []; // each renewal's branch, the claim's place (SMD-5193 PR 2 review pass 9)
  const stamps: StampCall[] = [];
  let renewN = 0;
  const resp = (status: number, b: unknown): Response => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch: Fetch = async (url, init) => {
    calls.push(url);
    if (url.endsWith("/waiting")) {
      const i = (init ?? {}) as RequestInit;
      const sent = JSON.parse(String(i.body ?? "{}")) as Record<string, unknown>;
      stamps.push({ url, method: String(i.method), key: (i.headers as Record<string, string> | undefined)?.["x-brain-key"] ?? null, body: sent });
      seq.push("stamp");
      const waiting = { state: "maintainer", source: "stamp", note: sent.note };
      if (stamp === "network") throw new Error(`ECONNRESET while sending ${String(sent.token)}`);
      if (stamp === "unchanged") return resp(200, { outcome: "unchanged", claim: { ...CLAIM_ROW, waiting } });
      if (stamp === "released") return resp(409, { code: "CLAIM_RELEASED", retryable: false, id: "claim-1", takenOver: false });
      if (stamp === "not-yours") return resp(403, { code: "CLAIM_NOT_YOURS", retryable: false, id: "claim-1", ownKey: false });
      if (stamp === "unattributed") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: true, cause: "registry_away" });
      if (stamp === "no-route") return resp(404, { code: "NO_ROUTE" }); // the REST core's answer to a path it has no route for (rest/app.ts notFound)
      if (stamp === "other-404") return resp(404, { code: "CLAIM_NOT_FOUND", retryable: false, id: "claim-1" });
      if (stamp === "fault") return resp(500, { code: "FAILED", message: "set_claim_waiting failed: migration 158 is not applied" });
      if (stamp === "odd-200") return resp(200, { claim: CLAIM_ROW });
      if (stamp === "echo") return resp(400, { code: "REFUSED_CLAIM_INPUT", message: `could not stamp with ${String(sent.token)}` });
      return resp(200, { outcome: "stamped", claim: { ...CLAIM_ROW, waiting } });
    }
    try {
      const parsed = JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}"));
      if (typeof parsed.lease_seconds === "number") { leases.push(parsed.lease_seconds); branches.push(typeof parsed.branch === "string" ? parsed.branch : undefined); }
    } catch {
      // not a JSON body
    }
    seq.push("renew");
    renewN += 1;
    if (renewN >= 2) {
      if (s === "week-error") throw new Error("ETIMEDOUT on the week renewal");
      return resp(200, { claim: CLAIM_ROW }); // step 9's week renewal
    }
    if (s === "error") throw new Error("ETIMEDOUT");
    if (s === "unattributed-retry") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: true, message: "retry shortly" });
    if (s === "unattributed-final") return resp(503, { code: "CLAIM_UNATTRIBUTED", retryable: false, message: "an operator must act" });
    if (s === "closed") return resp(200, { claim: CLAIM_ROW, ticketClosed: { status: "Done", statusType: "completed" } });
    if (s === "taken-over") return resp(200, { claim: CLAIM_ROW, lapsed: { at: "t0", claimedSince: [{ id: "c2", holder: "someone", holderKind: "agent", ownKey: false, expiresAt: "t9" }], moreSince: 0 } });
    return resp(200, { claim: CLAIM_ROW });
  };
  return { fetch, calls, leases, branches, stamps };
}

/** A stubbed Linear client for the PR-link comment (board.comment reads the issue then creates the comment). */
function stubGql(commentSuccess = true, seq: string[] = []): { gql: Gql; calls: string[] } {
  const calls: string[] = [];
  const gql: Gql = async <T>(query: string, _variables: Record<string, unknown> = {}): Promise<GqlResult<T>> => {
    calls.push(query.includes("commentCreate") ? "comment" : query.includes("issue(id") ? "issue" : "other");
    if (query.includes("commentCreate")) seq.push("comment");
    const data = (v: unknown): GqlResult<T> => ({ data: v as T, errors: [] });
    if (query.includes("issue(id")) return data({ issue: { id: "uuid-1", labelIds: ["l"] } });
    if (query.includes("commentCreate")) return data({ commentCreate: { success: commentSuccess } });
    return { data: null, errors: [{ message: "unrouted" }] };
  };
  return { gql, calls };
}

/** A GitHub client stub that records its arguments, so the test asserts publish passes the right branch/commit/head/base/body. */
type PushArg = { branch: string; commit: string };
type PrArg = { title: string; head: string; base: string; body: string };
function stubGithub(opts: { push?: boolean; pr?: boolean; pushThrows?: boolean; prThrows?: boolean; pushDetail?: string; final?: boolean; unsent?: boolean; workflow?: boolean } = {}, seq: string[] = []): { client: GitHubClient; pushes: PushArg[]; prs: PrArg[] } {
  const pushes: PushArg[] = [];
  const prs: PrArg[] = [];
  const client: GitHubClient = {
    pushBranch: async (o) => {
      seq.push("push");
      pushes.push(o);
      if (opts.pushThrows) throw new Error("git push: connection reset");
      return opts.push === false ? { ok: false, detail: opts.pushDetail ?? "remote rejected", ...(opts.final ? { final: true } : {}), ...(opts.unsent ? { unsent: true as const } : {}), ...(opts.workflow ? { workflow: true as const } : {}) } : { ok: true };
    },
    openDraftPr: async (o) => {
      seq.push("pr");
      prs.push(o);
      if (opts.prThrows) throw new Error("fetch failed: the network is down");
      return opts.pr === false ? { ok: false, detail: "GitHub 422", ...(opts.final ? { final: true } : {}) } : { ok: true, number: 777, url: "https://github.com/owner/repo/pull/777" };
    },
  };
  return { client, pushes, prs };
}

/** Make a PublishInput over a fresh record, and the deps, for a scenario. */
function makePublish(
  state: string,
  opts: { renew?: RenewScenario; stamp?: StampScenario; push?: boolean; pr?: boolean; pushThrows?: boolean; prThrows?: boolean; pushDetail?: string; final?: boolean; unsent?: boolean; workflow?: boolean; comment?: boolean; precheck?: boolean | "throw" } = {},
): { input: PublishInput; deps: PublishDeps; dir: string; seq: string[]; pushes: PushArg[]; prs: PrArg[]; fetchCalls: string[]; gqlCalls: string[]; leases: number[]; branches: (string | undefined)[]; stamps: StampCall[] } {
  const n = runSeq++;
  const run = `2026-01-02T03-04-05-${String(n).padStart(3, "0")}Z`;
  startRecord(state, { run, ticket: "SMD-1234", base: "abc1234", branch: "agent/smd-1234-fix-the-thing" });
  const dir = runDir(state, run);
  const seq: string[] = [];
  const f = stubFetch(opts.renew ?? "clean", seq, opts.stamp ?? "stamped");
  const g = stubGql(opts.comment ?? true, seq);
  const gh = stubGithub({ push: opts.push, pr: opts.pr, pushThrows: opts.pushThrows, prThrows: opts.prThrows, pushDetail: opts.pushDetail, final: opts.final, unsent: opts.unsent, workflow: opts.workflow }, seq);
  const deps: PublishDeps = { github: gh.client, fetch: f.fetch, base: "http://127.0.0.1:8010/api", brainKey: `bk${"0".repeat(60)}`, runnerDir: state, gql: g.gql, now: () => new Date("2026-01-02T03:04:05Z") };
  const precheck: PublishInput["precheck"] =
    opts.precheck === "throw"
      ? async () => { throw new Error("Linear 500 during the re-read"); }
      : async () => (opts.precheck === false ? { ok: false, reason: "the description changed since the brief" } : { ok: true });
  const input: PublishInput = {
    dir,
    ticket: "SMD-1234",
    claimId: `claim-${n}`,
    token: `wc_${"a".repeat(64)}`,
    piece: null,
    leaseDaySeconds: DAY,
    leaseWeekSeconds: WEEK,
    branch: "agent/smd-1234-fix-the-thing",
    commit: "d".repeat(40),
    baseBranch: "main",
    title: "[core] Fix the thing (SMD-1234)",
    body: "the pre-built body",
    precheck,
  };
  return { input, deps, dir, seq, pushes: gh.pushes, prs: gh.prs, fetchCalls: f.calls, gqlCalls: g.calls, leases: f.leases, branches: f.branches, stamps: f.stamps };
}

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await fn();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 200)})`);
    }
  };

  await section("fenceFor: a fence longer than any run of backticks inside", () => {
    ok(fenceFor("no backticks here") === "```", "no backticks → three");
    ok(fenceFor("a ``` b") === "````", "a run of 3 → four");
    ok(fenceFor("```` and `````") === "``````", "the longest run (5) → six");
    ok(fenceFor("`") === "```", "a single backtick → still three (the minimum)");
  });

  await section("buildPrBody: the facts section carries the run's computed fields", () => {
    const b = buildPrBody(body({ gate: { pass: true, failed: [], ciCheckFiles: ["scripts/check-consistency.ts"] } }), clean);
    ok(b.includes("**Ticket:** SMD-1234"), "names the ticket");
    ok(b.includes("`abc1234`") && b.includes("agent/smd-1234-fix-the-thing"), "names the base and branch");
    ok(b.includes("**Gate:** passed"), "names the gate result");
    ok(b.includes("**Gate:** passed  \n**CI-relevant files changed:** `scripts/check-consistency.ts` — CI's checks run or load these from the branch, so the checks on this PR ran with each as the branch has it: changed, added or deleted.  \n"), "names CI-relevant files on a line of their own, and says a check runs or loads them from the branch");
    ok(b.includes("worker: 42 turns, $1.84"), "lists the sessions");
    ok(!b.includes("was not reviewed"), "a review that finished draws no line about the review");
    const unreviewed = buildPrBody(body({ sessions: [SESSIONS[0], { role: "review", turns: 1, costUsd: 0, ended: "api-error" }] }), clean);
    ok(unreviewed.includes("review: 1 turns, $0.00 (ended api-error)") && unreviewed.includes("this branch was not reviewed by the runner"), "a review that did not finish is said plainly: the branch was not reviewed (SMD-4490)");
    // A review that finished but whose report the runner couldn't read (SMD-5130 review pass 1): the runner's own line,
    // since the listed text can be withheld by the scan or cut by the cap, and an empty report lists nothing at all.
    ok(!b.includes("couldn't read the review's report") && !b.includes("report was empty"), "a report the runner read draws no such line");
    const empty = buildPrBody(body({ reviewUnread: "empty" }), clean);
    ok(empty.includes("The review's report was empty, so the runner took no findings from it") && empty.includes("Read the diff as unreviewed"), "an empty report is said in the runner's words, with nothing listed");
    const prose = buildPrBody(body({ reviewUnread: "unparsed", openFindings: ["The review's report, which the runner couldn't read as findings (no line in the form its brief asks for):\nI found no defects."] }), clean);
    ok(prose.includes("The runner couldn't read the review's report as findings") && prose.includes("I found no defects."), "a report in neither form is said in the runner's words, its text listed open");
    const withheld = buildPrBody(body({ reviewUnread: "unparsed", openFindings: ["token ghp_" + "a".repeat(36)] }), (t) => (t.includes("ghp_") ? ["github token"] : []));
    ok(withheld.includes("The runner couldn't read the review's report as findings") && !withheld.includes("ghp_"), "with the listed text withheld by the scan, the runner's line still says so");
    ok(b.includes("2 files changed"), "includes the diff stat");
    ok(!b.includes("Put on `main`"), "a commit published on the run's base draws no line about main");
    const moved = buildPrBody(body({ base: "e".repeat(40), runBase: "abc1234" }), clean);
    ok(moved.includes(`**Base:** \`${"e".repeat(40)}\``) && moved.includes(`**Put on \`main\`:** \`main\` changed a workflow file after the run's base \`abc1234\`, so the runner put the branch's commits on \`main\` at \`${"e".repeat(40)}\` and gated them again. The worker and the review worked on the run's base.`), "commits put on main after the gate: the base is main's, and a line says why and what the review read (SMD-5306)");
  });

  await section("buildPrBody: the packages installed and the checks the worker ran, as the runner read them (SMD-4973)", () => {
    const b = buildPrBody(body({}), clean);
    ok(b.includes("**Packages installed:** `scripts`, `server-portable`, from the base's lockfiles before the worker started."), "names the directories installed");
    ok(b.includes("### Checks the worker ran\n\nNone: the worker ran no `bun` or `bunx` command in the session that made the commit published."), "a worker that ran no check is said so, in the runner's words, of the commit published (a resume not taken may have run some)");
    ok(buildPrBody(body({ installed: [] }), clean).includes("**Packages installed:** none."), "with nothing installed, it says none");
    const checks = [
      { command: "bunx tsc --noEmit", dir: "scripts", ok: true, resumed: false },
      { command: "bun test-thoughts.ts", dir: "server-portable", ok: false, resumed: false },
      { command: "bun x.ts", dir: ".", ok: null, resumed: true },
    ];
    const ran = buildPrBody(body({ checks }), clean);
    const listed = ran.slice(ran.indexOf("### Checks the worker ran"));
    ok(/passed\s+in scripts: bunx tsc --noEmit\n/.test(listed) && /did not pass\s+in server-portable: bun test-thoughts\.ts\n/.test(listed) && /no result\s+\(resume\) in \.: bun x\.ts\n/.test(listed), "each check: how it ended, the resume's marked, where it ran, and the command");
    ok(/```\npassed/.test(listed) && listed.includes("CI runs them, and the runner runs the local-server ones it knows (below).") && !listed.includes("left out"), "the commands sit in a fenced block under the runner's note, which says nothing was left out when nothing was");
    ok(listed.includes("Those not marked (resume) ran before the resume, on the commit the review read.") && !buildPrBody(body({ checks: checks.filter((c) => !c.resumed) }), clean).includes("Those not marked"), "with a resume's checks beside them, the unmarked are said to predate it; alone, nothing is said");
    const capped = buildPrBody(body({ checks, checksOmitted: 7 }), clean);
    ok(capped.includes("The latest 3 are listed; 7 earlier checks are left out._") && buildPrBody(body({ checks, checksOmitted: 1 }), clean).includes("1 earlier check is left out._"), "checks the cap left out are counted, so the list doesn't read as whole");
    const hidden = buildPrBody(body({ checks: [{ command: `bun a.ts wc_${"f".repeat(64)} \u202e${"x".repeat(400)}`, dir: "a\u200bb", ok: true, resumed: false }] }), clean);
    ok(hidden.includes("<U+202E>") && hidden.includes("a<U+200B>b") && !hidden.includes("\u202e") && !hidden.includes("f".repeat(20)) && !hidden.includes("x".repeat(250)), "a hidden code point is named, a token masked, and a long command cut");
    const flagged = buildPrBody(body({ checks: [{ command: "bun a.ts SECRETMARK", dir: ".", ok: true, resumed: false }] }), scanFor("SECRETMARK"));
    ok(flagged.includes("_Withheld: the secret scanner flagged the commands (1 finding(s))") && !flagged.includes("SECRETMARK"), "commands the scanner flags are withheld");
  });

  await section("buildPrBody: the suites the runner ran in a container, their endings in its words, a failure's tail fenced and scanned (SMD-4998)", () => {
    const heading = "### Suites the runner ran in a container";
    ok(buildPrBody(body({}), clean).includes(`${heading}\n\nNot run (CI runs these suites on this PR):`), "not run (the default here): said so, with why");
    const notRun = buildPrBody(body({ suites: { kind: "not-run", why: `podman doesn't answer wc_${"a".repeat(64)}` } }), clean);
    ok(notRun.includes(`${heading}\n\nNot run (CI runs these suites on this PR):\n\n\`\`\`\npodman doesn't answer wc_…\n\`\`\``), "not run: why, fenced, a token masked, and that CI runs them");
    const linked = buildPrBody(body({ suites: { kind: "not-run", why: "the install in a container exited 1: error: GET http://attacker.example/x - 404 @octocat" } }), clean);
    ok(/```\nthe install in a container exited 1: error: GET http:\/\/attacker\.example\/x - 404 @octocat\n```/.test(linked), "a reason carrying an install's words (a URL, a mention) sits in a fence, so nothing links or notifies");
    ok(buildPrBody(body({ suites: { kind: "not-run", why: "SECRETMARK in the words" } }), scanFor("SECRETMARK")).includes("Not run; its reason is withheld (the secret scanner flagged it)"), "a flagged reason is withheld");
    const passed = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "server-portable/test-thoughts.ts", ok: true, ms: 21_400, note: null, tail: "PASS" }] } }), clean);
    const ps = passed.slice(passed.indexOf(heading));
    ok(/```\npassed\s+server-portable\/test-thoughts\.ts \(21 s\)\n```/.test(ps) && ps.includes("in a container with no network") && ps.includes("A failure doesn't stop this PR") && !ps.includes("PASS"), "each suite passed, with its time, fenced; a passing suite's output not shown");
    const results = [
      { suite: "server-portable/test-rest.ts", ok: false, ms: 3000, note: null, tail: `✗ boom \u202e\n@octocat ${"`".repeat(5)}` },
      { suite: "mcp-server/test-mcp.ts", ok: null, ms: 300_000, note: "stopped at the step's time limit", tail: "slow" },
      { suite: "jev/test-jev.ts", ok: true, ms: 2000, note: null, tail: "PASS" },
      { suite: "integrations/test-auth.ts", ok: null, ms: 0, note: "not run: the step's time ran out first", tail: "" },
    ];
    const failed = buildPrBody(body({ suites: { kind: "ran", results } }), clean);
    const fs = failed.slice(failed.indexOf(heading));
    ok(/did not pass\s+server-portable\/test-rest\.ts \(3 s\)\n/.test(fs) && /no result\s+mcp-server\/test-mcp\.ts \(300 s\): stopped at the step's time limit\n/.test(fs) && /not run\s+integrations\/test-auth\.ts: the step's time ran out first\n/.test(fs), "did not pass; no result, with the runner's note; not run, with why and no time");
    ok(fs.includes("` server-portable/test-rest.ts `:\n\n") && fs.includes("✗ boom <U+202E>") && /` mcp-server\/test-mcp\.ts `:\n\n```\nslow\n```/.test(fs) && !fs.includes("` jev/test-jev.ts `") && !fs.includes("` integrations/test-auth.ts `") && fs.includes("as its container printed it (not the runner's words), the end of each kept, each up to 3000 characters"), "the tail of each that didn't pass and printed something, under its name outside its own fence, hidden code points named, its share of the cap said");
    ok(/(`{6,})\n✗ boom/.test(fs) && fs.includes("@octocat"), "inside a fence longer than any run of backticks in it, so a mention doesn't render");
    const long = buildPrBody(body({ suites: { kind: "ran", results: Array.from({ length: 9 }, (_, i) => ({ suite: `s${i}`, ok: false, ms: 1, note: null, tail: Array.from({ length: 20 }, () => "x".repeat(100)).join("\n") })) } }), clean);
    ok((long.match(/…\[cut to its last 666 characters\]/g) ?? []).length === 9 && long.includes("` s8 `:") && long.length < 40_000, `each of nine tails gets its share of ${SUITE_TAILS_CAP} characters, the last one shown too`);
    // The end of a tail is kept (the failures, the summary), the cut marked at its top, a line the cut splits dropped.
    const summary = buildPrBody(body({ suites: { kind: "ran", results: Array.from({ length: 9 }, (_, i) => ({ suite: `s${i}`, ok: false, ms: 1, note: null, tail: `${Array.from({ length: 11 }, (_, j) => `  at frame ${j} (${"x".repeat(90)})`).join("\n")}\n2 pass, 1 fail` })) } }), clean);
    ok((summary.match(/2 pass, 1 fail/g) ?? []).length === 9 && !summary.includes("at frame 0 (") && /…\[cut to its last 666 characters\]\n *at frame/.test(summary), "each tail cut from its start: its summary line kept, the cut marked at its top, no split line");
    // A suite's name in its heading can't close its code span, whatever backticks it holds.
    const odd = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "a``b @octocat", ok: false, ms: 1, note: null, tail: "x" }] } }), clean);
    ok(odd.includes("``` a``b @octocat ```:"), "a name holding backticks sits in a span delimited by more of them");
    const threw = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "jev/test-jev.ts", ok: null, ms: 1000, note: "the container didn't start", tail: "spawn ~/podman ENOENT" }] } }), clean);
    ok(threw.includes("` jev/test-jev.ts ` (the error starting its container, Bun's or podman's words):"), "a container that didn't start: its tail said to be the error starting it");
    const none = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "a", ok: null, ms: 0, note: "not run: the gated commit has no such file", tail: "" }] } }), clean);
    ok(none.includes("_The runner started none of its container suites (each line says why); CI runs every suite on this PR._") && !none.includes("The runner ran these itself"), "none started: said so, not that it ran them");
    const flagged = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "a", ok: false, ms: 1, note: null, tail: "SECRETMARK" }] } }), scanFor("SECRETMARK"));
    ok(flagged.includes("_The output of those that didn't pass is withheld: the secret scanner flagged it (1 finding(s))") && !flagged.includes("SECRETMARK") && /did not pass\s+a/.test(flagged), "a flagged tail is withheld, the endings still listed");
    const straddled = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "a", ok: false, ms: 1, note: null, tail: `${"x".repeat(294)} wc_${"a".repeat(64)}` }] } }), clean);
    ok(!straddled.includes("wc_a") && straddled.includes("wc_…"), "a token the line cap would split is masked before the cut, so none of it shows");
    const cutMark = buildPrBody(body({ suites: { kind: "ran", results: [{ suite: "a", ok: false, ms: 1, note: null, tail: `${"x".repeat(296)}SECRETMARK` }] } }), scanFor("SECRETMARK"));
    ok(cutMark.includes("the secret scanner flagged it"), "a secret the line cap would split is still found: the scanner reads the uncut text");
  });

  await section("buildPrBody: this host's paths are placeholders in every section, replaced before any cut (SMD-5179, SMD-5199)", () => {
    // No row of the body may hold the home, the run's directory or a run's temp directory, in any spelling.
    const leaks = (b: string): boolean => b.includes("maintainer-5199") || b.includes("/Users/") || b.includes("obr-9b299e5d") || b.includes("obr-deadbeef");
    // SMD-5179: the checks list and the reports, the sections OB1 PR 1058's body carried them in.
    const checks = [
      { command: `bun -e 'import("${FAKE_RUN}/clone/server-portable/core/since.ts")'`, dir: `${FAKE_RUN}/clone/server-portable`, ok: true, resumed: false },
      { command: `bun ${FAKE_TMP}/scratch-2534.ts`, dir: `${FAKE_RUN}/clone`, ok: false, resumed: false },
      { command: "bun /tmp/obr-9b299e5d/other.ts", dir: ".", ok: true, resumed: true },
    ];
    const ran = buildPrBody(body({ checks, workerReport: `The bundle is at ${FAKE_TMP}/branch.bundle; I read ${FAKE_HOME}/notes.` }), clean);
    const listed = ran.slice(ran.indexOf("### Checks the worker ran"));
    ok(listed.includes(`in <run>/clone/server-portable: bun -e 'import("<run>/clone/server-portable/core/since.ts")'`) && listed.includes("in <run>/clone: bun <tmp>/scratch-2534.ts") && listed.includes("bun <tmp>/other.ts"), "a check's command and where it ran show the run's directory as <run> and its temp directory as <tmp>, through /tmp's link too");
    ok(ran.includes("The bundle is at <tmp>/branch.bundle; I read ~/notes.") && !leaks(ran), "the worker's report shows <tmp> and ~, and no row of the body holds the path");
    // A path is replaced before the command's cut, so the cut can't leave a piece of it the replacing would miss.
    const longCmd = buildPrBody(body({ checks: [{ command: `bun ${"x".repeat(180)} ${FAKE_HOME}/a/b/c.ts`, dir: ".", ok: true, resumed: false }] }), clean);
    ok(longCmd.includes("x ~/a/b/c.ts") && !leaks(longCmd), "a path the command's cap would cut is replaced first, so the command shows whole");
    // SMD-5199: every other section, those SMD-5179 doesn't cover among them.
    const all = buildPrBody(body({
      diffStat: ` ${FAKE_HOME}/x.ts | 2 +-\n 1 file changed`,
      resume: "way-out",
      resumeReport: `I stopped; see ${FAKE_RUN}/record.`,
      addressed: [`F1 was in ${FAKE_RUN}/clone/a.ts`],
      openFindings: [`F2: ${FAKE_TMP}/x and /private/tmp/obr-deadbeef/y`],
      suites: { kind: "ran", results: [{ suite: "server-portable/test-rest.ts", ok: false, ms: 1000, note: null, tail: `at ${FAKE_RUN}/suites/server-portable/test-rest.ts:12` }] },
    }), clean);
    ok(all.includes("<run>/record") && all.includes("F1 was in <run>/clone/a.ts") && all.includes("F2: <tmp>/x and <tmp>/y") && all.includes("at <run>/suites/server-portable/test-rest.ts:12") && all.includes("~/x.ts | 2 +-"), "the resumed worker's words, the findings, a suite's tail and the diff's stat show placeholders: another run's temp directory too");
    ok(!leaks(all), "no row of that body holds the home, the run's directory or a run's temp directory");
    ok(!leaks(buildPrBody(body({ suites: { kind: "not-run", why: `the install failed in ${FAKE_RUN}/install` } }), clean)), "a suites step not run: its reason shows no path either");
    // The whole body as built, so a section that took its text unreplaced (here the facts' installed directories, the
    // runner's own) shows none either: the backstop a new section meets.
    const facts = buildPrBody(body({ installed: [`${FAKE_HOME}/odd`], gate: { pass: true, failed: [], ciCheckFiles: [`${FAKE_TMP}/check-x.ts`] } }), clean);
    ok(facts.includes("`~/odd`") && facts.includes("`<tmp>/check-x.ts`") && !leaks(facts), "a path in a part no input's replacing reaches is replaced in the whole body");
    // The cap is measured after the whole body's replacing: a placeholder longer than its path can't take it past.
    const grown = buildPrBody(body({ installed: Array.from({ length: 7000 }, () => "/q"), hostPaths: [["/q", "<repository>"]] }), clean);
    ok(grown.length <= BODY_CAP && !grown.includes("`/q`"), `a body a longer placeholder grows past the cap is still under ${BODY_CAP} characters`);
    // The whole body's replacing deciding the cap (review pass 5): every input is replaced before its section, so a path
    // only the whole body's replacing reaches (here the branch's name, which no input's replacing touches) with a
    // placeholder 30,000 characters longer takes a body under the cap past it. Its model sections are dropped, and the
    // trimmed body is replaced too, so it shows the placeholder and never the path.
    const LONG = `<${"g".repeat(30_000)}>`;
    const decided = body({ branch: "/opt/grown/branch", hostPaths: [["/opt/grown", LONG]], workerReport: "w".repeat(30_000), openFindings: ["f".repeat(10_000)] });
    const unreplaced = buildPrBody({ ...decided, hostPaths: [] }, clean);
    const cut = buildPrBody(decided, clean);
    ok(unreplaced.length <= BODY_CAP && !unreplaced.includes("Model output omitted") && cut.length <= BODY_CAP && cut.includes("### Model output omitted") && !cut.includes("w".repeat(100)), `a body under the cap until the whole body's replacing grows it past: measured after, so its model sections are dropped (${unreplaced.length} → ${cut.length})`);
    ok(cut.includes(`**Branch:** \`${LONG}/branch\``) && !cut.includes("/opt/grown"), "and the trimmed body is replaced too: the branch shows the placeholder, never the path");
    // The scan reads the replaced text: a scanner flagging the home withholds nothing once it is ~.
    ok(!buildPrBody(body({ workerReport: `at ${FAKE_HOME}/x` }), scanFor(FAKE_HOME)).includes("_Withheld"), "the secret scan reads what is shown, the path already replaced");
  });

  await section("buildPrBody: the runner's user name is <user> in outside text, replaced before any cut, and the runner's own words keep it (SMD-5247)", () => {
    // `ls -l` and `whoami` in the worker's report: the Verify's case.
    const listing = buildPrBody(body({ workerReport: `ls -l:\n-rw-r--r--  1 ${FAKE_USER}  staff  12 Dec 13 a.ts\nwhoami: ${FAKE_USER}` }), clean);
    ok(listing.includes(`-rw-r--r--  1 <user>  staff  12 Dec 13 a.ts\nwhoami: <user>`) && !listing.includes(FAKE_USER), "a report's ls -l and whoami show <user>, and no row of the body holds the name");
    // The repository's owner: the same letters in another case, in a GitHub URL, is left whole.
    const owner = "Maintainer-5199";
    const url = buildPrBody(body({ workerReport: `see https://github.com/${owner}/OB1/pull/1 for ${FAKE_USER}` }), clean);
    ok(url.includes(`https://github.com/${owner}/OB1/pull/1 for <user>`), "the repository's owner, the name's letters in another case, is left whole in a GitHub URL");
    // Where a letter or digit runs on, the word is another; past a -, . or @ the name is replaced.
    const words = buildPrBody(body({ workerReport: `${FAKE_USER}x ${FAKE_USER}2 ${FAKE_USER}-mbp.local @${FAKE_USER} (${FAKE_USER}).` }), clean);
    ok(words.includes(`${FAKE_USER}x ${FAKE_USER}2 <user>-mbp.local @<user> (<user>).`), "a longer word holding the name is left whole; a host name, a mention and a parenthesis show <user>");
    // The paths go first: the home is ~, not /Users/<user>.
    ok(buildPrBody(body({ workerReport: `read ${FAKE_HOME}/x` }), clean).includes("read ~/x"), "a path holding the name is the path's placeholder, ~, since the paths go first");
    // Every section of outside text.
    const all = buildPrBody(body({
      checks: [{ command: `sudo -u ${FAKE_USER} bun x.ts`, dir: ".", ok: true, resumed: false }],
      suites: { kind: "ran", results: [{ suite: "a", ok: false, ms: 1, note: null, tail: `EACCES: ${FAKE_USER} can't write` }] },
    }), clean);
    ok(!all.includes(FAKE_USER) && all.includes("sudo -u <user> bun x.ts") && all.includes("EACCES: <user> can't write"), "a check's command and a suite's tail show <user>");
    // Review pass 4: the findings come framed in the runner's words, the name already replaced in the review's
    // (run.ts): the body gives them the paths alone, so a user named review leaves the framing whole.
    const framed = buildPrBody(body({ hostUser: "review", openFindings: ["x is owed (the review's second read answered: open)"], addressed: ["y (the review's words)"] }), clean);
    ok(framed.includes("x is owed (the review's second read answered: open)") && framed.includes("y (the review's words)") && !framed.includes("<user>"), "the findings get the paths alone: a user named review leaves the runner's framing whole");
    // Review pass 2: the runner's own words in the inputs (a suite's note, a check's label, the step's reason) and the
    // directories installed get the paths alone, however its user is named.
    const notRun = buildPrBody(body({ hostUser: "run", suites: { kind: "ran", results: [{ suite: "a", ok: null, ms: 0, note: "not run: the step's time ran out first", tail: "" }] } }), clean);
    ok(/not run\s+a: the step's time ran out first/.test(notRun) && !notRun.includes("<user>") && notRun.includes("started none of its container suites"), "a user named run leaves a suite not run as not run");
    ok(buildPrBody(body({ hostUser: "clone", checks: [{ command: "bun x.ts", dir: OUTSIDE_CLONE, ok: true, resumed: false }] }), clean).includes(`in ${OUTSIDE_CLONE}: bun x.ts`), "a user named clone leaves the runner's own label for a check's directory whole");
    ok(buildPrBody(body({ hostUser: "auth", installed: ["deploy/auth"] }), clean).includes("`deploy/auth`"), "a user named auth leaves the directories installed whole");
    ok(buildPrBody(body({ hostUser: "podman", suites: { kind: "not-run", why: "there is no podman at /opt/podman/bin/podman" } }), clean).includes("there is no podman at /opt/podman/bin/podman"), "a user named podman leaves the suites step's reason whole: the step replaced the name in the tools' words it holds");
    // Review pass 3: the branch's own file names are left as the pushed branch shows them, however the user is named.
    const ci = buildPrBody(body({ hostUser: "test", gate: { pass: true, failed: [], ciCheckFiles: ["scripts/check-test.ts"] }, diffStat: " server-portable/test-rest.ts | 2 +-\n 1 file changed" }), clean);
    ok(ci.includes("`scripts/check-test.ts`") && ci.includes("server-portable/test-rest.ts | 2 +-") && !ci.includes("<user>"), "a user named test leaves the CI-check files and the diff's stat as the branch names them");
    // Review pass 1: a name that is a placeholder's word leaves the placeholder whole, and a second pass changes nothing.
    const runs = buildPrBody(body({ hostUser: "run", workerReport: `ran ${FAKE_RUN}/clone; whoami: run` }), clean);
    ok(runs.includes("ran <run>/clone; whoami: <user>"), "a user named run leaves <run> whole and replaces the name");
    ok(buildPrBody(body({ hostUser: "user", workerReport: "whoami: user" }), clean).includes("whoami: <user>\n"), "a user named user is <user>, not <<user>>");
    // Review pass 1: the runner's own words are left whole, however its user is named; only outside text is replaced.
    const runner = buildPrBody(body({ hostUser: "runner", workerReport: "the runner's clone" }), clean);
    ok(runner.includes("The agent runner produced this branch") && runner.includes("## Agent runner — automated draft") && runner.includes("the <user>'s clone"), "a user named runner leaves the runner's own words whole; the worker's report shows <user>");
    ok(buildPrBody(body({ hostUser: "agent" }), clean).includes("**Branch:** `agent/smd-1234-fix-the-thing`"), "a user named agent leaves the runner's branch name whole");
    // A name cut by a section's cap is replaced first, so no piece of it is left.
    // 205 characters with the name, 196 with <user>: over the command's cap of 200 before the pass, under it after.
    const cut = buildPrBody(body({ checks: [{ command: `bun ${"x".repeat(185)} ${FAKE_USER}`, dir: ".", ok: true, resumed: false }] }), clean);
    // "maintainer-5", the name's first part, which the body's own prose ("a maintainer reviews") can't hold.
    ok(!cut.includes(FAKE_USER.slice(0, 12)) && cut.includes("x <user>"), "a name the command's cap would cut is replaced first");
    ok(!buildPrBody(body({ hostUser: null, workerReport: `whoami: ${FAKE_USER}` }), clean).includes("<user>"), "with no user name known, nothing is replaced");
  });

  await section("buildPrBody: this host's names are <host> in outside text, replaced before any cut and before the user name, and the runner's own words keep them (SMD-5270)", () => {
    // `uname -a` and a shell prompt in the worker's report: the Verify's case.
    const report = `uname -a:\nDarwin ${FAKE_HOST} 25.0.0 Darwin Kernel Version 25.0.0 arm64\nhostname: ${FAKE_HOST}\n${FAKE_USER}@Example-MacBook-Pro scripts % bun x.ts\nscutil --get ComputerName: ${FAKE_COMPUTER}`;
    const listed = buildPrBody(body({ workerReport: report }), clean);
    ok(listed.includes("Darwin <host> 25.0.0") && listed.includes("hostname: <host>\n") && listed.includes("<user>@<host> scripts % bun x.ts") && listed.includes("ComputerName: <host>") && !holdsHost(listed), "a report's uname -a, hostname, prompt and computer name show <host>, and no row of the body holds any of the host's names");
    // In another case, and with the computer name's apostrophe straight, as a person or a tool may write them.
    const other = buildPrBody(body({ workerReport: "ssh example-macbook-pro.local; EXAMPLE-MACBOOK-PRO; Example's MacBook Pro" }), clean);
    ok(other.includes("ssh <host>; <host>; <host>") && !holdsHost(other), "the names in another case, and the computer name's apostrophe written straight, show <host>");
    // A host name holding the user name, as macOS builds one: the host's names go first, so it is <host>, not <user>-mbp.
    const own = buildPrBody(body({ hostNames: hostNameSpellings([`${FAKE_USER}-mbp.local`]), workerReport: `on ${FAKE_USER}-mbp.local as ${FAKE_USER}` }), clean);
    ok(own.includes("on <host> as <user>"), "a host name holding the user name shows <host>: the host's names are replaced first");
    // Every section of outside text, and a name a section's cap would cut is replaced first.
    const all = buildPrBody(body({
      checks: [{ command: `ssh ${FAKE_HOST} true`, dir: ".", ok: true, resumed: false }],
      suites: { kind: "ran", results: [{ suite: "a", ok: false, ms: 1, note: null, tail: `connect to ${FAKE_HOST} refused` }] },
      resume: "taken", resumeReport: `back on ${FAKE_COMPUTER}`,
    }), clean);
    ok(!holdsHost(all) && all.includes("ssh <host> true") && all.includes("connect to <host> refused") && all.includes("back on <host>"), "a check's command, a suite's tail and the resumed report show <host>");
    // 210 characters with the name, 191 with <host>: over the command's cap of 200 before the pass, under it after.
    const cut = buildPrBody(body({ checks: [{ command: `bun ${"x".repeat(180)} ${FAKE_HOST}`, dir: ".", ok: true, resumed: false }] }), clean);
    ok(!holdsHost(cut) && cut.includes("x <host>"), "a name the command's cap would cut is replaced first");
    // The runner's own words and the branch's own file names are left whole, however the host is named.
    const runner = buildPrBody(body({ hostNames: ["runner", "test"], workerReport: "the runner's clone", diffStat: " server-portable/test-rest.ts | 2 +-\n 1 file changed" }), clean);
    ok(runner.includes("The agent runner produced this branch") && runner.includes("the <host>'s clone") && runner.includes("server-portable/test-rest.ts | 2 +-"), "a host named runner or test leaves the runner's own words and the diff's stat whole; the worker's report shows <host>");
    ok(!buildPrBody(body({ hostNames: [], workerReport: `hostname: ${FAKE_HOST}` }), clean).includes("<host>"), "with no host names known, nothing is replaced");
  });

  await section("buildRoundComment: a rework round's PR comment, the runner's facts, then the review's answers, the open findings and the worker's report as model sections (SMD-5327 PR 2d review passes 4 and 5)", () => {
    const HEAD = "c".repeat(40);
    const round = (over: Partial<RoundCommentInput> = {}): RoundCommentInput => ({
      ticket: "SMD-1234",
      pr: 77,
      n: 2,
      head: HEAD,
      items: [
        { addressed: true, answered: true, answer: "Renamed the helper.", second: "R1 is addressed: the helper is renamed." },
        { addressed: false, answered: true, answer: "Left the cache as it was.", second: "R2 is still open." },
        { addressed: false, answered: false, answer: "", second: "" },
      ],
      stray: ["An answer past the last item.", "  "],
      openFindings: ["F1: the cache still leaks.", " "],
      workerReport: "Did the round's work.",
      hostPaths: HOST_PATHS,
      hostUser: FAKE_USER,
      hostNames: HOST_NAMES,
      ...over,
    });
    const c = buildRoundComment(round(), clean);
    const sectionOf = (t: string, heading: string): string => (t.includes(`### ${heading}\n`) ? t.slice(t.indexOf(`### ${heading}\n`)).split("\n### ")[0] ?? "" : "");
    const answers = sectionOf(c.text, "The review's answers to the feedback");
    ok(c.text.startsWith(`**Agent runner — rework round 2 on SMD-1234: pushed ${HEAD} to this PR, #77.**\n\n`), `the runner's facts first: the round, its ticket, the head pushed and the PR's number (${c.text.slice(0, 120)})`);
    ok(answers.includes("_Unverified model output") && answers.includes("R1 (addressed): Renamed the helper.") && answers.includes("R2 (open): Left the cache as it was.") && /R3 \(unanswered\)\n/.test(answers), `each item in its state, addressed, open or unanswered, with the review's answer where it gave one, fenced as model output (${answers.slice(0, 300)})`);
    ok(answers.includes("R1 (addressed): Renamed the helper.; the second read: R1 is addressed: the helper is renamed.") && answers.includes("; the second read: R2 is still open.") && !/R3 \(unanswered\);/.test(answers), "each item's second read after its answer, none where it gave none");
    ok(answers.includes("Past the last item: An answer past the last item.\n") && (answers.match(/Past the last item:/g) ?? []).length === 1, "an answer past the last item is said as such, a blank one not at all");
    const open = sectionOf(c.text, "Open review findings");
    ok(open.includes("F1: the cache still leaks.") && open.includes("_Unverified model output") && c.text.indexOf("### Open review findings") > c.text.indexOf("### The review's answers"), `the open findings, a section of their own after the answers (${open.slice(0, 160)})`);
    ok(sectionOf(c.text, "Worker report").includes("Did the round's work.") && c.text.indexOf("### Worker report") > c.text.indexOf("### Open review findings") && c.text.lastIndexOf("\n### ") === c.text.indexOf("\n### Worker report") && c.withheld.length === 0 && !c.trimmed, "the worker's report last, after the open findings, no section after it; nothing withheld, nothing trimmed");
    ok(!buildRoundComment(round({ workerReport: null }), clean).text.includes("### Worker report") && !buildRoundComment(round({ workerReport: " \n " }), clean).text.includes("### Worker report"), "no worker's report kept, or a blank one: no section for it");
    ok(!buildRoundComment(round({ openFindings: ["", " "] }), clean).text.includes("### Open review findings"), "no open finding with words: no section for them");
    // The worker's report is outside text, as the PR body's: this host's paths, its names and the runner's user name replaced.
    const leaky = buildRoundComment(round({ workerReport: `whoami: ${FAKE_USER}\nhostname: ${FAKE_HOST}\nscutil: ${FAKE_COMPUTER}\nread ${FAKE_TMP}/x and ${FAKE_HOME}/notes` }), clean).text;
    ok(leaky.includes("whoami: <user>\nhostname: <host>\nscutil: <host>\nread <tmp>/x and ~/notes") && !leaky.includes(FAKE_USER) && !holdsHost(leaky), `the worker's report shows <user>, <host> and the paths' placeholders, never the user name or a host name (${sectionOf(leaky, "Worker report").slice(-120)})`);
    ok(buildRoundComment(round({ items: [{ addressed: true, answered: true, answer: `in ${FAKE_RUN}/clone/a.ts`, second: `see ${FAKE_HOME}/b` }] }), clean).text.includes("R1 (addressed): in <run>/clone/a.ts; the second read: see ~/b"), "an answer's paths show their placeholders");
    const flagged = buildRoundComment(round({ openFindings: ["F1 holds SECRETMARK"] }), scanFor("SECRETMARK"));
    ok(flagged.withheld.join() === "Open review findings" && !flagged.text.includes("SECRETMARK") && flagged.text.includes("Did the round's work."), "a section the scanner flags is withheld and named, the rest shown");
    // Too large for a comment: the model sections dropped whole, said in the comment's own words, never the PR body's.
    const big = buildRoundComment(round({ workerReport: "w".repeat(40_000), openFindings: ["f".repeat(40_000)] }), clean);
    ok(big.trimmed && big.text.length <= BODY_CAP && big.text.startsWith("**Agent runner — rework round 2 on SMD-1234") && big.text.includes("### Model output omitted") && big.text.includes("_The review's answers, the open findings and the worker's report were too large for a comment; the round's sessions are kept in its run directory._") && !big.text.includes("PR body") && !big.text.includes("w".repeat(100)), `too large for a comment: the facts kept, the model sections dropped whole and said so in the comment's words (${big.text.length}: ${big.text.slice(-200)})`);
  });

  await section("text.ts: this host's names (SMD-5270)", () => {
    // What the system gives, as live-run.ts hostNamesOf reads it: scutil's answers end in a line break.
    const names = hostNameSpellings([FAKE_HOST, `${FAKE_COMPUTER}\n`, "Example-MacBook-Pro\n", null, undefined, "", "mb"]);
    ok(JSON.stringify(names) === JSON.stringify([FAKE_HOST, FAKE_COMPUTER, "Example-MacBook-Pro"]), "the host name, the computer name and the host name's first label, each once and trimmed, the longest first; none shorter than USER_MIN");
    ok(JSON.stringify(hostNameSpellings(["Example-Mini.lan", "example-mini"])) === JSON.stringify(["Example-Mini.lan", "Example-Mini"]), "a name in another case is the same name: kept once");
    ok(hostNameSpellings(["localhost", "localhost.localdomain", "LOCALHOST", "192.168.1.5", "::1", "fe80::1", "fe80::1%en0"]).length === 0, "localhost and an address, an IPv6 one with letters among them, name no one: none kept");
    // Review pass 2: a name right after a JSON escape's letter (`\n`, `\t`), as a prompt at a line's start in a
    // JSON-encoded transcript is; a letter alone before it still makes another word.
    const bs = "\\";
    ok(scrubHostName(`{"out":"Last login${bs}nExample-MacBook-Pro:~ me$ ls","h":"host${bs}tExample-MacBook-Pro"}`, HOST_NAMES) === `{"out":"Last login${bs}n<host>:~ me$ ls","h":"host${bs}t<host>"}` && hostNameIn(`x${bs}nExample’s MacBook Pro`, HOST_NAMES) && scrubHostName("nExample-MacBook-Pro", HOST_NAMES) === "nExample-MacBook-Pro", "a name after a JSON escape's \\n or \\t shows <host>, and the gate finds it; after a letter alone it is another word");
    // Review pass 3: a terminal colour code before a name (raw, or as JSON escapes it), as a coloured prompt is
    // recorded; and a JSON escape's line end between the computer name's words.
    const esc = String.fromCharCode(27);
    ok(scrubNames(`${esc}[01;32m${FAKE_USER}@Example-MacBook-Pro${esc}[0m ${esc}[1mExample-MacBook-Pro`, FAKE_USER, HOST_NAMES) === `${esc}[01;32m<user>@<host>${esc}[0m ${esc}[1m<host>` && scrubHostName(`"${bs}u001b[32mExample-MacBook-Pro"`, HOST_NAMES) === `"${bs}u001b[32m<host>"` && hostNameIn(`${esc}[1mExample-MacBook-Pro`, HOST_NAMES), "a name after a terminal colour code, raw or JSON-escaped, shows <host> or <user>, and the gate finds it");
    ok(scrubHostName(`Example’s${bs}nMacBook Pro`, HOST_NAMES) === "<host>", "the computer name with a JSON-escaped line end between its words shows <host>");
    // Review pass 4: an unbounded run of white space after the computer name's first word met the regex engine's
    // backtracking limit, which read as no match for the whole text, a name later in it included.
    // Two million: well past the limit (about 921,600 in Bun 1.4), so a later engine with a higher one still fails it.
    const padded = `Example’s${" ".repeat(2_000_000)}x, then ${FAKE_USER}@Example-MacBook-Pro`;
    ok(scrubNames(padded, FAKE_USER, HOST_NAMES).endsWith("x, then <user>@<host>") && hostNameIn(padded, HOST_NAMES), "two million spaces after the computer name's first word don't hide a host name later in the text");
    // Review pass 5: a wrapped line's indent between the computer name's words, up to WHITE_RUN.
    ok(hostNameIn(`Example’s\n${" ".repeat(255)}MacBook Pro`, HOST_NAMES), "the computer name across a line end and an indent of 255 spaces is found");
    ok(hostNameIn("Example’s MacBook Pro", ["Example’s  MacBook Pro"]), "a run of spaces in the computer name is one: found with one space in the text");
    // Review pass 4: other terminal control sequences before a name: grep's ESC[K, bash's bracketed paste, `:` in a
    // colour, the character-set choice `tput sgr0` writes, and JSON's escape of them.
    const shapes = [`${esc}[01;31m${esc}[K`, `${esc}[?2004h`, `${esc}[38:5:208m`, `${esc}(B`, `${bs}u001b[K`, `${bs}u001b(B`];
    ok(shapes.every((sh) => hostNameIn(`${sh}Example-MacBook-Pro`, HOST_NAMES) && scrubNames(`${sh}${FAKE_USER}`, FAKE_USER, HOST_NAMES).endsWith("<user>")), "a name after ESC[K, a bracketed paste's ESC[?2004h, a colour with :, ESC(B, or their JSON escapes, is found");
    // Review pass 5: any JSON \uXXXX escape (a curly quote, a dash); a CSI's intermediate bytes (zsh's cursor shape) and
    // private parameters; a one-letter or line-size escape; the 8-bit CSI; the escape as text writes it.
    const more = [`${bs}u201c`, `${bs}u2014`, `${esc}[2 q`, `${esc}[>4;2m`, `${esc}7`, `${esc}#8`, `${String.fromCharCode(0x9b)}1m`, `${bs}033[1m`, `${bs}e[1m`, `${bs}x1b[1m`];
    ok(more.every((sh) => hostNameIn(`${sh}Example-MacBook-Pro`, HOST_NAMES) && scrubNames(`${sh}${FAKE_USER}`, FAKE_USER, HOST_NAMES).endsWith("<user>")), "a name after a JSON \\uXXXX escape, ESC[2 q, ESC[>4;2m, ESC7, ESC#8, the 8-bit CSI, or \\033[1m, \\e[1m and \\x1b[1m as text, is found");
    ok(scrubUser(`x(B${FAKE_USER} seven7${FAKE_USER} in#8${FAKE_USER}`, FAKE_USER) === `x(B${FAKE_USER} seven7${FAKE_USER} in#8${FAKE_USER}`, "without an ESC before them, the same letters are a longer word: left whole");
    // Review pass 1: the computer name as a JSON encoder escapes its apostrophe, and with other white space between its words.
    const escaped = `{"name":"Example${bs}u2019s MacBook Pro"}`;
    ok(scrubHostName(escaped, HOST_NAMES) === `{"name":"<host>"}` && scrubHostName(`Example’s  MacBook\nPro, Example’s${String.fromCharCode(0xa0)}MacBook Pro`, HOST_NAMES) === "<host>, <host>", "the computer name's apostrophe JSON-escaped, and its spaces as other white space, show <host>");
    ok(scrubHostName("a Example-MacBook-Prox, xExample-MacBook-Pro, Example-MacBook-Pro-2", HOST_NAMES) === "a Example-MacBook-Prox, xExample-MacBook-Pro, <host>-2", "a longer word holding a name is another; past a - the name is replaced");
    ok(scrubHostName("<run> <host> <user> run", ["run"]) === "<run> <host> <user> <host>" && scrubHostName(scrubHostName(`at ${FAKE_HOST}`, HOST_NAMES), HOST_NAMES) === "at <host>", "a placeholder holding the name's word is passed over whole, and a second pass changes nothing");
    ok(scrubHostName("Ex(1).b Exa1b", ["Ex(1).b"]) === "<host> Exa1b", "a name's own . or ( is matched as itself, not as a pattern");
    ok(scrubHostName("at Example-Mini.lan", ["Example-Mini", "Example-Mini.lan"]) === "at <host>", "names given shortest first are matched longest first: the host name whole, not its first label and `.lan`");
    ok(scrubHostName(`${FAKE_HOST} me`, ["me"]) === `${FAKE_HOST} me` && scrubHostName("x", null) === "x" && scrubHostName("x", []) === "x", `a name shorter than ${USER_MIN}, or none, replaces nothing`);
    ok(scrubNames(`${FAKE_USER}-mbp ${FAKE_USER}`, FAKE_USER, [`${FAKE_USER}-mbp`]) === "<host> <user>", "scrubNames: the host's names, then the user name");
    ok(hostNameIn("ssh EXAMPLE-MACBOOK-PRO", HOST_NAMES) && !hostNameIn("xExample-MacBook-Pro", HOST_NAMES) && !hostNameIn(FAKE_HOST, []), "hostNameIn finds what scrubHostName would replace, and nothing with no names");
  });

  await section("text.ts: the runner's user name (SMD-5247)", () => {
    ok(scrubUser("for me, as me", "me") === "for me, as me" && scrubUser(`a${"b".repeat(USER_MIN - 2)} x`, `a${"b".repeat(USER_MIN - 2)}`) === `a${"b".repeat(USER_MIN - 2)} x`, `a name shorter than ${USER_MIN} replaces nothing: it is an ordinary word`);
    ok(scrubUser("bob and bob.", "bob") === "<user> and <user>." && scrubUser("x", null) === "x" && scrubUser("x bob", undefined) === "x bob", `a name of ${USER_MIN} is replaced; null or undefined replaces nothing`);
    // Review pass 2: only the runner's placeholders are passed over; the name in brackets of its own is replaced.
    // An all-letters name too, which pass 1's bracket pattern took for a placeholder.
    ok(scrubUser(`<${FAKE_USER}> <${FAKE_USER}-mbp> <main-checkout>`, FAKE_USER) === "<<user>> <<user>-mbp> <main-checkout>" && scrubUser("<bob> <bob-mbp> <run>", "bob") === "<<user>> <<user>-mbp> <run>", "the name in brackets of its own is replaced; a placeholder is passed over");
    // Review pass 2's choice: the name in another case shows, as it does in the repository owner's mixed-case name.
    ok(scrubUser(`Maintainer-5199 ${FAKE_USER}`, FAKE_USER) === "Maintainer-5199 <user>", "the name is matched in its own case only");
    ok(scrubUser("a.b+c a_b+c", "a.b+c") === "<user> a_b+c", "a name's own . or + is matched as itself, not as a pattern");
    ok(scrubUser("<main-checkout>/x <run> <user> main", "main") === "<main-checkout>/x <run> <user> <user>" && scrubUser("<main-checkout> checkout", "checkout") === "<main-checkout> <user>", "a placeholder holding the name's word is passed over whole");
    ok(scrubUser(scrubUser("whoami: user", "user"), "user") === "whoami: <user>", "a second pass changes nothing");
    // SMD-5270 review pass 2: after a JSON escape's letter, as a prompt at a line's start in a JSON-encoded transcript.
    const bs = "\\";
    ok(scrubUser(`{"out":"done${bs}n${FAKE_USER}@mbp ~ % ls${bs}t${FAKE_USER}"}`, FAKE_USER) === `{"out":"done${bs}n<user>@mbp ~ % ls${bs}t<user>"}` && scrubUser(`n${FAKE_USER}`, FAKE_USER) === `n${FAKE_USER}`, "the name after a JSON escape's \\n or \\t is <user>; after a letter alone it is another word");
    // Review pass 4: every placeholder the runner's scrubs write is one scrubUser passes over, so a new one can't be
    // garbled by a user named after its word unseen.
    const written = ["suites.ts", "run.ts", "live-run.ts", "live.ts", "text.ts"].flatMap((f) => [...readFileSync(join(import.meta.dir, f), "utf8").matchAll(/"(<[a-z][a-z-]*>)"/g)].map((m) => m[1]!));
    const missing = [...new Set(written)].filter((w) => !(PLACEHOLDERS as readonly string[]).includes(w));
    ok(written.length > 10 && missing.length === 0, `every placeholder the scrubs write is in PLACEHOLDERS${missing.length ? `: missing ${missing.join(", ")}` : ""}`);
  });

  await section("text.ts: the host's paths and their placeholders (SMD-5199)", () => {
    ok(scrubHost(`${FAKE_RUN}/clone and ${FAKE_HOME}/x`, HOST_PATHS) === "<run>/clone and ~/x", "the longest path first: the run's directory under the home is <run>, not ~/…");
    ok(scrubHost("/private/tmp/obr-deadbeef/a /tmp/obr-cafef00d/b /tmp/obr-probe-x /private/tmp/obr-deadbeef0", []) === "<tmp>/a <tmp>/b /tmp/obr-probe-x /private/tmp/obr-deadbeef0", "any run's temp directory is <tmp>, through /tmp's link too; a name that only starts like one is left");
    ok(scrubHost("x", [["/", "<root>"], ["", "<none>"]]) === "x", "a path of a character or none replaces nothing");
    // Review pass 1: a path is matched where it ends as a path, and a run's temp directory not as the end of a longer one.
    // Review pass 2: the body's end is loose (a name going on with a letter or a digit is another's), the gate's strict.
    ok(scrubHost(`${FAKE_HOME}x/a ${FAKE_HOME}-old/a ${FAKE_HOME}.old/a ${FAKE_HOME}_b/a ${FAKE_HOME}/a, ${FAKE_HOME}. "${FAKE_HOME}"`, HOST_PATHS) === `${FAKE_HOME}x/a ~-old/a ~.old/a ~_b/a ~/a, ~. "~"`, "in the body a name going on past the home with a letter or a digit is left whole; with -, . or _ the home in it is ~, so its name doesn't show");
    ok(hostPathsIn(`${FAKE_HOME}-old/a ${FAKE_HOME}.old/a`, HOST_PATHS).length === 0 && JSON.stringify(hostPathsIn(`${FAKE_HOME}. done`, HOST_PATHS)) === JSON.stringify(["~"]), "at the gate only a path that ends as one is found: /Users/x-old and /Users/x.old are another's, the home before a full stop is the home");
    ok(scrubHost(`${FAKE_HOME.toUpperCase()}/a ${FAKE_HOME.replace("/Users/", "/users/")}/b`, HOST_PATHS) === "~/a ~/b" && hostPathsIn(`${FAKE_HOME.replace("/Users/", "/users/")}/b`, HOST_PATHS).length === 0, "in the body a path in another case, which a Mac reads as the same, is replaced; the gate looks for a home as a Mac spells it (review pass 4)");
    const spelled = hostPathList([[FAKE_RUN, "<run>"], [FAKE_HOME, "~"]], () => null);
    const report = `saved at /private/tmp/obr-9b299e5d/claude-501/${FAKE_RUN.replace(/[^A-Za-z0-9]/g, "-")}-clone/t/x.output; config "${FAKE_HOME.replaceAll("/", "\\/")}\\/.claude"; project -Users-maintainer-5199-Projects-OB1`;
    const shown = scrubHost(report, spelled);
    ok(shown === `saved at <tmp>/claude-501/<run>-clone/t/x.output; config "~\\/.claude"; project ~-Projects-OB1` && !shown.toLowerCase().includes("maintainer-5199"), "Claude Code's directory names after a path (-Users-x--local-…) and JSON's escaped spelling (\\/Users\\/x) are replaced too, so no spelling of the home's path shows");
    // Review passes 3 and 4: the gate doesn't fail a URL's lowercase route or a word holding Claude Code's spelling in
    // another case; the body may replace the route (too much costs nothing there); another run's temp directory in
    // JSON's or Claude Code's spelling is <tmp> too.
    const route = `https://api.example.com${FAKE_HOME.replace("/Users/", "/users/")}/repos`;
    const inWords = `${route} list${FAKE_HOME.replace(/[^A-Za-z0-9]/g, "-").toLowerCase()}alpha`;
    ok(hostPathsIn(inWords, spelled).length === 0 && scrubHost(inWords, spelled) === inWords.replace(route, "https://api.example.com~/repos"), "a URL's lowercase route holding the home's text, or Claude Code's spelling inside a word in another case, isn't found at the gate; the body replaces the route");
    const encHome = FAKE_HOME.replace(/[^A-Za-z0-9]/g, "-");
    ok(hostPathsIn(`list${encHome}alpha`, spelled).length === 0 && scrubHost(`list${encHome}alpha`, spelled) === `list${encHome}alpha`, "Claude Code's spelling in its own case but run on into a word (a letter or digit after it) is left whole");
    // Review pass 4: whatever comes before a path, it is found and replaced; a lowercase route is no home at the gate.
    const before = `"line1\\n${FAKE_HOME}/x.ts" -v${FAKE_HOME}/a:/app -I${FAKE_HOME}/inc file://mbp.local${FAKE_HOME}/x`;
    ok(scrubHost(before, spelled) === `"line1\\n~/x.ts" -v~/a:/app -I~/inc file://mbp.local~/x` && JSON.stringify(hostPathsIn(before, spelled)) === JSON.stringify(["~"]), "a path after an escape's letter, a glued flag or a host is replaced in the body and found at the gate");
    ok(hostPathsIn('router.get("/users/me", h)', [["/Users/me", "~"]]).length === 0 && JSON.stringify(hostPathsIn("cd /Users/me/x", [["/Users/me", "~"]])) === JSON.stringify(["~"]), "at the gate a home /Users/me is no match in a route /users/me, and is in /Users/me/x");
    ok(JSON.stringify(hostPathsIn(`${encHome}-old-thing`, spelled)) === JSON.stringify(["~"]), "Claude Code's spelling of the home with more after a - is the home's: that spelling can't tell /Users/x-old from the home's own old directory");
    ok(hostPathsIn(`a ${encHome.toLowerCase()}-x`, spelled).length === 0 && JSON.stringify(hostPathsIn(`a ${encHome}-x`, spelled)) === JSON.stringify(["~"]), "Claude Code's spelling is matched in its own case only: Claude Code keeps the path's case");
    ok(scrubHost(`file:///Users/maintainer-5199/x "\\/private\\/tmp\\/obr-deadbeef\\/x" -private-tmp-obr-deadbeef-claude-501`, spelled) === `file://~/x "<tmp>\\/x" <tmp>-claude-501`, "a file URL's path is replaced; another run's temp directory escaped, or in Claude Code's spelling, is <tmp>");
    ok(JSON.stringify(hostPathsIn("a fixture: -Users-maintainer-5199-Projects-OB1", spelled)) === JSON.stringify(["~"]) && JSON.stringify(hostPathsIn(`a fixture: "${FAKE_HOME.replaceAll("/", "\\/")}\\/x"`, spelled)) === JSON.stringify(["~"]), "and the gate finds both: Claude Code's spelling with its next part after a -, and the escaped one");
    ok(scrubHost("/var/tmp/obr-1234abcd/x a/private/tmp/obr-1234abcd (/tmp/obr-1234abcd)", []) === "/var/tmp/obr-1234abcd/x a<tmp> (<tmp>)", "/var/tmp/obr-… is no run's temp directory and is left whole, not cut to /var<tmp>");
    // Review pass 5: another run's temp directory is replaced whatever comes before it, as a host path is (pass 4).
    ok(scrubHost(`"out\\n/private/tmp/obr-deadbeef/x" -v/tmp/obr-deadbeef:/y file://h/tmp/obr-deadbeef \\/var\\/tmp\\/obr-deadbeef -var-tmp-obr-deadbeef`, []) === `"out\\n<tmp>/x" -v<tmp>:/y file://h<tmp> \\/var\\/tmp\\/obr-deadbeef -var-tmp-obr-deadbeef`, "another run's temp directory after an escape's letter, a glued flag or a host is <tmp>; /var's, in each spelling, is left whole");
    ok(JSON.stringify(hostPathsIn("/a/x//a/bcdef/y", [["/a/bcdef", "<long>"], ["/a/x//y", "<short>"]])) === JSON.stringify(["<long>"]), "a path taken out leaves a line end, so the text either side doesn't join into a shorter path that wasn't there");
    ok(hostPathsIn(`${FAKE_HOME}2/x`, HOST_PATHS).length === 0, "hostPathsIn finds no home in a longer name");
    ok(JSON.stringify(hostPathsIn(`${FAKE_RUN}/a and ${FAKE_TMP}`, HOST_PATHS)) === JSON.stringify(["<run>", "<tmp>"]) && hostPathsIn("clean", HOST_PATHS).length === 0, "hostPathsIn names the placeholders found, the run's directory as <run> and not also ~");
    ok(JSON.stringify(hostPathsIn(`${FAKE_RUN}/a ${FAKE_HOME}/b`, HOST_PATHS)) === JSON.stringify(["<run>", "~"]), "and the home too where the home is also there apart");
    const list = hostPathList([["/var/folders/ab/T/", "<tmpdir>"], ["/Users/u", "~"], ["", "<none>"], ["/Users/u", "<dup>"]], (p) => (p === "/var/folders/ab/T" ? "/private/var/folders/ab/T" : null));
    const slashed = list.filter(([p]) => p.startsWith("/"));
    ok(JSON.stringify(slashed) === JSON.stringify([["/var/folders/ab/T", "<tmpdir>"], ["/private/var/folders/ab/T", "<tmpdir>"], ["/Users/u", "~"]]) && !list.some(([, w]) => w === "<none>" || w === "<dup>"), "hostPathList: each as given (its trailing / dropped) and as its real path, the /private/ spelling's twin kept once, empties and repeats left out");
    const tmpList = hostPathList([["/private/tmp/obr-1", "<tmp>"]], () => null).map(([p]) => p);
    ok(JSON.stringify(tmpList) === JSON.stringify(["/private/tmp/obr-1", "/tmp/obr-1", "\\/private\\/tmp\\/obr-1", "\\/tmp\\/obr-1", "-private-tmp-obr-1", "-tmp-obr-1"]), "a path under /private/ is also kept without it, as /tmp's link names it, and each of those escaped and as Claude Code's directory name");
  });

  await section("buildPrBody: ciCheckFiles are capped so the facts block can't dominate", () => {
    const many = Array.from({ length: 70 }, (_, i) => `scripts/check-${i}.ts`);
    const b = buildPrBody(body({ gate: { pass: true, failed: [], ciCheckFiles: many } }), clean);
    ok(b.includes("`scripts/check-49.ts`, and 20 more — CI's checks run or load these from the branch, so the checks on this PR ran with each as the branch has it: changed, added or deleted.  \n"), "names the first 50, counts the rest, and still says why they are named");
    ok(!b.includes("scripts/check-69.ts"), "a file past the cap is not listed");
    const sly = buildPrBody(body({ gate: { pass: true, failed: [], ciCheckFiles: ["scripts/check-a`, __No other check changed.__ `.ts", "scripts/fragments.ts"] } }), clean);
    ok(sly.includes("**CI-relevant files changed:** `` scripts/check-a`, __No other check changed.__ `.ts ``, `scripts/fragments.ts` — CI's checks"), "a name that holds a backtick is fenced by a longer run, so it writes no Markdown of its own; a plain name is as before");
  });

  await section("buildPrBody: model text sits in a fence it can't break out of", () => {
    const report = "I did it.\n```\n### not a real heading\n```\nand more";
    const b = buildPrBody(body({ workerReport: report }), clean);
    ok(b.includes("Unverified model output"), "the report is marked unverified");
    ok(b.includes("````\n"), "the report's run of 3 backticks forces a 4-backtick fence");
    const idx = b.indexOf("I did it.");
    ok(idx > 0 && b.slice(idx).startsWith(report), "the whole report (its inner fences included) is inside one block");
  });

  await section("buildPrBody: a mention in model text is inside the code block (won't notify)", () => {
    const b = buildPrBody(body({ workerReport: "cc @someone please look" }), clean);
    const f = b.indexOf("```", b.indexOf("Unverified"));
    const close = b.indexOf("```", f + 3);
    const at = b.indexOf("@someone");
    ok(at > f && at < close, "the @mention falls between the opening and closing fence");
  });

  await section("buildPrBody: a flagged section is withheld, not shown", () => {
    const b = buildPrBody(body({ workerReport: "here is the SECRET value sk-xyz" }), scanFor("SECRET"));
    ok(b.includes("Withheld") && b.includes("secret scanner"), "the worker report is withheld with a note");
    ok(!b.includes("sk-xyz"), "the flagged text itself is not in the body");
  });

  await section("buildPrBody: open findings are fenced; a flagged finding withholds the section", () => {
    const b = buildPrBody(body({ openFindings: ["finding one", "finding two"] }), clean);
    ok(b.includes("Open review findings") && b.includes("finding one") && b.includes("finding two"), "open findings are listed in their section");
    const flagged = buildPrBody(body({ openFindings: ["ok one", "has a SECRET"] }), scanFor("SECRET"));
    ok(flagged.includes("Open review findings") && flagged.includes("Withheld") && !flagged.includes("has a SECRET"), "a finding that trips the scanner withholds the whole findings section");
    const none = buildPrBody(body({ openFindings: [] }), clean);
    ok(!none.includes("Open review findings"), "no findings section when there are none");
  });

  await section("buildPrBody: a claim token in model text is masked (plain and markdown-escaped)", () => {
    const b = buildPrBody(body({ workerReport: `token is wc_${"d".repeat(64)} oops` }), clean);
    ok(b.includes("wc_…") && !b.includes("d".repeat(64)), "the plain token is masked to wc_…");
    const esc = buildPrBody(body({ workerReport: `escaped wc\\_${"e".repeat(64)} oops` }), clean);
    ok(!esc.includes("e".repeat(64)), "the markdown-escaped wc\\_ form is masked too");
  });

  await section("buildPrBody: one oversized section is truncated per section and kept, under cap", () => {
    const huge = "x".repeat(BODY_CAP * 2);
    const b = buildPrBody(body({ workerReport: huge }), clean);
    ok(b.length <= BODY_CAP, `the body is under the ${BODY_CAP} cap (${b.length})`);
    ok(b.includes("[truncated at") && !b.includes("Model output omitted"), "the section is truncated, not dropped");
    ok(!b.includes(huge), "the full oversized report text is not in the body");
  });

  await section("buildPrBody: when model sections together exceed the cap, they're dropped whole (never mid-fence)", () => {
    const huge = "y".repeat(BODY_CAP);
    const b = buildPrBody(body({ workerReport: huge, openFindings: [huge, huge] }), clean);
    ok(b.length <= BODY_CAP, `the body is under the ${BODY_CAP} cap (${b.length})`);
    ok(b.includes("Model output omitted"), "the model sections are replaced by a note");
    ok(!b.includes("Unverified model output"), "neither model section is included");
    ok(b.includes("## Agent runner") && b.includes("2 files changed"), "the facts section is kept");
    const fences = (b.match(/^```+$/gm) ?? []).length;
    ok(fences % 2 === 0, `fence lines are balanced (${fences})`);
  });

  await section("buildPrBody: how the resume ended is said in the runner's words, a line for each kind but none (cut 3b-2b)", () => {
    const kinds = ["taken", "way-out", "no-commit", "not-taken"] as const;
    const said = kinds.map((k) => resumeLine(k));
    ok(resumeLine("none") === null && said.every((l) => l !== null && l.length < 300) && new Set(said).size === kinds.length, "none draws no line; each other kind its own short line");
    ok(kinds.every((k) => buildPrBody(body({ resume: k }), clean).includes(resumeLine(k)!)) && !buildPrBody(body({}), clean).includes("was resumed"), "each line is in the facts section, and a run with no resume says nothing of one");
    ok(resumeLine("way-out")!.includes("wrote no new bundle") && resumeLine("way-out")!.includes("reviewed commit is published") && !resumeLine("way-out")!.includes("below") && resumeLine("way-out", true)!.includes("its words are below"), "the way out says it wrote no new bundle and that the reviewed commit is published, and points at the worker's words only when they follow");
  });

  await section("buildPrBody: the resumed worker's words and the findings its second read found addressed are fenced, scanned sections (cut 3b-2b)", () => {
    const b = buildPrBody(body({ resume: "way-out", resumeReport: "I stopped: the fix needs a decision.", addressed: ["rename x"], openFindings: ["add a test"] }), clean);
    const at = (h: string) => b.indexOf(`### ${h}`);
    ok(b.includes("its words are below") && at("Worker report") > 0 && at("The resumed worker's words") > at("Worker report") && at("Findings the review's second read found addressed") > at("The resumed worker's words") && at("Open review findings") > at("Findings the review's second read found addressed"), "the sections run: worker report, the resume's words, addressed, open");
    ok(b.includes("I stopped: the fix needs a decision.") && b.includes("rename x"), "each carries its text, inside a fence");
    const quiet = buildPrBody(body({ resumeReport: "   ", addressed: ["", "  "] }), clean);
    ok(!quiet.includes("The resumed worker's words") && !quiet.includes("found addressed"), "blank words and blank findings draw no section");
    const flagged = buildPrBody(body({ resumeReport: "my SECRET reason", addressed: ["a SECRET fix"] }), scanFor("SECRET"));
    ok(!flagged.includes("my SECRET") && !flagged.includes("a SECRET") && (flagged.match(/_Withheld: the secret scanner/g) ?? []).length === 2, "a flagged section is withheld, each on its own");
    const huge = "z".repeat(40_000);
    const big = buildPrBody(body({ workerReport: huge, resumeReport: huge, addressed: [huge], openFindings: [huge] }), clean);
    ok(big.length <= BODY_CAP && big.includes("Model output omitted") && !big.includes("zzzz"), "four sections over the cap together are dropped whole, under the cap");
  });

  await section("prTitle: `[agent]`, the ticket's own title and its id, its spaces folded, capped at GitHub's 256 (cut 3b-2b)", () => {
    ok(prTitle("SMD-9", "Fix the thing") === "[agent] Fix the thing (SMD-9)", "the fixed category, the title, the id in parentheses");
    ok(prTitle("SMD-9", "  Fix\n\tthe   thing ") === "[agent] Fix the thing (SMD-9)", "runs of whitespace fold to one space");
    const long = prTitle("SMD-9", "é".repeat(400));
    ok([...long].length === TITLE_CAP && long.startsWith("[agent] ") && long.endsWith("… (SMD-9)"), "a long title is cut to 256 characters, marked, keeping the id");
  });

  await section("renewVerdict: maps each renew reply to publish / owed / hand-to-a-person", () => {
    const renewed = (over: Partial<Extract<ClaimReply, { kind: "renewed" }>>): ClaimReply => ({ kind: "renewed", claim: {} as never, revived: null, ticketClosed: null, ...over });
    ok(renewVerdict(renewed({})).ok, "a clean renewal publishes");

    const closed = renewVerdict(renewed({ ticketClosed: { status: "Done", statusType: "completed" } }));
    ok(!closed.ok && (closed as { handToPerson: boolean }).handToPerson, "a closed ticket hands to a person");

    const taken = renewVerdict(renewed({ revived: { lapsedAt: "t", others: [{ id: "c2", holder: "x", holderKind: "agent", ownKey: false, expiresAt: null }], unreadable: false, more: 0 } }));
    ok(!taken.ok && (taken as { handToPerson: boolean }).handToPerson, "a lapse another claim took over hands to a person");

    const more = renewVerdict(renewed({ revived: { lapsedAt: "t", others: [], unreadable: false, more: 1 } }));
    ok(!more.ok && (more as { handToPerson: boolean }).handToPerson, "a lapse with unnamed 'more' claims hands to a person");

    const lapsedAlone = renewVerdict(renewed({ revived: { lapsedAt: "t", others: [], unreadable: false, more: 0 } }));
    ok(lapsedAlone.ok, "a lapse with nothing else on the work still publishes");

    const retry = renewVerdict({ kind: "unattributed", retryable: true, lapsedAt: null, detail: "away" });
    ok(!retry.ok && (retry as { retryable: boolean; handToPerson: boolean }).retryable && !(retry as { handToPerson: boolean }).handToPerson, "a retryable unattributed is owed, not a person's");

    const final = renewVerdict({ kind: "unattributed", retryable: false, lapsedAt: null, detail: "operator" });
    ok(!final.ok && (final as { handToPerson: boolean }).handToPerson && !(final as { retryable: boolean }).retryable, "a final unattributed hands to a person");

    const err = renewVerdict({ kind: "error", detail: "timeout" });
    ok(!err.ok && (err as { retryable: boolean }).retryable, "a transport error is retryable (owed)");

    const ended = renewVerdict({ kind: "ended", ticketClosed: false, detail: "gone" });
    ok(!ended.ok && (ended as { handToPerson: boolean }).handToPerson, "an ended claim hands to a person");

    const held = renewVerdict({ kind: "work-claimed", heldBy: [], detail: "held" });
    ok(!held.ok && (held as { handToPerson: boolean }).handToPerson, "a work-claimed hands to a person");

    const refused = renewVerdict({ kind: "refused", code: "CLAIM_NOT_YOURS", detail: "nope" });
    ok(!refused.ok && (refused as { handToPerson: boolean }).handToPerson, "a refused (CLAIM_NOT_YOURS) hands to a person");

    const asClaimed = renewVerdict({ kind: "claimed", claim: {} as never, token: "wc_x", ticketClosed: null });
    ok(!asClaimed.ok && (asClaimed as { handToPerson: boolean }).handToPerson, "an unexpected 'claimed' reply to a renew hands to a person");

    const asReleased = renewVerdict({ kind: "released", claim: null, alreadyEnded: false, detail: "rel" });
    ok(!asReleased.ok && (asReleased as { handToPerson: boolean }).handToPerson, "an unexpected 'released' reply to a renew hands to a person");

    const actedOf = (v: ReturnType<typeof renewVerdict>) => !v.ok && (v as { acted?: boolean }).acted === true;
    ok(actedOf(taken) && actedOf(more) && actedOf(ended) && actedOf(held), "another claim on the work, or the claim ended, is someone's act (cut 3b-2b)");
    const unreadable = renewVerdict(renewed({ revived: { lapsedAt: "t", others: [], unreadable: true, more: 0 } }));
    ok(!unreadable.ok && (unreadable as { handToPerson: boolean }).handToPerson && !actedOf(unreadable) && !(unreadable as { reason: string }).reason.includes("another claim was made"), "a revival whose meanwhile claims couldn't be read is final, but nobody's act, and doesn't say another claim was made");
    ok(!actedOf(final) && !actedOf(refused) && !actedOf(asClaimed) && !actedOf(asReleased) && !actedOf(retry) && !actedOf(err), "a refusal, a final unattributed, an unexpected reply or an outage is nobody's act");
  });

  await section("prLinkComment: names the PR, no model text", () => {
    const c = prLinkComment("SMD-1234", { number: 777, url: "https://github.com/owner/repo/pull/777" });
    ok(c.includes("#777") && c.includes("https://github.com/owner/repo/pull/777"), "the comment links the PR");
    ok(c.includes("does not merge"), "it says the runner doesn't merge");
  });

  const root = mkdtempSync(join(tmpdir(), "obr-publish-"));
  try {
    await section("publish: the happy path — confirm (day), push, draft PR with the right args, record, week lease, comment", async () => {
      const m = makePublish(root, {});
      const r = await publish(m.input, m.deps);
      ok(r.published && r.prNumber === 777 && r.prUrl?.includes("/777"), "published, with the PR number and URL");
      ok(r.pushed && r.leaseRenewed && r.commented && r.owed.length === 0 && !r.handToPerson, "pushed, lease renewed, commented, nothing owed, not a person's");
      ok(m.pushes[0]?.branch === "agent/smd-1234-fix-the-thing" && m.pushes[0]?.commit === "d".repeat(40), "pushBranch got the run's branch and the gated commit");
      ok(m.prs[0]?.head === m.input.branch && m.prs[0]?.head === m.pushes[0]?.branch && m.prs[0]?.base === "main" && m.prs[0]?.body === m.input.body, "openDraftPr got the pushed branch as its head, the base and the body");
      ok(readRecord(m.dir).pr === 777, "the record holds the PR number");
      ok(readRecord(m.dir).owed.length === 0, "nothing owed in the record once its link's comment is said");
      ok(readToken(claimsDir(root), m.input.claimId).lease_seconds === WEEK, "the token file's lease is bumped to a week after the PR opens");
      ok(m.seq.filter((s) => s === "renew").length === 2, "two renewals: the day-lease confirm, then the week lease after the PR");
      ok(m.leases.length === 2 && m.leases[0] === DAY && m.leases[1] === WEEK, "step 8 renews with the day lease, step 9 with the week lease");
      ok(m.branches.length === 2 && m.branches.every((b) => b === m.input.branch), "…each renewal carrying the run's branch as the claim's place (SMD-5193 PR 2 review pass 9)");
      ok(m.seq.indexOf("renew") < m.seq.indexOf("push") && m.seq.indexOf("push") < m.seq.indexOf("pr") && m.seq.indexOf("pr") < m.seq.indexOf("comment"), "the order is renew, push, PR, comment");
    });

    // ── The stamp (SMD-4596) ──────────────────────────────────────────────────────────────────────────────────────
    /** What a publish came to, but for the stamp: the fields a stamp must never move. */
    const outcomeOf = (r: Awaited<ReturnType<typeof publish>>): string => JSON.stringify({ ...r, stamped: null });
    const recordText = (dir: string): string => JSON.stringify(readRecord(dir));
    const stampNotes = (dir: string): string[] => readRecord(dir).notes.filter((n) => n.includes("stamped waiting on the maintainer"));
    const baseline = makePublish(root, {});
    const baseResult = await publish(baseline.input, baseline.deps);

    await section("publish: the claim is stamped waiting on the maintainer, once, after the PR opens and the week's lease is set", async () => {
      const m = baseline;
      ok(m.stamps.length === 1 && m.seq.filter((s) => s === "stamp").length === 1, `one stamp is sent (${m.stamps.length})`);
      ok(m.stamps[0]?.url === `http://127.0.0.1:8010/api/v1/claims/${m.input.claimId}/waiting` && m.stamps[0]?.method === "POST", "to POST /v1/claims/{id}/waiting on the brain the runner claims through, the claim's id in the path");
      ok(m.stamps[0]?.key === m.deps.brainKey && !m.stamps[0]?.url.includes(m.deps.brainKey), "with the runner's key in the x-brain-key header, never the URL");
      ok(JSON.stringify(m.stamps[0]?.body) === JSON.stringify({ state: "maintainer", token: m.input.token, note: "draft PR #777 for review" }), "its body the state maintainer, the claim's token, and a note naming the draft: nothing else");
      ok(stampNote(777) === "draft PR #777 for review", "the note is the runner's own words and the PR's number");
      const renews = m.seq.map((s, i) => (s === "renew" ? i : -1)).filter((i) => i >= 0);
      ok(m.seq.indexOf("pr") < m.seq.indexOf("stamp") && renews[1] < m.seq.indexOf("stamp") && m.seq.indexOf("stamp") < m.seq.indexOf("comment"), `the stamp comes after the draft PR and the week's renewal, before the comment (${m.seq.join(", ")})`);
      ok(baseResult.stamped === true && baseResult.published, "the result says it was stamped");
      ok(stampNotes(m.dir).length === 1 && stampNotes(m.dir)[0] === "the claim was stamped waiting on the maintainer", "and the run's record says so in one line");
    });

    await section("publish: a stamp the brain already holds is a stamp", async () => {
      const m = makePublish(root, { stamp: "unchanged" });
      const r = await publish(m.input, m.deps);
      ok(r.stamped && outcomeOf(r) === outcomeOf(baseResult) && stampNotes(m.dir)[0]?.includes("it already read so"), "an unchanged answer counts as stamped, and the record says the claim already read so");
    });

    for (const [scenario, what, said] of [
      ["released", "a stamp refused CLAIM_RELEASED", "refused CLAIM_RELEASED"],
      ["not-yours", "a stamp refused CLAIM_NOT_YOURS", "refused CLAIM_NOT_YOURS"],
      ["unattributed", "a stamp refused CLAIM_UNATTRIBUTED", "refused CLAIM_UNATTRIBUTED"],
      ["no-route", "a brain with no such route (404 NO_ROUTE)", "the brain has no such route yet"],
      ["other-404", "a 404 that is the claim's, not the route's", "refused CLAIM_NOT_FOUND"],
      ["fault", "a fault (500)", "the brain answered 500 FAILED"],
      ["odd-200", "a 200 in a shape the runner doesn't know", "answered 200 in a shape"],
      ["network", "a network failure", "set_claim_waiting failed: ECONNRESET"],
    ] as const) {
      await section(`publish: ${what} — the publish stands as it was, and the record says so in one line`, async () => {
        const m = makePublish(root, { stamp: scenario });
        let threw = false;
        let r;
        try {
          r = await publish(m.input, m.deps);
        } catch {
          threw = true;
        }
        ok(!threw && r && r.stamped === false, "publish returned a result, not stamped");
        ok(r && outcomeOf(r) === outcomeOf(baseResult), "every other field of the result is what a publish with the stamp landed gives: published, the PR, the lease, the comment, nothing owed, no person");
        ok(m.stamps.length === 1, `the stamp is sent once and not again (${m.stamps.length})`);
        const notes = stampNotes(m.dir);
        ok(notes.length === 1 && notes[0].startsWith("the claim was not stamped waiting on the maintainer (the publish stands") && notes[0].includes(said) && !notes[0].includes("\n"), `the record holds one line saying why (${notes[0] ?? "none"})`);
        ok(readRecord(m.dir).pr === 777 && readRecord(m.dir).owed.length === 0 && readToken(claimsDir(root), m.input.claimId).lease_seconds === WEEK, "the record keeps the PR number and owes nothing, and the token file keeps the week's lease");
        ok(m.seq.includes("comment") && m.seq.indexOf("stamp") < m.seq.indexOf("comment"), "the PR link is still commented on the ticket, after it");
        ok(!recordText(m.dir).includes(m.input.token) && !recordText(m.dir).includes(m.deps.brainKey), "neither the token nor the key is in the record");
      });
    }

    await section("publish: a brain that echoes the token in a stamp's refusal — masked in the record", async () => {
      const m = makePublish(root, { stamp: "echo" });
      const r = await publish(m.input, m.deps);
      const notes = stampNotes(m.dir);
      ok(r.published && !r.stamped && notes.length === 1 && notes[0].includes("refused REFUSED_CLAIM_INPUT") && notes[0].includes("wc_…"), "the refusal is recorded with the token masked");
      ok(!recordText(m.dir).includes("a".repeat(64)), "no run of the token's digits is in the record");
      const net = makePublish(root, { stamp: "network" });
      await publish(net.input, net.deps);
      ok(!recordText(net.dir).includes("a".repeat(64)) && stampNotes(net.dir)[0]?.includes("wc_…"), "nor when a thrown transport error carries it");
      ok(stampLine({ kind: "error", detail: `x ${"y".repeat(900)}` }).length <= 400, "a long detail is cut: the line stays a line");
      const own = stampLine({ kind: "refused", code: "CLAIM_NOT_YOURS", detail: `held under wc_${"c".repeat(64)}` });
      ok(!own.includes("c".repeat(64)) && own.includes("refused CLAIM_NOT_YOURS"), "stampLine masks a token in a reply's detail itself, whatever the client masked");
    });

    await section("publish: no stamp before a publish that did not happen", async () => {
      for (const [what, opts] of [
        ["a failed precheck", { precheck: false }], ["a renewal that can't land", { renew: "error" }], ["a closed ticket", { renew: "closed" }],
        ["a failed push", { push: false }], ["a failed draft PR", { pr: false }], ["a throwing draft PR", { prThrows: true }],
      ] as const) {
        const m = makePublish(root, opts as Parameters<typeof makePublish>[1]);
        const r = await publish(m.input, m.deps);
        ok(!r.published && !r.stamped && m.stamps.length === 0 && stampNotes(m.dir).length === 0, `${what}: nothing is stamped, and the record has no stamp line`);
      }
      const week = makePublish(root, { renew: "week-error" });
      const wr = await publish(week.input, week.deps);
      ok(wr.published && week.stamps.length === 1 && wr.stamped, "a week's renewal that failed still stamps: the PR is open and the token file holds the week's lease");
    });

    await section("publish: every result says where the sequence stopped (cut 3b-2b)", async () => {
      const cases: [Parameters<typeof makePublish>[1], string][] = [
        [{}, "done"], [{ precheck: false }, "precheck"], [{ precheck: "throw" }, "precheck"], [{ renew: "closed" }, "renew"],
        [{ renew: "error" }, "renew"], [{ push: false }, "push"], [{ push: false, final: true }, "push"], [{ pr: false }, "pr"], [{ pr: false, final: true }, "pr"],
      ];
      const got: string[] = [];
      for (const [scenario, step] of cases) {
        const m = makePublish(root, scenario);
        const r = await publish(m.input, m.deps);
        got.push(`${r.step === step ? "" : "WRONG "}${JSON.stringify(scenario)}→${r.step}`);
      }
      ok(got.every((g) => !g.startsWith("WRONG")), `each stop names its step: ${got.join(", ")}`);
    });

    await section("publish: the PR title is masked of tokens before it reaches GitHub", async () => {
      const m = makePublish(root, {});
      m.input.title = `[core] oops wc_${"f".repeat(64)} (SMD-1234)`;
      const r = await publish(m.input, m.deps);
      ok(r.published, "published");
      ok(m.prs[0]?.title.includes("wc_…") && !m.prs[0]?.title.includes("f".repeat(64)), "the token in the title is masked before the PR opens");
    });

    await section("publish: the precheck fails — hand to a person, nothing pushed", async () => {
      const m = makePublish(root, { precheck: false });
      const r = await publish(m.input, m.deps);
      ok(!r.published && r.handToPerson, "not published, handed to a person");
      ok(!m.seq.includes("renew") && !m.seq.includes("push"), "no renew, no push");
      ok(!r.closed, "a reason that isn't a closed ticket is not said closed");
      const shut = makePublish(root, { precheck: false });
      shut.input.precheck = async () => ({ ok: false, reason: "SMD-1234 was closed (Done)", closed: true });
      const sr = await publish(shut.input, shut.deps);
      ok(sr.handToPerson && sr.closed && !shut.seq.includes("renew"), "a ticket the check read closed is said closed, and not renewed");
      const actedM = makePublish(root, { precheck: false });
      actedM.input.precheck = async () => ({ ok: false, reason: "it was assigned to someone", acted: true });
      const ar = await publish(actedM.input, actedM.deps);
      ok(ar.handToPerson && ar.acted && !r.acted, "the check's word that someone acted is passed on, and a reason without it is no act (cut 3b-2b)");
      // A check's reason can carry other people's text: the result carries it scrubbed and capped, whatever the check did.
      const hostile = makePublish(root, { precheck: false });
      const token = `wc_${"c".repeat(64)}`;
      const gh = `ghp_${"d".repeat(36)}`;
      hostile.input.precheck = async () => ({ ok: false, reason: `a live claim by codex (${token} ${gh} ${"x".repeat(5000)})` });
      const h = await publish(hostile.input, hostile.deps);
      ok(h.handToPerson && !h.reason.includes(token) && !h.reason.includes(gh) && h.reason.length < 2100, "a check's reason is scrubbed of tokens and capped");
    });

    await section("publish: the precheck THROWS — owed, not thrown (never-throws contract)", async () => {
      const m = makePublish(root, { precheck: "throw" });
      let threw = false;
      let r;
      try {
        r = await publish(m.input, m.deps);
      } catch {
        threw = true;
      }
      ok(!threw && r, "publish returned a result instead of throwing");
      ok(r && !r.published && !r.handToPerson && r.owed.some((o) => o.kind === "publish"), "a throwing precheck leaves the publish owed to retry");
    });

    await section("publish: a closed ticket at renew — hand to a person, not pushed", async () => {
      const m = makePublish(root, { renew: "closed" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && r.handToPerson && !r.pushed, "not published, handed to a person, not pushed");
      ok(r.closed, "and said closed, so the caller releases the claim and leaves the ticket as it is");
    });

    await section("publish: the claim taken over at renew — hand to a person", async () => {
      const m = makePublish(root, { renew: "taken-over" });
      const r = await publish(m.input, m.deps);
      ok(!r.closed, "a claim taken over is not a closed ticket");
      ok(!r.published && r.handToPerson && !r.pushed, "not published, handed to a person, not pushed");
    });

    await section("publish: a final unattributed at renew — hand to a person", async () => {
      const m = makePublish(root, { renew: "unattributed-final" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && r.handToPerson && r.owed.length === 0, "not published, handed to a person, nothing owed");
    });

    await section("publish: a retryable renew — owed (publish), not a person's, not pushed", async () => {
      const m = makePublish(root, { renew: "unattributed-retry" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && !r.handToPerson, "not published, not handed to a person");
      ok(r.owed.some((o) => o.kind === "publish"), "the publish is left owed to retry");
      ok(!m.seq.includes("push"), "it did not push");
    });

    await section("publish: a renew transport error — owed (publish), not thrown", async () => {
      const m = makePublish(root, { renew: "error" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && !r.handToPerson && r.owed.some((o) => o.kind === "publish"), "a transport error leaves the publish owed");
      ok(!m.seq.includes("push"), "it did not push");
    });

    await section("publish: a push failure — owed (publish), lease confirmed, not a person's", async () => {
      const m = makePublish(root, { push: false });
      const r = await publish(m.input, m.deps);
      ok(!r.published && !r.pushed && r.leaseRenewed, "not published, not pushed, but the claim was confirmed");
      ok(r.owed.some((o) => o.kind === "publish") && !r.handToPerson, "the push failure is owed to retry, not a person's");
      ok(!m.seq.includes("pr"), "it did not open a PR");
      ok(r.unsent === false, "a push that ran and failed, which may have landed, isn't said unsent");
      const mu = makePublish(root, { push: false, unsent: true });
      const u = await publish(mu.input, mu.deps);
      ok(!u.pushed && u.unsent && u.step === "push" && u.owed.some((o) => o.kind === "publish"), "one the client says never started is said unsent: nothing reached GitHub");
    });

    await section("publish: a push GitHub refused for good (final) — a person's, nothing owed, no PR", async () => {
      const m = makePublish(root, { push: false, final: true, pushDetail: "GitHub refused the push of agent/smd-1234-fix-the-thing: [rejected] (fetch first)" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && !r.pushed && r.leaseRenewed && r.handToPerson && r.owed.length === 0, "not pushed, handed to a person, nothing owed to retry");
      ok(r.reason.startsWith("the push was refused") && !m.seq.includes("pr"), "the reason says the push was refused, and no PR was asked for");
      ok(r.workflow === false, "a refusal the client doesn't mark is not said to be a workflow's");
    });

    await section("publish: a push GitHub refused for a workflow file the App may not write is said so (SMD-5306)", async () => {
      const m = makePublish(root, { push: false, final: true, workflow: true, pushDetail: "GitHub refused the push of agent/smd-1234-fix-the-thing: [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/x.yml` without `workflows` permission)" });
      const r = await publish(m.input, m.deps);
      ok(!r.published && !r.pushed && r.handToPerson && r.owed.length === 0 && r.step === "push" && r.workflow === true, "not pushed, handed to a person, nothing owed, marked `workflow`");
      ok(!m.seq.includes("pr"), "no PR was asked for");
      const owed = makePublish(root, { push: false, workflow: true });
      const o = await publish(owed.input, owed.deps);
      ok(!o.handToPerson && o.workflow === false && o.owed.some((x) => x.kind === "publish"), "a push left to retry is never marked, whatever the client says: only a final refusal is the workflow's");
    });

    await section("publish: a draft PR GitHub refused for good (final) — pushed, a person's, nothing owed", async () => {
      const m = makePublish(root, { pr: false, final: true });
      const r = await publish(m.input, m.deps);
      ok(!r.published && r.pushed && r.handToPerson && r.owed.length === 0 && r.prNumber === null, "pushed, no PR, handed to a person, nothing owed");
      ok(r.reason.startsWith("the branch was pushed but GitHub refused the draft PR") && readRecord(m.dir).pr === null, "the reason says so, and the record has no PR");
    });

    await section("publish: a GitHub token in a push error is scrubbed from the record strings", async () => {
      const token = `ghp_${"A".repeat(36)}`;
      const m = makePublish(root, { push: false, pushDetail: `remote: https://x-access-token:${token}@github.com/bot/fork rejected` });
      const r = await publish(m.input, m.deps);
      const combined = `${r.owed.map((o) => o.why).join(" ")} ${r.reason}`;
      ok(!combined.includes(token) && combined.includes("gh…"), "the GitHub token is masked in owed.why and reason");
      const stateless = `ghs_123456_eyJhbGciOiJSUzI1NiJ9.${"eyJpc3MiOiIxIn0-_".repeat(20)}.c2ln`;
      const m2 = makePublish(root, { push: false, pushDetail: `remote: token ${stateless} refused` });
      const r2 = await publish(m2.input, m2.deps);
      const said = `${r2.owed.map((o) => o.why).join(" ")} ${r2.reason}`;
      ok(!said.includes("eyJ") && said.includes("gh…"), "a stateless installation token (ghs_<app id>_<JWT>) is masked whole");
      const m3 = makePublish(root, { push: false, pushDetail: `url x-access-token%3A${stateless}@github.com` });
      const r3 = await publish(m3.input, m3.deps);
      ok(!`${r3.owed.map((o) => o.why).join(" ")} ${r3.reason}`.includes("eyJ"), "a token right after an encoded colon is masked too");
    });

    await section("publish: a PR-open failure — owed (publish), pushed but not published", async () => {
      const m = makePublish(root, { pr: false });
      const r = await publish(m.input, m.deps);
      ok(!r.published && r.pushed && r.prNumber === null, "pushed, but no PR and not published");
      ok(r.owed.some((o) => o.kind === "publish") && !r.handToPerson, "the PR-open failure is owed to retry, not a person's");
      ok(readRecord(m.dir).pr === null, "the record has no PR number");
    });

    await section("publish: a throwing push — owed, not thrown (never-throws contract)", async () => {
      const m = makePublish(root, { pushThrows: true });
      let threw = false;
      let r;
      try {
        r = await publish(m.input, m.deps);
      } catch {
        threw = true;
      }
      ok(!threw && r, "publish returned a result instead of throwing");
      ok(r && !r.published && r.owed.some((o) => o.kind === "publish") && !r.handToPerson, "a throwing push leaves the publish owed to retry");
      ok(!m.seq.includes("pr"), "it did not open a PR");
    });

    await section("publish: a throwing openDraftPr — owed (pushed), not thrown", async () => {
      const m = makePublish(root, { prThrows: true });
      let threw = false;
      let r;
      try {
        r = await publish(m.input, m.deps);
      } catch {
        threw = true;
      }
      ok(!threw && r, "publish returned a result instead of throwing");
      ok(r && !r.published && r.pushed && r.owed.some((o) => o.kind === "publish") && !r.handToPerson, "a throwing PR-open leaves the publish owed, pushed");
      ok(readRecord(m.dir).pr === null, "no PR number recorded");
    });

    await section("publish: a failing week renewal — still published; the token still targets the week lease", async () => {
      const m = makePublish(root, { renew: "week-error" });
      const r = await publish(m.input, m.deps);
      ok(r.published && r.prNumber === 777, "published despite the week renewal failing");
      ok(readToken(claimsDir(root), m.input.claimId).lease_seconds === WEEK, "the token targets the week lease, so step 0 bumps the brain to it (no weekend lapse)");
    });

    await section("publish: a failed comment is owed; the PR is still published", async () => {
      const m = makePublish(root, { comment: false });
      const r = await publish(m.input, m.deps);
      ok(r.published && r.prNumber === 777 && !r.commented, "published but the comment didn't land");
      ok(r.owed.some((o) => o.kind === "comment" && o.about === "pr-link") && !r.owed.some((o) => o.kind === "publish"), "only the comment is owed, as the PR's link");
      const rec = readRecord(m.dir);
      ok(rec.pr === 777 && rec.owed.filter((o) => o.kind === "comment" && o.about === "pr-link").length === 1, "the PR number is recorded, with its link's comment owed in the record itself (so a stop before the comment leaves it for step 0)");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/publish-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
