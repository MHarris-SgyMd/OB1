/**
 * lock.ts — the runner's kernel locks (SMD-4087): an exclusive `flock` on a file, which the kernel drops when its
 * process ends, however it ends. So no lock outlives its holder, and none is taken over on a pid's word. The bare
 * repository's lock (live-run.ts `lockBareRepo`, SMD-4574) and the schedule's tick lock (gates.ts `lockTick`, cut 3c-1)
 * are both one of these. The file's text names the holder, for a refusal's words alone. `readPlain`, the read of a
 * file of the runner's own, is here too.
 */

import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
let flockFn: ((fd: number, op: number) => number) | null = null;
/** flock(2), through Bun's FFI: Node has no binding for it. */
function flock(fd: number, op: number): number {
  if (!flockFn) {
    const { symbols } = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    flockFn = (f, o) => symbols.flock(f, o) as number;
  }
  return flockFn(fd, op);
}

/** How a lock file is opened: never through a link, never waiting on a pipe, made if missing. */
const OPEN_LOCK = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Reads a file of the runner's own: through no link, never waiting on a pipe, and only a plain file. Throws otherwise,
 * so a pipe or a device put at the path between a check and the read is refused, never waited on (review pass 3).
 * The lock's holder is read so, and so are gates.ts's kill switch and outage count.
 */
export function readPlain(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("no plain file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** A lock file's text as `readPlain` reads it, or null when it can't be read as a plain file. */
function holderText(path: string): string | null {
  try {
    return readPlain(path);
  } catch {
    return null;
  }
}

/**
 * Takes an exclusive flock on `path` (made 0600, its directory 0700, if missing), refused at once when held, and
 * writes `text` into it once held. The file is opened through no link and without waiting on a pipe, must be a plain
 * file of one name (no hard link), and is set to 0600 once held, whatever mode it was left with (review passes 1 and
 * 2). A refusal is `held` when flock itself said no, with the file's text as it was (the last holder's, or null when it
 * can't be read); flock answers -1 for any failure, not only a lock held elsewhere, so a caller's words leave room for
 * a filesystem that refused the call. `release` is safe to call twice.
 */
export function lockFile(path: string, text: string): { ok: true; release: () => void } | { ok: false; held: boolean; holder: string | null; problem: string } {
  let fd: number;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fd = openSync(path, OPEN_LOCK, 0o600);
  } catch (e) {
    return { ok: false, held: false, holder: null, problem: `opening ${path} failed: ${(e as Error).message}` };
  }
  let plain: boolean;
  try {
    const st = fstatSync(fd);
    // A second name for another file (a hard link) would be written through, as a link would (review pass 2).
    plain = st.isFile() && st.nlink === 1;
  } catch {
    plain = false;
  }
  if (!plain) {
    closeSync(fd);
    return { ok: false, held: false, holder: null, problem: `${path} is no plain file of one name, so it can't be locked` };
  }
  let got: number;
  try {
    got = flock(fd, LOCK_EX | LOCK_NB);
  } catch (e) {
    closeSync(fd);
    return { ok: false, held: false, holder: null, problem: `locking ${path} failed: ${(e as Error).message}` };
  }
  if (got !== 0) {
    closeSync(fd);
    return { ok: false, held: true, holder: holderText(path), problem: `${path} could not be locked` };
  }
  try {
    fchmodSync(fd, 0o600);
  } catch {
    // A filesystem that keeps no modes: the holder's words are still written.
  }
  try {
    ftruncateSync(fd, 0);
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at, at);
  } catch {
    // The text is for a refusal's words; the lock holds without it.
  }
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    try {
      flock(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  };
  return { ok: true, release };
}
