/**
 * rebase.ts — the run's commits put on today's `main` when `main` changed a workflow since the run's base (SMD-5306;
 * docs/agent-runner.md, step 7). GitHub reads a new branch against `main` as it is now, so a workflow file `main`
 * changed after the base reads as a change the branch makes, which the runner's App may not make (decision 13): the push
 * is refused. The gate refuses any `.github/` path on the branch, so a branch whose workflows differ from `main`'s holds
 * `main`'s old ones. Its commits, put on `main`, hold `main`'s.
 *
 * Two pieces, pure over an injected git (gate.ts's GitRun), so run-check.ts drives them on fixture repositories:
 *
 *   - `workflowsEntry` reads the entry for `.github/workflows` at a commit, or none.
 *   - `rebaseOnto` puts each of the branch's commits, oldest first, on the new base: `git merge-tree --write-tree` with
 *     the commit's parent as the merge base gives the tree, and `git commit-tree` makes the commit, its message the
 *     original's bytes and its author and committer the bot. Both are plumbing: nothing is checked out, no hook runs,
 *     and no ref moves, so the bare repository is the same as before but for the new objects. `git rebase` needs a
 *     working tree, and `git replay` is still marked experimental in git 2.54. A conflict stops it, naming the commit.
 *
 * The caller (run.ts) gates the rebased commit again, with the new base, before anything uses it.
 */

import { rmSync } from "node:fs";
import type { GitRun } from "./gate.ts";
import { writeNoFollow } from "./record.ts";
import { oneLine } from "./text.ts";

/** Where GitHub keeps the files a push needs the `workflows` permission to change. */
export const WORKFLOWS_DIR = ".github/workflows";

/** A full commit or tree id, SHA-1 or SHA-256. */
export const OBJECT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The entry for `.github/workflows` at `commit` in `repo`, as `<type>:<mode>:<id>`, `null` when the commit has none
 * there, or a problem. Two commits whose entries are equal hold the same workflow files, byte for byte: the id is the
 * tree's hash.
 */
export function workflowsEntry(git: GitRun, repo: string, commit: string): { entry: string | null } | { problem: string } {
  // ls-tree names the directory's own entry, not what is in it, so an empty answer is no such directory.
  const r = git(["-C", repo, "ls-tree", "-z", "--end-of-options", commit, "--", WORKFLOWS_DIR]);
  if (r.code !== 0) return { problem: `reading ${WORKFLOWS_DIR} at ${commit.slice(0, 12)} failed: ${oneLine(r.stderr, 160)}` };
  const line = r.stdout.split("\0").find((l) => l.endsWith(`\t${WORKFLOWS_DIR}`));
  if (line === undefined) return { entry: null };
  const [mode, type, id] = line.split("\t")[0]!.split(" ");
  // A file or a link where the directory should be is still an entry: its type and mode are part of what is compared.
  return OBJECT_ID.test(id ?? "") ? { entry: `${type}:${mode}:${id}` } : { problem: `reading ${WORKFLOWS_DIR} at ${commit.slice(0, 12)} gave no object id` };
}

/** What `rebaseOnto` came to: the new head, or a problem, `conflict` naming the commit when it is one (null when git failed). */
export type RebaseResult = { ok: true; head: string; commits: number } | { ok: false; conflict: string | null; problem: string };

/**
 * Put the commits `base..head` (each with exactly one parent: the gate has passed them) on `onto`, oldest first, and
 * return the new head. Each commit's tree is git's three-way merge of `onto`'s line so far and the commit, with the
 * commit's own parent as the merge base (`merge-tree --write-tree --merge-base`), so each brings exactly its own change.
 * Its message is the original's, byte for byte, read from the commit object and checked again on the new one; its
 * author and committer are the bot (`bot`), unsigned, as the gate requires, and both dates are now. `scratch` is a file
 * path for the message (owner-only, removed after); nothing else is written but objects.
 */
export function rebaseOnto(git: GitRun, repo: string, opts: { base: string; head: string; onto: string; bot: { name: string; email: string }; scratch: string }): RebaseResult {
  const list = git(["-C", repo, "rev-list", "--reverse", "--end-of-options", `${opts.base}..${opts.head}`]);
  if (list.code !== 0) return { ok: false, conflict: null, problem: `listing the branch's commits failed: ${oneLine(list.stderr, 160)}` };
  const commits = list.stdout.split("\n").filter((l) => l !== "");
  if (commits.length === 0) return { ok: false, conflict: null, problem: "the branch has no commits over its base" };
  // The bot as author and committer. `author.*` and `committer.*` outrank `user.*`, so a repository's own would win over
  // `user.*` alone; on the command line they are git's highest config scope, which no repository's file overrides, and
  // the runner's environment (gitEnv) sets no GIT_AUTHOR_* or GIT_COMMITTER_* above them (SMD-5327 PR 1 review pass 1).
  // UTF-8 as the commit encoding, so a repository's `i18n.commitEncoding` puts no `encoding` header on a commit, which
  // the gate refuses (review pass 2).
  const ident = ["-c", "i18n.commitEncoding=UTF-8", "-c", `user.name=${opts.bot.name}`, "-c", `user.email=${opts.bot.email}`, "-c", `author.name=${opts.bot.name}`, "-c", `author.email=${opts.bot.email}`, "-c", `committer.name=${opts.bot.name}`, "-c", `committer.email=${opts.bot.email}`];
  let tip = opts.onto;
  try {
    for (const c of commits) {
      const parent = git(["-C", repo, "rev-parse", "--verify", "--end-of-options", `${c}^1`]);
      if (parent.code !== 0) return { ok: false, conflict: null, problem: `reading ${c.slice(0, 12)}'s parent failed: ${oneLine(parent.stderr, 160)}` };
      // Exit 1 is a conflict (the tree written holds its markers, and is not used); any other non-zero exit is git failing.
      const merged = git(["-C", repo, "merge-tree", "--write-tree", "--no-messages", `--merge-base=${parent.stdout.trim()}`, tip, c]);
      if (merged.code === 1) return { ok: false, conflict: c, problem: `the commit ${c.slice(0, 12)} conflicts with \`main\` at ${opts.onto.slice(0, 12)}` };
      const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
      if (merged.code !== 0 || !OBJECT_ID.test(tree)) return { ok: false, conflict: null, problem: `merging ${c.slice(0, 12)} onto ${tip.slice(0, 12)} failed: ${oneLine(merged.stderr, 160) || `exit ${merged.code}`}` };
      const raw = git(["-C", repo, "cat-file", "commit", c]);
      if (raw.code !== 0) return { ok: false, conflict: null, problem: `reading ${c.slice(0, 12)} failed: ${oneLine(raw.stderr, 160)}` };
      const message = messageOf(raw.stdout);
      writeNoFollow(opts.scratch, message);
      const made = git(["-C", repo, ...ident, "commit-tree", "--no-gpg-sign", "-p", tip, "-F", opts.scratch, tree]);
      const id = made.stdout.trim();
      if (made.code !== 0 || !OBJECT_ID.test(id)) return { ok: false, conflict: null, problem: `making the commit for ${c.slice(0, 12)} failed: ${oneLine(made.stderr, 160) || `exit ${made.code}`}` };
      // commit-tree takes the file as it is, but the gate reads the message as the object holds it: hold it to the original.
      const back = git(["-C", repo, "cat-file", "commit", id]);
      if (back.code !== 0 || messageOf(back.stdout) !== message) return { ok: false, conflict: null, problem: `the commit made for ${c.slice(0, 12)} doesn't hold its message as written` };
      tip = id;
    }
  } finally {
    rmSync(opts.scratch, { force: true });
  }
  return { ok: true, head: tip, commits: commits.length };
}

/** A commit object's message: everything after the blank line that ends its header. */
function messageOf(object: string): string {
  const at = object.indexOf("\n\n");
  return at === -1 ? "" : object.slice(at + 2);
}
