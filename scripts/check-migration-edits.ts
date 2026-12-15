#!/usr/bin/env bun
/**
 * check-migration-edits.ts — a migration main has is never edited (SMD-5347).
 *
 * Every brain that runs main (the canary) has applied each migration on it, a plugin's among them where it enables the
 * plugin. migrate.ts, and migrate-plugins.ts for a plugin's, refuse a recorded migration whose text changed since it
 * was applied ("ALREADY APPLIED BUT FILE CHANGED"), so an edited one stops those brains migrating; a deleted one stays
 * applied there while a new brain never applies it, and a renamed one is applied a second time under its new name.
 * Check 17c holds every core migration a release froze to its sha; a migration on main that no release has frozen yet,
 * and every plugin's, was held by nothing, and a pull request could modify, delete or rename one and pass CI. A release
 * cut's branch is one way in: a version commit that edits main's highest stamp, rather than adding one.
 *
 * The rule is editProblems, one pure function over the change list; the git reading is the thin part around it. The
 * change is HEAD, the index and the working tree's tracked files, each against HEAD's merge base with origin/main: in
 * CI's pull_request checkout all three are GitHub's merge of the pull request into main, so that base is main's head
 * and the list is the pull request's change; on main itself the list is empty. Locally it reads main as last fetched,
 * so db/ci-parity.sh runs the same line CI does (check 35); an edit not yet committed is read, staged or not, and so is
 * one committed or staged that the working tree has put back, which a push or a commit would still carry to CI. A
 * migration main gained after the last fetch, merged into the branch, reads as the branch's own, so a local pass says
 * to fetch first.
 * Each list is read with `--name-status -z --no-renames`, as check-landing.ts reads a landing: a renamed migration
 * shows as its deletion, and a migration only the branch has, renumbered before it merged, shows as an addition alone.
 * A conflicted migration, mid-merge, is refused as a modification: the working tree's list says M (its markers are no
 * text main had), the index's says U, which is no status here. A modification that leaves the text as it was, at HEAD,
 * in the index and on disk (its mode alone changed), is no edit: both migrators hash the text. A plugin retired or
 * renamed whole (no file of its directory left in the index, committed or staged) deletes its migrations, and is
 * refused too: the refusal says that is a maintainer's call.
 *
 * Run: bun scripts/check-migration-edits.ts
 * Exit: 0 no migration main has is changed; 1 one is (each named); 2 origin/main or the merge base could not be read,
 * or this script's own probes failed — never the branch's fault.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNameStatus, type Change } from "./check-landing.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The ref whose migrations are held: the project's main as this checkout last fetched it, not the event's base ref. */
export const MAIN_REF = "origin/main";
/**
 * A migration file as a migrator reads one: the core's, `db/migrations/NNN_<name>.sql` (db/migrate.ts), or a plugin's,
 * `plugins/<plugin>/migrations/NNN_<name>.sql` (db/migrate-plugins.ts, under the core's naming rule).
 */
export const MIGRATION_FILE = /^(?:db|plugins\/[^/]+)\/migrations\/\d{3,}_[^/]+\.sql$/;

/**
 * The migrations main has that `changes` alters, each as a sentence naming the file and what was done to it; an empty
 * list is a pass. Only a migration file counts: a modified (M), deleted (D) or type-changed (T) one, since main's side
 * of the diff had it. An added one (A) is new to main, whether or not the branch renumbered it on the way. A modified
 * one whose text `sameText` says is unchanged (a mode change alone) is no edit. A file the lists name more than once
 * (HEAD's, the index's, the working tree's, in that order) is named once, by the first that refuses it.
 */
export function editProblems(changes: readonly Change[], sameText: (file: string) => boolean = () => false): string[] {
  const did: Record<string, string> = { M: "modifies", D: "deletes (or renames)", T: "changes the type of" };
  const named = new Map<string, string>();
  for (const [s, f] of changes) {
    if (s in did && MIGRATION_FILE.test(f) && !(s === "M" && sameText(f)) && !named.has(f)) named.set(f, `${f}: main has it, and this change ${did[s]} it`);
  }
  return [...named.values()];
}

/** Plugins whose migrations `changes` deletes and whose directory `present` says is gone: retired or renamed whole. */
export function pluginsRetired(changes: readonly Change[], present: (dir: string) => boolean): string[] {
  const dirs = changes.filter(([s, f]) => s === "D" && f.startsWith("plugins/") && MIGRATION_FILE.test(f)).map(([, f]) => f.split("/").slice(0, 2).join("/"));
  return [...new Set(dirs)].filter((d) => !present(d));
}

/** [why, changes, the problems editProblems must give, in order — empty for a pass]. */
export const EDIT_PROBES: [why: string, changes: Change[], names: string[]][] = [
  ["a migration main has, modified", [["M", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change modifies it"]],
  ["a migration main has, deleted", [["D", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration main has, renamed: with renames off, its deletion and the new name's addition", [["D", "db/migrations/169_parent_of_link.sql"], ["A", "db/migrations/170_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration main has, turned into a link", [["T", "db/migrations/168_schema_version.sql"]], ["db/migrations/168_schema_version.sql: main has it, and this change changes the type of it"]],
  ["a release cut's version commit editing main's highest stamp", [["M", "db/migrations/168_schema_version.sql"], ["M", "db/version.mjs"], ["D", "changes/smd-1.md"], ["M", "releases.json"]], ["db/migrations/168_schema_version.sql: main has it, and this change modifies it"]],
  ["two edited, both named in order", [["M", "db/migrations/100_a.sql"], ["M", "server-portable/store.ts"], ["D", "db/migrations/101_b.sql"]], ["db/migrations/100_a.sql: main has it, and this change modifies it", "db/migrations/101_b.sql: main has it, and this change deletes (or renames) it"]],
  ["a migration added", [["A", "db/migrations/170_x.sql"]], []],
  ["one file in two lists, named once", [["M", "db/migrations/169_parent_of_link.sql"], ["M", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change modifies it"]],
  ["one file modified at HEAD and deleted on disk, named once, by HEAD's", [["M", "db/migrations/169_parent_of_link.sql"], ["D", "db/migrations/169_parent_of_link.sql"]], ["db/migrations/169_parent_of_link.sql: main has it, and this change modifies it"]],
  ["a release cut adding its own stamp", [["A", "db/migrations/170_schema_version.sql"], ["M", "db/version.mjs"], ["M", "releases.json"]], []],
  ["a plugin's migration main has, modified, deleted or turned into a link", [["M", "plugins/example/migrations/001_notes.sql"], ["D", "plugins/home-maintenance/migrations/002_priority_chosen.sql"], ["T", "plugins/example/migrations/002_deliveries.sql"]], ["plugins/example/migrations/001_notes.sql: main has it, and this change modifies it", "plugins/home-maintenance/migrations/002_priority_chosen.sql: main has it, and this change deletes (or renames) it", "plugins/example/migrations/002_deliveries.sql: main has it, and this change changes the type of it"]],
  ["a plugin's migration added", [["A", "plugins/example/migrations/003_x.sql"]], []],
  ["files under db/migrations/ that are no migration", [["M", "db/migrations/README.md"], ["M", "db/migrations/169_parent_of_link.sql.bak"], ["D", "db/migrations/x.sql"]], []],
  ["files beside a plugin's migrations that are none: its manifest, a note, a file with no number", [["M", "plugins/example/plugin.json"], ["M", "plugins/example/migrations/README.md"], ["M", "plugins/example/migrations/notes.sql"]], []],
  ["a migration-shaped name elsewhere", [["M", "plugins/p/db/migrations/001_a.sql"], ["M", "plugins/p/q/migrations/001_a.sql"], ["M", "plugins/p/migrations/sub/001_a.sql"], ["M", "integrations/x/migrations/001_a.sql"], ["M", "db/old/migrations/001_a.sql"], ["M", "db/migrations/sub/001_a.sql"], ["M", "db/migrations/001_old/a.sql"]], []],
  ["nothing", [], []],
];

/**
 * Self-test: each probe names what it must and no more; a modification with its text unchanged passes; a plugin whose
 * directory is gone is named as retired, once, and no other; and the -z parser reads a migration path with a space.
 */
export function selfTest(): string[] {
  const out: string[] = [];
  for (const [why, changes, names] of EDIT_PROBES) {
    const got = editProblems(changes);
    if (JSON.stringify(got) !== JSON.stringify(names)) out.push(`editProblems for ${why}: expected ${JSON.stringify(names)}, got ${JSON.stringify(got)}`);
  }
  const modeOnly = editProblems([["M", "db/migrations/169_parent_of_link.sql"], ["M", "db/migrations/100_a.sql"]], (f) => f.endsWith("169_parent_of_link.sql"));
  if (JSON.stringify(modeOnly) !== JSON.stringify(["db/migrations/100_a.sql: main has it, and this change modifies it"])) out.push(`a modification whose text is unchanged (a mode change) reads ${JSON.stringify(modeOnly)}`);
  const retiring: Change[] = [["D", "plugins/example/migrations/001_notes.sql"], ["D", "plugins/example/migrations/002_deliveries.sql"], ["D", "plugins/job-hunt/migrations/001_job_hunt.sql"], ["D", "db/migrations/100_a.sql"]];
  const retired = pluginsRetired(retiring, (d) => d === "plugins/job-hunt");
  if (JSON.stringify(retired) !== JSON.stringify(["plugins/example"])) out.push(`a plugin whose directory is gone is named once, one still there and the core not at all: got ${JSON.stringify(retired)}`);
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
    main = git(["rev-parse", "--verify", "--quiet", `${MAIN_REF}^{commit}`]).trim();
    base = git(["merge-base", main, "HEAD"]).trim();
    // HEAD against the base, as CI reads it; the index against it, which adds an edit staged; and the working tree
    // against it, which adds an edit not staged. A change one of them has put back is still read in the others. In CI
    // the three lists are the same.
    const list = (...a: string[]) => parseNameStatus(git(["diff", "--name-status", "-z", "--no-renames", ...a]));
    changes = [...list(base, "HEAD"), ...list("--cached", base), ...list(base)];
  } catch {
    console.error(`cannot read ${MAIN_REF} or its merge base with HEAD — this check needs main's history (CI: fetch-depth 0; locally: git fetch origin)`);
    process.exit(2);
  }
  const label = `HEAD, the index and the working tree against HEAD's merge base ${base.slice(0, 9)} with ${MAIN_REF} (${main.slice(0, 9)}, as last fetched)`;
  // A file whose text at the base is its text at HEAD, in the index and on disk was changed in its mode alone.
  const sameText = (f: string) => {
    try {
      const was = git(["show", `${base}:${f}`]);
      return was === git(["show", `HEAD:${f}`]) && was === git(["show", `:${f}`]) && was === readFileSync(join(ROOT, f), "utf8");
    } catch {
      return false;
    }
  };
  const problems = editProblems(changes, sameText);
  if (problems.length) {
    console.error(`FAIL — ${label} changes ${problems.length} migration(s) main already has:\n`);
    for (const p of problems) console.error(`  ${p}`);
    console.error(`\nA brain that runs main may have applied each (a plugin's where it enables the plugin). migrate.ts, and migrate-plugins.ts for a plugin's, refuse an applied file whose text changed ("ALREADY APPLIED BUT FILE CHANGED"); a deleted one stays applied on those brains while a new brain never applies it; a renamed one is applied a second time under its new name. Leave main's file as it is and add a new migration that makes the change (SMD-5347).`);
    // A plugin retired or renamed whole (no file of its directory left in the index) deletes its migrations: no new
    // migration answers that.
    const retired = pluginsRetired(changes, (d) => git(["ls-files", "--", `${d}/`]).trim() !== "");
    if (retired.length) console.error(`\n${retired.join(", ")} ${retired.length > 1 ? "are" : "is"} gone (no file of it left in the index): a plugin retired or renamed whole deletes its migrations too, and is refused here. A brain that enables it keeps its schema and its ledger rows, so retiring one is a maintainer's call this step does not make (SMD-5347's record, "Not done").`);
    process.exit(1);
  }
  console.log(`PASS — ${label}: ${new Set(changes.map(([, f]) => f)).size} file(s) changed, none of them an edit to a migration main has.`);
  // Off CI, main may have moved since the last fetch: a migration it gained since, merged into this branch, reads here
  // as the branch's own addition.
  if (!process.env.GITHUB_ACTIONS) console.log(`(Read against ${MAIN_REF} as last fetched: fetch the project's main into it first if main may have moved — \`git fetch origin\` where origin is the project's repository, not a copy of it.)`);
}
