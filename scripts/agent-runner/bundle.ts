/**
 * bundle.ts — verify and import a session's branch bundle (SMD-4087 cut 2b-2b-1; docs/agent-runner.md, "A run, step by
 * step" step 6). The worker session hands its work back as a git bundle it writes into the run's temp directory; the
 * bundle is untrusted, like everything the session produced. The runner checks it is a plain bundle of exactly the run's
 * one branch, then imports that branch into its bare repository, where the gate (gate.ts) reads it as data. No session
 * runs here; the orchestration that produces the bundle and calls this is cut 2b-2b-2.
 *
 * The checks (docs step 6): a regular file, opened without following a link, so a session can't aim the path at
 * something else or block the open on a fifo; `git bundle verify` in the bare repository, so it is a real bundle whose
 * prerequisites the base commit supplies; and exactly one ref, refs/heads/agent/smd-<n>-<slug>, the run's branch, so a
 * second ref can't sneak a commit in. The import fetches that one ref with fetch.fsckObjects, so a malformed or
 * malicious object is refused on the way in.
 */

import { closeSync, constants, fstatSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { GitRun } from "./gate.ts";
import { oneLine } from "./text.ts";
import { shownText } from "./guard.ts";

/**
 * The most a session's bundle may weigh. The worker bundles its whole branch, history and all (brief.ts): this repo's is
 * about 184 MiB in 2026-11, so the cap leaves room to grow while bounding what one run can write to the runner's disk.
 */
export const BUNDLE_CAP = 1 << 30;
/** How far into the file a bundle's header must end, and the signature line it starts with (bundle formats 2 and 3). */
const HEADER_MAX = 64 * 1024;
const BUNDLE_SIGNATURE = /^# v[23] git bundle\n/;

/**
 * Copy the session's bundle to `dest`, in the run's own directory, once: the source opened without following a link
 * (and without blocking on a fifo), a regular file, read from that one open file; `dest` made new, owner-only, never
 * through a link. Everything after reads the copy, so a process the session left behind can't swap the bundle between
 * the runner's verify, its import and what it keeps. Whatever was at `dest` is taken out first. A file over `cap`, or
 * one that doesn't open with a bundle's header, is refused before any byte is written; the copy reads no more than the
 * size the file had when opened. A sparse file the session made costs it nothing: copied whole it would fill the disk
 * the stable brain shares, and verified it would hold git for most of an hour.
 */
export function copyBundleIn(src: string, dest: string, cap = BUNDLE_CAP): BundleResult {
  try {
    rmSync(dest, { force: true });
  } catch (e) {
    return { ok: false, problem: `the bundle's copy couldn't be placed: ${oneLine(String((e as Error)?.message ?? e))}` };
  }
  let from: number;
  try {
    from = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return { ok: false, problem: `the bundle can't be opened as a plain file (no symlink): ${String((e as Error)?.message ?? e).slice(0, 160)}` };
  }
  try {
    const st = fstatSync(from);
    if (!st.isFile()) return { ok: false, problem: "the bundle path is not a regular file" };
    if (st.size > cap) return { ok: false, problem: `the bundle is ${st.size} bytes, over the runner's cap of ${cap}` };
    // The header first, before a byte is written: a bundle starts with git's signature line and ends its header (the
    // prerequisite and ref lines) with an empty line, within a few KiB. git reads a header a byte at a time, so a file of
    // zeros the session made for nothing would hold `git bundle verify` for most of an hour.
    const head = Buffer.alloc(Math.min(st.size, HEADER_MAX));
    let got = 0;
    for (let n = 1; got < head.length && n > 0; got += n) n = readSync(from, head, got, head.length - got, null);
    const text = head.subarray(0, got).toString("latin1");
    if (!BUNDLE_SIGNATURE.test(text) || !text.includes("\n\n")) return { ok: false, problem: `the file is not a git bundle: no bundle header in its first ${HEADER_MAX} bytes` };
    const to = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      // writeSync may write less than asked: write the rest until the chunk is whole.
      const put = (b: Buffer, n: number): void => {
        for (let off = 0; off < n; ) off += writeSync(to, b, off, n - off);
      };
      put(head, got);
      // The rest, up to the size the file had when it was opened: a file that grows meanwhile is copied as it was, and
      // what grew is never read.
      const buf = Buffer.alloc(1 << 20);
      for (let left = st.size - got; left > 0; ) {
        const n = readSync(from, buf, 0, Math.min(buf.length, left), null);
        if (n <= 0) break;
        put(buf, n);
        left -= n;
      }
    } finally {
      closeSync(to);
    }
    return { ok: true, problem: null };
  } catch (e) {
    try {
      rmSync(dest, { force: true });
    } catch {
      // Left for the next run's copy to take out.
    }
    return { ok: false, problem: `the bundle couldn't be copied in: ${oneLine(String((e as Error)?.message ?? e))}` };
  } finally {
    closeSync(from);
  }
}

export type BundleInput = {
  /** The bundle to read: run.ts passes the runner's own copy of what the session wrote (copyBundleIn), never the session's path. */
  bundlePath: string;
  /** The runner's bare repository, which the branch is imported into. */
  bareRepo: string;
  /** The run's branch without refs/heads/, e.g. `agent/smd-9-x` (record.ts branchFor). */
  branch: string;
  /** git, run with the runner's own config and environment; a test stands in for it. */
  git: GitRun;
};

export type BundleResult = { ok: boolean; problem: string | null };

/** The run's branch as a fully-qualified ref. */
export const refOf = (branch: string): string => `refs/heads/${branch}`;

/**
 * Whether the bundle is a plain bundle of exactly the run's one branch, or the reason it isn't: a regular file opened
 * without following a link, a valid bundle in the bare repository, and exactly one ref (the run's branch). It reads the
 * bundle and runs git; it changes nothing.
 */
export function verifyBundle(input: BundleInput): BundleResult {
  const { bundlePath, bareRepo, branch, git } = input;

  // A regular file, opened without following a link, and without blocking on a fifo or device (O_NONBLOCK).
  let fd: number;
  try {
    fd = openSync(bundlePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return { ok: false, problem: `the bundle can't be opened as a plain file (no symlink): ${String((e as Error)?.message ?? e).slice(0, 160)}` };
  }
  try {
    if (!fstatSync(fd).isFile()) return { ok: false, problem: "the bundle path is not a regular file" };
  } finally {
    closeSync(fd);
  }

  // A valid bundle in the bare repository (its prerequisites present there).
  const verify = git(["-C", bareRepo, "bundle", "verify", bundlePath]);
  if (verify.code !== 0) return { ok: false, problem: `git bundle verify failed: ${oneLine(verify.stderr)}` };

  // Exactly one ref, the run's branch.
  const heads = git(["-C", bareRepo, "bundle", "list-heads", bundlePath]);
  if (heads.code !== 0) return { ok: false, problem: `git bundle list-heads failed: ${oneLine(heads.stderr)}` };
  const refs = heads.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "").map((l) => l.split(/\s+/)[1] ?? "");
  // The ref names are the agent's: shown escaped and capped, so a name can't carry a control character or a wall of
  // text into a note.
  if (refs.length !== 1) return { ok: false, problem: `the bundle must hold exactly one ref; it holds ${refs.length}${refs.length ? `: ${shownText(refs.slice(0, 3).join(", "), 200)}${refs.length > 3 ? ", …" : ""}` : ""}` };
  if (refs[0] !== refOf(branch)) return { ok: false, problem: `the bundle's ref is ${shownText(refs[0], 120)}, not the run's branch ${refOf(branch)}` };

  return { ok: true, problem: null };
}

/**
 * Imports the bundle's one ref into the bare repository, checking every object (fetch.fsckObjects). Call verifyBundle
 * first. The branch then lives in the bare repository for the gate to read.
 */
export function importBundle(input: BundleInput): BundleResult {
  const { bundlePath, bareRepo, branch, git } = input;
  const ref = refOf(branch);
  const fetched = git(["-C", bareRepo, "-c", "fetch.fsckObjects=true", "fetch", "--no-tags", bundlePath, `${ref}:${ref}`]);
  if (fetched.code !== 0) return { ok: false, problem: `git fetch from the bundle failed: ${oneLine(fetched.stderr)}` };
  return { ok: true, problem: null };
}
