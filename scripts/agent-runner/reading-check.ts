/**
 * reading-check.ts — the offline self-check of a run's kept report (SMD-4091 PR 2; reading.ts, and report.ts
 * `keepReading`, `keptOf`, `keptFrom`): what is read of the sessions' kept output, the file as it is written and read
 * back, when it is rewritten, the one read of GitHub and what the record keeps of it. Over a temp state directory and
 * a stand-in GitHub. No key, no network. CI runs it (`bun scripts/agent-runner/reading-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/reading-check.ts --self-check
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTS_MAX, FINDINGS_FILES, MODELS_MAX, USAGE_NOTE, findingsTextOf, readReading, sameSaid, shownReading, usageOf, type Reading } from "./reading.ts";
import { prBodyFile, readRecord, recordFile, reportFile, runDir, startRecord, streamFile, updateRecord, type RunRecord } from "./record.ts";
import { besideOf, keepReading, keptFrom, keptOf, readRun, readingOf, reportOf, type GitHubFacts, type ReportGitHub } from "./report.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BRANCH = "agent/smd-9-fix-the-thing";
const RUN = "2026-12-14T15-00-00-000Z";
/** Days after the fixtures' runs, so each run's rest is long over; and a later time still. */
const LATER = new Date("2026-12-20T00:00:00.000Z");
const LATER_STILL = new Date("2026-12-21T00:00:00.000Z");
const ESC = String.fromCharCode(27);

/** One `result` event as Claude Code writes it to a session's output, `over` laid on it. */
const resultEvent = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    total_cost_usd: 1.25,
    num_turns: 7,
    usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 400 },
    modelUsage: { "claude-test-1": { inputTokens: 11, outputTokens: 22, cacheReadInputTokens: 33, cacheCreationInputTokens: 44, costUSD: 1.25 } },
    ...over,
  });
/** A line of a session's output that is no result, though it says the word. */
const NOISE = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: 'the "result" was fine' }] } });

/** A stand-in for the report's three reads of GitHub, counting each. */
function stubReads(over: { state?: "open" | "merged" | "closed"; pr?: GitHubFacts["pr"]; commits?: NonNullable<GitHubFacts["commits"]>; ci?: NonNullable<GitHubFacts["ci"]> } = {}): { gh: ReportGitHub; asked: string[] } {
  const asked: string[] = [];
  const gh: ReportGitHub = {
    pr: async (n, branch) => {
      asked.push(`pr ${n} ${branch}`);
      return over.pr ?? { ok: true, state: over.state ?? "merged", head: HEAD };
    },
    commits: async (n) => {
      asked.push(`commits ${n}`);
      return over.commits ?? { ok: true, commits: [{ sha: HEAD, parents: 1 }], more: false };
    },
    ciFirst: async (sha) => {
      asked.push(`ci ${sha}`);
      return over.ci ?? { ok: true, runs: 1, first: [{ name: "Brain Checks", result: "passed", rerun: false }], passingNow: true };
    },
  };
  return { gh, asked };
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
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };
  const eq = (got: unknown, want: unknown): boolean => JSON.stringify(got) === JSON.stringify(want);

  const root = mkdtempSync(join(tmpdir(), "reading-check-"));
  let n = 0;
  /** A fresh state directory and runner directory, with one run in it, as startRecord makes it, then changed. */
  const fresh = (change: (r: RunRecord) => void = () => {}): { state: string; runner: string; dir: string } => {
    n++;
    const state = join(root, `state-${n}`);
    const runner = join(root, `runner-${n}`);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(runner, { recursive: true, mode: 0o700 });
    startRecord(state, { run: RUN, ticket: "SMD-9", base: OTHER, branch: BRANCH });
    const dir = runDir(state, RUN);
    updateRecord(dir, (r) => {
      r.head = HEAD;
      r.step = "gate";
      r.workEndedAt = "2026-12-14T15:30:00.000Z";
      r.sessions = [{ role: "worker", turns: 3, costUsd: 4, ended: "result" }];
      change(r);
    });
    return { state, runner, dir };
  };
  /** A session's kept output for a run, as session.ts keeps it. */
  const stream = (dir: string, role: "worker" | "review", lines: string[], lastNewline = true): void => {
    mkdirSync(join(dir, "record"), { recursive: true, mode: 0o700 });
    writeFileSync(streamFile(dir, role), lines.join("\n") + (lastNewline ? "\n" : ""), { mode: 0o600 });
  };
  /** A published run whose PR step 0 has settled as merged: what a tick's settle leaves in the record. */
  const merged = (r: RunRecord): void => {
    r.pr = 12;
    r.outcome = "published";
    r.endedAt = "2026-12-15T10:00:00.000Z";
    r.prEnd = { state: "merged", at: "2026-12-15T10:00:00.000Z" };
  };
  const keep = (f: { state: string; runner: string; dir: string }, gh: ReportGitHub | null, now: Date = LATER, at: Reading["at"] = "step 0") => keepReading({ state: f.state, runnerDir: f.runner, dir: f.dir, at, gh, now });
  const onDisk = (dir: string): Reading => JSON.parse(readFileSync(reportFile(dir), "utf8")) as Reading;

  try {
    await section("usageOf: each result event of the sessions' kept output, as Claude Code wrote it", () => {
      const none = fresh();
      ok(eq(usageOf(none.dir), { usage: [], unread: [] }), "a run whose sessions kept no output: no usage, and nothing said unread");

      const one = fresh();
      stream(one.dir, "worker", [NOISE, '{"type":"result", torn', '"result"', resultEvent()]);
      const got = usageOf(one.dir);
      ok(eq(got.usage, [{ role: "worker", nth: 1, costUsd: 1.25, turns: 7, usage: { inputTokens: 100, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 300 }, models: [{ model: "claude-test-1", inputTokens: 11, outputTokens: 22, cacheReadTokens: 33, cacheWriteTokens: 44, costUsd: 1.25 }] }]) && got.unread.length === 0, "one result event among lines that are none (another event saying the word, a torn line, a bare string): its cost, turns, the four counts of its usage and of each model, each under its own name");

      const resumed = fresh();
      stream(resumed.dir, "worker", [resultEvent(), NOISE, resultEvent({ total_cost_usd: 3, num_turns: 4, usage: { input_tokens: 5, output_tokens: 6 } })]);
      stream(resumed.dir, "review", [resultEvent({ total_cost_usd: 0.5, num_turns: 2 })], false);
      const two = usageOf(resumed.dir).usage;
      ok(two.length === 3 && eq(two.map((u) => [u.role, u.nth, u.costUsd, u.turns]), [["worker", 1, 1.25, 7], ["worker", 2, 3, 4], ["review", 1, 0.5, 2]]), "a resumed worker's two result events and the review's one (its file ending with no newline): three entries, the worker's first, each as it stands, nothing added up");
      ok(eq(two[1].usage, { inputTokens: 5, outputTokens: 6, cacheReadTokens: null, cacheWriteTokens: null }), "a count the event doesn't give is null, not 0");

      const odd = fresh();
      stream(odd.dir, "worker", [resultEvent({ total_cost_usd: "1", num_turns: -1, usage: [1, 2], modelUsage: { [`m${ESC}[31m`]: { inputTokens: Number.NaN, outputTokens: "9", costUSD: -2 }, plain: null } })]);
      const o = usageOf(odd.dir).usage[0];
      ok(o.costUsd === null && o.turns === null && eq(o.usage, { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null }) && o.models.length === 2 && o.models.every((m) => m.inputTokens === null && m.outputTokens === null && m.costUsd === null), "a count that is no count (a string, a negative, a list where an object goes, a null model) is null");
      ok(o.models[0].model === "m<U+001B>[31m" && !/[\x00-\x1f\x7f]/.test(JSON.stringify(o)), "a model's name is shown printable: a control character in it is written out");

      const many = fresh();
      stream(many.dir, "worker", Array.from({ length: EVENTS_MAX + 3 }, (_, i) => resultEvent({ num_turns: i, modelUsage: Object.fromEntries(Array.from({ length: MODELS_MAX + 2 }, (_, m) => [`m${m}`, {}])) })));
      const m = usageOf(many.dir);
      ok(m.usage.length === EVENTS_MAX && m.usage[EVENTS_MAX - 1].turns === EVENTS_MAX - 1 && eq(m.unread, [`record/stream-worker.jsonl has 3 result event(s) past the first ${EVENTS_MAX}, not listed`]) && m.usage[0].models.length === MODELS_MAX, `more result events than ${EVENTS_MAX} in one file: the first ${EVENTS_MAX} listed, the rest counted and said; more models than ${MODELS_MAX} in one event: the first ${MODELS_MAX}`);

      const big = fresh();
      stream(big.dir, "worker", [resultEvent()]);
      stream(big.dir, "review", [resultEvent()]);
      const size = lstatSync(streamFile(big.dir, "worker")).size;
      ok(eq(usageOf(big.dir, size).usage.map((u) => u.role), ["worker", "review"]) && usageOf(big.dir, size - 1).usage.length === 0 && eq(usageOf(big.dir, size - 1).unread, ["record/stream-worker.jsonl is over 0 MB", "record/stream-review.jsonl is over 0 MB"]), "a file at the most that is read is read; one byte over, it is named as unread and gives no entry");

      // A name that is no regular file is never opened to read.
      const linked = fresh();
      const elsewhere = join(root, "elsewhere.jsonl");
      writeFileSync(elsewhere, `${resultEvent()}\n`);
      mkdirSync(join(linked.dir, "record"), { recursive: true });
      symlinkSync(elsewhere, streamFile(linked.dir, "worker"));
      mkdirSync(streamFile(linked.dir, "review"));
      ok(eq(usageOf(linked.dir), { usage: [], unread: ["record/stream-worker.jsonl is not a regular file", "record/stream-review.jsonl is not a regular file"] }), "a link where a session's output goes is not followed, and a directory there is not read: each named as unread");
      const piped = fresh();
      mkdirSync(join(piped.dir, "record"), { recursive: true });
      const fifo = Bun.spawnSync(["mkfifo", streamFile(piped.dir, "worker")]);
      ok(fifo.exitCode === 0 && eq(usageOf(piped.dir).unread, ["record/stream-worker.jsonl is not a regular file"]), "a pipe there is not opened, so the read doesn't wait on it");
    });

    await section("findingsTextOf: where the review's own words are kept, by name", () => {
      const f = fresh();
      ok(findingsTextOf(f.dir) === null, "a run that kept neither: null");
      stream(f.dir, "worker", [resultEvent()]);
      ok(findingsTextOf(f.dir) === null, "the worker's output alone holds no finding: null");
      stream(f.dir, "review", [resultEvent()]);
      ok(findingsTextOf(f.dir) === "record/stream-review.jsonl" && existsSync(join(f.dir, FINDINGS_FILES[1])), "the review's kept output, when no PR body was kept: named as it lies from the run's directory");
      symlinkSync(join(root, "elsewhere.jsonl"), prBodyFile(f.dir));
      ok(findingsTextOf(f.dir) === "record/stream-review.jsonl", "a link where the PR body goes is no PR body");
      rmSync(prBodyFile(f.dir));
      writeFileSync(prBodyFile(f.dir), "body\n", { mode: 0o600 });
      ok(findingsTextOf(f.dir) === "pr-body.md" && existsSync(join(f.dir, FINDINGS_FILES[0])), "the PR body the runner built, once kept: named before the review's output");
    });

    await section("the kept report: written whole beside the record, and only when it says something new", async () => {
      // A settled run: an unsettled one's report says how long ago it started, so it says something new as time passes.
      const f = fresh((r) => { r.outcome = "passed"; r.endedAt = "2026-12-14T15:31:00.000Z"; });
      stream(f.dir, "worker", [resultEvent()]);
      stream(f.dir, "review", [resultEvent({ total_cost_usd: 0.5 })]);
      const before = readFileSync(recordFile(f.dir), "utf8");
      const first = await keep(f, null, LATER, "end");
      const kept = onDisk(f.dir);
      const r = readRun(f.state, RUN);
      ok(first.wrote && !first.keptRecord && eq(kept, first.reading) && (lstatSync(reportFile(f.dir)).mode & 0o777) === 0o600, "the first reading of a run is written as runs/<run>/report.json, for its owner alone");
      ok(eq(kept.report, reportOf(r, besideOf(f.state, f.runner, r), null, LATER)), "its report is the report command's own of the run at that time, key for key");
      ok(kept.v === 1 && kept.madeAt === LATER.toISOString() && kept.at === "end" && kept.github === false && kept.usageNote === USAGE_NOTE && /Nothing is added up/.test(kept.usageNote), "it says when it was made, at which moment, that GitHub wasn't read, and that its usage is not added up");
      ok(eq(kept.usage, usageOf(f.dir).usage) && kept.usage.length === 2 && kept.usageUnread.length === 0 && kept.findingsText === "record/stream-review.jsonl", "it holds the usage of each session's kept output, and names the file with the findings' text");
      ok(readFileSync(recordFile(f.dir), "utf8") === before && !Object.keys(readRecord(f.dir)).includes("kept"), "with GitHub unread the record is not written");
      ok(eq(readReading(f.dir), kept) && sameSaid(kept, { ...kept, madeAt: "x", at: "step 0", github: true }) && !sameSaid(kept, { ...kept, findingsText: null }) && !sameSaid(kept, { ...kept, usage: [] }) && !sameSaid(kept, { ...kept, usageUnread: ["x"] }) && !sameSaid(kept, { ...kept, report: { ...kept.report, sessions: 9 } }), "read back it is what was written; two readings say the same whenever and however each was made, and differ by the report, the usage, what was unread or where the findings are");

      const text = readFileSync(reportFile(f.dir), "utf8");
      const again = await keep(f, null, LATER_STILL);
      ok(!again.wrote && readFileSync(reportFile(f.dir), "utf8") === text && again.reading.madeAt === LATER_STILL.toISOString(), "a later reading that says the same is not written: the file stays as it was, with its first date");
      updateRecord(f.dir, (rec) => { rec.outcome = "work-failure"; });
      const changed = await keep(f, null, LATER_STILL);
      ok(kept.report.fate === "gate passed, not published" && changed.wrote && onDisk(f.dir).report.fate === "work failure" && onDisk(f.dir).madeAt === LATER_STILL.toISOString() && onDisk(f.dir).at === "step 0", "once the record says more, the next reading replaces it");
      const unsettled = fresh();
      await keep(unsettled, null, LATER);
      ok((await keep(unsettled, null, LATER_STILL)).wrote && /started .* ago/.test(onDisk(unsettled.dir).report.why ?? ""), "a run no tick has settled says how long ago it started, so its reading a day on says something new and is written");
      stream(f.dir, "worker", [resultEvent(), resultEvent()]);
      ok((await keep(f, null, LATER_STILL)).wrote && onDisk(f.dir).usage.length === 3, "and so does usage alone that changed");

      // What is at the file's path is never read through, nor written through.
      const l = fresh();
      const target = join(root, "target.json");
      writeFileSync(target, "{}\n");
      symlinkSync(target, reportFile(l.dir));
      ok(readReading(l.dir) === null && (await keep(l, null)).wrote && lstatSync(reportFile(l.dir)).isFile() && readFileSync(target, "utf8") === "{}\n", "a link at the file's path is not read, and the write replaces the link itself: what it pointed at is untouched");
      for (const [what, body] of [["text that is no JSON", "not json"], ["another version's file", JSON.stringify({ ...kept, v: 2 })], ["a file with no report", JSON.stringify({ ...kept, report: null })], ["a list", "[]"], ["null", "null"]] as const) {
        writeFileSync(reportFile(l.dir), body);
        ok(readReading(l.dir) === null && shownReading(l.dir) === null && (await keep(l, null)).wrote && onDisk(l.dir).v === 1, `${what} there is no kept report: the next reading replaces it`);
      }

      const d = fresh();
      mkdirSync(join(reportFile(d.dir), "x"), { recursive: true });
      let threw = "";
      try {
        await keep(d, null);
      } catch (e) {
        threw = String((e as Error).message);
      }
      ok(threw !== "" && lstatSync(reportFile(d.dir)).isDirectory() && !existsSync(`${reportFile(d.dir)}.${process.pid}.tmp`), "a report that can't be written throws, for its caller to say, and leaves no temp file");
      rmSync(recordFile(d.dir));
      let gone = false;
      try {
        await keep(d, stubReads().gh);
      } catch {
        gone = true;
      }
      ok(gone, "a record that can't be read throws too");
    });

    await section("one read of GitHub: kept in the record when the PR has merged or closed", async () => {
      const f = fresh(merged);
      const g = stubReads();
      const res = await keep(f, g.gh);
      const rec = readRecord(f.dir);
      ok(eq(g.asked, [`pr 12 ${BRANCH}`, "commits 12", `ci ${HEAD}`]), "GitHub is asked once each for the PR, its commits and CI's first go at the runner's commit");
      ok(res.keptRecord && eq(rec.kept, { readAt: LATER.toISOString(), pr: { state: "merged", changes: "none", commitsAfter: 0, mergesAfter: 0 }, ci: { result: "passed", failed: [] }, unread: [] }), "a PR GitHub says merged: the record keeps what GitHub said, and when");
      ok(res.wrote && onDisk(f.dir).github === true && onDisk(f.dir).report.fate === "merged unchanged" && onDisk(f.dir).report.pr?.from === "github" && onDisk(f.dir).report.ci?.result === "passed", "and the kept report is made from that read");
      const text = readFileSync(reportFile(f.dir), "utf8");
      const later = await keep(f, null, LATER_STILL);
      ok(!later.wrote && !later.keptRecord && later.reading.github === false && sameSaid(later.reading, onDisk(f.dir)) && readFileSync(reportFile(f.dir), "utf8") === text, "a later reading with GitHub unread says the same from the record, so the file made with GitHub read stays");
      updateRecord(f.dir, (r) => { r.claimEnd = "lost"; });
      const more = await keep(f, null, LATER_STILL);
      ok(more.wrote && onDisk(f.dir).github === false && onDisk(f.dir).report.fate === "merged unchanged" && onDisk(f.dir).report.pr?.from === "github" && onDisk(f.dir).report.rules.length === 1, "once the record says more, the reading made with GitHub unread replaces it, still with GitHub's word of the PR");

      // Equal readings: the one made with GitHub read takes the place of the one made without.
      const e = fresh((r) => { merged(r); r.kept = { readAt: "2026-12-15T10:00:00.000Z", pr: { state: "merged", changes: "none", commitsAfter: 0, mergesAfter: 0 }, ci: { result: "passed", failed: [] }, unread: [] }; });
      const without = await keep(e, null);
      const withGh = await keep(e, stubReads().gh, LATER_STILL);
      ok(without.wrote && without.reading.github === false && sameSaid(without.reading, withGh.reading) && withGh.wrote && onDisk(e.dir).github === true, "of two readings that say the same, one made with GitHub read replaces one made without");

      const closed = fresh((r) => { merged(r); r.prEnd = { state: "closed", at: "2026-12-15T10:00:00.000Z" }; });
      await keep(closed, stubReads({ state: "closed", commits: { ok: true, commits: [{ sha: HEAD, parents: 1 }, { sha: OTHER, parents: 1 }, { sha: "c".repeat(40), parents: 2 }], more: false }, ci: { ok: true, runs: 1, first: [{ name: "Brain Checks", result: "failed", rerun: false }], passingNow: false } }).gh);
      ok(eq(readRecord(closed.dir).kept, { readAt: LATER.toISOString(), pr: { state: "closed", changes: "some", commitsAfter: 1, mergesAfter: 1 }, ci: { result: "failed", failed: ["Brain Checks"] }, unread: [] }) && onDisk(closed.dir).report.fate === "closed unmerged", "a PR GitHub says closed, with a commit and a merge after the runner's and CI failed: kept as such");

      const open = fresh(merged);
      const o = await keep(open, stubReads({ state: "open" }).gh);
      ok(!o.keptRecord && readRecord(open.dir).kept === undefined && o.reading.github === true && o.reading.report.pr?.state === "open", "a PR GitHub says is open (reopened since) is kept in no record: its facts can still change");

      const down = fresh(merged);
      const dn = stubReads({ pr: { ok: false, detail: "GitHub answered 502 (PR #12)" } });
      const failedRead = await keep(down, dn.gh);
      ok(eq(dn.asked, [`pr 12 ${BRANCH}`]) && !failedRead.keptRecord && readRecord(down.dir).kept === undefined && failedRead.reading.github === false && failedRead.reading.report.pr?.from === "record" && failedRead.reading.report.unread.includes("GitHub answered 502 (PR #12)"), "a PR GitHub doesn't answer for is asked nothing more and kept in no record: the reading says the read failed, from the record's own word");

      // What the read couldn't tell is kept too, so a later reading says the same.
      const cut = fresh((r) => { merged(r); r.ci = { head: HEAD, failed: [] }; });
      const withCut = await keep(cut, stubReads({ commits: { ok: true, commits: [{ sha: HEAD, parents: 1 }], more: true }, ci: { ok: false, detail: "GitHub answered 502 (CI)" } }).gh);
      const k = readRecord(cut.dir).kept;
      ok(k?.pr.changes === "unread" && k.ci === null && eq(k.unread, ["PR #12 has as many commits as GitHub lists, so its changes can't be told", "GitHub answered 502 (CI)"]) && withCut.reading.report.ci?.from === "record", "a list of commits GitHub cut, and CI unread where the record has its own word: the changes kept unread, no word of CI kept, and what the read couldn't tell kept as said");
      const afterCut = await keep(cut, null, LATER_STILL);
      ok(!afterCut.wrote && eq(afterCut.reading.report, withCut.reading.report) && afterCut.reading.report.fate === "merged, changes unread", "the reading after it, GitHub unread, is the same report, what was unread said in the same words");

      const noCi = fresh(merged);
      const nc = await keep(noCi, stubReads({ ci: { ok: false, detail: "GitHub answered 502 (CI)" } }).gh);
      ok(eq(readRecord(noCi.dir).kept?.ci, { result: "unread", failed: [] }) && nc.reading.report.ci?.from === "github" && eq((await keep(noCi, null, LATER_STILL)).reading.report, nc.reading.report), "CI unread and no word of it in the record: kept as unread, GitHub's own, and read back the same");

      const noPr = fresh();
      const np = stubReads();
      ok(!(await keep(noPr, np.gh)).keptRecord && np.asked.length === 0 && readRecord(noPr.dir).kept === undefined, "a run with no PR asks GitHub nothing");
    });

    await section("keptOf and keptFrom: what a record keeps of GitHub's word, and how a report reads it", () => {
      const base = fresh(merged);
      const r = (kept: unknown, more: Partial<RunRecord> = {}): RunRecord => ({ ...readRun(base.state, RUN), ...more, kept: kept as RunRecord["kept"] });
      const good = { readAt: "2026-12-15T10:00:00.000Z", pr: { state: "merged", changes: "some", commitsAfter: 2, mergesAfter: 1 }, ci: { result: "passed on a re-run", failed: [] }, unread: ["said"] };
      const report = (rec: RunRecord, gh: GitHubFacts | null = null) => reportOf(rec, { trees: [], token: "none" }, gh, LATER);
      const got = report(r(good));
      ok(eq(got.pr, { number: 12, state: "merged", changes: "some", commitsAfter: 2, mergesAfter: 1, letGo: null, from: "github" }) && eq(got.ci, { result: "passed on a re-run", failed: [], from: "github" }) && got.fate === "merged after changes" && eq(got.unread, ["said"]), "GitHub unread: the PR and CI are what the record kept of GitHub's word, said as GitHub's, with what that read couldn't tell");
      ok(report(readRun(base.state, RUN)).fate === "merged, changes unread" && report(readRun(base.state, RUN)).pr?.from === "record", "with nothing kept: the record's own word, its changes unread, as before");
      const live: GitHubFacts = { pr: { ok: true, state: "merged", head: HEAD }, commits: { ok: true, commits: [{ sha: HEAD, parents: 1 }], more: false }, ci: { ok: true, runs: 1, first: [{ name: "Brain Checks", result: "passed", rerun: false }], passingNow: true } };
      const fresher = report(r(good), live);
      ok(fresher.pr?.changes === "none" && fresher.ci?.result === "passed" && fresher.fate === "merged unchanged" && fresher.unread.length === 0, "GitHub read now: its word now is the report's, not the kept one");
      const down = report(r(good), { pr: { ok: false, detail: "GitHub answered 502 (PR #12)" }, commits: null, ci: null });
      ok(down.fate === "merged after changes" && down.pr?.from === "github" && eq(down.unread, ["GitHub answered 502 (PR #12)", "said"]) && down.ci?.result === "passed on a re-run", "GitHub asked and not answering: the kept word stands in, and the failed read is said");
      const ciDown = report(r(good), { ...live, ci: { ok: false, detail: "GitHub answered 502 (CI)" } });
      ok(ciDown.pr?.changes === "none" && ciDown.ci?.result === "passed on a re-run" && eq(ciDown.unread, ["GitHub answered 502 (CI)"]), "the PR read and CI not: the kept word of CI stands in for CI alone");
      ok(eq(report(r({ ...good, ci: null }, { ci: { head: HEAD, failed: ["Brain Checks"] } })).ci, { result: "failed", failed: ["Brain Checks"], from: "record" }), "no word of CI kept: the record's own, said as the record's");

      for (const [what, bad] of [["a PR state the runner never keeps", { ...good, pr: { ...good.pr, state: "open" } }], ["changes that are no word of the runner's", { ...good, pr: { ...good.pr, changes: "many" } }], ["no PR in it", { ...good, pr: null }], ["a list", [good]], ["a string", "merged"], ["null", null]] as const) ok(keptOf(r(bad)) === null && report(r(bad)).pr?.from === "record", `a kept that is none the runner writes (${what}) is read as none`);
      const odd = keptOf(r({ ...good, pr: { ...good.pr, commitsAfter: -1, mergesAfter: "2" }, ci: { result: "exploded", failed: ["x"] }, unread: [`a${ESC}b`, 7, "z".repeat(400), ...Array.from({ length: 40 }, () => "w")] }));
      ok(odd !== null && odd.pr.commitsAfter === null && odd.pr.mergesAfter === null && odd.ci === null && odd.unread[0] === "a<U+001B>b" && odd.unread.length === 30 && [...odd.unread[1]].length <= 300 && !odd.unread.includes("7"), "a count that is none is null, a CI result that is no word of the report's is no word of CI, and each unread word is a string shown printable, cut, the first 30");
      const ci = keptOf(r({ ...good, ci: { result: "failed", failed: [`n${ESC}`, 3] } }))?.ci;
      ok(eq(ci, { result: "failed", failed: ["n<U+001B>"] }), "a kept workflow's name is shown printable");

      const rec = readRun(base.state, RUN);
      ok(keptFrom(rec, null, "t") === null && keptFrom(rec, { pr: { ok: false, detail: "x" }, commits: null, ci: null }, "t") === null && keptFrom(rec, { ...live, pr: { ok: true, state: "open", head: HEAD } }, "t") === null, "nothing is kept of no read, of a read that failed, or of an open PR");
      ok(eq(keptFrom(rec, live, "t"), { readAt: "t", pr: { state: "merged", changes: "none", commitsAfter: 0, mergesAfter: 0 }, ci: { result: "passed", failed: [] }, unread: [] }) && eq(keptFrom(rec, { ...live, ci: null }, "t")?.ci, { result: "unread", failed: [] }), "of a merged PR: its changes, and CI's first go as the report gives it from that read");
      const round = keptFrom(rec, live, "t");
      ok(eq(report({ ...rec, kept: round ?? undefined }), report(rec, live)), "a report from what was kept is the report from the read itself");
    });

    await section("readingOf and shownReading: a reading made, and what the report command gives of a kept one", async () => {
      const f = fresh(merged);
      stream(f.dir, "review", [resultEvent()]);
      const live: GitHubFacts = { pr: { ok: true, state: "merged", head: HEAD }, commits: { ok: true, commits: [{ sha: HEAD, parents: 1 }], more: false }, ci: null };
      const made = readingOf({ state: f.state, runnerDir: f.runner, dir: f.dir, at: "step 0", facts: live, now: LATER });
      ok(made.github === true && made.report.run === RUN && readingOf({ state: f.state, runnerDir: f.runner, dir: f.dir, at: "end", facts: { pr: { ok: false, detail: "x" }, commits: null, ci: null }, now: LATER }).github === false && !existsSync(reportFile(f.dir)), "readingOf writes nothing; a reading says GitHub was read only when GitHub gave the PR");
      updateRecord(f.dir, (r) => { r.run = "2026-01-01T00-00-00-000Z"; });
      ok(readingOf({ state: f.state, runnerDir: f.runner, dir: f.dir, at: "end", facts: null, now: LATER }).report.run === RUN, "a run is its directory, whatever its record calls itself");

      ok(shownReading(f.dir) === null, "no kept report: nothing to give");
      await keep(f, null);
      const s = shownReading(f.dir);
      ok(s !== null && eq(Object.keys(s).sort(), ["at", "findingsText", "github", "madeAt", "usage", "usageUnread"]) && s.madeAt === LATER.toISOString() && s.at === "step 0" && s.findingsText === "record/stream-review.jsonl" && eq(s.usage, usageOf(f.dir).usage), "a kept report: when and how it was made, its usage, and where the findings' text is; its report is not repeated");
      const kept = onDisk(f.dir);
      writeFileSync(reportFile(f.dir), JSON.stringify({ ...kept, madeAt: `${ESC}[2J`, at: `${ESC}`, github: "yes", findingsText: `/etc/${ESC}passwd`, usageUnread: [`u${ESC}`, 5], usage: [{ role: `x${ESC}`, nth: 1 }, { role: "worker", nth: "2", costUsd: `${ESC}`, turns: -3, usage: null, models: [{ model: `m${ESC}`, inputTokens: 1, costUsd: `${ESC}` }, null] }, "worker", null] }));
      const odd = shownReading(f.dir);
      ok(odd !== null && !/[\x00-\x1f\x7f]/.test(JSON.stringify(odd)) && odd.madeAt === "" && odd.at === "step 0" && odd.github === false && odd.findingsText === null && eq(odd.usageUnread, ["u<U+001B>"]), "a kept report is JSON from disk: a date that is none is blank, a file name that is neither of the two is null, and each word is shown printable");
      ok(odd !== null && eq(odd.usage, [{ role: "worker", nth: 0, costUsd: null, turns: null, usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null }, models: [{ model: "m<U+001B>", inputTokens: 1, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null }, { model: "", inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null }] }]), "an entry of a role that is none is dropped, and each count that is none is null");
      ok(existsSync(reportFile(f.dir)) && readlinkSafe(reportFile(f.dir)) === null, "the kept report is a file of its own, no link");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

/** Where a link points, or null for what is no link. */
function readlinkSafe(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

if (import.meta.main) {
  if (!process.argv.includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/reading-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
