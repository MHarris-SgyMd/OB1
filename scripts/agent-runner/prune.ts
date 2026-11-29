/**
 * prune.ts — dropping the objects no kept ref reaches from a repository the runner keeps, once the refs it may not
 * hold are deleted: its bare repository at a sweep (live-run.ts sweepBareRepo, SMD-4574) and its install at a tidy
 * (install.ts makeInstall, SMD-4513). Pure over an injected git (gate.ts's GitRun), so it runs on fixtures.
 */

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { GitRun } from "./gate.ts";

/**
 * The instant `gc --prune=` is given, to the second: a second before the prune's start, rounded down
 * (`2026-11-29T06:30:39Z`). Git prunes an object whose mtime is not past the date, so an object written in the start's
 * own second is kept.
 */
export const pruneDate = (startMs: number): string => new Date(Math.floor(startMs / 1000) * 1000 - 1000).toISOString().replace(/\.000Z$/, "Z");

/**
 * Prunes what no ref of `repo` reaches: expires every reflog, removes any `.keep` file under `objects` (a kept pack is
 * never pruned) and the commit-graph and multi-pack-index caches, then runs gc, pruning what is older than `started`'s
 * second (pruneDate). `name` names the repository in a problem ("the bare repo"). Returns a problem, or null.
 */
export function pruneUnreached(git: GitRun, repo: string, objects: string, started: number, name: string): string | null {
  const expired = git(["-C", repo, "reflog", "expire", "--expire=now", "--all"]);
  if (expired.code !== 0) return `expiring ${name}'s reflogs failed: ${expired.stderr.trim()}`;
  const packs = join(objects, "pack");
  try {
    // The commit-graph and the multi-pack-index (its bitmap, reverse index and incremental chain with it) are caches git
    // makes again from what is left: one kept from before the prune names the objects it took, and git (fsck among it)
    // then fails reading them.
    for (const f of existsSync(packs) ? readdirSync(packs) : []) if (f.endsWith(".keep") || f.startsWith("multi-pack-index")) rmSync(join(packs, f), { recursive: true, force: true });
    for (const p of [join(objects, "info", "commit-graph"), join(objects, "info", "commit-graphs")]) rmSync(p, { recursive: true, force: true });
  } catch (e) {
    return `removing ${name}'s .keep files and caches failed: ${(e as Error)?.message ?? e}`;
  }
  const gc = git(["-C", repo, "gc", "--quiet", `--prune=${pruneDate(started)}`]);
  if (gc.code !== 0) return `pruning ${name} failed: ${gc.stderr.trim()}`;
  return null;
}

/** The objects in `repo` that no ref reaches, one `fsck --unreachable` line each (empty when there are none), or a problem. */
export function unreachedObjects(git: GitRun, repo: string, name: string): string[] | string {
  const fsck = git(["-C", repo, "fsck", "--connectivity-only", "--unreachable", "--no-progress"]);
  if (fsck.code !== 0) return `checking ${name}'s objects failed: ${fsck.stderr.trim()}`;
  return fsck.stdout.split("\n").filter((l) => /^(unreachable|dangling) /.test(l));
}
