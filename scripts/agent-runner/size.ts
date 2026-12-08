/**
 * size.ts — what bounds the runner's reads of a worker's branch (SMD-4635). A bundle is compressed, so its size says
 * little about what it expands to: a 255 KiB bundle of four 256 MiB files of `a\n` passed the copy-in, the verify and
 * the import, and its diff was a 1.6 GB string. So once a branch is imported, and before any diff of it is taken, the run
 * checks the branch against bounds that hold every later read: the review's diff, the gate's reads of every commit
 * (SMD-4573) and its secret scan of every commit's patch.
 *
 *   - sizeProblem: at most COMMITS_CAP commits, each with one parent; each commit object at most COMMIT_OBJECT_CAP; no
 *     blob any commit adds or changes over FILE_CAP, in an intermediate commit too, but where the base holds a file over
 *     it at that path, grown by at most GROWTH_CAP (fileCapProblem, the gate's own rule, SMD-4967); the distinct blobs
 *     those commits add or change at most BLOBS_CAP in all and FILES_CAP in number; no two paths in a commit's tree
 *     that read as one name (parseTree, SMD-4967); and the commits' own patches, summed, at most PATCH_CAP. Each read
 *     it makes is bounded itself, a listing by LISTING_CAP.
 *   - boundedDiff: the net diff, read up to the size cap and no further.
 *
 * A branch over a bound is a work failure before any diff is written, any review session starts, or the gate reads it.
 * The caps sit far above what this repo's branches take: over 150 merged PRs (2026-11-30), at most 29 commits, a 17 KB
 * commit object, 1.9 MB of patches and a 712 KB net diff. Pure over an injected git (gate.ts's GitRun), so it runs on
 * fixtures.
 */

import type { GitRun } from "./gate.ts";
import { shownText } from "./guard.ts";

/**
 * The per-file cap (fileCapProblem), the gate's (gate.ts checkDiff, FILE_CHECK), here applied to every commit's blobs
 * before any read of their content.
 */
export const FILE_CAP = 1_000_000;
/**
 * How far a file the base already holds over FILE_CAP may grow past its size there, in any commit of the branch
 * (SMD-4967). Four of the repo's source files are over FILE_CAP (the suites and the consistency checker), so a worker
 * fixing one edits a file that size; this bounds what it adds. One merged change in 377 to those files grew one by
 * more (changes/smd-4967.md says how they were counted).
 */
export const GROWTH_CAP = 256 * 1024;
/** The most commits a branch may hold over its base. */
export const COMMITS_CAP = 100;
/** The largest commit object (its header lines and message) a branch may hold. */
export const COMMIT_OBJECT_CAP = 64 * 1024;
/**
 * The most bytes of patch all the branch's commits may print, summed as the gate holds them: its secret scan reads each
 * commit's decoded, where an invalid UTF-8 byte counts three. Each read's own bound is in the bytes git writes.
 */
export const PATCH_CAP = 16 * 1024 * 1024;
/**
 * The most bytes a listing (the commits, a commit's tree) may print. A tree is held, parsed, while its child is read,
 * and the base's throughout: at most three at once (sizeProblem).
 */
export const LISTING_CAP = 4 * 1024 * 1024;
/**
 * The most bytes the distinct blobs the branch's commits add or change (regular files, a mode change included) may come
 * to: the gate reads each of those whole, once by its id, for a NUL (gate.ts checkDiff), however small its patch. Each
 * edit of a file the base holds over FILE_CAP is such a blob, whole: 256 MiB holds about 70 versions of
 * `db/test-live.ts` (3.6 MB), where a run's worker makes one to three commits (SMD-4967).
 */
export const BLOBS_CAP = 256 * 1024 * 1024;
/**
 * The most distinct blobs the commits may add or change, counted as BLOBS_CAP sums them: the gate starts two git
 * processes for each (gate.ts checkDiff, sizeOf and nulIn), so a branch under every byte cap could still keep it busy for an
 * hour. This repo's branches change at most 173 (2026-11-30).
 */
export const FILES_CAP = 2_000;

/**
 * Which bound a branch is over, in the runner's own words: the hand-back comment names it (live.ts), and holds no text
 * of the worker's, as a file name would be.
 */
export const BOUND_WORDS = {
  commits: `more than ${COMMITS_CAP} commits`,
  parents: "a commit with no parent or more than one",
  object: `a commit object over ${COMMIT_OBJECT_CAP} bytes`,
  file: `a file over ${FILE_CAP} bytes in a commit: new at that path, pushed over from the base's size, grown more than ${GROWTH_CAP} bytes past it, at a path that may not be UTF-8, or not a regular file`,
  tree: `a commit's file listing over ${LISTING_CAP} bytes`,
  names: "two paths in a commit that read as one name (a byte that isn't UTF-8)",
  patches: `its commits' patches over ${PATCH_CAP} bytes in all`,
  blobs: `the files its commits add or change over ${BLOBS_CAP} bytes in all`,
  files: `more than ${FILES_CAP} files added or changed in all`,
  diff: "its diff over the size cap",
  unread: "a read of it that failed or ran past its bound",
} as const;
export type Bound = keyof typeof BOUND_WORDS;
/** A branch over a bound: which, and the problem in full (the record's note; it may name the worker's files, shown printable). */
export type SizeRefusal = { bound: Bound; problem: string };
/** A commit's tree, by path: each entry's mode, object id and size. */
export type Tree = Map<string, { mode: string; id: string; size: number }>;

/** A regular file's mode, executable or not: what a blob is read as, and what the base must hold for fileCapProblem. */
const REGULAR = /^100(644|755)$/;

/**
 * Why a blob of `bytes` with `mode`, at `path`, which the base holds as `onBase` (its entry in the base's tree, if any),
 * is over the per-file cap, in words naming its size on the base and in the branch and the rule it broke; null if it
 * isn't (SMD-4967). CLAUDE.md refuses binary blobs over 1 MB; the gate refuses any binary file (a NUL) and any refused
 * type on checks of their own, so this rule passes a regular file the base holds over FILE_CAP whatever it holds, and
 * the gate refuses a binary one. Paths are compared as the runner reads them, decoded: two paths in one tree that
 * decode to one name are refused before this rule is asked (parseTree), and a path holding U+FFFD, which a path of
 * other bytes in another tree (the base's) may decode to, takes no allowance. It refuses:
 *   - a file over FILE_CAP that isn't a regular file in the branch (a symlink or a gitlink: git reads any other mode
 *     as 100644 or 100755);
 *   - one at a path holding U+FFFD: the base's `big\xff.ts`, deleted in the commit that adds `big\xfe.ts`, reads as
 *     the same name, so the new file would take the old one's allowance (the gate refuses the path too);
 *   - one the base holds no regular file at, under the same path (new in the branch, or a copy of the base's big file
 *     under another name);
 *   - one the base holds at FILE_CAP or under, pushed over it;
 *   - one the base holds over FILE_CAP, grown more than GROWTH_CAP past its size there, in any commit.
 * A text file the base already holds over FILE_CAP may be edited within that bound: the suites and the consistency
 * checker are such files, and a worker fixing one edits it.
 */
export function fileCapProblem(path: string, bytes: number, mode: string, onBase: { mode: string; size: number } | undefined): string | null {
  if (bytes <= FILE_CAP) return null;
  if (!REGULAR.test(mode)) return `${bytes} bytes, mode ${mode}: not a regular file${onBase === undefined ? "" : `, ${onBase.size} on the base`}`;
  if (path.includes("\uFFFD")) return `${bytes} bytes, at a path holding U+FFFD (a byte that isn't UTF-8, or U+FFFD itself)`;
  if (onBase === undefined || !REGULAR.test(onBase.mode)) return `${bytes} bytes, and no regular file over ${FILE_CAP} bytes at that path on the base`;
  if (onBase.size <= FILE_CAP) return `${bytes} bytes, ${onBase.size} on the base: pushed over ${FILE_CAP}`;
  if (bytes - onBase.size > GROWTH_CAP) return `${bytes} bytes, ${onBase.size} on the base: grown more than ${GROWTH_CAP}`;
  return null;
}

/**
 * Parses `git ls-tree -r -l -z --full-tree <rev>`: each path's mode, object id and size (0 where ls-tree prints `-`, no
 * blob). `unparsed` when an entry doesn't parse, for the caller to fail. `twins` when two paths read as one name: git
 * keeps a path as bytes and the runner reads it as UTF-8, so two paths whose bytes aren't UTF-8 (`p\xfe`, `p\xff`) both
 * decode to `p\uFFFD`, and keyed by it one entry would hide the other from every bound here (SMD-4967).
 */
export function parseTree(zOutput: string): Tree | "unparsed" | "twins" {
  const tree: Tree = new Map();
  for (const entry of zOutput.split("\0")) {
    if (entry === "") continue;
    // `<mode> SP <type> SP <id> SP+ <size> TAB <path>`: the path is the rest after the first tab, whatever it holds.
    const tab = entry.indexOf("\t");
    // The size is digits or `-` (no blob): anything else is no number to sum, and would turn the totals' checks off.
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)$/.exec(tab < 0 ? "" : entry.slice(0, tab));
    if (m === null) return "unparsed";
    const path = entry.slice(tab + 1);
    if (tree.has(path)) return "twins";
    tree.set(path, { mode: m[1], id: m[3], size: m[4] === "-" ? 0 : Number(m[4]) });
  }
  return tree;
}

/** Text from git or the worker (stderr, a path) as the record shows it: printable, the gate's way (guard.ts shownText). */
const shown = (s: string, max = 300): string => shownText(s, max);
/** The bytes git wrote to stdout, as read: not the decoded string's length, which an invalid UTF-8 byte triples. */
const bytesOf = (r: ReturnType<GitRun>): number => r.stdoutBytes ?? Buffer.byteLength(r.stdout);
/**
 * A bounded read's way past its bound, or null: its stdout, or git's stderr, since Bun stops git when either passes
 * `maxBuffer`. Checked before the exit code: git may have exited 0 with its whole answer by the time Bun reads it. An
 * answer read under another bound than the one asked (`boundBytes`), or none, came from a git that dropped it (a
 * wrapper that passes on the args alone): it is refused, so a bound lost on the way fails loudly rather than reading whole.
 */
const past = (r: ReturnType<GitRun>, max: number): "stdout" | "stderr" | "unbounded" | null =>
  r.boundBytes !== max ? "unbounded" : r.overflow ? (bytesOf(r) > max ? "stdout" : "stderr") : null;
/** Why a bounded read failed, past its bound by git's messages or by a git that took none. */
const unreadWhy = (over: "stderr" | "unbounded", max: number): string => (over === "stderr" ? `git's messages ran past ${max} bytes` : "the git it was given took no bound");
/** A refusal: its bound, and the problem in full. */
const no = (bound: Bound, problem: string): SizeRefusal => ({ bound, problem });

/**
 * A commit's tree as `ls-tree -r -l -z` lists it: each path's mode, object id and size (0 where ls-tree prints `-`, no
 * blob); or the refusal, when its listing is past its cap or can't be read.
 */
function treeOf(git: GitRun, bareRepo: string, rev: string, whose: "branch" | "base" | "start"): Tree | SizeRefusal {
  const r = git(["-C", bareRepo, "ls-tree", "-r", "-l", "-z", "--full-tree", rev], { maxBytes: LISTING_CAP });
  const over = past(r, LISTING_CAP);
  const short = rev.slice(0, 12);
  const ofBranch = whose === "branch";
  /** The tree, named for the record: the base's, or the commit the branch started from (main's, in a run the base). */
  const theTree = whose === "base" ? `the base's tree (${short})` : `the tree of the commit the branch started from (${short})`;
  // A listing past its cap in a commit of the branch is a bound the branch is over. In the base, or the commit it
  // started from, it is the runner's: no worker wrote it, so no run could pass. A read that failed is the runner's too.
  if (over === "stdout" && ofBranch) return no("tree", `the tree of ${short} lists more than ${LISTING_CAP} bytes`);
  if (over === "stdout") return no("unread", `${theTree} lists more than ${LISTING_CAP} bytes`);
  if (over) return no("unread", `the tree of ${short} couldn't be listed: ${unreadWhy(over, LISTING_CAP)}`);
  if (r.code !== 0) return no("unread", `the tree of ${short} couldn't be listed: ${shown(r.stderr)}`);
  const tree = parseTree(r.stdout);
  if (tree === "unparsed") return no("unread", `the tree of ${short} has an entry the runner couldn't read`);
  // Twins in a commit of the branch are the worker's; in the base, or the commit it started from, the runner's.
  if (tree === "twins" && ofBranch) return no("names", `the tree of ${short} holds two paths that read as one name: a byte that isn't UTF-8`);
  if (tree === "twins") return no("unread", `${theTree} holds two paths that read as one name`);
  return tree;
}

/**
 * Whether the branch `base..head` stays within the bounds every later read of it relies on, or which bound it is over
 * and why. It reads the commit list, each commit object's size, each commit's tree (with every blob's size, so no
 * blob's content is read to learn it), and each commit's own patch, summed as the gate holds it. Each read whose answer
 * can grow is bounded by a cap (a commit's size is a number). A blob a commit adds or changes over FILE_CAP is refused
 * before any patch is printed, so git never diffs one, unless the base holds a file over it at that path and it grew
 * within GROWTH_CAP (fileCapProblem); an old blob a commit deletes or shrinks is diffed, under the patch cap.
 * `blobsCap` is BLOBS_CAP but in the self-check, which holds that bound at a smaller cap rather than write hundreds of
 * megabytes of fixtures.
 */
export function sizeProblem(git: GitRun, bareRepo: string, base: string, head: string, blobsCap: number = BLOBS_CAP): SizeRefusal | null {
  // A cap that is no positive number (NaN, Infinity) would switch the bound off: the caller's, not the branch's.
  if (!Number.isFinite(blobsCap) || blobsCap < 1) return no("unread", `the blobs' cap (${blobsCap}) is not a positive number of bytes`);
  const list = git(["-C", bareRepo, "rev-list", "--reverse", "--parents", `--max-count=${COMMITS_CAP + 1}`, `${base}..${head}`], { maxBytes: LISTING_CAP });
  const listOver = past(list, LISTING_CAP);
  // At most 101 commits are listed, so only a commit's parents (an octopus merge) can run the listing past its cap.
  if (listOver === "stdout") return no("parents", `its commit listing runs past ${LISTING_CAP} bytes: a commit with that many parents`);
  if (listOver || list.code !== 0) return no("unread", `its commits couldn't be listed: ${listOver ? unreadWhy(listOver, LISTING_CAP) : shown(list.stderr)}`);
  const commits = list.stdout.split("\n").filter((l) => l !== "").map((l) => l.split(" "));
  if (commits.length > COMMITS_CAP) return no("commits", `it holds more than ${COMMITS_CAP} commits over the base`);
  // The base's tree, for the per-file cap (fileCapProblem): held throughout, and the first commit's parent's when the
  // branch started from the base, as it does in a run.
  const ofBranch = new Set(commits.map(([c]) => c));
  const baseTree = treeOf(git, bareRepo, base, "base");
  if (!(baseTree instanceof Map)) return baseTree;
  // A commit is read against its own parent's tree, which for the first is the commit the branch started from, not
  // necessarily the base. The last commit's tree is kept for its child, and no other: three parsed trees at most at
  // once, the base's among them.
  let last: { rev: string; tree: Tree } | null = { rev: base, tree: baseTree };
  const treeAt = (rev: string) => (last?.rev === rev ? last.tree : treeOf(git, bareRepo, rev, ofBranch.has(rev) ? "branch" : "start"));
  let patch = 0;
  // The blobs the gate reads whole (gate.ts checkDiff nulIn), each once by its id: their sizes summed, and their
  // number counted (FILES_CAP).
  const read = new Set<string>();
  let blobs = 0;
  for (const [commit, ...parents] of commits) {
    const short = commit.slice(0, 12);
    // The gate refuses a merge and a root (checkBranch); the patch of either is no single parent's diff, so it is
    // refused here first.
    if (parents.length !== 1) return no("parents", `commit ${short} has ${parents.length} parents, not one`);
    const size = git(["-C", bareRepo, "cat-file", "-s", commit]);
    const sizeText = size.stdout.trim();
    const bytes = Number(sizeText);
    if (size.code !== 0 || sizeText === "" || !Number.isFinite(bytes)) return no("unread", `commit ${short}'s size couldn't be read: ${shown(size.stderr)}`);
    if (bytes > COMMIT_OBJECT_CAP) return no("object", `commit ${short}'s object is ${bytes} bytes, over ${COMMIT_OBJECT_CAP}`);
    const parentTree = treeAt(parents[0]);
    if (!(parentTree instanceof Map)) return parentTree;
    const tree = treeAt(commit);
    if (!(tree instanceof Map)) return tree;
    const big: string[] = [];
    for (const [path, entry] of tree) {
      // A blob this commit adds or changes, as the gate's diff-tree lists it: not the same object with the same mode at
      // the same path in its parent (a mode change alone is listed, and its blob read).
      const was = parentTree.get(path);
      if (was?.id === entry.id && was.mode === entry.mode) continue;
      const over = fileCapProblem(path, entry.size, entry.mode, baseTree.get(path));
      if (over !== null) big.push(`${shown(path, 120)} (${over})`);
      // A symlink's or a submodule's is never read whole by the gate; any other blob is, one the base holds over
      // FILE_CAP too (the gate reads it for a NUL).
      else if (entry.mode !== "120000" && entry.mode !== "160000" && !read.has(entry.id)) {
        read.add(entry.id);
        blobs += entry.size;
      }
    }
    if (big.length) return no("file", `commit ${short} adds or changes a file over ${FILE_CAP} bytes beyond the base's: ${big.slice(0, 5).join("; ")}${big.length > 5 ? "; …" : ""}`);
    if (blobs > blobsCap) return no("blobs", `the files its commits add or change come to more than ${blobsCap} bytes (by commit ${short})`);
    if (read.size > FILES_CAP) return no("files", `its commits add or change more than ${FILES_CAP} files (by commit ${short})`);
    last = { rev: commit, tree };
    // The patch the gate's secret scan reads (gate.ts checkSecrets), with its flags, bounded by what is left of the cap.
    // A bound of nothing is no bound to Bun (a maxBuffer of 0 reads all): with the cap used up, the next patch is
    // refused unread.
    const room = PATCH_CAP - patch;
    if (room < 1) return no("patches", `its commits' patches reach ${PATCH_CAP} bytes before commit ${short}`);
    const show = git(["-C", bareRepo, "show", "--text", "--no-ext-diff", "--no-textconv", "--format=", commit], { maxBytes: room });
    const showOver = past(show, room);
    if (showOver === "stdout") return no("patches", `its commits' patches come to more than ${PATCH_CAP} bytes (by commit ${short})`);
    // Bun bounds stderr by the same `room`: near the cap, a warning git prints first stops it there, so it is the cap's.
    if (showOver === "stderr") return no("patches", `its commits' patches reach ${PATCH_CAP} bytes by commit ${short}: git's messages ran past the ${room} bytes left`);
    if (showOver) return no("unread", `commit ${short}'s patch couldn't be read: ${unreadWhy(showOver, room)}`);
    if (show.code !== 0) return no("unread", `commit ${short}'s patch couldn't be read: ${shown(show.stderr)}`);
    // Summed as the gate holds it, decoded: never less than what git wrote, so the next read's bound stays inside the cap.
    patch += Buffer.byteLength(show.stdout);
    if (patch > PATCH_CAP) return no("patches", `its commits' patches come to more than ${PATCH_CAP} bytes as the gate holds them (by commit ${short})`);
  }
  return null;
}

/**
 * The net diff `base..head`, with the gate's own flags (gate.ts checkDiff): --text, no external diff, no textconv. It
 * is read up to `capBytes` and no further, and then measured as the gate measures it (the decoded text's UTF-8 length):
 * a diff over the cap would fail the gate's size check, so it is refused here, with no more of it held than the cap.
 */
export function boundedDiff(git: GitRun, bareRepo: string, base: string, head: string, capBytes: number): { ok: true; text: string } | ({ ok: false } & SizeRefusal) {
  // A bound of nothing is no bound to Bun: no cap below a byte is taken. The cap is the runner's setting, not the
  // worker's branch: a read the runner couldn't make, not a bound the branch is over.
  if (!(capBytes >= 1)) return { ok: false, bound: "unread", problem: `the size cap (${capBytes}) is not a positive number of bytes` };
  const d = git(["-C", bareRepo, "diff", "--text", "--no-ext-diff", "--no-textconv", base, head], { maxBytes: capBytes });
  const over = past(d, capBytes);
  if (over === "stdout") return { ok: false, bound: "diff", problem: `the diff is over the size cap of ${capBytes} bytes` };
  if (over) return { ok: false, bound: "unread", problem: `the diff couldn't be read: ${unreadWhy(over, capBytes)}` };
  if (d.code !== 0) return { ok: false, bound: "unread", problem: shown(d.stderr) };
  // The gate's own measure (gate.ts checkDiff): an invalid UTF-8 byte, read as U+FFFD, counts three there.
  const measured = Buffer.byteLength(d.stdout);
  if (measured > capBytes) return { ok: false, bound: "diff", problem: `the diff is over the size cap of ${capBytes} bytes as the gate measures it (${measured})` };
  return { ok: true, text: d.stdout };
}
