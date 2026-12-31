/**
 * round-check.ts — the offline self-check of SMD-5327's rework round machinery: a round's base (round.ts `mergeMain`),
 * the check that a merge commit is the runner's (`checkRunnerMerge`), and the published run's rounds as the rework
 * rule reads them (rework-reads.ts `publishedRun`). Every git case runs on a temporary bare repository, its commits made
 * by plumbing, with the runner's real git spawner (github.ts `realGitSpawn`). No key, no network. CI runs it
 * (`bun scripts/agent-runner/round-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/round-check.ts --self-check
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import commitlint from "../commitlint.config.ts";
import { fixtureGit } from "./fixture-git.ts";
import { botIdentity, realGitSpawn, type GitSpawn } from "./github.ts";
import { gitEnv } from "./facts.ts";
import { LOCAL_GIT, gitRunner } from "./live-run.ts";
import { checkStep7Merge } from "./gate.ts";
import type { ReworkRound, RunRecord } from "./record.ts";
import { publishedRun } from "./rework-reads.ts";
import { reworkFirstReasons, type ReworkRules } from "./rework.ts";
import type { HistoryEntry, Ticket } from "./select.ts";
import { ROUND_GIT, checkRunnerMerge, mergeMain, mergeMessage, mergeTreeArgs, type Bot } from "./round.ts";

const BOT: Bot = botIdentity("ob1-agent-runner", "123456");
const TICKET = "SMD-9";

/** The rework rule's fixtures, as rework-check.ts has them: the maintainer, the rules, and a ticket labelled for rework by the maintainer. */
const MAINTAINER = "11111111-2222-3333-4444-555555555555";
const RULES: ReworkRules = { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-handed", maintainerId: MAINTAINER, maintainerLogin: "MHarris-SgyMd", botLogins: ["ob1-agent-runner[bot]"], rounds: 2, runnerHolder: "agent-runner" };
const add = (iso: string, labels: string[]): HistoryEntry => ({ createdAt: iso, updatedAt: iso, actorId: MAINTAINER, botActor: null, addedLabelIds: labels, updatedDescription: false, titleChanged: false });
const ticketFor = (): Ticket => ({ identifier: TICKET, title: "ticket SMD-9", titleSha256: "", descriptionSha256: null, priority: 3, createdAt: "2026-12-01T00:00:00Z", stateType: "started", stateName: "In Progress", assigneeId: null, delegateId: null, labelIds: ["L-ready", "L-rework"], history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-17T12:00:00Z", ["L-rework"])], historyComplete: true, blockers: [], blockersComplete: true });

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

  const root = mkdtempSync(join(tmpdir(), "round-check-"));
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const GIT = fixtureGit();
    /** The fixtures' git: no config of the maintainer's, a fixed identity and date unless `env` says another. */
    const fx = (repo: string, args: string[], o: { stdin?: string; env?: Record<string, string> } = {}): string => {
      const r = Bun.spawnSync([GIT, "-C", repo, ...args], {
        env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com", GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000", ...o.env },
        stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
      return r.stdout.toString();
    };
    const asBot = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email };

    /** A bare repository, with a base commit holding `f.txt` and `g.txt`, and the helpers that make objects in it. */
    const freshRepo = () => {
      const bare = mkdtempSync(join(root, "bare-"));
      fx(bare, ["init", "-q", "--bare"]);
      const blob = (text: string): string => fx(bare, ["hash-object", "-w", "--stdin"], { stdin: text }).trim();
      /** A flat tree of `files`. */
      const tree = (files: Record<string, string>): string => fx(bare, ["mktree"], { stdin: Object.entries(files).map(([n, t]) => `100644 blob ${blob(t)}\t${n}\n`).join("") }).trim();
      const commit = (t: string, parents: string[], message: string, env: Record<string, string> = {}): string => fx(bare, ["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-m", message], { env }).trim();
      const base = commit(tree({ "f.txt": "base\n", "g.txt": "g\n" }), [], "[core] base (SMD-9)");
      return { bare, blob, tree, commit, base };
    };
    const commits = (bare: string): number => fx(bare, ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"]).split("\n").filter((l) => l === "commit").length;
    const refs = (bare: string): string => fx(bare, ["for-each-ref"]);
    const objectOf = (bare: string, c: string): string => fx(bare, ["cat-file", "commit", c]);

    // The PR's head (the first run's work on f.txt), main moved on (m.txt), and main that changed f.txt too (a conflict).
    const repo = freshRepo();
    const head = repo.commit(repo.tree({ "f.txt": "the work\n", "g.txt": "g\n" }), [repo.base], "[core] the work (SMD-9)", asBot);
    const main = repo.commit(repo.tree({ "f.txt": "base\n", "g.txt": "g\n", "m.txt": "main's\n" }), [repo.base], "[core] main moved (SMD-8)");
    const clash = repo.commit(repo.tree({ "f.txt": "main's own\n", "g.txt": "main's g\n" }), [repo.base], "[core] main changed f and g (SMD-8)");
    const message = mergeMessage(head, main, TICKET, 1);
    const git: GitSpawn = realGitSpawn;

    let made = "";
    await section("mergeMain: main moved, so main is merged into the head, by plumbing", async () => {
      const before = refs(repo.bare);
      const r = await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: TICKET, round: 1 });
      ok("base" in r && r.merged && r.base !== head, `a merge is made, and it is the round's base (${JSON.stringify(r)})`);
      if (!("base" in r)) return;
      made = r.base;
      const object = objectOf(repo.bare, made);
      const header = object.slice(0, object.indexOf("\n\n")).split("\n");
      ok(header[1] === `parent ${head}` && header[2] === `parent ${main}` && header.filter((l) => l.startsWith("parent ")).length === 2, "its parents are the head, then main");
      const want = fx(repo.bare, ["merge-tree", "--write-tree", head, main]).trim();
      ok(header[0] === `tree ${want}`, "its tree is merge-tree's of the head and main");
      ok(fx(repo.bare, ["ls-tree", "--name-only", made]).trim().split("\n").join() === "f.txt,g.txt,m.txt" && fx(repo.bare, ["cat-file", "blob", `${made}:f.txt`]) === "the work\n", "it holds the work and main's file");
      ok(header[3]?.startsWith(`author ${BOT.name} <${BOT.email}> `) && header[4]?.startsWith(`committer ${BOT.name} <${BOT.email}> `) && header.length === 5, "the bot is its author and committer, and its header holds nothing else (no signature, no encoding)");
      ok(object.slice(object.indexOf("\n\n") + 2) === message && message === `[core] Merge main ${main.slice(0, 9)} into the PR's head ${head.slice(0, 9)} for rework round 1 (${TICKET})\n`, "its message is the runner's, byte for byte, one line");
      const opts = commitlint.parserPreset.parserOpts;
      const subject = message.trimEnd();
      const typed = opts.headerPattern.exec(subject);
      const ref = commitlint.plugins[0]!.rules["ticket-ref"]({ type: typed?.[1] ?? null, header: subject });
      ok(typed?.[1] === "core" && ref[0] === true, "the message passes commitlint's grammar: a [core] subject ending in its ticket");
      ok(refs(repo.bare) === before, "no ref moved");
      const again = await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: TICKET, round: 1 });
      const kept = (o: string) => [...o.split("\n").slice(0, 3), o.slice(o.indexOf("\n\n"))].join("\n");
      ok("base" in again && again.merged && kept(objectOf(repo.bare, again.base)) === kept(object) && mergeMessage(head, main, TICKET, 2) !== message, "made again, the merge has the same tree, parents and message; another round's message differs");
    });

    await section("mergeMain: main already in the head, so no merge and the head is the base", async () => {
      const n = commits(repo.bare);
      const r = await mergeMain(git, repo.bare, home, { head, main: repo.base, bot: BOT, ticket: TICKET, round: 1 });
      ok("base" in r && r.base === head && r.merged === false, `the base is the head, no merge (${JSON.stringify(r)})`);
      const same = await mergeMain(git, repo.bare, home, { head, main: head, bot: BOT, ticket: TICKET, round: 1 });
      ok("base" in same && same.base === head && !same.merged && commits(repo.bare) === n, "main at the head itself is in it too, and no commit is made");
    });

    await section("mergeMain: a conflict names its paths, and nothing is committed", async () => {
      const n = commits(repo.bare);
      const before = refs(repo.bare);
      const r = await mergeMain(git, repo.bare, home, { head, main: clash, bot: BOT, ticket: TICKET, round: 1 });
      ok("conflict" in r && r.conflict.join() === "f.txt", `the conflicted path is named, the cleanly merged one isn't (${JSON.stringify(r)})`);
      ok(commits(repo.bare) === n && refs(repo.bare) === before, "no commit is made and no ref moved");
    });

    await section("mergeMain: what can't be merged is an error, never a base", async () => {
      const gone = await mergeMain(git, repo.bare, home, { head, main: "f".repeat(40), bot: BOT, ticket: TICKET, round: 1 });
      ok("error" in gone && gone.error.includes("not a commit"), `a main the repository doesn't hold (${JSON.stringify(gone)})`);
      const tree = await mergeMain(git, repo.bare, home, { head, main: repo.tree({ "x.txt": "x\n" }), bot: BOT, ticket: TICKET, round: 1 });
      ok("error" in tree, "a tree's id for main");
      const short = await mergeMain(git, repo.bare, home, { head: head.slice(0, 12), main, bot: BOT, ticket: TICKET, round: 1 });
      ok("error" in short && short.error.includes("full commit id"), "an abbreviated head");
      ok("error" in (await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: "SMD 9", round: 1 })) && "error" in (await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: TICKET, round: 0 })), "a ticket that isn't a ticket id, a round of 0");
      const lower = await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: "smd-9", round: 1 });
      const eng = await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: "ENG-12", round: 1 });
      ok("error" in lower && "error" in eng && lower.error.includes("not an SMD ticket id"), "a ticket commitlint's ticket-ref wouldn't take, smd-9 or ENG-12, is refused (review pass 1)");
      // Another repository's root: its own tree and message, so not the fixture base (whose id every fresh repository shares).
      const other = freshRepo();
      const elsewhere = other.commit(other.tree({ "u.txt": "u\n" }), [], "[core] another root (SMD-7)");
      const unrelated = await mergeMain(git, repo.bare, home, { head, main: elsewhere, bot: BOT, ticket: TICKET, round: 1 });
      ok("error" in unrelated, "a main from another repository is not a commit this one holds");
      // A root of its own in this repository: no history shared with the head.
      const root2 = repo.commit(repo.tree({ "u.txt": "u\n" }), [], "[core] another root (SMD-7)");
      const histories = await mergeMain(git, repo.bare, home, { head, main: root2, bot: BOT, ticket: TICKET, round: 1 });
      ok("error" in histories && !("conflict" in histories), `unrelated histories are an error, not a conflict (${JSON.stringify(histories).slice(0, 200)})`);
    });

    // No hook is planted here: mergeMain runs only plumbing that fires none (no ref moves, no index), so no hook could
    // run whatever the flags said, and a "no hook ran" case could never fail (review pass 2). What holds the hooks and
    // fsmonitor off is ROUND_GIT on every call, held equal to live-run.ts LOCAL_GIT, below.
    await section("mergeMain: every call carries the runner's flags and its environment", async () => {
      const flagged = freshRepo();
      const fHead = flagged.commit(flagged.tree({ "f.txt": "work\n", "g.txt": "g\n" }), [flagged.base], "[core] work (SMD-9)", asBot);
      const fMain = flagged.commit(flagged.tree({ "f.txt": "base\n", "g.txt": "g\n", "m.txt": "m\n" }), [flagged.base], "[core] main (SMD-8)");
      const seen: string[][] = [];
      const envs: Record<string, string>[] = [];
      const recording: GitSpawn = async (argv, env) => {
        seen.push(argv);
        envs.push(env);
        return realGitSpawn(argv, env);
      };
      const r = await mergeMain(recording, flagged.bare, home, { head: fHead, main: fMain, bot: BOT, ticket: TICKET, round: 1 });
      ok("base" in r && r.merged, "the merge is made");
      ok(seen.length > 0 && seen.every((a) => a.slice(0, ROUND_GIT.length).join(" ") === ROUND_GIT.join(" ")), "every git call starts with the runner's flags");
      ok(ROUND_GIT.join(" ") === LOCAL_GIT.join(" ") && ROUND_GIT.includes("core.hooksPath=/dev/null") && ROUND_GIT.includes("core.fsmonitor=false") && ROUND_GIT.includes("core.attributesFile=/dev/null"), "which are live-run.ts LOCAL_GIT's: hooks, fsmonitor and the global attributes file off");
      // Every call mergeMain makes, commit-tree's and its own check's among them, has gitEnv's every setting; commit-tree's
      // the bot's identity variables too, and no other call any (review pass 3).
      const want = gitEnv(home);
      const hasEnv = (e: Record<string, string>) => Object.entries(want).every(([k, v]) => e[k] === v);
      const at = seen.findIndex((a) => a.includes("commit-tree"));
      ok(at !== -1 && envs.length === seen.length && envs.every(hasEnv), `git runs with the runner's environment on every call (${envs.length}), commit-tree's included: no global or system config, git's own HOME`);
      ok(Object.entries(asBot).every(([k, v]) => envs[at]?.[k] === v) && envs.every((e, i) => i === at || !("GIT_AUTHOR_NAME" in e)), "commit-tree's carries the bot as author and committer, and no other call does");
      fx(flagged.bare, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
      const enc = await mergeMain(git, flagged.bare, home, { head: fHead, main: fMain, bot: BOT, ticket: TICKET, round: 2 });
      ok("base" in enc && enc.merged && !/^encoding /m.test(objectOf(flagged.bare, enc.base).split("\n\n")[0]!), "a repository's commit encoding puts no encoding header on the merge");
    });

    // No attributes file of the runner user's or the system's (SMD-5327 PR 2c-2 review pass 2): git reads
    // `~/.config/git/attributes` with no config at all, so a merge driver there would make run()'s merge, under one HOME,
    // other than the gate's remake under another. ROUND_GIT and LOCAL_GIT turn the global file off, gitEnv the system's.
    await section("mergeMain and the gate's git read no attributes file of the user's or the system's (SMD-5327 PR 2c-2 review pass 2)", async () => {
      const userHome = mkdtempSync(join(root, "userhome-"));
      mkdirSync(join(userHome, ".config", "git"), { recursive: true });
      writeFileSync(join(userHome, ".config", "git", "attributes"), "*.json merge=binary\n");
      const said = async (argv: string[]) => realGitSpawn([...ROUND_GIT, ...argv], gitEnv(userHome));
      const asRound = [await said(["var", "GIT_ATTR_GLOBAL"]), await said(["var", "GIT_ATTR_SYSTEM"])];
      const runner = gitRunner(userHome);
      const asGate = [runner(["var", "GIT_ATTR_GLOBAL"]), runner(["var", "GIT_ATTR_SYSTEM"])];
      const bare = Bun.spawnSync([GIT, "var", "GIT_ATTR_GLOBAL"], { env: { PATH: "/usr/bin:/bin", HOME: userHome, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe" }).stdout.toString().trim();
      ok(bare === join(userHome, ".config", "git", "attributes") && [asRound, asGate].every(([g, sys]) => g?.code === 0 && g.stdout.trim() === "/dev/null" && sys?.code !== 0 && sys?.stdout.trim() === ""), `git with neither names the user's attributes file; a round's git (ROUND_GIT, gitEnv) and the gate's (live-run.ts gitRunner) name /dev/null as the global one and none as the system's (${bare === join(userHome, ".config", "git", "attributes") ? "the control names it" : `the control: ${bare}`}; ${JSON.stringify([asRound, asGate].map((x) => x.map((y) => [y?.code, y?.stdout.trim()])))})`);
      // A merge driver in that file: each side edits a different end of x.json, which the binary driver can't merge.
      const at = freshRepo();
      const lines = Array.from({ length: 30 }, (_, i) => `entry ${i}`).join("\n") + "\n";
      const start = at.commit(at.tree({ "f.txt": "base\n", "x.json": lines }), [at.base], "[core] the data (SMD-8)");
      const aHead = at.commit(at.tree({ "f.txt": "base\n", "x.json": `the worker's top\n${lines}` }), [start], "[core] the data's top (SMD-9)", asBot);
      const aMain = at.commit(at.tree({ "f.txt": "base\n", "x.json": `${lines}main's bottom\n` }), [start], "[core] the data's bottom (SMD-8)");
      const withFile = Bun.spawnSync([GIT, "-C", at.bare, "merge-tree", "--write-tree", aHead, aMain], { env: { PATH: "/usr/bin:/bin", HOME: userHome, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe" });
      const r = await mergeMain(git, at.bare, userHome, { head: aHead, main: aMain, bot: BOT, ticket: TICKET, round: 1, at: "step7" });
      const plain = await mergeMain(git, at.bare, home, { head: aHead, main: aMain, bot: BOT, ticket: TICKET, round: 1, at: "step7" });
      const treeOf = (c: string) => fx(at.bare, ["rev-parse", `${c}^{tree}`]).trim();
      const viaGate = runner(["-C", at.bare, ...mergeTreeArgs(aHead, aMain)]);
      ok(withFile.exitCode === 1 && "base" in r && r.merged && "base" in plain && treeOf(r.base) === treeOf(plain.base) && viaGate.code === 0 && viaGate.stdout.split("\0")[0] === treeOf(plain.base), `\`*.json merge=binary\` in the user's attributes file: git reading it conflicts; mergeMain under that HOME merges as under an empty one, and the gate's git makes the same tree (${withFile.exitCode}, ${JSON.stringify(r).slice(0, 120)}, gate exit ${viaGate.code})`);
      const m = "base" in r ? r.base : "";
      const step7 = checkStep7Merge({ bareRepo: at.bare, base: at.base, branch: m, ciBase: aMain, runnerMerge: { commit: m, head: aHead, main: aMain }, bot: BOT, ticket: { identifier: TICKET, verify: [] }, workerReport: "", reviewFindings: [], sizeCapBytes: 1_000_000, hostPaths: [], hostNames: [], deps: { git: runner, commitlint: () => ({ ok: true, problems: [] }), scanSecrets: () => [] } });
      ok(step7.length === 2 && step7.every((c) => c.pass), `the gate's step 7 checks, its git under that HOME, pass on run()'s merge (${JSON.stringify(step7.map((c) => [c.name, c.pass, c.detail.slice(0, 80)]))})`);
    });

    await section("mergeMain: a repository's author and committer config can't make the merge another's (review pass 1)", async () => {
      const own = freshRepo();
      const oHead = own.commit(own.tree({ "f.txt": "work\n", "g.txt": "g\n" }), [own.base], "[core] work (SMD-9)", asBot);
      const oMain = own.commit(own.tree({ "f.txt": "base\n", "g.txt": "g\n", "m.txt": "m\n" }), [own.base], "[core] main (SMD-8)");
      fx(own.bare, ["config", "author.name", "Someone Else"]);
      fx(own.bare, ["config", "committer.email", "someone@example.com"]);
      // The control: git's user.* on the command line alone loses to the repository's author.* and committer.*. The
      // fixtures' git, without fx's identity variables, which would outrank both.
      const plain = Bun.spawnSync([GIT, "-C", own.bare, "-c", `user.name=${BOT.name}`, "-c", `user.email=${BOT.email}`, "commit-tree", "-m", "x", "-p", oHead, `${oHead}^{tree}`], { env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "pipe" });
      ok(plain.exitCode === 0, `the control's commit is made (${plain.stderr.toString().trim().slice(0, 160)})`);
      const plainHeader = plain.exitCode === 0 ? objectOf(own.bare, plain.stdout.toString().trim()) : "";
      ok(plainHeader.includes("author Someone Else <") && plainHeader.includes(" <someone@example.com> "), "the control: the repository's config wins over user.* on the command line");
      const r = await mergeMain(git, own.bare, home, { head: oHead, main: oMain, bot: BOT, ticket: TICKET, round: 1 });
      const header = "base" in r ? objectOf(own.bare, r.base).split("\n\n")[0]! : "";
      ok("base" in r && r.merged && header.includes(`author ${BOT.name} <${BOT.email}> `) && header.includes(`committer ${BOT.name} <${BOT.email}> `), `mergeMain's merge is the bot's all the same (${JSON.stringify(r)})`);
    });

    await section("checkRunnerMerge: the merge mergeMain made passes; any other commit doesn't", async () => {
      const check = (c: string, more: Partial<{ head: string; main: string; bot: Bot; message: string }> = {}) => checkRunnerMerge(git, repo.bare, home, c, { head, main, bot: BOT, message, ...more });
      ok(made !== "" && (await check(made)).length === 0, "the merge mergeMain made passes");
      const tree = objectOf(repo.bare, made).split("\n")[0]!.slice(5);
      /** That `c` is refused, with a problem naming `words`; `more` changes what it is held to. */
      const refused = async (what: string, c: string, words: string, more?: Parameters<typeof check>[1]) => {
        const p = await check(c, more);
        ok(p.length > 0 && p.some((x) => x.includes(words)), `${what} is refused (${JSON.stringify(p)})`);
      };
      await refused("parents swapped", repo.commit(tree, [main, head], message.slice(0, -1), asBot), "its parents are not");
      await refused("a third parent", repo.commit(tree, [head, main, clash], message.slice(0, -1), asBot), "its parents are not");
      await refused("one parent", repo.commit(tree, [head], message.slice(0, -1), asBot), "its parents are not");
      const ls = fx(repo.bare, ["ls-tree", tree]);
      const extra = fx(repo.bare, ["mktree"], { stdin: `${ls}100644 blob ${repo.blob("not main's\n")}\textra.txt\n` }).trim();
      await refused("a tree with a file the merge doesn't hold", repo.commit(extra, [head, main], message.slice(0, -1), asBot), "its tree");
      await refused("another author", repo.commit(tree, [head, main], message.slice(0, -1), { ...asBot, GIT_AUTHOR_NAME: "Someone" }), "its author is not the bot");
      await refused("another author's email", repo.commit(tree, [head, main], message.slice(0, -1), { ...asBot, GIT_AUTHOR_EMAIL: "someone@example.com" }), "its author is not the bot");
      await refused("another committer", repo.commit(tree, [head, main], message.slice(0, -1), { ...asBot, GIT_COMMITTER_NAME: "Someone" }), "its committer is not the bot");
      await refused("a changed message", repo.commit(tree, [head, main], `${message.slice(0, -1)} and more`, asBot), "its message");
      const object = objectOf(repo.bare, made);
      const at = object.indexOf("\n\n");
      const raw = (extraHeader: string, body = object.slice(at + 2)): string => fx(repo.bare, ["hash-object", "-t", "commit", "-w", "--stdin"], { stdin: `${object.slice(0, at)}\n${extraHeader}\n${body}` }).trim();
      await refused("a signature header", raw("gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEz\n -----END PGP SIGNATURE-----\n"), "gpgsig");
      await refused("a SHA-256 signature header", raw("gpgsig-sha256 -----BEGIN SSH SIGNATURE-----\n -----END SSH SIGNATURE-----\n"), "gpgsig-sha256");
      await refused("a mergetag header", raw("mergetag object " + main + "\n type commit\n"), "mergetag");
      await refused("an encoding header", raw("encoding ISO-8859-1\n"), "encoding");
      await refused("the message with no line end", raw("", message.slice(0, -1)), "its message");
      // A merge where none was due: main already in the head, so its tree is the head's and it brings nothing, but it is
      // still not what the runner makes.
      const headTree = objectOf(repo.bare, head).split("\n")[0]!.slice(5);
      await refused("a merge of a main already in the head", repo.commit(headTree, [head, repo.base], mergeMessage(head, repo.base, TICKET, 1).slice(0, -1), asBot), "no merge was due", { main: repo.base, message: mergeMessage(head, repo.base, TICKET, 1) });
      await refused("a merge with a main that conflicts", repo.commit(tree, [head, clash], mergeMessage(head, clash, TICKET, 1).slice(0, -1), asBot), "conflict", { main: clash, message: mergeMessage(head, clash, TICKET, 1) });
      const notCommit = await check(tree);
      ok(notCommit.length > 0, "a tree's id is no merge");
      // An annotated tag pointing at the very merge: `cat-file commit` would follow it to a passing merge (SMD-5327 PR 2a).
      const tag = fx(repo.bare, ["mktag"], { stdin: `object ${made}\ntype commit\ntag round-1\ntagger Fixture <fixture@example.com> 1700000000 +0000\n\nthe merge, tagged\n` }).trim();
      await refused("an annotated tag of the merge, in its place", tag, "resolves to another commit");
    });

    await section("step 7's merge (SMD-5327 PR 2c-2): words of its own, and a merge held to them", async () => {
      const at7 = mergeMessage(head, main, TICKET, 1, "step7");
      ok(at7 === mergeMessage(head, main, TICKET, 1, "step7") && at7 === `[core] Merge main ${main.slice(0, 9)} into rework round 1's gated head ${head.slice(0, 9)} at step 7 (${TICKET})\n` && at7 !== message && mergeMessage(head, main, TICKET, 1, "base") === message, "step 7's message is deterministic, its own words, never the base's; `base` is the base's, as with no word");
      const opts = commitlint.parserPreset.parserOpts;
      const subject = at7.trimEnd();
      const typed = opts.headerPattern.exec(subject);
      const ref = commitlint.plugins[0]!.rules["ticket-ref"]({ type: typed?.[1] ?? null, header: subject });
      ok(typed?.[1] === "core" && ref[0] === true && at7.endsWith(`(${TICKET})\n`) && !at7.slice(0, -1).includes("\n"), "it passes commitlint's grammar: one line, a [core] subject ending in its ticket");
      const r = await mergeMain(git, repo.bare, home, { head, main, bot: BOT, ticket: TICKET, round: 1, at: "step7" });
      const m = "base" in r ? r.base : "";
      ok(m !== "" && m !== made && objectOf(repo.bare, m).endsWith(`\n\n${at7}`), `mergeMain at step 7 makes the merge with step 7's words (${JSON.stringify(r)})`);
      ok((await checkRunnerMerge(git, repo.bare, home, m, { head, main, bot: BOT, message: at7 })).length === 0, "held to step 7's words, it is the runner's merge");
      const asBase = await checkRunnerMerge(git, repo.bare, home, m, { head, main, bot: BOT, message });
      const baseAs7 = await checkRunnerMerge(git, repo.bare, home, made, { head, main, bot: BOT, message: at7 });
      ok(asBase.some((x) => x.includes("its message")) && baseAs7.some((x) => x.includes("its message")), "held to the base's words, step 7's merge is refused; and the base's merge held to step 7's");
    });

    await section("publishedRun: the rounds a published run's record keeps", () => {
      const H = "a".repeat(40);
      const P1 = "b".repeat(40);
      const P2 = "c".repeat(40);
      const rec = (more: Partial<RunRecord> = {}): RunRecord => ({ run: "r1", ticket: TICKET, base: "0".repeat(40), branch: "agent/smd-9-x", head: H, claimId: "c1", pr: 100, pgid: null, step: "end", outcome: null, owed: [], startedAt: "2026-12-14T09:00:00Z", endedAt: null, sessions: [], gate: null, notes: [], ...more });
      /** A round; one with a head pushed it, GitHub taking it, unless `pushed` says otherwise. */
      const round = (n: number, readAt: string, sessionStarted: boolean, pushedHead: string | null, pushed: ReworkRound["pushed"] = pushedHead === null ? undefined : "yes"): ReworkRound => ({ n, run: `round-${n}`, readAt, sessionStarted, pushedHead, ...(pushed ? { pushed } : {}) });
      const old = publishedRun(rec(), "file", true);
      ok(JSON.stringify(old) === JSON.stringify({ run: "r1", pr: 100, branch: "agent/smd-9-x", pushedHead: H, claimId: "c1", tokenKept: true, rounds: 0, lastReadAt: null, ciFailed: false, relabelOwed: false, prOpen: true }), `a record with no rounds reads as before: none, never read, the record's head (${JSON.stringify(old)})`);
      ok(publishedRun(rec({ ci: { head: H, failed: ["checks"] } }), "file", null).ciFailed && JSON.stringify(publishedRun(rec({ rounds: [] }), "file", true)) === JSON.stringify(old), "its CI failure on its head still counts, and an empty rounds list reads as none");
      const one = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1)] }), "file", true);
      ok(one.rounds === 1 && one.lastReadAt === "2026-12-15T10:00:00Z" && one.pushedHead === P1, `a round that pushed: one round, its read time, its head the one last pushed (${JSON.stringify(one)})`);
      const two = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "2026-12-16T10:00:00Z", true, P2)] }), "file", true);
      ok(two.rounds === 2 && two.lastReadAt === "2026-12-16T10:00:00Z" && two.pushedHead === P2, "two that pushed: two rounds, the last's read time and head");
      const short = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "2026-12-16T10:00:00Z", true, null)] }), "file", true);
      ok(short.rounds === 2 && short.lastReadAt === "2026-12-15T10:00:00Z" && short.pushedHead === P1, "a second that ended short after its session, pushing nothing: it counts, but neither the window nor the head moves (review pass 2)");
      const before = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "2026-12-16T10:00:00Z", false, null)] }), "file", true);
      ok(before.rounds === 1 && before.lastReadAt === "2026-12-15T10:00:00Z" && before.pushedHead === P1, "a second that ended before its session counts for nothing: neither a round nor a read");
      // A head written with its session not said started (killed before its entry said so, or its settle not yet run) is a
      // round that ran: counted, and its push read (SMD-5327 PR 2a review pass 4).
      const unsaid = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", false, P1)] }), "file", true);
      ok(unsaid.rounds === 1 && unsaid.pushedHead === P1, "a round whose head was written though its session wasn't said started: counted, its head the one last pushed");
      const none = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, null)] }), "file", true);
      ok(none.pushedHead === H && none.rounds === 1, "a round that pushed nothing leaves the record's head as the one last pushed");
      ok(publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1)], ci: { head: P1, failed: ["checks"] } }), "file", true).ciFailed && !publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1)], ci: { head: H, failed: ["checks"] } }), "file", true).ciFailed, "CI failed on the round's head is a failure of the head last pushed; on the publish's head, no longer");
      // Review pass 1: a push's outcome, and the rounds read by their number.
      const refused = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "no")] }), "file", true);
      ok(refused.pushedHead === H && refused.pushUnsettled === undefined && refused.rounds === 1 && refused.lastReadAt === null, "a round whose push didn't land leaves the record's head as the one last pushed, and the window at the PR's opening (review pass 2)");
      const refusedAfter = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "yes"), round(2, "2026-12-16T10:00:00Z", true, P2, "no")] }), "file", true);
      ok(refusedAfter.lastReadAt === "2026-12-15T10:00:00Z" && refusedAfter.rounds === 2, "a later round whose push was refused counts, and the feedback it read is still the next round's (review pass 2)");
      const maybe = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "maybe")] }), "file", true);
      ok(maybe.pushUnsettled === 1 && maybe.pushedHead === "", `a round whose push may have landed leaves the head unknown (${JSON.stringify(maybe)})`);
      const held = reworkFirstReasons(ticketFor(), [maybe], RULES).reasons;
      ok(held.length === 1 && held[0]!.includes("round 1 may or may not have pushed"), `and the rework rule holds the ticket for that alone (${JSON.stringify(held)})`);
      const settledAfter = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "maybe"), round(2, "2026-12-16T10:00:00Z", true, P2, "yes")] }), "file", true);
      ok(settledAfter.pushUnsettled === undefined && settledAfter.pushedHead === P2, "a later round that pushed decides over an earlier maybe");
      ok(refusedAfter.pushedHead === P1, "a later refused push leaves the earlier taken push's head");
      const unordered = publishedRun(rec({ rounds: [round(2, "2026-12-16T10:00:00Z", true, P2), round(1, "2026-12-15T10:00:00Z", true, P1)] }), "file", true);
      ok(unordered.lastReadAt === "2026-12-16T10:00:00Z" && unordered.pushedHead === P2 && unordered.rounds === 2, "rounds out of order in the list are read by their number");
      // Review pass 3: the latest landed round's read time decides; one that doesn't parse holds the ticket, never an
      // earlier round's, which would hand the next round feedback that push answered.
      const badRead = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), { ...round(2, "x", true, P2), readAt: null as unknown as string }] }), "file", true);
      ok(badRead.readUnreadable === 2 && badRead.lastReadAt === null && badRead.rounds === 2, "a latest round that pushed with no read time is unreadable, not the earlier one's");
      const emptyRead = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "", true, P2)] }), "file", true);
      const emptyHeld = reworkFirstReasons(ticketFor(), [emptyRead], { ...RULES, rounds: 5 }).reasons;
      ok(emptyRead.readUnreadable === 2 && emptyRead.lastReadAt === null && emptyRead.pushedHead === P2 && emptyHeld.length === 1 && emptyHeld[0]!.includes("round 2 pushed, but where its feedback's window ended can't be read"), `a latest round whose read time doesn't parse ("") holds the ticket for that alone (${JSON.stringify(emptyHeld)})`);
      const refusedBad = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "", true, P2, "no")] }), "file", true);
      ok(refusedBad.readUnreadable === undefined && refusedBad.lastReadAt === "2026-12-15T10:00:00Z", "a bad read time on a round whose push was refused holds nothing: that round moves no window");
      // SMD-5327 PR 2d (the maintainer's call 2 of 2026-12-30, PR 2d): the next window starts at the last landed round's
      // `windowEnd`, agent-rework's add it was taken by, its read time standing in on an entry written before.
      const ended = publishedRun(rec({ rounds: [{ ...round(1, "2026-12-15T10:00:00Z", true, P1), windowEnd: "2026-12-15T08:00:00.000Z" }] }), "file", true);
      ok(ended.lastReadAt === "2026-12-15T08:00:00.000Z" && ended.readUnreadable === undefined, `a landed round's window's end, not its read time, is where the next window starts (${ended.lastReadAt})`);
      ok(one.lastReadAt === "2026-12-15T10:00:00Z", "an entry with no windowEnd (written before PR 2d) falls back to its read time");
      for (const [what, bad] of [["no time", "x"], ["null", null], ["empty", ""]] as const) {
        const odd = publishedRun(rec({ rounds: [{ ...round(1, "2026-12-15T10:00:00Z", true, P1), windowEnd: bad as unknown as string }] }), "file", true);
        const oddHeld = reworkFirstReasons(ticketFor(), [odd], RULES).reasons;
        ok(odd.readUnreadable === 1 && odd.lastReadAt === null && oddHeld.length === 1 && oddHeld[0]!.includes("where its feedback's window ended can't be read"), `a windowEnd that is there but ${what} holds the ticket, never read from the read time (${JSON.stringify(oddHeld)})`);
      }
      const refusedEnd = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), { ...round(2, "2026-12-16T10:00:00Z", true, P2, "no"), windowEnd: "2026-12-16T08:00:00.000Z" }] }), "file", true);
      ok(refusedEnd.lastReadAt === "2026-12-15T10:00:00Z", "a later round whose push didn't land moves no window, its windowEnd unread");
      // Review pass 3: a round killed between writing its head and its push's outcome may have pushed.
      const killed = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "yes"), { n: 2, run: "round-2", readAt: "2026-12-16T10:00:00Z", sessionStarted: true, pushedHead: P2 }] }), "file", true);
      const killedHeld = reworkFirstReasons(ticketFor(), [killed], { ...RULES, rounds: 5 }).reasons;
      ok(killed.pushUnsettled === 2 && killed.pushedHead === "" && killedHeld.length === 1 && killedHeld[0]!.includes("round 2 may or may not have pushed"), `a round with a head, no push outcome and no end is held as unsettled, not as someone else's push (${JSON.stringify(killedHeld)})`);
      const endedNoPush = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1, "yes"), { n: 2, run: "round-2", readAt: "2026-12-16T10:00:00Z", sessionStarted: true, pushedHead: P2, endedAt: "2026-12-16T11:00:00Z" }] }), "file", true);
      ok(endedNoPush.pushUnsettled === undefined && endedNoPush.pushedHead === P1, "one with a head and no outcome that ended pushed nothing");
      // Review pass 3: each round number once, the list's last entry for it.
      const twice = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, null, "no"), round(1, "2026-12-15T12:00:00Z", true, P1, "yes")] }), "file", true);
      ok(twice.rounds === 1 && twice.pushedHead === P1 && twice.lastReadAt === "2026-12-15T12:00:00Z", `two entries for round 1 count one round, the later entry's (${JSON.stringify(twice)})`);
      // PR 2b review pass 3 (the maintainer's call, 2026-12-18): a round that ended `again` (agent-rework added again
      // mid-round) counts not toward the cap, though its session started; one that wrote a head is counted all the same.
      const again: ReworkRound = { ...round(2, "2026-12-16T10:00:00Z", true, null), again: true, endedAt: "2026-12-16T11:00:00Z", ended: "agent-rework added again" };
      const withAgain = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), again] }), "file", true);
      ok(withAgain.rounds === 1 && withAgain.pushedHead === P1 && withAgain.lastReadAt === "2026-12-15T10:00:00Z", `a round that ended \`again\` is no round toward the cap, and moves neither the head nor the window (${JSON.stringify(withAgain)})`);
      const capHeld = (r: ReturnType<typeof publishedRun>) => reworkFirstReasons(ticketFor(), [r], RULES).reasons.some((x) => x.includes("the most limits.reworkRounds allows"));
      ok(!capHeld(withAgain) && capHeld(publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "2026-12-16T10:00:00Z", true, null)] }), "file", true)), "so a second round that ended `again` leaves the cap of 2 open, where the same round without it reaches the cap");
      const againHead = publishedRun(rec({ rounds: [{ ...again, pushedHead: P2, pushed: "no" }] }), "file", true);
      ok(againHead.rounds === 1, "a round marked `again` that wrote a head is counted all the same, so its push is read");
      // An entry that isn't an object (null, a string) makes them unreadable too, never skipped (the second tidy).
      const notObject = [null, "x"].map((x) => publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), x] as never }), "file", true));
      ok(notObject.every((p) => p.pushedHead === "" && reworkFirstReasons(ticketFor(), [p], { ...RULES, rounds: 5 }).reasons.some((r) => r.includes("a round's entry unreadable"))), `an entry that isn't an object, null or a string, makes the rounds unreadable and holds the ticket (${JSON.stringify(notObject.map((p) => p.pushedHead))})`);
      // Review pass 4: the next round's number is past every entry's, counted or not.
      ok(withAgain.lastN === 2 && withAgain.rounds === 1 && publishedRun(rec({ rounds: [round(3, "2026-12-16T10:00:00Z", false, null)] }), "file", true).lastN === 3, `the highest entry's number is kept apart from the rounds counted, an \`again\` round's and one never started included (${JSON.stringify(withAgain)})`);
      // Review pass 12: an entry whose number isn't a whole number from 1 within 2^53 makes the rounds unreadable, never
      // skipped: the head the runner last pushed is unknown, and the rule holds the ticket.
      const malformed = [1.5, 0, -3, 1e308].map((n) => publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(n, "2026-12-16T10:00:00Z", true, P2)] }), "file", true));
      const malformedHeld = malformed.map((p) => reworkFirstReasons(ticketFor(), [p], { ...RULES, rounds: 5 }).reasons);
      ok(malformed.every((p) => p.pushedHead === "" && p.pushUnsettled === undefined && p.lastN === undefined) && malformedHeld.every((h) => h.length === 1 && h[0]!.includes("a round's entry unreadable")), `an entry numbered 1.5, 0, -3 or 1e308 makes the rounds unreadable and holds the ticket for that alone (${JSON.stringify(malformedHeld)})`);
      const whole = publishedRun(rec({ rounds: [round(1, "2026-12-15T10:00:00Z", true, P1), round(2, "2026-12-16T10:00:00Z", true, P2)] }), "file", true);
      ok(JSON.stringify(whole) === JSON.stringify(two) && whole.lastN === 2 && reworkFirstReasons(ticketFor(), [whole], { ...RULES, rounds: 5 }).reasons.length === 0, "entries of whole numbers from 1 read as before");
    });

  } catch (e) {
    // The sections catch their own throws: this is the fixtures' setup, which runs outside any.
    failed++;
    console.log(`  ✗ the fixtures' setup threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/round-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
