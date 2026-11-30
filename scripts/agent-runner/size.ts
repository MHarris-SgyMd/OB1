/**
 * size.ts — what bounds the runner's reads of a worker's branch (SMD-4635). A bundle is compressed, so its size says
 * little about what it expands to: a 255 KiB bundle of four 256 MiB files of `a\n` passed the copy-in, the verify and
 * the import, and its diff was a 1.6 GB string. So once a branch is imported, and before any diff of it is taken, the run
 * checks the branch against bounds that hold every later read: the review's diff, the gate's reads of every commit
 * (SMD-4573) and its secret scan of every commit's patch.
 *
 *   - sizeProblem: at most COMMITS_CAP commits, each with one parent; each commit object at most COMMIT_OBJECT_CAP; no
 *     blob any commit adds or changes over FILE_CAP, the gate's "no file over 1 MB", in an intermediate commit too; the
 *     distinct blobs those commits add or change at most BLOBS_CAP in all and FILES_CAP in number; and the commits' own
 *     patches, summed, at most PATCH_CAP. Each read it makes is bounded itself, a listing by LISTING_CAP.
 *   - boundedDiff: the net diff, read up to the size cap and no further.
 *
 * A branch over a bound is a work failure before any diff is written, any review session starts, or the gate reads it.
 * The caps sit far above what this repo's branches take: over 150 merged PRs (2026-11-30), at most 29 commits, a 17 KB
 * commit object, 1.9 MB of patches and a 712 KB net diff. Pure over an injected git (gate.ts's GitRun), so it runs on
 * fixtures.
 */

import type { GitRun } from "./gate.ts";
import { shownText } from "./guard.ts";

/** The gate's per-file rule (gate.ts checkDiff, "no file over 1 MB"), here applied to every commit's blobs before any read of their content. */
export const FILE_CAP = 1_000_000;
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
 * The most bytes a listing (the commits, a commit's tree) may print. A tree is held, parsed, while its child is read: at
 * most two at once (sizeProblem).
 */
export const LISTING_CAP = 4 * 1024 * 1024;
/**
 * The most bytes the distinct blobs the branch's commits add or change (regular files, a mode change included) may come
 * to: the gate reads each of those whole, once by its id, for a NUL (gate.ts checkDiff), however small its patch.
 */
export const BLOBS_CAP = 64 * 1024 * 1024;
/**
 * The most distinct blobs the commits may add or change, counted as BLOBS_CAP sums them: the gate starts two git
 * processes for each (gate.ts checkDiff readBlob), so a branch under every byte cap could still keep it busy for an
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
  file: `a file over ${FILE_CAP} bytes in a commit`,
  tree: `a commit's file listing over ${LISTING_CAP} bytes`,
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
type Tree = Map<string, { mode: string; id: string; size: number }>;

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
function treeOf(git: GitRun, bareRepo: string, rev: string, ofBranch: boolean): Tree | SizeRefusal {
  const r = git(["-C", bareRepo, "ls-tree", "-r", "-l", "-z", "--full-tree", rev], { maxBytes: LISTING_CAP });
  const over = past(r, LISTING_CAP);
  const short = rev.slice(0, 12);
  // A listing past its cap in a commit of the branch is a bound the branch is over. In the commit it started from
  // (main's, not necessarily the base) it is the runner's: no worker wrote it, so no run could pass. A read that failed
  // is the runner's too.
  if (over === "stdout" && ofBranch) return no("tree", `the tree of ${short} lists more than ${LISTING_CAP} bytes`);
  if (over === "stdout") return no("unread", `the tree of ${short}, the commit the branch started from, lists more than ${LISTING_CAP} bytes`);
  if (over) return no("unread", `the tree of ${short} couldn't be listed: ${unreadWhy(over, LISTING_CAP)}`);
  if (r.code !== 0) return no("unread", `the tree of ${short} couldn't be listed: ${shown(r.stderr)}`);
  const tree: Tree = new Map();
  for (const entry of r.stdout.split("\0")) {
    if (entry === "") continue;
    // `<mode> SP <type> SP <id> SP+ <size> TAB <path>`: the path is the rest after the first tab, whatever it holds.
    const tab = entry.indexOf("\t");
    // The size is digits or `-` (no blob): anything else is no number to sum, and would turn the totals' checks off.
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)$/.exec(tab < 0 ? "" : entry.slice(0, tab));
    if (m === null) return no("unread", `the tree of ${short} has an entry the runner couldn't read`);
    tree.set(entry.slice(tab + 1), { mode: m[1], id: m[3], size: m[4] === "-" ? 0 : Number(m[4]) });
  }
  return tree;
}

/**
 * Whether the branch `base..head` stays within the bounds every later read of it relies on, or which bound it is over
 * and why. It reads the commit list, each commit object's size, each commit's tree (with every blob's size, so no
 * blob's content is read to learn it), and each commit's own patch, summed as the gate holds it. Each read whose answer
 * can grow is bounded by a cap (a commit's size is a number). A blob a commit adds or changes over FILE_CAP is refused
 * before any patch is printed, so git never diffs one; an old blob a commit deletes or shrinks is diffed, under the
 * patch cap.
 */
export function sizeProblem(git: GitRun, bareRepo: string, base: string, head: string): SizeRefusal | null {
  const list = git(["-C", bareRepo, "rev-list", "--reverse", "--parents", `--max-count=${COMMITS_CAP + 1}`, `${base}..${head}`], { maxBytes: LISTING_CAP });
  const listOver = past(list, LISTING_CAP);
  // At most 101 commits are listed, so only a commit's parents (an octopus merge) can run the listing past its cap.
  if (listOver === "stdout") return no("parents", `its commit listing runs past ${LISTING_CAP} bytes: a commit with that many parents`);
  if (listOver || list.code !== 0) return no("unread", `its commits couldn't be listed: ${listOver ? unreadWhy(listOver, LISTING_CAP) : shown(list.stderr)}`);
  const commits = list.stdout.split("\n").filter((l) => l !== "").map((l) => l.split(" "));
  if (commits.length > COMMITS_CAP) return no("commits", `it holds more than ${COMMITS_CAP} commits over the base`);
  // A commit is read against its own parent's tree, which for the first is the commit the branch started from, not
  // necessarily the base. The last commit's tree is kept for its child, and no other: two parsed trees at most at once.
  let last: { rev: string; tree: Tree } | null = null;
  const ofBranch = new Set(commits.map(([c]) => c));
  const treeAt = (rev: string) => (last?.rev === rev ? last.tree : treeOf(git, bareRepo, rev, ofBranch.has(rev)));
  let patch = 0;
  // The blobs the gate reads whole (gate.ts checkDiff readBlob), each once by its id: their sizes summed, and their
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
      if (entry.size > FILE_CAP) big.push(`${shown(path, 120)} (${entry.size} bytes)`);
      // A symlink's or a submodule's is never read whole by the gate; any other blob is.
      else if (entry.mode !== "120000" && entry.mode !== "160000" && !read.has(entry.id)) {
        read.add(entry.id);
        blobs += entry.size;
      }
    }
    if (big.length) return no("file", `commit ${short} adds or changes a file over ${FILE_CAP} bytes: ${big.slice(0, 5).join(", ")}${big.length > 5 ? ", …" : ""}`);
    if (blobs > BLOBS_CAP) return no("blobs", `the files its commits add or change come to more than ${BLOBS_CAP} bytes (by commit ${short})`);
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
