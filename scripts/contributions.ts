/**
 * contributions.ts — the one walk of the contribution directories.
 *
 * check-consistency.ts walks the seven categories for every check, and
 * connector-registry.ts walks them for the coverage sweep and its CLI; one
 * definition of "what is a contribution" keeps the two from disagreeing about a
 * directory (SMD-1933, review pass 2). Plain fs, no Bun API.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const CATEGORIES = [
  "recipes",
  "schemas",
  "integrations",
  "skills",
  "primitives",
  "extensions",
  "plugins",
];

/**
 * The directory names under a category that are not contributions: _template
 * is the category's placeholder, _shared the modules the category's
 * contributions import (copies of server-portable/auth.ts; under recipes/, the
 * code two recipes share, SMD-4723), node_modules integrations/' install
 * (gitignored) and, under recipes/, the committed link to it (SMD-1991).
 */
export const NOT_CONTRIBUTIONS = ["_template", "_shared", "node_modules"];

/** One contribution directory: its category, folder name, absolute path and repo-relative path. */
export type ContribDir = { cat: string; name: string; dir: string; rel: string };

/**
 * Every contribution directory under `root`, as `{ cat, name, dir, rel }`,
 * categories and names sorted — any directory but NOT_CONTRIBUTIONS, with or
 * without a metadata.json (check 1 is what fails a missing one).
 */
export function contributionDirs(root: string): ContribDir[] {
  const out: ContribDir[] = [];
  for (const cat of CATEGORIES) {
    const base = join(root, cat);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      if (NOT_CONTRIBUTIONS.includes(name)) continue;
      const dir = join(base, name);
      // A link to nothing or a loop of links has no stat: passed over, where check-consistency.ts's walk names it (SMD-5674).
      let isDir = false;
      try { isDir = statSync(dir).isDirectory(); } catch { isDir = false; }
      if (isDir) out.push({ cat, name, dir, rel: `${cat}/${name}` });
    }
  }
  return out;
}
