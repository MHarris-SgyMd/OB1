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

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEP_FILE, GateDeps, GateInput, MESSAGE_CHECK, PATH_CHECK, RENDER_FILE, REFUSED_EXT, checkDiff, checkWork, gate,
  mentionsVerify, parseCommits, parseNameStatus, parseRaw, pathProblem, rawMessage,
} from "./gate.ts";
import {
  branchFor, isFinished, listRuns, readRecord, readNoFollow, runId, slugOf, startRecord, updateRecord, writeNoFollow,
} from "./record.ts";
import { fixtureGit } from "./fixture-git.ts";

const BOT = { name: "Agent Runner Bot", email: "bot@agent-runner.invalid" };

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
    });

    // A real fixture: a bare "runner" repo, a base commit, and a session branch the bot committed, so the whole gate runs.
    const git = (args: string[], cwd: string) => {
      const r = Bun.spawnSync([GIT, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    writeFileSync(join(fixture, "gitconfig"), `[user]\n\tname = ${BOT.name}\n\temail = ${BOT.email}\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n`);
    const bare = join(fixture, "runner.git");
    git(["init", "-q", "--bare", bare], fixture);
    const work = join(fixture, "work");
    git(["clone", "-q", bare, work], fixture);
    writeFileSync(join(work, "README.md"), "base\n");
    git(["add", "README.md"], work);
    git(["commit", "-q", "-m", "[core] base (SMD-1)"], work);
    const base = git(["rev-parse", "HEAD"], work).stdout.trim();
    git(["push", "-q", "origin", "main"], work); // so the later clones branch from base, not an unborn HEAD
    git(["switch", "-q", "-c", "agent/smd-9-x"], work);
    writeFileSync(join(work, "feature.txt"), "the change\n");
    git(["add", "feature.txt"], work);
    git(["commit", "-q", "-m", "[core] add the feature (SMD-9)"], work);
    git(["push", "-q", "origin", "agent/smd-9-x"], work);

    const deps = (over: Partial<GateDeps> = {}): GateDeps => ({
      git: (args) => git(args, fixture),
      commitlint: () => ({ ok: true, problems: [] }),
      scanSecrets: () => [],
      ...over,
    });
    const input = (over: Partial<GateInput> = {}): GateInput => ({
      bareRepo: bare, base, branch: "agent/smd-9-x", bot: BOT,
      ticket: { identifier: "SMD-9", verify: ["the change is in feature.txt"] },
      workerReport: "I added the change to feature.txt and checked it.", reviewFindings: [{ summary: "a nit", fixed: true }],
      sizeCapBytes: 1_000_000, deps: deps(), ...over,
    });

    await section("the gate passes a clean branch", async () => {
      const r = gate(input());
      await ok(() => r.pass, `clean branch passes${r.pass ? "" : `: ${r.checks.filter((c) => !c.pass).map((c) => c.name + " — " + c.detail).join("; ")}`}`);
      await ok(() => r.checks.some((c) => c.name.startsWith("branch descends") && c.pass) && r.checks.some((c) => c.name === "every commit is the bot's" && c.pass) && r.checks.some((c) => c.name === "no commit is signed" && c.pass), "the branch checks are present and pass");
      await ok(() => r.ciCheckFiles.length === 0, "a diff touching no CI-check file names none");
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
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-big" })); return !r.pass && r.checks.some((c) => c.name === "no file over 1 MB" && !c.pass); }, "a file over 1 MB fails");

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
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-rename", ticket: { identifier: "SMD-9", verify: [] } })); return r.pass; }, "a rename passes, read as a delete and an add");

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
      await ok(() => { const r = gate(input({ branch: "agent/smd-9-utf8", ticket: { identifier: "SMD-9", verify: [] } })); return r.pass; }, "a crafted commit with a UTF-8 message and a plain file passes: the crafting itself fails nothing");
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
      await ok(() => gate(input({ branch: "agent/smd-9-exact", sizeCapBytes: 3_000_000 })).checks.find((c) => c.name === "no file over 1 MB")?.pass === true, "a file of exactly 1,000,000 bytes is not over 1 MB");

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
      await ok(() => readFails(failing((a) => a.includes("ls-tree")), "each commit's changes read", "the names in"), "a tree whose names can't be listed (for the case check) is a failed read");
      await ok(() => { const r = checkDiff(input(), [{ hash: base, parents: 2, an: "", ae: "", cn: "", ce: "", sign: "N" }]); return r.checks.find((c) => c.name === "each commit's changes read")?.detail.includes("2 parents") === true; }, "a commit of two parents (which diff-tree prints nothing for) is a failed read, not a clean one");
      await ok(() => checkDiff(input(), []).checks.find((c) => c.name === "each commit's changes read")?.pass === false, "no commits to read is a failed read");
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
