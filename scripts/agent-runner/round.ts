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
 *   - `mergeMainByRule` is the same merge under the rule of SMD-5655 (docs/agent-runner.md, "Decided by the maintainer,
 *     2027-01-02 (SMD-5655)"): where the plain merge conflicts, `main`'s side wins each conflicted hunk (`merge-tree -X
 *     theirs`, `main` being the second commit named, git's "theirs") and the head's clean hunks stay, within bounds
 *     (RULE_LIMITS, `ruleScope`); it answers what the head's side lost there, for a worker to put back (PR 2 wires it).
 *   - `checkRunnerMerge` holds a commit to that merge: two parents, the head then `main`; the tree `merge-tree` makes from
 *     them again (under the rule, the plain merge conflicting in exactly the paths recorded and the tree `-X theirs`
 *     makes); the message byte for byte, a rule merge's naming the rule; the bot as author and committer; and a header
 *     of nothing else (no signature, `mergetag` or `encoding`). A plain merge that passes brings in nothing but `main`,
 *     and a rule merge nothing but `main` and the head, `main`'s side in each conflicted hunk, so the gate need not read
 *     its diff as it reads the worker's commits. `mergeMain` holds its own commit to it before answering.
 *
 * Every merge-tree is run under a git directory of its own (`mergeGitDir`), so no attributes of the bare repository's
 * (`info/attributes`, a tree's `.gitattributes` named by `attr.tree` or GIT_ATTR_SOURCE) and none of its config picks a
 * merge driver: run()'s merge, its check and the gate's remake (gate.ts) merge alike (SMD-5655 PR 1).
 *
 * All run git through an injected spawner (github.ts GitSpawn) with the runner's git environment (facts.ts gitEnv: no
 * global or system config, no prompt) and live-run.ts LOCAL_GIT's flags (`ROUND_GIT`), so round-check.ts drives them on
 * temporary repositories. This module imports nothing that imports dry-run.ts (a cycle through report.ts throws at load).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitEnv } from "./facts.ts";
import type { GitOut, GitSpawn } from "./github.ts";
import { refusedPart } from "./guard.ts";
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
 * A path the rule's merge resolved (`mergeMainByRule`): its loss diff's hunks (`git diff -U0` of the rule's tree, `main`
 * winning, to the tree `-X ours` makes, the head winning: so exactly what the head's side lost), whether the runner
 * regenerates it (GENERATED), and the bytes of the head's lines lost there, each with its line end.
 */
export type RulePath = { path: string; hunks: number; generated: boolean; lostBytes: number };
/** The head's side lost at a hand-written path: the loss diff's hunks, from its first `@@`, as git writes them. */
export type RuleLoss = { path: string; patch: string };
/**
 * What `mergeMainByRule` came to, by `kind`:
 *   - `current`: `main` is already in the head, which is the round's base (no merge);
 *   - `clean`: the plain merge made, as `mergeMain` makes it (`commit`, the round's base);
 *   - `rule`: the plain merge conflicts, and the rule's merge is made (`commit`): `main`'s side in each conflicted hunk,
 *     the head's clean hunks kept; `paths`, each conflicted path, sorted; `loss`, the head's side lost at each
 *     hand-written one (a generated one is made again, never restored by hand);
 *   - `structural`: a conflict no side's hunks resolve (modify/delete, a rename's, a file against a directory), where
 *     `merge-tree -X theirs` or `-X ours` still conflicts: `paths`, theirs; nothing made;
 *   - `out-of-scope`: a conflict the rule leaves to a person (RULE_LIMITS, `ruleScope`): `why`, the first bound it
 *     passes, and `paths`, every conflicted path; nothing made;
 *   - `error`: git failing, or an input that isn't one.
 * The last three make no commit, and the round ends short on them as on a conflict today.
 */
export type RuleMergeResult =
  | { kind: "current"; base: string }
  | { kind: "clean"; commit: string }
  | { kind: "rule"; commit: string; paths: RulePath[]; loss: RuleLoss[] }
  | { kind: "structural"; paths: string[] }
  | { kind: "out-of-scope"; why: string; paths: string[] }
  | { kind: "error"; error: string };

/**
 * The rule's bounds (the runner's defaults of 2027-01-02, the maintainer's to overrule): past any, the conflict is
 * out of scope. `paths`, conflicted paths; `hunks`, the loss diff's hunks over them all, generated ones too;
 * `lostBytes`, the head's lines lost at the hand-written ones, 64 KiB.
 */
export const RULE_LIMITS = { paths: 10, hunks: 40, lostBytes: 64 * 1024 } as const;

/** A file the runner makes again rather than restores (SMD-5655): where it is, how it is made, and from what. */
export type Generated = { path: string; regenerate: string; source: string };
/**
 * The files the rule's merge marks as generated: a worker regenerates them after putting back the hand-written paths'
 * loss, never restores their lines by hand. `rest-client/generate.ts` writes all three from the REST core's document
 * (server-portable/rest/openapi.ts), and rest-client/test-client.ts section [1] fails a stale one. round-check.ts holds
 * the list to the repository: each file there, and generate.ts writing it.
 */
export const GENERATED: readonly Generated[] = ["openapi.json", "schema.d.ts", "operations.ts"].map((name) => ({
  path: `rest-client/${name}`,
  regenerate: "cd rest-client && bun generate.ts",
  source: "server-portable/rest/openapi.ts",
}));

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
export function mergeMessage(head: string, main: string, ticket: string, round: number, at: MergeAt = "base", rulePaths?: number): string {
  if (at === "step7") return `[core] Merge main ${main.slice(0, 9)} into rework round ${round}'s gated head ${head.slice(0, 9)} at step 7 (${ticket})\n`;
  return `[core] Merge main ${main.slice(0, 9)} into the PR's head ${head.slice(0, 9)} for rework round ${round}${rulePaths === undefined ? "" : ruleClause(rulePaths)} (${ticket})\n`;
}

/** The words a rule merge's message says the rule in (`ruleClause`), and no other merge's does. */
export const RULE_WORDS = "main's side winning each conflicted hunk";
/**
 * The clause a rule merge's message carries, before its ticket (`mergeMessage`'s `rulePaths`): the rule, and how many
 * paths conflicted. Only the base's merge makes one: a conflict at step 7 still ends the round short.
 */
export const ruleClause = (paths: number): string => `, ${RULE_WORDS} in ${paths} path(s)`;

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

/** Which side wins each conflicted hunk (`merge-tree -X`): `theirs`, `main`, the second commit named; `ours`, the head. */
export type MergeSide = "theirs" | "ours";

/**
 * The args of `merge-tree --write-tree` of `head` and `main`, as every merge of a round makes and checks its tree:
 * `mergedTree` here, and gate.ts `checkStep7Merge` and `checkBaseMerge`, which remake a merge's tree with these same
 * args (SMD-5327 PR 2c-2 review pass 1). -z with --name-only: the tree, then each conflicted path once, NUL-ended;
 * --no-messages leaves out git's words. `side` adds `-X <side>`: `theirs` is the rule's merge, `main` winning each
 * conflicted hunk, since `main` is named second; `ours`, the head winning, gives the tree the loss is read against.
 */
export const mergeTreeArgs = (head: string, main: string, side?: MergeSide): string[] => ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", ...(side === undefined ? [] : ["-X", side]), head, main];

/** The empty tree's id, which `attr.tree` and GIT_ATTR_SOURCE name for a merge, so no tree's `.gitattributes` is read. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** A git directory of a merge's own (`mergeGitDir`): where it is, the args that point git at it, and its environment. */
export type MergeGitDir = { dir: string; args: string[]; env: Record<string, string> };

/**
 * A git directory made for one merge alone (SMD-5655 PR 1), so nothing of the bare repository's but its objects steers
 * it: an empty bare repository (`HEAD` unborn, no refs, a config of `core.bare` alone) whose `objects/info/alternates`
 * names the repository's objects. So its `info/attributes` (a `merge=union` there turns a conflict clean), its config,
 * and a tree's `.gitattributes` (`-c attr.tree` and GIT_ATTR_SOURCE name the empty tree, the last word on both) are
 * never read; the global and system attributes files are off already (ROUND_GIT, gitEnv). `args` go after the runner's
 * flags and before the command. `write` sends the objects made into the repository's own store (GIT_OBJECT_DIRECTORY),
 * for a merge the runner commits; else they stay in the directory's, the repository's store untouched, as the checks
 * and the gate's remake want. `prefix` names the directory; `dropMergeGitDir` removes it. A repository path git can't
 * take as an alternate (a control character in it), or no directory made, is a problem.
 */
export function mergeGitDir(repo: string, write: boolean, prefix = "obr-merge-"): MergeGitDir | { problem: string } {
  const objects = resolve(repo, "objects");
  if (/[\x00-\x1f]/.test(objects)) return { problem: "the bare repository's path holds a control character, which git can't take as an alternate" };
  let dir = "";
  try {
    dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, "refs"));
    mkdirSync(join(dir, "objects", "info"), { recursive: true });
    writeFileSync(join(dir, "HEAD"), "ref: refs/heads/none\n");
    writeFileSync(join(dir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
    // Quoted, as git reads a quoted entry (C-style) whole.
    writeFileSync(join(dir, "objects", "info", "alternates"), `"${objects.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n`);
  } catch (e) {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
    return { problem: `no git directory could be made for the merge: ${oneLine(String((e as Error)?.message ?? e), 160)}` };
  }
  return { dir, args: ["-c", `attr.tree=${EMPTY_TREE}`, "--git-dir", dir], env: { GIT_ATTR_SOURCE: EMPTY_TREE, ...(write ? { GIT_OBJECT_DIRECTORY: objects } : {}) } };
}

/** Removes a merge's own git directory (`mergeGitDir`). */
export const dropMergeGitDir = (d: MergeGitDir): void => rmSync(d.dir, { recursive: true, force: true });

/** `merge-tree`'s answer (`mergeTreeArgs`) read: the tree, the conflicted paths (exit 1), or why it failed. */
export function mergedTreeOf(r: GitOut, head: string, main: string): { tree: string } | { conflict: string[] } | { error: string } {
  const [tree = "", ...rest] = r.stdout.split("\0");
  if ((r.code !== 0 && r.code !== 1) || !OBJECT_ID.test(tree)) return { error: `merging main ${main.slice(0, 12)} into ${head.slice(0, 12)} failed: ${oneLine(r.stderr, 160) || `exit ${r.code}`}` };
  if (r.code === 0) return { tree };
  const paths = [...new Set(rest.filter((p) => p !== ""))];
  // mergeMain resolves both as commits first, so exit 1 is a conflict; one naming no path is git failing all the same.
  return paths.length > 0 ? { conflict: paths } : { error: `merging main ${main.slice(0, 12)} into ${head.slice(0, 12)} conflicted, naming no path` };
}

/** `merge-tree --write-tree` of `head` and `main` (with `-X side`): the tree, the conflicted paths (exit 1), or why it failed. */
async function mergedTree(g: (args: string[]) => Promise<GitOut>, head: string, main: string, side?: MergeSide): Promise<{ tree: string } | { conflict: string[] } | { error: string }> {
  return mergedTreeOf(await g(mergeTreeArgs(head, main, side)), head, main);
}

/** git under a merge's own directory (`mergeGitDir`): the runner's flags, the directory's args, gitEnv with its env. */
const merger = (git: GitSpawn, home: string, d: MergeGitDir) => (args: string[]): Promise<GitOut> => git([...ROUND_GIT, ...d.args, ...args], { ...gitEnv(home), ...d.env });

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
  const r = await merge(git, repo, home, o, false);
  switch (r.kind) {
    case "current":
      return { base: r.base, merged: false };
    case "clean":
      return { base: r.commit, merged: true };
    case "conflict":
      return { conflict: r.paths };
    case "error":
      return { error: r.error };
    default:
      return { error: `the plain merge answered ${r.kind}` };
  }
}

/**
 * The round's base under the rule (SMD-5655; docs/agent-runner.md, "Decided by the maintainer, 2027-01-02 (SMD-5655)"):
 * as `mergeMain` at the base, but where the plain merge conflicts, `ruleScope` reads the conflict, and one within the
 * rule's bounds is merged with `main`'s side winning each conflicted hunk (`merge-tree -X theirs`), the head's clean
 * hunks kept, then committed as the plain merge is (the head, then `main`), its message naming the rule and how many
 * paths conflicted (`ruleClause`), and held to `checkRunnerMerge` under the rule before it is answered. `RuleMergeResult`
 * says each answer. Only the round's base merges so: step 7's conflict still ends the round short (2026-12-28, item 2).
 */
export async function mergeMainByRule(git: GitSpawn, repo: string, home: string, o: { head: string; main: string; bot: Bot; ticket: string; round: number }): Promise<RuleMergeResult> {
  const r = await merge(git, repo, home, o, true);
  return r.kind === "conflict" ? { kind: "error", error: "the rule's merge answered a plain conflict" } : r;
}

/** The merge both answer from: the rule's answers, or, with no rule, a plain conflict's paths. */
async function merge(git: GitSpawn, repo: string, home: string, o: { head: string; main: string; bot: Bot; ticket: string; round: number; at?: MergeAt }, rule: boolean): Promise<RuleMergeResult | { kind: "conflict"; paths: string[] }> {
  const error = (e: string) => ({ kind: "error" as const, error: e });
  const bad = inputProblem(o);
  if (bad) return error(bad);
  const g = runner(git, repo, home);
  for (const [id, what] of [[o.head, "the head"], [o.main, "main"]] as const) {
    const p = await commitProblem(g, id, what);
    if (p) return error(p);
  }
  // Exit 0: main is an ancestor of the head (or is it); 1: it isn't; anything else is git failing.
  const anc = await g(["merge-base", "--is-ancestor", o.main, o.head]);
  if (anc.code === 0) return { kind: "current", base: o.head };
  if (anc.code !== 1) return error(`reading whether main ${o.main.slice(0, 12)} is in ${o.head.slice(0, 12)} failed: ${oneLine(anc.stderr, 160) || `exit ${anc.code}`}`);
  // Its objects go into the repository, which the commit is made in; nothing else of the repository's is read.
  const d = mergeGitDir(repo, true);
  if ("problem" in d) return error(d.problem);
  try {
    const mg = merger(git, home, d);
    const plain = await mergedTree(mg, o.head, o.main);
    if ("error" in plain) return error(plain.error);
    /** The merge of `tree` committed and held to checkRunnerMerge: its id, or why not. */
    const commit = async (tree: string, rulePaths?: string[]): Promise<{ id: string } | { error: string }> => {
      const message = mergeMessage(o.head, o.main, o.ticket, o.round, o.at, rulePaths?.length);
      const made = await runner(git, repo, home, o.bot)([...UTF8, "commit-tree", "--no-gpg-sign", "-p", o.head, "-p", o.main, "-m", message.slice(0, -1), tree]);
      const id = made.stdout.trim();
      if (made.code !== 0 || !OBJECT_ID.test(id)) return { error: `making the merge of main ${o.main.slice(0, 12)} into ${o.head.slice(0, 12)} failed: ${oneLine(made.stderr, 160) || `exit ${made.code}`}` };
      const problems = await checkRunnerMerge(git, repo, home, id, { head: o.head, main: o.main, bot: o.bot, message, ...(rulePaths ? { rule: { paths: rulePaths } } : {}) });
      return problems.length > 0 ? { error: `the merge made, ${id.slice(0, 12)}, is not the runner's: ${problems.join("; ")}` } : { id };
    };
    if ("tree" in plain) {
      const made = await commit(plain.tree);
      return "id" in made ? { kind: "clean", commit: made.id } : error(made.error);
    }
    if (!rule) return { kind: "conflict", paths: plain.conflict };
    const paths = [...plain.conflict].sort();
    // Each side winning its hunks: a conflict either still holds is structural, no hunk's to win.
    const theirs = await mergedTree(mg, o.head, o.main, "theirs");
    if ("error" in theirs) return error(theirs.error);
    if ("conflict" in theirs) return { kind: "structural", paths: [...theirs.conflict].sort() };
    const ours = await mergedTree(mg, o.head, o.main, "ours");
    if ("error" in ours) return error(ours.error);
    if ("conflict" in ours) return { kind: "structural", paths: [...ours.conflict].sort() };
    const scope = await ruleScope(mg, paths, theirs.tree, ours.tree);
    if ("error" in scope) return error(scope.error);
    if ("why" in scope) return { kind: "out-of-scope", why: scope.why, paths };
    const made = await commit(theirs.tree, paths);
    return "id" in made ? { kind: "rule", commit: made.id, paths: scope.paths, loss: scope.loss } : error(made.error);
  } finally {
    dropMergeGitDir(d);
  }
}

/** A path's entry in `diff-tree --raw -z`: its modes on each side and its status. */
type RawEntry = { from: string; to: string; status: string };

/** `diff-tree -r -z --raw` read: each path's modes and status, or null where the listing doesn't parse. */
function rawEntries(stdout: string): Map<string, RawEntry> | null {
  const out = new Map<string, RawEntry>();
  const parts = stdout.split("\0");
  if (parts.at(-1) === "") parts.pop();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(parts[i]!);
    if (m === null) return null;
    out.set(parts[i + 1]!, { from: m[1]!, to: m[2]!, status: m[3]! });
  }
  return parts.length % 2 === 0 ? out : null;
}

/** A regular file's modes: a symlink (120000) or a submodule (160000) is no text a worker puts back. */
const REGULAR = new Set(["100644", "100755"]);

/**
 * Whether the rule may take a conflict (the runner's defaults of 2027-01-02, the maintainer's to overrule), read in this
 * order, the first it fails answering `why`: no path under `.github/`; none `guard.ts` `refusedPart` refuses (a worker
 * may not write it back); at most RULE_LIMITS.paths paths; each a regular file on both sides, not binary, and nothing
 * but them differing between the two trees; at most RULE_LIMITS.hunks hunks in all; at most RULE_LIMITS.lostBytes of
 * the head's lines lost at hand-written paths. The loss is `git diff` of `theirs` (the rule's tree, `main` winning) to
 * `ours` (the head winning): the two differ in the conflicted hunks alone, so its `+` lines are exactly what the head's
 * side lost, read with no external diff, textconv or rename, each path by a literal pathspec, under the merge's own git
 * directory. A hunk is one of `-U0`'s.
 */
async function ruleScope(mg: (args: string[]) => Promise<GitOut>, paths: readonly string[], theirs: string, ours: string): Promise<{ why: string } | { paths: RulePath[]; loss: RuleLoss[] } | { error: string }> {
  const named = (ps: readonly string[]) => ps.slice(0, 5).map((p) => JSON.stringify(oneLine(p, 120))).join(", ") + (ps.length > 5 ? ", …" : "");
  const github = paths.filter((p) => p.split("/")[0]!.toLowerCase() === ".github");
  if (github.length > 0) return { why: `a conflict under .github/ (${named(github)}), which only a person merges` };
  const refused = paths.filter((p) => refusedPart(p) !== null);
  if (refused.length > 0) return { why: `a conflict in a path the worker's sessions never change (${named(refused)}), so none could put the PR's side back` };
  if (paths.length > RULE_LIMITS.paths) return { why: `${paths.length} paths conflict, more than ${RULE_LIMITS.paths}` };
  const raw = await mg(["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", theirs, ours]);
  const entries = raw.code === 0 ? rawEntries(raw.stdout) : null;
  if (entries === null) return { error: `reading how the rule's tree differs from the head's side failed: ${oneLine(raw.stderr, 160) || `exit ${raw.code}`}` };
  const outside = [...entries.keys()].filter((p) => !paths.includes(p));
  if (outside.length > 0) return { error: `the rule's tree and the head's side differ outside the conflicted paths (${named(outside)})` };
  const irregular = [...entries].filter(([, e]) => e.status !== "M" || !REGULAR.has(e.from) || !REGULAR.has(e.to)).map(([p]) => p);
  if (irregular.length > 0) return { why: `a conflict in what isn't a regular file on both sides (${named(irregular)})` };
  const num = await mg(["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", theirs, ours]);
  if (num.code !== 0) return { error: `reading the loss's lines failed: ${oneLine(num.stderr, 160) || `exit ${num.code}`}` };
  const binary = num.stdout.split("\0").filter((l) => l.startsWith("-\t-\t")).map((l) => l.slice(4));
  if (binary.length > 0) return { why: `a conflict in a binary file (${named(binary)}), whose side can't be put back by lines` };
  const out: RulePath[] = [];
  const loss: RuleLoss[] = [];
  for (const path of paths) {
    const d = await mg(["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", theirs, ours, "--", path]);
    if (d.code !== 0) return { error: `reading the loss at ${JSON.stringify(oneLine(path, 120))} failed: ${oneLine(d.stderr, 160) || `exit ${d.code}`}` };
    const at = d.stdout.search(/^@@ /m);
    const patch = at === -1 ? "" : d.stdout.slice(at);
    const lines = patch === "" ? [] : patch.replace(/\n$/, "").split("\n");
    const hunks = lines.filter((l) => l.startsWith("@@ ")).length;
    const lostBytes = lines.filter((l) => l.startsWith("+")).reduce((n, l) => n + Buffer.byteLength(l), 0); // its `+` stands in for its line end
    const generated = GENERATED.some((g) => g.path === path);
    out.push({ path, hunks, generated, lostBytes });
    if (!generated) loss.push({ path, patch });
  }
  const hunks = out.reduce((n, p) => n + p.hunks, 0);
  if (hunks > RULE_LIMITS.hunks) return { why: `${hunks} conflicted hunks, more than ${RULE_LIMITS.hunks}` };
  const lost = out.filter((p) => !p.generated).reduce((n, p) => n + p.lostBytes, 0);
  if (lost > RULE_LIMITS.lostBytes) return { why: `${lost} bytes of the PR's hand-written lines lost, more than ${RULE_LIMITS.lostBytes}` };
  return { paths: out, loss };
}

/** The header keys a runner's merge holds, in order: one tree, the two parents, the author and the committer. */
const HEADER_KEYS = ["tree", "parent", "parent", "author", "committer"];

/**
 * Whether `commit` is the merge the runner makes of `main` into `head` (`mergeMain`, or `mergeMainByRule` told of by
 * `rule`): its problems, none when it is. Its header is exactly `tree`, `parent <head>`, `parent <main>`, `author` and
 * `committer`, the last two the bot (any other line, a signature's `gpgsig` or `gpgsig-sha256`, a `mergetag`, an
 * `encoding`, is a problem); its tree is the one `merge-tree` makes from the two again, under a git directory of its
 * own (`mergeGitDir`); its message is `message`, byte for byte; and `main` was not already in `head`, so a merge was
 * due. Under the rule (`rule.paths`, the conflicted paths recorded), the plain merge must conflict in exactly those
 * paths, so no rule merge is made where none was due, the tree must be `-X theirs`'s (`main` winning each conflicted
 * hunk), and `message` must carry the rule's clause for that many paths (`ruleClause`); told of no rule, `message`
 * must carry none. `commit` is a commit's own id, never a tag's that points at one. Read from the object as it is held
 * (`git cat-file commit`), never through `git log`.
 */
export async function checkRunnerMerge(git: GitSpawn, repo: string, home: string, commit: string, o: { head: string; main: string; bot: Bot; message: string; rule?: { paths: readonly string[] } }): Promise<string[]> {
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
  // The rule's clause: the message held to names the rule for the paths recorded, and only a rule merge's does.
  if (o.rule !== undefined && !o.message.includes(`${ruleClause(o.rule.paths.length)} (`)) problems.push(`the message it is held to doesn't name the rule for ${o.rule.paths.length} path(s), as a rule merge's does`);
  if (o.rule === undefined && o.message.includes(RULE_WORDS)) problems.push("the message it is held to names the rule, where no rule merge was told of");

  // The tree: merge-tree's of the two, made again under a git directory of its own, its objects kept there. With the
  // parents above, this is what proves it brings in nothing but main (and, under the rule, the head's side of nothing
  // but its clean hunks).
  const tree = lines.find((l) => l.startsWith("tree "))?.slice(5) ?? "";
  const d = mergeGitDir(repo, false);
  if ("problem" in d) problems.push(d.problem);
  else {
    try {
      const mg = merger(git, home, d);
      const again = await mergedTree(mg, o.head, o.main);
      if (o.rule === undefined) {
        if ("tree" in again) {
          if (again.tree !== tree) problems.push(`its tree ${oneLine(tree, 12)} is not the merge of the head and main (${again.tree.slice(0, 12)})`);
        } else problems.push("conflict" in again ? `the head and main conflict (${again.conflict.slice(0, 5).join(", ")}), so no merge of them is the runner's` : again.error);
      } else {
        const told = [...new Set(o.rule.paths)].sort();
        if ("tree" in again) problems.push("the head and main merge cleanly, so no rule merge was due");
        else if ("error" in again) problems.push(again.error);
        else {
          const found = [...new Set(again.conflict)].sort();
          if (told.length === 0 || found.join("\0") !== told.join("\0")) problems.push(`the head and main conflict in ${found.length} path(s) (${found.slice(0, 5).join(", ")}), not the ${told.length} recorded (${told.slice(0, 5).join(", ")})`);
        }
        const won = await mergedTree(mg, o.head, o.main, "theirs");
        if ("tree" in won) {
          if (won.tree !== tree) problems.push(`its tree ${oneLine(tree, 12)} is not the rule's merge of the head and main, main's side winning each conflicted hunk (${won.tree.slice(0, 12)})`);
        } else problems.push("conflict" in won ? `the head and main still conflict with main's side winning (${won.conflict.slice(0, 5).join(", ")}), so no rule merge of them is the runner's` : won.error);
      }
    } finally {
      dropMergeGitDir(d);
    }
  }

  // A merge where none was due: main already in the head.
  const anc = await g(["merge-base", "--is-ancestor", o.main, o.head]);
  if (anc.code === 0) problems.push(`main ${o.main.slice(0, 12)} is already in the head, so no merge was due`);
  else if (anc.code !== 1) problems.push(`reading whether main is in the head failed: ${oneLine(anc.stderr, 160) || `exit ${anc.code}`}`);
  return problems;
}
