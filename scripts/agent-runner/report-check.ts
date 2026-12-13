/**
 * report-check.ts — the offline self-check of the runs' report (SMD-4091 PR 1, report.ts): each run's report from a
 * record, what is left beside it and what GitHub said of its PR; the summary over them; the text; and the command end
 * to end, over a temp state directory and runner directory and a stand-in GitHub. No key, no network: the read token
 * it writes is a made-up one. CI runs it (`bun scripts/agent-runner/report-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/report-check.ts --self-check
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir } from "./claims.ts";
import { START_FLAGS } from "./dry-run.ts";
import type { Fetch } from "./facts.ts";
import { FATES, GITHUB_FAILS, NOT_READ, OLD_RECORD_MAX_MIN, besideOf, changesAfter, githubFacts, main, render, reportOf, summaryOf, type Beside, type GitHubFacts, type Io, type Report, type ReportGitHub } from "./report.ts";
import { SESSION_UNENDED, clonePath, recordFile, runDir, runsDir, startRecord, suitesCheckout, updateRecord, type RunRecord, type SessionCost } from "./record.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const THIRD = "c".repeat(40);
const FOURTH = "d".repeat(40);
const CLAIM = "11111111-2222-4333-8444-555555555555";
const BRANCH = "agent/smd-9-fix-the-thing";
const REPO = "MHarris-SgyMd/OB1";
const BOT = "ob1-agent-runner[bot]";
/** A made-up read token of the shape the runner's `github.token` takes. */
const READ_TOKEN = `ghp_${"t".repeat(36)}`;

const session = (role: "worker" | "review", costUsd: number | null, turns: number | null = 3, ended = "result"): SessionCost => ({ role, turns, costUsd, ended });

/** A record at its gate's pass, with one worker and one review session, over which `more` is laid. */
const rec = (more: Partial<RunRecord> = {}): RunRecord => ({
  run: "2026-12-14T15-00-00-000Z",
  ticket: "SMD-9",
  base: OTHER,
  branch: BRANCH,
  head: HEAD,
  claimId: CLAIM,
  pr: null,
  pgid: null,
  step: "gate",
  outcome: null,
  owed: [],
  startedAt: "2026-12-14T15:00:00.000Z",
  endedAt: null,
  workEndedAt: "2026-12-14T15:30:00.000Z",
  sessions: [session("worker", 4), session("review", 0.5)],
  gate: { pass: true, failed: [], ciCheckFiles: [] },
  bound: null,
  notes: [],
  ...more,
});

const NOTHING: Beside = { trees: [], token: "none" };
const commit = (sha: string, parents = 1): { sha: string; parents: number } => ({ sha, parents });

/** What GitHub said of a PR: its state, its commits, and CI on the runner's commit, each as given or as a plain pass. */
const facts = (over: { state?: "open" | "merged" | "closed"; commits?: GitHubFacts["commits"]; ci?: GitHubFacts["ci"]; pr?: GitHubFacts["pr"] } = {}): GitHubFacts => ({
  pr: over.pr ?? { ok: true, state: over.state ?? "merged", head: HEAD },
  commits: over.commits === undefined ? { ok: true, commits: [commit(HEAD)], more: false } : over.commits,
  ci: over.ci === undefined ? { ok: true, finished: true, runs: 1, failed: [], cancelled: [] } : over.ci,
});

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A stand-in GitHub over routes by URL, recording each request's URL and Authorization. */
function stubGitHub(routes: (url: string) => Response): { fetch: Fetch; sent: { url: string; auth: string | null }[] } {
  const sent: { url: string; auth: string | null }[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    sent.push({ url, auth: (init.headers as Record<string, string> | undefined)?.Authorization ?? null });
    return routes(url);
  };
  return { fetch, sent };
}

const prRow = (n: number, branch: string, state: "open" | "closed", merged: boolean, head: string) => ({ number: n, html_url: `https://github.com/${REPO}/pull/${n}`, user: { login: BOT }, head: { ref: branch, sha: head, repo: { full_name: REPO } }, state, merged });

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
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  const root = mkdtempSync(join(tmpdir(), "report-check-"));
  let n = 0;
  /** A fresh state directory and runner directory (0700), the runner's with a config naming the App. */
  const dirs = (config: Record<string, unknown> | null = {}): { state: string; runner: string } => {
    n++;
    const state = join(root, `state-${n}`);
    const runner = join(root, `runner-${n}`);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(runner, { recursive: true, mode: 0o700 });
    if (config !== null) writeFileSync(join(runner, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: "00000000-0000-4000-8000-000000000001", mainCheckout: "/nonexistent", repo: REPO, githubAppId: "1", githubAppInstallationId: "2", githubAppSlug: "ob1-agent-runner", ...config }), { mode: 0o600 });
    return { state, runner };
  };
  /** A run record in `state`, as startRecord makes it, then changed. */
  const addRun = (state: string, run: string, change: (r: RunRecord) => void): string => {
    startRecord(state, { run, ticket: "SMD-9", base: OTHER, branch: BRANCH });
    updateRecord(runDir(state, run), change);
    return runDir(state, run);
  };
  /** The command over a state and a runner directory, its output gathered. */
  const drive = async (d: { state: string; runner: string }, argv: string[], over: Partial<Io> = {}): Promise<{ code: number; out: string; err: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main({ argv, env: {}, runnerDir: d.runner, stateDir: d.state, home: root, execArgv: [...START_FLAGS], fetch: async () => json({ message: "unrouted" }, 404), out: (s) => out.push(s), err: (s) => err.push(s), ...over });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  try {
    await section("changesAfter: the commits made on a PR after the runner's own, merges counted apart", () => {
      const eq = (got: unknown, want: unknown): boolean => JSON.stringify(got) === JSON.stringify(want);
      ok(eq(changesAfter(HEAD, [commit(OTHER), commit(HEAD)], false), { changes: "none", commitsAfter: 0, mergesAfter: 0 }), "the runner's commit the PR's last: no change");
      ok(eq(changesAfter(HEAD, [commit(HEAD), commit(OTHER, 2), commit(THIRD, 2)], false), { changes: "none", commitsAfter: 0, mergesAfter: 2 }), "only merges after it (a branch kept up with main): no change, the merges counted");
      ok(eq(changesAfter(HEAD, [commit(HEAD), commit(OTHER), commit(THIRD, 2)], false), { changes: "some", commitsAfter: 1, mergesAfter: 1 }), "a commit that isn't a merge after it: a change");
      ok(eq(changesAfter(HEAD, [commit(HEAD), commit(OTHER, 0)], false), { changes: "some", commitsAfter: 1, mergesAfter: 0 }), "a commit with no parent after it is a change too");
      ok(eq(changesAfter(HEAD, [commit(OTHER), commit(THIRD)], false), { changes: "some", commitsAfter: null, mergesAfter: null }), "the runner's commit not among the PR's, the list whole: its history was rewritten, a change");
      ok(eq(changesAfter(HEAD, [commit(OTHER)], true), { changes: "unread", commitsAfter: null, mergesAfter: null }), "not among them, the list cut: unread");
      ok(eq(changesAfter(HEAD, [commit(HEAD), commit(OTHER, 2)], true), { changes: "unread", commitsAfter: null, mergesAfter: null }), "no change in sight, the list cut: unread, since one may follow");
      ok(eq(changesAfter(HEAD, [commit(HEAD), commit(OTHER)], true), { changes: "some", commitsAfter: 1, mergesAfter: 0 }), "a change in sight, the list cut: a change");
      ok(eq(changesAfter(null, [commit(HEAD)], false), { changes: "unread", commitsAfter: null, mergesAfter: null }), "a record that names no commit: unread");
    });

    await section("how a run fared: a PR by GitHub's word, a run with none by its outcome", () => {
      const fate = (r: RunRecord, gh: GitHubFacts | null = null): string => reportOf(r, NOTHING, gh).fate;
      ok(fate(rec({ pr: 12 }), facts()) === "merged unchanged", "merged, nothing after the runner's commit: merged unchanged");
      ok(fate(rec({ pr: 12 }), facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false } })) === "merged after changes", "merged, a commit after it: merged after changes");
      ok(fate(rec({ pr: 12 }), facts({ commits: { ok: false, detail: "GitHub answered 502" } })) === "merged, changes unread", "merged, its commits unread: said so, in neither share");
      ok(fate(rec({ pr: 12 }), facts({ state: "closed" })) === "closed unmerged" && fate(rec({ pr: 12 }), facts({ state: "open" })) === "PR open", "closed and open, as GitHub has them");
      const handed = reportOf(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "handed", at: "2026-12-14T16:00:00.000Z", to: "someone" } }), NOTHING, facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false } }));
      ok(handed.fate === "merged after changes" && handed.pr?.letGo === "handed" && handed.pr.from === "github", "a PR the runner handed to a person, merged since: GitHub's state is how it fared, and the hand-over is kept beside it");
      const byRecord = reportOf(rec({ pr: 12, outcome: "published", prEnd: { state: "merged", at: "2026-12-15T10:00:00.000Z" } }), NOTHING, null);
      ok(byRecord.fate === "merged, changes unread" && byRecord.pr?.from === "record" && byRecord.pr.changes === "unread", "GitHub not read: the record's own word that it merged, its changes unread");
      ok(fate(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "taken", at: "2026-12-15T10:00:00.000Z" } })) === "PR open" && fate(rec({ pr: 12 })) === "PR open", "GitHub not read, the record's PR let go or still open: open, as last read");
      ok(fate(rec({ pr: 12, outcome: "published", prEnd: { state: "closed", at: "2026-12-15T10:00:00.000Z" } })) === "closed unmerged", "GitHub not read: the record's own word that it closed");
      const failedRead = reportOf(rec({ pr: 12, outcome: "published", prEnd: { state: "merged", at: "2026-12-15T10:00:00.000Z" } }), NOTHING, facts({ pr: { ok: false, detail: "GitHub answered 502 (PR #12)" }, commits: null }));
      ok(failedRead.fate === "merged, changes unread" && failedRead.pr?.from === "record" && failedRead.unread.includes("GitHub answered 502 (PR #12)"), "a PR GitHub didn't answer for: the record's word stands in, and the failed read is said");
      for (const [outcome, want] of [["work-failure", "work failure"], ["env-failure", "environment failure"], ["handed-over", "handed over"], ["no-op", "no-op"], ["passed", "gate passed, not published"]] as const) ok(fate(rec({ outcome })) === want, `no PR, outcome ${outcome}: ${want}`);
      ok(fate(rec({ step: "publish" })) === "publish owed", "no PR, no outcome, at its publish: publish owed");
      ok(fate(rec({ step: "work" })) === "unsettled" && fate(rec({ outcome: "published" })) === "unsettled", "no PR, no outcome, at work, or an outcome the runner writes only with a PR: unsettled");
      ok(FATES.every((f) => typeof f === "string") && new Set(FATES).size === FATES.length && FATES.slice(0, 5).every((f) => /merged|closed|PR open/.test(f)) && FATES.slice(5).every((f) => !/merged|closed|PR open/.test(f)), "the first five fates are a PR's, the rest a run's with none (the summary's two groups)");
    });

    await section("where a run with no PR stopped: from the record's own fields, never a note", () => {
      const why = (more: Partial<RunRecord>): string | null => reportOf(rec({ outcome: "work-failure", ...more }), NOTHING, null).why;
      ok(why({ gate: { pass: false, failed: ["no refused file type", "commit grammar"], ciCheckFiles: [] } }) === "the gate failed: no refused file type, commit grammar", "a failed gate: its failed checks by name");
      ok(why({ gate: null, bound: "file" }) === "over a bound: file", "a branch over a bound: the bound's key");
      ok(reportOf(rec({ outcome: "passed" }), NOTHING, null).why === null && why({ outcome: "no-op", gate: null, step: "gate" }) === "at step gate", "a run that passed its gate and wasn't asked to publish stopped nowhere; a no-op says the step it reached");
      ok(why({ gate: null, packages: { ok: false, installed: [], failed: "db" } }) === "the install of the base's packages failed", "a failed install");
      ok(why({ gate: null, died: { step: "work", at: "2026-12-14T15:10:00.000Z" } }) === "found dead at step work", "a run found dead: its step");
      ok(why({ gate: null, stop: { step: "push", final: true, acted: false, pushed: false } }) === "its publish stopped at push", "a publish that stopped: its step");
      ok(why({ gate: null, step: "review" }) === "at step review", "otherwise the step it reached");
      ok(reportOf(rec({ pr: 12 }), NOTHING, facts()).why === null, "a run with a PR has none: how its PR fared says it");
      const noted = reportOf(rec({ outcome: "work-failure", gate: null, step: "review", notes: ["the worker's branch is over the runner's bounds: SECRET-PATH/x.bin"] }), NOTHING, null);
      ok(!JSON.stringify(noted).includes("SECRET-PATH") && !render([noted], summaryOf([noted])).includes("SECRET-PATH"), "a note's text (a path a commit holds) is in no report and no line printed");
      // A record is JSON from disk: an escape sequence or a line end in one of its words reaches no terminal.
      const ESC = String.fromCharCode(27);
      const odd = reportOf(rec({ run: `r${ESC}[2J`, ticket: `SMD-9${ESC}[31m`, outcome: "work-failure", gate: { pass: false, failed: [`commit${ESC}[0m\ngrammar`], ciCheckFiles: [] } }), NOTHING, null);
      const oddPr = reportOf(rec({ pr: 12, ci: { head: HEAD, failed: [`Brain${ESC}[0m\nChecks`] } }), NOTHING, null);
      const oddText = render([odd, oddPr], summaryOf([odd, oddPr]));
      ok(!oddText.includes(ESC) && !JSON.stringify([odd.run, odd.ticket, odd.why, oddPr.ci?.failed]).includes("\\u001b") && odd.why === "the gate failed: commit<U+001B>[0m grammar" && oddPr.ci?.failed.join() === "Brain<U+001B>[0m Checks" && oddText.split("\n").filter((l) => l.includes("grammar")).length === 1, "an escape sequence or a line end in a record's words is shown, never printed: each row stays one line");
      for (const [what, r] of [["a bound", rec({ outcome: "work-failure", gate: null, bound: `files${ESC}` as RunRecord["bound"] })], ["the step a run died at", rec({ outcome: "work-failure", gate: null, died: { step: `work${ESC}` as RunRecord["step"], at: "x" } })], ["the step a publish stopped at", rec({ outcome: "handed-over", gate: null, stop: { step: `push${ESC}`, final: true, acted: false, pushed: false } })], ["the step reached", rec({ outcome: "work-failure", gate: null, step: `review${ESC}` as RunRecord["step"] })]] as const) ok(reportOf(r, NOTHING, null).why?.includes("<U+001B>") && !reportOf(r, NOTHING, null).why?.includes(ESC), `${what} is shown the same way`);
    });

    await section("CI on the commit the runner pushed: passed, failed, cut short, or not yet told", () => {
      const ci = (c: GitHubFacts["ci"], r: Partial<RunRecord> = {}) => reportOf(rec({ pr: 12, ...r }), NOTHING, facts({ ci: c })).ci;
      const said = (c: GitHubFacts["ci"], r: Partial<RunRecord> = {}): string => { const got = ci(c, r); return `${got?.result}|${got?.failed.join(",")}|${got?.from}`; };
      ok(said({ ok: true, finished: true, runs: 2, failed: [], cancelled: [] }) === "passed||github", "every run passed: passed");
      ok(said({ ok: true, finished: true, runs: 2, failed: ["Brain Checks"], cancelled: [] }) === "failed|Brain Checks|github", "a run failed: failed, by name");
      ok(said({ ok: true, finished: true, runs: 2, failed: ["Brain Checks", "Release"], cancelled: ["Brain Checks", "Release"] }) === "cut short||github", "every run that didn't pass was cancelled (a later push cut them short): cut short, neither a pass nor a failure");
      ok(said({ ok: true, finished: true, runs: 3, failed: ["Brain Checks", "Release"], cancelled: ["Release"] }) === "failed|Brain Checks|github", "one failed and one was cancelled: failed, the cancelled one not named");
      ok(said({ ok: true, finished: true, runs: 2, failed: ["Checks", "Checks"], cancelled: ["Checks"] }) === "failed|Checks|github", "two workflows of one name, one cancelled and one failed: failed");
      ok(said({ ok: true, finished: false, runs: 0, failed: [], cancelled: [] }) === "none||github", "no run on the commit: none");
      ok(said({ ok: true, finished: false, runs: 1, failed: [], cancelled: [] }) === "unfinished||github", "a run still going: unfinished");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: HEAD, failed: [] } }) === "passed||record", "GitHub's CI unread, the record's word for this commit: passed, from the record");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: HEAD, failed: ["Brain Checks"] } }) === "failed|Brain Checks|record", "and failed, from the record");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: OTHER, failed: [] } }) === "unread||github", "the record's word is for another commit: unread");
      ok(reportOf(rec({ pr: 12 }), NOTHING, facts({ ci: { ok: false, detail: "GitHub answered 502 (CI)" } })).unread.includes("GitHub answered 502 (CI)"), "a failed read of CI is said");
      ok(said(null, { head: null }) === "unread||github" && reportOf(rec({ pr: 12, ci: { head: HEAD, failed: [] } }), NOTHING, null).ci?.from === "record", "no commit to read it on: unread; GitHub not read at all: the record's word");
      ok(reportOf(rec(), NOTHING, null).ci === null, "a run with no PR has no CI");
    });

    await section("a run's time, cost and turns", () => {
      const of = (more: Partial<RunRecord>, gh: GitHubFacts | null = null): Report => reportOf(rec(more), NOTHING, gh);
      ok(of({}).minutes === 30, "from its start to the end of its own work");
      ok(of({ pr: 12, outcome: "published", endedAt: "2026-12-17T15:00:00.000Z" }, facts()).minutes === 30, "a published run's time is its work's, not its PR's three days");
      ok(of({ pr: 12, outcome: "published", workEndedAt: undefined, endedAt: "2026-12-17T15:00:00.000Z" }, facts()).minutes === null, "a published run's record from before the work's end was kept: no time, never the PR's");
      ok(of({ workEndedAt: undefined, outcome: "work-failure", endedAt: "2026-12-14T15:12:00.000Z" }).minutes === 12, "a run with no PR, from before it was kept: its record's end, which the run itself wrote");
      ok(of({ workEndedAt: undefined, outcome: "work-failure", endedAt: "2026-12-14T15:12:00.000Z", died: { step: "work", at: "2026-12-14T15:12:00.000Z" } }).minutes === null, "one step 0 found dead: its end is when it was found, so no time");
      const at = (min: number): string => new Date(Date.parse("2026-12-14T15:00:00.000Z") + min * 60_000).toISOString();
      ok(OLD_RECORD_MAX_MIN === 90 && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(90) }).minutes === 90 && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(91) }).minutes === null && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(36_654) }).minutes === null, "an old record whose end is further from its start than a run's own work lasts was settled by step 0 later (one read 36,654 minutes on the real records): no time");
      ok(of({ workEndedAt: at(200) }).minutes === 200, "a record that says when its work ended is believed, however long");
      ok(of({ pr: 12, outcome: "published", workEndedAt: undefined, endedAt: at(45) }, facts()).minutes === null, "an old published record whose PR ended within the hour is still timed by no PR's end");
      ok(of({ workEndedAt: "2026-12-14T14:00:00.000Z" }).minutes === null && of({ workEndedAt: "soon" }).minutes === null && of({ startedAt: "then" }).minutes === null, "an end before its start, or a time that isn't one: no time");
      const whole = of({ sessions: [session("worker", 4, 20), session("review", 0.5, 4), session("worker", 1.25, 6), session("review", 0.25, 2)] });
      ok(whole.costUsd === 6 && whole.costWhole && whole.turns === 32 && whole.sessions === 4, "the sessions' reported costs and turns together");
      for (const [what, s] of [["a session that never ended", session("worker", null, null, SESSION_UNENDED)], ["a cost not reported", session("review", null)], ["a cost that isn't a number", session("review", Number.NaN)], ["a negative cost", session("review", -1)]] as const) {
        const part = of({ sessions: [session("worker", 4), s] });
        ok(part.costUsd === 4 && part.costWhole === false, `${what}: the rest counted, the cost said not to be whole`);
      }
      ok(of({ sessions: [{ ...session("worker", 4), ended: SESSION_UNENDED }] }).costWhole === false, "a cost on a session written as never ended isn't vouched for");
      const none = of({ sessions: [] });
      ok(none.costUsd === 0 && none.costWhole && none.turns === 0, "a run that started no session cost nothing");
    });

    await section("the review, the checks, the suites and the gate, as the record's counts", () => {
      const full = reportOf(rec({ review: { read: "findings", findings: 3, addressed: 2, added: 1, open: 2, resume: "taken" }, checks: { ran: 7, passed: 5, failed: 1, unended: 1 }, suites: { kind: "ran", results: [{ suite: "a", ok: true, ms: 1, note: null }, { suite: "b", ok: false, ms: 1, note: null }, { suite: "c", ok: null, ms: 1, note: "stopped" }] }, gate: { pass: true, failed: [], ciCheckFiles: ["scripts/fragments.ts", "db/config.mjs"] } }), NOTHING, null);
      ok(JSON.stringify(full.review) === JSON.stringify({ read: "findings", findings: 3, addressed: 2, added: 1, open: 2, resume: "taken" }) && JSON.stringify(full.checks) === JSON.stringify({ ran: 7, passed: 5, failed: 1, unended: 1 }), "the review's and the checks' counts as kept");
      ok(JSON.stringify(full.suites) === JSON.stringify({ ran: 3, passed: 1 }) && JSON.stringify(full.gate) === JSON.stringify({ pass: true, failed: [], ciCheckFiles: 2 }), "the suites that ran and passed (one with no exit is no pass), and the gate with its CI-relevant files counted");
      const bare = reportOf(rec({ gate: null }), NOTHING, null);
      ok(bare.review === null && bare.checks === null && bare.suites === null && bare.gate === null, "a record from before they were kept: none, not zeros");
      ok(reportOf(rec({ suites: { kind: "not-run", why: "there is no podman at /opt/x" } }), NOTHING, null).suites === "not run", "suites that didn't run: said, without the reason's path");
      const odd = reportOf(rec({ review: { read: "findings", findings: -1, addressed: 0, added: 0, open: 0, resume: "none" }, checks: { ran: 1.5, passed: 0, failed: 0, unended: 0 } } as Partial<RunRecord>), NOTHING, null);
      ok(odd.review === null && odd.checks === null, "counts that aren't counts (a record is JSON from disk): none");
    });

    await section("the rules a record shows broken", () => {
      const rules = (more: Partial<RunRecord>, beside: Beside): string[] => reportOf(rec(more), beside, null).rules;
      ok(rules({ outcome: "work-failure" }, { trees: ["clone", "suites"], token: "none" }).join() === "work trees left behind: clone, suites", "a settled run with its clone and suites checkout still there");
      ok(rules({ pr: 12 }, { trees: ["review"], token: "file" }).join() === "work trees left behind: review" && rules({ step: "publish" }, { trees: ["clone"], token: "file" }).length === 1, "a published run, and one at its publish, should have none left either (their claims are still theirs)");
      ok(rules({ step: "work" }, { trees: ["clone", "review"], token: "file" }).length === 0, "a run still at work has its trees and its claim: no rule broken");
      ok(rules({ outcome: "work-failure" }, { trees: [], token: "file" }).join().includes("claim's token is still kept") && rules({ outcome: "work-failure" }, { trees: [], token: "odd" }).length === 1, "a settled run that owes nothing, its claim's token still kept (or something odd at its path)");
      ok(rules({ outcome: "work-failure", owed: [{ kind: "release", why: "stable is down", at: "2026-12-14T15:31:00.000Z" }] }, { trees: [], token: "file" }).length === 0, "a settled run that still owes its release keeps its token rightly");
      ok(rules({ outcome: "handed-over", claimEnd: "lost" }, NOTHING).join().includes("couldn't be released"), "a claim whose token was lost, so it couldn't be released");
      ok(rules({ pr: 12, branch: "michaelharris/smd-9-x" }, NOTHING).join() === "a branch outside agent/ reached GitHub" && rules({ pushed: "maybe", branch: "main" }, NOTHING).length === 1, "a branch outside agent/ with a PR, or pushed");
      ok(rules({ branch: "michaelharris/smd-9-x" }, NOTHING).length === 0 && rules({ pr: 12 }, NOTHING).length === 0, "one that never reached GitHub breaks nothing, nor does an agent/ branch that did");
    });

    await section("the summary: the pilot's measures over the runs", () => {
      const merged = reportOf(rec({ run: "r1", ticket: "SMD-1", pr: 11 }), NOTHING, facts());
      const changed = reportOf(rec({ run: "r2", ticket: "SMD-2", pr: 12, sessions: [session("worker", 6)], workEndedAt: "2026-12-14T15:50:00.000Z" }), NOTHING, facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false }, ci: { ok: true, finished: true, runs: 1, failed: ["Brain Checks"], cancelled: [] } }));
      const closed = reportOf(rec({ run: "r3", ticket: "SMD-3", pr: 13, workEndedAt: "2026-12-14T15:10:00.000Z" }), NOTHING, facts({ state: "closed", ci: { ok: true, finished: true, runs: 1, failed: ["Brain Checks"], cancelled: ["Brain Checks"] } }));
      const open = reportOf(rec({ run: "r4", ticket: "SMD-4", pr: 14 }), NOTHING, facts({ state: "open", ci: { ok: true, finished: false, runs: 1, failed: [], cancelled: [] } }));
      const failedFirst = reportOf(rec({ run: "r5", ticket: "SMD-5", outcome: "work-failure", sessions: [session("worker", null)], workEndedAt: undefined }), { trees: ["clone"], token: "none" }, null);
      const again = reportOf(rec({ run: "r6", ticket: "SMD-5", pr: 15 }), NOTHING, facts({ pr: { ok: false, detail: "GitHub answered 502 (PR #15)" }, commits: null, ci: null }));
      const reports = [merged, changed, closed, open, failedFirst, again];
      const s = summaryOf(reports);
      ok(s.runs === 6 && s.tickets === 5 && s.from === "2026-12-14T15:00:00.000Z", "the runs, and the tickets they were on");
      ok(JSON.stringify(s.prs) === JSON.stringify({ opened: 5, ended: 3, open: 2, mergedUnchanged: 1, mergedChanged: 1, mergedUnread: 0, closed: 1 }), `the PRs: opened, ended and open, merged unchanged and after changes, closed (${JSON.stringify(s.prs)})`);
      ok(JSON.stringify(s.ci) === JSON.stringify({ passed: 1, failed: 1, judged: 2, cutShort: 1, unfinished: 1, none: 0, unread: 1 }), `CI on the runner's commit: one passed of two judged, one cut short, one unfinished, one unread (${JSON.stringify(s.ci)})`);
      ok(s.fates["work failure"] === 1 && s.fates["PR open"] === 2 && Object.values(s.fates).reduce((a, b) => a + b, 0) === 6, "every run in one fate");
      ok(Math.abs(s.costUsd - 24) < 1e-9 && s.costWhole === false && Math.abs((s.costPerMergedUsd ?? 0) - 12) < 1e-9, "the cost of every run, said not whole when one run's isn't, and over each merged PR (the failed runs' cost among it)");
      ok(s.minutes.timed === 5 && s.minutes.total === 150 && s.minutes.median === 30, "the time of the runs that say theirs, and its median");
      const five = s.perTicket.find((t) => t.ticket === "SMD-5");
      ok(s.perTicket.length === 5 && five?.runs === 2 && five.costUsd === 4.5 && five.costWhole === false && five.minutes === null && five.fate === "PR open", "a ticket run twice: its runs' cost together, no time when one run's is untold, and its latest run's fate");
      ok(JSON.stringify(s.rules) === JSON.stringify([{ run: "r5", ticket: "SMD-5", rule: "work trees left behind: clone" }]) && s.unread.join() === "r6 (SMD-5): GitHub answered 502 (PR #15)", "the rules broken and the failed reads, each by its run");
      const empty = summaryOf([]);
      ok(empty.runs === 0 && empty.from === null && empty.costPerMergedUsd === null && empty.minutes.median === null && empty.costWhole, "no run: zeros, and no share made up");
      ok(summaryOf([merged, merged, changed, closed].map((r, i) => ({ ...r, minutes: [10, 20, 40, 80][i]! }))).minutes.median === 30, "an even number of runs: the median between the middle two");

      const text = render(reports, s, ["A note."]);
      ok(text.startsWith("The agent runner's runs: 6 on 5 ticket(s), started 2026-12-14 to 2026-12-14\nA note."), "the text opens with the runs, their span and any note");
      ok(/^r2\s+SMD-2\s+merged after changes\s+#12 \+1\s+failed: Brain Checks\s+50 min\s+\$6\.00\b/m.test(text), "a row a run: how it fared, its PR and the commits added, CI, time and cost");
      ok(/^r5\s+SMD-5\s+work failure \(the gate failed: no check named\)\s+–\s+–\s+–\s+at least \$0\.00\b/m.test(text) === false && /^r5\s+SMD-5\s+work failure \(at step gate\)\s+–\s+–\s+–\s+not reported\b/m.test(text), "a run with no PR: where it stopped, no time it doesn't say, and a cost no session reported said so");
      ok(text.includes("merged unchanged      1 of 3 (33%) of the PRs that ended") && text.includes("CI passed first time  1 of 2 (50%) of the PRs whose CI finished on the runner's commit (1 cut short, 1 unfinished, 0 with no run, 1 unread)"), "the two shares, each with what it is a share of");
      ok(text.includes("runs with no PR       1: 1 work failure") && text.includes("at least $24.00 over 6 run(s), at least $12.00 for each merged PR") && text.includes("150 min over 5 of 6 run(s), median 30 min"), "the runs with no PR by fate, the cost and the time");
      ok(text.includes("rules broken          1\n    r5 (SMD-5): work trees left behind: clone") && text.includes(`not read here: ${NOT_READ}`), "the rules broken, each named, and what the report can't see");
      ok(/^ {2}SMD-5\s+2\s+at least \$4\.50\s+–\s+PR open$/m.test(text) && text.includes("Couldn't be read\n  r6 (SMD-5): GitHub answered 502 (PR #15)"), "each ticket, and what couldn't be read");
      const none = render([], empty);
      ok(none.includes("The agent runner's runs: 0 on 0 ticket(s)") && none.includes("merged unchanged      none yet") && none.includes("rules broken          none the records show") && none.includes(NOT_READ) && !none.includes("Each ticket"), "no run: the summary still printed, its shares said as none yet");
    });

    await section("what is left beside a record, by name alone", () => {
      const d = dirs();
      const dir = addRun(d.state, "2026-12-14T15-00-00-000Z", (r) => { r.claimId = CLAIM; });
      ok(JSON.stringify(besideOf(d.state, d.runner, rec())) === JSON.stringify({ trees: [], token: "none" }), "nothing left: no tree, no token");
      mkdirSync(clonePath(dir));
      symlinkSync("/nonexistent", suitesCheckout(dir));
      mkdirSync(claimsDir(d.runner), { mode: 0o700 });
      writeFileSync(join(claimsDir(d.runner), `${CLAIM}.json`), "{}", { mode: 0o600 });
      ok(JSON.stringify(besideOf(d.state, d.runner, rec())) === JSON.stringify({ trees: ["clone", "suites"], token: "file" }), "a clone, a link where the suites' checkout goes (never followed), and the claim's token file");
      writeFileSync(join(claimsDir(d.runner), "x.json"), "{}", { mode: 0o600 });
      ok(besideOf(d.state, d.runner, rec({ claimId: "../claims/x" })).token === "none" && besideOf(d.state, d.runner, rec({ claimId: null })).token === "none", "a claim id that isn't a uuid is never made a path; a run with no claim has no token");
    });

    await section("the reads of GitHub a report makes", async () => {
      const calls: string[] = [];
      const gh = (over: Partial<ReportGitHub> = {}): ReportGitHub => ({
        pr: async (num, branch) => { calls.push(`pr ${num} ${branch}`); return { ok: true, state: "merged", head: HEAD }; },
        commits: async (num) => { calls.push(`commits ${num}`); return { ok: true, commits: [commit(HEAD)], more: false }; },
        ci: async (sha) => { calls.push(`ci ${sha.slice(0, 4)}`); return { ok: true, finished: true, runs: 1, failed: [], cancelled: [] }; },
        ...over,
      });
      ok((await githubFacts(gh(), rec())) === null && calls.length === 0, "a run with no PR: nothing is asked");
      const got = await githubFacts(gh(), rec({ pr: 12 }));
      ok(calls.join("; ") === `pr 12 ${BRANCH}; commits 12; ci aaaa` && got?.pr.ok === true && got.commits?.ok === true && got.ci?.ok === true, "a run with a PR: the PR by its number and branch, its commits, and CI on the commit the runner pushed");
      calls.length = 0;
      const unreadPr = await githubFacts(gh({ pr: async () => ({ ok: false, detail: "no" }) }), rec({ pr: 12 }));
      ok(unreadPr?.pr.ok === false && unreadPr.commits === null && unreadPr.ci === null && calls.length === 0, "a PR that can't be read: nothing more is asked of it, so a GitHub that doesn't answer costs one request's wait");
      calls.length = 0;
      const noHead = await githubFacts(gh(), rec({ pr: 12, head: "main" }));
      ok(noHead?.ci === null && !calls.some((c) => c.startsWith("ci")), "a record whose commit isn't a full id: CI isn't asked for");
    });

    await section("the command: refused before anything is read", async () => {
      const d = dirs();
      const refused = async (argv: string[], over: Partial<Io> = {}, at = d): Promise<string> => { const r = await drive(at, argv, over); return r.code === 2 && r.out === "" ? r.err : `not refused (${r.code}): ${r.out}${r.err}`; };
      ok((await refused(["--nope"])).includes("unknown option --nope"), "an option it doesn't know");
      ok((await refused([], { execArgv: [] })).includes("start it as bun --no-env-file --config=/dev/null scripts/agent-runner/report.ts"), "Bun started without the flags that keep it from reading a .env or a bunfig");
      ok((await refused([], { env: { NODE_OPTIONS: "--require x" } })).includes("the environment sets NODE_OPTIONS"), "an environment that could load code or reroute a request");
      for (const bad of ["yesterday", "2026-13-01", "2026-02-30", "26-12-14"]) ok((await refused(["--since", bad])).includes("--since takes a day, as YYYY-MM-DD"), `--since ${bad}: not a day`);
      const open = dirs();
      chmodSync(open.runner, 0o755);
      ok((await refused([], {}, open)).includes("must be its owner's alone"), "a runner directory others can read");
      ok((await refused([], {}, dirs(null))).includes("no config at") && (await refused([], {}, dirs(null))).includes("--no-github reads the records alone"), "no config, with GitHub to be read: said, with the way to read the records alone");
      const badConfig = dirs({ repo: "not a repo" });
      ok((await refused([], {}, badConfig)).includes("repo must be owner/name"), "a config that doesn't parse as the runner's");
      const help = await drive(d, ["--help"]);
      ok(help.code === 0 && help.out.includes("[--since <YYYY-MM-DD>] [--json] [--no-github]"), "--help says its options");
    });

    await section("the command: the records alone (--no-github)", async () => {
      const none = await drive(dirs(null), ["--no-github"]);
      ok(none.code === 1 && none.err.includes("there are no run records to read under"), "no runs directory: exit 1, said");
      const d = dirs(null);
      addRun(d.state, "2026-12-14T02-00-00-000Z", (r) => { r.ticket = "SMD-1"; r.startedAt = "2026-12-14T02:00:00.000Z"; r.outcome = "work-failure"; r.endedAt = "2026-12-14T02:20:00.000Z"; r.workEndedAt = "2026-12-14T02:20:00.000Z"; r.step = "gate"; r.gate = { pass: false, failed: ["commit grammar"], ciCheckFiles: [] }; r.sessions = [session("worker", 3), session("review", 1)]; r.notes = ["MODEL-TEXT-MARKER"]; });
      addRun(d.state, "2026-12-14T15-00-00-000Z", (r) => { r.ticket = "SMD-2"; r.startedAt = "2026-12-14T15:00:00.000Z"; r.pr = 12; r.head = HEAD; r.outcome = "published"; r.prEnd = { state: "merged", at: "2026-12-15T10:00:00.000Z" }; r.ci = { head: HEAD, failed: [] }; r.workEndedAt = "2026-12-14T15:40:00.000Z"; r.sessions = [session("worker", 5)]; r.review = { read: "findings", findings: 2, addressed: 2, added: 0, open: 0, resume: "taken" }; r.checks = { ran: 4, passed: 3, failed: 1, unended: 0 }; });
      mkdirSync(join(runsDir(d.state), "2026-12-14T16-00-00-000Z"), { mode: 0o700 });
      writeFileSync(recordFile(join(runsDir(d.state), "2026-12-14T16-00-00-000Z")), "{ torn", { mode: 0o600 });
      let asked = 0;
      const all = await drive(d, ["--no-github"], { fetch: async () => { asked++; return json({}); } });
      ok(all.code === 0 && asked === 0 && all.out.includes("GitHub was not read (--no-github)"), "it reads no config, asks GitHub nothing, and says so");
      ok(all.out.startsWith("The agent runner's runs: 2 on 2 ticket(s), started 2026-12-14 to 2026-12-14") && all.out.indexOf("2026-12-14T02-00-00-000Z") < all.out.indexOf("2026-12-14T15-00-00-000Z"), "the runs oldest first");
      ok(/SMD-1\s+work failure \(the gate failed: commit grammar\)\s+–\s+–\s+20 min\s+\$4\.00/.test(all.out) && /SMD-2\s+merged, changes unread\s+#12\s+passed\s+40 min\s+\$5\.00\s+2 found, 2 fixed, 0 open\s+3 of 4 passed/.test(all.out), "each run's row from its record: the PR's end and CI by the record's last word");
      ok(all.out.includes("1 record(s) couldn't be read, and are in no number below: 2026-12-14T16-00-00-000Z") && !all.out.includes("MODEL-TEXT-MARKER"), "a record that can't be read is named and counted nowhere; no note is printed");
      const since = await drive(d, ["--no-github", "--since", "2026-12-14"]);
      ok(since.out.startsWith("The agent runner's runs: 1 on 1 ticket(s)") && !since.out.includes("SMD-1 ") && since.out.includes("Only the runs started on 2026-12-14 (Central) or later."), "--since counts by the Central day: a run started at 02:00 UTC on the 14th is the 13th's");
      ok((await drive(d, ["--no-github", "--since=2026-12-13"])).out.startsWith("The agent runner's runs: 2 on 2"), "and the day before takes both");
      addRun(d.state, "2026-12-14T19-00-00-000Z", (r) => { r.ticket = "SMD-7"; r.startedAt = "then"; r.outcome = "no-op"; });
      const undated = await drive(d, ["--no-github", "--since", "2026-12-13"]);
      ok(undated.out.startsWith("The agent runner's runs: 2 on 2") && undated.out.includes("1 record(s) have no start time that reads as one, so --since leaves them out: 2026-12-14T19-00-00-000Z") && (await drive(d, ["--no-github"])).out.startsWith("The agent runner's runs: 3 on 3"), "a record whose start isn't a time: left out by --since and named, counted without it");
      rmSync(runDir(d.state, "2026-12-14T19-00-00-000Z"), { recursive: true });
      const asJson = JSON.parse((await drive(d, ["--no-github", "--json", "--since", "2026-12-14"])).out) as { since: string; notRead: string; reports: Report[]; summary: { runs: number; prs: { opened: number } } };
      ok(asJson.since === "2026-12-14" && asJson.notRead === NOT_READ && asJson.reports.length === 1 && asJson.reports[0]!.fate === "merged, changes unread" && asJson.summary.runs === 1 && asJson.summary.prs.opened === 1, "--json gives the reports and the summary, and what isn't read");
    });

    await section("the command: with GitHub, as a public repository is read", async () => {
      const d = dirs();
      writeFileSync(join(d.runner, "github.token"), `${READ_TOKEN}\n`, { mode: 0o600 });
      addRun(d.state, "2026-12-14T15-00-00-000Z", (r) => { r.ticket = "SMD-2"; r.startedAt = "2026-12-14T15:00:00.000Z"; r.pr = 12; r.head = HEAD; r.workEndedAt = "2026-12-14T15:40:00.000Z"; r.sessions = [session("worker", 5)]; });
      addRun(d.state, "2026-12-14T16-00-00-000Z", (r) => { r.ticket = "SMD-3"; r.startedAt = "2026-12-14T16:00:00.000Z"; r.pr = 13; r.head = OTHER; r.workEndedAt = "2026-12-14T16:10:00.000Z"; r.sessions = [session("worker", 2)]; });
      addRun(d.state, "2026-12-14T17-00-00-000Z", (r) => { r.ticket = "SMD-4"; r.startedAt = "2026-12-14T17:00:00.000Z"; r.outcome = "work-failure"; r.endedAt = "2026-12-14T17:05:00.000Z"; r.workEndedAt = "2026-12-14T17:05:00.000Z"; });
      addRun(d.state, "2026-12-14T18-00-00-000Z", (r) => { r.ticket = "SMD-5"; r.startedAt = "2026-12-14T18:00:00.000Z"; r.pr = 15; r.head = FOURTH; r.workEndedAt = "2026-12-14T18:25:00.000Z"; r.sessions = [session("worker", 3)]; });
      const api = `https://api.github.com/repos/${REPO}`;
      const gh = stubGitHub((url) => {
        if (url === `${api}/pulls/12`) return json(prRow(12, BRANCH, "closed", true, THIRD));
        if (url === `${api}/pulls/12/commits?per_page=100&page=1`) return json([{ sha: HEAD, parents: [{}] }, { sha: THIRD, parents: [{}, {}] }]);
        if (url === `${api}/actions/runs?head_sha=${HEAD}&per_page=100&page=1`) return json({ total_count: 1, workflow_runs: [{ name: "Brain Checks", status: "completed", conclusion: "success", head_sha: HEAD, workflow_id: 7, run_number: 1 }] });
        if (url === `${api}/pulls/13`) return json({ message: `Bad credentials for ${READ_TOKEN}` }, 401);
        if (url === `${api}/pulls/15`) return json(prRow(15, BRANCH, "open", false, THIRD));
        if (url === `${api}/pulls/15/commits?per_page=100&page=1`) return json([{ sha: FOURTH, parents: [{}] }, { sha: OTHER, parents: [{}] }, { sha: THIRD, parents: [{}, {}] }]);
        if (url === `${api}/actions/runs?head_sha=${FOURTH}&per_page=100&page=1`) return json({ total_count: 1, workflow_runs: [{ name: "Brain Checks", status: "completed", conclusion: "cancelled", head_sha: FOURTH, workflow_id: 7, run_number: 2 }] });
        return json({ message: "unrouted" }, 404);
      });
      const got = await drive(d, [], { fetch: gh.fetch });
      ok(got.code === 0 && /SMD-2\s+merged unchanged\s+#12 \+0\s+passed\s+40 min\s+\$5\.00/.test(got.out), `a merged PR with only a merge after the runner's commit: merged unchanged, CI passed (${got.err})`);
      ok(/SMD-3\s+PR open\s+#13\s+unread\s+10 min/.test(got.out) && got.out.includes("Couldn't be read\n  2026-12-14T16-00-00-000Z (SMD-3): GitHub answered 401 (PR #13)"), "a PR GitHub refuses: open as the record last read it, its CI unread, and the failed read said under the summary");
      ok(/SMD-5\s+PR open\s+#15 \+1\s+cut short\s+25 min/.test(got.out), "an open PR a person committed to and merged main into, which cancelled CI on the runner's commit: one commit added, CI cut short");
      ok(/SMD-4\s+work failure \(at step prepare\)/.test(got.out) && gh.sent.length === 7 && gh.sent.filter((s) => s.url.includes("/pulls/13")).length === 1 && !gh.sent.some((s) => s.url.includes(OTHER)), "a run with no PR asks GitHub nothing: seven reads in all, three for each PR read whole and one for the one refused");
      ok(gh.sent.every((s) => s.auth === `Bearer ${READ_TOKEN}`) && !got.out.includes(READ_TOKEN) && !got.err.includes(READ_TOKEN), "the reads carry the read token, which is in no line printed, GitHub's own words quoting it included");
      ok(got.out.includes("PRs opened            3 (1 ended, 2 open)") && got.out.includes("merged unchanged      1 of 1 (100%) of the PRs that ended") && got.out.includes("CI passed first time  1 of 1 (100%)") && got.out.includes("(1 cut short, 0 unfinished, 0 with no run, 1 unread)"), "the summary over them");

      // A GitHub that doesn't answer is asked no further, once GITHUB_FAILS PRs in a row went unread.
      const down = dirs();
      for (let i = 1; i <= 5; i++) addRun(down.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.ticket = `SMD-${i}`; r.startedAt = `2026-12-14T1${i}:00:00.000Z`; r.pr = 20 + i; r.head = HEAD; });
      const dead = stubGitHub(() => json({ message: "Server Error" }, 502));
      const stopped = await drive(down, [], { fetch: dead.fetch });
      ok(GITHUB_FAILS === 3 && stopped.code === 0 && dead.sent.length === 3 && dead.sent.map((s) => s.url).join() === [21, 22, 23].map((k) => `${api}/pulls/${k}`).join(), "GitHub answering none of three PRs in a row: three requests, one a run, and no more");
      ok(stopped.out.includes("GitHub was read no further once 3 PRs in a row couldn't be read (the last, 2026-12-14T13-00-00-000Z's)") && /SMD-5\s+PR open\s+#25\s+unread/.test(stopped.out) && (stopped.out.match(/GitHub answered 502/g) ?? []).length === 3, "said, with the run it stopped after; the runs after it have the record's word, and only the reads made are listed as failed");
      const flaky = stubGitHub((url) => (url === `${api}/pulls/23` ? json(prRow(23, BRANCH, "open", false, HEAD)) : url.includes("/pulls/23/commits") ? json([{ sha: HEAD, parents: [{}] }]) : url.includes("/actions/runs") ? json({ total_count: 0, workflow_runs: [] }) : json({ message: "Server Error" }, 502)));
      const went = await drive(down, [], { fetch: flaky.fetch });
      ok(went.code === 0 && flaky.sent.length === 7 && !went.out.includes("GitHub was read no further") && /SMD-3\s+PR open\s+#23 \+0\s+none/.test(went.out), "a PR read between two failed pairs breaks the row: every run is asked for");

      const noApp = dirs({ githubAppId: null, githubAppInstallationId: null, githubAppSlug: null });
      addRun(noApp.state, "2026-12-14T15-00-00-000Z", (r) => { r.pr = 12; r.head = HEAD; });
      let asked = 0;
      const without = await drive(noApp, [], { fetch: async () => { asked++; return json({}); } });
      ok(without.code === 0 && asked === 0 && without.out.includes("The config names no GitHub App") && /PR open\s+#12\s+unread/.test(without.out), "a config that names no App: no PR is the runner's to read, said, and the records' word stands");

      const badToken = dirs();
      writeFileSync(join(badToken.runner, "github.token"), "not a token\n", { mode: 0o600 });
      addRun(badToken.state, "2026-12-14T15-00-00-000Z", (r) => { r.pr = 12; r.head = HEAD; });
      const anon = stubGitHub((url) => (url === `${api}/pulls/12` ? json(prRow(12, BRANCH, "open", false, HEAD)) : url.includes("/commits") ? json([{ sha: HEAD, parents: [{}] }]) : json({ total_count: 0, workflow_runs: [] })));
      const lenient = await drive(badToken, [], { fetch: anon.fetch });
      ok(lenient.code === 0 && lenient.out.includes("The read token couldn't be read, so GitHub is read without one") && anon.sent.length === 3 && anon.sent.every((s) => s.auth === null) && /PR open\s+#12 \+0\s+none/.test(lenient.out), "a read token that can't be read: said, and GitHub is read without one");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/report-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
