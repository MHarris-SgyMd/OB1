/**
 * live-run-check.ts — the offline self-check of the executor's new logic (SMD-4087 cut 2c-3): the Verify and named-id
 * parsers, the brief-ticket builder on a stubbed Linear client, and the bare-repo provisioning on a stubbed git and on
 * real git: an old bare repository's sweep, a new one, and the per-run clones taking `main` alone (SMD-4574). No
 * network, no session, no spend, so CI runs it (`bun scripts/agent-runner/live-run.ts --self-check`). The execute layer's
 * own coverage is added with it.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BARE_REPO, STATE_DIR, ensureBareRepo, parseCommitlint, parseNamed, parseVerify, sessionPaths, strayRefs, ticketFor, type ExecCtx } from "./live-run.ts";
import { prepareClone } from "./clone.ts";
import { prepareReviewCheckout } from "./run.ts";
import { fixtureGit } from "./fixture-git.ts";
import { pathsProblem } from "./profile.ts";
import type { Gql, GqlResult } from "../../db/linear-api.ts";
import type { GitRun } from "./gate.ts";
import type { Ticket } from "./select.ts";

/** A stub board row: ticketFor reads only its identifier. */
const row = (identifier: string): Ticket => ({ identifier }) as unknown as Ticket;

/** A stub Linear client that answers the one ISSUE query with a fixed issue, or an error. */
function stubGql(issue: { identifier: string; title: string; description: string | null } | null, errors: GqlResult<unknown>["errors"] = []): Gql {
  return (async () => ({ data: { issue }, errors })) as unknown as Gql;
}

/** A stub git: each call's reply by the subcommand it runs, so ensureBareRepo runs with no real git. */
function stubGit(opts: { initCode?: number; fetchCode?: number; rev?: string; config?: string; refs?: string } = {}): { git: GitRun; calls: string[][] } {
  const calls: string[][] = [];
  const git: GitRun = (args) => {
    calls.push(args);
    if (args.includes("init")) return { code: opts.initCode ?? 0, stdout: "", stderr: opts.initCode ? "init boom" : "" };
    if (args.includes("for-each-ref")) return { code: 0, stdout: opts.refs ?? "refs/heads/main\n", stderr: "" };
    if (args.includes("fetch")) return { code: opts.fetchCode ?? 0, stdout: "", stderr: opts.fetchCode ? "fetch boom" : "" };
    if (args.includes("rev-parse")) return { code: 0, stdout: `${opts.rev ?? "a".repeat(40)}\n`, stderr: "" };
    if (args.includes("config")) return { code: 0, stdout: opts.config ?? "local\tcore.bare\nlocal\tremote.origin.url\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { git, calls };
}

export async function selfCheck(): Promise<number> {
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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log("the refs the bare repo may hold");
  await ok(() => JSON.stringify(strayRefs("refs/heads/main\nrefs/heads/agent/smd-9-x\nrefs/heads/agent/smd-12-a-b\n")) === "[]", "main and the runner's agent/ branches are kept");
  await ok(() => JSON.stringify(strayRefs("refs/heads/main\nrefs/heads/private-wip\nrefs/tags/v1\nrefs/replace/abc\nrefs/notes/commits\nrefs/remotes/origin/HEAD\nrefs/heads/mainx\nrefs/heads/agent\nrefs/heads/x/agent/y\nrefs/heads/main/x\n")) === JSON.stringify(["refs/heads/private-wip", "refs/tags/v1", "refs/replace/abc", "refs/notes/commits", "refs/remotes/origin/HEAD", "refs/heads/mainx", "refs/heads/agent", "refs/heads/x/agent/y", "refs/heads/main/x"]), "every other ref is a stray: a branch, a tag, a replace ref, a note, a remote, and a name that only starts or ends like a kept one");

  // A real main checkout: a remote with main, the checkout cloned from it, then a branch of unpushed work in the checkout,
  // packed, and a tag. The secret is that work's blob: no clone the runner makes may hold it, by ref or by object.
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

    // A bare repository as the runner made it before SMD-4574, with a run branch of the runner's own besides; a tag on
    // main's history, which a clone would follow without --no-tags; a symbolic ref naming the run branch, which a delete
    // through it would take with it; and a reflog on main that still names the unpushed work (as one written with
    // core.logAllRefUpdates on would), which would keep its objects from the prune.
    const old = join(fx, "old.git");
    must(["clone", "-q", "--bare", checkout, old]);
    must(["-C", old, "update-ref", "refs/heads/agent/smd-9-x", originMain]);
    must(["-C", old, "tag", "v0-main", originMain]);
    must(["-C", old, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/agent/smd-9-x"]);
    must(["-C", old, "update-ref", "--create-reflog", "refs/heads/main", must(["-C", checkout, "rev-parse", "private-wip"])]);
    must(["-C", old, "update-ref", "refs/heads/main", originMain]);
    await ok(() => refsOf(old).includes("refs/heads/private-wip") && holds(old, secret), "(the fixture) an old bare repo holds the checkout's unpushed branch and its objects");

    // The clones first, from the old bare repo as it stands: the branch is there by ref and the blob by object.
    await ok(() => {
      const dest = join(fx, "worker");
      const r = prepareClone({ bareRepo: old, base: originMain, branch: "agent/smd-9-y", dest, bot: { name: "Bot", email: "bot@x" }, git });
      const refs = refsOf(dest);
      return r.ok && JSON.stringify(refs) === JSON.stringify(["refs/heads/agent/smd-9-y", "refs/heads/main", "refs/remotes/origin/main"]) && !holds(dest, secret);
    }, "the worker's clone of a bare repo that holds another branch takes main alone: no other ref, and not the other branch's objects");
    await ok(() => {
      const dest = join(fx, "review");
      const r = prepareReviewCheckout(git, old, originMain, dest);
      return r.ok && JSON.stringify(refsOf(dest)) === JSON.stringify(["refs/heads/main", "refs/remotes/origin/main"]) && !holds(dest, secret);
    }, "so does the review's checkout");

    await ok(() => {
      const r = ensureBareRepo(git, old, checkout);
      return r.ok && r.base === originMain && r.swept === 4 && JSON.stringify(refsOf(old)) === JSON.stringify(["refs/heads/agent/smd-9-x", "refs/heads/main"]) && !holds(old, secret) && must(["-C", old, "symbolic-ref", "HEAD"]) === "refs/heads/main";
    }, "an old bare repo is swept: the checkout's other branch, the tags and the symbolic ref deleted, the runner's agent/ branch kept, the unpushed work's objects pruned (the reflog naming them expired), HEAD at main");
    await ok(() => {
      const r = ensureBareRepo(git, old, checkout);
      return r.ok && r.swept === 0 && r.base === originMain;
    }, "the next run finds nothing to sweep");

    const fresh = join(fx, "state", "repo.git");
    await ok(() => {
      const r = ensureBareRepo(git, fresh, checkout);
      return r.ok && r.base === originMain && r.swept === 0 && JSON.stringify(refsOf(fresh)) === JSON.stringify(["refs/heads/main"]) && !holds(fresh, secret) && must(["-C", fresh, "symbolic-ref", "HEAD"]) === "refs/heads/main";
    }, "a new bare repo holds the checkout's origin/main alone, HEAD at main, and none of its other branches' objects");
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
  };
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), 501) === null, "the worker's paths (record and config in subdirs, siblings of the clone) pass pathsProblem");
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/review", "review"), 501) === null, "the review's paths pass pathsProblem");
  await ok(() => { const p = sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"); return p.record === "/Users/x/runs/R/record" && p.configDir === "/Users/x/runs/R/config" && p.tmp === "/private/tmp/obr-aabbccdd"; }, "record and config are subdirs of the run dir; the worker's tmp is the workerTmp");
  await ok(() => pathsProblem({ ...sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), record: "/Users/x/runs/R" }, 501) !== null, "the naive layout (record = the run dir, which holds the clone) is REJECTED by pathsProblem — why the subdirs are needed");

  console.log(`${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}
