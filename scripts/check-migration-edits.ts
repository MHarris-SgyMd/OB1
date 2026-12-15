#!/usr/bin/env bun
/**
 * check-migration-edits.ts — a migration main has is never edited (SMD-5347).
 *
 * migrate.ts refuses a recorded migration whose file changed since it was applied ("ALREADY APPLIED BUT FILE
 * CHANGED"), and check 17c holds every migration a release froze to its sha. A migration on main that no release has
 * frozen yet was held by nothing: a pull request could modify, delete or rename one and pass CI, and every brain that
 * runs main (the canary) had applied the old file, so after the merge it reports drift and stops migrating. A release
 * cut's branch is one way in: a version commit that edits main's highest stamp, rather than adding one.
 *
 * The rule is editProblems, one pure function over the change list; the git reading is the thin part around it. The
 * change is HEAD against its merge base with origin/main: in CI's pull_request checkout HEAD is GitHub's merge of the
 * pull request into main, so that base is main's head and the list is the pull request's change; on main itself the
 * list is empty. Locally it reads main as last fetched, so db/ci-parity.sh runs the same line CI does (check 35).
 * `--name-status -z --no-renames`, as check-landing.ts reads a landing: a renamed migration shows as its deletion, and
 * a migration only the branch has, renumbered before it merged, shows as an addition alone.
 *
 * Run: bun scripts/check-migration-edits.ts
 * Exit: 0 no migration main has is changed; 1 one is (each named); 2 origin/main or the merge base could not be read,
 * or this script's own probes failed — never the branch's fault.
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNameStatus, type Change } from "./check-landing.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The ref whose migrations are held: the project's main as this checkout last fetched it. */
export const BASE_REF = "origin/main";
/** A migration file as db/migrate.ts reads one: `db/migrations/NNN_<name>.sql`. */
export const MIGRATION_FILE = /^db\/migrations\/\d{3,}_[^/]+\.sql$/;

/**
 * The migrations main has that `changes` alters, each as a sentence naming the file and what was done to it; an empty
 * list is a pass. Only a migration file counts: a modified (M), deleted (D) or type-changed (T) one, since main's
 * side of the diff had it. An added one (A) is new to main, whether or not the branch renumbered it on the way.
 */
export function editProblems(changes: readonly Change[]): string[] {
  const did: Record<string, string> = { M: "modifies", D: "deletes (or renames)", T: "changes the type of" };
  return changes
    .filter(([s, f]) => s in did && MIGRATION_FILE.test(f))
    .map(([s, f]) => `${f}: main has it, and this change ${did[s]} it`);
}

/** [why, changes, the files the problems must name in order — empty for a pass]. */
export const EDIT_PROBES: [why: string, changes: Change[], names: string[]][] = [
  ["a migration main has, modified", [["M", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change modifies it"]],
  ["a migration main has, deleted", [["D", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration main has, renamed: with renames off, its deletion and the new name's addition", [["D", "db/migrations/169_parent_of_link.sql"], ["A", "db/migrations/170_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration main has, turned into a link", [["T", "db/migrations/168_schema_version.sql"]], ["db/migrations/168_schema_version.sql: main has it, and this change changes the type of it"]],
  ["a release cut's version commit editing main's highest stamp", [["M", "db/migrations/168_schema_version.sql"], ["M", "db/version.mjs"], ["D", "changes/smd-1.md"], ["M", "releases.json"]], ["db/migrations/168_schema_version.sql: main has it, and this change modifies it"]],
  ["two edited, both named in order", [["M", "db/migrations/100_a.sql"], ["M", "server-portable/store.ts"], ["D", "db/migrations/101_b.sql"]], ["db/migrations/100_a.sql: main has it, and this change modifies it", "db/migrations/101_b.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration added", [["A", "db/migrations/170_x.sql"]], []],
  ["a migration only the branch has, renumbered before it merged: an addition alone", [["A", "db/migrations/171_x.sql"]], []],
  ["a release cut adding its own stamp", [["A", "db/migrations/170_schema_version.sql"], ["M", "db/version.mjs"], ["M", "releases.json"]], []],
  ["files under db/migrations/ that are no migration", [["M", "db/migrations/README.md"], ["M", "db/migrations/169_parent_of_link.sql.bak"], ["D", "db/migrations/x.sql"]], []],
  ["a migration-shaped name elsewhere", [["M", "plugins/p/migrations/001_a.sql"], ["M", "plugins/p/db/migrations/001_a.sql"], ["M", "db/old/migrations/001_a.sql"], ["M", "db/migrations/sub/001_a.sql"], ["M", "db/migrations/001_old/a.sql"]], []],
  ["nothing", [], []],
];

/** Self-test: each probe names what it must and no more, and the -z parser reads a migration path with a space. */
export function selfTest(): string[] {
  const out: string[] = [];
  for (const [why, changes, names] of EDIT_PROBES) {
    const got = editProblems(changes);
    if (JSON.stringify(got) !== JSON.stringify(names)) out.push(`editProblems for ${why}: expected ${JSON.stringify(names)}, got ${JSON.stringify(got)}`);
  }
  const parsed = editProblems(parseNameStatus("M\0db/migrations/099_a b.sql\0A\0db/migrations/100_c.sql\0"));
  if (JSON.stringify(parsed) !== JSON.stringify(["db/migrations/099_a b.sql: main has it, and this change modifies it"])) out.push(`a parsed -z list reads ${JSON.stringify(parsed)}`);
  return out;
}

function git(args: string[]) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: Infinity, stdio: ["ignore", "pipe", "pipe"] });
}

if (import.meta.main) {
  const self = selfTest();
  if (self.length) {
    for (const s of self) console.error(`  ${s}`);
    console.error("\ncheck-migration-edits' own probes fail — the script, not the change.");
    process.exit(2);
  }
  let main: string, base: string, changes: Change[];
  try {
    main = git(["rev-parse", "--verify", "--quiet", `${BASE_REF}^{commit}`]).trim();
    base = git(["merge-base", main, "HEAD"]).trim();
    changes = parseNameStatus(git(["diff", "--name-status", "-z", "--no-renames", base, "HEAD"]));
  } catch {
    console.error(`cannot read ${BASE_REF} or its merge base with HEAD — this check needs main's history (CI: fetch-depth 0; locally: git fetch origin)`);
    process.exit(2);
  }
  const label = `HEAD against its merge base ${base.slice(0, 9)} with ${BASE_REF} (${main.slice(0, 9)}, as last fetched)`;
  const problems = editProblems(changes);
  if (problems.length) {
    console.error(`FAIL — ${label} changes ${problems.length} migration(s) main already has:\n`);
    for (const p of problems) console.error(`  ${p}`);
    console.error(`\nA brain that runs main may have applied each, and migrate.ts refuses an applied file that changed ("ALREADY APPLIED BUT FILE CHANGED"): leave main's file as it is and add a new migration that makes the change (SMD-5347).`);
    process.exit(1);
  }
  console.log(`PASS — ${label}: ${changes.length} file(s) changed, no migration main has among them.`);
}
