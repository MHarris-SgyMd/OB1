/**
 * round.ts — a rework round's base: `main` merged into the PR's head, and the check that a merge commit is the one the
 * runner makes (SMD-5327; docs/agent-runner.md, "Responding to review", "The base" and "The bounds and the gate").
 *
 * A round works on the PR's own branch, at its head as GitHub has it. Where `main` is not already in that head, the
 * runner merges it before any session, so the PR is up to date with `main` as `main`'s ruleset asks before a merge:
 *
 *   - `mergeMain` answers the round's base: the head itself when `main` is already in it, else a merge commit built by
 *     plumbing, as rebase.ts builds its commits (SMD-5306): `git merge-tree --write-tree` of the head and `main` gives
 *     the tree, and `git commit-tree` makes the commit, the head its first parent and `main` its second, the bot its
 *     author and committer, its message fixed (`mergeMessage`). Nothing is checked out, no ref moves and no hook runs, so
 *     the bare repository is as it was but for the new objects. A merge that conflicts names its paths and makes nothing.
 *     The merge commit is one of those objects, and no ref names it: the runner's sweep (live-run.ts sweepBareRepo,
 *     through prune.ts pruneUnreached) removes the objects no kept ref reaches, so the round (SMD-5327 PR 2) must use
 *     it, or hold it under a ref the sweep keeps (live-run.ts BARE_REFS_KEPT), before any sweep runs.
 *   - `checkRunnerMerge` holds a commit to that merge: two parents, the head then `main`; the tree `merge-tree` makes from
 *     them again; the message byte for byte; the bot as author and committer; and a header of nothing else (no
 *     signature, `mergetag` or `encoding`). A commit that passes brings in nothing but `main`, so the gate need not read
 *     its diff as it reads the worker's commits. `mergeMain` holds its own commit to it before answering.
 *
 * Both run git through an injected spawner (github.ts GitSpawn) with the runner's git environment (facts.ts gitEnv: no
 * global or system config, no prompt) and live-run.ts LOCAL_GIT's flags (`ROUND_GIT`), so round-check.ts drives them on
 * temporary repositories. This module imports nothing that imports dry-run.ts (a cycle through report.ts throws at load).
 */

import { gitEnv } from "./facts.ts";
import type { GitOut, GitSpawn } from "./github.ts";
import { OBJECT_ID } from "./rebase.ts";
import { oneLine } from "./text.ts";

/**
 * The flags every git call of a round's base starts with: live-run.ts LOCAL_GIT's (no credential helper, no auto gc or
 * maintenance, no hook, no fsmonitor, no global attributes file), written here since live-run.ts imports dry-run.ts;
 * round-check.ts holds the two equal.
 */
export const ROUND_GIT = ["-c", "credential.helper=", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"] as const;
/**
 * commit-tree's flags besides: UTF-8 as the commit encoding, so a repository's `i18n.commitEncoding` can't put an
 * `encoding` header on the merge.
 */
const UTF8 = ["-c", "i18n.commitEncoding=UTF-8"] as const;

/** The tickets a merge's message may name: commitlint's ticket-ref asks a `[core]` subject to end in `(SMD-<n>)`. */
export const SMD_TICKET = /^SMD-\d+$/;

/** The bot, as the commit's author and committer: github.ts `botIdentity`. */
export type Bot = { name: string; email: string };

/** What `mergeMain` came to: the round's base (the head, or the merge made), the paths of a conflict, or why it failed. */
export type MergeResult = { base: string; merged: boolean } | { conflict: string[] } | { error: string };

/**
 * Which merge a round makes: `base`, `main` into the PR's head for the round's base (round-run.ts `roundBase`); or
 * `step7`, a newer `main` into the round's gated head once the gate has passed (round-run.ts `step7Merge`, SMD-5327
 * PR 2c-2).
 */
export type MergeAt = "base" | "step7";

/**
 * The merge's message, one line in the house grammar (scripts/commitlint.config.ts: `[core] …` ending in the ticket),
 * naming `main`'s commit, the head and the round, and, for step 7's merge (`at`), that it is that one, in words of its
 * own, so neither merge's message is the other's. Deterministic, so the gate can hold the commit to it; `commit-tree -m`
 * ends it with a line end, as the object holds it.
 */
export function mergeMessage(head: string, main: string, ticket: string, round: number, at: MergeAt = "base"): string {
  if (at === "step7") return `[core] Merge main ${main.slice(0, 9)} into rework round ${round}'s gated head ${head.slice(0, 9)} at step 7 (${ticket})\n`;
  return `[core] Merge main ${main.slice(0, 9)} into the PR's head ${head.slice(0, 9)} for rework round ${round} (${ticket})\n`;
}

/** What the inputs must be before git is asked: full commit ids, an SMD ticket id, a round from 1. */
function inputProblem(o: { head: string; main: string; ticket?: string; round?: number }): string | null {
  if (!OBJECT_ID.test(o.head)) return `the head ${JSON.stringify(oneLine(o.head, 80))} is not a full commit id`;
  if (!OBJECT_ID.test(o.main)) return `main ${JSON.stringify(oneLine(o.main, 80))} is not a full commit id`;
  if (o.ticket !== undefined && !SMD_TICKET.test(o.ticket)) return `the ticket ${JSON.stringify(oneLine(o.ticket, 80))} is not an SMD ticket id, as commitlint's ticket-ref asks`;
  if (o.round !== undefined && !(Number.isSafeInteger(o.round) && o.round >= 1)) return `the round ${o.round} is not a whole number from 1`;
  return null;
}

/**
 * git, run as a round runs it: the runner's environment and `ROUND_GIT`, on the bare repository. `as` adds the bot as
 * author and committer through git's own variables, which no config of the repository's (`author.name`,
 * `committer.email`, `user.*`) can override (review pass 1).
 */
const runner = (git: GitSpawn, repo: string, home: string, as?: Bot) => (args: string[]): Promise<GitOut> =>
  git([...ROUND_GIT, "-C", repo, ...args], { ...gitEnv(home), ...(as ? { GIT_AUTHOR_NAME: as.name, GIT_AUTHOR_EMAIL: as.email, GIT_COMMITTER_NAME: as.name, GIT_COMMITTER_EMAIL: as.email } : {}) });

/**
 * The args of `merge-tree --write-tree` of `head` and `main`, as every merge of a round makes and checks its tree:
 * `mergedTree` here, and gate.ts `checkStep7Merge`, which remakes step 7's merge's tree with these same args (SMD-5327
 * PR 2c-2 review pass 1). -z with --name-only: the tree, then each conflicted path once, NUL-ended; --no-messages
 * leaves out git's words.
 */
export const mergeTreeArgs = (head: string, main: string): string[] => ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", head, main];

/** `merge-tree`'s answer (`mergeTreeArgs`) read: the tree, the conflicted paths (exit 1), or why it failed. */
export function mergedTreeOf(r: GitOut, head: string, main: string): { tree: string } | { conflict: string[] } | { error: string } {
  const [tree = "", ...rest] = r.stdout.split("\0");
  if ((r.code !== 0 && r.code !== 1) || !OBJECT_ID.test(tree)) return { error: `merging main ${main.slice(0, 12)} into ${head.slice(0, 12)} failed: ${oneLine(r.stderr, 160) || `exit ${r.code}`}` };
  if (r.code === 0) return { tree };
  const paths = [...new Set(rest.filter((p) => p !== ""))];
  // mergeMain resolves both as commits first, so exit 1 is a conflict; one naming no path is git failing all the same.
  return paths.length > 0 ? { conflict: paths } : { error: `merging main ${main.slice(0, 12)} into ${head.slice(0, 12)} conflicted, naming no path` };
}

/** `merge-tree --write-tree` of `head` and `main`: the tree, the conflicted paths (exit 1), or why it failed. */
async function mergedTree(g: (args: string[]) => Promise<GitOut>, head: string, main: string): Promise<{ tree: string } | { conflict: string[] } | { error: string }> {
  return mergedTreeOf(await g(mergeTreeArgs(head, main)), head, main);
}

/** That `id` names a commit the repository holds, as itself. */
async function commitProblem(g: (args: string[]) => Promise<GitOut>, id: string, what: string): Promise<string | null> {
  const r = await g(["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`]);
  if (r.code !== 0) return `${what} ${id.slice(0, 12)} is not a commit the repository holds`;
  return r.stdout.trim() === id ? null : `${what} ${id.slice(0, 12)} resolves to another commit`;
}

/**
 * The round's base: `head` when `main` is already in it (`merged: false`), else a merge of `main` into it made in `repo`
 * (`merged: true`), held to `checkRunnerMerge` before it is answered. A conflict names its paths, and nothing is made.
 * The paths are read from git's output decoded as UTF-8 (github.ts realGitSpawn), so a path whose bytes aren't valid
 * UTF-8 is named with U+FFFD in their place, and two such names can collapse into one (`mergedTree` names each path
 * once). `home` is git's HOME, an empty directory. `at` names which merge it is, for its message (`mergeMessage`).
 */
export async function mergeMain(git: GitSpawn, repo: string, home: string, o: { head: string; main: string; bot: Bot; ticket: string; round: number; at?: MergeAt }): Promise<MergeResult> {
  const bad = inputProblem(o);
  if (bad) return { error: bad };
  const g = runner(git, repo, home);
  for (const [id, what] of [[o.head, "the head"], [o.main, "main"]] as const) {
    const p = await commitProblem(g, id, what);
    if (p) return { error: p };
  }
  // Exit 0: main is an ancestor of the head (or is it); 1: it isn't; anything else is git failing.
  const anc = await g(["merge-base", "--is-ancestor", o.main, o.head]);
  if (anc.code === 0) return { base: o.head, merged: false };
  if (anc.code !== 1) return { error: `reading whether main ${o.main.slice(0, 12)} is in ${o.head.slice(0, 12)} failed: ${oneLine(anc.stderr, 160) || `exit ${anc.code}`}` };
  const merged = await mergedTree(g, o.head, o.main);
  if (!("tree" in merged)) return merged;
  const message = mergeMessage(o.head, o.main, o.ticket, o.round, o.at);
  const made = await runner(git, repo, home, o.bot)([...UTF8, "commit-tree", "--no-gpg-sign", "-p", o.head, "-p", o.main, "-m", message.slice(0, -1), merged.tree]);
  const id = made.stdout.trim();
  if (made.code !== 0 || !OBJECT_ID.test(id)) return { error: `making the merge of main ${o.main.slice(0, 12)} into ${o.head.slice(0, 12)} failed: ${oneLine(made.stderr, 160) || `exit ${made.code}`}` };
  const problems = await checkRunnerMerge(git, repo, home, id, { head: o.head, main: o.main, bot: o.bot, message });
  if (problems.length > 0) return { error: `the merge made, ${id.slice(0, 12)}, is not the runner's: ${problems.join("; ")}` };
  return { base: id, merged: true };
}

/** The header keys a runner's merge holds, in order: one tree, the two parents, the author and the committer. */
const HEADER_KEYS = ["tree", "parent", "parent", "author", "committer"];

/**
 * Whether `commit` is the merge the runner makes of `main` into `head` (`mergeMain`): its problems, none when it is.
 * Its header is exactly `tree`, `parent <head>`, `parent <main>`, `author` and `committer`, the last two the bot (any
 * other line, a signature's `gpgsig` or `gpgsig-sha256`, a `mergetag`, an `encoding`, is a problem); its tree is the one
 * `merge-tree` makes from the two again; its message is `message`, byte for byte; and `main` was not already in `head`,
 * so a merge was due. `commit` is a commit's own id, never a tag's that points at one. Read from the object as it is
 * held (`git cat-file commit`), never through `git log`.
 */
export async function checkRunnerMerge(git: GitSpawn, repo: string, home: string, commit: string, o: { head: string; main: string; bot: Bot; message: string }): Promise<string[]> {
  const bad = inputProblem(o);
  if (bad) return [bad];
  if (!OBJECT_ID.test(commit)) return [`${JSON.stringify(oneLine(commit, 80))} is not a full commit id`];
  const g = runner(git, repo, home);
  // `cat-file commit` follows an annotated tag to the commit it points at: the id must be the commit's own (SMD-5327
  // PR 2a, from PR 1's boyscout read).
  const own = await commitProblem(g, commit, "the merge");
  if (own) return [own];
  const raw = await g(["cat-file", "commit", commit]);
  if (raw.code !== 0) return [`reading the commit ${commit.slice(0, 12)} failed: ${oneLine(raw.stderr, 160) || `exit ${raw.code}`}`];
  const at = raw.stdout.indexOf("\n\n");
  if (at === -1) return [`the commit ${commit.slice(0, 12)} has no message`];
  const lines = raw.stdout.slice(0, at).split("\n");
  const message = raw.stdout.slice(at + 2);
  const problems: string[] = [];

  // The header: its keys exactly tree, parent, parent, author, committer. A signature's continuation lines start with a
  // space, so they are keys of their own here, and fail as any other line.
  const keys = lines.map((l) => (l.startsWith(" ") ? " " : l.split(" ")[0]!));
  const extra = [...new Set(keys.filter((k) => !HEADER_KEYS.includes(k)).map((k) => (k === " " ? "a continuation line" : oneLine(k, 40))))];
  if (extra.length > 0) problems.push(`its header holds more than a tree, two parents, an author and a committer: ${extra.join(", ")}`);
  else if (keys.join() !== HEADER_KEYS.join()) problems.push(`its header is not one tree, two parents, an author and a committer, in that order (${keys.join(", ")})`);
  const parents = lines.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
  if (parents.length !== 2 || parents[0] !== o.head || parents[1] !== o.main) {
    problems.push(`its parents are not the head ${o.head.slice(0, 12)} then main ${o.main.slice(0, 12)} (${parents.map((p) => oneLine(p, 12)).join(", ") || "none"})`);
  }
  for (const role of ["author", "committer"] as const) {
    const line = lines.find((l) => l.startsWith(`${role} `));
    const want = `${role} ${o.bot.name} <${o.bot.email}> `;
    if (line === undefined || !line.startsWith(want) || !/^\d+ [+-]\d{4}$/.test(line.slice(want.length))) problems.push(`its ${role} is not the bot, ${o.bot.name}`);
  }
  if (message !== o.message) problems.push("its message is not the runner's merge message, byte for byte");

  // The tree: merge-tree's of the two, made again. With the parents above, this is what proves it brings in nothing but main.
  const tree = lines.find((l) => l.startsWith("tree "))?.slice(5) ?? "";
  const again = await mergedTree(g, o.head, o.main);
  if ("tree" in again) {
    if (again.tree !== tree) problems.push(`its tree ${oneLine(tree, 12)} is not the merge of the head and main (${again.tree.slice(0, 12)})`);
  } else problems.push("conflict" in again ? `the head and main conflict (${again.conflict.slice(0, 5).join(", ")}), so no merge of them is the runner's` : again.error);

  // A merge where none was due: main already in the head.
  const anc = await g(["merge-base", "--is-ancestor", o.main, o.head]);
  if (anc.code === 0) problems.push(`main ${o.main.slice(0, 12)} is already in the head, so no merge was due`);
  else if (anc.code !== 1) problems.push(`reading whether main is in the head failed: ${oneLine(anc.stderr, 160) || `exit ${anc.code}`}`);
  return problems;
}
