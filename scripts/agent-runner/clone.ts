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
 */

import { GitRun } from "./gate.ts";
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
  const fail = (what: string, stderr: string): CloneResult => ({ ok: false, problem: `${what} failed: ${oneLine(stderr)}` });

  const clone = git([...CLONE_MAIN, bareRepo, dest]);
  if (clone.code !== 0) return fail("git clone", clone.stderr);

  // Place the clone at the base commit on the run's branch. The base is main's head, so the clone holds it.
  const sw = git(["-C", dest, "switch", "--quiet", "--create", branch, base]);
  if (sw.code !== 0) return fail(`switch to ${branch} at the base`, sw.stderr);

  // The session's commits must be the bot's and unsigned (gate.ts checkBranch).
  const settings: [string, string][] = [["user.name", bot.name], ["user.email", bot.email], ["commit.gpgsign", "false"]];
  for (const [key, value] of settings) {
    const c = git(["-C", dest, "config", key, value]);
    if (c.code !== 0) return fail(`set ${key}`, c.stderr);
  }
  return { ok: true, problem: null };
}
