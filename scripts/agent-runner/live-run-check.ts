/**
 * live-run-check.ts — the offline self-check of the executor's new logic (SMD-4087 cut 2c-3): the Verify and named-id
 * parsers, the brief-ticket builder on a stubbed Linear client, and the bare repository: its provisioning on a stubbed
 * git and, since SMD-4574, its sweep, its lock, the refs it may hold, and on real git an old bare repository's sweep, a
 * new one's, and the per-run clones taking `main` alone. Since cut 3b-2b-2, `--publish`: what it takes from the config
 * and the App's key, the run's branch on GitHub, the team's Linear git automation, the reads together, the publish main
 * hands the live run, and main itself, driven on stubs with a state directory of the check's own, to its refusals before
 * any request and before the claim and to --plan's lines. No network, no session, no spend, so CI runs it
 * (`bun scripts/agent-runner/live-run.ts --self-check`).
 */

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, isDefaultLimits, limitsText } from "./gates.ts";
import { installDir, BARE_REPO, PLACEHOLDER_BOT, PUBLISH_BASE, claimFactsFor, RUNNER_MADE, RUN_LIMITS, STATE_DIR, runInputFor, runLimitsOf, SWEEP_PENDING, automationMoves, baseClaudeProblem, classReadApart, ensureBareRepo, ensureConfigDir, execEnv, exitOf, outcomeWords, gitDown, gitRunner, heldAfterStepZero, installCommit, runnerFor, sessionLimitsFor, hostNamesOf, hostPathsFor, liveDepsFor, runDepsFor, roundPlanLines, withMainNow, livePublishFor, loadRunner, lockBareRepo, main, openRunLines, stepZero, stepZeroClaudes, stepZeroDeps, parseCommitlint, parseNamed, parseVerify, publishSetup, readAutomation, readsBeforeClaim, remoteBranch, runBot, runTaken, sessionPaths, strayRefs, sweepBareRepo, takeTicket, ticketFor, writeBotConfig, type AutomationRule, type Board, type ExecCtx, type ExecEnv, type Io } from "./live-run.ts";
import { GIT_SAFE, sha256Text, type Config, type Runner } from "./facts.ts";
import { APP_KEY_FILE, GITHUB_MAIN_REF } from "./github.ts";
import { START_FLAGS, startFlagsProblem } from "./dry-run.ts";
import { prepareClone } from "./clone.ts";
import { prepareReviewCheckout } from "./run.ts";
import { fixtureGit } from "./fixture-git.ts";
import { INSTALL_DIR, startedAgainWithFlags } from "./install.ts";
import { PACKAGES_RECORD } from "./install-packages.ts";
import { pathsProblem } from "./profile.ts";
import { LinearRateLimited, type Gql, type GqlResult } from "../../db/linear-api.ts";
import type { GitRun } from "./gate.ts";
import type { ApprovalFacts, Ticket, TicketApproval } from "./select.ts";
import { FOLD_READ, type ProcessDeps } from "./reconcile.ts";
import { readRecord, runDir, startRecord, updateRecord } from "./record.ts";
import { claimsDir, writeToken } from "./claims.ts";
import { markedLinear } from "./board.ts";
import type { HostPath } from "./text.ts";

/** A stub board row: ticketFor reads only its identifier. */
const row = (identifier: string): Ticket => ({ identifier }) as unknown as Ticket;

/** A stub Linear client that answers the one ISSUE query with a fixed issue, or an error. */
function stubGql(issue: { identifier: string; title: string; description: string | null } | null, errors: GqlResult<unknown>["errors"] = []): Gql {
  return (async () => ({ data: { issue }, errors })) as unknown as Gql;
}

/**
 * A stub Linear client whose every read throws `e` from its request (a rate limit, a refusal, or Linear not answering),
 * marked as loadRunner's client marks it (board.ts `markedLinear`).
 */
function throwingGql(e: Error): Gql {
  return markedLinear((async () => { throw e; }) as unknown as Gql);
}

/** A stub git: each call's reply by the subcommand it runs, so ensureBareRepo runs with no real git. */
function stubGit(opts: { initCode?: number; fetchCode?: number; rev?: string; config?: string; refs?: string | string[]; gcCode?: number; fsck?: string; symrefCode?: number } = {}): { git: GitRun; calls: string[][] } {
  const calls: string[][] = [];
  // A list of listings answers one per call, the last repeated.
  const listings = Array.isArray(opts.refs) ? [...opts.refs] : [opts.refs ?? "refs/heads/main\n"];
  const git: GitRun = (args) => {
    calls.push(args);
    if (args.includes("init")) return { code: opts.initCode ?? 0, stdout: "", stderr: opts.initCode ? "init boom" : "" };
    if (args.includes("for-each-ref")) return { code: 0, stdout: listings.length > 1 ? (listings.shift() as string) : listings[0], stderr: "" };
    // No symbolic ref at a kept name (review pass 8), or a read that fails (`symrefCode`, review pass 9).
    if (args.includes("symbolic-ref") && args.includes("-q")) return { code: opts.symrefCode ?? 1, stdout: "", stderr: opts.symrefCode ? "symref boom" : "" };
    if (args.includes("--get")) return { code: 1, stdout: "", stderr: "" }; // no remote.origin: a repository the runner made
    if (args.includes("gc")) return { code: opts.gcCode ?? 0, stdout: "", stderr: opts.gcCode ? "gc boom" : "" };
    if (args.includes("fsck")) return { code: 0, stdout: opts.fsck ?? "", stderr: "" };
    if (args.includes("fetch")) return { code: opts.fetchCode ?? 0, stdout: "", stderr: opts.fetchCode ? "fetch boom" : "" };
    if (args.includes("rev-parse")) return { code: 0, stdout: `${opts.rev ?? "a".repeat(40)}\n`, stderr: "" };
    if (args.includes("config")) return { code: 0, stdout: opts.config ?? "local\tcore.bare\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { git, calls };
}

export async function selfCheck(): Promise<number> {
  // Step 0 loads the run's machine, which loads only in a process started with the runner's flags: started without
  // them, as CI starts it, this check starts itself again with them, and gives that start's exit.
  const restarted = startedAgainWithFlags();
  if (restarted !== null) return restarted;
  const foldSaid = { zeros: 0, counts: 0, machine: [] as string[] };
  let passed = 0;
  let failed = 0;
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${String((e as Error)?.message ?? e).slice(0, 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };

  console.log("the Verify parser");
  await ok(() => JSON.stringify(parseVerify("## Problem\nx\n\n## Verify\n* a\n* b\n\n## Notes\nignore")) === JSON.stringify(["a", "b"]), "bullets under a ## Verify heading, stopping at the next heading");
  await ok(() => JSON.stringify(parseVerify("## Verify\n1. one\n2) two\n- three")) === JSON.stringify(["one", "two", "three"]), "numbered (1. and 2)) and dash items all count");
  await ok(() => parseVerify("## Problem\nno verify here\n## Work\ndo it").length === 0, "no Verify section → no items");
  await ok(() => JSON.stringify(parseVerify("Verify:\n- only one\nnot a bullet")) === JSON.stringify(["only one"]), "a plain 'Verify:' line heads a section; a non-bullet line is skipped");
  await ok(() => parseVerify("## Verify\n\n## Next").length === 0, "an empty Verify section → no items");

  console.log("--execute's exit code");
  await ok(() => exitOf("ran") === 0 && exitOf("closed") === 0 && exitOf("neighbour") === 0 && exitOf("published") === 0 && exitOf("owed") === 0 && exitOf("brain") === 1 && exitOf("claim") === 1, "--execute exits 0 once the run ran (an owed publish included, cut 3b-3c), 1 at the brain or the claim");
  await ok(() => outcomeWords({ stage: "neighbour", outcome: null }) === "not run" && outcomeWords({ stage: "closed", outcome: null }) === "not run" && outcomeWords({ stage: "claim", outcome: null }) === "not run" && outcomeWords({ stage: "owed", outcome: null }) === "gate passed" && outcomeWords({ stage: "ran", outcome: "work-failure" }) === "work-failure", "a stage that ran nothing says not run, never the gate passed (SMD-5137 PR 3b review pass 2)");

  console.log("the named-id parser");
  await ok(() => JSON.stringify(parseNamed("relates to SMD-100 and SMD-200, and SMD-100 again", "SMD-9")) === JSON.stringify(["SMD-100", "SMD-200"]), "same-team ids are deduped and kept in order");
  await ok(() => parseNamed("this is SMD-9 itself, plus ENG-42", "SMD-9").length === 0, "the ticket's own id is excluded, and another team's id (ENG-42) is not captured (the runner works one team)");
  await ok(() => parseNamed("no ids, just smd-100 lowercase and 100-200", "SMD-9").length === 0, "lowercase and number-first strings are not team keys");
  await ok(() => parseNamed("uses UTF-8 and SHA-256 but names SMD-50", "SMD-9").join() === "SMD-50", "tokens shaped like a team key (UTF-8, SHA-256) are not taken for ticket ids; a same-team id is");

  console.log("the brief-ticket builder");
  await ok(async () => {
    const r = await ticketFor(stubGql({ identifier: "SMD-9", title: "Fix it", description: "## Problem\nbroken\n## Verify\n- it works\nrelates to SMD-5" }), row("SMD-9"));
    return r.ok && r.ticket.title === "Fix it" && JSON.stringify(r.ticket.verify) === JSON.stringify(["it works"]) && JSON.stringify(r.ticket.named) === JSON.stringify(["SMD-5"]);
  }, "fetches the description, and parses Verify and the named ids into the BriefTicket");
  await ok(async () => {
    const r = await ticketFor(stubGql(null, [{ message: "not authorized" }]), row("SMD-9"));
    return !r.ok && r.problem.includes("not authorized");
  }, "a Linear error is a problem, not a ticket");
  await ok(async () => {
    const r = await ticketFor(stubGql(null), row("SMD-9"));
    return !r.ok && r.problem.includes("no issue");
  }, "a missing issue is a problem");
  await ok(async () => {
    const r = await ticketFor(stubGql({ identifier: "SMD-9", title: "Fix​it", description: "ok" }), row("SMD-9"));
    return !r.ok && r.problem.includes("can't be briefed");
  }, "a title with a character that doesn't show is refused (ticketProblem)");
  await ok(async () => {
    const r = await ticketFor(stubGql({ identifier: "SMD-9", title: "T", description: null }), row("SMD-9"));
    return r.ok && r.ticket.description === "" && r.ticket.verify.length === 0;
  }, "a null description reads as empty, with no Verify");

  console.log("the runner's git, bounded (SMD-4635)");
  // `git version` prints about 30 bytes, and has exited by the time Bun reads them: over a bound of 5 it still says so.
  await ok(() => {
    const g = gitRunner(tmpdir());
    const over = g(["version"], { maxBytes: 5 });
    const under = g(["version"], { maxBytes: 1000 });
    const free = g(["version"]);
    return over.overflow === true && under.overflow === false && under.code === 0 && free.overflow === false && free.stdout.startsWith("git version") && under.stdoutBytes === Buffer.byteLength(under.stdout) && under.boundBytes === 1000 && free.boundBytes === undefined;
  }, "gitRunner says an answer passed its maxBytes (overflow), even one git finished; under the bound, or with none, it doesn't; it counts stdout's bytes as read");
  await ok(() => {
    const none = gitRunner(tmpdir())(["version"], { maxBytes: 0 });
    return none.overflow === true && none.code !== 0 && none.stdout === "";
  }, "a bound below a byte is refused, git never started: Bun would read a maxBuffer of 0 as none");
  await ok(() => {
    // Ten 0xFF bytes in a blob: git writes ten; decoded, each is U+FFFD, three bytes in UTF-8.
    const repo = mkdtempSync(join(tmpdir(), "obr-bytes-"));
    try {
      const g = gitRunner(repo);
      g(["init", "-q", repo]);
      writeFileSync(join(repo, "ff.bin"), Buffer.alloc(10, 0xff));
      const id = g(["-C", repo, "hash-object", "-w", "ff.bin"]).stdout.trim();
      const blob = g(["-C", repo, "cat-file", "blob", id]);
      return blob.stdoutBytes === 10 && Buffer.byteLength(blob.stdout) === 30;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, "gitRunner counts stdout's bytes as git wrote them: ten 0xFF bytes are ten, not the thirty they decode to");
  await ok(() => {
    // A call's own env reaches git for that call alone (gate.ts `GitRun`, the gate's remade merge tree: SMD-5327 PR 2c-2).
    const repo = mkdtempSync(join(tmpdir(), "obr-env-"));
    try {
      const g = gitRunner(repo);
      g(["init", "-q", "--bare", repo]);
      const own = join(repo, "elsewhere");
      mkdirSync(own);
      const told = g(["-C", repo, "rev-parse", "--git-path", "objects"], { env: { GIT_OBJECT_DIRECTORY: own } }).stdout.trim();
      const after = g(["-C", repo, "rev-parse", "--git-path", "objects"]).stdout.trim();
      return told === own && after !== own && after.endsWith("objects");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, "gitRunner adds a call's own env over the runner's for that call alone: git's object store pointed elsewhere, then not");
  await ok(() => {
    // A call's own env wins over the runner's own (gitEnv sets GIT_CONFIG_GLOBAL=/dev/null): the gate's remake sets HOME
    // over the runner user's this way (gate.ts `remadeTree`; the tidy: the row above set only a key gitEnv never sets).
    const dir = mkdtempSync(join(tmpdir(), "obr-env-wins-"));
    try {
      const file = join(dir, "global");
      writeFileSync(file, "[obr]\n\tseen = yes\n");
      const g = gitRunner(dir);
      const told = g(["config", "--global", "--get", "obr.seen"], { env: { GIT_CONFIG_GLOBAL: file } }).stdout.trim();
      const plain = g(["config", "--global", "--get", "obr.seen"]).stdout.trim();
      return told === "yes" && plain === "";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, "gitRunner lets a call's own env win over the runner's own for that call: GIT_CONFIG_GLOBAL pointed at a file, then back at none");

  console.log("sessionLimitsFor builds a session's limits from its request's turns and budget, which its brief names (SMD-5313)");
  await ok(() => {
    const l = sessionLimitsFor({ maxBudgetUsd: 7.5, maxTurns: 150 });
    return l.maxTurns === 150 && l.maxBudgetUsd === 7.5 && l.model === "claude-opus-5-5" && l.effort === "xhigh";
  }, "sessionLimitsFor: the request's turns and budget, with decision 4's model and effort");
  await ok(() => RUN_LIMITS.maxTurns === 200 && runLimitsOf({ ...DEFAULT_LIMITS, workerUsd: 20 }).maxTurns === 200, "a run's sessions get 200 turns, and a config's limits leave that as it is");

  console.log("the install's commit, for a run's record (SMD-5250)");
  await ok(() => {
    const repo = mkdtempSync(join(tmpdir(), "obr-install-"));
    try {
      const g = gitRunner(repo);
      g(["init", "-q", repo]);
      g(["-C", repo, "-c", "user.name=X", "-c", "user.email=x@x", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "m"]);
      const head = g(["-C", repo, "rev-parse", "HEAD"]).stdout.trim();
      const at = installCommit(g, repo);
      return /^[0-9a-f]{40}$/.test(head) && at.commit === head;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, "installCommit reads the commit a checkout is at");
  await ok(() => {
    const empty = mkdtempSync(join(tmpdir(), "obr-noinstall-"));
    try {
      const at = installCommit(gitRunner(empty), empty);
      return at.commit === null && at.problem.includes("couldn't be read") && at.problem.includes(empty);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  }, "a directory that is no checkout: no commit, and the problem names the directory");
  await ok(() => {
    const junk: GitRun = () => ({ code: 0, stdout: "not-a-commit\n", stderr: "" });
    const at = installCommit(junk, "/i");
    return at.commit === null && at.problem.includes("git answered not-a-commit");
  }, "git answering something that isn't a commit id: no commit, and the problem says what git answered");
  await ok(() => {
    const calls: string[][] = [];
    const g: GitRun = (args) => { calls.push(args); return { code: 0, stdout: `${"d".repeat(40)}\n`, stderr: "" }; };
    installCommit(g, "/i");
    return calls.length === 1 && calls[0]!.join(" ") === "-C /i rev-parse --verify --end-of-options HEAD^{commit}";
  }, "it asks git one thing, the commit HEAD names, in the install");
  await ok(() => {
    const read: GitRun = () => ({ code: 0, stdout: `${"d".repeat(40)}\n`, stderr: "" });
    const on = runnerFor(read, "/i", "2.1.329");
    return on.runner.commit === "d".repeat(40) && on.runner.pinned === "2.1.329" && on.problem === null && on.said === null;
  }, "runnerFor: what --execute records, the install's commit and the pinned version it is given, and nothing said (SMD-5250)");
  await ok(() => {
    const failing: GitRun = () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
    const on = runnerFor(failing, "/i", "2.1.329");
    return on.runner.commit === null && on.runner.pinned === "2.1.329" && on.problem?.includes("/i") === true && on.said === `live-run: ${on.problem}: the run's record keeps it as null`;
  }, "runnerFor with the commit unread: null recorded, the pinned version kept, and the line --execute prints says why and that the run goes on");

  console.log("the bare-repo provisioning");
  const tmp = mkdtempSync(join(tmpdir(), "obr-live-run-"));
  try {
    await ok(() => {
      const { git, calls } = stubGit({ rev: "b".repeat(40) });
      const r = ensureBareRepo(git, join(tmp, "a.git"), "/some/checkout");
      const init = calls.find((c) => c.includes("init"));
      return r.ok && r.base === "b".repeat(40) && r.swept === 0 && init?.includes("--bare") && init.includes("--initial-branch=main") && !calls.some((c) => c.includes("clone")) && calls.some((c) => c.includes("fetch"));
    }, "a missing bare repo is made empty (init, HEAD at main; never a clone of the checkout), then fetched, and the base is its main");
    await ok(() => {
      const { git } = stubGit({ initCode: 1 });
      const r = ensureBareRepo(git, join(tmp, "b.git"), "/some/checkout");
      return !r.ok && r.problem.includes("making the bare repo") && r.problem.includes("init boom");
    }, "a failed init is a problem");
    await ok(() => {
      // SMD-4743: a link planted where RUNNER_MADE goes is refused, never written through.
      const bare = join(tmp, "link.git");
      mkdirSync(bare, { recursive: true });
      const target = join(tmp, "link-target");
      symlinkSync(target, join(bare, RUNNER_MADE));
      const r = ensureBareRepo(stubGit().git, bare, "/some/checkout");
      return !r.ok && r.problem.includes(RUNNER_MADE) && r.problem.includes("ELOOP") && !existsSync(target);
    }, "a symbolic link at the bare repo's RUNNER_MADE is a problem (the open refuses the link), and the link's target stays unwritten");
    await ok(() => {
      const { git } = stubGit({ fetchCode: 1 });
      const r = ensureBareRepo(git, join(tmp, "c.git"), "/some/checkout");
      return !r.ok && r.problem.includes("fetch main");
    }, "a failed fetch is a problem");
    await ok(() => {
      const { git, calls } = stubGit({ config: "local\tcore.bare\nlocal\thook.x.command\nlocal\thook.x.event\n" });
      const r = ensureBareRepo(git, join(tmp, "d.git"), "/some/checkout");
      return !r.ok && r.problem.includes("hook.x.command (local)") && !calls.some((c) => c.includes("fetch"));
    }, "a bare repo whose config holds a key past the allowlist (a config-based hook) is refused before any fetch");
    await ok(() => {
      const { git, calls } = stubGit({ refs: "refs/heads/main\nrefs/heads/agent/smd-9-x\n" });
      const r = ensureBareRepo(git, join(tmp, "e.git"), "/some/checkout");
      return r.ok && r.swept === 0 && !calls.some((c) => c.includes("update-ref") || c.includes("gc"));
    }, "a bare repo holding main and agent/ branches alone is left as it is: nothing deleted, no gc");
    await ok(() => {
      const { git, calls } = stubGit({ refs: "refs/heads/main\nrefs/heads/wip\n" });
      const r = ensureBareRepo(git, join(tmp, "f.git"), "/some/checkout");
      return !r.ok && r.problem.includes("still holds refs/heads/wip") && !calls.some((c) => c.includes("fetch"));
    }, "a ref the sweep could not remove is a problem, before any fetch");
    await ok(() => {
      const bare = join(tmp, "g.git");
      const first = ensureBareRepo(stubGit({ refs: "refs/heads/main\nrefs/heads/wip\n", gcCode: 1 }).git, bare, "/some/checkout");
      const marked = existsSync(join(bare, SWEEP_PENDING));
      // The next run: the refs are gone (the first run deleted them), and the prune now succeeds.
      const { git, calls } = stubGit();
      const second = ensureBareRepo(git, bare, "/some/checkout");
      return !first.ok && first.problem.includes("gc boom") && marked && second.ok && second.swept === 0 && calls.some((c) => c.includes("gc")) && calls.some((c) => c.includes("fsck")) && !existsSync(join(bare, SWEEP_PENDING));
    }, "a sweep that fails after deleting the refs leaves its marker, and the next run, with no stray left, still prunes and checks, then removes the marker");
    await ok(() => {
      const bare = join(tmp, "h.git");
      mkdirSync(bare, { recursive: true });
      writeFileSync(join(bare, SWEEP_PENDING), "pending\n"); // an earlier run's sweep, not finished
      const r = ensureBareRepo(stubGit({ fsck: "dangling blob abc123\n" }).git, bare, "/some/checkout");
      return !r.ok && r.problem.includes("1 object(s) no ref reaches") && existsSync(join(bare, SWEEP_PENDING));
    }, "an object no ref reaches after the prune is a problem, and the marker stays for the next run");
    /** A bare repository the runner made, as far as the code reads the disk, not through git: HEAD and RUNNER_MADE. */
    const made = (name: string): string => {
      const bare = join(tmp, name);
      mkdirSync(bare, { recursive: true });
      writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(bare, RUNNER_MADE), "made\n");
      return bare;
    };
    await ok(() => {
      const bare = made("i.git");
      const { git, calls } = stubGit({ refs: "refs/heads/main\nrefs/heads/wip\n" });
      const r = ensureBareRepo(git, bare, "/some/checkout", false);
      return !r.ok && r.problem.includes("needs a sweep") && r.problem.includes("refs/heads/wip") && !calls.some((c) => c.includes("update-ref") || c.includes("gc") || c.includes("fetch")) && !existsSync(join(bare, SWEEP_PENDING));
    }, "with sweep off (--plan), a due sweep is a refusal naming what it would delete: nothing deleted, pruned or fetched, and no marker");
    await ok(() => {
      // SMD-4743, SMD-4773: a link planted at the sweep's own marker is refused when it is read, before any ref is deleted.
      const bare = made("link-sweep.git");
      const target = join(tmp, "link-sweep-target");
      symlinkSync(target, join(bare, SWEEP_PENDING));
      const { git, calls } = stubGit({ refs: "refs/heads/main\nrefs/heads/wip\n" });
      const r = sweepBareRepo(git, bare);
      return !r.ok && r.problem.includes(SWEEP_PENDING) && r.problem.includes("not a plain file") && !existsSync(target) && !calls.some((c) => c.includes("update-ref") || c.includes("for-each-ref"));
    }, "a symbolic link at SWEEP_PENDING is refused as tampering before the sweep lists or deletes a ref, and the link's target stays unwritten");
    await ok(() => {
      // SMD-4773: a link at RUNNER_MADE to a file that exists would read as the marker through existsSync; it is refused instead.
      const bare = join(tmp, "link-made.git");
      mkdirSync(bare, { recursive: true });
      writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
      const real = join(tmp, "link-made-real");
      writeFileSync(real, "made\n");
      symlinkSync(real, join(bare, RUNNER_MADE));
      const { git, calls } = stubGit({ refs: "refs/heads/main\n" });
      const r = sweepBareRepo(git, bare);
      return !r.ok && r.problem.includes(RUNNER_MADE) && r.problem.includes("not a plain file") && !calls.some((c) => c.includes("update-ref"));
    }, "a symbolic link at RUNNER_MADE, to a file that exists, is refused as tampering rather than read as the marker");
    await ok(() => {
      const { git } = stubGit();
      const r = ensureBareRepo(git, made("j.git"), "/some/checkout", false);
      return r.ok && r.swept === 0;
    }, "with sweep off and nothing due, --plan goes on to fetch main and succeeds, deleting nothing");
    await ok(() => {
      const bare = join(tmp, "k.git");
      const { git, calls } = stubGit();
      const r = ensureBareRepo(git, bare, "/some/checkout", false);
      return !r.ok && r.problem.includes("no bare repo") && calls.length === 0 && !existsSync(bare);
    }, "with sweep off and no bare repo yet, --plan refuses, runs no git and makes none");
    await ok(() => {
      // The listing before the deletes holds a stray, the one after none; then the fetch fails.
      const { git } = stubGit({ refs: ["refs/heads/main\nrefs/heads/wip\n", "refs/heads/main\n"], fetchCode: 1 });
      const r = ensureBareRepo(git, made("l.git"), "/some/checkout");
      return !r.ok && r.problem.includes("fetch main") && r.problem.includes("the sweep deleted 1 stray ref(s)");
    }, "a fetch that fails after a sweep says what the sweep deleted, since that is not undone");
    await ok(() => {
      // SMD-5327 PR 2b review pass 9: `symbolic-ref -q` failing (128) at a kept name, beside a stray, is no answer.
      const bare = made("m.git");
      const { git, calls } = stubGit({ refs: "refs/heads/main\nrefs/heads/wip\n", symrefCode: 128 });
      const r = sweepBareRepo(git, bare);
      return !r.ok && r.problem === "reading whether the bare repo's refs/heads/main is a symbolic ref failed: symref boom" && !calls.some((c) => c.includes("update-ref") || c.includes("gc")) && !existsSync(join(bare, SWEEP_PENDING));
    }, "a read of whether a kept name is a symbolic ref that fails stops the sweep, saying so, before any ref is deleted or a marker written (review pass 9)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log("the bare repo's lock");
  const lockDir = mkdtempSync(join(tmpdir(), "obr-lock-"));
  try {
    const bare = join(lockDir, "repo.git");
    await ok(() => {
      const a = lockBareRepo(bare);
      const b = lockBareRepo(bare);
      if (!a.ok) return false;
      const refused = !b.ok && b.problem.includes(`pid ${process.pid}`);
      a.release();
      a.release(); // twice is safe
      const c = lockBareRepo(bare);
      const again = c.ok;
      if (c.ok) c.release();
      return refused && again;
    }, "a held lock refuses a second taker, in this process too, naming the holder's pid; released (twice is safe), it can be taken again");
    await ok(async () => {
      // Another process takes it, says so, and is then killed: the kernel drops its lock, with no file to clear.
      const self = join(import.meta.dir, "live-run.ts");
      const child = Bun.spawn(["bun", "-e", `const { lockBareRepo } = await import(${JSON.stringify(self)}); const l = lockBareRepo(${JSON.stringify(bare)}); console.log(l.ok ? "held" : "refused"); setTimeout(() => {}, 60000);`], { stdout: "pipe", stderr: "ignore" });
      const reader = child.stdout.getReader();
      const first = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
      const whileHeld = lockBareRepo(bare);
      const refused = !whileHeld.ok && whileHeld.problem.includes(`pid ${child.pid}`);
      if (whileHeld.ok) whileHeld.release();
      child.kill("SIGKILL");
      await child.exited;
      const after = lockBareRepo(bare);
      const took = after.ok;
      if (after.ok) after.release();
      return first.includes("held") && refused && took;
    }, "a lock another process holds refuses, naming its pid; once that process is killed, the lock is free");
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }

  console.log("the refs the bare repo may hold");
  await ok(() => JSON.stringify(strayRefs(`refs/heads/main\nrefs/heads/agent/smd-9-x\nrefs/heads/agent/smd-12-a-b\n${GITHUB_MAIN_REF}\n`)) === "[]", "main, the runner's agent/ branches and GitHub's main as the runner fetched it are kept (SMD-5327 PR 2b review pass 6)");
  await ok(() => JSON.stringify(strayRefs("refs/runner/github-mainx\nrefs/runner/github-main/x\nrefs/runner/other\nrefs/heads/runner/github-main\nrefs/runner\n")) === JSON.stringify(["refs/runner/github-mainx", "refs/runner/github-main/x", "refs/runner/other", "refs/heads/runner/github-main", "refs/runner"]), "any other name under refs/runner/, or one only like GitHub's main's, is a stray");
  await ok(() => JSON.stringify(strayRefs(`refs/heads/main \n${GITHUB_MAIN_REF} refs/heads/agent/smd-9-x\nrefs/heads/agent/smd-9-x \nrefs/heads/agent/smd-9-y refs/heads/main\n`)) === JSON.stringify([GITHUB_MAIN_REF, "refs/heads/agent/smd-9-y"]) && JSON.stringify(strayRefs("refs/heads/main refs/heads/agent/smd-9-x\n")) === JSON.stringify(["refs/heads/main"]), "a symbolic ref at a kept name, as for-each-ref lists it with %(symref), is a stray: GitHub's main, an agent/ branch or main itself (SMD-5327 PR 2b review pass 7)");
  await ok(() => JSON.stringify(strayRefs("refs/heads/main\nrefs/heads/private-wip\nrefs/tags/v1\nrefs/replace/abc\nrefs/notes/commits\nrefs/remotes/origin/HEAD\nrefs/heads/mainx\nrefs/heads/agent\nrefs/heads/x/agent/y\nrefs/heads/main/x\n")) === JSON.stringify(["refs/heads/private-wip", "refs/tags/v1", "refs/replace/abc", "refs/notes/commits", "refs/remotes/origin/HEAD", "refs/heads/mainx", "refs/heads/agent", "refs/heads/x/agent/y", "refs/heads/main/x"]), "every other ref is a stray: a branch, a tag, a replace ref, a note, a remote, and a name that only starts or ends like a kept one");

  // A real main checkout: a remote with main, the checkout cloned from it, then a branch of unpushed work in the
  // checkout, packed, and a tag. The secret is that work's blob: no clone the runner makes may hold it, by ref or by
  // object.
  console.log("the bare repo and the per-run clones, on real git");
  const GIT = fixtureGit();
  const fx = mkdtempSync(join(tmpdir(), "obr-bare-"));
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: fx, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "seed@x", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "seed@x" };
    const git: GitRun = (args) => {
      const r = Bun.spawnSync([GIT, ...args], { env, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const must = (args: string[]): string => {
      const r = git(args);
      if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
      return r.stdout.trim();
    };
    const upstream = join(fx, "upstream.git");
    const checkout = join(fx, "checkout");
    must(["init", "-q", "--bare", "--initial-branch=main", upstream]);
    must(["clone", "-q", upstream, checkout]);
    writeFileSync(join(checkout, "base.txt"), "base\n");
    must(["-C", checkout, "add", "base.txt"]);
    must(["-C", checkout, "commit", "-q", "-m", "base"]);
    must(["-C", checkout, "push", "-q", "origin", "HEAD:refs/heads/main"]);
    const originMain = must(["-C", checkout, "rev-parse", "refs/remotes/origin/main"]);
    must(["-C", checkout, "switch", "-q", "-c", "private-wip"]);
    writeFileSync(join(checkout, "wip.md"), "an unpushed draft\n");
    must(["-C", checkout, "add", "wip.md"]);
    must(["-C", checkout, "commit", "-q", "-m", "wip"]);
    const secret = must(["-C", checkout, "rev-parse", "HEAD:wip.md"]);
    must(["-C", checkout, "tag", "v0-wip"]);
    // Left on the unpushed branch, so the old bare repo's HEAD names it, as a clone --bare of a checkout at work would.
    must(["-C", checkout, "gc", "-q"]);
    const refsOf = (repo: string): string[] => must(["-C", repo, "for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean).sort();
    const holds = (repo: string, sha: string): boolean => git(["-C", repo, "cat-file", "-e", sha]).code === 0;
    const objectFile = (repo: string, sha: string): string => join(repo, "objects", sha.slice(0, 2), sha.slice(2));
    const days = new Date("2020-01-01T00:00:00Z");

    // A bare repository as the runner made it before SMD-4574, days old (its object files backdated), with an `agent/`
    // branch that may be the checkout's own; a tag on main's history, which a clone would follow without --no-tags; and
    // a .keep on the pack holding the unpushed work, which gc never repacks.
    const old = join(fx, "old.git");
    must(["clone", "-q", "--bare", "--no-hardlinks", checkout, old]);
    must(["-C", old, "update-ref", "refs/heads/agent/smd-9-x", originMain]);
    must(["-C", old, "tag", "v0-main", originMain]);
    const packDir = join(old, "objects", "pack");
    // A multi-pack-index with its bitmap and reverse index, as git maintenance writes one: caches naming the packs the
    // prune drops.
    must(["-C", old, "multi-pack-index", "write", "--bitmap"]);
    for (const f of readdirSync(packDir)) if (f.endsWith(".pack")) writeFileSync(join(packDir, f.replace(/\.pack$/, ".keep")), "");
    const backdate = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) backdate(p);
        else utimesSync(p, days, days);
      }
    };
    backdate(join(old, "objects"));
    await ok(() => refsOf(old).includes("refs/heads/private-wip") && holds(old, secret) && readdirSync(packDir).some((f) => f.endsWith(".keep")), "(the fixture) an old bare repo holds the checkout's unpushed branch and its objects, in a kept pack");

    // The clones first, from the old bare repo as it stands: the branch is there by ref and the blob by object.
    await ok(() => {
      const dest = join(fx, "worker");
      const r = prepareClone({ bareRepo: old, base: originMain, branch: "agent/smd-9-y", dest, bot: { name: "Bot", email: "bot@x" }, git });
      const refs = refsOf(dest);
      return r.ok && JSON.stringify(refs) === JSON.stringify(["refs/heads/agent/smd-9-y", "refs/heads/main", "refs/remotes/origin/main"]) && !holds(dest, secret);
    }, "the worker's clone of a bare repo that holds another branch takes main alone: no ref but main, origin/main and the run's branch, and not the other branch's objects");
    await ok(() => {
      const dest = join(fx, "review");
      const r = prepareReviewCheckout(git, old, originMain, dest);
      return r.ok && JSON.stringify(refsOf(dest)) === JSON.stringify(["refs/heads/main", "refs/remotes/origin/main"]) && !holds(dest, secret);
    }, "so does the review's checkout");

    // Its main as the checkout's local main may have been: ahead of origin/main by an unpushed commit, the secret's.
    must(["-C", old, "update-ref", "refs/heads/main", must(["-C", checkout, "rev-parse", "private-wip"])]);
    await ok(() => {
      const r = ensureBareRepo(git, old, checkout, false);
      return !r.ok && r.problem.includes("needs a sweep") && r.problem.includes("clone --bare") && refsOf(old).includes("refs/heads/private-wip") && holds(old, secret) && !existsSync(join(old, SWEEP_PENDING));
    }, "--plan on an old bare repo refuses, saying it needs a sweep as one made by clone --bare, and changes nothing: the unpushed branch and its objects stay, and no marker is written");
    await ok(() => {
      const r = ensureBareRepo(git, old, checkout);
      return r.ok && r.base === originMain && r.swept === 5 && JSON.stringify(refsOf(old)) === JSON.stringify(["refs/heads/main"]) && must(["-C", old, "rev-parse", "main"]) === originMain && !holds(old, secret)
        && must(["-C", old, "symbolic-ref", "HEAD"]) === "refs/heads/main" && git(["-C", old, "config", "--get", "remote.origin.url"]).code === 1
        && !readdirSync(packDir).some((f) => f.endsWith(".keep") || f.startsWith("multi-pack-index-")) && !existsSync(join(old, SWEEP_PENDING)) && existsSync(join(old, RUNNER_MADE));
    }, "an old bare repo keeps no ref: main (an unpushed commit ahead), the other branch, its agent/ branch and the tags deleted, main made again from origin/main, the unpushed work's objects pruned (the .keep and the multi-pack-index's bitmap removed), the remote gone, HEAD at main, marked as the runner's, no marker left");
    await ok(() => {
      const r = ensureBareRepo(git, old, checkout);
      return r.ok && r.swept === 0 && r.base === originMain;
    }, "the next run finds nothing to sweep");

    const fresh = join(fx, "state", "repo.git");
    await ok(() => {
      const r = ensureBareRepo(git, fresh, checkout);
      return r.ok && r.base === originMain && r.swept === 0 && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/main"]) && !holds(fresh, secret) && must(["-C", fresh, "symbolic-ref", "HEAD"]) === "refs/heads/main";
    }, "a new bare repo holds the checkout's origin/main alone, HEAD at main, and none of its other branches' objects");

    // In a repository the runner made: a run's branch, a symbolic ref naming it (a delete through it would take the
    // branch), a stray branch, a days-old draft only a reflog on main names (as one written with core.logAllRefUpdates
    // on would), and a commit written "after the sweep began" (its mtime ahead) with no ref yet, as an import another
    // git process is making would be: the prune takes the draft and keeps the import, so the check refuses the run and
    // leaves the marker.
    must(["-C", fresh, "update-ref", "refs/heads/agent/smd-9-x", originMain]);
    must(["-C", fresh, "symbolic-ref", "refs/remotes/x/HEAD", "refs/heads/agent/smd-9-x"]);
    must(["-C", fresh, "update-ref", "refs/heads/wip", originMain]);
    const draft = must(["-C", fresh, "commit-tree", "-p", originMain, "-m", "a draft only a reflog names", `${originMain}^{tree}`]);
    must(["-C", fresh, "update-ref", "--create-reflog", "refs/heads/main", draft]);
    must(["-C", fresh, "update-ref", "refs/heads/main", originMain]);
    utimesSync(objectFile(fresh, draft), days, days);
    const inFlight = must(["-C", fresh, "commit-tree", "-p", originMain, "-m", "an import in flight", `${originMain}^{tree}`]);
    const ahead = new Date(Date.now() + 3_600_000);
    utimesSync(objectFile(fresh, inFlight), ahead, ahead);
    await ok(() => {
      const r = ensureBareRepo(git, fresh, checkout);
      return !r.ok && r.problem.includes("no ref reaches") && holds(fresh, inFlight) && !holds(fresh, draft) && existsSync(join(fresh, SWEEP_PENDING))
        && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/agent/smd-9-x", "refs/heads/main"]);
    }, "in a repository the runner made, a sweep keeps the run's branch (a symbolic ref naming it deleted itself, not through it), deletes the stray, prunes the draft only a reflog named, keeps an object newer than its start, and refuses the run with the marker left");
    await ok(() => {
      must(["-C", fresh, "update-ref", "refs/heads/agent/smd-9-z", inFlight]); // the other process's import lands
      const r = ensureBareRepo(git, fresh, checkout);
      return r.ok && r.swept === 0 && !existsSync(join(fresh, SWEEP_PENDING)) && holds(fresh, inFlight) && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/agent/smd-9-x", "refs/heads/agent/smd-9-z", "refs/heads/main"]);
    }, "once that import's ref lands, the next run, with no stray left, finishes the pending sweep, keeps the import, and removes the marker");
    // SMD-5327 PR 2b review pass 6: GitHub's main as the runner last fetched it (github.ts fetchMain), past the
    // checkout's origin/main, is kept by the sweep with the days-old commit only it reaches; a stray beside it goes.
    const githubMain = must(["-C", fresh, "commit-tree", "-p", originMain, "-m", "GitHub's main, past the checkout's", `${originMain}^{tree}`]);
    utimesSync(objectFile(fresh, githubMain), days, days);
    must(["-C", fresh, "update-ref", GITHUB_MAIN_REF, githubMain]);
    must(["-C", fresh, "update-ref", "refs/runner/other", githubMain]);
    await ok(() => {
      const r = ensureBareRepo(git, fresh, checkout);
      return r.ok && r.swept === 1 && r.base === originMain && holds(fresh, githubMain) && must(["-C", fresh, "rev-parse", GITHUB_MAIN_REF]) === githubMain
        && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/agent/smd-9-x", "refs/heads/agent/smd-9-z", "refs/heads/main", GITHUB_MAIN_REF]);
    }, "the sweep keeps GitHub's main as the runner fetched it, and the commit only it reaches, deleting the stray beside it; main is still the checkout's origin/main");
    // Review pass 7: a symbolic ref planted at a kept name is a stray: --plan refuses, naming it, and the sweep deletes
    // the symbolic ref itself, never the ref it names.
    const agentAt = must(["-C", fresh, "rev-parse", "refs/heads/agent/smd-9-x"]);
    // The commit the ref held stays reachable (a branch of its own), so the sweep's check after its prune reads clean.
    must(["-C", fresh, "update-ref", "refs/heads/agent/smd-9-gh", githubMain]);
    must(["-C", fresh, "symbolic-ref", GITHUB_MAIN_REF, "refs/heads/agent/smd-9-x"]);
    await ok(() => {
      const plan = sweepBareRepo(git, fresh, false);
      const r = ensureBareRepo(git, fresh, checkout);
      return !plan.ok && plan.problem.includes(`1 stray ref(s), ${GITHUB_MAIN_REF}`) && r.ok && r.swept === 1 && git(["-C", fresh, "rev-parse", "-q", "--verify", GITHUB_MAIN_REF]).code !== 0 && must(["-C", fresh, "rev-parse", "refs/heads/agent/smd-9-x"]) === agentAt
        && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/agent/smd-9-gh", "refs/heads/agent/smd-9-x", "refs/heads/agent/smd-9-z", "refs/heads/main"]);
    }, "a symbolic ref at GitHub's main's name is a stray: --plan refuses naming it, and the sweep deletes it, leaving the branch it named (review pass 7)");
    // Review pass 8: a symbolic ref whose target is missing, which for-each-ref never lists, at each fixed kept name.
    for (const name of [GITHUB_MAIN_REF, "refs/heads/main"]) {
      must(["-C", fresh, "symbolic-ref", name, "refs/heads/ghost"]);
      await ok(() => {
        const listed = must(["-C", fresh, "for-each-ref", "--format=%(refname)"]).split("\n").includes(name);
        const plan = sweepBareRepo(git, fresh, false);
        const r = ensureBareRepo(git, fresh, checkout);
        return !listed && !plan.ok && plan.problem.includes(`1 stray ref(s), ${name}`) && r.ok && r.swept === 1 && git(["-C", fresh, "symbolic-ref", "-q", name]).code === 1
          && must(["-C", fresh, "rev-parse", "refs/heads/main"]) === originMain && git(["-C", fresh, "rev-parse", "-q", "--verify", GITHUB_MAIN_REF]).code !== 0;
      }, `a symbolic ref at ${name} to a ref that doesn't exist, which for-each-ref doesn't list, is a stray all the same: --plan names it, and the sweep deletes it (review pass 8)`);
    }

    // An object written in the sweep's own start second: git prunes what is not past the date it is given, so the date
    // must be a second before the start's, or this object goes. A stray branch makes the sweep due.
    const edge = join(fx, "edge", "repo.git");
    await ok(() => {
      if (!ensureBareRepo(git, edge, checkout).ok) return false;
      must(["-C", edge, "update-ref", "refs/heads/wip", originMain]);
      const start = Math.floor(Date.now() / 1000) * 1000 + 500;
      const sameSecond = must(["-C", edge, "commit-tree", "-p", originMain, "-m", "written in the start's second", `${originMain}^{tree}`]);
      const at = new Date(Math.floor(start / 1000) * 1000);
      utimesSync(objectFile(edge, sameSecond), at, at);
      const r = sweepBareRepo(git, edge, true, start);
      return !r.ok && r.problem.includes("no ref reaches") && holds(edge, sameSecond);
    }, "an object written in the sweep's start second is kept by the prune (the check then refuses the run)");
  } finally {
    rmSync(fx, { recursive: true, force: true });
  }

  console.log("the runner's fixed paths");
  await ok(() => STATE_DIR.endsWith("/open-brain/agent-runner") && BARE_REPO.endsWith("/open-brain/agent-runner/repo.git"), "the state dir and bare repo are under ~/.local/share/open-brain/agent-runner");

  console.log("the commitlint parser");
  await ok(() => { const r = parseCommitlint(0, ""); return r.ok && r.problems.length === 0; }, "exit 0 is a pass with no problems");
  await ok(() => { const r = parseCommitlint(1, "⧗   input: bad\n✖   type may not be empty [type-empty]\n\n✖   found 1 problems, 0 warnings\n"); return !r.ok && r.problems.length === 1 && r.problems[0] === "type may not be empty [type-empty]"; }, "exit 1 returns the ✖ problem lines, not the 'found N problems' summary");
  await ok(() => { const r = parseCommitlint(2, "no markers here"); return !r.ok && r.problems.length === 1 && r.problems[0].includes("exited 2"); }, "a non-zero exit with no ✖ lines still fails, naming the exit code");

  console.log("the session paths (the layout that passes pathsProblem)");
  const ctx: ExecCtx = {
    install: "/Users/x/install", bun: "/Users/x/bun", devGit: "/usr/bin/git", runnerGit: (() => ({ code: 0, stdout: "", stderr: "" })) as GitRun,
    pinned: { path: "/Users/x/claude", sha256: "a".repeat(64), version: "2.1.319" }, gitConfig: "/Users/x/bot.gitconfig", keyFile: "/Users/x/anthropic.key", home: "/Users/x",
    user: "x", uid: 501, bareRepo: "/Users/x/repo.git", base: "a".repeat(40), workerTmp: "/private/tmp/obr-aabbccdd", reviewTmp: "/private/tmp/obr-eeff0011",
    installCache: "/Users/x/state/bun-cache", installHome: "/Users/x/state/bun-home", suitesCache: "/Users/x/state/bun-cache-linux", hostPaths: [], hostNames: [],
  };
  await ok(() => { const hp: HostPath[] = [["/Users/x", "~"]]; const hn = ["x-mbp.local", "x-mbp"]; const d = runDepsFor({ ...ctx, user: "x-user", hostPaths: hp, hostNames: hn }, () => []); return d.hostUser === "x-user" && d.hostPaths === hp && d.hostNames === hn; }, "the run's deps carry the host's paths, its names and the user name from the context, for the gate and the PR body (SMD-5199, SMD-5247, SMD-5270)");
  // SMD-5270: the names read once a run, from os.hostname() and scutil's computer and local host names.
  await ok(() => { const asked: string[] = []; const names = hostNamesOf({ hostname: () => "Example-MacBook-Pro.local", scutil: (k) => { asked.push(k); return k === "ComputerName" ? "Example\u2019s MacBook Pro\n" : "Example-MacBook-Pro\n"; } }); return asked.join() === "ComputerName,LocalHostName" && JSON.stringify(names) === JSON.stringify(["Example-MacBook-Pro.local", "Example\u2019s MacBook Pro", "Example-MacBook-Pro"]); }, "hostNamesOf: the host name, scutil's computer name and local host name, as hostNameSpellings gives them");
  await ok(() => JSON.stringify(hostNamesOf({ hostname: () => "Example-Mini.lan", scutil: () => null })) === JSON.stringify(["Example-Mini.lan", "Example-Mini"]), "hostNamesOf: where scutil doesn't answer (not macOS), the host name and its first label");
  await ok(() => { const names = hostNamesOf(); return Array.isArray(names) && names.every((n) => typeof n === "string" && n.length >= 3); }, "hostNamesOf on this machine answers a list of names, each of three characters or more (none printed)");
  await ok(async () => {
    const d = runDepsFor(ctx, () => []);
    const asked: string[] = [];
    const github = { pushBranch: async () => ({ ok: true as const }), openDraftPr: async () => ({ ok: true as const, number: 1, url: "u" }), fetchMain: async () => { asked.push("fetch"); return { ok: true as const, sha: "b".repeat(40) }; } };
    const pub = { github, precheck: async () => ({ ok: true as const }), scanSecrets: () => [], botLogin: "x[bot]", baseBranch: PUBLISH_BASE };
    const withIt = withMainNow(d, pub);
    const read = await withIt.mainNow?.();
    const { fetchMain: _, ...noFetch } = github;
    return d.mainNow === undefined && withMainNow(d, undefined).mainNow === undefined && withMainNow(d, { ...pub, github: noFetch }).mainNow === undefined && read?.ok === true && read.sha === "b".repeat(40) && asked.length === 1;
  }, "a run asked to publish reads main through the App's fetch; one not asked to publish, or a client with no fetch, reads none (SMD-5306)");
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), 501) === null, "the worker's paths (record and config in subdirs, siblings of the clone) pass pathsProblem");
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/review", "review"), 501) === null, "the review's paths pass pathsProblem");
  await ok(() => { const p = sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"); return p.record === "/Users/x/runs/R/record" && p.configDir === "/Users/x/runs/R/config" && p.tmp === "/private/tmp/obr-aabbccdd"; }, "record and config are subdirs of the run dir; the worker's tmp is the workerTmp");
  await ok(() => pathsProblem({ ...sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), record: "/Users/x/runs/R" }, 501) !== null, "the naive layout (record = the run dir, which holds the clone) is REJECTED by pathsProblem — why the subdirs are needed");

  console.log("this host's own paths, for the gate and the PR body (SMD-5199)");
  {
    const real = (p: string): string | null => ({ "/var/folders/ab/T": "/private/var/folders/ab/T", "/tmp": "/private/tmp" } as Record<string, string>)[p] ?? null;
    const a = { home: "/Users/x", state: "/Users/x/.local/share/open-brain/agent-runner", runnerDir: "/Users/x/.config/open-brain/agent-runner", install: "/Users/x/.local/share/open-brain/agent-runner/install", mainCheckout: "/Users/x/Projects/OB1", bareRepo: "/Users/x/.local/share/open-brain/agent-runner/repo.git", tmps: ["/private/tmp/obr-aabbccdd"], tmpdir: "/var/folders/ab/T/" };
    const paths = hostPathsFor(a, real);
    const has = (p: string, w: string): boolean => paths.some(([q, v]) => q === p && v === w);
    await ok(() => has("/Users/x", "~") && has(a.state, "<state>") && has(a.runnerDir, "<config>") && has(a.install, "<install>") && has(a.mainCheckout, "<main-checkout>") && has(a.bareRepo, "<repository>"), "the home, the state and config directories, the install, the main checkout and the bare repository, each with its placeholder");
    await ok(() => has("/private/tmp/obr-aabbccdd", "<tmp>") && has("/tmp/obr-aabbccdd", "<tmp>") && has("/var/folders/ab/T", "<tmpdir>") && has("/private/var/folders/ab/T", "<tmpdir>"), "the run's temp directories, through /tmp's link too, and the user's temp directory as given and as its real path");
    await ok(() => !hostPathsFor({ ...a, tmpdir: "/tmp" }, real).some(([, w]) => w === "<tmpdir>") && !hostPathsFor({ ...a, tmpdir: "/private/tmp/" }, real).some(([, w]) => w === "<tmpdir>"), "a shared temp directory (/tmp, its real path) is no path of this host's alone: left out, so a line naming /tmp passes the gate");
  }

  console.log("the commit identity");
  const noApp = { githubAppId: null, githubAppInstallationId: null, githubAppSlug: null, githubAppBotUserId: null } as unknown as Config;
  const withApp = { githubAppId: "5981420", githubAppInstallationId: "187225336", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "362792923" } as unknown as Config;
  await ok(() => { const b = runBot(withApp); return b.app && b.name === "ob1-agent-runner[bot]" && b.email === "362792923+ob1-agent-runner[bot]@users.noreply.github.com"; }, "with the App configured, the sessions commit as its bot user, at the noreply address GitHub attributes to it");
  await ok(() => { const b = runBot(noApp); const old = runBot({ ...withApp, githubAppBotUserId: null }); return !b.app && b.name === PLACEHOLDER_BOT.name && b.email === PLACEHOLDER_BOT.email && !old.app && old.email === PLACEHOLDER_BOT.email; }, "with none, or with the App but not its bot user's id, as the placeholder");
  // The claim a run makes carries its branch as the claim's place (SMD-5193 PR 2 mutation pass: nothing held it).
  await ok(() => { const f = claimFactsFor("me", "agent/smd-9-words"); return f.claimBranch === "agent/smd-9-words" && f.claimLabel === "agent-runner@me agent/smd-9-words" && f.leaseSeconds === 86400; }, "a run claims on a day's lease, labelled with the runner, its user and the branch, and the branch as the claim's place");

  console.log("the run's own files, never written through a link (SMD-4773)");
  const filesRoot = mkdtempSync(join(tmpdir(), "live-run-files-"));
  try {
    await ok(() => {
      const state = join(filesRoot, "state");
      mkdirSync(state, { recursive: true });
      const r = writeBotConfig(state, PLACEHOLDER_BOT);
      // open(2) applies the umask to a new file's mode, as writeFileSync did: the case holds under any umask.
      return "path" in r && (statSync(r.path).mode & 0o777) === (0o644 & ~process.umask()) && readFileSync(r.path, "utf8").includes(`email = ${PLACEHOLDER_BOT.email}`);
    }, "the bot's gitconfig is written readable by the sessions' git (0644, under the umask), with the bot's identity");
    await ok(() => {
      const configDir = join(filesRoot, "config");
      const git: GitRun = () => ({ code: 0, stdout: "# base CLAUDE.md\n", stderr: "" });
      ensureConfigDir({ runnerGit: git, bareRepo: "/x.git", base: "b".repeat(40) }, configDir);
      const claude = join(configDir, "CLAUDE.md");
      return readFileSync(claude, "utf8") === "# base CLAUDE.md\n" && (statSync(claude).mode & 0o777) === (0o666 & ~process.umask());
    }, "the config directory's CLAUDE.md holds the base commit's, with the mode writeFileSync gave it (0666, under the umask)");
    await ok(() => {
      const state = join(filesRoot, "state-link");
      mkdirSync(state, { recursive: true });
      const target = join(filesRoot, "gitconfig-target");
      symlinkSync(target, join(state, "bot.gitconfig"));
      const r = writeBotConfig(state, PLACEHOLDER_BOT);
      return "problem" in r && r.problem.includes("ELOOP") && !existsSync(target);
    }, "a symbolic link at bot.gitconfig is a problem, not a throw, and the link's target stays unwritten");
    await ok(() => {
      const configDir = join(filesRoot, "config-link");
      mkdirSync(configDir, { recursive: true });
      const target = join(filesRoot, "claude-target");
      symlinkSync(target, join(configDir, "CLAUDE.md")); // dangling: existsSync reads it as absent
      const git: GitRun = () => ({ code: 0, stdout: "# base CLAUDE.md\n", stderr: "" });
      let threw = "";
      try { ensureConfigDir({ runnerGit: git, bareRepo: "/x.git", base: "b".repeat(40) }, configDir); } catch (e) { threw = (e as Error).message; }
      return threw.includes("ELOOP") && !existsSync(target);
    }, "a dangling link at the config directory's CLAUDE.md is refused at the write, and the link's target stays unwritten");
    // SMD-5562: the base's CLAUDE.md read before the claim, so one that imports a file refuses the run, not each ticket.
    const base = "c".repeat(40);
    const claudeGit = (text: string | null, how: "ok" | "show-fails" | "bad-base" = "ok"): { git: GitRun; asked: string[][] } => {
      const asked: string[][] = [];
      const git: GitRun = (args) => {
        asked.push(args);
        if (args.includes("ls-tree")) return how === "bad-base" ? { code: 128, stdout: "", stderr: "fatal: not a tree object\n" } : { code: 0, stdout: text === null ? "" : "CLAUDE.md\n", stderr: "" };
        return how === "show-fails" || text === null ? { code: 128, stdout: "", stderr: "fatal: bad object\n" } : { code: 0, stdout: text, stderr: "" };
      };
      return { git, asked };
    };
    await ok(() => { const g = claudeGit("# House rules\nMail bot@agent-runner.invalid.\n"); return baseClaudeProblem(g.git, "/x.git", base) === null && JSON.stringify(g.asked) === JSON.stringify([["-C", "/x.git", "ls-tree", "--name-only", base, "--", "CLAUDE.md"], ["-C", "/x.git", "show", `${base}:CLAUDE.md`]]); }, "a base CLAUDE.md that imports nothing is no problem, read from the bare repository at the base");
    await ok(() => baseClaudeProblem(claudeGit(null).git, "/x.git", base) === null, "a base with no CLAUDE.md is none: the sessions get an empty one");
    await ok(() => baseClaudeProblem(claudeGit("# House rules\nAsk *@maintainer* first.\n").git, "/x.git", base)?.startsWith(`main's CLAUDE.md at ${base.slice(0, 9)} imports @maintainer*`) === true, "a base CLAUDE.md with an import-like @ is refused before the claim, naming it");
    await ok(() => baseClaudeProblem(claudeGit("x", "show-fails").git, "/x.git", base)?.includes("git can't show the base's CLAUDE.md (fatal: bad object)") === true, "a CLAUDE.md git lists but can't show is refused, not taken as none");
    await ok(() => { const g = claudeGit("# Keys at @~/.ssh/id_ed25519\n", "bad-base"); return baseClaudeProblem(g.git, "/x.git", base)?.includes("git can't list the base") === true && g.asked.length === 1; }, "a base git can't list is refused, not taken as one without a CLAUDE.md (review pass 2)");
    // The same on real git, which CI's runners have: a commit with an importing CLAUDE.md, one without, and a base that isn't one.
    await ok(() => {
      const repo = join(filesRoot, "claude-repo");
      const realGit: GitRun = (args) => {
        const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: filesRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
        return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
      };
      const commit = (files: Record<string, string>): string => {
        for (const [f, t] of Object.entries(files)) writeFileSync(join(repo, f), t);
        realGit(["-C", repo, "add", "-A"]);
        realGit(["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "t"]);
        return realGit(["-C", repo, "rev-parse", "HEAD"]).stdout.trim();
      };
      mkdirSync(repo);
      realGit(["init", "-q", repo]);
      const without = commit({ "notes.txt": "r\n" });
      const imports = commit({ "CLAUDE.md": "# Rules\nSee **@~/.ssh/id_ed25519**.\n" });
      return baseClaudeProblem(realGit, repo, without) === null && baseClaudeProblem(realGit, repo, imports)?.includes("imports @~/.ssh/id_ed25519**") === true && baseClaudeProblem(realGit, repo, "0".repeat(40))?.includes("git can't list the base") === true;
    }, "on real git: a base without CLAUDE.md is none, one whose CLAUDE.md imports a file is refused, and a commit that isn't there can't be listed (review pass 2)");
  } finally {
    rmSync(filesRoot, { recursive: true, force: true });
  }

  console.log("what --publish needs from the config and the runner's directory (cut 3b-2b-2)");
  const pubRoot = mkdtempSync(join(tmpdir(), "live-run-publish-"));
  try {
    const runnerDir = join(pubRoot, "runner");
    mkdirSync(runnerDir, { mode: 0o700 });
    const full = { ...withApp, repo: "owner/name", team: "SMD" } as Config;
    const said = (r: ReturnType<typeof publishSetup>): string => (r.ok ? "" : r.problem);
    await ok(() => said(publishSetup({ ...noApp, repo: "MHarris-SgyMd/OB1" } as Config, runnerDir)).includes("names none"), "a config that names no App is refused");
    await ok(() => { const p = said(publishSetup({ ...full, githubAppBotUserId: null }, runnerDir)); return p.includes("githubAppBotUserId") && p.includes("placeholder"); }, "a config with the App but not its bot user's id is refused: its sessions commit as the placeholder");
    await ok(() => said(publishSetup(full, runnerDir)).includes(APP_KEY_FILE), "no App key: refused, naming the file");
    const keyPath = join(runnerDir, APP_KEY_FILE);
    writeFileSync(keyPath, "not-a-key-but-secret-text\n", { mode: 0o600 });
    await ok(() => { const p = said(publishSetup(full, runnerDir)); return p.includes("isn't a PEM") && !p.includes("secret-text"); }, "a key that isn't a PEM is refused, without its text");
    // PEM-shaped, but no key: publishSetup signs once, so it can't pass.
    writeFileSync(keyPath, "-----BEGIN RSA PRIVATE KEY-----\nQUJD\n-----END RSA PRIVATE KEY-----\n", { mode: 0o600 });
    await ok(() => { const p = said(publishSetup(full, runnerDir)); return p.includes("can't sign") && !p.includes("QUJD"); }, "a key of the right shape that can't sign is refused here, not at the push after the whole run");
    const keyOf = (type: "ec" | "rsa", bits = 2048): string => (type === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }) : generateKeyPairSync("rsa", { modulusLength: bits, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })).privateKey.trim();
    for (const [what, k] of [["an EC key", keyOf("ec")], ["a 1024-bit RSA key", keyOf("rsa", 1024)]] as const) {
      writeFileSync(keyPath, `${k}\n`, { mode: 0o600 });
      await ok(() => said(publishSetup(full, runnerDir)).includes("2048 bits"), `${what}, which signs but GitHub refuses, is refused as install refuses it`);
    }
    const pem = keyOf("rsa");
    writeFileSync(keyPath, `${pem}\n`, { mode: 0o600 });
    await ok(() => { const r = publishSetup(full, runnerDir); return r.ok && r.setup.pem === pem && r.setup.app.appId === "5981420" && r.setup.app.installationId === "187225336" && r.setup.app.repo === "owner/name" && r.setup.app.botLogin === "ob1-agent-runner[bot]"; }, "the App named whole, its bot user's id and its key: the App as the publish uses it, the key trimmed");
    chmodSync(keyPath, 0o644);
    await ok(() => !publishSetup(full, runnerDir).ok, "a key others can read is refused (readOwnedFile)");
    chmodSync(keyPath, 0o600);

    console.log("the run's branch on GitHub, read before the claim");
    // The run's branch: the name main gives SMD-9, titled "Fix it", in the cases that drive it below.
    const BRANCH = "agent/smd-9-fix-it";
    const SHA = "c".repeat(40);
    const runner = (reply: { code: number; stdout: string; stderr?: string }): { run: Runner; calls: { cmd: string[]; cwd?: string }[] } => {
      const calls: { cmd: string[]; cwd?: string }[] = [];
      return { calls, run: async (cmd, opts) => { calls.push({ cmd, ...(opts?.cwd ? { cwd: opts.cwd } : {}) }); return { stderr: "", ...reply }; } };
    };
    const hit = runner({ code: 0, stdout: `${SHA}\trefs/heads/${BRANCH}\n` });
    const inWayOf = async (stdout: string): Promise<string> => JSON.stringify(await remoteBranch(runner({ code: 0, stdout }).run, "o/r", BRANCH));
    await ok(async () => JSON.stringify(await remoteBranch(hit.run, "MHarris-SgyMd/OB1", BRANCH)) === JSON.stringify({ name: BRANCH, sha: SHA }), "a branch GitHub has: it and its commit");
    await ok(() => JSON.stringify(hit.calls[0].cmd) === JSON.stringify(["git", ...GIT_SAFE, "ls-remote", "--heads", "https://github.com/MHarris-SgyMd/OB1.git"]) && hit.calls[0].cwd === "/", "read with GIT_SAFE's git, ls-remote of this repo's branches, from outside any repository");
    await ok(async () => (await inWayOf(`${SHA}\trefs/heads/agent\n`)) === JSON.stringify({ name: "agent", sha: SHA }) && (await inWayOf(`${SHA}\trefs/heads/${BRANCH}/x\n`)) === JSON.stringify({ name: `${BRANCH}/x`, sha: SHA }), "a branch git can't hold beside it (one its name is under, or one under its name) is in its way");
    await ok(async () => (await inWayOf(`${SHA}\trefs/heads/x/refs/heads/${BRANCH}\n${SHA}\trefs/heads/${BRANCH}-2\n${SHA}\trefs/heads/agent/smd-9-fix\n${SHA}\trefs/heads/main\n`)) === "null" && (await inWayOf("")) === "null", "a name that only ends or starts like it, a sibling, or none: nothing in the way");
    await ok(async () => (await inWayOf(`${SHA}\trefs/heads/docs/a\u2028b\nnot a line\n${SHA}\trefs/tags/${BRANCH}\n${SHA}\trefs/notes/${BRANCH}\n${SHA}\trefs/heads/${BRANCH}\u00a0\n${SHA}\trefs/heads/agent\u3000\n`)) === "null", "a line it can't read, a tag or a note, or a name that differs from it only by trailing white space: skipped, not the run's, and no throw (one odd branch elsewhere doesn't stop every publish)");
    await ok(async () => (await inWayOf(`${SHA}\trefs/heads/docs/a\u2028b\r\n${SHA}\trefs/heads/${BRANCH}\r\n`)) === JSON.stringify({ name: BRANCH, sha: SHA }), "the run's branch after an odd line, in a listing with CRLF line ends, is found");
    await ok(async () => { try { await remoteBranch(runner({ code: 128, stdout: "", stderr: "could not resolve host" }).run, "o/r", BRANCH); return false; } catch (e) { return (e as Error).message.includes("exited 128") && (e as Error).message.includes("resolve host"); } }, "a read that fails throws, with git's words");

    console.log("the team's Linear git automation");
    const rule = (event: string, state: string | null, target: { branchPattern: string; isRegex: boolean } | null = null, type = "started"): AutomationRule => ({ event, state: state === null ? null : { name: state, type }, targetBranch: target });
    const moves = (rules: AutomationRule[]): string => { const m = automationMoves(rules, PUBLISH_BASE); return m.problem ?? m.moves.join(","); };
    await ok(() => moves([]) === "", "no rules: no move");
    await ok(() => moves([rule("draft", "In Review")]) === "draft → In Review" && moves([rule("start", "In Review")]) === "start → In Review", "a default rule for a draft PR, or for a PR opened, that moves the ticket elsewhere is a move");
    await ok(() => moves([rule("draft", "In Progress"), rule("start", null)]) === "", "a move to In Progress, where the runner left the ticket, or to no state, is none");
    await ok(() => moves([rule("draft", "In Progress", null, "unstarted")]) === "draft → In Progress", "a state named In Progress of another type is a move");
    await ok(() => moves([rule("review", "In Review"), rule("mergeable", "Ready"), rule("merge", "Done", null, "completed")]) === "", "the rules for a review, a mergeable PR and a merge wait on a person, so none counts");
    await ok(() => moves([rule("draft", "In Review"), rule("draft", null, { branchPattern: "main", isRegex: false })]) === "", "a rule for main overrides the team's default: no state there, no move");
    await ok(() => moves([rule("draft", null), rule("draft", "In Review", { branchPattern: "main", isRegex: false })]) === "draft → In Review", "and a rule for main that moves the ticket is a move, whatever the default");
    await ok(() => moves([rule("draft", null), rule("draft", "In Review", { branchPattern: "release", isRegex: false })]) === "", "a rule for another branch doesn't apply");
    await ok(() => moves([rule("draft", "In Review"), rule("draft", null, { branchPattern: "^ma", isRegex: true })]) === "" && moves([rule("draft", null), rule("draft", "QA", { branchPattern: "^rel", isRegex: true })]) === "", "a regular expression that matches main overrides the default; one that doesn't, doesn't");
    await ok(() => { const m = automationMoves([rule("start", "Done", null, "completed"), rule("draft", null, { branchPattern: "(?i)main", isRegex: true }), rule("draft", null, { branchPattern: "\\Amain", isRegex: true })], PUBLISH_BASE); return m.moves.join() === "start → Done" && (m.problem ?? "").includes("(?i)main") && (m.problem ?? "").includes("\\Amain"); }, "every rule is read: a move and each pattern it can't read are all said, not the first alone");
    await ok(() => ["[\\[]", "^[^\\[]+$", "ma[[]?in", "[a-]", "[\\]]", "\\[\\]", "\\[]"].every((p) => !classReadApart(p)) && ["[]a[b]", "[^]a[b]", "x[]", "a\\\\[]"].every((p) => classReadApart(p)), "a class is read as RE2 writes it: an escaped `[`, or one inside a class, opens nothing, so only a class opened by `[]` or `[^]` is read apart");
    await ok(() => moves([rule("draft", "In Review", { branchPattern: "^[^\\[]+$", isRegex: true })]) === "draft → In Review", "and such a pattern is read: a rule for it that applies to main moves the ticket");
    await ok(() => moves([rule("draft", null, { branchPattern: "(?i)MAIN", isRegex: true })]).includes("can't read"), "a regular expression JavaScript can't read is a problem: whether it applies can't be told");
    await ok(() => ["[]a[b]", "[^]a[b]"].every((p) => moves([rule("draft", "In Progress"), rule("draft", "In Review", { branchPattern: p, isRegex: true })]).includes("can't read")), "a class RE2 and JavaScript read apart (`[]…` or `[^]…`) is a problem, not a rule that doesn't apply");
    await ok(() => { const m = moves([rule("draft", null, { branchPattern: "(?i)ma\u202ein\u001b[31m", isRegex: true })]); return m.includes("can't read") && !m.includes("\u202e") && !m.includes("\u001b"); }, "the pattern it can't read is shown printable");
    await ok(() => ["\\Amain\\z", "^main\\z", "\\Qmain\\E", "^[[:alpha:]]+$", "^\\pL+$"].every((p) => moves([rule("draft", "In Progress"), rule("draft", "In Review", { branchPattern: p, isRegex: true })]).includes("can't read")), "RE2 that JavaScript would read as something else (\\z, \\Q…\\E, a POSIX class, \\pL) is a problem too, not a rule that doesn't apply");
    await ok(() => { const m = moves([rule("draft", "In \u001b[31mReview\u202e")]); return m.startsWith("draft → In") && !m.includes("\u001b") && !m.includes("\u202e"); }, "a state's name is shown printable: no escape or bidi character of Linear's reaches the terminal");
    const automationGql = (answer: unknown, errors: GqlResult<unknown>["errors"] = []): { gql: Gql; vars: unknown[] } => {
      const vars: unknown[] = [];
      return { vars, gql: (async (_q: string, v: unknown) => { vars.push(v); return { data: answer, errors }; }) as unknown as Gql };
    };
    const teamsOf = (rules: AutomationRule[], next = false, key = "SMD") => ({ teams: { nodes: [{ key, gitAutomationStates: { nodes: rules, pageInfo: { hasNextPage: next } } }] } });
    const read = automationGql(teamsOf([rule("draft", "In Review")], false, "ENG"));
    await ok(async () => (await readAutomation(read.gql, "ENG")).length === 1 && JSON.stringify(read.vars[0]) === JSON.stringify({ key: "ENG" }), "the team's rules, read by its key");
    const throwsWith = async (p: Promise<unknown>, part: string): Promise<boolean> => { try { await p; return false; } catch (e) { return (e as Error).message.includes(part); } };
    await ok(async () => await throwsWith(readAutomation(automationGql(teamsOf([], true)).gql, "SMD"), "more git automation rules"), "more rules than one page: throws");
    await ok(async () => await throwsWith(readAutomation(automationGql(teamsOf([], false, "ENG")).gql, "SMD"), "0 teams"), "no team of that key: throws");
    await ok(async () => await throwsWith(readAutomation(automationGql(null, [{ message: "boom" }] as GqlResult<unknown>["errors"]).gql, "SMD"), "boom"), "a Linear error: throws");

    console.log("the reads before the claim, together");
    const app = { appId: "5981420", installationId: "187225336", repo: "MHarris-SgyMd/OB1", botLogin: "ob1-agent-runner[bot]" };
    const none = runner({ code: 0, stdout: "" });
    const beforeClaim = (run: Runner, rules: AutomationRule[] = []): ReturnType<typeof readsBeforeClaim> => readsBeforeClaim(run, automationGql(teamsOf(rules)).gql, full, BRANCH, app);
    const clean = await beforeClaim(none.run);
    await ok(() => "refused" in clean && clean.refused.length === 0 && clean.lines.some((l) => l.includes(`${BRANCH} is not on GitHub`)) && clean.lines.some((l) => l.includes("no rule of the SMD team")) && clean.lines.some((l) => l.includes("ob1-agent-runner[bot]") && l.includes("into main")), "nothing in the way: no refusal, and the plan's lines say what a publish does");
    const there = await beforeClaim(hit.run);
    await ok(() => "refused" in there && there.refused.length === 1 && there.refused[0].includes(BRANCH) && there.refused[0].includes(SHA) && !there.refused[0].includes("open a PR") && there.lines.some((l) => l.includes("NO —") && l.includes(BRANCH)), "the run's branch already on GitHub: refused, naming it and its commit");
    const inWay = await beforeClaim(runner({ code: 0, stdout: `${SHA}\trefs/heads/agent\n` }).run);
    await ok(() => "refused" in inWay && inWay.refused.length === 1 && inWay.refused[0].startsWith("agent on GitHub") && inWay.refused[0].includes(`in the way of ${BRANCH}`), "a branch in its way: refused, naming both");
    // Which refusals every run would meet (`wide`), for the schedule's tick (cut 3c-2b review passes 2, 3).
    const under = await beforeClaim(runner({ code: 0, stdout: `${SHA}\trefs/heads/${BRANCH}/sub\n` }).run);
    await ok(() => "refused" in there && !there.wide && "refused" in under && under.refused.length === 1 && !under.wide, "the run's own branch on GitHub, or one under it, is this ticket's alone: not wide");
    await ok(() => "refused" in inWay && inWay.wide, "a branch named `agent`, in the way of every run branch, is wide");
    const moved = await beforeClaim(none.run, [rule("draft", "In Review")]);
    await ok(() => "refused" in moved && moved.refused.length === 1 && moved.refused[0].includes("draft → In Review") && moved.refused[0].includes("SMD team"), "a rule that moves the ticket when its PR opens: refused, naming the move");
    await ok(() => "refused" in moved && moved.wide && "refused" in clean && !clean.wide, "the team's rule is wide; nothing in the way is not");
    const movedAndUnread = await beforeClaim(none.run, [rule("start", "Done", null, "completed"), rule("draft", null, { branchPattern: "(?i)main", isRegex: true })]);
    await ok(() => "refused" in movedAndUnread && movedAndUnread.refused.length === 1 && movedAndUnread.refused[0].includes("start → Done") && movedAndUnread.refused[0].includes("(?i)main"), "a move and a pattern it can't read: both said in the one refusal");
    const garbled = await beforeClaim(runner({ code: 0, stdout: `zz${SHA}\trefs/heads/${BRANCH}\n` }).run);
    await ok(() => "refused" in garbled && garbled.refused[0].includes("(at an unread commit)") && !garbled.refused[0].includes(`zz${SHA}`), "a line whose commit isn't a commit id: the branch is still refused, its commit said unread");
    const failedRead = await beforeClaim(runner({ code: 128, stdout: "", stderr: `fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': Could not resolve host: github.com` }).run);
    await ok(() => "failed" in failedRead && failedRead.failed.includes("Could not resolve host"), "a read that fails: failed, with its words");
    // How a failed read is said, for the schedule's tick: Linear's rate limit, its refusal or a failure that isn't its
    // request's on the team's rules, or GitHub refusing ls-remote, is no outage; Linear or GitHub not answering is
    // (cut 3c-2b review passes 3 to 5).
    const rulesThrowing = (e: Error): ReturnType<typeof readsBeforeClaim> => readsBeforeClaim(none.run, throwingGql(e), full, BRANCH, app);
    const limitedRules = await rulesThrowing(new LinearRateLimited("Linear returned HTTP 429, rate-limited", null));
    await ok(() => "failed" in limitedRules && limitedRules.limited && limitedRules.answered, "Linear's rate limit on the team's rules is said as a rate limit, which the tick counts as no outage (cut 3c-2b review pass 3)");
    const refusedRules = await rulesThrowing(new Error("Linear returned HTTP 401 Unauthorized: x"));
    const downRules = await rulesThrowing(new Error("Linear returned HTTP 503 Service Unavailable: x"));
    await ok(() => "failed" in refusedRules && refusedRules.answered && !refusedRules.limited && "failed" in downRules && !downRules.answered && "failed" in failedRead && !failedRead.answered && !failedRead.limited, "Linear refusing the team's rules is said as answered; Linear's 503 and a failed ls-remote are not (cut 3c-2b review pass 4)");
    const faultRules = await readsBeforeClaim(none.run, (async () => { throw new TypeError("Cannot read properties of undefined (reading 'nodes')"); }) as unknown as Gql, full, BRANCH, app);
    const twoTeams = await readsBeforeClaim(none.run, automationGql({ teams: { nodes: [teamsOf([]).teams.nodes[0], teamsOf([]).teams.nodes[0]] } }).gql, full, BRANCH, app);
    await ok(() => "failed" in faultRules && faultRules.answered && !faultRules.limited && "failed" in twoTeams && twoTeams.answered && twoTeams.failed.includes("2 teams"), "a failure thrown outside Linear's request, or rules in a shape the runner doesn't read, is said as answered: never Linear not answering (cut 3c-2b review pass 5)");
    const lsSaid = async (code: number, stderr: string) => { const r = await beforeClaim(runner({ code, stdout: "", stderr }).run); return "failed" in r ? r.answered : null; };
    const lsRefusals = await Promise.all([lsSaid(128, "fatal: Authentication failed for 'https://github.com/MHarris-SgyMd/OB1.git/'"), lsSaid(128, "remote: Repository not found.\nfatal: repository 'https://github.com/MHarris-SgyMd/OB1.git/' not found"), lsSaid(128, `fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': The requested URL returned error: 403`), lsSaid(128, "fatal: could not read Username for 'https://github.com': terminal prompts disabled")]);
    const lsDowns = await Promise.all([lsSaid(128, `fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': Failed to connect to github.com port 443 after 2 ms: Couldn't connect to server`), lsSaid(128, `fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': The requested URL returned error: 502`), lsSaid(128, `fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': Recv failure: Connection reset by peer`), lsSaid(128, "fatal: unable to access 'https://github.com/MHarris-SgyMd/OB1.git/': OpenSSL SSL_read: Connection reset by peer, errno 54"), lsSaid(143, "")]);
    await ok(() => lsRefusals.every((a) => a === true) && lsDowns.every((a) => a === false), "GitHub refusing ls-remote (no credentials, no such repository, a 403) is said as answered; no address, no connection, a 502, a reset or the time limit's kill is GitHub not answering (cut 3c-2b review pass 5)");
    await ok(() => !gitDown({ code: 1, stderr: "error: unknown option" }) && gitDown({ code: 128, stderr: "fatal: unable to access 'x': Operation timed out after 20000 milliseconds" }), "gitDown: git's own refusal is not GitHub not answering; its timeout is");

    console.log("--publish in main, before any request");
    writeFileSync(join(runnerDir, "brain.key"), `${"ab".repeat(32)}\n`, { mode: 0o600 });
    writeFileSync(join(runnerDir, "linear.key"), `lin_api_${"k".repeat(40)}\n`, { mode: 0o600 });
    const MAINTAINER = "84f71912-b718-4b55-83a8-2df54580172c";
    const appConfig = { githubAppId: "5981420", githubAppInstallationId: "187225336", githubAppSlug: "ob1-agent-runner" };
    // A process table of the self-check's own, handed to every case through main: step 0 never reads the real one here.
    const NO_PROCS: ProcessDeps = { list: () => [], kill: () => { throw new Error("no signal in the self-check"); }, sleep: async () => {}, self: { pid: 1, pgid: 1 } };
    const writeConfig = (extra: Record<string, string>): void => writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: MAINTAINER, mainCheckout: "/nonexistent", restUrl: "http://127.0.0.1:1/api", ...extra }), { mode: 0o600 });
    const drive = async (argv: string[], execArgv: string[] = [...START_FLAGS]): Promise<{ code: number; err: string; out: string; fetches: number; spawns: number }> => {
      let fetches = 0;
      let spawns = 0;
      const errs: string[] = [];
      const outs: string[] = [];
      const io: Io = {
        // A state directory of the self-check's own: a case that wrongly got past its refusal must not reach the runner's.
        argv, env: {}, runnerDir, execArgv, cwd: pubRoot, stateDir: join(pubRoot, "drive-state"), processes: NO_PROCS, suitesPlan: () => "the self-check's stand-in",
        fetch: async () => { fetches++; throw new Error("no network in the self-check"); },
        git: () => ({ code: 1, stdout: "", stderr: "no git in the self-check" }),
        spawnImpl: () => { spawns++; throw new Error("no spawn in the self-check"); },
        out: (m) => outs.push(m), err: (m) => errs.push(m),
      };
      return { code: await main(io), err: errs.join("\n"), out: outs.join("\n"), fetches, spawns };
    };
    const PINNED = ["--claude", join(pubRoot, "claude"), "--sha256", "a".repeat(64), "--version", "2.1.319"];
    writeConfig({});
    const unflagged = await drive(["--ticket", "SMD-9", "--execute", "--publish", ...PINNED], ["--no-env-file", "--config=/dev/null"]);
    await ok(() => unflagged.code === 2 && unflagged.err.includes(startFlagsProblem(["--no-env-file", "--config=/dev/null"]) ?? "no problem") && !unflagged.err.includes("\n") && unflagged.fetches === 0 && unflagged.spawns === 0, "started with the two older flags: refused before any request or session, in the words every command gives (guard.ts startFlagsProblem, SMD-5376)");
    for (const flag of START_FLAGS) {
      const without = await drive(["--ticket", "SMD-9", "--execute", "--publish", ...PINNED], START_FLAGS.filter((f) => f !== flag));
      await ok(() => without.code === 2 && without.err.includes(`(this start had no ${flag})`) && without.fetches === 0 && without.spawns === 0, `started with every flag but ${flag}: refused, naming it, before any request or session`);
    }
    // The plan, which is what a start without --execute is, refuses the same: no mode starts without the flags.
    const planOlder = await drive(["--ticket", "SMD-9", ...PINNED], ["--no-env-file", "--config=/dev/null"]);
    await ok(() => planOlder.code === 2 && planOlder.err.includes("(this start had no --no-install)") && planOlder.fetches === 0 && planOlder.spawns === 0, "a plan started with the two older flags: refused, naming the flag, before any request or session");
    const helpSaid = await drive(["--help"]);
    await ok(() => helpSaid.code === 0 && helpSaid.out.includes("bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/live-run.ts --ticket"), "--help says how to start it, with the three flags");
    const noPin = await drive(["--ticket", "SMD-9", "--execute", "--publish"]);
    const badSha = await drive(["--ticket", "SMD-9", "--execute", "--publish", "--claude", "/x", "--sha256", "ABC", "--version", "1"]);
    const noVersion = await drive(["--ticket", "SMD-9", "--execute", "--publish", "--claude", "/x", "--sha256", "a".repeat(64)]);
    await ok(() => noVersion.code === 2 && noVersion.err.includes("--version") && noVersion.fetches === 0, "--execute without --version: refused before any request");
    await ok(() => noPin.code === 2 && noPin.err.includes("--execute needs --claude") && badSha.code === 2 && badSha.err.includes("64 hex") && noPin.fetches + badSha.fetches === 0, "--execute without the pinned Claude Code, or with a malformed hash, is refused before any request");
    const noAppRun = await drive(["--ticket", "SMD-9", "--execute", "--publish", ...PINNED]);
    await ok(() => noAppRun.code === 2 && noAppRun.err.includes("names none") && noAppRun.fetches === 0 && noAppRun.spawns === 0, "--execute --publish with no App: refused before any request");
    writeConfig(appConfig);
    const noBot = await drive(["--ticket", "SMD-9", "--plan", "--publish"]);
    await ok(() => noBot.code === 2 && noBot.err.includes("githubAppBotUserId") && noBot.fetches === 0, "--publish with the App but not its bot user's id: refused before any request, --plan too");
    writeFileSync(join(runnerDir, "github.token"), "not a token\n", { mode: 0o600 });
    const plain = await drive(["--ticket", "SMD-9", "--plan"]);
    await ok(() => plain.code === 1 && plain.err.includes("reading the board failed") && plain.fetches === 1, "a run not asked to publish doesn't read the GitHub token: a malformed one doesn't refuse it");
    writeConfig({ ...appConfig, githubAppBotUserId: "362792923" });
    const badToken = await drive(["--ticket", "SMD-9", "--execute", "--publish", ...PINNED]);
    await ok(() => badToken.code === 2 && badToken.err.includes("github") && badToken.err.includes("right shape") && !badToken.err.includes("not a token") && badToken.fetches === 0, "a publish reads it, and a malformed one refuses, without its value");
    rmSync(join(runnerDir, "github.token"));
    const ready = await drive(["--ticket", "SMD-9", "--execute", "--publish", ...PINNED]);
    await ok(() => ready.code === 1 && ready.err.includes("reading the board failed") && ready.fetches === 1 && ready.spawns === 0, "with the App whole and its key, a publish goes on to read the board");

    console.log("--rework in main, before any request (SMD-5327 PR 2d)");
    const reworkPublish = await drive(["--ticket", "SMD-9", "--execute", "--rework", "--publish", ...PINNED]);
    await ok(() => reworkPublish.code === 2 && reworkPublish.err.includes("--publish isn't taken beside --rework") && reworkPublish.fetches === 0 && reworkPublish.spawns === 0, "--publish beside --rework: refused before any request");
    const reworkNoTicket = await drive(["--plan", "--rework"]);
    await ok(() => reworkNoTicket.code === 2 && reworkNoTicket.err.includes("--ticket SMD-NNNN is required") && reworkNoTicket.fetches === 0, "--rework without --ticket: refused before any request");
    const reworkNoMode = await drive(["--ticket", "SMD-9", "--rework"]);
    await ok(() => reworkNoMode.code === 2 && reworkNoMode.err.includes("--rework needs --plan") && reworkNoMode.fetches === 0, "--rework with neither --plan nor --execute: refused, naming both, before any request");
    const reworkNoPin = await drive(["--ticket", "SMD-9", "--execute", "--rework"]);
    await ok(() => reworkNoPin.code === 2 && reworkNoPin.err.includes("--execute needs --claude") && reworkNoPin.fetches === 0, "--execute --rework without the pinned Claude Code: refused before any request");
    // A config that names no App: --rework is refused as --publish is, before any request, --plan too (review pass 1).
    writeConfig({});
    const reworkNoApp = await drive(["--ticket", "SMD-9", "--plan", "--rework"]);
    writeConfig({ ...appConfig, githubAppBotUserId: "362792923" });
    await ok(() => reworkNoApp.code === 2 && reworkNoApp.err.includes("names none") && reworkNoApp.fetches === 0 && reworkNoApp.spawns === 0, "--rework with a config that names no App: refused before any request, --plan too (a round loads the App's wiring)");
    const reworkNoToken = await drive(["--ticket", "SMD-9", "--plan", "--rework"]);
    await ok(() => reworkNoToken.code === 2 && reworkNoToken.err.includes("--rework needs the runner's read token") && reworkNoToken.fetches === 0, "--rework with no read token: refused before any request, --plan too (a round reads its PR's feedback through GraphQL)");
    writeFileSync(join(runnerDir, "github.token"), `ghp_${"r".repeat(36)}\n`, { mode: 0o600 });
    const reworkReads = await drive(["--ticket", "SMD-9", "--plan", "--rework"]);
    rmSync(join(runnerDir, "github.token"));
    await ok(() => reworkReads.code === 1 && reworkReads.err.includes("reading the board failed") && reworkReads.fetches === 1, "--plan --rework with the App and its read token: it loads them and goes on to read the board");
    await ok(() => helpSaid.out.includes("(--plan | --execute) --rework"), "--help says how to start a round by hand");

    console.log("--execute --publish in main, refused before the claim");
    // Linear answers the board (one ticket, labelled agent-ready), the ticket's text and the team's rules; git answers
    // ls-remote. Every case here stops before the lock, so the runner's own state directory is never touched.
    const T0 = "2026-11-01T00:00:00.000Z";
    const boardIssue = {
      identifier: "SMD-9", title: "Fix it", description: "## Verify\n- it works", priority: 2, createdAt: T0, state: { name: "Backlog", type: "backlog" }, assignee: null, delegate: null, labelIds: ["L-ready"],
      inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] },
      history: { pageInfo: { hasNextPage: false }, nodes: [{ createdAt: T0, updatedAt: T0, actorId: MAINTAINER, botActor: null, addedLabelIds: ["L-ready"], updatedDescription: false, toTitle: null }] },
    };
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>;
    const liveDrive = async (o: { loadMachine?: Io["loadMachine"]; outDone?: Io["outDone"]; env?: Record<string, string>; execArgv?: string[]; rules?: AutomationRule[]; lsRemote?: string; lsCode?: number; lsStderr?: string; argv?: string[]; stateDir?: string; git?: GitRun; out?: string[]; brain?: unknown; procs?: ProcessDeps; now?: { state: { name: string; type: string }; labelIds: string[]; assignee?: unknown; delegate?: unknown } | "fail" }): Promise<{ code: number; err: string; sent: string[]; spawned: string[][]; made: boolean; home: string }> => {
      const sent: string[] = [];
      const spawned: string[][] = [];
      const errs: string[] = [];
      let made = false;
      let home = "";
      const io: Io = {
        argv: o.argv ?? ["--ticket", "SMD-9", "--execute", "--publish", ...PINNED], env: o.env ?? {}, runnerDir, stateDir: o.stateDir ?? join(pubRoot, "drive-state"), execArgv: o.execArgv ?? [...START_FLAGS], cwd: pubRoot, processes: o.procs ?? NO_PROCS, suitesPlan: () => "the self-check's stand-in: no podman asked",
        ...(o.loadMachine ? { loadMachine: o.loadMachine } : {}),
        fetch: async (u, init) => {
          sent.push(u);
          if (u.endsWith("/v1/brain")) return json(o.brain ?? { tier: "stable" });
          // The stable brain's approval of SMD-9's text (SMD-5000 PR 2a), made as the request is: after every record a
          // case wrote before it, so it is fresh for each run of the ticket.
          if (u.endsWith("/v1/whoami")) return json({ agentId: "runner-agent" });
          if (u.endsWith("/v1/approvals")) return json({ ticket: null, approvals: [{ id: "ap-9", seq: 1, ticket: "SMD-9", titleSha256: sha256Text("Fix it"), descriptionSha256: sha256Text("## Verify\n- it works"), linearUpdatedAt: T0, policy: null, reasons: null, decider: { name: "maintainer-operator", agentId: "op", kind: "operator", declared: false }, approvedAt: new Date(Date.now() + 3_600_000).toISOString(), closedAt: null, live: true, notLive: null }], truncated: false, nextBeforeSeq: null });
          if (u !== "https://api.linear.app/graphql") return json({ message: "the stub doesn't know this URL" }, 404);
          const q = String(JSON.parse(String(init?.body)).query);
          if (q.includes("initiatives(")) return json({ data: { initiatives: { nodes: [{ id: "i", name: "I" }] } } });
          if (q.includes("issueLabels")) return json({ data: { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }] } } });
          if (q.includes("gitAutomationStates")) return json({ data: { teams: { nodes: [{ key: "SMD", gitAutomationStates: { nodes: o.rules ?? [], pageInfo: { hasNextPage: false } } }] } } });
          // The ticket read again after step 0 (board.ts ticketNow): as the board had it unless a case says otherwise.
          if (q.includes("issue(id:") && q.includes("labelIds")) return o.now === "fail" ? json({ errors: [{ message: "Linear is down" }] }) : json({ data: { issue: { identifier: "SMD-9", state: o.now?.state ?? { name: "Backlog", type: "backlog" }, labelIds: o.now?.labelIds ?? ["L-ready"], assignee: o.now?.assignee ?? null, delegate: o.now?.delegate ?? null } } });
          if (q.includes("issue(id:")) return json({ data: { issue: { identifier: "SMD-9", title: "Fix it", description: "## Verify\n- it works" } } });
          return json({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [boardIssue] } } });
        },
        git: o.git ?? (() => ({ code: 1, stdout: "", stderr: "no git in the self-check" })),
        spawnImpl: (cmd, opts) => {
          spawned.push(cmd);
          home = opts.env.HOME;
          made = made || existsSync(home);
          return { stdout: stream(o.lsRemote ?? ""), stderr: stream(o.lsStderr ?? (o.lsCode ? "fatal: unable to access" : "")), exited: Promise.resolve(o.lsCode ?? 0), kill() {} };
        },
        out: (m) => {
          o.out?.push(m);
          if (m.startsWith("step 0: ")) foldSaid.zeros++;
          // Every line of step 0's about the run's machine, over every drive of this check, for its last row.
          for (const l of m.split("\n")) {
            if (l.startsWith(`step 0: ${FOLD_READ} `)) foldSaid.counts++;
            else if (l.startsWith("step 0: ") && l.includes("the run's machine")) foldSaid.machine.push(l);
          }
        },
        ...(o.outDone ? { outDone: o.outDone } : {}),
        err: (m) => errs.push(m),
      };
      return { code: await main(io), err: errs.join("\n"), sent, spawned, made, home };
    };
    /** Whether a drive asked only Linear, and the brain only for its approvals (SMD-5000 PR 2a): nothing claimed. */
    const noClaim = (sent: string[]): boolean => sent.every((u) => u.startsWith("https://api.linear.app/") || /\/v1\/(brain|whoami|approvals)$/.test(u)) && !sent.some((u) => u.includes("/v1/claims"));
    const there2 = await liveDrive({ lsRemote: `${SHA}\trefs/heads/${BRANCH}\n` });
    await ok(() => there2.code === 2 && there2.err.includes(BRANCH) && there2.err.includes(SHA) && noClaim(there2.sent), "the run's branch already on GitHub: refused, naming it, with no claim asked of the brain");
    await ok(() => there2.spawned.length === 1 && there2.spawned[0].includes("ls-remote") && there2.spawned[0].at(-1) === "https://github.com/MHarris-SgyMd/OB1.git" && there2.made, "the branches are read with ls-remote, in an empty HOME main made for git");
    const both = await liveDrive({ lsRemote: `${SHA}\trefs/heads/${BRANCH}\n`, rules: [rule("start", "In Review")] });
    await ok(() => both.code === 2 && both.err.includes(BRANCH) && both.err.includes("start → In Review"), "both in the way: both said at once, not one per try");
    const moved2 = await liveDrive({ rules: [rule("draft", "In Review")] });
    await ok(() => moved2.code === 2 && moved2.err.includes("draft → In Review") && noClaim(moved2.sent), "a Linear rule that moves the ticket when its draft PR opens: refused before the claim");
    const failed2 = await liveDrive({ lsCode: 128 });
    await ok(() => failed2.code === 1 && failed2.err.includes("a read before the claim failed") && noClaim(failed2.sent), "a read before the claim that fails: exit 1, no claim");
    await ok(() => there2.home !== "" && !existsSync(there2.home) && !existsSync(failed2.home), "main removes the HOME it made for git, refused or failed");
    const ghToken = `ghp_${"h".repeat(36)}`;
    writeFileSync(join(runnerDir, "github.token"), `${ghToken}\n`, { mode: 0o600 });
    const leaked = await liveDrive({ lsCode: 128, lsStderr: `fatal: ${ghToken} refused` });
    rmSync(join(runnerDir, "github.token"));
    await ok(() => leaked.code === 1 && leaked.err.includes("<a key>") && !leaked.err.includes(ghToken), "the GitHub read token, read for a publish, is masked wherever a message carries it");

    console.log("--plan --publish, through main to its lines (a bare repository of the self-check's own)");
    const planState = join(pubRoot, "state");
    mkdirSync(join(planState, "repo.git"), { recursive: true, mode: 0o700 });
    writeFileSync(join(planState, "repo.git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(planState, "repo.git", RUNNER_MADE), "made\n");
    const planOut: string[] = [];
    const planned = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: planOut, rules: [rule("draft", "In Review")] });
    const planText = planOut.join("\n");
    await ok(() => planned.code === 0 && planText.includes("publish:  a draft PR into main as ob1-agent-runner[bot]") && planText.includes(`${BRANCH} is not on GitHub`) && planText.includes("linear:   NO —") && planText.includes("draft → In Review") && planText.includes("with --publish, it would be refused until what is marked NO above is put right") && !planText.includes("a run that passes the gate pushes"), "--plan --publish prints what the reads found, a refusal as NO, its last line saying a run would be refused, and refuses nothing for it");
    // --plan --rework (SMD-5327 PR 2d): under the lock, the bare repository fetched, then the round's reads, and no step 0.
    writeFileSync(join(runnerDir, "github.token"), `ghp_${"r".repeat(36)}\n`, { mode: 0o600 });
    const reworkPlanOut: string[] = [];
    const reworkPlan = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--rework"], stateDir: planState, git: stubGit().git, out: reworkPlanOut });
    rmSync(join(runnerDir, "github.token"));
    await ok(() => reworkPlan.code === 1 && reworkPlan.err.includes("reading the work on SMD-9 failed") && !reworkPlan.sent.some((u) => u.includes("/renew") || u.includes("/v1/claims/")) && !reworkPlanOut.some((l) => l.startsWith("step 0:")) && (() => { const l = lockBareRepo(join(planState, "repo.git")); if (l.ok) l.release(); return l.ok; })(), `--plan --rework reads the round's work after the lock and the fetch (here GitHub's stand-in answers 404: a read that failed, exit 1), runs no step 0 and renews nothing, and lets the lock go (${reworkPlan.err.slice(0, 120)}; ${reworkPlan.sent.map((u) => u.replace(/\?.*/, "")).join(", ").slice(0, 200)})`);
    const roundTake = { ticket: { identifier: "SMD-9", title: "Fix it", description: "d", verify: [], named: [] }, run: { run: "2026-12-20T10-00-00-000Z", pr: 12, branch: BRANCH, pushedHead: SHA, claimId: "c-1", tokenKept: true, rounds: 1, lastN: 1, lastReadAt: null, ciFailed: false, relabelOwed: false, prOpen: true }, pr: 12, items: [], since: "2026-12-20T10:00:00.000Z", windowEnd: "2026-12-21T12:00:00.000Z", labels: { pair: "handed-back" as const, reworkAt: Date.parse("2026-12-21T12:00:00.000Z"), pairAt: 0, reworkWrittenAt: 0, pairWrittenAt: 0 }, readAt: "2026-12-22T10:00:00.000Z" };
    const planLines = roundPlanLines(roundTake, { comments: 2, reviews: 1, lines: 3 }, { limits: { reworkRounds: 2 } } as unknown as Config).join("\n");
    await ok(() => planLines.includes(`A rework round would take SMD-9 — "Fix it"`) && planLines.includes(`PR:       #12 from ${BRANCH}`) && planLines.includes("round:    2; 1 of the 2 limits.reworkRounds allows") && planLines.includes("agent-handed-back from step 0's relabel") && planLines.includes("window:   after 2026-12-20T10:00:00.000Z (the PR's opening), up to agent-rework's add at 2026-12-21T12:00:00.000Z") && planLines.includes("feedback: 0 piece(s): 2 comment(s), 1 review(s), 3 line comment(s)"), `--plan --rework's lines name the PR, the round's number and the cap, the labels, the window from its start to agent-rework's add, and the feedback by kind (roundPlanLines)`);
    await ok(() => planText.includes("step 0:   no run records yet"), "the plan says what step 0 would find: here, no run records yet (cut 3b-3d)");
    // What the plan printed is waited for, once, after it is out and before it returns (SMD-5579): it prints the
    // ticket's Verify items and named ids whole, with no bound on either. The stand-in is done a turn later, so a plan
    // that only calls it, and doesn't wait, returns before it is. While it waits the bare repository is free: a reader
    // that never reads holds the plan's exit, not a tick's run.
    const planWaited: string[] = [];
    const planWaitOut: string[] = [];
    const planWait = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: planWaitOut, rules: [rule("draft", "In Review")], outDone: async () => {
      const free = lockBareRepo(join(planState, "repo.git"));
      if (free.ok) free.release();
      await new Promise((later) => setTimeout(later, 5));
      planWaited.push(`${planWaitOut.length} out, ${free.ok ? "the bare repository free" : "the bare repository HELD"}`);
    } });
    await ok(() => planWait.code === 0 && planWaited.join() === `${planWaitOut.length} out, the bare repository free` && planWaitOut.length > 0 && planWaitOut.join("\n").includes("--plan only:"), `--plan waits for what it printed to leave, once, after its last line is out and the bare repository let go, and returns only when that is done (SMD-5579; waited ${JSON.stringify(planWaited)})`);
    await ok(() => planText.includes("  suites:   the self-check's stand-in: no podman asked"), "the plan says what it found of podman, through the seam: no real podman is asked here (SMD-4998)");
    await ok(() => planText.includes(`limits:   ${limitsText(DEFAULT_LIMITS)} (the defaults)`) && planText.includes("runs the sessions (~$13)"), "the plan says the limits a run and the day are held to: here, the defaults (SMD-4963)");
    // What a run would run on (SMD-5250): the stub git answers every rev-parse with a's.
    await ok(() => planText.includes(`  runner:   the install at ${"a".repeat(40)}; Claude Code pinned: no --version given (the stamp's is below)`), "the plan says the install's commit, and with no --version, that the stamp's line names the Claude Code (SMD-5250)");
    const versionOut: string[] = [];
    const versioned = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish", "--version", "2.1.329"], stateDir: planState, git: stubGit().git, out: versionOut, rules: [rule("draft", "In Review")] });
    await ok(() => versioned.code === 0 && versionOut.join("\n").includes(`  runner:   the install at ${"a".repeat(40)}; Claude Code 2.1.329 pinned (--version)`), "with --version, the plan names the pinned version a run would record");
    const headless: GitRun = (args) => (args.includes("HEAD^{commit}") ? { code: 128, stdout: "", stderr: "fatal: not a git repository" } : stubGit().git(args));
    const headlessOut: string[] = [];
    const headlessPlan = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: headless, out: headlessOut, rules: [rule("draft", "In Review")] });
    await ok(() => headlessPlan.code === 0 && headlessOut.join("\n").includes("runner:   the install's commit couldn't be read in") && headlessOut.join("\n").includes("fatal: not a git repository), so a run's record would keep it as null"), "an install whose commit can't be read: the plan says so and why, and plans all the same");
    // The same plan with limits in the config, the config put back as it was after (SMD-4963).
    const configText = readFileSync(join(runnerDir, "config.json"), "utf8");
    const raisedLimits = { workerUsd: 20, reviewUsd: 5, runsPerDay: 6, usdPerDay: 60, reworkRounds: 2 };
    writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ ...JSON.parse(configText), limits: raisedLimits }), { mode: 0o600 });
    const limitedOut: string[] = [];
    const limitedPlan = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: limitedOut, rules: [rule("draft", "In Review")] });
    writeFileSync(join(runnerDir, "config.json"), configText, { mode: 0o600 });
    const limitedText = limitedOut.join("\n");
    await ok(() => limitedPlan.code === 0 && limitedText.includes(`limits:   ${limitsText(raisedLimits)} (set in config.json)`) && limitedText.includes("runs the sessions (~$25)") && !limitedText.includes("limits:   high:"), "and with limits in config.json, the plan says them, and the sessions' ceiling with them");
    // A limit past ten times its default: the plan says it, and plans all the same (the limit is used, not refused).
    writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ ...JSON.parse(configText), limits: { runsPerDay: 40 } }), { mode: 0o600 });
    const highOut: string[] = [];
    const highPlan = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: highOut, rules: [rule("draft", "In Review")] });
    writeFileSync(join(runnerDir, "config.json"), configText, { mode: 0o600 });
    await ok(() => highPlan.code === 0 && highOut.join("\n").includes("limits:   high: limits.runsPerDay is 40, ten times its default (3) or more"), "a limit past ten times its default: the plan warns of it, and plans all the same");
    // The hours a tick starts a run in (SMD-4962): the default, and the config's own.
    await ok(() => planText.includes("  hours:    a tick starts one on weekdays, 09:00 to 16:00 Central (the default)"), "the plan says the hours a tick starts a run in: here, the default");
    writeFileSync(join(runnerDir, "config.json"), JSON.stringify({ ...JSON.parse(configText), hours: { to: "22:00" } }), { mode: 0o600 });
    const hoursOut: string[] = [];
    const hoursPlan = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: hoursOut, rules: [rule("draft", "In Review")] });
    writeFileSync(join(runnerDir, "config.json"), configText, { mode: 0o600 });
    await ok(() => hoursPlan.code === 0 && hoursOut.join("\n").includes("  hours:    a tick starts one on weekdays, 09:00 to 22:00 Central (set in config.json)"), "and with hours in config.json, the plan says them");
    await ok(() => existsSync(join(planState, "repo.git.lock")) && planText.includes(`no probe stamp at ${join(planState, "probe-stamp.json")}`), "the plan took the lock, and read the stamp, of the self-check's own state directory, not the runner's");
    await ok(() => planText.includes("  packages: not read here: this checkout (") && planText.includes(`is not the runner's install, and the record is of the install's packages alone. There is no install at ${join(planState, INSTALL_DIR)} yet: \`setup.ts checkout\` makes one.`) && planText.includes("loads this checkout's own node_modules, which nothing checks") && !planText.includes("  packages: NO"), "the plan's line for the install's packages: from this checkout, which is not the state directory's install, it says they are not read here, that the state directory the plan was given has no install yet, and what a run from here would load (SMD-5376)");
    await ok(() => /\n {2}CLAUDE\.md: (imports no file: the sessions may load it|NO — .+)\n/.test(`${planText}\n`), "the plan says what an execute will make of main's CLAUDE.md, before the claim (SMD-5562 review pass 2)");
    // The plan from the install itself: the state directory's install is made a link to this checkout, which pins a
    // package no record there covers, and a git that finds nothing changed under its scripts/.
    symlinkSync(installDir(), join(planState, INSTALL_DIR));
    const fromInstallOut: string[] = [];
    const cleanStatus: GitRun = (args, opts) => (args.includes("status") ? { code: 0, stdout: "!! scripts/node_modules/\0", stderr: "" } : stubGit().git(args, opts));
    await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: cleanStatus, out: fromInstallOut, rules: [rule("draft", "In Review")] });
    rmSync(join(planState, INSTALL_DIR));
    await ok(() => fromInstallOut.join("\n").includes("  packages: NO — the install pins xstate and there is no record of its packages at "), `the plan's line from the install itself, its packages not held, begins NO and says why (${(fromInstallOut.join("\n").split("\n").find((l) => l.includes("packages:")) ?? "no such line").slice(0, 160)})`);
    const planFailOut: string[] = [];
    const planFailed = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: planFailOut, lsCode: 128 });
    await ok(() => planFailed.code === 0 && planFailOut.join("\n").includes("publish:  NO — a read before the claim failed") && planFailOut.join("\n").includes("unable to access"), "--plan --publish with a read that fails: a NO line saying so, the rest of the plan printed");

    const bareless = join(pubRoot, "bareless-state");
    mkdirSync(bareless, { mode: 0o700 });
    const earlyOut: string[] = [];
    const early = await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: bareless, git: stubGit().git, out: earlyOut });
    await ok(() => early.code === 1 && early.err.includes("no bare repo") && earlyOut.join("\n").includes(`${BRANCH} is not on GitHub`) && !existsSync(join(bareless, "repo.git")), "a plan stopped for want of a bare repository still says what its publish reads found, and makes none");
    const oddOut: string[] = [];
    await liveDrive({ argv: ["--ticket", "SMD-9", "--plan", "--publish"], stateDir: planState, git: stubGit().git, out: oddOut, lsRemote: `${SHA}\trefs/heads/${BRANCH}/\u202ex\u001b[31m\n` });
    await ok(() => oddOut.join("\n").includes("is in the way of") && !oddOut.join("\n").includes("\u202e") && !oddOut.join("\n").includes("\u001b"), "the name of a branch in the way is shown printable");

    console.log("the publish main hands the live run");
    const pubReads: { gql: number } = { gql: 0 };
    const readsGql = (async () => { pubReads.gql++; throw new Error("the stub board is down"); }) as unknown as Gql;
    const scan = (t: string): string[] => (t.includes("x") ? ["x"] : []);
    const lp = livePublishFor({ app, pem }, { run: none.run, fetch: async () => json({}, 500), brainKey: "ab".repeat(32), githubToken: null, gql: readsGql, cfg: full }, "/nonexistent/repo.git", "/nonexistent/home", scan);
    await ok(() => lp.baseBranch === "main" && lp.botLogin === "ob1-agent-runner[bot]" && lp.scanSecrets === scan, "into main, as the App's bot, with the hook's scanner");
    await ok(async () => { try { await lp.precheck({ briefed: { identifier: "SMD-9", title: "t", description: "" }, leftIn: "In Progress", own: { claimId: "c", branch: BRANCH, head: SHA, bot: app.botLogin, since: T0, dir: "/nonexistent/state/runs/r" } }); return false; } catch (e) { return pubReads.gql === 0 && (e as Error).message.includes("approvals couldn't be read"); } }, "its check is precheck.ts's, over the readers main gives it (the brain's fetch here, the approvals read first: SMD-5000 PR 2a)");
    await ok(async () => { const r = await lp.github.pushBranch({ branch: BRANCH, commit: "abc" }); return !r.ok && r.final === true && r.detail.includes("full commit id"); }, "its client is the App's (github.ts appClient), which refuses a commit that isn't a full id before any request");
    // A key that signs, so the client gets as far as asking GitHub for a token, through the fetch main gave it.
    const asked: { url: string; body: string }[] = [];
    const viaReads = livePublishFor({ app: { ...app, repo: "owner/name" }, pem }, { run: none.run, fetch: async (u, init) => { asked.push({ url: u, body: String(init?.body ?? "") }); return json({ message: "no" }, 500); }, brainKey: "ab".repeat(32), githubToken: null, gql: readsGql, cfg: full }, "/nonexistent/repo.git", "/nonexistent/home", scan);
    await ok(async () => { const r = await viaReads.github.openDraftPr({ title: "t", head: BRANCH, base: "main", body: "b" }); return !r.ok && asked.length === 1 && asked[0].url === "https://api.github.com/app/installations/187225336/access_tokens" && JSON.parse(asked[0].body).repositories?.[0] === "name"; }, "its client asks GitHub through the readers' fetch (the no-redirect one main gives), for a token on the App's repo alone");

    console.log("step 0 in --execute: under the lock, after the brain check, before the run's own checks (cut 3b-3d)");
    const zeroState = join(pubRoot, "zero-state");
    mkdirSync(join(zeroState, "repo.git"), { recursive: true, mode: 0o700 });
    writeFileSync(join(zeroState, "repo.git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(zeroState, "repo.git", RUNNER_MADE), "made\n");
    writeFileSync(join(pubRoot, "claude"), "#!/bin/sh\n", { mode: 0o700 });
    const EXEC = ["--ticket", "SMD-9", "--execute", ...PINNED];
    // An --execute on step 0's own state directory, with a stable brain, unless a case says otherwise.
    const zeroDrive = (o: Parameters<typeof liveDrive>[0] = {}) => liveDrive({ argv: EXEC, stateDir: zeroState, git: stubGit().git, out: [], brain: { tier: "stable" }, ...o });
    // A run reaches its publish only after a gate that passed (run.ts): each record below shaped at its publish has
    // that verdict, so the run's machine, which step 0 folds beside its own reading, takes it as a record a run wrote.
    const PASSED_GATE = { pass: true, failed: [], ciCheckFiles: [] };
    // A run record that never named its claim: step 0 settles it with nothing written to Linear.
    const leftover = startRecord(zeroState, { run: "run-zero", ticket: "SMD-7", base: "base0", branch: "agent/smd-7-left" });
    const downOut: string[] = [];
    const down = await zeroDrive({ out: downOut, brain: { tier: "canary" } });
    await ok(() => down.code === 1 && down.err.includes("the approvals can't be read") && down.err.includes("not stable") && !downOut.join("\n").includes("step 0:") && readRecord(runDir(zeroState, leftover.run)).outcome === null, "a brain that isn't stable's: exit 1 at the approvals read, before the lock (SMD-5000 PR 2a), step 0 not run, the leftover record untouched");
    const zeroOut: string[] = [];
    // The table step 0 reads is this one, and while it reads it the bare repository's lock is held: another taker is
    // refused.
    let listed = 0;
    let lockedOut: boolean | null = null;
    const watching: ProcessDeps = { ...NO_PROCS, list: () => { listed++; const l = lockBareRepo(join(zeroState, "repo.git")); lockedOut = !l.ok; if (l.ok) l.release(); return []; } };
    const zeroRun = await zeroDrive({ out: zeroOut, procs: watching });
    await ok(() => listed >= 1 && lockedOut === true, "step 0 reads the process table it is given, and holds the bare repository's lock while it does (review pass 1)");
    const zeroText = zeroOut.join("\n");
    await ok(() => zeroRun.sent.some((u) => u.endsWith("/v1/brain")) && zeroText.includes("step 0: run-zero (SMD-7, unclaimed)") && readRecord(runDir(zeroState, leftover.run)).outcome === "no-op", "a stable brain: step 0 runs, settling the leftover record (no-op) and saying it");
    await ok(() => zeroRun.code === 2 && zeroRun.err.includes("no Anthropic key") && existsSync(join(zeroState, "repo.git.lock")), "under the bare repository's lock, and before the run's own checks: the missing Anthropic key refuses only after step 0");
    // The run's own checks past the Anthropic key (git in the developer directory, the stamp) are macOS's: stopped at the
    // key, so the case runs on Linux too.
    const againOut: string[] = [];
    const again = await zeroDrive({ out: againOut });
    await ok(() => again.code === 2 && again.err.includes("no Anthropic key") && againOut.join("\n").includes("step 0: no open run records"), "a second run: step 0 finds nothing open, and says so");
    // The run's machine beside step 0 (SMD-5374 PR 2): loaded once a tick, each record folded beside step 0's own
    // reading, the fold's count said at every tick that loaded it, the machine's own words only where the two differ.
    await ok(() => [zeroText, againOut.join("\n")].every((t) => t.includes(`\nstep 0: ${FOLD_READ} 1 record(s), each as step 0 does`) && !t.includes("the run's machine")), "the run's machine loads, and reads each record as step 0 does: each log says the fold ran, and has no line of the machine's");
    const unloadedOut: string[] = [];
    const unloaded = await zeroDrive({ out: unloadedOut, loadMachine: async () => ({ ok: false, problem: "its packages don't hold (a stand-in)" }) });
    await ok(() => unloaded.code === again.code && unloaded.err === again.err && unloadedOut.join("\n").includes("step 0: no open run records\nstep 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: its packages don't hold (a stand-in)"), "a machine that can't be loaded: said after step 0's own line, and step 0 and the run's checks go on as they did");
    // A step no run writes: step 0 settles the record as one that never claimed, and the machine doesn't take it.
    // Its run's name carries the brain key, and its ticket a character that doesn't show and the key again: the
    // machine's line is masked and shown printable, as step 0's own lines are. The key ends past the eightieth
    // character of the name and past the fortieth of the ticket, where the machine's line cuts each: masked before
    // the cut, none of it is printed (review pass 3: cut first, the mask saw no whole key, and sixty of its
    // characters were printed; pass 4: the ticket's half was held by no row).
    const strange = startRecord(zeroState, { run: `run-strange-further-${"ab".repeat(32)}`, ticket: `SMD-7\u001b]0;x\u0007-${"ab".repeat(32)}`, base: "base0", branch: "agent/smd-7-s" });
    updateRecord(runDir(zeroState, strange.run), (r) => { r.step = "lock"; });
    const strangeOut: string[] = [];
    const strangeRun = await zeroDrive({ out: strangeOut });
    const strangeAgainOut: string[] = [];
    await zeroDrive({ out: strangeAgainOut });
    const strangeSettled = readRecord(runDir(zeroState, strange.run)).outcome;
    rmSync(runDir(zeroState, strange.run), { recursive: true, force: true });
    await ok(() => {
      const text = strangeOut.join("\n");
      const own = text.search(/^step 0: run-strange-further-<a key> \(SMD-7[^\n]*, unclaimed\): /m);
      const beside = /^step 0: run-strange-further-<a key> \(SMD-7[^\n]*\): the run's machine doesn't take its record, which step 0 reads unclaimed: of the 2 event\(s\) the record implies, number 2 \(stepped\) came while the run was unclaimed: /m.exec(text);
      return own >= 0 && beside !== null && beside.index > own && strangeSettled === "no-op" && strangeRun.code === again.code && strangeRun.err === again.err;
    }, "a record the run's machine doesn't take: a line after step 0's own for it, with the event's place and name and the state, and step 0 settles it and the run's checks go on as they would have");
    await ok(() => { const text = strangeOut.join("\n") + strangeAgainOut.join("\n"); return !text.includes("ab".repeat(8)) && !/[\u001b\u0007]/.test(text); }, "the machine's line masks a key the run's name carries and one the ticket carries, each ending past where the line cuts it, with no part of either printed, and shows the ticket's words printable, as step 0's own lines do");
    await ok(() => /^step 0: no open run records\nstep 0: the fold beside it read \d+ record\(s\), 1 of them otherwise than step 0 does\nstep 0: run-strange-further-<a key> \(SMD-7[^\n]*\): the run's machine doesn't take its record, which step 0 reads finished: /m.test(strangeAgainOut.join("\n")), "the next tick reads it finished, and says the count and the machine's line again: a finished record is folded at every tick");
    // A record whose run's name carries the brain key: step 0's lines say it masked (cut 3c-2a review pass 3).
    const keyed = startRecord(zeroState, { run: `run-${"ab".repeat(32)}`, ticket: "SMD-8", base: "base0", branch: "agent/smd-8-x" });
    const keyedOut: string[] = [];
    await zeroDrive({ out: keyedOut });
    rmSync(runDir(zeroState, keyed.run), { recursive: true, force: true });
    const keyedText = keyedOut.join("\n");
    await ok(() => keyedText.includes("step 0:") && keyedText.includes("run-<a key>") && !keyedText.includes("ab".repeat(32)), "step 0's lines mask a key a record's run name carries");
    // An earlier run of this very ticket (review passes 1 to 4): read again after step 0, the run goes on while the
    // ticket is still open, labelled agent-ready, not for a person, and assigned and delegated to no one; a claim the
    // runner still keeps on it, or a hand-back an earlier run of it still owes, refuses it.
    const sameRec = (run: string) => startRecord(zeroState, { run, ticket: "SMD-9", base: "base0", branch: "agent/smd-9-fix-it" });
    sameRec("run-same-1");
    const sameOn = await zeroDrive();
    await ok(() => sameOn.code === 2 && sameOn.err.includes("no Anthropic key") && sameOn.sent.filter((u) => u === "https://api.linear.app/graphql").length > again.sent.filter((u) => u === "https://api.linear.app/graphql").length, "an earlier run of the same ticket that step 0 reported, the ticket read again still labelled agent-ready: the run goes on to its own checks");
    sameRec("run-same-2");
    const handed = await zeroDrive({ now: { state: { name: "Backlog", type: "backlog" }, labelIds: ["L-back"] } });
    await ok(() => handed.code === 2 && handed.err.includes("step 0 reported an earlier run of SMD-9") && handed.err.includes("it is labelled for a person") && !handed.sent.some((u) => u.endsWith("/v1/claims")) && !handed.err.includes("Anthropic key"), "the ticket read again handed back, labelled for a person: refused, nothing claimed (review pass 1)");
    sameRec("run-same-3");
    const closedNow = await zeroDrive({ now: { state: { name: "Done", type: "completed" }, labelIds: ["L-ready"] } });
    await ok(() => closedNow.code === 2 && closedNow.err.includes("it is Done now"), "the ticket read again closed: refused");
    sameRec("run-same-both");
    const bothLabels = await zeroDrive({ now: { state: { name: "Backlog", type: "backlog" }, labelIds: ["L-ready", "L-back"] } });
    await ok(() => bothLabels.code === 2 && bothLabels.err.includes("it is labelled for a person"), "the ticket read again still labelled agent-ready but also for a person: refused");
    // A finished earlier run whose leftover token step 0 deletes holds nothing: no read again (here it would fail), the
    // run goes on.
    const doneRec = sameRec("run-same-done");
    updateRecord(runDir(zeroState, doneRec.run), (r) => { r.outcome = "no-op"; r.endedAt = new Date().toISOString(); r.claimId = "claim-done"; r.claimEnd = "released"; });
    writeToken(claimsDir(runnerDir), { id: "claim-done", token: `wc_${"d".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 86400 });
    const doneRun = await zeroDrive({ now: "fail" });
    await ok(() => doneRun.code === 2 && doneRun.err.includes("no Anthropic key"), "a finished earlier run, its leftover token deleted by step 0: not read again, the run goes on (review pass 2)");
    sameRec("run-same-4");
    const unread = await zeroDrive({ now: "fail" });
    await ok(() => unread.code === 1 && unread.err.includes("couldn't be read again after it"), "the ticket can't be read again: no run this tick (exit 1)");
    // A claim the runner still keeps on the ticket: a published run's, held without GitHub, and one whose record can't be
    // read.
    const heldRec = sameRec("run-same-held");
    updateRecord(runDir(zeroState, heldRec.run), (r) => { r.step = "publish"; r.gate = PASSED_GATE; r.pr = 40; r.claimId = "claim-same"; });
    writeToken(claimsDir(runnerDir), { id: "claim-same", token: `wc_${"s".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 604800 });
    const heldRun = await zeroDrive();
    await ok(() => heldRun.code === 2 && heldRun.err.includes("is published and its draft PR open: the ticket is the runner's until the PR ends") && !heldRun.sent.some((u) => u.endsWith("/v1/claims")), "a published run's claim the runner still keeps on the ticket: refused, nothing claimed (review pass 2); since SMD-5000 PR 2a review pass 3 the approval check refuses it first, its PR open");
    writeFileSync(join(runDir(zeroState, heldRec.run), "record.json"), "torn");
    const tornRun = await zeroDrive();
    await ok(() => tornRun.code === 2 && tornRun.err.includes("run records can't say whether it ran SMD-9"), "and with that run's record unreadable, the ticket is refused before its token is read: a record that can't be read holds the approval check (SMD-5000 PR 2a)");
    rmSync(runDir(zeroState, heldRec.run), { recursive: true, force: true });
    rmSync(join(claimsDir(runnerDir), "claim-same.json"), { force: true });
    // An owed comment alone, its claim released: once a person has put the ticket back, it holds nothing.
    const commentRec = sameRec("run-same-comment");
    updateRecord(runDir(zeroState, commentRec.run), (r) => { r.outcome = "work-failure"; r.endedAt = new Date().toISOString(); r.claimId = "claim-gone"; r.claimEnd = "released"; r.owed = [{ kind: "comment", why: "c", at: "t" }]; });
    const commentRun = await zeroDrive();
    await ok(() => commentRun.code === 2 && commentRun.err.includes("no Anthropic key"), "an earlier run owing a comment alone, the ticket labelled agent-ready again: the run goes on (review pass 2)");
    rmSync(runDir(zeroState, commentRec.run), { recursive: true, force: true });
    // A hand-back whose write didn't land (its claim released): its move and relabel still owed hold the ticket, which the
    // next tick's step 0 would otherwise move under a new run (review pass 3).
    const owesRec = sameRec("run-same-owes");
    updateRecord(runDir(zeroState, owesRec.run), (r) => { r.outcome = "work-failure"; r.endedAt = new Date().toISOString(); r.claimId = "claim-gone2"; r.claimEnd = "released"; r.owed = [{ kind: "move", why: "m", at: "t", to: "Backlog" }, { kind: "label", why: "l", at: "t" }]; });
    const owesRun = await zeroDrive({ now: { state: { name: "In Progress", type: "started" }, labelIds: ["L-ready"] } });
    await ok(() => owesRun.code === 2 && owesRun.err.includes("still owes move, label") && !owesRun.sent.some((u) => u.endsWith("/v1/claims")), "an earlier run still owing its hand-back's move and relabel: refused, nothing claimed (review pass 3)");
    rmSync(runDir(zeroState, owesRec.run), { recursive: true, force: true });
    // A record that names its claim's token file, still there: still the runner's, so it holds the ticket; and any token
    // file that can't be read holds every run, whose claim it keeps being unknown.
    const keepRec = sameRec("run-same-keeps");
    updateRecord(runDir(zeroState, keepRec.run), (r) => { r.step = "publish"; r.gate = PASSED_GATE; r.pr = 42; r.claimId = "claim-odd"; });
    // Its token file names another ticket (a hand edit, a split): the record still keeps it, so it holds the ticket.
    writeToken(claimsDir(runnerDir), { id: "claim-odd", token: `wc_${"q".repeat(64)}`, ticket: "SMD-90", piece: null, lease_seconds: 86400 });
    const keepRun = await zeroDrive();
    rmSync(join(claimsDir(runnerDir), "claim-odd.json"), { force: true });
    rmSync(runDir(zeroState, keepRec.run), { recursive: true, force: true });
    await ok(() => keepRun.code === 2 && (keepRun.err.includes("still keeps its claim's token file") || keepRun.err.includes("is published and its draft PR open: the ticket is the runner's until the PR ends")), "an earlier run whose record names a claim token file still there: refused, whatever ticket the file names (review pass 3)");
    writeFileSync(join(claimsDir(runnerDir), "garbled.json"), "not json", { mode: 0o600 });
    const garbledRun = await zeroDrive();
    rmSync(join(claimsDir(runnerDir), "garbled.json"));
    await ok(() => garbledRun.code === 2 && garbledRun.err.includes("can't be read (garbled.json)") && garbledRun.err.includes(claimsDir(runnerDir)), "a claim token file that can't be read: no run goes on, whose claim it keeps being unknown (review pass 3)");
    // Another ticket's published run, held with its token: holds nothing of this one.
    const otherRec = startRecord(zeroState, { run: "run-other-held", ticket: "SMD-10", base: "base0", branch: "agent/smd-10-x" });
    updateRecord(runDir(zeroState, otherRec.run), (r) => { r.step = "publish"; r.gate = PASSED_GATE; r.pr = 43; r.claimId = "claim-o10"; });
    writeToken(claimsDir(runnerDir), { id: "claim-o10", token: `wc_${"t".repeat(64)}`, ticket: "SMD-10", piece: null, lease_seconds: 604800 });
    const otherRun = await zeroDrive();
    rmSync(join(claimsDir(runnerDir), "claim-o10.json"), { force: true });
    rmSync(runDir(zeroState, otherRec.run), { recursive: true, force: true });
    await ok(() => otherRun.code === 2 && otherRun.err.includes("no Anthropic key"), "another ticket's held run, its token kept: holds nothing of this ticket");
    // A published run, held without GitHub (no --publish here): its token refuses the ticket (review pass 3).
    const noGitHubRec = sameRec("run-same-merged");
    updateRecord(runDir(zeroState, noGitHubRec.run), (r) => { r.step = "publish"; r.gate = PASSED_GATE; r.pr = 41; r.claimId = "claim-m"; });
    writeToken(claimsDir(runnerDir), { id: "claim-m", token: `wc_${"m".repeat(64)}`, ticket: "SMD-9", piece: null, lease_seconds: 604800 });
    const noGitHubRun = await zeroDrive();
    await ok(() => noGitHubRun.code === 2 && (noGitHubRun.err.includes("still keeps a claim token on SMD-9") || noGitHubRun.err.includes("is published and its draft PR open: the ticket is the runner's until the PR ends")), "a published run held without GitHub: its token refuses the ticket");
    rmSync(join(claimsDir(runnerDir), "claim-m.json"));
    rmSync(runDir(zeroState, noGitHubRec.run), { recursive: true, force: true });
    // An earlier run whose claim someone else ended (its token gone, no outcome): step 0 settles it, and the ticket is
    // left this tick (review pass 3).
    const relRec = sameRec("run-same-released");
    updateRecord(runDir(zeroState, relRec.run), (r) => { r.claimId = "claim-ended"; });
    const relRun = await zeroDrive();
    await ok(() => relRun.code === 2 && relRun.err.includes("ended without the runner holding its claim's token (run-same-released)") && relRun.err.includes("this tick"), "an earlier run whose claim someone else ended, settled by step 0: the ticket is left this tick (review pass 3)");
    const relNext = await zeroDrive();
    await ok(() => relNext.code === 2 && relNext.err.includes("no Anthropic key"), "and the next --execute, with nothing open on it, goes on");
    // Assigned or delegated since: refused on the re-read (review passes 3, 4).
    sameRec("run-same-assigned");
    const assigned = await zeroDrive({ now: { state: { name: "Backlog", type: "backlog" }, labelIds: ["L-ready"], assignee: { id: "u", name: "Pat" } } });
    await ok(() => assigned.code === 2 && assigned.err.includes("assigned or delegated to someone now"), "the ticket read again assigned to someone: refused (review pass 3)");
    sameRec("run-same-delegated");
    const delegated = await zeroDrive({ now: { state: { name: "Backlog", type: "backlog" }, labelIds: ["L-ready"], delegate: { id: "a", name: "An agent" } } });
    await ok(() => delegated.code === 2 && delegated.err.includes("assigned or delegated to someone now"), "the ticket read again delegated to someone: refused (review pass 4)");
    // A session left by a run that died under an earlier pin is found by that pin's path, and ended.
    const oldPin = join(zeroState, "claude", "2.1.300");
    mkdirSync(join(zeroState, "claude"), { recursive: true, mode: 0o700 });
    writeFileSync(oldPin, "#!/bin/sh\n", { mode: 0o500 });
    startRecord(zeroState, { run: "run-old-pin", ticket: "SMD-8", base: "base0", branch: "agent/smd-8-x" });
    const signalled: [number, string | number][] = [];
    const termed = new Set<number>();
    const oldSession: ProcessDeps = {
      list: () => [{ pid: 700, ppid: 1, pgid: 700, command: `${oldPin} -p --settings ${join(zeroState, "runs")}/run-old-pin/record/settings.json` }],
      kill: (pid, sig) => { signalled.push([pid, sig]); if (sig === 0 && termed.has(pid)) throw new Error("ESRCH"); if (sig === "SIGTERM") termed.add(pid); },
      sleep: async () => {}, self: { pid: 1, pgid: 1 },
    };
    const pinOut: string[] = [];
    await zeroDrive({ out: pinOut, procs: oldSession });
    await ok(() => signalled.some(([pid, sig]) => pid === -700 && sig === "SIGTERM") && pinOut.join("\n").includes("leftover session"), "a session started under an earlier pinned copy is found and ended (review pass 1)");
    mkdirSync(join(zeroState, "claude", "not-a-copy"), { mode: 0o700 });
    await ok(() => { const c = stepZeroClaudes(zeroState, "/given/claude"); return c[0] === "/given/claude" && c.includes(oldPin) && c.length === 2 && stepZeroClaudes(join(pubRoot, "no-such-state"), "/g").join() === "/g" && stepZeroClaudes(zeroState, oldPin).filter((x) => x === oldPin).length === 1; }, "the paths step 0 looks for: this run's and every pinned copy, each once, a directory there none (review pass 1)");
    startRecord(zeroState, { run: "run-esc", ticket: "SMD-2\u001b]0;x\u0007\u202e", base: "base0", branch: "agent/smd-2-x" });
    const escOut: string[] = [];
    await zeroDrive({ out: escOut });
    await ok(() => escOut.join("\n").includes("run-esc") && !escOut.join("\n").includes("\u001b") && !escOut.join("\n").includes("\u0007") && !escOut.join("\n").includes("\u202e"), "step 0's lines are shown printable: a record's ticket can't reach the terminal raw (review pass 1)");
    // With --publish, step 0 reads a published run's PR on GitHub; without it, it doesn't.
    const pubRec = startRecord(zeroState, { run: "run-pub", ticket: "SMD-6", base: "base0", branch: "agent/smd-6-x" });
    updateRecord(runDir(zeroState, pubRec.run), (r) => { r.step = "publish"; r.gate = PASSED_GATE; r.pr = 31; r.claimId = "claim-pub"; });
    writeToken(claimsDir(runnerDir), { id: "claim-pub", token: `wc_${"p".repeat(64)}`, ticket: "SMD-6", piece: null, lease_seconds: 604800 });
    const noPub = await zeroDrive();
    const withPub = await zeroDrive({ argv: [...EXEC, "--publish"] });
    rmSync(join(claimsDir(runnerDir), "claim-pub.json"), { force: true });
    await ok(() => !noPub.sent.some((u) => u.includes("api.github.com")) && withPub.sent.some((u) => u.includes("api.github.com/repos/MHarris-SgyMd/OB1/pulls/31")), "with --publish, step 0 reads a published run's PR on GitHub; without it, not (review pass 1)");

    console.log("why a ticket is held after step 0, by what the runner keeps (heldAfterStepZero)");
    const heldState = join(pubRoot, "held-state");
    const heldRunner = join(pubRoot, "held-runner");
    mkdirSync(heldRunner, { recursive: true, mode: 0o700 });
    const zeroOf = (kind: string): Parameters<typeof heldAfterStepZero>[3] => ({ reports: [{ run: "run-r", ticket: "SMD-9", kind: kind as never, did: ["x"], owed: 0 }], unreadable: [], ended: [] });
    const nothingReported: Parameters<typeof heldAfterStepZero>[3] = { reports: [], unreadable: [], ended: [] };
    await ok(() => heldAfterStepZero(heldState, heldRunner, "SMD-9", nothingReported) === null, "nothing kept, nothing reported: not held");
    for (const kind of ["published", "publishing", "released"]) {
      await ok(() => (heldAfterStepZero(heldState, heldRunner, "SMD-9", zeroOf(kind)) ?? "").includes("this tick"), `an earlier run step 0 reported ${kind}: held this tick (review passes 3, 4)`);
    }
    await ok(() => heldAfterStepZero(heldState, heldRunner, "SMD-9", zeroOf("died")) === null && heldAfterStepZero(heldState, heldRunner, "SMD-10", zeroOf("published")) === null, "a died run's report is left to the ticket's read again; another ticket's report holds nothing");
    const capRec = startRecord(heldState, { run: "run-cap", ticket: "SMD-9", base: "b", branch: "agent/smd-9-x" });
    updateRecord(runDir(heldState, capRec.run), (r) => { r.outcome = "work-failure"; r.endedAt = new Date().toISOString(); r.owed = [{ kind: "capture" as never, why: "c", at: "t" }, { kind: "comment", why: "c", at: "t" }]; });
    await ok(() => heldAfterStepZero(heldState, heldRunner, "SMD-9", nothingReported) === null, "an owed step outside the four that hold (a comment, a kind step 0 doesn't retry) holds nothing (review pass 4)");
    writeToken(claimsDir(heldRunner), { id: "claim-h", token: `wc_${"h".repeat(64)}`, ticket: "SMD-11", piece: null, lease_seconds: 86400 });
    writeFileSync(join(claimsDir(heldRunner), "claim-h copy.json"), readFileSync(join(claimsDir(heldRunner), "claim-h.json")), { mode: 0o600 });
    await ok(() => (heldAfterStepZero(heldState, heldRunner, "SMD-9", nothingReported) ?? "").includes("claim-h copy.json"), "a token copied under another file name is said unreadable, by its name, not counted as a claim (review pass 4)");
    rmSync(join(claimsDir(heldRunner), "claim-h copy.json"));
    chmodSync(claimsDir(heldRunner), 0o000);
    const shut = heldAfterStepZero(heldState, heldRunner, "SMD-9", nothingReported);
    chmodSync(claimsDir(heldRunner), 0o700);
    await ok(() => process.getuid?.() === 0 || (shut ?? "").includes("the claims directory itself"), "a claims directory that can't be read holds every run (review pass 4)");

    console.log("what step 0 is handed (stepZeroDeps)");
    const zeroBase = { state: "/s", runnerDir: "/r", claude: "/c", fetch: (async () => json({}, 500)) as unknown as typeof fetch, brainKey: "ab".repeat(32), cfg: full, gql: readsGql, readyLabelId: "L-ready", handedBackLabelId: "L-back", processes: NO_PROCS };
    const plainZero = stepZeroDeps(zeroBase);
    await ok(() => plainZero.github === undefined && plainZero.publish === undefined && plainZero.claude === "/c" && plainZero.processes === NO_PROCS && plainZero.readyLabelId === "L-ready" && plainZero.handedBackLabelId === "L-back" && plainZero.state === "/s" && plainZero.runnerDir === "/r", "without a publish: no GitHub and no publish wiring, so a published or publishing run is held");
    const zeroAsked: { url: string; auth: string | null }[] = [];
    const zeroFetch = (async (u: string, init?: RequestInit) => { zeroAsked.push({ url: u, auth: new Headers(init?.headers).get("authorization") }); return json({ message: "no" }, 500); }) as unknown as typeof fetch;
    const pubZero = stepZeroDeps({ ...zeroBase, fetch: zeroFetch, publish: { setup: { app, pem }, live: lp, githubToken: `ghp_${"t".repeat(36)}`, bareRepo: "/nonexistent/repo.git", home: "/nonexistent/home" } });
    await ok(() => pubZero.publish === lp && pubZero.github !== undefined && ["pr", "prsFrom", "basedOn", "changesRequested", "ci", "deleteBranch"].every((k) => typeof (pubZero.github as Record<string, unknown>)[k] === "function"), "with a publish: GitHub's reads and the branch deletion, and the publish's own wiring for an owed publish's retry");
    await ok(async () => { const r = await pubZero.github!.pr(7, BRANCH); return !r.ok && zeroAsked.length === 1 && zeroAsked[0].url.includes("/repos/MHarris-SgyMd/OB1/pulls/7") && (zeroAsked[0].auth ?? "").includes("t".repeat(36)); }, "its reads are prReads', over the fetch it is given, with the read token");
    await ok(async () => { const r = await pubZero.github!.deleteBranch(BRANCH, "abc"); return !r.ok && r.detail.includes("full commit id") && zeroAsked.length === 1; }, "its deletion is the App's (appClient), which refuses a commit that isn't a full id before any request");
    await ok(async () => {
      const reads = pubZero.reportReads;
      if (plainZero.reportReads !== undefined || reads === undefined || reads.pr !== pubZero.github!.pr || "deleteBranch" in reads) return false;
      const r = await reads.commits(7);
      return !r.ok && zeroAsked.length === 2 && zeroAsked[1].url.includes("/repos/MHarris-SgyMd/OB1/pulls/7/commits") && (zeroAsked[1].auth ?? "").includes("t".repeat(36)) && typeof reads.ciFirst === "function";
    }, "with a publish: the reads a run's kept report makes (the PR, its commits, CI's first go) are the same prReads, with no write among them; without one, none (SMD-4091 PR 2)");

    const told = liveDepsFor({ fetch: zeroBase.fetch, gql: readsGql, brainKey: "ab".repeat(32), runnerDir: "/r", readyLabelId: "L-ready", handedBackLabelId: "L-back", run: (async () => { throw new Error("no run in the self-check"); }) as never });
    await ok(() => told.stepZero === true && told.publish === undefined && told.runnerDir === "/r", "the live run --execute starts is told step 0 runs, so an owed publish is left owed for it");

    console.log("--plan's view of step 0 (openRunLines, read-only)");
    const viewState = join(pubRoot, "view-state");
    const viewRunner = join(pubRoot, "view-runner");
    mkdirSync(viewRunner, { recursive: true, mode: 0o700 });
    await ok(() => openRunLines(viewState, viewRunner)[0].includes("no run records yet"), "no runs directory: no records yet");
    const held = startRecord(viewState, { run: "run-held", ticket: "SMD-3", base: "b", branch: "agent/smd-3-x" });
    updateRecord(runDir(viewState, held.run), (r) => { r.claimId = "claim-v"; });
    writeToken(claimsDir(viewRunner), { id: "claim-v", token: `wc_${"c".repeat(64)}`, ticket: "SMD-3", piece: null, lease_seconds: 86400 });
    const done = startRecord(viewState, { run: "run-done", ticket: "SMD-4", base: "b", branch: "agent/smd-4-x" });
    updateRecord(runDir(viewState, done.run), (r) => { r.outcome = "no-op"; r.endedAt = new Date().toISOString(); });
    mkdirSync(join(viewState, "runs", "run-odd"), { recursive: true });
    writeFileSync(join(viewState, "runs", "run-odd", "record.json"), "not json");
    writeToken(claimsDir(viewRunner), { id: "claim-o", token: `wc_${"o".repeat(64)}`, ticket: "SMD-5", piece: null, lease_seconds: 86400 });
    const view = openRunLines(viewState, viewRunner).join("\n");
    const before = readFileSync(join(viewState, "runs", held.run, "record.json"), "utf8");
    await ok(() => view.includes("3 open run record(s) or token(s)") && view.includes("run-held (SMD-3, died)") && view.includes("run-odd (can't be read)") && !view.includes("run-done"), "the open records, each by run, ticket and kind; a finished one left out; one that can't be read said so");
    await ok(() => view.indexOf("run-odd") < view.indexOf("run-held") && view.includes("a claim token no record names (SMD-5, claim claim-o; held: step 0 releases none while a record can't be read)") && !view.includes("claim-v"), "what can't be read first, and a claim token no record names, held while a record can't be read, as step 0 holds it (review passes 1, 2)");
    rmSync(join(viewState, "runs", "run-odd"), { recursive: true, force: true });
    const shaped = startRecord(viewState, { run: "run-shape", ticket: "SMD-2", base: "b", branch: "agent/smd-2-x" });
    updateRecord(runDir(viewState, shaped.run), (r) => { (r as { step: string }).step = "a newer runner's step"; });
    writeFileSync(join(claimsDir(viewRunner), "bad.json"), "not json", { mode: 0o600 });
    const shapeView = openRunLines(viewState, viewRunner).join("\n");
    rmSync(join(claimsDir(viewRunner), "bad.json"));
    await ok(() => shapeView.includes("run-shape (its record can't be read)") && shapeView.includes("(a claim token that can't be read: --execute refuses every run while it is there)") && shapeView.includes("claim claim-o; held"), "a record of a shape step 0 doesn't take is said unreadable, as step 0 says it; a token file that can't be read is said, and that --execute refuses every run while it is there (review passes 2, 4)");
    rmSync(join(viewState, "runs", shaped.run), { recursive: true, force: true });
    writeFileSync(join(claimsDir(viewRunner), "bad2.json"), "not json", { mode: 0o600 });
    const readView = openRunLines(viewState, viewRunner).join("\n");
    rmSync(join(claimsDir(viewRunner), "bad2.json"));
    await ok(() => readView.includes("a claim token no record names (SMD-5, claim claim-o)") && !readView.includes("held:") && readView.includes("(a claim token that can't be read:"), "once every record reads, the orphan token is one step 0 releases, a token file that can't be read beside it not holding that release (review pass 3)");
    const leftRec = startRecord(viewState, { run: "run-left", ticket: "SMD-12", base: "b", branch: "agent/smd-12-x" });
    updateRecord(runDir(viewState, leftRec.run), (r) => { r.outcome = "no-op"; r.endedAt = new Date().toISOString(); r.claimId = "claim-left"; r.claimEnd = "released"; });
    writeToken(claimsDir(viewRunner), { id: "claim-left", token: `wc_${"l".repeat(64)}`, ticket: "SMD-12", piece: null, lease_seconds: 86400 });
    const leftoverView = openRunLines(viewState, viewRunner).join("\n");
    rmSync(join(claimsDir(viewRunner), "claim-left.json"));
    rmSync(runDir(viewState, leftRec.run), { recursive: true, force: true });
    await ok(() => leftoverView.includes("run-left (SMD-12, finished, its leftover claim token for step 0 to delete)"), "a finished record whose claim's token is left: listed, as step 0 deletes it (review pass 4)");
    console.log("--states: every run on disk as step 0 reads it and as the run's machine does (SMD-5374 PR 2)");
    {
      // The records --plan's view left: run-held, which names a claim, and run-done, finished. The claim's token is
      // put under this drive's own runner directory first for the token path the look reads, then taken away.
      writeToken(claimsDir(runnerDir), { id: "claim-v", token: `wc_${"c".repeat(64)}`, ticket: "SMD-3", piece: null, lease_seconds: 86400 });
      const statesDrive = (o: Parameters<typeof liveDrive>[0] = {}) => liveDrive({ argv: ["--states"], stateDir: viewState, out: [], ...o });
      // The state directory and the runner's own, and everything under them: each name with its size, its times, its
      // inode and its mode, so a file made, a record written back with the same bytes, a mode changed, or something
      // made in either directory and removed again (the directory's own times) shows.
      const under = (dir: string): string => [".", ...(readdirSync(dir, { recursive: true }) as string[]).sort()].map((n) => { const st = lstatSync(join(dir, n)); return `${n} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino} ${st.mode}`; }).join("\n");
      const bytes = (): string => `${under(viewState)}\n--\n${under(runnerDir)}`;
      const was = bytes();
      const lookOut: string[] = [];
      const look = await statesDrive({ out: lookOut });
      const lookText = lookOut.join("\n");
      await ok(() => look.code === 0 && look.err === "" && lookText.includes("  run-done (SMD-4): step 0 reads it finished, the run's machine finished") && lookText.includes("  run-held (SMD-3): step 0 reads it died, the run's machine running") && lookText.indexOf("  run-held") < lookText.indexOf("  run-done") && lookText.includes("2 run record(s), by step 0's reading: 1 died, 1 finished.") && lookText.includes("The run's machine reads each of them as step 0 does."), `each run on disk by its run, its ticket, step 0's kind and the machine's state, finished ones too, the newest first as step 0 lists them, then the counts; exit 0 (${lookText.slice(0, 300)})`);
      await ok(() => look.sent.length === 0 && look.spawned.length === 0 && bytes() === was && lookText.endsWith("no key was read, no request made, no lock taken and nothing written."), "read-only: no request, nothing started, and nothing under the state directory or the runner's own made, written or changed (each file's size, times, inode and mode as they were), and it says so");
      // What it printed is waited for, once, after the list is out and before it returns.
      const waited: string[] = [];
      const waitOut: string[] = [];
      // The stand-in is done a turn later, so the look that only calls it, and doesn't wait, returns before it is.
      const waitLook = await statesDrive({ out: waitOut, outDone: async () => { await new Promise((later) => setTimeout(later, 5)); waited.push(`${waitOut.length} out`); } });
      await ok(() => waitLook.code === 0 && waited.join() === "1 out", "the look waits for what it printed to leave, once, after the list is out, and returns only when that is done (review passes 1 and 2)");
      rmSync(join(claimsDir(runnerDir), "claim-v.json"));
      const goneOut: string[] = [];
      await statesDrive({ out: goneOut });
      await ok(() => goneOut.join("\n").includes("  run-held (SMD-3): step 0 reads it released, the run's machine released"), "the token path is looked at as step 0 looks at it: with the token gone, both read the same record released");
      const withTicket = await statesDrive({ argv: ["--states", "--ticket", "SMD-9"] });
      const withRun = await statesDrive({ argv: ["--states", "--execute", ...PINNED] });
      await ok(() => withTicket.code === 2 && withTicket.err.includes("--states takes no other option (--ticket given)") && withRun.code === 2 && withRun.err.includes("--states takes no other option") && withRun.sent.length === 0, "with a ticket, or a run's options: refused, nothing read");
      let asked = 0;
      const counted: Io["loadMachine"] = async () => { asked++; return { ok: false, problem: "counted (a stand-in)" }; };
      const risky = await statesDrive({ env: { NODE_OPTIONS: "--require ./x.js" }, loadMachine: counted });
      await ok(() => risky.code === 2 && asked === 0 && risky.err.includes("the environment sets NODE_OPTIONS: unset it for --states"), "a risky environment: refused before the machine's package is asked for");
      const unflagged = await statesDrive({ execArgv: [], loadMachine: counted });
      await ok(() => unflagged.code === 2 && asked === 0 && unflagged.err.includes(startFlagsProblem([]) ?? "no problem said"), "started without the runner's flags: refused as every other start is, the machine not asked for");
      const onlyOdd = join(pubRoot, "only-odd-state");
      mkdirSync(join(onlyOdd, "runs", "run-odd"), { recursive: true });
      writeFileSync(join(onlyOdd, "runs", "run-odd", "record.json"), "not json");
      const oddOut: string[] = [];
      const oddLook = await statesDrive({ out: oddOut, stateDir: onlyOdd });
      await ok(() => oddLook.code === 1 && oddOut.join("\n").includes("  UNREAD — run-odd: its record can't be opened, or holds no record\nNo run record was read.\n1 record(s) couldn't be read"), "a runs directory with nothing that reads: no run record was read, said, exit 1");
      const unloadedLookOut: string[] = [];
      const unloadedLook = await statesDrive({ out: unloadedLookOut, loadMachine: async () => ({ ok: false, problem: "its packages don't hold (a stand-in)" }) });
      await ok(() => unloadedLook.code === 1 && unloadedLookOut.length === 0 && unloadedLook.err.includes("the run's machine can't be loaded, so there is nothing to hold step 0's reading to: its packages don't hold (a stand-in)"), "a machine that can't be loaded: exit 1, said, and no record listed as read alike");
      // A step no run writes, and two records that can't be read: one that holds no record, one of no runner's shape.
      const strangeLook = startRecord(viewState, { run: "run-strange", ticket: "SMD-2\u001b]0;x\u0007", base: "b", branch: "agent/smd-2-x" });
      updateRecord(runDir(viewState, strangeLook.run), (r) => { r.step = "lock"; });
      const differOnly = await statesDrive();
      await ok(() => differOnly.code === 1, "a record the machine doesn't take, and every record read: exit 1 for the difference alone");
      mkdirSync(join(viewState, "runs", "run-odd"), { recursive: true });
      writeFileSync(join(viewState, "runs", "run-odd", "record.json"), "not json");
      const shapedLook = startRecord(viewState, { run: "run-shape", ticket: "SMD-2", base: "b", branch: "agent/smd-2-x" });
      updateRecord(runDir(viewState, shapedLook.run), (r) => { (r as { step: string }).step = "a newer runner's step"; });
      const differOut: string[] = [];
      const differ = await statesDrive({ out: differOut });
      const differText = differOut.join("\n");
      await ok(() => differ.code === 1 && /\n {2}NO — run-strange \(SMD-2[^\n\u001b\u0007]*\): the run's machine doesn't take its record, which step 0 reads unclaimed: /.test(`\n${differText}`) && differText.includes("The run's machine reads 1 of them otherwise than step 0 does, each marked NO above, and 2 as step 0 does.") && !/[\u001b\u0007]/.test(differText), `a record the machine doesn't take: marked NO with the difference, counted, exit 1, a record's words shown printable (${differText.slice(0, 300)})`);
      await ok(() => differText.includes("  UNREAD — run-odd: its record can't be opened, or holds no record\n") && differText.includes("  UNREAD — run-shape: it isn't a record the runner writes\n") && differText.includes("\n2 record(s) couldn't be read, each marked UNREAD above, and are in no count: this look is of fewer runs than are on disk.\n") && !differText.includes("  run-shape") && differText.includes("3 run record(s), by step 0's reading: 1 finished, 1 released, 1 unclaimed."), "a record that holds no record, and one of a shape step 0 doesn't take, are each marked UNREAD with why, and are in no count");
      // A stand-in machine that reads every record finished: the state it gives is said beside step 0's kind.
      const otherOut: string[] = [];
      const other = await statesDrive({ out: otherOut, loadMachine: async () => ({ ok: true, module: { project: () => ({ ok: true, state: { name: "finished", step: "work", outcome: "no-op", claim: null, token: "none", claimEnd: null, claimLost: false, pr: null, prEnd: null, owed: [], gate: null, workerSession: false, rework: null } }) } }) });
      await ok(() => other.code === 1 && otherOut.join("\n").includes("  NO — run-held (SMD-3): the run's machine reads its record otherwise: finished, which is step 0's finished, where step 0 reads it released"), "a machine that gives a state of another kind: marked NO, with the state and both kinds");
      rmSync(runDir(viewState, strangeLook.run), { recursive: true, force: true });
      rmSync(runDir(viewState, shapedLook.run), { recursive: true, force: true });
      // A record unread and no difference: the exit says the look is of fewer runs than are on disk (review pass 1:
      // it was 0, with "reads each of them as step 0 does").
      const unreadOut: string[] = [];
      const unreadOnly = await statesDrive({ out: unreadOut });
      await ok(() => unreadOnly.code === 1 && unreadOut.join("\n").includes("The run's machine reads each of them as step 0 does.\n1 record(s) couldn't be read, each marked UNREAD above"), "a record that can't be read and no difference: exit 1, never a 0 for a look that missed a run");
      rmSync(join(viewState, "runs", "run-odd"), { recursive: true, force: true });
      // A record `classify` throws on (settled, its claim held, no PR, a null among what it owes): marked UNREAD with
      // the error's words, and the records beside it listed all the same (review pass 1: it ended the whole look).
      const thrower = startRecord(viewState, { run: "run-thrower", ticket: "SMD-13", base: "b", branch: "agent/smd-13-x" });
      updateRecord(runDir(viewState, thrower.run), (r) => { r.step = "gate"; r.outcome = "work-failure"; r.endedAt = "t"; r.claimId = "claim-thrower"; (r as { owed: unknown[] }).owed = [null]; });
      writeToken(claimsDir(runnerDir), { id: "claim-thrower", token: `wc_${"t".repeat(64)}`, ticket: "SMD-13", piece: null, lease_seconds: 86400 });
      const throwerOut: string[] = [];
      const throwerLook = await statesDrive({ out: throwerOut });
      rmSync(join(claimsDir(runnerDir), "claim-thrower.json"));
      rmSync(runDir(viewState, thrower.run), { recursive: true, force: true });
      await ok(() => { const text = throwerOut.join("\n"); return throwerLook.code === 1 && /\n {2}UNREAD — run-thrower: [^\n]+\n/.test(`\n${text}`) && text.includes("  run-done (SMD-4): step 0 reads it finished, the run's machine finished") && text.includes("  run-held (SMD-3): step 0 reads it released, the run's machine released") && text.includes("2 run record(s), by step 0's reading: 1 finished, 1 released."); }, "a record step 0's reading throws on: marked UNREAD with the error's words, the others listed, exit 1");
      // A runs directory that is there and can't be read as one (a file at its path, so the case is root's too).
      const fileState = join(pubRoot, "runs-is-a-file-state");
      mkdirSync(fileState, { recursive: true });
      writeFileSync(join(fileState, "runs"), "no directory");
      const fileOut: string[] = [];
      const fileLook = await statesDrive({ out: fileOut, stateDir: fileState });
      await ok(() => fileLook.code === 1 && fileOut.join("\n") === "what is at the runs directory's path can't be read as a directory, so no run record was read", "a runs directory that is there and can't be read: said, exit 1, never taken for no records yet");
      // The state directory itself a file: the look at the runs directory's path fails, and not for its absence.
      writeFileSync(join(pubRoot, "state-is-a-file"), "no directory");
      const underFileOut: string[] = [];
      const underFile = await statesDrive({ out: underFileOut, stateDir: join(pubRoot, "state-is-a-file") });
      await ok(() => underFile.code === 1 && underFileOut.join("\n") === "what is at the runs directory's path can't be read as a directory, so no run record was read", "a runs directory's path that can't be looked at for another cause than its absence: said the same, exit 1 (review pass 2)");
      // A link to nothing at the runs directory's path: there, and no directory.
      const linkState = join(pubRoot, "runs-is-a-link-state");
      mkdirSync(linkState, { recursive: true });
      symlinkSync(join(pubRoot, "nowhere-at-all"), join(linkState, "runs"));
      const linkOut: string[] = [];
      const linkLook = await statesDrive({ out: linkOut, stateDir: linkState });
      await ok(() => linkLook.code === 1 && linkOut.join("\n") === "what is at the runs directory's path can't be read as a directory, so no run record was read", "a link to nothing at the runs directory's path: said the same, exit 1, the link itself looked at (review pass 2)");
      // Names that hold a character a terminal acts on, on each kind of line: a record read, one of no runner's
      // shape, and one that holds no record. Each is shown printable.
      const ESC_NAME = "\u001b]0;x\u0007";
      const escState = join(pubRoot, "esc-state");
      const escFine = startRecord(escState, { run: `run-fine${ESC_NAME}`, ticket: "SMD-2", base: "b", branch: "agent/smd-2-x" });
      updateRecord(runDir(escState, escFine.run), (r) => { r.outcome = "no-op"; r.endedAt = "t"; });
      const escShape = startRecord(escState, { run: `run-shape${ESC_NAME}`, ticket: "SMD-2", base: "b", branch: "agent/smd-2-x" });
      updateRecord(runDir(escState, escShape.run), (r) => { (r as { step: string }).step = "a newer runner's step"; });
      mkdirSync(join(escState, "runs", `run-odd${ESC_NAME}`), { recursive: true });
      writeFileSync(join(escState, "runs", `run-odd${ESC_NAME}`, "record.json"), "not json");
      const escLong = startRecord(escState, { run: `run-long${"x".repeat(70)}`, ticket: `SMD-${"9".repeat(30)}`, base: "b", branch: "agent/smd-2-x" });
      updateRecord(runDir(escState, escLong.run), (r) => { r.outcome = "no-op"; r.endedAt = "t"; });
      const escOut: string[] = [];
      await statesDrive({ out: escOut, stateDir: escState });
      await ok(() => { const text = escOut.join("\n"); return text.includes("  run-long") && !text.includes("x".repeat(70)) && !text.includes("9".repeat(30)); }, "a very long name and a very long ticket are cut on the look's line");
      await ok(() => { const text = escOut.join("\n"); return !/[\u001b\u0007]/.test(text) && /\n {2}run-fine[^\n]* \(SMD-2\): step 0 reads it finished/.test(`\n${text}`) && /\n {2}UNREAD — run-shape[^\n]*: it isn't a record the runner writes\n/.test(`\n${text}`) && /\n {2}UNREAD — run-odd[^\n]*: its record can't be opened, or holds no record\n/.test(`\n${text}`); }, "a run's name with a character a terminal acts on is shown printable on each kind of line: a record read, one of no runner's shape, one that holds no record (review pass 2)");
      // The real start waits for the look's output: a script starts `main` with the real process's own Io
      // (`processIo`), on directories made here, through a shell's pipe, as a person's `| grep` is. Into the pipes
      // Bun.spawnSync itself makes nothing was lost with no wait at all (measured, review pass 1), so a row read that
      // way would hold nothing. 1,500 records that hold no record make a list of some 250,000 bytes: without the
      // wait it is cut at 131,072 on the Mac, its last lines lost.
      const endDir = mkdtempSync(join(tmpdir(), "obr-out-"));
      try {
        for (let i = 0; i < 1500; i++) {
          const dir = join(endDir, "state", "runs", `run-${String(i).padStart(4, "0")}-${"n".repeat(90)}`);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "record.json"), "no record");
        }
        mkdirSync(join(endDir, "runner"), { mode: 0o700 });
        writeFileSync(join(endDir, "look.ts"), [`import { main, processIo } from ${JSON.stringify(join(import.meta.dir, "live-run.ts"))};`, "// Never without its two directories: with no state directory given, main reads the runner's own.", 'if (process.argv.length !== 4) process.exit(64);', 'process.exit(await main({ ...processIo(), argv: ["--states"], env: {}, stateDir: process.argv[2], runnerDir: process.argv[3] }));'].join("\n"));
        const piped = Bun.spawnSync(["/bin/sh", "-c", '"$0" "$@" | /bin/cat', process.execPath, ...START_FLAGS, join(endDir, "look.ts"), join(endDir, "state"), join(endDir, "runner")], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
        const got = piped.stdout.toString();
        await ok(() => !piped.exitedDueToTimeout && got.length > 200000 && got.includes("\n1500 record(s) couldn't be read, each marked UNREAD above") && got.endsWith("no lock taken and nothing written.\n"), `the real start waits for the look's output and returns: a list of ${got.length} characters through a shell's pipe arrives whole, its last line among it (it ends ${JSON.stringify(got.slice(-60))}${piped.exitedDueToTimeout ? ", ended at the row's limit of 120 s" : ""}: ${piped.stderr.toString().slice(0, 200)})`);
      } finally {
        rmSync(endDir, { recursive: true, force: true });
      }
      const noneOut: string[] = [];
      const none = await statesDrive({ out: noneOut, stateDir: join(pubRoot, "no-runs-state") });
      await ok(() => none.code === 0 && noneOut.join("\n") === "no run records yet: there is no runs directory", "no runs directory: no records yet, exit 0");
    }
    const noRuns = openRunLines(join(pubRoot, "no-runs-state"), viewRunner).join("\n");
    await ok(() => noRuns.includes("claim claim-o; held: step 0 releases none while there is no runs directory"), "with no runs directory, a token is listed as held, as step 0 holds it (review pass 2)");
    await ok(() => readFileSync(join(viewState, "runs", held.run, "record.json"), "utf8") === before && readRecord(runDir(viewState, held.run)).outcome === null, "and nothing written");

    {
      console.log("the execute path's pieces, shared with the tick (cut 3c-2a)");
      // A runner directory of these cases' own (0700, keys and config 0600), so no other case's files reach them.
      const sharedRunner = join(pubRoot, "shared-runner");
      const sharedBrainKey = "cd".repeat(32);
      const sharedLinearKey = `lin_api_${"s".repeat(40)}`;
      mkdirSync(sharedRunner, { mode: 0o700 });
      writeFileSync(join(sharedRunner, "brain.key"), `${sharedBrainKey}\n`, { mode: 0o600 });
      writeFileSync(join(sharedRunner, "linear.key"), `${sharedLinearKey}\n`, { mode: 0o600 });
      const sharedConfig = (extra: Record<string, unknown>): void => writeFileSync(join(sharedRunner, "config.json"), JSON.stringify({ initiative: "I", maintainerLinearId: MAINTAINER, mainCheckout: "/nonexistent", restUrl: "http://127.0.0.1:1/api", ...extra }), { mode: 0o600 });
      const noFetch = async (): Promise<Response> => { throw new Error("no network in the self-check"); };
      // loadRunner on that directory, with no network.
      const load = (publishing: boolean, env: Io["env"] = {}) => loadRunner({ env, runnerDir: sharedRunner, fetch: noFetch }, publishing);
      sharedConfig({});
      const loadedOk = load(false);
      await ok(() => loadedOk.ok && loadedOk.loaded.cfg.restUrl === "http://127.0.0.1:1/api" && loadedOk.loaded.brainKey === sharedBrainKey && loadedOk.loaded.githubToken === null && loadedOk.loaded.setup === null, "loadRunner: the config and keys read, no read token and no App when not publishing");
      await ok(() => loadedOk.ok && !loadedOk.loaded.mask(`key ${sharedBrainKey}`).includes(sharedBrainKey) && !loadedOk.loaded.mask(`key ${sharedLinearKey}`).includes(sharedLinearKey), "its mask hides the brain key's value and the Linear key's");
      const risky = load(false, { HTTPS_PROXY: "http://evil" });
      await ok(() => !risky.ok && risky.problem.includes("the environment sets HTTPS_PROXY"), "loadRunner refuses a risky environment, naming the variable");
      await ok(() => loadedOk.ok && isDefaultLimits(loadedOk.loaded.cfg.limits) && runLimitsOf(loadedOk.loaded.cfg.limits).workerBudgetUsd === RUN_LIMITS.workerBudgetUsd && runLimitsOf(loadedOk.loaded.cfg.limits).reviewBudgetUsd === RUN_LIMITS.reviewBudgetUsd, "loadRunner: a config with no limits keeps today's, and a run's budgets are RUN_LIMITS' (SMD-4963)");
      sharedConfig({ limits: { workerUsd: 20, reviewUsd: 5, runsPerDay: 6, usdPerDay: 60 } });
      const raised = load(false);
      await ok(() => raised.ok && raised.loaded.cfg.limits.runsPerDay === 6 && raised.loaded.cfg.limits.usdPerDay === 60 && runLimitsOf(raised.loaded.cfg.limits).workerBudgetUsd === 20 && runLimitsOf(raised.loaded.cfg.limits).reviewBudgetUsd === 5, "and one with limits sets a run's budgets and the day's caps to its own (SMD-4963)");
      if (raised.ok) {
        const input = runInputFor({ state: "/s", ticket: { identifier: "SMD-9", title: "Fix it" } as unknown as Parameters<typeof runInputFor>[0]["ticket"], base: "b", bareRepo: "/r", bot: { name: "Bot", email: "b@x" }, cfg: raised.loaded.cfg, deps: {} as unknown as Parameters<typeof runInputFor>[0]["deps"], runner: { commit: null, pinned: "2.1.329" } });
        const on = runInputFor({ state: "/s", ticket: { identifier: "SMD-9", title: "Fix it" } as unknown as Parameters<typeof runInputFor>[0]["ticket"], base: "b", bareRepo: "/r", bot: { name: "Bot", email: "b@x" }, cfg: raised.loaded.cfg, deps: {} as unknown as Parameters<typeof runInputFor>[0]["deps"], runner: { commit: "e".repeat(40), pinned: "2.1.329" } });
        await ok(() => on.runner?.commit === "e".repeat(40) && on.runner?.pinned === "2.1.329" && input.runner?.commit === null && input.runner?.pinned === "2.1.329", "what runTaken hands liveRun carries the install's commit and the pinned version for the record, an unread commit as null (SMD-5250)");
        await ok(() => input.limits.workerBudgetUsd === 20 && input.limits.reviewBudgetUsd === 5 && input.limits.resumeMinUsd === RUN_LIMITS.resumeMinUsd && input.limits.workerMs === RUN_LIMITS.workerMs, "what runTaken hands liveRun carries the config's budgets, $20 and $5, and RUN_LIMITS' other limits (SMD-4963)");
      }
      sharedConfig({ limits: { workerUsd: 0.5 } });
      const tooLow = load(false);
      await ok(() => !tooLow.ok && tooLow.problem.includes("config.json") && tooLow.problem.includes("limits.workerUsd"), "a bad limit refuses the config, naming the setting (SMD-4963)");
      sharedConfig({ limits: { workerUsd: 30, reviewUsd: 11 } });
      const overDay = load(false);
      await ok(() => !overDay.ok && overDay.problem.includes("no run could ever start"), "and so do ceilings over the day's dollars");
      sharedConfig({ restUrl: null });
      const noRest = load(false);
      await ok(() => !noRest.ok && noRest.problem.includes("config has no restUrl"), "and a config with no restUrl");
      sharedConfig({});
      const noApp = load(true);
      await ok(() => !noApp.ok && noApp.problem.includes("names none"), "and, publishing, a config that names no App");
      chmodSync(sharedRunner, 0o755);
      const openDir = load(false);
      chmodSync(sharedRunner, 0o700);
      await ok(() => !openDir.ok && openDir.problem.includes("must be its owner's alone"), "and a runner directory others can read");
      const inits: (RequestInit | undefined)[] = [];
      const recording = loadRunner({ env: {}, runnerDir: sharedRunner, fetch: async (_u: string, init?: RequestInit) => { inits.push(init); return new Response("{}"); } }, false);
      if (recording.ok) await recording.loaded.safeFetch("https://example.invalid/x");
      await ok(() => inits.length === 1 && inits[0]?.redirect === "manual", "its fetch follows no redirect, which would carry a key wherever it points (review pass 2)");

      if (loadedOk.ok) {
        const board: Board = { readyLabelId: "L-ready", handedBackLabelId: "L-back", initiativeId: "i", tickets: [{ identifier: "SMD-9", title: "Fix it", labelIds: [], titleSha256: sha256Text("Fix it"), descriptionSha256: sha256Text("") } as unknown as Ticket, { identifier: "SMD-10", title: "Fix it", labelIds: [], titleSha256: sha256Text("Fix it"), descriptionSha256: sha256Text("") } as unknown as Ticket] };
        // SMD-10 approved by an operator, of its text as the board read it; SMD-9 not (SMD-5000 PR 2a).
        const approvalOf10: TicketApproval = { id: "ap-10", seq: 1, ticket: "SMD-10", titleSha256: sha256Text("Fix it"), descriptionSha256: sha256Text(""), linearUpdatedAt: null, policy: "pilot", reasons: null, decider: { name: "maintainer-operator", agentId: "op", kind: "operator" }, approvedAt: "2026-11-01T00:00:00.000Z", live: true, notLive: null, matchesCopy: null };
        const approvals: ApprovalFacts = { read: { ownAgentId: "runner", tickets: ["SMD-10"], of: (id) => (id === "SMD-10" ? [approvalOf10] : []) }, lastRun: () => null };
        // takeTicket's arguments over the plain load, and a Linear that answers one issue.
        const plainWith = (gql: Gql) => ({ loaded: { ...loadedOk.loaded, gql }, board, approvals, makeGitRun: null });
        const ticketGql = (identifier: string, title = "Fix it", description = "ok"): Gql => stubGql({ identifier, title, description });
        const absent = await takeTicket(plainWith(stubGql(null)), "SMD-77", "execute");
        await ok(() => !absent.ok && absent.code === 2 && absent.message.includes("is not on the board"), "takeTicket: a ticket not on the board is refused, code 2");
        const unapproved = await takeTicket(plainWith(ticketGql("SMD-9")), "SMD-9", "execute");
        await ok(() => !unapproved.ok && unapproved.code === 2 && unapproved.message.includes("SMD-9 has no approval the runner counts") && unapproved.message.includes("no approval in the brain"), "to execute, one with no approval the runner counts is refused, code 2, saying why (SMD-5000 PR 2a)");
        const planned = await takeTicket(plainWith(ticketGql("SMD-9")), "SMD-9", "plan");
        await ok(() => planned.ok && planned.taken.approved.approval === null && planned.taken.approved.reasons.join().includes("no approval in the brain") && planned.taken.branch === "agent/smd-9-fix-it", "to plan, it is taken all the same, said not approved, and why");
        const unreadApprovals = await takeTicket({ ...plainWith(ticketGql("SMD-10")), approvals: { read: { unreadable: "no route" }, lastRun: () => null } }, "SMD-10", "execute");
        await ok(() => !unreadApprovals.ok && unreadApprovals.code === 1 && unreadApprovals.scope === "run" && unreadApprovals.message.includes("the approvals can't be read: no route"), "approvals that can't be read refuse an execute as a read that failed (code 1), about every run");
        const keyInError = await takeTicket(plainWith(stubGql(null, [{ message: `bad key ${sharedLinearKey}` }])), "SMD-10", "execute");
        await ok(() => !keyInError.ok && keyInError.code === 2 && keyInError.message.includes("Linear errored reading SMD-10") && !keyInError.message.includes(sharedLinearKey), "a Linear error quoting the key is refused, code 2 (a first run's, unlike a round's: SMD-5327 PR 2d review pass 2), the key masked (review pass 2)");
        const hidden = await takeTicket(plainWith(ticketGql("SMD-10", "Fix\u200bit")), "SMD-10", "execute");
        await ok(() => !hidden.ok && hidden.code === 2 && hidden.message.includes("doesn't show"), "a ticket whose brief doesn't read (a character that doesn't show) is refused, code 2");
        const taken = await takeTicket(plainWith(ticketGql("SMD-10", "Fix it", "## Verify\n- it works")), "SMD-10", "execute");
        await ok(() => taken.ok && taken.taken.approved.approval?.id === "ap-10" && taken.taken.built.verify.length === 1 && taken.taken.publishLines.length === 0 && taken.taken.mode === "execute" && !taken.taken.publishReads, "an approved ticket that briefs is taken to execute, its approval named, no publish's reads without a publish");
        // A publishing load, its App stood in for: the reads before the claim need git, made only once they are
        // reached. `made` counts the git homes a case makes.
        const publishing = { ...loadedOk.loaded, setup: { ok: true as const, setup: { app: { appId: "1", installationId: "2", repo: "MHarris-SgyMd/OB1", botLogin: "app[bot]" }, pem: "x" } } };
        const publishingWith = (gql: Gql, makeGitRun: (() => Runner) | null) => ({ loaded: { ...publishing, gql }, board, approvals, makeGitRun });
        let made = 0;
        const countingGit = (): Runner => { made++; return async () => ({ code: 128, stdout: "", stderr: "no network" }); };
        const refusedFirst = await takeTicket(publishingWith(ticketGql("SMD-9"), countingGit), "SMD-9", "execute");
        await ok(() => !refusedFirst.ok && made === 0, "a ticket refused before a publish's reads (not approved) makes no git home (review pass 1)");
        const readFailed = await takeTicket(publishingWith(ticketGql("SMD-10"), countingGit), "SMD-10", "execute");
        await ok(() => !readFailed.ok && readFailed.code === 1 && readFailed.message.includes("a read before the claim failed") && made === 1, "one that reaches them makes it, once; a read that fails is code 1");
        const noGit = await takeTicket(publishingWith(ticketGql("SMD-10"), null), "SMD-10", "execute");
        await ok(() => !noGit.ok && noGit.code === 2 && noGit.message.includes("needs git"), "a publish to execute with no git to read with is refused, never taken unread (review pass 1)");
        const noGitPlan = await takeTicket(publishingWith(ticketGql("SMD-10"), null), "SMD-10", "plan");
        await ok(() => noGitPlan.ok && noGitPlan.taken.publishLines.some((l) => l.includes("NO — no git was given")) && !noGitPlan.taken.publishReads, "to plan, it is a NO line (review pass 2)");
        const briefBefore = made;
        const unbriefed = await takeTicket(publishingWith(ticketGql("SMD-10", "Fix\u200bit"), countingGit), "SMD-10", "execute");
        await ok(() => !unbriefed.ok && unbriefed.code === 2 && made === briefBefore, "a ticket whose brief doesn't read is refused, code 2, and makes no git home either");
        // A branch in the way whose name carries the brain key: the refusal names it, the key masked (review pass 2).
        const automationGql = (async (q: string) => q.includes("gitAutomationStates") ? { data: { teams: { nodes: [{ key: "SMD", gitAutomationStates: { nodes: [], pageInfo: { hasNextPage: false } } }] } }, errors: [] } : { data: { issue: { identifier: "SMD-10", title: "Fix it", description: "ok" } }, errors: [] }) as unknown as Gql;
        const inTheWay = await takeTicket(publishingWith(automationGql, () => async () => ({ code: 0, stdout: `${"c".repeat(40)}\trefs/heads/agent/smd-10-fix-it/${sharedBrainKey}\n`, stderr: "" })), "SMD-10", "execute");
        await ok(() => !inTheWay.ok && inTheWay.code === 2 && inTheWay.message.includes("is in the way of agent/smd-10-fix-it") && !inTheWay.message.includes(sharedBrainKey), "a publish's refusal naming a branch that carries a key is said with the key masked");

        // execEnv, stepZero and runTaken's own refusals, before liveRun. A state of their own, with no runs and no
        // tokens.
        if (taken.ok) {
          const sharedState = join(pubRoot, "shared-state");
          mkdirSync(sharedState, { mode: 0o700 });
          const env: ExecEnv = {
            io: { argv: [], env: {}, runnerDir: sharedRunner, execArgv: [...START_FLAGS], cwd: pubRoot, stateDir: sharedState, processes: NO_PROCS, fetch: noFetch, git: () => ({ code: 1, stdout: "", stderr: "no git" }), spawnImpl: () => { throw new Error("no spawn in the self-check"); }, out: () => {}, err: () => {} },
            state: sharedState, bareRepo: join(sharedState, "repo.git"), base: "b".repeat(40), loaded: loadedOk.loaded, board, claudePath: join(pubRoot, "claude"), sha256: "a".repeat(64), version: "2.1.319", scanSecrets: () => [], gitHome: null, gitRun: null,
          };
          // execEnv keeps the git it is given and wires the publish over it, as the tick hands it to takeTicket
          // (review pass 3).
          const tickGit: Runner = async () => ({ code: 0, stdout: "", stderr: "" });
          const wired = await execEnv({ ...env, loaded: publishing, gitHome: join(pubRoot, "tick-git-home"), gitRun: tickGit });
          await ok(() => wired.gitRun === tickGit && wired.publish !== undefined, "execEnv: the env keeps the git it was given, and a publishing run's wiring is built over it");
          const zeroUnwired = await stepZero({ ...env, loaded: publishing });
          await ok(() => !zeroUnwired.ok && zeroUnwired.message.includes("wiring is missing"), "stepZero: a publishing run without the publish's wiring is refused, never step 0 holding every published run unsaid (review pass 2)");
          const noZero: Parameters<typeof runTaken>[2] = { reports: [], unreadable: [], ended: [] };
          // What takeTicket and execEnv vouch for, checked by runTaken before anything else (review pass 1).
          if (planned.ok) {
            const asPlanned = await runTaken(env, planned.taken, noZero);
            await ok(() => asPlanned.kind === "refused" && asPlanned.message.includes("taken to plan, not to execute"), "runTaken: a ticket taken to plan (not agent-ready, its reads only lines) is never run");
          }
          const unwired = await runTaken({ ...env, loaded: publishing }, taken.taken, noZero);
          await ok(() => unwired.kind === "refused" && unwired.message.includes("wiring is missing"), "a run asked to publish whose publish wiring is missing is refused");
          const fakePublish = {} as unknown as NonNullable<ExecEnv["publish"]>;
          const unread = await runTaken({ ...env, loaded: publishing, publish: fakePublish }, taken.taken, noZero);
          await ok(() => unread.kind === "refused" && unread.message.includes("reads before the claim weren't made"), "and one whose ticket had no publish's reads made");
          const noKey = await runTaken(env, taken.taken, noZero);
          await ok(() => noKey.kind === "refused" && noKey.code === 2 && noKey.message.includes("no Anthropic key") && noKey.scope === "run", "runTaken: no Anthropic key is refused, code 2, a refusal about the run (cut 3c-2b)");
          // Each refusal's scope, which the schedule's tick reads to go on or to end (cut 3c-2b review passes 1, 2).
          const heldTicket = await (async () => {
            writeToken(claimsDir(sharedRunner), { id: "claim-held", token: `wc_${"h".repeat(64)}`, ticket: "SMD-10", piece: null, lease_seconds: 86400 });
            try { return await runTaken(env, taken.taken, noZero); } finally { rmSync(join(claimsDir(sharedRunner), "claim-held.json"), { force: true }); }
          })();
          await ok(() => heldTicket.kind === "refused" && heldTicket.message.includes("still keeps a claim token on SMD-10") && heldTicket.scope === "ticket", "a ticket an earlier run's token holds: refused as about the ticket alone, so the tick tries the next");
          const unreadableToken = await (async () => {
            writeFileSync(join(claimsDir(sharedRunner), "copy of a token.json"), "not json", { mode: 0o600 });
            try { return await runTaken(env, taken.taken, noZero); } finally { rmSync(join(claimsDir(sharedRunner), "copy of a token.json"), { force: true }); }
          })();
          await ok(() => unreadableToken.kind === "refused" && unreadableToken.message.includes("can't be read") && unreadableToken.scope === "run", "a claim token file that can't be read holds every run: refused as about the run, so the tick ends");
          // An earlier run of the ticket step 0 reported, the ticket read again: Done now, gone, or not read (a GraphQL
          // error, a rate limit, a refusal).
          const reported = { reports: [{ run: "run-earlier", ticket: "SMD-10", kind: "died", lines: [] }], unreadable: [], ended: [] } as unknown as Parameters<typeof runTaken>[2];
          const withGql = (gql: Gql): ExecEnv => ({ ...env, loaded: { ...env.loaded, gql } });
          const nowGql = (answer: unknown) => (async () => answer) as unknown as Gql;
          const doneNow = await runTaken(withGql(nowGql({ data: { issue: { identifier: "SMD-10", state: { name: "Done", type: "completed" }, labelIds: ["L-ready"], assignee: null, delegate: null } }, errors: [] })), taken.taken, reported);
          await ok(() => doneNow.kind === "refused" && doneNow.message.includes("it is Done now") && doneNow.scope === "ticket", "an earlier run's ticket Done now: refused as about the ticket alone");
          const unreadNow = await runTaken(withGql(nowGql({ data: null, errors: [{ message: "no such field: issue" }] })), taken.taken, reported);
          await ok(() => unreadNow.kind === "refused" && unreadNow.code === 1 && unreadNow.scope === "ticket" && !unreadNow.limited && unreadNow.answered === true, "one Linear answers with a GraphQL error when read again: code 1, about the ticket, said as answered (cut 3c-2b review pass 4)");
          const goneNow = await runTaken(withGql(nowGql({ data: { issue: null }, errors: [] })), taken.taken, reported);
          await ok(() => goneNow.kind === "refused" && goneNow.code === 2 && goneNow.scope === "ticket" && goneNow.message.includes("gone from Linear"), "one Linear has no more: Linear's answer, code 2, about the ticket alone (cut 3c-2b review pass 3)");
          const limitedNow = await runTaken(withGql(throwingGql(new LinearRateLimited("Linear returned HTTP 429, rate-limited", null))), taken.taken, reported);
          await ok(() => limitedNow.kind === "refused" && limitedNow.code === 1 && limitedNow.limited === true, "one Linear's rate limit keeps from being read again: code 1, said as a rate limit");
          const refusedNow = await runTaken(withGql(throwingGql(new Error("Linear returned HTTP 401 Unauthorized: x"))), taken.taken, reported);
          await ok(() => refusedNow.kind === "refused" && refusedNow.code === 1 && refusedNow.answered === true && !refusedNow.limited, "one Linear refuses to read again: code 1, said as answered (cut 3c-2b review pass 4)");
          const downNow = await runTaken(withGql(throwingGql(new Error("Linear returned HTTP 503 Service Unavailable: x"))), taken.taken, reported);
          await ok(() => downNow.kind === "refused" && downNow.code === 1 && downNow.scope === "ticket" && !downNow.answered && !downNow.limited, "one Linear doesn't answer when read again: code 1, about the ticket, neither answered nor a rate limit, so the tick counts it");
          writeFileSync(join(sharedRunner, "anthropic.key"), "sk-ant-x\n", { mode: 0o644 });
          chmodSync(join(sharedRunner, "anthropic.key"), 0o644);
          const openKey = await runTaken(env, taken.taken, noZero);
          await ok(() => openKey.kind === "refused" && openKey.message.includes("owner-only"), "an Anthropic key others can read is refused");
          chmodSync(join(sharedRunner, "anthropic.key"), 0o600);
          // Main's CLAUDE.md importing a file refuses the run itself, after the packages' check (which a run from this
          // checkout passes) and before the macOS checks, the stamp and the claim (SMD-5562 review pass 3).
          const importingGit: GitRun = (args, opts) => (args.includes("ls-tree") ? { code: 0, stdout: "CLAUDE.md\n", stderr: "" } : args.includes("show") && args.some((a) => a.endsWith(":CLAUDE.md")) ? { code: 0, stdout: "# Rules\nSee *@~/.ssh/id_ed25519*.\n", stderr: "" } : env.io.git(args, opts));
          const importing = await runTaken({ ...env, io: { ...env.io, git: importingGit } }, taken.taken, noZero);
          await ok(() => importing.kind === "refused" && importing.code === 2 && importing.scope === "run" && importing.message.startsWith("main's CLAUDE.md at ") && importing.message.includes("imports @~/.ssh/id_ed25519*"), "runTaken: main's CLAUDE.md importing a file refuses the run itself, about the run, before the macOS checks, the stamp and its claim");
          // The install's run-time packages (SMD-5376). A run from the state directory's install, one that pins a
          // package no record covers: refused, by the state directory the run was given. A run from this checkout,
          // which is not that install, is not the packages' to refuse (review pass 1).
          const fixtureInstall = join(env.state, INSTALL_DIR);
          mkdirSync(join(fixtureInstall, "scripts", "agent-runner"), { recursive: true });
          writeFileSync(join(fixtureInstall, "scripts", "package.json"), JSON.stringify({ name: "t", dependencies: { "a-package": "1.0.0" } }));
          writeFileSync(join(fixtureInstall, "scripts", "bun.lock"), "{}\n");
          // A detached HEAD, as the install's is, and a git that finds no change of the install's own under scripts/.
          const fixtureHead = "d".repeat(40);
          mkdirSync(join(fixtureInstall, ".git"));
          writeFileSync(join(fixtureInstall, ".git", "HEAD"), `${fixtureHead}\n`);
          const cleanGit: GitRun = (args, opts) => (args.includes("status") ? { code: 0, stdout: "!! scripts/node_modules/\0", stderr: "" } : env.io.git(args, opts));
          const unput = await runTaken({ ...env, install: fixtureInstall, io: { ...env.io, git: cleanGit } }, taken.taken, noZero);
          await ok(() => unput.kind === "refused" && unput.code === 2 && unput.scope === "run" && unput.message.startsWith(`the install's packages don't hold: the install pins a-package and there is no record of its packages at ${join(env.state, PACKAGES_RECORD)}: run \`bun ${START_FLAGS.join(" ")} ${join(fixtureInstall, "scripts/agent-runner/setup.ts")} checkout --commit ${fixtureHead}\`, which puts the install's pinned packages afresh`), "runTaken: from the install, packages no record covers refuse the run, code 2, a refusal about the run, naming the install's own command that mends it and stays at the install's commit (SMD-5376)");
          // What git says of the install's scripts/ comes first: a change there, or a status git can't give, refuses.
          const dirtyGit: GitRun = (args, opts) => (args.includes("status") ? { code: 0, stdout: "!! scripts/node_modules/\0?? scripts/agent-runner/package.json\0", stderr: "" } : env.io.git(args, opts));
          const dirtyScripts = await runTaken({ ...env, install: fixtureInstall, io: { ...env.io, git: dirtyGit } }, taken.taken, noZero);
          const statusUnread = await runTaken({ ...env, install: fixtureInstall }, taken.taken, noZero);
          await ok(() => dirtyScripts.kind === "refused" && dirtyScripts.message.startsWith("the install's packages don't hold: the install has changes of its own under scripts/ (1 path(s): ?? scripts/agent-runner/package.json)") && statusUnread.kind === "refused" && statusUnread.message.includes("under scripts/ couldn't be read (no git"), "runTaken: from the install, a path git finds added under scripts/ refuses the run before the packages are read, the put node_modules no such path; and so does a status git can't give (review pass 2)");
          // From this checkout the run goes on past the packages, to main's CLAUDE.md, which this fixture's base can't be
          // listed for (SMD-5562), or past it to the developer directory's check, which is macOS's and on Linux throws for
          // want of xcode-select (the reason no other case here goes past the packages). Each answer shows the packages did
          // not refuse; a refusal that names them, and a throw from anything but that
          // step (the packages' own reading among them), is what this row forbids.
          const elsewhere = await runTaken(env, taken.taken, noZero).then((r) => (r.kind === "refused" ? r.message : `ran: ${r.kind}`), (e: unknown) => `threw past the packages: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
          await ok(() => !elsewhere.includes("packages don't hold") && !elsewhere.startsWith("ran: ") && (!elsewhere.startsWith("threw past the packages") || elsewhere.includes("xcode-select")), `runTaken: from a checkout that is not the state directory's install, the packages are not what refuses: no record covers that checkout, and the checks after decide (${elsewhere.slice(0, 100)})`);
          rmSync(fixtureInstall, { recursive: true, force: true });
          chmodSync(join(sharedRunner, "anthropic.key"), 0o644);
          // No other case goes past the packages: developerGit() runs /usr/bin/xcode-select, which Linux CI doesn't have.
        }
      }
    }
  } finally {
    rmSync(pubRoot, { recursive: true, force: true });
  }

  // The records this check's drives make are ones the run's machine takes: over every drive above, step 0's only
  // lines of the machine's are the ones made on purpose (run-strange's, and the stand-in for a machine that isn't
  // loaded). A fixture that drifts from what a run writes fails this row (review pass 1: no row held it).
  const unlooked = foldSaid.machine.filter((l) => !l.startsWith("step 0: run-strange-") && !l.startsWith("step 0: the run's machine isn't loaded this tick, so step 0 reads each record alone: its packages don't hold (a stand-in)"));
  // Step 0 prints once, in one call: each such call holds the count, or says the machine isn't loaded. A floor
  // alone let a step 0 that loaded the machine and said no count by (the tidy's check reader, with a mutant).
  const unloaded = foldSaid.machine.filter((l) => l.startsWith("step 0: the run's machine isn't loaded this tick")).length;
  await ok(() => foldSaid.counts >= 15 && foldSaid.counts + unloaded === foldSaid.zeros && foldSaid.machine.length === 3 && unlooked.length === 0, `over this check's drives step 0 printed ${foldSaid.zeros} times, the fold's count was said ${foldSaid.counts} times and that the machine isn't loaded ${unloaded}, and the run's machine had ${foldSaid.machine.length} lines in step 0, where the rows above make 3 on purpose (run-strange's two, and one stand-in for a machine that isn't loaded: a row that adds one sets this number)${unlooked.length ? `: not made on purpose, ${unlooked.slice(0, 3).join(" | ").slice(0, 400)}` : ""} (SMD-5374 PR 2)`);
  console.log(`${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}
