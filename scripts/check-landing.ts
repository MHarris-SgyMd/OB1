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
 * Run: bun scripts/check-landing.ts --from <base sha> --to <head sha>
 * Exit: 0 the landing carries what it must; 1 it does not (named with the
 * files that asked); 2 the arguments, the range or this script's own
 * probes did not make sense — never the PR's fault.
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FRAGMENT_NAME, FRAGMENT_NAME_RULE } from "./changes-index.ts";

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

/** Self-test: each probe says what it must, and no more; the -z parser reads a status, a path with a space and a non-ASCII path. Returns the failures, in words. */
export function selfTest(): string[] {
  const out: string[] = [];
  for (const [why, changes, says] of LANDING_PROBES) {
    const got = landingProblem(changes);
    if (says === null ? got !== null : !got?.includes(says)) out.push(`landingProblem for ${why}: expected ${says === null ? "no problem" : `"${says}"`}, got ${JSON.stringify(got)}`);
  }
  const parsed = parseNameStatus("A\0server-portable/café.ts\0M\0evals/a b.ts\0D\0changes/smd-1.md\0");
  if (JSON.stringify(parsed) !== JSON.stringify([["A", "server-portable/café.ts"], ["M", "evals/a b.ts"], ["D", "changes/smd-1.md"]])) out.push(`parseNameStatus reads ${JSON.stringify(parsed)}`);
  return out;
}

/** `git diff --name-status -z` output as changes: status NUL path NUL, repeated; paths are raw, never C-quoted. */
export function parseNameStatus(out: string): Change[] {
  const parts = out.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) changes.push([parts[i][0], parts[i + 1]]);
  return changes;
}

function git(args: string[]) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: Infinity });
}
function changesBetween(a: string, b: string): Change[] {
  return parseNameStatus(git(["diff", "--name-status", "-z", "--no-renames", a, b]));
}
/** A sha shortened for a label; anything else (a ref name) as given. */
const short = (s: string) => (/^[0-9a-f]{40}$/.test(s) ? s.slice(0, 8) : s);

/** A pull request's landing as [label, changes], from its base and head. Throws, in words, on a range that changes nothing. */
function landing(from: string, to: string): [label: string, changes: Change[]] {
  const base = git(["merge-base", from, to]).trim();
  const changes = changesBetween(base, to);
  if (!changes.length) throw new Error(`the range ${from}...${to} (merge base ${short(base)}) changes nothing — a pull request has a diff; these are the wrong shas`);
  return [`${short(from)}...${short(to)} (merge base ${short(base)})`, changes];
}

if (import.meta.main) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const from = arg("from"), to = arg("to");
  if (!from || !to) {
    console.error("usage: bun scripts/check-landing.ts --from <base sha> --to <head sha>");
    process.exit(2);
  }
  const self = selfTest();
  if (self.length) { for (const s of self) console.error(`  ${s}`); console.error("\ncheck-landing's own probes fail — the script, not the landing."); process.exit(2); }
  let label: string, changes: Change[];
  try { [label, changes] = landing(from, to); } catch (e) { console.error(`cannot read the range as a pull request: ${(e as Error).message}`); process.exit(2); }
  const problem = landingProblem(changes);
  const fragments = shippedFragments(changes);
  console.log(`${problem ? "FAIL" : "ok  "} ${label}: ${changes.length} file(s)${fragments.length ? `, fragment ${fragments.join(", ")}` : problem ? "" : ", no fragment needed"}`);
  if (problem) { console.error(`\nFAIL — the landing carries less than it must:\n\n  ${label}\n    ${problem}`); process.exit(1); }
  console.log("PASS — the landing carries what it must.");
}
