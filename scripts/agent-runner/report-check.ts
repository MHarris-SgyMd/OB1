/**
 * report-check.ts — the offline self-check of the runs' report (SMD-4091 PR 1, report.ts): each run's report from a
 * record, what is left beside it and what GitHub said of its PR; the summary over them; the text; and the command end
 * to end, over a temp state directory and runner directory and a stand-in GitHub. No key, no network: the read token
 * it writes is a made-up one. CI runs it (`bun scripts/agent-runner/report-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/report-check.ts --self-check
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claimsDir } from "./claims.ts";
import { RUNNER_DIR, START_FLAGS, startFlagsProblem } from "./dry-run.ts";
import type { Fetch } from "./facts.ts";
import { USAGE_NOTE } from "./reading.ts";
import { FATES, GITHUB_FAILS, NOT_READ, REST_MIN, RUN_MAX_MIN, besideOf, changesAfter, githubFacts, keepReading, main, processIo, readRun, render, reportOf, summaryOf, type Beside, type GitHubFacts, type Io, type Report, type ReportGitHub } from "./report.ts";
import { DEFAULT_STATE, SESSION_UNENDED, clonePath, recordFile, reportFile, reviewCheckout, runDir, runsDir, startRecord, streamFile, suitesCheckout, suitesInstallCheckout, updateRecord, type RunRecord, type SessionCost } from "./record.ts";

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
/** When the fixtures' reports are made: days after their runs, so each run's rest (REST_MIN) is long over. */
const LATER = new Date("2026-12-20T00:00:00.000Z");
const reportAt = (r: RunRecord, beside: Beside, gh: GitHubFacts | null, now: Date = LATER): Report => reportOf(r, beside, gh, now);
const commit = (sha: string, parents = 1): { sha: string; parents: number } => ({ sha, parents });

/**
 * CI's first go at a commit as github.ts `ciFirst` gives it: each workflow's result, whether CI passes there now
 * (unless said: when every first go passed), and the workflows whose run has been re-run since.
 */
const ciFirst = (first: Record<string, "passed" | "failed" | "cancelled" | "unfinished">, passingNow = Object.values(first).every((r) => r === "passed"), rerun: string[] = []): GitHubFacts["ci"] => ({ ok: true, runs: Object.keys(first).length, first: Object.entries(first).map(([name, result]) => ({ name, result, rerun: rerun.includes(name) })), passingNow });

/**
 * What GitHub said of a PR: its state and head, its commits, and CI's first go at the runner's commit; or `pr`, the
 * read of the PR itself, as when it failed. Unless given: a merged PR whose head and only commit is the runner's,
 * and whose CI passed first time. A null `commits` or `ci` stays null: not asked.
 */
const facts = (over: { state?: "open" | "merged" | "closed"; head?: string; commits?: GitHubFacts["commits"]; ci?: GitHubFacts["ci"]; pr?: GitHubFacts["pr"] } = {}): GitHubFacts => ({
  pr: over.pr ?? { ok: true, state: over.state ?? "merged", head: over.head ?? HEAD },
  commits: over.commits === undefined ? { ok: true, commits: [commit(HEAD)], more: false } : over.commits,
  ci: over.ci === undefined ? ciFirst({ "Brain Checks": "passed" }) : over.ci,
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
  /**
   * A fresh state directory and runner directory (0700). The runner's has a config naming the App, with `config` laid
   * over it; given null, it has no config file.
   */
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
    const code = await main({ argv, env: {}, runnerDir: d.runner, stateDir: d.state, home: root, execArgv: [...START_FLAGS], fetch: async () => json({ message: "unrouted" }, 404), now: () => LATER, out: (s) => out.push(s), err: (s) => err.push(s), ...over });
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
      const fate = (r: RunRecord, gh: GitHubFacts | null = null): string => reportAt(r, NOTHING, gh).fate;
      ok(fate(rec({ pr: 12 }), facts()) === "merged unchanged", "merged, nothing after the runner's commit: merged unchanged");
      ok(fate(rec({ pr: 12 }), facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false } })) === "merged after changes", "merged, a commit after it: merged after changes");
      ok(fate(rec({ pr: 12 }), facts({ commits: { ok: false, detail: "GitHub answered 502" } })) === "merged, changes unread", "merged, its commits unread: said so, a fate of its own");
      ok(fate(rec({ pr: 12 }), facts({ state: "closed" })) === "closed unmerged" && fate(rec({ pr: 12 }), facts({ state: "open" })) === "PR open", "closed and open, as GitHub has them");
      const handed = reportAt(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "handed", at: "2026-12-14T16:00:00.000Z", to: "someone" } }), NOTHING, facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false } }));
      ok(handed.fate === "merged after changes" && handed.pr?.letGo === "handed" && handed.pr.from === "github", "a PR the runner handed to a person, merged since: GitHub's state is how it fared, and the hand-over is kept beside it");
      const byRecord = reportAt(rec({ pr: 12, outcome: "published", prEnd: { state: "merged", at: "2026-12-15T10:00:00.000Z" } }), NOTHING, null);
      ok(byRecord.fate === "merged, changes unread" && byRecord.pr?.from === "record" && byRecord.pr.changes === "unread", "GitHub not read: the record's own word that it merged, its changes unread");
      ok(fate(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "taken", at: "2026-12-15T10:00:00.000Z" } })) === "PR open" && fate(rec({ pr: 12 })) === "PR open", "GitHub not read, the record's PR let go or still open: open, as last read");
      ok(fate(rec({ pr: 12, outcome: "published", prEnd: { state: "closed", at: "2026-12-15T10:00:00.000Z" } })) === "closed unmerged", "GitHub not read: the record's own word that it closed");
      const failedRead = reportAt(rec({ pr: 12, outcome: "published", prEnd: { state: "merged", at: "2026-12-15T10:00:00.000Z" } }), NOTHING, facts({ pr: { ok: false, detail: "GitHub answered 502 (PR #12)" }, commits: null }));
      ok(failedRead.fate === "merged, changes unread" && failedRead.pr?.from === "record" && failedRead.unread.includes("GitHub answered 502 (PR #12)"), "a PR GitHub didn't answer for: the record's word stands in, and the failed read is said");
      for (const [outcome, want] of [["work-failure", "work failure"], ["env-failure", "environment failure"], ["handed-over", "handed over"], ["no-op", "no-op"], ["passed", "gate passed, not published"]] as const) ok(fate(rec({ outcome })) === want, `no PR, outcome ${outcome}: ${want}`);
      ok(fate(rec({ step: "publish" })) === "publish unfinished", "no PR, no outcome, at its publish (in flight, or owed to step 0): publish unfinished");
      ok(fate(rec({ step: "work" })) === "unsettled" && fate(rec({ outcome: "published" })) === "unsettled", "no PR, no outcome, at work, or an outcome the runner writes only with a PR: unsettled");
      ok(FATES.every((f) => typeof f === "string") && new Set(FATES).size === FATES.length && FATES.slice(0, 5).every((f) => /merged|closed|PR open/.test(f)) && FATES.slice(5).every((f) => !/merged|closed|PR open/.test(f)), "the first five fates are a PR's, the rest a run's with none (the summary's two groups)");
    });

    await section("where a run with no PR stopped: from the record's own fields, never a note", () => {
      const why = (more: Partial<RunRecord>): string | null => reportAt(rec({ outcome: "work-failure", ...more }), NOTHING, null).why;
      ok(why({ gate: { pass: false, failed: ["no refused file type", "commit grammar"], ciCheckFiles: [] } }) === "the gate failed: no refused file type, commit grammar", "a failed gate: its failed checks by name");
      ok(why({ gate: null, bound: "file" }) === "over a bound: file", "a branch over a bound: the bound's key");
      ok(reportAt(rec({ outcome: "passed" }), NOTHING, null).why === null && why({ outcome: "no-op", gate: null, step: "gate" }) === "at step gate", "a run that passed its gate and wasn't asked to publish stopped nowhere; a no-op says the step it reached");
      ok(why({ gate: null, packages: { ok: false, installed: [], failed: "db" } }) === "the install of the base's packages failed", "a failed install");
      ok(why({ gate: null, died: { step: "work", at: "2026-12-14T15:10:00.000Z" } }) === "found dead at step work", "a run found dead: its step");
      const deadPassed = reportAt(rec({ outcome: "passed", died: { step: "gate", at: "2026-12-14T16:10:00.000Z" } }), NOTHING, null);
      ok(deadPassed.fate === "gate passed, not published" && deadPassed.why === "found dead at step gate" && why({ died: { step: "gate", at: "x" }, gate: { pass: false, failed: ["commit grammar"], ciCheckFiles: [] } }) === "found dead at step gate", "a run found dead after its gate passed says so, though it is settled as a pass: dead comes before every other word");
      ok(why({ gate: null, stop: { step: "push", final: true, acted: false, pushed: false } }) === "its publish stopped at push", "a publish that stopped: its step");
      ok(why({ gate: null, stop: { step: "push", final: true, acted: false, pushed: false, workflow: true } }) === "its publish stopped at push: GitHub refused a workflow change `main` made since the run's base" && reportAt(rec({ outcome: "work-failure", gate: null, stop: { step: "push", final: true, acted: false, pushed: false, workflow: true } }), NOTHING, null).stopped === "at its publish", "a push GitHub refused for a workflow `main` changed says so, counted with the other publish stops (SMD-5306)");
      ok(why({ gate: null, step: "review" }) === "at step review", "otherwise the step it reached");
      const where = (more: Partial<RunRecord>): string | null => reportAt(rec({ outcome: "work-failure", ...more }), NOTHING, null).stopped;
      ok(where({ gate: { pass: false, failed: ["x"], ciCheckFiles: [] } }) === "at the gate" && where({ gate: null, bound: "file" }) === "over a bound" && where({ gate: null, packages: { ok: false, installed: [], failed: "db" } }) === "at the install" && where({ gate: null, died: { step: "work", at: "x" } }) === "found dead" && where({ gate: null, stop: { step: "push", final: true, acted: false, pushed: false } }) === "at its publish" && where({ gate: null, step: "review" }) === "at step review" && reportAt(rec({ outcome: "passed" }), NOTHING, null).stopped === null && reportAt(rec({ pr: 12 }), NOTHING, facts()).stopped === null, "the kind of place each stopped at, which the summary counts by; none for a pass or a run with a PR");
      // A run with no outcome looks like one at work. One that started longer ago than a run lasts is not.
      const idle = (min: number, more: Partial<RunRecord> = {}): Report => reportOf(rec({ step: "work", gate: null, workEndedAt: null, ...more }), { trees: ["clone"], token: "file" }, null, new Date(Date.parse("2026-12-14T15:00:00.000Z") + min * 60_000));
      ok(idle(RUN_MAX_MIN - 1).why === "at step work" && idle(RUN_MAX_MIN - 1).stopped === "at step work" && idle(RUN_MAX_MIN - 1).rules.length === 0 && !idle(RUN_MAX_MIN - 1).settling, "a run with no outcome that started less than a run's longest ago may be at work: its step, and its clone and token are its own");
      const dead = idle(5 * 24 * 60);
      ok(dead.fate === "unsettled" && dead.stopped === "never settled" && dead.why === "at step work, started 5 days ago: longer than a run lasts, so unless the Mac slept through it, it is not at work, and no tick has settled it" && dead.rules.join() === "work trees left behind in runs/2026-12-14T15-00-00-000Z/: clone (no tick has settled this run: see that none is running before deleting)", "one that started five days ago says so, and its clone is left behind, with a caution: it is called dead by the clock alone (its claim is still its own: no tick has handed it back)");
      ok(reportAt(rec({ outcome: "work-failure" }), { trees: ["clone"], token: "none" }, null).rules.join() === "work trees left behind in runs/2026-12-14T15-00-00-000Z/: clone", "a settled run's trees carry no such caution");
      ok(reportAt(rec({ step: "publish", gate: null }), { trees: ["clone"], token: "none" }, null).rules.join() === "work trees left behind in runs/2026-12-14T15-00-00-000Z/: clone", "nor do those of a run whose publish is unfinished: step 0 holds it, and no session of it is running");
      ok(idle(RUN_MAX_MIN).stopped === "never settled" && idle(RUN_MAX_MIN).why?.includes("started 2 h ago") && idle(47 * 60 + 59).why?.includes("started 47 h ago") && idle(48 * 60).why?.includes("started 2 days ago"), "at a run's longest it is no longer at work; its age in hours up to two days, then days");
      ok(idle(10, { startedAt: "then" }).why === "at step work, with no start its record gives: longer than a run lasts, so unless the Mac slept through it, it is not at work, and no tick has settled it" && idle(10, { startedAt: "2026-12-14T15:00:00Z" }).stopped === "never settled" && idle(10, { startedAt: "then" }).rules.length === 1, "a record that gives no start is not taken to be at work");
      ok(idle(5 * 24 * 60, { step: "publish" }).why === "at step publish" && idle(5 * 24 * 60, { step: "publish" }).fate === "publish unfinished", "a run at its publish is step 0's to retry, however old: its step alone");
      ok(reportAt(rec({ pr: 12 }), NOTHING, facts()).why === null, "a run with a PR has none: how its PR fared says it");
      const noted = reportAt(rec({ outcome: "work-failure", gate: null, step: "review", notes: ["the worker's branch is over the runner's bounds: SECRET-PATH/x.bin"] }), NOTHING, null);
      ok(!JSON.stringify(noted).includes("SECRET-PATH") && !render([noted], summaryOf([noted])).includes("SECRET-PATH"), "a note's text (a path a commit holds) is in no report and no line printed");
      // A record is JSON from disk: an escape sequence or a line end in one of its words reaches no terminal.
      const ESC = String.fromCharCode(27);
      const odd = reportAt(rec({ run: `r${ESC}[2J`, ticket: `SMD-9${ESC}[31m`, outcome: "work-failure", gate: { pass: false, failed: [`commit${ESC}[0m\ngrammar`], ciCheckFiles: [] } }), NOTHING, null);
      const oddPr = reportAt(rec({ pr: 12, ci: { head: HEAD, failed: [`Brain${ESC}[0m\nChecks`] } }), NOTHING, null);
      const oddText = render([odd, oddPr], summaryOf([odd, oddPr]));
      ok(!oddText.includes(ESC) && !JSON.stringify([odd.run, odd.ticket, odd.why, oddPr.ci?.failed]).includes("\\u001b") && odd.why === "the gate failed: commit<U+001B>[0m grammar" && oddPr.ci?.failed.join() === "Brain<U+001B>[0m Checks" && oddText.split("\n").filter((l) => l.includes("grammar")).length === 1, "an escape sequence or a line end in a record's words is shown, never printed: each row stays one line");
      for (const [what, r] of [["a bound", rec({ outcome: "work-failure", gate: null, bound: `files${ESC}` as RunRecord["bound"] })], ["the step a run died at", rec({ outcome: "work-failure", gate: null, died: { step: `work${ESC}` as RunRecord["step"], at: "x" } })], ["the step a publish stopped at", rec({ outcome: "handed-over", gate: null, stop: { step: `push${ESC}`, final: true, acted: false, pushed: false } })]] as const) ok(reportAt(r, NOTHING, null).why?.includes("<U+001B>") && !reportAt(r, NOTHING, null).why?.includes(ESC), `${what} is shown the same way`);
      // A step is one of the runner's own: any other word in a record's step is not said at all, so no record can
      // write words of its own into a row or into the summary's count of where runs stopped.
      const forged = [`review${ESC}`, "work), 40 merged unchanged (0 at step x", 7, null].map((step) => reportAt(rec({ outcome: "work-failure", gate: null, step: step as RunRecord["step"] }), NOTHING, null));
      ok(forged.every((f) => f.why === "at no step the runner has" && f.stopped === "at no step the runner has") && !render(forged, summaryOf(forged)).includes("40 merged unchanged") && render(forged, summaryOf(forged)).includes("4 work failure (4 at no step the runner has)"), "a step that is none of the runner's (an escape sequence, words shaped like a summary line, a number, nothing) is said as no step the runner has");
    });

    await section("CI's first go at the commit the runner pushed: passed, passed on a re-run, failed, cut short, or not yet told", () => {
      const said = (c: GitHubFacts["ci"], r: Partial<RunRecord> = {}, head = HEAD): string => {
        const got = reportAt(rec({ pr: 12, ...r }), NOTHING, facts({ ci: c, head })).ci;
        return `${got?.result}|${got?.failed.join(",")}|${got?.from}`;
      };
      ok(said(ciFirst({ "Brain Checks": "passed", Release: "passed" })) === "passed||github", "every workflow's first go passed: passed");
      ok(said(ciFirst({ "Brain Checks": "passed" }, false)) === "passed||github", "a first go that passed stays a first-time pass, whatever a later re-run of it came to");
      ok(said(ciFirst({ "Brain Checks": "failed", Release: "passed" }, true)) === "passed on a re-run||github", "a first go failed and CI passes on the commit now: passed on a re-run, no first-time pass");
      ok(said(ciFirst({ "Brain Checks": "failed", Release: "passed" })) === "failed|Brain Checks|github", "a first go failed and CI doesn't pass there now: failed, by name");
      ok(said(ciFirst({ "Brain Checks": "cancelled", Release: "cancelled" }), {}, THIRD) === "cut short||github", "every first go that didn't pass was cancelled, and the PR's head has moved on (a later push cut them short): cut short, neither a pass nor a failure");
      ok(said(ciFirst({ "Brain Checks": "cancelled", Release: "cancelled" }, true), {}, THIRD) === "cut short||github", "cut short stays cut short, though a later run passes: the first go said nothing either way");
      ok(said(ciFirst({ "Brain Checks": "cancelled", Release: "cancelled" })) === "failed|Brain Checks,Release|github", "the same with the PR's head still the runner's commit: nothing was pushed after it, so the cancelled first goes failed (a job at its time limit, a person's cancel)");
      ok(said(ciFirst({ "Brain Checks": "cancelled" }, true, ["Brain Checks"])) === "passed on a re-run||github", "one cancelled with nothing pushed after it, then re-run to a pass: passed on a re-run");
      ok(said(ciFirst({ "Brain Checks": "failed", Release: "cancelled" }), {}, THIRD) === "failed|Brain Checks|github", "one failed and one was cut short: failed, the cut-short one not named");
      ok(said(ciFirst({ "Brain Checks": "cancelled", Release: "passed" }), {}, THIRD) === "cut short||github", "the commonest shape: one workflow passed and the other was cancelled by the next push");
      // GitHub doesn't say who cancelled a run. Three things show no push did: the head unmoved (above), the run
      // re-run, and step 0 having recorded CI on this commit, which it does only once every run there has finished
      // with the head unmoved.
      ok(said(ciFirst({ "Brain Checks": "cancelled" }, true, ["Brain Checks"]), {}, THIRD) === "passed on a re-run||github", "a first go cancelled, re-run to a pass, and the head moved on later (a job at its time limit, as all four real ones were): passed on a re-run, not cut short");
      ok(said(ciFirst({ "Brain Checks": "cancelled" }, false, ["Brain Checks"]), {}, THIRD) === "failed|Brain Checks|github" && said(ciFirst({ "Brain Checks": "cancelled", Release: "cancelled" }, false, ["Release"]), {}, THIRD) === "failed|Release|github", "re-run and not passing: failed; only the run that was re-run, the other cut short");
      ok(said(ciFirst({ "Brain Checks": "cancelled" }), { ci: { head: HEAD, failed: ["Brain Checks"] } }, THIRD) === "failed|Brain Checks|github", "a first go cancelled, the head moved on since, and step 0 had recorded CI failed on this commit: failed, as the ticket was told");
      ok(said(ciFirst({ "Brain Checks": "cancelled", Release: "cancelled" }), { ci: { head: HEAD, failed: ["Release"] } }, THIRD) === "failed|Brain Checks,Release|github" && said(ciFirst({ "Brain Checks": "cancelled" }), { ci: { head: HEAD, failed: [] } }, THIRD) === "failed|Brain Checks|github", "any word of step 0's for this commit, whichever workflow it names and a pass among them: every run there had finished before any push, so no cancelled first go was cut short");
      ok(said(ciFirst({ "Brain Checks": "cancelled" }), { ci: { head: OTHER, failed: ["Brain Checks"] } }, THIRD) === "cut short||github", "step 0's word for another commit leaves a run cut short");
      ok(said(ciFirst({ "Brain Checks": "passed" }), { ci: { head: HEAD, failed: ["Brain Checks"] } }) === "passed||github" && said(ciFirst({ "Brain Checks": "failed" }), { ci: { head: HEAD, failed: [] } }) === "failed|Brain Checks|github", "GitHub's first go stands over the record's word for the same commit, either way");
      ok(said({ ok: true, runs: 0, first: [], passingNow: false }) === "none||github", "no run on the commit: none");
      ok(said(ciFirst({ "Brain Checks": "unfinished", Release: "passed" })) === "unfinished||github" && said(ciFirst({ "Brain Checks": "unfinished", Release: "cancelled" }), {}, THIRD) === "unfinished||github", "a first go still going or queued, none failed: unfinished");
      ok(said(ciFirst({ "Brain Checks": "unfinished", Release: "failed" })) === "failed|Release|github" && said(ciFirst({ "Brain Checks": "unfinished", Release: "cancelled" })) === "failed|Release|github", "a first go that failed is no first-time pass whatever else is still going: failed comes before unfinished, so a run GitHub left queued for good hides no failure");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: HEAD, failed: [] } }) === "passed||record", "GitHub's CI unread, the record's word for this commit: passed, from the record");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: HEAD, failed: ["Brain Checks"] } }) === "failed|Brain Checks|record", "and failed, from the record");
      ok(said({ ok: false, detail: "GitHub answered 502" }, { ci: { head: OTHER, failed: [] } }) === "unread||github", "the record's word is for another commit: unread");
      ok(reportAt(rec({ pr: 12 }), NOTHING, facts({ ci: { ok: false, detail: "GitHub answered 502 (CI)" } })).unread.includes("GitHub answered 502 (CI)"), "a failed read of CI is said");
      ok(said(null, { head: null }) === "unread||github" && reportAt(rec({ pr: 12, ci: { head: HEAD, failed: [] } }), NOTHING, null).ci?.from === "record", "no commit to read it on: unread; GitHub not read at all: the record's word");
      ok(reportAt(rec(), NOTHING, null).ci === null, "a run with no PR has no CI");
      // One world, read with GitHub and without: a job cancelled at its time limit, which step 0 said failed, reads
      // failed both ways, and whether or not a person has pushed since.
      const limit = rec({ pr: 12, ci: { head: HEAD, failed: ["Brain Checks"] } });
      for (const [head, when] of [[HEAD, "nothing pushed since"], [THIRD, "a fix pushed since"]] as const) ok(reportAt(limit, NOTHING, facts({ state: "open", head, ci: ciFirst({ "Brain Checks": "cancelled" }) })).ci?.result === "failed" && reportAt(limit, NOTHING, null).ci?.result === "failed", `a job cancelled at its time limit, which step 0 had said failed, reads failed with GitHub read and with the record alone, ${when}`);
      const ESC = String.fromCharCode(27);
      const named = reportAt(rec({ pr: 12 }), NOTHING, facts({ ci: ciFirst({ [`Brain${ESC}[2J Checks`]: "failed" }) }));
      ok(named.ci?.failed.join() === "Brain<U+001B>[2J Checks" && reportAt(rec({ pr: 12 }), NOTHING, facts({ ci: { ok: false, detail: `no ${ESC}[2J ${"x".repeat(5_000)}` } })).unread.every((u) => !u.includes(ESC) && [...u].length === 300), "a workflow's name and a failed read's words are shown printable too, the words cut at 300 characters: second guards behind the GitHub reader's own");
    });

    await section("a run's time and cost", () => {
      const of = (more: Partial<RunRecord>, gh: GitHubFacts | null = null): Report => reportAt(rec(more), NOTHING, gh);
      ok(of({}).minutes === 30, "from its start to the end of its own work");
      ok(of({ pr: 12, outcome: "published", endedAt: "2026-12-17T15:00:00.000Z" }, facts()).minutes === 30, "a published run's time is its work's, not its PR's three days");
      ok(of({ pr: 12, outcome: "published", workEndedAt: undefined, endedAt: "2026-12-17T15:00:00.000Z" }, facts()).minutes === null, "a published run's record from before the work's end was kept: no time, never the PR's");
      ok(of({ workEndedAt: undefined, outcome: "work-failure", endedAt: "2026-12-14T15:12:00.000Z" }).minutes === 12, "a run with no PR, from before it was kept: its record's end, which the run itself wrote");
      ok(of({ workEndedAt: undefined, outcome: "work-failure", endedAt: "2026-12-14T15:12:00.000Z", died: { step: "work", at: "2026-12-14T15:12:00.000Z" } }).minutes === null, "one step 0 found dead: its end is when it was found, so no time");
      const at = (min: number): string => new Date(Date.parse("2026-12-14T15:00:00.000Z") + min * 60_000).toISOString();
      ok(RUN_MAX_MIN === 129 && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(129) }).minutes === 129 && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(130) }).minutes === null && of({ workEndedAt: undefined, outcome: "no-op", endedAt: at(36_654) }).minutes === null, "an old record whose end is further from its start than a run's own work lasts was settled by step 0 later (one read 36,654 minutes on the real records): no time");
      ok(of({ workEndedAt: at(200) }).minutes === 200, "a record that says when its work ended is believed, however long");
      ok(of({ workEndedAt: null, outcome: "work-failure", endedAt: at(12) }).minutes === null && of({ workEndedAt: null, outcome: "no-op", endedAt: at(35) }).minutes === null, "a record made since the work's end was kept, still null there: its work never ended by the run's own hand, and its end is whoever settled it's, so no time");
      ok(of({ pr: 12, outcome: "published", workEndedAt: undefined, endedAt: at(45) }, facts()).minutes === null, "an old published record whose PR ended within the hour is still timed by no PR's end");
      ok(of({ workEndedAt: "2026-12-14T14:00:00.000Z" }).minutes === null && of({ workEndedAt: "soon" }).minutes === null && of({ startedAt: "then" }).minutes === null, "an end before its start, or a time that isn't one: no time");
      const whole = of({ sessions: [session("worker", 4, 20), session("review", 0.5, 4), session("worker", 1.25, 6), session("review", 0.25, 2)] });
      ok(whole.costUsd === 6 && whole.costWhole && whole.sessions === 4 && !("turns" in whole), "the sessions' reported costs together; their turns are not summed (whether a resumed session's count is its own alone isn't measured)");
      for (const [what, s] of [["a session that never ended", session("worker", null, null, SESSION_UNENDED)], ["a cost not reported", session("review", null)], ["a cost that isn't a number", session("review", Number.NaN)], ["a negative cost", session("review", -1)]] as const) {
        const part = of({ sessions: [session("worker", 4), s] });
        ok(part.costUsd === 4 && part.costWhole === false, `${what}: the rest counted, the cost said not to be whole`);
      }
      ok(of({ sessions: [{ ...session("worker", 4), ended: SESSION_UNENDED }] }).costWhole === false && of({ sessions: [{ ...session("worker", 4), ended: SESSION_UNENDED }] }).costUsd === 0, "a cost on a session written as never ended isn't vouched for, nor counted");
      const none = of({ sessions: [] });
      ok(none.costUsd === 0 && none.costWhole && none.sessions === 0, "a run that started no session cost nothing");
    });

    await section("the review, the checks, the suites and the gate, as the record's counts", () => {
      const full = reportAt(rec({ review: { read: "findings", findings: 3, addressed: 2, added: 1, open: 2, resume: "taken" }, checks: { ran: 7, passed: 5, failed: 1, unended: 1 }, suites: { kind: "ran", results: [{ suite: "a", ok: true, ms: 1, note: null }, { suite: "b", ok: false, ms: 1, note: null }, { suite: "c", ok: null, ms: 1, note: "stopped" }] }, gate: { pass: true, failed: [], ciCheckFiles: ["scripts/fragments.ts", "db/config.mjs"] } }), NOTHING, null);
      ok(JSON.stringify(full.review) === JSON.stringify({ read: "findings", findings: 3, addressed: 2, added: 1, open: 2, resume: "taken" }) && JSON.stringify(full.checks) === JSON.stringify({ ran: 7, passed: 5, failed: 1, unended: 1 }), "the review's and the checks' counts as kept");
      ok(JSON.stringify(full.suites) === JSON.stringify({ ran: 3, passed: 1 }) && JSON.stringify(full.gate) === JSON.stringify({ pass: true, failed: [], ciCheckFiles: 2 }), "the suites that ran and passed (one with no exit is no pass), and the gate with its CI-relevant files counted");
      const bare = reportAt(rec({ gate: null }), NOTHING, null);
      ok(bare.review === null && bare.checks === null && bare.suites === null && bare.gate === null, "a record from before they were kept: none, not zeros");
      ok(reportAt(rec({ suites: { kind: "not-run", why: "there is no podman at /opt/x" } }), NOTHING, null).suites === "not run", "suites that didn't run: said, without the reason's path");
      const odd = reportAt(rec({ review: { read: "findings", findings: -1, addressed: 0, added: 0, open: 0, resume: "none" }, checks: { ran: 1.5, passed: 0, failed: 0, unended: 0 } } as Partial<RunRecord>), NOTHING, null);
      ok(odd.review === null && odd.checks === null, "counts that aren't counts (a record is JSON from disk): none");
      const words = (read: string, resume: string) => reportAt(rec({ review: { read, findings: 1, addressed: 0, added: 0, open: 1, resume } } as Partial<RunRecord>), NOTHING, null).review;
      ok(words("findings", "taken") !== null && words(`findings${String.fromCharCode(0x9b)}2J`, "taken") === null && words("findings", "x".repeat(1_000_000)) === null && words("Findings", "none") === null, "a review whose words aren't the run's own (a control character, a megabyte, another spelling) is no review the report reads");
      const long = reportAt(rec({ outcome: "work-failure", gate: { pass: false, failed: Array.from({ length: 100_000 }, (_, i) => `check ${i}`), ciCheckFiles: [] } }), NOTHING, null);
      ok(long.gate?.failed.length === 30 && (long.why ?? "").length < 4_000, "a list of a hundred thousand names in one record is read to its first thirty: no row is made megabytes wide");
      ok(reportAt(rec({ gate: { pass: true, failed: [], ciCheckFiles: Array.from({ length: 45 }, (_, i) => `scripts/check-${i}.ts`) } }), NOTHING, null).gate?.ciCheckFiles === 45, "a count is of the whole list: 45 files CI's checks load are 45, though only thirty names of a list are ever printed");
      ok(reportAt(rec({ gate: { pass: true, failed: [], ciCheckFiles: ["a.ts", 7, null, "b.ts"] as unknown as string[] } }), NOTHING, null).gate?.ciCheckFiles === 2 && reportAt(rec({ gate: { pass: true, failed: [], ciCheckFiles: "a.ts" as unknown as string[] } }), NOTHING, null).gate?.ciCheckFiles === 0, "of its strings alone, and none of a value that is no list");
    });

    await section("what a record shows left behind, once its run's rest is over", () => {
      const rules = (more: Partial<RunRecord>, beside: Beside, now: Date = LATER): string[] => reportOf(rec(more), beside, null, now).rules;
      const RUN = "runs/2026-12-14T15-00-00-000Z/";
      ok(rules({ outcome: "work-failure" }, { trees: ["clone", "suites"], token: "none" }).join() === `work trees left behind in ${RUN}: clone, suites`, "a settled run with its clone and suites checkout still there: named, with the directory they are in");
      ok(rules({ pr: 12 }, { trees: ["review"], token: "file" }).join() === `work trees left behind in ${RUN}: review` && rules({ step: "publish" }, { trees: ["clone"], token: "file" }).length === 1, "a published run, and one at its publish, should have none left either (their claims are still theirs)");
      ok(rules({ step: "work" }, { trees: ["clone", "review"], token: "file" }, new Date("2026-12-14T15:20:00.000Z")).length === 0, "a run still at work has its trees and its claim: nothing is left behind");
      ok(rules({ outcome: "work-failure" }, { trees: [], token: "file" }).join() === `its claim's token is still kept (claims/${CLAIM}.json), though the run is settled and owes no release`, "a settled run that owes nothing, its claim's token still kept: said with the token's file");
      ok(rules({ outcome: "work-failure", owed: [{ kind: "comment", why: "Linear is down", at: "2026-12-14T15:31:00.000Z" }] }, { trees: [], token: "file" }).length === 1, "one that owes a comment alone owes no release: its token is left behind");
      ok(rules({ outcome: "work-failure", owed: [{ kind: "comment", why: "x", at: "x" }, { kind: "release", why: "stable is down", at: "2026-12-14T15:31:00.000Z" }] }, { trees: [], token: "file" }).length === 0, "a settled run that still owes its release keeps its token rightly");
      const odd = reportAt(rec({ outcome: "work-failure" }), { trees: [], token: "odd" }, null);
      ok(odd.rules.length === 0 && odd.unread.join().includes("whether the token is still kept can't be told") && reportAt(rec({ outcome: "work-failure" }), { trees: [], token: "file" }, null).unread.length === 0, "a token path that holds no file, or can't be looked at, is no token kept: said as unread, not as left behind");
      ok(reportAt(rec({ pr: 12 }), { trees: [], token: "odd" }, null).unread.length === 0 && reportAt(rec({ step: "publish" }), { trees: [], token: "odd" }, null).unread.length === 0, "and said only of a settled run, the one kind whose token could be left behind");
      ok(rules({ outcome: "handed-over", claimEnd: "lost" }, NOTHING).join() === "its claim couldn't be released: the token was lost, so the claim held until its lease ran out (nothing to do now)", "a claim whose token was lost, so it couldn't be released: said as past");
      ok(rules({ pr: 12, branch: "michaelharris/smd-9-x" }, NOTHING).length === 0, "a record's branch that is none of the runner's is nothing left behind: the runner refuses any but its own before it pushes");
      // A run in the middle of ending: its outcome is written before its trees are deleted and its claim released.
      const after = (min: number): Date => new Date(Date.parse("2026-12-14T15:30:00.000Z") + min * 60_000);
      const ending: Beside = { trees: ["clone", "review"], token: "file" };
      const still = (more: Partial<RunRecord>, beside: Beside, now: Date): boolean => reportOf(rec(more), beside, null, now).settling;
      ok(REST_MIN === 30 && rules({ outcome: "work-failure" }, ending, after(2)).length === 0 && rules({ outcome: "work-failure" }, ending, after(REST_MIN - 1)).length === 0, "a run read two minutes after its work ended, its trees and token still there, is still ending: nothing left behind, up to the last minute of its rest");
      ok(still({ outcome: "work-failure" }, ending, after(2)) && still({ pr: 12 }, { trees: ["clone"], token: "file" }, after(2)) && !still({ outcome: "work-failure" }, NOTHING, after(2)) && !still({ pr: 12 }, { trees: [], token: "file" }, after(2)) && !still({ outcome: "work-failure" }, ending, after(REST_MIN)) && !still({ step: "work" }, ending, new Date("2026-12-14T15:20:00.000Z")) && !still({}, ending, after(2)), "and it is said to be settling while something is still beside it that would count: not with nothing there, not a published run's own token, not past its rest, not at work");
      ok(rules({ outcome: "work-failure" }, ending, after(REST_MIN)).length === 2 && rules({ pr: 12 }, ending, after(REST_MIN)).length === 1, "at its rest's end both are left behind (a published run's token is still its own)");
      ok(rules({ outcome: "work-failure", workEndedAt: undefined, endedAt: "2026-12-14T15:30:00.000Z" }, ending, after(2)).length === 0 && rules({ outcome: "work-failure", workEndedAt: null, endedAt: "2026-12-14T15:30:00.000Z" }, ending, after(REST_MIN)).length === 2, "a record with no end of its work is timed by its end: step 0's settling, whose own mending gets the same rest");
      ok(rules({ pr: 12, outcome: "published", endedAt: "2026-12-17T10:00:00.000Z" }, { trees: ["clone"], token: "none" }, new Date("2026-12-17T10:02:00.000Z")).length === 1, "a published run whose PR settled two minutes ago, its work three days over: its clone is left behind, timed by its work's end and not its PR's");
      ok(rules({ outcome: "work-failure", workEndedAt: undefined, endedAt: null }, ending, after(0)).length === 2 && rules({ outcome: "work-failure", workEndedAt: "soon" }, ending, after(0)).length === 2, "a record that says no time its work ended is taken as long over");
      ok(rules({ outcome: "work-failure" }, ending, after(-10)).length === 2 && !still({ outcome: "work-failure" }, ending, after(-10)) && rules({ outcome: "work-failure" }, ending, after(-600)).length === 2, "so is one whose work ended ten minutes ahead of the clock, or ten hours: a clock put back hides nothing");
      const justNow = (seconds: number): Date => new Date(Date.parse("2026-12-14T15:30:00.000Z") + seconds * 1000);
      ok(rules({ outcome: "work-failure" }, ending, justNow(-1)).length === 0 && still({ outcome: "work-failure" }, ending, justNow(-1)) && still({ outcome: "work-failure" }, ending, justNow(0)) && rules({ outcome: "work-failure" }, ending, justNow(-60)).length === 0 && rules({ outcome: "work-failure" }, ending, justNow(-61)).length === 2, "an end up to a minute ahead of the clock (a clock stepped back as the run ended) is an end just now: still settling, at the second it ended too");
      ok(still({ outcome: "work-failure" }, { trees: [], token: "file" }, justNow(60)) && !still({ outcome: "work-failure", owed: [{ kind: "release", why: "x", at: "x" }] }, { trees: [], token: "file" }, justNow(60)), "a token alone beside a settling run counts, unless its release is still owed");
    });

    await section("the summary: the pilot's measures over the runs", () => {
      const merged = reportAt(rec({ run: "r1", ticket: "SMD-1", pr: 11 }), NOTHING, facts());
      const changed = reportAt(rec({ run: "r2", ticket: "SMD-2", pr: 12, sessions: [session("worker", 6)], workEndedAt: "2026-12-14T15:50:00.000Z" }), NOTHING, facts({ commits: { ok: true, commits: [commit(HEAD), commit(OTHER)], more: false }, ci: ciFirst({ "Brain Checks": "failed" }) }));
      const closed = reportAt(rec({ run: "r3", ticket: "SMD-3", pr: 13, workEndedAt: "2026-12-14T15:10:00.000Z" }), NOTHING, facts({ state: "closed", head: THIRD, ci: ciFirst({ "Brain Checks": "cancelled" }) }));
      const open = reportAt(rec({ run: "r4", ticket: "SMD-4", pr: 14 }), NOTHING, facts({ state: "open", ci: ciFirst({ "Brain Checks": "unfinished" }) }));
      const failedFirst = reportAt(rec({ run: "r5", ticket: "SMD-5", outcome: "work-failure", sessions: [session("worker", null)], workEndedAt: undefined }), { trees: ["clone"], token: "none" }, null);
      const again = reportAt(rec({ run: "r6", ticket: "SMD-5", pr: 15 }), NOTHING, facts({ pr: { ok: false, detail: "GitHub answered 502 (PR #15)" }, commits: null, ci: null }));
      const reports = [merged, changed, closed, open, failedFirst, again];
      const s = summaryOf(reports);
      ok(s.runs === 6 && s.tickets === 5 && s.from === "2026-12-14T15:00:00.000Z", "the runs, and the tickets they were on");
      ok(JSON.stringify(s.prs) === JSON.stringify({ opened: 5, ended: 3, open: 2, mergedUnchanged: 1, mergedChanged: 1, mergedUnread: 0, closed: 1 }), `the PRs: opened, ended and open, merged unchanged and after changes, closed (${JSON.stringify(s.prs)})`);
      ok(JSON.stringify(s.ci) === JSON.stringify({ passed: 1, rerun: 0, failed: 1, judged: 2, cutShort: 1, unfinished: 1, none: 0, unread: 1, recordPassed: 0, recordFailed: 0 }), `CI on the runner's commit: one passed of two judged, one cut short, one unfinished, one unread (${JSON.stringify(s.ci)})`);
      ok(s.fates["work failure"] === 1 && s.fates["PR open"] === 2 && Object.values(s.fates).reduce((a, b) => a + b, 0) === 6, "every run in one fate");
      ok(Math.abs(s.costUsd - 24) < 1e-9 && s.costWhole === false && Math.abs((s.costPerMergedUsd ?? 0) - 12) < 1e-9, "the cost of every run, said not whole when one run's isn't, and over each merged PR (the failed runs' cost among it)");
      ok(s.minutes.timed === 5 && s.minutes.total === 150 && s.minutes.median === 30, "the time of the runs that say theirs, and its median");
      const five = s.perTicket.find((t) => t.ticket === "SMD-5");
      ok(s.perTicket.length === 5 && five?.runs === 2 && five.costUsd === 4.5 && five.costWhole === false && five.minutes === null && five.fate === "PR open", "a ticket run twice: its runs' cost together, no time when one run's is untold, and its latest run's fate");
      const twice = summaryOf([merged, { ...changed, ticket: "SMD-1" }]).perTicket[0];
      ok(twice?.runs === 2 && twice.costUsd === 10.5 && twice.minutes === 80, "a ticket run twice, each run with a cost and a time: both together");
      ok(JSON.stringify(s.rules) === JSON.stringify([{ run: "r5", ticket: "SMD-5", rule: "work trees left behind in runs/r5/: clone" }]) && s.unread.join() === "r6 (SMD-5): GitHub answered 502 (PR #15)", "what is left behind and the failed reads, each by its run");
      const empty = summaryOf([]);
      ok(empty.runs === 0 && empty.from === null && empty.costPerMergedUsd === null && empty.minutes.median === null && empty.costWhole, "no run: zeros, and no share made up");
      ok(summaryOf([merged, merged, changed, closed].map((r, i) => ({ ...r, minutes: [10, 20, 40, 80][i]! }))).minutes.median === 30, "an even number of runs: the median between the middle two");

      const text = render(reports, s, ["A note."]);
      ok(text.startsWith("The agent runner's runs: 6 on 5 ticket(s), started 2026-12-14 to 2026-12-14 (Central)\nA note."), "the text opens with the runs, their span by the Central day, and any note");
      ok(/^r2\s+SMD-2\s+merged after changes\s+#12 \+1\s+failed: Brain Checks\s+50 min\s+\$6\.00\b/m.test(text), "a row a run: how it fared, its PR and the commits added, CI, time and cost");
      ok(/^r5\s+SMD-5\s+work failure\s+–\s+–\s+–\s+not reported\s+–\s+–\s+–\s+at step gate$/m.test(text) && /^r1\s+SMD-1\s+merged unchanged\s+#11 \+0\s+passed\s+30 min\s+\$4\.50\s+–\s+–\s+–$/m.test(text), "a run with no PR: no time it doesn't say, a cost no session reported said so, and where it stopped in the last column, which a run with a PR leaves empty");
      ok(text.includes("merged unchanged      1 of 3 (33%) of the PRs that ended") && text.includes("CI passed first time  1 of 2 (50%) of the PRs whose first go GitHub shows ended on the runner's commit (0 passed only on a re-run, 1 failed; in neither: 1 cut short, 1 unfinished, 0 with no run, 1 unread)\n"), "the two shares, each with what it is a share of");
      ok(text.includes("runs with no PR       1: 1 work failure (1 at step gate)\n") && text.includes("at least $24.00 over 6 run(s), at least $12.00 for each PR merged so far (every run's cost over them; 2 PR(s) still open)\n") && text.includes("150 min over 5 of 6 run(s), median 30 min"), "the runs with no PR by fate, the cost and the time");
      ok(text.includes("left behind           1\n    r5 (SMD-5): work trees left behind in runs/r5/: clone\n") && text.includes(`not read here: ${NOT_READ}`), "what is left behind, each named, and what the report can't see");
      ok(/^ {2}SMD-5\s+2\s+at least \$4\.50\s+–\s+PR open$/m.test(text) && text.includes("Couldn't be read\n  r6 (SMD-5): GitHub answered 502 (PR #15)"), "each ticket, and what couldn't be read");
      // What can't be told either way: a merged PR whose commits are unread widens the share to a range, and CI by
      // the record's word alone is counted apart.
      const byRecord = (run: string, ci?: RunRecord["ci"]): Report => reportAt(rec({ run, ticket: run, pr: 30, outcome: "published", prEnd: { state: "merged", at: "2026-12-15T10:00:00.000Z" }, ci }), NOTHING, null);
      const reran = reportAt(rec({ run: "r9", ticket: "SMD-9", pr: 19 }), NOTHING, facts({ ci: ciFirst({ "Brain Checks": "failed" }, true) }));
      const blind = summaryOf([merged, byRecord("u1"), byRecord("u2", { head: HEAD, failed: [] }), byRecord("u3", { head: HEAD, failed: ["Brain Checks"] }), closed, reran]);
      const blindText = render([], blind);
      ok(blind.prs.ended === 6 && blind.prs.mergedUnchanged === 2 && blind.prs.mergedUnread === 3 && blindText.includes("merged unchanged      2 to 5 of 6 (33% to 83%) of the PRs that ended: 3 merged whose changes couldn't be read may be either\n") && blindText.includes("merged after changes  0 to 3\n"), "merged PRs whose commits couldn't be read may be either: the share is the range it lies in, over every PR that ended, and so is the count merged after changes");
      ok(JSON.stringify(blind.ci) === JSON.stringify({ passed: 1, rerun: 1, failed: 0, judged: 2, cutShort: 1, unfinished: 0, none: 0, unread: 1, recordPassed: 1, recordFailed: 1 }) && blindText.includes("CI passed first time  1 of 2 (50%) of the PRs whose first go GitHub shows ended on the runner's commit (1 passed only on a re-run, 0 failed; in neither: 1 cut short, 0 unfinished, 0 with no run, 1 unread; by the record's word alone, which tells no re-run and counts a cancelled run as failed: 1 passed, 1 failed)\n"), `a pass that took a re-run is in the share's base and not its count; CI by the record's word alone is in neither, and counted beside it (${JSON.stringify(blind.ci)})`);
      ok(summaryOf([{ ...merged, startedAt: "12" }, { ...changed, startedAt: "2026-12-15T02:00:00Z" }, { ...closed, startedAt: "2026-12-13T05:00:00.000Z" }]).from === "2026-12-13T05:00:00.000Z" && summaryOf([{ ...merged, startedAt: "12" }, { ...changed, startedAt: "2026-12-15T02:00:00Z" }, { ...closed, startedAt: "2026-12-13T05:00:00.000Z" }]).to === "2026-12-13T05:00:00.000Z" && summaryOf([{ ...merged, startedAt: "12" }]).from === null, "a start of \"12\", which a date parser reads as a date, or a time with no milliseconds, sets no end of the span: a time is one the runner writes");
      const odd = summaryOf([{ ...merged, startedAt: "then" }, { ...changed, startedAt: "2026-12-15T02:00:00.000Z" }, { ...closed, startedAt: "2026-12-13T05:00:00.000Z" }]);
      ok(odd.from === "2026-12-13T05:00:00.000Z" && odd.to === "2026-12-15T02:00:00.000Z" && render([], odd).startsWith("The agent runner's runs: 3 on 3 ticket(s), started 2026-12-12 to 2026-12-14 (Central)") && render([], summaryOf([{ ...merged, startedAt: "then" }])).startsWith("The agent runner's runs: 1 on 1 ticket(s)\n"), "the span is the earliest and latest start that read as times, each by its Central day; none when no start reads as one");
      const none = render([], empty);
      ok(none.includes("The agent runner's runs: 0 on 0 ticket(s)") && none.includes("merged unchanged      none yet") && none.includes("left behind           nothing the records show") && none.includes(NOT_READ) && !none.includes("Each ticket"), "no run: the summary still printed, its shares said as none yet");
    });

    await section("what is left beside a record, by name alone", () => {
      const d = dirs();
      const dir = addRun(d.state, "2026-12-14T15-00-00-000Z", (r) => { r.claimId = CLAIM; });
      const started = JSON.parse(readFileSync(recordFile(dir), "utf8")) as RunRecord;
      ok(started.workEndedAt === null && "workEndedAt" in started && reportAt({ ...started, outcome: "no-op", endedAt: new Date(Date.parse(started.startedAt) + 600_000).toISOString() }, NOTHING, null).minutes === null, "a record starts with the end of its work null (record.ts startRecord), so one settled before its work ended has no time");
      ok(JSON.stringify(besideOf(d.state, d.runner, rec())) === JSON.stringify({ trees: [], token: "none" }), "nothing left: no tree, no token");
      mkdirSync(clonePath(dir));
      symlinkSync("/nonexistent", suitesCheckout(dir));
      mkdirSync(claimsDir(d.runner), { mode: 0o700 });
      writeFileSync(join(claimsDir(d.runner), `${CLAIM}.json`), "{}", { mode: 0o600 });
      ok(JSON.stringify(besideOf(d.state, d.runner, rec())) === JSON.stringify({ trees: ["clone", "suites"], token: "file" }), "a clone, a link where the suites' checkout goes (never followed), and the claim's token file");
      writeFileSync(join(claimsDir(d.runner), "x.json"), "{}", { mode: 0o600 });
      ok(besideOf(d.state, d.runner, rec({ claimId: "../claims/x" })).token === "none" && besideOf(d.state, d.runner, rec({ claimId: null })).token === "none", "a claim id that isn't a uuid is never made a path; a run with no claim has no token");
      // A path that can't be looked at counts as there: only one that is not there is nothing left. (Root can look anywhere.)
      const shut = dirs();
      const shutDir = addRun(shut.state, "2026-12-14T15-00-00-000Z", () => {});
      chmodSync(shutDir, 0o000);
      let shutTrees: string[] = [];
      try {
        shutTrees = besideOf(shut.state, shut.runner, rec()).trees;
      } finally {
        chmodSync(shutDir, 0o700);
      }
      ok(process.getuid?.() === 0 || shutTrees.length === 4, "a run's directory that can't be searched: each of its trees counts as there, never as gone");
    });

    await section("the reads of GitHub a report makes", async () => {
      const calls: string[] = [];
      const gh = (over: Partial<ReportGitHub> = {}): ReportGitHub => ({
        pr: async (num, branch) => { calls.push(`pr ${num} ${branch}`); return { ok: true, state: "merged", head: HEAD }; },
        commits: async (num) => { calls.push(`commits ${num}`); return { ok: true, commits: [commit(HEAD)], more: false }; },
        ciFirst: async (sha) => { calls.push(`ci ${sha.slice(0, 4)}`); return { ok: true, runs: 1, first: [{ name: "Brain Checks", result: "passed", rerun: false }], passingNow: true }; },
        ...over,
      });
      ok((await githubFacts(gh(), rec())) === null && calls.length === 0, "a run with no PR: nothing is asked");
      const got = await githubFacts(gh(), rec({ pr: 12 }));
      ok(calls.join("; ") === `pr 12 ${BRANCH}; commits 12; ci aaaa` && got?.pr.ok === true && got.commits?.ok === true && got.ci?.ok === true, "a run with a PR: the PR by its number and branch, its commits, and CI on the commit the runner pushed");
      calls.length = 0;
      const unreadPr = await githubFacts(gh({ pr: async () => ({ ok: false, detail: "no" }) }), rec({ pr: 12 }));
      ok(unreadPr?.pr.ok === false && unreadPr.commits === null && unreadPr.ci === null && unreadPr.unasked === undefined && got?.unasked === undefined && calls.length === 0, "a PR that can't be read: nothing more is asked of it, so a GitHub that doesn't answer costs one request's wait");
      const ESC = String.fromCharCode(27);
      for (const branch of [`agent/smd-9-x${ESC}[2J`, "michaelharris/smd-9-x", "agent/foo", null as unknown as string]) {
        const got2 = await githubFacts(gh(), rec({ pr: 12, branch }));
        ok(got2?.pr.ok === false && !got2.pr.detail.includes(ESC) && got2.pr.detail.includes("isn't one the runner makes") && got2.commits === null && got2.ci === null && got2.unasked === true && calls.length === 0, `a record whose branch is ${JSON.stringify(branch)}, none the runner makes: GitHub is asked nothing, and the branch is in no word of the answer`);
      }
      const quoted = reportAt(rec({ pr: 12 }), NOTHING, { pr: { ok: false, detail: `PR #12 isn't the App's PR from x${ESC}[2J${ESC}]0;t${String.fromCharCode(7)}\nSummary` }, commits: null, ci: null });
      ok(quoted.unread.length === 1 && !/[\u0000-\u001f\u007f-\u009f]/.test(quoted.unread[0]!) && quoted.unread[0]!.includes("<U+001B>"), "GitHub's own words about a failed read are shown printable on one line, whatever they quote");
      calls.length = 0;
      const noHead = await githubFacts(gh(), rec({ pr: 12, head: "main" }));
      ok(noHead?.ci === null && !calls.some((c) => c.startsWith("ci")), "a record whose commit isn't a full id: CI isn't asked for");
      // A rework round's push (SMD-5327 PR 2a): what was made after the runner's own commit is judged from its last push, a
      // round's once it landed; CI's first go, the pilot's share, stays on the first run's commit (review pass 2).
      const round = (pushed: "yes" | "maybe" | "no"): NonNullable<RunRecord["rounds"]> => [{ n: 1, run: "rr", readAt: "2026-12-15T00:00:00.000Z", sessionStarted: true, pushedHead: THIRD, pushed, endedAt: "2026-12-15T01:00:00.000Z" }];
      for (const pushed of ["yes", "no", "maybe"] as const) {
        calls.length = 0;
        await githubFacts(gh(), rec({ pr: 12, rounds: round(pushed) }));
        ok(calls.includes("ci aaaa") && !calls.includes("ci cccc"), `a round whose push is ${pushed}: CI's first go asked for on the first run's commit, never the round's`);
      }
      const after = reportAt(rec({ pr: 12, rounds: round("yes") }), NOTHING, facts({ head: THIRD, commits: { ok: true, commits: [commit(HEAD), commit(THIRD)], more: false } }));
      ok(after.fate === "merged unchanged" && after.pr?.commitsAfter === 0, "merged with nothing after the round's push: merged unchanged, the round's commit the runner's own");
      const unsettled = reportAt(rec({ pr: 12, rounds: round("maybe") }), NOTHING, facts());
      ok(unsettled.pr?.changes === "unread" && unsettled.unread.some((u) => u.includes("whether a rework round's push landed isn't settled")), "a round's push unsettled: its changes unread, saying why");
      // The first run's first go cancelled, and a round's push since: the push cut it short, no failure of the first run's.
      const cancelled = reportAt(rec({ pr: 12, rounds: round("yes") }), NOTHING, facts({ head: THIRD, commits: { ok: true, commits: [commit(HEAD), commit(THIRD)], more: false }, ci: ciFirst({ "Brain Checks": "cancelled" }, false) }));
      ok(cancelled.ci?.result === "cut short", "a cancelled first go on the first run's commit, a round's push on the PR since: cut short, as any later push's");
      // GitHub not read: step 0's word stands for the first run's commit, never for a round's head (no first go).
      const byRecordWord = reportAt(rec({ pr: 12, rounds: round("yes"), ci: { head: HEAD, failed: ["Brain Checks"] } }), NOTHING, null);
      const roundWord = reportAt(rec({ pr: 12, rounds: round("yes"), ci: { head: THIRD, failed: ["Brain Checks"] } }), NOTHING, null);
      // Step 0 said a round's CI over the first run's: the first run's word, kept apart, still stands (review pass 3).
      const kept = reportAt(rec({ pr: 12, rounds: round("yes"), ci: { head: THIRD, failed: [] }, firstCi: { head: HEAD, failed: ["Brain Checks"] } }), NOTHING, null);
      ok(kept.ci?.result === "failed" && kept.ci.from === "record", "a round's CI said over the first run's: the first run's word, kept apart, is the first go's");
      ok(byRecordWord.ci?.result === "failed" && byRecordWord.ci.from === "record" && roundWord.ci?.result === "unread", "GitHub not read: step 0's word of CI on the first run's commit stands; its word on a round's head is no first go, so unread");
      const own = reportAt(rec({ outcome: "work-failure", claimId: null, round: { n: 2, published: "r0", pr: 12, claimId: CLAIM, startHead: HEAD, main: null, merged: null } }), NOTHING, null);
      ok(own.round?.n === 2 && own.round.pr === 12 && own.pr === null && render([own], summaryOf([own])).includes("round 2 on #12"), "a round's own record: its report names the round and the PR it worked, in the PR's column");
      const opened = reportAt(rec({ pr: 12 }), NOTHING, facts({ state: "open" }));
      ok(summaryOf([opened, own]).perTicket[0]?.fate === "PR open" && summaryOf([own]).perTicket[0]?.fate === "round ended short", "a ticket's latest run is its latest that is no round's: a round's row doesn't hide how its PR fared, and alone it stands (review pass 1)");
      // A round's own fates (SMD-5327 PR 2c-1): by the outcomes run.ts writes it, none added; a first run's unchanged.
      const roundOf = { n: 2, published: "r0", pr: 12, claimId: CLAIM, startHead: HEAD, main: HEAD, merged: null };
      const fateOfRound = (more: Partial<RunRecord>): string => reportAt(rec({ claimId: null, round: roundOf, ...more }), NOTHING, null).fate;
      const passedGate = { pass: true, failed: [], ciCheckFiles: [] };
      ok(fateOfRound({ outcome: "work-failure" }) === "round ended short" && fateOfRound({ outcome: "env-failure" }) === "round environment end" && fateOfRound({ outcome: "no-op" }) === "round no-op" && fateOfRound({ outcome: null, step: "gate", gate: passedGate, workEndedAt: "2026-12-22T00:00:00.000Z" }) === "round pushable", "a round's fates: ended short, environment end, no-op, and pushable at a gate that passed with no outcome, its work ended");
      // A round's push (SMD-5327 PR 2c-3a, round-push.ts `roundPush`): its two outcomes of its own, and its record at
      // `publish` with no outcome while the push is under way.
      ok(fateOfRound({ outcome: "published", step: "publish" }) === "round pushed" && fateOfRound({ outcome: "handed-over" }) === "round handed over" && fateOfRound({ outcome: "handed-over", step: "publish" }) === "round handed over" && reportAt(rec({ outcome: "handed-over" }), NOTHING, null).fate === "handed over" && reportAt(rec({ outcome: "published" }), NOTHING, null).fate === "unsettled", `a round's push: \`published\` is round pushed, \`handed-over\` round handed over; a first run's keep theirs (${fateOfRound({ outcome: "published", step: "publish" })}, ${fateOfRound({ outcome: "handed-over" })})`);
      ok(fateOfRound({ outcome: null, step: "publish", gate: passedGate, workEndedAt: "2026-12-22T00:00:00.000Z" }) === "round pushable" && fateOfRound({ outcome: null, step: "publish", gate: passedGate, workEndedAt: "2026-12-22T00:00:00.000Z", died: { step: "publish", at: "2026-12-22T00:00:00.000Z" } }) !== "round pushable", "a round at `publish` with no outcome, its push under way, is still pushable; one found dead there is not");
      ok(["prepare", "work", "end"].every((step) => fateOfRound({ outcome: null, step: step as RunRecord["step"], gate: passedGate, workEndedAt: "2026-12-22T00:00:00.000Z" }) === "unsettled"), "a round at any other step, its gate's verdict and its work's end notwithstanding, is not pushable: only `gate` and `publish` are (SMD-5327 PR 2c-3a)");
      ok(fateOfRound({ outcome: null, step: "gate", gate: passedGate, workEndedAt: null }) === "unsettled", "a round at its gate, passed, no outcome and its work not ended (still at step 7 or its suites, or killed there): not pushable, unsettled (review pass 1)");
      ok(fateOfRound({ outcome: null, step: "gate", gate: passedGate, workEndedAt: "2026-12-22T00:00:00.000Z", died: { step: "gate", at: "2026-12-22T00:00:00.000Z" } }) !== "round pushable" && fateOfRound({ outcome: null, step: "review" }) === "unsettled" && reportAt(rec({ outcome: "work-failure" }), NOTHING, null).fate === "work failure" && reportAt(rec({ outcome: "env-failure" }), NOTHING, null).fate === "environment failure", "a round found dead, or short of its gate, is not pushable; a first run's failures keep their fates");
    });

    await section("the command: what it refuses, and --help", async () => {
      const d = dirs();
      const refused = async (argv: string[], over: Partial<Io> = {}, at = d): Promise<string> => { const r = await drive(at, argv, over); return r.code === 2 && r.out === "" ? r.err : `NOT REFUSED AS IT SHOULD BE: exit ${r.code}, ${r.out.length} character(s) printed`; };
      ok((await refused(["--nope"])).includes("unknown option --nope"), "an option it doesn't know");
      ok((await refused([], { execArgv: ["--no-env-file", "--config=/dev/null"] })).includes(startFlagsProblem(["--no-env-file", "--config=/dev/null"]) ?? "no problem"), "Bun started with the two older flags: refused in the words every command gives (guard.ts startFlagsProblem)");
      for (const flag of START_FLAGS) ok((await refused([], { execArgv: START_FLAGS.filter((f) => f !== flag) })).includes(`(this start had no ${flag})`), `Bun started with every flag but ${flag}: refused, naming it`);
      ok((await refused([], { env: { NODE_OPTIONS: "--require x" } })).includes("the environment sets NODE_OPTIONS"), "an environment that could load code or reroute a request");
      for (const bad of ["yesterday", "2026-13-01", "2026-02-30", "26-12-14"]) ok((await refused(["--since", bad])).includes("--since takes a day, as YYYY-MM-DD"), `--since ${bad}: not a day`);
      const open = dirs();
      chmodSync(open.runner, 0o755);
      ok((await refused([], {}, open)).includes("must be its owner's alone"), "a runner directory others can read");
      ok((await refused([], {}, dirs(null))).includes("no config at") && (await refused([], {}, dirs(null))).includes("--no-github reads the records alone"), "no config, with GitHub to be read: said, with the way to read the records alone");
      const badConfig = dirs({ repo: "not a repo" });
      ok((await refused([], {}, badConfig)).includes("repo must be owner/name"), "a config that doesn't parse as the runner's");
      const help = await drive(d, ["--help"]);
      ok(help.code === 0 && help.out.includes("[--since <YYYY-MM-DD>] [--json] [--no-github]") && help.out.includes("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/report.ts "), "--help says its options, and how to start it, with the three flags (its usage is built in code, so no reading of text holds it)");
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
      ok(all.out.startsWith("The agent runner's runs: 2 on 2 ticket(s), started 2026-12-13 to 2026-12-14 (Central)") && all.out.indexOf("2026-12-14T02-00-00-000Z") < all.out.indexOf("2026-12-14T15-00-00-000Z"), "the runs oldest first, their span by the Central day (02:00 UTC on the 14th is the 13th's)");
      ok(/SMD-1\s+work failure\s+–\s+–\s+20 min\s+\$4\.00\s+–\s+–\s+–\s+the gate failed: commit grammar$/m.test(all.out) && /SMD-2\s+merged, changes unread\s+#12\s+passed\s+40 min\s+\$5\.00\s+2 found, 2 fixed, 0 open\s+4 run, 1 not passed\s+–$/m.test(all.out), "each run's row from its record: the PR's end and CI by the record's last word");
      ok(all.out.includes("1 record(s) couldn't be read, and are in no number below: 2026-12-14T16-00-00-000Z") && !all.out.includes("MODEL-TEXT-MARKER"), "a record that can't be read is named and counted nowhere; no note is printed");
      const since = await drive(d, ["--no-github", "--since", "2026-12-14"]);
      ok(since.out.startsWith("The agent runner's runs: 1 on 1 ticket(s)") && !since.out.includes("SMD-1 ") && since.out.includes("Only the runs started on 2026-12-14 (Central) or later; a run's name is its start in UTC."), "--since counts by the Central day: a run started at 02:00 UTC on the 14th is the 13th's");
      ok((await drive(d, ["--no-github", "--since=2026-12-13"])).out.startsWith("The agent runner's runs: 2 on 2"), "and the day before takes both");
      addRun(d.state, "2026-12-14T19-00-00-000Z", (r) => { r.ticket = "SMD-7"; r.startedAt = "then"; r.outcome = "no-op"; });
      const undated = await drive(d, ["--no-github", "--since", "2026-12-13"]);
      ok(undated.out.startsWith("The agent runner's runs: 2 on 2") && undated.out.includes("1 record(s) have no start time that reads as one, so --since leaves them out: 2026-12-14T19-00-00-000Z") && (await drive(d, ["--no-github"])).out.startsWith("The agent runner's runs: 3 on 3"), "a record whose start isn't a time: left out by --since and named, counted without it");
      for (const start of [null, 2026, ["2026-12-14T15:00:00.000Z"], "12", "2026-12-14"]) {
        updateRecord(runDir(d.state, "2026-12-14T19-00-00-000Z"), (r) => { r.startedAt = start as unknown as string; });
        ok((await drive(d, ["--no-github", "--since", "2026-12-13"])).out.includes("1 record(s) have no start time that reads as one"), `a start of ${JSON.stringify(start)} is no time the runner writes, though a looser reading would take it for one`);
      }
      rmSync(runDir(d.state, "2026-12-14T19-00-00-000Z"), { recursive: true });
      // A run is its directory: a record that names another run is read as its own directory's, trees and all.
      const lying = dirs(null);
      const mine = addRun(lying.state, "2026-12-14T15-00-00-000Z", (r) => { r.outcome = "work-failure"; r.endedAt = "2026-12-14T15:05:00.000Z"; r.workEndedAt = "2026-12-14T15:05:00.000Z"; r.run = "2026-12-14T16-00-00-000Z"; });
      const other = addRun(lying.state, "2026-12-14T16-00-00-000Z", (r) => { r.outcome = "work-failure"; r.endedAt = "2026-12-14T16:05:00.000Z"; r.workEndedAt = "2026-12-14T16:05:00.000Z"; });
      mkdirSync(clonePath(other));
      mkdirSync(join(mine, "review"));
      const told = await drive(lying, ["--no-github"]);
      ok(told.out.includes("2026-12-14T15-00-00-000Z (SMD-9): work trees left behind in runs/2026-12-14T15-00-00-000Z/: review") && told.out.includes("2026-12-14T16-00-00-000Z (SMD-9): work trees left behind in runs/2026-12-14T16-00-00-000Z/: clone") && told.out.includes("left behind           2"), "a record whose run field names another directory is still its own directory's run: each is charged its own tree");
      // A directory's name is whatever is on disk.
      const ESC = String.fromCharCode(27);
      const named = dirs(null);
      addRun(named.state, "2026-12-14T15-00-00-000Z", () => {});
      mkdirSync(join(runsDir(named.state), `torn${ESC}[2J`), { mode: 0o700 });
      writeFileSync(recordFile(join(runsDir(named.state), `torn${ESC}[2J`)), "{ torn", { mode: 0o600 });
      addRun(named.state, `undated${ESC}[7m`, (r) => { r.startedAt = "then"; });
      const shownNames = await drive(named, ["--no-github", "--since", "2026-12-01"]);
      ok(shownNames.code === 0 && !shownNames.out.includes(ESC) && shownNames.out.includes("torn<U+001B>[2J") && shownNames.out.includes("undated<U+001B>[7m"), "a run directory's name with an escape sequence in it is shown, never printed, in both notes");
      const asRows = await drive(named, ["--no-github"]);
      ok(!asRows.out.includes(ESC) && /^undated<U\+001B>\[7m\s+SMD-9\s/m.test(asRows.out) && !(await drive(named, ["--no-github", "--json"])).out.includes(ESC), "and in its row, and in the JSON");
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
      ok(/SMD-4\s+work failure\s.*\sat step prepare$/m.test(got.out) && gh.sent.length === 7 && gh.sent.filter((s) => s.url.includes("/pulls/13")).length === 1 && !gh.sent.some((s) => s.url.includes(OTHER)), "a run with no PR asks GitHub nothing: seven reads in all, three for each PR read whole and one for the one refused");
      ok(gh.sent.every((s) => s.auth === `Bearer ${READ_TOKEN}`) && !got.out.includes(READ_TOKEN) && !got.err.includes(READ_TOKEN), "the reads carry the read token, which is in no line printed, GitHub's own words quoting it included");
      ok(got.out.includes("PRs opened            3 (1 ended, 2 open)") && got.out.includes("merged unchanged      1 of 1 (100%) of the PRs that ended") && got.out.includes("CI passed first time  1 of 1 (100%)") && got.out.includes("(0 passed only on a re-run, 0 failed; in neither: 1 cut short, 0 unfinished, 0 with no run, 1 unread)"), "the summary over them");

      // A GitHub that doesn't answer is asked no further, once GITHUB_FAILS runs with a PR in a row had a read fail.
      const down = dirs();
      for (let i = 1; i <= 5; i++) addRun(down.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.ticket = `SMD-${i}`; r.startedAt = `2026-12-14T1${i}:00:00.000Z`; r.pr = 20 + i; r.head = HEAD; });
      const dead = stubGitHub(() => json({ message: "Server Error" }, 502));
      const stopped = await drive(down, [], { fetch: dead.fetch });
      ok(GITHUB_FAILS === 3 && stopped.code === 0 && dead.sent.length === 3 && dead.sent.map((s) => s.url).join() === [21, 22, 23].map((k) => `${api}/pulls/${k}`).join(), "GitHub answering none of three PRs in a row: three requests, one a run, and no more");
      ok(stopped.out.includes("GitHub was read no further once 3 runs with a PR, one after another, had a read of it fail (the last, 2026-12-14T13-00-00-000Z)") && /SMD-5\s+PR open\s+#25\s+unread/.test(stopped.out) && (stopped.out.match(/GitHub answered 502/g) ?? []).length === 3, "said, with the run it stopped after; the runs after it have the record's word, and only the reads made are listed as failed");
      const flaky = stubGitHub((url) => (url === `${api}/pulls/23` ? json(prRow(23, BRANCH, "open", false, HEAD)) : url.includes("/pulls/23/commits") ? json([{ sha: HEAD, parents: [{}] }]) : url.includes("/actions/runs") ? json({ total_count: 0, workflow_runs: [] }) : json({ message: "Server Error" }, 502)));
      const went = await drive(down, [], { fetch: flaky.fetch });
      ok(went.code === 0 && flaky.sent.length === 7 && !went.out.includes("GitHub was read no further") && /SMD-3\s+PR open\s+#23 \+0\s+none/.test(went.out), "a PR read between two failed pairs breaks the row: every run is asked for");
      // The PR and its commits answer, CI's runs never do: that counts toward the stop too.
      const noCi = stubGitHub((url) => {
        const pr = /\/pulls\/(\d+)$/.exec(url);
        if (pr) return json(prRow(Number(pr[1]), BRANCH, "open", false, HEAD));
        return url.includes("/commits") ? json([{ sha: HEAD, parents: [{}] }]) : json({ message: "Server Error" }, 502);
      });
      const half = await drive(down, [], { fetch: noCi.fetch });
      ok(half.code === 0 && noCi.sent.length === 9 && half.out.includes("GitHub was read no further once 3 runs with a PR, one after another, had a read of it fail") && /SMD-3\s+PR open\s+#23 \+0\s+unread/.test(half.out) && /SMD-5\s+PR open\s+#25\s+unread/.test(half.out), "a GitHub whose PRs answer and whose CI doesn't is read no further after three runs either: nine requests, not fifteen");
      const noCommits = stubGitHub((url) => {
        const pr = /\/pulls\/(\d+)$/.exec(url);
        if (pr) return json(prRow(Number(pr[1]), BRANCH, "open", false, HEAD));
        return url.includes("/commits") ? json({ message: "Server Error" }, 502) : json({ total_count: 0, workflow_runs: [] });
      });
      const third = await drive(down, [], { fetch: noCommits.fetch });
      ok(third.code === 0 && noCommits.sent.length === 9 && third.out.includes("GitHub was read no further once 3 runs with a PR") && /SMD-1\s+PR open\s+#21 \+\?\s+none/.test(third.out), "nor one whose commits alone don't answer: nine requests, and such a PR's cell says its commits couldn't be read (+?)");
      // A run GitHub was never asked about is no failed read: three records whose branch is none of the runner's, then
      // a healthy PR.
      const unasked = dirs();
      for (let i = 1; i <= 3; i++) addRun(unasked.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.ticket = `SMD-${i}`; r.pr = 20 + i; r.head = HEAD; r.branch = "michaelharris/not-the-runners"; });
      addRun(unasked.state, "2026-12-14T14-00-00-000Z", (r) => { r.ticket = "SMD-4"; r.pr = 24; r.head = HEAD; });
      const healthy = stubGitHub((url) => (url === `${api}/pulls/24` ? json(prRow(24, BRANCH, "closed", true, HEAD)) : url.includes("/commits") ? json([{ sha: HEAD, parents: [{}] }]) : json({ total_count: 0, workflow_runs: [] })));
      const afterThem = await drive(unasked, [], { fetch: healthy.fetch });
      ok(afterThem.code === 0 && healthy.sent.length === 3 && !afterThem.out.includes("GitHub was read no further") && /SMD-4\s+merged unchanged\s+#24 \+0/.test(afterThem.out) && (afterThem.out.match(/isn't one the runner makes/g) ?? []).length === 3, "three runs GitHub was not asked about count toward no stop: the PR after them is read, and each is said under what couldn't be read");
      // A run with no PR between failures neither counts nor breaks the row.
      const mixed = dirs();
      for (const [i, pr] of [[1, 21], [2, null], [3, 23], [4, null], [5, 25], [6, 26]] as const) addRun(mixed.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.ticket = `SMD-${i}`; if (pr !== null) { r.pr = pr; r.head = HEAD; } else { r.outcome = "no-op"; } });
      const gone = stubGitHub(() => json({ message: "Server Error" }, 502));
      const skipped = await drive(mixed, [], { fetch: gone.fetch });
      ok(gone.sent.length === 3 && skipped.out.includes("(the last, 2026-12-14T15-00-00-000Z)") && /SMD-6\s+PR open\s+#26\s+unread/.test(skipped.out), "the three are runs with a PR, one after another: a run with none between them is passed over");
      // A directory's name in the note of where the reads stopped.
      const escNames = dirs();
      for (let i = 1; i <= 3; i++) addRun(escNames.state, `r${i}${String.fromCharCode(27)}[2J`, (r) => { r.pr = 20 + i; r.head = HEAD; r.startedAt = `2026-12-14T1${i}:00:00.000Z`; });
      const escOut = await drive(escNames, [], { fetch: gone.fetch });
      ok(escOut.out.includes("(the last, r3<U+001B>[2J)") && !escOut.out.includes(String.fromCharCode(27)), "the run the reads stopped after is named printable, as every directory is");
      // CI's first go, end to end: a run GitHub lists at its second attempt, passing, whose first attempt failed.
      const re = dirs();
      addRun(re.state, "2026-12-14T15-00-00-000Z", (r) => { r.ticket = "SMD-2"; r.pr = 12; r.head = HEAD; });
      const rerun = stubGitHub((url) => (url === `${api}/pulls/12` ? json(prRow(12, BRANCH, "closed", true, HEAD)) : url.includes("/commits") ? json([{ sha: HEAD, parents: [{}] }]) : url === `${api}/actions/runs/777/attempts/1` ? json({ id: 777, run_attempt: 1, status: "completed", conclusion: "failure" }) : json({ total_count: 1, workflow_runs: [{ id: 777, name: "Brain Checks", status: "completed", conclusion: "success", head_sha: HEAD, workflow_id: 7, run_number: 1, run_attempt: 2 }] })));
      const reOut = await drive(re, [], { fetch: rerun.fetch });
      ok(rerun.sent.length === 4 && rerun.sent[3]!.url === `${api}/actions/runs/777/attempts/1` && /SMD-2\s+merged unchanged\s+#12 \+0\s+passed on a re-run/.test(reOut.out) && reOut.out.includes("CI passed first time  0 of 1 (0%)") && reOut.out.includes("(1 passed only on a re-run, 0 failed;"), "a run at its second attempt has its first asked for by itself: failed first and passing now is passed on a re-run, in the share's base and not its count");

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

    await section("what is left beside a record: every tree, and no claim id made a path", () => {
      const d = dirs();
      const dir = addRun(d.state, "2026-12-14T15-00-00-000Z", () => {});
      for (const p of [clonePath(dir), reviewCheckout(dir), suitesCheckout(dir), suitesInstallCheckout(dir)]) mkdirSync(p);
      ok(besideOf(d.state, d.runner, rec()).trees.join() === "clone,review,suites,suites-install", "each of the four work trees is looked for, and named");
      mkdirSync(claimsDir(d.runner), { mode: 0o700 });
      writeFileSync(join(claimsDir(d.runner), `${CLAIM}.json`), "{}", { mode: 0o600 });
      writeFileSync(join(claimsDir(d.runner), "x.json"), "{}", { mode: 0o600 });
      ok(besideOf(d.state, d.runner, rec({ claimId: `../claims/${CLAIM}` })).token === "none" && besideOf(d.state, d.runner, rec({ claimId: `${CLAIM}/../x` })).token === "none" && besideOf(d.state, d.runner, rec()).token === "file", "a claim id with a uuid inside it, after or before a path, is never made a path");
    });

    await section("a PR let go, its unread changes, and CI with no word", () => {
      const taken = reportAt(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "taken", at: "2026-12-15T10:00:00.000Z" } }), NOTHING, null);
      const handedByRecord = reportAt(rec({ pr: 12, outcome: "handed-over", prEnd: { state: "handed", at: "2026-12-15T10:00:00.000Z", to: "someone" } }), NOTHING, null);
      ok(taken.pr?.letGo === "taken" && handedByRecord.pr?.letGo === "handed" && reportAt(rec({ pr: 12 }), NOTHING, null).pr?.letGo === null, "a PR whose claim was taken, or that was handed over, by the record's word: let go, and how");
      ok(/#12 \(taken\)/.test(render([taken], summaryOf([taken]))) && /#12 \(handed\)/.test(render([handedByRecord], summaryOf([handedByRecord]))), "and its row says so beside the PR's number");
      const cut = reportAt(rec({ pr: 12 }), NOTHING, facts({ commits: { ok: true, commits: [commit(HEAD)], more: true } }));
      ok(cut.fate === "merged, changes unread" && cut.unread.join() === "PR #12 has as many commits as GitHub lists, so its changes can't be told", "a PR with as many commits as GitHub lists and no change in sight: its changes unread, and why is said");
      const noHead = reportAt(rec({ pr: 12, head: null }), NOTHING, facts({ ci: null }));
      ok(noHead.fate === "merged, changes unread" && noHead.unread.join() === "PR #12: the record names no commit the runner pushed, so its changes can't be told", "a record that names no commit: its PR's changes unread, and why is said");
      ok(reportAt(rec({ pr: 12 }), NOTHING, facts({ commits: { ok: false, detail: "GitHub answered 502 (PR #12's commits)" } })).unread.join() === "GitHub answered 502 (PR #12's commits)", "a failed read of a PR's commits is said");
      const escaped = reportAt(rec({ pr: 12 }), NOTHING, facts({ commits: { ok: false, detail: `no commits ${String.fromCharCode(27)}[2J` } })).unread;
      ok(escaped.join() === "no commits <U+001B>[2J", "and shown printable, as every failed read's words are");
      ok(JSON.stringify(reportAt(rec({ pr: 12 }), NOTHING, null).ci) === JSON.stringify({ result: "unread", failed: [], from: "record" }), "GitHub not read and no word of CI in the record: unread, from the record");
    });

    await section("where a run stopped: the reasons' order and their edges", () => {
      const why = (more: Partial<RunRecord>): string | null => reportAt(rec({ outcome: "work-failure", gate: null, ...more }), NOTHING, null).why;
      ok(why({ gate: { pass: false, failed: [], ciCheckFiles: [] } }) === "the gate failed: no check named", "a failed gate that names no check says so");
      ok(why({ step: "review", packages: { ok: true, installed: ["db"], failed: null } }) === "at step review", "an install that finished is no reason a run stopped: its step is");
      const reasons: Record<string, unknown> = { died: { step: "work", at: "2026-12-14T15:10:00.000Z" }, gate: { pass: false, failed: ["x"], ciCheckFiles: [] }, bound: "file", packages: { ok: false, installed: [], failed: "db" }, stop: { step: "push", final: true, acted: false, pushed: false }, step: "review" };
      const order = ["found dead at step work", "the gate failed: x", "over a bound: file", "the install of the base's packages failed", "its publish stopped at push", "at step review"];
      const keys = ["died", "gate", "bound", "packages", "stop"];
      ok(order.every((want, i) => why(Object.fromEntries(Object.entries(reasons).filter(([k]) => !keys.slice(0, i).includes(k))) as Partial<RunRecord>) === want), "a record with several reasons says the first of: death, gate, bound, install, publish, step");
    });

    await section("time, cost and the record's words at their edges", () => {
      const of = (more: Partial<RunRecord>): Report => reportAt(rec(more), NOTHING, null);
      const at = (min: number): string => new Date(Date.parse("2026-12-14T15:00:00.000Z") + min * 60_000).toISOString();
      ok(of({ outcome: "passed", workEndedAt: at(30), endedAt: at(80) }).minutes === 30, "a record with both ends and no PR: the end of its work is read, not a later settling");
      ok(of({ workEndedAt: at(0) }).minutes === 0, "work that ended the moment it started took 0 minutes, not none");
      const free = of({ sessions: [session("worker", 4), session("review", 0)] });
      ok(free.costUsd === 4 && free.costWhole === true, "a session that reported a cost of 0 leaves the cost whole");
      ok(JSON.stringify(of({ outcome: "work-failure", gate: { pass: false, failed: ["commit grammar"], ciCheckFiles: [] } }).gate) === JSON.stringify({ pass: false, failed: ["commit grammar"], ciCheckFiles: 0 }), "a failed gate in the report: not passed, its failed checks by name");
      const goodReview = { read: "findings", findings: 1, addressed: 1, added: 0, open: 0, resume: "taken" };
      const goodChecks = { ran: 2, passed: 1, failed: 1, unended: 0 };
      ok(of({ review: goodReview } as Partial<RunRecord>).review !== null && Object.keys(goodReview).every((k) => of({ review: { ...goodReview, [k]: k === "read" || k === "resume" ? 7 : "1" } } as unknown as Partial<RunRecord>).review === null), "a review with any one field of the wrong kind: none");
      ok(of({ checks: goodChecks }).checks !== null && Object.keys(goodChecks).every((k) => of({ checks: { ...goodChecks, [k]: null } } as unknown as Partial<RunRecord>).checks === null), "checks with any one count missing: none");
      const ESC = String.fromCharCode(27);
      const oddStart = of({ startedAt: `${ESC}[2J2026-12`, branch: `agent/${ESC}[31m` });
      ok(!oddStart.startedAt.includes(ESC) && !oddStart.branch.includes(ESC) && !render([oddStart], summaryOf([oddStart])).includes(ESC), "an escape sequence in a record's start or branch is in no report and no line printed");
      const long = of({ ticket: "T".repeat(121), outcome: "work-failure", gate: { pass: false, failed: ["c".repeat(121), "d".repeat(120)], ciCheckFiles: [] } });
      ok(long.ticket === `${"T".repeat(119)}…` && long.gate?.failed.join() === `${"c".repeat(119)}…,${"d".repeat(120)}`, "a word of a record's is cut at 120 characters, one of 120 kept whole");
    });

    await section("the summary's counts, each told from its neighbours", () => {
      const base = reportAt(rec(), NOTHING, null);
      // Each fate a different number of times, a PR's fates with a PR: no two counts are equal, so none can stand in
      // for another.
      const byFate = FATES.flatMap((fate, i) => Array.from({ length: i + 1 }, (_, k): Report => ({ ...base, why: null, stopped: null, run: `f${i}-${k}`, ticket: `SMD-${i}`, fate, pr: i < 5 ? { number: 100 + i * 10 + k, state: "open", changes: "unread", commitsAfter: null, mergedAfter: null, mergesAfter: null, letGo: null, from: "record" } as unknown as Report["pr"] : null })));
      const sf = summaryOf(byFate);
      ok(FATES.every((fate, i) => sf.fates[fate] === i + 1) && JSON.stringify(sf.prs) === JSON.stringify({ opened: 15, ended: 10, open: 5, mergedUnchanged: 1, mergedChanged: 2, mergedUnread: 3, closed: 4 }), `the PRs' counts over one, two, three, four and five of each fate: ended is merged and closed (${JSON.stringify(sf.prs)})`);
      const tf = render([], sf);
      const line = (label: string, value: string): string => `\n${`  ${label}`.padEnd(24)}${value}\n`;
      ok(tf.includes(line("PRs opened", "15 (10 ended, 5 open)")) && tf.includes(line("merged unchanged", "1 to 4 of 10 (10% to 40%) of the PRs that ended: 3 merged whose changes couldn't be read may be either")) && tf.includes(line("merged after changes", "2 to 5")) && tf.includes(line("closed unmerged", "4")), "and their four lines");
      ok(tf.includes(line("runs with no PR", "156: 6 publish unfinished, 7 gate passed, not published, 8 work failure, 9 environment failure, 10 handed over, 11 no-op, 12 round pushable, 13 round ended short, 14 round environment end, 15 round no-op, 16 round pushed, 17 round handed over, 18 unsettled")), "the runs with no PR: how many, then each fate in the fates' order");
      // Where the runs with no PR stopped, within each fate: the most runs first, then by name.
      const stops: [Report["fate"], string, number][] = [["work failure", "at the gate", 3], ["work failure", "over a bound", 1], ["work failure", "found dead", 1], ["environment failure", "at the install", 2], ["gate passed, not published", "found dead", 1]];
      const byStop = stops.flatMap(([fate, stopped, n]) => Array.from({ length: n }, (_, k): Report => ({ ...base, run: `s-${stopped}-${k}`, fate, stopped, why: stopped, pr: null })));
      const plain = Array.from({ length: 2 }, (_, k): Report => ({ ...base, run: `s-plain-${k}`, fate: "gate passed, not published", stopped: null, why: null, pr: null }));
      const ss = summaryOf([...byStop, ...plain]);
      ok(JSON.stringify(ss.stopped) === JSON.stringify([{ fate: "gate passed, not published", where: "found dead", runs: 1 }, { fate: "work failure", where: "at the gate", runs: 3 }, { fate: "work failure", where: "found dead", runs: 1 }, { fate: "work failure", where: "over a bound", runs: 1 }, { fate: "environment failure", where: "at the install", runs: 2 }]) && render([], ss).includes(line("runs with no PR", "10: 3 gate passed, not published (1 found dead), 5 work failure (3 at the gate, 1 found dead, 1 over a bound), 2 environment failure (2 at the install)")), `the runs with no PR by where they stopped, within each fate: a reboot and a bound told from a failed gate, and a pass that stopped nowhere counted in its fate alone (${JSON.stringify(ss.stopped)})`);
      ok(summaryOf([{ ...base, fate: "work failure", stopped: "at the gate", pr: { number: 1 } as unknown as Report["pr"] }]).stopped.length === 0, "a run with a PR is counted at no stopping place");
      const results = ["passed", "passed on a re-run", "failed", "cut short", "unfinished", "none", "unread"] as const;
      const byCi = results.flatMap((result, i) => Array.from({ length: i + 1 }, (_, k): Report => ({ ...base, run: `c${i}-${k}`, fate: "PR open", pr: { number: 1 } as unknown as Report["pr"], ci: { result, failed: [], from: "github" } })));
      const wordOf = (result: "passed" | "failed" | "unread", n: number): Report[] => Array.from({ length: n }, (_, k): Report => ({ ...base, run: `w-${result}-${k}`, fate: "PR open", pr: { number: 1 } as unknown as Report["pr"], ci: { result, failed: [], from: "record" } }));
      const sc = summaryOf([...byCi, ...wordOf("passed", 8), ...wordOf("failed", 9), ...wordOf("unread", 10)]);
      ok(JSON.stringify(sc.ci) === JSON.stringify({ passed: 1, rerun: 2, failed: 3, judged: 6, cutShort: 4, unfinished: 5, none: 6, unread: 17, recordPassed: 8, recordFailed: 9 }), `CI's counts over one to seven of each result as GitHub shows it, and eight to ten by the record's word: the share's base is GitHub's passed, re-run and failed alone, and unread is unread from either (${JSON.stringify(sc.ci)})`);
      ok(render([], sc).includes(line("CI passed first time", "1 of 6 (17%) of the PRs whose first go GitHub shows ended on the runner's commit (2 passed only on a re-run, 3 failed; in neither: 4 cut short, 5 unfinished, 6 with no run, 17 unread; by the record's word alone, which tells no re-run and counts a cancelled run as failed: 8 passed, 9 failed)")) && !render([], summaryOf(byCi)).includes("by the record's word") && render([], summaryOf([...byCi, ...wordOf("failed", 2)])).includes("by the record's word alone, which tells no re-run and counts a cancelled run as failed: 0 passed, 2 failed)") && render([], summaryOf([...byCi, ...wordOf("passed", 2)])).includes(": 2 passed, 0 failed)"), "and its line, the record's part said when either of its counts is above none");
      const pct = (n: number, of: number): string => /merged unchanged\s+(.*) of the PRs/.exec(render([], summaryOf([...Array.from({ length: n }, (_, k): Report => ({ ...base, run: `a${k}`, fate: "merged unchanged", pr: { number: 1 } as unknown as Report["pr"] })), ...Array.from({ length: of - n }, (_, k): Report => ({ ...base, run: `b${k}`, fate: "closed unmerged", pr: { number: 1 } as unknown as Report["pr"] }))])))?.[1] ?? "";
      ok(pct(199, 200) === "199 of 200 (99%)" && pct(1, 200) === "1 of 200 (1%)" && pct(1, 201) === "1 of 201 (1%)" && pct(200, 200) === "200 of 200 (100%)" && pct(0, 3) === "0 of 3 (0%)" && pct(2, 3) === "2 of 3 (67%)", "a percent is never 100 short of all, nor 0 above none");
      ok(summaryOf([{ ...base, run: "x", pr: null, ci: { result: "passed", failed: [], from: "github" } }]).ci.passed === 0, "a run with no PR is in no count of CI's");
      // The cost for each merged PR is every run's cost, the runs with no PR among them, over every merged PR, one
      // whose changes are unread among them.
      const day = (d: number): string => `2026-12-${d}T15:00:00.000Z`;
      const mk = (i: number, more: Partial<RunRecord>, gh: GitHubFacts | null): Report => reportAt(rec({ run: `p${String(i).padStart(2, "0")}`, ticket: `SMD-${100 + i}`, startedAt: day(10 + i), ...more }), NOTHING, gh);
      const many = [mk(0, { pr: 30 }, facts()), mk(1, { pr: 31 }, facts({ commits: { ok: false, detail: "no commits" } })), mk(2, { outcome: "work-failure" }, null), mk(3, { outcome: "env-failure" }, null), mk(4, { pr: 34 }, facts({ state: "closed" }))];
      const ms = summaryOf(many);
      ok(Math.abs((ms.costPerMergedUsd ?? 0) - (5 * 4.5) / 2) < 1e-9 && ms.from === day(10) && ms.to === day(14), "the cost for each merged PR is every run's cost, a failed run's among it, over the merged PRs, one with its changes unread among them; the span is the first start to the last");
      const mt = render(many, ms);
      ok(mt.startsWith("The agent runner's runs: 5 on 5 ticket(s), started 2026-12-10 to 2026-12-14 (Central)\n") && /^run\s+ticket\s+how it fared\s+PR\s+CI\s+time\s+cost\s+review\s+worker's checks\s+suites\s+where it stopped$/m.test(mt) && mt.includes("\n\nA PR's +N counts the commits made on it after the runner's own, merges aside (rewritten: the runner's commit is no longer among them; +?: they couldn't be read); (handed) or (taken): the runner let the PR go while it was open. A worker's check is each bun or bunx call it made, a red run before its fix among them.\n\nSummary\n") && /\n\nEach ticket\n {2}ticket\s+runs\s+cost\s+time\s+its latest run\n/.test(mt), "the text's span from the first day to the last, and its headings: the runs' columns, the +N note, the summary's and each ticket's");
      ok(NOT_READ.includes("a touch of stable or the canary") && NOT_READ.includes("a push of anything but the run's own agent/ branch") && NOT_READ.includes("tokens"), "what the report can't see, by its three names");
    });

    await section("a row's cells, each form", () => {
      // A run that passed its gate stopped nowhere, so its row ends at the suites' cell.
      const of = (more: Partial<RunRecord>): Report => reportAt(rec({ outcome: "passed", ...more }), NOTHING, null);
      const cell = (r: Report): string => render([r], summaryOf([r])).split("\n")[3] ?? "";
      ok(/\s9 run, 1 not passed\s+–$/.test(cell(of({ checks: { ran: 9, passed: 8, failed: 1, unended: 0 } }))) && /\s6 run, 5 not passed\s+–$/.test(cell(of({ checks: { ran: 6, passed: 1, failed: 2, unended: 3 } }))), "the worker's checks: how many it ran and how many did not pass, a failed one and one that never ended alike");
      const prCell = (gh: GitHubFacts | null, more: Partial<RunRecord> = {}): string => cell(reportAt(rec({ pr: 12, ...more }), NOTHING, gh));
      ok(/\s#12 \+0\s/.test(prCell(facts())) && /\s#12 rewritten\s/.test(prCell(facts({ commits: { ok: true, commits: [commit(OTHER)], more: false } }))) && /\s#12 \+\?\s/.test(prCell(facts({ commits: { ok: false, detail: "x" } }))) && /\s#12\s{2}/.test(prCell(null)), "a PR's cell: +N; rewritten when the runner's commit is no longer among its commits; +? when GitHub was read and they couldn't be; the number alone when GitHub wasn't read");
      const R = (read: string, findings: number, addressed: number, added: number, open: number): RunRecord["review"] => ({ read, findings, addressed, added, open, resume: "none" }) as RunRecord["review"];
      ok(/\bdid not finish\s+–\s+–$/.test(cell(of({ review: R("unfinished", 0, 0, 0, 0) }))), "a review that did not finish");
      ok(/\bunread, 1 open\s+–\s+–$/.test(cell(of({ review: R("unparsed", 0, 0, 0, 1) }))) && /\bunread, 0 open\s+–\s+–$/.test(cell(of({ review: R("empty", 0, 0, 0, 0) }))), "a report the runner couldn't read, unparsed or empty: unread, with what is listed open");
      ok(/\bno findings\s+–\s+–$/.test(cell(of({ review: R("none", 0, 0, 0, 0) }))) && /\b0 found, 0 fixed, 1 open\s+–\s+–$/.test(cell(of({ review: R("none", 0, 0, 0, 1) }))), "no findings, unless a line is listed open");
      ok(/\b3 found, 2 fixed, 4 open\s+–\s+–$/.test(cell(of({ review: R("findings", 3, 2, 1, 4) }))), "found, fixed and open, each its own count");
      const suitesRan = of({ suites: { kind: "ran", results: [{ suite: "a", ok: true, ms: 1, note: null }, { suite: "b", ok: false, ms: 1, note: null }, { suite: "c", ok: null, ms: 1, note: "stopped" }] } });
      ok(/\s1 of 3 passed$/.test(cell(suitesRan)) && /\snot run$/.test(cell(of({ suites: { kind: "not-run", why: "x" } }))), "the suites' cell: how many passed of those that ran, or that they did not run");
      const twoFailed = reportAt(rec({ pr: 12 }), NOTHING, facts({ ci: ciFirst({ "Brain Checks": "failed", Release: "failed" }) }));
      ok(cell(twoFailed).includes("  failed: Brain Checks, Release  "), "two failed workflows, each named");
      ok(/\spassed on a re-run\s/.test(cell(reportAt(rec({ pr: 12 }), NOTHING, facts({ ci: ciFirst({ "Brain Checks": "failed" }, true) })))), "a pass that took a re-run says so in its cell");
      const noSession = of({ outcome: "work-failure", sessions: [], workEndedAt: "2026-12-14T15:12:36.000Z" });
      ok(/\s13 min\s+\$0\.00\s/.test(cell(noSession)), "a run that started no session cost $0.00, and 12.6 minutes is said as 13");
      const third = summaryOf([reportAt(rec({ run: "a", pr: 1 }), NOTHING, facts()), reportAt(rec({ run: "b", pr: 2 }), NOTHING, facts()), reportAt(rec({ run: "c", pr: 3 }), NOTHING, facts({ state: "closed" }))]);
      ok(render([], third).includes("2 of 3 (67%) of the PRs that ended"), "a share is rounded to the nearest percent");
      ok(summaryOf([5, 10, 100].map((minutes, i) => ({ ...noSession, run: `m${i}`, minutes }))).minutes.median === 10, "the median is of numbers, not of their text");
      const none = render([], summaryOf([]));
      const line = (label: string, value: string): string => `\n${`  ${label}`.padEnd(24)}${value}\n`;
      ok(!none.includes("how it fared") && !none.includes("Couldn't be read") && none.includes(line("runs with no PR", "0")) && none.includes(line("time", "– over 0 of 0 run(s)")) && none.includes(line("cost", "$0.00 over 0 run(s)")), "no run: no table of runs, nothing listed unread, and the rows with no number say so");
    });

    await section("the command's refusals by exit code, its notes, and what it reads beside a record", async () => {
      const d = dirs();
      const nope = await drive(d, ["--nope"]);
      ok(nope.code === 2 && nope.out === "" && nope.err.startsWith("report: unknown option --nope"), "a refusal exits 2 and prints nothing but its reason");
      const oddDay = await drive(d, ["--since", "+010000-01"]);
      ok(oddDay.code === 2 && oddDay.err.includes("--since takes a day"), "--since +010000-01, which reads back as itself, is not a day");
      const early = await drive(dirs(null), ["--since", "yesterday"]);
      ok(early.code === 2 && early.err.includes("--since takes a day") && !early.err.includes("no config"), "a bad --since is refused before the config is looked for");

      const b = dirs(null);
      const bdir = addRun(b.state, "2026-12-14T15-00-00-000Z", (r) => { r.outcome = "work-failure"; r.startedAt = "2026-12-14T15:00:00.000Z"; r.endedAt = "2026-12-14T15:05:00.000Z"; r.workEndedAt = "2026-12-14T15:05:00.000Z"; r.claimId = CLAIM; });
      mkdirSync(clonePath(bdir));
      mkdirSync(claimsDir(b.runner), { mode: 0o700 });
      writeFileSync(join(claimsDir(b.runner), `${CLAIM}.json`), "{}", { mode: 0o600 });
      const left = await drive(b, ["--no-github"]);
      ok(left.out.includes(`\n${"  left behind".padEnd(24)}2\n    2026-12-14T15-00-00-000Z (SMD-9): work trees left behind in runs/2026-12-14T15-00-00-000Z/: clone\n    2026-12-14T15-00-00-000Z (SMD-9): its claim's token is still kept (claims/${CLAIM}.json), though`), "the command reads what is left beside each record: a clone and a claim's token left by a settled run, both said");
      const soon = await drive(b, ["--no-github"], { now: () => new Date("2026-12-14T15:07:00.000Z") });
      ok(soon.code === 0 && soon.out.includes(`\n${"  left behind".padEnd(24)}nothing the records show (1 run(s) ended less than 30 minutes ago with something still beside them: not judged yet)\n`) && !left.out.includes("not judged yet") && render([], summaryOf([{ ...reportAt(rec({ outcome: "work-failure" }), { trees: ["clone"], token: "none" }, null), run: "x" }, { ...reportAt(rec(), NOTHING, null), settling: true }])).includes(`\n${"  left behind".padEnd(24)}1 (1 run(s) ended less than 30 minutes ago`), "read two minutes after that run's work ended, the same directories show nothing left behind, and say a run is not judged yet: the command takes its own time");
      for (const name of ["2026-12-14T16-00-00-000Z", "2026-12-14T17-00-00-000Z"]) {
        mkdirSync(join(runsDir(b.state), name), { mode: 0o700 });
        writeFileSync(recordFile(join(runsDir(b.state), name)), "{ torn", { mode: 0o600 });
      }
      addRun(b.state, "2026-12-14T19-00-00-000Z", (r) => { r.startedAt = "then"; r.outcome = "no-op"; });
      const j = JSON.parse((await drive(b, ["--no-github", "--json", "--since", "2026-12-13"])).out) as { notes?: string[] };
      ok(Array.isArray(j.notes) && j.notes.length === 4 && j.notes[0] === "GitHub was not read (--no-github): a PR's state and CI are the record's last word, and its changes are unread, but for a PR whose record kept what GitHub said when it merged or closed." && j.notes[1] === "Only the runs started on 2026-12-13 (Central) or later; a run's name is its start in UTC." && j.notes[2] === "1 record(s) have no start time that reads as one, so --since leaves them out: 2026-12-14T19-00-00-000Z" && j.notes[3] === "2 record(s) couldn't be read, and are in no number below: 2026-12-14T16-00-00-000Z, 2026-12-14T17-00-00-000Z", `--json carries the notes; unreadable records are named oldest first; an undated record is named once, not as unreadable too (${JSON.stringify(j.notes)})`);

      const notesOf = async (at: { state: string; runner: string }, over: Partial<Io> = {}): Promise<string[]> => (JSON.parse((await drive(at, ["--json"], over)).out) as { notes: string[] }).notes;
      const down = dirs();
      for (let i = 1; i <= 3; i++) addRun(down.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.pr = 20 + i; r.head = HEAD; });
      ok((await notesOf(down, { fetch: stubGitHub(() => json({ message: "Server Error" }, 502)).fetch })).join("|") === "GitHub was read no further once 3 runs with a PR, one after another, had a read of it fail (the last, 2026-12-14T13-00-00-000Z): the runs after it have the record's last word, or what it kept of GitHub's.", "the note that GitHub was read no further, whole");
      const noApp = dirs({ githubAppId: null, githubAppInstallationId: null, githubAppSlug: null });
      addRun(noApp.state, "2026-12-14T15-00-00-000Z", () => {});
      ok((await notesOf(noApp)).join("|") === "The config names no GitHub App, so no PR is the runner's to read: a PR's state and CI are the record's last word.", "the note that the config names no App, whole");
      const badToken = dirs();
      writeFileSync(join(badToken.runner, "github.token"), "not a token\n", { mode: 0o600 });
      addRun(badToken.state, "2026-12-14T15-00-00-000Z", () => {});
      const tokenNotes = await notesOf(badToken);
      ok(tokenNotes.length === 1 && /^The read token couldn't be read, so GitHub is read without one: \S/.test(tokenNotes[0] ?? ""), "the note that the read token couldn't be read says why");
      const tokenText = await drive(badToken, []);
      ok((tokenNotes[0] ?? "").includes("one: github.token doesn't hold") && !tokenText.out.includes(root) && !(await drive(badToken, ["--json"])).out.includes(root), "and names the file alone: no path of this machine is in the report, as text or as JSON");
      // A record's PR number that is none is sent to GitHub in no request.
      const oddPr = dirs();
      for (const [i, n] of [1.5, -7, 0, 1e21].entries()) addRun(oddPr.state, `2026-12-14T1${i}-00-00-000Z`, (r) => { r.pr = n; r.head = HEAD; });
      addRun(oddPr.state, "2026-12-14T18-00-00-000Z", (r) => { r.pr = 31; r.head = HEAD; });
      const askedOdd = stubGitHub(() => json({ message: "Server Error" }, 502));
      const odd = await drive(oddPr, [], { fetch: askedOdd.fetch });
      ok(odd.code === 0 && askedOdd.sent.map((x) => x.url).join() === `https://api.github.com/repos/${REPO}/pulls/31` && (odd.out.match(/the record's PR number isn't one GitHub gives, so GitHub isn't asked for it/g) ?? []).length === 4 && !odd.out.includes("GitHub was read no further"), "a PR number that is none GitHub gives (1.5, -7, 0, 1e21) is asked for in no request, said as unread, and counts as no failed read of GitHub");
      // A refusal quotes what it was given: shown printable.
      const CTRL = `--${String.fromCharCode(27)}]0;title${String.fromCharCode(7)}x`;
      const refusedOdd = await drive(dirs(), [CTRL]);
      const refusedEnv = await drive(dirs(), [], { env: { [`NODE_${String.fromCharCode(27)}[31mX`]: "1", HTTPS_PROXY: "http://x" } });
      ok(refusedOdd.code === 2 && refusedOdd.err.includes("unknown option --<U+001B>]0;title<U+0007>x") && refusedEnv.code === 2 && ![refusedOdd.err, refusedEnv.err].some((e) => /[\x00-\x1f\x7f]/.test(e)), "an option or a variable's name with a control character in it is quoted printable in the refusal");
      // The report says when it was made, so a kept copy is dated.
      const dated = dirs();
      addRun(dated.state, "2026-12-14T15-00-00-000Z", () => {});
      ok(JSON.parse((await drive(dated, ["--json", "--no-github"])).out).madeAt === LATER.toISOString(), "--json says when the report was made");
      // The report the runner kept beside a record (SMD-4091 PR 2): given by --json alone, and never written by the command.
      const keptDirs = dirs();
      const endedAt = "2026-12-15T10:00:00.000Z";
      const keptRun = addRun(keptDirs.state, "2026-12-14T15-00-00-000Z", (r) => { r.pr = 12; r.head = HEAD; r.outcome = "published"; r.endedAt = endedAt; r.prEnd = { state: "merged", at: endedAt }; });
      const bare = addRun(keptDirs.state, "2026-12-14T16-00-00-000Z", () => {});
      mkdirSync(join(keptRun, "record"), { recursive: true });
      writeFileSync(streamFile(keptRun, "worker"), `${JSON.stringify({ type: "result", total_cost_usd: 1.25, num_turns: 7, usage: { input_tokens: 100 }, modelUsage: { "claude-test-1": { outputTokens: 22 } } })}\n`);
      const settledGh: ReportGitHub = { pr: async () => ({ ok: true, state: "merged", head: HEAD }), commits: async () => ({ ok: true, commits: [commit(HEAD)], more: false }), ciFirst: async () => ({ ok: true, runs: 1, first: [{ name: "Brain Checks", result: "passed", rerun: false }], passingNow: true }) };
      await keepReading({ state: keptDirs.state, runnerDir: keptDirs.runner, dir: keptRun, at: "step 0", gh: settledGh, now: new Date(endedAt) });
      const keptText = readFileSync(reportFile(keptRun), "utf8");
      const kj = JSON.parse((await drive(keptDirs, ["--json", "--no-github"])).out);
      const reading = kj.keptReports?.readings?.[0];
      ok(kj.keptReports?.note === USAGE_NOTE && kj.keptReports.readings.length === 1 && reading.run === "2026-12-14T15-00-00-000Z" && reading.madeAt === endedAt && reading.at === "step 0" && reading.github === true && reading.findingsText === null && !("report" in reading), "--json gives each run's kept report beside the reports: when and how it was made, and where the findings' text is, for the run that has one alone");
      ok(reading.usage.length === 1 && reading.usage[0].role === "worker" && reading.usage[0].costUsd === 1.25 && reading.usage[0].turns === 7 && reading.usage[0].usage.inputTokens === 100 && reading.usage[0].usage.outputTokens === null && reading.usage[0].models[0].outputTokens === 22 && kj.keptReports.note.includes("Nothing is added up"), "with the usage of each result event as kept, and the note that nothing is added up");
      const keptReport = kj.reports.find((r: Report) => r.run === "2026-12-14T15-00-00-000Z");
      ok(keptReport.fate === "merged unchanged" && keptReport.pr.from === "github" && keptReport.ci.result === "passed" && kj.summary.ci.passed === 1, "--no-github: a PR whose record kept what GitHub said when it merged reads as merged unchanged, its CI passed, by GitHub's word");
      const keptAsText = await drive(keptDirs, ["--no-github"]);
      ok(keptAsText.code === 0 && !/cacheReadTokens|findingsText|Nothing is added up/.test(keptAsText.out), "the text gives nothing of a kept report");
      ok(readFileSync(reportFile(keptRun), "utf8") === keptText && readdirSync(bare).join() === "record.json", "the command writes no kept report, and leaves the kept one as it was");
      writeFileSync(reportFile(bare), JSON.stringify({ v: 1, madeAt: `${String.fromCharCode(27)}[2J`, at: "end", github: false, report: {}, usage: [{ role: "worker", nth: 1, models: [{ model: `m${String.fromCharCode(27)}` }] }], usageUnread: [`u${String.fromCharCode(7)}`], usageNote: "x", findingsText: "/etc/passwd" }));
      const oddKept = await drive(keptDirs, ["--json", "--no-github"]);
      ok(oddKept.code === 0 && !/[\x00-\x09\x0b-\x1f\x7f]/.test(oddKept.out) && JSON.parse(oddKept.out).keptReports.readings.length === 2 && JSON.parse(oddKept.out).keptReports.readings[1].findingsText === null && JSON.parse(oddKept.out).keptReports.readings[1].madeAt === "", "a kept report is JSON from disk: its words are given printable, and a date or a file name that is none the runner writes is blank or null");
      // A record that can't be read gives no reading, whatever is kept beside it.
      const garbled = addRun(keptDirs.state, "2026-12-14T17-00-00-000Z", () => {});
      writeFileSync(reportFile(garbled), keptText);
      writeFileSync(recordFile(garbled), "{ not json");
      const withGarbled = JSON.parse((await drive(keptDirs, ["--json", "--no-github"])).out);
      ok(withGarbled.reports.length === 2 && withGarbled.keptReports.readings.length === 2 && withGarbled.notes.some((x: string) => x.startsWith("1 record(s) couldn't be read")), "a run whose record can't be read has no report and no kept reading given, though a kept report lies beside it");
      // A run is its directory, whatever its record calls itself.
      const renamed = dirs();
      addRun(renamed.state, "2026-12-14T15-00-00-000Z", (r) => { r.run = "2026-12-14T16-00-00-000Z"; });
      ok(readRun(renamed.state, "2026-12-14T15-00-00-000Z").run === "2026-12-14T15-00-00-000Z", "readRun names a record by the directory it was read from");

      const m = dirs();
      writeFileSync(join(m.runner, "github.token"), `${READ_TOKEN}\n`, { mode: 0o600 });
      addRun(m.state, "2026-12-14T15-00-00-000Z", (r) => { r.pr = 12; r.head = HEAD; r.ticket = `SMD-1 ${READ_TOKEN}`; });
      const api = `https://api.github.com/repos/${REPO}`;
      const leaky = stubGitHub((url) => (url === `${api}/pulls/12` ? json(prRow(12, BRANCH, "open", false, HEAD)) : url.includes("/commits") ? json([{ sha: HEAD, parents: [{}] }]) : json({ total_count: 1, workflow_runs: [{ name: `Checks ${READ_TOKEN}`, status: "completed", conclusion: "failure", head_sha: HEAD, workflow_id: 7, run_number: 1 }] })));
      const masked = await drive(m, [], { fetch: leaky.fetch });
      ok(masked.code === 0 && masked.out.includes("failed: Checks …") && masked.out.includes("SMD-1 <a key>") && !masked.out.includes(READ_TOKEN), "the read token in a workflow's name is scrubbed by the GitHub reader, and in a record's own word, which no reader saw, masked in what is printed");
    });

    await section("the command: its output waited for before the exit, through a shell's pipe (SMD-5579)", async () => {
      const d = dirs(null);
      addRun(d.state, "2026-12-14T15-00-00-000Z", (r) => { r.outcome = "no-op"; r.endedAt = "2026-12-14T15:10:00.000Z"; });
      // The stand-in is done a turn later, so a report that only calls it, and doesn't wait, returns before it is.
      const waited: string[] = [];
      const waitOut: string[] = [];
      const waiting = await drive(d, ["--no-github", "--json"], { out: (s) => waitOut.push(s), outDone: async () => { await new Promise((later) => setTimeout(later, 5)); waited.push(`${waitOut.length} out`); } });
      ok(waiting.code === 0 && waited.join() === "1 out", `the report waits for what it printed to leave, once, after it is out, and returns only when that is done (waited ${JSON.stringify(waited)})`);
      const real = processIo();
      ok(typeof real.outDone === "function" && real.stateDir === DEFAULT_STATE(homedir()) && real.runnerDir === RUNNER_DIR, "the real process's Io has the wait, and the runner's own directories");

      // The real start, through a shell's pipe, as a person's `| jq` is: a script starts `main` with the real
      // process's own Io (`processIo`) on directories made here. Into the pipes Bun.spawnSync itself makes nothing is
      // lost with no wait at all (measured, SMD-5374 PR 2), so a row read that way would hold nothing. 400 finished
      // records make a document of some 333,000 bytes: without the wait it is cut at 64 to 128 KiB, on the Mac and
      // on Linux alike (`| /bin/cat` got 81,920). Fewer records would not hold it: a row of 100 (about 85,000
      // characters) passed with the wait taken out (review pass 1).
      const many = dirs(null);
      for (let i = 0; i < 400; i++) {
        const run = `2026-12-14T15-${String(Math.floor(i / 60)).padStart(2, "0")}-${String(i % 60).padStart(2, "0")}-000Z`;
        addRun(many.state, run, (r) => { r.ticket = `SMD-${1000 + i}`; r.outcome = "work-failure"; r.endedAt = "2026-12-14T16:00:00.000Z"; r.gate = { pass: false, failed: ["commit grammar"], ciCheckFiles: [] }; });
      }
      const script = join(root, "report-start.ts");
      writeFileSync(script, [`import { main, processIo } from ${JSON.stringify(join(import.meta.dir, "report.ts"))};`, "// Never without its two directories: with none given, main reads the runner's own.", "if (process.argv.length !== 4) process.exit(64);", 'process.exit(await main({ ...processIo(), argv: ["--no-github", "--json"], env: {}, stateDir: process.argv[2], runnerDir: process.argv[3] }));'].join("\n"));
      const start = [process.execPath, ...START_FLAGS, script, many.state, many.runner];
      const piped = Bun.spawnSync(["/bin/sh", "-c", '"$0" "$@" | /bin/cat', ...start], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      const got = piped.stdout.toString();
      let whole: { reports?: unknown[]; summary?: { runs?: number } } | null = null;
      try { whole = JSON.parse(got); } catch { /* a cut document: whole stays null */ }
      ok(!piped.exitedDueToTimeout && got.length > 200_000 && whole?.reports?.length === 400 && whole.summary?.runs === 400, `--json on 400 records through a shell's pipe arrives whole: ${got.length} characters, ${whole === null ? "NOT JSON" : `${whole.reports?.length} reports`} (it ends ${JSON.stringify(got.slice(-40))}${piped.exitedDueToTimeout ? ", ended at the row's limit of 120 s" : ""}: ${piped.stderr.toString().slice(0, 200)})`);
      // A reader that leaves after one line: the command still ends, and with 0 (measured: Bun doesn't hold the end
      // for a reader that is gone). The shell says the command's own exit on stderr, past head's, as its last line:
      // `err` may be written after the wait, so a warning before it doesn't fail the row (review pass 2).
      const early = Bun.spawnSync(["/bin/sh", "-c", '{ "$0" "$@"; echo "exit $?" >&2; } | head -1', ...start], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      ok(!early.exitedDueToTimeout && early.stdout.toString() === "{\n" && early.stderr.toString().trimEnd().split("\n").at(-1) === "exit 0", `a reader that leaves after the first line (| head -1) still lets the report end, exit 0 (read ${JSON.stringify(early.stdout.toString().slice(0, 40))}, said ${JSON.stringify(early.stderr.toString().slice(0, 200))}${early.exitedDueToTimeout ? ", ended at the row's limit of 60 s" : ""})`);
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
