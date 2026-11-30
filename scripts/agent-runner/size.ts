/**
 * size.ts — what bounds the runner's reads of a worker's branch (SMD-4635). A bundle is compressed, so its size says
 * little about what it expands to: a 255 KiB bundle of four 256 MiB files of `a\n` passed the copy-in, the verify and
 * the import, and its diff was a 1.6 GB string. So once a branch is imported, and before any diff of it is taken, the run
 * checks the branch against bounds that hold every later read: the review's diff, the gate's reads of every commit
 * (SMD-4573) and its secret scan of every commit's patch.
 *
 *   - sizeProblem: at most COMMITS_CAP commits, each with one parent; each commit object at most COMMIT_OBJECT_CAP; no
 *     blob any commit adds or changes over FILE_CAP, the gate's "no file over 1 MB", in an intermediate commit too; and
 *     the commits' own patches, summed, at most PATCH_CAP. Each read it makes is bounded itself.
 *   - boundedDiff: the net diff, read up to the size cap and no further.
 *
 * A branch over a bound is a work failure before any diff is written, any review session starts, or the gate reads it.
 * The caps sit far above what this repo's branches take: over 150 merged PRs (2026-11-30), at most 29 commits, a 17 KB
 * commit object, 1.9 MB of patches and a 712 KB net diff. Pure over an injected git (gate.ts's GitRun), so it runs on
 * fixtures.
 */

import type { GitRun } from "./gate.ts";
import { oneLine } from "./text.ts";

/** The gate's per-file rule (gate.ts checkDiff, "no file over 1 MB"), here applied to every commit's blobs before any read of their content. */
export const FILE_CAP = 1_000_000;
/** The most commits a branch may hold over its base. */
export const COMMITS_CAP = 100;
/** The largest commit object (its header lines and message) a branch may hold. */
export const COMMIT_OBJECT_CAP = 64 * 1024;
/** The most bytes of patch all the branch's commits may print, summed: the gate's secret scan reads each commit's. */
export const PATCH_CAP = 16 * 1024 * 1024;
/** The most bytes a listing (the commits, a commit's tree) may print. */
export const LISTING_CAP = 16 * 1024 * 1024;

const shown = (s: string): string => oneLine(s, 300);

/** A commit's tree as `ls-tree -r -l -z` lists it: each path's mode, object id and size (`-` for no blob). */
function treeOf(git: GitRun, bareRepo: string, rev: string): Map<string, { mode: string; id: string; size: number }> | string {
  const r = git(["-C", bareRepo, "ls-tree", "-r", "-l", "-z", "--full-tree", rev], { maxBytes: LISTING_CAP });
  if (r.overflow) return `the tree of ${rev.slice(0, 12)} lists more than ${LISTING_CAP} bytes`;
  if (r.code !== 0) return `the tree of ${rev.slice(0, 12)} couldn't be listed: ${shown(r.stderr)}`;
  const tree = new Map<string, { mode: string; id: string; size: number }>();
  for (const entry of r.stdout.split("\0")) {
    if (entry === "") continue;
    // `<mode> SP <type> SP <id> SP+ <size> TAB <path>`: the path is the rest after the first tab, whatever it holds.
    const tab = entry.indexOf("\t");
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\S+)$/.exec(tab < 0 ? "" : entry.slice(0, tab));
    if (m === null) return `the tree of ${rev.slice(0, 12)} has an entry the runner couldn't read`;
    tree.set(entry.slice(tab + 1), { mode: m[1], id: m[3], size: m[4] === "-" ? 0 : Number(m[4]) });
  }
  return tree;
}

/**
 * Whether the branch `base..head` stays within the bounds every later read of it relies on, or why not. It reads the
 * commit list, each commit object's size, each commit's tree (with every blob's size, so no blob's content is read to
 * learn it), and each commit's own patch, summed, each read bounded by a cap. A blob over FILE_CAP is refused before any
 * patch is printed, so git never diffs one.
 */
export function sizeProblem(git: GitRun, bareRepo: string, base: string, head: string): string | null {
  const list = git(["-C", bareRepo, "rev-list", "--reverse", "--parents", `--max-count=${COMMITS_CAP + 1}`, `${base}..${head}`], { maxBytes: LISTING_CAP });
  if (list.overflow || list.code !== 0) return `its commits couldn't be listed: ${list.overflow ? "the listing ran past its cap" : shown(list.stderr)}`;
  const commits = list.stdout.split("\n").filter((l) => l !== "").map((l) => l.split(" "));
  if (commits.length > COMMITS_CAP) return `it holds more than ${COMMITS_CAP} commits over the base`;
  // Each commit's tree, kept for its child: a commit is read against its own parent's tree, which for the first is
  // the commit the branch started from, not necessarily the base.
  const trees = new Map<string, Map<string, { mode: string; id: string; size: number }>>();
  const treeAt = (rev: string) => {
    const known = trees.get(rev);
    if (known) return known;
    const t = treeOf(git, bareRepo, rev);
    if (typeof t !== "string") trees.set(rev, t);
    return t;
  };
  let patch = 0;
  for (const [commit, ...parents] of commits) {
    const short = commit.slice(0, 12);
    // The gate refuses a merge and a root (checkBranch); the patch of either is no single parent's diff, so it is refused here first.
    if (parents.length !== 1) return `commit ${short} has ${parents.length} parents, not one`;
    const size = git(["-C", bareRepo, "cat-file", "-s", commit]);
    const bytes = Number(size.stdout.trim());
    if (size.code !== 0 || size.stdout.trim() === "" || !Number.isFinite(bytes)) return `commit ${short}'s size couldn't be read: ${shown(size.stderr)}`;
    if (bytes > COMMIT_OBJECT_CAP) return `commit ${short}'s object is ${bytes} bytes, over ${COMMIT_OBJECT_CAP}`;
    const parentTree = treeAt(parents[0]);
    if (typeof parentTree === "string") return parentTree;
    const tree = treeAt(commit);
    if (typeof tree === "string") return tree;
    const big: string[] = [];
    for (const [path, entry] of tree) {
      // A blob this commit adds or changes: not the same object at the same path in its parent.
      if (entry.size > FILE_CAP && parentTree.get(path)?.id !== entry.id) big.push(`${shown(path).slice(0, 120)} (${entry.size} bytes)`);
    }
    if (big.length) return `commit ${short} adds or changes a file over ${FILE_CAP} bytes: ${big.slice(0, 5).join(", ")}${big.length > 5 ? ", …" : ""}`;
    // The patch the gate's secret scan reads (gate.ts checkSecrets), with its flags, bounded by what is left of the cap.
    const room = PATCH_CAP - patch;
    const show = git(["-C", bareRepo, "show", "--text", "--no-ext-diff", "--no-textconv", "--format=", commit], { maxBytes: room });
    if (show.overflow) return `its commits' patches come to more than ${PATCH_CAP} bytes (by commit ${short})`;
    if (show.code !== 0) return `commit ${short}'s patch couldn't be read: ${shown(show.stderr)}`;
    patch += Buffer.byteLength(show.stdout);
  }
  return null;
}

/**
 * The net diff `base..head`, with the gate's own flags (gate.ts checkDiff): --text, no external diff, no textconv. It
 * is read up to `capBytes` and no further: a diff over the cap would fail the gate's size check, so it is refused here,
 * with no more of it held than the cap.
 */
export function boundedDiff(git: GitRun, bareRepo: string, base: string, head: string, capBytes: number): { ok: true; text: string } | { ok: false; problem: string } {
  const d = git(["-C", bareRepo, "diff", "--text", "--no-ext-diff", "--no-textconv", base, head], { maxBytes: capBytes });
  if (d.overflow) return { ok: false, problem: `the diff is over the size cap of ${capBytes} bytes` };
  if (d.code !== 0) return { ok: false, problem: shown(d.stderr) };
  return { ok: true, text: d.stdout };
}
