#!/usr/bin/env bun
/**
 * check-landing.ts — what a landing must carry (SMD-1857).
 *
 * A landing is one pull request's worth of change reaching `main`. CI sees it
 * as the `pull_request` event, whose range is the PR's base and head. `main`
 * has no merge queue (decided 2026-10-25; SMD-3336 took out the merge-group
 * path built for one), so a pull request is the only landing there is.
 *
 * The rule, CONTRIBUTING.md's "Changelog & versioning": every PR that touches
 * db/migrations/, server-portable/, rest-client/, mcp-server/, dashboard/,
 * plugins/, evals/ or jev/ ships a changes/smd-NNNN.md fragment — added, or
 * extended when a ticket lands in slices (SMD-1806 did), or a slice's own
 * changes/smd-NNNN-<piece>.md (SMD-4630);
 * a deleted one is not shipped. The one exception is a release cut (SMD-1860):
 * it adds the migration that writes the version and deletes the fragments it
 * numbered, and records itself in releases.json — the manifest written beside a
 * fragment deleted is its signature. Tests and docs are exempt by PATH — a
 * `test-*.ts` / `*.test.ts` file or a Markdown file inside those directories
 * asks no fragment — rather than by a label, so the rule reads the change alone
 * and holds whoever opened the PR. The rule is landingProblem, one pure
 * function over a landing's change list, and the git reading is the thin part
 * around it: `--name-status -z --no-renames`, so a non-ASCII path is not
 * C-quoted past the prefix test and a file moved out of a directory shows as
 * its deletion there.
 *
 * A landing also leaves a released record as its release wrote it (SMD-4656).
 * A cut turns a fragment into a numbered `changes/NNN-slug.md`, which git sees
 * as a rename, so a branch cut before the release that adds to the fragment
 * has git's merge follow the rename and put the lines into the numbered file,
 * cleanly. The PR's own diff shows only the fragment it extended, so this rule
 * reads the merge itself: `git merge-tree --write-tree` of head into base,
 * git's default merge with renames followed, diffed against the base. A change
 * there to a numbered file inside a range a release in the base's
 * releases.json carries is refused, a release cut and a retitle that moves the
 * index in changes/README.md with it aside; releasedRecordProblem is the rule,
 * pure as landingProblem is, and the scratch repository's scenes hold the
 * reading.
 *
 * Run: bun scripts/check-landing.ts --from <base sha> --to <head sha>
 *      bun scripts/check-landing.ts --self-check   (the probes and the scenes alone)
 * Exit: 0 the landing carries what it must; 1 it does not (named with the
 * files that asked); 2 the arguments, the range or this script's own
 * probes did not make sense — never the PR's fault.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { END, FRAGMENT_NAME, FRAGMENT_NAME_RULE, INDEX_FILE, NUMBERED, START, indexSpan } from "./changes-index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** One changed path with git's one-letter status: A added, M modified, D deleted, T type changed (renames are not detected, so none). */
export type Change = [status: string, path: string];

/** The directories whose change is a change to Daemonic Brain itself, as CONTRIBUTING.md names them. */
export const FRAGMENT_DIRS = ["db/migrations/", "server-portable/", "rest-client/", "mcp-server/", "dashboard/", "plugins/", "evals/", "jev/"];
/** Inside those directories, what asks no fragment: a test file in the tree's spelling (`test-x.ts`, `x.test.ts`) or a Markdown file. */
export const FRAGMENT_EXEMPT = /(?:^|\/)(?:test-[^/]+|[^/]+\.test)\.(?:ts|mjs|js|py|sh)$|\.md$/i;
/** A fragment, as changes/README.md names one, a piece's `smd-NNNN-<piece>.md` included (SMD-4630) — a numbered `changes/NNN-slug.md` is the release step's, and ships with no PR. */
export const FRAGMENT_FILE = new RegExp(`^changes/${FRAGMENT_NAME}$`);

/**
 * What is wrong with a landing whose changes are `changes` — nothing when it
 * touches none of the fragment directories beyond tests and docs (any status:
 * a deleted migration is a change too), or when it touches one and carries a
 * fragment added or modified. Otherwise the files that asked, so the refusal
 * names them, with what a fragment's name must be and any record the landing
 * added under a name that is no fragment's (SMD-4630).
 */
export function landingProblem(changes: readonly Change[]): string | null {
  const asking = changes.filter(([, f]) => FRAGMENT_DIRS.some((d) => f.startsWith(d)) && !FRAGMENT_EXEMPT.test(f)).map(([, f]) => f);
  if (!asking.length) return null;
  if (shippedFragments(changes).length) return null;
  if (isReleaseCut(changes)) return null;
  const misnamed = changes.filter(([s, f]) => (s === "A" || s === "M") && f.startsWith("changes/smd-") && !FRAGMENT_FILE.test(f)).map(([, f]) => f);
  return `touches ${asking.join(", ")} and ships no fragment (under changes/: ${FRAGMENT_NAME_RULE})${misnamed.length ? `; ${misnamed.join(", ")} ${misnamed.length > 1 ? "are" : "is"} not so named` : ""} — every PR that changes ${FRAGMENT_DIRS.join(", ")} beyond tests and docs records itself (CONTRIBUTING.md, "Changelog & versioning"; SMD-1857), a release cut in ${RELEASE_MANIFEST} (SMD-1860)`;
}
/** The fragments a landing ships: added or modified, not deleted. */
export function shippedFragments(changes: readonly Change[]) {
  return changes.filter(([s, f]) => (s === "A" || s === "M") && FRAGMENT_FILE.test(f)).map(([, f]) => f);
}
/** The release manifest scripts/assemble-release.ts appends to; a landing that writes it is a release cut. */
export const RELEASE_MANIFEST = "releases.json";
/**
 * A release cut (SMD-1860) adds the migration that writes the version and
 * removes the fragments it numbered, and records itself in the manifest rather
 * than in a fragment of its own — the one landing that changes db/migrations/
 * without one. Its signature is both: the manifest written (added or modified)
 * AND a fragment deleted — the assembler refuses a cut with no fragment to
 * number, so a landing that edits the manifest alone beside a migration is not
 * a cut and is asked for its fragment.
 */
export function isReleaseCut(changes: readonly Change[]) {
  return changes.some(([s, f]) => (s === "A" || s === "M") && f === RELEASE_MANIFEST) && changes.some(([s, f]) => s === "D" && FRAGMENT_FILE.test(f));
}

/** The change number a numbered record's path carries, `changes/NNN-slug.md`; null for any other path, a fragment's included. */
export function numberOf(path: string): number | null {
  const m = path.startsWith("changes/") ? NUMBERED.exec(path.slice("changes/".length)) : null;
  return m ? Number(m[1]) : null;
}
/** The change numbers one release carries, as releases.json records them in its `changes` pair. */
export type ReleasedRange = { version: string; first: number; last: number };
/** releases.json's text as the ranges of change numbers its releases carry; null text (no manifest) is none released. Throws, in words, on text that is not a list of releases. */
export function releasedRanges(text: string | null): ReleasedRange[] {
  if (text === null) return [];
  const releases: unknown = JSON.parse(text);
  if (!Array.isArray(releases)) throw new Error(`${RELEASE_MANIFEST} is not a list of releases`);
  return releases.flatMap((r: { version?: unknown; changes?: unknown }) => {
    const c = r?.changes;
    return Array.isArray(c) && c.length === 2 && Number.isInteger(c[0]) && Number.isInteger(c[1]) ? [{ version: String(r.version), first: c[0] as number, last: c[1] as number }] : [];
  });
}
const STATUS_WORD: Record<string, string> = { A: "added", M: "modified", D: "deleted", T: "its type changed" };

/**
 * What is wrong with a landing whose merge changes `landed` (the base's tree
 * against the merge's, renames not detected): nothing, unless it changes a
 * numbered record inside a range of `released` (the base's releases.json).
 * A release cut (read from the PR's own changes, `own`, as landingProblem
 * reads one) numbers fragments, and a retitle moves the index in
 * changes/README.md with it (`indexMoved`, the block between its markers
 * differing between the base and the merge); either may change one. Otherwise
 * the records changed, so the refusal names them and says what to ship instead.
 */
export function releasedRecordProblem(landed: readonly Change[], own: readonly Change[], released: readonly ReleasedRange[], indexMoved: boolean): string | null {
  if (isReleaseCut(own) || indexMoved) return null;
  const hits = landed.flatMap(([s, f]) => {
    const n = numberOf(f);
    const r = n === null ? undefined : released.find((x) => x.first <= n && n <= x.last);
    return r ? [`${f} (${STATUS_WORD[s] ?? s}; change ${n}, which ${r.version} released)`] : [];
  });
  if (!hits.length) return null;
  return `its merge changes ${hits.join(", ")} — a record a release carries stays as the release wrote it (SMD-4656). When a release numbers the ticket's record while a pull request that adds to it is open, git's merge follows the rename and puts the added lines into the numbered file. Ship this pull request's own slice as a new pending record, changes/smd-NNNN-<piece>.md, with a title of its own (changes/README.md, "A ticket that lands as several pull requests"): merge main, leave each numbered file as main holds it (git checkout origin/main -- <path>; git rm one main lacks), and write the slice's section into the new record. A release cut, which records itself in ${RELEASE_MANIFEST}, and a retitle, which moves the index in ${INDEX_FILE} with it, are the landings that change a released record`;
}

/** The block between the index's markers in changes/README.md's text, or null when the text is absent or carries no one pair of them. */
export function indexBlock(text: string | null): string | null {
  if (text === null) return null;
  try { const { s, e } = indexSpan(text); return text.slice(s, e); } catch { return null; }
}

/** [why, changes, a phrase the problem must carry — or null for no problem]. */
export const LANDING_PROBES: [why: string, changes: Change[], says: string | null][] = [
  ["a migration with no fragment", [["A", "db/migrations/048_x.sql"], ["M", "db/README.md"]], "touches db/migrations/048_x.sql and ships no"],
  ["a server file with no fragment", [["M", "server-portable/store.ts"]], "touches server-portable/store.ts"],
  ["an eval with no fragment", [["M", "evals/eval-replay.ts"]], "touches evals/eval-replay.ts"],
  ["a plugin with no fragment — it runs in the brain's servers", [["M", "plugins/example/index.ts"]], "touches plugins/example/index.ts"],
  ["two asking files, both named", [["M", "server-portable/store.ts"], ["M", "evals/lib.ts"]], "server-portable/store.ts, evals/lib.ts"],
  ["a deleted migration", [["D", "db/migrations/047_x.sql"]], "touches db/migrations/047_x.sql"],
  ["a migration with a fragment", [["A", "db/migrations/048_x.sql"], ["A", "changes/smd-1857.md"]], null],
  ["a server change extending a fragment — a ticket landing in slices", [["M", "server-portable/store.ts"], ["M", "changes/smd-1806.md"]], null],
  ["a server change with a fragment of its own piece — a ticket landing as several pull requests (SMD-4630)", [["M", "server-portable/store.ts"], ["A", "changes/smd-1806-pr-2.md"]], null],
  ["a migration beside files that only start like a piece's fragment", [["A", "db/migrations/048_x.sql"], ["A", "changes/smd-1806-PR2.md"], ["A", "changes/smd-1806-.md"], ["A", "changes/smd-1806-pr-2.md.bak"]], "ships no"],
  ["a migration beside a fragment's name outside changes/", [["A", "db/migrations/048_x.sql"], ["A", "docs/changes/smd-1806-pr-2.md"], ["A", "smd-1806-pr-2.md"], ["A", "changes/drafts/smd-1806.md"]], "ships no"],
  ["a server change beside a record whose piece opens with a digit or has a zero-led number: the refusal says what a name must be", [["M", "server-portable/store.ts"], ["A", "changes/smd-1806-4.md"], ["A", "changes/smd-1806-pr-04.md"], ["D", "changes/smd-01806.md"]], "a letter first, as pr-3c-2; no number with a leading zero); changes/smd-1806-4.md, changes/smd-1806-pr-04.md are not so named — every PR"],
  ["a server change with no record at all: the refusal names no file", [["M", "server-portable/store.ts"], ["M", "changes/README.md"]], "no number with a leading zero) — every PR"],
  ["a migration beside a DELETED fragment", [["A", "db/migrations/048_x.sql"], ["D", "changes/smd-1490.md"]], "ships no"],
  ["a migration with a numbered change file, which is not a fragment", [["A", "db/migrations/048_x.sql"], ["A", "changes/018-long-captures-stay-searchable.md"]], "ships no"],
  ["a fragment for a change outside the directories", [["A", "changes/smd-1857.md"], ["M", "scripts/x.ts"]], null],
  ["a test alone", [["M", "server-portable/test-store-sql.ts"], ["A", "evals/x.test.ts"]], null],
  ["a test helper — test-support.ts is a test file by the tree's spelling", [["M", "server-portable/test-support.ts"]], null],
  ["docs alone", [["M", "server-portable/README.md"], ["M", "evals/README.md"]], null],
  ["db/ outside migrations", [["M", "db/migrate.ts"], ["M", "db/config.mjs"]], null],
  ["a lockfile pin in the server", [["M", "server-portable/bun.lock"]], "touches server-portable/bun.lock"],
  ["the REST client the MCP server calls the brain through (SMD-2287)", [["M", "rest-client/index.ts"], ["M", "rest-client/test-client.ts"]], "touches rest-client/index.ts"],
  ["the MCP server as a client of the REST core (SMD-2287)", [["M", "mcp-server/app.ts"], ["M", "mcp-server/test-mcp.ts"]], "touches mcp-server/app.ts"],
  ["the operator GUI, which the server image carries (SMD-2280)", [["M", "dashboard/src/routes/+page.svelte"]], "touches dashboard/src/routes/+page.svelte"],
  ["a fixture — data an eval reads is not a test file", [["M", "evals/fixtures/replay.json"]], "touches evals/fixtures/replay.json"],
  ["a directory-shaped name that only starts like one", [["M", "evals-old/x.ts"], ["M", "server-portable-docs/x.ts"]], null],
  ["a release cut — the version migration added, the fragments it numbered deleted, the manifest written", [["A", "db/migrations/048_schema_version.sql"], ["M", "db/version.mjs"], ["D", "changes/smd-1804.md"], ["A", "changes/018-long-captures-stay-searchable.md"], ["M", "CHANGELOG.md"], ["M", "releases.json"]], null],
  ["a release cut that numbered a piece's fragment", [["A", "db/migrations/048_schema_version.sql"], ["D", "changes/smd-1804-pr-2.md"], ["A", "changes/018-long-captures-stay-searchable.md"], ["M", "releases.json"]], null],
  ["a migration beside a DELETED manifest — not a cut", [["A", "db/migrations/048_x.sql"], ["D", "releases.json"], ["D", "changes/smd-1804.md"]], "ships no"],
  ["a migration beside a manifest edit with no fragment numbered — not a cut, the assembler refuses one", [["A", "db/migrations/048_x.sql"], ["M", "releases.json"]], "ships no"],
  ["a migration beside a manifest elsewhere in the tree — not Daemonic Brain's", [["A", "db/migrations/048_x.sql"], ["M", "integrations/x/releases.json"]], "ships no"],
  ["nothing", [], null],
];

/**
 * A made-up numbered record's path under changes/, built from its name. Check
 * 15 reads a numbered path written out under changes/ as a citation of the
 * record that number has (SMD-1917), and the probes and scenes cite none.
 */
const R = (name: string) => `changes/${name}`;
/** The ranges the released-record probes read: two releases, as releases.json records their change numbers. */
const PROBE_RANGES: ReleasedRange[] = [{ version: "2.3.0", first: 548, last: 749 }, { version: "2.4.0", first: 750, last: 868 }];
/** [why, the merge's changes, the PR's own changes, whether the index moved, a phrase the problem must carry — or null for no problem]. */
export const RELEASED_PROBES: [why: string, landed: Change[], own: Change[], indexMoved: boolean, says: string | null][] = [
  ["a branch that added to its ticket's record before a release numbered it: the merge puts the lines in the numbered file (SMD-4656)", [["M", R("595-a-thing.md")], ["M", "server-portable/store.ts"]], [["M", "changes/smd-4599.md"], ["M", "server-portable/store.ts"]], false, `its merge changes ${R("595-a-thing.md")} (modified; change 595, which 2.3.0 released)`],
  ["the refusal says what to ship instead", [["M", R("595-a-thing.md")]], [["M", "changes/smd-4599.md"]], false, "Ship this pull request's own slice as a new pending record, changes/smd-NNNN-<piece>.md"],
  ["the refusal says how to leave the numbered file as main holds it", [["M", R("595-a-thing.md")]], [["M", "changes/smd-4599.md"]], false, "merge main, leave each numbered file as main holds it (git checkout origin/main -- <path>"],
  ["a released record edited by hand", [["M", R("800-b-thing.md")]], [["M", R("800-b-thing.md")]], false, `${R("800-b-thing.md")} (modified; change 800, which 2.4.0 released)`],
  ["a released record deleted", [["D", R("760-c-thing.md")]], [["D", R("760-c-thing.md")]], false, `${R("760-c-thing.md")} (deleted; change 760`],
  ["a numbered file added at a released number", [["A", R("760-another.md")]], [["A", R("760-another.md")]], false, `${R("760-another.md")} (added; change 760`],
  ["two records, both named", [["M", R("595-a-thing.md")], ["M", R("868-d-thing.md")]], [["M", "changes/smd-4599.md"], ["M", "changes/smd-4801.md"]], false, `2.3.0 released), ${R("868-d-thing.md")} (modified; change 868, which 2.4.0 released)`],
  ["a range's first and last numbers are inside it", [["M", R("548-e.md")], ["M", R("749-f.md")]], [], false, `${R("548-e.md")} (modified; change 548, which 2.3.0 released), ${R("749-f.md")}`],
  ["a numbered record before the first release's range, as 18–103 are", [["M", R("050-old-thing.md")]], [["M", R("050-old-thing.md")]], false, null],
  ["a numbered file past every released range", [["A", R("869-next.md")]], [["A", R("869-next.md")]], false, null],
  ["a release cut, which numbers fragments", [["A", R("869-next.md")], ["M", R("868-d-thing.md")], ["D", "changes/smd-4801.md"]], [["M", "releases.json"], ["D", "changes/smd-4801.md"], ["A", R("869-next.md")]], false, null],
  ["a manifest edit alone is not a cut", [["M", R("595-a-thing.md")]], [["M", "releases.json"], ["M", R("595-a-thing.md")]], false, "change 595"],
  ["a retitle, the index moved with it", [["D", R("595-a-thing.md")], ["A", R("595-the-thing-renamed.md")], ["M", "changes/README.md"]], [["D", R("595-a-thing.md")], ["A", R("595-the-thing-renamed.md")], ["M", "changes/README.md"]], true, null],
  ["a retitle whose index did not move is a change like any other", [["M", R("595-a-thing.md")], ["M", "changes/README.md"]], [["M", R("595-a-thing.md")], ["M", "changes/README.md"]], false, "change 595"],
  ["the slice's own record, the numbered file as main holds it — what the refusal asks for", [["A", "changes/smd-4599-pr-2.md"], ["M", "server-portable/store.ts"]], [["A", "changes/smd-4599-pr-2.md"], ["M", "server-portable/store.ts"]], false, null],
  ["a fragment whose name carries a number", [["M", "changes/smd-595.md"]], [["M", "changes/smd-595.md"]], false, null],
  ["a numbered name outside changes/ or below it", [["M", "docs/595-a-thing.md"], ["M", R("drafts/595-a-thing.md")], ["M", R("595-a-thing.md.bak")]], [], false, null],
  ["nothing", [], [], false, null],
];

/** Self-test: each probe says what it must, and no more; the -z parser reads a status, a path with a space and a non-ASCII path; the manifest and the index are read as the rule needs them. Returns the failures, in words. */
export function selfTest(): string[] {
  const out: string[] = [];
  for (const [why, changes, says] of LANDING_PROBES) {
    const got = landingProblem(changes);
    if (says === null ? got !== null : !got?.includes(says)) out.push(`landingProblem for ${why}: expected ${says === null ? "no problem" : `"${says}"`}, got ${JSON.stringify(got)}`);
  }
  for (const [why, landed, own, indexMoved, says] of RELEASED_PROBES) {
    const got = releasedRecordProblem(landed, own, PROBE_RANGES, indexMoved);
    if (says === null ? got !== null : !got?.includes(says)) out.push(`releasedRecordProblem for ${why}: expected ${says === null ? "no problem" : `"${says}"`}, got ${JSON.stringify(got)}`);
  }
  const parsed = parseNameStatus("A\0server-portable/café.ts\0M\0evals/a b.ts\0D\0changes/smd-1.md\0");
  if (JSON.stringify(parsed) !== JSON.stringify([["A", "server-portable/café.ts"], ["M", "evals/a b.ts"], ["D", "changes/smd-1.md"]])) out.push(`parseNameStatus reads ${JSON.stringify(parsed)}`);
  const ranges = releasedRanges(`[{"version":"1.0.0","range":[1,48],"changes":[104,123]},{"version":"1.0.1","range":null},{"version":"1.1.0","changes":[124,134]}]`);
  if (JSON.stringify(ranges) !== JSON.stringify([{ version: "1.0.0", first: 104, last: 123 }, { version: "1.1.0", first: 124, last: 134 }])) out.push(`releasedRanges reads ${JSON.stringify(ranges)}: a release with no changes pair carries none`);
  if (releasedRanges(null).length) out.push("releasedRanges of no manifest is not empty");
  try { releasedRanges("{}"); out.push("releasedRanges takes an object that is no list of releases"); } catch { /* refused, as it must be */ }
  if (indexBlock(`a\n${START}\nthe rows\n${END}\nb`) !== "\nthe rows\n") out.push("indexBlock does not read the block between the markers");
  if (indexBlock("no markers") !== null || indexBlock(null) !== null) out.push("indexBlock reads a block where there is none");
  return out;
}

/** `git diff --name-status -z` output as changes: status NUL path NUL, repeated; paths are raw, never C-quoted. */
export function parseNameStatus(out: string): Change[] {
  const parts = out.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) changes.push([parts[i][0], parts[i + 1]]);
  return changes;
}

/** Where git runs: this repository, or a scene's scratch one with its own environment. */
type Repo = { cwd: string; env?: NodeJS.ProcessEnv };
const HERE: Repo = { cwd: ROOT };
function git(args: string[], repo: Repo = HERE) {
  return execFileSync("git", args, { cwd: repo.cwd, env: repo.env, encoding: "utf8", maxBuffer: Infinity });
}
function changesBetween(a: string, b: string, repo: Repo, ...paths: string[]): Change[] {
  return parseNameStatus(git(["diff", "--name-status", "-z", "--no-renames", a, b, ...(paths.length ? ["--", ...paths] : [])], repo));
}
/** A file's text at a commit or tree, or null when it has none there. */
function textAt(rev: string, path: string, repo: Repo): string | null {
  if (!git(["ls-tree", "-z", "--name-only", rev, "--", path], repo)) return null;
  return git(["show", `${rev}:${path}`], repo);
}
/**
 * The tree git's merge of `to` into `from` writes: `merge-tree --write-tree`
 * (git 2.38 on), the default merge, with renames followed as GitHub's merge
 * and a local `git merge` follow them. A merge that conflicts writes a tree
 * too, its conflicted files as git leaves them. Throws, in words, when git
 * writes none.
 */
function mergedTree(from: string, to: string, repo: Repo): string {
  const r = spawnSync("git", ["-c", "merge.renames=true", "merge-tree", "--write-tree", "--no-messages", from, to], { cwd: repo.cwd, env: repo.env, encoding: "utf8", maxBuffer: Infinity });
  const tree = (r.stdout ?? "").split("\n", 1)[0];
  if ((r.status !== 0 && r.status !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) {
    throw new Error(`git merge-tree --write-tree ${short(from)} ${short(to)} wrote no tree (exit ${r.status}${r.error ? `, ${r.error.message}` : ""}: ${(r.stderr ?? "").trim() || "no message"}) — the merge needs git 2.38 or later`);
  }
  return tree;
}
/** A sha shortened for a label; anything else (a ref name) as given. */
const short = (s: string) => (/^[0-9a-f]{40}$/.test(s) ? s.slice(0, 8) : s);

/** A landing as the rules read it: its label, its own changes, its merge's under changes/, the base's released ranges and whether the index moved. */
export type Landing = { label: string; own: Change[]; landed: Change[]; released: ReleasedRange[]; indexMoved: boolean };
/**
 * A pull request's landing, from its base and head: its own changes from the
 * merge base, and, when those touch changes/, what its merge into the base
 * changes there, with the base's released ranges and whether the index moved
 * (SMD-4656). Throws, in words, on a range that changes nothing.
 */
export function readLanding(from: string, to: string, repo: Repo = HERE): Landing {
  const base = git(["merge-base", from, to], repo).trim();
  const own = changesBetween(base, to, repo);
  if (!own.length) throw new Error(`the range ${from}...${to} (merge base ${short(base)}) changes nothing — a pull request has a diff; these are the wrong shas`);
  const label = `${short(from)}...${short(to)} (merge base ${short(base)})`;
  if (!own.some(([, f]) => f.startsWith("changes/"))) return { label, own, landed: [], released: [], indexMoved: false }; // its merge changes no record
  const tree = mergedTree(from, to, repo);
  const landed = changesBetween(from, tree, repo, "changes/");
  return { label, own, landed, released: releasedRanges(textAt(from, RELEASE_MANIFEST, repo)), indexMoved: indexBlock(textAt(from, INDEX_FILE, repo)) !== indexBlock(textAt(tree, INDEX_FILE, repo)) };
}
/** Both rules over a landing read from git: the fragment it must carry and the released records it must leave alone. */
export function landingProblems(l: Landing): string[] {
  return [landingProblem(l.own), releasedRecordProblem(l.landed, l.own, l.released, l.indexMoved)].filter((p): p is string => p !== null);
}

/**
 * The reading, run on a scratch repository (SMD-4656): a record pending at the
 * merge base, a release cut on main that numbers it, and branches cut before
 * and after. Each scene is [why, base, head, a phrase the problems must carry —
 * or null for none]. Returns the failures, in words; a git that cannot run a
 * scene is one.
 */
export function sceneTest(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "check-landing-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "scene", GIT_AUTHOR_EMAIL: "scene@example.invalid", GIT_COMMITTER_NAME: "scene", GIT_COMMITTER_EMAIL: "scene@example.invalid" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[k];
  const repo: Repo = { cwd: dir, env };
  const run = (...args: string[]) => git(args, repo).trim();
  const write = (files: Record<string, string | null>) => {
    for (const [f, text] of Object.entries(files)) {
      if (text === null) { run("rm", "-q", f); continue; }
      mkdirSync(join(dir, dirname(f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
  };
  const commit = (files: Record<string, string | null>, msg: string) => { write(files); run("add", "-A"); run("commit", "-q", "-m", msg); return run("rev-parse", "HEAD"); };
  const index = (...rows: string[]) => `# changes\n\n${START}\n| # | Change |\n${rows.map((r) => `${r}\n`).join("")}${END}\n`;
  const body = Array.from({ length: 16 }, (_, i) => `Line ${i + 1} of the record says what the change did, in a sentence of its own.`).join("\n");
  const fragment = `---\ntype: added\nbump: minor\ntickets: [SMD-4599]\nmigrations: []\n---\n\n## Changelog\n\nThe thing holds (SMD-4599).\n\n## Record\n\nThe thing — it holds (SMD-4599)\n\n${body}\n`;
  const numbered = `# 19. The thing — it holds (SMD-4599)\n\n${body}\n`;
  const added = "\n## PR 2\n\nA line the second pull request adds to the ticket's record.\n";
  const thing = R("019-the-thing.md"); // the record the cut numbers
  const scenes: [why: string, from: string, to: string, says: string | null][] = [];
  const out: string[] = [];
  try {
    run("init", "-q", "-b", "main");
    const m0 = commit({ "server-portable/x.ts": "export const x = 1;\n", [RELEASE_MANIFEST]: `[{"version":"1.0.0","changes":[18,18]}]\n`, [R("018-first-thing.md")]: "# 18. First thing (SMD-1)\n\nIt was first.\n", [INDEX_FILE]: index("| 18 | First thing |"), "changes/smd-4599.md": fragment }, "the merge base: SMD-4599's record pending");
    run("checkout", "-q", "-b", "slice", m0);
    const slice = commit({ "changes/smd-4599.md": fragment + added, "server-portable/x.ts": "export const x = 2;\n" }, "a slice of SMD-4599 adds its section to the record");
    run("checkout", "-q", "main");
    const cut = commit({ "changes/smd-4599.md": null, [thing]: numbered, [RELEASE_MANIFEST]: `[{"version":"1.0.0","changes":[18,18]},{"version":"1.1.0","changes":[19,19]}]\n`, [INDEX_FILE]: index("| 18 | First thing |", "| 19 | The thing |") }, "the cut numbers the record 19");
    scenes.push(["a slice cut before the release, merged after it: git follows the rename into the numbered file", cut, slice, `its merge changes ${thing} (modified; change 19, which 1.1.0 released)`]);
    scenes.push(["the cut itself", m0, cut, null]);
    run("checkout", "-q", "-b", "fixed", slice);
    run("merge", "-q", "--no-edit", cut);
    if (!run("show", `HEAD:${thing}`).includes("A line the second pull request adds")) out.push("scene setup: merging main into the slice did not follow the cut's rename, so the scenes test nothing");
    run("checkout", "-q", cut, "--", thing);
    const fixed = commit({ "changes/smd-4599-pr-2.md": fragment.replace("The thing — it holds", "The thing, its second slice — it holds") + added }, "the slice ships a record of its own, the numbered file as main holds it");
    scenes.push(["the slice as the refusal asks: main merged, the numbered file as main holds it, a record of its own", cut, fixed, null]);
    run("checkout", "-q", "-b", "edit", cut);
    const edit = commit({ [thing]: numbered + added, "changes/smd-4700.md": fragment.replace(/SMD-4599/g, "SMD-4700"), "server-portable/x.ts": "export const x = 3;\n" }, "a branch cut after the release edits the released record");
    scenes.push(["a released record edited on a branch cut after the release", cut, edit, `${thing} (modified; change 19, which 1.1.0 released)`]);
    run("checkout", "-q", "-b", "retitle", cut);
    const retitle = commit({ [thing]: null, [R("019-the-renamed-thing.md")]: numbered.replace("The thing", "The renamed thing"), [INDEX_FILE]: index("| 18 | First thing |", "| 19 | The renamed thing |") }, "a retitle, the index moved with it");
    scenes.push(["a retitle, the index moved with it", cut, retitle, null]);
    for (const [why, from, to, says] of scenes) {
      const got = landingProblems(readLanding(from, to, repo)).join("; ") || null;
      if (says === null ? got !== null : !got?.includes(says)) out.push(`scene "${why}": expected ${says === null ? "no problem" : `"${says}"`}, got ${JSON.stringify(got)}`);
    }
  } catch (e) {
    out.push(`the scenes' scratch repository: ${(e as Error).message.split("\n", 1)[0]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

if (import.meta.main) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const selfCheck = process.argv.includes("--self-check");
  const from = arg("from"), to = arg("to");
  if (!selfCheck && (!from || !to)) {
    console.error("usage: bun scripts/check-landing.ts --from <base sha> --to <head sha>\n       bun scripts/check-landing.ts --self-check");
    process.exit(2);
  }
  const self = [...selfTest(), ...sceneTest()];
  if (self.length) { for (const s of self) console.error(`  ${s}`); console.error("\ncheck-landing's own probes fail — the script, not the landing."); process.exit(2); }
  if (selfCheck) { console.log(`PASS — check-landing's probes (${LANDING_PROBES.length} landing, ${RELEASED_PROBES.length} released-record) and its scratch repository's scenes.`); process.exit(0); }
  let landing: Landing;
  try { landing = readLanding(from!, to!); } catch (e) { console.error(`cannot read the range as a pull request: ${(e as Error).message}`); process.exit(2); }
  const { label, own: changes } = landing;
  const problems = landingProblems(landing);
  const fragments = shippedFragments(changes);
  console.log(`${problems.length ? "FAIL" : "ok  "} ${label}: ${changes.length} file(s)${fragments.length ? `, fragment ${fragments.join(", ")}` : problems.length ? "" : ", no fragment needed"}`);
  if (problems.length) { console.error(`\nFAIL — the landing carries less than it must, or changes what it must not:\n\n  ${label}\n${problems.map((p) => `    ${p}`).join("\n\n")}`); process.exit(1); }
  console.log("PASS — the landing carries what it must.");
}
