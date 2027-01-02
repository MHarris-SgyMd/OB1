/**
 * fixture-git.ts — the git the runner's self-checks build their clone fixtures with (SMD-4325: four checks each
 * carried a copy). On macOS the active developer git, past Apple's /usr/bin/git shim, as probes.ts's developerGit
 * finds it; on Linux (CI), where there is no xcode-select to ask, plain `git` from PATH. `Bun.spawnSync` throws ENOENT
 * on a missing binary, so the call is guarded — the same Linux slip as cut 2a's `hostStamp` (`sw_vers`).
 *
 * One difference from the copies: developerGit answers the binary's real path, links resolved, and only for an
 * absolute developer directory, where the copies answered `<dir>/usr/bin/git` as written. The fixtures run either.
 */
import { developerGit } from "./probes.ts";

export function fixtureGit(): string {
  try {
    return developerGit() ?? "git";
  } catch {
    // No xcode-select (Linux): fall back to PATH git.
    return "git";
  }
}

/** A file of a fixture's tree: its text (a regular file), its text and mode, or `null` for no file there. */
export type TreeFile = string | { text: string; mode: string } | null;

/**
 * A nested tree of `files`, by path, made by `mktree` (SMD-5655): each directory a tree of its own, a `null` file left
 * out. `blob` writes a text and answers its id; `mktree` makes a tree of `mktree`'s input lines and answers its id.
 */
export function nestedTree(files: Record<string, TreeFile>, blob: (text: string) => string, mktree: (lines: string) => string): string {
  type Entry = [string, { text: string; mode: string }];
  const build = (entries: Entry[]): string => {
    const dirs = new Map<string, Entry[]>();
    const rows: string[] = [];
    for (const [p, f] of entries) {
      const at = p.indexOf("/");
      if (at === -1) rows.push(`${f.mode} blob ${blob(f.text)}\t${p}\n`);
      else dirs.set(p.slice(0, at), [...(dirs.get(p.slice(0, at)) ?? []), [p.slice(at + 1), f]]);
    }
    for (const [d, sub] of dirs) rows.push(`040000 tree ${build(sub)}\t${d}\n`);
    return mktree(rows.join(""));
  };
  return build(Object.entries(files).flatMap(([p, f]): Entry[] => (f === null ? [] : [[p, typeof f === "string" ? { text: f, mode: "100644" } : f]])));
}
