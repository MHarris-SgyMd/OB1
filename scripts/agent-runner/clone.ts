/**
 * clone.ts — the per-run clone (SMD-4087 cut 2b-2a; docs/agent-runner.md, "A run, step by step" step 4). The runner
 * gives each run a fresh clone of its bare repository, at the base commit, on the run's branch, so a session writes
 * only inside its own clone and can't reach the bare repository's objects.
 *
 * `CLONE_MAIN`: the clone goes through git's transport (`--no-local`) and takes `main` alone. A local clone copies, or
 * hard-links, the bare repository's whole object store, `--single-branch` or not, so an object no branch of the clone
 * names would still be there for `git cat-file --batch-all-objects` to list: a branch the bare repository once held,
 * the maintainer's unpushed work among them before SMD-4574. Through the transport, git sends only the objects `main`
 * reaches, into an object store of the clone's own, so a session can't corrupt the bare repository through a shared
 * object either, and the gate later reads the branch from the untouched bare repository.
 *
 * The clone's git identity is set to the bot, with signing off, so the session's commits are the bot's and unsigned —
 * the two the gate checks (gate.ts checkBranch). The runner then installs the base's packages in it (packages.ts,
 * SMD-4973), writes the profiles and starts the session on it (run.ts). Pure over an injected git (gate.ts's GitRun), so
 * it runs on fixtures.
 *
 * A rework round's clone (SMD-5327 PR 2b) is made in two steps around the install, which reads `main`'s tree:
 * `prepareRoundClone` leaves it detached at `main` with the PR's branch fetched, and `takeRoundBase` puts it on the
 * branch at the round's base.
 */

import { GitRun } from "./gate.ts";
import { PUSH_BRANCH } from "./github.ts";
import { OBJECT_ID } from "./rebase.ts";
import { oneLine } from "./text.ts";

export type CloneInput = {
  /** The runner's bare repository to clone from. */
  bareRepo: string;
  /** The base commit the clone is placed at. */
  base: string;
  /** The branch the session commits on, `agent/smd-<n>-<slug>` (record.ts branchFor). */
  branch: string;
  /** Where the clone is made: the run directory's clone path (record.ts clonePath). Must not already exist. */
  dest: string;
  /** The bot the session's commits must be by (gate.ts checkBranch). */
  bot: { name: string; email: string };
  /** git, run with the runner's own config and environment; a test stands in for it. */
  git: GitRun;
};

export type CloneResult = { ok: boolean; problem: string | null };

/**
 * The clone of the runner's bare repository each run makes, the worker's and the review's: through git's transport, not
 * a copy of the object store (`--no-local`), `main`'s history alone, no tags. `main` is the base's branch
 * (ensureBareRepo, live-run.ts), so the base is in it. Followed by the bare repository and the destination.
 */
export const CLONE_MAIN = ["clone", "--no-local", "--single-branch", "--branch", "main", "--no-tags", "--quiet"] as const;

/**
 * Clones `main` of the bare repository into `dest` (CLONE_MAIN), puts the clone at `base` on `branch`, and sets the
 * bot identity with signing off. Returns the first step that failed, or ok. It writes nothing but through git.
 */
export function prepareClone(input: CloneInput): CloneResult {
  const { bareRepo, base, branch, dest, bot, git } = input;
  const clone = git([...CLONE_MAIN, bareRepo, dest]);
  if (clone.code !== 0) return failed("git clone", clone.stderr);

  // Place the clone at the base commit on the run's branch. The base is main's head, so the clone holds it.
  const sw = git(["-C", dest, "switch", "--quiet", "--create", branch, base]);
  if (sw.code !== 0) return failed(`switch to ${branch} at the base`, sw.stderr);

  return asBot(dest, bot, git);
}

/** A round's branch outside the runner's own shape (github.ts PUSH_BRANCH), refused before any git runs; null for one in it. */
const branchProblem = (branch: string): CloneResult | null => (PUSH_BRANCH.test(branch) ? null : { ok: false, problem: `the round's branch ${JSON.stringify(oneLine(branch, 80))} is not the runner's agent/smd-<n>-<slug>` });

/** A step that failed, in git's words on one line. */
const failed = (what: string, stderr: string): CloneResult => ({ ok: false, problem: `${what} failed: ${oneLine(stderr)}` });

/** The session's commits must be the bot's and unsigned (gate.ts checkBranch): the clone's own identity, signing off. */
function asBot(dest: string, bot: { name: string; email: string }, git: GitRun): CloneResult {
  const settings: [string, string][] = [["user.name", bot.name], ["user.email", bot.email], ["commit.gpgsign", "false"]];
  for (const [key, value] of settings) {
    const c = git(["-C", dest, "config", key, value]);
    if (c.code !== 0) return failed(`set ${key}`, c.stderr);
  }
  return { ok: true, problem: null };
}

/**
 * A rework round's clone, before its base (SMD-5327 PR 2b; docs/agent-runner.md, "Responding to review", "Prepare"):
 * `main` of the bare repository through git's transport (CLONE_MAIN), then the PR's branch fetched from the bare
 * repository into the clone's own `refs/remotes/origin/<branch>`, no tags, the clone left detached at `main`, the
 * round's `main` by its commit id: the `main` the round merged (round-run.ts `roundBase`), GitHub's, never the bare
 * repository's `refs/heads/main`, the main checkout's `origin/main`, which can lag it (SMD-5327 PR 2c-1 review pass
 * 3), so the install reads the `main` the suites install at too (run.ts `containerSuites`). That commit is in the
 * fetched branch's history (the merge's second parent, or an ancestor of the head where no merge was made); a clone
 * that doesn't hold it fetches it by id from the bare repository, which keeps it as `refs/runner/github-main`, then
 * holds it or fails. The caller runs no other fetch meanwhile. The packages are then installed from that tree alone
 * (packages.ts), so no file the first run's worker or a person put on the branch (an `.npmrc`, a `bunfig.toml`) is read
 * by an install outside the sandbox; `takeRoundBase` moves the clone onto the round's base after. The round's base must
 * be reachable from the bare repository's branch when it is fetched here (the caller sets the branch to it, the merge of
 * `main` included). A branch outside the runner's own shape (`agent/smd-<n>-<slug>`, github.ts PUSH_BRANCH) is refused
 * before any git runs: a `*` in it would make the refspec a glob, fetching every branch it matches (review pass 1); so
 * is a `main` that isn't a full commit id.
 */
export function prepareRoundClone(input: Omit<CloneInput, "base" | "bot"> & { main: string }): CloneResult {
  const { bareRepo, branch, dest, git, main } = input;
  const shape = branchProblem(branch);
  if (shape) return shape;
  if (!OBJECT_ID.test(main)) return { ok: false, problem: `the round's main ${JSON.stringify(oneLine(main, 80))} is not a full commit id` };
  // The clone's first step is prepareClone's: main alone, through git's transport.
  const steps: [string, string[]][] = [
    ["git clone", [...CLONE_MAIN, bareRepo, dest]],
    [`fetch of ${branch}`, ["-C", dest, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", bareRepo, `refs/heads/${branch}:refs/remotes/origin/${branch}`]],
  ];
  for (const [what, args] of steps) {
    const r = git(args);
    if (r.code !== 0) return failed(what, r.stderr);
  }
  const holds = (): boolean => git(["-C", dest, "cat-file", "-e", `${main}^{commit}`]).code === 0;
  if (!holds()) {
    const byId = git(["-C", dest, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", bareRepo, main]);
    if (byId.code !== 0) return failed(`fetch of the round's main ${main.slice(0, 12)} by its id`, byId.stderr);
    if (!holds()) return { ok: false, problem: `the round's main ${main.slice(0, 12)} is not a commit the clone holds, even fetched by its id` };
  }
  const sw = git(["-C", dest, "switch", "--quiet", "--detach", main]);
  if (sw.code !== 0) return failed(`switch to the round's main ${main.slice(0, 12)}, detached`, sw.stderr);
  const head = git(["-C", dest, "rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (head !== main) return { ok: false, problem: `the clone is at ${oneLine(head, 12) || "nothing"}, not the round's main ${main.slice(0, 12)}` };
  return { ok: true, problem: null };
}

/**
 * The round's base taken in a clone `prepareRoundClone` made (SMD-5327 PR 2b): `switch -C <branch> <base>` through the
 * runner's git, the bot's identity set with signing off as `prepareClone` sets it, and HEAD read back: on the branch,
 * at the base. A branch outside the runner's shape, a base that isn't a full commit id, or one the clone doesn't hold,
 * is refused. So is a tracked file that differs from the base once switched (`git status --porcelain
 * --untracked-files=no`, staged or not): `switch` carries a change made in the clone since `prepareRoundClone` across
 * when it can, and the worker would build on a tree that is not the base (SMD-5327 PR 2b review pass 3). Untracked
 * files are not read: the install between the two steps leaves its own in the clone (`node_modules`), and none of them
 * is in the base's tree the gate reads.
 */
export function takeRoundBase(input: { clone: string; branch: string; base: string; bot: { name: string; email: string }; git: GitRun }): CloneResult {
  const { clone, branch, base, bot, git } = input;
  const shape = branchProblem(branch);
  if (shape) return shape;
  if (!OBJECT_ID.test(base)) return { ok: false, problem: `the round's base ${JSON.stringify(oneLine(base, 80))} is not a full commit id` };
  const held = git(["-C", clone, "cat-file", "-e", `${base}^{commit}`]);
  if (held.code !== 0) return { ok: false, problem: `the round's base ${base.slice(0, 12)} is not a commit the clone holds` };
  const sw = git(["-C", clone, "switch", "--quiet", "--force-create", branch, base]);
  if (sw.code !== 0) return failed(`switch to ${branch} at the round's base`, sw.stderr);
  const head = git(["-C", clone, "rev-parse", "--verify", "HEAD"]).stdout.trim();
  const on = git(["-C", clone, "symbolic-ref", "--quiet", "HEAD"]).stdout.trim();
  if (head !== base || on !== `refs/heads/${branch}`) return { ok: false, problem: `the clone is at ${oneLine(head, 12) || "nothing"} on ${oneLine(on, 80) || "no branch"}, not ${base.slice(0, 12)} on ${branch}` };
  const status = git(["-C", clone, "status", "--porcelain", "--untracked-files=no"]);
  if (status.code !== 0) return failed("the clone's status at the round's base", status.stderr);
  if (status.stdout.trim() !== "") return { ok: false, problem: `the clone's tracked files differ from the round's base ${base.slice(0, 12)} after the switch: ${oneLine(status.stdout, 160)}` };
  return asBot(clone, bot, git);
}
