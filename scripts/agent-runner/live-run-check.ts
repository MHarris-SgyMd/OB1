/**
 * live-run-check.ts — the offline self-check of the executor's new logic (SMD-4087 cut 2c-3): the Verify and named-id
 * parsers, the brief-ticket builder on a stubbed Linear client, and the bare repository: its provisioning on a stubbed
 * git and, since SMD-4574, its sweep, its lock, the refs it may hold, and on real git an old bare repository's sweep, a
 * new one's, and the per-run clones taking `main` alone. No network, no session, no spend, so CI runs it
 * (`bun scripts/agent-runner/live-run.ts --self-check`). The execute layer's own coverage is added with it.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BARE_REPO, PLACEHOLDER_BOT, RUNNER_MADE, STATE_DIR, SWEEP_PENDING, ensureBareRepo, gitRunner, lockBareRepo, parseCommitlint, parseNamed, parseVerify, runBot, sessionPaths, strayRefs, sweepBareRepo, ticketFor, type ExecCtx } from "./live-run.ts";
import type { Config } from "./facts.ts";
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
function stubGit(opts: { initCode?: number; fetchCode?: number; rev?: string; config?: string; refs?: string | string[]; gcCode?: number; fsck?: string } = {}): { git: GitRun; calls: string[][] } {
  const calls: string[][] = [];
  // A list of listings answers one per call, the last repeated.
  const listings = Array.isArray(opts.refs) ? [...opts.refs] : [opts.refs ?? "refs/heads/main\n"];
  const git: GitRun = (args) => {
    calls.push(args);
    if (args.includes("init")) return { code: opts.initCode ?? 0, stdout: "", stderr: opts.initCode ? "init boom" : "" };
    if (args.includes("for-each-ref")) return { code: 0, stdout: listings.length > 1 ? (listings.shift() as string) : listings[0], stderr: "" };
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

  console.log("the runner's git, bounded (SMD-4635)");
  // `git version` prints about 30 bytes, and has exited by the time Bun reads them: over a bound of 5 it still says so.
  await ok(() => {
    const over = gitRunner(tmpdir())(["version"], { maxBytes: 5 });
    const under = gitRunner(tmpdir())(["version"], { maxBytes: 1000 });
    const free = gitRunner(tmpdir())(["version"]);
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
  await ok(() => JSON.stringify(strayRefs("refs/heads/main\nrefs/heads/agent/smd-9-x\nrefs/heads/agent/smd-12-a-b\n")) === "[]", "main and the runner's agent/ branches are kept");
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
  };
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), 501) === null, "the worker's paths (record and config in subdirs, siblings of the clone) pass pathsProblem");
  await ok(() => pathsProblem(sessionPaths(ctx, "/Users/x/runs/R/review", "review"), 501) === null, "the review's paths pass pathsProblem");
  await ok(() => { const p = sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"); return p.record === "/Users/x/runs/R/record" && p.configDir === "/Users/x/runs/R/config" && p.tmp === "/private/tmp/obr-aabbccdd"; }, "record and config are subdirs of the run dir; the worker's tmp is the workerTmp");
  await ok(() => pathsProblem({ ...sessionPaths(ctx, "/Users/x/runs/R/clone", "worker"), record: "/Users/x/runs/R" }, 501) !== null, "the naive layout (record = the run dir, which holds the clone) is REJECTED by pathsProblem — why the subdirs are needed");

  console.log("the commit identity");
  const noApp = { githubAppId: null, githubAppInstallationId: null, githubAppSlug: null, githubAppBotUserId: null } as unknown as Config;
  const withApp = { githubAppId: "5981420", githubAppInstallationId: "187225336", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "362792923" } as unknown as Config;
  await ok(() => { const b = runBot(withApp); return b.app && b.name === "ob1-agent-runner[bot]" && b.email === "362792923+ob1-agent-runner[bot]@users.noreply.github.com"; }, "with the App configured, the sessions commit as its bot user, at the noreply address GitHub attributes to it");
  await ok(() => { const b = runBot(noApp); const old = runBot({ ...withApp, githubAppBotUserId: null }); return !b.app && b.name === PLACEHOLDER_BOT.name && b.email === PLACEHOLDER_BOT.email && !old.app && old.email === PLACEHOLDER_BOT.email; }, "with none, or with the App but not its bot user's id, as the placeholder");

  console.log(`${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}
